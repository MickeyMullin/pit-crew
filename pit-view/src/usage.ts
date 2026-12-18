// src/usage.ts
// the usage meters (section 18 of DESIGN.md): how much of each AI subscription's windows is used, read from where each provider already reports it, kept in the work store one row per change, and turned into meters by one pure function, meterOf, which the page's strip and (later) the work queue's usage guard both use
import type { Dirent } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Clock } from './config.ts'
import type { Runner } from './github.ts'
import { readOpenRouterKey } from './openrouter.ts'
import type { Timers } from './poller.ts'

export type Provider = 'claude' | 'codex' | 'gemini' | 'openrouter'
export const providers: readonly Provider[] = ['claude', 'codex', 'gemini', 'openrouter']
export const providerLabels: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', openrouter: 'OpenRouter' }

// the windows a source can report; a provider shows exactly the ones its latest reading carried
export type UsageWindow = 'fiveHour' | 'day' | 'week'
export const windowOrder: readonly UsageWindow[] = ['fiveHour', 'day', 'week']

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
export const weekMs = 7 * day

// a reading as a source gives it: the share used, or the share left, which is turned into the share used before it is stored, so every bar fills as usage rises. Percents run 0 to 100; OpenRouter's dollars ride along
export type Reading = {
  provider: Provider
  window: UsageWindow
  usedPct?: number
  remainingPct?: number
  // when the window starts again from zero, ISO 8601, or null when the source does not say
  resetsAt: string | null
  // when the number was true, ISO 8601: the line's own time for a file, the read's time for a live source
  readAt: string
  // where it came from, in a few words (never a path under home, never a key)
  source: string
  usedUsd?: number | null
  limitUsd?: number | null
}

// a reading as the work store keeps it: read_at is when this value was first seen, seen_at the last time a read still found it
export type StoredReading = {
  provider: Provider
  window: UsageWindow
  usedPct: number
  resetsAt: string | null
  readAt: string
  seenAt: string
  source: string
  usedUsd: number | null
  limitUsd: number | null
}

export type Tone = 'green' | 'amber' | 'red'

export type Meter = {
  provider: Provider
  window: UsageWindow
  // the share used, 0 or more (OpenRouter's day can pass 100); 0 once the reset has passed
  pct: number
  // the weekly window only: the share of the week that has passed, 0 to 100
  pace: number | null
  // the weekly window only, once a tenth of it has passed: the percent the week would end on at this rate
  projection: number | null
  tone: Tone
  resetsAt: string | null
  // the reset time has passed since this reading, so the window has started again and nothing newer has been read
  reset: boolean
  // when the value was last seen, and how old that is
  seenAt: string
  ageMs: number
  // older than liveMs: the strip shows its age
  stale: boolean
  usedUsd: number | null
  limitUsd: number | null
}

// a reading seen within this long counts as live and shows no age: twice the read interval
export const readIntervalMs = 5 * minute
export const liveMs = 2 * readIntervalMs
// projection waits until this share of the week has passed
export const projectionAfter = 0.1
// the tone's thresholds: points ahead of pace for red, and the percent that is red whatever the pace
export const amberPoints = 10
export const redPct = 90
// Pit View's own daily cap on its OpenRouter key, in dollars, decided on #837; the weekly cap is the key's own limit
export const openRouterDailyCapUsd = 2

const clampPct = (value: number): number => Math.max(0, value)

// the share used, from a reading that gives either the share used or the share left
export const usedPctOf = (reading: Pick<Reading, 'usedPct' | 'remainingPct'>): number => {
  if (typeof reading.usedPct === 'number' && Number.isFinite(reading.usedPct)) return clampPct(reading.usedPct)
  if (typeof reading.remainingPct === 'number' && Number.isFinite(reading.remainingPct)) return clampPct(100 - reading.remainingPct)
  throw new Error('a usage reading needs usedPct or remainingPct')
}

