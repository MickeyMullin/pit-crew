// src/server.ts
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { statSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ActionError, createActions, createUpdateWatch } from './actions.ts'
import type { ActionErrorCode, PostDeadlines, PostFiles } from './actions.ts'
import { admitBearer, bearerNotTaken, bearerOf, catalogOf, compileRoutes, frontDoor, pageActor, routeTable } from './api.ts'
import type { Actor, CompiledRoute, ExtraRoute, Handler, RouteEntry, RouteId } from './api.ts'
import { createScheduler } from './autoreview.ts'
import type { Scheduler, StoredReviews } from './autoreview.ts'
import { logDaysOf, openAutoReviewLog } from './autoreviewlog.ts'
import type { AutoReviewLog } from './autoreviewlog.ts'
import { openCache } from './cache.ts'
import type { Cache } from './cache.ts'
import { createClients, keepsSchedule } from './clients.ts'
import type { ClientState, Clients } from './clients.ts'
import { noneMissing, readMissingCommands } from './commands.ts'
import { readRunnerAvailability, runnersUnread, systemRunnerProbe } from './runners.ts'
import type { RunnerAvailability } from './runners.ts'
import { sessionFiles } from './sessionfiles.ts'
import { startSessions } from './sessions.ts'
import type { SessionView } from './sessions.ts'
import { createSessionLines, createSessionLists, filterSessions, heldQueryOf, listingOf, owningSessionOf, pageOfSessions, searchSessions, sessionFiltersOf, sessionPageSize, workItemOf } from './sessionlines.ts'
import type { ItemLinks } from './sessionlines.ts'
import type { MissingCommands } from './commands.ts'
import { autoConcurrencyProblem, cacheFile, ConfigError, configFile, defaultHermesProfile, expandHome, extraInstructionsProblem, isRegistryRunner, normalizeExtraInstructions, readConfig, registryRunners, runnerNames, saveConfig, stateDir, tildePath, validateConfig } from './config.ts'
import type { Clock, Config, QueueSettings, RunnerName, RunRunner } from './config.ts'
import { closedSearchLimited, commandRunner, createGh, fetchClosedRange, fetchViewerLogin, GhError, viewerPosts } from './github.ts'
import type { RawClosedPr, RawOpenPr, Runner } from './github.ts'
import { deriveClosedRow, deriveLastReadings, isMine, latestReviewsOf, markedStack, stackReportTop, viewerView } from './derive.ts'
import { createDispatchClient, fileDispatchToken, followDispatch } from './dispatch.ts'
import type { DispatchClient, Fetch, SocketFactory } from './dispatch.ts'
import type { ClosedAnswer } from './derive.ts'
import { closedSearchWindow, dayRange, iso, parseDayKey } from './time.ts'
import { awaitsCheckedPost, childEnv, chooseStartModel, chooseTandemSecondary, createLauncher, createPostGuard, createReviewLine, createSweepLauncher, fixNeedsPrompt, isTandemRun, LaunchError, notOffered, procsFrom, pushRunnerText, relevancyPromptOf, resolveP3Request, reviewInstructions, runView, slotOfStart, slotStartsView, startKinds, startOptions, systemFs, systemSpawn, tandemSecondaryOf, updateRequest, withExtraInstructions } from './launcher.ts'
import type { Kill, Launcher, LaunchErrorCode, LauncherFs, PostGuard, Procs, Queueing, SessionFile, Spawn, SecondaryChoice, StartChoice, StartKind, StartRequest } from './launcher.ts'
import { modelsSaveProblem, modelsView, resolveModels } from './models.ts'
import { createBuildKeys } from './keyfiles.ts'
import { createKeyHolder } from './keyholder.ts'
import type { KeyHolder } from './keyholder.ts'
import { hermesUnread, keyStatus, openRouterFileName, profileEnvPath, readHermesState, readOpenRouterKey, readProfileEnvKey } from './openrouter.ts'
import type { HermesState } from './openrouter.ts'
import type { OpenRouterStatus } from './openrouter.ts'
import { renderMarkdown } from './markdown.ts'
import { notificationDays, openNotifications } from './notifications.ts'
import { createNotifier, noDeliver, systemDeliver, systemExec, toasts } from './notify.ts'
import type { Deliver } from './notify.ts'
import { createPoller, systemTimers } from './poller.ts'
import type { Patch, Poller, Timers } from './poller.ts'
import { openReportFolder, readReport, ReportReadError } from './reports.ts'
import { githubEntries, newestFirst, reportEntries, reportFiltersOf, reportPage } from './reportlist.ts'
import type { EntryPr } from './reportlist.ts'
import { createReportSweeper, openReportStore } from './reportstore.ts'
import { readReleaseLog, readRunningRelease, releaseLogName } from './releaselog.ts'
import type { IngestContext, ReportKind, ReportStore } from './reportstore.ts'
import type { ReportReadErrorCode } from './reports.ts'
import { clearCookie, createSignIn, githubEndpoints, loopbackNames, openLoopback, sessionCookieName, stateCookieName } from './signin.ts'
import type { OAuthEndpoints } from './signin.ts'
import { createSweepMemory, sweepRequest, sweepView } from './sweeps.ts'
import type { SweepMemory } from './sweeps.ts'
import { readCheckedCopy, systemTandemFs } from './tandem.ts'
import { createTokenStore, tokensFileName } from './tokens.ts'
import { createUsageMonitor, createUsageStore, systemUsageReaders, unavailableUsageView } from './usage.ts'
import type { Provider, Reader, UsageMonitor } from './usage.ts'
import { importInbox, inboxDir } from './inbox.ts'
import { openIntake } from './intake.ts'
import type { Intake } from './intake.ts'
import { intakeHandlers } from './intakeroutes.ts'
import { createResearch } from './research.ts'
import type { Research } from './research.ts'
import { researchHandlers } from './researchroutes.ts'
import { createBuilds } from './builds.ts'
import type { Builds } from './builds.ts'
import { owedReview, startBuildReview } from './buildreview.ts'
import { buildHandlers } from './buildroutes.ts'
import { buildCommand } from './build.ts'
import { createStartPanel } from './startpanel.ts'
import type { StartPanel } from './startpanel.ts'
import { createTriage } from './triage.ts'
import type { Triage } from './triage.ts'
import { triageHandlers } from './triageroutes.ts'
import { createJiraReader, jiraFilePath, readJiraFile } from './jira.ts'
import type { JiraFetch, JiraReader } from './jira.ts'
import { maxImportBytes } from './ticketimport.ts'
import { ticketHandlers } from './ticketroutes.ts'
import { planHandlers } from './planroutes.ts'
import { assemblePack, openHandoffStore, readPlainFile } from './handoffs.ts'
import type { HandoffStore } from './handoffs.ts'
import { handoffHandlers } from './handoffroutes.ts'
import { createDeliverer, noStoreWords, startWithoutStore } from './context.ts'
import { createProviderRetry } from './providerretry.ts'
import { providerForNew, providerProblems, providers, sessionKeyOf } from './providers.ts'
import type { BuildProblems, ProviderProblems } from './providers.ts'
import type { Delivered, Deliverer, DeliverRequest } from './context.ts'
import { contextHandlers } from './contextroutes.ts'
import type { DeliverBody } from './contextroutes.ts'
import { openDeliveryStore } from './deliverystore.ts'
import type { Delivery, DeliveryStore } from './deliverystore.ts'
import { createWriter, sessionPresent } from './handoffwrite.ts'
import { answerRequest } from './answers.ts'
import { groupCpuTime } from './conductmain.ts'
import { createRouter } from './router.ts'
import type { Router } from './router.ts'
import { runCpuTime, watchFix } from './routerjob.ts'
import { routerHandlers } from './routerroutes.ts'
import { openRouterStore } from './routerstore.ts'
import type { RouterStore } from './routerstore.ts'
import { createQueue, queueFreshMs, QueueRefused, queueSettingsOf, settledQueue, untilOf } from './queue.ts'
import type { Queue, QueueSpan, QueueView } from './queue.ts'
import { queueHandlers } from './queueroutes.ts'
import { openQueueStore, queueActor } from './queuestore.ts'
import type { QueueStore } from './queuestore.ts'
import { decisionHandlers, decisionSettingsOf, openRouterKeyReader, storeDecider } from './decisionlog.ts'
import { haikuCheck } from './decisioncheck.ts'
import { openWorkStore } from './workstore.ts'
import type { WorkStore } from './workstore.ts'
import type { Run, Session, Sweep } from './cache.ts'
import { ticketLinkOf } from './tickets.ts'
import { createWork, isStage, prFactOfClosed, prFactOfOpen, WorkError } from './work.ts'
import type { Work, WorkFilters, WorkItemView } from './work.ts'

export const defaultPort = 4791
// a named instance's port when PIT_VIEW_PORT is unset; any other name must set it
export const instancePorts: ReadonlyMap<string, number> = new Map([['', defaultPort], ['dev', 4792]])
export const instancePattern = /^[a-z][a-z0-9-]{0,31}$/
// loopback only, in every hosting mode
export const host = '127.0.0.1'

// what starting review runs needs from the outside world; main passes the real ones, and tests
// pass fakes, so no test ever starts a real runner
export type LaunchDeps = {
  spawn: Spawn
  fs: LauncherFs
  kill: Kill
  procs: Procs
  // git, for the clone check
  git: Runner
  // the environment the child's few variables are picked from
  env: Readonly<Record<string, string | undefined>>
  newSessionId: () => string
  // the Claude commands not installed now (src/commands.ts), read at every call; none missing when left out. The real read checks ~/.claude/commands
  missingCommands?: () => MissingCommands
  // which of Claude Code, Codex, and agy cannot run now and why: not installed, or not signed in (src/runners.ts). Every runner can run when left out, as in the tests' servers. The real read looks on the runs' PATH and asks claude auth status and codex login status
  runners?: () => Promise<RunnerAvailability>
  // the lookup of an earlier run's session file, given the Hermes profile in effect (src/sessionfiles.ts); none is ever found when left out. The real one reads only names and sizes under ~/.claude, ~/.codex, and the profile's state.db
  sessionFiles?: (hermesProfile: () => string) => (runner: RunRunner, run: Pick<Run, 'id' | 'sessionId' | 'cwd'>) => Promise<SessionFile | null>
  // where a hermes run's launch keys are held across a restart (src/keyholder.ts); none outlives the server when left out, as in the tests' servers. The real one hands them to a holder process of their own
  keyHolder?: KeyHolder
  // the CPU seconds of one process group, which a routed fix's watch reads (src/routerjob.ts); unknown when left out, as in the tests' servers
  groupCpuTime?: (pgid: number) => Promise<number | null>
  pollMs?: number
  watchedPollMs?: number
  stopGraceMs?: number
}

// whether a regular file is at the path, following a link as Claude does; false for anything that cannot be read
export const isRegularFile = (path: string): boolean => {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

// the optional login agent's plist (section 3, Hosting); scripts/service.ts builds the same path, which a test keeps in step
export const loginAgentFile = (home: string): string => join(home, 'Library', 'LaunchAgents', 'com.mickey.pit-view.plist')

export type ServerOptions = {
  home: string
  // 0 picks a free port (tests)
  port: number
  runner: Runner
  clock: Clock
  timers: Timers
  timeZone: string
  configPath: string
  cachePath: string
  // the instance's state folder: runs live in its runs/ folder
  stateDir: string
  publicDir: string
  launch: LaunchDeps
  // how a notification reaches the OS; nothing is delivered when left out, so a test never fires a real one
  deliver?: Deliver
  // the per-start token the pages carry on run writes; random when left out
  token?: string
  log: (line: string) => void
  // '' for the default instance (the deployed app), or a name such as dev
  instance?: string
  keepaliveMs?: number
  pageSize?: number
  // the post path's deadlines on gh and on its local file steps, for tests to shorten; the named constants in actions.ts when absent
  postDeadlines?: PostDeadlines
  // the post path's local file steps, for tests to hold one open; the real file system when absent
  postFiles?: PostFiles
  // where sign-in through the proxy asks GitHub: github.com and api.github.com when absent, a fake in tests
  oauthEndpoints?: OAuthEndpoints
  // how sign-in writes a new signing key; a test replaces it to make the write fail
  writeSigningKey?: (path: string) => Promise<void>
  // how sign-in removes the revocation marker; a test replaces it to pause or fail the removal
  removeRevocationMarker?: (path: string) => Promise<void>
  // false runs the scheduler without the auto-review log, so a test can show the log changes nothing it decides; on when absent
  autoReviewLog?: boolean
  // whether the fix router (section 15 of DESIGN.md) runs while the config does not say: on for the app, off for every other instance, so two servers never route the same PR, and off when absent
  routerOnByDefault?: boolean
  // what GET /api names as the version; package.json's when absent
  version?: string
  // the committed release log whose top entry the left panel's version label shows; main passes pit-view/release-log.json, and a server started without one shows no label
  releaseLogPath?: string
  // routes a test adds after the real table, with their handlers, to show the bearer rules on a route no real entry has yet; never set outside tests
  extraRoutes?: readonly ExtraRoute[]
  // how work items reach Dispatch (section 13 of DESIGN.md): fetch for its HTTP API and a WebSocket for its /ws, null for no websocket. When left out, every call to Dispatch fails at once and nothing is followed, so a test never reaches a real one
  dispatch?: { fetch: Fetch, socket: SocketFactory | null }
  // how the Jira reader reaches Jira (section 16 of DESIGN.md, The Jira reader): a fetch that can only GET. When left out, every request fails at once, so a test never reaches a real Jira; with no jira.json none is made at all
  jira?: { fetch: JiraFetch }
  // the usage meters' readers (section 19 of DESIGN.md); main sets the real four, and a server given none reads nothing, so no test runs agy or calls OpenRouter
  usageReaders?: Partial<Record<Provider, Reader>>
  // what the decision model's requests go through (section 18 of DESIGN.md); the global fetch when left out, which only a test replaces
  decisionFetch?: typeof fetch
  // the claude command the existing Haiku check of end-of-run, build sizing, and PR link decisions runs through (src/decisioncheck.ts); the real claude when left out, which only a test replaces
  checkRunner?: Runner
  // the claude and codex commands a model size estimate runs through (src/estimate.ts); the real ones when left out, which only a test replaces
  estimateRunners?: Readonly<Record<RunnerName, Runner>>
}

// the fetch a server without Dispatch's gets: every call fails as an unreachable Dispatch does
const noDispatch: Fetch = () => Promise.reject(new Error('this server was started without a way to reach Dispatch'))
// the fetch a server without Jira's gets: every request fails, before anything leaves the machine
const noJira: JiraFetch = () => Promise.reject(new Error('this server was started without a way to reach Jira'))

export type PitServer = {
  port: number
  url: string
  poller: Poller
  clients: Clients
  cache: Cache
  launcher: Launcher
  // the posts in flight, shared by the post path and the launcher
  posts: PostGuard
  // sweeps are their own concept: a launcher over the sweeps table and the sweeps held in memory
  sweepLauncher: Launcher<Sweep>
  sweeps: SweepMemory
  // auto-review's clock and ticks, which run whether or not a page is open
  scheduler: Scheduler
  // the fix router; null when the work store could not be opened
  router: Router | null
  // the auto-review log, in the cache file; null only when a test turned it off
  autoLog: AutoReviewLog | null
  // the stored reports, in the cache file too (section 10 of DESIGN.md, Report storage)
  reports: ReportStore
  // work items (section 13 of DESIGN.md); null when the work store could not be opened
  work: Work | null
  // the intake over work.sqlite (section 16 of DESIGN.md); null when the work store could not be opened, which the server logs and its intake routes answer with 503
  intake: Intake | null
  // the handoffs over work.sqlite (section 14 of DESIGN.md, Handoffs); null when the work store could not be opened
  handoffs: HandoffStore | null
  // the token this start injected into its pages
  token: string
  // the usage meters (section 18 of DESIGN.md); null when the work store could not be opened
  usage: UsageMonitor | null
  // the direct Jira reader (section 16 of DESIGN.md, The Jira reader); null when the work store could not be opened
  jira: JiraReader | null
  // the research run on register lines (section 16 of DESIGN.md, Research on register lines); null when the work store could not be opened
  research: Research | null
  // the builds of work items (section 13 of DESIGN.md, Builds); null when the work store could not be opened
  builds: Builds | null
  // the work queue (section 20 of DESIGN.md); null when the work store could not be opened
  queue: Queue | null
  // closes the streams, fails a running cycle, stops watching runs (which keep going), stops
  // listening and closes the cache
  close: () => Promise<void>
}

export class PortInUseError extends Error {
  override name = 'PortInUseError'
}

class HttpError extends Error {
  override name = 'HttpError'
  status: number
  constructor (status: number, message: string) {
    super(message)
    this.status = status
  }
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

const json = (res: ServerResponse, status: number, body: unknown): void => {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

const maxBody = 1024 * 1024

// the pages served at an address of their own rather than as a file: through the proxy without a session, each leads to sign-in as a file page does
const pageRoutes: readonly string[] = ['workPage', 'workItemPage', 'boardPage', 'sessionsPage', 'inboxPage', 'ticketsPage', 'prsPage', 'home']

// a request's body, refused once it passes the limit; the stream is left open, so the refusal can still be answered on it
const readBody = async (req: IncomingMessage, limit: number, refusal: string): Promise<Buffer> => {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > limit) throw new HttpError(413, refusal)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// JSON bodies only: the content type also makes a cross-origin write need a preflight, which fails
const readJson = async (req: IncomingMessage): Promise<unknown> => {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'send the body as application/json')
  const body = await readBody(req, maxBody, 'body too large')
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new HttpError(400, 'body is not valid JSON')
  }
}

// a CSV exported from Jira (section 16 of DESIGN.md, The CSV import), the one body that is not JSON: text/csv needs a preflight as JSON does, and the limit is the import's own
const readCsv = async (req: IncomingMessage): Promise<string> => {
  if (!/^text\/csv\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'send the file as text/csv')
  const body = await readBody(req, maxImportBytes, `the file is larger than ${maxImportBytes / 1024 / 1024} MB`)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch {
    throw new HttpError(400, 'the file is not UTF-8 text; export it from Jira again as CSV')
  }
}

// a write that takes no body: one sent anyway must still be JSON, as every body must
const noBody = async (req: IncomingMessage): Promise<void> => {
  const length = Number(req.headers['content-length'] ?? 0)
  if (length > 0 || req.headers['transfer-encoding'] !== undefined) await readJson(req)
}

// a page reached through another name (DNS rebinding) is refused, whatever its address
const loopbackHosts = (port: number): Set<string> => new Set(loopbackNames.map((name) => `${name}:${port}`))

// the Host header names the server: a loopback name with the server's port, or a host in
// config.allowedHosts (the name a reverse proxy passes through) with any port or none
export const hostAllowed = (header: string | undefined, port: number, allowed: readonly string[]): boolean => {
  if (header === undefined) return false
  const name = header.toLowerCase()
  if (loopbackHosts(port).has(name)) return true
  const match = /^([a-z0-9.-]+)(?::\d{1,5})?$/.exec(name)
  return match !== null && allowed.includes(match[1] ?? '')
}

// Origin must be the actual origin addressed by this request. The Host header and, when a reverse proxy supplies it, X-Forwarded-Proto are the effective host and scheme; allowedHosts only decides which Host values the server accepts, never which Origins are interchangeable.
export const originAllowed = (origin: string, hostHeader: string | undefined, scheme = 'http'): boolean => {
  if (hostHeader === undefined || !/^(?:https?)$/i.test(scheme)) return false
  try {
    const actual = new URL(origin)
    if (actual.protocol !== `${scheme.toLowerCase()}:` || actual.username !== '' || actual.password !== '' || actual.pathname !== '/' || actual.search !== '' || actual.hash !== '') return false
    const expected = new URL(`${scheme.toLowerCase()}://${hostHeader}`)
    return actual.hostname.toLowerCase() === expected.hostname.toLowerCase() && actual.port === expected.port
  } catch {
    return false
  }
}

const clientIdPattern = /^[A-Za-z0-9_-]{1,100}$/

// the header a page sends its per-start token in, and the meta tag it reads it from
export const tokenHeader = 'x-pit-view-token'
export const tokenMeta = 'pit-view-token'

// a constant-time comparison, so the token cannot be guessed a character at a time
export const tokenMatches = (sent: string | string[] | undefined, token: string): boolean => {
  if (typeof sent !== 'string') return false
  const a = Buffer.from(sent)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

const injectMeta = (html: string, name: string, content: string): string => {
  const tag = `<meta name="${name}" content="${escapeHtml(content)}">\n`
  const at = html.search(/<\/head>/i)
  return at < 0 ? html : `${html.slice(0, at)}${tag}${html.slice(at)}`
}

// the token goes into each served page at serve time and is never written to disk
export const injectToken = (html: string, token: string): string => injectMeta(html, tokenMeta, token)

// a page served through the proxy names who signed in, so it can offer Sign out
export const signedInMeta = 'pit-view-signed-in'

// the release this start is running, the top entry of the committed release log, for the left panel's version label
export const versionMeta = 'pit-view-version'

// that release's key, so the label links to its own card on the release notes page (`#release-<key>`), the second entry of a day included
export const releaseKeyMeta = 'pit-view-release'

// the sign-in pages are the server's own: no script, no outside request, no token, and no referrer, since the callback's address holds GitHub's code
const authPage = (res: ServerResponse, status: number, title: string, message: string, { cookies = [], refresh = false, signInLink = true }: { cookies?: string[], refresh?: boolean, signInLink?: boolean } = {}): void => {
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="color-scheme" content="light dark">',
    ...(refresh ? ['<meta http-equiv="refresh" content="0; url=/">'] : []),
    `<title>${escapeHtml(title)} · Pit View</title>`,
    '</head>',
    '<body>',
    `<h1>${escapeHtml(title)}</h1>`,
    `<p>${escapeHtml(message)}</p>`,
    ...(refresh ? ['<p><a href="/">Open the dashboard</a></p>'] : signInLink ? ['<p><a href="/auth/sign-in">Sign in with GitHub</a></p>'] : []),
    '</body>',
    '</html>',
    '',
  ].join('\n')
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ...(cookies.length === 0 ? {} : { 'Set-Cookie': cookies }),
  })
  res.end(html)
}

