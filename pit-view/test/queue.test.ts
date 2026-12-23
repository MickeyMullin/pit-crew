// test/queue.test.ts
// the work queue's rules and its service (section 20 of DESIGN.md): what it takes and in what order, when it is open, the limits, the usage guard, the switch's end, the one pass at a time, and the log. Every item, provider reading, and build here is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { BuildRefused } from '../src/builds.ts'
import { openBuildStore } from '../src/buildstore.ts'
import type { BuildStatus } from '../src/buildstore.ts'
import { defaultConfig, defaultQueue } from '../src/config.ts'
import type { Config, QueueSettings, RunnerName } from '../src/config.ts'
import type { TaskDetail } from '../src/dispatch.ts'
import type { ProviderProblems } from '../src/providers.ts'
import { createQueue, holdOf, queueOf, queuePauseMs, QueueRefused, queueTickMs, settledQueue, switchedOn, untilOf, usageHold, windowEnd } from '../src/queue.ts'
import type { QueueDeps } from '../src/queue.ts'
import { openQueueStore, queueActor } from '../src/queuestore.ts'
import type { QueueLogEntry } from '../src/queuestore.ts'
import type { UsageView } from '../src/usage.ts'
import type { WorkItemView } from '../src/work.ts'
import { openWorkStore } from '../src/workstore.ts'
import { fakeTime, tempDir, waitFor } from './helpers.ts'

const zone = 'America/New_York'
// a Monday, 10:00 in New York
const monday = '2026-10-26T14:00:00.000Z'
const hours = defaultQueue().activeHours
const at = (text: string): number => Date.parse(text)
const hour = 60 * 60_000

type Item = WorkItemView & { priority: number | null }
const itemOf = (id: number, over: Partial<Item> = {}): Item => ({ id, title: `Invented item ${id}`, status: 'open', action: { kind: 'start' }, executionPolicy: 'automatic', priority: null, ...over }) as Item
const buildFact = (status: BuildStatus): NonNullable<WorkItemView['build']> => ({ id: 1, runner: 'claude', model: null, status, question: null, note: null, branch: null, pr: null, startedAt: monday })

// ---- the rules

test('the list holds what could start, the ranked items first by rank and the rest by priority and then id, and leaves out a manual one and one whose last build failed or was stopped', () => {
  const items = [
    itemOf(1, { priority: 30 }), itemOf(2, { priority: 10 }), itemOf(3), itemOf(4, { priority: 10 }), itemOf(5, { priority: 90 }), itemOf(6, { priority: 80 }),
    itemOf(7, { executionPolicy: 'manual', priority: 1 }), itemOf(8, { executionPolicy: null }), itemOf(9, { build: buildFact('failed') }), itemOf(10, { build: buildFact('stopped') }),
    // a linked PR, session, or branch, a question, and a build that runs all leave an item with another action than Start
    itemOf(11, { action: { kind: 'open' } }), itemOf(12, { action: { kind: 'reply', pr: null } }),
    itemOf(13, { build: buildFact('done'), priority: 95 }),
  ]
  const { next, held } = queueOf(items, new Map([[6, 1], [5, 2], [7, 3], [99, 4]]))
  assert.deepEqual(next.map((item) => item.id), [6, 5, 2, 4, 1, 13, 3])
  assert.deepEqual(held.map(({ item, why }) => [item.id, why]), [[7, 'manual'], [8, 'manual'], [9, 'lastFailed'], [10, 'lastStopped']])
  assert.equal(holdOf(itemOf(1)), null)
})

test('a switch-on ends at its until to the millisecond, and one that has ended is settled as off', () => {
  const until = monday
  assert.equal(switchedOn({ enabled: true }, at(monday)), true)
  assert.equal(switchedOn({ enabled: false }, at(monday)), false)
  assert.equal(switchedOn({ enabled: true, until }, at(monday) - 1), true)
  assert.equal(switchedOn({ enabled: true, until }, at(monday)), false)
  const on: QueueSettings = { ...defaultQueue(), enabled: true, until }
  assert.equal(settledQueue(on, at(monday) - 1), on)
  assert.deepEqual(settledQueue(on, at(monday)), defaultQueue())
})

