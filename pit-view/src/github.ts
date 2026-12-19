// src/github.ts
import { spawn } from 'node:child_process'
import type { PostForm } from './launcher.ts'
import { p3Fields, p3Scan } from './p3.ts'

// raw GraphQL shapes, exactly as gh prints them; derive.ts and cache.ts read these

export type RawActor = {
  __typename: 'User' | 'Bot' | 'Mannequin' | 'Organization' | 'EnterpriseUserAccount'
  login: string
  avatarUrl: string
}

// a login is enough where only identity matters (reviews, events)
// __typename is asked only of a submitted review's and a plain comment's author, where a Bot's post must not count as a person's review (src/p3.ts)
export type RawLogin = { login: string, __typename?: string }

export type RawPageInfo = { hasNextPage: boolean, endCursor: string | null }

export type RawReviewer =
  | { __typename: 'User', login: string }
  | { __typename: 'Bot', login: string }
  | { __typename: 'Team', name: string }
  | { __typename: 'Mannequin', login: string }

export type RawReviewRequest = { requestedReviewer: RawReviewer | null }

export type RawReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'

export type RawReview = {
  // the number in the review's #pullrequestreview- anchor; absent from a row cached before it was fetched
  databaseId?: number | null
  author: RawLogin | null
  state: RawReviewState
  // null only for a review still pending
  submittedAt: string | null
  commit: { oid: string } | null
  // only a review in submittedReviews has this: the P3 findings its body names (src/p3.ts), the body itself dropped as a comment's is (readComments), and null for a review whose body is empty. A review from latestReviews or latestOpinionatedReviews, and a row cached before version 29, lack it, which reads as unread
  p3s?: string[] | null
  // how many distinct P3 findings the body named, present only when that is more than the p3s kept (src/p3.ts, maxP3s)
  p3Total?: number
}
// a submitted review as GitHub sends it, its body whole (a fixture may leave it out); the body is read for its P3 findings and dropped before the PR goes anywhere (readComments)
export type RawSentReview = RawReview & { body?: string }

export type RawCheckConclusion =
  | 'ACTION_REQUIRED' | 'CANCELLED' | 'FAILURE' | 'NEUTRAL' | 'SKIPPED'
  | 'STALE' | 'STARTUP_FAILURE' | 'SUCCESS' | 'TIMED_OUT'

export type RawCheckStatus = 'COMPLETED' | 'IN_PROGRESS' | 'PENDING' | 'QUEUED' | 'REQUESTED' | 'WAITING'

export type RawCheckRun = {
  __typename: 'CheckRun'
  name: string
  // null until the run completes
  conclusion: RawCheckConclusion | null
  status: RawCheckStatus
  detailsUrl: string | null
  // workflowRun is null for checks not created by GitHub Actions
  checkSuite: { workflowRun: RawWorkflowRun | null } | null
}

// the run of a workflow a check run belongs to: databaseId only grows, so the highest is the newest run of its workflow; runAttempt is the run's latest attempt, the same on every check run of the run. The identity fields are optional because a row cached before they were asked for lacks them
export type RawWorkflowRun = {
  databaseId?: number
  createdAt?: string
  runAttempt?: number
  workflow: { databaseId?: number, name: string }
}

export type RawStatusState = 'ERROR' | 'EXPECTED' | 'FAILURE' | 'PENDING' | 'SUCCESS'

export type RawStatusContext = {
  __typename: 'StatusContext'
  context: string
  state: RawStatusState
  targetUrl: string | null
}

export type RawCheckContext = RawCheckRun | RawStatusContext

export type RawStatusCheckRollup = {
  contexts: { totalCount: number, nodes: RawCheckContext[] }
}

export type RawHeadCommit = {
  commit: {
    oid: string
    committedDate: string
    // null when the commit has no checks or statuses at all
    statusCheckRollup: RawStatusCheckRollup | null
  }
}

export type RawRecentCommit = { commit: { oid: string, committedDate: string } }

export type RawIssueRef = { number: number, title: string, url: string }

// timeline nodes, oldest first; the actor fields are null for deleted accounts
export type RawTimelineCommit = {
  __typename: 'PullRequestCommit'
  commit: { oid: string, committedDate: string, author: { name: string | null, user: RawLogin | null } | null }
}
export type RawTimelineReview = {
  __typename: 'PullRequestReview'
  // the number in the review's #pullrequestreview- anchor; absent from a row cached before it was fetched
  databaseId?: number | null
  author: RawLogin | null
  state: RawReviewState
  submittedAt: string | null
  createdAt: string
}
// databaseId is the number in the comment's #issuecomment- anchor; absent from a row cached before it was fetched
export type RawTimelineComment = { __typename: 'IssueComment', databaseId?: number | null, author: RawLogin | null, createdAt: string }
// a plain comment on the PR as GitHub sends it, its body whole; the body is read for its Reviewed commit line and dropped before the PR goes anywhere (readComments)
export type RawSentComment = { databaseId: number | null, author: RawLogin | null, createdAt: string, url: string, body: string }
// a plain comment as it is kept: the body is gone, reviewedCommit is the SHA its first Reviewed commit line carries, null when it has none, and p3s the P3 findings it names (src/p3.ts), absent when it names none
export type RawComment = Omit<RawSentComment, 'body'> & { reviewedCommit: string | null, p3s?: string[], p3Total?: number }
export type RawTimelineReviewRequested = {
  __typename: 'ReviewRequestedEvent'
  actor: RawLogin | null
  createdAt: string
  requestedReviewer: RawReviewer | null
}
export type RawTimelineReadyForReview = { __typename: 'ReadyForReviewEvent', actor: RawLogin | null, createdAt: string }
export type RawTimelineConvertToDraft = { __typename: 'ConvertToDraftEvent', actor: RawLogin | null, createdAt: string }
export type RawTimelineRenamedTitle = { __typename: 'RenamedTitleEvent', actor: RawLogin | null, createdAt: string }
export type RawTimelineForcePushed = {
  __typename: 'HeadRefForcePushedEvent'
  actor: RawLogin | null
  createdAt: string
  beforeCommit: { oid: string } | null
  afterCommit: { oid: string } | null
}