// the share of the week that has passed at now, 0 to 100, from the week's reset time
export const paceOf = (resetsAtMs: number, now: number): number => {
  const passed = (now - (resetsAtMs - weekMs)) / weekMs
  return Math.min(100, Math.max(0, passed * 100))
}

export const toneOf = (pct: number, pace: number | null): Tone => {
  if (pct >= redPct) return 'red'
  if (pace === null) return 'green'
  const ahead = pct - pace
  if (ahead <= 0) return 'green'
  return ahead <= amberPoints ? 'amber' : 'red'
}

// the meter of one reading at now: pure, and the one place the percent, pace, projection, and tone are worked out
export const meterOf = (reading: Reading | StoredReading, now: number): Meter => {
  const used = usedPctOf(reading)
  const resetsAtMs = reading.resetsAt === null ? Number.NaN : Date.parse(reading.resetsAt)
  const seenAt = 'seenAt' in reading ? reading.seenAt : reading.readAt
  const ageMs = Math.max(0, now - Date.parse(seenAt))
  const reset = Number.isFinite(resetsAtMs) && now >= resetsAtMs
  const usedUsd = reading.usedUsd ?? null
  const base = { provider: reading.provider, window: reading.window, resetsAt: reading.resetsAt, reset, seenAt, ageMs, stale: ageMs > liveMs, limitUsd: reading.limitUsd ?? null }
  if (reset) return { ...base, pct: 0, pace: null, projection: null, tone: 'green', usedUsd: usedUsd === null ? null : 0 }
  const pace = reading.window === 'week' && Number.isFinite(resetsAtMs) ? paceOf(resetsAtMs, now) : null
  const projection = pace !== null && pace >= projectionAfter * 100 ? used / (pace / 100) : null
  return { ...base, pct: used, pace, projection, tone: toneOf(used, pace), usedUsd }
}

// what a reader found: readings, or why there are none
export type ReadResult = { readings: Reading[] } | { unavailable: string }
export type Reader = () => Promise<ReadResult>

const isoOfSeconds = (seconds: unknown): string | null => typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null
const isoOfText = (text: unknown): string | null => {
  if (typeof text !== 'string' || text.trim() === '') return null
  const at = Date.parse(text)
  return Number.isFinite(at) ? new Date(at).toISOString() : null
}
const record = (value: unknown): Record<string, unknown> | null => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
const finite = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null

// Claude: a rate_limit_event line of a run's stream.jsonl. Each window under unifiedWindows has utilization as a fraction and resetsAt in seconds; the two names Pit View shows are five_hour and seven_day, and any other is left out
const claudeWindows: Record<string, UsageWindow> = { five_hour: 'fiveHour', seven_day: 'week' }

export const claudeReadingsOf = (event: unknown, readAt: string): Reading[] => {
  const info = record(record(event)?.rate_limit_info)
  if (info === null) return []
  const windows = record(info.unifiedWindows)
  const entries: [string, Record<string, unknown>][] = windows !== null
    ? Object.entries(windows).flatMap(([name, value]) => record(value) === null ? [] : [[name, record(value)!]])
    : typeof info.rateLimitType === 'string' && finite(info.utilization) !== null ? [[info.rateLimitType, info]] : []
  return entries.flatMap(([name, window]) => {
    const mapped = claudeWindows[name]
    const utilization = finite(window.utilization)
    if (mapped === undefined || utilization === null) return []
    return [{ provider: 'claude', window: mapped, usedPct: utilization * 100, resetsAt: isoOfSeconds(window.resetsAt), readAt, source: 'Pit View run stream' }]
  })
}

// a line's own time: written_at, which the Claude CLI puts on its system, rate_limit_event, and result lines, or timestamp, which its assistant and user lines and every Codex line carry
const ownTime = (line: unknown): string | null => isoOfText(record(line)?.written_at) ?? isoOfText(record(line)?.timestamp)

