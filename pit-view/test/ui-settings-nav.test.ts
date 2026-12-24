// test/ui-settings-nav.test.ts
// the Settings page's panes: the pure rules in public/settings-nav.ts, and the page driven through the real public/settings.ts against test/fake-dom.ts (panes, the sidebar and phone select, the address, marks, the save bar, Find a setting, and More). Expected values are literals written here
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { fieldId, toForm } from '../public/settings-form.ts'
import { slotControls } from '../public/models-form.ts'
import { defaultPane, dirtyPanes, errorCounts, findSettings, legacyAnchors, opensFind, paneOfField, panes, parseRoute, routeHash, settingEntries } from '../public/settings-nav.ts'
import { installFakeBrowser, press, tick, typeInto } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const settingsHtml = readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8')

// the pure rules

test('the panes are eleven, in sidebar order, with Reviews, Models, Auto-review, Fix router, and Work queue under Agent', () => {
  assert.deepEqual(panes.map((pane) => [pane.name, pane.title, pane.group]), [
    ['general', 'General', null], ['people', 'People and tickets', null], ['dashboard', 'Dashboard', null],
    ['reviews', 'Reviews', 'Agent'], ['models', 'Models', 'Agent'], ['auto-review', 'Auto-review', 'Agent'], ['fix-router', 'Fix router', 'Agent'], ['work-queue', 'Work queue', 'Agent'],
    ['notifications', 'Notifications', null], ['status', 'Keys and status', null], ['maintenance', 'Maintenance', null],
  ])
  assert.equal(defaultPane, 'general')
  // every pane has its section in the page
  for (const pane of panes) assert.ok(settingsHtml.includes(`<section id="pane-${pane.name}" class="pane" data-pane="${pane.name}"`), pane.name)
})

test('a route opens a pane, and a pane and an element; an old card anchor opens the pane that holds the card; anything else opens General', () => {
  assert.deepEqual(parseRoute('#models'), { pane: 'models', target: null })
  assert.deepEqual(parseRoute('models'), { pane: 'models', target: null })
  assert.deepEqual(parseRoute('#reviews/f-cloneDir'), { pane: 'reviews', target: 'f-cloneDir' })
  assert.deepEqual(parseRoute('#reviews/'), { pane: 'reviews', target: null })
  assert.deepEqual(parseRoute('#auto-review/f-autoDay-mon'), { pane: 'auto-review', target: 'f-autoDay-mon' })
  // the header's repo button and the dashboard's Actions link from before the panes
  assert.deepEqual(parseRoute('#repository'), { pane: 'general', target: 'f-repo' })
  assert.deepEqual(parseRoute('#actions'), { pane: 'dashboard', target: 'f-actionsWorkflows' })
  assert.deepEqual(parseRoute('#behavior'), { pane: 'general', target: null })
  assert.deepEqual(parseRoute('#agent'), { pane: 'reviews', target: 'f-showAgentColumn' })
  assert.deepEqual(parseRoute('#tickets'), { pane: 'people', target: 'tickets-group' })
  assert.deepEqual(parseRoute('#openrouter'), { pane: 'status', target: 'openrouter-group' })
  // an old anchor with a target keeps that target
  assert.deepEqual(parseRoute('#agent/f-cloneDir'), { pane: 'reviews', target: 'f-cloneDir' })
  assert.deepEqual(parseRoute(''), { pane: 'general', target: null })
  assert.deepEqual(parseRoute('#nowhere'), { pane: 'general', target: null })
  // a malformed escape is read as written, never thrown
  assert.deepEqual(parseRoute('#%E0%A4%A'), { pane: 'general', target: null })
  assert.deepEqual(parseRoute('#reviews%2Ff-cloneDir'), { pane: 'reviews', target: 'f-cloneDir' })
  assert.equal(routeHash('models'), 'models')
  assert.equal(routeHash('reviews', 'f-cloneDir'), 'reviews/f-cloneDir')
  // every target an old anchor names is in the page
  for (const [anchor, route] of Object.entries(legacyAnchors)) {
    if (route.target !== null) assert.ok(settingsHtml.includes(`id="${route.target}"`), anchor)
  }
})

