// src/config.ts
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { projectModels } from './models.ts'
import { bannerKinds, isBannerKind, isNotificationKind, notificationKinds } from './notify.ts'
import type { BannerKind, NotificationKind } from './notify.ts'

export type Clock = { now: () => number }

export type Person = {
  login: string
  alias: string
  initials: string
  color: string
  // 'initials', 'github', or an image path under ~
  avatar: string
  // the Jira display names this person's tickets are assigned to (section 16 of DESIGN.md, Names mapped in Settings); left out when none is set, since not everyone has one
  jiraNames?: string[]
}

export type TicketSystem = {
  enabled: boolean
  kind: 'jira' | 'github-issues' | 'linear' | 'template'
  name: string
  source: 'title-then-branch' | 'linked-issues'
  pattern: string
  baseUrl: string
  linkTemplate: string
}

// absent means off; kinds lists the transitions to notify about (section 9 of DESIGN.md)
// enabled and kinds are the macOS banners' alone; toasts is the kinds that toast in the page, and absent means toastDefaults in src/notify.ts
export type Notifications = { enabled: boolean, kinds: BannerKind[], toasts?: NotificationKind[] }

// the days auto-review's active hours name, Sunday first, as the time helpers number them
export const weekdayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
export type WeekdayName = typeof weekdayNames[number]

export type ActiveHours = { days: WeekdayName[], from: string, to: string }

// the autoReview key (section 10 of DESIGN.md, Configuration); absent means off
export type AutoReviewSettings = {
  enabled: boolean
  intervalMinutes: number
  activeHours: ActiveHours
  others: boolean
  own: boolean
  dependabot: boolean
  concurrency: number
  dailyLimit: number
  post: { others: boolean, dependabot: boolean }
}

// the agents Pit View can drive for a review session (section 8 of DESIGN.md, Launching runs)
export type RunnerName = 'claude' | 'codex'
export const runnerNames: readonly RunnerName[] = ['claude', 'codex']

// every runner a run can have been started with: hermes and agy are never the configured default and start only for a registry entry that names them (section 8 of DESIGN.md, The hermes runner, The agy runner)
export type RunRunner = RunnerName | 'hermes' | 'agy'

// the runners that start only for a registry entry naming them, and only as reviews that post nothing
export const registryRunners: readonly RunRunner[] = ['hermes', 'agy']
export const isRegistryRunner = (runner: unknown): boolean => registryRunners.includes(runner as RunRunner)

// the Hermes profile the hermes runner runs under, a folder of its own inside the owner's Hermes installation
export const defaultHermesProfile = 'pitview'

export const defaultClaudeModel = 'sonnet'

// what a run works under from extra-instructions.txt (section 8 of DESIGN.md, Extra instructions): a review's standing instructions from Settings and its special instructions from its confirmation, each null when it does not apply and never both null, for a Fix session the prompt a relevancy check wrote (section 8 of DESIGN.md, Relevancy command), or for a Resolve P3s session the P3 findings an approval named (section 8 of DESIGN.md, Resolve P3s)
export type ReviewInstructions = { source: 'review', standing: string | null, special: string | null }
export type ExtraInstructions = ReviewInstructions | { source: 'relevancy', text: string } | { source: 'p3', text: string }

// a recorded value read back from runs.extra_instructions: today's shape as it is, and a row from before standing and special instructions were told apart as the one it was, where 'default' was the standing text and 'box' the text typed for that run in its place. Anything else reads as none, so a damaged row never breaks the page
export const readExtraInstructions = (value: unknown): ExtraInstructions | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const text = (field: unknown): string | null => typeof field === 'string' && field.trim() !== '' ? field : null
  if (record.source === 'relevancy') return text(record.text) === null ? null : { source: 'relevancy', text: record.text as string }
  if (record.source === 'p3') return text(record.text) === null ? null : { source: 'p3', text: record.text as string }
  if (record.source === 'default' && text(record.text) !== null) return { source: 'review', standing: record.text as string, special: null }
  if (record.source === 'box' && text(record.text) !== null) return { source: 'review', standing: null, special: record.text as string }
  if (record.source !== 'review') return null
  const standing = text(record.standing)
  const special = text(record.special)
  return standing === null && special === null ? null : { source: 'review', standing, special }
}

export const maxExtraInstructions = 2000

// the text as it is stored and written: every line break a plain newline, and nothing around it
export const normalizeExtraInstructions = (text: string): string => text.replace(/\r\n?|[\u2028\u2029]/g, '\n').trim()

// why the text is refused, finishing a sentence that names it, or null when it is fine. Control characters are looked for before the trim, which would otherwise hide one at either end. A character is a code point, as a reader counts it. The page keeps the same rule in public/settings-form.ts, which a test keeps in step
export const extraInstructionsProblem = (text: string): string | null => {
  const characters = [...text.replace(/\r\n?|[\u2028\u2029]/g, '\n')]
  const at = characters.findIndex((character) => /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(character))
  if (at >= 0) return `must be plain text: character ${at + 1} is the control character U+${(characters[at] as string).charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}, and only line breaks and tabs are allowed`
  const length = [...normalizeExtraInstructions(text)].length
  return length > maxExtraInstructions ? `must be at most ${maxExtraInstructions.toLocaleString('en-US')} characters; it has ${length.toLocaleString('en-US')}` : null
}

export type AgentSettings = {
  // the default runner; a single run may pick the other
  runner: RunnerName
  // passed to every Claude run as --model; the default is sonnet, not the owner's own Claude default
  claudeModel: string
  // passed to Codex as -m when set; Codex otherwise uses its own configured model
  codexModel?: string
  // the Hermes profile every hermes run starts under (hermes -p <profile>); pitview when left out
  hermesProfile?: string
}

