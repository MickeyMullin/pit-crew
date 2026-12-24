// src/derive.ts
import type { Clock, Config, Person, TicketSystem } from './config.ts'
import type {
  GhErrorKind, RawCheckContext, RawClosedPr, RawIssueRef, RawOpenPr, RawReview, RawReviewer, RawTimelineItem,
} from './github.ts'
import type { AgentCell } from './launcher.ts'
import type { StoredReview } from './reportstore.ts'
import { p3OfferOf } from './p3.ts'
import type { P3Offer } from './p3.ts'
import { mergeOfferedTo, offerableMergeState } from '../public/mergeoffer.ts'
import type { MergeAuthor } from '../public/mergeoffer.ts'
import { closedRanges, iso } from './time.ts'
import type { Range } from './time.ts'

// row shapes, exactly as the API in section 3 of DESIGN.md serves them

export type PersonView = {
  login: string
  alias: string
  initials: string
  // config data, null for people not listed in config.people
  color: string | null
  avatarUrl: string | null
}

export type ReviewerState = 'approved' | 'changes' | 'commented' | 'requested'
export type Reviewer = PersonView & { state: ReviewerState, team?: true }

export type Ticket = { system: string, label: string, url?: string }

export type Stack = { position: number, size: number }
// a PR whose base is another open PR's branch: number is the PR it is based on. For a PR GitHub does not mark as a stack, position and size are what the stack position and size would be if the chain of base branches were a stack; for one it marks, they are GitHub's own stack numbers. It is an indication only: no Review stack, no grouping, and no stack report
export type BasedOn = { number: number, position: number, size: number }

export type IssueKind = 'changesRequested' | 'conflicts' | 'behind' | 'ciFailing' | 'ciRunning' | 'ciCanceled' | 'ciNotRun' | 'blockedByGithub'
// anchor is the Changes requested chip's link: the review that requested changes, when its id is known
export type Issue = { kind: IssueKind, label: string, count?: number, url?: string, tip?: string, anchor?: ActivityAnchor }

export type MergeStateKind = 'ready' | 'needsReview' | 'needsApproval' | 'checking' | 'blocked' | 'draft'
export type MergeState = { state: MergeStateKind, label: string }

// the GitHub event Last activity links to: a comment or review by its database id, a commit by its SHA; null when the fetched data has no id for it
export type ActivityAnchor = { kind: 'comment' | 'review' | 'commit', id: string }
export type LastActivity = { at: string, actor: string | null, text: string, anchor: ActivityAnchor | null }

export type FreshnessState = 'current' | 'pending' | 'stale'
export type Freshness = { state: FreshnessState, fetchedAt: string }

// this row's own one-PR refresh: on its way, or failed with GitHub's reason; null otherwise
export type RowRefresh =
  | { state: 'running', startedAt: string }
  | { state: 'failed', at: string, error: string, errorKind: GhErrorKind | 'internal' }

export type PrBase = {
  number: number
  url: string
  title: string
  author: PersonView
  headRef: string
  baseRef: string
  // whether baseRef is the repository's primary branch, the only base a merge is offered for
  primaryBase: boolean
  headOid: string
  // the full head SHA, which a merge confirmation is bound to (headOid is the short form shown)
  headSha: string
  createdAt: string
  additions: number
  deletions: number
  changedFiles: number
  tickets: Ticket[]
  stack: Stack | null
  basedOn: BasedOn | null
  reviewers: Reviewer[]
  issues: Issue[]
  merge: MergeState
  lastActivity: LastActivity
  freshness: Freshness
  refresh: RowRefresh | null
  // phase 2: the Agent cell (section 8 of DESIGN.md); null when the derivation has no runs to read
  agent: AgentCell | null
}

export type Flag =
  // sinceSha is the first commit after the viewer's review, when the last-30 window holds both
  | { kind: 'reReview', label: string, count?: number, sinceSha?: string }
  | { kind: 'requestedOfYou', label: string }

export type OtherGroup = 'yourMove' | 'readyToMerge' | 'waitingOnAuthor' | 'bots' | 'drafts'
export type OtherRow = PrBase & { section: 'others', group: OtherGroup, flags: Flag[] }

export type MineGroup = 'changesRequested' | 'readyToMerge' | 'awaitingReview' | 'drafts'
// reReviewRequested and updatedNotRequested: changes were requested and the viewer has answered
export type MineStage = 'changesRequested' | 'reReviewRequested' | 'updatedNotRequested' | 'awaitingReview' | 'approved' | 'draft'

export type SelfReview = {
  state: 'current' | 'stale' | 'none'
  reviewedOid: string | null
  headOid: string
  tandem: boolean
  id: number | null
  file: string | null
  at: string | null
}

// the latest changes-requested review, for the Mine call-out banner and its tile
// anchor is that review's { kind: 'review', id }, or null when the fetched data has no id for it (a row cached before version 12)
export type ChangesRequestedBy = { login: string, alias: string, at: string, anchor: ActivityAnchor | null }

export type MineRow = PrBase & {
  section: 'mine'
  group: MineGroup
  stage: MineStage
  selfReview: SelfReview
  changesRequested: ChangesRequestedBy | null
  // the P3 findings an approval of this PR named, which the drawer's prompt dialog and Resolve P3s act on (section 8 of DESIGN.md, Resolve P3s); null when it makes no such offer
  p3: P3Offer | null
}

export type OpenRow = MineRow | OtherRow

export type Group<K extends string, R> = { key: K, label: string, sub: string, collapsible: boolean, rows: R[] }
export type MineSection = { groups: Group<MineGroup, MineRow>[] }
export type OthersSection = { groups: Group<OtherGroup, OtherRow>[] }

export type ClosedBy =
  | { alias: string, login: string, text: string }
  | { label: string, text: string }

export type ClosedRow = {
  number: number
  url: string
  title: string
  author: PersonView
  outcome: 'merged' | 'closed'
  closedBy: ClosedBy
  closedAt: string
  // the head branch, which the page search reads
  headRef: string
  tickets: Ticket[]
}

export type ClosedRange = Range & { rows: ClosedRow[] }
// limited is true when the closed search behind both ranges reached GitHub's 1000-result cap, so either may be missing PRs
export type ClosedView = { today: ClosedRange, yesterday: ClosedRange, limited: boolean }

// GET /api/closed: the Closed section's own dates. limited is true when GitHub counted more PRs in the range (total) than its search returns, which stops at 1000; source says where the rows came from: the cached closed search, a GitHub search just made, or neither, for a range that starts after it ends
export type ClosedAnswer = { repo: string, range: ClosedRange, total: number, limited: boolean, source: 'cache' | 'github' | 'none', fetchedAt: string }

export type Tiles = {
  yourMove: number
  mineChangesRequested: number
  mineChangesRequestedDetail: { number: number, by: string, at: string } | null
  mineReadyToMerge: number
  waitingOnAuthor: number
  closedToday: number
  closedPrevious: { count: number, merged: number, closed: number, label: string }
}

export type Counts = { mine: { open: number, drafts: number }, others: { open: number, drafts: number } }

// everything a derivation reads besides the PRs themselves
export type DeriveContext = {
  config: Config
  clock: Clock
  // the machine's IANA zone; used when config.todayStartsAt is local
  timeZone: string
  // self-review reports for the viewer's PRs, from ReportStore.reviews
  reports?: ReadonlyMap<number, StoredReview>
  // per-row freshness from the cache; defaults to current as of now
  freshness?: (number: number) => Freshness
  // one-PR refreshes running or failed, from the poller; defaults to none
  refresh?: (number: number) => RowRefresh | null
  // the Agent cell, from the poller's runs; defaults to null
  agent?: (pr: RawOpenPr, stack: Stack | null) => AgentCell | null
}

const same = (a: string | null | undefined, b: string | null | undefined): boolean =>
  a != null && b != null && a.toLowerCase() === b.toLowerCase()

