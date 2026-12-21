// test/tandem-launch.test.ts
// a review in tandem end to end with real processes: the launcher spawns the real conductor process, which spawns small fake claude and codex executables on a temp PATH as reviewers and as the consolidator. No model is ever called, and nothing reaches GitHub
import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import type { Run } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { commandRunner, createGh } from '../src/github.ts'
import { createLauncher, createReviewLine, LaunchError, procsFrom, systemFs, systemSpawn } from '../src/launcher.ts'
import { openReportStore } from '../src/reportstore.ts'
import { systemTimers } from '../src/poller.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeRemotes, fixtureRunner, ok, tempDir } from './helpers.ts'

const pin = 'f00dfacecafebeefdeadbeef0123456789abcdef'

// what every fake does with its request: a reviewer writes its draft and its result, the consolidator reads drafts.json and writes the report, its record, and its result; a fail-<runner> file in the home folder makes that runner's reviewer end with nothing
const common = `
const fs = require('node:fs')
const path = require('node:path')
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n')
const handle = (request) => {
  const dir = /--emit-json=(\\S+)/.exec(request)[1]
  const number = Number(/^[/$]review-pr (\\d+)/.exec(request)[1])
  fs.appendFileSync(path.join(process.env.HOME, 'calls.log'), request.split('\\n')[0] + '\\n')
  const result = (patch) => fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({
    schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: { repo: '${scenario.repo}', pr: number },
    reviewed: { kind: 'commit', sha: '${pin}' }, verdict: 'clean', recommendation: null, findings: [],
    ci: null, fixAttempts: 0, posted: null, notPostedReason: 'noPost', report: '~/agents/output/PR-' + number + '.md', question: null, error: null, ...patch,
  }))
  const reviewer = /--reviewer=(\\S+)@([0-9a-f]+)/.exec(request)
  if (reviewer !== null) {
    if (fs.existsSync(path.join(process.env.HOME, 'fail-' + path.basename(process.argv[1], '.cjs')))) process.exit(3)
    // fail-dir-<slot>-<attempt> fails that one attempt, whatever its runner
    if (fs.existsSync(path.join(process.env.HOME, 'fail-dir-' + path.basename(dir)))) process.exit(3)
    // hang-dir-<slot>-<attempt> leaves that attempt running forever, deaf to SIGTERM, with its pid on record
    if (fs.existsSync(path.join(process.env.HOME, 'hang-dir-' + path.basename(dir)))) {
      process.on('SIGTERM', () => {})
      fs.writeFileSync(path.join(process.env.HOME, 'hung-' + path.basename(dir) + '.pid'), String(process.pid))
      setInterval(() => {}, 1000)
      return 'hang'
    }
    fs.writeFileSync(path.join(dir, 'draft.md'), 'Reviewed commit: \`feat/x\` @ \`' + reviewer[2].slice(0, 7) + '\`\\n\\n## Summary\\n\\nNo actionable findings.\\n\\n## Findings\\n\\nNo actionable findings.\\n')
    result({ report: null })
    return
  }
  const consolidate = /--consolidate=(\\S+)/.exec(request)
  if (consolidate !== null) {
    const drafts = JSON.parse(fs.readFileSync(path.join(consolidate[1], 'drafts.json'), 'utf8'))
    const missing = drafts.missing.length === 0 ? '' : ' One draft is missing, so this rests on a single review.'
    fs.writeFileSync(path.join(process.env.HOME, 'agents', 'output', 'PR-' + number + '.md'), 'Reviewed commit: \`feat/x\` @ \`f00dfac\`\\n\\n## Summary\\n\\nNo actionable findings.' + missing + '\\n')
    fs.writeFileSync(path.join(dir, 'consolidation.json'), JSON.stringify({ schema: 'pit-view/consolidation@1', findings: [] }))
    result({})
  }
}
`