export type Config = {
  repo: string
  // empty means the gh login, filled in by loadConfig
  viewer: string
  people: Person[]
  tickets: TicketSystem[]
  refreshSeconds: 60 | 120 | 300 | 900
  // a page with no user activity for this long stops counting as active; 0 means never
  idleMinutes: number
  todayStartsAt: 'local' | 'utc'
  bots: string[]
  // stored with ~; expand with expandHome before use
  reportsDir: string
  density: 'comfortable' | 'compact'
  // how every clock time in the pages is written: 2:45 PM or 14:45
  timeFormat: '12h' | '24h'
  // the GitHub Actions workflows the Actions section shows, by name, in order (section 1 of DESIGN.md, Configuration)
  actionsWorkflows: string[]
  showAgentColumn: boolean
  // review runs in flight at once; more wait in a queue (section 8 of DESIGN.md, Review cap)
  maxConcurrentReviews: number
  // whether one self-review may run over that cap
  selfReviewOverCap: boolean
  // the standing instructions a review that takes them works under, unless its confirmation omits them; empty means none (section 8 of DESIGN.md, Extra instructions)
  extraReviewInstructions: string
  // host names a reverse proxy may reach the server by, besides its loopback names
  allowedHosts: string[]
  // the owner's local clone of repo, stored with ~; manual runs work in it. Whether it is a
  // clone of repo is checked when a run starts, not on save
  cloneDir?: string
  agent: AgentSettings
  // the model registry and the per-command slots exactly as stored, which src/models.ts reads: a read keeps the known fields of whatever is there (projectModels drops every other field, on a read and on a save), since a bad entry or slot is set aside there with a warning, and a save refuses a bad entry and a credential-like field (modelsSaveProblem). Absent means the built-in models
  models?: unknown
  // how the decision model's answers are used (section 18 of DESIGN.md); the model itself is models.decision. Absent means the defaults in src/decisions.ts: confidence 0.85 and shadow on
  decision?: DecisionConfig
  notifications?: Notifications
  autoReview?: AutoReviewSettings
  // how many days the auto-review log keeps; absent means autoReviewLogDays in src/autoreviewlog.ts
  autoReviewLogDays?: number
  // when the worktree of a failed auto-review run no one uses is removed (section 10 of DESIGN.md, Worktrees, Unused worktrees); absent, as it is until the owner decides, means never by age
  autoReviewUnusedWorktrees?: UnusedWorktrees
  // a review in tandem's reviewer timeout and how often its conductor wakes (section 8 of DESIGN.md, Launching runs, Tandem); absent means the defaults in src/tandem.ts
  reviewerTimeoutMinutes?: number
  conductorWakeSeconds?: number
  // the largest session file, in megabytes, a re-review resumes; absent means defaultResumeSessionLimitMb
  resumeSessionLimitMb?: number
  // how a follow-up on a PR picks the session it continues (section 14 of DESIGN.md, The context rule); absent means the defaults
  context?: ContextSettings
  // work items (section 13 of DESIGN.md): the Dispatch server and the one project whose tasks are this instance's work items; absent means work items are off
  work?: WorkSettings
  // what the address / shows (section 13 of DESIGN.md, The Board): the PR page, or the Board. Absent means prs, so the PR page stays the home page until the owner changes it
  homePage?: HomePage
  // the statement of work's column mapping (section 16 of DESIGN.md, The statement of work), which pnpm intake:sheet reads and the Plans tab takes its own group from; absent means no sheet is set up
  sheet?: SheetSettings
  // the Dispatch board's address, with no trailing slash: the release notes page links each task
  // to its page there, and pnpm release:entry reads the board from it. Absent means no links
  dispatchUrl?: string
  // the scheduled research run on register lines (section 16 of DESIGN.md, Research on register lines); absent means no run is started on a schedule
  research?: ResearchSettings
  // the fix router (section 15 of DESIGN.md); each key left out, or the whole of it, means its default, which src/router.ts gives
  router?: RouterConfig
  // the work queue (section 20 of DESIGN.md); absent means off, with the defaults of defaultQueue
  queue?: QueueSettings
}

// the queue key: which work items' builds Pit View starts by itself, and when. A read fills what is left out from defaultQueue, so in memory it always carries every part
export type QueueSettings = {
  // the master switch, also in the header
  enabled: boolean
  // when this switch-on ends, ISO 8601: from then on the switch is off. Absent means it stays on until it is turned off, and it is kept only while the switch is on
  until?: string
  activeHours: ActiveHours
  // builds the queue starts in one local day; 0 means no limit
  dailyLimit: number
  // builds running at once, whoever started them
  maxBuilds: number
  // the providers it may use, in the order it tries them
  runners: RunnerName[]
  // points of weekly usage ahead of pace past which a provider is skipped
  usageGuard: number
}

// what the fix router does with each kind of thing that needs work on a PR: start its fix by itself, show it in Needs you with a Start button, or leave it alone
export const routerPolicies = ['auto', 'ask', 'off'] as const
export type RouterPolicy = typeof routerPolicies[number]
// the kinds that have a fix to start, in the order one PR's are taken
export const routedKinds = ['conflict', 'selfReview', 'changesRequested', 'ci'] as const
export type RoutedKind = typeof routedKinds[number]
export type RouterConfig = {
  enabled?: boolean
  policies?: Partial<Record<RoutedKind, RouterPolicy>>
  // whether a draft whose self-review of its current head recommends approve is marked ready
  markReady?: boolean
  // automatic rounds one PR may take before it needs the owner
  maxRounds?: number
  // fixes the router keeps running at once
  maxRunning?: number
  // how long one routed fix may run
  timeoutMinutes?: number
}

// maxSessionAgeDays: a session whose file was last written longer ago than this is neither resumed nor forked; absent means defaultMaxSessionAgeDays
export type ContextSettings = { maxSessionAgeDays?: number }

// when the research run starts by itself: once on each chosen local day, at the first check inside the hours, on the runner named (the agent's default when left out)
export type ResearchSettings = { enabled: boolean, hours: ActiveHours, runner?: RunnerName }

export const homePages = ['prs', 'board'] as const
export type HomePage = typeof homePages[number]

// where work items come from: Dispatch's base URL, http or https with no credentials, query, or fragment, and the project's name as Dispatch stores it
// client: the Dispatch client code every task Pit View makes in the project is filed under (Promote and Create work item); absent means none is sent
// constraints: the project's standing constraints, handed to every build in its brief; absent means none. branchTemplate: how a build's branch is named; absent means defaultBranchTemplate (section 13 of DESIGN.md, Builds)
export type WorkSettings = { dispatchUrl: string, project: string, client?: string, constraints?: string, branchTemplate?: string }

// which column of the statement of work's sheet holds what (section 16 of DESIGN.md, The statement of work): text is required; refs are the columns whose free text holds ticket keys and PR numbers. sourceId names the sheet as a source, so every import of it is one source document; ownGroup is the group the Plans tab opens on
export type SheetColumns = { text: string, group?: string, detail?: string, weeks?: string, status?: string, evidence?: string, refs?: string[] }
// the sheet's plan tab (Sprint Plan in the sheet read on 2026-12-16), read beside it with --plan: which column names the deliverable, and the columns whose text becomes the detail of the sheet's row of the same name
export type SheetPlan = { columns: { text: string, detail: string[] } }
export type SheetSettings = { sourceId: string, title?: string, url?: string, columns: SheetColumns, plan?: SheetPlan, ownGroup?: string, ticketPattern?: string }

// the confidence a decision model's answer must reach to be used, and whether the model only shadows the existing check; each absent key means its default
export type DecisionConfig = { confidence?: number, shadow?: boolean }

export class ConfigError extends Error {
  override name = 'ConfigError'
}

