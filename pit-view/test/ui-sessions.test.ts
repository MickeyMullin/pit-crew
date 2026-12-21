// test/ui-sessions.test.ts
// the Sessions tab and the session lines on the fake document (section 14 of DESIGN.md, The Sessions tab and session lines): the tab's rows with their PR, work item, last line, and resume command, and its Unlinked only filter; a Board card's owning session line; a work item page's Sessions panel; the PR drawer's Session section from GET /api/sessions?pr=<number>; and Copy. Every session is invented, and this is the fake document, not a browser
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isUnlinked } from '../src/sessionlines.ts'
import type { OwningSession, SessionListing } from '../src/sessionlines.ts'
import type { WorkItemDetail, WorkItemView } from '../src/work.ts'
import { boardPage } from '../public/boardview.ts'
import { createDrawer } from '../public/drawer.ts'
import { copyFromClick, focusedKey, latestReads, refocus } from '../public/sessionline.ts'
import { filterSessionRows, isUnlinkedSession, sessionsPage, sessionsRoute } from '../public/sessionsview.ts'
import type { SessionsAnswer } from '../public/sessionsview.ts'
import { workItemPage } from '../public/workview.ts'
import { defaultConfig } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell } from '../src/launcher.ts'
import type { AgentCell } from '../public/agent.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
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
const answer: SessionsAnswer = { repo, scannedAt: '2026-11-15T12:00:00.000Z', sessions }

const rowsOf = (root: FakeElement): FakeElement[] => root.querySelectorAll('tr[data-session]')

test('the Sessions tab lists each session with its provider, where it started, its title and last line, branch, PRs, work item, last activity, and resume command with Copy', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    assert.equal(sessionsRoute, '/api/sessions?days=14')
    const root = browser.document.createElement('main')
    root.append(...sessionsPage(answer, { unlinked: false }, now) as unknown as FakeElement[])
    assert.match(root.querySelector('h1')!.textContent, /Sessions · last 14 days/)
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
    assert.match(root.textContent, /4 of 4/)
  } finally {
    browser.restore()
  }
})

test('Unlinked only keeps the sessions with no PR and no work item, by the server\'s own rule', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    for (const session of sessions) assert.equal(isUnlinkedSession(session), isUnlinked(session), session.key)
    assert.deepEqual(filterSessionRows(sessions, { unlinked: true }).map((session) => session.key), ['claude:invented-standup', 'hermes:invented-order'])
    const root = browser.document.createElement('main')
    root.append(...sessionsPage(answer, { unlinked: true }, now) as unknown as FakeElement[])
    assert.equal(root.querySelector('#sessions-unlinked')!.checked, true)
    assert.deepEqual(rowsOf(root).map((row) => row.getAttribute('data-session')), ['claude:invented-standup', 'hermes:invented-order'])
    assert.match(root.textContent, /2 of 4/)
    // none unlinked, and none at all, each say so
    const none = browser.document.createElement('main')
    none.append(...sessionsPage({ ...answer, sessions: sessions.slice(0, 2) }, { unlinked: true }, now) as unknown as FakeElement[])
    assert.match(none.textContent, /No session is unlinked\./)
    const empty = browser.document.createElement('main')
    empty.append(...sessionsPage({ ...answer, sessions: [] }, { unlinked: false }, now) as unknown as FakeElement[])
    assert.match(empty.textContent, /No session in the last 14 days\./)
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
      root.replaceChildren(...sessionsPage({ ...answer, sessions: shown }, { unlinked: false }, now) as unknown as FakeElement[])
      refocus(root as unknown as Element, key)
    }
    draw(sessions)
    // every control a person can reach in a row carries a key of its own
    const keys = root.querySelectorAll('[data-focus-key]').map((element) => element.getAttribute('data-focus-key'))
    assert.equal(new Set(keys).size, keys.length)
    assert.ok(keys.includes('copy:codex:invented-exec') && keys.includes('pr:codex:invented-exec:105') && keys.includes('work:claude:invented-builder') && keys.includes('sessions-unlinked'))
    for (const key of ['copy:codex:invented-exec', 'pr:codex:invented-exec:105', 'work:claude:invented-builder', 'sessions-unlinked']) {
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
    root.append(...sessionsPage(answer, { unlinked: false }, now) as unknown as FakeElement[])
    const said: string[] = []
    const copy = root.querySelector('[data-copy-command]')!
    assert.equal(copyFromClick(copy as unknown as Element, (text) => said.push(text)), true)
    await settle()
    assert.deepEqual(written, ['cd ~/dev/orbit && claude --resume invented-builder --fork-session'])
    assert.deepEqual(said, ['Resume command copied'])
    assert.equal(copyFromClick(root.querySelector('h1') as unknown as Element, (text) => said.push(text)), false)
  } finally {
    if (before === undefined) delete (globalThis as Record<string, unknown>).navigator
    else Object.defineProperty(globalThis, 'navigator', before)
    browser.restore()
  }
})
