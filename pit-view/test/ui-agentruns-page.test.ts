// test/ui-agentruns-page.test.ts
// the Agent runs tile through the page's own wiring: the real poller's view, patches taken by the page's feed (public/state.ts), and the real render (public/render.ts) on the fake document in test/fake-dom.ts with the served page's markup, the tile pressed by its button and every reducer the actions of public/app.ts call. A queued run that starts stays in the active tile's rows and count, and a run that finishes leaves both, with no tile pressed again
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import { createGh } from '../src/github.ts'
import { createPoller } from '../src/poller.ts'
import type { Patch, View } from '../src/poller.ts'
import { clearFilters, initialControls, noFilters, pressTile, setFilter } from '../public/filters.ts'
import type { Filters } from '../public/filters.ts'
import { render } from '../public/render.ts'
import type { Actions, Settings, UiState } from '../public/render.ts'
import { emptyFeed, openRows, receivePatch, receiveView } from '../public/state.ts'
import type { Feed } from '../public/state.ts'
import type { TableKey } from '../public/tables.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeTime, fixtureRunner } from './helpers.ts'

// no real reports folder is ever read: this home does not exist
const nowhere = '/nonexistent/pit-view-test-home'

const loadedView = async (): Promise<View> => {
  const time = fakeTime()
  const config = (): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer })
  const poller = createPoller({
    cache: openCache({ path: ':memory:', clock: time.clock }),
    gh: createGh(fixtureRunner().runner),
    clock: time.clock,
    timers: time.timers,
    config,
    home: nowhere,
    timeZone: scenario.timeZone,
    emit: () => undefined,
    pageSize: scenario.pageSize,
  })
  poller.setActive(1, true)
  await poller.idle()
  return poller.view()
}

// the page as public/app.ts wires it: its controls, its feed, and a draw after every action and every patch the feed takes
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
  const ui: UiState = { ...initialControls(), openGroups: new Set(), paused: false, idle: false }
  const settings: Settings = { density: 'comfortable', showAgentColumn: true, idleMinutes: 90 }
  let feed: Feed = emptyFeed()
  const draw = (): void => {
    if (feed.view !== null) render({ view: feed.view, ui, settings, nowMs: Date.parse(feed.view.now) }, actions)
  }
  const update = (next: typeof ui): void => {
    Object.assign(ui, next)
    draw()
  }
  const actions: Actions = {
    pressTile: (tile) => update({ ...ui, ...pressTile(ui, tile) }),
    setRange: () => undefined,
    setQuery: (table, query) => update({ ...ui, ...setFilter(ui, table, { query }) }),
    setSelect: (table, field, value) => update({ ...ui, ...setFilter(ui, table, { [field]: value } as Partial<Filters[TableKey]>) }),
    setGrouped: () => undefined,
    clear: (table) => update({ ...ui, ...clearFilters(ui, table) }),
    sortBy: () => undefined,
    setPageSearch: () => undefined,
    toggleSection: () => undefined,
    toggleGroup: () => undefined,
  } as Actions
  const take = (step: { feed: Feed, render: boolean }): void => {
    feed = step.feed
    if (step.render) draw()
  }
  take(receiveView(feed, await loadedView()))
  const view = (): View => feed.view!
  // one row patch from the server: the rows' agent cells as the launcher would send them for a run in each state
  const patchRuns = (states: Record<number, 'queued' | 'running' | 'done'>): void => {
    const rows = Object.entries(states).map(([number, state]): OpenRow => {
      const row = openRows(view()).find((found) => found.number === Number(number))!
      const at = view().now
      const runId = 9000 + Number(number)
      const agent = state === 'queued'
        ? { ...row.agent!, state, status: state, runId, startedAt: null, queuedAt: at }
        : state === 'running'
          ? { ...row.agent!, state, status: state, runId, startedAt: at }
          : { ...row.agent!, state, status: state, runId, finishedAt: at, text: 'Approved' }
      return { ...row, agent } as OpenRow
    })
    take(receivePatch(feed, { version: view().version + 1, now: view().now, rows, removed: [] } as unknown as Patch))
  }
  const tile = (): FakeElement => browser.document.querySelector('[data-focus-key="tile:agentRuns"]')!
  const count = (): number => Number(tile().querySelector('.tile-count')!.textContent)
  const shown = (table: 'mine' | 'others'): number[] =>
    browser.document.getElementById(`${table}-table`)!.querySelectorAll('tr[data-pr]').map((row) => Number(row.getAttribute('data-pr'))).sort((a, b) => a - b)
  return { browser, ui, view, patchRuns, tile, count, shown, actions }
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
    page.patchRuns({ [mineQueued]: 'queued', [mineDone]: 'done', [othersRunning]: 'running', [othersQueued]: 'queued' })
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
    page.patchRuns({ [mineQueued]: 'running', [othersQueued]: 'running' })
    assert.equal(page.ui.tile, 'agentRuns')
    assert.equal(page.tile().getAttribute('aria-pressed'), 'true')
    assert.deepEqual(page.shown('mine'), [mineQueued])
    assert.deepEqual(page.shown('others'), [othersRunning, othersQueued].sort((a, b) => a - b))
    assert.equal(page.count(), 3)

    // one finishes: it leaves the table and the count, and the tile stays active
    page.patchRuns({ [othersRunning]: 'done' })
    assert.equal(page.ui.tile, 'agentRuns')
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

    // a filter changed by hand releases it, and the filters stay
    press(page.tile())
    page.actions.setSelect('others', 'merge', 'ready')
    assert.equal(page.ui.tile, null)
    assert.deepEqual([page.ui.filters.mine.inFlight, page.ui.filters.others.inFlight], [true, true])
  } finally {
    page.browser.restore()
  }
})
