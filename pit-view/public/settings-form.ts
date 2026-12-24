// public/settings-form.ts
// the Settings page's pure logic: config to form and back, the checks made before saving, the
// server's refusals placed on their fields, people suggestions, and ticket samples
import type { AutoReviewView } from '../src/autoreview.ts'
import type { AutoReviewSettings, Config, HomePage, Person, QueueSettings, RoutedKind, RouterConfig, RouterPolicy, RunnerName, TicketSystem, WeekdayName } from '../src/config.ts'
import type { BannerKind, NotificationKind } from '../src/notify.ts'
import type { View } from '../src/poller.ts'
import type { WorkList } from '../src/work.ts'
import { indicatorWords } from './autoreviewbar.ts'
import type { Reading } from './autoreviewbar.ts'
import { formatCached, formatClock, formatWallClock } from './format.ts'
import { modelsErrors, modelsServerError, modelsSetting, toModelsForm } from './models-form.ts'
import type { ModelsForm } from './models-form.ts'

// the page posts here after a save, so an open dashboard rereads density and the agent column
export const configChannel = 'pit-view.config'

// where the default instance keeps the config, shown until /api/instance names the real file
export const configPathText = '~/.config/pit-view/config.json'

export type AvatarMode = 'initials' | 'github' | 'image'

// each row carries an id of its own, so a row keeps its elements while others come and go
export type PersonForm = {
  id: string
  login: string
  alias: string
  initials: string
  color: string
  avatarMode: AvatarMode
  // the image path under ~, used when avatarMode is image
  avatarPath: string
  // the Jira display names they appear under, one a line; empty for someone with none
  jiraNames: string
}

export type TicketForm = TicketSystem & { id: string }

export type Form = {
  repo: string
  viewer: string
  people: PersonForm[]
  tickets: TicketForm[]
  refreshSeconds: Config['refreshSeconds']
  // minutes as typed; 0 means never idle
  idleMinutes: string
  todayStartsAt: Config['todayStartsAt']
  // login substrings as typed: commas or new lines between them
  bots: string
  reportsDir: string
  // the Actions section's workflow names as typed, one per line
  actionsWorkflows: string
  density: Config['density']
  timeFormat: Config['timeFormat']
  showAgentColumn: boolean
  // the cap as typed: a whole number of 1 or more
  maxConcurrentReviews: string
  selfReviewOverCap: boolean
  extraReviewInstructions: string
  // the models setting (registry, fallback, and slots, section 1 of DESIGN.md), one control for each part (public/models-form.ts)
  models: ModelsForm
  notifyEnabled: boolean
  // the kinds with a macOS banner, and the kinds that toast in the page
  notifyKinds: BannerKind[]
  notifyToasts: NotificationKind[]
  // the clone folder as typed: an absolute path or one under ~, empty for none
  cloneDir: string
  // auto-review (section 10): the numbers as typed, the days in week order, the times as HH:MM
  autoEnabled: boolean
  autoInterval: string
  autoDays: WeekdayName[]
  autoFrom: string
  autoTo: string
  autoOthers: boolean
  autoOwn: boolean
  autoDependabot: boolean
  autoConcurrency: string
  autoDailyLimit: string
  autoPostOthers: boolean
  autoPostDependabot: boolean
  // work items (section 13 of DESIGN.md): Dispatch's base URL and the project's name as typed; both empty means work items are off
  workDispatchUrl: string
  workProject: string
  // the Dispatch client code the tasks Pit View makes are filed under; empty means none
  workClient: string
  // the standing constraints and the branch template of a build, empty for none and for the default (section 13 of DESIGN.md, Builds)
  workConstraints: string
  workBranchTemplate: string
  // what the address / shows: the PR page or the Board
  homePage: HomePage
  // the fix router (section 15 of DESIGN.md): its switch, each kind's policy, and its numbers as typed
  routerEnabled: RouterSwitch
  routerConflict: RouterPolicy
  routerSelfReview: RouterPolicy
  routerChangesRequested: RouterPolicy
  routerCi: RouterPolicy
  routerMarkReady: boolean
  routerMaxRounds: string
  routerMaxRunning: string
  routerTimeoutMinutes: string
  // the work queue (section 20 of DESIGN.md): its switch, its hours as auto-review's are kept, its numbers as typed, and the providers in the order it tries them, joined by commas
  queueEnabled: boolean
  queueDays: WeekdayName[]
  queueFrom: string
  queueTo: string
  queueDailyLimit: string
  queueMaxBuilds: string
  queueRunners: string
  queueUsageGuard: string
}

// unset is a config that does not say: the app runs the router and every other instance does not
export type RouterSwitch = 'unset' | 'on' | 'off'

export const routerSwitchChoices: readonly Choice<RouterSwitch>[] = [
  { value: 'unset', label: 'Default: on in the app, off in other instances' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
]
export const routerPolicyChoices: readonly Choice<RouterPolicy>[] = [
  { value: 'auto', label: 'Fix by itself (default)' },
  { value: 'ask', label: 'Ask me first' },
  { value: 'off', label: 'Leave alone' },
]

// the form fields of the kinds' policies
export const routerPolicyFields = { conflict: 'routerConflict', selfReview: 'routerSelfReview', changesRequested: 'routerChangesRequested', ci: 'routerCi' } as const satisfies Record<RoutedKind, keyof Form>
const routerKinds = Object.keys(routerPolicyFields) as RoutedKind[]

// the router's defaults and the ranges its numbers take, copies of routerDefaults in src/router.ts and routerRanges in src/config.ts, which a test keeps in step (the page cannot import those modules' code)
export const routerFormDefaults = { policy: 'auto', markReady: true, maxRounds: 5, maxRunning: 2, timeoutMinutes: 30 } as const
export const routerLimits = { maxRounds: { min: 1, max: 20 }, maxRunning: { min: 1, max: 10 }, timeoutMinutes: { min: 5, max: 240 } } as const
export const routerNumberFields = { maxRounds: 'routerMaxRounds', maxRunning: 'routerMaxRunning', timeoutMinutes: 'routerTimeoutMinutes' } as const
const routerNumbers = Object.keys(routerNumberFields) as (keyof typeof routerNumberFields)[]

const routerForm = (router: RouterConfig): Pick<Form, 'routerEnabled' | 'routerConflict' | 'routerSelfReview' | 'routerChangesRequested' | 'routerCi' | 'routerMarkReady' | 'routerMaxRounds' | 'routerMaxRunning' | 'routerTimeoutMinutes'> => ({
  routerEnabled: router.enabled === undefined ? 'unset' : router.enabled ? 'on' : 'off',
  routerConflict: router.policies?.conflict ?? routerFormDefaults.policy,
  routerSelfReview: router.policies?.selfReview ?? routerFormDefaults.policy,
  routerChangesRequested: router.policies?.changesRequested ?? routerFormDefaults.policy,
  routerCi: router.policies?.ci ?? routerFormDefaults.policy,
  routerMarkReady: router.markReady ?? routerFormDefaults.markReady,
  routerMaxRounds: String(router.maxRounds ?? routerFormDefaults.maxRounds),
  routerMaxRunning: String(router.maxRunning ?? routerFormDefaults.maxRunning),
  routerTimeoutMinutes: String(router.timeoutMinutes ?? routerFormDefaults.timeoutMinutes),
})

// each key only when the file holds it or it is not at its default, so a config that never had the key is saved as it was
const routerSetting = (form: Form, base: RouterConfig | undefined): RouterConfig | undefined => {
  const policies: Partial<Record<RoutedKind, RouterPolicy>> = {}
  for (const kind of routerKinds) {
    const policy = form[routerPolicyFields[kind]]
    if (policy !== routerFormDefaults.policy || base?.policies?.[kind] !== undefined) policies[kind] = policy
  }
  const router: RouterConfig = {
    ...(form.routerEnabled === 'unset' ? {} : { enabled: form.routerEnabled === 'on' }),
    ...(Object.keys(policies).length === 0 && base?.policies === undefined ? {} : { policies }),
    ...(form.routerMarkReady !== routerFormDefaults.markReady || base?.markReady !== undefined ? { markReady: form.routerMarkReady } : {}),
  }
  for (const key of routerNumbers) {
    const value = parseWhole(form[routerNumberFields[key]])
    if (value !== routerFormDefaults[key] || base?.[key] !== undefined) router[key] = value
  }
  return base === undefined && Object.keys(router).length === 0 ? undefined : router
}

const routerErrors = (form: Form): FieldError[] => routerNumbers.flatMap((key): FieldError[] => {
  const value = parseWhole(form[routerNumberFields[key]])
  const { min, max } = routerLimits[key]
  return value >= min && value <= max ? [] : [{ field: routerNumberFields[key], message: `Use a whole number from ${min} to ${max}.` }]
})

// the server's router paths and the fields they land on
const routerFields: Readonly<Record<string, string>> = { enabled: 'routerEnabled', markReady: 'routerMarkReady', ...routerNumberFields, ...Object.fromEntries(routerKinds.map((kind) => [`policies.${kind}`, routerPolicyFields[kind]])) }

// the work queue's defaults and the ranges its numbers take, copies of defaultQueue and queueRanges in src/config.ts, which a test keeps in step (the page cannot import that module's code)
export const queueFormDefaults: QueueSettings = {
  enabled: false,
  activeHours: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '08:00', to: '18:00' },
  dailyLimit: 4,
  maxBuilds: 2,
  runners: ['claude', 'codex'],
  usageGuard: 10,
}
export const queueLimits = { maxBuilds: { min: 1, max: 10 }, usageGuard: { min: 0, max: 100 } } as const
export const queueRunnerChoices: readonly Choice<string>[] = [
  { value: 'claude,codex', label: 'Claude, then Codex (default)' },
  { value: 'codex,claude', label: 'Codex, then Claude' },
  { value: 'claude', label: 'Claude only' },
  { value: 'codex', label: 'Codex only' },
]

