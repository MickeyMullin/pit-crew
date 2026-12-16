// test/others-unrequested.test.ts
// an Others' PR the viewer never reviewed and is not requested on waits on its author; only a request of the viewer's login, or commits since the viewer's latest review, make it the viewer's move. Every expected value below is written out by hand from the PR's data, never read back from the code under test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchesOthers, noFilters } from '../public/filters.ts'
import { attentionOrder as pageAttentionOrder } from '../public/state.ts'
import { buildQueue, defaultAutoReview } from '../src/autoreview.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { attentionOrder, deriveIssues, deriveMerge, deriveView, otherGroup } from '../src/derive.ts'
import type { DerivedView, OpenRow, OtherGroup, OtherRow } from '../src/derive.ts'
import type { RawOpenPr, RawReview } from '../src/github.ts'
import { agentCell } from '../src/launcher.ts'
import { rowState } from '../src/notify.ts'
import { scenario } from './fixtures/scenario.ts'
import { openPage1 } from './helpers.ts'

// invented throughout: the scenario's repository and viewer, an invented author, PR numbers, and SHAs
const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }
const clock = { now: () => Date.parse(scenario.now) }
const ctx = { config, clock, timeZone: scenario.timeZone }
const author = 'lee-park'
const older = '1111111111111111111111111111111111111111'
const head = '2222222222222222222222222222222222222222'

// a non-draft PR into the primary branch, mergeable, with green checks, GitHub wanting a review, no review and no request: none of Ready to merge, Conflicts, CI failing, or CI not run applies
const plain = async (number = 4102, updatedAt = '2026-10-26T09:00:00Z'): Promise<RawOpenPr> => {
  const shape = (await openPage1()).data.repository?.pullRequests.nodes.find((pr) => pr.number === 113)
  assert.ok(shape)
  const copy = structuredClone(shape)
  const check = copy.headCommit.nodes[0]!.commit.statusCheckRollup
  return {
    ...copy,
    number,
    title: 'feat(search): keep saved filters across sessions',
    url: `https://github.com/${scenario.repo}/pull/${number}`,
    isDraft: false,
    author: { __typename: 'User', login: author, avatarUrl: 'https://example.test/avatars/lee-park' },
    baseRefName: scenario.defaultBranch,
    headRefName: `feat/saved-filters-${number}`,
    headRefOid: head,
    updatedAt,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BLOCKED',
    reviewDecision: 'REVIEW_REQUIRED',
    reviewRequests: { nodes: [] },
    latestReviews: { nodes: [] },
    latestOpinionatedReviews: { nodes: [] },
    headCommit: { nodes: [{ commit: { oid: head, committedDate: '2026-10-26T08:30:00Z', statusCheckRollup: check } }] },
    recentCommits: { totalCount: 2, nodes: [{ commit: { oid: older, committedDate: '2026-10-25T16:00:00Z' } }, { commit: { oid: head, committedDate: '2026-10-26T08:30:00Z' } }] },
    timelineItems: { nodes: [] },
    userContentEdits: { nodes: [] },
    lastEditedAt: null,
  } as RawOpenPr
}

const user = (login: string): RawOpenPr['reviewRequests']['nodes'][number] => ({ requestedReviewer: { __typename: 'User', login } })
const team = (name: string): RawOpenPr['reviewRequests']['nodes'][number] => ({ requestedReviewer: { __typename: 'Team', name } })
const requested = (pr: RawOpenPr, ...nodes: RawOpenPr['reviewRequests']['nodes']): RawOpenPr => ({ ...pr, reviewRequests: { nodes } })
// the viewer's comment-only review at a commit, which counts as the viewer's latest review and decides nothing on GitHub
const reviewedAt = (pr: RawOpenPr, oid: string): RawOpenPr => {
  const review: RawReview = { databaseId: 7001, author: { login: scenario.viewer }, state: 'COMMENTED', submittedAt: '2026-10-25T17:00:00Z', commit: { oid } }
  return { ...pr, latestReviews: { nodes: [review] } }
}

const groupOf = (pr: RawOpenPr): OtherGroup => {
  const issues = deriveIssues(pr)
  return otherGroup(pr, issues, deriveMerge(pr, issues, true), config)
}

const viewOf = (prs: RawOpenPr[]): DerivedView => deriveView({ open: prs, defaultBranch: scenario.defaultBranch, closed: [] }, ctx)

