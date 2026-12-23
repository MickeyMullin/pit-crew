// test/ui-work.test.ts
// work items on the pages (section 13 of DESIGN.md, The pages), on the fake document: the PR page left exactly as it was while work items are off, each open row's work item tag, a work item's page from invented Dispatch data, and Create work item, Attach, and Detach sending the requests the routes take
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { openCache } from '../src/cache.ts'
import { createGh } from '../src/github.ts'
import { createPoller } from '../src/poller.ts'
import type { View } from '../src/poller.ts'
import type { WorkItemDetail, WorkItemView, WorkList, WorkTask } from '../src/work.ts'
import { initialControls } from '../public/filters.ts'
import { createPage } from '../public/page.ts'
import { decorateRows, mountPrWork, rowMarks } from '../public/prwork.ts'
import type { Settings, UiState } from '../public/render.ts'
import { setTimeFormat } from '../public/format.ts'
import { navLinks } from '../public/nav.ts'
import { attachChoices, createWorkPopover, offeredTicket, workForm } from '../public/workform.ts'
import { createChecklistChanges, createSerial } from '../public/serial.ts'
import { filterItems, workItemPage, workListPage } from '../public/workview.ts'
import { refreshReads, routeOf } from '../public/workroute.ts'
import { installFakeBrowser, press, typeInto } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeTime, fixtureRunner } from './helpers.ts'

const nowhere = '/nonexistent/pit-view-test-home'
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const dispatchOk = { state: 'ok', url: 'http://dispatch.example.test:4200', project: 'Invented Client', error: null, lastAttemptAt: null, lastSuccessAt: null } as const

const itemOf = (over: Partial<WorkItemView> = {}): WorkItemView => ({
  id: 1301, title: 'Invented crane retries', ticketKey: 'ORB-251', status: 'open', kind: 'work', parentId: null, ready: true, blockers: [],
  stage: 'waitingOnReview', stageLabel: 'Waiting on review', lane: 'waitingOnReview', reason: '#101 is open and waiting for review.', action: { kind: 'open' }, ticketStatus: null, prs: [], links: [], updatedAt: null, fetchedAt: null, ...over,
})

const listOf = (over: Partial<WorkList> = {}): WorkList => ({ dispatch: dispatchOk, note: null, items: [], unlinked: [], ...over })

const offList = (): WorkList => listOf({ dispatch: { ...dispatchOk, state: 'off', url: null, project: null }, note: 'Work items are off: set the Dispatch URL and project under Settings, Dashboard, Work items.' })

// the PR page as public/app.ts builds it, with the fixture's open PRs drawn; only /api/work is answered
const openPrPage = async (answer: (url: string) => { status: number, body: unknown }) => {
  const asked: { url: string, init: RequestInit | undefined }[] = []
  const fetcher = (async (url: string, init?: RequestInit) => {
    asked.push({ url, init })
    const { status, body } = answer(url)
    return { ok: status >= 200 && status < 300, status, json: async () => body }
  }) as unknown as typeof fetch
  const browser = installFakeBrowser(fetcher)
  browser.document.loadPage(await readFile(new URL('../public/index.html', import.meta.url), 'utf8'))
  // the page links, as the left panel holds them
  const nav = browser.document.createElement('nav')
  nav.setAttribute('id', 'site-nav')
  nav.append(...navLinks('prs') as unknown as FakeElement[])
  browser.document.body.appendChild(nav)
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
  const page = createPage({ ui, settings: () => settings, nowMs: () => time.clock.now(), around: () => () => undefined, refetch: () => undefined })
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const config = (): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer })
  const poller = createPoller({ cache, gh: createGh(fixtureRunner().runner), clock: time.clock, timers: time.timers, config, home: nowhere, timeZone: scenario.timeZone, emit: () => undefined, pageSize: scenario.pageSize })
  poller.setActive(1, true)
  await poller.idle()
  page.takeView(JSON.parse(JSON.stringify(await poller.view())) as View)
  page.draw()
  const said: string[] = []
  return { browser, page, asked, said, view: (): View => page.view()!, close: () => { cache.close(); browser.restore() } }
}

