// test/ui-slot-settle.test.ts
// a model picked on a slot start's confirmation that stops being offered while the confirmation is open (its entry leaves the registry, or Hermes becomes unavailable) is settled by the confirmation itself when it repaints, in the real drawer and the real sweep drawer on the fake document in test/fake-dom.ts: the runner radios, the model select, the model line, and the command show what Start sends, and Start sends that. The cells and the sweep's start are built by the server's own agentCell and sweepStartOf, and every expected value is written out here. This is the fake document, not a browser
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell } from '../src/launcher.ts'
import type { HermesState } from '../src/openrouter.ts'
import { sweepStartOf } from '../src/sweeps.ts'
import type { SweepsView } from '../src/sweeps.ts'
import type { AgentCell } from '../public/agent.ts'
import { createDrawer } from '../public/drawer.ts'
import { createSweepDrawer } from '../public/sweepdrawer.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { openPage1, openPage2 } from './helpers.ts'

const ready: HermesState = { available: true, reason: null }
const missing: HermesState = { available: false, reason: 'the Hermes profile\'s .env, ~/.hermes/profiles/pitview/.env, does not set the OpenRouter credential' }

const opus = { id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus' }
const terra = { id: 'gpt-6.1-terra', runner: 'codex', provider: 'openai', model: 'gpt-6.1-terra' }
const kimi = { id: 'kimi-code', runner: 'hermes', provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code' }
const slots = { review: ['opus', 'gpt-6.1-terra'] as [string, string], sweep: 'opus' }

const config = (registry: typeof opus[]): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', agent: { runner: 'claude', claudeModel: 'haiku', codexModel: 'gpt-6.1-sol' }, models: { registry, slots } })

const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

type Sent = { url: string, body: Record<string, unknown> | null }

const withFake = async (check: (doc: ReturnType<typeof installFakeBrowser>['document'], sent: Sent[]) => Promise<void>): Promise<void> => {
  const sent: Sent[] = []
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      sent.push({ url: String(input), body: typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null })
      return answer(200, { id: 9 })
    }
    return answer(200, [])
  }) as typeof fetch)
  try {
    await check(fake.document, sent)
  } finally {
    fake.restore()
  }
}

// what the confirmation shows: the runner radios checked, the select's value, the model line, and the command
const shown = (root: FakeElement, runnerName: string, selectId: string) => ({
  checked: root.querySelectorAll('input').filter((input) => input.getAttribute('name') === runnerName && input.checked).map((input) => input.getAttribute('value')),
  pick: root.querySelector(`#${selectId}`)?.value,
  model: root.querySelector('[data-confirm="model"]')?.textContent,
  command: root.querySelector('[data-confirm="command"]')?.textContent,
})

const pick = (root: FakeElement, selectId: string, value: string): void => {
  const select = root.querySelector(`#${selectId}`)
  assert.ok(select, `the confirmation has #${selectId}`)
  select.value = value
  select.dispatch('change')
}

// PR #113 is someone else's, so its default start is a single-runner review
const prOf = async (number: number): Promise<RawOpenPr> => {
  const nodes = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  return nodes.find((node) => node.number === number) as RawOpenPr
}
const cellOf = async (registry: typeof opus[], hermes: HermesState): Promise<AgentCell> => agentCell(await prOf(113), config(registry), undefined, undefined, null, null, undefined, [], undefined, hermes) as AgentCell
const rowOf = (agent: AgentCell): OpenRow => ({
  number: 113, section: 'others', url: 'https://example.test/owner/name/pull/113', title: 'feat: an invented change', author: { login: 'sam-tran', alias: 'Sam' },
  headRef: 'feat/x', baseRef: 'main', primaryBase: true, headOid: '755b78b', headSha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', merge: { state: 'needsReview', label: 'Needs review' }, issues: [], agent,
} as unknown as OpenRow)

// the review drawer opened on PR #113, its Start pressed, and kimi-code picked on Hermes while Hermes can run; then the row changes under the open confirmation
const reviewDrawer = async (doc: ReturnType<typeof installFakeBrowser>['document']) => {
  let row = rowOf(await cellOf([opus, terra, kimi], ready))
  const root = doc.createElement('aside')
  doc.body.appendChild(root)
  const drawer = createDrawer({
    root: root as unknown as HTMLElement, token: 't', nowMs: () => Date.now(), rowOf: (n) => n === 113 ? row : undefined, repo: () => scenario.repo, viewer: () => scenario.viewer,
    say: () => undefined, reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined }, sweepLink: () => null, openSweep: () => undefined,
  })
  drawer.open(113, { key: 'agent:113', number: 113 })
  await settle()
  const start = root.querySelectorAll('button').find((button) => button.getAttribute('data-focus-key') === 'start:default')
  assert.ok(start, 'PR #113 offers its review start')
  press(start)
  pick(root, 'drawer-model', 'kimi-code')
  const change = async (registry: typeof opus[], hermes: HermesState): Promise<void> => {
    row = rowOf(await cellOf(registry, hermes))
    drawer.update()
    await settle()
  }
  return { root, change }
}

