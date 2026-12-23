// test/ui-confirm-top.test.ts
// where Cancel and Start sit in every start confirmation (section 8 of DESIGN.md, Drawer and Sweeps), driven through the real page code: public/drawer.ts and public/sweepdrawer.ts build each confirmation against the fake document in test/fake-dom.ts, from cells and a sweep start the server's own agentCell and sweepStartOf describe. The row of Cancel then Start is the confirmation's first child and holds its first two controls, the other controls follow it, and its labels, focus keys, initial focus, handlers, Escape, outside press, and disabled state are those the row had at the bottom. The row is pinned to the top of the drawer while a tall confirmation scrolls: the stylesheet's rules are read as written, since the fake document has no layout; the page's measure of the row's height is driven through a recording ResizeObserver; and the focus handling that scrolls a control out from under the row is driven with rectangles set by hand, a recording requestAnimationFrame, and focusin as a browser fires it. Every expected value here is a literal written out, not taken from the code under test
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { OpenRow, Stack } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell } from '../src/launcher.ts'
import type { StartKind } from '../src/launcher.ts'
import { sweepStartOf } from '../src/sweeps.ts'
import type { SweepsView } from '../src/sweeps.ts'
import type { AgentCell } from '../public/agent.ts'
import { createDrawer } from '../public/drawer.ts'
import { slideOutsOf } from '../public/slideout.ts'
import { createSweepDrawer } from '../public/sweepdrawer.ts'
import { scenario } from './fixtures/scenario.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeDocument, FakeElement } from './fake-dom.ts'
import { openPage1, openPage2 } from './helpers.ts'

type Sent = { url: string, method: string, body: Record<string, unknown> | null }

const slides = (doc: unknown): ReturnType<typeof slideOutsOf> => slideOutsOf(doc as Document)
const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }

// a ResizeObserver that records what each one observes and whether it let go; a test delivers a resize by hand. It replaces the fake browser's silent one, and the fake's restore puts the original back
type Watch = { callback: () => void, targets: FakeElement[], disconnected: boolean }
const recordResizes = (): Watch[] => {
  const watches: Watch[] = []
  const observer = new Proxy(Object, {
    construct: (_target, [callback]: [() => void]) => {
      const watch: Watch = { callback, targets: [], disconnected: false }
      watches.push(watch)
      return { observe: (element: FakeElement) => void watch.targets.push(element), disconnect: () => {
        watch.disconnected = true
      } }
    },
  })
  Object.defineProperty(globalThis, 'ResizeObserver', { value: observer, configurable: true, writable: true })
  return watches
}

// requestAnimationFrame, which the fake browser lacks: a frame runs only when the test runs the frames queued so far
type Frames = { queued: (() => void)[], run: () => void, restore: () => void }
const recordFrames = (): Frames => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  const queued: (() => void)[] = []
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: (callback: () => void) => queued.push(callback), configurable: true, writable: true })
  return {
    queued,
    run: () => {
      for (const callback of queued.splice(0)) callback()
    },
    restore: () => {
      if (saved === undefined) delete (globalThis as Record<string, unknown>).requestAnimationFrame
      else Object.defineProperty(globalThis, 'requestAnimationFrame', saved)
    },
  }
}

// a rectangle in the viewport, from its top to its bottom, across the drawer
const at = (top: number, bottom: number) => () => ({ height: bottom - top, width: 400, left: 0, top, bottom })

// focus as a browser gives it: the element becomes the active one and focusin bubbles from it
const focusOn = (element: FakeElement): void => {
  element.focus()
  element.dispatch('focusin')
}

// the row is measured at this height, and the page rounds it up to whole pixels on the confirmation
const resize = (watches: Watch[], row: FakeElement, height: number): Watch => {
  const watch = watches.find((entry) => entry.targets.includes(row))
  assert.ok(watch !== undefined, 'the row\'s height is observed')
  row.getBoundingClientRect = () => ({ height, width: 400, left: 0 })
  watch.callback()
  return watch
}

