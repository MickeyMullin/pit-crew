// test/slot-starts.test.ts
// manual starts read their slots (section 8 of DESIGN.md, Launching runs, Model): a single-runner review, re-review, or self-review takes the review pair's primary and a stack review the stack slot, a per-run override beats the slot, the agent settings are the fallback, a slot that names nothing usable falls back and says so, and each start records the model it used and where the choice came from. Every test goes through the real start route, POST /api/prs/<n>/runs, over the fake runner spawn
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Run } from '../src/cache.ts'
import type { Config } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { StartOption } from '../src/launcher.ts'
import type { ModelRole, RecordedRole } from '../src/models.ts'
import type { View } from '../src/poller.ts'
import type { RunnerAvailability } from '../src/runners.ts'
import { startServer } from '../src/server.ts'
import type { PitServer } from '../src/server.ts'
import { scenario } from './fixtures/scenario.ts'
import { startConfirmModel } from '../public/drawerview.ts'
import type { AgentCell } from '../public/agent.ts'
import { conductorCall, fakeLaunch, fakeTime, fixtureRunner, tempDir } from './helpers.ts'
import type { FakeChild, FakeLaunch } from './helpers.ts'

type Harness = { server: PitServer, launch: FakeLaunch, home: string, base: string, cleanup: () => Promise<void> }

// an invented key, planted in the Hermes profile's .env when a test wants Hermes available
const plantedKey = 'sk-or-v1-PLANTEDslotslotslotslotslotslot42aa'

