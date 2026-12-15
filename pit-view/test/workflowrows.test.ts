// test/workflowrows.test.ts
// the Actions section's rows, derived with no I/O from a cached snapshot, its freshness, and the config (src/workflowrows.ts): each configured workflow's latest run, its latest success while the latest failed, was canceled, or timed out, running and waiting runs as such, every kind of actor through the people settings, and every empty state
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SectionFreshness } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { deriveWorkflowRow, deriveWorkflows, runOutcome, triggerOf, wantsLastSuccess } from '../src/workflowrows.ts'
import type { WorkflowsInput } from '../src/workflowrows.ts'
import { toCachedRun } from '../src/workflows.ts'
import type { CachedWorkflowRun, RawWorkflowRun, WorkflowsSnapshot } from '../src/workflows.ts'
import { actionsBot, actionsWorld, listedLogin, run, unlistedLogin } from './fixtures/workflows.ts'
import { scenario } from './fixtures/scenario.ts'

// invented people for the scenario's logins, as derive.test.ts lists them; unlistedLogin is not among them
const config: Config = {
  ...defaultConfig(),
  repo: scenario.repo,
  viewer: scenario.viewer,
  people: [
    { login: 'vera-quill', alias: 'Vera', initials: 'VQ', color: '#1D4ED8', avatar: 'initials' },
    { login: listedLogin, alias: 'Alex', initials: 'AL', color: '#0F766E', avatar: 'github' },
    { login: 'sam-tran', alias: 'Sam', initials: 'ST', color: '#7C3AED', avatar: 'initials' },
    { login: 'priya-k', alias: 'Priya', initials: 'PK', color: '#B45309', avatar: 'initials' },
    { login: 'lee-park', alias: 'Lee', initials: 'LP', color: '#BE123C', avatar: 'initials' },
  ],
}

const current: SectionFreshness = { state: 'current', fetchedAt: '2026-10-26T14:05:00Z', error: null }

const cached = (raw: RawWorkflowRun): CachedWorkflowRun => toCachedRun(raw)!

// the world as fetchWorkflows stores it: every listed workflow, and for each configured one its newest runs with its newest success after them
const worldSnapshot = (): WorkflowsSnapshot => {
  const world = actionsWorld()
  const runs: Record<string, CachedWorkflowRun[]> = {}
  for (const id of [501, 502, 503, 504]) runs[String(id)] = [...world.runs[id]!, ...world.successes[id] ?? []].map(cached)
  return { workflows: world.workflows, runs }
}

const input = (snapshot: WorkflowsSnapshot | null = worldSnapshot(), freshness: SectionFreshness = current): WorkflowsInput => ({ repo: scenario.repo, snapshot, freshness })

// one workflow, 501, whose runs are these
const only = (...runs: RawWorkflowRun[]): WorkflowsInput => input({ workflows: [{ id: 501, name: 'Deploy Main to Dev', path: '.github/workflows/deploy-dev.yml', state: 'active' }], runs: { 501: runs.map(cached) } })

const at = (id: number, startedAt: string, seed: Partial<RawWorkflowRun> = {}): RawWorkflowRun => run({ id, workflow_id: 501, run_number: id, run_started_at: startedAt, created_at: startedAt, ...seed })

test('every configured workflow gets one row, in the configured order, with its latest run linked to GitHub', () => {
  const view = deriveWorkflows(input(), config)
  assert.equal(view.repo, scenario.repo)
  assert.deepEqual(view.freshness, current)
  assert.deepEqual(view.rows.map((row) => [row.name, row.state, row.latest?.id ?? null]), [
    ['Deploy Main to Dev', 'ok', 9101],
    ['Apply Azure Infrastructure', 'ok', 9202],
    ['Deploy Version to QA', 'ok', 9302],
    ['Promote Tested QA Digests to Production', 'ok', 9402],
  ])
  const [dev] = view.rows
  assert.equal(dev?.url, `https://github.com/${scenario.repo}/actions/workflows/deploy-dev.yml`)
  assert.deepEqual(dev?.latest, {
    id: 9101, url: `https://github.com/${scenario.repo}/actions/runs/9101`, number: 88, attempt: 1, outcome: 'success', label: 'Success', tone: 'green',
    ref: 'main', sha: '9101000', trigger: 'push', startedAt: '2026-10-26T13:30:00Z',
    actor: { login: listedLogin, alias: 'Alex', initials: 'AL', color: '#0F766E', avatarUrl: `https://avatars.example.test/${listedLogin}.png` },
    firstActor: null, bot: false,
  })
  assert.equal(dev?.lastSuccess, null, 'a latest success needs no second line')
  assert.equal(dev?.successNote, null)
  // the order is the config's, not GitHub's
  const reversed = deriveWorkflows(input(), { ...config, actionsWorkflows: [...config.actionsWorkflows].reverse() })
  assert.deepEqual(reversed.rows.map((row) => row.name), [...config.actionsWorkflows].reverse())
})