const fakeClaude = `${common}
let buffer = ''
let done = false
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  const end = buffer.indexOf('\\n')
  if (done || end < 0) return
  done = true
  out({ type: 'system', subtype: 'init', session_id: process.argv[process.argv.indexOf('--session-id') + 1] })
  if (handle(JSON.parse(buffer.slice(0, end)).message.content) === 'hang') return
  out({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, permission_denials: [] })
})
process.stdin.on('end', () => process.exit(0))
`

const fakeCodex = `${common}
out({ type: 'thread.started', thread_id: 'th-fake-1' })
handle(process.argv[process.argv.length - 1])
out({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })
`

const install = async (bin: string, name: string, script: string): Promise<void> => {
  await writeFile(join(bin, `${name}.cjs`), script)
  await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, `${name}.cjs`)}" "$@"\n`)
  await chmod(join(bin, name), 0o755)
}

const setup = async (config: Partial<Config> = {}, failing: readonly string[] = [], marks: readonly string[] = []) => {
  const temp = await tempDir()
  const home = await realpath(temp.dir)
  const bin = join(home, 'bin')
  const cwd = join(home, 'dev', 'orbit')
  for (const dir of [bin, cwd, join(home, 'agents', 'output'), join(home, 'agents', 'worktrees')]) await mkdir(dir, { recursive: true })
  await install(bin, 'claude', fakeClaude)
  await install(bin, 'codex', fakeCodex)
  for (const runner of failing) await writeFile(join(home, `fail-${runner}`), '')
  for (const mark of marks) await writeFile(join(home, mark), '')
  const cache = openCache({ path: ':memory:', clock: { now: () => Date.now() } })
  const changes: Run[] = []
  const lineConfig = (): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', conductorWakeSeconds: 5, ...config })
  let sessions = 0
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
    env: { PATH: `${bin}:/usr/bin:/bin`, USER: 'tester', LANG: 'en_US.UTF-8' },
    newSessionId: () => `00000000-0000-4000-8000-00000000000${sessions += 1}`,
    onWatch: () => {},
    onChange: (run) => changes.push(run),
    line: createReviewLine({ config: lineConfig, timers: systemTimers }),
    pollMs: 50,
    watchedPollMs: 200,
  })
  const runDir = (id: number): string => join(home, '.local', 'state', 'pit-view', 'runs', String(id))
  const cleanup = async (): Promise<void> => {
    await launcher.close()
    cache.close()
    await temp.cleanup()
  }
  return { home, cwd, launcher, cache, changes, runDir, cleanup }
}

const tandemRequest = { repo: scenario.repo, number: 104, command: 'review-pr', args: ['104', '--tandem', '--no-post'], label: 'Tandem self-review', head: pin }

test('a review in tandem runs the conductor in the run\'s place: two reviewers on two runners, one consolidator, and each role recorded with its outcome', { timeout: 60_000 }, async () => {
  const h = await setup({ models: { slots: { review: ['sonnet', 'gpt-6.1-terra'] } } })
  try {
    const run = await h.launcher.start({ ...tandemRequest, runner: 'claude' })
    const settled = await h.launcher.settled(run.id)
    assert.equal(settled.status, 'done', settled.note ?? '')
    const dir = h.runDir(run.id)
    const request = JSON.parse(await readFile(join(dir, 'request.json'), 'utf8'))
    // the run's process is the conductor, never a runner's command line
    assert.equal(request.argv[0], process.execPath)
    assert.match(request.argv[1], /src\/conductmain\.ts$/)
    assert.equal(request.argv[2], dir)
    const calls = (await readFile(join(h.home, 'calls.log'), 'utf8')).trim().split('\n').sort()
    assert.deepEqual(calls.map((call) => call.replace(dir, '<run>').replace(dir, '<run>').replace(dir, '<run>')), [
      '$review-pr 104 --reviewer=<run>/reviewers/2-1@' + pin + ' --no-post --emit-json=<run>/reviewers/2-1',
      '/review-pr 104 --consolidate=<run> --no-post --emit-json=<run>/consolidator',
      '/review-pr 104 --reviewer=<run>/reviewers/1-1@' + pin + ' --no-post --emit-json=<run>/reviewers/1-1',
    ])
    const roles = [
      { role: 'reviewer', slot: 1, attempt: 1, id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet', fallback: false },
      { role: 'reviewer', slot: 2, attempt: 1, id: 'gpt-6.1-terra', runner: 'codex', provider: 'openai', model: 'gpt-6.1-terra', fallback: false },
      { role: 'consolidator', slot: null, attempt: 1, id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet', fallback: false },
    ]
    assert.deepEqual(h.cache.getRun(run.id)?.models, { roles: roles.map((role) => ({ ...role, outcome: 'done' })), degraded: false })
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'request.json'), 'utf8')).models, { roles: roles.map((role) => ({ ...role, outcome: 'done' })), degraded: false })
    assert.equal(settled.result?.schema === 'pit-crew/review-result@1' ? settled.result.notPostedReason : null, 'noPost')
  } finally {
    await h.cleanup()
  }
})

