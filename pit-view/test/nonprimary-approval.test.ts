// test/nonprimary-approval.test.ts
// a PR into a branch other than the primary one (a feature branch, a release branch, or a stacked PR's parent) usually carries no review decision, since no rule there requires a review, so its counted reviews say whether it is approved. The expected answers come from the decision table written out below, which imports nothing from the code under test, and every reader of the merge state must equal it: the row's merge state, group and stage, the tiles, the filters, the Agent cell, the drawer, the server's guard, the notifications, and the scheduler's qualification
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { actionOffers } from '../public/actionsview.ts'
import { cellModel, showsMerge } from '../public/agent.ts'
import type { AgentCell } from '../public/agent.ts'
import { matchesMine, matchesOthers, noFilters } from '../public/filters.ts'
import { mergeRefusal } from '../src/actions.ts'
import { buildQueue, defaultAutoReview } from '../src/autoreview.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { deriveLastReadings, deriveView } from '../src/derive.ts'
import type { DerivedView, MineRow, OpenRow, OtherRow } from '../src/derive.ts'
import type { RawCheckContext, RawMergeStateStatus, RawOpenPr, RawReview } from '../src/github.ts'
import { rowState } from '../src/notify.ts'
import { scenario } from './fixtures/scenario.ts'
import { openPage1 } from './helpers.ts'

const bases = ['primary', 'feature', 'release', 'stacked'] as const
// approved: GitHub's decision is APPROVED. reviewRequired: one counted approval, but GitHub still wants another. emptyApproved: no decision and one counted approval. emptyNone: no decision and no review. emptyApprovedThenChanges: no decision, one counted approval, then another reviewer's change request
const histories = ['approved', 'reviewRequired', 'emptyApproved', 'emptyNone', 'emptyApprovedThenChanges'] as const
const drafts = [false, true] as const
const statuses = ['CLEAN', 'HAS_HOOKS', 'UNKNOWN', 'BLOCKED', 'BEHIND'] as const
// none: a passing check. ciNotRun: a chip that withholds nothing. ciFailing and conflicts: chips that withhold Merge
const chips = ['none', 'ciNotRun', 'ciFailing', 'conflicts'] as const
// other: someone else's PR, never reviewed by the viewer and not requested of them. asked: the same, with the viewer requested by login
const owners = ['mine', 'other', 'asked', 'bot'] as const

type Cell = {
  base: typeof bases[number]
  history: typeof histories[number]
  draft: boolean
  status: typeof statuses[number]
  chip: typeof chips[number]
  owner: typeof owners[number]
}

const cells: Cell[] = bases.flatMap((base) => histories.flatMap((history) => drafts.flatMap((draft) => statuses.flatMap((status) => chips.flatMap((chip) => owners.map((owner) => ({ base, history, draft, status, chip, owner })))))))

const nameOf = (cell: Cell): string => Object.values(cell).map(String).join(' / ')

// THE DECISION TABLE, independent of the code under test

// approved: GitHub's APPROVED on any base. On a base that is not the primary branch, an empty decision with a counted approval and no counted change request is approved too. REVIEW_REQUIRED is never approved, and neither is an empty decision on the primary branch
const approved = (cell: Cell): boolean =>
  cell.history === 'approved' || (cell.base !== 'primary' && cell.history === 'emptyApproved')

const counted = (cell: Cell): boolean => cell.history !== 'emptyNone'

const withholds = (cell: Cell): boolean => cell.chip === 'ciFailing' || cell.chip === 'conflicts'

// a draft reads the draft state. An approved PR with no withholding chip reads Ready on CLEAN or HAS_HOOKS and Checking on UNKNOWN. Anything else takes the lower states: Blocked with any chip (GitHub's own APPROVED with a counted review also raises a status chip on BLOCKED or BEHIND, which approval by counted reviews alone does not), Needs review with no counted review, and Needs approval with one
const expectedMerge = (cell: Cell): { state: string, label: string } => {
  if (cell.draft) return { state: 'draft', label: '—' }
  if (approved(cell) && !withholds(cell)) {
    if (cell.status === 'CLEAN' || cell.status === 'HAS_HOOKS') return { state: 'ready', label: 'Ready' }
    if (cell.status === 'UNKNOWN') return { state: 'checking', label: 'Checking' }
  }
  const statusChip = cell.history === 'approved' && (cell.status === 'BLOCKED' || cell.status === 'BEHIND')
  if (cell.chip !== 'none' || statusChip) return { state: 'blocked', label: 'Blocked' }
  if (!counted(cell)) return { state: 'needsReview', label: 'Needs review' }
  return { state: 'needsApproval', label: 'Needs approval' }
}