const setup = async (config: Partial<Config>, { hermesKey = false, runners }: { hermesKey?: boolean, runners?: RunnerAvailability } = {}): Promise<Harness> => {
  const { dir: home, cleanup: removeHome } = await tempDir()
  if (hermesKey) {
    await mkdir(join(home, '.hermes', 'profiles', 'pitview'), { recursive: true })
    await writeFile(join(home, '.hermes', 'profiles', 'pitview', '.env'), `OPENROUTER_API_KEY=${plantedKey}\n`, { mode: 0o600 })
  }
  const configPath = join(home, '.config', 'pit-view', 'config.json')
  await mkdir(join(configPath, '..'), { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', maxConcurrentReviews: 9, ...config }), 'utf8')
  const time = fakeTime()
  const launch = fakeLaunch()
  const server = await startServer({
    home, port: 0, runner: fixtureRunner().runner, clock: time.clock, timers: time.timers, timeZone: scenario.timeZone, configPath,
    cachePath: join(home, '.local', 'state', 'pit-view', 'cache.sqlite'), stateDir: join(home, '.local', 'state', 'pit-view'), publicDir: join(home, 'public'),
    launch: { ...launch.deps, ...(runners === undefined ? {} : { runners: async () => runners }) }, log: () => {}, pageSize: scenario.pageSize,
  })
  const response = await fetch(`${server.url}/api/refresh`, { method: 'POST' })
  assert.equal(response.status, 200)
  await server.poller.idle()
  return { server, launch, home, base: server.url, cleanup: async () => { await server.close(); await removeHome() } }
}

const start = async (h: Harness, number: number, body: Record<string, unknown>): Promise<{ status: number, body: Record<string, unknown> }> => {
  const response = await fetch(`${h.base}/api/prs/${number}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pit-View-Token': h.server.token },
    body: JSON.stringify({ repo: scenario.repo, ...body }),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

// the model flag the child was given: Claude's and Hermes's --model, Codex's -m, or null when Codex runs its own default
const modelArg = (request: { command: string, args: readonly string[] }): string | null => {
  const { args } = request
  const at = request.command === 'codex' ? args.indexOf('-m') : args.indexOf('--model')
  return at < 0 ? null : args[at + 1] ?? null
}

const requestModels = async (h: Harness, id: number): Promise<{ roles: ModelRole[] }> =>
  JSON.parse(await readFile(join(h.home, '.local', 'state', 'pit-view', 'runs', String(id), 'request.json'), 'utf8')).models as { roles: ModelRole[] }

// what the run row, request.json, and the command line say a start used
const started = async (h: Harness, answer: { status: number, body: Record<string, unknown> }): Promise<{ runner: string, command: string, model: string | null, args: readonly string[], role: ModelRole, file: ModelRole }> => {
  assert.equal(answer.status, 200, String(answer.body.error))
  const id = Number(answer.body.id)
  const child = h.launch.children.at(-1) as FakeChild
  const role = h.server.cache.getRun(id)?.models?.roles[0] as ModelRole
  const file = (await requestModels(h, id)).roles[0] as ModelRole
  // a review in tandem's process is the conductor: what its first reviewer runs on is in its plan
  const first = conductorCall(child.request)?.plan.reviewers[0]?.first
  const request = first ?? child.request
  return { runner: String(answer.body.runner), command: request.command, model: modelArg(request), args: h.server.cache.getRun(id)?.args ?? [], role, file }
}

const rowOf = async (h: Harness, number: number): Promise<OpenRow | undefined> => {
  const view = await (await fetch(`${h.base}/api/view`)).json() as View
  return [...view.mine.groups, ...view.others.groups].flatMap((group) => group.rows as OpenRow[]).find((row) => row.number === number)
}

const optionOf = async (h: Harness, number: number, kind: StartOption['kind']): Promise<StartOption | undefined> =>
  (await rowOf(h, number))?.agent?.starts.find((option) => option.kind === kind)

test('a single-runner review, re-review, and self-review take the review pair\'s primary and a stack review the stack slot, and each records the model and that it came from the slot', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-terra'], stack: 'gpt-6.1-sol' } } })
  try {
    // the drawer sends the runner its confirmation opened with, which is the slot's
    for (const [number, label] of [[113, 'Review'], [106, 'Re-review'], [101, 'Self-review']] as const) {
      const run = await started(h, await start(h, number, { kind: 'default', runner: 'claude' }))
      assert.deepEqual([run.command, run.model], ['claude', 'opus'], label)
      assert.deepEqual([run.role.id, run.role.runner, run.role.model, run.role.choice, run.role.notice], ['opus', 'claude', 'opus', 'slot', null], label)
      assert.deepEqual([run.file.id, run.file.choice, run.file.notice], ['opus', 'slot', null], label)
    }
    // a stack review with no runner named runs where its slot is, under Codex
    const stack = await started(h, await start(h, 111, { kind: 'stack' }))
    assert.deepEqual([stack.runner, stack.command, stack.model], ['codex', 'codex', 'gpt-6.1-sol'])
    assert.deepEqual([stack.role.id, stack.role.choice, stack.file.choice], ['gpt-6.1-sol', 'slot', 'slot'])
  } finally {
    await h.cleanup()
  }
})

test('the runner chosen on the confirmation is a per-run override that beats the slot, and so is a model the start names, which must be a registry entry of that runner', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku', codexModel: 'gpt-6.1-sol' }, models: { slots: { review: ['opus', 'gpt-6.1-terra'] } } })
  try {
    const codex = await started(h, await start(h, 113, { kind: 'default', runner: 'codex' }))
    assert.deepEqual([codex.runner, codex.command, codex.model, codex.role.choice], ['codex', 'codex', 'gpt-6.1-sol', 'override'])
    const named = await started(h, await start(h, 106, { kind: 'default', runner: 'claude', model: 'sonnet' }))
    assert.deepEqual([named.command, named.model, named.role.id, named.role.choice], ['claude', 'sonnet', 'sonnet', 'override'])
    const before = h.launch.children.length
    // a model of another runner, an id the registry lacks, and a model with no runner never pick a runner
    for (const body of [{ runner: 'codex', model: 'opus' }, { runner: 'claude', model: 'ghost' }, { model: 'opus' }]) {
      const refused = await start(h, 116, { kind: 'default', ...body })
      assert.equal(refused.status, 400, JSON.stringify(body))
    }
    assert.equal(h.launch.children.length, before)
  } finally {
    await h.cleanup()
  }
})

test('a slot start that waits in the review queue keeps the model it was confirmed with, and runs on it once its turn comes', async () => {
  const h = await setup({ maxConcurrentReviews: 1, agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-terra'] } } })
  try {
    assert.equal((await start(h, 113, { kind: 'default', runner: 'claude' })).body.status, 'running')
    const waiting = await start(h, 106, { kind: 'default', runner: 'claude' })
    assert.equal(waiting.body.status, 'queued')
    // the first run ends with no result, which frees its place under the cap
    h.launch.children[0]!.exit(1)
    for (let tries = 0; tries < 400 && h.launch.children.length < 2; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    const child = h.launch.children[1] as FakeChild
    assert.deepEqual([child.request.command, modelArg(child.request)], ['claude', 'opus'])
    const id = Number(waiting.body.id)
    for (let tries = 0; tries < 400 && h.server.cache.getRun(id)?.models === null; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    const role = h.server.cache.getRun(id)?.models?.roles[0]
    assert.deepEqual([role?.id, role?.choice], ['opus', 'slot'])
  } finally {
    await h.cleanup()
  }
})

test('a config with only the old settings starts exactly as before, each slot start recorded as the fallback or, for the other runner, an override', async () => {
  const h = await setup({ agent: { runner: 'codex', claudeModel: 'opus', codexModel: 'gpt-6.1-terra' } })
  try {
    const plain = await started(h, await start(h, 113, { kind: 'default' }))
    assert.deepEqual([plain.runner, plain.command, plain.model, plain.role.choice, plain.role.notice], ['codex', 'codex', 'gpt-6.1-terra', 'fallback', null])
    const echoed = await started(h, await start(h, 111, { kind: 'stack', runner: 'codex' }))
    assert.deepEqual([echoed.command, echoed.model, echoed.role.choice], ['codex', 'gpt-6.1-terra', 'fallback'])
    const other = await started(h, await start(h, 106, { kind: 'default', runner: 'claude' }))
    assert.deepEqual([other.command, other.model, other.role.choice], ['claude', 'opus', 'override'])
  } finally {
    await h.cleanup()
  }
})

test('a slot whose model is unavailable falls back to the agent settings and the run says why: an id the registry lacks, a single id where a pair belongs, and a Hermes model while Hermes has no key', async () => {
  const cases: [Config['models'], number, 'default' | 'stack', RegExp][] = [
    [{ slots: { review: ['ghost', 'gpt-6.1-terra'] } }, 113, 'default', /^The review slot names ghost, which is not in the model registry, so a start does not use it\.$/],
    [{ slots: { review: 'opus' } }, 113, 'default', /^The review slot holds one model where it takes a pair, primary and secondary, so a start does not use it\.$/],
    [{ slots: { stack: 'kimi-code' } }, 111, 'stack', /^The stack review slot names kimi-code, a Hermes model, while Hermes is unavailable \(the Hermes profile's \.env, ~\/\.hermes\/profiles\/pitview\/\.env, does not set the OpenRouter credential\), so a start does not use it\.$/],
  ]
  for (const [models, number, kind, notice] of cases) {
    const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models })
    try {
      const run = await started(h, await start(h, number, { kind, runner: 'claude' }))
      assert.deepEqual([run.command, run.model, run.role.choice], ['claude', 'haiku', 'fallback'], String(notice))
      assert.match(run.role.notice ?? '', notice)
      assert.match(run.file.notice ?? '', notice)
      // the start's own option said so before the click
      assert.match((await optionOf(h, number === 113 ? 106 : 110, kind))?.choice?.notice ?? '', notice)
    } finally {
      await h.cleanup()
    }
  }
})

test('a slot of the wrong shape in a hand-edited config falls back to the agent settings and says the slot cannot be read, on the run, on its option, and in GET /api/models, as for an id the registry lacks', async () => {
  const cases: [unknown, number, 'default' | 'stack' | 'tandem', 'review' | 'stack' | 'sweep', RegExp][] = [
    [{ slots: { stack: 5 } }, 111, 'stack', 'stack', /^The stack review slot cannot be read: it holds a number where it takes one model id, so a start does not use it\.$/],
    [{ slots: { stack: { apiKey: 'example-secret' } } }, 111, 'stack', 'stack', /^The stack review slot cannot be read: it holds an object where it takes one model id, so a start does not use it\.$/],
    [{ slots: { review: ['opus'] } }, 113, 'default', 'review', /^The review slot cannot be read: it holds a list of 1 where it takes a pair, primary and secondary, so a start does not use it\.$/],
    [{ slots: { review: ['opus', 7] } }, 113, 'tandem', 'review', /^The review slot cannot be read: it holds a pair that is not two model ids of at most 200 characters, so a start does not use it\.$/],
    [{ slots: ['opus'] }, 113, 'default', 'review', /^The review slot cannot be read: the slots setting holds a list where it takes an object, so a start does not use it\.$/],
    [{ slots: { sweep: null } }, 0, 'default', 'sweep', /^The Dependabot sweep slot cannot be read: it holds null where it takes one model id, so a start does not use it\.$/],
  ]
  for (const [models, number, kind, slot, notice] of cases) {
    const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: models as Config['models'] })
    try {
      const view = await (await fetch(`${h.base}/api/models`)).json() as { starts: Record<string, { source: string, notice: string | null }> }
      assert.match(view.starts[slot]?.notice ?? '', notice, String(notice))
      assert.equal(view.starts[slot]?.source, 'fallback', String(notice))
      assert.doesNotMatch(JSON.stringify(view), /example-secret/)
      if (slot === 'sweep') continue
      const run = await started(h, await start(h, number, { kind, runner: 'claude' }))
      assert.deepEqual([run.command, run.model, run.role.choice], ['claude', 'haiku', 'fallback'], String(notice))
      assert.match(run.role.notice ?? '', notice)
      assert.match(run.file.notice ?? '', notice)
      assert.match((await optionOf(h, number === 113 ? 106 : 110, kind))?.choice?.notice ?? '', notice)
    } finally {
      await h.cleanup()
    }
  }
})

test('a Hermes slot starts a hermes run with the start\'s own flags while the profile holds a key, and a start that still asks for hermes once the key is gone is refused rather than switched to another runner', async () => {
  const ready = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { stack: 'kimi-code' } } }, { hermesKey: true })
  try {
    const option = await optionOf(ready, 111, 'stack')
    assert.equal(option?.choice?.runner, 'hermes')
    assert.ok(option?.runners.includes('hermes'))
    // a stack review on Hermes stops to offer its post as one on any runner does, and takes no --no-post
    assert.equal(option?.choice?.byRunner.hermes?.posts.kind, 'offer')
    assert.deepEqual(option?.choice?.byRunner.hermes?.args, ['111'])
    const run = await started(ready, await start(ready, 111, { kind: 'stack', runner: 'hermes' }))
    assert.deepEqual([run.runner, run.command, run.model, run.role.id, run.role.choice], ['hermes', 'hermes', 'moonshotai/kimi-k2.7-code', 'kimi-code', 'slot'])
    assert.equal(run.args.includes('--no-post'), false)
  } finally {
    await ready.cleanup()
  }
  const gone = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { stack: 'kimi-code' } } })
  try {
    const refused = await start(gone, 111, { kind: 'stack', runner: 'hermes' })
    assert.equal(refused.status, 400)
    assert.match(String(refused.body.error), /Hermes is unavailable: the Hermes profile's \.env, ~\/\.hermes\/profiles\/pitview\/\.env, does not set the OpenRouter credential/)
    assert.equal(gone.launch.children.length, 0)
  } finally {
    await gone.cleanup()
  }
})

test('a Dependabot review, a relevancy check, and a fix session read no slot: they keep the agent settings and record no source', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-sol'], stack: 'opus', sweep: 'opus' } } })
  try {
    for (const [number, kind] of [[114, 'default'], [104, 'relevancy'], [101, 'fix']] as const) {
      const run = await started(h, await start(h, number, { kind }))
      assert.deepEqual([run.command, run.model], ['claude', 'haiku'], kind)
      assert.equal(run.role.choice, undefined, kind)
      assert.equal(run.file.choice, undefined, kind)
      assert.equal((await optionOf(h, number, kind)) === undefined || (await optionOf(h, number, kind))?.choice === undefined, true, kind)
    }
  } finally {
    await h.cleanup()
  }
})

test('each slot start\'s option names, for every runner the confirmation offers, the model it would start with and where it comes from', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-terra'] } } })
  try {
    const review = await optionOf(h, 113, 'default')
    assert.equal(review?.choice?.runner, 'claude')
    assert.equal(review?.choice?.byRunner.claude?.text, 'Opus (Claude Code), from the review slot')
    assert.equal(review?.choice?.byRunner.claude?.source, 'slot')
    assert.equal(review?.choice?.byRunner.codex?.text, 'Codex default (Codex), a per-run override')
    assert.equal(review?.choice?.notice, null)
    const stack = await optionOf(h, 111, 'stack')
    assert.equal(stack?.choice?.byRunner.claude?.text, 'Haiku (Claude Code), the fallback in the agent settings')
    assert.equal(stack?.choice?.byRunner.claude?.source, 'fallback')
  } finally {
    await h.cleanup()
  }
})

test('GET /api/models says whether Hermes models can be chosen and why not, and what a review and a stack review start would use', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['kimi-code', 'gpt-6.1-terra'] } } })
  try {
    const view = await (await fetch(`${h.base}/api/models`)).json() as Record<string, unknown>
    assert.deepEqual(view.hermes, { available: false, reason: 'the Hermes profile\'s .env, ~/.hermes/profiles/pitview/.env, does not set the OpenRouter credential' })
    const starts = view.starts as Record<string, { text: string, source: string, notice: string | null }>
    assert.equal(starts.review?.text, 'Haiku (Claude Code), the fallback in the agent settings')
    assert.match(starts.review?.notice ?? '', /^The review slot names kimi-code, a Hermes model, while Hermes is unavailable \(/)
    assert.deepEqual(starts.stack, { text: 'Haiku (Claude Code), the fallback in the agent settings', source: 'fallback', notice: null })
  } finally {
    await h.cleanup()
  }
  const ready = await setup({ models: { slots: { review: ['kimi-code', 'gpt-6.1-terra'] } } }, { hermesKey: true })
  try {
    const view = await (await fetch(`${ready.base}/api/models`)).json() as Record<string, unknown>
    assert.deepEqual(view.hermes, { available: true, reason: null })
    assert.equal((view.starts as Record<string, { text: string }>).review?.text, 'kimi-code (Hermes), from the review slot')
    assert.doesNotMatch(JSON.stringify(view), new RegExp(plantedKey))
  } finally {
    await ready.cleanup()
  }
})

// every role a start recorded on its row and in request.json
const rolesOf = async (h: Harness, answer: { status: number, body: Record<string, unknown> }): Promise<{ row: RecordedRole[], file: ModelRole[] }> => {
  assert.equal(answer.status, 200, String(answer.body.error))
  const id = Number(answer.body.id)
  return { row: h.server.cache.getRun(id)?.models?.roles ?? [], file: (await requestModels(h, id)).roles }
}

// the second reviewer and the consolidator a tandem start records, each from its slot
const secondReviewer = { role: 'reviewer', id: 'gpt-6.1-sol', runner: 'codex', provider: 'openai', model: 'gpt-6.1-sol', fallback: false, slot: 2, attempt: 1 }
const consolidator = { role: 'consolidator', id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet', fallback: false, slot: null, attempt: 1 }

test('a review, re-review, and self-review in tandem start their first reviewer on the review pair\'s primary and their second on its secondary, consolidate on the consolidator slot, and record all three roles, each with where it came from', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-sol'] } } })
  try {
    for (const [number, label] of [[113, 'Review'], [106, 'Re-review'], [101, 'Self-review']] as const) {
      const answer = await start(h, number, { kind: 'tandem' })
      const run = await started(h, answer)
      assert.deepEqual([run.command, run.model, run.args.includes('--tandem')], ['claude', 'opus', true], label)
      const { row, file } = await rolesOf(h, answer)
      for (const roles of [row.map(({ outcome: _, ...role }) => role), file]) {
        assert.deepEqual(roles, [
          { role: 'reviewer', id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus', fallback: false, slot: 1, attempt: 1, choice: 'slot', notice: null },
          secondReviewer,
          consolidator,
        ], label)
      }
      // the conductor's plan runs the same three
      const plan = conductorCall((h.launch.children.at(-1) as FakeChild).request)?.plan
      assert.deepEqual([plan?.reviewers.map((reviewer) => [reviewer.first.command, modelArg(reviewer.first)]), plan?.consolidator.command], [[['claude', 'opus'], ['codex', 'gpt-6.1-sol']], 'claude'], label)
    }
    // the confirmation said the same before the click
    const option = await optionOf(h, 116, 'tandem')
    assert.equal(option?.choice?.byRunner.claude?.text, 'Opus (Claude Code), from the review slot')
    const { picks: secondPicks, ...offer } = option?.choice?.secondary ?? { picks: [] }
    assert.deepEqual(offer, { text: 'gpt-6.1-sol (Codex), from the review slot · Consolidator: Sonnet (Claude Code), from the consolidator slot', notice: null, id: 'gpt-6.1-sol', runner: 'codex', consolidator: 'Sonnet (Claude Code), from the consolidator slot' })
    // the Secondary reviewer picker offers every registry model, the slot's own secondary as from the slot
    assert.deepEqual(secondPicks.map((pick) => pick.id), option?.choice?.picks.map((pick) => pick.id))
    assert.equal(secondPicks.find((pick) => pick.id === 'gpt-6.1-sol')?.text, 'gpt-6.1-sol (Codex), from the review slot')
    assert.equal(secondPicks.find((pick) => pick.id === 'opus')?.text, 'Opus (Claude Code), a per-run override')
  } finally {
    await h.cleanup()
  }
})

test('a tandem\'s first reviewer runs on whatever runner the review pair\'s primary names, Codex included, and a pair that names nothing usable falls back to the agent settings and says why', async () => {
  const cases: [Config['models'], [string, string | null, string], RegExp | null][] = [
    [{ slots: { review: ['gpt-6.1-sol', 'gpt-6.1-terra'] } }, ['codex', 'gpt-6.1-sol', 'slot'], null],
    [{ slots: { review: ['ghost', 'gpt-6.1-terra'] } }, ['claude', 'haiku', 'fallback'], /^The review slot names ghost, which is not in the model registry, so a start does not use it\.$/],
  ]
  for (const [models, [command, model, choice], notice] of cases) {
    const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models })
    try {
      const answer = await start(h, 113, { kind: 'tandem' })
      const run = await started(h, answer)
      assert.deepEqual([run.command, run.model, run.role.role, run.role.slot, run.role.choice], [command, model, 'reviewer', 1, choice], String(notice))
      if (notice === null) assert.equal(run.role.notice, null)
      else assert.match(run.role.notice ?? '', notice)
      const { file } = await rolesOf(h, answer)
      assert.deepEqual(file.slice(1).map((role) => [role.role, role.slot, role.runner, role.model]), [['reviewer', 2, 'codex', 'gpt-6.1-terra'], ['consolidator', null, 'claude', 'sonnet']], String(notice))
    } finally {
      await h.cleanup()
    }
  }
})

test('a model picked on a tandem\'s confirmation is a per-run override of its first reviewer, on any runner; an explicit pick of the slot\'s own model is recorded as from the slot, as intended, since the run did use the slot\'s model', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-terra'] } } })
  try {
    const picked = await started(h, await start(h, 113, { kind: 'tandem', runner: 'claude', model: 'sonnet' }))
    assert.deepEqual([picked.model, picked.role.id, picked.role.choice], ['sonnet', 'sonnet', 'override'])
    // intended: the owner picked the slot's own model, so the run used the slot's model and records it as from the slot, not as a per-run override
    const same = await started(h, await start(h, 106, { kind: 'tandem', runner: 'claude', model: 'opus' }))
    assert.deepEqual([same.model, same.role.choice], ['opus', 'slot'])
    const codex = await started(h, await start(h, 101, { kind: 'tandem', runner: 'codex', model: 'gpt-6.1-sol' }))
    assert.deepEqual([codex.runner, codex.command, codex.model, codex.role.runner, codex.role.choice], ['claude', 'codex', 'gpt-6.1-sol', 'codex', 'override'])
    const before = h.launch.children.length
    // a model of another runner and an id the registry lacks never start
    for (const body of [{ runner: 'claude', model: 'gpt-6.1-sol' }, { runner: 'claude', model: 'ghost' }, { runner: 'claude', model: 'gemini-4-neon-medium' }]) {
      const refused = await start(h, 116, { kind: 'tandem', ...body })
      assert.equal(refused.status, 400, JSON.stringify(body))
    }
    assert.equal(h.launch.children.length, before)
    // the confirmation offers every registry model, and disables only a Hermes model while Hermes is unavailable
    const picks = (await optionOf(h, 116, 'tandem'))?.choice?.picks ?? []
    assert.deepEqual(picks.filter((pick) => pick.disabled !== null).map((pick) => [pick.runner, pick.disabled]), [['hermes', 'Hermes is unavailable'], ['hermes', 'Hermes is unavailable'], ['hermes', 'Hermes is unavailable']])
    assert.equal(picks.find((pick) => pick.id === 'sonnet')?.text, 'Sonnet (Claude Code), a per-run override')
    assert.equal(picks.find((pick) => pick.id === 'opus')?.text, 'Opus (Claude Code), from the review slot')
  } finally {
    await h.cleanup()
  }
})

test('a secondary reviewer picked on a tandem\'s confirmation runs the second reviewer on that registry entry, on any runner, and is recorded with where it came from; a start that picks none keeps the review pair\'s secondary and records no source for it', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-sol'] } } })
  try {
    // an agy secondary, picked alongside a Codex primary
    const answer = await start(h, 113, { kind: 'tandem', runner: 'codex', model: 'gpt-6.1-terra', secondary: { runner: 'agy', model: 'gemini-4-neon-medium' } })
    const { row, file } = await rolesOf(h, answer)
    for (const roles of [row.map(({ outcome: _, ...role }) => role), file]) {
      assert.deepEqual(roles.slice(0, 2), [
        { role: 'reviewer', id: 'gpt-6.1-terra', runner: 'codex', provider: 'openai', model: 'gpt-6.1-terra', fallback: false, slot: 1, attempt: 1, choice: 'override', notice: null },
        { role: 'reviewer', id: 'gemini-4-neon-medium', runner: 'agy', provider: 'google', model: 'gemini-4-neon-medium', fallback: false, slot: 2, attempt: 1, choice: 'override', notice: null },
      ])
    }
    const plan = conductorCall((h.launch.children.at(-1) as FakeChild).request)?.plan
    assert.deepEqual(plan?.reviewers.map((reviewer) => [reviewer.first.runner, reviewer.first.id]), [['codex', 'gpt-6.1-terra'], ['agy', 'gemini-4-neon-medium']])
    // a pick of the slot's own secondary is recorded as from the slot
    const same = await rolesOf(h, await start(h, 106, { kind: 'tandem', secondary: { runner: 'codex', model: 'gpt-6.1-sol' } }))
    assert.deepEqual(same.file[1], { ...secondReviewer, choice: 'slot', notice: null })
    // no pick: the review pair's secondary, with no source recorded, exactly as before
    const plain = await rolesOf(h, await start(h, 101, { kind: 'tandem' }))
    assert.deepEqual(plain.file[1], secondReviewer)
    // the same model for both reviewers is the owner's to pick on a start by hand, and starts
    const twice = await rolesOf(h, await start(h, 116, { kind: 'tandem', secondary: { runner: 'claude', model: 'opus' } }))
    assert.deepEqual(twice.file.slice(0, 2).map((role) => [role.slot, role.id]), [[1, 'opus'], [2, 'opus']])
  } finally {
    await h.cleanup()
  }
})

test('the start route refuses a secondary reviewer that is not a registry entry of the runner named with it, one of the wrong shape, one on a start that is not a review in tandem, and one sent with a Retry, and starts nothing', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-sol'] } } })
  try {
    const before = h.launch.children.length
    const cases: [Record<string, unknown>, number, RegExp][] = [
      // not in the registry, another runner's entry, and a Hermes model while Hermes is unavailable
      [{ kind: 'tandem', secondary: { runner: 'codex', model: 'ghost' } }, 400, /secondary reviewer must be a registry entry of the runner named with it; ghost is not in the model registry/],
      [{ kind: 'tandem', secondary: { runner: 'claude', model: 'gpt-6.1-terra' } }, 400, /gpt-6\.1-terra runs on codex, not claude/],
      [{ kind: 'tandem', secondary: { runner: 'hermes', model: 'kimi-code' } }, 400, /Hermes is unavailable/],
      // the wrong shape
      [{ kind: 'tandem', secondary: 'gpt-6.1-terra' }, 400, /^secondary must be/],
      [{ kind: 'tandem', secondary: { runner: 'codex' } }, 400, /^secondary must be/],
      [{ kind: 'tandem', secondary: { runner: 'gemini', model: 'gpt-6.1-terra' } }, 400, /^secondary must be/],
      [{ kind: 'tandem', secondary: { runner: 'codex', model: 'gpt-6.1-terra', extra: true } }, 400, /^secondary must be/],
      // on another kind of start, and with a Retry, which keeps the reviewers of the run it retries
      [{ kind: 'default', secondary: { runner: 'codex', model: 'gpt-6.1-terra' } }, 400, /secondary is taken only by a review in tandem/],
      [{ kind: 'tandem', retryOf: 1, secondary: { runner: 'codex', model: 'gpt-6.1-terra' } }, 400, /secondary is not taken by a Retry/],
    ]
    for (const [body, status, message] of cases) {
      const refused = await start(h, 113, body)
      assert.equal(refused.status, status, JSON.stringify(body))
      assert.match(String(refused.body.error), message, JSON.stringify(body))
    }
    // a Dependabot PR's first start is its plain review, which takes no secondary either
    const dependabot = await start(h, 114, { secondary: { runner: 'codex', model: 'gpt-6.1-terra' } })
    assert.equal(dependabot.status, 422, String(dependabot.body.error))
    assert.match(String(dependabot.body.error), /A secondary reviewer is picked only on a review in tandem/)
    assert.equal(h.launch.children.length, before)
  } finally {
    await h.cleanup()
  }
})

test('a single-runner start offers every registry model as a per-run override, disables a Hermes model while Hermes is unavailable, and refuses one sent anyway; with Hermes available a picked Hermes model starts a hermes run that posts as its flags say', async () => {
  const gone = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-terra'] } } })
  try {
    const picks = (await optionOf(gone, 113, 'default'))?.choice?.picks ?? []
    assert.deepEqual(picks.map((pick) => [pick.id, pick.runner, pick.disabled]), [
      ['sonnet', 'claude', null], ['opus', 'claude', null], ['gpt-6.1-terra', 'codex', null], ['gpt-6.1-sol', 'codex', null],
      ['deepseek-flash', 'hermes', 'Hermes is unavailable'], ['kimi-code', 'hermes', 'Hermes is unavailable'], ['qwen-coder-flash', 'hermes', 'Hermes is unavailable'],
      ['gemini-4-neon-medium', 'agy', null], ['gemini-4-carbon-medium', 'agy', null], ['gemini-4-hydrogen-medium', 'agy', null],
    ])
    assert.equal(picks.find((pick) => pick.id === 'gpt-6.1-sol')?.label, 'gpt-6.1-sol (Codex, gpt-6.1-sol)')
    assert.equal(picks.find((pick) => pick.id === 'gemini-4-carbon-medium')?.label, 'gemini-4-carbon-medium (Antigravity, gemini-4-carbon-medium)')
    const codex = await started(gone, await start(gone, 113, { kind: 'default', runner: 'codex', model: 'gpt-6.1-sol' }))
    assert.deepEqual([codex.command, codex.model, codex.role.choice], ['codex', 'gpt-6.1-sol', 'override'])
    const refused = await start(gone, 106, { kind: 'default', runner: 'hermes', model: 'kimi-code' })
    assert.equal(refused.status, 400)
    assert.match(String(refused.body.error), /^Hermes is unavailable: the Hermes profile's \.env/)
    assert.equal(gone.launch.children.length, 1)
    // an agy model needs no key, so it starts whether or not Hermes can: an agy run on the entry's model, with the start's own flags, recorded with the entry's id and provider
    const agy = await started(gone, await start(gone, 106, { kind: 'default', runner: 'agy', model: 'gemini-4-hydrogen-medium' }))
    assert.deepEqual([agy.runner, agy.command, agy.model, agy.role.id, agy.role.runner, agy.role.provider, agy.role.choice], ['agy', 'agy', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-medium', 'agy', 'google', 'override'])
    assert.deepEqual([agy.file.id, agy.file.runner, agy.file.provider, agy.file.model], ['gemini-4-hydrogen-medium', 'agy', 'google', 'gemini-4-hydrogen-medium'])
    assert.equal(agy.args.includes('--no-post'), false)
    const child = gone.launch.children.at(-1) as FakeChild
    assert.match(child.request.args[1] ?? '', /^\/review-pr 106 --emit-json=\//)
    // an agy model named on another runner's start, and an agy start naming another runner's model, are refused before any run exists
    for (const body of [{ runner: 'codex', model: 'gemini-4-neon-medium' }, { runner: 'agy', model: 'opus' }, { runner: 'agy' }]) {
      const wrong = await start(gone, 116, { kind: 'default', ...body })
      assert.equal(wrong.status, 400, JSON.stringify(body))
    }
    assert.equal(gone.launch.children.length, 2)
  } finally {
    await gone.cleanup()
  }
  const ready = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-terra'] } } }, { hermesKey: true })
  try {
    const option = await optionOf(ready, 113, 'default')
    assert.ok(option?.choice?.picks.every((pick) => pick.disabled === null))
    // the slot is Claude's, so Hermes is no runner of its own here, but its command and post line are there for a picked Hermes model
    assert.deepEqual(option?.runners, ['claude', 'codex'])
    assert.deepEqual([option?.choice?.byRunner.hermes?.text, option?.choice?.byRunner.hermes?.args, option?.choice?.byRunner.hermes?.posts.kind], [null, ['113'], 'review'])
    const run = await started(ready, await start(ready, 113, { kind: 'default', runner: 'hermes', model: 'deepseek-flash' }))
    assert.deepEqual([run.runner, run.command, run.model, run.role.id, run.role.choice], ['hermes', 'hermes', '~deepseek/deepseek-flash-latest', 'deepseek-flash', 'override'])
    assert.equal(run.args.includes('--no-post'), false)
  } finally {
    await ready.cleanup()
  }
})

const startSweep = async (h: Harness, body: Record<string, unknown>): Promise<{ status: number, body: Record<string, unknown> }> => {
  const response = await fetch(`${h.base}/api/sweeps`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pit-View-Token': h.server.token, Origin: h.base },
    body: JSON.stringify({ repo: scenario.repo, ...body }),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

const sweepRole = async (h: Harness, answer: { status: number, body: Record<string, unknown> }): Promise<{ command: string, model: string | null, role: ModelRole }> => {
  assert.equal(answer.status, 200, String(answer.body.error))
  const child = h.launch.children.at(-1) as FakeChild
  const file = JSON.parse(await readFile(join(h.home, '.local', 'state', 'pit-view', 'sweeps', String(answer.body.id), 'request.json'), 'utf8')) as { models: { roles: ModelRole[] } }
  return { command: child.request.command, model: modelArg(child.request), role: file.models.roles[0] as ModelRole }
}

const stopSweep = async (h: Harness, id: unknown): Promise<void> => {
  const response = await fetch(`${h.base}/api/sweeps/${String(id)}/stop`, { method: 'POST', headers: { 'X-Pit-View-Token': h.server.token, Origin: h.base } })
  assert.equal(response.status, 200)
  h.launch.children.at(-1)?.exit(143)
  for (let tries = 0; tries < 400 && h.server.sweeps.list(scenario.repo).some((sweep) => sweep.status === 'running' || sweep.status === 'queued'); tries += 1) await new Promise((resolve) => setTimeout(resolve, 5))
}

test('a sweep the owner starts reads the sweep slot, with a per-run override and the fallback, records where its model came from, and its confirmation says so', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku', codexModel: 'gpt-6.1-terra' }, models: { slots: { sweep: 'opus' } } })
  try {
    const start = (await (await fetch(`${h.base}/api/view`)).json() as View).sweeps.start
    assert.equal(start.choice?.runner, 'claude')
    assert.equal(start.choice?.byRunner.claude?.text, 'Opus (Claude Code), from the Dependabot sweep slot')
    assert.equal(start.choice?.byRunner.codex?.text, 'gpt-6.1-terra (Codex), a per-run override')
    assert.equal(start.choice?.picks.length, 10)
    const slot = await startSweep(h, { runner: 'claude' })
    assert.deepEqual(Object.values(await sweepRole(h, slot)).slice(0, 2), ['claude', 'opus'])
    assert.deepEqual([(await sweepRole(h, slot)).role.choice, (await sweepRole(h, slot)).role.notice], ['slot', null])
    await stopSweep(h, slot.body.id)
    const byRunner = await startSweep(h, { runner: 'codex' })
    const runner = await sweepRole(h, byRunner)
    assert.deepEqual([runner.command, runner.model, runner.role.choice], ['codex', 'gpt-6.1-terra', 'override'])
    await stopSweep(h, byRunner.body.id)
    const byModel = await startSweep(h, { runner: 'codex', model: 'gpt-6.1-sol' })
    const picked = await sweepRole(h, byModel)
    assert.deepEqual([picked.command, picked.model, picked.role.id, picked.role.choice], ['codex', 'gpt-6.1-sol', 'gpt-6.1-sol', 'override'])
    await stopSweep(h, byModel.body.id)
    const refused = await startSweep(h, { runner: 'claude', model: 'gpt-6.1-sol' })
    assert.equal(refused.status, 400)
  } finally {
    await h.cleanup()
  }
  // a sweep slot that names an agy model starts an agy sweep on it with the sweep's own flags, so its reviewers post, recorded as from the slot
  const gemini = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { sweep: 'gemini-4-carbon-medium' } } })
  try {
    const start = (await (await fetch(`${gemini.base}/api/view`)).json() as View).sweeps.start
    assert.equal(start.choice?.runner, 'agy')
    assert.equal(start.choice?.byRunner.agy?.text, 'gemini-4-carbon-medium (Antigravity), from the Dependabot sweep slot')
    assert.equal(start.choice?.byRunner.agy?.posts.kind, 'review')
    const slot = await sweepRole(gemini, await startSweep(gemini, {}))
    assert.deepEqual([slot.command, slot.model, slot.role.id, slot.role.provider, slot.role.choice], ['agy', 'gemini-4-carbon-medium', 'gemini-4-carbon-medium', 'google', 'slot'])
    assert.equal((gemini.launch.children.at(-1) as FakeChild).request.args[1]?.includes('--no-post'), false)
  } finally {
    await gemini.cleanup()
  }
  const ghost = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { sweep: 'ghost' } } })
  try {
    const fell = await sweepRole(ghost, await startSweep(ghost, {}))
    assert.deepEqual([fell.command, fell.model, fell.role.choice, fell.role.notice], ['claude', 'haiku', 'fallback', 'The Dependabot sweep slot names ghost, which is not in the model registry, so a start does not use it.'])
  } finally {
    await ghost.cleanup()
  }
})

test('the sweep drawer\'s start offers a Hermes model while Hermes can run, as the server reads the profile', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { sweep: 'opus' } } }, { hermesKey: true })
  try {
    await fetch(`${h.base}/api/models`)
    const start = (await (await fetch(`${h.base}/api/view`)).json() as View).sweeps.start
    assert.deepEqual(start.choice?.picks.filter((pick) => pick.runner === 'hermes').map((pick) => [pick.id, pick.disabled]), [['deepseek-flash', null], ['kimi-code', null], ['qwen-coder-flash', null]])
    // a Hermes sweep posts as any sweep does: its command takes no --no-post
    assert.equal(start.choice?.byRunner.hermes?.posts.kind, 'review')
    assert.equal(start.choice?.byRunner.hermes?.args.includes('--no-post'), false)
  } finally {
    await h.cleanup()
  }
})

test('GET /api/models also says what a tandem start and a sweep start would use', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-terra'], sweep: 'gpt-6.1-sol' } } })
  try {
    const starts = (await (await fetch(`${h.base}/api/models`)).json() as { starts: Record<string, { text: string, source: string, notice: string | null }> }).starts
    assert.deepEqual(starts.tandem, { text: 'Primary: Opus (Claude Code), from the review slot · Secondary: gpt-6.1-terra (Codex), from the review slot · Consolidator: Sonnet (Claude Code), from the consolidator slot', source: 'slot', notice: null })
    assert.deepEqual(starts.sweep, { text: 'gpt-6.1-sol (Codex), from the Dependabot sweep slot', source: 'slot', notice: null })
  } finally {
    await h.cleanup()
  }
})

test('a start that comes to the launcher without a slot choice, as every start the scheduler makes does, keeps the agent settings and records one reviewer with no source, whatever the slots say', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-sol'], sweep: 'opus' } } })
  try {
    const run = await h.server.launcher.start({ repo: scenario.repo, number: 113, command: 'review-pr', args: ['113', '--no-post'], label: 'Review', runner: 'claude' })
    const child = h.launch.children.at(-1) as FakeChild
    assert.deepEqual([child.request.command, modelArg(child.request)], ['claude', 'haiku'])
    const roles = (await requestModels(h, run.id)).roles
    assert.deepEqual(roles.map((role) => [role.role, role.model, role.choice]), [['reviewer', 'haiku', undefined]])
  } finally {
    await h.cleanup()
  }
})

// the settings as Settings saves them, changed by patch
const saveConfig = async (h: Harness, patch: (stored: Config) => Config): Promise<void> => {
  const stored = await (await fetch(`${h.base}/api/config`)).json() as Config
  const saved = await fetch(`${h.base}/api/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: h.base, 'X-Pit-View-Token': h.server.token }, body: JSON.stringify(patch(stored)) })
  assert.equal(saved.status, 200, await saved.text())
}

