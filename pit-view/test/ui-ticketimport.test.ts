// test/ui-ticketimport.test.ts
// Import CSV on the Tickets tab (section 16 of DESIGN.md, The CSV import), in the real public/ticketspage.ts on the fake document: the button and its file picker, a file dropped on the page, what an import did and each refusal in words, the mark on a ticket the latest import lacks, when the last import happened, and the viewer's name. Every key and name is invented, and this is the fake document, not a browser: no real drag, file picker, or layout is exercised
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { importedText, maxImportBytes } from '../public/ticketimport.ts'
import { sourceLine, ticketsPage } from '../public/ticketsview.ts'
import { maxImportBytes as serverLimit } from '../src/ticketimport.ts'
import type { ImportResult } from '../src/ticketimport.ts'
import type { TicketRow, TicketsAnswer } from '../src/tickets.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeBrowser, FakeElement } from './fake-dom.ts'

const now = Date.parse('2026-12-23T12:00:00.000Z')
const row = (key: string, over: Partial<TicketRow> = {}): TicketRow => ({
  key, summary: `Invented ${key}`, status: 'In Progress', statusCategory: 'indeterminate', assignee: 'Alex Example', parent: null, url: null, updated: '2026-12-22T09:00:00.000Z', fetchedAt: '2026-12-23T09:00:00.000Z', source: 'jira-csv',
  link: `https://tickets.example.test/browse/${key}`, mine: true, done: false, prs: [], workItems: [], flags: [], notInLatestImport: false, person: null, ...over,
})
const answer = (over: Partial<TicketsAnswer> = {}): TicketsAnswer => ({
  jira: { state: 'off', site: null, error: null, lastAttemptAt: null, lastSuccessAt: null, count: null, complete: null },
  snapshotAt: null, jiraReadAt: null, csv: { importedAt: '2026-12-23T09:00:00.000Z', tickets: 2 }, viewerName: 'Alex Example', viewerKnown: false, viewerMapped: false, csvAssignees: ['Alex Example', 'Pat Example'], workItems: 'known', tickets: [row('ABC-12'), row('ABC-13', { assignee: 'Pat Example', mine: false })], ...over,
})
const result = (over: Partial<ImportResult> = {}): ImportResult => ({ importedAt: '2026-12-23T12:00:00.000Z', tickets: 2, added: 2, updated: 0, kept: 0, missing: 0, undated: 0, ...over })

test('the source line says when the last import happened, whatever else was read', () => {
  const line = (over: Partial<TicketsAnswer>): string => sourceLine(answer(over), now).text
  assert.equal(line({}), 'From a CSV import, made 3h ago. Jira is not read directly until jira.json is made beside config.json.')
  assert.equal(line({ snapshotAt: '2026-12-23T10:00:00.000Z' }), 'From the intake snapshot, received 2h ago and a CSV import, made 3h ago. Jira is not read directly until jira.json is made beside config.json.')
  assert.equal(line({ snapshotAt: '2026-12-23T10:00:00.000Z', jiraReadAt: '2026-12-23T11:00:00.000Z' }), 'From Jira, read 1h ago; the intake snapshot, received 2h ago; and a CSV import, made 3h ago. Jira is not read directly until jira.json is made beside config.json.')
  const ok = { ...answer().jira, state: 'ok' as const, complete: true }
  assert.equal(line({ jira: ok, jiraReadAt: '2026-12-23T11:58:00.000Z' }), 'Read from Jira 2m ago, at each refresh. The last CSV import was made 3h ago.')
  assert.equal(line({ jira: ok, jiraReadAt: '2026-12-23T11:58:00.000Z', csv: null }), 'Read from Jira 2m ago, at each refresh.')
})

