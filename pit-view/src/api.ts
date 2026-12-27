// src/api.ts
// the API suite (section 17 of DESIGN.md): one table of every route the server answers, which the server dispatches from and GET /api/routes prints, so the catalog cannot drift, and the rules for who may call each route
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TokenCheck, TokenScope } from './tokens.ts'

// what a route does: a read changes nothing, a write changes something, in Pit View or beyond it
export type RouteScope = 'read' | 'write'
// which bearer tokens a route accepts: none, any token (read), or a write token only (write)
export type BearerRule = 'none' | 'read' | 'write'
// what a request without a bearer token needs besides the Host check, the foreign-Origin refusal, and sign-in through the proxy: nothing more, an Origin header, the page's token, or both
export type PageRule = 'none' | 'origin' | 'token' | 'token+origin'
// how the path is matched: exactly, with parameters in braces, exactly but answered with a server-sent event stream, or as the static fallback for every path outside /api that no other entry matches
export type RouteMatch = 'exact' | 'parameters' | 'stream' | 'fallback'

export type RouteEntry = {
  // the name the server registers the handler under
  id: string
  method: string
  // the catalog's path: a parameter is written {name}, and the fallback is /*
  path: string
  match: RouteMatch
  description: string
  scope: RouteScope
  // true when the route writes to GitHub, or may under some setting (a run that may post, a save that turns posting on); such a route never accepts a bearer token
  writesGithub: boolean
  bearer: BearerRule
  page: PageRule
  // sign-in's own routes: answered only through the proxy, before the session check, and 404 on open loopback
  proxyOnly?: boolean
}

// who made a request: the page (any request without a bearer token) or a named token
export type Actor = { kind: 'page' } | { kind: 'token', name: string, scope: TokenScope }
export const pageActor: Actor = { kind: 'page' }

// what every handler is given besides the request: the signed-in login through the proxy (null on open loopback) and who is asking
export type RequestContext = { signedIn: string | null, actor: Actor }
export type Handler = (req: IncomingMessage, res: ServerResponse, url: URL, match: RegExpExecArray, context: RequestContext) => Promise<void> | void

// a route a test server adds to the table with its handler, so the bearer rules can be shown on a route no real entry has yet
export type ExtraRoute = { entry: RouteEntry, handle: Handler }

// the static fallback's own pattern: every path outside /api, which the page and its assets are served from
const fallbackPattern = /^\/(?!api(?:\/|$))/

const read = { scope: 'read', writesGithub: false, bearer: 'read', page: 'none' } as const
const localWrite = { scope: 'write', writesGithub: false, bearer: 'none' } as const
const githubWrite = { scope: 'write', writesGithub: true, bearer: 'none' } as const
// a write that stays inside Pit View and Dispatch, which a write token may call as well as the page
const tokenWrite = { scope: 'write', writesGithub: false, bearer: 'write', page: 'token+origin' } as const

