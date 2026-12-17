// test/ui-closed-dates.test.ts
// the Closed section's From and To dates through the page's own wiring: public/page.ts as public/app.ts creates it, on the fake document in test/fake-dom.ts with the served page's markup, its view and patches from the real poller over the invented fixtures. Today and Yesterday fill both fields and show their rows at once, a changed field reads its dates from the server, and a new closed search reads dates that reach today again
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import type { ClosedAnswer } from '../src/derive.ts'
import { createGh } from '../src/github.ts'
import { createPoller } from '../src/poller.ts'
import type { Patch } from '../src/poller.ts'
import type { ClosedDates } from '../public/filters.ts'
import { initialControls } from '../public/filters.ts'
import { createPage } from '../public/page.ts'
import type { Settings, UiState } from '../public/render.ts'
import { findClosedRow } from '../public/state.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeTime, fixtureRunner } from './helpers.ts'

const nowhere = '/nonexistent/pit-view-test-home'

const byNumber = (a: number, b: number): number => a - b

const overTheWire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

type Read = { dates: ClosedDates, answer: (result: Awaited<ReturnType<NonNullable<Parameters<typeof createPage>[0]['fetchClosed']>>>) => void }

const openPage = async () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request expected'))) as typeof fetch)
  browser.document.loadPage(await readFile(new URL('../public/index.html', import.meta.url), 'utf8'))
  for (const table of ['mine', 'others', 'closed']) {
    const box = browser.document.getElementById(`${table}-box`)!
    const card = browser.document.createElement('div')
    card.className = 'card'
    browser.document.body.appendChild(card)
    card.appendChild(box)
  }
  const time = fakeTime()
  const ui: UiState = { ...initialControls(), openGroups: new Set(), paused: false, idle: false }
  const settings: Settings = { density: 'comfortable', showAgentColumn: false, idleMinutes: 90 }
  // each read the page asks for, answered when the test says
  const reads: Read[] = []
  const page = createPage({
    ui,
    settings: () => settings,
    nowMs: () => time.clock.now(),
    around: () => () => undefined,
    refetch: () => undefined,
    fetchClosed: (dates) => new Promise((resolve) => reads.push({ dates, answer: resolve })),
  })
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const config = (): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer })
  const poller = createPoller({
    cache,
    gh: createGh(fixtureRunner().runner),
    clock: time.clock,
    timers: time.timers,
    config,
    home: nowhere,
    timeZone: scenario.timeZone,
    emit: (patch: Patch) => page.takePatch(overTheWire(patch)),
    pageSize: scenario.pageSize,
  })
  poller.setActive(1, true)
  await poller.idle()
  page.takeView(overTheWire(await poller.view()))

  const el = (id: string): FakeElement => browser.document.getElementById(id)!
  const button = (key: 'today' | 'yesterday'): FakeElement => browser.document.querySelector(`[data-focus-key="range:${key}"]`)!
  const pressed = (): string[] => (['today', 'yesterday'] as const).filter((key) => button(key).getAttribute('aria-pressed') === 'true')
  const fields = (): [string, string] => [el('closed-from').value, el('closed-to').value]
  const shown = (): number[] => el('closed-table').querySelectorAll('tr[data-pr]').map((row) => Number(row.getAttribute('data-pr')))
  const tableText = (): string => el('closed-table').textContent
  // a person picks a date: the browser sets the value, then fires change
  const pick = (field: 'from' | 'to', value: string): void => {
    const input = el(`closed-${field}`)
    input.value = value
    input.dispatch('change')
  }
  // an answer as the server gives it: these rows, for the dates asked
  const answerFor = (dates: ClosedDates, numbers: number[], change: Partial<ClosedAnswer> = {}): ClosedAnswer => {
    const view = page.view()!
    const rows = [...view.closed.today.rows, ...view.closed.yesterday.rows].filter((row) => numbers.includes(row.number))
    return { repo: scenario.repo, range: { label: 'Dates', isMondayRule: false, from: '', to: scenario.now, fromDay: dates.from, toDay: dates.to, rows }, total: rows.length, limited: false, source: 'github', fetchedAt: scenario.now, ...change }
  }
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
  const cycle = async (): Promise<void> => {
    time.advance(60_000)
    poller.refresh('manual')
    await poller.idle()
  }
  const close = (): void => {
    poller.stop()
    browser.restore()
  }
  return { browser, ui, page, reads, el, button, pressed, fields, shown, tableText, pick, answerFor, settle, cycle, close }
}