const queueForm = (queue: QueueSettings): Pick<Form, 'queueEnabled' | 'queueDays' | 'queueFrom' | 'queueTo' | 'queueDailyLimit' | 'queueMaxBuilds' | 'queueRunners' | 'queueUsageGuard'> => ({
  queueEnabled: queue.enabled,
  queueDays: inWeekOrder(queue.activeHours.days),
  queueFrom: queue.activeHours.from,
  queueTo: queue.activeHours.to,
  queueDailyLimit: String(queue.dailyLimit),
  queueMaxBuilds: String(queue.maxBuilds),
  queueRunners: queue.runners.join(','),
  queueUsageGuard: String(queue.usageGuard),
})

// left out when the file has none and everything is at its default. The end of a switch-on is the header's to choose: it is kept while the switch stays on, and a switch turned on here has none
const queueSetting = (form: Form, base: QueueSettings | undefined): QueueSettings | undefined => {
  const queue: QueueSettings = {
    enabled: form.queueEnabled,
    ...(form.queueEnabled && base?.enabled === true && base.until !== undefined ? { until: base.until } : {}),
    activeHours: { days: inWeekOrder(form.queueDays), from: form.queueFrom.trim(), to: form.queueTo.trim() },
    dailyLimit: parseWhole(form.queueDailyLimit),
    maxBuilds: parseWhole(form.queueMaxBuilds),
    runners: form.queueRunners.split(',') as RunnerName[],
    usageGuard: parseWhole(form.queueUsageGuard),
  }
  return base === undefined && JSON.stringify(queue) === JSON.stringify(queueFormDefaults) ? undefined : queue
}

// the header's switch may have been turned since the page was read, by the owner in another tab or by its own end: a save that leaves the switch alone keeps it as the server has it now, so it never undoes that
export const keepQueueSwitch = (config: Config, form: Pick<Form, 'queueEnabled'>, saved: Config, now: Config): Config => {
  if (form.queueEnabled !== (saved.queue?.enabled ?? false)) return config
  const rest = config.queue ?? now.queue
  if (rest === undefined) return config
  const { until: _until, ...queue } = rest
  const until = now.queue?.enabled === true ? now.queue.until : undefined
  return { ...config, queue: { ...queue, enabled: now.queue?.enabled ?? false, ...(until === undefined ? {} : { until }) } }
}

const queueErrors = (form: Form): FieldError[] => {
  const errors: FieldError[] = []
  if (form.queueDays.length === 0) errors.push({ field: 'queueDays', message: 'Choose at least one day.' })
  const [from, to] = [form.queueFrom.trim(), form.queueTo.trim()]
  if (!clockPattern.test(from)) errors.push({ field: 'queueFrom', message: 'Use a 24-hour time such as 09:00.' })
  if (!clockPattern.test(to)) errors.push({ field: 'queueTo', message: 'Use a 24-hour time such as 09:00.' })
  else if (clockPattern.test(from) && from >= to) errors.push({ field: 'queueTo', message: 'Must be after the start time.' })
  const daily = parseWhole(form.queueDailyLimit)
  if (!(Number.isSafeInteger(daily) && daily >= 0)) errors.push({ field: 'queueDailyLimit', message: 'Use a whole number of 0 or more.' })
  for (const [key, field] of [['maxBuilds', 'queueMaxBuilds'], ['usageGuard', 'queueUsageGuard']] as const) {
    const value = parseWhole(form[field])
    const { min, max } = queueLimits[key]
    if (!(value >= min && value <= max)) errors.push({ field, message: `Use a whole number from ${min} to ${max}.` })
  }
  return errors
}

// the server's queue paths and the fields they land on
const queueFields: Readonly<Record<string, string>> = {
  enabled: 'queueEnabled', 'activeHours.days': 'queueDays', 'activeHours.from': 'queueFrom', 'activeHours.to': 'queueTo',
  dailyLimit: 'queueDailyLimit', maxBuilds: 'queueMaxBuilds', runners: 'queueRunners', usageGuard: 'queueUsageGuard',
}

// what the switch's saved end says under it; null when it has none
export const queueUntilText = (form: Pick<Form, 'queueEnabled'>, saved: Config, nowMs: number): string | null => {
  const until = saved.queue?.enabled === true ? saved.queue.until : undefined
  if (!form.queueEnabled || until === undefined) return null
  return Date.parse(until) <= nowMs ? 'The time it was on until has come, so it is off.' : `On until ${formatCached(until, nowMs)}, as chosen in the header. It turns itself off then.`
}

export const queueSummary = (form: Pick<Form, 'queueDays' | 'queueFrom' | 'queueTo'>, timeZone: string): string => {
  const [from, to] = [form.queueFrom.trim(), form.queueTo.trim()]
  if (form.queueDays.length === 0 || !clockPattern.test(from) || !clockPattern.test(to) || from >= to) return 'Fix the hours above to see when builds start.'
  return `Starts builds ${dayWords(form.queueDays)}, from ${formatWallClock(from)} until ${formatWallClock(to)}, in this computer's time zone (${timeZone}). A build that is running then finishes.`
}

// the autoReview defaults, a copy of defaultAutoReview in src/autoreview.ts, which a test keeps in step (the page cannot import that module's code)
export const autoDefaults: AutoReviewSettings = {
  enabled: false,
  intervalMinutes: 15,
  activeHours: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '09:00', to: '18:00' },
  others: true,
  own: false,
  dependabot: false,
  concurrency: 1,
  dailyLimit: 10,
  post: { others: false, dependabot: false },
}

// the days as the page lists and saves them, Sunday first, the order of weekdayNames in src/config.ts
export const weekdayChoices: readonly { value: WeekdayName, label: string }[] = [
  { value: 'sun', label: 'Sun' }, { value: 'mon', label: 'Mon' }, { value: 'tue', label: 'Tue' }, { value: 'wed', label: 'Wed' },
  { value: 'thu', label: 'Thu' }, { value: 'fri', label: 'Fri' }, { value: 'sat', label: 'Sat' },
]

const inWeekOrder = (days: readonly WeekdayName[]): WeekdayName[] => weekdayChoices.map((day) => day.value).filter((day) => days.includes(day))

// the notification kinds in the order the page lists them; the same names as notificationKinds in src/notify.ts, and banner as its bannerKinds, which a test keeps in step (the page cannot import that module's code)
type NotifyChoice = { label: string, hint: string } & ({ kind: BannerKind, banner: true } | { kind: Exclude<NotificationKind, BannerKind>, banner: false })
export const notifyChoices: readonly NotifyChoice[] = [
  { kind: 'changesRequested', banner: true, label: 'Changes requested on your PR', hint: 'A PR of yours moves to Changes requested.' },
  { kind: 'readyToMerge', banner: true, label: 'Your PR is ready to merge', hint: 'A PR of yours reaches the Ready to merge state.' },
  { kind: 'reviewRequested', banner: true, label: 'Review requested of you', hint: 'Someone else\'s PR newly asks for your review.' },
  { kind: 'newForReview', banner: false, label: 'PR awaiting your review', hint: 'Someone else\'s PR that you have not reviewed arrives in, or first moves to, Your move. It has no desktop banner.' },
  { kind: 'ciFailing', banner: true, label: 'CI failing on your PR', hint: 'A PR of yours starts failing checks.' },
  { kind: 'runFinished', banner: true, label: 'Review session finished', hint: 'A review session finishes, whether or not it posted, or fails. Its banner also covers the three kinds below that name how one ended.' },
  { kind: 'runNeedsInput', banner: true, label: 'Review session waiting for input', hint: 'A review session stops with a question for you.' },
  { kind: 'postBlocked', banner: false, label: 'Review done, post blocked', hint: 'A review finished and a permission check refused its post. The report is saved, and the drawer offers Post it.' },
  { kind: 'postFailed', banner: false, label: 'Review done, post failed', hint: 'A review finished and its post to GitHub failed. Nothing tries it again by itself.' },
  { kind: 'commandDenied', banner: false, label: 'Command denied in a session', hint: 'A session failed because a tool call other than a lone post was denied.' },
]

// the kinds that toast while the config has no list; the same as toastDefaults in src/notify.ts, which a test keeps in step
export const toastDefaults: readonly NotificationKind[] = ['runNeedsInput', 'postFailed', 'commandDenied']

// turning banners on starts with every kind that has one selected
const allKinds: BannerKind[] = notifyChoices.flatMap((choice) => choice.banner ? [choice.kind] : [])

export type MakeId = () => string