test('every link into Settings the app writes uses a pane route, never an old card anchor, and lands on an element in the pane it names', () => {
  const found: string[] = []
  for (const folder of ['../public/', '../src/']) {
    const dir = new URL(folder, import.meta.url)
    for (const name of readdirSync(dir)) {
      if (!/\.(ts|html)$/.test(name) || name.startsWith('settings')) continue
      const text = readFileSync(new URL(name, dir), 'utf8')
      for (const match of text.matchAll(/settings\.html#([A-Za-z0-9/_-]+)/g)) found.push(`${name}#${match[1] ?? ''}`)
    }
  }
  assert.deepEqual(found.sort(), ['autoreviewmenu.ts#auto-review', 'queuemenu.ts#work-queue', 'routermenu.ts#fix-router', 'sidebar.ts#general/f-repo', 'workflowsection.ts#dashboard/f-actionsWorkflows'])
  for (const link of found) {
    const hash = link.slice(link.indexOf('#'))
    // a route that reads back as written is a pane route; an old anchor reads back as the pane it maps to
    const route = parseRoute(hash)
    assert.equal(routeHash(route.pane, route.target), hash.slice(1), `${link} is a pane route as written`)
    if (route.target !== null) {
      const at = settingsHtml.indexOf(`id="${route.target}"`)
      assert.notEqual(at, -1, link)
      assert.equal([...settingsHtml.slice(0, at).matchAll(/<section id="pane-([a-z-]+)"/g)].pop()?.[1], route.pane, link)
    }
  }
})

test('each form field opens the pane it sits in', () => {
  const cases: [string, string][] = [
    ['repo', 'general'], ['viewer', 'general'], ['refreshSeconds', 'general'], ['idleMinutes', 'general'], ['todayStartsAt', 'general'], ['density', 'general'], ['timeFormat', 'general'],
    ['people.2.login', 'people'], ['tickets.0.pattern', 'people'], ['bots', 'people'],
    ['actionsWorkflows', 'dashboard'],
    ['showAgentColumn', 'reviews'], ['cloneDir', 'reviews'], ['reportsDir', 'reviews'], ['maxConcurrentReviews', 'reviews'], ['autoConcurrency', 'reviews'], ['selfReviewOverCap', 'reviews'], ['extraReviewInstructions', 'reviews'],
    ['models.registry', 'models'], ['models.slots.review.1', 'models'], ['models.fallback', 'models'],
    ['autoEnabled', 'auto-review'], ['autoDays', 'auto-review'], ['autoDay.mon', 'auto-review'], ['autoFrom', 'auto-review'], ['autoInterval', 'auto-review'], ['autoPostOthers', 'auto-review'], ['autoDailyLimit', 'auto-review'],
    ['notifyEnabled', 'notifications'], ['notifyKinds', 'notifications'],
  ]
  for (const [field, pane] of cases) assert.equal(paneOfField(field as never), pane, field)
  // every field that sits in the page sits in the pane paneOfField names
  for (const [field, pane] of cases) {
    const id = `f-${field.split('.')[0] ?? ''}`
    const at = settingsHtml.indexOf(`id="${id}"`)
    if (at === -1 || field.includes('.')) continue
    const holder = [...settingsHtml.slice(0, at).matchAll(/<section id="pane-([a-z-]+)"/g)].pop()?.[1]
    assert.equal(holder, pane, `${field} is in the ${pane} pane`)
  }
})

const baseConfig = (): Config => ({ ...defaultConfig(), repo: 'octo-example/orbit', viewer: 'vera-quill', cloneDir: '~/dev/orbit' })

test('a pane is marked as changed exactly when a save would change what it edits, and Concurrent auto-reviews marks Reviews, not Auto-review', () => {
  const saved = baseConfig()
  const form = toForm(saved, () => 'id')
  assert.deepEqual(dirtyPanes(form, saved), [])
  assert.deepEqual(dirtyPanes({ ...form, density: 'compact' }, saved), ['general'])
  assert.deepEqual(dirtyPanes({ ...form, bots: 'renovate' }, saved), ['people'])
  assert.deepEqual(dirtyPanes({ ...form, cloneDir: '~/dev/other' }, saved), ['reviews'])
  assert.deepEqual(dirtyPanes({ ...form, autoConcurrency: '2', maxConcurrentReviews: '3' }, saved), ['reviews'])
  assert.deepEqual(dirtyPanes({ ...form, autoDailyLimit: '4' }, saved), ['auto-review'])
  assert.deepEqual(dirtyPanes({ ...form, notifyEnabled: true }, saved), ['notifications'])
  // several panes come back in sidebar order, whatever order they were changed in
  assert.deepEqual(dirtyPanes({ ...form, notifyEnabled: true, autoDailyLimit: '4', repo: 'octo-example/other' }, saved), ['general', 'auto-review', 'notifications'])
  // a change that saves the same text is no change, as isDirty reads it
  assert.deepEqual(dirtyPanes({ ...form, repo: ' octo-example/orbit ' }, saved), [])
})

test('the errors shown on fields are counted by the pane they sit in; an error with no field is the summary\'s alone', () => {
  assert.deepEqual(errorCounts([]), {})
  assert.deepEqual(errorCounts([
    { field: 'repo', message: 'x' }, { field: 'autoConcurrency', message: 'x' }, { field: 'cloneDir', message: 'x' },
    { field: 'models.slots.stack', message: 'x' }, { field: null, message: 'x' },
  ]), { general: 1, reviews: 2, models: 1 })
})

const noHints = (_target: string | null): string => ''

test('Find a setting matches every word, ignoring case, in a label, its hint, its pane, or the pane\'s other names, labels holding the whole query first, at most twelve', () => {
  const labels = (query: string, hintOf = noHints): string[] => findSettings(settingEntries, query, hintOf).map((entry) => entry.label)
  assert.deepEqual(labels(''), [])
  assert.deepEqual(labels('   '), [])
  assert.deepEqual(labels('CLONE'), ['Clone folder'])
  // labels holding the query come before entries found only by their pane or its other names
  assert.deepEqual(labels('concurrent').slice(0, 2), ['Concurrent reviews', 'Concurrent auto-reviews'])
  assert.deepEqual(labels('daily'), ['Daily limit'])
  // a word of the pane's other names finds the pane's entries: "agent" is the Reviews pane's old card, and finds its settings after the Agent column itself
  assert.equal(labels('agent')[0], 'Agent column')
  assert.ok(labels('agent').includes('Clone folder'))
  // the old Behavior card's settings are found by its name
  assert.ok(labels('behavior').includes('Time format'))
  // no alias repeats a word of a label, so a search for one setting lists that setting, not its whole pane; agent alone does, since it is the old card's name and a search for it should list the whole card
  for (const pane of panes) {
    for (const alias of pane.aliases.filter((one) => one !== 'agent')) {
      for (const entry of settingEntries) assert.ok(!entry.label.toLowerCase().includes(alias), `${pane.name}'s alias ${alias} is in the label ${entry.label}`)
    }
  }
  // every word must match
  assert.deepEqual(labels('clone daily'), [])
  // a hint's words find its entry
  assert.deepEqual(labels('gh token', (target) => target === 'f-viewer' ? 'Uses gh\'s own token' : ''), ['Viewing as'])
  assert.ok(labels('review').length <= 12)
})

test('the / key opens Find a setting, unless a field is being typed in or a modifier is held', () => {
  assert.equal(opensFind('/', false, false), true)
  assert.equal(opensFind('/', true, false), false)
  assert.equal(opensFind('/', false, true), false)
  assert.equal(opensFind('?', false, false), false)
})

test('every entry Find a setting can open is in the page, in the pane it names', () => {
  for (const entry of settingEntries) {
    if (entry.target === null) continue
    const at = settingsHtml.indexOf(`id="${entry.target}"`)
    assert.notEqual(at, -1, entry.label)
    const holder = [...settingsHtml.slice(0, at).matchAll(/<section id="pane-([a-z-]+)"/g)].pop()?.[1]
    assert.equal(holder, entry.pane, entry.label)
  }
})

// the page

const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

type Page = {
  by: (id: string) => FakeElement
  q: (selector: string) => FakeElement | null
  puts: Record<string, unknown>[]
  save: () => Promise<void>
  focused: () => string
  hash: () => string
  go: (hash: string) => void
  key: (target: FakeElement, key: string, extra?: Record<string, unknown>) => boolean
  shown: () => string[]
}

let imports = 0
const withPage = async (stored: Record<string, unknown>, check: (page: Page) => Promise<void>, options: { hash?: string, put?: { status: number, body: unknown }, requests?: string[] } = {}): Promise<void> => {
  const puts: Record<string, unknown>[] = []
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    const url = String(input)
    options.requests?.push(url)
    if (url === '/api/config' && init?.method === 'PUT') {
      puts.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      const put = options.put ?? { status: 200, body: JSON.parse(String(init.body)) }
      return answer(put.status, put.body)
    }
    if (url === '/api/config') return answer(200, stored)
    return answer(404, {})
  }) as typeof fetch, options.hash ?? '')
  try {
    fake.document.loadPage(settingsHtml)
    imports += 1
    const target = new URL('../public/settings.ts', import.meta.url)
    target.search = `?nav=${imports}`
    await import(target.href)
    await settle()
    const by = (id: string): FakeElement => fake.document.getElementById(id) as FakeElement
    await check({
      by,
      q: (selector) => fake.document.querySelector(selector),
      puts,
      save: async () => {
        by('settings-form').dispatch('submit')
        await settle()
      },
      focused: () => fake.document.activeElement?.id ?? '',
      hash: () => fake.window.location.hash.replace(/^#/, ''),
      go: (hash) => {
        fake.window.location.hash = hash
        fake.window.fire('hashchange')
      },
      key: (on, key, extra = {}) => on.dispatch('keydown', { key, ...extra }),
      shown: () => fake.document.querySelectorAll('.pane').filter((pane) => !pane.hidden).map((pane) => pane.dataset.pane ?? ''),
    })
  } finally {
    fake.restore()
  }
}