export type RawTimelineItem =
  | RawTimelineCommit
  | RawTimelineReview
  | RawTimelineComment
  | RawTimelineReviewRequested
  | RawTimelineReadyForReview
  | RawTimelineConvertToDraft
  | RawTimelineRenamedTitle
  | RawTimelineForcePushed

export type RawMergeable = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
export type RawMergeStateStatus = 'BEHIND' | 'BLOCKED' | 'CLEAN' | 'DIRTY' | 'DRAFT' | 'HAS_HOOKS' | 'UNKNOWN' | 'UNSTABLE'
export type RawReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED'

export type RawOpenPr = {
  number: number
  title: string
  url: string
  isDraft: boolean
  // null for a deleted account
  author: RawActor | null
  headRefName: string
  baseRefName: string
  // GitHub's own stack marker, the only source of a stack: stack holds the stack's size and stackEntry this PR's position in it (whether the bottom is position 1 is unverified until a marked stack is read), both null when GitHub does not mark the PR. A row cached before version 13 lacks both fields, and that reads as not marked
  stack?: { size: number } | null
  stackEntry?: { position: number } | null
  headRefOid: string
  createdAt: string
  updatedAt: string
  additions: number
  deletions: number
  changedFiles: number
  mergeable: RawMergeable
  mergeStateStatus: RawMergeStateStatus
  // null when the repository requires no review and none decided it
  reviewDecision: RawReviewDecision | null
  // read only for the no-ticket marker; never displayed
  body: string
  // when the description was last edited, and the latest edit with its editor (editor is null for a deleted account). A row cached before version 21 lacks both fields, and that reads as no edit
  lastEditedAt?: string | null
  userContentEdits?: { nodes: { createdAt: string, editor: RawLogin | null }[] }
  reviewRequests: { nodes: RawReviewRequest[] }
  latestReviews: { nodes: RawReview[] }
  // the newest approving or change-requesting review per reviewer; GitHub keeps it when a re-request
  // drops the reviewer from latestReviews, so rules read both through derive.ts's latestReviewsOf
  latestOpinionatedReviews: { nodes: RawReview[] }
  // commits(last: 1): the head commit and its checks
  headCommit: { nodes: RawHeadCommit[] }
  // commits(last: 30), oldest first: counts pushes since a review
  recentCommits: { totalCount: number, nodes: RawRecentCommit[] }
  closingIssuesReferences: { nodes: RawIssueRef[] }
  timelineItems: { nodes: RawTimelineItem[] }
  // the newest reviewsPageSize submitted reviews, oldest first, by anyone, kept whatever came after them: a re-request drops a reviewer from latestReviews and a newer review replaces an older one there, while this keeps both; totalCount is how many submitted reviews the PR has. A row cached before version 27 lacks the field, and that reads as having none
  submittedReviews?: { totalCount: number, nodes: RawReview[] }
  // the newest commentsPageSize plain comments, oldest first, by anyone, each without its body; totalCount is how many the PR has. A row cached before version 27 lacks the field, and that reads as having none
  comments?: { totalCount: number, nodes: RawComment[] }
}

// an open row as GitHub sends it, its comments and submitted reviews still carrying their bodies
export type SentOpenPr = Omit<RawOpenPr, 'comments' | 'submittedReviews'> & { comments?: { totalCount: number, nodes: RawSentComment[] }, submittedReviews?: { totalCount: number, nodes: RawSentReview[] } }

export type RawRateLimit = { cost: number, remaining: number, resetAt: string }

// P is the PR's shape: SentOpenPr as gh prints it, RawOpenPr once its comments are read
export type OpenResponseOf<P> = {
  data: {
    rateLimit: RawRateLimit
    // null when the repository does not exist or is not visible to the token
    repository: {
      defaultBranchRef: { name: string } | null
      pullRequests: { totalCount: number, pageInfo: RawPageInfo, nodes: P[] }
    } | null
  }
}
export type RawOpenResponse = OpenResponseOf<RawOpenPr>

export type NewResponseOf<P> = {
  data: {
    rateLimit: RawRateLimit
    repository: {
      defaultBranchRef: { name: string } | null
      pullRequests: { pageInfo: RawPageInfo, nodes: P[] }
    } | null
  }
}
export type RawNewResponse = NewResponseOf<RawOpenPr>

export type RawPrState = 'OPEN' | 'CLOSED' | 'MERGED'

export type SingleResponseOf<P> = {
  data: {
    rateLimit: RawRateLimit
    repository: {
      defaultBranchRef: { name: string } | null
      // null when no PR has that number
      pullRequest: (P & { state: RawPrState }) | null
    } | null
  }
}
export type RawSingleResponse = SingleResponseOf<RawOpenPr>

export type RawClosedPr = {
  number: number
  title: string
  url: string
  author: RawActor | null
  state: 'CLOSED' | 'MERGED'
  merged: boolean
  mergedBy: RawLogin | null
  closedAt: string
  headRefName: string
  // read only for the no-ticket marker; never displayed
  body: string
  closingIssuesReferences: { nodes: RawIssueRef[] }
  // the closing event: who closed an unmerged PR (a merge also emits one)
  timelineItems: { nodes: { actor: RawLogin | null, createdAt: string }[] }
}

export type RawClosedResponse = {
  data: {
    rateLimit: RawRateLimit
    search: { issueCount: number, pageInfo: RawPageInfo, nodes: RawClosedPr[] }
  }
}

// what fetchOpenPrs hands to its callback, once per page as it arrives
export type OpenPage = {
  // 1-based
  page: number
  totalCount: number
  hasNextPage: boolean
  defaultBranch: string | null
  prs: RawOpenPr[]
  rateLimit: RawRateLimit
  // the parsed gh output, for the snapshots table
  raw: RawOpenResponse
}

