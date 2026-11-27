// test/ui-header.test.ts
// the dashboard's header after the clutter cut (section 6 of DESIGN.md, Page structure): the sync status with its clock icon, the auto-review robot for each indicator state, the portrait's account menu with and without Sign out, and the markup that places them; every expected string is written out here, not built with the modules' own helpers
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AutoReviewView } from '../src/autoreview.ts'
import type { PersonView } from '../src/derive.ts'
import type { Sync } from '../src/poller.ts'
import { accountLabel, createAccountMenu } from '../public/accountmenu.ts'
import { popoverModel, robotState } from '../public/autoreviewbar.ts'
import { setTimeFormat } from '../public/format.ts'
import { showSignOut } from '../public/instance.ts'
import { drawSyncStatus } from '../public/render.ts'
import { syncStatus } from '../public/status.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeDocument, FakeElement } from './fake-dom.ts'

setTimeFormat('12h')

const publicDir = join(import.meta.dirname, '..', 'public')
const read = (name: string): Promise<string> => readFile(join(publicDir, name), 'utf8')

const minute = 60_000
const nowMs = Date.parse('2026-10-30T14:31:00Z')
const timeZone = 'UTC'

const sync = (patch: Partial<Sync> = {}): Sync => ({
  refreshSeconds: 300,
  lastSuccessAt: new Date(nowMs - 38_000).toISOString(),
  ui: { activeClients: 1, nextCycleAt: null },
  cycle: { id: 4, trigger: 'interval', state: 'finished', startedAt: new Date(nowMs - 40_000).toISOString(), finishedAt: new Date(nowMs - 38_000).toISOString(), error: null, errorKind: null, prsUpdated: 30, prsTotal: 30 },
  sections: { open: { state: 'current', fetchedAt: new Date(nowMs - 38_000).toISOString(), error: null }, closed: { state: 'current', fetchedAt: new Date(nowMs - 38_000).toISOString(), error: null } },
  ...patch,
})

const live = { paused: false, nowMs, timeZone }

test('the sync status shows a clock in place of the word "updated" and "/ 5m" in place of "· every 5m", and keeps the full words for screen readers', () => {
  const normal = syncStatus(sync(), live)
  assert.equal(normal.text, 'updated 38s ago · every 5m')
  assert.deepEqual(normal.shown, { before: '', clock: true, after: '38s ago / 5m' })
  assert.deepEqual(syncStatus(sync(), { ...live, nowMs: nowMs - 36_000 }).shown, { before: '', clock: true, after: 'just now / 5m' })
  // nothing fetched yet: no clock, since nothing was updated, and the frequency still follows
  assert.deepEqual(syncStatus(sync({ lastSuccessAt: null, cycle: null }), live).shown, { before: 'not updated yet / 5m', clock: false, after: '' })
  assert.deepEqual(syncStatus(sync({ refreshSeconds: 90 }), live).shown, { before: '', clock: true, after: '38s ago / 90s' })
})

test('paused and idle keep their words, and the clock stands where "updated" stood', () => {
  const paused = syncStatus(sync(), { ...live, paused: true, nowMs: nowMs + 4 * minute })
  assert.deepEqual([paused.text, paused.tone], ['paused · updated 4m ago', 'warn'])
  assert.deepEqual(paused.shown, { before: 'paused · ', clock: true, after: '4m ago' })
  const idle = syncStatus(sync(), { ...live, idle: true, nowMs: nowMs + 2 * 60 * minute })
  assert.deepEqual([idle.text, idle.tone], ['idle · updated 2h ago', 'normal'])
  assert.deepEqual(idle.shown, { before: 'idle · ', clock: true, after: '2h ago' })
  assert.deepEqual(syncStatus(sync({ lastSuccessAt: null, cycle: null }), { ...live, paused: true }).shown, { before: 'paused · not updated yet', clock: false, after: '' })
  assert.deepEqual(syncStatus(sync({ lastSuccessAt: null, cycle: null }), { ...live, idle: true }).shown, { before: 'idle · not updated yet', clock: false, after: '' })
})