const readsReady = (cell: Cell): boolean => ['ready', 'checking'].includes(expectedMerge(cell).state)

// the viewer's own: Drafts, Ready to merge, or Waiting for user action (awaitingReview). Someone else's: Drafts while a draft, Ready to merge, Waiting on author while it conflicts, and otherwise Your move only when it is requested of the viewer, since the viewer has not reviewed it; unrequested, it is Waiting on author. A bot's: always the bots group
const expectedGroup = (cell: Cell): string | null => {
  if (cell.owner === 'bot') return 'bots'
  if (cell.owner === 'mine') return cell.draft ? 'drafts' : readsReady(cell) ? 'readyToMerge' : 'awaitingReview'
  if (cell.draft) return 'drafts'
  if (readsReady(cell)) return 'readyToMerge'
  if (cell.chip === 'conflicts') return 'waitingOnAuthor'
  return cell.owner === 'asked' ? 'yourMove' : 'waitingOnAuthor'
}

// a Mine row's stage: draft, approved in Ready to merge, and otherwise approved only when GitHub's decision says so
const expectedStage = (cell: Cell): string => {
  if (cell.draft) return 'draft'
  if (readsReady(cell)) return 'approved'
  return cell.history === 'approved' ? 'approved' : 'awaitingReview'
}

// Merge stays on the primary branch alone and needs GitHub's own APPROVED there: the viewer's own PR on CLEAN, HAS_HOOKS, or UNKNOWN, a bot's on CLEAN or HAS_HOOKS, and nobody else's
const expectedOffer = (cell: Cell): boolean => {
  if (cell.base !== 'primary' || cell.draft || cell.history !== 'approved' || withholds(cell)) return false
  if (cell.owner === 'mine') return cell.status === 'CLEAN' || cell.status === 'HAS_HOOKS' || cell.status === 'UNKNOWN'
  if (cell.owner === 'bot') return cell.status === 'CLEAN' || cell.status === 'HAS_HOOKS'
  return false
}

// invented people and branches. #102 is the viewer's own in the scenario; the reviewers are neither the viewer nor any author here
const elsewhere = 'lee-park'
const botLogin = 'dependabot'
const firstReviewer = 'sam-tran'
const secondReviewer = 'priya-k'
const baseRefs: Record<Cell['base'], string> = { primary: scenario.defaultBranch, feature: 'feat/search-filters', release: 'release/2', stacked: 'feat/parent-layer' }

const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer }
const clock = { now: () => Date.parse(scenario.now) }

const review = (login: string, state: RawReview['state'], submittedAt: string, oid: string): RawReview =>
  ({ author: { login }, state, submittedAt, commit: { oid } }) as RawReview

const decisionOf: Record<Cell['history'], RawOpenPr['reviewDecision']> = {
  approved: 'APPROVED',
  reviewRequired: 'REVIEW_REQUIRED',
  emptyApproved: null,
  emptyNone: null,
  emptyApprovedThenChanges: null,
}

const reviewsOf = (history: Cell['history'], oid: string): RawReview[] => {
  if (history === 'emptyNone') return []
  const approval = review(firstReviewer, 'APPROVED', '2026-10-26T10:00:00Z', oid)
  return history === 'emptyApprovedThenChanges' ? [approval, review(secondReviewer, 'CHANGES_REQUESTED', '2026-10-26T11:00:00Z', oid)] : [approval]
}

const checkRun = (conclusion: string): RawCheckContext =>
  ({ __typename: 'CheckRun', name: 'Unit tests', status: 'COMPLETED', conclusion, detailsUrl: 'https://example.test/job', checkSuite: null }) as unknown as RawCheckContext

const contextsOf = (chip: Cell['chip']): RawCheckContext[] => chip === 'ciNotRun' ? [] : [checkRun(chip === 'ciFailing' ? 'FAILURE' : 'SUCCESS')]

const withReviews = (pr: RawOpenPr, decision: RawOpenPr['reviewDecision'], nodes: RawReview[]): RawOpenPr =>
  ({ ...pr, reviewDecision: decision, latestReviews: { nodes }, latestOpinionatedReviews: { nodes } }) as RawOpenPr

