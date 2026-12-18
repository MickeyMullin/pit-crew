// test/conductmain.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { childSpawner } from '../src/conductmain.ts'
import * as conductmain from '../src/conductmain.ts'
import type { Exit, SpawnRequest } from '../src/launcher.ts'
import { systemTandemFs } from '../src/tandem.ts'
import type { ChildLaunch } from '../src/tandem.ts'
import { execFile } from 'node:child_process'
import { tempDir } from './helpers.ts'

// the parts this file tests, read through the module so the file still loads against a conductmain.ts that lacks one: a missing part fails its own tests, one by one
const part = <T>(name: string): T => ((conductmain as Record<string, unknown>)[name] ?? (() => {
  throw new Error(`src/conductmain.ts has no ${name}`)
})) as T
const gitTextAt = part<typeof conductmain.gitTextAt>('gitTextAt')
const groupCpuTime = part<typeof conductmain.groupCpuTime>('groupCpuTime')
const parseCpuSeconds = part<typeof conductmain.parseCpuSeconds>('parseCpuSeconds')
const stopGroups = part<typeof conductmain.stopGroups>('stopGroups')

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

test('a refutation\'s file is read at the pinned commit only as a plain relative path, and only as a file', async () => {
  const at = gitTextAt('/nowhere', 'abc1234')
  assert.equal(await at('../outside.ts'), null)
  assert.equal(await at('/etc/passwd'), null)
  assert.equal(await at(''), null)
  const { dir, cleanup } = await tempDir()
  const git = (...args: string[]): Promise<string> => new Promise((resolveGit, rejectGit) => {
    execFile('git', ['-C', dir, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } }, (error, stdout) => error === null ? resolveGit(stdout) : rejectGit(error))
  })
  try {
    await git('init', '-q')
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src', 'retry.ts'), 'line one\nline two\n')
    await git('add', '.')
    await git('commit', '-q', '-m', 'first')
    const commit = (await git('rev-parse', 'HEAD')).trim()
    // a later edit is not what the pinned commit holds
    await writeFile(join(dir, 'src', 'retry.ts'), 'changed\n')
    const pinned = gitTextAt(dir, commit)
    assert.equal(await pinned('src/retry.ts'), 'line one\nline two\n')
    assert.equal(await pinned('src/missing.ts'), null)
    assert.equal(await pinned('src'), null, 'a folder is not a file')
  } finally {
    await cleanup()
  }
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

test('Stop does not return while a group remains: it sends SIGKILL again and waits on past the launcher\'s ten seconds, and answers a group as left only after its final bound', async () => {
  const sent: [number, string][] = []
  // group 31 ignores SIGTERM and the first SIGKILL, and ends on a later one, twelve seconds after Stop
  let clock = 0
  let kills = 0
  const alive = new Set([31])
  const left = await stopGroups([31], {
    signal: (pgid, name) => {
      sent.push([pgid, name])
      if (name === 'SIGKILL') kills += 1
      if (name === 'SIGKILL' && clock >= 12_000) alive.delete(pgid)
    },
    alive: (pgid) => alive.has(pgid),
    sleep: async (ms) => {
      clock += ms
    },
  }, 5_000, 100)
  assert.deepEqual(left, [])
  assert.ok(kills >= 2, 'SIGKILL is sent again while the group remains')
  assert.ok(clock >= 12_000, 'it waited until the group was gone')
  // a group that never goes is answered as left once the final bound has passed, well after the launcher's own ten seconds
  let waited = 0
  const stubborn = await stopGroups([32], { signal: () => {}, alive: () => true, sleep: async (ms) => {
    waited += ms
  } }, 5_000, 100)
  assert.deepEqual(stubborn, [32])
  assert.ok(waited >= 30_000, `waited ${waited} ms`)
})

// many fake processes, each its own group: SIGTERM ends one that heeds it, SIGKILL ends any
const fakeGroups = () => {
  const requests: SpawnRequest[] = []
  const running = new Map<number, { finish: (exit: Exit) => void, heedsTerm: boolean }>()
  let nextPid = 500
  let heed = (_request: SpawnRequest): boolean => true
  const spawn = (request: SpawnRequest) => {
    requests.push(request)
    const pid = nextPid
    nextPid += 1
    let finish: (exit: Exit) => void = () => {}
    const exited = new Promise<Exit>((resolveExit) => { finish = resolveExit })
    running.set(pid, { finish, heedsTerm: heed(request) })
    return { pid, stdin: null, exited }
  }
  const signal = (pid: number, name: 'SIGTERM' | 'SIGKILL'): void => {
    const process = running.get(pid)
    if (process === undefined || (name === 'SIGTERM' && !process.heedsTerm)) return
    running.delete(pid)
    process.finish({ code: null, signal: name, error: null })
  }
  return { spawn, requests, signal, alive: (pid: number) => running.has(pid), heeding: (rule: (request: SpawnRequest) => boolean) => { heed = rule } }
}

test('nothing starts after Stop: a reviewer that ends on SIGTERM gets no fallback while another holds the wait, and every group spawned is signaled', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const conductor = await import('../src/conductor.ts')
    const { fakeTime } = await import('./helpers.ts')
    const time = fakeTime('2026-12-01T10:00:00Z')
    const fake = fakeGroups()
    // Reviewer 2's process ignores SIGTERM and ends only on SIGKILL, so it holds Stop's wait open
    fake.heeding((request) => !request.args.includes('Reviewer 2'))
    const live = new Set<number>()
    const sent: [number, string][] = []
    const signal = (pid: number, name: 'SIGTERM' | 'SIGKILL'): void => {
      sent.push([pid, name])
      fake.signal(pid, name)
    }
    let stopping = false
    const spawn = childSpawner(fake.spawn, systemTandemFs, signal, live, 5, fake.alive, () => stopping)
    const launchOf = (label: string): ChildLaunch => launchIn(join(dir, label.replace(/ /g, '-')), { label, runner: 'codex', command: 'codex', args: [label], stdin: null })
    const run = (slot: number) => ({ key: `reviewer-${slot}`, role: 'reviewer', slot, commit: 'abc1234', first: { launch: launchOf(`Reviewer ${slot}`), unavailable: null }, fallback: { launch: launchOf(`Reviewer ${slot} fallback`), unavailable: null } })
    const step = conductor.runStep<ChildLaunch>([run(1), run(2)], {
      clock: time.clock,
      timers: time.timers,
      spawn,
      activity: async () => 0,
      judge: async (_launch, exit) => exit.code === 0 ? { ok: true } : { ok: false, end: 'failed', detail: `it ended on ${exit.signal}` },
      statusCheck: async () => 'working',
      onEvent: () => {},
      settings: { wakeMs: 30_000, timeoutMs: 30 * 60_000, stallMs: 5 * 60_000, killGraceMs: 10_000 },
    })
    assert.deepEqual(fake.requests.map((request) => request.args[0]), ['Reviewer 1', 'Reviewer 2'])
    stopping = true
    const left = await stopGroups(live, { signal, alive: fake.alive, sleep: (ms) => wait(Math.min(ms, 2)) }, 50, 5)
    await wait(20)
    // asked before the step is awaited: a fallback started after Stop would hold the step open
    assert.deepEqual(fake.requests.map((request) => request.args[0]), ['Reviewer 1', 'Reviewer 2'], 'no fallback was started after Stop')
    assert.deepEqual(left, [])
    const outcomes = await step
    assert.deepEqual(outcomes.map((outcome) => outcome.state), ['missing', 'missing'])
    assert.match(outcomes[0]!.attempts[1]?.detail ?? '', /^cannot start: the run is stopping/)
    // every group the job spawned was signaled, and none is left running
    for (const pid of [500, 501]) assert.ok(sent.some(([signaled]) => signaled === pid), `group ${pid} was signaled`)
    assert.deepEqual(sent, [[500, 'SIGTERM'], [501, 'SIGTERM'], [501, 'SIGKILL']])
    assert.equal(fake.alive(500) || fake.alive(501), false)
  } finally {
    await cleanup()
  }
})