const shortSha = (oid: string): string => oid.slice(0, 7)

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`

// people

const youAlias = 'You'

const initialsOf = (login: string): string => {
  const parts = login.split(/[-_.\s]+/).filter((part) => part !== '')
  const letters = parts.length > 1 ? parts.slice(0, 2).map((part) => part[0]).join('') : login.slice(0, 2)
  return letters.toUpperCase()
}

const githubAvatar = (login: string): string => `https://github.com/${encodeURIComponent(login)}.png`

// the server's loopback route for a person whose avatar is an image under ~
export const localAvatarUrl = (login: string): string => `/api/avatar/${encodeURIComponent(login)}`

// initials-only people get no image; a local image is served by the server, never by path
const avatarFor = (person: Person | undefined, login: string, avatarUrl: string | null): string | null => {
  if (person === undefined || person.avatar === 'github') return avatarUrl ?? githubAvatar(login)
  if (person.avatar === 'initials') return null
  return localAvatarUrl(person.login)
}

export const personView = (login: string, avatarUrl: string | null, config: Config): PersonView => {
  const person = config.people.find((entry) => same(entry.login, login))
  return {
    login,
    alias: same(login, config.viewer) ? youAlias : person?.alias ?? login,
    initials: person?.initials ?? initialsOf(login),
    color: person?.color ?? null,
    avatarUrl: avatarFor(person, login, avatarUrl),
  }
}

export const viewerView = (config: Config): PersonView => personView(config.viewer, null, config)

const ghost = 'ghost'

const aliasOf = (login: string | null, config: Config): string => login === null ? 'Someone' : personView(login, null, config).alias

// bots and ownership

export const isBotLogin = (login: string | null | undefined, config: Config): boolean =>
  login != null && config.bots.some((bot) => bot !== '' && login.toLowerCase().includes(bot.toLowerCase()))

export const isMine = (pr: { author: { login: string } | null }, config: Config): boolean => same(pr.author?.login, config.viewer)

// the P3 offer of the viewer's own PR (section 8 of DESIGN.md, Resolve P3s): never on someone else's PR or a bot's, which the session would branch from and push for
export const p3OfferFor = (pr: RawOpenPr, config: Config, defaultBranch: string | null): P3Offer | null =>
  isMine(pr, config) && pr.author?.__typename !== 'Bot' && !isBotLogin(pr.author?.login, config) ? p3OfferOf(config.repo, pr, defaultBranch, (login) => isBotLogin(login, config)) : null

// reviewer pips

const reviewStates: Partial<Record<RawReview['state'], ReviewerState>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes',
  COMMENTED: 'commented',
}

const reviewerLogin = (reviewer: RawReviewer): string => reviewer.__typename === 'Team' ? reviewer.name : reviewer.login

const reviewTime = (review: RawReview): number => {
  const time = Date.parse(review.submittedAt ?? '')
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time
}

// one review per reviewer, the newest across latestReviews and latestOpinionatedReviews. GitHub drops a
// reviewer from latestReviews once a review is re-requested of them, but latestOpinionatedReviews keeps
// their approval or change request, so reading latestReviews alone loses what the reviewer decided. On a
// tie the review from latestReviews wins, so it stays the one GitHub reports for the reviewer. A review
// with no author cannot be matched to a reviewer; it counts once, when both lists hold the same one.
// A comment-only review is neither: unless keepDecision is false, it never displaces the same reviewer's approval or change request, which a comment does not withdraw.
const newestReviews = (pr: RawOpenPr, keepDecision: boolean): RawReview[] => {
  const decided = (review: RawReview): boolean => review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED'
  const newest = new Map<string, RawReview>()
  for (const review of [...pr.latestReviews.nodes, ...pr.latestOpinionatedReviews.nodes]) {
    const key = review.author === null
      ? `ghost:${review.state}:${review.submittedAt}:${review.commit?.oid ?? ''}`
      : review.author.login.toLowerCase()
    const seen = newest.get(key)
    if (seen === undefined) newest.set(key, review)
    else if (keepDecision && review.state === 'COMMENTED' && decided(seen)) continue
    else if (keepDecision && seen.state === 'COMMENTED' && decided(review)) newest.set(key, review)
    else if (reviewTime(review) > reviewTime(seen)) newest.set(key, review)
  }
  return [...newest.values()]
}

export const latestReviewsOf = (pr: RawOpenPr): RawReview[] => newestReviews(pr, true)

// reviews by anyone but the author, with a state that counts (not dismissed or pending)
const countedReviews = (pr: RawOpenPr): RawReview[] =>
  latestReviewsOf(pr).filter((review) =>
    review.author !== null && !same(review.author.login, pr.author?.login) && reviewStates[review.state] !== undefined)

// whether a change request stands on the PR: GitHub's review decision says so, or someone other than the author has a latest approving or change-requesting review that is CHANGES_REQUESTED. It is the only evidence of requests to act on that the cached PR holds; its unresolved threads are not fetched
export const hasStandingChangeRequest = (pr: RawOpenPr): boolean =>
  pr.reviewDecision === 'CHANGES_REQUESTED' || countedReviews(pr).some((review) => review.state === 'CHANGES_REQUESTED')

// latest review per reviewer, then pending requests; a re-requested reviewer shows as requested
export const reviewerPips = (pr: RawOpenPr, config: Config): Reviewer[] => {
  const pips: Reviewer[] = []
  for (const review of countedReviews(pr)) {
    const login = review.author?.login ?? ghost
    const state = reviewStates[review.state] ?? 'commented'
    if (!pips.some((pip) => same(pip.login, login))) pips.push({ ...personView(login, null, config), state })
  }
  for (const request of pr.reviewRequests.nodes) {
    const reviewer = request.requestedReviewer
    if (reviewer === null) continue
    const login = reviewerLogin(reviewer)
    const existing = pips.find((pip) => same(pip.login, login))
    if (existing !== undefined) {
      existing.state = 'requested'
      continue
    }
    if (reviewer.__typename === 'Team') {
      pips.push({ login, alias: login, initials: initialsOf(login), color: null, avatarUrl: null, state: 'requested', team: true })
    } else {
      pips.push({ ...personView(login, null, config), state: 'requested' })
    }
  }
  return pips
}

// flags (Others' only)

const latestReviewOf = (pr: RawOpenPr, login: string): RawReview | undefined =>
  newestReviews(pr, false).find((review) => same(review.author?.login, login) && review.state !== 'PENDING')

export const viewerReview = (pr: RawOpenPr, config: Config): RawReview | undefined => latestReviewOf(pr, config.viewer)

// a user, not a team, with a pending review request
const isRequestedOf = (pr: RawOpenPr, login: string | undefined): boolean =>
  pr.reviewRequests.nodes.some(({ requestedReviewer: reviewer }) =>
    reviewer !== null && reviewer.__typename !== 'Team' && same(reviewer.login, login))

export const isRequestedOfViewer = (pr: RawOpenPr, config: Config): boolean => isRequestedOf(pr, config.viewer)

// whether the viewer is asked to look at an Others' PR: a pending request naming the viewer's login, or commits landed since the viewer's latest review. Otherwise it is the author's turn: never reviewed by the viewer and not requested of them (a team request, or a request since removed, included), or reviewed at the head with no push since and not requested again. otherGroup puts a PR no higher-precedence group takes in Your move or Waiting on author by it, and auto-review reads it again before a queued review of someone else's PR starts (recheckQueued)
export const isViewersTurn = (pr: RawOpenPr, viewer: string): boolean => {
  if (isRequestedOf(pr, viewer)) return true
  const review = latestReviewOf(pr, viewer)
  return review !== undefined && review.commit?.oid !== pr.headRefOid
}