const stored = (): Record<string, unknown> => ({ ...baseConfig() })

test('the page opens on General with the sidebar and the phone\'s select listing every pane, Reviews, Models, and Auto-review under Agent, and no save bar', async () => {
  await withPage(stored(), async (page) => {
    assert.deepEqual(page.shown(), ['general'])
    assert.equal(page.q('.nav-link[data-pane="general"]')?.getAttribute('aria-current'), 'page')
    assert.equal(page.q('.nav-link[data-pane="models"]')?.getAttribute('aria-current'), null)
    const links = page.by('settings-nav-list').querySelectorAll('.nav-link')
    assert.deepEqual(links.map((link) => link.dataset.pane), ['general', 'people', 'dashboard', 'reviews', 'models', 'auto-review', 'fix-router', 'work-queue', 'notifications', 'status', 'maintenance'])
    // a screen reader hears the group with the pane's name
    assert.equal(page.q('.nav-link[data-pane="models"] .nav-name')?.textContent, 'Agent: Models')
    assert.deepEqual(page.by('settings-nav-list').querySelectorAll('.nav-group').map((item) => item.textContent), ['Agent'])
    assert.deepEqual(page.by('settings-pane-select').querySelectorAll('option').map((option) => option.textContent), ['General', 'People and tickets', 'Dashboard', 'Reviews', 'Models', 'Auto-review', 'Fix router', 'Work queue', 'Notifications', 'Keys and status', 'Maintenance'])
    assert.equal(page.by('settings-pane-select').value, 'general')
    assert.equal(page.by('save-bar').hidden, true)
    // the address names no pane until one is picked, and a first load moves no focus
    assert.equal(page.hash(), '')
    assert.notEqual(page.focused(), 'pane-general-heading')
  })
})

