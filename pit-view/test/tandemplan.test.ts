// test/tandemplan.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { builtInRegistry } from '../src/models.ts'
import type { ModelEntry } from '../src/models.ts'
import { runners } from '../src/launcher.ts'
import { tandemPlan } from '../src/tandemplan.ts'
import type { TandemPlanInput } from '../src/tandemplan.ts'

const entry = (id: string): ModelEntry => {
  const found = builtInRegistry.find((candidate) => candidate.id === id)
  if (found === undefined) throw new Error(`no built-in entry ${id}`)
  return found
}

const pin = 'abc1234def5678abc1234def5678abc1234def56'

const input = (patch: Partial<TandemPlanInput> = {}): TandemPlanInput => {
  let sessions = 0
  return {
    repo: 'octo-example/orbit',
    number: 101,
    commit: pin,
    runDir: '/state/runs/42',
    report: '~/agents/output/PR-101.md',
    reportFile: '/home/owner/agents/output/PR-101.md',
    posting: true,
    checkComments: false,
    extraText: null,
    reviewers: [entry('sonnet'), entry('gpt-6.1-terra')],
    fallback: entry('kimi-code'),
    consolidator: entry('sonnet'),
    consolidatorSession: 'session-consolidator',
    unavailable: () => null,
    base: { cwd: '/clone', home: '/home/owner', claudeModel: 'opus', reportsDir: '/home/owner/agents/output', worktreesDir: '/home/owner/agents/worktrees', hermesProfile: 'pit-view' },
    env: { HOME: '/home/owner', PATH: '/usr/bin' },
    newSessionId: () => `session-${sessions += 1}`,
    invocationOf: (runner, spec) => runners[runner].invocation(spec),
    settings: { wakeMs: 30_000, timeoutMs: 30 * 60_000, stallMs: 5 * 60_000, killGraceMs: 10_000 },
    names: [...builtInRegistry],
    ...patch,
  }
}

const requestOf = (args: readonly string[]): string => args.find((arg) => arg.includes('review-pr')) ?? ''

test('each of two reviewers is its own read-only review-pr run on the pinned commit, in its own folder, on its own runner and model', () => {
  const plan = tandemPlan(input())
  assert.equal(plan.reviewers.length, 2)
  const [one, two] = plan.reviewers
  assert.equal(one?.first.dir, '/state/runs/42/reviewers/1-1')
  assert.equal(one?.first.runner, 'claude')
  assert.deepEqual(one?.first.args.slice(one.first.args.indexOf('--model'), one.first.args.indexOf('--model') + 2), ['--model', 'sonnet'])
  assert.match(one?.first.stdin ?? '', new RegExp(`/review-pr 101 --reviewer=/state/runs/42/reviewers/1-1@${pin} --no-post --emit-json=/state/runs/42/reviewers/1-1`))
  assert.equal(two?.first.runner, 'codex')
  assert.equal(two?.first.dir, '/state/runs/42/reviewers/2-1')
  assert.match(requestOf(two?.first.args ?? []), new RegExp(`\\$review-pr 101 --reviewer=/state/runs/42/reviewers/2-1@${pin} --no-post --emit-json=/state/runs/42/reviewers/2-1`))
  assert.ok(two?.first.args.includes('gpt-6.1-terra'))
  // a reviewer never reads comments and never posts, whatever the start asked
  for (const reviewer of plan.reviewers) {
    const text = reviewer.first.stdin ?? requestOf(reviewer.first.args)
    assert.doesNotMatch(text, /--check-comments|--tandem|--post-checked|--consolidate/)
  }
})

test('three reviewers make three runs, numbered 1 to 3', () => {
  const plan = tandemPlan(input({ reviewers: [entry('sonnet'), entry('gpt-6.1-terra'), entry('gemini-4-neon-medium')] }))
  assert.deepEqual(plan.reviewers.map((reviewer) => [reviewer.slot, reviewer.first.runner, reviewer.first.label]), [[1, 'claude', 'Reviewer 1'], [2, 'codex', 'Reviewer 2'], [3, 'agy', 'Reviewer 3']])
})

test('each reviewer\'s retry runs on the pinned fallback from the registry, in a folder of its own, and a Hermes launch carries its prompt as a file', () => {
  const plan = tandemPlan(input())
  const retry = plan.reviewers[1]?.fallback
  assert.equal(retry?.runner, 'hermes')
  assert.equal(retry?.id, 'kimi-code')
  assert.equal(retry?.dir, '/state/runs/42/reviewers/2-2')
  assert.deepEqual(retry?.files.map((file) => file.path), ['/state/runs/42/reviewers/2-2/prompt.txt'])
  assert.match(retry?.files[0]?.text ?? '', new RegExp(`^/review-pr 101 --reviewer=/state/runs/42/reviewers/2-2@${pin} --no-post --emit-json=/state/runs/42/reviewers/2-2\\n$`))
  assert.ok(retry?.args.includes('moonshotai/kimi-k2.7-code'))
})

test('a model that cannot run now is named with why, and is never spawned', () => {
  const plan = tandemPlan(input({ unavailable: (model) => model.runner === 'hermes' ? 'Hermes is not installed' : null }))
  assert.equal(plan.reviewers[0]?.unavailable, null)
  assert.equal(plan.reviewers[0]?.fallbackUnavailable, 'Hermes is not installed')
})

test('the consolidator alone reads comments, and no child posts: the plan has no post phase, since Pit View posts the checked report itself; the run\'s instructions go to every child that reviews', () => {
  const plan = tandemPlan(input({ checkComments: true, extraText: 'Standing instructions:\nCheck the retry paths.' }))
  assert.equal(plan.consolidator.dir, '/state/runs/42/consolidator')
  assert.match(plan.consolidator.stdin ?? '', /\/review-pr 101 --consolidate=\/state\/runs\/42 --no-post --check-comments --extra-instructions --emit-json=\/state\/runs\/42\/consolidator/)
  assert.match(plan.consolidator.args.join(' '), /--session-id session-consolidator/)
  assert.equal('poster' in plan, false)
  for (const launch of [plan.consolidator, ...plan.reviewers.flatMap((reviewer) => [reviewer.first, reviewer.fallback!])]) assert.doesNotMatch(launch.stdin ?? requestOf(launch.args), /--post-checked/)
  for (const reviewer of plan.reviewers) {
    assert.ok((reviewer.first.stdin ?? requestOf(reviewer.first.args)).includes('--no-post --extra-instructions --emit-json'))
    assert.ok(reviewer.first.files.some((file) => file.path === `${reviewer.first.dir}/extra-instructions.txt` && file.text === 'Standing instructions:\nCheck the retry paths.\n'))
  }
  assert.ok(plan.consolidator.files.some((file) => file.path === '/state/runs/42/consolidator/extra-instructions.txt'))
})

test('the status check is Claude on Haiku in plan mode, read only, answering in plain text', () => {
  const plan = tandemPlan(input())
  assert.equal(plan.statusCheck.command, 'claude')
  assert.deepEqual(plan.statusCheck.args, ['-p', '--model', 'haiku', '--permission-mode', 'plan', '--output-format', 'text'])
  assert.equal(plan.statusCheck.role, 'statusCheck')
})

test('a run that may not post plans its poster all the same, and the job never starts it', () => {
  const plan = tandemPlan(input({ posting: false }))
  assert.equal(plan.posting, false)
  assert.equal(plan.schema, 'pit-view/tandem-plan@1')
  assert.equal(plan.commit, pin)
})