const othersRows = (view: DerivedView): OtherRow[] => view.others.groups.flatMap((group) => group.rows)

const rowOf = (view: DerivedView, number: number): OtherRow | undefined => othersRows(view).find((row) => row.number === number)

const queueOf = (view: DerivedView, prs: RawOpenPr[]) =>
  buildQueue({ rows: othersRows(view), openPrs: prs, settings: { ...defaultAutoReview(), enabled: true, others: true }, reports: new Map(), runs: [], sweeps: [], lastSweepRows: null, viewer: scenario.viewer })

type Expected = { group: OtherGroup, flags: string[], reason: 'requested' | 'pushed' | null }

const requestedFlag = { kind: 'requestedOfYou', label: 'Requested of you' }
const onePush = { kind: 'reReview', label: 'Re-review · 1 push since yours', count: 1, sinceSha: head }

const cases: [string, (base: RawOpenPr) => RawOpenPr, Expected][] = [
  ['never reviewed and not requested', (pr) => pr, { group: 'waitingOnAuthor', flags: [], reason: null }],
  ['requested of the viewer by login', (pr) => requested(pr, user(scenario.viewer)), { group: 'yourMove', flags: ['requestedOfYou'], reason: 'requested' }],
  ['requested of the viewer by login in another letter case', (pr) => requested(pr, user('Vera-Quill')), { group: 'yourMove', flags: ['requestedOfYou'], reason: 'requested' }],
  ['requested of a team only', (pr) => requested(pr, team('platform-reviewers')), { group: 'waitingOnAuthor', flags: [], reason: null }],
  ['requested of someone else only', (pr) => requested(pr, user('sam-tran')), { group: 'waitingOnAuthor', flags: [], reason: null }],
  ['requested of a team and of the viewer', (pr) => requested(pr, team('platform-reviewers'), user(scenario.viewer)), { group: 'yourMove', flags: ['requestedOfYou'], reason: 'requested' }],
  ['reviewed by the viewer at the head and not requested', (pr) => reviewedAt(pr, head), { group: 'waitingOnAuthor', flags: [], reason: null }],
  ['reviewed by the viewer at the head and requested again', (pr) => requested(reviewedAt(pr, head), user(scenario.viewer)), { group: 'yourMove', flags: ['requestedOfYou'], reason: 'requested' }],
  ['reviewed by the viewer, with a commit since, not requested', (pr) => reviewedAt(pr, older), { group: 'yourMove', flags: ['reReview'], reason: 'pushed' }],
  ['reviewed by the viewer, with a commit since, requested of a team only', (pr) => requested(reviewedAt(pr, older), team('platform-reviewers')), { group: 'yourMove', flags: ['reReview'], reason: 'pushed' }],
  ['reviewed by the viewer, with a commit since, and requested again', (pr) => requested(reviewedAt(pr, older), user(scenario.viewer)), { group: 'yourMove', flags: ['reReview', 'requestedOfYou'], reason: 'requested' }],
  ['a draft, never reviewed and not requested', (pr) => ({ ...pr, isDraft: true }), { group: 'drafts', flags: [], reason: null }],
  ['a draft requested of the viewer', (pr) => requested({ ...pr, isDraft: true }, user(scenario.viewer)), { group: 'drafts', flags: ['requestedOfYou'], reason: null }],
]

test('the pure group helper: only a request of the viewer\'s login, or a commit since the viewer\'s review, makes an unrequested, unreviewed PR the viewer\'s move', async () => {
  const base = await plain()
  for (const [name, make, expected] of cases) assert.equal(groupOf(make(base)), expected.group, name)
})