test('the PR page renders exactly as before for an instance with no work settings: no count beside Work, no tag on any row, the same markup to the attribute', async () => {
  for (const answer of [{ status: 200, body: offList() }, { status: 503, body: { error: 'work items are unavailable: the work store cannot be opened' } }]) {
    const page = await openPrPage(() => answer)
    try {
      const before = page.browser.document.documentElement.outerHTML
      assert.ok(page.browser.document.querySelectorAll('tr[data-pr][data-table]').length > 3, 'the fixture draws open rows')
      const work = mountPrWork({ doc: page.browser.document as unknown as Document, token: 'page-token', say: (text) => page.said.push(text), title: () => null })
      await settle()
      work.decorate()
      page.page.draw()
      work.decorate()
      work.stop()
      assert.deepEqual(page.asked.map((call) => call.url), ['/api/work'])
      assert.equal(page.browser.document.querySelector('.site-nav-count')!.hidden, true)
      assert.equal(page.browser.document.querySelectorAll('[data-work-tag]').length, 0)
      assert.equal(page.browser.document.documentElement.outerHTML, before)
    } finally {
      page.close()
    }
  }
})

test('with work items on, each open row of Mine and Others\' carries its work item\'s tag or a Work item button, put back after a redraw and rebuilt only when the item changes', async () => {
  let list = listOf({
    items: [itemOf({ prs: [{ linkId: 1, number: 101, title: null, url: null, state: 'open', origin: 'auto' }, { linkId: 2, number: 104, title: null, url: null, state: 'merged', origin: 'manual' }] })],
    unlinked: [{ number: 109, title: 'Invented', url: 'https://github.com/example/orbit/pull/109', tickets: [], reason: null }],
  })
  const page = await openPrPage(() => ({ status: 200, body: list }))
  try {
    const work = mountPrWork({ doc: page.browser.document as unknown as Document, token: 'page-token', say: (text) => page.said.push(text), title: (number) => number === 109 ? { title: 'Invented title for 109', tickets: [] } : null })
    await settle()
    work.stop()
    assert.deepEqual([page.browser.document.querySelector('.site-nav-count')!.hidden, page.browser.document.querySelector('.site-nav-count')!.textContent], [false, '1'])
    const tagOf = (number: number): FakeElement | null => page.browser.document.querySelector(`tr[data-pr="${number}"] [data-work-tag]`)
    const linked = tagOf(101)!
    assert.equal(linked.tag, 'a')
    assert.equal(linked.getAttribute('href'), '/work/1301')
    assert.equal(linked.textContent, '#1301 · Waiting on review')
    assert.equal(tagOf(109)!.tag, 'button')
    assert.equal(tagOf(109)!.textContent, '+ Work item')
    // a PR in neither list has no tag
    assert.equal(tagOf(103), null)
    // the same marks again leave the very same element
    work.decorate()
    assert.equal(tagOf(101), linked)
    // a redraw that rebuilds the title cells drops the tags; decorate puts them back
    list = listOf({ items: [itemOf({ stage: 'needsYou', stageLabel: 'Needs you', prs: [{ linkId: 1, number: 101, title: null, url: null, state: 'open', origin: 'auto' }] })], unlinked: [] })
    await work.load()
    assert.equal(tagOf(101)!.textContent, '#1301 · Needs you')
    assert.equal(tagOf(109), null)
    // the merged PR's row is not tagged: only open and draft PRs are on the open tables
    assert.deepEqual([...rowMarks(list).keys()], [101])
    // the Work item button opens Create work item and Attach for that PR
    list = listOf({ items: [itemOf()], unlinked: [{ number: 109, title: 'Invented', url: '', tickets: [], reason: null }] })
    await work.load()
    press(tagOf(109)!)
    const panel = page.browser.document.querySelector('.work-popover')!
    assert.equal(panel.getAttribute('aria-label'), 'Work item for #109')
    assert.equal(panel.querySelector('input')!.value, 'Invented title for 109')
  } finally {
    page.close()
  }
})

test('decorateRows leaves a Closed row alone and adds nothing where no mark is known', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const row = browser.document.createElement('tr')
    row.setAttribute('data-pr', '5')
    row.setAttribute('data-table', 'closed')
    const cell = browser.document.createElement('span')
    cell.className = 'title-cell'
    row.appendChild(cell)
    browser.document.body.appendChild(row)
    decorateRows(browser.document as unknown as ParentNode, new Map([[5, { kind: 'unlinked' }]]))
    assert.equal(cell.childNodes.length, 0)
  } finally {
    browser.restore()
  }
})