export const toForm = (config: Config, makeId: MakeId): Form => ({
  repo: config.repo,
  viewer: config.viewer,
  people: config.people.map((person) => personForm(person, makeId())),
  tickets: config.tickets.map((system) => ({ ...system, id: makeId() })),
  refreshSeconds: config.refreshSeconds,
  idleMinutes: String(config.idleMinutes),
  todayStartsAt: config.todayStartsAt,
  bots: config.bots.join(', '),
  reportsDir: config.reportsDir,
  actionsWorkflows: (config.actionsWorkflows ?? []).join('\n'),
  density: config.density,
  timeFormat: config.timeFormat,
  showAgentColumn: config.showAgentColumn,
  maxConcurrentReviews: String(config.maxConcurrentReviews),
  selfReviewOverCap: config.selfReviewOverCap,
  extraReviewInstructions: config.extraReviewInstructions,
  models: toModelsForm(config.models, makeId),
  notifyEnabled: config.notifications?.enabled ?? false,
  notifyKinds: config.notifications?.kinds ?? allKinds,
  notifyToasts: [...config.notifications?.toasts ?? toastDefaults],
  cloneDir: config.cloneDir ?? '',
  ...autoForm(config.autoReview ?? autoDefaults),
  workDispatchUrl: config.work?.dispatchUrl ?? '',
  workProject: config.work?.project ?? '',
  workClient: config.work?.client ?? '',
  workConstraints: config.work?.constraints ?? '',
  workBranchTemplate: config.work?.branchTemplate ?? '',
  homePage: config.homePage ?? 'prs',
  ...routerForm(config.router ?? {}),
  ...queueForm(config.queue ?? queueFormDefaults),
})

const autoForm = (auto: AutoReviewSettings): Pick<Form, 'autoEnabled' | 'autoInterval' | 'autoDays' | 'autoFrom' | 'autoTo' | 'autoOthers' | 'autoOwn' | 'autoDependabot' | 'autoConcurrency' | 'autoDailyLimit' | 'autoPostOthers' | 'autoPostDependabot'> => ({
  autoEnabled: auto.enabled,
  autoInterval: String(auto.intervalMinutes),
  autoDays: inWeekOrder(auto.activeHours.days),
  autoFrom: auto.activeHours.from,
  autoTo: auto.activeHours.to,
  autoOthers: auto.others,
  autoOwn: auto.own,
  autoDependabot: auto.dependabot,
  autoConcurrency: String(auto.concurrency),
  autoDailyLimit: String(auto.dailyLimit),
  autoPostOthers: auto.post.others,
  autoPostDependabot: auto.post.dependabot,
})

const personForm = (person: Person, id: string): PersonForm => {
  const mode: AvatarMode = person.avatar === 'initials' || person.avatar === 'github' ? person.avatar : 'image'
  return {
    id,
    login: person.login,
    alias: person.alias,
    initials: person.initials,
    color: person.color,
    avatarMode: mode,
    avatarPath: mode === 'image' ? person.avatar : '',
    jiraNames: (person.jiraNames ?? []).join('\n'),
  }
}

// one name a line, since a display name may hold a comma; trimmed, and once each in any case
export const parseJiraNames = (text: string): string[] => {
  const names: string[] = []
  for (const line of text.split(/\r\n?|\n/)) {
    const name = line.trim()
    if (name !== '' && !names.some((known) => known.toLowerCase() === name.toLowerCase())) names.push(name)
  }
  return names
}

export const parseBots = (text: string): string[] => {
  const bots: string[] = []
  for (const part of text.split(/[,\n]/)) {
    const bot = part.trim()
    if (bot !== '' && !bots.some((seen) => seen.toLowerCase() === bot.toLowerCase())) bots.push(bot)
  }
  return bots
}

// one name per line, each trimmed; blank lines are not names. Repeats are kept, so the check can name them rather than the save quietly dropping one
export const parseActionsWorkflows = (text: string): string[] =>
  text.split(/\r\n?|\n|[\u2028\u2029]/).map((line) => line.trim()).filter((line) => line !== '')

// the same limits and rule as actionsLimits and actionsWorkflowsProblem in src/config.ts, which a test keeps in step (the page cannot import that module's code); the words are the page's, and a line is counted among the names, blank lines left out
export const actionsLimits = { workflows: 12, name: 100 } as const

export const actionsWorkflowsError = (text: string): string | null => {
  const names = parseActionsWorkflows(text)
  if (names.length > actionsLimits.workflows) return `Name at most ${actionsLimits.workflows} workflows; this names ${names.length}.`
  const seen: string[] = []
  for (const [index, name] of names.entries()) {
    if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) return `Name ${index + 1} must be plain text.`
    if ([...name].length > actionsLimits.name) return `Name ${index + 1} is longer than ${actionsLimits.name} characters.`
    if (seen.includes(name.toLowerCase())) return `${name} is listed twice.`
    seen.push(name.toLowerCase())
  }
  return null
}

// the same range as idleRange in src/config.ts, which a test keeps in step
export const idleLimits = { min: 5, max: 1440 } as const

// whole minutes only; anything else is NaN, which the checks refuse before a save
export const parseIdleMinutes = (text: string): number => {
  const value = text.trim()
  return /^\d{1,5}$/.test(value) ? Number(value) : Number.NaN
}

// a whole number of reviews; anything else is NaN, which the checks refuse before a save
export const parseMaxReviews = (text: string): number => {
  const value = text.trim()
  return /^\d+$/.test(value) ? Number(value) : Number.NaN
}

// a whole number as typed; anything else is NaN, which the checks refuse before a save
const parseWhole = (text: string): number => parseMaxReviews(text)

// the same rule and the same words as normalizeExtraInstructions and extraInstructionsProblem in src/config.ts, which a test keeps in step (the page cannot import that module's code)
const extraBreaks = /\r\n?|[\u2028\u2029]/g

export const normalizeExtra = (text: string): string => text.replace(extraBreaks, '\n').trim()

const extraProblem = (text: string): string | null => {
  const characters = [...text.replace(extraBreaks, '\n')]
  const at = characters.findIndex((character) => /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(character))
  if (at >= 0) return `Must be plain text: character ${at + 1} is the control character U+${(characters[at] as string).charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}, and only line breaks and tabs are allowed.`
  const length = [...normalizeExtra(text)].length
  return length > 2000 ? `Must be at most 2,000 characters; it has ${length.toLocaleString('en-US')}.` : null
}

// the size limit a re-review resumes under when the config does not say: a copy of defaultResumeSessionLimitMb in src/config.ts, which a test keeps in step (the page cannot import that module's code)
export const defaultResumeLimitMb = 6

// Keys and status' read-only line for resumeSessionLimitMb, as saved: the megabytes, and whether they are the default
export const resumeLimitText = (mb: number | undefined): string => mb === undefined ? `${defaultResumeLimitMb} MB (the default)` : `${mb} MB`

// a review in tandem's reviewer timeout and conductor wake when the config does not say: copies of defaultReviewerTimeoutMinutes and defaultConductorWakeSeconds in src/tandem.ts, which a test keeps in step
export const defaultTimeoutMinutes = 30
export const defaultWakeSeconds = 30

// Keys and status' read-only lines for reviewerTimeoutMinutes and conductorWakeSeconds, as saved, and whether each is the default
export const reviewerTimeoutText = (minutes: number | undefined): string => minutes === undefined ? `${defaultTimeoutMinutes} minutes (the default)` : `${minutes} minute${minutes === 1 ? '' : 's'}`
export const conductorWakeText = (seconds: number | undefined): string => seconds === undefined ? `${defaultWakeSeconds} seconds (the default)` : `${seconds} seconds`

