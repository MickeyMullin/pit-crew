// src/cache.ts
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite'
import { readExtraInstructions } from './config.ts'
import type { Clock, ExtraInstructions, RunRunner } from './config.ts'
import type { RequestModels, RunModels } from './models.ts'
import type { ClosedResult, GhErrorKind, OpenPage, RawOpenPr } from './github.ts'
import { readWorkflowsSnapshot, workflowsFormat } from './workflows.ts'
import type { WorkflowsSnapshot } from './workflows.ts'
import type { PostForm, RunResultJson, StepSlot } from './launcher.ts'
import type { ReportVerdict } from './reports.ts'

// why a run was queued (section 10 of DESIGN.md, What qualifies). The scheduler no longer gives `new`, since an unrequested PR the viewer never reviewed waits on its author and does not qualify; it stays for the runs and log lines recorded with it before that, which the log and the drawer still label
export type QueueReason = 'requested' | 'new' | 'pushed' | 'selfReview' | 'dependabot'

// bump on any schema change; an older cache file's GitHub tables are dropped and rebuilt, since they hold nothing GitHub cannot give back. runs and sweeps are the exception: they survive a rebuild, and a change to their columns needs a migration of its own (version 5 added runs.steps with ALTER TABLE). Version 6 added latestOpinionatedReviews to the open-PR query: a cached row written before it lacks the field, and the rebuild empties prs so no such row is derived. Version 7 added the sweeps table and changed no GitHub table. Version 10 added the database ids of timeline comments and reviews to the open-PR query, which the Last activity links read, so the GitHub tables are rebuilt again. Version 11 added runs.report_hash and runs.post_attempted_at, for Post it, and changed no GitHub table. Version 12 added the database id of the latest reviews to the open-PR query, which the Changes requested links read, so the GitHub tables are rebuilt again. Version 13 added GitHub's stack marker (stack and stackEntry) to the open-PR query, which the stack chip, the Review stack start, and the stack report lookup read in place of the base-branch guess, so the GitHub tables are rebuilt again. Version 14 added the ticks table and auto-review's columns on runs and sweeps (origin, tick, reason, queued_at, posting, and worktree on both, and head_oid on runs), changing no GitHub table; a row from before it reads as a manual run. Version 15 added runs.extra_instructions, the extra review instructions a run used and where they came from, and changed no GitHub table; a row from before it reads as having none. Version 16 added the workflow run's identity (databaseId, createdAt, and runAttempt, and the workflow's databaseId) to the check runs of the open-PR query, which the CI readings use to drop a superseded run, so the GitHub tables are rebuilt again. Version 17 added runs.models, the roles and models a run used, and changed no GitHub table; a row from before it reads as not recorded. Version 18 added sweeps.row_reports and sweeps.post_attempts, for the post button on a sweep's rows, and changed no GitHub table; a sweep from before it reads as having no row's report recorded and no post begun, so none of its rows is offered. Version 19 added the post_marks table, one mark per PR for a post from Pit View that was begun and whose outcome is not known, and changed no GitHub table. Version 20 added the posted_heads table, every head of a PR that a post is on record at, and changed no GitHub table; a cache from before it has its runs' and sweeps' posts carried forward: a post begun and never recorded marks its PR, and a post on record is on record at its heads, or marks its PR when a head it is about cannot be established. Version 21 added the description's last edit time and its latest edit's editor (lastEditedAt and userContentEdits) to the open-PR query, which the Waiting on author, Re-review, stage, and Last activity rules read, so the GitHub tables are rebuilt again and a row without them reads as no edit. Version 22 added runs.jumped, whether the owner started the run ahead of the queue with Start immediately (jump queue), and changed no GitHub table; a row from before it reads as not started that way. Version 23 added the notifications table, what reached the notifier in the days it keeps, and changed no GitHub table. Version 24 added the reports table, every review, self-review, and fix report Pit View has stored with the drafts of a tandem, and the report_sweeps table, when the weekly sweep of the reports ran, and changed no GitHub table. Version 25 added report_sweeps.repo, the repository each sweep swept, whose own last sweep decides when its next is due, and changed no GitHub table; a sweep from before it, which only a build of version 24 could have recorded, reads as no repository's, so each repository's next finished cycle sweeps. Version 25 also makes reports_by_closed again on (repo, pr_closed_at), since an earlier build of version 24 made it on pr_closed_at alone. Version 26 added the workflow_runs table, the Actions section's runs of the configured workflows, one snapshot per repository; it is a GitHub table, so a rebuild drops it with the others, but it changed none of them, so a cache at version 21 or later keeps them and only gains it, empty, which reads as nothing fetched until the next cycle. Version 27 added the PR's newest submitted reviews and newest plain comments (each comment without its body, keeping only the commit its Reviewed commit line names) to the open-PR query, which the viewer's posts are read from, so the GitHub tables are rebuilt again and a row without them reads as having none. Version 28 added runs.session_start, how a re-review's session started (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session), with ALTER TABLE, and changed no GitHub table; a row from before it reads as not recorded. Version 29 added the consolidations table, the consolidation record of each review in tandem the conductor ran, keyed to its reports by group, with consolidations_by_group and reports_by_group, the indexes the weekly sweep reads to delete a record with its reports, and changed no GitHub table; a cache from before it gains the table empty, which reads as no record. Version 30 added each submitted review's body to the open-PR query, read for its P3 findings and dropped, and keeps the P3 findings of each submitted review and plain comment (section 8 of DESIGN.md, Resolve P3s), so the GitHub tables are rebuilt again and a row without them reads as naming none. Version 31 added runs.post_form, the form a post from Pit View was begun as, and runs.mark_cleared, how the mark of a post of unknown outcome was last cleared (section 8 of DESIGN.md, Launching runs, Clearing the mark), with ALTER TABLE, and changed no GitHub table; a row from before it reads as neither recorded. Version 32 added runs.post_head, the PR's head the server read just before the write of a post from Pit View, which a refresh that finds that post on GitHub records as the head it went onto, with ALTER TABLE, and changed no GitHub table; a row from before it reads as not recorded. Version 33 added runs.key_warnings and sweeps.key_warnings, the warnings about Pit View's OpenRouter key a hermes run or sweep carries (section 8 of DESIGN.md, The OpenRouter key), with ALTER TABLE, and changed no GitHub table; a row from before it reads as carrying none. Version 34 added runs.unproved_exit and sweeps.unproved_exit, the process a run or a sweep was settled without proof of the end of (section 8 of DESIGN.md, Launching runs, Is this pid the run's), with ALTER TABLE, and changed no GitHub table; a row from before it reads as owing nothing
export const schemaVersion = 34

// the version that added posted_heads, from before which the migration carries the runs' and sweeps' posts forward
const postedHeadsVersion = 20

// the version from which reports_by_closed is on (repo, pr_closed_at); a cache from before it has the index made again
const reportsByClosedVersion = 25

// the last version that changed what the GitHub tables hold; a cache at this version or later keeps them through a bump, since a bump after it only adds tables
export const githubTablesVersion = 30

export class CacheError extends Error {
  override name = 'CacheError'
}

export type SnapshotKind = 'open-page' | 'closed'
// what started a cycle (section 3 of DESIGN.md, Runtime)
export type Trigger = 'active' | 'interval' | 'manual' | 'config' | 'autoReview'
export const triggers: readonly Trigger[] = ['active', 'interval', 'manual', 'config', 'autoReview']
export type CycleState = 'running' | 'finished' | 'failed'
// why a cycle failed: gh's own kinds, a server stopped mid-cycle, or a fault in Pit View itself
export type CycleErrorKind = GhErrorKind | 'interrupted' | 'internal'
export type RowState = 'current' | 'pending' | 'stale'
export type SectionState = RowState | 'loading'

export type Cycle = {
  id: number
  repo: string
  trigger: Trigger
  state: CycleState
  startedAt: string
  finishedAt: string | null
  error: string | null
  // null on success, and on failures recorded without a kind
  errorKind: CycleErrorKind | null
  pagesDone: number
  // distinct open PRs this cycle has written so far
  prsUpdated: number
  // null until the first open-PR page reports the total
  prsTotal: number | null
}

// error is set only when state is stale: the error of the cycle that failed to reach the row
export type RowFreshness = { state: RowState, fetchedAt: string, error: string | null }
export type SectionFreshness = { state: SectionState, fetchedAt: string | null, error: string | null }

export type CachedPr = {
  repo: string
  number: number
  // closed means it left the open list; the closed search reports what happened to it
  state: 'open' | 'closed'
  updatedAt: string
  headOid: string
  fetchedAt: string
  // the cycle that last fetched it
  cycle: number
  lastSeenAt: string
  pr: RawOpenPr
  freshness: RowFreshness
}

export type CachedClosed = { cycle: number, fetchedAt: string, result: ClosedResult }

// everything GET /api/view needs from the cache, read in one call
export type CachedView = {
  repo: string
  // the latest cycle for this repo, running or not; null before the first
  cycle: Cycle | null
  lastSuccessAt: string | null
  defaultBranch: string | null
  // open rows, most recently updated first
  open: CachedPr[]
  // the latest successful closed search, whichever cycle it came from
  closed: CachedClosed | null
  sections: { open: SectionFreshness, closed: SectionFreshness }
}

// the Actions section's runs as the cache holds them for one repository: the snapshot the latest cycle that read it wrote, null when none has or the one stored is of another format, and the section's freshness by the same rule as Closed's
export type CachedWorkflows = { snapshot: WorkflowsSnapshot | null, cycle: number | null, freshness: SectionFreshness }

export type FinishResult = {
  cycle: Cycle
  // PR numbers that left the open list; set only when the cycle succeeded
  removed: number[]
  // open rows the cycle did not reach; set only when the cycle failed
  stale: CachedPr[]
}

// a review session's state; queued waits for a slot under the cap on concurrent reviews, and skipped is a scheduled run dropped before it started
export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'needsInput' | 'stopped' | 'skipped'
export const runStatuses: readonly RunStatus[] = ['queued', 'running', 'done', 'failed', 'needsInput', 'stopped', 'skipped']

// who started a session
export type Origin = 'manual' | 'auto'

// what a review session and a sweep share: Pit View's record of one launched process
export type Session = {
  id: number
  repo: string
  // the pit-crew command, such as review-pr, and its arguments without --emit-json
  command: string
  args: string[]
  // what the Agent cell calls it: Review, Re-review, Self-review
  label: string
  runner: RunRunner
  // the session's working directory and the run directory, both written with ~
  cwd: string
  dir: string
  // Claude's is known at start; Codex's arrives with its first event
  sessionId: string | null
  pid: number | null
  // the process's start time as ps prints it, so a reused pid is never mistaken for the run
  pidStartedAt: string | null
  startedAt: string
  // the newest events.jsonl line: its time, step and state
  lastStepAt: string | null
  step: string | null
  stepState: string | null
  // the five step slots folded from events.jsonl, or null before the first line (and for runs
  // from before version 5)
  steps: StepSlot[] | null
  finishedAt: string | null
  status: RunStatus
  // result.json as parsed and checked, or null when there is none
  result: RunResultJson | null
  // why it failed or stopped: a kind such as noResult, optionally followed by ': ' and detail
  note: string | null
  // Claude's latest total_cost_usd; Codex reports none
  costUsd: number | null
  // the command that resumes the session, once its id is known
  resume: string | null
  // what section 10 of DESIGN.md records: who started it, the tick that queued it, why, when, whether it was allowed to post, and its worktree written with ~ while one remains
  origin: Origin
  tick: number | null
  reason: QueueReason | null
  queuedAt: string | null
  posting: boolean
  worktree: string | null
  // the warnings about Pit View's OpenRouter key a hermes run or sweep carries, in the order they arose; none for any other runner, and for a row from before version 33
  keyWarnings?: KeyWarning[]
  // the process it was settled without proof of the end of, while that process may still run; null once the process is known to be gone and its files are cleared, for every other row, and for one from before version 34
  unprovedExit?: UnprovedExit | null
}

// the pid and the recorded start time of a process a restart found alive and could never tell from the run's or the sweep's own (section 8 of DESIGN.md, Launching runs, Is this pid the run's, A lookup that fails)
export type UnprovedExit = { pid: number, startedAt: string }

