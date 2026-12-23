// test/ui-sessions.test.ts
// the Sessions tab and the session lines on the fake document (section 14 of DESIGN.md, The Sessions tab and session lines): the tab's rows with their PR, work item, last line, and resume command, its filters, its pager, and the real public/sessionspage.ts with the address it keeps, its search, and its overlapping reads; a Board card's owning session line; a work item page's Sessions panel; the PR drawer's Session section from GET /api/sessions?pr=<number>; and Copy. Every session is invented, and this is the fake document, not a browser
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { isUnlinked } from '../src/sessionlines.ts'
import type { OwningSession, SessionListing, SessionListPage } from '../src/sessionlines.ts'
import type { WorkItemDetail, WorkItemView } from '../src/work.ts'
import { boardPage } from '../public/boardview.ts'
import { createDrawer } from '../public/drawer.ts'
import { copyFromClick, focusedKey, latestReads, refocus } from '../public/sessionline.ts'
import { addressFilter, countText, filterBar, filterProblem, isUnlinkedSession, noFilter, sessionsAddress, sessionsList, sessionsRoute } from '../public/sessionsview.ts'
import { workItemPage } from '../public/workview.ts'
import { defaultConfig } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell } from '../src/launcher.ts'
import type { AgentCell } from '../public/agent.ts'
import { installFakeBrowser, press, tick } from './fake-dom.ts'
import type { FakeBrowser, FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { openPage1, openPage2 } from './helpers.ts'

const now = Date.parse('2026-11-15T12:00:00.000Z')
const repo = 'example/orbit'

const listing = (key: string, over: Partial<SessionListing> = {}): SessionListing => ({
  key, provider: 'claude', sessionId: key.split(':')[1] ?? key, origin: 'discovered', entrypoint: 'claude-desktop', cwd: '~/dev/orbit', branch: null, title: null, prNumbers: [], prVia: null, parentKey: null, runId: null,
  firstAt: null, lastAt: '2026-11-15T11:00:00.000Z', file: null, startedIn: 'Desktop app', resume: `cd ~/dev/orbit && claude --resume ${key.split(':')[1] ?? key} --fork-session`, workItem: null, lastLine: null, ...over,
})

const sessions: SessionListing[] = [
  listing('claude:invented-builder', { title: 'Invented crane retries', branch: 'fix/crane-retry', prNumbers: [101], prVia: 'branch', workItem: { id: 1301, title: 'Invented crane retries', ticketKey: 'ORB-301', stage: 'waitingOnReview', stageLabel: 'Waiting on review' }, lastLine: { text: 'Pushed the invented retry fix.', at: '2026-11-15T11:58:00.000Z' } }),
  listing('codex:invented-exec', { provider: 'codex', entrypoint: 'codex_exec', startedIn: 'Pit View', origin: 'pitview', branch: 'feat/invented', prNumbers: [104, 105], resume: 'cd ~/agents/worktrees/run-9 && codex resume invented-exec', lastAt: '2026-11-14T12:00:00.000Z', lastLine: { text: 'Invented tests pass.', at: null } }),
  listing('claude:invented-standup', { title: 'Invented standup summary', branch: 'main', startedIn: 'Claude Code', lastAt: '2026-11-13T12:00:00.000Z', lastLine: { text: 'Invented summary sent.', at: null } }),
  listing('hermes:invented-order', { provider: 'hermes', startedIn: 'Hermes desktop', title: null, resume: 'cd ~/dev/orbit && hermes chat --resume invented-order', lastAt: null }),
]
const answer: SessionListPage = { repo, scannedAt: '2026-11-15T12:00:00.000Z', total: 4, page: 1, pages: 1, size: 50, sessions }

const rowsOf = (root: FakeElement): FakeElement[] => root.querySelectorAll('tr[data-session]')

test('the Sessions tab lists each session with its provider, where it started, its title and last line, branch, PRs, work item, last activity, and resume command with Copy', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    root.append(...sessionsList(answer, '', noFilter(), now) as unknown as FakeElement[])
    const rows = rowsOf(root)
    assert.deepEqual(rows.map((row) => row.getAttribute('data-session')), sessions.map((session) => session.key))
    const cells = (row: FakeElement): string[] => row.querySelectorAll('td').map((cell) => cell.textContent)
    const builder = cells(rows[0]!)
    assert.deepEqual(builder.slice(0, 2), ['Claude', 'Desktop app'])
    assert.equal(builder[2], 'Invented crane retriesPushed the invented retry fix.')
    assert.deepEqual(builder.slice(3, 7), ['fix/crane-retry', '#101', '#1301 ORB-301 Waiting on review', '1h'])
    // the PR links to GitHub in a new tab, and the work item to its page
    assert.equal(rows[0]!.querySelectorAll('a')[0]!.getAttribute('href'), 'https://github.com/example/orbit/pull/101')
    assert.ok(rows[0]!.querySelectorAll('a').some((link) => link.getAttribute('href') === '/work/1301'))
    // the resume command is shown and carried by its Copy button
    const copy = rows[0]!.querySelector('[data-copy-command]')!
    assert.equal(copy.getAttribute('data-copy-command'), 'cd ~/dev/orbit && claude --resume invented-builder --fork-session')
    assert.equal(rows[0]!.querySelector('code')!.textContent, 'cd ~/dev/orbit && claude --resume invented-builder --fork-session')
    // several PRs; a session with PRs and no work item reads none, not unlinked
    assert.equal(cells(rows[1]!)[4], '#104, #105')
    assert.equal(cells(rows[1]!)[5], 'none')
    assert.equal(rows[1]!.querySelector('[data-unlinked-session]'), null)
    // an unlinked session says so; one with no title shows its id, no message yet, and an unknown last activity
    assert.ok(rows[2]!.querySelector('[data-unlinked-session]'))
    assert.deepEqual(cells(rows[3]!).slice(0, 3), ['Hermes', 'Hermes desktop', 'invented-orderNo message yet.'])
    assert.equal(cells(rows[3]!)[6], 'unknown')
    assert.match(root.textContent, /4 sessions/)
  } finally {
    browser.restore()
  }
})