test('Stop reads the live set of groups at each signal, so a group that joins it after Stop began is signaled too', async () => {
  const sent: [number, string][] = []
  const groups = new Set([41])
  const alive = new Set([41])
  const left = await stopGroups(groups, {
    signal: (pgid, name) => {
      sent.push([pgid, name])
      // group 41 ignores SIGTERM; a group 42 joins the set while Stop waits
      if (pgid === 41 && name === 'SIGTERM') {
        groups.add(42)
        alive.add(42)
      }
      if (name === 'SIGKILL') alive.delete(pgid)
    },
    alive: (pgid) => alive.has(pgid),
    sleep: async () => {},
  }, 1_000, 100)
  assert.deepEqual(left, [])
  assert.ok(sent.some(([pgid]) => pgid === 42), 'the group that joined was signaled')
  assert.equal(alive.size, 0)
})

test('before the conductor exits, however its job ended, it reaps every group the job ever started, from the live set as it stands then: a group that outlived its attempt and ignores SIGTERM is gone before it returns', async () => {
  const runThenReap = part<typeof conductmain.runThenReap>('runThenReap')
  const live = new Set<number>()
  const alive = new Set<number>()
  const sent: [number, string][] = []
  let clock = 0
  const ops = {
    signal: (pgid: number, name: 'SIGTERM' | 'SIGKILL') => {
      sent.push([pgid, name])
      // every group here ignores SIGTERM
      if (name === 'SIGKILL') alive.delete(pgid)
    },
    alive: (pgid: number) => alive.has(pgid),
    sleep: async (ms: number) => {
      clock += ms
    },
  }
  const reported: number[][] = []
  // the job starts group 61, whose attempt ended while a process it started lives on, and group 62, which is already gone; both join the live set after the reaping was set up
  const value = await runThenReap(async () => {
    live.add(61)
    alive.add(61)
    live.add(62)
    return 'ended done'
  }, live, ops, (left) => reported.push(left))
  assert.equal(value, 'ended done')
  assert.deepEqual(sent, [[61, 'SIGTERM'], [61, 'SIGKILL']], 'only the group still there is signaled')
  assert.equal(alive.size, 0)
  assert.ok(clock >= 5_000, 'SIGKILL only after the grace')
  assert.equal(reported.length, 0, 'nothing outlived SIGKILL')
  // a job that throws is reaped the same way, and its error still reaches the caller
  live.add(63)
  alive.add(63)
  await assert.rejects(runThenReap(async () => {
    throw new Error('plan.json names another run folder')
  }, live, ops, (left) => reported.push(left)), /another run folder/)
  assert.equal(alive.has(63), false)
  // a group that outlives even SIGKILL is reported, once the bound has passed, and the conductor still exits
  live.add(64)
  alive.add(64)
  await runThenReap(async () => 0, live, { ...ops, signal: (pgid, name) => sent.push([pgid, name]) }, (left) => reported.push(left))
  assert.deepEqual(reported, [[64]])
})

