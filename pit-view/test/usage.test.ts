// test/usage.test.ts
// the usage meters (section 18 of DESIGN.md): meterOf's percent, pace, projection, and tone; each source's reader against a fixture of its real shape, with invented numbers; the store's one row per change; a source that is missing; and GET /api/usage on a started server
import assert from 'node:assert/strict'
import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { ask, startPlain } from './api-world.ts'
import { tempDir } from './helpers.ts'
import { routeTable } from '../src/api.ts'
import type { RunResult } from '../src/github.ts'
import {
  claudeReader, claudeReadingsOf, codexReader, lastClaudeEvent, lastCodexLimits, createUsageMonitor, createUsageStore, geminiReader, geminiReadingsOf, keepDays, liveMs, meterOf, openRouterReader, openRouterReadingsOf, providers, usageViewOf, weekMs,
} from '../src/usage.ts'
import type { Fetch, Reading, UsageView } from '../src/usage.ts'
import { openWorkStore } from '../src/workstore.ts'
import { usageBlocks } from '../public/usage.ts'

const fixtures = join(import.meta.dirname, 'fixtures', 'usage')
const fixture = (name: string): Promise<string> => readFile(join(fixtures, name), 'utf8')

const hour = 3_600_000
const day = 24 * hour
// an invented moment, and a week that resets four days after it, so 3/7 of the week has passed
const now = Date.parse('2026-03-04T12:00:00.000Z')
const weekReset = new Date(now + 4 * day).toISOString()

const week = (over: Partial<Reading> = {}): Reading => ({ provider: 'codex', window: 'week', usedPct: 20, resetsAt: weekReset, readAt: new Date(now).toISOString(), source: 'invented', ...over })

const withStore = async (run: (store: ReturnType<typeof createUsageStore>, rows: () => number) => void | Promise<void>): Promise<void> => {
  const { dir, cleanup } = await tempDir()
  const work = openWorkStore({ stateDir: dir })
  try {
    await run(createUsageStore(work.db), () => Number(work.db.prepare('SELECT count(*) AS n FROM usage_readings').get()?.n))
  } finally {
    work.close()
    await cleanup()
  }
}

// meterOf

test('meterOf: under pace is green, with the tick at the share of the week passed and the projection at this rate', () => {
  const meter = meterOf(week({ usedPct: 30 }), now)
  assert.equal(meter.pct, 30)
  assert.ok(Math.abs(meter.pace! - 300 / 7) < 1e-9)
  assert.ok(Math.abs(meter.projection! - 70) < 1e-9)
  assert.equal(meter.tone, 'green')
  assert.equal(meter.reset, false)
  // exactly at pace is still green
  assert.equal(meterOf(week({ usedPct: 300 / 7 }), now).tone, 'green')
})

test('meterOf: ahead of pace is amber up to 10 points and red beyond, and 90 percent is red whatever the pace', () => {
  assert.equal(meterOf(week({ usedPct: 50 }), now).tone, 'amber')
  assert.equal(meterOf(week({ usedPct: 300 / 7 + 10 }), now).tone, 'amber')
  assert.equal(meterOf(week({ usedPct: 54 }), now).tone, 'red')
  // late in the week 90 is under pace, and still red
  const late = new Date(now + 6 * hour).toISOString()
  assert.equal(meterOf(week({ usedPct: 90, resetsAt: late }), now).tone, 'red')
  assert.equal(meterOf(week({ usedPct: 89, resetsAt: late }), now).tone, 'green')
  // a five-hour window has no pace, so it is green until 90
  const fiveHour = meterOf(week({ window: 'fiveHour', usedPct: 80, resetsAt: new Date(now + hour).toISOString() }), now)
  assert.deepEqual([fiveHour.pace, fiveHour.projection, fiveHour.tone], [null, null, 'green'])
  assert.equal(meterOf(week({ window: 'fiveHour', usedPct: 95 }), now).tone, 'red')
})

