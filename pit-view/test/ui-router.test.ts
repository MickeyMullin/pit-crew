// test/ui-router.test.ts
// the fix router on the page (section 15 of DESIGN.md): the header button and its popover, the cards in the drawer's Next Action section with their Start, reply box, and Dismiss, and the router log, the real page modules against the fake document. Every PR, run, and question is invented
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { OpenRow } from '../src/derive.ts'
import type { View } from '../src/poller.ts'
import type { RouterItem, RouterView } from '../src/router.ts'
import { routerDecisions } from '../src/routerstore.ts'
import type { RouterLogEntry } from '../src/routerstore.ts'
import { createDrawer } from '../public/drawer.ts'
import { setTimeFormat } from '../public/format.ts'
import { createRouterLogPanel } from '../public/routerlog.ts'
import { createRouterMenu } from '../public/routermenu.ts'
import { cardOf, cardsOf, popoverOf, routerIndicator, routerLogModel, routerLogText } from '../public/routerview.ts'
import type { AgentCell } from '../public/agent.ts'
import { installFakeBrowser, press, typeInto } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

setTimeFormat('12h')

const now = Date.parse('2026-11-02T15:00:00Z')
const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const item = (patch: Partial<RouterItem> = {}): RouterItem => ({
  id: 1, number: 101, title: 'an invented change', kind: 'conflict', state: 'open', reason: null, seen: 'it conflicts with main', note: null, question: null, head: '1111111', round: null, runId: null,
  waiting: false, approved: false, canStart: true, canReply: false, newPr: null, updatedAt: '2026-11-02T14:30:00Z', ...patch,
})
const routerOf = (items: RouterItem[], patch: Partial<RouterView> = {}): RouterView => ({
  enabled: true, policies: { conflict: 'auto', selfReview: 'auto', changesRequested: 'auto', ci: 'auto' }, markReady: true, maxRounds: 5, maxRunning: 2, timeoutMinutes: 30,
  running: items.filter((entry) => entry.state === 'routed').length, needsYou: new Set(items.filter((entry) => entry.state === 'needsYou').map((entry) => entry.number)).size, items, ...patch,
})
const question = (patch: Partial<RouterItem> = {}): RouterItem => item({ id: 4, state: 'needsYou', reason: 'question', note: 'its session asked a question', question: 'Keep the old retry limit?', canStart: false, canReply: true, runId: 12, ...patch })

// ---- the words

test('the header button says whether the router is on, what it is fixing, and how many PRs need the owner', () => {
  assert.deepEqual(routerIndicator(routerOf([], { enabled: false })), { text: 'Fix router · off', state: 'off', count: 0 })
  assert.deepEqual(routerIndicator(routerOf([item({ state: 'routed', runId: 3 }), question({ number: 102 })])), { text: 'Fix router · on, 1 fixing, 1 PR needs you', state: 'on', count: 1 })
})

test('the popover lists what needs the owner, what is being fixed, and the rest, off as well as on', () => {
  const items = [item({ id: 1, number: 105 }), question({ id: 2, number: 104 }), item({ id: 3, number: 103, kind: 'ci', state: 'routed', runId: 9, round: 2 }), item({ id: 5, number: 102, kind: 'selfReview', state: 'skipped', reason: 'off', note: 'its policy is off' })]
  const model = popoverOf(routerOf(items))
  assert.deepEqual([model.needsYou, model.fixing, model.seen].map((lines) => lines.map((line) => [line.text, line.detail])), [
    [['#104 · Conflicts', 'Its session stopped to ask you.']],
    [['#103 · Failing CI', 'Run 9 is on it, automatic round 2.']],
    [['#102 · Self-review findings', 'Its policy is off.'], ['#105 · Conflicts', 'The router starts its fix when nothing else holds the PR.']],
  ])
  assert.equal(popoverOf(routerOf(items, { enabled: false })).seen.at(-1)?.detail, 'The router is off, so nothing starts by itself.')
})

