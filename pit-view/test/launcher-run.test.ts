// test/launcher-run.test.ts
// the launcher end to end with real processes: small fake claude and codex executables on a
// temp PATH read their request, append events, print stream lines and write result.json, so no
// model is ever called and no real runner, gh or review ever starts
import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import type { Run } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { commandRunner, createGh } from '../src/github.ts'
import { claudeInvocation, codexInvocation, createLauncher, createReviewLine, modelLabels, procsFrom, systemFs, systemSpawn } from '../src/launcher.ts'
import { systemTimers } from '../src/poller.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeRemotes, fixtureRunner, ok, tempDir } from './helpers.ts'

// shared by both fakes: the steps, the report and the result a clean --no-post self-review writes
const common = `
const fs = require('node:fs')
const path = require('node:path')
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n')
const at = () => new Date().toISOString().replace(/\\.\\d{3}Z$/, 'Z')
const review = (request) => {
  const dir = /--emit-json=(\\S+)/.exec(request)[1]
  const number = Number(/^[/$]review-pr (\\d+)/.exec(request)[1])
  const step = (name, state, note = null) => fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ at: at(), step: name, state, note }) + '\\n')
  fs.writeFileSync(path.join(dir, 'fake-call.json'), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, request }))
  step('resolveBase', 'started')
  step('resolveBase', 'done')
  step('review', 'started')
  step('review', 'done')
  step('consolidate', 'skipped', 'no tandem review')
  step('writeReport', 'started')
  const report = path.join(process.env.HOME, 'agents', 'output', 'PR-' + number + '.md')
  fs.writeFileSync(report, 'Reviewed commit: \`feat/x\` @ \`f00dfac\`\\n')
  step('writeReport', 'done')
  step('post', 'skipped', 'run with --no-post')
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({
    schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: { repo: '${scenario.repo}', pr: number },
    reviewed: { kind: 'commit', sha: 'f00dfacecafebeefdeadbeef0123456789abcdef' }, verdict: 'clean', recommendation: null, findings: [],
    ci: null, fixAttempts: 0, posted: null, notPostedReason: 'noPost', report: '~/agents/output/PR-' + number + '.md', question: null, error: null,
  }))
  return dir
}
`

const fakeClaude = `${common}
let buffer = ''
let dir = null
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  const end = buffer.indexOf('\\n')
  if (dir !== null || end < 0) return
  const message = JSON.parse(buffer.slice(0, end))
  out({ type: 'system', subtype: 'hook_response' })
  out({ type: 'system', subtype: 'init', session_id: process.argv[process.argv.indexOf('--session-id') + 1] })
  dir = review(message.message.content)
  out({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.42, permission_denials: [] })
})
// Pit View closes stdin once the result is out with nothing in the background; only then does it exit
process.stdin.on('end', () => {
  if (dir !== null) fs.writeFileSync(path.join(dir, 'fake-stdin-closed'), at())
  process.exit(0)
})
`

const fakeCodex = `${common}
// a codex-mode file in the home holding 'resultfirst' makes it print a hermes-style result, with a session id of its own, ahead of thread.started
if (fs.existsSync(path.join(process.env.HOME, 'codex-mode')) && fs.readFileSync(path.join(process.env.HOME, 'codex-mode'), 'utf8').trim() === 'resultfirst') {
  out({ type: 'result', exit_code: 0, session_id: 'h-not-a-codex-session', text: 'done' })
}
out({ type: 'thread.started', thread_id: 'th-fake-1' })
out({ type: 'turn.started' })
review(process.argv[process.argv.length - 1])
out({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })
`

// an executable on PATH named like the runner, running its script with this Node
const install = async (bin: string, name: string, script: string): Promise<void> => {
  await writeFile(join(bin, `${name}.cjs`), script)
  await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, `${name}.cjs`)}" "$@"\n`)
  await chmod(join(bin, name), 0o755)
}

