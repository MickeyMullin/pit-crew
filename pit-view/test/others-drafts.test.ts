// test/others-drafts.test.ts
// someone else's draft is in Others' Drafts, the last group, collapsible and collapsed by default; it is never Your move, never counts in the Your move tile or the Others' open count, never takes the Re-review flag, and never qualifies for auto-review, while a manual review is still offered. A bot's draft stays in Bots. Every expected value below is written out by hand from the PR's data, never read back from the code under test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { arrange, matchesOthers, noFilters, statusOptions } from '../public/filters.ts'
import { attentionOrder as pageAttentionOrder, regroup } from '../public/state.ts'
import { countText } from '../public/tables.ts'
import { buildQueue, defaultAutoReview, isCandidate, recheckQueued } from '../src/autoreview.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { attentionOrder, deriveIssues, deriveMerge, deriveOpenRow, deriveView, groupRows, otherGroup } from '../src/derive.ts'
import type { DerivedView, OtherGroup, OtherRow } from '../src/derive.ts'
import type { RawOpenPr, RawReview } from '../src/github.ts'
import { agentCell } from '../src/launcher.ts'
import { rowState } from '../src/notify.ts'
import type { View } from '../src/poller.ts'
import { scenario } from './fixtures/scenario.ts'
import { openPage1 } from './helpers.ts'

// invented throughout: the scenario's repository and viewer, invented authors, PR numbers, and SHAs
const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', bots: ['dependabot'] }
const clock = { now: () => Date.parse(scenario.now) }
const ctx = { config, clock, timeZone: scenario.timeZone }
const older = '1111111111111111111111111111111111111111'
const head = '2222222222222222222222222222222222222222'

// a PR into the primary branch, mergeable, green, GitHub wanting a review, no review and no request, a draft unless told otherwise
const pr = async (number = 5101, patch: Partial<RawOpenPr> = {}): Promise<RawOpenPr> => {
  const shape = (await openPage1()).data.repository?.pullRequests.nodes.find((each) => each.number === 113)
  assert.ok(shape)
  const copy = structuredClone(shape)
  const check = copy.headCommit.nodes[0]!.commit.statusCheckRollup
  return {
    ...copy,
    number,
    title: 'wip: rework the export queue',
    url: `https://github.com/${scenario.repo}/pull/${number}`,
    isDraft: true,
    author: { __typename: 'User', login: 'zan-okafor', avatarUrl: 'https://example.test/avatars/zan-okafor' },
    baseRefName: scenario.defaultBranch,
    headRefName: `wip/export-queue-${number}`,
    headRefOid: head,
    updatedAt: '2026-10-26T09:00:00Z',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'DRAFT',
    reviewDecision: 'REVIEW_REQUIRED',
    reviewRequests: { nodes: [] },
    latestReviews: { nodes: [] },
    latestOpinionatedReviews: { nodes: [] },
    headCommit: { nodes: [{ commit: { oid: head, committedDate: '2026-10-26T08:30:00Z', statusCheckRollup: check } }] },
    recentCommits: { totalCount: 2, nodes: [{ commit: { oid: older, committedDate: '2026-10-25T16:00:00Z' } }, { commit: { oid: head, committedDate: '2026-10-26T08:30:00Z' } }] },
    timelineItems: { nodes: [] },
    userContentEdits: { nodes: [] },
    lastEditedAt: null,
    ...patch,
  } as RawOpenPr
}

const askViewer = (each: RawOpenPr): RawOpenPr => ({ ...each, reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: scenario.viewer } }] } })
// the viewer's comment-only review at a commit
const reviewedAt = (each: RawOpenPr, oid: string): RawOpenPr => {
  const review: RawReview = { databaseId: 7101, author: { login: scenario.viewer }, state: 'COMMENTED', submittedAt: '2026-10-25T17:00:00Z', commit: { oid } }
  return { ...each, latestReviews: { nodes: [review] } }
}
const asBot = (each: RawOpenPr): RawOpenPr => ({ ...each, author: { __typename: 'Bot', login: 'dependabot', avatarUrl: 'https://example.test/avatars/dependabot' } } as RawOpenPr)
const ready = (each: RawOpenPr): RawOpenPr => ({ ...each, isDraft: false, mergeStateStatus: 'BLOCKED' })