test('a sidebar link shows its pane alone, marks it current, writes its route, and moves focus to its heading', async () => {
  await withPage(stored(), async (page) => {
    press(page.q('.nav-link[data-pane="models"]') as FakeElement)
    assert.deepEqual(page.shown(), ['models'])
    assert.equal(page.q('.nav-link[data-pane="models"]')?.getAttribute('aria-current'), 'page')
    assert.equal(page.q('.nav-link[data-pane="general"]')?.getAttribute('aria-current'), null)
    assert.equal(page.hash(), 'models')
    assert.equal(page.focused(), 'pane-models-heading')
    assert.equal(page.by('settings-pane-select').value, 'models')
    // the hashchange the page caused does not move focus a second time
    page.by('f-repo').focus()
    page.go('#models')
    assert.equal(page.focused(), 'f-repo')
    // a later change of the address that the page did not make does move it
    page.go('#reviews')
    assert.equal(page.focused(), 'pane-reviews-heading')
  })
})

test('the phone\'s select opens the pane it names and leaves focus on the select', async () => {
  await withPage(stored(), async (page) => {
    const select = page.by('settings-pane-select')
    select.focus()
    select.value = 'auto-review'
    select.dispatch('change')
    assert.deepEqual(page.shown(), ['auto-review'])
    assert.equal(page.hash(), 'auto-review')
    assert.equal(page.focused(), 'settings-pane-select')
  })
})

test('the address opens a pane, a pane at a field, and an old card anchor, on load and when it changes', async () => {
  await withPage(stored(), async (page) => {
    assert.deepEqual(page.shown(), ['reviews'])
    assert.equal(page.focused(), 'f-cloneDir')
  }, { hash: '#reviews/f-cloneDir' })
  // the header's old repo link lands in the Repository field
  await withPage(stored(), async (page) => {
    assert.deepEqual(page.shown(), ['general'])
    assert.equal(page.focused(), 'f-repo')
  }, { hash: '#repository' })
  // the dashboard's old Actions link
  await withPage(stored(), async (page) => {
    assert.deepEqual(page.shown(), ['dashboard'])
    assert.equal(page.focused(), 'f-actionsWorkflows')
  }, { hash: '#actions' })
  // a bare pane on load opens it and moves no focus
  await withPage(stored(), async (page) => {
    assert.deepEqual(page.shown(), ['notifications'])
    assert.notEqual(page.focused(), 'pane-notifications-heading')
  }, { hash: '#notifications' })
  // Back and Forward, or an edited address, open what it names
  await withPage(stored(), async (page) => {
    page.go('#auto-review/f-autoDailyLimit')
    assert.deepEqual(page.shown(), ['auto-review'])
    assert.equal(page.focused(), 'f-autoDailyLimit')
    page.go('#status')
    assert.deepEqual(page.shown(), ['status'])
    assert.equal(page.focused(), 'pane-status-heading')
    // a group is scrolled to, not focused
    page.go('#people/tickets-group')
    assert.deepEqual(page.shown(), ['people'])
    assert.ok(page.by('tickets-group').scrolled.length > 0)
  })
})

