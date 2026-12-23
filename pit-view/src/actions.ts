// src/actions.ts
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Cache, MarkCleared, Run } from './cache.ts'
import { isHeadNotOnRecord } from './cache.ts'
import type { Config, RunnerName } from './config.ts'
import type { StartedContext, WaitingView } from './context.ts'
import { ciRunning, ciStateOf, deriveIssues, deriveMerge, isBotLogin, isMine, isPrimaryBase, offersMerge, p3OfferFor } from './derive.ts'
import type { CiReading } from './derive.ts'
import type { MergeAuthor } from '../public/mergeoffer.ts'
import { GhError, GhTimeoutError, refusedByGitHubText, withinDeadline, WriteIdentityError } from './github.ts'
import type { Gh, GhErrorKind, RawOpenPr, WriteLimits } from './github.ts'
import { awaitsCheckedPost, currentOffers, isHttpUrl, isTandemRun, markReading, markRunOf, notPostedReasons, offersFix, postArgs, recommendedFormOf, relevancyCheckOf, stackRunCover, unknownMark } from './launcher.ts'
import type { NotPostedReason, Posted, PostForm, PostGuard, ReviewResult, RunView, SweepOffer, UpdateAction } from './launcher.ts'
import { namesInText, resolveModels, scanRegistry } from './models.ts'
import type { ModelRole } from './models.ts'
import type { PostedTextHit } from './models.ts'
import { parseReviewedCommit, prReportName, readReport, reportHash, ReportReadError } from './reports.ts'
import { p3Requests } from './p3.ts'
import { sweepOfferOf } from './sweeps.ts'
import { postGate, recordHitsInText, tandemStateProblem } from './tandem.ts'
import type { CheckedCopy, GateFacts } from './tandem.ts'
import type { SweepView } from './sweeps.ts'

// direct actions (section 9 of DESIGN.md): explicit GitHub writes on the viewer's own open PRs, and Merge alone on a bot's open PR that reads Ready, each through gh with the viewer's own token. This module decides whether an action is allowed and what gh is asked; it never trusts the page, so every rule is checked here again. merge is always a squash into the repository's primary branch; the method is fixed, not a setting, and a PR whose base is anything else (a stacked PR's parent, a release branch) is refused. update writes nothing itself: it starts an agent session through the launcher, which brings the PR's branch up to date with the primary branch and pushes it. resolveConflicts is that same session, asked for on a PR the cache holds as conflicting. close closes the PR without merging it, offered only once the latest relevancy check of its current head found it irrelevant, and takes the one comment Pit View ever posts besides a review report: the closing comment the viewer confirmed, which may be empty. No action approves, and no other action comments. resolveP3 writes nothing itself either: on an approved PR of the viewer's whose approver's latest post names P3 findings, it starts a Resolve P3s session through the launcher, which branches from the PR's head, pushes a new branch, and opens a PR from it to the primary branch (section 8 of DESIGN.md, Resolve P3s)
export const actionNames = ['merge', 'markReady', 'convertToDraft', 'requestReview', 'update', 'resolveConflicts', 'close', 'resolveP3'] as const
export type ActionName = typeof actionNames[number]

// every request names the repository the confirmation displayed; a merge also names the full head SHA and the base branch it displayed, an update or a resolveConflicts all of those and the viewer, and a requestReview whether the PR it displayed was a draft, which decides whether it is marked ready first
// freshSession is the owner's Start in a fresh session and runner the provider they held it to, each present only when it is chosen
type SessionRequest<A extends UpdateAction> = { action: A, repo: string, viewer: string, headSha: string, base: string, freshSession?: true, runner?: RunnerName }
export type ActionRequest =
  | { action: 'merge', repo: string, headSha: string, base: string }
  | SessionRequest<'update'>
  | SessionRequest<'resolveConflicts'>
  | { action: 'markReady', repo: string }
  | { action: 'convertToDraft', repo: string }
  | { action: 'requestReview', repo: string, reviewer: string, draft: boolean }
  // the relevancy check the confirmation showed, by its run, and the closing comment cleaned, empty for none
  | { action: 'close', repo: string, viewer: string, headSha: string, runId: number, comment: string }
  // the head, the primary branch, the new branch, and the findings the confirmation showed, every one of which must still be the offer's
  | { action: 'resolveP3', repo: string, viewer: string, headSha: string, base: string, branch: string, findings: string[] }

// an update or a resolveConflicts answers once its session has started, with the run. markedReady is set only on a requestReview that took a draft out of draft before requesting the review
export type ActionResult =
  | { number: number, action: Exclude<ActionName, UpdateAction | 'resolveP3'>, done: true, reviewer?: string, markedReady?: true }
  | { number: number, action: 'resolveP3', started: true, run: RunView }
  // with what the session started in
  | { number: number, action: UpdateAction, started: true, run: RunView, context: StartedContext | null }
  // the session it goes to is busy, so nothing has started yet
  | { number: number, action: UpdateAction, started: false, waiting: WaitingView }

// the actions that start the Update session rather than write through gh
const updateActions: readonly string[] = ['update', 'resolveConflicts'] satisfies UpdateAction[]
const isUpdateAction = (action: string): action is UpdateAction => updateActions.includes(action)

export type ActionErrorCode =
  | 'badRequest' | 'unknownRun' | 'notOpen' | 'notYours' | 'notAllowed' | 'stale' | 'identityMismatch' | 'identityUnknown' | 'busy' | 'ghFailed'

export class ActionError extends Error {
  override name = 'ActionError'
  code: ActionErrorCode
  // gh's error kind, for a write GitHub refused
  errorKind: GhErrorKind | null
  // fields the refusal carries beside its message, for a page that acts on them (a post refused over the scan carries its hit set and the report hash)
  detail: Record<string, unknown> | null
  constructor (code: ActionErrorCode, message: string, errorKind: GhErrorKind | null = null, detail: Record<string, unknown> | null = null) {
    super(message)
    this.code = code
    this.errorKind = errorKind
    this.detail = detail
  }
}

// why a merge of this cached PR is not allowed, or null when it is: the page's rule (mergeOfferedTo in public/mergeoffer.ts) applied to the row the PR derives to, for the viewer's own PR or a bot's, then the primary-branch check, so the page offers Merge exactly when this allows it
export const mergeRefusal = (number: number, pr: RawOpenPr, defaultBranch: string | null, author: MergeAuthor = 'viewer'): ActionError | null => {
  const issues = deriveIssues(pr)
  const primary = isPrimaryBase(pr.baseRefName, defaultBranch)
  const merge = deriveMerge(pr, issues, primary)
  if (merge.state === 'draft') {
    return new ActionError('notAllowed', author === 'bot' ? `#${number} is a draft; Pit View merges a bot's PR only once it is not a draft` : `#${number} is a draft; mark it ready for review before merging`)
  }
  if (!offersMerge(pr, merge, issues, primary, author)) {
    if (!primary && offersMerge(pr, merge, issues, true, author)) {
      return new ActionError('notAllowed', `#${number} targets ${pr.baseRefName}, not the primary branch (${defaultBranch ?? 'master or main'}); Pit View merges only into the primary branch`)
    }
    if (author === 'bot' && merge.state === 'checking') {
      return new ActionError('notAllowed', `#${number} is a bot's PR that GitHub is still checking; Pit View merges a bot's PR only once its merge state is Ready`)
    }
    return new ActionError('notAllowed', `#${number} is not ready to merge: its merge state is ${merge.label}${issues.length === 0 ? '' : ` (${issues.map((issue) => issue.label).join(', ')})`}`)
  }
  return null
}

// whose PR this is for the direct actions: the viewer's own, a bot's (its author login holds an entry of config.bots), or anyone else's. An unset viewer owns nothing and acts on nothing, a bot's PR included
const authorKind = (login: string, config: Config): MergeAuthor => {
  if (config.viewer === '') return 'other'
  if (sameLogin(login, config.viewer)) return 'viewer'
  return isBotLogin(login, config) ? 'bot' : 'other'
}

const usage = 'send { "action": "merge", "repo": "<owner/name shown>", "headSha": "<full head SHA shown>", "base": "<base branch shown>" }, { "action": "update" | "resolveConflicts", "repo": "<owner/name shown>", "viewer": "<login shown>", "headSha": "<full head SHA shown>", "base": "<base branch shown>", "freshSession": true | false, "runner": "claude" | "codex" }, { "action": "markReady" | "convertToDraft", "repo": "<owner/name shown>" }, { "action": "requestReview", "repo": "<owner/name shown>", "reviewer": "<login from people>", "draft": <whether the PR shown was a draft> }, { "action": "close", "repo": "<owner/name shown>", "viewer": "<login shown>", "headSha": "<full head SHA shown>", "runId": <the relevancy check\'s run shown>, "comment": "<the closing comment, optional>" }, or { "action": "resolveP3", "repo": "<owner/name shown>", "viewer": "<login shown>", "headSha": "<full head SHA shown>", "base": "<primary branch shown>", "branch": "<new branch shown>", "findings": ["<each P3 shown>"] }'

// "a", "a or b", "a, b, or c": the words for a choice among the items
export const orList = (items: readonly string[]): string =>
  items.length <= 2 ? items.join(' or ') : `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}`

// one name as it is, two joined with and, three or more with the Oxford comma and and
const andList = (items: readonly string[]): string =>
  items.length <= 2 ? items.join(' and ') : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

// the closing comment's bound, in characters as a reader counts them
export const maxCloseComment = 2000

// the closing comment as it is posted: line breaks made plain, every control character but a line break and a tab removed, and the ends trimmed, so an empty or blank box is no comment at all
export const cleanComment = (text: string): string =>
  text.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim()

