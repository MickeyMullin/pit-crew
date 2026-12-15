// test/ui-sweep-status-space.test.ts
// the bot group header's sweep status keeps the space between "Sweep" and the line after it (section 8 of DESIGN.md, Sweeps, Group header), built by the real public/tables.ts groupHead and brought up to the clock by the real tickTimers and updateSweepAges, on the fake document in test/fake-dom.ts. The status button is a flex container, and a browser drops a space at the edge of a flex item, so the rule pinned here is structural: the label and the moving line share one child of the button, no child of the button begins or ends with a space, and the stylesheet does not turn that shared child into a flex or grid container of its own. The fake has no layout and no browser was exercised; every expected text is a literal written from the rule and the duration format, not read from the code under test
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import type { Sweep } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import { parseResult } from '../src/launcher.ts'
import { sweepStartOf, sweepView } from '../src/sweeps.ts'
import type { SweepView } from '../src/sweeps.ts'
import { tickTimers } from '../public/agentcell.ts'
import { updateSweepAges } from '../public/sweepdrawer.ts'
import { sweepHeaderModel } from '../public/sweepview.ts'
import { groupHead } from '../public/tables.ts'
import type { ShownGroup, TableModel } from '../public/tables.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeBrowser, FakeElement } from './fake-dom.ts'
import { sweepResult } from './helpers.ts'

const repo = 'octo-example/orbit'
const now = Date.parse('2026-10-26T18:00:00Z')

const record = (patch: Partial<Sweep> = {}): Sweep => ({
  id: 4, repo, command: 'review-dependabot-sweep', args: [repo, '--parallel', '1'], label: 'Dependabot sweep', runner: 'claude',
  cwd: '~/dev/orbit', dir: '~/.local/state/pit-view/sweeps/4', sessionId: 's-4', pid: 4004, pidStartedAt: 'start-4004', startedAt: '2026-10-26T17:57:00Z',
  lastStepAt: null, step: null, stepState: null, steps: null, finishedAt: null, status: 'running', result: null, note: null, costUsd: null,
  resume: 'cd ~/dev/orbit && claude --resume s-4', origin: 'manual', tick: null, reason: null, queuedAt: null, posting: false, worktree: null, rowReports: null, postAttempts: {}, ...patch,
})

const finished = (): SweepView => {
  const parsed = parseResult(JSON.stringify(sweepResult()))
  if (!parsed.ok) throw new Error(parsed.error)
  return sweepView(record({ status: 'done', startedAt: '2026-10-26T14:40:00Z', finishedAt: '2026-10-26T15:00:00Z', result: parsed.value }))
}

let fake: FakeBrowser
before(() => { fake = installFakeBrowser((async () => new Response('{}')) as unknown as typeof fetch) })
after(() => fake.restore())
// the fake document, typed as the page's own, for the real functions that walk it
const page = (): ParentNode => fake.document as unknown as ParentNode

const bots: ShownGroup<unknown> = { key: 'bots', label: 'Bots', sub: 'Dependabot and other bots', collapsible: true, open: true, rows: [{}] }

// the bot group's header as the page builds it, put in the document, then brought up to the clock as the page's one-second timer and each draw do
const statusOf = (sweep: SweepView): FakeElement => {
  const cfg = { ...defaultConfig(), repo, viewer: 'octo-viewer', cloneDir: '~/dev/orbit' }
  const header = sweepHeaderModel({ start: sweepStartOf(cfg, sweep.status === 'running'), items: [sweep] }, now)
  const model = { table: 'others', columns: [{}, {}, {}], onToggleGroup: () => undefined, sweep: header } as unknown as TableModel<unknown>
  const head = groupHead(model, bots, 'others-group-bots').build() as unknown as FakeElement
  fake.document.body.replaceChildren(head)
  tickTimers(page(), now)
  updateSweepAges(page(), now)
  const status = fake.document.querySelector('button[data-sweep="open"]')
  assert.ok(status !== null)
  return status
}

// the space between the words shows only when no child of the flex button carries it at its edge, and the label and the line sit in one child
const assertOneRun = (status: FakeElement, label: string, whole: string): void => {
  assert.equal(status.textContent, whole)
  assert.equal(status.childNodes.length, 1, 'the label and the line are one flex item of the status button')
  const run = status.children[0]!
  assert.equal(run.textContent, whole)
  for (const child of status.childNodes) assert.equal(child.textContent, child.textContent.trim(), 'no flex item of the status button starts or ends with a space')
  // inside the run, the label keeps its tone and the line follows it
  const [labelSpan, line] = run.children
  assert.ok(labelSpan!.className.startsWith('tone-text-'))
  assert.equal(labelSpan!.textContent, label)
  assert.ok(line!.classList.contains('sweep-status-line'))
  assert.equal(`${labelSpan!.textContent}${line!.textContent}`, whole)
}

test('a running sweep reads "Sweep running 3m · last step 20s ago", with "Sweep" and the timer in one run of text', () => {
  const status = statusOf(sweepView(record({ lastStepAt: '2026-10-26T17:59:40Z' })))
  assertOneRun(status, 'Sweep', 'Sweep running 3m · last step 20s ago')
  // the live timer is the line inside the run, so the one-second ticker still finds it
  assert.ok(status.children[0]!.querySelector('[data-agent-timer]') !== null)
  assert.equal(status.querySelector('.tone-text-blue')?.textContent, 'Sweep')
  assert.equal(status.getAttribute('aria-label'), 'Open the running Dependabot sweep')
  // a click on either word reaches the button the page's click handler looks for, which carries the sweep to open
  for (const word of status.children[0]!.children) assert.equal(word.closest('button[data-sweep]'), status)
  assert.equal(status.dataset.sweep, 'open')
  assert.equal(status.dataset.sweepId, '4')
})

test('a running sweep\'s timer stays in the shared run as the clock moves', () => {
  const status = statusOf(sweepView(record({ lastStepAt: '2026-10-26T17:59:40Z' })))
  tickTimers(page(), now + 60_000)
  assertOneRun(status, 'Sweep', 'Sweep running 4m · last step 1m ago')
})

test('a queued sweep reads "Sweep queued 4m", with "Sweep" and the wait in one run of text', () => {
  const status = statusOf(sweepView(record({ status: 'queued', startedAt: '2026-10-26T17:56:00Z', pid: null, pidStartedAt: null, sessionId: null })))
  assertOneRun(status, 'Sweep', 'Sweep queued 4m')
  assert.equal(status.querySelector('.tone-text-blue')?.textContent, 'Sweep')
  assert.equal(status.getAttribute('aria-label'), 'Open the queued Dependabot sweep')
})

test('a finished sweep reads "Sweep: Done · 2 swept · 3h ago", with the label and the finish age in one run of text', () => {
  const status = statusOf(finished())
  assertOneRun(status, 'Sweep: Done · 2 swept', 'Sweep: Done · 2 swept · 3h ago')
  assert.equal(status.querySelector('.tone-text-green')?.textContent, 'Sweep: Done · 2 swept')
})

test('the stylesheet keeps the status button a flex container and does not make the shared run one of its own', async () => {
  const css = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8')
  assert.match(css, /\.sweep-status \{[^}]*display: inline-flex/)
  for (const rule of css.matchAll(/([^{}]*\.sweep-status-text[^{}]*)\{([^}]*)\}/g)) {
    assert.doesNotMatch(rule[2]!, /display:\s*(inline-)?(flex|grid)/, `${rule[1]!.trim()} must leave the shared run as inline text`)
  }
})
