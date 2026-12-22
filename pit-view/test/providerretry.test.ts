// test/providerretry.test.ts
// a provider that cannot go on (section 14 of DESIGN.md): which failures are the provider's, and a Fix session, Fix CI, or Update session one stopped starting once more, on the other provider, with the PR's handoff. Every repository, session, and message is invented
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { Run } from '../src/cache.ts'
import type { RunnerName } from '../src/config.ts'
import type { DeliverRequest } from '../src/context.ts'
import { emptyStream, foldStream, noteKind } from '../src/launcher.ts'
import { providerFailureIn, providerFailureOf } from '../src/providerfailure.ts'
import { createProviderRetry } from '../src/providerretry.ts'
import type { ProviderRetryDeps } from '../src/providerretry.ts'
import type { ProviderProblems } from '../src/providers.ts'
import { contextWorld, head101 } from './context-world.ts'
import type { ContextWorld } from './context-world.ts'

const claudeLimit = { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'You\'ve hit your weekly limit · resets Oct 20.' }
const claudeModel = { type: 'result', subtype: 'success', is_error: true, api_error_status: 404, result: 'There\'s an issue with the selected model (invented-model).' }
const codexLimit = { type: 'turn.failed', error: { message: 'You\'ve hit your usage limit. Try again at 3:00 PM.' } }
const codexModel = { type: 'turn.failed', error: { message: 'The \'invented-model\' model is not supported when using Codex with this account.' } }

const setup = async (t: TestContext, patch: Partial<ProviderRetryDeps> = {}) => {
  const w = await contextWorld()
  t.after(w.cleanup)
  const world = { problems: {} as ProviderProblems, moved: null as string | null, refresh: true, delivered: [] as DeliverRequest[] }
  const make = (more: Partial<ProviderRetryDeps> = {}) => createProviderRetry({
    deliveries: () => w.store,
    deliver: (input) => {
      world.delivered.push(input)
      return w.deliverer.deliver(input)
    },
    annotate: (id, note) => void w.launcher.annotate(id, { note }),
    problems: async () => world.problems,
    refresh: async () => world.refresh,
    moved: () => world.moved,
    config: () => w.settings.current, clock: w.time.clock, log: () => {}, ...patch, ...more,
  })
  const retries = make()
  retries.open()
  t.after(() => retries.close())
  return { w, world, retries, make }
}
// ends the newest run the way its provider ended it: the runner's closing event, no result.json, and exit 1
const stopBy = async (w: ContextWorld, run: Run, ...events: unknown[]): Promise<Run> => {
  const child = w.launch.children.at(-1)!
  await child.stream(...events)
  child.exit(1)
  return w.launcher.settled(run.id)
}
const start = async (w: ContextWorld, input: DeliverRequest, runner?: RunnerName): Promise<Run> => {
  const delivered = await w.deliverer.deliver(runner === undefined ? input : { ...input, request: { ...input.request, runner } })
  assert.ok('run' in delivered)
  return delivered.run
}
const messageOf = (w: ContextWorld): string => {
  const child = w.launch.children.at(-1)!
  return [...child.request.args, ...child.writes].join('\n')
}

// ---- which failures are the provider's

test('a limit and an unavailable model are told apart from every other end, on each runner\'s own closing event', () => {
  const kind = (event: Record<string, unknown>, runner: RunnerName): string | null | undefined => {
    const found = providerFailureOf(event, runner)
    return found == null ? found : found.kind
  }
  assert.deepEqual([kind(claudeLimit, 'claude'), kind(claudeModel, 'claude'), kind(codexLimit, 'codex'), kind(codexModel, 'codex')], ['limit', 'model', 'limit', 'model'])
  assert.equal(kind({ type: 'result', is_error: true, api_error_status: 400, result: 'Your credit balance is too low' }, 'claude'), 'limit')
  // the API's own trouble, a lost sign-in, and an end that is no error are none of the provider's limits
  for (const status of [401, 500, 529]) assert.equal(kind({ type: 'result', is_error: true, api_error_status: status, result: 'Invented: usage limit' }, 'claude'), null, String(status))
  assert.equal(kind({ type: 'result', is_error: false, result: 'I raised the usage limit in the code' }, 'claude'), null)
  assert.equal(kind({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } }, 'codex'), null)
  // what the agent writes says nothing of the provider
  assert.equal(kind({ type: 'assistant', message: { content: 'usage limit' } }, 'claude'), undefined)
  assert.equal(kind({ type: 'item.completed', item: { text: 'You\'ve hit your usage limit' } }, 'codex'), undefined)
})