// one warning about Pit View's OpenRouter key on a hermes run or sweep (section 8 of DESIGN.md, The OpenRouter key): keyMismatch when its two copies differed at the launch, staleCopy when a copy changed while it ran. The text names the files, written with ~, and the first 8 hex characters of each key's SHA-256, never a key
export type KeyWarning = { kind: 'keyMismatch' | 'staleCopy', text: string }

// one review session Pit View started (section 8 of DESIGN.md, Launching runs); resolvedByHand is set when the owner's re-read replaced the outcome recorded at exit, and firstNote keeps the note recorded at exit once a failed re-read replaced it (an empty string when that note was null); reportHash is the SHA-256 of the report a review finished with, null when it named none or the report could not be read, and postAttemptedAt is when Post it began a post, written before gh runs and cleared only when GitHub refused it or the mark was cleared (section 8 of DESIGN.md, Launching runs, Clearing the mark), with postForm the form it was begun as (null with no post begun, and for one begun before version 31) and postHead the PR's head the server read just before the write (null likewise, and for one begun before version 32); markCleared is how that mark was last cleared, null while none was; headOid is the head a scheduled run was queued for, or last moved to; jumped is set on a review the owner started ahead of the queue with Start immediately (jump queue), which may have taken the count above the cap
export type Run = Session & { number: number, jumped: boolean, resolvedByHand: boolean, firstNote: string | null, reportHash: string | null, postAttemptedAt: string | null, headOid: string | null, extraInstructions: ExtraInstructions | null, models: RunModels | null, sessionStart: SessionStart | null, postForm: PostForm | null, postHead: string | null, markCleared: MarkCleared | null }

// how the mark of a post of unknown outcome was last cleared (section 8 of DESIGN.md, Launching runs, Clearing the mark): by the owner's Clear mark, or by a refresh that found the post on GitHub (found, which recorded it as posted) or found none once the settle time had passed (none), and when
export type MarkCleared = { by: 'hand' | 'found' | 'none', at: string }

// how a review-pr run's session started when an earlier review of its PR had one (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session): resumed from that run's session, on the runner and model it names, or fresh, with the reason and the earlier run it did not resume (null when the owner chose a fresh session before any was looked for). A run that looked and found no earlier session records null, as does every other command and every run from before version 28
// baseCostUsd is the running total the resumed session had reached when this run took it up, which the run's own cost is reckoned from: null when it cannot be known
export type SessionStart =
  | { mode: 'resumed', fromRun: number, fromSession: string, runner: RunRunner, model: string | null, baseCostUsd: number | null }
  | { mode: 'fresh', reason: string, fromRun: number | null }

// what a --no-post sweep's settle recorded of one row's report, keyed by the row's PR number: the SHA-256 of the report as it stood then, so the post button can tell it from what a later review wrote to the same name, and its verdict, read from the same text (section 10 of DESIGN.md, Posting)
// models are the roles the sweep that ran the row's reviewer recorded at its launch, which the post's scan reads besides the registry (section 8 of DESIGN.md, Launching runs, Posted reports carry no names); a row report recorded before them has none
export type SweepRowReport = { hash: string, verdict: ReportVerdict | null, models?: RequestModels }

// one Dependabot sweep Pit View started (section 8, Sweeps): a record of its own with no PR number. rowReports is null for a sweep whose rows nobody can post (one allowed to post, a hermes sweep, or one from before version 18); postAttempts holds, by PR number, when the post button began a post of that row, written before gh runs and taken off only when GitHub refused it
export type Sweep = Session & { rowReports: Record<string, SweepRowReport> | null, postAttempts: Record<string, string> }

type AutoFields = 'origin' | 'tick' | 'reason' | 'queuedAt' | 'posting' | 'worktree'
export type NewRun = Omit<Run, 'id' | 'dir' | 'steps' | 'jumped' | 'resolvedByHand' | 'firstNote' | 'reportHash' | 'postAttemptedAt' | 'headOid' | 'extraInstructions' | 'models' | 'sessionStart' | 'postForm' | 'postHead' | 'markCleared' | AutoFields> & Partial<Pick<Run, 'jumped' | 'headOid' | 'extraInstructions' | 'models' | 'sessionStart' | AutoFields>>
export type NewSweep = Omit<Sweep, 'id' | 'dir' | 'steps' | 'rowReports' | 'postAttempts' | AutoFields> & Partial<Pick<Sweep, AutoFields>>
export type RunChanges = Partial<Omit<Session, 'id' | 'repo'>> & { jumped?: boolean, resolvedByHand?: boolean, firstNote?: string | null, reportHash?: string | null, postAttemptedAt?: string | null, headOid?: string | null, extraInstructions?: ExtraInstructions | null, models?: RunModels | null, sessionStart?: SessionStart | null, postForm?: PostForm | null, postHead?: string | null, markCleared?: MarkCleared | null }
// a sweep's changes: a run's, without the columns only runs have, plus the sweep's own
// what Pit View knows of the posts on one PR (section 10 of DESIGN.md, Posting, One post per PR and head): unknown is a post begun whose outcome is not known, which withholds the PR at every head, and heads holds every head, in lowercase, that a post is on record at, each withheld from every later offer
export type PostRecord = { unknown: boolean, heads: ReadonlySet<string> }

export type SweepChanges = RunChanges &{ rowReports?: Record<string, SweepRowReport> | null, postAttempts?: Record<string, string> }

// one scheduler tick (section 10 of DESIGN.md, Recording). state and finishedAt are null while it runs; interrupted is a tick the server stopped under or that failed on its own, and the rest are the spec's reasons to skip
export type TickState = 'ran' | 'skipped'
export type TickSkip = 'identityMismatch' | 'githubUnreachable' | 'noClone' | 'fetchFailed' | 'dailyLimit' | 'interrupted'
export type Tick = {
  id: number
  repo: string
  startedAt: string
  finishedAt: string | null
  state: TickState | null
  skipReason: TickSkip | null
  // the cycle it joined or started, a plain number since cycles are pruned; null when it reused the cache or skipped before that step
  cycle: number | null
  // counts, null when it skipped before computing them
  qualified: number | null
  alreadyCurrent: number | null
  queued: number | null
}
export type TickChanges = Partial<Omit<Tick, 'id' | 'repo' | 'startedAt'>>

export type Cache = {
  // starts a cycle; only one may run at a time across all repos
  startCycle: (repo: string, trigger: Trigger) => Cycle
  // stores one open-PR page as it arrives and returns the rows it wrote, all current
  writeOpenPage: (cycleId: number, page: OpenPage) => CachedPr[]
  // stores the closed search, which covers both Closed ranges
  writeClosed: (cycleId: number, result: ClosedResult) => CachedClosed
  // takes the ordering number of a one-PR refresh; call it before the GitHub read begins and hand it to writePr or closePr
  beginRefresh: () => number
  // stores one PR fetched on its own, outside any cycle, stamped with the repo's latest cycle so it reads as current; returns the row as written. A stale read (section 3 of DESIGN.md, the prs row) writes nothing: it returns the row already there, or null when there is none. ticket is beginRefresh's number; without one the write takes its number now
  writePr: (repo: string, pr: RawOpenPr, defaultBranch: string | null, ticket?: number) => CachedPr | null
  // stores a PR Get new found, only when the cache holds no row for it at all, open or closed, and the read is not stale; stamped like writePr. Returns the row it added, or null when it added none, so a PR a cycle or a refresh wrote first is never written again. ticket is beginRefresh's number
  addPr: (repo: string, pr: RawOpenPr, defaultBranch: string | null, ticket: number) => CachedPr | null
  // marks a PR found closed or merged on its own as gone from the open list; false when it was not open or the read is stale
  closePr: (repo: string, number: number, ticket?: number) => boolean
  // stores a failed response, so the section can report the error it hit
  recordError: (cycleId: number, kind: SnapshotKind, page: number | null, error: string) => void
  // a null error marks the cycle successful; one that reached the last page of the open list also removes the PRs absent from it and sets the repo's floor
  // whether cycleId is still the newest writer of number in its repository (not overwritten by a newer one-PR refresh); false once the cycle has finished
  cycleCurrent: (cycleId: number, number: number) => boolean
  finishCycle: (cycleId: number, error?: string | null, errorKind?: CycleErrorKind | null) => FinishResult
  readView: (repo: string) => CachedView
  // the Actions section (section 3 of DESIGN.md, Workflow runs): a cycle's snapshot replaces the repository's whole and clears its error; a failed read keeps the snapshot and records why, for the section's freshness
  writeWorkflows: (cycleId: number, snapshot: WorkflowsSnapshot) => void
  recordWorkflowsError: (cycleId: number, error: string, kind: CycleErrorKind) => void
  readWorkflows: (repo: string) => CachedWorkflows
  // the numbers of every PR the cache holds for a repo, open or closed, as of this call
  heldNumbers: (repo: string) => Set<number>
  // one PR as the cache last held it, open or closed; null when it holds none, or no longer does
  readPr: (repo: string, number: number) => CachedPr | null
  cycle: (id: number) => Cycle | null
  latestCycle: (repo: string) => Cycle | null
  runningCycle: () => Cycle | null
  prune: () => void
  // runs: the row is written first, so its id names the run directory dirOf returns
  createRun: (run: NewRun, dirOf: (id: number) => string) => Run
  updateRun: (id: number, changes: RunChanges) => Run
  getRun: (id: number) => Run | null
  // one PR's runs, newest first
  runsFor: (repo: string, number: number, limit?: number) => Run[]
  // the newest run of each PR in a repo
  latestRuns: (repo: string) => Map<number, Run>
  // every recorded run of each PR in a repo, newest first: what the stored report's fallback looks behind the latest run through
  runsByPr: (repo: string) => Map<number, Run[]>
  // every run still recorded as running, in any repo
  runningRuns: () => Run[]
  // every run still waiting in the queue, in any repo, oldest first
  queuedRuns: () => Run[]
  // deletes all but the newest keepRuns finished runs and returns them, so their folders can go
  pruneRuns: () => Run[]
  // those settled without proof that their process had ended, whose files are still to be cleared, oldest first
  unprovedRuns: () => Run[]
  // sweeps: the same, in a table of their own with ids of their own
  createSweep: (sweep: NewSweep, dirOf: (id: number) => string) => Sweep
  updateSweep: (id: number, changes: SweepChanges) => Sweep
  getSweep: (id: number) => Sweep | null
  // a repo's sweeps, newest first
  sweepsFor: (repo: string, limit?: number) => Sweep[]
  // every sweep still recorded as running, in any repo
  runningSweeps: () => Sweep[]
  // sweeps waiting in the review queue, which a restart fails
  queuedSweeps: () => Sweep[]
  // deletes all but the newest keepSweeps finished sweeps and returns them, so their folders can go
  pruneSweeps: () => Sweep[]
  // those settled without proof that their process had ended, whose files are still to be cleared, oldest first
  unprovedSweeps: () => Sweep[]
  // every recorded run and sweep in any repo, oldest first, for the scheduler's rules and its worktree sweep
  allRuns: () => Run[]
  allSweeps: () => Sweep[]
  // ticks: the row is written first, so what it queues can name it; the oldest beyond keepTicks go
  createTick: (repo: string) => Tick
  updateTick: (id: number, changes: TickChanges) => Tick
  // a repo's ticks, newest first
  ticksFor: (repo: string, limit?: number) => Tick[]
  latestTick: (repo: string) => Tick | null
  // the PRs of a repo with a post begun from Pit View whose outcome is not known, so no button offers them again (section 10 of DESIGN.md, Posting)
  unresolvedPostMarks: (repo: string) => Set<number>
  // the source of a PR's unresolved mark, or null when it has none; a source isHeadNotOnRecord accepts is a post on record without the head it went onto
  unresolvedPostMark: (repo: string, number: number) => string | null
  // marks a post begun, before gh writes; throws while the PR already has an unresolved mark. source names what posts it ("run 5", "sweep 3")
  beginPostMark: (repo: string, number: number, source: string) => void
  // the post is on record, so the mark no longer withholds the PR at every head, and the post is on record at each of heads: the head it went onto and the commit its report reviewed. With a source, only a mark that source began is resolved
  resolvePostMark: (repo: string, number: number, heads?: readonly string[], source?: string) => void
  // what Pit View knows of the posts on each PR of a repo that has any (section 10 of DESIGN.md, Posting, One post per PR and head)
  postRecords: (repo: string) => Map<number, PostRecord>
  // runs work in one SQLite transaction, joining any already open
  atomically: <T>(work: () => T) => T
  // GitHub refused the post that source began, or its mark was cleared: only a mark that source began is taken off, and a mark another record made since, such as a post on record without its head, stays as it is
  clearPostMark: (repo: string, number: number, source: string) => void
  // the weekly sweep of the stored reports (section 10 of DESIGN.md, Report storage): one indexed query deletes every report of repo, drafts included, whose PR closed or merged reportRetentionDays or more before at, and the sweep is recorded as repo's; answers how many went. A report on an open PR has no closing time and is never touched, and neither is another repository's
  sweepReports: (at: number, repo: string) => number
  // when the last sweep of repo ran, null when none has; another repository's sweep is not repo's
  lastReportSweep: (repo: string) => string | null
  close: () => void
  // how many cycle start numbers the cache holds in memory, at most one (the running cycle's), for tests and diagnostics
  cycleSequences: () => number
  // the open handle, for tests and diagnostics
  db: DatabaseSync
}