test('what an import did is said in words, each part only when there is something to say', () => {
  assert.equal(importedText(result()), 'Imported 2 tickets: 2 new.')
  assert.equal(importedText(result({ tickets: 1, added: 0, updated: 1 })), 'Imported 1 ticket: 1 updated.')
  assert.equal(importedText(result({ tickets: 9, added: 2, updated: 4, kept: 3, missing: 5, undated: 1 })), 'Imported 9 tickets: 2 new, 4 updated, and 3 kept because nothing shows the export to be newer. 5 tickets of earlier imports are not in this one, and are marked. 1 ticket has an Updated time that could not be read.')
  assert.equal(importedText(result({ missing: 1, undated: 2 })), 'Imported 2 tickets: 2 new. 1 ticket of an earlier import is not in this one, and is marked. 2 tickets have an Updated time that could not be read.')
  assert.equal(maxImportBytes, serverLimit)
})

test('a ticket the latest import lacks is marked, and the viewer\'s name is asked for only when an export needs it', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const draw = (over: Partial<TicketsAnswer>): FakeElement => {
      const root = browser.document.createElement('main')
      root.append(...ticketsPage(answer(over), { everyone: true }, now) as unknown as FakeElement[])
      return root
    }
    const marked = draw({ tickets: [row('ABC-12', { notInLatestImport: true }), row('ABC-13')] })
    assert.deepEqual(marked.querySelectorAll('[data-not-in-import]').map((mark) => [mark.closest('[data-ticket]')?.getAttribute('data-ticket'), mark.textContent]), [['ABC-12', 'Not in the latest import']])
    const picker = draw({ viewerName: null, tickets: [row('ABC-12'), row('ABC-13', { assignee: 'Pat Example' }), row('ABC-14'), row('ABC-15', { assignee: null }), row('ABC-16', { assignee: 'Someone Else', source: 'meeting' })] })
    assert.deepEqual(picker.querySelectorAll('[data-tickets-viewer] option').map((option) => option.textContent), ['Choose your name', 'Alex Example', 'Pat Example'])
    // every stored row is newer than the export's, so none of them names an assignee as the export does
    const newer = draw({ viewerName: null, tickets: [row('ABC-12', { assignee: 'viewer', source: 'meeting' }), row('ABC-13', { assignee: null, source: 'jira-api' })] })
    assert.deepEqual(newer.querySelectorAll('[data-tickets-viewer] option').map((option) => option.textContent), ['Choose your name', 'Alex Example', 'Pat Example'])
    assert.match(picker.textContent, /Choose your name to see your own tickets/)
    // the name chosen stays offered though no ticket names it now
    const chosen = draw({ viewerName: 'Sam Example' }).querySelector('[data-tickets-viewer]')!
    assert.equal(chosen.value, 'Sam Example')
    assert.ok(chosen.querySelectorAll('option').some((option) => option.textContent === 'Sam Example'))
    assert.equal(draw({ csv: null, viewerName: null }).querySelector('[data-tickets-viewer]'), null)
    assert.equal(draw({ viewerName: null, viewerKnown: true }).querySelector('[data-tickets-viewer]'), null)
    // the viewer's names in Settings answer it
    assert.equal(draw({ viewerName: null, viewerMapped: true }).querySelectorAll('[data-tickets-viewer]').length, 0)
  } finally {
    browser.restore()
  }
})

type Sent = { url: string, method: string, headers: Record<string, string>, body: unknown }
type Page = { browser: FakeBrowser, sent: Sent[], reads: () => number, by: (selector: string) => FakeElement, find: (selector: string) => FakeElement | null, choose: (...files: File[]) => void, drag: (type: string, init?: object) => boolean, tick: () => void }

const reply = (status: number, value: unknown): Response => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => { for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setImmediate(resolve)) }
const file = (name = 'export.csv', text = 'Issue key,Summary,Status\nABC-12,Invented,To Do\n'): File => new File([text], name)