const prOf = async (number: number): Promise<RawOpenPr> => {
  const nodes = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  const pr = nodes.find((entry) => entry.number === number)
  assert.ok(pr !== undefined, `fixture PR #${number}`)
  return pr
}

const rowOf = (number: number, agent: AgentCell): OpenRow => ({
  number, section: 'others', url: `https://example.test/octo-example/orbit/pull/${number}`, title: 'feat(pager): page the audit list',
  author: { login: 'sam-tran', alias: 'Sam' }, headRef: 'feat/pager', baseRef: 'main', primaryBase: true, headOid: '755b78b',
  headSha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', merge: { state: 'needsReview', label: 'Needs review' }, issues: [], agent,
} as unknown as OpenRow)

// what a control is called in these checks: its focus key, or its tag and name when it has none
const keyOf = (element: FakeElement): string => element.getAttribute('data-focus-key') ?? `${element.tag}:${element.getAttribute('name') ?? ''}`
const controlsIn = (box: FakeElement): FakeElement[] => box.querySelectorAll('button, input, select, textarea, [tabindex]')

// the shape every start confirmation shares: the row first, Cancel then Start, as the first two controls, and nothing of the row's left at the bottom
const assertActionsFirst = (confirm: FakeElement, go: string, document: FakeDocument): FakeElement => {
  const children = confirm.children
  const row = children[0]
  assert.ok(row !== undefined, 'the confirmation has children')
  assert.equal(row.className, 'confirm-actions confirm-actions-top', 'the action row is the confirmation\'s first child, left-aligned')
  assert.deepEqual(row.querySelectorAll('button').slice(0, 2).map((button) => [button.textContent, button.getAttribute('data-focus-key')]), [['Cancel', 'confirm-cancel'], [go, 'confirm-go']])
  const controls = controlsIn(confirm)
  assert.deepEqual(controls.slice(0, 2).map(keyOf), ['confirm-cancel', 'confirm-go'], 'Cancel and Start are the first two controls, Cancel first')
  // the old placement, the row last and under the facts, no longer holds
  assert.notEqual(children.at(-1), row)
  assert.equal(confirm.querySelectorAll('.confirm-actions').length, 1, 'there is no second row at the bottom')
  const heading = confirm.querySelector('h4')
  assert.ok(heading !== null && children.indexOf(heading) > children.indexOf(row), 'the heading follows the row')
  const facts = confirm.querySelector('dl')
  assert.ok(facts !== null && children.indexOf(facts) > children.indexOf(heading), 'the facts follow the heading')
  // the refusal line sits right under the row, where a refusal is seen with the buttons
  assert.equal(children[1]?.getAttribute('role'), 'alert')
  // Cancel takes focus first, and the row is scrolled into view for a confirmation taller than the drawer
  assert.equal(document.activeElement?.getAttribute('data-focus-key'), 'confirm-cancel')
  assert.deepEqual(row.scrolled, [{ block: 'nearest' }])
  return row
}

// busy is the Start button's text while the request is on its way, Starting… unless given; failing marks the PR's Unit tests check failed on its head, which a Fix CI start needs
type Case = { name: string, number: number, kind: StartKind, stack?: Stack, go: string, after: string[], busy?: string, failing?: boolean }

