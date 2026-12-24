// test/ui-sidebar.test.ts
// the left panel (section 6 of DESIGN.md, The left panel): built once by public/sidebar.ts on every page, run here on the fake document, with the pages' markup and the stylesheet read as written. The fake document has no layout, so what a browser draws is not exercised here
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import type { PersonView } from '../src/derive.ts'
import type { WorkList } from '../src/work.ts'
import { drawWorkCount, navTabs } from '../public/nav.ts'
import { mountSidebar, narrowQuery, navKey, readNav, writeNav } from '../public/sidebar.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeBrowser, FakeElement } from './fake-dom.ts'

const publicDir = new URL('../public/', import.meta.url)
const read = (name: string): string => readFileSync(new URL(name, publicDir), 'utf8')
const pages = readdirSync(publicDir).filter((name) => name.endsWith('.html'))
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const viewer: PersonView = { login: 'vera-quill', alias: 'You', initials: 'VQ', color: null, avatarUrl: null, isBot: false } as unknown as PersonView
const listOf = (state: 'ok' | 'off', statuses: string[]): WorkList => ({ dispatch: { state }, items: statuses.map((status, id) => ({ id, status })), unlinked: [], note: null }) as unknown as WorkList

type Opened = { browser: FakeBrowser, by: (selector: string) => FakeElement, stored: Map<string, string>, narrow: (on: boolean) => void, sidebar: ReturnType<typeof mountSidebar> }

const withPanel = async (options: { stored?: Record<string, string>, narrow?: boolean, blocked?: boolean, page?: string, current?: Parameters<typeof mountSidebar>[1], instance?: unknown }, check: (opened: Opened) => Promise<void> | void): Promise<void> => {
  const browser = installFakeBrowser((async () => new Response(JSON.stringify(options.instance ?? {}), { status: options.instance === undefined ? 404 : 200 })) as unknown as typeof fetch)
  try {
    const stored = new Map(Object.entries(options.stored ?? {}))
    let matches = options.narrow ?? false
    const changed: (() => void)[] = []
    Object.assign(browser.window, {
      matchMedia: (query: string) => {
        assert.equal(query, narrowQuery)
        return { get matches() { return matches }, addEventListener: (_type: string, run: () => void) => void changed.push(run) }
      },
    })
    Object.defineProperty(browser.window, 'localStorage', { get: () => {
      if (options.blocked === true) throw new Error('SecurityError')
      return { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value), removeItem: (key: string) => void stored.delete(key) }
    } })
    browser.document.loadPage(read(options.page ?? 'inbox.html'))
    const sidebar = mountSidebar(browser.document as unknown as Document, options.current ?? 'inbox')
    await settle()
    const by = (selector: string): FakeElement => {
      const found = browser.document.querySelector(selector)
      assert.ok(found !== null, selector)
      return found
    }
    await check({ browser, by, stored, sidebar, narrow: (on) => { matches = on; for (const run of changed) run() } })
  } finally {
    browser.restore()
  }
}

test('every page holds the panel\'s empty frame before its top bar and builds the panel through the shared module, and none carries a part of it in its own markup', () => {
  assert.equal(pages.length, 10)
  for (const page of pages) {
    const html = read(page)
    assert.equal(html.split('<aside id="sidebar" class="sidebar" aria-label="Navigation"></aside>').length, 2, page)
    assert.ok(html.indexOf('class="skip-link"') < html.indexOf('id="sidebar"') && html.indexOf('id="sidebar"') < html.indexOf('<header id="site-header" class="site-header">'), page)
    for (const id of ['site-nav', 'theme', 'version', 'instance', 'sign-out', 'account', 'repo-name']) assert.ok(!html.includes(`id="${id}"`), `${page} leaves #${id} to the panel`)
    assert.doesNotMatch(html, /class="brand|class="back-link/, page)
    const script = /<script type="module" src="\/(\w+\.ts)"><\/script>/.exec(html)?.[1] ?? ''
    assert.match(read(script), /^(const sidebar = )?mountSidebar\(document, '[\w-]+'\)$/m, script)
  }
})