test('the header\'s three spans: until the open window closes, or the next one while it is shut; two hours; and no end', () => {
  assert.equal(untilOf('off', hours, at(monday), zone), null)
  assert.equal(untilOf('twoHours', hours, at(monday), zone), at('2026-10-26T16:00:00Z'))
  assert.equal(untilOf('window', hours, at(monday), zone), at('2026-10-26T22:00:00Z'))
  // Friday evening: Monday's, on the other side of the clocks going back
  assert.equal(untilOf('window', hours, at('2026-10-30T23:00:00Z'), zone), at('2026-11-02T23:00:00Z'))
  // a window that takes nearly the whole day, with the next day's opening at midnight
  assert.equal(windowEnd({ days: ['mon', 'tue'], from: '00:00', to: '23:59' }, at(monday), zone), at('2026-10-27T03:59:00Z'))
  assert.equal(windowEnd({ days: [], from: '08:00', to: '18:00' }, at(monday), zone), null)
})

test('the usage guard holds a provider more than its points ahead of pace, or above 90 percent, and neither at exactly that nor with no weekly reading', () => {
  assert.equal(usageHold({ pct: 50, pace: 40 }, 10), null)
  assert.equal(usageHold({ pct: 51, pace: 40 }, 10)?.why, 'aheadOfPace')
  assert.equal(usageHold({ pct: 51, pace: 40 }, 20), null)
  assert.equal(usageHold({ pct: 90, pace: 95 }, 10), null)
  assert.equal(usageHold({ pct: 91, pace: 95 }, 10)?.why, 'overLimit')
  assert.equal(usageHold({ pct: 60, pace: null }, 10), null)
  assert.equal(usageHold(null, 0), null)
})

// ---- the service

const usageOf = (weeks: Partial<Record<RunnerName, [number, number | null]>>): UsageView => ({
  now: monday,
  providers: (['claude', 'codex'] as const).map((provider) => {
    const week = weeks[provider]
    return { provider, label: provider, problem: null, meters: week === undefined ? [] : [{ provider, window: 'week', pct: week[0], pace: week[1] }] }
  }),
}) as unknown as UsageView

