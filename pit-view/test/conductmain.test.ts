// test/conductmain.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { childSpawner, gitFileAt, groupCpuTime, parseCpuSeconds, stopGroups } from '../src/conductmain.ts'
import type { Exit, SpawnRequest } from '../src/launcher.ts'
import { systemTandemFs } from '../src/tandem.ts'
import type { ChildLaunch } from '../src/tandem.ts'
import { tempDir } from './helpers.ts'

const launchIn = (dir: string, patch: Partial<ChildLaunch>): ChildLaunch => ({
  label: 'Reviewer 1', role: 'reviewer', id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet',
  dir, command: 'claude', args: ['-p'], cwd: '/clone', env: { HOME: '/home/owner' }, stdin: '{"type":"user"}\n', files: [], ...patch,
})

// a fake process: what was written to its stdin, whether stdin was closed, and a way to end it
const fakeSpawn = () => {
  const requests: SpawnRequest[] = []
  const written: string[] = []
  let closed = false
  let finish: (exit: Exit) => void = () => {}
  const spawn = (request: SpawnRequest) => {
    requests.push(request)
    return {
      pid: 4242,
      stdin: { write: (text: string) => { written.push(text) }, end: () => { closed = true } },
      exited: new Promise<Exit>((resolveExit) => { finish = resolveExit }),
    }
  }
  return { spawn, requests, written, closed: () => closed, finish: (exit: Exit) => finish(exit) }
}

const wait = (ms: number): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, ms))

test('a Claude reviewer gets its request on stdin, which stays open until its stream shows the result with nothing in the background', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    await mkdir(dir, { recursive: true })
    const fake = fakeSpawn()
    const signals: [number, string][] = []
    const live = new Set<number>()
    const child = childSpawner(fake.spawn, systemTandemFs, (pid, name) => signals.push([pid, name]), live, 5)(launchIn(dir, {}))
    assert.deepEqual(fake.requests[0], { command: 'claude', args: ['-p'], cwd: '/clone', env: { HOME: '/home/owner' }, stdoutPath: join(dir, 'stream.jsonl'), stderrPath: join(dir, 'stderr.log'), stdin: 'pipe' })
    assert.deepEqual(fake.written, ['{"type":"user"}\n'])
    assert.equal(fake.closed(), false)
    assert.ok(live.has(4242))
    await appendFile(join(dir, 'stream.jsonl'), '{"type":"assistant"}\n')
    await wait(30)
    assert.equal(fake.closed(), false)
    await appendFile(join(dir, 'stream.jsonl'), '{"type":"result","subtype":"success"}\n')
    await wait(30)
    assert.equal(fake.closed(), true)
    child.kill('SIGTERM')
    assert.deepEqual(signals, [[4242, 'SIGTERM']])
    fake.finish({ code: 0, signal: null, error: null })
    assert.deepEqual(await child.exited, { code: 0, signal: null, error: null })
    assert.equal(live.has(4242), false)
  } finally {
    await cleanup()
  }
})

test('a status check, and a runner that reads no stdin, get theirs closed at once or not opened at all', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const check = fakeSpawn()
    childSpawner(check.spawn, systemTandemFs, () => {}, new Set(), 5)(launchIn(dir, { role: 'statusCheck', stdin: 'Answer working, stuck, or asking.' }))
    assert.equal(check.closed(), true)
    assert.deepEqual(check.written, ['Answer working, stuck, or asking.'])
    const codex = fakeSpawn()
    childSpawner(codex.spawn, systemTandemFs, () => {}, new Set(), 5)(launchIn(dir, { runner: 'codex', command: 'codex', stdin: null }))
    assert.equal(codex.requests[0]?.stdin, 'ignore')
    assert.deepEqual(codex.written, [])
  } finally {
    await cleanup()
  }
})

test('a refutation\'s file is looked up at the pinned commit only as a plain relative path', async () => {
  const at = gitFileAt('/nowhere', 'abc1234')
  assert.equal(await at('../outside.ts'), false)
  assert.equal(await at('/etc/passwd'), false)
  assert.equal(await at(''), false)
})

test('a spawned child carries its process group\'s id, so the watcher can read the group\'s CPU time', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const fake = fakeSpawn()
    const child = childSpawner(fake.spawn, systemTandemFs, () => {}, new Set(), 5)(launchIn(dir, { runner: 'codex', command: 'codex', stdin: null }))
    assert.equal(child.pid, 4242)
    fake.finish({ code: 0, signal: null, error: null })
    await child.exited
  } finally {
    await cleanup()
  }
})

test('a group\'s CPU time is read from ps under LC_ALL=C and summed over the group\'s processes, in the time formats of macOS and Linux both', async () => {
  assert.equal(parseCpuSeconds('0:01.50'), 1.5)
  assert.equal(parseCpuSeconds('12:30.25'), 750.25)
  assert.equal(parseCpuSeconds('01:02:03'), 3723)
  assert.equal(parseCpuSeconds('2-00:00:01'), 172801)
  assert.equal(parseCpuSeconds('n/a'), null)
  const calls: { command: string, args: string[], env: Record<string, string | undefined> }[] = []
  const read = groupCpuTime(async (command, args, env) => {
    calls.push({ command, args, env })
    return '  101   0:01.50\n  4242   0:02.00\n 4242  1:00.25\n  999 01:00:00\n'
  })
  assert.equal(await read(4242), 62.25)
  assert.equal(await read(5555), null, 'a group with no process left reads as nothing')
  assert.deepEqual(calls[0]?.command, 'ps')
  assert.deepEqual(calls[0]?.args, ['-A', '-o', 'pgid=', '-o', 'time='])
  assert.equal(calls[0]?.env.LC_ALL, 'C')
  const failing = groupCpuTime(async () => {
    throw new Error('ps: not found')
  })
  assert.equal(await failing(4242), null)
})

test('Stop signals every child group and waits until each is gone, escalating to SIGKILL after the grace for a group that ignores SIGTERM', async () => {
  const sent: [number, string][] = []
  // group 11 ends on SIGTERM; group 12 ignores it and ends only on SIGKILL
  const alive = new Set([11, 12])
  let clock = 0
  const left = await stopGroups([11, 12], {
    signal: (pgid, name) => {
      sent.push([pgid, name])
      if (name === 'SIGKILL' || pgid === 11) alive.delete(pgid)
    },
    alive: (pgid) => alive.has(pgid),
    sleep: async (ms) => {
      clock += ms
    },
  }, 5_000, 100)
  assert.deepEqual(left, [])
  assert.deepEqual(sent, [[11, 'SIGTERM'], [12, 'SIGTERM'], [12, 'SIGKILL']])
  assert.ok(clock >= 5_000, 'SIGKILL only after the grace')
})

test('Stop answers which groups outlived even SIGKILL, once its bound has passed, so it never waits forever', async () => {
  const left = await stopGroups([21], { signal: () => {}, alive: () => true, sleep: async () => {} }, 1_000, 100)
  assert.deepEqual(left, [21])
})