// the body, checked field by field: an unknown field is refused rather than ignored
export const parseAction = (body: unknown): ActionRequest => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ActionError('badRequest', usage)
  const { action, repo, reviewer, headSha, base, viewer, runId, comment, draft, branch, findings, freshSession, runner, ...rest } = body as Record<string, unknown>
  if (typeof action !== 'string' || !actionNames.includes(action as ActionName)) {
    throw new ActionError('badRequest', `action must be one of ${orList(actionNames)}; ${usage}`)
  }
  // Close PR's closing comment is the only comment an action takes
  if (action !== 'close' && comment !== undefined) throw new ActionError('badRequest', `${action} takes no comment; ${usage}`)
  if (action !== 'close' && runId !== undefined) throw new ActionError('badRequest', `${action} takes no runId; ${usage}`)
  // the draft state the confirmation showed is a review request's alone
  if (action !== 'requestReview' && draft !== undefined) throw new ActionError('badRequest', `${action} takes no draft; ${usage}`)
  // the new branch and the findings are a resolveP3's alone
  if (action !== 'resolveP3' && branch !== undefined) throw new ActionError('badRequest', `${action} takes no branch; ${usage}`)
  if (action !== 'resolveP3' && findings !== undefined) throw new ActionError('badRequest', `${action} takes no findings; ${usage}`)
  // Start in a fresh session is the Update session's alone
  if (freshSession !== undefined && !isUpdateAction(action)) throw new ActionError('badRequest', `${action} takes no freshSession; ${usage}`)
  if (freshSession !== undefined && typeof freshSession !== 'boolean') throw new ActionError('badRequest', `freshSession must be true or false; ${usage}`)
  // and so is the provider it is held to
  if (runner !== undefined && !isUpdateAction(action)) throw new ActionError('badRequest', `${action} takes no runner; ${usage}`)
  if (runner !== undefined && runner !== 'claude' && runner !== 'codex') throw new ActionError('badRequest', `runner must be claude or codex; ${usage}`)
  const extra = Object.keys(rest)[0]
  if (extra !== undefined) throw new ActionError('badRequest', `unknown field ${extra}; ${usage}`)
  if (typeof repo !== 'string' || repo === '') throw new ActionError('badRequest', `${action} needs repo, the repository the confirmation showed; ${usage}`)
  if (action === 'close') {
    if (reviewer !== undefined) throw new ActionError('badRequest', `close takes no reviewer; ${usage}`)
    if (base !== undefined) throw new ActionError('badRequest', `close takes no base; ${usage}`)
    if (typeof viewer !== 'string' || viewer === '') throw new ActionError('badRequest', `close needs viewer, the login the confirmation showed; ${usage}`)
    if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/i.test(headSha)) throw new ActionError('badRequest', `close needs headSha, the full 40-character head SHA the confirmation showed; ${usage}`)
    if (!Number.isInteger(runId) || (runId as number) < 1) throw new ActionError('badRequest', `close needs runId, the relevancy check the confirmation showed; ${usage}`)
    if (comment !== undefined && typeof comment !== 'string') throw new ActionError('badRequest', `comment must be a string; ${usage}`)
    const cleaned = comment === undefined ? '' : cleanComment(comment)
    const length = [...cleaned].length
    if (length > maxCloseComment) throw new ActionError('badRequest', `comment must be at most ${maxCloseComment.toLocaleString('en-US')} characters; it has ${length.toLocaleString('en-US')}`)
    return { action, repo, viewer, headSha: headSha.toLowerCase(), runId: runId as number, comment: cleaned }
  }
  if (action === 'resolveP3') {
    if (reviewer !== undefined) throw new ActionError('badRequest', `resolveP3 takes no reviewer; ${usage}`)
    if (typeof viewer !== 'string' || viewer === '') throw new ActionError('badRequest', `resolveP3 needs viewer, the login the confirmation showed; ${usage}`)
    if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/i.test(headSha)) throw new ActionError('badRequest', `resolveP3 needs headSha, the full 40-character head SHA the confirmation showed; ${usage}`)
    if (typeof base !== 'string' || base === '' || typeof branch !== 'string' || branch === '') throw new ActionError('badRequest', `resolveP3 needs base and branch, the primary branch and the new branch the confirmation showed; ${usage}`)
    if (!Array.isArray(findings) || findings.length === 0 || !findings.every((finding) => typeof finding === 'string')) throw new ActionError('badRequest', `resolveP3 needs findings, the P3 findings the confirmation showed, as a list of strings; ${usage}`)
    return { action, repo, viewer, headSha: headSha.toLowerCase(), base, branch, findings: findings as string[] }
  }
  if (!isUpdateAction(action) && viewer !== undefined) throw new ActionError('badRequest', `${action} takes no viewer; ${usage}`)
  if (isUpdateAction(action)) {
    if (reviewer !== undefined) throw new ActionError('badRequest', `${action} takes no reviewer; ${usage}`)
    if (typeof viewer !== 'string' || viewer === '') throw new ActionError('badRequest', `${action} needs viewer, the login the confirmation showed; ${usage}`)
    if (typeof headSha !== 'string' || typeof base !== 'string' || base === '') throw new ActionError('badRequest', `${action} needs headSha and base, the head and base branch the confirmation showed; ${usage}`)
    if (!/^[0-9a-f]{40}$/i.test(headSha)) throw new ActionError('badRequest', `headSha must be the full 40-character head SHA the confirmation showed; ${usage}`)
    return { action, repo, viewer, headSha: headSha.toLowerCase(), base, ...(freshSession === true ? { freshSession } : {}), ...(runner === undefined ? {} : { runner }) }
  }
  if (action === 'merge') {
    if (reviewer !== undefined) throw new ActionError('badRequest', `merge takes no reviewer; ${usage}`)
    if (typeof headSha !== 'string' || typeof base !== 'string' || base === '') throw new ActionError('badRequest', `merge needs headSha and base, the head and base branch the confirmation showed; ${usage}`)
    if (!/^[0-9a-f]{40}$/i.test(headSha)) throw new ActionError('badRequest', `headSha must be the full 40-character head SHA the confirmation showed; ${usage}`)
    return { action, repo, headSha: headSha.toLowerCase(), base }
  }
  if (headSha !== undefined) throw new ActionError('badRequest', `${action} takes no headSha; ${usage}`)
  if (base !== undefined) throw new ActionError('badRequest', `${action} takes no base; ${usage}`)
  if (action === 'requestReview') {
    if (typeof reviewer !== 'string' || reviewer === '') throw new ActionError('badRequest', `requestReview needs a reviewer; ${usage}`)
    if (typeof draft !== 'boolean') throw new ActionError('badRequest', `requestReview needs draft, true or false as the confirmation showed the PR; ${usage}`)
    return { action, repo, reviewer, draft }
  }
  if (reviewer !== undefined) throw new ActionError('badRequest', `${action} takes no reviewer; ${usage}`)
  return { action: action as 'markReady' | 'convertToDraft', repo }
}

// exactly what gh is asked for each action that writes through gh. Close is `gh pr close`, which never merges, with no --delete-branch, so the branch is kept and the PR can be reopened; its comment rides along only when the box held one. Merge uses GitHub's REST merge endpoint rather than `gh pr merge`: that endpoint refuses when branch rules require a queue, so one click cannot silently enable auto-merge or enqueue anything. The method is fixed to squash. The merge carries the head SHA the viewer's confirmation showed as GitHub's `sha` precondition, so a push after that is refused by GitHub (409) instead of merged.
export const ghArgs = (repo: string, number: number, request: Exclude<ActionRequest, { action: UpdateAction | 'resolveP3' }>, headSha = ''): string[] => {
  switch (request.action) {
    case 'merge': return ['api', '--method', 'PUT', `repos/${repo}/pulls/${number}/merge`, '-f', 'merge_method=squash', '-f', `sha=${headSha}`]
    case 'markReady': return ['pr', 'ready', String(number), '--repo', repo]
    case 'convertToDraft': return ['pr', 'ready', String(number), '--undo', '--repo', repo]
    case 'requestReview': return ['api', '--method', 'POST', `repos/${repo}/pulls/${number}/requested_reviewers`, '-f', `reviewers[]=${request.reviewer}`]
    case 'close': return ['pr', 'close', String(number), '--repo', repo, ...(request.comment === '' ? [] : ['--comment', request.comment])]
  }
}

// the one PR read live just before a merge, read-only, through the token the write then uses
type LivePr = { state?: string, draft?: boolean, merged?: boolean, mergeable?: boolean | null, mergeable_state?: string, base?: { ref?: string }, head?: { sha?: string } }

// the live states a merge may proceed from: GitHub's mergeable answers, never unknown or unstable
const liveMergeableStates: readonly string[] = ['clean', 'has_hooks']

const refuseIfMoved = (number: number, live: LivePr, base: string, headSha: string): void => {
  if (live.state !== 'open' || live.merged === true) throw new ActionError('notAllowed', `#${number} is no longer open; nothing was merged`)
  if (live.base?.ref !== base) throw new ActionError('notAllowed', `#${number} now targets ${live.base?.ref ?? 'another branch'}, not ${base} as you saw; nothing was merged`)
  if (live.head?.sha !== headSha) throw new ActionError('notAllowed', `#${number} has new commits since you saw it; nothing was merged`)
  if (live.draft === true) throw new ActionError('notAllowed', `#${number} is a draft now; nothing was merged`)
  if (live.mergeable !== true || !liveMergeableStates.includes(live.mergeable_state ?? '')) throw new ActionError('notAllowed', `#${number} is not mergeable right now (${live.mergeable_state ?? 'unknown'}); nothing was merged`)
}

// Close PR's live read, in refuseIfMoved's shape: a PR that closed, was retargeted away from the base the check judged, or moved on is not closed
const refuseIfCloseMoved = (number: number, live: LivePr, base: string, headSha: string): void => {
  if (live.state !== 'open' || live.merged === true) throw new ActionError('notAllowed', `#${number} is no longer open; nothing was closed`)
  if (live.base?.ref !== base) throw new ActionError('notAllowed', `#${number} now targets ${live.base?.ref ?? 'another branch'}, not ${base}, the base the relevancy check judged; nothing was closed`)
  if (live.head?.sha !== headSha) throw new ActionError('notAllowed', `#${number} has new commits since you saw it; nothing was closed`)
}

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

// Post it (section 8, Launching runs, Blocked post): everything its confirmation showed comes back, and nothing else is taken from the page
// reviewedSha is set only by the post button, for a stored report
// the override of the scan, sent only by a click on Post that was shown a refusal: the terms that refusal named and the hash of the report it scanned. Nothing that posts unattended builds one
export type PostAllow = { terms: string[], reportHash: string }
export type PostRequest = { repo: string, viewer: string, number: number, headSha: string, form: PostForm, reviewedSha?: string, allow?: PostAllow }
export type PostResult = { number: number, runId: number, posted: Posted, run: RunView | null }
// the post button on a sweep row answers with the sweep it posted from and the sweep as recorded after the post, null when the record failed
export type SweepPostResult = { number: number, sweepId: number, posted: Posted, sweep: SweepView | null }

const formWords: Readonly<Record<PostForm, string>> = { approve: 'an approval', requestChanges: 'a request for changes', comment: 'a comment' }

const postUsage = 'send { "repo": "<owner/name shown>", "viewer": "<login shown>", "number": 106, "headSha": "<full head SHA shown>", "form": "approve" | "requestChanges" | "comment" } as the confirmation showed them, and for a stored report also "reviewedSha": "<full SHA of the commit the review read>"; after a refusal over the scan, a second request may add "allow": { "terms": ["<each term the refusal named>"], "reportHash": "<the reportHash the refusal carried>" }'

const sweepPostUsage = 'send { "repo": "<owner/name shown>", "viewer": "<login shown>", "number": 114, "headSha": "<full head SHA shown>", "reviewedSha": "<full SHA of the commit the sweep\'s reviewer read>", "form": "approve" | "requestChanges" | "comment" } as the confirmation showed them; after a refusal over the scan, a second request may add "allow": { "terms": ["<each term the refusal named>"], "reportHash": "<the reportHash the refusal carried>" }'

// the post button on a sweep row takes the stored report's body, and always names the commit the report reviewed
export const parseSweepPost = (body: unknown): PostRequest & { reviewedSha: string } => {
  let request: PostRequest
  try {
    request = parsePost(body)
  } catch (error) {
    if (error instanceof ActionError && error.code === 'badRequest') throw new ActionError('badRequest', error.message.replace(postUsage, sweepPostUsage))
    throw error
  }
  if (request.reviewedSha === undefined) throw new ActionError('badRequest', sweepPostUsage)
  return { ...request, reviewedSha: request.reviewedSha }
}