test('a card offers what the server would take: Start by its kind, a new PR for an approved PR\'s P3 findings, a reply for a question, and no button while its fix runs', () => {
  const on = { enabled: true }
  assert.deepEqual([cardOf(item(), on).start, cardOf(item({ kind: 'ci' }), on).start, cardOf(item({ state: 'needsYou', reason: 'failed', note: 'its push failed' }), on).start], ['Resolve conflicts', 'Fix CI', 'Resolve conflicts again'])
  assert.equal(cardOf(item({ state: 'needsYou', reason: 'failed', note: 'its push failed' }), on).stands, 'Its fix failed: its push failed.')
  const asks = cardOf(question(), on)
  assert.deepEqual([asks.start, asks.canReply, asks.question], [null, true, 'Keep the old retry limit?'])
  // an answer whose run failed is asked for again, and the card says why
  const again = cardOf(question({ kind: 'question', note: 'the run your answer started failed: noResult; answer again to go on' }), on)
  assert.deepEqual([again.canReply, again.question, again.stands], [true, 'Keep the old retry limit?', 'The run your answer started failed: noResult; answer again to go on.'])
  const running = cardOf(item({ state: 'routed', runId: 3, canStart: false }), on)
  assert.deepEqual([running.start, running.canDismiss, running.canReply], [null, false, false])
  // a push dismisses an approval, and the card says so; the new PR leaves it alone
  assert.match(cardOf(item({ approved: true }), on).approval ?? '', /dismisses the approval/)
  const offer = cardOf(item({ kind: 'selfReview', state: 'skipped', reason: 'approvedP3', approved: true, newPr: { branch: 'fix/retry-p3', base: 'main', findings: ['Name the constant'], omitted: 2 } }), on)
  assert.deepEqual([offer.start, offer.approval, offer.findings], ['Resolve in a new PR', null, ['Name the constant', '2 more in the report']])
  assert.match(offer.newPr ?? '', /draft PR from fix\/retry-p3 to main/)
  // what needs the owner is first
  assert.deepEqual(cardsOf(routerOf([item(), question(), item({ id: 9, number: 102 })]), 101).map((card) => card.id), [4, 1])
})

// ---- the drawer

const row = (agent: Partial<AgentCell> = {}): OpenRow => ({
  number: 101, section: 'mine', url: 'https://example.test/octo-example/orbit/pull/101', title: 'an invented change', author: { login: 'vera-quill', alias: 'You' }, headRef: 'fix/retry', baseRef: 'main', primaryBase: true,
  headOid: '1111111', headSha: '1'.repeat(40), group: 'awaitingReview', stage: 'awaitingReview', merge: { state: 'needsReview', label: 'Needs review' }, issues: [], reviewers: [],
  selfReview: { state: 'none', reviewedOid: null, headOid: '1111111', tandem: false, file: null, at: null }, changesRequested: null, p3: null, stack: null, basedOn: null,
  agent: { state: 'idle', label: '', action: null, starts: [], models: { claude: 'Sonnet', codex: 'Codex default' }, steps: [], runId: null, status: null, question: null, resume: null, result: null, text: null, note: null, postOffer: null, storedOffer: null, stackRun: null, recorded: null, origin: null, ...agent } as unknown as AgentCell,
}) as unknown as OpenRow

type Sent = { url: string, body: unknown, token: string | null }

const withDrawer = async (first: RouterView | null, reply: { status: number, body: unknown }, check: (page: { root: FakeElement, show: (next: RouterView | null) => void, sent: Sent[], said: string[], card: (id: number) => FakeElement, close: () => void, open: () => Promise<void> }) => Promise<void>, agent: Partial<AgentCell> = {}): Promise<void> => {
  const sent: Sent[] = []
  const said: string[] = []
  const fake = installFakeBrowser((async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return answer(200, [])
    sent.push({ url: String(url), body: init.body === undefined ? null : JSON.parse(String(init.body)), token: new Headers(init.headers).get('x-pit-view-token') })
    return answer(reply.status, reply.body)
  }) as typeof fetch)
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    let router = first
    const drawer = createDrawer({
      root: root as unknown as HTMLElement, token: 'token-1', nowMs: () => now, rowOf: (number) => number === 101 ? row(agent) : undefined, repo: () => 'octo-example/orbit', viewer: () => 'vera-quill', say: (text) => said.push(text),
      reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined }, sweepLink: () => null, openSweep: () => undefined, router: () => router,
    })
    const open = async (): Promise<void> => {
      drawer.open(101, { key: 'agent:101', number: 101 })
      await settle()
    }
    await open()
    await check({
      root, sent, said, open, close: () => drawer.close(),
      show: (next) => {
        router = next
        drawer.update()
      },
      card: (id) => root.querySelectorAll('[data-router-card]').find((element) => element.dataset.routerCard === String(id))!,
    })
  } finally {
    fake.restore()
  }
}
const buttonOf = (card: FakeElement, text: string): FakeElement => {
  const found = card.querySelectorAll('button').find((button) => button.textContent === text)
  assert.ok(found, `${text} in ${card.textContent}`)
  return found
}