test('meterOf: no projection until a tenth of the week has passed', () => {
  const early = meterOf(week({ usedPct: 5, resetsAt: new Date(now + weekMs - 12 * hour).toISOString() }), now)
  assert.ok(early.pace! < 10)
  assert.equal(early.projection, null)
  const after = meterOf(week({ usedPct: 5, resetsAt: new Date(now + weekMs * 0.9).toISOString() }), now)
  assert.ok(Math.abs(after.projection! - 50) < 1e-9)
})

test('meterOf: a reading whose reset has passed shows 0 with no pace, and a stale one shows its age', () => {
  const past = meterOf(week({ usedPct: 81, usedUsd: 8.1, limitUsd: 10, resetsAt: new Date(now - hour).toISOString(), readAt: new Date(now - 3 * hour).toISOString() }), now)
  assert.deepEqual([past.pct, past.reset, past.pace, past.projection, past.tone, past.usedUsd, past.limitUsd], [0, true, null, null, 'green', 0, 10])
  assert.equal(past.ageMs, 3 * hour)
  assert.equal(past.stale, true)
  assert.equal(meterOf(week({ readAt: new Date(now - liveMs).toISOString() }), now).stale, false)
  assert.equal(meterOf(week({ readAt: new Date(now - liveMs - 1).toISOString() }), now).stale, true)
})

test('meterOf: a reading that reports what is left is turned into what is used, so the bar fills as usage rises', () => {
  const left = meterOf({ provider: 'gemini', window: 'week', remainingPct: 97, resetsAt: weekReset, readAt: new Date(now).toISOString(), source: 'invented' }, now)
  assert.ok(Math.abs(left.pct - 3) < 1e-9)
  assert.equal(left.tone, 'green')
  const almostGone = meterOf({ provider: 'gemini', window: 'week', remainingPct: 40, resetsAt: weekReset, readAt: new Date(now).toISOString(), source: 'invented' }, now)
  assert.equal(almostGone.pct, 60)
  assert.equal(almostGone.tone, 'red')
})

// the readers, each against a fixture of its source's real shape

test('the Claude reader takes the newest rate_limit_event of the newest run stream, as a weekly reading with its reset', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const runs = join(dir, 'runs')
    await mkdir(join(runs, '7'), { recursive: true })
    await mkdir(join(runs, '8'), { recursive: true })
    await writeFile(join(runs, '7', 'stream.jsonl'), '{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"seven_day":{"utilization":0.01,"resetsAt":1772956800}}},"written_at":"2026-03-01T00:00:00.000Z"}\n')
    await writeFile(join(runs, '8', 'stream.jsonl'), await fixture('claude-stream.jsonl'))
    await utimes(join(runs, '7', 'stream.jsonl'), new Date('2026-03-01T00:00:00Z'), new Date('2026-03-01T00:00:00Z'))
    const result = await claudeReader([runs, join(dir, 'sweeps')])()
    assert.deepEqual(result, { readings: [{ provider: 'claude', window: 'week', usedPct: 34, resetsAt: '2026-03-08T08:00:00.000Z', readAt: '2026-03-04T09:02:00.000Z', source: 'Pit View run stream' }] })
  } finally {
    await cleanup()
  }
})

test('an event without its own time is timed by the line before it, never by the file: an old event in a stream still being written neither looks live nor beats a newer event of another run', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const runs = join(dir, 'runs')
    await mkdir(join(runs, '20'), { recursive: true })
    await mkdir(join(runs, '21'), { recursive: true })
    const untimed = '{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"seven_day":{"utilization":0.5,"resetsAt":1772956800}}}}'
    // a long run: its event came early, and its output went on long after, so its file was written to last
    await writeFile(join(runs, '20', 'stream.jsonl'), [
      '{"type":"user","message":{"role":"user","content":"invented"},"timestamp":"2026-03-04T06:00:00.000Z"}',
      untimed,
      '{"type":"assistant","message":{"role":"assistant","content":[]}}',
      '{"type":"assistant","message":{"role":"assistant","content":[]}}',
    ].join('\n') + '\n')
    // another run, whose event is genuinely newer but whose file stopped earlier
    await writeFile(join(runs, '21', 'stream.jsonl'), await fixture('claude-stream.jsonl'))
    await utimes(join(runs, '21', 'stream.jsonl'), new Date('2026-03-04T09:03:00Z'), new Date('2026-03-04T09:03:00Z'))
    const result = await claudeReader([runs])()
    assert.ok('readings' in result)
    assert.deepEqual(result.readings.map((reading) => [reading.usedPct, reading.readAt]), [[34, '2026-03-04T09:02:00.000Z']])
    // alone, the old event is timed by the line before it, so it shows its real age rather than the file's
    const alone = lastClaudeEvent(await readFile(join(runs, '20', 'stream.jsonl'), 'utf8'))
    assert.deepEqual(alone && [alone.at, alone.readings[0]!.usedPct], ['2026-03-04T06:00:00.000Z', 50])
    // an event with no time of its own and no timed line before it cannot be timed, so it is passed over
    assert.equal(lastClaudeEvent(`${untimed}\n`), null)
  } finally {
    await cleanup()
  }
})

