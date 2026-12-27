// test/build-runners.test.ts
// builds of work items on Gemini (agy) and OpenRouter (Hermes) on a started server (section 13 of DESIGN.md, Builds): each is claimed, given a worktree, linked to its session, answered, stopped, found again after a restart, and read as a Claude or Codex build is, and no OpenRouter key is left in anything a Hermes session wrote. No model is ever called, and every key, model, and id here is invented
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { BuildView } from '../src/buildstore.ts'
import type { HeldKeys, KeyHolder } from '../src/keyholder.ts'
import { minute } from '../src/time.ts'
import { body, briefOf, buildBranch, buildDir, buildPr, buildsOf, finish, git, handoffText, itemOf, leaveHandoff, plantKey, post, proveModel, questionResult, resultOf, startBuild, startBuilds, told } from './build-world.ts'
import type { BuildWorld } from './build-world.ts'
import { fakeLaunch, waitFor } from './helpers.ts'

const launchKey = 'sk-or-v1-PLANTEDinventedinventedinvented0a1b2c'
const laterKey = 'sk-or-v1-PLANTEDchangedchangedchangedchanged3d4e5f'
const models = {
  registry: [
    { id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet' },
    { id: 'gem-a', runner: 'agy', provider: 'google', model: 'gem-a-high' },
    { id: 'gem-b', runner: 'agy', provider: 'google', model: 'gem-b-high' },
    { id: 'router-a', runner: 'hermes', provider: 'openrouter', model: 'maker/model-a' },
    { id: 'router-b', runner: 'hermes', provider: 'openrouter', model: 'maker/model-b' },
  ],
  slots: { build: 'sonnet' },
}

// the holder of launch keys, kept in memory for both servers of a restart as its own process keeps them
const memoryHolder = (): KeyHolder & { kept: Map<string, HeldKeys> } => {
  const kept = new Map<string, HeldKeys>()
  return {
    kept,
    hold: async (name, keys) => void kept.set(name, keys),
    fetch: async (name) => kept.get(name) ?? null,
    release: async (name) => void kept.delete(name),
  } as KeyHolder & { kept: Map<string, HeldKeys> }
}

type Runners = BuildWorld & { holder: ReturnType<typeof memoryHolder> }
const withRunners = async (options: Parameters<typeof startBuilds>[0], run: (world: Runners) => Promise<void>): Promise<void> => {
  const holder = memoryHolder()
  const launch = options?.launch ?? fakeLaunch()
  launch.deps.keyHolder = holder
  const world = await startBuilds({ ...options, config: { models, ...options?.config }, launch })
  try {
    await plantKey(world.home, launchKey)
    for (const { runner, provider, model } of models.registry) if (runner === 'hermes') proveModel(world.home, runner, model, provider)
    for (const { runner, model } of models.registry) if (runner === 'agy') proveModel(world.home, runner, model)
    // the world's server getter follows a restart, so it is passed on as it is
    await run(Object.assign(Object.create(world) as BuildWorld, { holder }))
  } finally {
    await world.cleanup()
  }
}
const value = (args: readonly string[], name: string): string | undefined => args[args.indexOf(name) + 1]
const agyInit = (id: string) => ({ event: 'init', conversation_id: id })
const hermesEnd = (id: string) => ({ type: 'result', exit_code: 0, session_id: id, text: 'Done.' })
const childOf = ({ launch, home }: BuildWorld, id: number) => launch.children.find((each) => each.runDir === buildDir(home, id))!
const everyFile = async (dir: string): Promise<string> => (await Promise.all((await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => readFile(join(entry.parentPath, entry.name), 'latin1')))).join('\n')

test('a start on Gemini runs agy in the worktree with the folders it writes, links the conversation it names, and ends as any build does', () => withRunners({}, async (built) => {
  const { server, home, clone, launch, world } = built
  const build = await startBuild(server, { runner: 'agy', model: 'gem-b' })
  assert.deepEqual([build.runner, build.model, build.provider, build.modelSource, build.sessionId, build.resume], ['agy', 'gem-b-high', null, 'picked', null, null])
  const { request } = launch.children[0]!
  const worktree = join(home, 'agents', 'worktrees', 'orbit-feat-fuzzy-customer-search')
  assert.deepEqual([request.command, request.cwd, value(request.args, '--model')], ['agy', worktree, 'gem-b-high'])
  assert.equal(request.args[1], `/build-item 1001 --extra-instructions --emit-json=${buildDir(home, build.id)}`)
  // it writes only the folders it is given, and a linked worktree's git folders are outside it
  const dirs = request.args.filter((_arg, index) => request.args[index - 1] === '--add-dir')
  const real = await git(clone, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  assert.ok(dirs.includes(real) && dirs.includes(buildDir(home, build.id)) && dirs.some((dir) => dir.startsWith(`${real}/worktrees/`)), dirs.join(' '))
  assert.equal(world.tasks.get(1001)!.claimedBy, 'pit-view')
  await childOf(built, build.id).stream(agyInit('invented-conversation-1'))
  await server.builds!.check()
  await server.builds!.retry()
  assert.deepEqual([world.tasks.get(1001)!.claimedSession, world.tasks.get(1001)!.claimedModel], ['invented-conversation-1', 'gem-b-high'])
  assert.ok((await itemOf(server)).links.some((link) => link.kind === 'session' && link.ref === 'agy:invented-conversation-1' && link.origin === 'launch'))
  assert.equal((await buildsOf(server))[0]!.resume, 'cd ~/agents/worktrees/orbit-feat-fuzzy-customer-search && agy --conversation invented-conversation-1 --model gem-b-high')
  const done = await finish(built, build.id, resultOf({ handoff: await leaveHandoff(home, build.id) }))
  assert.deepEqual([done.status, done.pr, done.note], ['done', buildPr, null])
  assert.match((await told(server, world, 2)).at(-1)!, /^The build on Gemini finished in /)
  // nothing of OpenRouter's is asked for a build that has none of its keys
  assert.equal(built.holder.kept.size, 0)
}))

test('a start on OpenRouter runs Hermes on the entry\'s provider and model with its request in a file and no key anywhere it is given, and its session is linked once its end names it', () => withRunners({}, async (built) => {
  const { server, home, launch, world, holder } = built
  const build = await startBuild(server, { runner: 'hermes' })
  assert.deepEqual([build.runner, build.model, build.provider, build.modelSource], ['hermes', 'maker/model-a', 'openrouter', 'registry'])
  const { request } = launch.children[0]!
  assert.deepEqual([request.command, value(request.args, '-p'), value(request.args, '--provider'), value(request.args, '--model')], ['hermes', 'pitview', 'openrouter', 'maker/model-a'])
  const asked = await readFile(value(request.args, '--query-file')!, 'utf8')
  assert.ok(asked.includes(`build-item 1001 --extra-instructions --emit-json=${buildDir(home, build.id)}`))
  assert.match(await briefOf(home, build.id), /Match customer names that are nearly right\./)
  assert.ok(!JSON.stringify([request.args, request.env, asked]).includes(launchKey))
  // its keys are left with a holder of the build's own, for a server that finds it again
  await waitFor(() => holder.kept.has(`builds-${build.id}`))
  await childOf(built, build.id).stream({ type: 'system', session_id: '' }, hermesEnd('invented-session-1'))
  const done = await finish(built, build.id, resultOf({ handoff: await leaveHandoff(home, build.id) }))
  assert.deepEqual([done.status, done.pr, done.sessionId, done.note], ['done', buildPr, 'invented-session-1', null])
  // the session scanners list it with its resume command, so the panel does not
  assert.equal(done.resume, null)
  assert.ok((await itemOf(server)).links.some((link) => link.kind === 'session' && link.ref === 'hermes:invented-session-1' && link.origin === 'launch'))
  assert.match((await told(server, world, 2)).at(-1)!, /^The build on OpenRouter finished in /)
  await waitFor(() => holder.kept.size === 0)
}))

test('an OpenRouter key a session wrote, the one it was started with or the one the files hold by then, is in none of its files, its handoff, its row, or its notes', () => withRunners({}, async (built) => {
  const { server, home, world, logs } = built
  const build = await startBuild(server, { runner: 'hermes' })
  const dir = buildDir(home, build.id)
  const child = childOf(built, build.id)
  await child.stream({ type: 'tool', output: `OPENROUTER_API_KEY=${launchKey}` }, hermesEnd(launchKey))
  await writeFile(join(dir, 'stderr.log'), `auth failed for ${laterKey}\nand ${launchKey.slice(0, 20)}`)
  await plantKey(home, laterKey)
  const done = await finish(built, build.id, resultOf({ summary: `Built with ${launchKey}.`, handoff: await leaveHandoff(home, build.id, `${handoffText}\n${launchKey} ${laterKey}\n`) }))
  // a session id that holds a key names no session
  assert.deepEqual([done.status, done.summary, done.sessionId], ['done', 'Built with [key].', null])
  // the run folder, the stored handoff, and the databases with their logs, as they are on disk
  const all = [await everyFile(join(home, '.local', 'state', 'pit-view')), JSON.stringify(await buildsOf(server)), ...await told(server, world, 2), ...logs].join('\n')
  assert.ok(all.includes('An invented handoff.') && all.includes('Built with [key].'))
  for (const piece of [launchKey, laterKey, launchKey.slice(0, 20)]) assert.ok(!all.includes(piece), piece)
  assert.match(await readFile(join(dir, 'HANDOFF.md'), 'utf8'), /\[key\] \[key\]/)
}))

test('a question on either goes to the session that asked, on the same model, and that session\'s result finishes the build', async () => {
  for (const [runner, event, session, resume] of [['agy', agyInit('invented-conversation-2'), 'invented-conversation-2', '--conversation'], ['hermes', hermesEnd('invented-session-2'), 'invented-session-2', '--resume']] as const) {
    await withRunners({}, async (built) => {
      const { server, home, launch } = built
      const build = await startBuild(server, { runner, model: runner === 'agy' ? 'gem-b' : 'router-b' })
      await childOf(built, build.id).stream(event)
      const asked = await finish(built, build.id, questionResult('An invented question?'))
      assert.deepEqual([asked.status, asked.question], ['needsInput', 'An invented question?'])
      const answer = await post(server, `/api/builds/${build.id}/answer`, { answer: 'The second way.' })
      assert.equal(answer.status, 200, answer.body)
      const next = body<BuildView>(answer)
      assert.deepEqual([next.kind, next.runner, next.model, next.provider, next.sessionId, next.worktree], ['answer', runner, build.model, build.provider, session, build.worktree])
      const { request } = launch.children[1]!
      assert.deepEqual([value(request.args, resume), value(request.args, '--model')], [session, build.model])
      const words = runner === 'agy' ? request.args[1]! : await readFile(value(request.args, '--query-file')!, 'utf8')
      assert.ok(words.includes('The second way.') && words.includes(`--emit-json=${buildDir(home, next.id)}`))
      // Hermes may end a session it resumed under another id, which is then the one to go on from
      if (runner === 'hermes') await childOf(built, next.id).stream(hermesEnd('invented-session-3'))
      const done = await finish(built, next.id, resultOf({ handoff: await leaveHandoff(home, next.id) }))
      assert.deepEqual([done.status, done.sessionId], ['done', runner === 'hermes' ? 'invented-session-3' : session])
    })
  }
})

test('a question whose runner cannot run any more goes to a new session on the agent settings\' provider, with what the last one left', () => withRunners({}, async (built) => {
  const { server, home, launch } = built
  const build = await startBuild(server, { runner: 'agy' })
  await childOf(built, build.id).stream(agyInit('invented-conversation-3'))
  await leaveHandoff(home, build.id)
  await finish(built, build.id, questionResult('An invented question?'))
  launch.deps.runners = async () => ({ agy: 'agy is not installed' })
  const next = body<BuildView>(await post(server, `/api/builds/${build.id}/answer`, { answer: 'Go on.' }))
  assert.deepEqual([next.runner, next.model, next.provider], ['claude', 'sonnet', null])
  assert.notEqual(next.sessionId, 'invented-conversation-3')
  assert.match(await briefOf(home, next.id), /ran on Gemini and stopped with a question[\s\S]*An invented handoff\./)
}))

test('Stop ends a build on either and gives the task back', async () => {
  for (const runner of ['agy', 'hermes']) {
    await withRunners({}, async (built) => {
      const { server, launch, world, holder } = built
      const build = await startBuild(server, { runner })
      const settled = server.builds!.settled(build.id)
      assert.equal((await post(server, `/api/builds/${build.id}/stop`)).status, 200)
      assert.deepEqual([(await settled).status, (await settled).note], ['stopped', 'stopped by you'])
      assert.ok(launch.kills.some((kill) => kill.pid === -launch.children[0]!.pid && kill.signal === 'SIGTERM'))
      await waitFor(() => world.tasks.get(1001)!.claimedBy === null && holder.kept.size === 0)
    })
  }
})

test('a Hermes build found again after a restart is cleared with the key it was started with, though the files hold another by then', () => withRunners({}, async (built) => {
  const { launch, home } = built
  const build = await startBuild(built.server, { runner: 'hermes' })
  await waitFor(() => launch.alive.has(launch.children[0]!.pid) && built.holder.kept.size === 1)
  await built.server.close()
  await plantKey(home, laterKey)
  const server = await built.restart()
  const child = childOf(built, build.id)
  await child.stream({ output: launchKey }, hermesEnd('invented-session-4'))
  await child.result(resultOf({ handoff: await leaveHandoff(home, build.id), summary: `With ${launchKey}` }))
  const settled = server.builds!.settled(build.id)
  launch.alive.delete(child.pid)
  await server.builds!.check()
  assert.deepEqual([(await settled).status, (await settled).summary, (await settled).sessionId], ['done', 'With [key]', 'invented-session-4'])
  assert.ok(!(await everyFile(buildDir(home, build.id))).includes(launchKey))
  await waitFor(() => built.holder.kept.size === 0)
}))

test('a build that ends with no result says what the session said last, with no key in it, and is not moved to another provider', () => withRunners({}, async (built) => {
  const { server, home, launch } = built
  const build = await startBuild(server, { runner: 'hermes' })
  await childOf(built, build.id).stream({ type: 'result', exit_code: 2, session_id: '', error: `refused ${launchKey}` })
  await writeFile(join(buildDir(home, build.id), 'stderr.log'), `Error: the turn limit\n${launchKey}\n`)
  const failed = await finish(built, build.id, null)
  assert.equal(failed.status, 'failed')
  assert.match(failed.note!, /^noResult: .*; last event: .*refused \[key\].*; stderr: Error: the turn limit \| \[key\]$/)
  assert.equal(launch.children.length, 1)
}))

test('the status check of a quiet Hermes build is sent the end of its output with no key in it', () => withRunners({}, async (built) => {
  const { server, time, checks } = built
  const build = await startBuild(server, { runner: 'hermes' })
  await childOf(built, build.id).stream({ output: `${'x'.repeat(200)} ${launchKey}` })
  const settled = server.builds!.settled(build.id)
  checks.word = 'stuck'
  for (let wake = 0; checks.count === 0 && wake < 40; wake++) {
    time.advance(minute / 2)
    await new Promise((resume) => setTimeout(resume, 4))
  }
  assert.equal(checks.count, 1)
  assert.ok(checks.sent[0]!.includes('[key]') && !checks.sent[0]!.includes(launchKey))
  assert.match((await settled).note!, /^stalled: a status check found it stuck/)
}))

test('a start on a runner that cannot run, or with no model of its own, is refused with nothing claimed', async () => {
  await withRunners({ runners: { agy: 'agy is not installed' } }, async (built) => {
    await writeFile(join(built.home, '.hermes', 'profiles', 'pitview', '.env'), 'OTHER=1\n')
    assert.match((await post(built.server, '/api/work/1001/start', { runner: 'agy' })).body, /agy is not installed\. Nothing was started/)
    assert.match((await post(built.server, '/api/work/1001/start', { runner: 'hermes' })).body, /Hermes is unavailable: .*Nothing was started/)
    assert.deepEqual([built.launch.children.length, built.world.tasks.get(1001)!.claims.length], [0, 0])
  })
  await withRunners({ config: { models: { registry: models.registry.slice(0, 1), slots: { build: 'sonnet' } } } }, async (built) => {
    for (const runner of ['agy', 'hermes']) {
      const refused = await post(built.server, '/api/work/1001/start', { runner })
      assert.deepEqual([refused.status, /the model registry has no (Gemini|OpenRouter) model/.test(refused.body)], [422, true])
    }
    assert.equal(built.world.tasks.get(1001)!.claims.length, 0)
  })
})
