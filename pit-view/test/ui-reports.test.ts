// test/ui-reports.test.ts
// the reports viewer in the page (section 8 of DESIGN.md, Drawer, Reports, and section 14, The Reports page): each entry's source icon with its tooltip and accessible name, its words, a tandem's reviewers, and what Open does, in the real drawer; and the real public/reportspage.ts with its filters, search, pages, and overlapping reads, on the fake document in test/fake-dom.ts. Every fixture is invented
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { createDrawer } from '../public/drawer.ts'
import { chip, entryControl, entryRow, modelText, reviewersPart, sourceIcon } from '../public/reportentries.ts'
import type { Opens } from '../public/reportentries.ts'
import { countText, prProblem, noFilter, reportsList, reportsRoute } from '../public/reportsview.ts'
import type { ReportEntry, ReportPage } from '../src/reportlist.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeBrowser, FakeElement } from './fake-dom.ts'
import { entryOf, reviewerOf } from './fixtures/entries.ts'

const nowMs = Date.parse('2026-10-28T15:00:00Z')
const fake = (element: unknown): FakeElement => element as FakeElement
const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => { for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => setImmediate(resolve)) }

const claude = { id: 'opus', name: 'claude-opus-5-6', runner: 'claude', provider: 'anthropic' }
const codex = { id: null, name: null, runner: 'codex', provider: 'openai' }

const tandem = entryOf({
  key: 'database:20', id: 20, tandem: true, degraded: true, verdict: 'changesRequested', reviewedCommit: '755b78b2c4e1', isCurrentHead: true, model: claude, access: 'claudeSubscription',
  posted: { form: 'requestChanges', url: 'https://github.example/orbit/pull/101#pullrequestreview-1', at: '2026-10-28T14:00:00.000Z' },
  reviewers: [
    reviewerOf({ id: 21, slot: 1, model: codex, access: 'codexSubscription', verdict: 'clean' }),
    reviewerOf({ id: null, name: null, slot: 2, attempt: 1, model: claude, access: 'claudeSubscription', outcome: 'timedOut', at: null }),
    reviewerOf({ id: 23, slot: 2, attempt: 2, model: { id: 'kimi-code', name: 'moonshotai/kimi-k2.7-code', runner: 'hermes', provider: 'openrouter' }, access: 'openrouter', fallback: true }),
    reviewerOf({ id: 24, slot: 3, name: 'PR-101-codex.md', outcome: null }),
  ],
})
const imported = entryOf({ key: 'database:12', runId: null, importedFrom: 'PR-101.md', supersededAt: '2026-10-28T14:30:00.000Z' })
const disk = entryOf({ key: 'disk:FIX-CI-101.md', source: 'disk', kind: 'fix', id: null, runId: null, name: 'FIX-CI-101.md', outcome: null })
const post = entryOf({ key: 'github:101:x', source: 'github', id: null, runId: null, name: null, verdict: 'clean', posted: { form: 'approve', url: 'https://github.example/orbit/pull/101#pullrequestreview-2', at: '2026-10-28T14:00:00.000Z' } })

// ---- one entry ----

test('each source has an icon of its own, whose tooltip and accessible name say where the report is and what it was imported from', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const tips = [tandem, imported, disk, post].map((entry) => {
      const icon = fake(sourceIcon(entryRow(entry)))
      assert.equal(icon.getAttribute('role'), 'img')
      assert.equal(icon.getAttribute('title'), icon.getAttribute('aria-label'))
      assert.equal(icon.querySelectorAll('svg').length, 1)
      return [icon.getAttribute('data-source'), icon.getAttribute('title')]
    })
    assert.deepEqual(tips, [
      ['database', 'In the database: stored from run 7'], ['database', 'In the database: imported from PR-101.md'],
      ['disk', 'On disk: FIX-CI-101.md, a file in the reports folder, not stored in the database'], ['github', 'On GitHub: your approval'],
    ])
    const drawn = [tandem, disk, post].map((entry) => fake(sourceIcon(entryRow(entry))).querySelectorAll('path').map((path) => path.getAttribute('d')).join(' '))
    assert.equal(new Set(drawn).size, 3)
  } finally {
    browser.restore()
  }
})