const prOf = (base: RawOpenPr, cell: Cell): RawOpenPr => {
  const head = base.headCommit.nodes[0]
  assert.ok(head)
  const contexts = contextsOf(cell.chip)
  return withReviews({
    ...base,
    mergeStateStatus: cell.status as RawMergeStateStatus,
    mergeable: cell.chip === 'conflicts' ? 'CONFLICTING' : 'MERGEABLE',
    isDraft: cell.draft,
    baseRefName: baseRefs[cell.base],
    author: { ...base.author, login: cell.owner === 'mine' ? scenario.viewer : cell.owner === 'bot' ? botLogin : elsewhere },
    reviewRequests: { nodes: cell.owner === 'asked' ? [{ requestedReviewer: { __typename: 'User', login: scenario.viewer } }] : [] },
    headCommit: { nodes: [{ commit: { ...head.commit, statusCheckRollup: { contexts: { totalCount: contexts.length, nodes: contexts } } } }] },
  } as RawOpenPr, decisionOf[cell.history], reviewsOf(cell.history, base.headRefOid))
}

// a stacked PR's parent sits in the same list, so its base really is another PR's branch. The parent is someone else's draft, which is in Others' Drafts, so it adds a row there and no tile or queue item of its own
const parentOf = (base: RawOpenPr): RawOpenPr => ({ ...base, number: 900, headRefName: baseRefs.stacked, isDraft: true, author: { ...base.author, login: elsewhere } } as RawOpenPr)

const prsOf = (base: RawOpenPr, cell: Cell): RawOpenPr[] => cell.base === 'stacked' ? [prOf(base, cell), parentOf(base)] : [prOf(base, cell)]

const idleCell = {
  state: 'idle',
  label: 'Self-review',
  action: { kind: 'selfReview', label: 'Self-review', command: 'review-local', args: ['102'], runner: 'claude' },
  starts: [],
  commit: null,
  lastReviewAt: null,
  runId: null, runner: null, command: null, args: null, status: null, startedAt: null, lastStepAt: null, step: null,
  steps: [], tandem: false,
  finishedAt: null, text: null, result: null, question: null, note: null, firstNote: null, resolvedByHand: false, resume: null, costUsd: null, postOffer: null,
} as unknown as AgentCell

// the real caller: the whole view the page receives, built from the cached open list and the repository's default branch
const viewOf = (prs: RawOpenPr[]): DerivedView =>
  deriveView({ open: prs, defaultBranch: scenario.defaultBranch, closed: [] }, { config, clock, timeZone: scenario.timeZone, agent: () => idleCell })

const rowIn = (view: DerivedView, number: number): OpenRow | undefined =>
  [...view.mine.groups.flatMap((group) => group.rows), ...view.others.groups.flatMap((group) => group.rows)].find((row) => row.number === number)

const base102 = async (): Promise<RawOpenPr> => {
  const found = (await openPage1()).data.repository?.pullRequests.nodes.find((pr) => pr.number === 102)
  assert.ok(found)
  return found
}

const queuedOthers = (view: DerivedView, prs: RawOpenPr[]): number[] => {
  const rows = [...view.mine.groups.flatMap((group) => group.rows), ...view.others.groups.flatMap((group) => group.rows)]
  const queue = buildQueue({ rows, openPrs: prs, settings: { ...defaultAutoReview(), enabled: true, others: true }, reports: new Map(), runs: [], sweeps: [], lastSweepRows: null, viewer: scenario.viewer })
  return queue.items.flatMap((item) => item.kind === 'others' ? [item.number] : [])
}

const assertNoMismatches = (mismatches: string[]): void => {
  assert.equal(mismatches.length, 0, `${mismatches.length} mismatches, the first 25:\n${mismatches.slice(0, 25).join('\n')}`)
}

test('the decision table covers every base, history, draft state, merge status, chip, and owner, with nothing skipped', () => {
  assert.equal(cells.length, bases.length * histories.length * drafts.length * statuses.length * chips.length * owners.length)
  assert.equal(cells.length, 3200)
  assert.equal(new Set(cells.map(nameOf)).size, cells.length)
})

