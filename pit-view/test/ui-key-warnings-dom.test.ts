// test/ui-key-warnings-dom.test.ts
// the OpenRouter key warnings in the real drawer on the fake document in test/fake-dom.ts (section 8 of DESIGN.md, The OpenRouter key and Drawer): the key-mismatch warning a launch records shows on the Running card while the run runs, and on the Finished block once it ends, done or failed, beside a failure note that replaced it as the note; the stale-copy warning a settle records shows on the Finished block; a run with neither shows no key warning. Each run is a row of a real cache, read back and built into a cell by the server's own agentCell; every key prefix and file is invented. This is the fake document, not a browser
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell } from '../src/launcher.ts'
import { openCache } from '../src/cache.ts'
import type { KeyWarning, Run } from '../src/cache.ts'
import type { AgentCell } from '../public/agent.ts'
import { createDrawer } from '../public/drawer.ts'
import { keyWarningText } from '../public/drawerview.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeTime, openPage1, openPage2 } from './helpers.ts'

const head = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'
const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', agent: { runner: 'claude', claudeModel: 'sonnet' } }

const mismatch: KeyWarning = { kind: 'keyMismatch', text: 'warning: the OpenRouter key in ~/.config/pit-view/openrouter.json (1a2b3c4d) differs from the one in ~/.hermes/profiles/pitview/.env (5e6f7a8b); Hermes reads the second, so update whichever is stale' }
const stale: KeyWarning = { kind: 'staleCopy', text: 'warning: the OpenRouter key in ~/.hermes/profiles/pitview/.env changed while it ran, from 5e6f7a8b to 9c0d1e2f; the copy this run started with is stale' }

const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const prOf = async (number: number): Promise<RawOpenPr> => {
  const nodes = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  return nodes.find((node) => node.number === number) as RawOpenPr
}

const rowOf = (agent: AgentCell): OpenRow => ({
  number: 113, section: 'others', url: 'https://example.test/owner/name/pull/113', title: 'feat: an invented change', author: { login: 'sam-tran', alias: 'Sam' },
  headRef: 'feat/x', baseRef: 'main', primaryBase: true, headOid: head.slice(0, 7), headSha: head, merge: { state: 'needsReview', label: 'Needs review' }, issues: [], agent,
} as unknown as OpenRow)

// a hermes review of PR #113 as the launcher leaves its row: created running, given the launch's warning and note as the launcher's update writes them, and, when finished, updated as a settle does; then read back from the cache
const runWith = (launch: KeyWarning[], finish: Partial<Run> | null): Run => {
  const cache = openCache({ path: ':memory:', clock: fakeTime('2026-10-28T14:00:00Z').clock })
  try {
    cache.createTick(scenario.repo)
    const run = cache.createRun({
      repo: scenario.repo, number: 113, command: 'review-pr', args: ['113', '--no-post'], label: 'Review', runner: 'hermes', cwd: '~/dev/orbit',
      sessionId: null, pid: 4321, pidStartedAt: null, startedAt: '2026-10-28T14:00:00Z', lastStepAt: null, step: null, stepState: null,
      finishedAt: null, status: 'running', result: null, note: null, costUsd: null, resume: null, origin: 'manual', headOid: head,
    }, (id) => `~/runs/${id}`)
    if (launch.length > 0) cache.updateRun(run.id, { note: launch[0]!.text, keyWarnings: launch })
    if (finish !== null) cache.updateRun(run.id, { finishedAt: '2026-10-28T14:04:00Z', ...finish })
    return cache.getRun(run.id)!
  } finally {
    cache.close()
  }
}

const shownWarnings = (root: FakeElement): string[] => root.querySelectorAll('[data-key-warning]').map((element) => element.textContent)

const withDrawer = async (run: Run, check: (root: FakeElement) => Promise<void>): Promise<void> => {
  const fake = installFakeBrowser((async () => answer(200, [])) as typeof fetch)
  try {
    const cell = agentCell(await prOf(113), config, run, undefined) as unknown as AgentCell
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement,
      token: 'token-1',
      nowMs: () => Date.parse('2026-10-28T15:00:00Z'),
      rowOf: (number) => number === 113 ? rowOf(cell) : undefined,
      repo: () => scenario.repo,
      viewer: () => scenario.viewer,
      say: () => undefined,
      reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
      sweepLink: () => null,
      openSweep: () => undefined,
    })
    drawer.open(113, { key: 'agent:113', number: 113 })
    await settle()
    await check(root)
  } finally {
    fake.restore()
  }
}

test('the key warning reads as a sentence under its own label, without the recorded "warning: " prefix', () => {
  assert.equal(keyWarningText(mismatch.text), 'The OpenRouter key in ~/.config/pit-view/openrouter.json (1a2b3c4d) differs from the one in ~/.hermes/profiles/pitview/.env (5e6f7a8b); Hermes reads the second, so update whichever is stale.')
})

test('a running hermes run launched with two keys that differ shows the key-mismatch warning on its Running card', async () => {
  await withDrawer(runWith([mismatch], null), async (root) => {
    assert.deepEqual(shownWarnings(root), [`Key warning: ${keyWarningText(mismatch.text)}`])
  })
})

test('a running hermes run whose keys were in sync shows no key warning', async () => {
  await withDrawer(runWith([], null), async (root) => {
    assert.deepEqual(shownWarnings(root), [])
  })
})

test('a finished hermes run shows the key-mismatch warning on its Finished block once, not again as its note, and the stale-copy warning a settle added beside it', async () => {
  await withDrawer(runWith([mismatch], { status: 'done', keyWarnings: [mismatch, stale] }), async (root) => {
    assert.deepEqual(shownWarnings(root), [`Key warning: ${keyWarningText(mismatch.text)}`, `Key warning: ${keyWarningText(stale.text)}`])
    assert.equal(root.textContent.split('differs from the one in').length - 1, 1, 'the warning is drawn once')
  })
})

test('a failed hermes run shows its failure note and, beside it, the key-mismatch warning the note replaced', async () => {
  await withDrawer(runWith([mismatch], { status: 'failed', note: 'the run ended with no result' }), async (root) => {
    assert.deepEqual(shownWarnings(root), [`Key warning: ${keyWarningText(mismatch.text)}`])
    assert.match(root.textContent, /the run ended with no result/)
  })
})

test('a finished hermes run whose copies changed while it ran, with keys in sync at its launch, shows the stale-copy warning alone', async () => {
  await withDrawer(runWith([], { status: 'done', keyWarnings: [stale] }), async (root) => {
    assert.deepEqual(shownWarnings(root), [`Key warning: ${keyWarningText(stale.text)}`])
  })
})

test('a finished run with no key warning shows none', async () => {
  await withDrawer(runWith([], { status: 'done' }), async (root) => {
    assert.deepEqual(shownWarnings(root), [])
  })
})
