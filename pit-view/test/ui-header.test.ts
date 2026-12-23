// test/ui-header.test.ts
// the dashboard's header after the clutter cut (section 6 of DESIGN.md, Page structure): the sync status with its clock icon, the auto-review robot for each indicator state, the portrait's account menu with and without Sign out, and the markup that places them; every expected string is written out here, not built with the modules' own helpers
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AutoReviewView } from '../src/autoreview.ts'
import { defaultConfig, validateConfig } from '../src/config.ts'
import type { PersonView } from '../src/derive.ts'
import type { Sync } from '../src/poller.ts'
import { accountLabel, createAccountMenu } from '../public/accountmenu.ts'
import { popoverModel, robotState } from '../public/autoreviewbar.ts'
import { setTimeFormat } from '../public/format.ts'
import { releaseAnchor, releaseNotesHref, runningReleaseKey, runningVersion, showSignOut, showVersion } from '../public/instance.ts'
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

test('at a refreshSeconds of 900 the sync status reads "every 15m", shown as "/ 15m"', () => {
  // the interval as a config the config check accepts holds it, so this fails if 900 is ever refused
  const { refreshSeconds } = validateConfig({ ...defaultConfig(), refreshSeconds: 900 })
  const slow = syncStatus(sync({ refreshSeconds }), live)
  assert.equal(slow.text, 'updated 38s ago · every 15m')
  assert.deepEqual(slow.shown, { before: '', clock: true, after: '38s ago / 15m' })
  assert.deepEqual(syncStatus(sync({ refreshSeconds, lastSuccessAt: null, cycle: null }), live).shown, { before: 'not updated yet / 15m', clock: false, after: '' })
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
  const marks = ['class="brand"', 'class="control repo"', 'id="version"', 'class="spacer"', 'class="sync-group"', 'id="sync-status"', 'id="sync-live"', 'class="refresh-pause"', 'id="refresh"', 'id="pause"', 'class="page-search"', 'id="auto-review"', 'id="notifications"', 'id="theme"', 'id="account"']
  for (const mark of marks) assert.ok(header.includes(mark), `the header holds ${mark}`)
  return [...marks].sort((a, b) => header.indexOf(a) - header.indexOf(b))
}

test('the header reads brand, repository, its version, then, from the spacer on, search, sync status with the Refresh and Pause pair right after it, robot, bell, theme, and the portrait last, so the tab order follows what is seen', async () => {
  const html = await read('index.html')
  assert.deepEqual(headerOrder(html), ['class="brand"', 'class="control repo"', 'id="version"', 'class="spacer"', 'class="page-search"', 'class="sync-group"', 'id="sync-status"', 'id="sync-live"', 'class="refresh-pause"', 'id="refresh"', 'id="pause"', 'id="auto-review"', 'id="notifications"', 'id="theme"', 'id="account"'])
  const header = html.slice(html.indexOf('<header id="site-header"'), html.indexOf('</header>'))
  // the portrait's block closes the header
  assert.match(header, /<div id="account" class="account">[\s\S]*<\/div>\n\s*<\/div>\n$/)
  // Refresh and Pause share one wrapper and nothing else does, and it closes the sync status's group, which the robot follows
  const pair = header.slice(header.indexOf('<div class="refresh-pause">'), header.indexOf('<div id="auto-review"'))
  assert.match(pair, /^<div class="refresh-pause">\n\s*<button id="refresh" type="button" class="icon-button" aria-label="Refresh now" title="Refresh now">[\s\S]*<button id="pause" type="button" class="icon-button pause" aria-pressed="false" aria-label="Pause updates" title="Pause updates">[\s\S]*<\/button>\n\s*<\/div>\n\s*<\/div>\n\s*$/)
})

test('the page search comes straight after the spacer, the left-most of the right-hand items, and the sync status, its live region, and the Refresh and Pause pair are one group straight after it, the live region unchanged and the status first', async () => {
  const html = await read('index.html')
  const header = html.slice(html.indexOf('<header id="site-header"'), html.indexOf('</header>'))
  const group = header.slice(header.indexOf('<div class="sync-group">'), header.indexOf('<div class="refresh-pause">'))
  assert.match(group, /^<div class="sync-group">\n\s*<span id="sync-status" class="sync-status mono" data-tone="normal">connecting…<\/span>\n\s*<span id="sync-live" class="sr-only" aria-live="polite"><\/span>\n\s*$/)
  assert.match(header, /<div class="spacer"><\/div>\n\s*<div class="page-search" role="search">/)
  // the search's block closes, and the sync group opens, with nothing between them
  const search = header.slice(header.indexOf('<div class="page-search"'), header.indexOf('<div class="sync-group">'))
  assert.match(search, /^<div class="page-search" role="search">\n\s*<input id="page-search" [^>]*>\n\s*<button id="page-search-clear" [^>]*>\n\s*<svg [\s\S]*<\/svg>\n\s*<\/button>\n\s*<\/div>\n\s*$/)
  // one of each, so nothing else in the page answers to them
  for (const mark of ['class="sync-group"', 'id="sync-status"', 'id="sync-live"', 'class="refresh-pause"', 'id="refresh"', 'id="pause"']) assert.equal(html.split(mark).length, 2, `one ${mark}`)
})

test('the stylesheet sets the group\'s gap below the header\'s at every width and above the pair\'s own, and the phone rules still name the spacer, the search, and the header', async () => {
  const css = await read('styles.css')
  const rule = (selector: string, from = 0): string => {
    const at = css.indexOf(`${selector} {`, from)
    assert.ok(at >= 0, `styles.css has ${selector}`)
    return css.slice(at, css.indexOf('}', at))
  }
  const gap = (body: string): number[] => (body.match(/gap: ([^;]+);/)?.[1] ?? '').split(' ').map((part) => Number.parseInt(part, 10))
  const header = gap(rule('.site-header'))
  assert.deepEqual(header, [12, 16])
  const group = rule('.sync-group')
  assert.match(group, /display: flex;/)
  assert.match(group, /align-items: center;/)
  const [groupGap] = gap(group)
  assert.equal(groupGap, 6)
  const [pairGap] = gap(rule('.refresh-pause'))
  assert.equal(pairGap, 4)
  // the phone block: the header's gap tightens to 8px, which the group's gap stays under
  const phone = css.indexOf('/* phone width: the header and tiles wrap, the tables scroll in their boxes */')
  assert.ok(phone >= 0)
  const phoneGap = gap(rule('.site-header', phone))
  assert.deepEqual(phoneGap, [8])
  assert.ok(groupGap! < phoneGap[0]! && groupGap! < header[1]! && groupGap! > pairGap!)
  assert.match(rule('.site-header .spacer', phone), /display: none;/)
  assert.match(rule('.page-search', phone), /flex: 1 1 100%;/)
  // nothing positions the header's parts by their place in it
  assert.doesNotMatch(css, /\.site-header > [^{]*:(nth-child|first-child|last-child|nth-of-type)/)
  assert.doesNotMatch(css, /[\s;{]order:/)
})

// the RIFF chunks of a WebP file, in order; each frame (ANMF) with the chunks inside it
const webpChunks = (bytes: Buffer): { fourcc: string, inner: string[] }[] => {
  const chunks: { fourcc: string, inner: string[] }[] = []
  const list = (from: number, to: number): { fourcc: string, at: number, size: number }[] => {
    const found: { fourcc: string, at: number, size: number }[] = []
    for (let at = from; at + 8 <= to;) {
      const size = bytes.readUInt32LE(at + 4)
      found.push({ fourcc: bytes.subarray(at, at + 4).toString('latin1'), at, size })
      at += 8 + size + (size & 1)
    }
    return found
  }
  for (const chunk of list(12, bytes.length)) {
    // a frame's own 16 bytes of placement come before its chunks
    const inner = chunk.fourcc === 'ANMF' ? list(chunk.at + 24, chunk.at + 8 + chunk.size).map((each) => each.fourcc) : []
    chunks.push({ fourcc: chunk.fourcc, inner })
  }
  return chunks
}

test('the robot animation is 64 by 64 and 144 frames, every frame carrying its own alpha on a transparent canvas, so it sits on dark and light alike', async () => {
  const bytes = await readFile(join(publicDir, 'robot-working.webp'))
  assert.equal(bytes.subarray(0, 4).toString('latin1'), 'RIFF')
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8, 'the RIFF size covers the file')
  assert.equal(bytes.subarray(8, 16).toString('latin1'), 'WEBPVP8X')
  // the extended header's flags: alpha and animation
  assert.equal(bytes[20]! & 0x10, 0x10, 'the alpha flag is set')
  assert.equal(bytes[20]! & 0x02, 0x02, 'the animation flag is set')
  assert.deepEqual([1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)], [64, 64])
  const chunks = webpChunks(bytes)
  const anim = bytes.indexOf('ANIM', 12, 'latin1')
  assert.ok(anim > 0)
  // the canvas behind the frames is transparent (its color's alpha byte is 0), and the loop never ends (0)
  assert.equal(bytes[anim + 8 + 3], 0, 'the canvas background is transparent')
  assert.equal(bytes.readUInt16LE(anim + 12), 0, 'it loops forever')
  const frames = chunks.filter((chunk) => chunk.fourcc === 'ANMF')
  assert.equal(frames.length, 144)
  // a lossy frame (VP8) with no ALPH chunk beside it is opaque, a filled square behind the robot
  const opaque = frames.filter((frame) => !frame.inner.includes('ALPH') && !frame.inner.includes('VP8L')).length
  assert.equal(opaque, 0, 'no frame is opaque')
})

test('nothing in the stylesheet paints behind the robot or blends it into the header, and the skipped dot is ringed in the header\'s own surface token', async () => {
  const css = await read('styles.css')
  // every innermost rule, media queries included, whose selector names the robot
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((match) => /robot/.test(match[1]!))
  assert.equal(rules.length, 7)
  for (const [, selector, body] of rules) assert.doesNotMatch(body!, /background|border-radius|mix-blend-mode|filter|isolation|opacity/, (selector ?? '').trim())
  const dot = css.slice(css.indexOf('.auto-review-dot {'), css.indexOf('}', css.indexOf('.auto-review-dot {')))
  assert.match(dot, /box-shadow: 0 0 0 2px var\(--surface\);/)
  // the token the ring uses is the one the header and its buttons sit on, defined for both themes
  assert.match(css, /--surface: light-dark\([^,]+, [^)]+\);/)
  assert.match(css.slice(css.indexOf('.site-header {'), css.indexOf('}', css.indexOf('.site-header {'))), /background: var\(--surface\);/)
  // the still robot draws in the text color: gray at rest, ink otherwise, both tokens
  assert.match(css.slice(css.indexOf('.auto-review-button[data-robot=\'resting\'] {')), /^[^}]*color: var\(--muted\);/)
})