// what fetchPr resolves with: the PR in the open-row shape, and whether it is still open
export type SinglePr = {
  state: RawPrState
  pr: RawOpenPr
  defaultBranch: string | null
  rateLimit: RawRateLimit
}

export type ClosedResult = {
  query: string
  from: string
  to: string
  // only the PRs that closed within from..to
  prs: RawClosedPr[]
  // one parsed gh output per search page, for the snapshots table; it also holds the PRs the search found that closed before from
  raw: RawClosedResponse[]
}

// the command runner every gh call goes through; tests pass a fake that replays fixtures

export type RunResult = { code: number, stdout: string, stderr: string }
// signal: when it aborts, the runner stops the child it spawned (SIGTERM, then SIGKILL after a short grace); the caller has stopped waiting by then and the child's late result is dropped
export type RunOptions = { env?: Record<string, string>, signal?: AbortSignal }
export type Runner = (args: string[], options?: RunOptions) => Promise<RunResult>

export type GhErrorKind = 'auth' | 'network' | 'rateLimit' | 'graphql' | 'command' | 'parse' | 'timeout'

export class GhError extends Error {
  override name = 'GhError'
  kind: GhErrorKind
  stderr: string
  constructor (kind: GhErrorKind, message: string, stderr = '') {
    super(message)
    this.kind = kind
    this.stderr = stderr
  }
}

// gh did not answer within its deadline and was told to stop. phase says which kind of step it was: a read (the token, the account lookup, a read before the write) has changed nothing on GitHub, while a write that timed out may or may not have landed
export class GhTimeoutError extends GhError {
  override name = 'GhTimeoutError'
  phase: 'read' | 'write'
  constructor (phase: 'read' | 'write', message: string) {
    super('timeout', message)
    this.phase = phase
  }
}

// the deadlines of one write: readMs bounds the token read, the account lookup, and each read before the write; writeMs bounds the write itself
export type WriteLimits = { readMs: number, writeMs: number }

// a write that did not run because the account gh would write as could not be confirmed as the expected one: login is the account gh reported, or null when it could not be read at all
export class WriteIdentityError extends Error {
  override name = 'WriteIdentityError'
  login: string | null
  errorKind: GhErrorKind | null
  constructor (message: string, login: string | null, errorKind: GhErrorKind | null = null) {
    super(message)
    this.login = login
    this.errorKind = errorKind
  }
}

// how long a child that was told to stop gets before it is killed outright
export const killGraceMs = 2000

// spawns the real command; resolves with its exit code rather than rejecting on failure. An aborted signal sends the child SIGTERM and, if it is still there after the grace, SIGKILL, so a child that ignores SIGTERM does not outlive the deadline that gave up on it
export const commandRunner = (command: string, grace = killGraceMs): Runner => (args, options = {}) =>
  new Promise((resolve, reject) => {
    const { signal } = options
    if (signal?.aborted === true) {
      resolve({ code: 1, stdout: '', stderr: 'not started: stopped before it began' })
      return
    }
    const child = spawn(command, args, {
      env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let killer: ReturnType<typeof setTimeout> | null = null
    const stop = (): void => {
      child.kill('SIGTERM')
      killer = setTimeout(() => child.kill('SIGKILL'), grace)
    }
    signal?.addEventListener('abort', stop, { once: true })
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      signal?.removeEventListener('abort', stop)
      if (killer !== null) clearTimeout(killer)
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      })
    })
  })

const reviewerFields = '__typename ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Team { name }'
const actorFields = '__typename login avatarUrl'
const issueRefFields = 'closingIssuesReferences(first: 10) { nodes { number title url } }'

// how many of a PR's submitted reviews the open-PR query reads: the newest 50. An older one is not seen unless latestReviews or latestOpinionatedReviews still hold it; viewerPosts says when that may have happened
export const reviewsPageSize = 50

// how many of a PR's plain comments the open-PR query reads: the newest 50. A comment older than those is not seen, so a post of the viewer's that 50 newer comments have pushed past reads as absent; viewerPosts says when that may have happened
export const commentsPageSize = 50

// every field an open row is derived from, shared by the open list and the one-PR refresh
const openPrFields = `number title url isDraft
author { ${actorFields} }
headRefName baseRefName headRefOid
stack { size } stackEntry { position }
createdAt updatedAt additions deletions changedFiles
mergeable mergeStateStatus reviewDecision
body lastEditedAt
userContentEdits(first: 1) { nodes { createdAt editor { login } } }
reviewRequests(first: 50) { nodes { requestedReviewer { ${reviewerFields} } } }
latestReviews(first: 50) { nodes { databaseId author { login } state submittedAt commit { oid } } }
latestOpinionatedReviews(first: 50) { nodes { databaseId author { login } state submittedAt commit { oid } } }
submittedReviews: reviews(last: ${reviewsPageSize}, states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]) { totalCount nodes { databaseId author { __typename login } state submittedAt commit { oid } body } }
headCommit: commits(last: 1) {
  nodes {
    commit {
      oid committedDate
      statusCheckRollup {
        contexts(first: 100) {
          totalCount
          nodes {
            __typename
            ... on CheckRun { name conclusion status detailsUrl checkSuite { workflowRun { databaseId createdAt runAttempt workflow { databaseId name } } } }
            ... on StatusContext { context state targetUrl }
          }
        }
      }
    }
  }
}
recentCommits: commits(last: 30) { totalCount nodes { commit { oid committedDate } } }
${issueRefFields}
comments(last: ${commentsPageSize}) { totalCount nodes { databaseId author { __typename login } createdAt url body } }
timelineItems(last: 5, itemTypes: [PULL_REQUEST_COMMIT, PULL_REQUEST_REVIEW, ISSUE_COMMENT, REVIEW_REQUESTED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, RENAMED_TITLE_EVENT, HEAD_REF_FORCE_PUSHED_EVENT]) {
  nodes {
    __typename
    ... on PullRequestCommit { commit { oid committedDate author { name user { login } } } }
    ... on PullRequestReview { databaseId author { login } state submittedAt createdAt }
    ... on IssueComment { databaseId author { login } createdAt }
    ... on ReviewRequestedEvent { actor { login } createdAt requestedReviewer { ${reviewerFields} } }
    ... on ReadyForReviewEvent { actor { login } createdAt }
    ... on ConvertToDraftEvent { actor { login } createdAt }
    ... on RenamedTitleEvent { actor { login } createdAt }
    ... on HeadRefForcePushedEvent { actor { login } createdAt beforeCommit { oid } afterCommit { oid } }
  }
}`