test('Today fills both dates with today and Yesterday* with Friday through Sunday, each showing its rows at once with no read', async () => {
  const p = await openPage()
  try {
    // the section opens on Today, its day in both fields
    assert.deepEqual(p.fields(), ['2026-10-26', '2026-10-26'])
    assert.deepEqual(p.pressed(), ['today'])
    const today = p.page.view()!.closed.today.rows.map((row) => row.number)
    const yesterday = p.page.view()!.closed.yesterday.rows.map((row) => row.number)
    assert.deepEqual(p.shown().sort(byNumber), [...today].sort(byNumber))
    press(p.button('yesterday'))
    assert.deepEqual(p.fields(), ['2026-10-23', '2026-10-25'])
    assert.deepEqual(p.pressed(), ['yesterday'])
    assert.deepEqual(p.shown().sort(byNumber), [...yesterday].sort(byNumber))
    assert.equal(p.el('closed-count').textContent, 'Fri Oct 23 – Sun Oct 25 · 4 merged, 2 closed unmerged')
    press(p.button('today'))
    assert.deepEqual(p.fields(), ['2026-10-26', '2026-10-26'])
    assert.deepEqual(p.pressed(), ['today'])
    // picking Yesterday's own days by hand is Yesterday, with its button pressed and no read of its own; only the dates on the
    // way there, Friday through today, were read
    p.pick('from', '2026-10-23')
    assert.deepEqual(p.reads.map((read) => read.dates), [{ from: '2026-10-23', to: '2026-10-26' }])
    p.pick('to', '2026-10-25')
    assert.deepEqual(p.pressed(), ['yesterday'])
    assert.equal(p.reads.length, 1)
    assert.deepEqual(p.shown().sort(byNumber), [...yesterday].sort(byNumber))
    // the date fields carry visible labels and say what an empty one means
    assert.equal(p.el('closed-dates').getAttribute('role'), 'group')
    assert.equal(p.el('closed-from').getAttribute('aria-describedby'), 'closed-dates-hint')
  } finally {
    p.close()
  }
})

test('a changed date reads its range, shows it loading and then its rows, and the drawer can find them; Today goes back at once', async () => {
  const p = await openPage()
  try {
    p.ui.tile = 'closedToday'
    p.pick('from', '2026-10-19')
    // a from before the to leaves the to where it was
    assert.deepEqual(p.fields(), ['2026-10-19', '2026-10-26'])
    assert.equal(p.ui.tile, null)
    assert.deepEqual(p.pressed(), [])
    assert.deepEqual(p.reads.map((read) => read.dates), [{ from: '2026-10-19', to: '2026-10-26' }])
    assert.match(p.tableText(), /Loading from GitHub…/)
    p.reads[0]!.answer({ ok: true, answer: p.answerFor({ from: '2026-10-19', to: '2026-10-26' }, [100, 97]) })
    await p.settle()
    assert.deepEqual(p.shown().sort(byNumber), [97, 100])
    assert.match(p.el('closed-count').textContent, /^Mon Oct 19 – Mon Oct 26 · /)
    // across several days the When column shows the date
    assert.match(p.tableText(), /Oct 2\d, \d+:\d\d [AP]M/)
    assert.equal(findClosedRow(p.page.view()!, 97, p.page.custom())?.number, 97)
    // an empty bound reads again, unbounded on that side
    p.pick('from', '')
    assert.deepEqual(p.reads.at(-1)!.dates, { from: '', to: '2026-10-26' })
    // a later answer for older dates is dropped: only the newest read counts
    p.reads.at(-2)!.answer({ ok: true, answer: p.answerFor({ from: '2026-10-19', to: '2026-10-26' }, [100]) })
    await p.settle()
    assert.match(p.tableText(), /Loading from GitHub…/)
    press(p.button('today'))
    assert.deepEqual(p.fields(), ['2026-10-26', '2026-10-26'])
    assert.deepEqual(p.pressed(), ['today'])
    assert.doesNotMatch(p.tableText(), /Loading/)
  } finally {
    p.close()
  }
})

