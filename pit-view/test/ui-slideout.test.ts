// test/ui-slideout.test.ts
// the behavior every slide-out shares (section 6 of DESIGN.md, Slide-outs), the real public/slideout.ts against the fake document in test/fake-dom.ts: first with bare slide-outs, then through the real PR drawer, sweep drawer, report panel, and log, and last over every page's markup and script
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { OpenRow } from '../src/derive.ts'
import type { View } from '../src/poller.ts'
import type { AgentCell } from '../public/agent.ts'
import { createAutoReviewLogPanel } from '../public/autoreviewlog.ts'
import { createDrawer } from '../public/drawer.ts'
import { createReportPanel } from '../public/reportpanel.ts'
import { editedFrom, mountSlideOuts, slideOutsOf } from '../public/slideout.ts'
import type { SlideOut, SlideOutOptions } from '../public/slideout.ts'
import { createSweepDrawer } from '../public/sweepdrawer.ts'
import { installFakeBrowser, press, tick, typeInto } from './fake-dom.ts'
import type { FakeBrowser, FakeElement } from './fake-dom.ts'

const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

type Bare = { root: FakeElement, heading: FakeElement, control: FakeElement, out: SlideOut, log: string[] }
type Stage = {
  fake: FakeBrowser
  page: FakeElement
  focused: () => string
  add: (id: string, options?: Partial<Omit<SlideOutOptions, 'root' | 'heading'>>) => Bare
  // opens it from the control with this id
  from: (bare: Bare, id: string) => void
  escape: (on?: FakeElement) => boolean
  pressOn: (on: FakeElement) => boolean
}

// slide-outs with a heading and one control each, over a page with one button
const withStage = (check: (stage: Stage) => void): void => {
  const fake = installFakeBrowser((async () => answer(200, [])) as typeof fetch)
  try {
    const doc = fake.document
    const make = (tag: string, id: string): FakeElement => {
      const element = doc.createElement(tag)
      element.setAttribute('id', id)
      return element
    }
    const page = make('button', 'page')
    doc.body.append(page)
    mountSlideOuts(doc as unknown as Document)
    check({
      fake,
      page,
      focused: () => doc.activeElement?.id ?? '',
      add: (id, options = {}) => {
        const [root, heading, control] = [make('aside', id), make('h2', `${id}-heading`), make('button', `${id}-control`)]
        root.hidden = true
        root.append(heading, control)
        doc.body.append(root)
        const log: string[] = []
        const out = slideOutsOf(doc as unknown as Document).create({ root: root as unknown as HTMLElement, heading: heading as unknown as HTMLElement, closed: () => void log.push('closed'), ...options })
        return { root, heading, control, out, log }
      },
      from: (bare, id) => bare.out.open((scope) => scope.querySelector<HTMLElement>(`#${id}`)),
      escape: (on = doc.activeElement ?? doc.body) => on.dispatch('keydown', { key: 'Escape' }),
      pressOn: (on) => on.dispatch('pointerdown'),
    })
  } finally {
    fake.restore()
  }
}

test('Escape closes one slide-out at a time, the topmost first, and each gives focus back to the control that opened it', () => {
  withStage(({ add, from, escape, focused, fake }) => {
    const [first, second] = [add('first'), add('second')]
    from(first, 'page')
    assert.deepEqual([first.root.hidden, focused()], [false, 'first-heading'])
    from(second, 'first-control')
    assert.deepEqual([second.root.hidden, focused()], [false, 'second-heading'])
    assert.equal(escape(), true)
    assert.deepEqual([first.root.hidden, second.root.hidden, focused(), second.log, first.log], [false, true, 'first-control', ['closed'], []])
    // from anywhere on the page, not only from inside it
    assert.equal(escape(fake.document.body), true)
    assert.deepEqual([first.root.hidden, focused(), first.log], [true, 'page', ['closed']])
    assert.equal(escape(), false, 'with none open the key is the page\'s')
  })
})