// the workflows the Actions section shows until Settings names others
export const defaultActionsWorkflows: readonly string[] = ['Deploy Main to Dev', 'Apply Azure Infrastructure', 'Deploy Version to QA', 'Promote Tested QA Digests to Production']

// how many workflows the section may name, and how long one name may be
export const actionsLimits = { workflows: 12, name: 100 } as const

// why a list of workflow names is refused, finishing a sentence that begins with config.actionsWorkflows, or null when it is fine. A name is trimmed and must be plain text; names are compared in any case, as GitHub's are matched (src/workflows.ts, namesWorkflow). The page keeps the same rule in public/settings-form.ts, which a test keeps in step
export const actionsWorkflowsProblem = (value: unknown): string | null => {
  if (!Array.isArray(value)) return 'must be a list of workflow names'
  if (value.length > actionsLimits.workflows) return `must name at most ${actionsLimits.workflows} workflows; it names ${value.length}`
  const seen: string[] = []
  for (const [index, name] of value.entries()) {
    const line = index + 1
    if (typeof name !== 'string') return `must hold workflow names as text; entry ${line} is not text`
    const trimmed = name.trim()
    if (trimmed === '') return `entry ${line} is empty`
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(trimmed)) return `entry ${line} must be plain text on one line`
    if ([...trimmed].length > actionsLimits.name) return `entry ${line} must be at most ${actionsLimits.name} characters`
    if (seen.includes(trimmed.toLowerCase())) return `entry ${line} repeats ${trimmed}`
    seen.push(trimmed.toLowerCase())
  }
  return null
}

const toActionsWorkflows = (value: unknown): string[] => {
  const problem = actionsWorkflowsProblem(value)
  return problem === null ? (value as string[]).map((name) => name.trim()) : fail(`config.actionsWorkflows ${problem}`)
}

// the same values as config.example.json; a test keeps the two in step
export const defaultConfig = (): Config => ({
  repo: 'Example-Freight/example-app',
  viewer: '',
  people: [],
  tickets: [
    {
      enabled: true,
      kind: 'jira',
      name: 'Jira',
      source: 'title-then-branch',
      pattern: '\\b[a-z]+-\\d+\\b',
      baseUrl: '',
      linkTemplate: '{baseUrl}/browse/{key}',
    },
    {
      enabled: true,
      kind: 'github-issues',
      name: 'GitHub',
      source: 'linked-issues',
      pattern: '',
      baseUrl: '',
      linkTemplate: 'https://github.com/{repo}/issues/{n}',
    },
  ],
  refreshSeconds: 300,
  idleMinutes: 90,
  todayStartsAt: 'local',
  bots: ['dependabot', 'renovate'],
  reportsDir: '~/agents/output',
  density: 'comfortable',
  timeFormat: '12h',
  actionsWorkflows: [...defaultActionsWorkflows],
  showAgentColumn: false,
  maxConcurrentReviews: 2,
  selfReviewOverCap: false,
  extraReviewInstructions: '',
  allowedHosts: [],
  agent: { runner: 'claude', claudeModel: defaultClaudeModel },
})

// the default instance ('') is the deployed app; a named one, such as dev, keeps folders of its own
export const instanceFolder = (instance: string): string => instance === '' ? 'pit-view' : `pit-view-${instance}`
export const configDir = (home: string, instance = ''): string => join(home, '.config', instanceFolder(instance))
export const configFile = (home: string, instance = ''): string => join(configDir(home, instance), 'config.json')
export const stateDir = (home: string, instance = ''): string => join(home, '.local', 'state', instanceFolder(instance))
export const cacheFile = (home: string, instance = ''): string => join(stateDir(home, instance), 'cache.sqlite')

// a path under home written with ~, as the pages show it
export const tildePath = (path: string, home: string): string => {
  if (path === home) return '~'
  if (path.startsWith(`${home}/`)) return `~/${path.slice(home.length + 1)}`
  return path
}

// '~' and '~/x' resolve against home; anything else is returned unchanged
export const expandHome = (path: string, home: string): string => {
  if (path === '~') return home
  if (path.startsWith('~/')) return join(home, path.slice(2))
  return path
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const fail = (message: string): never => {
  throw new ConfigError(message)
}

const str = (obj: Record<string, unknown>, key: string, where: string): string =>
  typeof obj[key] === 'string' ? obj[key] : fail(`${where}.${key} must be a string`)

const bool = (obj: Record<string, unknown>, key: string, where: string): boolean =>
  typeof obj[key] === 'boolean' ? obj[key] : fail(`${where}.${key} must be true or false`)

const oneOf = <T extends string | number>(obj: Record<string, unknown>, key: string, allowed: readonly T[], where: string): T =>
  allowed.includes(obj[key] as T) ? obj[key] as T : fail(`${where}.${key} must be one of ${allowed.join(', ')}`)

const list = (obj: Record<string, unknown>, key: string, where: string): unknown[] =>
  Array.isArray(obj[key]) ? obj[key] : fail(`${where}.${key} must be a list`)

// 0 turns idle off; otherwise from a few minutes, so reading a page is not mistaken for leaving
// it, to a day
export const idleRange = { min: 5, max: 1440 } as const

export const isIdleMinutes = (value: unknown): value is number =>
  Number.isInteger(value) && (value === 0 || ((value as number) >= idleRange.min && (value as number) <= idleRange.max))

const idleMinutes = (obj: Record<string, unknown>, where: string): number =>
  isIdleMinutes(obj.idleMinutes)
    ? obj.idleMinutes
    : fail(`${where}.idleMinutes must be 0 (never idle) or a whole number of minutes from ${idleRange.min} to ${idleRange.max}`)

// a whole number of 1 or more that a JSON number holds exactly, so the Settings page, which shows it in digits, can save back every cap kept here
export const isReviewCap = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1

// the auto-review daily limit alone may be 0, which means no limit; every other cap stays at 1 or more
export const isDailyLimit = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

const extraReviewInstructions = (obj: Record<string, unknown>, where: string): string => {
  const text = obj.extraReviewInstructions
  if (typeof text !== 'string') return fail(`${where}.extraReviewInstructions must be a string`)
  const problem = extraInstructionsProblem(text)
  return problem === null ? normalizeExtraInstructions(text) : fail(`${where}.extraReviewInstructions ${problem}`)
}

const maxConcurrentReviews = (obj: Record<string, unknown>, where: string): number =>
  isReviewCap(obj.maxConcurrentReviews) ? obj.maxConcurrentReviews : fail(`${where}.maxConcurrentReviews must be a whole number of 1 or more`)

const onlyKeys = (obj: Record<string, unknown>, allowed: readonly string[], where: string): void => {
  const extra = Object.keys(obj).find((key) => !allowed.includes(key))
  if (extra !== undefined) fail(`${where}.${extra} is not a known setting`)
}

const personKeys = ['login', 'alias', 'initials', 'color', 'avatar', 'jiraNames'] as const
const ticketKeys = ['enabled', 'kind', 'name', 'source', 'pattern', 'baseUrl', 'linkTemplate'] as const
const configKeys = [
  'repo', 'viewer', 'people', 'tickets', 'refreshSeconds', 'idleMinutes', 'todayStartsAt',
  'bots', 'reportsDir', 'density', 'timeFormat', 'actionsWorkflows', 'showAgentColumn', 'maxConcurrentReviews', 'selfReviewOverCap', 'extraReviewInstructions', 'allowedHosts', 'cloneDir', 'agent', 'models', 'decision', 'notifications', 'autoReview', 'autoReviewLogDays', 'autoReviewUnusedWorktrees', 'resumeSessionLimitMb', 'reviewerTimeoutMinutes', 'conductorWakeSeconds', 'dispatchUrl', 'work', 'homePage', 'sheet', 'research', 'context', 'router', 'queue',
] as const

// the decision setting: an object of confidence, a number above 0 and at most 1, and shadow, true or false, either left out for its default
const toDecision = (value: unknown): DecisionConfig => {
  if (!isObject(value)) return fail('config.decision must be an object with confidence and shadow')
  onlyKeys(value, ['confidence', 'shadow'], 'config.decision')
  const decision: DecisionConfig = {}
  if (value.confidence !== undefined) {
    const confidence = value.confidence
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence <= 0 || confidence > 1) fail('config.decision.confidence must be a number above 0 and at most 1')
    decision.confidence = confidence as number
  }
  if (value.shadow !== undefined) decision.shadow = typeof value.shadow === 'boolean' ? value.shadow : fail('config.decision.shadow must be true or false')
  return decision
}

