// test/notify.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import type { RunStatus } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import type { OpenRow, OtherRow } from '../src/derive.ts'
import { createGh } from '../src/github.ts'
import type { RawOpenPr, RawOpenResponse } from '../src/github.ts'
import {
  appleScript, bannerKinds, baselineOf, compareRows, createNotifier, noticeOf, osascriptArgs, noRowState, rowEvents, rowState, runEvent, systemDeliver,
} from '../src/notify.ts'
import type { Exec, Notice, NotifyEvent } from '../src/notify.ts'
import { createPoller } from '../src/poller.ts'
import type { Patch } from '../src/poller.ts'
import type { StoredReviews } from '../src/autoreview.ts'
import { scenario } from './fixtures/scenario.ts'
import { closedSearch, failed, fakeRunner, fakeTime, field, gate, ok, openPage1, openPage2, singlePr } from './helpers.ts'
import type { Gate } from './helpers.ts'

const nowhere = '/nonexistent/pit-view-test-home'

// edits to the raw PRs of the next cycle, by PR number
type Edit = (pr: RawOpenPr, all: Map<number, RawOpenPr>) => RawOpenPr

const harness = async (config: Partial<Config> = {}) => {
  const time = fakeTime()
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const events: NotifyEvent[] = []
  // `gate` holds page 2 of the open list, and `singleGate` holds every one-PR fetch, until the test releases them; `singleFail` makes a one-PR fetch fail, and `singleClosed` makes one find the PR merged; `omit` leaves PRs out of the open list
  const state = { edits: new Map<number, Edit>(), omit: new Set<number>(), fail: false, single: new Map<number, Edit>(), singleFail: false, singleClosed: false, gate: undefined as Gate | undefined, singleGate: undefined as Gate | undefined }
  const base = new Map<number, RawOpenPr>()
  for (const raw of [await openPage1(), await openPage2()]) {
    for (const pr of raw.data.repository!.pullRequests.nodes) base.set(pr.number, pr)
  }
  const edited = (raw: RawOpenResponse, edits: Map<number, Edit>): RawOpenResponse => {
    const repository = raw.data.repository!
    const nodes = repository.pullRequests.nodes.filter((pr) => !state.omit.has(pr.number)).map((pr) => edits.get(pr.number)?.(pr, base) ?? pr)
    return { data: { ...raw.data, repository: { ...repository, pullRequests: { ...repository.pullRequests, nodes } } } }
  }
  const runner = fakeRunner(async (args) => {
    if (args[0] === 'auth' && args[1] === 'token') return ok('gho_fixture_token\n')
    const query = field(args, 'query') ?? ''
    if (query.includes('query OpenPullRequests')) {
      if (field(args, 'after') === undefined) return ok(JSON.stringify(edited(await openPage1(), state.edits)))
      await state.gate?.hold()
      if (state.fail) return failed('HTTP 502')
      return ok(JSON.stringify(edited(await openPage2(), state.edits)))
    }
    if (query.includes('query ClosedPullRequests')) return ok(JSON.stringify(await closedSearch()))
    if (query.includes('query SinglePullRequest')) {
      await state.singleGate?.hold()
      if (state.singleFail) return failed('HTTP 502')
      const number = Number(field(args, 'number'))
      const single = await singlePr(number, state.singleClosed ? { state: 'MERGED' } : undefined)
      const pr = single.data.repository!.pullRequest!
      const edit = state.single.get(number)
      return ok(JSON.stringify({ data: { ...single.data, repository: { ...single.data.repository!, pullRequest: edit === undefined ? pr : { ...edit(pr, base), state: 'OPEN' } } } }))
    }
    return failed(`no answer for gh ${args.join(' ')}`)
  })
  const settings = { current: { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, ...config } }
  const patches: Patch[] = []
  // a poller over the shared cache; a second one stands for a restarted server
  const build = (beforeCycle?: () => Promise<void>, reports?: StoredReviews) => createPoller({
    cache,
    gh: createGh(runner.runner),
    clock: time.clock,
    timers: time.timers,
    config: () => settings.current,
    home: nowhere,
    timeZone: scenario.timeZone,
    emit: (patch) => patches.push(patch),
    pageSize: scenario.pageSize,
    notify: (found) => events.push(...found),
    beforeCycle,
    reports,
  })
  const poller = build()
  // one finished cycle; the clock moves on so the next is its own
  const cycle = async (): Promise<NotifyEvent[]> => {
    const before = events.length
    poller.refresh('manual')
    await poller.idle()
    time.advance(60_000)
    return events.slice(before)
  }
  const cycleOf = async (other: ReturnType<typeof build>): Promise<NotifyEvent[]> => {
    const before = events.length
    other.refresh('manual')
    await other.idle()
    time.advance(60_000)
    return events.slice(before)
  }
  return { poller, build, cycleOf, cache, state, events, patches, cycle, settings, time, runner }
}

// 104 is mine and awaiting review; these turn it into each watched state
const asChangesRequested: Edit = (pr, all) => {
  const from = all.get(101)!
  return { ...pr, reviewDecision: from.reviewDecision, latestReviews: from.latestReviews, reviewRequests: from.reviewRequests, headRefOid: from.headRefOid, headCommit: from.headCommit, recentCommits: from.recentCommits }
}
// 102 is mine and ready; as a draft it is not
const asDraft: Edit = (pr) => ({ ...pr, isDraft: true })
// 113 is someone else's with no request; 109 asks the viewer
const asRequested: Edit = (pr, all) => ({ ...pr, reviewRequests: all.get(109)!.reviewRequests })
// 120 is mine; 109's head commit has failing checks
const asFailing: Edit = (pr, all) => ({ ...pr, headCommit: all.get(109)!.headCommit })

const only = (events: NotifyEvent[]): [string, number][] => events.map((event) => [event.kind, event.number])

const otherRepo = 'octo-example/elsewhere'

// a cached run of a PR in some repo, `startedAt` as an ISO time
const makeRun = (cache: ReturnType<typeof openCache>, repo: string, number: number, startedAt: string, status: RunStatus = 'running') =>
  cache.createRun({
    repo, number, command: 'review-pr', args: [String(number)], label: 'Review', runner: 'claude', cwd: '~/dev/orbit',
    sessionId: null, pid: null, pidStartedAt: null, startedAt, lastStepAt: null, step: null, stepState: null,
    finishedAt: status === 'running' ? null : startedAt, status, result: null, note: null, costUsd: null, resume: null,
  }, (id) => `~/runs/${id}`)

// a time before the poller's own start, and the present
const earlier = (time: { clock: { now: () => number } }): string => new Date(time.clock.now() - 3_600_000).toISOString()
const nowIso = (time: { clock: { now: () => number } }): string => new Date(time.clock.now()).toISOString()

