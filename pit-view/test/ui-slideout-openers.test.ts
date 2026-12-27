// test/ui-slideout-openers.test.ts
// every control that opens a slide-out has focus again when it closes (section 6 of DESIGN.md, Slide-outs), after the page has repainted under it, through each page's own script (public/app.ts, public/boardpage.ts, public/workpage.ts, and public/reportspage.ts) and its real view builders, on the fake document in test/fake-dom.ts with the served page's markup. The PR view is the real server's over the fake GitHub in test/get-new-world.ts, with a sweep, a queue, and work items invented on top. The page's timers are held, and a test fires them to repaint
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import type { Sweep } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import { parseResult } from '../src/launcher.ts'
import type { OpenRow } from '../src/derive.ts'
import type { View } from '../src/poller.ts'
import { sweepStartOf, sweepView } from '../src/sweeps.ts'
import type { WorkItemDetail, WorkItemView, WorkList } from '../src/work.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeBrowser, FakeElement } from './fake-dom.ts'
import { setup } from './get-new-world.ts'
import { sweepResult, sweepRow } from './helpers.ts'

const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const rowsOf = (view: View): OpenRow[] => [...view.mine.groups.flatMap((group): OpenRow[] => group.rows), ...view.others.groups.flatMap((group): OpenRow[] => group.rows)]

let served: View | null = null
const baseView = async (): Promise<View> => {
  if (served === null) {
    const world = await setup()
    try {
      served = await (await fetch(`${world.base}/api/view`)).json() as View
    } finally {
      await world.cleanup()
    }
  }
  return structuredClone(served)
}

// the PR whose row has the broom: the first of the bots, which a settled sweep read at its current head
const botOf = (view: View): OpenRow => view.others.groups.find((group) => group.key === 'bots')?.rows[0] as OpenRow

const pageView = async (): Promise<View> => {
  const view = await baseView()
  const bot = botOf(view)
  const parsed = parseResult(JSON.stringify(sweepResult({ rows: [sweepRow({ number: bot.number, head: bot.headOid.padEnd(40, '0') })] })))
  if (!parsed.ok) throw new Error(parsed.error)
  const sweep = sweepView({
    id: 3, repo: view.repo, command: 'review-dependabot-sweep', args: [view.repo, '--parallel', '1'], label: 'Dependabot sweep', runner: 'claude', cwd: '~/dev/orbit', dir: '~/sweeps/3', sessionId: null, pid: 4001, pidStartedAt: null,
    startedAt: '2026-10-26T13:00:00Z', lastStepAt: null, step: null, stepState: null, steps: null, finishedAt: '2026-10-26T13:30:00Z', status: 'done', result: parsed.value, note: null, costUsd: null, resume: null,
    origin: 'manual', tick: null, reason: null, queuedAt: null, posting: false, worktree: null, rowReports: null, postAttempts: {},
  } as Sweep)
  view.sweeps = { start: sweepStartOf({ ...defaultConfig(), repo: view.repo, viewer: view.viewer.login, cloneDir: '~/dev/orbit' }, false), items: [sweep] }
  view.queue = { state: 'off', until: null, opensAt: null, closesAt: null, dailyLimit: 4, maxBuilds: 2, runners: ['claude'], running: 0, startedToday: 0, next: [], waiting: 0, held: [], heldCount: 0, busy: false }
  view.autoReview = { enabled: false, state: 'off', nextTickAt: null, running: 0, queued: 0, startedToday: 0, lastTick: null, posting: { others: false, dependabot: false }, sweepHold: null, worktrees: { kept: [], unlisted: [] } } as View['autoReview']
  return view
}

const report = { name: 'PR-101.md', modifiedAt: '2026-10-26T13:00:00Z', html: '<p>report</p>', raw: 'report' }
const entry = (number: number) => ({
  key: `disk:PR-${number}.md`, source: 'disk', id: null, name: `PR-${number}.md`, kind: 'review', prNumber: number, title: 'Invented title', prState: 'open', at: '2026-10-26T13:00:00Z', reviewedCommit: null, isCurrentHead: null,
  verdict: null, tandem: false, degraded: false, fallback: false, supersededAt: null, posted: null, notPostedReason: null, importedFrom: null, runId: null, model: null, access: null, reviewers: [],
})