test('the route and the address carry only the filters set, the address reads back as written, and a number that is none is said, not asked', () => {
  assert.equal(sessionsRoute(noFilter(), 1), '/api/sessions?days=14&page=1')
  const filter = { ...noFilter(), q: ' retry & back ', provider: 'codex', origin: 'pitview', pr: '#101', work: '#1301', unlinked: 'true' }
  assert.equal(sessionsRoute(filter, 3), '/api/sessions?days=14&q=retry+%26+back&provider=codex&origin=pitview&pr=101&work=1301&unlinked=true&page=3')
  assert.equal(sessionsAddress(noFilter(), 1), '/sessions')
  assert.equal(sessionsAddress(filter, 3), '/sessions?q=retry+%26+back&provider=codex&origin=pitview&pr=101&work=1301&unlinked=true&page=3')
  assert.deepEqual(addressFilter('?q=retry+%26+back&provider=codex&origin=pitview&pr=101&work=1301&unlinked=true&page=3'), { filter: { q: 'retry & back', provider: 'codex', origin: 'pitview', pr: '101', work: '1301', unlinked: 'true' }, page: 3 })
  assert.deepEqual(addressFilter(''), { filter: noFilter(), page: 1 })
  // an address written by hand: a choice that is none of the filter's, and a page that is no page, are left out
  assert.deepEqual(addressFilter('?provider=agy&origin=x&unlinked=false&page=0&other=1'), { filter: noFilter(), page: 1 })
  assert.equal(addressFilter('?page=9999999').page, 1)
  assert.deepEqual([filterProblem(noFilter()), filterProblem(filter)], [null, null])
  assert.match(filterProblem({ ...noFilter(), pr: 'abc' }) ?? '', /takes a PR number/)
  assert.match(filterProblem({ ...noFilter(), work: 'ORB-301' }) ?? '', /takes a work item's number/)
})

test('the filter bar offers the search, the provider, who started it, a PR, a work item, and Unlinked only, each as the filter holds it', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const bar = filterBar({ ...noFilter(), q: 'retry', provider: 'hermes', unlinked: 'true' }) as unknown as FakeElement
    const field = (name: string): FakeElement => bar.querySelector(`[data-sessions-filter="${name}"]`)!
    assert.deepEqual([field('q').value, field('provider').value, field('origin').value, field('pr').value, field('work').value, field('unlinked').checked], ['retry', 'hermes', '', '', '', true])
    assert.deepEqual(field('provider').querySelectorAll('option').map((option) => option.textContent), ['Every provider', 'Claude', 'Codex', 'Hermes'])
    assert.deepEqual(field('origin').querySelectorAll('option').map((option) => option.textContent), ['Started by anything', 'Started by Pit View', 'Found on disk'])
    assert.ok(bar.querySelector('[data-sessions-clear]'))
  } finally {
    browser.restore()
  }
})