test('the scenario rows have the states the edits below rely on', async () => {
  const { poller } = await harness()
  poller.refresh('manual')
  await poller.idle()
  const view = await poller.view()
  const rows = new Map([...view.mine.groups, ...view.others.groups].flatMap((group) => group.rows.map((row) => [row.number, rowState(row)] as const)))
  assert.equal(rows.get(101)?.changesRequested, true)
  assert.equal(rows.get(102)?.readyToMerge, true)
  assert.equal(rows.get(109)?.reviewRequested, true)
  assert.equal(rows.get(104)?.changesRequested, false)
  assert.equal(rows.get(113)?.reviewRequested, false)
  assert.equal(rows.get(120)?.ciFailing, false)
  poller.stop()
})

test('nothing fires for the first load, whatever the rows hold, and nothing fires for an unchanged cycle', async () => {
  const { cycle, poller } = await harness()
  assert.deepEqual(await cycle(), [])
  assert.deepEqual(await cycle(), [])
  poller.stop()
})

test('each kind fires once, when its condition turns true', async () => {
  const cases: [string, number, Edit, Edit | null][] = [
    ['changesRequested', 104, asChangesRequested, null],
    ['readyToMerge', 102, asDraft, null],
    ['reviewRequested', 113, asRequested, null],
    ['ciFailing', 120, asFailing, null],
  ]
  for (const [kind, number, edit] of cases) {
    const { cycle, poller, state } = await harness()
    // the first load holds the PR in the opposite state (a draft, for ready to merge)
    if (kind === 'readyToMerge') state.edits.set(number, asDraft)
    await cycle()
    if (kind === 'readyToMerge') state.edits.delete(number)
    else state.edits.set(number, edit)
    assert.deepEqual(only(await cycle()), [[kind, number]], kind)
    assert.deepEqual(await cycle(), [], `${kind} does not fire again`)
    poller.stop()
  }
})

test('a condition that turns off and on again fires on the way back, not on the way off', async () => {
  const { cycle, poller, state } = await harness()
  await cycle()
  state.edits.set(102, asDraft)
  assert.deepEqual(await cycle(), [])
  state.edits.delete(102)
  assert.deepEqual(only(await cycle()), [['readyToMerge', 102]])
  poller.stop()
})

test('a failed cycle fires nothing, and the next good one fires the transition once', async () => {
  const { cycle, poller, state } = await harness()
  await cycle()
  state.edits.set(113, asRequested)
  state.fail = true
  assert.deepEqual(await cycle(), [])
  state.fail = false
  assert.deepEqual(only(await cycle()), [['reviewRequested', 113]])
  assert.deepEqual(await cycle(), [])
  poller.stop()
})

test('a one-PR refresh fires the transition it finds, once', async () => {
  const { cycle, poller, state, events } = await harness()
  await cycle()
  state.single.set(113, asRequested)
  await poller.refreshPr(113)
  assert.deepEqual(only(events), [['reviewRequested', 113]])
  await poller.refreshPr(113)
  assert.deepEqual(only(events), [['reviewRequested', 113]])
  poller.stop()
})

test('a one-PR refresh during the first load fires nothing', async () => {
  const { poller, state, events } = await harness()
  state.single.set(113, asRequested)
  await poller.refreshPr(113)
  assert.deepEqual(events, [])
  poller.stop()
})

test('a request removed from a PR the viewer never reviewed moves it to Waiting on author on the next cycle, and asking again moves it back and fires once', async () => {
  const { poller, cycle, state } = await harness()
  const groupOf113 = async (): Promise<[string, string[]]> => {
    const row = [...(await poller.view()).others.groups.flatMap((group) => group.rows)].find((found) => found.number === 113)
    assert.ok(row?.section === 'others')
    return [row.group, row.flags.map((flag) => flag.kind)]
  }
  // #113 is never reviewed by the viewer; requested of them on the first load
  state.edits.set(113, asRequested)
  assert.deepEqual(await cycle(), [])
  assert.deepEqual(await groupOf113(), ['yourMove', ['requestedOfYou']])
  // the request is removed: the next cycle moves it to Waiting on author, and a request going away fires nothing
  state.edits.delete(113)
  assert.deepEqual(await cycle(), [])
  assert.deepEqual(await groupOf113(), ['waitingOnAuthor', []])
  const tiles = (await poller.view()).tiles
  // Your move holds #106, #107, and #109; Waiting on author #108, #111, #112, #113, #116, and #118
  assert.deepEqual([tiles.yourMove, tiles.waitingOnAuthor], [3, 6])
  // asked again, it is the viewer's move again, and the request fires
  state.edits.set(113, asRequested)
  assert.deepEqual(only(await cycle()), [['reviewRequested', 113]])
  assert.deepEqual(await groupOf113(), ['yourMove', ['requestedOfYou']])
  poller.stop()
})

test('a PR with no previous state has no transition, and later changes to it fire', async () => {
  const { poller } = await harness()
  poller.refresh('manual')
  await poller.idle()
  const view = await poller.view()
  const rows = new Map([...view.mine.groups, ...view.others.groups].flatMap((group) => group.rows.map((row) => [row.number, row] as const)))
  const requested = rows.get(109)! as OtherRow
  const others = [...rows.values()].filter((row) => row.number !== 109)
  const baseline = baselineOf(scenario.repo, scenario.viewer, others, true)
  // 109 already requests a review but has no previous state: no transition fires, only newForReview, since it arrives in Your move awaiting the viewer's review (failing CI no longer holds it in Waiting on author), and its state is recorded
  assert.deepEqual(only(compareRows(baseline, rows)), [['newForReview', 109]])
  assert.deepEqual(compareRows(baseline, rows), [])
  const cleared = { ...requested, flags: requested.flags.filter((flag) => flag.kind !== 'requestedOfYou') }
  assert.deepEqual(compareRows(baseline, new Map([...rows, [109, cleared]])), [])
  assert.deepEqual(only(compareRows(baseline, rows)), [['reviewRequested', 109]])
  poller.stop()
})

// the rows of one finished cycle, by number
const cycleRows = async (): Promise<Map<number, OpenRow>> => {
  const { poller } = await harness()
  poller.refresh('manual')
  await poller.idle()
  const view = await poller.view()
  poller.stop()
  return new Map([...view.mine.groups, ...view.others.groups].flatMap((group) => group.rows.map((row) => [row.number, row] as const)))
}

// an Others' row that awaits the viewer's review: in Your move with no Re-review flag. A derived row is there only while it is requested of the viewer (a PR the viewer never reviewed and is not requested on waits on its author), but compareRows reads the group and flags alone, so these rows are built by hand, with or without the flag
const awaiting = (row: OtherRow, patch: Partial<OtherRow> = {}): OtherRow => ({ ...row, group: 'yourMove', flags: [], ...patch })

