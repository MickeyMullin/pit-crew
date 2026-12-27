// test/startpanel-server.test.ts
// what the Start panel reads and asks on a started server (section 13 of DESIGN.md, Builds, The Start panel): the choices each provider opens with, the prompt for another tool, and an estimate that is run once when asked for, kept, and shown again. No estimate here runs a real model, and everything named is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { StartProvider, StartView } from '../src/startpanel.ts'
import { ask } from './api-world.ts'
import { body, constraints, finish, leaveHandoff, page, plantKey, post, proveModel, questionResult, resultOf, startBuild, startBuilds } from './build-world.ts'
import type { BuildWorld } from './build-world.ts'
import { fixtureRunner, waitFor } from './helpers.ts'
import type { FakeRunner } from './helpers.ts'

const withPanel = async (options: Parameters<typeof startBuilds>[0], run: (world: BuildWorld) => Promise<void>): Promise<void> => {
  const world = await startBuilds(options)
  try {
    await run(world)
  } finally {
    await world.cleanup()
  }
}
const viewOf = async ({ server }: Pick<BuildWorld, 'server'>, id = 1001): Promise<StartView> => {
  const answer = await ask(server.port, 'GET', `/api/work/${id}/start`)
  assert.equal(answer.status, 200, answer.body)
  return body<StartView>(answer)
}
const of = (view: StartView, runner: StartProvider['runner']): StartProvider => view.providers.find((each) => each.runner === runner)!
const luna = { registry: [{ id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet' }, { id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus' }, { id: 'terra', runner: 'codex', provider: 'openai', model: 'gpt-6.1-terra' }, { id: 'luna', runner: 'codex', provider: 'openai', model: 'gpt-6-luna' }], slots: { build: 'terra' } }

test('the panel offers every registry model of each provider with the one the rules would run picked, and reading it writes nothing anywhere', () => withPanel({ task: { suggestedModel: 'small' } }, async (built) => {
  const calls = built.world.calls.length
  const view = await viewOf(built)
  assert.deepEqual([view.id, view.size, view.runner, view.estimate], [1001, 'small', 'claude', null])
  assert.deepEqual(view.providers.map((each) => [each.runner, each.label, each.problem]), [
    ['claude', 'Claude', null], ['codex', 'Codex', null], ['agy', 'Gemini', null],
    // the temp home has no Hermes profile, and the panel says why
    ['hermes', 'OpenRouter', 'Hermes is unavailable: the Hermes profile\'s .env, ~/.hermes/profiles/pitview/.env, does not set the OpenRouter credential'],
  ])
  // the size's model is offered though the registry has no entry for it
  assert.deepEqual([of(view, 'claude').models.map((model) => model.value), of(view, 'claude').pick], [['sonnet', 'opus', 'haiku'], { value: 'haiku', source: 'size', notice: null }])
  assert.match(of(view, 'codex').pick.notice!, /the registry has no Codex model of that size/)
  assert.ok(of(view, 'codex').models.some((model) => model.value === of(view, 'codex').pick.value))
  // a size names no model of theirs, so the first of the registry is picked and the notice says why
  for (const runner of ['agy', 'hermes'] as const) assert.deepEqual([of(view, runner).pick.value, of(view, runner).pick.source, /a size names no/.test(of(view, runner).pick.notice!)], [of(view, runner).models[0]!.value, 'registry', true])
  assert.deepEqual(built.world.calls.slice(calls).filter((call) => call.method !== 'GET'), [])
  assert.deepEqual([built.world.tasks.get(1001)!.claimedBy, built.launch.children.length, built.estimates.runs.length], [null, 0, 0])
}))

test('every model the panel offers is one the start takes, and the one picked is what runs', () => withPanel({ task: { suggestedModel: 'small' } }, async (built) => {
  const view = await viewOf(built)
  const build = await startBuild(built.server, { runner: 'claude', model: of(view, 'claude').pick.value })
  assert.deepEqual([build.model, build.modelSource], ['haiku', 'picked'])
}))