const waitFor = async (ready: () => boolean): Promise<void> => {
  for (let tries = 0; tries < 400 && !ready(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(ready(), 'timed out')
}

test('a start records the registry id it was confirmed with, not the first entry with the same runner and model, in request.json and on the run row', async () => {
  const registry = [
    { id: 'tern-a', runner: 'claude', provider: 'anthropic', model: 'tern-x' },
    { id: 'tern-b', runner: 'claude', provider: 'acme', model: 'tern-x' },
    { id: 'gpt-6.1-terra', runner: 'codex', provider: 'openai', model: 'gpt-6.1-terra' },
  ]
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { registry, slots: { review: ['tern-b', 'gpt-6.1-terra'], stack: 'tern-b' } } })
  try {
    // the slot names the second of the two entries
    for (const [number, kind] of [[113, 'default'], [111, 'stack'], [106, 'tandem']] as const) {
      const run = await started(h, await start(h, number, { kind, runner: 'claude' }))
      assert.equal(run.model, 'tern-x', kind)
      assert.deepEqual([run.role.id, run.role.provider, run.role.choice], ['tern-b', 'acme', 'slot'], kind)
      assert.deepEqual([run.file.id, run.file.provider], ['tern-b', 'acme'], kind)
    }
    // and a per-run pick of the second entry over a slot that names the first
    await saveConfig(h, (stored) => ({ ...stored, models: { registry, slots: { review: ['tern-a', 'gpt-6.1-terra'] } } }))
    const picked = await started(h, await start(h, 116, { kind: 'default', runner: 'claude', model: 'tern-b' }))
    assert.deepEqual([picked.model, picked.role.id, picked.role.provider, picked.role.choice, picked.file.id], ['tern-x', 'tern-b', 'acme', 'override', 'tern-b'])
  } finally {
    await h.cleanup()
  }
})