test('a PR that arrives awaiting the viewer\'s review fires newForReview once, requested or not, and nothing else', async () => {
  const rows = await cycleRows()
  const plain = awaiting(rows.get(113) as OtherRow)
  for (const row of [plain, { ...plain, flags: [{ kind: 'requestedOfYou' as const, label: 'Requested of you' }] }]) {
    const others = [...rows.values()].filter((other) => other.number !== 113)
    const baseline = baselineOf(scenario.repo, scenario.viewer, others, true)
    assert.deepEqual(only(compareRows(baseline, new Map([...rows, [113, row]]))), [['newForReview', 113]])
    assert.deepEqual(compareRows(baseline, new Map([...rows, [113, row]])), [])
  }
})

test('a PR that arrives in another group, as the viewer\'s own, waiting on a re-review, stale, or on the first load fires no newForReview', async () => {
  const rows = await cycleRows()
  const other = rows.get(113) as OtherRow
  for (const row of [
    awaiting(other, { group: 'waitingOnAuthor' }), awaiting(other, { group: 'bots' }), awaiting(other, { flags: [{ kind: 'reReview', label: 'Re-review · new commits' }] }),
    awaiting(other, { freshness: { ...other.freshness, state: 'stale' } }),
  ]) {
    const baseline = baselineOf(scenario.repo, scenario.viewer, [...rows.values()].filter((found) => found.number !== 113), true)
    assert.deepEqual(compareRows(baseline, new Map([...rows, [113, row]])), [])
  }
  const mine = baselineOf(scenario.repo, scenario.viewer, [...rows.values()].filter((found) => found.number !== 104), true)
  assert.deepEqual(compareRows(mine, rows), [])
  const first = baselineOf(scenario.repo, scenario.viewer, [], false)
  assert.deepEqual(compareRows(first, new Map([...rows, [113, awaiting(other)]])), [])
  assert.deepEqual(compareRows(baselineOf(scenario.repo, scenario.viewer, [], false), new Map([[113, awaiting(other)]]), 113), [])
})

test('a PR that comes to await the viewer\'s review fires newForReview once while it stays open, however often conflicts or a review send it to Waiting on author and back', async () => {
  const rows = await cycleRows()
  const other = rows.get(113) as OtherRow
  const waiting = new Map<number, OpenRow>([...rows, [113, awaiting(other, { group: 'waitingOnAuthor' })]])
  const ready = new Map<number, OpenRow>([...rows, [113, awaiting(other)]])
  const baseline = baselineOf(scenario.repo, scenario.viewer, [...waiting.values()], true)
  assert.deepEqual(compareRows(baseline, waiting), [])
  assert.deepEqual(only(compareRows(baseline, ready)), [['newForReview', 113]])
  assert.deepEqual(compareRows(baseline, waiting), [])
  assert.deepEqual(compareRows(baseline, ready), [])
  // nor when it closes and is opened again
  const gone = new Map([...rows].filter(([number]) => number !== 113))
  assert.deepEqual(compareRows(baseline, gone), [])
  assert.deepEqual(compareRows(baseline, ready), [])
})

test('one change that is both a request and a PR newly awaiting review is the request alone', async () => {
  const rows = await cycleRows()
  const other = rows.get(113) as OtherRow
  const baseline = baselineOf(scenario.repo, scenario.viewer, [...rows.values()].map((row) => row.number === 113 ? awaiting(other, { group: 'waitingOnAuthor' }) : row), true)
  const asked = awaiting(other, { flags: [{ kind: 'requestedOfYou', label: 'Requested of you' }] })
  assert.deepEqual(only(compareRows(baseline, new Map([...rows, [113, asked]]))), [['reviewRequested', 113]])
})

test('an uninitialized baseline stays silent through its first full comparison, even an empty one, and a PR that arrives after it fires', async () => {
  const { poller } = await harness()
  poller.refresh('manual')
  await poller.idle()
  const view = await poller.view()
  const rows = new Map([...view.mine.groups, ...view.others.groups].flatMap((group) => group.rows.map((row) => [row.number, row] as const)))
  // the first load records every row and fires nothing
  const loaded = baselineOf(scenario.repo, scenario.viewer, [], false)
  assert.deepEqual(compareRows(loaded, rows), [])
  assert.equal(loaded.initialized, true)
  // a successful poll that found no open PRs initializes it as well
  const empty = baselineOf(scenario.repo, scenario.viewer, [], false)
  assert.equal(empty.initialized, false)
  assert.deepEqual(compareRows(empty, new Map()), [])
  assert.equal(empty.initialized, true)
  const other = rows.get(113) as OtherRow
  assert.deepEqual(only(compareRows(empty, new Map([[113, awaiting(other)]]))), [['newForReview', 113]])
  // so does a cache with a successful cycle recorded and no rows
  const cached = baselineOf(scenario.repo, scenario.viewer, [], true)
  assert.deepEqual(only(compareRows(cached, new Map([[113, awaiting(other)]]), 113)), [['newForReview', 113]])
  poller.stop()
})

test('a baseline that becomes empty stays initialized: a PR that arrives later fires on a one-PR refresh or the next comparison', async () => {
  const { poller } = await harness()
  poller.refresh('manual')
  await poller.idle()
  const view = await poller.view()
  const rows = new Map([...view.mine.groups, ...view.others.groups].flatMap((group) => group.rows.map((row) => [row.number, row] as const)))
  const baseline = baselineOf(scenario.repo, scenario.viewer, [...rows.values()], true)
  assert.deepEqual(compareRows(baseline, rows), [])
  // every row removed: the baseline is empty, and still initialized
  assert.deepEqual(compareRows(baseline, new Map()), [])
  assert.equal(baseline.initialized, true)
  const other = rows.get(113) as OtherRow
  assert.deepEqual(only(compareRows(baseline, new Map([[113, awaiting(other)]]), 113)), [['newForReview', 113]])
  // each PR is new for review once while the baseline lasts, so #113 coming back again fires nothing
  assert.deepEqual(compareRows(baseline, new Map()), [])
  assert.deepEqual(compareRows(baseline, new Map([[113, awaiting(other)]])), [])
  poller.stop()
})

test('a new PR awaiting the viewer after a successful poll that found no open PRs fires newForReview, and a restart announces nothing', async () => {
  const { poller, build, cycle, cycleOf, state, events } = await harness()
  for (const raw of [await openPage1(), await openPage2()]) {
    for (const pr of raw.data.repository!.pullRequests.nodes) state.omit.add(pr.number)
  }
  // the first poll finds no open PRs, and fires nothing
  assert.deepEqual(await cycle(), [])
  // #109 asks for the viewer's review: it arrives on the next poll, and fires
  state.omit.delete(109)
  assert.deepEqual(only(await cycle()), [['newForReview', 109]])
  assert.deepEqual(await cycle(), [])
  // and on a one-PR refresh too, once every row has gone again
  state.omit.add(109)
  assert.deepEqual(await cycle(), [])
  const before = events.length
  state.single.set(113, asRequested)
  await poller.refreshPr(113)
  assert.deepEqual(only(events.slice(before)), [['newForReview', 113]])
  poller.stop()
  // a restart announces nothing: its next poll finds no open PRs again, and the next PR to arrive fires
  const restarted = build()
  assert.deepEqual(await cycleOf(restarted), [])
  state.omit.delete(109)
  assert.deepEqual(only(await cycleOf(restarted)), [['newForReview', 109]])
  restarted.stop()
  // a restart over a cache that holds the PR announces it no more
  const again = build()
  assert.deepEqual(await cycleOf(again), [])
  again.stop()
})