test('the panel opens on the provider of the build slot the owner set, and on the other when that one cannot run, whose reason it gives', async () => {
  await withPanel({ config: { models: luna } }, async (built) => assert.equal((await viewOf(built)).runner, 'codex'))
  await withPanel({ config: { models: luna }, runners: { codex: 'codex is signed out' } }, async (built) => {
    const view = await viewOf(built)
    assert.deepEqual([view.runner, of(view, 'codex').problem], ['claude', 'codex is signed out'])
  })
})

test('the panel opens on Gemini when the build slot names a model of it that can run, and else on the agent settings\' provider; a provider with no model in the registry is not offered, and an estimate picks nothing for one without sizes', async () => {
  const gemini = { registry: [...luna.registry, { id: 'gem-a', runner: 'agy', provider: 'google', model: 'gem-a-high' }, { id: 'gem-b', runner: 'agy', provider: 'google', model: 'gem-b-high' }], slots: { build: 'gem-b' } }
  const proven = async (built: BuildWorld): Promise<StartView> => {
    for (const model of ['gem-a-high', 'gem-b-high']) proveModel(built.home, 'agy', model)
    return viewOf(built)
  }
  await withPanel({ config: { models: gemini } }, async (built) => {
    const view = await proven(built)
    assert.deepEqual([view.runner, view.providers.map((each) => each.runner), of(view, 'agy').pick], ['agy', ['claude', 'codex', 'agy'], { value: 'gem-b', source: 'slot', notice: null }])
    const estimated = body<StartView>(await post(built.server, '/api/work/1001/estimate'))
    assert.deepEqual([of(estimated, 'agy').pick.value, of(estimated, 'agy').pick.source], ['gem-b', 'slot'])
    assert.match(of(estimated, 'agy').pick.notice!, /The estimate is large, and a size names no Gemini model/)
    assert.equal(of(estimated, 'claude').pick.source, 'estimate')
  })
  await withPanel({ config: { models: gemini }, runners: { agy: 'agy is not installed' } }, async (built) => {
    const view = await proven(built)
    assert.deepEqual([view.runner, of(view, 'agy').problem], ['claude', 'agy is not installed'])
  })
})

test('two OpenRouter entries with one model name and different providers are told apart: the panel picks the slot\'s, and starting it runs through that provider', async () => {
  const registry = [{ id: 'near', runner: 'hermes', provider: 'provider-a', model: 'maker/model-a' }, { id: 'far', runner: 'hermes', provider: 'provider-b', model: 'maker/model-a' }]
  await withPanel({ config: { models: { registry, slots: { build: 'far' } } } }, async (built) => {
    for (const provider of ['provider-a', 'provider-b']) proveModel(built.home, 'hermes', 'maker/model-a', provider)
    const { pick } = of(await viewOf(built), 'hermes')
    assert.deepEqual([pick.value, pick.source], ['far', 'slot'])
    await plantKey(built.home, 'sk-or-v1-PLANTEDinventedinventedinvented')
    const build = await startBuild(built.server, { runner: 'hermes', model: pick.value })
    assert.deepEqual([build.model, build.provider], ['maker/model-a', 'provider-b'])
  })
})

