// test/ui-queue.test.ts
// the work queue on the pages (section 20 of DESIGN.md): the header button and its popover with the switch, its three lengths, and Run queue, and the queue log, the real page modules against the fake document
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { Patch, View } from '../src/poller.ts'
import { queueSpans } from '../src/queue.ts'
import type { QueueRun, QueueView } from '../src/queue.ts'
import { queueDecisions, queueSkips } from '../src/queuestore.ts'
import type { QueueLogEntry } from '../src/queuestore.ts'
import { setTimeFormat } from '../public/format.ts'
import { createQueueLogPanel } from '../public/queuelog.ts'
import { createQueueMenu } from '../public/queuemenu.ts'
import { queueIndicator, queueLogModel, queueLogText, queuePopoverOf, queueRunLines, spanWords } from '../public/queueview.ts'
import { applyPatch } from '../public/state.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

setTimeFormat('12h')

const now = Date.parse('2026-11-02T15:00:00Z')
const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const queueWith = (patch: Partial<QueueView> = {}): QueueView => ({
  state: 'off', until: null, opensAt: null, closesAt: '2026-11-02T18:00:00.000Z', dailyLimit: 4, maxBuilds: 2, runners: ['claude', 'codex'], running: 1, startedToday: 3,
  next: [{ id: 1002, title: 'Count the lamps' }, { id: 1001, title: 'Paint the gate' }], waiting: 2, held: [{ id: 1003, title: 'Mend the fence', why: 'manual' }], heldCount: 1, busy: false, ...patch,
})

// ---- the words

test('the header button says whether the queue is on, how many builds run, and how many items wait', () => {
  assert.deepEqual(queueIndicator(queueWith()), { text: 'Work queue · off, 1 building, 2 waiting', state: 'off' })
  assert.deepEqual(queueIndicator(queueWith({ state: 'on', running: 0, waiting: 0 })), { text: 'Work queue · on', state: 'on' })
  assert.deepEqual(queueIndicator(queueWith({ state: 'outsideHours', running: 0, waiting: 0 })), { text: 'Work queue · on, outside its hours', state: 'resting' })
})

test('the popover says until when it is on, when its hours open and close, the counts against the limits, and what it would start and leaves', () => {
  const at = (iso: string): string => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(new Date(iso)).replace(/\s/g, ' ')
  const said = (patch: Partial<QueueView>): string => queuePopoverOf(queueWith(patch), now).now.replace(/\s/g, ' ')
  assert.match(said({}), /^Off: it starts nothing by itself/)
  assert.equal(said({ state: 'on' }), `On until you turn it off: it starts the items below in this order. Its active hours close at ${at('2026-11-02T18:00:00Z')}.`)
  assert.equal(said({ state: 'on', until: '2026-11-02T17:00:00.000Z' }), `On until ${at('2026-11-02T17:00:00Z')}: it starts the items below in this order.`)
  assert.match(said({ state: 'outsideHours', opensAt: '2026-11-03T14:00:00.000Z', closesAt: null }), /^On until you turn it off, but outside its active hours, which open .+\. A build that is running finishes\.$/)
  const model = queuePopoverOf(queueWith({ waiting: 12 }), now)
  assert.equal(model.today, '1 of 2 builds running · 3 of 4 started today · Claude, then Codex')
  assert.deepEqual([model.next.map((line) => line.text), model.nextMore], [['#1002 · Count the lamps', '#1001 · Paint the gate'], 'and 10 more'])
  assert.deepEqual(model.held.map((line) => [line.text, line.detail]), [['#1003 · Mend the fence', 'Manual in Dispatch, so it waits for you.']])
  assert.match(queuePopoverOf(queueWith({ dailyLimit: 0 }), now).today, /3 started today, with no limit/)
  assert.equal(queuePopoverOf(queueWith({ next: [], waiting: 0 }), now).empty, 'No item is ready to start.')
  assert.deepEqual(Object.keys(spanWords), [...queueSpans])
})

test('a press of Run queue is told back: each build, each thing left and why, and nothing twice', () => {
  const run: QueueRun = {
    started: [{ id: 1002, title: 'Count the lamps', runner: 'codex', build: 7 }],
    skipped: [
      { id: 1003, title: 'Mend the fence', runner: null, why: 'manual', note: null },
      { id: null, title: null, runner: 'claude', why: 'aheadOfPace', note: '70 percent of its week is used with 40 percent of the week gone, more than 10 points ahead' },
      { id: 1001, title: 'Paint the gate', runner: null, why: 'dailyLimit', note: '4 of 4 builds were started today' },
      { id: null, title: null, runner: null, why: 'prsUnread', note: null },
    ],
  }
  assert.deepEqual(queueRunLines(run).map((line) => line.text), [
    'Started #1002 in Codex, build 7.',
    'Claude was skipped: it is ahead of its weekly pace (70 percent of its week is used with 40 percent of the week gone, more than 10 points ahead).',
    '#1001 was not started: the daily limit is reached (4 of 4 builds were started today).',
    'Nothing was started: GitHub could not be read.',
  ])
  assert.deepEqual(queueRunLines({ started: [], skipped: run.skipped.slice(0, 1) }).map((line) => line.text), ['Nothing was ready to start.'])
})