// the time of the newest line before index that carries one: the latest moment the line at index is known to be no earlier than. Never the file's modification time, which any later output moves forward
const timeBefore = (lines: readonly string[], index: number): string | null => {
  for (let at = index - 1; at >= 0; at--) {
    const line = lines[at]!
    if (!line.includes('"written_at"') && !line.includes('"timestamp"')) continue
    try {
      const time = ownTime(JSON.parse(line))
      if (time !== null) return time
    } catch {
      continue
    }
  }
  return null
}

// when a line's number was true: its own time, else the newest time before it, which can only make the reading look older than it is, never newer. A line with neither cannot be timed, and is passed over
const lineTime = (lines: readonly string[], index: number, parsed: unknown): string | null => ownTime(parsed) ?? timeBefore(lines, index)

// the last rate_limit_event of a stream.jsonl text that can be timed, with its time (lineTime)
export const lastClaudeEvent = (text: string): { readings: Reading[], at: string } | null => {
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!
    if (!line.includes('"rate_limit_event"')) continue
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (record(event)?.type !== 'rate_limit_event') continue
    const at = lineTime(lines, index, event)
    if (at === null) continue
    const readings = claudeReadingsOf(event, at)
    if (readings.length > 0) return { readings, at }
  }
  return null
}

// every existing file among paths, newest modification time first
const newestFiles = async (paths: readonly string[]): Promise<{ path: string, mtimeMs: number }[]> => {
  const found = await Promise.all(paths.map(async (path) => {
    try {
      const info = await stat(path)
      return info.isFile() ? [{ path, mtimeMs: info.mtimeMs }] : []
    } catch {
      return []
    }
  }))
  return found.flat().sort((a, b) => b.mtimeMs - a.mtimeMs)
}

const subdirs = async (dir: string): Promise<string[]> => {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
}

// how many of the newest files a reader always checks before stopping once a reading is found, and the cap when earlier ones carry none
const filesPerRead = 12
const maxFilesPerRead = 200

// walks files newest-modified first: always checks the first filesPerRead, and if none holds a reading keeps walking older files (up to maxFilesPerRead) until one does, plus any file modified at or after that reading's time
const newestReading = async (
  paths: readonly string[],
  extract: (text: string) => { readings: Reading[], at: string } | null,
): Promise<{ readings: Reading[], at: string } | null> => {
  let best: { readings: Reading[], at: string } | null = null
  let bestAt = Number.NEGATIVE_INFINITY
  const files = await newestFiles(paths)
  for (let index = 0; index < files.length && index < maxFilesPerRead; index++) {
    const file = files[index]!
    if (index >= filesPerRead && best !== null && file.mtimeMs < bestAt) break
    let text: string
    try {
      text = await readFile(file.path, 'utf8')
    } catch {
      continue
    }
    const found = extract(text)
    if (found === null) continue
    const at = Date.parse(found.at)
    if (best === null || at > bestAt) {
      best = found
      bestAt = at
    }
  }
  return best
}

// Claude's reader: the newest rate_limit_event among the newest stream.jsonl files of the runs and sweeps folders
export const claudeReader = (folders: readonly string[]): Reader => async () => {
  const candidates = (await Promise.all(folders.map(async (folder) => (await subdirs(folder)).map((name) => join(folder, name, 'stream.jsonl'))))).flat()
  const best = await newestReading(candidates, lastClaudeEvent)
  return best === null ? { unavailable: 'no Pit View Claude run has reported its usage yet' } : { readings: best.readings }
}

// Codex: a session file line whose payload carries rate_limits, primary and secondary, each with used_percent, window_minutes, and resets_at in seconds. The window comes from window_minutes, so a swap of primary and secondary changes nothing
const codexWindows = new Map<number, UsageWindow>([[300, 'fiveHour'], [1440, 'day'], [10_080, 'week']])

export const codexReadingsOf = (line: unknown, readAt: string): Reading[] => {
  const outer = record(line)
  const limits = record(record(outer?.payload)?.rate_limits) ?? record(outer?.rate_limits)
  if (limits === null) return []
  if (limits.limit_id !== undefined && limits.limit_id !== null && limits.limit_id !== 'codex') return []
  return [limits.primary, limits.secondary].flatMap((value) => {
    const window = record(value)
    const minutes = finite(window?.window_minutes)
    const used = finite(window?.used_percent)
    const mapped = minutes === null ? undefined : codexWindows.get(minutes)
    if (window === null || mapped === undefined || used === null) return []
    return [{ provider: 'codex', window: mapped, usedPct: used, resetsAt: isoOfSeconds(window.resets_at), readAt, source: 'Codex session file' }]
  })
}