test('the save bar shows only with something to say, names each pane with changes as a link, and the sidebar marks the same panes', async () => {
  await withPage(stored(), async (page) => {
    const dot = (pane: string): boolean | undefined => page.q(`.nav-link[data-pane="${pane}"] .nav-dirty`)?.hidden
    assert.equal(page.by('save-bar').hidden, true)
    typeInto(page.by('f-repo'), 'octo-example/other')
    assert.equal(page.by('save-bar').hidden, false)
    assert.equal(page.by('save-status').textContent, 'Unsaved changes in General.')
    assert.equal(dot('general'), false)
    assert.equal(dot('reviews'), true)
    typeInto(page.by('f-cloneDir'), '~/dev/other')
    assert.equal(page.by('save-status').textContent, 'Unsaved changes in General and Reviews.')
    typeInto(page.by('f-autoDailyLimit'), '4')
    assert.equal(page.by('save-status').textContent, 'Unsaved changes in General, Reviews, and Auto-review.')
    // the phone's select says it in words
    assert.equal(page.q('#settings-pane-select option[value="reviews"]')?.textContent, 'Reviews · unsaved')
    // a pane's link in the bar opens it at its top
    const links = page.by('save-status').querySelectorAll('a')
    assert.deepEqual(links.map((link) => link.getAttribute('href')), ['#general', '#reviews', '#auto-review'])
    press(links[1] as FakeElement)
    assert.deepEqual(page.shown(), ['reviews'])
    assert.equal(page.focused(), 'pane-reviews-heading')
    // putting a field back clears its pane's mark
    typeInto(page.by('f-cloneDir'), '~/dev/orbit')
    assert.equal(dot('reviews'), true)
    assert.equal(page.by('save-status').textContent, 'Unsaved changes in General and Auto-review.')
    // a save says so, and the bar stays to say it
    await page.save()
    assert.equal(page.puts.length, 1)
    assert.match(page.by('save-status').textContent, /^Saved at /)
    assert.equal(page.by('save-bar').hidden, false)
    assert.equal(dot('general'), true)
  })
})

test('a refused save counts the problems on each pane in the sidebar, links the first three in the save bar, and a link opens the field\'s pane at the field', async () => {
  await withPage(stored(), async (page) => {
    typeInto(page.by('f-repo'), 'not a repo')
    typeInto(page.by('f-cloneDir'), 'relative/path')
    typeInto(page.by('f-autoDailyLimit'), '-1')
    typeInto(page.by('f-maxConcurrentReviews'), '0')
    await page.save()
    assert.deepEqual(page.puts, [], 'nothing is sent')
    const count = (pane: string): string | undefined => {
      const badge = page.q(`.nav-link[data-pane="${pane}"] .nav-count`)
      return badge?.hidden === true ? undefined : badge?.textContent
    }
    assert.equal(count('general'), '1 problem')
    assert.equal(count('reviews'), '2 problems')
    assert.equal(count('auto-review'), '1 problem')
    assert.equal(count('models'), undefined)
    assert.equal(page.q('#settings-pane-select option[value="reviews"]')?.textContent, 'Reviews · unsaved · 2 problems')
    const bar = page.by('save-errors')
    assert.equal(bar.hidden, false)
    assert.match(bar.textContent, /^4 problems: .+, .+, .+, and 1 more\.$/)
    const link = bar.querySelectorAll('a').find((one) => one.getAttribute('href') === '#auto-review/f-autoDailyLimit') ?? bar.querySelectorAll('a')[0] as FakeElement
    const href = link.getAttribute('href') ?? ''
    press(link)
    const [pane, field] = href.slice(1).split('/')
    assert.deepEqual(page.shown(), [pane])
    assert.equal(page.focused(), field)
    // fixing every field clears the counts and the bar's problems
    typeInto(page.by('f-repo'), 'octo-example/orbit')
    typeInto(page.by('f-cloneDir'), '~/dev/orbit')
    typeInto(page.by('f-autoDailyLimit'), '10')
    typeInto(page.by('f-maxConcurrentReviews'), '2')
    assert.equal(count('reviews'), undefined)
    assert.equal(page.by('save-errors').hidden, true)
  })
})