// the controls after Cancel and Start are listed in the order they had before the row moved
const cases: Case[] = [
  { name: 'a review of someone else\'s PR', number: 113, kind: 'default', go: 'Start', after: ['copy-command', 'confirm-runner:claude', 'confirm-runner:codex', 'confirm-model', 'confirm-extra-on'] },
  { name: 'a review in tandem', number: 113, kind: 'tandem', go: 'Start', after: ['copy-command', 'confirm-primary-runner', 'confirm-primary-model', 'confirm-secondary-runner', 'confirm-secondary-model', 'confirm-extra-on'] },
  { name: 'a re-review', number: 106, kind: 'default', go: 'Start', after: ['copy-command', 'confirm-runner:claude', 'confirm-runner:codex', 'confirm-model', 'confirm-extra-on'] },
  { name: 'a re-review in tandem', number: 106, kind: 'tandem', go: 'Start', after: ['copy-command', 'confirm-primary-runner', 'confirm-primary-model', 'confirm-secondary-runner', 'confirm-secondary-model', 'confirm-extra-on'] },
  { name: 'a self-review', number: 104, kind: 'default', go: 'Start', after: ['copy-command', 'confirm-runner:claude', 'confirm-runner:codex', 'confirm-model', 'confirm-comments', 'confirm-extra-on'] },
  { name: 'a self-review in tandem', number: 104, kind: 'tandem', go: 'Start', after: ['copy-command', 'confirm-primary-runner', 'confirm-primary-model', 'confirm-secondary-runner', 'confirm-secondary-model', 'confirm-extra-on'] },
  { name: 'a stack review', number: 111, kind: 'stack', stack: { position: 2, size: 3 }, go: 'Start', after: ['copy-command', 'confirm-runner:claude', 'confirm-runner:codex', 'confirm-model', 'confirm-extra-on'] },
  { name: 'a relevancy check', number: 104, kind: 'relevancy', go: 'Start', after: ['copy-command', 'confirm-runner:claude', 'confirm-runner:codex'] },
  { name: 'a Fix session', number: 101, kind: 'fix', go: 'Start fix session', after: ['copy-command', 'confirm-provider:', 'confirm-provider:claude', 'confirm-provider:codex', 'confirm-context-fresh'], busy: 'Starting fix session…' },
  { name: 'a Fix CI start', number: 101, kind: 'fixCi', go: 'Start Fix CI', after: ['copy-command', 'confirm-runner:claude', 'confirm-runner:codex'], busy: 'Starting Fix CI…', failing: true },
]

// the PR with its Unit tests check failed on its head, as the CI failing chip reads it
const withFailingCheck = (pr: RawOpenPr): RawOpenPr => {
  const commit = pr.headCommit.nodes[0]!.commit
  const contexts = commit.statusCheckRollup!.contexts
  return { ...pr, headCommit: { nodes: [{ commit: { ...commit, statusCheckRollup: { contexts: { ...contexts, nodes: contexts.nodes.map((context) => context.__typename === 'CheckRun' && context.name === 'Unit tests' ? { ...context, conclusion: 'FAILURE' } : context) } } } }] } }
}

type DrawerPage = { root: FakeElement, document: FakeDocument, sent: Sent[], watches: Watch[], frames: Frames, drawer: ReturnType<typeof createDrawer>, release: () => void, byKey: (key: string) => FakeElement | null, confirm: () => FakeElement | null }

// the real drawer on the fake page with the start's confirmation asked; a start's request waits until release, so the state while it is on its way can be seen
const withDrawer = async (item: Case, check: (page: DrawerPage) => Promise<void>): Promise<void> => {
  const pr = await prOf(item.number)
  const cell = agentCell(item.failing === true ? withFailingCheck(pr) : pr, config, undefined, undefined, item.stack ?? null) as unknown as AgentCell
  const sent: Sent[] = []
  let release = (): void => undefined
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    sent.push({ url: String(input), method, body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null })
    if (method === 'POST') return new Promise<Response>((resolve) => {
      release = () => resolve(answer(200, { id: 1 }))
    })
    return answer(200, [])
  }) as typeof fetch)
  const watches = recordResizes()
  const frames = recordFrames()
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement,
      token: 'token-1',
      nowMs: () => Date.parse('2026-10-28T15:00:00Z'),
      rowOf: (number) => number === item.number ? rowOf(item.number, cell) : undefined,
      repo: () => scenario.repo,
      viewer: () => scenario.viewer,
      say: () => undefined,
      reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
      sweepLink: () => null,
      openSweep: () => undefined,
    })
    drawer.open(item.number, { key: `agent:${item.number}`, number: item.number }, item.kind)
    await settle()
    sent.length = 0
    await check({
      root,
      document: fake.document,
      sent,
      watches,
      frames,
      drawer,
      release: () => release(),
      byKey: (key) => root.querySelector(`[data-focus-key="${key}"]`),
      confirm: () => root.querySelector('.confirm'),
    })
  } finally {
    frames.restore()
    fake.restore()
  }
}