const fresh = { registry: [
  ...luna.registry,
  { id: 'gem-new', runner: 'agy', provider: 'google', model: 'gem-new-high' },
  { id: 'kimi-code', runner: 'hermes', provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code' },
  { id: 'near', runner: 'hermes', provider: 'provider-a', model: 'maker/model-a' },
  { id: 'far', runner: 'hermes', provider: 'provider-b', model: 'maker/model-a' },
], slots: { build: 'near' } }

test('a Gemini or OpenRouter model no build has finished on is not offered, picked, or started, though the build slot names it; the panel lists it as a trial', () => withPanel({ config: { models: fresh }, runners: { agy: 'agy is signed out' } }, async (built) => {
  await plantKey(built.home, 'sk-or-v1-PLANTEDinventedinventedinvented')
  const view = await viewOf(built)
  // Gemini has only an unproven model, so it is no provider here, and the slot's unproven one neither opens the panel nor is picked
  assert.deepEqual([view.runner, view.providers.map((each) => each.runner)], ['claude', ['claude', 'codex', 'hermes']])
  assert.deepEqual([of(view, 'hermes').models.map((model) => model.value), of(view, 'hermes').pick], [['kimi-code'], { value: 'kimi-code', source: 'registry', notice: 'The build slot names near, and no build on it has finished yet.' }])
  assert.deepEqual(view.trials.map(({ runner, label, value, model }) => [runner, label, value, model]), [
    ['agy', 'Gemini', 'gem-new', 'gem-new (gem-new-high)'], ['hermes', 'OpenRouter', 'near', 'near (maker/model-a)'], ['hermes', 'OpenRouter', 'far', 'far (maker/model-a)'],
  ])
  assert.equal(view.trials[0]!.problem, 'agy is signed out')
  // the start holds to it too, whatever a page read before
  const refused = await post(built.server, '/api/work/1001/start', { runner: 'hermes', model: 'near' })
  assert.deepEqual([refused.status, /no build on near has finished yet, so only a trial build can be started on it\. Nothing was started/.test(refused.body)], [422, true])
  for (const sent of [{ runner: 'hermes', trial: true }, { runner: 'hermes', model: 'near', trial: 'yes' }]) assert.equal((await post(built.server, '/api/work/1001/start', sent)).status, 400)
  assert.deepEqual([built.launch.children.length, built.world.tasks.get(1001)!.claims.length], [0, 0])
  // left to the rules, it runs the proven one
  assert.equal((await startBuild(built.server, { runner: 'hermes' })).model, 'moonshotai/kimi-k2.7-code')
}))

test('a runner with only unproven models is refused when the model is left to the rules', () => withPanel({ config: { models: fresh } }, async (built) => {
  const refused = await post(built.server, '/api/work/1001/start', { runner: 'agy' })
  assert.deepEqual([refused.status, /no build on a Gemini model of the registry has finished yet/.test(refused.body)], [422, true])
  assert.equal(built.world.tasks.get(1001)!.claims.length, 0)
}))

test('a trial build that finishes has its model offered from then on, on the provider it ran through alone, and after a restart; one that only asks a question proves nothing until its answer finishes', () => withPanel({ config: { models: fresh } }, async (built) => {
  await plantKey(built.home, 'sk-or-v1-PLANTEDinventedinventedinvented')
  const offered = async (): Promise<(string | null)[]> => of(await viewOf(built), 'hermes').models.map((model) => model.value)
  const trial = await startBuild(built.server, { runner: 'hermes', model: 'far', trial: true })
  assert.deepEqual([trial.model, trial.provider, trial.modelSource, /^A trial build/.test(trial.modelNotice!)], ['maker/model-a', 'provider-b', 'picked', true])
  assert.deepEqual(await offered(), ['kimi-code'])
  await finish(built, trial.id, questionResult('An invented question?'))
  assert.deepEqual(await offered(), ['kimi-code'])
  const next = body<{ id: number }>(await post(built.server, `/api/builds/${trial.id}/answer`, { answer: 'Go on.' }))
  assert.equal((await finish(built, next.id, resultOf({ handoff: await leaveHandoff(built.home, next.id) }))).status, 'done')
  assert.deepEqual(await offered(), ['kimi-code', 'far'])
  const view = await viewOf(built)
  assert.deepEqual(view.trials.map((each) => each.value), ['gem-new', 'near'])
  await built.server.close()
  await built.restart()
  await built.server.work?.refresh()
  assert.deepEqual(await offered(), ['kimi-code', 'far'])
}))

test('a trial whose PR GitHub could not show is done on its own word, which does not have its model offered', async () => {
  const github = fixtureRunner()
  let down = false
  const runner: FakeRunner = { ...github, runner: async (...asked) => down ? { code: 1, stdout: '', stderr: 'offline' } : github.runner(...asked) }
  await withPanel({ config: { models: fresh }, runner }, async (built) => {
    const trial = await startBuild(built.server, { runner: 'agy', model: 'gem-new', trial: true })
    down = true
    const done = await finish(built, trial.id, resultOf({ handoff: await leaveHandoff(built.home, trial.id) }))
    assert.deepEqual([done.status, done.pr], ['done', 103])
    assert.ok((await viewOf(built)).trials.some((each) => each.value === 'gem-new'))
  })
})

test('a build that failed, was stopped, or whose PR was never seen on GitHub proves nothing of its model', () => withPanel({ config: { models: fresh } }, async (built) => {
  for (const status of ['failed', 'stopped', 'needsInput', 'answered', 'running']) proveModel(built.home, 'agy', 'gem-new-high', null, { status })
  proveModel(built.home, 'agy', 'gem-new-high', null, { seen: 0 })
  assert.ok((await viewOf(built)).trials.some((each) => each.value === 'gem-new'))
  proveModel(built.home, 'agy', 'gem-new-high')
  const view = await viewOf(built)
  assert.deepEqual([of(view, 'agy').models.map((model) => model.value), view.trials.some((each) => each.value === 'gem-new')], [['gem-new'], false])
}))

test('the prompt says how to claim the task, names a branch that finds its way back, and carries the brief', () => withPanel({ task: { externalTicket: { system: 'jira', key: 'INV-7', url: null } } }, async (built) => {
  const { prompt } = await viewOf(built)
  for (const part of ['http://dispatch.example.test:4200/api/tasks/1001/claim', '/api/tasks/1001/release', '/api/tasks/1001/notes', 'An answer of 409', '$DISPATCH_TOKEN', '~/clone', '`feat/fuzzy-customer-search-dispatch-1001`', 'Nothing has been claimed', 'one draft pull request', 'Match customer names that are nearly right.', '- [ ] A near miss is found', 'INV-7', constraints]) assert.ok(prompt.includes(part), `${part} is not in\n${prompt}`)
  // nothing of this machine's home or Pit View's own claim name
  assert.ok(!prompt.includes(built.home))
  assert.doesNotMatch(prompt, /"actor":"pit-view"/)
}))

test('an estimate runs one low-cost model once, picks the model on both providers, and is still there on the next read and after a restart', () => withPanel({ config: { models: luna } }, async (built) => {
  built.estimates.answer = async () => ({ code: 0, stdout: 'large: it touches every invented part\n', stderr: '' })
  const answer = await post(built.server, '/api/work/1001/estimate')
  assert.equal(answer.status, 200, answer.body)
  assert.deepEqual(built.estimates.runs.map((run) => run.runner), ['claude'])
  assert.ok(built.estimates.runs[0]!.args.at(-1)!.includes('Match customer names that are nearly right.'))
  const view = body<StartView>(answer)
  assert.deepEqual([view.estimate!.size, view.estimate!.reason, view.estimate!.model, view.estimate!.changed], ['large', 'it touches every invented part', 'haiku', false])
  assert.deepEqual(of(view, 'claude').pick, { value: 'opus', source: 'estimate', notice: null })
  // Codex has no model of that size in this registry, so the rules' own stays and the panel says why
  assert.deepEqual([of(view, 'codex').pick.value, of(view, 'codex').pick.source], ['terra', 'slot'])
  assert.match(of(view, 'codex').pick.notice!, /no Codex model of the estimated size \(large: sol\)/)
  assert.deepEqual(await viewOf(built), view)
  await built.server.close()
  await built.restart()
  await built.server.work?.refresh()
  assert.deepEqual((await viewOf(built)).estimate, view.estimate)
  // nothing was claimed or started for it, and reading it ran nothing more
  assert.deepEqual([built.world.tasks.get(1001)!.claimedBy, built.launch.children.length, built.estimates.runs.length], [null, 0, 1])
}))

test('an estimate says when the task has changed since, still picks its model, and a new one takes its place; ticking the checklist is no change', () => withPanel({}, async (built) => {
  await post(built.server, '/api/work/1001/estimate')
  const task = built.world.tasks.get(1001)!
  task.checklist[0]!.checked = true
  assert.equal((await viewOf(built)).estimate!.changed, false)
  task.body = 'Match every invented name, however wrong.'
  const stale = await viewOf(built)
  assert.deepEqual([stale.estimate!.changed, of(stale, 'claude').pick.source], [true, 'estimate'])
  built.estimates.answer = async () => ({ code: 0, stdout: 'medium: two files\n', stderr: '' })
  const fresh = body<StartView>(await post(built.server, '/api/work/1001/estimate'))
  assert.deepEqual([fresh.estimate!.size, fresh.estimate!.changed, of(fresh, 'claude').pick.value], ['medium', false, 'sonnet'])
}))

test('a task edited while its estimate runs shows the estimate as made before the change', () => withPanel({}, async (built) => {
  built.estimates.answer = async () => {
    built.world.tasks.get(1001)!.body = 'Rewritten meanwhile.'
    return { code: 0, stdout: 'small: one file\n', stderr: '' }
  }
  assert.equal(body<StartView>(await post(built.server, '/api/work/1001/estimate')).estimate!.changed, true)
}))

test('two estimates of one item at once are one run, and Luna is asked while Claude cannot run', () => withPanel({ runners: { claude: 'claude is signed out' } }, async (built) => {
  let answer: () => void = () => {}
  const gate = new Promise<void>((resolve) => { answer = resolve })
  built.estimates.answer = async () => {
    await gate
    return { code: 0, stdout: 'small: one file\n', stderr: '' }
  }
  const both = [post(built.server, '/api/work/1001/estimate'), post(built.server, '/api/work/1001/estimate')]
  await waitFor(() => built.estimates.runs.length === 1)
  // the second has arrived too, once a later request has been answered
  await viewOf(built)
  answer()
  assert.deepEqual((await Promise.all(both)).map((each) => [each.status, body<StartView>(each).estimate!.model]), [[200, 'gpt-6-luna'], [200, 'gpt-6-luna']])
  assert.deepEqual(built.estimates.runs.map((run) => run.runner), ['codex'])
}))

test('an estimate that fails or names no size keeps the earlier one and says why; with neither provider, no task, or no page token nothing runs', async () => {
  await withPanel({}, async (built) => {
    await post(built.server, '/api/work/1001/estimate')
    for (const [result, why] of [[{ code: 1, stdout: '', stderr: 'usage limit reached' }, /ended with exit 1: usage limit reached\. Nothing was estimated/], [{ code: 0, stdout: 'Hard to say', stderr: '' }, /answered without naming a size/]] as const) {
      built.estimates.answer = async () => result
      const answer = await post(built.server, '/api/work/1001/estimate')
      assert.equal(answer.status, 502)
      assert.match(answer.body, why)
    }
    assert.equal((await viewOf(built)).estimate!.size, 'large')
    const runs = built.estimates.runs.length
    assert.equal((await post(built.server, '/api/work/4242/estimate')).status, 404)
    assert.equal((await ask(built.server.port, 'GET', '/api/work/4242/start')).status, 404)
    assert.equal((await ask(built.server.port, 'POST', '/api/work/1001/estimate', { Origin: built.server.url })).status, 403)
    built.world.down = true
    const unread = await ask(built.server.port, 'GET', '/api/work/1001/start', page(built.server))
    assert.equal(unread.status, 502)
    assert.doesNotMatch(unread.body, /Nothing was/)
    assert.match((await post(built.server, '/api/work/1001/estimate')).body, /Nothing was estimated/)
    assert.equal(built.estimates.runs.length, runs)
  })
  await withPanel({ runners: { claude: 'claude is signed out', codex: 'codex is not installed' } }, async (built) => {
    const answer = await post(built.server, '/api/work/1001/estimate')
    assert.equal(answer.status, 409)
    assert.match(answer.body, /claude is signed out; codex is not installed\. Nothing was estimated/)
    assert.equal(built.estimates.runs.length, 0)
  })
})

test('a server that closes ends the estimate on its way and keeps nothing of it', () => withPanel({}, async (built) => {
  let ended = false
  built.estimates.answer = (_runner, signal) => new Promise((resolve) => {
    signal!.addEventListener('abort', () => {
      ended = true
      resolve({ code: 0, stdout: 'epic: too late\n', stderr: '' })
    })
  })
  const asked = post(built.server, '/api/work/1001/estimate').catch(() => null)
  await waitFor(() => built.estimates.runs.length === 1)
  await built.server.close()
  await asked
  assert.equal(ended, true)
  await built.restart()
  await built.server.work?.refresh()
  assert.equal((await viewOf(built)).estimate, null)
}))
