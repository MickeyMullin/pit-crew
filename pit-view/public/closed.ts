// public/closed.ts
// the Closed section's pure parts: the Today / Yesterday control and the date fields beside it, the range summary, the
// Monday footnote, the When column's text, and whether the Ticket column shows; no DOM here
import type { ClosedAnswer, ClosedRange, ClosedRow, ClosedView } from '../src/derive.ts'
import type { ClosedChoice, ClosedDates, ClosedRangeKey } from './filters.ts'
import { formatClock, formatDayClock, formatDayKey } from './format.ts'

// a range's days, from the calendar days the server named for it, so a day that DST lengthens or shortens, or a range of UTC
// days (todayStartsAt utc) read in another browser zone, still names its own dates: "Mon Oct 26", "Fri Oct 23 – Sun Oct 25",
// "Since Mon Oct 19", "Through Sun Oct 25", or "All dates"
export const rangeDays = (range: Pick<ClosedRange, 'fromDay' | 'toDay'>): string => {
  const { fromDay, toDay } = range
  if (fromDay === '' && toDay === '') return 'All dates'
  if (fromDay === '') return `Through ${formatDayKey(toDay)}`
  if (toDay === '') return `Since ${formatDayKey(fromDay)}`
  return fromDay === toDay ? formatDayKey(fromDay) : `${formatDayKey(fromDay)} – ${formatDayKey(toDay)}`
}

export const closedTally = (rows: readonly Pick<ClosedRow, 'outcome'>[]): string => {
  const merged = rows.filter((row) => row.outcome === 'merged').length
  return `${merged} merged, ${rows.length - merged} closed unmerged`
}

// beside the heading: "Mon Oct 26 · 10 merged, 3 closed unmerged"
export const closedSummary = (range: ClosedRange): string =>
  `${rangeDays(range)} · ${closedTally(range.rows)}`

// what the Closed section shows: Today or Yesterday, which the view keeps live, or the viewer's own dates; dates equal to Today's
// or Yesterday's days are that range, so its button reads pressed and its rows follow the patches
export type ResolvedRange = { key: ClosedRangeKey | 'custom', dates: ClosedDates }

export const resolveChoice = (closed: ClosedView, choice: ClosedChoice): ResolvedRange => {
  if (typeof choice === 'string') return { key: choice, dates: { from: closed[choice].fromDay, to: closed[choice].toDay } }
  for (const key of ['today', 'yesterday'] as const) {
    if (choice.from === closed[key].fromDay && choice.to === closed[key].toDay) return { key, dates: choice }
  }
  return { key: 'custom', dates: choice }
}

// a date field changed, its value YYYY-MM-DD or empty for no bound on that side; a from after the to, or a to before the from,
// brings the other end to the same day, so the range is never empty by its order
export const editDates = (dates: ClosedDates, field: 'from' | 'to', value: string): ClosedDates => {
  const next = { ...dates, [field]: value }
  if (next.from !== '' && next.to !== '' && next.from > next.to) {
    if (field === 'from') next.to = value
    else next.from = value
  }
  return next
}

export type RangeButton = { key: ClosedRangeKey, label: string, pressed: boolean, tip: string }

// the segmented control; on a Monday Yesterday reads Yesterday* and covers Friday through Sunday. Neither is pressed while the
// section shows dates of the viewer's own
export const rangeButtons = (closed: ClosedView, selected: ResolvedRange['key']): RangeButton[] => [
  { key: 'today', label: closed.today.label, pressed: selected === 'today', tip: rangeDays(closed.today) },
  {
    key: 'yesterday',
    label: closed.yesterday.label,
    pressed: selected === 'yesterday',
    tip: closed.yesterday.isMondayRule ? 'Monday: covers Friday through Sunday' : rangeDays(closed.yesterday),
  },
]

// shown under the table whenever Yesterday carries the asterisk
export const mondayNote = (closed: ClosedView): string | null =>
  closed.yesterday.isMondayRule ? '* On Mondays, Yesterday covers Friday through Sunday.' : null

// the read of the viewer's own dates (GET /api/closed): loading until it answers; an answer for other dates or another
// repository is not this one's. searched is when the closed search the view held as it was asked was fetched, so dates that
// reach today are read again after a newer one
export type CustomClosed = { repo: string, dates: ClosedDates, searched: string | null, state: 'loading' | 'ready' | 'failed', answer: ClosedAnswer | null, error: string | null }

export const customFor = (custom: CustomClosed | null, repo: string, dates: ClosedDates): CustomClosed | null =>
  custom !== null && custom.repo === repo && custom.dates.from === dates.from && custom.dates.to === dates.to ? custom : null

// the rows of the viewer's own dates, or none while they are read or after the read failed
export const customRange = (custom: CustomClosed | null, dates: ClosedDates): ClosedRange =>
  custom?.answer?.range ?? { label: 'Dates', isMondayRule: false, from: '', to: '', fromDay: dates.from, toDay: dates.to, rows: [] }

// under the table when GitHub's search stopped short of the range
export const limitNote = (custom: CustomClosed | null): string | null => {
  const answer = custom?.answer
  if (answer === undefined || answer === null || !answer.limited) return null
  return `GitHub's search returns at most 1,000 PRs. This range holds ${answer.total}, and the ${answer.range.rows.length} listed are the most recently updated; narrow the range to see the rest.`
}

// under Today or Yesterday when the cycle's closed search reached GitHub's cap: it finds PRs updated since Yesterday began, so
// more than 1,000 of those leaves out some that closed in either range
export const cycleLimitNote = (closed: ClosedView, key: ResolvedRange['key']): string | null =>
  key !== 'custom' && closed.limited
    ? 'GitHub\'s search returns at most 1,000 PRs, and more closed PRs than that were updated since Yesterday began, so Today and Yesterday may be missing some.'
    : null

// the When column: the clock alone across one day, with the weekday across Friday to Sunday on a Monday, and with the date
// across any other range of days
export const showsDate = (range: Pick<ClosedRange, 'fromDay' | 'toDay' | 'isMondayRule'>): boolean =>
  !range.isMondayRule && (range.fromDay === '' || range.fromDay !== range.toDay)

export const whenText = (closedAt: string, range: Pick<ClosedRange, 'fromDay' | 'toDay' | 'isMondayRule'>, nowMs: number, timeZone?: string): string =>
  showsDate(range) ? formatDayClock(closedAt, nowMs, timeZone) : formatClock(closedAt, range.isMondayRule, timeZone)

// the Ticket column shows only when a row in the range has one; a no-ticket marker counts
export const hasTickets = (range: Pick<ClosedRange, 'rows'>): boolean => range.rows.some((row) => row.tickets.length > 0)
