// test/ui-state.test.ts
// the page's state logic in public/, run under Node against the real poller's views and patches
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { deriveOpenRows, groupRows } from '../src/derive.ts'
import type { OpenRow, OtherRow } from '../src/derive.ts'
import { createGh } from '../src/github.ts'
import { createPoller } from '../src/poller.ts'
import type { Patch, Sync, View } from '../src/poller.ts'
import type { AutoReviewView } from '../src/autoreview.ts'
import { formatAge, formatClock, formatDay, formatInterval, formatSince } from '../public/format.ts'
import {
  applyPatch, botGroupLabel, countRunsInFlight, emptyFeed, openRows, receivePatch, receiveView, regroup, restartFeed, rowFreshness, runInFlight,
} from '../public/state.ts'
import type { Feed } from '../public/state.ts'
import { syncStatus } from '../public/status.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeTime, fixtureRunner, openPage1, openPage2 } from './helpers.ts'

const minute = 60_000

// no real reports folder is ever read: this home does not exist
const nowhere = '/nonexistent/pit-view-test-home'

const config = (): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer })

// the real poller over the fixture gh, recording each patch and the view right after it. The first view scans the reports folder before it reads anything, and under load that scan can outlast several patches, so the view recorded for a patch would carry a later version; one view taken before any cycle runs does that scan, and from then on each view reads its version in the same synchronous step as the patch that asked for it
const harness = async () => {
  const time = fakeTime()
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const patches: Patch[] = []
  const views: View[] = []
  const poller = createPoller({
    cache,
    gh: createGh(fixtureRunner().runner),
    clock: time.clock,
    timers: time.timers,
    config,
    home: nowhere,
    timeZone: scenario.timeZone,
    emit: (patch) => {
      patches.push(patch)
      void poller.view().then((view) => views.push(view))
    },
    pageSize: scenario.pageSize,
  })
  await poller.view()
  return { time, poller, patches, views }
}

// Today runs to the server's now, which only a closed patch moves; everything else must match
const comparable = (view: View): unknown => ({ ...view, now: '', closed: { ...view.closed, today: { ...view.closed.today, to: '' } } })

const step = (feed: Feed, patch: Patch) => receivePatch(feed, patch).feed

const viewAt = (views: readonly View[], version: number): View => {
  const view = views.find((candidate) => candidate.version === version)
  assert.ok(view, `a view at version ${version}`)
  return view
}

test('a page that loaded before a cycle and applied every patch matches a fresh view, groups and order included', async () => {
  const { poller, patches } = await harness()
  const before = await poller.view()
  assert.ok(before.mine.groups.every((group) => group.rows.length === 0))
  poller.setActive(1, true)
  await poller.idle()
  const final = await poller.view()
  const caught = patches.reduce(applyPatch, before)
  assert.deepEqual(comparable(caught), comparable(final))
  assert.equal(caught.now, patches[patches.length - 1]?.now)
  // the bots group holds dependabot and renovate, so it is labeled Bots
  assert.equal(caught.others.groups.find((group) => group.key === 'bots')?.label, 'Bots')
})

test('a page loading at any point mid-cycle drops the patches at or below its view and catches up', async () => {
  const { poller, patches, views } = await harness()
  poller.setActive(1, true)
  await poller.idle()
  const final = await poller.view()
  for (const view of views) {
    // the stream was open from the start, so every patch is buffered when the view arrives
    const buffered = patches.reduce(step, emptyFeed())
    assert.equal(buffered.view, null)
    const result = receiveView(buffered, view)
    assert.equal(result.refetch, false)
    assert.equal(result.feed.awaiting, false)
    assert.deepEqual(result.feed.buffer, [])
    assert.deepEqual(comparable(result.feed.view!), comparable(final))
  }
})

