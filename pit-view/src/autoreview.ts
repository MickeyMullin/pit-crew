// src/autoreview.ts
import { basename, dirname, join } from 'node:path'
import type { Cache, QueueReason, Run, RunStatus, Session, Sweep, Tick, TickChanges, TickSkip, TickState } from './cache.ts'
import { expandHome, tildePath, weekdayNames } from './config.ts'
import type { ActiveHours, AutoReviewSettings, Clock, Config, UnusedWorktrees, WeekdayName } from './config.ts'
import { logDaysOf, sessionEntry, tickEntry } from './autoreviewlog.ts'
import type { AutoReviewLog, NewLogEntry } from './autoreviewlog.ts'
import { attentionOrder, isBotLogin, isMine, isViewersTurn, reviewedAtHead, viewerRequestedAt } from './derive.ts'
import type { OpenRow, OtherRow } from './derive.ts'
import { fetchViewerLogin, GhError, viewerPosts } from './github.ts'
import type { Gh, RawOpenPr, Runner, ViewerPost } from './github.ts'
import { defaultRun, gitConfigEnv, isDependabot, isTandemRun, LaunchError, mayPost, optedIn, parseResult, remoteNamesRepo, reviewInstructions, stepsOf, takesExtraInstructions, withExtraInstructions } from './launcher.ts'
import type { Launcher, LauncherFs, StartRequest } from './launcher.ts'
import { resolveModels } from './models.ts'
import type { Poller, Timers } from './poller.ts'
import type { StoredReview } from './reportstore.ts'
import { sweepCommand, sweepRequest } from './sweeps.ts'
import { addDays, clockChangeOn, day, instantAt, iso, localDateOf, minute, minutesOfDay, startOfDate, startOfDay, weekdayOf } from './time.ts'
import type { LocalDate } from './time.ts'

// auto-review (section 10 of DESIGN.md). The pure half comes first: qualification, the queue, the retry rule, the daily limit, and the worktree sweep's selection, each function taking its inputs explicitly (rows, settings, run records, the clock as a number, and report lookups) and doing no I/O. The scheduler runtime after it is what calls them: createScheduler holds the timers, runs the ticks, and starts each run in a worktree of its own through the launcher's engine, with every outside dependency passed in

export { weekdayNames }
export type { ActiveHours, AutoReviewSettings, WeekdayName }

export const defaultAutoReview = (): AutoReviewSettings => ({
  enabled: false,
  intervalMinutes: 15,
  activeHours: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '09:00', to: '18:00' },
  others: true,
  own: false,
  dependabot: false,
  concurrency: 1,
  dailyLimit: 10,
  post: { others: false, dependabot: false },
})

// active hours and days

const minutesOf = (hhmm: string): number => {
  const [hours = '0', minutes = '0'] = hhmm.split(':')
  return Number(hours) * 60 + Number(minutes)
}

// the chosen local days, from inclusive to exclusive, in the machine's zone, read off the wall clock; a window never crosses midnight, so one with from not before to is never active
export const isActiveAt = (hours: ActiveHours, ms: number, timeZone: string): boolean => {
  const weekday = weekdayNames[weekdayOf(localDateOf(ms, timeZone))]
  const minutes = minutesOfDay(ms, timeZone)
  return weekday !== undefined && hours.days.includes(weekday) && minutes >= minutesOf(hours.from) && minutes < minutesOf(hours.to)
}

// the instants a date's window opens at, in order: usually one, at from, and none when the clocks go forward over all of it. When the clocks go back over part of it, it may open again where they land or at the repeat of from
const opensOn = (hours: ActiveHours, date: LocalDate, timeZone: string): number[] => {
  const first = instantAt(date, minutesOf(hours.from), timeZone)
  const change = clockChangeOn(date, timeZone)
  const candidates = change === null ? [first] : [first, change.at, first + change.repeats]
  const opens = candidates.filter((at) => isActiveAt(hours, at, timeZone) && !isActiveAt(hours, at - minute, timeZone))
  return [...new Set(opens)].sort((a, b) => a - b)
}

// the first instant after ms where the window opens, for the one timer held outside active hours; null when none ever will, because no day is chosen or from is not before to. Two weeks, since the clocks can leave the only chosen day with no active instant
export const nextActiveStart = (hours: ActiveHours, ms: number, timeZone: string): number | null => {
  const today = localDateOf(ms, timeZone)
  for (let offset = 0; offset <= 14; offset += 1) {
    const date = addDays(today, offset)
    const weekday = weekdayNames[weekdayOf(date)]
    if (weekday === undefined || !hours.days.includes(weekday)) continue
    const start = opensOn(hours, date, timeZone).find((at) => at > ms)
    if (start !== undefined) return start
  }
  return null
}

// the first instant after from, up to to, where the window is closed, for a window open at from and closed at to; the auto-review log dates a closed window by it
export const windowClosesAt = (hours: ActiveHours, from: number, to: number, timeZone: string): number => {
  let open = from
  let closed = to
  while (closed - open > 1) {
    const middle = Math.floor((open + closed) / 2)
    if (isActiveAt(hours, middle, timeZone)) open = middle
    else closed = middle
  }
  return closed
}

// run and sweep records, as far as the pure rules read them. The scheduler maps its rows onto these

export type AutoRunStatus = RunStatus

export type AutoRun = {
  id: number
  // its repository: PR numbers repeat across repositories, and the cache holds runs of every one it has had, so only rows of this one can settle this run
  repo: string
  origin: 'manual' | 'auto'
  // the pit-crew command, which tells a manual review-pr from a stack review or a fix or update session
  command: string
  number: number
  // the head the run reviewed, full or short; null before it is known. An auto run's is known from when it is queued; a manual review's comes from its result
  headOid: string | null
  status: AutoRunStatus
  // when it really started; null while it is only queued, and for a run that was stopped, skipped, or failed before it started, such as worktreeFailed. A launcher row's started_at holds the time it was queued until then, so the scheduler's mapping does not copy it for those
  startedAt: string | null
  // whether the run was allowed to post (false for a --no-post run)
  posting: boolean
  // the post step started, the result records a post, or the result reads ghFailed
  postStarted: boolean
  posted: boolean
  ghFailed: boolean
  // set by a caller that knows the run is settled for a reason these records and the open list do not show, such as its session having ended
  settled?: boolean
}

export type AutoSweep = {
  id: number
  repo: string
  origin: 'manual' | 'auto'
  status: AutoRunStatus
  startedAt: string | null
  settled?: boolean
}

// a queued run has not started, and neither has one stopped or skipped on its way there
const hasStarted = (entry: { status: AutoRunStatus, startedAt: string | null }): boolean =>
  entry.startedAt !== null && entry.status !== 'queued' && entry.status !== 'skipped'

// the rows of the last sweep the scheduler ran, from its result.json: each PR and the head it was swept at
export type SweepMemoryRow = { number: number, head: string }

// heads appear in full and short forms, so one matches the other as a prefix
export const sameHead = (a: string | null | undefined, b: string | null | undefined): boolean => {
  if (a == null || b == null || a === '' || b === '') return false
  const left = a.toLowerCase()
  const right = b.toLowerCase()
  return left.startsWith(right) || right.startsWith(left)
}

const autoRunsFor = (runs: readonly AutoRun[], row: { number: number, headSha: string }): AutoRun[] =>
  runs.filter((entry) => entry.origin === 'auto' && entry.number === row.number && sameHead(entry.headOid, row.headSha))

// what the poller and the scheduler read of the stored reports (src/reportstore.ts): the import of what the reports folder holds that is newer, and a repository's stored reviews by PR, the last written first
export type StoredReviews = { importFiles: () => Promise<void>, reviews: (repo: string) => ReadonlyMap<number, readonly StoredReview[]> }

// what shows a PR was reviewed besides its runs: its stored reports of the right kind for its side, and the viewer's own reviews and comments on GitHub
export type HeadEvidence = { reports?: readonly StoredReview[], posts?: readonly ViewerPost[] }

// the duplicate-run guard: a stored report of the PR, or the viewer's review or comment on GitHub, is at the head, or an auto run at that head has ended done, is waiting for input, or is already queued or running. A comment that names no commit is at no head. A stopped run is not reviewed at its head: stoppedAtHead holds that PR back instead. requestedAt is when the viewer's pending review request was made (viewerRequestedAt), or null: a report last written, a comment made, or a done auto run started before it no longer counts, and neither does any review, since submitting one clears a request; so a re-request of the viewer makes the same head eligible again, once, since the run it queues is newer than the request. A description edit is no request and moves nothing here
export const isReviewedAtHead = (row: { number: number, headSha: string }, evidence: HeadEvidence | undefined, runs: readonly AutoRun[], requestedAt: string | null = null): boolean => {
  const beforeRequest = (at: string | null | undefined): boolean => requestedAt !== null && at != null && Date.parse(at) < Date.parse(requestedAt)
  return (evidence?.reports ?? []).some((report) => reviewedAtHead(report.reviewedOid, row.headSha) && !beforeRequest(report.at))
    || (evidence?.posts ?? []).some((post) => post.commit !== null && sameHead(post.commit, row.headSha) && (post.kind === 'review' ? requestedAt === null : !beforeRequest(post.at)))
    || autoRunsFor(runs, row).some((entry) => (entry.status === 'done' && !beforeRequest(entry.startedAt)) || entry.status === 'needsInput' || entry.status === 'queued' || entry.status === 'running')
}

// an auto run for this PR is queued or running, at whatever head, so the tick leaves the PR alone until it ends; once it has, the PR is judged afresh at its current head
const hasLiveAutoRun = (number: number, runs: readonly AutoRun[]): boolean =>
  runs.some((entry) => entry.origin === 'auto' && entry.number === number && (entry.status === 'queued' || entry.status === 'running'))

// the owner stopped an auto run at this head, so the PR is left alone at it, unless a review-pr run of this PR and head, started by hand, finished after that stop. One still in flight has not run yet, and one that failed, waits for input, or was stopped did not get the PR past the stop. A stack review does not count: its report is not this PR's, so the guard would not see it and an auto run would start at the head the owner stopped. Dependabot PRs never reach this rule
const stoppedAtHead = (row: { number: number, headSha: string }, runs: readonly AutoRun[]): boolean =>
  autoRunsFor(runs, row).some((stopped) => stopped.status === 'stopped' && !runs.some((other) =>
    other.origin === 'manual' && other.status === 'done' && other.number === row.number && other.id > stopped.id && other.command === 'review-pr' && sameHead(other.headOid, row.headSha)))

