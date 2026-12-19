// test/conductor.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runStep, statusAnswerOf } from '../src/conductor.ts'
import type { Child, ChildExit, ConductorEvent, ConductorSettings, Judged, StepRun } from '../src/conductor.ts'
import { fakeTime } from './helpers.ts'

// a launch in these tests is a name and how the fake child behaves: when it exits, whether its output keeps growing, and whether its draft is valid
type FakeLaunch = { name: string, exitAfterMs: number | null, grows: boolean, valid: boolean }

const minute = 60_000
const settings: ConductorSettings = { wakeMs: 30_000, timeoutMs: 30 * minute, stallMs: 5 * minute, killGraceMs: 10_000 }

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolveFlush) => setImmediate(resolveFlush))
}

// a world of fake children on a fake clock: each child exits when its time comes, its activity grows on every probe while it grows, and a kill ends it at once
const world = (answers: string[] = []) => {
  const time = fakeTime('2026-12-01T10:00:00Z')
  const spawned: string[] = []
  const kills: { name: string, signal: string }[] = []
  const checks: string[] = []
  const probes = new Map<string, number>()
  const events: ConductorEvent[] = []
  const live = new Map<string, (exit: ChildExit) => void>()
  const deps = {
    clock: time.clock,
    timers: time.timers,
    spawn: (launch: FakeLaunch): Child => {
      spawned.push(launch.name)
      let finish: (exit: ChildExit) => void = () => {}
      const exited = new Promise<ChildExit>((resolveExit) => {
        finish = resolveExit
      })
      live.set(launch.name, finish)
      if (launch.exitAfterMs !== null) time.timers.set(() => finish({ code: 0, signal: null, error: null }), launch.exitAfterMs)
      return {
        exited,
        kill: (signal) => {
          kills.push({ name: launch.name, signal })
          finish({ code: null, signal, error: null })
        },
      }
    },
    activity: async (launch: FakeLaunch): Promise<number> => {
      const seen = (probes.get(launch.name) ?? 0) + (launch.grows ? 1 : 0)
      probes.set(launch.name, seen)
      return seen
    },
    judge: async (launch: FakeLaunch, exit: ChildExit): Promise<Judged> =>
      exit.signal !== null ? { ok: false, end: 'failed', detail: `killed by ${exit.signal}` } : launch.valid ? { ok: true } : { ok: false, end: 'invalid', detail: 'the draft does not start with Reviewed commit:' },
    statusCheck: async (run: StepRun<FakeLaunch>): Promise<string> => {
      checks.push(run.key)
      return answers.shift() ?? 'working: reading files'
    },
    onEvent: (event: ConductorEvent) => events.push(event),
    settings,
  }
  // moves the clock in wake-sized steps, letting each tick's awaited reads finish before the next
  const pass = async (ms: number): Promise<void> => {
    for (let gone = 0; gone < ms; gone += settings.wakeMs) {
      time.advance(Math.min(settings.wakeMs, ms - gone))
      await flush()
    }
  }
  return { time, deps, spawned, kills, checks, probes, events, pass }
}

const run = (key: string, slot: number, first: FakeLaunch | null, fallback: FakeLaunch | null = null, unavailable: string | null = null): StepRun<FakeLaunch> => ({
  key,
  role: 'reviewer',
  slot,
  commit: 'abc1234',
  first: { launch: first, unavailable: first === null ? unavailable ?? 'not in the registry' : null },
  fallback: fallback === null ? null : { launch: fallback, unavailable: null },
})

const healthy = (name: string, exitAfterMs = 4 * minute): FakeLaunch => ({ name, exitAfterMs, grows: true, valid: true })

test('two healthy reviewers both succeed on their first attempt, and no status check is started', async () => {
  const w = world()
  const done = runStep([run('reviewer-1', 1, healthy('one')), run('reviewer-2', 2, healthy('two', 7 * minute))], w.deps)
  await w.pass(8 * minute)
  const outcomes = await done
  assert.deepEqual(outcomes.map((outcome) => [outcome.key, outcome.state, outcome.attempts.length, outcome.launch?.name]), [['reviewer-1', 'succeeded', 1, 'one'], ['reviewer-2', 'succeeded', 1, 'two']])
  assert.deepEqual(w.checks, [])
  assert.deepEqual(w.kills, [])
  assert.equal(w.events.some((event) => event.kind === 'stalled'), false)
})