test('the panel lists every page, Release notes, and Settings, whether or not work items are on, with the current page marked', async () => {
  assert.deepEqual(navTabs.map((tab) => [tab.label, tab.path]), [['Board', 'board'], ['Work', 'work'], ['Plans', 'plans'], ['Tickets', 'tickets'], ['Sessions', 'sessions'], ['Inbox', 'inbox'], ['Reports', 'reports'], ['PRs', 'prs'], ['Release notes', 'release-notes.html'], ['Settings', 'settings.html']])
  await withPanel({}, ({ browser, by }) => {
    const links = by('#site-nav').querySelectorAll('a')
    assert.deepEqual(links.map((link) => link.getAttribute('href')), navTabs.map((tab) => `/${tab.path}`))
    assert.deepEqual(links.filter((link) => link.getAttribute('aria-current') === 'page').map((link) => link.getAttribute('data-tab')), ['inbox'])
    assert.ok(links.every((link) => link.querySelector('svg')?.getAttribute('aria-hidden') === 'true'))
    // work items off or unread: the links stay and no count shows; on: the items not done
    const doc = browser.document as unknown as Document
    const count = (): FakeElement => by('a[data-tab="work"] .site-nav-count')
    assert.equal(count().hidden, true)
    drawWorkCount(doc, listOf('off', ['open']))
    assert.equal(count().hidden, true)
    drawWorkCount(doc, listOf('ok', ['open', 'done', 'open']))
    assert.deepEqual([count().hidden, count().textContent, by('a[data-tab="work"] .site-nav-said').textContent], [false, '2', ', 2 open'])
    // a redraw keeps the links themselves, so a focused one keeps focus
    assert.deepEqual(by('#site-nav').querySelectorAll('a'), links)
    drawWorkCount(doc, null)
    assert.deepEqual([count().hidden, by('a[data-tab="work"] .site-nav-said').textContent], [true, ''])
  })
})

test('on a wide window the toggle folds the panel to a rail and back, remembered per browser, and each rail link is titled with its name', async () => {
  await withPanel({}, ({ browser, by, stored }) => {
    const toggle = by('#nav-toggle')
    const root = browser.document.documentElement
    const state = (): unknown[] => [root.dataset.nav, by('#sidebar').classList.contains('sidebar-rail'), toggle.getAttribute('aria-expanded'), toggle.getAttribute('aria-label'), by('a[data-tab="plans"]').getAttribute('title')]
    assert.deepEqual(state(), ['expanded', false, 'true', 'Collapse navigation', null])
    assert.equal(toggle.getAttribute('aria-controls'), 'site-nav')
    press(toggle)
    assert.deepEqual(state(), ['collapsed', true, 'false', 'Expand navigation', 'Plans'])
    assert.equal(stored.get(navKey), 'collapsed')
    press(toggle)
    assert.deepEqual(state(), ['expanded', false, 'true', 'Collapse navigation', null])
    assert.equal(stored.get(navKey), 'expanded')
    assert.equal(by('.sidebar-backdrop').hidden, true)
  })
  await withPanel({ stored: { [navKey]: 'collapsed' } }, ({ by }) => assert.equal(by('#sidebar').classList.contains('sidebar-rail'), true))
  // storage that refuses still folds this page
  await withPanel({ blocked: true }, ({ browser, by }) => {
    press(by('#nav-toggle'))
    assert.equal(browser.document.documentElement.dataset.nav, 'collapsed')
  })
})