// the config PUT /api/config receives: only known keys, trimmed; settings the page does not edit (allowedHosts, agent, decision, autoReviewLogDays, autoReviewUnusedWorktrees, resumeSessionLimitMb, reviewerTimeoutMinutes, conductorWakeSeconds, dispatchUrl, sheet, research, and context) are carried over from the config it loaded
export const toConfig = (form: Form, base: Config): Config => {
  const config: Config = {
    repo: form.repo.trim(),
    viewer: form.viewer.trim(),
    people: form.people.map((person) => {
      const jiraNames = parseJiraNames(person.jiraNames)
      return {
        login: person.login.trim(),
        alias: person.alias.trim(),
        initials: person.initials.trim(),
        color: person.color.trim(),
        avatar: person.avatarMode === 'image' ? person.avatarPath.trim() : person.avatarMode,
        // left out when empty, as the server reads it
        ...(jiraNames.length === 0 ? {} : { jiraNames }),
      }
    }),
    tickets: form.tickets.map(({ id: _id, ...system }) => ({
      ...system,
      name: system.name.trim(),
      pattern: system.pattern.trim(),
      baseUrl: system.baseUrl.trim(),
      linkTemplate: system.linkTemplate.trim(),
    })),
    refreshSeconds: form.refreshSeconds,
    idleMinutes: parseIdleMinutes(form.idleMinutes),
    todayStartsAt: form.todayStartsAt,
    bots: parseBots(form.bots),
    reportsDir: form.reportsDir.trim(),
    density: form.density,
    timeFormat: form.timeFormat,
    actionsWorkflows: parseActionsWorkflows(form.actionsWorkflows),
    showAgentColumn: form.showAgentColumn,
    maxConcurrentReviews: parseMaxReviews(form.maxConcurrentReviews),
    selfReviewOverCap: form.selfReviewOverCap,
    extraReviewInstructions: normalizeExtra(form.extraReviewInstructions),
    allowedHosts: base.allowedHosts,
    // an empty clone folder is left out, as the server reads it
    ...(form.cloneDir.trim() === '' ? {} : { cloneDir: form.cloneDir.trim() }),
    agent: base.agent,
  }
  // every part at its default means the built-in models and leaves the key out
  const models = modelsSetting(form.models)
  if (models !== undefined) config.models = models
  // absent means off, so a config that never had the key and a form still at that default leave it out
  const kinds = allKinds.filter((kind) => form.notifyKinds.includes(kind))
  const untouched = !form.notifyEnabled && kinds.length === allKinds.length
  // a list at the defaults is left out unless the file holds one, so an old config is saved as it was
  const toasts = notifyChoices.map((choice) => choice.kind).filter((kind) => form.notifyToasts.includes(kind))
  const ownToasts = base.notifications?.toasts !== undefined || JSON.stringify(toasts) !== JSON.stringify(toastDefaults)
  if (base.notifications !== undefined || !untouched || ownToasts) config.notifications = { enabled: form.notifyEnabled, kinds, ...(ownToasts ? { toasts } : {}) }
  // absent means off, so a config that never had the key and a form still at the defaults leave it out
  const auto = autoSettings(form)
  if (base.autoReview !== undefined || JSON.stringify(auto) !== JSON.stringify(autoDefaults)) config.autoReview = auto
  // the log's days are not on the page; a value in the file is carried over, and an absent one stays absent
  if (base.autoReviewLogDays !== undefined) config.autoReviewLogDays = base.autoReviewLogDays
  // so are a review in tandem's reviewer timeout and conductor wake
  if (base.reviewerTimeoutMinutes !== undefined) config.reviewerTimeoutMinutes = base.reviewerTimeoutMinutes
  if (base.conductorWakeSeconds !== undefined) config.conductorWakeSeconds = base.conductorWakeSeconds
  if (base.autoReviewUnusedWorktrees !== undefined) config.autoReviewUnusedWorktrees = base.autoReviewUnusedWorktrees
  if (base.resumeSessionLimitMb !== undefined) config.resumeSessionLimitMb = base.resumeSessionLimitMb
  // both empty leaves work items off and the key out
  const dispatchUrl = form.workDispatchUrl.trim().replace(/\/+$/, '')
  const project = form.workProject.trim()
  const client = form.workClient.trim()
  const constraints = form.workConstraints.replace(/\r\n?/g, '\n').trim()
  const branchTemplate = form.workBranchTemplate.trim()
  if (dispatchUrl !== '' || project !== '') config.work = { dispatchUrl, project, ...(client === '' ? {} : { client }), ...(constraints === '' ? {} : { constraints }), ...(branchTemplate === '' ? {} : { branchTemplate }) }
  if (base.dispatchUrl !== undefined) config.dispatchUrl = base.dispatchUrl
  // the PR page, the default, leaves the key out unless the file holds one
  if (form.homePage !== 'prs' || base.homePage !== undefined) config.homePage = form.homePage
  // and the decision model's confidence and shadow switch (section 18 of DESIGN.md)
  if (base.decision !== undefined) config.decision = { ...base.decision }
  // and the statement of work's column mapping, which is edited in config.json (section 16 of DESIGN.md, The statement of work)
  if (base.sheet !== undefined) config.sheet = base.sheet
  // and the research run's schedule (section 16 of DESIGN.md, Research on register lines), which is set in the file
  if (base.research !== undefined) config.research = { ...base.research, hours: { ...base.research.hours, days: [...base.research.hours.days] } }
  // and how old a session may be and still be continued (section 14 of DESIGN.md, The context rule)
  if (base.context !== undefined) config.context = { ...base.context }
  const router = routerSetting(form, base.router)
  if (router !== undefined) config.router = router
  const queue = queueSetting(form, base.queue)
  if (queue !== undefined) config.queue = queue
  return config
}

const autoSettings = (form: Form): AutoReviewSettings => ({
  enabled: form.autoEnabled,
  intervalMinutes: parseWhole(form.autoInterval),
  activeHours: { days: inWeekOrder(form.autoDays), from: form.autoFrom.trim(), to: form.autoTo.trim() },
  others: form.autoOthers,
  own: form.autoOwn,
  dependabot: form.autoDependabot,
  concurrency: parseWhole(form.autoConcurrency),
  dailyLimit: parseWhole(form.autoDailyLimit),
  post: { others: form.autoPostOthers, dependabot: form.autoPostDependabot },
})

// unsaved changes: the form differs from the saved config once both are normalized the same way
export const isDirty = (form: Form, saved: Config): boolean =>
  JSON.stringify(toConfig(form, saved)) !== JSON.stringify(toConfig(toForm(saved, () => ''), saved))

// the settings whose change starts a config cycle; the same list as cycleKeys in src/poller.ts
export const refreshKeys = ['repo', 'viewer', 'people', 'tickets', 'bots', 'actionsWorkflows'] as const

export const needsRefresh = (before: Config, after: Config): boolean =>
  refreshKeys.some((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))

// fields and their errors

// 'repo', 'people.0.login', 'tickets.1.pattern': a form field, by list position
export type FieldKey = string

export type FieldError = { field: FieldKey | null, message: string }

// the element ids a field and its error message use
export const fieldId = (field: FieldKey): string => `f-${field.replaceAll('.', '-')}`
export const errorId = (field: FieldKey): string => `${fieldId(field)}-error`

const repoPattern = /^[\w.-]+\/[\w.-]+$/
const colorPattern = /^#[0-9A-Fa-f]{6}$/
const imagePattern = /\.(?:png|jpe?g|gif|webp|avif)$/i
const urlPattern = /^https?:\/\/\S+$/i
const placeholders = new Set(['baseUrl', 'key', 'repo', 'n'])

const regexError = (pattern: string): string | null => {
  try {
    new RegExp(pattern, 'i')
    return null
  } catch {
    return 'Not a valid regular expression.'
  }
}

// the same rules as toJiraNames and toPeople in src/config.ts, which a test keeps in step: plain text of at most 200 characters, and no name an earlier person has
const jiraNamesError = (text: string, earlier: readonly PersonForm[]): string | null => {
  for (const [index, name] of parseJiraNames(text).entries()) {
    if (/[\u0000-\u001f\u007f]/.test(name)) return `Name ${index + 1} must be plain text.`
    if ([...name].length > 200) return `Name ${index + 1} is longer than 200 characters.`
    const holder = earlier.findIndex((other) => parseJiraNames(other.jiraNames).some((known) => known.toLowerCase() === name.toLowerCase()))
    if (holder >= 0) return `${name} is already person ${holder + 1}\u2019s name.`
  }
  return null
}

const personErrors = (person: PersonForm, index: number, people: readonly PersonForm[]): FieldError[] => {
  const at = (name: string, message: string): FieldError => ({ field: `people.${index}.${name}`, message })
  const errors: FieldError[] = []
  const login = person.login.trim()
  if (login === '') errors.push(at('login', 'Enter the GitHub login, or remove this person.'))
  else if (/\s/.test(login)) errors.push(at('login', 'A GitHub login has no spaces.'))
  else if (people.slice(0, index).some((other) => other.login.trim().toLowerCase() === login.toLowerCase())) {
    errors.push(at('login', 'This login is already listed above.'))
  }
  if (person.alias.trim() === '') errors.push(at('alias', 'Enter the name to show in place of the login.'))
  const initials = person.initials.trim()
  if (initials === '' || [...initials].length > 3) errors.push(at('initials', 'Use one to three characters.'))
  if (!colorPattern.test(person.color.trim())) errors.push(at('color', 'Pick a color: # and six hex digits.'))
  if (person.avatarMode === 'image') {
    const path = person.avatarPath.trim()
    if (!path.startsWith('~/')) errors.push(at('avatarPath', 'Give a path under your home folder, starting with ~/.'))
    else if (!imagePattern.test(path)) errors.push(at('avatarPath', 'Use a PNG, JPEG, GIF, WebP or AVIF image.'))
  }
  const names = jiraNamesError(person.jiraNames, people.slice(0, index))
  if (names !== null) errors.push(at('jiraNames', names))
  return errors
}

const ticketErrors = (system: TicketForm, index: number): FieldError[] => {
  const at = (name: string, message: string): FieldError => ({ field: `tickets.${index}.${name}`, message })
  const errors: FieldError[] = []
  if (system.name.trim() === '') errors.push(at('name', 'Enter a name for this system.'))
  if (system.source === 'title-then-branch') {
    const pattern = system.pattern.trim()
    const invalid = pattern === '' ? 'Enter a key pattern, for example \\b[a-z]+-\\d+\\b.' : regexError(pattern)
    if (invalid !== null) errors.push(at('pattern', invalid))
  }
  const baseUrl = system.baseUrl.trim()
  if (baseUrl !== '' && !urlPattern.test(baseUrl)) errors.push(at('baseUrl', 'Use a full URL starting with https://, or leave it empty.'))
  const unknown = [...system.linkTemplate.matchAll(/\{([^}]*)\}/g)].map((match) => match[1] ?? '').find((name) => !placeholders.has(name))
  if (unknown !== undefined) errors.push(at('linkTemplate', `{${unknown}} is not a placeholder; use {baseUrl}, {key}, {repo} or {n}.`))
  return errors
}

// the checks made before saving; the server's validateConfig still has the last word
// the same rule as dispatchUrlProblem in src/config.ts, which a test keeps in step (the page cannot import that module's code); the words are the page's
export const dispatchUrlError = (text: string): string | null => {
  const value = text.trim().replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'Give the full address, such as http://127.0.0.1:4200.'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'Start it with http:// or https://.'
  if (url.username !== '' || url.password !== '') return 'Leave out any user name or password; a token goes in dispatch.json.'
  if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) return 'Leave out any query or fragment.'
  return null
}