test('while the viewer is unresolved nothing compares, and the first comparison after resolution is a baseline', async () => {
  const { poller, build, cycleOf, cycle, settings, state } = await harness()
  await cycle()
  poller.stop()
  // a restarted server whose viewer is still unknown, and which learns it in beforeCycle
  settings.current = { ...settings.current, viewer: '' }
  const restarted = build(async () => { settings.current = { ...settings.current, viewer: scenario.viewer } })
  assert.deepEqual(await cycleOf(restarted), [])
  state.edits.set(113, asRequested)
  assert.deepEqual(only(await cycleOf(restarted)), [['reviewRequested', 113]])
  restarted.stop()
})

test('a viewer change rebuilds the baseline silently', async () => {
  const { poller, cycle, settings } = await harness({ viewer: 'someone-else' })
  await cycle()
  const before = settings.current
  settings.current = { ...before, viewer: scenario.viewer }
  await poller.configChanged(before)
  assert.deepEqual(await cycle(), [])
  poller.stop()
})

// the setting is moved away and back, each step reported to the poller as Settings would
const awayAndBack = async (poller: { configChanged: (before: Config) => Promise<void> }, settings: { current: Config }, away: Partial<Config>): Promise<void> => {
  const home = settings.current
  settings.current = { ...home, ...away }
  await poller.configChanged(home)
  const gone = settings.current
  settings.current = home
  await poller.configChanged(gone)
}

for (const [name, away] of [['repository', { repo: otherRepo }], ['viewer', { viewer: 'someone-else' }]] as const) {
  test(`a cycle in flight while the ${name} is changed away and back notifies nothing and leaves a fresh baseline`, async () => {
    const { poller, cycle, settings, state, events } = await harness()
    await cycle()
    state.edits.set(113, asRequested)
    const held = gate()
    state.gate = held
    poller.refresh('manual')
    await held.reached
    await awayAndBack(poller, settings, away)
    held.release()
    await poller.idle()
    assert.deepEqual(events, [])
    state.gate = undefined
    // the empty baseline records the rows without firing, and only a change after that fires
    assert.deepEqual(await cycle(), [])
    state.edits.set(120, asFailing)
    assert.deepEqual(only(await cycle()), [['ciFailing', 120]])
    poller.stop()
  })
}

test('a cycle that finishes after a second away-and-back notifies nothing', async () => {
  const { poller, cycle, settings, state, events } = await harness()
  await cycle()
  state.edits.set(113, asRequested)
  const held = gate()
  state.gate = held
  poller.refresh('manual')
  await held.reached
  await awayAndBack(poller, settings, { repo: otherRepo })
  await awayAndBack(poller, settings, { viewer: 'someone-else' })
  held.release()
  await poller.idle()
  assert.deepEqual(events, [])
  state.gate = undefined
  // the empty baseline records the rows without firing, and only a change after that fires
  assert.deepEqual(await cycle(), [])
  state.edits.set(120, asFailing)
  assert.deepEqual(only(await cycle()), [['ciFailing', 120]])
  poller.stop()
})

test('a one-PR refresh that started before an away-and-back notifies nothing and leaves a fresh baseline', async () => {
  const { poller, cycle, settings, state, events } = await harness()
  await cycle()
  state.single.set(113, asRequested)
  // a cycle held in flight, so the configuration change starts no baseline-building fetch of its own
  const heldCycle = gate()
  state.gate = heldCycle
  poller.refresh('manual')
  await heldCycle.reached
  const heldRefresh = gate()
  state.singleGate = heldRefresh
  const refreshing = poller.refreshPr(113)
  await heldRefresh.reached
  await awayAndBack(poller, settings, { viewer: 'someone-else' })
  heldRefresh.release()
  await refreshing
  assert.deepEqual(events, [])
  heldCycle.release()
  await poller.idle()
  assert.deepEqual(events, [])
  state.gate = undefined
  state.singleGate = undefined
  // the empty baseline records the rows without firing, and only a change after that fires
  assert.deepEqual(await cycle(), [])
  state.edits.set(120, asFailing)
  assert.deepEqual(only(await cycle()), [['ciFailing', 120]])
  poller.stop()
})

test('a one-PR refresh that began before a completed cycle omitted the uncached PR leaves no row and no stale baseline, so the PR coming back is new and fires no transition', async () => {
  const { poller, cycle, cache, state } = await harness()
  state.omit.add(113)
  await cycle()
  const held = gate()
  state.singleGate = held
  const refreshing = poller.refreshPr(113)
  await held.reached
  await cycle()
  held.release()
  // the answer is what the cache holds, not the older read's open
  assert.equal((await refreshing).outcome, 'closed')
  assert.equal(cache.readView(scenario.repo).open.some((row) => row.number === 113), false)
  state.singleGate = undefined
  // had the stale row entered the baseline, this would read as a transition, a review request; a row with no previous state records and fires only that it is new for review
  state.omit.clear()
  state.edits.set(113, asRequested)
  assert.deepEqual(only(await cycle()), [['newForReview', 113]])
  poller.stop()
})

test('a one-PR refresh that began before a cycle and landed during it leaves the board and the baseline when the cycle completes without the PR', async () => {
  const { poller, cycle, cache, state, patches } = await harness()
  state.omit.add(113)
  await cycle()
  const heldRefresh = gate()
  state.singleGate = heldRefresh
  const refreshing = poller.refreshPr(113)
  await heldRefresh.reached
  const heldCycle = gate()
  state.gate = heldCycle
  poller.refresh('manual')
  await heldCycle.reached
  heldRefresh.release()
  assert.equal((await refreshing).outcome, 'open')
  assert.equal(cache.readView(scenario.repo).open.some((row) => row.number === 113), true)
  heldCycle.release()
  await poller.idle()
  assert.equal(cache.readView(scenario.repo).open.some((row) => row.number === 113), false)
  assert.ok(patches.some((patch) => patch.removed.includes(113)))
  state.gate = undefined
  state.singleGate = undefined
  state.omit.clear()
  state.edits.set(113, asRequested)
  // the refreshed row was unrequested and never reviewed, so it waited on its author and was never new for review; back and requested, it is new for review once. Had the stale row stayed in the baseline, this would read as a transition, a review request, instead
  assert.deepEqual(only(await cycle()), [['newForReview', 113]])
  assert.deepEqual(await cycle(), [])
  poller.stop()
})

