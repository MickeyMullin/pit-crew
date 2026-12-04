// test/slot-starts.test.ts
// manual starts read their slots (section 8 of DESIGN.md, Launching runs, Model): a single-runner review, re-review, or self-review takes the review pair's primary and a stack review the stack slot, a per-run override beats the slot, the agent settings are the fallback, a slot that names nothing usable falls back and says so, and each start records the model it used and where the choice came from. Every test goes through the real start route, POST /api/prs/<n>/runs, over the fake runner spawn
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Config } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import { tandemSecondaryModel } from '../src/launcher.ts'
import type { StartOption } from '../src/launcher.ts'
import type { ModelRole, RecordedRole } from '../src/models.ts'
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

const launcherSecondary = { role: 'secondary', id: 'gpt-6.1-terra', runner: 'codex', provider: 'openai', model: 'gpt-6.1-terra', fallback: false, choice: 'launcher' }

test('a review, re-review, and self-review in tandem start their primary on the review pair\'s primary, and record the primary and the secondary the tandem launcher runs, each with where it came from', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-sol'] } } })
  try {
    const secondaryNotice = 'The review slot\'s secondary, gpt-6.1-sol, is not what the secondary runs on: the primary starts it through the tandem launcher, which runs its own default, gpt-6.1-terra on Codex.'
    for (const [number, label] of [[113, 'Review'], [106, 'Re-review'], [101, 'Self-review']] as const) {
      const answer = await start(h, number, { kind: 'tandem' })
      const run = await started(h, answer)
      assert.deepEqual([run.command, run.model, run.args.includes('--tandem')], ['claude', 'opus', true], label)
      const { row, file } = await rolesOf(h, answer)
      for (const roles of [row.map(({ outcome: _, ...role }) => role), file]) {
        assert.deepEqual(roles, [
          { role: 'primary', id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus', fallback: false, choice: 'slot', notice: null },
          { ...launcherSecondary, notice: secondaryNotice },
        ], label)
      }
    }
    // the confirmation said the same before the click
    const option = await optionOf(h, 116, 'tandem')
    assert.equal(option?.choice?.byRunner.claude?.text, 'Opus (Claude Code), from the review slot')
    assert.deepEqual(option?.choice?.secondary, { text: 'gpt-6.1-terra (Codex), the tandem launcher\'s default', notice: secondaryNotice })
    assert.deepEqual(option?.runners, ['claude'])
  } finally {
    await h.cleanup()
  }
})

