// public/settings-nav.ts
// the Settings page's panes, pure: their order and names, the routes that open them (#<pane> and #<pane>/<element id>, and the old card anchors), which pane each form field sits in, which panes hold unsaved changes or errors, and the Find a setting matches. The page script (public/settings.ts) draws what these decide
import type { Config } from '../src/config.ts'
import { autoDefaults, toConfig, toForm } from './settings-form.ts'
import type { FieldError, FieldKey, Form } from './settings-form.ts'

export type PaneName = 'general' | 'people' | 'dashboard' | 'reviews' | 'models' | 'auto-review' | 'fix-router' | 'work-queue' | 'notifications' | 'status' | 'maintenance'

// group is the sidebar heading a pane sits under, null for none; aliases are the names its settings went by before the panes (the old cards and groups) and a few words for what it holds that no label says, so Find a setting finds the pane by them. A word a setting's own label already holds is not an alias, or a search for that setting would list every setting in its pane; agent is the one exception, since a search for the old Agent card should list the whole card
export type Pane = { name: PaneName, title: string, group: string | null, aliases: readonly string[] }

// in sidebar order
export const panes: readonly Pane[] = [
  { name: 'general', title: 'General', group: null, aliases: ['behavior', 'display'] },
  { name: 'people', title: 'People and tickets', group: null, aliases: ['avatars', 'aliases', 'initials'] },
  { name: 'dashboard', title: 'Dashboard', group: null, aliases: ['actions'] },
  { name: 'reviews', title: 'Reviews', group: 'Agent', aliases: ['agent', 'capacity'] },
  { name: 'models', title: 'Models', group: 'Agent', aliases: ['runner', 'provider'] },
  { name: 'auto-review', title: 'Auto-review', group: 'Agent', aliases: ['limits', 'posting', 'unattended'] },
  { name: 'fix-router', title: 'Fix router', group: 'Agent', aliases: ['automatic fixes', 'attention', 'unattended'] },
  { name: 'work-queue', title: 'Work queue', group: 'Agent', aliases: ['automatic builds', 'orchestrator', 'unattended'] },
  { name: 'notifications', title: 'Notifications', group: null, aliases: ['toasts', 'bell', 'alerts'] },
  { name: 'status', title: 'Keys and status', group: null, aliases: ['instance', 'service', 'read-only'] },
  { name: 'maintenance', title: 'Maintenance', group: null, aliases: ['cleanup', 'housekeeping'] },
]

export const defaultPane: PaneName = 'general'

const isPane = (name: string): name is PaneName => panes.some((pane) => pane.name === name)

export const paneTitle = (name: PaneName): string => panes.find((pane) => pane.name === name)?.title ?? name

// the card anchors the page had before its panes, kept for old bookmarks: each opens the pane that now holds the card, at the element that stands for it (null for the top of the pane). Links inside Pit View use the pane routes themselves. people, models, notifications, and auto-review are pane names already
export const legacyAnchors: Readonly<Record<string, { pane: PaneName, target: string | null }>> = {
  repository: { pane: 'general', target: 'f-repo' },
  behavior: { pane: 'general', target: null },
  tickets: { pane: 'people', target: 'tickets-group' },
  actions: { pane: 'dashboard', target: 'f-actionsWorkflows' },
  agent: { pane: 'reviews', target: 'f-showAgentColumn' },
  openrouter: { pane: 'status', target: 'openrouter-group' },
}

export type Route = { pane: PaneName, target: string | null }

// #general, #general/f-repo, an old anchor such as #repository, or anything else, which opens the first pane
export const parseRoute = (hash: string): Route => {
  let text = hash.startsWith('#') ? hash.slice(1) : hash
  try {
    text = decodeURIComponent(text)
  } catch {
    // a malformed escape is read as written
  }
  const slash = text.indexOf('/')
  const head = slash < 0 ? text : text.slice(0, slash)
  const rest = slash < 0 ? '' : text.slice(slash + 1)
  const target = rest === '' ? null : rest
  if (isPane(head)) return { pane: head, target }
  const legacy = legacyAnchors[head]
  if (legacy !== undefined) return { pane: legacy.pane, target: target ?? legacy.target }
  return { pane: defaultPane, target: null }
}