// the runners a start request may name: hermes and agy only with a registry id for their model, which the launcher checks
const askableRunners: readonly RunRunner[] = [...runnerNames, ...registryRunners]

// why a start or stop was refused, as an HTTP status
const launchStatus: Readonly<Record<LaunchErrorCode, number>> = {
  noClone: 422,
  notAClone: 422,
  identityMismatch: 422,
  identityUnknown: 502,
  busy: 409,
  unknownRun: 404,
  tandemRunner: 400,
  fixRunner: 400,
  updateRunner: 400,
  hermesModel: 400,
  runnerUnavailable: 409,
  agyModel: 400,
  modelRunner: 400,
  notRunning: 409,
  notRereadable: 409,
  rereadRefused: 422,
  tandemPair: 422,
  tandemPin: 422,
  notRetryable: 409,
  notJumpable: 422,
  commandMissing: 422,
}

// why a direct action was refused, as an HTTP status
const actionStatus: Readonly<Record<ActionErrorCode, number>> = {
  badRequest: 400,
  unknownRun: 404,
  notOpen: 422,
  notYours: 422,
  notAllowed: 422,
  stale: 409,
  identityMismatch: 422,
  identityUnknown: 502,
  busy: 409,
  ghFailed: 502,
}

// why a report could not be read, as an HTTP status
const reportStatus: Readonly<Record<ReportReadErrorCode, number>> = {
  badName: 400,
  notFound: 404,
  tooLarge: 413,
  changed: 409,
}

// the kinds GET /api/prs/{number}/reports/latest may be asked for; without one it answers a review or a self-review, never a fix report
const latestKinds: readonly ReportKind[] = ['review', 'self', 'fix']

const flag = (value: string | null, fallback: boolean): boolean => {
  if (value === null) return fallback
  if (value === 'true') return true
  if (value === 'false') return false
  throw new HttpError(400, 'visible, paused and idle must be true or false')
}

const staticTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
}

// raster images only: an SVG opened directly could run script on this origin
const avatarTypes: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
}

const isMissing = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR'
}

// the active gh account from gh's own config file; local, unlike gh api user
const localLogin = async (runner: Runner): Promise<string> => {
  try {
    const result = await runner(['config', 'get', 'user', '-h', 'github.com'])
    return result.code === 0 ? result.stdout.trim() : ''
  } catch {
    return ''
  }
}

const listen = (server: ReturnType<typeof createServer>, port: number): Promise<void> =>
  new Promise((resolveListen, rejectListen) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off('listening', onListening)
      rejectListen(error.code === 'EADDRINUSE'
        ? new PortInUseError(`port ${port} on ${host} is already in use; is Pit View already running?`)
        : error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolveListen()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })

// the version GET /api names, read from package.json beside src/
export const packageVersion = async (): Promise<string> => {
  const text = await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')
  return (JSON.parse(text) as { version: string }).version
}