test('the list says which sessions are shown of how many, pages with Previous and Next, and says why it is empty or could not be read', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    for (const session of sessions) assert.equal(isUnlinkedSession(session), isUnlinked(session), session.key)
    assert.deepEqual([countText({ ...answer, total: 0, sessions: [] }), countText({ ...answer, total: 1, sessions: sessions.slice(0, 1) }), countText({ ...answer, total: 104, page: 3, pages: 3 })], ['No sessions', '1 session', '101 to 104 of 104 sessions'])
    const root = browser.document.createElement('main')
    const draw = (page: SessionListPage | null, problem = '', filter = noFilter()): string => {
      root.replaceChildren(...sessionsList(page, problem, filter, now) as unknown as FakeElement[])
      return root.textContent
    }
    draw(answer)
    assert.equal(root.querySelector('[data-sessions-page]'), null, 'one page has no pager')
    const buttons = (page: number): unknown[] => {
      assert.match(draw({ ...answer, total: 120, page, pages: 3 }), new RegExp(`Page ${page} of 3`))
      return root.querySelectorAll('[data-sessions-page]').map((button) => [button.textContent, button.getAttribute('data-sessions-page'), button.getAttribute('disabled') !== null])
    }
    assert.deepEqual(buttons(1), [['Previous', '0', true], ['Next', '2', false]])
    assert.deepEqual(buttons(2), [['Previous', '1', false], ['Next', '3', false]])
    assert.deepEqual(buttons(3), [['Previous', '2', false], ['Next', '4', true]])
    assert.match(draw(null), /Loading the sessions/)
    assert.match(draw({ ...answer, total: 0, sessions: [] }), /No session in the last 14 days\./)
    assert.match(draw({ ...answer, total: 0, sessions: [] }, '', { ...noFilter(), unlinked: 'true' }), /No session of the last 14 days matches these filters\./)
    // a read that failed keeps the list last read, with why above it
    assert.match(draw(answer, 'The sessions could not be read: gone'), /could not be read: gone.*4 sessions/s)
  } finally {
    browser.restore()
  }
})

const owner: OwningSession = { key: 'claude:invented-builder', provider: 'claude', title: 'Invented crane retries', startedIn: 'Desktop app', lastAt: '2026-11-15T11:00:00.000Z', lastLine: { text: 'Pushed the invented retry fix.', at: '2026-11-15T11:58:00.000Z' } }

const item = (over: Partial<WorkItemView> = {}): WorkItemView => ({
  id: 1301, title: 'Invented crane retries', ticketKey: 'ORB-301', ticketStatus: null, status: 'open', kind: 'work', parentId: null, ready: true, blockers: [], stage: 'waitingOnReview', stageLabel: 'Waiting on review', lane: 'waitingOnReview',
  reason: '#101 is open and waiting for review.', action: { kind: 'open' }, prs: [{ linkId: 11, number: 101, title: null, url: null, state: 'open', origin: 'auto' }], links: [], updatedAt: null, fetchedAt: null, ...over,
})

test('a Board card shows its owning session\'s last line and age, and a card with no session shows none', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    const list = { dispatch: { state: 'ok', url: null, project: null, error: null, lastAttemptAt: null, lastSuccessAt: null } as const, note: null, items: [item({ session: owner }), item({ id: 1302, session: null })], unlinked: [] }
    root.append(...boardPage(list, { verify: null, doneOpen: false }, now) as unknown as FakeElement[])
    const line = root.querySelector('[data-work="1301"] [data-session-line]')!
    assert.equal(line.textContent, 'Claude Pushed the invented retry fix. · 2m')
    assert.equal(line.getAttribute('title'), 'Invented crane retries · Desktop app')
    assert.equal(root.querySelector('[data-work="1302"] [data-session-line]'), null)
  } finally {
    browser.restore()
  }
})