test('refreshing, offline, and the other failures read as before, with no clock', () => {
  const running = sync({ cycle: { ...sync().cycle!, state: 'running', finishedAt: null, prsUpdated: 12, prsTotal: 30 } })
  assert.deepEqual(syncStatus(running, live).shown, { before: 'refreshing · 12 of 30', clock: false, after: '' })
  assert.deepEqual(syncStatus(sync({ cycle: { ...sync().cycle!, state: 'running', prsTotal: null } }), live).shown, { before: 'refreshing…', clock: false, after: '' })
  const offline = sync({ cycle: { ...sync().cycle!, state: 'failed', errorKind: 'network', error: 'no route' }, sections: { open: { state: 'stale', fetchedAt: '2026-10-30T10:02:00Z', error: null }, closed: { state: 'stale', fetchedAt: '2026-10-30T10:02:00Z', error: null } } })
  const status = syncStatus(offline, live)
  assert.deepEqual([status.text, status.tone], ['offline · cached 10:02 AM', 'warn'])
  assert.deepEqual(status.shown, { before: 'offline · cached 10:02 AM', clock: false, after: '' })
  assert.deepEqual(syncStatus(offline, { ...live, paused: true }).shown, { before: 'paused · offline · cached 10:02 AM', clock: false, after: '' })
  assert.deepEqual(syncStatus(offline, { ...live, idle: true }).shown, { before: 'idle · offline · cached 10:02 AM', clock: false, after: '' })
})

test('the header draws the shown words with the clock hidden from screen readers, and the full words in their place and as the tooltip', () => {
  const fake = installFakeBrowser((async () => new Response()) as typeof fetch)
  try {
    const element = fake.document.createElement('span')
    element.textContent = 'connecting…'
    drawSyncStatus(element as unknown as HTMLElement, syncStatus(sync(), live))
    const [shown, words] = element.children
    assert.equal(element.children.length, 2)
    assert.equal(shown?.getAttribute('aria-hidden'), 'true')
    assert.equal(shown?.textContent, '38s ago / 5m')
    const clock = shown?.querySelector('svg')
    assert.ok(clock !== null && clock !== undefined, 'the clock is an icon')
    assert.equal(clock.getAttribute('aria-hidden'), 'true')
    assert.equal(shown?.childNodes[0], clock, 'the clock comes first')
    assert.equal(words?.className, 'sr-only')
    assert.equal(words?.textContent, 'updated 38s ago · every 5m')
    assert.equal(element.title, 'updated 38s ago · every 5m')
    // no clock while refreshing; the words alone
    drawSyncStatus(element as unknown as HTMLElement, syncStatus(sync({ cycle: { ...sync().cycle!, state: 'running', prsUpdated: 12, prsTotal: 30 } }), live))
    assert.equal(element.children[0]?.querySelector('svg'), null)
    assert.equal(element.children[0]?.textContent, 'refreshing · 12 of 30')
    assert.equal(element.children[1]?.textContent, 'refreshing · 12 of 30')
  } finally {
    fake.restore()
  }
})

const auto = (patch: Partial<AutoReviewView> = {}): AutoReviewView => ({
  enabled: true, state: 'idle', nextTickAt: '2026-10-30T14:45:00Z', running: 0, queued: 0, startedToday: 0,
  lastTick: null, posting: { others: false, dependabot: false }, sweepHold: null, worktrees: { kept: [], unlisted: [] }, ...patch,
})
const skipped = (skipReason: NonNullable<AutoReviewView['lastTick']>['skipReason']): AutoReviewView['lastTick'] => ({ at: '2026-10-30T14:30:00Z', state: 'skipped', skipReason, queued: null })
const reading = { nowMs, timeZone }

