// test/ui-tandem-drawer.test.ts
// what the drawer shows of a review in tandem the conductor ran (section 8 of DESIGN.md, Drawer): the Models line naming each reviewer by its slot, a retry on the pinned fallback, and the consolidator, flagged when the fallback stood in and when the review ended degraded; the consolidation record in a line per reviewer ("Reviewer 2 raised 2, both dropped") with each dropped or lowered finding's file:line and reason, and nothing when there is no record; and the Posted words for a degraded review. Every model and finding here is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emptySteps, foldSteps } from '../src/launcher.ts'
import type { StepEvent } from '../src/launcher.ts'
import type { RunModels } from '../src/models.ts'
import type { ConsolidationRecord } from '../src/tandem.ts'
import { retryRequest } from '../public/agent.ts'
import type { AgentCell, RunView } from '../public/agent.ts'
import { autoPostedText, laneModels, modelsLine, notPostedText, recordView, retryOffer, runRows, waitingModel } from '../public/drawerview.ts'

const reviewer = (slot: number, attempt: number, id: string, runner: 'claude' | 'codex' | 'hermes', outcome: string | null) =>
  ({ role: 'reviewer', id, runner, provider: 'invented', model: id, fallback: attempt === 2, slot, attempt, outcome })
const consolidator = { role: 'consolidator', id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet', fallback: false, slot: null, attempt: 1, outcome: 'done' } as const

test('the Models line of a conductor run names each reviewer by its slot and the consolidator, says how a role that did not finish ended, and has no flag when every role ran on its own model', () => {
  const line = modelsLine({ roles: [reviewer(1, 1, 'sonnet', 'claude', 'done'), reviewer(2, 1, 'gpt-6.1-terra', 'codex', 'done'), consolidator], degraded: false })
  assert.equal(line.text, 'Reviewer 1: sonnet (Claude Code) · Reviewer 2: gpt-6.1-terra (Codex) · Consolidator: sonnet (Claude Code)')
  assert.deepEqual(line.flags, [])
})

test('a degraded conductor run flags the fallback it tried and says the review is single-model, which reviewer is missing, and why', () => {
  const models: RunModels = { roles: [reviewer(1, 1, 'sonnet', 'claude', 'done'), reviewer(2, 1, 'gpt-6.1-terra', 'codex', 'failed'), reviewer(2, 2, 'kimi-code', 'hermes', 'timedOut'), consolidator], degraded: true }
  const line = modelsLine(models)
  assert.equal(line.text, 'Reviewer 1: sonnet (Claude Code) · Reviewer 2: gpt-6.1-terra (Codex), failed · Reviewer 2 fallback: kimi-code (Hermes), timed out · Consolidator: sonnet (Claude Code)')
  assert.deepEqual(line.flags, [
    'The pinned fallback, kimi-code, was tried for Reviewer 2.',
    'Degraded: a single-model review. Reviewer 2 is missing: gpt-6.1-terra failed, then the fallback kimi-code timed out. A degraded review is never posted.',
  ])
})

const record: ConsolidationRecord = {
  schema: 'pit-view/consolidation@1',
  findings: [
    { slot: 1, summary: 'Retry loop never backs off', original: 'P1', final: 'P1', disposition: 'kept', mergedInto: null, refutation: null },
    { slot: 1, summary: 'Log line repeats the key name', original: 'P2', final: 'P3', disposition: 'reranked', mergedInto: null, refutation: { file: 'src/log.ts', line: 12, quote: 'return backoff(attempt)', reason: 'The key name is masked before the line is written.' } },
    { slot: 2, summary: 'Unused import', original: 'P3', final: null, disposition: 'dropped', mergedInto: null, refutation: { file: 'src/retry.ts', line: 4, quote: 'return backoff(attempt)', reason: 'The backoff helper uses it.' } },
    { slot: 2, summary: 'Dead branch in parse', original: 'P3', final: null, disposition: 'dropped', mergedInto: null, refutation: { file: 'src/parse.ts', line: 30, quote: 'return backoff(attempt)', reason: 'The branch handles an empty body.' } },
    { slot: 3, summary: 'Retries forever', original: 'P2', final: null, disposition: 'merged', mergedInto: 'Retry loop never backs off', refutation: null },
    { slot: 3, summary: 'Missing timeout', original: 'P2', final: 'P1', disposition: 'reranked', mergedInto: null, refutation: null, restored: true },
  ],
}

test('the consolidation record reads as a line per reviewer, and each dropped or lowered finding with its file:line and reason; with no record nothing is shown', () => {
  const view = recordView(record)
  assert.deepEqual(view?.summary, [
    'Reviewer 1 raised 2: 1 kept, 1 reranked',
    'Reviewer 2 raised 2, both dropped',
    'Reviewer 3 raised 2: 1 merged, 1 reranked',
  ])
  assert.deepEqual(view?.details, [
    'Reviewer 1, P2 to P3, "Log line repeats the key name": src/log.ts:12, The key name is masked before the line is written.',
    'Reviewer 2, P3 dropped, "Unused import": src/retry.ts:4, The backoff helper uses it.',
    'Reviewer 2, P3 dropped, "Dead branch in parse": src/parse.ts:30, The branch handles an empty body.',
    'Reviewer 3, P2 to P1, "Missing timeout": its priority was put back, since the consolidator lowered it with no refutation.',
  ])
  assert.equal(recordView(null), null)
  assert.equal(recordView(undefined), null)
  // one finding, and every finding of one reviewer kept
  assert.deepEqual(recordView({ schema: 'pit-view/consolidation@1', findings: [record.findings[0]!] })?.summary, ['Reviewer 1 raised 1, kept'])
  const three = [0, 1, 2].map((index) => ({ ...record.findings[0]!, summary: `Kept ${index}` }))
  assert.deepEqual(recordView({ schema: 'pit-view/consolidation@1', findings: three })?.summary, ['Reviewer 1 raised 3, all kept'])
})

test('a finding merged into one of lower priority shows its file:line and reason, as a dropped or lowered one does, on the waiting card and on an earlier run; one merged into a finding of the same or a higher priority shows none', () => {
  const merged: ConsolidationRecord = {
    schema: 'pit-view/consolidation@1',
    findings: [
      { slot: 1, summary: 'Timeout is not configurable', original: 'P2', final: 'P2', disposition: 'kept', mergedInto: null, refutation: null },
      { slot: 2, summary: 'Timeout can never be set', original: 'P1', final: null, disposition: 'merged', mergedInto: 'Timeout is not configurable', refutation: { file: 'src/config.ts', line: 7, quote: 'const timeoutMs = read("timeoutMs")', reason: 'The timeout is read from the config file, so it can be set.' } },
      { slot: 2, summary: 'Hard-coded timeout', original: 'P2', final: null, disposition: 'merged', mergedInto: 'Timeout is not configurable', refutation: null },
      { slot: 3, summary: 'Timeout is fixed', original: 'P1', final: 'P2', disposition: 'merged', mergedInto: 'Timeout is not configurable', refutation: null },
    ],
  }
  const details = [
    'Reviewer 2, P1 to P2, "Timeout can never be set" merged into "Timeout is not configurable": src/config.ts:7, The timeout is read from the config file, so it can be set.',
    'Reviewer 3, P1 to P2, "Timeout is fixed" merged into "Timeout is not configurable": no refutation given.',
  ]
  const cell = { state: 'waiting', label: 'Review', runner: 'claude', command: 'review-pr', status: 'needsInput', question: 'Pit View did not post this review.', resume: null, extraInstructions: null, recorded: null, jumped: null, sessionStart: null } as unknown as AgentCell
  assert.deepEqual(waitingModel(cell, 101, merged).record?.details, details)
  const run = { id: 3, label: 'Review', runner: 'claude', status: 'done', result: null, note: null, resolvedByHand: false, startedAt: '2026-12-01T10:00:00Z', costUsd: null, extraInstructions: null, origin: 'manual', models: null, consolidation: merged } as unknown as RunView
  assert.deepEqual(runRows([run], null)[0]?.record?.details, details)
})

test('a degraded review says it was not posted because a reviewer is missing, in the result card and the auto-review list', () => {
  assert.equal(notPostedText('degraded'), 'nothing: a reviewer is missing, so the review is degraded')
  assert.equal(autoPostedText('degraded'), 'Not posted: degraded, a reviewer is missing')
})

test('a review in tandem whose report the check before any post refused says so, in the result card and the auto-review list', () => {
  assert.equal(notPostedText('reportRefused'), 'nothing: Pit View\'s check before any post refused the report')
  assert.equal(autoPostedText('reportRefused'), 'Not posted: Pit View\'s check refused the report')
})

test('a degraded review in tandem offers Retry on its missing reviewer while the head is still the commit it pinned, disabled with the reason once the head has moved, and no other run offers it', () => {
  const pinned = 'f00dfacecafebeefdeadbeef0123456789abcdef'
  const degraded: RunModels = { roles: [reviewer(1, 1, 'sonnet', 'claude', 'done'), reviewer(2, 1, 'gpt-6.1-terra', 'codex', 'failed'), reviewer(2, 2, 'kimi-code', 'hermes', 'failed'), consolidator], degraded: true }
  const cell = { tandem: true, status: 'done', runId: 41, commit: pinned, recorded: degraded } as unknown as AgentCell
  assert.deepEqual(retryOffer(cell, pinned), { runId: 41, text: 'Retry Reviewer 2', effect: 'Runs Reviewer 2 again on f00dfac, reuses the draft that survived, and consolidates again. It counts as one review.', disabled: null })
  assert.equal(retryOffer(cell, 'ab'.repeat(20))?.disabled, 'The head has moved since this review, so Reviewer 2 cannot be retried on its commit; start a new review in tandem instead.')
  assert.equal(retryOffer({ ...cell, recorded: { ...degraded, degraded: false } } as AgentCell, pinned), null)
  assert.equal(retryOffer({ ...cell, status: 'failed' } as AgentCell, pinned), null)
  assert.equal(retryOffer({ ...cell, tandem: false } as AgentCell, pinned), null)
  // the request names the run it retries, as a review in tandem
  const request = retryRequest(106, 41, 'octo-example/orbit', 'vera-quill', 't')
  assert.equal(request.url, '/api/prs/106/runs')
  assert.deepEqual(JSON.parse(String(request.init.body)), { kind: 'tandem', repo: 'octo-example/orbit', viewer: 'vera-quill', retryOf: 41 })
})

test('the lanes read pending until a reviewer is named, missing for one with no draft, and are none for a run whose lines name no part', () => {
  const steps = (events: StepEvent[]) => foldSteps(emptySteps(), events)
  const at = '2026-10-28T14:00:00Z'
  assert.deepEqual(laneModels(steps([{ at, step: 'review', state: 'started', note: '2 reviewers' }])), [])
  const one = laneModels(steps([{ at, step: 'review', state: 'skipped', note: 'Reviewer 2: no draft, timed out', part: 'secondary' }]))
  assert.deepEqual(one.map((lane) => [lane.label, lane.state, lane.text, lane.note]), [
    ['Primary reviewer', 'pending', 'pending', null],
    ['Secondary reviewer', 'skipped', 'missing', 'Reviewer 2: no draft, timed out'],
  ])
})
