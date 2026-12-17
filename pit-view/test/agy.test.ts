// test/agy.test.ts
// the agy runner (section 8 of DESIGN.md, The agy runner): its command line, its resume line, how its stream folds, and a review it runs through the launcher against a fake agy, with invented data only
import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import type { Run } from '../src/cache.ts'
import { defaultConfig, isRegistryRunner, registryRunners, validateConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { commandRunner, createGh } from '../src/github.ts'
import { agyDirArgs, agyInvocation, createLauncher, createReviewLine, emptyStream, foldStream, LaunchError, procsFrom, reviewOnlyArgs, runners, systemFs, systemSpawn } from '../src/launcher.ts'
import type { LaunchSpec } from '../src/launcher.ts'
import { systemTimers } from '../src/poller.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeRemotes, fixtureRunner, ok, tempDir } from './helpers.ts'

const spec = (over: Partial<LaunchSpec> = {}): LaunchSpec => ({
  command: 'review-pr', args: ['104', '--no-post'], cwd: '/home/tester/dev/orbit', runDir: '/home/tester/.local/state/pit-view/runs/7', home: '/home/tester',
  sessionId: null, claudeModel: 'sonnet', reportsDir: '/home/tester/agents/output', worktreesDir: '/home/tester/agents/worktrees', agyModel: 'gemini-4-neon-medium', ...over,
})

// an invented agy print-mode stream, in the shape agy writes: events named by event, the conversation id first in init and on every later event
const conversation = '0c0ffee0-1234-4abc-8def-00000000a9a1'
const agyStream = [
  { event: 'init', conversation_id: conversation, init: { model: 'gemini-4-neon-medium', cwd: '/home/tester/dev/orbit', tools: ['run_command'], permission_mode: 'request-review', expanded_commands: [{ name: 'review-pr', type: 'skill' }] } },
  { event: 'step_update', conversation_id: conversation, step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } },
  { event: 'step_update', conversation_id: conversation, step_update: { step_index: 1, state: 'ERROR', step_type: 'tool', tool_name: 'run_command', tool_info: { error: { message: 'permission check failed for unsandboxed command: user denied permission' } } } },
  { event: 'result', conversation_id: conversation, result: { conversation_id: conversation, status: 'SUCCESS', response: 'Review written.', num_turns: 4, denied_actions: [{ tool: 'run_command', command: 'gh pr review 104 --approve' }] } },
].map((event) => JSON.stringify(event))

test('an agy run is agy -p with the slash request, the registry entry\'s model, stream-json, and every folder it writes added, and no mode, permission, or key flag', () => {
  const invocation = agyInvocation(spec())
  assert.equal(invocation.command, 'agy')
  assert.deepEqual(invocation.args, [
    '-p', '/review-pr 104 --no-post --emit-json=/home/tester/.local/state/pit-view/runs/7', '--model', 'gemini-4-neon-medium', '--output-format', 'stream-json',
    '--add-dir', '/home/tester/dev/orbit/.git', '--add-dir', '/home/tester/.local/state/pit-view/runs/7', '--add-dir', '/home/tester/agents/output', '--add-dir', '/home/tester/agents/worktrees',
  ])
  assert.equal(invocation.stdin, null)
  assert.equal(invocation.promptFile, undefined)
  assert.ok(!invocation.args.some((arg) => /dangerously|skip-permissions|^--mode$|^--effort$|^--sandbox$|key|token/.test(arg)))
  // a run in a linked worktree adds the git folders the launcher found in place of <cwd>/.git
  assert.deepEqual(agyDirArgs(spec({ gitRoots: ['/home/tester/dev/orbit/.git', '/home/tester/dev/orbit/.git/worktrees/x'] })).slice(0, 4), ['--add-dir', '/home/tester/dev/orbit/.git', '--add-dir', '/home/tester/dev/orbit/.git/worktrees/x'])
  // a spec with no registry entry is no agy launch
  assert.throws(() => agyInvocation(spec({ agyModel: undefined })), /registry/)
})