test('a press outside closes one slide-out at a time, and a press inside any of them closes none', () => {
  withStage(({ add, from, pressOn, focused, fake }) => {
    const [first, second] = [add('first'), add('second', { beside: true })]
    from(first, 'page')
    from(second, 'first-control')
    pressOn(second.control)
    pressOn(first.control)
    assert.deepEqual([first.root.hidden, second.root.hidden], [false, false])
    // plain page area: the press is kept from dropping the focus that just went back
    assert.equal(pressOn(fake.document.body), true)
    assert.deepEqual([first.root.hidden, second.root.hidden, focused()], [false, true, 'first-control'])
    assert.equal(pressOn(fake.document.body), true)
    assert.deepEqual([first.root.hidden, focused()], [true, 'page'])
    assert.equal(pressOn(fake.document.body), false)
  })
})

test('a press that closes one leaves focus to a control that takes it, and a press on a control that opens a slide-out closes nothing', () => {
  withStage(({ add, from, pressOn, page, fake }) => {
    const first = add('first')
    from(first, 'page')
    for (const attribute of ['data-open-agent', 'data-open-pr', 'data-open-report', 'data-sweep', 'data-notice-open']) {
      const opener = fake.document.createElement('button')
      opener.setAttribute(attribute, '7')
      fake.document.body.append(opener)
      assert.equal(pressOn(opener), false)
      assert.equal(first.root.hidden, false, attribute)
    }
    assert.equal(pressOn(page), false, 'the browser moves focus to the button pressed')
    assert.equal(first.root.hidden, true)
  })
})

test('a slide-out over another of the same place covers it, out of reach until it shows again; one beside it does not', () => {
  withStage(({ add, from }) => {
    const [first, second, side] = [add('first'), add('second'), add('side', { beside: true })]
    const covered = (): boolean[] => [first, second, side].map((each) => each.root.getAttribute('data-covered') !== null)
    from(first, 'page')
    from(side, 'first-control')
    assert.deepEqual(covered(), [false, false, false])
    from(second, 'side-control')
    assert.deepEqual(covered(), [true, false, true])
    assert.deepEqual([first, side, second].map((each) => each.root.style.getPropertyValue('--layer')), ['0', '1', '2'])
    second.out.close()
    assert.deepEqual(covered(), [false, false, false])
  })
})

test('closing a slide-out closes what is over it too, and focus goes to its own opener', () => {
  withStage(({ add, from, focused }) => {
    const [first, second] = [add('first'), add('second')]
    from(first, 'page')
    from(second, 'first-control')
    first.out.close()
    assert.deepEqual([first.root.hidden, second.root.hidden, first.log, second.log, focused()], [true, true, ['closed'], ['closed'], 'page'])
    first.out.close()
    assert.deepEqual(first.log, ['closed'], 'closing a closed one does nothing')
  })
})

test('an opener that is gone gives focus to the heading of the slide-out under it', () => {
  withStage(({ add, from, escape, focused }) => {
    const [first, second] = [add('first'), add('second')]
    from(first, 'page')
    from(second, 'first-control')
    first.control.remove()
    escape()
    assert.equal(focused(), 'first-heading')
  })
})

test('one opened again while another is over it comes to the top, and the panel it had beside it closes', () => {
  withStage(({ add, from, escape }) => {
    const [first, side, second] = [add('first'), add('side', { beside: true }), add('second')]
    from(first, 'page')
    from(side, 'first-control')
    from(second, 'first-control')
    from(first, 'second-control')
    assert.deepEqual([first.root.hidden, second.root.hidden, side.root.hidden, first.log], [false, false, true, []])
    escape()
    assert.deepEqual([first.root.hidden, second.root.hidden], [true, false])
  })
})

test('what is open inside a slide-out takes Escape first, and a request on its way holds it against Escape, a press, and a control that would replace it', () => {
  withStage(({ add, from, escape, pressOn, fake }) => {
    let [inner, busy] = [true, false]
    const first = add('first', {
      escape: () => {
        const took = inner
        inner = false
        return took
      },
      busy: () => busy,
    })
    from(first, 'page')
    assert.equal(escape(), true)
    assert.equal(first.root.hidden, false)
    busy = true
    assert.equal(escape(), false)
    pressOn(fake.document.body)
    assert.equal(slideOutsOf(fake.document as unknown as Document).makeWay(), false)
    assert.equal(first.root.hidden, false)
    busy = false
    escape()
    assert.equal(first.root.hidden, true)
  })
})