export const routeHash = (pane: PaneName, target: string | null = null): string => target === null ? pane : `${pane}/${target}`

// the pane a form field sits in, by its key ('repo', 'people.0.login', 'models.slots.stack', 'autoDay.mon')
const fieldPanes: Readonly<Record<string, PaneName>> = {
  repo: 'general', viewer: 'general', refreshSeconds: 'general', idleMinutes: 'general', todayStartsAt: 'general', density: 'general', timeFormat: 'general',
  bots: 'people',
  actionsWorkflows: 'dashboard', workDispatchUrl: 'dashboard', workProject: 'dashboard', workClient: 'dashboard', workConstraints: 'dashboard', workBranchTemplate: 'dashboard', homePage: 'dashboard',
  showAgentColumn: 'reviews', cloneDir: 'reviews', reportsDir: 'reviews', maxConcurrentReviews: 'reviews', autoConcurrency: 'reviews', selfReviewOverCap: 'reviews', extraReviewInstructions: 'reviews',
}

export const paneOfField = (key: FieldKey): PaneName => {
  const head = key.split('.')[0] ?? ''
  if (head === 'people' || head === 'tickets') return 'people'
  if (head === 'models') return 'models'
  if (head.startsWith('notify')) return 'notifications'
  const known = fieldPanes[head]
  if (known !== undefined) return known
  if (head.startsWith('auto')) return 'auto-review'
  if (head.startsWith('router')) return 'fix-router'
  if (head.startsWith('queue')) return 'work-queue'
  return defaultPane
}