export type CacheOptions = {
  // ':memory:' in tests; the server passes cacheFile(home) from config.ts
  path: string
  clock: Clock
  keepCycles?: number
  keepSnapshotCycles?: number
  keepRuns?: number
  keepSweeps?: number
  keepTicks?: number
}

const schema = [
  'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  // AUTOINCREMENT so a pruned cycle id is never reused by rows that still name it
  `CREATE TABLE cycles (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, trigger TEXT NOT NULL CHECK (trigger IN (${triggers.map((name) => `'${name}'`).join(', ')})), started_at TEXT NOT NULL, finished_at TEXT, ok INTEGER, error TEXT, error_kind TEXT, pages_done INTEGER NOT NULL DEFAULT 0, prs_updated INTEGER NOT NULL DEFAULT 0, prs_total INTEGER)`,
  'CREATE INDEX cycles_by_repo ON cycles (repo, id)',
  'CREATE TABLE snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, cycle INTEGER NOT NULL, repo TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN (\'open-page\', \'closed\')), page INTEGER, fetched_at TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT, payload TEXT)',
  'CREATE INDEX snapshots_by_cycle ON snapshots (cycle)',
  'CREATE INDEX snapshots_by_kind ON snapshots (repo, kind, ok, id)',
  'CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN (\'open\', \'closed\')), updated_at TEXT NOT NULL, head_oid TEXT NOT NULL, fetched_at TEXT NOT NULL, cycle INTEGER NOT NULL, last_seen_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (repo, number))',
  'CREATE INDEX prs_by_state ON prs (repo, state)',
]

// a GitHub table, dropped with the others on a rebuild, and made whenever it is missing (version 26), so a cache at version 21 or later gains it without losing the others. format is workflowsFormat when the payload was written; error and error_cycle are the latest failed read's, cleared by the next good one
const workflowRunsSchema = [
  'CREATE TABLE IF NOT EXISTS workflow_runs (repo TEXT PRIMARY KEY, cycle INTEGER, fetched_at TEXT, format INTEGER, payload TEXT, error TEXT, error_kind TEXT, error_cycle INTEGER)',
]

// kept across rebuilds: no status CHECK, so phase 4's queued and skipped need no rebuild
const runsSchema = [
  'CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, number INTEGER NOT NULL, command TEXT NOT NULL, args TEXT NOT NULL, label TEXT NOT NULL, runner TEXT NOT NULL, cwd TEXT NOT NULL, dir TEXT NOT NULL, session_id TEXT, pid INTEGER, pid_started_at TEXT, started_at TEXT NOT NULL, last_step_at TEXT, step TEXT, step_state TEXT, finished_at TEXT, status TEXT NOT NULL, result TEXT, note TEXT, cost_usd REAL, resume TEXT, steps TEXT, resolved_by_hand INTEGER NOT NULL DEFAULT 0, first_note TEXT, report_hash TEXT, post_attempted_at TEXT, origin TEXT NOT NULL DEFAULT \'manual\', tick INTEGER, head_oid TEXT, reason TEXT, queued_at TEXT, posting INTEGER NOT NULL DEFAULT 0, worktree TEXT, extra_instructions TEXT, models TEXT, jumped INTEGER NOT NULL DEFAULT 0, session_start TEXT, post_form TEXT, mark_cleared TEXT, post_head TEXT, key_warnings TEXT, unproved_exit TEXT)',
  'CREATE INDEX IF NOT EXISTS runs_by_pr ON runs (repo, number, id)',
  'CREATE INDEX IF NOT EXISTS runs_by_status ON runs (status)',
]

// kept across rebuilds like runs: a sweep is a record of its own, with the columns of a run except the PR number. Created when missing (version 7), never altered by a bump that only rebuilds the GitHub tables
const sweepsSchema = [
  'CREATE TABLE IF NOT EXISTS sweeps (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, command TEXT NOT NULL, args TEXT NOT NULL, label TEXT NOT NULL, runner TEXT NOT NULL, cwd TEXT NOT NULL, dir TEXT NOT NULL, session_id TEXT, pid INTEGER, pid_started_at TEXT, started_at TEXT NOT NULL, last_step_at TEXT, step TEXT, step_state TEXT, finished_at TEXT, status TEXT NOT NULL, result TEXT, note TEXT, cost_usd REAL, resume TEXT, steps TEXT, origin TEXT NOT NULL DEFAULT \'manual\', tick INTEGER, reason TEXT, queued_at TEXT, posting INTEGER NOT NULL DEFAULT 0, worktree TEXT, row_reports TEXT, post_attempts TEXT, key_warnings TEXT, unproved_exit TEXT)',
  'CREATE INDEX IF NOT EXISTS sweeps_by_repo ON sweeps (repo, id)',
  'CREATE INDEX IF NOT EXISTS sweeps_by_status ON sweeps (status)',
]

// kept across rebuilds like runs (version 19): one row per PR that a post from Pit View, Post it or either post button, has been begun on. resolved_at is set once the post is on record; a mark without it is a post that may have landed, and it is deleted only when GitHub refused the post
const postMarksSchema = [
  'CREATE TABLE IF NOT EXISTS post_marks (repo TEXT NOT NULL, number INTEGER NOT NULL, attempted_at TEXT NOT NULL, source TEXT NOT NULL, resolved_at TEXT, PRIMARY KEY (repo, number))',
]

// kept across rebuilds like runs (version 20), and never pruned: one row per head of a PR that a post is on record at, whoever made it (a review or a sweep that posted, Post it, or either post button), so no later run or sweep offers that head again once the run or sweep that posted is pruned. The first record of a head is kept
const postedHeadsSchema = [
  'CREATE TABLE IF NOT EXISTS posted_heads (repo TEXT NOT NULL, number INTEGER NOT NULL, head TEXT NOT NULL, source TEXT NOT NULL, posted_at TEXT NOT NULL, PRIMARY KEY (repo, number, head))',
]

// kept across rebuilds like runs (version 23): one row per event that reached the notifier, for src/notifications.ts, which prunes them. run is the run a run's event is about, null for a change of a PR's row; AUTOINCREMENT so a pruned id, which a browser's read marker may name, is never given again
const notificationsSchema = [
  'CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, kind TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL, title TEXT, run INTEGER, detail TEXT)',
  'CREATE INDEX IF NOT EXISTS notifications_by_repo ON notifications (repo, id)',
]

// kept across rebuilds like runs (version 24): one row per stored report and per reviewer draft of a tandem (section 10 of DESIGN.md, Report storage), written by src/reportstore.ts, the consolidation record of each review in tandem the conductor ran, keyed to its reports by group (version 29), and the weekly sweeps that deleted the reports of PRs closed long enough ago, each recorded with the repository it swept (version 25). Times are stored with their milliseconds, so they sort as text; the sweep's one query, reportSweepQuery, reads reports_by_closed. AUTOINCREMENT so a deleted report's id is never given again
const reportsSchema = [
  'CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, pr_number INTEGER NOT NULL, run_id INTEGER, group_id TEXT NOT NULL, kind TEXT NOT NULL, command TEXT NOT NULL, role TEXT NOT NULL, slot INTEGER, attempt INTEGER NOT NULL DEFAULT 1, tandem INTEGER NOT NULL DEFAULT 0, degraded INTEGER NOT NULL DEFAULT 0, reviewed_oid TEXT, head_ref TEXT, model TEXT, model_id TEXT, runner TEXT, provider TEXT, model_access TEXT, model_choice TEXT, fallback INTEGER NOT NULL DEFAULT 0, outcome TEXT NOT NULL, models TEXT, verdict TEXT, findings TEXT, fix_attempts INTEGER, ci TEXT, posted_form TEXT, posted_url TEXT, posted_at TEXT, not_posted_reason TEXT, ingest TEXT NOT NULL, file_name TEXT, file_mtime TEXT, body_hash TEXT NOT NULL, pr_closed_at TEXT, superseded_at TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL, ingested_at TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS reports_by_pr ON reports (repo, pr_number, kind, role)',
  'CREATE INDEX IF NOT EXISTS reports_by_closed ON reports (repo, pr_closed_at)',
  'CREATE INDEX IF NOT EXISTS reports_by_run ON reports (run_id)',
  'CREATE INDEX IF NOT EXISTS reports_by_group ON reports (repo, group_id)',
  'CREATE TABLE IF NOT EXISTS consolidations (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, run_id INTEGER, group_id TEXT NOT NULL, record TEXT NOT NULL, created_at TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS consolidations_by_group ON consolidations (repo, group_id)',
  'CREATE TABLE IF NOT EXISTS report_sweeps (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, at TEXT NOT NULL, cutoff TEXT NOT NULL, deleted INTEGER NOT NULL)',
]

// how long a closed PR's reports are kept: the weekly sweep deletes those of a PR that closed or merged this many days or more before it
export const reportRetentionDays = 14
// how many sweeps of each repository are remembered; one a week, so a year of them
const keepReportSweeps = 52
// the sweep's one query: the reports of one repository whose PR closed at or before the cutoff, read through reports_by_closed
export const reportSweepQuery = 'DELETE FROM reports WHERE repo = $repo AND pr_closed_at <= $cutoff'
// the sweep's second query, run after the first: the consolidation records of one repository with no report left in their group, read through consolidations_by_group and, for each record, reports_by_group
export const consolidationSweepQuery = 'DELETE FROM consolidations WHERE repo = $repo AND NOT EXISTS (SELECT 1 FROM reports WHERE reports.repo = consolidations.repo AND reports.group_id = consolidations.group_id)'

const fullSha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value)

// the source of a PR's mark for a post that is on record without the head it went onto (section 10 of DESIGN.md, Posting, One post per PR and head): the run or the sweep that recorded the post, so a refusal can say which
const headNotOnRecordSuffix = ', head not on record'
export const headNotOnRecord = (source: string): string => `${source}${headNotOnRecordSuffix}`
export const isHeadNotOnRecord = (source: string): boolean => source.endsWith(headNotOnRecordSuffix)

// a run's result as the posted heads read it: defensively, since a record from an older version may lack a field
type LooseReview = { schema?: unknown, posted?: unknown, target?: { pr?: unknown, top?: unknown } | null, reviewed?: { sha?: unknown } | null } | null

const isPosted = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

// whether a run's result is a review that names its post; any other result, or none, names no post
const reviewPosted = (result: Run['result']): boolean => {
  const review = result as LooseReview
  return review?.schema === 'pit-crew/review-result@1' && isPosted(review.posted)
}

// one post a stored result names: the PR it went on, every head of it that is known (the commit its report reviewed and the head it went onto), whether both could be established, and when a post from Pit View began it
type NamedPost = { number: number, heads: string[], known: boolean, begunAt: string | null }

