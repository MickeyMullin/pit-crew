// test/slot-starts.test.ts
// manual starts read their slots (section 8 of DESIGN.md, Launching runs, Model): a single-runner review, re-review, or self-review takes the review pair's primary and a stack review the stack slot, a per-run override beats the slot, the agent settings are the fallback, a slot that names nothing usable falls back and says so, and each start records the model it used and where the choice came from. Every test goes through the real start route, POST /api/prs/<n>/runs, over the fake runner spawn
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Config } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { StartOption } from '../src/launcher.ts'
import type { ModelRole } from '../src/models.ts'
import type { View } from '../src/poller.ts'
import { startServer } from '../src/server.ts'
import type { PitServer } from '../src/server.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeLaunch, fakeTime, fixtureRunner, tempDir } from './helpers.ts'
import type { FakeChild, FakeLaunch } from './helpers.ts'

type Harness = { server: PitServer, launch: FakeLaunch, home: string, base: string, cleanup: () => Promise<void> }

// an invented key, planted in the Hermes profile's .env when a test wants Hermes available
const plantedKey = 'sk-or-v1-PLANTEDslotslotslotslotslotslot42aa'

const setup = async (config: Partial<Config>, { hermesKey = false } = {}): Promise<Harness> => {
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
    launch: launch.deps, log: () => {}, pageSize: scenario.pageSize,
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
const modelArg = (child: FakeChild): string | null => {
  const { args } = child.request
  const at = child.request.command === 'codex' ? args.indexOf('-m') : args.indexOf('--model')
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
  return { runner: String(answer.body.runner), command: child.request.command, model: modelArg(child), args: h.server.cache.getRun(id)?.args ?? [], role, file }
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
    assert.deepEqual([child.request.command, modelArg(child)], ['claude', 'opus'])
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

test('a Hermes slot starts a review-only hermes run while the profile holds a key, and a start that still asks for hermes once the key is gone is refused rather than switched to another runner', async () => {
  const ready = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { stack: 'kimi-code' } } }, { hermesKey: true })
  try {
    const option = await optionOf(ready, 111, 'stack')
    assert.equal(option?.choice?.runner, 'hermes')
    assert.ok(option?.runners.includes('hermes'))
    assert.equal(option?.choice?.byRunner.hermes?.posts.kind, 'nothing')
    assert.deepEqual(option?.choice?.byRunner.hermes?.args, ['111', '--no-post'])
    const run = await started(ready, await start(ready, 111, { kind: 'stack', runner: 'hermes' }))
    assert.deepEqual([run.runner, run.command, run.model, run.role.id, run.role.choice], ['hermes', 'hermes', 'moonshotai/kimi-k2.7-code', 'kimi-code', 'slot'])
    assert.ok(run.args.includes('--no-post'))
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

test('a review in tandem, a Dependabot review, a relevancy check, and a fix session read no slot: they keep the agent settings and record no source', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['gpt-6.1-terra', 'opus'], stack: 'opus' } } })
  try {
    for (const [number, kind] of [[116, 'tandem'], [114, 'default'], [104, 'relevancy'], [101, 'fix']] as const) {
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
    assert.equal((await optionOf(h, 116, 'tandem'))?.choice, undefined)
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