test('the conductor process runs its job through that reaping, over the live set its spawner fills', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'src', 'conductmain.ts'), 'utf8')
  assert.match(source, /runThenReap\(\(\) => runTandem\(/)
  assert.match(source, /\}\), live, groupOps,/)
})

test('the conductor\'s way out first refuses any new status check, then waits for every check still out, and only then reaps, from the live set as it stands then, a group such a check spawned', async () => {
  const runThenReap = part<typeof conductmain.runThenReap>('runThenReap')
  const checkTracker = part<typeof conductmain.checkTracker>('checkTracker')
  const checks = checkTracker()
  const live = new Set<number>()
  const alive = new Set<number>()
  const sent: [number, string][] = []
  const ops = {
    signal: (pgid: number, name: 'SIGTERM' | 'SIGKILL') => {
      sent.push([pgid, name])
      alive.delete(pgid)
    },
    alive: (pgid: number) => alive.has(pgid),
    sleep: async () => {},
  }
  let release: () => void = () => {}
  const gate = new Promise<void>((open) => {
    release = open
  })
  // a check the job started that is still out when the job ends: it spawned group 71 before the way out began, and that group joins the live set only as the check answers
  checks.track(gate.then(() => {
    live.add(71)
    alive.add(71)
  }))
  assert.equal(checks.closed(), false)
  let returned = false
  const out = runThenReap(async () => 'ended done', live, ops, () => {}, checks).then((value) => {
    returned = true
    return value
  })
  await wait(20)
  assert.equal(checks.closed(), true, 'no new check starts once the way out has begun')
  assert.equal(returned, false, 'the way out waits for the check still out')
  assert.deepEqual(sent, [], 'nothing is reaped while a check is out')
  release()
  assert.equal(await out, 'ended done')
  assert.deepEqual(sent, [[71, 'SIGTERM']], 'the group the check spawned was reaped')
})