// the heads one post is about. A post from Pit View records the head it went onto as posted.head; a post the reviewer made itself names none and went onto the head it reviewed. A post begun from Pit View with no posted.head, which is every such post recorded before posted.head was, went onto a head nothing recorded, and a reviewed commit or a posted.head that is not a full SHA cannot be established either
const namedPost = (number: number, reviewed: unknown, posted: Record<string, unknown>, begunAt: string | null): NamedPost => {
  const heads: string[] = []
  let known = true
  if (fullSha(reviewed)) heads.push(reviewed.toLowerCase())
  else known = false
  if (posted.head !== undefined) {
    if (fullSha(posted.head)) heads.push(posted.head.toLowerCase())
    else known = false
  } else if (begunAt !== null) known = false
  return { number, heads: [...new Set(heads)], known, begunAt }
}

// the post a run's result names, if any: on the run's own PR, or for a stack review on the stack's top layer, which is where it posts
const runPosts = (run: Pick<Run, 'number' | 'result' | 'postAttemptedAt'>): NamedPost[] => {
  const review = run.result as LooseReview
  if (!reviewPosted(run.result)) return []
  const top = review?.target?.top
  const number = typeof top === 'number' && Number.isInteger(top) ? top : run.number
  return [namedPost(number, review?.reviewed?.sha, review!.posted as Record<string, unknown>, run.postAttemptedAt)]
}

// the PRs a sweep's result has a row for, each with its head when it is a full SHA and whether the row says it posted. Each row is read defensively, as the page reads it
const sweepRowPosts = (sweep: Pick<Sweep, 'result'>): { number: number, head: unknown, posted: Record<string, unknown> | null }[] => {
  const result = sweep.result as { schema?: unknown, rows?: unknown } | null
  if (result?.schema !== 'pit-crew/sweep-result@1' || !Array.isArray(result.rows)) return []
  return result.rows.flatMap((row: unknown) => {
    if (typeof row !== 'object' || row === null) return []
    const { number, head, posted } = row as Record<string, unknown>
    if (typeof number !== 'number' || !Number.isInteger(number)) return []
    return [{ number, head, posted: isPosted(posted) ? posted : null }]
  })
}

// the posts a sweep's rows name, each at the head its row names
const sweepPosts = (sweep: Pick<Sweep, 'result' | 'postAttempts'>): NamedPost[] =>
  sweepRowPosts(sweep).flatMap((row) => row.posted === null ? [] : [namedPost(row.number, row.head, row.posted, sweep.postAttempts[String(row.number)] ?? null)])

// kept across rebuilds like runs (version 14); AUTOINCREMENT so a pruned id is never reused by the rows that name it
const ticksSchema = [
  'CREATE TABLE IF NOT EXISTS ticks (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, state TEXT, skip_reason TEXT, cycle INTEGER, qualified INTEGER, already_current INTEGER, queued INTEGER)',
  'CREATE INDEX IF NOT EXISTS ticks_by_repo ON ticks (repo, id)',
]

// the columns version 14 added to a table made before it, each with what it reads as on an earlier row
const autoColumns: readonly (readonly [string, string])[] = [
  ['origin', 'TEXT NOT NULL DEFAULT \'manual\''],
  ['tick', 'INTEGER'],
  ['reason', 'TEXT'],
  ['queued_at', 'TEXT'],
  ['posting', 'INTEGER NOT NULL DEFAULT 0'],
  ['worktree', 'TEXT'],
]

const tables = ['meta', 'cycles', 'snapshots', 'prs', 'workflow_runs']

type Row = Record<string, SQLOutputValue>
type Params = Record<string, SQLInputValue>

const str = (row: Row, key: string): string => String(row[key])
const strOrNull = (row: Row, key: string): string | null => row[key] === null || row[key] === undefined ? null : String(row[key])
const int = (row: Row, key: string): number => Number(row[key])
const intOrNull = (row: Row, key: string): number | null => row[key] === null || row[key] === undefined ? null : Number(row[key])

// GitHub's form: second precision, Z suffix
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

const toSession = (row: Row): Session => {
  const result = strOrNull(row, 'result')
  const steps = strOrNull(row, 'steps')
  const cost = row.cost_usd
  return {
    id: int(row, 'id'),
    repo: str(row, 'repo'),
    command: str(row, 'command'),
    args: JSON.parse(str(row, 'args')) as string[],
    label: str(row, 'label'),
    runner: str(row, 'runner') as RunRunner,
    cwd: str(row, 'cwd'),
    dir: str(row, 'dir'),
    sessionId: strOrNull(row, 'session_id'),
    pid: intOrNull(row, 'pid'),
    pidStartedAt: strOrNull(row, 'pid_started_at'),
    startedAt: str(row, 'started_at'),
    lastStepAt: strOrNull(row, 'last_step_at'),
    step: strOrNull(row, 'step'),
    stepState: strOrNull(row, 'step_state'),
    steps: steps === null ? null : JSON.parse(steps) as StepSlot[],
    finishedAt: strOrNull(row, 'finished_at'),
    status: str(row, 'status') as RunStatus,
    result: result === null ? null : JSON.parse(result) as RunResultJson,
    note: strOrNull(row, 'note'),
    costUsd: cost === null || cost === undefined ? null : Number(cost),
    resume: strOrNull(row, 'resume'),
    origin: str(row, 'origin') === 'auto' ? 'auto' : 'manual',
    tick: intOrNull(row, 'tick'),
    reason: strOrNull(row, 'reason') as QueueReason | null,
    queuedAt: strOrNull(row, 'queued_at'),
    posting: int(row, 'posting') === 1,
    worktree: strOrNull(row, 'worktree'),
    keyWarnings: readKeyWarnings(strOrNull(row, 'key_warnings')),
    unprovedExit: readUnprovedExit(strOrNull(row, 'unproved_exit')),
  }
}

// the key warnings a row recorded, as a list of { kind, text } and nothing else; anything unreadable reads as none
const readKeyWarnings = (text: string | null): KeyWarning[] => {
  if (text === null) return []
  const value = parseOrNull(text)
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is KeyWarning => typeof entry === 'object' && entry !== null && (entry.kind === 'keyMismatch' || entry.kind === 'staleCopy') && typeof entry.text === 'string')
    .map((entry) => ({ kind: entry.kind, text: entry.text }))
}

// anything but the shape this version writes reads as none
const readUnprovedExit = (text: string | null): UnprovedExit | null => {
  const value = text === null ? null : parseOrNull(text)
  if (typeof value !== 'object' || value === null) return null
  const { pid, startedAt } = value as { pid?: unknown, startedAt?: unknown }
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && typeof startedAt === 'string' ? { pid, startedAt } : null
}

// a recorded JSON value that no longer parses reads as none, as a value of an unknown shape does
const parseOrNull = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

const toRun = (row: Row): Run => {
  const extra = strOrNull(row, 'extra_instructions')
  const models = strOrNull(row, 'models')
  const start = strOrNull(row, 'session_start')
  return { ...toSession(row), number: int(row, 'number'), jumped: int(row, 'jumped') === 1, resolvedByHand: int(row, 'resolved_by_hand') === 1, firstNote: strOrNull(row, 'first_note'), reportHash: strOrNull(row, 'report_hash'), postAttemptedAt: strOrNull(row, 'post_attempted_at'), headOid: strOrNull(row, 'head_oid'), extraInstructions: extra === null ? null : readExtraInstructions(parseOrNull(extra)), models: models === null ? null : JSON.parse(models) as RunModels, sessionStart: start === null ? null : readSessionStart(JSON.parse(start) as SessionStart), postForm: readPostForm(strOrNull(row, 'post_form')), postHead: strOrNull(row, 'post_head'), markCleared: readMarkCleared(strOrNull(row, 'mark_cleared')) }
}

const postForms: readonly string[] = ['approve', 'requestChanges', 'comment'] satisfies PostForm[]
const readPostForm = (text: string | null): PostForm | null => text !== null && postForms.includes(text) ? text as PostForm : null

// anything but the shape this version writes reads as not recorded
const readMarkCleared = (text: string | null): MarkCleared | null => {
  const value = text === null ? null : parseOrNull(text)
  if (typeof value !== 'object' || value === null) return null
  const { by, at } = value as { by?: unknown, at?: unknown }
  return (by === 'hand' || by === 'found' || by === 'none') && typeof at === 'string' ? { by, at } : null
}

// a resumed start recorded before its base was has none, so its base is unknown
const readSessionStart = (start: SessionStart): SessionStart => start.mode === 'resumed' ? { ...start, baseCostUsd: start.baseCostUsd ?? null } : start

const toSweep = (row: Row): Sweep => {
  const reports = strOrNull(row, 'row_reports')
  const attempts = strOrNull(row, 'post_attempts')
  return { ...toSession(row), rowReports: reports === null ? null : JSON.parse(reports) as Record<string, SweepRowReport>, postAttempts: attempts === null ? {} : JSON.parse(attempts) as Record<string, string> }
}

const toTick = (row: Row): Tick => ({
  id: int(row, 'id'),
  repo: str(row, 'repo'),
  startedAt: str(row, 'started_at'),
  finishedAt: strOrNull(row, 'finished_at'),
  state: strOrNull(row, 'state') as TickState | null,
  skipReason: strOrNull(row, 'skip_reason') as TickSkip | null,
  cycle: intOrNull(row, 'cycle'),
  qualified: intOrNull(row, 'qualified'),
  alreadyCurrent: intOrNull(row, 'already_current'),
  queued: intOrNull(row, 'queued'),
})

const tickColumns: Record<keyof TickChanges, string> = {
  finishedAt: 'finished_at',
  state: 'state',
  skipReason: 'skip_reason',
  cycle: 'cycle',
  qualified: 'qualified',
  alreadyCurrent: 'already_current',
  queued: 'queued',
}

// a Run's fields to their columns; JSON columns are stored as text
const runColumns: Record<keyof RunChanges, string> = {
  command: 'command',
  args: 'args',
  label: 'label',
  runner: 'runner',
  cwd: 'cwd',
  dir: 'dir',
  sessionId: 'session_id',
  pid: 'pid',
  pidStartedAt: 'pid_started_at',
  startedAt: 'started_at',
  lastStepAt: 'last_step_at',
  step: 'step',
  stepState: 'step_state',
  steps: 'steps',
  finishedAt: 'finished_at',
  status: 'status',
  result: 'result',
  note: 'note',
  costUsd: 'cost_usd',
  resume: 'resume',
  jumped: 'jumped',
  resolvedByHand: 'resolved_by_hand',
  firstNote: 'first_note',
  reportHash: 'report_hash',
  postAttemptedAt: 'post_attempted_at',
  origin: 'origin',
  tick: 'tick',
  reason: 'reason',
  queuedAt: 'queued_at',
  posting: 'posting',
  worktree: 'worktree',
  headOid: 'head_oid',
  extraInstructions: 'extra_instructions',
  models: 'models',
  sessionStart: 'session_start',
  keyWarnings: 'key_warnings',
  unprovedExit: 'unproved_exit',
  postForm: 'post_form',
  postHead: 'post_head',
  markCleared: 'mark_cleared',
}

// the columns a sweep has of a run's, and its own; a run's column a sweep lacks is never written to the sweeps table
const sweepFields: Partial<Record<keyof SweepChanges, string>> = {
  ...Object.fromEntries(Object.entries(runColumns).filter(([key]) => !['jumped', 'resolvedByHand', 'firstNote', 'reportHash', 'postAttemptedAt', 'headOid', 'extraInstructions', 'models', 'sessionStart', 'postForm', 'postHead', 'markCleared'].includes(key))),
  rowReports: 'row_reports',
  postAttempts: 'post_attempts',
}

const sweepValue = (key: keyof SweepChanges, value: unknown): SQLInputValue => {
  if (key === 'rowReports') return value === null || value === undefined ? null : JSON.stringify(value)
  if (key === 'postAttempts') return value === null || value === undefined || Object.keys(value).length === 0 ? null : JSON.stringify(value)
  return runValue(key as keyof RunChanges, value)
}

