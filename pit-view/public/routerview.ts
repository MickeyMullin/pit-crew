// public/routerview.ts
// what the page says about the fix router (section 15 of DESIGN.md): the header button and its popover, each record's card in the Agent drawer's Next Action section, the router log's lines, and the requests they send; pure, with every clock reading passed in
import type { RoutedKind } from '../src/config.ts'
import type { RouterItem, RouterView } from '../src/router.ts'
import type { RouterDecision, RouterLogEntry } from '../src/routerstore.ts'
import { sentence, tokenHeader } from './agent.ts'
import type { RunRequest } from './agent.ts'
import type { LogChoice, LogFilters, LogLine, LogModel, LogReading, LogRunLink } from './autoreviewlogview.ts'
import { formatCached, formatDay, localDateKey, plural } from './format.ts'

// what a record is about, as a heading says it
export const kindWords: Readonly<Record<RouterItem['kind'], string>> = {
  conflict: 'Conflicts',
  selfReview: 'Self-review findings',
  changesRequested: 'Changes requested',
  ci: 'Failing CI',
  question: 'A question',
}

// the button that starts a record's fix, named as the drawer names the same start elsewhere
const startWords: Readonly<Record<RoutedKind, string>> = {
  conflict: 'Resolve conflicts',
  selfReview: 'Fix self-review findings',
  changesRequested: 'Fix requested changes',
  ci: 'Fix CI',
}

// ---- the header

export type RouterIndicator = { text: string, state: 'on' | 'off', count: number }

export const routerIndicator = (router: RouterView): RouterIndicator => {
  const parts = [router.enabled ? 'on' : 'off', router.running > 0 ? `${router.running} fixing` : null, router.needsYou > 0 ? `${plural(router.needsYou, 'PR needs', 'PRs need')} you` : null]
  return { text: `Fix router · ${parts.filter((part) => part !== null).join(', ')}`, state: router.enabled ? 'on' : 'off', count: router.needsYou }
}

export type RouterLine = { key: string, number: number, title: string, text: string, detail: string }

export type RouterPopover = {
  enabled: boolean
  now: string
  needsYou: RouterLine[]
  fixing: RouterLine[]
  // everything else it sees: what it would start, and what it leaves alone
  seen: RouterLine[]
}

export const popoverOf = (router: RouterView): RouterPopover => {
  const line = (item: RouterItem): RouterLine => ({ key: `router-item:${item.id}`, number: item.number, title: item.title, text: `#${item.number} · ${kindWords[item.kind]}`, detail: standsText(item, router) })
  const of = (keep: (item: RouterItem) => boolean): RouterLine[] => router.items.filter(keep).sort((a, b) => a.number - b.number || a.id - b.id).map(line)
  return {
    enabled: router.enabled,
    now: router.enabled
      ? `On: it fixes what it sees on your open PRs, at most ${router.maxRunning} at once and ${plural(router.maxRounds, 'round', 'rounds')} for each PR. Its fixes push.`
      : 'Off: it starts nothing. What it sees is still listed here.',
    needsYou: of((item) => item.state === 'needsYou'),
    fixing: of((item) => item.state === 'routed'),
    seen: of((item) => item.state === 'open' || item.state === 'skipped'),
  }
}

// ---- one record