test('what the router sees on a PR is in its drawer\'s Next Action section, first, though the PR has no other next action', async () => {
  await withDrawer(routerOf([item()]), { status: 200, body: {} }, async ({ root, show, card, sent }) => {
    const [section] = root.querySelector('.drawer-body')!.children
    assert.equal(section!.querySelector('.drawer-section-title')!.textContent, 'Next Action')
    assert.match(card(1).textContent, /It conflicts with main\./)
    press(buttonOf(card(1), 'Resolve conflicts'))
    await settle()
    assert.deepEqual(sent, [{ url: '/api/router/attention/1/start', body: null, token: 'token-1' }])
    show(routerOf([]))
    assert.equal(root.querySelectorAll('[data-router-card]').length, 0)
    show(null)
    assert.equal(root.querySelectorAll('[data-router-card]').length, 0)
  })
})

test('a self-review fix\'s question reads as paragraphs and lists, a finding\'s code as code, and a patch that changes nothing leaves its elements', async () => {
  const asked = 'Two findings need you. 1. **Retry limit**: (a) keep `3`, or (b) raise it. 2. <b>Names</b>: (a) keep, or (b) rename.'
  const findings = ['Name `retryLimit`']
  const offered = item({ id: 6, kind: 'selfReview', state: 'skipped', reason: 'approvedP3', newPr: { branch: 'fix/retry-p3', base: 'main', findings, omitted: 0 } })
  const router = routerOf([question({ kind: 'selfReview', question: asked }), offered])
  await withDrawer(router, { status: 200, body: {} }, async ({ card, show }) => {
    assert.equal(card(4).querySelector('.router-card-title')!.textContent, 'Self-review findings')
    const shown = card(4).querySelector('[data-router-question]')!
    assert.deepEqual(shown.querySelectorAll('ol').map((list) => [list.getAttribute('type'), list.children.length]), [['1', 2], ['a', 2], ['a', 2]])
    assert.equal(shown.querySelector('strong')!.textContent, 'Retry limit')
    assert.equal(shown.querySelectorAll('b').length, 0)
    assert.match(shown.textContent, /<b>Names<\/b>/)
    assert.equal(card(6).querySelector('.auto-list')!.querySelector('code')!.textContent, 'retryLimit')
    show(routerOf([question({ kind: 'selfReview', question: asked }), offered]))
    assert.equal(card(4).querySelector('[data-router-question]'), shown)
  })
})

test('a question has a reply box: the answer being typed outlives every patch and the drawer\'s closing, and is sent to the record that asked', async () => {
  await withDrawer(routerOf([question()]), { status: 200, body: {} }, async ({ show, card, sent, said, close, open }) => {
    assert.equal(card(4).querySelector('[data-router-question]')!.textContent, 'Keep the old retry limit?')
    const box = card(4).querySelector('textarea')!
    press(buttonOf(card(4), 'Send answer'))
    await settle()
    assert.deepEqual([sent.length, /Write an answer first/.test(card(4).textContent)], [0, true])
    typeInto(box, 'No, the new one.')
    show(routerOf([question(), item({ id: 8, kind: 'ci', state: 'skipped', reason: null })]))
    assert.equal(card(4).querySelector('textarea'), box, 'the box is the same element')
    // the drawer closes, and the card itself goes and comes back
    close()
    show(routerOf([]))
    await open()
    show(routerOf([question()]))
    assert.notEqual(card(4).querySelector('textarea'), box)
    assert.equal(card(4).querySelector('textarea')!.value, 'No, the new one.')
    press(buttonOf(card(4), 'Send answer'))
    await settle()
    assert.deepEqual(sent, [{ url: '/api/router/attention/4/reply', body: { text: 'No, the new one.' }, token: 'token-1' }])
    assert.deepEqual(said, ['Your answer is on its way to the session.'])
  })
})

test('an answer being typed stays in sight when a live update takes its question away, with why, and nothing can send it', async () => {
  for (const [items, why] of [[[], /The question is no longer waiting/], [[question({ canReply: false, state: 'routed', runId: 13 })], /The question is no longer waiting/]] as const) {
    await withDrawer(routerOf([question()]), { status: 200, body: {} }, async ({ show, card, sent, close, open }) => {
      typeInto(card(4).querySelector('textarea')!, 'No, the new one.')
      card(4).querySelector('textarea')!.focus()
      show(routerOf([...items]))
      assert.equal(card(4).querySelector('textarea')!.value, 'No, the new one.')
      assert.match(card(4).textContent, why)
      assert.equal(card(4).querySelectorAll('button').some((button) => button.textContent === 'Send answer'), false)
      close()
      await open()
      assert.equal(card(4).querySelector('textarea')!.value, 'No, the new one.')
      press(buttonOf(card(4), 'Cancel'))
      assert.ok((card(4)?.querySelector('textarea') ?? null) === null)
      assert.deepEqual(sent, [])
    })
  }
})