test('a one-PR close that lost to a newer cycle answers with what the cache holds, and the row stays', async () => {
  const { poller, cycle, cache, state } = await harness()
  await cycle()
  state.singleClosed = true
  const held = gate()
  state.singleGate = held
  const refreshing = poller.refreshPr(113)
  await held.reached
  await cycle()
  held.release()
  assert.equal((await refreshing).outcome, 'open')
  assert.equal(cache.readView(scenario.repo).open.some((row) => row.number === 113), true)
  poller.stop()
})

test('a stale cycle resuming from beforeCycle that then fails installs nothing, so the next good cycle rebuilds from the cache and fires what it finds', async () => {
  const { poller, build, cycleOf, cycle, settings, state, events } = await harness()
  await cycle()
  poller.stop()
  let held: Gate | undefined
  const gated = build(async () => { await held?.hold() })
  assert.deepEqual(await cycleOf(gated), [])
  const resuming = gate()
  held = resuming
  state.fail = true
  gated.refresh('manual')
  await resuming.reached
  await awayAndBack(gated, settings, { viewer: 'someone-else' })
  resuming.release()
  await gated.idle()
  assert.deepEqual(events, [])
  held = undefined
  state.fail = false
  state.edits.set(113, asRequested)
  // an empty baseline left by the failed cycle would absorb this transition silently
  assert.deepEqual(only(await cycleOf(gated)), [['reviewRequested', 113]])
  assert.deepEqual(await cycleOf(gated), [])
  gated.stop()
})

test('a stale cycle resuming from beforeCycle that then succeeds compares nothing and leaves a fresh baseline', async () => {
  const { poller, build, cycleOf, cycle, settings, state, events } = await harness()
  await cycle()
  poller.stop()
  let held: Gate | undefined
  const gated = build(async () => { await held?.hold() })
  assert.deepEqual(await cycleOf(gated), [])
  state.edits.set(113, asRequested)
  const resuming = gate()
  held = resuming
  gated.refresh('manual')
  await resuming.reached
  await awayAndBack(gated, settings, { viewer: 'someone-else' })
  resuming.release()
  await gated.idle()
  assert.deepEqual(events, [])
  held = undefined
  assert.deepEqual(await cycleOf(gated), [])
  state.edits.set(120, asFailing)
  assert.deepEqual(only(await cycleOf(gated)), [['ciFailing', 120]])
  gated.stop()
})

test('a stale one-PR refresh that fails installs nothing, so the next good cycle rebuilds from the cache and fires what it finds', async () => {
  const { poller, cycle, settings, state, events } = await harness()
  await cycle()
  // a cycle held in flight, which also fails, so nothing but the refresh could install a baseline
  const heldCycle = gate()
  state.gate = heldCycle
  state.fail = true
  poller.refresh('manual')
  await heldCycle.reached
  const heldRefresh = gate()
  state.singleGate = heldRefresh
  state.singleFail = true
  const refreshing = poller.refreshPr(113)
  await heldRefresh.reached
  await awayAndBack(poller, settings, { viewer: 'someone-else' })
  heldRefresh.release()
  assert.equal((await refreshing).outcome, 'failed')
  heldCycle.release()
  await poller.idle()
  assert.deepEqual(events, [])
  state.gate = undefined
  state.singleGate = undefined
  state.fail = false
  state.singleFail = false
  state.edits.set(113, asRequested)
  // an empty baseline left by the failed refresh would absorb this transition silently
  assert.deepEqual(only(await cycle()), [['reviewRequested', 113]])
  poller.stop()
})

// another repository is on show, with a cycle of it held so that the switch below starts no fetch of its own; a one-PR refresh of the repository already filled, as a write there would ask, is held at its fetch; then that repository comes into effect, each step reported to the poller as Settings would
const refreshCaughtBySwitch = async () => {
  const h = await harness()
  await h.cycle()
  const home = h.settings.current
  const heldCycle = gate()
  h.state.gate = heldCycle
  h.settings.current = { ...home, repo: otherRepo }
  await h.poller.configChanged(home)
  await heldCycle.reached
  const heldRefresh = gate()
  h.state.singleGate = heldRefresh
  const refreshing = h.poller.refreshPrAfterWrite(scenario.repo, 113)
  await heldRefresh.reached
  const away = h.settings.current
  h.settings.current = home
  await h.poller.configChanged(away)
  return { ...h, heldCycle, heldRefresh, refreshing }
}

test('a one-PR refresh started for a repository not on show, which comes into effect while it fetches, compares nothing and leaves a fresh baseline', async () => {
  const { poller, cycle, state, events, heldCycle, heldRefresh, refreshing } = await refreshCaughtBySwitch()
  state.single.set(113, asRequested)
  heldRefresh.release()
  assert.equal((await refreshing).outcome, 'open')
  assert.deepEqual(events, [])
  // the cycle the switch asked for finds a real change, which a baseline built from the cache would fire and the empty one records
  state.edits.set(113, asRequested)
  state.edits.set(120, asFailing)
  state.gate = undefined
  heldCycle.release()
  await poller.idle()
  assert.deepEqual(events, [])
  assert.deepEqual(await cycle(), [])
  // a positive control: the next real change fires, and fires once
  state.edits.set(104, asChangesRequested)
  assert.deepEqual(only(await cycle()), [['changesRequested', 104]])
  assert.deepEqual(await cycle(), [])
  poller.stop()
})

test('a one-PR refresh started for a repository not on show that fails installs nothing, so the next good cycle rebuilds from the cache and fires what it finds', async () => {
  const { poller, cycle, state, events, heldCycle, heldRefresh, refreshing } = await refreshCaughtBySwitch()
  state.singleFail = true
  heldRefresh.release()
  assert.equal((await refreshing).outcome, 'failed')
  assert.deepEqual(events, [])
  state.edits.set(120, asFailing)
  state.gate = undefined
  heldCycle.release()
  await poller.idle()
  // an empty baseline left by the failed refresh would absorb this transition silently
  assert.deepEqual(only(events), [['ciFailing', 120]])
  assert.deepEqual(await cycle(), [])
  poller.stop()
})

test('a one-PR refresh started for a repository not on show leaves alone the baseline a cycle of the same generation built from the cache', async () => {
  const h = await harness()
  await h.cycle()
  const home = h.settings.current
  h.settings.current = { ...home, repo: otherRepo }
  await h.poller.configChanged(home)
  await h.poller.idle()
  const heldRefresh = gate()
  h.state.singleGate = heldRefresh
  const refreshing = h.poller.refreshPrAfterWrite(scenario.repo, 113)
  await heldRefresh.reached
  // nothing is in flight, so the switch starts a cycle at once, and that cycle builds the baseline
  const heldCycle = gate()
  h.state.gate = heldCycle
  h.state.edits.set(120, asFailing)
  const away = h.settings.current
  h.settings.current = home
  await h.poller.configChanged(away)
  await heldCycle.reached
  heldRefresh.release()
  await refreshing
  assert.deepEqual(h.events, [])
  heldCycle.release()
  await h.poller.idle()
  assert.deepEqual(only(h.events), [['ciFailing', 120]])
  h.poller.stop()
})