type Page = {
  fake: FakeBrowser
  view: View
  by: (id: string) => FakeElement
  one: (selector: string) => FakeElement
  // the page's timers, fired as a browser would in time: every repaint and read the page does by itself
  repaint: () => Promise<void>
  focused: () => FakeElement | null
  escape: () => Promise<void>
  click: (element: FakeElement) => Promise<void>
  // the stream's next patch, on the PR page
  stream: (type: string, data?: unknown) => Promise<void>
}

let imports = 0
const withPage = async (name: 'app' | 'boardpage' | 'workpage' | 'reportspage', html: string, serve: (url: string, view: View) => unknown, check: (page: Page) => Promise<void>, path = '/'): Promise<void> => {
  const view = await pageView()
  const fake = installFakeBrowser((async (input: string) => {
    const url = String(input)
    const body = serve(url, view)
    if (body !== undefined) return answer(200, body)
    if (url === '/api/view') return answer(200, view)
    if (url.startsWith('/api/reports/')) return answer(200, report)
    return answer(404, {})
  }) as typeof fetch)
  const timers: (() => void)[] = []
  const listeners = new Map<string, (event: { data: string }) => void>()
  const names = ['setTimeout', 'setInterval', 'EventSource', 'BroadcastChannel', 'MutationObserver', 'getComputedStyle', 'CSS', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLButtonElement']
  const saved = names.map((each) => [each, Object.getOwnPropertyDescriptor(globalThis, each)] as const)
  const stub = (each: string, value: unknown): void => void Object.defineProperty(globalThis, each, { value, configurable: true, writable: true })
  try {
    // a long wait (idle, a retry, a toast) is held and dropped with the page, so none keeps the test process alive
    const later = globalThis.setTimeout
    stub('setTimeout', (run: () => void, ms = 0) => ms >= 1_000 ? 0 : later(run, ms))
    stub('setInterval', (run: () => void) => timers.push(run))
    stub('EventSource', class {
      addEventListener(type: string, listener: (event: { data: string }) => void): void {
        listeners.set(type, listener)
      }
      close(): void {}
    })
    stub('BroadcastChannel', class { addEventListener(): void {} })
    stub('MutationObserver', class { observe(): void {} })
    stub('getComputedStyle', () => ({ colorScheme: 'light', color: 'ink', getPropertyValue: () => '' }))
    stub('CSS', { escape: (text: string) => text })
    // the fake's elements are none of these, which the pages ask before leaving what is being typed in alone
    stub('HTMLInputElement', class {})
    stub('HTMLSelectElement', class {})
    stub('HTMLButtonElement', class {})
    const stored = new Map<string, string>()
    const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value), removeItem: (key: string) => void stored.delete(key) }
    Object.assign(fake.window, { localStorage: storage, sessionStorage: storage, scrollX: 0, scrollY: 0, scrollTo: () => undefined })
    Object.assign(fake.document, { visibilityState: 'visible' })
    fake.window.location.pathname = path
    fake.document.loadPage(await readFile(new URL(`../public/${html}`, import.meta.url), 'utf8'))
    for (const table of ['mine', 'others', 'closed']) {
      const box = fake.document.getElementById(`${table}-box`)
      if (box === null) continue
      const card = fake.document.createElement('div')
      card.className = 'card'
      fake.document.body.appendChild(card)
      card.appendChild(box)
    }
    imports += 1
    const target = new URL(`../public/${name}.ts`, import.meta.url)
    target.search = `?openers=${imports}`
    await import(target.href)
    listeners.get('open')?.({ data: '' })
    await settle()
    const by = (id: string): FakeElement => {
      const element = fake.document.getElementById(id)
      assert.ok(element !== null, `no #${id}`)
      return element
    }
    await check({
      fake,
      view,
      by,
      one: (selector) => {
        const element = fake.document.querySelector(selector)
        assert.ok(element !== null, `no ${selector}`)
        return element
      },
      repaint: async () => {
        for (const run of timers) run()
        await settle()
      },
      focused: () => fake.document.activeElement,
      escape: async () => {
        (fake.document.activeElement ?? fake.document.body).dispatch('keydown', { key: 'Escape' })
        await settle()
      },
      click: async (element) => {
        element.focus()
        press(element)
        await settle()
      },
      stream: async (type, data) => {
        listeners.get(type)?.({ data: JSON.stringify(data ?? null) })
        await settle()
      },
    })
  } finally {
    for (const [each, descriptor] of saved) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[each]
      else Object.defineProperty(globalThis, each, descriptor)
    }
    fake.restore()
  }
}