test('patches at or below the view are dropped, the next one applies, and a gap asks for a refetch', async () => {
  const { poller, patches, views } = await harness()
  poller.setActive(1, true)
  await poller.idle()
  assert.ok(patches.length >= 5)
  let feed = receiveView(emptyFeed(), viewAt(views, 1)).feed

  const old = receivePatch(feed, patches[0]!)
  assert.deepEqual([old.render, old.refetch], [false, false])
  assert.equal(old.feed, feed)

  const next = receivePatch(feed, patches[1]!)
  assert.deepEqual([next.render, next.refetch], [true, false])
  feed = next.feed
  assert.equal(feed.view?.version, 2)

  const gap = receivePatch(feed, patches[3]!)
  assert.deepEqual([gap.render, gap.refetch], [false, true])
  assert.equal(gap.feed.awaiting, true)
  // while the refetch is in flight, patches wait, and the old view stays shown
  const waiting = receivePatch(gap.feed, patches[4]!)
  assert.deepEqual([waiting.render, waiting.refetch], [false, false])
  assert.equal(waiting.feed.view?.version, 2)
  assert.deepEqual(waiting.feed.buffer.map((patch) => patch.version), [4, 5])
  const refetched = receiveView(waiting.feed, viewAt(views, 3))
  assert.equal(refetched.refetch, false)
  assert.equal(refetched.feed.view?.version, 5)
})

test('a gap inside the buffer refetches again, and a reconnect restarts from a fresh view', async () => {
  const { poller, patches, views } = await harness()
  poller.setActive(1, true)
  await poller.idle()
  const holey = [patches[1]!, patches[3]!].reduce(step, emptyFeed())
  const result = receiveView(holey, viewAt(views, 1))
  assert.equal(result.refetch, true)
  assert.equal(result.feed.awaiting, true)
  assert.equal(result.feed.view?.version, 2)

  const live = receiveView(emptyFeed(), viewAt(views, patches.length)).feed
  const restarted = restartFeed(live)
  assert.equal(restarted.awaiting, true)
  assert.equal(restarted.view, live.view)
  // a restarted server counts from zero again, and its view is still the new base
  const reset = receiveView(restarted, { ...viewAt(views, 1), version: 0 })
  assert.equal(reset.feed.view?.version, 0)
  assert.equal(reset.feed.awaiting, false)
})

test('regrouping matches the server for every row set, and the bots label follows the bots present', async () => {
  const prs = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  const time = fakeTime()
  const rows = deriveOpenRows(prs, scenario.defaultBranch, { config: config(), clock: time.clock, timeZone: scenario.timeZone })
  const server = groupRows(rows)
  // shuffled input: the client sorts into attention order itself
  const shuffled = [...rows].reverse()
  assert.deepEqual(regroup(server, shuffled), server)

  const isBot = (row: OpenRow): boolean => row.section === 'others' && row.group === 'bots'
  const bots = rows.filter(isBot) as OtherRow[]
  assert.equal(botGroupLabel(bots), 'Bots')
  const oneBot = rows.filter((row) => !isBot(row) || row.author.login === bots[0]!.author.login)
  const regrouped = regroup(server, oneBot)
  assert.equal(regrouped.others.groups.find((group) => group.key === 'bots')?.label, bots[0]!.author.alias)
  assert.deepEqual(regrouped, groupRows(oneBot))
  // every group stays present, empty or not, in display order
  const empty = regroup(server, [])
  assert.deepEqual(empty.mine.groups.map((group) => group.key), ['changesRequested', 'readyToMerge', 'awaitingReview', 'drafts'])
  assert.deepEqual(empty.others.groups.map((group) => [group.key, group.rows.length]), [['yourMove', 0], ['readyToMerge', 0], ['waitingOnAuthor', 0], ['bots', 0], ['drafts', 0]])
})