const groupOf = (each: RawOpenPr): OtherGroup | null => {
  const issues = deriveIssues(each)
  return otherGroup(each, issues, deriveMerge(each, issues, true), config)
}

const viewOf = (prs: RawOpenPr[]): DerivedView => deriveView({ open: prs, defaultBranch: scenario.defaultBranch, closed: [] }, ctx)
const othersRows = (view: DerivedView): OtherRow[] => view.others.groups.flatMap((group) => group.rows)
const rowOf = (view: DerivedView, number: number): OtherRow | undefined => othersRows(view).find((row) => row.number === number)
const groupNumbers = (view: DerivedView): [string, number[]][] => view.others.groups.map((group) => [group.key, group.rows.map((row) => row.number)])
const flagKinds = (row: OtherRow | undefined): string[] | undefined => row?.flags.map((flag) => flag.kind)

const autoSettings = { ...defaultAutoReview(), enabled: true, others: true, own: true }
const queueOf = (view: DerivedView, prs: RawOpenPr[]) =>
  buildQueue({ rows: othersRows(view), openPrs: prs, settings: autoSettings, reports: new Map(), runs: [], sweeps: [], lastSweepRows: null, viewer: scenario.viewer })

type Case = { name: string, make: (base: RawOpenPr) => RawOpenPr, group: OtherGroup, flags: string[] }

// a draft is in Drafts whatever was requested or reviewed; a bot's draft stays in Bots
const draftCases: Case[] = [
  { name: 'a draft, never reviewed and not requested', make: (each) => each, group: 'drafts', flags: [] },
  { name: 'a draft requested of the viewer', make: askViewer, group: 'drafts', flags: ['requestedOfYou'] },
  { name: 'a draft the viewer reviewed, with a commit since', make: (each) => reviewedAt(each, older), group: 'drafts', flags: [] },
  { name: 'a draft the viewer reviewed, with a commit since, and requested again', make: (each) => askViewer(reviewedAt(each, older)), group: 'drafts', flags: ['requestedOfYou'] },
  { name: 'a draft the viewer reviewed at its head', make: (each) => reviewedAt(each, head), group: 'drafts', flags: [] },
  { name: 'a bot\'s draft', make: asBot, group: 'bots', flags: [] },
]

// the same PRs once marked ready take the usual groups again
const readyCases: Case[] = [
  { name: 'marked ready, never reviewed and not requested', make: ready, group: 'waitingOnAuthor', flags: [] },
  { name: 'marked ready, requested of the viewer', make: (each) => askViewer(ready(each)), group: 'yourMove', flags: ['requestedOfYou'] },
  { name: 'marked ready, reviewed by the viewer with a commit since', make: (each) => reviewedAt(ready(each), older), group: 'yourMove', flags: ['reReview'] },
  { name: 'marked ready, reviewed by the viewer at its head', make: (each) => reviewedAt(ready(each), head), group: 'waitingOnAuthor', flags: [] },
]

test('the pure group helper puts every draft that is not a bot\'s in Drafts, a bot\'s draft in Bots, and a PR marked ready back in the usual groups', async () => {
  const base = await pr()
  for (const { name, make, group } of [...draftCases, ...readyCases]) assert.equal(groupOf(make(base)), group, name)
})