test('Stop closes the status check list, ends every group, then waits for every check still out before it reaps the live set once more and exits', async () => {
  const stopThenExit = part<typeof conductmain.stopThenExit>('stopThenExit')
  const checkTracker = part<typeof conductmain.checkTracker>('checkTracker')
  const checks = checkTracker()
  const live = new Set([91])
  const alive = new Set([91])
  const sent: [number, string][] = []
  const ops = {
    signal: (pgid: number, name: 'SIGTERM' | 'SIGKILL') => {
      sent.push([pgid, name])
      alive.delete(pgid)
    },
    alive: (pgid: number) => alive.has(pgid),
    sleep: async () => {},
  }
  let release: () => void = () => {}
  checks.track(new Promise<void>((open) => {
    release = open
  }))
  const order: string[] = []
  // the bound never passes here, so only the check's settling lets Stop exit
  const stopped = stopThenExit(checks, live, ops, (left) => order.push(`report ${left.join(',')}`), () => order.push('exit'), () => new Promise<void>(() => {}))
  await wait(20)
  assert.equal(checks.closed(), true, 'no new check starts once Stop is received')
  assert.deepEqual(sent, [[91, 'SIGTERM']], 'Stop ends every group at once, so a check already out ends with its group')
  assert.deepEqual(order, [], 'Stop does not exit while a check is still out')
  // a group that joins the live set while the check settles is reaped before the exit
  live.add(92)
  alive.add(92)
  release()
  await stopped
  assert.deepEqual(sent, [[91, 'SIGTERM'], [92, 'SIGTERM']])
  assert.deepEqual(order, ['exit'])
})

test('Stop waits for a check still out only up to its bound, then reaps, reports any group left, and exits', async () => {
  const stopThenExit = part<typeof conductmain.stopThenExit>('stopThenExit')
  const checkTracker = part<typeof conductmain.checkTracker>('checkTracker')
  const checks = checkTracker()
  // a check that never settles
  checks.track(new Promise<void>(() => {}))
  const waits: number[] = []
  let pass: () => void = () => {}
  const order: string[] = []
  const stopped = stopThenExit(checks, new Set([93]), { signal: () => {}, alive: () => true, sleep: async () => {} }, (left) => order.push(`report ${left.join(',')}`), () => order.push('exit'), (ms) => {
    waits.push(ms)
    return new Promise<void>((open) => {
      pass = open
    })
  })
  await wait(20)
  assert.deepEqual(waits, [30_000], 'the wait for checks is bounded by the stop bound')
  assert.deepEqual(order, [], 'Stop does not exit before the bound passes')
  pass()
  await stopped
  assert.deepEqual(order, ['report 93', 'exit'])
})