test('a narrow window is a rail whatever was remembered, and its drawer closes on Escape, a press outside, a followed link, and widening, and is never remembered', async () => {
  await withPanel({ narrow: true, stored: { [navKey]: 'expanded' } }, ({ browser, by, stored, narrow }) => {
    const toggle = by('#nav-toggle')
    const aside = by('#sidebar')
    const backdrop = by('.sidebar-backdrop')
    const isOpen = (): boolean => {
      const open = aside.classList.contains('sidebar-overlay')
      assert.deepEqual([aside.classList.contains('sidebar-rail'), backdrop.hidden, toggle.getAttribute('aria-expanded')], [!open, !open, String(open)])
      return open
    }
    assert.equal(isOpen(), false)
    press(toggle)
    assert.equal(isOpen(), true)
    assert.equal(stored.get(navKey), 'expanded')
    assert.equal(browser.document.body.dispatch('keydown', { key: 'Escape' }), true, 'the drawer took the Escape')
    assert.equal(isOpen(), false)
    assert.equal(browser.document.activeElement, toggle)
    // closed, Escape is left to the page
    assert.equal(browser.document.body.dispatch('keydown', { key: 'Escape' }), false)
    press(toggle)
    press(backdrop)
    assert.equal(isOpen(), false)
    press(toggle)
    // a click that opens a new tab leaves the drawer open
    by('a[data-tab="plans"]').dispatch('click', { button: 0, metaKey: true } as never)
    assert.equal(isOpen(), true)
    by('a[data-tab="plans"]').dispatch('click', { button: 0 })
    assert.equal(isOpen(), false)
    press(toggle)
    narrow(false)
    assert.equal(aside.classList.contains('sidebar-overlay'), false)
    narrow(true)
    assert.equal(isOpen(), false)
    assert.deepEqual([...stored], [[navKey, 'expanded']])
  })
})

test('while the drawer is open everything it covers is inert, so neither Tab nor Escape reaches it, and every way of closing it gives the page back, with focus on the toggle or left in the panel', async () => {
  await withPanel({ narrow: true, page: 'index.html', current: 'prs' }, ({ browser, by, narrow, sidebar }) => {
    const { document } = browser
    const toggle = by('#nav-toggle')
    const aside = by('#sidebar')
    const backdrop = by('.sidebar-backdrop')
    const search = by('#page-search')
    const plans = by('a[data-tab="plans"]')
    // elements are compared by name, since a failure that printed whole fake elements would take minutes
    const nameOf = (element: FakeElement | null): string => element === null ? 'nothing' : element.id || element.getAttribute('data-tab') || element.className || element.tag
    const focused = (): string => nameOf(document.activeElement)
    const covered = document.body.children.filter((element) => element !== aside && element !== backdrop).map(nameOf)
    for (const id of ['page-search', 'main', 'drawer', 'toasts']) assert.ok(covered.includes(id), id)
    const inert = (): string[] => document.querySelectorAll('[inert]').map(nameOf)
    const open = (): void => {
      // a pressed button does not take focus in every browser, so the search box may still hold it
      search.focus()
      assert.equal(focused(), 'page-search')
      press(toggle)
      assert.deepEqual(inert(), covered)
      assert.equal(focused(), 'nav-toggle', 'opening moves focus into the panel')
      search.focus()
      assert.equal(focused(), 'nav-toggle', 'the covered search box cannot take focus')
    }
    const closed = (way: string, holder: string): void => {
      assert.equal(aside.classList.contains('sidebar-overlay'), false, way)
      assert.deepEqual(inert(), [], way)
      assert.equal(focused(), holder, way)
    }
    assert.deepEqual(inert(), [])
    open()
    // a draw of the page's own view leaves it covered
    sidebar.show({ repo: 'example/orbit', viewer })
    assert.deepEqual(inert(), covered)
    press(toggle)
    closed('the toggle', 'nav-toggle')
    open()
    plans.focus()
    plans.dispatch('keydown', { key: 'Escape' })
    closed('Escape', 'nav-toggle')
    open()
    plans.focus()
    press(backdrop)
    closed('a press outside', 'nav-toggle')
    open()
    plans.focus()
    plans.dispatch('click', { button: 0 })
    closed('a followed link', 'plans')
    open()
    plans.focus()
    narrow(false)
    closed('widening', 'plans')
    // folding the wide panel covers nothing
    press(toggle)
    assert.deepEqual(inert(), [])
  })
})