const startQueue = async (t: TestContext, { queue = {}, items = [], now = monday, ranks = new Map() }: { queue?: Partial<QueueSettings>, items?: Item[], now?: string, ranks?: Map<number, number> } = {}) => {
  const { dir, cleanup } = await tempDir()
  const work = openWorkStore({ stateDir: dir })
  const time = fakeTime(now)
  const builds = openBuildStore(work.db)
  const store = { ...openQueueStore({ db: work.db, clock: time.clock }), ranks: () => ranks }
  const world = {
    items, time, builds, store,
    config: { ...defaultConfig(), repo: 'octo-example/orbit', queue: { ...defaultQueue(), enabled: true, ...queue } } as Config & { queue: QueueSettings },
    usage: usageOf({}) as UsageView | null,
    problems: {} as ProviderProblems,
    unread: null as string | null,
    fresh: true,
    // what Dispatch says of each task when it is read again, when that differs from the list
    tasks: new Map<number, { executionPolicy?: string, holder?: string }>(),
    // what a start is refused with, by item, or for every one under 0
    refuse: new Map<number, (runner: RunnerName) => Error | null>(),
    // awaited in every start, before the last check
    gate: null as (() => Promise<void>) | null,
    refreshes: 0,
    pressed: [] as boolean[],
    // what the read finds
    onRefresh: null as (() => void) | null,
    asked: [] as [number, RunnerName][],
    turnedOff: [] as string[],
    failSave: false,
    logs: [] as string[],
    views: 0,
  }
  const running = (): number => builds.running().length
  const deps: QueueDeps = {
    store,
    config: () => world.config,
    items: () => world.items,
    unread: () => world.unread,
    refresh: async (press) => {
      world.refreshes += 1
      world.pressed.push(press)
      world.onRefresh?.()
      return world.fresh
    },
    running,
    start: async (id, runner, check) => {
      world.asked.push([id, runner])
      await world.gate?.()
      const said = world.tasks.get(id)
      const refusal = check({ task: { executionPolicy: said?.executionPolicy ?? 'automatic' }, holder: said?.holder === undefined ? null : { actor: said.holder, session: null } } as unknown as TaskDetail)
      if (refusal !== null) throw new BuildRefused(409, `${refusal}. Nothing was started`)
      const error = (world.refuse.get(id) ?? world.refuse.get(0))?.(runner) ?? null
      if (error !== null) throw error
      const row = builds.create({ repo: 'octo-example/orbit', dispatchUrl: 'http://dispatch.example.test', dispatchId: id, actor: queueActor, kind: 'start', continues: null, runner, model: 'sonnet', modelSource: 'slot', modelNotice: null, size: null, startedAt: new Date(time.clock.now()).toISOString() } as Parameters<typeof builds.create>[0])
      builds.update(row.id, { pid: 1000 + id })
      world.items = world.items.map((item) => item.id === id ? { ...item, action: { kind: 'open' }, build: buildFact('running') } : item)
      return row as unknown as Awaited<ReturnType<QueueDeps['start']>>
    },
    problems: async () => world.problems,
    usage: () => world.usage,
    turnOff: async (until) => {
      if (world.failSave) throw new Error('the invented disk is full')
      world.turnedOff.push(until)
      if (world.config.queue.until === until) {
        world.config = { ...world.config, queue: settledQueue(world.config.queue, time.clock.now()) }
        made.configChanged()
      }
    },
    clock: time.clock,
    timers: time.timers,
    timeZone: zone,
    log: (line) => world.logs.push(line),
    changed: () => {
      world.views += 1
    },
  }
  const made = createQueue(deps)
  t.after(async () => {
    await made.close()
    work.close()
    await cleanup()
  })
  const entries = (): QueueLogEntry[] => store.entries('octo-example/orbit', 14).sort((a, b) => a.id - b.id)
  return {
    world, queue: made,
    // the log, oldest first, as [item or provider, what, why]
    lines: () => entries().map((entry) => [entry.dispatchId ?? entry.runner, entry.decision, entry.reason]),
    entries,
    started: () => entries().filter((entry) => entry.decision === 'started').map((entry) => entry.dispatchId),
    end: (id: number, status: BuildStatus = 'done') => {
      const row = builds.running().find((each) => each.dispatchId === id)!
      builds.update(row.id, { status })
    },
    save: (change: Partial<QueueSettings>) => {
      world.config = { ...world.config, queue: { ...world.config.queue, ...change } }
      made.configChanged()
    },
  }
}

test('inside its hours it starts the list in order up to the builds at once, logs what held the next back, and goes on when one ends', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1, { priority: 3 }), itemOf(2, { priority: 2 }), itemOf(3, { priority: 1 }), itemOf(4, { priority: 9 })], ranks: new Map([[4, 1]]) })
  await q.queue.check()
  assert.deepEqual(q.started(), [4, 3])
  const held = q.entries().at(-1)!
  assert.deepEqual([held.dispatchId, held.decision, held.reason, held.note], [2, 'skipped', 'maxBuilds', '2 of 2 builds are running, and 1 more waits behind it'])
  q.end(4)
  await q.queue.check()
  assert.deepEqual(q.started(), [4, 3, 2])
  const first = q.entries().find((entry) => entry.dispatchId === 4)!
  assert.deepEqual([first.runner, first.model, first.buildId], ['claude', 'sonnet', 1])
})

test('nothing starts outside the active hours; the timer looks again when they open, and a build started before they closed is left alone', async (t) => {
  // Monday, 07:00
  const q = await startQueue(t, { items: [itemOf(1), itemOf(2)], now: '2026-10-26T11:00:00.000Z', queue: { maxBuilds: 1 } })
  await q.queue.check()
  assert.deepEqual(q.world.asked, [])
  assert.deepEqual(q.lines(), [[null, 'skipped', 'outsideHours']])
  assert.equal(q.world.time.nextAt(), at('2026-10-26T12:00:00Z'))
  assert.equal(q.queue.view().state, 'outsideHours')
  assert.equal(q.queue.view().opensAt, '2026-10-26T12:00:00Z')
  q.world.time.advance(hour)
  await waitFor(() => q.started().length === 1)
  // 18:00: the one that runs goes on, and nothing takes the place it leaves
  q.world.time.advance(10 * hour)
  assert.equal(q.world.builds.running().length, 1)
  q.end(1)
  await q.queue.check()
  assert.deepEqual(q.started(), [1])
  assert.equal(q.queue.view().state, 'outsideHours')
})