test('the robot works while the scheduler is on, rests in gray while it is off or outside its hours, and carries the amber dot after a skipped tick', () => {
  assert.equal(robotState(null, reading), null)
  // on: waiting for the next tick, or working
  assert.equal(robotState(auto(), reading), 'working')
  assert.equal(robotState(auto({ state: 'running', running: 1, queued: 2 }), reading), 'working')
  assert.equal(robotState(auto({ state: 'running', nextTickAt: null }), reading), 'working')
  // still and gray
  assert.equal(robotState(auto({ enabled: false, state: 'off', nextTickAt: null }), reading), 'resting')
  assert.equal(robotState(auto({ state: 'outsideHours', nextTickAt: '2026-11-02T09:00:00Z' }), reading), 'resting')
  assert.equal(robotState(auto({ state: 'outsideHours', nextTickAt: null }), reading), 'resting')
  // a skip, whether its reason persists or not, is the amber dot
  assert.equal(robotState(auto({ state: 'blocked', lastTick: skipped('identityMismatch') }), reading), 'skipped')
  assert.equal(robotState(auto({ state: 'blocked', lastTick: skipped('dailyLimit') }), reading), 'skipped')
  assert.equal(robotState(auto({ lastTick: skipped('fetchFailed') }), reading), 'skipped')
  // off outranks a skip, as the words do
  assert.equal(robotState(auto({ enabled: false, state: 'off', lastTick: skipped('identityMismatch') }), reading), 'resting')
})

test('the popover opens with the words the button no longer shows, in their tone', () => {
  assert.deepEqual(popoverModel(auto(), [], [], [], reading).now, { text: 'next 2:45 PM', tone: 'normal' })
  assert.deepEqual(popoverModel(auto({ state: 'running', running: 1, queued: 2 }), [], [], [], reading).now, { text: '1 running, 2 queued · next 2:45 PM', tone: 'normal' })
  assert.deepEqual(popoverModel(auto({ enabled: false, state: 'off', nextTickAt: null }), [], [], [], reading).now, { text: 'off', tone: 'normal' })
  assert.deepEqual(popoverModel(auto({ state: 'outsideHours', nextTickAt: '2026-11-02T09:00:00Z' }), [], [], [], reading).now, { text: 'outside hours · next Mon 9:00 AM', tone: 'normal' })
  assert.deepEqual(popoverModel(auto({ state: 'blocked', lastTick: skipped('noClone') }), [], [], [], reading).now, { text: 'skipped: no usable clone folder', tone: 'warn' })
})

test('the auto-review menu names the button with the full words and sets the robot from the state, with no text on the button', async () => {
  const source = await read('autoreviewmenu.ts')
  assert.match(source, /button\.setAttribute\('aria-label', shown\.text\)/)
  assert.match(source, /button\.title = shown\.text/)
  assert.match(source, /button\.dataset\.robot = robot/)
  assert.doesNotMatch(source, /setText\(button,/)
})

const person = (patch: Partial<PersonView> = {}): PersonView => ({ login: 'vera-quill', alias: 'Vera', initials: 'VQ', color: null, avatarUrl: null, ...patch })

test('the portrait is named for the account it opens', () => {
  assert.equal(accountLabel('vera-quill'), 'Account menu for @vera-quill')
})

// the account menu's elements nested as index.html nests them, in a fake page with or without the proxy's signed-in marker
const accountPage = (document: FakeDocument, signedIn: string | null) => {
  const el = (tag: string, attrs: Record<string, string> = {}, ...children: (FakeElement | string)[]): FakeElement => {
    const element = document.createElement(tag)
    for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value)
    element.append(...children)
    return element
  }
  const portrait = el('span', { id: 'account-portrait' })
  const button = el('button', { id: 'account-button', type: 'button', 'aria-expanded': 'false' }, portrait)
  const handle = el('p', { id: 'account-handle', class: 'account-handle' })
  const settings = el('a', { class: 'account-item', href: '/settings.html' }, 'Settings')
  const form = el('form', { id: 'sign-out', class: 'sign-out', method: 'post', action: '/auth/sign-out' }, el('button', { type: 'submit', class: 'account-item' }, 'Sign out'))
  form.hidden = true
  const menu = el('div', { id: 'account-menu', role: 'dialog' }, handle, settings, form)
  menu.hidden = true
  const root = el('div', { id: 'account' }, button, menu)
  const elsewhere = el('button', { id: 'elsewhere' })
  document.body.append(root, elsewhere)
  if (signedIn !== null) document.body.append(el('meta', { name: 'pit-view-signed-in', content: signedIn }))
  return { root, button, portrait, menu, handle, form, elsewhere }
}

