// test/ui-release-notes.test.ts
// the release notes page (public/release-notes.html, public/releasenotes.ts and
// public/releasenotesview.ts), run against the fake document with invented releases: newest first,
// the running release marked, each task's day, title and summary as text, and a task linked to the
// board only when the config names one
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { ReleaseNotes } from '../public/releasenotesview.ts'
import { countText, dayText, isRunning, stateText, taskHref } from '../public/releasenotesview.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const pageHtml = readFileSync(new URL('../public/release-notes.html', import.meta.url), 'utf8')

const notes = (over: Partial<ReleaseNotes> = {}): ReleaseNotes => ({
  running: { key: 2, version: 'v 2026 Dec 15 (2)' },
  dispatchUrl: 'https://board.example.test',
  entries: [
    { key: 3, version: 'v 2026 Dec 16', date: '2026-12-16', branch: 'night-crew/c', tasks: [{ id: 9, title: 'Invented <b>task</b> 9', date: '2026-12-16', summary: 'Shows <i>text</i> as text.' }] },
    { key: 2, version: 'v 2026 Dec 15 (2)', date: '2026-12-15', branch: 'night-crew/b', tasks: [{ id: 8, title: 'Invented task 8', date: '2026-12-15' }, { id: 7, title: 'Invented task 7', date: '2026-12-14', summary: 'Adds the invented thing.' }] },
    { key: 1, version: 'v 2026 Dec 15', date: '2026-12-15', branch: 'night-crew/a', tasks: [] },
  ],
  problem: null,
  ...over,
})

let imports = 0

// loads the page's markup into the fake document and runs its module once, against a fetch that answers the notes given
const openPage = async (body: unknown, status = 200, hash = ''): Promise<{ byId: (id: string) => FakeElement, asked: string[], restore: () => void }> => {
  const asked: string[] = []
  const fake = installFakeBrowser((async (input: string) => {
    const url = String(input)
    asked.push(url)
    if (url === '/api/release-notes') return answer(status, body)
    return answer(404, {})
  }) as typeof fetch, hash)
  fake.document.loadPage(pageHtml)
  imports += 1
  const target = new URL('../public/releasenotes.ts', import.meta.url)
  target.search = `?case=${imports}`
  await import(target.href)
  await settle()
  await settle()
  return { byId: (id) => fake.document.getElementById(id) as FakeElement, asked, restore: fake.restore }
}

const texts = (root: FakeElement, selector: string): string[] => root.querySelectorAll(selector).map((element) => element.textContent)

test('the words and links the cards are made of', () => {
  assert.equal(dayText('2026-12-05'), '2026 Dec 5')
  assert.equal(dayText('not a day'), 'not a day')
  assert.equal(taskHref('https://board.example.test/', 12), 'https://board.example.test/tasks/12')
  assert.equal(taskHref(null, 12), null)
  assert.equal(taskHref('javascript:alert(1)//', 12), null)
  assert.equal(countText(1), '1 task')
  assert.equal(countText(0), '0 tasks')
  const entry = notes().entries[1]!
  assert.equal(isRunning(entry, { key: 2, version: 'v 2026 Dec 15 (2)' }), true)
  assert.equal(isRunning(entry, { key: 2, version: 'v 2026 Dec 16' }), false)
  assert.equal(isRunning(entry, null), false)
  assert.equal(stateText(notes()), null)
  assert.equal(stateText(notes({ entries: [] })), 'No releases are listed yet.')
  assert.equal(stateText(notes({ entries: [], problem: 'ENOENT' })), 'The release log could not be read: ENOENT')
})