// every route the server answers, in the order the server tries them: the order decides nothing but the methods a 405's Allow header lists, which follow it; a route whose path the static fallback's pattern also matches is taken before the fallback wherever it stands
export const routeTable = [
  { id: 'frontDoor', method: 'GET', path: '/api', match: 'exact', description: 'The front door: what Pit View is, where the route catalog is, how to authenticate, and the version.', ...read },
  { id: 'routes', method: 'GET', path: '/api/routes', match: 'exact', description: 'The route catalog: every route with its method, path, match, description, scope, whether it writes to GitHub, the bearer tokens it accepts, and what a page needs.', ...read },
  { id: 'view', method: 'GET', path: '/api/view', match: 'exact', description: 'The whole dashboard from the cache, at once.', ...read },
  { id: 'events', method: 'GET', path: '/api/events', match: 'stream', description: 'The server-sent event stream of patches; the query carries client, visible, paused, idle, and lastUpdate, and opening it registers the client.', ...read },
  { id: 'clientState', method: 'POST', path: '/api/clients/{id}', match: 'parameters', description: "A connected page's visible, paused, and idle state.", ...localWrite, page: 'none' },
  { id: 'refresh', method: 'POST', path: '/api/refresh', match: 'exact', description: 'Start a refresh cycle now, or join the running one; it reads GitHub.', ...localWrite, page: 'none' },
  { id: 'getNew', method: 'POST', path: '/api/prs/new', match: 'exact', description: 'Get new: add the open PRs the cache has never held; it reads GitHub.', ...localWrite, page: 'none' },
  { id: 'prRefresh', method: 'POST', path: '/api/prs/{number}/refresh', match: 'parameters', description: "Read one PR from GitHub again, outside any cycle.", ...localWrite, page: 'none' },
  { id: 'prAction', method: 'POST', path: '/api/prs/{number}/actions', match: 'parameters', description: "A direct action on the viewer's own PR, or a merge of a bot's: merge, mark ready, convert to draft, request a review, close, or an Update session that pushes.", ...githubWrite, page: 'token+origin' },
  { id: 'runStart', method: 'POST', path: '/api/prs/{number}/runs', match: 'parameters', description: "Start a review, a re-review, a self-review, a tandem or stack review, a degraded review in tandem's Retry, a relevancy check, or a Fix session; a review may post and a Fix session pushes.", ...githubWrite, page: 'token' },
  { id: 'runList', method: 'GET', path: '/api/prs/{number}/runs', match: 'parameters', description: "A PR's runs, newest first, a review in tandem's with its consolidation record.", ...read },
  { id: 'reportList', method: 'GET', path: '/api/prs/{number}/reports', match: 'parameters', description: "A PR's reports, newest first, each with its source: database (a stored report, a review in tandem's with its reviewers under it), disk (a file in the reports folder that is not stored yet, with the stack's report on every layer of a marked stack), or github (one of the viewer's own posts, as the cache has it). It imports nothing and never asks GitHub.", ...read },
  { id: 'handoffList', method: 'GET', path: '/api/prs/{number}/handoffs', match: 'parameters', description: "A PR's stored handoffs, newest first, each with the head it was written at and whether that is still the PR's head, the Write handoff in flight or the last one that failed, and what Write handoff would do now; it scans the sessions first when the last scan is more than 15 seconds old.", ...read },
  { id: 'handoffWrite', method: 'POST', path: '/api/prs/{number}/handoffs', match: 'parameters', description: 'Write handoff: fork the PR\'s newest linked Claude or Codex session once and ask it only for the handoff document, stored when the fork ends; with no session that can be asked, or with { "generated": true }, assemble a generated pack from the Dispatch task, its register lines, the PR\'s description and commits, and the latest stored reports. It reads GitHub and writes nothing there.', ...localWrite, page: 'token+origin' },
  { id: 'prContext', method: 'GET', path: '/api/prs/{number}/context', match: 'parameters', description: 'What a Fix session, Update branch, or Resolve conflicts on the PR would start in now (a session resumed or forked, the handoff, or a generated pack), and in a fresh session, with why each better one is passed over; the delivery waiting for a busy session; and what each earlier start ran in. It makes no worktree and no pack, and it scans the sessions first when the last scan is more than 15 seconds old.', ...read },
  { id: 'deliver', method: 'POST', path: '/api/deliver', match: 'exact', description: 'Deliver a fix-pr or update-pr instruction to the session that knows the PR, behind the same checks as the Fix session and Update branch it stands for; it answers 202 when that session is busy, and the delivery then waits. The run it starts pushes.', ...githubWrite, page: 'token+origin' },
  { id: 'deliverStop', method: 'DELETE', path: '/api/deliver/{number}', match: 'parameters', description: 'End the wait of a delivery to a PR, starting nothing.', ...localWrite, page: 'token+origin' },
  { id: 'router', method: 'GET', path: '/api/router', match: 'exact', description: 'The fix router: its switch and settings, how many fixes it has going, and each thing it sees that needs work on your own open PRs, with where it stands, why, and the question a session asked.', ...read },
  { id: 'routerLog', method: 'GET', path: '/api/router/log', match: 'exact', description: 'The router log, newest first: what the fix router saw, what it chose, which context mode a fix started in, and which run.', ...read },
  { id: 'routerSwitch', method: 'POST', path: '/api/router/switch', match: 'exact', description: 'Turn the fix router on or off ({ enabled }), as saving Settings does. While it is on, the fixes it starts push.', ...githubWrite, page: 'token+origin' },
  { id: 'routerStart', method: 'POST', path: '/api/router/attention/{id}/start', match: 'parameters', description: "Start a record's fix now, whatever the switch, its policy, and the cap say; on an approved PR whose self-review has only P3 findings, the session that resolves them in a new PR. The run it starts pushes.", ...githubWrite, page: 'token+origin' },
  { id: 'routerReply', method: 'POST', path: '/api/router/attention/{id}/reply', match: 'parameters', description: 'Deliver your answer ({ text }) to the session that stopped to ask, which runs its command again with it. The run it starts pushes when it is a fix, and may post when it is a review.', ...githubWrite, page: 'token+origin' },
  { id: 'routerDismiss', method: 'POST', path: '/api/router/attention/{id}/dismiss', match: 'parameters', description: 'Set a record aside; it comes back only when what it is about is seen anew.', ...localWrite, page: 'token+origin' },
  { id: 'reportLatest', method: 'GET', path: '/api/prs/{number}/reports/latest', match: 'parameters', description: "A PR's newest stored review or self-review report that nothing superseded, with its verdict, commit, post, findings, and Markdown (query kind: review, self, or fix); the reports folder is imported first, and nothing else is written.", ...read },
  { id: 'reportLatestAlias', method: 'GET', path: '/api/pr/{number}', match: 'parameters', description: 'Short for GET /api/prs/{number}/reports/latest, answered by the same handler with the same query, body, and 404.', ...read },
  { id: 'reportLatestShort', method: 'GET', path: '/pr/{number}', match: 'parameters', description: 'Shortest for GET /api/prs/{number}/reports/latest, to type by hand: the same handler with the same query, body, and 404; taken before the static fallback, which no page is served from at this path.', ...read },
  { id: 'prLast', method: 'GET', path: '/api/prs/{number}/last', match: 'parameters', description: 'What the cache last held of a PR, for the read-only drawer of a closed PR.', ...read },
  { id: 'closed', method: 'GET', path: '/api/closed', match: 'exact', description: "The Closed section's own dates (query from and to); it may search GitHub, and stores nothing.", ...read },
  { id: 'reports', method: 'GET', path: '/api/reports', match: 'exact', description: "Every PR's stored reports and the files not stored yet, newest first, one page at a time (query pr, kind, verdict, tandem, posted, source, q for words in the PR's number or title, page, and size, 50 unless given); it imports nothing and never asks GitHub.", ...read },
  { id: 'report', method: 'GET', path: '/api/reports/{name}', match: 'parameters', description: 'One report, as rendered HTML and as Markdown.', ...read },
  { id: 'storedReport', method: 'GET', path: '/api/stored-reports/{id}', match: 'parameters', description: "One stored report by its id (a row's selfReview.id), as rendered HTML and as Markdown like a report's file, whatever became of the file.", ...read },
  { id: 'handoff', method: 'GET', path: '/api/handoffs/{id}', match: 'parameters', description: 'One handoff, as rendered HTML and as Markdown like a report, with the head it was written at and, when that is older than the PR\'s head now, a note that says so.', ...read },
  { id: 'runStop', method: 'POST', path: '/api/runs/{id}/stop', match: 'parameters', description: 'Stop a running run, or take a queued one out of the queue.', ...localWrite, page: 'token' },
  { id: 'runReread', method: 'POST', path: '/api/runs/{id}/reread', match: 'parameters', description: "Read a failed or waiting run's result again.", ...localWrite, page: 'token' },
  { id: 'runPost', method: 'POST', path: '/api/runs/{id}/post', match: 'parameters', description: "Post it, and the post button: post a run's saved report on GitHub, unless the check before any post refuses it.", ...githubWrite, page: 'token+origin' },
  { id: 'sweepStart', method: 'POST', path: '/api/sweeps', match: 'exact', description: 'Start the Dependabot sweep, which may post reviews.', ...githubWrite, page: 'token' },
  { id: 'sweepList', method: 'GET', path: '/api/sweeps', match: 'exact', description: "The repository's recent sweeps, newest first.", ...read },
  { id: 'sweepStop', method: 'POST', path: '/api/sweeps/{id}/stop', match: 'parameters', description: 'Stop a running sweep, or take a queued one out of the queue.', ...localWrite, page: 'token' },
  { id: 'runClearMark', method: 'POST', path: '/api/runs/{id}/clear-mark', match: 'parameters', description: "Clear mark: take the mark of a post of unknown outcome off a run the owner has checked on GitHub, so its report is offered again; nothing is posted.", ...localWrite, page: 'token+origin' },
  { id: 'sweepPost', method: 'POST', path: '/api/sweeps/{id}/post', match: 'parameters', description: "The post button on a sweep's PR card: post its stored report on GitHub.", ...githubWrite, page: 'token+origin' },
  { id: 'ticks', method: 'GET', path: '/api/auto-review/ticks', match: 'exact', description: "The auto-review scheduler's recent ticks.", ...read },
  { id: 'autoReviewLog', method: 'GET', path: '/api/auto-review/log', match: 'exact', description: 'The auto-review log, newest first.', ...read },
  { id: 'notifications', method: 'GET', path: '/api/notifications', match: 'exact', description: 'The stored notifications, newest first.', ...read },
  { id: 'runNow', method: 'POST', path: '/api/auto-review/run', match: 'exact', description: "Run now: one auto-review tick at once, whose runs post when auto-review's posting is on.", ...githubWrite, page: 'token+origin' },
  { id: 'sessions', method: 'GET', path: '/api/sessions', match: 'exact', description: "The agent sessions of the repository in effect, Pit View's own and those found in Claude's, Codex's, and Hermes's files, most recently active first, each with its PRs, those of them the cache holds with their titles, work item, where it started, its last line, and the command that resumes it; filters days, pr, work, unlinked, provider, origin, and q (words in the title, the last line, or the branch), and with page, and size when wanted, one page of the matches with their total and a list, which given back with another page keeps the pages still while sessions become active. It scans first when the last scan is more than 15 seconds old.", ...read },
  { id: 'session', method: 'GET', path: '/api/sessions/{key}', match: 'parameters', description: 'One session by its key, such as claude:<id>, as the list answers it.', ...read },
  { id: 'models', method: 'GET', path: '/api/models', match: 'exact', description: 'The model registry and slots in effect, and what each start would run on.', ...read },
  { id: 'instance', method: 'GET', path: '/api/instance', match: 'exact', description: "The instance's name, config path, process id, and login agent.", ...read },
  { id: 'queue', method: 'GET', path: '/api/queue', match: 'exact', description: 'The work queue: its switch and when that ends, its hours and limits, how many builds run and how many it started today, the items it would start next, in order, and those it leaves to you, with why. null while work items are off.', ...read },
  { id: 'queueLog', method: 'GET', path: '/api/queue/log', match: 'exact', description: 'The queue log, newest first: each build the work queue started, each item, provider, or pass it skipped and why, and each change of its switch.', ...read },
  { id: 'queueSwitch', method: 'POST', path: '/api/queue/switch', match: 'exact', description: 'Turn the work queue off ({ enabled: false }) or on ({ enabled: true, span? }), as saving Settings does: until its active hours close (window), for two hours (twoHours), or until it is turned off (off, the default). While it is on, the builds it starts push.', ...githubWrite, page: 'token+origin' },
  { id: 'queueRun', method: 'POST', path: '/api/queue/run', match: 'exact', description: 'Run queue: go through the list once now, whatever the switch and the active hours say, and start what the limits and the usage guard allow. Answers each build started and each skip with its reason. The builds it starts push.', ...githubWrite, page: 'token+origin' },
  { id: 'openRouterKey', method: 'GET', path: '/api/openrouter-key', match: 'exact', description: "Whether Pit View's OpenRouter key and the Hermes profile's are set and agree; never a key.", ...read },
  { id: 'usage', method: 'GET', path: '/api/usage', match: 'exact', description: 'The usage meters: for Claude, Codex, Gemini, and OpenRouter, each window the source reports, with its percent used, pace, projection, tone, reset, and age.', ...read },
  { id: 'releaseNotes', method: 'GET', path: '/api/release-notes', match: 'exact', description: "The release notes: the committed release log's entries, newest first, the release this start is running, and the Dispatch board's address the task links use.", ...read },
  { id: 'configRead', method: 'GET', path: '/api/config', match: 'exact', description: 'The config as stored.', ...read },
  { id: 'configSave', method: 'PUT', path: '/api/config', match: 'exact', description: 'Replace the config; a save can turn on auto-review and its posting, so it counts as a GitHub write.', ...githubWrite, page: 'token+origin' },
  { id: 'people', method: 'GET', path: '/api/people/suggestions', match: 'exact', description: 'Logins seen in cached PRs that the people list lacks.', ...read },
  { id: 'avatar', method: 'GET', path: '/api/avatar/{login}', match: 'parameters', description: "A person's local avatar image.", ...read },
  { id: 'workList', method: 'GET', path: '/api/work', match: 'exact', description: 'Work items with their stage, links, and linked PRs, the open PRs no work item has with the reason, and whether Dispatch could be read; filters stage, ticket, and q.', ...read },
  { id: 'workCreate', method: 'POST', path: '/api/work', match: 'exact', description: 'Create a work item: makes the Dispatch task in the configured project, with its ticket key, and answers the item.', ...tokenWrite },
  { id: 'workItem', method: 'GET', path: '/api/work/{id}', match: 'parameters', description: 'One work item, with its links, the links removed by hand, and its linked PRs.', ...read },
  { id: 'workLinkAdd', method: 'POST', path: '/api/work/{id}/links', match: 'parameters', description: 'Attach a PR, session, branch, handoff, register line, or ticket to a work item by hand.', ...tokenWrite },
  { id: 'workPlan', method: 'GET', path: '/api/work/{id}/plan', match: 'parameters', description: "One work item as it relates to the plans: its stage, the milestone or program it sits under, and each register line it carries with its source document.", ...read },
  { id: 'workTask', method: 'GET', path: '/api/work/{id}/task', match: 'parameters', description: "A work item's Dispatch task as Dispatch has it now: its address on the board, body, checklist, and notes, newest first; read from Dispatch at each request.", ...read },
  { id: 'workChecklist', method: 'PATCH', path: '/api/work/{id}/checklist/{item}', match: 'parameters', description: "Check or uncheck one item of a work item's checklist in Dispatch ({ checked }), and answer the task as it then is.", ...tokenWrite },
  { id: 'workVerify', method: 'POST', path: '/api/work/{id}/verify', match: 'parameters', description: "Verify: close the Dispatch task of a work item in Verify, every linked PR merged, with a note saying so and the caller's own words ({ note? }), and answer the item as it then is.", ...tokenWrite },
  { id: 'workStartView', method: 'GET', path: '/api/work/{id}/start', match: 'parameters', description: "What the Start panel of a work item shows: each provider's models from the registry, those of Gemini and OpenRouter only once a build on them has finished (the rest are listed as trials), with the one a start would choose or the item's estimate picked, why a provider cannot run now, the item's newest model size estimate and whether the task has changed since, and the prompt to paste into another tool; the task is read from Dispatch at each request, and nothing is claimed or recorded.", ...read },
  { id: 'workEstimate', method: 'POST', path: '/api/work/{id}/estimate', match: 'parameters', description: "Estimate how large a model a work item needs: one read-only run of a low-cost model (Haiku, or Luna while Claude cannot run) reads the task, and its size and reason are kept as the item's newest estimate. Answers what GET /api/work/{id}/start answers, as it then is.", ...tokenWrite },
  { id: 'workStart', method: 'POST', path: '/api/work/{id}/start', match: 'parameters', description: "Start a build of a work item nothing has started on, in Claude, Codex, Gemini (agy), or an OpenRouter model (hermes) ({ runner, model?, trial? }, where model is a registry id of that runner, or for Claude the name of a model family, and trial: true starts a Gemini or OpenRouter model no build has finished on yet): claims its Dispatch task, makes a worktree and a branch off the primary branch, and starts pit-crew's build-item there, which pushes the branch and opens a draft PR.", ...githubWrite, page: 'token+origin' },
  { id: 'workBuilds', method: 'GET', path: '/api/work/{id}/builds', match: 'parameters', description: "A work item's builds, newest first, one for each session: its provider, model, status, branch, PR, question, and the review that followed.", ...read },
  { id: 'buildAnswer', method: 'POST', path: '/api/builds/{id}/answer', match: 'parameters', description: "Answer the question a build stopped with ({ answer }): the session that asked goes on with it, and pushes when it is done.", ...githubWrite, page: 'token+origin' },
  { id: 'buildStop', method: 'POST', path: '/api/builds/{id}/stop', match: 'parameters', description: 'Stop a running build, or set the question of one that waits aside. With no PR open its Dispatch task is released; its branch and worktree are kept.', ...localWrite, page: 'token+origin' },
  { id: 'workLinkRemove', method: 'DELETE', path: '/api/work/{id}/links/{linkId}', match: 'parameters', description: 'Detach a link from a work item; it is kept as removed, so auto-linking never makes it again.', ...tokenWrite },
  { id: 'intakePost', method: 'POST', path: '/api/intake/batches', match: 'exact', description: 'Store a pit-view/intake@1 batch: its lines numbered in the register, its ranking, and its ticket snapshot; the same batch again changes nothing and answers the same numbers.', ...localWrite, bearer: 'write', page: 'token+origin' },
  { id: 'intakeList', method: 'GET', path: '/api/intake/batches', match: 'exact', description: 'The intake batches received, newest first (query limit), each with its key-to-number map.', ...read },
  { id: 'register', method: 'GET', path: '/api/register', match: 'exact', description: "The register's lines by number (query source, status, and dismissed) and the newest ranking.", ...read },
  { id: 'registerPatch', method: 'PATCH', path: '/api/register/{number}', match: 'parameters', description: 'Dismiss a register line with why, take the dismissal back, or set its status.', ...localWrite, bearer: 'write', page: 'token+origin' },
  { id: 'researchLines', method: 'GET', path: '/api/research/lines', match: 'exact', description: 'The open register lines a research run researches now, at most 40, in the order it takes them: lines no research has named yet first, today\'s ranked ones leading, then the ones researched longest ago; and how many are left past them.', ...read },
  { id: 'research', method: 'GET', path: '/api/research', match: 'exact', description: 'The research run on register lines: its schedule, when it next starts, why a start would be refused now, and its latest runs, newest first.', ...read },
  { id: 'researchStart', method: 'POST', path: '/api/research/runs', match: 'exact', description: 'Start the research run now: pit-crew\'s research-items looks into each open register line read-only in the clone, and its verdicts and evidence are posted into the register as a research batch when it ends.', ...localWrite, page: 'token+origin' },
  { id: 'inbox', method: 'GET', path: '/api/inbox', match: 'exact', description: "The Inbox: the register lines no work item has and that are not dismissed, today's ranked ones first in rank order, then the rest by the batch that brought them, newest first; each with the task Promote would make and the older line it may be a renamed copy of.", ...read },
  { id: 'registerPromote', method: 'POST', path: '/api/register/{number}/promote', match: 'parameters', description: "Promote a register line: make the Dispatch task (the project, its client code, the ticket key, and the line's text and source link in the body) and link the line to it ({ title?, ticketKey? }); a line already on a work item answers that item and makes nothing.", ...tokenWrite },
  { id: 'registerMerge', method: 'POST', path: '/api/register/{number}/merge', match: 'parameters', description: 'Merge a register line, a renamed copy, into the older line ({ into }): the older line takes its key and its fields, and the copy is dismissed as merged.', ...tokenWrite },
  { id: 'tickets', method: 'GET', path: '/api/tickets', match: 'exact', description: "The stored tickets by key, from the intake's snapshot, the CSV imports, and the direct Jira reader, each with whether it is the viewer's, the person in Settings its assignee is, whether the latest CSV import lacks it, its PRs and work items, and its mismatch flags (every PR merged but the ticket not done, the ticket done but a PR open, the viewer's ticket with no work item), beside the Jira reader's state and how old the tickets are.", ...read },
  { id: 'ticketsImport', method: 'POST', path: '/api/tickets/import', match: 'exact', description: "Import a CSV exported from Jira (the file as the body, text/csv, at most 16 MB): its tickets are stored by key, the newer of two readings of a ticket standing, and a ticket of an earlier import that this one lacks is kept and marked. A file with no Issue key, Summary, or Status column is refused and changes nothing.", ...tokenWrite },
  { id: 'ticketsViewer', method: 'POST', path: '/api/tickets/viewer', match: 'exact', description: "Say which assignee's name in a CSV export is the viewer's ({ name }, or null to forget it), so their tickets are known without the Jira reader.", ...tokenWrite },
  { id: 'plans', method: 'GET', path: '/api/plans', match: 'exact', description: "The Plans tab: the register's lines by source document, the statement of work first, each with the work items behind it and their stages, what the source itself states, the addresses in Jira of its ticket keys and of the keys in what it states, and whether it has nothing behind it; and the work items by the Dispatch milestone or program they sit under.", ...read },
  { id: 'decisionAsk', method: 'POST', path: '/api/decisions/{point}', match: 'parameters', description: "Ask one build sizing (buildSize) or PR link (prLink) question, model first: the decision model is asked through its gate, and the Haiku check (a read-only Claude run) is the existing check, run only when the gate needs it. Answers the answer to act on, whose it is, and the model's confidence. With no decision model set it is the Haiku check alone and nothing is recorded; otherwise the question and both answers are recorded in the decision log, and the state goes to OpenRouter.", ...localWrite, bearer: 'write', page: 'token+origin' },
  { id: 'decisions', method: 'GET', path: '/api/decisions', match: 'exact', description: "The decision model's settings in effect and its log, newest first (query limit, point, and disagreed): each question a decision point asked it, its answer, and the existing check's beside it.", ...read },
  { id: 'workPage', method: 'GET', path: '/work', match: 'exact', description: 'The Work tab: the work items and the open PRs no work item has (the page, public/work.html).', ...read, bearer: 'none' },
  { id: 'boardPage', method: 'GET', path: '/board', match: 'exact', description: 'The Board: the work items in lanes by stage, and the open PRs no work item has (the page, public/board.html).', ...read, bearer: 'none' },
  { id: 'sessionsPage', method: 'GET', path: '/sessions', match: 'exact', description: 'The Sessions tab: the sessions of the last 14 days, 25 to a page unless another size is picked, with filters and a search, each with its PR, work item, last line, and resume command, and the PR drawer for a row (the page, public/sessions.html).', ...read, bearer: 'none' },
  { id: 'inboxPage', method: 'GET', path: '/inbox', match: 'exact', description: 'The Inbox tab: the register lines awaiting triage, with Promote, Attach, Dismiss, and Merge (the page, public/inbox.html).', ...read, bearer: 'none' },
  { id: 'plansPage', method: 'GET', path: '/plans', match: 'exact', description: 'The Plans tab: the statement of work and every other source document with the work items behind each line, and the work items by milestone (the page, public/plans.html).', ...read, bearer: 'none' },
  { id: 'ticketsPage', method: 'GET', path: '/tickets', match: 'exact', description: "The Tickets tab: the viewer's tickets with a Needs attention group of mismatches on top, each linking out to Jira (the page, public/tickets.html).", ...read, bearer: 'none' },
  { id: 'reportsPage', method: 'GET', path: '/reports', match: 'exact', description: 'The Reports page: every stored report and the files not stored yet, with filters, a search, and pages (the page, public/reports.html).', ...read, bearer: 'none' },
  { id: 'prsPage', method: 'GET', path: '/prs', match: 'exact', description: 'The PR page (public/index.html) at an address of its own, whatever the home page is.', ...read, bearer: 'none' },
  { id: 'home', method: 'GET', path: '/', match: 'exact', description: 'The home page: the PR page, or the Board when the homePage setting is board.', ...read, bearer: 'none' },
  { id: 'workItemPage', method: 'GET', path: '/work/{id}', match: 'parameters', description: 'One work item\'s page (public/work.html, which reads the id from its address).', ...read, bearer: 'none' },
  { id: 'static', method: 'GET', path: '/*', match: 'fallback', description: "The pages and their assets, from public/; every page carries this start's page token, so no bearer token is served one.", ...read, bearer: 'none' },
  { id: 'signIn', method: 'GET', path: '/auth/sign-in', match: 'exact', description: "Through the proxy: start a sign-in at GitHub.", scope: 'read', writesGithub: false, bearer: 'none', page: 'none', proxyOnly: true },
  { id: 'signInCallback', method: 'GET', path: '/auth/callback', match: 'exact', description: "Through the proxy: GitHub's return from a sign-in, which makes the session.", scope: 'write', writesGithub: false, bearer: 'none', page: 'none', proxyOnly: true },
  { id: 'signOut', method: 'POST', path: '/auth/sign-out', match: 'exact', description: 'Through the proxy: sign out, ending every session.', scope: 'write', writesGithub: false, bearer: 'none', page: 'origin', proxyOnly: true },
] as const satisfies readonly RouteEntry[]