const setup = async (config: Partial<Config> = {}) => {
  const temp = await tempDir()
  const home = await realpath(temp.dir)
  const bin = join(home, 'bin')
  const cwd = join(home, 'dev', 'orbit')
  for (const dir of [bin, cwd, join(home, 'agents', 'output'), join(home, 'agents', 'worktrees')]) await mkdir(dir, { recursive: true })
  await install(bin, 'claude', fakeClaude)
  await install(bin, 'codex', fakeCodex)
  const cache = openCache({ path: ':memory:', clock: { now: () => Date.now() } })
  const changes: Run[] = []
  const lineConfig = () => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', ...config })
  const launcher = createLauncher({
    cache,
    gh: createGh(fixtureRunner().runner),
    git: async () => ok(fakeRemotes(scenario.repo)),
    spawn: systemSpawn,
    fs: systemFs,
    kill: (pid, signal) => process.kill(pid, signal),
    procs: procsFrom(commandRunner('ps')),
    clock: { now: () => Date.now() },
    timers: systemTimers,
    config: lineConfig,
    home,
    stateDir: join(home, '.local', 'state', 'pit-view'),
    // a server started inside an agent session must not pass that session on
    env: { PATH: `${bin}:/usr/bin:/bin`, USER: 'tester', LANG: 'en_US.UTF-8', SSH_AUTH_SOCK: '/var/run/com.apple.launchd.test/Listeners', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'desktop', ANTHROPIC_API_KEY: 'sk-fake' },
    newSessionId: () => '00000000-0000-4000-8000-0000000000e2',
    onWatch: () => {},
    onChange: (run) => changes.push(run),
    line: createReviewLine({ config: lineConfig, timers: systemTimers }),
    pollMs: 50,
    watchedPollMs: 200,
  })
  const cleanup = async (): Promise<void> => {
    await launcher.close()
    cache.close()
    await temp.cleanup()
  }
  return { home, cwd, launcher, cache, changes, cleanup }
}

const request = { repo: scenario.repo, number: 104, command: 'review-pr', args: ['104', '--no-post'], label: 'Self-review' }

const callOf = async (dir: string): Promise<{ argv: string[], cwd: string, env: Record<string, string>, request: string }> =>
  JSON.parse(await readFile(join(dir, 'fake-call.json'), 'utf8'))

const checkEnv = (env: Record<string, string>, home: string): void => {
  assert.equal(env.HOME, home)
  assert.equal(env.USER, 'tester')
  // the child's own git fetch carries the launcher's git config, and no agent socket
  assert.equal(env.GIT_CONFIG_KEY_0, 'url.https://github.com/.insteadOf')
  assert.equal(env.GIT_CONFIG_VALUE_0, 'git@github.com:')
  assert.equal(env.GIT_CONFIG_KEY_1, 'credential.helper')
  assert.equal(env.GIT_CONFIG_VALUE_1, '!gh auth git-credential')
  // a review runs no git hook, whatever the clone's or the owner's config says
  assert.equal(env.GIT_CONFIG_COUNT, '3')
  assert.equal(env.GIT_CONFIG_KEY_2, 'core.hooksPath')
  assert.equal(env.GIT_CONFIG_VALUE_2, '/dev/null')
  assert.equal(env.SSH_AUTH_SOCK, undefined)
  assert.ok(Object.keys(env).every((key) => !key.startsWith('CLAUDE') && !key.startsWith('ANTHROPIC')), Object.keys(env).join(', '))
}

