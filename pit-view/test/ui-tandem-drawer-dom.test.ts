// test/ui-tandem-drawer-dom.test.ts
// a degraded review in tandem in the real drawer on the fake document in test/fake-dom.ts (section 8 of DESIGN.md, Drawer, Consolidation record and Retry): the Finished block shows the Consolidation line and each dropped or lowered finding from the run list's record, and Retry Reviewer 2, whose click sends the PR's review in tandem with retryOf; a run with no record shows no Consolidation line. The cell is built by the server's own agentCell and then finished by hand; every model and finding is invented. This is the fake document, not a browser
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell, emptySteps, foldSteps, parseStepEvent } from '../src/launcher.ts'
import type { StepEvent } from '../src/launcher.ts'
import { openCache } from '../src/cache.ts'
import type { Run } from '../src/cache.ts'
import type { RunModels } from '../src/models.ts'
import type { ConsolidationRecord } from '../src/tandem.ts'
import type { AgentCell } from '../public/agent.ts'
import { createDrawer } from '../public/drawer.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeTime, openPage1, openPage2 } from './helpers.ts'

const head = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'
const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', agent: { runner: 'claude', claudeModel: 'sonnet' } }

const reviewer = (slot: number, attempt: number, id: string, runner: 'claude' | 'codex' | 'hermes', outcome: string) =>
  ({ role: 'reviewer', id, runner, provider: 'invented', model: id, fallback: attempt === 2, slot, attempt, outcome })
const degraded: RunModels = {
  roles: [reviewer(1, 1, 'sonnet', 'claude', 'done'), reviewer(2, 1, 'gpt-6.1-terra', 'codex', 'failed'), reviewer(2, 2, 'kimi-code', 'hermes', 'timedOut'), { role: 'consolidator', id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet', fallback: false, slot: null, attempt: 1, outcome: 'done' }],
  degraded: true,
} as unknown as RunModels
const record: ConsolidationRecord = {
  schema: 'pit-view/consolidation@1',
  findings: [
    { slot: 1, summary: 'Retry loop never backs off', original: 'P2', final: 'P2', disposition: 'kept', mergedInto: null, refutation: null },
    { slot: 1, summary: 'Unused import', original: 'P3', final: null, disposition: 'dropped', mergedInto: null, refutation: { file: 'src/retry.ts', line: 4, quote: 'return backoff(attempt)', reason: 'The backoff helper uses it.' } },
  ],
}

const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const prOf = async (number: number): Promise<RawOpenPr> => {
  const nodes = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  return nodes.find((node) => node.number === number) as RawOpenPr
}

// PR #113's cell as the server builds it, then finished as a degraded review in tandem that pinned the PR's head
const finishedCell = async (): Promise<AgentCell> => ({
  ...(agentCell(await prOf(113), config, undefined, undefined) as unknown as AgentCell),
  state: 'done', status: 'done', label: 'Tandem review', text: 'Clean', tandem: true, runId: 7, commit: head.slice(0, 7), recorded: degraded,
  finishedAt: '2026-10-28T13:04:00Z', result: null, note: null, question: null, resume: null,
} as unknown as AgentCell)

const rowOf = (agent: AgentCell): OpenRow => ({
  number: 113, section: 'others', url: 'https://example.test/owner/name/pull/113', title: 'feat: an invented change', author: { login: 'sam-tran', alias: 'Sam' },
  headRef: 'feat/x', baseRef: 'main', primaryBase: true, headOid: head.slice(0, 7), headSha: head, merge: { state: 'needsReview', label: 'Needs review' }, issues: [], agent,
} as unknown as OpenRow)

const runOf = (consolidation: ConsolidationRecord | undefined) => ({
  id: 7, repo: scenario.repo, number: 113, command: 'review-pr', args: ['113', '--tandem'], label: 'Tandem review', runner: 'claude', status: 'done', result: null, note: null, resolvedByHand: false,
  startedAt: '2026-10-28T13:00:00Z', finishedAt: '2026-10-28T13:04:00Z', costUsd: null, extraInstructions: null, origin: 'manual', models: degraded, steps: [], tandem: true,
  ...(consolidation === undefined ? {} : { consolidation }),
})

type Sent = { url: string, body: Record<string, unknown> | null }

const withDrawer = async (consolidation: ConsolidationRecord | undefined, check: (root: FakeElement, sent: Sent[]) => Promise<void>, cellFor: () => Promise<AgentCell> = finishedCell): Promise<void> => {
  const sent: Sent[] = []
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      sent.push({ url: String(input), body: typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null })
      return answer(200, { id: 8 })
    }
    return answer(200, String(input).endsWith('/api/prs/113/runs') ? [runOf(consolidation)] : [])
  }) as typeof fetch)
  try {
    const cell = await cellFor()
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
    await check(root, sent)
  } finally {
    fake.restore()
  }
}

