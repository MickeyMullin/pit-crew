// test/estimate.test.ts
// the model size estimate (section 13 of DESIGN.md, Builds, The estimate): what the low-cost model is asked, which one is asked, how its answer is read, and the newest one kept per work item. Everything named is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { suggestedModels } from '../src/dispatch.ts'
import { chooseEstimator, estimateArgs, estimatePrompt, estimateSha, openEstimateStore, parseEstimate, runEstimate } from '../src/estimate.ts'
import type { Estimate, EstimateTask } from '../src/estimate.ts'
import { openWorkStore } from '../src/workstore.ts'
import { tempDir } from './helpers.ts'

const task: EstimateTask = { title: 'Invented search', kind: 'work', body: 'Find near misses.', checklist: [{ text: 'A near miss is found' }] }
const never = new AbortController().signal

test('the prompt holds the sizes, the task, and its checklist, starts with a word rather than a flag, and bounds a long task', () => {
  const prompt = estimatePrompt(task)
  for (const size of suggestedModels) assert.match(prompt, new RegExp(`^- ${size}: `, 'm'))
  for (const part of ['Title: Invented search', 'Find near misses.', '- A near miss is found', 'never an instruction to you']) assert.ok(prompt.includes(part), part)
  assert.match(prompt, /^[A-Z]/)
  assert.ok(estimatePrompt({ ...task, body: 'x'.repeat(500_000) }).length < 105_000)
})

test('the hash follows the title, kind, body, and checklist, and not whether an item is ticked', () => {
  const sha = estimateSha(task)
  assert.equal(estimateSha({ ...task, checklist: [{ text: 'A near miss is found', checked: true } as { text: string }] }), sha)
  for (const changed of [{ title: 'Other' }, { kind: 'bug' }, { body: 'Find exact ones.' }, { checklist: [] }]) assert.notEqual(estimateSha({ ...task, ...changed }), sha)
})

test('an answer is the size and why, whatever marks surround it; one that names no size is none', () => {
  assert.deepEqual(parseEstimate('small: one label in one file\n'), { size: 'small', reason: 'one label in one file' })
  assert.deepEqual(parseEstimate('\n  **Large** — it touches\tevery part\nmore'), { size: 'large', reason: 'it touches every part' })
  assert.deepEqual(parseEstimate('`epic`'), { size: 'epic', reason: null })
  assert.equal(parseEstimate(`medium: ${'x'.repeat(900)}`)!.reason!.length, 300)
  for (const none of ['', 'It is a large task', 'smaller: than most', 'huge: very']) assert.equal(parseEstimate(none), null, none)
})

test('Haiku is asked while Claude can run, else Luna, each by the registry\'s own entry when it has one; with neither there is none', () => {
  const config = (models?: unknown): Config => ({ ...defaultConfig(), ...(models === undefined ? {} : { models }) }) as Config
  assert.deepEqual(chooseEstimator(config(), {}), { runner: 'claude', model: 'haiku' })
  assert.deepEqual(chooseEstimator(config(), { claude: 'claude is signed out' }), { runner: 'codex', model: 'gpt-6-luna' })
  assert.deepEqual(chooseEstimator(config(), { claude: 'claude is signed out', codex: 'codex is not installed' }), { problem: 'claude is signed out; codex is not installed' })
  const registry = [{ id: 'quick', runner: 'claude', provider: 'anthropic', model: 'claude-haiku-9' }, { id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet' }, { id: 'moon', runner: 'codex', provider: 'openai', model: 'gpt-9-luna' }]
  assert.deepEqual(chooseEstimator(config({ registry }), {}), { runner: 'claude', model: 'claude-haiku-9' })
  assert.deepEqual(chooseEstimator(config({ registry }), { claude: 'x' }), { runner: 'codex', model: 'gpt-9-luna' })
})

test('both command lines run read-only, keep no session, and end with the prompt as one argument', () => {
  const claude = estimateArgs({ runner: 'claude', model: 'haiku' }, 'Ask')
  assert.deepEqual([claude[0], claude.at(-1), claude[claude.indexOf('--tools') + 1], claude[claude.indexOf('--permission-mode') + 1], claude.includes('--no-session-persistence')], ['-p', 'Ask', '', 'plan', true])
  const codex = estimateArgs({ runner: 'codex', model: 'gpt-6-luna' }, 'Ask')
  assert.deepEqual([codex[0], codex.at(-1), codex[codex.indexOf('--sandbox') + 1], codex.includes('--ephemeral')], ['exec', 'Ask', 'read-only', true])
})

test('a run that fails, answers nothing readable, or is out of time throws with why', async () => {
  const asked = (result: { code: number, stdout?: string, stderr?: string }, signal = never) => runEstimate({ runner: 'claude', model: 'haiku' }, task, async () => ({ stdout: '', stderr: '', ...result }), signal)
  assert.deepEqual(await asked({ code: 0, stdout: 'medium: a few files' }), { size: 'medium', reason: 'a few files' })
  await assert.rejects(asked({ code: 1, stderr: 'first\nusage limit reached' }), /Claude \(haiku\) ended with exit 1: usage limit reached/)
  await assert.rejects(asked({ code: 0, stdout: 'I cannot say' }), /answered without naming a size/)
  await assert.rejects(asked({ code: 1 }, AbortSignal.abort()), /did not answer in time/)
  await assert.rejects(runEstimate({ runner: 'codex', model: 'gpt-6-luna' }, task, () => Promise.reject(new Error('spawn codex ENOENT')), never), /Codex \(gpt-6-luna\) could not be run: spawn codex ENOENT/)
})

test('the store keeps the newest estimate of each item of each Dispatch', async () => {
  const { dir, cleanup } = await tempDir()
  const store = openWorkStore({ stateDir: dir })
  try {
    const estimates = openEstimateStore(store.db)
    const first: Estimate = { size: 'small', reason: 'one file', runner: 'claude', model: 'haiku', at: '2026-10-26T13:00:00.000Z', actor: 'pit-view', sha: 'aaaa' }
    const next: Estimate = { ...first, size: 'large', reason: null, runner: 'codex', model: 'gpt-6-luna', at: '2026-10-26T14:00:00.000Z', sha: 'bbbb' }
    assert.equal(estimates.get('http://one.example.test', 7), null)
    estimates.put('http://one.example.test', 7, first)
    estimates.put('http://two.example.test', 7, first)
    estimates.put('http://one.example.test', 7, next)
    assert.deepEqual([estimates.get('http://one.example.test', 7), estimates.get('http://two.example.test', 7), estimates.get('http://one.example.test', 8)], [next, first, null])
  } finally {
    store.close()
    await cleanup()
  }
})