test('the repository link has no chevron, and still goes to the Repository field with its tooltip', async () => {
  const html = await read('index.html')
  const repo = html.slice(html.indexOf('<a class="control repo"'), html.indexOf('</a>', html.indexOf('<a class="control repo"')))
  assert.match(repo, /^<a class="control repo" href="\/settings\.html#general\/f-repo" title="Change the repository in Settings">\n\s*<span id="repo-name">…<\/span>\n\s*$/)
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
  assert.match(menu, /<p id="account-handle" class="account-handle"><\/p>\n\s*<a class="account-item" href="\/reports">Reports<\/a>\n\s*<a class="account-item" href="\/settings\.html">Settings<\/a>\n\s*<form id="sign-out" class="sign-out" method="post" action="\/auth\/sign-out" hidden>\n\s*<button type="submit" class="account-item">Sign out<\/button>\n\s*<\/form>/)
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

test('the version label sits just right of the repository link, outside it, and on Settings and the release notes after the title and instance badge, a link to the release notes hidden until the page reads a version', async () => {
  const html = await read('index.html')
  const label = '<a id="version" class="version-label" href="/release-notes.html" hidden></a>'
  // the link and the label are one group, so they wrap together; the label is not part of the repository's link
  assert.match(html, new RegExp(`<div class="repo-group">\\n\\s*<a class="control repo" href="/settings\\.html#general/f-repo" title="Change the repository in Settings">\\n\\s*<span id="repo-name">…</span>\\n\\s*</a>\\n\\s*${label}\\n\\s*</div>\\n\\s*<nav id="site-nav" class="site-nav" aria-label="Pages" hidden></nav>\\n\\s*<div class="spacer"></div>`))
  const settings = await read('settings.html')
  assert.match(settings, new RegExp(`<h1 class="page-title">Settings</h1>\\n\\s*<span id="instance" class="instance-badge mono"[^>]*hidden></span>\\n\\s*${label}\\n\\s*<div class="spacer"></div>`))
  const notes = await read('release-notes.html')
  assert.match(notes, new RegExp(`<h1 class="page-title">Release notes</h1>\\n\\s*<span id="instance" class="instance-badge mono"[^>]*hidden></span>\\n\\s*${label}\\n\\s*<div class="spacer"></div>`))
  for (const [name, page] of [['index.html', html], ['settings.html', settings], ['release-notes.html', notes]] as const) assert.equal(page.split('id="version"').length, 2, name)
  // each page fills it at load
  for (const name of ['app.ts', 'settings.ts', 'releasenotes.ts']) {
    const source = await read(name)
    assert.match(source, /import \{[^}]*\bshowVersion\b[^}]*\} from '\.\/instance\.ts'/, name)
    assert.match(source, /^showVersion\(document\)$/m, name)
  }
  // main hands the server the committed log beside src/
  const server = await readFile(join(import.meta.dirname, '..', 'src', 'server.ts'), 'utf8')
  assert.match(server, /releaseLogPath: fileURLToPath\(new URL\(`\.\.\/\$\{releaseLogName\}`, import\.meta\.url\)\)/)
})