test('a press outside closes what is open inside a slide-out first, and the slide-out only on the next', () => {
  withStage(({ add, from, pressOn, fake }) => {
    let asking = true
    const first = add('first', { asking: () => asking, escape: () => asking && !(asking = false) })
    from(first, 'page')
    assert.equal(pressOn(fake.document.body), true)
    assert.deepEqual([asking, first.root.hidden], [false, false])
    pressOn(fake.document.body)
    assert.equal(first.root.hidden, true)
  })
})

test('a control of the page closes what is open inside a slide-out and does nothing else; one that another slide-out covers is shown again as it was', () => {
  withStage(({ add, from, fake }) => {
    let asking = true
    const outs = slideOutsOf(fake.document as unknown as Document)
    const first = add('first', { asking: () => asking, escape: () => asking && !(asking = false) })
    const second = add('second')
    from(first, 'page')
    from(second, 'first-control')
    assert.equal(outs.makeWay('second'), false)
    assert.deepEqual([asking, first.root.hidden, second.root.hidden], [true, false, true])
    assert.equal(outs.makeWay('second'), false)
    assert.deepEqual([asking, first.root.hidden], [false, false])
    assert.equal(outs.makeWay('second'), true)
    assert.equal(first.root.hidden, true)
  })
})

test('an edit is text not sent when it differs from what the box was offered with, blank included; space typed in an empty box is not', () => {
  assert.deepEqual([['', ''], ['', ' \n'], [' ', ''], ['as offered', 'as offered']].map(([offered, now]) => editedFrom(offered as string, now as string)), [false, false, false, false])
  assert.deepEqual([['', 'x'], ['as offered', ''], ['as offered', '  '], ['as offered', 'as offered.']].map(([offered, now]) => editedFrom(offered as string, now as string)), [true, true, true, true])
})

test('typed text not sent keeps a slide-out open on Escape, on a press outside, and against a control that would replace it, and each says so; its own close still closes it', () => {
  withStage(({ add, from, escape, pressOn, fake }) => {
    let kept = 0
    const outs = slideOutsOf(fake.document as unknown as Document)
    const first = add('first', { unsent: () => true, keep: () => void (kept += 1) })
    const second = add('second')
    from(first, 'page')
    assert.equal(escape(), true, 'the key is spent on saying so')
    assert.equal(pressOn(fake.document.body), true)
    assert.deepEqual([first.root.hidden, kept], [false, 2])
    // held while another is over it: that one closes, so what is said can be seen
    from(second, 'first-control')
    assert.equal(outs.makeWay('first'), false)
    assert.deepEqual([first.root.hidden, second.root.hidden, kept], [false, true, 3])
    from(second, 'first-control')
    assert.equal(outs.free('first'), false)
    assert.deepEqual([second.root.hidden, kept], [true, 4])
    first.out.close()
    assert.equal(first.root.hidden, true)
    assert.equal(outs.free('first'), true)
  })
})

test('making way closes every slide-out but the one about to be shown, moving no focus', () => {
  withStage(({ add, from, focused, fake }) => {
    const outs = slideOutsOf(fake.document as unknown as Document)
    const [first, second, third] = [add('first'), add('second'), add('third')]
    from(first, 'page')
    from(second, 'first-control')
    from(third, 'second-control')
    assert.equal(outs.makeWay('second'), true)
    assert.deepEqual([first, second, third].map((each) => each.root.hidden), [true, false, true])
    assert.equal(focused(), 'third-heading')
    assert.equal(outs.makeWay(), true)
    assert.equal(second.root.hidden, true)
  })
})

test('Escape is left to a field of the page, to a handler that took it, and to a page the left panel covers', () => {
  withStage(({ add, from, escape, pressOn, fake, page }) => {
    const first = add('first')
    const field = fake.document.createElement('input')
    const own = fake.document.createElement('input')
    fake.document.body.append(field)
    first.root.append(own)
    from(first, 'page')
    assert.equal(escape(field), false)
    assert.equal(first.root.hidden, false)
    page.addEventListener('keydown', (event) => event.preventDefault())
    escape(page)
    assert.equal(first.root.hidden, false)
    first.root.setAttribute('inert', '')
    escape(fake.document.body)
    pressOn(fake.document.body)
    assert.equal(first.root.hidden, false)
    first.root.removeAttribute('inert')
    assert.equal(escape(own), true, 'a field inside it is its own')
    assert.equal(first.root.hidden, true)
  })
})