test('a Codex rate_limits line without its own timestamp is timed by the line before it, and one with no time at all is passed over', () => {
  const limits = '{"type":"event_msg","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":{"used_percent":40.0,"window_minutes":300,"resets_at":1772622000}}}}'
  assert.equal(lastCodexLimits(`${limits}\n`), null)
  const timed = lastCodexLimits(`{"timestamp":"2026-03-04T07:00:00.000Z","type":"session_meta","payload":{"id":"invented"}}\n${limits}\n`)
  assert.deepEqual(timed && [timed.at, timed.readings[0]!.readAt, timed.readings[0]!.usedPct], ['2026-03-04T07:00:00.000Z', '2026-03-04T07:00:00.000Z', 40])
})

test('Claude shows one bar when only the weekly window is reported, and two once a five-hour window appears in the data, with no code change', async () => {
  const at = Date.parse('2026-03-04T10:01:00.000Z')
  const lineOf = (text: string, index: number): unknown => JSON.parse(text.trim().split('\n')[index]!)
  const weekly = claudeReadingsOf(lineOf(await fixture('claude-stream.jsonl'), 3), '2026-03-04T09:02:00.000Z')
  const both = claudeReadingsOf(lineOf(await fixture('claude-stream-five-hour.jsonl'), 1), '2026-03-04T10:00:05.000Z')
  await withStore((store) => {
    for (const reading of weekly) store.record(reading)
    const first = usageBlocks(usageViewOf(store, new Map(), at), at, 'UTC').find((block) => block.provider === 'claude')!
    assert.deepEqual(first.bars.map((bar) => [bar.label, bar.tick === null]), [['wk', false]])
    for (const reading of both) store.record(reading)
    const second = usageBlocks(usageViewOf(store, new Map(), at), at, 'UTC').find((block) => block.provider === 'claude')!
    assert.deepEqual(second.bars.map((bar) => [bar.label, Math.round(bar.fill), bar.tick === null]), [['5h', 12, true], ['wk', 35, false]])
  })
})

test('a resumed Codex session in an older day folder is read when its file was written last, however many newer day folders there are', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const root = join(dir, 'sessions')
    const at = (iso: string): Date => new Date(iso)
    // three sessions created on later days, each last written before the resumed one
    for (const [day, minute] of [['05', '01'], ['06', '02'], ['07', '03']] as const) {
      const folder = join(root, '2026', '03', day)
      await mkdir(folder, { recursive: true })
      const file = join(folder, `rollout-2026-03-${day}T08-00-00-invented.jsonl`)
      await writeFile(file, (await fixture('codex-rollout.jsonl')).replaceAll('2026-03-04T08', `2026-03-${day}T08`).replace('"used_percent":81.0', `"used_percent":${minute}.0`))
      await utimes(file, at(`2026-03-${day}T08:06:00Z`), at(`2026-03-${day}T08:06:00Z`))
    }
    // the session created on the 2nd, resumed on the 8th, still in its own day folder
    const resumed = join(root, '2026', '03', '02')
    await mkdir(resumed, { recursive: true })
    const file = join(resumed, 'rollout-2026-03-02T08-00-00-invented.jsonl')
    await writeFile(file, (await fixture('codex-rollout.jsonl')).replaceAll('2026-03-04T08', '2026-03-08T08').replace('"used_percent":81.0', '"used_percent":95.0'))
    await utimes(file, at('2026-03-08T08:06:00Z'), at('2026-03-08T08:06:00Z'))
    const result = await codexReader(root)()
    assert.ok('readings' in result)
    const weekly = result.readings.find((reading) => reading.window === 'week')
    assert.deepEqual(weekly && [weekly.usedPct, weekly.readAt], [95, '2026-03-08T08:06:00.000Z'])
  } finally {
    await cleanup()
  }
})