// the days the auto-review log may keep: at least one, and at most a year
export const logDaysRange = { min: 1, max: 365 } as const

const toLogDays = (value: unknown): number =>
  Number.isInteger(value) && (value as number) >= logDaysRange.min && (value as number) <= logDaysRange.max
    ? value as number
    : fail(`config.autoReviewLogDays must be a whole number of days from ${logDaysRange.min} to ${logDaysRange.max}`)

// the cleanup of unused worktrees: after how many days unused one goes, and whether that runs while auto-review is off. Both are the owner's to decide, so neither has a default and the key takes both or is left out
export type UnusedWorktrees = { days: number, whenOff: boolean }
export const unusedDaysRange = { min: 1, max: 365 } as const

const toUnusedWorktrees = (value: unknown): UnusedWorktrees => {
  const path = 'config.autoReviewUnusedWorktrees'
  if (!isObject(value)) return fail(`${path} must be an object with days and whenOff`)
  onlyKeys(value, ['days', 'whenOff'], path)
  const days = wholeIn(value.days, unusedDaysRange, `${path}.days must be a whole number of days from ${unusedDaysRange.min} to ${unusedDaysRange.max}`)
  if (typeof value.whenOff !== 'boolean') return fail(`${path}.whenOff must be true or false`)
  return { days, whenOff: value.whenOff }
}

// the largest session file a re-review resumes, in megabytes (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session): a whole number from 1 to 1024, and 6 when the key is absent
export const defaultResumeSessionLimitMb = 6
export const resumeLimitRange = { min: 1, max: 1024 } as const

const toResumeLimit = (value: unknown): number =>
  Number.isInteger(value) && (value as number) >= resumeLimitRange.min && (value as number) <= resumeLimitRange.max
    ? value as number
    : fail(`config.resumeSessionLimitMb must be a whole number of megabytes from ${resumeLimitRange.min} to ${resumeLimitRange.max}`)

// the limit in bytes, where a megabyte is 1024 × 1024 bytes: a session file of exactly this size still resumes
export const resumeLimitBytes = (config: Pick<Config, 'resumeSessionLimitMb'>): number =>
  (config.resumeSessionLimitMb ?? defaultResumeSessionLimitMb) * 1024 * 1024

// how old a session may be and still be continued, in whole days: from 1 to 365, and 14 when the key is absent
export const defaultMaxSessionAgeDays = 14
export const sessionAgeRange = { min: 1, max: 365 } as const

const toContext = (value: unknown): ContextSettings => {
  if (!isObject(value)) return fail('config.context must be an object such as { "maxSessionAgeDays": 14 }')
  onlyKeys(value, ['maxSessionAgeDays'], 'config.context')
  if (value.maxSessionAgeDays === undefined) return {}
  return { maxSessionAgeDays: wholeIn(value.maxSessionAgeDays, sessionAgeRange, `config.context.maxSessionAgeDays must be a whole number of days from ${sessionAgeRange.min} to ${sessionAgeRange.max}`) }
}

// the fix router's numbers: rounds per PR, fixes at once, and minutes per fix
export const routerRanges = { maxRounds: { min: 1, max: 20 }, maxRunning: { min: 1, max: 10 }, timeoutMinutes: { min: 5, max: 240 } } as const

const toRouter = (value: unknown): RouterConfig => {
  if (!isObject(value)) return fail('config.router must be an object such as { "enabled": true, "policies": { "ci": "ask" } }')
  onlyKeys(value, ['enabled', 'policies', 'markReady', ...Object.keys(routerRanges)], 'config.router')
  const router: RouterConfig = {}
  if (value.enabled !== undefined) router.enabled = bool(value, 'enabled', 'config.router')
  if (value.policies !== undefined) {
    const { policies } = value
    if (!isObject(policies)) return fail('config.router.policies must be an object')
    onlyKeys(policies, routedKinds, 'config.router.policies')
    router.policies = Object.fromEntries(routedKinds.filter((kind) => policies[kind] !== undefined).map((kind) => [kind, oneOf(policies, kind, routerPolicies, 'config.router.policies')]))
  }
  if (value.markReady !== undefined) router.markReady = bool(value, 'markReady', 'config.router')
  for (const key of ['maxRounds', 'maxRunning', 'timeoutMinutes'] as const) {
    if (value[key] !== undefined) router[key] = wholeIn(value[key], routerRanges[key], `config.router.${key} must be a whole number from ${routerRanges[key].min} to ${routerRanges[key].max}`)
  }
  return router
}

// the work queue's numbers that have a range: builds at once, and the points ahead of pace
export const queueRanges = { maxBuilds: { min: 1, max: 10 }, usageGuard: { min: 0, max: 100 } } as const

export const defaultQueue = (): QueueSettings => ({
  enabled: false,
  activeHours: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '08:00', to: '18:00' },
  dailyLimit: 4,
  maxBuilds: 2,
  runners: ['claude', 'codex'],
  usageGuard: 10,
})