test('a patch carries autoReview whole and the page replaces its own, and a patch without it leaves it alone', async () => {
  const time = fakeTime()
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const patches: Patch[] = []
  let auto: AutoReviewView | null = null
  const poller = createPoller({
    cache, gh: createGh(fixtureRunner().runner), clock: time.clock, timers: time.timers, config, home: nowhere, timeZone: scenario.timeZone,
    emit: (patch) => patches.push(patch), pageSize: scenario.pageSize, autoReview: () => auto,
  })
  poller.setActive(1, true)
  await poller.idle()
  const view = await poller.view()
  assert.equal(view.autoReview, null)
  const idle: AutoReviewView = {
    enabled: true, state: 'idle', nextTickAt: '2026-10-27T14:45:00Z', running: 0, queued: 0, startedToday: 0,
    lastTick: null, posting: { others: false, dependabot: false }, sweepHold: null, worktrees: { kept: [], unlisted: [] },
  }
  auto = idle
  patches.length = 0
  poller.autoReviewChanged()
  assert.equal(patches.length, 1)
  const shown = applyPatch(view, patches[0]!)
  assert.deepEqual(shown.autoReview, idle)
  // a later patch that does not mention it keeps it; one that does replaces it whole, null included
  const other = applyPatch(shown, { version: shown.version + 1, now: shown.now, rows: [], removed: [], closed: null })
  assert.deepEqual(other.autoReview, idle)
  auto = { ...idle, state: 'running', running: 1, queued: 2 }
  patches.length = 0
  poller.autoReviewChanged()
  assert.deepEqual(applyPatch(other, patches[0]!).autoReview, auto)
  auto = null
  patches.length = 0
  poller.autoReviewChanged()
  assert.equal(applyPatch(other, patches[0]!).autoReview, null)
  poller.stop()
})

test('a row moving group or section, or removed, lands where its fields say', async () => {
  const { poller } = await harness()
  poller.setActive(1, true)
  await poller.idle()
  const view = await poller.view()
  const row = openRows(view).find((candidate) => candidate.section === 'others' && candidate.group === 'yourMove') as OtherRow
  const moved: OtherRow = { ...row, group: 'readyToMerge' }
  const patched = applyPatch(view, { version: view.version + 1, now: view.now, rows: [moved], removed: [], closed: null })
  assert.ok(patched.others.groups.find((group) => group.key === 'readyToMerge')?.rows.some((candidate) => candidate.number === row.number))
  assert.ok(!patched.others.groups.find((group) => group.key === 'yourMove')?.rows.some((candidate) => candidate.number === row.number))
  const removed = applyPatch(patched, { version: patched.version + 1, now: view.now, rows: [], removed: [row.number], closed: null })
  assert.equal(openRows(removed).length, openRows(view).length - 1)
  assert.ok(!openRows(removed).some((candidate) => candidate.number === row.number))
  // a viewer change sends repo and viewer, and every other field keeps its value
  const viewer = { ...view.viewer, login: 'someone-else' }
  const renamed = applyPatch(view, { version: view.version + 1, now: view.now, rows: [], removed: [], closed: null, repo: 'other/repo', viewer })
  assert.equal(renamed.repo, 'other/repo')
  assert.equal(renamed.viewer.login, 'someone-else')
  assert.equal(renamed.tiles, view.tiles)
  assert.equal(renamed.closed, view.closed)
})

test('while a cycle runs, rows fetched before it started read as pending', () => {
  const fetchedAt = scenario.now
  const later = new Date(Date.parse(scenario.now) + minute).toISOString()
  const running = (startedAt: string): Pick<Sync, 'cycle'> => ({
    cycle: { id: 2, trigger: 'interval', state: 'running', startedAt, finishedAt: null, error: null, errorKind: null, prsUpdated: 0, prsTotal: null },
  })
  assert.equal(rowFreshness({ freshness: { state: 'current', fetchedAt } }, running(later)), 'pending')
  assert.equal(rowFreshness({ freshness: { state: 'stale', fetchedAt } }, running(later)), 'pending')
  assert.equal(rowFreshness({ freshness: { state: 'current', fetchedAt: later } }, running(later)), 'current')
  assert.equal(rowFreshness({ freshness: { state: 'current', fetchedAt } }, running(fetchedAt)), 'current')
  const finished = { cycle: { ...running(later).cycle!, state: 'failed' as const } }
  assert.equal(rowFreshness({ freshness: { state: 'stale', fetchedAt } }, finished), 'stale')
  assert.equal(rowFreshness({ freshness: { state: 'current', fetchedAt } }, { cycle: null }), 'current')
})