test('the Finished block of a degraded review in tandem shows its Consolidation line and each dropped finding with its refutation', async () => {
  await withDrawer(record, async (root) => {
    const shown = root.querySelectorAll('[data-record]')
    assert.ok(shown.length >= 1, 'the record is drawn')
    const text = shown[0]!.textContent
    assert.match(text, /Consolidation: Reviewer 1 raised 2: 1 kept, 1 dropped/)
    assert.match(text, /Reviewer 1, P3 dropped, "Unused import": src\/retry\.ts:4, The backoff helper uses it\./)
  })
})

test('a run with no record shows no Consolidation line', async () => {
  await withDrawer(undefined, async (root) => {
    assert.equal(root.querySelectorAll('[data-record]').length, 0)
  })
})

test('Retry Reviewer 2 says what it does, and its click sends the PR\'s review in tandem with the run it retries', async () => {
  await withDrawer(record, async (root, sent) => {
    const button = root.querySelector('[data-focus-key="retry-reviewer"]')
    assert.ok(button !== null, 'the Retry button is drawn')
    assert.equal(button.textContent, 'Retry Reviewer 2')
    assert.match(root.querySelector('[data-retry]')?.textContent ?? '', /Runs Reviewer 2 again on 755b78b, reuses the draft that survived, and consolidates again\. It counts as one review\./)
    press(button)
    await settle()
    const post = sent.find((request) => request.url === '/api/prs/113/runs')
    assert.ok(post, 'the retry was sent')
    assert.deepEqual(post.body, { kind: 'tandem', repo: scenario.repo, viewer: scenario.viewer, retryOf: 7 })
  })
})

// the status check's one line as the conductor writes it into the run's events.jsonl, read back by the launcher's own parser and fold, the cell built by the server's agentCell from a running review in tandem with those steps, and the Running card drawn by the real drawer
test('a running review in tandem draws a lane for each reviewer, with its state in words and its own note, beside the step\'s note', async () => {
  const lines = [
    { at: '2026-10-28T14:00:00Z', step: 'resolveBase', state: 'started', note: null },
    { at: '2026-10-28T14:00:00Z', step: 'resolveBase', state: 'done', note: `pinned ${head.slice(0, 7)}` },
    { at: '2026-10-28T14:00:01Z', step: 'review', state: 'started', note: '2 reviewers' },
    { at: '2026-10-28T14:06:00Z', step: 'review', state: 'started', note: 'Reviewer 2 stalled; status check: working: reading the diff', part: 'secondary' },
    { at: '2026-10-28T14:07:00Z', step: 'review', state: 'done', note: 'Reviewer 1: draft written', part: 'primary' },
  ].map((line) => JSON.stringify(line))
  const events = lines.map(parseStepEvent).filter((event): event is StepEvent => event !== null)
  assert.equal(events.length, 5)
  const cache = openCache({ path: ':memory:', clock: fakeTime('2026-10-28T14:00:00Z').clock })
  let run: Run
  try {
    cache.createTick(scenario.repo)
    run = cache.createRun({
      repo: scenario.repo, number: 113, command: 'review-pr', args: ['113', '--tandem'], label: 'Tandem review', runner: 'claude', cwd: '~/dev/orbit',
      sessionId: null, pid: 4321, pidStartedAt: null, startedAt: '2026-10-28T14:00:00Z', lastStepAt: '2026-10-28T14:06:00Z', step: 'review', stepState: 'started',
      finishedAt: null, status: 'running', result: null, note: null, costUsd: null, resume: null, origin: 'manual', headOid: head,
    }, (id) => `~/runs/${id}`)
  } finally {
    cache.close()
  }
  const running = { ...run, steps: foldSteps(emptySteps(), events) }
  const cellFor = async (): Promise<AgentCell> => agentCell(await prOf(113), config, running, undefined) as unknown as AgentCell
  await withDrawer(undefined, async (root) => {
    const notes = root.querySelectorAll('.drawer-run-note').map((element) => element.textContent)
    assert.deepEqual(notes, ['Review: 2 reviewers'])
    const lanes = root.querySelectorAll('.drawer-lane')
    assert.deepEqual(lanes.map((lane) => [lane.getAttribute('data-part'), lane.getAttribute('data-state'), lane.textContent]), [
      ['primary', 'done', '✓Primary reviewerdoneReviewer 1: draft written'],
      ['secondary', 'started', '◐Secondary reviewerreviewingReviewer 2 stalled; status check: working: reading the diff'],
    ])
    // the Review step itself is still under way
    assert.equal(root.querySelectorAll('.drawer-step')[1]?.getAttribute('data-state'), 'started')
  }, cellFor)
})