let imports = 0
// the real page script on the real page's markup, with its poll held
const withPage = async (write: (sent: Sent) => Promise<Response> | Response, check: (page: Page) => Promise<void>, tickets: () => TicketsAnswer | null = answer): Promise<void> => {
  const sent: Sent[] = []
  let reads = 0
  const browser = installFakeBrowser((async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(String(input), 'http://page.test')
    if (init?.method !== undefined && init.method !== 'GET') {
      const one = { url: pathname, method: init.method, headers: init.headers as Record<string, string>, body: init.body }
      sent.push(one)
      return write(one)
    }
    if (pathname !== '/api/tickets') return reply(404, {})
    reads += 1
    const value = tickets()
    return value === null ? reply(503, { error: 'the work store is not open' }) : reply(200, value)
  }) as typeof fetch)
  const names = ['setInterval', 'HTMLInputElement', 'HTMLSelectElement', 'MutationObserver', 'getComputedStyle']
  const saved = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const put = (name: string, value: unknown): void => { Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }) }
  const tagged = (tag: string): object => ({ [Symbol.hasInstance]: (value: unknown) => (value as FakeElement | null)?.tagName?.toLowerCase() === tag })
  put('HTMLInputElement', tagged('input'))
  put('HTMLSelectElement', tagged('select'))
  put('MutationObserver', class { observe(): void {} disconnect(): void {} })
  put('getComputedStyle', () => ({ getPropertyValue: () => '', color: '', colorScheme: 'light' }))
  const polls: (() => void)[] = []
  try {
    browser.document.loadPage((await readFile(new URL('../public/tickets.html', import.meta.url), 'utf8')).replace('<head>', '<head>\n<meta id="token" name="pit-view-token" content="invented-page-token">'))
    put('setInterval', (run: () => void) => { polls.push(run); return 0 })
    imports += 1
    const target = new URL('../public/ticketspage.ts', import.meta.url)
    target.search = `?page=${imports}`
    await import(target.href)
    await settle()
    const find = (selector: string): FakeElement | null => browser.document.querySelector(selector)
    const by = (selector: string): FakeElement => {
      const found = find(selector)
      assert.ok(found, selector)
      return found
    }
    await check({
      browser, sent, by, find,
      reads: () => reads,
      choose: (...files) => {
        const input = by('#tickets-file') as FakeElement & { files: File[] }
        input.files = files
        input.dispatch('change')
      },
      drag: (type, init = {}) => by('#main').dispatch(type, { dataTransfer: { types: ['Files'], files: [], dropEffect: 'none' }, relatedTarget: null, ...init } as object),
      tick: () => polls.forEach((run) => run()),
    })
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[name]
      else Object.defineProperty(globalThis, name, descriptor)
    }
    browser.restore()
  }
}

test('Import CSV opens the file picker, sends the chosen file with the page\'s token, says what it did, and reads the tickets again', async () => {
  let release: (response: Response) => void = () => undefined
  await withPage(() => new Promise<Response>((resolve) => { release = resolve }), async (page) => {
    let opened = 0
    const input = page.by('#tickets-file') as FakeElement & { click: () => void }
    input.click = () => { opened += 1 }
    press(page.by('[data-tickets-import]'))
    assert.equal(opened, 1)
    const chosen = file()
    page.choose(chosen)
    assert.equal(input.value, '', 'cleared, so the same file can be chosen again')
    assert.deepEqual(page.sent, [{ url: '/api/tickets/import', method: 'POST', headers: { 'X-Pit-View-Token': 'invented-page-token', 'content-type': 'text/csv' }, body: chosen }])
    assert.deepEqual([page.by('[data-tickets-import]').disabled, page.by('[data-tickets-import]').textContent], [true, 'Importing…'])
    // a second file while one is on its way is not sent
    page.choose(file('other.csv'))
    assert.equal(page.sent.length, 1)
    const before = page.reads()
    release(reply(201, result()))
    await settle()
    assert.equal(page.reads(), before + 1)
    assert.equal(page.by('[data-import-note]').textContent, 'Imported 2 tickets: 2 new.')
    assert.equal(page.by('#agent-live').textContent, 'Imported 2 tickets: 2 new.')
    assert.equal(page.by('[data-tickets-import]').disabled, false)
  })
})