test('the version label is smaller than the repository name and in the secondary text token, which has a light and a dark half', async () => {
  const css = await read('styles.css')
  const rule = (selector: string, from = 0): string => {
    const at = css.indexOf(`${selector} {`, from)
    assert.ok(at >= 0, selector)
    return css.slice(at, css.indexOf('}', at))
  }
  const label = rule('.version-label')
  assert.match(label, /color: var\(--muted\);/)
  assert.match(label, /font-size: 12px;/)
  assert.doesNotMatch(label, /#|rgb|hsl/)
  // the repository's name is the control's 13px
  assert.match(rule('.control,\n.icon-button,\n.button'), /font: 500 13px var\(--font-ui\);/)
  assert.match(css, /--muted: light-dark\(#[0-9A-F]{6}, #[0-9A-F]{6}\);/)
  assert.match(css, /\.version-label\[hidden\] \{\s*display: none;\s*\}/)
  // the group holds them 8px apart at every width and never lets the label wrap away from the name
  assert.match(rule('.repo-group'), /display: flex;\s*align-items: center;\s*gap: 8px;/)
  assert.doesNotMatch(css, /\.repo-group \{[^}]*flex-wrap: wrap/)
  // never wider than the header: the group and the link may shrink, the name ends in an ellipsis, and the label never shrinks
  assert.match(rule('.repo-group'), /min-width: 0;\s*max-width: 100%;/)
  assert.match(rule('.repo-group .repo'), /min-width: 0;/)
  assert.match(rule('#repo-name'), /min-width: 0;\s*overflow: hidden;\s*text-overflow: ellipsis;\s*white-space: nowrap;/)
  assert.match(label, /flex: none;/)
  assert.doesNotMatch(label, /margin/)
})

test('the label shows the version the server wrote into the page, links to that release\'s own card on the release notes page, with a tooltip that says it opens the release notes, and stays hidden without one', () => {
  const label = { hidden: true, title: '', textContent: '', href: '/release-notes.html', setAttribute(name: string, value: string) { if (name === 'href') this.href = value } }
  const doc = (content: string | null, key: string | null = null) => ({
    querySelector: (selector: string) => {
      const value = selector === 'meta[name="pit-view-version"]' ? content : selector === 'meta[name="pit-view-release"]' ? key : null
      return value === null ? null : { getAttribute: (name: string) => name === 'content' ? value : null }
    },
    getElementById: (id: string) => id === 'version' ? label : null,
  }) as unknown as Document
  const shown = () => ({ hidden: label.hidden, title: label.title, textContent: label.textContent, href: label.href })
  assert.equal(runningVersion(doc(null)), null)
  showVersion(doc(null))
  assert.deepEqual(shown(), { hidden: true, title: '', textContent: '', href: '/release-notes.html' })
  showVersion(doc(''))
  assert.equal(label.hidden, true)
  assert.equal(runningVersion(doc('v 2026 Dec 15 (2)')), 'v 2026 Dec 15 (2)')
  // the day's second entry links to its own card, by its key, not to the day's first
  showVersion(doc('v 2026 Dec 15 (2)', '2'))
  assert.deepEqual(shown(), { hidden: false, title: 'Pit View v 2026 Dec 15 (2), the release this server is running. Open the release notes', textContent: 'v 2026 Dec 15 (2)', href: '/release-notes.html#release-2' })
  showVersion(doc('v 2026 Dec 15', '1'))
  assert.equal(label.href, '/release-notes.html#release-1')
  // without a usable key it opens the page at its top
  for (const key of [null, '', '0', '-1', '2x', '1.5', '#release-1']) {
    assert.equal(runningReleaseKey(doc('v 2026 Dec 15', key)), null, String(key))
    showVersion(doc('v 2026 Dec 15', key))
    assert.equal(label.href, '/release-notes.html', String(key))
  }
  assert.equal(runningReleaseKey(doc('v 2026 Dec 15', '12')), 12)
  assert.equal(releaseNotesHref(12), '/release-notes.html#release-12')
  assert.equal(releaseAnchor(12), 'release-12')
})