// while the viewer's review is requested, the earliest time the request can have been made, as far as the fetched data says: the newest ReviewRequestedEvent naming the viewer in the timeline's last items, and no earlier than the viewer's own latest review, since submitting a review clears a request. Null when the viewer is not requested, or when neither says when (the event fell out of the window and the viewer never reviewed)
export const viewerRequestedAt = (pr: RawOpenPr, viewer: string): string | null => {
  if (!isRequestedOf(pr, viewer)) return null
  const events = pr.timelineItems.nodes.flatMap((item) =>
    item.__typename === 'ReviewRequestedEvent' && item.requestedReviewer !== null && item.requestedReviewer.__typename !== 'Team' && same(item.requestedReviewer.login, viewer) ? [item.createdAt] : [])
  const review = latestReviewOf(pr, viewer)?.submittedAt
  const times = [...events, ...review == null ? [] : [review]]
  return times.length === 0 ? null : times.reduce((a, b) => Date.parse(b) > Date.parse(a) ? b : a)
}

// commits after oid in the last-30 window; null when oid is outside it (force push or rebase)
const commitsSince = (pr: RawOpenPr, oid: string | null | undefined): { count: number, first: string | undefined } | null => {
  if (oid == null) return null
  const nodes = pr.recentCommits.nodes
  const index = nodes.findIndex((node) => node.commit.oid === oid)
  return index === -1 ? null : { count: nodes.length - 1 - index, first: nodes[index + 1]?.commit.oid }
}

// the description's latest edit: GitHub's lastEditedAt is its time (the edit record's own time when that is missing), and the editor is null for a deleted account. Null when the row has no edit record, which is every row cached before version 21
const descriptionEdit = (pr: RawOpenPr): { at: string, editor: string | null } | null => {
  const node = pr.userContentEdits?.nodes[0]
  return node === undefined ? null : { at: pr.lastEditedAt ?? node.createdAt, editor: node.editor?.login ?? null }
}

// true when the PR's author edited the description after the given time: an edit by anyone else, or by an account GitHub no longer knows, is not an update, and neither is an edit at or before the time
const authorEditedAfter = (pr: RawOpenPr, since: string | null | undefined): boolean => {
  const edit = descriptionEdit(pr)
  return edit !== null && edit.editor !== null && since != null && same(edit.editor, pr.author?.login) && Date.parse(edit.at) > Date.parse(since)
}

export const deriveFlags = (pr: RawOpenPr, config: Config): Flag[] => {
  const flags: Flag[] = []
  const review = viewerReview(pr, config)
  const pushed = review !== undefined && review.commit?.oid !== pr.headRefOid
  const edited = review !== undefined && authorEditedAfter(pr, review.submittedAt)
  if (review !== undefined && (pushed || edited)) {
    const since = pushed ? commitsSince(pr, review.commit?.oid) : null
    const also = edited ? ' and the description edited' : ''
    if (!pushed) flags.push({ kind: 'reReview', label: 'Re-review · description edited since yours' })
    else if (since === null || since.count === 0) flags.push({ kind: 'reReview', label: `Re-review · new commits${also}` })
    else flags.push({ kind: 'reReview', label: `Re-review · ${plural(since.count, 'push', 'pushes')} since yours${also}`, count: since.count, ...since.first === undefined ? {} : { sinceSha: since.first } })
  }
  if (isRequestedOfViewer(pr, config)) flags.push({ kind: 'requestedOfYou', label: 'Requested of you' })
  return flags
}

// issue chips