export const parsePost = (body: unknown): PostRequest => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ActionError('badRequest', postUsage)
  const { repo, viewer, number, headSha, form, reviewedSha, allow, ...rest } = body as Record<string, unknown>
  const extra = Object.keys(rest)[0]
  if (extra !== undefined) throw new ActionError('badRequest', `unknown field ${extra}; ${postUsage}`)
  if (typeof repo !== 'string' || repo === '' || typeof viewer !== 'string' || viewer === '' || typeof number !== 'number' || !Number.isInteger(number) || number < 1 ||
    typeof headSha !== 'string' || !/^[0-9a-f]{40}$/i.test(headSha) || (form !== 'approve' && form !== 'requestChanges' && form !== 'comment')) throw new ActionError('badRequest', postUsage)
  // present only on the post button's request, for a stored report: the full commit the report says it reviewed, which is the head only until the head moves
  if ('reviewedSha' in (body as object) && (typeof reviewedSha !== 'string' || !/^[0-9a-f]{40}$/i.test(reviewedSha))) throw new ActionError('badRequest', postUsage)
  // present only on the second click of a refused post: the list of terms the refusal named, with no count cap of its own (the exact-set comparison against the scan is the guard, and the request body limit bounds the size), and the 64-character hash of the report that was scanned, and nothing else
  const override = 'allow' in (body as object) ? parseAllow(allow) : undefined
  return { repo, viewer, number, headSha: headSha.toLowerCase(), form, ...(typeof reviewedSha === 'string' ? { reviewedSha: reviewedSha.toLowerCase() } : {}), ...(override === undefined ? {} : { allow: override }) }
}

// Clear mark (section 8 of DESIGN.md, Launching runs, Clearing the mark): what its confirmation showed, which comes back whole, so a change in any of it refuses the clear
export type ClearMarkRequest = { repo: string, viewer: string, number: number, form: PostForm | null, attemptedAt: string }
export type ClearMarkResult = { number: number, runId: number, run: RunView }

const clearMarkUsage = 'send { "repo": "<owner/name shown>", "viewer": "<login shown>", "number": 106, "form": "approve" | "requestChanges" | "comment" | null, "attemptedAt": "<ISO timestamp shown>" } as the confirmation showed them, form being the form the post was begun as, null when it was not recorded'

export const parseClearMark = (body: unknown): ClearMarkRequest => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ActionError('badRequest', clearMarkUsage)
  const { repo, viewer, number, form, attemptedAt, ...rest } = body as Record<string, unknown>
  const extra = Object.keys(rest)[0]
  if (extra !== undefined) throw new ActionError('badRequest', `unknown field ${extra}; ${clearMarkUsage}`)
  if (typeof repo !== 'string' || repo === '' || typeof viewer !== 'string' || viewer === '' || typeof number !== 'number' || !Number.isInteger(number) || number < 1 ||
    (form !== null && form !== 'approve' && form !== 'requestChanges' && form !== 'comment') || typeof attemptedAt !== 'string' || attemptedAt === '') throw new ActionError('badRequest', clearMarkUsage)
  return { repo, viewer, number, form, attemptedAt }
}

const parseAllow = (value: unknown): PostAllow => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ActionError('badRequest', postUsage)
  const { terms, reportHash, ...rest } = value as Record<string, unknown>
  if (Object.keys(rest).length > 0 || !Array.isArray(terms) || !terms.every((term) => typeof term === 'string' && term !== '' && term.length <= 300) ||
    typeof reportHash !== 'string' || !/^[0-9a-f]{64}$/i.test(reportHash)) throw new ActionError('badRequest', postUsage)
  return { terms: terms as string[], reportHash: reportHash.toLowerCase() }
}

// whether the override names exactly the terms the scan found now, in a report of the hash it was shown: the order and a repeated term do not matter, and a term more or fewer does
const overrides = (allow: PostAllow | undefined, found: readonly string[], hash: string): boolean => {
  if (allow === undefined || allow.reportHash !== hash) return false
  const named = new Set(allow.terms)
  return named.size === found.length && found.every((term) => named.has(term))
}

// the refusal over the scan: every term the override will cover is named, the first three each with the text around it and the rest by name alone so the text stays bounded, then the way out; the hit set and hash the page sends back on its second click ride in the body, and the page sends only terms the words name
const scanRefusal = (reportPath: string, hits: readonly PostedTextHit[], hash: string): ActionError => {
  const withContext = hits.slice(0, 3).map((hit) => `"${hit.term}" (${hit.context})`)
  const rest = hits.slice(3).map((hit) => `"${hit.term}"`)
  const shown = [...withContext, ...(rest.length === 0 ? [] : [`also ${andList(rest)}`])]
  const named = andList(shown)
  return new ActionError('notAllowed', `the saved report ${reportPath} contains ${named}, and a posted report normally never mentions the involvement of AI, a model, a runner, or a provider; nothing was posted. Post again to post it as it is, edit that text out of the report, or start a new review`, null, { hits, reportHash: hash })
}

// the reviews on a PR, read live just before a post, one line each: login, commit, and state
const reviewsArgs = (repo: string, number: number): string[] => ['api', '--paginate', `repos/${repo}/pulls/${number}/reviews`, '--jq', '.[] | [.user.login, .commit_id, .state] | @tsv']

// the checks on one commit that are still running, read live just before Pit View's own post of a review in tandem's report, one name a line: GitHub's newest check run of each name that has not completed, and each commit status still pending. Empty when CI on the commit has finished, whatever it concluded, or has nothing to run
const runningChecksArgs = (repo: string, sha: string): string[][] => [
  ['api', '--paginate', `repos/${repo}/commits/${sha}/check-runs?per_page=100`, '--jq', '.check_runs[] | select(.status != "completed") | .name'],
  ['api', '--paginate', `repos/${repo}/commits/${sha}/status?per_page=100`, '--jq', '.statuses[] | select(.state == "pending") | .context'],
]

// a decided review of this head by this login, so a post would be a second one
export const reviewedHead = (lines: string, viewer: string, headSha: string): boolean =>
  lines.split('\n').some((line) => {
    const [login, commit, state] = line.split('\t')
    return login !== undefined && sameLogin(login, viewer) && commit?.toLowerCase() === headSha && (state === 'APPROVED' || state === 'CHANGES_REQUESTED')
  })

// GitHub answered and refused, so nothing landed; a lost connection, a 5xx, or anything else gh says leaves the post's fate unknown
const refusedByGitHub = (error: unknown): boolean => error instanceof GhError && refusedByGitHubText(error.kind, error.stderr)

// how long the post path waits for gh: a read (the token, the account lookup, a read before the write) and the write itself. Applied to the post only; every other gh call keeps the runner's own behavior
export const postReadDeadlineMs = 30_000
export const postWriteDeadlineMs = 60_000
// how long the post waits for each of its local file steps while it holds the PR: the read of the report, the creation of its private copy, and the removal of that copy
export const postFileDeadlineMs = 30_000

// the post's deadlines: the gh ones, and fileMs for its local file steps (postFileDeadlineMs when absent)
export type PostDeadlines = WriteLimits & { fileMs?: number }

// the local file steps of a post, which tests replace to hold one open: the read of the saved report's text, the private copy made from it, and the removal of that copy's folder
export type PostFiles = {
  readReport: (folder: string, name: string) => Promise<string>
  makeCopy: (tempFolder: string, text: string) => Promise<{ folder: string, path: string }>
  removeCopy: (folder: string) => Promise<void>
}

// a local file step that did not finish within its deadline and was abandoned
class FileTimeoutError extends Error {
  override name = 'FileTimeoutError'
}

const readTimedOutMessage = 'GitHub did not answer in time; nothing was posted'

// the refusal for a PR whose earlier post from Pit View may have landed, whichever run or sweep began it
// the refusal for a PR with an unresolved mark: a post begun whose outcome is not known, or a post on record without the head it went onto (source names which)
const markedText = (number: number, source: string): string => isHeadNotOnRecord(source)
  ? `a post on #${number} by ${source.slice(0, source.lastIndexOf(','))} is on record, but not the head it went onto, so no head of #${number} is offered; nothing was posted. Check #${number} on GitHub`
  : `a post on #${number} was begun earlier and may have landed; nothing was posted. Check #${number} on GitHub`
// the refusal for a head of a PR that a post is already on record at, whichever review, sweep, or button made it
const postedText = (number: number, head: string): string => `a post on #${number} at ${head.slice(0, 7)} is already on record, and each head of a PR is posted on once; nothing was posted. A review of a newer commit can be posted`
const writeTimedOutMessage = 'The post to GitHub timed out and may or may not have gone through. Check the pull request before posting again.'

export type ActionsOptions = {
  cache: Cache
  gh: Gh
  // the post's deadlines, for tests to shorten; the named constants when absent
  postDeadlines?: PostDeadlines
  // the post's local file steps, for tests to hold open; the real file system when absent
  postFiles?: PostFiles
  // the config in effect, read afresh at every action
  config: () => Config
  // starts the targeted refresh of one PR, in the repository the write used, that is certain to start after the write (the poller's refreshPrAfterWrite); not awaited
  refreshPr: (repo: string, number: number) => Promise<unknown>
  // starts the Update session through the launcher, labeled for the action that asked for it, which makes the identity, clone, and one-run-per-PR checks and throws LaunchError when one refuses
  startUpdate: (number: number, request: Extract<ActionRequest, { action: UpdateAction }>) => Promise<{ run: RunView, context: StartedContext | null } | { waiting: WaitingView }>
  // starts a Resolve P3s session through the launcher (resolveP3Request), with the same checks, pinned to the head and the primary branch the confirmation displayed and handed the requests built from the offer
  startResolveP3: (repo: string, number: number, headSha: string, base: string, branch: string, requests: string) => Promise<RunView>
  // the folder reportsDir resolves to, read afresh at every post
  reportsFolder: () => string
  // the body stored for a report, keyed by its hash; null means the report was not imported
  storedReportBody?: (repo: string, number: number, hash: string) => string | null
  // where a post's private copy of its report goes
  tempFolder: string
  // puts a run's mark on the record just before gh writes and takes it off when GitHub refused; a failure to put it there stops the post
  markPost: (id: number, posting: boolean, form?: PostForm, head?: string) => void
  // records a post on its run, with the PR's CI as Pit View's own post read it; a failure here is logged, since the post has landed by then, and the mark keeps it from being made twice
  recordPost: (id: number, posted: Posted, ci?: CiReading) => RunView
  // the same two for a row of a sweep, by the sweep's id and the row's PR
  markSweepPost: (id: number, number: number, posting: boolean) => void
  recordSweepPost: (id: number, number: number, posted: Posted) => SweepView
  // the posts in flight, shared with the launcher: held from before a post's first asynchronous step until its write has settled and been recorded or has failed, during which the launcher admits no run of the PR and no stack run covering it
  posts: PostGuard
  // what the conductor left of a review in tandem, for the check before any post: whether it ended degraded, its consolidation record as checked, and what the check could not accept; null when it left nothing readable, which refuses the post
  tandemFacts: (run: Run) => Promise<GateFacts | null>
  // the checked copy a review in tandem's conductor handed to Pit View's own post (readCheckedCopy in src/tandem.ts), null when it is missing or is not the text the check passed
  checkedCopy: (run: Run) => Promise<CheckedCopy | null>
  // records on a run why Pit View's own post of its checked report posted nothing, with the note its post step shows
  recordNotPosted: (id: number, reason: NotPostedReason, note: string, ci?: CiReading) => void
  // takes a post of unknown outcome's mark off a run and its PR in one transaction, by the owner's Clear mark or by a refresh that found no post on GitHub, or records the post a refresh found there and resolves the PR's mark at heads together (section 8 of DESIGN.md, Launching runs, Clearing the mark)
  clearRunMark: (id: number, by: MarkCleared['by'], posted?: Posted, heads?: readonly string[]) => RunView
  log: (line: string) => void
}