test('the page lists every release newest first, marks the running one, and shows each task\'s id, title, day and summary as text', async () => {
  const page = await openPage(notes())
  try {
    assert.deepEqual(page.asked.filter((url) => url === '/api/release-notes'), ['/api/release-notes'])
    const list = page.byId('releases')
    assert.equal(list.hidden, false)
    assert.equal(page.byId('load-state').hidden, true)
    const cards = list.querySelectorAll('.release-card')
    assert.deepEqual(cards.map((card) => card.id), ['release-3', 'release-2', 'release-1'])
    assert.deepEqual(texts(list, '.release-title'), ['v 2026 Dec 16', 'v 2026 Dec 15 (2)', 'v 2026 Dec 15'])
    // only the release this server runs is marked, whatever sits on top of the file
    assert.deepEqual(cards.map((card) => card.classList.contains('release-running')), [false, true, false])
    assert.deepEqual(texts(list, '.release-badge'), ['Running'])
    assert.deepEqual(texts(list, '.release-count'), ['1 task', '2 tasks', '0 tasks'])
    assert.deepEqual(texts(list, '.release-task-id'), ['#9', '#8', '#7'])
    assert.deepEqual(texts(list, '.release-task-title'), ['Invented <b>task</b> 9', 'Invented task 8', 'Invented task 7'])
    assert.deepEqual(texts(list, '.release-task-date'), ['2026 Dec 16', '2026 Dec 15', '2026 Dec 14'])
    // a task with no summary shows its title alone
    assert.deepEqual(texts(list, '.release-task-summary'), ['Shows <i>text</i> as text.', 'Adds the invented thing.'])
    assert.deepEqual(texts(list, '.release-empty'), ['No tasks were listed for this release.'])
    // the markup from the log is text: no element came of it
    assert.equal(list.querySelectorAll('b').length, 0)
    assert.equal(list.querySelectorAll('i').length, 0)
    // each id opens its task on the board in a new tab
    const links = list.querySelectorAll('a.release-task-id')
    assert.deepEqual(links.map((link) => link.getAttribute('href')), ['https://board.example.test/tasks/9', 'https://board.example.test/tasks/8', 'https://board.example.test/tasks/7'])
    assert.ok(links.every((link) => link.getAttribute('target') === '_blank' && link.getAttribute('rel') === 'noopener'))
  } finally {
    page.restore()
  }
})

test('without a board in the config the ids are plain text, and an empty or unreadable log says so', async () => {
  const unlinked = await openPage(notes({ dispatchUrl: null }))
  try {
    assert.equal(unlinked.byId('releases').querySelectorAll('a').length, 0)
    assert.deepEqual(texts(unlinked.byId('releases'), 'span.release-task-id'), ['#9', '#8', '#7'])
  } finally {
    unlinked.restore()
  }
  const empty = await openPage(notes({ entries: [], problem: 'the release log has no entries list' }))
  try {
    assert.equal(empty.byId('releases').hidden, true)
    assert.equal(empty.byId('load-state').textContent, 'The release log could not be read: the release log has no entries list')
  } finally {
    empty.restore()
  }
  const failed = await openPage({}, 500)
  try {
    assert.equal(failed.byId('load-state').textContent, 'The release notes could not be loaded: the server answered 500')
  } finally {
    failed.restore()
  }
})

test('the page has the Settings page\'s header, with the version label linking here, and its own script', () => {
  assert.match(pageHtml, /^<!-- public\/release-notes\.html -->\n<!doctype html>/)
  assert.match(pageHtml, /<title>Release notes · Pit View<\/title>/)
  assert.match(pageHtml, /<script type="module" src="\/releasenotes\.ts"><\/script>/)
  assert.match(pageHtml, /<a class="back-link" href="\/">/)
  assert.match(pageHtml, /<main id="main" class="release-notes">\n\s*<p id="load-state" class="load-state" role="status">Loading the release notes…<\/p>\n\s*<div id="releases" class="releases" hidden><\/div>\n<\/main>/)
})

test('opened at a release\'s card, as the header\'s version label opens it, the page scrolls to that card once the cards are in, a day\'s second entry to its own', async () => {
  const scrolled = (page: Awaited<ReturnType<typeof openPage>>): Record<string, number> =>
    Object.fromEntries(page.byId('releases').querySelectorAll('.release-card').map((card) => [card.id, card.scrolled.length]))
  const second = await openPage(notes(), 200, '#release-2')
  try {
    assert.deepEqual(scrolled(second), { 'release-3': 0, 'release-2': 1, 'release-1': 0 })
    assert.deepEqual(second.byId('release-2').scrolled, [{ block: 'start' }])
    assert.equal(second.byId('release-2').querySelector('.release-title')?.textContent, 'v 2026 Dec 15 (2)')
  } finally {
    second.restore()
  }
  const first = await openPage(notes(), 200, '#release-1')
  try {
    assert.deepEqual(scrolled(first), { 'release-3': 0, 'release-2': 0, 'release-1': 1 })
  } finally {
    first.restore()
  }
  // no hash, a hash that names no card, or another element's id scrolls nothing
  for (const hash of ['', '#release-9', '#main']) {
    const page = await openPage(notes(), 200, hash)
    try {
      assert.deepEqual(scrolled(page), { 'release-3': 0, 'release-2': 0, 'release-1': 0 }, hash)
      assert.deepEqual(page.byId('main').scrolled, [], hash)
    } finally {
      page.restore()
    }
  }
})