test('a one-PR refresh that ends while the switch into its repository is still importing the reports folder leaves a fresh baseline, and the board ends as the view reads', async () => {
  const { poller, build, cycleOf, cycle, patches, settings, state, events } = await harness()
  await cycle()
  poller.stop()
  let held: Gate | undefined
  // only the import the switch starts is held; the refresh's own import, once the switch has taken the gate, goes through
  const gated = build(undefined, {
    importFiles: async () => {
      const waiting = held
      held = undefined
      await waiting?.hold()
    },
    reviews: () => new Map(),
  })
  const home = settings.current
  settings.current = { ...home, repo: otherRepo }
  await gated.configChanged(home)
  await gated.idle()
  const shown = await gated.view()
  const heldRefresh = gate()
  state.singleGate = heldRefresh
  const refreshing = gated.refreshPrAfterWrite(scenario.repo, 113)
  await heldRefresh.reached
  const importing = gate()
  held = importing
  const away = settings.current
  settings.current = home
  const saving = gated.configChanged(away)
  await importing.reached
  heldRefresh.release()
  await refreshing
  held = undefined
  importing.release()
  // the config cycle starts only after the refresh has ended, and finds a real change
  state.edits.set(120, asFailing)
  await saving
  await gated.idle()
  assert.deepEqual(events, [])
  const rowsOf = (view: Awaited<ReturnType<typeof gated.view>>): Map<number, OpenRow> => new Map<number, OpenRow>([...view.mine.groups, ...view.others.groups].flatMap((group): OpenRow[] => group.rows).map((row) => [row.number, row]))
  const board = rowsOf(shown)
  for (const patch of patches.filter((entry) => entry.version > shown.version)) {
    for (const row of patch.rows) board.set(row.number, row)
    for (const number of patch.removed) board.delete(number)
  }
  assert.deepEqual(board, rowsOf(await gated.view()))
  // a positive control: the next real change fires, and fires once
  state.edits.set(104, asChangesRequested)
  assert.deepEqual(only(await cycleOf(gated)), [['changesRequested', 104]])
  assert.deepEqual(await cycleOf(gated), [])
  gated.stop()
})

for (const [name, shownAtStart] of [['never on show', false], ['on show when it began', true]] as const) {
  test(`a one-PR refresh of a repository ${name} and not in effect when it ends sends the board nothing, compares nothing, and leaves the baseline in effect alone`, async () => {
    const { poller, cycle, patches, settings, state, events } = await harness()
    await cycle()
    const home = settings.current
    const heldRefresh = gate()
    state.singleGate = heldRefresh
    state.single.set(113, asRequested)
    const refreshing = shownAtStart ? poller.refreshPr(113) : undefined
    if (shownAtStart) await heldRefresh.reached
    settings.current = { ...home, repo: otherRepo }
    await poller.configChanged(home)
    await poller.idle()
    const running = refreshing ?? poller.refreshPrAfterWrite(scenario.repo, 113)
    await heldRefresh.reached
    const from = patches.length
    heldRefresh.release()
    assert.equal((await running).outcome, 'open')
    assert.deepEqual(patches.slice(from), [])
    assert.deepEqual(events, [])
    state.singleGate = undefined
    // the baseline of the repository on show is untouched: its next real change fires, and fires once
    state.edits.set(120, asFailing)
    assert.deepEqual(only(await cycle()), [['ciFailing', 120]])
    assert.deepEqual(await cycle(), [])
    poller.stop()
  })
}

// the refresh state of a row as the last patch carrying it left it on the board
const refreshOnBoard = (patches: Patch[], number: number): string | undefined =>
  patches.findLast((patch) => patch.rows.some((row) => row.number === number))?.rows.find((row) => row.number === number)?.refresh?.state

test('a one-PR refresh started for a repository not on show ends its row on the board once that repository has come into effect, with the row as it now stands', async () => {
  const { poller, state, patches, heldCycle, heldRefresh, refreshing } = await refreshCaughtBySwitch()
  // the switch's patch put the row on the board with the refresh running
  assert.equal(refreshOnBoard(patches, 113), 'running')
  const from = patches.length
  state.single.set(113, asRequested)
  heldRefresh.release()
  await refreshing
  const [done, ...others] = patches.slice(from)
  assert.deepEqual(others, [])
  assert.equal(done?.rows.find((row) => row.number === 113)?.refresh, null)
  assert.deepEqual(done?.removed, [])
  // the row's own change can move others (stacks), and this refresh has no earlier rows to tell them by
  assert.equal((done?.rows.length ?? 0) > 1, true)
  assert.notEqual(done?.tiles, undefined)
  assert.notEqual(done?.counts, undefined)
  state.gate = undefined
  heldCycle.release()
  await poller.idle()
  poller.stop()
})

test('a one-PR refresh started for a repository not on show that fails leaves its failure on the row, once that repository has come into effect', async () => {
  const { poller, state, patches, heldCycle, heldRefresh, refreshing } = await refreshCaughtBySwitch()
  const from = patches.length
  state.singleFail = true
  heldRefresh.release()
  await refreshing
  assert.equal(refreshOnBoard(patches.slice(from), 113), 'failed')
  state.gate = undefined
  heldCycle.release()
  await poller.idle()
  poller.stop()
})

test('a one-PR refresh started for a repository not on show that finds its PR closed takes the row off the board, once that repository has come into effect', async () => {
  const { poller, state, patches, heldCycle, heldRefresh, refreshing } = await refreshCaughtBySwitch()
  const from = patches.length
  state.singleClosed = true
  heldRefresh.release()
  assert.equal((await refreshing).outcome, 'closed')
  const [done] = patches.slice(from)
  assert.deepEqual(done?.removed, [113])
  assert.equal(done?.rows.some((row) => row.number === 113), false)
  state.gate = undefined
  heldCycle.release()
  await poller.idle()
  poller.stop()
})

test('the delivery script is the constant on run argv handler and only displays a notification', () => {
  assert.deepEqual(appleScript, [
    'on run argv',
    'display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv)',
    'end run',
  ])
  const script = appleScript.join('\n')
  assert.equal((script.match(/display notification/g) ?? []).length, 1)
  for (const word of ['open location', 'activate', 'URL', 'click', 'button', 'do shell script', 'tell ']) assert.equal(script.includes(word), false, word)
  // only title, subtitle, and body reach it, and no more, whatever the notice holds
  assert.equal(osascriptArgs(noticeOf(event('ciFailing'))).length, appleScript.length * 2 + 3)
})