test('a Claude run end to end: stream-json request on stdin, steps, stdin closed on the result, settled done', { timeout: 20_000 }, async () => {
  const h = await setup()
  try {
    const run = await h.launcher.start(request)
    assert.equal(run.status, 'running')
    assert.ok(run.pid !== null && run.pidStartedAt !== null)
    const final = await h.launcher.settled(run.id)
    const dir = join(h.home, '.local', 'state', 'pit-view', 'runs', String(run.id))
    assert.deepEqual([final.status, final.note, final.costUsd], ['done', null, 0.42])
    assert.deepEqual([final.step, final.stepState], ['post', 'skipped'])
    assert.equal(final.result?.schema === 'pit-crew/review-result@1' && final.result.notPostedReason, 'noPost')
    const call = await callOf(dir)
    assert.deepEqual(call.argv, claudeInvocation({
      command: 'review-pr', args: ['104', '--no-post'], cwd: h.cwd, runDir: dir, home: h.home, sessionId: '00000000-0000-4000-8000-0000000000e2', claudeModel: 'sonnet',
      reportsDir: join(h.home, 'agents', 'output'), worktreesDir: join(h.home, 'agents', 'worktrees'),
    }).args)
    assert.equal(call.request, `/review-pr 104 --no-post --emit-json=${dir}`)
    assert.equal(call.cwd, h.cwd)
    checkEnv(call.env, h.home)
    // it exited only because Pit View closed its stdin
    assert.ok((await readFile(join(dir, 'fake-stdin-closed'), 'utf8')).length > 0)
    const recorded = JSON.parse(await readFile(join(dir, 'request.json'), 'utf8'))
    assert.deepEqual([recorded.pid, recorded.pidStartedAt], [run.pid, run.pidStartedAt])
    assert.match(await readFile(join(dir, 'stream.jsonl'), 'utf8'), /"type":"result"/)
    assert.equal(h.changes.at(-1)?.status, 'done')
  } finally {
    await h.cleanup()
  }
})

test('Stop on a real process compares its real start time, and its SIGTERM ends the process', { timeout: 20_000 }, async () => {
  const h = await setup()
  await install(join(h.home, 'bin'), 'claude', 'setInterval(() => {}, 1000)\n')
  let pid: number | null = null
  try {
    const run = await h.launcher.start(request)
    pid = run.pid
    assert.ok(pid !== null && run.pidStartedAt !== null)
    const settled = h.launcher.settled(run.id)
    assert.equal(h.launcher.stop(run.id).status, 'running')
    assert.equal((await settled).status, 'stopped')
    // a comparison that read its own start time as another process's would settle it with the process still running
    assert.throws(() => process.kill(pid as number, 0), (error: NodeJS.ErrnoException) => error.code === 'ESRCH')
    pid = null
  } finally {
    if (pid !== null) process.kill(pid, 'SIGKILL')
    await h.cleanup()
  }
})