// the last line of a Codex session file whose rate_limits can be read and timed, with its time (lineTime)
export const lastCodexLimits = (text: string): { readings: Reading[], at: string } | null => {
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!
    if (!line.includes('"rate_limits"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const at = lineTime(lines, index, parsed)
    if (at === null) continue
    const readings = codexReadingsOf(parsed, at)
    if (readings.length > 0) return { readings, at }
  }
  return null
}

// every day folder of ~/.codex/sessions (YYYY/MM/DD). A session stays in the folder of the day it was created, and a resumed one keeps writing there, so no folder can be skipped for its date: the files' own modification times pick the newest
const codexDayDirs = async (root: string): Promise<string[]> => {
  const days: string[] = []
  const numbered = (names: string[]): string[] => names.filter((name) => /^\d+$/.test(name))
  for (const year of numbered(await subdirs(root))) {
    for (const month of numbered(await subdirs(join(root, year)))) {
      for (const dayName of numbered(await subdirs(join(root, year, month)))) days.push(join(root, year, month, dayName))
    }
  }
  return days
}

// Codex's reader: the newest rate_limits among the most recently written session files, wherever their day folder
export const codexReader = (sessionsRoot: string): Reader => async () => {
  const files: string[] = []
  for (const dir of await codexDayDirs(sessionsRoot)) {
    try {
      files.push(...(await readdir(dir)).filter((name) => name.startsWith('rollout-') && name.endsWith('.jsonl')).map((name) => join(dir, name)))
    } catch {
      continue
    }
  }
  const best = await newestReading(files, lastCodexLimits)
  return best === null ? { unavailable: 'no recently written Codex session file reports rate limits' } : { readings: best.readings }
}

// Gemini: agy usage --json. The Gemini group's buckets give remaining_fraction and reset_time per window; an agy that prints only the tab-separated response string (group, limit, remaining percent, reset time) is read from that. Only the Gemini rows count
const geminiWindowOfName = (name: string): UsageWindow | null => /week/i.test(name) ? 'week' : /five hour|5h|5-hour/i.test(name) ? 'fiveHour' : null

export const geminiReadingsOf = (output: unknown, readAt: string): Reading[] => {
  const top = record(output)
  const groups = record(record(top?.command)?.data)?.groups
  if (Array.isArray(groups)) {
    const readings = groups.flatMap((value) => {
      const group = record(value)
      if (group === null || typeof group.name !== 'string' || !/^gemini/i.test(group.name) || !Array.isArray(group.buckets)) return []
      return group.buckets.flatMap((bucketValue) => {
        const bucket = record(bucketValue)
        const fraction = finite(bucket?.remaining_fraction)
        const window = bucket?.window === 'weekly' ? 'week' : bucket?.window === '5h' ? 'fiveHour' : geminiWindowOfName(String(bucket?.name ?? ''))
        if (bucket === null || fraction === null || window === null) return []
        return [{ provider: 'gemini' as const, window, remainingPct: fraction * 100, resetsAt: isoOfText(bucket.reset_time), readAt, source: 'agy usage' }]
      })
    })
    if (readings.length > 0) return readings
  }
  if (typeof top?.response !== 'string') return []
  return top.response.split('\n').flatMap((line) => {
    const [group = '', name = '', remaining = '', reset = ''] = line.split('\t')
    const window = geminiWindowOfName(name)
    const percent = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/.exec(remaining)
    if (!/^gemini/i.test(group.trim()) || window === null || percent === null) return []
    return [{ provider: 'gemini' as const, window, remainingPct: Number(percent[1]), resetsAt: isoOfText(reset), readAt, source: 'agy usage' }]
  })
}

const agyDeadlineMs = 30_000

export const geminiReader = (agy: Runner, clock: Clock): Reader => async () => {
  let result
  try {
    result = await agy(['usage', '--json'], { signal: AbortSignal.timeout(agyDeadlineMs) })
  } catch (error) {
    return { unavailable: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'agy is not installed' : 'agy usage could not be run' }
  }
  if (result.code !== 0) return { unavailable: `agy usage exited with code ${result.code}` }
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    return { unavailable: 'agy usage did not print JSON' }
  }
  const readings = geminiReadingsOf(parsed, new Date(clock.now()).toISOString())
  return readings.length === 0 ? { unavailable: 'agy usage reported no Gemini limits' } : { readings }
}