test('at its until the switch turns itself off, nothing starts after it, and the log says the end came', async (t) => {
  const until = '2026-10-26T14:30:00.000Z'
  const q = await startQueue(t, { items: [itemOf(1), itemOf(2)], queue: { until, maxBuilds: 1 } })
  await q.queue.check()
  assert.deepEqual(q.started(), [1])
  // a build runs all the while, so the looks before the end have no place to fill
  q.world.time.advance(queueTickMs)
  await waitFor(() => q.world.time.nextAt() === at(until))
  q.end(1)
  q.world.time.advance(queueTickMs)
  // off from that moment, before the save has been made
  assert.equal(q.queue.view().state, 'off')
  await waitFor(() => q.world.turnedOff.length > 0 && !q.world.config.queue.enabled)
  await q.queue.check()
  assert.deepEqual([q.world.config.queue.enabled, q.world.config.queue.until], [false, undefined])
  assert.deepEqual(q.started(), [1])
  assert.deepEqual(q.lines().filter(([, decision]) => decision !== 'skipped' && decision !== 'started'), [[null, 'turnedOff', 'until']])
  // and with the switch off no timer is left
  assert.equal(q.world.time.pending(), 0)
})

test('an end that cannot be saved still holds, and the save is tried again a minute later', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1)], queue: { until: monday } })
  q.world.failSave = true
  await q.queue.check()
  assert.deepEqual(q.world.asked, [])
  assert.equal(q.world.config.queue.enabled, true)
  assert.equal(q.world.time.nextAt(), at(monday) + 60_000)
  q.world.failSave = false
  q.world.time.advance(60_000)
  await waitFor(() => !q.world.config.queue.enabled)
})

test('the daily limit stops a start with its reason, counts only the queue\'s own starts of the local day, and is lifted at midnight; 0 is no limit', async (t) => {
  const items = [1, 2, 3, 4, 5].map((id) => itemOf(id))
  const everyDay = { ...hours, days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as QueueSettings['activeHours']['days'] }
  const q = await startQueue(t, { items, queue: { dailyLimit: 2, maxBuilds: 10, activeHours: everyDay } })
  // the owner's own start of the day, and a queue start of the day before, count for nothing
  for (const [id, actor, startedAt] of [[91, 'pit-view', monday], [92, queueActor, '2026-10-26T03:59:59.000Z']] as const) {
    const row = q.world.builds.create({ repo: 'octo-example/orbit', dispatchUrl: 'http://dispatch.example.test', dispatchId: id, actor, kind: 'start', continues: null, runner: 'claude', model: null, modelSource: 'slot', modelNotice: null, size: null, startedAt } as Parameters<typeof q.world.builds.create>[0])
    q.world.builds.update(row.id, { status: 'done', pid: 41 })
  }
  await q.queue.check()
  assert.deepEqual(q.started(), [1, 2])
  const held = q.entries().at(-1)!
  assert.deepEqual([held.dispatchId, held.reason, held.note], [3, 'dailyLimit', '2 of 2 builds were started today, and 2 more wait behind it'])
  assert.equal(q.queue.view().startedToday, 2)
  q.world.time.advance(24 * hour)
  await waitFor(() => q.started().length === 4)
  q.save({ dailyLimit: 0 })
  await waitFor(() => q.started().length === 5)
})