test('a press with the work item panel open over a slide-out is that panel\'s alone', () => {
  withStage(({ add, from, pressOn, fake }) => {
    const first = add('first')
    from(first, 'page')
    const popover = fake.document.createElement('div')
    popover.setAttribute('class', 'work-popover')
    fake.document.body.append(popover)
    pressOn(popover)
    pressOn(fake.document.body)
    assert.equal(first.root.hidden, false)
    popover.remove()
    pressOn(fake.document.body)
    assert.equal(first.root.hidden, true)
  })
})

// the real slide-outs

const cell = {
  state: 'idle', label: 'Re-review',
  action: { kind: 'reReview', label: 'Re-review', command: 'review-pr', args: ['101'], runner: 'claude' },
  starts: [{
    kind: 'default', label: 'Re-review', button: 'Re-review PR', command: 'review-pr', args: ['101'], runners: ['claude'],
    posts: { kind: 'review', text: 'Posts its report to the PR as @viewer.' }, repo: 'octo-example/orbit', viewer: 'viewer', unavailable: null,
    extraInstructions: { standing: '', flag: '--extra-instructions' },
  }],
  models: { claude: 'Sonnet' }, lastReviewAt: null, runId: null, runner: null, command: null, args: null, status: null, startedAt: null, lastStepAt: null, step: null,
  steps: [], tandem: false, commit: null, extraInstructions: null, finishedAt: null, text: null, result: null, question: null, note: null, firstNote: null,
  resolvedByHand: false, resume: null, costUsd: null, postOffer: null, stackRun: null,
} as unknown as AgentCell

const row = { number: 101, url: 'https://example.test/owner/name/pull/101', title: 'fix(retry): back off between attempts', author: { login: 'alex-mendez', alias: 'Alex' }, headRef: 'fix/retry', baseRef: 'main', headOid: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', agent: cell } as unknown as OpenRow

type Real = { live: { row: OpenRow | undefined, post: () => Promise<Response> }, doc: FakeBrowser['document'], opener: FakeElement, root: (id: string) => FakeElement, drawer: ReturnType<typeof createDrawer>, reports: ReturnType<typeof createReportPanel>, sweep: ReturnType<typeof createSweepDrawer>, log: ReturnType<typeof createAutoReviewLogPanel>, key: (name: string) => FakeElement }

const withReal = async (check: (real: Real) => Promise<void>): Promise<void> => {
  const live: Real['live'] = { row, post: async () => answer(200, {}) }
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => init?.method === 'POST' ? live.post() : String(input).startsWith('/api/reports/') ? answer(200, { name: 'PR-101.md', modifiedAt: '2026-10-28T14:00:00Z', html: '<p>report</p>', raw: 'report' }) : answer(200, String(input) === '/api/auto-review/log' ? { days: 14, entries: [] } : [])) as typeof fetch)
  const saved = ['MutationObserver', 'getComputedStyle'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  try {
    Object.defineProperty(globalThis, 'MutationObserver', { value: class { observe(): void {} }, configurable: true })
    Object.defineProperty(globalThis, 'getComputedStyle', { value: () => ({ colorScheme: 'light', color: 'ink', getPropertyValue: () => 'x' }), configurable: true })
    const doc = fake.document
    const opener = doc.createElement('button')
    opener.setAttribute('data-focus-key', 'agent-open:101')
    doc.body.append(opener)
    const root = (id: string): FakeElement => doc.getElementById(id) as FakeElement
    const real = (id: string): HTMLElement => {
      const element = doc.createElement('aside')
      element.setAttribute('id', id)
      element.hidden = true
      doc.body.append(element)
      return element as unknown as HTMLElement
    }
    const nowMs = (): number => Date.parse('2026-10-28T15:00:00Z')
    const say = (): void => undefined
    const reports = createReportPanel({ root: real('report-panel'), nowMs, say })
    const drawer = createDrawer({ root: real('drawer'), token: 't', nowMs, rowOf: (number) => number === 101 ? live.row : undefined, repo: () => 'octo-example/orbit', viewer: () => 'viewer', say, reports, sweepLink: () => null, openSweep: () => undefined })
    const sweep = createSweepDrawer({ root: real('sweep-drawer'), token: 't', nowMs, sweeps: () => null, say, reports })
    const log = createAutoReviewLogPanel({ root: real('auto-log'), nowMs, view: () => null as View | null, isOpen: () => false, openRun: () => undefined, returnTo: () => opener as unknown as HTMLElement })
    mountSlideOuts(doc as unknown as Document)
    await check({ live, doc, opener, root, drawer, reports, sweep, log, key: (name) => doc.querySelector(`[data-focus-key="${name}"]`) as FakeElement })
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[name]
      else Object.defineProperty(globalThis, name, descriptor)
    }
    fake.restore()
  }
}

