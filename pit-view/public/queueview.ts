// public/queueview.ts
// what the pages say about the work queue (section 20 of DESIGN.md): the header button and its popover, what one press of Run queue did, the queue log's lines, and the requests they send; pure, with every clock reading passed in
import type { QueueRun, QueueSpan, QueueView } from '../src/queue.ts'
import type { QueueDecision, QueueLogEntry, QueueSkip } from '../src/queuestore.ts'
import { tokenHeader } from './agent.ts'
import type { RunRequest } from './agent.ts'
import type { LogChoice, LogFilters, LogLine, LogModel, LogReading } from './autoreviewlogview.ts'
import { formatCached, formatDay, localDateKey, plural } from './format.ts'

const runnerWords: Readonly<Record<QueueView['runners'][number], string>> = { claude: 'Claude', codex: 'Codex' }

// ---- the header

export type QueueIndicator = { text: string, state: 'on' | 'off' | 'resting' }

export const queueIndicator = (queue: QueueView): QueueIndicator => {
  const parts = [
    queue.state === 'off' ? 'off' : queue.state === 'on' ? 'on' : 'on, outside its hours',
    queue.running > 0 ? `${queue.running} building` : null,
    queue.waiting > 0 ? `${queue.waiting} waiting` : null,
  ]
  return { text: `Work queue · ${parts.filter((part) => part !== null).join(', ')}`, state: queue.state === 'outsideHours' ? 'resting' : queue.state }
}

// how long a switch-on lasts, as the header offers it
export const spanWords: Readonly<Record<QueueSpan, string>> = {
  window: 'On until the window closes',
  twoHours: 'On for 2 hours',
  off: 'On until I turn it off',
}

export type QueueLine = { key: string, id: number, text: string, detail: string | null }

export type QueuePopover = {
  on: boolean
  now: string
  today: string
  next: QueueLine[]
  // how many more there are than the lines say, in words
  nextMore: string | null
  held: QueueLine[]
  heldMore: string | null
  empty: string | null
  // a press of Run queue, here or on another page, is under way
  busy: boolean
}

// why an item is left to the owner
const heldWords: Readonly<Record<QueueView['held'][number]['why'], string>> = {
  manual: 'Manual in Dispatch, so it waits for you.',
  lastFailed: 'Its last build failed.',
  lastStopped: 'You stopped its last build.',
}

const nowText = (queue: QueueView, nowMs: number): string => {
  if (queue.state === 'off') return 'Off: it starts nothing by itself. Run queue starts the list once.'
  const until = queue.until === null ? 'until you turn it off' : `until ${formatCached(queue.until, nowMs)}`
  if (queue.state === 'outsideHours') return `On ${until}, but outside its active hours${queue.opensAt === null ? '' : `, which open ${formatCached(queue.opensAt, nowMs)}`}. A build that is running finishes.`
  // the hours closing is said only when they close before the switch turns itself off
  const closes = queue.closesAt !== null && (queue.until === null || Date.parse(queue.closesAt) < Date.parse(queue.until)) ? ` Its active hours close at ${formatCached(queue.closesAt, nowMs)}.` : ''
  return `On ${until}: it starts the items below in this order.${closes}`
}

export const queuePopoverOf = (queue: QueueView, nowMs: number): QueuePopover => {
  const more = (total: number, shown: number): string | null => total > shown ? `and ${total - shown} more` : null
  return {
    on: queue.state !== 'off',
    now: nowText(queue, nowMs),
    today: [
      `${queue.running} of ${plural(queue.maxBuilds, 'build', 'builds')} running`,
      queue.dailyLimit === 0 ? `${queue.startedToday} started today, with no limit` : `${queue.startedToday} of ${queue.dailyLimit} started today`,
      queue.runners.map((runner) => runnerWords[runner]).join(', then '),
    ].join(' · '),
    next: queue.next.map(({ id, title }) => ({ key: `queue-next:${id}`, id, text: `#${id} · ${title}`, detail: null })),
    nextMore: more(queue.waiting, queue.next.length),
    held: queue.held.map(({ id, title, why }) => ({ key: `queue-held:${id}`, id, text: `#${id} · ${title}`, detail: heldWords[why] })),
    heldMore: more(queue.heldCount, queue.held.length),
    empty: queue.waiting === 0 ? 'No item is ready to start.' : null,
    busy: queue.busy,
  }
}

