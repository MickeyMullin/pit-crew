// test/conductmain.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { childSpawner, gitFileAt } from '../src/conductmain.ts'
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