test('a reviewer that fails, and whose retry on the pinned fallback cannot run, leaves a degraded review that is never posted, recorded role by role', { timeout: 60_000 }, async () => {
  // Hermes is not installed here, so the pinned fallback cannot start
  const h = await setup({ models: { slots: { review: ['sonnet', 'gpt-6.1-terra'] } } }, ['codex'])
  try {
    const run = await h.launcher.start({ ...tandemRequest, args: ['104', '--tandem'], label: 'Tandem review', runner: 'claude' })
    const settled = await h.launcher.settled(run.id)
    assert.equal(settled.status, 'done', settled.note ?? '')
    assert.equal(settled.result?.schema === 'pit-crew/review-result@1' ? settled.result.notPostedReason : null, 'degraded')
    assert.equal(settled.result?.schema === 'pit-crew/review-result@1' ? settled.result.posted : 'posted', null)
    const models = h.cache.getRun(run.id)?.models
    assert.equal(models?.degraded, true)
    assert.deepEqual(models?.roles.map((role) => [role.role, role.slot, role.attempt, role.id, role.fallback, role.outcome]), [
      ['reviewer', 1, 1, 'sonnet', false, 'done'],
      ['reviewer', 2, 1, 'gpt-6.1-terra', false, 'failed'],
      ['reviewer', 2, 2, 'kimi-code', true, 'failed'],
      ['consolidator', null, 1, 'sonnet', false, 'done'],
    ])
    const calls = await readFile(join(h.home, 'calls.log'), 'utf8')
    assert.doesNotMatch(calls, /--post-checked/)
  } finally {
    await h.cleanup()
  }
})

test('Retry on a degraded review\'s failed reviewer runs only that reviewer on the same pinned commit, reuses the surviving draft, and consolidates again; a review that is not degraded, or a head that moved, is refused', { timeout: 60_000 }, async () => {
  const h = await setup({ models: { slots: { review: ['sonnet', 'gpt-6.1-terra'] } } }, ['codex'])
  try {
    const degraded = await h.launcher.start({ ...tandemRequest, runner: 'claude' })
    await h.launcher.settled(degraded.id)
    assert.equal(h.cache.getRun(degraded.id)?.models?.degraded, true)
    // Codex works again, and the owner retries the reviewer that failed
    await rm(join(h.home, 'fail-codex'))
    await writeFile(join(h.home, 'calls.log'), '')
    const retry = await h.launcher.start({ ...tandemRequest, runner: 'claude', retryOf: degraded.id })
    const settled = await h.launcher.settled(retry.id)
    assert.equal(settled.status, 'done', settled.note ?? '')
    const dir = h.runDir(retry.id)
    const calls = (await readFile(join(h.home, 'calls.log'), 'utf8')).trim().split('\n').sort()
    assert.deepEqual(calls.map((call) => call.replaceAll(dir, '<run>')), [
      '$review-pr 104 --reviewer=<run>/reviewers/2-1@' + pin + ' --no-post --emit-json=<run>/reviewers/2-1',
      '/review-pr 104 --consolidate=<run> --no-post --emit-json=<run>/consolidator',
    ])
    const models = h.cache.getRun(retry.id)?.models
    assert.deepEqual(models?.roles.map((role) => [role.role, role.slot, role.attempt, role.id, role.outcome]), [
      ['reviewer', 1, 1, 'sonnet', 'done'],
      ['reviewer', 2, 1, 'gpt-6.1-terra', 'done'],
      ['consolidator', null, 1, 'sonnet', 'done'],
    ])
    assert.equal(models?.degraded, false)
    assert.equal(await readFile(join(dir, 'reviewers', '1-1', 'draft.md'), 'utf8'), await readFile(join(h.runDir(degraded.id), 'reviewers', '1-1', 'draft.md'), 'utf8'))
    // a review that is not degraded has nothing to retry, and a head that moved needs a new review
    await assert.rejects(h.launcher.start({ ...tandemRequest, runner: 'claude', retryOf: retry.id }), (error: unknown) => error instanceof LaunchError && error.code === 'notRetryable')
    await assert.rejects(h.launcher.start({ ...tandemRequest, runner: 'claude', retryOf: degraded.id, head: 'ab'.repeat(20) }), (error: unknown) => error instanceof LaunchError && error.code === 'notRetryable')
  } finally {
    await h.cleanup()
  }
})