test('a manual task is never started: not from the list, and not when it was made manual since the list was read; the next item takes its place', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1, { executionPolicy: 'manual' }), itemOf(2), itemOf(3)] })
  q.world.tasks.set(2, { executionPolicy: 'manual' })
  await q.queue.check()
  assert.deepEqual(q.world.asked.map(([id]) => id), [2, 3])
  assert.deepEqual(q.started(), [3])
  assert.deepEqual(q.lines().slice(0, 2), [[1, 'skipped', 'manual'], [2, 'skipped', 'manual']].slice(0, 2))
  // Run queue holds to it too
  const run = await q.queue.runOnce()
  assert.deepEqual(run.started, [])
  assert.ok(run.skipped.some((skip) => skip.id === 1 && skip.why === 'manual'))
  assert.equal(q.world.asked.some(([id]) => id === 1), false)
})

test('a task someone else holds in Dispatch is passed over, and the next item starts', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1), itemOf(2)] })
  q.world.tasks.set(1, { holder: 'another-agent' })
  await q.queue.check()
  assert.deepEqual(q.lines(), [[1, 'skipped', 'claimed'], [2, 'started', null]].sort((a, b) => Number(a[0]) - Number(b[0])))
})

test('a provider ahead of pace, or one that cannot run, is skipped and the next is used; with none left nothing starts', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1), itemOf(2)], queue: { maxBuilds: 1 } })
  q.world.usage = usageOf({ claude: [55, 40], codex: [50, 45] })
  await q.queue.check()
  assert.deepEqual(q.world.asked, [[1, 'codex']])
  const skipped = q.entries().find((entry) => entry.reason === 'aheadOfPace')!
  assert.deepEqual([skipped.runner, skipped.note], ['claude', '55 percent of its week is used with 40 percent of the week gone, more than 10 points ahead'])
  q.end(1)
  // Codex is past 90 percent, and Claude is signed out
  q.world.usage = usageOf({ codex: [92, 95] })
  q.world.problems = { claude: 'Claude Code is signed out' }
  await q.queue.check()
  assert.deepEqual(q.world.asked, [[1, 'codex']])
  assert.deepEqual(q.lines().slice(-3), [['claude', 'skipped', 'providerProblem'], ['codex', 'skipped', 'overLimit'], [2, 'skipped', 'noRunner']])
  // the order is the setting's
  q.world.usage = null
  q.world.problems = {}
  q.save({ runners: ['codex', 'claude'] })
  await waitFor(() => q.world.asked.length === 2)
  assert.deepEqual(q.world.asked[1], [2, 'codex'])
})

test('a provider with no model for the task leaves it to the next one, and one item\'s refusal leaves the rest to go on', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1), itemOf(2), itemOf(3)] })
  q.world.refuse.set(1, (runner) => runner === 'claude' ? new BuildRefused(422, 'no invented model fits') : null)
  q.world.refuse.set(2, () => new BuildRefused(409, 'Dispatch does not have it ready now'))
  await q.queue.check()
  assert.deepEqual(q.world.asked, [[1, 'claude'], [1, 'codex'], [2, 'claude'], [3, 'claude']])
  assert.deepEqual(q.started(), [1, 3])
  assert.deepEqual(q.entries().find((entry) => entry.reason === 'refused')?.note, 'Claude: Dispatch does not have it ready now')
})

test('a refusal every item would meet ends the pass, and nothing is tried by itself for a while; Run queue tries at once', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1), itemOf(2)] })
  q.world.refuse.set(0, () => new BuildRefused(409, 'gh is signed in as nobody', true))
  await q.queue.check()
  await q.queue.check()
  assert.deepEqual(q.world.asked, [[1, 'claude']])
  await q.queue.runOnce()
  assert.equal(q.world.asked.length, 2)
  q.world.refuse.clear()
  q.world.time.advance(queuePauseMs)
  await waitFor(() => q.started().length === 2)
})

test('the switch turned off while a start is under way stops that start and every one after it', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1), itemOf(2)] })
  let letGo = (): void => {}
  q.world.gate = () => new Promise<void>((resolve) => {
    letGo = resolve
  })
  const pass = q.queue.check()
  await waitFor(() => q.world.asked.length === 1)
  q.save({ enabled: false })
  letGo()
  await pass
  assert.deepEqual(q.started(), [])
  assert.equal(q.world.asked.length, 1)
  assert.deepEqual(q.lines().filter(([, decision]) => decision === 'turnedOff'), [[null, 'turnedOff', null]])
})

