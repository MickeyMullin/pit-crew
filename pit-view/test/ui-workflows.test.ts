// test/ui-workflows.test.ts
// the Actions section through the page's own wiring: the real poller reads the invented Actions world through gh in its refresh cycle and caches it, and public/page.ts, as public/app.ts creates it, draws what /api/view and the event stream carry, as JSON, into the served page's markup on the fake document in test/fake-dom.ts. Every run drawn links to GitHub in a new tab with its status, branch or tag, start time as the page formats every time, and actor badge; the section follows the selected repository from the cache, keeps its rows when a read fails, and changes nothing about the PR tables or GitHub
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { createGh } from '../src/github.ts'
import { createPoller } from '../src/poller.ts'
import type { Patch, View } from '../src/poller.ts'
import { initialControls } from '../public/filters.ts'
import { formatCached, formatSince, setTimeFormat } from '../public/format.ts'
import { createPage } from '../public/page.ts'
import type { Settings, UiState } from '../public/render.ts'
import { noWorkflowsText } from '../public/workflowsview.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { actionsAnswer, actionsBot, actionsWorld, isActionsRead, listedLogin, run, unlistedLogin } from './fixtures/workflows.ts'
import type { ActionsWorld } from './fixtures/workflows.ts'
import { scenario } from './fixtures/scenario.ts'
import { failed, fakeRunner, fakeTime, fixtureRunner } from './helpers.ts'

// no real reports folder is ever read: this home does not exist
const nowhere = '/nonexistent/pit-view-test-home'

const elsewhere = 'octo-example/elsewhere'

// what the event stream and /api/view carry is JSON, so the page never holds the poller's own objects
const overTheWire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

// the people settings the PR rows use, so the section's badges are theirs
const people: Config['people'] = [
  { login: scenario.viewer, alias: 'Vera', initials: 'VQ', color: '#1D4ED8', avatar: 'initials' },
  { login: listedLogin, alias: 'Alex', initials: 'AL', color: '#0F766E', avatar: 'github' },
  { login: 'sam-tran', alias: 'Sam', initials: 'ST', color: '#7C3AED', avatar: 'initials' },
  { login: 'priya-k', alias: 'Priya', initials: 'PK', color: '#B45309', avatar: 'initials' },
  { login: 'lee-park', alias: 'Lee', initials: 'LP', color: '#BE123C', avatar: 'initials' },
]

type Network = 'up' | 'actionsDown' | 'down'

const openPage = async ({ actionsWorkflows }: { actionsWorkflows?: string[] } = {}) => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request expected'))) as typeof fetch)
  browser.document.loadPage(await readFile(new URL('../public/index.html', import.meta.url), 'utf8'))
  // loadPage keeps no nesting, and each PR table's filter bar goes in the card around its box, as in the markup
  for (const table of ['mine', 'others', 'closed']) {
    const box = browser.document.getElementById(`${table}-box`)!
    const card = browser.document.createElement('div')
    card.className = 'card'
    browser.document.body.appendChild(card)
    card.appendChild(box)
  }
  const time = fakeTime()
  const ui: UiState = { ...initialControls(), openGroups: new Set(), paused: false, idle: false }
  const settings: Settings = { density: 'comfortable', showAgentColumn: true, idleMinutes: 90 }
  const page = createPage({ ui, settings: () => settings, nowMs: () => time.clock.now(), around: () => () => undefined, refetch: () => undefined })
  const cache = openCache({ path: ':memory:', clock: time.clock })
  let config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, people, ...(actionsWorkflows === undefined ? {} : { actionsWorkflows }) }
  const world: ActionsWorld = actionsWorld()
  let network: Network = 'up'
  // GitHub as the fixtures answer it, with the Actions API of the invented world beside the PR queries
  const pulls = fixtureRunner()
  const fake = fakeRunner((args) => {
    if (args[0] === 'auth') return pulls.runner(args)
    if (network === 'down') return failed('error connecting to api.github.com')
    if (isActionsRead(args)) return network === 'actionsDown' ? failed('gh: Resource not accessible by integration (HTTP 403)') : actionsAnswer(world, args) ?? failed('no answer')
    return pulls.runner(args)
  })
  const patches: Patch[] = []
  const poller = createPoller({
    cache,
    gh: createGh(fake.runner),
    clock: time.clock,
    timers: time.timers,
    config: () => config,
    home: nowhere,
    timeZone: scenario.timeZone,
    emit: (patch: Patch) => {
      patches.push(patch)
      page.takePatch(overTheWire(patch))
    },
    pageSize: scenario.pageSize,
  })
  poller.setActive(1, true)
  await poller.idle()
  page.takeView(overTheWire(await poller.view()))

  const view = (): View => page.view()!
  const table = (): FakeElement => browser.document.getElementById('workflows-table')!
  const lines = (): FakeElement[] => table().querySelectorAll('tr[data-workflow-line]')
  const line = (key: string): FakeElement => {
    const found = lines().find((row) => row.getAttribute('data-workflow-line') === key)
    assert.ok(found !== undefined, `no line ${key}; the lines are ${lines().map((row) => row.getAttribute('data-workflow-line')).join(', ')}`)
    return found
  }
  const keys = (): string[] => lines().map((row) => row.getAttribute('data-workflow-line') ?? '')
  const text = (id: string): string => browser.document.getElementById(id)!.textContent
  const refresh = async (): Promise<void> => {
    poller.refresh('manual')
    await poller.idle()
  }
  const setConfig = async (next: Partial<Config>): Promise<void> => {
    const before = config
    config = { ...config, ...next }
    await poller.configChanged(before)
    await poller.idle()
  }
  const close = (): void => {
    poller.stop()
    cache.close()
    browser.restore()
  }
  const redraw = (): void => page.takeView(overTheWire(page.view()!))
  return { browser, ui, view, table, lines, line, keys, text, refresh, redraw, setConfig, world, time, fake, patches, setNetwork: (next: Network) => { network = next }, close }
}