test('the agy resume line resumes the conversation by id from the run\'s folder, with its model and its folders again, written with ~', () => {
  assert.equal(
    runners.agy.resume('~/dev/orbit', conversation, spec(), '/home/tester'),
    `cd ~/dev/orbit && agy --conversation ${conversation} --model gemini-4-neon-medium --add-dir ~/dev/orbit/.git --add-dir ~/.local/state/pit-view/runs/7 --add-dir ~/agents/output --add-dir ~/agents/worktrees`,
  )
  // an id with a quote or a space is one word to the shell, and a spec with no model resumes on agy's own choice
  assert.match(runners.agy.resume('~/dev/orbit', "a b'c", spec({ agyModel: undefined }), '/home/tester'), /^cd ~\/dev\/orbit && agy --conversation 'a b'\\''c' --add-dir /)
})

test('an agy stream folds into a session id from its init event, no cost, and no denial, whatever its result lists', () => {
  let state = emptyStream()
  for (const line of agyStream) {
    const folded = foldStream(state, line, 'agy')
    assert.equal(folded.closeStdin, false)
    state = folded.state
  }
  assert.equal(state.sessionId, conversation)
  assert.equal(state.costUsd, null)
  assert.deepEqual(state.denials, [])
  assert.equal(state.deniedPosts, null)
  assert.match(state.lastEvent ?? '', /"event":"result"/)
  // an init with an empty id names nothing, and a later init never replaces the first id
  assert.equal(foldStream(emptyStream(), JSON.stringify({ event: 'init', conversation_id: '' }), 'agy').state.sessionId, null)
  assert.equal(foldStream(state, JSON.stringify({ event: 'init', conversation_id: 'other' }), 'agy').state.sessionId, conversation)
})

test('agy is a registry runner like hermes, never the configured default, and a review it starts takes --no-post before the extra-instructions flag', () => {
  assert.deepEqual(registryRunners, ['hermes', 'agy'])
  assert.equal(isRegistryRunner('agy'), true)
  assert.equal(isRegistryRunner('codex'), false)
  assert.throws(() => validateConfig({ ...defaultConfig(), agent: { runner: 'agy' } }), /runner/)
  assert.deepEqual(reviewOnlyArgs('review-pr', ['104', '--extra-instructions']), ['104', '--no-post', '--extra-instructions'])
})

// the fake agy: records what it was called with, prints the invented stream, and writes the steps, the report, and the result a clean --no-post review writes; mode.txt in HOME picks another ending
const fakeAgy = `
const fs = require('node:fs')
const path = require('node:path')
const argv = process.argv.slice(2)
const out = (line) => process.stdout.write(line + '\\n')
const at = () => new Date().toISOString().replace(/\\.\\d{3}Z$/, 'Z')
const mode = fs.readFileSync(path.join(process.env.HOME, 'mode.txt'), 'utf8').trim()
const request = argv[argv.indexOf('-p') + 1]
const dir = /--emit-json=(\\S+)/.exec(request)[1]
fs.writeFileSync(path.join(dir, 'fake-call.json'), JSON.stringify({ argv, cwd: process.cwd(), envKeys: Object.keys(process.env).sort(), request }))
const lines = ${JSON.stringify(agyStream)}
out(lines[0])
if (mode === 'noresult') {
  process.stderr.write('error: the turn ended early\\n')
  process.exit(1)
}
const number = Number(/^\\/review-pr (\\d+)/.exec(request)[1])
const step = (name, state, note = null) => fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ at: at(), step: name, state, note }) + '\\n')
step('resolveBase', 'started'); step('resolveBase', 'done'); step('review', 'started'); step('review', 'done')
step('consolidate', 'skipped', 'no tandem review'); step('writeReport', 'started')
fs.writeFileSync(path.join(process.env.HOME, 'agents', 'output', 'PR-' + number + '.md'), 'Reviewed commit: feat/x @ f00dfac\\n')
step('writeReport', 'done'); step('post', 'skipped', 'run with --no-post')
fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({
  schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: { repo: '${scenario.repo}', pr: number },
  reviewed: { kind: 'commit', sha: 'f00dfacecafebeefdeadbeef0123456789abcdef' }, verdict: 'clean', recommendation: null, findings: [],
  ci: null, fixAttempts: 0, posted: null, notPostedReason: 'noPost', report: '~/agents/output/PR-' + number + '.md', question: null, error: null,
}))
for (const line of lines.slice(1)) out(line)
`

type Setup = { home: string, launcher: ReturnType<typeof createLauncher>, cache: ReturnType<typeof openCache>, runDir: (run: Run) => string, mode: (mode: string) => Promise<void>, cleanup: () => Promise<void> }

const setup = async (config: Partial<Config> = {}): Promise<Setup> => {
  const temp = await tempDir()
  const home = await realpath(temp.dir)
  const bin = join(home, 'bin')
  for (const dir of [bin, join(home, 'dev', 'orbit'), join(home, 'agents', 'output'), join(home, 'agents', 'worktrees')]) await mkdir(dir, { recursive: true })
  await writeFile(join(bin, 'agy.cjs'), fakeAgy)
  await writeFile(join(bin, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, 'agy.cjs')}" "$@"\n`)
  await chmod(join(bin, 'agy'), 0o755)
  const cache = openCache({ path: ':memory:', clock: { now: () => Date.now() } })
  const lineConfig = (): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', ...config })
  const options = {
    cache, gh: createGh(fixtureRunner().runner), git: async () => ok(fakeRemotes(scenario.repo)), spawn: systemSpawn, fs: systemFs, kill: (pid: number, signal: NodeJS.Signals | 0) => process.kill(pid, signal),
    procs: procsFrom(commandRunner('ps')), clock: { now: () => Date.now() }, timers: systemTimers, config: lineConfig, home, stateDir: join(home, '.local', 'state', 'pit-view'),
    env: { PATH: `${bin}:/usr/bin:/bin`, USER: 'tester', LANG: 'en_US.UTF-8', GOOGLE_API_KEY: 'invented-google-key', GEMINI_API_KEY: 'invented-gemini-key' },
    newSessionId: () => '00000000-0000-4000-8000-0000000000e3', onWatch: () => {}, onChange: () => {}, line: createReviewLine({ config: lineConfig, timers: systemTimers }),
    log: () => {}, pollMs: 50, watchedPollMs: 200,
  }
  const launcher = createLauncher(options)
  const mode = (value: string): Promise<void> => writeFile(join(home, 'mode.txt'), value)
  await mode('ok')
  return {
    home, launcher, cache, mode,
    runDir: (run) => join(home, '.local', 'state', 'pit-view', 'runs', String(run.id)),
    cleanup: async () => {
      await launcher.close()
      cache.close()
      await temp.cleanup()
    },
  }
}

const request = { repo: scenario.repo, number: 104, command: 'review-pr', args: ['104'], label: 'Review', runner: 'agy' as const, model: 'gemini-4-carbon-medium' }
// the variables the /bin/sh wrapper in front of the fake adds for itself
const shellAdded: ReadonlySet<string> = new Set(['PWD', 'SHLVL', '_', 'OLDPWD', '__CF_USER_TEXT_ENCODING'])
type Call = { argv: string[], cwd: string, envKeys: string[], request: string }
const callOf = async (dir: string): Promise<Call> => JSON.parse(await readFile(join(dir, 'fake-call.json'), 'utf8')) as Call

test('an agy review starts through the launcher on the registry entry named, review only, in the clone, with the launcher\'s own environment, and ends done with its conversation id and resume line recorded', async () => {
  const h = await setup()
  try {
    const run = await h.launcher.start(request)
    assert.equal(run.runner, 'agy')
    assert.deepEqual(run.args, ['104', '--no-post'])
    assert.equal(run.sessionId, null)
    const final = await h.launcher.settled(run.id)
    assert.equal(final.status, 'done', final.note ?? '')
    const dir = h.runDir(run)
    const call = await callOf(dir)
    assert.deepEqual(call.argv, [
      '-p', `/review-pr 104 --no-post --emit-json=${dir}`, '--model', 'gemini-4-carbon-medium', '--output-format', 'stream-json',
      '--add-dir', join(h.home, 'dev', 'orbit', '.git'), '--add-dir', dir, '--add-dir', join(h.home, 'agents', 'output'), '--add-dir', join(h.home, 'agents', 'worktrees'),
    ])
    assert.equal(call.cwd, join(h.home, 'dev', 'orbit'))
    // agy signs in from its own state under HOME: no key of the server's reaches it
    assert.deepEqual(call.envKeys.filter((name) => !name.startsWith('GIT_CONFIG') && !shellAdded.has(name)), ['HOME', 'LANG', 'PATH', 'USER'])
    // the conversation id from the init event becomes the row's, with its resume line; the stream's denied action failed nothing
    assert.equal(final.sessionId, conversation)
    assert.equal(final.resume, `cd ~/dev/orbit && agy --conversation ${conversation} --model gemini-4-carbon-medium --add-dir ~/dev/orbit/.git --add-dir ${dir.replace(h.home, '~')} --add-dir ~/agents/output --add-dir ~/agents/worktrees`)
    assert.equal(final.note, null)
    assert.deepEqual(final.steps?.map((slot) => [slot.step, slot.state]), [['resolveBase', 'done'], ['review', 'done'], ['consolidate', 'skipped'], ['writeReport', 'done'], ['post', 'skipped']])
    assert.deepEqual(final.models?.roles.map((role) => [role.role, role.id, role.runner, role.provider, role.model]), [['reviewer', 'gemini-4-carbon-medium', 'agy', 'google', 'gemini-4-carbon-medium']])
    assert.equal(final.result?.schema, 'pit-crew/review-result@1')
    assert.notEqual(final.reportHash, null)
    const written = JSON.parse(await readFile(join(dir, 'request.json'), 'utf8')) as { runner: string, args: string[], models: { roles: { provider: string }[] } }
    assert.deepEqual([written.runner, written.args, written.models.roles[0]?.provider], ['agy', ['104', '--no-post'], 'google'])
    assert.doesNotMatch(await readFile(join(dir, 'request.json'), 'utf8'), /invented-(google|gemini)-key/)
  } finally {
    await h.cleanup()
  }
})

test('an agy run that ends with no result fails as noResult and still keeps its conversation id and resume line', async () => {
  const h = await setup()
  try {
    await h.mode('noresult')
    const run = await h.launcher.start(request)
    const final = await h.launcher.settled(run.id)
    assert.equal(final.status, 'failed')
    assert.match(final.note ?? '', /^noResult/)
    assert.equal(final.sessionId, conversation)
    assert.match(final.resume ?? '', new RegExp(`^cd ~/dev/orbit && agy --conversation ${conversation} --model gemini-4-carbon-medium `))
  } finally {
    await h.cleanup()
  }
})

test('agy starts only for an agy entry in the registry: no model, a model that is not in it, and another runner\'s entry are refused before any row exists, and the owner\'s own agy entry is used', async () => {
  const h = await setup({ models: { registry: [{ id: 'mine', runner: 'agy', provider: 'google', model: 'gemini-4-hydrogen-high' }, { id: 'kimi-code', runner: 'hermes', provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code' }] } } as Partial<Config>)
  try {
    for (const model of [undefined, 'ghost', 'opus', 'kimi-code', '', 'gemini-4-hydrogen-high']) {
      const { model: _, ...without } = request
      await assert.rejects(h.launcher.start({ ...without, ...(model === undefined ? {} : { model }) }), (error: unknown) => error instanceof LaunchError && error.code === 'agyModel', String(model))
    }
    assert.deepEqual(h.cache.runsFor(scenario.repo, 104), [])
    // an agy model named on a Claude or Codex start is refused too, so a registry id never picks a runner
    for (const runner of ['claude', 'codex'] as const) {
      await assert.rejects(h.launcher.start({ ...request, runner }), (error: unknown) => error instanceof LaunchError && error.code === 'hermesModel', runner)
    }
    const run = await h.launcher.start({ ...request, model: 'mine' })
    await h.launcher.settled(run.id)
    const call = await callOf(h.runDir(run))
    assert.equal(call.argv[call.argv.indexOf('--model') + 1], 'gemini-4-hydrogen-high')
  } finally {
    await h.cleanup()
  }
})

test('the fix session, the update session, and a review in tandem whose consolidator is on another runner never run under agy, whoever asks', async () => {
  const h = await setup()
  try {
    const cases: [string, string[], string][] = [['fix-pr', ['104'], 'fixRunner'], ['update-pr', ['104', '--head=f00dfacecafebeefdeadbeef0123456789abcdef'], 'updateRunner'], ['review-pr', ['104', '--tandem'], 'tandemRunner']]
    for (const [command, args, code] of cases) {
      await assert.rejects(h.launcher.start({ ...request, command, args }), (error: unknown) => error instanceof LaunchError && error.code === code, command)
    }
    assert.deepEqual(h.cache.runsFor(scenario.repo, 104), [])
  } finally {
    await h.cleanup()
  }
})