test('a Hermes slot start that waits in the review queue runs on the provider and model it was confirmed with, and records them, after the owner edits or removes its registry entry while it waits', async () => {
  const entry = { id: 'loon-custom', runner: 'hermes', provider: 'openrouter', model: 'acme/loon-7' }
  const edits: [string, (stored: Config) => Config][] = [
    ['edited', (stored) => ({ ...stored, models: { registry: [{ ...entry, model: 'acme/loon-8' }], slots: { stack: 'loon-custom' } } })],
    ['removed', ({ models: _, ...rest }) => rest as Config],
  ]
  for (const [label, edit] of edits) {
    const h = await setup({ maxConcurrentReviews: 1, agent: { runner: 'claude', claudeModel: 'haiku' }, models: { registry: [entry], slots: { stack: 'loon-custom' } } }, { hermesKey: true })
    try {
      assert.equal((await start(h, 113, { kind: 'default', runner: 'claude' })).body.status, 'running', label)
      const waiting = await start(h, 111, { kind: 'stack', runner: 'hermes' })
      assert.equal(waiting.body.status, 'queued', label)
      await saveConfig(h, edit)
      // the first run ends with no result, which frees its place under the cap
      h.launch.children[0]!.exit(1)
      await waitFor(() => h.launch.children.length >= 2)
      const child = h.launch.children[1] as FakeChild
      assert.deepEqual([child.request.command, modelArg(child.request)], ['hermes', 'acme/loon-7'], label)
      const id = Number(waiting.body.id)
      await waitFor(() => h.server.cache.getRun(id)?.models != null)
      const role = h.server.cache.getRun(id)?.models?.roles[0]
      assert.deepEqual([role?.id, role?.provider, role?.model, role?.choice], ['loon-custom', 'openrouter', 'acme/loon-7', 'slot'], label)
      const file = (await requestModels(h, id)).roles[0]
      assert.deepEqual([file?.id, file?.provider, file?.model], ['loon-custom', 'openrouter', 'acme/loon-7'], label)
      assert.notEqual(h.server.cache.getRun(id)?.status, 'failed', label)
    } finally {
      await h.cleanup()
    }
  }
})