test('a failed read says why where the rows would be, a year still being typed changes nothing, and GitHub\'s limit is noted', async () => {
  const p = await openPage()
  try {
    p.pick('from', '2026-09-01')
    p.pick('to', '2026-09-30')
    assert.equal(p.reads.length, 2)
    p.reads[1]!.answer({ ok: false, error: 'GitHub\'s search failed: HTTP 502' })
    await p.settle()
    assert.match(p.tableText(), /Could not read these dates: GitHub's search failed: HTTP 502/)
    // typing a year digit by digit passes through years like 0002: nothing is read for them
    p.pick('from', '0002-09-01')
    assert.equal(p.reads.length, 2)
    p.pick('from', '2026-08-01')
    assert.equal(p.reads.length, 3)
    p.reads[2]!.answer({ ok: true, answer: p.answerFor({ from: '2026-08-01', to: '2026-09-30' }, [97], { total: 1500, limited: true }) })
    await p.settle()
    assert.equal(p.el('closed-note').hidden, false)
    assert.match(p.el('closed-note').textContent, /GitHub's search returns at most 1,000 PRs\. This range holds 1500/)
  } finally {
    p.close()
  }
})

test('a failed read of past dates is tried again when the range is chosen again or a newer closed search arrives, and not on every patch', async () => {
  const p = await openPage()
  try {
    p.pick('from', '2026-09-01')
    p.pick('to', '2026-09-30')
    assert.equal(p.reads.length, 2)
    p.reads[1]!.answer({ ok: false, error: 'GitHub\'s search failed: HTTP 502' })
    await p.settle()
    assert.match(p.tableText(), /Could not read these dates/)
    // a filter change is not a choice of range: nothing is read
    p.page.actions.setSelect('closed', 'outcome', 'merged')
    assert.equal(p.reads.length, 2)
    // away and back: read again, loading meanwhile, and the answer replaces the error
    press(p.button('today'))
    p.pick('from', '2026-09-01')
    p.pick('to', '2026-09-30')
    assert.deepEqual(p.reads.at(-1)!.dates, { from: '2026-09-01', to: '2026-09-30' })
    const back = p.reads.length
    assert.match(p.tableText(), /Loading from GitHub…/)
    p.reads.at(-1)!.answer({ ok: false, error: 'GitHub\'s search failed: HTTP 502' })
    await p.settle()
    assert.match(p.tableText(), /Could not read these dates/)
    // a newer closed search tries it again once, and the patches after it do not
    await p.cycle()
    assert.equal(p.reads.length, back + 1)
    p.reads.at(-1)!.answer({ ok: true, answer: p.answerFor({ from: '2026-09-01', to: '2026-09-30' }, [97]) })
    await p.settle()
    assert.doesNotMatch(p.tableText(), /Could not read/)
    await p.cycle()
    assert.equal(p.reads.length, back + 1)
  } finally {
    p.close()
  }
})

test('a new closed search reads dates that reach today again, keeping their rows shown meanwhile, and leaves past dates alone', async () => {
  const p = await openPage()
  try {
    p.pick('from', '2026-10-19')
    p.reads[0]!.answer({ ok: true, answer: p.answerFor({ from: '2026-10-19', to: '2026-10-26' }, [100]) })
    await p.settle()
    await p.cycle()
    assert.equal(p.reads.length, 2)
    assert.deepEqual(p.reads[1]!.dates, { from: '2026-10-19', to: '2026-10-26' })
    // the rows it has stay shown while it reads again
    assert.deepEqual(p.shown(), [100])
    p.reads[1]!.answer({ ok: true, answer: p.answerFor({ from: '2026-10-19', to: '2026-10-26' }, [100, 97]) })
    await p.settle()
    assert.deepEqual(p.shown().sort(byNumber), [97, 100])
    // a search that comes while Today shows is caught up on when the same dates show again
    press(p.button('today'))
    await p.cycle()
    assert.equal(p.reads.length, 2)
    p.pick('from', '2026-10-19')
    assert.equal(p.reads.length, 3)
    assert.deepEqual(p.reads[2]!.dates, { from: '2026-10-19', to: '2026-10-26' })
    assert.deepEqual(p.shown().sort(byNumber), [97, 100])
    p.reads[2]!.answer({ ok: true, answer: p.answerFor({ from: '2026-10-19', to: '2026-10-26' }, [97]) })
    await p.settle()
    assert.deepEqual(p.shown(), [97])
    // dates that end before today are not read again
    p.pick('to', '2026-10-22')
    p.reads[3]!.answer({ ok: true, answer: p.answerFor({ from: '2026-10-19', to: '2026-10-22' }, []) })
    await p.settle()
    await p.cycle()
    assert.equal(p.reads.length, 4)
    assert.match(p.tableText(), /Nothing merged or closed in this range\./)
  } finally {
    p.close()
  }
})

test('the drawer finds a row of the viewer\'s own dates only while the view is of the repository they were read for', async () => {
  const p = await openPage()
  try {
    p.pick('from', '2026-10-19')
    const answer = p.answerFor({ from: '2026-10-19', to: '2026-10-26' }, [97])
    // a PR only these dates hold
    answer.range.rows = answer.range.rows.map((row) => ({ ...row, number: 9001 }))
    p.reads[0]!.answer({ ok: true, answer })
    await p.settle()
    assert.equal(findClosedRow(p.page.view()!, 9001, p.page.custom())?.number, 9001)
    press(p.button('today'))
    assert.equal(findClosedRow(p.page.view()!, 9001, p.page.custom())?.number, 9001)
    // another repository's view: the read is not its own
    p.page.takeView({ ...p.page.view()!, version: p.page.view()!.version + 1, repo: 'octo-example/other' })
    assert.equal(p.page.custom(), null)
    assert.equal(findClosedRow(p.page.view()!, 9001, p.page.custom()), undefined)
  } finally {
    p.close()
  }
})
