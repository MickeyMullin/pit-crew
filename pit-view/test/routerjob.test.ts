// test/routerjob.test.ts
// a routed fix watched on the conductor (section 15 of DESIGN.md, Settling): its time limit, a stall and what the status check makes of it, a restart, and its end. Fake time, a fake launcher, and a run folder in a temp home
import assert from 'node:assert/strict'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { Run } from '../src/cache.ts'
import { runCpuTime, watchFix } from '../src/routerjob.ts'
import type { FixJobDeps } from '../src/routerjob.ts'
import { fakeTime, tempDir, waitFor } from './helpers.ts'

const minute = 60_000

const world = async (t: TestContext, { answer = 'stuck' }: { answer?: string } = {}) => {
  const { dir: home, cleanup } = await tempDir()
  t.after(cleanup)
  const time = fakeTime()
  await mkdir(join(home, 'run'), { recursive: true })
  await writeFile(join(home, 'run', 'stream.jsonl'), 'invented output\n')
  const run = { id: 7, repo: 'octo-example/orbit', number: 101, dir: '~/run', pid: 41, status: 'running', note: null, startedAt: new Date(time.clock.now()).toISOString() } as unknown as Run
  let finish: () => void = () => {}
  const settled = new Promise<Run>((resolve) => { finish = () => resolve(run) })
  const did = { stops: [] as number[], why: [] as string[], checks: [] as string[], done: false }
  const cpu = { current: 1 as number | null }
  const deps: FixJobDeps = {
    launcher: {
      settled: () => settled,
      stop: (id: number) => {
        did.stops.push(id)
        run.status = 'stopped'
        finish()
      },
    } as unknown as FixJobDeps['launcher'],
    run: () => run, home, clock: time.clock, timers: time.timers, cpuTime: async () => cpu.current,
    decide: () => undefined,
    check: async (_asked, state) => {
      did.checks.push(state)
      return answer
    },
    log: () => {},
  }
  const watch = (timeoutMs: number): Promise<void> => watchFix(deps, run, { timeoutMs, giveUp: (why) => did.why.push(why) }).then(() => { did.done = true })
  // time passes a wake at a time, each reading the run's files before the next
  const pass = async (ms: number, each: () => Promise<void> | void = () => {}): Promise<void> => {
    for (let spent = 0; spent < ms && !did.done; spent += 30_000) {
      await each()
      time.advance(30_000)
      await new Promise((resolve) => setTimeout(resolve, 4))
    }
  }
  return { run, did, cpu, watch, pass, finish: (status: Run['status']) => { run.status = status; finish() }, grow: () => appendFile(join(home, 'run', 'stream.jsonl'), 'more\n') }
}

test('a fix that keeps working is stopped at its time limit, and is told apart from a stop of the owner\'s', async (t) => {
  const w = await world(t)
  const watching = w.watch(10 * minute)
  await w.pass(9 * minute, w.grow)
  assert.deepEqual(w.did.stops, [])
  await w.pass(3 * minute, w.grow)
  await watching
  assert.deepEqual([w.did.stops, w.did.why, w.did.checks], [[7], ['it ran past 10 minutes'], []])
})

test('five minutes with no sign of work asks for a status check, which stops a stuck fix and leaves a working one', async (t) => {
  const stuck = await world(t)
  const watching = stuck.watch(60 * minute)
  await stuck.pass(4 * minute)
  assert.deepEqual(stuck.did.checks, [])
  await stuck.pass(4 * minute)
  await watching
  assert.deepEqual([stuck.did.stops, stuck.did.why], [[7], ['it stalled: a status check found it stuck']])
  assert.match(stuck.did.checks[0]!, /invented output/)

  const working = await world(t, { answer: 'working' })
  const going = working.watch(60 * minute)
  await working.pass(8 * minute)
  assert.ok(working.did.checks.length >= 1)
  assert.deepEqual(working.did.stops, [])
  working.finish('done')
  await going
})

test('CPU time counts as a sign of work when nothing is written', async (t) => {
  const w = await world(t)
  const watching = w.watch(60 * minute)
  await w.pass(12 * minute, () => { w.cpu.current! += 1 })
  assert.deepEqual([w.did.checks, w.did.stops], [[], []])
  w.finish('done')
  await watching
})

test('a fix that ends by itself is left alone, and one taken up after a restart has the time it had left', async (t) => {
  const ended = await world(t)
  const watching = ended.watch(10 * minute)
  await ended.pass(minute)
  ended.finish('done')
  await watching
  assert.deepEqual(ended.did.stops, [])

  const resumed = await world(t)
  resumed.run.startedAt = new Date(Date.parse(resumed.run.startedAt) - 8 * minute).toISOString()
  const again = resumed.watch(10 * minute)
  await resumed.pass(3 * minute, resumed.grow)
  await again
  assert.deepEqual(resumed.did.why, ['it ran past 10 minutes'])
})

test('a run\'s CPU time is the sum over the process groups its process started, and unknown when they cannot be listed', async () => {
  const list = async () => [{ pid: 41, ppid: 1, pgid: 41, command: 'claude' }, { pid: 42, ppid: 41, pgid: 42, command: 'pnpm test' }, { pid: 90, ppid: 1, pgid: 90, command: 'other' }] as never
  assert.equal(await runCpuTime({ list }, async (pgid) => pgid)(41), 83)
  assert.equal(await runCpuTime({ list: () => Promise.reject(new Error('invented')) }, async (pgid) => pgid)(41), null)
})