export type RetryDecision = 'retry' | 'failedTwice' | 'postUnknown'

// what to do about a PR whose auto runs at one head have failed; failures holds every such failed run, the newest last. A run that was allowed to post is never retried once it may have posted
export const retryDecision = (failures: readonly AutoRun[]): RetryDecision => {
  const newest = [...failures].sort((a, b) => a.id - b.id).at(-1)
  if (newest !== undefined && newest.posting && (newest.postStarted || newest.posted || newest.ghFailed)) return 'postUnknown'
  return failures.length >= 2 ? 'failedTwice' : 'retry'
}

// the queue

export type { QueueReason }

// a PR run to start, or the Dependabot sweep (which carries the PRs it covers and no number)
export type QueueItem =
  | { kind: 'others' | 'own', number: number, reason: Exclude<QueueReason, 'dependabot'>, retry: boolean, headSha: string }
  | { kind: 'dependabot', reason: 'dependabot', prs: number[], number?: never, retry?: never, headSha?: never }

export type QueueInput = {
  // the open rows the tick derived from the cache it just brought up to date, which qualify others' and own PRs (an Others' draft is a row in Drafts and never qualifies)
  rows: readonly OpenRow[]
  // every open PR in that cache, whatever the rows hide or however they group it; the sweep reads this
  openPrs: readonly RawOpenPr[]
  settings: AutoReviewSettings
  // each PR's stored reviews from the reports table, newest first
  reports: ReadonlyMap<number, readonly StoredReview[]>
  // every recorded run and sweep of the tick's repository that may matter, since PR numbers repeat across repositories. Manual runs count only as what supersedes a stopped auto run; a manual sweep counts as what holds the slot, settles a waiting one, or clears the failure count
  runs: readonly AutoRun[]
  sweeps: readonly AutoSweep[]
  // the last scheduler sweep's rows, or null when it has none
  lastSweepRows: readonly SweepMemoryRow[] | null
  // config.viewer, whose pending review request, timed by viewerRequestedAt, reopens a head the guard would call reviewed
  viewer: string
}

// a PR the tick qualified and left alone; failedTwice and postUnknown are recorded as a note on its newest failed run, and stopped is what that run's status already says
export type LeftForOwner = { number: number, outcome: 'failedTwice' | 'postUnknown' | 'stopped' }

export type QueueResult = {
  // new runs to queue, in order: others, then own, then the sweep
  items: QueueItem[]
  // the tick row's counts
  qualified: number
  alreadyCurrent: number
  leftForOwner: LeftForOwner[]
  // qualified PRs not queued for a reason the log names: reviewed at their head, or with an auto run already queued or running
  skipped: { number: number, reason: 'alreadyReviewed' | 'inFlight' }[]
  // a sweep is due and its two attempts have failed, so it is recorded as failedTwice on the newest of them and not retried
  sweepFailedTwice: boolean
}

const isOthersCandidate = (row: OpenRow): row is OtherRow => row.section === 'others' && row.group === 'yourMove'

// an own PR is reviewed unattended only while it is a draft, before the owner asks anyone else to look; once it is ready it never qualifies, whatever its reviewers, approval, or self-review (the owner may still start a review by hand)
const isOwnCandidate = (row: OpenRow): boolean =>
  row.section === 'mine' && row.stage === 'draft' && (row.selfReview.state === 'none' || row.selfReview.state === 'stale')

// others' PRs queue in the order the Others table shows Your move (section 5): Re-review first, then the rest, each oldest last activity first. Only ties differ: they go to the lower number, the PR opened first, where the table puts the higher number first
const queueOrder = (a: OtherRow, b: OtherRow): number => attentionOrder({ ...a, number: 0 }, { ...b, number: 0 }) || a.number - b.number

// a Your move row is requested of the viewer or has commits since the viewer's latest review, which is what the Re-review flag reads, so the reason is one of the two; `new` is never given now that an unrequested PR the viewer never reviewed waits on its author
const othersReason = (row: OtherRow): 'requested' | 'pushed' =>
  row.flags.some((flag) => flag.kind === 'requestedOfYou') ? 'requested' : 'pushed'

// whichever open Dependabot PRs there are, when one is new or at a new head since the last sweep
const sweepIsDue = (dependabot: readonly RawOpenPr[], last: readonly SweepMemoryRow[] | null): number[] => {
  const due = last === null || dependabot.some((pr) => !last.some((seen) => seen.number === pr.number && sameHead(seen.head, pr.headRefOid)))
  return due ? dependabot.map((pr) => pr.number) : []
}

// a needsInput or failed sweep waits for the owner until it is settled: a newer sweep of its own repository has started, or the caller knows its session ended
const sweepSettled = (record: AutoSweep, sweeps: readonly AutoSweep[]): boolean =>
  record.settled === true || sweeps.some((other) => other.repo === record.repo && other.id > record.id && hasStarted(other))

// at most one sweep is queued or running, and a scheduled one waiting for input holds the worktree the owner may be answering in, which a new sweep would settle
const sweepHeld = (sweeps: readonly AutoSweep[]): boolean =>
  sweeps.some((entry) => entry.status === 'queued' || entry.status === 'running' || (entry.origin === 'auto' && entry.status === 'needsInput' && !sweepSettled(entry, sweeps)))

// scheduled sweeps that failed since the newest sweep that ended done, whoever started that one. A sweep has no head to start over at, so success is what clears the count
const sweepFailures = (sweeps: readonly AutoSweep[]): number => {
  const cleared = Math.max(-Infinity, ...sweeps.filter((entry) => entry.status === 'done').map((entry) => entry.id))
  return sweeps.filter((entry) => entry.origin === 'auto' && entry.status === 'failed' && entry.id > cleared).length
}

export const buildQueue = ({ rows, openPrs, settings, reports, runs, sweeps, lastSweepRows, viewer }: QueueInput): QueueResult => {
  // Dependabot is told by its author, not by the bots list, and only ever goes through the sweep
  const dependabot = openPrs.filter(isDependabot)
  const reviewable = rows.filter((row) => !dependabot.some((pr) => pr.number === row.number))
  const items: QueueItem[] = []
  const leftForOwner: LeftForOwner[] = []
  const skipped: QueueResult['skipped'] = []
  let qualified = 0
  let alreadyCurrent = 0
  let sweepFailedTwice = false
  const consider = (row: OpenRow, kind: 'others' | 'own', reason: Exclude<QueueReason, 'dependabot'>): void => {
    qualified += 1
    const pr = openPrs.find((entry) => entry.number === row.number)
    const stored = reports.get(row.number) ?? []
    const evidence: HeadEvidence = { reports: stored.filter((report) => row.section === 'mine' ? report.kind === 'self' : report.kind === 'review'), posts: pr === undefined || row.section === 'mine' ? undefined : viewerPosts(pr, viewer).posts }
    if (isReviewedAtHead(row, evidence, runs, pr === undefined ? null : viewerRequestedAt(pr, viewer))) {
      alreadyCurrent += 1
      // an auto run at this head that is only queued or running counts as current too, and the log says which
      skipped.push({ number: row.number, reason: hasLiveAutoRun(row.number, runs) ? 'inFlight' : 'alreadyReviewed' })
      return
    }
    if (hasLiveAutoRun(row.number, runs)) {
      skipped.push({ number: row.number, reason: 'inFlight' })
      return
    }
    if (stoppedAtHead(row, runs)) {
      leftForOwner.push({ number: row.number, outcome: 'stopped' })
      return
    }
    const failures = autoRunsFor(runs, row).filter((entry) => entry.status === 'failed')
    const decision = failures.length === 0 ? 'retry' : retryDecision(failures)
    if (decision !== 'retry') {
      leftForOwner.push({ number: row.number, outcome: decision })
      return
    }
    items.push({ kind, number: row.number, reason, retry: failures.length > 0, headSha: row.headSha })
  }
  if (settings.others) {
    for (const row of reviewable.filter(isOthersCandidate).sort(queueOrder)) consider(row, 'others', othersReason(row))
  }
  if (settings.own) {
    // own drafts keep Mine's order: flags first, then most recent activity first
    for (const row of reviewable.filter(isOwnCandidate).sort(attentionOrder)) consider(row, 'own', 'selfReview')
  }
  // a sweep reviews the whole set, one attempt and one retry
  if (settings.dependabot && !sweepHeld(sweeps)) {
    const prs = sweepIsDue(dependabot, lastSweepRows)
    if (prs.length > 0) {
      qualified += 1
      if (sweepFailures(sweeps) >= 2) sweepFailedTwice = true
      else items.push({ kind: 'dependabot', reason: 'dependabot', prs })
    }
  }
  return { items, qualified, alreadyCurrent, leftForOwner, skipped, sweepFailedTwice }
}

// whether a row is one the tick would consider under these opt-ins, before the guards that leave it alone; Dependabot PRs go only through the sweep
export const isCandidate = (row: OpenRow, settings: AutoReviewSettings, openPrs: readonly RawOpenPr[]): boolean =>
  !openPrs.some((pr) => pr.number === row.number && isDependabot(pr)) && ((settings.others && isOthersCandidate(row)) || (settings.own && isOwnCandidate(row)))

// why the scheduler starts no sweep for now, which the view shows so the owner can see scheduled sweeps stopped: one waits for input, or two have failed since the last that ended done. A sweep in flight or a new one queued is no hold
export const sweepHoldOf = (sweeps: readonly AutoSweep[]): 'needsInput' | 'failedTwice' | null => {
  if (sweeps.some((entry) => entry.origin === 'auto' && entry.status === 'needsInput' && !sweepSettled(entry, sweeps))) return 'needsInput'
  return sweepFailures(sweeps) >= 2 ? 'failedTwice' : null
}