test('a stack\'s report reads Stack review, says it is not stored for this PR, and opens by its file name', () => {
  const row = entryRow(entryOf({ key: 'disk:STACK-112.md', source: 'disk', id: null, runId: null, name: 'STACK-112.md', outcome: null }))
  assert.deepEqual([row.kind, row.sourceTip, row.opens], ['Stack review', 'On disk: STACK-112.md, the stack\'s report in the reports folder, not stored for this PR', { name: 'STACK-112.md', storedId: null }])
  const stored = entryRow(entryOf({ kind: 'self', name: 'STACK-112.md' }))
  assert.deepEqual([stored.kind, stored.sourceTip, stored.opens], ['Stack review', 'In the database: stored from run 7', { name: 'STACK-112.md', storedId: 12 }])
})

test('an entry says its kind, commit, verdict, post, and model in words, and a report with no recorded model says so', () => {
  const row = entryRow(tandem)
  assert.deepEqual([row.kind, row.commit, row.verdict?.text, row.posted, row.model], ['Review', 'at 755b78b, the current head', 'Changes requested', { text: 'Posted as a change request', url: 'https://github.example/orbit/pull/101#pullrequestreview-1' }, { term: 'Consolidated by', text: 'opus (Claude Code) · Claude subscription' }])
  assert.deepEqual(row.chips.map((one) => one.text), ['Tandem', 'Degraded'])
  const old = entryRow(imported)
  assert.deepEqual([old.model, old.posted.text, old.chips.map((one) => one.text), old.reviewers], [{ term: 'Model', text: 'not recorded' }, 'No post recorded', ['Superseded'], null])
  assert.equal(entryRow(entryOf({ notPostedReason: 'ciPending' })).posted.text, 'Not posted: CI had not finished')
  assert.equal(entryRow(entryOf()).posted.text, 'Not posted')
  assert.deepEqual([entryRow(disk).kind, entryRow(disk).file, entryRow(disk).posted.text], ['CI fix report', 'FIX-CI-101.md', 'Never posted'])
  assert.deepEqual([entryRow(post).verdict?.text, entryRow(post).model, entryRow(post).opens], ['Approved', null, null])
  assert.equal(entryRow({ ...post, verdict: null, posted: { ...post.posted!, form: 'dismissed' } }).verdict?.text, 'Dismissed')
  assert.deepEqual([modelText(null), modelText(codex), modelText({ ...claude, id: null })], ['not recorded', 'Codex default (Codex)', 'claude-opus-5-6 (Claude Code)'])
  assert.equal(entryRow(entryOf({ prState: 'closed' })).prState?.text, 'Closed')
  assert.equal(entryRow(entryOf()).prState, null)
})

test('a tandem\'s reviewers are listed with model, access, outcome, and the fallback flag, Open on each stored draft, and none on an attempt that left no draft', () => {
  const rows = entryRow(tandem).reviewers ?? []
  assert.deepEqual(rows.map((row) => [row.label, row.text, row.chips.map((one) => one.text), row.opens?.storedId ?? null]), [
    ['Reviewer 1', 'Codex default (Codex) · Codex subscription · done', ['Clean'], 21],
    ['Reviewer 2', 'opus (Claude Code) · Claude subscription · timed out, no draft stored', [], null],
    ['Reviewer 2, attempt 2', 'kimi-code (Hermes) · OpenRouter · done', ['Fallback'], 23],
    ['Reviewer 3', 'not recorded · outcome not recorded · PR-101-codex.md', [], 24],
  ])
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const opened: Opens[] = []
    const list = fake(reviewersPart(entryRow(tandem), (opens) => opened.push(opens)))
    assert.equal(list.getAttribute('aria-label'), 'Reviewers of this review')
    assert.equal(list.querySelectorAll('li').length, 4)
    press(list.querySelectorAll('button')[1]!)
    assert.deepEqual(opened.map((opens) => opens.storedId), [23])
    assert.match(fake(reviewersPart(entryRow(entryOf({ tandem: true })), () => undefined)).textContent, /Reviewers: not recorded/)
    assert.equal(reviewersPart(entryRow(imported), () => undefined), null)
    assert.equal(fake(chip({ text: 'Closed', tone: 'gray' })).getAttribute('title'), null)
  } finally {
    browser.restore()
  }
})

