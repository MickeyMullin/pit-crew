// public/format.ts
// pure formatting for the page: ages, durations, times, and counts; every clock reading is passed in

const second = 1000
const minute = 60 * second
const hour = 60 * minute
const day = 24 * hour

// relative age as section 5 writes it: minutes under an hour, hours under a day, days otherwise
export const formatAge = (fromIso: string, nowMs: number): string => {
  const elapsed = Math.max(0, nowMs - Date.parse(fromIso))
  if (elapsed < hour) return `${Math.floor(elapsed / minute)}m`
  if (elapsed < day) return `${Math.floor(elapsed / hour)}h`
  return `${Math.floor(elapsed / day)}d`
}

// the header's "updated 38s ago": seconds under a minute, then the row ages
export const formatSince = (fromIso: string, nowMs: number): string => {
  const elapsed = Math.max(0, nowMs - Date.parse(fromIso))
  if (elapsed < 10 * second) return 'just now'
  if (elapsed < minute) return `${Math.floor(elapsed / second)}s ago`
  return `${formatAge(fromIso, nowMs)} ago`
}

// how long a run has gone: seconds under a minute, minutes under an hour, then hours and minutes
export const formatDuration = (fromIso: string, nowMs: number): string => {
  const elapsed = Math.max(0, nowMs - Date.parse(fromIso))
  if (elapsed < minute) return `${Math.floor(elapsed / second)}s`
  if (elapsed < hour) return `${Math.floor(elapsed / minute)}m`
  const minutes = Math.floor((elapsed % hour) / minute)
  return minutes === 0 ? `${Math.floor(elapsed / hour)}h` : `${Math.floor(elapsed / hour)}h ${minutes}m`
}

// refreshSeconds as the header shows it: "every 5m"
export const formatInterval = (seconds: number): string =>
  seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`

// the Settings preference for how clock times read; this module is the only place a time is turned into text, so one switch covers every screen
export type TimeFormat = '12h' | '24h'

let timeFormat: TimeFormat = '12h'

export const getTimeFormat = (): TimeFormat => timeFormat

export const setTimeFormat = (format: TimeFormat): void => {
  timeFormat = format
}

// anything but 24h is the 12 hour default, as for a config that predates the setting
export const parseTimeFormat = (value: unknown): TimeFormat => value === '24h' ? '24h' : '12h'

type DateStyle = 'clock' | 'weekdayClock' | 'dayClock' | 'yearDayClock' | 'day'

const clockOptions = (): Intl.DateTimeFormatOptions =>
  timeFormat === '24h' ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : { hour: 'numeric', minute: '2-digit', hourCycle: 'h12' }

const styleOptions = (style: DateStyle): Intl.DateTimeFormatOptions => {
  switch (style) {
    case 'clock':
      return clockOptions()
    case 'weekdayClock':
      return { weekday: 'short', ...clockOptions() }
    case 'dayClock':
      return { month: 'short', day: 'numeric', ...clockOptions() }
    case 'yearDayClock':
      return { year: 'numeric', month: 'short', day: 'numeric', ...clockOptions() }
    default:
      return { weekday: 'short', month: 'short', day: 'numeric' }
  }
}

const formats = new Map<string, Intl.DateTimeFormat>()

// the browser's zone unless one is named; tests name one so they read the same anywhere
const formatOf = (style: DateStyle, timeZone: string | undefined): Intl.DateTimeFormat => {
  const key = `${style}:${timeFormat}:${timeZone ?? ''}`
  let format = formats.get(key)
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', { ...styleOptions(style), ...(timeZone === undefined ? {} : { timeZone }) })
    formats.set(key, format)
  }
  return format
}

// an instant as an ISO string from the server or as milliseconds from the page's own arithmetic
export type Instant = string | number

const dateOf = (at: Instant): Date => new Date(typeof at === 'number' ? at : Date.parse(at))

// "5:53 PM", or "Sun 5:53 PM" when the range spans several days
export const formatClock = (at: Instant, withWeekday = false, timeZone?: string): string =>
  formatOf(withWeekday ? 'weekdayClock' : 'clock', timeZone).format(dateOf(at))

const wallClockPattern = /^([01]\d|2[0-3]):([0-5]\d)$/

// a wall-clock time held as "HH:MM", such as an active hours bound, which names no day and no zone: "9:00 AM", or "09:00" in 24 hour form, written by the same formatter as every instant; text in any other shape is returned as it is
export const formatWallClock = (hhmm: string): string => {
  const match = wallClockPattern.exec(hhmm)
  return match === null ? hhmm : formatClock(Date.UTC(1970, 0, 1, Number(match[1]), Number(match[2])), false, 'UTC')
}

// "Mon Oct 26"
export const formatDay = (at: Instant, timeZone?: string): string =>
  formatOf('day', timeZone).format(dateOf(at)).replace(',', '')

// a calendar day held as YYYY-MM-DD, which names no zone: "Mon Oct 26"; text in any other shape is returned as it is
export const formatDayKey = (key: string): string => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  return match === null ? key : formatDay(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12), 'UTC')
}

// a time on a day that may be any day: "Oct 20, 5:53 PM", with the year when it is not the current one ("Oct 20, 2025, 5:53 PM")
export const formatDayClock = (at: Instant, nowMs: number, timeZone?: string): string =>
  formatOf(localDateKey(at, timeZone).slice(0, 4) === localDateKey(nowMs, timeZone).slice(0, 4) ? 'dayClock' : 'yearDayClock', timeZone).format(dateOf(at))

const dateKeys = new Map<string, Intl.DateTimeFormat>()

// an instant's local date as YYYY-MM-DD, which sorts as text: a day to filter by, not words to show
export const localDateKey = (at: Instant, timeZone?: string): string => {
  const key = timeZone ?? ''
  let format = dateKeys.get(key)
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', ...(timeZone === undefined ? {} : { timeZone }) })
    dateKeys.set(key, format)
  }
  return format.format(dateOf(at))
}

// a cache time: "10:02 AM" today, "Fri 10:02 AM" on an earlier day
export const formatCached = (iso: string, nowMs: number, timeZone?: string): string =>
  formatClock(iso, formatDay(iso, timeZone) !== formatDay(nowMs, timeZone), timeZone)

// the browser's IANA zone name, which Settings offers for the day boundary; it is a name, not a time
export const browserTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone

export const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

// a head SHA as rows show it
export const shortSha = (sha: string): string => sha.slice(0, 7)