test('Retry keeps the degraded run\'s own pair of reviewers: a secondary picked on its confirmation runs again on that model, not on the review pair\'s secondary in the settings', { timeout: 60_000 }, async () => {
  const h = await setup({ models: { slots: { review: ['sonnet', 'gpt-6.1-terra'] } } }, ['codex'])
  try {
    // the owner picked gpt-6.1-sol as the second reviewer for this run alone; Codex fails, so the review is degraded
    const picked = { id: 'gpt-6.1-sol', runner: 'codex' as const, provider: 'openai', model: 'gpt-6.1-sol', notice: null, source: 'override' as const }
    const slotChoice = { source: 'slot' as const, notice: null, id: 'sonnet', provider: 'anthropic', model: 'sonnet', runner: 'claude' as const }
    const degraded = await h.launcher.start({ ...tandemRequest, runner: 'claude', choice: { ...slotChoice, secondary: picked } })
    await h.launcher.settled(degraded.id)
    assert.equal(h.cache.getRun(degraded.id)?.models?.degraded, true)
    assert.deepEqual(h.cache.getRun(degraded.id)?.models?.roles.filter((role) => role.slot === 2 && role.attempt === 1).map((role) => role.id), ['gpt-6.1-sol'])
    await rm(join(h.home, 'fail-codex'))
    // the Retry the server builds carries the settings' secondary in its choice, as every start without a pick does; the retry reads the run's own record instead
    const settings = { id: 'gpt-6.1-terra', runner: 'codex' as const, provider: 'openai', model: 'gpt-6.1-terra', notice: null }
    const retry = await h.launcher.start({ ...tandemRequest, runner: 'claude', retryOf: degraded.id, choice: { ...slotChoice, secondary: settings } })
    const settled = await h.launcher.settled(retry.id)
    assert.equal(settled.status, 'done', settled.note ?? '')
    assert.deepEqual(h.cache.getRun(retry.id)?.models?.roles.map((role) => [role.role, role.slot, role.id, role.outcome]), [
      ['reviewer', 1, 'sonnet', 'done'],
      ['reviewer', 2, 'gpt-6.1-sol', 'done'],
      ['consolidator', null, 'sonnet', 'done'],
    ])
  } finally {
    await h.cleanup()
  }
})

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('Stop on a review in tandem leaves no reviewer behind: the conductor waits for every child group, killing one that ignores SIGTERM, before it ends', { timeout: 60_000 }, async () => {
  const h = await setup({ models: { slots: { review: ['sonnet', 'gpt-6.1-terra'] } } }, [], ['hang-dir-1-1'])
  let hung: number | null = null
  try {
    const run = await h.launcher.start({ ...tandemRequest, runner: 'claude' })
    const pidFile = join(h.home, 'hung-1-1.pid')
    for (let waited = 0; hung === null && waited < 20_000; waited += 50) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
      hung = await readFile(pidFile, 'utf8').then(Number, () => null)
    }
    assert.ok(hung !== null && isAlive(hung), 'the deaf reviewer is running')
    h.launcher.stop(run.id)
    const settled = await h.launcher.settled(run.id)
    assert.equal(settled.status, 'stopped')
    // the conductor ended only once its children had, so nothing it started outlives the run or its slot
    assert.equal(isAlive(hung), false, 'the reviewer that ignored SIGTERM is gone')
  } finally {
    if (hung !== null && isAlive(hung)) process.kill(hung, 'SIGKILL')
    await h.cleanup()
  }
})