const posts = (sent: Sent[]): Sent[] => sent.filter((request) => request.method === 'POST')

for (const item of cases) {
  test(`${item.name}: the confirmation opens with Cancel then ${item.go} first, left-aligned, and its other controls after them in their order`, async () => {
    await withDrawer(item, async (page) => {
      const confirm = page.confirm()
      assert.ok(confirm !== null, 'the confirmation is open')
      const row = assertActionsFirst(confirm, item.go, page.document)
      assert.deepEqual(controlsIn(confirm).slice(2).map(keyOf), item.after)
      // the pinned row's measured height, rounded up, is kept on the confirmation for the scroll margin of everything under the row, and follows the row when it wraps
      assert.equal(confirm.style.getPropertyValue('--confirm-actions-height'), '')
      resize(page.watches, row, 47.2)
      assert.equal(confirm.style.getPropertyValue('--confirm-actions-height'), '48px')
      const watch = resize(page.watches, row, 86)
      assert.equal(confirm.style.getPropertyValue('--confirm-actions-height'), '86px')
      assert.equal(watch.disconnected, false)
      // pinning the row moves no focus: Cancel keeps it
      assert.equal(page.document.activeElement?.getAttribute('data-focus-key'), 'confirm-cancel')
      // once the confirmation closes, the observer of its row lets go and measures nothing more
      press(page.byKey('confirm-cancel') as FakeElement)
      resize(page.watches, row, 120)
      assert.equal(watch.disconnected, true)
      assert.equal(confirm.style.getPropertyValue('--confirm-actions-height'), '86px')
    })
  })

  test(`${item.name}: a control that takes focus under the pinned row is scrolled out from under it, at once and again after the browser's own scroll, and focus stays where it went`, async () => {
    await withDrawer(item, async (page) => {
      const confirm = page.confirm() as FakeElement
      const row = confirm.children[0] as FakeElement
      const body = page.root.querySelector('.drawer-body') as FakeElement
      // a tall confirmation scrolled so its row is pinned at the drawer's top, 48px high
      body.scrollTop = 300
      row.getBoundingClientRect = at(0, 48)
      // focus in the row itself moves nothing
      const cancel = page.byKey('confirm-cancel') as FakeElement
      cancel.getBoundingClientRect = at(8, 40)
      focusOn(cancel)
      page.frames.run()
      assert.equal(body.scrollTop, 300)
      const first = item.after[0]
      if (first === undefined) return
      const control = page.byKey(first) as FakeElement
      // a control clear of the row stays where it is
      control.getBoundingClientRect = at(60, 80)
      focusOn(control)
      assert.equal(page.frames.queued.length, 1, 'a second check waits for the next frame')
      page.frames.run()
      assert.equal(body.scrollTop, 300)
      // a control the row covers in part moves down by the overlap, 28px, and the 8px gap under the row
      control.getBoundingClientRect = at(20, 40)
      focusOn(control)
      assert.equal(body.scrollTop, 264)
      assert.equal(page.document.activeElement, control)
      // the browser's own scroll to the focused control left it under the row again; the next frame clears it
      control.getBoundingClientRect = at(30, 50)
      page.frames.run()
      assert.equal(body.scrollTop, 238)
      // a control scrolled wholly above the drawer's top comes down to the gap under the row
      control.getBoundingClientRect = at(-100, -80)
      focusOn(control)
      assert.equal(body.scrollTop, 82)
      page.frames.queued.length = 0
      assert.equal(page.document.activeElement, control)
      // once the confirmation has closed, a focus event its control still delivers moves nothing
      press(page.byKey('confirm-cancel') as FakeElement)
      const scroll = body.scrollTop
      control.dispatch('focusin')
      page.frames.run()
      assert.equal(body.scrollTop, scroll)
    })
  })

  test(`${item.name}: Cancel, Escape, and an outside press behave as before, and Start sends the start with both buttons disabled while it is on its way`, async () => {
    await withDrawer(item, async (page) => {
      // Cancel closes the confirmation, sends nothing, and gives focus back to the start's own button
      press(page.byKey('confirm-cancel') as FakeElement)
      assert.equal(page.confirm(), null)
      assert.equal(page.document.activeElement?.getAttribute('data-focus-key'), `start:${item.kind}`)
      // the start's own button asks again, and the row is first again
      press(page.byKey(`start:${item.kind}`) as FakeElement)
      assertActionsFirst(page.confirm() as FakeElement, item.go, page.document)
      // a press inside the drawer closes nothing; Escape closes the confirmation first
      assert.equal(slides(page.document).press(page.confirm() as unknown as Element), false)
      assert.ok(page.confirm() !== null)
      assert.equal(slides(page.document).escape(), true)
      assert.equal(page.confirm(), null)
      assert.equal(page.drawer.isOpen(), true)
      assert.equal(page.document.activeElement?.getAttribute('data-focus-key'), `start:${item.kind}`)
      assert.deepEqual(posts(page.sent), [])
      // Start sends the start; while it is on its way both buttons are disabled, and neither Escape nor an outside press closes anything
      press(page.byKey(`start:${item.kind}`) as FakeElement)
      press(page.byKey('confirm-go') as FakeElement)
      await settle()
      const go = page.byKey('confirm-go') as FakeElement
      assert.equal((page.byKey('confirm-cancel') as FakeElement).disabled, true)
      assert.equal(go.disabled, true)
      assert.equal(go.textContent, item.busy ?? 'Starting…')
      assert.equal(slides(page.document).escape(), false)
      assert.equal(slides(page.document).press(null), false)
      assert.ok(page.confirm() !== null)
      assert.deepEqual(posts(page.sent).map((request) => [request.url, request.body?.kind]), [[`/api/prs/${item.number}/runs`, item.kind]])
      page.release()
      await settle()
      assert.equal(page.confirm(), null)
    })
  })
}