export const openPrsQuery = `query OpenPullRequests($owner: String!, $name: String!, $first: Int!, $after: String) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequests(states: OPEN, orderBy: { field: UPDATED_AT, direction: DESC }, first: $first, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        ${openPrFields}
      }
    }
  }
}`

// one PR by number, for a row's own refresh; state says whether it is still open
export const singlePrQuery = `query SinglePullRequest($owner: String!, $name: String!, $number: Int!) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequest(number: $number) {
      state
      ${openPrFields}
    }
  }
}`

// open PRs newest created first, one small page at a time, for Get new: exactly the open query's PR fields, so a PR found here makes a whole row
export const newPrsQuery = `query NewPullRequests($owner: String!, $name: String!, $first: Int!, $after: String) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequests(states: OPEN, orderBy: { field: CREATED_AT, direction: DESC }, first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ${openPrFields}
      }
    }
  }
}`

export const closedPrsQuery = `query ClosedPullRequests($q: String!, $first: Int!, $after: String) {
  rateLimit { cost remaining resetAt }
  search(query: $q, type: ISSUE, first: $first, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number title url
        author { ${actorFields} }
        state merged mergedBy { login } closedAt headRefName
        body
        ${issueRefFields}
        timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { actor { login } createdAt } } }
      }
    }
  }
}`

const classify = (stderr: string): GhErrorKind => {
  if (/HTTP 401|bad credentials|gh auth login|not logged in/i.test(stderr)) return 'auth'
  if (/rate limit|RATE_LIMITED|HTTP 429|secondary rate/i.test(stderr)) return 'rateLimit'
  if (/error connecting|dial tcp|no such host|timeout|timed out|connection (refused|reset)|network is unreachable|TLS handshake|HTTP 50[234]/i.test(stderr)) return 'network'
  return 'command'
}

const firstLine = (text: string): string => text.trim().split('\n')[0] ?? ''

// uncertain-outcome indicators: a lost connection, a timeout, transport truncation/reset, or any HTTP 5xx; these always take precedence over refusal words, since a post that hit them may have landed
const uncertainOutcome = /error connecting|dial tcp|no such host|timeout|timed out|deadline exceeded|context canceled|connection (refused|reset)|broken pipe|unexpected eof|\beof\b|closed network connection|network is unreachable|TLS handshake|HTTP 5\d\d/i

// whether gh's error says GitHub answered and refused, so nothing landed: an authentication or rate-limit failure, an HTTP 4xx, or a GraphQL error, never a network failure or any uncertain-outcome indicator (a lost connection, a timeout, or any HTTP 5xx, which take precedence). kind is the error's own kind, which classify gave it from the same text unless the caller knew better
export const refusedByGitHubText = (kind: GhErrorKind, stderr: string): boolean =>
  kind !== 'network' && !uncertainOutcome.test(stderr) && (kind === 'auth' || kind === 'rateLimit' || /HTTP 4\d\d|GraphQL:/.test(stderr))

// the same reading of an error a worker recorded in words, such as a review's own failed post, which has no kind of its own: the text is classified as gh's stderr is
export const refusedByGitHubWords = (text: string): boolean => refusedByGitHubText(classify(text), text)