test('three reviewers run side by side, each its own child', async () => {
  const w = world()
  const done = runStep([run('reviewer-1', 1, healthy('one')), run('reviewer-2', 2, healthy('two')), run('reviewer-3', 3, healthy('three'))], w.deps)
  await flush()
  assert.deepEqual(w.spawned, ['one', 'two', 'three'])
  await w.pass(5 * minute)
  assert.deepEqual((await done).map((outcome) => outcome.state), ['succeeded', 'succeeded', 'succeeded'])
})

test('the watcher wakes on its interval: a reviewer that runs two minutes is probed every 30 seconds', async () => {
  const w = world()
  const done = runStep([run('reviewer-1', 1, healthy('one', 2 * minute + 1000))], w.deps)
  await w.pass(2 * minute)
  // one reading at the spawn, then four wakes in two minutes, each reading the activity once
  assert.equal(w.probes.get('one'), 5)
  await w.pass(30_000)
  await done
})

test('a reviewer with no activity for five minutes is stalled, and only then is the status check started; working keeps it', async () => {
  const w = world(['working: still reading the diff'])
  const quiet: FakeLaunch = { name: 'quiet', exitAfterMs: 8 * minute, grows: false, valid: true }
  const done = runStep([run('reviewer-1', 1, healthy('one')), run('reviewer-2', 2, quiet)], w.deps)
  await w.pass(4 * minute + 30_000)
  assert.deepEqual(w.checks, [], 'no check before the stall window has passed')
  await w.pass(60_000)
  assert.deepEqual(w.checks, ['reviewer-2'], 'one check, for the stalled reviewer alone')
  const checked = w.events.find((event) => event.kind === 'statusChecked')
  assert.deepEqual(checked, { kind: 'statusChecked', key: 'reviewer-2', slot: 2, attempt: 1, answer: 'working', line: 'working: still reading the diff' })
  await w.pass(3 * minute)
  const outcomes = await done
  assert.deepEqual(outcomes.map((outcome) => outcome.state), ['succeeded', 'succeeded'])
  assert.deepEqual(w.kills, [])
})

test('a stalled reviewer the status check finds stuck is ended and retried once on the pinned fallback', async () => {
  const w = world(['stuck: no output since the fetch'])
  const quiet: FakeLaunch = { name: 'quiet', exitAfterMs: null, grows: false, valid: true }
  const done = runStep([run('reviewer-2', 2, quiet, healthy('fallback', 2 * minute))], w.deps)
  await w.pass(6 * minute)
  assert.deepEqual(w.kills, [{ name: 'quiet', signal: 'SIGTERM' }])
  assert.deepEqual(w.spawned, ['quiet', 'fallback'])
  await w.pass(3 * minute)
  const [outcome] = await done
  assert.equal(outcome!.state, 'succeeded')
  assert.equal(outcome!.launch!.name, 'fallback')
  assert.deepEqual(outcome!.attempts.map((attempt) => [attempt.attempt, attempt.fallback, attempt.end]), [[1, false, 'stalled'], [2, true, 'succeeded']])
  assert.equal(outcome!.attempts[0]!.detail, 'stuck: no output since the fetch')
})

test('a reviewer asking for something is stuck too, since nobody can answer it', async () => {
  assert.equal(statusAnswerOf('asking: which base branch?'), 'asking')
  assert.equal(statusAnswerOf('Working, reading files'), 'working')
  assert.equal(statusAnswerOf('STUCK'), 'stuck')
  assert.equal(statusAnswerOf('I think it is fine'), 'unknown')
  assert.equal(statusAnswerOf(''), 'unknown')
})