test('a failed latest run also shows the latest success, and its actors: an unlisted login by name, a scheduled run by the Actions bot', () => {
  const row = deriveWorkflows(input(), config).rows[1]!
  assert.equal(row.latest?.outcome, 'failure')
  assert.equal(row.latest?.label, 'Failed')
  assert.equal(row.latest?.tone, 'red')
  assert.equal(row.latest?.trigger, 'manual')
  assert.deepEqual(row.latest?.actor, { login: unlistedLogin, alias: unlistedLogin, initials: 'RS', color: null, avatarUrl: `https://avatars.example.test/${unlistedLogin}.png` })
  assert.equal(row.latest?.bot, false)
  assert.equal(row.lastSuccess?.id, 9201)
  assert.equal(row.lastSuccess?.outcome, 'success')
  assert.equal(row.lastSuccess?.trigger, 'scheduled')
  assert.equal(row.lastSuccess?.actor.login, actionsBot.login)
  assert.equal(row.lastSuccess?.actor.alias, actionsBot.login)
  assert.equal(row.lastSuccess?.actor.avatarUrl, actionsBot.avatar_url)
  assert.equal(row.lastSuccess?.bot, true)
  assert.equal(row.successNote, null)
})

test('canceled, timed out, and startup failures also show the latest success; success, skipped, and the rest do not', () => {
  for (const conclusion of ['cancelled', 'timed_out', 'startup_failure', 'failure']) {
    const row = deriveWorkflowRow('Deploy Main to Dev', only(at(2, '2026-10-26T12:00:00Z', { conclusion }), at(1, '2026-10-26T10:00:00Z')), config)
    assert.equal(row.latest?.id, 2, conclusion)
    assert.equal(row.lastSuccess?.id, 1, conclusion)
  }
  for (const conclusion of ['success', 'skipped', 'neutral', 'action_required', 'stale']) {
    const row = deriveWorkflowRow('Deploy Main to Dev', only(at(2, '2026-10-26T12:00:00Z', { conclusion }), at(1, '2026-10-26T10:00:00Z')), config)
    assert.equal(row.lastSuccess, null, conclusion)
    assert.equal(row.successNote, null, conclusion)
  }
  assert.deepEqual(runOutcome({ status: 'completed', conclusion: 'cancelled' }), { outcome: 'cancelled', label: 'Canceled', tone: 'gray' })
  assert.deepEqual(runOutcome({ status: 'completed', conclusion: 'timed_out' }), { outcome: 'timedOut', label: 'Timed out', tone: 'red' })
  assert.deepEqual(runOutcome({ status: 'completed', conclusion: 'startup_failure' }), { outcome: 'startupFailure', label: 'Startup failure', tone: 'red' })
  assert.deepEqual(runOutcome({ status: 'completed', conclusion: 'something_new' }), { outcome: 'completed', label: 'Completed', tone: 'gray' })
  assert.deepEqual(['failure', 'cancelled', 'timedOut', 'startupFailure', 'success', 'running', 'waiting', 'queued'].map((outcome) => wantsLastSuccess(outcome as never)), [true, true, true, true, false, false, false, false])
})