const cells = (row: FakeElement): FakeElement[] => row.querySelectorAll('td')

// every link in the section: a new tab, and only to GitHub
const assertLinks = (table: FakeElement): void => {
  for (const link of table.querySelectorAll('a')) {
    const href = link.getAttribute('href') ?? ''
    if (href.startsWith('/')) continue
    assert.ok(href.startsWith(`https://github.com/${scenario.repo}/actions/`), href)
    assert.equal(link.getAttribute('target'), '_blank', href)
    assert.match(link.getAttribute('rel') ?? '', /noopener/, href)
  }
}

test('the refresh cycle reads the configured workflows and the page draws each one\'s latest run, and its latest success after a failure, linked to GitHub with status, ref, start time, and actor badge', async () => {
  const page = await openPage()
  try {
    const nowMs = page.time.clock.now()
    assert.equal(page.view().workflows.repo, scenario.repo)
    assert.equal(page.view().workflows.freshness.state, 'current')
    assert.deepEqual(page.keys(), [
      'Deploy Main to Dev:latest',
      'Apply Azure Infrastructure:latest',
      'Apply Azure Infrastructure:lastSuccess',
      'Deploy Version to QA:latest',
      'Promote Tested QA Digests to Production:latest',
    ])
    assert.equal(page.text('workflows-count'), '4 workflows · 2 running · 1 failing')
    assert.equal(page.text('workflows-fresh'), '')
    assert.equal(page.browser.document.getElementById('workflows-fresh')!.querySelector('.fresh-dot'), null)
    assertLinks(page.table())
    assert.deepEqual(page.table().querySelectorAll('th').map((cell) => cell.textContent), ['Workflow', 'Run', 'Status', 'Branch or tag', 'Started', 'Triggered by'])

    // a success by a listed person: their alias, initials, color, and GitHub picture, as a PR row draws them
    const [workflow, runCell, status, ref, started, actor] = cells(page.line('Deploy Main to Dev:latest'))
    assert.equal(workflow!.querySelector('a')!.getAttribute('href'), `https://github.com/${scenario.repo}/actions/workflows/deploy-dev.yml`)
    assert.equal(workflow!.textContent, 'Deploy Main to Dev')
    assert.equal(runCell!.querySelector('a')!.getAttribute('href'), `https://github.com/${scenario.repo}/actions/runs/9101`)
    assert.equal(runCell!.textContent, '#88push')
    assert.equal(status!.querySelector('.chip')!.textContent, 'Success')
    assert.equal(status!.querySelector('.chip')!.className, 'chip tone-green')
    assert.equal(ref!.textContent, 'main9101000')
    assert.equal(started!.textContent, `${formatCached('2026-10-26T13:30:00Z', nowMs)}${formatSince('2026-10-26T13:30:00Z', nowMs)}`)
    assert.equal(actor!.querySelector('.person-name')!.textContent, 'Alex')
    assert.equal(actor!.querySelector('.person-name')!.getAttribute('title'), listedLogin)
    const badge = actor!.querySelector('.avatar')!
    assert.equal(badge.className, 'avatar avatar-row')
    assert.equal(badge.style.getPropertyValue('--person'), '#0F766E')
    assert.equal(badge.querySelector('img')!.getAttribute('src'), `https://avatars.example.test/${listedLogin}.png`)

    // a failure started by hand by someone the people settings do not list, and the scheduled success under it by the Actions bot
    const failure = cells(page.line('Apply Azure Infrastructure:latest'))
    assert.equal(failure[1]!.textContent, '#41manual')
    assert.equal(failure[2]!.querySelector('.chip')!.className, 'chip tone-red')
    assert.equal(failure[2]!.textContent, 'Failed')
    assert.equal(failure[5]!.querySelector('.person-name')!.textContent, unlistedLogin)
    assert.equal(failure[5]!.querySelector('.avatar')!.textContent, 'RS')
    const success = cells(page.line('Apply Azure Infrastructure:lastSuccess'))
    assert.equal(success[0]!.textContent, 'Last success')
    assert.equal(success[0]!.querySelector('a'), null)
    assert.equal(success[1]!.querySelector('a')!.getAttribute('href'), `https://github.com/${scenario.repo}/actions/runs/9201`)
    assert.equal(success[1]!.textContent, '#40scheduled')
    assert.equal(success[2]!.textContent, 'Success')
    assert.equal(success[4]!.textContent, `${formatCached('2026-10-25T06:00:00Z', nowMs)}${formatSince('2026-10-25T06:00:00Z', nowMs)}`)
    assert.equal(success[5]!.querySelector('.person-name')!.textContent, actionsBot.login)
    assert.equal(success[5]!.querySelector('.avatar img')!.getAttribute('src'), actionsBot.avatar_url)
    assert.equal(success[5]!.querySelector('.workflow-detail')!.textContent, 'bot')

    // a re-run the viewer started on a tag, still running: You, and whose run it re-ran
    const rerun = cells(page.line('Deploy Version to QA:latest'))
    assert.equal(rerun[1]!.textContent, '#17push · attempt 2')
    assert.equal(rerun[2]!.querySelector('.chip')!.className, 'chip tone-blue')
    assert.equal(rerun[2]!.textContent, 'Running')
    assert.equal(rerun[3]!.textContent, 'v2.4.09302000')
    assert.equal(rerun[5]!.querySelector('.person-name')!.textContent, 'You')
    assert.equal(rerun[5]!.querySelector('.workflow-detail')!.textContent, 're-run of Sam\'s run')

    // waiting on an approval
    const waiting = cells(page.line('Promote Tested QA Digests to Production:latest'))
    assert.equal(waiting[2]!.textContent, 'Waiting')
    assert.equal(waiting[2]!.querySelector('.chip')!.className, 'chip tone-amber')
    assert.equal(waiting[3]!.textContent, 'v2.3.19402000')
    assert.equal(waiting[5]!.querySelector('.person-name')!.textContent, 'Lee')
  } finally {
    page.close()
  }
})

