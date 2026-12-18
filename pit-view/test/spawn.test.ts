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

const fakeChild = () => Object.assign(new EventEmitter(), { pid: 4242, stdin: null, unref: () => {} })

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

// a spawn over a fake child whose kills are recorded
const recorded = (child: ChildHandle, refuse: Error | null = null) => {
  const kills: Array<[number, string]> = []
  const spawn = spawnWith({
    open: descriptors,
    close: () => {},
    spawn: () => child,
    killGroup: (pid, signal) => {
      kills.push([pid, signal])
      if (refuse !== null) throw refuse
    },
  })
  return { spawn, kills }
}

const pipedChild = () => {
  const written: string[] = []
  const stdin = Object.assign(new EventEmitter(), { write: (text: string) => { written.push(text) }, end: () => {} })
  return { child: Object.assign(new EventEmitter(), { pid: 4242, stdin, unref: () => {} }), written }
}

test('an unref that throws leaves the process handed back and watched, and nothing is killed', async () => {
  const child = Object.assign(fakeChild(), { unref: () => { throw new Error('unref refused') } })
  const { spawn, kills } = recorded(child)
  const spawned = spawn(spawnRequest)
  assert.equal(spawned.pid, 4242)
  assert.deepEqual(kills, [])
  child.emit('exit', 0, null)
  assert.deepEqual(await spawned.exited, { code: 0, signal: null, error: null })
})

test('an exit that cannot be listened for kills the process group and ends the process with the reason', async () => {
  for (const event of ['error', 'exit']) {
    const child = fakeChild()
    const once = child.once.bind(child)
    Object.assign(child, {
      once: (name: string, listener: (...args: unknown[]) => void) => {
        if (name === event) throw new Error(`cannot listen for ${event}`)
        return once(name, listener)
      },
    })
    const { spawn, kills } = recorded(child)
    const spawned = spawn(spawnRequest)
    assert.equal(spawned.pid, 4242)
    assert.deepEqual(kills, [[4242, 'SIGKILL']])
    assert.deepEqual(await spawned.exited, { code: null, signal: null, error: `cannot watch its exit: cannot listen for ${event}; killed` })
  }
})

test('a kill that finds the group gone, or is refused, is reported in the ending', async () => {
  const gone = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
  const refused = Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
  for (const [refusal, outcome] of [[gone, 'already gone'], [refused, 'cannot kill it: kill EPERM']] as const) {
    const child = Object.assign(fakeChild(), { once: () => { throw new Error('no listeners') } })
    const { spawn, kills } = recorded(child, refusal)
    const spawned = spawn(spawnRequest)
    assert.deepEqual(kills, [[4242, 'SIGKILL']])
    assert.deepEqual(await spawned.exited, { code: null, signal: null, error: `cannot watch its exit: no listeners; ${outcome}` })
  }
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
  child.emit('exit', null, 'SIGKILL')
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
  child.emit('exit', 0, null)
  assert.deepEqual(await spawned.exited, { code: 0, signal: null, error: null })
})
