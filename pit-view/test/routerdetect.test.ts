// test/routerdetect.test.ts
// what the fix router sees on a PR (section 15 of DESIGN.md, Detection), from invented PRs, reports, and runs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../src/cache.ts'
import type { RawOpenPr } from '../src/github.ts'
import { answeredHeadOf, detectAttention, pushedSince, recommendationOf, selfFindingsOf } from '../src/routerdetect.ts'
import type { SelfReport } from '../src/routerdetect.ts'
import { fixResult, updateResult } from './helpers.ts'
import { changeRequest, check, head1, head2, head3, quietPr, report, withChecks } from './router-world.ts'

const seen = (pr: RawOpenPr, facts: { report?: SelfReport | null, runs?: Run[] } = {}): string[] =>
  detectAttention(pr, { report: facts.report ?? null, runs: facts.runs ?? [] }).filter((found) => found.presence === 'present').map((found) => found.kind)

const pushRun = (from: string, to: string, make: 'update' | 'local' | 'remote', finishedAt = '2026-10-26T13:00:00Z'): Run => ({
  id: 1, command: make === 'update' ? 'update-pr' : 'fix-pr', status: 'done', finishedAt,
  result: make === 'update' ? updateResult({ head: { sha: from }, pushed: { branch: 'feature/invented', head: to, forced: true } }) : fixResult({ head: { sha: from }, source: make, pushed: { branch: 'feature/invented', head: to, commits: [] } }),
}) as unknown as Run

test('each condition is seen on its own, and a quiet PR has none', async () => {
  assert.deepEqual(seen(await quietPr(301)), [])
  assert.deepEqual(seen(await quietPr(301, { mergeable: 'CONFLICTING' })), ['conflict'])
  assert.deepEqual(seen(withChecks(await quietPr(301), [check('unit', 'FAILURE')])), ['ci'])
  assert.deepEqual(seen(await quietPr(301), { report: report(head1, ['P2']) }), ['selfReview'])
  assert.deepEqual(seen(await quietPr(301, { reviewDecision: 'CHANGES_REQUESTED', latestReviews: { nodes: [changeRequest(9, head1)] } } as never)), ['changesRequested'])
})

test('failing CI counts only the newest run of a workflow', async () => {
  const run = (conclusion: 'SUCCESS' | 'FAILURE', startedAt: string, number: number) => check('build', conclusion, { startedAt, completedAt: startedAt, checkSuite: { workflowRun: { databaseId: number, runNumber: number, workflow: { name: 'Build' } } } })
  assert.deepEqual(seen(withChecks(await quietPr(302), [run('FAILURE', '2026-10-26T10:00:00Z', 1), run('SUCCESS', '2026-10-26T11:00:00Z', 2)])), [])
  assert.deepEqual(seen(withChecks(await quietPr(302), [run('SUCCESS', '2026-10-26T10:00:00Z', 1), run('FAILURE', '2026-10-26T11:00:00Z', 2)])), ['ci'])
})

test('a self-review counts on the head it read alone, with findings, whichever way its findings are held', async () => {
  const pr = await quietPr(303)
  assert.deepEqual(seen(pr, { report: report(head2, ['P1']) }), [], 'an older head')
  assert.deepEqual(seen(pr, { report: report(head1.slice(0, 7), ['P1']) }), ['selfReview'], 'a short commit')
  assert.deepEqual(seen(pr, { report: report(head1, []) }), [])
  // an imported file has no findings list, so its text says
  const imported = (body: string) => report(head1, [], { findings: null, body })
  assert.deepEqual(seen(pr, { report: imported('# Invented\n\nNothing that says a verdict.\n') }), [])
  assert.deepEqual(selfFindingsOf(report(head1, ['P3', 'P3'])), { count: 2, onlyP3: true, p3s: ['Invented finding 1', 'Invented finding 2'], omitted: 0 })
  assert.equal(selfFindingsOf(report(head1, ['P2', 'P3']))?.onlyP3, false)
})

test('a change request is answered by a push that acts on it, and by no rebase, CI fix, or self-review fix', async () => {
  const asked = async (head: string) => quietPr(304, { headRefOid: head, reviewDecision: 'CHANGES_REQUESTED', latestReviews: { nodes: [changeRequest(9, head1)] } } as never)
  assert.deepEqual(seen(await asked(head2)), [], 'a push of the owner\'s answers it')
  assert.deepEqual(seen(await asked(head2), { runs: [pushRun(head1, head2, 'remote')] }), [])
  assert.deepEqual(seen(await asked(head2), { runs: [pushRun(head1, head2, 'update')] }), ['changesRequested'])
  assert.deepEqual(seen(await asked(head3), { runs: [pushRun(head1, head2, 'update'), pushRun(head2, head3, 'local')] }), ['changesRequested'])
  assert.equal(answeredHeadOf(head3, [pushRun(head1, head2, 'update'), pushRun(head2, head3, 'local')]), head1)
  // a push that names its own head goes round no loop
  assert.equal(answeredHeadOf(head2, [pushRun(head2, head2, 'update')]), head2)
})

test('GitHub still working out mergeability is unknown, neither a conflict nor its end', async () => {
  const found = detectAttention(await quietPr(305, { mergeable: 'UNKNOWN' }), { report: null, runs: [] }).find((entry) => entry.kind === 'conflict')
  assert.equal(found?.presence, 'unknown')
})

test('a push since the PR was read makes what is held of it over, until it is read again', () => {
  const runs = [pushRun(head1, head2, 'update', '2026-10-26T13:00:00Z')]
  assert.equal(pushedSince(head1, '2026-10-26T12:59:00Z', runs), true)
  assert.equal(pushedSince(head1, '2026-10-26T13:01:00Z', runs), false)
  assert.equal(pushedSince(head2, '2026-10-26T12:59:00Z', runs), false, 'the head it pushed is already shown')
})

test('a review recommends approve outright, once CI passes, or not at all, by its own last recommendation line', () => {
  const of = (line: string) => recommendationOf(`# Invented report\n\n${line}\n`)
  for (const line of ['Merge recommendation: approve', '**Merge recommendation:** Approve.', '**Merge recommendation**: `approve`', '- Merge recommendation: Approve, P3 findings are optional']) assert.equal(of(line), 'approve', line)
  for (const line of ['Merge recommendation: approve once CI passes', 'Merge recommendation: Approve pending checks']) assert.equal(of(line), 'approveOnCi', line)
  for (const line of ['Merge recommendation: request changes', 'Merge recommendation: approve once the retry limit is settled', 'Merge recommendation: approval withheld', '> Merge recommendation: approve', 'I approve.']) assert.equal(of(line), null, line)
  assert.equal(of('Merge recommendation: approve\n\nMerge recommendation: request changes'), null, 'the last one stands')
})
