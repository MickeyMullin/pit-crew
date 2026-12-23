// test/ui-inbox.test.ts
// the Inbox tab on the fake document (section 16 of DESIGN.md, The Inbox and promotion): today's ranked lines first, then the rest by batch; a line's facts, its text set as text, its source link only through the URL check, and the merge it offers; the Promote, Attach, and Dismiss forms, kept as typed across a redraw; and the requests their buttons send. Every line is invented, and this is the fake document, not a browser
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { InboxAnswer, InboxLine } from '../src/triage.ts'
import type { WorkItemDetail, WorkItemView } from '../src/work.ts'
import { emptyInboxState, inboxPage, mergeFrom, submitFrom } from '../public/inboxview.ts'
import { workItemPage } from '../public/workview.ts'
import type { InboxState } from '../public/inboxview.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const lineOf = (number: number, over: Partial<InboxLine> = {}): InboxLine => ({
  number, sourceKind: 'meeting', key: `invented/${number}`, text: `Invented line ${number}`, owner: null, askedBy: null, due: null, status: 'open', verdict: null, evidence: null, statedVerdict: null, statedEvidence: null, sourceUrl: null,
  group: null, detail: null, weeks: null, tickets: [], prs: [], firstBatch: 1, lastBatch: 1, dismissedAt: null, dismissedWhy: null, dismissedBy: null, mergedInto: null,
  rank: null, why: null, offer: { title: `Invented line ${number}`, ticketKey: null }, rename: null, ...over,
})

const itemOf = (id: number, over: Partial<WorkItemView> = {}): WorkItemView => ({
  id, title: `Invented item ${id}`, ticketKey: null, status: 'open', kind: 'work', parentId: null, ready: true, blockers: [], stage: 'ready', stageLabel: 'Ready', lane: 'readyToStart',
  reason: '', action: { kind: 'open' }, ticketStatus: null, prs: [], links: [], updatedAt: null, fetchedAt: null, ...over,
})

const answer: InboxAnswer = {
  work: 'ok',
  note: null,
  today: { batch: 2, lines: [lineOf(4, { rank: 1, why: 'invented: asked twice', firstBatch: 2, tickets: ['INV-4'], askedBy: 'Pat Example', due: '2026-12-21', sourceUrl: 'https://notes.example.test/b#4', offer: { title: 'Invented line 4', ticketKey: 'INV-4' } })] },
  batches: [
    { id: 2, sourceKind: 'sow', sourceId: 'invented-sheet-2', title: 'Invented sheet', url: 'javascript:alert(1)', receivedAt: '2026-12-20T09:15:00.000Z', lines: [lineOf(3, { sourceKind: 'sow', firstBatch: 2, text: '<img src=x onerror=alert(1)>', sourceUrl: 'javascript:alert(2)', rename: { number: 1, text: 'Invented older row', score: 0.6 } })] },
    { id: 1, sourceKind: 'meeting', sourceId: 'invented-a', title: null, url: null, receivedAt: null, lines: [lineOf(2)] },
  ],
  counts: { waiting: 3, linked: 1, dismissed: 2 },
}

const render = (root: FakeElement, state: InboxState, items: WorkItemView[] = [itemOf(21), itemOf(22, { status: 'done' })], shown: InboxAnswer = answer): void => {
  root.replaceChildren(...inboxPage(shown, items, state) as unknown as FakeElement[])
}