test('a start that would wait keeps Start immediately (jump queue) in the row, after Cancel and Start, and its line below with the facts', async () => {
  const cell = agentCell(await prOf(106), { ...config, maxConcurrentReviews: 2 }, undefined, undefined, null, { review: true, selfReview: true, running: 2 }) as unknown as AgentCell
  const fake = installFakeBrowser((async () => answer(200, [])) as unknown as typeof fetch)
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement,
      token: 'token-1',
      nowMs: () => Date.parse('2026-10-28T15:00:00Z'),
      rowOf: (number) => number === 106 ? rowOf(106, cell) : undefined,
      repo: () => scenario.repo,
      viewer: () => scenario.viewer,
      say: () => undefined,
      reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
      sweepLink: () => null,
      openSweep: () => undefined,
    })
    drawer.open(106, { key: 'agent:106', number: 106 }, 'default')
    await settle()
    const confirm = root.querySelector('.confirm') as FakeElement
    const row = assertActionsFirst(confirm, 'Start', fake.document)
    assert.deepEqual(row.querySelectorAll('button').map((button) => button.textContent), ['Cancel', 'Start', 'Start immediately (jump queue)'])
    assert.deepEqual(controlsIn(confirm).slice(0, 3).map(keyOf), ['confirm-cancel', 'confirm-go', 'confirm-jump'])
    const line = confirm.querySelector('[data-confirm="jump"]')
    assert.ok(line !== null && confirm.children.indexOf(line) > confirm.children.indexOf(row))
  } finally {
    fake.restore()
  }
})