// the line under the Work items fields: whether Dispatch was read, and when it was not, why, in the words GET /api/work gives
export const workStatusText = (list: Pick<WorkList, 'dispatch' | 'items'>): string => {
  const { dispatch } = list
  if (dispatch.state === 'off') return 'Work items are off.'
  if (dispatch.state === 'unread') return 'Not read from Dispatch yet; it is read at each refresh.'
  if (dispatch.state === 'failed') return `Dispatch could not be read: ${dispatch.error ?? 'no reason given'}`
  return `Read from Dispatch: ${list.items.length === 1 ? '1 work item' : `${list.items.length} work items`} in ${dispatch.project ?? 'the project'}.`
}

// the same rule as branchTemplateProblem in src/config.ts, which a test keeps in step (the page cannot import that module's code); the words are the page's
export const branchTemplateError = (text: string): string | null => {
  const value = text.trim()
  if (value === '') return null
  if (value.length > 100) return 'Use at most 100 characters.'
  const unknown = [...value.matchAll(/\{([^{}]*)\}/g)].find((match) => !['type', 'slug', 'mmdd', 'id', 'ticket'].includes(match[1] ?? ''))
  if (unknown !== undefined) return `Use only {type}, {slug}, {mmdd}, {id}, and {ticket}, not ${unknown[0]}.`
  if (!/\{(?:slug|id)\}/.test(value)) return 'Include {slug} or {id}, so two work items never get one branch.'
  const plain = value.replace(/\{[^{}]*\}/g, 'x')
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(plain) && !/\.\.|\/\/|\/\.|[./]$|\.lock(?:\/|$)/.test(plain) ? null : 'Make a valid branch name: letters, digits, and . _ - /, starting with a letter or digit.'
}

// both or neither: one alone is refused, and the address is checked as the server checks it
const workErrors = (form: Pick<Form, 'workDispatchUrl' | 'workProject' | 'workClient' | 'workConstraints' | 'workBranchTemplate'>): FieldError[] => {
  const url = form.workDispatchUrl.trim()
  const project = form.workProject.trim()
  const client = form.workClient.trim()
  if (url === '' && project === '') {
    return ([['workClient', client, 'A client code goes'], ['workConstraints', form.workConstraints.trim(), 'Constraints go'], ['workBranchTemplate', form.workBranchTemplate.trim(), 'A branch template goes']] as const)
      .filter(([, value]) => value !== '')
      .map(([field, , what]) => ({ field, message: `${what} with a Dispatch address and project; clear it, or give both.` }))
  }
  const errors: FieldError[] = []
  if (url === '') errors.push({ field: 'workDispatchUrl', message: 'Give Dispatch\'s address too, or clear the project to turn work items off.' })
  else {
    const problem = dispatchUrlError(url)
    if (problem !== null) errors.push({ field: 'workDispatchUrl', message: problem })
  }
  if (project === '') errors.push({ field: 'workProject', message: 'Name the Dispatch project too, or clear the address to turn work items off.' })
  else if ([...project].length > 200) errors.push({ field: 'workProject', message: 'Use at most 200 characters.' })
  if ([...client].length > 200) errors.push({ field: 'workClient', message: 'Use at most 200 characters.' })
  if (form.workConstraints.trim().length > 10_000) errors.push({ field: 'workConstraints', message: 'Use at most 10,000 characters.' })
  const template = branchTemplateError(form.workBranchTemplate)
  if (template !== null) errors.push({ field: 'workBranchTemplate', message: template })
  return errors
}

export const validateForm = (form: Form): FieldError[] => {
  const errors: FieldError[] = []
  if (!repoPattern.test(form.repo.trim())) errors.push({ field: 'repo', message: 'Use owner/name, for example octo-org/widgets.' })
  if (/\s/.test(form.viewer.trim())) errors.push({ field: 'viewer', message: 'A GitHub login has no spaces; leave it empty for the gh login.' })
  form.people.forEach((person, index) => errors.push(...personErrors(person, index, form.people)))
  form.tickets.forEach((system, index) => errors.push(...ticketErrors(system, index)))
  const idle = parseIdleMinutes(form.idleMinutes)
  if (!(idle === 0 || (idle >= idleLimits.min && idle <= idleLimits.max))) {
    errors.push({ field: 'idleMinutes', message: `Use 0 for never, or a whole number of minutes from ${idleLimits.min} to ${idleLimits.max}.` })
  }
  if (form.reportsDir.trim() === '') errors.push({ field: 'reportsDir', message: 'Enter the folder review reports are written to, for example ~/agents/output.' })
  const actions = actionsWorkflowsError(form.actionsWorkflows)
  if (actions !== null) errors.push({ field: 'actionsWorkflows', message: actions })
  // the same rule as isReviewCap in src/config.ts, which a test keeps in step
  const cap = parseMaxReviews(form.maxConcurrentReviews)
  if (!(Number.isSafeInteger(cap) && cap >= 1)) errors.push({ field: 'maxConcurrentReviews', message: 'Use a whole number of 1 or more.' })
  // the same rule as toCloneDir in src/config.ts, which a test keeps in step; the field is in the Reviews pane
  const clone = form.cloneDir.trim()
  if (clone !== '' && clone !== '~' && !clone.startsWith('~/') && !clone.startsWith('/')) {
    errors.push({ field: 'cloneDir', message: 'Give an absolute path or a path under ~, such as ~/dev/orbit.' })
  }
  const extra = extraProblem(form.extraReviewInstructions)
  if (extra !== null) errors.push({ field: 'extraReviewInstructions', message: extra })
  errors.push(...modelsErrors(form.models))
  errors.push(...autoErrors(form))
  const overCap = autoCapError(form)
  if (overCap !== null) errors.push(overCap)
  errors.push(...workErrors(form))
  errors.push(...routerErrors(form))
  errors.push(...queueErrors(form))
  return errors
}

// Concurrent auto-reviews share the review cap, so they may not exceed Concurrent reviews, which sits beside them in the Reviews pane; checked whenever both are whole numbers of 1 or more, so the existing whole-number checks come first, and run as either number is typed. The server applies the same rule on save only
export const autoCapError = (form: Pick<Form, 'autoConcurrency' | 'maxConcurrentReviews'>): FieldError | null => {
  const cap = parseMaxReviews(form.maxConcurrentReviews)
  const runs = parseWhole(form.autoConcurrency)
  if (!(Number.isSafeInteger(cap) && cap >= 1 && Number.isSafeInteger(runs) && runs >= 1)) return null
  return runs > cap ? { field: 'autoConcurrency', message: `Must be no more than Concurrent reviews, which is now ${form.maxConcurrentReviews.trim()}.` } : null
}

// the same rules as toAutoReview in src/config.ts, which a test keeps in step
const clockPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/

const autoErrors = (form: Form): FieldError[] => {
  const errors: FieldError[] = []
  const interval = parseWhole(form.autoInterval)
  if (!(Number.isSafeInteger(interval) && interval >= 5)) errors.push({ field: 'autoInterval', message: 'Use a whole number of minutes, 5 or more.' })
  if (form.autoDays.length === 0) errors.push({ field: 'autoDays', message: 'Choose at least one day.' })
  const from = form.autoFrom.trim()
  const to = form.autoTo.trim()
  if (!clockPattern.test(from)) errors.push({ field: 'autoFrom', message: 'Use a 24-hour time such as 09:00.' })
  if (!clockPattern.test(to)) errors.push({ field: 'autoTo', message: 'Use a 24-hour time such as 09:00.' })
  // a window never crosses midnight
  else if (clockPattern.test(from) && from >= to) errors.push({ field: 'autoTo', message: 'Must be after the start time.' })
  // Concurrent auto-reviews are 1 or more, like every other cap; the daily limit alone takes 0, which means no limit
  const concurrency = parseWhole(form.autoConcurrency)
  if (!(Number.isSafeInteger(concurrency) && concurrency >= 1)) errors.push({ field: 'autoConcurrency', message: 'Use a whole number of 1 or more.' })
  const daily = parseWhole(form.autoDailyLimit)
  if (!(Number.isSafeInteger(daily) && daily >= 0)) errors.push({ field: 'autoDailyLimit', message: 'Use a whole number of 0 or more.' })
  return errors
}

export type PostKind = 'others' | 'dependabot'

// turning a posting switch on is the one change that asks first; turning one off, or saving one that is already on, does not
export const wantsPostConfirm = (form: Pick<Form, 'autoPostOthers' | 'autoPostDependabot'>, kind: PostKind, on: boolean): boolean =>
  on && !(kind === 'others' ? form.autoPostOthers : form.autoPostDependabot)

// the login a posting question names: the viewer typed in the form, else the gh login
// a posting switch can be confirmed only when the form's viewer field holds a login, since the confirmation has to name the account that will post and an empty viewer does not name one
export const postingNeedsViewer = (viewer: string): boolean => viewer.trim() === ''

export const postViewerNeededText = 'Enter a viewer first: the confirmation has to name the account that will post, and an empty viewer does not name one.'

// the login a posting question names: the viewer typed in the form and nothing else
export const postingLoginOf = (viewer: string): string => viewer.trim()

// an open question was drawn for one login; it is stale once the viewer field holds another, or none, and then it must be closed and asked again rather than confirmed
export const postAskIsStale = (named: string, viewer: string): boolean => postingLoginOf(viewer) !== named

// the login each posting switch was confirmed for in this form session and has not saved on yet; a switch already saved on has no record
export type PostConfirmed = Partial<Record<PostKind, string>>