const upper = (text: string): string => text === '' ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}`
const stop = (text: string): string => /[.!?]$/.test(text) ? text : `${text}.`

// where a record stands, in one or two sentences
export const standsText = (item: RouterItem, router: Pick<RouterView, 'enabled'>): string => {
  if (item.state === 'routed') {
    if (item.waiting) return stop(upper(item.note ?? 'its fix is starting'))
    const round = item.round === null ? '' : `, automatic round ${item.round}`
    return `Run ${item.runId} is on it${round}.`
  }
  if (item.state === 'open') {
    const last = item.note === null ? '' : ` Last time: ${stop(item.note)}`
    return router.enabled ? `The router starts its fix when nothing else holds the PR.${last}` : `The router is off, so nothing starts by itself.${last}`
  }
  if (item.reason === 'question') return item.note === null || item.note === 'its session asked a question' ? 'Its session stopped to ask you.' : stop(upper(item.note))
  if (item.reason === 'failed') return `${item.kind === 'question' ? 'The run your answer started failed' : 'Its fix failed'}: ${stop(item.note ?? 'the run says why')}`
  if (item.reason === 'approvedP3') return 'The PR is approved and its self-review has only P3 findings, so nothing is pushed to it. They can be resolved in a new PR.'
  return item.note === null ? 'It is left alone.' : stop(upper(item.note))
}

export type RouterCard = {
  id: number
  heading: string
  // what was seen
  seen: string | null
  stands: string
  tone: 'normal' | 'warn'
  question: string | null
  // the P3 findings a new PR would resolve, and where it would be made
  findings: string[]
  newPr: string | null
  approval: string | null
  start: string | null
  canReply: boolean
  canDismiss: boolean
}

export const cardOf = (item: RouterItem, router: Pick<RouterView, 'enabled'>): RouterCard => {
  const offer = item.newPr
  return {
    id: item.id,
    heading: kindWords[item.kind],
    seen: item.seen === null ? null : stop(upper(item.seen)),
    stands: standsText(item, router),
    tone: item.state === 'needsYou' ? 'warn' : 'normal',
    question: item.question,
    findings: offer === null ? [] : [...offer.findings, ...(offer.omitted === 0 ? [] : [`${offer.omitted} more in the report`])],
    newPr: offer === null ? null : `Opens a draft PR from ${offer.branch} to ${offer.base}; this PR gets no push and keeps its approval.`,
    approval: item.approved && offer === null && (item.canStart || item.canReply || item.state === 'routed') ? 'This PR is approved. The fix pushes to it, which dismisses the approval where the repository is set to.' : null,
    start: !item.canStart || item.kind === 'question' ? null : offer !== null ? 'Resolve in a new PR' : item.reason === 'failed' || item.reason === 'stopped' ? `${startWords[item.kind]} again` : startWords[item.kind],
    canReply: item.canReply,
    canDismiss: item.state !== 'routed',
  }
}

const cardOrder: Readonly<Record<RouterItem['state'], number>> = { needsYou: 0, routed: 1, open: 2, skipped: 3, fixed: 4, gone: 4 }

// a PR's cards, what needs the owner first
export const cardsOf = (router: RouterView | null, number: number): RouterCard[] => router === null ? [] : router.items
  .filter((item) => item.number === number)
  .sort((a, b) => cardOrder[a.state] - cardOrder[b.state] || a.id - b.id)
  .map((item) => cardOf(item, router))

// ---- the requests

export const switchRequest = (enabled: boolean, token: string): RunRequest => ({
  url: '/api/router/switch',
  init: { method: 'POST', headers: { 'Content-Type': 'application/json', [tokenHeader]: token }, body: JSON.stringify({ enabled }) },
})

export type CardAction = { kind: 'start' } | { kind: 'reply', text: string } | { kind: 'dismiss' }

export const cardRequest = (id: number, action: CardAction, token: string): RunRequest => ({
  url: `/api/router/attention/${id}/${action.kind}`,
  init: action.kind === 'reply'
    ? { method: 'POST', headers: { 'Content-Type': 'application/json', [tokenHeader]: token }, body: JSON.stringify({ text: action.text }) }
    : { method: 'POST', headers: { [tokenHeader]: token } },
})

export const refusedText = (status: number, error: string | null): string => {
  if (status === 403) return 'Reload the page: Pit View has restarted since this page loaded.'
  if (status === 0) return 'Pit View did not answer. Check that it is running, then try again.'
  const text = sentence(error ?? '')
  return text === '' ? `Pit View refused with status ${status}.` : upper(text)
}

// ---- the log

export const routerAnchor = (id: number): string => `router-log-entry-${id}`

const decisionWords: Readonly<Record<RouterDecision, string>> = {
  detected: 'Seen',
  routed: 'Fix started',
  waiting: 'Waiting for its session',
  started: 'You started the fix',
  replied: 'You answered',
  skipped: 'Not started',
  needsYou: 'Needs you',
  fixed: 'Fixed',
  failed: 'Failed',
  stopped: 'Stopped by you',
  gone: 'No longer there',
  markedReady: 'Marked ready for review',
}
const decisionOrder = Object.keys(decisionWords) as RouterDecision[]

// why something was not started or needs the owner; a line whose reason says it all shows no note
const reasonWords: Readonly<Record<string, string>> = {
  question: 'a question waits for your answer',
  failed: 'its fix failed twice, or failed after you started it',
  cap: 'the PR has had its automatic rounds',
  ask: 'its policy is to ask you first',
  off: 'its policy is off',
  approvedP3: 'approved, with only P3 findings',
  notPrimary: 'its base is not the primary branch',
  stopped: 'you stopped it',
  dismissed: 'you dismissed it',
  switchOff: 'the router is off',
  inFlight: 'something else runs or waits on the PR',
  atCapacity: 'as many fixes as may run at once are running',
  stale: 'the PR has not been read since a run pushed',
  refused: 'the start was refused',
  waitEnded: 'its wait ended',
}

const modeWords: Readonly<Record<NonNullable<RouterLogEntry['mode']>, string>> = { resume: 'resumed session', fork: 'forked session', handoff: 'new session from a handoff', fresh: 'fresh session' }

const subjectWords = (entry: RouterLogEntry): string => entry.kind === 'markReady' ? 'Mark ready' : kindWords[entry.kind]

export const routerLogText = (entry: RouterLogEntry): string => {
  const why = entry.reason === null ? null : reasonWords[entry.reason] ?? entry.reason
  const parts = [`${subjectWords(entry)} · ${decisionWords[entry.decision] ?? entry.decision}${why === null ? '' : `: ${why}`}`]
  if (entry.mode !== null) parts.push(modeWords[entry.mode] ?? entry.mode)
  if (entry.round !== null) parts.push(`round ${entry.round}`)
  return parts.join(' · ')
}

const halfDayMs = 12 * 60 * 60_000

// every local date a line's stretch touches
const daysOf = (entry: RouterLogEntry, timeZone?: string): string[] => {
  const to = Math.max(Date.parse(entry.at), Date.parse(entry.lastAt))
  const keys = new Set<string>()
  for (let at = Date.parse(entry.at), steps = 0; at < to && steps < 2000; at += halfDayMs, steps += 1) keys.add(localDateKey(at, timeZone))
  keys.add(localDateKey(to, timeZone))
  return [...keys]
}

const runLink = (entry: RouterLogEntry, reading: LogReading): LogRunLink | null => {
  if (entry.runId === null) return null
  const closed = !reading.isOpen(entry.number)
  return {
    id: entry.runId, kind: 'run', key: `line-${entry.id}`, entryId: entry.id, anchor: routerAnchor(entry.id), number: entry.number, title: entry.title, closed,
    text: `run ${entry.runId}`, name: `Open the Agent drawer of #${entry.number}, run ${entry.runId}${closed ? ' (the PR is closed)' : ''}`, opens: true,
  }
}