// each part may be left out for its default, and the default of enabled is off, so nothing left out can start a build
const toQueue = (value: unknown): QueueSettings => {
  const where = 'config.queue'
  if (!isObject(value)) return fail(`${where} must be an object such as { "enabled": true, "maxBuilds": 2 }`)
  onlyKeys(value, ['enabled', 'until', 'activeHours', 'dailyLimit', 'maxBuilds', 'runners', 'usageGuard'], where)
  const queue = defaultQueue()
  if (value.enabled !== undefined) queue.enabled = bool(value, 'enabled', where)
  if (value.until !== undefined) {
    const at = typeof value.until === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value.until) ? Date.parse(value.until) : NaN
    if (Number.isNaN(at)) fail(`${where}.until must be an instant such as 2026-01-05T18:00:00Z`)
    // the end of a switch-on that is not there says nothing
    if (queue.enabled) queue.until = new Date(at).toISOString()
  }
  if (value.activeHours !== undefined) queue.activeHours = toActiveHours(value.activeHours, `${where}.activeHours`)
  if (value.dailyLimit !== undefined) queue.dailyLimit = isDailyLimit(value.dailyLimit) ? value.dailyLimit : fail(`${where}.dailyLimit must be a whole number of 0 or more`)
  for (const key of ['maxBuilds', 'usageGuard'] as const) {
    if (value[key] !== undefined) queue[key] = wholeIn(value[key], queueRanges[key], `${where}.${key} must be a whole number from ${queueRanges[key].min} to ${queueRanges[key].max}`)
  }
  if (value.runners !== undefined) {
    const { runners } = value
    if (!Array.isArray(runners) || runners.length === 0 || runners.some((runner) => !runnerNames.includes(runner as RunnerName)) || new Set(runners).size !== runners.length) return fail(`${where}.runners must list claude, codex, or both, each once, in the order to try them`)
    queue.runners = runners as RunnerName[]
  }
  return queue
}

export const maxSessionAgeDaysOf = (config: Pick<Config, 'context'>): number => config.context?.maxSessionAgeDays ?? defaultMaxSessionAgeDays

// the longest project name the work key takes
export const workProjectMax = 200
// the longest client code the work key takes, Dispatch's own limit
export const workClientMax = 200
// the longest standing constraints the work key takes, and the longest branch template
export const workConstraintsMax = 10_000
export const branchTemplateMax = 100
export const defaultBranchTemplate = '{type}/{slug}-{mmdd}'
export const branchFields = ['type', 'slug', 'mmdd', 'id', 'ticket'] as const

// why a branch template is refused, finishing a sentence that names it, or null when it is fine. git judges the branch each build makes from it as well. The page keeps the same rule in public/settings-form.ts, which a test keeps in step
export const branchTemplateProblem = (value: string): string | null => {
  if (value.length > branchTemplateMax) return `must be at most ${branchTemplateMax} characters`
  const unknown = [...value.matchAll(/\{([^{}]*)\}/g)].find((match) => !(branchFields as readonly string[]).includes(match[1] ?? ''))
  if (unknown !== undefined) return `must use only {type}, {slug}, {mmdd}, {id}, and {ticket}, not ${unknown[0]}`
  if (!/\{(?:slug|id)\}/.test(value)) return 'must hold {slug} or {id}, so two work items never get one branch'
  const plain = value.replace(/\{[^{}]*\}/g, 'x')
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(plain) && !/\.\.|\/\/|\/\.|[./]$|\.lock(?:\/|$)/.test(plain) ? null : 'must make a valid branch name: letters, digits, and . _ - /, starting with a letter or digit'
}

// why a Dispatch base URL is refused, finishing a sentence that names it, or null when it is fine. The page keeps the same rule in public/settings-form.ts, which a test keeps in step
export const dispatchUrlProblem = (value: string): string | null => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'must be a full URL such as http://127.0.0.1:4200'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must start with http:// or https://'
  if (url.username !== '' || url.password !== '') return 'must not carry a user name or password'
  if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) return 'must not carry a query or a fragment'
  return null
}

// a present key carries both values; an empty pair is left out by the page, so it never reaches here
const toWork = (value: unknown): WorkSettings => {
  if (!isObject(value)) return fail('config.work must be an object such as { "dispatchUrl": "http://127.0.0.1:4200", "project": "Example" }')
  onlyKeys(value, ['dispatchUrl', 'project', 'client', 'constraints', 'branchTemplate'], 'work')
  const dispatchUrl = str(value, 'dispatchUrl', 'work').trim().replace(/\/+$/, '')
  const urlProblem = dispatchUrlProblem(dispatchUrl)
  if (urlProblem !== null) fail(`work.dispatchUrl ${urlProblem}`)
  const project = str(value, 'project', 'work').trim()
  if (project === '') fail('work.project must name the Dispatch project whose tasks are work items')
  if ([...project].length > workProjectMax) fail(`work.project must be at most ${workProjectMax} characters`)
  if (/[\u0000-\u001f\u007f]/.test(project)) fail('work.project must be plain text, with no control characters')
  const client = value.client === undefined ? '' : str(value, 'client', 'work').trim()
  if ([...client].length > workClientMax) fail(`work.client must be at most ${workClientMax} characters`)
  if (/[\u0000-\u001f\u007f]/.test(client)) fail('work.client must be plain text, with no control characters')
  const constraints = value.constraints === undefined ? '' : str(value, 'constraints', 'work').replace(/\r\n?/g, '\n').trim()
  if (constraints.length > workConstraintsMax) fail(`work.constraints must be at most ${workConstraintsMax} characters`)
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(constraints)) fail('work.constraints must be plain text, with no control characters but line breaks and tabs')
  const branchTemplate = value.branchTemplate === undefined ? '' : str(value, 'branchTemplate', 'work').trim()
  const templateProblem = branchTemplate === '' ? null : branchTemplateProblem(branchTemplate)
  if (templateProblem !== null) fail(`work.branchTemplate ${templateProblem}`)
  return { dispatchUrl, project, ...(client === '' ? {} : { client }), ...(constraints === '' ? {} : { constraints }), ...(branchTemplate === '' ? {} : { branchTemplate }) }
}

// a line of plain text of at most max characters, or the reason it is not
const plainSetting = (value: unknown, where: string, max = 200): string => {
  if (typeof value !== 'string') return fail(`${where} must be a string`)
  const text = value.trim()
  if (text === '') fail(`${where} must not be empty`)
  if ([...text].length > max) fail(`${where} must be at most ${max} characters`)
  if (/[\u0000-\u001f\u007f]/.test(text)) fail(`${where} must be plain text, with no control characters`)
  return text
}

const sheetColumnKeys = ['text', 'group', 'detail', 'weeks', 'status', 'evidence', 'refs'] as const