test('an answer that was sent is not kept when its question goes, and one changed while it was on its way is', async () => {
  for (const after of [null, 'No, wait.']) {
    await withDrawer(routerOf([question()]), { status: 200, body: {} }, async ({ show, card }) => {
      typeInto(card(4).querySelector('textarea')!, 'No, the new one.')
      press(buttonOf(card(4), 'Send answer'))
      if (after !== null) typeInto(card(4).querySelector('textarea')!, after)
      show(routerOf([]))
      assert.ok(card(4) === undefined, 'nothing is said to be unsent while the answer is on its way')
      await settle()
      assert.equal(card(4)?.querySelector('textarea')?.value ?? null, after)
    })
  }
})

test('a question the run and the router both hold is said once in Next Action, on the card that answers it', async () => {
  const waiting = { state: 'done', status: 'needsInput', runId: 12, question: 'Keep the old retry limit?', resume: 'claude --resume invented', extraInstructions: null, sessionStart: null, jumped: null } as unknown as Partial<AgentCell>
  await withDrawer(routerOf([question()]), { status: 200, body: {} }, async ({ root, show }) => {
    const shown = (): [number, number] => [root.querySelectorAll('[data-router-question]').length, root.querySelectorAll('[data-next-question]').length]
    assert.deepEqual(shown(), [1, 0])
    show(routerOf([]))
    assert.deepEqual(shown(), [0, 1], 'with no card the section says it itself')
  }, waiting)
})

test('a refusal is said on its card, and Dismiss sets the record aside', async () => {
  await withDrawer(routerOf([item()]), { status: 409, body: { error: 'a run for #101 is already in flight' } }, async ({ card, sent }) => {
    press(buttonOf(card(1), 'Dismiss'))
    await settle()
    assert.deepEqual(sent.map((entry) => entry.url), ['/api/router/attention/1/dismiss'])
    assert.match(card(1).querySelector('.confirm-error')!.textContent, /a run for #101 is already in flight/i)
    assert.equal(buttonOf(card(1), 'Dismiss').disabled, false)
  })
})

// ---- the header

test('the popover\'s switch turns the router on and off with the page\'s token, a line opens its PR, and Log opens the log', async () => {
  const sent: Sent[] = []
  const fake = installFakeBrowser((async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)), token: new Headers(init?.headers).get('x-pit-view-token') })
    return answer(200, {})
  }) as typeof fetch)
  try {
    const doc = fake.document
    const make = (tag: string, id: string): FakeElement => {
      const element = doc.createElement(tag)
      element.setAttribute('id', id)
      return element
    }
    const [root, button, count, popover] = [make('div', 'router'), make('button', 'router-button'), make('span', 'router-count'), make('div', 'router-popover')]
    root.append(button, popover)
    button.append(count)
    root.hidden = true
    popover.hidden = true
    doc.body.append(root)
    let router: RouterView | null = null
    const did: (string | number)[] = []
    const as = <T>(element: FakeElement): T => element as unknown as T
    const menu = createRouterMenu({ root: as(root), button: as(button), count: as(count), popover: as(popover), token: 'token-1', router: () => router, onLog: () => did.push('log'), openPr: (number) => did.push(number) })
    menu.update()
    assert.equal(root.hidden, true, 'a server with no router has no button')
    router = routerOf([question()], { enabled: false })
    menu.update()
    assert.deepEqual([root.hidden, button.dataset.router, count.textContent, count.hidden, button.getAttribute('aria-label')], [false, 'off', '1', false, 'Fix router · off, 1 PR needs you'])
    press(button)
    const toggle = popover.querySelector('[data-router-switch]')!
    assert.deepEqual([toggle.textContent, toggle.getAttribute('aria-checked'), toggle.getAttribute('role')], ['Turn on', 'false', 'switch'])
    press(toggle)
    await settle()
    assert.deepEqual(sent, [{ url: '/api/router/switch', body: { enabled: true }, token: 'token-1' }])
    router = routerOf([question()])
    menu.update()
    assert.equal(popover.querySelector('[data-router-switch]')!.textContent, 'Turn off')
    press(popover.querySelector('[data-router-switch]')!)
    await settle()
    assert.deepEqual(sent.map((entry) => entry.body), [{ enabled: true }, { enabled: false }])
    press(popover.querySelector('[data-router-pr]')!)
    assert.deepEqual([did, menu.isOpen()], [[101], false])
    press(button)
    press(popover.querySelector('[data-router-log]')!)
    assert.deepEqual([did, menu.isOpen()], [[101, 'log'], false])
  } finally {
    fake.restore()
  }
})