test('the PR drawer, the sweep drawer, the report panel, and the log each close on Escape and on a press outside, with focus back on the opener', async () => {
  await withReal(async ({ doc, opener, root, drawer, reports, sweep, log }) => {
    const opens: [string, () => void][] = [
      ['drawer', () => drawer.open(101, { key: 'agent-open:101', number: 101 })],
      ['sweep-drawer', () => sweep.open({ key: 'agent-open:101' })],
      ['report-panel', () => reports.open('PR-101.md', 'agent-open:101')],
      ['auto-log', () => log.open()],
    ]
    for (const [id, open] of opens) {
      for (const close of [() => doc.body.dispatch('keydown', { key: 'Escape' }), () => doc.body.dispatch('pointerdown')]) {
        open()
        await settle()
        assert.deepEqual([root(id).hidden, root(id).contains(doc.activeElement)], [false, true], id)
        close()
        assert.equal(root(id).hidden, true, id)
        assert.ok(doc.activeElement === opener, id)
      }
    }
  })
})

test('the report panel over the PR drawer closes first, on Escape and on a press outside alike, and the drawer after it', async () => {
  await withReal(async ({ doc, root, drawer, reports }) => {
    for (const close of [() => doc.body.dispatch('keydown', { key: 'Escape' }), () => doc.body.dispatch('pointerdown')]) {
      drawer.open(101, { key: 'agent-open:101', number: 101 })
      await settle()
      reports.open('PR-101.md', 'start:default')
      await settle()
      close()
      assert.deepEqual([root('report-panel').hidden, root('drawer').hidden], [true, false])
      assert.equal(doc.activeElement?.getAttribute('data-focus-key'), 'start:default')
      close()
      assert.equal(root('drawer').hidden, true)
    }
  })
})

test('special instructions typed in the PR drawer survive Escape, a press outside, and another PR\'s row, which say why; Cancel and the close button discard them', async () => {
  await withReal(async ({ doc, root, drawer, key }) => {
    drawer.open(101, { key: 'agent-open:101', number: 101 }, 'default')
    await settle()
    tick(key('confirm-extra-on'))
    typeInto(key('confirm-extra'), 'Look at the retry limit')
    const said = 'Not closed: the text you typed has not been sent. Cancel discards it.'
    for (const act of [() => key('confirm-extra').dispatch('keydown', { key: 'Escape' }), () => doc.body.dispatch('pointerdown'), () => slideOutsOf(doc as unknown as Document).makeWay('drawer')]) {
      act()
      assert.equal(root('drawer').hidden, false)
      assert.equal(key('confirm-extra').value, 'Look at the retry limit')
      assert.equal(doc.getElementById('drawer-error')?.textContent, said)
      // typing on takes the line away again
      typeInto(key('confirm-extra'), 'Look at the retry limit')
      assert.equal(doc.getElementById('drawer-error')?.textContent, '')
    }
    press(key('confirm-cancel'))
    assert.equal(doc.getElementById('drawer-extra'), null)
    doc.body.dispatch('pointerdown')
    assert.equal(root('drawer').hidden, true)
  })
})