const taskOf = (over: Partial<WorkTask> = {}): WorkTask => ({
  id: 1301,
  url: 'https://board.example.test/tasks/1301',
  title: 'Invented crane retries',
  body: 'Retry the crane call twice.\n\nThen stop and report.',
  checklist: [
    { id: 71, text: 'Retries twice on a timeout', checked: true, checkedAt: '2026-10-25T10:00:00.000Z', checkedBy: 'someone' },
    { id: 72, text: 'Reported once retries run out', checked: false, checkedAt: null, checkedBy: null },
  ],
  notes: [
    { id: 3, text: 'Second retry needs a longer wait.', actor: 'reviewer', at: '2026-10-26T08:00:00.000Z' },
    { id: 1, text: 'Started on the retry loop.', actor: 'builder', at: '2026-10-24T09:00:00.000Z' },
  ],
  readAt: '2026-10-26T12:00:00.000Z',
  ...over,
})

const detailOf = (): WorkItemDetail => ({
  ...itemOf({
    prs: [
      { linkId: 11, number: 101, title: 'Invented retry loop', url: 'https://github.com/example/orbit/pull/101', state: 'open', origin: 'auto' },
      { linkId: 12, number: 99, title: 'Invented first attempt', url: null, state: 'merged', origin: 'manual' },
    ],
    links: [
      { id: 11, kind: 'pr', ref: 'example/orbit#101', origin: 'auto', actor: 'pit-view', createdAt: null, removedAt: null },
      { id: 12, kind: 'pr', ref: 'example/orbit#99', origin: 'manual', actor: 'builder', createdAt: null, removedAt: null },
      { id: 13, kind: 'register', ref: '118', origin: 'manual', actor: 'pit-view', createdAt: null, removedAt: null },
      { id: 14, kind: 'session', ref: 'claude:invented-session', origin: 'auto', actor: 'pit-view', createdAt: null, removedAt: null },
    ],
  }),
  removedLinks: [{ id: 15, kind: 'pr', ref: 'example/orbit#97', origin: 'manual', actor: 'pit-view', createdAt: null, removedAt: '2026-10-25T00:00:00.000Z' }],
})

test('a work item\'s page shows its Dispatch body, its checklist, its linked PRs with their state, and its notes, newest first, from invented data', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  setTimeFormat('12h')
  try {
    const root = browser.document.createElement('main')
    root.append(...workItemPage({ item: detailOf(), task: { state: 'ok', task: taskOf() }, repo: 'example/orbit', nowMs: Date.parse('2026-10-26T12:00:00.000Z'), attachError: '', busyItems: new Set() }) as unknown as FakeElement[])
    const panel = (key: string): FakeElement => root.querySelector(`[data-panel="${key}"]`)!
    assert.equal(root.querySelector('h2')!.textContent, 'Invented crane retries')
    assert.equal(root.querySelector('[data-stage]')!.textContent, 'Waiting on review')
    // Goal: the body as text, the checklist with its checked state, and the way to edit it in Dispatch
    assert.equal(panel('goal').querySelector('.work-body')!.textContent, 'Retry the crane call twice.\n\nThen stop and report.')
    const boxes = panel('goal').querySelectorAll('input[data-check-item]')
    assert.deepEqual(boxes.map((box) => [box.getAttribute('data-check-item'), box.checked]), [['71', true], ['72', false]])
    assert.deepEqual(panel('goal').querySelectorAll('label').map((label) => label.textContent), ['Retries twice on a timeout', 'Reported once retries run out'])
    assert.equal(panel('goal').querySelector('a')!.getAttribute('href'), 'https://board.example.test/tasks/1301')
    // Delivery: each PR opens the drawer, links to GitHub, shows its state and how it was linked, and can be detached
    const rows = panel('delivery').querySelectorAll('tr[data-pr-link]')
    assert.deepEqual(rows.map((row) => [row.querySelector('[data-open-pr]')!.textContent, row.querySelector('[data-state]')!.textContent, row.querySelector('[data-detach]')!.getAttribute('data-detach')]), [
      ['#101 Invented retry loop', 'open', '11'],
      ['#99 Invented first attempt', 'merged', '12'],
    ])
    assert.match(rows[0]!.textContent, /by its ticket or branch/)
    assert.match(rows[1]!.textContent, /by hand \(builder\)/)
    // a PR whose row has no URL still links to GitHub through the repository
    assert.equal(rows[1]!.querySelector('a')!.getAttribute('href'), 'https://github.com/example/orbit/pull/99')
    assert.match(panel('delivery').textContent, /Detached by hand, so not linked again automatically: #97\./)
    assert.ok(panel('delivery').querySelector('form[data-attach-form]'))
    // Sources and Sessions
    assert.match(panel('sources').textContent, /Register line 118/)
    assert.match(panel('sessions').textContent, /Session claude:invented-session/)
    // Activity: the notes, newest first, each with who wrote it
    const notes = panel('activity').querySelectorAll('li')
    assert.deepEqual(notes.map((note) => note.querySelector('.work-body')!.textContent), ['Second retry needs a longer wait.', 'Started on the retry loop.'])
    assert.match(notes[0]!.textContent, /^reviewer · Oct 2[56], \d{1,2}:00 [AP]M/)
    // Dispatch down: Goal and Activity say why, with a way to try again, and Delivery still shows
    const down = browser.document.createElement('main')
    down.append(...workItemPage({ item: detailOf(), task: { state: 'failed', error: 'Dispatch at http://dispatch.example.test:4200 cannot be reached' }, repo: 'example/orbit', nowMs: 0, attachError: '', busyItems: new Set() }) as unknown as FakeElement[])
    assert.match(down.querySelector('[data-panel="goal"]')!.textContent, /Dispatch could not be read: .*cannot be reached/)
    assert.ok(down.querySelector('[data-panel="activity"] [data-task-retry]'))
    assert.equal(down.querySelectorAll('[data-panel="delivery"] tr[data-pr-link]').length, 2)
  } finally {
    browser.restore()
  }
})