test('a reviewer past the timeout is killed and retried on the fallback; a second failure leaves it missing', async () => {
  const w = world()
  const endless: FakeLaunch = { name: 'endless', exitAfterMs: null, grows: true, valid: true }
  const broken: FakeLaunch = { name: 'fallback', exitAfterMs: minute, grows: true, valid: false }
  const done = runStep([run('reviewer-2', 2, endless, broken)], w.deps)
  await w.pass(29 * minute + 30_000)
  assert.deepEqual(w.kills, [], 'not killed before the timeout')
  await w.pass(30_000)
  assert.deepEqual(w.kills, [{ name: 'endless', signal: 'SIGTERM' }])
  await w.pass(2 * minute)
  const [outcome] = await done
  assert.equal(outcome!.state, 'missing')
  assert.equal(outcome!.launch, null)
  assert.deepEqual(outcome!.attempts.map((attempt) => [attempt.attempt, attempt.fallback, attempt.end]), [[1, false, 'timedOut'], [2, true, 'invalid']])
})

// moves the clock a tenth of a second at a time, the pace at which an ending attempt asks whether its group is gone
const fine = async (time: { advance: (ms: number) => void }, ms: number): Promise<void> => {
  for (let gone = 0; gone < ms; gone += 100) {
    time.advance(100)
    await flush()
  }
}

test('a kill that does not end the child is followed by SIGKILL after the grace period', async () => {
  const w = world()
  const stubborn: FakeLaunch = { name: 'stubborn', exitAfterMs: null, grows: true, valid: true }
  const deps = { ...w.deps, spawn: (launch: FakeLaunch): Child => {
    const child = w.deps.spawn(launch)
    // this child ignores SIGTERM
    return { exited: child.exited, kill: (signal) => signal === 'SIGKILL' ? child.kill(signal) : w.kills.push({ name: launch.name, signal }) }
  } }
  const done = runStep([run('reviewer-1', 1, stubborn)], deps)
  await w.pass(30 * minute)
  assert.deepEqual(w.kills, [{ name: 'stubborn', signal: 'SIGTERM' }])
  await fine(w.time, 9_800)
  assert.deepEqual(w.kills, [{ name: 'stubborn', signal: 'SIGTERM' }], 'no SIGKILL within the grace')
  await fine(w.time, 500)
  assert.deepEqual(w.kills, [{ name: 'stubborn', signal: 'SIGTERM' }, { name: 'stubborn', signal: 'SIGKILL' }])
  assert.equal((await done)[0]!.state, 'missing')
})

// a child whose process group outlives it: SIGTERM ends the child itself, or nothing when it ignores SIGTERM, but a process it started stays in its group until SIGKILL
const lingering = (w: ReturnType<typeof world>, heedsTerm: boolean) => {
  const groups = new Map<string, boolean>()
  const spawn = (launch: FakeLaunch): Child => {
    const child = w.deps.spawn(launch)
    groups.set(launch.name, true)
    return {
      exited: child.exited,
      alive: () => groups.get(launch.name) === true,
      kill: (signal) => {
        if (signal === 'SIGKILL') {
          groups.set(launch.name, false)
          child.kill(signal)
        } else if (heedsTerm) child.kill(signal)
        else w.kills.push({ name: launch.name, signal })
      },
    } as Child
  }
  return { groups, spawn }
}

test('a timed-out reviewer\'s fallback spawns only once the first attempt\'s process group is gone, even when the group ignores SIGTERM', async () => {
  const w = world()
  const g = lingering(w, false)
  // whether the first attempt's group was still there when the fallback spawned
  const atFallback: boolean[] = []
  const deps = { ...w.deps, spawn: (launch: FakeLaunch): Child => {
    if (launch.name !== 'fallback') return g.spawn(launch)
    atFallback.push(g.groups.get('endless') === true)
    return w.deps.spawn(launch)
  } }
  const endless: FakeLaunch = { name: 'endless', exitAfterMs: null, grows: true, valid: true }
  const done = runStep([run('reviewer-1', 1, endless, healthy('fallback', minute))], deps)
  await w.pass(30 * minute)
  assert.deepEqual(w.kills, [{ name: 'endless', signal: 'SIGTERM' }])
  await fine(w.time, 9_800)
  assert.deepEqual(w.spawned, ['endless'], 'no fallback while the timed-out group is still there')
  await fine(w.time, 500)
  assert.deepEqual(w.kills.map((kill) => kill.signal), ['SIGTERM', 'SIGKILL'])
  assert.deepEqual(w.spawned, ['endless', 'fallback'])
  assert.deepEqual(atFallback, [false], 'the first group was gone when the fallback spawned')
  await w.pass(2 * minute)
  const [outcome] = await done
  assert.deepEqual(outcome!.attempts.map((attempt) => [attempt.end, attempt.fallback]), [['timedOut', false], ['succeeded', true]])
})