// what has focus, in words a failure can show
const said = (element: FakeElement | null): string => element === null ? 'nothing' : `${element.tag}#${element.id}[${element.getAttribute('data-focus-key') ?? ''}] ${element.textContent.slice(0, 40)}`

// opens from the control, repaints the page under the slide-out, and closes it with Escape: the control, as it is after the repaint, has focus
const returns = async (page: Page, what: string, control: () => FakeElement, slideOut: string, open: (control: FakeElement) => Promise<void> = page.click): Promise<void> => {
  await open(control())
  assert.equal(page.by(slideOut).hidden, false, `${what}: opens`)
  await page.repaint()
  await page.escape()
  assert.equal(page.by(slideOut).hidden, true, `${what}: closes`)
  assert.equal(said(page.focused()), said(control()), what)
  assert.ok(page.focused() === control(), what)
}

// ---- the PR page

const notice = (number: number, repo: string) => ({ id: 1, at: '2026-10-26T13:00:00Z', kind: 'postBlocked', label: 'Post blocked', repo, number, title: 'Invented title', runId: null, detail: null, toast: true })

const prServe = (url: string, view: View): unknown => {
  if (url === '/api/config') return { density: 'comfortable', showAgentColumn: true, idleMinutes: 90 }
  if (url === '/api/notifications') return { repo: view.repo, days: 14, lastId: 1, entries: [notice(rowsOf(view)[0]!.number, view.repo)] }
  if (url === '/api/auto-review/log') return { days: 14, entries: [{ id: 15, repo: view.repo, lane: 'sweep', number: null, title: null, decision: 'failed', reason: null, note: 'noResult', head: null, run: { kind: 'sweep', id: 3 }, model: null, tick: 3, at: '2026-10-26T13:00:00Z', lastAt: '2026-10-26T13:00:00Z', count: 1 }] }
  if (url === '/api/router/log' || url === '/api/queue/log') return { days: 14, entries: [] }
  if (/^\/api\/prs\/\d+\/reports$/.test(url)) return [entry(botOf(view).number)]
  if (/^\/api\/prs\/\d+\/handoffs$/.test(url)) return { number: 101, head: null, handoffs: [], write: null, offer: { disabled: true, text: '' }, sessionsProblem: null }
  if (/^\/api\/prs\/\d+\/runs$/.test(url)) return []
  return undefined
}

// with the bots' group open, which starts closed
const withPrs = (check: (page: Page) => Promise<void>): Promise<void> => withPage('app', 'index.html', prServe, async (page) => {
  await page.click(page.one('[data-focus-key="group:others:bots"]'))
  await check(page)
})

test('PR page: the Agent button, a row click, and the banner\'s buttons each have focus again when the PR drawer closes', async () => {
  await withPrs(async (page) => {
    const number = rowsOf(page.view)[0]!.number
    const cell = () => page.one(`[data-focus-key="agent-open:${number}"]`)
    await returns(page, 'Agent button', cell, 'drawer')
    await returns(page, 'row click', cell, 'drawer', () => page.click(page.one(`tr[data-pr="${number}"]`)))
    await returns(page, 'banner Open agent', () => page.one('[data-open-agent]'), 'drawer')
    await returns(page, 'banner Fix session', () => page.one('[data-fix-session]'), 'drawer', async (control) => {
      await page.click(control)
      // a confirmation it asked takes the first Escape
      if (page.by('drawer').querySelector('[data-focus-key="confirm-go"]') !== null) await page.escape()
    })
  })
})

test('PR page: the broom, Run sweep, and the sweep status each have focus again when the sweep drawer closes', async () => {
  await withPrs(async (page) => {
    await returns(page, 'broom', () => page.one(`[data-focus-key="sweep-link:${botOf(page.view).number}"]`), 'sweep-drawer')
    await returns(page, 'sweep status', () => page.one('[data-focus-key="sweep-status"]'), 'sweep-drawer')
    await returns(page, 'Run sweep', () => page.one('[data-focus-key="sweep-start"]'), 'sweep-drawer', async (control) => {
      await page.click(control)
      await page.escape()
    })
  })
})