test('the Work tab lists the items with their stage and PRs, filters by stage and words, and lists the unlinked PRs with Create work item and Attach', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const items = [
      itemOf({ prs: [{ linkId: 1, number: 101, title: null, url: null, state: 'open', origin: 'auto' }] }),
      itemOf({ id: 1302, title: 'Invented yard labels', ticketKey: null, stage: 'planned', stageLabel: 'Planned' }),
    ]
    const list = listOf({ items, unlinked: [{ number: 109, title: 'Invented unlinked change', url: 'https://github.com/example/orbit/pull/109', tickets: [], reason: null }] })
    const root = browser.document.createElement('main')
    root.append(...workListPage(list, { stage: '', q: '' }) as unknown as FakeElement[])
    const rows = root.querySelectorAll('tr[data-work]')
    assert.deepEqual(rows.map((row) => [row.querySelector('a')!.getAttribute('href'), row.querySelector('[data-stage]')!.textContent]), [['/work/1301', 'Waiting on review'], ['/work/1302', 'Planned']])
    assert.match(rows[0]!.textContent, /#101 open/)
    const unlinked = root.querySelector('tr[data-unlinked="109"]')!
    assert.ok(unlinked.querySelector('[data-work-create="109"]') && unlinked.querySelector('[data-work-attach="109"]'))
    assert.match(unlinked.textContent, /no dispatch-<id> in its branch/)
    assert.deepEqual(filterItems(items, { stage: 'planned', q: '' }).map((item) => item.id), [1302])
    assert.deepEqual(filterItems(items, { stage: '', q: 'orb-251' }).map((item) => item.id), [1301])
    assert.deepEqual(filterItems(items, { stage: '', q: '#1302' }).map((item) => item.id), [1302])
    // the note says why the list is empty
    const off = browser.document.createElement('main')
    off.append(...workListPage(offList(), { stage: '', q: '' }) as unknown as FakeElement[])
    assert.match(off.querySelector('.work-note')!.textContent, /Work items are off/)
  } finally {
    browser.restore()
  }
})

test('a new work item is offered the PR\'s one ticket key only when no work item carries it, and Attach offers only items not done', () => {
  const items = [itemOf(), itemOf({ id: 1302, ticketKey: null, status: 'done' })]
  assert.equal(offeredTicket({ number: 1, title: 't', tickets: ['orb-300'] }, items), 'ORB-300')
  assert.equal(offeredTicket({ number: 1, title: 't', tickets: ['ORB-251'] }, items), '')
  assert.equal(offeredTicket({ number: 1, title: 't', tickets: ['ORB-300', 'ORB-301'] }, items), '')
  assert.equal(offeredTicket({ number: 1, title: 't', tickets: ['no-ticket'] }, items), '')
  assert.deepEqual(attachChoices(items).map((item) => item.id), [1301])
})