test('the sync status reads updated, refreshing or paused, and its key changes only per cycle edge or pause', async () => {
  const { poller, patches } = await harness()
  const nowMs = Date.parse(scenario.now)
  const idle = (await poller.view()).sync
  assert.deepEqual(syncStatus(idle, { paused: false, nowMs }), { text: 'not updated yet · every 5m', shown: { before: 'not updated yet / 5m', clock: false, after: '' }, tone: 'normal', key: '0:none:live' })
  poller.setActive(1, true)
  await poller.idle()
  const syncs = patches.flatMap((patch) => patch.sync === undefined ? [] : [patch.sync])
  const start = syncStatus(syncs[0]!, { paused: false, nowMs })
  assert.equal(start.text, 'refreshing…')
  const mid = syncs.find((sync) => sync.cycle?.state === 'running' && sync.cycle.prsTotal !== null)!
  const midStatus = syncStatus(mid, { paused: false, nowMs })
  assert.match(midStatus.text, /^refreshing · \d+ of 18$/)
  // progress changes the text but not the key, so the live region does not announce it
  assert.equal(midStatus.key, start.key)
  const end = syncs[syncs.length - 1]!
  assert.equal(syncStatus(end, { paused: false, nowMs: nowMs + 38_000 }).text, 'updated 38s ago · every 5m')
  assert.notEqual(syncStatus(end, { paused: false, nowMs }).key, start.key)
  const paused = syncStatus(end, { paused: true, nowMs: nowMs + 4 * minute })
  assert.deepEqual([paused.text, paused.tone], ['paused · updated 4m ago', 'warn'])
  assert.notEqual(paused.key, syncStatus(end, { paused: false, nowMs }).key)
  assert.equal(syncStatus(end, { paused: true, nowMs: nowMs + 3_000 }).text, 'paused · updated just now')

  // idle reads apart from paused, keys its own announcement, and gives way to pause
  const idleStatus = syncStatus(end, { paused: false, idle: true, nowMs: nowMs + 2 * 60 * minute })
  assert.deepEqual([idleStatus.text, idleStatus.tone], ['idle · updated 2h ago', 'normal'])
  assert.notEqual(idleStatus.key, syncStatus(end, { paused: false, nowMs }).key)
  assert.notEqual(idleStatus.key, paused.key)
  assert.deepEqual(syncStatus(end, { paused: true, idle: true, nowMs: nowMs + 4 * minute }), paused)
  // a cycle that runs while idle (another tab, Refresh) still reads refreshing
  assert.equal(syncStatus(mid, { paused: false, idle: true, nowMs }).text, midStatus.text)
})

test('ages, intervals and times format as the page shows them', () => {
  const now = Date.parse('2026-10-27T14:05:38Z')
  assert.equal(formatAge('2026-10-27T13:31:38Z', now), '34m')
  assert.equal(formatAge('2026-10-26T22:05:38Z', now), '16h')
  assert.equal(formatAge('2026-10-23T14:05:38Z', now), '4d')
  assert.equal(formatAge('2026-10-27T15:00:00Z', now), '0m')
  assert.equal(formatSince('2026-10-27T14:05:00Z', now), '38s ago')
  assert.equal(formatSince('2026-10-27T14:01:38Z', now), '4m ago')
  assert.deepEqual([60, 120, 300, 900, 90].map(formatInterval), ['1m', '2m', '5m', '15m', '90s'])
  assert.match(formatClock('2026-10-25T21:53:00Z'), /^\d{1,2}:\d{2} [AP]M$/)
  assert.match(formatClock('2026-10-25T21:53:00Z', true), /^[A-Z][a-z]{2} \d{1,2}:\d{2} [AP]M$/)
  assert.match(formatDay('2026-10-26T16:00:00Z'), /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2}$/)
})