test('the Codex reader takes rate_limits from the newest session file, with the window from window_minutes', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const root = join(dir, 'sessions')
    const older = join(root, '2026', '03', '03')
    const newer = join(root, '2026', '03', '04')
    await mkdir(older, { recursive: true })
    await mkdir(newer, { recursive: true })
    await writeFile(join(older, 'rollout-2026-03-03T08-00-00-invented.jsonl'), (await fixture('codex-rollout.jsonl')).replaceAll('2026-03-04T08', '2026-03-03T08').replace('"used_percent":81.0', '"used_percent":60.0'))
    await writeFile(join(newer, 'rollout-2026-03-04T08-00-00-invented.jsonl'), await fixture('codex-rollout.jsonl'))
    // the newest file of all has not reported limits yet
    await writeFile(join(newer, 'rollout-2026-03-04T09-00-00-invented.jsonl'), '{"timestamp":"2026-03-04T09:00:00.000Z","type":"session_meta","payload":{"id":"invented"}}\n')
    const result = await codexReader(root)()
    assert.deepEqual(result, { readings: [
      { provider: 'codex', window: 'fiveHour', usedPct: 16, resetsAt: '2026-03-04T11:00:00.000Z', readAt: '2026-03-04T08:06:00.000Z', source: 'Codex session file' },
      { provider: 'codex', window: 'week', usedPct: 81, resetsAt: '2026-03-08T20:00:00.000Z', readAt: '2026-03-04T08:06:00.000Z', source: 'Codex session file' },
    ] })
  } finally {
    await cleanup()
  }
})

test('the Codex reader scans past 12 newer session files without rate_limits and picks the newest reading even when an earlier-reading file was modified later', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const root = join(dir, 'sessions')
    const folder = join(root, '2026', '03', '04')
    await mkdir(folder, { recursive: true })
    const rollout = await fixture('codex-rollout.jsonl')
    // 14th newest by mtime, but its rate_limits event is the newest at 08:06
    const newerEvent = join(folder, 'rollout-2026-03-04T08-00-00-invented.jsonl')
    await writeFile(newerEvent, rollout)
    await utimes(newerEvent, new Date('2026-03-04T08:06:00Z'), new Date('2026-03-04T08:06:00Z'))
    // 13th newest by mtime (written until 08:10), but its rate_limits event is older at 08:02
    const olderEvent = join(folder, 'rollout-2026-03-04T08-01-00-invented.jsonl')
    await writeFile(olderEvent, rollout.replaceAll('2026-03-04T08:06:00.000Z', '2026-03-04T08:02:00.000Z').replace('"used_percent":81.0', '"used_percent":70.0'))
    await utimes(olderEvent, new Date('2026-03-04T08:10:00Z'), new Date('2026-03-04T08:10:00Z'))
    // 14 more recently modified sessions that have not reported rate_limits
    for (let index = 1; index <= 14; index++) {
      const minute = String(index).padStart(2, '0')
      const path = join(folder, `rollout-2026-03-04T09-${minute}-00-invented.jsonl`)
      await writeFile(path, `{"timestamp":"2026-03-04T09:${minute}:00.000Z","type":"session_meta","payload":{"id":"invented-${index}"}}\n`)
      const mtime = new Date(`2026-03-04T09:${minute}:00Z`)
      await utimes(path, mtime, mtime)
    }
    const result = await codexReader(root)()
    assert.ok('readings' in result)
    const weekly = result.readings.find((reading) => reading.window === 'week')
    assert.deepEqual(weekly && [weekly.usedPct, weekly.readAt], [81, '2026-03-04T08:06:00.000Z'])
  } finally {
    await cleanup()
  }
})