const failingConclusions = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE'])
const failingStates = new Set(['FAILURE', 'ERROR'])
const runningStatuses = new Set(['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'REQUESTED'])
const runningStates = new Set(['PENDING', 'EXPECTED'])

const isFailing = (context: RawCheckContext): boolean => context.__typename === 'CheckRun'
  ? context.conclusion !== null && failingConclusions.has(context.conclusion)
  : failingStates.has(context.state)

const isRunning = (context: RawCheckContext): boolean => context.__typename === 'CheckRun'
  ? context.status !== 'COMPLETED' && runningStatuses.has(context.status)
  : runningStates.has(context.state)

const isCanceled = (context: RawCheckContext): boolean => context.__typename === 'CheckRun' && context.conclusion === 'CANCELLED'

// the run identity of a check run GitHub Actions created; null for a commit status, a check run from anything else, and a check run cached before the query asked for the run's id
type RunIdentity = { workflow: string, run: number, createdAt: string, attempt: number }

const runIdentityOf = (context: RawCheckContext): RunIdentity | null => {
  if (context.__typename !== 'CheckRun') return null
  const run = context.checkSuite?.workflowRun
  if (run === null || run === undefined || typeof run.databaseId !== 'number') return null
  const workflow = typeof run.workflow.databaseId === 'number' ? `id:${run.workflow.databaseId}` : `name:${run.workflow.name}`
  return { workflow, run: run.databaseId, createdAt: run.createdAt ?? '', attempt: run.runAttempt ?? 1 }
}

// positive when a is a newer run than b: the higher run id, then the later creation time, then the later attempt
const compareRuns = (a: RunIdentity, b: RunIdentity): number => {
  if (a.run !== b.run) return a.run - b.run
  const created = (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0)
  if (created !== 0) return created
  return a.attempt - b.attempt
}

// the head commit's checks as Pit View reads them: GitHub's rollup keeps the check runs of a superseded run of a workflow beside those of the run that replaced it (a push or a concurrency group cancels the old run on the same head), so of the runs of one workflow only the newest one's check runs count. Newest is by run identity, never by order in the list. A commit status, a check run that GitHub Actions did not create, and a check run without a run id (cached before the query asked for it) are kept as they are, the last counting as the newest of its workflow. Every CI reading (the CI chips and the failing chip's link, ciStateOf, and through the chips Ready to merge and Waiting on author) goes through this list
export const currentContexts = (contexts: readonly RawCheckContext[]): RawCheckContext[] => {
  const newest = new Map<string, RunIdentity>()
  for (const context of contexts) {
    const identity = runIdentityOf(context)
    if (identity === null) continue
    const seen = newest.get(identity.workflow)
    if (seen === undefined || compareRuns(identity, seen) > 0) newest.set(identity.workflow, identity)
  }
  return contexts.filter((context) => {
    const identity = runIdentityOf(context)
    if (identity === null) return true
    const kept = newest.get(identity.workflow)
    return kept !== undefined && compareRuns(identity, kept) === 0
  })
}

const contextsOf = (pr: RawOpenPr): RawCheckContext[] => currentContexts(pr.headCommit.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [])

// the PR's CI as the cache holds it, read from the current runs only, for the post button's confirmation: failed when any check failed or, with none failing or running, any was canceled, since the head has not passed; pending while any still runs; none when no check has run; and green otherwise
export type CiReading = 'green' | 'pending' | 'failed' | 'none'

// whether any check of the PR's head is still running, whatever the others concluded: CI has not finished while one is
export const ciRunning = (pr: RawOpenPr): boolean => contextsOf(pr).some(isRunning)

export const ciStateOf = (pr: RawOpenPr): CiReading => {
  const contexts = contextsOf(pr)
  if (contexts.length === 0) return 'none'
  if (contexts.some(isFailing)) return 'failed'
  if (contexts.some(isRunning)) return 'pending'
  return contexts.some(isCanceled) ? 'failed' : 'green'
}

// whether GitHub's merge status adds chips of its own: an approved PR with a review that counts, whose status is what reads it Blocked, and an UNSTABLE one, which reads Blocked whatever its reviews. Any other PR reads Needs approval or Needs review with no chip (deriveMerge), and a chip would turn that into Blocked
const readsStatusChips = (pr: RawOpenPr): boolean =>
  !pr.isDraft && (pr.mergeStateStatus === 'UNSTABLE' || (pr.reviewDecision === 'APPROVED' && countedReviews(pr).length > 0))

// the chip for a Blocked PR no other chip explains: BLOCKED (a required check or review GitHub is waiting for, which the cache does not name), UNSTABLE, and any status this version does not know
const blockedByStatus = (status: string): Issue => {
  if (status === 'BLOCKED') return { kind: 'blockedByGithub', label: 'Blocked by branch protection', tip: 'GitHub reports the PR as blocked: a required check or review, or another branch protection rule, is not met. The PR page names which' }
  if (status === 'UNSTABLE') return { kind: 'blockedByGithub', label: 'Non-required checks not passing', tip: 'Only checks that are not required are failing or still pending, and GitHub does not call the PR clean while they are' }
  return { kind: 'blockedByGithub', label: 'Blocked by GitHub', tip: `GitHub reports the merge status ${status}, which blocks the merge` }
}

// how many current checks are failing on the PR's head: the count its CI failing chip shows, and what Fix CI is offered on (section 8 of DESIGN.md, Fix CI). The rollup is the head commit's own, so a failure on an older commit never counts
export const failingChecksOf = (pr: RawOpenPr): number => contextsOf(pr).filter(isFailing).length

export const deriveIssues = (pr: RawOpenPr): Issue[] => {
  const issues: Issue[] = []
  const statusChips = readsStatusChips(pr)
  if (pr.reviewDecision === 'CHANGES_REQUESTED') {
    const anchor = databaseAnchor('review', latestChangesRequest(pr)?.databaseId)
    issues.push(anchor === null ? { kind: 'changesRequested', label: 'Changes requested' } : { kind: 'changesRequested', label: 'Changes requested', anchor })
  }
  // DIRTY is GitHub's status for a PR that cannot merge for want of a conflict resolution, even before mergeable says CONFLICTING
  if (pr.mergeable === 'CONFLICTING' || (statusChips && pr.mergeStateStatus === 'DIRTY')) issues.push({ kind: 'conflicts', label: 'Conflicts' })
  if (statusChips && pr.mergeStateStatus === 'BEHIND') issues.push({ kind: 'behind', label: `Behind ${pr.baseRefName}`, tip: `The branch is behind ${pr.baseRefName}: Update branch, or a rebase, brings it up to date` })
  const contexts = contextsOf(pr)
  const failing = contexts.filter(isFailing)
  const first = failing[0]
  if (first !== undefined) {
    const issue: Issue = { kind: 'ciFailing', label: `CI failing · ${failing.length}`, count: failing.length }
    const url = first.__typename === 'CheckRun' ? first.detailsUrl : first.targetUrl
    if (url !== null) issue.url = url
    issue.tip = `Open the failing job: ${first.__typename === 'CheckRun' ? first.name : first.context}`
    issues.push(issue)
  }
  const running = contexts.filter(isRunning).length
  if (running > 0) issues.push({ kind: 'ciRunning', label: `CI running · ${running}`, count: running })
  const canceled = contexts.filter(isCanceled).length
  if (canceled > 0 && failing.length === 0) issues.push({ kind: 'ciCanceled', label: `CI canceled · ${canceled}`, count: canceled })
  if (contexts.length === 0) issues.push({ kind: 'ciNotRun', label: 'CI not run' })
  // a Blocked row always says what it needs: unless a chip that genuinely explains a block is there (changes requested, conflicts, behind, failing or running CI), the status itself does. CI not run and CI canceled explain nothing about a required check or review, so the status chip follows them
  const clears = pr.mergeStateStatus === 'CLEAN' || pr.mergeStateStatus === 'HAS_HOOKS' || pr.mergeStateStatus === 'UNKNOWN'
  const explained = issues.some((issue) => issue.kind === 'changesRequested' || issue.kind === 'conflicts' || issue.kind === 'behind' || issue.kind === 'ciFailing' || issue.kind === 'ciRunning')
  if (statusChips && !explained && !clears) issues.push(blockedByStatus(pr.mergeStateStatus))
  return issues
}

// merge state

// whether the PR is approved as its merge state reads it. On the primary branch that is GitHub's decision alone, APPROVED. On any other base (a feature or release branch, or a stacked PR's parent), where GitHub usually reports no decision because no rule there requires a review, an empty decision is approved too when a counted reviewer approved and no counted reviewer's latest approving or change-requesting review requests changes. REVIEW_REQUIRED and CHANGES_REQUESTED are never approved
export const isApprovedForMerge = (pr: RawOpenPr, primaryBase: boolean): boolean => {
  if (pr.reviewDecision === 'APPROVED') return true
  if (primaryBase || pr.reviewDecision !== null) return false
  const reviews = countedReviews(pr)
  return reviews.some((review) => review.state === 'APPROVED') && !reviews.some((review) => review.state === 'CHANGES_REQUESTED')
}

export const deriveMerge = (pr: RawOpenPr, issues: readonly Issue[], primaryBase: boolean): MergeState => {
  if (pr.isDraft) return { state: 'draft', label: '—' }
  // the rule in public/mergeoffer.ts comes first: an approved PR with no chip that withholds Merge reads Ready on CLEAN or HAS_HOOKS, and Checking on UNKNOWN, since GitHub computes mergeability lazily, often only once asked, and the next cycle reads it
  const offerable = offerableMergeState(pr, isApprovedForMerge(pr, primaryBase), issues)
  if (offerable === 'ready') return { state: 'ready', label: 'Ready' }
  if (offerable === 'checking') return { state: 'checking', label: 'Checking' }
  // UNSTABLE reads Blocked whatever the reviews, so it never reaches the no-chip labels below
  if (pr.mergeStateStatus === 'UNSTABLE') return { state: 'blocked', label: 'Blocked' }
  const reviewed = countedReviews(pr).length > 0
  if (issues.length === 0 && (pr.reviewDecision === null || pr.reviewDecision === 'REVIEW_REQUIRED') && reviewed) {
    return { state: 'needsApproval', label: 'Needs approval' }
  }
  if (issues.length === 0 && !reviewed) return { state: 'needsReview', label: 'Needs review' }
  return { state: 'blocked', label: 'Blocked' }
}

// changes requested

const latestChangesRequest = (pr: RawOpenPr): RawReview | undefined =>
  latestReviewsOf(pr)
    .filter((review) => review.state === 'CHANGES_REQUESTED')
    .sort((a, b) => Date.parse(b.submittedAt ?? '') - Date.parse(a.submittedAt ?? ''))[0]

// true when the head has moved past the latest changes-requested review
const pushedSinceChangesRequest = (pr: RawOpenPr): boolean => {
  const review = latestChangesRequest(pr)
  if (review === undefined) return false
  if (review.commit !== null) return review.commit.oid !== pr.headRefOid
  const head = pr.headCommit.nodes[0]?.commit.committedDate
  return head !== undefined && review.submittedAt !== null && Date.parse(head) > Date.parse(review.submittedAt)
}

// true when the PR was updated since the latest changes-requested review: the head moved past it, or the author edited the description after it
const updatedSinceChangesRequest = (pr: RawOpenPr): boolean =>
  pushedSinceChangesRequest(pr) || authorEditedAfter(pr, latestChangesRequest(pr)?.submittedAt)

// how the viewer answered a changes request on their own PR: re-requested every reviewer whose
// latest review requests changes, or updated the PR past the latest one (pushed, or edited the description); null while it is still theirs to do
export const changesResponse = (pr: RawOpenPr): 'reReviewRequested' | 'updatedNotRequested' | null => {
  const requesting = countedReviews(pr).filter((review) => review.state === 'CHANGES_REQUESTED')
  if (requesting.length > 0 && requesting.every((review) => isRequestedOf(pr, review.author?.login))) return 'reReviewRequested'
  return updatedSinceChangesRequest(pr) ? 'updatedNotRequested' : null
}

const changesRequestedBy = (pr: RawOpenPr, config: Config): ChangesRequestedBy | null => {
  const review = latestChangesRequest(pr)
  if (pr.reviewDecision !== 'CHANGES_REQUESTED' || review === undefined || review.submittedAt === null) return null
  const login = review.author?.login ?? ghost
  return { login, alias: aliasOf(login, config), at: review.submittedAt, anchor: databaseAnchor('review', review.databaseId) }
}

// ready to merge: merge state ready, or checking, which deriveMerge gives only an approved PR (isApprovedForMerge, so on a base other than the primary branch approval may come from its counted reviews) with no chip that withholds Merge while GitHub is still checking mergeability (after a restart or a base branch move), so it is not dropped for a cycle; its merge state stays checking, so the row still says the merge is unconfirmed
const groupsAsReady = (merge: MergeState): boolean =>
  merge.state === 'ready' || merge.state === 'checking'

// the server's side of the Merge offer: the page's rule (mergeOfferedTo in public/mergeoffer.ts) applied to the row this PR derives to, as the viewer's own (a Mine row and its group) or as a bot's (an Others' row in the bots group), so the two cannot disagree. A PR that is not approved, and an unstable, behind, blocked, dirty, or draft one, never reads Ready or Checking, so it is never offered; a bot's PR that reads Checking is not offered either; a stack or release target is not the primary branch
export const offersMerge = (pr: RawOpenPr, merge: MergeState, issues: readonly Issue[], primaryBase: boolean, author: MergeAuthor = 'viewer'): boolean =>
  mergeOfferedTo(author, { merge, group: author === 'viewer' ? mineGroupAndStage(pr, merge).group : author === 'bot' ? 'bots' : '', issues, primaryBase })

// Others' groups, in precedence order. A bot's draft stays in Bots; any other draft is in Drafts whatever was requested of the viewer or reviewed by them, so it is never Your move and never qualifies for auto-review
export const otherGroup = (pr: RawOpenPr, issues: readonly Issue[], merge: MergeState, config: Config): OtherGroup => {
  if (isBotLogin(pr.author?.login, config)) return 'bots'
  if (pr.isDraft) return 'drafts'
  if (groupsAsReady(merge)) return 'readyToMerge'
  const has = (kind: IssueKind): boolean => issues.some((issue) => issue.kind === kind)
  // Conflicts here is the chip's own old test, mergeable CONFLICTING: the Conflicts chip a DIRTY status raises, like Behind and Blocked by GitHub, moves no Others row
  // CI is not a prerequisite for a review: CI failing and CI not run show as chips and in Merge state, and move no Others row
  if (pr.mergeable === 'CONFLICTING') return 'waitingOnAuthor'
  const requestingChanges = countedReviews(pr).filter((review) => review.state === 'CHANGES_REQUESTED')
  const viewerOnlyChangesReRequested = isRequestedOfViewer(pr, config) && requestingChanges.length > 0 && requestingChanges.every((review) => same(review.author?.login, config.viewer))
  if (has('changesRequested') && !updatedSinceChangesRequest(pr) && !viewerOnlyChangesReRequested) return 'waitingOnAuthor'
  // the viewer's move only when asked (a pending request naming the viewer's login) or when commits landed since the viewer's latest review; everything else is the author's turn. A description edit alone keeps a PR reviewed at its head here (its Re-review flag is only a label); the author requesting the viewer is what moves it
  return isViewersTurn(pr, config.viewer) ? 'yourMove' : 'waitingOnAuthor'
}

export const mineGroupAndStage = (pr: RawOpenPr, merge: MergeState): { group: MineGroup, stage: MineStage } => {
  if (pr.isDraft) return { group: 'drafts', stage: 'draft' }
  if (pr.reviewDecision === 'CHANGES_REQUESTED') {
    // once answered, the PR waits on its reviewers like any other
    const response = changesResponse(pr)
    return response === null ? { group: 'changesRequested', stage: 'changesRequested' } : { group: 'awaitingReview', stage: response }
  }
  if (groupsAsReady(merge)) return { group: 'readyToMerge', stage: 'approved' }
  return { group: 'awaitingReview', stage: pr.reviewDecision === 'APPROVED' ? 'approved' : 'awaitingReview' }
}

// self-review

// whether a stored report's reviewed commit is at the head
export const reviewedAtHead = (reviewedOid: string | null, headRefOid: string): boolean =>
  reviewedOid !== null && reviewedOid !== '' && headRefOid.toLowerCase().startsWith(reviewedOid.toLowerCase())

// current when the PR's latest stored self-review is at the head, stale otherwise, and none without one. id is the stored report's, and file its name in the reports folder, null when it came from a run
export const selfReviewOf = (report: StoredReview | undefined, headRefOid: string): SelfReview => {
  const headOid = shortSha(headRefOid)
  if (report === undefined || report.kind !== 'self') return { state: 'none', reviewedOid: null, headOid, tandem: false, id: null, file: null, at: null }
  return { state: reviewedAtHead(report.reviewedOid, headRefOid) ? 'current' : 'stale', reviewedOid: report.reviewedOid === null ? null : shortSha(report.reviewedOid), headOid, tandem: report.tandem, id: report.id, file: report.file, at: report.at }
}

// last activity

type Activity = { at: string, actor: string | null, kind: RawTimelineItem['__typename'] | 'DescriptionEdit', verb: string, anchor: ActivityAnchor | null }

// bot commits carry a login or name like dependabot[bot], where the bot's other events say dependabot
const commitActor = (item: Extract<RawTimelineItem, { __typename: 'PullRequestCommit' }>): string | null => {
  const author = item.commit.author
  return (author?.user?.login ?? author?.name)?.replace(/\[bot\]$/, '') || null
}

const reviewVerbs: Partial<Record<RawReview['state'], string>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'requested changes',
  COMMENTED: 'commented',
  DISMISSED: 'reviewed',
}

const databaseAnchor = (kind: 'comment' | 'review', id: number | null | undefined): ActivityAnchor | null =>
  id == null ? null : { kind, id: String(id) }

const activityOf = (item: RawTimelineItem, config: Config): Activity | null => {
  switch (item.__typename) {
    case 'PullRequestCommit':
      return { at: item.commit.committedDate, actor: commitActor(item), kind: item.__typename, verb: 'pushed', anchor: { kind: 'commit', id: item.commit.oid } }
    case 'PullRequestReview': {
      const verb = reviewVerbs[item.state]
      if (verb === undefined) return null
      return { at: item.submittedAt ?? item.createdAt, actor: item.author?.login ?? null, kind: item.__typename, verb, anchor: databaseAnchor('review', item.databaseId) }
    }
    case 'IssueComment':
      return { at: item.createdAt, actor: item.author?.login ?? null, kind: item.__typename, verb: 'commented', anchor: databaseAnchor('comment', item.databaseId) }
    case 'ReviewRequestedEvent': {
      const reviewer = item.requestedReviewer
      let verb = 'requested a review'
      if (reviewer !== null && reviewer.__typename !== 'Team' && same(reviewer.login, config.viewer)) verb = 'requested your review'
      else if (reviewer !== null) verb = `requested review from ${reviewer.__typename === 'Team' ? reviewer.name : aliasOf(reviewer.login, config)}`
      return { at: item.createdAt, actor: item.actor?.login ?? null, kind: item.__typename, verb, anchor: null }
    }
    case 'ReadyForReviewEvent':
      return { at: item.createdAt, actor: item.actor?.login ?? null, kind: item.__typename, verb: 'marked it ready for review', anchor: null }
    case 'ConvertToDraftEvent':
      return { at: item.createdAt, actor: item.actor?.login ?? null, kind: item.__typename, verb: 'converted it to a draft', anchor: null }
    case 'RenamedTitleEvent':
      return { at: item.createdAt, actor: item.actor?.login ?? null, kind: item.__typename, verb: 'edited the title', anchor: null }
    case 'HeadRefForcePushedEvent':
      return { at: item.createdAt, actor: item.actor?.login ?? null, kind: item.__typename, verb: 'force-pushed', anchor: item.afterCommit?.oid == null ? null : { kind: 'commit', id: item.afterCommit.oid } }
    default:
      return null
  }
}

// the most recent timeline event; consecutive commits by one actor count as one push
export const deriveLastActivity = (pr: RawOpenPr, config: Config): LastActivity => {
  const activities = pr.timelineItems.nodes.map((item) => activityOf(item, config))
  // the description edit is not on the timeline; it joins the events at its own time, and the latest one wins as any event does
  const edit = descriptionEdit(pr)
  if (edit !== null) activities.push({ at: edit.at, actor: edit.editor, kind: 'DescriptionEdit', verb: 'edited the description', anchor: null })
  let latest = -1
  activities.forEach((activity, index) => {
    const best = activities[latest]
    if (activity !== null && (best == null || Date.parse(activity.at) >= Date.parse(best.at))) latest = index
  })
  const activity = activities[latest]
  if (activity == null) return { at: pr.updatedAt, actor: null, text: 'Updated', anchor: null }
  const actor = aliasOf(activity.actor, config)
  if (activity.kind !== 'PullRequestCommit') return { at: activity.at, actor, text: `${actor} ${activity.verb}`, anchor: activity.anchor }
  let count = 1
  for (let index = latest - 1; index >= 0; index -= 1) {
    const earlier = activities[index]
    if (earlier == null || earlier.kind !== 'PullRequestCommit' || earlier.actor !== activity.actor) break
    count += 1
  }
  return { at: activity.at, actor, text: `${actor} pushed ${plural(count, 'commit')}`, anchor: activity.anchor }
}

// tickets

type TicketSource = {
  title: string
  headRefName: string
  body: string
  closingIssuesReferences: { nodes: RawIssueRef[] }
}

// a ticket key as one part of an address: a character that would end the part, such as # or /, is escaped, and half of a surrogate pair, which cannot be, is replaced
export const keyInUrl = (key: string): string => encodeURIComponent(key.toWellFormed())

const fillTemplate = (template: string, values: Record<string, string>): string | undefined => {
  if (template === '') return undefined
  if (template.includes('{baseUrl}') && (values.baseUrl ?? '') === '') return undefined
  return template.replace(/\{(baseUrl|key|repo|n)\}/g, (_, name: string) => values[name] ?? '')
}

const keyMatches = (pattern: string, text: string): string[] => {
  if (pattern === '') return []
  let regex: RegExp
  try {
    regex = new RegExp(pattern, 'gi')
  } catch {
    return []
  }
  return [...new Set([...text.matchAll(regex)].map((match) => match[0].toUpperCase()).filter((key) => key !== ''))]
}

const systemTickets = (system: TicketSystem, source: TicketSource, config: Config): Ticket[] => {
  if (system.source === 'linked-issues') {
    return source.closingIssuesReferences.nodes.map((issue) => ({ system: system.name, label: `#${issue.number}`, url: issue.url }))
  }
  const fromTitle = keyMatches(system.pattern, source.title)
  const keys = fromTitle.length > 0 ? fromTitle : keyMatches(system.pattern, source.headRefName)
  return keys.map((key) => {
    const ticket: Ticket = { system: system.name, label: key }
    const url = fillTemplate(system.linkTemplate, {
      baseUrl: system.baseUrl.replace(/\/+$/, ''), key: keyInUrl(key), repo: config.repo, n: /(\d+)$/.exec(key)?.[1] ?? '',
    })
    if (url !== undefined) ticket.url = url
    return ticket
  })
}

// bot PRs have no tickets; the body is read only for the no-ticket marker
export const deriveTickets = (source: TicketSource, isBot: boolean, config: Config): Ticket[] => {
  const systems = config.tickets.filter((system) => system.enabled)
  if (isBot || systems.length === 0) return []
  const tickets: Ticket[] = []
  for (const system of systems) {
    for (const ticket of systemTickets(system, source, config)) {
      if (!tickets.some((seen) => seen.system === ticket.system && seen.label === ticket.label)) tickets.push(ticket)
    }
  }
  if (tickets.length === 0 && /\bno-ticket\b/i.test(source.body)) tickets.push({ system: 'none', label: 'no-ticket' })
  return tickets
}

// stacks

type StackMark = { number: number, stack?: { size: number } | null, stackEntry?: { position: number } | null }

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0

// the stack GitHub marks this PR as part of, from its own fields; null when it marks none, when either field is missing (a row cached before version 13), or when the numbers cannot be a layer of a stack (a position past the size, or a number that is not a positive integer). A stack of one that GitHub marks is kept as GitHub reports it
export const markedStack = (pr: Pick<StackMark, 'stack' | 'stackEntry'>): Stack | null => {
  const size = pr.stack?.size
  const position = pr.stackEntry?.position
  return isCount(size) && isCount(position) && position <= size ? { position, size } : null
}

// every open PR GitHub marks as part of a stack. Nothing is inferred from branch names, so a PR on another page or one refreshed alone keeps GitHub's numbers
export const deriveStacks = (prs: readonly StackMark[]): Map<number, Stack> => {
  const stacks = new Map<number, Stack>()
  for (const pr of prs) {
    const stack = markedStack(pr)
    if (stack !== null) stacks.set(pr.number, stack)
  }
  return stacks
}

type BasePr = { number: number, headRefName: string, baseRefName: string }

// the open PRs of the stack GitHub marks this PR as part of, itself included; empty when it marks none. GitHub's marker holds a size and a position and names no stack, so two PRs it marks count as one stack only when they report the same size, sit at adjacent positions, and one's base ref is the other's head ref. A branch link alone never adds a PR, since a PR GitHub does not mark is in no stack
export const markedStackMembers = (prs: readonly (StackMark & Omit<BasePr, 'number'>)[], number: number): Set<number> => {
  const marked = prs.flatMap((pr) => {
    const place = markedStack(pr)
    return place === null ? [] : [{ pr, place }]
  })
  const start = marked.find(({ pr }) => pr.number === number)
  if (start === undefined) return new Set()
  const members = new Set([number])
  const reached = [start]
  for (const layer of reached) {
    for (const other of marked) {
      if (members.has(other.pr.number) || other.place.size !== layer.place.size || Math.abs(other.place.position - layer.place.position) !== 1) continue
      if (other.pr.baseRefName !== layer.pr.headRefName && layer.pr.baseRefName !== other.pr.headRefName) continue
      members.add(other.pr.number)
      reached.push(other)
    }
  }
  return members
}

// the top of the stack GitHub marks this PR as part of: the one open member whose branch no other member is based on. Which end of a stack GitHub numbers 1 is read from the members themselves, so the answer is null when there are too few of them to tell, or when the topmost open member is not at the stack's own end, since the layers above it are then not among these PRs
export const markedStackTop = (prs: readonly (StackMark & Omit<BasePr, 'number'>)[], number: number): number | null => {
  const members = markedStackMembers(prs, number)
  const layers = prs.filter((pr) => members.has(pr.number))
  const tops = layers.filter((pr) => !layers.some((other) => other.number !== pr.number && other.baseRefName === pr.headRefName))
  const top = tops[0]
  if (top === undefined || tops.length !== 1) return null
  const place = markedStack(top)
  const below = layers.find((other) => other.number !== top.number && other.headRefName === top.baseRefName)
  const under = below === undefined ? null : markedStack(below)
  if (place === null || under === null) return null
  return place.position === (place.position > under.position ? place.size : 1) ? top.number : null
}

// the PR number a stack's report is named for, as every layer looks it up: the stack's top layer, which for a stack of one is the PR itself; null when GitHub marks no stack, or the top is not among these PRs
export const stackReportTop = (prs: readonly (StackMark & Omit<BasePr, 'number'>)[], number: number): number | null => {
  const own = prs.find((pr) => pr.number === number)
  return own !== undefined && markedStack(own)?.size === 1 ? number : markedStackTop(prs, number)
}

// the indication for a PR whose base ref is another open PR's head ref. Recomputed over every open PR, since a PR's base may live on another page; a PR whose head is the default branch (a fork's main) never counts as a base. For a PR GitHub does not mark, walk base links down to a PR whose base is not an open PR's branch: that PR is position 1, and the chain's size is the number of PRs that reach it. A PR GitHub marks (`marked` holds the stacks it marks) takes its position and size from its marker instead, and the page prints only the PR it is based on beside its stack chip
export const deriveBasedOn = (prs: readonly BasePr[], defaultBranch: string | null, marked: ReadonlyMap<number, Stack>): Map<number, BasedOn> => {
  const byHead = new Map<string, BasePr>()
  for (const pr of [...prs].sort((a, b) => a.number - b.number)) {
    if (pr.headRefName !== defaultBranch && !byHead.has(pr.headRefName)) byHead.set(pr.headRefName, pr)
  }
  // a marked layer on the primary branch is the bottom of its stack, and so the end of any chain through it, even when an open fork PR's head carries the fallback name (master or main) because the default branch is not cached
  const parentOf = (pr: BasePr): BasePr | undefined => {
    if (marked.has(pr.number) && isPrimaryBase(pr.baseRefName, defaultBranch)) return undefined
    const parent = byHead.get(pr.baseRefName)
    return parent === undefined || parent.number === pr.number ? undefined : parent
  }
  // root and depth per PR; a cycle of base links is not a chain
  const placed = new Map<number, { root: number, position: number }>()
  for (const pr of prs) {
    const chain: BasePr[] = [pr]
    const seen = new Set([pr.number])
    let cyclic = false
    for (let parent = parentOf(pr); parent !== undefined; parent = parentOf(parent)) {
      if (seen.has(parent.number)) {
        cyclic = true
        break
      }
      seen.add(parent.number)
      chain.push(parent)
    }
    const root = chain[chain.length - 1]
    if (!cyclic && root !== undefined) placed.set(pr.number, { root: root.number, position: chain.length })
  }
  const sizes = new Map<number, number>()
  for (const { root } of placed.values()) sizes.set(root, (sizes.get(root) ?? 0) + 1)
  const basedOn = new Map<number, BasedOn>()
  for (const pr of prs) {
    const place = placed.get(pr.number)
    const parent = parentOf(pr)
    if (place === undefined || parent === undefined) continue
    const stack = marked.get(pr.number)
    basedOn.set(pr.number, stack === undefined
      ? { number: parent.number, position: place.position, size: sizes.get(place.root) ?? place.position }
      : { number: parent.number, position: stack.position, size: stack.size })
  }
  return basedOn
}

// open rows

const freshnessOf = (number: number, ctx: DeriveContext): Freshness =>
  ctx.freshness?.(number) ?? { state: 'current', fetchedAt: iso(ctx.clock.now()) }

// the repository's primary branch: its default branch when that is known, otherwise exactly master or main. A stacked PR's base is its parent's branch and a release branch is neither, so neither is primary
export const isPrimaryBase = (baseRef: string, defaultBranch: string | null): boolean =>
  defaultBranch === null || defaultBranch === '' ? baseRef === 'master' || baseRef === 'main' : baseRef === defaultBranch

const prBase = (pr: RawOpenPr, ctx: DeriveContext, stacks: ReadonlyMap<number, Stack>, basedOn: ReadonlyMap<number, BasedOn>, issues: Issue[], merge: MergeState, defaultBranch: string | null): PrBase => ({
  number: pr.number,
  url: pr.url,
  title: pr.title,
  author: personView(pr.author?.login ?? ghost, pr.author?.avatarUrl ?? null, ctx.config),
  headRef: pr.headRefName,
  baseRef: pr.baseRefName,
  primaryBase: isPrimaryBase(pr.baseRefName, defaultBranch),
  headOid: shortSha(pr.headRefOid),
  headSha: pr.headRefOid,
  createdAt: pr.createdAt,
  additions: pr.additions,
  deletions: pr.deletions,
  changedFiles: pr.changedFiles,
  tickets: deriveTickets(pr, isBotLogin(pr.author?.login, ctx.config), ctx.config),
  stack: stacks.get(pr.number) ?? null,
  basedOn: basedOn.get(pr.number) ?? null,
  reviewers: reviewerPips(pr, ctx.config),
  issues,
  merge,
  lastActivity: deriveLastActivity(pr, ctx.config),
  freshness: freshnessOf(pr.number, ctx),
  refresh: ctx.refresh?.(pr.number) ?? null,
  agent: ctx.agent?.(pr, stacks.get(pr.number) ?? null) ?? null,
})

// one open PR as a Mine or Others' row
export const deriveOpenRow = (pr: RawOpenPr, ctx: DeriveContext, stacks: ReadonlyMap<number, Stack>, defaultBranch: string | null = null, basedOn: ReadonlyMap<number, BasedOn> = new Map()): OpenRow => {
  const issues = deriveIssues(pr)
  const merge = deriveMerge(pr, issues, isPrimaryBase(pr.baseRefName, defaultBranch))
  if (isMine(pr, ctx.config)) {
    return {
      ...prBase(pr, ctx, stacks, basedOn, issues, merge, defaultBranch),
      section: 'mine',
      ...mineGroupAndStage(pr, merge),
      selfReview: selfReviewOf(ctx.reports?.get(pr.number), pr.headRefOid),
      changesRequested: changesRequestedBy(pr, ctx.config),
      p3: p3OfferFor(pr, ctx.config, defaultBranch),
    }
  }
  const group = otherGroup(pr, issues, merge, ctx.config)
  // a draft in Drafts keeps Requested of you but never takes Re-review, which asks for a review the author has not made ready
  const flags = deriveFlags(pr, ctx.config).filter((flag) => group !== 'drafts' || flag.kind !== 'reReview')
  return { ...prBase(pr, ctx, stacks, basedOn, issues, merge, defaultBranch), section: 'others', group, flags }
}

// every open PR, with the stacks GitHub marks and the based-on indications computed across all of them
export const deriveOpenRows = (prs: readonly RawOpenPr[], defaultBranch: string | null, ctx: DeriveContext): OpenRow[] => {
  const stacks = deriveStacks(prs)
  const basedOn = deriveBasedOn(prs, defaultBranch, stacks)
  return prs.map((pr) => deriveOpenRow(pr, ctx, stacks, defaultBranch, basedOn))
}

// attention order. Others' Your move: Re-review first, then the rest of the group (the PRs only requested of the viewer), each oldest activity first, so the PR that has waited longest is on top. Every other group keeps Re-review, then Requested of you, then most recent activity first. Across groups, which only the flat list shows, tiers keep this a total order: Re-review in Your move, Re-review elsewhere, the rest of Your move, Requested of you elsewhere, everything else, then Others' Drafts last (Requested of you first inside it). Ties go to the higher number
const attentionTier = (row: OpenRow): number => {
  if (row.section !== 'others') return 4
  if (row.group === 'drafts') return row.flags.some((flag) => flag.kind === 'requestedOfYou') ? 5 : 6
  const reReview = row.flags.some((flag) => flag.kind === 'reReview')
  if (row.group === 'yourMove') return reReview ? 0 : 2
  if (reReview) return 1
  return row.flags.some((flag) => flag.kind === 'requestedOfYou') ? 3 : 4
}

export const attentionOrder = (a: OpenRow, b: OpenRow): number => {
  const tier = attentionTier(a)
  const age = Date.parse(b.lastActivity.at) - Date.parse(a.lastActivity.at)
  return tier - attentionTier(b) || (tier === 0 || tier === 2 ? -age : age) || b.number - a.number
}

const mineGroups: Omit<Group<MineGroup, MineRow>, 'rows'>[] = [
  { key: 'changesRequested', label: 'Changes requested', sub: 'your move', collapsible: false },
  { key: 'readyToMerge', label: 'Ready to merge', sub: 'approved and mergeable', collapsible: false },
  { key: 'awaitingReview', label: 'Waiting for user action', sub: 'not mergeable yet, or waiting on reviewers or checks', collapsible: false },
  { key: 'drafts', label: 'Drafts', sub: 'not ready for review', collapsible: true },
]

const otherGroups: Omit<Group<OtherGroup, OtherRow>, 'rows'>[] = [
  { key: 'yourMove', label: 'Your move', sub: 'requested of you or pushed since your review', collapsible: false },
  { key: 'readyToMerge', label: 'Ready to merge', sub: 'only the author can act', collapsible: false },
  { key: 'waitingOnAuthor', label: 'Waiting on author', sub: 'conflicts, changes requested, no push since your review, or not requested of you', collapsible: false },
  { key: 'bots', label: 'Bots', sub: 'dependency updates', collapsible: true },
  { key: 'drafts', label: 'Drafts', sub: 'not ready for review', collapsible: true },
]

// the bot group takes the bot's alias when only one bot appears
const botGroupLabel = (rows: readonly OtherRow[]): string => {
  const aliases = [...new Set(rows.map((row) => row.author.alias))]
  return aliases.length === 1 && aliases[0] !== undefined ? aliases[0] : 'Bots'
}

// every group is present, empty or not, in display order; rows in attention order
export const groupRows = (rows: readonly OpenRow[]): { mine: MineSection, others: OthersSection } => {
  const sorted = [...rows].sort(attentionOrder)
  const mine = sorted.filter((row) => row.section === 'mine')
  const others = sorted.filter((row) => row.section === 'others')
  return {
    mine: { groups: mineGroups.map((group) => ({ ...group, rows: mine.filter((row) => row.group === group.key) })) },
    others: {
      groups: otherGroups.map((group) => {
        const groupRows = others.filter((row) => row.group === group.key)
        return { ...group, label: group.key === 'bots' ? botGroupLabel(groupRows) : group.label, rows: groupRows }
      }),
    },
  }
}

// closed rows

export const deriveClosedBy = (pr: RawClosedPr, config: Config): ClosedBy => {
  const closer = pr.timelineItems.nodes[pr.timelineItems.nodes.length - 1]?.actor?.login ?? null
  const verb = pr.merged ? 'merged' : 'closed'
  const login = pr.merged ? pr.mergedBy?.login ?? closer : closer
  if (!pr.merged && login !== null && isBotLogin(pr.author?.login, config) && same(login, pr.author?.login)) {
    return { label: 'superseded', text: 'superseded' }
  }
  if (login === null) return { label: verb, text: verb }
  const alias = aliasOf(login, config)
  return { alias, login, text: `${verb} by ${same(login, config.viewer) ? 'you' : alias}` }
}

export const deriveClosedRow = (pr: RawClosedPr, config: Config): ClosedRow => ({
  number: pr.number,
  url: pr.url,
  title: pr.title,
  author: personView(pr.author?.login ?? ghost, pr.author?.avatarUrl ?? null, config),
  outcome: pr.merged ? 'merged' : 'closed',
  closedBy: deriveClosedBy(pr, config),
  closedAt: pr.closedAt,
  headRef: pr.headRefName,
  tickets: deriveTickets(pr, isBotLogin(pr.author?.login, config), config),
})

// what the cache last held of a PR while it was open, for the read-only drawer on a Closed row: the closed search reads none of it. asOf is when it was last read open
export type LastReadings = { headRef: string, baseRef: string, headSha: string, asOf: string, reviewers: Reviewer[], ci: CiReading, merge: MergeState }

// defaultBranch is the repository's, as the cache holds it, so the merge state reads the base as the open row did
export const deriveLastReadings = (pr: RawOpenPr, asOf: string, config: Config, defaultBranch: string | null): LastReadings => ({
  headRef: pr.headRefName,
  baseRef: pr.baseRefName,
  headSha: pr.headRefOid,
  asOf,
  reviewers: reviewerPips(pr, config),
  ci: ciStateOf(pr),
  merge: deriveMerge(pr, deriveIssues(pr), isPrimaryBase(pr.baseRefName, defaultBranch)),
})

// splits the closed search into Today and Yesterday, newest first; search order is not closedAt order
export const deriveClosed = (prs: readonly RawClosedPr[], ctx: DeriveContext, limited: boolean = false): ClosedView => {
  const { today, yesterday } = closedRanges(ctx.clock, { todayStartsAt: ctx.config.todayStartsAt, timeZone: ctx.timeZone })
  const rows = prs.map((pr) => deriveClosedRow(pr, ctx.config)).sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt))
  const todayFrom = Date.parse(today.from)
  const yesterdayFrom = Date.parse(yesterday.from)
  return {
    today: { ...today, rows: rows.filter((row) => Date.parse(row.closedAt) >= todayFrom) },
    yesterday: {
      ...yesterday,
      rows: rows.filter((row) => Date.parse(row.closedAt) >= yesterdayFrom && Date.parse(row.closedAt) < todayFrom),
    },
    limited,
  }
}

