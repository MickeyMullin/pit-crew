// test/ui-closed.test.ts
// the Closed section's pure parts (public/closed.ts and its columns), run under Node against
// ranges from the server's own day rules and rows derived from the invented fixtures
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { deriveClosed } from '../src/derive.ts'
import type { ClosedRange, ClosedRow, ClosedView } from '../src/derive.ts'
import { closedRanges } from '../src/time.ts'
import { closedSummary, customFor, customRange, cycleLimitNote, editDates, hasTickets, limitNote, mondayNote, rangeButtons, rangeDays, resolveChoice, showsDate, whenText } from '../public/closed.ts'
import type { CustomClosed } from '../public/closed.ts'
import { closedSortValues, comparator, initialControls, setClosedRange } from '../public/filters.ts'
import { formatClock, setTimeFormat } from '../public/format.ts'
import { closedColumns } from '../public/tables.ts'
import { scenario } from './fixtures/scenario.ts'
import { closedSearch, fakeTime } from './helpers.ts'

const zone = scenario.timeZone

const config = (change: Partial<Config> = {}): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, ...change })

// both ranges as the server computes them at an instant, with no rows
const rangesAt = (now: string, todayStartsAt: Config['todayStartsAt'] = 'local'): ClosedView => {
  const { today, yesterday } = closedRanges(fakeTime(now).clock, { todayStartsAt, timeZone: zone })
  return { today: { ...today, rows: [] }, yesterday: { ...yesterday, rows: [] }, limited: false }
}

const fixtureClosed = async (change: Partial<Config> = {}): Promise<ClosedView> =>
  deriveClosed((await closedSearch()).data.search.nodes, { config: config(change), clock: fakeTime().clock, timeZone: zone })

test('a weekday names its own day for Today and the day before for Yesterday', () => {
  const tuesday = rangesAt('2026-10-27T14:05:38Z')
  assert.equal(rangeDays(tuesday.today), 'Tue Oct 27')
  assert.equal(rangeDays(tuesday.yesterday), 'Mon Oct 26')
  assert.deepEqual(rangeButtons(tuesday, 'today'), [
    { key: 'today', label: 'Today', pressed: true, tip: 'Tue Oct 27' },
    { key: 'yesterday', label: 'Yesterday', pressed: false, tip: 'Mon Oct 26' },
  ])
  assert.equal(mondayNote(tuesday), null)
})

test('on a Monday, Yesterday* covers Friday through Sunday, with its tip and the footnote', () => {
  const monday = rangesAt(scenario.now)
  assert.equal(rangeDays(monday.today), 'Mon Oct 26')
  assert.equal(rangeDays(monday.yesterday), 'Fri Oct 23 – Sun Oct 25')
  assert.deepEqual(rangeButtons(monday, 'yesterday'), [
    { key: 'today', label: 'Today', pressed: false, tip: 'Mon Oct 26' },
    { key: 'yesterday', label: 'Yesterday*', pressed: true, tip: 'Monday: covers Friday through Sunday' },
  ])
  assert.equal(mondayNote(monday), '* On Mondays, Yesterday covers Friday through Sunday.')
  // a Monday-rule range shows the weekday on its times
  assert.equal(formatClock('2026-10-25T21:53:00Z', monday.yesterday.isMondayRule, zone), 'Sun 5:53 PM')
  assert.equal(formatClock('2026-10-26T13:10:00Z', monday.today.isMondayRule, zone), '9:10 AM')
})

test('a Fri–Sun range across a DST change still names Friday and Sunday', () => {
  // DST ends on Sunday Nov 1 2026 and starts on Sunday Mar 14 2027 in New York
  const fall = rangesAt('2026-11-02T15:00:00Z')
  assert.deepEqual([fall.yesterday.from, fall.yesterday.to], ['2026-10-30T04:00:00Z', '2026-11-02T05:00:00Z'])
  assert.equal(rangeDays(fall.yesterday), 'Fri Oct 30 – Sun Nov 1')
  assert.equal(rangeDays(fall.today), 'Mon Nov 2')
  const spring = rangesAt('2027-03-15T15:00:00Z')
  assert.equal(rangeDays(spring.yesterday), 'Fri Mar 12 – Sun Mar 14')
  // the 25-hour and 23-hour days themselves
  assert.equal(rangeDays(rangesAt('2026-11-02T03:00:00Z').today), 'Sun Nov 1')
  assert.equal(rangeDays(rangesAt('2027-03-15T03:00:00Z').today), 'Sun Mar 14')
})

