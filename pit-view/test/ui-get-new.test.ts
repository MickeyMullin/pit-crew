// test/ui-get-new.test.ts
// Get new through the page's own wiring: public/page.ts as public/app.ts creates it, with the same request (requestNew), on the fake document in test/fake-dom.ts with the served page's markup, against the real server, route, and poller over the fake GitHub in test/get-new-world.ts; patches come from the server's event stream. The expected counts are counted by hand from the fixtures. Real GitHub and a browser are not exercised
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { initialControls } from '../public/filters.ts'
import { getNewResultMs, getNewText, requestNew } from '../public/getnew.ts'
import { createPage } from '../public/page.ts'
import type { Settings, UiState } from '../public/render.ts'
import type { View } from '../src/poller.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { copyOf, gate, newCalls, openStream, setup } from './get-new-world.ts'
import { scenario } from './fixtures/scenario.ts'
import { waitFor, within } from './helpers.ts'

const askingViewer = { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User' as const, login: scenario.viewer } }] } }

const openPage = async () => {
  const h = await setup()
  const realFetch = globalThis.fetch
  // the page asks by path, as a browser on the server's origin does
  const browser = installFakeBrowser(((input: string | URL | Request, init?: RequestInit) => realFetch(new URL(String(input), h.base), init)) as typeof fetch)
  browser.document.loadPage(await readFile(new URL('../public/index.html', import.meta.url), 'utf8'))
  for (const table of ['mine', 'others', 'closed']) {
    const box = browser.document.getElementById(`${table}-box`)!
    const card = browser.document.createElement('div')
    card.className = 'card'
    browser.document.body.appendChild(card)
    card.appendChild(box)
  }
  // a page both paused and idle: Get new still asks
  const ui: UiState = { ...initialControls(), openGroups: new Set(), paused: true, idle: true }
  const settings: Settings = { density: 'comfortable', showAgentColumn: false, idleMinutes: 90 }
  // the moments after which a result goes away, run when the test says
  const laters: { run: () => void, ms: number }[] = []
  const page = createPage({
    ui,
    settings: () => settings,
    nowMs: () => h.time.clock.now(),
    around: () => () => undefined,
    refetch: () => undefined,
    fetchNew: requestNew,
    later: (run, ms) => laters.push({ run, ms }),
  })
  const stream = await openStream(h.base, 'client=tab-1&visible=true&paused=true&idle=true')
  try {
    page.takeView(await (await fetch(`${h.base}/api/view`)).json() as View)
  } catch (error) {
    // a page that cannot draw still lets the server go, so the failure is reported rather than held open
    stream.close()
    browser.restore()
    await h.cleanup()
    throw error
  }
  let taken = 0
  // hands the page every patch the stream has delivered so far, in order, once the wanted one has come
  const deliver = async (wanted: (rows: number[]) => boolean): Promise<void> => {
    await stream.until((patch) => wanted(patch.rows.map((row) => row.number)))
    for (const patch of stream.patches.slice(taken)) page.takePatch(patch)
    taken = stream.patches.length
  }
  const el = (id: string): FakeElement => browser.document.getElementById(id)!
  const rowsIn = (table: string): number[] => el(`${table}-table`).querySelectorAll('tr[data-pr]').map((row) => Number(row.getAttribute('data-pr')))
  const result = (table: string): string => el(`${table}-get-new-result`).textContent
  const close = async (): Promise<void> => {
    stream.close()
    browser.restore()
    await h.cleanup()
  }
  return { h, ui, page, laters, el, rowsIn, result, deliver, close }
}

test('each open heading has a Get new button beside its counts and outside its disclosure, with a status region for its result', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8')
  for (const table of ['mine', 'others']) {
    // the heading row as served: the h2 with the disclosure, then the counts, then Get new and its result, before the section's body
    const head = html.slice(html.indexOf(`<section id="${table}"`), html.indexOf(`<div id="${table}-body"`))
    const order = ['<h2', `id="${table}-toggle"`, '</h2>', `id="${table}-count"`, `id="${table}-get-new"`, `id="${table}-get-new-result"`].map((part) => head.indexOf(part))
    assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > (order[index - 1] ?? 0))), `${table}: ${order.join(', ')}`)
    assert.match(head, new RegExp(`<button id="${table}-get-new" type="button" class="button button-small get-new"[^>]*>Get new</button>`))
    assert.match(head, new RegExp(`<span id="${table}-get-new-result" class="get-new-result" role="status"></span>`))
  }
  const closed = html.slice(html.indexOf('<section id="closed"'), html.indexOf('<div id="closed-body"'))
  assert.doesNotMatch(closed, /get-new/)
})