test('a start that names a runner that is not installed or not signed in is refused with the reason and starts nothing, for either reviewer; a start that names none is decided as before, and the offer disables those models', async () => {
  const codexOut = 'Codex is not signed in: codex login status says "Not logged in"'
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'sonnet'] } } }, { runners: { codex: codexOut } })
  try {
    const before = h.launch.children.length
    for (const body of [
      { kind: 'tandem', secondary: { runner: 'codex', model: 'gpt-6.1-terra' } },
      { kind: 'tandem', runner: 'codex', model: 'gpt-6.1-terra' },
      { kind: 'tandem', runner: 'codex' },
      { kind: 'default', runner: 'codex' },
    ]) {
      const refused = await start(h, 113, body)
      assert.equal(refused.status, 409, JSON.stringify(body))
      assert.equal(refused.body.error, `${codexOut}. Nothing was started`, JSON.stringify(body))
    }
    assert.equal(h.launch.children.length, before)
    // the offer the page reads names the runner and disables its models
    const option = await optionOf(h, 113, 'tandem')
    assert.deepEqual(option?.choice?.unavailable, { codex: codexOut })
    assert.equal(option?.choice?.secondary?.picks.find((pick) => pick.id === 'gpt-6.1-terra')?.disabled, codexOut)
    // a start on Claude, with no pick, still starts
    assert.equal((await start(h, 113, { kind: 'tandem', runner: 'claude' })).status, 200)
  } finally {
    await h.cleanup()
  }
})