export type Actions = {
  // validates and performs one action; throws ActionError, and answers once gh has finished
  run: (number: number, body: unknown) => Promise<ActionResult>
  // Post it: validates and posts one blocked run's saved report; throws ActionError on a refusal and answers once gh has finished
  post: (id: number, body: unknown) => Promise<PostResult>
  // the post button on a sweep row: validates and posts the stored report a scheduled --no-post sweep wrote for one PR, by the same checks; throws ActionError on a refusal and answers once gh has finished
  postSweep: (id: number, body: unknown) => Promise<SweepPostResult>
  // Clear mark: takes the mark of a post of unknown outcome off a run the owner has checked on GitHub, so its report is offered again by the offer rules; throws ActionError on a refusal and writes nothing to GitHub
  clearMark: (id: number, body: unknown) => ClearMarkResult
  // reads what a refresh just read of these PRs, in a read of GitHub that began at readStartedMs, for the runs whose post from Pit View has an unknown outcome, and records the post it finds on GitHub, or clears the mark when it finds none and the read began once the settle time had passed; never throws
  settleMarks: (repo: string, prs: readonly RawOpenPr[], readStartedMs: number) => void
  // Pit View's own post of a review in tandem's checked report, which no click starts: the conductor handed it on (awaitsCheckedPost), and this posts it through the same path, after the check before any post, once CI on the commit reviewed has finished and the head has not moved, and records how it went on the run. Never throws; null when the run has nothing waiting for this post, its post is already under way, or a failure outside the post left it for the next refresh to try again
  postChecked: (id: number) => Promise<CheckedPostOutcome | null>
}

// what Pit View's own post of a review in tandem's checked report came to: posted, or not posted with an existing reason and the words its post step shows
export type CheckedPostOutcome = { posted: Posted, reason: null, note: string } | { posted: null, reason: NotPostedReason, note: string }