test('Find a setting lists the matches in place of the sidebar, Enter opens the first at its field, Escape clears it, and / focuses it from anywhere but a field', async () => {
  await withPage(stored(), async (page) => {
    const find = page.by('settings-find')
    typeInto(find, 'clone')
    assert.equal(page.by('settings-nav-list').hidden, true)
    assert.equal(page.by('settings-find-results').hidden, false)
    const items = page.by('settings-find-results').querySelectorAll('a')
    assert.equal(items[0]?.textContent, 'Clone folderReviews')
    assert.equal(items[0]?.getAttribute('href'), '#reviews/f-cloneDir')
    // Enter opens the first match, never submits the form, and clears the search
    assert.equal(page.key(find, 'Enter'), true)
    assert.deepEqual(page.shown(), ['reviews'])
    assert.equal(page.focused(), 'f-cloneDir')
    assert.equal(find.value, '')
    assert.equal(page.by('settings-nav-list').hidden, false)
    assert.deepEqual(page.puts, [])
    // no match says so
    typeInto(find, 'zzzz')
    assert.equal(page.by('settings-find-none').hidden, false)
    assert.equal(page.by('settings-find-results').hidden, true)
    assert.equal(page.key(find, 'Escape'), true)
    assert.equal(find.value, '')
    assert.equal(page.by('settings-find-none').hidden, true)
    // a click on a match opens it
    typeInto(find, 'daily limit')
    press(page.by('settings-find-results').querySelectorAll('a')[0] as FakeElement)
    assert.deepEqual(page.shown(), ['auto-review'])
    assert.equal(page.focused(), 'f-autoDailyLimit')
    // / from the page focuses the search; typed in a field it is just a character
    page.by('pane-auto-review-heading').focus()
    assert.equal(page.key(page.by('pane-auto-review-heading'), '/'), true)
    assert.equal(page.focused(), 'settings-find')
    page.by('f-cloneDir').focus()
    assert.equal(page.key(page.by('f-cloneDir'), '/'), false)
    assert.equal(page.focused(), 'f-cloneDir')
    page.by('pane-auto-review-heading').focus()
    assert.equal(page.key(page.by('pane-auto-review-heading'), '/', { metaKey: true }), false)
  })
})

test('a More button shows and hides the rest of its hint, and says which it will do', async () => {
  await withPage(stored(), async (page) => {
    const button = page.by('f-cloneDir-more-btn')
    const more = page.by('f-cloneDir-more')
    assert.equal(more.hidden, true)
    assert.equal(button.getAttribute('aria-expanded'), 'false')
    assert.equal(button.getAttribute('aria-controls'), 'f-cloneDir-more')
    press(button)
    assert.equal(more.hidden, false)
    assert.equal(button.getAttribute('aria-expanded'), 'true')
    assert.equal(button.textContent, 'Less')
    press(button)
    assert.equal(more.hidden, true)
    assert.equal(button.textContent, 'More')
  })
  // the rest of a hint stays in the field's description, hidden or not
  assert.match(settingsHtml, /<input id="f-cloneDir" [^>]*aria-describedby="f-cloneDir-hint">/)
  assert.match(settingsHtml, /<p id="f-cloneDir-hint" class="hint">[^<]*<button id="f-cloneDir-more-btn"[^>]*>More<\/button><span id="f-cloneDir-more" class="more-text" hidden>/)
})

test('each pane\'s Reset to defaults is disabled at its defaults and named by its pane; General, People, Dashboard, Keys and status, and Maintenance reset nothing they should not', async () => {
  await withPage(stored(), async (page) => {
    for (const pane of ['general', 'reviews', 'models', 'auto-review', 'fix-router', 'work-queue', 'notifications']) assert.equal(page.by(`reset-${pane}`).disabled, true, pane)
    assert.equal(page.by('reset-general').getAttribute('aria-label'), 'Reset General to defaults')
    tick(page.by('f-showAgentColumn'))
    assert.equal(page.by('reset-reviews').disabled, false)
    press(page.by('reset-reviews'))
    assert.equal(page.by('f-showAgentColumn').checked, false)
    assert.equal(page.by('reset-reviews').disabled, true)
    // the repository and viewer are not defaults to go back to
    typeInto(page.by('f-repo'), 'octo-example/other')
    assert.equal(page.by('reset-general').disabled, true)
  })
  for (const pane of ['people', 'dashboard', 'status', 'maintenance']) assert.doesNotMatch(settingsHtml, new RegExp(`id="reset-${pane}"`), pane)
})