test('a work item\'s Sessions panel shows the owning session\'s line, each session on the item with its resume command, and the branches and handoffs', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const detail: WorkItemDetail = { ...item({ session: owner, links: [
      { id: 21, kind: 'session', ref: 'claude:invented-builder', origin: 'manual', actor: 'pit-view', createdAt: null, removedAt: null },
      { id: 22, kind: 'session', ref: 'claude:invented-unfound', origin: 'manual', actor: 'pit-view', createdAt: null, removedAt: null },
      { id: 23, kind: 'branch', ref: 'fix/crane-retry', origin: 'auto', actor: null, createdAt: null, removedAt: null },
    ] }), removedLinks: [] }
    const page = (state: Parameters<typeof workItemPage>[0]['sessions']): FakeElement => {
      const root = browser.document.createElement('main')
      root.append(...workItemPage({ item: detail, task: { state: 'loading' }, repo, nowMs: now, attachError: '', busyItems: new Set(), sessions: state }) as unknown as FakeElement[])
      return root.querySelector('[data-panel="sessions"]')!
    }
    const panel = page({ state: 'ok', sessions: [sessions[0]!] })
    assert.equal(panel.querySelector('p[data-session-line]')!.textContent, 'Claude Pushed the invented retry fix. · 2m')
    const entries = panel.querySelectorAll('li[data-session]')
    assert.deepEqual(entries.map((entry) => entry.getAttribute('data-session')), ['claude:invented-builder'])
    assert.match(entries[0]!.textContent, /Claude Invented crane retries · Desktop app · 1h/)
    assert.match(entries[0]!.textContent, /Pushed the invented retry fix\./)
    assert.equal(entries[0]!.querySelector('[data-copy-command]')!.getAttribute('data-copy-command'), 'cd ~/dev/orbit && claude --resume invented-builder --fork-session')
    // the branch, and the hand-linked session the scanners have not found, stay as refs; the found one is not repeated
    assert.match(panel.textContent, /Branch fix\/crane-retry/)
    assert.match(panel.textContent, /Session claude:invented-unfound/)
    assert.doesNotMatch(panel.textContent, /Session claude:invented-builder/)
    assert.match(page({ state: 'loading' }).textContent, /Reading the sessions…/)
    assert.match(page({ state: 'failed', error: 'invented reason' }).textContent, /The sessions could not be read: invented reason/)
    assert.match(page({ state: 'ok', sessions: [] }).textContent, /No session is on this item\./)
  } finally {
    browser.restore()
  }
})

const answerOf = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

// an open row of the fixture PR, with the cell the server builds for it
const openRowOf = async (number: number): Promise<OpenRow> => {
  const nodes = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  const pr = nodes.find((node) => node.number === number) as RawOpenPr
  const agent = agentCell(pr, { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }, undefined, undefined) as unknown as AgentCell
  return { number, section: 'others', url: `https://example.test/owner/name/pull/${number}`, title: 'feat: an invented change', author: { login: 'sam-tran', alias: 'Sam' }, headRef: 'feat/x', baseRef: 'main', primaryBase: true, headOid: 'abc1234', headSha: 'abc1234', merge: { state: 'needsReview', label: 'Needs review' }, issues: [], agent } as unknown as OpenRow
}

const drawerWith = async (sessionsFor: (number: number) => SessionListing[] | null, number: number): Promise<{ root: FakeElement, asked: string[], restore: () => void }> => {
  const row = await openRowOf(number)
  const asked: string[] = []
  const fake = installFakeBrowser((async (input: string) => {
    const url = String(input)
    asked.push(url)
    const match = /^\/api\/sessions\?pr=(\d+)$/.exec(url)
    if (match !== null) {
      const found = sessionsFor(Number(match[1]))
      return found === null ? answerOf(503, { error: 'invented: the work store cannot be opened' }) : answerOf(200, { repo, scannedAt: null, sessions: found })
    }
    return answerOf(200, [])
  }) as typeof fetch)
  const root = fake.document.createElement('aside')
  fake.document.body.appendChild(root)
  const drawer = createDrawer({
    root: root as unknown as HTMLElement,
    token: 'token-1',
    nowMs: () => now,
    rowOf: (n) => n === number ? row : undefined,
    repo: () => repo,
    viewer: () => 'viewer',
    say: () => undefined,
    reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
    sweepLink: () => null,
    openSweep: () => undefined,
  })
  drawer.open(number, { key: `agent:${number}`, number })
  await settle()
  return { root, asked, restore: fake.restore }
}