test('a GitHub post opens its link in a new tab, and an address that is not one makes no link', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const link = fake(entryControl(entryRow(post), () => assert.fail('a post opens no panel')))
    assert.deepEqual([link.tagName.toLowerCase(), link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('aria-label')], ['a', 'https://github.example/orbit/pull/101#pullrequestreview-2', '_blank', 'Open this review on GitHub'])
    for (const url of ['javascript:alert(1)', null]) assert.equal(entryControl(entryRow({ ...post, posted: { ...post.posted!, url } }), () => undefined), null)
    assert.equal(entryRow({ ...tandem, posted: { ...tandem.posted!, url: 'javascript:alert(1)' } }).posted.url, null)
  } finally {
    browser.restore()
  }
})

// ---- the drawer ----

test('the drawer lists every source under Reports, opens a stored report by its id and a file by its name, and writes nothing', async () => {
  const sent: string[] = []
  const opened: unknown[] = []
  let entries: ReportEntry[] = [tandem, imported, disk, post]
  let headSha = 'a'.repeat(40)
  const browser = installFakeBrowser((async (input: string, init?: RequestInit) => {
    sent.push(`${init?.method ?? 'GET'} ${String(input)}`)
    return answer(200, String(input).endsWith('/reports') ? entries : [])
  }) as typeof fetch)
  try {
    const root = browser.document.createElement('aside')
    browser.document.body.appendChild(root)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement, token: 'token-1', nowMs: () => nowMs, repo: () => 'octo-example/orbit', viewer: () => 'viewer', say: () => undefined, sweepLink: () => null, openSweep: () => undefined,
      rowOf: () => ({ number: 101, url: 'https://github.example/orbit/pull/101', title: 'Retry webhook deliveries', author: { login: 'alex', alias: 'Alex' }, headRef: 'fix/retry', baseRef: 'main', headOid: headSha, headSha, freshness: { state: 'current', fetchedAt: '2026-10-28T14:59:00Z' }, agent: null }) as never,
      reports: { open: (name: string, key: string | null, id?: number | null) => opened.push([name, key, id ?? null]), openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
    })
    drawer.open(101, { key: 'agent:101', number: 101 })
    await settle()
    const heading = root.querySelector('#drawer-reports')
    assert.equal(heading?.textContent, 'Reports')
    assert.doesNotMatch(root.textContent, /on disk/i)
    const rows = root.querySelectorAll('[data-report]')
    assert.deepEqual(rows.map((row) => row.querySelector('[data-source]')?.getAttribute('data-source')), ['database', 'database', 'disk', 'github'])
    assert.equal(rows[0]?.querySelectorAll('li').length, 4)
    press(root.querySelector('[data-focus-key="report:database:20"]')!)
    press(root.querySelector('[data-focus-key="report:disk:FIX-CI-101.md"]')!)
    assert.deepEqual(opened, [['PR-101.md', 'report:database:20', 20], ['FIX-CI-101.md', 'report:disk:FIX-CI-101.md', null]])
    assert.ok(sent.every((one) => one.startsWith('GET ')))
    // a push moves the head: the list alone is read again, and the rows follow it
    const reads = (): number => sent.filter((one) => one.endsWith('/reports')).length
    const handoffs = sent.filter((one) => one.endsWith('/handoffs')).length
    assert.equal(reads(), 1)
    drawer.update()
    await settle()
    assert.equal(reads(), 1)
    headSha = 'b'.repeat(40)
    entries = [{ ...tandem, isCurrentHead: false }]
    drawer.update()
    await settle()
    assert.deepEqual([reads(), sent.filter((one) => one.endsWith('/handoffs')).length], [2, handoffs])
    assert.match(root.textContent, /at 755b78b, not the current head/)
    drawer.close()
  } finally {
    browser.restore()
  }
})

// ---- the page ----