test('a stuck reviewer whose own process ends on SIGTERM while its group lives on is not ended until the group is gone, and only then does its fallback spawn', async () => {
  const w = world(['stuck: no output since the fetch'])
  const g = lingering(w, true)
  const atFallback: boolean[] = []
  const deps = { ...w.deps, spawn: (launch: FakeLaunch): Child => {
    if (launch.name !== 'fallback') return g.spawn(launch)
    atFallback.push(g.groups.get('quiet') === true)
    return w.deps.spawn(launch)
  } }
  const quiet: FakeLaunch = { name: 'quiet', exitAfterMs: null, grows: false, valid: true }
  const done = runStep([run('reviewer-1', 1, quiet, healthy('fallback', minute))], deps)
  await w.pass(5 * minute)
  await fine(w.time, 9_000)
  assert.deepEqual(w.kills.map((kill) => kill.signal), ['SIGTERM'])
  assert.equal(g.groups.get('quiet'), true, 'the group lives on after its leader ended')
  assert.deepEqual(w.spawned, ['quiet'], 'no fallback while the group is still there')
  await fine(w.time, 2_000)
  assert.equal(g.groups.get('quiet'), false)
  assert.deepEqual(w.spawned, ['quiet', 'fallback'])
  assert.deepEqual(atFallback, [false])
  await w.pass(2 * minute)
  assert.deepEqual((await done)[0]!.attempts.map((attempt) => attempt.end), ['stalled', 'succeeded'])
})

test('a reviewer that exits on its own while a process it started lives on in its group is not judged, and its run not answered, until that group is gone', async () => {
  const w = world()
  const g = lingering(w, true)
  const judgedWith: boolean[] = []
  const deps = { ...w.deps, spawn: g.spawn, judge: async (launch: FakeLaunch, exit: ChildExit): Promise<Judged> => {
    judgedWith.push(g.groups.get(launch.name) === true)
    return w.deps.judge(launch, exit)
  } }
  let answered = false
  const done = runStep([run('reviewer-1', 1, healthy('one', minute))], deps).then((outcomes) => {
    answered = true
    return outcomes
  })
  await w.pass(minute)
  await fine(w.time, 200)
  // the leader exited; the process it left in its group ignores SIGTERM, so it is ended by SIGKILL after the grace
  assert.equal(answered, false)
  await fine(w.time, 11_000)
  assert.equal(g.groups.get('one'), false)
  assert.deepEqual(judgedWith, [false], 'judged only once the group was gone')
  assert.equal((await done)[0]!.state, 'succeeded')
})

test('a group that outlives the bound is never a success: a child that exits 0 while a process in its group survives every SIGKILL ends its attempt as failed, unjudged, and no fallback starts while that group is there', async () => {
  const w = world()
  const judged: string[] = []
  const deps = { ...w.deps, spawn: (launch: FakeLaunch): Child => {
    const child = w.deps.spawn(launch)
    if (launch.name !== 'one') return child
    // the child exits 0 on its own, and its group never goes, whatever it is sent
    return { exited: child.exited, alive: () => true, kill: (signal) => w.kills.push({ name: launch.name, signal }) } as Child
  }, judge: async (launch: FakeLaunch, exit: ChildExit): Promise<Judged> => {
    judged.push(launch.name)
    return w.deps.judge(launch, exit)
  } }
  let answered = false
  const done = runStep([run('reviewer-1', 1, healthy('one', minute), healthy('fallback', minute))], deps).then((outcomes) => {
    answered = true
    return outcomes
  })
  await w.pass(minute)
  await fine(w.time, 41_000)
  assert.equal(answered, true)
  const [outcome] = await done
  assert.equal(outcome!.state, 'missing')
  assert.deepEqual(outcome!.attempts.map((attempt) => [attempt.end, attempt.detail]), [['failed', 'its process group was still there 30 seconds after SIGKILL']])
  assert.deepEqual(judged, [], 'an exit whose group outlived the bound is not judged')
  assert.deepEqual(w.spawned, ['one'], 'no fallback while that group is there')
  assert.ok(w.kills.filter((kill) => kill.signal === 'SIGKILL').length >= 2, 'SIGKILL was sent again while the group remained')
  const ended = w.events.find((event) => event.kind === 'ended')
  assert.deepEqual(ended, { kind: 'ended', key: 'reviewer-1', slot: 1, attempt: 1, end: 'failed', detail: 'its process group was still there 30 seconds after SIGKILL' })
})