// ---- the reasons

const reasonWords: Readonly<Record<QueueSkip | 'until', string>> = {
  manual: 'it is manual in Dispatch',
  lastFailed: 'its last build failed',
  lastStopped: 'you stopped its last build',
  claimed: 'someone else has the task',
  refused: 'the start was refused',
  overLimit: 'its week is nearly used up',
  aheadOfPace: 'it is ahead of its weekly pace',
  providerProblem: 'it cannot run a build now',
  outsideHours: 'outside the active hours',
  off: 'the queue was turned off',
  dailyLimit: 'the daily limit is reached',
  maxBuilds: 'as many builds as may run at once are running',
  noRunner: 'no provider has room',
  dispatchUnread: 'Dispatch could not be read',
  prsUnread: 'GitHub could not be read',
  until: 'its end time came',
}

const upper = (text: string): string => text === '' ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}`
const stop = (text: string): string => /[.!?]$/.test(text) ? text : `${text}.`

// ---- one press of Run queue

// what a press did, a line for each build it started and each thing it left; the items the popover already lists as left to the owner are not said again
export const queueRunLines = (run: QueueRun): { text: string, tone: 'normal' | 'warn' }[] => {
  const started = run.started.map((build) => ({ text: `Started #${build.id} in ${runnerWords[build.runner]}, build ${build.build}.`, tone: 'normal' as const }))
  const left = run.skipped.filter((skip) => skip.why !== 'lastFailed' && skip.why !== 'lastStopped' && !(skip.why === 'manual' && skip.note === null)).map((skip) => {
    const subject = skip.runner !== null && skip.id === null ? `${runnerWords[skip.runner]} was skipped` : skip.id === null ? 'Nothing was started' : `#${skip.id} was not started`
    return { text: stop(`${subject}: ${reasonWords[skip.why] ?? skip.why}${skip.note === null ? '' : ` (${skip.note})`}`), tone: 'warn' as const }
  })
  return started.length + left.length === 0 ? [{ text: 'Nothing was ready to start.', tone: 'normal' }] : [...started, ...left]
}

// ---- the requests

const post = (url: string, token: string, body?: unknown): RunRequest => ({
  url,
  init: { method: 'POST', headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), [tokenHeader]: token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
})

// null turns it off
export const queueSwitchRequest = (span: QueueSpan | null, token: string): RunRequest =>
  post('/api/queue/switch', token, span === null ? { enabled: false } : { enabled: true, span })

export const queueRunRequest = (token: string): RunRequest => post('/api/queue/run', token)

// ---- the log

export const queueAnchor = (id: number): string => `queue-log-entry-${id}`

const decisionWords: Readonly<Record<QueueDecision, string>> = {
  started: 'Started',
  skipped: 'Not started',
  turnedOn: 'Turned on',
  turnedOff: 'Turned off',
}
const decisionOrder = Object.keys(decisionWords) as QueueDecision[]

// a skip that needs nothing from anyone: a limit or a closed window doing its work
const quiet: ReadonlySet<string> = new Set(['manual', 'outsideHours', 'off', 'dailyLimit', 'maxBuilds', 'until'])

export const queueLogText = (entry: QueueLogEntry): string => {
  const why = entry.reason === null ? '' : `: ${reasonWords[entry.reason] ?? entry.reason}`
  return `${entry.decision === 'skipped' && entry.dispatchId === null && entry.runner !== null ? 'Skipped' : decisionWords[entry.decision] ?? entry.decision}${why}`
}

// a line is an item's, a provider's, or the queue's own; the filter tells them apart by these
const subjectKey = (entry: QueueLogEntry): string => entry.dispatchId !== null ? String(entry.dispatchId) : entry.runner ?? 'queue'
const subjectLabel = (key: string): string => /^\d+$/.test(key) ? `#${key}` : key === 'queue' ? 'The queue' : runnerWords[key as keyof typeof runnerWords] ?? key
// items newest first, then the providers, then the queue
const subjectRank = (key: string): number => /^\d+$/.test(key) ? Number(key) : key === 'queue' ? -2 : -1

const halfDayMs = 12 * 60 * 60_000