test('a tandem start that waits in the review queue runs its picked secondary reviewer on the runner and model it was confirmed with, after the owner edits or removes that registry entry while it waits', async () => {
  const entry = { id: 'wren-custom', runner: 'codex', provider: 'openai', model: 'gpt-6.1-wren' }
  const edits: [string, (stored: Config) => Config][] = [
    ['edited', (stored) => ({ ...stored, models: { registry: [{ ...entry, model: 'gpt-6.1-finch' }], slots: { review: ['opus', 'gpt-6.1-sol'] } } })],
    ['moved', (stored) => ({ ...stored, models: { registry: [{ ...entry, runner: 'claude', provider: 'anthropic', model: 'opus' }], slots: { review: ['opus', 'gpt-6.1-sol'] } } })],
    ['removed', (stored) => ({ ...stored, models: { slots: { review: ['opus', 'gpt-6.1-sol'] } } })],
  ]
  for (const [label, edit] of edits) {
    const h = await setup({ maxConcurrentReviews: 1, agent: { runner: 'claude', claudeModel: 'haiku' }, models: { registry: [entry], slots: { review: ['opus', 'gpt-6.1-sol'] } } })
    try {
      assert.equal((await start(h, 113, { kind: 'default', runner: 'claude' })).body.status, 'running', label)
      const waiting = await start(h, 106, { kind: 'tandem', secondary: { runner: 'codex', model: 'wren-custom' } })
      assert.equal(waiting.body.status, 'queued', label)
      await saveConfig(h, edit)
      h.launch.children[0]!.exit(1)
      await waitFor(() => h.launch.children.length >= 2)
      const plan = conductorCall((h.launch.children[1] as FakeChild).request)?.plan
      const second = plan?.reviewers[1]?.first
      assert.deepEqual([second?.runner, second?.id, second?.command, second === undefined ? null : modelArg(second)], ['codex', 'wren-custom', 'codex', 'gpt-6.1-wren'], label)
      const id = Number(waiting.body.id)
      const role = (await requestModels(h, id)).roles[1]
      assert.deepEqual([role?.slot, role?.id, role?.runner, role?.provider, role?.model, role?.choice], [2, 'wren-custom', 'codex', 'openai', 'gpt-6.1-wren', 'override'], label)
    } finally {
      await h.cleanup()
    }
  }
})