test('Retry after a fallback keeps the reused draft\'s provenance: the attempt, the fallback flag, and the model that wrote it, in request.json, the run\'s models, and its reports row', { timeout: 60_000 }, async () => {
  // reviewer 1 fails on its own model and its retry on the pinned fallback (opus, here) writes its draft; reviewer 2 fails twice, so the review is degraded
  const h = await setup({ models: { fallback: 'opus', slots: { review: ['sonnet', 'gpt-6.1-terra'] } } }, [], ['fail-dir-1-1', 'fail-dir-2-1', 'fail-dir-2-2'])
  try {
    const degraded = await h.launcher.start({ ...tandemRequest, runner: 'claude' })
    await h.launcher.settled(degraded.id)
    const before = h.cache.getRun(degraded.id)?.models
    assert.equal(before?.degraded, true)
    assert.deepEqual(before?.roles.filter((role) => role.slot === 1).map((role) => [role.attempt, role.id, role.fallback, role.outcome]), [[1, 'sonnet', false, 'failed'], [2, 'opus', true, 'done']])
    // reviewer 2 works again, and the owner retries it
    await rm(join(h.home, 'fail-dir-2-1'))
    const retry = await h.launcher.start({ ...tandemRequest, runner: 'claude', retryOf: degraded.id })
    const settled = await h.launcher.settled(retry.id)
    assert.equal(settled.status, 'done', settled.note ?? '')
    const dir = h.runDir(retry.id)
    const reused = ['reviewer', 1, 2, 'opus', 'claude', 'opus', true]
    const models = h.cache.getRun(retry.id)?.models
    assert.deepEqual(models?.roles.map((role) => [role.role, role.slot, role.attempt, role.id, role.runner, role.model, role.fallback]), [reused, ['reviewer', 2, 1, 'gpt-6.1-terra', 'codex', 'gpt-6.1-terra', false], ['consolidator', null, 1, 'sonnet', 'claude', 'sonnet', false]])
    const request = JSON.parse(await readFile(join(dir, 'request.json'), 'utf8')) as { models: { roles: { role: string, slot: number | null, attempt: number, id: string, runner: string, model: string, fallback: boolean }[] } }
    assert.deepEqual(request.models.roles.filter((role) => role.slot === 1).map((role) => [role.role, role.slot, role.attempt, role.id, role.runner, role.model, role.fallback]), [reused])
    assert.equal(await readFile(join(dir, 'reviewers', '1-2', 'draft.md'), 'utf8'), await readFile(join(h.runDir(degraded.id), 'reviewers', '1-2', 'draft.md'), 'utf8'))
    const store = openReportStore({ db: h.cache.db, clock: { now: () => Date.now() }, home: h.home })
    const rows = await store.ingestRun(h.cache.getRun(retry.id)!, { repo: scenario.repo, reportsDir: join(h.home, 'agents', 'output'), facts: () => ({ state: 'open', closedAt: null, own: true, headRef: 'feat/x' }) })
    const draft = rows.find((row) => row.role === 'reviewer' && row.slot === 1)
    assert.deepEqual([draft?.attempt, draft?.fallback, draft?.modelId, draft?.runner, draft?.fileName], [2, true, 'opus', 'claude', 'reviewers/1-2/draft.md'])
  } finally {
    await h.cleanup()
  }
})