// ---- the log

let nextId = 50
const entry = (patch: Partial<RouterLogEntry> = {}): RouterLogEntry => {
  nextId -= 1
  return { id: nextId, repo: 'octo-example/orbit', number: 101, title: 'an invented change', kind: 'conflict', decision: 'routed', reason: null, note: 'Resumed the session of run 3.', head: '1111111', mode: 'resume', runId: 12, round: 2, at: '2026-11-02T14:30:00Z', lastAt: '2026-11-02T14:30:00Z', count: 1, ...patch }
}

test('a log line says what was seen, what was chosen, why, in which context, and which round', () => {
  assert.equal(routerLogText(entry()), 'Conflicts · Fix started · resumed session · round 2')
  assert.equal(routerLogText(entry({ kind: 'selfReview', decision: 'skipped', reason: 'switchOff', mode: null, round: null })), 'Self-review findings · Not started: the router is off')
  assert.equal(routerLogText(entry({ kind: 'markReady', decision: 'markedReady', mode: null, round: null })), 'Mark ready · Marked ready for review')
  // every decision and every context mode has words of its own
  for (const decision of routerDecisions) assert.doesNotMatch(routerLogText(entry({ decision, mode: null })), new RegExp(`· ${decision}\\b`), decision)
  for (const mode of ['resume', 'fork', 'handoff', 'fresh'] as const) assert.match(routerLogText(entry({ mode })), /session/)
})

test('the log filters by PR, decision, and day, and its panel opens a run and reads again when the router\'s view changes', async () => {
  const entries = [entry(), entry({ number: 102, decision: 'needsYou', reason: 'cap', mode: null, runId: null, at: '2026-11-01T14:30:00Z', lastAt: '2026-11-01T14:30:00Z', count: 3 })]
  const reading = { nowMs: now, timeZone: 'UTC', days: 14, isOpen: (number: number) => number === 101 }
  const all = routerLogModel(entries, { pr: '', decision: '', day: '' }, reading)
  assert.deepEqual([all.lines.length, all.prs.map((choice) => choice.label), all.lines[1]!.tone, all.lines[1]!.count, all.lines[1]!.run], [2, ['All PRs', '#102', '#101'], 'warn', '3 times', null])
  for (const filters of [{ pr: '102', decision: '', day: '' }, { pr: '', decision: 'needsYou', day: '' }, { pr: '', decision: '', day: '2026-11-01' }]) assert.deepEqual(routerLogModel(entries, filters, reading).lines.map((line) => line.subject), ['#102'])

  let reads = 0
  const fake = installFakeBrowser((async (url: string) => {
    if (String(url) !== '/api/router/log') return answer(404, {})
    reads += 1
    return answer(200, { days: 14, entries })
  }) as typeof fetch)
  try {
    const root = fake.document.createElement('aside')
    root.hidden = true
    fake.document.body.append(root)
    let router = routerOf([])
    const opened: (number | null)[] = []
    const panel = createRouterLogPanel({ root: root as unknown as HTMLElement, nowMs: () => now, view: () => ({ router }) as unknown as View, isOpen: () => true, openRun: (link) => opened.push(link.id), returnTo: () => null })
    panel.open()
    await settle()
    assert.equal(root.querySelector('#router-log-heading')!.textContent, 'Router log')
    assert.match(root.textContent, /Conflicts · Fix started · resumed session · round 2/)
    panel.update()
    await settle()
    assert.equal(reads, 1)
    router = routerOf([item()])
    panel.update()
    await settle()
    assert.equal(reads, 2)
    press(root.querySelector('[data-auto-log-run]')!)
    assert.deepEqual([opened, panel.isOpen()], [[12], true], 'the drawer opens over the log')
  } finally {
    fake.restore()
  }
})

// ---- the page

test('the page holds the button beside Auto-review and the log beside the drawers, and app.ts wires them', () => {
  const read = (name: string): string => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8')
  const html = read('index.html')
  assert.ok(html.indexOf('id="auto-review"') < html.indexOf('id="router"') && html.indexOf('id="router"') < html.indexOf('id="notifications"'))
  for (const id of ['router', 'router-button', 'router-count', 'router-popover', 'router-log']) assert.equal(html.split(`id="${id}"`).length, 2, id)
  const app = read('app.ts')
  for (const line of ['routerMenu.update()', 'routerLog.update()', 'router: () => feed.view?.router ?? null,', 'openRun: openLoggedRun({ drawer, sweepDrawer, seedRuns, backToLog: (entryId) => routerLog.restore(entryId) }),']) assert.ok(app.includes(line), line)
})