// the switches to turn back off: those that are on, were confirmed for a login, and whose confirmed login is no longer the one typed in the viewer field (a cleared field included)
export const postSwitchesToTurnOff = (confirmed: PostConfirmed, form: Pick<Form, 'autoPostOthers' | 'autoPostDependabot'>, login: string): PostKind[] => {
  const switches: [PostKind, boolean][] = [['others', form.autoPostOthers], ['dependabot', form.autoPostDependabot]]
  return switches.flatMap(([kind, on]) => on && confirmed[kind] !== undefined && confirmed[kind] !== login ? [kind] : [])
}

export type PostingAsk = { title: string, lines: string[], confirm: string, cancel: string }

// what the confirmation says: what will post, and under which login
export const postingAsk = (kind: PostKind, login: string): PostingAsk => {
  const who = `@${login}`
  if (kind === 'others') {
    return {
      title: `Let auto-review post to GitHub as ${who}?`,
      lines: [
        `Auto-review runs on other people's PRs will post their report as ${who}: an approval, a request for changes, or a comment, chosen by the findings and the checks.`,
        'Your own PRs never post, and never get fixes, whatever this says.',
        'It applies to runs that start after you save.',
      ],
      confirm: `Post as ${who}`,
      cancel: 'Cancel',
    }
  }
  return {
    title: `Let scheduled Dependabot sweeps post to GitHub as ${who}?`,
    lines: [
      `Each scheduled sweep will have its reviewers post as ${who}: an approval for a bump with nothing above P3 and green checks, and a comment or a request for changes for the rest.`,
      'A sweep you start by hand already posts this way, with or without this switch.',
      'It applies to sweeps that start after you save.',
    ],
    confirm: `Post as ${who}`,
    cancel: 'Cancel',
  }
}

const formFields = new Set(['repo', 'viewer', 'refreshSeconds', 'idleMinutes', 'todayStartsAt', 'bots', 'reportsDir', 'actionsWorkflows', 'density', 'timeFormat', 'showAgentColumn', 'maxConcurrentReviews', 'selfReviewOverCap', 'extraReviewInstructions', 'notifyEnabled', 'cloneDir', 'homePage'])

// the server's autoReview paths and the fields they land on
const autoFields: Readonly<Record<string, string>> = {
  enabled: 'autoEnabled',
  intervalMinutes: 'autoInterval',
  others: 'autoOthers',
  own: 'autoOwn',
  dependabot: 'autoDependabot',
  concurrency: 'autoConcurrency',
  dailyLimit: 'autoDailyLimit',
  'activeHours.days': 'autoDays',
  'activeHours.from': 'autoFrom',
  'activeHours.to': 'autoTo',
  'post.others': 'autoPostOthers',
  'post.dependabot': 'autoPostDependabot',
}

const capitalize = (text: string): string => text === '' ? text : `${text[0]!.toUpperCase()}${text.slice(1)}`

// a refusal from PUT /api/config ("people[2].avatar must be ...") placed on the field it names;
// anything the form has no field for (an unknown key) stays a message for the whole form
export const serverError = (message: string, form: Form): FieldError => {
  // a refusal of the registry, the fallback, or a slot (src/models.ts, modelsSaveProblem), placed on its control
  if (/^models[.\s]/.test(message)) return modelsServerError(message, form.models)
  const work = /^work\.(dispatchUrl|project|client|constraints|branchTemplate) (.+)$/.exec(message)
  if (work !== null) return { field: `work${capitalize(work[1] ?? '')}`, message: `${capitalize(work[2] ?? '')}.` }
  const auto = /^autoReview\.((?:activeHours|post)\.\w+|\w+) (.+)$/.exec(message)
  if (auto !== null) {
    const field = autoFields[auto[1] ?? '']
    return field === undefined ? { field: null, message } : { field, message: `${capitalize(auto[2] ?? '')}.` }
  }
  const router = /^config\.router\.(policies\.\w+|\w+) (.+)$/.exec(message)
  if (router !== null) {
    const field = routerFields[router[1] ?? '']
    return field === undefined ? { field: null, message } : { field, message: `${capitalize(router[2] ?? '')}.` }
  }
  const queue = /^config\.queue\.(activeHours\.\w+|\w+) (.+)$/.exec(message)
  if (queue !== null) {
    const field = queueFields[queue[1] ?? '']
    return field === undefined ? { field: null, message } : { field, message: `${capitalize(queue[2] ?? '')}.` }
  }
  const match = /^(config|people\[(\d+)\]|tickets\[(\d+)\])\.(\w+) (.+)$/.exec(message)
  if (match === null) return { field: null, message: capitalize(message) }
  // a setting the form has no field for keeps its path, so the message still says which
  const whole: FieldError = { field: null, message }
  const [, , person, ticket, key = '', rest = ''] = match
  if (/is not a known setting$/.test(rest)) return whole
  const text = `${capitalize(rest)}.`
  if (person !== undefined) {
    const index = Number(person)
    const entry = form.people[index]
    if (entry === undefined) return whole
    const name = key === 'avatar' ? entry.avatarMode === 'image' ? 'avatarPath' : 'avatarMode' : key
    return { field: `people.${index}.${name}`, message: text }
  }
  if (ticket !== undefined) return form.tickets[Number(ticket)] === undefined ? whole : { field: `tickets.${ticket}.${key}`, message: text }
  return formFields.has(key) ? { field: key, message: text } : whole
}

// people

// the same initials the dashboard gives an unlisted login (src/derive.ts)
export const initialsOf = (login: string): string => {
  const parts = login.split(/[-_.\s]+/).filter((part) => part !== '')
  const letters = parts.length > 1 ? parts.slice(0, 2).map((part) => part[0]).join('') : login.slice(0, 2)
  return letters.toUpperCase()
}

// a first guess at a display name: the login's first word, capitalized
export const aliasOf = (login: string): string => capitalize(login.split(/[-_./\s]+/).find((part) => part !== '') ?? login)

type Rgb = [number, number, number]

const hslToRgb = (hue: number, saturation: number, lightness: number): Rgb => {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation
  const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1))
  const m = lightness - chroma / 2
  const sector = Math.floor(hue / 60) % 6
  const [r, g, b] = ([[chroma, x, 0], [x, chroma, 0], [0, chroma, x], [0, x, chroma], [x, 0, chroma], [chroma, 0, x]] as Rgb[])[sector]!
  return [r + m, g + m, b + m]
}

const channel = (value: number): number => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4

const luminance = ([r, g, b]: Rgb): number => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)

