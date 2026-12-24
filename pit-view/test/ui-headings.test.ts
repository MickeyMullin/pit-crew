// test/ui-headings.test.ts
// one heading per page (section 6 of DESIGN.md, Page structure): the top bar's name is every page's only h1, and nothing a page's script draws repeats it, while the page loads, when its read fails, and once it is answered. Each real page script runs on its real markup with invented answers; the fake document has no layout, so what a browser draws is not exercised here
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const publicDir = new URL('../public/', import.meta.url)
const read = (name: string): string => readFileSync(new URL(name, publicDir), 'utf8')

// each page's name in its top bar
const names: Record<string, string> = {
  'board.html': 'Board', 'inbox.html': 'Inbox', 'index.html': 'PRs', 'plans.html': 'Plans', 'release-notes.html': 'Release notes',
  'reports.html': 'Reports', 'sessions.html': 'Sessions', 'settings.html': 'Settings', 'tickets.html': 'Tickets', 'work.html': 'Work',
}

test('every page\'s markup has one h1, the page\'s name in the top bar', () => {
  assert.deepEqual(readdirSync(publicDir).filter((name) => name.endsWith('.html')).sort(), Object.keys(names).sort())
  for (const [page, name] of Object.entries(names)) {
    const html = read(page)
    assert.deepEqual([...html.matchAll(/<h1\b[^>]*>([^<]*)<\/h1>/g)].map((match) => match[1]), [name], page)
    const bar = html.slice(html.indexOf('<header id="site-header"'), html.indexOf('</header>'))
    assert.match(bar, /^<header id="site-header" class="site-header">\n\s*<h1 class="(?:bar-title|bar-title bar-title-wide|page-title)">/, page)
  }
})

const items = [{
  id: 5, title: 'Invented crane retries', ticketKey: null, ticketStatus: null, status: 'open', kind: 'work', parentId: null, ready: true, blockers: [], stage: 'blocked', stageLabel: 'Blocked', lane: 'blocked',
  reason: 'Invented reason.', action: { kind: 'open' }, prs: [], links: [], updatedAt: null, fetchedAt: null, session: null,
}]
const jira = { state: 'off', site: null, error: null, lastAttemptAt: null, lastSuccessAt: null, count: null, complete: null }
const answers: Record<string, unknown> = {
  '/api/work': { dispatch: { state: 'ok' }, items, unlinked: [], note: null },
  '/api/work/5': { ...items[0], action: { kind: 'start' }, removedLinks: [] },
  '/api/inbox': { work: 'ok', note: null, today: null, batches: [], counts: { waiting: 3, linked: 1, dismissed: 2 } },
  '/api/plans': { work: 'ok', note: null, ownGroup: null, documents: [], milestones: [] },
  '/api/tickets': { jira, snapshotAt: null, jiraReadAt: null, workItems: 'known', tickets: [], csv: null, viewerName: null, viewerKnown: false, csvAssignees: [] },
  '/api/reports': { repo: 'example/orbit', total: 0, page: 1, pages: 1, size: 50, entries: [] },
  '/api/sessions': { repo: 'example/orbit', total: 0, page: 1, pages: 1, size: 50, sessions: [] },
}

type Mode = 'loading' | 'failed' | 'answered'
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve))
}
let imports = 0