const visibleEntries = (menu: FakeElement): string[] => menu.children.filter((child) => !child.hidden).map((child) => child.textContent)

for (const [name, signedIn, entries] of [
  ['on loopback the menu holds the handle and Settings only', null, ['@vera-quill', 'Settings']],
  ['through the proxy, signed in, the menu adds Sign out, the same form posting to /auth/sign-out', 'vera-quill', ['@vera-quill', 'Settings', 'Sign out']],
] as const) {
  test(name, () => {
    const fake = installFakeBrowser((async () => new Response()) as typeof fetch)
    try {
      const page = accountPage(fake.document, signedIn)
      // the page's own load-time show, as app.ts runs it
      showSignOut(fake.document as unknown as Document)
      let viewer: PersonView | null = person()
      const menu = createAccountMenu({
        root: page.root as unknown as HTMLElement,
        button: page.button as unknown as HTMLButtonElement,
        portrait: page.portrait as unknown as HTMLElement,
        menu: page.menu as unknown as HTMLElement,
        handle: page.handle as unknown as HTMLElement,
        viewer: () => viewer,
      })
      menu.update()
      assert.equal(page.button.getAttribute('aria-label'), 'Account menu for @vera-quill')
      assert.equal(page.button.title, 'Account menu for @vera-quill')
      // the portrait is what the header showed before: the initials, or the picture over them
      assert.equal(page.portrait.children.length, 1)
      assert.equal(page.portrait.children[0]?.className, 'avatar avatar-header')
      assert.equal(page.portrait.children[0]?.textContent, 'VQ')
      assert.equal(page.menu.hidden, true)
      assert.deepEqual(visibleEntries(page.menu), entries)
      assert.equal(page.form.getAttribute('action'), '/auth/sign-out')
      if (signedIn !== null) assert.equal(page.form.title, 'Sign out vera-quill')

      // the portrait toggles the menu
      page.button.dispatch('click')
      assert.equal(page.menu.hidden, false)
      assert.equal(page.button.getAttribute('aria-expanded'), 'true')
      assert.equal(menu.isOpen(), true)
      page.button.dispatch('click')
      assert.equal(page.menu.hidden, true)
      assert.equal(page.button.getAttribute('aria-expanded'), 'false')

      // Escape closes it and puts focus back on the portrait
      page.button.dispatch('click')
      page.handle.focus()
      const prevented = page.handle.dispatch('keydown', { key: 'Escape' })
      assert.equal(prevented, true)
      assert.equal(page.menu.hidden, true)
      assert.equal(fake.document.activeElement, page.button)
      // an Escape another part of the page already took leaves a closed menu alone, and a closed menu takes none
      assert.equal(page.handle.dispatch('keydown', { key: 'Escape' }), false)

      // a press inside keeps it open; a press outside closes it without moving focus
      page.button.dispatch('click')
      page.handle.dispatch('pointerdown')
      assert.equal(page.menu.hidden, false)
      page.elsewhere.focus()
      page.elsewhere.dispatch('pointerdown')
      assert.equal(page.menu.hidden, true)
      assert.equal(page.button.getAttribute('aria-expanded'), 'false')
      assert.equal(fake.document.activeElement, page.elsewhere)

      // a new viewer redraws the portrait and the handle; the same viewer rebuilds nothing
      const before = page.portrait.children[0]
      menu.update()
      assert.equal(page.portrait.children[0], before)
      viewer = person({ login: 'otto-brine', initials: 'OB' })
      menu.update()
      assert.equal(page.portrait.children[0]?.textContent, 'OB')
      assert.equal(page.handle.textContent, '@otto-brine')
      assert.equal(page.button.getAttribute('aria-label'), 'Account menu for @otto-brine')
    } finally {
      fake.restore()
    }
  })
}