// OpenRouter: GET /api/v1/key with Pit View's own key. The week is the key's own limit (limit, limit_remaining) when it resets weekly, with the reset from its budget's resets_at; the day is usage_daily against Pit View's daily cap, and OpenRouter's day ends at midnight UTC
const nextUtcMidnight = (now: number): string => {
  const at = new Date(now)
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1)).toISOString()
}
const nextUtcMonday = (now: number): string => {
  const at = new Date(now)
  const daysAhead = ((8 - at.getUTCDay()) % 7) || 7
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + daysAhead)).toISOString()
}

export const openRouterReadingsOf = (body: unknown, now: number, dailyCapUsd = openRouterDailyCapUsd): Reading[] => {
  const data = record(record(body)?.data)
  if (data === null) return []
  const readAt = new Date(now).toISOString()
  const readings: Reading[] = []
  const limit = finite(data.limit)
  const remaining = finite(data.limit_remaining)
  if (limit !== null && limit > 0 && remaining !== null && data.limit_reset === 'weekly') {
    const budgets = [record(data.effective_budget), ...(Array.isArray(data.budgets) ? data.budgets.map(record) : [])]
    const budget = budgets.find((entry) => entry !== null && entry.scope === 'key_limit') ?? null
    // the budget's own spend when it gives one, which carries no rounding of its own; else what the limit and its remainder leave
    const used = finite(budget?.spend_usd) ?? limit - remaining
    readings.push({ provider: 'openrouter', window: 'week', usedPct: used / limit * 100, resetsAt: isoOfText(budget?.resets_at) ?? nextUtcMonday(now), readAt, source: 'OpenRouter key', usedUsd: used, limitUsd: limit })
  }
  const daily = finite(data.usage_daily)
  if (daily !== null && dailyCapUsd > 0) readings.push({ provider: 'openrouter', window: 'day', usedPct: daily / dailyCapUsd * 100, resetsAt: nextUtcMidnight(now), readAt, source: 'OpenRouter key', usedUsd: daily, limitUsd: dailyCapUsd })
  return readings
}

export const openRouterKeyUrl = 'https://openrouter.ai/api/v1/key'
const openRouterDeadlineMs = 20_000

export type Fetch = (url: string, init: { headers: Record<string, string>, signal: AbortSignal }) => Promise<{ ok: boolean, status: number, json: () => Promise<unknown> }>

// reads the key file at every read, as the launcher does; the key goes into the one request's header and nowhere else, and no message names it
export const openRouterReader = (keyFile: string, shown: string, fetcher: Fetch, clock: Clock): Reader => async () => {
  const key = await readOpenRouterKey(keyFile, shown)
  if ('missing' in key) return { unavailable: `Pit View's OpenRouter key is not set (${shown})` }
  if ('problem' in key) return { unavailable: key.problem }
  let answer
  try {
    answer = await fetcher(openRouterKeyUrl, { headers: { Authorization: `Bearer ${key.key}` }, signal: AbortSignal.timeout(openRouterDeadlineMs) })
  } catch {
    return { unavailable: 'OpenRouter could not be reached' }
  }
  if (!answer.ok) return { unavailable: `OpenRouter answered ${answer.status}` }
  let body: unknown
  try {
    body = await answer.json()
  } catch {
    return { unavailable: 'OpenRouter did not answer with JSON' }
  }
  const readings = openRouterReadingsOf(body, clock.now())
  return readings.length === 0 ? { unavailable: 'OpenRouter reported no limit or daily usage for the key' } : { readings }
}