test('the Inbox shows today\'s ranked lines first, then the rest by batch, newest first, each line\'s text as text and its link only when it is http or https', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    render(root, emptyInboxState())
    assert.match(root.querySelector('h1')!.textContent, /Inbox · 3 waiting/)
    assert.match(root.querySelector('.inbox-counts')!.textContent, /1 on a work item, 2 dismissed/)
    assert.deepEqual(root.querySelectorAll('article[data-line]').map((card) => card.getAttribute('data-line')), ['4', '3', '2'])
    const ranked = root.querySelector('article[data-line="4"]')!
    assert.ok(ranked.closest('.inbox-today') !== null)
    assert.equal(ranked.querySelector('[data-rank]')!.textContent, 'Today #1')
    assert.equal(ranked.querySelector('.inbox-why')!.textContent, 'Ranked: invented: asked twice')
    assert.deepEqual(ranked.querySelectorAll('[data-ticket]').map((chip) => chip.textContent), ['INV-4'])
    assert.equal(ranked.querySelector('[data-source-link]')!.getAttribute('href'), 'https://notes.example.test/b#4')
    assert.deepEqual(root.querySelectorAll('[data-batch]').map((heading) => heading.getAttribute('data-batch')), ['2', '1'])
    // a batch's javascript: address is no link, and neither is a line's
    assert.equal(root.querySelector('[data-batch="2"]')!.querySelectorAll('a').length, 0)
    const sheetLine = root.querySelector('article[data-line="3"]')!
    assert.equal(sheetLine.querySelectorAll('a').length, 0)
    assert.equal(sheetLine.querySelector('.inbox-text')!.textContent, '<img src=x onerror=alert(1)>')
    assert.equal(sheetLine.querySelector('.inbox-text')!.querySelectorAll('img').length, 0)
    // the merge offer
    assert.match(sheetLine.querySelector('[data-rename]')!.textContent, /renamed copy of line #1: “Invented older row”/)
    assert.equal(sheetLine.querySelector('[data-merge]')!.getAttribute('data-into'), '1')
    assert.equal(root.querySelector('article[data-line="2"]')!.querySelector('[data-rename]'), null)
  } finally {
    browser.restore()
  }
})

test('with work items off, Promote and Attach are disabled and the note says why; Dismiss still works', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    render(root, emptyInboxState(), [], { ...answer, work: 'off', note: 'Work items are off, so a line can be dismissed but not promoted or attached.' })
    assert.match(root.querySelector('.work-note')!.textContent, /Work items are off/)
    const card = root.querySelector('article[data-line="2"]')!
    assert.deepEqual(['promote', 'attach', 'dismiss'].map((mode) => card.querySelector(`[data-open="${mode}"]`)!.getAttribute('disabled') !== null), [true, true, false])
  } finally {
    browser.restore()
  }
})

test('the forms: Promote offers the title and ticket key, Attach lists the work items not done, Dismiss asks why; what is typed survives a redraw, and a refusal shows on the line', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    const state = emptyInboxState()
    state.open = { number: 4, mode: 'promote' }
    render(root, state)
    const card = (): FakeElement => root.querySelector('article[data-line="4"]')!
    assert.equal(card().querySelector('[data-field="title"]')!.value, 'Invented line 4')
    assert.equal(card().querySelector('[data-field="ticketKey"]')!.value, 'INV-4')
    assert.equal(card().querySelector('[data-open="promote"]')!.getAttribute('aria-expanded'), 'true')
    // a draft and a busy line
    state.drafts = { title: 'Edited title' }
    state.busy = 4
    state.error = { number: 4, text: 'Dispatch refused it' }
    render(root, state)
    assert.equal(card().querySelector('[data-field="title"]')!.value, 'Edited title')
    assert.ok(card().querySelector('[data-submit="promote"]')!.getAttribute('disabled') !== null)
    assert.equal(card().querySelector('[data-inbox-error]')!.textContent, 'Dispatch refused it')
    // Attach: the open items only
    render(root, { ...emptyInboxState(), open: { number: 2, mode: 'attach' } })
    const select = root.querySelector('article[data-line="2"]')!.querySelector('[data-field="item"]')!
    assert.deepEqual(select.querySelectorAll('option').map((option) => option.getAttribute('value')), ['21'])
    assert.equal(select.value, '21')
    render(root, { ...emptyInboxState(), open: { number: 2, mode: 'attach' } }, [itemOf(22, { status: 'done' })])
    assert.match(root.querySelector('article[data-line="2"]')!.querySelector('[data-form="attach"]')!.textContent, /No open work item/)
    // Dismiss
    render(root, { ...emptyInboxState(), open: { number: 2, mode: 'dismiss' } })
    assert.equal(root.querySelector('article[data-line="2"]')!.querySelector('[data-field="why"]')!.value, '')
    // a merge refusal shows with no form open
    render(root, { ...emptyInboxState(), error: { number: 3, text: 'only lines of one source merge' } })
    assert.equal(root.querySelector('article[data-line="3"]')!.querySelector('[data-inbox-error]')!.textContent, 'only lines of one source merge')
  } finally {
    browser.restore()
  }
})