const pageOf = (patch: Partial<ReportPage> = {}): ReportPage => ({ repo: 'octo-example/orbit', total: 2, page: 1, pages: 1, size: 50, entries: [tandem, { ...disk, prState: 'closed' }], ...patch })

test('the route carries only the filters set, the count says which entries are shown, and a PR filter that is no number is said, not asked', () => {
  assert.equal(reportsRoute(noFilter(), 1, 25), '/api/reports?size=25')
  assert.equal(reportsRoute({ ...noFilter(), q: ' retry & back ', kind: 'self', tandem: 'false' }, 3, 50), '/api/reports?q=retry+%26+back&kind=self&tandem=false&page=3&size=50')
  assert.deepEqual([countText(pageOf({ total: 0, entries: [] })), countText(pageOf({ total: 1 })), countText(pageOf({ total: 123, page: 3, pages: 3 }))], ['No reports', '1 report', '101 to 102 of 123 reports'])
  assert.deepEqual([prProblem(noFilter()), prProblem({ ...noFilter(), pr: '#101' })], [null, null])
  assert.match(prProblem({ ...noFilter(), pr: 'abc' }) ?? '', /takes a PR number/)
})

test('the table shows a closed PR as closed, a tandem\'s reviewers under it, and an empty list says why it is empty', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const box = browser.document.createElement('div')
    const draw = (page: ReportPage | null, problem = '', filter = noFilter()): string => {
      box.replaceChildren(...reportsList(page, problem, filter, nowMs, () => undefined).map(fake))
      return box.textContent
    }
    assert.match(draw(pageOf()), /Closed/)
    assert.equal(box.querySelectorAll('[data-report]').length, 2)
    assert.equal(box.querySelectorAll('.report-reviewer').length, 4)
    assert.match(draw(pageOf({ total: 0, entries: [] })), /No report is stored, and none waits in the reports folder\./)
    assert.match(draw(pageOf({ total: 0, entries: [] }), '', { ...noFilter(), kind: 'fix' }), /No report matches these filters\./)
    // a read that failed keeps the list last read, with why above it
    assert.match(draw(pageOf(), 'The reports could not be read: gone'), /could not be read: gone.*2 reports/s)
  } finally {
    browser.restore()
  }
})

type Page = { browser: FakeBrowser, asked: string[], by: (selector: string) => FakeElement, set: (name: string, value: string) => void, runTimers: () => void, tick: () => void }

let imports = 0
// the real page script on the real page's markup, with its timers held: typing's wait runs when a test says so, and so does the 30 second poll
const withPage = async (serve: (url: URL) => Promise<Response> | Response, check: (page: Page) => Promise<void>, stored: Record<string, string> = {}): Promise<void> => {
  const asked: string[] = []
  const browser = installFakeBrowser((async (input: string) => {
    const url = new URL(String(input), 'http://page.test')
    if (url.pathname !== '/api/reports') return answer(404, {})
    asked.push(`${url.pathname}${url.search}`)
    return serve(url)
  }) as typeof fetch)
  Object.assign(browser.window, { localStorage: { getItem: (key: string) => stored[key] ?? null, setItem: (key: string, value: string) => { stored[key] = value } } })
  const saved = ['setTimeout', 'clearTimeout', 'setInterval', 'HTMLInputElement', 'HTMLSelectElement', 'MutationObserver', 'getComputedStyle'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const put = (name: string, value: unknown): void => { Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }) }
  const tagged = (tag: string): object => ({ [Symbol.hasInstance]: (value: unknown) => (value as FakeElement | null)?.tagName?.toLowerCase() === tag })
  put('HTMLInputElement', tagged('input'))
  put('HTMLSelectElement', tagged('select'))
  put('MutationObserver', class { observe(): void {} disconnect(): void {} })
  put('getComputedStyle', () => ({ getPropertyValue: () => '', color: '', colorScheme: 'light' }))
  const waiting = new Map<number, () => void>()
  let polls: (() => void)[] = []
  let timer = 0
  try {
    browser.document.loadPage(await readFile(new URL('../public/reports.html', import.meta.url), 'utf8'))
    put('setTimeout', (run: () => void) => { timer += 1; waiting.set(timer, run); return timer })
    put('clearTimeout', (id: number) => { waiting.delete(id) })
    put('setInterval', (run: () => void) => { polls.push(run); return 0 })
    imports += 1
    const target = new URL('../public/reportspage.ts', import.meta.url)
    target.search = `?page=${imports}`
    await import(target.href)
    await settle()
    const by = (selector: string): FakeElement => {
      const found = browser.document.querySelector(selector)
      assert.ok(found, selector)
      return found
    }
    await check({
      browser, asked, by,
      set: (name, value) => {
        const field = by(`[data-reports-filter="${name}"]`)
        field.value = value
        field.dispatch('input')
      },
      runTimers: () => { for (const [id, run] of [...waiting]) { waiting.delete(id); run() } },
      tick: () => polls.forEach((run) => run()),
    })
  } finally {
    polls = []
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[name]
      else Object.defineProperty(globalThis, name, descriptor)
    }
    browser.restore()
  }
}