test('a build begun by hand while a start is under way counts: the last check holds to the builds at once', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1)], queue: { maxBuilds: 1 } })
  q.world.gate = async () => {
    q.world.gate = null
    q.world.builds.create({ repo: 'octo-example/orbit', dispatchUrl: 'http://dispatch.example.test', dispatchId: 50, actor: 'pit-view', kind: 'start', continues: null, runner: 'claude', model: null, modelSource: 'slot', modelNotice: null, size: null, startedAt: monday } as Parameters<typeof q.world.builds.create>[0])
  }
  await q.queue.check()
  assert.deepEqual(q.started(), [])
  assert.deepEqual(q.lines(), [[1, 'skipped', 'maxBuilds']])
})

test('Run queue works with the switch off and outside the hours, once and within the limits, and says what it did', async (t) => {
  // Sunday
  const q = await startQueue(t, { items: [itemOf(1), itemOf(2), itemOf(3)], now: '2026-10-25T14:00:00.000Z', queue: { enabled: false } })
  await q.queue.check()
  assert.deepEqual(q.world.asked, [])
  const run = await q.queue.runOnce()
  assert.deepEqual(run.started.map(({ id, runner }) => [id, runner]), [[1, 'claude'], [2, 'claude']])
  assert.deepEqual(run.skipped.map(({ id, why }) => [id, why]), [[3, 'maxBuilds']])
  assert.equal(q.entries()[0]?.note, 'Run queue was pressed')
  // once: the place a build leaves is not filled
  q.end(1)
  await q.queue.check()
  assert.deepEqual(q.started(), [1, 2])
  assert.equal(q.queue.view().state, 'off')
})

test('two passes never overlap: a look asked for meanwhile is one more pass after it, and a second Run queue is refused', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1), itemOf(2)], queue: { maxBuilds: 1 } })
  let letGo = (): void => {}
  q.world.gate = () => new Promise<void>((resolve) => {
    letGo = resolve
  })
  const passes = [q.queue.check(), q.queue.check(), q.queue.check()]
  await waitFor(() => q.world.asked.length === 1)
  const run = q.queue.runOnce()
  assert.equal(q.queue.view().busy, true)
  await assert.rejects(q.queue.runOnce(), (error) => error instanceof QueueRefused && error.status === 409)
  letGo()
  await Promise.all(passes)
  assert.deepEqual((await run).started, [])
  assert.deepEqual(q.started(), [1])
  assert.equal(q.world.asked.length, 1)
})

test('a start that failed before its process began counts for nothing toward the daily limit; one under way counts', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1), itemOf(2)], queue: { dailyLimit: 2, maxBuilds: 10 } })
  const row = (id: number) => q.world.builds.create({ repo: 'octo-example/orbit', dispatchUrl: 'http://dispatch.example.test', dispatchId: id, actor: queueActor, kind: 'start', continues: null, runner: 'claude', model: null, modelSource: 'slot', modelNotice: null, size: null, startedAt: monday } as Parameters<typeof q.world.builds.create>[0])
  const since = (): number => q.world.store.startedSince(at(monday))
  const made = [row(91), row(92), row(93)]
  assert.equal(since(), 3, 'each is being started')
  for (const each of made) q.world.builds.update(each.id, { status: 'failed' })
  assert.equal(since(), 0)
  await q.queue.check()
  assert.deepEqual(q.started(), [1, 2])
  // one that ran and then failed did start
  q.end(1, 'failed')
  assert.equal(since(), 2)
})

test('an empty list is read again before it is taken as empty, by itself and by Run queue, so an item that has become ready is started', async (t) => {
  const q = await startQueue(t, { items: [] })
  await q.queue.check()
  assert.deepEqual([q.world.refreshes, q.started()], [1, []])
  q.world.onRefresh = () => {
    q.world.items = [itemOf(1), itemOf(2, { executionPolicy: 'manual' })]
  }
  q.world.time.advance(queueTickMs)
  await waitFor(() => q.started().length === 1)
  assert.deepEqual(q.lines(), [[2, 'skipped', 'manual'], [1, 'started', null]], 'what the read found is what the log is about')

  const pressed = await startQueue(t, { items: [], queue: { enabled: false } })
  pressed.world.onRefresh = () => {
    pressed.world.items = [itemOf(3)]
  }
  assert.deepEqual((await pressed.queue.runOnce()).started.map((build) => build.id), [3])
  assert.deepEqual(pressed.world.pressed, [true])
  // off, it reads nothing by itself
  await pressed.queue.check()
  assert.equal(pressed.world.refreshes, 1)
})