// the form against a fetch that records each request and answers from a script
const formWorld = (answers: Record<string, { status: number, body: unknown }>) => {
  const asked: { method: string, url: string, headers: Record<string, string>, body: unknown }[] = []
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'
    asked.push({ method, url, headers: init.headers as Record<string, string>, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) })
    const answer = answers[`${method} ${url}`] ?? { status: 500, body: { error: 'unexpected' } }
    return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body }
  }) as unknown as typeof fetch
  return { asked, browser: installFakeBrowser(fetcher) }
}

test('Create work item makes the Dispatch task with the title and ticket shown, then attaches the PR; nothing is sent before the button', async () => {
  const made = { ...detailOf(), id: 1400, prs: [], links: [], removedLinks: [] }
  const { asked, browser } = formWorld({ 'POST /api/work': { status: 201, body: made }, 'POST /api/work/1400/links': { status: 201, body: { id: 50 } } })
  try {
    const done: string[] = []
    const form = workForm({ token: 'page-token', pr: { number: 109, title: 'Invented unlinked change', tickets: ['ORB-300'] }, items: [itemOf()], mode: 'create', done: (_id, what) => done.push(what), cancel: () => undefined }) as unknown as FakeElement
    browser.document.body.appendChild(form)
    const [title, ticket] = form.querySelectorAll('input')
    assert.deepEqual([title!.value, ticket!.value], ['Invented unlinked change', 'ORB-300'])
    assert.equal(asked.length, 0)
    typeInto(title!, 'Invented: retry the unlinked change')
    form.querySelector('form')!.dispatch('submit')
    await settle()
    await settle()
    assert.deepEqual(asked.map((call) => [call.method, call.url, call.headers['X-Pit-View-Token'], call.body]), [
      ['POST', '/api/work', 'page-token', { title: 'Invented: retry the unlinked change', ticketKey: 'ORB-300' }],
      ['POST', '/api/work/1400/links', 'page-token', { kind: 'pr', ref: '109' }],
    ])
    assert.deepEqual(done, ['Created work item #1400 with #109'])
  } finally {
    browser.restore()
  }
})

test('Attach links the PR to the work item chosen, and a refusal stays in the panel with the server\'s words', async () => {
  const { asked, browser } = formWorld({ 'POST /api/work/1302/links': { status: 409, body: { error: 'PR #109 is linked to work item #1301; remove that link first' } } })
  try {
    const done: string[] = []
    const form = workForm({ token: 'page-token', pr: { number: 109, title: 'Invented', tickets: [] }, items: [itemOf(), itemOf({ id: 1302, title: 'Invented yard labels', ticketKey: null })], mode: 'create', done: (_id, what) => done.push(what), cancel: () => undefined }) as unknown as FakeElement
    browser.document.body.appendChild(form)
    press(form.querySelector('[data-mode="attach"]')!)
    const select = form.querySelector('select')!
    assert.deepEqual(select.querySelectorAll('option').map((option) => option.textContent), ['#1301 Invented crane retries (ORB-251)', '#1302 Invented yard labels'])
    select.value = '1302'
    form.querySelector('form')!.dispatch('submit')
    await settle()
    assert.deepEqual(asked.map((call) => [call.method, call.url, call.body]), [['POST', '/api/work/1302/links', { kind: 'pr', ref: '109' }]])
    assert.deepEqual(done, [])
    assert.equal(form.querySelector('[role="status"]')!.textContent, 'PR #109 is linked to work item #1301; remove that link first')
  } finally {
    browser.restore()
  }
})