test('the start time follows the shared time format', async () => {
  const page = await openPage()
  try {
    const nowMs = page.time.clock.now()
    // the page formats in the browser's zone, so the hour depends on where the test runs; the clock's form does not
    const twelve = cells(page.line('Deploy Main to Dev:latest'))[4]!.textContent
    assert.match(twelve, /^\d{1,2}:30 [AP]M/)
    setTimeFormat('24h')
    // the next draw, as any view or patch causes, writes every time anew
    page.redraw()
    const started = cells(page.line('Deploy Main to Dev:latest'))[4]!.textContent
    assert.equal(started, `${formatCached('2026-10-26T13:30:00Z', nowMs)}${formatSince('2026-10-26T13:30:00Z', nowMs)}`)
    assert.match(started, /^\d{2}:30\d/)
    assert.notEqual(started, twelve)
  } finally {
    setTimeFormat('12h')
    page.close()
  }
})

test('a later cycle\'s read reaches the page as a patch: a new failure gains its latest success, and a finished run loses its running state', async () => {
  const page = await openPage()
  try {
    page.world.runs[501]!.unshift(run({ id: 9102, workflow_id: 501, run_number: 89, conclusion: 'timed_out', run_started_at: '2026-10-26T14:00:00Z', created_at: '2026-10-26T14:00:00Z', actor: { login: 'priya-k', type: 'User' }, triggering_actor: { login: 'priya-k', type: 'User' } }))
    page.world.runs[503]![0] = { ...page.world.runs[503]![0]!, status: 'completed', conclusion: 'success' }
    const before = page.patches.length
    await page.refresh()
    assert.ok(page.patches.slice(before).some((patch) => patch.workflows !== undefined), 'a patch carried the section')
    assert.deepEqual(page.keys(), [
      'Deploy Main to Dev:latest',
      'Deploy Main to Dev:lastSuccess',
      'Apply Azure Infrastructure:latest',
      'Apply Azure Infrastructure:lastSuccess',
      'Deploy Version to QA:latest',
      'Promote Tested QA Digests to Production:latest',
    ])
    assert.equal(cells(page.line('Deploy Main to Dev:latest'))[2]!.textContent, 'Timed out')
    assert.equal(cells(page.line('Deploy Main to Dev:latest'))[5]!.querySelector('.person-name')!.textContent, 'Priya')
    assert.equal(cells(page.line('Deploy Main to Dev:lastSuccess'))[1]!.querySelector('a')!.getAttribute('href'), `https://github.com/${scenario.repo}/actions/runs/9101`)
    assert.equal(cells(page.line('Deploy Version to QA:latest'))[2]!.textContent, 'Success')
    assert.equal(page.text('workflows-count'), '4 workflows · 1 running · 2 failing')
    // a cycle that reads the same runs again changes no row: the section's patches carry only its freshness moving to pending and back, and every drawn line is kept as it was
    const kept = page.lines()
    const rows = page.view().workflows.rows
    const quiet = page.patches.length
    await page.refresh()
    for (const patch of page.patches.slice(quiet)) if (patch.workflows !== undefined) assert.deepEqual(overTheWire(patch.workflows.rows), rows)
    assert.deepEqual(page.lines(), kept)
    page.lines().forEach((row, index) => assert.equal(row, kept[index]))
  } finally {
    page.close()
  }
})