test('every reader of the merge state equals the decision table in every cell, through the view the page receives', async () => {
  const base = await base102()
  const mismatches: string[] = []
  for (const cell of cells) {
    const prs = prsOf(base, cell)
    const view = viewOf(prs)
    const row = rowIn(view, 102)
    const group = expectedGroup(cell)
    if (row === undefined || group === null) {
      if ((row === undefined) !== (group === null)) mismatches.push(`${nameOf(cell)}: row ${row === undefined ? 'missing' : 'present'}, wanted ${group === null ? 'hidden' : group}`)
      continue
    }
    const merge = expectedMerge(cell)
    const offer = expectedOffer(cell)
    const idle = cellModel(idleCell, 102, clock.now(), showsMerge(row))
    const mineFilter = noFilters().mine
    const othersFilter = noFilters().others
    const answer = {
      primaryBase: row.primaryBase,
      merge: row.merge,
      group: row.group,
      stage: row.section === 'mine' ? row.stage : null,
      mineReadyTile: view.tiles.mineReadyToMerge,
      yourMoveTile: view.tiles.yourMove,
      waitingOnAuthorTile: view.tiles.waitingOnAuthor,
      statusFilter: row.section === 'mine' ? matchesMine({ ...mineFilter, status: 'readyToMerge' })(row as MineRow) : matchesOthers({ ...othersFilter, status: 'readyToMerge' })(row as OtherRow),
      readyFilter: row.section === 'mine' ? matchesMine({ ...mineFilter, merge: 'ready' })(row as MineRow) : matchesOthers({ ...othersFilter, merge: 'ready' })(row as OtherRow),
      needsReviewFilter: row.section === 'others' ? matchesOthers({ ...othersFilter, merge: 'needsReview' })(row as OtherRow) : null,
      offered: showsMerge(row),
      drawer: actionOffers(row, true).some((each) => each.action === 'merge'),
      agentButton: idle.state === 'idle' && idle.button === 'Merge',
      guard: cell.owner === 'other' || cell.owner === 'asked' ? false : mergeRefusal(102, prs[0]!, scenario.defaultBranch, cell.owner === 'mine' ? 'viewer' : 'bot') === null,
      readyNotice: rowState(row).readyToMerge,
      newForReview: rowState(row).newForReview,
      queued: queuedOthers(view, prs).includes(102),
    }
    const wanted = {
      primaryBase: cell.base === 'primary',
      merge,
      group,
      stage: cell.owner === 'mine' ? expectedStage(cell) : null,
      mineReadyTile: cell.owner === 'mine' && group === 'readyToMerge' ? 1 : 0,
      yourMoveTile: group === 'yourMove' ? 1 : 0,
      waitingOnAuthorTile: group === 'waitingOnAuthor' ? 1 : 0,
      statusFilter: group === 'readyToMerge',
      readyFilter: merge.state === 'ready',
      needsReviewFilter: cell.owner === 'mine' ? null : merge.state === 'needsReview' || merge.state === 'needsApproval',
      offered: offer,
      drawer: offer,
      agentButton: offer,
      guard: offer,
      readyNotice: cell.owner === 'mine' && merge.state === 'ready',
      newForReview: group === 'yourMove',
      queued: group === 'yourMove',
    }
    if (JSON.stringify(answer) !== JSON.stringify(wanted)) mismatches.push(`${nameOf(cell)}: ${JSON.stringify(answer)}, wanted ${JSON.stringify(wanted)}`)
  }
  assertNoMismatches(mismatches)
})

test('a non-primary PR approved by its counted reviews reads Ready and groups as Ready to merge, with no Merge offer and a server guard that names the base', async () => {
  const base = await base102()
  for (const [kind, ref] of [['feature', baseRefs.feature], ['release', baseRefs.release], ['stacked', baseRefs.stacked]] as const) {
    const mine: Cell = { base: kind, history: 'emptyApproved', draft: false, status: 'CLEAN', chip: 'none', owner: 'mine' }
    const prs = prsOf(base, mine)
    const view = viewOf(prs)
    const row = rowIn(view, 102)
    assert.ok(row?.section === 'mine', kind)
    assert.equal(row.primaryBase, false, kind)
    assert.deepEqual(row.merge, { state: 'ready', label: 'Ready' }, kind)
    assert.equal(row.group, 'readyToMerge', kind)
    assert.equal(row.stage, 'approved', kind)
    assert.equal(view.tiles.mineReadyToMerge, 1, kind)
    assert.equal(showsMerge(row), false, kind)
    assert.ok(!actionOffers(row, true).some((each) => each.action === 'merge'), kind)
    const refusal = mergeRefusal(102, prs[0]!, scenario.defaultBranch)
    assert.ok(refusal !== null, kind)
    assert.match(refusal.message, new RegExp(`targets ${ref}, not the primary branch`), kind)

    // someone else's: Ready to merge, so not Your move and not queued for an auto-review
    const other: Cell = { ...mine, owner: 'other' }
    const otherPrs = prsOf(base, other)
    const otherView = viewOf(otherPrs)
    const otherRow = rowIn(otherView, 102)
    assert.ok(otherRow?.section === 'others', kind)
    assert.deepEqual(otherRow.merge, { state: 'ready', label: 'Ready' }, kind)
    assert.equal(otherRow.group, 'readyToMerge', kind)
    assert.equal(otherView.tiles.yourMove, 0, kind)
    assert.deepEqual(queuedOthers(otherView, otherPrs), [], kind)
  }
})