// the sheet key: the column mapping is checked here, and the columns against a file's header when pnpm intake:sheet reads one
const toSheet = (value: unknown): SheetSettings => {
  const where = 'config.sheet'
  if (!isObject(value)) return fail(`${where} must be an object such as { "sourceId": "statement-of-work", "columns": { "text": "Deliverable" } }`)
  onlyKeys(value, ['sourceId', 'title', 'url', 'columns', 'plan', 'ownGroup', 'ticketPattern'], where)
  if (!isObject(value.columns)) return fail(`${where}.columns must be an object naming the sheet's columns, with text at least`)
  const raw = value.columns
  onlyKeys(raw, sheetColumnKeys, `${where}.columns`)
  const columns: SheetColumns = { text: plainSetting(raw.text, `${where}.columns.text`) }
  for (const field of ['group', 'detail', 'weeks', 'status', 'evidence'] as const) {
    if (raw[field] !== undefined) columns[field] = plainSetting(raw[field], `${where}.columns.${field}`)
  }
  if (raw.refs !== undefined) {
    // one column or several
    const refs = typeof raw.refs === 'string' ? [raw.refs] : Array.isArray(raw.refs) ? raw.refs : fail(`${where}.columns.refs must be a column name or a list of them`)
    columns.refs = refs.map((name, index) => plainSetting(name, `${where}.columns.refs[${index}]`))
  }
  // the source id leads every row's key, so it is kept short enough to leave the slug its room in a 200-character key
  const sheet: SheetSettings = { sourceId: value.sourceId === undefined ? 'statement-of-work' : plainSetting(value.sourceId, `${where}.sourceId`, 60), columns }
  if (value.plan !== undefined) {
    if (!isObject(value.plan)) return fail(`${where}.plan must be an object such as { "columns": { "text": "Deliverable", "detail": ["Deliverable Detail", "Acceptance Criteria"] } }`)
    onlyKeys(value.plan, ['columns'], `${where}.plan`)
    if (!isObject(value.plan.columns)) return fail(`${where}.plan.columns must be an object naming the plan's text and detail columns`)
    const planColumns = value.plan.columns
    onlyKeys(planColumns, ['text', 'detail'], `${where}.plan.columns`)
    const detail = typeof planColumns.detail === 'string' ? [planColumns.detail] : Array.isArray(planColumns.detail) && planColumns.detail.length > 0 ? planColumns.detail : fail(`${where}.plan.columns.detail must be a column name or a list of them`)
    sheet.plan = { columns: { text: plainSetting(planColumns.text, `${where}.plan.columns.text`), detail: detail.map((name, index) => plainSetting(name, `${where}.plan.columns.detail[${index}]`)) } }
  }
  if (value.title !== undefined) sheet.title = plainSetting(value.title, `${where}.title`)
  if (value.url !== undefined) {
    const url = plainSetting(value.url, `${where}.url`, 2000)
    let parsed: URL | null = null
    try {
      parsed = new URL(url)
    } catch {
      parsed = null
    }
    if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) fail(`${where}.url must be an http or https address`)
    sheet.url = url
  }
  if (value.ownGroup !== undefined) sheet.ownGroup = plainSetting(value.ownGroup, `${where}.ownGroup`)
  if (value.ticketPattern !== undefined) {
    const pattern = plainSetting(value.ticketPattern, `${where}.ticketPattern`, 500)
    let matchesEmpty = false
    try {
      matchesEmpty = new RegExp(pattern, 'u').test('')
    } catch (error) {
      fail(`${where}.ticketPattern is not a regular expression: ${(error as Error).message}`)
    }
    if (matchesEmpty) fail(`${where}.ticketPattern must not match empty text`)
    sheet.ticketPattern = pattern
  }
  return sheet
}

// a reviewer may run from a minute to four hours, and the conductor wakes every 5 seconds to every 10 minutes
export const reviewerTimeoutRange = { min: 1, max: 240 } as const
export const conductorWakeRange = { min: 5, max: 600 } as const

const wholeIn = (value: unknown, range: { min: number, max: number }, why: string): number =>
  Number.isInteger(value) && (value as number) >= range.min && (value as number) <= range.max ? value as number : fail(why)

// a bare DNS name: dot-separated labels of letters, digits and inner hyphens, with no scheme,
// port, path or wildcard
const hostnamePattern = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/

export const isHostname = (value: string): boolean => hostnamePattern.test(value)

// trimmed, lowercased and without repeats; anything else than a bare host name is refused
const toAllowedHosts = (values: unknown[]): string[] => {
  const hosts: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') return fail('config.allowedHosts must hold strings')
    const name = value.trim().toLowerCase()
    if (!isHostname(name)) fail(`config.allowedHosts must hold bare host names such as pit.example.test, with no scheme, port or path; got ${value}`)
    if (!hosts.includes(name)) hosts.push(name)
  }
  return hosts
}

// a person's Jira display names, trimmed and once each in any case
const toJiraNames = (value: unknown, where: string): string[] => {
  if (!Array.isArray(value)) return fail(`${where} must be a list of names`)
  const names: string[] = []
  for (const entry of value) {
    const name = plainSetting(entry, where)
    if (!names.some((known) => known.toLowerCase() === name.toLowerCase())) names.push(name)
  }
  return names
}

// a Jira display name stands for one person, so a name two of them hold is refused
const toPeople = (values: unknown[]): Person[] => {
  const people = values.map(toPerson)
  const logins = people.map((person) => person.login.toLowerCase())
  logins.forEach((login, index) => {
    const first = logins.indexOf(login)
    if (first !== index) fail(`people[${index}].login repeats people[${first}]`)
  })
  const holders = new Map<string, number>()
  people.forEach((person, index) => {
    for (const name of person.jiraNames ?? []) {
      const holder = holders.get(name.toLowerCase())
      if (holder !== undefined) fail(`people[${index}].jiraNames must not hold ${name}, which people[${holder}] has`)
      holders.set(name.toLowerCase(), index)
    }
  })
  return people
}

const toPerson = (value: unknown, index: number): Person => {
  const where = `people[${index}]`
  if (!isObject(value)) return fail(`${where} must be an object`)
  onlyKeys(value, personKeys, where)
  const avatar = str(value, 'avatar', where)
  if (avatar !== 'initials' && avatar !== 'github' && !avatar.startsWith('~/')) {
    fail(`${where}.avatar must be initials, github, or a path under ~`)
  }
  const jiraNames = value.jiraNames === undefined ? [] : toJiraNames(value.jiraNames, `${where}.jiraNames`)
  return {
    login: str(value, 'login', where),
    alias: str(value, 'alias', where),
    initials: str(value, 'initials', where),
    color: str(value, 'color', where),
    avatar,
    ...(jiraNames.length === 0 ? {} : { jiraNames }),
  }
}