test('the buttons send the routes\' requests with the page\'s token: Promote, Attach, Dismiss, and Merge; an empty title or why is asked for before anything is sent', async () => {
  const sent: { url: string, method: string, headers: Record<string, string>, body: unknown }[] = []
  const answers: Record<string, { status: number, body: unknown }> = {
    'POST /api/register/4/promote': { status: 201, body: { item: { id: 1501 }, line: {}, created: true } },
    'POST /api/register/2/promote': { status: 200, body: { item: { id: 1502 }, line: {}, created: false } },
    'POST /api/work/21/links': { status: 201, body: {} },
    'PATCH /api/register/2': { status: 200, body: {} },
    'POST /api/register/3/merge': { status: 409, body: { error: 'register line 3 was already merged into line 1' } },
  }
  const browser = installFakeBrowser((async (url: string, init: RequestInit) => {
    sent.push({ url, method: String(init.method), headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) })
    const found = answers[`${String(init.method)} ${url}`] ?? { status: 404, body: { error: 'not found' } }
    return new Response(JSON.stringify(found.body), { status: found.status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    const formOn = (number: number, mode: 'promote' | 'attach' | 'dismiss'): FakeElement => {
      render(root, { ...emptyInboxState(), open: { number, mode } })
      return root.querySelector(`article[data-line="${number}"]`)!
    }
    let card = formOn(4, 'promote')
    card.querySelector('[data-field="title"]')!.value = '  Invented title  '
    assert.deepEqual(await submitFrom(card.querySelector('[data-submit]') as unknown as Element, card as unknown as Element, 'page-token'), { number: 4, ok: true, said: 'Line #4 is now work item #1501.' })
    assert.deepEqual(sent.at(-1), { url: '/api/register/4/promote', method: 'POST', headers: { 'X-Pit-View-Token': 'page-token', 'content-type': 'application/json' }, body: { title: 'Invented title', ticketKey: 'INV-4' } })
    card = formOn(2, 'promote')
    assert.deepEqual(await submitFrom(card.querySelector('[data-submit]') as unknown as Element, card as unknown as Element, 'page-token'), { number: 2, ok: true, said: 'Line #2 was already on work item #1502; no second task was made.' })
    card.querySelector('[data-field="title"]')!.value = ' '
    const count = sent.length
    assert.deepEqual(await submitFrom(card.querySelector('[data-submit]') as unknown as Element, card as unknown as Element, 'page-token'), { number: 2, ok: false, error: 'Give the task a title.' })
    card = formOn(2, 'attach')
    assert.deepEqual(await submitFrom(card.querySelector('[data-submit]') as unknown as Element, card as unknown as Element, 'page-token'), { number: 2, ok: true, said: 'Line #2 is attached to work item #21.' })
    assert.deepEqual(sent.at(-1)?.body, { kind: 'register', ref: 2 })
    card = formOn(2, 'dismiss')
    assert.deepEqual(await submitFrom(card.querySelector('[data-submit]') as unknown as Element, card as unknown as Element, 'page-token'), { number: 2, ok: false, error: 'Say why it is dismissed.' })
    assert.equal(sent.length, count + 1)
    card.querySelector('[data-field="why"]')!.value = 'invented: done already'
    assert.deepEqual(await submitFrom(card.querySelector('[data-submit]') as unknown as Element, card as unknown as Element, 'page-token'), { number: 2, ok: true, said: 'Line #2 is dismissed.' })
    assert.deepEqual([sent.at(-1)?.method, sent.at(-1)?.url, sent.at(-1)?.body], ['PATCH', '/api/register/2', { dismissed: true, why: 'invented: done already' }])
    render(root, emptyInboxState())
    const merge = root.querySelector('[data-merge="3"]')!
    assert.deepEqual(await mergeFrom(merge as unknown as Element, 'page-token'), { number: 3, ok: false, error: 'register line 3 was already merged into line 1' })
    assert.deepEqual(sent.at(-1)?.body, { into: 1 })
  } finally {
    browser.restore()
  }
})

test('a work item\'s Sources show each linked register line with its source, its text, its source link, what its source states apart from its research verdict and evidence, and a line the register no longer has as its ref', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const item: WorkItemDetail = {
      ...itemOf(1501),
      links: [
        { id: 7, kind: 'register', ref: '4', origin: 'manual', actor: 'pit-view', createdAt: null, removedAt: null },
        { id: 8, kind: 'register', ref: '5', origin: 'auto', actor: 'pit-view', createdAt: null, removedAt: null },
        { id: 9, kind: 'register', ref: '6', origin: 'manual', actor: 'pit-view', createdAt: null, removedAt: null },
        { id: 10, kind: 'ticket', ref: 'INV-4', origin: 'manual', actor: 'pit-view', createdAt: null, removedAt: null },
      ],
      removedLinks: [],
      registerLines: [
        { number: 4, sourceKind: 'meeting', text: 'Explain the <b>invented</b> totals', sourceUrl: 'https://notes.example.test/b#4', status: 'open', verdict: 'In progress', evidence: 'Invented PR #12 is open; <i>not merged</i>', statedVerdict: 'said done', statedEvidence: 'Pat said <i>so</i>' },
        { number: 5, sourceKind: 'sow', text: 'Invented scorecards', sourceUrl: 'javascript:alert(1)', status: 'open', verdict: null, evidence: null, statedVerdict: null, statedEvidence: 'PLN-5 done' },
      ],
    }
    const root = browser.document.createElement('main')
    root.append(...workItemPage({ item, task: { state: 'loading' }, repo: 'example/orbit', nowMs: 0, attachError: '', busyItems: new Set() }) as unknown as FakeElement[])
    const sources = root.querySelector('[data-panel="sources"]')!
    const four = sources.querySelector('[data-register-line="4"]')!
    assert.match(four.textContent, /^Register line 4 · meeting · by hand \(pit-view\) · Source/)
    assert.equal(four.querySelector('.work-body')!.textContent, 'Explain the <b>invented</b> totals')
    assert.equal(four.querySelector('a')!.getAttribute('href'), 'https://notes.example.test/b#4')
    // the research verdict as a chip, and the evidence under it as text
    assert.equal(four.querySelector('[data-verdict-chip]')!.textContent, 'In progress')
    assert.match(four.querySelector('[data-verdict-chip]')!.getAttribute('class') ?? '', /tone-blue/)
    assert.equal(four.querySelector('[data-evidence]')!.textContent, 'Invented PR #12 is open; <i>not merged</i>')
    assert.equal(four.querySelector('[data-evidence]')!.querySelectorAll('i').length, 0)
    // what the source states is under its own heading, its verdict as words and not as a chip
    const said = four.querySelector('[data-stated]')!
    assert.match(said.textContent, /^Stated in the source/)
    assert.equal(said.querySelector('[data-stated-verdict]')!.textContent, 'said done')
    assert.equal(said.querySelector('[data-stated-evidence]')!.textContent, 'Pat said <i>so</i>')
    assert.equal(said.querySelectorAll('i').length, 0)
    assert.equal(said.querySelectorAll('.chip').length, 0)
    assert.match(four.querySelector('[data-verdict]')!.textContent, /^Found by research/)
    const five = sources.querySelector('[data-register-line="5"]')!
    assert.match(five.textContent, /Register line 5 · sow · by its ticket key/)
    assert.equal(five.querySelectorAll('a').length, 0)
    assert.equal(five.querySelector('[data-verdict]'), null)
    assert.equal(five.querySelector('[data-stated]')!.textContent, 'Stated in the sheetPLN-5 done')
    assert.match(sources.textContent, /Register line 6 by hand/)
    assert.match(sources.textContent, /Ticket INV-4/)
  } finally {
    browser.restore()
  }
})