test('a file dropped anywhere on the page imports, the page shows it will take it, and the browser never opens it instead', async () => {
  await withPage(() => reply(201, result()), async (page) => {
    assert.equal(page.drag('dragover'), true)
    assert.equal(page.by('body').getAttribute('data-drop'), '')
    // over a child of the page the mark stays, and out of the window it goes
    page.drag('dragleave', { relatedTarget: page.by('#main') })
    assert.equal(page.by('body').getAttribute('data-drop'), '')
    page.drag('dragleave')
    assert.equal(page.by('body').getAttribute('data-drop'), null)
    page.drag('dragover')
    const dropped = file()
    assert.equal(page.drag('drop', { dataTransfer: { types: ['Files'], files: [dropped] } }), true)
    assert.equal(page.by('body').getAttribute('data-drop'), null)
    await settle()
    assert.deepEqual(page.sent.map((one) => one.body), [dropped])
    // a drag of text or a link is the browser's own
    assert.equal(page.drag('dragover', { dataTransfer: { types: ['text/plain'], files: [] } }), false)
    assert.equal(page.drag('drop', { dataTransfer: { types: ['text/plain'], files: [] } }), false)
    assert.equal(page.sent.length, 1)
  })
})

test('a file that cannot be imported is said so without being sent, and the server\'s refusal is shown in its words', async () => {
  await withPage(() => reply(400, { error: 'the file has no Status column' }), async (page) => {
    const error = (): string => page.by('[data-import-error]').textContent
    page.choose(file(), file('two.csv'))
    assert.equal(error(), 'Import one file at a time.')
    page.choose(file('notes.txt'))
    assert.equal(error(), 'notes.txt is not a CSV file. Export the tickets from Jira as CSV.')
    page.choose(Object.defineProperty(file(), 'size', { value: maxImportBytes + 1 }))
    assert.equal(error(), 'export.csv is larger than 16 MB, the most an import takes.')
    page.choose()
    assert.equal(page.sent.length, 0)
    page.choose(file('EXPORT.CSV'))
    await settle()
    assert.equal(page.sent.length, 1)
    assert.equal(error(), 'Nothing was imported: the file has no Status column')
    assert.equal(page.by('[data-import-error]').getAttribute('role'), 'alert')
    // it stays through a poll, and goes with the next import
    page.tick()
    await settle()
    assert.equal(error(), 'Nothing was imported: the file has no Status column')
  })
})

test('the button is there, and an outcome is shown, when the tickets themselves cannot be read', async () => {
  await withPage(() => reply(503, { error: 'the work store is not open' }), async (page) => {
    page.choose(file())
    await settle()
    assert.match(page.by('[data-import-error]').textContent, /the work store is not open/)
    assert.equal(page.by('[data-tickets-import]').disabled, false)
  }, () => null)
})

test('choosing your name sends it and reads the tickets again; a refusal is shown, and a poll does not redraw the list while it is being chosen from', async () => {
  let status = 200
  await withPage(() => status === 200 ? reply(200, { name: 'Pat Example' }) : reply(status, { error: 'refused in words' }), async (page) => {
    const select = page.by('[data-tickets-viewer]')
    assert.equal(select.value, 'Alex Example')
    select.focus()
    select.dispatch('mousedown')
    const before = page.reads()
    page.tick()
    await settle()
    assert.equal(page.reads(), before)
    select.value = 'Pat Example'
    select.dispatch('change')
    await settle()
    assert.deepEqual(page.sent.map((one) => [one.url, one.headers['X-Pit-View-Token'], one.body]), [['/api/tickets/viewer', 'invented-page-token', '{"name":"Pat Example"}']])
    assert.equal(page.reads(), before + 1)
    const again = page.by('[data-tickets-viewer]')
    // the choice made, the list keeps its focus and the polls go on
    assert.equal(page.browser.document.activeElement, again)
    page.tick()
    await settle()
    assert.equal(page.reads(), before + 2)
    const last = page.by('[data-tickets-viewer]')
    last.value = ''
    status = 400
    last.dispatch('change')
    await settle()
    assert.equal(page.sent.at(-1)?.body, '{"name":null}')
    assert.match(page.by('[data-import-error]').textContent, /refused in words/)
  })
})

test('a file held over the page outlines it, in the color focus has in both themes', async () => {
  const css = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8')
  assert.match(css, /\[data-drop\] \.tickets-page \{[^}]*outline: 2px dashed var\(--focus\)/)
  assert.match(await readFile(new URL('../public/tickets.html', import.meta.url), 'utf8'), /<main id="main" class="work-page tickets-page">/)
})