test('the Claude reader scans past 12 newer streams without rate_limit_event to find an older stream that reported usage', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const runs = join(dir, 'runs')
    await mkdir(join(runs, '1'), { recursive: true })
    const oldest = join(runs, '1', 'stream.jsonl')
    await writeFile(oldest, await fixture('claude-stream.jsonl'))
    await utimes(oldest, new Date('2026-03-04T09:02:00Z'), new Date('2026-03-04T09:02:00Z'))
    for (let index = 2; index <= 15; index++) {
      const folder = join(runs, String(index))
      await mkdir(folder, { recursive: true })
      const path = join(folder, 'stream.jsonl')
      const minute = String(index).padStart(2, '0')
      await writeFile(path, `{"type":"system","written_at":"2026-03-04T10:${minute}:00.000Z"}\n`)
      const mtime = new Date(`2026-03-04T10:${minute}:00Z`)
      await utimes(path, mtime, mtime)
    }
    const result = await claudeReader([runs])()
    assert.ok('readings' in result)
    assert.deepEqual(result.readings.map((reading) => [reading.usedPct, reading.readAt]), [[34, '2026-03-04T09:02:00.000Z']])
  } finally {
    await cleanup()
  }
})

test('the Gemini reader runs agy usage --json, keeps the Gemini rows only, and stores what is left as what is used', async () => {
  const runs: string[][] = []
  const agy = (stdout: string) => async (args: string[]): Promise<RunResult> => {
    runs.push(args)
    return { code: 0, stdout, stderr: '' }
  }
  const clock = { now: () => now }
  const result = await geminiReader(agy(await fixture('agy-usage.json')), clock)()
  assert.deepEqual(runs, [['usage', '--json']])
  assert.ok('readings' in result)
  assert.deepEqual(result.readings.map((reading) => [reading.window, Math.round(meterOf(reading, now).pct), reading.resetsAt]), [['week', 1, '2026-03-09T07:15:00.000Z'], ['fiveHour', 0, '2026-03-04T12:00:00.000Z']])
  // an agy that prints only the tab-separated response string is read from it
  const fromText = geminiReadingsOf(JSON.parse(await fixture('agy-usage-response-only.json')), new Date(now).toISOString())
  assert.deepEqual(fromText.map((reading) => [reading.provider, reading.window, reading.remainingPct, reading.resetsAt]), [['gemini', 'week', 97, '2026-03-09T07:15:00.000Z'], ['gemini', 'fiveHour', 92, '2026-03-04T12:00:00.000Z']])
})

test('the OpenRouter reader reads the key\'s weekly limit and the day against the daily cap, and the key goes only into the request\'s header', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const keyFile = join(dir, 'openrouter.json')
    await writeFile(keyFile, JSON.stringify({ apiKey: 'sk-or-INVENTED-KEY' }), { mode: 0o600 })
    const calls: { url: string, headers: Record<string, string> }[] = []
    const body = JSON.parse(await fixture('openrouter-key.json')) as unknown
    const fetcher: Fetch = async (url, init) => {
      calls.push({ url, headers: init.headers })
      return { ok: true, status: 200, json: async () => body }
    }
    const result = await openRouterReader(keyFile, '~/invented/openrouter.json', fetcher, { now: () => now })()
    assert.deepEqual(calls, [{ url: 'https://openrouter.ai/api/v1/key', headers: { Authorization: 'Bearer sk-or-INVENTED-KEY' } }])
    assert.ok('readings' in result)
    const [weekly, daily] = result.readings
    assert.deepEqual([weekly!.window, Math.round(weekly!.usedPct! * 100) / 100, weekly!.usedUsd, weekly!.limitUsd, weekly!.resetsAt], ['week', 34, 3.4, 10, '2026-03-09T00:00:00.000Z'])
    assert.deepEqual([daily!.window, daily!.usedPct, daily!.usedUsd, daily!.limitUsd, daily!.resetsAt], ['day', 11, 0.22, 2, '2026-03-05T00:00:00.000Z'])
    assert.doesNotMatch(JSON.stringify(result), /INVENTED-KEY/)
    // a refusal names the status, never the key
    const refused = await openRouterReader(keyFile, '~/invented/openrouter.json', async () => ({ ok: false, status: 401, json: async () => ({}) }), { now: () => now })()
    assert.deepEqual(refused, { unavailable: 'OpenRouter answered 401' })
  } finally {
    await cleanup()
  }
  // a key without a weekly limit gives the day alone, and its reset falls back to the next Monday when the budget does not say
  const noLimit = openRouterReadingsOf({ data: { limit: null, limit_remaining: null, limit_reset: null, usage_daily: 2.5 } }, now)
  assert.deepEqual(noLimit.map((reading) => [reading.window, reading.usedPct]), [['day', 125]])
  const noBudget = openRouterReadingsOf({ data: { limit: 10, limit_remaining: 10, limit_reset: 'weekly', usage_daily: 0 } }, now)
  assert.equal(noBudget[0]!.resetsAt, '2026-03-09T00:00:00.000Z')
})