test('a failed latest run with no success on record says so, and a success older than the newest failures is still found', () => {
  const none = deriveWorkflowRow('Deploy Main to Dev', only(at(3, '2026-10-26T12:00:00Z', { conclusion: 'failure' }), at(2, '2026-10-26T11:00:00Z', { conclusion: 'cancelled' })), config)
  assert.equal(none.lastSuccess, null)
  assert.equal(none.successNote, 'No successful run on record.')
  const older = deriveWorkflowRow('Deploy Main to Dev', only(at(3, '2026-10-26T12:00:00Z', { conclusion: 'timed_out' }), at(2, '2026-10-26T11:00:00Z', { conclusion: 'failure' }), at(1, '2026-10-25T09:00:00Z')), config)
  assert.equal(older.lastSuccess?.id, 1)
})

test('queued, running, and waiting runs show as such, whatever their conclusion field holds, with no latest success', () => {
  const view = deriveWorkflows(input(), config)
  const qa = view.rows[2]!
  assert.deepEqual([qa.latest?.outcome, qa.latest?.label, qa.latest?.tone], ['running', 'Running', 'blue'])
  assert.equal(qa.latest?.ref, 'v2.4.0', 'a tag shows as the ref')
  assert.equal(qa.lastSuccess, null)
  const promote = view.rows[3]!
  assert.deepEqual([promote.latest?.outcome, promote.latest?.label, promote.latest?.tone], ['waiting', 'Waiting', 'amber'])
  assert.equal(promote.latest?.trigger, 'manual')
  assert.equal(promote.lastSuccess, null)
  assert.equal(promote.successNote, null)
  for (const status of ['queued', 'requested', 'pending']) {
    const row = deriveWorkflowRow('Deploy Main to Dev', only(at(2, '2026-10-26T12:00:00Z', { status, conclusion: 'failure' }), at(1, '2026-10-26T10:00:00Z')), config)
    assert.deepEqual([row.latest?.outcome, row.latest?.label, row.latest?.tone], ['queued', 'Queued', 'blue'], status)
    assert.equal(row.lastSuccess, null, status)
  }
  // an older run re-run since is the latest by when its latest attempt started, not by when it was created
  const rerun = deriveWorkflowRow('Deploy Main to Dev', only(at(2, '2026-10-26T12:00:00Z'), at(1, '2026-10-26T13:00:00Z', { created_at: '2026-10-26T09:00:00Z', run_attempt: 2, status: 'in_progress', conclusion: null })), config)
  assert.deepEqual([rerun.latest?.id, rerun.latest?.outcome], [1, 'running'])
})

test('a re-run shows who started its latest attempt, the viewer as You, and who started the first; a re-run by the same person names nobody twice', () => {
  const qa = deriveWorkflows(input(), config).rows[2]!
  assert.equal(qa.latest?.attempt, 2)
  assert.deepEqual(qa.latest?.actor, { login: scenario.viewer, alias: 'You', initials: 'VQ', color: '#1D4ED8', avatarUrl: null })
  assert.deepEqual(qa.latest?.firstActor, { login: 'sam-tran', alias: 'Sam', initials: 'ST', color: '#7C3AED', avatarUrl: null })
  const own = deriveWorkflowRow('Deploy Main to Dev', only(at(1, '2026-10-26T12:00:00Z', { run_attempt: 3, actor: { login: 'Lee-Park' }, triggering_actor: { login: 'lee-park' } })), config)
  assert.equal(own.latest?.firstActor, null)
  assert.equal(own.latest?.actor.alias, 'Lee')
  // a re-run cached with no triggering actor falls back to the first attempt's
  const older = deriveWorkflowRow('Deploy Main to Dev', only(at(1, '2026-10-26T12:00:00Z', { run_attempt: 2, actor: { login: 'priya-k' }, triggering_actor: null })), config)
  assert.equal(older.latest?.actor.alias, 'Priya')
  assert.equal(older.latest?.firstActor, null)
})

test('a run GitHub names no actor for shows the ghost login, and a bot named only by its login is a bot', () => {
  const ghost = deriveWorkflowRow('Deploy Main to Dev', only(at(1, '2026-10-26T12:00:00Z', { actor: null, triggering_actor: null })), config)
  assert.equal(ghost.latest?.actor.login, 'ghost')
  assert.equal(ghost.latest?.actor.alias, 'ghost')
  assert.equal(ghost.latest?.bot, false)
  const bot = deriveWorkflowRow('Deploy Main to Dev', only(at(1, '2026-10-26T12:00:00Z', { event: 'workflow_run', actor: { login: 'deploy-helper[bot]' }, triggering_actor: { login: 'deploy-helper[bot]' } })), config)
  assert.equal(bot.latest?.bot, true)
  assert.equal(bot.latest?.trigger, 'after another workflow')
  assert.equal(triggerOf('some_new_event'), 'some new event')
  assert.equal(triggerOf(''), 'unknown')
})