// the check before a queued run starts: a PR that left the open list closed and is dropped, and one still there, an own draft included, runs and records the head it is at now, which may have moved. It moves that one run to the new head and asks for no other, so it never gives a PR a second live run. A queued self-review whose PR has since been marked ready no longer qualifies and is dropped as ready, a queued review of a human's PR in Others that has since been converted to a draft is dropped as draft, since Others' Drafts never qualify, and a queued review of a human's PR in Others that is no longer the viewer's turn by request and review (isViewersTurn: not requested of the viewer's login, and never reviewed by them or reviewed at its head) is dropped as notRequested, as when the request it was queued on is removed before it starts; neither is a start tried. A Re-review, commits since the viewer's latest review, still starts whatever was requested, and nothing else in its group is read again here: a PR that took conflicts or a change request while it waited starts as before. A bot's PR, Dependabot's included, and the viewer's own are not read by that rule, as otherGroup does not read it for them. A run already started is not recalled
export type Recheck = { action: 'start', headSha: string | null } | { action: 'drop', note: 'closed' | 'ready' | 'draft' | 'notRequested' }

export const recheckQueued = (item: QueueItem, openPrs: readonly RawOpenPr[], config: Config): Recheck => {
  if (item.kind === 'dependabot') return { action: 'start', headSha: null }
  const pr = openPrs.find((candidate) => candidate.number === item.number)
  if (pr === undefined) return { action: 'drop', note: 'closed' }
  if (item.kind === 'own' && !pr.isDraft) return { action: 'drop', note: 'ready' }
  const human = !isMine(pr, config) && !isBotLogin(pr.author?.login, config) && !isDependabot(pr)
  if (item.kind === 'others' && human && pr.isDraft) return { action: 'drop', note: 'draft' }
  if (item.kind === 'others' && human && !isViewersTurn(pr, config.viewer)) return { action: 'drop', note: 'notRequested' }
  return { action: 'start', headSha: pr.headRefOid }
}

// the daily limit and the slots a tick may fill

// auto runs and sweeps that started on ms's local day, each attempt once; manual ones, queued ones, skipped ones, and any that never started never count
export const startedToday = (runs: readonly AutoRun[], sweeps: readonly AutoSweep[], ms: number, timeZone: string): number => {
  const from = startOfDay(ms, timeZone)
  const to = startOfDate(addDays(localDateOf(ms, timeZone), 1), timeZone)
  return [...runs, ...sweeps].filter((entry) => {
    if (entry.origin !== 'auto' || !hasStarted(entry)) return false
    const at = Date.parse(entry.startedAt ?? '')
    return at >= from && at < to
  }).length
}

export type StartBudgetInput = {
  concurrency: number
  // scheduled runs and sweeps in flight now
  inFlight: number
  dailyLimit: number
  startedToday: number
  // the review cap's room, as the launcher answers it
  capRoom: number
}

// how many queued runs may start now; at the daily limit the tick skips as dailyLimit. A daily limit of 0 means no limit: no daily bound, and no skip, while concurrency and the cap's room still apply
export const startBudget = (input: StartBudgetInput): { count: number, skip: 'dailyLimit' | null } => {
  const unlimited = input.dailyLimit === 0
  if (!unlimited && input.startedToday >= input.dailyLimit) return { count: 0, skip: 'dailyLimit' }
  return { count: Math.max(0, Math.min(input.concurrency - input.inFlight, unlimited ? Infinity : input.dailyLimit - input.startedToday, input.capRoom)), skip: null }
}

// the worktree sweep (section 10, Worktrees)

export type WorktreeKind = 'run' | 'sweep'
export type WorktreeEntry = { path: string, kind: WorktreeKind, id: number }

const trimSlashes = (path: string): string => path.length > 1 ? path.replace(/\/+$/, '') : path

// the worktree Pit View makes for a run or a scheduled sweep: run-<id> or sweep-<id>, directly inside its folder
export const worktreePath = (dir: string, kind: WorktreeKind, id: number): string => `${trimSlashes(dir)}/${kind}-${id}`

// the paths in `git worktree list --porcelain`
export const parseWorktreeList = (porcelain: string): string[] =>
  porcelain.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length))

const worktreeName = /^(run|sweep)-(\d+)$/

export type OrphanInput = {
  // the repository in effect, the only one openPrs describes
  repo: string
  // the paths git lists, which are resolved
  listed: readonly string[]
  // Pit View's worktrees folder, resolved the same way, because git lists resolved paths
  dir: string
  runs: readonly AutoRun[]
  sweeps: readonly AutoSweep[]
  // every open PR in the cache, which shows whether a PR closed or moved on; null until a listing has completed (the cache was just built, or rebuilt, and its runs were kept), when neither can be told
  openPrs: readonly RawOpenPr[] | null
}

// a needsInput or failed run of the repository in effect waits for the owner until it is settled: a newer run of its own repository has started for the PR, the PR closed or got a new head, or the caller knows its session ended
const runSettled = (record: AutoRun, runs: readonly AutoRun[], openPrs: readonly RawOpenPr[] | null): boolean => {
  if (record.settled === true || runs.some((other) => other.repo === record.repo && other.number === record.number && other.id > record.id && hasStarted(other))) return true
  if (openPrs === null) return false
  const pr = openPrs.find((candidate) => candidate.number === record.number)
  return pr === undefined || (record.headOid !== null && !sameHead(pr.headRefOid, record.headOid))
}

const worktreeKept = (entry: WorktreeEntry, { repo, runs, sweeps, openPrs }: OrphanInput): boolean => {
  const record = entry.kind === 'run' ? runs.find((candidate) => candidate.id === entry.id) : sweeps.find((candidate) => candidate.id === entry.id)
  if (record === undefined) return false
  if (record.status === 'queued' || record.status === 'running') return true
  if (record.status !== 'needsInput' && record.status !== 'failed') return false
  // the open list says nothing about another repository's PRs, so a waiting row of one stays, and the absence of its number from that list is never read as its PR having closed
  if (record.repo !== repo) return true
  if (entry.kind === 'sweep') return !sweepSettled(record, sweeps)
  return !runSettled(record as AutoRun, runs, openPrs)
}

// which of git's listed worktrees the sweep removes and which it leaves. Only entries directly inside the folder and named run-<digits> or sweep-<digits> exactly are looked at; anything else is not in either list, and the caller never removes it
export const selectOrphanWorktrees = (input: OrphanInput): { remove: WorktreeEntry[], keep: WorktreeEntry[] } => {
  const dir = trimSlashes(input.dir)
  const remove: WorktreeEntry[] = []
  const keep: WorktreeEntry[] = []
  for (const path of input.listed) {
    if (dirname(path) !== dir) continue
    const match = worktreeName.exec(basename(path))
    if (match === null) continue
    const entry: WorktreeEntry = { path, kind: match[1] === 'run' ? 'run' : 'sweep', id: Number(match[2]) }
    ;(worktreeKept(entry, input) ? keep : remove).push(entry)
  }
  return { remove, keep }
}

// an agent session as far as the cleanup reads it: its id, where it started as an absolute path, and its last activity
export type SessionUse = { sessionId: string, cwd: string | null, lastAt: string | null }

// whether no one has used an ended run's or sweep's worktree for that many days, from the later of its finish and its last session's activity (section 10, Worktrees, Unused worktrees). paths are the worktree's spellings, as recorded and as git resolves it; a session counts as its use when it is the run's own or started in the worktree, as a fork of it there does. An end or an activity whose time cannot be read leaves it in use
export const isWorktreeUnused = (ended: { finishedAt: string | null, sessionId: string | null }, paths: readonly string[], sessions: readonly SessionUse[], days: number, nowMs: number): boolean => {
  const uses = sessions.filter(({ sessionId, cwd }) => sessionId === ended.sessionId || (cwd !== null && paths.some((path) => cwd === path || cwd.startsWith(`${path}/`))))
  return [ended.finishedAt, ...uses.map((use) => use.lastAt)].every((at) => at !== null && nowMs - Date.parse(at) >= days * day)
}

// names in the folder that git no longer lists, for the popover; never deleted
export const unlistedDirectories = (names: readonly string[], dir: string, listed: readonly string[]): string[] => {
  const folder = trimSlashes(dir)
  const known = new Set(listed.filter((path) => dirname(path) === folder).map((path) => basename(path)))
  return names.filter((name) => !known.has(name))
}

// the scheduler runtime

export type AutoReviewState = 'off' | 'idle' | 'running' | 'outsideHours' | 'blocked'

// what GET /api/view and the patches carry (section 10, In the UI)
export type AutoReviewView = {
  enabled: boolean
  state: AutoReviewState
  nextTickAt: string | null
  running: number
  queued: number
  startedToday: number
  lastTick: { at: string, state: TickState | null, skipReason: TickSkip | null, queued: number | null } | null
  posting: { others: boolean, dependabot: boolean }
  // why scheduled sweeps have stopped; null when they have not
  sweepHold: 'needsInput' | 'failedTwice' | null
  // Pit View's worktrees left in place, written with ~, and the names in its folder that git no longer lists
  worktrees: { kept: string[], unlisted: string[] }
}

export type SchedulerOptions = {
  cache: Cache
  gh: Gh
  git: Runner
  fs: LauncherFs
  clock: Clock
  timers: Timers
  timeZone: string
  // the config in effect, viewer resolved
  config: () => Config
  home: string
  stateDir: string
  poller: Pick<Poller, 'refresh' | 'idle' | 'openRows' | 'autoReviewChanged'>
  launcher: Launcher
  sweepLauncher: Launcher<Sweep>
  log?: (line: string) => void
  // stored reports are imported before each tick; a failed import prevents the guard deciding from an incomplete table
  storedReviews: StoredReviews
  // the repository's agent sessions as they are now, which say whether a kept worktree has been used since its run ended; it throws when they cannot be read. When it does, or is left out, no worktree is removed as unused
  sessionUses?: (repo: string) => Promise<readonly SessionUse[]>
  // how long a fetch that failed waits before its one more try
  fetchRetryMs?: number
  // the auto-review log: every decision below is written to it, and it decides nothing; none is written when left out
  autoLog?: AutoReviewLog
}