test('the sweep: the confirmation opens with Cancel then Start sweep first, left-aligned, its runner and model choice after them, and Cancel, Escape, and Start behave as before', async () => {
  const sent: Sent[] = []
  let release = (): void => undefined
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    sent.push({ url: String(input), method, body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null })
    if (method === 'POST') return new Promise<Response>((resolve) => {
      release = () => resolve(answer(200, { id: 1 }))
    })
    return answer(200, [])
  }) as typeof fetch)
  const watches = recordResizes()
  const frames = recordFrames()
  try {
    const root = fake.document.createElement('aside')
    root.hidden = true
    fake.document.body.appendChild(root)
    const view: SweepsView = { start: sweepStartOf({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }, false), items: [], offers: [] }
    const drawer = createSweepDrawer({
      root: root as unknown as HTMLElement,
      token: 'token-1',
      nowMs: () => Date.parse('2026-10-28T15:00:00Z'),
      sweeps: () => view,
      say: () => undefined,
      reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
    })
    drawer.open({ key: 'sweep-run' }, { ask: true })
    await settle()
    sent.length = 0
    const confirm = (): FakeElement | null => root.querySelector('.confirm')
    const byKey = (key: string): FakeElement | null => root.querySelector(`[data-focus-key="${key}"]`)
    const row = assertActionsFirst(confirm() as FakeElement, 'Start sweep', fake.document)
    assert.deepEqual(controlsIn(confirm() as FakeElement).slice(2).map(keyOf), ['copy-command', 'sweep-runner:claude', 'sweep-runner:codex', 'sweep-model'])
    // its pinned row's height is measured onto the confirmation, as in the PR drawer
    resize(watches, row, 47.2)
    assert.equal(confirm()?.style.getPropertyValue('--confirm-actions-height'), '48px')
    // a control that takes focus under the pinned row is scrolled out from under it, at once and on the next frame, and keeps focus
    const body = root.querySelector('.drawer-body') as FakeElement
    body.scrollTop = 300
    row.getBoundingClientRect = at(0, 48)
    const picker = byKey('sweep-model') as FakeElement
    picker.getBoundingClientRect = at(20, 50)
    focusOn(picker)
    assert.equal(body.scrollTop, 264)
    picker.getBoundingClientRect = at(40, 70)
    frames.run()
    assert.equal(body.scrollTop, 248)
    assert.equal(fake.document.activeElement, picker)
    const cancelButton = byKey('confirm-cancel') as FakeElement
    cancelButton.getBoundingClientRect = at(8, 40)
    focusOn(cancelButton)
    frames.run()
    assert.equal(body.scrollTop, 248)
    // Cancel closes it and sends nothing; the drawer's own Start asks again; Escape closes the confirmation before the drawer
    press(byKey('confirm-cancel') as FakeElement)
    assert.equal(confirm(), null)
    press(byKey('sweep-run') as FakeElement)
    assertActionsFirst(confirm() as FakeElement, 'Start sweep', fake.document)
    assert.equal(slides(fake.document).press(confirm() as unknown as Element), false)
    assert.equal(slides(fake.document).escape(), true)
    assert.equal(confirm(), null)
    assert.equal(drawer.isOpen(), true)
    assert.deepEqual(posts(sent), [])
    // Start sends the sweep, with both buttons disabled and Escape ignored while it is on its way
    press(byKey('sweep-run') as FakeElement)
    press(byKey('confirm-go') as FakeElement)
    await settle()
    assert.equal((byKey('confirm-cancel') as FakeElement).disabled, true)
    assert.equal((byKey('confirm-go') as FakeElement).disabled, true)
    assert.equal(slides(fake.document).escape(), false)
    assert.deepEqual(posts(sent).map((request) => request.url), ['/api/sweeps'])
    release()
    await settle()
    assert.equal(confirm(), null)
  } finally {
    frames.restore()
    fake.restore()
  }
})