test('PR page: the header buttons behind the logs, the router menu\'s PR, and a notification each give focus back to a header button', async () => {
  await withPrs(async (page) => {
    for (const [menu, control, log] of [['auto-review', '[data-auto-log]', 'auto-log'], ['router', '[data-router-log]', 'router-log'], ['queue', '[data-queue-log]', 'queue-log']] as const) {
      await returns(page, log, () => page.by(`${menu}-button`), log, async (button) => {
        await page.click(button)
        await page.click(page.by(`${menu}-popover`).querySelector(control)!)
      })
    }
    await returns(page, 'router menu PR', () => page.by('router-button'), 'drawer', async (button) => {
      await page.click(button)
      await page.click(page.by('router-popover').querySelector('[data-router-pr]')!)
    })
    await returns(page, 'notification', () => page.by('notifications-button'), 'drawer', async (button) => {
      await page.click(button)
      await page.click(page.by('notifications-panel').querySelector('button[data-notice-open]')!)
    })
    await page.stream('patch', { version: page.view.version + 1, now: page.view.now, rows: [], removed: [], closed: null, notifications: [{ ...notice(rowsOf(page.view)[0]!.number, page.view.repo), id: 2 }] })
    await returns(page, 'toast', () => page.by('notifications-button'), 'drawer', () => page.click(page.by('toasts').querySelector('button[data-notice-open]')!))
  })
})

test('PR page: the drawer\'s Open the sweep and a report\'s Open each have focus again when what they opened closes', async () => {
  await withPrs(async (page) => {
    const bot = botOf(page.view)
    const cell = () => page.one(`[data-focus-key="agent-open:${bot.number}"]`)
    await page.click(cell())
    const inDrawer = (key: string) => () => page.by('drawer').querySelector(`[data-focus-key="${key}"]`)!
    await returns(page, 'Open the sweep', inDrawer('sweep-open'), 'sweep-drawer')
    await returns(page, 'report Open', inDrawer(`report:disk:PR-${bot.number}.md`), 'report-panel')
    await page.escape()
    assert.ok(page.focused() === cell())
  })
})

test('PR page: with a report open beside the drawer, the sweep opened from the drawer still gives focus back to Open the sweep', async () => {
  await withPrs(async (page) => {
    const bot = botOf(page.view)
    await page.click(page.one(`[data-focus-key="agent-open:${bot.number}"]`))
    const inDrawer = (key: string) => () => page.by('drawer').querySelector(`[data-focus-key="${key}"]`)!
    await page.click(inDrawer(`report:disk:PR-${bot.number}.md`)())
    await returns(page, 'Open the sweep beside a report', inDrawer('sweep-open'), 'sweep-drawer')
  })
})

test('PR page: a sweep\'s Open PR has focus again, and a sweep under the drawer it opened from then goes back to where that drawer came from', async () => {
  await withPrs(async (page) => {
    const bot = botOf(page.view)
    const cell = () => page.one(`[data-focus-key="agent-open:${bot.number}"]`)
    const openPr = () => page.by('sweep-drawer').querySelector(`[aria-label="Open the drawer of #${bot.number}"]`)!
    await page.click(cell())
    await page.click(page.by('drawer').querySelector('[data-focus-key="sweep-open"]')!)
    await returns(page, 'Open PR', openPr, 'drawer')
    // the drawer it came from went with that Escape's layer, so the sweep has its place
    assert.equal(page.by('sweep-drawer').hidden, false)
    await page.escape()
    assert.equal(said(page.focused()), said(cell()))
  })
})

test('PR page: a log\'s run link has focus again when the drawer it opened closes', async () => {
  await withPrs(async (page) => {
    await page.click(page.by('auto-review-button'))
    await page.click(page.by('auto-review-popover').querySelector('[data-auto-log]')!)
    await returns(page, 'log run link', () => page.by('auto-log').querySelector('[data-auto-log-run]')!, 'sweep-drawer')
  })
})