test('the real row builder: group, flags, tiles, the Status filter, notifications, and the auto-review queue follow the same rule', async () => {
  const base = await plain()
  for (const [name, make, expected] of cases) {
    const pr = make(base)
    const view = viewOf([pr])
    const row = rowOf(view, 4102)
    assert.ok(row, name)
    if (expected.group === 'drafts') {
      // others' drafts are in Drafts: no tile, nothing queued, and only the Requested of you flag when it applies
      assert.equal(row.group, 'drafts', name)
      assert.deepEqual(row.flags.map((flag) => flag.kind), expected.flags, name)
      assert.deepEqual([view.tiles.yourMove, view.tiles.waitingOnAuthor], [0, 0], name)
      assert.deepEqual(queueOf(view, [pr]).items, [], name)
      continue
    }
    assert.equal(row.group, expected.group, name)
    assert.deepEqual(row.flags.map((flag) => flag.kind), expected.flags, name)
    assert.deepEqual([view.tiles.yourMove, view.tiles.waitingOnAuthor], expected.group === 'yourMove' ? [1, 0] : [0, 1], name)
    const yourMove = view.others.groups.find((group) => group.key === 'yourMove')!
    const waiting = view.others.groups.find((group) => group.key === 'waitingOnAuthor')!
    assert.deepEqual([yourMove.rows.map((each) => each.number), waiting.rows.map((each) => each.number)], expected.group === 'yourMove' ? [[4102], []] : [[], [4102]], name)
    assert.equal(matchesOthers({ ...noFilters().others, status: 'yourMove' })(row), expected.group === 'yourMove', name)
    assert.equal(matchesOthers({ ...noFilters().others, status: 'waitingOnAuthor' })(row), expected.group === 'waitingOnAuthor', name)
    // new for review is Your move without the Re-review flag, which is now a request of the viewer alone
    assert.equal(rowState(row).newForReview, expected.group === 'yourMove' && !expected.flags.includes('reReview'), name)
    const queue = queueOf(view, [pr])
    assert.deepEqual(queue.items.map((item) => [item.number, item.reason]), expected.reason === null ? [] : [[4102, expected.reason]], name)
    assert.equal(queue.qualified, expected.reason === null ? 0 : 1, name)
  }
  // the Re-review flag names the one push since the viewer's review
  assert.deepEqual(rowOf(viewOf([reviewedAt(base, older)]), 4102)?.flags, [onePush])
  assert.deepEqual(rowOf(viewOf([requested(base, user(scenario.viewer))]), 4102)?.flags, [requestedFlag])
})

test('the group subtitles say what each group now holds', async () => {
  const view = viewOf([await plain()])
  assert.equal(view.others.groups.find((group) => group.key === 'yourMove')?.sub, 'requested of you or pushed since your review')
  assert.equal(view.others.groups.find((group) => group.key === 'waitingOnAuthor')?.sub, 'conflicts, changes requested, no push since your review, or not requested of you')
})

test('a request removed from a PR the viewer never reviewed moves it to Waiting on author on the next derivation, and back on a new request', async () => {
  const base = await plain()
  const cycles: [RawOpenPr, OtherGroup, string[]][] = [
    [requested(base, user(scenario.viewer)), 'yourMove', ['requestedOfYou']],
    [base, 'waitingOnAuthor', []],
    [requested(base, user(scenario.viewer)), 'yourMove', ['requestedOfYou']],
  ]
  for (const [index, [pr, group, flags]] of cycles.entries()) {
    const row = rowOf(viewOf([pr]), 4102)
    assert.equal(row?.group, group, `cycle ${index + 1}`)
    assert.deepEqual(row?.flags.map((flag) => flag.kind), flags, `cycle ${index + 1}`)
  }
})