test('in the open drawer Escape closes the account menu first, then the drawer', async () => {
  await withPanel({ narrow: true }, ({ browser, by }) => {
    press(by('#nav-toggle'))
    press(by('#account-button'))
    assert.equal(by('#account-menu').hidden, false)
    browser.document.body.dispatch('keydown', { key: 'Escape' })
    assert.deepEqual([by('#account-menu').hidden, by('#sidebar').classList.contains('sidebar-overlay')], [true, true])
    browser.document.body.dispatch('keydown', { key: 'Escape' })
    assert.equal(by('#sidebar').classList.contains('sidebar-overlay'), false)
  })
})

test('a page behind the open drawer leaves an Escape the drawer took alone', () => {
  // each page's Escape listener, the slide-outs' shared one, hears the same key after the panel's
  assert.match(read('slideout.ts'), /if \(event\.key !== 'Escape' \|\| event\.defaultPrevented/)
  for (const name of ['app.ts', 'boardpage.ts', 'workpage.ts', 'reportspage.ts']) assert.ok(read(name).indexOf('mountSidebar(document') < read(name).indexOf('mountSlideOuts(document)'), name)
})

test('the panel holds the brand, the repository, the theme toggle, and the account, filled from the instance on every page, and from the page\'s own view once it has one', async () => {
  const instance = { name: 'dev', configPath: '', pid: 1, repo: 'example/orbit', viewer }
  await withPanel({ instance }, async ({ by, sidebar, browser }) => {
    assert.equal(by('a.brand').getAttribute('href'), '/')
    assert.equal(by('.brand-name').textContent, 'Pit View')
    assert.equal(by('.sidebar-top .repo').getAttribute('href'), '/settings.html#general/f-repo')
    assert.equal(by('#repo-name').textContent, 'example/orbit')
    assert.deepEqual([by('#instance').textContent, by('#instance').hidden], ['dev', false])
    assert.equal(by('#account-handle').textContent, '@vera-quill')
    assert.equal(by('#account-portrait').textContent, 'VQ')
    // loopback needs no sign-in, so Sign out stays hidden
    assert.equal(by('#sign-out').hidden, true)
    assert.deepEqual([by('#sign-out').getAttribute('method'), by('#sign-out').getAttribute('action')], ['post', '/auth/sign-out'])
    press(by('#theme'))
    assert.equal(browser.document.documentElement.dataset.theme, 'light')
    assert.equal(by('.theme-text').textContent, 'Light')
    // the rail has no room for the repository's name, so its button's title says it
    assert.equal(by('.repo').title, 'Change the repository in Settings')
    press(by('#nav-toggle'))
    assert.equal(by('.repo').title, 'example/orbit. Change the repository in Settings')
    // a read again, as Settings makes after a save, fills it anew
    instance.repo = 'example/renamed'
    await sidebar.refresh()
    assert.equal(by('#repo-name').textContent, 'example/renamed')
    // the page's own view is newer than any read
    sidebar.show({ repo: 'example/other', viewer: { ...viewer, login: 'otto-brine', initials: 'OB' } })
    assert.equal(by('#repo-name').textContent, 'example/other')
    assert.equal(by('.repo').title, 'example/other. Change the repository in Settings')
    assert.equal(by('#account-handle').textContent, '@otto-brine')
    await sidebar.refresh()
    assert.equal(by('#repo-name').textContent, 'example/other')
  })
})

test('Settings and Release notes, which read no work list of their own, read it for the count at load and when the page comes back into view', async () => {
  for (const [page, current] of [['settings.html', 'settings'], ['release-notes.html', 'release-notes']] as const) {
    const asked: string[] = []
    const browser = installFakeBrowser((async (url: string) => {
      asked.push(url)
      return new Response(JSON.stringify(url === '/api/work' ? listOf('ok', ['open']) : {}), { status: url === '/api/work' ? 200 : 404 })
    }) as unknown as typeof fetch)
    try {
      browser.document.loadPage(read(page))
      mountSidebar(browser.document as unknown as Document, current)
      await settle()
      await settle()
      assert.equal(asked.filter((url) => url === '/api/work').length, 1)
      assert.equal(browser.document.querySelector('a[data-tab="work"] .site-nav-count')?.textContent, '1')
      browser.document.body.dispatch('visibilitychange')
      assert.equal(asked.filter((url) => url === '/api/work').length, 2)
    } finally {
      await settle()
      browser.restore()
    }
  }
})

test('on Settings and Release notes a work list that later answers 503 or 404 takes the count away, and any other failed read leaves the last count', async () => {
  for (const [page, current] of [['settings.html', 'settings'], ['release-notes.html', 'release-notes']] as const) {
    let status = 200
    const browser = installFakeBrowser((async (url: string) => {
      if (url !== '/api/work') return new Response('{}', { status: 404 })
      if (status === 0) throw new TypeError('no answer')
      return new Response(JSON.stringify(status === 200 ? listOf('ok', ['open']) : { error: 'no work list' }), { status })
    }) as unknown as typeof fetch)
    try {
      browser.document.loadPage(read(page))
      mountSidebar(browser.document as unknown as Document, current)
      const answer = async (next: number): Promise<unknown[]> => {
        status = next
        browser.document.body.dispatch('visibilitychange')
        await settle()
        await settle()
        const part = (name: string): FakeElement | null => browser.document.querySelector(`a[data-tab="work"] .${name}`)
        return [part('site-nav-count')?.hidden, part('site-nav-count')?.textContent, part('site-nav-said')?.textContent]
      }
      const shown = [false, '1', ', 1 open']
      for (const gone of [503, 404]) {
        assert.deepEqual(await answer(200), shown, page)
        assert.deepEqual(await answer(500), shown, `${page} 500`)
        assert.deepEqual(await answer(0), shown, `${page} with no answer`)
        assert.deepEqual(await answer(gone), [true, '', ''], `${page} ${gone}`)
      }
    } finally {
      await settle()
      browser.restore()
    }
  }
})

test('on Settings and Release notes a slower, older work read never draws over a newer one', async () => {
  for (const [page, current] of [['settings.html', 'settings'], ['release-notes.html', 'release-notes']] as const) {
    const held: ((response: Response) => void)[] = []
    const browser = installFakeBrowser((async (url: string) => url === '/api/work' ? await new Promise<Response>((resolve) => held.push(resolve)) : new Response('{}', { status: 404 })) as unknown as typeof fetch)
    try {
      browser.document.loadPage(read(page))
      mountSidebar(browser.document as unknown as Document, current)
      browser.document.body.dispatch('visibilitychange')
      await settle()
      assert.equal(held.length, 2, page)
      held[1]!(new Response('{"error":"no work list"}', { status: 503 }))
      await settle()
      held[0]!(new Response(JSON.stringify(listOf('ok', ['open'])), { status: 200 }))
      await settle()
      await settle()
      assert.equal(browser.document.querySelector('a[data-tab="work"] .site-nav-count')?.hidden ?? true, true, page)
    } finally {
      await settle()
      browser.restore()
    }
  }
})

test('each page\'s early script folds the layout before first paint exactly as sidebar.ts reads the stored choice', () => {
  const memory = (value: string | null) => () => ({ getItem: (key: string) => key === navKey ? value : null, setItem: () => undefined, removeItem: () => undefined })
  const refusing = (): never => { throw new Error('SecurityError') }
  assert.equal(readNav(memory(null)), 'expanded')
  assert.equal(readNav(memory('collapsed')), 'collapsed')
  assert.equal(readNav(refusing), 'expanded')
  assert.equal(writeNav(refusing, 'collapsed'), false)
  for (const page of pages) {
    const html = read(page)
    const code = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? ''
    assert.ok(html.indexOf('<script>') < html.indexOf('/styles.css'), page)
    for (const storage of [memory(null), memory('expanded'), memory('collapsed'), memory('sideways'), refusing]) {
      const root = { dataset: {} as Record<string, string>, style: {} }
      runInNewContext(code, { window: Object.defineProperty({}, 'localStorage', { get: storage }), document: { documentElement: root } })
      assert.equal(root.dataset.nav, readNav(storage), page)
    }
  }
})

test('the stylesheet leaves the panel\'s width beside every page, a rail\'s when folded or narrow, and lays the drawer over the page without moving it', () => {
  const css = read('styles.css')
  const rule = (selector: string, from = 0): string => {
    const at = css.indexOf(`${selector} {`, from)
    assert.ok(at >= 0, selector)
    return css.slice(at, css.indexOf('}', at))
  }
  assert.match(css, /--sidebar-width: 224px;\n\s+--rail-width: 56px;\n\s+--nav-space: var\(--sidebar-width\);/)
  assert.match(rule(':root[data-nav=\'collapsed\']'), /--nav-space: var\(--rail-width\);/)
  assert.ok(css.includes(`@media ${narrowQuery} {\n  :root {\n    --nav-space: var(--rail-width);`), 'the script and the stylesheet share one breakpoint')
  assert.match(rule('\nbody'), /padding-left: var\(--nav-space\);/)
  assert.match(rule('\n.sidebar'), /position: fixed;[\s\S]*width: var\(--nav-space\);/)
  assert.match(rule('.sidebar-overlay'), /width: var\(--sidebar-width\);\s*max-width: 85vw;/)
  // over the drawers and the toasts, under the skip link; at rest over the header and under the drawers, which cover it at phone width
  const layer = (body: string): number => Number(/z-index: (?:calc\()?(\d+)/.exec(body)?.[1])
  assert.ok(layer(rule('.toasts')) < layer(rule('.sidebar-backdrop')) && layer(rule('.sidebar-backdrop')) < layer(rule('.sidebar-overlay')) && layer(rule('.sidebar-overlay')) < layer(rule('.skip-link')))
  assert.ok(layer(rule('\n.site-header')) < layer(rule('\n.sidebar')) && layer(rule('\n.sidebar')) < layer(rule('\n.report-panel')))
  // the header's phone-width popovers start beside the rail, not under it
  assert.equal(css.split('left: calc(var(--nav-space) + 16px);').length, 3)
})

test('everything above the foot scrolls as one, so a short window never squeezes the page links into a box of their own, and the foot stays outside it, where its menu is not cut off', async () => {
  const check = ({ by }: Opened): void => {
    const scroll = by('.sidebar-scroll')
    for (const selector of ['.brand', '#nav-toggle', '.repo', '#instance', '#site-nav', '#version']) assert.ok(scroll.querySelector(selector) !== null, selector)
    for (const selector of ['#theme', '#account', '#account-menu']) assert.equal(scroll.querySelector(selector), null, selector)
  }
  await withPanel({}, check)
  await withPanel({ stored: { [navKey]: 'collapsed' } }, check)
  await withPanel({ narrow: true }, (opened) => {
    check(opened)
    press(opened.by('#nav-toggle'))
    check(opened)
  })
  const css = read('styles.css')
  const rule = (selector: string): string => {
    const at = css.indexOf(`\n${selector} {`)
    assert.ok(at >= 0, selector)
    return css.slice(at, css.indexOf('}', at))
  }
  // the one scrolling box, which the names a rail hides are placed in, so they scroll with it
  assert.match(rule('.sidebar-scroll'), /position: relative;[\s\S]*flex: 1;[\s\S]*min-height: 0;[\s\S]*overflow-y: auto;/)
  // the links fill a tall window and keep their full height in a short one
  assert.match(rule('.site-nav'), /flex: 1 0 auto;/)
  assert.doesNotMatch(rule('.site-nav'), /overflow|min-height/)
  // nor does anything above them give up height: the brand's row has a minimum under its height on the rail, and shrunk to it the repository's link would cover the toggle
  for (const selector of ['.sidebar-head', '.sidebar-top', '.version-label']) assert.match(rule(selector), /flex: none;/, selector)
  // a scrolling panel would cut off the account menu, which opens past the rail's edge
  assert.doesNotMatch(rule('.sidebar'), /overflow/)
  assert.doesNotMatch(rule('.sidebar-foot'), /overflow/)
})