test('a non-primary CLEAN PR that is not approved takes the lower states and groups as awaiting review, in Mine and Others\'', async () => {
  const base = await base102()
  const cases = [
    ['reviewRequired', { state: 'needsApproval', label: 'Needs approval' }],
    ['emptyNone', { state: 'needsReview', label: 'Needs review' }],
    ['emptyApprovedThenChanges', { state: 'needsApproval', label: 'Needs approval' }],
  ] as const
  for (const kind of ['feature', 'release', 'stacked'] as const) {
    for (const [history, merge] of cases) {
      const name = `${kind}, ${history}`
      const mine: Cell = { base: kind, history, draft: false, status: 'CLEAN', chip: 'none', owner: 'mine' }
      const view = viewOf(prsOf(base, mine))
      const row = rowIn(view, 102)
      assert.ok(row?.section === 'mine', name)
      assert.deepEqual(row.merge, merge, name)
      assert.equal(row.group, 'awaitingReview', name)
      assert.equal(row.stage, 'awaitingReview', name)
      assert.equal(view.tiles.mineReadyToMerge, 0, name)
      assert.equal(rowState(row).readyToMerge, false, name)

      const other: Cell = { ...mine, owner: 'other' }
      const otherPrs = prsOf(base, other)
      const otherView = viewOf(otherPrs)
      const otherRow = rowIn(otherView, 102)
      assert.ok(otherRow?.section === 'others', name)
      assert.deepEqual(otherRow.merge, merge, name)
      // never reviewed by the viewer and not requested of them, it waits on its author and is not queued
      assert.equal(otherRow.group, 'waitingOnAuthor', name)
      assert.deepEqual(queuedOthers(otherView, otherPrs), [], name)
      // requested of the viewer, it is the viewer's move and is queued
      const asked: Cell = { ...mine, owner: 'asked' }
      const askedPrs = prsOf(base, asked)
      const askedView = viewOf(askedPrs)
      const askedRow = rowIn(askedView, 102)
      assert.ok(askedRow?.section === 'others', name)
      assert.deepEqual(askedRow.merge, merge, name)
      assert.equal(askedRow.group, 'yourMove', name)
      assert.deepEqual(queuedOthers(askedView, askedPrs), [102], name)

      // with an issue chip it reads Blocked, and still not Ready to merge
      const chipped = rowIn(viewOf(prsOf(base, { ...mine, chip: 'ciNotRun' })), 102)
      assert.deepEqual(chipped?.merge, { state: 'blocked', label: 'Blocked' }, name)
      assert.equal(chipped?.group, 'awaitingReview', name)
    }
  }
})

test('on the primary branch an empty decision is never approved, whatever the counted reviews, and GitHub\'s APPROVED still reads Ready and is offered Merge', async () => {
  const base = await base102()
  for (const owner of ['mine', 'other', 'asked'] as const) {
    for (const status of ['CLEAN', 'HAS_HOOKS', 'UNKNOWN'] as const) {
      const name = `${owner}, ${status}`
      const row = rowIn(viewOf(prsOf(base, { base: 'primary', history: 'emptyApproved', draft: false, status, chip: 'none', owner })), 102)
      assert.ok(row, name)
      assert.deepEqual(row.merge, { state: 'needsApproval', label: 'Needs approval' }, name)
      assert.equal(row.group, { mine: 'awaitingReview', other: 'waitingOnAuthor', asked: 'yourMove' }[owner], name)
      assert.equal(showsMerge(row), false, name)
    }
  }
  const approvedRow = rowIn(viewOf(prsOf(base, { base: 'primary', history: 'approved', draft: false, status: 'CLEAN', chip: 'none', owner: 'mine' })), 102)
  assert.ok(approvedRow?.section === 'mine')
  assert.deepEqual(approvedRow.merge, { state: 'ready', label: 'Ready' })
  assert.equal(approvedRow.group, 'readyToMerge')
  assert.equal(showsMerge(approvedRow), true)
})