test('a failed Actions read keeps the cached rows with the stale dot and leaves the PR sections current; offline, the same rows stay', async () => {
  const page = await openPage()
  try {
    const drawn = page.keys()
    const html = page.lines().map((row) => row.textContent)
    page.setNetwork('actionsDown')
    await page.refresh()
    assert.equal(page.view().sync.sections.open.state, 'current', 'the PRs were read and are current')
    assert.equal(page.view().sync.sections.closed.state, 'current')
    assert.equal(page.view().sync.cycle?.error ?? null, null, 'the cycle did not fail')
    assert.equal(page.view().workflows.freshness.state, 'stale')
    assert.match(page.view().workflows.freshness.error ?? '', /HTTP 403/)
    assert.deepEqual(page.keys(), drawn)
    assert.deepEqual(page.lines().map((row) => row.textContent), html)
    const dot = page.browser.document.getElementById('workflows-fresh')!.querySelector('.fresh-dot')!
    assert.match(dot.getAttribute('title') ?? '', /^cached .+, refresh failed$/)

    page.setNetwork('down')
    await page.refresh()
    assert.equal(page.view().workflows.freshness.state, 'stale')
    assert.deepEqual(page.keys(), drawn)
    assert.notEqual(page.browser.document.getElementById('workflows-fresh')!.querySelector('.fresh-dot'), null)

    // back online, the next read is current again and the dot goes
    page.setNetwork('up')
    await page.refresh()
    assert.equal(page.view().workflows.freshness.state, 'current')
    assert.equal(page.browser.document.getElementById('workflows-fresh')!.querySelector('.fresh-dot'), null)
  } finally {
    page.close()
  }
})