// ---- the header

type Sent = { url: string, body: unknown, token: string | null }
const withMenu = async (start: QueueView | null, reply: (url: string) => Promise<Response> | Response, check: (world: {
  root: FakeElement, button: FakeElement, popover: FakeElement, sent: Sent[], did: string[], said: string[], menu: ReturnType<typeof createQueueMenu>, show: (queue: QueueView | null) => void
}) => Promise<void>): Promise<void> => {
  const [sent, did, said]: [Sent[], string[], string[]] = [[], [], []]
  const fake = installFakeBrowser((async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), body: init?.body === undefined ? null : JSON.parse(String(init.body)), token: new Headers(init?.headers).get('x-pit-view-token') })
    return await reply(String(url))
  }) as typeof fetch)
  try {
    const make = (tag: string, id: string): FakeElement => {
      const element = fake.document.createElement(tag)
      element.setAttribute('id', id)
      return element
    }
    const [root, button, popover] = [make('div', 'queue'), make('button', 'queue-button'), make('div', 'queue-popover')]
    root.append(button, popover)
    root.hidden = true
    popover.hidden = true
    fake.document.body.append(root)
    let queue = start
    const as = <T>(element: FakeElement): T => element as unknown as T
    const menu = createQueueMenu({ root: as(root), button: as(button), popover: as(popover), token: 'token-1', nowMs: () => now, queue: () => queue, changed: () => void did.push('read'), onLog: () => did.push('log'), say: (text) => said.push(text) })
    menu.update()
    await check({ root, button, popover, sent, did, said, menu, show: (next) => {
      queue = next
      menu.update()
    } })
  } finally {
    fake.restore()
  }
}

test('the switch goes on for each of its three lengths and off again, with the page\'s token, and a refusal is said', async () => {
  let refuse = false
  await withMenu(null, () => refuse ? answer(409, { error: 'work items are off' }) : answer(200, {}), async ({ root, button, popover, sent, did, show }) => {
    assert.equal(root.hidden, true, 'no work items, no button')
    show(queueWith())
    assert.deepEqual([root.hidden, button.dataset.queue], [false, 'off'])
    press(button)
    assert.equal(popover.querySelector('[data-queue-off]') === null, true)
    assert.deepEqual(popover.querySelectorAll('[data-queue-span]').map((span) => span.textContent), ['On until the window closes', 'On for 2 hours', 'On until I turn it off'])
    for (const span of queueSpans) {
      press(popover.querySelector(`[data-queue-span="${span}"]`)!)
      await settle()
    }
    show(queueWith({ state: 'on' }))
    press(popover.querySelector('[data-queue-off]')!)
    await settle()
    assert.deepEqual(sent, [...queueSpans.map((span) => ({ url: '/api/queue/switch', body: { enabled: true, span }, token: 'token-1' })), { url: '/api/queue/switch', body: { enabled: false }, token: 'token-1' }])
    assert.deepEqual(did, ['read', 'read', 'read', 'read'], 'the page reads the queue again after each')
    refuse = true
    press(popover.querySelector('[data-queue-off]')!)
    await settle()
    assert.match(popover.querySelector('[role="status"]')!.textContent, /Work items are off/)
  })
})

test('Run queue sends one press at a time, says what it did even after the popover closed, and links each item to its page', async () => {
  let release = (_: Response): void => {}
  await withMenu(queueWith(), () => new Promise<Response>((resolve) => { release = resolve }), async ({ button, popover, sent, said, menu, show }) => {
    press(button)
    assert.deepEqual(popover.querySelectorAll('[data-queue-item]').map((link) => link.getAttribute('href')), ['/work/1002', '/work/1001', '/work/1003'])
    press(popover.querySelector('[data-queue-run]')!)
    const running = popover.querySelector('[data-queue-run]')!
    assert.deepEqual([running.textContent, running.disabled], ['Running…', true])
    menu.close()
    release(answer(200, { started: [{ id: 1002, title: 'Count the lamps', runner: 'claude', build: 7 }], skipped: [] }))
    await settle()
    assert.deepEqual([sent.map(({ url, body, token }) => [url, body, token]), said], [[['/api/queue/run', null, 'token-1']], ['Started #1002 in Claude, build 7.']])
    press(button)
    assert.equal(popover.querySelector('[data-queue-did]')!.textContent, 'Started #1002 in Claude, build 7.')
    menu.close()
    press(button)
    assert.equal(popover.querySelector('[data-queue-did]') === null, true, 'once seen and closed it is gone')
    // a press on another page holds this one back too
    show(queueWith({ busy: true }))
    assert.equal(popover.querySelector('[data-queue-run]')!.disabled, true)
  })
})

test('Log closes the popover and opens the log', async () => {
  await withMenu(queueWith(), () => answer(200, {}), async ({ button, popover, did, menu }) => {
    press(button)
    press(popover.querySelector('[data-queue-log]')!)
    assert.deepEqual([did, menu.isOpen()], [['log'], false])
  })
})

// ---- the log