export type Scheduler = {
  // the sweep at server startup, in the background, and the timers: the next tick's, and the daily sweep's while the config has the cleanup of unused worktrees in effect; no GitHub call
  start: () => void
  // Run now: the tick it started or joined, or null while auto-review is off
  runNow: () => { started: boolean, tick: number } | null
  // a saved config may have moved the next tick
  configChanged: () => void
  // a post in flight let go of its PR; goes on with the queue
  released: () => void
  // a run or a sweep started, stepped, or settled
  sessionChanged: (kind: WorktreeKind, session: Session) => void
  // a run or a sweep that the restart's recovery settled before this scheduler existed: its outcome goes in the log, once, and nothing else is done with it
  recovered: (kind: WorktreeKind, session: Session) => void
  view: () => AutoReviewView | null
  // how many sessions' last statuses it keeps, which stays bounded
  tracked: () => number
  // resolves once no tick, sweep, or worktree removal is in progress
  idle: () => Promise<void>
  // clears the timers; a tick in progress starts nothing more
  stop: () => void
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

const firstLine = (text: string): string => text.trim().split('\n')[0] ?? ''

// setTimeout takes no longer than this, so a longer wait is planned again when it ends
const longestTimer = 2 ** 31 - 1

// a cache younger than this is reused rather than fetched again
const reuseMs = 60_000

type StartOutcome = 'running' | 'queued' | 'failed' | 'dropped'

// a start step that sees this many starts fail ends: a fetch or a clone that failed for one is likely to fail for the next, and it is the next trigger that tries again
const failedStartsPerPass = 2

const blockedBy: readonly (TickSkip | null)[] = ['identityMismatch', 'githubUnreachable', 'noClone', 'dailyLimit']

// the skips that leave the login or the clone unvouched for, so nothing starts until a later tick vouches for them
const unvouched: readonly (TickSkip | null)[] = ['identityMismatch', 'githubUnreachable', 'noClone']

const isLive = (session: { status: RunStatus }): boolean => session.status === 'queued' || session.status === 'running'

// a launcher row's started_at holds the time it was queued until it starts, and keeps it when it never did, which a row with no process shows: the rules read null then
const startedAtOf = (session: Session): string | null => {
  if (session.status === 'queued') return null
  if (session.status === 'running') return session.startedAt
  return session.pid === null ? null : session.startedAt
}

export const toAutoRun = (run: Run, settled: ReadonlySet<number> = new Set()): AutoRun => {
  const result = run.result?.schema === 'pit-crew/review-result@1' ? run.result : null
  const postSlot = stepsOf(run).find((slot) => slot.step === 'post')?.state
  return {
    id: run.id,
    repo: run.repo,
    origin: run.origin,
    command: run.command,
    number: run.number,
    // a manual review's head comes from what it reviewed, and one with none does not supersede a stop
    headOid: run.headOid ?? result?.reviewed?.sha ?? null,
    status: run.status,
    startedAt: startedAtOf(run),
    posting: run.posting,
    postStarted: postSlot === 'started' || postSlot === 'done',
    posted: result?.posted != null,
    ghFailed: result?.notPostedReason === 'ghFailed',
    settled: settled.has(run.id),
  }
}

export const toAutoSweep = (sweep: Sweep, settled: ReadonlySet<number> = new Set()): AutoSweep => ({
  id: sweep.id,
  repo: sweep.repo,
  origin: sweep.origin,
  status: sweep.status,
  startedAt: startedAtOf(sweep),
  settled: settled.has(sweep.id),
})

// what the last sweep the scheduler ran that left a result said about each PR; read defensively, since its rows are checked only as a list
const lastSweepRowsOf = (sweeps: readonly Sweep[]): SweepMemoryRow[] | null => {
  const last = [...sweeps].filter((sweep) => sweep.origin === 'auto' && sweep.result?.schema === 'pit-crew/sweep-result@1').sort((a, b) => b.id - a.id)[0]
  if (last?.result?.schema !== 'pit-crew/sweep-result@1') return null
  return (last.result.rows as unknown[]).flatMap((row): SweepMemoryRow[] => {
    const { number, head } = (row ?? {}) as { number?: unknown, head?: unknown }
    return typeof number === 'number' && typeof head === 'string' ? [{ number, head }] : []
  })
}

const keptWord = 'worktreeKept'
const keptNote = (path: string): string => `${keptWord}: ${path}`
const withKept = (note: string | null, path: string): string => note === null || note === '' ? keptNote(path) : note.includes(keptNote(path)) ? note : `${note}; ${keptNote(path)}`
const withoutKept = (note: string | null): string | null => note?.replace(new RegExp(`(?:^|; )${keptWord}: .*$`), '') || null

export const createScheduler = (options: SchedulerOptions): Scheduler => {
  const { cache, gh, git, fs, clock, timers, timeZone, config, home, stateDir, poller, launcher, sweepLauncher } = options
  const log = options.log ?? (() => {})
  const storedReviews = options.storedReviews
  const fetchRetryMs = options.fetchRetryMs ?? 5000
  const folder = join(stateDir, 'worktrees')

  let stopped = false
  let armed: { at: number, handle: unknown } | null = null
  // when the window closes after the last tick it allows, so the log can date the closed window once it is seen closed
  let closesAt: number | null = null
  // whether the log holds a closed window not yet seen open again, so the reopening can end its stretch
  let closedSeen = false
  // whether auto-review has been on since the last off line, so a switch on and off again starts an off stretch of its own
  let onSince = false
  let ticking: { id: number, done: Promise<void> } | null = null
  // counts the ticks that have begun: a pass records it with the snapshot it takes, and a pass never acts on a snapshot older than the latest tick's beginning
  let tickEpoch = 0
  // what the last sweep found in the folder that git no longer lists
  let unlisted: string[] = []
  // waiting or failed sessions the last read of their folders found to have ended
  let settledRuns: ReadonlySet<number> = new Set()
  let settledSweeps: ReadonlySet<number> = new Set()
  // work in the background that idle waits for; sweeps go one at a time
  const pending = new Set<Promise<unknown>>()
  let sweeping: Promise<void> = Promise.resolve()
  const removing = new Map<string, Promise<void>>()
  // the rows the start step is starting now, and the last status seen of each row, so only a row that ends is a reason to start the next
  const ownStarts = new Set<string>()
  const statuses = new Map<string, RunStatus>()
  // the running rows whose log line has been written with the model their record names
  const modelled = new Set<string>()
  const statusLimit = 500

  const track = <T>(work: Promise<T>): Promise<T> => {
    const held = work.catch(() => {}).finally(() => pending.delete(held))
    pending.add(held)
    return work
  }

  const now = (): string => iso(clock.now())

  const announce = (): void => {
    try {
      poller.autoReviewChanged()
    } catch (error) {
      log(`auto-review: cannot announce its state: ${messageOf(error)}`)
    }
  }

  // work done for the auto-review log alone. The log decides nothing, so it can never change what the scheduler does: the work runs only when there is a log, and a failure of it is one line of the server's own log and no result. Any read of the cache or the launcher that only the log needs goes through here
  const forLog = <T>(work: () => T): T | undefined => {
    if (options.autoLog === undefined) return undefined
    try {
      return work()
    } catch (error) {
      log(`auto-review: cannot write the log: ${messageOf(error)}`)
      return undefined
    }
  }

  // a line in the auto-review log: nothing is built when there is no log, and whatever builds the line (a lookup in the cache included) runs inside the guard
  const logDecision = (entry: NewLogEntry | null | (() => NewLogEntry | null)): void => {
    forLog(() => {
      const line = typeof entry === 'function' ? entry() : entry
      if (line !== null) options.autoLog?.record(line)
    })
  }

  // the PR's title as the cache has it, for a line of the log only
  const titleOf = (repo: string, number: number | undefined): string | null =>
    number === undefined ? null : cache.readView(repo).open.find((row) => row.number === number)?.pr.title ?? null

  // what a scheduled run's or sweep's status says it did, with its PR's title
  const sessionLine = (kind: WorktreeKind, session: Session): NewLogEntry | null => {
    const entry = sessionEntry(kind, session)
    return entry === null ? null : { ...entry, title: titleOf(session.repo, (session as Partial<Run>).number) }
  }

  const cloneOf = (settings: Config): string | null => settings.cloneDir === undefined ? null : expandHome(settings.cloneDir, home)

  const engineOf = (kind: WorktreeKind): Launcher<Session> => (kind === 'run' ? launcher : sweepLauncher) as unknown as Launcher<Session>

  const rowOf = (kind: WorktreeKind, id: number): Session | null => kind === 'run' ? cache.getRun(id) : cache.getSweep(id)

  // the owner's session has ended when its folder holds a result it did not hold when the run settled, one no longer asking a question. This reads as settled only: it releases what the waiting run held and never changes the outcome recorded, since only the owner's re-read does that
  const sessionEnded = async (session: Session): Promise<boolean> => {
    // a run let go unproved may write its result before its process exits, so its result proves nothing until that process is known to be gone
    if (session.unprovedExit != null) return false
    const text = await fs.readFile(join(expandHome(session.dir, home), 'result.json')).catch(() => null)
    if (text === null) return false
    const parsed = parseResult(text)
    return parsed.ok && parsed.value.status !== 'needsInput' && JSON.stringify(parsed.value) !== JSON.stringify(session.result)
  }

  const readSettled = async (): Promise<void> => {
    const waiting = (session: Session): boolean => session.origin === 'auto' && (session.status === 'needsInput' || session.status === 'failed')
    const ended = async (sessions: readonly Session[]): Promise<Set<number>> => {
      const answers = await Promise.all(sessions.filter(waiting).map(async (session) => [session.id, await sessionEnded(session)] as const))
      return new Set(answers.flatMap(([id, answer]) => answer ? [id] : []))
    }
    settledRuns = await ended(cache.allRuns())
    settledSweeps = await ended(cache.allSweeps())
  }

  // never with --force: a worktree that refuses holds something unexpected, so it stays, and the row says so. Each path has one removal at a time
  const remove = (kind: WorktreeKind, id: number, path: string): Promise<void> => {
    // git does not refuse a directory a live process works in, so the worktree of a run let go unproved waits, whatever else settled it, for the first sweep after its process is known to be gone
    if (rowOf(kind, id)?.unprovedExit != null) return Promise.resolve()
    const key = `${kind}-${id}`
    const running = removing.get(key)
    if (running !== undefined) return running
    const job = (async (): Promise<void> => {
      const clone = cloneOf(config())
      if (clone === null) return
      const before = rowOf(kind, id)
      const answer = await git(['-C', clone, 'worktree', 'remove', path], { env: gitConfigEnv(before?.command ?? sweepCommand) })
      if (stopped) return
      // git no longer knowing the path means it is already gone
      const gone = answer.code === 0 || answer.stderr.includes('is not a working tree')
      const row = rowOf(kind, id)
      if (!gone) log(`auto-review: left ${tildePath(path, home)} in place: ${firstLine(answer.stderr)}`)
      if (row === null) return
      if (gone) {
        if (row.status === 'needsInput' || row.status === 'failed') await engineOf(kind).resumeInClone(id)
        if (!stopped) engineOf(kind).annotate(id, { worktree: null, note: withoutKept(row.note) })
        return
      }
      const note = withKept(row.note, row.worktree ?? tildePath(path, home))
      if (note !== row.note) engineOf(kind).annotate(id, { note })
    })().catch((error: unknown) => log(`auto-review: cannot remove ${tildePath(path, home)}: ${messageOf(error)}`)).finally(() => removing.delete(key))
    removing.set(key, job)
    return track(job)
  }

  // the owner's setting for unused worktrees while it is in effect: null when the key is absent, or when it leaves the time auto-review is off out
  const unusedPolicy = (): UnusedWorktrees | null => {
    const { autoReview, autoReviewUnusedWorktrees: policy } = config()
    return policy !== undefined && (policy.whenOff || autoReview?.enabled === true) ? policy : null
  }

  // whether a kept worktree's run or sweep failed and no one has used it since for long enough to go. The sessions are read only for one whose finish is that long past, and the setting, its row, its repository, and its queue again after them, with no other read between that and the removal, so a run queued, a re-read, or a save meanwhile is seen
  const isUnused = async (entry: WorktreeEntry): Promise<boolean> => {
    const unusedWith = (sessions: readonly SessionUse[]): boolean => {
      const policy = unusedPolicy()
      const row = rowOf(entry.kind, entry.id)
      // one that waits for input is never touched for its age
      if (policy === null || row?.status !== 'failed' || row.repo !== config().repo) return false
      // a newer one that waits to start settles this one once it does, and until then this one is left as it is
      const waiting: readonly Session[] = entry.kind === 'run' ? cache.queuedRuns().filter((run) => run.number === (row as Run).number) : cache.queuedSweeps()
      if (waiting.some((other) => other.repo === row.repo && other.id > row.id)) return false
      const paths = row.worktree === null ? [entry.path] : [entry.path, expandHome(row.worktree, home)]
      return isWorktreeUnused(row, paths, sessions, policy.days, clock.now())
    }
    if (options.sessionUses === undefined || !unusedWith([])) return false
    try {
      const sessions = await options.sessionUses(config().repo)
      return !stopped && unusedWith(sessions)
    } catch (error) {
      log(`auto-review: left ${tildePath(entry.path, home)} in place: cannot tell whether its session was resumed: ${messageOf(error)}`)
      return false
    }
  }

  // the sweep (section 10, Worktrees): only what git lists directly inside the folder, by its record, and never a GitHub call
  const sweepOnce = async (): Promise<void> => {
    const settings = config()
    const clone = cloneOf(settings)
    if (clone === null) {
      unlisted = []
      return
    }
    const listing = await git(['-C', clone, 'worktree', 'list', '--porcelain'])
    if (listing.code !== 0) {
      log(`auto-review: cannot list the worktrees of ${settings.cloneDir}: ${firstLine(listing.stderr)}`)
      return
    }
    // git lists resolved paths, so the folder is compared resolved
    const dir = await fs.realpath(folder).catch(() => folder)
    await readSettled()
    const runs = cache.allRuns()
    const sweeps = cache.allSweeps()
    const cached = cache.readView(settings.repo)
    const { remove: doomed, keep } = selectOrphanWorktrees({
      repo: settings.repo,
      listed: parseWorktreeList(listing.stdout),
      dir,
      runs: runs.map((run) => toAutoRun(run, settledRuns)),
      sweeps: sweeps.map((sweep) => toAutoSweep(sweep, settledSweeps)),
      // until a listing has completed the open list cannot say a PR closed or moved on
      openPrs: cached.lastSuccessAt === null ? null : cached.open.map((row) => row.pr),
    })
    for (const entry of doomed) {
      if (stopped) return
      await remove(entry.kind, entry.id, entry.path)
    }
    for (const entry of keep) {
      if (stopped) return
      if (await isUnused(entry)) await remove(entry.kind, entry.id, entry.path)
    }
    if (stopped) return
    const pruned = await git(['-C', clone, 'worktree', 'prune'])
    if (pruned.code !== 0) log(`auto-review: cannot prune worktree metadata: ${firstLine(pruned.stderr)}`)
    const relisted = await git(['-C', clone, 'worktree', 'list', '--porcelain'])
    if (relisted.code !== 0 || stopped) return
    const listed = parseWorktreeList(relisted.stdout)
    const names = await fs.list(folder)
    if (stopped) return
    // a daily sweep may overlap a start, whose worktree git may list only after it was asked, so a live row's folder is never reported
    const liveNames = new Set([...cache.allRuns().filter(isLive).map((run) => `run-${run.id}`), ...cache.allSweeps().filter(isLive).map((sweep) => `sweep-${sweep.id}`)])
    unlisted = unlistedDirectories(names, dir, listed).filter((name) => !liveNames.has(name))
    // a row whose worktree git no longer lists has none, whatever took it
    const known = new Set(listed.filter((path) => dirname(path) === dir).map((path) => basename(path)))
    const forget = async (kind: WorktreeKind, session: Session): Promise<void> => {
      if (session.worktree === null || isLive(session) || session.repo !== settings.repo || known.has(`${kind}-${session.id}`)) return
      if (session.status === 'needsInput' || session.status === 'failed') await engineOf(kind).resumeInClone(session.id)
      engineOf(kind).annotate(session.id, { worktree: null, note: withoutKept(session.note) })
    }
    for (const run of cache.allRuns()) await forget('run', run)
    for (const sweep of cache.allSweeps()) await forget('sweep', sweep)
  }

  const sweepWorktrees = (): Promise<void> => {
    sweeping = sweeping.then(sweepOnce).catch((error: unknown) => log(`auto-review: the worktree sweep failed: ${messageOf(error)}`)).finally(announce)
    return track(sweeping)
  }

  // the regular cleanup's own clock: the same sweep once a day while the setting for unused worktrees is in effect, inside auto-review's hours or not, since a tick is what sweeps otherwise. Each plan arms it once, or clears it when the setting goes
  let cleanupTimer: unknown = null
  const clearCleanup = (): void => {
    if (cleanupTimer !== null) timers.clear(cleanupTimer)
    cleanupTimer = null
  }
  const keepCleanup = (): void => {
    if (stopped || unusedPolicy() === null) return clearCleanup()
    if (cleanupTimer !== null) return
    cleanupTimer = timers.set(() => {
      cleanupTimer = null
      if (stopped || unusedPolicy() === null) return
      void sweepWorktrees()
      keepCleanup()
    }, day)
  }

  // the worktree a run starts in: the slot is already held, so the fetch and the add happen with the cap as it will be
  const fetchOrigin = async (clone: string, env: Readonly<Record<string, string>>): Promise<void> => {
    const fetchOnce = () => git(['-C', clone, 'fetch', 'origin'], { env })
    let answer = await fetchOnce()
    if (answer.code === 0) return
    // one that lost a race fails while leaving the refs right, and the next succeeds
    await new Promise<void>((resume) => timers.set(resume, fetchRetryMs))
    if (stopped) throw new Error('the server is stopping')
    answer = await fetchOnce()
    if (answer.code !== 0) throw new Error(`git fetch failed: ${firstLine(answer.stderr)}`)
  }

  const prepare = (kind: WorktreeKind, repo: string) => async (session: Session): Promise<string> => {
    const settings = config()
    const clone = cloneOf(settings)
    if (clone === null) throw new Error('cloneDir is not set')
    const branch = cache.readView(repo).defaultBranch
    if (branch === null) throw new Error(`no default branch is cached for ${repo}`)
    await fs.mkdir(folder)
    const env = gitConfigEnv(session.command)
    await fetchOrigin(clone, env)
    if (stopped) throw new Error('the server is stopping')
    const path = worktreePath(folder, kind, session.id)
    const answer = await git(['-C', clone, 'worktree', 'add', '--detach', path, `origin/${branch}`], { env })
    if (answer.code !== 0) throw new Error(`git worktree add failed: ${firstLine(answer.stderr)}`)
    return path
  }

  // a review of a human's PR, or the viewer's own, is a tandem; --tandem goes before --no-post, as a manual start's does, and --check-comments is never added
  const othersArgs = (number: number, noPost: boolean, tandem: boolean): string[] => [String(number), ...(tandem ? ['--tandem'] : []), ...(noPost ? ['--no-post'] : [])]

  const sweepArgsNow = (repo: string, settings: AutoReviewSettings): string[] => [...(sweepRequest(repo).args), ...(settings.post.dependabot ? [] : ['--no-post'])]

  // what each PR's run is built with is decided here alone, from the settings in effect: a run of the viewer's own PR always takes --no-post, and any other takes it unless post.others is on. A switch turned off after this is the launcher's to catch, at the spawn
  const runArgs = (pr: RawOpenPr | undefined, number: number, reason: QueueReason | null, settings: Config): string[] => {
    const own = reason === 'selfReview' || (pr !== undefined && isMine(pr, settings))
    return othersArgs(number, own || settings.autoReview?.post.others !== true, pr === undefined || !isDependabot(pr))
  }

  // what a queued or preparing row shows of the standing instructions, as last read here. A scheduled start has no confirmation, so it never has special instructions or a way to omit the standing ones. It decides nothing about the process: the launcher reads the standing instructions again at the spawn and settles the row, as it does for a posting switch. A sweep's arguments never come through here, and a command that reads no such file, as a Dependabot review, passes unchanged
  const underStandingText = (request: StartRequest, settings: Config): StartRequest =>
    takesExtraInstructions(request.command) ? withExtraInstructions(request, reviewInstructions(settings.extraReviewInstructions, '')) : request

  const queueItems = (items: readonly QueueItem[], tick: number, settings: Config, auto: AutoReviewSettings, clone: string, open: readonly RawOpenPr[]): number => {
    let refused = 0
    for (const item of items) {
      if (item.kind === 'dependabot') {
        const args = sweepArgsNow(settings.repo, auto)
        const sweep = sweepLauncher.queueScheduled({ ...sweepRequest(settings.repo), args }, clone, { tick, reason: 'dependabot', headOid: null, posting: mayPost(sweepCommand, args) })
        logDecision({ repo: settings.repo, lane: 'sweep', decision: 'queued', reason: 'dependabot', run: { kind: 'sweep', id: sweep.id }, tick, at: sweep.queuedAt ?? now() })
        continue
      }
      const pr = open.find((candidate) => candidate.number === item.number)
      if (pr === undefined) continue
      const args = runArgs(pr, item.number, item.reason, settings)
      // a review in tandem's row runs on its consolidator's runner, and its reviewers on the Human auto-review pair; a Dependabot review runs on Claude, whatever runner is configured
      const runner = isTandemRun(args) ? resolveModels(settings.models).slots.consolidator.runner : 'claude'
      const request = underStandingText({ repo: settings.repo, number: item.number, command: 'review-pr', args, label: defaultRun(pr, settings).label, runner }, settings)
      // a post in flight for the PR refuses the row; nothing is lost, since the next tick derives what to queue from the board again and finds the PR as it then stands
      try {
        const run = launcher.queueScheduled(request, clone, { tick, reason: item.reason, headOid: item.headSha, posting: mayPost('review-pr', args) })
        logDecision({ repo: settings.repo, lane: 'pr', number: item.number, title: pr.title, decision: item.retry ? 'retried' : 'queued', reason: item.reason, head: item.headSha, run: { kind: 'run', id: run.id }, tick, at: run.queuedAt ?? now() })
      } catch (error) {
        if (!(error instanceof LaunchError) || error.code !== 'busy') throw error
        refused += 1
        log(`auto-review: #${item.number} not queued: ${error.message}`)
        // the next tick finds the PR again, and says the same: one line for the stretch
        logDecision({ repo: settings.repo, lane: 'pr', number: item.number, title: pr.title, decision: 'skipped', reason: 'postInFlight', head: item.headSha, tick, at: now() })
      }
    }
    return items.length - refused
  }

  // the note a PR left for the owner carries, on its newest failed run, ahead of how that run failed; written once
  const leaveNote = <T extends Session>(engine: Launcher<T>, failures: readonly T[], word: string): T | undefined => {
    const newest = [...failures].sort((a, b) => b.id - a.id)[0]
    if (newest === undefined || newest.note?.startsWith(word) === true) return newest
    engine.annotate(newest.id, { note: newest.note === null || newest.note === '' ? word : `${word}: ${newest.note}` })
    return newest
  }

  const records = (repo: string): { runs: Run[], sweeps: Sweep[], autoRuns: AutoRun[], autoSweeps: AutoSweep[] } => {
    const runs = cache.allRuns().filter((run) => run.repo === repo)
    const sweeps = cache.allSweeps().filter((sweep) => sweep.repo === repo)
    return { runs, sweeps, autoRuns: runs.map((run) => toAutoRun(run, settledRuns)), autoSweeps: sweeps.map((sweep) => toAutoSweep(sweep, settledSweeps)) }
  }

  const inFlight = (): number => [...cache.runningRuns(), ...cache.runningSweeps()].filter((session) => session.origin === 'auto').length

  // one queued row started as the settings now say, or dropped; what became of it decides whether the pass goes on (startQueued)
  const startRun = async (run: Run, settings: Config, open: readonly RawOpenPr[]): Promise<StartOutcome> => {
    const recheck = recheckQueued({ kind: run.reason === 'selfReview' ? 'own' : 'others', number: run.number, reason: 'new', retry: false, headSha: run.headOid ?? '' }, open, settings)
    if (recheck.action === 'drop') {
      launcher.skipQueued(run.id, recheck.note)
      return 'dropped'
    }
    const pr = open.find((candidate) => candidate.number === run.number)
    const args = runArgs(pr, run.number, run.reason, settings)
    const request = underStandingText({ repo: run.repo, number: run.number, command: run.command, args, label: run.label, runner: run.runner }, settings)
    const started = await launcher.startScheduled(run.id, request, { args: request.args, extraInstructions: request.extraInstructions ?? null, posting: mayPost(run.command, args), headOid: recheck.headSha }, prepare('run', run.repo))
    return await afterStart('run', started)
  }

  const startSweep = async (sweep: Sweep, settings: Config, auto: AutoReviewSettings): Promise<StartOutcome> => {
    const args = sweepArgsNow(sweep.repo, auto)
    const request: StartRequest = { ...sweepRequest(settings.repo, sweep.runner), args }
    const started = await sweepLauncher.startScheduled(sweep.id, request, { args, posting: mayPost(sweep.command, args) }, prepare('sweep', sweep.repo))
    return await afterStart('sweep', started)
  }

  // a start the cap took back at the last moment, or one whose auto-review or opt-in was turned off during it, leaves its row queued with a fresh worktree, which goes, since it starts over when it next fits; a tandem refused at the spawn for its pair leaves its row failed with a worktree no process ever used, which goes too. What the row is now says how the pass goes on: running, it goes on; still queued, the cap or the login held it back, which holds for every row behind it, so the pass ends, or its opt-in is off, which holds for its own kind alone, so the pass goes on; failed, the row has left the line and counts toward the pass's bound; any other end (stopped by the owner) leaves the line and the pass goes on
  const afterStart = async (kind: WorktreeKind, session: Session | null): Promise<StartOutcome> => {
    if (session !== null && session.worktree !== null && (session.status === 'queued' || (session.status === 'failed' && session.note?.startsWith('tandemPair:') === true))) await remove(kind, session.id, expandHome(session.worktree, home))
    if (session?.status === 'running') return 'running'
    if (session?.status === 'queued') return 'queued'
    return session?.status === 'failed' ? 'failed' : 'dropped'
  }

  // the log's line for a queued row passed over because its opt-in is off
  const logOptedOut = (kind: WorktreeKind, row: Session): void => logDecision(() => {
    const pr = kind === 'run' ? row as Run : null
    return { repo: row.repo, lane: pr === null ? 'sweep' : 'pr', number: pr?.number ?? null, title: titleOf(row.repo, pr?.number), decision: 'skipped', reason: 'optedOut', head: pr?.headOid ?? null, run: { kind, id: row.id }, tick: row.tick, at: now() }
  })

  // whether the last tick's record forbids starting: it skipped as identityMismatch, githubUnreachable, or noClone, so nothing since has vouched for the login or the clone. A tick in flight has no skip recorded yet, so its own start step passes. A record that cannot be read does not block, as it does not keep the clock from going
  const blockedByLastTick = (repo: string): boolean => {
    try {
      const reason = cache.latestTick(repo)?.skipReason
      return reason !== undefined && unvouched.includes(reason)
    } catch (error) {
      log(`auto-review: cannot read the last tick: ${messageOf(error)}`)
      return false
    }
  }

  // the start step, run by a tick (as its last step) and by whatever frees room between ticks: as many as fit, one at a time, oldest first, each read afresh, since a save, the cap, and the clock may all move meanwhile. Answers whether the day's limit had been reached before any started
  const startQueued = async (repo: string, exempt: boolean): Promise<boolean> => {
    const budget = (auto: AutoReviewSettings): ReturnType<typeof startBudget> => {
      const { autoRuns, autoSweeps } = records(repo)
      return startBudget({
        concurrency: auto.concurrency,
        inFlight: inFlight(),
        dailyLimit: auto.dailyLimit,
        startedToday: startedToday(autoRuns, autoSweeps, clock.now(), timeZone),
        capRoom: launcher.queueing().review ? 0 : 1,
      })
    }
    const opening = config().autoReview
    if (opening === undefined || budget(opening).skip !== null) return opening !== undefined
    // until a listing has completed the open list cannot say a PR closed, so nothing is dropped or started on it
    const cached = cache.readView(repo)
    if (cached.lastSuccessAt === null) return false
    const open = cached.open.map((row) => row.pr)
    const epoch = tickEpoch
    const candidates: ({ kind: 'run', row: Run } | { kind: 'sweep', row: Sweep })[] = [
      ...cache.queuedRuns().filter((run) => run.origin === 'auto' && run.repo === repo).map((row) => ({ kind: 'run' as const, row })),
      ...cache.queuedSweeps().filter((sweep) => sweep.origin === 'auto' && sweep.repo === repo).map((row) => ({ kind: 'sweep' as const, row })),
    ]
    let failures = 0
    for (const candidate of candidates) {
      const settings = config()
      const auto = settings.autoReview
      if (stopped || auto === undefined || !auto.enabled || settings.repo !== repo) break
      // a tick began since this pass took its open list and candidates, so they are older than that tick's board check, whether or not the tick has since reached its start step, and the pass ends here. A tick still before its start step covers the rest with its own pass, or with the pass after it when it skips (the remembered trigger). A tick at its start step is waiting for this pass to end and then runs a fresh one. A tick that has ended leaves nothing waiting, so one more pass is asked for on a fresh snapshot
      if (tickEpoch !== epoch) {
        if (ticking === null) again = { repo, exempt: exempt || again?.exempt === true }
        else if (!startReached) kickWaiting = true
        break
      }
      // the one place the last tick's finding is checked, before every start whatever started the pass: while the last tick skipped as identityMismatch, githubUnreachable, or noClone, the login and the clone are unvouched for and nothing starts, and only the next tick clears the skip. A tick's own pass is not held by it, since the tick's own record has no skip until the tick ends
      if (blockedByLastTick(repo)) break
      // a pass that began while a tick is in flight but before its start step has not yet seen the login, the clone, or the board checked, and ends the same way
      if (ticking !== null && !startReached) {
        kickWaiting = true
        break
      }
      // an earlier start may have taken a while, and the owner may have stopped this row meanwhile: it is read afresh, and anything no longer queued is passed over untouched
      const row = candidate.kind === 'run' ? cache.getRun(candidate.row.id) : cache.getSweep(candidate.row.id)
      if (row?.status !== 'queued') continue
      // a run in flight when the window closes finishes, and nothing new starts until it reopens; Run now is the one tick exempt
      if (!exempt && !isActiveAt(auto.activeHours, clock.now(), timeZone)) break
      if (budget(auto).count === 0) break
      // one whose opt-in has been turned off since it was queued cannot start, so it is ahead of no one: it stays queued in its place, and the next that can start goes
      if (!optedIn(row.reason, auto)) {
        logOptedOut(candidate.kind, row)
        continue
      }
      // the row's own end is not a trigger for another pass: this one goes on, or stops, by itself
      const key = `${candidate.kind}-${row.id}`
      ownStarts.add(key)
      let outcome: StartOutcome
      try {
        outcome = candidate.kind === 'run' ? await startRun(row as Run, settings, open) : await startSweep(row as Sweep, settings, auto)
      } finally {
        ownStarts.delete(key)
      }
      if (outcome === 'queued') {
        // one put back because its own opt-in went off during its start is ahead of no one either, so the next goes; anything else that leaves a row queued holds for every row behind it. Auto-review turned off altogether ends the pass
        const after = config().autoReview
        if (after === undefined || !after.enabled || optedIn(row.reason, after)) break
        logOptedOut(candidate.kind, row)
        continue
      }
      if (outcome === 'failed') {
        failures += 1
        if (failures >= failedStartsPerPass) break
      }
    }
    return false
  }

  // the one start step at a time: a trigger that arrives while it works does not run beside it but asks for one more pass after it, so two triggers (a tick and a run's end) never try the same row together. A tick never takes its answer from a pass that began before it: it waits for the drain under way to end and runs its own, so its answer is that of a pass that began after its board check
  let draining: Promise<boolean> | null = null
  let again: { repo: string, exempt: boolean } | null = null
  const takeAgain = (): { repo: string, exempt: boolean } | null => {
    const asked = again
    again = null
    return asked
  }

  const drain = (repo: string, exempt: boolean): Promise<boolean> => {
    if (draining !== null) {
      again = { repo, exempt: exempt || again?.exempt === true }
      return draining
    }
    const job = (async (): Promise<boolean> => {
      // the answer is that of the pass that began with the first request; a pass coalesced after it only starts rows, and finding the limit reached by the starts before it is not the first request's answer
      let limited: boolean | null = null
      let want: { repo: string, exempt: boolean } | null = { repo, exempt }
      while (want !== null) {
        const reached = await startQueued(want.repo, want.exempt)
        limited ??= reached
        want = stopped ? null : takeAgain()
      }
      return limited === true
    })().finally(() => {
      draining = null
    })
    draining = job
    return job
  }

  const drainForTick = async (repo: string, exempt: boolean): Promise<boolean> => {
    while (draining !== null) await draining.catch(() => false)
    return await drain(repo, exempt)
  }

  // whether the tick in flight has reached its own start step, and whether a trigger arrived before it did
  let startReached = false
  let kickWaiting = false

  // the start step between ticks, for a scheduled run that ended, a save, or the cap's room opening: the same checks as a tick's, on the cache as the last board check left it, and nothing while the last completed tick found the login or the clone wrong, since that tick's checks are what says they are right. While a tick is in flight it has not yet checked the login, the clone, or the board, so a trigger waits for it: its own start step covers the trigger, and a tick that skips before reaching that step leaves one pass for after it ends. It runs a turn later, so the engine's own queue has taken the room it gives its waiting reviews first
  const kick = (): void => {
    if (stopped) return
    if (config().autoReview?.enabled !== true) return
    void track(Promise.resolve().then(async () => {
      const settings = config()
      if (stopped || settings.autoReview?.enabled !== true) return
      if (ticking !== null) {
        // past its checks the tick's start step is shared with this one; before them the trigger waits
        if (startReached) await drain(settings.repo, false)
        else kickWaiting = true
        return
      }
      await drain(settings.repo, false)
    }).catch((error: unknown) => log(`auto-review: cannot start the queue: ${messageOf(error)}`)))
  }

  const runTick = async (tick: Tick, exempt: boolean): Promise<void> => {
    const { repo } = tick
    const finish = (changes: TickChanges, capFull = false): void => {
      if (stopped) return
      const row = cache.updateTick(tick.id, { ...changes, finishedAt: now() })
      const state = row.state
      if (state !== null) logDecision(() => tickEntry(row, { ...row, state }, capFull))
    }
    const skip = (skipReason: TickSkip, changes: TickChanges = {}): void => finish({ ...changes, state: 'skipped', skipReason })
    const first = config()
    // the log keeps its days; pruned here, on the tick, and never by a read
    try {
      options.autoLog?.prune(logDaysOf(first))
    } catch (error) {
      log(`auto-review: cannot prune the log: ${messageOf(error)}`)
    }
    // the commands post as whichever account gh uses
    let login = ''
    try {
      login = await fetchViewerLogin(gh)
    } catch (error) {
      log(`auto-review: cannot confirm which account gh uses: ${messageOf(error)}`)
      // a lookup that could not reach GitHub says nothing about the login, so it is told apart from a mismatch; any other failure (gh missing, signed out, or answering oddly) leaves the login unconfirmed and skips as a mismatch, as before. Both block starts alike
      return skip(error instanceof GhError && (error.kind === 'network' || error.kind === 'timeout') ? 'githubUnreachable' : 'identityMismatch')
    }
    if (stopped) return
    if (login.toLowerCase() !== first.viewer.toLowerCase()) return skip('identityMismatch')
    const clone = cloneOf(first)
    if (clone === null) return skip('noClone')
    const remotes = await git(['-C', clone, 'remote', '-v']).catch((error: unknown) => {
      log(`auto-review: cannot run git: ${messageOf(error)}`)
      return null
    })
    if (stopped) return
    if (remotes === null || remotes.code !== 0 || !remoteNamesRepo(remotes.stdout, repo)) return skip('noClone')
    await sweepWorktrees()
    if (stopped) return
    // joins a running cycle, reuses a recent success, or starts one
    const recent = (): boolean => {
      const at = cache.readView(repo).lastSuccessAt
      return at !== null && clock.now() - Date.parse(at) <= reuseMs
    }
    let cycle: number | null = null
    if (cache.runningCycle() !== null || !recent()) {
      cycle = poller.refresh('autoReview').cycle
      if (cycle === null) return skip('fetchFailed')
      await poller.idle()
      if (stopped) return
      if (cache.latestCycle(repo)?.state !== 'finished') return skip('fetchFailed', { cycle })
    }
    const settings = config()
    const auto = settings.autoReview
    // a save during the fetch can have turned it off, or left this repository
    if (auto === undefined || !auto.enabled || settings.repo !== repo) return skip('interrupted', { cycle })
    const cached = cache.readView(repo)
    const open = cached.open.map((row) => row.pr)
    let reports: ReadonlyMap<number, readonly StoredReview[]>
    try {
      await storedReviews.importFiles()
      reports = storedReviews.reviews(repo)
    } catch (error) {
      log(`auto-review: cannot import reports: ${messageOf(error)}`)
      return skip('fetchFailed', { cycle })
    }
    if (stopped) return
    await readSettled()
    if (stopped) return
    const { runs, sweeps, autoRuns, autoSweeps } = records(repo)
    // a run of the PR the owner has in flight would refuse a start, and a queued row would hide it from the Agent cell
    const ownersRun = (number: number): boolean => launcher.busy({ repo, number }) && !autoRuns.some((run) => run.origin === 'auto' && run.number === number && isLive(run))
    const all = poller.openRows()
    // each PR is asked once, as before the log existed, and the log reuses the answer
    const ownerHeld = new Set(all.filter((row) => ownersRun(row.number)).map((row) => row.number))
    const rows = all.filter((row) => !ownerHeld.has(row.number))
    const queue = buildQueue({ rows, openPrs: open, settings: auto, reports, runs: autoRuns, sweeps: autoSweeps, lastSweepRows: lastSweepRowsOf(sweeps), viewer: settings.viewer })
    // what the tick left alone, each in the log with why
    const prLine = (number: number, reason: string, run: Run | undefined): NewLogEntry => {
      const pr = open.find((candidate) => candidate.number === number)
      return { repo, lane: 'pr', number, title: pr?.title ?? null, decision: 'skipped', reason, head: pr?.headRefOid ?? null, run: run === undefined ? null : { kind: 'run', id: run.id }, tick: tick.id, at: tick.startedAt }
    }
    for (const row of all) if (ownerHeld.has(row.number)) logDecision(() => isCandidate(row, auto, open) ? prLine(row.number, 'ownersRun', undefined) : null)
    // a PR skipped for an auto run still queued or running names that run, newest first, so the line can link to it
    const holding = (number: number): Run | undefined => [...runs].sort((a, b) => b.id - a.id).find((run) => run.origin === 'auto' && run.number === number && isLive(run))
    for (const left of queue.skipped) logDecision(prLine(left.number, left.reason, left.reason === 'inFlight' ? holding(left.number) : undefined))
    for (const left of queue.leftForOwner) {
      if (left.outcome === 'stopped') {
        logDecision(prLine(left.number, 'stoppedAtHead', undefined))
        continue
      }
      const head = open.find((pr) => pr.number === left.number)?.headRefOid
      const newest = leaveNote(launcher, runs.filter((run) => run.origin === 'auto' && run.number === left.number && run.status === 'failed' && sameHead(run.headOid, head)), left.outcome)
      logDecision(left.outcome === 'failedTwice' ? { ...prLine(left.number, '', newest), decision: 'failedTwice', reason: null } : prLine(left.number, 'postUnknown', newest))
    }
    if (queue.sweepFailedTwice) {
      const newest = leaveNote(sweepLauncher, sweeps.filter((sweep) => sweep.origin === 'auto' && sweep.status === 'failed'), 'failedTwice')
      if (newest !== undefined) logDecision({ repo, lane: 'sweep', decision: 'failedTwice', run: { kind: 'sweep', id: newest.id }, tick: tick.id, at: tick.startedAt })
    }
    const queued = queueItems(queue.items, tick.id, settings, auto, clone, open)
    const counts: TickChanges = { cycle, qualified: queue.qualified, alreadyCurrent: queue.alreadyCurrent, queued }
    announce()
    // the checks are done, so this step covers any trigger that waited for them
    startReached = true
    kickWaiting = false
    // for the log alone, and so read only when there is one and inside its guard: a cache that cannot be read here must not end the tick before the waiting runs start. The start step's own reads are the ones it made before the log existed
    const logWaiting = (): Set<string> => new Set([...cache.queuedRuns(), ...cache.queuedSweeps()].filter((row) => row.origin === 'auto' && row.repo === repo && optedIn(row.reason, auto)).map((row) => `${row.command}:${row.id}`))
    const before = forLog(logWaiting)
    const limited = await drainForTick(repo, exempt)
    if (limited) return skip('dailyLimit', counts)
    // runs were waiting and none of them got a start: the cap or the concurrency had no room
    const capFull = forLog(function capFullOf() {
      return before !== undefined && before.size > 0 && (launcher.queueing().review || inFlight() >= auto.concurrency) && [...logWaiting()].filter((key) => before.has(key)).length === before.size
    }) === true
    finish({ ...counts, state: 'ran' }, capFull)
  }

  const disarm = (): void => {
    if (armed !== null) timers.clear(armed.handle)
    armed = null
  }

  // the one timer, on no client's schedule: the next tick inside the window, one interval after the last began, or when the window next opens. A server start never ticks at once, since it makes no GitHub call, so a due time already past is one interval from now
  const plan = (): void => {
    disarm()
    if (stopped || ticking !== null) return
    const settings = config()
    const auto = settings.autoReview
    if (auto !== undefined) {
      const at = clock.now()
      if (auto.enabled) onSince = true
      // no tick runs while off or outside the window, so the log notes the stretch here, a closed window from when it closed; a repeat extends its line
      if (!auto.enabled) {
        logDecision({ repo: settings.repo, lane: 'tick', decision: 'skipped', reason: 'off', at: iso(at), fresh: onSince })
        onSince = false
        closedSeen = false
      } else if (!isActiveAt(auto.activeHours, at, timeZone)) {
        // first from when the window closed, if a tick saw it close, then to now
        if (closesAt !== null && closesAt <= at) logDecision({ repo: settings.repo, lane: 'tick', decision: 'skipped', reason: 'outsideHours', at: iso(closesAt) })
        logDecision({ repo: settings.repo, lane: 'tick', decision: 'skipped', reason: 'outsideHours', at: iso(at) })
        closedSeen = true
      } else noteReopened(settings.repo, auto, at)
      closesAt = null
      let due: number | null = null
      if (isActiveAt(auto.activeHours, at, timeZone)) {
        // a cache that cannot be read keeps the clock going, as a tick that has not happened yet
        let last: Tick | null = null
        try {
          last = cache.latestTick(settings.repo)
        } catch (error) {
          log(`auto-review: cannot read the last tick: ${messageOf(error)}`)
        }
        const interval = auto.intervalMinutes * minute
        const after = last === null ? at + interval : Date.parse(last.startedAt) + interval
        const next = after > at ? after : at + interval
        due = isActiveAt(auto.activeHours, next, timeZone) ? next : null
        if (due === null && auto.enabled) closesAt = windowClosesAt(auto.activeHours, at, next, timeZone)
      }
      const when = due ?? nextActiveStart(auto.activeHours, at, timeZone)
      if (when !== null) {
        const wanted = when
        armed = {
          at: wanted,
          handle: timers.set(() => {
            armed = null
            fire(wanted)
          }, Math.min(longestTimer, Math.max(0, wanted - at))),
        }
      }
    }
    keepDay()
    keepCleanup()
    announce()
  }

  // a new local day starts startedToday over and lifts a dailyLimit skip that no longer blocks, so while the config has autoReview one timer announces the view at each local midnight, and an open page gets the new day's count with no tick or run. The announce patches only a changed view; each plan arms the timer once, or clears it when autoReview goes
  let dayTimer: unknown = null
  const clearDay = (): void => {
    if (dayTimer !== null) timers.clear(dayTimer)
    dayTimer = null
  }
  const keepDay = (): void => {
    if (stopped || config().autoReview === undefined) return clearDay()
    if (dayTimer !== null) return
    const at = clock.now()
    const next = startOfDate(addDays(localDateOf(at, timeZone), 1), timeZone)
    dayTimer = timers.set(() => {
      dayTimer = null
      if (stopped) return
      // a wait cut short by the longest timer arms again for the same midnight
      if (clock.now() >= next) announce()
      keepDay()
    }, Math.min(longestTimer, Math.max(0, next - at)))
  }

  // the window is open again after a closed stretch: the stretch goes in the log, from when the window closed to now, before the tick that ends it
  const noteReopened = (repo: string, auto: AutoReviewSettings, at: number): void => {
    if (auto.enabled && closesAt !== null && closesAt <= at) {
      logDecision({ repo, lane: 'tick', decision: 'skipped', reason: 'outsideHours', at: iso(closesAt) })
      closesAt = null
      closedSeen = true
    }
    if (auto.enabled && closedSeen) logDecision({ repo, lane: 'tick', decision: 'skipped', reason: 'outsideHours', at: iso(at) })
    closedSeen = false
  }

  const fire = (wanted: number): void => {
    const settings = config()
    const auto = settings.autoReview
    if (auto !== undefined && isActiveAt(auto.activeHours, clock.now(), timeZone)) noteReopened(settings.repo, auto, clock.now())
    // only a due time reached, while on and inside the window, ticks; a wait cut short by the longest timer or a disabled clock plans again
    if (stopped || auto === undefined || !auto.enabled || clock.now() < wanted || !isActiveAt(auto.activeHours, clock.now(), timeZone)) return plan()
    try {
      begin(false)
    } catch (error) {
      // nothing a timer runs may throw; the next interval tries again
      log(`auto-review: cannot begin a tick: ${messageOf(error)}`)
      plan()
    }
  }

  const begin = (exempt: boolean): number => {
    disarm()
    const tick = cache.createTick(config().repo)
    const entry = { id: tick.id, done: Promise.resolve() }
    ticking = entry
    tickEpoch += 1
    startReached = false
    kickWaiting = false
    announce()
    entry.done = runTick(tick, exempt).catch((error: unknown) => {
      log(`auto-review: tick ${tick.id} failed: ${messageOf(error)}`)
      if (!stopped) {
        const row = cache.updateTick(tick.id, { finishedAt: now(), state: 'skipped', skipReason: 'interrupted' })
        logDecision(() => tickEntry(row, { ...row, state: 'skipped' }, false))
      }
    }).finally(() => {
      ticking = null
      startReached = false
      plan()
      // a trigger that came in before the tick's checks and found no start step to cover it gets its pass now, on what the tick recorded
      if (kickWaiting) {
        kickWaiting = false
        kick()
      }
    })
    return tick.id
  }

  const view = (): AutoReviewView | null => {
    const settings = config()
    const auto = settings.autoReview
    if (auto === undefined) return null
    const { runs, sweeps, autoRuns, autoSweeps } = records(settings.repo)
    const sessions: Session[] = [...runs, ...sweeps].filter((session) => session.origin === 'auto')
    const running = sessions.filter((session) => session.status === 'running').length
    const recorded = cache.latestTick(settings.repo)
    const at = clock.now()
    const started = startedToday(autoRuns, autoSweeps, at, timeZone)
    // a dailyLimit skip speaks for the limit as it stood at that tick: once the saved limit no longer blocks (it is 0, or the runs started today are below it), the skip is neither blocking nor the current status, so the view carries no last tick until the next one records its own; the recorded row is left as it was
    const last = recorded !== null && recorded.skipReason === 'dailyLimit' && (auto.dailyLimit === 0 || started < auto.dailyLimit) ? null : recorded
    let state: AutoReviewState = 'idle'
    if (!auto.enabled) state = 'off'
    else if (running > 0 || ticking !== null) state = 'running'
    else if (!isActiveAt(auto.activeHours, at, timeZone)) state = 'outsideHours'
    else if (last !== null && blockedBy.includes(last.skipReason)) state = 'blocked'
    return {
      enabled: auto.enabled,
      state,
      nextTickAt: auto.enabled && armed !== null ? iso(armed.at) : null,
      running,
      queued: sessions.filter((session) => session.status === 'queued').length,
      startedToday: started,
      lastTick: last === null ? null : { at: last.startedAt, state: last.state, skipReason: last.skipReason, queued: last.queued },
      posting: auto.post,
      sweepHold: sweepHoldOf(autoSweeps),
      worktrees: {
        kept: sessions.flatMap((session) => session.note?.includes(keptWord) === true && session.worktree !== null ? [session.worktree] : []),
        unlisted,
      },
    }
  }

  const sessionChanged = (kind: WorktreeKind, session: Session): void => {
    // only once its process is gone, which a settle has proved; a refusal is left for the next sweep
    if (session.origin === 'auto' && session.worktree !== null && (session.status === 'done' || session.status === 'stopped') && session.note?.includes(keptWord) !== true) {
      void remove(kind, session.id, expandHome(session.worktree, home))
    }
    announce()
    // a session that has just ended frees its place under the concurrency and the cap, and the queue goes on without waiting for a tick
    const key = `${kind}-${session.id}`
    const before = statuses.get(key)
    // a new status of a scheduled run is a line of the log; a step that changes no status is not, and a run's decision is written once
    // a running run's row names its model a moment after it is marked running, so the line written then is written again once the row has it; the log keeps one line and fills the model in
    const spawned = session.status === 'running' && (session as Partial<Run>).models != null
    if (before !== session.status || (spawned && !modelled.has(key))) logDecision(() => sessionLine(kind, session))
    if (spawned) modelled.add(key)
    else modelled.delete(key)
    statuses.delete(key)
    statuses.set(key, session.status)
    if (statuses.size > statusLimit) {
      // the oldest ended rows go first; a row that is still live keeps its place, since its end is what the map is for
      for (const [old, status] of statuses) {
        if (statuses.size <= statusLimit) break
        if (status !== 'queued' && status !== 'running') statuses.delete(old)
      }
    }
    if (!isLive(session) && (before === undefined || before === 'queued' || before === 'running') && !ownStarts.has(key)) kick()
  }

  return {
    start: () => {
      void sweepWorktrees()
      plan()
    },
    runNow: () => {
      if (ticking !== null) return { started: false, tick: ticking.id }
      if (config().autoReview?.enabled !== true) return null
      return { started: true, tick: begin(true) }
    },
    configChanged: () => {
      plan()
      kick()
    },
    // a post in flight let go of its PR: a queued row it held back can start now
    released: kick,
    sessionChanged,
    // the run's decision is written once, so a later change of the same row in sessionChanged finds it written
    recovered: (kind, session) => logDecision(() => sessionLine(kind, session)),
    view,
    tracked: () => statuses.size,
    idle: async () => {
      while (ticking !== null || pending.size > 0) await Promise.all([ticking?.done, ...pending])
    },
    stop: () => {
      stopped = true
      disarm()
      clearDay()
      clearCleanup()
    },
  }
}