test('a page applying a one-PR refresh\'s patches matches a fresh view, through the refreshing state and back', async () => {
  const { poller, patches } = await harness()
  poller.refresh('manual')
  await poller.idle()
  const loaded = await poller.view()
  const from = patches.length
  const result = await poller.refreshPr(106)
  assert.equal(result.outcome, 'open')
  const sent = patches.slice(from)
  assert.equal(sent.length, 2)
  // mid-way the page shows the row refreshing, in the group it was in
  const midway = applyPatch(loaded, sent[0]!)
  const row = openRows(midway).find((entry) => entry.number === 106) as OtherRow
  assert.deepEqual([row.refresh?.state, row.group], ['running', 'yourMove'])
  assert.equal(sent[0]!.sync, undefined)
  // and at the end matches the server again, with no cycle in between
  const caught = sent.reduce(applyPatch, loaded)
  assert.deepEqual(comparable(caught), comparable(await poller.view()))
  assert.equal(openRows(caught).find((entry) => entry.number === 106)?.refresh, null)
  assert.deepEqual(caught.sync, loaded.sync)
})

// the Agent runs tile: the count and the predicate are the same function, so the number and the filtered rows cannot disagree
test('runInFlight is true only for a row whose own latest run is queued or running', () => {
  assert.equal(runInFlight({ agent: { state: 'queued' } }), true)
  assert.equal(runInFlight({ agent: { state: 'running' } }), true)
  assert.equal(runInFlight({ agent: { state: 'done' } }), false)
  assert.equal(runInFlight({ agent: { state: 'idle' } }), false)
  assert.equal(runInFlight({ agent: null }), false)
  // a layer showing a stack review started from another PR goes by its own latest run, whatever the cell shows
  for (const ownStatus of ['queued', 'running']) assert.equal(runInFlight({ agent: { state: 'done', stackRun: { ownStatus } } }), true, ownStatus)
  for (const ownStatus of ['done', 'failed', 'stopped', 'needsInput', 'skipped', null]) assert.equal(runInFlight({ agent: { state: 'running', stackRun: { ownStatus } } }), false, String(ownStatus))
})

test('countRunsInFlight counts queued and running rows across both sections, keeps a queued run that starts, and drops a run that finishes', () => {
  const rows = (states: (string | null)[]) => states.map((state) => ({ agent: state === null ? null : { state } }))
  assert.equal(countRunsInFlight(rows([])), 0)
  assert.equal(countRunsInFlight(rows([null, 'idle', 'done'])), 0)
  assert.equal(countRunsInFlight(rows(['queued'])), 1)
  assert.equal(countRunsInFlight(rows(['running'])), 1)
  assert.equal(countRunsInFlight(rows(['running', 'idle', 'queued', 'done', null])), 2)
  // the queued run starts: still in flight, the count holds
  assert.equal(countRunsInFlight(rows(['running', 'idle', 'running', 'done', null])), 2)
  // one finishes, then the other
  assert.equal(countRunsInFlight(rows(['running', 'idle', 'done', 'done', null])), 1)
  assert.equal(countRunsInFlight(rows(['done', 'idle', 'done', 'done', null])), 0)
})

test('the client regroups Your move in the server\'s order, whatever order the rows arrive in', async () => {
  const prs = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  const rows = deriveOpenRows(prs, scenario.defaultBranch, { config: config(), clock: fakeTime().clock, timeZone: scenario.timeZone })
  const base = rows.find((row): row is OtherRow => row.section === 'others')!
  const move = (number: number, at: string, kind: 'reReview' | 'requestedOfYou' | null, group: OtherRow['group'] = 'yourMove'): OtherRow => ({
    ...base, number, group, flags: kind === null ? [] : [{ kind, label: kind }], lastActivity: { ...base.lastActivity, at },
  })
  const input = [
    move(1, '2026-10-20T10:00:00Z', null), move(2, '2026-10-22T10:00:00Z', 'reReview'), move(3, '2026-10-18T10:00:00Z', 'requestedOfYou'),
    move(4, '2026-10-21T10:00:00Z', 'reReview'), move(5, '2026-10-25T10:00:00Z', 'reReview', 'waitingOnAuthor'), move(6, '2026-10-24T10:00:00Z', null, 'waitingOnAuthor'),
  ]
  const regrouped = regroup(groupRows(rows), input)
  assert.deepEqual(regrouped.others.groups.map((group) => group.rows.map((row) => row.number)), [[4, 2, 3, 1], [], [5, 6], [], []])
  assert.deepEqual(regroup(groupRows(rows), [...input].reverse()), regrouped)
  assert.deepEqual(regrouped, groupRows(input))
})