// the Claude-only rule is lifted for the conductor of a review in tandem alone (section 8 of DESIGN.md, Launching runs, Tandem): a Codex or a Hermes first reviewer is accepted when Settings saves the pair, is what the tandem start's confirmation offers, and is what the conductor's plan launches, while a Fix session stays Claude only
test('a Codex primary and a Hermes primary are each accepted for a review in tandem at the save, in the confirmation, and at the launch, and a Fix session is still Claude only', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' } }, { hermesKey: true })
  try {
    for (const [primary, runner] of [['gpt-6.1-terra', 'codex'], ['kimi-code', 'hermes']] as const) {
      // the save: both the manual review pair and the Human auto-review pair may lead with it
      await saveConfig(h, (stored) => {
        const models = (stored.models ?? {}) as { slots?: Record<string, unknown> }
        return { ...stored, models: { ...models, slots: { ...models.slots, review: [primary, 'sonnet'], autoReviewHuman: [primary, 'sonnet'] } } } as Config
      })
      await h.server.poller.idle()
      // the confirmation: the tandem start offers the primary's runner, with nothing disabled for it
      const tandem = (await rowOf(h, 113))?.agent?.starts.find((option) => option.kind === 'tandem') as StartOption | undefined
      assert.ok(tandem, runner)
      assert.equal(tandem.unavailable, null, runner)
      assert.equal(tandem.choice?.runner, runner, runner)
      assert.ok(tandem.runners.includes(runner), `${runner}: ${tandem.runners.join(', ')}`)
      assert.equal(tandem.choice?.picks.find((pick) => pick.id === primary)?.disabled, null, runner)
      const row = await rowOf(h, 113)
      const preview = startConfirmModel(row!, row!.agent as unknown as AgentCell, 'tandem', runner)
      assert.equal(preview?.runner, runner, runner)
      assert.ok(preview?.runners.some((offered) => offered.name === runner), runner)
      // the launch: the run row is the consolidator's, and the conductor's first reviewer is on the primary's runner and model
      const answer = await start(h, 113, { kind: 'tandem' })
      assert.equal(answer.status, 200, String(answer.body.error))
      const child = h.launch.children.at(-1) as FakeChild
      const first = conductorCall(child.request)?.plan.reviewers[0]?.first
      assert.deepEqual([first?.runner, first?.id, answer.body.runner], [runner, primary, 'claude'], runner)
      child.exit(0)
      await waitFor(() => h.server.cache.getRun(Number(answer.body.id))?.status !== 'running')
    }
    // a Fix session is not lifted: Codex and Hermes are refused for it
    for (const runner of ['codex', 'hermes']) {
      const fix = await start(h, 104, { kind: 'fix', runner })
      assert.equal(fix.status, 400, runner)
      assert.match(String(fix.body.error), /Fix session runs with Claude only/, runner)
    }
  } finally {
    await h.cleanup()
  }
})