test('Maintenance\'s cleanup item is preview-only: Preview shows and hides what is still to be decided, Clean up is disabled with its reason, and neither asks the server for anything or marks the pane', async () => {
  const requests: string[] = []
  await withPage(stored(), async (page) => {
    assert.deepEqual(page.shown(), ['maintenance'])
    assert.equal(page.by('maintenance-clean-heading').textContent, 'Clean stale reviews, branches, worktrees and sessions')
    const [preview, run, panel] = [page.by('maintenance-clean'), page.by('maintenance-clean-run'), page.by('maintenance-clean-preview')]
    assert.equal(run.disabled, true)
    assert.equal(run.getAttribute('aria-describedby'), 'maintenance-clean-hint')
    assert.match(page.by('maintenance-clean-hint').textContent, /^Not available yet: what counts as stale is still to be decided/)
    assert.equal(panel.hidden, true)
    assert.equal(preview.getAttribute('aria-expanded'), 'false')
    assert.equal(preview.getAttribute('aria-controls'), 'maintenance-clean-preview')
    const before = requests.length
    press(preview)
    assert.equal(panel.hidden, false)
    assert.equal(preview.getAttribute('aria-expanded'), 'true')
    assert.equal(preview.textContent, 'Hide')
    press(preview)
    assert.equal(panel.hidden, true)
    assert.equal(preview.getAttribute('aria-expanded'), 'false')
    assert.equal(preview.textContent, 'Preview')
    press(run)
    await settle()
    assert.deepEqual(requests.slice(before), [])
    assert.equal(page.by('save-bar').hidden, true)
  }, { hash: '#maintenance', requests })
  assert.match(settingsHtml, /<div id="maintenance-clean-preview" class="maint-preview" hidden>\s*<p><strong>Nothing to preview yet\.<\/strong>[^]*?unpushed or ambiguous[^]*?<\/ul>/)
  // both are plain buttons, so neither submits the form
  for (const id of ['maintenance-clean', 'maintenance-clean-run']) assert.match(settingsHtml, new RegExp(`<button id="${id}" type="button"`))
})

test('Find a setting opens the cleanup item in Maintenance with focus on Preview', async () => {
  assert.deepEqual(findSettings(settingEntries, 'stale worktrees', noHints).map((entry) => entry.target), ['maintenance-clean'])
  await withPage(stored(), async (page) => {
    typeInto(page.by('settings-find'), 'stale worktrees')
    page.key(page.by('settings-find'), 'Enter')
    assert.deepEqual(page.shown(), ['maintenance'])
    assert.equal(page.hash(), 'maintenance/maintenance-clean')
    assert.equal(page.focused(), 'maintenance-clean')
  })
})

test('the resume size limit, which has no field, is shown read-only in Keys and status under This instance, is found by Find a setting, marks no pane, and a save from any pane carries it over unchanged', async () => {
  assert.deepEqual(settingEntries.find((entry) => entry.label === 'Resume size limit'), { pane: 'status', label: 'Resume size limit', target: 'status-resume-limit' })
  assert.deepEqual(findSettings(settingEntries, 'resume', noHints).map((entry) => entry.label), ['Resume size limit'])
  await withPage({ ...stored(), resumeSessionLimitMb: 12 }, async (page) => {
    assert.equal(page.by('status-resume-limit').textContent, '12 MB')
    assert.match(page.by('status-resume-limit-hint').textContent, /^The largest session file a re-review resumes; a larger one starts fresh\. Set in the config file\.$/)
    typeInto(page.by('f-repo'), 'octo-example/other')
    await page.save()
    assert.equal(page.puts.length, 1)
    assert.equal(page.puts[0]?.resumeSessionLimitMb, 12)
  })
  await withPage(stored(), async (page) => {
    assert.equal(page.by('status-resume-limit').textContent, '6 MB (the default)')
    typeInto(page.by('f-repo'), 'octo-example/other')
    await page.save()
    assert.equal('resumeSessionLimitMb' in (page.puts[0] ?? {}), false)
  })
  // a config that holds it saves back with no pane marked, since no pane edits it
  const saved = { ...baseConfig(), resumeSessionLimitMb: 12 }
  assert.deepEqual(dirtyPanes(toForm(saved, () => ''), saved), [])
})

test('the page\'s copy of the default resume size limit is the server\'s', async () => {
  const { defaultResumeSessionLimitMb } = await import('../src/config.ts')
  const { defaultResumeLimitMb } = await import('../public/settings-form.ts')
  assert.equal(defaultResumeLimitMb, defaultResumeSessionLimitMb)
})

// the review in tandem's settings (section 8 of DESIGN.md, Launching runs, Tandem): its consolidator is a slot in the Models pane, and its reviewer timeout and conductor wake, which have no field, are read-only lines in Keys and status