export type RouteId = typeof routeTable[number]['id']

export type CompiledRoute = RouteEntry & { pattern: RegExp }

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

// the dispatcher's pattern, made from the catalog's path: each {name} matches one path segment and every other character is literal, so what the catalog prints is what the server matches
export const patternOf = (entry: RouteEntry): RegExp => {
  if (entry.match === 'fallback') return fallbackPattern
  const source = entry.path.split(/(\{[a-z]+\})/i).map((part) => /^\{[a-z]+\}$/i.test(part) ? '([^/]+)' : escapeRegExp(part)).join('')
  return new RegExp(`^${source}$`)
}

// what is wrong with a table, one line each; the server refuses to start with any
export const tableProblems = (table: readonly RouteEntry[]): string[] => {
  const problems: string[] = []
  const ids = new Set<string>()
  const pairs = new Set<string>()
  for (const entry of table) {
    const name = `${entry.method} ${entry.path}`
    if (ids.has(entry.id)) problems.push(`${name}: the id ${entry.id} is used twice`)
    ids.add(entry.id)
    if (pairs.has(name)) problems.push(`${name}: listed twice`)
    pairs.add(name)
    if (entry.writesGithub && entry.bearer !== 'none') problems.push(`${name}: writes to GitHub, so it must not accept a bearer token`)
    if (entry.scope === 'write' && entry.bearer === 'read') problems.push(`${name}: a write that a read token may call`)
    if (entry.scope === 'read' && entry.method !== 'GET') problems.push(`${name}: a read that is not a GET`)
    if (entry.writesGithub && entry.scope !== 'write') problems.push(`${name}: writes to GitHub but is not a write`)
    if ((entry.match === 'parameters') !== /\{[a-z]+\}/i.test(entry.path)) problems.push(`${name}: match ${entry.match} does not fit its path`)
    if (entry.match === 'fallback' && entry.path !== '/*') problems.push(`${name}: the fallback's path is /*`)
    if (entry.match !== 'fallback' && !entry.path.startsWith('/')) problems.push(`${name}: a path starts with /`)
  }
  return problems
}