test('a PR with a linked session shows that session\'s last line and age in its drawer; a PR with none, or a failed read, shows no Session section', async () => {
  const linked = await drawerWith((number) => number === 113 ? [sessions[0]!, listing('claude:invented-older', { prNumbers: [113], lastAt: '2026-11-10T12:00:00.000Z', lastLine: { text: 'Invented older line.', at: null } })] : [], 113)
  try {
    assert.ok(linked.asked.includes('/api/sessions?pr=113'), linked.asked.join(' '))
    const line = linked.root.querySelector('[data-session-line]')!
    assert.equal(line.getAttribute('data-session-line'), 'claude:invented-builder')
    assert.equal(line.textContent, 'Claude Pushed the invented retry fix. · 2m')
    assert.match(linked.root.textContent, /Session/)
    assert.doesNotMatch(linked.root.textContent, /Invented older line/)
  } finally {
    linked.restore()
  }
  const none = await drawerWith(() => [], 113)
  try {
    assert.equal(none.root.querySelector('[data-session-line]'), null)
    assert.equal(none.root.querySelector('#drawer-owner'), null)
  } finally {
    none.restore()
  }
  const failed = await drawerWith(() => null, 113)
  try {
    assert.equal(failed.root.querySelector('[data-session-line]'), null)
  } finally {
    failed.restore()
  }
})

test('of reads that overlap, only the newest begun is shown, whichever ends first', () => {
  const reads = latestReads()
  const older = reads.begin()
  const newer = reads.begin()
  assert.deepEqual([older(), newer()], [false, true])
  const newest = reads.begin()
  assert.deepEqual([newer(), newest()], [false, true])
})

test('a redraw of the tab gives focus back to the control that had it, by its focus key, and leaves it alone when that control is gone', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    browser.document.body.appendChild(root)
    const draw = (shown: SessionListing[]): void => {
      const key = focusedKey(root as unknown as Element, browser.document.activeElement as unknown as Element | null)
      root.replaceChildren(...sessionsList({ ...answer, total: 120, page: 2, pages: 3, sessions: shown }, '', noFilter(), now) as unknown as FakeElement[])
      refocus(root as unknown as Element, key)
    }
    draw(sessions)
    // every control a person can reach in a row carries a key of its own
    const keys = root.querySelectorAll('[data-focus-key]').map((element) => element.getAttribute('data-focus-key'))
    assert.equal(new Set(keys).size, keys.length)
    assert.ok(keys.includes('copy:codex:invented-exec') && keys.includes('pr:codex:invented-exec:105') && keys.includes('work:claude:invented-builder') && keys.includes('sessions-next'))
    for (const key of ['copy:codex:invented-exec', 'pr:codex:invented-exec:105', 'work:claude:invented-builder', 'sessions-next']) {
      root.querySelectorAll('[data-focus-key]').find((element) => element.getAttribute('data-focus-key') === key)!.focus()
      const before = browser.document.activeElement
      draw(sessions)
      assert.notEqual(browser.document.activeElement, before, 'the redraw made new elements')
      assert.equal(browser.document.activeElement?.getAttribute('data-focus-key'), key)
    }
    // the session gone: nothing is focused in its place
    root.querySelectorAll('[data-focus-key]').find((element) => element.getAttribute('data-focus-key') === 'copy:codex:invented-exec')!.focus()
    draw(sessions.filter((session) => session.key !== 'codex:invented-exec'))
    assert.notEqual(browser.document.activeElement?.getAttribute('data-focus-key'), 'copy:codex:invented-exec')
  } finally {
    browser.restore()
  }
})

test('Copy puts the resume command on the clipboard and says so; a press elsewhere is not taken', async () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  const written: string[] = []
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: (text: string) => Promise.resolve(void written.push(text)) } } })
  try {
    const root = browser.document.createElement('main')
    root.append(...sessionsList(answer, '', noFilter(), now) as unknown as FakeElement[])
    const said: string[] = []
    const copy = root.querySelector('[data-copy-command]')!
    assert.equal(copyFromClick(copy as unknown as Element, (text) => said.push(text)), true)
    await settle()
    assert.deepEqual(written, ['cd ~/dev/orbit && claude --resume invented-builder --fork-session'])
    assert.deepEqual(said, ['Resume command copied'])
    assert.equal(copyFromClick(root.querySelector('table') as unknown as Element, (text) => said.push(text)), false)
  } finally {
    if (before === undefined) delete (globalThis as Record<string, unknown>).navigator
    else Object.defineProperty(globalThis, 'navigator', before)
    browser.restore()
  }
})

// ---- the page's own script ----

type Page = { browser: FakeBrowser, asked: string[], address: () => string, by: (selector: string) => FakeElement, set: (name: string, value: string) => void, runTimers: () => void, poll: () => void }