// tiles and counts, from the same rows the tables hold

export const deriveTiles = (rows: readonly OpenRow[], closed: ClosedView): Tiles => {
  const others = (group: OtherGroup) => rows.filter((row) => row.section === 'others' && row.group === group).length
  const mine = rows.filter((row): row is MineRow => row.section === 'mine')
  const changesRequested = mine.filter((row) => row.group === 'changesRequested')
  const latest = changesRequested
    .flatMap((row) => row.changesRequested === null ? [] : [{ number: row.number, by: row.changesRequested.alias, at: row.changesRequested.at }])
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]
  const previous = closed.yesterday.rows
  const merged = previous.filter((row) => row.outcome === 'merged').length
  return {
    yourMove: others('yourMove'),
    mineChangesRequested: changesRequested.length,
    mineChangesRequestedDetail: latest ?? null,
    mineReadyToMerge: mine.filter((row) => row.group === 'readyToMerge').length,
    waitingOnAuthor: others('waitingOnAuthor'),
    closedToday: closed.today.rows.length,
    closedPrevious: {
      count: previous.length,
      merged,
      closed: previous.length - merged,
      label: closed.yesterday.isMondayRule ? 'Fri–Sun*' : 'yesterday',
    },
  }
}

// "12 open · 4 drafts": Mine's open counts every row in the section, drafts included; Others' open leaves out its Drafts group, which is not waiting on anyone's review, while a bot's draft, in Bots, counts as open
export const deriveCounts = (rows: readonly OpenRow[]): Counts => {
  const mine = rows.filter((row) => row.section === 'mine')
  const others = rows.filter((row) => row.section === 'others')
  const otherDrafts = others.filter((row) => row.group === 'drafts').length
  return {
    mine: { open: mine.length, drafts: mine.filter((row) => row.group === 'drafts').length },
    others: { open: others.length - otherDrafts, drafts: otherDrafts },
  }
}

// the derived part of GET /api/view; the server adds version, repo and sync
export type DerivedView = {
  viewer: PersonView
  now: string
  tiles: Tiles
  counts: Counts
  mine: MineSection
  others: OthersSection
  closed: ClosedView
}

export type ViewInput = {
  open: readonly RawOpenPr[]
  defaultBranch: string | null
  closed: readonly RawClosedPr[]
  // the closed search reached GitHub's 1000-result cap
  closedLimited?: boolean
}

export const deriveView = ({ open, defaultBranch, closed, closedLimited = false }: ViewInput, ctx: DeriveContext): DerivedView => {
  const rows = deriveOpenRows(open, defaultBranch, ctx)
  const closedView = deriveClosed(closed, ctx, closedLimited)
  return {
    viewer: viewerView(ctx.config),
    now: iso(ctx.clock.now()),
    tiles: deriveTiles(rows, closedView),
    counts: deriveCounts(rows),
    ...groupRows(rows),
    closed: closedView,
  }
}