test('a missing source is unavailable with its reason, and the strip still draws every other provider', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const missing = [
      await claudeReader([join(dir, 'runs')])(),
      await codexReader(join(dir, 'no-sessions'))(),
      await geminiReader(async () => {
        throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })
      }, { now: () => now })(),
      await geminiReader(async () => ({ code: 0, stdout: 'not json', stderr: '' }), { now: () => now })(),
      await openRouterReader(join(dir, 'openrouter.json'), '~/invented/openrouter.json', async () => {
        throw new Error('never called')
      }, { now: () => now })(),
    ]
    assert.deepEqual(missing, [
      { unavailable: 'no Pit View Claude run has reported its usage yet' },
      { unavailable: 'no recently written Codex session file reports rate limits' },
      { unavailable: 'agy is not installed' },
      { unavailable: 'agy usage did not print JSON' },
      { unavailable: "Pit View's OpenRouter key is not set (~/invented/openrouter.json)" },
    ])
  } finally {
    await cleanup()
  }
  await withStore(async (store) => {
    const fake = { set: () => 1, clear: () => {} }
    const monitor = createUsageMonitor({
      store,
      readers: {
        codex: async () => ({ readings: [week({ usedPct: 30 })] }),
        gemini: async () => ({ unavailable: 'agy is not installed' }),
        openrouter: async () => {
          throw new Error('invented failure')
        },
      },
      clock: { now: () => now },
      timers: fake,
      log: () => {},
    })
    await monitor.readNow()
    const view = monitor.view()
    assert.deepEqual(view.providers.map((provider) => [provider.provider, provider.meters.length, provider.problem]), [
      ['claude', 0, 'not read on this instance'], ['codex', 1, null], ['gemini', 0, 'agy is not installed'], ['openrouter', 0, 'the reader failed'],
    ])
    const blocks = usageBlocks(view, now, 'UTC')
    assert.deepEqual(blocks.map((block) => [block.label, block.bars.length, block.note]), [
      ['Claude', 0, 'unavailable: not read on this instance'], ['Codex', 1, null], ['Gemini', 0, 'unavailable: agy is not installed'], ['OpenRouter', 0, 'unavailable: the reader failed'],
    ])
    monitor.stop()
  })
})

// the store

