// test/ui-agentruns-page.test.ts
// the Agent runs tile through the page's own wiring: public/page.ts as public/app.ts creates it, so its actions, its feed and its draw are the page's, on the fake document in test/fake-dom.ts with the served page's markup. Runs are written to the cache and announced to the real poller as the launcher does, and every patch the poller emits reaches the page through the entry point the event stream hands patches to, as JSON, the way the stream carries them. A queued run that starts stays in the active tile's rows and count, and a run that finishes leaves both, with no tile pressed again
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import type { Run, RunStatus } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { createGh } from '../src/github.ts'
import { createPoller } from '../src/poller.ts'
import type { Patch, View } from '../src/poller.ts'
import { initialControls, noFilters } from '../public/filters.ts'
import { createPage } from '../public/page.ts'
import type { Settings, UiState } from '../public/render.ts'
import { openRows } from '../public/state.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeTime, fixtureRunner } from './helpers.ts'

// no real reports folder is ever read: this home does not exist
const nowhere = '/nonexistent/pit-view-test-home'

// what the event stream and /api/view carry is JSON, so the page never holds the poller's own objects
const overTheWire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const openPage = async () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request expected'))) as typeof fetch)
  browser.document.loadPage(await readFile(new URL('../public/index.html', import.meta.url), 'utf8'))
  // loadPage keeps no nesting, and each table's filter bar goes in the card around its box, as in the markup
  for (const table of ['mine', 'others', 'closed']) {
    const box = browser.document.getElementById(`${table}-box`)!
    const card = browser.document.createElement('div')
    card.className = 'card'
    browser.document.body.appendChild(card)
    card.appendChild(box)
  }
  const time = fakeTime()
  const ui: UiState = { ...initialControls(), openGroups: new Set(), paused: false, idle: false }
  const settings: Settings = { density: 'comfortable', showAgentColumn: true, idleMinutes: 90 }
  let refetches = 0
  // the page itself; what app.ts draws around the tables (focus, scroll, the drawers) is not this test's
  const page = createPage({ ui, settings: () => settings, nowMs: () => time.clock.now(), around: () => () => undefined, refetch: () => void (refetches += 1) })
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
    // every patch the poller emits goes to the page, in order, as the stream delivers it
    emit: (patch: Patch) => page.takePatch(overTheWire(patch)),
    pageSize: scenario.pageSize,
  })
  poller.setActive(1, true)
  await poller.idle()
  page.takeView(overTheWire(await poller.view()))
  const view = (): View => page.view()!

  // a run of this PR written as the launcher writes it, then announced to the poller as the launcher announces it: the run's own change, then the one coalesced announcement, whose patch carries the rows
  const runs = new Map<number, Run>()
  const setRun = (number: number, status: RunStatus): void => {
    const at = new Date(time.clock.now()).toISOString()
    const ended = status !== 'queued' && status !== 'running'
    const existing = runs.get(number)
    const run = existing === undefined
      ? cache.createRun({
        repo: scenario.repo, number, command: 'review-pr', args: [String(number)], label: 'Review', runner: 'claude', cwd: '~/dev/orbit',
        sessionId: null, pid: null, pidStartedAt: null, startedAt: at, lastStepAt: null, step: null, stepState: null,
        finishedAt: ended ? at : null, status, result: null, note: null, costUsd: null, resume: null,
      }, (id) => `~/runs/${id}`)
      : cache.updateRun(existing.id, { status, finishedAt: ended ? at : null })
    runs.set(number, run)
    poller.runChanged(scenario.repo, number)
    poller.queueingChanged()
  }

  const tile = (): FakeElement => browser.document.querySelector('[data-focus-key="tile:agentRuns"]')!
  const count = (): number => Number(tile().querySelector('.tile-count')!.textContent)
  const shown = (table: 'mine' | 'others'): number[] =>
    browser.document.getElementById(`${table}-table`)!.querySelectorAll('tr[data-pr]').map((row) => Number(row.getAttribute('data-pr'))).sort((a, b) => a - b)
  // a select in a filter bar, found by its accessible name, changed by hand as the browser fires it
  const choose = (label: string, value: string): void => {
    const select = browser.document.querySelectorAll('select.filter-select').find((found) => found.getAttribute('aria-label') === label)!
    select.value = value
    select.dispatch('change')
  }
  const close = (): void => {
    poller.stop()
    browser.restore()
  }
  return { browser, ui, view, setRun, tile, count, shown, choose, close, refetches: () => refetches }
}

