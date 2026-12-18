// test/spawn.test.ts
// the system spawn's own steps around the process it starts, over fake descriptors and a fake child, so no process is ever started
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { spawnWith } from '../src/launcher.ts'
import type { ChildHandle, SpawnRequest } from '../src/launcher.ts'

const spawnRequest: SpawnRequest = {
  command: 'claude',
  args: ['-p'],
  cwd: '/nonexistent/pit-view-test-clone',
  env: {},
  stdoutPath: '/nonexistent/pit-view-test-runs/7/stream.jsonl',
  stderrPath: '/nonexistent/pit-view-test-runs/7/stderr.log',
  stdin: 'ignore',
}

// an ended child's code and signal, which Node sets before it emits exit
const ending = () => ({ exitCode: null as number | null, signalCode: null as NodeJS.Signals | null })

const fakeChild = () => Object.assign(new EventEmitter(), { pid: 4242 as number | undefined, stdin: null, unref: () => {} }, ending())



const noKill = (): void => {
  throw new Error('nothing here should be killed')
}

const descriptors = (path: string): number => path.endsWith('stream.jsonl') ? 11 : 12

test('a process that started is always handed back, even when closing its output files afterward fails', async () => {
  const closed: number[] = []
  const child = fakeChild()
  const spawn = spawnWith({
    open: descriptors,
    close: (fd) => {
      closed.push(fd)
      throw new Error('EIO: i/o error, close')
    },
    spawn: () => child,
    killGroup: noKill,
  })
  const spawned = spawn(spawnRequest)
  assert.equal(spawned.pid, 4242)
  // both descriptors are closed, the second though the first refused
  assert.deepEqual(closed, [11, 12])
  child.emit('exit', 0, null)
  assert.deepEqual(await spawned.exited, { code: 0, signal: null, error: null })
})

test('a spawn that throws closes both output files and throws, and an output file that cannot be opened closes the one that was', () => {
  const closed: number[] = []
  const throwing = spawnWith({
    open: descriptors,
    close: (fd) => {
      closed.push(fd)
    },
    spawn: () => {
      throw new Error('spawn EAGAIN')
    },
    killGroup: noKill,
  })
  assert.throws(() => throwing(spawnRequest), /spawn EAGAIN/)
  assert.deepEqual(closed, [11, 12])
  closed.length = 0
  let started = false
  const unopenable = spawnWith({
    open: (path) => {
      if (path.endsWith('stderr.log')) throw new Error('EMFILE: too many open files, open')
      return descriptors(path)
    },
    close: (fd) => {
      closed.push(fd)
    },
    spawn: () => {
      started = true
      return fakeChild()
    },
    killGroup: noKill,
  })
  assert.throws(() => unopenable(spawnRequest), /EMFILE/)
  assert.deepEqual(closed, [11])
  assert.equal(started, false)
})

// a spawn over a fake child whose kills are recorded, each succeeding unless refusals holds an error for it
const recorded = (child: ChildHandle, refusals: Error[] = []) => {
  const kills: Array<[number, string]> = []
  const spawn = spawnWith({
    open: descriptors,
    close: () => {},
    spawn: () => child,
    killGroup: (pid, signal) => {
      kills.push([pid, signal])
      const refusal = refusals.shift()
      if (refusal !== undefined) throw refusal
    },
  })
  return { spawn, kills }
}

// a fake child whose listeners for the named event cannot be added
const deafTo = <C extends EventEmitter>(event: string, child: C): C => {
  const once = child.once.bind(child)
  return Object.assign(child, {
    once: (name: string, listener: (...args: unknown[]) => void) => {
      if (name === event) throw new Error(`cannot listen for ${event}`)
      return once(name, listener)
    },
  })
}

// a fake child whose emit cannot be replaced
const sealed = <C extends EventEmitter>(child: C): C => {
  Object.defineProperty(child, 'emit', { value: child.emit.bind(child), writable: false })
  return child
}

// ends a fake child the way Node does: its code and signal recorded first, then its exit emitted
const end = (child: EventEmitter & ReturnType<typeof ending>, code: number | null, signal: NodeJS.Signals | null): void => {
  child.exitCode = code
  child.signalCode = signal
  try {
    child.emit('exit', code, signal)
  } catch {
    // a child whose events are broken still records its end
  }
}