// the pane each saved setting is edited in; settings the page carries over (allowedHosts, agent, autoReviewLogDays, autoReviewUnusedWorktrees, resumeSessionLimitMb, and dispatchUrl) are edited in none. autoReview is split below, since its concurrency is edited in Reviews
const configPanes: Readonly<Record<string, PaneName>> = {
  repo: 'general', viewer: 'general', refreshSeconds: 'general', idleMinutes: 'general', todayStartsAt: 'general', density: 'general', timeFormat: 'general',
  people: 'people', tickets: 'people', bots: 'people',
  actionsWorkflows: 'dashboard', work: 'dashboard',
  showAgentColumn: 'reviews', maxConcurrentReviews: 'reviews', selfReviewOverCap: 'reviews', extraReviewInstructions: 'reviews', cloneDir: 'reviews', reportsDir: 'reviews',
  models: 'models',
  router: 'fix-router',
  queue: 'work-queue',
  notifications: 'notifications',
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

// the panes with unsaved changes, in sidebar order: each saved setting compared as isDirty compares the whole, so a pane is marked exactly when a save would change what it edits
export const dirtyPanes = (form: Form, saved: Config): PaneName[] => {
  const now = toConfig(form, saved) as unknown as Record<string, unknown>
  const was = toConfig(toForm(saved, () => ''), saved) as unknown as Record<string, unknown>
  const marked = new Set<PaneName>()
  for (const key of new Set([...Object.keys(now), ...Object.keys(was)])) {
    const pane = configPanes[key]
    if (pane !== undefined && !same(now[key], was[key])) marked.add(pane)
  }
  // autoReview is left out at its defaults, so both sides are read over the defaults: its concurrency is edited in Reviews, and the rest in Auto-review
  const auto = (config: Record<string, unknown>): Record<string, unknown> => ({ ...autoDefaults, ...(config.autoReview as Record<string, unknown> | undefined) })
  const [autoNow, autoWas] = [auto(now), auto(was)]
  if (!same(autoNow.concurrency, autoWas.concurrency)) marked.add('reviews')
  if (!same({ ...autoNow, concurrency: 0 }, { ...autoWas, concurrency: 0 })) marked.add('auto-review')
  return panes.map((pane) => pane.name).filter((name) => marked.has(name))
}

// how many of the errors shown on fields sit in each pane; an error with no field is the summary's alone
export const errorCounts = (errors: readonly FieldError[]): Partial<Record<PaneName, number>> => {
  const counts: Partial<Record<PaneName, number>> = {}
  for (const error of errors) {
    if (error.field === null) continue
    const pane = paneOfField(error.field)
    counts[pane] = (counts[pane] ?? 0) + 1
  }
  return counts
}

// Find a setting: what it can open, each a label, its pane, and the element it focuses (null for the top of the pane). The page reads each target's hint and its More text from the page itself, so the words matched are the words shown
export type SettingEntry = { pane: PaneName, label: string, target: string | null }

export const settingEntries: readonly SettingEntry[] = [
  { pane: 'general', label: 'Repository', target: 'f-repo' },
  { pane: 'general', label: 'Viewing as', target: 'f-viewer' },
  { pane: 'general', label: 'Row density', target: 'f-density' },
  { pane: 'general', label: 'Time format', target: 'f-timeFormat' },
  { pane: 'general', label: 'Refresh every', target: 'f-refreshSeconds' },
  { pane: 'general', label: 'Stop when idle after', target: 'f-idleMinutes' },
  { pane: 'general', label: '"Today" starts at', target: 'f-todayStartsAt' },
  { pane: 'people', label: 'People', target: 'add-person' },
  { pane: 'people', label: 'Jira names', target: 'people-group' },
  { pane: 'people', label: 'Bots', target: 'f-bots' },
  { pane: 'people', label: 'Ticket systems', target: 'add-ticket' },
  { pane: 'dashboard', label: 'Workflows', target: 'f-actionsWorkflows' },
  { pane: 'dashboard', label: 'Dispatch address', target: 'f-workDispatchUrl' },
  { pane: 'dashboard', label: 'Dispatch project', target: 'f-workProject' },
  { pane: 'dashboard', label: 'Build constraints', target: 'f-workConstraints' },
  { pane: 'dashboard', label: 'Build branch name', target: 'f-workBranchTemplate' },
  { pane: 'reviews', label: 'Agent column', target: 'f-showAgentColumn' },
  { pane: 'reviews', label: 'Clone folder', target: 'f-cloneDir' },
  { pane: 'reviews', label: 'Self-review reports', target: 'f-reportsDir' },
  { pane: 'reviews', label: 'Concurrent reviews', target: 'f-maxConcurrentReviews' },
  { pane: 'reviews', label: 'Concurrent auto-reviews', target: 'f-autoConcurrency' },
  { pane: 'reviews', label: 'Self-review over limit', target: 'f-selfReviewOverCap' },
  { pane: 'reviews', label: 'Standing instructions', target: 'f-extraReviewInstructions' },
  { pane: 'models', label: 'Slots', target: 'group-models-slots' },
  { pane: 'models', label: 'Registry', target: 'models-registry-group' },
  { pane: 'models', label: 'Pinned fallback', target: 'models-fallback' },
  { pane: 'models', label: 'Fallbacks', target: 'models-agent-fallbacks' },
  { pane: 'models', label: 'Name check on posts', target: 'models-name-check' },
  { pane: 'auto-review', label: 'Review PRs automatically', target: 'f-autoEnabled' },
  { pane: 'auto-review', label: 'Days', target: 'f-autoDays' },
  { pane: 'auto-review', label: 'Hours', target: 'f-autoFrom' },
  { pane: 'auto-review', label: 'Check every', target: 'f-autoInterval' },
  { pane: 'auto-review', label: 'Review other people\'s PRs', target: 'f-autoOthers' },
  { pane: 'auto-review', label: 'Review my own PRs', target: 'f-autoOwn' },
  { pane: 'auto-review', label: 'Review Dependabot PRs', target: 'f-autoDependabot' },
  { pane: 'auto-review', label: 'Post reviews of other people\'s PRs', target: 'f-autoPostOthers' },
  { pane: 'auto-review', label: 'Post scheduled Dependabot sweeps', target: 'f-autoPostDependabot' },
  { pane: 'auto-review', label: 'Daily limit', target: 'f-autoDailyLimit' },
  { pane: 'fix-router', label: 'Fix router', target: 'f-routerEnabled' },
  { pane: 'fix-router', label: 'Fix conflicts', target: 'f-routerConflict' },
  { pane: 'fix-router', label: 'Fix self-review findings', target: 'f-routerSelfReview' },
  { pane: 'fix-router', label: 'Fix requested changes', target: 'f-routerChangesRequested' },
  { pane: 'fix-router', label: 'Fix failing CI', target: 'f-routerCi' },
  { pane: 'fix-router', label: 'Mark drafts ready', target: 'f-routerMarkReady' },
  { pane: 'fix-router', label: 'Rounds per PR', target: 'f-routerMaxRounds' },
  { pane: 'fix-router', label: 'Fixes at once', target: 'f-routerMaxRunning' },
  { pane: 'fix-router', label: 'Time per fix', target: 'f-routerTimeoutMinutes' },
  { pane: 'work-queue', label: 'Start ready items automatically', target: 'f-queueEnabled' },
  { pane: 'work-queue', label: 'Build days', target: 'f-queueDays' },
  { pane: 'work-queue', label: 'Build hours', target: 'f-queueFrom' },
  { pane: 'work-queue', label: 'Builds a day', target: 'f-queueDailyLimit' },
  { pane: 'work-queue', label: 'Builds at once', target: 'f-queueMaxBuilds' },
  { pane: 'work-queue', label: 'Claude and Codex order', target: 'f-queueRunners' },
  { pane: 'work-queue', label: 'Usage guard', target: 'f-queueUsageGuard' },
  { pane: 'notifications', label: 'Desktop banners', target: 'f-notifyEnabled' },
  { pane: 'notifications', label: 'Notification kinds', target: 'f-notifyKinds' },
  { pane: 'status', label: 'OpenRouter key', target: 'openrouter-group' },
  { pane: 'status', label: 'Config file', target: 'status-config-path' },
  { pane: 'status', label: 'Start at login', target: 'login-agent-status' },
  { pane: 'status', label: 'Proxy hosts', target: 'status-hosts' },
  { pane: 'status', label: 'Auto-review log', target: 'log-ref' },
  { pane: 'status', label: 'Resume size limit', target: 'status-resume-limit' },
  { pane: 'status', label: 'Reviewer timeout', target: 'status-reviewer-timeout' },
  { pane: 'status', label: 'Conductor wake', target: 'status-conductor-wake' },
  { pane: 'maintenance', label: 'Maintenance', target: null },
  { pane: 'maintenance', label: 'Clean stale reviews, branches, worktrees and sessions', target: 'maintenance-clean' },
]

export const maxFound = 12

// every word of the query, ignoring case, in the entry's label, its hint, its pane's title, or the pane's aliases; entries whose label holds the whole query come first, each group in page order
export const findSettings = (entries: readonly SettingEntry[], query: string, hintOf: (target: string | null) => string): SettingEntry[] => {
  const words = query.trim().toLowerCase().split(/\s+/).filter((word) => word !== '')
  if (words.length === 0) return []
  const whole = words.join(' ')
  const found = entries.filter((entry) => {
    const pane = panes.find((candidate) => candidate.name === entry.pane)
    const text = [entry.label, hintOf(entry.target), pane?.title ?? '', ...pane?.aliases ?? []].join(' ').toLowerCase()
    return words.every((word) => text.includes(word))
  })
  const first = found.filter((entry) => entry.label.toLowerCase().includes(whole))
  return [...first, ...found.filter((entry) => !first.includes(entry))].slice(0, maxFound)
}

// the / shortcut focuses Find a setting unless a field is being typed in or a modifier is held
export const opensFind = (key: string, typing: boolean, modified: boolean): boolean => key === '/' && !typing && !modified
