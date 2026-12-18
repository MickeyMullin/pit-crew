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
    goneCheckMs: 1,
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
    goneCheckMs: 1,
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
    goneCheckMs: 1,
  })
  assert.throws(() => unopenable(spawnRequest), /EMFILE/)
  assert.deepEqual(closed, [11])
  assert.equal(started, false)
})

// a spawn over a fake child whose process group dies at the first SIGKILL it accepts, after which a signal finds it gone; refusals lists the errors the first kills meet instead
const recorded = (child: ChildHandle, refusals: Error[] = []) => {
  const kills: Array<[number, string]> = []
  let dead = false
  const spawn = spawnWith({
    open: descriptors,
    close: () => {},
    spawn: () => child,
    killGroup: (pid, signal) => {
      kills.push([pid, signal])
      const refusal = refusals.shift()
      if (refusal !== undefined) throw refusal
      if (dead) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
      dead = true
    },
    goneCheckMs: 1,
  })
  return { spawn, kills }
}

// a fake child whose listeners for the named event cannot be added
const deafTo = (event: string, child = fakeChild()) => {
  const once = child.once.bind(child)
  return Object.assign(child, {
    once: (name: string, listener: (...args: unknown[]) => void) => {
      if (name === event) throw new Error(`cannot listen for ${event}`)
      return once(name, listener)
    },
  })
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

test('an exit that cannot be listened for kills the process group and ends the process once the group is gone', async () => {
  const { spawn, kills } = recorded(deafTo('exit'))
  const spawned = spawn(spawnRequest)
  assert.equal(spawned.pid, 4242)
  assert.deepEqual(await spawned.exited, { code: null, signal: null, error: 'cannot watch its exit: cannot listen for exit; killed' })
  // the kill, then the check that found the group gone
  assert.deepEqual(kills, [[4242, 'SIGKILL'], [4242, 'SIGKILL']])
})

test('a refused kill of a process whose exit cannot be listened for leaves it watched, and it is tried again until the group is gone', async () => {
  const refused = () => Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
  const { spawn, kills } = recorded(deafTo('exit'), [refused(), refused()])
  const spawned = spawn(spawnRequest)
  let ended = false
  void spawned.exited.then(() => {
    ended = true
  })
  await Promise.resolve()
  // still running as far as anyone can tell, so still counted
  assert.equal(ended, false)
  assert.deepEqual(await spawned.exited, { code: null, signal: null, error: 'cannot watch its exit: cannot listen for exit; killed' })
  assert.equal(kills.length, 4)
})

test('a process group already gone when its exit cannot be listened for ends the process at once', async () => {
  const { spawn, kills } = recorded(deafTo('exit'), [Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })])
  const spawned = spawn(spawnRequest)
  assert.deepEqual(await spawned.exited, { code: null, signal: null, error: 'cannot watch its exit: cannot listen for exit; already gone' })
  assert.deepEqual(kills, [[4242, 'SIGKILL']])
})

test('an error that cannot be listened for leaves a started process running and watched by its exit, and ends one that never started', async () => {
  const started = deafTo('error')
  const { spawn, kills } = recorded(started)
  const spawned = spawn(spawnRequest)
  assert.deepEqual(kills, [])
  started.emit('exit', 0, null)
  assert.deepEqual(await spawned.exited, { code: 0, signal: null, error: null })
  const unstarted = deafTo('error', Object.assign(fakeChild(), { pid: undefined }))
  const failed = recorded(unstarted)
  const never = failed.spawn(spawnRequest)
  assert.equal(never.pid, null)
  assert.deepEqual(failed.kills, [])
  assert.deepEqual(await never.exited, { code: null, signal: null, error: 'cannot watch its spawn: cannot listen for error' })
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

test('a refused kill of a process whose stdin cannot be guarded leaves it watched by its exit, which reports the refusal', async () => {
  const { child } = pipedChild()
  Object.assign(child.stdin, { on: () => { throw new Error('stdin refused a listener') } })
  const { spawn, kills } = recorded(child, [Object.assign(new Error('kill EPERM'), { code: 'EPERM' })])
  const spawned = spawn({ ...spawnRequest, stdin: 'pipe' })
  assert.equal(spawned.stdin, null)
  assert.deepEqual(kills, [[4242, 'SIGKILL']])
  child.emit('exit', 0, null)
  assert.deepEqual(await spawned.exited, { code: 0, signal: null, error: 'cannot guard its stdin: stdin refused a listener; cannot kill it: kill EPERM' })
})