// every local date a line's stretch touches
const daysOf = (entry: QueueLogEntry, timeZone?: string): string[] => {
  const to = Math.max(Date.parse(entry.at), Date.parse(entry.lastAt))
  const keys = new Set<string>()
  for (let at = Date.parse(entry.at), steps = 0; at < to && steps < 2000; at += halfDayMs, steps += 1) keys.add(localDateKey(at, timeZone))
  keys.add(localDateKey(to, timeZone))
  return [...keys]
}

const lineOf = (entry: QueueLogEntry, reading: LogReading): LogLine => {
  const first = formatCached(entry.at, reading.nowMs, reading.timeZone)
  const { buildId, dispatchId } = entry
  const until = entry.decision === 'turnedOn' ? /^until (\d{4}-.+)$/.exec(entry.note ?? '')?.[1] : undefined
  return {
    id: entry.id,
    anchor: queueAnchor(entry.id),
    when: entry.lastAt === entry.at ? first : `${first} to ${formatCached(entry.lastAt, reading.nowMs, reading.timeZone)}`,
    subject: subjectLabel(subjectKey(entry)),
    item: dispatchId,
    title: entry.title,
    text: queueLogText(entry),
    // a switch-on keeps its end as an instant, said here as a time of the reader's day
    note: until !== undefined ? `Until ${formatCached(until, reading.nowMs, reading.timeZone)}` : entry.note === null ? null : upper(entry.note),
    tone: entry.decision === 'skipped' && !quiet.has(entry.reason ?? '') ? 'warn' : 'normal',
    count: entry.count > 1 ? `${entry.count} times` : null,
    head: null,
    model: entry.model,
    // a build has no drawer of its own: its item's page shows it, which the line's subject opens
    run: buildId === null ? null : { id: buildId, kind: 'run', key: `line-${entry.id}`, entryId: entry.id, anchor: queueAnchor(entry.id), number: null, title: entry.title, closed: false, text: `build ${buildId}${entry.runner === null ? '' : ` in ${runnerWords[entry.runner]}`}`, name: `Build ${buildId}, on its item's page`, opens: false },
  }
}

export const queueLogModel = (entries: readonly QueueLogEntry[], filters: LogFilters, reading: LogReading): LogModel => {
  const { timeZone } = reading
  const shown = entries.filter((entry) => (filters.pr === '' || subjectKey(entry) === filters.pr)
    && (filters.decision === '' || entry.decision === filters.decision)
    && (filters.day === '' || daysOf(entry, timeZone).includes(filters.day)))
  // a choice the filters hold stays offered even when the log no longer has it, so a select never loses its value
  const choices = (values: readonly string[], held: string): string[] => [...new Set(held === '' ? values : [...values, held])]
  const today = localDateKey(reading.nowMs, timeZone)
  const all = (label: string): LogChoice => ({ value: '', label })
  const filtered = filters.pr !== '' || filters.decision !== '' || filters.day !== ''
  const total = plural(entries.length, 'line', 'lines')
  return {
    lines: shown.map((entry) => lineOf(entry, reading)),
    empty: entries.length === 0 ? 'Nothing recorded yet. Each build the queue starts, and each thing it leaves and why, adds a line here.' : shown.length === 0 ? 'No lines match these filters.' : null,
    prs: [all('Everything'), ...choices(entries.map(subjectKey), filters.pr).sort((a, b) => subjectRank(b) - subjectRank(a) || a.localeCompare(b)).map((value) => ({ value, label: subjectLabel(value) }))],
    decisions: [all('All decisions'), ...decisionOrder.filter((decision) => choices(entries.map((entry) => entry.decision), filters.decision).includes(decision)).map((decision) => ({ value: decision, label: decisionWords[decision] }))],
    days: [all('All days'), ...choices(entries.flatMap((entry) => daysOf(entry, timeZone)), filters.day).sort().reverse().map((value) => ({ value, label: value === today ? 'Today' : formatDay(`${value}T12:00:00Z`, 'UTC') }))],
    summary: `Kept for ${plural(reading.days, 'day', 'days')}, newest first. ${entries.length === 0 ? 'No lines.' : filtered ? `Showing ${shown.length} of ${total}.` : `${total}.`}`,
    filtered,
  }
}