test('UTC days name their own dates, which the server names, so no browser zone can move them', () => {
  const monday = rangesAt('2026-10-26T14:05:38Z', 'utc')
  assert.equal(monday.yesterday.from, '2026-10-23T00:00:00Z')
  assert.deepEqual([monday.today.fromDay, monday.today.toDay, monday.yesterday.fromDay, monday.yesterday.toDay], ['2026-10-26', '2026-10-26', '2026-10-23', '2026-10-25'])
  assert.equal(rangeDays(monday.today), 'Mon Oct 26')
  assert.equal(rangeDays(monday.yesterday), 'Fri Oct 23 – Sun Oct 25')
})

test('the summary gives the range\'s days and its tally', async () => {
  const closed = await fixtureClosed()
  assert.equal(closedSummary(closed.today), 'Mon Oct 26 · 1 merged, 1 closed unmerged')
  assert.equal(closedSummary(closed.yesterday), 'Fri Oct 23 – Sun Oct 25 · 4 merged, 2 closed unmerged')
  assert.equal(closedSummary(rangesAt('2026-10-27T14:05:38Z').today), 'Tue Oct 27 · 0 merged, 0 closed unmerged')
})

const keys = (range: ClosedRange): string[] => closedColumns(range).map((column) => column.key)

test('the Ticket column sits between PR and Title only when a row in the range has a ticket', async () => {
  const closed = await fixtureClosed()
  assert.ok(hasTickets(closed.today))
  assert.deepEqual(keys(closed.today), ['outcome', 'pr', 'ticket', 'title', 'author', 'closedBy', 'when'])
  // a no-ticket marker alone still shows the column
  const markerOnly = { ...closed.today, rows: closed.today.rows.filter((row) => row.tickets.every((ticket) => ticket.system === 'none')) }
  assert.equal(markerOnly.rows.length, 1)
  assert.deepEqual(keys(markerOnly), keys(closed.today))
  // no ticket systems, or an empty range, hides it
  const untracked = await fixtureClosed({ tickets: [] })
  assert.ok(untracked.yesterday.rows.length > 0)
  assert.equal(hasTickets(untracked.yesterday), false)
  assert.deepEqual(keys(untracked.yesterday), ['outcome', 'pr', 'title', 'author', 'closedBy', 'when'])
  assert.deepEqual(keys(rangesAt('2026-10-27T14:05:38Z').today), keys(untracked.yesterday))
  assert.equal(closedColumns(closed.today).find((column) => column.key === 'ticket')?.sort, closedSortValues.ticket)
})