test('the store keeps one row per change, moves seen_at while a value holds, and a failed read keeps the last value with its age', async () => {
  await withStore(async (store, rows) => {
    let result: { readings: Reading[] } | { unavailable: string } = { readings: [week({ usedPct: 30, readAt: new Date(now).toISOString() })] }
    let clockNow = now
    const monitor = createUsageMonitor({ store, readers: { codex: async () => result }, clock: { now: () => clockNow }, timers: { set: () => 1, clear: () => {} }, log: () => {} })
    await monitor.readNow()
    result = { readings: [week({ usedPct: 30, readAt: new Date(now + hour).toISOString() })] }
    await monitor.readNow()
    result = { readings: [week({ usedPct: 31, readAt: new Date(now + 2 * hour).toISOString() })] }
    await monitor.readNow()
    assert.equal(rows(), 2)
    const [latest] = store.latest('codex')
    assert.deepEqual([latest!.usedPct, latest!.readAt, latest!.seenAt], [31, new Date(now + 2 * hour).toISOString(), new Date(now + 2 * hour).toISOString()])
    result = { unavailable: 'no recently written Codex session file reports rate limits' }
    clockNow = now + 5 * hour
    await monitor.readNow()
    const codex = monitor.view().providers.find((provider) => provider.provider === 'codex')!
    assert.equal(codex.meters.length, 1)
    assert.equal(codex.meters[0]!.stale, true)
    assert.equal(codex.meters[0]!.ageMs, 3 * hour)
    assert.equal(codex.problem, 'no recently written Codex session file reports rate limits')
    assert.match(usageBlocks(monitor.view(), clockNow, 'UTC')[1]!.bars[0]!.text, /as of 3h ago$/)
  })
})

test('a window the latest reading no longer carries is dropped, and rows older than 30 days are pruned except each provider\'s latest', async () => {
  const { dir, cleanup } = await tempDir()
  const work = openWorkStore({ stateDir: dir })
  try {
    const store = createUsageStore(work.db)
    const count = (): number => Number(work.db.prepare('SELECT count(*) AS n FROM usage_readings').get()?.n)
    const old = new Date(now - (keepDays + 2) * day).toISOString()
    store.record(week({ provider: 'claude', window: 'fiveHour', usedPct: 50, readAt: old }))
    store.record(week({ provider: 'claude', usedPct: 10, readAt: old }))
    store.record(week({ provider: 'codex', usedPct: 10, readAt: old }))
    store.record(week({ provider: 'claude', usedPct: 20, readAt: new Date(now).toISOString() }))
    assert.deepEqual(store.latest('claude').map((reading) => reading.window), ['week'])
    assert.equal(count(), 4)
    store.prune(now)
    // claude's two old rows go; codex's old row is its latest, so it stays and shows its age
    assert.equal(count(), 2)
    assert.equal(store.latest('codex').length, 1)
    // an older reading than the one held changes nothing
    store.record(week({ provider: 'claude', usedPct: 99, readAt: old }))
    assert.equal(store.latest('claude')[0]!.usedPct, 20)
  } finally {
    work.close()
    await cleanup()
  }
})

// the route

test('GET /api/usage answers every provider, with the readers the server was given, as a read any bearer token may call', async () => {
  const entry = routeTable.find((route) => route.path === '/api/usage')
  assert.deepEqual(entry && [entry.method, entry.scope, entry.bearer, entry.page, entry.writesGithub], ['GET', 'read', 'read', 'none', false])
  const { server, cleanup } = await startPlain({ extra: { usageReaders: { codex: async () => ({ readings: [week({ usedPct: 42, readAt: '2026-10-26T14:00:00.000Z', resetsAt: '2026-10-29T00:00:00.000Z' })] }) } } })
  try {
    await server.usage!.readNow()
    const answer = await ask(server.port, 'GET', '/api/usage')
    assert.equal(answer.status, 200)
    const view = JSON.parse(answer.body) as UsageView
    assert.deepEqual(view.providers.map((provider) => provider.provider), [...providers])
    const codex = view.providers.find((provider) => provider.provider === 'codex')!
    assert.deepEqual([codex.meters.length, codex.meters[0]!.pct, codex.meters[0]!.window, codex.problem], [1, 42, 'week', null])
    assert.equal(view.providers.find((provider) => provider.provider === 'claude')!.problem, 'not read on this instance')
  } finally {
    await cleanup()
  }
})

test('a server given no readers reads nothing and sets no timer for the meters', async () => {
  const { server, cleanup } = await startPlain()
  try {
    const view = JSON.parse((await ask(server.port, 'GET', '/api/usage')).body) as UsageView
    assert.ok(view.providers.every((provider) => provider.meters.length === 0 && provider.problem === 'not read on this instance'))
  } finally {
    await cleanup()
  }
})