test('the real ps gives the same start time text whatever time zone and locale the server runs under', { timeout: 20_000 }, async () => {
  const procs = procsFrom(commandRunner('ps'))
  const saved = { TZ: process.env.TZ, LC_ALL: process.env.LC_ALL }
  const under = async (zone: string, locale: string): Promise<string | null> => {
    process.env.TZ = zone
    process.env.LC_ALL = locale
    return procs.startTime(process.pid)
  }
  try {
    const first = await under('Asia/Tokyo', 'fr_FR.UTF-8')
    assert.ok(first !== null)
    assert.equal(await under('America/Chicago', 'en_US.UTF-8'), first)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('a Claude run carries the configured model on its real command line, sonnet unless the config sets another', { timeout: 20_000 }, async () => {
  const modelOf = (argv: readonly string[]): string | undefined => argv[argv.indexOf('--model') + 1]
  const first = await setup()
  try {
    const run = await first.launcher.start(request)
    await first.launcher.settled(run.id)
    const call = await callOf(join(first.home, '.local', 'state', 'pit-view', 'runs', String(run.id)))
    assert.equal(modelOf(call.argv), 'sonnet')
    // the resumed session keeps its own model, so the resume command carries none
    assert.doesNotMatch((await first.launcher.settled(run.id)).resume ?? '', /--model/)
  } finally {
    await first.cleanup()
  }
  const second = await setup({ agent: { runner: 'claude', claudeModel: 'opus' } })
  try {
    const run = await second.launcher.start(request)
    await second.launcher.settled(run.id)
    const call = await callOf(join(second.home, '.local', 'state', 'pit-view', 'runs', String(run.id)))
    assert.equal(modelOf(call.argv), 'opus')
  } finally {
    await second.cleanup()
  }
})

test('the model a cell shows is the model on the real command line, for Claude and for Codex', { timeout: 20_000 }, async () => {
  const claude = await setup({ agent: { runner: 'claude', claudeModel: 'opus' } })
  try {
    const run = await claude.launcher.start(request)
    await claude.launcher.settled(run.id)
    const call = await callOf(join(claude.home, '.local', 'state', 'pit-view', 'runs', String(run.id)))
    assert.equal(call.argv[call.argv.indexOf('--model') + 1], 'opus')
    assert.equal(modelLabels({ claudeModel: 'opus' }).claude, 'Opus')
  } finally {
    await claude.cleanup()
  }
  const agent = { runner: 'codex' as const, claudeModel: 'sonnet', codexModel: 'gpt-6.1-terra' }
  const codex = await setup({ agent })
  try {
    const run = await codex.launcher.start(request)
    await codex.launcher.settled(run.id)
    const call = await callOf(join(codex.home, '.local', 'state', 'pit-view', 'runs', String(run.id)))
    assert.equal(call.argv[call.argv.indexOf('-m') + 1], modelLabels(agent).codex)
  } finally {
    await codex.cleanup()
  }
})

// what a run records of its models (section 8 of DESIGN.md, Launching runs, Recording the models): the registry id, the runner, the provider and model slug, whether the pinned fallback replaced it, and whether the review ended degraded, in request.json and, with each role's outcome, in the row
const recordedModels = async (h: Awaited<ReturnType<typeof setup>>, id: number) => {
  const dir = join(h.home, '.local', 'state', 'pit-view', 'runs', String(id))
  return { file: JSON.parse(await readFile(join(dir, 'request.json'), 'utf8')).models, row: h.cache.getRun(id)?.models }
}

test('a Claude run records its model in request.json and on its row: the registry id, runner, provider, and slug, no fallback, not degraded', { timeout: 20_000 }, async () => {
  const h = await setup({ agent: { runner: 'claude', claudeModel: 'opus' } })
  try {
    const run = await h.launcher.start(request)
    await h.launcher.settled(run.id)
    const { file, row } = await recordedModels(h, run.id)
    const role = { role: 'reviewer', id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus', fallback: false }
    assert.deepEqual(file, { roles: [role], degraded: false })
    assert.deepEqual(row, { roles: [{ ...role, outcome: null }], degraded: false })
    // nothing in either record can hold a key or a spend figure
    assert.doesNotMatch(JSON.stringify([file, row]), /key|cost|usd|spend/i)
  } finally {
    await h.cleanup()
  }
})

test('a Codex run records its -m model by registry id, and with no -m records the runner\'s own default as no id and no model', { timeout: 20_000 }, async () => {
  const named = await setup({ agent: { runner: 'codex', claudeModel: 'sonnet', codexModel: 'gpt-6.1-terra' } })
  try {
    const run = await named.launcher.start(request)
    await named.launcher.settled(run.id)
    const { file } = await recordedModels(named, run.id)
    assert.deepEqual(file.roles, [{ role: 'reviewer', id: 'gpt-6.1-terra', runner: 'codex', provider: 'openai', model: 'gpt-6.1-terra', fallback: false }])
  } finally {
    await named.cleanup()
  }
  const unnamed = await setup({ agent: { runner: 'codex', claudeModel: 'sonnet' } })
  try {
    const run = await unnamed.launcher.start(request)
    await unnamed.launcher.settled(run.id)
    const { file, row } = await recordedModels(unnamed, run.id)
    assert.deepEqual(file.roles, [{ role: 'reviewer', id: null, runner: 'codex', provider: 'openai', model: null, fallback: false }])
    assert.equal(row?.roles[0]?.id, null)
  } finally {
    await unnamed.cleanup()
  }
})

test('a model that is in no registry entry is recorded by its slug with no id, and the owner\'s registry names the id when it lists the model', { timeout: 20_000 }, async () => {
  const bare = await setup({ agent: { runner: 'claude', claudeModel: 'claude-x-9' } })
  try {
    const run = await bare.launcher.start(request)
    await bare.launcher.settled(run.id)
    assert.deepEqual((await recordedModels(bare, run.id)).file.roles, [{ role: 'reviewer', id: null, runner: 'claude', provider: 'anthropic', model: 'claude-x-9', fallback: false }])
  } finally {
    await bare.cleanup()
  }
  const listed = await setup({ agent: { runner: 'claude', claudeModel: 'claude-x-9' }, models: { registry: [{ id: 'house', runner: 'claude', provider: 'anthropic', model: 'claude-x-9' }] } })
  try {
    const run = await listed.launcher.start(request)
    await listed.launcher.settled(run.id)
    assert.equal((await recordedModels(listed, run.id)).file.roles[0].id, 'house')
  } finally {
    await listed.cleanup()
  }
})

test('a fix or update session is recorded as a session, not a reviewer', { timeout: 20_000 }, async () => {
  const h = await setup()
  try {
    const run = await h.launcher.start({ repo: scenario.repo, number: 104, command: 'update-pr', args: ['104', `--head=${'a'.repeat(40)}`], label: 'Update branch', runner: 'claude' })
    await h.launcher.settled(run.id)
    assert.equal((await recordedModels(h, run.id)).file.roles[0].role, 'session')
  } finally {
    await h.cleanup()
  }
})

// the session id rule (section 8 of DESIGN.md): each runner takes its session id from its own defined event, so a Codex stream's comes from thread.started alone, whatever another runner's event ahead of it says
test('a Codex run takes its session id from thread.started alone: a hermes-style result with a session id ahead of it names no session', { timeout: 20_000 }, async () => {
  const h = await setup({ agent: { runner: 'codex', claudeModel: 'sonnet', codexModel: 'gpt-6.1-terra' } })
  try {
    await writeFile(join(h.home, 'codex-mode'), 'resultfirst\n')
    const run = await h.launcher.start(request)
    const final = await h.launcher.settled(run.id)
    const dir = join(h.home, '.local', 'state', 'pit-view', 'runs', String(run.id))
    assert.match(await readFile(join(dir, 'stream.jsonl'), 'utf8'), /h-not-a-codex-session/)
    assert.deepEqual([final.status, final.sessionId], ['done', 'th-fake-1'])
    assert.match(final.resume ?? '', /^cd ~\/dev\/orbit && codex resume th-fake-1 /)
    assert.ok(!JSON.stringify(final).includes('h-not-a-codex-session'))
  } finally {
    await h.cleanup()
  }
})

test('a Codex run end to end: the $ skill and note as its prompt, the session from thread.started, settled done by its files', { timeout: 20_000 }, async () => {
  const h = await setup({ agent: { runner: 'codex', claudeModel: 'sonnet', codexModel: 'gpt-6.1-terra' } })
  try {
    const run = await h.launcher.start(request)
    const final = await h.launcher.settled(run.id)
    const dir = join(h.home, '.local', 'state', 'pit-view', 'runs', String(run.id))
    assert.deepEqual([final.status, final.note, final.costUsd, final.sessionId], ['done', null, null, 'th-fake-1'])
    assert.match(final.resume ?? '', /^cd ~\/dev\/orbit && codex resume th-fake-1 -m gpt-6\.1-terra -s workspace-write /)
    const call = await callOf(dir)
    assert.deepEqual(call.argv, codexInvocation({
      command: 'review-pr', args: ['104', '--no-post'], cwd: h.cwd, runDir: dir, home: h.home, sessionId: null, claudeModel: 'sonnet', codexModel: 'gpt-6.1-terra',
      reportsDir: join(h.home, 'agents', 'output'), worktreesDir: join(h.home, 'agents', 'worktrees'),
    }).args)
    assert.ok(call.request.startsWith(`$review-pr 104 --no-post --emit-json=${dir}\n\nNote: `))
    checkEnv(call.env, h.home)
  } finally {
    await h.cleanup()
  }
})