test('PR page: every other report and handoff opener in the two drawers has focus again when the panel closes', async () => {
  let number = 0
  const serve = (url: string, view: View): unknown => {
    const bot = botOf(view)
    number = bot.number
    if (url === '/api/view') {
      bot.agent = {
        ...bot.agent!, state: 'done', runId: 7, runner: 'claude', command: 'review-pr', args: [String(bot.number)], status: 'done', startedAt: '2026-10-26T13:00:00Z', finishedAt: '2026-10-26T13:05:00Z', text: 'Clean · not posted',
        result: { kind: 'review', verdict: 'clean', recommendation: null, findings: 0, ci: 'green', posted: null, notPostedReason: 'postBlocked', report: `~/agents/output/PR-${bot.number}.md` }, postOffer: { runId: 7 },
      } as OpenRow['agent']
      return view
    }
    if (url === `/api/prs/${bot.number}/reports`) return [{ ...entry(bot.number), tandem: true, reviewers: [{ slot: 1, attempt: 1, runner: 'claude', model: null, access: null, fallback: false, outcome: 'done', verdict: null, id: null, name: 'PR-draft.md' }] }]
    if (url === `/api/prs/${bot.number}/handoffs`) return { number: bot.number, head: null, handoffs: [{ id: 4, name: 'Invented handoff', createdAt: '2026-10-26T13:00:00Z', kind: 'generated', current: true, note: null, shortHead: null, command: 'generate', runId: null }], write: null, offer: { disabled: true, text: '' }, sessionsProblem: null }
    if (url === '/api/handoffs/4') return report
    return prServe(url, view)
  }
  await withPage('app', 'index.html', serve, async (page) => {
    await page.click(page.one('[data-focus-key="group:others:bots"]'))
    await page.click(page.one(`[data-focus-key="agent-open:${number}"]`))
    const inside = (root: string, prefix: string): FakeElement => {
      const found = page.by(root).querySelectorAll('[data-focus-key]').find((each) => each.getAttribute('data-focus-key')!.startsWith(prefix))
      assert.ok(found !== undefined, `no ${prefix} in #${root}: ${page.by(root).querySelectorAll('[data-focus-key]').map((each) => each.getAttribute('data-focus-key')).join(' ')}`)
      return found
    }
    for (const prefix of [`report:disk:PR-${number}.md:`, 'handoff:4', 'result-report:', 'next:report:']) await returns(page, prefix, () => inside('drawer', prefix), 'report-panel')
    await page.escape()
    await page.click(page.one('[data-focus-key="sweep-status"]'))
    await returns(page, 'the sweep\'s Open report', () => inside('sweep-drawer', 'sweep-report:'), 'report-panel')
  })
})

// ---- the Board and a work item's page

const itemOf = (id: number, patch: Partial<WorkItemView>): WorkItemView => ({
  id, title: 'Invented crane retries', ticketKey: null, status: 'in_progress', kind: null, parentId: null, ready: true, blockers: [], stage: 'approved', stageLabel: 'Approved', lane: 'needsYou', reason: 'Approved', action: { kind: 'open' },
  ticketStatus: null, prs: [], links: [], updatedAt: null, fetchedAt: null, session: null, ...patch,
} as WorkItemView)
const linked = (number: number) => ({ linkId: number, number, title: 'Invented title', url: null, state: 'open' as const, origin: 'auto' as const })
const dispatch = { state: 'ok', url: null, project: null, error: null, lastAttemptAt: null, lastSuccessAt: null } as const

test('Board: a card\'s Merge and Reply buttons each have focus again when the PR drawer closes', async () => {
  let numbers: number[] = []
  const list = (view: View): WorkList => {
    numbers = rowsOf(view).slice(0, 2).map((row) => row.number)
    const [first, second] = numbers as [number, number]
    return {
      dispatch, note: null, unlinked: [], items: [
        itemOf(1, { prs: [linked(first)], action: { kind: 'merge', pr: first } }),
        itemOf(2, { prs: [linked(second)], action: { kind: 'reply', pr: second } }),
        // a second item on the same PR, whose button is its own
        itemOf(3, { prs: [linked(first)], action: { kind: 'merge', pr: first } }),
      ],
    } as WorkList
  }
  await withPage('boardpage', 'board.html', (url, view) => url === '/api/work' ? list(view) : prServe(url, view), async (page) => {
    for (const [what, item] of [['Merge', 1], ['Reply', 2], ['Merge on a second card', 3]] as const) {
      await returns(page, what, () => page.one(`article[data-work="${item}"]`).querySelector('[data-open-pr]')!, 'drawer')
    }
  })
})

