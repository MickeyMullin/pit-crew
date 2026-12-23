// src/tickettime.ts
// which of two readings of a ticket stands (section 16 of DESIGN.md, The newer data stands), one rule for every writer of the work store's tickets table: the CSV import, an intake batch, and the Jira reader. Pure: the stored row, the reading, and the machine's time zone are arguments
import { instantAt, parseDayKey } from './time.ts'

// the source a ticket written by the Jira reader is stored under
export const jiraSource = 'jira-api'

const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
// 22/Dec/26 3:45 PM, as Jira writes a time, with a year of two digits or four and a clock of 12 hours or 24
const jiraTime = /^(\d{1,2})\/([a-z]{3})\/(\d{4}|\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap]m))?$/i
// 2026-12-22, alone or with a time, which may name its offset
const isoTime = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?\s*(?:(Z)|([+-])(\d{2}):?(\d{2}))?)?$/i

// a ticket's Updated, from an export, a batch, or Jira, as ISO 8601 in UTC, or null when it is not a time. One that names no offset is read in timeZone, the machine's, since nothing says whose it is
export const ticketTime = (text: string, timeZone: string): string | null => {
  const jira = jiraTime.exec(text.trim())
  const iso = jira === null ? isoTime.exec(text.trim()) : null
  const parts = jira ?? iso
  if (parts === null) return null
  const number = (at: number): number => Number(parts[at] ?? 0)
  const two = (value: number): string => String(value).padStart(2, '0')
  const month = jira === null ? number(2) : months.indexOf((jira[2] as string).toLowerCase()) + 1
  const year = jira === null ? number(1) : jira[3]?.length === 2 ? 2000 + number(3) : number(3)
  const date = parseDayKey(`${year}-${two(month)}-${two(jira === null ? number(3) : number(1))}`)
  let hours = number(4)
  const half = jira?.[7]?.toLowerCase()
  if (half !== undefined) {
    if (hours < 1 || hours > 12) return null
    hours = hours % 12 + (half === 'pm' ? 12 : 0)
  }
  if (date === null || hours > 23 || number(5) > 59 || number(6) > 59) return null
  // no zone is further than 14 hours from UTC
  if (iso?.[9] !== undefined && (number(10) * 60 + number(11) > 14 * 60 || number(11) > 59)) return null
  const past = number(6) * 1000 + (iso === null ? 0 : Number((iso[7] ?? '').padEnd(3, '0')))
  const minutes = hours * 60 + number(5)
  if (iso?.[8] === undefined && iso?.[9] === undefined) return new Date(instantAt(date, minutes, timeZone) + past).toISOString()
  const offset = iso[9] === undefined ? 0 : (iso[9] === '-' ? -1 : 1) * (number(10) * 60 + number(11))
  return new Date(Date.UTC(date.year, date.month - 1, date.day) + (minutes - offset) * 60_000 + past).toISOString()
}

// a stored row's source, Updated, and when it was written, as the tickets table holds them
type Row = Record<string, unknown>

const millis = (value: unknown, timeZone: string): number | null => {
  const time = typeof value === 'string' ? ticketTime(value, timeZone) : null
  return time === null ? null : Date.parse(time)
}

// whether a stored row stands against an export's or a batch's reading, whose Updated is given. A row the Jira reader wrote is as new as the later of the read, since it says what Jira held then, and its Updated, which a skewed clock may put after it; any other is as new as its own Updated. A later one stands, and so does any dated one against a reading with no time, or one that cannot be read, since nothing then shows the reading to be newer
export const rowStands = (row: Row, updated: string | null, timeZone: string): boolean => {
  const read = row.source === jiraSource ? millis(row.fetched_at, timeZone) : null
  const updatedAt = millis(row.updated, timeZone)
  const stored = read === null ? updatedAt : Math.max(read, updatedAt ?? read)
  const given = millis(updated, timeZone)
  return stored !== null && (given === null || stored > given)
}

// whether a stored row stands against the Jira reader's reading. What Jira says now is newer than anything stored before the read began, so only a row another writer stored since, with a later Updated than the read's (or than when it began, when Jira gave none), does
export const rowStandsAgainstJira = (row: Row, updated: string | null, began: string, timeZone: string): boolean => {
  if (row.source === jiraSource || Date.parse(String(row.fetched_at)) < Date.parse(began)) return false
  const stored = millis(row.updated, timeZone)
  return stored !== null && stored > (millis(updated, timeZone) ?? Date.parse(began))
}