test('the real row builder: a draft is in Drafts with only the Requested of you flag, never in the Your move tile, filter, notification, or the Others\' open count', async () => {
  const base = await pr()
  for (const { name, make, group, flags } of draftCases) {
    const each = make(base)
    const view = viewOf([each])
    const row = rowOf(view, 5101)
    assert.ok(row, name)
    assert.equal(row.group, group, name)
    assert.deepEqual(flagKinds(row), flags, name)
    assert.deepEqual([view.tiles.yourMove, view.tiles.waitingOnAuthor], [0, 0], name)
    assert.equal(matchesOthers({ ...noFilters().others, status: 'yourMove' })(row), false, name)
    assert.equal(matchesOthers({ ...noFilters().others, status: 'drafts' })(row), group === 'drafts', name)
    assert.equal(rowState(row).newForReview, false, name)
    assert.equal(rowState(row).reviewRequested, flags.includes('requestedOfYou'), name)
    // a bot's draft is in Bots, which counts as open; any other draft counts as a draft
    assert.deepEqual(view.counts.others, group === 'drafts' ? { open: 0, drafts: 1 } : { open: 1, drafts: 0 }, name)
    assert.deepEqual(groupNumbers(view), [
      ['yourMove', []], ['readyToMerge', []], ['waitingOnAuthor', []], ['bots', group === 'bots' ? [5101] : []], ['drafts', group === 'drafts' ? [5101] : []],
    ], name)
  }
  // the Re-review flag's own rule still holds for a draft: the push since the viewer's review is there, and the flag is not
  const pushed = rowOf(viewOf([reviewedAt(base, older)]), 5101)
  assert.deepEqual([pushed?.group, pushed?.flags], ['drafts', []])
  assert.deepEqual(rowOf(viewOf([askViewer(base)]), 5101)?.flags, [{ kind: 'requestedOfYou', label: 'Requested of you' }])
})

test('a PR marked ready leaves Drafts on the next derivation and is grouped by the usual rules, and back again when converted', async () => {
  const base = await pr()
  for (const { name, make, group, flags } of readyCases) {
    const row = rowOf(viewOf([make(base)]), 5101)
    assert.deepEqual([row?.group, flagKinds(row)], [group, flags], name)
  }
  // one PR across three cycles: requested as a draft, marked ready, converted back
  const asked = askViewer(base)
  const cycles: [RawOpenPr, OtherGroup, number][] = [[asked, 'drafts', 0], [{ ...asked, isDraft: false, mergeStateStatus: 'BLOCKED' }, 'yourMove', 1], [asked, 'drafts', 0]]
  for (const [index, [each, group, tile]] of cycles.entries()) {
    const view = viewOf([each])
    assert.deepEqual([rowOf(view, 5101)?.group, view.tiles.yourMove], [group, tile], `cycle ${index + 1}`)
  }
})