test('the Slots table has a row for every slot the Models pane edits, the tandem consolidator after the review pair, each with its control, and the auto-review of people row asks only for two different models', async () => {
  await withPage(stored(), async (page) => {
    const rows = page.by('models-slots').children
    assert.deepEqual(rows.map((row) => row.getAttribute('data-slot')), ['review', 'consolidator', 'stack', 'sweep', 'autoReviewHuman', 'autoReviewBot', 'build'])
    for (const control of slotControls) assert.ok(page.by(fieldId(control.field)) !== null, control.label)
    const consolidator = rows[1]!
    assert.match(consolidator.textContent, /^Tandem consolidator/)
    assert.match(consolidator.textContent, /Merges a review in tandem's drafts into the one report it posts\./)
    const people = rows.find((row) => row.getAttribute('data-slot') === 'autoReviewHuman')!
    assert.match(people.textContent, /Needs two different models, or the run is refused\./)
    assert.doesNotMatch(people.textContent, /primary on Claude/)
  })
})

test('the reviewer timeout and the conductor wake, which have no field, are shown read-only in Keys and status under This instance, are found by Find a setting, mark no pane, and a save from any pane carries them over unchanged', async () => {
  assert.deepEqual(settingEntries.find((entry) => entry.label === 'Reviewer timeout'), { pane: 'status', label: 'Reviewer timeout', target: 'status-reviewer-timeout' })
  assert.deepEqual(settingEntries.find((entry) => entry.label === 'Conductor wake'), { pane: 'status', label: 'Conductor wake', target: 'status-conductor-wake' })
  assert.deepEqual(findSettings(settingEntries, 'conductor', noHints).map((entry) => entry.label), ['Conductor wake'])
  await withPage({ ...stored(), reviewerTimeoutMinutes: 45, conductorWakeSeconds: 10 }, async (page) => {
    assert.equal(page.by('status-reviewer-timeout').textContent, '45 minutes')
    assert.equal(page.by('status-conductor-wake').textContent, '10 seconds')
    assert.match(page.by('status-reviewer-timeout-hint').textContent, /^How long each part of a review in tandem may run before its conductor ends it\. Set in the config file\.$/)
    assert.match(page.by('status-conductor-wake-hint').textContent, /^How often a review in tandem's conductor looks at each part it runs\. Set in the config file\.$/)
    typeInto(page.by('f-repo'), 'octo-example/other')
    await page.save()
    assert.equal(page.puts[0]?.reviewerTimeoutMinutes, 45)
    assert.equal(page.puts[0]?.conductorWakeSeconds, 10)
  })
  await withPage(stored(), async (page) => {
    assert.equal(page.by('status-reviewer-timeout').textContent, '30 minutes (the default)')
    assert.equal(page.by('status-conductor-wake').textContent, '30 seconds (the default)')
    typeInto(page.by('f-repo'), 'octo-example/other')
    await page.save()
    assert.equal('reviewerTimeoutMinutes' in (page.puts[0] ?? {}), false)
    assert.equal('conductorWakeSeconds' in (page.puts[0] ?? {}), false)
  })
  const saved = { ...baseConfig(), reviewerTimeoutMinutes: 45, conductorWakeSeconds: 10 }
  assert.deepEqual(dirtyPanes(toForm(saved, () => ''), saved), [])
})

test('the page\'s copies of the default reviewer timeout and conductor wake are the server\'s', async () => {
  const { defaultConductorWakeSeconds, defaultReviewerTimeoutMinutes } = await import('../src/tandem.ts')
  const { defaultTimeoutMinutes, defaultWakeSeconds } = await import('../public/settings-form.ts')
  assert.equal(defaultTimeoutMinutes, defaultReviewerTimeoutMinutes)
  assert.equal(defaultWakeSeconds, defaultConductorWakeSeconds)
})

test('a person\'s Jira names are typed in their row and saved with it, and may stay empty', async () => {
  const person = { login: 'sam-tran', alias: 'Sam', initials: 'ST', color: '#B4410C', avatar: 'github' }
  await withPage({ ...stored(), people: [person, { ...person, login: 'pat-example', jiraNames: ['Pat Example'] }] }, async (page) => {
    const names = page.by('f-people-0-jiraNames')
    assert.equal(names.value, '')
    assert.equal(page.by('f-people-1-jiraNames').value, 'Pat Example')
    assert.equal(page.q('label[for="f-people-0-jiraNames"]')?.textContent, 'Jira names (optional)')
    assert.equal(names.getAttribute('aria-describedby'), 'people-jira-hint')
    assert.match(page.by('people-jira-hint').textContent, /one a line/)
    assert.deepEqual(findSettings(settingEntries, 'jira names', () => '').map((entry) => entry.pane), ['people'])
    names.value = 'Sam Example\nExample, Sam'
    names.dispatch('input')
    await page.save()
    assert.deepEqual((page.puts[0] as { people: unknown }).people, [{ ...person, jiraNames: ['Sam Example', 'Example, Sam'] }, { ...person, login: 'pat-example', jiraNames: ['Pat Example'] }])
  })
})