test('a timed-out attempt whose group outlives the bound ends as failed too, its timeout still said', async () => {
  const w = world()
  const deps = { ...w.deps, spawn: (launch: FakeLaunch): Child => {
    const child = w.deps.spawn(launch)
    return { exited: child.exited, alive: () => true, kill: (signal) => w.kills.push({ name: launch.name, signal }) } as Child
  } }
  const done = runStep([run('reviewer-1', 1, { name: 'endless', exitAfterMs: null, grows: true, valid: true })], deps)
  await w.pass(30 * minute)
  await fine(w.time, 41_000)
  const [outcome] = await done
  assert.deepEqual(outcome!.attempts.map((attempt) => [attempt.end, attempt.detail]), [['failed', 'ran past 30 minutes; its process group was still there 30 seconds after SIGKILL']])
})

test('a status check is told whether its attempt has settled, and is told at once when it does, so a check out when its attempt ends can start nothing', async () => {
  const w = world()
  const seen: { before: boolean, after: boolean | null }[] = []
  let ended = false
  const deps = { ...w.deps, statusCheck: (_checked: StepRun<FakeLaunch>, _launch: FakeLaunch, watch?: { settled: () => boolean, ended: Promise<void> }): Promise<string> => {
    const entry: { before: boolean, after: boolean | null } = { before: watch?.settled() ?? true, after: null }
    seen.push(entry)
    void watch?.ended.then(() => {
      ended = true
      entry.after = watch.settled()
    })
    return new Promise<string>(() => {})
  } }
  const quiet: FakeLaunch = { name: 'quiet', exitAfterMs: 6 * minute, grows: false, valid: true }
  const done = runStep([run('reviewer-1', 1, quiet)], deps)
  await w.pass(5 * minute)
  assert.deepEqual(seen, [{ before: false, after: null }], 'the check started while its attempt ran')
  await w.pass(2 * minute)
  await done
  assert.equal(ended, true, 'the check was told its attempt ended')
  assert.deepEqual(seen, [{ before: false, after: true }])
})

test('a reviewer whose model is unavailable never spawns and goes straight to the fallback', async () => {
  const w = world()
  const done = runStep([run('reviewer-2', 2, null, healthy('fallback', minute), 'gone-model is no longer in the registry')], w.deps)
  await w.pass(2 * minute)
  const [outcome] = await done
  assert.deepEqual(w.spawned, ['fallback'])
  assert.deepEqual(outcome!.attempts.map((attempt) => [attempt.end, attempt.detail]), [['unavailable', 'gone-model is no longer in the registry'], ['succeeded', null]])
})

test('a reviewer with no fallback is missing after its one attempt fails', async () => {
  const w = world()
  const done = runStep([run('consolidator', 1, { name: 'bad', exitAfterMs: minute, grows: true, valid: false })], w.deps)
  await w.pass(2 * minute)
  const [outcome] = await done
  assert.equal(outcome!.state, 'missing')
  assert.equal(outcome!.attempts.length, 1)
})

test('a spawn that throws ends the attempt as failed, and the fallback runs', async () => {
  const w = world()
  const deps = { ...w.deps, spawn: (launch: FakeLaunch): Child => {
    if (launch.name === 'unspawnable') throw new Error('ENOENT: no such runner')
    return w.deps.spawn(launch)
  } }
  const done = runStep([run('reviewer-1', 1, healthy('unspawnable'), healthy('fallback', minute))], deps)
  await w.pass(2 * minute)
  const [outcome] = await done
  assert.deepEqual(outcome!.attempts.map((attempt) => [attempt.end, attempt.detail]), [['failed', 'cannot start: ENOENT: no such runner'], ['succeeded', null]])
})