// the confirmations that start nothing keep their row last, right-aligned: the move is for the start confirmations alone
test('a stop confirmation keeps its row at the bottom', async () => {
  const base = agentCell(await prOf(113), config, undefined, undefined, null) as unknown as AgentCell
  const runningCell = { ...base, state: 'running', status: 'running', runId: 7, runner: 'claude', command: 'review-pr', args: ['113'], label: 'Review', startedAt: '2026-10-28T14:55:00Z', lastStepAt: '2026-10-28T14:59:00Z', steps: [] } as unknown as AgentCell
  const fake = installFakeBrowser((async () => answer(200, [])) as unknown as typeof fetch)
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement,
      token: 'token-1',
      nowMs: () => Date.parse('2026-10-28T15:00:00Z'),
      rowOf: (number) => number === 113 ? rowOf(113, runningCell) : undefined,
      repo: () => scenario.repo,
      viewer: () => scenario.viewer,
      say: () => undefined,
      reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
      sweepLink: () => null,
      openSweep: () => undefined,
    })
    drawer.open(113, { key: 'agent:113', number: 113 })
    await settle()
    press(root.querySelector('[data-focus-key="stop"]') as FakeElement)
    const confirm = root.querySelector('.confirm') as FakeElement
    assert.equal(confirm.children.at(-1)?.className, 'confirm-actions')
    assert.equal(confirm.querySelector('.confirm-actions-top'), null)
    // and with no pinned row, focus in it scrolls nothing
    const body = root.querySelector('.drawer-body') as FakeElement
    body.scrollTop = 300
    const cancel = root.querySelector('[data-focus-key="confirm-cancel"]') as FakeElement
    cancel.getBoundingClientRect = at(-40, -10)
    focusOn(cancel)
    assert.equal(body.scrollTop, 300)
  } finally {
    fake.restore()
  }
})

// the stylesheet, read as written with its comments left out: the declarations of every rule whose selector list names this selector exactly, later ones over earlier ones
const css = readFile(join(import.meta.dirname, '..', 'public', 'styles.css'), 'utf8')
const declarationsOf = (text: string, selector: string): Map<string, string> => {
  const found = new Map<string, string>()
  for (const match of text.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(?<=^|[{}])\s*([^;{}@]+?)\s*\{([^{}]*)\}/g)) {
    const [, selectors = '', body = ''] = match
    if (!selectors.split(',').map((entry) => entry.trim()).includes(selector)) continue
    for (const declaration of body.split(';')) {
      const [name = '', ...value] = declaration.split(':')
      if (name.trim() !== '') found.set(name.trim(), value.join(':').trim())
    }
  }
  return found
}

test('the start confirmations\' row is pinned to the top of the drawer\'s scrolling body, left-aligned, above what scrolls under it, on the confirmation\'s own background', async () => {
  const row = declarationsOf(await css, '.confirm-actions-top')
  assert.equal(row.get('position'), 'sticky')
  assert.equal(row.get('top'), '0')
  assert.equal(row.get('z-index'), '1')
  assert.equal(row.get('justify-content'), 'flex-start')
  // an opaque band around the buttons, the confirmation's own color in both treatments, that the negative margin keeps out of the unpinned layout
  assert.equal(row.get('background'), 'inherit')
  assert.equal(row.get('padding-block'), '8px')
  assert.equal(row.get('margin-block'), '-8px')
  // the other confirmations' rows are not pinned
  assert.equal(declarationsOf(await css, '.confirm-actions').get('position'), undefined)
})

test('the row pins to the drawer body, the one scrolling box above it: nothing between them clips or contains it', async () => {
  const text = await css
  assert.equal(declarationsOf(text, '.drawer-body').get('overflow-y'), 'auto')
  for (const selector of ['.confirm', '.confirm-caution', '.drawer-section', '.drawer-section > *']) {
    const rule = declarationsOf(text, selector)
    assert.ok(rule.size > 0, `a rule for ${selector}`)
    assert.deepEqual([...rule.keys()].filter((name) => name.startsWith('overflow') || name === 'contain'), [], selector)
  }
})

test('everything under the pinned row, and nothing in it, keeps a scroll margin of the row\'s measured height, so a control that takes focus is never scrolled in behind the row', async () => {
  const margin = 'calc(var(--confirm-actions-height, 48px) + 8px)'
  const text = await css
  assert.equal(declarationsOf(text, '.confirm:has(> .confirm-actions-top) > :not(.confirm-actions-top)').get('scroll-margin-top'), margin)
  assert.equal(declarationsOf(text, '.confirm:has(> .confirm-actions-top) > :not(.confirm-actions-top) *').get('scroll-margin-top'), margin)
  assert.equal(declarationsOf(text, '.confirm-actions-top').get('scroll-margin-top'), undefined)
})