const lineOf = (entry: RouterLogEntry, reading: LogReading): LogLine => {
  const first = formatCached(entry.at, reading.nowMs, reading.timeZone)
  return {
    id: entry.id,
    anchor: routerAnchor(entry.id),
    when: entry.lastAt === entry.at ? first : `${first} to ${formatCached(entry.lastAt, reading.nowMs, reading.timeZone)}`,
    subject: `#${entry.number}`,
    title: entry.title,
    text: routerLogText(entry),
    note: entry.note,
    tone: entry.decision === 'failed' || entry.decision === 'needsYou' ? 'warn' : 'normal',
    count: entry.count > 1 ? `${entry.count} times` : null,
    head: entry.head,
    model: null,
    run: runLink(entry, reading),
  }
}

export const routerLogModel = (entries: readonly RouterLogEntry[], filters: LogFilters, reading: LogReading): LogModel => {
  const { timeZone } = reading
  const shown = entries.filter((entry) => (filters.pr === '' || String(entry.number) === filters.pr)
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
    empty: entries.length === 0 ? 'Nothing recorded yet. Each thing the router sees, starts, or leaves alone adds a line here.' : shown.length === 0 ? 'No lines match these filters.' : null,
    prs: [all('All PRs'), ...choices(entries.map((entry) => String(entry.number)), filters.pr).sort((a, b) => Number(b) - Number(a)).map((value) => ({ value, label: `#${value}` }))],
    decisions: [all('All decisions'), ...decisionOrder.filter((decision) => choices(entries.map((entry) => entry.decision), filters.decision).includes(decision)).map((decision) => ({ value: decision, label: decisionWords[decision] }))],
    days: [all('All days'), ...choices(entries.flatMap((entry) => daysOf(entry, timeZone)), filters.day).sort().reverse().map((value) => ({ value, label: value === today ? 'Today' : formatDay(`${value}T12:00:00Z`, 'UTC') }))],
    summary: `Kept for ${plural(reading.days, 'day', 'days')}, newest first. ${entries.length === 0 ? 'No lines.' : filtered ? `Showing ${shown.length} of ${total}.` : `${total}.`}`,
    filtered,
  }
}
