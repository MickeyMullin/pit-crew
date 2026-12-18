// test/ui-usage.test.ts
// the usage strip (public/usage.ts, section 18 of DESIGN.md): the words beside each bar, the pace tick on the weekly bar alone, a bar that never empties or overflows, a provider that is unavailable, and the strip on both pages
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { barOf, barText, mountUsageStrip, renderUsage, usageBlocks, usageRoute } from '../public/usage.ts'
import { setTimeFormat } from '../public/format.ts'
import type { Meter, UsageView } from '../src/usage.ts'

const now = Date.parse('2026-03-04T12:00:00.000Z')
const meter = (over: Partial<Meter> = {}): Meter => ({
  provider: 'codex', window: 'week', pct: 81, pace: 69, projection: 117.4, tone: 'red', resetsAt: '2026-03-06T23:01:00.000Z', reset: false,
  seenAt: '2026-03-04T11:58:00.000Z', ageMs: 2 * 60_000, stale: false, usedUsd: null, limitUsd: null, ...over,
})

const view = (meters: Meter[]): UsageView => ({
  now: new Date(now).toISOString(),
  providers: [
    { provider: 'claude', label: 'Claude', meters: [], problem: 'no Pit View Claude run has reported its usage yet' },
    { provider: 'codex', label: 'Codex', meters, problem: null },
    { provider: 'gemini', label: 'Gemini', meters: [meter({ provider: 'gemini', window: 'fiveHour', pct: 8, pace: null, projection: null, tone: 'green', resetsAt: '2026-03-04T13:00:00.000Z' })], problem: 'agy usage exited with code 1' },
    { provider: 'openrouter', label: 'OpenRouter', meters: [meter({ provider: 'openrouter', window: 'day', pct: 125, pace: null, projection: null, tone: 'red', usedUsd: 2.5, limitUsd: 2, resetsAt: '2026-03-05T00:00:00.000Z' })], problem: null },
  ],
})

test('the weekly bar reads amount, pace, projection, and reset, and carries the pace tick; other windows carry none', () => {
  setTimeFormat('12h')
  assert.equal(barText(meter(), now, 'UTC'), '81% · pace 69% · at this rate 117% · resets Fri 11:01 PM')
  assert.deepEqual([barOf(meter(), now, 'UTC').tick, barOf(meter(), now, 'UTC').label], [69, 'wk'])
  const fiveHour = barOf(meter({ window: 'fiveHour', pct: 16, pace: null, projection: null, tone: 'green', resetsAt: '2026-03-04T15:14:00.000Z' }), now, 'UTC')
  assert.deepEqual([fiveHour.label, fiveHour.tick, fiveHour.text], ['5h', null, '16% · resets 3:14 PM'])
  // before a tenth of the week has passed there is no projection to show
  assert.equal(barText(meter({ pct: 3, pace: 5, projection: null, tone: 'green' }), now, 'UTC'), '3% · pace 5% · resets Fri 11:01 PM')
})

test('dollars read as spent of the limit, and a bar past its cap fills to the end and no further', () => {
  const day = barOf(meter({ window: 'day', pct: 125, pace: null, projection: null, usedUsd: 2.5, limitUsd: 2, resetsAt: '2026-03-05T00:00:00.000Z' }), now, 'UTC')
  assert.equal(day.fill, 100)
  assert.equal(day.text, '$2.50 of $2.00 · resets 12:00 AM')
})

test('a reading whose reset has passed reads 0 with "window reset" and no tick, and a stale one ends with its age', () => {
  const reset = barOf(meter({ pct: 0, pace: null, projection: null, tone: 'green', reset: true, resetsAt: '2026-03-04T10:00:00.000Z', seenAt: '2026-03-04T09:00:00.000Z', ageMs: 3 * 3_600_000, stale: true }), now, 'UTC')
  assert.deepEqual([reset.fill, reset.tick, reset.text], [0, null, '0% · window reset · as of 3h ago'])
  assert.match(barText(meter({ seenAt: '2026-03-04T10:00:00.000Z', stale: true }), now, 'UTC'), / · as of 2h ago$/)
})

test('every provider gets a block: bars, or why it has none, and a failed read beside the readings it kept', () => {
  const blocks = usageBlocks(view([meter({ window: 'fiveHour', pct: 16, pace: null, projection: null, tone: 'green' }), meter()]), now, 'UTC')
  assert.deepEqual(blocks.map((block) => [block.label, block.bars.map((bar) => bar.label), block.note]), [
    ['Claude', [], 'unavailable: no Pit View Claude run has reported its usage yet'],
    ['Codex', ['5h', 'wk'], null],
    ['Gemini', ['5h'], 'last read failed: agy usage exited with code 1'],
    ['OpenRouter', ['day'], null],
  ])
})

test('the strip draws into the footer every page carries, one block per provider, a meter per bar, and a short line when the route fails', async () => {
  for (const page of ['index.html', 'settings.html', 'release-notes.html']) {
    const html = await readFile(new URL(`../public/${page}`, import.meta.url), 'utf8')
    assert.match(html, /<footer id="usage-strip" class="usage-strip" aria-label="Usage meters" hidden><\/footer>/, page)
    assert.match(html, /<script type="module" src="\/usagestrip\.ts"><\/script>/, page)
  }
  const answers: (UsageView | null)[] = [view([meter()]), null]
  const asked: string[] = []
  const fetcher = (async (url: string) => {
    asked.push(url)
    const answer = answers.shift()
    return answer === null ? { ok: false, json: async () => ({}) } : { ok: true, json: async () => answer }
  }) as unknown as typeof fetch
  const browser = installFakeBrowser(fetcher)
  try {
    browser.document.loadPage(await readFile(new URL('../public/index.html', import.meta.url), 'utf8'))
    const strip = browser.document.getElementById('usage-strip')!
    const stop = mountUsageStrip(browser.document as unknown as Document, fetcher)
    await new Promise((resolve) => setTimeout(resolve, 0))
    stop()
    assert.deepEqual(asked, [usageRoute])
    assert.equal(strip.hidden, false)
    const blocks = strip.querySelectorAll('section')
    assert.deepEqual(blocks.map((block: FakeElement) => block.getAttribute('data-provider')), ['claude', 'codex', 'gemini', 'openrouter'])
    const meters = strip.querySelectorAll('[role="meter"]')
    assert.equal(meters.length, 3)
    assert.equal(strip.querySelectorAll('.usage-tick').length, 1)
    renderUsage(strip as unknown as HTMLElement, null, now)
    assert.equal(strip.textContent, 'Usage could not be read.')
  } finally {
    browser.restore()
  }
})