let nextId = 50
const entry = (patch: Partial<QueueLogEntry> = {}): QueueLogEntry => {
  nextId -= 1
  return { id: nextId, repo: 'octo-example/orbit', dispatchId: 1001, title: 'Paint the gate', decision: 'started', reason: null, note: null, runner: 'claude', model: 'opus', buildId: 7, at: '2026-11-02T14:30:00.000Z', lastAt: '2026-11-02T14:30:00.000Z', count: 1, ...patch }
}

test('every decision and every reason has words of its own', () => {
  assert.equal(queueLogText(entry()), 'Started')
  for (const decision of queueDecisions) assert.doesNotMatch(queueLogText(entry({ decision })), new RegExp(`^${decision}\\b`), decision)
  for (const reason of [...queueSkips, 'until' as const]) assert.match(queueLogText(entry({ decision: 'skipped', reason })), /^Not started: .+ .+/, reason)
  assert.equal(queueLogText(entry({ decision: 'skipped', reason: 'aheadOfPace', dispatchId: null })), 'Skipped: it is ahead of its weekly pace')
})

test('the log lists items, providers, and the queue\'s own lines, and filters by each', () => {
  const entries = [
    entry(),
    entry({ dispatchId: null, title: null, decision: 'skipped', reason: 'aheadOfPace', note: '70 percent of its week is used', buildId: null, model: null }),
    entry({ dispatchId: null, title: null, runner: null, decision: 'turnedOn', note: 'until 2026-11-02T18:00:00.000Z', buildId: null, model: null, at: '2026-11-01T14:30:00.000Z', lastAt: '2026-11-01T14:30:00.000Z' }),
  ]
  const reading = { nowMs: now, timeZone: 'UTC', days: 14, isOpen: () => false }
  const all = queueLogModel(entries, { pr: '', decision: '', day: '' }, reading)
  assert.deepEqual(all.lines.map((line) => [line.subject, line.item, line.run?.text ?? null, line.tone]), [['#1001', 1001, 'build 7 in Claude', 'normal'], ['Claude', null, null, 'warn'], ['The queue', null, null, 'normal']])
  assert.match(all.lines[2]!.note ?? '', /^Until 6:00/)
  assert.deepEqual(all.prs.map((choice) => choice.label), ['Everything', '#1001', 'Claude', 'The queue'])
  for (const [filters, subject] of [[{ pr: 'claude', decision: '', day: '' }, 'Claude'], [{ pr: '', decision: 'started', day: '' }, '#1001'], [{ pr: '', decision: '', day: '2026-11-01' }, 'The queue']] as const) {
    assert.deepEqual(queueLogModel(entries, filters, reading).lines.map((line) => line.subject), [subject])
  }
})

test('the panel reads the log, links a line to its item\'s page, and reads again when the queue changes', async () => {
  let reads = 0
  const fake = installFakeBrowser((async (url: string) => {
    if (String(url) !== '/api/queue/log') return answer(404, {})
    reads += 1
    return answer(200, { days: 14, entries: [entry()] })
  }) as typeof fetch)
  try {
    const root = fake.document.createElement('aside')
    root.hidden = true
    fake.document.body.append(root)
    let queue = queueWith()
    const panel = createQueueLogPanel({ root: root as unknown as HTMLElement, nowMs: () => now, queue: () => queue, returnTo: () => null })
    panel.open()
    await settle()
    assert.equal(root.querySelector('#queue-log-heading')!.textContent, 'Queue log')
    assert.equal(root.querySelector('label')!.textContent, 'About')
    assert.equal(root.querySelector('.auto-log-subject a')!.getAttribute('href'), '/work/1001')
    panel.update()
    await settle()
    assert.equal(reads, 1)
    queue = queueWith({ startedToday: 4 })
    panel.update()
    await settle()
    assert.equal(reads, 2)
  } finally {
    fake.restore()
  }
})

// ---- the pages

test('a patch replaces the queue whole, null when work items are turned off, and one without it leaves it', () => {
  const view = { version: 1, queue: queueWith(), mine: { groups: [] }, others: { groups: [] } } as unknown as View
  const patched = (patch: Partial<Patch>): View => applyPatch(view, { version: 2, removed: [], rows: [], ...patch } as unknown as Patch)
  assert.equal(patched({}).queue, view.queue)
  assert.equal(patched({ queue: null }).queue, null)
  assert.equal(patched({ queue: queueWith({ state: 'on' }) }).queue?.state, 'on')
})

test('both pages hold the button and the log, and their scripts wire them', () => {
  const read = (name: string): string => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8')
  for (const page of ['index.html', 'board.html']) for (const id of ['queue', 'queue-button', 'queue-popover', 'queue-log']) assert.equal(read(page).split(`id="${id}"`).length, 2, `${page} ${id}`)
  for (const line of ['queueMenu.update()', 'queueLog.update()', 'queue: () => feed.view?.queue ?? null,']) assert.ok(read('app.ts').includes(line), line)
  for (const line of ['queueMenu.update()', 'queueLog.update()', "getJson<QueueView | null>('/api/queue')"]) assert.ok(read('boardpage.ts').includes(line), line)
})