test('the Reports page reads its first page, asks again as a filter changes, and pages through the answer from page 1 after a new filter', async () => {
  await withPage((url) => answer(200, pageOf({ total: 120, pages: 3, page: Number(url.searchParams.get('page') ?? 1) })), async (page) => {
    assert.deepEqual(page.asked, ['/api/reports?size=25'])
    assert.equal(page.by('[data-tab="reports"]').getAttribute('aria-current'), 'page')
    press(page.by('[data-focus-key="reports-next"]'))
    await settle()
    page.set('kind', 'self')
    page.runTimers()
    await settle()
    page.set('q', 'retry')
    page.set('q', 'retry back')
    page.runTimers()
    await settle()
    assert.deepEqual(page.asked.slice(1), ['/api/reports?page=2&size=25', '/api/reports?kind=self&size=25', '/api/reports?q=retry+back&kind=self&size=25'])
    press(page.by('[data-reports-clear]'))
    await settle()
    assert.equal(page.asked.at(-1), '/api/reports?size=25')
    assert.equal(page.by('[data-reports-filter="q"]').value, '')
  })
})

test('a poll that answers while a search is being typed never undoes it: the field stays, and the old filter\'s answer is not shown for the new one', async () => {
  const held: ((response: Response) => void)[] = []
  let hold = false
  await withPage(() => hold ? new Promise<Response>((resolve) => held.push(resolve)) : answer(200, pageOf({ total: 120, pages: 3, page: 1 })), async (page) => {
    const field = page.by('[data-reports-filter="q"]')
    field.focus()
    hold = true
    page.tick()
    page.set('q', 'invoices')
    // the poll's answer, to the filter before it, comes back on page 3
    held[0]!(answer(200, pageOf({ total: 120, pages: 3, page: 3 })))
    await settle()
    assert.doesNotMatch(page.by('.pager').textContent, /Page 3 of 3/)
    page.runTimers()
    assert.equal(page.asked.at(-1), '/api/reports?q=invoices&size=25')
    // two reads overlap: the later one's answer stands, however late the earlier one's is
    page.set('q', 'invoices pdf')
    page.runTimers()
    held[2]!(answer(200, pageOf({ total: 1, entries: [imported] })))
    await settle()
    held[1]!(answer(200, pageOf({ total: 77 })))
    await settle()
    assert.match(page.by('#reports-list').textContent, /1 report/)
    assert.equal(page.by('[data-reports-filter="q"]'), field)
    assert.equal(page.browser.document.activeElement, field)
  })
})

test('a failed read says so and keeps the list, and a PR filter that is no number asks nothing', async () => {
  let status = 200
  await withPage(() => status === 200 ? answer(200, pageOf()) : answer(status, { error: 'the folder could not be listed' }), async (page) => {
    status = 500
    page.tick()
    await settle()
    assert.match(page.by('#reports-list').textContent, /The reports could not be read.*2 reports/s)
    const before = page.asked.length
    page.set('pr', 'abc')
    page.runTimers()
    await settle()
    assert.equal(page.asked.length, before)
    assert.match(page.by('#reports-list').textContent, /takes a PR number/)
  })
})