test('Ticket sorts by the first ticket\'s label, rows without one last', async () => {
  const closed = await fixtureClosed()
  const rows: ClosedRow[] = [...closed.today.rows, ...closed.yesterday.rows]
  assert.ok(rows.some((row) => row.tickets.length === 0))
  const sorted = [...rows].sort(comparator(closedSortValues.ticket, 'asc'))
  const labels = sorted.map((row) => row.tickets[0]?.label ?? null)
  const firstEmpty = labels.indexOf(null)
  assert.ok(firstEmpty > 0)
  assert.ok(labels.slice(firstEmpty).every((label) => label === null), 'rows without a ticket come last')
  const present = labels.slice(0, firstEmpty) as string[]
  assert.deepEqual(present, [...present].sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' })))
})

test('the range switches locally and releases a tile only when it changes', () => {
  const pressed = { ...initialControls(), tile: 'closedToday' as const }
  assert.equal(setClosedRange(pressed, 'today'), pressed)
  assert.deepEqual(setClosedRange(pressed, 'yesterday'), { ...pressed, closedRange: 'yesterday', tile: null })
})

test('dates of the viewer\'s own replace the range and release a tile; the same dates again change nothing', () => {
  const pressed = { ...initialControls(), tile: 'closedToday' as const }
  const week = setClosedRange(pressed, { from: '2026-10-19', to: '2026-10-25' })
  assert.deepEqual(week, { ...pressed, closedRange: { from: '2026-10-19', to: '2026-10-25' }, tile: null })
  assert.equal(setClosedRange(week, { from: '2026-10-19', to: '2026-10-25' }), week)
  assert.deepEqual(setClosedRange(week, 'today').closedRange, 'today')
})

test('Today and Yesterday name their days for the date fields, and dates equal to either are that range', () => {
  const monday = rangesAt(scenario.now)
  assert.deepEqual(resolveChoice(monday, 'today'), { key: 'today', dates: { from: '2026-10-26', to: '2026-10-26' } })
  // on a Monday Yesterday* fills Friday through Sunday
  assert.deepEqual(resolveChoice(monday, 'yesterday'), { key: 'yesterday', dates: { from: '2026-10-23', to: '2026-10-25' } })
  assert.equal(resolveChoice(monday, { from: '2026-10-26', to: '2026-10-26' }).key, 'today')
  assert.equal(resolveChoice(monday, { from: '2026-10-23', to: '2026-10-25' }).key, 'yesterday')
  for (const dates of [{ from: '2026-10-25', to: '2026-10-25' }, { from: '2026-10-26', to: '' }, { from: '', to: '' }, { from: '2026-10-19', to: '2026-10-25' }]) {
    assert.deepEqual(resolveChoice(monday, dates), { key: 'custom', dates })
  }
  // neither button reads pressed for the viewer's own dates
  assert.deepEqual(rangeButtons(monday, 'custom').map((button) => button.pressed), [false, false])
})

test('a date field changed keeps the range in order, and an empty field is no bound', () => {
  const week = { from: '2026-10-19', to: '2026-10-25' }
  assert.deepEqual(editDates(week, 'from', '2026-10-21'), { from: '2026-10-21', to: '2026-10-25' })
  assert.deepEqual(editDates(week, 'to', ''), { from: '2026-10-19', to: '' })
  assert.deepEqual(editDates(week, 'from', ''), { from: '', to: '2026-10-25' })
  // a from after the to, or a to before the from, brings the other end along
  assert.deepEqual(editDates(week, 'from', '2026-10-28'), { from: '2026-10-28', to: '2026-10-28' })
  assert.deepEqual(editDates(week, 'to', '2026-10-12'), { from: '2026-10-12', to: '2026-10-12' })
  assert.deepEqual(editDates({ from: '', to: '2026-10-25' }, 'from', '2026-11-01'), { from: '2026-11-01', to: '2026-11-01' })
})

test('the summary names open-ended and unbounded ranges', () => {
  const range = (fromDay: string, toDay: string): ClosedRange => ({ label: 'Dates', isMondayRule: false, from: '', to: '', fromDay, toDay, rows: [] })
  assert.equal(rangeDays(range('2026-10-19', '2026-10-25')), 'Mon Oct 19 – Sun Oct 25')
  assert.equal(rangeDays(range('2026-10-19', '')), 'Since Mon Oct 19')
  assert.equal(rangeDays(range('', '2026-10-25')), 'Through Sun Oct 25')
  assert.equal(rangeDays(range('', '')), 'All dates')
  assert.equal(closedSummary(range('2025-12-31', '2026-01-01')), 'Wed Dec 31 – Thu Jan 1 · 0 merged, 0 closed unmerged')
})

test('When reads the clock across one day, the weekday on a Monday\'s Yesterday*, and the date across other days, in the time format', () => {
  const monday = rangesAt(scenario.now)
  const days = (fromDay: string, toDay: string) => ({ isMondayRule: false, fromDay, toDay })
  const now = Date.parse(scenario.now)
  try {
    setTimeFormat('12h')
    assert.equal(whenText('2026-10-26T13:10:00Z', monday.today, now, zone), '9:10 AM')
    assert.equal(whenText('2026-10-25T21:53:00Z', monday.yesterday, now, zone), 'Sun 5:53 PM')
    assert.equal(whenText('2026-10-20T21:53:00Z', days('2026-10-19', '2026-10-25'), now, zone), 'Oct 20, 5:53 PM')
    assert.equal(whenText('2026-10-20T21:53:00Z', days('2026-10-19', ''), now, zone), 'Oct 20, 5:53 PM')
    // another year shows its year
    assert.equal(whenText('2025-12-30T21:53:00Z', days('', '2026-10-25'), now, zone), 'Dec 30, 2025, 4:53 PM')
    setTimeFormat('24h')
    assert.equal(whenText('2026-10-26T13:10:00Z', monday.today, now, zone), '09:10')
    assert.equal(whenText('2026-10-25T21:53:00Z', monday.yesterday, now, zone), 'Sun 17:53')
    assert.equal(whenText('2026-10-20T21:53:00Z', days('2026-10-19', '2026-10-25'), now, zone), 'Oct 20, 17:53')
  } finally {
    setTimeFormat('12h')
  }
  assert.deepEqual([showsDate(monday.today), showsDate(monday.yesterday), showsDate(days('2026-10-19', '2026-10-19')), showsDate(days('2026-10-19', '2026-10-20')), showsDate(days('', ''))], [false, false, false, true, true])
  assert.equal(closedColumns({ ...monday.today, rows: [] }).find((column) => column.key === 'when')?.width, '112px')
  assert.equal(closedColumns({ ...days('2026-10-19', '2026-10-25'), label: 'Dates', from: '', to: '', rows: [] }).find((column) => column.key === 'when')?.width, '176px')
})

test('a read of the viewer\'s own dates counts only for those dates and that repository, and says when GitHub stopped short', async () => {
  const closed = await fixtureClosed()
  const dates = { from: '2026-10-19', to: '2026-10-25' }
  const answer = { repo: scenario.repo, range: { ...closed.yesterday, label: 'Dates', fromDay: dates.from, toDay: dates.to }, total: 6, limited: false, source: 'github' as const, fetchedAt: scenario.now }
  const custom: CustomClosed = { repo: scenario.repo, dates, searched: scenario.now, state: 'ready', answer, error: null }
  assert.equal(customFor(custom, scenario.repo, dates), custom)
  assert.equal(customFor(custom, 'octo-example/other', dates), null)
  assert.equal(customFor(custom, scenario.repo, { ...dates, to: '' }), null)
  assert.equal(customRange(custom, dates).rows.length, 6)
  // nothing read yet: no rows, and the range still names its days
  assert.deepEqual(customRange(null, dates), { label: 'Dates', isMondayRule: false, from: '', to: '', fromDay: dates.from, toDay: dates.to, rows: [] })
  assert.equal(limitNote(custom), null)
  assert.equal(limitNote({ ...custom, answer: { ...answer, total: 2345, limited: true } }),
    'GitHub\'s search returns at most 1,000 PRs. This range holds 2345, and the 6 listed are the most recently updated; narrow the range to see the rest.')
})

test('Today and Yesterday say so when the closed search behind them reached GitHub\'s cap, and dates of the viewer\'s own leave it to their own note', async () => {
  const closed = await fixtureClosed()
  assert.equal(closed.limited, false)
  assert.equal(cycleLimitNote(closed, 'today'), null)
  const capped = { ...closed, limited: true }
  const words = 'GitHub\'s search returns at most 1,000 PRs, and more closed PRs than that were updated since Yesterday began, so Today and Yesterday may be missing some.'
  assert.equal(cycleLimitNote(capped, 'today'), words)
  assert.equal(cycleLimitNote(capped, 'yesterday'), words)
  assert.equal(cycleLimitNote(capped, 'custom'), null)
})