const runValue = (key: keyof RunChanges, value: unknown): SQLInputValue => {
  if (key === 'args' || key === 'result' || key === 'steps' || key === 'extraInstructions' || key === 'models' || key === 'sessionStart' || key === 'markCleared' || key === 'unprovedExit') return value === null || value === undefined ? null : JSON.stringify(value)
  if (key === 'keyWarnings') return value === null || value === undefined || (value as KeyWarning[]).length === 0 ? null : JSON.stringify(value)
  if (key === 'jumped' || key === 'resolvedByHand' || key === 'posting') return value === true ? 1 : 0
  return (value ?? null) as SQLInputValue
}

const toCycle = (row: Row): Cycle => {
  const finishedAt = strOrNull(row, 'finished_at')
  return {
    id: int(row, 'id'),
    repo: str(row, 'repo'),
    trigger: str(row, 'trigger') as Trigger,
    state: finishedAt === null ? 'running' : int(row, 'ok') === 1 ? 'finished' : 'failed',
    startedAt: str(row, 'started_at'),
    finishedAt,
    error: strOrNull(row, 'error'),
    errorKind: strOrNull(row, 'error_kind') as CycleErrorKind | null,
    pagesDone: int(row, 'pages_done'),
    prsUpdated: int(row, 'prs_updated'),
    prsTotal: intOrNull(row, 'prs_total'),
  }
}

// a row is current once the latest cycle has fetched it; otherwise it waits on a running
// cycle or was missed by a finished one
const rowFreshness = (cycle: number, fetchedAt: string, latest: Cycle | null): RowFreshness => {
  // with no cycle yet, only a one-PR refresh can have written the row
  if (latest === null || cycle === latest.id) return { state: 'current', fetchedAt, error: null }
  if (latest?.state === 'running') return { state: 'pending', fetchedAt, error: null }
  return { state: 'stale', fetchedAt, error: latest?.error ?? null }
}

// a section is current once the latest cycle has fetched it in full
const sectionFreshness = (
  fetched: boolean,
  fetchedCycle: number | null,
  fetchedAt: string | null,
  latest: Cycle | null,
  error: string | null,
): SectionFreshness => {
  if (!fetched) return { state: 'loading', fetchedAt: null, error }
  if (latest !== null && fetchedCycle === latest.id) return { state: 'current', fetchedAt, error: null }
  if (latest?.state === 'running') return { state: 'pending', fetchedAt, error: null }
  return { state: 'stale', fetchedAt, error }
}

type Stamp = { cycle: number, at: string }
type LastSuccess = { cycle: number, startedAt: string, finishedAt: string }

const metaKey = (name: string, repo: string): string => `${name}:${repo}`