test('a tandem whose review pair names nothing a tandem primary can run on falls back to the agent settings\' Claude model and says why, and an unset pair falls back with no notice', async () => {
  const cases: [Config['models'], RegExp | null][] = [
    [{ slots: { review: ['gpt-6.1-sol', 'gpt-6.1-terra'] } }, /^The review slot's primary, gpt-6\.1-sol, runs on Codex, and a review in tandem runs its primary on Claude only, so a tandem start does not use it\.$/],
    [{ slots: { review: ['ghost', 'gpt-6.1-terra'] } }, /^The review slot names ghost, which is not in the model registry, so a start does not use it\.$/],
    [undefined, null],
  ]
  for (const [models, notice] of cases) {
    const h = await setup({ agent: { runner: 'codex', claudeModel: 'haiku' }, ...(models === undefined ? {} : { models }) })
    try {
      const answer = await start(h, 113, { kind: 'tandem' })
      const run = await started(h, answer)
      assert.deepEqual([run.command, run.model, run.role.role, run.role.choice], ['claude', 'haiku', 'primary', 'fallback'], String(notice))
      if (notice === null) assert.equal(run.role.notice, null)
      else assert.match(run.role.notice ?? '', notice)
      // the pair's secondary agrees with what the launcher runs, or is unset, so it carries no notice
      assert.deepEqual((await rolesOf(h, answer)).file[1], { ...launcherSecondary, notice: null })
    } finally {
      await h.cleanup()
    }
  }
})

test('a model picked on a tandem\'s confirmation is a per-run override of its primary, which must be a Claude model; an explicit pick of the slot\'s own model is recorded as from the slot, as intended, since the run did use the slot\'s model', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-terra'] } } })
  try {
    const picked = await started(h, await start(h, 113, { kind: 'tandem', runner: 'claude', model: 'sonnet' }))
    assert.deepEqual([picked.model, picked.role.id, picked.role.choice], ['sonnet', 'sonnet', 'override'])
    // intended: the owner picked the slot's own model, so the run used the slot's model and records it as from the slot, not as a per-run override
    const same = await started(h, await start(h, 106, { kind: 'tandem', runner: 'claude', model: 'opus' }))
    assert.deepEqual([same.model, same.role.choice], ['opus', 'slot'])
    const before = h.launch.children.length
    for (const body of [{ runner: 'claude', model: 'gpt-6.1-sol' }, { runner: 'codex', model: 'gpt-6.1-sol' }, { model: 'kimi-code' }, { runner: 'agy', model: 'gemini-4-neon-medium' }, { runner: 'claude', model: 'gemini-4-neon-medium' }]) {
      const refused = await start(h, 116, { kind: 'tandem', ...body })
      assert.equal(refused.status, 400, JSON.stringify(body))
    }
    assert.equal(h.launch.children.length, before)
    // the confirmation offers every registry model, and disables each a tandem primary cannot run on, with the reason
    const picks = (await optionOf(h, 116, 'tandem'))?.choice?.picks ?? []
    assert.deepEqual(picks.map((pick) => [pick.id, pick.disabled]), [
      ['sonnet', null], ['opus', null],
      ['gpt-6.1-terra', 'a review in tandem runs its primary on Claude only'], ['gpt-6.1-sol', 'a review in tandem runs its primary on Claude only'],
      ['deepseek-flash', 'a review in tandem runs its primary on Claude only'], ['kimi-code', 'a review in tandem runs its primary on Claude only'], ['qwen-coder-flash', 'a review in tandem runs its primary on Claude only'],
      ['gemini-4-neon-medium', 'a review in tandem runs its primary on Claude only'], ['gemini-4-carbon-medium', 'a review in tandem runs its primary on Claude only'], ['gemini-4-hydrogen-medium', 'a review in tandem runs its primary on Claude only'],
    ])
    assert.equal(picks.find((pick) => pick.id === 'sonnet')?.text, 'Sonnet (Claude Code), a per-run override')
    assert.equal(picks.find((pick) => pick.id === 'opus')?.text, 'Opus (Claude Code), from the review slot')
  } finally {
    await h.cleanup()
  }
})