export const startServer = async (options: ServerOptions): Promise<PitServer> => {
  const { home, runner, clock, timers, log } = options
  // the one table the server dispatches from (section 17 of DESIGN.md), checked before anything starts: a route that writes to GitHub and takes a token is refused here
  const table: CompiledRoute[] = compileRoutes([...routeTable, ...(options.extraRoutes ?? []).map((route) => route.entry)])
  const version = options.version ?? await packageVersion()
  // read once a start: a deploy restarts the server, so a running server's release never changes; a log that cannot be read leaves the label off
  const running = options.releaseLogPath === undefined ? { release: null, problem: null } : await readRunningRelease(options.releaseLogPath)
  if (running.problem !== null) log(`version label off: ${options.releaseLogPath}: ${running.problem}`)
  const release = running.release
  const token = options.token ?? randomBytes(32).toString('base64url')
  const keepaliveMs = options.keepaliveMs ?? 30_000
  const publicDir = resolve(options.publicDir)
  const gh = createGh(runner)

  // the file as stored, and the gh login standing in for an empty viewer; after startup every write of either is followed, in the same synchronous step, by poller.identityChanged or poller.configChanged
  let stored = await readConfig(options.configPath)
  let ghLogin = stored.viewer === '' ? await localLogin(runner) : ''
  const effective = (): Config => ({ ...stored, viewer: stored.viewer === '' ? ghLogin : stored.viewer })
  // everything that writes the config runs here, one at a time, so a write made from what the config held is never made from what another write has just replaced
  let configTurn: Promise<unknown> = Promise.resolve()
  const inConfigTurn = <T>(step: () => Promise<T>): Promise<T> => {
    const mine = configTurn.then(step)
    configTurn = mine.catch(() => {})
    return mine
  }
  // whether a Hermes model can be chosen now: read at startup, at every start of a slot, at every read of the models and the key routes, and after every save, and held for the Agent cells, which are built without waiting on a file (section 8 of DESIGN.md, Launching runs, Model)
  let hermesNow: HermesState = hermesUnread
  const readHermes = async (): Promise<HermesState> => {
    const envFile = profileEnvPath(home, effective().agent.hermesProfile ?? defaultHermesProfile)
    hermesNow = await readHermesState(envFile, tildePath(envFile, home))
    return hermesNow
  }
  await readHermes()
  // whether Claude Code, Codex, and agy can run now (src/runners.ts): read at startup, at every start of a slot, at every read of the models, and again in the background once the copy the Agent cells read is older than a minute, so a runner installed or signed in later is offered again without a restart
  let runnersNow: RunnerAvailability = runnersUnread
  let runnersReadAt = Number.NEGATIVE_INFINITY
  let runnersReading = false
  const readRunners = async (): Promise<RunnerAvailability> => {
    if (options.launch.runners === undefined) return runnersNow
    runnersNow = await options.launch.runners()
    runnersReadAt = clock.now()
    return runnersNow
  }
  const runnersHeld = (): RunnerAvailability => {
    if (options.launch.runners !== undefined && !runnersReading && clock.now() - runnersReadAt > 60_000) {
      runnersReading = true
      void readRunners().catch((error: unknown) => log(`runners: cannot read whether they can run: ${messageOf(error)}`)).finally(() => {
        runnersReading = false
      })
    }
    return runnersNow
  }
  await readRunners().catch((error: unknown) => log(`runners: cannot read whether they can run: ${messageOf(error)}`))
  // bearer tokens: tokens.json beside oauth.json, read through the same guarded open, and only when a request carries a bearer token
  const tokensPath = join(dirname(options.configPath), tokensFileName)
  const tokens = createTokenStore({ path: tokensPath, shown: tildePath(tokensPath, home), log })
  // sign-in through the proxy reads its two files from the config file's own folder, at every use
  const signIn = createSignIn({ dir: dirname(options.configPath), stateDir: options.stateDir, ...(options.writeSigningKey === undefined ? {} : { writeKey: options.writeSigningKey }), ...(options.removeRevocationMarker === undefined ? {} : { removeMarker: options.removeRevocationMarker }), home, clock, endpoints: options.oauthEndpoints ?? githubEndpoints, log })

  // the port comes first: a second server must exit before it touches the running one's cache
  let dispatch: ((req: IncomingMessage, res: ServerResponse) => void) | null = null
  const server = createServer((req, res) => {
    if (dispatch === null) {
      json(res, 503, { error: 'starting' })
    } else {
      dispatch(req, res)
    }
  })
  await listen(server, options.port)
  const port = (server.address() as AddressInfo).port

  let cache: Cache
  try {
    cache = openCache({ path: options.cachePath, clock })
  } catch (error) {
    server.close()
    throw error
  }
  // the durable work store beside the cache (section 13 of DESIGN.md). A store that cannot be opened (a later version, or not a work store) is logged and left as it is; the PR page works without it, the intake's routes say it is not open, work items are unavailable, and the usage meters are off with that reason
  let workStore: WorkStore | null = null
  let workProblem: string | null = null
  let intake: Intake | null = null
  // the handoffs (section 14 of DESIGN.md, Handoffs), on the same store
  let handoffs: HandoffStore | null = null
  // what each follow-up session started in and the ones that wait (section 14 of DESIGN.md, The context rule), on the same store
  let deliveries: DeliveryStore | null = null
  let deliverer: Deliverer | null = null
  // the builds of work items (section 13 of DESIGN.md, Builds), which need the launcher for the review that follows, so they are made after it
  let builds: Builds | null = null
  // what the Start panel shows, and its Estimate, on the same store
  let startPanel: StartPanel | null = null
  // the fix router (section 15 of DESIGN.md) and what it keeps, on the same store
  let routerStore: RouterStore | null = null
  let router: Router | null = null
  let queue: Queue | null = null
  let queueStore: QueueStore | null = null
  // null while work items are off: there is nothing to queue then
  const queueView = (): QueueView | null => queue === null || effective().work === undefined ? null : queue.view()
  let usage: UsageMonitor | null = null
  let usageOff = ''
  try {
    workStore = openWorkStore({ stateDir: options.stateDir })
    intake = openIntake({ db: workStore.db, clock, timeZone: options.timeZone })
    handoffs = openHandoffStore({ db: workStore.db, stateDir: options.stateDir, home, clock, log })
    deliveries = openDeliveryStore({ db: workStore.db, clock })
    routerStore = openRouterStore({ db: workStore.db, clock })
  } catch (error) {
    const reason = messageOf(error)
    workProblem = `the work store cannot be opened: ${reason}`
    usageOff = workProblem
    log(`work store: cannot open it: ${reason}`)
  }
  // the session scanners (section 14 of DESIGN.md), on the work store beside the cache: a scan now and before a sessions read when the last is stale, local only, no GitHub call
  const sessions = startSessions({
    open: () => openWorkStore({ stateDir: options.stateDir }),
    home,
    clock,
    log,
    config: () => {
      const { repo, cloneDir } = effective()
      return { repo, cloneDir }
    },
    runs: () => cache.allRuns(),
    builds: () => builds?.sessions() ?? [],
    parents: () => deliveries?.parents((id) => {
      const run = cache.getRun(id)
      return run === null ? null : sessionKeyOf(run)
    }) ?? new Map(),
    prs: () => {
      const view = cache.readView(effective().repo)
      return { defaultBranch: view.defaultBranch, prs: [...view.open.map((row) => ({ number: row.number, headRef: row.pr.headRefName })), ...(view.closed?.result.prs ?? []).map((pr) => ({ number: pr.number, headRef: pr.headRefName }))] }
    },
  })
  // the last lines of the sessions, read from the end of each one's file when asked, and kept while it is unchanged (section 14 of DESIGN.md, The Sessions tab and session lines)
  const sessionLines = createSessionLines({ home })
  const sessionLists = createSessionLists()
  // the inbox folder, imported at server start and at the start of every refresh cycle; one pass at a time, and a failure is logged and stops nothing
  let inboxPass: Promise<void> | null = null
  const importInboxNow = async (): Promise<void> => {
    const store = intake
    if (store === null) return
    inboxPass ??= importInbox({ dir: inboxDir(options.stateDir), intake: store, log }).then(() => {
      attachLines()
    }, (error: unknown) => {
      log(`inbox: cannot read ${tildePath(inboxDir(options.stateDir), home)}: ${messageOf(error)}`)
    }).finally(() => {
      inboxPass = null
    })
    await inboxPass
  }
  // the log of what the scheduler decided, a table of its own in the cache file
  const autoLog = options.autoReviewLog === false ? null : openAutoReviewLog({ db: cache.db, clock })
  // what reached the notifier, a table of its own in the cache file too
  const notifications = openNotifications({ db: cache.db, clock, timers, log })
  // the usage meters (section 18 of DESIGN.md), sharing the work store
  if (workStore !== null) {
    try {
      usage = createUsageMonitor({ store: createUsageStore(workStore.db), readers: options.usageReaders ?? {}, clock, timers, log })
    } catch (error) {
      usageOff = `the work store cannot be opened: ${messageOf(error)}`
      log(`usage: ${usageOff}`)
    }
  }
  // the stored reports, and their weekly sweep (section 10 of DESIGN.md, Report storage)
  const reports = openReportStore({ db: cache.db, clock, home, currentRun: cache.getRun, log })
  const reportSweeper = createReportSweeper({ cache, clock, timeZone: options.timeZone, log })
  // what an ingest knows of a repository's PRs, read from the cache once per ingest: the open rows, the closed search with each PR's closing time, and a PR the cache still holds
  const reportContext = (repo: string): IngestContext => {
    const config = effective()
    const view = cache.readView(repo)
    const open = new Map(view.open.map((row) => [row.number, row.pr]))
    const closed = new Map((view.closed?.result.prs ?? []).map((pr) => [pr.number, pr]))
    return {
      repo,
      reportsDir: expandHome(config.reportsDir, home),
      ownBranches: view.open.filter((row) => isMine(row.pr, config)).map((row) => ({ number: row.number, headRef: row.pr.headRefName })),
      facts: (number) => {
        const pr = open.get(number)
        if (pr !== undefined) return { state: 'open', closedAt: null, own: isMine(pr, config), headRef: pr.headRefName }
        const gone = closed.get(number)
        if (gone !== undefined) return { state: 'closed', closedAt: gone.closedAt, own: isMine(gone, config), headRef: gone.headRefName }
        const cached = cache.readPr(repo, number)
        if (cached !== null) return { state: cached.state, closedAt: null, own: isMine(cached.pr, config), headRef: cached.pr.headRefName }
        return { state: 'unknown', closedAt: null, own: false, headRef: null }
      },
    }
  }
  // the files in reportsDir newer than what is stored. None while the viewer is unresolved: whose a PR is decides whether its report is stored as a self-review, once and for good
  const importFolder = async (): Promise<void> => {
    if (effective().viewer !== '') await reports.importFiles(reportContext(effective().repo))
  }
  // the same at server start, where a failure is logged and stops nothing
  const importReports = async (): Promise<void> => {
    try {
      await importFolder()
    } catch (error) {
      log(`reports: cannot import from ${effective().reportsDir}: ${messageOf(error)}`)
    }
  }
  // what the cache says now of a repository's PRs, closing times set and cleared on the stored reports; removed are the PRs a cycle found gone from the open list
  const syncReportStates = (repo: string, removed: readonly number[]): void => {
    const view = cache.readView(repo)
    reports.syncPrStates(repo, { open: view.open.map((row) => row.number), closed: (view.closed?.result.prs ?? []).map((pr) => ({ number: pr.number, closedAt: pr.closedAt })), gone: removed })
  }
  // the stored reports as the poller and the scheduler read them: an import that fails throws, so the scheduler never decides from a table that may lack a report on disk
  const storedReviews: StoredReviews = {
    importFiles: importFolder,
    reviews: (repo) => reports.reviews(repo),
  }
  const clients = createClients()
  const streams = new Set<ServerResponse>()
  // the streams opened through the proxy, with the cookies they were opened with: each ends once its session is no longer good
  const signedStreams = new Map<ServerResponse, string | undefined>()
  const recheckStreams = async (): Promise<void> => {
    for (const [stream, cookie] of signedStreams) {
      if (await signIn.session(cookie, effective().viewer) === null) {
        signedStreams.delete(stream)
        stream.end()
      }
    }
  }

  const broadcast = (patch: Patch): void => {
    const frame = `event: patch\ndata: ${JSON.stringify(patch)}\n\n`
    for (const stream of streams) stream.write(frame)
  }

  const notifier = createNotifier({
    config: effective,
    deliver: options.deliver ?? noDeliver,
    log,
    // stored first, then pushed on the pages' own event stream with whether each toasts under the config in effect now
    record: (events) => poller.notified(events.map((event) => ({ ...notifications.record(event), toast: toasts(event.kind, effective().notifications) }))),
  })
  // the sweeps' own memory state, beside the runs: read from the cache here, then kept current by the sweep launcher's changes (recovery included)
  const sweeps = createSweepMemory(cache)
  // the launcher is made below, from the poller's own callbacks; the poller asks it only once running
  let queueing: (() => Queueing) | null = null
  // made below from the launchers; a run recovered before then is seen by its first sweep
  let schedulerRef: Scheduler | null = null
  // Pit View's own post of a review in tandem's checked report (postChecked in src/actions.ts), set once the actions exist: a run that settles before then, in recovery, is posted from the first refresh after them
  let postChecked: ((id: number) => Promise<unknown>) | null = null
  // the marks of posts of unknown outcome a refresh settles (settleMarks in src/actions.ts), set once the actions exist
  let settleMarks: ((repo: string, prs: readonly RawOpenPr[], readStartedMs: number) => void) | null = null
  // the runs whose settle is storing their report and then posting it: the cycle's retry leaves them to it, so their stored report exists before any post is recorded on it
  const settling = new Set<number>()
  // the ingests under way, by run id: a run's end reaches the page before its report is stored, so a list of its PR's reports waits for that ingest and never answers without it
  const ingesting = new Map<number, { repo: string, number: number, done: Promise<unknown> }>()
  const ingested = async (repo: string, number?: number): Promise<void> => {
    await Promise.allSettled([...ingesting.values()].filter((one) => one.repo === repo && (number === undefined || one.number === number)).map((one) => one.done))
  }
  // every run of the repository whose checked report still waits for that post, posted now, unawaited: the runs recovery settled, and any whose post never started because the server stopped first. Older runs are tried too, so one a newer run has superseded meanwhile is recorded as not posted rather than left waiting
  const postWaitingChecked = (repo: string): void => {
    const posting = postChecked
    if (posting === null || effective().viewer === '') return
    for (const runs of cache.runsByPr(repo).values()) {
      for (const run of runs) {
        if (!settling.has(run.id) && awaitsCheckedPost(run)) void posting(run.id).catch((error: unknown) => log(`PR #${run.number}: run ${run.id}'s checked report could not be posted: ${messageOf(error)}`))
      }
    }
  }
  // what recovery changed before the scheduler existed, each run and sweep by its newest state: the scheduler logs their outcomes once it does, and does nothing else with them
  const recovered = new Map<string, { kind: 'run' | 'sweep', session: Session }>()
  // made below from the poller, whose finished cycles refresh it
  let work: Work | null = null
  // the Inbox over the register and the work items (section 16 of DESIGN.md, The Inbox and promotion), made with them below
  let triage: Triage | null = null
  // register lines attached to the work item their ticket key names: after a batch is imported, by either door, and once the work items have followed a read of Dispatch. A failure is logged and stops nothing
  const attachLines = (): void => {
    try {
      triage?.attachByTicket()
    } catch (error) {
      log(`inbox: ${messageOf(error)}`)
    }
  }
  const poller = createPoller({
    cache,
    sweeps,
    autoReview: () => schedulerRef?.view() ?? null,
    router: () => router?.view() ?? null,
    queue: () => queueView(),
    queueing: () => queueing?.() ?? { review: false, selfReview: false },
    hermes: () => hermesNow,
    runners: runnersHeld,
    ...(options.launch.missingCommands === undefined ? {} : { missingCommands: options.launch.missingCommands }),
    notify: notifier.send,
    gh,
    clock,
    timers,
    config: effective,
    home,
    timeZone: options.timeZone,
    emit: broadcast,
    log,
    pageSize: options.pageSize,
    reports: storedReviews,
    // the start of every refresh cycle, before its first fetch: only when gh's config named no account, the viewer is asked for at the first cycle, never at startup. The poller imports the reports folder right after, since whose a PR is decides how its report is stored (section 10 of DESIGN.md, Report storage)
    beforeCycle: async () => {
      // Jira is read at the start of every cycle, outside it and before any GitHub call, so a GitHub failure never stops a Jira read; a failure is recorded on the reader and never reaches the cycle
      void jira?.refresh()
      await importInboxNow()
      if (effective().viewer !== '') return
      ghLogin = await fetchViewerLogin(gh)
      poller.identityChanged()
    },
    // a finished cycle has read which PRs are open and which closed, so the stored reports' closing times follow it; only then does a weekly sweep that is due run, and only on the repository the cycle refreshed, so a PR that reopened is never swept on a stale closing time. This is the one place the sweep runs
    afterCycle: (finished, removed) => {
      syncReportStates(finished.repo, removed)
      postWaitingChecked(finished.repo)
      reportSweeper.check(finished.repo)
      // Dispatch is read again and the linked PRs follow the cycle; a failure is recorded on the work items and never reaches the cycle
      void work?.refresh()
      // a delivery that waits for a busy session is looked at with every cycle too
      void deliverer?.retry().catch((error: unknown) => log(`deliveries: ${messageOf(error)}`))
      // what Dispatch could not be told of a build is told again
      void builds?.retry().catch((error: unknown) => log(`builds: ${messageOf(error)}`))
      // and the fix router looks at what the cycle read
      routerStore?.prune(logDaysOf(effective()))
      void router?.check()
      queueStore?.prune(logDaysOf(effective()))
    },
    // a refresh of a PR's line or of the page data has read the PRs from GitHub: the posts of unknown outcome it can see the answer to are settled (section 8 of DESIGN.md, Launching runs, Clearing the mark)
    afterRead: (repo, prs, readStartedMs) => settleMarks?.(repo, prs, readStartedMs),
  })

  // what gives a ticket key its address on the Tickets and Plans tabs, the Board, and the work pages: the enabled Jira ticket systems of the config in effect, and its repository
  const ticketLinks = (): { systems: Config['tickets'], repo: string } => {
    const config = effective()
    return { systems: config.tickets.filter((system) => system.enabled && system.kind === 'jira'), repo: config.repo }
  }

  // an Update session's PR is read again once the session settles, and its row arrives as a patch
  // work items read the PRs the poller derives and the runs the cache holds; Dispatch is reached only through options.dispatch
  const dispatchToken = fileDispatchToken(dirname(options.configPath), tildePath(join(dirname(options.configPath), 'dispatch.json'), home), log)
  if (workStore !== null) {
    const db = workStore.db
    const dispatchDeps = options.dispatch ?? { fetch: noDispatch, socket: null }
    const socket = dispatchDeps.socket
    work = createWork({
      db,
      config: effective,
      clock,
      log,
      client: (settings) => createDispatchClient({ baseUrl: settings.dispatchUrl, token: dispatchToken, fetch: dispatchDeps.fetch }),
      ...(socket === null ? {} : { follow: (client, onTasks) => followDispatch({ client, token: dispatchToken, socket, timers, onTasks, log }) }),
      prs: () => {
        const config = effective()
        return {
          open: poller.openRows().map(prFactOfOpen),
          closed: (cache.readView(config.repo).closed?.result.prs ?? []).map((pr) => prFactOfClosed(deriveClosedRow(pr, config))),
        }
      },
      runsFor: (repo, number) => cache.runsFor(repo, number),
      runById: (id) => cache.getRun(id),
      build: (id) => builds?.fact(id) ?? null,
      ticketLink: (key) => {
        const { systems, repo } = ticketLinks()
        return ticketLinkOf(key, null, null, systems, repo)
      },
      afterSync: () => {
        attachLines()
        // the work items have just been read, so the queue looks at them
        void queue?.check()
      },
    })
    if (intake !== null) triage = createTriage({ db, intake, work: () => work, clock, log })
  }
  // the direct Jira reader (section 16 of DESIGN.md, The Jira reader): jira.json beside config.json, read at every cycle through the guarded open; with no file it reads nothing and the Tickets tab runs on the intake snapshot
  let jira: JiraReader | null = null
  if (workStore !== null) {
    const jiraFile = jiraFilePath(dirname(options.configPath))
    const jiraShown = tildePath(jiraFile, home)
    jira = createJiraReader({ db: workStore.db, file: () => readJiraFile(jiraFile, jiraShown), fetch: (options.jira ?? { fetch: noJira }).fetch, clock, timeZone: options.timeZone, log })
  }
  // the research run on register lines (section 16 of DESIGN.md, Research on register lines): pit-crew's research-items, spawned as Write handoff's fork is, with the few variables every run's child gets, on its own schedule; its runs are recorded in the work store and its verdicts posted into the register as a research batch
  let research: Research | null = null
  if (workStore !== null && intake !== null) {
    research = createResearch({
      db: workStore.db,
      intake,
      spawn: options.launch.spawn,
      kill: options.launch.kill,
      procs: options.launch.procs,
      readOwn: options.launch.fs.readOwn,
      isDir: (path) => {
        try {
          return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
        } catch {
          return false
        }
      },
      clock,
      timers,
      timeZone: options.timeZone,
      home,
      stateDir: options.stateDir,
      env: childEnv(options.launch.env, home, 'research-items'),
      config: effective,
      apiUrl: () => `http://${host}:${port}`,
      log,
      newSessionId: options.launch.newSessionId,
      ...(options.launch.missingCommands === undefined ? {} : { missingCommands: options.launch.missingCommands }),
      afterImport: attachLines,
    })
  }
  const updates = createUpdateWatch((repo, number) => poller.refreshPrAfterWrite(repo, number), log)
  // the one slot count and the one queue under the review cap, which reviews and sweeps share
  const line = createReviewLine({ config: effective, timers, log, onQueueing: () => poller.queueingChanged() })
  // the posts in flight: the post path holds a PR, and the launcher admits no run of a held PR
  const posts = createPostGuard(() => schedulerRef?.released())
  // Pit View's OpenRouter key: a file of its own beside config.json, never read into the config (section 8 of DESIGN.md, The OpenRouter key)
  const openRouterKeyFile = join(dirname(options.configPath), openRouterFileName)
  // the decision model's gate (section 18 of DESIGN.md), as the settings stand at each call: the launchers ask it at a run's end, and POST /api/decisions/{point} asks it for a caller
  const readKey = openRouterKeyReader(openRouterKeyFile)
  const decider = storeDecider({ settings: () => decisionSettingsOf(effective()), keyFile: openRouterKeyFile, db: () => workStore?.db ?? null, fetch: options.decisionFetch ?? fetch, clock, log })
  const decisionCheck = haikuCheck(options.checkRunner ?? commandRunner('claude'), readKey)
  // why Claude or Codex cannot run a command, read again when now asks for it, and from the copy the Agent cells read otherwise
  const providersNow = async (command: string | null, now: boolean): Promise<ProviderProblems> =>
    providerProblems(now ? await readRunners().catch(() => runnersNow) : runnersHeld(), options.launch.missingCommands?.() ?? noneMissing, command)
  // the same for every runner a build of a work item can be started on: agy from its own status command, and Hermes from its profile, whose .env is one small file, so it is read each time
  const buildersNow = async (command: string | null, now: boolean): Promise<BuildProblems> => {
    const [problems, hermes] = await Promise.all([providersNow(command, now), readHermes()])
    return { ...problems, ...(runnersNow.agy === undefined ? {} : { agy: runnersNow.agy }), ...(hermes.available ? {} : { hermes: `Hermes is unavailable: ${hermes.reason ?? 'unknown'}` }) }
  }
  // the provider of a start the context rule does not choose for (Fix CI by hand, Resolve P3s): the one asked for, else the configured one, else the other when that one cannot run
  const providerFor = async (command: string, asked: RunnerName | undefined): Promise<RunnerName> => {
    const problems = await providersNow(command, true)
    const found = providerForNew(asked ?? null, effective().agent.runner, problems)
    if (typeof found !== 'string') throw new LaunchError('runnerUnavailable', `${found.problem}. Nothing was started`)
    return found
  }
  // a start on a PR that is no delivery, with the head and base the PR had when it was asked for, which a retry on the other provider is held to. A record that cannot be written leaves the run as it is, and it is then never retried
  const startOnPr = async (request: StartRequest & { number: number }, { headSha, base }: { headSha: string, base: string | null }): Promise<Run> => {
    const { viewer } = effective()
    const run = await launcher.start(request)
    try {
      if (base !== null) deliveries?.recordStart(run, { headSha, base, viewer })
    } catch (error) {
      log(`run ${run.id}: cannot record the head and base it started on: ${messageOf(error)}`)
    }
    return run
  }
  // Resolve P3s: the base recorded is the approved PR's own, not the one the new PR targets
  const startP3 = async (repo: string, number: number, headSha: string, base: string, branch: string, requests: string): Promise<Run> => {
    const own = cache.readPr(repo, number)?.pr.baseRefName ?? null
    return startOnPr({ ...resolveP3Request(repo, number, headSha, base, branch, requests, await providerFor('fix-pr', undefined)), number }, { headSha, base: own })
  }
  // the PR a start was asked for has closed, moved on, or been retargeted, or null
  const movedOn = ({ repo, number, headSha, base }: Pick<Delivery, 'repo' | 'number' | 'headSha' | 'base'>, since: string): string | null => {
    const pr = cache.readView(repo).open.find((row) => row.number === number)?.pr
    if (pr === undefined) return `#${number} is no longer open`
    if (headSha !== null && pr.headRefOid.toLowerCase() !== headSha.toLowerCase()) return `#${number}'s head moved from ${headSha.slice(0, 7)} to ${pr.headRefOid.slice(0, 7)} ${since}`
    return base !== null && pr.baseRefName !== base ? `#${number} now targets ${pr.baseRefName}, not ${base}` : null
  }
  // a run its provider stopped goes on once, on the other one; made before the launcher, whose recovery may settle such a run
  const retries = createProviderRetry({
    deliveries: () => deliveries,
    deliver: async (input) => {
      if (deliverer === null) throw new Error('the work store is not open')
      return deliverer.deliver(input)
    },
    annotate: (id, note) => void launcher.annotate(id, { note }),
    problems: providersNow,
    refresh: async (repo, number) => (await poller.refreshPr(number, repo)).outcome !== 'failed',
    moved: (target) => movedOn(target, 'since it started'),
    config: effective,
    clock,
    log,
  })
  const launcher = createLauncher({
    cache,
    posts,
    gh,
    git: options.launch.git,
    spawn: options.launch.spawn,
    fs: options.launch.fs,
    kill: options.launch.kill,
    procs: options.launch.procs,
    clock,
    timers,
    config: effective,
    home,
    stateDir: options.stateDir,
    env: options.launch.env,
    openRouterKeyFile,
    ...(options.launch.keyHolder === undefined ? {} : { keyHolder: options.launch.keyHolder }),
    decide: decider,
    decisionCheck,
    ...(options.launch.missingCommands === undefined ? {} : { missingCommands: options.launch.missingCommands }),
    ...(options.launch.sessionFiles === undefined ? {} : { sessionFile: options.launch.sessionFiles(() => effective().agent.hermesProfile ?? defaultHermesProfile) }),
    hermes: readHermes,
    contextBase: (runId) => deliveries?.baseOf(runId) ?? null,
    newSessionId: options.launch.newSessionId,
    onWatch: (run) => {
      poller.runWatched(run)
      updates.watch(run)
    },
    onChange: (run) => {
      poller.runChanged(run.repo, run.number)
      updates.change(run)
      if (run.status === 'running') router?.runStarted(run)
      if (schedulerRef === null) recovered.set(`run-${run.id}`, { kind: 'run', session: run })
      else schedulerRef.sessionChanged('run', run)
    },
    // a run's end, recovery's included: its result.json and the report it names become stored reports
    onSettled: async (run) => {
      settling.add(run.id)
      try {
        const ingest = reports.ingestRun(run, reportContext(run.repo))
        ingesting.set(run.id, { repo: run.repo, number: run.number, done: ingest })
        const stored = await ingest.finally(() => ingesting.delete(run.id))
        // the rows went out when the run settled, before its report was stored; a self-review among what is stored changes its row
        if (stored.some((report) => report.kind === 'self')) poller.queueingChanged()
        // a Fix or Update session's handoff, stored at the head it was written at; a failure is logged and settles the run all the same
        await handoffs?.ingestRun(run).catch((error: unknown) => log(`run ${run.id}: its handoff could not be stored: ${messageOf(error)}`))
        // a review in tandem whose conductor handed its checked report on is posted by Pit View itself, now that its report is stored
        if (postChecked !== null && effective().viewer !== '' && awaitsCheckedPost(run)) await postChecked(run.id)
      } finally {
        settling.delete(run.id)
        // the router hears of a run its provider stopped once its work has moved, or is known to stay
        if (retries.takes(run)) void retries.decide(run).then(() => router?.runSettled(run))
        else void router?.runSettled(run)
      }
    },
    line,
    log,
    pollMs: options.launch.pollMs,
    watchedPollMs: options.launch.watchedPollMs,
    stopGraceMs: options.launch.stopGraceMs,
  })
  // Write handoff's forks (src/handoffwrite.ts): spawned as a run's child is, with the same few variables, and the document they write stored as a session's handoff
  const handoffWriter = createWriter({
    spawn: options.launch.spawn,
    kill: options.launch.kill,
    timers,
    clock,
    home,
    stateDir: options.stateDir,
    env: childEnv(options.launch.env, home, 'write-handoff'),
    log,
    newSessionId: options.launch.newSessionId,
    hold: (repo, number, reason) => launcher.hold({ repo, number }, reason),
    readDocument: (path) => readPlainFile(path),
    store: async (input) => {
      if (handoffs === null) throw new Error('the work store is not open')
      return handoffs.add({ ...input, kind: 'session', command: 'write-handoff', actor: 'page' })
    },
  })
  // what a generated pack is assembled from, for Write handoff and the context rule alike
  const packFrom = {
    db: () => workStore?.db ?? null,
    gh,
    task: async (id: number) => {
      const settings = effective().work
      if (settings === undefined) throw new Error('no Dispatch is configured')
      return createDispatchClient({ baseUrl: settings.dispatchUrl, token: dispatchToken, fetch: (options.dispatch ?? { fetch: noDispatch }).fetch }).getTask(id)
    },
    latestReport: (repo: string, number: number, kind: 'review' | 'self' | 'fix') => reports.latest(repo, number, [kind]),
    clock,
  }
  // the context rule: a Fix session, Update branch, and Resolve conflicts go to the session that knows the PR
  if (workStore !== null && deliveries !== null && handoffs !== null) {
    const [db, packs] = [workStore.db, handoffs]
    deliverer = createDeliverer({
      store: deliveries,
      launcher,
      git: options.launch.git,
      problems: providersNow,
      home,
      clock,
      timers,
      timeZone: options.timeZone,
      config: effective,
      sessions: async (repo) => (await sessions.list(repo)).sessions,
      run: (id) => cache.getRun(id),
      handoffs: packs,
      pack: async (repo, number, why, actor) => {
        const pack = await assemblePack({ ...packFrom, db, workItemOf: packs.workItemOf }, repo, number, why)
        const { id } = await packs.add({ repo, number, headSha: pack.headSha, sessionKey: null, kind: 'generated', body: pack.markdown, command: 'generate', actor })
        return { id, text: pack.markdown }
      },
      prHead: (repo, number) => cache.readPr(repo, number)?.pr.headRefOid ?? null,
      refresh: async (repo, number) => (await poller.refreshPr(number, repo)).outcome !== 'failed',
      standing: (delivery) => movedOn(delivery, 'while it waited'),
      log,
    })
  }
  // the one way a Fix session, Update branch, or Resolve conflicts starts
  const deliverTo = (input: Omit<DeliverRequest, 'viewer' | 'actor'>): Promise<Delivered> =>
    deliverer === null ? startWithoutStore(launcher, input.request) : deliverer.deliver({ ...input, viewer: effective().viewer, actor: 'page' })
  // the answer the rows are derived from carries the count in flight too, which the jump's confirmation names
  queueing = () => ({ ...launcher.queueing(), running: line.inFlight().length })
  // runs that outlived the last server: watched again, or settled; local only, no GitHub call
  try {
    await launcher.recover()
  } catch (error) {
    log(`runs: recovery failed: ${messageOf(error)}`)
  }
  // the deliveries that waited when the last server stopped hold their PRs again, before anything can start on them
  deliverer?.recover()

  // the same for sweeps, from their own table; memory is loaded first and each change that recovery makes lands in it
  const sweepLauncher = createSweepLauncher({
    cache,
    gh,
    git: options.launch.git,
    spawn: options.launch.spawn,
    fs: options.launch.fs,
    kill: options.launch.kill,
    procs: options.launch.procs,
    clock,
    timers,
    config: effective,
    home,
    stateDir: options.stateDir,
    env: options.launch.env,
    openRouterKeyFile,
    ...(options.launch.keyHolder === undefined ? {} : { keyHolder: options.launch.keyHolder }),
    decide: decider,
    decisionCheck,
    ...(options.launch.missingCommands === undefined ? {} : { missingCommands: options.launch.missingCommands }),
    newSessionId: options.launch.newSessionId,
    onWatch: (sweep) => sweeps.set(sweep),
    onChange: (sweep) => {
      sweeps.set(sweep)
      poller.sweepsChanged(sweep.repo)
      if (schedulerRef === null) recovered.set(`sweep-${sweep.id}`, { kind: 'sweep', session: sweep })
      else schedulerRef.sessionChanged('sweep', sweep)
    },
    // the cache pruned old sweeps: memory drops the same ids and the feed announces the removal
    onPruned: (gone) => {
      sweeps.drop(gone.map((sweep) => sweep.id))
      for (const repo of new Set(gone.map((sweep) => sweep.repo))) poller.sweepsChanged(repo)
    },
    line,
    log,
    pollMs: options.launch.pollMs,
    watchedPollMs: options.launch.watchedPollMs,
    stopGraceMs: options.launch.stopGraceMs,
  })
  try {
    sweeps.load(effective().repo)
    await sweepLauncher.recover()
  } catch (error) {
    log(`sweeps: recovery failed: ${messageOf(error)}`)
  }

  // at server start, before anything reads the stored reports: the folder is imported and the closing times follow the cache; local only, no GitHub call. No sweep runs here: the cached states may be stale, so a sweep the server was not running for waits for the first finished cycle
  await importReports()
  await importInboxNow()
  try {
    syncReportStates(effective().repo, [])
  } catch (error) {
    log(`reports: cannot read the PRs' states: ${messageOf(error)}`)
  }

  const scheduler = createScheduler({
    cache,
    gh,
    git: options.launch.git,
    fs: options.launch.fs,
    clock,
    timers,
    timeZone: options.timeZone,
    config: effective,
    home,
    stateDir: options.stateDir,
    poller,
    launcher,
    sweepLauncher,
    storedReviews,
    sessionUses: async (repo) => (await sessions.rescanned(repo)).map(({ sessionId, cwd, lastAt }) => ({ sessionId, cwd: cwd === null ? null : expandHome(cwd, home), lastAt })),
    log,
    ...(autoLog === null ? {} : { autoLog }),
  })
  schedulerRef = scheduler
  for (const { kind, session } of recovered.values()) scheduler.recovered(kind, session)
  recovered.clear()
  // once those runs have their outcomes recorded: a sweep, whether or not auto-review is on, and the one timer; no GitHub call
  scheduler.start()
  // a proxied host says at once whether it can sign anyone in, and the signing key is made on this first start; local only
  if (stored.allowedHosts.length > 0) await signIn.state()

  // one keepalive timer while any stream is open; local only, never a GitHub call
  let keepaliveTimer: unknown = null
  const keepalive = (): void => {
    for (const stream of streams) stream.write(': keepalive\n\n')
    keepaliveTimer = timers.set(keepalive, keepaliveMs)
    // a stream through the proxy outlives its session by one keepalive at most
    if (signedStreams.size > 0) {
      recheckStreams().catch((error: unknown) => log(`sign-in: checking the open streams failed: ${messageOf(error)}`))
    }
  }
  const syncKeepalive = (): void => {
    if (streams.size > 0 && keepaliveTimer === null) keepaliveTimer = timers.set(keepalive, keepaliveMs)
    if (streams.size === 0 && keepaliveTimer !== null) {
      timers.clear(keepaliveTimer)
      keepaliveTimer = null
    }
  }

  const events = (req: IncomingMessage, res: ServerResponse, url: URL, signedIn: string | null): void => {
    const id = url.searchParams.get('client') ?? ''
    if (!clientIdPattern.test(id)) throw new HttpError(400, 'client must be an id of letters, digits, - and _')
    const state: ClientState = {
      visible: flag(url.searchParams.get('visible'), true),
      paused: flag(url.searchParams.get('paused'), false),
      idle: flag(url.searchParams.get('idle'), false),
    }
    const lastUpdate = url.searchParams.get('lastUpdate')
    if (lastUpdate !== null && !Number.isFinite(Date.parse(lastUpdate))) throw new HttpError(400, 'lastUpdate must be an ISO 8601 time')
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      // nothing between the page and the server may hold, cache or compress the stream
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    // each frame goes out as soon as it is written, through a proxy too
    req.socket.setNoDelay(true)
    // the first bytes flush the headers, so the page's EventSource opens before it fetches the view
    res.write(': connected\n\n')
    streams.add(res)
    if (signedIn !== null) signedStreams.set(res, req.headers.cookie)
    syncKeepalive()
    const { connection, change } = clients.connect(id, state)
    // the page closing the stream, or the server ending it when its session ends
    let gone = false
    const leave = (): void => {
      if (gone) return
      gone = true
      streams.delete(res)
      signedStreams.delete(res)
      syncKeepalive()
      const left = clients.disconnect(id, connection)
      if (left !== null) poller.setActive(left.activeCount, false)
    }
    req.on('close', leave)
    res.on('close', leave)
    // a reload within the interval keeps the schedule rather than refreshing on arrival
    const keep = keepsSchedule(lastUpdate, clock.now(), effective().refreshSeconds)
    poller.setActive(change.activeCount, change.becameActive && !keep)
  }

  const updateClient = async (req: IncomingMessage, res: ServerResponse, id: string): Promise<void> => {
    if (!clientIdPattern.test(id)) throw new HttpError(400, 'client must be an id of letters, digits, - and _')
    const body = await readJson(req)
    const { visible, paused, idle = false } = (body ?? {}) as Record<string, unknown>
    // idle may be left out, as a page loaded before idle existed leaves it
    if (typeof visible !== 'boolean' || typeof paused !== 'boolean' || typeof idle !== 'boolean') {
      throw new HttpError(400, 'send { "visible": boolean, "paused": boolean, "idle": boolean }')
    }
    const change = clients.update(id, { visible, paused, idle })
    if (change === null) return json(res, 404, { error: 'no event stream is open for this client; reopen it' })
    const cycle = poller.setActive(change.activeCount, change.becameActive)
    json(res, 200, { active: change.active, cycle })
  }

  // one PR's row, fetched on its own; a deliberate one-shot like Refresh, so paused pages may ask
  const refreshPr = async (req: IncomingMessage, res: ServerResponse, raw: string): Promise<void> => {
    if (!/^[1-9]\d{0,8}$/.test(raw)) throw new HttpError(400, 'the PR number must be a positive integer')
    await noBody(req)
    json(res, 200, await poller.refreshPr(Number(raw)))
  }

  // Get new: open PRs the cache has never held, added in place; a deliberate one-shot like Refresh, so paused and idle pages may ask, and it reads GitHub only
  const fetchNew = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // no body, or an empty JSON object: it takes nothing, so anything more is a mistake
    const length = Number(req.headers['content-length'] ?? 0)
    if (length > 0 || req.headers['transfer-encoding'] !== undefined) {
      const body = await readJson(req)
      if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0) throw new HttpError(400, 'Get new takes no body; send none or {}')
    }
    json(res, 200, await poller.fetchNew())
  }

  // run writes need the token from a page this start served, besides the Host and Origin checks; the dispatcher runs this for every entry whose page rule names the token
  const requireToken = (req: IncomingMessage): void => {
    if (!tokenMatches(req.headers[tokenHeader], token)) throw new HttpError(403, 'missing or wrong Pit View token; reload the page')
  }

  // direct actions are the first GitHub writes, so they also need an Origin header: a request with none is refused, where the run writes accept one (the global check refuses a foreign one); the dispatcher runs this for every entry whose page rule names the Origin
  const requireOrigin = (req: IncomingMessage): void => {
    if (req.headers.origin === undefined) throw new HttpError(403, 'missing Origin header; use the Pit View page')
  }

  const prNumber = (raw: string): number => {
    if (!/^[1-9]\d{0,8}$/.test(raw)) throw new HttpError(400, 'the PR number must be a positive integer')
    return Number(raw)
  }

  const launchFailure = (error: unknown): never => {
    if (error instanceof LaunchError) throw new HttpError(launchStatus[error.code], error.message)
    throw error
  }

  // the viewer the confirmation named must still be the one in effect, compared as the identity check does: a run posts or pushes on GitHub as the viewer, and the page learns of a change of viewer only when its feed patch arrives
  const staleViewer = (confirmed: string | undefined, viewer: string): void => {
    if (confirmed !== undefined && confirmed.toLowerCase() !== viewer.toLowerCase()) throw new HttpError(409, `the viewer is now ${viewer}, not ${confirmed}; the confirmation was for ${confirmed}, so nothing was started`)
  }

  // the second reviewer a review in tandem's start picked, as its confirmation showed it: a runner and a registry id, and nothing else; null when the start sends none, which keeps the review pair's secondary. Whether the id is a registry entry of that runner is the launcher's check (chooseTandemSecondary)
  const secondaryOf = (value: unknown): { runner: RunRunner, model: string } | null => {
    if (value === undefined) return null
    const shape = 'secondary must be { "runner": "claude" | "codex" | "hermes" | "agy", "model": "<a registry id of that runner>" }'
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, shape)
    const { runner, model, ...rest } = value as Record<string, unknown>
    if (Object.keys(rest).length > 0 || !askableRunners.includes(runner as RunRunner) || typeof model !== 'string' || model === '') throw new HttpError(400, shape)
    return { runner: runner as RunRunner, model }
  }

  // the relevancy check's prompt a Fix session start hands over, as the confirmation showed it: the check's run and the text, and nothing else; null when the start sends none
  const fixPromptOf = (value: unknown): { runId: number, text: string } | null => {
    if (value === undefined) return null
    const shape = 'fixPrompt must be { "runId": <the relevancy check\'s run>, "text": "<its prompt as shown>" }'
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, shape)
    const { runId, text, ...rest } = value as Record<string, unknown>
    if (Object.keys(rest).length > 0 || !Number.isInteger(runId) || (runId as number) < 1 || typeof text !== 'string') throw new HttpError(400, shape)
    return { runId: runId as number, text }
  }

  // a delivered start's answer: the run with what it started in, or the wait for a busy session
  const answerDelivered = (res: ServerResponse, delivered: Delivered): void =>
    'waiting' in delivered ? json(res, 202, delivered) : json(res, 200, { ...runView(delivered.run), context: delivered.context })

  // a start from the drawer (section 8 of DESIGN.md): the row's default run, the same review in tandem, a review of its stack, or a relevancy check or a fix session on the viewer's own PR, with the configured runner or the one asked for
  const startRun = async (req: IncomingMessage, res: ServerResponse, raw: string): Promise<void> => {
    const number = prNumber(raw)
    const usage = 'send { "kind": "default" | "tandem" | "stack" | "relevancy" | "fix" | "fixCi", "runner": "claude" | "codex" | "hermes" | "agy", "model": "a registry id of that runner", "repo": "owner/name", "viewer": "login", "checkComments": true | false, "standingInstructions": "the standing instructions the confirmation showed", "extraInstructions": "special instructions", "jump": true | false, "freshSession": true | false, "fixPrompt": { "runId": 12, "text": "the relevancy check\'s prompt" }, "retryOf": 12, "secondary": { "runner": "claude" | "codex" | "hermes" | "agy", "model": "a registry id of that runner" } }'
    const length = Number(req.headers['content-length'] ?? 0)
    const body = length > 0 || req.headers['transfer-encoding'] !== undefined ? await readJson(req) : {}
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, usage)
    const { runner: asked, model: askedModel, kind: askedKind, repo: confirmedRepo, viewer: confirmed, checkComments, standingInstructions: standingSent, extraInstructions: box, jump, freshSession, fixPrompt, retryOf, secondary: secondarySent, ...rest } = body as Record<string, unknown>
    if (Object.keys(rest).length > 0) throw new HttpError(400, `unknown field ${Object.keys(rest)[0]}; ${usage}`)
    // the page always names the repository its confirmation showed; a start that does not is from an older page and is refused rather than guessed at
    if (typeof confirmedRepo !== 'string') throw new HttpError(400, `repo is required and must be a string; ${usage}`)
    if (confirmed !== undefined && typeof confirmed !== 'string') throw new HttpError(400, 'viewer must be a string')
    if (asked !== undefined && !askableRunners.includes(asked as RunRunner)) throw new HttpError(400, 'runner must be claude, codex, hermes, or agy')
    if (askedModel !== undefined && typeof askedModel !== 'string') throw new HttpError(400, 'model must be a registry id, a string')
    if (askedKind !== undefined && !startKinds.includes(askedKind as StartKind)) throw new HttpError(400, 'kind must be default, tandem, stack, relevancy, fix, or fixCi')
    if (checkComments !== undefined && typeof checkComments !== 'boolean') throw new HttpError(400, 'checkComments must be true or false')
    if (jump !== undefined && typeof jump !== 'boolean') throw new HttpError(400, 'jump must be true or false')
    // Retry on a degraded review in tandem's failed reviewer names the run it retries, and is a review in tandem
    if (retryOf !== undefined && (!Number.isInteger(retryOf) || (retryOf as number) < 1)) throw new HttpError(400, 'retryOf must be the id of the degraded review in tandem to retry')
    if (retryOf !== undefined && askedKind !== undefined && askedKind !== 'tandem') throw new HttpError(400, 'retryOf is taken only by a review in tandem')
    if (freshSession !== undefined && typeof freshSession !== 'boolean') throw new HttpError(400, 'freshSession must be true or false')
    // the second reviewer a review in tandem's confirmation picked for this run; a Retry keeps the reviewers of the run it retries, so it takes none
    const secondaryAsked = secondaryOf(secondarySent)
    if (secondaryAsked !== null && askedKind !== undefined && askedKind !== 'tandem') throw new HttpError(400, 'secondary is taken only by a review in tandem')
    if (secondaryAsked !== null && retryOf !== undefined) throw new HttpError(400, 'secondary is not taken by a Retry, which runs the missing reviewer on the model it first ran on')
    if (standingSent !== undefined && typeof standingSent !== 'string') throw new HttpError(400, 'standingInstructions must be a string')
    if (box !== undefined && typeof box !== 'string') throw new HttpError(400, 'extraInstructions must be a string')
    const boxProblem = box === undefined ? null : extraInstructionsProblem(box as string)
    if (boxProblem !== null) throw new HttpError(400, `extraInstructions ${boxProblem}`)
    const handed = fixPromptOf(fixPrompt)
    if (askedKind === 'fix' && isRegistryRunner(asked)) throw new HttpError(400, pushRunnerText('Fix session'))
    if (askedKind === 'fixCi' && isRegistryRunner(asked)) throw new HttpError(400, pushRunnerText('Fix CI'))
    const config = effective()
    // the repository the viewer confirmed must still be the one in effect: a run posts or pushes on GitHub, and a PR number means another PR in another repository
    if (confirmedRepo !== config.repo) throw new HttpError(409, `the repository is now ${config.repo}, not ${confirmedRepo}; the confirmation was for ${confirmedRepo}, so nothing was started`)
    staleViewer(confirmed, config.viewer)
    const cached = cache.readView(config.repo)
    const row = cached.open.find((entry) => entry.number === number)
    if (row === undefined) throw new HttpError(422, `#${number} is not an open PR in ${config.repo} that Pit View has fetched`)
    // the stack is GitHub's marker on the cached PR; a base branch that is another PR's never makes one
    const stack = markedStack(row.pr)
    // a Fix session's offer reads the PR's runs, the latest finished self-review among them
    const runs = cache.runsFor(config.repo, number)
    // a start that names no kind is the first one offered, the tandem review, on whatever runner it names
    const offered = startOptions(row.pr, config, stack, false, null, runs)
    const kind = (askedKind ?? offered[0]?.kind ?? 'default') as StartKind
    const refusal = notOffered(kind, row.pr, config, stack, runs)
    if (refusal !== null) throw new HttpError(422, refusal)
    const option = offered.find((candidate) => candidate.kind === kind)
    if (option === undefined) throw new HttpError(422, `${kind} is not offered for #${number}`)
    // the comments check rides on a Self-review alone: the option carries the args it runs with, and no other start has them
    const args = checkComments === true ? option.checkCommentsArgs : option.args
    if (args === undefined) throw new HttpError(422, `Check the latest comments is offered only on a Self-review of your own PR, and this start of #${number} is not one`)
    // the choice of a fresh session rides on the starts that continue a session: a review-pr start, whose re-review resumes one, and a Fix session, which follows the context rule
    if (freshSession === true && option.command !== 'review-pr' && kind !== 'fix') throw new HttpError(422, `Start in a fresh session is offered only on a review, a re-review, a self-review, a tandem review of one PR, or a Fix session, and this start of #${number} is not one`)
    // standing and special instructions ride on a review's start of a human-authored PR alone, as the option says, so a Fix session or a Dependabot review takes neither
    if ((standingSent !== undefined || box !== undefined) && option.extraInstructions === undefined) throw new HttpError(422, `Standing and special instructions are offered only on a review, a re-review, a self-review, a tandem review, or a stack review of a human-authored PR, and this start of #${number} is not one`)
    // a manual start runs under the standing instructions its confirmation showed and did not omit, and only while they are still the ones in effect, so the run never takes standing instructions the viewer did not see. No field, or an empty one, is a start without them: its confirmation showed none, or the viewer omitted them
    const standing = standingSent === undefined ? '' : normalizeExtraInstructions(standingSent as string)
    if (standing !== '' && standing !== config.extraReviewInstructions) {
      throw new HttpError(409, `the standing instructions changed after this confirmation of #${number} opened; nothing was started. Open the confirmation again to see the current ones`)
    }
    // the relevancy check's prompt rides on a Fix session alone, and only as the check that is latest now wrote it: the text the confirmation showed must still be that prompt, so the run never takes a prompt the viewer did not see
    if (handed !== null && kind !== 'fix') throw new HttpError(422, `The relevancy check's prompt is taken only by a Fix session, and this start of #${number} is not one`)
    if (kind === 'fix' && handed === null) {
      const needs = fixNeedsPrompt(row.pr, runs)
      if (needs !== null) throw new HttpError(422, needs)
    }
    const current = handed === null ? null : relevancyPromptOf(row.pr, runs)
    if (handed !== null && (current === null || current.runId !== handed.runId || current.text !== normalizeExtraInstructions(handed.text))) {
      throw new HttpError(409, `the relevancy check's prompt for #${number} is no longer the one you saw; nothing was started. Open the drawer again to see the current one`)
    }
    const extra = current !== null
      ? { text: current.text, source: 'relevancy' as const }
      : option.extraInstructions === undefined ? null : reviewInstructions(standing, (box as string | undefined) ?? '')
    // a start that reads a slot takes its model from a per-run override, the slot, or the fallback in the agent settings, decided now against the profile's .env as it is now; a review in tandem chooses its primary that way, on any runner, and its secondary from the pick its confirmation sent, or the review pair's secondary without one. Every other start keeps the agent settings and names a model only for hermes, as before
    const slot = slotOfStart(option.command)
    const tandem = isTandemRun(args)
    let choice: StartChoice | null = null
    let secondary: SecondaryChoice | null = null
    if (slot !== null) {
      const hermes = await readHermes()
      const available = await readRunners().catch(() => runnersNow)
      // a non-tandem review-pr start without freshSession resumes its earlier session on that session's runner, so check that runner's availability rather than the confirmation's non-resumed runner
      const resumed = !tandem && freshSession !== true
        ? startOptions(row.pr, config, stack, false, null, runs, false, hermes).find((candidate) => candidate.kind === kind)?.resumable
        : undefined
      try {
        if (resumed !== undefined) {
          const blocked = available[resumed.runner]
          if (blocked !== undefined) throw new LaunchError('runnerUnavailable', `${blocked}. Nothing was started`)
        }
        choice = chooseStartModel(config, slot, { ...(asked === undefined ? {} : { runner: asked as RunRunner }), ...(askedModel === undefined ? {} : { model: askedModel as string }) }, hermes, resumed !== undefined ? undefined : available)
        if (tandem) {
          secondary = secondaryAsked === null ? tandemSecondaryOf(config) : chooseTandemSecondary(config, secondaryAsked, hermes, available)
          if (secondaryAsked === null) {
            const blocked = available[secondary.runner]
            if (blocked !== undefined) throw new LaunchError('runnerUnavailable', `${blocked}. Nothing was started`)
            if (secondary.runner === 'hermes' && !hermes.available) throw new LaunchError('hermesModel', `${hermes.reason ?? 'Hermes is unavailable'}. Nothing was started`)
          }
        }
      } catch (error) {
        launchFailure(error)
      }
    }
    if (secondaryAsked !== null && secondary === null) throw new HttpError(422, `A secondary reviewer is picked only on a review in tandem, and this start of #${number} is not one`)
    // a Fix session that names no runner leaves it to the context rule, and a CI fix takes the first provider that can run. A review in tandem's row runs on its consolidator's runner, so its resume command opens the consolidator's session, and its choice carries the first reviewer's runner
    const consolidator = tandem ? resolveModels(config.models).slots.consolidator : null
    const runner = consolidator?.runner ?? choice?.runner ?? asked as RunRunner | undefined
    // a slot start names its hermes or agy model by registry id, as every hermes or agy start does, and passes a Claude or Codex model through its choice; a review in tandem names every model in its choice and its slots
    const model = tandem ? undefined : choice === null ? askedModel as string | undefined : isRegistryRunner(choice.runner) ? choice.id ?? undefined : undefined
    try {
      const request = withExtraInstructions({
        repo: config.repo,
        number,
        command: option.command,
        args,
        label: option.label,
        ...(runner === undefined ? {} : { runner }),
        ...(model === undefined ? {} : { model }),
        ...(choice === null ? {} : { choice: { source: choice.source, notice: choice.notice, id: choice.id, provider: choice.provider, model: choice.model, ...(secondary === null ? {} : { secondary, runner: choice.runner }) } }),
        // the commit every reviewer of a review in tandem pins: the PR's head as Pit View last fetched it
        ...(tandem ? { head: row.pr.headRefOid } : {}),
        ...(tandem && retryOf !== undefined ? { retryOf: retryOf as number } : {}),
        // the launcher reads its own answer again as it decides the start, so a jump whose start would no longer wait is the ordinary start, and one on a Fix session is refused
        ...(jump === true ? { jump: true } : {}),
        // the owner's choice to start fresh, which the launcher reads as it plans the session; a review-pr start without it resumes the PR's latest review session when it can
        ...(freshSession === true && kind !== 'fix' ? { freshSession: true } : {}),
      }, extra)
      if (kind === 'fixCi') {
        const runner = await providerFor(option.command, providers.find((name) => name === asked))
        return json(res, 200, runView(await startOnPr({ ...request, number, runner }, { headSha: row.pr.headRefOid, base: row.pr.baseRefName })))
      }
      if (kind === 'fix') return answerDelivered(res, await deliverTo({ request: { ...request, number }, headSha: row.pr.headRefOid, base: row.pr.baseRefName, fresh: freshSession === true }))
      json(res, 200, runView(await launcher.start(request)))
    } catch (error) {
      launchFailure(error)
    }
  }

  // a post the dashboard made is on its run or its sweep first; the stored report's copy of it follows, and a failure there is logged and changes nothing about the post
  const recordStoredPost = (write: () => void): void => {
    try {
      write()
    } catch (error) {
      log(`reports: cannot record a post on the stored report: ${messageOf(error)}`)
    }
  }

  const actions = createActions({
    cache,
    posts,
    gh,
    ...(options.postDeadlines === undefined ? {} : { postDeadlines: options.postDeadlines }),
    ...(options.postFiles === undefined ? {} : { postFiles: options.postFiles }),
    config: effective,
    refreshPr: (repo, number) => poller.refreshPrAfterWrite(repo, number),
    startUpdate: async (number, { repo, headSha, base, action, freshSession, runner }) => {
      const delivered = await deliverTo({ request: { ...updateRequest(repo, number, headSha, action), number, ...(runner === undefined ? {} : { runner }) }, headSha, base, fresh: freshSession === true })
      return 'waiting' in delivered ? delivered : { run: runView(delivered.run), context: delivered.context }
    },
    startResolveP3: async (repo, number, headSha, base, branch, requests) => runView(await startP3(repo, number, headSha, base, branch, requests)),
    // a run settles before its ingest has read its report, and a sweep's reports are stored by the next cycle's import, so a click that comes first imports the PR's files itself; what that import cannot read is logged, and the report is then not stored
    storedReport: async (repo, number, hash) => {
      const stored = reports.bodyOf(repo, number, hash)
      if (stored !== null) return stored
      const { problems } = await reports.importPr(reportContext(repo), number)
      if (problems.length > 0) log(`reports: the import of PR #${number}'s files before a post was not whole: ${problems.join('; ')}`)
      return reports.bodyOf(repo, number, hash)
    },
    tempFolder: tmpdir(),
    tandemFacts: (run) => reports.runGateFacts(run),
    checkedCopy: (run) => readCheckedCopy(systemTandemFs, resolve(expandHome(run.dir, home))),
    markPost: (id, posting, form, head) => launcher.markPost(id, posting, form, head),
    recordPost: (id, posted, ci) => {
      const run = launcher.recordPost(id, posted, ci)
      recordStoredPost(() => reports.recordRunPost(id, posted))
      return runView(run)
    },
    recordNotPosted: (id, reason, note, ci) => {
      launcher.recordNotPosted(id, reason, note, ci)
      recordStoredPost(() => reports.recordRunNotPosted(id, reason))
    },
    // a post a refresh found on GitHub is recorded on the stored report as a post from Pit View is
    clearRunMark: (id, by, posted, heads) => {
      const run = launcher.clearMark(id, by, posted, heads)
      if (posted !== undefined) recordStoredPost(() => reports.recordRunPost(id, posted))
      return runView(run)
    },
    // the mark goes into memory too, unannounced as a run's is, so the sweep's next view shows a post that may have landed
    markSweepPost: (id, number, posting) => {
      sweepLauncher.markRowPost(id, number, posting)
      const sweep = cache.getSweep(id)
      if (sweep !== null) sweeps.set(sweep)
    },
    recordSweepPost: (id, number, posted) => {
      const sweep = sweepLauncher.recordRowPost(id, number, posted)
      const hash = sweep.rowReports?.[String(number)]?.hash
      if (hash !== undefined) recordStoredPost(() => reports.recordRowPost(sweep.repo, number, hash, posted))
      return sweepView(sweep)
    },
    log,
  })
  // the fix router: it reads what is above, starts nothing but through the context rule, and takes up here the fixes a stopped server left running
  if (routerStore !== null && deliveries !== null && deliverer !== null) {
    const [delivering, started] = [deliverer, deliveries]
    // until it is up no page can connect, so what it shows is nothing to send
    let routerUp = false
    router = createRouter({
      store: routerStore,
      deliveries: started,
      config: effective,
      onByDefault: options.routerOnByDefault === true,
      clock,
      prs: () => {
        const view = cache.readView(effective().repo)
        return view.lastSuccessAt === null ? null : { defaultBranch: view.defaultBranch, open: view.open.map((row) => ({ pr: row.pr, readAt: row.fetchedAt })) }
      },
      runsFor: (repo, number) => cache.runsFor(repo, number),
      run: (id) => cache.getRun(id),
      retried: (run) => retries.of(run),
      report: (repo, number) => {
        const report = reports.latest(repo, number, ['self'])
        return report === null ? null : { hash: report.bodyHash, reviewed: report.reviewedOid, findings: report.findings, body: report.body }
      },
      busy: (repo, number) => launcher.busy({ repo, number }),
      deliver: (input) => delivering.deliver({ ...input, viewer: effective().viewer }),
      answer: (run, answer, head) => launcher.start(answerRequest(run, answer, head)),
      startNewPr: async ({ repo, number, head, base, branch, requests }) => startP3(repo, number, head, base, branch, requests),
      markReady: async (repo, number) => {
        await actions.run(number, { action: 'markReady', repo })
      },
      refresh: async (repo, number) => (await poller.refreshPr(number, repo)).outcome !== 'failed',
      watch: (run, settings) => watchFix({
        launcher,
        run: (id) => cache.getRun(id),
        home,
        clock,
        timers,
        cpuTime: options.launch.groupCpuTime === undefined ? async () => null : runCpuTime(options.launch.procs, options.launch.groupCpuTime),
        decide: decider,
        check: decisionCheck,
        log,
      }, run, settings),
      changed: () => poller.routerChanged(!routerUp),
      log,
    })
    await router.recover()
    routerUp = true
  }
  // what recovery settled may be started now
  retries.open()
  // true once the server closes: a build that is settling then leaves its files for the next start
  let buildsClosing = false
  // builds of work items: a session of build-item in a worktree of its own, whose PR then goes to a review and to the router
  if (workStore !== null && work !== null && handoffs !== null) {
    const cpu = options.launch.groupCpuTime
    const fetchFrom = options.dispatch ?? { fetch: noDispatch }
    const client = (dispatchUrl: string): DispatchClient => createDispatchClient({ baseUrl: dispatchUrl, token: dispatchToken, fetch: fetchFrom.fetch })
    startPanel = createStartPanel({
      db: workStore.db,
      work,
      config: effective,
      client,
      problems: buildersNow,
      buildCommand,
      runners: options.estimateRunners ?? { claude: commandRunner('claude'), codex: commandRunner('codex') },
      readKey,
      clock,
      timeZone: options.timeZone,
      log,
    })
    builds = createBuilds({
      db: workStore.db,
      work,
      handoffs,
      config: effective,
      client,
      git: options.launch.git,
      spawn: options.launch.spawn,
      fs: options.launch.fs,
      kill: options.launch.kill,
      procs: options.launch.procs,
      clock,
      timers,
      timeZone: options.timeZone,
      home,
      stateDir: options.stateDir,
      env: options.launch.env,
      newSessionId: options.launch.newSessionId,
      problems: () => buildersNow(buildCommand, true),
      keys: createBuildKeys({ fs: options.launch.fs, log, home, keyFile: openRouterKeyFile, profile: () => effective().agent.hermesProfile, holder: options.launch.keyHolder, timers, closed: () => buildsClosing }),
      login: () => fetchViewerLogin(gh),
      pr: async (repo, number) => {
        if ((await poller.refreshPr(number, repo)).outcome === 'failed') return null
        const found = cache.readPr(repo, number)?.pr
        return found === undefined ? null : { branch: found.headRefName, head: found.headRefOid, url: found.url }
      },
      review: async (repo, number, since) => {
        const config = effective()
        if (repo !== config.repo) throw new Error(`the repository is now ${config.repo}`)
        return owedReview({
          repo,
          number,
          since,
          now: () => clock.now(),
          runs: () => cache.runsFor(repo, number),
          open: () => cache.readView(repo).open.find((row) => row.number === number)?.pr ?? null,
          refresh: () => poller.refreshPr(number, repo),
          start: async (pr) => startBuildReview(pr, { config, hermes: await readHermes(), available: await readRunners().catch(() => runnersNow) }, (request) => launcher.start(request)),
        })
      },
      cpuTime: cpu === undefined ? async () => null : runCpuTime(options.launch.procs, cpu),
      decide: decider,
      check: decisionCheck,
      log,
      onEnd: () => void queue?.check(),
    })
    // the builds a stopped server left running are watched again, and what was still owed is done
    await builds.recover()
    void builds.retry().catch((error: unknown) => log(`builds: ${messageOf(error)}`))
  }
  // saves the queue's part of the config as it is when its turn comes; null changes nothing
  const changeQueue = async (change: (now: QueueSettings) => QueueSettings | null): Promise<void> => {
    const changed = await inConfigTurn(async () => {
      const next = change(queueSettingsOf(stored))
      if (next !== null) stored = await saveConfig(options.configPath, { ...stored, queue: next })
      return next !== null
    })
    if (changed) queue?.configChanged()
  }
  const turnQueue = async (to: { enabled: false } | { enabled: true, span: QueueSpan }): Promise<void> => changeQueue(({ until: _until, ...rest }) => {
    if (!to.enabled) return { ...rest, enabled: false }
    const until = untilOf(to.span, rest.activeHours, clock.now(), options.timeZone)
    if (to.span === 'window' && until === null) throw new QueueRefused(409, 'its active hours never open; change them in Settings, Work queue')
    return { ...rest, enabled: true, ...(until === null ? {} : { until: iso(until) }) }
  })
  // the work queue: it starts builds of its own accord, so it begins once what a stopped server left running is known
  if (workStore !== null && work !== null && builds !== null) {
    const [items, building] = [work, builds]
    queueStore = openQueueStore({ db: workStore.db, clock })
    queue = createQueue({
      store: queueStore,
      config: effective,
      items: () => items.list().items,
      unread: () => {
        const { state, error } = items.status()
        return state === 'ok' ? null : error ?? 'Dispatch has not been read since Pit View started'
      },
      refresh: async (press) => {
        const { repo } = effective()
        const recent = (): boolean => {
          const at = cache.readView(repo).lastSuccessAt
          return at !== null && clock.now() - Date.parse(at) <= queueFreshMs
        }
        if (cache.runningCycle() !== null || !recent()) {
          if (poller.refresh('autoReview').cycle === null) return false
          await poller.idle()
          if (cache.latestCycle(repo)?.state !== 'finished') return false
          // the cycle's own read of Dispatch, joined
          await items.refresh()
        } else if (press) {
          // the PRs are recent enough, but the owner asks for the list as it is now, which Dispatch answers in one request
          await items.refresh()
        }
        return effective().repo === repo
      },
      running: () => building.running(),
      start: (dispatchId, runner, check) => building.start(dispatchId, { runner }, queueActor, check),
      problems: () => providersNow(buildCommand, true),
      usage: () => usage?.view() ?? null,
      turnOff: (until) => changeQueue((now) => now.enabled && now.until === until ? settledQueue(now, clock.now()) : null),
      clock,
      timers,
      timeZone: options.timeZone,
      log,
      changed: () => poller.queueChanged(),
    })
    // no page can have connected yet, so what they load holds this already
    poller.queueChanged(true)
    void queue.check()
  }
  // the header's switch, saved as Settings saves it
  const setRouterEnabled = async (enabled: boolean): Promise<void> => {
    await inConfigTurn(async () => {
      stored = await saveConfig(options.configPath, { ...stored, router: { ...stored.router, enabled } })
    })
    log(`router: turned ${enabled ? 'on' : 'off'}`)
    poller.routerChanged()
    void router?.check()
  }
  postChecked = (id) => actions.postChecked(id)
  settleMarks = (repo, prs, readStartedMs) => actions.settleMarks(repo, prs, readStartedMs)

  // a direct action on the viewer's own PR (section 9 of DESIGN.md); answers once gh has finished, while the PR's refresh runs on and its row arrives as a patch
  const runAction = async (res: ServerResponse, number: number, body: unknown): Promise<void> => {
    try {
      const result = await actions.run(number, body)
      json(res, 'waiting' in result ? 202 : 200, result)
    } catch (error) {
      // an update's session start was refused by the launcher's own checks, with a run start's statuses
      if (error instanceof LaunchError) launchFailure(error)
      if (!(error instanceof ActionError)) throw error
      json(res, actionStatus[error.code], { error: error.message, ...(error.errorKind === null ? {} : { errorKind: error.errorKind }) })
    }
  }

  const prAction = async (req: IncomingMessage, res: ServerResponse, raw: string): Promise<void> => runAction(res, prNumber(raw), await readJson(req))

  // POST /api/deliver: an update-pr instruction is the Update branch action itself, and a fix-pr one is held to what a Fix session's start is, and to the head and base the caller saw
  const startDelivery = async (res: ServerResponse, { number, instruction, repo, viewer, headSha, base, fresh, runner }: DeliverBody): Promise<void> => {
    if (instruction.command === 'update-pr') return runAction(res, number, { action: 'update', repo, viewer, headSha, base, freshSession: fresh, ...(runner === undefined ? {} : { runner }) })
    const config = effective()
    if (repo !== config.repo) throw new HttpError(409, `the repository is now ${config.repo}, not ${repo}; nothing was started`)
    staleViewer(viewer, config.viewer)
    const row = cache.readView(config.repo).open.find((entry) => entry.number === number)
    if (row === undefined) throw new HttpError(422, `#${number} is not an open PR in ${config.repo} that Pit View has fetched`)
    const runs = cache.runsFor(config.repo, number)
    const refusal = notOffered('fix', row.pr, config, markedStack(row.pr), runs) ?? fixNeedsPrompt(row.pr, runs)
    if (refusal !== null) throw new HttpError(422, refusal)
    if (headSha !== row.pr.headRefOid.toLowerCase() || base !== row.pr.baseRefName) throw new HttpError(409, `#${number} changed since you saw it (${base !== row.pr.baseRefName ? `it now targets ${row.pr.baseRefName}, not ${base}` : 'it has new commits'}); nothing was started`)
    try {
      answerDelivered(res, await deliverTo({ request: { repo, number, command: 'fix-pr', args: instruction.args, label: 'Fix session', ...(runner === undefined ? {} : { runner }) }, headSha, base, fresh }))
    } catch (error) {
      launchFailure(error)
    }
  }

  const reportsFolder = (): string => expandHome(effective().reportsDir, home)

  const reportFolder = openReportFolder()

  // what the cache knows of a PR a report is about, read once per PR for one answer: an open row, a PR of the closed search, or one the cache still holds after it left both
  const entryPrs = (repo: string): (number: number) => EntryPr => {
    const config = effective()
    const view = cache.readView(repo)
    const open = new Map(view.open.map((row) => [row.number, row.pr]))
    const closed = new Map((view.closed?.result.prs ?? []).map((pr) => [pr.number, pr]))
    const known = new Map<number, EntryPr>()
    return (number) => {
      const before = known.get(number)
      if (before !== undefined) return before
      const row = open.get(number)
      const gone = row === undefined ? closed.get(number) : undefined
      const held = row === undefined ? cache.readPr(repo, number) : null
      const pr = row ?? gone ?? held?.pr
      const found: EntryPr = pr === undefined
        ? { title: null, state: 'unknown', closedAt: null, headOid: null, own: false }
        : { title: pr.title, state: row !== undefined ? 'open' : gone !== undefined ? 'closed' : held?.state ?? 'unknown', closedAt: gone?.closedAt ?? null, headOid: row?.headRefOid ?? held?.headOid ?? null, own: isMine(pr, config) }
      known.set(number, found)
      return found
    }
  }

  // a PR's reports (section 3 of DESIGN.md, HTTP API): what is stored, what is in the reports folder and not stored yet, and the viewer's own posts as the cache has them, newest first. A read of the folder, the table, and the cache: nothing is imported, and GitHub is never asked. The folder is listed first, so a file imported meanwhile is its row and never both
  const listReportsFor = async (res: ServerResponse, raw: string): Promise<void> => {
    const number = prNumber(raw)
    const { repo, viewer } = effective()
    await ingested(repo, number)
    // the report of the stack GitHub marks the PR as part of is listed on every open layer, by the top layer's number
    const files = await reportFolder.list(reportsFolder(), number, stackReportTop(cache.readView(repo).open.map((row) => row.pr), number))
    const pr = entryPrs(repo)
    const held = cache.readPr(repo, number)
    const posts = held === null ? [] : viewerPosts(held.pr, viewer).posts
    json(res, 200, newestFirst([...reportEntries(reports.summaries(repo, number), files, pr), ...githubEntries(posts, number, pr)]))
  }

  // the Reports page's list (section 14 of DESIGN.md, The Reports page): every stored report of the repository in effect and every file not stored yet, narrowed by the query and one page at a time
  const listReportsPage = async (res: ServerResponse, url: URL): Promise<void> => {
    const filters = reportFiltersOf(url.searchParams)
    if ('error' in filters) throw new HttpError(400, filters.error)
    const { repo } = effective()
    await ingested(repo)
    const files = await reportFolder.list(reportsFolder())
    json(res, 200, reportPage(repo, reportEntries(reports.summaries(repo), files, entryPrs(repo)), filters))
  }

  // a PR's latest stored report, for an agent that fixes its findings (section 3 of DESIGN.md, HTTP API): the PR's files in the reports folder are imported first, the same import a refresh cycle makes, so a report written a moment ago is found; when that import fails or is not whole (a folder that cannot be listed, a file of the PR that cannot be read or is too large), the answer is the table's, and importProblem says why. Nothing else is written, and GitHub is never asked
  const serveLatestReport = async (res: ServerResponse, url: URL, raw: string): Promise<void> => {
    const number = prNumber(raw)
    const asked = url.searchParams.getAll('kind')
    if (asked.length > 1 || (asked.length === 1 && !latestKinds.includes(asked[0] as ReportKind))) throw new HttpError(400, 'kind must be review, self, or fix, given once')
    const kinds: readonly ReportKind[] = asked.length === 1 ? [asked[0] as ReportKind] : ['review', 'self']
    const { repo } = effective()
    let importProblem: string | null = null
    try {
      const { problems } = await reports.importPr(reportContext(repo), number)
      if (problems.length > 0) importProblem = problems.join('; ')
    } catch (error) {
      importProblem = messageOf(error)
    }
    if (importProblem !== null) log(`reports: the import of PR #${number}'s files from ${effective().reportsDir} was not whole: ${importProblem}`)
    const report = reports.latest(repo, number, kinds)
    if (report === null) throw new HttpError(404, `PR #${number} has no stored ${kinds.map((kind) => kind === 'self' ? 'self-review' : kind).join(' or ')} report${importProblem === null ? '' : `; the reports folder could not be imported first: ${importProblem}`}`)
    const head = cache.readPr(repo, number)?.headOid ?? null
    const reviewed = report.reviewedOid?.toLowerCase() ?? null
    json(res, 200, {
      id: report.id,
      repo: report.repo,
      prNumber: report.prNumber,
      kind: report.kind,
      verdict: report.verdict,
      reviewedCommit: report.reviewedOid,
      isCurrentHead: head === null || reviewed === null || reviewed === '' ? null : head.toLowerCase().startsWith(reviewed),
      createdAt: report.createdAt,
      posted: report.postedForm === null ? null : { form: report.postedForm, url: report.postedUrl, at: report.postedAt },
      notPostedReason: report.notPostedReason,
      findings: report.findings,
      body: report.body,
      importProblem,
    })
  }

  // what the cache last held of one PR, for the read-only drawer on a Closed row: a read of the cache alone, which asks GitHub nothing. null when the cache holds nothing of it. The cached default branch lets the merge state read the PR's base as its open row did
  const serveLast = (res: ServerResponse, raw: string): void => {
    const config = effective()
    const held = cache.readPr(config.repo, prNumber(raw))
    json(res, 200, { last: held === null ? null : deriveLastReadings(held.pr, held.lastSeenAt, config, cache.readView(config.repo).defaultBranch) })
  }

  // the Closed section's own dates (section 3 of DESIGN.md, HTTP API): from and to are YYYY-MM-DD, either empty for no bound. A range the cached closed search covers is answered from it, asking GitHub nothing; any other is one search, stored nowhere
  const serveClosed = async (res: ServerResponse, url: URL): Promise<void> => {
    const config = effective()
    const fromDay = url.searchParams.get('from') ?? ''
    const toDay = url.searchParams.get('to') ?? ''
    for (const day of [fromDay, toDay]) {
      if (day !== '' && parseDayKey(day) === null) throw new HttpError(400, 'from and to are dates written YYYY-MM-DD, or empty for no bound')
    }
    if (fromDay !== '' && toDay !== '' && fromDay > toDay) throw new HttpError(400, 'from is after to')
    const days = { todayStartsAt: config.todayStartsAt, timeZone: options.timeZone }
    const range = dayRange(fromDay, toDay, clock, days)
    const start = range.from === '' ? null : Date.parse(range.from)
    const end = Date.parse(range.to)
    const inRange = (closedAt: string): boolean => (start === null || Date.parse(closedAt) >= start) && Date.parse(closedAt) < end
    const answer = (prs: readonly RawClosedPr[], total: number, source: ClosedAnswer['source'], fetchedAt: string): void => {
      const rows = prs.filter((pr) => inRange(pr.closedAt)).map((pr) => deriveClosedRow(pr, config)).sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt))
      json(res, 200, { repo: config.repo, range: { ...range, rows }, total: Math.max(total, rows.length), limited: total > prs.length, source, fetchedAt } satisfies ClosedAnswer)
    }
    // the cached search answers a range it covers whole, or one that begins inside it while it is the current day's search, which the view's Today shows as it is too; an older search knows nothing of what closed after it, so it answers only what ended before it was made
    const cached = cache.readView(config.repo).closed
    const current = cached !== null && Date.parse(cached.result.from) >= Date.parse(closedSearchWindow(clock, days).from)
    // a search GitHub cut short at its 1000-result limit cannot say what it left out, so it answers nothing
    const whole = cached !== null && !closedSearchLimited(cached.result)
    if (cached !== null && whole && start !== null && start >= Date.parse(cached.result.from) && (current || end <= Date.parse(cached.result.to))) {
      const prs = cached.result.prs.filter((pr) => inRange(pr.closedAt))
      answer(prs, prs.length, 'cache', cached.fetchedAt)
      return
    }
    if (start !== null && start >= end) {
      answer([], 0, 'none', iso(clock.now()))
      return
    }
    try {
      const found = await fetchClosedRange(gh, config.repo, range.from, range.to, { pageSize: options.pageSize })
      answer(found.prs, found.total, 'github', iso(clock.now()))
    } catch (error) {
      if (error instanceof GhError) throw new HttpError(502, `GitHub's search failed: ${error.message}`)
      throw error
    }
  }

  // one report as rendered HTML and as raw Markdown; never anything outside reportsDir
  const serveReport = async (res: ServerResponse, encoded: string): Promise<void> => {
    let name: string
    try {
      name = decodeURIComponent(encoded)
    } catch {
      throw new HttpError(400, 'bad report name')
    }
    try {
      const report = await readReport(reportsFolder(), name)
      json(res, 200, { name: report.name, modifiedAt: report.modifiedAt, html: renderMarkdown(report.raw), raw: report.raw })
    } catch (error) {
      if (error instanceof ReportReadError) throw new HttpError(reportStatus[error.code], error.message)
      throw error
    }
  }

  // one stored report of the repository in effect, answered as serveReport answers a file; its text is the table's, so a file deleted or written over since changes nothing
  const serveStoredReport = (res: ServerResponse, raw: string): void => {
    if (!/^[1-9]\d{0,14}$/.test(raw)) throw new HttpError(400, 'the stored report id must be a positive integer')
    const report = reports.byId(effective().repo, Number(raw))
    if (report === null) throw new HttpError(404, `no stored report ${raw}`)
    const name = report.fileName ?? `${report.kind === 'fix' ? 'FIX' : 'PR'}-${report.prNumber}.md`
    const modifiedAt = report.fileMtime !== null && report.fileMtime > report.createdAt ? report.fileMtime : report.createdAt
    json(res, 200, { name, modifiedAt, html: renderMarkdown(report.body), raw: report.body })
  }

  // the Dependabot sweep (section 8 of DESIGN.md, Sweeps): the repository's sweep, started with the same token, Host, Origin, and content-type rules as a run; the body may name the runner, the repository, and the viewer, the last two as the confirmation showed them, and nothing else
  const startSweep = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const usage = 'send { "runner": "claude" | "codex" | "hermes" | "agy", "model": "a registry id of that runner", "repo": "owner/name", "viewer": "login" } or no body'
    const length = Number(req.headers['content-length'] ?? 0)
    const body = length > 0 || req.headers['transfer-encoding'] !== undefined ? await readJson(req) : {}
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, usage)
    const { runner: asked, model: askedModel, repo: confirmed, viewer: confirmedViewer, ...rest } = body as Record<string, unknown>
    if (Object.keys(rest).length > 0) throw new HttpError(400, `unknown field ${Object.keys(rest)[0]}; ${usage}`)
    if (asked !== undefined && !askableRunners.includes(asked as RunRunner)) throw new HttpError(400, 'runner must be claude, codex, hermes, or agy')
    if (askedModel !== undefined && typeof askedModel !== 'string') throw new HttpError(400, 'model must be a registry id, a string')
    if (confirmed !== undefined && typeof confirmed !== 'string') throw new HttpError(400, 'repo must be a string')
    if (confirmedViewer !== undefined && typeof confirmedViewer !== 'string') throw new HttpError(400, 'viewer must be a string')
    const { repo, viewer } = effective()
    // the repository the viewer confirmed must still be the one in effect: a sweep posts on GitHub, so it never starts for another
    if (confirmed !== undefined && confirmed !== repo) throw new HttpError(409, `the repository is now ${repo}, not ${confirmed}; the confirmation was for ${confirmed}, so nothing was started`)
    staleViewer(confirmedViewer, viewer)
    // a sweep the owner starts reads the sweep slot as a review start reads its own: a per-run override, the slot, or the fallback in the agent settings, decided against the profile's .env as it is now. A sweep the scheduler starts never comes through here and reads none
    try {
      const choice = chooseStartModel(effective(), 'sweep', { ...(asked === undefined ? {} : { runner: asked as RunRunner }), ...(askedModel === undefined ? {} : { model: askedModel as string }) }, await readHermes())
      json(res, 200, sweepView(await sweepLauncher.start({
        ...sweepRequest(repo, choice.runner),
        ...(isRegistryRunner(choice.runner) && choice.id !== null ? { model: choice.id } : {}),
        choice: { source: choice.source, notice: choice.notice, id: choice.id, provider: choice.provider, model: choice.model },
      })))
    } catch (error) {
      launchFailure(error)
    }
  }

  // identical to a run's stop; a sweep has ids of its own, so it has a path of its own
  const stopSweep = async (req: IncomingMessage, res: ServerResponse, raw: string): Promise<void> => {
    if (!/^[1-9]\d{0,9}$/.test(raw)) throw new HttpError(400, 'the sweep id must be a positive integer')
    await noBody(req)
    try {
      json(res, 200, sweepView(sweepLauncher.stop(Number(raw))))
    } catch (error) {
      launchFailure(error)
    }
  }

  const stopRun = async (req: IncomingMessage, res: ServerResponse, raw: string): Promise<void> => {
    if (!/^[1-9]\d{0,9}$/.test(raw)) throw new HttpError(400, 'the run id must be a positive integer')
    await noBody(req)
    try {
      json(res, 200, launcher.stop(Number(raw)))
    } catch (error) {
      launchFailure(error)
    }
  }

  // the owner's re-read of a failed or waiting run (section 8 of DESIGN.md, Re-reading a result): it replaces a recorded failure, so it carries what its confirmation showed, like a write, and the server refuses with 409 and reads nothing when any of it differs from what is in effect now
  const rereadRun = async (req: IncomingMessage, res: ServerResponse, raw: string): Promise<void> => {
    if (!/^[1-9]\d{0,9}$/.test(raw)) throw new HttpError(400, 'the run id must be a positive integer')
    const usage = 'send { "repo": "owner/name", "viewer": "login", "number": 106, "headSha": "<full head SHA shown>", "base": "<base branch shown>" }, all five as the confirmation showed them'
    const body = await readJson(req)
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, usage)
    const { repo: confirmedRepo, viewer: confirmedViewer, number, headSha, base, ...rest } = body as Record<string, unknown>
    if (Object.keys(rest).length > 0) throw new HttpError(400, `unknown field ${Object.keys(rest)[0]}; ${usage}`)
    if (typeof confirmedRepo !== 'string' || typeof confirmedViewer !== 'string' || typeof base !== 'string' || base === '' || typeof headSha !== 'string' || !/^[0-9a-f]{40}$/i.test(headSha) ||
      typeof number !== 'number' || !Number.isInteger(number) || number < 1) throw new HttpError(400, usage)
    const config = effective()
    if (confirmedRepo !== config.repo) throw new HttpError(409, `the repository is now ${config.repo}, not ${confirmedRepo}; the confirmation was for ${confirmedRepo}, so nothing was read`)
    staleViewer(confirmedViewer, config.viewer)
    const id = Number(raw)
    const run = cache.getRun(id)
    if (run === null) throw new HttpError(404, `run ${id} does not exist`)
    if (run.repo !== config.repo || run.number !== number) throw new HttpError(409, `run ${id} is not a run of #${number} in ${config.repo}; the confirmation was for #${number}, so nothing was read`)
    const row = cache.readView(config.repo).open.find((entry) => entry.number === number)
    if (row === undefined) throw new HttpError(409, `#${number} is not an open PR in ${config.repo} that Pit View has fetched, so what the confirmation showed no longer holds; nothing was read`)
    if (row.pr.baseRefName !== base || row.pr.headRefOid.toLowerCase() !== headSha.toLowerCase()) {
      throw new HttpError(409, `#${number} changed since you saw it (${row.pr.baseRefName !== base ? `it now targets ${row.pr.baseRefName}, not ${base}` : 'it has new commits'}); nothing was read. Reload its confirmation to see the current state`)
    }
    try {
      json(res, 200, runView(await launcher.reread(id)))
    } catch (error) {
      launchFailure(error)
    }
  }

  // Post it (section 8 of DESIGN.md, Launching runs, Blocked post): a GitHub write, so it takes a direct action's Origin and token, and what its confirmation showed comes back whole
  const postRun = async (req: IncomingMessage, res: ServerResponse, raw: string): Promise<void> => {
    if (!/^[1-9]\d{0,9}$/.test(raw)) throw new HttpError(400, 'the run id must be a positive integer')
    const body = await readJson(req)
    try {
      json(res, 200, await actions.post(Number(raw), body))
    } catch (error) {
      if (!(error instanceof ActionError)) throw error
      json(res, actionStatus[error.code], { error: error.message, ...(error.errorKind === null ? {} : { errorKind: error.errorKind }), ...(error.detail ?? {}) })
    }
  }

  // Clear mark (section 8 of DESIGN.md, Launching runs, Clearing the mark): no GitHub write, but it makes a report postable again, so it takes a direct action's Origin and token, and what its confirmation showed comes back whole
  const clearRunMark = async (req: IncomingMessage, res: ServerResponse, raw: string): Promise<void> => {
    if (!/^[1-9]\d{0,9}$/.test(raw)) throw new HttpError(400, 'the run id must be a positive integer')
    const body = await readJson(req)
    try {
      json(res, 200, actions.clearMark(Number(raw), body))
    } catch (error) {
      if (!(error instanceof ActionError)) throw error
      json(res, actionStatus[error.code], { error: error.message })
    }
  }

  // the post button on a sweep row (section 10 of DESIGN.md, Posting): a GitHub write, so it takes a direct action's Origin and token, and what its confirmation showed comes back whole
  const postSweep = async (req: IncomingMessage, res: ServerResponse, raw: string): Promise<void> => {
    if (!/^[1-9]\d{0,9}$/.test(raw)) throw new HttpError(400, 'the sweep id must be a positive integer')
    const body = await readJson(req)
    try {
      json(res, 200, await actions.postSweep(Number(raw), body))
    } catch (error) {
      if (!(error instanceof ActionError)) throw error
      json(res, actionStatus[error.code], { error: error.message, ...(error.errorKind === null ? {} : { errorKind: error.errorKind }), ...(error.detail ?? {}) })
    }
  }

  // a save can turn on auto-review or its posting, so it takes a direct action's Origin and token (section 10 of DESIGN.md, In the UI)
  // whether each copy of the OpenRouter key is set, whether the two agree, and what is wrong with a file that cannot be used: never a key and never any part of a file's contents. Read only; Pit View writes neither file
  const keyView = async (): Promise<OpenRouterStatus> => {
    const envFile = profileEnvPath(home, effective().agent.hermesProfile ?? defaultHermesProfile)
    const [file, env] = await Promise.all([readOpenRouterKey(openRouterKeyFile, tildePath(openRouterKeyFile, home)), readProfileEnvKey(envFile, tildePath(envFile, home))])
    return keyStatus(file, env)
  }

  const putConfig = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = await readJson(req)
    let saved: Config
    let before = effective()
    try {
      const checked = validateConfig(body)
      // a save refuses what a read tolerates: Concurrent auto-reviews above the review cap
      const over = autoConcurrencyProblem(checked)
      if (over !== null) throw new ConfigError(over)
      // and a registry entry with a bad id, runner, provider, or model slug, or a credential-like field, which only the raw request still carries: validateConfig has already dropped it from the clean copy
      const unsound = modelsSaveProblem((body as { models?: unknown }).models)
      if (unsound !== null) throw new ConfigError(unsound)
      saved = await inConfigTurn(async () => {
        // a page that was loaded while the queue was on for a while must not turn it on again once that has ended
        if (checked.queue !== undefined) checked.queue = settledQueue(checked.queue, clock.now())
        const written = await saveConfig(options.configPath, checked)
        before = effective()
        stored = written
        // the lookup below can leave the viewer unresolved for as long as it takes, and can end on the login the viewer had before, so the change is noted before it
        poller.identityChanged()
        return written
      })
    } catch (error) {
      if (error instanceof ConfigError) return json(res, 400, { error: error.message })
      throw error
    }
    // a save may name another Hermes profile; the cells follow once its .env is read
    void readHermes().catch((error: unknown) => log(`hermes: cannot read the profile: ${messageOf(error)}`))
    if (stored.viewer === '' && ghLogin === '') ghLogin = await localLogin(runner)
    // a new viewer ends every session through the proxy, and a change back does not bring them back
    if (before.viewer.toLowerCase() !== effective().viewer.toLowerCase()) {
      // the save stands whether or not a new key could be written: the viewer is the owner's to change, and when the key is not written the proxied host stays closed, across a restart too, with the reason logged and shown there
      await signIn.rotate('the viewer changed')
      await recheckStreams()
    }
    await poller.configChanged(before)
    // new work settings are read at once rather than at the next cycle
    if (work !== null && JSON.stringify(before.work) !== JSON.stringify(effective().work)) {
      work.configChanged()
      void work.refresh()
    }
    // a raised cap on concurrent reviews starts what waits, and a review or a sweep queued for another repository or viewer fails now rather than later
    launcher.drain()
    scheduler.configChanged()
    research?.configChanged()
    void router?.check()
    queue?.configChanged()
    json(res, 200, saved)
  }

  // Run now: one tick at once, inside or outside active hours, as long as auto-review is on; its checks still apply, and what it did reads from the tick's row
  const runNow = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    await noBody(req)
    const answer = scheduler.runNow()
    if (answer === null) throw new HttpError(409, 'auto-review is off; turn it on in Settings first')
    json(res, 200, answer)
  }

  // logins seen in cached PRs (authors and reviewers) that config.people does not list; the
  // viewer always shows as You, so is never suggested
  const suggestions = (): { login: string, avatarUrl: string, count: number }[] => {
    const config = effective()
    const listed = new Set([...config.people.map((person) => person.login.toLowerCase()), config.viewer.toLowerCase()])
    const seen = new Map<string, { login: string, avatarUrl: string, count: number }>()
    const add = (login: string | null | undefined, avatarUrl: string | null | undefined): void => {
      if (login == null || login === '' || listed.has(login.toLowerCase())) return
      const key = login.toLowerCase()
      const entry = seen.get(key) ?? { login, avatarUrl: avatarUrl ?? `https://github.com/${encodeURIComponent(login)}.png`, count: 0 }
      if (avatarUrl != null) entry.avatarUrl = avatarUrl
      entry.count += 1
      seen.set(key, entry)
    }
    const cached = cache.readView(config.repo)
    for (const { pr } of cached.open) {
      const logins = new Map<string, string | null>([[pr.author?.login ?? '', pr.author?.avatarUrl ?? null]])
      for (const review of latestReviewsOf(pr)) {
        if (review.author !== null && !logins.has(review.author.login)) logins.set(review.author.login, null)
      }
      for (const { requestedReviewer } of pr.reviewRequests.nodes) {
        if (requestedReviewer !== null && requestedReviewer.__typename !== 'Team' && !logins.has(requestedReviewer.login)) logins.set(requestedReviewer.login, null)
      }
      for (const [login, avatarUrl] of logins) add(login, avatarUrl)
    }
    for (const pr of cached.closed?.result.prs ?? []) add(pr.author?.login, pr.author?.avatarUrl)
    return [...seen.values()].sort((a, b) => b.count - a.count || a.login.localeCompare(b.login))
  }

  // a person's local avatar image, read from the configured path under ~ and nowhere else
  const avatar = async (res: ServerResponse, encoded: string): Promise<void> => {
    let login: string
    try {
      login = decodeURIComponent(encoded)
    } catch {
      throw new HttpError(400, 'bad login')
    }
    const person = effective().people.find((entry) => entry.login.toLowerCase() === login.toLowerCase())
    if (person === undefined || !person.avatar.startsWith('~/')) throw new HttpError(404, 'no local avatar for this login')
    const root = resolve(home)
    const file = resolve(expandHome(person.avatar, home))
    const type = avatarTypes[extname(file).toLowerCase()]
    if (!file.startsWith(`${root}${sep}`) || type === undefined) throw new HttpError(404, 'the avatar must be a PNG, JPEG, GIF, WebP or AVIF image under ~')
    let data: Buffer
    try {
      data = await readFile(file)
    } catch (error) {
      if (isMissing(error)) throw new HttpError(404, 'avatar file not found')
      throw error
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' })
    res.end(data)
  }

  // public/*.ts goes out as JavaScript through type stripping, kept per file until it changes
  const stripped = new Map<string, { mtimeMs: number, code: string }>()

  const serveStatic = async (res: ServerResponse, pathname: string, signedIn: string | null): Promise<void> => {
    let decoded: string
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      throw new HttpError(400, 'bad path')
    }
    const segments = (decoded.endsWith('/') ? `${decoded}index.html` : decoded).split('/').filter((segment) => segment !== '')
    // dot segments cover both hidden files and ..
    if (segments.some((segment) => segment.startsWith('.') || segment.includes('\\') || segment.includes('\0'))) throw new HttpError(404, 'not found')
    const file = join(publicDir, ...segments)
    if (!file.startsWith(`${publicDir}${sep}`)) throw new HttpError(404, 'not found')
    let info: Stats
    try {
      info = await stat(file)
    } catch (error) {
      if (isMissing(error)) throw new HttpError(404, 'not found')
      throw error
    }
    if (!info.isFile()) throw new HttpError(404, 'not found')
    const extension = extname(file).toLowerCase()
    let body: Buffer | string
    if (extension === '.html') {
      // through the proxy a page is served only to a session, so the token reaches signed-in pages alone
      const tokened = injectToken(await readFile(file, 'utf8'), token)
      const page = release === null ? tokened : injectMeta(injectMeta(tokened, versionMeta, release.version), releaseKeyMeta, String(release.key))
      body = signedIn === null ? page : injectMeta(page, signedInMeta, signedIn)
    } else if (extension === '.ts') {
      const hit = stripped.get(file)
      if (hit !== undefined && hit.mtimeMs === info.mtimeMs) {
        body = hit.code
      } else {
        const source = await readFile(file, 'utf8')
        try {
          body = stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: `/${segments.join('/')}` })
        } catch (error) {
          throw new HttpError(500, `cannot strip types from ${segments.join('/')}: ${messageOf(error)}`)
        }
        stripped.set(file, { mtimeMs: info.mtimeMs, code: body })
      }
    } else {
      body = await readFile(file)
    }
    res.writeHead(200, {
      'Content-Type': staticTypes[extension] ?? 'application/octet-stream',
      'Content-Length': Buffer.byteLength(body),
      // a page carries this start's token, so a stored copy would be stale after a restart
      'Cache-Control': extension === '.html' ? 'no-store' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    })
    res.end(body)
  }

  // work items (section 13 of DESIGN.md): the page writes as pit-view, a token as its own name
  const actorName = (actor: Actor): string => actor.kind === 'page' ? 'pit-view' : actor.name
  const requireWork = (): Work => {
    if (work === null) throw new HttpError(503, `work items are unavailable: ${workProblem ?? 'no work store'}`)
    return work
  }
  const workId = (raw: string): number => {
    const id = Number(raw)
    if (!/^\d{1,9}$/.test(raw) || id < 1) throw new HttpError(400, `${raw} is not a work item id`)
    return id
  }
  const workAnswer = async (res: ServerResponse, status: number, run: () => unknown): Promise<void> => {
    try {
      json(res, status, await run())
    } catch (error) {
      if (error instanceof WorkError) return json(res, error.status, { error: error.message })
      throw error
    }
  }
  const listWork = async (res: ServerResponse, url: URL): Promise<void> => {
    const stage = url.searchParams.get('stage')
    if (stage !== null && !isStage(stage)) throw new HttpError(400, `stage must be one of done, verify, needsYou, agentsWorking, waitingOnReview, building, blocked, ready, planned`)
    const filters: WorkFilters = {}
    if (stage !== null) filters.stage = stage
    const ticket = url.searchParams.get('ticket')
    if (ticket !== null) filters.ticket = ticket
    const q = url.searchParams.get('q')
    if (q !== null) filters.q = q
    const known = requireWork()
    const all = await sessionsNow()
    const list = known.list(filters)
    json(res, 200, { ...list, items: await withSessions(list.items, all) })
  }
  const showWork = async (res: ServerResponse, raw: string): Promise<void> => {
    const id = workId(raw)
    let found: ReturnType<Work['item']>
    try {
      const known = requireWork()
      const all = await sessionsNow()
      found = known.item(id)
      if (found !== null) found = (await withSessions([found], all))[0] ?? found
    } catch (error) {
      if (error instanceof WorkError) return json(res, error.status, { error: error.message })
      throw error
    }
    if (found === null) throw new HttpError(404, `work item ${id} is not in the work store`)
    json(res, 200, found)
  }

  // a session key as the path carries it, which may escape its colon; a malformed escape names no session
  const decodedKey = (raw: string): string => {
    try {
      return decodeURIComponent(raw)
    } catch {
      return ''
    }
  }
  // a sessions read, or 503 naming why the work store cannot answer
  const sessionsAnswer = async <T>(read: () => Promise<T>): Promise<T> => {
    if (sessions.problem !== null) throw new HttpError(503, sessions.problem)
    return read()
  }
  // the work items as the sessions are linked to them: none while work items are off or unavailable
  const sessionItems = (): ItemLinks[] => {
    if (work === null || work.status().state === 'off') return []
    return work.list().items
  }
  // the repository's sessions after a scan when the last is stale, for the work routes' session lines; none when the work store cannot answer
  const sessionsNow = async () => sessions.problem === null ? (await sessions.list(effective().repo)).sessions : []
  // work items with their owning session and its last line (section 14 of DESIGN.md, The Sessions tab and session lines)
  const withSessions = async <T extends WorkItemView>(items: readonly T[], all: Awaited<ReturnType<typeof sessionsNow>>): Promise<T[]> =>
    Promise.all(items.map(async (item) => ({ ...item, session: await owningSessionOf(all, item, sessionLines) })))
  const runResume = (runId: number): string | null => cache.getRun(runId)?.resume ?? null
  // the title of a PR the cache holds, open or closed, or null for one it holds nothing of; the cache is read once for one answer
  const heldTitles = (): (number: number) => string | null => {
    const facts = entryPrs(effective().repo)
    return (number) => facts(number).title
  }
  // GET /api/sessions: the sessions, each with where it started, its resume command, its work item, its last line, and those of its PRs the cache holds, narrowed by the query's filters and search, and one page of them when a page is asked for. A page that names a held list is cut from it, so activity since moves no row between its pages
  const listSessions = async (res: ServerResponse, url: URL): Promise<void> => {
    const filters = sessionFiltersOf(url.searchParams)
    if ('error' in filters) throw new HttpError(400, filters.error)
    const listed = await sessionsAnswer(() => sessions.list(effective().repo))
    const items = sessionItems()
    // the filters narrow before any last line is read, so a line is read only for a session answered or searched
    const matches = async (): Promise<SessionView[]> => {
      const kept = filterSessions(listed.sessions.map((session) => ({ ...session, workItem: workItemOf(session, items) })), filters, items, clock.now())
      return searchSessions(kept, filters.words ?? [], sessionLines)
    }
    const pageOf = async (asked: number) => {
      const query = heldQueryOf(listed.repo, filters)
      const held = filters.list === undefined ? null : sessionLists.find(filters.list, query)
      const keys = held ?? (await matches()).map((session) => session.key)
      const page = pageOfSessions(keys, asked, filters.size ?? sessionPageSize)
      // the list settles which sessions and their order; each row is the session as it is now
      const rows = new Map(listed.sessions.map((session) => [session.key, session]))
      return { ...page, list: held !== null && filters.list !== undefined ? filters.list : sessionLists.hold(query, keys), sessions: page.sessions.flatMap((key) => rows.get(key) ?? []) }
    }
    // a caller that asks for no page gets every match
    const answered = filters.page === undefined ? { sessions: await matches() } : await pageOf(filters.page)
    const heldTitle = heldTitles()
    const listings = await Promise.all(answered.sessions.map((session) => listingOf(session, { items, lines: sessionLines, runResume, heldTitle })))
    json(res, 200, { ...listed, ...answered, sessions: listings })
  }

  // every route's handler, registered by the id of its entry in the table (src/api.ts); the types make an entry without a handler, or a handler without an entry, an error
  const handlers: Record<RouteId, Handler> = {
    frontDoor: (_req, res) => json(res, 200, frontDoor(version)),
    routes: (_req, res) => json(res, 200, catalogOf(table)),
    view: async (_req, res) => json(res, 200, await poller.view()),
    events: (req, res, url, _match, { signedIn }) => events(req, res, url, signedIn),
    clientState: (req, res, _url, match) => updateClient(req, res, match[1] ?? ''),
    refresh: (_req, res) => json(res, 200, poller.refresh('manual')),
    getNew: (req, res) => fetchNew(req, res),
    prRefresh: (req, res, _url, match) => refreshPr(req, res, match[1] ?? ''),
    prAction: (req, res, _url, match) => prAction(req, res, match[1] ?? ''),
    runStart: (req, res, _url, match) => startRun(req, res, match[1] ?? ''),
    // a review in tandem's run carries its consolidation record, so the drawer can show it
    runList: async (_req, res, _url, match) => json(res, 200, await Promise.all(cache.runsFor(effective().repo, prNumber(match[1] ?? '')).map(async (run) => {
      const record = await reports.runConsolidation(run)
      return record === null ? runView(run) : { ...runView(run), consolidation: record }
    }))),
    reportList: (_req, res, _url, match) => listReportsFor(res, match[1] ?? ''),
    reportLatest: (_req, res, url, match) => serveLatestReport(res, url, match[1] ?? ''),
    // the short path a person can type, the same handler, so nothing can differ between the two
    reportLatestAlias: (_req, res, url, match) => serveLatestReport(res, url, match[1] ?? ''),
    reportLatestShort: (_req, res, url, match) => serveLatestReport(res, url, match[1] ?? ''),
    prLast: (_req, res, _url, match) => serveLast(res, match[1] ?? ''),
    closed: (_req, res, url) => serveClosed(res, url),
    reports: (_req, res, url) => listReportsPage(res, url),
    report: (_req, res, _url, match) => serveReport(res, match[1] ?? ''),
    storedReport: (_req, res, _url, match) => serveStoredReport(res, match[1] ?? ''),
    runStop: (req, res, _url, match) => stopRun(req, res, match[1] ?? ''),
    runReread: (req, res, _url, match) => rereadRun(req, res, match[1] ?? ''),
    runPost: (req, res, _url, match) => postRun(req, res, match[1] ?? ''),
    runClearMark: (req, res, _url, match) => clearRunMark(req, res, match[1] ?? ''),
    sweepStart: (req, res) => startSweep(req, res),
    sweepList: (_req, res) => json(res, 200, sweeps.list(effective().repo)),
    sweepStop: (req, res, _url, match) => stopSweep(req, res, match[1] ?? ''),
    sweepPost: (req, res, _url, match) => postSweep(req, res, match[1] ?? ''),
    ticks: (_req, res) => json(res, 200, cache.ticksFor(effective().repo, 50)),
    // the auto-review log of the repository in effect, newest first, within the days it keeps; a read, no token
    autoReviewLog: (_req, res) => {
      const days = logDaysOf(effective())
      json(res, 200, { days, entries: autoLog?.list(effective().repo, days) ?? [] })
    },
    // the notifications of the repository in effect, newest first, within the days kept; a read, no token
    notifications: (_req, res) => json(res, 200, { repo: effective().repo, days: notificationDays, lastId: notifications.lastId(), entries: notifications.list(effective().repo) }),
    runNow: (req, res) => runNow(req, res),
    // the effective model registry and slots, read-only, for the Settings page (section 1 of DESIGN.md, Configuration)
    sessions: (_req, res, url) => listSessions(res, url),
    session: async (_req, res, _url, match) => {
      const found = await sessionsAnswer(() => sessions.get(effective().repo, decodedKey(match[1] ?? '')))
      if (found === null) throw new HttpError(404, 'no such session')
      json(res, 200, await listingOf(found, { items: sessionItems(), lines: sessionLines, runResume, heldTitle: heldTitles() }))
    },
    models: async (_req, res) => {
      const hermes = await readHermes()
      await readRunners().catch(() => runnersNow)
      json(res, 200, { ...modelsView(effective().models), hermes, starts: slotStartsView(effective(), hermes) })
    },
    // the repository and the viewer fill the left panel on every page; no viewer while gh's account is not known yet
    instance: async (_req, res) => {
      const installed = await options.launch.fs.exists(loginAgentFile(home))
      const config = effective()
      json(res, 200, { name: options.instance ?? '', configPath: tildePath(options.configPath, home), pid: process.pid, loginAgent: { installed }, repo: config.repo, viewer: config.viewer === '' ? null : viewerView(config) })
    },
    openRouterKey: async (_req, res) => {
      await readHermes()
      json(res, 200, await keyView())
    },
    usage: (_req, res) => json(res, 200, usage?.view() ?? unavailableUsageView(usageOff, clock.now())),
    // the release notes page's data: the committed log as it is on disk now, the release this start is running (marked on the page), and the board's address for the task links: dispatchUrl, else work.dispatchUrl, else none; a read, no token
    releaseNotes: async (_req, res) => {
      const { log: notes, problem } = options.releaseLogPath === undefined
        ? { log: null, problem: 'this server was started without a release log' }
        : await readReleaseLog(options.releaseLogPath)
      json(res, 200, { running: running.release, dispatchUrl: effective().dispatchUrl ?? effective().work?.dispatchUrl ?? null, entries: notes?.entries ?? [], problem })
    },
    configRead: (_req, res) => json(res, 200, stored),
    configSave: (req, res) => putConfig(req, res),
    people: (_req, res) => json(res, 200, suggestions()),
    avatar: (_req, res, _url, match) => avatar(res, match[1] ?? ''),
    workList: (_req, res, url) => listWork(res, url),
    workCreate: async (req, res, _url, _match, { actor }) => {
      const body = await readJson(req)
      await workAnswer(res, 201, () => requireWork().create(body, actorName(actor)))
    },
    workItem: (_req, res, _url, match) => showWork(res, match[1] ?? ''),
    workLinkAdd: async (req, res, _url, match, { actor }) => {
      const id = workId(match[1] ?? '')
      const body = await readJson(req)
      try {
        const { link, created } = requireWork().addLink(id, body, actorName(actor))
        json(res, created ? 201 : 200, link)
      } catch (error) {
        if (error instanceof WorkError) return json(res, error.status, { error: error.message })
        throw error
      }
    },
    workLinkRemove: async (req, res, _url, match, { actor }) => {
      const id = workId(match[1] ?? '')
      const linkId = workId(match[2] ?? '')
      await noBody(req)
      await workAnswer(res, 200, () => requireWork().removeLink(id, linkId, actorName(actor)))
    },
    workTask: (_req, res, _url, match) => {
      const id = workId(match[1] ?? '')
      return workAnswer(res, 200, () => requireWork().task(id))
    },
    workChecklist: async (req, res, _url, match, { actor }) => {
      const id = workId(match[1] ?? '')
      const item = workId(match[2] ?? '')
      const body = await readJson(req)
      await workAnswer(res, 200, () => requireWork().checkItem(id, item, body, actorName(actor)))
    },
    workVerify: async (req, res, _url, match, { actor }) => {
      const id = workId(match[1] ?? '')
      const body = await readJson(req)
      await workAnswer(res, 200, () => requireWork().verify(id, body, actorName(actor)))
    },
    // the Board, the PR page at its own address, and the home page, which is the PR page until the homePage setting names the Board (section 13 of DESIGN.md, The Board)
    boardPage: (_req, res, _url, _match, { signedIn }) => serveStatic(res, '/board.html', signedIn),
    sessionsPage: (_req, res, _url, _match, { signedIn }) => serveStatic(res, '/sessions.html', signedIn),
    inboxPage: (_req, res, _url, _match, { signedIn }) => serveStatic(res, '/inbox.html', signedIn),
    ticketsPage: (_req, res, _url, _match, { signedIn }) => serveStatic(res, '/tickets.html', signedIn),
    reportsPage: (_req, res, _url, _match, { signedIn }) => serveStatic(res, '/reports.html', signedIn),
    plansPage: (_req, res, _url, _match, { signedIn }) => serveStatic(res, '/plans.html', signedIn),
    prsPage: (_req, res, _url, _match, { signedIn }) => serveStatic(res, '/index.html', signedIn),
    home: (_req, res, _url, _match, { signedIn }) => serveStatic(res, effective().homePage === 'board' ? '/board.html' : '/index.html', signedIn),
    // the Work tab and a work item's page are one page, which reads what to show from its address
    workPage: (_req, res, _url, _match, { signedIn }) => serveStatic(res, '/work.html', signedIn),
    workItemPage: (_req, res, _url, _match, { signedIn }) => serveStatic(res, '/work.html', signedIn),
    static: (_req, res, url, _match, { signedIn }) => serveStatic(res, url.pathname, signedIn),
    signIn: (req, res) => startSignIn(req, res),
    signInCallback: (req, res, url) => finishSignIn(req, res, url),
    signOut: (req, res) => signOut(req, res),
    ...intakeHandlers({ intake: () => intake, readJson, json, afterImport: attachLines }),
    ...researchHandlers({ research: () => research, noBody, json, actorName }),
    ...buildHandlers({ builds: () => builds, panel: () => startPanel, readJson, noBody, json, actorName }),
    ...triageHandlers({ triage: () => triage, readJson, json, actorName }),
    ...ticketHandlers({
      intake: () => intake,
      db: () => workStore?.db ?? null,
      work: () => work,
      jira: () => jira,
      prs: () => {
        const config = effective()
        return [...poller.openRows().map(prFactOfOpen), ...(cache.readView(config.repo).closed?.result.prs ?? []).map((pr) => prFactOfClosed(deriveClosedRow(pr, config)))]
      },
      links: ticketLinks,
      config: effective,
      clock,
      timeZone: options.timeZone,
      readCsv,
      readJson,
      json,
    }),
    ...planHandlers({ intake: () => intake, db: () => workStore?.db ?? null, work: () => work, ownGroup: () => effective().sheet?.ownGroup ?? null, links: ticketLinks, ticketPattern: () => effective().sheet?.ticketPattern, json }),
    ...handoffHandlers({
      store: () => handoffs,
      writer: handoffWriter,
      runBusy: (repo, number) => launcher.busy({ repo, number }),
      repo: () => effective().repo,
      prHead: (number) => poller.openRows().find((row) => row.number === number)?.headSha ?? cache.readPr(effective().repo, number)?.pr.headRefOid ?? null,
      sessions: async () => (await sessions.list(effective().repo)).sessions,
      pack: packFrom,
      fork: () => {
        const config = effective()
        return { claudeModel: config.agent.claudeModel, ...(config.agent.codexModel === undefined ? {} : { codexModel: config.agent.codexModel }) }
      },
      present: sessionPresent(home),
      nowMs: () => clock.now(),
      readJson,
      json,
    }),
    ...contextHandlers({ store: () => deliveries, deliverer: () => deliverer, noStore: noStoreWords, runner: () => effective().agent.runner, repo: () => effective().repo, start: startDelivery, stopped: () => void router?.check(), readJson, json }),
    ...routerHandlers({ router: () => router, log: () => ({ days: logDaysOf(effective()), entries: routerStore?.entries(effective().repo, logDaysOf(effective())) ?? [] }), setEnabled: setRouterEnabled, readJson, noBody, json }),
    ...queueHandlers({ queue: () => queue, view: queueView, log: () => ({ days: logDaysOf(effective()), entries: queueStore?.entries(effective().repo, logDaysOf(effective())) ?? [] }), turn: turnQueue, readJson, noBody, json }),
    ...decisionHandlers({ db: () => workStore?.db ?? null, settings: () => decisionSettingsOf(effective()), decider, check: decisionCheck, readKey, readJson, json }),
  }
  const extraHandlers = new Map((options.extraRoutes ?? []).map((route) => [route.entry.id, route.handle]))
  const handlerOf = (entry: RouteEntry): Handler => (handlers as Record<string, Handler>)[entry.id] ?? extraHandlers.get(entry.id) ?? (() => {
    throw new HttpError(500, `no handler for ${entry.method} ${entry.path}`)
  })

  // the callback GitHub returns to: the proxied host's own name, which must be an allowedHosts entry, never a loopback name
  const callbackUri = (req: IncomingMessage): string => {
    const header = (req.headers.host ?? '').toLowerCase()
    const name = /^([a-z0-9.-]+)(?::\d{1,5})?$/.exec(header)?.[1] ?? ''
    if (!stored.allowedHosts.includes(name)) throw new HttpError(403, 'sign in through the proxy, at a host name in allowedHosts')
    return `https://${header}/auth/callback`
  }

  // GET /auth/sign-in: off to GitHub with a fresh state; it takes no return address, so there is nothing to redirect elsewhere
  const startSignIn = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const begun = await signIn.begin(callbackUri(req))
    if ('reason' in begun) return authPage(res, 503, 'Sign-in is not available', `${begun.reason}.`, { signInLink: false })
    res.writeHead(302, { Location: begun.location, 'Set-Cookie': begun.cookie, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Length': 0 })
    res.end()
  }

  // GET /auth/callback: GitHub's return; a session only for the viewer, and the state cookie spent whatever happens
  const finishSignIn = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const outcome = await signIn.finish(req.headers.cookie, url.searchParams, callbackUri(req), effective().viewer)
    const spent = clearCookie(stateCookieName, 'Lax')
    if (outcome.kind === 'refused') return authPage(res, outcome.status, 'Not signed in', outcome.message, { cookies: [spent], signInLink: outcome.status !== 503 })
    // a page that moves on by itself: a redirect would still be part of GitHub's cross-site navigation, which leaves the Strict cookie off the next request
    authPage(res, 200, 'Signed in', `Signed in as ${outcome.login}.`, { cookies: [spent, outcome.cookie], refresh: true })
  }

  // POST /auth/sign-out, from the page's own origin only: a new signing key ends every session, this one and any copy of it, and the open streams with them
  const signOut = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // a form's body carries nothing this needs
    for await (const _chunk of req as AsyncIterable<Buffer>) { /* drained */ }
    // someone with no session cannot end the owner's
    if (await signIn.session(req.headers.cookie, effective().viewer) !== null) {
      const rotated = await signIn.rotate('a sign-out')
      await recheckStreams()
      // the sessions were not ended, so the page must not say they were; the proxied host is closed until a new key can be written
      if (!rotated.ok) return authPage(res, 503, 'Not signed out', `This did not end the sessions: ${rotated.reason}. Pit View is closed on this host until it can, so no session works meanwhile.`, { cookies: [clearCookie(sessionCookieName, 'Strict')], signInLink: false })
    }
    authPage(res, 200, 'Signed out', 'You are signed out of Pit View.', { cookies: [clearCookie(sessionCookieName, 'Strict')] })
  }

  // who may call a route (section 17 of DESIGN.md): without a bearer token, what the entry's page rule asks, in the order the handlers once asked it; with one, the entry's bearer rule, and a token that passes stands in for the page's token and Origin
  const admit = async (req: IncomingMessage, res: ServerResponse, entry: RouteEntry, bearer: string | null): Promise<Actor> => {
    if (bearer === null) {
      if (entry.page === 'origin' || entry.page === 'token+origin') requireOrigin(req)
      if (entry.page === 'token' || entry.page === 'token+origin') requireToken(req)
      return pageActor
    }
    // a route that takes no token is refused before the file is read
    const answer = entry.bearer === 'none' ? bearerNotTaken(entry) : admitBearer(entry, await tokens.verify(bearer))
    if ('actor' in answer) return answer.actor
    if (answer.status === 401) res.setHeader('WWW-Authenticate', 'Bearer')
    throw new HttpError(answer.status, answer.error)
  }

  // a request through the proxy with no good session: a page goes to sign-in, or says why there is none; anything else is 401
  const signedOut = async (res: ServerResponse, url: URL, method: string): Promise<void> => {
    const page = method === 'GET' && !url.pathname.startsWith('/api/') && (url.pathname.endsWith('/') || url.pathname.endsWith('.html') || table.some((entry) => pageRoutes.includes(entry.id) && entry.pattern.test(url.pathname)))
    const now = await signIn.state()
    if (page && !now.open) return authPage(res, 503, 'Sign-in is not available', `Pit View is closed on this host until sign-in is set up: ${now.reason}.`, { signInLink: false })
    if (page) {
      res.writeHead(302, { Location: '/auth/sign-in', 'Cache-Control': 'no-store', 'Content-Length': 0 })
      return void res.end()
    }
    json(res, 401, { error: now.open ? 'sign in first: open the dashboard on this host, which leads to GitHub' : `sign-in is not available: ${now.reason}` })
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const allowed = stored.allowedHosts
    if (!hostAllowed(req.headers.host, port, allowed)) throw new HttpError(403, 'unknown host; open Pit View at its loopback address or a host in allowedHosts')
    const method = req.method ?? 'GET'
    const origin = req.headers.origin
    // a bearer token is checked against the route it reaches, where a token that passes stands in for the Origin check; a request without one takes the path it always took
    const bearer = bearerOf(req.headers.authorization)
    // writes from another site's page are refused; the page's own requests carry its origin or none
    const forwardedProto = req.headers['x-forwarded-proto']
    const scheme = typeof forwardedProto === 'string' ? forwardedProto.split(',')[0]?.trim() ?? 'http' : 'http'
    if (bearer === null && method !== 'GET' && origin !== undefined && !originAllowed(origin, req.headers.host, scheme)) {
      throw new HttpError(403, 'cross-origin request refused')
    }
    const url = new URL(req.url ?? '/', `http://${host}:${port}`)
    // the sign-in check reads the same path the routes do, and only sign-in's own exact paths are reachable without a session
    const open = openLoopback(req.headers, port)
    const auth = table.filter((entry) => entry.proxyOnly === true && entry.pattern.test(url.pathname))
    if (auth.length > 0) {
      if (open) throw new HttpError(404, 'not found: loopback needs no sign-in')
      return dispatchTo(req, res, url, auth, method, bearer, null)
    }
    let signedIn: string | null = null
    if (!open) {
      signedIn = await signIn.session(req.headers.cookie, effective().viewer)
      if (signedIn === null) return signedOut(res, url, method)
    }
    const matching = table.filter((entry) => entry.proxyOnly !== true && entry.pattern.test(url.pathname))
    if (matching.length === 0) throw new HttpError(404, 'not found')
    await dispatchTo(req, res, url, matching, method, bearer, signedIn)
  }

  // the entry of the request's method among those whose path matched, admitted and handled; 405 with the methods there are. A route of its own outside /api (GET /pr/{number}) is matched by the static fallback's pattern too, and is the one taken, whatever the table's order
  const dispatchTo = async (req: IncomingMessage, res: ServerResponse, url: URL, matching: readonly CompiledRoute[], method: string, bearer: string | null, signedIn: string | null): Promise<void> => {
    const entry = matching.find((candidate) => candidate.method === method && candidate.match !== 'fallback') ?? matching.find((candidate) => candidate.method === method)
    if (entry === undefined) {
      res.setHeader('Allow', [...new Set(matching.map((candidate) => candidate.method))].join(', '))
      throw new HttpError(405, 'method not allowed')
    }
    const actor = await admit(req, res, entry, bearer)
    await handlerOf(entry)(req, res, url, entry.pattern.exec(url.pathname) as RegExpExecArray, { signedIn, actor })
  }

  dispatch = (req, res) => {
    handle(req, res).catch((error: unknown) => {
      // what is left of a refused body is read and dropped, so a caller still sending a large file gets the answer rather than a closed connection
      req.resume()
      const status = error instanceof HttpError ? error.status : 500
      // the path alone: a query can hold GitHub's sign-in code
      if (status === 500) log(`${req.method} ${(req.url ?? '').split('?')[0]}: ${messageOf(error)}`)
      if (res.headersSent) {
        res.end()
      } else {
        json(res, status, { error: error instanceof HttpError ? error.message : 'internal error' })
      }
    })
  }

  const close = async (): Promise<void> => {
    scheduler.stop()
    poller.stop()
    // no delivery starts again from here, and one being tried ends with the launcher's close
    const delivering = deliverer?.close()
    // nor does a run's work move to the other provider
    const retrying = retries.close()
    // the router starts nothing more; a start it is making ends with the launcher's close
    const routing = router?.close()
    // nor does the queue; a build it is starting ends with the builds' close
    const queueClosing = queue?.close()
    // a build's session keeps going for the next start to find; what is being settled or told ends first
    buildsClosing = true
    const building = builds?.close()
    const estimating = startPanel?.close()
    // both engines stop at once; the cache stays open until the launches and settles they had in flight have written their last
    const engines = Promise.all([launcher.close(), sweepLauncher.close()])
    for (const stream of streams) stream.end()
    streams.clear()
    syncKeepalive()
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose())
      server.closeAllConnections()
    })
    await engines
    await delivering
    await retrying
    await routing
    await building
    await estimating
    await queueClosing
    await work?.close()
    await jira?.close()
    await research?.close()
    await sessions.close()
    usage?.stop()
    notifications.close()
    cache.close()
    // an inbox pass a cycle began finishes its file before the store closes under it
    await inboxPass
    workStore?.close()
  }

  return { port, url: `http://${host}:${port}`, poller, clients, cache, launcher, posts, sweepLauncher, sweeps, scheduler, router, autoLog, reports, work, intake, handoffs, token, usage, jira, research, builds, queue, close }
}