// what GET /api/work/{id}/plan answers for an invented item with one plan line
const planOf = (id: number, patch: Record<string, unknown> = {}): unknown => ({
  id, title: 'Invented crane retries', ticketKey: 'ORB-251', ticketUrl: 'https://example.atlassian.net/browse/ORB-251', kind: 'work', stage: 'ready', stageLabel: 'Ready to start', note: null,
  milestone: { id: 90, title: 'Invented phase one', kind: 'milestone', path: ['Invented program'] },
  lines: [{
    number: 7, key: 'invented/crane', text: 'Invented deliverable', group: 'A', detail: 'Invented acceptance', weeks: '2-3', tickets: ['ORB-251'], prs: [41], sourceUrl: null,
    stated: { status: 'Invented status', evidence: 'See ORB-251' }, links: { tickets: { 'ORB-251': 'https://example.atlassian.net/browse/ORB-251' }, status: [], evidence: [{ at: 4, length: 7, url: 'https://example.atlassian.net/browse/ORB-251' }] },
    items: [], coverage: 'covered', dismissedWhy: null, current: true, document: { sourceKind: 'sow', sourceId: 'invented-sow', title: 'Invented statement of work', url: null },
  }],
  ...patch,
})

const boardWorld = async (check: (page: Page, control: { asked: string[], text: (value: string) => void, items: (ids: number[]) => void }) => Promise<void>): Promise<void> => {
  let text = 'Invented deliverable'
  let ids = [1, 2]
  const asked: string[] = []
  const list = (): WorkList => ({ dispatch, note: null, unlinked: [], items: ids.map((id) => itemOf(id, { ticketKey: 'ORB-251', ticketUrl: 'https://example.atlassian.net/browse/ORB-251', action: id === 1 ? { kind: 'verify' } : { kind: 'open' } })) })
  await withPage('boardpage', 'board.html', (url, view) => {
    const plan = /^\/api\/work\/(\d+)\/plan$/.exec(url)
    if (plan !== null) {
      asked.push(url)
      const answered = planOf(Number(plan[1])) as { lines: Record<string, unknown>[] }
      answered.lines[0]!.text = text
      return answered
    }
    return url === '/api/work' ? list() : prServe(url, view)
  }, (page) => check(page, { asked, text: (value) => { text = value }, items: (value) => { ids = value } }))
}

test('Board: the Plan lines button and a click on the card itself open the plan drawer, which shows the item\'s lines and milestone; closing it, and a redraw under it, give focus back to that card\'s button', async () => {
  await boardWorld(async (page, world) => {
    const button = (id: number) => () => page.one(`[data-focus-key="board-plan:${id}"]`)
    // nothing is read until a drawer opens
    await page.repaint()
    assert.deepEqual(world.asked, [])
    await returns(page, 'Plan lines', button(1), 'plan-drawer')
    assert.deepEqual(world.asked.filter((url) => url !== '/api/work/1/plan'), [])
    await returns(page, 'card click', button(2), 'plan-drawer', () => page.click(page.one('article[data-work="2"] .board-why')))
    await page.click(page.one('article[data-work="1"] .board-why'))
    const drawer = page.by('plan-drawer')
    for (const shown of ['Invented deliverable', 'Invented acceptance', '2-3', 'ORB-251', '#41', 'Invented status', 'See ORB-251', 'Invented phase one', 'Invented program', 'Invented statement of work', 'Ready to start']) assert.ok(drawer.textContent.includes(shown), shown)
    assert.equal(drawer.querySelector('a[href="/work/1"]')!.textContent, 'Open the item\'s page')
    assert.ok(drawer.querySelector('a[href="https://example.atlassian.net/browse/ORB-251"]'))
    // the 30 second read draws the Board again and reads the open drawer's item again, which stays open with what changed
    world.text('Invented deliverable, reworded')
    await page.repaint()
    assert.equal(drawer.hidden, false)
    assert.ok(drawer.textContent.includes('Invented deliverable, reworded'))
    // another card switches it, the same card closes it
    await page.click(page.one('article[data-work="2"] .board-why'))
    assert.ok(drawer.textContent.includes('#2'))
    await page.click(page.one('article[data-work="2"] .board-why'))
    assert.equal(drawer.hidden, true)
  })
})