test('a review\'s confirmation that holds a Hermes pick settles its runner radios, model select, model line, and command when Hermes becomes unavailable, and Start sends what it shows', async () => {
  await withFake(async (doc, sent) => {
    const { root, change } = await reviewDrawer(doc)
    assert.deepEqual(shown(root, 'drawer-runner', 'drawer-model'), { checked: ['hermes'], pick: 'kimi-code', model: 'kimi-code (Hermes), a per-run override', command: '/review-pr 113' })
    await change([opus, terra, kimi], missing)
    assert.deepEqual(shown(root, 'drawer-runner', 'drawer-model'), { checked: ['claude'], pick: '', model: 'Opus (Claude Code), from the review slot', command: '/review-pr 113' })
    sent.length = 0
    press(root.querySelector('[data-focus-key="confirm-go"]') as FakeElement)
    await settle()
    assert.deepEqual(sent.map((request) => [request.url, request.body?.runner, request.body?.model]), [['/api/prs/113/runs', 'claude', undefined]])
  })
})

test('a review\'s confirmation that holds a Hermes pick whose entry leaves the registry, while Hermes can still run, checks the runner Start sends, not Hermes, and keeps it when the entry comes back', async () => {
  await withFake(async (doc, sent) => {
    const { root, change } = await reviewDrawer(doc)
    await change([opus, terra], ready)
    assert.deepEqual(shown(root, 'drawer-runner', 'drawer-model'), { checked: ['claude'], pick: '', model: 'Opus (Claude Code), from the review slot', command: '/review-pr 113' })
    // the confirmation settled its own state, so the dropped pick stays dropped when the entry is offered again: what it showed is still what Start sends
    await change([opus, terra, kimi], ready)
    assert.deepEqual(shown(root, 'drawer-runner', 'drawer-model'), { checked: ['claude'], pick: '', model: 'Opus (Claude Code), from the review slot', command: '/review-pr 113' })
    sent.length = 0
    press(root.querySelector('[data-focus-key="confirm-go"]') as FakeElement)
    await settle()
    assert.deepEqual(sent.map((request) => [request.url, request.body?.runner, request.body?.model]), [['/api/prs/113/runs', 'claude', undefined]])
  })
})

// the sweep drawer opened on its Start, with kimi-code picked on Hermes while Hermes can run; then the sweep's start changes under the open confirmation
const sweepDrawer = async (doc: ReturnType<typeof installFakeBrowser>['document']) => {
  let view: SweepsView = { start: sweepStartOf(config([opus, terra, kimi]), false, false, ready), items: [] }
  const root = doc.createElement('aside')
  doc.body.appendChild(root)
  const drawer = createSweepDrawer({
    root: root as unknown as HTMLElement, token: 't', nowMs: () => Date.now(), sweeps: () => view, say: () => undefined,
    reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
  })
  drawer.open(null, { ask: true })
  await settle()
  pick(root, 'sweep-model', 'kimi-code')
  const change = async (registry: typeof opus[], hermes: HermesState): Promise<void> => {
    view = { start: sweepStartOf(config(registry), false, false, hermes), items: [] }
    drawer.update()
    await settle()
  }
  return { root, change }
}

test('a sweep\'s confirmation that holds a Hermes pick settles its runner radios, model select, model line, and command when Hermes becomes unavailable, and Start sends what it shows', async () => {
  await withFake(async (doc, sent) => {
    const { root, change } = await sweepDrawer(doc)
    assert.deepEqual(shown(root, 'sweep-runner', 'sweep-model'), { checked: ['hermes'], pick: 'kimi-code', model: 'kimi-code (Hermes), a per-run override', command: `/review-dependabot-sweep ${scenario.repo} --parallel 1` })
    await change([opus, terra, kimi], missing)
    assert.deepEqual(shown(root, 'sweep-runner', 'sweep-model'), { checked: ['claude'], pick: '', model: 'Opus (Claude Code), from the Dependabot sweep slot', command: `/review-dependabot-sweep ${scenario.repo} --parallel 1` })
    sent.length = 0
    press(root.querySelector('[data-focus-key="confirm-go"]') as FakeElement)
    await settle()
    assert.deepEqual(sent.map((request) => [request.url, request.body?.runner, request.body?.model]), [['/api/sweeps', 'claude', undefined]])
  })
})

test('a sweep\'s confirmation that holds a Hermes pick whose entry leaves the registry, while Hermes can still run, checks the runner Start sends, not Hermes, and keeps it when the entry comes back', async () => {
  await withFake(async (doc, sent) => {
    const { root, change } = await sweepDrawer(doc)
    await change([opus, terra], ready)
    assert.deepEqual(shown(root, 'sweep-runner', 'sweep-model'), { checked: ['claude'], pick: '', model: 'Opus (Claude Code), from the Dependabot sweep slot', command: `/review-dependabot-sweep ${scenario.repo} --parallel 1` })
    await change([opus, terra, kimi], ready)
    assert.deepEqual(shown(root, 'sweep-runner', 'sweep-model'), { checked: ['claude'], pick: '', model: 'Opus (Claude Code), from the Dependabot sweep slot', command: `/review-dependabot-sweep ${scenario.repo} --parallel 1` })
    sent.length = 0
    press(root.querySelector('[data-focus-key="confirm-go"]') as FakeElement)
    await settle()
    assert.deepEqual(sent.map((request) => [request.url, request.body?.runner, request.body?.model]), [['/api/sweeps', 'claude', undefined]])
  })
})