// contrast of white initials on a hex color, as the avatar draws them
export const contrastWithWhite = (hex: string): number => {
  const digits = hex.replace(/^#/, '')
  const rgb = [0, 2, 4].map((at) => parseInt(digits.slice(at, at + 2), 16) / 255) as Rgb
  return 1.05 / (luminance(rgb) + 0.05)
}

const toHex = (rgb: Rgb): string => `#${rgb.map((value) => Math.round(value * 255).toString(16).padStart(2, '0')).join('').toUpperCase()}`

// a new person's color: a hue from the login, darkened until white initials read at 4.5:1;
// computed rather than listed, since person colors are config data and not stylesheet tokens
export const colorFor = (login: string): string => {
  let hash = 0
  for (const char of login.toLowerCase()) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  const hue = hash % 360
  for (let lightness = 0.42; lightness > 0.1; lightness -= 0.02) {
    const color = toHex(hslToRgb(hue, 0.62, lightness))
    if (contrastWithWhite(color) >= 4.5) return color
  }
  return toHex(hslToRgb(hue, 0.62, 0.1))
}

export const newPerson = (id: string, login = ''): PersonForm => ({
  id,
  login,
  alias: login === '' ? '' : aliasOf(login),
  initials: login === '' ? '' : initialsOf(login),
  color: colorFor(login === '' ? id : login),
  avatarMode: 'github',
  avatarPath: '',
  jiraNames: '',
})

export type Suggestion = { login: string, avatarUrl: string, count: number }

// the server's suggestions less anyone the form already lists, saved or not
export const openSuggestions = (suggestions: readonly Suggestion[], form: Form): Suggestion[] => {
  const listed = new Set(form.people.map((person) => person.login.trim().toLowerCase()))
  return suggestions.filter((suggestion) => !listed.has(suggestion.login.toLowerCase()))
}

// what a person row's preview shows: the dashboard's avatar for this entry; saved is the
// people list as stored, since the server serves a local image only once it is saved
export const previewPerson = (person: PersonForm, saved: readonly Person[] = []): { login: string, alias: string, initials: string, color: string | null, avatarUrl: string | null } => {
  const login = person.login.trim()
  const color = person.color.trim()
  let avatarUrl: string | null = null
  if (login !== '' && person.avatarMode === 'github') avatarUrl = `https://github.com/${encodeURIComponent(login)}.png`
  // an unsaved or changed path would ask for nothing, or for the old image: the initials show until saved
  const stored = saved.find((entry) => entry.login.toLowerCase() === login.toLowerCase())
  if (login !== '' && person.avatarMode === 'image' && stored?.avatar === person.avatarPath.trim()) avatarUrl = `/api/avatar/${encodeURIComponent(login)}`
  return {
    login,
    alias: person.alias.trim() === '' ? login : person.alias.trim(),
    initials: person.initials.trim() === '' ? initialsOf(login) : person.initials.trim(),
    color: colorPattern.test(color) ? color : null,
    avatarUrl,
  }
}

// tickets

export type TicketKind = TicketSystem['kind']

type KindDefaults = Pick<TicketSystem, 'name' | 'source' | 'pattern' | 'baseUrl' | 'linkTemplate'>

const keyPattern = '\\b[a-z]+-\\d+\\b'

export const kindDefaults: Record<TicketKind, KindDefaults> = {
  jira: { name: 'Jira', source: 'title-then-branch', pattern: keyPattern, baseUrl: '', linkTemplate: '{baseUrl}/browse/{key}' },
  'github-issues': { name: 'GitHub', source: 'linked-issues', pattern: '', baseUrl: '', linkTemplate: 'https://github.com/{repo}/issues/{n}' },
  linear: { name: 'Linear', source: 'title-then-branch', pattern: keyPattern, baseUrl: '', linkTemplate: '{baseUrl}/issue/{key}' },
  template: { name: 'Tickets', source: 'title-then-branch', pattern: keyPattern, baseUrl: '', linkTemplate: '{baseUrl}/{key}' },
}

export const newTicket = (id: string, kind: TicketKind = 'jira'): TicketForm => ({ id, enabled: true, kind, ...kindDefaults[kind] })

// a kind change fills in the new kind's defaults, but only over fields still empty or holding
// the old kind's defaults, so nothing typed by hand is lost
export const changeKind = (system: TicketForm, kind: TicketKind): TicketForm => {
  const before = kindDefaults[system.kind]
  const after = kindDefaults[kind]
  const keep = <K extends keyof KindDefaults>(field: K): KindDefaults[K] =>
    system[field] === '' || system[field] === before[field] ? after[field] : system[field]
  return {
    ...system,
    kind,
    name: keep('name'),
    source: keep('source'),
    pattern: keep('pattern'),
    baseUrl: keep('baseUrl'),
    linkTemplate: keep('linkTemplate'),
  }
}

// the same substitution the dashboard uses (src/derive.ts): an empty baseUrl on a template that
// uses it means no link
export const fillTemplate = (template: string, values: Record<string, string>): string | null => {
  if (template === '') return null
  if (template.includes('{baseUrl}') && (values.baseUrl ?? '') === '') return null
  return template.replace(/\{(baseUrl|key|repo|n)\}/g, (_, name: string) => values[name] ?? '')
}

// text to find a sample key in: cached titles and branches first, then invented examples
export type SampleText = { text: string, where: string }

export const exampleTexts: readonly SampleText[] = [
  { text: 'ABC-123', where: 'an example key' },
  { text: 'abc-123', where: 'an example key' },
  { text: 'ENG-42', where: 'an example key' },
]

// the cached open PRs' titles, then their branches, then the closed PRs' titles, as places a
// pattern may find a key; a repo whose open PRs carry no keys often has some among the closed
export const sampleTextsFrom = (view: View | null): SampleText[] => {
  if (view === null) return []
  const rows: { number: number, title: string, headRef: string }[] = [
    ...view.mine.groups.flatMap((group) => group.rows),
    ...view.others.groups.flatMap((group) => group.rows),
  ]
  const closed = [...view.closed?.today.rows ?? [], ...view.closed?.yesterday.rows ?? []]
  return [
    ...rows.map((row) => ({ text: row.title, where: `the title of #${row.number}` })),
    ...rows.map((row) => ({ text: row.headRef, where: `the branch of #${row.number}` })),
    ...closed.map((row) => ({ text: row.title, where: `the title of #${row.number}, closed` })),
  ]
}

export type Sample =
  | { label: string, url: string | null, where: string }
  | { label: null, reason: string }

// the chip a system would show, from the first text its pattern finds a key in
export const ticketSample = (system: TicketForm, repo: string, texts: readonly SampleText[]): Sample => {
  const linkFor = (key: string, n: string): string | null =>
    fillTemplate(system.linkTemplate.trim(), { baseUrl: system.baseUrl.trim().replace(/\/+$/, ''), key: encodeURIComponent(key.toWellFormed()), repo: repo.trim(), n })
  if (system.source === 'linked-issues') return { label: '#42', url: linkFor('#42', '42'), where: 'an example linked issue' }
  const pattern = system.pattern.trim()
  if (pattern === '') return { label: null, reason: 'no pattern yet' }
  let regex: RegExp
  try {
    regex = new RegExp(pattern, 'i')
  } catch {
    return { label: null, reason: 'invalid pattern' }
  }
  for (const { text, where } of [...texts, ...exampleTexts]) {
    const key = regex.exec(text)?.[0]
    if (key !== undefined && key !== '') {
      const label = key.toUpperCase()
      return { label, url: linkFor(label, /(\d+)$/.exec(label)?.[1] ?? ''), where }
    }
  }
  return { label: null, reason: 'no match yet' }
}

// options shown in the selects, in the order section 6 gives

// disabled marks a choice that is shown but cannot be picked, such as a Hermes model while Hermes is unavailable
export type Choice<T extends string | number> = { value: T, label: string, disabled?: boolean }

export const refreshChoices: Choice<Config['refreshSeconds']>[] = [
  { value: 60, label: '60 seconds' },
  { value: 120, label: '2 minutes' },
  { value: 300, label: '5 minutes (default)' },
  { value: 900, label: '15 minutes' },
]

// Check every: four choices; any other whole number of 5 or more the server accepts stays valid, and is offered as one extra marked option while it is the saved value
export const intervalChoices: Choice<number>[] = [
  { value: 5, label: '5 minutes' },
  { value: 15, label: '15 minutes (default)' },
  { value: 30, label: '30 minutes' },
  { value: 60, label: '1 hour' },
]

const isListedInterval = (value: string): boolean => intervalChoices.some((choice) => String(choice.value) === value.trim())

export const intervalOptions = (saved: string): Choice<number>[] => {
  const minutes = parseWhole(saved)
  if (isListedInterval(saved) || !Number.isSafeInteger(minutes)) return intervalChoices
  const at = intervalChoices.findIndex((choice) => choice.value > minutes)
  const extra: Choice<number> = { value: minutes, label: `${minutes} minutes (saved, not a listed choice)` }
  return at === -1 ? [...intervalChoices, extra] : [...intervalChoices.slice(0, at), extra, ...intervalChoices.slice(at)]
}

// the amber note while the chosen interval is not one of the four; it is not an error
export const intervalLegacyNote = (interval: string): string | null =>
  isListedInterval(interval) || !Number.isSafeInteger(parseWhole(interval))
    ? null
    : `Saved as ${parseWhole(interval)} minutes, which is not one of the choices. It keeps working as saved; pick a choice to change it.`

export const todayChoices = (timeZone: string): Choice<Config['todayStartsAt']>[] => [
  { value: 'local', label: `Local midnight (${timeZone})` },
  { value: 'utc', label: 'UTC midnight' },
]

export const densityChoices: Choice<Config['density']>[] = [
  { value: 'comfortable', label: 'Comfortable (default)' },
  { value: 'compact', label: 'Compact' },
]

export const timeFormatChoices: Choice<Config['timeFormat']>[] = [
  { value: '12h', label: '12 hour, 2:45 PM (default)' },
  { value: '24h', label: '24 hour, 14:45' },
]

export const homePageChoices: Choice<HomePage>[] = [
  { value: 'prs', label: 'PRs (default)' },
  { value: 'board', label: 'Board' },
]

export const avatarChoices: Choice<AvatarMode>[] = [
  { value: 'github', label: 'GitHub avatar' },
  { value: 'initials', label: 'Initials' },
  { value: 'image', label: 'Image file' },
]

export const kindChoices: Choice<TicketKind>[] = [
  { value: 'jira', label: 'Jira' },
  { value: 'github-issues', label: 'GitHub issues' },
  { value: 'linear', label: 'Linear' },
  { value: 'template', label: 'Other (URL template)' },
]

export const sourceChoices: Choice<TicketSystem['source']>[] = [
  { value: 'title-then-branch', label: 'Title, then branch' },
  { value: 'linked-issues', label: 'Issues the PR links' },
]

// Reset to defaults: each pane that has defaults, the form fields it resets, and a reset that sets only those to the defaults. Nothing is saved. Repository, Viewing as, and the Clone folder have no useful default and are never reset; nor are the auto-review, fix router, and work queue switches themselves, so a reset never turns one on or off

export type ResetPane = 'general' | 'reviews' | 'models' | 'auto-review' | 'fix-router' | 'work-queue' | 'notifications'

// the defaults of the settings outside autoReview that a reset sets, a copy of defaultConfig in src/config.ts, which a test keeps in step (the page cannot import that module's code)
export const configDefaults: Pick<Config, 'refreshSeconds' | 'idleMinutes' | 'todayStartsAt' | 'density' | 'timeFormat' | 'reportsDir' | 'showAgentColumn' | 'maxConcurrentReviews' | 'selfReviewOverCap' | 'extraReviewInstructions'> = {
  refreshSeconds: 300,
  idleMinutes: 90,
  todayStartsAt: 'local',
  density: 'comfortable',
  timeFormat: '12h',
  reportsDir: '~/agents/output',
  showAgentColumn: false,
  maxConcurrentReviews: 2,
  selfReviewOverCap: false,
  extraReviewInstructions: '',
}

type ResetKey = Exclude<keyof Form, 'models'>

export const paneResetKeys: Readonly<Record<ResetPane, readonly ResetKey[]>> = {
  general: ['refreshSeconds', 'idleMinutes', 'todayStartsAt', 'density', 'timeFormat'],
  reviews: ['showAgentColumn', 'reportsDir', 'maxConcurrentReviews', 'autoConcurrency', 'selfReviewOverCap', 'extraReviewInstructions'],
  // the models setting is reset as a whole, below
  models: [],
  'auto-review': ['autoDays', 'autoFrom', 'autoTo', 'autoInterval', 'autoOthers', 'autoOwn', 'autoDependabot', 'autoPostOthers', 'autoPostDependabot', 'autoDailyLimit'],
  'fix-router': ['routerConflict', 'routerSelfReview', 'routerChangesRequested', 'routerCi', 'routerMarkReady', 'routerMaxRounds', 'routerMaxRunning', 'routerTimeoutMinutes'],
  'work-queue': ['queueDays', 'queueFrom', 'queueTo', 'queueDailyLimit', 'queueMaxBuilds', 'queueRunners', 'queueUsageGuard'],
  notifications: ['notifyEnabled', 'notifyKinds', 'notifyToasts'],
}

// the form as the defaults fill it, for the fields a reset sets
const defaultForm = (makeId: MakeId): Form => ({
  ...toForm({ repo: '', viewer: '', people: [], tickets: [], bots: [], actionsWorkflows: [], allowedHosts: [], agent: { runner: 'claude', claudeModel: '' }, ...configDefaults } as Config, makeId),
  ...autoForm(autoDefaults),
  notifyEnabled: false,
  notifyKinds: [...allKinds],
  notifyToasts: [...toastDefaults],
  models: toModelsForm(undefined, makeId),
})

const copied = <T>(value: T): T => Array.isArray(value) ? [...value] as T : value

// a copy with the pane's fields at the defaults; the shipped defaults have posting off, so a reset can never turn posting on
export const resetPane = (form: Form, pane: ResetPane, makeId: MakeId): Form => {
  const defaults = defaultForm(makeId)
  const next: Form = { ...form, autoDays: [...form.autoDays], queueDays: [...form.queueDays], notifyKinds: [...form.notifyKinds], notifyToasts: [...form.notifyToasts] }
  for (const key of paneResetKeys[pane]) Object.assign(next, { [key]: copied(defaults[key]) })
  // the decision model has no control on the pane, so a reset of the pane keeps it as it was stored
  const decision = form.models.original.decision
  if (pane === 'models') next.models = decision === undefined ? defaults.models : { ...defaults.models, original: { ...defaults.models.original, decision } }
  return next
}

// lists compare as sets, since their order is not saved as typed, and text as trimmed
const comparable = (value: unknown): string =>
  JSON.stringify(Array.isArray(value) ? [...value as string[]].sort() : typeof value === 'string' ? value.trim() : value)

export const atPaneDefaults = (form: Form, pane: ResetPane): boolean => {
  if (pane === 'models') {
    // the decision model, which a reset keeps, does not count
    const { decision: _decision, ...original } = form.models.original
    return modelsSetting({ ...form.models, original }) === undefined
  }
  const defaults = defaultForm(() => '')
  return paneResetKeys[pane].every((key) => comparable(form[key]) === comparable(defaults[key]))
}

// the words the card derives from the form

const listWords = (items: readonly string[]): string => items.length <= 2 ? items.join(' and ') : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`

export const dayNames: Readonly<Record<WeekdayName, string>> = { sun: 'Sunday', mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday' }

// "Monday to Friday" for a run of three or more neighbors in the Sunday-first week, the other days named one by one
const dayWords = (days: readonly WeekdayName[]): string => {
  const chosen = inWeekOrder(days)
  if (chosen.length === 7) return 'every day'
  const order = weekdayChoices.map((day) => day.value)
  const runs: [number, number][] = []
  for (const at of chosen.map((day) => order.indexOf(day))) {
    const last = runs[runs.length - 1]
    if (last !== undefined && at === last[1] + 1) last[1] = at
    else runs.push([at, at])
  }
  return listWords(runs.flatMap(([from, to]) => to - from >= 2 ? [`${dayNames[order[from] as WeekdayName]} to ${dayNames[order[to] as WeekdayName]}`] : order.slice(from, to + 1).map((day) => dayNames[day])))
}

export const scheduleSummary = (form: Pick<Form, 'autoInterval' | 'autoDays' | 'autoFrom' | 'autoTo'>, timeZone: string): string => {
  const minutes = parseWhole(form.autoInterval)
  const from = form.autoFrom.trim()
  const to = form.autoTo.trim()
  if (form.autoDays.length === 0 || !clockPattern.test(from) || !clockPattern.test(to) || from >= to || !(Number.isSafeInteger(minutes) && minutes >= 5)) return 'Fix the schedule above to see when checks run.'
  // the hours are stored and typed in 24 hour form, and written here in the time format preference
  const [start, end] = [formatWallClock(from), formatWallClock(to)]
  return `Checks ${minutes === 60 ? 'every hour' : `every ${minutes} minutes`}, ${dayWords(form.autoDays)}, from ${start} until ${end}, in this computer's time zone (${timeZone}). The last check starts before ${end}.`
}