// the Pit View SQLite cache: open rows per PR, raw responses per cycle, and cycle history
export const openCache = ({ path, clock, keepCycles = 200, keepSnapshotCycles = 50, keepRuns = 200, keepSweeps = 50, keepTicks = 500 }: CacheOptions): Cache => {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path, { timeout: 5000 })
  if (path !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
  }

  const now = (): string => iso(clock.now())

  const all = (sql: string, params: Params = {}): Row[] => db.prepare(sql).all(params)
  const get = (sql: string, params: Params = {}): Row | undefined => db.prepare(sql).get(params)
  const run = (sql: string, params: Params = {}): number => Number(db.prepare(sql).run(params).changes)

  const transaction = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const getMeta = <T>(key: string): T | null => {
    const row = get('SELECT value FROM meta WHERE key = $key', { key })
    return row === undefined ? null : JSON.parse(str(row, 'value')) as T
  }
  const setMeta = (key: string, value: unknown): void => {
    run('INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = excluded.value', {
      key,
      value: JSON.stringify(value),
    })
  }

  // a post on record at a head of a PR, by what made it; the first record of a head is kept
  const notePosted = (repo: string, number: number, head: string, source: string, at: string): void => {
    run('INSERT INTO posted_heads (repo, number, head, source, posted_at) VALUES ($repo, $number, $head, $source, $at) ON CONFLICT (repo, number, head) DO NOTHING', { repo, number, head: head.toLowerCase(), source, at })
  }

  // a write that joins the transaction already open, or opens its own
  const atomically = <T>(work: () => T): T => db.isTransaction ? work() : transaction(work)

  // a post known to be on record whose head is not marks its PR as an unresolved mark does, which withholds the PR at every head. The mark takes the source that says so, even over a mark already unresolved, so a post from Pit View in flight on the PR cannot resolve it on success; an unresolved mark keeps when it was made, and a resolved one is made unresolved again
  const markHeadNotOnRecord = (repo: string, number: number, source: string, at: string): void => {
    run('INSERT INTO post_marks (repo, number, attempted_at, source, resolved_at) VALUES ($repo, $number, $at, $source, NULL) ON CONFLICT (repo, number) DO UPDATE SET source = excluded.source, attempted_at = CASE WHEN post_marks.resolved_at IS NULL THEN post_marks.attempted_at ELSE excluded.attempted_at END, resolved_at = NULL', { repo, number, at, source })
  }

  // what a run's or a sweep's record says it posted goes on record whenever its result is written, in the same transaction as the result, so it outlives the run or the sweep: a review or a sweep that posted itself, and a post from Pit View once it is recorded on the run or the row. Each head it is about goes on record; a post whose head cannot be established marks its PR, and one whose heads are established resolves any unresolved mark that same source began
  const notePost = (repo: string, post: NamedPost, source: string, at: string): void => {
    for (const head of post.heads) notePosted(repo, post.number, head, source, at)
    if (!post.known) markHeadNotOnRecord(repo, post.number, headNotOnRecord(source), post.begunAt ?? at)
    else run('UPDATE post_marks SET resolved_at = $at WHERE repo = $repo AND number = $number AND source = $source AND resolved_at IS NULL', { repo, number: post.number, source, at })
  }
  const notePostsOfRun = (found: Run): void => {
    for (const post of runPosts(found)) notePost(found.repo, post, `run ${found.id}`, found.finishedAt ?? now())
  }
  const notePostsOfSweep = (found: Sweep): void => {
    for (const post of sweepPosts(found)) notePost(found.repo, post, `sweep ${found.id}`, found.finishedAt ?? now())
  }

  // the migration to version 20: before it, the only record of a post begun from Pit View was on its run (post_attempted_at) or its sweep row (post_attempts). A post begun and never recorded may have landed, so it marks its PR as of unknown outcome, which withholds the PR at every head: an unresolved mark the PR already has is kept, and a resolved one is made unresolved again. The posts the runs and the sweeps recorded are put on record by repairPosts, which runs at every open
  const carryPostsForward = (): void => {
    const markUnknown = (repo: string, number: number, source: string, at: string): void => {
      run('INSERT INTO post_marks (repo, number, attempted_at, source, resolved_at) VALUES ($repo, $number, $at, $source, NULL) ON CONFLICT (repo, number) DO UPDATE SET attempted_at = excluded.attempted_at, source = excluded.source, resolved_at = NULL WHERE post_marks.resolved_at IS NOT NULL', { repo, number, at, source })
    }
    for (const found of all('SELECT * FROM runs ORDER BY id').map(toRun)) {
      // only a post the result names counts as recorded; anything else leaves the begun post's outcome unknown
      if (found.postAttemptedAt !== null && !reviewPosted(found.result)) markUnknown(found.repo, found.number, `run ${found.id}`, found.postAttemptedAt)
    }
    for (const found of all('SELECT * FROM sweeps ORDER BY id').map(toSweep)) {
      const rows = sweepRowPosts(found)
      for (const [key, at] of Object.entries(found.postAttempts)) {
        const number = Number(key)
        if (Number.isInteger(number) && !rows.some((row) => row.number === number && row.posted !== null)) markUnknown(found.repo, number, `sweep ${found.id}`, at)
      }
    }
  }

  // at every open, after the migration: every post a stored run's or sweep's result names is put on record as notePost puts it, so a cache from before version 20, or one written while a result and its post's record were two writes and stopped between them, converges. It is idempotent: a head on record is kept, and a mark it made before is left as it was
  const repairPosts = (): void => transaction(() => {
    for (const found of all('SELECT * FROM runs ORDER BY id').map(toRun)) notePostsOfRun(found)
    for (const found of all('SELECT * FROM sweeps ORDER BY id').map(toSweep)) notePostsOfSweep(found)
  })

  const migrate = (): void => {
    const hasMeta = get('SELECT 1 AS found FROM sqlite_master WHERE type = \'table\' AND name = \'meta\'') !== undefined
    const stored = hasMeta ? getMeta<number>('schemaVersion') : null
    if (stored === schemaVersion) return
    transaction(() => {
      // a cache from before the last change to the GitHub tables has them rebuilt; a later one (version 6, on its way to 7) keeps every table it has and only gains the new ones
      if (stored === null || stored < githubTablesVersion) {
        for (const table of tables) db.exec(`DROP TABLE IF EXISTS ${table}`)
        for (const statement of schema) db.exec(statement)
      }
      // version 4 added runs; a newer version keeps the table it finds
      for (const statement of runsSchema) db.exec(statement)
      // version 5 added runs.steps; a table made before it lacks the column
      const columns = db.prepare('PRAGMA table_info(runs)').all().map((column) => String(column.name))
      if (!columns.includes('steps')) db.exec('ALTER TABLE runs ADD COLUMN steps TEXT')
      // version 8 added runs.resolved_by_hand
      if (!columns.includes('resolved_by_hand')) db.exec('ALTER TABLE runs ADD COLUMN resolved_by_hand INTEGER NOT NULL DEFAULT 0')
      // version 9 added runs.first_note
      if (!columns.includes('first_note')) db.exec('ALTER TABLE runs ADD COLUMN first_note TEXT')
      // version 11 added runs.report_hash and runs.post_attempted_at
      if (!columns.includes('report_hash')) db.exec('ALTER TABLE runs ADD COLUMN report_hash TEXT')
      if (!columns.includes('post_attempted_at')) db.exec('ALTER TABLE runs ADD COLUMN post_attempted_at TEXT')
      // version 7 added sweeps
      for (const statement of sweepsSchema) db.exec(statement)
      // version 14 added auto-review's columns and the ticks table
      const sweepColumns = db.prepare('PRAGMA table_info(sweeps)').all().map((column) => String(column.name))
      for (const [name, type] of autoColumns) {
        if (!columns.includes(name)) db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${type}`)
        if (!sweepColumns.includes(name)) db.exec(`ALTER TABLE sweeps ADD COLUMN ${name} ${type}`)
      }
      if (!columns.includes('head_oid')) db.exec('ALTER TABLE runs ADD COLUMN head_oid TEXT')
      if (!columns.includes('extra_instructions')) db.exec('ALTER TABLE runs ADD COLUMN extra_instructions TEXT')
      // version 17 added runs.models; a row from before it reads as not recorded
      if (!columns.includes('models')) db.exec('ALTER TABLE runs ADD COLUMN models TEXT')
      // version 18 added sweeps.row_reports and sweeps.post_attempts; a sweep from before it reads as having neither
      if (!sweepColumns.includes('row_reports')) db.exec('ALTER TABLE sweeps ADD COLUMN row_reports TEXT')
      if (!sweepColumns.includes('post_attempts')) db.exec('ALTER TABLE sweeps ADD COLUMN post_attempts TEXT')
      // version 22 added runs.jumped; a row from before it reads as not started ahead of the queue
      if (!columns.includes('jumped')) db.exec('ALTER TABLE runs ADD COLUMN jumped INTEGER NOT NULL DEFAULT 0')
      // version 28 added runs.session_start; a row from before it reads as not recorded
      if (!columns.includes('session_start')) db.exec('ALTER TABLE runs ADD COLUMN session_start TEXT')
      // version 31 added runs.post_form and runs.mark_cleared; a row from before it reads as neither recorded
      if (!columns.includes('post_form')) db.exec('ALTER TABLE runs ADD COLUMN post_form TEXT')
      if (!columns.includes('mark_cleared')) db.exec('ALTER TABLE runs ADD COLUMN mark_cleared TEXT')
      // version 32 added runs.post_head; a row from before it reads as not recorded
      if (!columns.includes('post_head')) db.exec('ALTER TABLE runs ADD COLUMN post_head TEXT')
      // version 33 added runs.key_warnings and sweeps.key_warnings; a row from before it reads as carrying none
      if (!columns.includes('key_warnings')) db.exec('ALTER TABLE runs ADD COLUMN key_warnings TEXT')
      if (!sweepColumns.includes('key_warnings')) db.exec('ALTER TABLE sweeps ADD COLUMN key_warnings TEXT')
      // version 34 added runs.unproved_exit and sweeps.unproved_exit; a row from before it reads as owing nothing
      if (!columns.includes('unproved_exit')) db.exec('ALTER TABLE runs ADD COLUMN unproved_exit TEXT')
      if (!sweepColumns.includes('unproved_exit')) db.exec('ALTER TABLE sweeps ADD COLUMN unproved_exit TEXT')
      for (const statement of ticksSchema) db.exec(statement)
      // version 19 added post_marks
      for (const statement of postMarksSchema) db.exec(statement)
      // version 20 added posted_heads; a cache from before it carries forward what its runs and sweeps recorded of their posts
      for (const statement of postedHeadsSchema) db.exec(statement)
      if (stored === null || stored < postedHeadsVersion) carryPostsForward()
      // version 23 added notifications
      for (const statement of notificationsSchema) db.exec(statement)
      // version 24 added reports and report_sweeps. An earlier build of version 24 made reports_by_closed on pr_closed_at alone, and CREATE INDEX IF NOT EXISTS keeps an index of the same name, so a cache from before version 25 has it dropped first and made again on (repo, pr_closed_at)
      if (stored === null || stored < reportsByClosedVersion) db.exec('DROP INDEX IF EXISTS reports_by_closed')
      for (const statement of reportsSchema) db.exec(statement)
      // version 25 added report_sweeps.repo; a sweep a build of version 24 recorded reads as no repository's, which sweeps nothing
      const reportSweepColumns = db.prepare('PRAGMA table_info(report_sweeps)').all().map((column) => String(column.name))
      if (!reportSweepColumns.includes('repo')) db.exec('ALTER TABLE report_sweeps ADD COLUMN repo TEXT NOT NULL DEFAULT \'\'')
      // version 29 added consolidations, its index, and reports_by_group, all made by the reports statements above
      // version 26 added workflow_runs, a GitHub table: made here when a rebuild above dropped it or the cache predates it
      for (const statement of workflowRunsSchema) db.exec(statement)
      setMeta('schemaVersion', schemaVersion)
    })
  }

  const cycle = (id: number): Cycle | null => {
    const row = get('SELECT * FROM cycles WHERE id = $id', { id })
    return row === undefined ? null : toCycle(row)
  }

  const latestCycle = (repo: string): Cycle | null => {
    const row = get('SELECT * FROM cycles WHERE repo = $repo ORDER BY id DESC LIMIT 1', { repo })
    return row === undefined ? null : toCycle(row)
  }

  const runningCycle = (): Cycle | null => {
    const row = get('SELECT * FROM cycles WHERE finished_at IS NULL ORDER BY id DESC LIMIT 1')
    return row === undefined ? null : toCycle(row)
  }

  const mustCycle = (id: number): Cycle => {
    const found = cycle(id)
    if (found === null) throw new CacheError(`cycle ${id} does not exist`)
    return found
  }

  const requireRunning = (id: number): Cycle => {
    const found = mustCycle(id)
    if (found.state !== 'running') throw new CacheError(`cycle ${id} has already finished`)
    return found
  }

  const toPr = (row: Row, latest: Cycle | null): CachedPr => {
    const fetchedAt = str(row, 'fetched_at')
    const cycleId = int(row, 'cycle')
    return {
      repo: str(row, 'repo'),
      number: int(row, 'number'),
      state: str(row, 'state') === 'open' ? 'open' : 'closed',
      updatedAt: str(row, 'updated_at'),
      headOid: str(row, 'head_oid'),
      fetchedAt,
      cycle: cycleId,
      lastSeenAt: str(row, 'last_seen_at'),
      pr: JSON.parse(str(row, 'data')) as RawOpenPr,
      freshness: rowFreshness(cycleId, fetchedAt, latest),
    }
  }

  const openRows = (repo: string, latest: Cycle | null): CachedPr[] =>
    all('SELECT * FROM prs WHERE repo = $repo AND state = \'open\' ORDER BY updated_at DESC, number DESC', { repo })
      .map((row) => toPr(row, latest))

  const heldNumbers = (repo: string): Set<number> =>
    new Set(all('SELECT number FROM prs WHERE repo = $repo', { repo }).map((row) => int(row, 'number')))

  const readPr = (repo: string, number: number): CachedPr | null => {
    const row = get('SELECT * FROM prs WHERE repo = $repo AND number = $number', { repo, number })
    return row === undefined ? null : toPr(row, latestCycle(repo))
  }

  const insertSnapshot = (snapshot: {
    cycle: number, repo: string, kind: SnapshotKind, page: number | null, at: string, error: string | null, payload: string | null,
  }): void => {
    run('INSERT INTO snapshots (cycle, repo, kind, page, fetched_at, ok, error, payload) VALUES ($cycle, $repo, $kind, $page, $at, $ok, $error, $payload)', {
      cycle: snapshot.cycle,
      repo: snapshot.repo,
      kind: snapshot.kind,
      page: snapshot.page,
      at: snapshot.at,
      ok: snapshot.error === null ? 1 : 0,
      error: snapshot.error,
      payload: snapshot.payload,
    })
  }

  // an unfinished cycle at open means the previous server stopped mid-cycle
  const closeInterrupted = (): void => {
    run('UPDATE cycles SET finished_at = $at, ok = 0, error = $error, error_kind = \'interrupted\' WHERE finished_at IS NULL', {
      at: now(),
      error: 'interrupted: Pit View stopped before the cycle finished',
    })
    // a tick the server stopped under never finished either
    run('UPDATE ticks SET finished_at = $at, state = \'skipped\', skip_reason = \'interrupted\' WHERE finished_at IS NULL', { at: now() })
  }

  const startCycle = (repo: string, trigger: Trigger): Cycle => {
    if (!triggers.includes(trigger)) throw new CacheError(`unknown cycle trigger ${trigger}`)
    const running = runningCycle()
    if (running !== null) throw new CacheError(`cycle ${running.id} is still running`)
    const id = Number(db.prepare('INSERT INTO cycles (repo, trigger, started_at) VALUES ($repo, $trigger, $at)').run({ repo, trigger, at: now() }).lastInsertRowid)
    // no cycle is running here, so any number still held belongs to a cycle that ended without finishCycle; holding only the new one keeps the map at one entry whatever path ended the last
    cycleSequence.clear()
    cycleSequence.set(id, ++sequence)
    return requireRunning(id)
  }

  // reads are ordered by when they began, which the clock cannot give (it has one-second resolution). One counter owned by this cache instance: a cycle takes a number when it starts, and a one-PR refresh takes one before its GitHub read begins. A PR remembers the number of the newest read that wrote or closed it, and a repo remembers as its floor the start number of its newest cycle whose omissions are authoritative, which is a read of the whole repo. A read may write a PR only if its number is older than neither. Held in memory only: no read runs across a restart
  let sequence = 0
  // the start number of the running cycle only: finishCycle drops it once the cycle's end is committed, and startCycle drops any left over, so the map never holds more than one entry
  const cycleSequence = new Map<number, number>()
  const writtenBy = new Map<string, number>()
  // keyed by repo exactly as prs is, so one floor covers exactly the rows of one repo. One running cycle at a time means start numbers finish in order, so the newest floor is also the highest
  const floors = new Map<string, number>()
  const beginRefresh = (): number => ++sequence
  const writerKey = (repo: string, number: number): string => `${repo}#${number}`
  // true when a read numbered order may write the PR, and then records it as the newest writer
  const claim = (repo: string, number: number, order: number): boolean => {
    if (order < (floors.get(repo) ?? 0)) return false
    const key = writerKey(repo, number)
    const newest = writtenBy.get(key)
    if (newest !== undefined && newest > order) return false
    writtenBy.set(key, order)
    return true
  }

  const writeOpenPage = (cycleId: number, page: OpenPage): CachedPr[] => transaction(() => {
    const { repo } = requireRunning(cycleId)
    const at = now()
    const cycleStarted = cycleSequence.get(cycleId) ?? 0
    insertSnapshot({ cycle: cycleId, repo, kind: 'open-page', page: page.page, at, error: null, payload: JSON.stringify(page.raw) })
    const upsert = db.prepare('INSERT INTO prs (repo, number, state, updated_at, head_oid, fetched_at, cycle, last_seen_at, data) VALUES ($repo, $number, \'open\', $updatedAt, $headOid, $at, $cycle, $at, $data) ON CONFLICT (repo, number) DO UPDATE SET state = \'open\', updated_at = excluded.updated_at, head_oid = excluded.head_oid, fetched_at = excluded.fetched_at, cycle = excluded.cycle, last_seen_at = excluded.last_seen_at, data = excluded.data')
    // a PR updated mid-pagination can appear on two pages; the later copy wins
    const written = new Map<number, CachedPr>()
    for (const pr of page.prs) {
      // a page was fetched after its cycle started, so a one-PR refresh whose read began after the cycle started holds newer state than this page can have (even a merge that closed it), and the page does not overwrite it
      if (!claim(repo, pr.number, cycleStarted)) continue
      upsert.run({ repo, number: pr.number, updatedAt: pr.updatedAt, headOid: pr.headRefOid, at, cycle: cycleId, data: JSON.stringify(pr) })
      written.set(pr.number, {
        repo,
        number: pr.number,
        state: 'open',
        updatedAt: pr.updatedAt,
        headOid: pr.headRefOid,
        fetchedAt: at,
        cycle: cycleId,
        lastSeenAt: at,
        pr,
        freshness: { state: 'current', fetchedAt: at, error: null },
      })
    }
    run('UPDATE cycles SET pages_done = pages_done + 1, prs_total = $total, prs_updated = (SELECT count(*) FROM prs WHERE repo = $repo AND cycle = $id AND state = \'open\') WHERE id = $id', {
      id: cycleId,
      repo,
      total: page.totalCount,
    })
    if (page.defaultBranch !== null) setMeta(metaKey('defaultBranch', repo), page.defaultBranch)
    if (!page.hasNextPage) setMeta(metaKey('openListed', repo), { cycle: cycleId, at } satisfies Stamp)
    return [...written.values()]
  })

  const writeClosed = (cycleId: number, result: ClosedResult): CachedClosed => transaction(() => {
    const { repo } = requireRunning(cycleId)
    const at = now()
    insertSnapshot({ cycle: cycleId, repo, kind: 'closed', page: null, at, error: null, payload: JSON.stringify(result) })
    setMeta(metaKey('closedFetched', repo), { cycle: cycleId, at } satisfies Stamp)
    return { cycle: cycleId, fetchedAt: at, result }
  })

  const writePr = (repo: string, pr: RawOpenPr, defaultBranch: string | null, ticket: number = beginRefresh()): CachedPr | null => transaction(() => {
    const at = now()
    const latest = latestCycle(repo)
    // a stale read writes nothing, so any row there stays (and keeps the cycle id it was written with), and with no row there the PR stays absent
    if (!claim(repo, pr.number, ticket)) {
      const kept = get('SELECT * FROM prs WHERE repo = $repo AND number = $number', { repo, number: pr.number })
      return kept === undefined ? null : toPr(kept, latest)
    }
    // no cycle yet is cycle 0, which no real cycle id ever is
    const cycleId = latest?.id ?? 0
    run('INSERT INTO prs (repo, number, state, updated_at, head_oid, fetched_at, cycle, last_seen_at, data) VALUES ($repo, $number, \'open\', $updatedAt, $headOid, $at, $cycle, $at, $data) ON CONFLICT (repo, number) DO UPDATE SET state = \'open\', updated_at = excluded.updated_at, head_oid = excluded.head_oid, fetched_at = excluded.fetched_at, cycle = excluded.cycle, last_seen_at = excluded.last_seen_at, data = excluded.data', {
      repo, number: pr.number, updatedAt: pr.updatedAt, headOid: pr.headRefOid, at, cycle: cycleId, data: JSON.stringify(pr),
    })
    if (defaultBranch !== null) setMeta(metaKey('defaultBranch', repo), defaultBranch)
    return {
      repo,
      number: pr.number,
      state: 'open',
      updatedAt: pr.updatedAt,
      headOid: pr.headRefOid,
      fetchedAt: at,
      cycle: cycleId,
      lastSeenAt: at,
      pr,
      freshness: rowFreshness(cycleId, at, latest),
    }
  })

  const addPr = (repo: string, pr: RawOpenPr, defaultBranch: string | null, ticket: number): CachedPr | null => transaction(() => {
    // held already, whoever wrote it: nothing is claimed, so the read that wrote it stays the newest
    if (get('SELECT number FROM prs WHERE repo = $repo AND number = $number', { repo, number: pr.number }) !== undefined) return null
    if (!claim(repo, pr.number, ticket)) return null
    const at = now()
    const latest = latestCycle(repo)
    const cycleId = latest?.id ?? 0
    run('INSERT INTO prs (repo, number, state, updated_at, head_oid, fetched_at, cycle, last_seen_at, data) VALUES ($repo, $number, \'open\', $updatedAt, $headOid, $at, $cycle, $at, $data)', {
      repo, number: pr.number, updatedAt: pr.updatedAt, headOid: pr.headRefOid, at, cycle: cycleId, data: JSON.stringify(pr),
    })
    if (defaultBranch !== null && getMeta<string>(metaKey('defaultBranch', repo)) === null) setMeta(metaKey('defaultBranch', repo), defaultBranch)
    return {
      repo,
      number: pr.number,
      state: 'open',
      updatedAt: pr.updatedAt,
      headOid: pr.headRefOid,
      fetchedAt: at,
      cycle: cycleId,
      lastSeenAt: at,
      pr,
      freshness: rowFreshness(cycleId, at, latest),
    }
  })

  const closePr = (repo: string, number: number, ticket: number = beginRefresh()): boolean => {
    if (!claim(repo, number, ticket)) return false
    return run('UPDATE prs SET state = \'closed\', fetched_at = $at WHERE repo = $repo AND number = $number AND state = \'open\'', { repo, number, at: now() }) > 0
  }

  const recordError = (cycleId: number, kind: SnapshotKind, page: number | null, error: string): void => {
    const { repo } = requireRunning(cycleId)
    insertSnapshot({ cycle: cycleId, repo, kind, page, at: now(), error, payload: null })
  }

  const prune = (): void => {
    run('DELETE FROM cycles WHERE id NOT IN (SELECT id FROM cycles ORDER BY id DESC LIMIT $keep)', { keep: keepCycles })
    const cutoff = get('SELECT id FROM cycles ORDER BY id DESC LIMIT 1 OFFSET $skip', { skip: keepSnapshotCycles - 1 })
    if (cutoff !== undefined) {
      // the latest successful closed search per repo stays, since the view is built from it
      run('DELETE FROM snapshots WHERE cycle < $cutoff AND id NOT IN (SELECT max(id) FROM snapshots WHERE kind = \'closed\' AND ok = 1 GROUP BY repo)', {
        cutoff: int(cutoff, 'id'),
      })
    }
    const oldest = get('SELECT min(id) AS id FROM cycles')
    if (oldest !== undefined && oldest.id !== null) {
      run('DELETE FROM prs WHERE state = \'closed\' AND cycle < $oldest', { oldest: int(oldest, 'id') })
    }
  }

  const endCycle = (cycleId: number, error: string | null, errorKind: CycleErrorKind | null): FinishResult => transaction(() => {
    const { repo } = requireRunning(cycleId)
    const at = now()
    run('UPDATE cycles SET finished_at = $at, ok = $ok, error = $error, error_kind = $kind WHERE id = $id', {
      id: cycleId,
      at,
      ok: error === null ? 1 : 0,
      error,
      kind: error === null ? null : errorKind,
    })
    const finished = mustCycle(cycleId)
    let removed: number[] = []
    let stale: CachedPr[] = []
    if (error === null) {
      setMeta(metaKey('lastSuccess', repo), { cycle: cycleId, startedAt: finished.startedAt, finishedAt: at } satisfies LastSuccess)
      // only a cycle that saw the whole open list can say what left it, so only that cycle is a read of the whole repo: one that failed or never reached the last page says nothing about a PR it did not list, and leaves the floor where it was
      if (getMeta<Stamp>(metaKey('openListed', repo))?.cycle === cycleId) {
        const cycleStarted = cycleSequence.get(cycleId) ?? 0
        // the cycle wrote each PR it listed with its own number, so a row whose newest read is older is one it did not list, even when that read landed during the cycle and took the cycle's id
        const open = all('SELECT number FROM prs WHERE repo = $repo AND state = \'open\' ORDER BY number', { repo }).map((row) => int(row, 'number'))
        removed = open.filter((number) => (writtenBy.get(writerKey(repo, number)) ?? 0) < cycleStarted)
        for (const number of removed) run('UPDATE prs SET state = \'closed\' WHERE repo = $repo AND number = $number', { repo, number })
        floors.set(repo, cycleStarted)
      }
    } else {
      setMeta(metaKey('lastError', repo), { cycle: cycleId, at, error })
      stale = openRows(repo, finished).filter((row) => row.cycle !== cycleId)
    }
    prune()
    return { cycle: finished, removed, stale }
  })

  const cycleCurrent = (cycleId: number, number: number): boolean => {
    const order = cycleSequence.get(cycleId)
    if (order === undefined) return false
    const found = cycle(cycleId)
    return found !== null && writtenBy.get(writerKey(found.repo, number)) === order
  }

  const finishCycle = (cycleId: number, error: string | null = null, errorKind: CycleErrorKind | null = null): FinishResult => {
    const result = endCycle(cycleId, error, errorKind)
    // dropped only after the commit: a finish that throws leaves the cycle running, and its writes still need the number
    cycleSequence.delete(cycleId)
    return result
  }

  const latestClosed = (repo: string): CachedClosed | null => {
    const row = get('SELECT cycle, fetched_at, payload FROM snapshots WHERE repo = $repo AND kind = \'closed\' AND ok = 1 ORDER BY id DESC LIMIT 1', { repo })
    if (row === undefined) return null
    return { cycle: int(row, 'cycle'), fetchedAt: str(row, 'fetched_at'), result: JSON.parse(str(row, 'payload')) as ClosedResult }
  }

  // the error a section reports: its own failed response in the latest cycle, else the cycle's
  const sectionError = (kind: SnapshotKind, latest: Cycle | null): string | null => {
    if (latest === null || latest.state !== 'failed') return null
    const row = get('SELECT error FROM snapshots WHERE cycle = $id AND kind = $kind AND ok = 0 ORDER BY id DESC LIMIT 1', { id: latest.id, kind })
    return (row === undefined ? null : strOrNull(row, 'error')) ?? latest.error
  }

  const readView = (repo: string): CachedView => {
    const latest = latestCycle(repo)
    const open = openRows(repo, latest)
    const closed = latestClosed(repo)
    const listed = getMeta<Stamp>(metaKey('openListed', repo))
    // the open section is as old as its oldest row; with no rows, as old as the last full list
    const oldestRow = open.reduce<string | null>((oldest, row) => oldest === null || row.fetchedAt < oldest ? row.fetchedAt : oldest, null)
    return {
      repo,
      cycle: latest,
      lastSuccessAt: getMeta<LastSuccess>(metaKey('lastSuccess', repo))?.finishedAt ?? null,
      defaultBranch: getMeta<string>(metaKey('defaultBranch', repo)),
      open,
      closed,
      sections: {
        // rows from a cycle that never finished the list still count as fetched
        open: sectionFreshness(listed !== null || open.length > 0, listed?.cycle ?? null, oldestRow ?? listed?.at ?? null, latest, sectionError('open-page', latest)),
        closed: sectionFreshness(closed !== null, closed?.cycle ?? null, closed?.fetchedAt ?? null, latest, sectionError('closed', latest)),
      },
    }
  }

  const writeWorkflows = (cycleId: number, snapshot: WorkflowsSnapshot): void => transaction(() => {
    const { repo } = requireRunning(cycleId)
    run('INSERT INTO workflow_runs (repo, cycle, fetched_at, format, payload, error, error_kind, error_cycle) VALUES ($repo, $cycle, $at, $format, $payload, NULL, NULL, NULL) ON CONFLICT (repo) DO UPDATE SET cycle = excluded.cycle, fetched_at = excluded.fetched_at, format = excluded.format, payload = excluded.payload, error = NULL, error_kind = NULL, error_cycle = NULL', {
      repo, cycle: cycleId, at: now(), format: workflowsFormat, payload: JSON.stringify(snapshot),
    })
  })

  const recordWorkflowsError = (cycleId: number, error: string, kind: CycleErrorKind): void => {
    const { repo } = requireRunning(cycleId)
    run('INSERT INTO workflow_runs (repo, error, error_kind, error_cycle) VALUES ($repo, $error, $kind, $cycle) ON CONFLICT (repo) DO UPDATE SET error = excluded.error, error_kind = excluded.error_kind, error_cycle = excluded.error_cycle', { repo, error, kind, cycle: cycleId })
  }

  // a payload of another format, or one that does not parse, reads as nothing fetched, so the section waits for the next cycle rather than showing what this build cannot read
  const readWorkflows = (repo: string): CachedWorkflows => {
    const latest = latestCycle(repo)
    const row = get('SELECT * FROM workflow_runs WHERE repo = $repo', { repo })
    let snapshot: WorkflowsSnapshot | null = null
    if (row !== undefined && intOrNull(row, 'format') === workflowsFormat && strOrNull(row, 'payload') !== null) {
      try {
        snapshot = readWorkflowsSnapshot(JSON.parse(str(row, 'payload')))
      } catch {
        snapshot = null
      }
    }
    const cycle = snapshot === null || row === undefined ? null : intOrNull(row, 'cycle')
    const fetchedAt = snapshot === null || row === undefined ? null : strOrNull(row, 'fetched_at')
    // its own failed read in the latest cycle says why; otherwise the latest cycle's failure, then its own last one
    const ownError = row === undefined ? null : strOrNull(row, 'error')
    const error = row !== undefined && latest !== null && intOrNull(row, 'error_cycle') === latest.id ? ownError : latest?.error ?? ownError
    return { snapshot, cycle, freshness: sectionFreshness(snapshot !== null, cycle, fetchedAt, latest, error) }
  }

  const getRun = (id: number): Run | null => {
    const row = get('SELECT * FROM runs WHERE id = $id', { id })
    return row === undefined ? null : toRun(row)
  }

  const mustRun = (id: number): Run => {
    const found = getRun(id)
    if (found === null) throw new CacheError(`run ${id} does not exist`)
    return found
  }

  const createRun = (input: NewRun, dirOf: (id: number) => string): Run => transaction(() => {
    const id = Number(db.prepare('INSERT INTO runs (repo, number, command, args, label, runner, cwd, dir, started_at, status) VALUES ($repo, $number, $command, $args, $label, $runner, $cwd, \'\', $startedAt, $status)').run({
      repo: input.repo,
      number: input.number,
      command: input.command,
      args: JSON.stringify(input.args),
      label: input.label,
      runner: input.runner,
      cwd: input.cwd,
      startedAt: input.startedAt,
      status: input.status,
    }).lastInsertRowid)
    const { repo: _repo, number: _number, ...rest } = input
    return updateRun(id, { ...rest, dir: dirOf(id) })
  })

  // a change to the result, or to the post begun from the run, writes what the result names of its post in the same transaction, so a stop can never leave a result that names a post with nothing on record
  const updateRun = (id: number, changes: RunChanges): Run => atomically(() => {
    const keys = (Object.keys(changes) as (keyof RunChanges)[]).filter((key) => key in runColumns)
    if (keys.length > 0) {
      const params: Params = { id }
      const sets = keys.map((key) => {
        params[key] = runValue(key, changes[key])
        return `${runColumns[key]} = $${key}`
      })
      if (run(`UPDATE runs SET ${sets.join(', ')} WHERE id = $id`, params) === 0) throw new CacheError(`run ${id} does not exist`)
    }
    const updated = mustRun(id)
    if (changes.result !== undefined || changes.postAttemptedAt !== undefined) notePostsOfRun(updated)
    return updated
  })

  const runsFor = (repo: string, number: number, limit = keepRuns): Run[] =>
    all('SELECT * FROM runs WHERE repo = $repo AND number = $number ORDER BY id DESC LIMIT $limit', { repo, number, limit }).map(toRun)

  const latestRuns = (repo: string): Map<number, Run> =>
    new Map(all('SELECT * FROM runs WHERE id IN (SELECT max(id) FROM runs WHERE repo = $repo GROUP BY number)', { repo })
      .map((row) => [int(row, 'number'), toRun(row)]))

  const runsByPr = (repo: string): Map<number, Run[]> => {
    const byPr = new Map<number, Run[]>()
    for (const run of all('SELECT * FROM runs WHERE repo = $repo ORDER BY id DESC', { repo }).map(toRun)) byPr.set(run.number, [...byPr.get(run.number) ?? [], run])
    return byPr
  }

  const runningRuns = (): Run[] => all('SELECT * FROM runs WHERE status = \'running\' ORDER BY id').map(toRun)

  const queuedRuns = (): Run[] => all('SELECT * FROM runs WHERE status = \'queued\' ORDER BY id').map(toRun)

  const unprovedRuns = (): Run[] => all('SELECT * FROM runs WHERE unproved_exit IS NOT NULL ORDER BY id').map(toRun)

  // a run still in flight or waiting in the queue is never pruned, however old, and neither is one whose process may still run, since its files are still to be cleared
  const pruneRuns = (): Run[] => transaction(() => {
    const doomed = all('SELECT * FROM runs WHERE status NOT IN (\'running\', \'queued\') AND unproved_exit IS NULL AND id NOT IN (SELECT id FROM runs ORDER BY id DESC LIMIT $keep) ORDER BY id', { keep: keepRuns }).map(toRun)
    for (const gone of doomed) run('DELETE FROM runs WHERE id = $id', { id: gone.id })
    return doomed
  })

  const getSweep = (id: number): Sweep | null => {
    const row = get('SELECT * FROM sweeps WHERE id = $id', { id })
    return row === undefined ? null : toSweep(row)
  }

  const mustSweep = (id: number): Sweep => {
    const found = getSweep(id)
    if (found === null) throw new CacheError(`sweep ${id} does not exist`)
    return found
  }

  const createSweep = (input: NewSweep, dirOf: (id: number) => string): Sweep => transaction(() => {
    const id = Number(db.prepare('INSERT INTO sweeps (repo, command, args, label, runner, cwd, dir, started_at, status) VALUES ($repo, $command, $args, $label, $runner, $cwd, \'\', $startedAt, $status)').run({
      repo: input.repo,
      command: input.command,
      args: JSON.stringify(input.args),
      label: input.label,
      runner: input.runner,
      cwd: input.cwd,
      startedAt: input.startedAt,
      status: input.status,
    }).lastInsertRowid)
    const { repo: _repo, ...rest } = input
    return updateSweep(id, { ...rest, dir: dirOf(id) })
  })

  // as updateRun: the result and what it names of its rows' posts are one write
  const updateSweep = (id: number, changes: SweepChanges): Sweep => atomically(() => {
    const keys = (Object.keys(changes) as (keyof SweepChanges)[]).filter((key) => key in sweepFields)
    if (keys.length > 0) {
      const params: Params = { id }
      const sets = keys.map((key) => {
        params[key] = sweepValue(key, changes[key])
        return `${sweepFields[key]} = $${key}`
      })
      if (run(`UPDATE sweeps SET ${sets.join(', ')} WHERE id = $id`, params) === 0) throw new CacheError(`sweep ${id} does not exist`)
    }
    const updated = mustSweep(id)
    if (changes.result !== undefined || changes.postAttempts !== undefined) notePostsOfSweep(updated)
    return updated
  })

  const sweepsFor = (repo: string, limit = keepSweeps): Sweep[] =>
    all('SELECT * FROM sweeps WHERE repo = $repo ORDER BY id DESC LIMIT $limit', { repo, limit }).map(toSweep)

  const runningSweeps = (): Sweep[] => all('SELECT * FROM sweeps WHERE status = \'running\' ORDER BY id').map(toSweep)

  const queuedSweeps = (): Sweep[] => all('SELECT * FROM sweeps WHERE status = \'queued\' ORDER BY id').map(toSweep)

  const unprovedSweeps = (): Sweep[] => all('SELECT * FROM sweeps WHERE unproved_exit IS NOT NULL ORDER BY id').map(toSweep)

  // all but the newest sweeps are pruned, but a sweep still in flight or waiting in the queue is never pruned, however old, and neither is one whose process may still run, since its files are still to be cleared
  const pruneSweeps = (): Sweep[] => transaction(() => {
    const doomed = all('SELECT * FROM sweeps WHERE status NOT IN (\'running\', \'queued\') AND unproved_exit IS NULL AND id NOT IN (SELECT id FROM sweeps ORDER BY id DESC LIMIT $keep) ORDER BY id', { keep: keepSweeps }).map(toSweep)
    for (const gone of doomed) run('DELETE FROM sweeps WHERE id = $id', { id: gone.id })
    return doomed
  })

  const allRuns = (): Run[] => all('SELECT * FROM runs ORDER BY id').map(toRun)

  const allSweeps = (): Sweep[] => all('SELECT * FROM sweeps ORDER BY id').map(toSweep)

  const mustTick = (id: number): Tick => {
    const row = get('SELECT * FROM ticks WHERE id = $id', { id })
    if (row === undefined) throw new CacheError(`tick ${id} does not exist`)
    return toTick(row)
  }

  const createTick = (repo: string): Tick => transaction(() => {
    const id = Number(db.prepare('INSERT INTO ticks (repo, started_at) VALUES ($repo, $at)').run({ repo, at: now() }).lastInsertRowid)
    run('DELETE FROM ticks WHERE id NOT IN (SELECT id FROM ticks ORDER BY id DESC LIMIT $keep)', { keep: keepTicks })
    return mustTick(id)
  })

  const updateTick = (id: number, changes: TickChanges): Tick => {
    const keys = (Object.keys(changes) as (keyof TickChanges)[]).filter((key) => key in tickColumns)
    if (keys.length > 0) {
      const params: Params = { id }
      const sets = keys.map((key) => {
        params[key] = changes[key] ?? null
        return `${tickColumns[key]} = $${key}`
      })
      run(`UPDATE ticks SET ${sets.join(', ')} WHERE id = $id`, params)
    }
    return mustTick(id)
  }

  const ticksFor = (repo: string, limit = keepTicks): Tick[] =>
    all('SELECT * FROM ticks WHERE repo = $repo ORDER BY id DESC LIMIT $limit', { repo, limit }).map(toTick)

  const latestTick = (repo: string): Tick | null => ticksFor(repo, 1)[0] ?? null

  const unresolvedPostMarks = (repo: string): Set<number> =>
    new Set(all('SELECT number FROM post_marks WHERE repo = $repo AND resolved_at IS NULL', { repo }).map((row) => int(row, 'number')))

  const beginPostMark = (repo: string, number: number, source: string): void => transaction(() => {
    const standing = get('SELECT source FROM post_marks WHERE repo = $repo AND number = $number AND resolved_at IS NULL', { repo, number })
    if (standing !== undefined) throw new CacheError(`a post on #${number} by ${str(standing, 'source')} was begun earlier and may have landed`)
    run('INSERT INTO post_marks (repo, number, attempted_at, source, resolved_at) VALUES ($repo, $number, $at, $source, NULL) ON CONFLICT (repo, number) DO UPDATE SET attempted_at = excluded.attempted_at, source = excluded.source, resolved_at = NULL', { repo, number, at: now(), source })
  })

  // with a source, only the mark that source began is resolved: a mark another record made since, such as a post on record without its head, stays as it is
  const resolvePostMark = (repo: string, number: number, heads: readonly string[] = [], source?: string): void => atomically(() => {
    const at = now()
    const mark = get('SELECT source FROM post_marks WHERE repo = $repo AND number = $number', { repo, number })
    for (const head of heads) {
      if (fullSha(head)) notePosted(repo, number, head, source ?? (mark === undefined ? 'Pit View' : str(mark, 'source')), at)
    }
    if (source === undefined) run('UPDATE post_marks SET resolved_at = $at WHERE repo = $repo AND number = $number', { repo, number, at })
    else run('UPDATE post_marks SET resolved_at = $at WHERE repo = $repo AND number = $number AND source = $source', { repo, number, at, source })
  })

  const unresolvedPostMark = (repo: string, number: number): string | null => {
    const row = get('SELECT source FROM post_marks WHERE repo = $repo AND number = $number AND resolved_at IS NULL', { repo, number })
    return row === undefined ? null : str(row, 'source')
  }

  const postRecords = (repo: string): Map<number, PostRecord> => {
    const records = new Map<number, { unknown: boolean, heads: Set<string> }>()
    const recordOf = (number: number): { unknown: boolean, heads: Set<string> } => {
      const found = records.get(number) ?? { unknown: false, heads: new Set<string>() }
      records.set(number, found)
      return found
    }
    for (const row of all('SELECT number FROM post_marks WHERE repo = $repo AND resolved_at IS NULL', { repo })) recordOf(int(row, 'number')).unknown = true
    for (const row of all('SELECT number, head FROM posted_heads WHERE repo = $repo', { repo })) recordOf(int(row, 'number')).heads.add(str(row, 'head'))
    return records
  }

  const clearPostMark = (repo: string, number: number, source: string): void => {
    run('DELETE FROM post_marks WHERE repo = $repo AND number = $number AND source = $source', { repo, number, source })
  }

  const sweepReports = (at: number, repo: string): number => transaction(() => {
    const cutoff = new Date(at - reportRetentionDays * 24 * 60 * 60_000).toISOString()
    const deleted = run(reportSweepQuery, { repo, cutoff })
    run(consolidationSweepQuery, { repo })
    run('INSERT INTO report_sweeps (repo, at, cutoff, deleted) VALUES ($repo, $at, $cutoff, $deleted)', { repo, at: new Date(at).toISOString(), cutoff, deleted })
    // the last keepReportSweeps of each repository, in one statement
    run('DELETE FROM report_sweeps WHERE id IN (SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY repo ORDER BY id DESC) AS newer FROM report_sweeps) WHERE newer > $keep)', { keep: keepReportSweeps })
    return deleted
  })

  const lastReportSweep = (repo: string): string | null => {
    const row = get('SELECT at FROM report_sweeps WHERE repo = $repo ORDER BY id DESC LIMIT 1', { repo })
    return row === undefined ? null : str(row, 'at')
  }

  migrate()
  repairPosts()
  closeInterrupted()

  return {
    startCycle,
    writeOpenPage,
    writeClosed,
    beginRefresh,
    writePr,
    addPr,
    heldNumbers,
    closePr,
    recordError,
    cycleCurrent,
    finishCycle,
    readView,
    writeWorkflows,
    recordWorkflowsError,
    readWorkflows,
    readPr,
    cycle,
    latestCycle,
    runningCycle,
    prune,
    createRun,
    updateRun,
    getRun,
    runsFor,
    latestRuns,
    runsByPr,
    runningRuns,
    queuedRuns,
    unprovedRuns,
    pruneRuns,
    createSweep,
    updateSweep,
    getSweep,
    sweepsFor,
    runningSweeps,
    queuedSweeps,
    unprovedSweeps,
    pruneSweeps,
    allRuns,
    allSweeps,
    createTick,
    updateTick,
    ticksFor,
    latestTick,
    unresolvedPostMarks,
    unresolvedPostMark,
    beginPostMark,
    resolvePostMark,
    postRecords,
    atomically,
    clearPostMark,
    sweepReports,
    lastReportSweep,
    close: () => db.close(),
    cycleSequences: () => cycleSequence.size,
    db,
  }
}