test('a single-runner start offers every registry model as a per-run override, disables a Hermes model while Hermes is unavailable, and refuses one sent anyway; with Hermes available a picked Hermes model starts a review-only hermes run', async () => {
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
    // an agy model needs no key, so it starts whether or not Hermes can: a review-only agy run on the entry's model, recorded with the entry's id and provider
    const agy = await started(gone, await start(gone, 106, { kind: 'default', runner: 'agy', model: 'gemini-4-hydrogen-medium' }))
    assert.deepEqual([agy.runner, agy.command, agy.model, agy.role.id, agy.role.runner, agy.role.provider, agy.role.choice], ['agy', 'agy', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-medium', 'agy', 'google', 'override'])
    assert.deepEqual([agy.file.id, agy.file.runner, agy.file.provider, agy.file.model], ['gemini-4-hydrogen-medium', 'agy', 'google', 'gemini-4-hydrogen-medium'])
    assert.ok(agy.args.includes('--no-post'))
    const child = gone.launch.children.at(-1) as FakeChild
    assert.match(child.request.args[1] ?? '', /^\/review-pr 106 --no-post --emit-json=\//)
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
    assert.deepEqual([option?.choice?.byRunner.hermes?.text, option?.choice?.byRunner.hermes?.args, option?.choice?.byRunner.hermes?.posts.kind], [null, ['113', '--no-post'], 'nothing'])
    const run = await started(ready, await start(ready, 113, { kind: 'default', runner: 'hermes', model: 'deepseek-flash' }))
    assert.deepEqual([run.runner, run.command, run.model, run.role.id, run.role.choice], ['hermes', 'hermes', '~deepseek/deepseek-flash-latest', 'deepseek-flash', 'override'])
    assert.ok(run.args.includes('--no-post'))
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
  return { command: child.request.command, model: modelArg(child), role: file.models.roles[0] as ModelRole }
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
  // a sweep slot that names an agy model starts a review-only agy sweep on it, recorded as from the slot
  const gemini = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { sweep: 'gemini-4-carbon-medium' } } })
  try {
    const start = (await (await fetch(`${gemini.base}/api/view`)).json() as View).sweeps.start
    assert.equal(start.choice?.runner, 'agy')
    assert.equal(start.choice?.byRunner.agy?.text, 'gemini-4-carbon-medium (Antigravity), from the Dependabot sweep slot')
    assert.equal(start.choice?.byRunner.agy?.posts.kind, 'nothing')
    const slot = await sweepRole(gemini, await startSweep(gemini, {}))
    assert.deepEqual([slot.command, slot.model, slot.role.id, slot.role.provider, slot.role.choice], ['agy', 'gemini-4-carbon-medium', 'gemini-4-carbon-medium', 'google', 'slot'])
    assert.ok((gemini.launch.children.at(-1) as FakeChild).request.args[1]?.includes('--no-post'))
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
    assert.equal(start.choice?.byRunner.hermes?.posts.kind, 'nothing')
  } finally {
    await h.cleanup()
  }
})

test('GET /api/models also says what a tandem start and a sweep start would use', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-terra'], sweep: 'gpt-6.1-sol' } } })
  try {
    const starts = (await (await fetch(`${h.base}/api/models`)).json() as { starts: Record<string, { text: string, source: string, notice: string | null }> }).starts
    assert.deepEqual(starts.tandem, { text: 'Primary: Opus (Claude Code), from the review slot · Secondary: gpt-6.1-terra (Codex), the tandem launcher\'s default', source: 'slot', notice: null })
    assert.deepEqual(starts.sweep, { text: 'gpt-6.1-sol (Codex), from the Dependabot sweep slot', source: 'slot', notice: null })
  } finally {
    await h.cleanup()
  }
})

test('a start that comes to the launcher without a slot choice, as every start the scheduler makes does, keeps the agent settings and records one reviewer with no source, whatever the slots say', async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'haiku' }, models: { slots: { review: ['opus', 'gpt-6.1-sol'], sweep: 'opus' } } })
  try {
    const run = await h.server.launcher.start({ repo: scenario.repo, number: 113, command: 'review-pr', args: ['113', '--tandem', '--no-post'], label: 'Tandem review', runner: 'claude' })
    const child = h.launch.children.at(-1) as FakeChild
    assert.deepEqual([child.request.command, modelArg(child)], ['claude', 'haiku'])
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
      assert.deepEqual([child.request.command, modelArg(child)], ['hermes', 'acme/loon-7'], label)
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

test('the secondary a tandem records is the tandem launcher\'s default entry, as bin/tandem-secondary ships it', async () => {
  const script = await readFile(join(import.meta.dirname, '..', '..', 'bin', 'tandem-secondary'), 'utf8')
  const first = /^entries="\\\n([^|\n]+)\|([^|\n]+)\|([^|\n]*)\|/m.exec(script)
  assert.ok(first !== null, 'the launcher lists its entries')
  assert.deepEqual({ runner: first[2], model: first[3] }, tandemSecondaryModel)
})
