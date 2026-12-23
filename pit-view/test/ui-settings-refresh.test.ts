// test/ui-settings-refresh.test.ts
// the Settings page's "Refresh every" select, driven through the real public/settings.ts against the fake document in test/fake-dom.ts: its four choices in order, a saved 900 shown as 15 minutes, and a pick written to PUT /api/config as the number of seconds. Every expected value is a literal written out here, not taken from the code under test
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const settingsHtml = readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8')

// an invented, complete config as the server stores it
const config = (refreshSeconds: number): Record<string, unknown> => ({
  repo: 'octo-example/orbit', viewer: 'vera-quill', people: [], tickets: [], refreshSeconds, idleMinutes: 120, todayStartsAt: 'local', bots: ['dependabot'],
  reportsDir: '~/agents/output', density: 'comfortable', timeFormat: '12h', showAgentColumn: true, maxConcurrentReviews: 2, selfReviewOverCap: false,
  extraReviewInstructions: '', notifications: { enabled: false, kinds: [] }, allowedHosts: ['pit.example.test'], agent: { runner: 'claude', claudeModel: 'sonnet' },
})

type Page = { by: (id: string) => FakeElement, puts: Record<string, unknown>[], save: () => Promise<void> }

let imports = 0
const withPage = async (stored: Record<string, unknown>, check: (page: Page) => Promise<void>): Promise<void> => {
  const puts: Record<string, unknown>[] = []
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/config' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      puts.push(body)
      return answer(200, body)
    }
    if (url === '/api/config') return answer(200, stored)
    // the repository in effect: the saved one once a save has gone out
    if (url === '/api/instance') return answer(200, { name: '', configPath: '', pid: 1, repo: puts.at(-1)?.repo ?? stored.repo, viewer: null })
    return answer(404, {})
  }) as typeof fetch)
  try {
    fake.document.loadPage(settingsHtml)
    imports += 1
    const target = new URL('../public/settings.ts', import.meta.url)
    target.search = `?refresh=${imports}`
    await import(target.href)
    await settle()
    const by = (id: string): FakeElement => fake.document.getElementById(id) as FakeElement
    await check({
      by,
      puts,
      save: async () => {
        by('settings-form').dispatch('submit')
        await settle()
      },
    })
  } finally {
    fake.restore()
  }
}

const offered = (select: FakeElement): (string | null)[][] => select.querySelectorAll('option').map((option) => [option.getAttribute('value'), option.textContent])

const fourChoices = [['60', '60 seconds'], ['120', '2 minutes'], ['300', '5 minutes (default)'], ['900', '15 minutes']]

test('Refresh every offers 60 seconds, 2 minutes, 5 minutes (default), and 15 minutes in that order, and picking 15 minutes saves 900', async () => {
  await withPage(config(300), async (page) => {
    const select = page.by('f-refreshSeconds')
    assert.deepEqual(offered(select), fourChoices)
    assert.equal(select.value, '300')
    select.value = '900'
    select.dispatch('change')
    assert.equal(page.by('save-status').textContent, 'Unsaved changes in General.')
    await page.save()
    assert.equal(page.puts.length, 1)
    assert.equal(page.puts[0]?.refreshSeconds, 900)
    assert.equal(page.by('f-refreshSeconds-error').hidden, true)
  })
})

test('a saved refreshSeconds of 900 loads selected as 15 minutes, is no unsaved change, and is saved back as 900', async () => {
  await withPage(config(900), async (page) => {
    const select = page.by('f-refreshSeconds')
    assert.deepEqual(offered(select), fourChoices)
    assert.equal(select.value, '900')
    assert.equal(page.by('save-status').textContent, '')
    // another setting changes; the interval goes back as it was
    const density = page.by('f-density')
    density.value = 'compact'
    density.dispatch('change')
    await page.save()
    assert.equal(page.puts[0]?.refreshSeconds, 900)
    assert.equal(page.puts[0]?.density, 'compact')
  })
  // and from 900 back to 60 seconds
  await withPage(config(900), async (page) => {
    const select = page.by('f-refreshSeconds')
    select.value = '60'
    select.dispatch('change')
    await page.save()
    assert.equal(page.puts[0]?.refreshSeconds, 60)
  })
})

test('a saved repository shows in the left panel at once, without a reload', async () => {
  await withPage(config(300), async (page) => {
    assert.equal(page.by('repo-name').textContent, 'octo-example/orbit')
    const repo = page.by('f-repo')
    repo.value = 'octo-example/tender'
    repo.dispatch('input')
    await page.save()
    await settle()
    assert.equal(page.puts[0]?.repo, 'octo-example/tender')
    assert.equal(page.by('repo-name').textContent, 'octo-example/tender')
  })
})