test('Board: a card\'s links, buttons, Verify note, and selected text keep their own clicks, and a press on a card leaves the drawer to it', async () => {
  await boardWorld(async (page) => {
    const closed = (what: string) => assert.equal(page.by('plan-drawer').hidden, true, what)
    await page.click(page.one('article[data-work="1"] h3 a'))
    closed('title link')
    await page.click(page.one('article[data-work="1"] a[data-ticket]'))
    closed('ticket link')
    await page.click(page.one('[data-board-verify="1"]'))
    closed('Verify')
    await page.click(page.one('article[data-work="1"] textarea'))
    closed('Verify note')
    await page.click(page.one('article[data-work="1"] .work-form-label'))
    closed('inside the Verify form')
    page.fake.document.getSelection = () => ({ isCollapsed: false, containsNode: (node) => node === page.one('article[data-work="2"]') })
    await page.click(page.one('article[data-work="2"] .board-why'))
    closed('selected text')
    page.fake.document.getSelection = () => null
    // with the drawer open, a press on another card is that card's, so the drawer is not closed and reopened under the pointer
    await page.click(page.one('article[data-work="2"] .board-why'))
    page.one('article[data-work="1"] .board-why').dispatch('pointerdown')
    assert.equal(page.by('plan-drawer').hidden, false)
    page.one('[data-focus-key="board-plan:1"]').dispatch('pointerdown')
    assert.equal(page.by('plan-drawer').hidden, false)
    // and a press on plain page area closes it, as it closes every drawer
    page.by('main').dispatch('pointerdown')
    assert.equal(page.by('plan-drawer').hidden, true)
  })
})

test('Board: with the card gone from the Board, the drawer stays open and closes without error; a read that fails says why', async () => {
  await boardWorld(async (page, world) => {
    await page.click(page.one('[data-focus-key="board-plan:2"]'))
    world.items([1])
    await page.repaint()
    assert.equal(page.by('plan-drawer').hidden, false)
    await page.escape()
    assert.equal(page.by('plan-drawer').hidden, true)
  })
  const list: WorkList = { dispatch, note: null, unlinked: [], items: [itemOf(1, {})] }
  await withPage('boardpage', 'board.html', (url, view) => url === '/api/work' ? list : prServe(url, view), async (page) => {
    await page.click(page.one('[data-focus-key="board-plan:1"]'))
    assert.match(page.by('plan-drawer').textContent, /could not be read: HTTP 404/)
  })
})

test('Work item page: a PR in Delivery has focus again when the PR drawer closes, and keeps it through the next read', async () => {
  const detail = (view: View): WorkItemDetail => ({ ...itemOf(1, { prs: [linked(rowsOf(view)[0]!.number)] }), removedLinks: [] })
  const serve = (url: string, view: View): unknown => {
    if (url === '/api/work') return { dispatch, note: null, items: [], unlinked: [] }
    if (url === '/api/work/1') return detail(view)
    return prServe(url, view)
  }
  await withPage('workpage', 'work.html', serve, async (page) => {
    const control = () => page.one('button[data-open-pr]')
    await returns(page, 'Delivery PR', control, 'drawer')
    await page.repaint()
    assert.ok(page.focused() === control(), 'the next redraw keeps it')
  }, '/work/1')
})

// what GET /api/work/2/start answers, for an invented item
const startView = {
  id: 2, title: 'Invented start', size: null, runner: 'claude', trials: [], estimate: null, prompt: 'Invented prompt',
  providers: [{ runner: 'claude', label: 'Claude', problem: null, models: [{ value: 'sonnet', label: 'sonnet' }], pick: { value: 'sonnet', source: 'slot', notice: null } }],
}