const settledSoon = async (exited: Promise<unknown>): Promise<boolean> => {
  let ended = false
  void exited.then(() => {
    ended = true
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  return ended
}

const pipedChild = () => {
  const written: string[] = []
  const stdin = Object.assign(new EventEmitter(), { write: (text: string) => { written.push(text) }, end: () => {} })
  return { child: Object.assign(new EventEmitter(), { pid: 4242 as number | undefined, stdin, unref: () => {} }, ending()), written }
}

test('an unref that throws leaves the process handed back and watched, and nothing is killed', async () => {
  const child = Object.assign(fakeChild(), { unref: () => { throw new Error('unref refused') } })
  const { spawn, kills } = recorded(child)
  const spawned = spawn(spawnRequest)
  assert.equal(spawned.pid, 4242)
  assert.deepEqual(kills, [])
  end(child, 0, null)
  assert.deepEqual(await spawned.exited, { code: 0, signal: null, error: null })
})

test('an exit that cannot be listened for is taken from the child\'s emit, so the process runs on watched and nothing is killed', async () => {
  for (const [code, signal] of [[0, null], [null, 'SIGTERM']] as const) {
    const child = deafTo('exit', fakeChild())
    let close = false
    child.on('close', () => {
      close = true
    })
    const { spawn, kills } = recorded(child)
    const spawned = spawn(spawnRequest)
    assert.equal(spawned.pid, 4242)
    assert.equal(await settledSoon(spawned.exited), false)
    end(child, code, signal)
    assert.deepEqual(await spawned.exited, { code, signal, error: null })
    assert.deepEqual(kills, [])
    // the child's other events still reach their listeners
    child.emit('close')
    assert.equal(close, true)
  }
})

test('an error that cannot be listened for is taken from the child\'s emit, so a started process stays watched and a failed spawn\'s error never throws', async () => {
  const started = deafTo('error', fakeChild())
  const { spawn, kills } = recorded(started)
  const spawned = spawn(spawnRequest)
  assert.deepEqual(kills, [])
  end(started, 0, null)
  assert.deepEqual(await spawned.exited, { code: 0, signal: null, error: null })
  // a spawn that failed: no pid, and its error emitted afterward, which would crash the server if nothing took it
  const unstarted = deafTo('error', Object.assign(fakeChild(), { pid: undefined }))
  const failed = recorded(unstarted).spawn(spawnRequest)
  assert.equal(failed.pid, null)
  assert.doesNotThrow(() => unstarted.emit('error', new Error('spawn claude ENOENT')))
  assert.deepEqual(await failed.exited, { code: null, signal: null, error: 'spawn claude ENOENT' })
})

test('a child that takes neither listener has both its error and its exit taken from its emit', async () => {
  const child = deafTo('error', deafTo('exit', fakeChild()))
  const { spawn, kills } = recorded(child)
  const spawned = spawn(spawnRequest)
  assert.doesNotThrow(() => child.emit('error', new Error('kill EPERM')))
  end(child, 0, null)
  assert.deepEqual(await spawned.exited, { code: null, signal: null, error: 'kill EPERM' })
  assert.deepEqual(kills, [])
})

test('a child that refuses an error listener and a new emit ends at once when it never started', async () => {
  const unstarted = sealed(deafTo('error', Object.assign(fakeChild(), { pid: undefined })))
  const failed = recorded(unstarted).spawn(spawnRequest)
  assert.deepEqual(await failed.exited, { code: null, signal: null, error: 'cannot watch its spawn: cannot listen for error' })
})

test('a process whose exit can be heard neither way is killed at once, before its pid can be reused, and its run ends', async () => {
  const gone = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
  for (const [refusals, outcome] of [[[], 'killed'], [[gone], 'already gone']] as const) {
    const { spawn, kills } = recorded(sealed(deafTo('exit', fakeChild())), [...refusals])
    const spawned = spawn(spawnRequest)
    assert.deepEqual(kills, [[4242, 'SIGKILL']])
    assert.deepEqual(await spawned.exited, { code: null, signal: null, error: `cannot watch its exit: cannot listen for exit; ${outcome}` })
  }
})

test('a refused kill of a process whose exit can be heard neither way leaves it counted, and its end is read from the child when asked', async () => {
  const child = sealed(deafTo('exit', fakeChild()))
  const { spawn, kills } = recorded(child, [Object.assign(new Error('kill EPERM'), { code: 'EPERM' })])
  const spawned = spawn(spawnRequest)
  assert.deepEqual(kills, [[4242, 'SIGKILL']])
  assert.equal(spawned.ended?.(), false)
  assert.equal(await settledSoon(spawned.exited), false)
  // reaped with nothing to hear it: the child records its end all the same
  end(child, 0, null)
  assert.equal(await settledSoon(spawned.exited), false)
  assert.equal(spawned.ended?.(), true)
  assert.deepEqual(await spawned.exited, { code: 0, signal: null, error: 'cannot watch its exit: cannot listen for exit; cannot kill it: kill EPERM' })
})

test('a stdin that cannot be guarded on a process whose kill was refused already sends no second kill', async () => {
  const { child } = pipedChild()
  Object.assign(child.stdin, { on: () => { throw new Error('stdin refused a listener') } })
  const { spawn, kills } = recorded(sealed(deafTo('exit', child)), [Object.assign(new Error('kill EPERM'), { code: 'EPERM' })])
  const spawned = spawn({ ...spawnRequest, stdin: 'pipe' })
  assert.equal(spawned.pid, 4242)
  assert.equal(spawned.stdin, null)
  assert.deepEqual(kills, [[4242, 'SIGKILL']])
  assert.equal(await settledSoon(spawned.exited), false)
})

test('a child that never started never reads as ended, since its spawn error ends it', async () => {
  const unstarted = Object.assign(fakeChild(), { pid: undefined })
  const failed = recorded(unstarted).spawn(spawnRequest)
  unstarted.exitCode = -2
  assert.equal(failed.ended?.(), false)
  unstarted.emit('error', new Error('spawn claude ENOENT'))
  assert.deepEqual(await failed.exited, { code: null, signal: null, error: 'spawn claude ENOENT' })
})

test('a stdin that cannot be guarded is never handed back, and the process is killed while its exit is still watched', async () => {
  const { child } = pipedChild()
  Object.assign(child.stdin, { on: () => { throw new Error('stdin refused a listener') } })
  const { spawn, kills } = recorded(child)
  const spawned = spawn({ ...spawnRequest, stdin: 'pipe' })
  assert.equal(spawned.pid, 4242)
  assert.equal(spawned.stdin, null)
  assert.deepEqual(kills, [[4242, 'SIGKILL']])
  // the exit the kill causes is still observed, and reports why the process was killed
  end(child, null, 'SIGKILL')
  assert.deepEqual(await spawned.exited, { code: null, signal: 'SIGKILL', error: 'cannot guard its stdin: stdin refused a listener; killed' })
})

test('a refused or needless kill of a process whose stdin cannot be guarded leaves it watched by its exit, which reports the outcome', async () => {
  const refused = Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
  const gone = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
  for (const [refusal, outcome] of [[refused, 'cannot kill it: kill EPERM'], [gone, 'already gone']] as const) {
    const { child } = pipedChild()
    Object.assign(child.stdin, { on: () => { throw new Error('stdin refused a listener') } })
    const { spawn, kills } = recorded(child, [refusal])
    const spawned = spawn({ ...spawnRequest, stdin: 'pipe' })
    assert.equal(spawned.stdin, null)
    assert.deepEqual(kills, [[4242, 'SIGKILL']])
    assert.equal(await settledSoon(spawned.exited), false)
    end(child, 0, null)
    assert.deepEqual(await spawned.exited, { code: 0, signal: null, error: `cannot guard its stdin: stdin refused a listener; ${outcome}` })
  }
})

test('a stdin that cannot be guarded on a process whose exit has no listener kills it, and its end is still taken from its emit', async () => {
  const { child } = pipedChild()
  Object.assign(child.stdin, { on: () => { throw new Error('stdin refused a listener') } })
  const { spawn, kills } = recorded(deafTo('exit', child))
  const spawned = spawn({ ...spawnRequest, stdin: 'pipe' })
  assert.equal(spawned.stdin, null)
  assert.deepEqual(kills, [[4242, 'SIGKILL']])
  end(child, null, 'SIGKILL')
  assert.deepEqual(await spawned.exited, { code: null, signal: 'SIGKILL', error: 'cannot guard its stdin: stdin refused a listener; killed' })
})

test('a guarded stdin is handed back, and an error on it later is absorbed', async () => {
  const { child, written } = pipedChild()
  const { spawn, kills } = recorded(child)
  const spawned = spawn({ ...spawnRequest, stdin: 'pipe' })
  assert.deepEqual(kills, [])
  spawned.stdin?.write('the request')
  assert.deepEqual(written, ['the request'])
  // with the guard in place an error on the pipe does not throw
  child.stdin.emit('error', new Error('write EPIPE'))
  end(child, 0, null)
  assert.deepEqual(await spawned.exited, { code: 0, signal: null, error: null })
})