test('the active Agent runs tile keeps a queued run that starts and drops a run that finishes, in its count and in both tables, with no press in between', async () => {
  const page = await openPage()
  try {
    const mine = openRows(page.view()).filter((row) => row.section === 'mine').map((row) => row.number)
    const others = openRows(page.view()).filter((row) => row.section === 'others').map((row) => row.number)
    const [mineQueued, mineDone] = mine as [number, number]
    const [othersRunning, othersQueued] = others as [number, number]
    assert.equal(page.count(), 0)
    assert.equal(page.tile().getAttribute('aria-pressed'), 'false')

    // a run queued on one of Mine, one running and one queued on Others', and a finished one on Mine
    page.setRun(mineQueued, 'queued')
    page.setRun(mineDone, 'done')
    page.setRun(othersRunning, 'running')
    page.setRun(othersQueued, 'queued')
    assert.equal(page.count(), 3)

    // pressed: both tables open with exactly the rows it counts
    press(page.tile())
    assert.equal(page.ui.tile, 'agentRuns')
    assert.equal(page.tile().getAttribute('aria-pressed'), 'true')
    assert.deepEqual([page.ui.expanded.mine, page.ui.expanded.others, page.ui.expanded.closed], [true, true, false])
    assert.deepEqual(page.shown('mine'), [mineQueued])
    assert.deepEqual(page.shown('others'), [othersRunning, othersQueued].sort((a, b) => a - b))
    assert.equal(page.count(), page.shown('mine').length + page.shown('others').length)

    // the queued runs start: the rows stay, the count holds, and the tile is still the active one
    page.setRun(mineQueued, 'running')
    page.setRun(othersQueued, 'running')
    assert.equal(page.ui.tile, 'agentRuns')
    assert.equal(page.tile().getAttribute('aria-pressed'), 'true')
    assert.deepEqual(page.shown('mine'), [mineQueued])
    assert.deepEqual(page.shown('others'), [othersRunning, othersQueued].sort((a, b) => a - b))
    assert.equal(page.count(), 3)

    // one finishes: it leaves the table and the count, and the tile stays active
    page.setRun(othersRunning, 'done')
    assert.equal(page.ui.tile, 'agentRuns')
    assert.equal(page.tile().getAttribute('aria-pressed'), 'true')
    assert.deepEqual(page.shown('others'), [othersQueued])
    assert.deepEqual(page.shown('mine'), [mineQueued])
    assert.equal(page.count(), 2)

    // pressed again it clears every filter, reopens all three sections, and rows with no run in flight are back
    press(page.tile())
    assert.equal(page.ui.tile, null)
    assert.equal(page.tile().getAttribute('aria-pressed'), 'false')
    assert.deepEqual(page.ui.filters, noFilters())
    assert.deepEqual([page.ui.expanded.mine, page.ui.expanded.others, page.ui.expanded.closed], [true, true, true])
    assert.ok(page.shown('mine').includes(mineDone))
    assert.ok(page.shown('others').includes(othersRunning))
    assert.equal(page.count(), 2)

    // a filter changed by hand in the filter bar releases it, the filters stay, and the table shows what that filter leaves
    press(page.tile())
    page.choose('Filter Others\' by merge state', 'ready')
    assert.equal(page.ui.tile, null)
    assert.equal(page.tile().getAttribute('aria-pressed'), 'false')
    assert.deepEqual([page.ui.filters.mine.inFlight, page.ui.filters.others.inFlight], [true, true])
    assert.equal(page.ui.filters.others.merge, 'ready')
    assert.deepEqual(page.shown('mine'), [mineQueued])
    // no patch here asked for the view again
    assert.equal(page.refetches(), 0)
  } finally {
    page.close()
  }
})