test('a non-tandem re-review that resumes an earlier session checks the resumed session\'s runner availability rather than the confirmation\'s selected runner', async () => {
  const codexOut = 'Codex is not signed in: codex login status says "Not logged in"'
  const claudeOut = 'Claude Code is not signed in: claude auth status reports no login'
  // earlier Claude review session exists on #113; Codex is unavailable, Claude is available
  const h = await setup({ agent: { runner: 'codex', claudeModel: 'haiku' }, models: { slots: { review: ['gpt-6.1-terra', 'opus'] } } }, { runners: { codex: codexOut } })
  try {
    h.server.cache.createRun({
      repo: scenario.repo, number: 113, command: 'review-pr', args: ['113'], runner: 'claude', label: 'Review', cwd: '~/agents/worktrees/run-1',
      status: 'done', origin: 'manual', pid: null, pidStartedAt: null, startedAt: '2026-10-26T10:00:00Z', lastStepAt: null, step: null, stepState: null,
      finishedAt: '2026-10-26T10:01:00Z', sessionId: 'sess-resume-1', result: { schema: 'pit-crew/review-result@1', verdict: 'clean', reviewed: { kind: 'commit', sha: 'a'.repeat(40) }, report: '~/agents/output/PR-113.md', posted: null, notPostedReason: null } as unknown as Run['result'], note: null, costUsd: null, resume: 'cd ~/agents/worktrees/run-1 && claude --resume sess-resume-1', posting: false,
    }, (id) => `~/runs/${id}`)
    // freshSession: true would start fresh on Codex, so Codex being unavailable refuses it
    const fresh = await start(h, 113, { kind: 'default', runner: 'codex', freshSession: true })
    assert.equal(fresh.status, 409)
    assert.match(String(fresh.body.error), /Codex is not signed in/)
    // without freshSession, the start resumes the earlier Claude session, so Codex being unavailable does not block it
    const resumed = await start(h, 113, { kind: 'default', runner: 'codex' })
    assert.equal(resumed.status, 200, String(resumed.body.error))
    const child = h.launch.children.at(-1) as FakeChild
    child.exit(0)
    await waitFor(() => h.server.cache.getRun(Number(resumed.body.id))?.status !== 'running')
  } finally {
    await h.cleanup()
  }
  // when the earlier session's own runner (Claude) is unavailable, resuming is refused with 409
  const h2 = await setup({ agent: { runner: 'codex', claudeModel: 'haiku' }, models: { slots: { review: ['gpt-6.1-terra', 'opus'] } } }, { runners: { claude: claudeOut } })
  try {
    h2.server.cache.createRun({
      repo: scenario.repo, number: 113, command: 'review-pr', args: ['113'], runner: 'claude', label: 'Review', cwd: '~/agents/worktrees/run-2',
      status: 'done', origin: 'manual', pid: null, pidStartedAt: null, startedAt: '2026-10-26T10:00:00Z', lastStepAt: null, step: null, stepState: null,
      finishedAt: '2026-10-26T10:01:00Z', sessionId: 'sess-resume-2', result: { schema: 'pit-crew/review-result@1', verdict: 'clean', reviewed: { kind: 'commit', sha: 'a'.repeat(40) }, report: '~/agents/output/PR-113.md', posted: null, notPostedReason: null } as unknown as Run['result'], note: null, costUsd: null, resume: 'cd ~/agents/worktrees/run-2 && claude --resume sess-resume-2', posting: false,
    }, (id) => `~/runs/${id}`)
    const blocked = await start(h2, 113, { kind: 'default', runner: 'codex' })
    assert.equal(blocked.status, 409)
    assert.match(String(blocked.body.error), /Claude Code is not signed in/)
  } finally {
    await h2.cleanup()
  }
})

test('a tandem start using the configured secondary refuses to launch when that secondary runner is unavailable', async () => {
  const codexOut = 'Codex is not signed in: codex login status says "Not logged in"'
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-sol'] } } }, { runners: { codex: codexOut } })
  try {
    const refused = await start(h, 113, { kind: 'tandem', runner: 'claude' })
    assert.equal(refused.status, 409)
    assert.match(String(refused.body.error), /Codex is not signed in/)
  } finally {
    await h.cleanup()
  }
})