const toTicketSystem = (value: unknown, index: number): TicketSystem => {
  const where = `tickets[${index}]`
  if (!isObject(value)) return fail(`${where} must be an object`)
  onlyKeys(value, ticketKeys, where)
  const system: TicketSystem = {
    enabled: bool(value, 'enabled', where),
    kind: oneOf(value, 'kind', ['jira', 'github-issues', 'linear', 'template'], where),
    name: str(value, 'name', where),
    source: oneOf(value, 'source', ['title-then-branch', 'linked-issues'], where),
    pattern: str(value, 'pattern', where),
    baseUrl: str(value, 'baseUrl', where),
    linkTemplate: str(value, 'linkTemplate', where),
  }
  if (system.source === 'title-then-branch') {
    try {
      new RegExp(system.pattern, 'i')
    } catch {
      fail(`${where}.pattern is not a valid regular expression`)
    }
  }
  return system
}

const toNotifications = (value: unknown): Notifications => {
  if (!isObject(value)) return fail('config.notifications must be an object')
  onlyKeys(value, ['enabled', 'kinds', 'toasts'], 'notifications')
  const known = <K extends string>(key: 'kinds' | 'toasts', allowed: readonly K[], is: (kind: unknown) => kind is K): K[] => {
    const found: K[] = []
    for (const kind of list(value, key, 'notifications')) {
      if (!is(kind)) fail(`notifications.${key} must hold only ${allowed.join(', ')}; got ${typeof kind === 'string' ? kind : typeof kind}`)
      else if (!found.includes(kind)) found.push(kind)
    }
    return found
  }
  const kinds = known('kinds', bannerKinds, isBannerKind)
  const settings: Notifications = { enabled: bool(value, 'enabled', 'notifications'), kinds }
  if (value.toasts !== undefined) settings.toasts = known('toasts', notificationKinds, isNotificationKind)
  return settings
}

// an absolute path or one under ~; an empty value means unset
const toCloneDir = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return fail('config.cloneDir must be a string path, such as ~/dev/orbit')
  const path = value.trim()
  if (path === '') return undefined
  if (path !== '~' && !path.startsWith('~/') && !path.startsWith('/')) fail('config.cloneDir must be an absolute path or a path under ~, such as ~/dev/orbit')
  if (path.includes('\0')) fail('config.cloneDir must not contain a NUL character')
  return path
}

// the board's address: an http or https URL with no query, fragment or credentials, kept without a
// trailing slash; an empty value means unset
const toDispatchUrl = (value: unknown): string | undefined => {
  const problem = 'config.dispatchUrl must be an http or https address such as https://dispatch.example.test'
  if (typeof value !== 'string') return fail(problem)
  const text = value.trim()
  if (text === '') return undefined
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return fail(problem)
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') fail(problem)
  return url.href.replace(/\/+$/, '')
}

// a model name as Claude takes it after --model or Codex after -m; never a flag, never whitespace
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/

// absent means the default runner, so a config written before phase 2 still validates
const toAgent = (value: unknown): AgentSettings => {
  if (value === undefined) return { runner: 'claude', claudeModel: defaultClaudeModel }
  if (!isObject(value)) return fail('config.agent must be an object such as { "runner": "claude" }')
  onlyKeys(value, ['runner', 'claudeModel', 'codexModel', 'hermesProfile'], 'agent')
  const agent: AgentSettings = { runner: oneOf(value, 'runner', runnerNames, 'agent'), claudeModel: defaultClaudeModel }
  if (value.claudeModel !== undefined) {
    const model = str(value, 'claudeModel', 'agent').trim()
    if (model !== '') {
      if (!modelPattern.test(model)) fail('agent.claudeModel must be a model name such as sonnet or opus, with no spaces')
      agent.claudeModel = model
    }
  }
  if (value.codexModel !== undefined) {
    const model = str(value, 'codexModel', 'agent').trim()
    if (model !== '') {
      if (!modelPattern.test(model)) fail('agent.codexModel must be a model name such as gpt-6.1-terra, with no spaces')
      agent.codexModel = model
    }
  }
  if (value.hermesProfile !== undefined) {
    const profile = str(value, 'hermesProfile', 'agent')
    if (!/^[a-z0-9]{1,32}$/.test(profile)) fail('agent.hermesProfile must be lowercase letters and digits, such as pitview')
    agent.hermesProfile = profile
  }
  return agent
}

const autoReviewKeys = ['enabled', 'intervalMinutes', 'activeHours', 'others', 'own', 'dependabot', 'concurrency', 'dailyLimit', 'post'] as const

const clockTime = (obj: Record<string, unknown>, key: string, where: string): string => {
  const value = obj[key]
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : fail(`${where}.${key} must be a 24-hour time such as 09:00`)
}

const toActiveHours = (value: unknown, where = 'autoReview.activeHours'): ActiveHours => {
  if (!isObject(value)) return fail(`${where} must be an object`)
  onlyKeys(value, ['days', 'from', 'to'], where)
  const days = list(value, 'days', where)
  if (days.length === 0) fail(`${where}.days must list at least one day`)
  const known: WeekdayName[] = []
  for (const day of days) {
    if (!weekdayNames.includes(day as WeekdayName)) fail(`${where}.days must hold only ${weekdayNames.join(', ')}`)
    if (known.includes(day as WeekdayName)) fail(`${where}.days must not repeat a day`)
    known.push(day as WeekdayName)
  }
  const from = clockTime(value, 'from', where)
  const to = clockTime(value, 'to', where)
  // a window never crosses midnight
  if (from >= to) fail(`${where}.from must be before to`)
  return { days: known, from, to }
}

// a present key carries everything, as notifications does: nothing here falls back to a default that could turn something on
const toAutoReview = (value: unknown): AutoReviewSettings => {
  const where = 'autoReview'
  if (!isObject(value)) return fail('config.autoReview must be an object')
  onlyKeys(value, autoReviewKeys, where)
  if (!isObject(value.post)) return fail(`${where}.post must be an object`)
  onlyKeys(value.post, ['others', 'dependabot'], `${where}.post`)
  const interval = value.intervalMinutes
  if (!Number.isSafeInteger(interval) || (interval as number) < 5) fail(`${where}.intervalMinutes must be a whole number of 5 or more`)
  if (!isReviewCap(value.concurrency)) fail(`${where}.concurrency must be a whole number of 1 or more`)
  if (!isDailyLimit(value.dailyLimit)) fail(`${where}.dailyLimit must be a whole number of 0 or more`)
  return {
    enabled: bool(value, 'enabled', where),
    intervalMinutes: interval as number,
    activeHours: toActiveHours(value.activeHours),
    others: bool(value, 'others', where),
    own: bool(value, 'own', where),
    dependabot: bool(value, 'dependabot', where),
    concurrency: value.concurrency as number,
    dailyLimit: value.dailyLimit as number,
    post: { others: bool(value.post, 'others', `${where}.post`), dependabot: bool(value.post, 'dependabot', `${where}.post`) },
  }
}