test('an emptied special instructions box holds nothing back', async () => {
  await withReal(async ({ doc, root, drawer, key }) => {
    drawer.open(101, { key: 'agent-open:101', number: 101 }, 'default')
    await settle()
    tick(key('confirm-extra-on'))
    typeInto(key('confirm-extra'), 'x')
    typeInto(key('confirm-extra'), ' ')
    doc.body.dispatch('keydown', { key: 'Escape' })
    assert.equal(doc.getElementById('drawer-extra'), null, 'Escape canceled the confirmation')
    assert.equal(root('drawer').hidden, false)
  })
})

test('a press outside with a confirmation open closes the confirmation alone, and the next closes the drawer; so does a control of the page', async () => {
  await withReal(async ({ doc, root, drawer, key }) => {
    const outs = slideOutsOf(doc as unknown as Document)
    for (const act of [() => doc.body.dispatch('pointerdown'), () => doc.body.dispatch('keydown', { key: 'Escape' }), () => outs.makeWay()]) {
      drawer.open(101, { key: 'agent-open:101', number: 101 }, 'default')
      await settle()
      assert.ok(key('confirm-go'))
      act()
      assert.deepEqual([key('confirm-go') === null, root('drawer').hidden], [true, false])
      assert.equal(doc.activeElement?.getAttribute('data-focus-key'), 'start:default')
      act()
      assert.equal(root('drawer').hidden, true)
    }
  })
})

const withStart = (patch: Record<string, unknown> | null): OpenRow => ({ ...row, agent: { ...cell, starts: patch === null ? [] : [{ ...cell.starts[0], ...patch }] } }) as unknown as OpenRow
const typed = 'Look at the retry limit'