test('when creating made the work item but attaching the PR failed, pressing the button again retries the attach to that item and never makes a second task', async () => {
  const made = { ...detailOf(), id: 1400, prs: [], links: [], removedLinks: [] }
  const answers: Record<string, { status: number, body: unknown }> = { 'POST /api/work': { status: 201, body: made }, 'POST /api/work/1400/links': { status: 500, body: { error: 'the work store is busy' } } }
  const { asked, browser } = formWorld(answers)
  try {
    const done: string[] = []
    const form = workForm({ token: 'page-token', pr: { number: 109, title: 'Invented unlinked change', tickets: [] }, items: [itemOf()], mode: 'create', done: (_id, what) => done.push(what), cancel: () => undefined }) as unknown as FakeElement
    browser.document.body.appendChild(form)
    form.querySelector('form')!.dispatch('submit')
    await settle()
    await settle()
    assert.match(form.querySelector('[role="status"]')!.textContent, /Work item #1400 was made, but #109 could not be attached to it: the work store is busy/)
    // the panel now offers only the attach to the item made
    const retry = form.querySelector('form')!
    assert.equal(retry.getAttribute('data-form'), 'retry')
    assert.equal(retry.querySelector('button[type="submit"]')!.textContent, 'Attach to #1400')
    assert.equal(retry.querySelectorAll('input').length, 0)
    // it fails again, and stays on the retry; then it succeeds
    retry.dispatch('submit')
    await settle()
    assert.match(form.querySelector('[role="status"]')!.textContent, /#109 could not be attached to work item #1400/)
    answers['POST /api/work/1400/links'] = { status: 201, body: { id: 50 } }
    form.querySelector('form')!.dispatch('submit')
    await settle()
    assert.deepEqual(asked.map((call) => `${call.method} ${call.url}`), ['POST /api/work', 'POST /api/work/1400/links', 'POST /api/work/1400/links', 'POST /api/work/1400/links'])
    assert.deepEqual(done, ['Created work item #1400 with #109'])
  } finally {
    browser.restore()
  }
})

test('text typed in the Create work item panel keeps it open against Escape, a press outside, and another PR\'s button, and it says so; as offered it closes, and Cancel discards the text', () => {
  const browser = installFakeBrowser((async () => new Response('[]')) as typeof fetch)
  try {
    const doc = browser.document
    const popover = createWorkPopover(doc as unknown as Document)
    const anchor = doc.createElement('button')
    doc.body.appendChild(anchor)
    const open = (number = 109): void => popover.open(anchor as unknown as HTMLElement, { token: 'page-token', pr: { number, title: 'Invented unlinked change', tickets: [] }, items: [itemOf()], mode: 'create', done: () => undefined })
    const title = () => doc.querySelector('.work-popover')!.querySelector('input')!
    for (const act of [() => doc.body.dispatch('keydown', { key: 'Escape' }), () => doc.body.dispatch('pointerdown')]) {
      open()
      act()
      assert.equal(popover.isOpen(), false, 'nothing typed')
    }
    open()
    typeInto(title(), 'A better title')
    for (const act of [() => doc.body.dispatch('keydown', { key: 'Escape' }), () => doc.body.dispatch('pointerdown'), () => open(110)]) {
      act()
      assert.equal(title().value, 'A better title')
      assert.equal(doc.querySelector('.work-form-status')!.textContent, 'Not closed: the text you typed has not been sent. Cancel discards it.')
    }
    // a title cleared is an edit too
    typeInto(title(), '')
    doc.body.dispatch('pointerdown')
    assert.equal(popover.isOpen(), true)
    press(doc.querySelector('[data-work-cancel]')!)
    assert.equal(popover.isOpen(), false)
    // space typed in the ticket field, offered empty, holds nothing back
    open()
    typeInto(doc.querySelector('.work-popover')!.querySelectorAll('input')[1]!, '  ')
    doc.body.dispatch('keydown', { key: 'Escape' })
    assert.equal(popover.isOpen(), false)
  } finally {
    browser.restore()
  }
})

test('the work page\'s timer reads an item\'s Dispatch task again with the item, unless a checklist change is on its way; a reload after a change made on the page reads the list and the item', () => {
  assert.deepEqual(routeOf('/work'), { kind: 'list' })
  assert.deepEqual(routeOf('/work/1301/'), { kind: 'item', id: 1301 })
  assert.deepEqual(routeOf('/work/abc'), { kind: 'unknown' })
  const item = routeOf('/work/1301')
  assert.deepEqual(refreshReads(item, { periodic: true, checking: 0 }), ['list', 'item', 'task'])
  assert.deepEqual(refreshReads(item, { periodic: true, checking: 1 }), ['list', 'item'])
  assert.deepEqual(refreshReads(item, { periodic: false, checking: 0 }), ['list', 'item'])
  assert.deepEqual(refreshReads({ kind: 'list' }, { periodic: true, checking: 0 }), ['list'])
})

test('the panel stays open while Create is on its way, whatever closes it, shows how the request ended, and opened again for that PR offers only the attach to the item already made', async () => {
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const made = { ...detailOf(), id: 1400, prs: [], links: [], removedLinks: [] }
  const asked: string[] = []
  const linkAnswers = [500, 201]
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    asked.push(`${init.method ?? 'GET'} ${url}`)
    if (url === '/api/work') {
      await held
      return { ok: true, status: 201, json: async () => made }
    }
    const status = linkAnswers.shift() ?? 500
    return { ok: status < 300, status, json: async () => status < 300 ? { id: 50 } : { error: 'the work store is busy' } }
  }) as unknown as typeof fetch
  const browser = installFakeBrowser(fetcher)
  try {
    const doc = browser.document
    const popover = createWorkPopover(doc as unknown as Document)
    const anchor = doc.createElement('button')
    doc.body.appendChild(anchor)
    const done: string[] = []
    const open = (): void => popover.open(anchor as unknown as HTMLElement, { token: 'page-token', pr: { number: 109, title: 'Invented unlinked change', tickets: [] }, items: [itemOf()], mode: 'create', done: (_id, what) => done.push(what) })
    open()
    const panel = doc.querySelector('.work-popover')!
    panel.querySelector('form')!.dispatch('submit')
    assert.equal(popover.busy(), true)
    // Escape, a press outside, and opening it again all leave it as it is while the request is on its way
    doc.body.dispatch('keydown', { key: 'Escape' })
    doc.body.dispatch('pointerdown')
    open()
    assert.equal(doc.querySelector('.work-popover'), panel)
    assert.equal(panel.isConnected, true)
    release()
    await settle()
    await settle()
    // the attach failed: the panel, still on the page, says so and offers the retry
    assert.match(panel.querySelector('[role="status"]')!.textContent, /Work item #1400 was made, but #109 could not be attached/)
    assert.equal(popover.busy(), false)
    // now it closes; opened again for the same PR it is the retry, so no second task is made
    doc.body.dispatch('keydown', { key: 'Escape' })
    assert.equal(doc.querySelector('.work-popover'), null)
    open()
    const again = doc.querySelector('.work-popover')!
    assert.equal(again.querySelector('form')!.getAttribute('data-form'), 'retry')
    again.querySelector('form')!.dispatch('submit')
    await settle()
    assert.deepEqual(asked, ['POST /api/work', 'POST /api/work/1400/links', 'POST /api/work/1400/links'])
    assert.deepEqual(done, ['Created work item #1400 with #109'])
    assert.equal(doc.querySelector('.work-popover'), null)
  } finally {
    browser.restore()
  }
})

test('checklist changes are sent one at a time in the order made, and the task shown is the newest answer once none is on its way, so an earlier answer never undoes a later change', async () => {
  const releases: (() => void)[] = []
  const sent: string[] = []
  const shown: string[] = []
  const failed: string[] = []
  let draws = 0
  const changes = createChecklistChanges<string>({
    send: (itemId, checked) => {
      sent.push(`${itemId}:${checked}`)
      return new Promise((resolve) => releases.push(() => resolve(itemId === 73 ? { ok: false, error: 'refused' } : { ok: true, value: `after ${itemId}` })))
    },
    show: (value) => shown.push(value),
    fail: (error) => failed.push(error),
    drawn: () => {
      draws += 1
    },
  })
  const first = changes.change(71, false)
  const second = changes.change(72, true)
  const third = changes.change(73, true)
  await settle()
  // only the first is on its way; the others wait their turn, all three busy
  assert.deepEqual(sent, ['71:false'])
  assert.deepEqual([...changes.busy], [71, 72, 73])
  releases[0]!()
  await first
  assert.deepEqual(sent, ['71:false', '72:true'])
  // the first answer is held while later changes are on their way
  assert.deepEqual(shown, [])
  releases[1]!()
  await second
  releases[2]!()
  await third
  assert.deepEqual(sent, ['71:false', '72:true', '73:true'])
  // the third was refused: said, and the newest answer that worked is shown, once
  assert.deepEqual(failed, ['refused'])
  assert.deepEqual(shown, ['after 72'])
  assert.deepEqual([...changes.busy], [])
  assert.ok(draws >= 6)
  // a run that throws does not stop the next
  const serial = createSerial()
  const order: string[] = []
  const a = serial(async () => {
    order.push('a')
    throw new Error('a failed')
  })
  const b = serial(async () => {
    order.push('b')
    return 'b'
  })
  await assert.rejects(a)
  assert.equal(await b, 'b')
  assert.deepEqual(order, ['a', 'b'])
})

test('a task read started before a checklist change and finishing after it never replaces the newer task, nor does a read started during a change or superseded by a newer read', async () => {
  let current = 'initial'
  let sendRelease: () => void = () => undefined
  let sendAnswer: { ok: true, value: string } | { ok: false, error: string } = { ok: true, value: 'after check 72' }
  const failed: string[] = []
  const changes = createChecklistChanges<string>({
    send: () => new Promise((resolve) => {
      sendRelease = () => resolve(sendAnswer)
    }),
    show: (value) => {
      current = value
    },
    fail: (error) => failed.push(error),
    drawn: () => undefined,
  })
  // 1. a read starts before a checklist change and resolves after the change finishes: stale answer is ignored
  let releaseStaleRead: () => void = () => undefined
  const staleRead = changes.read(
    () => new Promise<string>((resolve) => {
      releaseStaleRead = () => resolve('stale before check 72')
    }),
    (value) => {
      current = value
    },
  )
  const check = changes.change(72, true)
  await settle()
  // a read attempted while a checklist change is on its way does not even start
  let duringCalled = false
  assert.equal(await changes.read(async () => {
    duringCalled = true
    return 'during change'
  }, (value) => {
    current = value
  }), false)
  assert.equal(duringCalled, false)
  // the checklist change finishes and shows the newer task
  sendRelease()
  await check
  assert.equal(current, 'after check 72')
  // now the earlier read finishes: it must not overwrite the completed change
  releaseStaleRead()
  assert.equal(await staleRead, false)
  assert.equal(current, 'after check 72')
  // 2. a read started before a checklist change that finishes while the change is still in flight is also ignored
  let releaseInFlightRead: () => void = () => undefined
  const inFlightRead = changes.read(
    () => new Promise<string>((resolve) => {
      releaseInFlightRead = () => resolve('stale during failed change')
    }),
    (value) => {
      current = value
    },
  )
  sendAnswer = { ok: false, error: 'refused' }
  const failedCheck = changes.change(71, false)
  await settle()
  releaseInFlightRead()
  assert.equal(await inFlightRead, false)
  sendRelease()
  await failedCheck
  assert.equal(current, 'after check 72')
  assert.deepEqual(failed, ['refused'])
  // 3. overlapping reads: an older read finishing after a newer read is ignored
  let releaseOlder: () => void = () => undefined
  let releaseNewer: () => void = () => undefined
  const olderRead = changes.read(
    () => new Promise<string>((resolve) => {
      releaseOlder = () => resolve('older read')
    }),
    (value) => {
      current = value
    },
  )
  const newerRead = changes.read(
    () => new Promise<string>((resolve) => {
      releaseNewer = () => resolve('newer read')
    }),
    (value) => {
      current = value
    },
  )
  releaseNewer()
  assert.equal(await newerRead, true)
  assert.equal(current, 'newer read')
  releaseOlder()
  assert.equal(await olderRead, false)
  assert.equal(current, 'newer read')
})

test('the Work list and a work item\'s page link the ticket key to Jira in a new tab, and leave it as text with no address', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const address = 'https://example.atlassian.net/browse/ORB-251'
    const draw = (ticketUrl: string | null) => {
      const item = itemOf({ ticketUrl })
      const listed = browser.document.createElement('main')
      listed.append(...workListPage(listOf({ items: [item] }), { stage: '', q: '' }) as unknown as FakeElement[])
      const page = browser.document.createElement('main')
      page.append(...workItemPage({ item: { ...item, removedLinks: [] }, task: { state: 'loading' }, repo: 'example/orbit', nowMs: 0, attachError: '', busyItems: new Set() }) as unknown as FakeElement[])
      return [listed, page]
    }
    for (const root of draw(address)) {
      const anchor = root.querySelector(`a[href="${address}"]`)!
      assert.deepEqual([anchor.textContent, anchor.getAttribute('target'), anchor.getAttribute('data-focus-key')], ['ORB-251', '_blank', 'ticket:1301'])
    }
    for (const root of draw(null)) {
      assert.equal(root.querySelector('a[target="_blank"]'), null)
      assert.match(root.textContent, /ORB-251/)
    }
  } finally {
    browser.restore()
  }
})