for (const [name, html, path] of [['boardpage', 'board.html', '/board'], ['workpage', 'work.html', '/work/2']] as const) {
  test(`${name}: Start opens the Start panel, which the page's reads leave open over the page as it was, and has focus again when Escape closes it`, async () => {
    const item = itemOf(2, { action: { kind: 'start' } })
    const serve = (url: string, view: View): unknown => {
      if (url === '/api/work') return { dispatch, note: null, unlinked: [], items: [item] }
      if (url === '/api/work/2') return { ...item, removedLinks: [] }
      if (url === '/api/work/2/builds') return { builds: [] }
      return url === '/api/work/2/start' ? startView : prServe(url, view)
    }
    await withPage(name, html, serve, async (page) => {
      const button = page.one('[data-build-start="2"]')
      await page.click(button)
      assert.match(page.one('.start-panel').textContent, /Invented start/)
      await page.repaint()
      assert.ok(page.one('[data-build-start="2"]') === button, 'the page waits while the panel is open')
      await page.escape()
      assert.equal(page.fake.document.querySelector('.start-panel'), null)
      assert.ok(page.focused() === page.one('[data-build-start="2"]'))
      await page.repaint()
      assert.ok(page.one('[data-build-start="2"]') !== button, 'and reads again once it has closed')
    }, path)
  })
}

test('Board: every focusable control keeps focus through a redraw, which does not scroll to it, and the Verify note keeps its text, caret, and scroll', async () => {
  const list: WorkList = {
    dispatch, note: null,
    unlinked: [{ number: 113, title: 'Invented unlinked change', url: 'https://github.com/example/orbit/pull/113', tickets: [], reason: null }],
    items: [
      itemOf(1, { ticketKey: 'ORB-251', ticketUrl: 'https://example.atlassian.net/browse/ORB-251', action: { kind: 'verify' } }),
      itemOf(2, { action: { kind: 'start' } }),
      itemOf(3, { lane: 'done', action: { kind: 'open' } }),
    ],
  }
  await withPage('boardpage', 'board.html', (url, view) => url === '/api/work' ? list : url === '/api/work/2/start' ? startView : prServe(url, view), async (page) => {
    const controls = () => page.by('main').querySelectorAll('a, button, input, select, textarea, summary, [tabindex], [contenteditable]')
    const kept = async (index: number): Promise<void> => {
      const before = controls()[index]!
      before.focus()
      await page.repaint()
      const after = controls()[index]!
      assert.ok(after !== before, 'the Board was drawn again')
      assert.equal(said(page.focused()), said(after))
      assert.ok(page.focused() === after, said(after))
      assert.equal(page.fake.document.focusKeptScroll, true, said(after))
    }
    const count = controls().length
    assert.ok(count > 10, `${count} controls`)
    for (let index = 0; index < count; index += 1) await kept(index)

    // the 30 second read waits while a Verify is open, but other redraws, such as a Start on another card, do not
    await page.click(page.one('[data-board-verify="1"]'))
    const note = () => page.one('textarea[data-verify-note="1"]')
    press(page.one('[data-build-start="2"]'))
    await settle()
    const typed = note()
    typed.value = 'Checked the invented crane'
    typed.dispatch('input')
    typed.setSelectionRange(3, 9)
    typed.scrollTop = 24
    press(page.one('.start-panel [data-start-panel="start"]'))
    const drawn = note()
    assert.ok(drawn !== typed, 'the Board was drawn again')
    drawn.focus()
    await settle()
    assert.ok(note() !== drawn, 'and again once the start was answered')
    assert.ok(page.focused() === note(), said(page.focused()))
    assert.deepEqual([note().value, note().selectionStart, note().selectionEnd, note().scrollTop], ['Checked the invented crane', 3, 9, 24])
  })
})

// ---- the Reports page

test('Reports page: a report\'s Open has focus again when the panel closes, after the list was read again', async () => {
  await withPage('reportspage', 'reports.html', (url) => {
    if (url.startsWith('/api/reports?') || url === '/api/reports') return { entries: [entry(101)], page: 1, pages: 1, total: 1 }
    return url === '/api/work' ? { dispatch, note: null, items: [], unlinked: [] } : undefined
  }, async (page) => {
    await returns(page, 'Open', () => page.one('[data-open-report]'), 'report-panel')
  }, '/reports')
})