test('the higher-precedence groups and the Requested of you flag on Waiting on author rows are unchanged', async () => {
  const base = await plain()
  const asked = requested(base, user(scenario.viewer))
  const rowFor = (pr: RawOpenPr): OtherRow => {
    const row = rowOf(viewOf([pr]), 4102)
    assert.ok(row)
    return row
  }
  // conflicts hold a requested PR in Waiting on author, still flagged
  const conflicting = rowFor({ ...asked, mergeable: 'CONFLICTING' })
  assert.deepEqual([conflicting.group, conflicting.flags], ['waitingOnAuthor', [requestedFlag]])
  // an unanswered change request by someone else does too
  const changes: RawReview = { databaseId: 7002, author: { login: 'sam-tran' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-26T09:00:00Z', commit: { oid: head } }
  const asking = rowFor({ ...asked, reviewDecision: 'CHANGES_REQUESTED', latestReviews: { nodes: [changes] }, latestOpinionatedReviews: { nodes: [changes] } })
  assert.deepEqual([asking.group, asking.flags], ['waitingOnAuthor', [requestedFlag]])
  // approved and clean is Ready to merge whether or not it was requested or reviewed
  for (const pr of [base, asked]) assert.equal(rowFor({ ...pr, reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', latestOpinionatedReviews: { nodes: [{ ...changes, state: 'APPROVED' }] }, latestReviews: { nodes: [{ ...changes, state: 'APPROVED' }] } }).group, 'readyToMerge')
  // CI moves no row: failing or not run, an unrequested, unreviewed PR waits on its author and a requested one is the viewer's move
  const failing = (pr: RawOpenPr): RawOpenPr => {
    const copy = structuredClone(pr)
    copy.headCommit.nodes[0]!.commit.statusCheckRollup = { contexts: { totalCount: 1, nodes: [{ __typename: 'CheckRun', name: 'Unit tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://example.test/job', checkSuite: null } as never] } }
    return copy
  }
  const notRun = (pr: RawOpenPr): RawOpenPr => {
    const copy = structuredClone(pr)
    copy.headCommit.nodes[0]!.commit.statusCheckRollup = { contexts: { totalCount: 0, nodes: [] } }
    return copy
  }
  assert.deepEqual([rowFor(failing(base)).group, rowFor(notRun(base)).group], ['waitingOnAuthor', 'waitingOnAuthor'])
  assert.deepEqual([rowFor(failing(asked)).group, rowFor(notRun(asked)).group], ['yourMove', 'yourMove'])
  // a bot's PR is in the bots group whatever was requested
  const bot: RawOpenPr = { ...base, author: { __typename: 'Bot', login: 'dependabot', avatarUrl: 'https://example.test/avatars/dependabot' } }
  assert.equal(rowFor(bot).group, 'bots')
})

test('the flat list puts an unrequested, unreviewed PR with everything else, after the requested ones, on the server and on the page', async () => {
  // #4103 is pushed since the viewer's review, #4104 requested, #4105 requested but conflicting, and #4106 unrequested and unreviewed, the oldest of them all
  const prs = [
    reviewedAt(await plain(4103, '2026-10-26T12:00:00Z'), older),
    requested(await plain(4104, '2026-10-26T11:00:00Z'), user(scenario.viewer)),
    { ...requested(await plain(4105, '2026-10-26T10:00:00Z'), user(scenario.viewer)), mergeable: 'CONFLICTING' } as RawOpenPr,
    await plain(4106, '2026-10-20T09:00:00Z'),
  ]
  const rows: OpenRow[] = othersRows(viewOf(prs))
  assert.deepEqual(rows.map((row) => [row.number, row.group]).sort(), [[4103, 'yourMove'], [4104, 'yourMove'], [4105, 'waitingOnAuthor'], [4106, 'waitingOnAuthor']])
  // Re-review in Your move, the rest of Your move, Requested of you elsewhere, then everything else
  for (const order of [attentionOrder, pageAttentionOrder]) {
    assert.deepEqual([...rows].sort(order).map((row) => row.number), [4103, 4104, 4105, 4106])
    assert.deepEqual([...rows].reverse().sort(order).map((row) => row.number), [4103, 4104, 4105, 4106])
  }
  // grouped, Your move is Re-review first and Waiting on author is Requested of you first
  const view = viewOf(prs)
  assert.deepEqual(view.others.groups.filter((group) => group.rows.length > 0).map((group) => [group.key, group.rows.map((row) => row.number)]), [['yourMove', [4103, 4104]], ['waitingOnAuthor', [4105, 4106]]])
})

test('auto-review leaves an unrequested, unreviewed PR alone, while the manual review is offered exactly as on a requested one', async () => {
  const base = await plain()
  const asked = requested(base, user(scenario.viewer))
  const queued = (pr: RawOpenPr): number[] => queueOf(viewOf([pr]), [pr]).items.flatMap((item) => item.kind === 'others' ? [item.number] : [])
  assert.deepEqual(queued(base), [])
  assert.deepEqual(queued(asked), [4102])
  // the Agent cell's idle start does not read the group: a tandem review is offered and nothing makes it unavailable
  const cell = agentCell(base, config, undefined, undefined)
  assert.equal(cell.state, 'idle')
  assert.deepEqual(cell.action, { kind: 'review', label: 'Tandem review', command: 'review-pr', args: ['4102', '--tandem'], runner: 'claude' })
  const offers = (pr: RawOpenPr) => agentCell(pr, config, undefined, undefined).starts.map((start) => [start.kind, start.command, start.args, start.unavailable])
  assert.deepEqual(offers(base), [['tandem', 'review-pr', ['4102', '--tandem'], null], ['default', 'review-pr', ['4102'], null]])
  assert.deepEqual(offers(asked), offers(base))
})