test('the section follows the selected repository: another one reads as its own, and switching back draws the cached rows before any read', async () => {
  const page = await openPage()
  try {
    const drawn = page.keys()
    await page.setConfig({ repo: elsewhere })
    assert.equal(page.view().workflows.repo, elsewhere)
    // that repository answers 404 for Actions: nothing is cached for it, and each row says why
    assert.equal(page.view().workflows.freshness.state, 'loading')
    assert.deepEqual(page.keys(), page.view().workflows.rows.map((row) => `${row.name}:note`))
    assert.match(page.lines()[0]!.textContent, /^Deploy Main to DevNot read from GitHub yet: .*404/)
    assert.equal(page.table().querySelectorAll('a').length, 0)

    // back: the config patch itself carries the cached rows, before the cycle it starts reads anything
    page.setNetwork('down')
    await page.setConfig({ repo: scenario.repo })
    assert.equal(page.view().workflows.repo, scenario.repo)
    assert.deepEqual(page.keys(), drawn)
    assert.equal(page.view().workflows.freshness.state, 'stale')
  } finally {
    page.close()
  }
})

test('configured names the repository lacks, and a workflow with no runs, say so in their rows; a name added since the last read reads on the next cycle', async () => {
  const page = await openPage({ actionsWorkflows: ['Deploy Main to Dev', 'Nightly Build'] })
  try {
    assert.deepEqual(page.keys(), ['Deploy Main to Dev:latest', 'Nightly Build:note'])
    assert.equal(page.line('Nightly Build:note').textContent, `Nightly BuildNo workflow named "Nightly Build" in ${scenario.repo}.`)
    page.setNetwork('down')
    await page.setConfig({ actionsWorkflows: ['Deploy Main to Dev', 'Unit Tests'] })
    assert.equal(page.line('Unit Tests:note').textContent, 'Unit TestsNot read yet; the next refresh reads it.')
    page.setNetwork('up')
    await page.refresh()
    assert.equal(page.line('Unit Tests:note').textContent, 'Unit TestsNo runs yet.')
    assert.equal(cells(page.line('Unit Tests:note'))[0]!.querySelector('a')!.getAttribute('href'), `https://github.com/${scenario.repo}/actions/workflows/tests.yml`)
    assertLinks(page.table())
  } finally {
    page.close()
  }
})

test('with no workflow configured nothing is read from Actions and the section says how to name some', async () => {
  const page = await openPage({ actionsWorkflows: [] })
  try {
    assert.equal(page.fake.calls.filter((call) => isActionsRead(call.args)).length, 0)
    assert.equal(page.text('workflows-count'), 'none configured')
    const rows = page.table().querySelectorAll('tbody tr')
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.textContent, `${noWorkflowsText} Open Settings`)
    assert.equal(rows[0]!.querySelector('a')!.getAttribute('href'), '/settings.html#dashboard/f-actionsWorkflows')
  } finally {
    page.close()
  }
})

test('the section changes nothing about the PR tables, their Agent column, or GitHub: the same tables with and without it, and every call a read', async () => {
  const tables = (page: Awaited<ReturnType<typeof openPage>>): string[] => ['mine-table', 'others-table', 'closed-table', 'mine-count', 'others-count', 'closed-count'].map((id) => page.text(id))
  const without = await openPage({ actionsWorkflows: [] })
  let bare: { tables: string[] } & Record<string, unknown>
  try {
    const { workflows: _workflows, ...rest } = without.view()
    void _workflows
    bare = { tables: tables(without), mine: rest.mine, others: rest.others, closed: rest.closed, sweeps: rest.sweeps, tiles: rest.tiles, counts: rest.counts }
    assert.ok(bare.tables.slice(0, 3).every((drawn) => drawn !== ''), 'the PR tables have rows to compare')
  } finally {
    without.close()
  }
  const page = await openPage()
  try {
    assert.ok(page.keys().length > 0)
    const view = page.view()
    assert.deepEqual({ tables: tables(page), mine: view.mine, others: view.others, closed: view.closed, sweeps: view.sweeps, tiles: view.tiles, counts: view.counts }, bare)
    for (const call of page.fake.calls) {
      assert.ok(!call.args.includes('--method') && !call.args.includes('-X'), `a write: gh ${call.args.join(' ')}`)
      if (isActionsRead(call.args)) assert.equal(call.args.length, 2, call.args.join(' '))
    }
    // its own disclosure: it opens and closes without touching the PR sections or any filter
    const expanded = { ...page.ui.expanded }
    const toggle = page.browser.document.getElementById('workflows-toggle')!
    press(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(page.browser.document.getElementById('workflows-body')!.hidden, true)
    assert.deepEqual(page.ui.expanded, expanded)
    press(toggle)
    assert.equal(page.browser.document.getElementById('workflows-body')!.hidden, false)
  } finally {
    page.close()
  }
})