const respond = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
let imports = 0

// the real page script on the real page's markup, opened at an address, with its timers held: typing's wait runs when a test says so, and so does the 30 second poll
const withPage = async (search: string, serve: (url: URL) => Promise<Response> | Response, check: (page: Page) => Promise<void>): Promise<void> => {
  const asked: string[] = []
  const browser = installFakeBrowser((async (input: string) => {
    const url = new URL(String(input), 'http://page.test')
    if (url.pathname !== '/api/sessions') return respond(404, {})
    asked.push(url.search)
    return serve(url)
  }) as typeof fetch)
  browser.window.location.pathname = '/sessions'
  browser.window.location.search = search
  const saved = ['setTimeout', 'clearTimeout', 'setInterval', 'HTMLInputElement', 'HTMLSelectElement', 'MutationObserver', 'getComputedStyle'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const put = (name: string, value: unknown): void => { Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }) }
  const tagged = (tag: string): object => ({ [Symbol.hasInstance]: (value: unknown) => (value as FakeElement | null)?.tagName?.toLowerCase() === tag })
  put('HTMLInputElement', tagged('input'))
  put('HTMLSelectElement', tagged('select'))
  put('MutationObserver', class { observe(): void {} disconnect(): void {} })
  put('getComputedStyle', () => ({ getPropertyValue: () => '', color: '', colorScheme: 'light' }))
  const waiting = new Map<number, () => void>()
  const polls: (() => void)[] = []
  let timer = 0
  try {
    browser.document.loadPage(await readFile(new URL('../public/sessions.html', import.meta.url), 'utf8'))
    put('setTimeout', (run: () => void) => { timer += 1; waiting.set(timer, run); return timer })
    put('clearTimeout', (id: number) => { waiting.delete(id) })
    put('setInterval', (run: () => void) => { polls.push(run); return 0 })
    imports += 1
    const target = new URL('../public/sessionspage.ts', import.meta.url)
    target.search = `?import=${imports}`
    await import(target.href)
    await settle()
    const by = (selector: string): FakeElement => {
      const found = browser.document.querySelector(selector)
      assert.ok(found, selector)
      return found
    }
    await check({
      browser, asked, by,
      address: () => `${browser.window.location.pathname}${browser.window.location.search}`,
      set: (name, value) => {
        const field = by(`[data-sessions-filter="${name}"]`)
        field.value = value
        field.dispatch('input')
      },
      runTimers: () => { for (const [id, run] of [...waiting]) { waiting.delete(id); run() } },
      poll: () => polls.forEach((run) => run()),
    })
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[name]
      else Object.defineProperty(globalThis, name, descriptor)
    }
    browser.restore()
  }
}

// 120 sessions in three pages, whatever is asked
const threePages = (url: URL): Response => respond(200, { ...answer, total: 120, pages: 3, page: Math.min(3, Number(url.searchParams.get('page') ?? 1)) })

test('the Sessions page asks for one page, keeps its page and filters in the address, and starts from page 1 on a changed filter', async () => {
  await withPage('', threePages, async (page) => {
    assert.equal(page.by('.sessions-window').textContent, 'Last 14 days')
    assert.deepEqual(page.asked, ['?days=14&page=1'])
    assert.equal(page.address(), '/sessions')
    press(page.by('[data-focus-key="sessions-next"]'))
    await settle()
    assert.deepEqual([page.asked.at(-1), page.address()], ['?days=14&page=2', '/sessions?page=2'])
    page.set('provider', 'codex')
    page.runTimers()
    await settle()
    assert.deepEqual([page.asked.at(-1), page.address()], ['?days=14&provider=codex&page=1', '/sessions?provider=codex'])
    press(page.by('[data-focus-key="sessions-next"]'))
    await settle()
    tick(page.by('[data-sessions-filter="unlinked"]'))
    page.runTimers()
    await settle()
    assert.deepEqual([page.asked.at(-1), page.address()], ['?days=14&provider=codex&unlinked=true&page=1', '/sessions?provider=codex&unlinked=true'])
    press(page.by('[data-focus-key="sessions-next"]'))
    await settle()
    press(page.by('[data-sessions-clear]'))
    await settle()
    assert.deepEqual([page.asked.at(-1), page.address()], ['?days=14&page=1', '/sessions'])
    assert.deepEqual([page.by('[data-sessions-filter="provider"]').value, page.by('[data-sessions-filter="unlinked"]').checked], ['', false])
  })
})