// stops waiting for a promise after ms: rejects with the error timedOut makes and aborts the signal the work was given. The first outcome settles the result; whatever the work does afterward is dropped, and a rejection after the deadline is swallowed so it is never unhandled. The gh steps of a post use it, and so do the post's local file steps (src/actions.ts)
export const withinDeadline = <T>(ms: number, timedOut: () => Error, start: (signal: AbortSignal) => Promise<T>): Promise<T> => {
  const controller = new AbortController()
  const work = start(controller.signal)
  work.catch(() => {})
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort()
      reject(timedOut())
    }, ms)
    work.then((value) => {
      clearTimeout(timer)
      resolve(value)
    }, (error: unknown) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

export type Gh = {
  // runs gh with the cached token, refreshing it once on a 401
  run: (args: string[]) => Promise<string>
  graphql: <T>(query: string, variables: Record<string, string | number | null>) => Promise<T>
  // a GitHub write as the expected account: reads one token, confirms with it that gh is signed in as that account, then runs the write with the same token. It runs at most once: a failure of the lookup or the write, a 401 included, is never retried and never meets another token. With limits, every step is bounded: one that does not answer in time is told to stop and the write fails with GhTimeoutError (phase read before the write, write for the write itself), and a late answer from it is dropped, so nothing after it runs. A mismatch or an unreadable account throws WriteIdentityError before anything is written. The optional check runs after the account is confirmed and before the write, reading through the same token; if it throws, nothing is written and its error propagates unchanged
  write: (args: string[], expected: string, check?: (read: (args: string[]) => Promise<string>) => Promise<void>, limits?: WriteLimits) => Promise<string>
}

// holds the token in memory only; it is read once and again after any 401
export const createGh = (runner: Runner): Gh => {
  // shared while it is being read, so concurrent first calls ask gh once
  let token: Promise<string> | null = null

  // a runner that cannot start gh at all (not installed, not on PATH) rejects
  const spawnSafe = async (args: string[], options?: RunOptions): Promise<RunResult> => {
    try {
      return await runner(args, options)
    } catch (error) {
      throw new GhError('command', `cannot run gh: ${(error as Error).message}`)
    }
  }

  // a gh step under its deadline: a GhTimeoutError of its phase when it passes
  const within = <T>(ms: number, phase: 'read' | 'write', what: string, start: (signal: AbortSignal) => Promise<T>): Promise<T> =>
    withinDeadline(ms, () => new GhTimeoutError(phase, `${what} did not answer within ${Math.round(ms / 1000)} seconds`), start)

  // one gh call under a deadline, or none
  const bounded = (args: string[], options: RunOptions, limit: { ms: number, phase: 'read' | 'write' } | undefined): Promise<RunResult> =>
    limit === undefined ? spawnSafe(args, options) : within(limit.ms, limit.phase, `gh ${args[0]}`, (signal) => spawnSafe(args, { ...options, signal }))

  const readToken = async (signal?: AbortSignal): Promise<string> => {
    const result = await spawnSafe(['auth', 'token'], signal === undefined ? undefined : { signal })
    const value = result.stdout.trim()
    if (result.code !== 0 || value === '') {
      throw new GhError('auth', `gh auth token failed: ${firstLine(result.stderr) || 'no token'}`, result.stderr)
    }
    return value
  }

  const attempt = async (args: string[]): Promise<RunResult> => {
    const reading = token ??= readToken()
    let value: string
    try {
      value = await reading
    } catch (error) {
      // a failed read is not kept: the next call asks gh again
      if (token === reading) token = null
      throw error
    }
    return spawnSafe(args, { env: { GH_TOKEN: value } })
  }

  const runRaw = async (args: string[]): Promise<RunResult> => {
    let result = await attempt(args)
    if (result.code !== 0 && classify(result.stderr) === 'auth') {
      token = null
      result = await attempt(args)
    }
    return result
  }

  const run = async (args: string[]): Promise<string> => {
    const result = await runRaw(args)
    if (result.code !== 0) {
      throw new GhError(classify(result.stderr), `gh ${args[0]} failed: ${firstLine(result.stderr)}`, result.stderr)
    }
    return result.stdout
  }

  const write = async (args: string[], expected: string, check?: (read: (args: string[]) => Promise<string>) => Promise<void>, limits?: WriteLimits): Promise<string> => {
    const readLimit = limits === undefined ? undefined : { ms: limits.readMs, phase: 'read' as const }
    const writeLimit = limits === undefined ? undefined : { ms: limits.writeMs, phase: 'write' as const }
    const own = token === null
    const reading = token ??= limits === undefined ? readToken() : within(limits.readMs, 'read', 'gh auth token', (signal) => readToken(signal))
    let value: string
    try {
      // a token read some other call began is shared, so it is waited for under the deadline but not stopped
      value = await (limits === undefined || own ? reading : within(limits.readMs, 'read', 'gh auth token', () => reading))
    } catch (error) {
      if (token === reading) token = null
      if (error instanceof GhTimeoutError) throw error
      throw new WriteIdentityError(`cannot confirm which account gh uses: ${(error as Error).message}`, null, error instanceof GhError ? error.kind : null)
    }
    const forget = (result: RunResult): void => {
      // a 401 means the cached token is dead for the reads that follow; this write is not retried
      if (result.code !== 0 && classify(result.stderr) === 'auth') token = null
    }
    const env = { GH_TOKEN: value }
    let lookup: RunResult
    try {
      lookup = await bounded(['api', 'user', '--jq', '.login'], { env }, readLimit)
    } catch (error) {
      if (error instanceof GhTimeoutError) throw error
      throw new WriteIdentityError(`cannot confirm which account gh uses: ${(error as Error).message}`, null, error instanceof GhError ? error.kind : null)
    }
    forget(lookup)
    if (lookup.code !== 0) {
      throw new WriteIdentityError(`cannot confirm which account gh uses: gh api failed: ${firstLine(lookup.stderr)}`, null, classify(lookup.stderr))
    }
    const login = lookup.stdout.trim()
    if (login.toLowerCase() !== expected.toLowerCase()) {
      throw new WriteIdentityError(`gh is signed in as ${login || 'nobody'}, but the viewer is ${expected}; switch with gh auth switch before acting`, login)
    }
    if (check !== undefined) {
      // read-only, with the token that was just verified; a 401 here is not retried either
      await check(async (readArgs) => {
        const read = await bounded(readArgs, { env }, readLimit)
        forget(read)
        if (read.code !== 0) throw new GhError(classify(read.stderr), `gh ${readArgs[0]} failed: ${firstLine(read.stderr)}`, read.stderr)
        return read.stdout
      })
    }
    const result = await bounded(args, { env }, writeLimit)
    forget(result)
    if (result.code !== 0) {
      throw new GhError(classify(result.stderr), `gh ${args[0]} failed: ${firstLine(result.stderr)}`, result.stderr)
    }
    return result.stdout
  }

  const graphql = async <T>(query: string, variables: Record<string, string | number | null>): Promise<T> => {
    const args = ['api', 'graphql', '-f', `query=${query}`]
    for (const [key, value] of Object.entries(variables)) {
      if (value === null) continue
      // -F sends numbers as numbers; -f keeps strings as strings
      args.push(typeof value === 'number' ? '-F' : '-f', `${key}=${value}`)
    }
    const result = await runRaw(args)
    let parsed: { data?: unknown, errors?: { type?: string, message: string }[] } | null = null
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      parsed = null
    }
    // gh exits non-zero on GraphQL errors and still prints the body
    const errors = parsed?.errors ?? []
    if (errors.length > 0) {
      const kind = errors.some((error) => error.type === 'RATE_LIMITED') ? 'rateLimit' : 'graphql'
      throw new GhError(kind, `GitHub GraphQL error: ${errors.map((error) => error.message).join('; ')}`, result.stderr)
    }
    if (result.code !== 0) {
      throw new GhError(classify(result.stderr), `gh api graphql failed: ${firstLine(result.stderr)}`, result.stderr)
    }
    if (parsed === null || parsed.data === undefined || parsed.data === null) {
      throw new GhError('parse', 'gh api graphql returned no data', result.stderr)
    }
    return parsed as T
  }

  return { run, graphql, write }
}