// the rule a save applies and a read does not: Concurrent auto-reviews share the review cap, so they may not exceed maxConcurrentReviews. validateConfig runs on every file read and must not apply it, or a file already over the cap would stop loading
export const autoConcurrencyProblem = (config: Pick<Config, 'autoReview' | 'maxConcurrentReviews'>): string | null =>
  config.autoReview !== undefined && config.autoReview.concurrency > config.maxConcurrentReviews
    ? `autoReview.concurrency must be no more than maxConcurrentReviews (${config.maxConcurrentReviews})`
    : null

// checks a whole config (as PUT /api/config sends it) and returns a clean copy
export const validateConfig = (input: unknown): Config => {
  if (!isObject(input)) return fail('config must be a JSON object')
  onlyKeys(input, configKeys, 'config')
  const repo = str(input, 'repo', 'config')
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail('config.repo must look like owner/name')
  const cloneDir = input.cloneDir === undefined ? undefined : toCloneDir(input.cloneDir)
  const config: Config = {
    repo,
    viewer: str(input, 'viewer', 'config').trim(),
    people: toPeople(list(input, 'people', 'config')),
    tickets: list(input, 'tickets', 'config').map(toTicketSystem),
    refreshSeconds: oneOf(input, 'refreshSeconds', [60, 120, 300, 900], 'config'),
    idleMinutes: idleMinutes(input, 'config'),
    todayStartsAt: oneOf(input, 'todayStartsAt', ['local', 'utc'], 'config'),
    bots: list(input, 'bots', 'config').map((bot) => typeof bot === 'string' ? bot : fail('config.bots must hold strings')),
    reportsDir: str(input, 'reportsDir', 'config'),
    density: oneOf(input, 'density', ['comfortable', 'compact'], 'config'),
    timeFormat: oneOf(input, 'timeFormat', ['12h', '24h'], 'config'),
    actionsWorkflows: toActionsWorkflows(input.actionsWorkflows),
    showAgentColumn: bool(input, 'showAgentColumn', 'config'),
    maxConcurrentReviews: maxConcurrentReviews(input, 'config'),
    selfReviewOverCap: bool(input, 'selfReviewOverCap', 'config'),
    extraReviewInstructions: extraReviewInstructions(input, 'config'),
    allowedHosts: toAllowedHosts(list(input, 'allowedHosts', 'config')),
    // absent and empty both mean unset, and an unset cloneDir is left out of the file
    ...(cloneDir === undefined ? {} : { cloneDir }),
    agent: toAgent(input.agent),
  }
  if (input.models !== undefined) config.models = projectModels(input.models)
  if (input.decision !== undefined) config.decision = toDecision(input.decision)
  if (input.notifications !== undefined) config.notifications = toNotifications(input.notifications)
  if (input.autoReview !== undefined) config.autoReview = toAutoReview(input.autoReview)
  if (input.autoReviewLogDays !== undefined) config.autoReviewLogDays = toLogDays(input.autoReviewLogDays)
  if (input.autoReviewUnusedWorktrees !== undefined) config.autoReviewUnusedWorktrees = toUnusedWorktrees(input.autoReviewUnusedWorktrees)
  if (input.resumeSessionLimitMb !== undefined) config.resumeSessionLimitMb = toResumeLimit(input.resumeSessionLimitMb)
  if (input.work !== undefined) config.work = toWork(input.work)
  if (input.homePage !== undefined) config.homePage = oneOf(input, 'homePage', homePages, 'config')
  if (input.sheet !== undefined) config.sheet = toSheet(input.sheet)
  if (input.reviewerTimeoutMinutes !== undefined) config.reviewerTimeoutMinutes = wholeIn(input.reviewerTimeoutMinutes, reviewerTimeoutRange, `config.reviewerTimeoutMinutes must be a whole number of minutes from ${reviewerTimeoutRange.min} to ${reviewerTimeoutRange.max}`)
  if (input.conductorWakeSeconds !== undefined) config.conductorWakeSeconds = wholeIn(input.conductorWakeSeconds, conductorWakeRange, `config.conductorWakeSeconds must be a whole number of seconds from ${conductorWakeRange.min} to ${conductorWakeRange.max}`)
  const dispatchUrl = input.dispatchUrl === undefined ? undefined : toDispatchUrl(input.dispatchUrl)
  if (dispatchUrl !== undefined) config.dispatchUrl = dispatchUrl
  if (input.research !== undefined) config.research = toResearch(input.research)
  if (input.context !== undefined) config.context = toContext(input.context)
  if (input.router !== undefined) config.router = toRouter(input.router)
  if (input.queue !== undefined) config.queue = toQueue(input.queue)
  return config
}

// the research key: enabled and hours are both required, as for autoReview, so nothing falls back to a default that could start a run; runner is claude or codex, the two runners the research run starts on
const toResearch = (value: unknown): ResearchSettings => {
  if (!isObject(value)) return fail('config.research must be an object such as { "enabled": true, "hours": { "days": ["mon", "tue", "wed", "thu", "fri"], "from": "10:35", "to": "12:35" } }')
  onlyKeys(value, ['enabled', 'hours', 'runner'], 'research')
  const research: ResearchSettings = { enabled: bool(value, 'enabled', 'research'), hours: toActiveHours(value.hours, 'research.hours') }
  if (value.runner !== undefined) research.runner = value.runner === 'claude' || value.runner === 'codex' ? value.runner : fail('research.runner must be claude or codex')
  return research
}

export type LoadOptions = {
  file: string
  // asked only when the config names no viewer; the server passes the gh login lookup
  viewerLogin: () => Promise<string>
}

// the config as stored: a missing file means the defaults; a present file is merged over
// them key by key; an empty viewer stays empty (GET /api/config shows it that way)
export const readConfig = async (file: string): Promise<Config> => {
  let stored: unknown = {}
  try {
    stored = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new ConfigError(`cannot read ${file}: ${(error as Error).message}`)
    }
  }
  if (!isObject(stored)) throw new ConfigError(`${file} must hold a JSON object`)
  return validateConfig({ ...defaultConfig(), ...stored })
}

// the config in effect: readConfig with an empty viewer filled from the gh login
export const loadConfig = async ({ file, viewerLogin }: LoadOptions): Promise<Config> => {
  const config = await readConfig(file)
  if (config.viewer === '') config.viewer = (await viewerLogin()).trim()
  if (config.viewer === '') throw new ConfigError('no viewer configured and the gh login is empty')
  return config
}

// writes atomically through a temporary file next to the target
export const saveConfig = async (file: string, config: Config): Promise<Config> => {
  const valid = validateConfig(config)
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(valid, null, 2)}\n`, 'utf8')
  await rename(temp, file)
  return valid
}