test('special instructions survive a live update that takes their start away: the drawer says why, keeps the text and the caret, and starts nothing', async () => {
  const updates: [string, OpenRow | undefined, RegExp][] = [
    ['the start cannot run now', withStart({ unavailable: 'a review of #101 is already running' }), /cannot be started now\. A review of #101 is already running\./],
    ['the start is not offered', withStart(null), /is no longer offered/],
    ['the box is not offered', withStart({ extraInstructions: undefined }), /no longer takes special instructions/],
    ['the PR left the open tables', undefined, /#101 is no longer open/],
  ]
  for (const [name, next, why] of updates) {
    await withReal(async ({ live, doc, root, drawer, key }) => {
      let posts = 0
      live.post = async () => {
        posts += 1
        return answer(200, {})
      }
      drawer.open(101, { key: 'agent-open:101', number: 101 }, 'default')
      await settle()
      tick(key('confirm-extra-on'))
      typeInto(key('confirm-extra'), typed)
      key('confirm-extra').focus()
      key('confirm-extra').setSelectionRange(4, 4)
      live.row = next
      drawer.update()
      await settle()
      const box = doc.getElementById('drawer-kept-special')
      assert.equal(box?.value, typed, name)
      assert.match(root('drawer').querySelector('[data-kept="special"]')?.textContent ?? '', why, name)
      assert.ok(key('confirm-go') === null, name)
      assert.ok(doc.activeElement === box, name)
      assert.equal(box?.selectionStart, 4, name)
      // typing goes on, and neither Escape, a press outside, a control of the page, nor another update takes it
      typeInto(box!, `${typed}, please`)
      const line = () => root('drawer').querySelector('[data-kept-line]')?.textContent
      for (const act of [() => box!.dispatch('keydown', { key: 'Escape' }), () => doc.body.dispatch('pointerdown'), () => slideOutsOf(doc as unknown as Document).makeWay('drawer')]) {
        act()
        drawer.update()
        assert.deepEqual([root('drawer').hidden, doc.getElementById('drawer-kept-special')?.value, line()], [false, `${typed}, please`, 'Not closed: the text you typed has not been sent. Cancel discards it.'], name)
        typeInto(doc.getElementById('drawer-kept-special')!, `${typed}, please`)
        assert.equal(line(), '', name)
      }
      // the start coming back asks nothing by itself, and the text goes into the confirmation the owner opens
      live.row = row
      drawer.update()
      await settle()
      assert.ok(key('confirm-go') === null, name)
      press(key('start:default'))
      assert.deepEqual([key('confirm-extra').value, doc.getElementById('drawer-kept-special') === null], [`${typed}, please`, true], name)
      assert.equal(posts, 0, name)
    })
  }
})

test('Cancel discards the text a live update left behind, and the drawer then closes', async () => {
  await withReal(async ({ live, doc, root, drawer, key }) => {
    drawer.open(101, { key: 'agent-open:101', number: 101 }, 'default')
    await settle()
    tick(key('confirm-extra-on'))
    typeInto(key('confirm-extra'), typed)
    // a hidden box still holds its text
    tick(key('confirm-extra-on'))
    live.row = withStart(null)
    drawer.update()
    assert.equal(doc.getElementById('drawer-kept-special')?.value, typed)
    press(key('kept-cancel:special'))
    assert.ok(doc.getElementById('drawer-kept-special') === null)
    doc.body.dispatch('keydown', { key: 'Escape' })
    assert.equal(root('drawer').hidden, true)
  })
})

test('a confirmation that held no text goes with its start, leaving nothing behind', async () => {
  await withReal(async ({ live, doc, root, drawer, key }) => {
    drawer.open(101, { key: 'agent-open:101', number: 101 }, 'default')
    await settle()
    tick(key('confirm-extra-on'))
    typeInto(key('confirm-extra'), '  ')
    live.row = withStart(null)
    drawer.update()
    assert.ok(root('drawer').querySelector('[data-kept]') === null)
    doc.body.dispatch('pointerdown')
    assert.equal(root('drawer').hidden, true)
  })
})

test('a start refused after its option went away while it was on its way keeps the text, with the refusal', async () => {
  await withReal(async ({ live, doc, root, drawer, key }) => {
    let release = (): void => undefined
    live.post = () => new Promise((resolve) => {
      release = () => resolve(answer(409, { error: 'a review of #101 is already running' }))
    })
    drawer.open(101, { key: 'agent-open:101', number: 101 }, 'default')
    await settle()
    tick(key('confirm-extra-on'))
    typeInto(key('confirm-extra'), typed)
    press(key('confirm-go'))
    live.row = withStart(null)
    drawer.update()
    release()
    await settle()
    assert.equal(doc.getElementById('drawer-kept-special')?.value, typed)
    assert.match(root('drawer').querySelector('[data-kept="special"]')?.textContent ?? '', /A review of #101 is already running/)
  })
})

// the pages

const publicDir = join(import.meta.dirname, '..', 'public')
const read = (name: string): string => readFileSync(join(publicDir, name), 'utf8')

test('every page with a slide-out mounts the shared handlers once, after everything else that takes Escape, and has none of its own', () => {
  const pages = readdirSync(publicDir).filter((name) => name.endsWith('.html') && /<aside [^>]*class="(drawer|report-panel)/.test(read(name)))
  assert.deepEqual(pages, ['board.html', 'index.html', 'reports.html', 'sessions.html', 'work.html'])
  for (const page of pages) {
    const script = /<script type="module" src="\/?([\w-]+)\.(?:ts|js)"/.exec(read(page))?.[1]
    const source = read(`${script}.ts`)
    assert.equal(source.split('mountSlideOuts(document)').length, 2, page)
    assert.doesNotMatch(source, /addEventListener\('pointerdown'/, page)
    assert.doesNotMatch(source.slice(source.indexOf('mountSlideOuts(document)')), /addEventListener\('keydown'|createNotices|createWorkPopover|Menu\(/, page)
  }
})

test('every slide-out is made by the shared component, and its layer and cover are styled', () => {
  const makers = readdirSync(publicDir).filter((name) => name.endsWith('.ts') && /slideOutsOf\(document\)\.create\(/.test(read(name)))
  assert.deepEqual(makers, ['autoreviewlog.ts', 'drawer.ts', 'plandrawer.ts', 'reportpanel.ts', 'sweepdrawer.ts'])
  for (const name of makers) assert.doesNotMatch(read(name), /root\.hidden = |event\.key [!=]== 'Escape'/, name)
  const styles = read('styles.css')
  assert.match(styles, /z-index: calc\(12 \+ var\(--layer, 0\)\);/)
  assert.match(styles, /\.drawer\[data-covered\],\n\.report-panel\[data-covered\] \{\n\s+visibility: hidden;\n\}/)
})