export type PostingAs = { before: string, login: string, after: string, link: string }

// the line above the Review and Post table that follows the Viewing as field as typed; text only until its link is used
export const postingAsLine = (viewer: string): PostingAs => {
  const login = postingLoginOf(viewer)
  return login === ''
    ? { before: 'Posts as the Viewing as login, which is empty. ', login: '', after: '', link: 'Set Viewing as' }
    : { before: 'Posts as ', login: `@${login}`, after: ', the Viewing as login above. ', link: 'Change' }
}

// a posting switch that is on while its kind is unticked has no effect, and says so
export const inertPostKinds = (form: Pick<Form, 'autoPostOthers' | 'autoPostDependabot' | 'autoOthers' | 'autoDependabot'>): PostKind[] => [
  ...(form.autoPostOthers && !form.autoOthers ? ['others' as const] : []),
  ...(form.autoPostDependabot && !form.autoDependabot ? ['dependabot' as const] : []),
]

export const inertPostNote = (kind: PostKind): string => kind === 'others'
  ? 'Review is not ticked for other people\'s PRs, so nothing posts until it is.'
  : 'Review is not ticked for Dependabot PRs, so no scheduled sweep runs to post.'

// the line under the Review and Post table; its link ("Edit in Reviews") follows
export const instructionsLine = (extra: string): string => {
  const text = normalizeExtra(extra)
  const shown = [...text].length > 60 ? `${[...text].slice(0, 60).join('')}\u2026` : text
  return `Reviews of people's PRs use your standing instructions: ${text === '' ? 'none set' : `\u201c${shown}\u201d`}. The Dependabot sweep never does. `
}

// the Now line: the saved settings and the scheduler's view, in the header indicator's words without its prefix

export const nowNotSetUp = 'These are the defaults; nothing is saved until you change one and save.'
export const nowUnsavedNote = 'This line reads the saved settings. Your changes apply once you save.'

export type NowLine = { tone: 'normal' | 'warn', text: string, meta: string, fix: string | null }

export type NowInput = {
  // the saved autoReview key; undefined while the config has none
  saved: AutoReviewSettings | undefined
  // the scheduler's view; null when it could not be read
  view: AutoReviewView | null
  // the saved viewer
  viewer: string
  reading: Reading
}

const sentenceCase = (text: string): string => text === '' ? text : `${text[0]!.toUpperCase()}${text.slice(1)}`

export const nowLine = ({ saved, view, viewer, reading }: NowInput): NowLine => {
  if (saved === undefined) return { tone: 'normal', text: 'Not set up', meta: nowNotSetUp, fix: null }
  const words = indicatorWords(view, reading)
  if (view === null || words === null) return { tone: 'normal', text: 'Status unavailable', meta: '', fix: null }
  const text = words.on ? `On \u00b7 ${words.body}` : sentenceCase(words.body)
  if (words.body === 'off') return { tone: 'normal', text, meta: 'Nothing runs and the scheduler makes no GitHub calls.', fix: null }
  const started = view.startedToday
  const today = saved.dailyLimit === 0 ? `${started} ${started === 1 ? 'run' : 'runs'} started today \u00b7 no daily limit` : `${started} of ${saved.dailyLimit} runs started today`
  const kinds = [saved.post.others ? 'other people\'s PRs' : null, saved.post.dependabot ? 'Dependabot sweeps' : null].filter((kind) => kind !== null)
  const login = viewer.trim()
  const posting = kinds.length === 0 ? 'posting off' : `posts ${listWords(kinds)} as ${login === '' ? 'the account gh is signed in as' : `@${login}`}`
  const last = view.lastTick
  // a check that could not reach GitHub learned nothing about the login, so the line names no account to post as
  const unreachable = words.tone === 'warn' && last?.skipReason === 'githubUnreachable'
  const fix = words.tone === 'warn' && last?.skipReason === 'identityMismatch' ? `Every check skips until gh is signed in as @${login}.`
    : unreachable ? 'Nothing starts until a check reaches GitHub again.'
      : words.tone === 'warn' && last?.skipReason === 'noClone' ? 'Set the Clone folder in Reviews.'
        : words.tone === 'warn' && last?.skipReason === 'dailyLimit' ? 'Runs started today have reached the daily limit; it starts over tomorrow.'
          : null
  return { tone: words.tone, text, meta: `${today} \u00b7 ${unreachable ? '' : `${posting} \u00b7 `}as of ${formatClock(reading.nowMs, false, reading.timeZone)}`, fix }
}
