// test/ui-autoreview-today.test.ts
// the auto-review popover's count line, the real public/autoreviewmenu.ts against the fake document in test/fake-dom.ts: opening the popover shows how many auto-reviews started today and how many run now, under the state line, and a new view redraws it while it is open. Every fixture is invented, and every expected string is written out here
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AutoReviewView } from '../src/autoreview.ts'
import type { View } from '../src/poller.ts'
import { createAutoReviewMenu } from '../public/autoreviewmenu.ts'
import { setTimeFormat } from '../public/format.ts'
import { installFakeBrowser, press } from './fake-dom.ts'

setTimeFormat('12h')

const now = Date.parse('2026-10-30T14:31:00Z')

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const auto = (patch: Partial<AutoReviewView> = {}): AutoReviewView => ({
  enabled: true, state: 'idle', nextTickAt: '2026-10-30T14:45:00Z', running: 0, queued: 0, startedToday: 0,
  lastTick: null, posting: { others: false, dependabot: false }, sweepHold: null, worktrees: { kept: [], unlisted: [] }, ...patch,
})

const viewOf = (autoReview: AutoReviewView): View => ({
  autoReview, mine: { groups: [] }, others: { groups: [] }, sweeps: { items: [] },
}) as unknown as View

test('the popover counts the auto-reviews started today and those running now, under its state line, and redraws as the view changes', async () => {
  const fake = installFakeBrowser((async () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch)
  // the popover tells a disabled button from other controls when it rebuilds; the fake's elements are all one kind
  const hadButton = Object.getOwnPropertyDescriptor(globalThis, 'HTMLButtonElement')
  Object.defineProperty(globalThis, 'HTMLButtonElement', { value: { [Symbol.hasInstance]: (value: { tag?: string }) => value?.tag === 'button' }, configurable: true, writable: true })
  try {
    const doc = fake.document
    const root = doc.createElement('div')
    const button = doc.createElement('button')
    const popover = doc.createElement('div')
    popover.hidden = true
    root.append(button, popover)
    doc.body.append(root)
    let view = viewOf(auto({ state: 'running', startedToday: 3, running: 1, queued: 2 }))
    const menu = createAutoReviewMenu({
      root: root as unknown as HTMLElement,
      button: button as unknown as HTMLButtonElement,
      popover: popover as unknown as HTMLElement,
      token: 'tok',
      nowMs: () => now,
      view: () => view,
      onLog: () => undefined,
    })
    menu.update()
    press(button)
    await settle()
    assert.equal(menu.isOpen(), true)
    const lines = popover.querySelectorAll('p')
    // the state line comes first; its clock time follows the machine's zone, so only its counts are read here
    assert.match(lines[0]?.textContent ?? '', /^1 running, 2 queued · next /)
    assert.equal(lines[1]?.textContent, '3 auto-reviews started today · 1 running now')
    view = viewOf(auto({ startedToday: 4 }))
    menu.update()
    assert.equal(popover.querySelectorAll('p')[1]?.textContent, '4 auto-reviews started today')
  } finally {
    if (hadButton === undefined) delete (globalThis as Record<string, unknown>).HTMLButtonElement
    else Object.defineProperty(globalThis, 'HTMLButtonElement', hadButton)
    fake.restore()
  }
})