// the work store's usage_readings table: one row per change of a window's value, and seen_at moved forward while it holds
export const keepDays = 30

type Row = { id: number, used_pct: number, resets_at: string | null, read_at: string, seen_at: string, used_usd: number | null, limit_usd: number | null }

export type UsageStore = {
  record: (reading: Reading) => void
  // the windows of the provider's latest read: every window whose last row was seen at the provider's newest seen_at
  latest: (provider: Provider) => StoredReading[]
  prune: (now: number) => void
}

const same = (a: number | null, b: number | null): boolean => a === b || (a !== null && b !== null && Math.abs(a - b) < 1e-9)

export const createUsageStore = (db: DatabaseSync): UsageStore => {
  const last = db.prepare('SELECT id, used_pct, resets_at, read_at, seen_at, used_usd, limit_usd FROM usage_readings WHERE provider = ? AND window = ? ORDER BY id DESC LIMIT 1')
  const insert = db.prepare('INSERT INTO usage_readings (provider, window, used_pct, resets_at, read_at, seen_at, source, used_usd, limit_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const touch = db.prepare('UPDATE usage_readings SET seen_at = ? WHERE id = ?')
  const newest = db.prepare('SELECT MAX(seen_at) AS seen FROM usage_readings WHERE provider = ?')
  const windows = db.prepare('SELECT u.provider, u.window, u.used_pct, u.resets_at, u.read_at, u.seen_at, u.source, u.used_usd, u.limit_usd FROM usage_readings u WHERE u.provider = ? AND u.seen_at = ? AND u.id = (SELECT MAX(id) FROM usage_readings v WHERE v.provider = u.provider AND v.window = u.window)')
  // every row older than the kept days, except those of each provider's latest read, so a provider that has gone quiet still shows its last reading with its age
  const prune = db.prepare('DELETE FROM usage_readings WHERE seen_at < ? AND seen_at < (SELECT MAX(seen_at) FROM usage_readings v WHERE v.provider = usage_readings.provider)')
  return {
    record: (reading) => {
      const used = usedPctOf(reading)
      const usedUsd = reading.usedUsd ?? null
      const limitUsd = reading.limitUsd ?? null
      const previous = last.get(reading.provider, reading.window) as Row | undefined
      if (previous !== undefined && Date.parse(reading.readAt) < Date.parse(previous.seen_at)) return
      if (previous !== undefined && same(previous.used_pct, used) && previous.resets_at === reading.resetsAt && same(previous.used_usd, usedUsd) && same(previous.limit_usd, limitUsd)) {
        touch.run(reading.readAt, previous.id)
        return
      }
      insert.run(reading.provider, reading.window, used, reading.resetsAt, reading.readAt, reading.readAt, reading.source, usedUsd, limitUsd)
    },
    latest: (provider) => {
      const seen = (newest.get(provider) as { seen: string | null } | undefined)?.seen ?? null
      if (seen === null) return []
      return (windows.all(provider, seen) as (Row & { provider: Provider, window: UsageWindow, source: string })[])
        .map((row) => ({ provider: row.provider, window: row.window, usedPct: row.used_pct, resetsAt: row.resets_at, readAt: row.read_at, seenAt: row.seen_at, source: row.source, usedUsd: row.used_usd, limitUsd: row.limit_usd }))
        .sort((a, b) => windowOrder.indexOf(a.window) - windowOrder.indexOf(b.window))
    },
    prune: (now) => {
      prune.run(new Date(now - keepDays * day).toISOString())
    },
  }
}

// what GET /api/usage answers: one block per provider, in a fixed order, with its meters, or none and why
export type ProviderView = { provider: Provider, label: string, meters: Meter[], problem: string | null }
export type UsageView = { now: string, providers: ProviderView[] }

export const usageViewOf = (store: UsageStore, problems: ReadonlyMap<Provider, string>, now: number): UsageView => ({
  now: new Date(now).toISOString(),
  providers: providers.map((provider) => ({
    provider,
    label: providerLabels[provider],
    meters: store.latest(provider).map((reading) => meterOf(reading, now)),
    problem: problems.get(provider) ?? null,
  })),
})

export type UsageMonitor = {
  view: () => UsageView
  // reads every source once, now; resolves when all have answered
  readNow: () => Promise<void>
  stop: () => void
}

export type UsageMonitorOptions = {
  store: UsageStore
  readers: Partial<Record<Provider, Reader>>
  clock: Clock
  timers: Timers
  log: (line: string) => void
  intervalMs?: number
}

// reads every source at start and every five minutes. A source that fails keeps the readings it had, which show their age, and its reason; one that never answered shows as unavailable. A reader that throws is a reason too, so one source never stops another
export const createUsageMonitor = ({ store, readers, clock, timers, log, intervalMs = readIntervalMs }: UsageMonitorOptions): UsageMonitor => {
  const problems = new Map<Provider, string>(providers.map((provider) => [provider, readers[provider] === undefined ? 'not read on this instance' : 'not read yet']))
  let timer: unknown = null
  let stopped = false
  let running: Promise<void> | null = null
  const readOne = async (provider: Provider, reader: Reader): Promise<void> => {
    let result: ReadResult
    try {
      result = await reader()
    } catch {
      result = { unavailable: 'the reader failed' }
    }
    if (stopped) return
    if ('unavailable' in result) {
      if (problems.get(provider) !== result.unavailable) log(`usage: ${providerLabels[provider]}: ${result.unavailable}`)
      problems.set(provider, result.unavailable)
      return
    }
    try {
      for (const reading of result.readings) store.record(reading)
      problems.delete(provider)
    } catch (error) {
      problems.set(provider, 'its reading could not be stored')
      log(`usage: ${providerLabels[provider]}: storing failed: ${(error as Error).message}`)
    }
  }
  const readNow = (): Promise<void> => {
    running ??= (async () => {
      await Promise.all(Object.entries(readers).map(([provider, reader]) => readOne(provider as Provider, reader)))
      if (!stopped) {
        try {
          store.prune(clock.now())
        } catch (error) {
          log(`usage: pruning failed: ${(error as Error).message}`)
        }
      }
    })().finally(() => {
      running = null
    })
    return running
  }
  const schedule = (): void => {
    if (stopped) return
    timer = timers.set(() => {
      void readNow().finally(schedule)
    }, intervalMs)
  }
  if (Object.keys(readers).length > 0) {
    void readNow().finally(schedule)
  }
  return {
    view: () => usageViewOf(store, problems, clock.now()),
    readNow,
    stop: () => {
      stopped = true
      if (timer !== null) timers.clear(timer)
    },
  }
}

// GET /api/usage when the work store could not be opened: every provider unavailable, for the one reason
export const unavailableUsageView = (reason: string, now: number): UsageView => ({
  now: new Date(now).toISOString(),
  providers: providers.map((provider) => ({ provider, label: providerLabels[provider], meters: [], problem: reason })),
})

export type SystemReaderOptions = { home: string, stateDir: string, openRouterKeyFile: string, shownKeyFile: string, agy: Runner, fetch: Fetch, clock: Clock }

// the four real readers, which only the server's main builds: a test server is given none, so no test runs agy or calls OpenRouter
export const systemUsageReaders = ({ home, stateDir, openRouterKeyFile, shownKeyFile, agy, fetch, clock }: SystemReaderOptions): Record<Provider, Reader> => ({
  claude: claudeReader([join(stateDir, 'runs'), join(stateDir, 'sweeps')]),
  codex: codexReader(join(home, '.codex', 'sessions')),
  gemini: geminiReader(agy, clock),
  openrouter: openRouterReader(openRouterKeyFile, shownKeyFile, fetch, clock),
})