export const fetchViewerLogin = async (gh: Gh): Promise<string> =>
  (await gh.run(['api', 'user', '--jq', '.login'])).trim()

// how many lines at the top of a comment's body are read for its Reviewed commit line; a report puts it on its first line, and the files in reportsDir are read as far
export const commentHeadLines = 20

const reviewedLine = /^\s*(?:[*_#-]+\s*)?Reviewed commit:/
// the SHA a Reviewed commit line names: only the code span right after @, as the review prompts write it (`<branch>` @ `<short-sha>`). Unlike a report file's reading, no other code span stands in for it, since a branch name can look like a SHA
const reviewedSha = /@\s*`([0-9a-f]{4,40})`/i
// a code fence as Markdown reads one: three or more backticks or tildes, indented at most three spaces, and the rest of the line
const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/
// a quote marker, or several nested, and the text after them
const quoteMarkers = /^(?: {0,3}> ?)+/
// a line that starts a block of its own, so it ends a quoted paragraph rather than continuing it: a heading, a list item, a thematic break, or a fence
const interruptLine = /^ {0,3}(?:#{1,6}(?:\s|$)|[-*+]\s|1[.)]\s|(?:[-*_][ \t]*){3,}$|```|~~~)/

// the SHA on the first Reviewed commit line in a comment's first commentHeadLines lines, null when there is none or that line names no SHA; quoted and fenced text is never the comment's own (section 10 of DESIGN.md, The viewer's posts on GitHub)
export const commentReviewedCommit = (body: string): string | null => {
  let fence: string | null = null
  // a quoted paragraph is open, so an unmarked line that starts no block of its own continues it
  let quotedParagraph = false
  let start = 0
  for (let read = 0; read < commentHeadLines && start <= body.length; read += 1) {
    const end = body.indexOf('\n', start)
    const line = body.slice(start, end === -1 ? body.length : end).replace(/\r$/, '')
    start = end === -1 ? body.length + 1 : end + 1
    const marker = fenceLine.exec(line)
    if (fence !== null) {
      if (marker?.[1] !== undefined && marker[1][0] === fence[0] && marker[1].length >= fence.length && (marker[2] ?? '').trim() === '') fence = null
      continue
    }
    const quote = quoteMarkers.exec(line)
    if (quote !== null) {
      quotedParagraph = line.slice(quote[0].length).trim() !== ''
      continue
    }
    if (line.trim() === '') {
      quotedParagraph = false
      continue
    }
    if (quotedParagraph && !interruptLine.test(line)) continue
    quotedParagraph = false
    // a backtick fence's info string holds no backtick, so a line like that is inline code, not a fence
    if (marker?.[1] !== undefined && !(marker[1][0] === '`' && (marker[2] ?? '').includes('`'))) {
      fence = marker[1]
      continue
    }
    if (reviewedLine.test(line)) {
      const rest = line.slice(line.indexOf('Reviewed commit:') + 'Reviewed commit:'.length)
      return reviewedSha.exec(rest)?.[1]?.toLowerCase() ?? null
    }
  }
  return null
}

// a PR as GitHub sent it, with each comment's body read for its commit and its P3 findings, and each submitted review's for its P3 findings, then dropped, so no comment or review body reaches the cache, its snapshots, or anything else; a PR without either field, as a fixture or an older answer has it, is left without it
export const readComments = (pr: SentOpenPr): RawOpenPr => {
  const { comments, submittedReviews, ...rest } = pr
  return {
    ...rest,
    ...(submittedReviews === undefined ? {} : {
      submittedReviews: {
        totalCount: submittedReviews.totalCount,
        nodes: submittedReviews.nodes.map(({ body, ...review }) => body === undefined ? review : body.trim() === '' ? { ...review, p3s: null } : { ...review, ...p3Fields(p3Scan(body)) }),
      },
    }),
    ...(comments === undefined ? {} : {
      comments: {
        totalCount: comments.totalCount,
        nodes: comments.nodes.map(({ body, ...comment }) => {
          const scan = p3Scan(body)
          return { ...comment, reviewedCommit: commentReviewedCommit(body), ...(scan.total === 0 ? {} : p3Fields(scan)) }
        }),
      },
    }),
  }
}

// a page with every PR's comments read, so the snapshot it becomes holds no comment body either
const readOpenPage = (raw: OpenResponseOf<SentOpenPr>): RawOpenResponse => {
  const { repository } = raw.data
  if (repository === null) return { data: { ...raw.data, repository } }
  return { data: { ...raw.data, repository: { ...repository, pullRequests: { ...repository.pullRequests, nodes: repository.pullRequests.nodes.map(readComments) } } } }
}

const readNewPage = (raw: NewResponseOf<SentOpenPr>): RawNewResponse => {
  const { repository } = raw.data
  if (repository === null) return { data: { ...raw.data, repository } }
  return { data: { ...raw.data, repository: { ...repository, pullRequests: { ...repository.pullRequests, nodes: repository.pullRequests.nodes.map(readComments) } } } }
}

// one post of the viewer's on a PR: a review (form approve, requestChanges, or comment, or dismissed for an approval or change request someone dismissed, whose form GitHub no longer says) or a plain comment (form comment). commit is the commit it is at: a review's full commit SHA, or the SHA a comment's first Reviewed commit line carries as written (usually short), null when the comment has no such line, which means a post at an unknown commit and never one at the head. url is null for a review read before its id was fetched
export type ViewerPost = {
  kind: 'review' | 'comment'
  form: PostForm | 'dismissed'
  commit: string | null
  at: string
  url: string | null
}

// the viewer's posts on one PR, oldest first. reviewsComplete and commentsComplete are false when the PR has more submitted reviews (reviewsPageSize) or plain comments (commentsPageSize) than were read, so an older post of the viewer's may be missing; a row cached without either field reads as having none of it, complete
export type ViewerPosts = { posts: ViewerPost[], reviewsComplete: boolean, commentsComplete: boolean }

const reviewForms: Record<RawReviewState, ViewerPost['form'] | null> = {
  APPROVED: 'approve',
  CHANGES_REQUESTED: 'requestChanges',
  COMMENTED: 'comment',
  DISMISSED: 'dismissed',
  // not submitted, so not a post
  PENDING: null,
}

const sameLogin = (author: RawLogin | null, viewer: string): boolean =>
  author !== null && viewer !== '' && author.login.toLowerCase() === viewer.toLowerCase()

// pure: reads the cached rows, never GitHub. Reviews come from the newest reviewsPageSize submitted reviews, which keep a review a re-request or a newer review dropped from latestReviews, and from latestReviews and latestOpinionatedReviews, which add the viewer's newest review and decision when they are older than those; a review in more than one counts once. Comments come from the newest commentsPageSize; a review or a comment by anyone else is never the viewer's post. Nothing here is stored
export const viewerPosts = (pr: Pick<RawOpenPr, 'url' | 'latestReviews' | 'latestOpinionatedReviews' | 'submittedReviews' | 'comments'>, viewer: string): ViewerPosts => {
  const posts: ViewerPost[] = []
  const seen = new Set<string>()
  const submitted = pr.submittedReviews ?? { totalCount: 0, nodes: [] }
  for (const review of [...submitted.nodes, ...pr.latestReviews.nodes, ...pr.latestOpinionatedReviews.nodes]) {
    const form = reviewForms[review.state]
    if (form === null || review.submittedAt === null || !sameLogin(review.author, viewer)) continue
    const key = review.databaseId == null ? `${review.state}:${review.submittedAt}:${review.commit?.oid ?? ''}` : String(review.databaseId)
    if (seen.has(key)) continue
    seen.add(key)
    posts.push({
      kind: 'review',
      form,
      commit: review.commit?.oid.toLowerCase() ?? null,
      at: review.submittedAt,
      url: review.databaseId == null ? null : `${pr.url}#pullrequestreview-${review.databaseId}`,
    })
  }
  const comments = pr.comments ?? { totalCount: 0, nodes: [] }
  for (const comment of comments.nodes) {
    if (!sameLogin(comment.author, viewer)) continue
    posts.push({ kind: 'comment', form: 'comment', commit: comment.reviewedCommit, at: comment.createdAt, url: comment.url })
  }
  posts.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  return { posts, reviewsComplete: submitted.totalCount <= submitted.nodes.length, commentsComplete: comments.totalCount <= comments.nodes.length }
}

const splitRepo = (repo: string): { owner: string, name: string } => {
  const [owner, name, ...rest] = repo.split('/')
  if (!owner || !name || rest.length > 0) throw new GhError('command', `repo must look like owner/name, got ${repo}`)
  return { owner, name }
}

export type FetchOptions = { pageSize?: number }

// fetches open PRs most recently updated first, awaiting onPage for each page before asking
// for the next; a failure throws after the pages already delivered
export const fetchOpenPrs = async (
  gh: Gh,
  repo: string,
  onPage: (page: OpenPage) => void | Promise<void>,
  { pageSize = 100 }: FetchOptions = {},
): Promise<{ pages: number, totalCount: number }> => {
  const { owner, name } = splitRepo(repo)
  let after: string | null = null
  let page = 0
  let totalCount = 0
  for (;;) {
    const raw: RawOpenResponse = readOpenPage(await gh.graphql<OpenResponseOf<SentOpenPr>>(openPrsQuery, { owner, name, first: pageSize, after }))
    const repository = raw.data.repository
    if (repository === null) throw new GhError('graphql', `repository ${repo} not found`)
    const { pullRequests } = repository
    page += 1
    totalCount = pullRequests.totalCount
    await onPage({
      page,
      totalCount,
      hasNextPage: pullRequests.pageInfo.hasNextPage,
      defaultBranch: repository.defaultBranchRef?.name ?? null,
      prs: pullRequests.nodes,
      rateLimit: raw.data.rateLimit,
      raw,
    })
    if (!pullRequests.pageInfo.hasNextPage) break
    if (pullRequests.pageInfo.endCursor === null || pullRequests.pageInfo.endCursor === after) {
      throw new GhError('parse', 'open PR pagination did not advance')
    }
    after = pullRequests.pageInfo.endCursor
  }
  return { pages: page, totalCount }
}

// one PR by number, in the same shape as an open-list node; its state is kept apart
export const fetchPr = async (gh: Gh, repo: string, number: number): Promise<SinglePr> => {
  const { owner, name } = splitRepo(repo)
  const raw = await gh.graphql<SingleResponseOf<SentOpenPr>>(singlePrQuery, { owner, name, number })
  const repository = raw.data.repository
  if (repository === null) throw new GhError('graphql', `repository ${repo} not found`)
  if (repository.pullRequest === null) throw new GhError('graphql', `PR #${number} not found in ${repo}`)
  const { state, ...sent } = repository.pullRequest
  return { state, pr: readComments(sent), defaultBranch: repository.defaultBranchRef?.name ?? null, rateLimit: raw.data.rateLimit }
}

// how many open PRs each of Get new's pages asks for: ten keep a page at one point of the rate limit
export const newPrsPageSize = 10

// what fetchNewPrs resolves with: the open PRs created after the newest one known, newest created first, in the open-row shape, and how many pages it read
export type NewPrs = {
  prs: RawOpenPr[]
  pages: number
  defaultBranch: string | null
}

// the open PRs newest created first, page by page, up to the first one known says it already holds, or the end of the list; creation times never change, so a PR on a later page was created before every PR on an earlier one. Nothing is handed over until every page has answered, so a failure on any page throws and returns none
export const fetchNewPrs = async (gh: Gh, repo: string, known: (number: number) => boolean, first: number = newPrsPageSize): Promise<NewPrs> => {
  const { owner, name } = splitRepo(repo)
  const found = new Map<number, RawOpenPr>()
  let after: string | null = null
  let pages = 0
  let defaultBranch: string | null = null
  for (;;) {
    const raw: RawNewResponse = readNewPage(await gh.graphql<NewResponseOf<SentOpenPr>>(newPrsQuery, { owner, name, first, after }))
    const repository = raw.data.repository
    if (repository === null) throw new GhError('graphql', `repository ${repo} not found`)
    pages += 1
    defaultBranch = repository.defaultBranchRef?.name ?? defaultBranch
    const { pullRequests } = repository
    for (const pr of pullRequests.nodes) {
      if (known(pr.number)) return { prs: [...found.values()], pages, defaultBranch }
      // a PR opened while the pages are read moves the rest down by one, so a page can repeat the last PR of the one before
      if (!found.has(pr.number)) found.set(pr.number, pr)
    }
    if (!pullRequests.pageInfo.hasNextPage) return { prs: [...found.values()], pages, defaultBranch }
    if (pullRequests.pageInfo.endCursor === null || pullRequests.pageInfo.endCursor === after) {
      throw new GhError('parse', 'new PR pagination did not advance')
    }
    after = pullRequests.pageInfo.endCursor
  }
}

// GitHub search takes second precision with an explicit offset
export const searchTime = (iso: string): string =>
  new Date(iso).toISOString().replace(/\.\d{3}Z$/, '+00:00')

// the cycle's closed search: GitHub's index can hold a closed PR that closed: never matches while updated: does, and closing a PR updates it, so every PR closed since from was updated since from. No upper bound, so a PR updated again after to still matches; fetchClosedPrs drops the rows that closed outside from..to
export const closedSearchQuery = (repo: string, from: string): string =>
  `repo:${repo} is:pr is:closed updated:>=${searchTime(from)}`

// the Closed section's own dates: from may be empty for no lower bound, and to is the range's exclusive end. The search's bounds are inclusive and in whole seconds, so it ends at the second holding the last millisecond before to: a second before a midnight, and the current second when to is now, part of which is in the range (the server keeps only rows closed before to). GitHub returns at most 1000 results for a search and has no sort by closing time, so the most recently updated come first, which for closed PRs is close to the most recently closed
export const closedRangeSearchQuery = (repo: string, from: string, to: string): string => {
  const last = searchTime(new Date(Date.parse(to) - 1).toISOString())
  return `repo:${repo} is:pr is:closed closed:${from === '' ? '<=' : `${searchTime(from)}..`}${last} sort:updated-desc`
}

// every page of one closed search, in order
const searchClosed = async (gh: Gh, query: string, pageSize: number): Promise<RawClosedResponse[]> => {
  const raw: RawClosedResponse[] = []
  let after: string | null = null
  for (;;) {
    const response: RawClosedResponse = await gh.graphql<RawClosedResponse>(closedPrsQuery, { q: query, first: pageSize, after })
    raw.push(response)
    const { pageInfo } = response.data.search
    if (!pageInfo.hasNextPage) break
    if (pageInfo.endCursor === null || pageInfo.endCursor === after) {
      throw new GhError('parse', 'closed PR search pagination did not advance')
    }
    after = pageInfo.endCursor
  }
  return raw
}

// search nodes for non-PR results come back empty; keep only PRs
const closedNodes = (raw: readonly RawClosedResponse[]): RawClosedPr[] =>
  raw.flatMap((response) => response.data.search.nodes).filter((node) => typeof node.number === 'number')

// the PRs whose own closing time is within from..to, both ends included, as the closed: qualifier's range is; GitHub gives closedAt in whole seconds, so one closed in the second holding to is kept, as that qualifier keeps it
export const closedWithin = (prs: readonly RawClosedPr[], from: string, to: string): RawClosedPr[] => {
  const start = Date.parse(from)
  const end = Date.parse(to)
  return prs.filter((pr) => {
    const at = Date.parse(pr.closedAt)
    return at >= start && at <= end
  })
}

// true when GitHub counted more results than a search returned: its search stops at 1000, so a closed search that reached that cap left some PRs out and cannot say which
export const closedSearchLimited = (result: Pick<ClosedResult, 'raw'>): boolean =>
  (result.raw[0]?.data.search.issueCount ?? 0) > result.raw.reduce((count, response) => count + response.data.search.nodes.length, 0)

// one search covering both Closed ranges; from is the start of Yesterday (Monday rule included) and to is now; resolves once every search page has arrived. prs holds only the PRs that closed within from..to, so nothing that reads the result sees a PR the search found only because it was updated since from; raw keeps every page as GitHub sent it
export const fetchClosedPrs = async (
  gh: Gh,
  repo: string,
  from: string,
  to: string,
  { pageSize = 100 }: FetchOptions = {},
): Promise<ClosedResult> => {
  splitRepo(repo)
  const query = closedSearchQuery(repo, from)
  const raw = await searchClosed(gh, query, pageSize)
  return { query, from, to, prs: closedWithin(closedNodes(raw), from, to), raw }
}

// the PRs closed in the Closed section's own dates, read on request and stored nowhere; total is how many GitHub counted, which is more than prs holds once it passes GitHub's 1000-result limit
export const fetchClosedRange = async (
  gh: Gh,
  repo: string,
  from: string,
  to: string,
  { pageSize = 100 }: FetchOptions = {},
): Promise<{ prs: RawClosedPr[], total: number }> => {
  splitRepo(repo)
  const raw = await searchClosed(gh, closedRangeSearchQuery(repo, from, to), pageSize)
  return { prs: closedNodes(raw), total: raw[0]?.data.search.issueCount ?? 0 }
}