export type Runtime = { instance: string, port: number, configPath: string, cachePath: string, stateDir: string }

// PIT_VIEW_INSTANCE picks the instance (unset for the app, dev for development) and with it the
// config and state folders and the default port; PIT_VIEW_PORT still overrides the port
export const resolveRuntime = (env: Record<string, string | undefined>, home: string): Runtime => {
  const instance = env.PIT_VIEW_INSTANCE ?? ''
  if (instance !== '' && !instancePattern.test(instance)) {
    throw new Error(`PIT_VIEW_INSTANCE must be lowercase letters, digits and -, starting with a letter, got ${instance}`)
  }
  const value = env.PIT_VIEW_PORT ?? ''
  let port = instancePorts.get(instance)
  if (value !== '') {
    port = Number(value)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`PIT_VIEW_PORT must be a port number, got ${value}`)
  }
  if (port === undefined) throw new Error(`PIT_VIEW_INSTANCE=${instance} has no default port; set PIT_VIEW_PORT too`)
  return { instance, port, configPath: configFile(home, instance), cachePath: cacheFile(home, instance), stateDir: stateDir(home, instance) }
}

// the real defaults, resolved here and nowhere else; no path depends on the working directory
export const main = async (): Promise<void> => {
  const home = homedir()
  const log = (line: string): void => console.log(`${new Date().toISOString()} ${line}`)
  let runtime: Runtime
  let server: PitServer
  try {
    runtime = resolveRuntime(process.env, home)
    server = await startServer({
      home,
      instance: runtime.instance,
      port: runtime.port,
      runner: commandRunner('gh'),
      clock: { now: () => Date.now() },
      timers: systemTimers,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      configPath: runtime.configPath,
      cachePath: runtime.cachePath,
      stateDir: runtime.stateDir,
      publicDir: fileURLToPath(new URL('../public', import.meta.url)),
      releaseLogPath: fileURLToPath(new URL(`../${releaseLogName}`, import.meta.url)),
      launch: {
        spawn: systemSpawn,
        fs: systemFs,
        kill: (pid, signal) => process.kill(pid, signal),
        procs: procsFrom(commandRunner('ps')),
        git: commandRunner('git'),
        // under the launch agent, PATH is the one captured at install
        env: process.env,
        newSessionId: randomUUID,
        missingCommands: () => readMissingCommands(home, isRegularFile),
        // the same PATH and HOME a run is started with
        runners: () => readRunnerAvailability(systemRunnerProbe(childEnv(process.env, home, 'review-pr'))),
        sessionFiles: (hermesProfile) => sessionFiles(home, hermesProfile),
        keyHolder: createKeyHolder({ stateDir: runtime.stateDir, log }),
        groupCpuTime: groupCpuTime(async (_ps, args, env) => {
          const listed = await commandRunner('ps')(args, { env: env as Record<string, string> })
          if (listed.code !== 0) throw new Error('ps failed')
          return listed.stdout
        }),
      },
      deliver: systemDeliver(process.platform, systemExec),
      routerOnByDefault: runtime.instance === '',
      dispatch: {
        fetch: (url, init) => fetch(url, init),
        socket: (url) => {
          const socket = new WebSocket(url)
          return {
            addEventListener: (type, listener) => socket.addEventListener(type, (event) => listener({ data: (event as { data?: unknown }).data })),
            close: () => socket.close(),
          }
        },
      },
      jira: { fetch: (url, init) => fetch(url, { method: 'GET', headers: init.headers, signal: init.signal }) },
      usageReaders: systemUsageReaders({
        home,
        stateDir: runtime.stateDir,
        openRouterKeyFile: join(dirname(runtime.configPath), openRouterFileName),
        shownKeyFile: tildePath(join(dirname(runtime.configPath), openRouterFileName), home),
        agy: commandRunner('agy'),
        fetch: (url, init) => fetch(url, init),
        clock: { now: () => Date.now() },
      }),
      log,
    })
  } catch (error) {
    console.error(`pit-view: ${messageOf(error)}`)
    process.exit(1)
  }
  const named = runtime.instance === '' ? '' : ` (instance ${runtime.instance}, config ${tildePath(runtime.configPath, home)})`
  log(`Pit View listening on ${server.url}${named}`)
  const shutdown = (signal: string): void => {
    log(`${signal}: shutting down`)
    server.close().then(() => process.exit(0), (error: unknown) => {
      console.error(`pit-view: ${messageOf(error)}`)
      process.exit(1)
    })
  }
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
}

if (import.meta.main) await main()