// the header's elements in document order, each by the id or class that marks it
const headerOrder = (html: string): string[] => {
  const header = html.slice(html.indexOf('<header id="site-header"'), html.indexOf('</header>'))
  const marks = ['class="brand"', 'class="control repo"', 'class="spacer"', 'id="sync-status"', 'id="sync-live"', 'class="page-search"', 'id="auto-review"', 'id="notifications"', 'class="refresh-pause"', 'id="refresh"', 'id="pause"', 'id="theme"', 'id="account"']
  for (const mark of marks) assert.ok(header.includes(mark), `the header holds ${mark}`)
  return [...marks].sort((a, b) => header.indexOf(a) - header.indexOf(b))
}

test('the header reads brand, repository, sync status, search, robot, bell, the Refresh and Pause pair, theme, and the portrait last', async () => {
  const html = await read('index.html')
  assert.deepEqual(headerOrder(html), ['class="brand"', 'class="control repo"', 'class="spacer"', 'id="sync-status"', 'id="sync-live"', 'class="page-search"', 'id="auto-review"', 'id="notifications"', 'class="refresh-pause"', 'id="refresh"', 'id="pause"', 'id="theme"', 'id="account"'])
  const header = html.slice(html.indexOf('<header id="site-header"'), html.indexOf('</header>'))
  // the portrait's block closes the header
  assert.match(header, /<div id="account" class="account">[\s\S]*<\/div>\n\s*<\/div>\n$/)
  // Refresh and Pause share one wrapper and nothing else does
  const pair = header.slice(header.indexOf('<div class="refresh-pause">'), header.indexOf('id="theme"'))
  assert.match(pair, /^<div class="refresh-pause">\n\s*<button id="refresh" type="button" class="icon-button" aria-label="Refresh now" title="Refresh now">[\s\S]*<button id="pause" type="button" class="icon-button pause" aria-pressed="false" aria-label="Pause updates" title="Pause updates">[\s\S]*<\/button>\n\s*<\/div>\n\s*<button $/)
})

test('the repository link has no chevron, and still goes to the Repository field with its tooltip', async () => {
  const html = await read('index.html')
  const repo = html.slice(html.indexOf('<a class="control repo"'), html.indexOf('</a>', html.indexOf('<a class="control repo"')))
  assert.match(repo, /^<a class="control repo" href="\/settings\.html#repository" title="Change the repository in Settings">\n\s*<span id="repo-name">…<\/span>\n\s*$/)
  assert.doesNotMatch(repo, /<svg/)
})

test('viewing as, the Settings gear, and Sign out have left the header row for the portrait\'s menu', async () => {
  const html = await read('index.html')
  const header = html.slice(html.indexOf('<header id="site-header"'), html.indexOf('</header>'))
  assert.doesNotMatch(header, /viewing as|class="viewing-as"|id="viewer"/)
  assert.doesNotMatch(header, /aria-label="Settings"/)
  const account = header.slice(header.indexOf('<div id="account"'))
  assert.match(account, /^<div id="account" class="account">\n\s*<button id="account-button" type="button" class="account-button" aria-label="Account menu" title="Account menu" aria-expanded="false" aria-haspopup="dialog" aria-controls="account-menu" data-focus-key="account-button">\n\s*<span id="account-portrait" class="account-portrait"><\/span>\n\s*<\/button>/)
  const menu = account.slice(account.indexOf('<div id="account-menu"'))
  assert.match(menu, /^<div id="account-menu" class="account-menu" role="dialog" aria-label="Account" hidden>/)
  assert.match(menu, /<p id="account-handle" class="account-handle"><\/p>\n\s*<a class="account-item" href="\/settings\.html">Settings<\/a>\n\s*<form id="sign-out" class="sign-out" method="post" action="\/auth\/sign-out" hidden>\n\s*<button type="submit" class="account-item">Sign out<\/button>\n\s*<\/form>/)
  // the sign-out form is the menu's, and the page holds only the one
  assert.equal(html.split('id="sign-out"').length, 2)
  const app = await read('app.ts')
  assert.match(app, /import \{ createAccountMenu \} from '\.\/accountmenu\.ts'/)
  assert.match(app, /accountMenu\.update\(\)/)
  const render = await read('render.ts')
  assert.doesNotMatch(render, /byId\('viewer'\)/)
})