test('a row marked stale reports nothing', async () => {
  const { poller } = await harness()
  poller.refresh('manual')
  await poller.idle()
  const view = await poller.view()
  const row = [...view.others.groups.flatMap((group) => group.rows)].find((candidate) => candidate.number === 109)!
  assert.deepEqual(only(rowEvents(scenario.repo, noRowState, row)), [['reviewRequested', 109]])
  assert.deepEqual(rowEvents(scenario.repo, noRowState, { ...row, freshness: { ...row.freshness, state: 'stale' } }), [])
  assert.deepEqual(rowEvents(scenario.repo, rowState(row), row), [])
  poller.stop()
})

// the launcher registers a run it created or adopted; the cache row stands for what it wrote
const watch = (poller: { runWatched: (run: { id: number, repo: string, number: number }) => void }, run: { id: number, repo: string, number: number }): void =>
  poller.runWatched({ id: run.id, repo: run.repo, number: run.number })

test('review session kinds fire when a watched run settles, and only then', async () => {
  const { cycle, poller, cache, events, time } = await harness()
  await cycle()
  const run = makeRun(cache, scenario.repo, 106, nowIso(time))
  watch(poller, run)
  poller.runChanged(scenario.repo, 106)
  assert.deepEqual(events, [])
  cache.updateRun(run.id, { status: 'needsInput' })
  poller.runChanged(scenario.repo, 106)
  assert.deepEqual(only(events), [['runNeedsInput', 106]])
  poller.runChanged(scenario.repo, 106)
  assert.equal(events.length, 1)
  poller.stop()
})

test('a watched run that waits in the queue fires nothing until it starts and settles, then fires once', async () => {
  const { cycle, poller, cache, events, time } = await harness()
  await cycle()
  const run = makeRun(cache, scenario.repo, 106, nowIso(time))
  cache.updateRun(run.id, { status: 'queued' })
  watch(poller, run)
  poller.runChanged(scenario.repo, 106)
  assert.deepEqual(events, [])
  cache.updateRun(run.id, { status: 'running' })
  poller.runChanged(scenario.repo, 106)
  cache.updateRun(run.id, { status: 'done', finishedAt: nowIso(time) })
  poller.runChanged(scenario.repo, 106)
  assert.deepEqual(only(events), [['runFinished', 106]])
  poller.stop()
})

test('done and failed fire runFinished, and stopped fires nothing', async () => {
  const { cycle, poller, cache, events, time } = await harness()
  await cycle()
  for (const [number, status] of [[106, 'done'], [107, 'failed'], [108, 'stopped']] as const) {
    const run = makeRun(cache, scenario.repo, number, nowIso(time))
    watch(poller, run)
    cache.updateRun(run.id, { status, finishedAt: nowIso(time) })
    poller.runChanged(scenario.repo, number)
    poller.runChanged(scenario.repo, number)
  }
  assert.deepEqual(only(events), [['runFinished', 106], ['runFinished', 107]])
  poller.stop()
})

test('a run whose start fails synchronously fires runFinished once, even with the wall clock moved backward', async () => {
  const { cycle, poller, cache, events, time } = await harness()
  await cycle()
  // the clock steps back a week after the server started
  time.advance(-7 * 86_400_000)
  const run = makeRun(cache, scenario.repo, 106, nowIso(time))
  watch(poller, run)
  cache.updateRun(run.id, { status: 'failed', finishedAt: nowIso(time), note: 'spawnFailed: no such file' })
  poller.runChanged(scenario.repo, 106)
  assert.deepEqual(only(events), [['runFinished', 106]])
  poller.runChanged(scenario.repo, 106)
  assert.equal(events.length, 1)
  poller.stop()
})

test('an old settled run first seen after a forward clock correction or a restart is history and fires nothing', async () => {
  const { cycle, poller, cache, events, time } = await harness()
  await cycle()
  // a run settled before this process, stamped in the future of a clock that has since been corrected
  const old = makeRun(cache, scenario.repo, 106, new Date(time.clock.now() + 3_600_000).toISOString(), 'failed')
  time.advance(7_200_000)
  poller.runChanged(scenario.repo, 106)
  assert.equal(old.status, 'failed')
  const stale = makeRun(cache, scenario.repo, 107, earlier(time), 'needsInput')
  poller.runChanged(scenario.repo, 107)
  assert.equal(stale.status, 'needsInput')
  assert.deepEqual(events, [])
  poller.stop()
})

test('a run in the new repository that settles while the asynchronous configChanged is pending fires once', async () => {
  const { cycle, poller, cache, events, settings, time } = await harness()
  await cycle()
  const before = settings.current
  // the config changes first; the scan inside configChanged has not finished
  settings.current = { ...before, repo: otherRepo }
  const pending = poller.configChanged(before)
  const run = makeRun(cache, otherRepo, 7, nowIso(time), 'failed')
  watch(poller, run)
  poller.runChanged(otherRepo, 7)
  assert.deepEqual(only(events), [['runFinished', 7]])
  await pending
  poller.runChanged(otherRepo, 7)
  assert.deepEqual(only(events), [['runFinished', 7]])
  poller.stop()
})

test('a run settling while another repository is in effect fires nothing, then or later', async () => {
  const { cycle, poller, cache, events, settings, time } = await harness()
  await cycle()
  const run = makeRun(cache, scenario.repo, 106, nowIso(time))
  watch(poller, run)
  const before = settings.current
  settings.current = { ...before, repo: otherRepo }
  await poller.configChanged(before)
  cache.updateRun(run.id, { status: 'done', finishedAt: nowIso(time) })
  poller.runChanged(scenario.repo, 106)
  // switching back finds the run settled, and it is not announced late
  const back = settings.current
  settings.current = before
  await poller.configChanged(back)
  poller.runChanged(scenario.repo, 106)
  assert.deepEqual(events, [])
  poller.stop()
})

test('settled history is silent at a repository switch and on every later callback', async () => {
  const { cycle, poller, cache, events, settings, time } = await harness()
  await cycle()
  makeRun(cache, otherRepo, 7, earlier(time), 'done')
  makeRun(cache, otherRepo, 8, earlier(time), 'needsInput')
  const before = settings.current
  settings.current = { ...before, repo: otherRepo }
  await poller.configChanged(before)
  for (const number of [7, 8]) {
    poller.runChanged(otherRepo, number)
    poller.runChanged(otherRepo, number)
  }
  await poller.configChanged(settings.current)
  poller.runChanged(otherRepo, 7)
  assert.deepEqual(events, [])
  poller.stop()
})