test('the page opens at the filters and page its address names, the 30 second read keeps both, and a page past the last becomes the last', async () => {
  await withPage('?q=retry&origin=pitview&page=2', threePages, async (page) => {
    assert.deepEqual(page.asked, ['?days=14&q=retry&origin=pitview&page=2'])
    assert.deepEqual([page.by('[data-sessions-filter="q"]').value, page.by('[data-sessions-filter="origin"]').value], ['retry', 'pitview'])
    page.poll()
    await settle()
    assert.equal(page.asked.at(-1), '?days=14&q=retry&origin=pitview&page=2')
    assert.equal(page.address(), '/sessions?q=retry&origin=pitview&page=2')
  })
  await withPage('?page=9', threePages, async (page) => {
    assert.deepEqual([page.asked, page.address()], [['?days=14&page=9'], '/sessions?page=3'])
    assert.match(page.by('#sessions-list').textContent, /Page 3 of 3/)
  })
})

test('a read that answers while a search is typed leaves the search box and its focus alone, and an answer to the filter before it is not shown', async () => {
  const held: ((response: Response) => void)[] = []
  let hold = false
  await withPage('', (url) => hold ? new Promise<Response>((resolve) => held.push(resolve)) : threePages(url), async (page) => {
    const field = page.by('[data-sessions-filter="q"]')
    field.focus()
    page.poll()
    await settle()
    assert.equal(page.browser.document.activeElement, field)
    hold = true
    page.poll()
    page.set('q', 'invented')
    // the poll's answer, to no search, comes back on page 3
    held[0]!(respond(200, { ...answer, total: 120, pages: 3, page: 3 }))
    await settle()
    assert.doesNotMatch(page.by('#sessions-list').textContent, /Page 3 of 3/)
    // one read for several keys, once the typing pauses
    const before = page.asked.length
    page.set('q', 'invented crane')
    page.runTimers()
    assert.deepEqual(page.asked.slice(before), ['?days=14&q=invented+crane&page=1'])
    held[1]!(respond(200, { ...answer, total: 1, sessions: sessions.slice(0, 1) }))
    await settle()
    assert.match(page.by('#sessions-list').textContent, /1 session/)
    assert.equal(page.by('[data-sessions-filter="q"]'), field)
    assert.equal(field.value, 'invented crane')
    assert.equal(page.browser.document.activeElement, field)
    assert.equal(page.address(), '/sessions?q=invented+crane')
  })
})

test('the pager of an answer to an older filter does nothing, so a changed filter is read from its first page', async () => {
  await withPage('', threePages, async (page) => {
    await settle()
    page.set('q', 'invented')
    const before = page.asked.length
    press(page.by('[data-focus-key="sessions-next"]'))
    await settle()
    assert.equal(page.asked.length, before)
    page.runTimers()
    await settle()
    assert.deepEqual(page.asked.slice(before), ['?days=14&q=invented&page=1'])
    press(page.by('[data-focus-key="sessions-next"]'))
    await settle()
    assert.equal(page.asked.at(-1), '?days=14&q=invented&page=2')
  })
})

test('Next on the way to the last page leaves focus on Previous, a failed read keeps the list, and a number that is none asks nothing', async () => {
  let status = 200
  await withPage('?page=2', (url) => status === 200 ? threePages(url) : respond(status, { error: 'the work store cannot be opened' }), async (page) => {
    page.by('[data-focus-key="sessions-next"]').focus()
    press(page.by('[data-focus-key="sessions-next"]'))
    await settle()
    assert.equal(page.browser.document.activeElement?.getAttribute('data-focus-key'), 'sessions-previous')
    status = 503
    page.poll()
    await settle()
    assert.match(page.by('#sessions-list').textContent, /The sessions could not be read: .*of 120 sessions/s)
    const before = page.asked.length
    page.set('pr', 'abc')
    page.runTimers()
    await settle()
    assert.equal(page.asked.length, before)
    assert.match(page.by('#sessions-list').textContent, /takes a PR number/)
  })
})

test('the styles lay out the pager and the filter bar\'s fields', async () => {
  const styles = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8')
  assert.match(styles, /\n\.sessions-pager \{\n\s*display: flex;/)
  for (const name of ['q', 'select', 'pr', 'work']) assert.match(styles, new RegExp(`\\.work-filters \\.sessions-${name} \\{`))
})