// the table the server dispatches from: the real routes, and a test server's extra ones after them
export const compileRoutes = (table: readonly RouteEntry[]): CompiledRoute[] => {
  const problems = tableProblems(table)
  if (problems.length > 0) throw new Error(`the route table is unsound: ${problems.join('; ')}`)
  return table.map((entry) => ({ ...entry, pattern: patternOf(entry) }))
}

// GET /api/routes, generated from the table the server dispatches from
export const catalogOf = (table: readonly RouteEntry[]): { routes: Omit<RouteEntry, 'id'>[] } => ({
  routes: table.map(({ method, path, match, description, scope, writesGithub, bearer, page, proxyOnly }) => ({ method, path, match, description, scope, writesGithub, bearer, page, ...(proxyOnly === true ? { proxyOnly } : {}) })),
})

export const catalogPath = '/api/routes'

// GET /api: what Pit View is, where the catalog is, and how to authenticate
export const frontDoor = (version: string): Record<string, unknown> => ({
  name: 'Pit View',
  description: 'A local dashboard for the pull requests in one GitHub repository, and the review runs it starts and watches.',
  version,
  catalog: catalogPath,
  authentication: {
    page: "A Pit View page sends its own Origin, and the per-start token it was served in the X-Pit-View-Token header, on the routes whose page rule asks for them.",
    bearer: 'Any other caller sends Authorization: Bearer <token>, a token the owner made with pnpm token:new <name> <scope>. A read token may call the routes whose bearer rule is read; a write token may call those and the routes whose bearer rule is write. A route whose bearer rule is none refuses every token.',
    github: 'No token of any scope is accepted on a route that writes to GitHub; those stay the confirmed clicks of a page.',
    proxy: "Through the reverse proxy every request also needs the viewer's signed-in session, bearer or not.",
  },
})