test('a run watched at startup notifies once when it settles, and history at startup is silent', async () => {
  const time = fakeTime()
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const settled = makeRun(cache, scenario.repo, 106, earlier(time), 'failed')
  const waiting = makeRun(cache, scenario.repo, 107, earlier(time), 'needsInput')
  const recovered = makeRun(cache, scenario.repo, 108, earlier(time))
  const events: NotifyEvent[] = []
  const poller = createPoller({
    cache,
    gh: createGh(fakeRunner(async () => failed('no gh')).runner),
    clock: time.clock,
    timers: time.timers,
    config: () => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer }),
    home: nowhere,
    timeZone: scenario.timeZone,
    emit: () => {},
    notify: (found) => events.push(...found),
  })
  // recovery adopts only the run that was still running, then reports all it found
  watch(poller, recovered)
  poller.runChanged(scenario.repo, 106)
  poller.runChanged(scenario.repo, 107)
  poller.runChanged(scenario.repo, 108)
  assert.deepEqual(events, [])
  cache.updateRun(recovered.id, { status: 'needsInput' })
  poller.runChanged(scenario.repo, 108)
  poller.runChanged(scenario.repo, 108)
  assert.deepEqual(only(events), [['runNeedsInput', 108]])
  assert.equal(settled.status, 'failed')
  assert.equal(waiting.status, 'needsInput')
  poller.stop()
})

test('a run settling after its PR left the open rows still notifies, by number alone', async () => {
  const { cycle, poller, cache, events, state, time } = await harness()
  await cycle()
  const run = makeRun(cache, scenario.repo, 106, nowIso(time))
  watch(poller, run)
  poller.runChanged(scenario.repo, 106)
  // the PR leaves the open rows before the run settles
  state.edits.set(106, (pr) => ({ ...pr, number: 9999 }))
  await cycle()
  const left = await poller.view()
  assert.equal([...left.mine.groups, ...left.others.groups].some((group) => group.rows.some((row) => row.number === 106)), false)
  cache.updateRun(run.id, { status: 'done', finishedAt: nowIso(time) })
  poller.runChanged(scenario.repo, 106)
  const fired = events.filter((found) => found.kind === 'runFinished')
  assert.equal(fired.length, 1)
  assert.equal(fired[0]?.number, 106)
  assert.equal(fired[0]?.title, null)
  assert.equal(noticeOf(fired[0]!).body, '#106')
  poller.runChanged(scenario.repo, 106)
  assert.equal(events.filter((found) => found.kind === 'runFinished').length, 1)
  poller.stop()
})

test('runEvent maps a settled status to its kind, and stopped and running to nothing', () => {
  const row: { number: number, title: string | null } = { number: 106, title: 'Fix the thing' }
  const of = (status: RunStatus) => ({ id: 41, status, result: null, note: null, pid: null })
  assert.equal(runEvent(scenario.repo, row, of('done'), null)?.kind, 'runFinished')
  assert.equal(runEvent(scenario.repo, row, of('failed'), null)?.kind, 'runFinished')
  assert.equal(runEvent(scenario.repo, row, of('needsInput'), null)?.kind, 'runNeedsInput')
  assert.equal(runEvent(scenario.repo, row, of('stopped'), null), null)
  assert.equal(runEvent(scenario.repo, row, of('running'), null), null)
  assert.equal(runEvent(scenario.repo, { number: 106, title: null }, of('done'), null)?.title, null)
})

const event = (kind: NotifyEvent['kind']): NotifyEvent => ({ kind, number: 7, title: 'Title', repo: scenario.repo, run: null, detail: null })

test('the notifier delivers nothing when notifications are absent or disabled', () => {
  const delivered: Notice[] = []
  for (const notifications of [undefined, { enabled: false, kinds: [...bannerKinds] }]) {
    createNotifier({ config: () => ({ notifications }), deliver: async (notice) => void delivered.push(notice), log: () => {} }).send([event('readyToMerge')])
  }
  assert.deepEqual(delivered, [])
})

test('the notifier delivers only the kinds the config lists', async () => {
  const delivered: Notice[] = []
  const { send } = createNotifier({
    config: () => ({ notifications: { enabled: true, kinds: ['readyToMerge', 'ciFailing'] } }),
    deliver: async (notice) => void delivered.push(notice),
    log: () => {},
  })
  send([event('changesRequested'), event('readyToMerge'), event('reviewRequested'), event('ciFailing'), event('runFinished')])
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(delivered.map((notice) => notice.subtitle), ['Your PR is ready to merge', 'CI is failing on your PR'])
})

test('a delivery that throws or rejects is logged and never reaches the caller', async () => {
  const logs: string[] = []
  const { send } = createNotifier({
    config: () => ({ notifications: { enabled: true, kinds: ['readyToMerge'] } }),
    deliver: () => { throw new Error('no display') },
    log: (line) => logs.push(line),
  })
  send([event('readyToMerge')])
  await new Promise((resolve) => setImmediate(resolve))
  assert.match(logs[0] ?? '', /cannot deliver readyToMerge for #7: no display/)
})

test('a PR title with quotes, backslashes, and newlines reaches osascript only as an argument', async () => {
  const hostile = 'Say "hi" \\" & do shell script "touch x"\n-e display dialog \'x\' \\\\'
  const calls: [string, string[]][] = []
  const exec: Exec = async (file, args) => void calls.push([file, args])
  await systemDeliver('darwin', exec)(noticeOf({ ...event('changesRequested'), title: hostile }))
  assert.equal(calls.length, 1)
  const [file, args] = calls[0]!
  assert.equal(file, 'osascript')
  // the script is the constant lines, and the three texts follow as arguments
  assert.deepEqual(args.slice(0, appleScript.length * 2), appleScript.flatMap((line) => ['-e', line]))
  assert.equal(args.length, appleScript.length * 2 + 3)
  assert.equal(args.slice(0, appleScript.length * 2).join('\n').includes('touch'), false)
  const body = args[args.length - 1]!
  assert.equal(body.startsWith('#7 Say "hi" \\" & do shell script "touch x" -e display dialog'), true)
  assert.equal(/[\n\r]/.test(body), false)
  assert.equal(body.endsWith('\\\\'), true)
})

test('notice text is bounded and starts with a character that is never an option', () => {
  const notice = noticeOf({ ...event('ciFailing'), title: 'x'.repeat(500) })
  assert.equal(notice.body.length, 200)
  assert.equal(notice.body.startsWith('#7 '), true)
  assert.equal(notice.title.startsWith('-'), false)
  assert.deepEqual(osascriptArgs(notice).slice(-3), [notice.title, notice.subtitle, notice.body])
})

test('a notice for a PR without a title is its number alone', () => {
  assert.equal(noticeOf({ ...event('runFinished'), title: null }).body, '#7')
})

test('other platforms deliver nothing', async () => {
  const calls: unknown[] = []
  for (const platform of ['linux', 'win32']) await systemDeliver(platform, async () => void calls.push(platform))(noticeOf(event('readyToMerge')))
  assert.deepEqual(calls, [])
})