test('the empty states: nothing read yet, a failed first read, a name the repository does not have, a name the last read did not cover, and a workflow with no runs', () => {
  const loading = deriveWorkflows(input(null, { state: 'loading', fetchedAt: null, error: null }), config)
  assert.deepEqual(loading.rows.map((row) => [row.state, row.note, row.url, row.latest]), config.actionsWorkflows.map(() => ['loading', 'Not read from GitHub yet.', null, null]))
  const failed = deriveWorkflowRow('Deploy Main to Dev', input(null, { state: 'loading', fetchedAt: null, error: 'gh: could not connect' }), config)
  assert.equal(failed.note, 'Not read from GitHub yet: gh: could not connect')

  const snapshot = worldSnapshot()
  const missing = deriveWorkflowRow('Nightly Build', input(snapshot), config)
  assert.deepEqual(missing, { name: 'Nightly Build', url: null, state: 'missing', note: `No workflow named "Nightly Build" in ${scenario.repo}.`, latest: null, lastSuccess: null, successNote: null })
  // Unit Tests exists, but no name named it when the snapshot was read
  const unread = deriveWorkflowRow('Unit Tests', input(snapshot), config)
  assert.deepEqual([unread.state, unread.note, unread.url], ['unread', 'Not read yet; the next refresh reads it.', `https://github.com/${scenario.repo}/actions/workflows/tests.yml`])
  const noRuns = deriveWorkflowRow('Unit Tests', input({ ...snapshot, runs: { ...snapshot.runs, 505: [] } }), config)
  assert.deepEqual([noRuns.state, noRuns.note, noRuns.latest, noRuns.lastSuccess], ['noRuns', 'No runs yet.', null, null])
  // with nothing configured there are no rows at all; the page says so
  assert.deepEqual(deriveWorkflows(input(), { ...config, actionsWorkflows: [] }).rows, [])
})

test('a configured name matches in any case, and workflows that share a name are read as one', () => {
  const snapshot = worldSnapshot()
  const twin = { id: 506, name: 'deploy main to dev', path: '.github/workflows/deploy-dev-2.yml', state: 'active' }
  const shared: WorkflowsSnapshot = { workflows: [...snapshot.workflows, twin], runs: { ...snapshot.runs, 506: [cached(run({ id: 9601, workflow_id: 506, run_number: 1, conclusion: 'failure', run_started_at: '2026-10-26T13:45:00Z' }))] } }
  const row = deriveWorkflowRow('DEPLOY MAIN TO DEV', input(shared), config)
  assert.equal(row.name, 'DEPLOY MAIN TO DEV')
  assert.equal(row.latest?.id, 9601)
  assert.equal(row.lastSuccess?.id, 9101)
  assert.equal(row.url, `https://github.com/${scenario.repo}/actions/workflows/deploy-dev.yml`, 'the lower id names the link')
  // a path that names no workflow file gives no link
  const odd = deriveWorkflowRow('Deploy Main to Dev', input({ workflows: [{ id: 501, name: 'Deploy Main to Dev', path: 'dynamic/pages-build', state: 'active' }], runs: snapshot.runs }), config)
  assert.equal(odd.url, null)
})

test('the derivation is pure: frozen inputs, the same rows twice, and no clock read', () => {
  const deepFreeze = <T>(value: T): T => {
    if (typeof value === 'object' && value !== null) {
      for (const inner of Object.values(value)) deepFreeze(inner)
      Object.freeze(value)
    }
    return value
  }
  const frozen = deepFreeze(input())
  const frozenConfig = deepFreeze(structuredClone(config))
  const realNow = Date.now
  Date.now = () => { throw new Error('the derivation read the clock') }
  try {
    const first = deriveWorkflows(frozen, frozenConfig)
    assert.deepEqual(deriveWorkflows(frozen, frozenConfig), first)
  } finally {
    Date.now = realNow
  }
})