// a report's text in a new folder only this user can read, for gh to open
const privateCopy = async (tempFolder: string, text: string): Promise<{ folder: string, path: string }> => {
  const folder = await mkdtemp(join(tempFolder, 'pit-view-post-'))
  const path = join(folder, 'report.md')
  try {
    await writeFile(path, text, { mode: 0o600 })
  } catch (error) {
    await rm(folder, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  return { folder, path }
}

export const realPostFiles: PostFiles = {
  readReport: async (folder, name) => (await readReport(folder, name)).raw,
  makeCopy: privateCopy,
  removeCopy: (folder) => rm(folder, { recursive: true, force: true }),
}

export const createActions = (options: ActionsOptions): Actions => {
  const { cache, gh, log } = options
  const files = options.postFiles ?? realPostFiles
  const fileMs = options.postDeadlines?.fileMs ?? postFileDeadlineMs
  const seconds = Math.round(fileMs / 1000)
  // one local file step of a post under its deadline: it rejects with FileTimeoutError when the deadline passes, and whatever the step does afterward is dropped, so a late answer can reach no gh call and no mark
  const fileStep = <T>(what: string, start: () => Promise<T>): Promise<T> =>
    withinDeadline(fileMs, () => new FileTimeoutError(`${what} did not finish within ${seconds} seconds`), start)
  // one action per PR in flight, so a double click writes once
  const inFlight = new Set<string>()

  const refresh = (repo: string, number: number): void => {
    options.refreshPr(repo, number).catch((error: unknown) => log(`PR #${number}: refresh after an action failed: ${messageOf(error)}`))
  }

  // the Update session: offered on the viewer's own PRs that target the primary branch, bound to the head and base the confirmation displayed, and started through the launcher, never twice at once. resolveConflicts starts the same session, and only on a PR the cache holds as conflicting
  const update = async (number: number, request: Extract<ActionRequest, { action: UpdateAction }>, pr: RawOpenPr, defaultBranch: string | null, config: Config): Promise<ActionResult> => {
    const { repo } = config
    // the session pushes to the PR's branch, and a bot's PR is never the viewer's to rewrite
    if (!offersFix(pr, config)) throw new ActionError('notYours', `#${number} is not your PR; direct actions apply to your own PRs only`)
    const base = pr.baseRefName
    // the cache can have moved on before the page was patched, and then the viewer never saw what is cached: nothing is started
    if (request.base !== base || request.headSha !== pr.headRefOid.toLowerCase()) {
      refresh(repo, number)
      throw new ActionError('stale', `#${number} changed since you saw it (${request.base !== base ? `it now targets ${base}, not ${request.base}` : 'it has new commits'}); nothing was started. Reload its confirmation to see the current state`)
    }
    if (!isPrimaryBase(base, defaultBranch)) {
      throw new ActionError('notAllowed', `#${number} targets ${base}, not the primary branch (${defaultBranch ?? 'master or main'}); Pit View updates only PRs that target the primary branch`)
    }
    // the Conflicts chip's own test, on the cached PR rather than the page's word: the chip is read from deriveIssues, so a PR GitHub reports as DIRTY (an approved one, before mergeable says CONFLICTING) is let through exactly when the page shows the chip
    if (request.action === 'resolveConflicts' && !deriveIssues(pr).some((issue) => issue.kind === 'conflicts')) {
      throw new ActionError('notAllowed', `#${number} has no conflicts that GitHub reports; nothing was started. Update branch brings it up to date instead`)
    }
    const key = `${repo}#${number}`
    if (inFlight.has(key)) throw new ActionError('busy', `an action on #${number} is already in progress`)
    inFlight.add(key)
    try {
      const delivered = await options.startUpdate(number, request)
      if ('waiting' in delivered) return { number, action: request.action, started: false, waiting: delivered.waiting }
      log(`PR #${number}: update session ${delivered.run.id} started (${request.action})`)
      return { number, action: request.action, started: true, ...delivered }
    } finally {
      inFlight.delete(key)
    }
  }

  // Resolve P3s: offered on the viewer's own approved PRs whose latest review or comment names P3 findings, bound to the head, the primary branch, the new branch, and the findings the confirmation displayed, and started through the launcher, never twice at once. The offer is derived again from the cached PR, never taken from the page
  const resolveP3 = async (number: number, request: Extract<ActionRequest, { action: 'resolveP3' }>, pr: RawOpenPr, defaultBranch: string | null, config: Config): Promise<ActionResult> => {
    const { repo } = config
    if (!offersFix(pr, config)) throw new ActionError('notYours', `#${number} is not your PR; Resolve P3s applies to your own PRs only`)
    const offer = p3OfferFor(pr, config, defaultBranch)
    if (offer === null) throw new ActionError('notAllowed', `#${number} offers no P3s to resolve: it must be approved on GitHub, and its latest review or comment by a reviewer must name at least one P3`)
    const changed = request.headSha !== pr.headRefOid.toLowerCase()
      ? 'it has new commits'
      : request.base !== offer.base
        ? `the primary branch is now ${offer.base}, not ${request.base}`
        : request.branch !== offer.branch
          ? `its new branch would now be ${offer.branch}, not ${request.branch}`
          : JSON.stringify(request.findings) !== JSON.stringify(offer.findings) ? 'the P3 findings its latest review or comment names have changed' : null
    if (changed !== null) {
      refresh(repo, number)
      throw new ActionError('stale', `#${number} changed since you saw it (${changed}); nothing was started. Reload its confirmation to see the current state`)
    }
    const key = `${repo}#${number}`
    if (inFlight.has(key)) throw new ActionError('busy', `an action on #${number} is already in progress`)
    inFlight.add(key)
    try {
      const run = await options.startResolveP3(repo, number, request.headSha, request.base, offer.branch, p3Requests(pr, offer))
      log(`PR #${number}: Resolve P3s session ${run.id} started on ${offer.branch}`)
      return { number, action: 'resolveP3', started: true, run }
    } finally {
      inFlight.delete(key)
    }
  }

  const run = async (number: number, body: unknown): Promise<ActionResult> => {
    const request = parseAction(body)
    const config = options.config()
    const { repo, viewer } = config
    // the repository the confirmation displayed must still be the one in effect: the page learns of a change in Settings only when its feed patch arrives, and #<n> in another repository is another PR. Nothing is read, written, or held in flight
    if (request.repo !== repo) throw new ActionError('stale', `the repository is now ${repo}, not ${request.repo}; the confirmation was for ${request.repo}, so nothing was done`)
    // an update's session pushes as the viewer, so the viewer the confirmation displayed must still be the one in effect too
    if ((request.action === 'update' || request.action === 'resolveConflicts' || request.action === 'close' || request.action === 'resolveP3') && !sameLogin(request.viewer, viewer)) {
      throw new ActionError('stale', `the viewer is now ${viewer || 'nobody'}, not ${request.viewer}; the confirmation was for ${request.viewer}, so nothing was started`)
    }
    const cached = cache.readView(repo)
    const row = cached.open.find((entry) => entry.number === number)
    if (row === undefined) throw new ActionError('notOpen', `#${number} is not an open PR in ${repo} that Pit View has fetched`)
    const author = row.pr.author?.login ?? ''
    const kind = authorKind(author, config)
    // a bot's PR (Dependabot's, say) takes Merge and nothing else; every other action stays on the viewer's own PRs
    if (kind === 'bot' && request.action !== 'merge') throw new ActionError('notYours', `#${number} is a bot's PR, not yours; of the direct actions only Merge applies to it`)
    if (kind === 'other') throw new ActionError('notYours', `#${number} is not your PR; direct actions apply to your own PRs only, and Merge to a bot's PR`)
    if (request.action === 'update' || request.action === 'resolveConflicts') return update(number, request, row.pr, cached.defaultBranch, config)
    if (request.action === 'resolveP3') return resolveP3(number, request, row.pr, cached.defaultBranch, config)
    let reviewer: string | undefined
    let merging: { base: string, headSha: string } | undefined
    let closing: { base: string, headSha: string } | undefined
    if (request.action === 'close') {
      // the latest run of the PR must be a done relevancy check of its current head that found it irrelevant, and the one the confirmation showed
      const check = relevancyCheckOf(row.pr, cache.runsFor(repo, number))
      if (check === null || check.result.verdict !== 'irrelevant') throw new ActionError('notAllowed', `#${number} has no relevancy check that found it irrelevant; Close PR is offered only then`)
      if (check.run.id !== request.runId || request.headSha !== row.pr.headRefOid.toLowerCase()) {
        refresh(repo, number)
        throw new ActionError('stale', `#${number} changed since you saw it (${check.run.id !== request.runId ? `its latest relevancy check is now run ${check.run.id}, not run ${request.runId}` : 'it has new commits'}); nothing was closed. Reload its confirmation to see the current state`)
      }
      // the base the check judged is the one the confirmation's verdict is about
      closing = { base: check.base, headSha: request.headSha }
    }
    if (request.action === 'merge') {
      // the state the row shows, derived again from the cached PR rather than taken from the page, and whose PR it is from the cached author rather than the page's word
      const refusal = mergeRefusal(number, row.pr, cached.defaultBranch, kind)
      if (refusal !== null) throw refusal
      const base = row.pr.baseRefName
      // the confirmation named a head and a base; the cache can have moved on before the page was patched, and then the viewer never saw what is cached: nothing is written
      if (request.base !== base || request.headSha !== row.pr.headRefOid.toLowerCase()) {
        refresh(repo, number)
        throw new ActionError('stale', `#${number} changed since you saw it (${request.base !== base ? `it now targets ${base}, not ${request.base}` : 'it has new commits'}); nothing was merged. Reload its confirmation to see the current state`)
      }
      merging = { base: request.base, headSha: request.headSha }
    }
    if (request.action === 'markReady' && !row.pr.isDraft) throw new ActionError('notAllowed', `#${number} is not a draft`)
    if (request.action === 'convertToDraft' && row.pr.isDraft) throw new ActionError('notAllowed', `#${number} is already a draft`)
    if (request.action === 'requestReview') {
      const person = config.people.find((entry) => sameLogin(entry.login, request.reviewer))
      if (person === undefined) throw new ActionError('notAllowed', `${request.reviewer} is not in people; choose a reviewer from Settings, People and tickets`)
      if (sameLogin(person.login, viewer) || sameLogin(person.login, author)) throw new ActionError('notAllowed', 'you cannot request a review from the PR author')
      // the confirmation said whether the PR is marked ready first; the cache can have moved on before the page was patched, and then the click would do what the text did not say: nothing is written
      if (request.draft !== row.pr.isDraft) {
        refresh(repo, number)
        throw new ActionError('stale', `#${number} changed since you saw it (${row.pr.isDraft ? 'it is a draft now' : 'it is no longer a draft'}); it was not marked ready and no review was requested. Reload its confirmation to see the current state`)
      }
      reviewer = person.login
    }
    // a review request on a draft first marks it ready, so the reviewer is notified of a PR that is ready
    const readyFirst = request.action === 'requestReview' && request.draft
    const key = `${repo}#${number}`
    if (inFlight.has(key)) throw new ActionError('busy', `an action on #${number} is already in progress`)
    inFlight.add(key)
    try {
      // gh writes as whichever account it is signed in as, and this machine holds more than one: the write confirms the account with the token it then writes with, and runs once
      const checked: Exclude<ActionRequest, { action: UpdateAction }> = reviewer === undefined || request.action !== 'requestReview' ? request : { ...request, reviewer }
      // set once the draft has been marked ready, which is never undone: a failure after it says so
      let markedReady = false
      try {
        const closeCheck = closing === undefined ? undefined : async (read: (args: string[]) => Promise<string>): Promise<void> => {
          // the PR is read once more, live: one that has closed, merged, or moved on since the check is not closed
          let live: LivePr
          try {
            live = JSON.parse(await read(['api', `repos/${repo}/pulls/${number}`])) as LivePr
          } catch (error) {
            if (error instanceof GhError) throw error
            throw new ActionError('ghFailed', `cannot read #${number} before closing: ${messageOf(error)}; nothing was closed`)
          }
          refuseIfCloseMoved(number, live, closing!.base, closing!.headSha)
        }
        const check = merging === undefined ? closeCheck : async (read: (args: string[]) => Promise<string>): Promise<void> => {
          // the confirmation named the cached base and head; the PR is read once more, live, and anything that differs refuses before a write is made
          let live: LivePr
          try {
            live = JSON.parse(await read(['api', `repos/${repo}/pulls/${number}`])) as LivePr
          } catch (error) {
            if (error instanceof GhError) throw error
            throw new ActionError('ghFailed', `cannot read #${number} before merging: ${messageOf(error)}; nothing was merged`)
          }
          refuseIfMoved(number, live, merging!.base, merging!.headSha)
        }
        if (readyFirst) {
          // both writes run inside this one in-flight hold, so no other action on the PR starts between them
          await gh.write(ghArgs(repo, number, { action: 'markReady', repo }), viewer)
          markedReady = true
          log(`PR #${number}: markReady before requestReview`)
        }
        await gh.write(ghArgs(repo, number, checked, merging?.headSha), viewer, check)
      } catch (error) {
        if (readyFirst) {
          // the row is read again either way, so the page shows the PR as GitHub has it; a PR marked ready stays ready
          refresh(repo, number)
          const words = markedReady
            ? (message: string): string => `#${number} was marked ready for review, but the review from ${reviewer} was not requested: ${message}`
            : (message: string): string => `#${number} could not be marked ready, so no review was requested: ${message}`
          if (error instanceof WriteIdentityError) {
            if (error.login === null) throw new ActionError('identityUnknown', words(error.message), error.errorKind)
            throw new ActionError('identityMismatch', words(error.message))
          }
          throw new ActionError('ghFailed', words(messageOf(error)), error instanceof GhError ? error.kind : null)
        }
        if (error instanceof ActionError) {
          // the live read disagreed with the cache: nothing was written, and the row is read again
          refresh(repo, number)
          throw error
        }
        if (error instanceof WriteIdentityError) {
          if (error.login === null) throw new ActionError('identityUnknown', error.message, error.errorKind)
          throw new ActionError('identityMismatch', error.message)
        }
        // the cache may be what is wrong, so the row is read again before the refusal is shown
        refresh(repo, number)
        // GitHub answers 409 when the head is no longer the sha the merge named
        if (request.action === 'merge' && error instanceof GhError && /HTTP 409/.test(error.stderr)) {
          throw new ActionError('ghFailed', `GitHub refused: #${number} changed since you saw it (HTTP 409); nothing was merged`, error.kind)
        }
        throw new ActionError('ghFailed', messageOf(error), error instanceof GhError ? error.kind : null)
      }
      log(`PR #${number}: ${request.action}${reviewer === undefined ? '' : ` ${reviewer}`}${request.action === 'close' ? (request.comment === '' ? ' with no comment' : ' with a comment') : ''}`)
      refresh(repo, number)
      return { number, action: request.action, done: true, ...(reviewer === undefined ? {} : { reviewer }), ...(markedReady ? { markedReady: true as const } : {}) }
    } finally {
      inFlight.delete(key)
    }
  }

  // what a stored report's post shares, however it was offered: the hold on the PR, the one read of the report and its hash, the scan, the commit it names, the live reads and the offer derived once more just before the mark, the write from a private copy, and the record. Called in the same synchronous block as the caller's own checks, so the hold is taken before anything is awaited
  type Delivery<R> = {
    config: Config
    request: PostRequest
    // what the log and the refusals call the post's source ("run 5", "sweep 3"), and the button a post that may have landed withdraws
    source: string
    noun: 'run' | 'sweep'
    // the models the run recorded, or the sweep that ran the row's reviewer recorded with the row's report, which the scan reads besides the registry
    models: { roles: readonly ModelRole[] } | null
    // a review in tandem's run, whose degraded state and consolidation record check (tandemStateProblem) cannot be overridden, while its text scan uses the same second-click override as every other post; null for any other run and for a sweep's row
    tandem: Run | null
    button: string
    offer: { report: string, reportPath: string }
    reviewedAt: string
    // the hash recorded when the run or sweep finished, or for Pit View's own post of a review in tandem's checked report the hash its conductor recorded when its check passed
    hash: string | null
    // the text to post when it is not the saved report in the reports folder: for Pit View's own post of a review in tandem's checked report, the checked copy its conductor left, which is read once here as the report is
    read?: () => Promise<string>
    // a further live check of the PR, made with the same verified token after the head and reviews are read and before the mark: Pit View's own post of a review in tandem's report reads CI on the commit reviewed here
    live?: (read: (args: string[]) => Promise<string>) => Promise<void>
    // the offer derived again from the cache and the settings as they are then, which throws when it is gone
    again: () => { offer: { report: string, reportPath: string }, reviewedAt: string }
    mark: (posting: boolean) => void
    record: (posted: Posted) => R
  }

  const deliver = async <R>(posting: Delivery<R>): Promise<{ posted: Posted, recorded: R | null }> => {
    // the hold is taken in the same synchronous block as the caller's checks, ahead of every asynchronous step: from here the launcher admits no run of this PR and no stack run covering it, until the finally below. A run admitted before this point has its row in the cache the check just read, and a start with no row yet is refused where it makes one
    const { config, request, source, offer, reviewedAt } = posting
    const { repo, viewer } = config
    const { number, headSha, form } = request
    const key = `${repo}#${number}`
    const release = options.posts.hold(repo, number)
    if (release === null) throw new ActionError('busy', `a post for #${number} is already in progress`)
    inFlight.add(key)
    try {
      // the report on disk must be the one its run or sweep finished with: a later review of the PR writes the same name. One read: the text checked here is the text posted
      const folder = options.reportsFolder()
      let report: string
      try {
        if (posting.noun === 'sweep' && posting.read === undefined && posting.hash !== null && options.storedReportBody !== undefined) {
          const stored = options.storedReportBody(repo, number, posting.hash)
          if (stored === null) {
            // Keep compatibility with rows created before report ingestion: an unchanged
            // file can still be posted, but a same-commit rewrite must not be imported
            // opportunistically at click time.
            let current: string | null = null
            try {
              current = await fileStep(`the read of ${offer.reportPath}`, () => files.readReport(folder, offer.report))
            } catch (error) {
              if (error instanceof FileTimeoutError || error instanceof ReportReadError) throw error
              // The common refusal below explains other missing/unreadable copies.
            }
            if (current !== null) {
              const named = parseReviewedCommit(current.split('\\n').slice(0, 20))
              if (named !== null && !reviewedAt.startsWith(named)) throw new ActionError('notAllowed', `the saved report ${offer.reportPath} is about another commit (${named}); nothing was posted`)
              if (reportHash(current) === posting.hash) report = current
              else throw new ActionError('notAllowed', `the report ${source} finished with (${offer.reportPath}) is not stored in Pit View's database; nothing was posted`)
            } else {
              throw new ActionError('notAllowed', `the report ${source} finished with (${offer.reportPath}) is not stored in Pit View's database; nothing was posted`)
            }
          } else {
            report = stored
          }
        } else {
          report = await fileStep(`the read of ${offer.reportPath}`, posting.read === undefined ? () => files.readReport(folder, offer.report) : posting.read)
        }
      } catch (error) {
        if (error instanceof FileTimeoutError) {
          log(`PR #${number}: the post of ${source} was refused: ${error.message}`)
          throw new ActionError('notAllowed', `${posting.read === undefined ? 'the saved report' : 'the checked copy of'} ${offer.reportPath} could not be read within ${seconds} seconds; nothing was posted`)
        }
        if (error instanceof ReportReadError) throw new ActionError('notAllowed', `the saved report ${offer.reportPath} cannot be posted (${error.message}); nothing was posted`)
        if (posting.read !== undefined) throw new ActionError('notAllowed', `the checked copy of ${offer.reportPath} cannot be read (${messageOf(error)}); nothing was posted`, null, { notPosted: 'reportRefused' })
        throw error
      }
      if (reportHash(report) !== posting.hash) {
        if (posting.read !== undefined) throw new ActionError('notAllowed', `the checked copy of ${offer.reportPath} is not the text the check before any post passed; nothing was posted`, null, { notPosted: 'reportRefused' })
        throw new ActionError('notAllowed', `the saved report ${offer.reportPath} has changed since ${source} finished, so it is no longer that ${posting.noun}'s review; nothing was posted. Start a new review to post the report as it is now`)
      }
      // a review in tandem's state and consolidation record check is non-overridable on every path; Pit View's own automatic post (posting.read !== undefined) also runs the full postGate with no override, while manual posts let term and structural hits fall through to the overridable scan below
      if (posting.tandem !== null) {
        const facts = await options.tandemFacts(posting.tandem).catch(() => null)
        const gate = facts === null
          ? null
          : posting.read !== undefined
            ? postGate(report, scanRegistry(resolveModels(config.models), config.agent, posting.models), facts)
            : tandemStateProblem(facts)
        const refused = facts === null
          ? 'Pit View cannot read what its conductor left'
          : gate?.note.replace(/(?::|, so) nothing is posted$/, '') ?? null
        if (refused !== null) throw new ActionError('notAllowed', `the saved report ${offer.reportPath} is a review in tandem's, and the check before any post refuses it (${refused}); nothing was posted, and a second click does not post it. Start a new review`, null, { notPosted: gate?.reason ?? 'reportRefused' })
      }
      // a posted report does not mention AI involvement: every registry id and full slug, every vendor, runner, and provider name, every term for AI, and every phrase that credits a tool (postedTextTerms), plus structural consolidation-record markers on a tandem report (recordHitsInText), are looked for in the very text that gets posted, and any found refuses the post before gh is asked anything, with the whole hit set and the report's hash in the refusal. The owner's second click sends exactly that back, and the post goes on only while the scan still finds the same set in a report of the same hash. The Post it path and both post buttons come through here, tandem included, and nothing that posts unattended sends an override
      const termHits = namesInText({ registry: scanRegistry(resolveModels(config.models), config.agent, posting.models) }, report)
      const recordHits = posting.tandem !== null ? recordHitsInText(report) : []
      const hits = [...termHits, ...recordHits.filter((hit) => !termHits.some((existing) => existing.term === hit.term))]
      if (hits.length > 0 && !overrides(request.allow, hits.map((hit) => hit.term), reportHash(report))) throw scanRefusal(offer.reportPath, hits, reportHash(report))
      const named = parseReviewedCommit(report.split('\n').slice(0, 20))
      if (named === null) throw new ActionError('notAllowed', `the saved report ${offer.reportPath} does not say which commit it reviewed; nothing was posted`)
      if (!reviewedAt.startsWith(named)) throw new ActionError('notAllowed', `the saved report ${offer.reportPath} is about another commit (${named}); nothing was posted`)
      let marked = false
      const check = async (read: (args: string[]) => Promise<string>): Promise<void> => {
        const readLive = async (): Promise<LivePr> => {
          try {
            return JSON.parse(await read(['api', `repos/${repo}/pulls/${number}`])) as LivePr
          } catch (error) {
            if (error instanceof GhError) throw error
            throw new ActionError('ghFailed', `cannot read #${number} before posting: ${messageOf(error)}; nothing was posted`)
          }
        }
        const checkLive = (live: LivePr): void => {
          if (live.state !== 'open' || live.merged === true) throw new ActionError('notAllowed', `#${number} is no longer open; nothing was posted`)
          if (live.head?.sha?.toLowerCase() !== headSha) throw new ActionError('notAllowed', `#${number} has new commits since you saw it; nothing was posted`, null, { notPosted: 'headMoved' })
        }
        const live = await readLive()
        let reviews: string
        try {
          reviews = await read(reviewsArgs(repo, number))
        } catch (error) {
          if (error instanceof GhError) throw error
          throw new ActionError('ghFailed', `cannot read #${number} before posting: ${messageOf(error)}; nothing was posted`)
        }
        checkLive(live)
        if (reviewedHead(reviews, viewer, headSha)) throw new ActionError('notAllowed', `you have already reviewed this commit of #${number}; nothing was posted`)
        if (posting.live !== undefined) {
          await posting.live(read)
          // re-read the PR after the extra live check (CI on the commit reviewed), immediately before marking and posting, so a push or close that landed while those requests were in flight never takes a post for the old head
          checkLive(await readLive())
        }
        // the offer derived once more from the cache as it is now, with nothing awaited between this reading and the mark below: a run that got in by a path the hold does not cover is seen here, and the hold refuses every run after it
        const again = posting.again()
        if (again.offer.report !== offer.report || again.offer.reportPath !== offer.reportPath || again.reviewedAt !== reviewedAt) throw new ActionError('stale', 'This report is no longer the one offered for this PR; nothing was posted. Reload the PR to see its current state')
        // the last step before the write, so a restart can never offer a post that may have landed: the PR's own mark, which every later run, sweep, and Post it honors, then the mark of the run or sweep row that posts. When the second cannot be written the first is deleted again, so nothing is marked and nothing is posted; a server stopped between the two leaves the PR's mark alone, which withholds the PR at every head as any unresolved mark does
        try {
          cache.beginPostMark(repo, number, source)
        } catch (error) {
          throw new ActionError('notAllowed', `cannot record that #${number} is being posted (${messageOf(error)}), and without that record it could be posted twice; nothing was posted`)
        }
        try {
          posting.mark(true)
        } catch (error) {
          cache.clearPostMark(repo, number, source)
          throw new ActionError('notAllowed', `cannot record that #${number} is being posted (${messageOf(error)}), and without that record it could be posted twice; nothing was posted`)
        }
        marked = true
      }
      // gh reads a private copy of what was checked, so nothing that happens to the report from here on reaches GitHub
      const making = files.makeCopy(options.tempFolder, report)
      const copy = await fileStep(`the private copy of ${offer.reportPath}`, () => making).catch((error: unknown) => {
        if (error instanceof FileTimeoutError) {
          // the abandoned copy may still be made: once it is, its folder is removed, and nothing else follows from it
          making.then((late) => files.removeCopy(late.folder)).catch(() => {})
          log(`PR #${number}: the post of ${source} was refused: ${error.message}`)
          throw new ActionError('notAllowed', `cannot make a private copy of ${offer.reportPath} within ${seconds} seconds; nothing was posted`)
        }
        throw new ActionError('notAllowed', `cannot make a private copy of ${offer.reportPath} (${messageOf(error)}); nothing was posted`)
      })
      let printed: string
      try {
        printed = await gh.write(postArgs(repo, number, form, copy.path), viewer, check, options.postDeadlines ?? { readMs: postReadDeadlineMs, writeMs: postWriteDeadlineMs })
      } catch (error) {
        if (error instanceof GhTimeoutError) {
          refresh(repo, number)
          // a step before the write changed nothing and left no mark, so the report stays postable. The write is different: gh was told to stop, but a post that had already reached GitHub may land, and a stopped gh cannot say. The mark taken before the write stays, so the offer is withdrawn exactly as for any write whose outcome is unknown
          if (error.phase === 'write') {
            log(`PR #${number}: the post of ${source} timed out, and its outcome is unknown`)
            throw new ActionError('ghFailed', writeTimedOutMessage, 'timeout', { notPosted: 'ghFailed' })
          }
          log(`PR #${number}: the post of ${source} was refused: ${error.message}`)
          throw new ActionError('ghFailed', readTimedOutMessage, 'timeout')
        }
        if (error instanceof ActionError) {
          refresh(repo, number)
          throw error
        }
        if (error instanceof WriteIdentityError) {
          if (error.login === null) throw new ActionError('identityUnknown', error.message, error.errorKind)
          throw new ActionError('identityMismatch', error.message)
        }
        const kind = error instanceof GhError ? error.kind : null
        if (marked && !refusedByGitHub(error)) {
          refresh(repo, number)
          throw new ActionError('ghFailed', `${messageOf(error)}; the post may have landed, so ${posting.button} will not be offered again. Check #${number} on GitHub`, kind, { notPosted: 'ghFailed' })
        }
        // only the mark this post began is taken off: a record that marked the PR while the post was in flight, such as a sweep that settled saying it posted at a head it could not establish, keeps the PR marked
        if (marked) {
          try {
            posting.mark(false)
            cache.clearPostMark(repo, number, source)
          } catch (failure) {
            log(`PR #${number}: GitHub refused the post of ${source}, but its mark could not be taken off: ${messageOf(failure)}`)
          }
        }
        refresh(repo, number)
        throw new ActionError('ghFailed', messageOf(error), kind)
      } finally {
        // a removal that does not finish in time is abandoned, so the hold is not kept for it: the copy is left where it is, named in the log, for the system's cleanup of its temporary folder
        await fileStep('the removal', () => files.removeCopy(copy.folder)).catch((error: unknown) => log(error instanceof FileTimeoutError
          ? `PR #${number}: the private copy of its report was not removed within ${seconds} seconds and is left at ${copy.folder}`
          : `PR #${number}: cannot remove the private copy of its report: ${messageOf(error)}`))
      }
      // gh pr comment prints the comment's URL; gh pr review prints none, so the post links to the PR, as the prompts' own fallback does
      const url = printed.trim().split('\n').at(-1) ?? ''
      // the head the live read returned just before the write is recorded with it as the head it went onto, so the post is on record at that head as well as at the commit its report reviewed, from the result alone. gh cannot pin the post to a commit, so a push that lands after that read can put it on a newer head that is not recorded (section 10 of DESIGN.md, Posting, One post per PR and head)
      const posted: Posted = { form, url: isHttpUrl(url) ? url : `https://github.com/${repo}/pull/${number}`, head: headSha }
      log(`PR #${number}: ${source} posted its report (${form})`)
      let recorded: R | null = null
      try {
        recorded = posting.record(posted)
        // the outcome is known now, and the post is on record at the head read before the write and at the commit its report reviewed, so neither is offered again; a mark whose post could not be recorded stays unresolved, so nothing offers the PR again at any head, and only the mark this post began is resolved
        cache.resolvePostMark(repo, number, [headSha, reviewedAt], source)
      } catch (error) {
        log(`PR #${number}: the post of ${source} landed but could not be recorded: ${messageOf(error)}`)
      }
      refresh(repo, number)
      return { posted, recorded }
    } finally {
      inFlight.delete(key)
      release()
    }
  }

  // the settings as they are at this moment, for each derivation of a post's offer: a save while the click waits on GitHub is what the last check before the mark judges by, and a save that changed the repository or the viewer refuses the post
  const settingsFor = (repo: string, viewer: string): Config => {
    const settings = options.config()
    if (settings.repo !== repo) throw new ActionError('stale', `the repository is now ${settings.repo}, not ${repo}; nothing was posted`)
    if (!sameLogin(settings.viewer, viewer)) throw new ActionError('stale', `the viewer is now ${settings.viewer || 'nobody'}, not ${viewer}; nothing was posted`)
    return settings
  }

  // the first of these heads that a post on the PR is on record at, or null (section 10 of DESIGN.md, Posting, One post per PR and head)
  const postedHead = (repo: string, number: number, heads: readonly (string | undefined)[]): string | null => {
    const record = cache.postRecords(repo).get(number)
    return heads.find((head): head is string => head !== undefined && record?.heads.has(head.toLowerCase()) === true) ?? null
  }

  const post = async (id: number, body: unknown): Promise<PostResult> => {
    const request = parsePost(body)
    const config = options.config()
    const { repo, viewer } = config
    const { number, headSha, form } = request
    if (request.repo !== repo) throw new ActionError('stale', `the repository is now ${repo}, not ${request.repo}; the confirmation was for ${request.repo}, so nothing was posted`)
    if (!sameLogin(request.viewer, viewer)) throw new ActionError('stale', `the viewer is now ${viewer || 'nobody'}, not ${request.viewer}; the confirmation was for ${request.viewer}, so nothing was posted`)
    const run = cache.getRun(id)
    if (run === null) throw new ActionError('unknownRun', `run ${id} does not exist`)
    if (run.repo !== repo || run.number !== number) throw new ActionError('stale', `run ${id} is not a run of #${number} in ${repo}; the confirmation was for #${number}, so nothing was posted`)
    // the offer as the cache has it at this moment, derived the way the drawer derives it: from the PR's latest run and the stack run that covers it. The requested run must be the run that offer is about (the PR's latest run, or for a stored report the earlier run it falls back to), so a run another has superseded, or a stack run now covers, posts nothing, whatever report is still on disk. Everything here is synchronous, so what it answers is true until the caller next awaits
    const current = (): ReturnType<typeof currentOffers> => {
      const settings = settingsFor(repo, viewer)
      const cached = cache.readView(repo)
      const row = cached.open.find((entry) => entry.number === number)
      if (row === undefined) throw new ActionError('notOpen', `#${number} is not an open PR in ${repo} that Pit View has fetched; nothing was posted`)
      const latest = cache.latestRuns(repo)
      const offers = currentOffers(row.pr, settings, latest.get(number), stackRunCover(latest.values(), cached.open.map((entry) => entry.pr)).get(number), cache.runsByPr(repo).get(number), cache.postRecords(repo).get(number))
      // a stored report's click names the run that report is from, which is an earlier run when the latest has no result of its own; a Post it click names the run the cell is about
      const offered = request.reviewedSha === undefined ? offers.runId : offers.storedOffer?.runId ?? offers.runId
      if (offered !== id) throw new ActionError('stale', 'This report is no longer the latest for this PR; nothing was posted. Reload the PR to see its current state')
      if (headSha !== row.pr.headRefOid.toLowerCase()) {
        refresh(repo, number)
        throw new ActionError('stale', request.reviewedSha === undefined
          ? `#${number} has new commits since you saw it; nothing was posted. Start a new review for the current head`
          : `#${number} has new commits since the confirmation was shown; nothing was posted. The post button will ask again for the current head`)
      }
      return offers
    }
    // Post it (a blocked post, reviewed at the head) and the post button (a stored report, which may have been reviewed at an earlier head) are told apart by the request: only the button sends reviewedSha
    const offeredBy = (offers: ReturnType<typeof currentOffers>): { offer: { report: string, reportPath: string }, reviewedAt: string } => {
      if (request.reviewedSha === undefined) {
        const blocked = offers.postOffer
        if (blocked === null) throw new ActionError('notAllowed', `run ${id} has no report waiting to be posted on #${number}; nothing was posted`)
        if (blocked.form !== form) throw new ActionError('stale', `this report would now post as ${blocked.form}, not ${form}; nothing was posted. Reload its confirmation to see the current state`)
        return { offer: blocked, reviewedAt: headSha }
      }
      const stored = offers.storedOffer
      if (stored === null) throw new ActionError('notAllowed', `run ${id} has no stored report waiting to be posted on #${number}; nothing was posted`)
      if (stored.reviewedSha !== request.reviewedSha) throw new ActionError('stale', `this report reviewed ${stored.reviewedSha.slice(0, 7)}, not ${request.reviewedSha.slice(0, 7)}; nothing was posted. Reload its confirmation to see the current state`)
      if (!stored.forms.includes(form)) throw new ActionError('stale', `this report offers ${orList(stored.forms.map((offered) => formWords[offered]))}, not ${formWords[form]}; nothing was posted. Reload its confirmation to see the current state`)
      return { offer: stored, reviewedAt: stored.reviewedSha }
    }
    const offers = current()
    // before the mark and the offer, which a post in flight has already changed
    const key = `${repo}#${number}`
    if (inFlight.has(key)) throw new ActionError('busy', `an action on #${number} is already in progress`)
    if (run.postAttemptedAt !== null) throw new ActionError('notAllowed', `run ${id} has already begun its post, which may have landed; nothing was posted. Check #${number} on GitHub`)
    const marked = cache.unresolvedPostMark(repo, number)
    if (marked !== null) throw new ActionError('notAllowed', markedText(number, marked))
    const onRecord = postedHead(repo, number, [headSha, request.reviewedSha])
    if (onRecord !== null) throw new ActionError('notAllowed', postedText(number, onRecord))
    const { offer, reviewedAt } = offeredBy(offers)
    return deliver({
      config, request, source: `run ${id}`, noun: 'run', models: run.models, tandem: isTandemRun(run.args) ? run : null, button: 'Post it', offer, reviewedAt, hash: run.reportHash,
      again: () => offeredBy(current()),
      mark: (posting) => options.markPost(id, posting, form, headSha),
      record: (posted) => options.recordPost(id, posted),
    }).then(({ posted, recorded }) => ({ number, runId: id, posted, run: recorded }))
  }

  const postSweep = async (id: number, body: unknown): Promise<SweepPostResult> => {
    const request = parseSweepPost(body)
    const config = options.config()
    const { repo, viewer } = config
    const { number, headSha, form } = request
    if (request.repo !== repo) throw new ActionError('stale', `the repository is now ${repo}, not ${request.repo}; the confirmation was for ${request.repo}, so nothing was posted`)
    if (!sameLogin(request.viewer, viewer)) throw new ActionError('stale', `the viewer is now ${viewer || 'nobody'}, not ${request.viewer}; the confirmation was for ${request.viewer}, so nothing was posted`)
    const sweep = cache.getSweep(id)
    if (sweep === null) throw new ActionError('unknownRun', `sweep ${id} does not exist`)
    if (sweep.repo !== repo) throw new ActionError('stale', `sweep ${id} is not a sweep of ${repo}; the confirmation was for ${repo}, so nothing was posted`)
    // the row's offer as the cache has it at this moment, derived by the function the drawer's buttons come from: the requested sweep must be the one that has the say over the PR, so an older sweep's row, or any row while a sweep is in flight, posts nothing, whatever report is still on disk. Everything here is synchronous, so what it answers is true until the caller next awaits
    const current = (): SweepOffer | null => {
      const settings = settingsFor(repo, viewer)
      const row = cache.readView(repo).open.find((entry) => entry.number === number)
      if (row === undefined) throw new ActionError('notOpen', `#${number} is not an open PR in ${repo} that Pit View has fetched; nothing was posted`)
      const derived = sweepOfferOf(row.pr, settings, cache.sweepsFor(repo), cache.runsByPr(repo).get(number), cache.postRecords(repo).get(number))
      if (derived.sweepId !== id) throw new ActionError('stale', 'This report is no longer the latest for this PR; nothing was posted. Reload the PR to see its current state')
      if (headSha !== row.pr.headRefOid.toLowerCase()) {
        refresh(repo, number)
        throw new ActionError('stale', `#${number} has new commits since the confirmation was shown; nothing was posted. The post button will ask again for the current head`)
      }
      return derived.offer
    }
    const offeredBy = (offer: SweepOffer | null): { offer: SweepOffer, reviewedAt: string } => {
      if (offer === null) throw new ActionError('notAllowed', `sweep ${id} has no stored report waiting to be posted on #${number}; nothing was posted`)
      if (offer.reviewedSha !== request.reviewedSha) throw new ActionError('stale', `this report reviewed ${offer.reviewedSha.slice(0, 7)}, not ${request.reviewedSha.slice(0, 7)}; nothing was posted. Reload its confirmation to see the current state`)
      if (!offer.forms.includes(form)) throw new ActionError('stale', `this report offers ${orList(offer.forms.map((offered) => formWords[offered]))}, not ${formWords[form]}; nothing was posted. Reload its confirmation to see the current state`)
      return { offer, reviewedAt: offer.reviewedSha }
    }
    const derived = current()
    // before the mark and the offer, which a post in flight has already changed
    if (inFlight.has(`${repo}#${number}`)) throw new ActionError('busy', `an action on #${number} is already in progress`)
    if (sweep.postAttempts[number] !== undefined) throw new ActionError('notAllowed', `sweep ${id} has already begun its post on #${number}, which may have landed; nothing was posted. Check #${number} on GitHub`)
    const marked = cache.unresolvedPostMark(repo, number)
    if (marked !== null) throw new ActionError('notAllowed', markedText(number, marked))
    const onRecord = postedHead(repo, number, [headSha, request.reviewedSha])
    if (onRecord !== null) throw new ActionError('notAllowed', postedText(number, onRecord))
    const { offer, reviewedAt } = offeredBy(derived)
    return deliver({
      config, request, source: `sweep ${id}`, noun: 'sweep', models: sweep.rowReports?.[number]?.models ?? null, tandem: null, button: 'the post button', offer, reviewedAt, hash: sweep.rowReports?.[number]?.hash ?? null,
      again: () => offeredBy(current()),
      mark: (posting) => options.markSweepPost(id, number, posting),
      record: (posted) => options.recordSweepPost(id, number, posted),
    }).then(({ posted, recorded }) => ({ number, sweepId: id, posted, sweep: recorded }))
  }

  // Pit View's own post of a review in tandem's checked report (section 8 of DESIGN.md, Launching runs, Tandem, and section 1's posting rule), whatever runner the consolidator ran on: the conductor's check passed and it handed the report on, and this is the post that follows, with no click. It posts the checked copy and nothing else, through deliver, so the check before any post runs again on that very text, with no override, as do the scan, the commit the report names, the live read of the PR, the viewer's own reviews, the marks, and the identity check of the write. It posts only once CI on the commit reviewed has finished and the head has not moved: CI that is still running, as the cache shows it and as read live on that commit just before the write, posts nothing and reads ciPending, and a head that has moved off the commit reviewed, re-read from the cache and then live, posts nothing and reads headMoved. CI that finished is recorded as evidence whatever it concluded, and never waited for or choosing the form, which is the one the findings select. Every way it ends is recorded on the run as a post or as an existing reason, never left unsaid: degraded or reportRefused for the check and the copy, ciPending, headMoved, ghFailed for a write whose outcome is unknown, and postBlocked, which Post it may then offer under its own rules, for anything else that stopped it before GitHub took a post
  const checking = new Set<number>()
  const postChecked = async (id: number): Promise<CheckedPostOutcome | null> => {
    const run = cache.getRun(id)
    if (run === null || !awaitsCheckedPost(run) || checking.has(id)) return null
    checking.add(id)
    let ci: CiReading | undefined
    const attempt = async (): Promise<CheckedPostOutcome> => {
      const notPosted = (reason: NotPostedReason, note: string): CheckedPostOutcome => ({ posted: null, reason, note })
      const config = options.config()
      const { repo, viewer } = config
      const { number } = run
      const result = run.result as ReviewResult
      const commit = (result.reviewed?.sha ?? '').toLowerCase()
      if (run.repo !== repo) return notPosted('postBlocked', `the repository is now ${repo}, not ${run.repo}: nothing is posted`)
      const copy = await options.checkedCopy(run).catch(() => null)
      if (copy === null || copy.commit !== commit) return notPosted('reportRefused', 'the checked copy of the report is missing or is not the text the check passed: nothing is posted')
      const row = cache.readView(repo).open.find((entry) => entry.number === number)
      if (row === undefined) return notPosted('postBlocked', `#${number} is not an open PR in ${repo} that Pit View has fetched: nothing is posted`)
      ci = ciStateOf(row.pr)
      if (isMine(row.pr, config)) return notPosted('ownPr', 'the PR is yours: nothing is posted')
      // the head re-read before any post, first from the cache and then live just before the write
      if (row.pr.headRefOid.toLowerCase() !== commit) {
        refresh(repo, number)
        return notPosted('headMoved', `the head moved since the review (reviewed ${commit.slice(0, 7)}, now ${row.pr.headRefOid.slice(0, 7)}): nothing is posted`)
      }
      // CI on the commit reviewed must have finished, whatever it concluded: while any check is still running nothing is posted, and the run reads ciPending. The cache is read first, so nothing is asked of GitHub for CI it already shows running, and CI is read again live just before the write (live, below)
      if (ciRunning(row.pr)) {
        ci = 'pending'
        return notPosted('ciPending', `CI on ${commit.slice(0, 7)} has not finished: nothing is posted`)
      }
      // the run must still be the PR's latest, with no stack review covering it that started after it, as Post it requires
      const superseded = (): string | null => {
        const latest = cache.latestRuns(repo)
        if (latest.get(number)?.id !== id) return `a newer run of #${number} has superseded it`
        const cover = stackRunCover(latest.values(), cache.readView(repo).open.map((entry) => entry.pr)).get(number)
        return cover !== undefined && cover.id > id ? `a stack review covering #${number} has superseded it` : null
      }
      const before = superseded()
      if (before !== null) return notPosted('postBlocked', `${before}: nothing is posted`)
      const key = `${repo}#${number}`
      if (inFlight.has(key)) return notPosted('postBlocked', `an action on #${number} is already in progress: nothing is posted`)
      const marked = cache.unresolvedPostMark(repo, number)
      if (marked !== null) return notPosted('postBlocked', markedText(number, marked).replace(/; nothing was posted/, ': nothing is posted'))
      const onRecord = postedHead(repo, number, [commit])
      if (onRecord !== null) return notPosted('postBlocked', `a post on #${number} at ${onRecord.slice(0, 7)} is already on record: nothing is posted`)
      const form = recommendedFormOf(result, row.pr, config)
      const report = prReportName(number)
      const offer = { report, reportPath: `${config.reportsDir.replace(/\/$/, '')}/${report}` }
      try {
        const { posted } = await deliver({
          config, request: { repo, viewer, number, headSha: commit, form }, source: `run ${id}`, noun: 'run', models: run.models, tandem: run, button: 'Post it', offer, reviewedAt: commit, hash: copy.sha256,
          read: async () => copy.text,
          // CI read live on the commit reviewed, just before the mark: a check that started or was rerun since the cache was refreshed holds the post as one the cache shows does
          live: async (read) => {
            let running: string[]
            try {
              running = (await Promise.all(runningChecksArgs(repo, commit).map((args) => read(args)))).flatMap((out) => out.split('\n').map((line) => line.trim()).filter((line) => line !== ''))
            } catch (error) {
              if (error instanceof GhError) throw error
              throw new ActionError('ghFailed', `cannot read CI on ${commit.slice(0, 7)} before posting: ${messageOf(error)}; nothing was posted`)
            }
            if (running.length > 0) {
              ci = 'pending'
              throw new ActionError('notAllowed', `CI on ${commit.slice(0, 7)} has not finished; nothing was posted`, null, { notPosted: 'ciPending' })
            }
          },
          again: () => {
            settingsFor(repo, viewer)
            const later = superseded()
            if (later !== null) throw new ActionError('stale', `${later}; nothing was posted`)
            return { offer, reviewedAt: commit }
          },
          mark: (posting) => options.markPost(id, posting, form, commit),
          record: (posted) => options.recordPost(id, posted, ci),
        })
        return { posted, reason: null, note: 'posted from Pit View' }
      } catch (error) {
        const said = messageOf(error).replace(/; nothing was posted.*$/s, '')
        const reason = error instanceof ActionError && typeof error.detail?.notPosted === 'string' && notPostedReasons.includes(error.detail.notPosted as NotPostedReason) ? error.detail.notPosted as NotPostedReason : 'postBlocked'
        return notPosted(reason, reason === 'ghFailed' ? `the post failed and may have landed: ${said}` : `${said}: nothing is posted`)
      }
    }
    // a failure outside the post itself, such as a cache read, records nothing, so the run still waits and the next refresh tries it again; deliver's own failures are recorded above
    let outcome: CheckedPostOutcome
    try {
      outcome = await attempt()
    } catch (error) {
      checking.delete(id)
      log(`PR #${run.number}: run ${id}'s checked report could not be posted yet: ${messageOf(error)}`)
      return null
    }
    try {
      if (outcome.posted === null) options.recordNotPosted(id, outcome.reason, outcome.note, ci)
      log(`PR #${run.number}: run ${id}'s checked report ${outcome.posted === null ? `was not posted (${outcome.reason}): ${outcome.note}` : `was posted (${outcome.posted.form})`}`)
    } catch (error) {
      log(`PR #${run.number}: how run ${id}'s checked report ended could not be recorded: ${messageOf(error)}`)
    } finally {
      checking.delete(id)
    }
    return outcome
  }

  // Clear mark (section 8 of DESIGN.md, Launching runs, Clearing the mark): the owner's own click, after a confirmation that names the PR and the form and says the report may already be on GitHub, on the one run it names. Refused when that run has no post of unknown outcome, when a newer run or a stack run has superseded it, while a post or an action on the PR is in flight, and when anything the confirmation showed has changed. The run's mark and the PR's mark that this run's post began are cleared together in one transaction, so a failure leaves both marks as they were; any other unresolved mark on the PR stays. Nothing is posted, and the offer rules decide afterward what the report is offered as
  const clearMark = (id: number, body: unknown): ClearMarkResult => {
    const request = parseClearMark(body)
    const config = options.config()
    const { repo, viewer } = config
    const { number } = request
    if (request.repo !== repo) throw new ActionError('stale', `the repository is now ${repo}, not ${request.repo}; the confirmation was for ${request.repo}, so nothing was changed`)
    if (!sameLogin(request.viewer, viewer)) throw new ActionError('stale', `the viewer is now ${viewer || 'nobody'}, not ${request.viewer}; the confirmation was for ${request.viewer}, so nothing was changed`)
    const run = cache.getRun(id)
    if (run === null) throw new ActionError('unknownRun', `run ${id} does not exist`)
    if (run.repo !== repo || run.number !== number) throw new ActionError('stale', `run ${id} is not a run of #${number} in ${repo}; the confirmation was for #${number}, so nothing was changed`)
    if (inFlight.has(`${repo}#${number}`) || options.posts.holds(repo, number)) throw new ActionError('busy', `a post or an action on #${number} is in progress; nothing was changed`)
    if (!unknownMark(run)) throw new ActionError('notAllowed', `run ${id} has no post of unknown outcome to clear; nothing was changed`)
    const latest = cache.latestRuns(repo)
    const cover = stackRunCover(latest.values(), cache.readView(repo).open.map((entry) => entry.pr)).get(number)
    if (markRunOf(latest.get(number), cover, cache.runsByPr(repo).get(number))?.id !== id) throw new ActionError('notAllowed', `run ${id} has been superseded by a newer run of #${number}, so its mark is not cleared here; nothing was changed`)
    if (run.postForm !== request.form) throw new ActionError('stale', `the post of run ${id} was begun as ${run.postForm === null ? 'a form that was not recorded' : formWords[run.postForm]}, not ${request.form === null ? 'a form that was not recorded' : formWords[request.form]}; nothing was changed. Reload its confirmation to see the current state`)
    if (run.postAttemptedAt !== request.attemptedAt) throw new ActionError('stale', `the mark on run ${id} is from a different post attempt than the confirmation showed; nothing was changed. Reload its confirmation to see the current state`)
    const view = options.clearRunMark(id, 'hand')
    log(`PR #${number}: the mark of run ${id}'s post of unknown outcome was cleared by hand`)
    return { number, runId: id, run: view }
  }

  // the one place Pit View clears a mark without a click (section 8 of DESIGN.md, Launching runs, Clearing the mark): a refresh of a PR's line or of the page data has just read these PRs from GitHub, in a read that began at readStartedMs, and each run of theirs whose post from Pit View has an unknown outcome is judged by markReading against that read. A post found there is recorded on the run as a post from Pit View is, and the PR's mark that post began is resolved at the head the post went onto and the commit its report reviewed, together in one transaction; none found, once the settle time has passed, clears both marks together in one transaction as Clear mark does. A PR with a post or an action in flight is left alone, and a failure rolls both back, logs, and changes nothing more
  const settleMarks = (repo: string, prs: readonly RawOpenPr[], readStartedMs: number): void => {
    const config = options.config()
    if (config.repo !== repo || config.viewer === '') return
    let byPr: Map<number, Run[]>
    try {
      byPr = cache.runsByPr(repo)
    } catch (error) {
      log(`cannot read the runs to settle the marks of posts of unknown outcome: ${messageOf(error)}`)
      return
    }
    for (const pr of prs) {
      const marked = (byPr.get(pr.number) ?? []).filter(unknownMark)
      if (marked.length === 0 || inFlight.has(`${repo}#${pr.number}`) || options.posts.holds(repo, pr.number)) continue
      for (const run of marked) {
        const reading = markReading(run, pr, config.viewer, readStartedMs)
        if (reading === null) continue
        try {
          if (reading.kind === 'found') {
            const reviewed = run.result?.schema === 'pit-crew/review-result@1' ? run.result.reviewed?.sha : undefined
            const heads = [reading.posted.head, reading.alsoAt, reviewed].filter((head): head is string => head !== undefined)
            options.clearRunMark(run.id, 'found', reading.posted, heads)
            log(`PR #${pr.number}: a refresh found run ${run.id}'s post on GitHub (${reading.posted.form}) and recorded it`)
          } else {
            options.clearRunMark(run.id, 'none')
            log(`PR #${pr.number}: a refresh found no post of run ${run.id}'s on GitHub, so the mark of its post of unknown outcome was cleared`)
          }
        } catch (error) {
          log(`PR #${pr.number}: cannot settle the mark of run ${run.id}'s post of unknown outcome: ${messageOf(error)}`)
        }
      }
    }
  }

  return { run, post, postSweep, postChecked, clearMark, settleMarks }
}


// the PR an Update session worked on is read again once the session has settled, however it ended, since it may have pushed; only a session this server watched, so a run that recovery settles at startup makes no GitHub call. Its updated row arrives as the refresh's patches
export const createUpdateWatch = (refreshPr: (repo: string, number: number) => Promise<unknown>, log: (line: string) => void): {
  watch: (run: Pick<Run, 'id' | 'command'>) => void
  change: (run: Pick<Run, 'id' | 'status' | 'repo' | 'number'>) => void
} => {
  const watched = new Set<number>()
  return {
    watch: (run) => {
      if (run.command === 'update-pr') watched.add(run.id)
    },
    change: (run) => {
      if (run.status === 'running' || !watched.delete(run.id)) return
      refreshPr(run.repo, run.number).catch((error: unknown) => log(`PR #${run.number}: refresh after the update session failed: ${messageOf(error)}`))
    },
  }
}