test('a stream that goes on after a limit is not stopped by it', () => {
  const fold = (runner: RunnerName, ...events: unknown[]) => events.reduce<ReturnType<typeof emptyStream>>((state, event) => foldStream(state, JSON.stringify(event), runner).state, emptyStream()).providerFailure
  assert.equal(fold('codex', codexLimit)?.kind, 'limit')
  assert.equal(fold('codex', codexLimit, { type: 'turn.started' }, { type: 'turn.completed' }), null)
  assert.equal(fold('claude', claudeLimit, { type: 'result', is_error: false, result: 'done' }), null)
})

test('a run its provider stopped fails with that reason; one that wrote its result, or was stopped by the owner, does not', async (t) => {
  const { w } = await setup(t)
  const limited = await stopBy(w, await start(w, w.fix()), claudeLimit)
  assert.deepEqual([limited.status, limited.note, noteKind(limited.note)], ['failed', 'providerLimit: You\'ve hit your weekly limit · resets Oct 20.', 'providerLimit'])
  assert.deepEqual(providerFailureIn(limited.note), { kind: 'limit', message: 'You\'ve hit your weekly limit · resets Oct 20.' })
  const model = await stopBy(w, await start(w, w.fix()), claudeModel)
  assert.equal(noteKind(model.note), 'modelUnavailable')
  const halted = await start(w, w.fix())
  await w.launch.children.at(-1)!.stream(claudeLimit)
  await w.launcher.stop(halted.id)
  assert.equal((await w.launcher.settled(halted.id)).status, 'stopped')
})

// ---- the retry

for (const [from, to, event] of [['claude', 'codex', claudeLimit], ['codex', 'claude', codexLimit], ['claude', 'codex', claudeModel]] as const) {
  test(`a Fix session ${from} stops with "${event === claudeModel ? 'an unavailable model' : 'a limit'}" is started once more on ${to} with the handoff, and both runs say which provider did the work`, async (t) => {
    const { w, retries } = await setup(t)
    w.handoff(5)
    const first = await stopBy(w, await start(w, w.fix(), from), event)
    assert.equal(retries.takes(first), true)
    assert.equal(retries.of(first), 'deciding')
    await retries.decide(first)

    const delivery = w.store.retryOfRun(first.id)!
    const second = w.cache.getRun(delivery.runId!)!
    assert.deepEqual([second.runner, second.command, second.args, second.label], [to, 'fix-pr', first.args, 'Fix session'])
    assert.equal(w.launch.children.at(-1)!.request.command, to)
    assert.deepEqual([delivery.mode, delivery.runner, delivery.retryOf, delivery.headSha], ['handoff', to, first.id, head101])
    assert.equal(await readFile(join(w.launch.children.at(-1)!.runDir, 'context.md'), 'utf8'), '# Invented handoff 5\n')
    const [was, is] = from === 'claude' ? ['Claude', 'Codex'] : ['Codex', 'Claude']
    assert.match(delivery.words!, new RegExp(`^Run ${first.id} on ${was} stopped .* so its work moved to ${is}\\. Started in a new session on ${is} with the handoff`))
    assert.match(messageOf(w), new RegExp(`Run ${first.id} of this same command on this PR, on ${was}, stopped .* and you take its work over`))
    assert.match(w.cache.getRun(first.id)!.note!, new RegExp(`; run ${second.id} took its work over on ${is}$`))
    const became = retries.of(first)
    assert.ok(became !== null && became !== 'deciding')
    assert.equal(became.id, delivery.id)
  })
}

test('the retry is the only one: when the other provider stops too, the work stays failed, and a run is never retried twice', async (t) => {
  const { w, world, retries } = await setup(t)
  const first = await stopBy(w, await start(w, w.fix()), claudeLimit)
  await retries.decide(first)
  await retries.decide(w.cache.getRun(first.id)!)
  assert.equal(world.delivered.length, 1)
  const second = await stopBy(w, w.cache.getRun(w.store.retryOfRun(first.id)!.runId!)!, codexLimit)
  assert.equal(noteKind(second.note), 'providerLimit')
  assert.equal(retries.takes(second), false)
  await retries.decide(second)
  assert.deepEqual([world.delivered.length, retries.of(second)], [1, null])
})

test('a failure that is not the provider\'s, and a review its provider stopped, are not retried', async (t) => {
  const { w, world, retries } = await setup(t)
  const failed = await stopBy(w, await start(w, w.fix()))
  assert.deepEqual([failed.status, retries.takes(failed), retries.of(failed)], ['failed', false, null])
  const review = await stopBy(w, await w.launcher.start({ repo: w.settings.current.repo, number: 101, command: 'review-pr', args: ['101'], label: 'Review', runner: 'claude' }), claudeLimit)
  assert.deepEqual([noteKind(review.note), retries.takes(review)], ['providerLimit', false])
  assert.equal(world.delivered.length, 0)
})