test('a draft reads the draft state on every base and under every history, and keeps Mark ready with no Merge', async () => {
  const base = await base102()
  for (const kind of bases) {
    for (const history of histories) {
      const name = `${kind}, ${history}`
      const row = rowIn(viewOf(prsOf(base, { base: kind, history, draft: true, status: 'CLEAN', chip: 'none', owner: 'mine' })), 102)
      assert.ok(row?.section === 'mine', name)
      assert.deepEqual(row.merge, { state: 'draft', label: '—' }, name)
      assert.equal(row.group, 'drafts', name)
      const offers = actionOffers(row, true).map((each) => each.action)
      assert.ok(offers.includes('markReady'), name)
      assert.ok(!offers.includes('merge'), name)
      // someone else's draft is in Others' Drafts, with the draft state and no Merge
      const other = rowIn(viewOf(prsOf(base, { base: kind, history, draft: true, status: 'CLEAN', chip: 'none', owner: 'other' })), 102)
      assert.ok(other?.section === 'others', name)
      assert.deepEqual([other.group, other.merge.state, showsMerge(other)], ['drafts', 'draft', false], name)
    }
  }
})

test('approval by counted reviews reads each reviewer\'s latest approving or change-requesting review, and the author\'s own and a dismissed review do not count', async () => {
  const base = await base102()
  const oid = base.headRefOid
  const clean: Cell = { base: 'feature', history: 'emptyNone', draft: false, status: 'CLEAN', chip: 'none', owner: 'mine' }
  const stateOf = (nodes: RawReview[]): string => {
    const row = rowIn(viewOf([withReviews(prOf(base, clean), null, nodes)]), 102)
    assert.ok(row)
    return row.merge.state
  }
  const approval = review(firstReviewer, 'APPROVED', '2026-10-26T10:00:00Z', oid)
  // a comment after an approval does not withdraw it
  assert.equal(stateOf([approval, review(firstReviewer, 'COMMENTED', '2026-10-26T11:00:00Z', oid)]), 'ready')
  // the same reviewer's later change request replaces the approval; a later approval replaces a change request
  assert.equal(stateOf([approval, review(firstReviewer, 'CHANGES_REQUESTED', '2026-10-26T11:00:00Z', oid)]), 'needsApproval')
  assert.equal(stateOf([review(firstReviewer, 'CHANGES_REQUESTED', '2026-10-26T09:00:00Z', oid), approval]), 'ready')
  // a comment after a change request does not withdraw the change request either
  assert.equal(stateOf([approval, review(secondReviewer, 'CHANGES_REQUESTED', '2026-10-26T11:00:00Z', oid), review(secondReviewer, 'COMMENTED', '2026-10-26T12:00:00Z', oid)]), 'needsApproval')
  // a comment alone is not an approval
  assert.equal(stateOf([review(firstReviewer, 'COMMENTED', '2026-10-26T10:00:00Z', oid)]), 'needsApproval')
  // the author's own approval and a dismissed one are not counted reviews
  assert.equal(stateOf([review(scenario.viewer, 'APPROVED', '2026-10-26T10:00:00Z', oid)]), 'needsReview')
  assert.equal(stateOf([review(firstReviewer, 'DISMISSED', '2026-10-26T10:00:00Z', oid)]), 'needsReview')
  // two counted approvals and no change request
  assert.equal(stateOf([approval, review(secondReviewer, 'APPROVED', '2026-10-26T11:00:00Z', oid)]), 'ready')
})

test('the Closed drawer\'s last readings read the merge state as the open row did, base included', async () => {
  const base = await base102()
  for (const kind of bases) {
    for (const history of histories) {
      const name = `${kind}, ${history}`
      const cell: Cell = { base: kind, history, draft: false, status: 'CLEAN', chip: 'none', owner: 'mine' }
      const prs = prsOf(base, cell)
      const row = rowIn(viewOf(prs), 102)
      assert.ok(row, name)
      assert.deepEqual(row.merge, expectedMerge(cell), name)
      assert.deepEqual(deriveLastReadings(prs[0]!, scenario.now, config, scenario.defaultBranch).merge, row.merge, name)
    }
  }
})