test('nothing starts on a list that may be old: neither the PRs nor Dispatch unread', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1)] })
  q.world.fresh = false
  await q.queue.check()
  q.world.fresh = true
  q.world.unread = 'Dispatch cannot be reached'
  await q.queue.check()
  assert.deepEqual(q.world.asked, [])
  assert.deepEqual(q.lines(), [[null, 'skipped', 'prsUnread'], [null, 'skipped', 'dispatchUnread']])
})

test('while it is open it looks again by itself, and a skip that repeats extends its line', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1, { executionPolicy: 'manual' })] })
  await q.queue.check()
  assert.equal(q.world.time.nextAt(), at(monday) + queueTickMs)
  q.world.time.advance(queueTickMs)
  await waitFor(() => q.entries()[0]?.count === 2)
  const [line, ...rest] = q.entries()
  assert.deepEqual(rest, [])
  assert.deepEqual([line?.at, line?.lastAt], ['2026-10-26T14:00:00Z', '2026-10-26T14:15:00Z'])
})

test('closing waits for the start under way, starts nothing after it, and refuses a Run queue that waits', async (t) => {
  const q = await startQueue(t, { items: [itemOf(1), itemOf(2)] })
  let letGo = (): void => {}
  q.world.gate = () => new Promise<void>((resolve) => {
    letGo = resolve
  })
  void q.queue.check()
  await waitFor(() => q.world.asked.length === 1)
  const run = assert.rejects(q.queue.runOnce(), (error) => error instanceof QueueRefused && error.status === 503)
  const closing = q.queue.close()
  letGo()
  await closing
  await run
  assert.equal(q.world.asked.length, 1)
  assert.deepEqual(q.started(), [])
  assert.equal(q.world.time.pending(), 0)
})

test('the log keeps its newest lines up to its ceiling, forgets those past its days, and never shows another repository\'s', async (t) => {
  const { dir, cleanup } = await tempDir()
  const work = openWorkStore({ stateDir: dir })
  t.after(async () => {
    work.close()
    await cleanup()
  })
  const time = fakeTime(monday)
  const store = openQueueStore({ db: work.db, clock: time.clock, ceiling: 3 })
  store.log([1, 2, 3, 4].map((dispatchId) => ({ repo: 'octo-example/orbit', dispatchId, decision: 'skipped', reason: 'manual' })))
  store.log([{ repo: 'octo-example/other', decision: 'turnedOn' }])
  assert.deepEqual(store.entries('octo-example/orbit', 14).map((entry) => entry.dispatchId), [4, 3])
  time.advance(2 * 24 * hour)
  assert.equal(store.prune(1), 3)
  assert.deepEqual(store.entries('octo-example/orbit', 14), [])
})

test('an item\'s rank is the best of its linked lines in the newest ranking, and a link taken away counts for nothing', async (t) => {
  const { dir, cleanup } = await tempDir()
  const work = openWorkStore({ stateDir: dir })
  t.after(async () => {
    work.close()
    await cleanup()
  })
  work.db.exec(`INSERT INTO today (batch_id, rank, number, why) VALUES (1, 1, 43, NULL), (2, 1, 41, NULL), (2, 2, 42, NULL), (2, 3, 43, NULL), (2, 4, 44, NULL);
    INSERT INTO links (dispatch_id, kind, ref, removed_at) VALUES (1001, 'register', '43', NULL), (1001, 'register', '42', NULL), (1002, 'register', '41', '${monday}'), (1003, 'register', '44', NULL), (1004, 'pr', '41', NULL)`)
  assert.deepEqual([...openQueueStore({ db: work.db, clock: fakeTime().clock }).ranks()].sort(), [[1001, 2], [1003, 4]])
})