// the page's main as its own script leaves it, with every timer held
const withMain = async (page: string, script: string, pathname: string, mode: Mode, check: (main: FakeElement) => void): Promise<void> => {
  const browser = installFakeBrowser((async (input: string) => {
    if (mode === 'loading') return new Promise<Response>(() => undefined)
    const body = mode === 'answered' ? answers[new URL(String(input), 'http://page.test').pathname] : undefined
    return new Response(JSON.stringify(body ?? { error: 'invented failure' }), { status: body === undefined ? 500 : 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch)
  browser.window.location.pathname = pathname
  const saved = ['setTimeout', 'setInterval', 'MutationObserver', 'getComputedStyle', 'HTMLInputElement', 'HTMLSelectElement'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const put = (name: string, value: unknown): void => { Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }) }
  put('MutationObserver', class { observe(): void {} disconnect(): void {} })
  put('getComputedStyle', () => ({ getPropertyValue: () => '', color: '', colorScheme: 'light' }))
  put('HTMLInputElement', class {})
  put('HTMLSelectElement', class {})
  put('setTimeout', () => 0)
  put('setInterval', () => 0)
  try {
    browser.document.loadPage(read(page))
    imports += 1
    const target = new URL(script, publicDir)
    target.search = `?headings=${imports}`
    await import(target.href)
    await settle()
    check(browser.document.querySelector('#main')!)
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[name]
      else Object.defineProperty(globalThis, name, descriptor)
    }
    browser.restore()
  }
}

// answered: text only the answered page shows, so a page that never got past its load state fails
const drawn: { page: string, script: string, pathname: string, answered: RegExp }[] = [
  { page: 'board.html', script: 'boardpage.ts', pathname: '/board', answered: /Invented crane retries/ },
  { page: 'work.html', script: 'workpage.ts', pathname: '/work', answered: /Invented crane retries/ },
  { page: 'work.html', script: 'workpage.ts', pathname: '/work/5', answered: /Invented crane retries/ },
  { page: 'work.html', script: 'workpage.ts', pathname: '/work/none', answered: /No such page/ },
  { page: 'plans.html', script: 'planspage.ts', pathname: '/plans', answered: /No source document has arrived yet/ },
  { page: 'tickets.html', script: 'ticketspage.ts', pathname: '/tickets', answered: /No ticket is stored|No ticket is assigned to you/ },
  { page: 'inbox.html', script: 'inboxpage.ts', pathname: '/inbox', answered: /3 waiting, 1 on a work item, 2 dismissed\./ },
  { page: 'reports.html', script: 'reportspage.ts', pathname: '/reports', answered: /No report/ },
  { page: 'sessions.html', script: 'sessionspage.ts', pathname: '/sessions', answered: /No session in the last 14 days/ },
]

for (const { page, script, pathname, answered } of drawn) {
  test(`${pathname} draws no second h1 and never repeats the top bar's name as a heading, loading, failed, or answered`, async () => {
    for (const mode of ['loading', 'failed', 'answered'] as const) {
      await withMain(page, script, pathname, mode, (main) => {
        assert.notEqual(main.textContent, '', `${pathname} ${mode}`)
        if (mode === 'answered') assert.match(main.textContent, answered)
        assert.deepEqual(main.querySelectorAll('h1').map((heading) => heading.textContent), [], `${pathname} ${mode}`)
        const others = ['h2', 'h3', 'h4'].flatMap((tag) => main.querySelectorAll(tag)).map((heading) => heading.textContent.split(' · ')[0])
        assert.ok(!others.includes(names[page]), `${pathname} ${mode}: ${others.join(', ')}`)
      })
    }
  })
}

test('a work item\'s title is the h2 under the bar\'s name, and its panels are h3s under that', async () => {
  await withMain('work.html', 'workpage.ts', '/work/5', 'answered', (main) => {
    assert.deepEqual(main.querySelectorAll('h2').map((heading) => heading.textContent), ['Invented crane retries'])
    assert.deepEqual(main.querySelectorAll('h3').map((heading) => heading.textContent), ['Goal', 'Delivery', 'Sources', 'Build', 'Sessions', 'Activity'])
  })
})

test('what stood beside a removed heading stays: the Inbox\'s waiting count leads its counts, and the Sessions tab says how far back it goes', async () => {
  await withMain('inbox.html', 'inboxpage.ts', '/inbox', 'answered', (main) => assert.equal(main.querySelector('.inbox-counts')?.textContent, '3 waiting, 1 on a work item, 2 dismissed.'))
  await withMain('sessions.html', 'sessionspage.ts', '/sessions', 'loading', (main) => assert.equal(main.children[0]?.textContent, 'Last 14 days'))
})

test('at phone width the dashboard\'s name leaves the screen but stays a heading for a screen reader', () => {
  const css = read('styles.css')
  const phone = css.slice(css.indexOf('/* phone width: the header and tiles wrap, the tables scroll in their boxes */'))
  const rule = /\n {2}\.bar-title-wide \{([^}]*)\}/.exec(phone)?.[1] ?? ''
  assert.match(rule, /position: absolute;/)
  assert.match(rule, /clip-path: inset\(50%\);/)
  assert.doesNotMatch(rule, /display: none|visibility: hidden/)
})

test('with no heading above it, whatever a page draws first adds no margin of its own to the page\'s padding', () => {
  assert.match(read('styles.css'), /\n\.work-page > :first-child,\n\.work-page > :first-child > :first-child \{\n {2}margin-top: 0;\n\}/)
})