test('Drafts is the last Others\' group, labeled Drafts, collapsible, with a subtitle, and holds Requested of you first and then newest activity', async () => {
  const prs = [
    await pr(5101, { updatedAt: '2026-10-26T09:00:00Z' }),
    askViewer(await pr(5102, { updatedAt: '2026-10-20T09:00:00Z' })),
    await pr(5103, { updatedAt: '2026-10-26T11:00:00Z' }),
    askViewer(ready(await pr(5104))),
    asBot(await pr(5105)),
  ]
  const view = viewOf(prs)
  assert.deepEqual(view.others.groups.map((group) => [group.key, group.label, group.sub, group.collapsible]), [
    ['yourMove', 'Your move', 'requested of you or pushed since your review', false],
    ['readyToMerge', 'Ready to merge', 'only the author can act', false],
    ['waitingOnAuthor', 'Waiting on author', 'conflicts, changes requested, no push since your review, or not requested of you', false],
    ['bots', 'dependabot', 'dependency updates', true],
    ['drafts', 'Drafts', 'not ready for review', true],
  ])
  // #5102 is requested, so it leads although it is the oldest; then #5103 (11:00) before #5101 (09:00)
  assert.deepEqual(groupNumbers(view), [['yourMove', [5104]], ['readyToMerge', []], ['waitingOnAuthor', []], ['bots', [5105]], ['drafts', [5102, 5103, 5101]]])
  assert.deepEqual(groupRows(othersRows(view)).others, view.others)
  // the page regroups patched rows the same way
  assert.deepEqual(regroup(view, [...othersRows(view)].reverse()).others, view.others)
  // the counts: three drafts, and the bot's draft and the ready PR are open
  assert.deepEqual(view.counts.others, { open: 2, drafts: 3 })
  assert.deepEqual(view.tiles.yourMove, 1)
  // the heading counts drafts the way Mine does, after the people's and bots' split
  assert.equal(countText('others', view as unknown as View, { rows: [] } as never), '2 open · 1 people\'s, 1 dependabot · 3 drafts')
  const noBots = viewOf(prs.filter((each) => each.number !== 5105))
  assert.equal(countText('others', noBots as unknown as View, { rows: [] } as never), '1 open · 3 drafts')
  const one = viewOf([await pr()])
  assert.equal(countText('others', one as unknown as View, { rows: [] } as never), '0 open · 1 draft')
  // the Status filter offers Drafts, after Bots
  assert.deepEqual(statusOptions(view.others.groups).map((option) => option.value), ['any', 'yourMove', 'readyToMerge', 'waitingOnAuthor', 'bots', 'drafts'])
  assert.equal(statusOptions(view.others.groups).at(-1)?.label, 'Drafts')
})

test('Drafts starts collapsed, opens when the viewer opens it, and opens without a toggle while a filter or the page search is set', async () => {
  const view = viewOf([await pr()])
  const drafts = (change: { openGroups?: Set<string>, filtered?: boolean }) =>
    arrange<OtherRow>({ table: 'others', groups: view.others.groups, match: () => true, sortValue: null, dir: 'asc', grouped: true, filtered: false, openGroups: new Set(), attention: pageAttentionOrder, ...change }).groups.find((group) => group.key === 'drafts')!
  assert.deepEqual([drafts({}).collapsible, drafts({}).open, drafts({}).rows.length], [true, false, 1])
  assert.equal(drafts({ openGroups: new Set(['others:drafts']) }).open, true)
  assert.equal(drafts({ openGroups: new Set(['mine:drafts', 'others:bots']) }).open, false)
  assert.deepEqual([drafts({ filtered: true }).collapsible, drafts({ filtered: true }).open], [false, true])
})

test('in the flat list drafts sort after every other Others\' row, on the server and on the page', async () => {
  const prs = [
    // a requested draft with the newest activity of all, and an unflagged draft
    askViewer(await pr(5201, { updatedAt: '2026-10-26T13:00:00Z' })),
    await pr(5202, { updatedAt: '2026-10-26T12:00:00Z' }),
    // a draft the viewer reviewed with a push since: no Re-review, so nothing lifts it
    reviewedAt(await pr(5203, { updatedAt: '2026-10-26T12:30:00Z' }), older),
    // Your move by request, Waiting on author unflagged and old, and a bot's draft
    askViewer(ready(await pr(5204, { updatedAt: '2026-10-25T09:00:00Z' }))),
    ready(await pr(5205, { updatedAt: '2026-10-19T09:00:00Z' })),
    asBot(await pr(5206, { updatedAt: '2026-10-18T09:00:00Z' })),
  ]
  const rows = othersRows(viewOf(prs))
  // the rest of Your move, then everything else newest first (#5205 before the older bot #5206), then Drafts: Requested of you (#5201), then newest first (#5203, #5202)
  const wanted = [5204, 5205, 5206, 5201, 5203, 5202]
  assert.deepEqual([...rows].reverse().sort(attentionOrder).map((row) => row.number), wanted)
  assert.deepEqual([...rows].sort(pageAttentionOrder).map((row) => row.number), wanted)
  const flat = arrange<OtherRow>({ table: 'others', groups: viewOf(prs).others.groups, match: () => true, sortValue: null, dir: 'asc', grouped: false, filtered: false, openGroups: new Set(), attention: pageAttentionOrder })
  assert.deepEqual(flat.groups.flatMap((group) => group.rows.map((row) => row.number)), wanted)
})

