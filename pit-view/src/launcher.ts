// src/launcher.ts
import { spawn as spawnChild } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, constants, openSync, watch as watchDir } from 'node:fs'
import { chmod, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Cache, KeyWarning, MarkCleared, NewRun, NewSweep, Origin, PostRecord, QueueReason, Run, RunChanges, RunStatus, Session, SessionStart, Sweep, SweepChanges, SweepRowReport, UnprovedExit } from './cache.ts'
import { defaultHermesProfile, expandHome, extraInstructionsProblem, isRegistryRunner, normalizeExtraInstructions, registryRunners, resumeLimitBytes, tildePath } from './config.ts'
import type { AgentSettings, AutoReviewSettings, Clock, Config, ExtraInstructions, RunnerName, RunRunner } from './config.ts'
import { listVerdict, structuredFindingsProblem, unlistedFindings, unlistedWords, withRenderedFindings } from './findings.ts'
import type { StructuredFinding } from './findings.ts'
import { findingsCheckFile, findingsCheckSchema, findingsCheckScript, findingsCheckScriptText, sha256Of } from './findingscheck.ts'
import type { FindingsCheckRecord } from './findingscheck.ts'
import { ciStateOf, failingChecksOf, hasStandingChangeRequest, isBotLogin, isMine, markedStack, markedStackMembers, markedStackTop, viewerReview } from './derive.ts'
import type { CiReading } from './derive.ts'
import type { Stack } from './derive.ts'
import { fetchViewerLogin, refusedByGitHubWords, viewerPosts } from './github.ts'
import type { Gh, RawOpenPr, Runner } from './github.ts'
import { providerFailureKinds, providerFailureOf } from './providerfailure.ts'
import type { ProviderFailure } from './providerfailure.ts'
import { providerForNew, providerProblems } from './providers.ts'
import { runnersUnread } from './runners.ts'
import type { RunnerAvailability } from './runners.ts'
import { builtInRegistry, modelRunners, projectModels, resolveModels, roleFor, scanRegistry, slotShapeProblem, tandemPairProblem } from './models.ts'
import type { ModelEntry, ModelRole, ModelSource, RecordedRole, RequestModels, RunModels } from './models.ts'
import { commandRefusal, noneMissing } from './commands.ts'
import type { MissingCommands } from './commands.ts'
import { heldEventMargin, holdsKey, replaceKeys, shownEvent, shownEventLength, withoutKeys, withoutKeysDeep } from './keyclear.ts'
import type { HeldKeys, KeyHolder } from './keyholder.ts'
import { hermesUnread, keyPrefix, keyStatus, profileEnvPath, readOpenRouterKey, readProfileEnvKey } from './openrouter.ts'
import type { HermesState, KeyRead } from './openrouter.ts'
import type { Timers } from './poller.ts'
import { parseVerdict, prReportName, reportHash } from './reports.ts'
import type { StoredReview } from './reportstore.ts'
import { conductorSettingsOf, handedNote } from './tandem.ts'
import type { ConductorRecord, ConsolidationRecord, Reuse, TandemPlan } from './tandem.ts'
import { decisionPlanOf } from './decisionlog.ts'
import type { Check } from './decisionlog.ts'
import type { Decider } from './decisions.ts'
import { asksEndOfRun, decideEndOfRun } from './endofrun.ts'
import { tandemPlan } from './tandemplan.ts'
import type { PlanEntry } from './tandemplan.ts'
import { iso } from './time.ts'
import { resolveP3Label } from './p3.ts'

// starts, watches and stops review sessions (section 8 of DESIGN.md, Launching runs). It needs
// no page: phase 4's scheduler calls start the same way the HTTP endpoint does

// the emit-json contract, as pit-crew's prompts/review/emit-json.md pins it

export type StepName = 'resolveBase' | 'review' | 'consolidate' | 'writeReport' | 'post'
export const stepNames: readonly StepName[] = ['resolveBase', 'review', 'consolidate', 'writeReport', 'post']
export type StepState = 'started' | 'done' | 'skipped'
export const stepStates: readonly StepState[] = ['started', 'done', 'skipped']
// a review step's line may name the reviewer of a review in tandem it is about: such a line says where that reviewer is and never where the step is
export type ReviewPart = 'primary' | 'secondary'
export const reviewParts: readonly ReviewPart[] = ['primary', 'secondary']
export type StepEvent = { at: string, step: StepName, state: StepState, note: string | null, part?: ReviewPart }

export type ResultStatus = 'done' | 'failed' | 'needsInput'
export type Priority = 'P0' | 'P1' | 'P2' | 'P3'
// a finding as result.json lists it. A review-pr run lists each one as data, with file (the path it is chiefly about, or null for one about the PR as a whole), line (the first line it cites there, or null), and body (its explanation in Markdown), from which Pit View renders the report's ## Findings section (src/findings.ts); a result written before findings were data has none of the three
export type Finding = { priority: Priority, summary: string, files: string[], file?: string | null, line?: number | null, body?: string }
export type PostForm = 'approve' | 'requestChanges' | 'comment'
// head is the full SHA of the head a post from Pit View went onto, which it records beside the form and the URL; a post a reviewer made itself names none, having gone onto the commit it reviewed (section 10 of DESIGN.md, Posting, One post per PR and head)
export type Posted = { form: PostForm, url: string, head?: string }
// ciPending and headMoved mark a review that posted nothing because CI had not finished or the head moved off the commit it reviewed; a result written before they existed has null for either
// degraded and reportRefused are written by Pit View's conductor alone: degraded on a review in tandem that ended with a reviewer missing (never offered for a post), and reportRefused on one whose report its check before any post refused (postGate in src/tandem.ts), which Post it and the post button offer so the owner can review the hit and override on a second click
export type NotPostedReason = 'noPost' | 'ownPr' | 'awaitingAnswer' | 'ghFailed' | 'postBlocked' | 'ciPending' | 'headMoved' | 'degraded' | 'reportRefused'
export const notPostedReasons: readonly NotPostedReason[] = ['noPost', 'ownPr', 'awaitingAnswer', 'ghFailed', 'postBlocked', 'ciPending', 'headMoved', 'degraded', 'reportRefused']
export type Verdict = 'changesRequested' | 'clean'
export type Recommendation = 'approve' | 'fixBeforeMerge' | 'hold' | 'doNotMerge'
export type CiState = 'green' | 'failed' | 'pending' | 'none'

export type ReviewResult = {
  schema: 'pit-crew/review-result@1'
  command: 'review-pr' | 'review-stack' | 'review-dependabot'
  status: ResultStatus
  target: { repo: string, pr: number | null } | { repo: string, stack: number[], top: number } | null
  reviewed: { kind: 'commit', sha: string } | null
  verdict: Verdict | null
  recommendation: Recommendation | null
  findings: Finding[]
  ci: CiState | null
  fixAttempts: number
  posted: Posted | null
  notPostedReason: NotPostedReason | null
  report: string | null
  question: string | null
  error: string | null
}

export type SweepResult = {
  schema: 'pit-crew/sweep-result@1'
  command: 'review-dependabot-sweep'
  status: ResultStatus
  // repo and counts are null only for a failed or needsInput sweep that stopped before it had them
  repo: string | null
  counts: { swept: number, fresh: number, reused: number, failed: number } | null
  // null when the sweep may post; noPost when it ran with --no-post. A result written before the field existed has none, and reads as null
  notPostedReason: 'noPost' | null
  rows: unknown[]
  mergeOrder: unknown[]
  summary: string | null
  question: string | null
  error: string | null
}

// fix-pr's response, pinned with it as pit-crew/fix-result@1 (section 8 of DESIGN.md)
export type FixTriage = 'needsJudgment' | 'noChange' | 'disagree' | 'outOfScope' | 'clear'
export const fixTriages: readonly FixTriage[] = ['needsJudgment', 'noChange', 'disagree', 'outOfScope', 'clear']
export type FixOutcome = 'fixed' | 'notFixed' | 'awaitingAnswer'
export const fixOutcomes: readonly FixOutcome[] = ['fixed', 'notFixed', 'awaitingAnswer']
export type CheckResult = 'passed' | 'failed' | 'notRun'
export type NotPushedReason = 'nothingToFix' | 'awaitingAnswer' | 'checksFailed' | 'checksNotRun' | 'pushFailed'
export const notPushedReasons: readonly NotPushedReason[] = ['nothingToFix', 'awaitingAnswer', 'checksFailed', 'checksNotRun', 'pushFailed']

export type FixSource = 'remote' | 'local' | 'both'
export const fixSourceNames: readonly FixSource[] = ['remote', 'local', 'both']
export type FixPriority = 'P0' | 'P1' | 'P2' | 'P3'
export const fixPriorities: readonly FixPriority[] = ['P0', 'P1', 'P2', 'P3']

export type FixRequest = {
  // the review thread's or the review's node id
  id: string
  // a finding is one of a self-review report's, and a prompt request one of the relevancy check's prompt handed to the run; neither has a URL or a reviewer
  kind: 'thread' | 'review' | 'finding' | 'prompt'
  author: string | null
  // null for a review
  path: string | null
  // the thread's line, or its original line when outdated; null for a review or a whole file
  line: number | null
  outdated: boolean
  // null for a finding
  url: string | null
  summary: string
  triage: FixTriage
  outcome: FixOutcome
  // full SHAs
  commits: string[]
  // which source it came from, and the P# it carries; a result that lacks them is still read
  source?: 'remote' | 'local' | 'prompt'
  priority?: FixPriority | null
}

// a request or finding the severity floor skipped: not triaged, listed so the owner sees what was left
export type FixSkipped = { source: 'remote' | 'local', id: string, priority: FixPriority, path: string | null, line: number | null, summary: string }

export type FixCheck = { name: string, result: CheckResult }
export type FixCommit = { sha: string, subject: string }
export type Pushed = { branch: string, head: string, commits: FixCommit[] }
// a Resolve P3s session's new PR (section 8 of DESIGN.md, Resolve P3s): the branch it pushes, the primary branch the new PR targets, and that PR once it is open, null until then
export type NewPr = { branch: string, base: string, opened: { number: number, url: string } | null }

export type FixResult = {
  schema: 'pit-crew/fix-result@1'
  command: 'fix-pr'
  status: ResultStatus
  target: { repo: string, pr: number, branch: string } | null
  // the PR head the run read and triaged against
  head: { sha: string } | null
  requests: FixRequest[]
  // the source the run addressed and the severity floor it applied; null when it stopped before it resolved them. A result that lacks all three is still read
  source?: FixSource | null
  severity?: FixPriority | null
  skipped?: FixSkipped[]
  checks: FixCheck[]
  pushed: Pushed | null
  notPushedReason: NotPushedReason | null
  // set by a run with --new-pr alone, which pushes a new branch and opens a PR from it in place of pushing to the PR's own branch; a result that lacks it, or a run without the flag, has null
  newPr?: NewPr | null
  worktree: string | null
  report: string | null
  // the handoff document the run wrote at its end (section 14 of DESIGN.md, Handoffs), ~/agents/output/HANDOFF-<n>.md; null when it wrote none. A result that lacks it is still read
  handoff?: string | null
  question: string | null
  error: string | null
}

// fix-ci's response, pinned with it as pit-crew/fix-ci-result@1 (section 8 of DESIGN.md, the CI fix command): each check failing on the PR's head, how the run triaged it, and the tooling fix it would need; the push and its reasons are fix-pr's
export type FixCiTriage = 'clear' | 'flaky' | 'needsJudgment' | 'noChange'
export const fixCiTriages: readonly FixCiTriage[] = ['clear', 'flaky', 'needsJudgment', 'noChange']

// a tooling fix that would be needed: the command never edits a tooling file, so it names the file and why the cause is there
export type ToolingFix = { path: string, why: string }

export type FixCiFailure = {
  // the check's name, as gh pr checks gives it
  name: string
  // the GitHub Actions workflow, or null for a check another app ran
  workflow: string | null
  required: boolean
  url: string | null
  summary: string
  triage: FixCiTriage
  tooling: ToolingFix | null
  outcome: FixOutcome
  // full SHAs
  commits: string[]
}

// a failing check whose run belongs to an older commit than the head: never addressed
export type StaleCheck = { name: string, sha: string, url: string | null }

export type FixCiResult = {
  schema: 'pit-crew/fix-ci-result@1'
  command: 'fix-ci'
  status: ResultStatus
  target: { repo: string, pr: number, branch: string } | null
  // the PR head the run read and pinned every check to
  head: { sha: string } | null
  failures: FixCiFailure[]
  stale: StaleCheck[]
  checks: FixCheck[]
  pushed: Pushed | null
  notPushedReason: NotPushedReason | null
  worktree: string | null
  report: string | null
  question: string | null
  error: string | null
}

// update-pr's response, pinned with it as pit-crew/update-result@1 (section 8 of DESIGN.md): how the PR's branch was brought up to date with the primary branch
export type UpdateMethod = 'rebase' | 'merge'
export const updateMethods: readonly UpdateMethod[] = ['rebase', 'merge']
export type NotUpdatedReason = 'upToDate' | 'awaitingAnswer' | 'checksFailed' | 'checksNotRun' | 'pushFailed'
export const notUpdatedReasons: readonly NotUpdatedReason[] = ['upToDate', 'awaitingAnswer', 'checksFailed', 'checksNotRun', 'pushFailed']
export type UpdateConflict = { path: string, resolution: string }
// a rebase is pushed with --force-with-lease, a merge without force
export type UpdatePushed = { branch: string, head: string, forced: boolean }

export type UpdateResult = {
  schema: 'pit-crew/update-result@1'
  command: 'update-pr'
  status: ResultStatus
  // base is the primary branch the run updated from
  target: { repo: string, pr: number, branch: string, base: string } | null
  // the PR head the run read, which is also its lease
  head: { sha: string } | null
  // the primary branch's commit the run updated onto
  upstream: { sha: string } | null
  method: UpdateMethod | null
  methodReason: string | null
  conflicts: UpdateConflict[]
  checks: FixCheck[]
  pushed: UpdatePushed | null
  notPushedReason: NotUpdatedReason | null
  worktree: string | null
  // the handoff document the run wrote at its end, as fix-result@1's; a result that lacks it is still read
  handoff?: string | null
  question: string | null
  error: string | null
}

// relevancy-pr's response, pinned with it as pit-crew/relevancy-result@1 (section 8 of DESIGN.md): whether the viewer's own PR is still needed against its base branch, why, whether it needs updates, and the prompt a Fix session takes when it does. The command is read-only, so the result names no push and no report
export type RelevancyVerdict = 'relevant' | 'irrelevant'
export const relevancyVerdicts: readonly RelevancyVerdict[] = ['relevant', 'irrelevant']

export type RelevancyResult = {
  schema: 'pit-crew/relevancy-result@1'
  command: 'relevancy-pr'
  status: ResultStatus
  // base is the PR's base branch, which the check judged against
  target: { repo: string, pr: number, base: string } | null
  // the PR head the run read, and the base branch's commit it judged against
  head: { sha: string } | null
  upstream: { sha: string } | null
  // null exactly when the run stopped before judging, and then reason and needsUpdates are null too
  verdict: RelevancyVerdict | null
  reason: string | null
  needsUpdates: boolean | null
  // the prompt for a Fix session, set exactly when needsUpdates is true
  fixPrompt: string | null
  question: string | null
  error: string | null
}

export type RunResultJson = ReviewResult | SweepResult | FixResult | FixCiResult | UpdateResult | RelevancyResult

export type Parsed<T> = { ok: true, value: T } | { ok: false, error: string }

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isStringOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string'

const oneOfOrNull = (value: unknown, allowed: readonly string[]): boolean => value === null || allowed.includes(value as string)

class Invalid extends Error {
  override name = 'Invalid'
}

const check = (ok: boolean, message: string): void => {
  if (!ok) throw new Invalid(message)
}

const relevancyFields = ['schema', 'command', 'status', 'target', 'head', 'upstream', 'verdict', 'reason', 'needsUpdates', 'fixPrompt', 'question', 'error']
const updateFields = ['schema', 'command', 'status', 'target', 'head', 'upstream', 'method', 'methodReason', 'conflicts', 'checks', 'pushed', 'notPushedReason', 'worktree', 'question', 'error']
const fixFields = ['schema', 'command', 'status', 'target', 'head', 'requests', 'checks', 'pushed', 'notPushedReason', 'worktree', 'report', 'question', 'error']
const fixCiFields = ['schema', 'command', 'status', 'target', 'head', 'failures', 'stale', 'checks', 'pushed', 'notPushedReason', 'worktree', 'report', 'question', 'error']
const reviewFields = ['schema', 'command', 'status', 'target', 'reviewed', 'verdict', 'recommendation', 'findings', 'ci', 'fixAttempts', 'posted', 'notPostedReason', 'report', 'question', 'error']
// notPostedReason is absent from a sweep result written before the field existed, so it is not required here
const sweepFields = ['schema', 'command', 'status', 'repo', 'counts', 'rows', 'mergeOrder', 'summary', 'question', 'error']

// the status rules both schemas share: failed carries its error, needsInput its question
const checkStatus = (value: Record<string, unknown>): void => {
  check(['done', 'failed', 'needsInput'].includes(value.status as string), 'status must be done, failed or needsInput')
  check(isStringOrNull(value.question) && isStringOrNull(value.error), 'question and error must be strings or null')
  if (value.status === 'needsInput') check(typeof value.question === 'string' && value.question !== '', 'a needsInput result must carry its question')
  if (value.status === 'failed') check(typeof value.error === 'string' && value.error !== '', 'a failed result must carry its error')
}

// result.json is written by an agent that read other people's PR text, and the page links to
// posted.url, so the URL must be an absolute http or https one, with nothing a browser would
// strip or decode into another scheme: no whitespace or control characters, no relative form
export const isHttpUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || value === '' || value !== value.trim() || /[\u0000-\u0020\u007f-\u009f]/.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

const checkPosted = (posted: unknown): void => {
  if (posted === null) return
  check(isObject(posted) && ['approve', 'requestChanges', 'comment'].includes(posted.form as string) && isHttpUrl(posted.url), 'posted must be null or { form, url } with an http or https url')
}

const checkReview = (value: Record<string, unknown>): void => {
  // a review with no findings list is a list missing, never a review that found nothing
  check('findings' in value, 'findings is missing: a review lists its findings in result.json, [] when it found none')
  for (const field of reviewFields) check(field in value, `${field} is missing`)
  check(['review-pr', 'review-stack', 'review-dependabot'].includes(value.command as string), 'command must be review-pr, review-stack or review-dependabot')
  checkStatus(value)
  check(value.target === null || (isObject(value.target) && typeof value.target.repo === 'string' && (!('pr' in value.target) || value.target.pr === null || isPositiveInteger(value.target.pr)) && (!('stack' in value.target) || (Array.isArray(value.target.stack) && value.target.stack.every(isPositiveInteger) && value.target.stack.length > 0 && value.target.top === value.target.stack.at(-1)))), 'target must be null or an object with a repo, a pr that is null or a positive integer, and a stack of positive integers that ends with its top')
  check(value.reviewed === null || (isObject(value.reviewed) && value.reviewed.kind === 'commit' && typeof value.reviewed.sha === 'string'), 'reviewed must be null or { kind: commit, sha }')
  check(oneOfOrNull(value.verdict, ['changesRequested', 'clean']), 'verdict must be changesRequested, clean or null')
  check(oneOfOrNull(value.recommendation, ['approve', 'fixBeforeMerge', 'hold', 'doNotMerge']), 'recommendation must be one of the four or null')
  check(Array.isArray(value.findings) && value.findings.every((finding) =>
    isObject(finding) && ['P0', 'P1', 'P2', 'P3'].includes(finding.priority as string) && typeof finding.summary === 'string' && Array.isArray(finding.files)), 'findings must be a list of { priority, summary, files }')
  check(oneOfOrNull(value.ci, ['green', 'failed', 'pending', 'none']), 'ci must be green, failed, pending, none or null')
  check(Number.isInteger(value.fixAttempts) && (value.fixAttempts as number) >= 0, 'fixAttempts must be a whole number')
  checkPosted(value.posted)
  check(oneOfOrNull(value.notPostedReason, notPostedReasons), 'notPostedReason must be one of the nine or null')
  check(isStringOrNull(value.report), 'report must be a path or null')
}

const checkSweep = (value: Record<string, unknown>): void => {
  for (const field of sweepFields) check(field in value, `${field} is missing`)
  check(value.command === 'review-dependabot-sweep', 'command must be review-dependabot-sweep')
  checkStatus(value)
  // a sweep that stops early may not have resolved the repository or written the summary; only a done one always has both
  const stoppedEarly = value.status !== 'done'
  check(typeof value.repo === 'string' || (stoppedEarly && value.repo === null), 'repo must be a string')
  const counts = value.counts
  check((stoppedEarly && counts === null) || (isObject(counts) && ['swept', 'fresh', 'reused', 'failed'].every((key) => Number.isInteger(counts[key]))), 'counts must hold swept, fresh, reused and failed')
  check(Array.isArray(value.rows) && Array.isArray(value.mergeOrder), 'rows and mergeOrder must be lists')
  check(isStringOrNull(value.summary), 'summary must be a path or null')
  if (!('notPostedReason' in value)) value.notPostedReason = null
  check(oneOfOrNull(value.notPostedReason, ['noPost']), 'notPostedReason must be noPost or null')
}

// git's full 40-character object name; a short one cannot be compared with a PR's head
export const isFullSha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value)

const isPositiveInteger = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0

const checkFixRequest = (request: unknown, index: number): void => {
  const at = `requests[${index}]`
  check(isObject(request), `${at} must be an object`)
  const value = request as Record<string, unknown>
  check(typeof value.id === 'string' && value.id !== '', `${at}.id must be a node id`)
  check(value.kind === 'thread' || value.kind === 'review' || value.kind === 'finding' || value.kind === 'prompt', `${at}.kind must be thread, review, finding or prompt`)
  check(isStringOrNull(value.author), `${at}.author must be a login or null`)
  check(isStringOrNull(value.path), `${at}.path must be a path or null`)
  check(value.line === null || isPositiveInteger(value.line), `${at}.line must be a line number or null`)
  check(typeof value.outdated === 'boolean', `${at}.outdated must be true or false`)
  // the page may link it, so it is held to the same rule as posted.url
  if (value.kind === 'finding') check(value.url === null, `${at}.url must be null for a finding`)
  else if (value.kind === 'prompt') check(value.url === null, `${at}.url must be null for a prompt request`)
  else check(isHttpUrl(value.url), `${at}.url must be an absolute http or https url`)
  check(typeof value.summary === 'string', `${at}.summary must be a string`)
  check(fixTriages.includes(value.triage as FixTriage), `${at}.triage must be needsJudgment, noChange, disagree, outOfScope or clear`)
  check(fixOutcomes.includes(value.outcome as FixOutcome), `${at}.outcome must be fixed, notFixed or awaitingAnswer`)
  check(Array.isArray(value.commits) && value.commits.every(isFullSha), `${at}.commits must be a list of full SHAs`)
  check(!('source' in value) || value.source === 'remote' || value.source === 'local' || value.source === 'prompt', `${at}.source must be remote, local or prompt`)
  // emit-json.md gives a prompt request source prompt and no other request that source
  check((value.kind === 'prompt') === (value.source === 'prompt'), `${at}.kind prompt and source prompt go together`)
  check(!('priority' in value) || oneOfOrNull(value.priority, fixPriorities), `${at}.priority must be P0, P1, P2, P3 or null`)
}

const checkSkipped = (entry: unknown, index: number): void => {
  const at = `skipped[${index}]`
  check(isObject(entry), `${at} must be an object`)
  const value = entry as Record<string, unknown>
  check(value.source === 'remote' || value.source === 'local', `${at}.source must be remote or local`)
  check(typeof value.id === 'string' && value.id !== '', `${at}.id must be an id`)
  check(fixPriorities.includes(value.priority as FixPriority), `${at}.priority must be P0, P1, P2 or P3`)
  check(isStringOrNull(value.path), `${at}.path must be a path or null`)
  check(value.line === null || isPositiveInteger(value.line), `${at}.line must be a line number or null`)
  check(typeof value.summary === 'string', `${at}.summary must be a string`)
}

const checkPushed = (pushed: unknown): void => {
  if (pushed === null) return
  check(isObject(pushed) && typeof pushed.branch === 'string' && pushed.branch !== '' && isFullSha(pushed.head) && Array.isArray(pushed.commits) && pushed.commits.length > 0 &&
    pushed.commits.every((commit) => isObject(commit) && isFullSha(commit.sha) && typeof commit.subject === 'string'),
  'pushed must be null or { branch, head, commits: [{ sha, subject }] } with full SHAs and at least one commit')
}

const checkNewPr = (newPr: unknown): void => {
  if (newPr === null) return
  const opened = isObject(newPr) ? newPr.opened : undefined
  check(isObject(newPr) && typeof newPr.branch === 'string' && newPr.branch !== '' && typeof newPr.base === 'string' && newPr.base !== '' &&
    (opened === null || (isObject(opened) && isPositiveInteger(opened.number) && isHttpUrl(opened.url))),
  'newPr must be null or { branch, base, opened: null or { number, url } } with an absolute http or https url')
}

// the handoff a fix or an update names is optional, so a result written before the field existed is still read
const checkHandoff = (value: Record<string, unknown>): void => {
  check(!('handoff' in value) || value.handoff === null || (typeof value.handoff === 'string' && value.handoff !== ''), 'handoff must be a path or null')
}

const checkFix = (value: Record<string, unknown>): void => {
  for (const field of fixFields) check(field in value, `${field} is missing`)
  check(value.command === 'fix-pr', 'command must be fix-pr')
  checkStatus(value)
  const target = value.target
  check(target === null || (isObject(target) && typeof target.repo === 'string' && isPositiveInteger(target.pr) && typeof target.branch === 'string' && target.branch !== ''),
    'target must be null or { repo, pr, branch }')
  const head = value.head
  check(head === null || (isObject(head) && isFullSha(head.sha)), 'head must be null or { sha } with a full 40-character SHA')
  check(Array.isArray(value.requests), 'requests must be a list')
  ;(value.requests as unknown[]).forEach(checkFixRequest)
  // the source, the floor, and what the floor skipped are optional so a result that lacks them is still read
  check(!('source' in value) || oneOfOrNull(value.source, fixSourceNames), 'source must be remote, local, both or null')
  check(!('severity' in value) || oneOfOrNull(value.severity, fixPriorities), 'severity must be P0, P1, P2, P3 or null')
  check(!('skipped' in value) || Array.isArray(value.skipped), 'skipped must be a list')
  if (Array.isArray(value.skipped)) value.skipped.forEach(checkSkipped)
  check(Array.isArray(value.checks) && value.checks.every((entry) =>
    isObject(entry) && typeof entry.name === 'string' && ['passed', 'failed', 'notRun'].includes(entry.result as string)), 'checks must be a list of { name, result: passed, failed or notRun }')
  checkPushed(value.pushed)
  if ('newPr' in value) checkNewPr(value.newPr)
  check(oneOfOrNull(value.notPushedReason, notPushedReasons), 'notPushedReason must be nothingToFix, awaitingAnswer, checksFailed, checksNotRun, pushFailed or null')
  check(value.pushed === null || value.notPushedReason === null, 'notPushedReason must be null when pushed')
  check(isStringOrNull(value.worktree), 'worktree must be a path or null')
  check(isStringOrNull(value.report), 'report must be a path or null')
  checkHandoff(value)
}

const checkFixCiFailure = (failure: unknown, index: number): void => {
  const at = `failures[${index}]`
  check(isObject(failure), `${at} must be an object`)
  const value = failure as Record<string, unknown>
  check(typeof value.name === 'string' && value.name !== '', `${at}.name must be the check's name`)
  check(isStringOrNull(value.workflow), `${at}.workflow must be a workflow name or null`)
  check(typeof value.required === 'boolean', `${at}.required must be true or false`)
  // the page may link it, so it is held to the same rule as posted.url
  check(value.url === null || isHttpUrl(value.url), `${at}.url must be null or an absolute http or https url`)
  check(typeof value.summary === 'string', `${at}.summary must be a string`)
  check(fixCiTriages.includes(value.triage as FixCiTriage), `${at}.triage must be clear, flaky, needsJudgment or noChange`)
  const tooling = value.tooling
  check(tooling === null || (isObject(tooling) && typeof tooling.path === 'string' && tooling.path !== '' && typeof tooling.why === 'string'), `${at}.tooling must be null or { path, why }`)
  check(fixOutcomes.includes(value.outcome as FixOutcome), `${at}.outcome must be fixed, notFixed or awaitingAnswer`)
  check(Array.isArray(value.commits) && value.commits.every(isFullSha), `${at}.commits must be a list of full SHAs`)
}

const checkFixCi = (value: Record<string, unknown>): void => {
  for (const field of fixCiFields) check(field in value, `${field} is missing`)
  check(value.command === 'fix-ci', 'command must be fix-ci')
  checkStatus(value)
  const target = value.target
  check(target === null || (isObject(target) && typeof target.repo === 'string' && isPositiveInteger(target.pr) && typeof target.branch === 'string' && target.branch !== ''),
    'target must be null or { repo, pr, branch }')
  const head = value.head
  check(head === null || (isObject(head) && isFullSha(head.sha)), 'head must be null or { sha } with a full 40-character SHA')
  check(Array.isArray(value.failures), 'failures must be a list')
  ;(value.failures as unknown[]).forEach(checkFixCiFailure)
  check(Array.isArray(value.stale) && value.stale.every((entry) =>
    isObject(entry) && typeof entry.name === 'string' && entry.name !== '' && isFullSha(entry.sha) && (entry.url === null || isHttpUrl(entry.url))), 'stale must be a list of { name, sha, url } with full SHAs and http or https urls or null')
  check(Array.isArray(value.checks) && value.checks.every((entry) =>
    isObject(entry) && typeof entry.name === 'string' && ['passed', 'failed', 'notRun'].includes(entry.result as string)), 'checks must be a list of { name, result: passed, failed or notRun }')
  checkPushed(value.pushed)
  check(oneOfOrNull(value.notPushedReason, notPushedReasons), 'notPushedReason must be nothingToFix, awaitingAnswer, checksFailed, checksNotRun, pushFailed or null')
  check(value.pushed === null || value.notPushedReason === null, 'notPushedReason must be null when pushed')
  check(isStringOrNull(value.worktree), 'worktree must be a path or null')
  check(isStringOrNull(value.report), 'report must be a path or null')
}

const checkUpdate = (value: Record<string, unknown>): void => {
  for (const field of updateFields) check(field in value, `${field} is missing`)
  check(value.command === 'update-pr', 'command must be update-pr')
  checkStatus(value)
  const target = value.target
  check(target === null || (isObject(target) && typeof target.repo === 'string' && isPositiveInteger(target.pr) && typeof target.branch === 'string' && target.branch !== '' &&
    typeof target.base === 'string' && target.base !== ''), 'target must be null or { repo, pr, branch, base }')
  for (const field of ['head', 'upstream']) {
    const sha = value[field]
    check(sha === null || (isObject(sha) && isFullSha(sha.sha)), `${field} must be null or { sha } with a full 40-character SHA`)
  }
  check(oneOfOrNull(value.method, updateMethods), 'method must be rebase, merge or null')
  check(isStringOrNull(value.methodReason), 'methodReason must be a string or null')
  check(Array.isArray(value.conflicts) && value.conflicts.every((entry) =>
    isObject(entry) && typeof entry.path === 'string' && entry.path !== '' && typeof entry.resolution === 'string'), 'conflicts must be a list of { path, resolution }')
  check(Array.isArray(value.checks) && value.checks.every((entry) =>
    isObject(entry) && typeof entry.name === 'string' && ['passed', 'failed', 'notRun'].includes(entry.result as string)), 'checks must be a list of { name, result: passed, failed or notRun }')
  const pushed = value.pushed
  check(pushed === null || (isObject(pushed) && typeof pushed.branch === 'string' && pushed.branch !== '' && isFullSha(pushed.head) && typeof pushed.forced === 'boolean'),
    'pushed must be null or { branch, head, forced } with a full SHA')
  check(oneOfOrNull(value.notPushedReason, notUpdatedReasons), 'notPushedReason must be upToDate, awaitingAnswer, checksFailed, checksNotRun, pushFailed or null')
  check(value.pushed === null || value.notPushedReason === null, 'notPushedReason must be null when pushed')
  check(isStringOrNull(value.worktree), 'worktree must be a path or null')
  checkHandoff(value)
}

const checkRelevancy = (value: Record<string, unknown>): void => {
  for (const field of relevancyFields) check(field in value, `${field} is missing`)
  check(value.command === 'relevancy-pr', 'command must be relevancy-pr')
  checkStatus(value)
  const target = value.target
  check(target === null || (isObject(target) && typeof target.repo === 'string' && isPositiveInteger(target.pr) && typeof target.base === 'string' && target.base !== ''),
    'target must be null or { repo, pr, base }')
  for (const field of ['head', 'upstream']) {
    const sha = value[field]
    check(sha === null || (isObject(sha) && isFullSha(sha.sha)), `${field} must be null or { sha } with a full 40-character SHA`)
  }
  check(oneOfOrNull(value.verdict, relevancyVerdicts), 'verdict must be relevant, irrelevant or null')
  check(isStringOrNull(value.reason), 'reason must be a string or null')
  check(value.needsUpdates === null || typeof value.needsUpdates === 'boolean', 'needsUpdates must be true, false or null')
  check(isStringOrNull(value.fixPrompt), 'fixPrompt must be a string or null')
}

// the reason is the one closing comment Close PR prefills, so it is one short line of plain text
export const maxRelevancyReason = 500

// what a verdict is about: the PR and its base branch, the head read, and the base branch's commit judged against
const relevancyEvidence = ['target', 'head', 'upstream'] as const

// a well-formed relevancy result whose fields contradict each other, or whose reason or prompt breaks its rule: the run fails, keeping the result for the drawer. Null when they agree. The prompt is held to the extra instructions' own rule, since a Fix session reads it from extra-instructions.txt
export const relevancyMismatch = (result: RelevancyResult): string | null => {
  const { verdict, reason, needsUpdates, fixPrompt } = result
  if (result.status === 'done' && verdict === null && reason === null && needsUpdates === null) return 'a done relevancy result carries no verdict'
  // a verdict is about one PR at one head judged against one base commit, so a done run that reached one has read all three
  const unread = result.status === 'done' && verdict !== null ? relevancyEvidence.find((field) => result[field] === null) : undefined
  if (unread !== undefined) return `a done relevancy result with a verdict has no ${unread}`
  if (verdict !== null && reason === null) return `reason is null while verdict is ${verdict}`
  if (verdict !== null && needsUpdates === null) return `needsUpdates is null while verdict is ${verdict}`
  if (verdict === null && (reason !== null || needsUpdates !== null)) return `verdict is null while ${reason !== null ? 'reason' : 'needsUpdates'} is set`
  if (verdict === 'irrelevant' && (needsUpdates === true || fixPrompt !== null)) return 'an irrelevant PR needs no updates, so needsUpdates must be false and fixPrompt null'
  // the prompt is written after the verdict, so a run that failed or stopped between the two keeps its own error
  if (result.status === 'done' && needsUpdates === true && fixPrompt === null) return 'needsUpdates is true but fixPrompt is null'
  if (fixPrompt !== null && needsUpdates !== true) return 'fixPrompt is set but needsUpdates is not true'
  if (reason !== null) {
    if (reason.trim() === '') return 'reason is empty'
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(reason)) return 'reason must be one line of plain text, with no line breaks or other control characters'
    const length = [...reason].length
    if (length > maxRelevancyReason) return `reason must be at most ${maxRelevancyReason} characters; it has ${length.toLocaleString('en-US')}`
  }
  if (fixPrompt !== null) {
    if (normalizeExtraInstructions(fixPrompt) === '') return 'fixPrompt is empty'
    const problem = extraInstructionsProblem(fixPrompt)
    if (problem !== null) return `fixPrompt ${problem}`
  }
  return null
}

// a well-formed update result whose fields contradict each other: the run fails, keeping the result for the drawer. Null when they agree
export const updateMismatch = (result: UpdateResult): string | null => {
  const target = result.target
  if (target !== null && target.branch === target.base) return `the PR's branch ${target.branch} is the primary branch it updates from`
  const handoff = handoffMismatch(result)
  if (handoff !== null) return handoff
  const pushed = result.pushed
  if (pushed !== null) {
    if (pushed.branch !== target?.branch) return `pushed.branch ${pushed.branch} is not the target branch ${target?.branch ?? '(none)'}`
    if (result.method === null) return 'pushed carries no method'
    // a rebase rewrites the PR's own commits, so it is pushed with --force-with-lease; a merge adds a commit and needs no force
    if (pushed.forced !== (result.method === 'rebase')) return `a ${result.method} was pushed ${pushed.forced ? 'with' : 'without'} force`
  }
  if (result.status === 'done' && pushed === null && result.notPushedReason === null) return 'a done update result carries neither pushed nor notPushedReason'
  return null
}

// the file name a fix's report must have: FIX-<the PR's number>.md
const fixReportFile = (result: FixResult): string | null => result.target === null ? null : `FIX-${result.target.pr}.md`

const baseName = (path: string): string => path.split('/').at(-1) ?? ''

// the file name a handoff must have: HANDOFF-<the PR's number>.md, so a run can never name another PR's handoff, or a report, as its own
export const handoffFileOf = (pr: number): string => `HANDOFF-${pr}.md`

// a handoff named by a result whose target cannot own it; null when it has none or the name fits
const handoffMismatch = (result: FixResult | UpdateResult): string | null => {
  const handoff = result.handoff ?? null
  if (handoff === null) return null
  const file = result.target === null ? null : handoffFileOf(result.target.pr)
  return file !== null && baseName(handoff) === file ? null : `handoff ${handoff} is not ${file ?? 'HANDOFF-<n>.md'} for the run's target`
}

// a well-formed fix result whose fields contradict each other: the run fails, keeping the result
// for the drawer. Null when they agree
export const fixMismatch = (result: FixResult): string | null => {
  const file = fixReportFile(result)
  if (result.report !== null && (file === null || baseName(result.report) !== file)) {
    return `report ${result.report} is not ${file ?? 'FIX-<n>.md'} for the run's target`
  }
  const handoff = handoffMismatch(result)
  if (handoff !== null) return handoff
  const newPr = result.newPr ?? null
  // a Resolve P3s session pushes its new branch, never the PR's own, and opens its PR only after that push lands
  if (newPr !== null) {
    if (newPr.branch === result.target?.branch) return `newPr.branch ${newPr.branch} is the PR's own branch`
    if (result.pushed !== null && result.pushed.branch !== newPr.branch) return `pushed.branch ${result.pushed.branch} is not the new branch ${newPr.branch}`
    if (newPr.opened !== null && result.pushed === null) return 'newPr.opened is set but nothing was pushed'
    if (result.status === 'done' && result.pushed !== null && newPr.opened === null) return 'a done new-PR fix pushed its branch but opened no PR'
  } else if (result.pushed !== null && result.pushed.branch !== result.target?.branch) {
    return `pushed.branch ${result.pushed.branch} is not the target branch ${result.target?.branch ?? '(none)'}`
  }
  // a done fix says what it pushed or why it did not (its report is checked as every run's is)
  if (result.status === 'done' && result.pushed === null && result.notPushedReason === null) {
    return 'a done fix result carries neither pushed nor notPushedReason'
  }
  return null
}

// the file name a CI fix's report must have: FIX-CI-<the PR's number>.md
const fixCiReportFile = (result: FixCiResult): string | null => result.target === null ? null : `FIX-CI-${result.target.pr}.md`

// a well-formed CI fix result whose fields contradict each other: the run fails, keeping the result for the drawer. Null when they agree
export const fixCiMismatch = (result: FixCiResult): string | null => {
  const file = fixCiReportFile(result)
  if (result.report !== null && (file === null || baseName(result.report) !== file)) {
    return `report ${result.report} is not ${file ?? 'FIX-CI-<n>.md'} for the run's target`
  }
  if (result.pushed !== null && result.pushed.branch !== result.target?.branch) {
    return `pushed.branch ${result.pushed.branch} is not the target branch ${result.target?.branch ?? '(none)'}`
  }
  // the command never edits a tooling file, so a tooling fix it names is always one that needs the owner, and never one it made
  const tooled = result.failures.find((failure) => failure.tooling !== null && (failure.triage !== 'needsJudgment' || failure.outcome === 'fixed'))
  if (tooled !== undefined) return `failure ${tooled.name} names a tooling fix but is ${tooled.outcome === 'fixed' ? 'fixed' : tooled.triage}; a tooling fix is always needsJudgment and never made`
  // a flaky or infrastructure failure is reported and left alone, never fixed
  const fixedFlaky = result.failures.find((failure) => failure.triage === 'flaky' && failure.outcome === 'fixed')
  if (fixedFlaky !== undefined) return `failure ${fixedFlaky.name} is flaky but marked fixed; a flaky or infrastructure failure is only reported`
  // a stale check ran on an older commit than the head, so one on the head is not stale
  const head = result.head?.sha.toLowerCase()
  const onHead = result.stale.find((entry) => entry.sha.toLowerCase() === head)
  if (onHead !== undefined) return `stale check ${onHead.name} ran on the head the run read, so it is not stale`
  if (result.status === 'done' && result.pushed === null && result.notPushedReason === null) {
    return 'a done CI fix result carries neither pushed nor notPushedReason'
  }
  return null
}

// result.json checked against its schema; anything else is no result at all
export const parseResult = (text: string): Parsed<RunResultJson> => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, error: 'result.json is not valid JSON' }
  }
  try {
    check(isObject(value), 'result.json must hold one JSON object')
    const result = value as Record<string, unknown>
    if (result.schema === 'pit-crew/review-result@1') {
      checkReview(result)
    } else if (result.schema === 'pit-crew/sweep-result@1') {
      checkSweep(result)
    } else if (result.schema === 'pit-crew/fix-result@1') {
      checkFix(result)
    } else if (result.schema === 'pit-crew/fix-ci-result@1') {
      checkFixCi(result)
    } else if (result.schema === 'pit-crew/update-result@1') {
      checkUpdate(result)
    } else if (result.schema === 'pit-crew/relevancy-result@1') {
      checkRelevancy(result)
    } else {
      throw new Invalid(`unknown schema ${String(result.schema)}`)
    }
    return { ok: true, value: result as RunResultJson }
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, error: `result.json: ${error.message}` }
    throw error
  }
}

// one events.jsonl line, or null when it is not one
export const parseStepEvent = (line: string): StepEvent | null => {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  if (!isObject(value) || typeof value.at !== 'string' || Number.isNaN(Date.parse(value.at))) return null
  if (!stepNames.includes(value.step as StepName) || !stepStates.includes(value.state as StepState)) return null
  const event: StepEvent = { at: value.at, step: value.step as StepName, state: value.state as StepState, note: typeof value.note === 'string' ? value.note : null }
  if (event.step !== 'review' || value.part === undefined || value.part === null) return event
  // a part that is neither reviewer is no line at all: read without its part, one reviewer's end would end the whole step
  return reviewParts.includes(value.part as ReviewPart) ? { ...event, part: value.part as ReviewPart } : null
}

// the five fixed step slots of a run, in order; the latest event per step wins, so a step the
// command records again replaces its earlier line
export type StepSlotState = 'pending' | StepState
// one reviewer's lane in a review in tandem: its own newest line
export type StepLane = { part: ReviewPart, state: StepState, at: string, note: string | null }
// lanes is on the review slot alone, in the order of reviewParts, and only once a line has named a part
export type StepSlot = { step: StepName, state: StepSlotState, at: string | null, note: string | null, lanes?: StepLane[] }

export const emptySteps = (): StepSlot[] => stepNames.map((step) => ({ step, state: 'pending', at: null, note: null }))

export const foldSteps = (steps: readonly StepSlot[], events: readonly StepEvent[]): StepSlot[] => {
  const next = steps.map((slot) => ({ ...slot }))
  for (const event of events) {
    const slot = next.find((candidate) => candidate.step === event.step)
    if (slot === undefined) continue
    if (event.part !== undefined) {
      const lane: StepLane = { part: event.part, state: event.state, at: event.at, note: event.note }
      slot.lanes = reviewParts.flatMap((part) => part === lane.part ? [lane] : slot.lanes?.filter((other) => other.part === part) ?? [])
      continue
    }
    // a step begun again after it ended is a new pass (the re-review after a fix), which the earlier pass's lanes say nothing about
    if (event.state === 'started' && (slot.state === 'done' || slot.state === 'skipped')) delete slot.lanes
    Object.assign(slot, { state: event.state, at: event.at, note: event.note })
  }
  return next
}

// the run's last step as new lines leave it: any line moves its time, and only a line about a step itself, never one about a reviewer, moves the step and its state
const lastStepOf = (events: readonly StepEvent[]): { lastStepAt?: string, step?: StepName, stepState?: StepState } => {
  const latest = events.at(-1)
  const step = events.findLast((event) => event.part === undefined)
  return { ...(latest === undefined ? {} : { lastStepAt: latest.at }), ...(step === undefined ? {} : { step: step.step, stepState: step.state }) }
}

// a run's steps with every note, a lane's included, passed through text
const withStepNotes = (steps: readonly StepSlot[], text: (note: string) => string): StepSlot[] => {
  const noted = <N extends { note: string | null }>(one: N): N => one.note === null ? one : { ...one, note: text(one.note) }
  return steps.map((slot) => ({ ...noted(slot), ...(slot.lanes === undefined ? {} : { lanes: slot.lanes.map(noted) }) }))
}

// a run never recorded as having stepped reads as five pending slots, never as an error
export const stepsOf = (run: Pick<Session, 'steps'>): StepSlot[] => run.steps ?? emptySteps()

// the report a done result names: the review's or the fix's report, or the sweep's summary; an update and a relevancy check write none
export const reportPath = (result: RunResultJson): string | null => {
  if (result.schema === 'pit-crew/update-result@1' || result.schema === 'pit-crew/relevancy-result@1') return null
  return result.schema === 'pit-crew/sweep-result@1' ? result.summary : result.report
}

// command lines, one table entry per runner

// the models a run starts with, read from the configuration in one place: specFor puts them on every command line, and modelLabels names them for the dialogs that ask before a click starts a run, so a label cannot disagree with the run. A later model registry changes this function and nothing else
export const runModels = (agent: Pick<AgentSettings, 'claudeModel' | 'codexModel'>): Pick<LaunchSpec, 'claudeModel' | 'codexModel'> => ({
  claudeModel: agent.claudeModel,
  ...(agent.codexModel === undefined ? {} : { codexModel: agent.codexModel }),
})

// a readable name for each runner's model: Claude's aliases capitalized (Opus, Sonnet, Haiku), any other name as configured, and Codex's own default when no model is set
export type RunnerModels = Record<RunnerName, string>

const claudeAliases: Readonly<Record<string, string>> = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' }

export const modelLabels = (agent: Pick<AgentSettings, 'claudeModel' | 'codexModel'>): RunnerModels => {
  const { claudeModel, codexModel } = runModels(agent)
  return { claude: claudeAliases[claudeModel] ?? claudeModel, codex: codexModel ?? 'Codex default' }
}

// the slots manual starts read (section 8 of DESIGN.md, Launching runs, Model): a review, re-review, or self-review (review-pr, single-runner or in tandem) takes the review pair's primary, a stack review the stack slot, and a Dependabot sweep the owner starts the sweep slot. A Dependabot review, a relevancy check, a fix session, an update session, and every start the scheduler makes read none and keep the agent settings
export type StartSlot = 'review' | 'stack' | 'sweep'
export const slotOfStart = (command: string): StartSlot | null =>
  command === 'review-stack' ? 'stack' : command === 'review-pr' ? 'review' : command === 'review-dependabot-sweep' ? 'sweep' : null

const slotNouns: Readonly<Record<StartSlot, string>> = { review: 'review slot', stack: 'stack review slot', sweep: 'Dependabot sweep slot' }
const runnerWords: Readonly<Record<RunRunner, string>> = { claude: 'Claude Code', codex: 'Codex', hermes: 'Hermes', agy: 'Antigravity' }

// a model as a confirmation names it: Claude's aliases capitalized as modelLabels does, otherwise the registry id that lists it, the model as passed, or Codex's own default
export const modelText = (runner: RunRunner, id: string | null, model: string | null): string =>
  (runner === 'claude' && model !== null ? claudeAliases[model] : undefined) ?? id ?? model ?? 'Codex default'

// how a confirmation, the Settings page, and a run name where a start's model came from
export const sourceText = (source: ModelSource, slot: StartSlot): string =>
  source === 'slot' ? `from the ${slotNouns[slot]}` : source === 'override' ? 'a per-run override' : 'the fallback in the agent settings'

// what a slot gives a start: the entry it names, nothing when it is unset, or why what it names cannot be used. The setting is read as stored (projectModels), so an unset slot is told apart from one the registry cannot resolve, which resolveModels would quietly give its built-in default. A review in tandem's first reviewer is read the same way, on any runner
const slotEntryOf = (config: Pick<Config, 'models'>, slot: StartSlot, hermes: HermesState): { entry: ModelEntry } | { notice: string } | null => {
  const noun = slotNouns[slot]
  // a value of the wrong shape, which the read set aside, is not an unset slot: the start falls back and says so
  const shape = slotShapeProblem(config.models, slot)
  if (shape !== null) return { notice: `The ${noun} cannot be read: ${shape}, so a start does not use it.` }
  const stored = (projectModels(config.models).slots as Record<string, unknown> | undefined)?.[slot]
  if (stored === undefined) return null
  const id = slot === 'review' ? Array.isArray(stored) ? stored[0] as string : null : stored as string
  if (id === null) return { notice: `The ${noun} holds one model where it takes a pair, primary and secondary, so a start does not use it.` }
  const entry = resolveModels(config.models).registry.find((candidate) => candidate.id === id)
  if (entry === undefined) return { notice: `The ${noun} names ${clip(id, 60)}, which is not in the model registry, so a start does not use it.` }
  if (entry.runner === 'hermes' && !hermes.available) return { notice: `The ${noun} names ${entry.id}, a Hermes model, while Hermes is unavailable (${hermes.reason ?? 'unknown'}), so a start does not use it.` }
  return { entry }
}

// the refusal of a model named on a start that does not fit its runner: hermesModel or agyModel when either side is that registry runner, and modelRunner otherwise
const registryModelError = (picked: RunRunner | undefined, asked: RunRunner | undefined): LaunchErrorCode =>
  picked === 'hermes' || asked === 'hermes' ? 'hermesModel' : picked === 'agy' || asked === 'agy' ? 'agyModel' : 'modelRunner'

// the model a manual start of a slot runs on: a per-run override (a model the start names, or a runner other than the slot's), then the slot, then the fallback in the agent settings. A named model must be a registry entry of the runner the start names, so a registry id never picks a runner, and naming the slot's own model is the slot. A start that asks for hermes with no usable Hermes model is refused rather than run under another runner, since a hermes run is review only and the others may post. A review in tandem chooses its first reviewer this way, on any runner
// id and provider are the entry chosen, carried to the launch so the run records that entry even when another lists the same runner and model, or the registry changes while the start waits in the queue
export type StartChoice = { runner: RunRunner, id: string | null, provider: string, model: string | null, source: ModelSource, notice: string | null }

export const chooseStartModel = (config: Pick<Config, 'models' | 'agent'>, slot: StartSlot, asked: { runner?: RunRunner, model?: string }, hermes: HermesState, runners: RunnerAvailability = runnersUnread): StartChoice => {
  const registry = resolveModels(config.models).registry
  // a runner the start names, or the runner of the model it names, must be installed and signed in now (src/runners.ts); a start that names none is decided as before
  const named = asked.runner ?? (asked.model === undefined ? undefined : registry.find((candidate) => candidate.id === asked.model)?.runner)
  const cannot = named === undefined ? undefined : runners[named]
  if (cannot !== undefined) throw new LaunchError('runnerUnavailable', `${cannot}. Nothing was started`)
  const found = slotEntryOf(config, slot, hermes)
  const entry = found !== null && 'entry' in found ? found.entry : null
  if (asked.model !== undefined) {
    const picked = registry.find((candidate) => candidate.id === asked.model)
    const runner = asked.runner
    if (picked === undefined || runner === undefined || picked.runner !== runner) {
      const why = picked === undefined ? `${clip(asked.model, 60)} is not in the model registry` : runner === undefined ? 'no runner was named with it' : `${picked.id} runs on ${picked.runner}, not ${runner}`
      throw new LaunchError(registryModelError(picked?.runner, runner), `A model named on a start must be a registry entry of the runner the start names; ${why}`)
    }
    if (picked.runner === 'hermes' && !hermes.available) throw new LaunchError('hermesModel', `Hermes is unavailable: ${hermes.reason ?? 'unknown'}. Nothing was started`)
    return { runner, id: picked.id, provider: picked.provider, model: picked.model, source: entry?.id === picked.id ? 'slot' : 'override', notice: null }
  }
  if (entry !== null && (asked.runner === undefined || asked.runner === entry.runner)) return { runner: entry.runner, id: entry.id, provider: entry.provider, model: entry.model, source: 'slot', notice: null }
  const runner = asked.runner ?? config.agent.runner
  if (runner === 'hermes') {
    const why = found !== null && 'notice' in found ? found.notice : `the ${slotNouns[slot]} names no Hermes model`
    throw new LaunchError('hermesModel', hermes.available ? `Hermes starts only for a Hermes model in the model registry; ${why}` : `Hermes is unavailable: ${hermes.reason ?? 'unknown'}. Nothing was started; ${why}`)
  }
  if (runner === 'agy') {
    const why = found !== null && 'notice' in found ? found.notice : `the ${slotNouns[slot]} names no agy model`
    throw new LaunchError('agyModel', `agy starts only for an agy model in the model registry; ${why}`)
  }
  const model = runner === 'claude' ? config.agent.claudeModel : config.agent.codexModel ?? null
  const overridden = entry !== null || (asked.runner !== undefined && asked.runner !== config.agent.runner)
  const role = roleFor({ registry }, 'reviewer', runner, model)
  return {
    runner,
    id: role.id,
    provider: role.provider,
    model,
    source: overridden ? 'override' : 'fallback',
    notice: !overridden && found !== null && 'notice' in found ? found.notice : null,
  }
}

// a review in tandem's second reviewer and its consolidator, as a confirmation shows them and the start records them: the review pair's secondary and the consolidator slot, each on any runner (section 8 of DESIGN.md, Launching runs, Tandem). source is present only on a secondary the confirmation picked for this run (chooseTandemSecondary): slot for a pick of the slot's own entry, override for any other; without it the secondary is the slot's, as every start that picks none has
export type SecondaryChoice = { id: string | null, runner: RunRunner, provider: string, model: string, notice: string | null, source?: ModelSource }

export const tandemSecondaryOf = (config: Pick<Config, 'models'>): SecondaryChoice => {
  const entry = resolveModels(config.models).slots.review[1]
  return { id: entry.id, runner: entry.runner, provider: entry.provider, model: entry.model, notice: null }
}

// the second reviewer a review in tandem's confirmation picked for this run alone: a registry entry of the runner the pick names, on any runner, refused as a picked first reviewer is when it is not one, or when it is a Hermes model while Hermes is unavailable. A pick of the slot's own entry is the slot
export const chooseTandemSecondary = (config: Pick<Config, 'models'>, asked: { runner: RunRunner, model: string }, hermes: HermesState, runners: RunnerAvailability = runnersUnread): SecondaryChoice => {
  const picked = resolveModels(config.models).registry.find((candidate) => candidate.id === asked.model)
  if (picked === undefined || picked.runner !== asked.runner) {
    const why = picked === undefined ? `${clip(asked.model, 60)} is not in the model registry` : `${picked.id} runs on ${picked.runner}, not ${asked.runner}`
    throw new LaunchError(registryModelError(picked?.runner, asked.runner), `The secondary reviewer must be a registry entry of the runner named with it; ${why}`)
  }
  if (picked.runner === 'hermes' && !hermes.available) throw new LaunchError('hermesModel', `Hermes is unavailable: ${hermes.reason ?? 'unknown'}. Nothing was started`)
  const cannot = runners[picked.runner]
  if (cannot !== undefined) throw new LaunchError('runnerUnavailable', `${cannot}. Nothing was started`)
  const slot = tandemSecondaryOf(config)
  return { id: picked.id, runner: picked.runner, provider: picked.provider, model: picked.model, notice: null, source: slot.id === picked.id ? 'slot' : 'override' }
}

// the second reviewer in words, with where it comes from, and the consolidator's
const secondaryWords = (secondary: SecondaryChoice): string =>
  `${modelText(secondary.runner, secondary.id, secondary.model)} (${runnerWords[secondary.runner]}), ${sourceText(secondary.source ?? 'slot', 'review')}`

const consolidatorWords = (config: Pick<Config, 'models'>): string => {
  const consolidator = resolveModels(config.models).slots.consolidator
  return `${modelText(consolidator.runner, consolidator.id, consolidator.model)} (${runnerWords[consolidator.runner]}), from the consolidator slot`
}

const secondaryText = (config: Pick<Config, 'models'>, secondary: SecondaryChoice): string =>
  `${secondaryWords(secondary)} · Consolidator: ${consolidatorWords(config)}`

// what a slot start's confirmation offers: the runner it opens with; for each runner it offers, the model that runner would start with, where it comes from, and the command and post line it would run with, which for Hermes is its own (text is null for a runner offered only through a picked model, such as Hermes when the slot names none); every registry model as a per-run pick, each disabled with the reason when this start cannot run it; and, for a review in tandem, the secondary
export type ChoiceByRunner = { text: string | null, source: ModelSource | null, args: string[], posts: StartPosts }
export type ModelPick = { id: string, runner: RunRunner, label: string, text: string, source: ModelSource, disabled: string | null }
// a review in tandem's secondary: text is the second reviewer and the consolidator as the slots give them; id and runner are the slot's second reviewer, which the confirmation's Secondary reviewer picker opens with; consolidator is the consolidator's words alone; and picks lists every registry model as a pick for the second reviewer, as picks does for the first, with its own words (from the review slot for the slot's second reviewer)
export type SecondaryOffer = { text: string, notice: string | null, id: string | null, runner: RunRunner, consolidator: string, picks: ModelPick[] }
// unavailable, present only while some runner cannot run now, names each such runner and why (not installed or not signed in, src/runners.ts), which the confirmation disables; Hermes's own state disables its models in picks
export type StartChoices = { slot: StartSlot, runner: RunRunner, byRunner: Partial<Record<RunRunner, ChoiceByRunner>>, notice: string | null, picks: ModelPick[], secondary?: SecondaryOffer, unavailable?: RunnerAvailability }

const choiceText = (choice: StartChoice, slot: StartSlot): string => `${modelText(choice.runner, choice.id, choice.model)} (${runnerWords[choice.runner]}), ${sourceText(choice.source, slot)}`

// every registry model as a per-run pick, with the words the confirmation shows for it; a pick of the slot's own model is the slot. A model this start cannot run is disabled with the reason: a runner the start does not run on, and a Hermes model while Hermes is unavailable
const picksFor = (config: Pick<Config, 'models'>, slot: StartSlot, supported: readonly RunRunner[], hermes: HermesState, slotId: string | null, runners: RunnerAvailability = runnersUnread): ModelPick[] =>
  resolveModels(config.models).registry.map((entry): ModelPick => {
    const source: ModelSource = entry.id === slotId ? 'slot' : 'override'
    const disabled = !supported.includes(entry.runner) ? `this start does not run on ${runnerWords[entry.runner]}`
        : entry.runner === 'hermes' && !hermes.available ? 'Hermes is unavailable' : runners[entry.runner] ?? null
    return {
      id: entry.id, runner: entry.runner, label: `${entry.id} (${runnerWords[entry.runner]}, ${entry.model})`,
      text: `${modelText(entry.runner, entry.id, entry.model)} (${runnerWords[entry.runner]}), ${sourceText(source, slot)}`, source, disabled,
    }
  })

// what the Settings page shows beside the review pair's primary, the stack slot, and the sweep slot: what a start that names no runner would run, where that comes from, and why its slot is not used when it names nothing usable; a review in tandem names its primary and its secondary
export type SlotStartView = { text: string, source: ModelSource, notice: string | null }
export type StartsView = Record<StartSlot | 'tandem', SlotStartView>
export const slotStartsView = (config: Pick<Config, 'models' | 'agent'>, hermes: HermesState): StartsView => {
  const view = (slot: StartSlot): SlotStartView => {
    const choice = chooseStartModel(config, slot, {}, hermes)
    return { text: choiceText(choice, slot), source: choice.source, notice: choice.notice }
  }
  const primary = chooseStartModel(config, 'review', {}, hermes)
  const secondary = tandemSecondaryOf(config)
  const notices = [primary.notice, secondary.notice].filter((notice): notice is string => notice !== null)
  return {
    review: view('review'), stack: view('stack'), sweep: view('sweep'),
    tandem: { text: `Primary: ${choiceText(primary, 'review')} · Secondary: ${secondaryText(config, secondary)}`, source: primary.source, notice: notices.length === 0 ? null : notices.join(' ') },
  }
}

export type LaunchSpec = {
  command: string
  args: readonly string[]
  // absolute paths
  cwd: string
  runDir: string
  home: string
  // Claude's, chosen by Pit View before the start
  sessionId: string | null
  // every Claude run's --model
  claudeModel: string
  codexModel?: string
  // Codex only: ~/agents/output and ~/agents/worktrees resolved through their symlinks
  reportsDir: string
  worktreesDir: string
  // Codex only: the git folders a run in a linked worktree writes, in place of <cwd>/.git, whose .git is a file there
  gitRoots?: readonly string[]
  // Hermes only: the registry entry's provider and model, and the Hermes profile the run starts under
  hermes?: { provider: string, model: string }
  hermesProfile?: string
  // agy only: the registry entry's model, passed to agy as it is written there
  agyModel?: string
}

// what to run, and the one stdin line to write (null when stdin is closed from the start). A runner that reads its request from a file names it here: the launcher writes the file into the run directory before the spawn
export type Invocation = { command: string, args: string[], stdin: string | null, promptFile?: { path: string, text: string } }

// a skill or slash command invocation with the run directory appended, as the prompts expect it
export const requestText = (prefix: '/' | '$', command: string, args: readonly string[], runDir: string): string =>
  `${prefix}${[command, ...args].join(' ')} --emit-json=${runDir}`

// Codex's file patches are refused through the reports symlink, so the request names the real folder
export const codexNote = (reportsDir: string): string =>
  `Note: ~/agents/output resolves to ${reportsDir}. Write report files at that resolved path; file patches through the symlink are refused.`

// whether a run may post at all, from its own command and flags and nothing else: never from anything in its result, which an agent wrote after reading other people's PR text. A stack review stops to offer its post, a fix pushes, and an update pushes, so none of them posts by itself
export const mayPost = (command: string, args: readonly string[]): boolean =>
  ['review-pr', 'review-dependabot', 'review-dependabot-sweep'].includes(command) && !args.includes('--no-post')

// the commands a hermes or agy start serves. Each posts, or stops to offer its post, by its own rules and flags, as on any other runner: no start on hermes or agy is made review only
const registryReviews: readonly string[] = ['review-pr', 'review-stack', 'review-dependabot', 'review-dependabot-sweep']

// the posting switch for a scheduled run's kind under this config: post.dependabot for a sweep or a Dependabot run, and post.others for any other. A config with no autoReview key gives no leave to post
export const postSwitchOn = (reason: QueueReason | null, config: Config): boolean =>
  (reason === 'dependabot' ? config.autoReview?.post.dependabot : config.autoReview?.post.others) === true

// whether auto-review's settings opt in to a scheduled run's kind: dependabot for a sweep or a Dependabot run, own for a self-review, and others for any other
export const optedIn = (reason: QueueReason | null, auto: AutoReviewSettings): boolean =>
  reason === 'dependabot' ? auto.dependabot : reason === 'selfReview' ? auto.own : auto.others

// whether this config still lets a scheduled run of this kind start: auto-review is on, and so is the kind's opt-in. A config with no autoReview key is off
export const autoReviewStarts = (reason: QueueReason | null, config: Config): boolean =>
  config.autoReview?.enabled === true && optedIn(reason, config.autoReview)

export const claudeInvocation = (spec: LaunchSpec): Invocation => ({
  command: 'claude',
  args: [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--model', spec.claudeModel, '--session-id', spec.sessionId ?? '', '--permission-mode', 'auto', '--add-dir', join(spec.home, 'agents'),
  ],
  // one user message; stdin then stays open until the result arrives with nothing in the background
  stdin: `${JSON.stringify({ type: 'user', message: { role: 'user', content: requestText('/', spec.command, spec.args, spec.runDir) } })}\n`,
})

// the model and sandbox flags a Codex run starts with, which a resumed session needs again
export const codexModelArgs = (spec: Pick<LaunchSpec, 'codexModel'>): string[] =>
  spec.codexModel === undefined ? [] : ['-m', spec.codexModel]

// every folder a Codex run may write: the workspace itself, the checkout's .git, the run directory
// the request's --emit-json names, and the resolved reports and worktrees folders. A folder left out
// of this list is a folder the command cannot write, whatever the prompt it runs says to write there
export const codexSandboxArgs = (spec: Pick<LaunchSpec, 'cwd' | 'runDir' | 'reportsDir' | 'worktreesDir' | 'gitRoots'>): string[] => [
  '-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true',
  ...(spec.gitRoots ?? [join(spec.cwd, '.git')]).flatMap((root) => ['--add-dir', root]), '--add-dir', spec.runDir, '--add-dir', spec.reportsDir, '--add-dir', spec.worktreesDir,
]

export const codexInvocation = (spec: LaunchSpec): Invocation => ({
  command: 'codex',
  args: [
    'exec', '--json', ...codexModelArgs(spec), '-C', spec.cwd, ...codexSandboxArgs(spec),
    // the note goes after a blank line, so the skill never reads it as part of its target
    `${requestText('$', spec.command, spec.args, spec.runDir)}\n\n${codexNote(spec.reportsDir)}`,
  ],
  stdin: null,
})

// how many tool turns a hermes run may take; Hermes ends the run when it is reached, and the run then fails for want of a result like any run that ends without one
export const hermesMaxTurns = 120
export const hermesPromptFileName = 'prompt.txt'
const hermesTailLength = 600

// Hermes under its own profile: the request is a file in the run directory, never an argument and never stdin; the registry entry's provider and model are passed as they are written there; only the terminal and file tools are enabled; and no key is here or anywhere else the child is given, since a command line is recorded and shown and the child gets the environment every runner's child gets (the key is in the profile's own .env, which Pit View only reads). The request is the slash form the Hermes skills answer to
export const hermesInvocation = (spec: LaunchSpec): Invocation => {
  if (spec.hermes === undefined) throw new Error('a hermes run needs a hermes entry from the model registry')
  const path = join(spec.runDir, hermesPromptFileName)
  return {
    command: 'hermes',
    args: [
      '-p', spec.hermesProfile ?? defaultHermesProfile, 'chat', '--query-file', path, '--oneshot', '--provider', spec.hermes.provider, '--model', spec.hermes.model,
      '-t', 'terminal,file', '--max-turns', String(hermesMaxTurns), '--format', 'stream-json',
    ],
    stdin: null,
    promptFile: { path, text: requestText('/', spec.command, spec.args, spec.runDir) },
  }
}

// every folder an agy run may write besides its workspace, the cwd: the checkout's git folders, the run directory the request's --emit-json names, and the resolved reports and worktrees folders, as for Codex. agy's terminal sandbox writes only the workspace and these; a command it refuses there is run outside the sandbox only when agy judges it read-only, and anything else is refused without a prompt in print mode
export const agyDirArgs = (spec: Pick<LaunchSpec, 'cwd' | 'runDir' | 'reportsDir' | 'worktreesDir' | 'gitRoots'>): string[] =>
  [...spec.gitRoots ?? [join(spec.cwd, '.git')], spec.runDir, spec.reportsDir, spec.worktreesDir].flatMap((dir) => ['--add-dir', dir])

// agy (the Antigravity CLI) in print mode on the owner's own sign-in: the request is the argument of -p, the slash form agy expands to the installed skill; the registry entry's model is passed as written there, and no mode or permission flag is passed, so the owner's agy permission settings decide, and none is ever bypassed
export const agyInvocation = (spec: LaunchSpec): Invocation => {
  if (spec.agyModel === undefined) throw new Error('an agy run needs an agy entry from the model registry')
  return {
    command: 'agy',
    args: ['-p', requestText('/', spec.command, spec.args, spec.runDir), '--model', spec.agyModel, '--output-format', 'stream-json', ...agyDirArgs(spec)],
    stdin: null,
  }
}

// the conductor process's entry, run with this server's own Node (section 8 of DESIGN.md, Launching runs, Tandem)
export const conductorFile = fileURLToPath(new URL('./conductmain.ts', import.meta.url))

// a review in tandem's process: the conductor, given its run folder, where the plan is, and --no-post when the run may not post, which the spawn gate can add after the plan was written
export const conductorInvocation = (spec: Pick<LaunchSpec, 'runDir' | 'args'>): Invocation => ({
  command: process.execPath,
  args: [conductorFile, spec.runDir, ...(mayPost('review-pr', spec.args) ? [] : ['--no-post'])],
  stdin: null,
})

// a word the shell reads back as itself: bare when safe, single-quoted otherwise
export const shellWord = (word: string): string =>
  /^[A-Za-z0-9_.,:/=@%+-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`

// a path for a copied command: ~ stays bare so the shell expands it
export const shellPath = (path: string): string => {
  if (path === '~') return '~'
  if (path.startsWith('~/')) return `~/${shellWord(path.slice(2))}`
  return shellWord(path)
}

export type RunnerEntry = {
  invocation: (spec: LaunchSpec) => Invocation
  // the session id one stream event names, by this runner's own rule alone, or null for any other event: the first event that names one gives the run its session, and no event of another runner's shape ever does
  sessionOf: (event: Record<string, unknown>) => string | null
  // the command that resumes the session from its working directory (written with ~)
  resume: (cwd: string, sessionId: string, spec: LaunchSpec, home: string) => string
}

export const runners: Readonly<Record<RunRunner, RunnerEntry>> = {
  // Pit View chooses a Claude session's id before the start, so no event names it
  claude: {
    invocation: claudeInvocation,
    sessionOf: () => null,
    resume: (cwd, sessionId) => `cd ${shellPath(cwd)} && claude --resume ${shellWord(sessionId)}`,
  },
  // Codex names its thread in its first event, thread.started
  codex: {
    invocation: codexInvocation,
    sessionOf: (event) => event.type === 'thread.started' && typeof event.thread_id === 'string' && event.thread_id !== '' ? event.thread_id : null,
    // a resumed Codex session keeps neither its model nor its sandbox, so both come along
    resume: (cwd, sessionId, spec, home) =>
      `cd ${shellPath(cwd)} && codex resume ${shellWord(sessionId)} ${[...codexModelArgs(spec), ...codexSandboxArgs(spec)].map((arg) => arg.startsWith('/') ? shellPath(tildePath(arg, home)) : shellWord(arg)).join(' ')}`,
  },
  // a resumed Hermes session keeps its own model, and the profile is the one place its sessions live
  hermes: {
    invocation: hermesInvocation,
    // Hermes names its session in its last event, the result, which carries an exit code; its system init event carries an empty id, which names nothing
    sessionOf: (event) => event.type === 'result' && typeof event.exit_code === 'number' && typeof event.session_id === 'string' && event.session_id !== '' ? event.session_id : null,
    resume: (cwd, sessionId, spec) => `cd ${shellPath(cwd)} && hermes -p ${shellWord(spec.hermesProfile ?? defaultHermesProfile)} chat --resume ${shellWord(sessionId)}`,
  },
  // agy resumes a conversation by id from any folder, but keeps neither its model nor its added folders, so both come along
  agy: {
    invocation: agyInvocation,
    // agy names its events with event rather than type, and its first, init, carries the conversation id
    sessionOf: (event) => event.event === 'init' && typeof event.conversation_id === 'string' && event.conversation_id !== '' ? event.conversation_id : null,
    resume: (cwd, sessionId, spec, home) =>
      `cd ${shellPath(cwd)} && agy --conversation ${shellWord(sessionId)} ${[...spec.agyModel === undefined ? [] : ['--model', spec.agyModel], ...agyDirArgs(spec)].map((arg) => arg.startsWith('/') ? shellPath(tildePath(arg, home)) : shellWord(arg)).join(' ')}`,
  },
}

// resuming a re-review's session (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session)

// the earlier run whose session a review-pr start resumes: the newest review-pr run of the PR, tandem or not, whatever its runner and however it ended, whose session started. A row holds a session id only once its process named one, except a Claude row, whose id Pit View chooses when the row is made, so a row queued and then stopped or superseded holds an id that names no session; a resume command is recorded only once a process exists, which is what tells the two apart. Never a fix, update, relevancy, Dependabot, or stack run, and never the run being started
export const earlierSessionOf = <R extends Pick<Run, 'id' | 'command' | 'sessionId' | 'resume'>>(runs: readonly R[], exclude: number | null = null): R | null =>
  [...runs].filter((run) => run.command === 'review-pr' && run.sessionId !== null && run.resume !== null && run.id !== exclude).sort((a, b) => b.id - a.id)[0] ?? null

// a resumed run's cost (section 14 of DESIGN.md, First-turn cost): the total_cost_usd a Claude result reports is the session's running total, every turn of the session it resumed included, so a run's own cost is that total less the running total the session had reached when the run took it up

// the running total a run's session had reached when it ended: its own cost, plus its base when it resumed an earlier session; unknown when either is
export const runningTotalOf = (run: Pick<Run, 'costUsd' | 'sessionStart'>): number | null => {
  if (run.costUsd === null) return null
  if (run.sessionStart?.mode !== 'resumed') return run.costUsd
  return run.sessionStart.baseCostUsd === null ? null : run.costUsd + run.sessionStart.baseCostUsd
}

// a run's own cost from the running total its stream reports: the total itself for a run that started its own session, the total less its base for a resumed one, and null when the base is unknown or above the total, so no run records another's cost or a negative one
export const ownCostOf = (total: number | null, start: SessionStart | null | undefined): number | null => {
  return start?.mode === 'resumed' ? costAbove(total, start.baseCostUsd) : total
}

// the total less what the session had reached before, or null when either is unknown or the total is below it
export const costAbove = (total: number | null, base: number | null): number | null => total === null || base === null || total < base ? null : total - base

// a session file as the lookup found it: where it is and how many bytes it holds
export type SessionFile = { path: string, bytes: number }

// the runner and model a resumed run keeps: the earlier run's runner and the model its primary role recorded, or, for a run recorded before its models were, the current agent setting's model for that runner. Unavailable, with the reason the drawer shows, when that runner has no headless resume form, the registry no longer lists its Hermes provider and model as recorded or Hermes cannot run, or the start is a review in tandem, whose reviewers always start fresh
export type ResumeTarget = { runner: RunRunner, id: string | null, provider: string, model: string | null } | { unavailable: string }

// a start in tandem, or an earlier run that was one, in any form of the flag
const inTandem = (args: readonly string[]): boolean => args.some((arg) => /^--tandem(=|$)/.test(arg))
const tandemFresh = 'a review in tandem starts its reviewers fresh'

export const resumeTarget = (earlier: Pick<Run, 'runner' | 'models'>, config: Pick<Config, 'models' | 'agent'>, hermes: HermesState, tandem: boolean): ResumeTarget => {
  const runner = earlier.runner
  if (runner === 'agy') return { unavailable: 'agy has no headless resume form' }
  if (tandem) return { unavailable: tandemFresh }
  const role = earlier.models?.roles[0]
  const registry = resolveModels(config.models).registry
  if (runner === 'hermes') {
    if (!hermes.available) return { unavailable: `Hermes is unavailable: ${hermes.reason ?? 'unknown'}` }
    // a Hermes session resumes only on exactly the provider and model it ran on: an entry that lists both, and, when the earlier run recorded an id, that id's own entry
    if (role === undefined || role.model === null) return { unavailable: 'the earlier Hermes run recorded no provider and model' }
    const recorded = `${clip(role.provider, 60)} ${clip(role.model, 80)}`
    const same = (candidate: ModelEntry): boolean => candidate.runner === 'hermes' && candidate.provider === role.provider && candidate.model === role.model
    if (role.id !== null) {
      const named = registry.find((candidate) => candidate.id === role.id)
      if (named === undefined) return { unavailable: `the earlier Hermes model, ${clip(role.id, 60)}, is no longer in the model registry` }
      if (!same(named)) return { unavailable: `the registry id ${clip(role.id, 60)} now names ${named.runner === 'hermes' ? '' : `an entry for ${runnerWords[named.runner]}, `}${clip(named.provider, 60)} ${clip(named.model, 80)}, not the earlier ${recorded}` }
      return { runner, id: named.id, provider: role.provider, model: role.model }
    }
    const entry = registry.find(same)
    if (entry === undefined) return { unavailable: `the earlier Hermes model, ${recorded}, is no longer in the model registry` }
    return { runner, id: entry.id, provider: role.provider, model: role.model }
  }
  const model = role !== undefined ? role.model : runner === 'claude' ? config.agent.claudeModel : config.agent.codexModel ?? null
  if (runner === 'claude' && model === null) return { runner, ...roleChoice(registry, runner, config.agent.claudeModel) }
  return { runner, ...roleChoice(registry, runner, model, role) }
}

const roleChoice = (registry: readonly ModelEntry[], runner: 'claude' | 'codex', model: string | null, role?: { id: string | null, provider: string }): { id: string | null, provider: string, model: string | null } => {
  if (role !== undefined) return { id: role.id, provider: role.provider, model }
  const recorded = roleFor({ registry: [...registry] }, 'reviewer', runner, model)
  return { id: recorded.id, provider: recorded.provider, model }
}

// the flags of the earlier run a resumed run keeps when its own arguments lack them: a tandem flag in any of its forms and --no-post, after the PR number, before the run's own flags, so --extra-instructions stays last
export const withCarried = (args: readonly string[], earlier: readonly string[]): string[] => {
  const tandem = args.some((arg) => /^--tandem(=|$)/.test(arg)) ? [] : earlier.filter((arg) => /^--tandem(=|$)/.test(arg))
  const noPost = !args.includes('--no-post') && earlier.includes('--no-post') ? ['--no-post'] : []
  const carried = [...tandem, ...noPost]
  return carried.length === 0 ? [...args] : [args[0] ?? '', ...carried, ...args.slice(1)]
}

// the arguments a resumed run starts with: its own, with the flags of the earlier run it carries, whatever runner it resumes on, so a resume on Hermes or agy posts as one on Claude would. The confirmation shows the same through the page's copy of this rule, resumedArgsShown in public/drawerview.ts, which a test keeps in step with this one
export const resumedArgs = (args: readonly string[], earlier: readonly string[], _runner: RunRunner): string[] => withCarried(args, earlier)

// the one user message a resumed session is sent: what this run is, the commit the earlier review reached, how to treat what it found, and this run's own invocation in full, so nothing of the earlier one's is reused
export const resumeMessage = ({ prefix, command, args, runDir, number, commit }: { prefix: '/' | '$', command: string, args: readonly string[], runDir: string, number: number, commit: string | null }): string => [
  `This is a re-review of PR #${number} at its current head.`,
  commit === null ? 'The commit the earlier review reached is not on record.' : `The earlier review in this session reached commit ${commit}.`,
  'Treat your earlier verdict as unverified, re-read the current code for each prior finding, and review the whole diff fresh.',
  'The --emit-json and --extra-instructions of the earlier invocation do not carry over: write this run\'s results to the run directory below, and apply only the instructions this invocation names.',
  'Run this invocation:',
  '',
  requestText(prefix, command, args, runDir),
].join('\n')

// the one user message a session that stopped to ask is sent with the owner's answer (section 15 of DESIGN.md, Answers): the answer, and the command that asked in full, on this run's own folder
export const answeredMessage = ({ prefix, command, args, runDir, words }: { prefix: '/' | '$', command: string, args: readonly string[], runDir: string, words: string }): string => [
  words,
  '',
  'The --emit-json and --extra-instructions of the earlier invocation do not carry over: write this run\'s results to the run directory below, and apply only the instructions this invocation names. The PR may have moved on since, so read it again.',
  'Run this invocation:',
  '',
  requestText(prefix, command, args, runDir),
].join('\n')

// the command line that resumes an earlier session for a new run, from the run's own folder: Claude forks it under the new run's own session id, so the earlier session's file is never written; Codex resumes it with the sandbox given as config, since codex exec resume takes no -C, -s, or --add-dir; Hermes resumes it without moving to the folder the earlier session ran in. Each passes the model the resumed run keeps
export const resumeInvocation = (runner: RunRunner, spec: LaunchSpec, fromSession: string, message: string): Invocation => {
  if (runner === 'claude') {
    return {
      command: 'claude',
      args: [
        '-p', '--resume', fromSession, '--fork-session', '--session-id', spec.sessionId ?? '', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--model', spec.claudeModel, '--permission-mode', 'auto', '--add-dir', join(spec.home, 'agents'),
      ],
      stdin: `${JSON.stringify({ type: 'user', message: { role: 'user', content: message } })}\n`,
    }
  }
  if (runner === 'codex') {
    const roots = [...spec.gitRoots ?? [join(spec.cwd, '.git')], spec.runDir, spec.reportsDir, spec.worktreesDir]
    return {
      command: 'codex',
      args: [
        'exec', 'resume', '--json', ...codexModelArgs(spec),
        '-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=true', '-c', `sandbox_workspace_write.writable_roots=[${roots.map((root) => JSON.stringify(root)).join(',')}]`,
        fromSession, `${message}\n\n${codexNote(spec.reportsDir)}`,
      ],
      stdin: null,
    }
  }
  if (runner === 'hermes') {
    if (spec.hermes === undefined) throw new Error('a hermes run needs a hermes entry from the model registry')
    const path = join(spec.runDir, hermesPromptFileName)
    return {
      command: 'hermes',
      args: [
        '-p', spec.hermesProfile ?? defaultHermesProfile, 'chat', '--resume', fromSession, '--no-restore-cwd', '--query-file', path, '--oneshot', '--provider', spec.hermes.provider, '--model', spec.hermes.model,
        '-t', 'terminal,file', '--max-turns', String(hermesMaxTurns), '--format', 'stream-json',
      ],
      stdin: null,
      promptFile: { path, text: message },
    }
  }
  throw new Error('agy has no headless resume form')
}

// a Codex session forked for a new run: the working root and the sandbox come between exec and fork, and the fork gets an id of its own, which its first event names
const codexForkInvocation = (spec: LaunchSpec, fromSession: string, message: string): Invocation => ({
  command: 'codex',
  args: ['exec', '--json', ...codexModelArgs(spec), '-C', spec.cwd, ...codexSandboxArgs(spec), 'fork', fromSession, `${message}\n\n${codexNote(spec.reportsDir)}`],
  stdin: null,
})

// the context a Fix session, Update branch, or Resolve conflicts starts in, chosen by src/context.ts (section 14 of DESIGN.md, The context rule)
export type ContextLaunch = {
  // the provider it runs on: the one that wrote the session it continues. Left out, it is the request's own runner, or the configured one
  runner?: RunnerName
  // the session it continues: under its own id, or as a fork under the run's own new id; null starts a new session
  session: { id: string, fork: boolean } | null
  // what the session is told about its context, given the run's folder: before the command for a continued session, as an appended system prompt for a new one. Null leaves the command line exactly as a start with no context
  words: ((runDir: string) => string) | null
  // a file written into the run's folder before the spawn, which the words name
  file: { name: string, text: string } | null
  // where the run starts; the clone when left out
  cwd?: string
  // recorded on the run's row, only when the work store cannot hold how it started
  start?: SessionStart
  // what request.json says of the choice
  record: Record<string, unknown>
  // the last look that has to wait for an answer, made once every other wait is over; a string is why the run must not start
  recheck: () => Promise<string | null>
  // the last look of all, with nothing awaited between it and the spawn, which also records the run's context; a string is why the run must not start
  gate: (run: Pick<Session, 'id' | 'sessionId'>) => string | null
  // told that the run ended with no process, just before that end is recorded, so a context the gate put on record as the one it started in says that it did not start
  unstarted?: (run: Pick<Session, 'id' | 'sessionId'>) => void
  // the context to start in instead when the command that continues the session cannot be started; null fails the run as any start does
  fallback: ((why: string) => Promise<ContextLaunch>) | null
}

// the command line of a run in its context, on the runner its row names: a session Pit View started is resumed under its own id, so its file goes on; any other is forked; and a new session is the ordinary start, told the words beside its command
export const contextInvocation = (runner: RunRunner, spec: LaunchSpec, context: ContextLaunch): Invocation => {
  const words = context.words?.(spec.runDir) ?? null
  if (context.session === null) return words === null ? runners[runner].invocation(spec) : invocationWithWords(runner, spec, words)
  const request = requestText(runner === 'codex' ? '$' : '/', spec.command, spec.args, spec.runDir)
  const message = words === null ? request : `${words}\nRun this invocation:\n\n${request}`
  if (runner === 'codex') return context.session.fork ? codexForkInvocation(spec, context.session.id, message) : resumeInvocation('codex', spec, context.session.id, message)
  if (runner !== 'claude') throw new Error(`${runnerWords[runner]} continues no session of this kind`)
  const forked = resumeInvocation('claude', spec, context.session.id, message)
  if (context.session.fork) return forked
  const at = forked.args.indexOf('--fork-session')
  return { ...forked, args: [...forked.args.slice(0, at), ...forked.args.slice(at + 3)] }
}

// the command line of a new session that is told something beside its command: Claude in its appended system prompt, so that the command stays the whole message, and any other runner before the command, in the same prompt
export const invocationWithWords = (runner: RunRunner, spec: LaunchSpec, words: string): Invocation => {
  const plain = runners[runner].invocation(spec)
  if (runner === 'claude') return { ...plain, args: [...plain.args, '--append-system-prompt', words] }
  const request = requestText(runner === 'codex' ? '$' : '/', spec.command, spec.args, spec.runDir)
  const told = (text: string): string => text.startsWith(request) ? `${words}\n\nRun this invocation:\n\n${text}` : text
  return { ...plain, args: plain.args.map(told), ...(plain.promptFile === undefined ? {} : { promptFile: { ...plain.promptFile, text: told(plain.promptFile.text) } }) }
}

// the child's environment, built from scratch: a server started inside an agent session must
// not pass on that session's variables
export const childEnvKeys = ['USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR', 'PATH'] as const

// a run's git traffic, and the credentials it carries: the command's own fetch runs inside the runner's sandbox, where an ssh identity cannot be unlocked (Codex refuses /dev/tty) and where depending on an agent's socket would make the run's success a property of what is listening outside it. Redirecting an SSH remote to HTTPS and letting gh's helper answer means no key, no socket, and no prompt is involved: the run authenticates with the same gh login the launcher already requires for its API reads, and the helper is asked for the token rather than given it
const gitCredentialEnv = {
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'url.https://github.com/.insteadOf',
  GIT_CONFIG_VALUE_0: 'git@github.com:',
  GIT_CONFIG_KEY_1: 'credential.helper',
  GIT_CONFIG_VALUE_1: '!gh auth git-credential',
} as const

// the commands whose sessions keep the repository's git hooks: they commit and push on the owner's behalf with prompts that never pass --no-verify, so the repository's own checks, a pre-push one included, are meant to run. The Resolve conflicts button runs update-pr, so it is here too. Nothing else belongs in this list: a command that is not exactly one of these runs no hook, so one nobody thought of never keeps them
export const hooksKeptCommands: readonly string[] = ['fix-pr', 'fix-ci', 'update-pr', 'build-item']

// a run's git config, written by the launcher and read by git after every config file, so no clone, global, or system setting overrides it: the credential pair for every run, and a third entry that points core.hooksPath at nothing for every run that does not keep its hooks. A hook in a directory a PR can write would otherwise run as the owner during a review's git commands, possibly before anything has read the PR (section 10 of DESIGN.md, Worktrees, Hooks)
export const gitConfigEnv = (command: string): Readonly<Record<string, string>> =>
  hooksKeptCommands.includes(command)
    ? gitCredentialEnv
    : { ...gitCredentialEnv, GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_2: 'core.hooksPath', GIT_CONFIG_VALUE_2: '/dev/null' }

export const childEnv = (source: Readonly<Record<string, string | undefined>>, home: string, command: string): Record<string, string> => {
  const env: Record<string, string> = { HOME: home, ...gitConfigEnv(command) }
  for (const key of childEnvKeys) {
    const value = source[key]
    if (value !== undefined && value !== '') env[key] = value
  }
  return env
}

// the run a row starts: never review-local, and --no-post on every review of the viewer's own PR. A review, a re-review, and a self-review start in tandem by default, the plain single-model review being the later entry (section 8 of DESIGN.md, Agent cell); a Dependabot review has no tandem mode and stays single

export type RunKind = 'review' | 'reReview' | 'selfReview'
export type DefaultRun = { kind: RunKind, label: string, command: 'review-pr' | 'review-dependabot', args: string[] }

// review-dependabot refuses a branch that is not Dependabot's, so other bots get review-pr
export const isDependabot = (pr: RawOpenPr): boolean => (pr.author?.login ?? '').toLowerCase().includes('dependabot')

// the plain, single-model review of a PR: the entry after the tandem one, and the whole of a Dependabot review
export const singleRun = (pr: RawOpenPr, config: Config): DefaultRun => {
  const number = String(pr.number)
  // unanswered changes requested still offers Self-review here: Fix session is never the default
  if (isMine(pr, config)) return { kind: 'selfReview', label: 'Self-review', command: 'review-pr', args: [number, '--no-post'] }
  const again = viewerReview(pr, config) !== undefined
  return {
    kind: again ? 'reReview' : 'review',
    label: again ? 'Re-review' : 'Review',
    command: isDependabot(pr) ? 'review-dependabot' : 'review-pr',
    args: [number],
  }
}

const tandemLabels: Readonly<Record<RunKind, string>> = { review: 'Tandem review', reReview: 'Tandem re-review', selfReview: 'Tandem self-review' }

// the run the Agent cell's idle button and the drawer's first Start entry start: the same review in tandem, except for a Dependabot review, which stays single. --tandem goes before --no-post; the review-pr prompt reads either flag wherever it stands
export const defaultRun = (pr: RawOpenPr, config: Config): DefaultRun => {
  const single = singleRun(pr, config)
  if (single.command !== 'review-pr') return single
  return { ...single, label: tandemLabels[single.kind], args: [String(pr.number), '--tandem', ...single.args.slice(1)] }
}

// extra review instructions (section 8 of DESIGN.md, Extra instructions): never on a command line, where quoting, length, and flag-like words would corrupt the invocation. The text goes to this file in the run directory, and the request carries the flag, which prompts/review/extra-instructions.md reads
export const extraInstructionsFlag = '--extra-instructions'
export const extraInstructionsFile = 'extra-instructions.txt'

// the commands that accept the flag: a review of a PR or a stack, and no Dependabot review, sweep, Fix session, or Update session
export const takesExtraInstructions = (command: string): boolean => command === 'review-pr' || command === 'review-stack'

// what a review runs under: the standing instructions and the special instructions, each normalized and left out when empty, and null when neither applies. A manual start passes the standing text its confirmation showed and did not omit, or '' when there was none or it was omitted; a scheduled review passes the standing instructions in effect and no special instructions
export const reviewInstructions = (standing: string, special: string): ExtraInstructions | null => {
  const kept = normalizeExtraInstructions(standing)
  const typed = normalizeExtraInstructions(special)
  if (kept === '' && typed === '') return null
  return { source: 'review', standing: kept === '' ? null : kept, special: typed === '' ? null : typed }
}

// the labels of the file's sections, in the order they are written: the standing instructions first, the special instructions second, and only the ones that apply
export const standingHeading = 'Standing instructions:'
export const specialHeading = 'Special instructions:'

// what extra-instructions.txt holds, without its final line break: a review's labeled sections, or a Fix session's relevancy prompt as it is, which fix-pr reads as one prompt
export const extraInstructionsText = (extra: ExtraInstructions): string => {
  if (extra.source === 'relevancy' || extra.source === 'p3') return extra.text
  return [
    ...(extra.standing === null ? [] : [`${standingHeading}\n${extra.standing}`]),
    ...(extra.special === null ? [] : [`${specialHeading}\n${extra.special}`]),
  ].join('\n\n')
}

// the file a run's text gives, or null for none: what the launch compares when it reads the standing instructions again
const fileTextOf = (extra: ExtraInstructions | null): string | null => extra === null ? null : extraInstructionsText(extra)

// a start under those instructions: the one place the flag joins the arguments and the text joins the request, so a run never has one without the other
export const withExtraInstructions = (request: StartRequest, extra: ExtraInstructions | null): StartRequest =>
  extra === null ? request : { ...request, args: [...request.args, extraInstructionsFlag], extraInstructions: extra }

// a scheduled run's arguments under the text its launch has just read: the flag is there exactly when the text is, and after the others, whichever way the arguments were built
const argsUnderText = (args: readonly string[], extra: ExtraInstructions | null): string[] =>
  [...args.filter((arg) => arg !== extraInstructionsFlag), ...(extra === null ? [] : [extraInstructionsFlag])]

// the starts the drawer offers (section 8 of DESIGN.md, Drawer): the row's default run, the same review in tandem, a review of the whole stack, and on the viewer's own PRs a relevancy check, which reads the PR and its base and changes nothing, and a fix session (Claude only), which acts on the changes reviewers requested and pushes its fixes

export type StartKind = 'default' | 'tandem' | 'stack' | 'relevancy' | 'fix' | 'fixCi'
export const startKinds: readonly StartKind[] = ['default', 'tandem', 'stack', 'relevancy', 'fix', 'fixCi']

// what a start does on GitHub, for the confirmation: the kind says how to style it, the text is
// ready to show
export type PostsKind = 'review' | 'nothing' | 'autoApprove' | 'offer' | 'push'
export type StartPosts = { kind: PostsKind, text: string }

export type StartOption = {
  kind: StartKind
  // the run's own label, as the Agent cell shows it while it runs: Re-review, Tandem review, Review stack
  label: string
  // the drawer's Start button
  button: string
  command: string
  // without --emit-json, which the launcher adds
  args: string[]
  // the runners this start works with; fix is Claude only, and hermes is offered only by a slot start whose slot names a Hermes model that can run
  runners: RunRunner[]
  posts: StartPosts
  // the repository and viewer the confirmation names, which the start request carries back so the server refuses it when either is no longer the one in effect
  repo: string
  viewer: string
  // why it cannot start right now, from what the server knows without asking GitHub; null otherwise. A start that runs on Claude alone and whose Claude command is not installed has that reason here
  unavailable: string | null
  // only a start whose Claude command is not installed has this: why a start of it on Claude is refused (src/commands.ts). A start that another runner can run keeps its button, and its confirmation refuses Start while Claude is the runner chosen
  commandMissing?: string
  // only a Self-review's default start has this: its args with the comments check on, which the page shows and the server runs, so neither builds the flag itself
  checkCommentsArgs?: string[]
  // only a Fix session's start has this: what it has to act on, which the confirmation names
  fix?: FixOffer
  // only a Fix CI start has this: how many checks are failing on the PR's head and that head, short, which the confirmation names
  fixCi?: FixCiOffer
  // only a review's start of a human-authored PR has this: the standing instructions in effect, which its confirmation shows with the box that omits them, and the flag the run takes while standing or special instructions apply, so the page builds neither
  extraInstructions?: { standing: string, flag: string }
  // only a review's start has this, and only while that start would wait: the confirmation's second start, Start immediately (jump queue), and the line that says what it does
  jump?: { button: string, text: string }
  // only a start on a PR whose latest run is an auto-review run still waiting in the scheduler's queue has this: the line the confirmation shows, which says the start replaces that run
  replaces?: string
  // only a start that reads a slot has this (a review, re-review, or self-review, single-runner or in tandem, and a stack review): the runner its confirmation opens with, what each runner it offers would start with and where that comes from, the registry models it can pick, and a tandem's secondary
  choice?: StartChoices
  // only a review-pr start of a PR whose latest review session the start would resume has this (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session): the earlier run and its session, the runner and model the resume keeps (text names them), the flags of the earlier run the start carries, which go after the PR number, and the post line of the arguments it runs with. Its confirmation offers Start in a fresh session. Whether the session file is still there, and small enough, is read only as the run starts
  resumable?: Resumable
}

export type Resumable = { runId: number, sessionId: string, runner: RunRunner, model: string | null, text: string, carried: string[], posts: StartPosts }

export const isTandemRun = (args: readonly string[]): boolean => args.includes('--tandem')

// the tandem forms an argument list carries that Pit View never runs: --tandem=<id>, --tandem=manual, and --tandem-secondary in any form are the tandem the owner types by hand, never a start of Pit View's, on any command
export const foreignTandemFlags = (args: readonly string[]): string[] => args.filter((arg) => arg !== '--tandem' && /^--tandem(?:-secondary)?(?:=|$)/.test(arg))

// fix-pr pushes to the PR's branch, so it is offered only on the viewer's own PRs, never a bot's
export const offersFix = (pr: RawOpenPr, config: Config): boolean =>
  isMine(pr, config) && pr.author?.__typename !== 'Bot' && !isBotLogin(pr.author?.login, config)

// what a Fix session has to act on, as far as the cached PR and its runs show (section 8 of DESIGN.md, Fix session): remote is whether GitHub has a change request standing, and selfReview is the PR's self-review that finished last when it read the PR's current head and has findings. The start passes no --source, so the command picks the more recent of the two itself. relevancy is the PR's latest run when it is a relevancy check of the current head that found updates needed, whose prompt a Fix session may take (relevancyPromptOf)
export type FixOffer = { remote: boolean, selfReview: { sha: string, findings: number } | null, relevancy: { runId: number } | null }

// what a Fix CI start has to act on: the checks failing on the PR's head as the cached rollup shows them, which is what its CI failing chip counts, and that head
export type FixCiOffer = { failing: number, head: string }

export const fixCiOfferOf = (pr: RawOpenPr): FixCiOffer => ({ failing: failingChecksOf(pr), head: pr.headRefOid.slice(0, 7).toLowerCase() })

// two commits are the same when one SHA is a prefix of the other, in any letter case
const sameCommit = (a: string, b: string): boolean => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()]
  return x.length > 0 && y.length > 0 && (x.startsWith(y) || y.startsWith(x))
}

// a self-review: a finished review-pr run of the viewer's own PR that posted nothing (--no-post), a tandem one included. A review that posted, and a run that stopped or failed, are not
const isSelfReviewRun = (run: Run): boolean =>
  run.command === 'review-pr' && run.args.includes('--no-post') && run.status === 'done' && run.result?.schema === 'pit-crew/review-result@1' && run.result.reviewed !== null

// the PR's latest run, the one its cell is about: the highest id, whatever order the runs came in
const latestOf = (runs: readonly Run[]): Run | undefined => runs.reduce<Run | undefined>((best, run) => best === undefined || run.id > best.id ? run : best, undefined)

// whether the PR now targets another base branch than the one a relevancy check judged; false for a check that names none
const retargeted = (result: RelevancyResult, pr: RawOpenPr): boolean => result.target !== null && result.target.base !== pr.baseRefName

// a relevancy run's result when the run finished done with a verdict; null for any other run, one waiting for an answer or failed included
const verdictOf = (run: Run): RelevancyResult | null =>
  run.command === 'relevancy-pr' && run.status === 'done' && run.result?.schema === 'pit-crew/relevancy-result@1' && run.result.verdict !== null ? run.result : null

// the relevancy check a PR's drawer acts on: its latest run, when that is a relevancy check that finished done with a verdict, of the PR's current head and base branch. A newer run of any kind, a push since the check, or a retarget leaves none, since the verdict is then about something else
export const relevancyCheckOf = (pr: RawOpenPr, runs: readonly Run[]): { run: Run, result: RelevancyResult, base: string } | null => {
  const run = latestOf(runs)
  const result = run === undefined ? null : verdictOf(run)
  if (run === undefined || result === null) return null
  if (result.head === null || !sameCommit(result.head.sha, pr.headRefOid)) return null
  if (result.target === null || retargeted(result, pr)) return null
  return { run, result, base: result.target.base }
}

// the prompt a Fix session may take: the latest relevancy check's, when it found updates needed
export const relevancyPromptOf = (pr: RawOpenPr, runs: readonly Run[]): { runId: number, text: string } | null => {
  const check = relevancyCheckOf(pr, runs)
  if (check === null || check.result.needsUpdates !== true || check.result.fixPrompt === null) return null
  return { runId: check.run.id, text: normalizeExtraInstructions(check.result.fixPrompt) }
}

export const fixOfferOf = (pr: RawOpenPr, runs: readonly Run[]): FixOffer => {
  // only the self-review that finished last counts, the one whose report PR-<n>.md holds: an earlier one with findings never stands in for a later one that has none or has gone stale; a null or unparsable finishedAt ranks below every valid time, and ties and such times fall back to the higher run id
  const finished = (run: Run): number => { const at = run.finishedAt === null ? NaN : Date.parse(run.finishedAt); return Number.isNaN(at) ? -Infinity : at }
  const latest = [...runs].filter(isSelfReviewRun).sort((a, b) => (finished(b) === finished(a) ? 0 : finished(b) > finished(a) ? 1 : -1) || b.id - a.id)[0]
  const result = latest?.result?.schema === 'pit-crew/review-result@1' ? latest.result : undefined
  const reviewed = result?.reviewed?.sha
  const current = reviewed !== undefined && sameCommit(reviewed, pr.headRefOid) && result !== undefined && result.findings.length > 0
  const prompt = relevancyPromptOf(pr, runs)
  return {
    remote: hasStandingChangeRequest(pr),
    selfReview: current ? { sha: pr.headRefOid.slice(0, 7).toLowerCase(), findings: result.findings.length } : null,
    relevancy: prompt === null ? null : { runId: prompt.runId },
  }
}

// the commands that push to a PR's branch: the fix session, the CI fix, and the update session. They run on Claude and Codex alone, since Hermes and agy have no session of theirs the context rule could continue
export const pushesToPr = (command: string): boolean => command === 'fix-pr' || command === 'fix-ci' || command === 'update-pr'
export const pushRunners: readonly RunnerName[] = ['claude', 'codex']
export const pushRunnerText = (what: string): string => `${what} runs on Claude or Codex; send runner claude or codex, or leave it out`

// null when the kind is offered for this PR, otherwise why it is not
export const notOffered = (kind: StartKind, pr: RawOpenPr, config: Config, stack: Stack | null, runs: readonly Run[] = []): string | null => {
  if (kind === 'tandem' && singleRun(pr, config).command !== 'review-pr') return `Review in tandem is not offered for #${pr.number}: review-dependabot has no tandem mode`
  if (kind === 'stack' && stack === null) return `Review stack is not offered for #${pr.number}: GitHub does not mark it as part of a stack`
  // the check reads the PR as its author, and judges it against what its own body set out to do, so it is offered on the viewer's own PRs alone, never a bot's
  if (kind === 'relevancy' && !offersFix(pr, config)) return `Relevancy check is offered only on your own PRs, and #${pr.number} is not yours`
  if (kind === 'fix' && !offersFix(pr, config)) return `Fix session is offered only on your own PRs, and #${pr.number} is not yours`
  // Fix CI pushes to the PR's branch as Fix session does, so it has the same owner rule, and it acts only on what the CI failing chip shows: checks failing on the PR's current head, never an older commit's
  if (kind === 'fixCi' && !offersFix(pr, config)) return `Fix CI is offered only on your own PRs, and #${pr.number} is not yours`
  if (kind === 'fixCi' && failingChecksOf(pr) === 0) return `Fix CI is not offered for #${pr.number}: no check is failing on its current head`
  // a relevancy check's prompt is something to act on too; the start route still refuses a start that has only that and does not send the prompt (fixNeedsPrompt)
  if (kind === 'fix') {
    const offer = fixOfferOf(pr, runs)
    if (!offer.remote && offer.selfReview === null && offer.relevancy === null) return `Fix requested changes is not offered for #${pr.number}: GitHub shows no request to act on, no finished self-review of its current head has findings, and no relevancy check of its current head wrote a prompt`
  }
  return null
}

// why a Fix session that sends no prompt is refused when the relevancy check's prompt is all the PR has to act on, or null: the plain start would find nothing to fix
export const fixNeedsPrompt = (pr: RawOpenPr, runs: readonly Run[]): string | null => {
  const offer = fixOfferOf(pr, runs)
  return !offer.remote && offer.selfReview === null ? `Fix requested changes is not offered for #${pr.number}: GitHub shows no request to act on and no finished self-review of its current head has findings, so a Fix session here starts only with the relevancy check's prompt` : null
}

// what a slot start's confirmation offers (StartChoices): the runner it opens with is what a start that names no runner would run, and every other runner offered, and every model picked, is a per-run override. Null for a start that reads no slot
export const startChoicesFor = (config: Config, command: string, args: readonly string[], runners: readonly RunRunner[], hermes: HermesState, available: RunnerAvailability = runnersUnread): { choice: StartChoices, runners: RunRunner[] } | null => {
  const slot = slotOfStart(command)
  if (slot === null) return null
  const tandem = isTandemRun(args)
  const opening = chooseStartModel(config, slot, {}, hermes)
  const offered: RunRunner[] = runners.includes(opening.runner) ? [...runners] : [...runners, opening.runner]
  // every runner keeps the start's own flags and posts as they say: a review in tandem's reviewers never post whatever runner the first is on, and Pit View posts its checked report
  const runs = (_runner: RunRunner): Pick<ChoiceByRunner, 'args' | 'posts'> => ({
    args: [...args],
    posts: postsFor(command, args, config.viewer),
  })
  const byRunner: Partial<Record<RunRunner, ChoiceByRunner>> = {}
  for (const runner of offered) {
    const choice = runner === opening.runner ? opening : chooseStartModel(config, slot, { runner }, hermes)
    byRunner[runner] = { text: choiceText(choice, slot), source: choice.source, ...runs(runner) }
  }
  // a Hermes model can be picked while Hermes can run, and an agy model always, though the slot names none, so each one's command and post line are there for it
  const supported: RunRunner[] = registryReviews.includes(command) ? [...new Set<RunRunner>([...offered, ...registryRunners])] : offered
  if (supported.includes('hermes') && hermes.available && byRunner.hermes === undefined) byRunner.hermes = { text: null, source: null, ...runs('hermes') }
  if (supported.includes('agy') && byRunner.agy === undefined) byRunner.agy = { text: null, source: null, ...runs('agy') }
  const picks = picksFor(config, slot, supported, hermes, opening.source === 'slot' ? opening.id : null, available)
  const secondary = tandem ? tandemSecondaryOf(config) : null
  const offer = (second: SecondaryChoice): SecondaryOffer => ({
    text: secondaryText(config, second), notice: second.notice, id: second.id, runner: second.runner, consolidator: consolidatorWords(config),
    picks: picksFor(config, slot, supported, hermes, second.id, available),
  })
  return {
    choice: { slot, runner: opening.runner, byRunner, notice: opening.notice, picks, ...(secondary === null ? {} : { secondary: offer(secondary) }), ...(Object.keys(available).length === 0 ? {} : { unavailable: available }) },
    runners: offered,
  }
}

const postsFor = (command: string, args: readonly string[], viewer: string): StartPosts => {
  if (command === 'review-stack') {
    return { kind: 'offer', text: 'Posts nothing; writes the report only. It stops to offer posting it on the top PR, and you answer in the session.' }
  }
  if (command === 'review-dependabot') {
    return { kind: 'autoApprove', text: `Posts its report to the PR as @${viewer} and may approve the PR automatically.` }
  }
  if (args.includes('--no-post')) return { kind: 'nothing', text: 'Posts nothing; writes the report only.' }
  return { kind: 'review', text: `Posts its report to the PR as @${viewer}: an approval, a request for changes, or a comment, per the findings.` }
}

// the slot a review of this PR takes under the cap: a self-review for the viewer's own PR, otherwise a review
export const slotOf = (pr: RawOpenPr, config: Config): ReviewSlot => isMine(pr, config) ? 'selfReview' : 'review'

// what a button that starts a review says when the review would wait in the queue
export const queueText = (text: string): string => `Queue ${text.charAt(0).toLowerCase()}${text.slice(1)}`

export const jumpButton = 'Start immediately (jump queue)'

// what the jump says it does, from the count in flight now and the cap: this review starts now, the count it makes against the cap, and, when that is above the cap, that nothing else starts until the count falls below it
export const jumpText = (running: number, cap: number): string => {
  const count = running + 1
  if (count <= cap) return `This review starts now, ahead of the queue (${count} running, cap ${cap}).`
  return `This review starts now, ahead of the queue, and ${count} reviews will be running, above the review cap (${count} running, cap ${cap}). Nothing else starts until the count falls below the cap.`
}

// the note a queued auto-review run ends with when a start by hand takes its place
export const supersededNote = 'superseded'

// what a start says when the PR's auto-review run is only queued: the start takes that run's place
export const replacesText = 'This PR has an auto-review waiting in the queue. Starting now replaces it.'

const buttons: Readonly<Record<RunKind, string>> = { review: 'Review PR', reReview: 'Re-review PR', selfReview: 'Self-review' }

// the starts a PR offers now; busy is whether a run for it is in flight, and replaces whether the only run in flight is an auto-review run still queued, which a start takes the place of (so the PR is not busy and each start says it replaces that run)
export const startOptions = (pr: RawOpenPr, config: Config, stack: Stack | null, busy: boolean, queueing: Queueing | null = null, runs: readonly Run[] = [], replaces = false, hermes: HermesState = hermesUnread, missing: MissingCommands = noneMissing, available: RunnerAvailability = runnersUnread): StartOption[] => {
  // a slot start carries what each of its runners would start with, the registry models it can pick, and Hermes as a runner when its slot names a Hermes model that can run
  const chosen = (command: string, args: readonly string[], runners: RunRunner[]): Pick<StartOption, 'runners' | 'choice'> => {
    const found = startChoicesFor(config, command, args, runners, hermes, available)
    return found === null ? { runners } : { runners: found.runners, choice: found.choice }
  }
  const single = singleRun(pr, config)
  // a review's button says queue when a review of this PR would wait; a fix session is not a review and keeps its text
  const waits = queueing !== null && queueing[slotOf(pr, config)]
  const reviewButton = (text: string): string => waits ? queueText(text) : text
  // a review that would wait also offers to start at once, past the queue; a fix session never does
  const jump: Pick<StartOption, 'jump'> = waits ? { jump: { button: jumpButton, text: jumpText(queueing.running ?? 0, config.maxConcurrentReviews) } } : {}
  const replacing: Pick<StartOption, 'replaces'> = replaces && !busy ? { replaces: replacesText } : {}
  const { repo, viewer } = config
  const unavailable = busy
    ? `a run for #${pr.number} is already in flight`
    : config.cloneDir === undefined ? `set cloneDir in the config to your local clone of ${config.repo} before starting a run` : null
  const extraBox = (command: string): Pick<StartOption, 'extraInstructions'> =>
    takesExtraInstructions(command) ? { extraInstructions: { standing: config.extraReviewInstructions, flag: extraInstructionsFlag } } : {}
  // the PR's latest review session, which a review-pr start resumes when its runner and model can still run it
  const earlier = earlierSessionOf(runs)
  const resumable = (command: string, args: readonly string[]): Pick<StartOption, 'resumable'> => {
    if (command !== 'review-pr' || earlier === null || earlier.sessionId === null) return {}
    const kept = withCarried(args, earlier.args)
    const target = resumeTarget(earlier, config, hermes, inTandem(kept))
    if ('unavailable' in target) return {}
    const carried = kept.filter((arg) => !args.includes(arg))
    return { resumable: { runId: earlier.id, sessionId: earlier.sessionId, runner: target.runner, model: target.model, text: `${modelText(target.runner, target.id, target.model)} (${runnerWords[target.runner]})`, carried, posts: postsFor('review-pr', resumedArgs(args, earlier.args, target.runner), viewer) } }
  }
  const options: StartOption[] = []
  // the tandem review leads, the plain one follows it; the Comments check box is offered by the plain Self-review alone
  if (notOffered('tandem', pr, config, stack) === null) {
    const plan = defaultRun(pr, config)
    options.push({
      kind: 'tandem', label: plan.label, button: reviewButton(`${buttons[plan.kind].replace(/ PR$/, '')} in tandem`), command: 'review-pr', args: plan.args,
      ...chosen('review-pr', plan.args, ['claude', 'codex']), posts: postsFor('review-pr', plan.args, viewer), repo, viewer, unavailable, ...extraBox('review-pr'), ...jump, ...replacing, ...resumable('review-pr', plan.args),
    })
  }
  options.push({
    kind: 'default', label: single.label, button: reviewButton(buttons[single.kind]), command: single.command, args: single.args,
    ...chosen(single.command, single.args, ['claude', 'codex']), posts: postsFor(single.command, single.args, viewer), repo, viewer, unavailable,
    ...(single.kind === 'selfReview' ? { checkCommentsArgs: [...single.args, '--check-comments'] } : {}),
    ...extraBox(single.command),
    ...jump,
    ...replacing,
    ...resumable(single.command, single.args),
  })
  if (notOffered('stack', pr, config, stack) === null) {
    options.push({
      kind: 'stack', label: 'Review stack', button: reviewButton('Review stack'), command: 'review-stack', args: [String(pr.number)],
      ...chosen('review-stack', [String(pr.number)], ['claude', 'codex']), posts: postsFor('review-stack', [], viewer), repo, viewer, unavailable, ...extraBox('review-stack'), ...jump, ...replacing,
    })
  }
  // read-only and never the default: it takes no box, jumps no queue, and stands in no line, as a Fix session does not
  if (notOffered('relevancy', pr, config, stack) === null) {
    options.push({
      kind: 'relevancy', label: 'Relevancy check', button: 'Check relevancy', command: 'relevancy-pr', args: [String(pr.number)], runners: ['claude', 'codex'],
      posts: { kind: 'nothing', text: 'Posts nothing and changes nothing: it reads the PR and its base branch and says whether the PR is still needed and whether it needs updates.' },
      repo,
      viewer,
      unavailable,
      ...replacing,
    })
  }
  // never --no-post: the push is what it is for; and no --source, so the command's own default (the more recent of the two sources) applies
  if (notOffered('fix', pr, config, stack, runs) === null) {
    options.push({
      kind: 'fix', label: 'Fix session', button: 'Fix requested changes', command: 'fix-pr', args: [String(pr.number)], runners: ['claude', 'codex'],
      posts: {
        kind: 'push',
        text: `Pushes new commits to ${pr.headRefName} on GitHub. It posts no replies or reviews, and stops to ask when a request needs judgment.`,
      },
      repo,
      viewer,
      unavailable,
      fix: fixOfferOf(pr, runs),
      ...replacing,
    })
  }
  // the CI fix: on the viewer's own PR that shows the CI failing chip. Like a Fix session it is never the default, never waits in the review queue, and takes no box
  if (notOffered('fixCi', pr, config, stack, runs) === null) {
    options.push({
      kind: 'fixCi', label: 'Fix CI', button: 'Fix CI', command: 'fix-ci', args: [String(pr.number)], runners: ['claude', 'codex'],
      posts: {
        kind: 'push',
        text: `Pushes new commits to ${pr.headRefName} on GitHub. It re-runs no check and posts nothing, reports flaky or infrastructure failures and tooling fixes without making them, and stops to ask when a failure needs judgment.`,
      },
      repo,
      viewer,
      unavailable,
      fixCi: fixCiOfferOf(pr),
      ...replacing,
    })
  }
  return options.map((option) => withCommandCheck(option, missing, option.kind === 'tandem' ? tandemFixedRunners(config) : []))
}

// the runners a review in tandem runs on whatever its confirmation picks: its second reviewer's and its consolidator's
const tandemFixedRunners = (config: Pick<Config, 'models'>): RunRunner[] => [tandemSecondaryOf(config).runner, resolveModels(config.models).slots.consolidator.runner]

// a start whose Claude command is not installed says so (section 8 of DESIGN.md, Launching runs, Installed commands): one that runs on Claude alone, or a review in tandem with a role on Claude whatever is picked, cannot start, and its button says why, unless something else already stops it; one that another runner can run keeps its button and carries the reason for its confirmation
export const withCommandCheck = <O extends Pick<StartOption, 'command' | 'runners' | 'unavailable'>>(option: O, missing: MissingCommands, always: readonly RunRunner[] = []): O & Pick<StartOption, 'commandMissing'> => {
  const refused = commandRefusal(missing, option.command, 'claude')
  if (refused === null) return option
  const claudeAlone = always.includes('claude') || option.runners.every((runner) => runner === 'claude')
  return { ...option, commandMissing: refused, ...(claudeAlone && option.unavailable === null ? { unavailable: refused } : {}) }
}

// the Agent cell on a row (section 8 of DESIGN.md)

// runner is the runner the run would go on: the configured one, or for a review in tandem its consolidator's, which may be any runner
export type AgentAction = { kind: RunKind, label: string, command: string, args: string[], runner: RunRunner }

// the cell's summary of a review's result.json
export type ReviewSummary = {
  kind: 'review'
  verdict: Verdict | null
  recommendation: Recommendation | null
  findings: number
  ci: CiState | null
  posted: Posted | null
  notPostedReason: NotPostedReason | null
  report: string | null
  // present on an auto-review whose own post GitHub refused (postRefused), so the drawer says the report was not posted rather than that the post may have landed
  postRefused?: true
}

// the cell's summary of a fix's result.json: what the drawer shows without reading the file
export type FixSummary = {
  kind: 'fix'
  // how many requests, then how many of each triage and each outcome (every key present)
  requests: number
  triage: Record<FixTriage, number>
  outcomes: Record<FixOutcome, number>
  // the head as a full SHA; each commit's SHA short, as the report writes it
  pushed: { branch: string, head: string, count: number, commits: FixCommit[] } | null
  notPushedReason: NotPushedReason | null
  // a Resolve P3s session's new branch, its base, and the PR it opened; null or absent for any other fix
  newPr?: NewPr | null
  checks: FixCheck[]
  worktree: string | null
  report: string | null
}

// the cell's summary of a CI fix's result.json: what the drawer's finished block shows without reading the file
export type FixCiSummary = {
  kind: 'fixCi'
  // how many checks were failing on the head, how many of them are required, then how many of each triage and each outcome (every key present)
  failures: number
  required: number
  triage: Record<FixCiTriage, number>
  outcomes: Record<FixOutcome, number>
  // the checks a commit fixed, by name
  addressed: string[]
  // the flaky or infrastructure failures, reported and left alone
  flaky: { name: string, summary: string }[]
  // the tooling fixes that would be needed, which the command never makes
  tooling: { name: string, path: string, why: string }[]
  // how many failing checks belonged to an older commit and were not addressed
  stale: number
  pushed: { branch: string, head: string, count: number, commits: FixCommit[] } | null
  notPushedReason: NotPushedReason | null
  checks: FixCheck[]
  worktree: string | null
  report: string | null
}

// the cell's summary of an update's result.json
export type UpdateSummary = {
  kind: 'update'
  // the primary branch it updated from, and its commit, short
  base: string | null
  upstream: string | null
  method: UpdateMethod | null
  methodReason: string | null
  conflicts: UpdateConflict[]
  checks: FixCheck[]
  // the head as a full SHA
  pushed: UpdatePushed | null
  notPushedReason: NotUpdatedReason | null
  worktree: string | null
}

// the cell's summary of a relevancy check's result.json: the whole verdict, since the drawer shows the reason, offers Close PR on it, and shows the prompt
export type RelevancySummary = {
  kind: 'relevancy'
  verdict: RelevancyVerdict | null
  reason: string | null
  needsUpdates: boolean | null
  fixPrompt: string | null
  // the base branch it judged against, and its commit, short
  base: string | null
  upstream: string | null
}

// null for a sweep, whose rows the bot group's drawer renders (P2.7)
export type AgentResult = ReviewSummary | FixSummary | FixCiSummary | UpdateSummary | RelevancySummary

export type AgentCell = {
  // queued while a review waits for a slot under the cap; running while a run is in flight; done while its latest run's outcome still stands; idle with no run, or once the PR's head has moved past the commit the latest run reviewed
  state: 'idle' | 'queued' | 'running' | 'done'
  // the run's label, or the idle action's
  label: string
  // what Start does now: the row's default run with the configured runner
  action: AgentAction
  // what the drawer's Start buttons can start now; the default is the first
  starts: StartOption[]
  // the provider a new Fix, Update, or Resolve P3s session starts on now, present only when it is Codex; one that continues a session runs on that session's (section 14 of DESIGN.md, The context rule)
  sessionRunner?: 'codex'
  // only while neither Claude nor Codex can run update-pr (not installed, not signed in, or Claude's command file missing): why Update branch and Resolve conflicts cannot start
  updateRefusal?: string
  // only while Claude's update-pr command file is missing: Update branch and Resolve conflicts then run on Codex, and their confirmations name its model
  updateCommandMissing?: string
  // the model each runner will start with, named for the confirmations that ask before a click starts a run; the same configuration the command line is built from
  models: RunnerModels
  // own PRs: the self-review report's time; others': the viewer's latest review
  lastReviewAt: string | null
  // the latest run, null fields when there is none
  runId: number | null
  runner: RunRunner | null
  command: string | null
  args: string[] | null
  status: RunStatus | null
  startedAt: string | null
  lastStepAt: string | null
  step: { name: string, state: string } | null
  // the latest run's five step slots in order; all pending with no run, or one that never stepped
  steps: StepSlot[]
  // whether the latest run was a tandem review
  tandem: boolean
  // the warnings about Pit View's OpenRouter key the latest run carries (a hermes run's key mismatch at its launch, and a copy that changed while it ran), which the drawer shows on its running card and its finished block; none when left out
  keyWarnings?: KeyWarning[]
  // the commit the latest run's record says it read, as the run wrote it: a review's reviewed commit, a fix's or an update's head; null with no run or no commit recorded
  commit: string | null
  finishedAt: string | null
  // the done text: Changes requested, Approved, Clean · mark ready?, Failed · no result, and so on
  text: string | null
  result: AgentResult | null
  question: string | null
  // why it failed: a kind such as noResult, optionally followed by ': ' and detail
  note: string | null
  // the latest run was started ahead of the queue with Start immediately (jump queue)
  jumped: boolean
  // the owner's re-read replaced the outcome recorded at exit; the note is then the original one unless the run failed again
  resolvedByHand: boolean
  // the note recorded at exit, kept once a failed re-read replaced it; null while the note is still the original
  firstNote: string | null
  resume: string | null
  costUsd: number | null
  // the standing and special instructions the latest run used, or for a Fix session the prompt a relevancy check wrote; null for none
  extraInstructions: ExtraInstructions | null
  // the roles and models the latest run recorded (section 8 of DESIGN.md, Launching runs, Recording the models); null with no run, and for a run from before they were recorded, which the drawer reads as not recorded
  recorded: RunModels | null
  // how the latest run's session started, when it was a review-pr run (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session): resumed from an earlier run's session, or fresh with the reason, which for a first review is that no earlier review session exists; null with no run, for every command but review-pr, and for a run from before it was recorded
  sessionStart: SessionStart | null
  // who started the latest run, null with none; when an auto-review run was queued (null for a manual run); and whether the run posted: true when it did, false once it has ended without posting, null before it ends or with no run
  origin: Origin | null
  queuedAt: string | null
  posted: boolean | null
  // the post a blocked run's report may still get from the drawer's Post it; null for anything else
  postOffer: PostOffer | null
  // the post button's offer for the stored report of an auto-review run that ran with --no-post, or that posted nothing because CI had not finished or the head moved; null for anything else (section 10, Posting)
  storedOffer: StoredOffer | null
  // Clear mark's offer for the run whose post from Pit View ended with an unknown outcome, when that run is the one the drawer's offers are about (section 8, Launching runs, Clearing the mark); null for anything else
  clearMark: ClearMarkOffer | null
  // how the mark of the run on show was last cleared, by hand or by a refresh, for the drawer's one line about it; null while none was
  markCleared: MarkCleared | null
  // set while the run on show is a stack review started from another PR: that PR's number, the run's id, which tells it from another run a page builds a card for from the same row, the status of this PR's own latest run behind it, null with none, and the full head SHA of the stack's top layer, which is what the review reads, null when the top layer cannot be told. Null on the PR it started from, and on every other cell
  stackRun: { from: number, runId: number, ownStatus: RunStatus | null, headSha: string | null } | null
}

export type FailureKind = 'noResult' | 'noReport' | 'badResult' | 'permissionDenied' | 'serverRestarted' | 'spawnFailed' | 'worktreeFailed' | 'providerLimit' | 'modelUnavailable'

const failureTexts: Readonly<Record<FailureKind, string>> = {
  noResult: 'no result',
  noReport: 'no report',
  badResult: 'bad result',
  permissionDenied: 'permission denied',
  serverRestarted: 'server restarted',
  spawnFailed: 'could not start',
  worktreeFailed: 'no worktree',
  providerLimit: 'provider limit',
  modelUnavailable: 'model unavailable',
}

// a finished run's note for what the owner must see though it changes no outcome (section 8 of DESIGN.md, Structured findings): each finding set aside, and prose that appears to state a finding the list leaves out, after advisory:, which no failure note starts with; null when there is none
export const advisoryPrefix = 'advisory: '
// a run's note that also has an advisory: the judgment's own note, then this, then the advisory's lines, so a failure or a stop keeps its kind first and the owner still sees each finding set aside and each flag (section 8 of DESIGN.md, Structured findings)
export const advisoryJoin = ' · advisory: '

// the judgment's note and the advisory together, neither dropped for the other
export const withAdvisory = (note: string | null, advisory: string | null): string | null =>
  note === null ? advisory : advisory === null ? note : `${note}${advisoryJoin}${advisory.slice(advisoryPrefix.length)}`

// a run's note taken apart again: the judgment's note and the advisory's lines, each null when absent
export const splitAdvisory = (note: string | null): { note: string | null, advisory: string | null } => {
  if (note === null) return { note: null, advisory: null }
  if (note.startsWith(advisoryPrefix)) return { note: null, advisory: note.slice(advisoryPrefix.length) }
  const at = note.indexOf(advisoryJoin)
  return at < 0 ? { note, advisory: null } : { note: note.slice(0, at), advisory: note.slice(at + advisoryJoin.length) }
}

export const advisoryNote = (lines: readonly string[]): string | null => {
  // never cut: a cut could leave out a finding set aside, which the owner must see
  return lines.length === 0 ? null : `${advisoryPrefix}${lines.join(' · ')}`
}

export const noteKind = (note: string | null): FailureKind | null => {
  // the scheduler's word on what became of a failed run goes before the note that says how it failed
  const kind = note?.replace(/^(?:failedTwice|postUnknown): /, '').split(':')[0] ?? ''
  return kind in failureTexts ? kind as FailureKind : null
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`

// a finished fix that pushed nothing: nothing to fix, or the owner discarded the commits at a stop
const notPushedTexts: Readonly<Record<NotPushedReason, string>> = {
  nothingToFix: 'Nothing to fix',
  awaitingAnswer: 'Not pushed',
  checksFailed: 'Not pushed · checks failed',
  checksNotRun: 'Not pushed · checks not run',
  pushFailed: 'Not pushed · push refused',
}

// a CI fix reads as a fix does: what it pushed, or why it pushed nothing
const fixText = (result: Pick<FixResult, 'pushed' | 'notPushedReason'> & { newPr?: FixResult['newPr'] }): string => {
  const opened = result.newPr?.opened ?? null
  if (result.pushed !== null && opened !== null) return `Fixed · opened #${opened.number}`
  if (result.pushed !== null) return `Fixed · pushed ${plural(result.pushed.commits.length, 'commit')}`
  return result.notPushedReason === null ? 'Done' : notPushedTexts[result.notPushedReason]
}

// a finished update that pushed nothing: already up to date, or the owner discarded the update at a stop
const notUpdatedTexts: Readonly<Record<NotUpdatedReason, string>> = {
  upToDate: 'Already up to date',
  awaitingAnswer: 'Not pushed',
  checksFailed: 'Not pushed · checks failed',
  checksNotRun: 'Not pushed · checks not run',
  pushFailed: 'Not pushed · push refused',
}

const updateText = (result: UpdateResult): string => {
  const base = result.target?.base ?? 'the primary branch'
  if (result.pushed !== null) return result.method === 'rebase' ? `Rebased onto ${base}` : `Merged ${base} in`
  return result.notPushedReason === null ? 'Done' : notUpdatedTexts[result.notPushedReason]
}

const pushRefused = (result: RunResultJson | null): boolean =>
  (result?.schema === 'pit-crew/fix-result@1' || result?.schema === 'pit-crew/fix-ci-result@1' || result?.schema === 'pit-crew/update-result@1') && result.notPushedReason === 'pushFailed'

const postNotes: Partial<Readonly<Record<NotPostedReason, string>>> = { ghFailed: ' · post failed', postBlocked: ' · post not made' }

// a review that posted nothing because CI had not finished or the head moved, which leaves its report for the owner to post (section 10 of DESIGN.md, Posting, Which buttons show)
export const notPostedForCiOrHead = (reason: NotPostedReason | null): boolean => reason === 'ciPending' || reason === 'headMoved'

// whether a review result's ghFailed error shows GitHub answered and refused (an authentication or rate-limit failure, an HTTP 4xx, or a GraphQL error, never a network failure), read by the same rule the post guard takes its mark off by (refusedByGitHubWords). A timeout, a lost connection, a 5xx, unrecognized words, or no error leave the worker post's outcome unknown, since the worker's own post never carries Pit View's post mark
const refusedGhFailed = (result: ReviewResult): boolean =>
  result.notPostedReason === 'ghFailed' && result.posted === null && result.error !== null && refusedByGitHubWords(result.error)

// an auto-review whose own post GitHub refused: it finished with a review that reads ghFailed, posted nothing, recorded an error that shows GitHub refused it, and has its post mark off, so no post from Pit View has begun on it (section 10 of DESIGN.md, Posting, A post GitHub refused). A run whose mark is on, or whose worker error does not show a refusal, has an unknown post fate and is not this
export const postRefused = (run: Pick<Run, 'status' | 'origin' | 'result' | 'postAttemptedAt'>): boolean =>
  run.status === 'done' && run.origin === 'auto' && run.postAttemptedAt === null && run.result?.schema === 'pit-crew/review-result@1' && refusedGhFailed(run.result)

// the cell's text for a finished run, from section 8's mappings: a review's verdict and posted, a fix's push, an update's method
export const doneText = (run: Pick<Run, 'status' | 'result' | 'note'> & { resolvedByHand?: boolean, origin?: Origin }, ownDraft: boolean): string => {
  if (run.status === 'stopped') return 'Stopped'
  if (run.status === 'skipped') return 'Skipped'
  if (run.status === 'needsInput') return 'Needs your answer'
  if (run.status === 'failed') {
    const kind = noteKind(run.note)
    if (kind !== null) return `Failed · ${failureTexts[kind]}`
    return pushRefused(run.result) ? 'Failed · push refused' : 'Failed'
  }
  const result = run.result
  const byHand = run.resolvedByHand === true ? ' · finished by hand' : ''
  if (result?.schema === 'pit-crew/fix-result@1' || result?.schema === 'pit-crew/fix-ci-result@1') return `${fixText(result)}${byHand}`
  if (result?.schema === 'pit-crew/update-result@1') return `${updateText(result)}${byHand}`
  // Relevant or Irrelevant and nothing more, whether or not updates are needed: the drawer says that
  if (result?.schema === 'pit-crew/relevancy-result@1') return `${result.verdict === 'irrelevant' ? 'Irrelevant' : result.verdict === 'relevant' ? 'Relevant' : 'Done'}${byHand}`
  if (result === null || result.schema !== 'pit-crew/review-result@1' || result.verdict === null) return `Done${byHand}`
  let text = 'Clean'
  if (result.verdict === 'changesRequested') text = 'Changes requested'
  else if (ownDraft) text = 'Clean · mark ready?'
  else if (result.posted?.form === 'approve') text = 'Approved'
  else if (result.posted?.form === 'comment') text = 'Clean · CI failed'
  // an auto-review run that passed --no-post says so, and a manual one reads as its result alone; a review that posted nothing because CI had not finished or the head moved says so whatever started it
  const unposted = (run.origin === 'auto' && result.notPostedReason === 'noPost') || notPostedForCiOrHead(result.notPostedReason) ? ' · not posted' : ''
  return `${text}${result.notPostedReason === null ? '' : postNotes[result.notPostedReason] ?? ''}${unposted}${byHand}`
}

const countBy = <K extends string>(keys: readonly K[], values: readonly K[]): Record<K, number> =>
  Object.fromEntries(keys.map((key) => [key, values.filter((value) => value === key).length])) as Record<K, number>

const fixSummary = (result: FixResult): FixSummary => ({
  kind: 'fix',
  requests: result.requests.length,
  triage: countBy(fixTriages, result.requests.map((request) => request.triage)),
  outcomes: countBy(fixOutcomes, result.requests.map((request) => request.outcome)),
  pushed: result.pushed === null ? null : {
    branch: result.pushed.branch,
    head: result.pushed.head,
    count: result.pushed.commits.length,
    commits: result.pushed.commits.map((commit) => ({ sha: commit.sha.slice(0, 7), subject: commit.subject })),
  },
  notPushedReason: result.notPushedReason,
  ...result.newPr == null ? {} : { newPr: result.newPr },
  checks: result.checks,
  worktree: result.worktree,
  // only FIX-<n>.md, so the drawer never opens another report from a fix run
  report: result.report !== null && baseName(result.report) === fixReportFile(result) ? result.report : null,
})

const fixCiSummary = (result: FixCiResult): FixCiSummary => ({
  kind: 'fixCi',
  failures: result.failures.length,
  required: result.failures.filter((failure) => failure.required).length,
  triage: countBy(fixCiTriages, result.failures.map((failure) => failure.triage)),
  outcomes: countBy(fixOutcomes, result.failures.map((failure) => failure.outcome)),
  addressed: result.failures.filter((failure) => failure.outcome === 'fixed').map((failure) => failure.name),
  flaky: result.failures.filter((failure) => failure.triage === 'flaky').map((failure) => ({ name: failure.name, summary: failure.summary })),
  tooling: result.failures.flatMap((failure) => failure.tooling === null ? [] : [{ name: failure.name, path: failure.tooling.path, why: failure.tooling.why }]),
  stale: result.stale.length,
  pushed: result.pushed === null ? null : {
    branch: result.pushed.branch,
    head: result.pushed.head,
    count: result.pushed.commits.length,
    commits: result.pushed.commits.map((commit) => ({ sha: commit.sha.slice(0, 7), subject: commit.subject })),
  },
  notPushedReason: result.notPushedReason,
  checks: result.checks,
  worktree: result.worktree,
  // only FIX-CI-<n>.md, so the drawer never opens another report from a CI fix run
  report: result.report !== null && baseName(result.report) === fixCiReportFile(result) ? result.report : null,
})

const updateSummary = (result: UpdateResult): UpdateSummary => ({
  kind: 'update',
  base: result.target?.base ?? null,
  upstream: result.upstream === null ? null : result.upstream.sha.slice(0, 7),
  method: result.method,
  methodReason: result.methodReason,
  conflicts: result.conflicts,
  checks: result.checks,
  pushed: result.pushed,
  notPushedReason: result.notPushedReason,
  worktree: result.worktree,
})

const relevancySummary = (result: RelevancyResult): RelevancySummary => ({
  kind: 'relevancy',
  verdict: result.verdict,
  reason: result.reason,
  needsUpdates: result.needsUpdates,
  fixPrompt: result.fixPrompt === null ? null : normalizeExtraInstructions(result.fixPrompt),
  base: result.target?.base ?? null,
  upstream: result.upstream === null ? null : result.upstream.sha.slice(0, 7),
})

const agentResult = (result: RunResultJson | null, refused = false): AgentResult | null => {
  if (result?.schema === 'pit-crew/fix-result@1') return fixSummary(result)
  if (result?.schema === 'pit-crew/fix-ci-result@1') return fixCiSummary(result)
  if (result?.schema === 'pit-crew/relevancy-result@1') return relevancySummary(result)
  if (result?.schema === 'pit-crew/update-result@1') return updateSummary(result)
  if (result === null || result.schema !== 'pit-crew/review-result@1') return null
  return {
    kind: 'review',
    verdict: result.verdict,
    recommendation: result.recommendation,
    findings: result.findings.length,
    ci: result.ci,
    posted: result.posted,
    notPostedReason: result.notPostedReason,
    report: result.report,
    ...(refused ? { postRefused: true } : {}),
  }
}

// the heads a finished run's outcome is about: the commit a review read; the head a fix or an update pushed, and the head it read, since the cached row keeps that one until the PR is next fetched. Empty when the run stopped first, so its outcome stands
const standingShas = (run: Run): string[] => {
  const result = run.result
  if (result?.schema === 'pit-crew/review-result@1') return result.reviewed === null ? [] : [result.reviewed.sha]
  if (result?.schema === 'pit-crew/fix-result@1' || result?.schema === 'pit-crew/fix-ci-result@1' || result?.schema === 'pit-crew/update-result@1') {
    return [result.pushed?.head, result.head?.sha].filter((sha) => sha !== undefined)
  }
  if (result?.schema === 'pit-crew/relevancy-result@1') return result.head === null ? [] : [result.head.sha]
  return []
}

// the commit the run record names as the one it read, never the PR's current head
const recordedCommit = (run: Run): string | null => {
  const result = run.result
  if (result?.schema === 'pit-crew/review-result@1') return result.reviewed?.sha ?? null
  if (result?.schema === 'pit-crew/fix-result@1' || result?.schema === 'pit-crew/fix-ci-result@1' || result?.schema === 'pit-crew/update-result@1' || result?.schema === 'pit-crew/relevancy-result@1') return result.head?.sha ?? null
  return null
}

// the form a blocked run's post takes, by the rules the review prompts post under: the findings, then CI, and for Dependabot the recommendation too, as far as the cached PR and the result can tell
export const postFormOf = (result: ReviewResult, pr: RawOpenPr, config: Config): PostForm => {
  if (result.verdict === 'changesRequested') return 'requestChanges'
  const green = result.ci === 'green' || result.ci === 'none'
  if (result.command !== 'review-dependabot') return green ? 'approve' : 'comment'
  if (result.recommendation === 'approve') return green && !pr.isDraft && pr.mergeable !== 'CONFLICTING' ? 'approve' : 'comment'
  // a plain comment does not supersede an earlier approval, which would go on vouching for a version this review says not to merge
  return result.recommendation !== null && viewerReview(pr, config)?.state === 'APPROVED' ? 'requestChanges' : 'comment'
}

// gh's arguments for that post: the command the worker would have run, with the repository named, since Pit View's own gh runs in no clone
export const postArgs = (repo: string, number: number, form: PostForm, bodyFile: string): string[] => {
  if (form === 'comment') return ['pr', 'comment', String(number), '--repo', repo, '--body-file', bodyFile]
  return ['pr', 'review', String(number), '--repo', repo, form === 'approve' ? '--approve' : '--request-changes', '--body-file', bodyFile]
}

// what Post it would do, for the confirmation; the server judges a click by this same function, against the cache as it is then
export type PostOffer = {
  runId: number
  form: PostForm
  // the saved report's file name and its path written with ~
  report: string
  reportPath: string
  // the full head the review read, which is the PR's head
  headSha: string
  repo: string
  viewer: string
  // the command as the confirmation shows it
  command: string
}

// a blocked or refused post stays open to Post it only for the run's own PR, at the head it reviewed, while the viewer has not reviewed that head some other way, with the report it finished with on record and no post begun. The run's own command and flags decide whether it may post at all; its result only names what there is to post, and each thing it names is checked against the run and the config
export const postOffer = (pr: RawOpenPr, config: Config, run: Run | undefined): PostOffer | null => {
  if (run === undefined || run.status !== 'done' || run.command === 'review-dependabot-sweep' || !mayPost(run.command, run.args) || isMine(pr, config)) return null
  if (run.reportHash === null || run.postAttemptedAt !== null) return null
  const result = run.result
  if (result?.schema !== 'pit-crew/review-result@1' || (result.notPostedReason !== 'postBlocked' && result.notPostedReason !== 'reportRefused') || result.posted !== null || result.verdict === null) return null
  const target = result.target
  if (run.repo !== config.repo || run.number !== pr.number || target === null || !('pr' in target) || target.pr !== run.number || target.repo.toLowerCase() !== config.repo.toLowerCase()) return null
  // only the file the prompts write for this PR, in the folder they write it to: the name comes from the run's number, never from the result
  const report = prReportName(run.number)
  const reportPath = `${config.reportsDir.replace(/\/$/, '')}/${report}`
  if (result.report !== reportPath) return null
  const sha = result.reviewed?.sha
  const head = pr.headRefOid
  if (!isFullSha(sha) || sha.toLowerCase() !== head.toLowerCase()) return null
  const review = viewerReview(pr, config)
  if (review?.commit?.oid === head && (review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED')) return null
  const form = postFormOf(result, pr, config)
  return { runId: run.id, form, report, reportPath, headSha: head.toLowerCase(), repo: config.repo, viewer: config.viewer, command: `gh ${postArgs(config.repo, run.number, form, reportPath).join(' ')}` }
}

// a review in tandem that handed its checked report to Pit View's own post and has no outcome of that post on record (section 8, Launching runs, Tandem): done, allowed to post by its own command and flags, its result a review with a verdict, the commit it reviewed, its report, no post, and no reason it did not post, its post step started with the conductor's note, and no post begun. Pit View posts it once, when it settles, or after a restart from the refresh that follows; whatever that post comes to is recorded, so this holds no longer
export const awaitsCheckedPost = (run: Run): boolean => {
  if (run.status !== 'done' || run.command !== 'review-pr' || !isTandemRun(run.args) || !mayPost(run.command, run.args) || run.postAttemptedAt !== null) return false
  const result = run.result
  if (result?.schema !== 'pit-crew/review-result@1' || result.posted !== null || result.notPostedReason !== null || result.verdict === null || result.report === null || !isFullSha(result.reviewed?.sha)) return false
  const post = stepsOf(run).find((slot) => slot.step === 'post')
  return post?.state === 'started' && post.note === handedNote
}

// what the post button would do for the stored report of an auto-review run that ran with --no-post, that posted nothing because CI had not finished, the head moved, or the pre-post check refused the report, or whose own post GitHub refused (section 10, Posting); the server judges every click by this same function, against the cache as it is then
export type StoredOffer = {
  runId: number
  // the report's recommendation first, then Comment; Comment alone when the recommendation is a comment
  forms: PostForm[]
  // the saved report's file name and its path written with ~
  report: string
  reportPath: string
  // the full commit the review read, and the PR's full head now; they differ when the head has moved since the review
  reviewedSha: string
  headSha: string
  repo: string
  viewer: string
  // the PR's CI as the cache holds it now, shown in the confirmation and never a block
  ci: CiReading
  // the command each form runs, as the confirmation shows it
  commands: Partial<Record<PostForm, string>>
}

// what the post button on a sweep row would do for the stored report a scheduled Dependabot sweep that ran with --no-post wrote for one PR (section 10, Posting). It reaches the page with the sweeps, never on a row, so it does not depend on the PR's row; the drawer and the server at click time both judge it by sweepOfferOf in sweeps.ts, against the cache as it is then
export type SweepOffer = {
  sweepId: number
  number: number
  // the report's recommendation first, then Comment; Comment alone when the recommendation is a comment
  forms: PostForm[]
  // the saved report's file name and its path written with ~
  report: string
  reportPath: string
  // the full commit the sweep's reviewer read, and the PR's full head now; they differ when the head has moved since the sweep
  reviewedSha: string
  headSha: string
  repo: string
  viewer: string
  // the PR's CI as the cache holds it now, shown in the confirmation and never a block
  ci: CiReading
  // the command each form runs, as the confirmation shows it
  commands: Partial<Record<PostForm, string>>
}

// the form a stored report recommends, from its own verdict and, for Dependabot, its recommendation. CI is shown and never decides, so a clean review recommends the approval whatever CI says. A Dependabot review recommends the approval only when it says approve and the PR is neither a draft nor conflicting; otherwise it recommends a comment, or a request for changes when the viewer's earlier approval stands, since a comment would leave that approval vouching for a version the report says not to merge
export const recommendedFormOf = (result: Pick<ReviewResult, 'verdict' | 'command' | 'recommendation'>, pr: RawOpenPr, config: Config): PostForm => {
  if (result.verdict === 'changesRequested') return 'requestChanges'
  if (result.command !== 'review-dependabot') return 'approve'
  if (result.recommendation === 'approve' && !pr.isDraft && pr.mergeable !== 'CONFLICTING') return 'approve'
  return result.recommendation !== null && result.recommendation !== 'approve' && viewerReview(pr, config)?.state === 'APPROVED' ? 'requestChanges' : 'comment'
}

// a stored report is offered only for an auto-review run of this PR that ran with --no-post, that posted nothing because CI had not finished, the head moved, or the pre-post check refused the report, or whose own post GitHub refused (ghFailed with an error that shows the refusal, by the post guard's own rule, and no post from Pit View begun on it), and finished with its report on record, on someone else's open PR, with no post begun and no decided review of the head by the viewer. Unlike a blocked post it is offered after the head has moved: the confirmation says so, and the post goes on the PR's head as it is. The run's own origin and flags decide whether it was one; its result only names what there is to post, and each thing it names is checked against the run and the config
export const storedOffer = (pr: RawOpenPr, config: Config, run: Run | undefined): StoredOffer | null => {
  if (run === undefined || run.status !== 'done' || run.origin !== 'auto' || !['review-pr', 'review-dependabot'].includes(run.command) || isMine(pr, config)) return null
  if (run.reportHash === null || run.postAttemptedAt !== null) return null
  const result = run.result
  if (result?.schema !== 'pit-crew/review-result@1' || result.posted !== null || result.verdict === null) return null
  // noPost counts only on a run whose own flags carried --no-post; the reason alone never makes a report postable. reportRefused is offered so the owner can inspect the hit and post on a second click
  const told = result.notPostedReason === 'noPost' && run.args.includes('--no-post')
  // ghFailed counts only when its recorded error shows GitHub refused the post, and with the mark off, checked above: a post that timed out, lost its connection, met a 5xx, or recorded no error may have landed, and so may a post begun from Pit View that is not on record
  if (!told && !notPostedForCiOrHead(result.notPostedReason) && result.notPostedReason !== 'reportRefused' && !refusedGhFailed(result)) return null
  const target = result.target
  if (run.repo !== config.repo || run.number !== pr.number || target === null || !('pr' in target) || target.pr !== run.number || target.repo.toLowerCase() !== config.repo.toLowerCase()) return null
  const report = prReportName(run.number)
  const reportPath = `${config.reportsDir.replace(/\/$/, '')}/${report}`
  if (result.report !== reportPath) return null
  const reviewed = result.reviewed?.sha
  if (!isFullSha(reviewed)) return null
  const head = pr.headRefOid
  const review = viewerReview(pr, config)
  if (review?.commit?.oid === head && (review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED')) return null
  const recommended = recommendedFormOf(result, pr, config)
  const forms: PostForm[] = recommended === 'comment' ? ['comment'] : [recommended, 'comment']
  return {
    runId: run.id,
    forms,
    report,
    reportPath,
    reviewedSha: reviewed.toLowerCase(),
    headSha: head.toLowerCase(),
    repo: config.repo,
    viewer: config.viewer,
    ci: ciStateOf(pr),
    commands: Object.fromEntries(forms.map((form) => [form, `gh ${postArgs(config.repo, run.number, form, reportPath).join(' ')}`])),
  }
}

// a post that was begun and is not on record may or may not have landed, which is what ghFailed says, so the run reads that way whether its result said the post was blocked or refused (Post it), that the run was told not to post or posted nothing because CI had not finished, the head moved, or the pre-post check refused it (the stored report's button), or that a review in tandem handed its checked report to Pit View's own post (no reason yet); the row keeps what its result said. ownPr and awaitingAnswer are never rewritten: no post is offered on one's own PR and none on a run that waits for an answer, so neither can carry a mark
const withPostFate = (run: Run): Run => {
  const result = run.result
  return run.postAttemptedAt !== null && result?.schema === 'pit-crew/review-result@1' && result.posted === null && (result.notPostedReason === 'postBlocked' || result.notPostedReason === 'reportRefused' || result.notPostedReason === 'noPost' || result.notPostedReason === null || notPostedForCiOrHead(result.notPostedReason)) ? { ...run, result: { ...result, notPostedReason: 'ghFailed' } } : run
}

// the layers a review-stack run covers: the run's own target stack once a result names one, otherwise the stack GitHub marks for the PR it started from. A number GitHub does not mark is left out either way, since a PR only based on another PR's branch gets nothing from a stack run
const stackRunMembers = (run: Run, prs: readonly RawOpenPr[]): number[] => {
  const target = run.result?.schema === 'pit-crew/review-result@1' ? run.result.target : null
  if (target === null || !('stack' in target)) return [...markedStackMembers(prs, run.number)]
  return target.stack.filter((number) => {
    const pr = prs.find((entry) => entry.number === number)
    return pr !== undefined && markedStack(pr) !== null
  })
}

// the head of the layer a review-stack run reads, the top one: the top its result names, or before the first result the top of the stack GitHub marks for the PR it started from; null when that PR is not among the open ones or GitHub's marks do not say which is the top
export const stackRunHead = (run: Run, prs: readonly RawOpenPr[]): string | null => {
  const target = run.result?.schema === 'pit-crew/review-result@1' ? run.result.target : null
  const top = target !== null && 'top' in target ? target.top : markedStackTop(prs, run.number)
  return prs.find((pr) => pr.number === top)?.headRefOid ?? null
}

// each PR's newest review-stack run that covers it, while that run is queued, running, or waiting for an answer. runs holds each PR's latest run, so a stack run its own PR has moved on from covers nothing; prs holds every open PR, hidden ones included, since a hidden layer still joins the layers around it. The PR a run started from is covered by that run too, which changes nothing there: agentCell takes a cover only when it is newer than the PR's own latest run
export const stackRunCover = (runs: Iterable<Run>, prs: readonly RawOpenPr[]): Map<number, Run> => {
  const cover = new Map<number, Run>()
  for (const run of runs) {
    if (run.command !== 'review-stack' || !['queued', 'running', 'needsInput'].includes(run.status)) continue
    for (const number of stackRunMembers(run, prs)) {
      if (run.id > (cover.get(number)?.id ?? 0)) cover.set(number, run)
    }
  }
  return cover
}

// whether a finished review put its post on GitHub; a fix or an update, and a run that ended with no result, posted nothing
const posted = (result: RunResultJson | null): boolean => result?.schema === 'pit-crew/review-result@1' && result.posted !== null

// the run the PR's Agent cell is about: the newer of the PR's own latest run and the stack run that covers it
export const cellRunOf = (ownRun: Run | undefined, cover: Run | undefined): { run: Run | undefined, covered: boolean } => {
  const covered = cover !== undefined && cover.id > (ownRun?.id ?? 0)
  return { run: covered ? cover : ownRun, covered }
}

// whether a finished run left a result of its own that took the PR's report file over: a done run with a result, whether or not it posted. A run that was stopped, failed, skipped, waiting for an answer, queued, running, or ended with no result wrote nothing a later run can lean on
const hasOwnResult = (run: Run): boolean => run.status === 'done' && run.result !== null

// the stored report an earlier run still has on offer while the PR's latest run has no usable result (it stopped, failed, was skipped, or ended with no result): the newest earlier run that finished with a result of its own, judged by storedOffer exactly as if it were the latest; every other earlier run (stopped, failed, skipped, waiting for an answer, queued, running, or done with no result) is skipped. A run that finished with a result takes the report file over, so nothing behind it is offered, and a newer run that is queued, running, or waiting for an answer offers nothing at all; it gives the offer back when it ends with no result, and when it ends with a result it replaces the earlier offer with its own if it has one, while a run with a result but no stored offer of its own leaves nothing on offer
const fallbackStoredOffer = (pr: RawOpenPr, config: Config, run: Run, history: readonly Run[]): StoredOffer | null => {
  if (['queued', 'running', 'needsInput'].includes(run.status) || hasOwnResult(run)) return null
  for (const earlier of history) {
    if (earlier.id >= run.id || !hasOwnResult(earlier)) continue
    return storedOffer(pr, config, earlier)
  }
  return null
}

// the post offers a PR has now, from the run its cell is about and, for the stored report, from the newest earlier run that finished with a result when that run has none of its own. history holds the PR's runs, newest first. The drawer's offers and the server's check at post time both come from this one function, so a click is judged by the same derivation that showed the button: a run that is no longer the PR's latest, or that a stack run now covers, offers nothing unless its stored report is the one the latest run has fallen back to. runId is the run the cell is about; a stored offer carries the id of its own run
// a PR with no post begun and none on record
export const noPosts: PostRecord = { unknown: false, heads: new Set() }

// whether what Pit View knows of a PR's posts withholds an offer about these heads, the commit its report reviewed and the PR's head now (section 10, Posting, One post per PR and head): a post begun whose outcome is not known withholds the PR at every head, and a post on record withholds the head it is on record at
export const postWithheld = (posts: PostRecord, ...heads: string[]): boolean => posts.unknown || heads.some((head) => posts.heads.has(head.toLowerCase()))

// posts is what Pit View knows of the PR's posts (section 10, Posting, One post per PR and head): a post begun whose outcome is not known may have landed, so no report of the PR is offered, whatever run or sweep would have offered it, and a post on record at the head a report reviewed or at the PR's head now withholds that report's offer
export const currentOffers = (pr: RawOpenPr, config: Config, ownRun: Run | undefined, cover: Run | undefined, history: readonly Run[] = [], posts: PostRecord = noPosts): { runId: number | null, postOffer: PostOffer | null, storedOffer: StoredOffer | null } => {
  const { run, covered } = cellRunOf(ownRun, cover)
  if (posts.unknown) return { runId: run?.id ?? null, postOffer: null, storedOffer: null }
  const blocked = postOffer(pr, config, run)
  const stored = storedOffer(pr, config, run) ?? (run === undefined || covered ? null : fallbackStoredOffer(pr, config, run, history))
  return {
    runId: run?.id ?? null,
    postOffer: blocked === null || postWithheld(posts, blocked.headSha) ? null : blocked,
    storedOffer: stored === null || postWithheld(posts, stored.reviewedSha, stored.headSha) ? null : stored,
  }
}

// a post from Pit View that was begun on this run and is not on record: its outcome is unknown, so it may have landed (section 8, Launching runs, Blocked post, One post per PR and head)
export const unknownMark = (run: Pick<Run, 'postAttemptedAt' | 'result'>): boolean =>
  run.postAttemptedAt !== null && run.result?.schema === 'pit-crew/review-result@1' && run.result.posted === null

// the run whose mark of unknown outcome Clear mark may clear (section 8, Launching runs, Clearing the mark): the run the drawer's offers are about, which is the PR's latest run unless a newer stack run covers it, or the earlier run whose stored report the latest has fallen back to, chosen as fallbackStoredOffer chooses it. Any other run is superseded, and its mark is not the owner's to clear from the drawer. Undefined when that run has no such mark
export const markRunOf = (ownRun: Run | undefined, cover: Run | undefined, history: readonly Run[] = []): Run | undefined => {
  const { run, covered } = cellRunOf(ownRun, cover)
  if (run === undefined) return undefined
  if (unknownMark(run)) return run
  if (covered || ['queued', 'running', 'needsInput'].includes(run.status) || hasOwnResult(run)) return undefined
  const earlier = history.find((entry) => entry.id < run.id && hasOwnResult(entry))
  return earlier !== undefined && unknownMark(earlier) ? earlier : undefined
}

// what Clear mark's confirmation shows and its request carries back: the run, the form its post was begun as (null for a post begun before the form was recorded), when it was begun, and the repository and login in effect
export type ClearMarkOffer = { runId: number, form: PostForm | null, attemptedAt: string, repo: string, viewer: string }

export const clearMarkOffer = (config: Pick<Config, 'repo' | 'viewer'>, ownRun: Run | undefined, cover: Run | undefined, history: readonly Run[] = []): ClearMarkOffer | null => {
  const run = markRunOf(ownRun, cover, history)
  if (run === undefined || run.postAttemptedAt === null || run.repo !== config.repo) return null
  return { runId: run.id, form: run.postForm, attemptedAt: run.postAttemptedAt, repo: config.repo, viewer: config.viewer }
}

// how long after a post from Pit View was begun a refresh must wait before it reads the absence of that post on GitHub as the post not having landed: a review GitHub has not listed yet would otherwise be missed and the report posted twice (section 8, Launching runs, Clearing the mark). A post that is found needs no wait
export const unknownMarkSettleMs = 2 * 60_000

// what a refresh's read of a PR says of a run's post of unknown outcome (section 8, Launching runs, Clearing the mark): found when the read is complete and shows a post by the viewer at or after the time the post was begun in the form it was begun as (a review whose state is that form, or for a comment a plain comment or a review that commented), which is then recorded as that post; none when the read is complete, shows no post by the viewer at or after that time, and the read began once the settle time had passed since then (readStartedMs is when the read of GitHub began, never when its answer was handled, so a slow read that began earlier cannot pass for a later one); null, which changes nothing, for anything else: no such mark, no viewer, a read paginated past what was read, the settle time not yet passed, or a post by the viewer since then that cannot be matched (a dismissed review, whose form GitHub no longer says, or any post when the form was not recorded)
// alsoAt is the commit a found review is on when it is not the head recorded with the post, which goes on record beside it
export type MarkReading = { kind: 'found', posted: Posted & { head: string }, alsoAt?: string } | { kind: 'none' }

export const markReading = (run: Run, pr: RawOpenPr, viewer: string, readStartedMs: number): MarkReading | null => {
  if (!unknownMark(run) || viewer === '' || run.number !== pr.number) return null
  const attempted = Date.parse(run.postAttemptedAt ?? '')
  if (Number.isNaN(attempted)) return null
  if (pr.submittedReviews === undefined || pr.comments === undefined) return null
  const read = viewerPosts(pr, viewer)
  if (!read.reviewsComplete || !read.commentsComplete) return null
  // GitHub gives a post's time to the second, while the time the post was begun may carry milliseconds, so the comparison is made from the start of that second: a post made in the same second as the attempt is never read as made before it
  const attemptedSecond = Math.floor(attempted / 1000) * 1000
  const since = read.posts.filter((post) => Date.parse(post.at) >= attemptedSecond)
  const form = run.postForm
  const match = form === null ? undefined : since.find((post) => post.form === form)
  if (form !== null && match !== undefined) {
    // recorded as a post from Pit View records it: at the head the server read just before the write, which is what that post is on record at. A comment's commit is the one its report names, never the head it went onto, so it is not taken for one; a review's commit is where GitHub put it, so it goes on record beside that head, and stands in for it on a review begun before post_head was recorded. A comment begun before that head was recorded cannot be recorded this way, and stays as it is
    const head = run.postHead !== null && isFullSha(run.postHead)
      ? run.postHead
      : match.kind === 'review' && match.commit !== null && isFullSha(match.commit)
        ? match.commit
        : null
    if (head === null) return null
    const reviewAt = match.kind === 'review' && match.commit !== null && isFullSha(match.commit) && match.commit !== head.toLowerCase() ? match.commit : undefined
    return { kind: 'found', posted: { form, url: match.url ?? pr.url, head: head.toLowerCase() }, ...(reviewAt === undefined ? {} : { alsoAt: reviewAt }) }
  }
  // a post whose form cannot be told from the one begun (a dismissed review, whose original state GitHub no longer says, or any post when the form was not recorded) stays conservative and changes nothing; a post of another definite form is not the post begun
  if (since.some((post) => form === null || post.form === 'dismissed')) return null
  return readStartedMs - attempted >= unknownMarkSettleMs ? { kind: 'none' } : null
}

export const agentCell = (pr: RawOpenPr, config: Config, ownRun: Run | undefined, report: Pick<StoredReview, 'at'> | undefined, stack: Stack | null = null, queueing: Queueing | null = null, cover: Run | undefined = undefined, history: readonly Run[] = [], posts: PostRecord = noPosts, hermes: HermesState = hermesUnread, missing: MissingCommands = noneMissing, available: RunnerAvailability = runnersUnread, coverHead: string | null = null): AgentCell => {
  const mine = isMine(pr, config)
  const plan = defaultRun(pr, config)
  // the button's text; the run's own label is unchanged
  const action: AgentAction = { ...plan, label: queueing !== null && reviewCommands.includes(plan.command) && queueing[slotOf(pr, config)] ? queueText(plan.label) : plan.label, runner: isTandemRun(plan.args) ? resolveModels(config.models).slots.consolidator.runner : config.agent.runner }
  const lastReviewAt = mine ? report?.at ?? null : viewerReview(pr, config)?.submittedAt ?? null
  // the PR's own run decides what can start here, whatever the cell shows
  // an auto-review run still waiting in the scheduler's queue holds no slot, so a start by hand takes its place and the PR is not busy for it
  const queuedAuto = ownRun?.status === 'queued' && ownRun.origin === 'auto'
  const ownInFlight = (ownRun?.status === 'running' || ownRun?.status === 'queued') && !queuedAuto
  const idle: AgentCell = {
    state: 'idle', label: plan.label, action, models: modelLabels(config.agent), starts: startOptions(pr, config, stack, ownInFlight, queueing, ownRun === undefined || history.some((entry) => entry.id === ownRun.id) ? history : [ownRun, ...history], queuedAuto, hermes, missing, available), lastReviewAt,
    runId: null, runner: null, command: null, args: null, status: null, startedAt: null, lastStepAt: null, step: null,
    steps: emptySteps(), tandem: false, commit: null,
    finishedAt: null, text: null, result: null, question: null, note: null, jumped: false, resolvedByHand: false, firstNote: null, resume: null, costUsd: null, extraInstructions: null, recorded: null, sessionStart: null, origin: null, queuedAt: null, posted: null, postOffer: null, storedOffer: null, clearMark: null, markCleared: null, stackRun: null,
    ...updateRefusalOf(missing, available),
    ...(providerForNew(null, config.agent.runner, providerProblems(available, missing, 'fix-pr')) === 'codex' ? { sessionRunner: 'codex' as const } : {}),
  }
  const { run, covered } = cellRunOf(ownRun, cover)
  if (run === undefined) return idle
  const offers = currentOffers(pr, config, ownRun, cover, history, posts)
  const shas = standingShas(run)
  const head = pr.headRefOid.toLowerCase()
  let state: AgentCell['state'] = 'done'
  if (run.status === 'running' || run.status === 'queued') state = run.status
  // a stack review reads the top layer, whose commit is not this PR's head
  else if (run.command !== 'review-stack' && shas.length > 0 && !shas.some((sha) => head.startsWith(sha.toLowerCase()))) state = 'idle'
  // a relevancy verdict is about the base it judged too, so a retarget leaves it standing for nothing, as a push does; a run waiting for an answer, or a failed one, reached no verdict, so it keeps its question or its error at any base
  else if (run.result?.schema === 'pit-crew/relevancy-result@1' && verdictOf(run) !== null && retargeted(run.result, pr)) state = 'idle'
  const from = `Stack review from #${run.number}`
  const ended = run.status === 'running' || run.status === 'queued' ? null : doneText(withPostFate(run), mine && pr.isDraft)
  return {
    ...idle,
    state,
    stackRun: covered ? { from: run.number, runId: run.id, ownStatus: ownRun?.status ?? null, headSha: coverHead } : null,
    label: state === 'idle' ? plan.label : covered ? from : run.label,
    runId: run.id,
    runner: run.runner,
    command: run.command,
    args: run.args,
    status: run.status,
    startedAt: run.startedAt,
    lastStepAt: run.lastStepAt,
    step: run.step === null ? null : { name: run.step, state: run.stepState ?? 'started' },
    steps: stepsOf(run),
    tandem: isTandemRun(run.args),
    keyWarnings: run.keyWarnings ?? [],
    commit: recordedCommit(run),
    finishedAt: run.finishedAt,
    text: covered && ended !== null ? `${from} · ${ended}` : ended,
    result: agentResult(withPostFate(run).result, postRefused(run)),
    question: run.status === 'needsInput' ? run.result?.question ?? null : null,
    note: run.note,
    jumped: run.jumped,
    resolvedByHand: run.resolvedByHand,
    firstNote: run.firstNote,
    resume: run.resume,
    costUsd: run.costUsd,
    extraInstructions: run.extraInstructions,
    recorded: run.models,
    sessionStart: run.sessionStart,
    origin: run.origin,
    queuedAt: run.queuedAt,
    posted: ended === null ? null : posted(withPostFate(run).result),
    postOffer: offers.postOffer,
    storedOffer: offers.storedOffer,
    clearMark: clearMarkOffer(config, ownRun, cover, history),
    markCleared: run.markCleared,
  }
}

// the Update session runs on Claude or Codex, so it is refused only while neither can run it, with both reasons. A missing Claude command alone is carried too, since the session then runs on Codex
const updateRefusalOf = (missing: MissingCommands, available: RunnerAvailability): Pick<AgentCell, 'updateRefusal' | 'updateCommandMissing'> => {
  const command = commandRefusal(missing, 'update-pr', 'claude')
  const claude = available.claude ?? command
  return {
    ...(command === null ? {} : { updateCommandMissing: command }),
    ...(claude === null || available.codex === undefined ? {} : { updateRefusal: `${claude}; ${available.codex}` }),
  }
}

// a run as the API serves it: the row, with its five step slots always present and whether it was a tandem review
// a review in tandem's run in the drawer's list also carries its consolidation record, which the server reads from the report store; no other view of a run does
// postRefused is present on an auto-review whose own post GitHub refused (postRefused), decided here so the page never reads the error itself
export type RunView = Omit<Run, 'steps'> & { steps: StepSlot[], tandem: boolean, consolidation?: ConsolidationRecord | null, postRefused?: true }

export const runView = (run: Run): RunView => ({ ...withPostFate(run), steps: stepsOf(run), tandem: isTandemRun(run.args), ...(postRefused(run) ? { postRefused: true } : {}) })

// the runner's stream: read by event type, never by position, and never for progress or results

export type StreamState = {
  // background tasks the latest background_tasks_changed event lists as not finished
  outstanding: number
  // tools named in the latest result event's permission_denials
  denials: string[]
  // the PRs those denials would have posted on, when every one of them is a Bash call that is one post with nothing around it; otherwise null. Claude Code's own record of what it refused, which the worker does not write
  deniedPosts: number[] | null
  costUsd: number | null
  sessionId: string | null
  // the newest line, for a noResult note
  lastEvent: string | null
  // the provider limit or unavailable model the runner last stopped on; cleared when the provider answers again
  providerFailure: ProviderFailure | null
}

export const emptyStream = (): StreamState => ({ outstanding: 0, denials: [], deniedPosts: null, costUsd: null, sessionId: null, lastEvent: null, providerFailure: null })

const finishedTaskStates = new Set(['completed', 'complete', 'done', 'failed', 'error', 'killed', 'stopped', 'cancelled', 'canceled'])

// the tasks an event lists, wherever its shape keeps them; a bare entry counts as running
export const outstandingTasks = (event: Record<string, unknown>): number => {
  const data = isObject(event.data) ? event.data : {}
  const list = [event.tasks, event.background_tasks, event.backgroundTasks, data.tasks].find(Array.isArray) as unknown[] | undefined
  if (list === undefined) return 0
  return list.filter((task) => !(isObject(task) && finishedTaskStates.has(String(task.status ?? task.state ?? '').toLowerCase()))).length
}

// the one command this text runs, as its words with the quotes taken off; null when a separator at its top level (&&, ||, ;, |, &, or a new line) puts anything around that command, however harmless, or when it holds anything this reader cannot follow (a quote left open, a substitution, an expansion in braces, an ANSI-C quote, a here-document, or a subshell), so that a mention inside one of those is never read as a command
const loneCommand = (command: string): string[] | null => {
  const text = command.trim()
  const words: string[] = []
  let word: string | null = null
  const endWord = (): void => {
    if (word !== null) words.push(word)
    word = null
  }
  const expands = (at: number): boolean => text[at] === '`' || (text[at] === '$' && ['(', '{', '\'', '"'].includes(text[at + 1] ?? ''))
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at] as string
    if (expands(at) || char === '(' || char === ')' || (char === '<' && text[at + 1] === '<')) return null
    if (char === '\\') {
      at += 1
      if (at === text.length) return null
      // a backslash at the end of a line continues the command
      if (text[at] !== '\n') word = `${word ?? ''}${text[at]}`
    } else if (char === '\'') {
      const close = text.indexOf('\'', at + 1)
      if (close === -1) return null
      word = `${word ?? ''}${text.slice(at + 1, close)}`
      at = close
    } else if (char === '"') {
      let held = ''
      at += 1
      for (; at < text.length && text[at] !== '"'; at += 1) {
        if (expands(at)) return null
        if (text[at] === '\\') at += 1
        held += text[at] ?? ''
      }
      if (at >= text.length) return null
      word = `${word ?? ''}${held}`
    } else if (char === '#' && word === null) {
      // a note runs to the end of the line, and a line after it is another command
      const end = text.indexOf('\n', at)
      if (end !== -1) return null
      break
    } else if (char === '&' && (text[at - 1] === '>' || text[at - 1] === '<' || text[at + 1] === '>')) {
      // a redirect such as 2>&1 or &>file, not a separator
      word = `${word ?? ''}${char}`
    } else if (char === ';' || char === '|' || char === '&' || char === '\n') {
      return null
    } else if (/\s/.test(char)) {
      endWord()
    } else {
      word = `${word ?? ''}${char}`
    }
  }
  endWord()
  return words
}

// the PR one command posts on: gh pr review <n> or gh pr comment <n>, the form the prompts write, after any variables set for it; null for anything else
const postedPr = (words: readonly string[]): number | null => {
  const [gh, pr, verb, number] = words.slice(words.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word)))
  return gh === 'gh' && pr === 'pr' && (verb === 'review' || verb === 'comment') && /^[1-9]\d*$/.test(number ?? '') ? Number(number) : null
}

// the PR a denied call would have posted on, from its own command; null for another tool, a call with no command on record, or a command that is anything but one post, since the rest of a compound call was refused too and is not this reader's to wave through
const deniedPostOf = (denial: unknown): number | null => {
  if (!isObject(denial) || !isObject(denial.tool_input) || (denial.tool_name ?? denial.toolName) !== 'Bash') return null
  const command = denial.tool_input.command
  if (typeof command !== 'string') return null
  const words = loneCommand(command)
  return words === null ? null : postedPr(words)
}

const clearedResult = (parsed: Parsed<RunResultJson>, secrets: readonly string[]): Parsed<RunResultJson> => {
  if (secrets.length === 0) return parsed
  return parsed.ok ? { ok: true, value: withoutKeysDeep(parsed.value, secrets) as RunResultJson } : { ok: false, error: withoutKeysDeep(parsed.error, secrets) as string }
}

// the report path of a valid review result, or the summary path of a valid sweep result, as written, for the guarded clearing of that file only
const rawReportPath = (text: string | null): string | null => {
  if (text === null) return null
  const parsed = parseResult(text)
  return parsed.ok && (parsed.value.schema === 'pit-crew/review-result@1' || parsed.value.schema === 'pit-crew/sweep-result@1') ? reportPath(parsed.value) : null
}

const keyNotice = 'Pit View removed the contents of this file because it could not take a key out of it.\n'

const clip = (text: string, length = 300): string => text.length > length ? `${text.slice(0, length)}…` : text

// one stream line folded into the state; closeStdin is true when a result arrived while nothing
// runs in the background, which is when a Claude run's stdin may close
export const foldStream = (state: StreamState, line: string, runner?: string): { state: StreamState, closeStdin: boolean } => {
  let event: unknown
  try {
    event = JSON.parse(line)
  } catch {
    return { state, closeStdin: false }
  }
  if (!isObject(event)) return { state, closeStdin: false }
  const next: StreamState = { ...state, lastEvent: clip(line, shownEventLength + heldEventMargin) }
  const kind = event.type
  if (kind === 'background_tasks_changed' || (kind === 'system' && event.subtype === 'background_tasks_changed')) {
    next.outstanding = outstandingTasks(event)
  }
  // each runner's session id comes from its own defined event alone (sessionOf in its entry of the runners table), the first that names one, so a Codex thread.started line in a hermes stream, or a hermes result in a Codex one, names no session. An agy run's result event is not Claude's, and its denied_actions are never read, so an agy run is judged by its files alone
  const named = runner !== undefined && runner in runners ? runners[runner as RunRunner].sessionOf(event) : null
  if (named !== null && next.sessionId === null) next.sessionId = named
  const provider = runner === 'claude' || runner === 'codex' ? providerFailureOf(event, runner) : undefined
  if (provider !== undefined) next.providerFailure = provider
  if (kind !== 'result') return { state: next, closeStdin: false }
  if (typeof event.total_cost_usd === 'number') next.costUsd = event.total_cost_usd
  // Hermes reports no permission denials, so whatever its result event lists under that name is not one
  if (runner === 'hermes') return { state: next, closeStdin: next.outstanding === 0 }
  const denials = Array.isArray(event.permission_denials) ? event.permission_denials : []
  next.denials = denials.map((denial) => isObject(denial) ? String(denial.tool_name ?? denial.toolName ?? 'unknown tool') : String(denial))
  const posts = denials.map(deniedPostOf)
  next.deniedPosts = posts.length > 0 && posts.every((pr) => pr !== null) ? posts as number[] : null
  return { state: next, closeStdin: next.outstanding === 0 }
}

// settling: result.json alone decides, apart from a stop and a denied permission

export type JudgeInput = {
  stopped: boolean
  // the process was already gone when the server came back, so nobody saw it exit
  restarted: boolean
  exit: Exit | null
  // null when result.json does not exist
  parsed: Parsed<RunResultJson> | null
  // whether the report a done result names exists; null when not checked
  reportExists: boolean | null
  denials: readonly string[]
  // every denial was this run's own post, from the stream
  postDenied?: boolean
  // the run's own command and flags allow a post
  mayPost?: boolean
  // an unattended tandem review (a scheduled run): nobody is there to answer a stop-and-ask point, so a stop is the run failing
  unattended?: boolean
  // set when a restart could never tell whether the run's live pid was still its process: the run fails as serverRestarted with this after it in its note, whatever its files say and whatever was asked of it, since a run may write result.json before it exits and nothing proved it had
  unproved?: string
  // why a single review's post was not of the report and the list its findings check passed (src/findingscheck.ts); null or absent when it posted nothing or the check covers what it posted
  uncheckedPost?: string | null
  lastEvent: string | null
  // the provider limit or unavailable model the stream ended on
  providerFailure?: ProviderFailure | null
}

export type Judgement = { status: Exclude<RunStatus, 'running'>, note: string | null, result: RunResultJson | null }

const exitText = (exit: Exit | null): string => {
  if (exit === null || (exit.code === null && exit.signal === null)) return 'exit code unknown'
  return exit.signal === null ? `exit code ${exit.code}` : `killed by ${exit.signal}`
}

// a review that finished, with only its post refused: done, whatever the worker made of the refusal, since nothing waits on an answer and nothing failed. Null when any part of the review is missing, when the result says it was never going to post, or when it says a post ran and failed, since that post may have landed whatever was refused after it
const blockedPost = (value: RunResultJson, reportExists: boolean | null): ReviewResult | null => {
  if (value.schema !== 'pit-crew/review-result@1' || value.verdict === null || value.reviewed === null || value.report === null || value.posted !== null || reportExists !== true) return null
  if (value.notPostedReason === 'noPost' || value.notPostedReason === 'ownPr' || value.notPostedReason === 'ghFailed') return null
  return { ...value, status: 'done', notPostedReason: 'postBlocked', question: null }
}

// a review-pr run lists its findings as data (src/findings.ts), a single run and a review in tandem alike; one written as before is not read for its findings from the report's prose. Null when the list is data, and for every other result
// The verdict and the form of a landed post follow from the list too: a verdict other than the list's, an approval with a P0, P1, or P2 listed, and a request for changes with none, are each a problem, so a run never keeps a clean verdict beside a listed P1
const findingsListProblem = (value: RunResultJson): string | null => {
  if (value.schema !== 'pit-crew/review-result@1' || value.command !== 'review-pr') return null
  const problem = structuredFindingsProblem(value.findings)
  if (problem !== null) return `its findings are not listed as data: ${problem}`
  const verdict = listVerdict(value.findings)
  const counted = value.findings.length === 0 ? 'no findings' : value.findings.map((found) => found.priority).join(', ')
  if (value.verdict !== null && value.verdict !== verdict) return `its verdict is ${value.verdict}, but its findings list (${counted}) gives ${verdict}`
  if (value.posted?.form === 'approve' && verdict !== 'clean') return `it posted an approval, but its findings list (${counted}) requests changes`
  if (value.posted?.form === 'requestChanges' && verdict !== 'changesRequested') return `it posted a request for changes, but its findings list (${counted}) has no P0, P1, or P2`
  return null
}

// the consistency check of a result's own schema, or null for a schema that has none
const resultMismatch = (value: RunResultJson): string | null => {
  const unlisted = findingsListProblem(value)
  if (unlisted !== null) return unlisted
  if (value.schema === 'pit-crew/fix-result@1') return fixMismatch(value)
  if (value.schema === 'pit-crew/fix-ci-result@1') return fixCiMismatch(value)
  if (value.schema === 'pit-crew/update-result@1') return updateMismatch(value)
  if (value.schema === 'pit-crew/relevancy-result@1') return relevancyMismatch(value)
  return null
}

export const judge = (input: JudgeInput): Judgement => {
  const result = input.parsed?.ok === true ? input.parsed.value : null
  if (input.unproved !== undefined) return { status: 'failed', note: `serverRestarted: ${input.unproved}`, result: null }
  if (input.stopped) return { status: 'stopped', note: null, result }
  if (input.exit?.error != null) return { status: 'failed', note: `spawnFailed: ${input.exit.error}`, result }
  // a findings list that is not data fails the run before anything else reads the result, a denied post's standing included, so a malformed list is never settled as a finished review
  const unlisted = result === null ? null : findingsListProblem(result)
  if (unlisted !== null) return { status: 'failed', note: `badResult: ${unlisted}`, result }
  // a single review that posted anything but the report and the list its findings check passed fails, though the post landed, so the owner sees it
  if (input.uncheckedPost != null) return { status: 'failed', note: `badResult: ${input.uncheckedPost}`, result }
  // a denied post leaves a finished review standing, but only on a run allowed to post, and only when the post is all that was denied
  if (input.denials.length > 0 && input.postDenied === true && input.mayPost === true && input.parsed?.ok === true) {
    const blocked = blockedPost(input.parsed.value, input.reportExists)
    if (blocked !== null) return { status: 'done', note: null, result: blocked }
  }
  // a denied tool call never passes silently, whatever result.json says
  if (input.denials.length > 0) return { status: 'failed', note: `permissionDenied: ${[...new Set(input.denials)].join(', ')}`, result }
  // a run its provider stopped wrote no result, and says so rather than that it has none
  if (input.parsed === null && input.providerFailure != null) return { status: 'failed', note: `${providerFailureKinds[input.providerFailure.kind]}: ${input.providerFailure.message}`, result: null }
  if (input.parsed === null && input.restarted) return { status: 'failed', note: 'serverRestarted', result: null }
  if (input.parsed === null || !input.parsed.ok) {
    const why = input.parsed === null ? 'no result.json' : input.parsed.error
    return { status: 'failed', note: `noResult: ${why}; ${exitText(input.exit)}; last event: ${input.lastEvent ?? 'none'}`, result: null }
  }
  const value = input.parsed.value
  const mismatch = resultMismatch(value)
  if (mismatch !== null) return { status: 'failed', note: `badResult: ${mismatch}`, result: value }
  if (value.status === 'failed') return { status: 'failed', note: value.error, result: value }
  // a worker that recorded the refusal itself and stopped to ask about it is read the same way
  if (value.status === 'needsInput' && value.schema === 'pit-crew/review-result@1' && value.notPostedReason === 'postBlocked' && input.mayPost === true) {
    const blocked = blockedPost(value, input.reportExists)
    if (blocked !== null) return { status: 'done', note: null, result: blocked }
  }
  // a failed or invalid reviewer in an unattended tandem is a stop-and-ask point in the prompt, and a scheduled run has nobody to ask: the run fails, its question the reason
  if (value.status === 'needsInput' && input.unattended === true) return { status: 'failed', note: `unattendedStop: ${value.question}`, result: value }
  if (value.status === 'needsInput') return { status: 'needsInput', note: null, result: value }
  const path = reportPath(value)
  // a sweep with nothing to sweep writes no summary and is still done, and an update or a relevancy check writes no report at all
  const reportless = value.schema === 'pit-crew/update-result@1' || value.schema === 'pit-crew/relevancy-result@1' || (value.schema === 'pit-crew/sweep-result@1' && value.counts !== null && value.counts.swept === 0)
  if (path === null && !reportless) {
    return { status: 'failed', note: 'noReport: result.json names no report', result: value }
  }
  if (path !== null && input.reportExists === false) return { status: 'failed', note: `noReport: ${path} does not exist`, result: value }
  return { status: 'done', note: null, result: value }
}

// processes

export type ProcessEntry = { pid: number, ppid: number, pgid: number }

// ps -A -o pid=,ppid=,pgid=
export const parsePs = (text: string): ProcessEntry[] =>
  text.split('\n').map((line) => line.trim().split(/\s+/).map(Number)).filter((fields) => fields.length === 3 && fields.every(Number.isInteger))
    .map(([pid, ppid, pgid]) => ({ pid: pid as number, ppid: ppid as number, pgid: pgid as number }))

// the process groups of a runner's descendants, in the order found, and the runner's own last
export const descendantGroups = (entries: readonly ProcessEntry[], pid: number): number[] => {
  const own = entries.find((entry) => entry.pid === pid)?.pgid ?? pid
  const groups: number[] = []
  const queue = [pid]
  const seen = new Set(queue)
  while (queue.length > 0) {
    const parent = queue.shift() as number
    for (const child of entries.filter((entry) => entry.ppid === parent && !seen.has(entry.pid))) {
      seen.add(child.pid)
      queue.push(child.pid)
      if (child.pgid !== own && !groups.includes(child.pgid)) groups.push(child.pgid)
    }
  }
  return [...groups, own]
}

export type Procs = {
  list: () => Promise<ProcessEntry[]>
  // the start time ps prints for a pid, in UTC and the C locale, or null when ps gives none: there is no such process, or ps failed
  startTime: (pid: number) => Promise<string | null>
}

// the text ps prints for a start time follows the time zone and the locale of its environment, so every lookup pins both, and a change of the machine's settings during a run never reads as a different process
const startTimeEnv = { TZ: 'UTC', LC_ALL: 'C' }

export const procsFrom = (ps: Runner): Procs => ({
  list: async () => {
    const result = await ps(['-A', '-o', 'pid=,ppid=,pgid='])
    if (result.code !== 0) throw new Error(`ps failed: ${result.stderr.trim()}`)
    return parsePs(result.stdout)
  },
  startTime: async (pid) => {
    const result = await ps(['-o', 'lstart=', '-p', String(pid)], { env: startTimeEnv })
    const text = result.stdout.trim()
    return result.code === 0 && text !== '' ? text : null
  },
})

export type Kill = (pid: number, signal: NodeJS.Signals | 0) => void

export type Exit = { code: number | null, signal: string | null, error: string | null }

export type SpawnRequest = {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  // the runner's stdout and stderr go straight to these files, so they outlive the server
  stdoutPath: string
  stderrPath: string
  stdin: 'pipe' | 'ignore'
}

export type SpawnedProcess = {
  pid: number | null
  stdin: { write: (text: string) => void, end: () => void } | null
  exited: Promise<Exit>
  // whether the system has reaped the child, read from the child itself at the moment of asking; an end found this way is handed to exited, so a child whose end no listener heard is never taken for the holder of a pid it no longer holds
  ended?: () => boolean
}

export type Spawn = (request: SpawnRequest) => SpawnedProcess

// the part of a child process the system spawn uses
export type ChildHandle = {
  pid?: number | undefined
  // set by Node when the child ends, before it emits exit, so an end no listener hears can still be read
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  stdin: { write: (text: string) => unknown, end: () => unknown, on: (event: 'error', listener: (error: Error) => void) => unknown } | null
  once: ((event: 'error', listener: (error: Error) => void) => unknown) & ((event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void) => unknown)
  // how Node delivers the child's events, taken over for an error no listener could be added for
  emit: (event: string, ...args: unknown[]) => boolean
  unref: () => unknown
}

// what the system spawn calls on the operating system: opening and closing a run's output files, and starting the process
export type SpawnPrimitives = {
  open: (path: string) => number
  close: (fd: number) => void
  spawn: (command: string, args: string[], options: { cwd: string, env: Record<string, string>, detached: true, stdio: ['pipe' | 'ignore', number, number] }) => ChildHandle
  // a signal to the process group a detached child leads, whose id is the child's pid
  killGroup: (pid: number, signal: NodeJS.Signals) => void
}

// detached in its own process group, its output in files: restarting the server does not end it. Once the process has started, nothing here throws, so it is always handed back to be watched: a descriptor that refuses to close is only leaked, a refused unref is ignored, an event no listener can hear is taken from the child's emit, a process whose exit cannot be heard even so is killed, and one whose stdin cannot be guarded is killed, its run failing with the reason
export const spawnWith = (primitives: SpawnPrimitives): Spawn => (request) => {
  const closeAll = (fds: number[]): void => {
    for (const fd of fds) {
      try {
        primitives.close(fd)
      } catch {
        // the process, if one started, matters more than the descriptor
      }
    }
  }
  const out = primitives.open(request.stdoutPath)
  let err: number
  try {
    err = primitives.open(request.stderrPath)
  } catch (error) {
    closeAll([out])
    throw error
  }
  let child: ChildHandle
  try {
    child = primitives.spawn(request.command, request.args, {
      cwd: request.cwd,
      env: request.env,
      detached: true,
      stdio: [request.stdin, out, err],
    })
  } finally {
    closeAll([out, err])
  }
  const pid = child.pid ?? null
  // why this process was killed here, which its ending reports in place of a plain exit; the first reason stands
  let killedFor: string | null = null
  // SIGKILL to the whole group, which cannot be caught: what came of it, for the run's note, and whether the process is surely ending
  const killGroup = (): { outcome: string, ending: boolean } => {
    if (pid === null) return { outcome: 'never started', ending: true }
    try {
      primitives.killGroup(pid, 'SIGKILL')
      return { outcome: 'killed', ending: true }
    } catch (error) {
      // a group with no process left answers ESRCH
      return (error as NodeJS.ErrnoException).code === 'ESRCH' ? { outcome: 'already gone', ending: true } : { outcome: `cannot kill it: ${messageOf(error)}`, ending: false }
    }
  }
  // the first reason stands, and a process already killed here, or whose kill was refused, is never signaled again
  const kill = (reason: string): void => {
    if (killedFor !== null) return
    killedFor = pid === null ? reason : `${reason}; ${killGroup().outcome}`
  }
  let resolveExit: (exit: Exit) => void = () => {}
  const exited = new Promise<Exit>((resolve) => {
    resolveExit = resolve
  })
  const onError = (error: unknown): void => {
    resolveExit({ code: null, signal: null, error: killedFor ?? messageOf(error) })
  }
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    resolveExit({ code, signal, error: killedFor })
  }
  // the events no listener could be added for, taken from the child's own emit instead: Node emits exit in the same step that reaps the child, before its pid can be reused, and throws an error event no listener hears
  const taken = new Map<string, (...args: unknown[]) => void>()
  const takeOver = (): void => {
    const emit = child.emit
    child.emit = (name, ...args) => {
      const take = taken.get(name)
      if (take === undefined) return emit.call(child, name, ...args)
      taken.delete(name)
      take(...args)
      if (name === 'error') return true
      try {
        return emit.call(child, name, ...args)
      } catch {
        // the end is taken already, and Node's own step must not throw
        return true
      }
    }
  }
  // null once the event will be heard, or why it cannot be
  const listen = (event: 'error' | 'exit', add: () => unknown, take: (...args: unknown[]) => void): string | null => {
    try {
      add()
      return null
    } catch (error) {
      try {
        if (taken.size === 0) takeOver()
        taken.set(event, take)
        return null
      } catch {
        return messageOf(error)
      }
    }
  }
  // a child with a pid emits error only when the child's own kill or send fails, which nothing here calls; without a pid nothing is running, and its spawn error ends it. A child that refuses both cannot be kept from throwing that error: one that never started ends here
  const errorUnheard = listen('error', () => child.once('error', onError), (error) => onError(error))
  if (errorUnheard !== null && pid === null) resolveExit({ code: null, signal: null, error: `cannot watch its spawn: ${errorUnheard}` })
  const exitUnheard = listen('exit', () => child.once('exit', onExit), (code, signal) => onExit(code as number | null, signal as NodeJS.Signals | null))
  if (exitUnheard !== null) {
    // an end nothing would report is ended here, while its pid cannot yet be another's: SIGKILL cannot be caught, so a kill sent, or a group already gone, ends the run
    const { outcome, ending } = killGroup()
    killedFor ??= `cannot watch its exit: ${exitUnheard}; ${outcome}`
    // a refused kill leaves the process counted and within Stop's reach, and its end is read from the child whenever the launcher asks, before any signal and at each of its polls
    if (ending) resolveExit({ code: null, signal: null, error: killedFor })
  }
  try {
    child.unref()
  } catch {
    // the process is watched all the same; the server only waits for it before exiting on its own
  }
  let stdin = child.stdin
  if (stdin !== null) {
    try {
      // the runner may exit before its stdin closes
      stdin.on('error', () => {})
    } catch (error) {
      // an error on an unguarded stdin would crash the server, so the request is never written and the process is killed, its exit still watched
      stdin = null
      kill(`cannot guard its stdin: ${messageOf(error)}`)
    }
  }
  const guarded = stdin
  return {
    pid,
    stdin: guarded === null ? null : { write: (text) => { guarded.write(text) }, end: () => { guarded.end() } },
    exited,
    // Node records the code and signal on the child in the same step that reaps it, so a pid the child no longer holds always reads as ended; a child that never started has its spawn error to end it
    ended: () => {
      if (pid === null || (child.exitCode === null && child.signalCode === null)) return false
      onExit(child.exitCode, child.signalCode)
      return true
    },
  }
}

export const systemSpawn: Spawn = spawnWith({
  open: (path) => openSync(path, 'a'),
  close: closeSync,
  spawn: (command, args, options) => spawnChild(command, args, options),
  killGroup: (pid, signal) => process.kill(-pid, signal),
})

export type OwnRead = { kind: 'absent' } | { kind: 'unsafe' } | { kind: 'file', text: string }

export type LauncherFs = {
  mkdir: (path: string) => Promise<void>
  writeFile: (path: string, text: string) => Promise<void>
  // the file's whole text replaced through a temp file in its folder and a rename, keeping its mode, so a reader sees the old text or the new and a failure leaves no partial file
  replaceFile: (path: string, text: string) => Promise<void>
  // null when the file does not exist
  readFile: (path: string) => Promise<string | null>
  // a file in a run's own folder, which the child controls: read only when it is a regular file with one link, opened without following a link, so a symbolic link or a hard link that may lead outside is never read
  readOwn: (path: string) => Promise<OwnRead>
  // a file Pit View writes into a run's folder once the child can act: the text goes to a new file made exclusively under an unpredictable name and is renamed over the target, so a link or hard link the child put at the name is replaced and what it led to is never written
  writeOwn: (path: string, text: string) => Promise<void>
  // a new file made exclusively and never through an existing path or link; fails when the name exists
  createFile: (path: string, text: string) => Promise<void>
  // the bytes from offset to the end; empty when the file does not exist yet
  readFrom: (path: string, offset: number) => Promise<Buffer>
  exists: (path: string) => Promise<boolean>
  realpath: (path: string) => Promise<string>
  // the names in a folder; empty when it does not exist
  list: (path: string) => Promise<string[]>
  rm: (path: string) => Promise<void>
  // calls onChange whenever something in the folder changes; may throw where watching is not supported
  watch: (dir: string, onChange: () => void) => { close: () => void }
}

const missing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')

export const systemFs: LauncherFs = {
  mkdir: async (path) => {
    await mkdir(path, { recursive: true })
  },
  writeFile: (path, text) => writeFile(path, text, 'utf8'),
  replaceFile: async (path, text) => {
    // an unpredictable name, created exclusively and never through a link, in the file's own folder, so a child that planted a link cannot have the rewrite follow it
    const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`
    try {
      const mode = (await stat(path)).mode & 0o777
      const handle = await open(temp, 'wx', mode)
      try {
        await handle.writeFile(text, 'utf8')
        await handle.chmod(mode)
      } finally {
        await handle.close()
      }
      await rename(temp, path)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  },
  writeOwn: async (path, text) => {
    const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`
    try {
      const handle = await open(temp, 'wx', 0o666)
      try {
        await handle.writeFile(text, 'utf8')
      } finally {
        await handle.close()
      }
      await rename(temp, path)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  },
  readFile: async (path) => {
    try {
      return await readFile(path, 'utf8')
    } catch (error) {
      if (missing(error)) return null
      throw error
    }
  },
  readOwn: async (path) => {
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (error) {
      if (missing(error)) return { kind: 'absent' }
      if (['ELOOP', 'EMLINK'].includes((error as NodeJS.ErrnoException).code ?? '')) return { kind: 'unsafe' }
      throw error
    }
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.nlink > 1) return { kind: 'unsafe' }
      return { kind: 'file', text: await handle.readFile('utf8') }
    } finally {
      await handle.close()
    }
  },
  createFile: (path, text) => writeFile(path, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 }),
  readFrom: async (path, offset) => {
    let handle: Awaited<ReturnType<typeof open>>
    try {
      // a link, or a file with more than one link, in a run's folder is the child's doing and is read as absent
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (error) {
      if (missing(error) || ['ELOOP', 'EMLINK'].includes((error as NodeJS.ErrnoException).code ?? '')) return Buffer.alloc(0)
      throw error
    }
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.nlink > 1) return Buffer.alloc(0)
      const { size } = info
      if (size <= offset) return Buffer.alloc(0)
      const buffer = Buffer.alloc(size - offset)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
      return buffer.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  },
  exists: async (path) => {
    try {
      await stat(path)
      return true
    } catch (error) {
      if (missing(error)) return false
      throw error
    }
  },
  realpath: (path) => realpath(path),
  list: async (path) => {
    try {
      return await readdir(path)
    } catch (error) {
      if (missing(error)) return []
      throw error
    }
  },
  rm: (path) => rm(path, { recursive: true, force: true }),
  watch: (dir, onChange) => {
    const watcher = watchDir(dir, () => onChange())
    watcher.on('error', () => {})
    return { close: () => watcher.close() }
  },
}

// the cap on concurrent reviews (section 8 of DESIGN.md, Launching runs, Review cap)

// the review commands: their runs, and every sweep, count against the cap and wait in its queue; a fix or update session does neither. A sweep is not in this list, since its runs have a table and an engine of their own (its store's counted and slot say it counts)
export const reviewCommands: readonly string[] = ['review-pr', 'review-dependabot', 'review-stack']

// a review of the viewer's own PR is a self-review; a tandem review is one run, so it takes one slot like any review; a sweep takes one too, of the review kind, since it is never a self-review
export type ReviewSlot = 'review' | 'selfReview'

// whether a new review of each kind would wait in the queue now: the one answer the launcher's start acts on, and the Agent cell's and the drawer's buttons say. A sweep reads the review flag. running is the count of reviews in flight, which the server adds to the answer it derives the page's rows from, so the jump's confirmation can say how many will be running
export type Queueing = Record<ReviewSlot, boolean> & { running?: number }

// whether one more review may start beside those in flight: the reviews in flight, not counting one self-review while the setting lets one go over the cap, never number more than the cap
export const reviewFits = (inFlight: readonly ReviewSlot[], next: ReviewSlot, cap: number, selfReviewOverCap: boolean): boolean => {
  const after = [...inFlight, next]
  const over = selfReviewOverCap && after.includes('selfReview') ? 1 : 0
  return after.length - over <= cap
}

// a log line that cannot be written is dropped: logging sits on the paths that keep a process watched and a slot released, so it must never throw there
const safeLog = (log: ((line: string) => void) | undefined) => (line: string): void => {
  try {
    log?.(line)
  } catch {
    // nowhere left to tell it
  }
}

// the delays before each retry of a queue announcement the listener failed, so a flush is tried at most one more time than there are delays
const QUEUE_RETRY_MS = [50, 200, 800]

// how a review was admitted: the slot it was given, the attempt holding that slot until its process is watched, the viewer its start was confirmed for, and whether it is the owner's jump, which goes past the cap and so is never sent back by it
type Admitted = { slot: ReviewSlot, attempt: number, viewer: string, jump?: true }

// an engine on the line: the slots its watched runs hold. Run and sweep ids are counted apart, so an entry in the line is told by its engine and its id together
export type LineMember = { held: () => ReviewSlot[] }

// a review or a sweep waiting for a slot, with what only the engine that owns its row can do. It stays in the line until it is launched, so a save and a Stop still find it
export type LineEntry = {
  member: LineMember
  id: number
  // how the logs name it
  name: string
  request: StartRequest
  // the viewer its start was confirmed for
  viewer: string
  // the attempt that holds a slot for it, whether its checks are running now, and the clone folder those checks confirmed, kept only while nothing ahead of it holds it back
  attempt: number | null
  checking: boolean
  checked: string | null
  rowGone: () => boolean
  // whether it is a self-review is read from the cache each time, as it is about to start
  slot: (config: Config) => ReviewSlot | null
  // the identity and clone checks, which answer with the clone folder
  check: (config: Config) => Promise<string>
  // records it as failed in the queue; a record that fails twice leaves its row as it was, and this still returns
  fail: (note: string) => void
  // marks its row running as it leaves the line; a write that fails throws with nothing changed. The answer launches it
  markRunning: (cwd: string) => (config: Config, admitted: Admitted) => Promise<unknown>
}

export type LineTurn = {
  // the wait for every start ahead of it to have its fit decided or be refused
  ahead: Promise<unknown>
  // whether any start ahead of it is still undecided now
  behind: () => boolean
  // the end of its own turn, which the next waits for
  decided: () => void
}

// the one slot count and the one queue under the cap, shared by the review engine and the sweep engine: what counts, who is next, and the announcement that the answer may have changed all live here, so neither engine holds an account of its own
export type ReviewLine = {
  // an engine takes its place on the line, and leaves as it closes; once the last has left nothing is announced
  join: (held: () => ReviewSlot[]) => LineMember
  leave: (member: LineMember) => void
  // the queue answer may have changed
  mark: () => void
  // resolves once the pending announcement of the queue answer, if any, has been made
  flushed: () => Promise<void>
  // whether a new review of this kind waits now, the rule a start acts on
  waits: (slot: ReviewSlot, config: Config) => boolean
  queueing: () => Queueing
  // the slots held now, each counted once
  inFlight: () => ReviewSlot[]
  // holds a slot for one attempt to start; a caller tests the fit with nothing awaited between that and this
  reserve: (slot: ReviewSlot) => number
  release: (attempt: number) => void
  // whether a launch about to spawn still fits under this config: everything in flight counts, but neither its own slot nor one held for an entry in the line, all of which stand behind it
  fitsAtSpawn: (attempt: number, slot: ReviewSlot, config: Config) => boolean
  // the count of launches in progress
  opened: (by: number) => void
  takeTurn: () => LineTurn
  add: (entry: LineEntry) => void
  // the entry an engine has in the line under this id
  entry: (member: LineMember, id: number) => LineEntry | undefined
  // puts an entry whose launch no longer fits back at the head of the line, where it stood; the end of that launch releases the slot its attempt held
  putBack: (entry: LineEntry) => void
  // takes an entry out of the line and releases the slot an attempt to start it held
  dequeue: (entry: LineEntry) => void
  // reads the line earliest first, as far as the first entry that does not fit
  admit: () => void
}

// why a review or a sweep confirmed for one repository and viewer may not start under this config, or null when both still hold: it would act where, or as whom, the confirmation did not say
const unbound = (repo: string, viewer: string, config: Config): string | null => {
  if (repo !== config.repo) return `the repository is now ${config.repo}, not ${repo}`
  return viewer.toLowerCase() !== config.viewer.toLowerCase() ? `the viewer is now ${config.viewer}, not ${viewer}` : null
}

export type ReviewLineOptions = {
  // the config in effect, viewer resolved
  config: () => Config
  timers: Timers
  // the answer to whether a new review would wait may have changed, for any run or sweep in any repository: sent once per flush, after the change that moved it, whether or not the answer differs from an earlier one
  onQueueing?: () => void
  log?: (line: string) => void
}

export const createReviewLine = (options: ReviewLineOptions): ReviewLine => {
  const { timers } = options
  const log = safeLog(options.log)
  const members = new Set<LineMember>()
  // nothing is announced or admitted once the last engine has left
  let closed = false

  // the queue answer may have changed: the running count, the queue, or the launches in progress moved, or a run changed. Every place the cap's accounting moves marks here, so no path can take or release a slot without it: the watched runs (each engine's own Moving map), the slots held for launches in progress, and (through lineAdd, lineRemove, and opened below) the queue and the count of launches in progress. It only marks; one flush on a later turn of the event loop tells the listener, however many marks came before it, and the listener reads the answer itself, so nothing here remembers what any page received
  let flushHandle: ReturnType<typeof setImmediate> | null = null
  let flushWaiters: (() => void)[] = []
  // a flush whose listener threw is marked again after one of these delays, so a transient failure does not leave open pages on the old label; a new mark in the meantime takes the retry's place, and the run of failures ends at the first success or the last delay
  let retryHandle: unknown = null
  let failures = 0
  const flush = (): void => {
    flushHandle = null
    if (!closed && options.onQueueing !== undefined) {
      try {
        options.onQueueing()
        failures = 0
      } catch (error) {
        failures += 1
        log(`queue: cannot announce the queue answer (attempt ${failures} of ${QUEUE_RETRY_MS.length + 1}): ${messageOf(error)}`)
        const delay = QUEUE_RETRY_MS[failures - 1]
        if (delay === undefined) {
          log('queue: giving up on announcing the queue answer; labels may stay stale until the next event')
          failures = 0
        } else {
          retryHandle = timers.set(() => {
            retryHandle = null
            mark()
          }, delay)
        }
      }
    }
    const waiting = flushWaiters
    flushWaiters = []
    for (const resume of waiting) resume()
  }
  const mark = (): void => {
    if (closed || options.onQueueing === undefined || flushHandle !== null) return
    if (retryHandle !== null) {
      timers.clear(retryHandle)
      retryHandle = null
    }
    flushHandle = setImmediate(flush)
  }
  // resolves once the flush that is pending, if any, has run
  const flushed = (): Promise<void> => flushHandle === null ? Promise.resolve() : new Promise((resumeFlush) => flushWaiters.push(resumeFlush))

  // reviews and sweeps waiting for a slot under the cap, in the order they were queued
  const queue: LineEntry[] = []
  // slots given to reviews and sweeps whose process is not watched yet, each held by an attempt of its own, so two quick starts never both take the last slot and an attempt that ends releases only its own
  const admitting = new Moving<ReviewSlot>(mark)
  let attempts = 0
  // reviews and sweeps being launched, new or from the queue, whose launch has not returned yet; none that arrived behind them starts until it has, so they spawn in the order they arrived
  let opening = 0
  // the turn of the start that arrived last, ended once it and every start ahead of it have had their fit decided or been refused
  let arrivals: Promise<unknown> = Promise.resolve()
  // the turns not yet decided, earliest first
  const undecided = new Set<LineTurn>()

  // the queue and the count of launches in progress change only through these, so each marks
  const lineAdd = (item: LineEntry): void => {
    queue.push(item)
    mark()
  }
  const lineRemove = (item: LineEntry): void => {
    const at = queue.indexOf(item)
    if (at < 0) return
    queue.splice(at, 1)
    mark()
  }
  const opened = (by: number): void => {
    opening += by
    mark()
  }

  const watchedSlots = (): ReviewSlot[] => [...members].flatMap((member) => member.held())

  // the slots the reviews and sweeps in flight hold: those watched by either engine and those given a slot that no watched process holds yet, each counted once, since a launch releases its attempt's slot as it is watched
  const inFlight = (): ReviewSlot[] => [...admitting.values(), ...watchedSlots()]

  const fits = (slot: ReviewSlot, config: Config): boolean => reviewFits(inFlight(), slot, config.maxConcurrentReviews, config.selfReviewOverCap)

  // whether a new review of this kind waits: with an entry ahead of it in the queue or still being launched, or without room under the cap. The page's buttons say it, and a start acts on it once every start ahead of it is decided; one that had to wait for that queues whatever this says, so its checks are made again
  const waits = (slot: ReviewSlot, config: Config): boolean => queue.length > 0 || opening > 0 || !fits(slot, config)

  const queueing = (): Queueing => {
    const config = options.config()
    return { review: waits('review', config), selfReview: waits('selfReview', config) }
  }

  // whether a slot fits beside everything in flight except what these attempts hold
  const fitsBeside = (ignored: ReadonlySet<number>, slot: ReviewSlot, config: Config): boolean => {
    const counted = [...admitting].flatMap(([attempt, held]) => ignored.has(attempt) ? [] : [held])
    return reviewFits([...counted, ...watchedSlots()], slot, config.maxConcurrentReviews, config.selfReviewOverCap)
  }

  const attemptsOf = (entries: readonly LineEntry[]): number[] => entries.flatMap((entry) => entry.attempt === null ? [] : [entry.attempt])

  // a queued entry's fit counts everything in flight and the slots held for entries ahead of it in line, never its own or one behind it, so when a lowered cap leaves too many slots held it is always a later entry that gives its slot back
  const fitsInLine = (item: LineEntry, slot: ReviewSlot, config: Config): boolean =>
    fitsBeside(new Set(attemptsOf(queue.slice(queue.indexOf(item)))), slot, config)

  // the same rule for a launch that has left the line: every entry still in it arrived later, or was let go only after it
  const fitsAtSpawn = (attempt: number, slot: ReviewSlot, config: Config): boolean =>
    fitsBeside(new Set([attempt, ...attemptsOf(queue)]), slot, config)

  const reserve = (slot: ReviewSlot): number => {
    attempts += 1
    admitting.set(attempts, slot)
    return attempts
  }

  // ends the attempt to start a queued entry, with the slot it held and the checks it passed, so it makes them again when it is next given a slot
  const giveBack = (item: LineEntry): void => {
    if (item.attempt !== null) admitting.delete(item.attempt)
    item.attempt = null
    item.checking = false
    item.checked = null
  }

  const dequeue = (item: LineEntry): void => {
    lineRemove(item)
    giveBack(item)
  }

  // an entry that does not fit holds the line, however long that lasts, so none behind it keeps a slot or waits on checks passed long ago
  const holdLine = (item: LineEntry): void => {
    for (const behind of queue.slice(queue.indexOf(item) + 1)) giveBack(behind)
  }

  // a queued entry that will never start, never to be tried again: its row is recorded as failed before it leaves the queue and its slot is released, so the row, the queue, the slot, and its waiters change together. A record that fails twice, the database unwritable, leaves the row queued for the next server start to fail as serverRestarted, while the entry still leaves the queue here and whoever awaits it is given it as failed
  const failInQueue = (item: LineEntry, note: string): void => {
    item.fail(note)
    dequeue(item)
  }

  // reads the queue earliest first: gives a slot to each entry that fits now, which then makes its checks in the background, still in the queue, and launches one whose checks have just passed when no entry ahead of it is still making its checks or being launched. Checks that pass while something ahead holds an entry back are stale by the time it is let go, so they are dropped and it makes them again then: an entry spawns only on checks that passed with nothing ahead of it. The first that does not fit ends the reading and holds the line, the over-cap allowance included, so reviews and sweeps start in the order they arrived
  const admit = (): void => {
    if (closed) return
    const config = options.config()
    for (const item of [...queue]) {
      const why = unbound(item.request.repo, item.viewer, config)
      if (why !== null) failInQueue(item, `spawnFailed: not started: ${why}`)
    }
    let heldBack = opening > 0
    for (const item of [...queue]) {
      // one taken out of the queue since this pass began is skipped
      if (!queue.includes(item)) continue
      if (item.attempt !== null) {
        if (heldBack) {
          item.checked = null
        } else if (item.checked !== null) {
          proceed(item, item.attempt, item.checked)
          // one that gave its slot back no longer fits, and still holds its place ahead of every one behind it
          if (queue.includes(item)) {
            holdLine(item)
            return
          }
          heldBack = opening > 0
          continue
        } else if (!item.checking) {
          startChecks(item, item.attempt)
        }
        // one that holds a slot and has not started holds back every one behind it
        heldBack = true
        continue
      }
      let slot: ReviewSlot | null
      try {
        slot = item.slot(config)
      } catch (error) {
        // an unexpected failure, such as a cache read that throws, fails the queued entry with the error rather than leaving it in line to fail again
        failInQueue(item, `spawnFailed: ${messageOf(error)}`)
        continue
      }
      if (slot === null || !fitsInLine(item, slot, config)) {
        holdLine(item)
        return
      }
      const attempt = reserve(slot)
      item.attempt = attempt
      heldBack = true
      startChecks(item, attempt)
    }
  }

  const startChecks = (item: LineEntry, attempt: number): void => {
    void begin(item, attempt).catch((error: unknown) => log(`${item.name}: cannot start from the queue: ${messageOf(error)}`))
  }

  // a queued entry's checks, the ones every start makes, while it stays in the queue and keeps its slot; the queue's reading right after they pass launches it or, with something ahead of it still holding it back, drops them
  const begin = async (item: LineEntry, attempt: number): Promise<void> => {
    // false once a Stop or a failure ended this attempt
    const ours = (): boolean => !closed && item.attempt === attempt && queue.includes(item)
    item.checking = true
    try {
      const cloneDir = await item.check(options.config())
      if (ours()) {
        item.checking = false
        item.checked = cloneDir
      }
    } catch (error) {
      if (ours()) failInQueue(item, `spawnFailed: ${messageOf(error)}`)
    }
    // the queue is read again however the checks went: this one may be next to start, and one that failed hands its slot on
    admit()
  }

  // a queued entry whose checks passed and that nothing ahead of it holds back: the fit test again under the config and the cache as they are now, with nothing awaited between the reading and the slot held or given back, then the same launch, on the row it already has
  const proceed = (item: LineEntry, attempt: number, cloneDir: string): void => {
    let config: Config
    let slot: ReviewSlot | null
    try {
      if (item.rowGone()) throw new Error('its row is gone')
      config = options.config()
      const why = unbound(item.request.repo, item.viewer, config)
      if (why !== null) {
        failInQueue(item, `spawnFailed: not started: ${why}`)
        return
      }
      slot = item.slot(config)
    } catch (error) {
      // an unexpected failure, such as a cache read that throws, fails the entry, so it is never left in line holding an attempt nothing will finish, nor retried to fail again
      failInQueue(item, `spawnFailed: ${messageOf(error)}`)
      return
    }
    if (slot === null || !fitsInLine(item, slot, config)) {
      // it no longer fits: it gives its slot back and waits again, in its place in line
      giveBack(item)
      return
    }
    admitting.set(attempt, slot)
    let launchIt: (config: Config, admitted: Admitted) => Promise<unknown>
    try {
      // its row says running before it leaves the queue, so a write that fails leaves the two as they were, for it to fail in the queue
      launchIt = item.markRunning(item.request.cwd ?? cloneDir)
    } catch (error) {
      failInQueue(item, `spawnFailed: ${messageOf(error)}`)
      return
    }
    lineRemove(item)
    opened(1)
    void launchQueued(item, launchIt, config, { slot, attempt, viewer: item.viewer })
  }

  // a queued entry's launch, after which the queue is read again
  const launchQueued = async (item: LineEntry, launchIt: (config: Config, admitted: Admitted) => Promise<unknown>, config: Config, admitted: Admitted): Promise<void> => {
    try {
      await launchIt(config, admitted)
    } catch (error) {
      log(`${item.name}: cannot start from the queue: ${messageOf(error)}`)
    } finally {
      opened(-1)
      admitting.delete(admitted.attempt)
      // the queue is read again however the start went: the next in line may start now, one that ended at once hands its slot on, and a run that settled before its start returned was still counted here when it settled
      admit()
    }
  }

  // a start's place in line, taken as it arrives
  const takeTurn = (): LineTurn => {
    const ahead = arrivals
    let resolveOwn = (): void => {}
    const own = new Promise<void>((resolveTurn) => {
      resolveOwn = resolveTurn
    })
    // a start refused ahead of an earlier one that still makes its checks moves nothing behind it forward
    arrivals = Promise.all([ahead, own])
    const turn: LineTurn = {
      ahead,
      behind: () => undecided.values().next().value !== turn,
      decided: () => {
        undecided.delete(turn)
        resolveOwn()
      },
    }
    undecided.add(turn)
    return turn
  }

  const join = (held: () => ReviewSlot[]): LineMember => {
    const member: LineMember = { held }
    members.add(member)
    return member
  }

  const leave = (member: LineMember): void => {
    members.delete(member)
    if (members.size === 0) closed = true
    // its rows stay queued for the next server start to find
    for (const item of queue.filter((entry) => entry.member === member)) dequeue(item)
    if (!closed) return
    if (flushHandle !== null) clearImmediate(flushHandle)
    flushHandle = null
    if (retryHandle !== null) timers.clear(retryHandle)
    retryHandle = null
    flush()
  }

  return {
    join,
    leave,
    mark,
    flushed,
    waits,
    queueing,
    inFlight,
    reserve,
    release: (attempt) => {
      admitting.delete(attempt)
    },
    fitsAtSpawn,
    opened,
    takeTurn,
    add: lineAdd,
    entry: (member, id) => queue.find((item) => item.member === member && item.id === id),
    putBack: (item) => {
      queue.unshift(item)
      mark()
    },
    dequeue,
    admit,
  }
}

// the posts in flight (section 8, Launching runs, A post in flight): one structure, shared by the post path and the launcher. A PR is held from before its post's first asynchronous step until the write has settled and been recorded or has failed; the launcher admits no run of a held PR, and no stack run covering one
export type PostGuard = {
  // holds the PR and answers the release, or null when a post for it already holds it. A release clears only the hold it came from, and clears it once
  hold: (repo: string, number: number) => (() => void) | null
  holds: (repo: string, number: number) => boolean
}

// onRelease runs after a hold has been cleared, so whatever a hold kept waiting can be asked to go on
export const createPostGuard = (onRelease: () => void = () => {}): PostGuard => {
  const held = new Map<string, symbol>()
  const keyOf = (repo: string, number: number): string => `${repo}#${number}`
  return {
    hold: (repo, number) => {
      const key = keyOf(repo, number)
      if (held.has(key)) return null
      const mine = Symbol(key)
      held.set(key, mine)
      return () => {
        if (held.get(key) !== mine) return
        held.delete(key)
        onRelease()
      }
    },
    holds: (repo, number) => held.has(keyOf(repo, number)),
  }
}

// the launcher

export type LaunchErrorCode =
  | 'noClone' | 'notAClone' | 'identityMismatch' | 'identityUnknown' | 'busy' | 'unknownRun' | 'notRunning' | 'tandemRunner' | 'fixRunner' | 'updateRunner' | 'hermesModel' | 'agyModel' | 'modelRunner' | 'notRereadable' | 'rereadRefused' | 'tandemPair' | 'notJumpable' | 'commandMissing' | 'tandemPin' | 'notRetryable' | 'runnerUnavailable'

export class LaunchError extends Error {
  override name = 'LaunchError'
  code: LaunchErrorCode
  constructor (code: LaunchErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

export type StartRequest = {
  repo: string
  number: number
  command: string
  // without --emit-json, which the launcher adds
  args: string[]
  label: string
  // the configured default when left out
  runner?: RunRunner
  // a registry id, and only with runner hermes: the entry whose provider and model the run starts with
  model?: string
  // cloneDir when left out; phase 4 passes its worktree
  cwd?: string
  // set by withExtraInstructions alone, with the flag it adds to args: the launch of a manual start writes these instructions to the run directory and records them. A scheduled review's launch reads the standing instructions itself instead, and what is here is only what its row shows until then
  extraInstructions?: ExtraInstructions
  // the owner's Start immediately (jump queue), on a review started by hand: when the start would wait, it starts at once instead, ahead of the queue and past the cap. A start that would not wait ignores it, and a sweep, a Fix session, or an Update session that carries it is refused
  jump?: boolean
  // set by the server's manual start of a slot (chooseStartModel) alone: where the model came from, why the slot was not used when it named nothing usable, and, for Claude or Codex, the model the command line passes in place of the agent settings' (null is Codex's own default). A hermes start names its model by registry id in model instead, as every hermes start does. A review in tandem also carries the secondary its primary will start (tandemSecondaryOf), which Pit View records but does not pass
  choice?: { source: ModelSource | 'resumed', notice: string | null, id: string | null, provider: string, model: string | null, secondary?: SecondaryChoice, runner?: RunRunner }
  // a manual review in tandem's pinned commit: the PR's head as Pit View last fetched it, which every reviewer reviews (a scheduled run's is its headOid)
  head?: string
  // Retry on a degraded review in tandem's failed reviewer: the run it retries, whose surviving drafts it reuses on that run's pinned commit, running only the reviewer that is missing
  retryOf?: number
  // the owner's Start in a fresh session, on a review-pr start by hand: the run starts as a first review would even when an earlier session could be resumed. Read once, where the launcher plans the session, and never carried further
  freshSession?: boolean
  // set by the launcher's session plan alone (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session): how the run's session starts, the earlier session it resumes and the commit that review reached (null for a fresh start), and the request and leave to post the run falls back to when the resume command fails to start
  session?: SessionPlan
  // the owner's answer to a run of the PR that stopped to ask (section 15 of DESIGN.md, Answers): that run, whose session this start resumes, and what the session is told. The launcher's session plan alone reads it, and it is never carried further
  answers?: { runId: number, words: string }
  // chooses the run's context once every check of the start has passed and while the start holds its PR (section 14 of DESIGN.md, The context rule); a choice that throws starts nothing
  plan?: () => Promise<ContextLaunch>
  // the context the plan chose, set by the launcher alone
  context?: ContextLaunch
  // the caller's own hold on the PR, which this start passes
  holdToken?: symbol
}

// a review-pr start's session plan: what its row records, the session it resumes, and its fresh fallback
// words are the owner's answer, on a start that gives one: a resumed session is told them in place of the re-review's message, and a new one beside its command
export type SessionPlan = { start: SessionStart, resume: { sessionId: string, commit: string | null } | null, fresh: { request: StartRequest, posting: boolean } | null, words?: string }

// the actions that start the Update session, and the label each run carries: Resolve conflicts is the same session, asked for on a conflicting PR
export type UpdateAction = 'update' | 'resolveConflicts'
const updateLabels: Readonly<Record<UpdateAction, string>> = { update: 'Update branch', resolveConflicts: 'Resolve conflicts' }

// the Update session (section 9 of DESIGN.md, Direct actions): update-pr, given the full head SHA the confirmation showed, which the command takes as its lease, so a push made since the confirmation is never overwritten
export const updateRequest = (repo: string, number: number, headSha: string, action: UpdateAction = 'update'): StartRequest => ({
  repo, number, command: 'update-pr', args: [String(number), `--head=${headSha}`], label: updateLabels[action],
})

// the flag that makes a Fix session a Resolve P3s session (section 8 of DESIGN.md, Resolve P3s): fix-pr pushes the named new branch and opens a PR from it to the primary branch, in place of pushing to the PR's own branch
export const newPrFlag = '--new-pr'

// the new branch a run's arguments name, or null for a run without the flag
export const newPrBranchOf = (args: readonly string[]): string | null => {
  const arg = args.find((value) => value.startsWith(`${newPrFlag}=`))
  return arg === undefined ? null : arg.slice(newPrFlag.length + 1)
}

// the flag that pins the branch a Resolve P3s session's new PR targets to the primary branch the confirmation displayed
export const newPrBaseFlag = '--new-pr-base'

// a Resolve P3s session: fix-pr, pinned with --head to the full head SHA and with --new-pr-base to the primary branch the confirmation displayed, so it stops rather than act on a newer head or open its PR against another branch, on a new branch, with the P3 findings as the requests its extra-instructions.txt holds
export const resolveP3Request = (repo: string, number: number, headSha: string, base: string, branch: string, requests: string, runner?: RunnerName): StartRequest =>
  withExtraInstructions({ repo, number, ...(runner === undefined ? {} : { runner }), command: 'fix-pr', args: [String(number), `--head=${headSha}`, `${newPrFlag}=${branch}`, `${newPrBaseFlag}=${base}`], label: resolveP3Label }, { source: 'p3', text: requests })

// a map of what holds a slot that tells whoever owns it each time an entry is taken or released, so no path can change the cap's accounting silently
class Moving<V> extends Map<number, V> {
  readonly #moved: () => void

  constructor(moved: () => void) {
    super()
    this.#moved = moved
  }

  override set(key: number, value: V): this {
    super.set(key, value)
    this.#moved()
    return this
  }

  override delete(key: number): boolean {
    const had = super.delete(key)
    if (had) this.#moved()
    return had
  }
}

// the result of reserving a target on the launcher's one-run-per-PR guard for work outside the runs table
export type HoldResult = { ok: true, release: () => void, token?: symbol } | { ok: false, reason: string }

export type Launcher<T extends Session = Run> = {
  // identity, clone and one-per-PR checks, then the run directory, request.json and the spawn
  start: (request: StartRequest) => Promise<T>
  // SIGTERM to the run's group now, SIGKILL to every descendant's group after the grace period
  stop: (id: number) => T
  // the owner's re-read of a failed or waiting run's folder (section 8, Re-reading a result): the new result.json replaces the recorded outcome when it passes every guard, and a refusal changes nothing
  reread: (id: number) => Promise<T>
  // marks a run as having begun its post, in the form it is posted as, or takes the mark off
  markPost: (id: number, posting: boolean, form?: PostForm, head?: string) => void
  // takes a post of unknown outcome's mark off the run and the PR in one transaction (section 8, Launching runs, Clearing the mark): by the owner's Clear mark, or by a refresh that found no post on GitHub once the settle time had passed; or, given the post a refresh found and the heads it is about, records it as Post it records a post and resolves the PR's mark together. Either way the run keeps how and when, for the drawer's line about it
  clearMark: (id: number, by: MarkCleared['by'], posted?: Posted, heads?: readonly string[]) => T
  // records the post Post it, the post button, or Pit View's own post of a review in tandem's checked report made; a sweep has none. ci, when given, is the PR's CI as that post read it
  recordPost: (id: number, posted: Posted, ci?: CiReading) => T
  // records why Pit View's own post of a review in tandem's checked report posted nothing, with the note its post step shows
  recordNotPosted: (id: number, reason: NotPostedReason, note: string, ci?: CiReading) => T
  // the same two for one row of a sweep: its post button's mark, and the post it made (section 10, Posting); a run has no rows
  markRowPost: (id: number, number: number, posting: boolean) => void
  recordRowPost: (id: number, number: number, posted: Posted) => T
  // at server start: re-watch live runs and sweeps, settle the rest, and fail what was still queued, since a start of the server starts nothing
  recover: () => Promise<void>
  // reads the one queue again, earliest first, as far as the first entry that does not fit; the server calls it after a saved config, which may have raised the cap
  drain: () => void
  // reads every watched run's files now
  check: () => Promise<void>
  // resolves once the run has settled
  settled: (id: number) => Promise<T>
  // whether a new review of each kind would wait in the queue now, by the rule a start acts on; a sweep reads the review flag, and either engine gives the one answer
  queueing: () => Queueing
  // resolves once the pending announcement of the queue answer, if any, has been made; a test awaits it instead of sleeping
  flushed: () => Promise<void>
  // stops watching, and starts nothing more; runs keep going. A launch not yet at its spawn spawns nothing, a settle still reading the run's last output records nothing, a re-read writes no row, and a scheduled start under way writes nothing more. Resolves once every launch, settle, re-read, file read, and poll tick in flight has ended, so nothing it began writes to a run's folder or the cache, or watches, polls, or reads a run, after that
  close: () => Promise<void>
  // scheduled starts (section 10 of DESIGN.md, One review cap): the row, queued in its own table and never in the line
  queueScheduled: (request: StartRequest, cwd: string, fields: ScheduledFields) => T
  // starts a queued scheduled row through the same checks, turn, slot, and launch as any start, or leaves it queued when a new review would wait, auto-review or the run's opt-in is off, or gh cannot confirm the viewer. The slot is held before prepare runs, which makes the worktree and answers with its path; a failure there fails the run as worktreeFailed and gives the slot back. The arguments in changes are what the run was built with; the launch puts the row back in the queue if auto-review or the run's opt-in is off by its spawn, adds --no-post if its posting switch is, and settles the flag and the text on the standing instructions in effect then
  startScheduled: (id: number, request: StartRequest, changes: RunChanges, prepare: (run: T) => Promise<string>) => Promise<T | null>
  // drops a queued scheduled row that will not start
  skipQueued: (id: number, note: string) => T
  // writes what became of a row's worktree, or a note the scheduler adds to it, and announces the row
  annotate: (id: number, changes: Pick<RunChanges, 'worktree' | 'note'>) => T
  // records a resume command that names the clone in place of the worktree (section 10, Removal)
  resumeInClone: (id: number) => Promise<T>
  // whether a start of this target would be refused as busy, a start in progress or an external hold included
  busy: (target: { repo: string, number?: number }) => boolean
  // reserves a target against the one-run-per-PR guard for work outside the runs table (such as Write handoff's fork); refuses when a run, a start in progress, or another hold already owns the target, and answers a single-use release otherwise
  // own is for a caller inside its own start of the target, or one whose start would take a queued auto-review's place: only another hold refuses it
  hold: (target: { repo: string, number?: number }, reason: string, own?: boolean) => HoldResult
  // whether a live run is using this session now
  sessionLive: (sessionId: string, except?: number) => boolean
}

// what the scheduler records on a row it queues
export type ScheduledFields = { tick: number, reason: QueueReason, headOid: string | null, posting: boolean }

// a run directory Pit View cannot write is refused before the runner starts, so a folder the
//  filesystem forbids names its own failure instead of settling later as an unreadable noResult:
//  the probe is the same write the command makes to events.jsonl, and it leaves nothing behind
export const probeRunDir = async (dir: string, fs: Pick<LauncherFs, 'writeFile' | 'rm'>): Promise<void> => {
  const probe = join(dir, '.write-probe')
  await fs.writeFile(probe, '')
  await fs.rm(probe)
}

// the registry entry a hermes or agy run starts with: one that names that runner, by its id, in the registry in effect (the owner's, or the built-in table). Nothing else starts under either
export const registryEntry = (config: Pick<Config, 'models'>, id: string | undefined, runner: 'hermes' | 'agy'): ModelEntry => {
  const entry = id === undefined ? undefined : resolveModels(config.models).registry.find((candidate) => candidate.id === id)
  if (entry === undefined || entry.runner !== runner) {
    const why = id === undefined ? 'no model was named' : `${clip(id, 60)} is not one`
    throw runner === 'hermes' ? new LaunchError('hermesModel', `Hermes starts only for a hermes entry in the model registry; ${why}`) : new LaunchError('agyModel', `agy starts only for an agy entry in the model registry; ${why}`)
  }
  return entry
}

export const hermesEntry = (config: Pick<Config, 'models'>, id: string | undefined): ModelEntry => registryEntry(config, id, 'hermes')

// raised by the probe, and by nothing else on the start path, so the failure keeps its own note
export class UnwritableRunDir extends Error {
  readonly dir: string
  readonly reason: unknown
  constructor(dir: string, reason: unknown) {
    super(`cannot write ${dir}`)
    this.dir = dir
    this.reason = reason
  }
}

export type LauncherOptions<T extends Session = Run> = {
  cache: Cache
  gh: Gh
  // git, for the clone check
  git: Runner
  spawn: Spawn
  fs: LauncherFs
  kill: Kill
  procs: Procs
  clock: Clock
  timers: Timers
  // the config in effect, viewer resolved
  config: () => Config
  home: string
  // runs live in <stateDir>/runs/<id>, sweeps in <stateDir>/sweeps/<id>
  stateDir: string
  // the environment the child's few variables are picked from
  env: Readonly<Record<string, string | undefined>>
  newSessionId: () => string
  // a run is now this process's to watch: created here (even one whose start fails at once) or adopted at startup because it was still running; called before its first onChange
  onWatch: (run: T) => void
  // a run's row changed: started, stepped, or settled
  onChange: (run: T) => void
  // the one slot count and the one queue, the same for the review engine and the sweep engine, which also holds who is told when the answer may have changed
  line: ReviewLine
  // rows the cache pruned, called as soon as they are gone from the table and before their folders are removed, so what holds the rows in memory can drop them too
  onPruned?: (gone: T[]) => void
  // a run that settled from its own folder, once its ending is recorded and its slot handed on: where report storage ingests its result.json (section 10 of DESIGN.md, Report storage). Awaited, and a failure is logged and never changes how the run ended
  onSettled?: (run: T) => Promise<void>
  // the posts in flight, shared with the post path; the sweep launcher is given none, since a sweep is not a run of any PR
  posts?: PostGuard
  log?: (line: string) => void
  // the file Pit View's OpenRouter key is in (section 8 of DESIGN.md, The OpenRouter key); only read, to warn when it differs from the profile's copy and to take the key out of a stderr tail
  openRouterKeyFile?: string
  // where a hermes run's launch keys are held across a restart of the server (src/keyholder.ts); left out, nothing outlives the server, and a run found again after a restart is cleared with the keys its files hold then
  keyHolder?: KeyHolder
  // the decision model's gate as the settings stand now (section 18 of DESIGN.md), asked at the end of every run that ended with a result; undefined, or left out, while no decision model is set, and the run is judged exactly as before
  decide?: () => Decider | undefined
  // the Haiku check for the end-of-run decision point (src/decisioncheck.ts); answers nothing when left out
  decisionCheck?: Check
  // the Claude commands not installed now, read again at every call (src/commands.ts); none when left out
  missingCommands?: () => MissingCommands
  // an earlier run's session file, where it is and how many bytes it holds, or null when it cannot be found (src/sessionfiles.ts). None is ever found when left out, so a launcher a test makes never reads a real session
  sessionFile?: (runner: RunRunner, run: Pick<Run, 'id' | 'sessionId' | 'cwd'>) => Promise<SessionFile | null>
  // the running total an earlier session had reached when this run took it up, for a run whose context is recorded in the work store (src/deliverystore.ts); null for any other run
  contextBase?: (runId: number) => { usd: number | null } | null
  // whether Hermes can run, read again when a re-review would resume a Hermes session; unread when left out
  hermes?: () => Promise<HermesState>
  // how often a run's files are read when the folder cannot be watched, and the safety
  // net when it can; a recovered run's liveness is checked as often
  pollMs?: number
  watchedPollMs?: number
  stopGraceMs?: number
  // how long a settle waits for the key holder of a run found again after a restart before it clears with the keys the files hold alone; five seconds unless set
  holderWaitMs?: number
}

// where a launcher keeps what it launches. Review runs live in the runs table, one in flight per PR; sweeps in the sweeps table, one in flight per repository. Everything else about launching is shared
export type SessionStore<T extends Session> = {
  // the folder under the state folder and the word the logs and messages use
  folder: 'runs' | 'sweeps'
  noun: 'run' | 'sweep'
  create: (request: StartRequest, fields: NewSweep & { headOid?: string | null, jumped?: boolean, sessionStart?: SessionStart }, dirOf: (id: number) => string) => T
  get: (id: number) => T | null
  // a run takes RunChanges alone; a sweep also takes its rows' reports and post marks
  update: (id: number, changes: SweepChanges) => T
  running: () => T[]
  prune: () => T[]
  // what holds a start to one in flight: the PR for a run and the repository for a sweep
  key: (target: { repo: string, number?: number }) => string
  inFlight: (request: { repo: string, number?: number }) => boolean
  // the auto-review row that is the only thing in flight for this target and still waits in the scheduler's queue, which a start by hand takes the place of; null when there is none, and always for a sweep
  replaceable: (request: { repo: string, number?: number }) => T | null
  busyText: (request: { repo: string, number?: number }) => string
  // the schema result.json must carry, when the kind of launch fixes it
  schema: SweepResult['schema'] | null
  // whether the cap on concurrent reviews covers a launch of this command, so it stands in the line
  counted: (command: string) => boolean
  // the slot a launch takes under that cap, or null for one the cap does not cover
  slot: (target: { repo: string, number?: number, command: string }, config: Config) => ReviewSlot | null
  // rows the owner started that still wait in the line, which a restart fails; a scheduled row keeps waiting in its own table
  queued: () => T[]
  // rows settled without proof that their process had ended, whose files are still to be cleared
  unproved: () => T[]
  // whether the table has the models column (section 8 of DESIGN.md, Launching runs, Recording the models): runs do, and a sweep's request.json carries the models alone
  recordsModels: boolean
}

// a report as it stood at one reading: its hash, its modification time, and its size
type ReportSnapshot = { hash: string, mtimeMs: number, size: number }

// whether a sweep's rows can be posted from its drawer, so its rows' reports are recorded: the scheduler started it with --no-post, and its runner is not hermes, whose child's reports are never cleared of keys
const recordsRowReports = (row: Partial<Session>): boolean => row.origin === 'auto' && row.args?.includes('--no-post') === true && row.runner !== 'hermes'

// the hash a sweep row's reportDigest names (section 8 of DESIGN.md, Sweeps, Settling): the SHA-256 of the report the row's reviewer returned, which the sweep wrote from that return, tied to the row's report and the commit it reviewed. Read strictly: exactly its four keys, sha256 as the algorithm, 64 lowercase hex digits, and the row's own report path and full head SHA. Anything else, null included, names no hash
export const rowReportDigest = (row: Record<string, unknown>): string | null => {
  const digest = row.reportDigest
  if (!isObject(digest) || Object.keys(digest).sort().join(',') !== 'algorithm,hash,head,report') return null
  if (digest.algorithm !== 'sha256' || typeof digest.hash !== 'string' || !/^[0-9a-f]{64}$/.test(digest.hash)) return null
  if (typeof row.report !== 'string' || digest.report !== row.report || !isFullSha(row.head) || digest.head !== row.head) return null
  return digest.hash
}

// whether a sweep's result carries its rows' report digests: one written before the field existed has none on any row, and only such a result falls back to the snapshot
export const carriesReportDigests = (value: Pick<SweepResult, 'rows'>): boolean => value.rows.some((row) => isObject(row) && Object.hasOwn(row, 'reportDigest'))

// the models a sweep's request.json records, read back when recovery takes the sweep over, so its rows' reports keep them for the post's scan; null when they are not that shape
const requestModelsOf = (value: unknown): RequestModels | null => {
  if (!isObject(value) || typeof value.degraded !== 'boolean' || !Array.isArray(value.roles)) return null
  const sound = value.roles.every((role) => isObject(role) && typeof role.role === 'string' && (role.id === null || typeof role.id === 'string') && typeof role.runner === 'string' &&
    (modelRunners as readonly string[]).includes(role.runner) && typeof role.provider === 'string' && (role.model === null || typeof role.model === 'string') && typeof role.fallback === 'boolean')
  return sound ? value as RequestModels : null
}

// one run being watched
type Live = {
  id: number
  // its row as it was watched, which a settle whose read of the row is refused judges it by
  row: Session
  // the slot it holds under the cap, if any
  slot: ReviewSlot | null
  dir: string
  // what the run was started with; a recovered run's comes from the config in effect
  spec: LaunchSpec | null
  child: SpawnedProcess | null
  pid: number | null
  // the start time recorded for the pid, compared with the live one at every decision about it; null until a launched child's is read, and for good when that read fails or is discarded
  pidStartedAt: string | null
  // the child's exit has been observed, so its pid is free for another process to take
  exited: boolean
  offsets: { events: number, stream: number }
  // the step slots folded from every events.jsonl line read so far
  steps: StepSlot[]
  // a scheduled --no-post sweep's reports as they stood when this server first saw its review step end, by PR number: the fallback tie between each row's report and the reviewer that returned it, for a result whose rows name no report digest (section 8 of DESIGN.md, Sweeps, Settling). Null until then, and for good on a run, on any other sweep, and on a sweep recovery watches again
  reviewed: Map<number, ReportSnapshot> | null
  // the models it was launched with, as request.json records them, which a scheduled --no-post sweep records with each row's report; recovery reads them back from request.json for such a sweep, and leaves them null on a run and on any other sweep
  models: RequestModels | null
  stream: StreamState
  stdinOpen: boolean
  watcher: { close: () => void } | null
  timer: unknown
  killTimer: unknown
  // file reads, one at a time
  pump: Promise<void>
  stopping: boolean
  settling: boolean
  // how many lookups of the start time of a recovered run's live pid have failed since the restart found it, the restart's own included, while none has yet answered; null once one answers, and for every run a restart proved or that this server launched
  unproved: number | null
}

// how many times a restart, and then the polls of the run it found, may fail to read the start time of a recovered run's live pid before the run settles as serverRestarted, unwatched and unsignaled (section 8 of DESIGN.md, Launching runs, Is this pid the run's)
export const unprovedLookups = 30

// who holds a watched run's pid when asked: the run's process, no process of the run's, or a live process that cannot be told apart
type PidHolder = 'ours' | 'gone' | 'unknown'

// a git remote names the repo: https or ssh, with or without .git
export const remoteNamesRepo = (remotes: string, repo: string): boolean => {
  const wanted = repo.toLowerCase()
  return remotes.split('\n').some((line) => {
    const url = (line.trim().split(/\s+/)[1] ?? '').toLowerCase().replace(/\/$/, '').replace(/\.git$/, '')
    return url.endsWith(`/${wanted}`) || url.endsWith(`:${wanted}`)
  })
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

// the runs table's store: one run in flight per PR
export const runStore = (cache: Cache): SessionStore<Run> => ({
  folder: 'runs',
  noun: 'run',
  create: (request, fields, dirOf) => cache.createRun({ ...fields, number: request.number, ...(request.extraInstructions === undefined ? {} : { extraInstructions: request.extraInstructions }) } satisfies NewRun, dirOf),
  get: cache.getRun,
  update: cache.updateRun,
  running: cache.runningRuns,
  prune: cache.pruneRuns,
  key: (request) => `${request.repo}#${request.number}`,
  // a queued review holds its PR as a running one does
  inFlight: (request) => ['running', 'queued'].includes(cache.runsFor(request.repo, request.number ?? 0, 1)[0]?.status ?? ''),
  replaceable: (request) => {
    const latest = cache.runsFor(request.repo, request.number ?? 0, 1)[0]
    return latest?.status === 'queued' && latest.origin === 'auto' ? latest : null
  },
  busyText: (request) => `a run for #${request.number} is already in flight`,
  schema: null,
  counted: (command) => reviewCommands.includes(command),
  // a self-review is a review of a PR the cache holds as the viewer's own open PR
  slot: (target, config) => {
    if (!reviewCommands.includes(target.command)) return null
    const pr = cache.readView(target.repo).open.find((entry) => entry.number === target.number)?.pr
    return pr !== undefined ? slotOf(pr, config) : 'review'
  },
  queued: () => cache.queuedRuns().filter((run) => run.origin === 'manual'),
  unproved: cache.unprovedRuns,
  recordsModels: true,
})

// the sweeps table's store: one sweep in flight per repository, queued or running, and a result.json that must carry the sweep result schema
export const sweepStore = (cache: Cache): SessionStore<Sweep> => ({
  folder: 'sweeps',
  noun: 'sweep',
  create: (_request, fields, dirOf) => cache.createSweep(fields, dirOf),
  get: cache.getSweep,
  update: cache.updateSweep,
  running: cache.runningSweeps,
  prune: cache.pruneSweeps,
  key: (request) => request.repo,
  // a queued sweep holds its repository as a running one does
  inFlight: (request) => ['running', 'queued'].includes(cache.sweepsFor(request.repo, 1)[0]?.status ?? ''),
  replaceable: () => null,
  busyText: (request) => `a sweep for ${request.repo} is already in flight`,
  schema: 'pit-crew/sweep-result@1',
  // every sweep the owner starts counts as one review: never a self-review, so it fits only in a slot of the cap's own and the overage is never for it. Its serial reviewers run inside this one slot
  counted: () => true,
  slot: () => 'review',
  queued: () => cache.queuedSweeps().filter((sweep) => sweep.origin === 'manual'),
  unproved: cache.unprovedSweeps,
  recordsModels: false,
})

// the review runs' launcher and the sweeps' launcher are the one engine over two stores, on the one line the caller gives them both
export const createLauncher = (options: LauncherOptions): Launcher => createEngine(options, runStore(options.cache))

export const createSweepLauncher = (options: LauncherOptions<Sweep>): Launcher<Sweep> => createEngine(options, sweepStore(options.cache))

const createEngine = <T extends Session>(options: LauncherOptions<T>, store: SessionStore<T>): Launcher<T> => {
  const { gh, git, spawn, fs, kill, procs, clock, timers, home, onChange, onWatch, line } = options
  const noun = store.noun
  const log = safeLog(options.log)
  const pollMs = options.pollMs ?? 1000
  const watchedPollMs = options.watchedPollMs ?? 10_000
  const stopGraceMs = options.stopGraceMs ?? 10_000
  // how a run found again after a restart asks its key holder: while it is read, at most once a second; when it settles, every quarter second for up to holderWaitMs, five seconds unless set, before it clears with the keys the files hold alone
  const holderRetryMs = 1000
  const holderRetryPauseMs = 250
  const holderWaitMs = options.holderWaitMs ?? 5000
  const runsDir = resolve(options.stateDir, store.folder)
  // the runs watched here; each one taken or released marks on the line, whichever engine watches it
  const live = new Moving<Live>(line.mark)
  // this engine's place on the line: what it adds to the one count
  const member = line.join(() => [...live.values()].flatMap((entry) => entry.slot === null ? [] : [entry.slot]))
  const waiters = new Map<number, ((run: T) => void)[]>()
  // runs between their running row and their watch, each with whether a stop was asked meanwhile; the stop is carried out once the process is watched
  // the warning a live hermes run started with, kept until it settles so a run that ends without a note of its own still carries it
  const warnings = new Map<number, string>()
  // the keys a live hermes run was started with, read once at its launch and held in memory only (never on a row, in a file, or in a log) so that its end clears the keys of the profile it started under, whatever the setting says by then
  const heldKeys = new Map<number, HeldKeys>()
  // a run found again after a restart asks its holder for its launch keys: while it is read, at most once per holderRetryMs, and when it settles, patiently, again and again for up to holderWaitMs, since a holder started just before a restart may not be listening yet and a socket may fail once; askedHolder holds when each run last asked, and gaveUpHolder the runs whose settle has already waited in vain, so one settle waits once
  const askedHolder = new Map<number, number>()
  const gaveUpHolder = new Set<number>()
  // the runs this engine launched with no launch keys, which have no holder to ask
  const noHolder = new Set<number>()
  // a run's holder is named by its store and id, which the socket's path hashes with the state folder
  const holderName = (id: number): string => `${store.folder}-${id}`
  // each hold still being handed over, so a release made before its holder answers waits for it rather than finding no one
  const holding = new Map<number, Promise<void>>()
  const launching = new Map<number, boolean>()
  // starts between their checks and their row
  const starting = new Set<string>()
  // work outside the runs table (such as Write handoff's fork) holding a target under the one-run-per-PR guard, so neither starts concurrently with the other
  const holds = new Map<string, { token: symbol, reason: string }>()
  const heldReason = (target: { repo: string, number?: number, holdToken?: symbol }): string | null => {
    const held = holds.get(store.key(target))
    return held === undefined || held.token === target.holdToken ? null : held.reason
  }
  // why a run of this request may not be admitted now, or null: a post is in flight for its PR, or for a PR the stack run it asks for covers. Only runs are held; the post is the viewer's explicit write of a finished report, and a newer run would supersede that report between the last check and the write
  const postHeld = (request: StartRequest): string | null => {
    const posts = options.posts
    if (posts === undefined || store.noun !== 'run') return null
    if (posts.holds(request.repo, request.number)) return 'A post for this PR is in flight'
    if (request.command === 'review-stack') {
      const members = markedStackMembers(options.cache.readView(request.repo).open.map((row) => row.pr), request.number)
      if ([...members].some((number) => posts.holds(request.repo, number))) return 'A post for a PR in this stack is in flight'
    }
    return null
  }
  // runs that ended here whose ending could not be written, each as it ended, for whoever awaits it; the row still reads queued or running until a Stop records it or the next server start settles it
  const unrecorded = new Map<number, T>()
  // the engine's lifecycle in one flag: once it is set, every step that would begin something (a spawn, a watch, a poll tick, a file read, a prune, a scheduled start's next write) reads it, with nothing awaited between that reading and the step, and begins nothing
  let closed = false
  // the launches, settles, re-reads, file reads, and poll ticks in flight, each from its first step to its last: what writes to a run's folder and its row once the caller has moved on, as a launch the queue let go does after its spawn. close waits for all of them, so nothing this engine began lands in a folder or the cache after it has closed. Scheduled starts are not among them: they may be waiting on the network, so they are not waited for, and write nothing once the engine has closed
  const inFlightWork = new Set<Promise<unknown>>()
  const tracked = <V>(work: Promise<V>): Promise<V> => {
    inFlightWork.add(work)
    const done = (): void => {
      inFlightWork.delete(work)
    }
    work.then(done, done)
    return work
  }

  const now = (): string => iso(clock.now())
  // the page is told of a change; a listener that throws is logged and never keeps a run from being watched, ended, or woken, or its slot from being released
  const changed = (run: T): void => {
    if (closed) return
    try {
      onChange(run)
    } catch (error) {
      log(`${noun} ${run.id}: cannot announce its change: ${messageOf(error)}`)
    }
    // a run's row goes out with the one coalesced announcement, which sends the rows. A sweep's change has its own patch and is in no row, and whatever it does to the count marks where the count moves
    if (store.noun === 'run') line.mark()
  }

  // the page is told a run is watched here; as for a change, a listener that throws is only logged
  const watching = (run: T): void => {
    if (closed) return
    try {
      onWatch(run)
    } catch (error) {
      log(`${noun} ${run.id}: cannot announce that it is watched: ${messageOf(error)}`)
    }
  }

  const alive = (pid: number): boolean => {
    try {
      kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
  }

  // the one place a signal is sent. An answer that was awaited is stale once its continuation resumes, so the state is read here, with nothing awaited between this reading and the kill: a run whose exit was observed, or that has begun to settle, is no longer ours to signal, and a server that has closed has handed its runs on to the next one. Answers whether the signal went
  const signalGroup = (entry: Live, pgid: number, signal: NodeJS.Signals): boolean => {
    // the child is read for its end here, with nothing awaited before the signal, so a pid reaped and reused is never signaled
    if (closed || entry.exited || entry.settling || entry.child?.ended?.() === true) {
      log(`${noun} ${entry.id}: no ${signal} sent to process group ${pgid}, since ${closed ? 'the server has closed' : `the ${noun} has ended`}`)
      return false
    }
    try {
      kill(-pgid, signal)
    } catch (error) {
      log(`cannot send ${signal} to process group ${pgid}: ${messageOf(error)}`)
    }
    return true
  }

  // who holds a pid now, by the start time recorded for it, for a run no one watches: 'unknown' is a live pid whose start time cannot be read
  const holderOf = async (pid: number, startedAt: string, failed: (error: unknown) => void = () => {}): Promise<PidHolder> => {
    if (!alive(pid)) return 'gone'
    const current = await procs.startTime(pid).catch((error: unknown) => {
      failed(error)
      return null
    })
    if (current === null) return alive(pid) ? 'unknown' : 'gone'
    return current === startedAt ? 'ours' : 'gone'
  }

  // who holds a watched run's pid at this moment (section 8, Launching runs, Is this pid the run's). 'gone' is the same as an observed exit: its exit was observed, nothing holds the pid, or the holder's start time differs from the recorded one. 'ours' is a matching start time, or a child whose exit has not been observed, since the system keeps a pid until its parent has reaped the child and the exit is reported in that same step. 'unknown' is a recovered run's live pid whose start time cannot be read, which proves neither
  const pidHolder = async (entry: Live): Promise<PidHolder> => {
    const pid = entry.pid
    if (pid === null || entry.exited || entry.settling || entry.child?.ended?.() === true || !alive(pid)) return 'gone'
    const child = entry.child !== null
    if (entry.pidStartedAt === null) return child ? 'ours' : 'unknown'
    let current: string | null = null
    try {
      current = await procs.startTime(pid)
    } catch (error) {
      log(`${noun} ${entry.id}: cannot read the start time of pid ${pid}: ${messageOf(error)}`)
    }
    // the exit or the settle may have come while ps ran, and this answer may then be another process's
    if (entry.exited || entry.settling || entry.child?.ended?.() === true) return 'gone'
    if (current === null) {
      if (!alive(pid)) return 'gone'
      log(`${noun} ${entry.id}: no start time for live pid ${pid}, so whether it is still this ${noun} is unknown`)
      return child ? 'ours' : 'unknown'
    }
    if (current === entry.pidStartedAt) {
      // proved for good: from here on a failed lookup is only waited out
      if (entry.unproved !== null) log(`${noun} ${entry.id}: pid ${pid} started at the recorded time, so it is still this ${noun}, after ${entry.unproved} failed ${entry.unproved === 1 ? 'lookup' : 'lookups'}`)
      entry.unproved = null
      return 'ours'
    }
    log(`${noun} ${entry.id}: pid ${pid} started at ${current}, not at ${entry.pidStartedAt}, so another process holds it and the ${noun} has exited`)
    return 'gone'
  }

  // the commands post as whichever account gh uses, and this machine may hold more than one
  const checkIdentity = async (config: Config): Promise<void> => {
    let login: string
    try {
      login = await fetchViewerLogin(gh)
    } catch (error) {
      throw new LaunchError('identityUnknown', `cannot confirm which account gh uses: ${messageOf(error)}`)
    }
    if (login.toLowerCase() !== config.viewer.toLowerCase()) {
      throw new LaunchError('identityMismatch', `gh is signed in as ${login || 'nobody'}, but the viewer is ${config.viewer}; switch with gh auth switch before starting a run`)
    }
  }

  const checkClone = async (config: Config): Promise<string> => {
    if (config.cloneDir === undefined) {
      throw new LaunchError('noClone', `set cloneDir in the config to your local clone of ${config.repo} before starting a run`)
    }
    const dir = expandHome(config.cloneDir, home)
    let result: Awaited<ReturnType<Runner>>
    try {
      result = await git(['-C', dir, 'remote', '-v'])
    } catch (error) {
      throw new LaunchError('notAClone', `cannot run git to check cloneDir ${config.cloneDir}: ${messageOf(error)}`)
    }
    if (result.code !== 0) throw new LaunchError('notAClone', `cloneDir ${config.cloneDir} is not a git clone: ${result.stderr.trim().split('\n')[0] ?? ''}`)
    if (!remoteNamesRepo(result.stdout, config.repo)) throw new LaunchError('notAClone', `cloneDir ${config.cloneDir} has no remote for ${config.repo}`)
    return dir
  }

  // a start on Claude of a command whose file is missing is refused, read again at each check, so an install made meanwhile counts and a removal made meanwhile is caught (section 8 of DESIGN.md, Launching runs, Installed commands)
  const checkCommand = (request: StartRequest, config: Config): void => {
    const missing = options.missingCommands?.() ?? noneMissing
    for (const runner of startRunners(request, config)) {
      const refused = commandRefusal(missing, request.command, runner)
      if (refused !== null) throw new LaunchError('commandMissing', refused)
    }
  }

  // every runner a start runs a command on: the one runner of a single run, and each role of a review in tandem, its reviewers as confirmed or, for a start the scheduler makes, the Human auto-review pair's
  const startRunners = (request: StartRequest, config: Config): RunRunner[] => {
    const runner = request.runner ?? config.agent.runner
    if (request.command !== 'review-pr' || !isTandemRun(request.args)) return [runner]
    const pair = resolveModels(config.models).slots.autoReviewHuman
    const reviewers = request.choice === undefined ? pair.map((entry) => entry.runner) : [request.choice.runner ?? runner, request.choice.secondary?.runner ?? pair[1].runner]
    return [...new Set<RunRunner>([...reviewers, runner])]
  }

  // --add-dir refuses a path with a symlink in it
  const resolved = async (path: string): Promise<string> => {
    try {
      return await fs.realpath(path)
    } catch {
      return path
    }
  }

  // a read that ends after the engine has closed writes nothing to the row: the next server start reads the run's files again from their start
  const readNew = async (entry: Live): Promise<void> => {
    if (closed) return
    let run = store.get(entry.id)
    if (run === null) return
    const changes: RunChanges = {}
    const eventsBytes = await fs.readFrom(join(entry.dir, 'events.jsonl'), entry.offsets.events)
    const eventsEnd = eventsBytes.lastIndexOf(0x0a)
    if (eventsEnd >= 0) {
      entry.offsets.events += eventsEnd + 1
      // the newest line for a step is its current state; the newest line is the run's last step
      // a hermes child may put a key into a step's note, so every whole key is taken out of each line before it is parsed and folded; ask the holder patiently so a recovered run whose holder is not listening yet never stores its launch key in a step note
      const eventsText = eventsBytes.subarray(0, eventsEnd).toString('utf8')
      const events = (entry.row.runner === 'hermes' ? withoutKeys(eventsText, await hermesSecrets(entry.id, true), false) : eventsText).split('\n').map(parseStepEvent).filter((event) => event !== null)
      if (events.length > 0) {
        Object.assign(changes, lastStepOf(events))
        entry.steps = foldSteps(entry.steps, events)
        // a note or time that moved on an unchanged step still changes the row
        if (JSON.stringify(entry.steps) !== JSON.stringify(run.steps)) changes.steps = entry.steps
        // the review step covers every reviewer's return, so its end is the earliest point at which each row's report can be held as its reviewer left it. The snapshot is only the fallback for a result whose rows name no report digest, which is not known until the sweep settles, so it is taken for every such sweep. Seen first while settling, it is seen too late to tell
        if (store.schema !== null && entry.reviewed === null && !entry.settling && entry.child !== null && recordsRowReports(entry.row) && entry.steps.some((slot) => slot.step === 'review' && slot.state === 'done')) {
          entry.reviewed = await reportsSnapshot()
        }
      }
    }
    const streamBytes = await fs.readFrom(join(entry.dir, 'stream.jsonl'), entry.offsets.stream)
    const streamEnd = streamBytes.lastIndexOf(0x0a)
    if (streamEnd >= 0) {
      entry.offsets.stream += streamEnd + 1
      let closeStdin = false
      for (const line of streamBytes.subarray(0, streamEnd).toString('utf8').split('\n')) {
        if (line.trim() === '') continue
        const folded = foldStream(entry.stream, line, entry.row.runner)
        entry.stream = folded.state
        if (folded.closeStdin) closeStdin = true
      }
      if (closeStdin && entry.stdinOpen && entry.child?.stdin != null) {
        entry.stdinOpen = false
        entry.child.stdin.end()
      }
      // the stream reports the session's running total; the row keeps the run's own share of it
      const taken = store.schema === null ? options.contextBase?.(run.id) ?? null : null
      const cost = taken !== null ? costAbove(entry.stream.costUsd, taken.usd) : ownCostOf(entry.stream.costUsd, 'sessionStart' in run ? run.sessionStart as SessionStart | null : null)
      if (cost !== run.costUsd) changes.costUsd = cost
      // a hermes child may name a key as its session; such an id is dropped, so the run has none, as one killed before its last event has none
      if (entry.row.runner === 'hermes' && entry.stream.sessionId !== null && holdsKey(entry.stream.sessionId, await hermesSecrets(entry.id, true))) entry.stream = { ...entry.stream, sessionId: null }
      if (run.sessionId === null && entry.stream.sessionId !== null) {
        changes.sessionId = entry.stream.sessionId
        entry.spec ??= await specFor(entry.models === null ? run : { ...run, models: entry.models }, entry.dir)
        changes.resume = resumeFor(run, entry.stream.sessionId, entry.spec)
      }
    }
    if (closed || Object.keys(changes).length === 0) return
    run = store.update(entry.id, changes)
    changed(run)
  }

  // a closed engine begins no read, and close waits for one already under way
  const pumpOf = (entry: Live): Promise<void> => {
    if (closed) return entry.pump
    entry.pump = entry.pump.then(() => readNew(entry)).catch((error: unknown) => log(`${noun} ${entry.id}: cannot read its files: ${messageOf(error)}`))
    return tracked(entry.pump)
  }

  // a Codex or agy run in a linked worktree, or a tandem run in one whose children may include Codex or agy, writes the clone's .git and the worktree's own metadata folder (section 10 of DESIGN.md, Codex in a worktree). So does a Codex run that continues a session outside the clone's top folder, whose .git is a file, another checkout's, or not there at all; no other run asks git anything here
  const gitRootsOf = async (run: Pick<Session, 'runner' | 'worktree' | 'args' | 'cwd'>, config: Config): Promise<readonly string[] | undefined> => {
    if (config.cloneDir === undefined) return undefined
    if (run.worktree === null) {
      const cwd = expandHome(run.cwd, home)
      if (run.runner !== 'codex' || resolve(cwd) === resolve(expandHome(config.cloneDir, home))) return undefined
      const answer = await git(['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--git-dir']).catch(() => null)
      const found = answer?.code === 0 ? [...new Set(answer.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== ''))] : []
      return found.length === 0 ? undefined : found
    }
    if (run.runner !== 'codex' && run.runner !== 'agy' && !isTandemRun(run.args)) return undefined
    const roots = [join(expandHome(config.cloneDir, home), '.git')]
    const answer = await git(['-C', expandHome(run.worktree, home), 'rev-parse', '--absolute-git-dir']).catch(() => null)
    const metadata = answer?.code === 0 ? answer.stdout.trim() : ''
    return metadata === '' ? roots : [...roots, metadata]
  }

  // an agy run's model, for a spec built after its launch (a resume), is the one its row recorded; a run that recorded none resumes on agy's own choice
  const specFor = async (run: Pick<Session, 'command' | 'args' | 'cwd' | 'sessionId' | 'runner' | 'worktree'> & { models?: { roles: readonly { runner: string, model: string | null }[] } | null }, dir: string): Promise<LaunchSpec> => {
    const config = options.config()
    const gitRoots = await gitRootsOf(run, config)
    const agyModel = run.runner === 'agy' ? run.models?.roles.find((role) => role.runner === 'agy')?.model ?? undefined : undefined
    return {
      ...(agyModel === undefined ? {} : { agyModel }),
      ...(gitRoots === undefined ? {} : { gitRoots }),
      command: run.command,
      args: run.args,
      cwd: expandHome(run.cwd, home),
      runDir: dir,
      home,
      sessionId: run.sessionId,
      ...runModels(config.agent),
      ...(run.runner === 'hermes' ? { hermesProfile: config.agent.hermesProfile ?? defaultHermesProfile } : {}),
      reportsDir: await resolved(join(home, 'agents', 'output')),
      worktreesDir: await resolved(join(home, 'agents', 'worktrees')),
    }
  }

  const resumeFor = (run: Pick<Session, 'runner' | 'cwd'>, sessionId: string, spec: LaunchSpec): string =>
    runners[run.runner].resume(run.cwd, sessionId, spec, home)

  // the resume command of a run whose worktree is going or gone: it names the clone, and a Codex resume takes the clone's .git as its root. Nothing when it has no session, or no clone to name
  const cloneResume = async (run: T): Promise<RunChanges> => {
    const { cloneDir } = options.config()
    if (run.origin !== 'auto' || run.sessionId === null || cloneDir === undefined) return {}
    const clone = expandHome(cloneDir, home)
    const cwd = tildePath(clone, home)
    const spec = await specFor({ ...run, cwd, worktree: null }, expandHome(run.dir, home))
    return { resume: resumeFor({ runner: run.runner, cwd }, run.sessionId, spec) }
  }

  const clear = (entry: Live): void => {
    entry.watcher?.close()
    entry.watcher = null
    if (entry.timer !== null) timers.clear(entry.timer)
    entry.timer = null
    if (entry.killTimer !== null) timers.clear(entry.killTimer)
    entry.killTimer = null
  }

  const wake = (id: number, run: T): void => {
    for (const resolveWaiter of waiters.get(id) ?? []) resolveWaiter(run)
    waiters.delete(id)
  }

  // a run's ending written to its row, the write tried twice since the database may refuse it, and whoever awaits the run given the ending either way. When both tries fail the run still ends here: it is given as ended to whoever awaits it, its caller releases its slot and its place in the queue, and its row keeps reading as it did (queued or running) until a Stop records it or the next server start settles it
  const end = (run: T, changes: SweepChanges, what: string): T => {
    const write = (): T | null => {
      try {
        return store.update(run.id, changes)
      } catch (failure) {
        log(`${noun} ${run.id}: cannot record that it ${what}: ${messageOf(failure)}`)
        return null
      }
    }
    const recorded = write() ?? write()
    if (recorded === null) {
      const ended = { ...run, ...changes } as T
      unrecorded.set(run.id, ended)
      log(`${noun} ${run.id}: ${what}, but its row stays ${run.status} until a Stop records it or the server restarts`)
      wake(run.id, ended)
      return ended
    }
    unrecorded.delete(run.id)
    changed(recorded)
    wake(run.id, recorded)
    return recorded
  }

  // a queued review that will never start is recorded as failed to start, with the reason
  const failQueued = (run: T, note: string): void => {
    log(`${noun} ${run.id}: queued, not started: ${note}`)
    end(run, { status: 'failed', finishedAt: now(), note }, 'failed in the queue')
  }

  // whether a path is a regular file inside the configured reports folder (reportsDir), the one the report route serves and Post it and the post button read and hash: its resolved real path lies under the folder's real path, and the file is not itself a symbolic link. Any other path is no report the route can serve, so the clearing never reads or rewrites it
  const inReports = async (path: string): Promise<boolean> => {
    try {
      const named = resolve(path)
      const folder = await fs.realpath(expandHome(options.config().reportsDir.replace(/\/$/, ''), home))
      const real = await fs.realpath(named)
      if (real !== join(await fs.realpath(resolve(named, '..')), basename(named))) return false
      if (!real.startsWith(folder + sep)) return false
      const info = await stat(real)
      // a file with another link may be the same file as one outside the folder, so it is no report here
      return info.isFile() && info.nlink === 1
    } catch {
      return false
    }
  }

  // the report a valid review result names, or the summary a valid sweep result names, taken out of every key, only when it is a regular file inside the reports folder
  const clearReport = async (value: RunResultJson, id: number, secrets: readonly string[], named: string | null = reportPath(value)): Promise<void> => {
    const path = named
    if (path === null || (value.schema !== 'pit-crew/review-result@1' && value.schema !== 'pit-crew/sweep-result@1') || secrets.length === 0 || !await inReports(expandHome(path, home))) return
    await clearPath(expandHome(path, home), 'the report', id, secrets, false)
  }

  // a report read whole, with its modification time and size, only while neither changed during the read; null when it cannot be read or is not a regular file
  const steadyRead = async (path: string): Promise<(ReportSnapshot & { text: string }) | null> => {
    try {
      const before = await stat(path)
      if (!before.isFile()) return null
      const text = await fs.readFile(path)
      const after = await stat(path)
      if (text === null || after.mtimeMs !== before.mtimeMs || after.size !== before.size) return null
      return { hash: reportHash(text), mtimeMs: after.mtimeMs, size: after.size, text }
    } catch {
      return null
    }
  }

  // every PR's report in the reports folder as it stands now, by number
  const reportsSnapshot = async (): Promise<Map<number, ReportSnapshot>> => {
    const folder = expandHome(options.config().reportsDir.replace(/\/$/, ''), home)
    const reports = new Map<number, ReportSnapshot>()
    for (const name of await fs.list(folder).catch(() => [])) {
      const number = /^PR-([1-9]\d*)\.md$/.exec(name)?.[1]
      if (number === undefined) continue
      const read = await steadyRead(join(folder, name))
      if (read !== null) reports.set(Number(number), { hash: read.hash, mtimeMs: read.mtimeMs, size: read.size })
    }
    return reports
  }

  // the record an earlier sweep of the repository made of a PR's report at the same head, from the newest earlier sweep with a row for the PR at that head: what a reused row's report is, since its reviewer ran in that sweep
  const earlierRowReport = (sweepId: number, repo: string, number: number, head: string): SweepRowReport | undefined => {
    for (const sweep of options.cache.sweepsFor(repo)) {
      if (sweep.id >= sweepId || sweep.result?.schema !== 'pit-crew/sweep-result@1') continue
      const row = sweep.result.rows.find((entry) => typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>).number === number) as Record<string, unknown> | undefined
      if (row === undefined || typeof row.head !== 'string' || row.head.toLowerCase() !== head.toLowerCase()) continue
      return sweep.rowReports?.[String(number)]
    }
    return undefined
  }

  // the report each row of a scheduled --no-post sweep left unposted, recorded by its hash and verdict, and with the models the sweep was launched with, which the post's scan reads besides the registry, so the row's post button can tell it from what anyone writes to the same name later (section 8, Sweeps, Settling, which says what this proves and what it cannot). A result that carries report digests is judged by them alone: a row's report is recorded only when its digest is sound and the file in the reports folder has that hash now, whether the sweep settles while watched, in recovery, or after a restart. A result with none, from before the field, falls back to the snapshot: a report is recorded only when this server saw the sweep's review step end, held the report as it stood then, and finds it unchanged, by modification time, size, and hash, when the sweep settles, so a sweep settled in recovery or watched again after a restart records none. Either way a reused row's report counts only when it is also the one an earlier sweep recorded for the same head. Only a row whose report is the PR's own file in the reports folder is read, and every other sweep records none: one started by hand or allowed to post has no post button, and a hermes sweep's reports are never cleared of keys
  const sweepRowReports = async (value: SweepResult, id: number, row: Partial<Session> | null, reviewed: Map<number, ReportSnapshot> | null, models: RequestModels | null): Promise<Record<string, SweepRowReport> | null> => {
    if (row === null || !recordsRowReports(row) || value.notPostedReason !== 'noPost') return null
    const folder = options.config().reportsDir.replace(/\/$/, '')
    const reports: Record<string, SweepRowReport> = {}
    const digested = carriesReportDigests(value)
    if (!digested && reviewed === null) return reports
    for (const entry of value.rows) {
      if (!isObject(entry)) continue
      const { number, posted, report, reused, head } = entry
      if (!Number.isInteger(number) || (number as number) <= 0 || posted !== null || report !== `${folder}/${prReportName(number as number)}`) continue
      const now = await steadyRead(expandHome(report, home))
      if (now === null) continue
      // the hash the sweep wrote from its reviewer's return is the proof; a row of such a result without a sound digest has none, and the snapshot never stands in for it
      if (digested && rowReportDigest(entry) !== now.hash) continue
      const seen = digested ? undefined : reviewed?.get(number as number)
      if (!digested && (seen === undefined || now.hash !== seen.hash || now.mtimeMs !== seen.mtimeMs || now.size !== seen.size)) continue
      if (reused !== true) {
        reports[String(number)] = { hash: now.hash, verdict: parseVerdict(now.text), ...(models === null ? {} : { models }) }
        continue
      }
      const kept = typeof head === 'string' && typeof row.repo === 'string' ? earlierRowReport(id, row.repo, number as number, head) : undefined
      // a reused row keeps the earlier sweep's record whole, its models included, since its reviewer ran in that sweep
      if (kept !== undefined && kept.hash === now.hash) reports[String(number)] = kept
    }
    return reports
  }

  // the report a review finished with, recorded by its hash, so Post it can tell it from what a later run wrote to the same name. Only a run has the column, and only a review posts; a sweep records its rows' reports instead. A hermes child has no sandbox and may write a key into the report its result names, so for a hermes run that report is cleared of every key first and the hash is that of the cleared text
  const finishedReport = async (value: RunResultJson, id: number, secrets: readonly string[] = [], hermes = false, named: string | null = reportPath(value), row: Partial<Session> | null = null, reviewed: Map<number, ReportSnapshot> | null = null, models: RequestModels | null = null): Promise<SweepChanges> => {
    // the stored path is the redacted one; `named` is the path as the child wrote it, kept in memory for the guarded clearing and never stored, shown, or logged
    const path = hermes ? named : reportPath(value)
    const inside = path !== null && hermes && await inReports(expandHome(path, home))
    // a sweep's summary file is cleared like a review's report, but a sweep has no hash column
    if (hermes) await clearReport(value, id, secrets, named)
    if (store.schema !== null) return value.schema === 'pit-crew/sweep-result@1' ? { rowReports: await sweepRowReports(value, id, row, reviewed, models) } : {}
    if (value.schema !== 'pit-crew/review-result@1') return {}
    // a hermes child has no sandbox and may name any file, so a path outside the reports folder is never opened: it has no hash. A name that held a key is stored as [key], which names no file, so such a report has no hash either
    const text = path === null || (hermes && (!inside || path !== reportPath(value))) ? null : hermes ? await ownText(expandHome(path, home)) : await fs.readFile(expandHome(path, home)).catch(() => null)
    return { reportHash: text === null ? null : reportHash(text) }
  }

  // a single review's report with its ## Findings section rendered from the list its result.json holds (section 8 of DESIGN.md, Structured findings), written back in place only when it is a regular file inside the reports folder and the list is data; answers the flag for prose that appears to state a finding the list leaves out, which changes nothing else
  const renderedReport = async (value: RunResultJson, id: number, named: string | null, secrets: readonly string[], checked: readonly string[]): Promise<string[]> => {
    // the lines the findings check flagged before the run posted, from the report as the run wrote it, then any the report still holds: each once, in a single flag
    const flag = (lines: readonly string[]): string[] => {
      const unique = [...new Set(lines)]
      if (unique.length === 0) return []
      // the flag goes to the server's log at once, as a review in tandem's goes to its log, and to the run's note; a hermes child's text may hold a key
      const words = keyless(unlistedWords('The report', unique), secrets)
      log(`${noun} ${id}: ${words}`)
      return [words]
    }
    if (value.schema !== 'pit-crew/review-result@1' || named === null || structuredFindingsProblem(value.findings) !== null) return flag(checked)
    const path = expandHome(named, home)
    if (!await inReports(path)) return flag(checked)
    const findings = value.findings as StructuredFinding[]
    try {
      const text = await fs.readFile(path)
      if (text === null) return flag(checked)
      const rendered = withRenderedFindings(text, findings)
      if (rendered !== text) await fs.replaceFile(path, rendered)
      return flag([...checked, ...unlistedFindings(text, findings)])
    } catch (error) {
      // an error from the filesystem names the path, which a hermes child may have put a key in
      log(`${noun} ${id}: cannot render the report's findings from its list: ${keyless(messageOf(error), secrets)}`)
      return [...flag(checked), 'the report\'s ## Findings section could not be rendered from its findings list, so the report is as the review wrote it']
    }
  }

  // the lines of prose a single review's findings check flagged, from its record, when the record is readable and is of the report the result names: the check scanned the report as the run wrote it, before rendering removed any finding stated only in the old ## Findings section, so these reach the run's note though the report no longer holds them
  const checkedIgnored = async (entry: Live, named: string | null): Promise<string[]> => {
    if (named === null) return []
    const text = await ownText(join(entry.dir, findingsCheckFile))
    if (text === null) return []
    try {
      const record = JSON.parse(text) as Partial<FindingsCheckRecord>
      if (record.schema !== findingsCheckSchema || record.report !== resolve(expandHome(named, home)) || !Array.isArray(record.ignored)) return []
      return record.ignored.filter((line): line is string => typeof line === 'string').map((line) => line.length > 121 ? `${line.slice(0, 120)}…` : line)
    } catch {
      return []
    }
  }

  // why a single review's landed post was not of what its findings check passed, or null: the check's record must be there, list exactly the findings the result lists, and hold the hash of the report the result names as it stands now. A run started before the launcher wrote the check script, which no check could cover, is not judged by it
  const postCheckProblem = async (value: RunResultJson, entry: Live, named: string | null): Promise<string | null> => {
    if (value.schema !== 'pit-crew/review-result@1' || value.posted === null) return null
    if (!await fs.exists(join(entry.dir, findingsCheckScript)).catch(() => false)) return null
    const why = (words: string): string => `it posted a report its findings check did not cover: ${words}, so what was posted may not be the checked findings`
    const text = await ownText(join(entry.dir, findingsCheckFile))
    if (text === null) return why('it ran no passing findings check')
    let record: Partial<FindingsCheckRecord>
    try {
      record = JSON.parse(text) as Partial<FindingsCheckRecord>
    } catch {
      return why(`${findingsCheckFile} cannot be read`)
    }
    if (record.schema !== findingsCheckSchema || typeof record.sha256 !== 'string' || typeof record.report !== 'string') return why(`${findingsCheckFile} is not a findings check's record`)
    if (JSON.stringify(record.findings) !== JSON.stringify(value.findings)) return why('the check passed other findings than its result.json lists')
    if (named === null || resolve(expandHome(named, home)) !== record.report) return why('the check passed another report than its result.json names')
    const report = await fs.readFile(record.report).catch(() => null)
    if (report === null || sha256Of(report) !== record.sha256) return why('the report changed after the check passed')
    return null
  }

  // what a review in tandem's conductor left for the owner to see: each finding set aside and each prose flag, from its conductor.json; none from one written before it kept them
  const conductedAdvisories = async (entry: Live): Promise<string[]> => {
    const text = await ownText(join(entry.dir, 'conductor.json'))
    if (text === null) return []
    try {
      const record = JSON.parse(text) as Partial<ConductorRecord>
      return Array.isArray(record.advisories) ? record.advisories.filter((line): line is string => typeof line === 'string') : []
    } catch {
      return []
    }
  }

  // unproved: why a recovered run whose live pid no lookup could prove is let go, which it fails with whatever its files say
  const settle = (entry: Live, exit: Exit | null, restarted: boolean, unproved?: string): Promise<T | null> => tracked(settleNow(entry, exit, restarted, unproved))

  const settleNow = async (entry: Live, exit: Exit | null, restarted: boolean, unproved?: string): Promise<T | null> => {
    if (entry.settling || closed) return null
    entry.settling = true
    clear(entry)
    await pumpOf(entry)
    // a server that closed while the run's last output was read leaves the run recorded as running, for recovery to find gone and settle from its result.json: a read that ends after the close takes in nothing, so a judgment made here could miss what the run last wrote. A settle past this point finishes, and close waits for it
    if (closed) return null
    const secrets = entry.row.runner === 'hermes' ? await hermesSecrets(entry.id, true) : []
    const text = await ownText(join(entry.dir, 'result.json'))
    // a hermes child may write a key into any field of a valid result, so the result is cleared of every whole key, in the text and then in every string of what was parsed, before anything judges, stores, shows, or logs it
    // the path the child wrote, before any key in it is replaced: held for the guarded clearing of the report alone
    const written = text === null ? null : rawReportPath(text)
    let parsed = text === null ? null : clearedResult(parseResult(replaceKeys(text, secrets)), secrets)
    // a launch of one kind takes only its own kind of result: a review's result in a sweep's folder is no result
    if (parsed?.ok === true && store.schema !== null && parsed.value.schema !== store.schema) {
      parsed = { ok: false, error: `result.json: expected ${store.schema}, found ${parsed.value.schema}` }
    }
    // a run takes only the result of its own command and of its own PR: an update's result in a review's folder, or one about another PR, is no result
    let started: Partial<Run> | null
    try {
      started = store.get(entry.id) as Partial<Run> | null
    } catch (error) {
      // a read the database refuses never keeps the run from ending: it is judged on its row as it was watched
      log(`${noun} ${entry.id}: cannot read its row to settle it, so it settles on the row it was watched with: ${messageOf(error)}`)
      started = entry.row as Partial<Run>
    }
    if (parsed?.ok === true && store.schema === null && started?.command !== undefined) {
      const found = parsed.value
      const wrong = found.schema === 'pit-crew/sweep-result@1' ? 'result.json is a sweep result, not the result of a run' : found.command !== started.command ? `result.json is for command ${found.command}, not ${started.command}` : found.target === null ? null : targetMismatch(started as T, null, found)
      if (wrong !== null) parsed = { ok: false, error: wrong }
    }
    let reportExists: boolean | null = null
    let uncheckedPost: string | null = null
    let finished: SweepChanges = {}
    // what the owner must see though it changes no outcome: a finding set aside, or prose that appears to state a finding the list does not hold
    const advisories: string[] = []
    // any status: a blocked post leaves a finished review whose worker may have stopped to ask or failed over it. A run let go unproved records nothing from its result, which its process may still be writing
    if (parsed?.ok === true && unproved === undefined) {
      const path = reportPath(parsed.value)
      const hermes = entry.row.runner === 'hermes'
      const named = hermes ? written ?? path : path
      if (named !== null) reportExists = await fs.exists(expandHome(named, home)).catch(() => false)
      // a single review's report has its ## Findings section rendered from its findings list before it is hashed and stored, so the report is the list; a review in tandem's conductor rendered its own
      // a hermes child may have named a file whose name held a key, which is never opened here, as it is never hashed
      const renderable = !hermes || named === path
      const single = store.schema === null && started?.command === 'review-pr' && started.args !== undefined && !isTandemRun(started.args)
      // read before Pit View renders the report itself, so the report is judged as the run left it
      // a result that names no report that exists fails as noReport, which says more
      if (single && reportExists === true) uncheckedPost = await postCheckProblem(parsed.value, entry, named)
      if (renderable && reportExists === true && single) advisories.push(...await renderedReport(parsed.value, entry.id, named, secrets, await checkedIgnored(entry, named)))
      // a sweep this server did not watch from its launch to its end has no snapshot to go by; a result whose rows carry report digests needs none
      finished = await finishedReport(parsed.value, entry.id, secrets, hermes, named, started as Partial<Session> | null, restarted || entry.child === null ? null : entry.reviewed, entry.models)
    }
    const lastEvent = await hermesTail(entry, parsed, secrets)
    // a process that may still run may still write its files, so a rewrite now could lose what it appends or leave it writing to a file no longer in the folder: a run let go unproved is cleared once its process is known to be gone (clearWhenGone)
    if (unproved === undefined) await clearLogs(entry, secrets)
    const judgeInput: JudgeInput = {
      stopped: entry.stopping,
      restarted,
      ...(unproved === undefined ? {} : { unproved }),
      exit,
      parsed,
      reportExists,
      denials: entry.stream.denials,
      postDenied: entry.stream.deniedPosts?.every((pr) => pr === (started as Partial<Run> | undefined)?.number) ?? false,
      mayPost: started?.command !== undefined && started.args !== undefined && mayPost(started.command, started.args),
      unattended: started?.origin === 'auto' && started.args !== undefined && isTandemRun(started.args),
      uncheckedPost,
      lastEvent,
      providerFailure: entry.stream.providerFailure,
    }
    let judgement = judge(judgeInput)
    // the end-of-run decision point (section 18 of DESIGN.md): with a decision model set, a run judged done or needsInput from its result goes through the gate on the end of its output, after its logs are cleared of every key. In shadow both the decision model and the Haiku check answer and Haiku's answer is used; with shadow off a confident model answer is used and an unconfident or failed one falls through to the Haiku check. A gate that fails leaves the judgement as it was
    const decide = asksEndOfRun(judgement) ? options.decide?.() : undefined
    if (decide !== undefined) {
      const tail = ((await ownText(join(entry.dir, 'stream.jsonl'))) ?? '').slice(-3000) + ((await ownText(join(entry.dir, 'stderr.log'))) ?? '').slice(-1000)
      const subject = `${started?.repo ?? entry.row.repo}${started?.number === undefined ? '' : `#${started.number}`} ${started?.command ?? entry.row.command} ${noun} ${entry.id}`
      const judged = judgement
      const check: Check = options.decisionCheck ?? (async () => null)
      judgement = await decideEndOfRun({ decide, check, subject, tail, judgement: judged, rejudge: (value) => judge({ ...judgeInput, parsed: { ok: true, value } }) }).catch((error: unknown) => {
        log(`${noun} ${entry.id}: the decision model's end-of-run check failed, so its judgement stands: ${messageOf(error)}`)
        return judged
      })
    }
    // a review in tandem records each role as it ended, on its row and in request.json; one let go unproved may still be running its roles, so it records none
    const conducted = unproved === undefined && store.schema === null && store.recordsModels && started?.command === 'review-pr' && started.args !== undefined && isTandemRun(started.args) ? await conductedModels(entry) : null
    if (unproved === undefined && store.schema === null && started?.command === 'review-pr' && started.args !== undefined && isTandemRun(started.args)) advisories.push(...await conductedAdvisories(entry))
    if (conducted !== null) {
      // a request.json that holds no record is left as it is, and the row alone takes the outcomes
      const requestRecord = await readRequest(entry.dir)
      if (requestRecord !== null) await writeRequest(entry.id, entry.dir, { ...requestRecord, models: conducted })
    }
    // from when a scheduled run's outcome is recorded as done or stopped, its resume command names the clone, whether or not its worktree then goes
    const leaving = (judgement.status === 'done' || judgement.status === 'stopped') && started?.origin === 'auto' && started.worktree !== null
    const resume = leaving ? await cloneResume(started as unknown as T).catch((error: unknown): RunChanges => {
      log(`${noun} ${entry.id}: cannot write a resume command for the clone: ${messageOf(error)}`)
      return {}
    }) : {}
    // the launch warning stays on a run that ends without a note of its own, from memory or, after a restart, from its row; a copy that changed while it ran adds a stale-copy warning to its row. Read before live.delete so nothing awaits between leaving live and end() recording the settled status
    const recorded = (started as Partial<Session> | null)?.keyWarnings ?? []
    const stale = entry.row.runner === 'hermes' ? await staleCopyOf(entry.id) : null
    const keyWarnings = stale === null ? {} : { keyWarnings: [...recorded.filter((one) => one.kind !== 'staleCopy'), stale] }
    // a session id or step note stored before the launch keys were found, which holds one of the keys the settle clears with, is cleared on the row when the run settles
    const storedSession = (started as Partial<Session> | null)?.sessionId ?? null
    const keySession = entry.row.runner === 'hermes' && storedSession !== null && holdsKey(storedSession, secrets) ? { sessionId: null, resume: null } : {}
    const currentSteps = (started as Partial<Session> | null)?.steps ?? null
    const clearedSteps = entry.row.runner === 'hermes' && currentSteps !== null && secrets.length > 0
      ? withStepNotes(currentSteps, (note) => replaceKeys(note, secrets))
      : null
    const keySteps = clearedSteps !== null && JSON.stringify(clearedSteps) !== JSON.stringify(currentSteps) ? { steps: clearedSteps } : {}
    const launchNote = warnings.get(entry.id) ?? recorded.find((one) => one.kind === 'keyMismatch')?.text ?? null
    live.delete(entry.id)
    if (entry.stdinOpen && entry.child?.stdin != null) entry.child.stdin.end()
    entry.stdinOpen = false
    // what the settle still owes a run let go unproved is on its row in the same write as its outcome, so no restart finds the one without the other
    const owed: UnprovedExit | null = unproved === undefined || entry.pid === null || entry.pidStartedAt === null ? null : { pid: entry.pid, startedAt: entry.pidStartedAt }
    // the process has ended, or is let go, so the run ends here even when the database refuses the write: whoever awaits it is woken and its slot is freed
    const run = end((started ?? { id: entry.id }) as unknown as T, { ...judgement, note: withAdvisory(judgement.note ?? launchNote, advisoryNote(advisories)), ...finished, ...resume, ...keySession, ...keySteps, ...keyWarnings, ...(conducted === null ? {} : { models: conducted }), ...(owed === null ? {} : { unprovedExit: owed }), finishedAt: now() }, `settled as ${judgement.status}`)
    warnings.delete(entry.id)
    // a run let go unproved keeps its launch keys, and their holder, until its files are cleared with them
    const keyed = { id: entry.id, runner: entry.row.runner, command: started?.command ?? entry.row.command, args: started?.args ?? entry.row.args }
    if (owed === null) forgetKeys(keyed)
    else clearWhenGone(keyed, entry.dir, owed, watchedPollMs)
    log(`${noun} ${run.id} (${run.command} ${run.args.join(' ')}) ${run.status}${run.note === null ? '' : `: ${run.note}`}`)
    // a review or a sweep that ended, however it ended, frees its slot for the next in line
    if (entry.slot !== null) line.admit()
    if (options.onSettled !== undefined) await options.onSettled(run).catch((error: unknown) => log(`${noun} ${run.id}: cannot hand its ending on: ${messageOf(error)}`))
    return run
  }

  // the launch keys of a run whose files are cleared are held no longer: the holder forgets them now, and a holder that does not answer ends by itself after its grace
  const forgetKeys = (run: Pick<Session, 'id' | 'runner' | 'command' | 'args'>): void => {
    heldKeys.delete(run.id)
    askedHolder.delete(run.id)
    gaveUpHolder.delete(run.id)
    noHolder.delete(run.id)
    if ((run.runner !== 'hermes' && !(run.command === 'review-pr' && isTandemRun(run.args))) || options.keyHolder === undefined) return
    const holder = options.keyHolder
    const name = holderName(run.id)
    const handed = holding.get(run.id) ?? Promise.resolve()
    holding.delete(run.id)
    void tracked(handed.then(() => holder.release(name)).catch(() => undefined))
  }

  // the two copies of Pit View's OpenRouter key, read from their files and held only while the caller needs them: openrouter.json and the .env of the Hermes profile the config names. Only read; nothing here or after it writes either
  const readKeys = async (): Promise<{ file: KeyRead, env: KeyRead, shown: { file: string, env: string } }> => {
    const keyFile = options.openRouterKeyFile
    const envFile = profileEnvPath(home, options.config().agent.hermesProfile ?? defaultHermesProfile)
    const shown = { file: keyFile === undefined ? '~/.config/pit-view/openrouter.json' : tildePath(keyFile, home), env: tildePath(envFile, home) }
    const file: KeyRead = keyFile === undefined ? { missing: true } : await readOpenRouterKey(keyFile, shown.file).catch((): KeyRead => ({ missing: true }))
    const env = await readProfileEnvKey(envFile, shown.env).catch((): KeyRead => ({ missing: true }))
    return { file, env, shown }
  }

  // every key a hermes run's end clears: those read at its launch, and those in the two files now when they are readable; patient when the run settles, so a holder not yet listening is waited for
  const hermesSecrets = async (id: number, patient = false): Promise<string[]> => {
    const { file, env } = await readKeys()
    const launch = await launchKeysOf(id, patient)
    return [...new Set([launch?.file ?? null, launch?.env ?? null, ...[file, env].map((read) => 'key' in read ? read.key : null)].filter((key) => key !== null))]
  }

  // the keys a hermes run was launched with: held in memory since its launch, or, for a run found again after a restart, asked of the holder its launch left them with; null when neither has them yet. A failed ask is never final while the run is read: it is asked again at most once per holderRetryMs, and a settle asks patiently, every holderRetryPauseMs for up to holderWaitMs, before it clears with the keys the files hold alone
  const launchKeysOf = async (id: number, patient = false): Promise<HeldKeys | null> => {
    const held = heldKeys.get(id)
    if (held !== undefined) return held
    const holder = options.keyHolder
    if (holder === undefined || noHolder.has(id) || gaveUpHolder.has(id)) return null
    const ask = async (): Promise<HeldKeys | null> => {
      askedHolder.set(id, clock.now())
      const fetched = await holder.fetch(holderName(id)).catch(() => null)
      if (fetched !== null) heldKeys.set(id, fetched)
      return fetched
    }
    if (!patient) {
      const last = askedHolder.get(id)
      return last !== undefined && clock.now() - last < holderRetryMs ? null : await ask()
    }
    for (let waited = 0; ; waited += holderRetryPauseMs) {
      const fetched = await ask()
      if (fetched !== null) return fetched
      if (closed || waited >= holderWaitMs) break
      await new Promise<void>((resume) => timers.set(resume, holderRetryPauseMs))
    }
    gaveUpHolder.add(id)
    return null
  }

  // the stale-copy warning: a copy of the key whose file holds, when the run settles, another key than it held at the launch, or none, so the copy the run started with is stale. Only a launch whose keys are known is compared, and a file that cannot be read now is left out, since it shows no change. Names the files and the first 8 hex characters of each key's hash, never a key
  const staleCopyOf = async (id: number): Promise<KeyWarning | null> => {
    const launch = await launchKeysOf(id)
    if (launch === null) return null
    const read = await readKeys()
    const prefix = (key: string | null): string => key === null ? 'none' : keyPrefix(key)
    const changes = (['file', 'env'] as const).flatMap((side) => {
      const now = read[side]
      if ('problem' in now) return []
      const key = 'key' in now ? now.key : null
      return key === launch[side] ? [] : [`the OpenRouter key in ${read.shown[side]} changed while it ran, from ${prefix(launch[side])} to ${prefix(key)}`]
    })
    return changes.length === 0 ? null : { kind: 'staleCopy', text: `warning: ${changes.join(', and ')}; the copy this ${noun} started with is stale` }
  }

  // the last stream event as a failure note shows it, cut to its first 300 characters after every known key is taken out of it; a hermes run that ended with no valid result also keeps the tail of what it printed on stderr, since Hermes says there why it stopped, with every key taken out of the whole text first and any start of a key at its very end dropped
  const hermesTail = async (entry: Live, parsed: Parsed<RunResultJson> | null, secrets: readonly string[]): Promise<string | null> => {
    const event = shownEvent(entry.stream.lastEvent, secrets)
    if (entry.row.runner !== 'hermes' || parsed?.ok === true) return event
    const stderr = await fs.readFrom(join(entry.dir, 'stderr.log'), 0).catch(() => Buffer.alloc(0))
    // the whole stderr text is redacted before it is cut, so a cut never leaves part of a key that no longer matches it
    const tail = withoutKeys(stderr.toString('utf8'), secrets).trim().replace(/\s*\n\s*/g, ' | ').slice(-hermesTailLength)
    return `${event ?? 'none'}${tail === '' ? '' : `; stderr: ${tail}`}`
  }

  // the child writes its output straight into stderr.log and stream.jsonl, so a key it printed is in them as it was printed. When the run settles each is rewritten in place with every key replaced by [key] (a whole text, so a key split across two writes is found); a file that cannot be rewritten is replaced by a one-line notice, and one that cannot even be written is removed, so no key stays on disk
  const clearLogs = async (entry: Pick<Live, 'dir' | 'id'>, secrets: readonly string[], names: readonly string[] = ['stderr.log', 'stream.jsonl', 'result.json', 'events.jsonl']): Promise<void> => {
    for (const name of names) await clearPath(join(entry.dir, name), name, entry.id, secrets)
  }

  // the text of a file in a run's folder, or the report, null when it is absent, a link, a file with more than one link, or unreadable: a link the child planted is never followed
  const ownText = async (path: string): Promise<string | null> => {
    const read = await fs.readOwn(path).catch((): OwnRead => ({ kind: 'absent' }))
    return read.kind === 'file' ? read.text : null
  }

  // error text from the filesystem names the path it failed on, and the child may have put a key in that name, so every message written about a child's file has each known key replaced by [key] first
  const keyless = (text: string, secrets: readonly string[]): string => replaceKeys(text, secrets)

  // a path the child may have made a link, or a link to a file outside, taken out of the way: the entry itself is removed, which never touches what it leads to, and a notice is made in its place as a new file. Each step that fails is logged once and not tried again
  const replaceEntry = async (path: string, name: string, id: number, secrets: readonly string[]): Promise<void> => {
    try {
      await fs.rm(path)
    } catch (failure) {
      log(`${noun} ${id}: cannot remove ${name}: ${keyless(messageOf(failure), secrets)}`)
      return
    }
    await fs.createFile(path, keyNotice).catch((failure: unknown) => log(`${noun} ${id}: cannot write a notice in place of ${name}: ${keyless(messageOf(failure), secrets)}`))
  }

  // one file rewritten in place with every whole key replaced, by the rule above; an absent file is left alone. A file that is a link, is not a regular file, or has more than one link is never read or written through: it is replaced by a notice. A rewrite that fails removes the entry first and then makes the notice exclusively, so nothing is written through an existing path
  const clearPath = async (path: string, name: string, id: number, secrets: readonly string[], atEnd = true): Promise<void> => {
    if (secrets.length === 0) return
    try {
      const read = await fs.readOwn(path)
      if (read.kind === 'absent') return
      if (read.kind === 'unsafe') {
        log(`${noun} ${id}: ${name} is a link or has more than one link, so it is replaced without being read`)
        await replaceEntry(path, name, id, secrets)
        return
      }
      const kept = withoutKeys(read.text, secrets, atEnd)
      if (kept !== read.text) await fs.replaceFile(path, kept)
    } catch (error) {
      log(`${noun} ${id}: cannot take a key out of ${name}, so it is replaced: ${keyless(messageOf(error), secrets)}`)
      await replaceEntry(path, name, id, secrets)
    }
  }

  // runs let go unproved whose process may still run, by id: the process each waits on, and the timer of its next check. The row's unprovedExit says the same across a restart
  const lingering = new Map<number, { owed: UnprovedExit, timer: unknown }>()

  // a run let go unproved, whatever its runner, is checked at the poll of a watched folder until its process is known to be gone: nothing holds the pid, or another start time does. Only then are its files, a tandem review's parts among them, and the report its result names cleared of every key as a settle clears them, and only then does its row stop refusing Re-read result. A server that closes first leaves the row as it is, for the next start to go on from
  const clearWhenGone = (run: Pick<Session, 'id' | 'runner' | 'command' | 'args'>, dir: string, owed: UnprovedExit, firstMs: number): void => {
    const { id } = run
    const wait = (ms: number): void => {
      if (!closed) lingering.set(id, { owed, timer: timers.set(() => void tracked(check()), ms) })
    }
    const clearFiles = async (): Promise<void> => {
      const tandem = store.schema === null && run.command === 'review-pr' && isTandemRun(run.args)
      // the settle may have waited for the holder in vain while its process ran, so it is asked once more
      gaveUpHolder.delete(id)
      if (run.runner === 'hermes') {
        const secrets = await hermesSecrets(id, true)
        // a close during the wait for the holder may have cut it short, so nothing is cleared with fewer keys than the next start may learn
        if (closed) return
        const text = await ownText(join(dir, 'result.json'))
        // the path as the child wrote it, read before the clearing replaces any key in it
        const written = rawReportPath(text)
        await clearLogs({ dir, id }, secrets)
        const parsed = text === null ? null : clearedResult(parseResult(replaceKeys(text, secrets)), secrets)
        if (parsed?.ok === true) await clearReport(parsed.value, id, secrets, written ?? reportPath(parsed.value))
      }
      if (tandem && !closed) await conductedModels({ dir, id })
    }
    const check = async (): Promise<void> => {
      if (closed) return
      try {
        if (await holderOf(owed.pid, owed.startedAt) !== 'gone') return wait(watchedPollMs)
        if (closed) return
        await clearFiles()
        if (closed) return
        // off the row last, so a clearing cut short is done again
        store.update(id, { unprovedExit: null })
      } catch (error) {
        log(`${noun} ${id}: pid ${owed.pid} has gone, but its files are not yet settled, so this is tried again: ${messageOf(error)}`)
        return wait(watchedPollMs)
      }
      lingering.delete(id)
      forgetKeys(run)
      log(`${noun} ${id}: pid ${owed.pid} has gone, so its files are final and may be read again`)
    }
    log(`${noun} ${id}: its files are left as they are, and it cannot be read again, until pid ${owed.pid} is known to be gone`)
    wait(firstMs)
  }

  // a recovered run whose live pid never answered a lookup is let go with nothing signaled: it fails as serverRestarted whatever its files say, since a result.json it wrote proves no exit, and a Stop asked meanwhile, which sent nothing, does not make it stopped
  const settleUnproved = (entry: Live): void => {
    const detail = `the start time of live pid ${entry.pid} could not be read in ${entry.unproved} tries after the restart, so whether it is still this ${noun} is unknown; it was sent no signal and is no longer watched`
    void settle(entry, null, true, detail).catch((error: unknown) => log(`${noun} ${entry.id}: cannot settle: ${messageOf(error)}`))
  }

  // a process that proved gone, with no exit seen, ends the run the way an observed exit does
  const settleGone = (entry: Live): void => {
    void settle(entry, null, false).catch((error: unknown) => log(`${noun} ${entry.id}: cannot settle: ${messageOf(error)}`))
  }

  // a run is read on every change in its folder and on a timer; one without a child handle (a recovered run) also has its pid's holder checked on that timer, and a lookup that fails only waits for the next tick, unless none has answered since the restart found the run and the tries have run out. A child's own exit settles it, so its pid is not consulted here. A tick under way at the close is waited for and arms no other, since the timer is armed again only while the engine is open, with nothing awaited between that reading and the arming
  const poll = (entry: Live, ms: number): void => {
    entry.timer = timers.set(() => {
      entry.timer = null
      if (entry.settling || closed) return
      // a child whose end no listener heard is read for it here, and settles through its exit
      entry.child?.ended?.()
      void tracked(pumpOf(entry).then(async () => {
        if (entry.settling || closed) return
        const holder = entry.child === null ? await pidHolder(entry) : 'ours'
        if (entry.settling || closed) return
        if (holder === 'gone') settleGone(entry)
        else if (holder === 'unknown' && entry.unproved !== null && ++entry.unproved >= unprovedLookups) settleUnproved(entry)
        else poll(entry, ms)
      }))
    }, ms)
  }

  // a launched review holds the slot it was admitted with; a recovered one's is read from the cache
  const watchRun = (run: T, dir: string, child: SpawnedProcess | null, stdinOpen: boolean, spec: LaunchSpec | null, slot: ReviewSlot | null, models: RequestModels | null = null): Live => {
    const entry: Live = {
      id: run.id,
      row: run,
      slot,
      dir,
      spec,
      child,
      pid: run.pid,
      pidStartedAt: run.pidStartedAt,
      exited: false,
      offsets: { events: 0, stream: 0 },
      steps: emptySteps(),
      reviewed: null,
      models,
      stream: emptyStream(),
      stdinOpen,
      watcher: null,
      timer: null,
      killTimer: null,
      pump: Promise.resolve(),
      stopping: false,
      settling: false,
      unproved: null,
    }
    // counted, within Stop's reach, and settled by its exit before anything else is set up
    live.set(run.id, entry)
    if (child !== null) {
      void child.exited.then((exit) => {
        // marked whether or not the settle takes effect, since a server shutting down settles nothing and the pid is free all the same
        entry.exited = true
        return settle(entry, exit, false)
      }).catch((error: unknown) => log(`${noun} ${run.id}: cannot settle: ${messageOf(error)}`))
    }
    try {
      entry.watcher = fs.watch(dir, () => {
        if (!entry.settling) void pumpOf(entry)
      })
    } catch (error) {
      log(`${noun} ${run.id}: cannot watch ${tildePath(dir, home)}, polling instead: ${messageOf(error)}`)
    }
    poll(entry, entry.watcher === null ? pollMs : watchedPollMs)
    void pumpOf(entry)
    return entry
  }

  // a pruned run's folder goes with its row, and nothing outside the runs folder is ever removed. A closed engine prunes nothing: the next start's first launch does it
  const prune = async (): Promise<void> => {
    if (closed) return
    let pruned: T[]
    try {
      pruned = store.prune()
    } catch (error) {
      // a prune the database refuses is tried again after the next start; the start itself stands
      log(`cannot prune old ${store.folder}: ${messageOf(error)}`)
      return
    }
    if (pruned.length > 0 && !closed) options.onPruned?.(pruned)
    for (const gone of pruned) {
      const dir = resolve(expandHome(gone.dir, home))
      if (!dir.startsWith(`${runsDir}${sep}`)) {
        log(`${noun} ${gone.id}: not removing ${gone.dir}, which is outside the ${store.folder} folder`)
        continue
      }
      await fs.rm(dir).catch((error: unknown) => log(`${noun} ${gone.id}: cannot remove ${gone.dir}: ${messageOf(error)}`))
    }
  }

  // the owner's answer to a run that stopped to ask (section 15 of DESIGN.md, Answers): it resumes that very run's session, on its runner and model, as a re-review resumes the latest, and starts a new session with the answer when that one cannot be continued
  const answerPlan = async (request: StartRequest, { runId, words }: { runId: number, words: string }, config: Config, posting: boolean): Promise<StartRequest> => {
    const earlier = options.cache.getRun(runId)
    if (earlier === null || earlier.repo !== request.repo || earlier.number !== request.number || earlier.status !== 'needsInput') throw new LaunchError('unknownRun', `run ${runId} no longer waits for an answer`)
    // a conductor has no session to tell, so a review in tandem has its answer in its instructions alone
    const fresh = (reason: string): StartRequest => ({ ...request, session: { start: { mode: 'fresh', reason, fromRun: earlier.id }, resume: null, fresh: null, words } })
    if (inTandem(earlier.args)) return fresh('the review that asked ran in tandem, whose session is never resumed')
    if (earlier.sessionId === null || earlier.resume === null) return fresh('the run that asked left no session')
    const target = resumeTarget(earlier, config, earlier.runner === 'hermes' ? await (options.hermes?.() ?? Promise.resolve(hermesUnread)) : hermesUnread, false)
    if ('unavailable' in target) return fresh(`the runner or model that asked is unavailable: ${target.unavailable}`)
    const file = await (options.sessionFile?.(earlier.runner, earlier) ?? Promise.resolve(null)).catch(() => null)
    if (file === null) return fresh('session file not found')
    if (file.bytes > resumeLimitBytes(config)) return fresh('session too large to resume')
    const { model: _model, choice: _choice, ...rest } = request
    return {
      ...rest,
      runner: target.runner,
      ...(target.runner === 'hermes' && target.id !== null ? { model: target.id } : {}),
      choice: { source: 'resumed', notice: null, id: target.id, provider: target.provider, model: target.model },
      session: {
        start: { mode: 'resumed', fromRun: earlier.id, fromSession: earlier.sessionId, runner: target.runner, model: target.model, baseCostUsd: runningTotalOf(earlier) },
        resume: { sessionId: earlier.sessionId, commit: null },
        fresh: { request: fresh('resume command failed to start'), posting },
        words,
      },
    }
  }

  // a review-pr start's session (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session): it resumes the PR's latest review session, on that session's runner and model, unless the owner chose a fresh one, the session file is gone or too large, or that runner or model cannot run now; each of those starts fresh, exactly as a first review does, and says why. A start with no earlier session is left as it was asked, and records that it started fresh with no earlier review session. The request it returns carries the plan, and never the owner's choice, which is read here alone
  const sessionPlan = async (asked: StartRequest, config: Config, posting: boolean, exclude: number | null = null): Promise<StartRequest> => {
    const { freshSession, session: _, answers, ...request } = asked
    if (answers !== undefined) return answerPlan(request, answers, config, posting)
    if (store.folder !== 'runs' || request.command !== 'review-pr' || request.number === undefined) return request
    const fresh = (reason: string, fromRun: number | null): StartRequest => ({ ...request, session: { start: { mode: 'fresh', reason, fromRun }, resume: null, fresh: null } })
    const earlier = earlierSessionOf(options.cache.runsFor(request.repo, request.number), exclude)
    if (earlier === null || earlier.sessionId === null) return fresh(freshSession === true ? 'fresh session chosen' : 'no earlier review session', null)
    if (freshSession === true) return fresh('fresh session chosen', earlier.id)
    // a review in tandem never resumes a session: the conductor's reviewers are independent fresh runs, and the session an earlier one left is its consolidator's, so a start in tandem, or one that would carry an earlier run's tandem flag, starts fresh
    if (inTandem(request.args)) return fresh(tandemFresh, earlier.id)
    if (inTandem(earlier.args)) return fresh('the earlier review ran in tandem, whose session is never resumed', earlier.id)
    const target = resumeTarget(earlier, config, earlier.runner === 'hermes' ? await (options.hermes?.() ?? Promise.resolve(hermesUnread)) : hermesUnread, false)
    if ('unavailable' in target) return fresh(`earlier runner or model unavailable: ${target.unavailable}`, earlier.id)
    const file = await (options.sessionFile?.(earlier.runner, earlier) ?? Promise.resolve(null)).catch(() => null)
    if (file === null) return fresh('session file not found', earlier.id)
    if (file.bytes > resumeLimitBytes(config)) return fresh('session too large to resume', earlier.id)
    const { model: _model, choice: _choice, ...rest } = request
    const reviewed = (earlier.result as { reviewed?: { sha?: unknown } | null } | null)?.reviewed?.sha
    return {
      ...rest,
      args: resumedArgs(request.args, earlier.args, target.runner),
      runner: target.runner,
      ...(target.runner === 'hermes' && target.id !== null ? { model: target.id } : {}),
      choice: { source: 'resumed', notice: null, id: target.id, provider: target.provider, model: target.model },
      session: {
        start: { mode: 'resumed', fromRun: earlier.id, fromSession: earlier.sessionId, runner: target.runner, model: target.model, baseCostUsd: runningTotalOf(earlier) },
        resume: { sessionId: earlier.sessionId, commit: typeof reviewed === 'string' && reviewed !== '' ? reviewed : earlier.headOid },
        fresh: { request: fresh(`resume command failed to start`, earlier.id), posting },
      },
    }
  }

  const newRow = (request: StartRequest, config: Config, cwd: string, status: 'running' | 'queued', scheduled: ScheduledFields | null = null, jumped = false): T => {
    // every new row is made here, so a start that passed its first test before a post or external hold began is refused where it would make its row
    const held = postHeld(request) ?? heldReason(request)
    if (held !== null) throw new LaunchError('busy', held)
    const runner = request.runner ?? config.agent.runner
    // a session resumed under its own id is known before the start, on either provider; a new or a forked one is Pit View's to name on Claude alone
    const sessionId = request.context?.session?.fork === false ? request.context.session.id : runner === 'claude' ? options.newSessionId() : null
    const sessionStart = request.session?.start ?? request.context?.start
    return store.create(request, {
      repo: request.repo,
      command: request.command,
      args: request.args,
      label: request.label,
      runner,
      cwd: tildePath(cwd, home),
      sessionId,
      pid: null,
      pidStartedAt: null,
      startedAt: now(),
      lastStepAt: null,
      step: null,
      stepState: null,
      finishedAt: null,
      status,
      result: null,
      note: null,
      costUsd: null,
      resume: null,
      posting: scheduled?.posting ?? mayPost(request.command, request.args),
      ...(jumped ? { jumped } : {}),
      ...(sessionStart === undefined ? {} : { sessionStart }),
      ...(scheduled === null ? {} : {
        origin: 'auto' as const,
        tick: scheduled.tick,
        reason: scheduled.reason,
        queuedAt: now(),
        ...(scheduled.headOid === null ? {} : { headOid: scheduled.headOid }),
      }),
      ...(scheduled === null && request.head !== undefined && isTandemRun(request.args) ? { headOid: request.head } : {}),
    }, (id) => tildePath(join(runsDir, String(id)), home))
  }

  // the one way request.json is written, before the spawn and after it: whole, through a temp file and a rename, so a reader sees the old file or the new one and never an empty or partial one, and a link the child put at its name is replaced and never written through. A write refused, at once or later, is logged and answered with false rather than thrown, since nothing may throw while a process is not yet watched; onRefused is handed the error, for the write before the spawn, whose refusal fails the start
  const writeRequest = (id: number, dir: string, contents: Record<string, unknown>, onRefused: (error: unknown) => void = () => {}): Promise<boolean> => {
    const refused = (error: unknown): boolean => {
      log(`${noun} ${id}: cannot write request.json: ${messageOf(error)}`)
      onRefused(error)
      return false
    }
    try {
      return fs.writeOwn(join(dir, 'request.json'), `${JSON.stringify(contents, null, 2)}\n`).then(() => true, refused)
    } catch (error) {
      return Promise.resolve(refused(error))
    }
  }

  // the one way request.json is read back: null when it is missing, a link, unreadable, empty, or not one JSON object, so no reader throws over a file the child, or a crash, left broken
  const readRequest = async (dir: string): Promise<Record<string, unknown> | null> => {
    const text = await ownText(join(dir, 'request.json'))
    if (text === null) return null
    try {
      const value: unknown = JSON.parse(text)
      return isObject(value) ? value : null
    } catch {
      return null
    }
  }

  // a launch that no longer fits, or a scheduled one turned off, at the last moment before its spawn: nothing has started, so a stop asked meanwhile ends it here, and otherwise its row reads queued again, since when it first waited, and it stands at the head of the line. A write the database refuses throws, for the launch to fail it. Either way the end of the launch releases its slot and reads the queue again
  const notStarted = (run: T, request: StartRequest, admitted: Admitted, waitingSince: string, why: string): T => {
    const stopAsked = launching.get(run.id) === true
    launching.delete(run.id)
    if (stopAsked) return end(run, { status: 'stopped', finishedAt: now() }, 'stopped before it started')
    const back = store.update(run.id, { status: 'queued', startedAt: waitingSince })
    // a scheduled row waits in its own table, never in the line
    if (back.origin === 'manual') line.putBack(lineEntry(back, request, admitted.viewer))
    log(`${noun} ${run.id}: not started, ${why}; it waits again ${back.origin === 'manual' ? 'at the head of the queue' : 'in its own table'}`)
    changed(back)
    return back
  }

  // the refusal of anything asked to start once the engine has closed
  const closedError = (): Error => new Error('not started: the server has closed')

  // a queued review's row already exists, was announced when it was queued, and was marked running as it left the queue; it starts now, in the folder the checks just confirmed. A launch asked for once the engine has closed is refused and makes no row, no folder, and no process. start refuses before it gets here, and a queued entry never does: close takes the engine's entries out of the line in the same step that closes it, and the line marks one running and calls its launch with nothing awaited between. A launch the close finds before its spawn spawns nothing (launchNow's spawn gate), and one the close finds after it was watched before the close, so close clears its watch with the others
  const launch = (request: StartRequest, config: Config, cwd: string, queued: T | null = null, admitted: Admitted | null = null, queuedSince: string | null = null): Promise<T> => {
    if (closed) return Promise.reject(closedError())
    return tracked(launchNow(request, config, cwd, queued, admitted, queuedSince))
  }

  // a review in tandem's plan and the models it records (section 8 of DESIGN.md, Launching runs, Tandem): its reviewers are the review pair for a start by hand, its primary replaced by the start's own choice, and the Human auto-review pair for a scheduled run, on any runner; the consolidator is its slot's, and the retry the pinned fallback. Every reviewer reviews the commit the run pinned, the PR's head as Pit View last fetched it
  // why a start cannot retry the run it names, or null: it must be the same PR's review in tandem, settled done and degraded, and the PR's head must still be the commit it pinned
  const retryProblem = (request: StartRequest): string | null => {
    if (store.schema !== null || request.command !== 'review-pr' || !isTandemRun(request.args)) return 'Retry is offered only on a review in tandem'
    const earlier = store.get(request.retryOf ?? 0) as Run | null
    if (earlier === null || earlier.repo !== request.repo || earlier.number !== request.number || !isTandemRun(earlier.args)) return `run ${request.retryOf} is not a review in tandem of #${request.number}`
    if (earlier.status !== 'done' || earlier.models?.degraded !== true) return `run ${request.retryOf} is not a degraded review, so it has no failed reviewer to retry`
    if (request.head !== undefined && earlier.headOid !== null && request.head !== earlier.headOid) return `the head of #${request.number} has moved since run ${request.retryOf} reviewed ${earlier.headOid.slice(0, 7)}; start a new review in tandem instead`
    return null
  }

  // what a retry takes from the run it retries, read from that run's conductor.json: its pinned commit; each reviewer slot's own model, the one its first attempt ran on, which a reviewer started again runs on; and each surviving draft with the provenance of the attempt that wrote it (its attempt number, whether it was the pinned fallback, and its model), which the retry records as it is
  type Retry = { commit: string, reviewers: PlanEntry[], reuse: Record<number, Reuse> }
  const retryFrom = async (id: number): Promise<Retry> => {
    const earlier = store.get(id) as Run | null
    const dir = earlier === null ? null : expandHome(earlier.dir, home)
    const text = dir === null ? null : await ownText(join(dir, 'conductor.json'))
    let record: ConductorRecord | null = null
    try {
      record = text === null ? null : JSON.parse(text) as ConductorRecord
    } catch {
      record = null
    }
    if (dir === null || record === null || record.schema !== 'pit-view/conductor@1' || !isFullSha(record.commit)) throw new LaunchError('notRetryable', `run ${id} left no conductor record to retry from`)
    const roles = record.roles
    const slots = [...new Set(roles.filter((role) => role.role === 'reviewer' && role.slot !== null).map((role) => role.slot as number))].sort((a, b) => a - b)
    const reuse: Record<number, Reuse> = {}
    const reviewers = slots.map((slot): PlanEntry => {
      const attempts = roles.filter((role) => role.role === 'reviewer' && role.slot === slot)
      const done = attempts.find((role) => role.outcome === 'done')
      if (done !== undefined) reuse[slot] = { path: join(dir, 'reviewers', `${slot}-${done.attempt}`, 'draft.md'), attempt: done.attempt, fallback: done.fallback, id: done.id, runner: done.runner, provider: done.provider, model: done.model }
      const entry = attempts.find((role) => role.attempt === 1 && !role.fallback) ?? done ?? attempts[0]!
      return { id: entry.id, runner: entry.runner, provider: entry.provider, model: entry.model }
    })
    return { commit: record.commit, reviewers, reuse }
  }

  const tandemLaunch = (run: T, request: StartRequest, spec: LaunchSpec, extra: ExtraInstructions | null, config: Config, retry: Retry | null = null): { plan: TandemPlan, models: RequestModels } => {
    // a retry reviews the commit the review it retries pinned, and only while the PR's head is still that commit
    if (retry !== null && request.head !== undefined && request.head !== retry.commit) throw new LaunchError('notRetryable', `the head of #${request.number} has moved since the review being retried, which pinned ${retry.commit.slice(0, 7)}; start a new review in tandem instead`)
    const commit = retry?.commit ?? (run as unknown as Partial<Run>).headOid ?? request.head ?? null
    if (commit === null || !isFullSha(commit)) throw new LaunchError('tandemPin', `a review in tandem pins the PR's head commit, and Pit View has no head for #${request.number}; refresh, then start it again`)
    const resolved = resolveModels(config.models)
    const [primary, secondary] = run.origin === 'auto' ? resolved.slots.autoReviewHuman : resolved.slots.review
    const chosen = request.choice
    // a start by hand runs its first reviewer on what its confirmation chose: a registry entry, a model no entry lists, or Codex's own default
    const picked: PlanEntry | null = chosen === undefined || run.origin === 'auto' || retry !== null
      ? null
      : resolved.registry.find((entry) => entry.id === chosen.id) ?? { id: chosen.id, runner: chosen.runner ?? request.runner ?? 'claude', provider: chosen.provider, model: chosen.model }
    // and its second on the review pair's secondary as it is at the launch, unless the confirmation picked one for this run, which it runs on exactly as confirmed (its runner, provider, and model as recorded on the start), as the first does, though the registry entry was edited or removed while it waited
    const secondPick = chosen?.secondary?.source === undefined || run.origin === 'auto' || retry !== null ? null : chosen.secondary
    const confirmed: PlanEntry | undefined = secondPick !== null
      ? { id: secondPick.id, runner: secondPick.runner, provider: secondPick.provider, model: secondPick.model }
      : chosen?.secondary === undefined || run.origin === 'auto' ? undefined : resolved.registry.find((entry) => entry.id === chosen.secondary?.id)
    const reviewers = retry?.reviewers ?? [picked ?? primary, confirmed ?? secondary]
    const known = [...resolved.registry, ...builtInRegistry]
    const number = request.number
    const plan = tandemPlan({
      repo: run.repo,
      number,
      commit,
      runDir: spec.runDir,
      report: `~/agents/output/${prReportName(number)}`,
      reportFile: join(home, 'agents', 'output', prReportName(number)),
      // the run's own flags alone decide, whatever runner the consolidator is on: Pit View posts the checked report itself
      posting: mayPost('review-pr', spec.args),
      checkComments: run.args.includes('--check-comments'),
      extraText: extra === null ? null : extraInstructionsText(extra),
      reviewers,
      fallback: resolved.fallback,
      consolidator: resolved.slots.consolidator,
      consolidatorSession: resolved.slots.consolidator.runner === 'claude' ? run.sessionId : null,
      unavailable: (entry) => entry === picked || (secondPick !== null && entry === confirmed) || known.some((candidate) => candidate.id === entry.id && candidate.runner === entry.runner && candidate.model === entry.model) ? null : `${entry.id} is not in the model registry`,
      base: { cwd: spec.cwd, home, claudeModel: spec.claudeModel, reportsDir: spec.reportsDir, worktreesDir: spec.worktreesDir, ...(spec.gitRoots === undefined ? {} : { gitRoots: spec.gitRoots }), hermesProfile: config.agent.hermesProfile ?? defaultHermesProfile },
      env: childEnv(options.env, home, 'review-pr'),
      newSessionId: options.newSessionId,
      invocationOf: (runner, built) => runners[runner].invocation(built),
      settings: conductorSettingsOf(config),
      names: [],
      ...(retry === null ? {} : { reuse: retry.reuse }),
    })
    const roleOf = (launch: TandemPlan['consolidator'], role: 'reviewer' | 'consolidator', slot: number | null): ModelRole => ({ role, id: launch.id, runner: launch.runner, provider: launch.provider, model: launch.model, fallback: false, slot, attempt: 1 })
    const roles = [
      // the first reviewer of a start by hand records the entry its confirmation chose, by the id it was confirmed with (null for a model no registry entry lists), and where it came from
      ...plan.reviewers.map((reviewer) => reviewer.reuse != null
        // a draft a retry reuses is recorded as the attempt that wrote it, on its model
        ? { role: 'reviewer' as const, id: reviewer.reuse.id, runner: reviewer.reuse.runner, provider: reviewer.reuse.provider, model: reviewer.reuse.model, fallback: reviewer.reuse.fallback, slot: reviewer.slot, attempt: reviewer.reuse.attempt }
        : { ...roleOf(reviewer.first, 'reviewer', reviewer.slot), ...(reviewer.slot === 1 && picked !== null && chosen !== undefined ? { id: chosen.id, provider: chosen.provider, choice: chosen.source, notice: chosen.notice } : {}),
          // the second reviewer records where it came from only when the confirmation picked it for this run
          ...(reviewer.slot === 2 && secondPick !== null && secondPick.source !== undefined ? { choice: secondPick.source, notice: null } : {}) }),
      roleOf(plan.consolidator, 'consolidator', null),
    ]
    // the pre-post scan looks for every registry name, the agent settings' models, and every model this run may start, the fallback included
    const names = scanRegistry(resolved, config.agent, { roles: [...roles, ...plan.reviewers.flatMap((reviewer) => reviewer.fallback === null ? [] : [roleOf(reviewer.fallback, 'reviewer', reviewer.slot)])] })
    // the decision model the stall check asks first (section 18 of DESIGN.md): in the plan only when one is set, as the paths to the key and the work store and never the key itself
    const decision = decisionPlanOf(config, options.openRouterKeyFile, options.stateDir)
    return { plan: { ...plan, names, ...(decision === null ? {} : { decision }) }, models: { roles, degraded: false } }
  }

  // a review in tandem's models as it ended, from the conductor's record: each role's every attempt with its outcome, and whether the review ended degraded; null when the conductor left no record it can read. A Hermes child's files are cleared of every key first, as a single Hermes run's are
  const conductedModels = async (entry: Pick<Live, 'dir' | 'id'>): Promise<RunModels | null> => {
    const text = await ownText(join(entry.dir, 'conductor.json'))
    if (text === null) return null
    let record: ConductorRecord
    try {
      record = JSON.parse(text) as ConductorRecord
    } catch {
      return null
    }
    if (record.schema !== 'pit-view/conductor@1' || !Array.isArray(record.roles)) return null
    const roles: RecordedRole[] = record.roles.map((role) => ({ role: role.role, slot: role.slot, attempt: role.attempt, id: role.id, runner: role.runner, provider: role.provider, model: role.model, fallback: role.fallback, outcome: role.outcome }))
    if (roles.some((role) => role.runner === 'hermes')) {
      const secrets = await hermesSecrets(entry.id, true)
      const folders = record.roles.map((role) => role.role === 'consolidator' ? join(entry.dir, 'consolidator') : join(entry.dir, 'reviewers', `${role.slot}-${role.attempt}`))
      for (const folder of new Set(folders)) await clearLogs({ dir: folder, id: entry.id }, secrets, ['stderr.log', 'stream.jsonl', 'result.json', 'events.jsonl', 'draft.md', 'consolidation.json'])
      // the conductor's own files quote a part's prose where it appears to state a finding its list leaves out, so they are cleared too, before the advisories are read from them
      await clearLogs(entry, secrets, ['stream.jsonl', 'events.jsonl', 'conductor.json'])
    }
    return { roles, degraded: record.degraded === true }
  }

  // retry is set only on the fresh start of a resume command that failed to start, whose row a stop may already have been asked of
  const launchNow = async (request: StartRequest, config: Config, cwd: string, queued: T | null, admitted: Admitted | null, queuedSince: string | null, retry = false): Promise<T> => {
    let run = queued ?? newRow(request, config, cwd, 'running', null, admitted?.jump === true)
    const runner = run.runner
    const sessionId = run.sessionId
    if (queued === null) watching(run)
    // a stop asked before a launch that is a retry of this one is kept, so the retry ends it before its spawn
    launching.set(run.id, launching.get(run.id) === true)
    const dir = join(runsDir, String(run.id))
    // a re-review that resumes an earlier session is sent one message naming this run's invocation, on the resume form of its runner's command line (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session)
    const resumed = request.session?.resume ?? null
    const told = request.session?.words ?? null
    const context = request.context ?? null
    // every end of this launch with no process, but for a start the cap sends back: a stop asked meanwhile ends the run as stopped, whatever else kept it from starting. What its context has on record is put right first, so whoever hears of the end reads a record that is true
    const endUnstarted = (changes: SweepChanges, what: string): T => {
      const stopAsked = launching.get(run.id) === true
      launching.delete(run.id)
      try {
        context?.unstarted?.(run)
      } catch (failure) {
        log(`${noun} ${run.id}: cannot record that its context did not start: ${messageOf(failure)}`)
      }
      return end(run, { ...(stopAsked ? { status: 'stopped' } : changes), finishedAt: now(), ...(modelsOnRow ? { models: null } : {}) }, stopAsked ? 'stopped before it started' : what)
    }
    // a context that no longer holds just before the spawn: the row ends here and whoever asked decides what comes next
    const contextGone = (why: string): T => endUnstarted({ status: 'skipped', note: `contextChanged: ${why}` }, 'was not started')
    const runInvocation = (built: LaunchSpec): Invocation => context !== null
      ? contextInvocation(runner, built, context)
      : resumed === null
      ? told === null ? runners[runner].invocation(built) : invocationWithWords(runner, built, told)
      : told !== null
      ? resumeInvocation(runner, built, resumed.sessionId, answeredMessage({ prefix: runner === 'codex' ? '$' : '/', command: built.command, args: built.args, runDir: built.runDir, words: told }))
      : resumeInvocation(runner, built, resumed.sessionId, resumeMessage({ prefix: runner === 'codex' ? '$' : '/', command: built.command, args: built.args, runDir: built.runDir, number: request.number ?? 0, commit: resumed.commit }))
    // whether the spawn itself was reached, so only a resume command that failed to start falls back to a fresh session
    let spawning = false
    let child: SpawnedProcess
    let spec: LaunchSpec
    let record: Record<string, unknown>
    let models: RequestModels
    // whether the row holds the models, so a failure at the spawn itself takes them back off
    let modelsOnRow = false
    let stdin: string | null
    let resume: string | null
    // a warning for the run when its two copies of the key differ; the run starts either way
    let warning: string | null = null
    // the keys read for a hermes launch, kept for the run's end
    let launchKeys: HeldKeys = { file: null, env: null }
    // whether a review in tandem's plan runs any role on hermes
    let tandemHermes = false
    try {
      await fs.mkdir(dir)
      await probeRunDir(dir, fs).catch((reason: unknown) => {
        throw new UnwritableRunDir(dir, reason)
      })
      // a server that closed meanwhile has the launch end here, before it writes anything into the folder
      if (closed) throw closedError()
      spec = await specFor(run, dir)
      // a review in tandem runs the conductor in its place, which starts every reviewer and the consolidator on the models its plan names; the row's own runner is the consolidator's, which no command line here uses
      const tandem = store.schema === null && run.command === 'review-pr' && isTandemRun(run.args)
      const invocationOf = (built: LaunchSpec): Invocation => tandem ? conductorInvocation(built) : runInvocation(built)
      // Retry on a degraded review in tandem's failed reviewer: what it takes from the run it retries (not the fresh retry of a resume that failed to start, which retry above says)
      const degradedRetry = tandem && request.retryOf !== undefined ? await retryFrom(request.retryOf) : null
      // a slot start's Claude or Codex model, chosen when it was asked for, replaces the agent settings' on the command line; a queued start keeps the choice it was confirmed with
      if (request.choice !== undefined && runner === 'claude' && request.choice.model !== null) spec = { ...spec, claudeModel: request.choice.model }
      if (request.choice !== undefined && runner === 'codex') {
        const { codexModel: _, ...rest } = spec
        spec = request.choice.model === null ? rest : { ...rest, codexModel: request.choice.model }
      }
      if (runner === 'hermes' && !tandem) {
        // a slot start runs on the provider and model it was confirmed with, as a Claude or Codex start does, so an edit of the registry while it waits in the queue changes nothing it runs; any other hermes start reads its entry now
        const entry = request.choice !== undefined && request.choice.model !== null ? { provider: request.choice.provider, model: request.choice.model } : hermesEntry(config, request.model)
        spec = { ...spec, hermes: { provider: entry.provider, model: entry.model } }
        const read = await readKeys()
        launchKeys = { file: 'key' in read.file ? read.file.key : null, env: 'key' in read.env ? read.env.key : null }
        const status = keyStatus(read.file, read.env)
        if (status.sync === 'differs' && status.prefixes !== null) {
          warning = `warning: the OpenRouter key in ${read.shown.file} (${status.prefixes.keyFile}) differs from the one in ${read.shown.env} (${status.prefixes.profileEnv}); Hermes reads the second, so update whichever is stale`
        }
      }
      // an agy start runs on the model it was confirmed with, or reads its entry now, as a hermes start does
      if (runner === 'agy' && !tandem) spec = { ...spec, agyModel: request.choice !== undefined && request.choice.model !== null ? request.choice.model : registryEntry(config, request.model, 'agy').model }
      // made before the spawn, so nothing that builds it can throw once a process exists; Codex's is written once its session id is read from the stream, so it is left out here
      resume = sessionId === null ? null : resumeFor(run, sessionId, spec)
      // a manual start keeps the instructions confirmed for it and answers to no later save. A scheduled review answers to the standing instructions in effect at its spawn, whatever it was built with, and this launch is the one place every scheduled start passes through
      const scheduledText = run.origin === 'auto' && takesExtraInstructions(run.command)
      const textNow = (): ExtraInstructions | null => scheduledText
        ? reviewInstructions(options.config().extraReviewInstructions, '')
        : request.extraInstructions ?? null
      let extra: ExtraInstructions | null
      let invocation: Invocation
      // the writes are awaited, so a save may land during them: a text no longer in effect once they end is written over, so what leaves this loop is the file, the record, and the command line of the text read in the same step as the spawn below. Another pass takes another save during this pass's own writes
      do {
        extra = textNow()
        spec = { ...spec, args: scheduledText ? argsUnderText(run.args, extra) : run.args }
        invocation = invocationOf(spec)
        stdin = invocation.stdin
        const planned = tandem ? tandemLaunch(run, request, spec, extra, options.config(), degradedRetry) : null
        tandemHermes = planned !== null && [...planned.models.roles.map((role) => role.runner), ...planned.plan.reviewers.flatMap((reviewer) => reviewer.fallback === null ? [] : [reviewer.fallback.runner])].includes('hermes')
        // the models the command line above was built from, read from the same spec, so the record cannot disagree with the run; a review in tandem's are its plan's
        models = planned !== null ? planned.models : {
          roles: [
            {
              ...roleFor(resolveModels(options.config().models), run.command.startsWith('review-') ? 'reviewer' : 'session', runner, runner === 'claude' ? spec.claudeModel : runner === 'hermes' ? spec.hermes?.model ?? null : runner === 'agy' ? spec.agyModel ?? null : spec.codexModel ?? null, request.choice === undefined ? undefined : { id: request.choice.id, provider: request.choice.provider }),
              ...(request.choice === undefined ? {} : { choice: request.choice.source, notice: request.choice.notice }),
            },
          ],
          degraded: false,
        }
        record = {
          runner,
          command: run.command,
          args: spec.args,
          cwd: run.cwd,
          sessionId,
          argv: [invocation.command, ...invocation.args],
          startedAt: run.startedAt,
          models,
          ...(extra === null ? {} : { extraInstructions: extra }),
          ...(admitted?.jump === true ? { jumped: true } : {}),
          ...(request.session === undefined ? {} : { sessionStart: request.session.start }),
          ...(context === null ? {} : { context: context.record }),
        }
        // before the spawn, so a run never carries the flag without its file; a write refused fails the start here. A scheduled run with no text takes away what an earlier pass, or a launch the cap took back, wrote in this folder
        if (extra !== null) await fs.writeFile(join(dir, extraInstructionsFile), `${extraInstructionsText(extra)}\n`)
        else if (scheduledText) await fs.rm(join(dir, extraInstructionsFile))
        if (invocation.promptFile !== undefined) await fs.writeFile(invocation.promptFile.path, `${invocation.promptFile.text}\n`)
        if (context !== null && context.file !== null) await fs.writeFile(join(dir, context.file.name), context.file.text)
        if (planned !== null) await fs.writeFile(join(dir, 'plan.json'), `${JSON.stringify(planned.plan, null, 2)}\n`)
        // a single review checks its findings list with Pit View before any post, through this script (section 8 of DESIGN.md, Structured findings, The check before a single run posts); a review in tandem's parts never post their own text
        if (planned === null && run.command === 'review-pr') await fs.writeFile(join(dir, findingsCheckScript), findingsCheckScriptText(process.execPath, dir))
        let refusal: unknown = null
        const written = await writeRequest(run.id, dir, { ...record, pid: null, pidStartedAt: null }, (error) => {
          refusal = error
        })
        if (!written) throw refusal
      } while (fileTextOf(textNow()) !== fileTextOf(extra))
      // a review in tandem with a hermes reviewer, fallback, or consolidator clears their files with the keys read now as well, as a hermes run does
      if (tandemHermes) {
        const read = await readKeys()
        launchKeys = { file: 'key' in read.file ? read.file.key : null, env: 'key' in read.env ? read.env.key : null }
      }
      const moved = await context?.recheck() ?? null
      if (moved !== null && !closed) return contextGone(moved)
      // the spawn gate, with nothing awaited between this reading and the spawn: a server that closed during the awaits above gets no process, so nothing is watched, polled, or read for this run after the close
      if (closed) throw closedError()
      // a stop asked of a fresh retry before its spawn, during the failed resume's launch or this one's awaits, ends it here with no process, recorded stopped as a launch the cap sends back is; the slot is released where the launch ends, as for that one
      if (retry && launching.get(run.id) === true) return endUnstarted({ status: 'stopped' }, 'stopped before it started')
      // the last thing before the spawn, with nothing awaited between this reading and it: a review or a sweep starts only for the repository and the viewer its start was confirmed for, and only while it still fits, under the config in effect now
      if (admitted !== null) {
        const current = options.config()
        const why = unbound(request.repo, admitted.viewer, current)
        if (why !== null) throw new Error(`not started: ${why}`)
        // off means no new runs: a scheduled run whose auto-review or opt-in was turned off during its start goes back to its own table, as one whose opt-in went off while it waited stays there. Read ahead of the pair, so a run that is not to start does not fail over it
        if (run.origin === 'auto' && !autoReviewStarts(run.reason, current)) return notStarted(run, request, admitted, queuedSince ?? run.startedAt, 'auto-review or its opt-in is now off')
        const pairNote = tandemRefusal(run, request, current)
        if (pairNote !== null) throw new LaunchError('tandemPair', pairNote.slice('tandemPair: '.length))
        // the owner's jump goes past the cap by choice, so the cap never sends it back
        if (admitted.jump !== true && !line.fitsAtSpawn(admitted.attempt, admitted.slot, current)) return notStarted(run, request, admitted, queuedSince ?? run.startedAt, 'the cap is now lower')
        // the row says what the process is about to be told, and a start the cap took back above leaves its row as it was
        if (scheduledText) run = store.update(run.id, { args: argsUnderText(run.args, extra), extraInstructions: extra })
        // a scheduled run built to post keeps that leave only while its switch is still on, and otherwise takes --no-post here. This only ever adds the flag: a switch turned on since never takes it away, so a run built without leave to post stays without it. A manual run answers to no switch
        if (run.origin === 'auto' && mayPost(run.command, run.args) && !postSwitchOn(run.reason, current)) {
          const args = argsUnderText([...run.args, '--no-post'], extra)
          run = store.update(run.id, { args, posting: false })
          spec = { ...spec, args }
          invocation = invocationOf(spec)
          stdin = invocation.stdin
          record = { ...record, args, argv: [invocation.command, ...invocation.args] }
        }
      }
      // the session, its directory, and the PR are looked at once more in the same step as the spawn, and the run's context is on record before its process exists, so a server that stops here never starts it twice
      const refused = context?.gate(run) ?? null
      if (refused !== null) return contextGone(refused)
      // the row says the same, with each role's outcome still open, written only now that nothing but the spawn is left: a run the cap took back, or one that failed before this, holds none
      if (store.recordsModels) {
        run = store.update(run.id, { models: { roles: models.roles.map((role) => ({ ...role, outcome: null })), degraded: models.degraded } })
        modelsOnRow = true
      }
      spawning = true
      child = spawn({
        command: invocation.command,
        args: invocation.args,
        cwd,
        env: childEnv(options.env, home, run.command),
        stdoutPath: join(dir, 'stream.jsonl'),
        stderrPath: join(dir, 'stderr.log'),
        stdin: stdin === null ? 'ignore' : 'pipe',
      })
      // Node hands back most commands it cannot start as a child with no pid, whose error follows. No process exists, so a run in a context may wait for that error: one that continues a session falls to its next context below, and any other ends there as one that did not start
      if (child.pid === null && context !== null) throw new Error((await child.exited).error ?? 'it did not start')
    } catch (error) {
      // a resume command that failed to start is started again as a fresh session, in the same row and folder, as a first review would be, saying why; the retry writes request.json again, and a stop asked meanwhile ends it before its spawn
      const fallback = resumed !== null && spawning && !closed ? request.session?.fresh ?? null : null
      if (fallback !== null && request.session?.start.mode === 'resumed') {
        const reason = `resume command failed to start: ${clip(messageOf(error), 200)}`
        const plan: SessionPlan = { start: { mode: 'fresh', reason, fromRun: request.session.start.fromRun }, resume: null, fresh: null, ...(told === null ? {} : { words: told }) }
        const again: StartRequest = { ...fallback.request, session: plan }
        const freshRunner = again.runner ?? config.agent.runner
        let retried: T | null = null
        try {
          retried = store.update(run.id, {
            runner: freshRunner,
            sessionId: freshRunner !== 'claude' ? null : runner === 'claude' ? sessionId : options.newSessionId(),
            args: again.args,
            posting: fallback.posting,
            sessionStart: plan.start,
            ...(modelsOnRow ? { models: null } : {}),
          })
        } catch (refused) {
          // a row the database will not change fails as any start does, below
          log(`${noun} ${run.id}: cannot record its fresh session: ${messageOf(refused)}`)
        }
        if (retried !== null) {
          log(`${noun} ${run.id}: ${reason}; starting it in a fresh session`)
          return await launchNow(again, config, cwd, retried, admitted, queuedSince, true)
        }
      }
      // so is a command that continues a session and cannot be started: the next context in the order, in the same row and folder, under a session id of its own
      if (context !== null && context.session !== null && context.fallback !== null && spawning && !closed) {
        const why = clip(messageOf(error), 200)
        try {
          const next = await context.fallback(why)
          const at = next.cwd ?? expandHome(config.cloneDir ?? run.cwd, home)
          const retried = store.update(run.id, { sessionId: runner === 'claude' ? options.newSessionId() : null, cwd: tildePath(at, home), ...(modelsOnRow ? { models: null } : {}) })
          log(`${noun} ${run.id}: the command that continues its session could not start: ${why}; starting it in a new session`)
          return await launchNow({ ...request, context: next }, config, at, retried, admitted, queuedSince, true)
        } catch (failure) {
          // no fresh context could be made either, so the start fails as any start does, below
          log(`${noun} ${run.id}: cannot start it in a new session: ${messageOf(failure)}`)
        }
      }
      // whatever ended a launch that had not spawned, once the server has closed it records nothing: the row stays as it stands, running, with no pid, for the next server start to settle as serverRestarted, and the caller is refused
      if (closed) {
        launching.delete(run.id)
        log(`${noun} ${run.id}: not started: the server has closed; its row stays ${run.status} for the next start to settle`)
        throw closedError()
      }
      const note = error instanceof UnwritableRunDir
        ? `permissionDenied: ${tildePath(error.dir, home)} cannot be written: ${messageOf(error.reason)}`
        : error instanceof LaunchError ? `${error.code}: ${error.message}`
        : `spawnFailed: ${messageOf(error)}`
      log(`${noun} ${run.id}: cannot start: ${note}`)
      // a queued review someone awaits ends here, and so does a start whose failure the database refuses to record. One stopped while it was being set up ends as stopped, and what kept it from starting is only logged
      run = endUnstarted({ status: 'failed', note }, 'failed to start')
      await prune()
      return run
    }
    if (warning !== null) warnings.set(run.id, warning)
    const holdsLaunchKeys = launchKeys.file !== null || launchKeys.env !== null
    // remember the launch's copy state even when both files were absent, so staleCopyOf sees a key added while the run ran; a holder process is only started when at least one launch key exists
    if (runner === 'hermes' || tandemHermes) heldKeys.set(run.id, launchKeys)
    if (!holdsLaunchKeys) noHolder.add(run.id)
    // from here the process exists: nothing is awaited and nothing may throw until it is watched, so it is never left running unwatched, uncounted, or out of Stop's reach
    const pid = child.pid
    // the pid goes to request.json first and then to the row, each write on its own, so one refused write never leaves a restart without it; the file's write is begun here and awaited only after the watch
    const pidInFile = writeRequest(run.id, dir, { ...record, pid, pidStartedAt: null })
    if (stdin !== null) {
      try {
        child.stdin?.write(stdin)
      } catch (error) {
        log(`${noun} ${run.id}: cannot write its request to stdin: ${messageOf(error)}`)
      }
    }
    let pidInRow = true
    try {
      run = store.update(run.id, { pid, ...(resume === null ? {} : { resume }), ...(warning === null ? {} : { note: warning, keyWarnings: [{ kind: 'keyMismatch', text: warning }] }) })
    } catch (error) {
      // the row keeps no pid, but the watch below has it, so Stop still signals the process and its end still settles it; the write is made again with the start time
      pidInRow = false
      log(`${noun} ${run.id}: cannot record its pid ${pid ?? 'unknown'}: ${messageOf(error)}`)
      run = { ...run, pid, resume } as T
    }
    const entry = watchRun(run, dir, child, stdin !== null && child.stdin !== null, spec, admitted?.slot ?? null, models)
    // the launch keys go to a holder of their own, in memory only, so a server that finds the run again after a restart clears its files with them too
    if (holdsLaunchKeys && options.keyHolder !== undefined) {
      const hold = options.keyHolder.hold(holderName(run.id), launchKeys, pid).catch(() => undefined)
      holding.set(run.id, hold)
      void tracked(hold)
    }
    // the watched run holds its slot from here, so the attempt's is released at once and the slot never counts twice
    if (admitted !== null) line.release(admitted.attempt)
    const stopAsked = launching.get(run.id) === true
    launching.delete(run.id)
    // carried out on the watched process itself, with no read of the row that could throw before the start time is recorded
    if (stopAsked) stopLive(entry)
    // the start time, which a restart and every later decision need to tell this process from one that reused its pid, comes after the watch, since reading it is awaited
    const lookedUp = pid === null ? null : await procs.startTime(pid).catch(() => null)
    // the system keeps the pid until the child is reaped, and its exit is reported in that same step, so only an answer that arrives after the exit was observed, or after the child reads as reaped, can be another process's, and it is discarded
    const pidStartedAt = entry.exited || entry.settling || entry.child?.ended?.() === true ? null : lookedUp
    entry.pidStartedAt = pidStartedAt
    try {
      // the second try at a pid and resume command the row refused at once after the spawn
      run = store.update(run.id, { ...(pidInRow ? {} : { pid, ...(resume === null ? {} : { resume }) }), pidStartedAt })
    } catch (error) {
      log(`${noun} ${run.id}: cannot record its ${pidInRow ? '' : 'pid and its '}start time: ${messageOf(error)}`)
    }
    // the second write of request.json, with the start time, made once the first has ended so the two never interleave; it is also the second try at a pid the first write did not keep
    await pidInFile
    await writeRequest(run.id, dir, { ...record, pid, pidStartedAt })
    log(`${noun} ${run.id} started: ${run.runner} ${run.command} ${run.args.join(' ')} in ${run.cwd}`)
    // a run that settled while its start time was read was announced by its settle, which this older row must not follow
    if (live.has(run.id)) changed(run)
    await prune()
    return store.get(run.id) ?? run
  }

  // a hermes or agy start's model is checked here, where every start passes: it must name an entry of that runner in the registry. Its flags pass unchanged, so it posts as its command and flags say, as on any runner. A model named on any other start is refused, so a registry id never picks a runner by accident
  const registryRequest = (asked: StartRequest, config: Config): StartRequest => {
    // a review in tandem names its models in its choice and its slots, and keeps its own flags: no reviewer posts, and Pit View posts its checked report
    if (asked.command === 'review-pr' && isTandemRun(asked.args)) return asked
    const runner = asked.runner ?? config.agent.runner
    if (runner !== 'hermes' && runner !== 'agy') {
      if (asked.model !== undefined) throw new LaunchError('hermesModel', 'A model is named only for a hermes or agy start')
      return asked
    }
    // a command that cannot run under hermes or agy is refused by the check that follows, with its own reason
    if (pushesToPr(asked.command)) return asked
    registryEntry(config, asked.model, runner)
    return asked
  }

  // the commands that push to a PR's branch run on Claude and Codex, whose sessions the context rule continues; no caller gets around this
  const runnerRefusal = (request: StartRequest, config: Config): void => {
    const runner = request.runner ?? config.agent.runner
    if (!pushesToPr(request.command) || (runner !== 'hermes' && runner !== 'agy')) return
    const what = request.command === 'update-pr' ? 'Update session' : request.command === 'fix-ci' ? 'Fix CI' : 'Fix session'
    throw new LaunchError(request.command === 'update-pr' ? 'updateRunner' : 'fixRunner', pushRunnerText(what))
  }

  // a resumed start's fresh fallback, checked as its start was, or none when it could not start as asked, so a resume command that fails to start then fails as any start does
  const freshFallback = (plan: SessionPlan, config: Config): SessionPlan => {
    if (plan.fresh === null) return plan
    try {
      const { jump: _, ...request } = registryRequest(plan.fresh.request, config)
      runnerRefusal(request, config)
      checkCommand(request, config)
      return { ...plan, fresh: { request, posting: mayPost(request.command, request.args) } }
    } catch {
      return { ...plan, fresh: null }
    }
  }

  const start = async (asked: StartRequest): Promise<T> => {
    const config = options.config()
    // the session is planned first, since a resumed re-review runs on the earlier session's runner and model, and every check below reads the request it makes
    const planned = await sessionPlan(asked, config, false)
    // the jump is read here and nowhere else: the request a start queues or launches never carries the flag, and a jump reaches its launch through its admission, so a start that does not jump records nothing of it
    const { jump, ...plain } = registryRequest(planned, config)
    // a review in tandem's row is its consolidator's, so a start that names no runner takes the consolidator slot's, and one that names another is refused: the runner a caller asks for never changes who writes and posts the report
    // Pit View runs a tandem only as review-pr's conductor, so the flag on any other command is refused rather than left to the command's own launcher
    if (isTandemRun(plain.args) && plain.command !== 'review-pr') throw new LaunchError('tandemRunner', `a review in tandem is offered for review-pr alone, and ${plain.command} is not it`)
    const foreign = foreignTandemFlags(plain.args)
    if (foreign.length > 0) throw new LaunchError('tandemRunner', `Pit View runs a review in tandem only as review-pr --tandem, through its own conductor, so ${plain.command} with ${foreign.join(' ')} is not started`)
    const tandem = store.schema === null && plain.command === 'review-pr' && isTandemRun(plain.args)
    const consolidating = tandem ? resolveModels(config.models).slots.consolidator.runner : null
    const placed: StartRequest = consolidating !== null && plain.runner === undefined ? { ...plain, runner: consolidating } : plain
    const request: StartRequest = placed.session === undefined ? placed : { ...placed, session: freshFallback(placed.session, config) }
    if (request.retryOf !== undefined) {
      const problem = retryProblem(request)
      if (problem !== null) throw new LaunchError('notRetryable', problem)
    }
    if (consolidating !== null && request.runner !== consolidating) throw new LaunchError('tandemRunner', `a review in tandem runs as its consolidator, on ${runnerWords[consolidating]}; send runner ${consolidating} or leave it out`)
    // a review the owner starts by hand may jump; a sweep is never started past the cap, and a Fix session and an Update session stand in no line, so none of the three jumps
    if (jump === true && !reviewCommands.includes(request.command)) throw new LaunchError('notJumpable', `Start immediately (jump queue) is offered only on a review, a re-review, a self-review, a tandem review, or a stack review, and ${request.command} is not one`)
    runnerRefusal(request, config)
    // a start that leaves its provider to the context rule is checked once that has chosen one, below
    const chooses = request.plan !== undefined && request.runner === undefined
    if (!chooses) checkCommand(request, config)
    const key = store.key(request)
    // one run per PR (one sweep per repository) in flight, counting a start still between its checks and its row
    // except a run that is only an auto-review run waiting in the scheduler's queue: it holds no slot, and the start takes its place below
    if (starting.has(key) || (store.inFlight(request) && store.replaceable(request) === null)) {
      throw new LaunchError('busy', store.busyText(request))
    }
    const held = postHeld(request) ?? heldReason(request)
    if (held !== null) throw new LaunchError('busy', held)
    starting.add(key)
    // reviews and sweeps stand in the one line; a fix or update session waits for nothing
    const turn = store.counted(request.command) ? line.takeTurn() : null
    try {
      await checkIdentity(config)
      const cloneDir = await checkClone(config)
      // the context is chosen only now, so a start any check refuses makes no worktree and assembles no pack, and it is chosen while this start holds the PR, so no second start can choose beside it
      const { plan, ...unplanned } = request
      const chosen = await plan?.()
      const placedIn: StartRequest = chosen === undefined ? request : { ...unplanned, ...(chosen.runner === undefined ? {} : { runner: chosen.runner }), context: chosen }
      if (chooses) checkCommand(placedIn, config)
      // a check made before a wait is stale after it: a start with an earlier one still undecided as its checks end has to wait, so it goes to the queue, which makes its checks again when its turn comes. One with nothing ahead of it waits for nothing here, and spawns on these checks
      const waited = turn?.behind() ?? false
      // the checks may race, and a refusal above never waits, but a fit is decided in the order they arrived, whichever engine took the start
      await turn?.ahead
      // a server that closed during the checks or the wait gets nothing more from this start: no queued auto-review superseded, no row queued or launched, no line touched, and the refusal is launch's own
      if (closed) throw closedError()
      // a config saved during the checks is the one admission reads, and whether it is a self-review is read from the cache now, with nothing awaited before the slot is held
      const current = options.config()
      // the checks have passed, so the start goes on: the PR's queued auto-review run is ended as superseded, and the start's hold on the PR keeps the scheduler from queueing it again meanwhile. It is not a failure and it never started, so it counts for neither failedTwice nor the daily limit, which no manual start reads
      const queuedAuto = store.replaceable(request)
      if (queuedAuto !== null) {
        log(`${noun} ${queuedAuto.id}: superseded by a ${request.command} started by hand`)
        end(queuedAuto, { status: 'skipped', finishedAt: now(), note: supersededNote }, 'was superseded')
      }
      const slot = store.slot(request, current)
      if (slot === null) return await launch(placedIn, config, placedIn.context?.cwd ?? request.cwd ?? cloneDir)
      // whatever already waits and fits goes first
      line.admit()
      // a new review or sweep starts at once only as the sole eligible start: it did not wait, it has room, and nothing ahead of it waits in the queue or is still being launched
      const waits = waited || line.waits(slot, current)
      // the owner's jump, when this start would wait: it starts at once, ahead of the queue and past the cap, and takes a slot like any review. The answer is read here, as the start is decided, so a jump whose start would not wait after all is the ordinary start below
      const jumping = jump === true && waits
      if (waits && !jumping) {
        const queued = enqueue(request, config, request.cwd ?? cloneDir)
        // a save during the checks may have left it confirmed for a repository or a viewer no longer in effect
        line.admit()
        return store.get(queued.id) ?? queued
      }
      const attempt = line.reserve(slot)
      line.opened(1)
      turn?.decided()
      try {
        if (jumping) log(`${noun}: ${request.command} ${request.args.join(' ')} starts ahead of the queue, ${line.inFlight().length} reviews in flight with a cap of ${current.maxConcurrentReviews}`)
        return await launch(request, config, request.cwd ?? cloneDir, null, { slot, attempt, viewer: config.viewer, ...(jumping ? { jump: true as const } : {}) })
      } finally {
        line.opened(-1)
        line.release(attempt)
        // as for a queued start: the slot is never left counted for a run that is no longer in flight
        line.admit()
      }
    } finally {
      turn?.decided()
      starting.delete(key)
    }
  }

  // a queued row's place in the line, holding no slot and with no checks passed
  const lineEntry = (run: T, request: StartRequest, viewer: string): LineEntry => ({
    member,
    id: run.id,
    name: `${noun} ${run.id}`,
    request,
    viewer,
    attempt: null,
    checking: false,
    checked: null,
    rowGone: () => store.get(run.id) === null,
    slot: (current) => store.slot(request, current),
    check: async (current) => {
      checkCommand(request, current)
      await checkIdentity(current)
      return checkClone(current)
    },
    fail: (note) => failQueued(run, note),
    markRunning: (at) => {
      const marked = store.update(run.id, { status: 'running', startedAt: now(), cwd: tildePath(at, home) })
      return (current, admitted) => launch(request, current, at, marked, admitted, run.startedAt)
    },
  })

  // at the cap, or behind what arrived before it: the review or the sweep gets its row, queued, and starts when its turn comes and a slot is free
  const enqueue = (request: StartRequest, config: Config, cwd: string): T => {
    const run = newRow(request, config, cwd, 'queued')
    line.add(lineEntry(run, request, config.viewer))
    watching(run)
    log(`${noun} ${run.id} queued: ${run.command} ${run.args.join(' ')}, ${line.inFlight().length} reviews in flight with a cap of ${config.maxConcurrentReviews}`)
    changed(run)
    return run
  }

  // the holder of a stopping run's pid decides its next signal: a process that has gone settles the run with nothing sent, and an unknown holder is sent nothing and asked about again after the grace period. Only 'ours' answers true, and signalGroup has the last word on it
  const maySignal = (entry: Live, holder: PidHolder, again: () => void): boolean => {
    if (holder === 'ours') return true
    if (holder === 'gone') settleGone(entry)
    else if (!closed && !entry.settling) entry.killTimer = timers.set(again, stopGraceMs)
    return false
  }

  // Stop's first signal, once the process proves to be the run's
  const terminate = async (entry: Live): Promise<void> => {
    entry.killTimer = null
    if (!maySignal(entry, await pidHolder(entry), () => void terminate(entry)) || entry.pid === null) return
    // a signal refused arms nothing: the run's ending has it, or a closed server has handed it on
    if (!signalGroup(entry, entry.pid, 'SIGTERM')) return
    entry.killTimer = timers.set(() => {
      void escalate(entry)
    }, stopGraceMs)
  }

  // after the grace period, every group under a runner that is still alive, its own last: Claude runs each background command in a group of its own, which a kill of the runner would orphan. The comparison comes after the listing, so a reuse during the listing is caught, and a server that closed during the listing asks nothing more
  const escalate = async (entry: Live): Promise<void> => {
    entry.killTimer = null
    if (entry.settling || entry.pid === null) return
    let groups = [entry.pid]
    try {
      groups = descendantGroups(await procs.list(), entry.pid)
    } catch (error) {
      log(`${noun} ${entry.id}: cannot list its processes: ${messageOf(error)}`)
    }
    if (closed) return
    if (!maySignal(entry, await pidHolder(entry), () => void escalate(entry))) return
    for (const group of groups) signalGroup(entry, group, 'SIGKILL')
  }

  const stop = (id: number): T => {
    const run = store.get(id)
    if (run === null) throw new LaunchError('unknownRun', `${noun} ${id} does not exist`)
    // a queued review leaves the queue at once: nothing has started, so there is nothing to signal
    if (run.status === 'queued') {
      // recorded before it leaves the queue, so a write the database refuses throws with the review still queued in its place, as if the Stop had not been asked
      const stopped = store.update(id, { status: 'stopped', finishedAt: now() })
      const item = line.entry(member, id)
      // an attempt to start it whose checks still run ends here, and the slot it held goes to the next in line
      if (item !== undefined) line.dequeue(item)
      unrecorded.delete(id)
      log(`${noun} ${id}: taken out of the queue`)
      changed(stopped)
      wake(id, stopped)
      line.admit()
      return stopped
    }
    if (run.status !== 'running') throw new LaunchError('notRunning', `${noun} ${id} is not running (${run.status})`)
    // a run still being launched is stopped as soon as its process is watched, so its process is never left running unwatched
    if (launching.has(id)) {
      launching.set(id, true)
      return run
    }
    const entry = live.get(id)
    if (entry === undefined) {
      // nothing watches it: a run recorded as running with no process behind it, or one that ended here without its ending recorded, whose unproved exit, if it still waits on one, is recorded with the Stop
      const owed = lingering.get(id)?.owed
      const stopped = store.update(id, { status: 'stopped', finishedAt: now(), ...(owed === undefined ? {} : { unprovedExit: owed }) })
      unrecorded.delete(id)
      changed(stopped)
      return stopped
    }
    stopLive(entry)
    return run
  }

  // a watched run is signaled from the pid and the start time it holds in memory, so stopping it reads no row that could throw, and the Stop is answered at once with the signal to follow its comparison; a spawn that failed has no process to signal, and its exit settles it as stopped
  const stopLive = (entry: Live): void => {
    if (entry.pid === null) {
      entry.stopping = true
      return
    }
    if (entry.stopping) return
    entry.stopping = true
    void terminate(entry)
  }

  type RequestFile = { pid?: unknown, pidStartedAt?: unknown, models?: unknown }

  // a run watched again after a restart holds the slot the cache gives it now, since the one it was admitted with went with the server
  const recoveredSlot = (run: T): ReviewSlot | null => {
    // a scheduled run takes no place over the cap, whatever PR it reviews
    if (run.origin === 'auto') return 'review'
    try {
      return store.slot(run as unknown as { repo: string, number?: number, command: string }, options.config())
    } catch (error) {
      // a cache that cannot be read never keeps a live run from being watched again: a review is then counted as one of the cap's own, which can only hold another back, never let one start over the cap
      log(`${noun} ${run.id}: cannot read whether it is a self-review, so it counts as a review: ${messageOf(error)}`)
      return store.counted(run.command) ? 'review' : null
    }
  }

  const recover = async (): Promise<void> => {
    // what an earlier server let go unproved is taken up again first, and checked at once
    for (const run of store.unproved()) {
      if (run.unprovedExit != null && !lingering.has(run.id)) clearWhenGone(run, expandHome(run.dir, home), run.unprovedExit, 0)
    }
    // a start of the server makes no GitHub call and starts no process, so a review or a sweep still queued when it stopped is not started now
    for (const run of store.queued()) {
      if (line.entry(member, run.id) !== undefined) continue
      // a failure the database refuses to record never keeps the live runs below from being watched again
      failQueued(run, 'serverRestarted: it was still queued, so it never started')
    }
    for (const run of store.running()) {
      // a server that closed during the awaits below watches and settles nothing more; the next start recovers the rest
      if (closed) return
      if (live.has(run.id)) continue
      const dir = expandHome(run.dir, home)
      // a request.json that holds no record says nothing, and the row alone is gone by
      const request: RequestFile = await readRequest(dir) ?? {}
      // the pid and its start time are each written to both request.json and the row from the same values, and either write may have been refused, so each is taken from whichever record kept it; two records that kept different values cannot both describe the run's process, and neither is trusted
      const pids = new Set([request.pid, run.pid].filter((value) => typeof value === 'number'))
      const startTimes = new Set([request.pidStartedAt, run.pidStartedAt].filter((value) => typeof value === 'string'))
      const pid = pids.size === 1 ? [...pids][0]! : null
      const startedAt = startTimes.size === 1 ? [...startTimes][0]! : null
      // a pid alone could have been reused; its start time must match too, so a pid with no start time recorded anywhere is never watched again. A live pid whose start time cannot be read proves neither, and is watched while it is asked again at each poll
      const holder = pid === null || startedAt === null ? 'gone' : await holderOf(pid, startedAt, (error) => log(`${noun} ${run.id}: cannot read the start time of pid ${pid}: ${messageOf(error)}`))
      if (closed) return
      // a sweep whose rows' reports it may record keeps the models it was launched with, which its result's report digests let it record after a restart too
      const models = store.schema !== null && recordsRowReports(run) ? requestModelsOf(request.models) : null
      if (holder !== 'gone') {
        log(holder === 'ours' ? `${noun} ${run.id}: still running after the restart (pid ${pid}); watching it again` : `${noun} ${run.id}: pid ${pid} is alive after the restart, but its start time cannot be read, so it is watched, holding its slot, and asked again at each poll, up to ${unprovedLookups} tries`)
        watching(run)
        // the start time just compared, or still to compare, from whichever record kept it
        const entry = watchRun({ ...run, pid, pidStartedAt: startedAt }, dir, null, false, null, recoveredSlot(run), models)
        if (holder === 'unknown') entry.unproved = 1
      } else {
        const entry = watchRun({ ...run, pid: null }, dir, null, false, null, recoveredSlot(run), models)
        await settle(entry, null, true)
      }
    }
  }

  const rereading = new Set<number>()

  // the same target whatever order its keys were written in
  const sameTarget = (a: { repo: string, pr?: number | null, stack?: number[], top?: number, branch?: string, base?: string }, b: { repo: string, pr?: number | null, stack?: number[], top?: number, branch?: string, base?: string }): boolean => {
    if (a.repo.toLowerCase() !== b.repo.toLowerCase()) return false
    if ('stack' in a || 'stack' in b) return 'stack' in a && 'stack' in b && a.top === b.top && a.stack?.length === b.stack?.length && (a.stack ?? []).every((n, k) => n === b.stack?.[k])
    if (a.branch !== undefined && b.branch !== undefined && a.branch !== b.branch) return false
    if (a.base !== undefined && b.base !== undefined && a.base !== b.base) return false
    // a PR the first result had not worked out yet may be named by a later one
    return a.pr === null || a.pr === undefined || a.pr === b.pr
  }

  // what a new result must keep of the run: its repository and PR, and the target it first named
  const targetMismatch = (run: T, was: RunResultJson | null, value: RunResultJson): string | null => {
    if (value.schema === 'pit-crew/sweep-result@1') return value.repo !== null && value.repo.toLowerCase() !== run.repo.toLowerCase() ? `result.json is about ${value.repo}, not ${run.repo}` : null
    const first = was === null || was.schema === 'pit-crew/sweep-result@1' ? null : was.target
    const target = value.target
    if (target === null) return first !== null ? 'result.json no longer names its target' : value.status === 'done' ? 'result.json names no target, so it cannot show which PR it finished' : null
    if (target.repo.toLowerCase() !== run.repo.toLowerCase()) return `result.json targets ${target.repo}, not ${run.repo}`
    const number = (run as Partial<Run>).number
    if ('pr' in target && target.pr !== null && number !== undefined && target.pr !== number) return `result.json targets #${target.pr}, not #${number}`
    if ('stack' in target && number !== undefined && !target.stack.includes(number)) return `result.json targets a stack without #${number}`
    if ('stack' in target !== (value.command === 'review-stack')) return `result.json target does not fit ${value.command}`
    if (value.status === 'done' && number !== undefined && !('stack' in target) && target.pr !== number) return `result.json does not name #${number} as its target`
    if (first !== null && !sameTarget(first, target)) return 'result.json names another target than the run first did'
    return null
  }

  const reviewedMismatch = (was: RunResultJson | null, value: RunResultJson): string | null => {
    if (was?.schema !== 'pit-crew/review-result@1' || value.schema !== 'pit-crew/review-result@1' || was.reviewed === null) return null
    if (value.reviewed?.sha.toLowerCase() === was.reviewed.sha.toLowerCase()) return null
    return `the reviewed commit changed from ${was.reviewed.sha.slice(0, 7)} to ${value.reviewed?.sha.slice(0, 7) ?? 'none'}; start a new review instead`
  }

  // a re-read asked for once the engine has closed is refused and reads nothing. One under way is waited for by close, and reads the flag before its first write and again before it writes the row, with nothing awaited between either reading and the write: one the close finds before it has begun clearing its files writes nothing, and one the close finds later finishes that clearing, so a refused re-read still leaves no key in the report, and then writes nothing to the row. Either is refused, the run unchanged
  const reread = (id: number): Promise<T> => {
    if (closed) return Promise.reject(new LaunchError('rereadRefused', `the server has closed; the ${noun} is unchanged`))
    return tracked(rereadNow(id))
  }

  const rereadNow = async (id: number): Promise<T> => {
    const run = store.get(id)
    if (run === null) throw new LaunchError('unknownRun', `${noun} ${id} does not exist`)
    if (store.schema !== null) throw new LaunchError('notRereadable', `a ${noun} cannot be read again`)
    if (run.status !== 'failed' && run.status !== 'needsInput') throw new LaunchError('notRereadable', `${noun} ${id} is ${run.status}; only a failed ${noun} or one waiting for an answer can be read again`)
    if (run.resume === null) throw new LaunchError('notRereadable', `${noun} ${id} has no session to resume, so nothing could have finished it by hand`)
    if (rereading.has(id) || live.has(id)) throw new LaunchError('busy', `${noun} ${id} is being read already`)
    if (run.unprovedExit != null || lingering.has(id)) throw new LaunchError('busy', `${noun} ${id} was let go without proof that its process had ended, so it cannot be read again until pid ${(run.unprovedExit ?? lingering.get(id)?.owed)?.pid} is known to be gone`)
    rereading.add(id)
    try {
      const refuse = (why: string): never => {
        throw new LaunchError('rereadRefused', `${why}; the ${noun} is unchanged`)
      }
      const dir = expandHome(run.dir, home)
      // a hermes child may have written a key into what it wrote since: result.json and events.jsonl are rewritten without any, and the result is cleared like the settle path clears it, in the text and then in every string of what was parsed
      const secrets = run.runner === 'hermes' ? await hermesSecrets(id) : []
      // the path as the child wrote it, read before the clearing replaces any key in it
      const written = run.runner === 'hermes' ? rawReportPath(await ownText(join(dir, 'result.json'))) : null
      if (closed) return refuse('the server has closed')
      await clearLogs({ dir, id }, secrets, ['result.json', 'events.jsonl'])
      const text = await ownText(join(dir, 'result.json'))
      if (text === null) return refuse(`result.json is missing from ${tildePath(dir, home)}`)
      const parsed = clearedResult(parseResult(text), secrets)
      if (!parsed.ok) return refuse(parsed.error)
      const value = parsed.value
      // the report the result names is cleared before any refusal below, so a refused re-read leaves no key in it
      const named = run.runner === 'hermes' ? written ?? reportPath(value) : reportPath(value)
      if (run.runner === 'hermes') await clearReport(value, id, secrets, named)
      const expected = run.command === 'fix-pr' ? 'pit-crew/fix-result@1' : run.command === 'fix-ci' ? 'pit-crew/fix-ci-result@1' : run.command === 'update-pr' ? 'pit-crew/update-result@1' : run.command === 'relevancy-pr' ? 'pit-crew/relevancy-result@1' : 'pit-crew/review-result@1'
      if (value.schema !== expected) return refuse(`result.json has schema ${value.schema}, but this run's result has schema ${expected}`)
      if (value.command !== run.command) return refuse(`result.json is for command ${value.command}, not ${run.command}`)
      const moved = targetMismatch(run, run.result, value) ?? reviewedMismatch(run.result, value)
      if (moved !== null) return refuse(moved)
      let reportExists: boolean | null = null
      if (named !== null) reportExists = await fs.exists(expandHome(named, home)).catch(() => false)
      // judged on its own: the stream's denials belong to the original attempt, and the owner has resolved them
      const judgement = judge({ stopped: false, restarted: false, exit: null, parsed, reportExists, denials: [], mayPost: mayPost(run.command, run.args), lastEvent: null })
      // a guard failure is the launcher's own verdict; a valid failed result carries its own error, whatever words that starts with
      const ownFailure = value.status === 'failed' && judgement.note === value.error && resultMismatch(value) === null
      if (judgement.status === 'failed' && !ownFailure && noteKind(judgement.note) !== null) return refuse(judgement.note ?? 'the result is not valid')
      const note = judgement.status === 'failed' ? judgement.note : run.note
      if (judgement.status === run.status && note === run.note && JSON.stringify(judgement.result) === JSON.stringify(run.result)) {
        return refuse('result.json has not changed since the run settled')
      }
      const changes: RunChanges = { status: judgement.status, note, result: judgement.result, resolvedByHand: true, ...await finishedReport(value, id, secrets, run.runner === 'hermes', named) }
      // a re-read that turns a scheduled run done makes it a done run from then on, whose worktree goes
      if (judgement.status === 'done' && run.worktree !== null) Object.assign(changes, await cloneResume(run))
      // the first time a failed re-read replaces the note, the note recorded at exit moves to its own field, so a later finish by hand can still tell why the run first stopped; an original with no note is kept as an empty string, so firstNote stays set and a later failure cannot be copied in as the original
      if (note !== run.note && (run as Partial<Run>).firstNote === null) changes.firstNote = run.note ?? ''
      // the later steps too: every line of events.jsonl, folded from the start
      const eventsText = await ownText(join(dir, 'events.jsonl'))
      const events = (eventsText === null ? '' : withoutKeys(eventsText, secrets, false)).split('\n').map(parseStepEvent).filter((event) => event !== null)
      if (events.length > 0) {
        Object.assign(changes, { steps: foldSteps(emptySteps(), events), ...lastStepOf(events) })
      }
      if (closed) return refuse('the server has closed')
      const updated = store.update(id, changes)
      log(`${noun} ${id} read again by hand: ${updated.status}${updated.note === null ? '' : ` (${updated.note})`}`)
      changed(updated)
      return updated
    } finally {
      rereading.delete(id)
    }
  }

  // Post it's mark (section 8, Launching runs, Blocked post): on the record before gh runs, and off it only when GitHub refused the post. Nothing is announced: the row changes when the post is recorded or when the refresh after a failure arrives
  const markPost = (id: number, posting: boolean, form?: PostForm, head?: string): void => {
    store.update(id, posting ? { postAttemptedAt: now(), postForm: form ?? null, postHead: head ?? null, markCleared: null } : { postAttemptedAt: null, postForm: null, postHead: null })
  }

  // the changes that record a post on a run's result and its step bar
  const postedChanges = (run: T, posted: Posted, at: string, ci?: CiReading): RunChanges => {
    const result = run.result
    if (store.schema !== null || result?.schema !== 'pit-crew/review-result@1') throw new LaunchError('notRunning', `${noun} ${run.id} has no review to record a post on`)
    return {
      result: { ...result, ...(ci === undefined ? {} : { ci }), posted, notPostedReason: null },
      steps: foldSteps(stepsOf(run), [{ at, step: 'post', state: 'done', note: 'posted from Pit View' }]),
      lastStepAt: at,
      step: 'post',
      stepState: 'done',
    }
  }

  const clearMark = (id: number, by: MarkCleared['by'], posted?: Posted, heads: readonly string[] = []): T => {
    const run = store.get(id)
    if (run === null) throw new LaunchError('unknownRun', `${noun} ${id} does not exist`)
    const at = now()
    const markCleared: MarkCleared = { by, at }
    const updated = options.cache.atomically(() => {
      const next = store.update(id, posted === undefined ? { postAttemptedAt: null, postForm: null, postHead: null, markCleared } : { ...postedChanges(run, posted, at), markCleared })
      if (store.schema === null) {
        const target = next as unknown as Run
        const source = `run ${id}`
        if (posted === undefined) options.cache.clearPostMark(target.repo, target.number, source)
        else options.cache.resolvePostMark(target.repo, target.number, heads, source)
      }
      return next
    })
    log(`${noun} ${id}: ${posted === undefined ? `mark of a post of unknown outcome cleared (${by === 'hand' ? 'by hand' : 'a refresh found no post on GitHub'})` : `a refresh found its post on GitHub (${posted.form}) and recorded it`}`)
    changed(updated)
    return updated
  }

  // the post Post it made for a blocked run (section 8, Launching runs, Blocked post), or the one Pit View made of a review in tandem's checked report: the run now reads as posted, and its step bar with it. Its folder is left as the worker wrote it, and a done run is never read from it again
  const recordPost = (id: number, posted: Posted, ci?: CiReading): T => {
    const run = store.get(id)
    if (run === null) throw new LaunchError('unknownRun', `${noun} ${id} does not exist`)
    const updated = store.update(id, postedChanges(run, posted, now(), ci))
    log(`${noun} ${id}: post recorded (${posted.form})`)
    changed(updated)
    return updated
  }

  // why Pit View's own post of a review in tandem's checked report posted nothing (section 8, Launching runs, Tandem): the reason on its result, an existing one, and the post step skipped with the note, so the run reads as any review that posted nothing for that reason, and never as one still on its way
  const recordNotPosted = (id: number, reason: NotPostedReason, note: string, ci?: CiReading): T => {
    const run = store.get(id)
    if (run === null) throw new LaunchError('unknownRun', `${noun} ${id} does not exist`)
    const result = run.result
    if (store.schema !== null || result?.schema !== 'pit-crew/review-result@1') throw new LaunchError('notRunning', `${noun} ${id} has no review to record a post on`)
    const at = now()
    const updated = store.update(id, {
      result: { ...result, ...(ci === undefined ? {} : { ci }), posted: null, notPostedReason: reason },
      steps: foldSteps(stepsOf(run), [{ at, step: 'post', state: 'skipped', note }]),
      lastStepAt: at,
      step: 'post',
      stepState: 'skipped',
    })
    log(`${noun} ${id}: not posted (${reason})`)
    changed(updated)
    return updated
  }

  // a sweep row's post mark (section 10, Posting, How it posts): on the sweep's record before gh runs, and off it only when GitHub refused the post, as Post it's mark is on a run
  const markRowPost = (id: number, number: number, posting: boolean): void => {
    const sweep = store.get(id) as Partial<Sweep> | null
    if (sweep === null || store.schema === null) throw new LaunchError('unknownRun', `${noun} ${id} does not exist`)
    const { [String(number)]: _was, ...others } = sweep.postAttempts ?? {}
    store.update(id, { postAttempts: posting ? { ...others, [String(number)]: now() } : others })
  }

  // the post a sweep row's button made: the row reads as posted on the sweep's record, and the sweep's folder is left as the worker wrote it
  const recordRowPost = (id: number, number: number, posted: Posted): T => {
    const sweep = store.get(id)
    if (sweep === null) throw new LaunchError('unknownRun', `${noun} ${id} does not exist`)
    const result = sweep.result
    if (store.schema === null || result?.schema !== 'pit-crew/sweep-result@1') throw new LaunchError('notRunning', `${noun} ${id} has no sweep result to record a post on`)
    const rows = result.rows.map((row) => typeof row === 'object' && row !== null && (row as Record<string, unknown>).number === number ? { ...row, posted } : row)
    const updated = store.update(id, { result: { ...result, rows } })
    log(`${noun} ${id}: post on #${number} recorded (${posted.form})`)
    changed(updated)
    return updated
  }

  const checkAll = async (): Promise<void> => {
    await Promise.all([...live.values()].map((entry) => pumpOf(entry)))
  }

  const settled = (id: number): Promise<T> => {
    const failed = unrecorded.get(id)
    if (failed !== undefined) return Promise.resolve(failed)
    const run = store.get(id)
    if (run === null) return Promise.reject(new LaunchError('unknownRun', `${noun} ${id} does not exist`))
    if (!live.has(id) && !launching.has(id) && run.status !== 'queued') return Promise.resolve(run)
    return new Promise((resolveRun) => waiters.set(id, [...(waiters.get(id) ?? []), resolveRun]))
  }

  const close = async (): Promise<void> => {
    closed = true
    line.leave(member)
    for (const entry of live.values()) clear(entry)
    // the row of each run let go unproved still says what it waits on, for the next start
    for (const { timer } of lingering.values()) timers.clear(timer)
    lingering.clear()
    // a launch or a settle may begin another before it ends, as a settle's prune does, so the wait lasts until none is left
    while (inFlightWork.size > 0) await Promise.allSettled([...inFlightWork])
  }

  const queueScheduled = (request: StartRequest, cwd: string, fields: ScheduledFields): T => {
    const run = newRow(request, options.config(), cwd, 'queued', fields)
    watching(run)
    log(`${noun} ${run.id} queued by tick ${fields.tick}: ${run.command} ${run.args.join(' ')}`)
    changed(run)
    return run
  }

  // why a scheduled tandem cannot run on the pair in this config, as the note its row carries, or null when it can run or is no scheduled tandem. Read twice: when its start begins, and again as the last thing before its spawn, after the awaits between them
  const tandemRefusal = (run: Pick<Session, 'origin' | 'runner'>, request: StartRequest, at: Config): string | null => {
    if (run.origin !== 'auto' || !isTandemRun(request.args)) return null
    const problem = tandemPairProblem(resolveModels(at.models))
    return problem === null ? null : `tandemPair: ${problem}`
  }

  // a scheduled start reads its row again, and writes to it, only while the engine is open. One that a close finds at any of its awaits (the identity check, the clone check, its turn in the line, or the worktree) is not waited for, since the first and the last reach the network, so from its next step on it reads and writes nothing of the cache: it ends no row, gives back the row as it held it in memory, and lets go of what it held in the engine and the line. The row stays queued, for the next server's scheduler to start, since a restart fails only a manual queued row; or, once its worktree was asked for, running with no process, for the next start to settle as serverRestarted
  // what a scheduled row takes from its session plan as it leaves its table: the arguments with the flags it carried, its leave to post, which a carried --no-post takes away, and the runner and session id of a resume on another runner. A plan that changes nothing changes nothing
  const sessionChangesOf = (queued: T, planned: StartRequest, changes: RunChanges): RunChanges => {
    if (planned.session === undefined) return {}
    if (planned.session.resume === null) return { sessionStart: planned.session.start }
    const runner = planned.runner ?? queued.runner
    const posting = (changes.posting ?? queued.posting) && mayPost(planned.command, planned.args)
    return {
      args: planned.args,
      posting,
      sessionStart: planned.session.start,
      ...(runner === queued.runner ? {} : { runner, sessionId: runner === 'claude' ? options.newSessionId() : null }),
    }
  }

  const startScheduled = async (id: number, request: StartRequest, changes: RunChanges, prepare: (run: T) => Promise<string>): Promise<T | null> => {
    // a closed engine has handed every row on, and reads none
    if (closed) return null
    const queued = store.get(id)
    if (queued === null || queued.status !== 'queued') return queued
    const key = store.key(request)
    if (starting.has(key)) return queued
    // the row waits, unchanged, for a later pass: the post or external hold in flight settles by itself
    if (postHeld(request) !== null || heldReason(request) !== null) return queued
    starting.add(key)
    const turn = line.takeTurn()
    try {
      const config = options.config()
      try {
        await checkIdentity(config)
      } catch (error) {
        if (closed) return queued
        // it stays queued, and the next tick's first step says why
        log(`${noun} ${id}: stays queued: ${messageOf(error)}`)
        return store.get(id)
      }
      if (closed) return queued
      try {
        checkCommand(request, config)
        await checkClone(config)
      } catch (error) {
        if (closed) return queued
        const note = `spawnFailed: ${messageOf(error)}`
        log(`${noun} ${id}: cannot start: ${note}`)
        return end(queued, { status: 'failed', finishedAt: now(), note }, 'failed to start')
      }
      if (closed) return queued
      // a scheduled tandem whose pair cannot run one is refused here, with the reason on the row, and never started as a single review
      const early = tandemRefusal(queued, request, config)
      if (early !== null) {
        log(`${noun} ${id}: cannot start: ${early}`)
        return end(queued, { status: 'failed', finishedAt: now(), note: early }, 'refused: its tandem pair cannot run')
      }
      // the session is planned before the wait, as for a start by hand: a re-review resumes the PR's latest review session, never this row's own
      const planned = await sessionPlan(request, config, changes.posting ?? queued.posting, id)
      if (closed) return queued
      const sessionChanges = sessionChangesOf(queued, planned, changes)
      // as for any start: a check made before a wait is stale after it, so one that waited stays queued for a later tick
      const waited = turn.behind()
      await turn.ahead
      if (closed) return queued
      const current = options.config()
      const fresh = store.get(id)
      if (fresh === null || fresh.status !== 'queued') return fresh
      line.admit()
      if (waited || line.waits('review', current) || !autoReviewStarts(fresh.reason, current) || unbound(request.repo, config.viewer, current) !== null || postHeld(request) !== null || heldReason(request) !== null) return fresh
      const attempt = line.reserve('review')
      line.opened(1)
      turn.decided()
      launching.set(id, false)
      try {
        const marked = store.update(id, { ...changes, ...sessionChanges, status: 'running', startedAt: now() })
        watching(marked)
        changed(marked)
        const stopAsked = (): boolean => launching.get(id) === true
        // a server shutting down leaves the row running with no process and no worktree recorded, for recovery to settle; a worktree made after the close is the worktree sweep's to remove, by its name
        const leftForRecovery = (): T => {
          launching.delete(id)
          log(`${noun} ${id}: not started: the server has closed; its row stays running for the next start to settle`)
          return marked
        }
        let path: string
        try {
          path = await prepare(marked)
        } catch (error) {
          if (closed) return leftForRecovery()
          const stopped = stopAsked()
          launching.delete(id)
          if (stopped) return end(marked, { status: 'stopped', finishedAt: now() }, 'stopped before it started')
          const note = `worktreeFailed: ${messageOf(error)}`
          log(`${noun} ${id}: cannot start: ${note}`)
          return end(marked, { status: 'failed', finishedAt: now(), note }, 'failed to make its worktree')
        }
        if (closed) return leftForRecovery()
        const placed = store.update(id, { cwd: tildePath(path, home), worktree: tildePath(path, home) })
        // nothing is awaited between this reading and the launch taking over the mark
        if (stopAsked()) {
          launching.delete(id)
          return end(placed, { status: 'stopped', finishedAt: now() }, 'stopped before it started')
        }
        try {
          return await launch(planned, current, path, placed, { slot: 'review', attempt, viewer: current.viewer }, fresh.startedAt)
        } catch (error) {
          // a close during the launch's own awaits before its spawn: launch has let go of the mark and written nothing, and the row stays running, with its worktree, for recovery
          if (closed) return placed
          throw error
        }
      } catch (error) {
        launching.delete(id)
        throw error
      } finally {
        line.opened(-1)
        line.release(attempt)
        line.admit()
      }
    } finally {
      turn.decided()
      starting.delete(key)
    }
  }

  const mustGet = (id: number): T => {
    const run = store.get(id)
    if (run === null) throw new LaunchError('unknownRun', `${noun} ${id} does not exist`)
    return run
  }

  const skipQueued = (id: number, note: string): T => end(mustGet(id), { status: 'skipped', finishedAt: now(), note }, 'skipped')

  const annotate = (id: number, changes: Pick<RunChanges, 'worktree' | 'note'>): T => {
    const run = store.update(id, changes)
    changed(run)
    return run
  }

  const resumeInClone = async (id: number): Promise<T> => {
    const run = mustGet(id)
    // a run that never reached its spawn has no session to name
    const changes = run.resume === null ? {} : await cloneResume(run)
    if (changes.resume === undefined) return run
    const updated = store.update(id, changes)
    changed(updated)
    return updated
  }

  const busy = (target: { repo: string, number?: number }): boolean => starting.has(store.key(target)) || store.inFlight(target) || holds.has(store.key(target))

  const sessionLive = (sessionId: string, except?: number): boolean => store.running().some((run) => run.sessionId === sessionId && run.id !== except)

  const hold = (target: { repo: string, number?: number }, reason: string, own = false): HoldResult => {
    const key = store.key(target)
    const existing = holds.get(key)
    if (existing !== undefined) return { ok: false, reason: existing.reason }
    if (!own && (starting.has(key) || store.inFlight(target))) return { ok: false, reason: store.busyText(target) }
    const token = Symbol(key)
    holds.set(key, { token, reason })
    return {
      ok: true,
      token,
      release: () => {
        if (holds.get(key)?.token !== token) return
        holds.delete(key)
      },
    }
  }

  return { start, stop, reread, markPost, clearMark, recordPost, recordNotPosted, markRowPost, recordRowPost, recover, drain: line.admit, check: checkAll, settled, queueing: line.queueing, flushed: line.flushed, close, queueScheduled, startScheduled, skipQueued, annotate, resumeInClone, busy, hold, sessionLive }
}