test('the auto-review button is the robot: a drawn still icon, the animation, and the amber dot, none of them read aloud', async () => {
  const html = await read('index.html')
  const start = html.indexOf('<button id="auto-review-button"')
  const button = html.slice(start, html.indexOf('</button>', start))
  assert.match(button, /^<button id="auto-review-button" type="button" class="icon-button auto-review-button" data-robot="resting" aria-label="Auto-review" title="Auto-review" aria-expanded="false" aria-haspopup="dialog" aria-controls="auto-review-popover" data-focus-key="auto-review-button">/)
  assert.match(button, /<svg class="robot-still" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"[^>]*aria-hidden="true" focusable="false">/)
  assert.match(button, /<img class="robot-working" src="\/robot-working\.webp" width="20" height="20" alt="" aria-hidden="true" loading="lazy" decoding="async">/)
  assert.match(button, /<span class="auto-review-dot" aria-hidden="true"><\/span>/)
  // no words on the button: its name and tooltip carry them
  assert.doesNotMatch(button.replace(/<[^>]+>/g, ''), /\S/)
})

test('the stylesheet plays the animation only while working and never under reduced motion, grays the resting robot, shows the dot only after a skip, and pairs Refresh with Pause', async () => {
  const css = await read('styles.css')
  const rule = (selector: string): string => {
    const at = css.indexOf(`${selector} {`)
    assert.ok(at >= 0, `styles.css has ${selector}`)
    return css.slice(at, css.indexOf('}', at))
  }
  assert.match(rule('.robot-working'), /display: none;/)
  assert.match(rule('.auto-review-button[data-robot=\'working\'] .robot-working'), /display: block;/)
  assert.match(rule('.auto-review-button[data-robot=\'working\'] .robot-still'), /display: none;/)
  assert.match(rule('.auto-review-button[data-robot=\'resting\']'), /color: var\(--muted\);/)
  assert.match(rule('.auto-review-dot'), /display: none;/)
  assert.match(rule('.auto-review-button[data-robot=\'skipped\'] .auto-review-dot'), /display: block;/)
  assert.match(rule('.auto-review-dot'), /background: var\(--amber-fg\);/)
  const reduced = css.slice(css.indexOf('/* reduced motion: the still robot in place of the animation */'))
  assert.match(reduced, /^\/\* reduced motion: the still robot in place of the animation \*\/\n@media \(prefers-reduced-motion: reduce\) \{\n\s+\.auto-review-button\[data-robot='working'\] \.robot-working \{\n\s+display: none;\n\s+\}\n\n\s+\.auto-review-button\[data-robot='working'\] \.robot-still \{\n\s+display: block;\n\s+\}\n\}/)
  // the pair sits closer together than the header's 16px gap
  assert.match(rule('.refresh-pause'), /display: flex;[\s\S]*gap: 4px;/)
  assert.match(rule('.sync-clock'), /vertical-align:/)
  // the old text-only button and the viewing-as styles are gone
  assert.doesNotMatch(css, /\.viewing-as|\.viewer-login|\.auto-review-button\[data-tone/)
})