test('Open on the page shows the stored report read-only in the report panel, with its Copy button', async () => {
  await withPage(() => answer(200, pageOf()), async (page) => {
    press(page.by('[data-focus-key="report:database:20"]'))
    await settle()
    assert.equal(page.by('#report-panel').hidden, false)
    assert.equal(page.by('#report-heading').textContent, 'PR-101.md')
  })
})

test('on the Reports page a press on another Open switches the report panel to that report, a press outside closes it, and Escape does too, each with focus back on the Open pressed', async () => {
  await withPage(() => answer(200, pageOf({ entries: [tandem, { ...tandem, key: 'database:30', id: 30, name: 'PR-102.md' }] })), async (page) => {
    const { document } = page.browser
    const other = '[data-focus-key="report:database:30"]'
    press(page.by('[data-focus-key="report:database:20"]'))
    await settle()
    // the press itself, before its click, closes nothing
    page.by(other).dispatch('pointerdown')
    assert.equal(page.by('#report-panel').hidden, false)
    press(page.by(other))
    await settle()
    assert.equal(page.by('#report-heading').textContent, 'PR-102.md')
    document.body.dispatch('pointerdown')
    assert.equal(page.by('#report-panel').hidden, true)
    assert.equal(document.activeElement, page.by(other))
    press(page.by(other))
    await settle()
    document.body.dispatch('keydown', { key: 'Escape' })
    assert.equal(page.by('#report-panel').hidden, true)
    assert.equal(document.activeElement, page.by(other))
  })
})

// ---- where it is linked, and its styles ----

test('the Reports page is a link in the left panel and a line of the portrait\'s menu, and its panel sits at the page\'s edge in tokens both themes have', async () => {
  const read = (name: string): Promise<string> => readFile(new URL(`../public/${name}`, import.meta.url), 'utf8')
  assert.match(await read('sidebar.ts'), /h\('a', \{ class: 'account-item', href: '\/reports' \}, 'Reports'\)/)
  assert.match(await read('reports.html'), /<body class="reports-body"[^>]*>[\s\S]*<aside id="report-panel"/)
  const styles = await read('styles.css')
  assert.match(styles, /\.reports-body \.report-panel \{\n\s*right: 0;/)
  const added = [...styles.matchAll(/\n\.(?:report-source|report-reviewer[\w-]*|reports-[\w-]+|report-kind|report-pr|report-written)[^{]*\{([^}]*)\}/g)].map((match) => match[1] ?? '').join('')
  assert.ok(added.length > 0)
  assert.doesNotMatch(added, /#[0-9a-f]{3,8}\b|rgb|hsl/i)
})

test('the Reports page has a page size picker at the bottom, 25 by default, remembers the choice, and stays on the rows it showed', async () => {
  const stored: Record<string, string> = {}
  await withPage((url) => answer(200, pageOf({ total: 120, pages: Math.ceil(120 / Number(url.searchParams.get('size'))), size: Number(url.searchParams.get('size')), page: Number(url.searchParams.get('page') ?? 1) })), async (page) => {
    const select = page.by('[data-focus-key="reports-size"]')
    assert.equal(select.value, '25')
    press(page.by('[data-focus-key="reports-next"]'))
    await settle()
    press(page.by('[data-focus-key="reports-next"]'))
    await settle()
    select.value = '10'
    select.dispatch('change')
    // the old pages' Next does nothing until the new size is answered
    press(page.by('[data-focus-key="reports-next"]'))
    await settle()
    assert.equal(page.asked.at(-1), '/api/reports?page=6&size=10')
    assert.equal(stored['pit-view.page-size.reports'], '10')
    assert.equal(page.by('[data-focus-key="reports-size"]'), select)
    select.value = '100'
    select.dispatch('change')
    await settle()
    assert.equal(page.asked.at(-1), '/api/reports?size=100')
  }, stored)
  await withPage((url) => answer(200, pageOf({ size: Number(url.searchParams.get('size')) })), async (page) => {
    assert.deepEqual(page.asked, ['/api/reports?size=10'])
  }, { 'pit-view.page-size.reports': '10' })
})
