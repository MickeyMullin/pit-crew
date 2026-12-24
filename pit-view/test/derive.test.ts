// test/derive.test.ts
import assert from 'node:assert/strict'
import { utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import {
  attentionOrder, deriveClosed, deriveCounts, deriveIssues, deriveBasedOn, deriveLastActivity, deriveMerge, deriveOpenRow, deriveOpenRows, deriveStacks,
  deriveTickets, deriveTiles, deriveView, groupRows, latestReviewsOf, localAvatarUrl, mineGroupAndStage, offersMerge, personView, reviewerPips,
} from '../src/derive.ts'
import type { DeriveContext, MineRow, OpenRow, OtherRow } from '../src/derive.ts'
import type { RawCheckContext, RawClosedPr, RawOpenPr, RawTimelineItem } from '../src/github.ts'
import { openCache } from '../src/cache.ts'
import { openReportStore } from '../src/reportstore.ts'
import type { StoredReview } from '../src/reportstore.ts'
import { scenario } from './fixtures/scenario.ts'
import { closedSearch, openPage1, openPage2, tempDir } from './helpers.ts'

// invented people for the scenario's logins; colors are config data, not styling
const config: Config = {
  ...defaultConfig(),
  repo: scenario.repo,
  viewer: scenario.viewer,
  people: [
    { login: 'vera-quill', alias: 'Vera', initials: 'VQ', color: '#1D4ED8', avatar: 'initials' },
    { login: 'alex-mendez', alias: 'Alex', initials: 'AL', color: '#0F766E', avatar: 'github' },
    { login: 'sam-tran', alias: 'Sam', initials: 'ST', color: '#7C3AED', avatar: 'initials' },
    { login: 'priya-k', alias: 'Priya', initials: 'PK', color: '#B45309', avatar: 'initials' },
    { login: 'lee-park', alias: 'Lee', initials: 'LP', color: '#BE123C', avatar: 'initials' },
  ],
}

const clock = { now: () => Date.parse(scenario.now) }
const ctx = (overrides: Partial<DeriveContext> = {}): DeriveContext => ({ config, clock, timeZone: scenario.timeZone, ...overrides })

const page1 = async (): Promise<RawOpenPr[]> => (await openPage1()).data.repository?.pullRequests.nodes ?? []
const page2 = async (): Promise<RawOpenPr[]> => (await openPage2()).data.repository?.pullRequests.nodes ?? []
const allOpen = async (): Promise<RawOpenPr[]> => [...await page1(), ...await page2()]
const closedPrs = async (): Promise<RawClosedPr[]> => (await closedSearch()).data.search.nodes

const find = <T extends { number: number }>(items: readonly T[], number: number): T => {
  const item = items.find((candidate) => candidate.number === number)
  assert.ok(item, `#${number} is missing`)
  return item
}

// a copy of a fixture PR with some fields replaced, for cases the scenario does not cover
const variant = (pr: RawOpenPr, patch: Partial<RawOpenPr>): RawOpenPr => ({ ...structuredClone(pr), ...patch })

const withContexts = (pr: RawOpenPr, nodes: RawCheckContext[] | null): RawOpenPr => {
  const copy = structuredClone(pr)
  const head = copy.headCommit.nodes[0]
  assert.ok(head)
  head.commit.statusCheckRollup = nodes === null ? null : { contexts: { totalCount: nodes.length, nodes } }
  return copy
}

const checkRun = (name: string, status: string, conclusion: string | null, url = `https://example.test/${name}`): RawCheckContext =>
  ({ __typename: 'CheckRun', name, status, conclusion, detailsUrl: url, checkSuite: null }) as RawCheckContext

const rows = async (overrides: Partial<DeriveContext> = {}): Promise<OpenRow[]> =>
  deriveOpenRows(await allOpen(), scenario.defaultBranch, ctx(overrides))

const row = async (number: number, overrides: Partial<DeriveContext> = {}): Promise<OpenRow> => find(await rows(overrides), number)
const other = async (number: number): Promise<OtherRow> => {
  const found = await row(number)
  assert.equal(found.section, 'others')
  return found as OtherRow
}
const mine = async (number: number, overrides: Partial<DeriveContext> = {}): Promise<MineRow> => {
  const found = await row(number, overrides)
  assert.equal(found.section, 'mine')
  return found as MineRow
}

test('every open PR lands in its section and group; an Others\' draft is in Drafts', async () => {
  const placed = Object.fromEntries((await rows()).map((entry) => [entry.number, `${entry.section}/${entry.group}`]))
  assert.deepEqual(placed, {
    101: 'mine/changesRequested',
    102: 'mine/readyToMerge',
    103: 'mine/drafts',
    104: 'mine/awaitingReview',
    120: 'mine/awaitingReview',
    106: 'others/yourMove',
    107: 'others/yourMove',
    110: 'others/readyToMerge',
    111: 'others/waitingOnAuthor',
    112: 'others/waitingOnAuthor',
    113: 'others/waitingOnAuthor',
    108: 'others/waitingOnAuthor',
    109: 'others/yourMove',
    116: 'others/waitingOnAuthor',
    118: 'others/waitingOnAuthor',
    114: 'others/bots',
    115: 'others/bots',
    119: 'others/drafts',
  })
})

test('bots win over every other group, drafts and ready PRs included', async () => {
  const bump = find(await page2(), 114)
  const stack = deriveStacks([])
  assert.equal(deriveOpenRow(variant(bump, { isDraft: true }), ctx(), stack)?.group, 'bots')
  assert.equal(deriveOpenRow(variant(bump, { mergeStateStatus: 'CLEAN' }), ctx(), stack)?.group, 'bots')
  // with no bots configured it is an ordinary PR: never reviewed by the viewer and not requested of them, so it waits on its author
  const noBots = ctx({ config: { ...config, bots: [] } })
  assert.equal(deriveOpenRow(bump, noBots, stack)?.group, 'waitingOnAuthor')
})

test('ready to merge comes before waiting on author and your move', async () => {
  const requested = find(await page1(), 109)
  const clean = withContexts(variant(requested, { mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED' }), [checkRun('Unit tests', 'COMPLETED', 'SUCCESS')])
  const found = deriveOpenRow(clean, ctx(), new Map()) as OtherRow
  assert.equal(found.group, 'readyToMerge')
  assert.deepEqual(found.flags.map((flag) => flag.kind), ['requestedOfYou'])
})

test('changes requested waits on the author only until the next push', async () => {
  // #118: the viewer requested changes at the head commit
  assert.equal((await other(118)).group, 'waitingOnAuthor')
  // #107: commits since that review (a force push), so it is the viewer's move again
  const moved = await other(107)
  assert.equal(moved.group, 'yourMove')
  assert.deepEqual(moved.issues.map((issue) => issue.kind), ['changesRequested'])
})

test('a PR the viewer reviewed at the head, with nothing new, falls back to waiting on author', async () => {
  const found = await other(116)
  assert.equal(found.group, 'waitingOnAuthor')
  assert.deepEqual(found.flags, [])
  assert.deepEqual(found.issues, [])
})

test('waiting on author still shows Requested of you', async () => {
  // #108 conflicts, which still holds it there although the viewer is requested
  const found = await other(108)
  assert.equal(found.group, 'waitingOnAuthor')
  assert.deepEqual(found.flags, [{ kind: 'requestedOfYou', label: 'Requested of you' }])
})

test('CI failing and CI not run show as chips and in Merge state but no longer hold an Others PR in Waiting on author; conflicts still do', async () => {
  // #109: requested of the viewer, never reviewed, with a failing check
  const failing = await other(109)
  assert.ok(failing.issues.some((issue) => issue.kind === 'ciFailing'))
  assert.equal(failing.merge.state, 'blocked')
  assert.equal(failing.group, 'yourMove')
  assert.deepEqual(failing.flags, [{ kind: 'requestedOfYou', label: 'Requested of you' }])
  const base = find(await page1(), 109)
  const derived = (pr: RawOpenPr): OtherRow => deriveOpenRow(pr, ctx(), new Map()) as OtherRow
  // the same PR with no checks at all reads CI not run, and is still the viewer's move
  const notRun = derived(withContexts(base, []))
  assert.deepEqual(notRun.issues.map((issue) => issue.kind).filter((kind) => kind.startsWith('ci')), ['ciNotRun'])
  assert.equal(notRun.merge.state, 'blocked')
  assert.equal(notRun.group, 'yourMove')
  // unrequested and never reviewed, it waits on its author whatever CI says
  assert.equal(derived(variant(base, { reviewRequests: { nodes: [] } })).group, 'waitingOnAuthor')
  assert.equal(derived(withContexts(variant(base, { reviewRequests: { nodes: [] } }), [])).group, 'waitingOnAuthor')
  // conflicts keep it waiting on the author, CI failing or green
  assert.equal(derived(variant(base, { mergeable: 'CONFLICTING' })).group, 'waitingOnAuthor')
  assert.equal(derived(withContexts(variant(base, { mergeable: 'CONFLICTING' }), [checkRun('Unit tests', 'COMPLETED', 'SUCCESS')])).group, 'waitingOnAuthor')
})

test('re-review counts pushes since the viewer\'s review, or says new commits when the window lost it', async () => {
  const window = find(await page1(), 106).recentCommits.nodes
  // sinceSha is the first commit after the viewer's review, so the page can link to that push
  assert.deepEqual((await other(106)).flags, [{ kind: 'reReview', label: 'Re-review · 2 pushes since yours', count: 2, sinceSha: window[window.length - 2]?.commit.oid }])
  assert.deepEqual((await other(107)).flags, [
    { kind: 'reReview', label: 'Re-review · new commits' },
    { kind: 'requestedOfYou', label: 'Requested of you' },
  ])
  const base = find(await page1(), 106)
  const recent = base.recentCommits.nodes
  const onePush = variant(base, { recentCommits: { totalCount: 2, nodes: recent.slice(1) } })
  const middle = recent[1]?.commit.oid
  assert.ok(middle)
  const review = onePush.latestReviews.nodes[0]
  assert.ok(review)
  review.commit = { oid: middle }
  assert.deepEqual((deriveOpenRow(onePush, ctx(), new Map()) as OtherRow).flags, [
    { kind: 'reReview', label: 'Re-review · 1 push since yours', count: 1, sinceSha: recent[2]?.commit.oid },
  ])
})

test('a team request is not a request of the viewer', async () => {
  // #111: requested of a team, never reviewed by the viewer, so no flag and the author's turn
  const found = await other(111)
  assert.deepEqual(found.flags, [])
  assert.equal(found.group, 'waitingOnAuthor')
})

test('reviewer pips come from latest reviews plus pending requests', async () => {
  const pips = async (number: number) => (await row(number)).reviewers.map((pip) => [pip.login, pip.state])
  assert.deepEqual(await pips(101), [['sam-tran', 'commented'], ['alex-mendez', 'changes']])
  assert.deepEqual(await pips(102), [['alex-mendez', 'approved'], ['sam-tran', 'approved']])
  // the viewer's old changes-requested review plus a re-request shows as requested
  assert.deepEqual(await pips(107), [['vera-quill', 'requested']])
  assert.deepEqual(await pips(120), [['alex-mendez', 'approved'], ['review-helper', 'requested']])
  assert.deepEqual(await pips(113), [])
  const teams = (await row(104)).reviewers
  assert.deepEqual(teams.map((pip) => [pip.login, pip.state, pip.team ?? false]), [
    ['sam-tran', 'requested', false],
    ['platform-reviewers', 'requested', true],
  ])
  assert.equal(teams[0]?.alias, 'Sam')
  assert.equal(find(await rows(), 107).reviewers[0]?.alias, 'You')
})

test('pips skip the author\'s own comments and dismissed reviews', async () => {
  const base = find(await page1(), 113)
  const pr = variant(base, {
    latestReviews: {
      nodes: [
        { author: { login: 'sam-tran' }, state: 'COMMENTED', submittedAt: '2026-10-26T10:00:00Z', commit: { oid: base.headRefOid } },
        { author: { login: 'lee-park' }, state: 'DISMISSED', submittedAt: '2026-10-26T10:01:00Z', commit: { oid: base.headRefOid } },
      ],
    },
  })
  assert.deepEqual(reviewerPips(pr, config), [])
  // and so the PR still needs its first review
  assert.equal(deriveMerge(pr, [], true).state, 'needsReview')
})

test('issue chips come in their fixed order with counts', async () => {
  const issues = async (number: number) => (await row(number)).issues
  assert.deepEqual(await issues(109), [{
    kind: 'ciFailing',
    label: 'CI failing · 2',
    count: 2,
    url: 'https://github.com/octo-example/orbit/actions/runs/31000000078/job/93000000245',
    tip: 'Open the failing job: Unit tests',
  }])
  assert.deepEqual(await issues(103), [{ kind: 'ciRunning', label: 'CI running · 4', count: 4 }])
  assert.deepEqual(await issues(112), [{ kind: 'ciRunning', label: 'CI running · 1', count: 1 }])
  assert.deepEqual(await issues(115), [{ kind: 'ciCanceled', label: 'CI canceled · 2', count: 2 }])
  assert.deepEqual(await issues(108), [{ kind: 'conflicts', label: 'Conflicts' }, { kind: 'ciNotRun', label: 'CI not run' }])
  assert.deepEqual(await issues(101), [{ kind: 'changesRequested', label: 'Changes requested' }])
  // mergeable UNKNOWN produces no chip
  assert.deepEqual(await issues(113), [])
})

test('failing covers timeouts, startup failures and errored statuses; running and failing can coexist', async () => {
  const base = find(await page1(), 113)
  const pr = withContexts(variant(base, { reviewDecision: 'CHANGES_REQUESTED', mergeable: 'CONFLICTING' }), [
    checkRun('Lint', 'COMPLETED', 'SUCCESS'),
    { __typename: 'StatusContext', context: 'ci/legacy', state: 'ERROR', targetUrl: 'https://ci.example.test/1' },
    checkRun('E2E', 'COMPLETED', 'TIMED_OUT'),
    checkRun('Boot', 'COMPLETED', 'STARTUP_FAILURE'),
    checkRun('Deploy', 'REQUESTED', null),
    { __typename: 'StatusContext', context: 'ci/required', state: 'EXPECTED', targetUrl: null },
    checkRun('Docs', 'COMPLETED', 'CANCELLED'),
  ])
  assert.deepEqual(deriveIssues(pr), [
    { kind: 'changesRequested', label: 'Changes requested' },
    { kind: 'conflicts', label: 'Conflicts' },
    { kind: 'ciFailing', label: 'CI failing · 3', count: 3, url: 'https://ci.example.test/1', tip: 'Open the failing job: ci/legacy' },
    { kind: 'ciRunning', label: 'CI running · 2', count: 2 },
  ])
  // an empty rollup is as good as none
  assert.deepEqual(deriveIssues(withContexts(base, [])), [{ kind: 'ciNotRun', label: 'CI not run' }])
})

test('merge states follow the table in section 5', async () => {
  const merge = async (number: number) => (await row(number)).merge
  assert.deepEqual(await merge(102), { state: 'ready', label: 'Ready' })
  assert.deepEqual(await merge(110), { state: 'ready', label: 'Ready' })
  assert.deepEqual(await merge(103), { state: 'draft', label: '—' })
  assert.deepEqual(await merge(106), { state: 'needsApproval', label: 'Needs approval' })
  assert.deepEqual(await merge(116), { state: 'needsApproval', label: 'Needs approval' })
  assert.deepEqual(await merge(113), { state: 'needsReview', label: 'Needs review' })
  assert.deepEqual(await merge(104), { state: 'needsReview', label: 'Needs review' })
  // approved but BEHIND, and CI still running, are blocked
  assert.deepEqual(await merge(120), { state: 'blocked', label: 'Blocked' })
  assert.deepEqual(await merge(112), { state: 'blocked', label: 'Blocked' })
  // a null review decision with a review is still waiting for approval
  const pr = variant(find(await page2(), 116), { reviewDecision: null })
  assert.equal(deriveMerge(pr, deriveIssues(pr), true).state, 'needsApproval')
})

test('an approved PR whose mergeability GitHub has not computed is checking, not blocked', async () => {
  const approved = variant(find(await page1(), 102), { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' })
  assert.deepEqual(deriveMerge(approved, deriveIssues(approved), true), { state: 'checking', label: 'Checking' })
  // a chip still blocks it, and no reviews still means it needs one
  const running = withContexts(approved, [checkRun('Unit tests', 'IN_PROGRESS', null)])
  assert.equal(deriveMerge(running, deriveIssues(running), true).state, 'blocked')
  assert.equal((await row(113)).merge.state, 'needsReview')
})

test('an approved PR GitHub is still checking groups as ready to merge, in Mine and Others\', and keeps its Checking label', async () => {
  const unknown = { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' } as const
  const place = (pr: RawOpenPr) => {
    const found = deriveOpenRow(pr, ctx(), new Map())
    assert.ok(found)
    return { section: found.section, group: found.group, merge: found.merge, ...(found.section === 'mine' ? { stage: found.stage } : {}) }
  }
  const checking = { state: 'checking', label: 'Checking' }
  // #102 is the viewer's and #110 someone else's, both approved and clean in the scenario
  assert.deepEqual(place(variant(find(await allOpen(), 102), unknown)), { section: 'mine', group: 'readyToMerge', merge: checking, stage: 'approved' })
  assert.deepEqual(place(variant(find(await allOpen(), 110), unknown)), { section: 'others', group: 'readyToMerge', merge: checking })
  // the tile counts it as the table does
  const tiles = deriveTiles([variant(find(await allOpen(), 102), unknown)].map((pr) => deriveOpenRow(pr, ctx(), new Map())!), deriveClosed([], ctx()))
  assert.equal(tiles.mineReadyToMerge, 1)

  // not approved: UNKNOWN changes nothing, since the PR never reaches checking
  for (const number of [104, 106, 116]) {
    const pr = find(await allOpen(), number)
    assert.notEqual(pr.reviewDecision, 'APPROVED')
    assert.deepEqual(place(variant(pr, unknown)), place(variant(pr, { mergeStateStatus: 'BLOCKED' })), `#${number}`)
  }
  // approved with an issue chip: blocked by the chip, grouped as before
  for (const number of [102, 110]) {
    const running = withContexts(find(await allOpen(), number), [checkRun('Unit tests', 'IN_PROGRESS', null)])
    const placed = place(variant(running, unknown))
    assert.notEqual(placed.group, 'readyToMerge', `#${number}`)
    assert.deepEqual(placed, place(variant(running, { mergeStateStatus: 'BLOCKED' })), `#${number}`)
  }
})

// an approved, conflict-free PR of the viewer's own (#102, CLEAN in the scenario) under each merge status GitHub can report: only those GitHub itself would let merge, or has not yet computed, are offered Merge
test('a merge is offered for an approved, conflict-free PR when GitHub would allow it, and for no other status', async () => {
  const base = find(await allOpen(), 102)
  assert.equal(base.reviewDecision, 'APPROVED')
  const offered = (patch: Partial<RawOpenPr>): boolean => {
    const pr = variant(base, patch)
    const issues = deriveIssues(pr)
    return offersMerge(pr, deriveMerge(pr, issues, true), issues, true)
  }
  assert.equal(offered({}), true)
  assert.equal(offered({ mergeStateStatus: 'HAS_HOOKS' }), true)
  assert.equal(deriveMerge(variant(base, { mergeStateStatus: 'HAS_HOOKS' }), [], true).state, 'ready')
  assert.equal(offered({ mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }), true)
  // an approved PR that is waiting on GitHub still groups as Ready to merge, so the offer follows the group
  const checking = variant(base, { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' })
  assert.equal(mineGroupAndStage(checking, deriveMerge(checking, deriveIssues(checking), true)).group, 'readyToMerge')
  for (const status of ['UNSTABLE', 'BEHIND', 'BLOCKED'] as const) assert.equal(offered({ mergeStateStatus: status }), false, status)
  assert.equal(offered({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }), false)
  assert.equal(offered({ mergeable: 'CONFLICTING', mergeStateStatus: 'HAS_HOOKS' }), false)
  assert.equal(offered({ isDraft: true }), false)
  // not approved and still unknown: never offered
  assert.equal(offered({ reviewDecision: 'REVIEW_REQUIRED', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }), false)
  assert.equal(offered({ reviewDecision: 'CHANGES_REQUESTED', mergeStateStatus: 'HAS_HOOKS' }), false)
  // a failing check shows its chip and blocks the PR whatever else holds
  const failing = withContexts(variant(base, { mergeStateStatus: 'UNKNOWN', mergeable: 'UNKNOWN' }), [checkRun('Unit tests', 'COMPLETED', 'FAILURE')])
  assert.equal(offersMerge(failing, deriveMerge(failing, deriveIssues(failing), true), deriveIssues(failing), true), false)
})

test('mine groups and stages', async () => {
  const stage = async (number: number) => {
    const found = await mine(number)
    return [found.group, found.stage]
  }
  assert.deepEqual(await stage(101), ['changesRequested', 'changesRequested'])
  assert.deepEqual(await stage(102), ['readyToMerge', 'approved'])
  assert.deepEqual(await stage(120), ['awaitingReview', 'approved'])
  assert.deepEqual(await stage(104), ['awaitingReview', 'awaitingReview'])
  assert.deepEqual(await stage(103), ['drafts', 'draft'])
  assert.deepEqual((await mine(101)).changesRequested, { login: 'alex-mendez', alias: 'Alex', at: '2026-10-25T22:14:00Z', anchor: null })
  assert.equal((await mine(102)).changesRequested, null)
  assert.equal('flags' in await mine(101), false)
})

// #101 answered by the viewer: a push past alex-mendez's review, or alex-mendez re-requested
const pushedOid = 'c0ffee5d1e2a3b4c5d6e7f8091a2b3c4d5e6f708'

const pushedPast = (pr: RawOpenPr): RawOpenPr => {
  const copy = structuredClone(pr)
  const head = copy.headCommit.nodes[0]
  assert.ok(head)
  head.commit = { ...head.commit, oid: pushedOid, committedDate: '2026-10-26T09:30:00Z' }
  copy.recentCommits.nodes.push({ commit: { oid: pushedOid, committedDate: '2026-10-26T09:30:00Z' } })
  copy.recentCommits.totalCount += 1
  copy.headRefOid = pushedOid
  return copy
}

const requesting = (pr: RawOpenPr, ...logins: string[]): RawOpenPr =>
  variant(pr, { reviewRequests: { nodes: logins.map((login) => ({ requestedReviewer: { __typename: 'User', login } })) } })

// the review's commit is null, so only the dates can tell
const withoutReviewCommit = (pr: RawOpenPr): RawOpenPr =>
  variant(pr, { latestReviews: { nodes: pr.latestReviews.nodes.map((review) => ({ ...review, commit: null })) } })

const answered = async () => {
  const asked = find(await page1(), 101)
  return { asked, pushed: pushedPast(asked), reRequested: requesting(asked, 'alex-mendez') }
}

const mineOf = (pr: RawOpenPr): MineRow => {
  const found = deriveOpenRow(pr, ctx(), new Map())
  assert.equal(found?.section, 'mine')
  return found as MineRow
}

test('changes requested on yours stays your move until you push past the review or re-request the reviewer', async () => {
  const { asked, pushed, reRequested } = await answered()
  const placed = (pr: RawOpenPr) => [mineOf(pr).group, mineOf(pr).stage]
  // not answered yet: the review is on the head commit and nobody was re-requested
  assert.deepEqual(placed(asked), ['changesRequested', 'changesRequested'])
  assert.deepEqual(placed(withoutReviewCommit(asked)), ['changesRequested', 'changesRequested'])
  // answered with commits: by commit, or by date when the review's commit is null
  assert.deepEqual(placed(pushed), ['awaitingReview', 'updatedNotRequested'])
  assert.deepEqual(placed(withoutReviewCommit(pushed)), ['awaitingReview', 'updatedNotRequested'])
  // answered by re-requesting the reviewer, with or without a push
  assert.deepEqual(placed(reRequested), ['awaitingReview', 'reReviewRequested'])
  assert.deepEqual(placed(requesting(pushed, 'alex-mendez')), ['awaitingReview', 'reReviewRequested'])
  // requesting someone else, or a team, is no answer to alex-mendez
  assert.deepEqual(placed(requesting(asked, 'sam-tran')), ['changesRequested', 'changesRequested'])
  const team = variant(asked, { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'Team', name: scenario.team } }] } })
  assert.deepEqual(placed(team), ['changesRequested', 'changesRequested'])
  // with two reviewers requesting changes, both must be re-requested
  const twice = variant(asked, {
    latestReviews: { nodes: asked.latestReviews.nodes.map((review) => ({ ...review, state: 'CHANGES_REQUESTED' as const })) },
  })
  assert.deepEqual(placed(requesting(twice, 'alex-mendez')), ['changesRequested', 'changesRequested'])
  assert.deepEqual(placed(requesting(twice, 'alex-mendez', 'sam-tran')), ['awaitingReview', 'reReviewRequested'])
  // a draft stays a draft
  assert.deepEqual(placed(variant(pushed, { isDraft: true })), ['drafts', 'draft'])
})

test('an answered changes request keeps GitHub\'s decision as the chip, the reviewer and the pip', async () => {
  const { pushed, reRequested } = await answered()
  for (const pr of [pushed, reRequested]) {
    const found = mineOf(pr)
    assert.equal(found.issues[0]?.kind, 'changesRequested')
    assert.deepEqual(found.changesRequested, { login: 'alex-mendez', alias: 'Alex', at: '2026-10-25T22:14:00Z', anchor: null })
  }
  // the pip keeps its ✗ after a push; a re-requested reviewer shows as requested, as every pip does
  assert.equal(mineOf(pushed).reviewers.find((pip) => pip.login === 'alex-mendez')?.state, 'changes')
  assert.equal(mineOf(reRequested).reviewers.find((pip) => pip.login === 'alex-mendez')?.state, 'requested')
})

test('the changes-requested banner group and tile count only PRs not yet answered', async () => {
  const { pushed, reRequested } = await answered()
  const closed = deriveClosed(await closedPrs(), ctx())
  const replacing101 = async (pr: RawOpenPr): Promise<OpenRow[]> =>
    deriveOpenRows((await allOpen()).map((entry) => entry.number === 101 ? pr : entry), scenario.defaultBranch, ctx())
  for (const pr of [pushed, reRequested]) {
    const all = await replacing101(pr)
    const groups = groupRows(all).mine.groups
    // the banner draws one line per row in this group, so it disappears with it
    assert.deepEqual(groups.find((group) => group.key === 'changesRequested')?.rows, [])
    assert.deepEqual(groups.find((group) => group.key === 'awaitingReview')?.rows.map((entry) => entry.number), [101, 120, 104])
    const tiles = deriveTiles(all, closed)
    assert.deepEqual([tiles.mineChangesRequested, tiles.mineChangesRequestedDetail], [0, null])
  }
  // one answered and one not: only the unanswered one counts
  const second = variant(find(await page1(), 101), { number: 121, url: 'https://github.com/octo-example/orbit/pull/121' })
  const all = [...await replacing101(pushed), deriveOpenRow(second, ctx(), new Map())!]
  const tiles = deriveTiles(all, closed)
  assert.deepEqual([tiles.mineChangesRequested, tiles.mineChangesRequestedDetail], [1, { number: 121, by: 'Alex', at: '2026-10-25T22:14:00Z' }])
  assert.deepEqual(groupRows(all).mine.groups[0]?.rows.map((entry) => entry.number), [121])
})

test('self-review is current, stale or none against the head commit, read from the stored reports', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const at = new Date('2026-10-26T12:00:00Z')
    const put = async (name: string, text: string): Promise<void> => {
      await writeFile(join(dir, name), text, 'utf8')
      await utimes(join(dir, name), at, at)
    }
    await put('PR-101.md', 'Reviewed commit: `fix/webhook-retry` @ `e37eacd`\n')
    await put('PR-101-secondary.md', 'Reviewed commit: `fix/webhook-retry` @ `e37eacd`\n')
    await put('chore-flags-to-env.md', 'Reviewed commit: `chore/flags-to-env` @ `01fb234`\n')
    const prs = await allOpen()
    const clock = { now: () => Date.parse(scenario.now) }
    const cache = openCache({ path: ':memory:', clock })
    const store = openReportStore({ db: cache.db, clock, home: dir })
    const own = prs.filter((pr) => pr.author?.login === scenario.viewer)
    await store.importFiles({
      repo: scenario.repo,
      reportsDir: dir,
      ownBranches: own.map((pr) => ({ number: pr.number, headRef: pr.headRefName })),
      facts: (number) => {
        const pr = prs.find((candidate) => candidate.number === number)
        return pr === undefined ? { state: 'unknown', closedAt: null, own: false, headRef: null } : { state: 'open', closedAt: null, own: pr.author?.login === scenario.viewer, headRef: pr.headRefName }
      },
    })
    const reports = new Map<number, StoredReview>([...store.reviews(scenario.repo)].map(([number, list]) => [number, list[0]!]))
    const self = async (number: number) => (await mine(number, { reports })).selfReview
    const current = await self(101)
    assert.deepEqual({ ...current, id: typeof current.id }, {
      state: 'current', reviewedOid: 'e37eacd', headOid: 'e37eacd', tandem: true, id: 'number', file: 'PR-101.md', at: at.toISOString(),
    })
    // review-local's branch-named report is imported as the PR's self-review
    const stale = await self(120)
    assert.deepEqual([stale.state, stale.reviewedOid, stale.headOid, stale.tandem, stale.file], ['stale', '01fb234', '982d87f', false, 'chore-flags-to-env.md'])
    assert.deepEqual(await self(104), { state: 'none', reviewedOid: null, headOid: 'e3baedc', tandem: false, id: null, file: null, at: null })
  } finally {
    await cleanup()
  }
})

test('last activity names the actor and merges consecutive commits', async () => {
  const text = async (number: number) => (await row(number)).lastActivity.text
  assert.equal(await text(118), 'You requested changes')
  assert.equal(await text(106), 'Sam approved')
  assert.equal(await text(113), 'Sam pushed 2 commits')
  assert.equal(await text(109), 'Lee pushed 1 commit')
  assert.equal(await text(108), 'Lee edited the title')
  assert.equal(await text(107), 'Sam requested your review')
  assert.equal(await text(104), 'You requested review from platform-reviewers')
  assert.equal(await text(120), 'You requested review from review-helper')
  assert.equal(await text(101), 'You commented')
  assert.equal(await text(116), 'You commented')
  assert.equal(await text(103), 'You pushed 1 commit')
  // bot commits carry only a name
  assert.equal(await text(114), 'dependabot pushed 1 commit')
  assert.deepEqual((await row(108)).lastActivity, { at: '2026-10-25T16:20:00Z', actor: 'Lee', text: 'Lee edited the title', anchor: null })
})

test('last activity covers force pushes, draft changes and an empty timeline', async () => {
  const base = find(await page1(), 113)
  const timeline = (...nodes: RawTimelineItem[]) => variant(base, { timelineItems: { nodes } })
  const commit = (login: string, at: string): RawTimelineItem =>
    ({ __typename: 'PullRequestCommit', commit: { oid: at, committedDate: at, author: { name: login, user: { login } } } })
  const event = (__typename: string, createdAt: string): RawTimelineItem =>
    ({ __typename, actor: { login: 'sam-tran' }, createdAt, beforeCommit: null, afterCommit: null }) as RawTimelineItem
  const last = (pr: RawOpenPr) => deriveLastActivity(pr, config).text
  assert.equal(last(timeline(event('HeadRefForcePushedEvent', '2026-10-26T10:00:00Z'))), 'Sam force-pushed')
  assert.equal(last(timeline(event('ReadyForReviewEvent', '2026-10-26T10:00:00Z'))), 'Sam marked it ready for review')
  assert.equal(last(timeline(event('ConvertToDraftEvent', '2026-10-26T10:00:00Z'))), 'Sam converted it to a draft')
  // consecutive commits by different actors are not merged
  assert.equal(last(timeline(commit('lee-park', '2026-10-26T09:00:00Z'), commit('sam-tran', '2026-10-26T10:00:00Z'))), 'Sam pushed 1 commit')
  // a bot commit's user login carries [bot], which its other events do not
  assert.equal(last(timeline(commit('dependabot[bot]', '2026-10-26T10:00:00Z'))), 'dependabot pushed 1 commit')
  assert.equal(last(timeline(
    commit('sam-tran', '2026-10-26T08:00:00Z'), event('RenamedTitleEvent', '2026-10-26T08:30:00Z'),
    commit('sam-tran', '2026-10-26T09:00:00Z'), commit('sam-tran', '2026-10-26T10:00:00Z'),
  )), 'Sam pushed 2 commits')
  assert.deepEqual(deriveLastActivity(timeline(), config), { at: base.updatedAt, actor: null, text: 'Updated', anchor: null })
})

test('last activity carries the id of the event it describes, where the fetched data has one', async () => {
  const base = find(await page1(), 113)
  const anchorOf = (...nodes: RawTimelineItem[]) => deriveLastActivity(variant(base, { timelineItems: { nodes } }), config).anchor
  const commit = (oid: string, at: string): RawTimelineItem =>
    ({ __typename: 'PullRequestCommit', commit: { oid, committedDate: at, author: { name: 'Sam', user: { login: 'sam-tran' } } } })
  const comment = (databaseId: number | undefined, at: string): RawTimelineItem =>
    ({ __typename: 'IssueComment', databaseId, author: { login: 'sam-tran' }, createdAt: at }) as RawTimelineItem
  const review = (databaseId: number | undefined, at: string): RawTimelineItem =>
    ({ __typename: 'PullRequestReview', databaseId, author: { login: 'sam-tran' }, state: 'APPROVED', submittedAt: at, createdAt: at }) as RawTimelineItem
  assert.deepEqual(anchorOf(comment(4400123, '2026-10-26T10:00:00Z')), { kind: 'comment', id: '4400123' })
  assert.deepEqual(anchorOf(review(5500456, '2026-10-26T10:00:00Z')), { kind: 'review', id: '5500456' })
  // consecutive commits by one actor are one push: the link is the newest commit
  assert.deepEqual(anchorOf(commit('aaaaaaa1', '2026-10-26T09:00:00Z'), commit('bbbbbbb2', '2026-10-26T10:00:00Z')), { kind: 'commit', id: 'bbbbbbb2' })
  assert.deepEqual(anchorOf({ __typename: 'HeadRefForcePushedEvent', actor: { login: 'sam-tran' }, createdAt: '2026-10-26T10:00:00Z', beforeCommit: { oid: 'ccccccc3' }, afterCommit: { oid: 'ddddddd4' } }), { kind: 'commit', id: 'ddddddd4' })
  // an old cached row has no databaseId, and a force push can lack its after commit: no anchor, so the PR URL is used
  assert.equal(anchorOf(comment(undefined, '2026-10-26T10:00:00Z')), null)
  assert.equal(anchorOf(review(undefined, '2026-10-26T10:00:00Z')), null)
  assert.equal(anchorOf({ __typename: 'HeadRefForcePushedEvent', actor: null, createdAt: '2026-10-26T10:00:00Z', beforeCommit: null, afterCommit: null }), null)
  // events GitHub gives no id for in this data
  for (const typename of ['ReviewRequestedEvent', 'ReadyForReviewEvent', 'ConvertToDraftEvent', 'RenamedTitleEvent']) {
    assert.equal(anchorOf({ __typename: typename, actor: { login: 'sam-tran' }, createdAt: '2026-10-26T10:00:00Z', requestedReviewer: null } as RawTimelineItem), null, typename)
  }
})

// the three-PR chain of the fixtures, as GitHub marks it (#110 at the bottom) and as an unmarked chain of branches
const unmarked = (prs: readonly RawOpenPr[]): RawOpenPr[] => prs.map((pr) => ({ ...structuredClone(pr), stack: null, stackEntry: null }))
// an old cached row: written before version 13, so it lacks both fields
const withoutMarkFields = (prs: readonly RawOpenPr[]): RawOpenPr[] => prs.map((pr) => {
  const copy: Partial<RawOpenPr> = structuredClone(pr)
  delete copy.stack
  delete copy.stackEntry
  return copy as RawOpenPr
})

test('a stack is what GitHub marks, with its position and size, whatever page a layer is on', async () => {
  const all = await allOpen()
  assert.deepEqual(Object.fromEntries(deriveStacks(all)), { 110: { position: 1, size: 3 }, 111: { position: 2, size: 3 }, 112: { position: 3, size: 3 } })
  // page 1 alone holds #111 only, and GitHub's own numbers still place it
  assert.deepEqual(Object.fromEntries(deriveStacks(await page1())), { 111: { position: 2, size: 3 } })
  assert.deepEqual((await row(111)).stack, { position: 2, size: 3 })
  assert.equal((await row(113)).stack, null)
  // a marked layer stays a stack member, and also names the open PR it is based on, with GitHub's numbers
  assert.deepEqual((await row(111)).basedOn, { number: 110, position: 2, size: 3 })
})

test('a PR based on another open PR\'s branch that GitHub does not mark is no stack: it is based on that PR, with the position and size it would have', async () => {
  const all = unmarked(await allOpen())
  assert.equal(deriveStacks(all).size, 0)
  const rows = deriveOpenRows(all, scenario.defaultBranch, ctx())
  const of = (number: number) => find(rows, number)
  for (const number of [110, 111, 112]) assert.equal(of(number).stack, null, `#${number}`)
  assert.equal(of(110).basedOn, null)
  assert.deepEqual(of(111).basedOn, { number: 110, position: 2, size: 3 })
  assert.deepEqual(of(112).basedOn, { number: 111, position: 3, size: 3 })
  assert.equal(of(113).basedOn, null)
  // the agent cell is handed no stack, so Review stack is not offered
  const seen: unknown[] = []
  deriveOpenRows(all, scenario.defaultBranch, ctx({ agent: (_pr, stack) => (seen.push(stack), null) }))
  assert.ok(seen.length > 0)
  assert.ok(seen.every((stack) => stack === null))
})

test('a PR GitHub marks keeps its stack and is based on the open PR its base is the branch of; a half-marked set of fields is no stack', async () => {
  const all = await allOpen()
  const rows = deriveOpenRows(all, scenario.defaultBranch, ctx())
  assert.deepEqual(rows.filter((entry) => entry.stack !== null).map((entry) => [entry.number, entry.stack, entry.basedOn]).sort((a, b) => Number(a[0]) - Number(b[0])), [
    [110, { position: 1, size: 3 }, null],
    [111, { position: 2, size: 3 }, { number: 110, position: 2, size: 3 }],
    [112, { position: 3, size: 3 }, { number: 111, position: 3, size: 3 }],
  ])
  const half = find(all, 111)
  assert.equal(deriveStacks([{ ...half, stackEntry: null }]).size, 0)
  assert.equal(deriveStacks([{ ...half, stack: null }]).size, 0)
  // a stack of one that GitHub marks is kept as reported, and a position past the size cannot be a layer
  assert.deepEqual(Object.fromEntries(deriveStacks([{ ...half, stack: { size: 1 }, stackEntry: { position: 1 } }])), { 111: { position: 1, size: 1 } })
  assert.equal(deriveStacks([{ ...half, stack: { size: 2 }, stackEntry: { position: 3 } }]).size, 0)
})

test('an old cached row, from before the stack fields, renders as not stacked and shows the based-on indication where the base rule applies', async () => {
  const old = withoutMarkFields(await allOpen())
  assert.ok(old.every((pr) => !('stack' in pr) && !('stackEntry' in pr)))
  const rows = deriveOpenRows(old, scenario.defaultBranch, ctx())
  assert.ok(rows.every((entry) => entry.stack === null))
  assert.deepEqual(find(rows, 111).basedOn, { number: 110, position: 2, size: 3 })
  assert.deepEqual(find(rows, 112).basedOn, { number: 111, position: 3, size: 3 })
  assert.equal(find(rows, 110).basedOn, null)
})

test('the based-on rule handles branches, forks named after the default branch, and cycles', () => {
  const pr = (number: number, headRefName: string, baseRefName: string) => ({ number, headRefName, baseRefName })
  const branched = deriveBasedOn([pr(1, 'a', 'main'), pr(2, 'b', 'a'), pr(3, 'c', 'a'), pr(4, 'd', 'c')], 'main', new Map())
  assert.deepEqual(Object.fromEntries(branched), {
    2: { number: 1, position: 2, size: 4 }, 3: { number: 1, position: 2, size: 4 }, 4: { number: 3, position: 3, size: 4 },
  })
  // a fork PR whose head is called main is nobody's base
  assert.equal(deriveBasedOn([pr(5, 'main', 'main'), pr(6, 'x', 'main')], 'main', new Map()).size, 0)
  assert.equal(deriveBasedOn([pr(7, 'p', 'q'), pr(8, 'q', 'p')], 'main', new Map()).size, 0)
  // a PR GitHub marks names the same parent, with the position and size of its marker rather than the chain's
  assert.deepEqual(Object.fromEntries(deriveBasedOn([pr(1, 'a', 'main'), pr(2, 'b', 'a')], 'main', new Map([[2, { position: 4, size: 5 }]]))), { 2: { number: 1, position: 4, size: 5 } })
  // a marked PR on the primary branch, on a branch no open PR has, or in a cycle of base links is based on nothing
  assert.equal(deriveBasedOn([pr(1, 'a', 'main')], 'main', new Map([[1, { position: 1, size: 2 }]])).size, 0)
  assert.equal(deriveBasedOn([pr(2, 'b', 'a')], 'main', new Map([[2, { position: 2, size: 2 }]])).size, 0)
  assert.equal(deriveBasedOn([pr(7, 'p', 'q'), pr(8, 'q', 'p')], 'main', new Map([[7, { position: 1, size: 2 }], [8, { position: 2, size: 2 }]])).size, 0)
  // with no default branch cached, master and main are the primary branch: a marked PR on either is based on nothing, even when a fork PR's head has that name
  for (const primary of ['main', 'master']) {
    assert.equal(deriveBasedOn([pr(5, primary, 'x'), pr(6, 'y', primary)], null, new Map([[6, { position: 1, size: 2 }]])).size, 0, primary)
  }
  // the marked layer on main ends the chain, so a fork whose head is main and whose base is that layer's branch makes no cycle, and the layer above still names it
  const forked = [pr(1, 'main', 'a'), pr(2, 'a', 'main'), pr(3, 'b', 'a')]
  assert.deepEqual(Object.fromEntries(deriveBasedOn(forked, null, new Map([[2, { position: 1, size: 2 }], [3, { position: 2, size: 2 }]]))), {
    1: { number: 2, position: 2, size: 3 }, 3: { number: 2, position: 2, size: 2 },
  })
  // an unmarked PR above it is placed on a chain that starts at the marked layer, which both it and the fork reach
  assert.deepEqual(deriveBasedOn(forked, null, new Map([[2, { position: 1, size: 2 }]])).get(3), { number: 2, position: 2, size: 3 })
  // and a marked PR on any other branch an open PR has as its head is still based on that PR
  assert.deepEqual(Object.fromEntries(deriveBasedOn([pr(5, 'release', 'x'), pr(6, 'y', 'release')], null, new Map([[6, { position: 2, size: 2 }]]))), { 6: { number: 5, position: 2, size: 2 } })
})

test('with no default branch cached, a stacked row on main shows no based-on even when an open fork PR\'s head is main', async () => {
  const all = await allOpen()
  const bottom = find(all, 110)
  assert.equal(bottom.baseRefName, 'main')
  const fork = { ...structuredClone(find(all, 113)), headRefName: 'main', baseRefName: 'release/next', stack: null, stackEntry: null } as RawOpenPr
  const rows = deriveOpenRows([...all.filter((pr) => pr.number !== 113), fork], null, ctx())
  assert.deepEqual([find(rows, 110).stack, find(rows, 110).basedOn], [{ position: 1, size: 3 }, null])
  assert.deepEqual(find(rows, 111).basedOn, { number: 110, position: 2, size: 3 })
})

// the fixtures' marked stack (#110 on main, #111 on #110, #112 on #111) and the same branches unmarked, as Others' rows and as the viewer's own
const asSection = (prs: readonly RawOpenPr[], section: 'mine' | 'others'): RawOpenPr[] =>
  section === 'others' ? [...prs] : prs.map((pr) => [110, 111, 112].includes(pr.number) ? { ...structuredClone(pr), author: { __typename: 'User', login: scenario.viewer, avatarUrl: '' } } as RawOpenPr : pr)

for (const section of ['mine', 'others'] as const) {
  test(`in ${section === 'mine' ? 'Mine' : 'Others\''}, a stacked PR on an open PR is based on it, one on the primary branch or on a PR that is not open is based on nothing, and an unstacked PR keeps its chain's numbers`, async () => {
    const marked = asSection(await allOpen(), section)
    const rows = deriveOpenRows(marked, scenario.defaultBranch, ctx())
    for (const number of [110, 111, 112]) assert.equal(find(rows, number).section, section, `#${number}`)
    // on an open PR: GitHub's stack, and the PR below it
    assert.deepEqual([find(rows, 111).stack, find(rows, 111).basedOn], [{ position: 2, size: 3 }, { number: 110, position: 2, size: 3 }])
    assert.deepEqual([find(rows, 112).stack, find(rows, 112).basedOn], [{ position: 3, size: 3 }, { number: 111, position: 3, size: 3 }])
    // on the primary branch
    assert.deepEqual([find(rows, 110).stack, find(rows, 110).basedOn], [{ position: 1, size: 3 }, null])
    // #110 is no longer open: #111 keeps GitHub's stack and names nothing, and #112 still names #111
    const closedBelow = deriveOpenRows(marked.filter((pr) => pr.number !== 110), scenario.defaultBranch, ctx())
    assert.deepEqual([find(closedBelow, 111).stack, find(closedBelow, 111).basedOn], [{ position: 2, size: 3 }, null])
    assert.deepEqual(find(closedBelow, 112).basedOn, { number: 111, position: 3, size: 3 })
    // unstacked: the chain's own position and size, which a closed bottom shortens
    const chain = deriveOpenRows(unmarked(marked), scenario.defaultBranch, ctx())
    assert.deepEqual([find(chain, 111).stack, find(chain, 111).basedOn], [null, { number: 110, position: 2, size: 3 }])
    const shortened = deriveOpenRows(unmarked(marked).filter((pr) => pr.number !== 110), scenario.defaultBranch, ctx())
    assert.deepEqual([find(shortened, 111).basedOn, find(shortened, 112).basedOn], [null, { number: 111, position: 2, size: 2 }])
  })
}

test('tickets come from the title, then the branch, then linked issues; bodies only carry no-ticket', async () => {
  const tickets = async (number: number) => (await row(number)).tickets
  assert.deepEqual(await tickets(101), [{ system: 'Jira', label: 'ORB-251' }])
  // lowercase in the title, and only in the branch
  assert.deepEqual(await tickets(113), [{ system: 'Jira', label: 'ORB-433' }])
  assert.deepEqual(await tickets(106), [{ system: 'Jira', label: 'ORB-377' }])
  assert.deepEqual(await tickets(102), [{ system: 'GitHub', label: '#57', url: 'https://github.com/octo-example/orbit/issues/57' }])
  assert.deepEqual(await tickets(116), [{ system: 'none', label: 'no-ticket' }])
  // keys only in the body are not tickets, and bot branches are never read
  assert.deepEqual(await tickets(118), [])
  assert.deepEqual(await tickets(107), [])
  assert.deepEqual(await tickets(114), [])
})

test('ticket links, distinct matches and the no-ticket marker', async () => {
  const jira = { ...config.tickets[0], baseUrl: 'https://jira.example.test/' } as Config['tickets'][number]
  const linked = { ...config, tickets: [jira] }
  const source = (title: string, headRefName = 'feat/x', body = '') => ({ title, headRefName, body, closingIssuesReferences: { nodes: [] } })
  assert.deepEqual(deriveTickets(source('ORB-1 and orb-1, then ORB-2', 'feat/orb-9'), false, linked), [
    { system: 'Jira', label: 'ORB-1', url: 'https://jira.example.test/browse/ORB-1' },
    { system: 'Jira', label: 'ORB-2', url: 'https://jira.example.test/browse/ORB-2' },
  ])
  // a site whose tickets stand under another path names it in the template
  assert.deepEqual(deriveTickets(source('ABC-12 tidy'), false, { ...config, tickets: [{ ...jira, baseUrl: 'https://example.atlassian.net', linkTemplate: '{baseUrl}/jira/browse/{key}' }] }), [{ system: 'Jira', label: 'ABC-12', url: 'https://example.atlassian.net/jira/browse/ABC-12' }])
  // a key is one part of the address, whatever it holds
  assert.deepEqual(deriveTickets(source('ABC-12#part tidy'), false, { ...config, tickets: [{ ...jira, pattern: '[a-z]+-\\d+#[a-z]+' }] }), [{ system: 'Jira', label: 'ABC-12#PART', url: 'https://jira.example.test/browse/ABC-12%23PART' }])
  // a found ticket suppresses the marker
  assert.deepEqual(deriveTickets(source('ORB-3 tidy', 'x', 'no-ticket'), false, config), [{ system: 'Jira', label: 'ORB-3' }])
  assert.deepEqual(deriveTickets(source('tidy', 'x', 'NO-TICKET here'), false, config), [{ system: 'none', label: 'no-ticket' }])
  assert.deepEqual(deriveTickets(source('tidy', 'x', 'no-tickets'), false, config), [])
  // an empty list, or every system off, hides tickets everywhere
  assert.deepEqual(deriveTickets(source('ORB-4', 'x', 'no-ticket'), false, { ...config, tickets: [] }), [])
  const off = { ...config, tickets: config.tickets.map((system) => ({ ...system, enabled: false })) }
  assert.deepEqual(deriveTickets(source('ORB-4', 'x', 'no-ticket'), false, off), [])
  // a template that needs no base URL links without one
  const template = { ...config, tickets: [{ ...jira, baseUrl: '', linkTemplate: 'https://github.com/{repo}/issues/{n}' }] }
  assert.deepEqual(deriveTickets(source('GH-12'), false, template), [{ system: 'Jira', label: 'GH-12', url: 'https://github.com/octo-example/orbit/issues/12' }])
})

test('people resolve through config, with GitHub avatars for the unlisted and You for the viewer', () => {
  assert.deepEqual(personView('review-helper', null, config), {
    login: 'review-helper', alias: 'review-helper', initials: 'RH', color: null, avatarUrl: 'https://github.com/review-helper.png',
  })
  assert.deepEqual(personView('alex-mendez', 'https://avatars.example.test/a', config), {
    login: 'alex-mendez', alias: 'Alex', initials: 'AL', color: '#0F766E', avatarUrl: 'https://avatars.example.test/a',
  })
  assert.equal(personView('sam-tran', 'https://avatars.example.test/s', config).avatarUrl, null)
  assert.deepEqual(personView('Vera-Quill', null, config), { login: 'Vera-Quill', alias: 'You', initials: 'VQ', color: '#1D4ED8', avatarUrl: null })
  // a local image is served by the server's avatar route under the configured login, never as a path
  const local = { ...config, people: [{ login: 'Priya-K', alias: 'Priya', initials: 'PK', color: '#B45309', avatar: '~/pictures/priya k.png' }] }
  assert.equal(personView('priya-k', 'https://avatars.example.test/p', local).avatarUrl, '/api/avatar/Priya-K')
  assert.equal(localAvatarUrl('lee park'), '/api/avatar/lee%20park')
})

test('closed PRs split into Today and Yesterday* by local day, newest first', async () => {
  const closed = deriveClosed(await closedPrs(), ctx())
  assert.deepEqual([closed.today.label, closed.today.from, closed.today.to], ['Today', scenario.todayFrom, scenario.now])
  assert.deepEqual([closed.yesterday.label, closed.yesterday.isMondayRule, closed.yesterday.from, closed.yesterday.to],
    ['Yesterday*', true, scenario.yesterdayFrom, scenario.yesterdayTo])
  assert.deepEqual(closed.today.rows.map((entry) => entry.number), [100, 93])
  assert.deepEqual(closed.yesterday.rows.map((entry) => entry.number), [99, 97, 96, 98, 95, 94])
  // in utc mode #99 (02:30Z Monday) is Today
  const utc = deriveClosed(await closedPrs(), ctx({ config: { ...config, todayStartsAt: 'utc' } }))
  assert.deepEqual(utc.today.rows.map((entry) => entry.number), [100, 93, 99])
  assert.deepEqual(utc.yesterday.rows.map((entry) => entry.number), [97, 96, 98, 95, 94])
})

test('closed rows say who merged or closed them, and carry their tickets', async () => {
  const closed = deriveClosed(await closedPrs(), ctx())
  const all = [...closed.today.rows, ...closed.yesterday.rows]
  const by = Object.fromEntries(all.map((entry) => [entry.number, [entry.outcome, entry.closedBy.text]]))
  assert.deepEqual(by, {
    100: ['merged', 'merged by you'],
    93: ['closed', 'closed by Lee'],
    99: ['merged', 'merged by Sam'],
    97: ['merged', 'merged by Alex'],
    96: ['closed', 'superseded'],
    98: ['closed', 'closed by Priya'],
    95: ['merged', 'merged by you'],
    94: ['merged', 'merged by Alex'],
  })
  assert.deepEqual(find(all, 97).closedBy, { alias: 'Alex', login: 'alex-mendez', text: 'merged by Alex' })
  assert.deepEqual(find(all, 96).closedBy, { label: 'superseded', text: 'superseded' })
  const tickets = Object.fromEntries(all.map((entry) => [entry.number, entry.tickets.map((ticket) => ticket.label)]))
  assert.deepEqual(tickets, { 100: ['ORB-266'], 93: ['no-ticket'], 99: ['ORB-280'], 97: ['#51'], 96: [], 98: [], 95: ['ORB-240'], 94: [] })
  assert.deepEqual(find(all, 100), {
    number: 100,
    url: 'https://github.com/octo-example/orbit/pull/100',
    title: 'fix(sync): raise the upstream timeout',
    author: { login: 'vera-quill', alias: 'You', initials: 'VQ', color: '#1D4ED8', avatarUrl: null },
    outcome: 'merged',
    closedBy: { alias: 'You', login: 'vera-quill', text: 'merged by you' },
    closedAt: '2026-10-26T13:10:00Z',
    headRef: 'fix/orb-266-timeout',
    tickets: [{ system: 'Jira', label: 'ORB-266' }],
  })
})

test('tiles and counts agree with the tables', async () => {
  const all = await rows()
  const closed = deriveClosed(await closedPrs(), ctx())
  assert.deepEqual(deriveTiles(all, closed), {
    yourMove: 3,
    mineChangesRequested: 1,
    mineChangesRequestedDetail: { number: 101, by: 'Alex', at: '2026-10-25T22:14:00Z' },
    mineReadyToMerge: 1,
    waitingOnAuthor: 6,
    closedToday: 2,
    closedPrevious: { count: 6, merged: 4, closed: 2, label: 'Fri–Sun*' },
  })
  assert.deepEqual(deriveCounts(all), { mine: { open: 5, drafts: 1 }, others: { open: 12, drafts: 1 } })
  const tuesday = deriveClosed(await closedPrs(), ctx({ clock: { now: () => Date.parse('2026-10-27T14:00:00Z') } }))
  assert.equal(deriveTiles(all, tuesday).closedPrevious.label, 'yesterday')
})

test('groups keep display order, hold rows in attention order, and name a lone bot', async () => {
  const { mine: mineSection, others } = groupRows(await rows())
  assert.deepEqual(mineSection.groups.map((group) => [group.key, group.rows.map((entry) => entry.number)]), [
    ['changesRequested', [101]], ['readyToMerge', [102]], ['awaitingReview', [120, 104]], ['drafts', [103]],
  ])
  assert.deepEqual(others.groups.map((group) => [group.key, group.label, group.rows.map((entry) => entry.number)]), [
    // Re-review first, oldest activity first (#107 then #106), then the requested #109
    ['yourMove', 'Your move', [107, 106, 109]],
    ['readyToMerge', 'Ready to merge', [110]],
    // Requested of you first (#108), then newest activity first: #118 (Oct 26 13:50), #113 (10:05), #111 (09:14), #112 (Oct 24 14:58), #116 (13:00)
    ['waitingOnAuthor', 'Waiting on author', [108, 118, 113, 111, 112, 116]],
    ['bots', 'Bots', [114, 115]],
    ['drafts', 'Drafts', [119]],
  ])
  assert.equal(others.groups.find((group) => group.key === 'yourMove')?.sub, 'requested of you or pushed since your review')
  assert.equal(others.groups.find((group) => group.key === 'waitingOnAuthor')?.sub, 'conflicts, changes requested, no push since your review, or not requested of you')
  const oneBot = groupRows((await rows()).filter((entry) => entry.number !== 115))
  assert.equal(oneBot.others.groups.find((group) => group.key === 'bots')?.label, 'dependabot')
})

test('the derived view has the API shape, with injected freshness', async () => {
  const view = deriveView(
    { open: await allOpen(), defaultBranch: scenario.defaultBranch, closed: await closedPrs() },
    ctx({ freshness: (number) => number === 113 ? { state: 'stale', fetchedAt: '2026-10-26T14:00:00Z' } : { state: 'current', fetchedAt: scenario.now } }),
  )
  assert.deepEqual(Object.keys(view), ['viewer', 'now', 'tiles', 'counts', 'mine', 'others', 'closed'])
  assert.equal(view.now, scenario.now)
  assert.deepEqual(view.viewer, { login: 'vera-quill', alias: 'You', initials: 'VQ', color: '#1D4ED8', avatarUrl: null })
  const shown = [...view.mine.groups, ...view.others.groups].flatMap((group) => group.rows as OpenRow[])
  assert.equal(shown.length, 18)
  assert.deepEqual(find(shown, 113).freshness, { state: 'stale', fetchedAt: '2026-10-26T14:00:00Z' })
  const sample = find(shown, 110)
  assert.deepEqual(Object.keys(sample).sort(), [
    'additions', 'agent', 'author', 'baseRef', 'basedOn', 'changedFiles', 'createdAt', 'deletions', 'flags', 'freshness', 'group', 'headOid',
    'headRef', 'headSha', 'issues', 'lastActivity', 'merge', 'number', 'primaryBase', 'refresh', 'reviewers', 'section', 'stack', 'tickets', 'title', 'url',
  ])
  assert.deepEqual([sample.headOid, sample.headRef, sample.baseRef, sample.agent, sample.refresh], ['cb052a4', 'feat/import-reader', 'main', null, null])
  // freshness defaults to current as of now
  assert.deepEqual((await row(110)).freshness, { state: 'current', fetchedAt: scenario.now })
  // JSON-safe, so the server can send it as is
  assert.deepEqual(JSON.parse(JSON.stringify(view)), view)
})

test('a deleted author and a null review decision do not break a row', async () => {
  const base = find(await page1(), 113)
  const found = deriveOpenRow(variant(base, { author: null, reviewDecision: null }), ctx(), new Map())
  assert.equal(found?.author.login, 'ghost')
  assert.equal(found?.section, 'others')
})

// GitHub drops a reviewer from latestReviews once a review is re-requested of them, and keeps their
// approval or change request in latestOpinionatedReviews. These variants move a fixture's reviews there.
const droppedByReRequest = (pr: RawOpenPr, ...reviewers: string[]): RawOpenPr => {
  const moved = pr.latestReviews.nodes.filter((review) => reviewers.includes(review.author?.login ?? ''))
  return variant(pr, {
    latestReviews: { nodes: pr.latestReviews.nodes.filter((review) => !moved.includes(review)) },
    latestOpinionatedReviews: {
      nodes: [
        ...pr.latestOpinionatedReviews.nodes.filter((review) => !reviewers.includes(review.author?.login ?? '')),
        ...moved.filter((review) => review.state !== 'COMMENTED'),
      ],
    },
  })
}

const othersRow = (pr: RawOpenPr): OtherRow => {
  const found = deriveOpenRow(pr, ctx(), new Map())
  assert.equal(found?.section, 'others')
  return found as OtherRow
}

// #107 is the viewer's old change request, re-requested, on a head that moved; the review's commit
// is moved into the last-30 window so the pushes since it can be counted
const reRequestedOfViewer = async (): Promise<RawOpenPr> => {
  const base = find(await page1(), 107)
  const earlier = base.recentCommits.nodes[0]?.commit.oid
  assert.ok(earlier)
  const review = base.latestReviews.nodes[0]
  assert.ok(review)
  return variant(base, { latestReviews: { nodes: [{ ...review, commit: { oid: earlier } }] } })
}

test('a review GitHub dropped from latestReviews on a re-request still counts: a moved head and a re-request is your move', async () => {
  const kept = await reRequestedOfViewer()
  const dropped = droppedByReRequest(kept, 'vera-quill')
  assert.deepEqual(dropped.latestReviews.nodes, [])
  assert.equal(dropped.latestOpinionatedReviews.nodes[0]?.state, 'CHANGES_REQUESTED')
  const found = othersRow(dropped)
  assert.equal(found.group, 'yourMove')
  // the pushes since the viewer's review are still counted, and the request is still flagged
  assert.deepEqual(found.flags, [
    { kind: 'reReview', label: 'Re-review · 1 push since yours', count: 1, sinceSha: dropped.recentCommits.nodes[dropped.recentCommits.nodes.length - 1]?.commit.oid },
    { kind: 'requestedOfYou', label: 'Requested of you' },
  ])
  // and the row is the same one the review would have made had GitHub kept it in latestReviews
  assert.deepEqual(found, othersRow(kept))
})

test('a dropped change request on an unmoved head with no re-request is still the author\'s turn', async () => {
  const kept = await reRequestedOfViewer()
  const head = kept.headRefOid
  const review = kept.latestReviews.nodes[0]
  assert.ok(review)
  const unmoved = variant(kept, {
    reviewRequests: { nodes: [] },
    latestReviews: { nodes: [{ ...review, commit: { oid: head } }] },
  })
  const dropped = droppedByReRequest(unmoved, 'vera-quill')
  assert.equal(othersRow(unmoved).group, 'waitingOnAuthor')
  assert.equal(othersRow(dropped).group, 'waitingOnAuthor')
  assert.deepEqual(othersRow(dropped).flags, [])
})

test('on yours, a change request only in latestOpinionatedReviews is answered by re-requesting that reviewer', async () => {
  const { asked } = await answered()
  const dropped = droppedByReRequest(asked, 'alex-mendez')
  assert.deepEqual(dropped.latestReviews.nodes.map((review) => review.author?.login), ['sam-tran'])
  const placed = (pr: RawOpenPr) => [mineOf(pr).group, mineOf(pr).stage]
  // not re-requested: still the viewer's move, with the reviewer named
  assert.deepEqual(placed(dropped), ['changesRequested', 'changesRequested'])
  assert.deepEqual(mineOf(dropped).changesRequested, { login: 'alex-mendez', alias: 'Alex', at: '2026-10-25T22:14:00Z', anchor: null })
  // re-requested: the PR waits on its reviewer, as it would with the review in latestReviews
  assert.deepEqual(placed(requesting(dropped, 'alex-mendez')), ['awaitingReview', 'reReviewRequested'])
  assert.equal(mineOf(requesting(dropped, 'alex-mendez')).reviewers.find((pip) => pip.login === 'alex-mendez')?.state, 'requested')
  // a push past the review also answers it, by commit
  assert.deepEqual(placed(pushedPast(dropped)), ['awaitingReview', 'updatedNotRequested'])
})

test('latestReviewsOf keeps the newest review per reviewer across both connections', () => {
  const review = (login: string | null, state: RawOpenPr['latestReviews']['nodes'][number]['state'], submittedAt: string | null, oid = 'c1') =>
    ({ author: login === null ? null : { login }, state, submittedAt, commit: { oid } })
  const pr = (reviews: ReturnType<typeof review>[], opinionated: ReturnType<typeof review>[]): RawOpenPr =>
    ({ latestReviews: { nodes: reviews }, latestOpinionatedReviews: { nodes: opinionated } }) as RawOpenPr
  const summary = (value: RawOpenPr) => latestReviewsOf(value).map((found) => [found.author?.login, found.state, found.commit?.oid])

  // a later comment does not displace an earlier change request, and a later approval beats an earlier comment
  assert.deepEqual(summary(pr(
    [review('ana', 'COMMENTED', '2026-10-26T12:00:00Z', 'c2'), review('bo', 'APPROVED', '2026-10-26T12:00:00Z', 'c2')],
    [review('ana', 'CHANGES_REQUESTED', '2026-10-26T10:00:00Z', 'c1'), review('bo', 'APPROVED', '2026-10-26T12:00:00Z', 'c2')],
  )), [['ana', 'CHANGES_REQUESTED', 'c1'], ['bo', 'APPROVED', 'c2']])
  // the opinionated list wins when it holds the newer review
  assert.deepEqual(summary(pr(
    [review('ana', 'COMMENTED', '2026-10-26T10:00:00Z', 'c1')],
    [review('ana', 'APPROVED', '2026-10-26T12:00:00Z', 'c2')],
  )), [['ana', 'APPROVED', 'c2']])
  // a reviewer in only one list is kept, whichever, and logins match regardless of case
  assert.deepEqual(summary(pr(
    [review('Ana', 'COMMENTED', '2026-10-26T10:00:00Z')],
    [review('bo', 'CHANGES_REQUESTED', '2026-10-26T09:00:00Z'), review('ANA', 'APPROVED', '2026-10-26T11:00:00Z', 'c3')],
  )), [['ANA', 'APPROVED', 'c3'], ['bo', 'CHANGES_REQUESTED', 'c1']])
  // a tie between two decisions keeps the review latestReviews reported
  assert.deepEqual(summary(pr(
    [review('ana', 'APPROVED', '2026-10-26T10:00:00Z', 'c1')],
    [review('ana', 'CHANGES_REQUESTED', '2026-10-26T10:00:00Z', 'c2')],
  )), [['ana', 'APPROVED', 'c1']])
  // a review with no date loses to one with a date; two lists holding the same ghost review count it once
  assert.deepEqual(summary(pr(
    [review('ana', 'APPROVED', null)],
    [review('ana', 'CHANGES_REQUESTED', '2026-10-26T10:00:00Z')],
  )), [['ana', 'CHANGES_REQUESTED', 'c1']])
  assert.equal(latestReviewsOf(pr([review(null, 'APPROVED', '2026-10-26T10:00:00Z')], [review(null, 'APPROVED', '2026-10-26T10:00:00Z')])).length, 1)
  assert.deepEqual(summary(pr([], [])), [])
})

// a comment-only review (COMMENTED) is neither an approval nor a change request: GitHub reports it as the reviewer's newest review but keeps their earlier decision in latestOpinionatedReviews and in reviewDecision
const commentedAfter = (pr: RawOpenPr, login: string, submittedAt: string): RawOpenPr => {
  const decided = pr.latestOpinionatedReviews.nodes.find((review) => review.author?.login === login)
  assert.ok(decided)
  const comment = { author: { login }, state: 'COMMENTED' as const, submittedAt, commit: decided.commit }
  return variant(pr, {
    latestReviews: { nodes: [...pr.latestReviews.nodes.filter((review) => review.author?.login !== login), comment] },
  })
}

test('a later comment from a reviewer who requested changes keeps the change request on yours', async () => {
  const { asked, pushed, reRequested } = await answered()
  const commented = commentedAfter(asked, 'alex-mendez', '2026-10-25T23:00:00Z')
  const pip = (pr: RawOpenPr) => mineOf(pr).reviewers.find((found) => found.login === 'alex-mendez')?.state
  assert.equal(pip(commented), 'changes')
  assert.deepEqual([mineOf(commented).group, mineOf(commented).stage], ['changesRequested', 'changesRequested'])
  assert.deepEqual(mineOf(commented).changesRequested, { login: 'alex-mendez', alias: 'Alex', at: '2026-10-25T22:14:00Z', anchor: null })
  // a push past the change request still answers it, and so does a re-request
  const pushedAfter = commentedAfter(pushed, 'alex-mendez', '2026-10-25T23:00:00Z')
  assert.deepEqual([mineOf(pushedAfter).group, mineOf(pushedAfter).stage], ['awaitingReview', 'updatedNotRequested'])
  const reRequestedAfter = commentedAfter(reRequested, 'alex-mendez', '2026-10-25T23:00:00Z')
  assert.deepEqual([mineOf(reRequestedAfter).group, mineOf(reRequestedAfter).stage], ['awaitingReview', 'reReviewRequested'])
})

test('a later comment after an approval keeps the approval pip, and a comment alone is a neutral pip', async () => {
  const base = find(await allOpen(), 104)
  const approved = variant(base, {
    reviewDecision: 'APPROVED',
    latestReviews: { nodes: [{ author: { login: 'alex-mendez' }, state: 'APPROVED', submittedAt: '2026-10-25T10:00:00Z', commit: { oid: base.headRefOid } }] },
    latestOpinionatedReviews: { nodes: [{ author: { login: 'alex-mendez' }, state: 'APPROVED', submittedAt: '2026-10-25T10:00:00Z', commit: { oid: base.headRefOid } }] },
    reviewRequests: { nodes: [] },
  })
  const commented = commentedAfter(approved, 'alex-mendez', '2026-10-25T11:00:00Z')
  assert.deepEqual(reviewerPips(commented, config).map((pip) => [pip.login, pip.state]), [['alex-mendez', 'approved']])
  const only = variant(base, {
    reviewDecision: null,
    latestReviews: { nodes: [{ author: { login: 'alex-mendez' }, state: 'COMMENTED', submittedAt: '2026-10-25T11:00:00Z', commit: { oid: base.headRefOid } }] },
    latestOpinionatedReviews: { nodes: [] },
    reviewRequests: { nodes: [] },
  })
  assert.deepEqual(reviewerPips(only, config).map((pip) => [pip.login, pip.state]), [['alex-mendez', 'commented']])
  // it is not an approval: the PR stays in the Waiting for user action group with a neutral stage
  assert.deepEqual([mineOf(variant(only, { author: { __typename: 'User', login: scenario.viewer, avatarUrl: '' } })).group], ['awaitingReview'])
})

test('on others\' PRs a comment after a change request keeps the author\'s turn until they push', async () => {
  const base = find(await page1(), 107)
  const moved = reRequestedOfViewer
  const kept = await moved()
  // vera-quill is the viewer here, so use another reviewer: lee-park requested changes at the old commit, then commented
  const review = { author: { login: 'lee-park' }, state: 'CHANGES_REQUESTED' as const, submittedAt: '2026-10-23T14:12:00Z', commit: { oid: base.headRefOid } }
  const unmoved = variant(kept, {
    reviewRequests: { nodes: [] },
    latestReviews: { nodes: [{ ...review, state: 'COMMENTED', submittedAt: '2026-10-23T15:00:00Z' }, { ...kept.latestReviews.nodes[0]!, commit: { oid: base.headRefOid } }] },
    latestOpinionatedReviews: { nodes: [review] },
  })
  const row = othersRow(unmoved)
  assert.equal(row.group, 'waitingOnAuthor')
  assert.equal(row.reviewers.find((pip) => pip.login === 'lee-park')?.state, 'changes')
})

test('on others\' PRs a comment-only review from another user shows a neutral pip and changes neither group nor stage', async () => {
  const base = find(await page1(), 107)
  const bare = variant(base, { reviewDecision: null, reviewRequests: { nodes: [] }, latestReviews: { nodes: [] }, latestOpinionatedReviews: { nodes: [] } })
  const commented = variant(bare, {
    latestReviews: { nodes: [{ author: { login: 'lee-park' }, state: 'COMMENTED', submittedAt: '2026-10-26T09:00:00Z', commit: { oid: base.headRefOid } }] },
  })
  const row = othersRow(commented)
  assert.deepEqual(row.reviewers.map((pip) => [pip.login, pip.state]), [['lee-park', 'commented']])
  assert.equal(row.group, othersRow(bare).group)
  assert.equal(row.issues.some((issue) => issue.kind === 'changesRequested'), false)
})

test('latestReviewsOf never lets a comment displace the same reviewer\'s approval or change request', () => {
  const review = (login: string, state: RawOpenPr['latestReviews']['nodes'][number]['state'], submittedAt: string) =>
    ({ author: { login }, state, submittedAt, commit: { oid: 'c1' } })
  const pr = { latestReviews: { nodes: [review('ana', 'COMMENTED', '2026-10-26T12:00:00Z')] }, latestOpinionatedReviews: { nodes: [review('ana', 'CHANGES_REQUESTED', '2026-10-26T10:00:00Z')] } } as RawOpenPr
  assert.deepEqual(latestReviewsOf(pr).map((found) => found.state), ['CHANGES_REQUESTED'])
})

test('last activity names a comment-only review and a comment is no change request', async () => {
  const base = find(await page1(), 113)
  const timeline = variant(base, {
    timelineItems: { nodes: [{ __typename: 'PullRequestReview', author: { login: 'sam-tran' }, state: 'COMMENTED', submittedAt: '2026-10-26T10:00:00Z', createdAt: '2026-10-26T10:00:00Z' } as RawTimelineItem] },
  })
  assert.deepEqual(deriveLastActivity(timeline, config), { at: '2026-10-26T10:00:00Z', actor: 'Sam', text: 'Sam commented', anchor: null })
})

// invented rows for the Your move order: only group, flags, last activity, and number matter to it
const moveRow = (base: OtherRow, number: number, at: string, flag: 'reReview' | 'requestedOfYou' | null, group: OtherRow['group'] = 'yourMove'): OtherRow => ({
  ...base,
  number,
  group,
  flags: flag === null ? [] : [{ kind: flag, label: flag }],
  lastActivity: { ...base.lastActivity, at },
})

test('Your move lists Re-review first, then the rest of the group, oldest activity first inside each, ties by higher number', async () => {
  const base = (await rows()).find((entry): entry is OtherRow => entry.section === 'others')!
  const input = [
    moveRow(base, 1, '2026-10-20T10:00:00Z', null),
    moveRow(base, 2, '2026-10-22T10:00:00Z', 'reReview'),
    moveRow(base, 3, '2026-10-18T10:00:00Z', 'requestedOfYou'),
    moveRow(base, 4, '2026-10-21T10:00:00Z', 'reReview'),
    moveRow(base, 5, '2026-10-19T10:00:00Z', 'requestedOfYou'),
    moveRow(base, 6, '2026-10-20T10:00:00Z', null),
    moveRow(base, 7, '2026-10-23T10:00:00Z', null),
  ]
  const order = (list: readonly OtherRow[]): number[] => groupRows(list).others.groups[0]!.rows.map((entry) => entry.number)
  // Requested of you sits with the unflagged rows, not above them: 3, 5, 6, 1, 7 by age (6 before 1 on the tie)
  assert.deepEqual(order(input), [4, 2, 3, 5, 6, 1, 7])
  assert.deepEqual(order([...input].reverse()), [4, 2, 3, 5, 6, 1, 7])
})

test('the other Others\' groups keep Re-review, then Requested of you, then newest activity first', async () => {
  const base = (await rows()).find((entry): entry is OtherRow => entry.section === 'others')!
  const input = [
    moveRow(base, 1, '2026-10-20T10:00:00Z', null, 'waitingOnAuthor'),
    moveRow(base, 2, '2026-10-22T10:00:00Z', null, 'waitingOnAuthor'),
    moveRow(base, 3, '2026-10-18T10:00:00Z', 'requestedOfYou', 'waitingOnAuthor'),
    moveRow(base, 4, '2026-10-19T10:00:00Z', 'reReview', 'waitingOnAuthor'),
  ]
  assert.deepEqual(groupRows(input).others.groups[2]!.rows.map((entry) => entry.number), [4, 3, 2, 1])
})

test('the attention comparator is a total order across groups, with Your move rows ahead of other groups\' rows of the same flag', async () => {
  const base = (await rows()).find((entry): entry is OtherRow => entry.section === 'others')!
  const input = [
    moveRow(base, 1, '2026-10-20T10:00:00Z', null),
    moveRow(base, 2, '2026-10-25T10:00:00Z', null, 'waitingOnAuthor'),
    moveRow(base, 3, '2026-10-24T10:00:00Z', 'reReview', 'waitingOnAuthor'),
    moveRow(base, 4, '2026-10-23T10:00:00Z', 'reReview'),
    moveRow(base, 5, '2026-10-19T10:00:00Z', null),
  ]
  const forward = [...input].sort(attentionOrder).map((entry) => entry.number)
  assert.deepEqual(forward, [4, 3, 5, 1, 2])
  assert.deepEqual([...input].reverse().sort(attentionOrder).map((entry) => entry.number), forward)
})

test('the Changes requested banner and chip carry the anchor of the review that requested changes, and none when its id is unknown', async () => {
  const pr = find(await page1(), 101)
  const withId = (id: number | undefined): RawOpenPr => {
    const tag = (review: RawOpenPr['latestReviews']['nodes'][number]) => review.state === 'CHANGES_REQUESTED' ? { ...review, databaseId: id } : review
    return { ...pr, latestReviews: { nodes: pr.latestReviews.nodes.map(tag) }, latestOpinionatedReviews: { nodes: pr.latestOpinionatedReviews.nodes.map(tag) } }
  }
  const rowOf = (raw: RawOpenPr): MineRow => deriveOpenRow(raw, ctx(), deriveStacks([])) as MineRow
  const found = rowOf(withId(5500456))
  assert.deepEqual(found.changesRequested?.anchor, { kind: 'review', id: '5500456' })
  assert.deepEqual(found.issues.find((issue) => issue.kind === 'changesRequested')?.anchor, { kind: 'review', id: '5500456' })
  // a row cached before the id was fetched has none, so the page links to the PR URL
  const old = rowOf(withId(undefined))
  assert.equal(old.changesRequested?.anchor, null)
  assert.equal(old.issues.find((issue) => issue.kind === 'changesRequested')?.anchor ?? null, null)
  assert.equal(old.changesRequested?.login, 'alex-mendez')
})