for (const [what, set, why] of [
  ['the PR moved on', (world) => { world.moved = '#101\'s head moved' }, /not retried on Codex: #101's head moved$/],
  ['the other provider cannot run', (world) => { world.problems = { codex: 'Codex is not signed in.' } }, /not retried on Codex: Codex is not signed in$/],
  ['the PR cannot be read', (world) => { world.refresh = false }, /not retried on Codex: #101 could not be read from GitHub$/],
] as [string, (world: { problems: ProviderProblems, moved: string | null, refresh: boolean }) => void, RegExp][]) {
  test(`when ${what}, nothing is started and the failed run says why`, async (t) => {
    const { w, world, retries } = await setup(t)
    const first = await stopBy(w, await start(w, w.fix()), claudeLimit)
    set(world)
    await retries.decide(first)
    assert.equal(world.delivered.length, 0)
    assert.equal(w.launch.children.length, 1)
    const { note, status } = w.cache.getRun(first.id)!
    assert.deepEqual([status, noteKind(note)], ['failed', 'providerLimit'])
    assert.match(note!, why)
    assert.equal(retries.of(w.cache.getRun(first.id)!), null)
  })
}

test('a retry carries the owner\'s answer and the special instructions of the run it takes over', async (t) => {
  const { w, retries } = await setup(t)
  const input = w.fix()
  const answer = { question: 'Keep which?', reply: 'Keep the first.', sessionKey: null }
  const extraInstructions = { source: 'relevancy' as const, text: 'Invented: leave the docs alone.' }
  const first = await stopBy(w, await start(w, { ...input, request: { ...input.request, args: [...input.request.args, '--extra-instructions'], extraInstructions, answer } }), claudeLimit)
  await retries.decide(first)
  const second = w.cache.getRun(w.store.retryOfRun(first.id)!.runId!)!
  assert.deepEqual([second.args, second.extraInstructions], [[...input.request.args, '--extra-instructions'], extraInstructions])
  assert.equal(await readFile(join(w.launch.children.at(-1)!.runDir, 'extra-instructions.txt'), 'utf8').then((text) => text.trim()), extraInstructions.text)
  assert.match(messageOf(w), /Keep the first\./)
})

test('a Fix CI started by hand, which has no delivery, and an Update session both move, each held to the head and base its PR had when it started', async (t) => {
  const pins: (string | null)[][] = []
  const { w, retries } = await setup(t, { moved: ({ headSha, base }) => { pins.push([headSha, base]); return null } })
  const ci = await stopBy(w, await w.launcher.start({ repo: w.settings.current.repo, number: 101, command: 'fix-ci', args: ['101'], label: 'Fix CI', runner: 'claude' }), claudeLimit)
  w.store.recordStart(ci, { headSha: head101, base: 'main', viewer: w.settings.current.viewer })
  await retries.decide(ci)
  const moved = w.cache.getRun(w.store.retryOfRun(ci.id)!.runId!)!
  assert.deepEqual([moved.command, moved.runner], ['fix-ci', 'codex'])
  w.launch.children.at(-1)!.exit(0)
  await w.launcher.settled(moved.id)
  const update = await stopBy(w, await start(w, w.resolve()), claudeLimit)
  await retries.decide(update)
  assert.equal(w.cache.getRun(w.store.retryOfRun(update.id)!.runId!)!.command, 'update-pr')
  assert.deepEqual(pins, [[head101, 'main'], [head101, 'main']])
})

test('a run with no delivery is not retried when what its PR was at the start is not on record, is another PR\'s, or was another viewer\'s', async (t) => {
  const { w, world, retries } = await setup(t)
  const { repo } = w.settings.current
  const stopped = async (): Promise<Run> => stopBy(w, await w.launcher.start({ repo, number: 101, command: 'fix-ci', args: ['101'], label: 'Fix CI', runner: 'claude' }), claudeLimit)
  const noteAfter = async (run: Run): Promise<string> => {
    await retries.decide(run)
    return w.cache.getRun(run.id)!.note!
  }
  assert.match(await noteAfter(await stopped()), /not retried on Codex: the head and base #101 had when it started are not on record$/)
  const other = await stopped()
  w.store.recordStart({ ...other, number: 102 }, { headSha: head101, base: 'main', viewer: w.settings.current.viewer })
  assert.match(await noteAfter(other), /are not on record$/)
  const theirs = await stopped()
  w.store.recordStart(theirs, { headSha: head101, base: 'main', viewer: 'sam-tran' })
  assert.match(await noteAfter(theirs), /not retried on Codex: the viewer is now /)
  assert.equal(world.delivered.length, 0)
})

test('nothing is started before the server is up, nor once it is stopping, and a run an earlier server left failed is not waited for', async (t) => {
  const { w, world, make } = await setup(t)
  const first = await stopBy(w, await start(w, w.fix()), claudeLimit)
  const early = make()
  const deciding = early.decide(first)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(world.delivered.length, 0)
  await early.close()
  await deciding
  assert.deepEqual([world.delivered.length, early.of(first)], [0, null])
  w.time.advance(60_000)
  assert.equal(make().of(first), null)
})