test('every event names the reviewer by key and slot, in order', async () => {
  const w = world(['stuck'])
  const quiet: FakeLaunch = { name: 'quiet', exitAfterMs: null, grows: false, valid: true }
  const done = runStep([run('reviewer-1', 1, quiet, healthy('fallback', minute))], w.deps)
  await w.pass(8 * minute)
  await done
  assert.deepEqual(w.events.map((event) => event.kind), ['started', 'stalled', 'statusChecked', 'ended', 'started', 'ended'])
  assert.ok(w.events.every((event) => event.key === 'reviewer-1' && event.slot === 1))
})

test('a status check that never answers does not hold the timeout: the attempt is still ended at 30 minutes on the clock', async () => {
  const w = world()
  const quiet: FakeLaunch = { name: 'quiet', exitAfterMs: null, grows: false, valid: true }
  // the check is started at the stall and never answers
  const deps = { ...w.deps, statusCheck: (checked: StepRun<FakeLaunch>): Promise<string> => {
    w.checks.push(checked.key)
    return new Promise<string>(() => {})
  } }
  const done = runStep([run('reviewer-1', 1, quiet)], deps)
  await w.pass(29 * minute + 30_000)
  assert.deepEqual(w.checks, ['reviewer-1'], 'one check, still unanswered')
  assert.deepEqual(w.kills, [], 'not ended before the timeout')
  await w.pass(30_000)
  assert.deepEqual(w.kills, [{ name: 'quiet', signal: 'SIGTERM' }], 'ended on schedule, with the check still out')
  const [outcome] = await done
  assert.deepEqual(outcome!.attempts.map((attempt) => [attempt.end, attempt.detail]), [['timedOut', 'ran past 30 minutes']])
})

test('while a status check is out the watcher keeps waking, and starts no second check for the same stall', async () => {
  const w = world()
  const quiet: FakeLaunch = { name: 'quiet', exitAfterMs: 12 * minute, grows: false, valid: true }
  let reads = 0
  // the check answers working three minutes after it starts
  const deps = { ...w.deps, activity: async (launch: FakeLaunch): Promise<number> => {
    reads += 1
    return w.deps.activity(launch)
  }, statusCheck: (checked: StepRun<FakeLaunch>): Promise<string> => {
    w.checks.push(checked.key)
    return new Promise<string>((answer) => w.time.timers.set(() => answer('working: running the tests'), 3 * minute))
  } }
  const done = runStep([run('reviewer-1', 1, quiet)], deps)
  await w.pass(5 * minute)
  const probed = reads
  await w.pass(2 * minute)
  assert.equal(reads - probed, 4, 'the activity is still read on every wake while the check is out')
  assert.deepEqual(w.checks, ['reviewer-1'])
  await w.pass(5 * minute)
  assert.equal((await done)[0]!.state, 'succeeded')
})

test('the stall window counts from the attempt\'s start: a reviewer silent from its spawn is stalled at five minutes, not five minutes after the first wake', async () => {
  const w = world(['working: thinking'])
  const quiet: FakeLaunch = { name: 'quiet', exitAfterMs: 6 * minute, grows: false, valid: true }
  const done = runStep([run('reviewer-1', 1, quiet)], w.deps)
  await w.pass(5 * minute - 30_000)
  assert.deepEqual(w.checks, [])
  await w.pass(30_000)
  assert.deepEqual(w.checks, ['reviewer-1'], 'stalled at 5:00 from its spawn')
  await w.pass(2 * minute)
  await done
})

test('the activity probe is handed the spawned child, so its caller can read the child\'s process as well as its files', async () => {
  const w = world()
  const seen: (Child | undefined)[] = []
  const deps = { ...w.deps, activity: async (launch: FakeLaunch, child?: Child): Promise<number> => {
    seen.push(child)
    return w.deps.activity(launch)
  } }
  const done = runStep([run('reviewer-1', 1, healthy('one', minute))], deps)
  await w.pass(2 * minute)
  await done
  assert.ok(seen.length > 0 && seen.every((child) => child !== undefined && typeof child.kill === 'function'))
})