test('auto-review never selects a draft through the real qualification, while the same PR marked ready qualifies', async () => {
  const base = await pr()
  for (const { name, make, group } of draftCases.filter((each) => each.group === 'drafts')) {
    const each = make(base)
    const view = viewOf([each])
    const queue = queueOf(view, [each])
    assert.deepEqual([queue.items, queue.qualified], [[], 0], name)
    assert.equal(isCandidate(rowOf(view, 5101)!, autoSettings, [each]), false, name)
    assert.equal(group, 'drafts')
  }
  // marked ready, the requested PR and the pushed one qualify, each for its own reason
  const asked = askViewer(ready(base))
  assert.deepEqual(queueOf(viewOf([asked]), [asked]).items.map((item) => [item.number, item.reason]), [[5101, 'requested']])
  const pushed = reviewedAt(ready(base), older)
  assert.deepEqual(queueOf(viewOf([pushed]), [pushed]).items.map((item) => [item.number, item.reason]), [[5101, 'pushed']])
  // in a mixed set only the ready PR is queued
  const mixed = [askViewer(base), reviewedAt(await pr(5102), older), askViewer(ready(await pr(5103)))]
  assert.deepEqual(queueOf(viewOf(mixed), mixed).items.map((item) => item.number), [5103])
})

test('a queued review whose PR became a draft before it starts is dropped as draft, so no tick or drain starts it; an own draft\'s self-review still starts', async () => {
  const item = { kind: 'others' as const, number: 5101, reason: 'requested' as const, retry: false, headSha: head }
  assert.deepEqual(recheckQueued(item, [askViewer(await pr())], config), { action: 'drop', note: 'draft' })
  assert.deepEqual(recheckQueued({ ...item, reason: 'pushed' }, [reviewedAt(await pr(), older)], config), { action: 'drop', note: 'draft' })
  assert.deepEqual(recheckQueued(item, [askViewer(ready(await pr()))], config), { action: 'start', headSha: head })
  const own = { kind: 'own' as const, number: 5101, reason: 'selfReview' as const, retry: false, headSha: head }
  const mine = await pr(5101, { author: { __typename: 'User', login: scenario.viewer, avatarUrl: 'https://example.test/avatars/viewer' } } as Partial<RawOpenPr>)
  assert.deepEqual(recheckQueued(own, [mine], config), { action: 'start', headSha: head })
})

test('a manual review is still offered from a draft\'s row, exactly as on a ready PR', async () => {
  const draft = askViewer(await pr())
  const cell = agentCell(draft, config, undefined, undefined)
  assert.equal(cell.state, 'idle')
  assert.deepEqual(cell.action, { kind: 'review', label: 'Tandem review', command: 'review-pr', args: ['5101', '--tandem'], runner: 'claude' })
  const offers = (each: RawOpenPr) => agentCell(each, config, undefined, undefined).starts.map((start) => [start.kind, start.command, start.args, start.unavailable])
  assert.deepEqual(offers(draft), [['tandem', 'review-pr', ['5101', '--tandem'], null], ['default', 'review-pr', ['5101'], null]])
  assert.deepEqual(offers(draft), offers(askViewer(ready(await pr()))))
  // the row the server builds carries it, so the drawer and the Agent cell can start it
  const row = deriveOpenRow(draft, { ...ctx, agent: (each) => agentCell(each, config, undefined, undefined) }, new Map())
  assert.deepEqual([row.section, row.section === 'others' ? row.group : null, row.agent?.action?.command], ['others', 'drafts', 'review-pr'])
})