test('the conductor process ends on Stop through that wait for its status checks', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'src', 'conductmain.ts'), 'utf8')
  assert.match(source, /stopped = stopThenExit\(checks, live, groupOps, groupsLeft, \(\) => process\.exit\(name === 'SIGTERM' \? 143 : 130\)\)/)
})

test('groups the conductor leaves behind are recorded in the run\'s result.json, not only in stderr.log', async () => {
  const runThenReap = part<typeof conductmain.runThenReap>('runThenReap')
  const recordGroupsLeft = part<typeof conductmain.recordGroupsLeft>('recordGroupsLeft')
  const { dir, cleanup } = await tempDir()
  try {
    await writeFile(join(dir, 'result.json'), `${JSON.stringify({ schema: 'pit-crew/review-result@1', status: 'done', error: null, posted: null })}\n`)
    const live = new Set([81, 82])
    const reported: number[][] = []
    // the way out awaits its report, so the record is written before the conductor exits
    await runThenReap(async () => 0, live, { signal: () => {}, alive: () => true, sleep: async () => {} }, async (left) => {
      await recordGroupsLeft(systemTandemFs, dir, left)
      reported.push(left)
    })
    assert.deepEqual(reported, [[81, 82]])
    const result = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8')) as Record<string, unknown>
    assert.equal(result.status, 'done')
    assert.equal(result.error, 'groupsLeft: 2 child groups were still running 30 seconds after SIGKILL when the conductor exited')
    // an error already there is kept, with the groups after it
    await writeFile(join(dir, 'result.json'), `${JSON.stringify({ schema: 'pit-crew/review-result@1', status: 'failed', error: 'consolidationFailed: it failed' })}\n`)
    await recordGroupsLeft(systemTandemFs, dir, [83])
    assert.equal((JSON.parse(await readFile(join(dir, 'result.json'), 'utf8')) as Record<string, unknown>).error, 'consolidationFailed: it failed; groupsLeft: 1 child group was still running 30 seconds after SIGKILL when the conductor exited')
  } finally {
    await cleanup()
  }
})

test('the conductor process records groups left in the result on its way out and on Stop', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'src', 'conductmain.ts'), 'utf8')
  assert.match(source, /recordGroupsLeft\(systemTandemFs, runDir, left\)/)
  assert.match(source, /\}\), live, groupOps, groupsLeft/)
  assert.match(source, /stopThenExit\(checks, live, groupOps, groupsLeft,/)
})

test('the conductor process hands its status checks to its way out, and starts nothing once that has begun', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'src', 'conductmain.ts'), 'utf8')
  assert.match(source, /track: checks\.track/)
  assert.match(source, /halted: \(\) => stopping \|\| checks\.closed\(\)/)
  assert.match(source, /\}\), live, groupOps, groupsLeft, checks\)/)
})

test('a child whose exit no listener heard reads as gone once it is reaped, and its exit is answered', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    await mkdir(dir, { recursive: true })
    let finish: (exit: Exit) => void = () => {}
    let reaped = false
    const spawn = () => ({
      pid: 4242,
      stdin: null,
      exited: new Promise<Exit>((resolveExit) => { finish = resolveExit }),
      // what spawnWith hands back: the end read from the child, handed to exited when no listener heard it
      ended: () => {
        if (reaped) finish({ code: 0, signal: null, error: null })
        return reaped
      },
    })
    const live = new Set<number>()
    const child = childSpawner(spawn, systemTandemFs, () => {}, live, 5, () => false)(launchIn(dir, { stdin: null }))
    assert.equal(child.alive?.(), true)
    reaped = true
    assert.equal(child.alive?.(), false)
    assert.equal(live.has(4242), false)
    assert.deepEqual(await child.exited, { code: 0, signal: null, error: null })
  } finally {
    await cleanup()
  }
})