test('Get new on Mine, paused and idle: busy while its own request runs, then "1 new" with the row in place, and the section stays open', async () => {
  const p = await openPage()
  try {
    assert.equal(p.el('mine-count').textContent, '5 open · 1 draft')
    assert.ok(!p.rowsIn('mine').includes(121))
    p.h.world.opened.push({ pr: await copyOf(104, 121, '2026-10-26T13:00:00Z'), listed: true })
    const held = gate()
    p.h.world.holdNew = held
    const button = p.el('mine-get-new')
    press(button)
    await within(held.reached)
    assert.equal(button.getAttribute('aria-disabled'), 'true')
    assert.equal(button.getAttribute('aria-busy'), 'true')
    // only its own button is busy, and pressing it does not collapse the section
    assert.equal(p.el('others-get-new').getAttribute('aria-disabled'), null)
    assert.equal(p.el('mine-toggle').getAttribute('aria-expanded'), 'true')
    assert.equal(p.el('mine-body').hidden, false)
    // a press while it runs sends nothing more
    press(button)
    held.release()
    await waitFor(() => p.result('mine') !== '')
    assert.equal(p.result('mine'), '1 new')
    assert.equal(p.result('others'), '')
    assert.equal(button.getAttribute('aria-disabled'), null)
    assert.equal(button.getAttribute('aria-busy'), null)
    assert.equal(newCalls(p.h.world).length, 1)
    await p.deliver((rows) => rows.includes(121))
    assert.ok(p.rowsIn('mine').includes(121))
    assert.equal(p.el('mine-count').textContent, '6 open · 1 draft')
    assert.equal(p.el('others-count').textContent, '12 open · 10 people\'s, 2 bots · 1 draft')
    // the result goes away after a moment
    assert.deepEqual(p.laters.map((later) => later.ms), [getNewResultMs])
    p.laters.shift()!.run()
    assert.equal(p.result('mine'), '')
    // the page stayed paused and idle, and no cycle ran
    assert.deepEqual([p.ui.paused, p.ui.idle], [true, true])
    assert.equal(p.h.server.cache.latestCycle(scenario.repo)?.id, 1)
  } finally {
    await p.close()
  }
})

test('one request serves both tables: each button counts its own table\'s new PRs, and the other table takes its rows silently', async () => {
  const p = await openPage()
  try {
    // a new PR of someone else's only: Mine's button finds none of its own
    p.h.world.opened.push({ pr: await copyOf(113, 122, '2026-10-26T12:00:00Z', askingViewer), listed: true })
    press(p.el('mine-get-new'))
    await waitFor(() => p.result('mine') !== '')
    assert.equal(p.result('mine'), 'No new PRs')
    assert.equal(p.result('others'), '')
    await p.deliver((rows) => rows.includes(122))
    assert.ok(p.rowsIn('others').includes(122))
    assert.equal(p.el('others-count').textContent, '13 open · 11 people\'s, 2 bots · 1 draft')
    // asking from Others' now finds nothing: #122 is cached
    press(p.el('others-get-new'))
    await waitFor(() => p.result('others') !== '')
    assert.equal(p.result('others'), 'No new PRs')
    assert.equal(p.rowsIn('others').filter((number) => number === 122).length, 1)
  } finally {
    await p.close()
  }
})

test('a failed query shows its cause in plain words beside the button, and it stays until the next press', async () => {
  const p = await openPage()
  try {
    p.h.world.failNew = 'error connecting to api.github.com'
    press(p.el('others-get-new'))
    await waitFor(() => p.result('others') !== '')
    assert.equal(p.result('others'), 'Could not get new PRs: can\'t reach GitHub')
    assert.equal(p.el('others-get-new-result').dataset.failed, '')
    assert.equal(p.laters.length, 0)
    // the next press clears it and asks again
    p.h.world.failNew = null
    press(p.el('others-get-new'))
    assert.equal(p.result('others'), '')
    await waitFor(() => p.result('others') !== '')
    assert.equal(p.result('others'), 'No new PRs')
    assert.equal(p.el('others-get-new-result').dataset.failed, undefined)
  } finally {
    await p.close()
  }
})

test('the result words: a count of the table\'s own new PRs, No new PRs, and each failure in plain words', () => {
  const answer = (mine: number[], others: number[]) => ({ ok: true as const, status: 200, value: { repo: scenario.repo, outcome: 'done' as const, found: [...mine, ...others], mine, others, joined: false, error: null, errorKind: null } })
  assert.deepEqual(getNewText('mine', answer([121], [122, 123])), { text: '1 new', failed: false })
  assert.deepEqual(getNewText('others', answer([121], [122, 123])), { text: '2 new', failed: false })
  assert.deepEqual(getNewText('mine', answer([], [122])), { text: 'No new PRs', failed: false })
  const failure = (errorKind: 'auth' | 'rateLimit' | 'graphql', error: string) => ({ ok: true as const, status: 200, value: { repo: scenario.repo, outcome: 'failed' as const, found: [], mine: [], others: [], joined: false, error, errorKind } })
  assert.deepEqual(getNewText('mine', failure('auth', 'HTTP 401')), { text: 'Could not get new PRs: GitHub did not accept gh\'s sign-in; check it with gh auth status in a terminal', failed: true })
  assert.deepEqual(getNewText('mine', failure('rateLimit', 'API rate limit exceeded')), { text: 'Could not get new PRs: GitHub\'s rate limit stopped it', failed: true })
  assert.deepEqual(getNewText('mine', failure('graphql', 'repository octo-example/orbit not found.')), { text: 'Could not get new PRs: repository octo-example/orbit not found', failed: true })
  assert.deepEqual(getNewText('mine', { ok: false, status: 0, error: null }), { text: 'Could not get new PRs: Pit View did not answer', failed: true })
  assert.deepEqual(getNewText('mine', { ok: false, status: 403, error: 'cross-origin request refused' }), { text: 'Could not get new PRs: cross-origin request refused', failed: true })
})