export type Refusal = { status: number, error: string }

// a bearer token on a route that takes none: refused before its handler runs, whatever else the request carries
export const bearerNotTaken = (entry: RouteEntry): Refusal => ({
  status: 403,
  error: entry.writesGithub
    ? `${entry.method} ${entry.path} writes to GitHub, and no bearer token is accepted there; it is the Pit View page's confirmed click`
    : `${entry.method} ${entry.path} takes no bearer token; it is the Pit View page's alone`,
})

// a bearer token on a route that takes one: who it is, or why it is refused
export const admitBearer = (entry: RouteEntry, check: TokenCheck): { actor: Actor } | Refusal => {
  if (entry.bearer === 'none') return bearerNotTaken(entry)
  if (!check.ok) {
    return { status: 401, error: check.reason === 'unavailable' ? "bearer token refused: tokens.json cannot be used now; the server's log says why" : 'bearer token refused: Pit View does not know it' }
  }
  if (entry.bearer === 'write' && check.scope !== 'write') return { status: 403, error: `token ${check.name} has scope ${check.scope}; ${entry.method} ${entry.path} needs a write token` }
  return { actor: { kind: 'token', name: check.name, scope: check.scope } }
}

// the token an Authorization header carries under the Bearer scheme, '' for the scheme with nothing after it, and null for no header or another scheme, which is ignored as it always was
export const bearerOf = (header: string | undefined): string | null => {
  if (header === undefined) return null
  const match = /^bearer(?:[ \t]+(.*))?$/is.exec(header.trim())
  if (match === null) return null
  return (match[1] ?? '').trim()
}
