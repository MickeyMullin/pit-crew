// test/resume-session.test.ts
// a re-review resumes the PR's latest review session (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session): the lookup, the runner and model it keeps, the message it sends, every reason it starts fresh instead, and what it records. Fake runners and spawns only, invented data only, and no real session file is ever read
import assert from 'node:assert/strict'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { mkdir, open, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import type { NewRun, Run } from '../src/cache.ts'
import { defaultConfig, defaultResumeSessionLimitMb, resumeLimitBytes, validateConfig } from '../src/config.ts'
import type { Config, RunRunner } from '../src/config.ts'
import { createGh } from '../src/github.ts'
import { answerRequest } from '../src/answers.ts'
import { conductorFile, createLauncher, createReviewLine, earlierSessionOf, resumeMessage, systemFs } from '../src/launcher.ts'
import type { LauncherFs, SessionFile, StartRequest } from '../src/launcher.ts'
import type { HermesState } from '../src/openrouter.ts'
import { toConfig, toForm } from '../public/settings-form.ts'
import { scenario } from './fixtures/scenario.ts'
import { autoReviewOn, fakeLaunch, fakeTime, fixtureRunner, reviewResult, tempDir } from './helpers.ts'
import type { FakeChild, FakeLaunch } from './helpers.ts'

const megabyte = 1024 * 1024
const earlierSession = '11111111-2222-4333-8444-555555555555'
const newSession = '00000000-0000-4000-8000-000000000001'
const earlierHead = 'abcdef0123456789abcdef0123456789abcdef01'

const baseConfig = (): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', maxConcurrentReviews: 5, autoReview: autoReviewOn() })

type Lookup = { runner: RunRunner, run: Pick<Run, 'id' | 'sessionId' | 'cwd'> }

// the review engine with fake processes, a fake session-file lookup that never reads ~/.claude, and Hermes as the test says
const harness = async ({ config = {}, files = new Map<string, number>(), hermes = { available: true, reason: null }, wrapSpawn, fs = {} }: { config?: Partial<Config>, files?: Map<string, number>, hermes?: HermesState, wrapSpawn?: (spawn: FakeLaunch['deps']['spawn']) => FakeLaunch['deps']['spawn'], fs?: Partial<LauncherFs> } = {}) => {
  const temp = await tempDir()
  const home = await realpath(temp.dir)
  await mkdir(join(home, 'agents', 'output'), { recursive: true })
  await mkdir(join(home, 'agents', 'worktrees'), { recursive: true })
  const time = fakeTime()
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const settings = { current: { ...baseConfig(), ...config } }
  const stateDir = join(home, '.local', 'state', 'pit-view')
  const launch = fakeLaunch({ fs })
  const lookups: Lookup[] = []
  const options = {
    cache,
    gh: createGh(fixtureRunner().runner),
    git: launch.deps.git,
    spawn: wrapSpawn === undefined ? launch.deps.spawn : wrapSpawn(launch.deps.spawn),
    fs: launch.deps.fs,
    kill: launch.deps.kill,
    procs: launch.deps.procs,
    clock: time.clock,
    timers: time.timers,
    config: () => settings.current,
    home,
    stateDir,
    env: launch.deps.env,
    newSessionId: launch.deps.newSessionId,
    onWatch: () => {},
    onChange: () => {},
    // the session file of an earlier run, by its session id: a size when the test made one, nothing otherwise
    sessionFile: async (runner: RunRunner, run: Pick<Run, 'id' | 'sessionId' | 'cwd'>): Promise<SessionFile | null> => {
      lookups.push({ runner, run })
      const bytes = run.sessionId === null ? undefined : files.get(run.sessionId)
      return bytes === undefined ? null : { path: `/invented/sessions/${run.sessionId}.jsonl`, bytes }
    },
    hermes: async () => hermes,
  }
  // a launcher over the same cache and folders, as a server started again makes
  const make = () => createLauncher({ ...options, line: createReviewLine({ config: options.config, timers: time.timers }) })
  const runs = make()
  const requestFile = async (id: number): Promise<Record<string, unknown>> => JSON.parse(await readFile(join(stateDir, 'runs', String(id), 'request.json'), 'utf8')) as Record<string, unknown>
  const cleanup = async (): Promise<void> => {
    await runs.close()
    cache.close()
    await temp.cleanup()
  }
  return { home, cache, runs, settings, launch, lookups, stateDir, requestFile, make, cleanup }
}

type Harness = Awaited<ReturnType<typeof harness>>

// an earlier run of a PR, as the cache holds it once it ended: a single-runner review-pr on Claude by default, whose session exists, with the models it recorded
const seed = (h: Harness, patch: Partial<NewRun> = {}): Run => {
  const number = patch.number ?? 106
  return h.cache.createRun({
    repo: scenario.repo, number, command: 'review-pr', args: [String(number)], label: 'Review', runner: 'claude', cwd: '~/agents/worktrees/run-gone',
    sessionId: earlierSession, pid: 4321, pidStartedAt: 'start-4321', startedAt: '2026-10-20T10:00:00.000Z', lastStepAt: null, step: null, stepState: null,
    finishedAt: '2026-10-20T10:20:00.000Z', status: 'done', result: reviewResult({ target: { repo: scenario.repo, pr: number }, reviewed: { kind: 'commit', sha: earlierHead } }) as unknown as Run['result'], note: null, costUsd: 0.5,
    resume: `cd ~/agents/worktrees/run-gone && claude --resume ${earlierSession}`, posting: false,
    models: { roles: [{ role: 'reviewer', id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus', fallback: false, outcome: null }], degraded: false },
    ...patch,
  }, (id) => `~/.local/state/pit-view/runs/${id}`)
}

const review = (number: number, patch: Partial<StartRequest> = {}): StartRequest =>
  ({ repo: scenario.repo, number, command: 'review-pr', args: [String(number)], label: 'Re-review', runner: 'claude', ...patch })

// the one user message a Claude run was sent
const sentText = (child: FakeChild): string => {
  const line = child.writes[0] ?? ''
  return (JSON.parse(line) as { message: { content: string } }).message.content
}

const count = (args: readonly string[], word: string): number => args.filter((arg) => arg === word).length

test('a first review, with no earlier session, starts exactly as before: the same argv byte for byte and the same message, and records that it started fresh with no earlier review session', async () => {
  const h = await harness()
  try {
    const run = await h.runs.start(review(113, { label: 'Review' }))
    const child = h.launch.children[0]!
    const dir = join(h.stateDir, 'runs', String(run.id))
    assert.equal(child.request.command, 'claude')
    assert.deepEqual(child.request.args, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'sonnet', '--session-id', newSession, '--permission-mode', 'auto', '--add-dir', join(h.home, 'agents')])
    assert.equal(sentText(child), `/review-pr 113 --emit-json=${dir}`)
    assert.deepEqual(run.sessionStart, { mode: 'fresh', reason: 'no earlier review session', fromRun: null })
    assert.deepEqual((await h.requestFile(run.id)).sessionStart, run.sessionStart)
    // nothing was looked for, since nothing earlier names a session
    assert.deepEqual(h.lookups, [])
  } finally {
    await h.cleanup()
  }
})

test('a self-review whose PR has no earlier review session starts fresh as before, though a fix, an update, a relevancy check, a Dependabot review, and a stack review of it each hold a session', async () => {
  const h = await harness({ files: new Map([[earlierSession, 1000]]) })
  try {
    for (const command of ['fix-pr', 'update-pr', 'relevancy-pr', 'review-dependabot', 'review-stack']) seed(h, { number: 104, command, args: ['104'] })
    const run = await h.runs.start(review(104, { args: ['104', '--no-post'], label: 'Self-review' }))
    const child = h.launch.children[0]!
    assert.equal(count(child.request.args, '--resume'), 0)
    assert.equal(sentText(child), `/review-pr 104 --no-post --emit-json=${join(h.stateDir, 'runs', String(run.id))}`)
    assert.deepEqual(run.sessionStart, { mode: 'fresh', reason: 'no earlier review session', fromRun: null })
  } finally {
    await h.cleanup()
  }
})

test('the lookup takes the newest earlier review-pr run that has a session, whatever its status and runner, and never a fix, update, relevancy, Dependabot, or stack run, nor a row that never started a process', async () => {
  const h = await harness()
  try {
    const older = seed(h, { sessionId: 'older-session' })
    const failed = seed(h, { status: 'failed', note: 'noResult: exit 1', result: null, runner: 'codex', sessionId: 'failed-session', resume: 'cd ~/dev/orbit && codex resume failed-session' })
    for (const command of ['fix-pr', 'update-pr', 'relevancy-pr', 'review-dependabot', 'review-stack']) seed(h, { command, args: ['106'], sessionId: `${command}-session` })
    // a row queued and then stopped holds the Claude session id Pit View chose in advance, which names no session
    seed(h, { status: 'stopped', pid: null, resume: null, sessionId: 'never-started' })
    const runs = h.cache.runsFor(scenario.repo, 106)
    assert.equal(earlierSessionOf(runs)?.id, failed.id)
    // and never the run being started
    assert.equal(earlierSessionOf(runs, failed.id)?.id, older.id)
    assert.equal(earlierSessionOf([]), null)
  } finally {
    await h.cleanup()
  }
})

test('a re-review on Claude resumes the earlier session as a fork from the new run\'s own folder, keeping the earlier model over the current setting, and records its own new session id and resume command', async () => {
  const h = await harness({ files: new Map([[earlierSession, 2 * megabyte]]) })
  try {
    const earlier = seed(h)
    const run = await h.runs.start(review(106))
    const child = h.launch.children[0]!
    assert.equal(child.request.command, 'claude')
    assert.deepEqual(child.request.args, ['-p', '--resume', earlierSession, '--fork-session', '--session-id', newSession, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'opus', '--permission-mode', 'auto', '--add-dir', join(h.home, 'agents')])
    assert.equal(child.request.cwd, join(h.home, 'dev', 'orbit'))
    assert.deepEqual(run.sessionStart, { mode: 'resumed', fromRun: earlier.id, fromSession: earlierSession, runner: 'claude', model: 'opus', baseCostUsd: 0.5 })
    assert.equal(run.sessionId, newSession)
    assert.equal(run.resume, `cd ~/dev/orbit && claude --resume ${newSession}`)
    assert.equal(run.models?.roles[0]?.model, 'opus')
    assert.equal(run.models?.roles[0]?.choice, 'resumed')
    const request = await h.requestFile(run.id)
    assert.deepEqual(request.sessionStart, run.sessionStart)
    assert.deepEqual(request.argv, ['claude', ...child.request.args])
    assert.deepEqual(h.lookups.map((lookup) => [lookup.runner, lookup.run.id]), [['claude', earlier.id]])
  } finally {
    await h.cleanup()
  }
})

test('the resumed run is sent one message: a re-review of the current head, the commit the earlier review reached, the instruction to re-verify, and this run\'s own invocation, with the earlier --no-post carried and nothing of the earlier --emit-json or --extra-instructions', async () => {
  const h = await harness({ files: new Map([[earlierSession, 1000]]) })
  try {
    const earlier = seed(h, { args: ['106', '--no-post', '--extra-instructions'] })
    // a plain re-review on Codex, with special instructions of its own
    const run = await h.runs.start(review(106, { args: ['106', '--extra-instructions'], label: 'Re-review', runner: 'codex', extraInstructions: { source: 'review', standing: null, special: 'look at the parser' } }))
    const child = h.launch.children[0]!
    const dir = join(h.stateDir, 'runs', String(run.id))
    // the earlier session ran on Claude, so the resume does too, and the carried flags join the run's own
    assert.equal(child.request.command, 'claude')
    assert.deepEqual(run.args, ['106', '--no-post', '--extra-instructions'])
    assert.equal(run.posting, false)
    const text = sentText(child)
    assert.match(text, /This is a re-review of PR #106 at its current head\./)
    assert.match(text, new RegExp(`reached commit ${earlierHead}`))
    assert.match(text, /Treat your earlier verdict as unverified, re-read the current code for each prior finding, and review the whole diff fresh\./)
    assert.match(text, /--emit-json and --extra-instructions of the earlier invocation do not carry over/)
    assert.ok(text.endsWith(`/review-pr 106 --no-post --extra-instructions --emit-json=${dir}`), text)
    assert.ok(!text.includes(`runs/${earlier.id} `) && !text.endsWith(`runs/${earlier.id}`))
    assert.deepEqual((await h.requestFile(run.id)).args, ['106', '--no-post', '--extra-instructions'])
    // the message is the one builder's, and says so when the commit is not on record
    assert.match(resumeMessage({ prefix: '$', command: 'review-pr', args: ['7'], runDir: '/x/runs/9', number: 7, commit: null }), /The commit the earlier review reached is not on record\./)
  } finally {
    await h.cleanup()
  }
})

test('a re-review whose earlier session ran on Codex resumes it with codex exec resume, the earlier model, and the sandbox carried as config, from the run\'s own folder', async () => {
  const h = await harness({ files: new Map([['codex-thread-1', 4000]]) })
  try {
    const earlier = seed(h, { runner: 'codex', costUsd: null, args: ['106'], sessionId: 'codex-thread-1', resume: 'cd ~/dev/orbit && codex resume codex-thread-1', models: { roles: [{ role: 'reviewer', id: 'gpt-6.1-sol', runner: 'codex', provider: 'openai', model: 'gpt-6.1-sol', fallback: false, outcome: null }], degraded: false } })
    const run = await h.runs.start(review(106, { args: ['106'], label: 'Re-review', runner: 'claude' }))
    const child = h.launch.children[0]!
    assert.equal(child.request.command, 'codex')
    assert.deepEqual(child.request.args.slice(0, 5), ['exec', 'resume', '--json', '-m', 'gpt-6.1-sol'])
    assert.ok(child.request.args.includes('codex-thread-1'))
    assert.ok(child.request.args.includes('sandbox_mode="workspace-write"'))
    assert.ok(!child.request.args.includes('-C') && !child.request.args.includes('--add-dir'))
    assert.match(child.request.args.at(-1)!, /^This is a re-review of PR #106/)
    assert.match(child.request.args.at(-1)!, /\$review-pr 106 --emit-json=/)
    assert.deepEqual(run.sessionStart, { mode: 'resumed', fromRun: earlier.id, fromSession: 'codex-thread-1', runner: 'codex', model: 'gpt-6.1-sol', baseCostUsd: null })
    assert.equal(run.runner, 'codex')
    assert.equal(run.models?.roles[0]?.model, 'gpt-6.1-sol')
  } finally {
    await h.cleanup()
  }
})

test('a re-review whose earlier session ran on Hermes resumes it with hermes chat --resume on the earlier registry model, and posts as its own flags say: a resume on Hermes gains no --no-post', async () => {
  const h = await harness({ files: new Map([['hermes-session-1', 3000]]) })
  try {
    const earlier = seed(h, { runner: 'hermes', costUsd: null, args: ['106'], sessionId: 'hermes-session-1', resume: 'cd ~/dev/orbit && hermes -p pitview chat --resume hermes-session-1', models: { roles: [{ role: 'reviewer', id: 'kimi-code', runner: 'hermes', provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code', fallback: false, outcome: null }], degraded: false } })
    const run = await h.runs.start(review(106, { args: ['106'], label: 'Re-review', runner: 'claude' }))
    const child = h.launch.children[0]!
    assert.equal(child.request.command, 'hermes')
    const args = child.request.args
    assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'hermes-session-1'])
    assert.ok(args.includes('--no-restore-cwd'))
    assert.deepEqual(args.slice(args.indexOf('--provider'), args.indexOf('--provider') + 4), ['--provider', 'openrouter', '--model', 'moonshotai/kimi-k2.7-code'])
    assert.equal(run.runner, 'hermes')
    assert.deepEqual(run.args, ['106'])
    assert.deepEqual(run.sessionStart, { mode: 'resumed', fromRun: earlier.id, fromSession: 'hermes-session-1', runner: 'hermes', model: 'moonshotai/kimi-k2.7-code', baseCostUsd: null })
    const prompt = await readFile(join(h.stateDir, 'runs', String(run.id), 'prompt.txt'), 'utf8')
    assert.match(prompt, /^This is a re-review of PR #106/)
    assert.match(prompt, /\/review-pr 106 --emit-json=/)
    assert.doesNotMatch(prompt, /--no-post/)
  } finally {
    await h.cleanup()
  }
})

test('an earlier run recorded before its models were resumes on its own runner with the current agent setting\'s model for that runner', async () => {
  const h = await harness({ config: { agent: { runner: 'claude', claudeModel: 'haiku' } }, files: new Map([[earlierSession, 10]]) })
  try {
    seed(h, { models: null })
    const run = await h.runs.start(review(106))
    const args = h.launch.children[0]!.request.args
    assert.equal(args[args.indexOf('--model') + 1], 'haiku')
    assert.equal(run.sessionStart?.mode === 'resumed' ? run.sessionStart.model : null, 'haiku')
  } finally {
    await h.cleanup()
  }
})

const freshReason = (run: Run): string | null => run.sessionStart?.mode === 'fresh' ? run.sessionStart.reason : null

test('a missing session file starts fresh as a first review would, and says so', async () => {
  const h = await harness()
  try {
    const earlier = seed(h)
    const run = await h.runs.start(review(106))
    const child = h.launch.children[0]!
    assert.equal(count(child.request.args, '--resume'), 0)
    assert.equal(child.request.args[child.request.args.indexOf('--model') + 1], 'sonnet')
    assert.equal(sentText(child), `/review-pr 106 --emit-json=${join(h.stateDir, 'runs', String(run.id))}`)
    assert.deepEqual(run.sessionStart, { mode: 'fresh', reason: 'session file not found', fromRun: earlier.id })
  } finally {
    await h.cleanup()
  }
})

test('a session file over the size limit starts fresh, one exactly at the limit resumes, and the limit follows the setting', async () => {
  const h = await harness({ files: new Map([[earlierSession, 6 * megabyte + 1], ['at-limit', 6 * megabyte], ['one-mb-plus', megabyte + 1]]) })
  try {
    seed(h)
    const over = await h.runs.start(review(106))
    assert.equal(freshReason(over), 'session too large to resume')
    assert.equal(count(h.launch.children[0]!.request.args, '--resume'), 0)
    seed(h, { number: 113, args: ['113'], sessionId: 'at-limit' })
    const at = await h.runs.start(review(113))
    assert.equal(at.sessionStart?.mode, 'resumed')
    assert.equal(count(h.launch.children[1]!.request.args, '--resume'), 1)
    h.settings.current = { ...h.settings.current, resumeSessionLimitMb: 1 }
    seed(h, { number: 104, args: ['104', '--no-post'], sessionId: 'one-mb-plus' })
    const changed = await h.runs.start(review(104, { args: ['104', '--no-post'] }))
    assert.equal(freshReason(changed), 'session too large to resume')
  } finally {
    await h.cleanup()
  }
})

test('an earlier runner or model that is no longer available starts fresh and says which: agy, a Hermes model gone from the registry, and Hermes unavailable', async () => {
  const cases: { name: string, patch: Partial<NewRun>, hermes?: HermesState, request: Partial<StartRequest>, reason: RegExp }[] = [
    { name: 'agy', patch: { runner: 'agy', args: ['106', '--no-post'], sessionId: 'agy-conv', models: { roles: [{ role: 'reviewer', id: 'gemini-4-neon-medium', runner: 'agy', provider: 'google', model: 'gemini-4-neon-medium', fallback: false, outcome: null }], degraded: false } }, request: { args: ['106'], label: 'Re-review' }, reason: /^earlier runner or model unavailable: .*agy has no headless resume/ },
    { name: 'hermes gone', patch: { runner: 'hermes', args: ['106', '--no-post'], sessionId: 'hermes-gone', models: { roles: [{ role: 'reviewer', id: 'retired-model', runner: 'hermes', provider: 'openrouter', model: 'example/retired-model', fallback: false, outcome: null }], degraded: false } }, request: { args: ['106'], label: 'Re-review' }, reason: /^earlier runner or model unavailable: .*retired-model.*no longer in the model registry/ },
    { name: 'hermes off', patch: { runner: 'hermes', args: ['106', '--no-post'], sessionId: 'hermes-off', models: { roles: [{ role: 'reviewer', id: 'kimi-code', runner: 'hermes', provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code', fallback: false, outcome: null }], degraded: false } }, hermes: { available: false, reason: 'the profile sets no key' }, request: { args: ['106'], label: 'Re-review' }, reason: /^earlier runner or model unavailable: Hermes is unavailable/ },
  ]
  for (const entry of cases) {
    const h = await harness({ files: new Map([[entry.patch.sessionId!, 100]]), ...(entry.hermes === undefined ? {} : { hermes: entry.hermes }) })
    try {
      const earlier = seed(h, entry.patch)
      const run = await h.runs.start(review(106, entry.request))
      const child = h.launch.children[0]!
      assert.equal(child.request.command, 'claude', entry.name)
      assert.equal(count(child.request.args, '--resume'), 0, entry.name)
      assert.match(freshReason(run) ?? '', entry.reason, entry.name)
      assert.equal(run.sessionStart?.mode === 'fresh' ? run.sessionStart.fromRun : null, earlier.id, entry.name)
    } finally {
      await h.cleanup()
    }
  }
})

test('a reader of request.json while a retry in the same folder rewrites it sees the old file or the new one whole, at every write, the one before the spawn included', async () => {
  let calls = 0
  let held: { fd: number, text: string } | null = null
  const during: string[] = []
  const after: { pid: unknown, pidStartedAt: unknown }[] = []
  const requestOf = (path: string): boolean => basename(path) === 'request.json'
  const h = await harness({
    files: new Map([['codex-thread-3', 100]]),
    // as the resume's spawn fails, a reader opens the file that launch wrote, and holds it open across every later write
    wrapSpawn: (spawn) => (asked) => {
      calls += 1
      if (calls > 1) return spawn(asked)
      const path = join(dirname(asked.stdoutPath), 'request.json')
      held = { fd: openSync(path, 'r'), text: readFileSync(path, 'utf8') }
      throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' })
    },
    fs: {
      // an ordinary write in its two steps, the truncate and then the text, with a read of request.json between them
      writeFile: async (path, text) => {
        const handle = await open(path, 'w')
        try {
          if (requestOf(path)) during.push(await readFile(path, 'utf8'))
          await handle.writeFile(text, 'utf8')
        } finally {
          await handle.close()
        }
      },
      writeOwn: async (path, text) => {
        await systemFs.writeOwn(path, text)
        if (requestOf(path)) after.push(JSON.parse(await readFile(path, 'utf8')) as { pid: unknown, pidStartedAt: unknown })
      },
    },
  })
  try {
    seed(h, { runner: 'codex', args: ['106'], sessionId: 'codex-thread-3' })
    const run = await h.runs.start(review(106, { args: ['106'], label: 'Re-review', runner: 'claude' }))
    assert.equal(calls, 2)
    assert.equal(run.status, 'running')
    // no write of it is ever found between a truncate and its text
    assert.deepEqual(during, [])
    // the reader that opened the first launch's file still reads that whole file, the resume's own record
    assert.ok(held !== null)
    const { fd, text } = held as { fd: number, text: string }
    assert.equal(readFileSync(fd, 'utf8'), text)
    assert.equal((JSON.parse(text) as { runner: unknown }).runner, 'codex')
    // the resume's write before its spawn, then the retry's three: before its spawn, with the pid, and with the start time
    const { pid } = h.launch.children[0]!
    assert.deepEqual(after.map((written) => [written.pid, written.pidStartedAt]), [[null, null], [null, null], [pid, null], [pid, `start-${pid}`]])
    assert.equal((await h.requestFile(run.id)).runner, 'claude')
    assert.deepEqual((await readdir(join(h.stateDir, 'runs', String(run.id)))).filter((name) => name.startsWith('request.json')), ['request.json'])
  } finally {
    if (held !== null) closeSync((held as { fd: number }).fd)
    await h.cleanup()
  }
})

test('a resume command that fails to start is retried fresh in the same row and folder, which writes request.json again', async () => {
  let calls = 0
  // the first spawn, the resume, throws as a binary that cannot be found does
  const h = await harness({
    files: new Map([['codex-thread-3', 100]]),
    wrapSpawn: (spawn) => (request) => {
      calls += 1
      if (calls === 1) throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' })
      return spawn(request)
    },
  })
  try {
    const earlier = seed(h, { runner: 'codex', args: ['106'], sessionId: 'codex-thread-3' })
    const run = await h.runs.start(review(106, { args: ['106'], label: 'Re-review', runner: 'claude' }))
    assert.equal(calls, 2)
    assert.equal(run.status, 'running')
    assert.match(freshReason(run) ?? '', /^resume command failed to start: spawn codex ENOENT/)
    assert.equal(run.sessionStart?.mode === 'fresh' ? run.sessionStart.fromRun : null, earlier.id)
    // fresh as a first review: the current runner and model, its own session id, and one row
    const child = h.launch.children[0]!
    assert.equal(child.request.command, 'claude')
    assert.equal(count(child.request.args, '--resume'), 0)
    assert.equal(run.runner, 'claude')
    assert.equal(run.sessionId, newSession)
    assert.deepEqual(run.args, ['106'])
    assert.equal(sentText(child), `/review-pr 106 --emit-json=${join(h.stateDir, 'runs', String(run.id))}`)
    assert.equal(h.cache.runsFor(scenario.repo, 106).length, 2)
    const request = await h.requestFile(run.id)
    assert.deepEqual(request.argv, ['claude', ...child.request.args])
    assert.deepEqual(request.sessionStart, run.sessionStart)
  } finally {
    await h.cleanup()
  }
})

test('Start in a fresh session starts fresh as a first review would, and says it was chosen', async () => {
  const h = await harness({ files: new Map([[earlierSession, 100]]) })
  try {
    const earlier = seed(h)
    const run = await h.runs.start(review(106, { freshSession: true }))
    const child = h.launch.children[0]!
    assert.equal(count(child.request.args, '--resume'), 0)
    assert.equal(child.request.args[child.request.args.indexOf('--model') + 1], 'sonnet')
    assert.deepEqual(run.sessionStart, { mode: 'fresh', reason: 'fresh session chosen', fromRun: earlier.id })
    assert.equal(h.lookups.length, 0)
  } finally {
    await h.cleanup()
  }
})

// a review in tandem never resumes a session (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session, A review in tandem): its conductor's reviewers are independent fresh runs
test('a re-review in tandem never resumes the PR\'s latest review session: it runs the conductor, no part of its plan resumes, and it records that it started fresh because it is in tandem, with no session file looked up', async () => {
  const h = await harness({ files: new Map([[earlierSession, 100]]) })
  try {
    const earlier = seed(h)
    const run = await h.runs.start(review(106, { args: ['106', '--tandem'], label: 'Tandem re-review', head: earlierHead }))
    const child = h.launch.children[0]!
    assert.equal(child.request.command, process.execPath)
    assert.equal(child.request.args[0], conductorFile)
    assert.deepEqual(run.args, ['106', '--tandem'])
    assert.deepEqual(run.sessionStart, { mode: 'fresh', reason: 'a review in tandem starts its reviewers fresh', fromRun: earlier.id })
    assert.deepEqual((await h.requestFile(run.id)).sessionStart, run.sessionStart)
    const plan = await readFile(join(h.stateDir, 'runs', String(run.id), 'plan.json'), 'utf8')
    assert.ok(!plan.includes('--resume') && !plan.includes('--fork-session') && !plan.includes(earlierSession), 'no part of the plan resumes the earlier session')
    assert.deepEqual(h.lookups, [])
  } finally {
    await h.cleanup()
  }
})

test('a single-runner re-review whose PR\'s latest review session is a review in tandem\'s starts fresh without the earlier tandem flag, and says why', async () => {
  const h = await harness({ files: new Map([[earlierSession, 100]]) })
  try {
    const earlier = seed(h, { args: ['106', '--tandem'], label: 'Tandem review' })
    const run = await h.runs.start(review(106))
    const child = h.launch.children[0]!
    assert.equal(child.request.command, 'claude')
    assert.equal(count(child.request.args, '--resume'), 0)
    assert.deepEqual(run.args, ['106'])
    assert.equal(sentText(child), `/review-pr 106 --emit-json=${join(h.stateDir, 'runs', String(run.id))}`)
    assert.deepEqual(run.sessionStart, { mode: 'fresh', reason: 'the earlier review ran in tandem, whose session is never resumed', fromRun: earlier.id })
    assert.deepEqual(h.lookups, [])
  } finally {
    await h.cleanup()
  }
})

test('a scheduled re-review in tandem starts fresh too, as a start by hand in tandem does', async () => {
  const h = await harness({ files: new Map([[earlierSession, 100]]) })
  try {
    const earlier = seed(h, { origin: 'auto', args: ['106', '--no-post'], label: 'Re-review' })
    const request = review(106, { args: ['106', '--tandem', '--no-post'], label: 'Tandem re-review' })
    const tick = h.cache.createTick(scenario.repo)
    const queued = h.runs.queueScheduled(request, join(h.home, 'dev', 'orbit'), { tick: tick.id, reason: 'pushed', headOid: earlierHead, posting: false })
    const worktree = join(h.home, 'agents', 'worktrees', 'run-106')
    await mkdir(worktree, { recursive: true })
    const started = await h.runs.startScheduled(queued.id, request, { args: request.args, posting: false }, async () => worktree)
    assert.equal(started?.status, 'running')
    assert.deepEqual(started?.sessionStart, { mode: 'fresh', reason: 'a review in tandem starts its reviewers fresh', fromRun: earlier.id })
    assert.deepEqual(started?.args, ['106', '--tandem', '--no-post'])
    assert.equal(h.launch.children[0]!.request.args[0], conductorFile)
    assert.deepEqual(h.lookups, [])
  } finally {
    await h.cleanup()
  }
})

test('auto-review\'s scheduled re-review resumes the PR\'s latest review session, never its own row', async () => {
  const h = await harness({ files: new Map([[earlierSession, 100]]) })
  try {
    const earlier = seed(h, { origin: 'auto', args: ['106', '--no-post'], label: 'Re-review' })
    const request = review(106, { args: ['106', '--no-post'], label: 'Re-review' })
    const tick = h.cache.createTick(scenario.repo)
    const queued = h.runs.queueScheduled(request, join(h.home, 'dev', 'orbit'), { tick: tick.id, reason: 'pushed', headOid: 'abcdef0', posting: false })
    // a queued row holds a session id chosen in advance, which the lookup passes over
    assert.equal(earlierSessionOf(h.cache.runsFor(scenario.repo, 106))?.id, earlier.id)
    const worktree = join(h.home, 'agents', 'worktrees', 'run-106')
    await mkdir(worktree, { recursive: true })
    const started = await h.runs.startScheduled(queued.id, request, { args: request.args, posting: false }, async () => worktree)
    assert.equal(started?.status, 'running')
    assert.deepEqual(started?.sessionStart, { mode: 'resumed', fromRun: earlier.id, fromSession: earlierSession, runner: 'claude', model: 'opus', baseCostUsd: 0.5 })
    const child = h.launch.children[0]!
    assert.equal(child.request.cwd, worktree)
    assert.deepEqual(child.request.args.slice(0, 6), ['-p', '--resume', earlierSession, '--fork-session', '--session-id', newSession])
    assert.match(sentText(child), /\/review-pr 106 --no-post --emit-json=/)
  } finally {
    await h.cleanup()
  }
})

test('the size limit\'s config value: absent means 6 megabytes, a whole number of megabytes from 1 to 1024 is kept, anything else is refused with a message, and the Settings page carries it over on save', () => {
  const base = (patch: Record<string, unknown>): unknown => ({ ...defaultConfig(), ...patch })
  assert.equal(defaultResumeSessionLimitMb, 6)
  assert.equal(validateConfig(base({})).resumeSessionLimitMb, undefined)
  assert.equal(resumeLimitBytes(validateConfig(base({}))), 6 * megabyte)
  assert.equal(validateConfig(base({ resumeSessionLimitMb: 20 })).resumeSessionLimitMb, 20)
  assert.equal(resumeLimitBytes(validateConfig(base({ resumeSessionLimitMb: 20 }))), 20 * megabyte)
  assert.equal(validateConfig(base({ resumeSessionLimitMb: 1 })).resumeSessionLimitMb, 1)
  assert.equal(validateConfig(base({ resumeSessionLimitMb: 1024 })).resumeSessionLimitMb, 1024)
  for (const bad of [0, 1025, 2.5, '6', null, -1]) {
    assert.throws(() => validateConfig(base({ resumeSessionLimitMb: bad })), /config\.resumeSessionLimitMb must be a whole number of megabytes from 1 to 1024/)
  }
  const saved = { ...defaultConfig(), resumeSessionLimitMb: 12 } as Config
  assert.equal(toConfig(toForm(saved, () => 'id'), saved).resumeSessionLimitMb, 12)
  assert.equal('resumeSessionLimitMb' in toConfig(toForm(defaultConfig(), () => 'id'), defaultConfig()), false)
})

// a resumed run's cost (section 14 of DESIGN.md, First-turn cost): Claude's total_cost_usd counts every turn of the session, the earlier run's included, so a run records the total less the running total of the session it resumed

test('a resumed Claude run records only its own cost: the running total its stream reports less the running total of the session it resumed', async () => {
  const h = await harness({ files: new Map([[earlierSession, 100]]) })
  try {
    const earlier = seed(h, { costUsd: 0.5 })
    const run = await h.runs.start(review(106))
    assert.deepEqual(run.sessionStart, { mode: 'resumed', fromRun: earlier.id, fromSession: earlierSession, runner: 'claude', model: 'opus', baseCostUsd: 0.5 })
    assert.deepEqual((await h.requestFile(run.id)).sessionStart, run.sessionStart)
    const child = h.launch.children[0]!
    await child.stream({ type: 'result', subtype: 'success', total_cost_usd: 0.625, permission_denials: [] })
    await h.runs.check()
    assert.equal(h.cache.getRun(run.id)?.costUsd, 0.125)
    // a later result in the same run is still read against the same base
    await child.stream({ type: 'result', subtype: 'success', total_cost_usd: 0.75, permission_denials: [] })
    await h.runs.check()
    assert.equal(h.cache.getRun(run.id)?.costUsd, 0.25)
  } finally {
    await h.cleanup()
  }
})

test('a chain of two resumes records each run\'s own share: the second run\'s base is the first resumed run\'s own cost plus that run\'s own base', async () => {
  const h = await harness({ files: new Map([[earlierSession, 100], [newSession, 100]]) })
  try {
    seed(h, { costUsd: 0.5 })
    const first = await h.runs.start(review(106))
    const child = h.launch.children[0]!
    await child.stream({ type: 'result', subtype: 'success', total_cost_usd: 0.75, permission_denials: [] })
    await child.result(reviewResult({ target: { repo: scenario.repo, pr: 106 } }))
    const settled = h.runs.settled(first.id)
    child.exit(0)
    const ended = await settled
    assert.equal(ended.costUsd, 0.25)
    const second = await h.runs.start(review(106))
    assert.deepEqual(second.sessionStart, { mode: 'resumed', fromRun: first.id, fromSession: newSession, runner: 'claude', model: 'opus', baseCostUsd: 0.75 })
    const next = h.launch.children[1]!
    await next.stream({ type: 'result', subtype: 'success', total_cost_usd: 1.25, permission_denials: [] })
    await h.runs.check()
    assert.equal(h.cache.getRun(second.id)?.costUsd, 0.5)
    // the three runs sum to the session's running total, counted once
    assert.equal(0.5 + 0.25 + 0.5, 1.25)
  } finally {
    await h.cleanup()
  }
})

test('a resumed run whose base cannot be known records no cost rather than a wrong one, and a total below its base is never recorded as a negative cost', async () => {
  const h = await harness({ files: new Map([[earlierSession, 100]]) })
  try {
    // the earlier run recorded no cost, so the running total it reached is unknown
    const earlier = seed(h, { costUsd: null })
    const run = await h.runs.start(review(106))
    assert.deepEqual(run.sessionStart, { mode: 'resumed', fromRun: earlier.id, fromSession: earlierSession, runner: 'claude', model: 'opus', baseCostUsd: null })
    const child = h.launch.children[0]!
    await child.stream({ type: 'result', subtype: 'success', total_cost_usd: 0.75, permission_denials: [] })
    await h.runs.check()
    assert.equal(h.cache.getRun(run.id)?.costUsd, null)
  } finally {
    await h.cleanup()
  }
  const below = await harness({ files: new Map([[earlierSession, 100]]) })
  try {
    seed(below, { costUsd: 0.5 })
    const run = await below.runs.start(review(106))
    const child = below.launch.children[0]!
    await child.stream({ type: 'result', subtype: 'success', total_cost_usd: 0.25, permission_denials: [] })
    await below.runs.check()
    assert.equal(below.cache.getRun(run.id)?.costUsd, null)
  } finally {
    await below.cleanup()
  }
})

test('a fresh run records the total its stream reports, as before: a first review, and a re-review that starts fresh with an earlier run on record', async () => {
  const h = await harness()
  try {
    const run = await h.runs.start(review(106))
    assert.deepEqual(run.sessionStart, { mode: 'fresh', reason: 'no earlier review session', fromRun: null })
    const child = h.launch.children[0]!
    await child.stream({ type: 'result', subtype: 'success', total_cost_usd: 0.75, permission_denials: [] })
    await h.runs.check()
    assert.equal(h.cache.getRun(run.id)?.costUsd, 0.75)
  } finally {
    await h.cleanup()
  }
  // the session file is gone, so the re-review starts fresh, and nothing of the earlier run's cost is taken off
  const fresh = await harness()
  try {
    seed(fresh, { costUsd: 0.5 })
    const run = await fresh.runs.start(review(106))
    assert.equal(run.sessionStart?.mode, 'fresh')
    const child = fresh.launch.children[0]!
    await child.stream({ type: 'result', subtype: 'success', total_cost_usd: 0.75, permission_denials: [] })
    await fresh.runs.check()
    assert.equal(fresh.cache.getRun(run.id)?.costUsd, 0.75)
  } finally {
    await fresh.cleanup()
  }
})

// a resumed Hermes run runs on exactly the provider and model the earlier run recorded, so an entry that no longer names them, or names them under another provider, starts fresh
test('a Hermes resume runs on exactly the provider and model the earlier run recorded: an id repointed to another model starts fresh, the same model under another provider starts fresh, and an unchanged entry resumes on the recorded provider and model', async () => {
  const recorded = { role: 'reviewer', id: 'house-kimi', runner: 'hermes' as const, provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code', fallback: false, outcome: null }
  const unchanged = { id: 'house-kimi', runner: 'hermes', provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code' }
  const cases: { name: string, registry: unknown[], role: typeof recorded | (Omit<typeof recorded, 'id'> & { id: null }), reason: RegExp | null }[] = [
    { name: 'id repointed', registry: [{ ...unchanged, model: 'example/kimi-next' }], role: recorded, reason: /^earlier runner or model unavailable: the registry id house-kimi now names openrouter example\/kimi-next, not the earlier openrouter moonshotai\/kimi-k2\.7-code$/ },
    { name: 'id under another provider', registry: [{ ...unchanged, provider: 'example-host' }], role: recorded, reason: /^earlier runner or model unavailable: the registry id house-kimi now names example-host moonshotai\/kimi-k2\.7-code, not the earlier openrouter moonshotai\/kimi-k2\.7-code$/ },
    { name: 'same model, another provider, no id', registry: [unchanged], role: { ...recorded, id: null, provider: 'example-host' }, reason: /^earlier runner or model unavailable: the earlier Hermes model, example-host moonshotai\/kimi-k2\.7-code, is no longer in the model registry$/ },
    { name: 'unchanged', registry: [unchanged], role: recorded, reason: null },
  ]
  for (const entry of cases) {
    const h = await harness({ config: { models: { registry: entry.registry } } as Partial<Config>, files: new Map([['hermes-session-2', 100]]) })
    try {
      const earlier = seed(h, { runner: 'hermes', costUsd: null, args: ['106', '--no-post'], sessionId: 'hermes-session-2', resume: 'cd ~/dev/orbit && hermes -p pitview chat --resume hermes-session-2', models: { roles: [entry.role], degraded: false } })
      const run = await h.runs.start(review(106, { args: ['106'], label: 'Re-review', runner: 'claude' }))
      const child = h.launch.children[0]!
      if (entry.reason === null) {
        assert.equal(child.request.command, 'hermes', entry.name)
        const args = child.request.args
        assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'hermes-session-2'], entry.name)
        assert.deepEqual(args.slice(args.indexOf('--provider'), args.indexOf('--provider') + 4), ['--provider', 'openrouter', '--model', 'moonshotai/kimi-k2.7-code'], entry.name)
        assert.deepEqual(run.sessionStart, { mode: 'resumed', fromRun: earlier.id, fromSession: 'hermes-session-2', runner: 'hermes', model: 'moonshotai/kimi-k2.7-code', baseCostUsd: null }, entry.name)
        assert.deepEqual([run.models?.roles[0]?.id, run.models?.roles[0]?.provider, run.models?.roles[0]?.model], ['house-kimi', 'openrouter', 'moonshotai/kimi-k2.7-code'], entry.name)
      } else {
        // fresh, as a first review would start: on the runner it was asked for, with no resume
        assert.equal(child.request.command, 'claude', entry.name)
        assert.equal(count(child.request.args, '--resume'), 0, entry.name)
        assert.match(freshReason(run) ?? '', entry.reason, entry.name)
        assert.equal(run.sessionStart?.mode === 'fresh' ? run.sessionStart.fromRun : null, earlier.id, entry.name)
      }
    } finally {
      await h.cleanup()
    }
  }
})

test('a stop asked while the fresh retry after a failed resume spawn writes its files ends the run stopped before that spawn: no process is spawned', async () => {
  let calls = 0
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let reached: () => void = () => {}
  const atHold = new Promise<void>((resolve) => {
    reached = resolve
  })
  const h = await harness({
    files: new Map([['codex-thread-4', 100]]),
    // the resume's spawn throws, as a binary that cannot be found does
    wrapSpawn: (spawn) => (request) => {
      calls += 1
      if (calls === 1) throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' })
      return spawn(request)
    },
    // the retry's write of request.json waits until the test lets it go, so the stop lands between the failed spawn and the retry's spawn
    fs: {
      writeOwn: async (path: string, text: string) => {
        if (calls === 1 && path.endsWith('request.json')) {
          reached()
          await held
        }
        await systemFs.writeOwn(path, text)
      },
    },
  })
  try {
    const earlier = seed(h, { runner: 'codex', args: ['106'], sessionId: 'codex-thread-4', resume: 'cd ~/dev/orbit && codex resume codex-thread-4' })
    const starting = h.runs.start(review(106, { args: ['106'], label: 'Re-review', runner: 'claude' }))
    await atHold
    const row = h.cache.runsFor(scenario.repo, 106).find((candidate) => candidate.id !== earlier.id)!
    assert.equal(row.status, 'running')
    h.runs.stop(row.id)
    release()
    const run = await starting
    assert.equal(calls, 1)
    assert.equal(h.launch.children.length, 0)
    assert.equal(run.status, 'stopped')
    const stored = h.cache.getRun(run.id)!
    assert.equal(stored.status, 'stopped')
    assert.equal(stored.pid, null)
    assert.match(freshReason(stored) ?? '', /^resume command failed to start: spawn codex ENOENT/)
    // its slot is free again: the next start of the PR is not refused as one already in flight
    const next = await h.runs.start(review(106, { args: ['106'], label: 'Re-review', runner: 'claude', freshSession: true }))
    assert.equal(next.status, 'running')
  } finally {
    release()
    await h.cleanup()
  }
})

for (const stop of [true, false]) {
  test(`a fresh retry whose setup fails after a failed resume spawn ends ${stop ? 'stopped when Stop came during that setup' : 'failed'}`, async () => {
    let calls = 0
    let onWrite: () => void = () => {}
    const h = await harness({
      files: new Map([['codex-thread-4', 100]]),
      wrapSpawn: () => () => {
        calls += 1
        throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' })
      },
      fs: {
        writeOwn: async (path: string, text: string) => {
          if (calls === 1 && path.endsWith('request.json')) {
            onWrite()
            throw new Error('invented: ENOSPC')
          }
          await systemFs.writeOwn(path, text)
        },
      },
    })
    try {
      const earlier = seed(h, { runner: 'codex', args: ['106'], sessionId: 'codex-thread-4', resume: 'cd ~/dev/orbit && codex resume codex-thread-4' })
      onWrite = () => {
        if (stop) h.runs.stop(h.cache.runsFor(scenario.repo, 106).find((candidate) => candidate.id !== earlier.id)!.id)
      }
      const run = await h.runs.start(review(106, { args: ['106'], label: 'Re-review', runner: 'claude' }))
      assert.equal(calls, 1)
      const stored = h.cache.getRun(run.id)!
      assert.deepEqual([stored.status, stored.note, stored.pid], stop ? ['stopped', null, null] : ['failed', 'spawnFailed: invented: ENOSPC', null])
      assert.match(freshReason(stored) ?? '', /^resume command failed to start: spawn codex ENOENT/)
    } finally {
      await h.cleanup()
    }
  })
}

test('a first review records that it started fresh because no earlier review session exists, manual and scheduled alike, with the argv unchanged; a start that is not review-pr records nothing', async () => {
  const h = await harness()
  try {
    const run = await h.runs.start(review(113, { args: ['113'], label: 'Review' }))
    assert.deepEqual(run.sessionStart, { mode: 'fresh', reason: 'no earlier review session', fromRun: null })
    assert.deepEqual((await h.requestFile(run.id)).sessionStart, run.sessionStart)
    assert.deepEqual(h.launch.children[0]!.request.args, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'sonnet', '--session-id', newSession, '--permission-mode', 'auto', '--add-dir', join(h.home, 'agents')])
    // a scheduled first review says the same
    const request = review(104, { args: ['104', '--no-post'], label: 'Self-review' })
    const tick = h.cache.createTick(scenario.repo)
    const queued = h.runs.queueScheduled(request, join(h.home, 'dev', 'orbit'), { tick: tick.id, reason: 'selfReview', headOid: 'abcdef0', posting: false })
    const worktree = join(h.home, 'agents', 'worktrees', 'run-104')
    await mkdir(worktree, { recursive: true })
    const started = await h.runs.startScheduled(queued.id, request, { args: request.args, posting: false }, async () => worktree)
    assert.deepEqual(started?.sessionStart, { mode: 'fresh', reason: 'no earlier review session', fromRun: null })
    // a Dependabot review is its own kind, and records no session start
    const dependabot = await h.runs.start({ repo: scenario.repo, number: 109, command: 'review-dependabot', args: ['109'], label: 'Dependabot review', runner: 'claude' })
    assert.equal(dependabot.sessionStart, null)
  } finally {
    await h.cleanup()
  }
})

test('a resumed Claude run read again after a server restart records its own cost, less its base: one still running that the new server watches again, and one whose process ended while the server was down, settled from its files', async () => {
  for (const ended of [false, true]) {
    const h = await harness({ files: new Map([[earlierSession, 100]]) })
    try {
      seed(h, { costUsd: 0.5 })
      const run = await h.runs.start(review(106))
      assert.equal(run.sessionStart?.mode === 'resumed' ? run.sessionStart.baseCostUsd : null, 0.5)
      const child = h.launch.children[0]!
      await child.stream({ type: 'result', subtype: 'success', total_cost_usd: 0.875, permission_denials: [] })
      // the server goes away before it reads the stream; its row holds no cost yet
      await h.runs.close()
      assert.equal(h.cache.getRun(run.id)?.costUsd, null)
      if (ended) {
        await writeFile(join(h.home, 'agents', 'output', 'PR-106.md'), '# Invented report\n')
        await child.result(reviewResult({ target: { repo: scenario.repo, pr: 106 } }))
        child.exit(0)
      }
      const again = h.make()
      try {
        await again.recover()
        await again.check()
        const stored = h.cache.getRun(run.id)!
        assert.equal(stored.status, ended ? 'done' : 'running', `ended: ${ended} ${stored.note}`)
        assert.equal(stored.costUsd, 0.375, `ended: ${ended}`)
      } finally {
        await again.close()
      }
    } finally {
      await h.cleanup()
    }
  }
})

// the owner's answer to a run that stopped to ask (section 15 of DESIGN.md, Answers)

const asked = { question: 'Which base did you mean?', reply: 'The invented one.', sessionKey: `claude:${earlierSession}` }
const asking = (h: Harness, patch: Partial<NewRun> = {}): Run => seed(h, { status: 'needsInput', args: ['106', '--no-post'], label: 'Self-review', result: reviewResult({ status: 'needsInput', posted: null, question: asked.question }) as unknown as Run['result'], ...patch })
const role = (patch: Record<string, unknown>) => ({ role: 'reviewer', id: null, runner: 'claude', provider: 'anthropic', model: 'opus', fallback: false, outcome: null, ...patch })
const modelsOf = (...roles: Record<string, unknown>[]): Run['models'] => ({ roles: roles.map(role), degraded: false }) as unknown as Run['models']
const says = (text: string): void => {
  assert.ok(text.includes(asked.question) && text.includes(asked.reply), text)
}

test('an answer resumes the session that asked, and not a newer review\'s, on Claude, Codex, and Hermes, with the question, the answer, and the command last', async () => {
  const cases = [
    { runner: 'claude', command: 'review-pr', models: modelsOf({ id: 'opus' }) },
    { runner: 'claude', command: 'review-stack', models: modelsOf({ id: 'opus' }) },
    { runner: 'codex', command: 'relevancy-pr', models: modelsOf({ role: 'session', id: 'gpt-6.1-sol', runner: 'codex', provider: 'openai', model: 'gpt-6.1-sol' }) },
    { runner: 'hermes', command: 'review-pr', models: modelsOf({ id: 'kimi-code', runner: 'hermes', provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code' }) },
  ] as const
  for (const { runner, command, models } of cases) {
    const h = await harness({ files: new Map([['asking-session', 100], ['newer-session', 100]]) })
    try {
      const earlier = asking(h, { runner, command, models, sessionId: 'asking-session', args: command === 'review-pr' ? ['106', '--no-post'] : ['106'] })
      seed(h, { sessionId: 'newer-session' })
      const run = await h.runs.start(answerRequest(earlier, asked, earlierHead))
      const child = h.launch.children[0]!
      const { args } = child.request
      assert.equal(child.request.command, runner)
      assert.ok(args.includes('asking-session') && args.includes(runner === 'codex' ? 'resume' : '--resume'), args.join(' '))
      assert.deepEqual([run.command, run.args, run.label, run.runner], [command, earlier.args, 'Self-review', runner])
      assert.deepEqual(run.sessionStart?.mode === 'resumed' ? [run.sessionStart.fromRun, run.sessionStart.fromSession] : run.sessionStart, [earlier.id, 'asking-session'])
      assert.equal(run.models?.roles[0]?.model, models!.roles[0]!.model)
      const text = runner === 'claude' ? sentText(child) : runner === 'codex' ? args.at(-1)! : await readFile(join(h.stateDir, 'runs', String(run.id), 'prompt.txt'), 'utf8')
      says(text)
      assert.doesNotMatch(text, /This is a re-review/)
      assert.ok(text.indexOf(asked.reply) < text.indexOf(`${command} ${earlier.args.join(' ')} --emit-json=${join(h.stateDir, 'runs', String(run.id))}`))
    } finally {
      await h.cleanup()
    }
  }
})

test('an answer whose session cannot be continued starts a new one that is told it, on the runner and model that asked, and keeps the review\'s instructions', async () => {
  const instructions = { source: 'review' as const, standing: 'Invented standing text', special: null }
  for (const runner of ['claude', 'codex'] as const) {
    const h = await harness()
    try {
      const earlier = asking(h, { runner, extraInstructions: instructions, args: ['106', '--no-post', '--extra-instructions'], models: runner === 'claude' ? modelsOf({ id: 'opus' }) : modelsOf({ id: 'gpt-6.1-sol', runner, provider: 'openai', model: 'gpt-6.1-sol' }) })
      const run = await h.runs.start(answerRequest(earlier, asked, earlierHead))
      const { args } = h.launch.children[0]!.request
      assert.deepEqual(run.sessionStart, { mode: 'fresh', reason: 'session file not found', fromRun: earlier.id })
      assert.deepEqual([run.args, run.extraInstructions], [earlier.args, instructions])
      assert.equal(args[args.indexOf(runner === 'claude' ? '--model' : '-m') + 1], runner === 'claude' ? 'opus' : 'gpt-6.1-sol')
      if (runner === 'claude') {
        says(args[args.indexOf('--append-system-prompt') + 1]!)
        assert.match(sentText(h.launch.children[0]!), /^\/review-pr 106 --no-post --extra-instructions --emit-json=/)
      } else {
        says(args.at(-1)!)
        assert.match(args.at(-1)!, /\$review-pr 106 --no-post --extra-instructions --emit-json=/)
      }
    } finally {
      await h.cleanup()
    }
  }
})

test('an answer whose resume command cannot start keeps the answer in the new session it falls to', async () => {
  let calls = 0
  const h = await harness({
    files: new Map([[earlierSession, 100]]),
    wrapSpawn: (spawn) => (request) => {
      calls += 1
      if (calls === 1) throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })
      return spawn(request)
    },
  })
  try {
    const run = await h.runs.start(answerRequest(asking(h), asked, earlierHead))
    const { args } = h.launch.children[0]!.request
    assert.match(freshReason(run) ?? '', /^resume command failed to start/)
    assert.equal(count(args, '--resume'), 0)
    says(args[args.indexOf('--append-system-prompt') + 1]!)
  } finally {
    await h.cleanup()
  }
})

test('an answer to a review in tandem runs it again on the reviewers it had, each told the answer in the review\'s instructions, and a run that no longer asks takes none', async () => {
  const h = await harness({ files: new Map([[earlierSession, 100]]) })
  try {
    const earlier = asking(h, {
      args: ['106', '--tandem', '--no-post', '--extra-instructions'], label: 'Tandem self-review', extraInstructions: { source: 'review', standing: 'Invented standing text', special: 'Invented special text' },
      models: modelsOf({ slot: 1, attempt: 1, id: 'sonnet', model: 'sonnet' }, { slot: 2, attempt: 1, id: 'opus' }, { role: 'consolidator', slot: null, attempt: 1, id: 'opus' }),
    })
    const run = await h.runs.start(answerRequest(earlier, asked, earlierHead))
    assert.equal(h.launch.children[0]!.request.args[0], conductorFile)
    assert.equal(freshReason(run), 'the review that asked ran in tandem, whose session is never resumed')
    assert.deepEqual(run.args, earlier.args)
    assert.deepEqual(run.models?.roles.filter((entry) => entry.role === 'reviewer').map((entry) => entry.model), ['sonnet', 'opus'])
    const dir = join(h.stateDir, 'runs', String(run.id))
    for (const file of ['extra-instructions.txt', 'plan.json']) says(await readFile(join(dir, file), 'utf8'))
    assert.match(await readFile(join(dir, 'extra-instructions.txt'), 'utf8'), /Invented standing text[\s\S]*Invented special text/)
    const done = seed(h, { number: 113, args: ['113'] })
    await assert.rejects(h.runs.start(answerRequest(done, asked, earlierHead)), /no longer waits for an answer/)
  } finally {
    await h.cleanup()
  }
})
