// test/context-server.test.ts
// the context rule through a started server (section 14 of DESIGN.md, The context rule): the three buttons and POST /api/deliver start in the session that knows the PR, the preview changes nothing, a busy session makes the delivery wait, and with no work store the buttons start as before and say so. Every repository, session, and line is invented
import assert from 'node:assert/strict'
import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { ContextAnswer } from '../src/contextroutes.ts'
import { parseInstruction } from '../src/contextroutes.ts'
import type { RunView } from '../src/launcher.ts'
import { claudeProjectName } from '../src/sessionfiles.ts'
import { ask, startPlain } from './api-world.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeLaunch, fakeRunner, fakeTime, field, fixtureRunner, ok, openPage1, singlePr, tempDir, waitFor } from './helpers.ts'

const { repo, viewer } = scenario
const head101 = 'e37eacd2ed3b5053796e287306e816198192777d'
const minute = 60_000
const sessionId = 'c0000000-0000-4000-8000-000000000101'

const start = async (t: TestContext, { files = {}, broken = false, conflicting = false, failing = false, missing = [] }: { files?: Record<string, string>, broken?: boolean, conflicting?: boolean, failing?: boolean, missing?: string[] } = {}) => {
  const launch = fakeLaunch()
  launch.deps.missingCommands = () => new Set(missing)
  let ids = 0
  launch.deps.newSessionId = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`
  const time = fakeTime()
  const base = fixtureRunner()
  // PR 101's head as a one-PR read answers it, once a test moves it
  const moved = { head: null as string | null, base: null as string | null }
  const runner = fakeRunner(async (args) => {
    if ((moved.head !== null || moved.base !== null) && (field(args, 'query') ?? '').includes('query SinglePullRequest')) return ok(JSON.stringify(await singlePr(101, { patch: { ...(moved.head === null ? {} : { headRefOid: moved.head }), ...(moved.base === null ? {} : { baseRefName: moved.base }) } })))
    const answer = await base.runner(args)
    // PR 101 as GitHub lists it while it conflicts, or while a check fails on its head
    if ((!conflicting && !failing) || !(field(args, 'query') ?? '').includes('query OpenPullRequests')) return answer
    const page = JSON.parse(answer.stdout) as Awaited<ReturnType<typeof openPage1>>
    for (const pr of page.data.repository!.pullRequests.nodes) {
      if (pr.number !== 101) continue
      if (conflicting) pr.mergeable = 'CONFLICTING'
      if (failing) for (const check of pr.headCommit.nodes[0]!.commit.statusCheckRollup!.contexts.nodes) if (check.__typename === 'CheckRun' && check.name === 'Unit tests') check.conclusion = 'FAILURE'
    }
    return ok(JSON.stringify(page))
  })
  // a state folder whose work.sqlite is not a database, so the work store cannot be opened
  const spare = await tempDir()
  if (broken) await writeFile(join(spare.dir, 'work.sqlite'), 'invented: not a database, and longer than its header '.repeat(20))
  const plain = await startPlain({
    runner, config: { cloneDir: '~/dev/orbit' }, files,
    extra: { clock: time.clock, timers: time.timers, launch: launch.deps, ...(broken ? { stateDir: spare.dir } : {}) },
  })
  t.after(async () => {
    await plain.cleanup()
    await spare.cleanup()
  })
  await mkdir(join(plain.home, 'agents', 'output'), { recursive: true })
  const clone = join(plain.home, 'dev', 'orbit')
  await mkdir(join(clone, '.git'), { recursive: true })
  await writeFile(join(clone, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(clone, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:octo-example/orbit.git\n')
  const file = join(plain.home, '.claude', 'projects', claudeProjectName(clone), `${sessionId}.jsonl`)
  // a desktop session that opened PR 101, last written so long ago
  const session = async (writtenAgo: number): Promise<void> => {
    const at = new Date(time.clock.now() - writtenAgo)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, [
      { type: 'user', cwd: clone, gitBranch: 'fix/webhook-retry', entrypoint: 'claude-desktop', sessionId, timestamp: '2026-10-14T15:00:00.000Z', message: { role: 'user', content: 'Invented request' } },
      { type: 'pr-link', sessionId, prNumber: 101, prUrl: 'https://github.com/octo-example/orbit/pull/101', prRepository: repo, timestamp: '2026-10-14T16:00:00.000Z' },
    ].map((entry) => `${JSON.stringify(entry)}\n`).join(''))
    await utimes(file, at, at)
    // past the scan's freshness, so the next read sees it
    time.advance(20_000)
  }
  const { server } = plain
  await server.poller.idle()
  await ask(server.port, 'POST', '/api/refresh')
  await server.poller.idle()
  const page = { 'X-Pit-View-Token': server.token, Origin: server.url }
  const send = async (method: string, path: string, body?: unknown, headers: Record<string, string> = page) => {
    const answer = await ask(server.port, method, path, headers, body === undefined ? undefined : JSON.stringify(body))
    return { status: answer.status, body: JSON.parse(answer.body) as Record<string, unknown> }
  }
  const context = async (): Promise<ContextAnswer> => (await send('GET', '/api/prs/101/context')).body as unknown as ContextAnswer
  return { ...plain, moved, launch, time, file, session, send, context, page }
}

const delivery = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({ target: { pr: 101 }, instruction: `update-pr 101 --head=${head101}`, repo, viewer, headSha: head101, base: 'main', ...patch })
const update = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({ action: 'update', repo, viewer, headSha: head101, base: 'main', ...patch })

test('the preview says what a start would do, in the plan\'s words, and starts and makes nothing; Fix session then does it and says so', async (t) => {
  const r = await start(t)
  await r.session(10 * minute)
  const before = await r.context()
  assert.equal(before.choice.text, 'Resumes the session that opened this PR, started Oct 14 in the desktop app, as a fork, on Claude.')
  assert.equal(before.choice.mode, 'fork')
  assert.match(before.fresh.text, /^Starts in a new session on Claude with no prior context, only a pack/)
  assert.deepEqual([before.waiting, before.ended, before.starts, r.launch.children.length], [null, null, [], 0])

  const started = await r.send('POST', '/api/prs/101/runs', { repo, viewer, kind: 'fix' })
  assert.equal(started.status, 200, JSON.stringify(started.body))
  assert.deepEqual(started.body.context, { mode: 'fork', text: 'Resumed the session that opened this PR, started Oct 14 in the desktop app, as a fork, on Claude.' })
  const { args } = r.launch.children[0]!.request
  assert.equal(args[args.indexOf('--resume') + 1], sessionId)
  assert.ok(args.includes('--fork-session'))
  const after = await r.context()
  assert.deepEqual(after.starts.map((entry) => [entry.runId, entry.mode, entry.parentKey]), [[started.body.id, 'fork', `claude:${sessionId}`]])
})

test('while Claude lacks update-pr, the row says so and Update branch runs on Codex, as the preview held to Codex says, though a Claude session knows the PR', async (t) => {
  const r = await start(t, { missing: ['update-pr'] })
  await r.session(10 * minute)
  const text = JSON.stringify((await r.send('GET', '/api/view')).body)
  assert.ok(text.includes('"updateCommandMissing":"the Claude command /update-pr is not installed'))
  const { choice, on } = await r.context()
  assert.deepEqual([choice.runner, on.codex.choice.runner, on.codex.choice.mode], ['claude', 'codex', 'fresh'])
  const { status, body } = await r.send('POST', '/api/prs/101/actions', update())
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal((body.run as RunView).runner, on.codex.choice.runner)
  assert.equal((body.context as { mode: string }).mode, on.codex.choice.mode)
})

test('Update branch in a fresh session forks nothing; the action answers with what it started in', async (t) => {
  const r = await start(t)
  await r.session(10 * minute)
  assert.equal((await r.send('POST', '/api/prs/101/actions', update({ freshSession: 'yes' }))).status, 400)
  assert.equal((await r.send('POST', '/api/prs/101/actions', { action: 'markReady', repo, freshSession: true })).status, 400)
  const { status, body } = await r.send('POST', '/api/prs/101/actions', update({ freshSession: true }))
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal((body.context as { mode: string }).mode, 'fresh')
  assert.ok(!r.launch.children[0]!.request.args.includes('--resume'))
})

test('Resolve conflicts goes to the session that knows the PR, and to a new one when a fresh session is chosen', async (t) => {
  for (const fresh of [false, true]) {
    const r = await start(t, { conflicting: true })
    await r.session(10 * minute)
    const { status, body } = await r.send('POST', '/api/prs/101/actions', update({ action: 'resolveConflicts', ...(fresh ? { freshSession: true } : {}) }))
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal((body.run as RunView).label, 'Resolve conflicts')
    assert.equal((body.context as { mode: string }).mode, fresh ? 'fresh' : 'fork')
    assert.equal(r.launch.children[0]!.request.args.includes('--fork-session'), !fresh)
    assert.deepEqual((await r.context()).starts.map((entry) => entry.mode), [fresh ? 'fresh' : 'fork'])
  }
})

test('POST /api/deliver to a busy session answers 202 and waits, holding the PR; then it starts once, with the head it was asked for', async (t) => {
  const r = await start(t)
  await r.session(0)
  const bytes = await readFile(r.file)
  const { status, body } = await r.send('POST', '/api/deliver', delivery())
  assert.equal(status, 202, JSON.stringify(body))
  assert.match((body.waiting as { text: string }).text, /^Update branch waits for claude:/)
  assert.equal((await r.send('POST', '/api/prs/101/runs', { repo, viewer, kind: 'fix' })).status, 409)
  assert.equal((await r.context()).waiting?.label, 'Update branch')
  assert.equal(r.launch.children.length, 0)
  assert.deepEqual(await readFile(r.file), bytes)
  r.time.advance(5 * minute)
  await waitFor(() => r.launch.children.length === 1)
  await waitFor(() => r.server.cache.runsFor(repo, 101)[0]?.pid !== null)
  assert.match(r.launch.children[0]!.writes.join(''), new RegExp(`/update-pr 101 --head=${head101} `))
  const now = await r.context()
  assert.equal(now.waiting, null)
  assert.equal(now.starts.length, 1)
})

test('a head pushed while a delivery waits ends the wait with the reason once the session is quiet, read from GitHub, and starts nothing', async (t) => {
  const r = await start(t)
  await r.session(0)
  assert.equal((await r.send('POST', '/api/deliver', delivery())).status, 202)
  r.moved.head = 'f'.repeat(40)
  r.time.advance(5 * minute)
  await waitFor(() => !r.server.launcher.busy({ repo, number: 101 }))
  const { ended, waiting } = await r.context()
  assert.equal(waiting, null)
  assert.match(ended?.why ?? '', /^#101's head moved from e37eacd to fffffff while it waited$/)
  assert.deepEqual([r.launch.children.length, r.server.cache.runsFor(repo, 101).length], [0, 0])
})

test('Stop waiting ends the wait and starts nothing, and only the page may ask', async (t) => {
  const r = await start(t)
  await r.session(0)
  assert.equal((await r.send('POST', '/api/deliver', delivery())).status, 202)
  assert.equal((await r.send('DELETE', '/api/deliver/101', undefined, {})).status, 403)
  assert.equal((await r.send('DELETE', '/api/deliver/101')).status, 200)
  assert.equal((await r.send('DELETE', '/api/deliver/101')).status, 404)
  const { ended, waiting } = await r.context()
  assert.deepEqual([waiting, ended?.label, ended?.why], [null, 'Update branch', 'you stopped the wait'])
})

test('POST /api/deliver is held to the same checks as the action it stands for, and starts nothing it refuses', async (t) => {
  const r = await start(t)
  const refused = async (body: unknown, status: number, error: RegExp, headers?: Record<string, string>): Promise<void> => {
    const answer = await r.send('POST', '/api/deliver', body, headers)
    assert.equal(answer.status, status, JSON.stringify(answer.body))
    assert.match(String(answer.body.error), error)
  }
  const fix = (patch: Record<string, unknown> = {}) => delivery({ instruction: 'fix-pr 101', ...patch })
  for (const make of [delivery, fix]) {
    await refused(make(), 403, /./, {})
    await refused(make(), 403, /./, { 'X-Pit-View-Token': r.server.token })
    await refused(make(), 403, /./, { ...r.page, Origin: 'https://elsewhere.example.test' })
    await refused(make({ repo: 'octo-example/other' }), 409, /repository/)
    await refused(make({ viewer: 'someone-else' }), 409, /viewer/)
    await refused(make({ base: 'release' }), 409, /now targets main, not release/)
  }
  const moved = 'f'.repeat(40)
  await refused(fix({ headSha: moved }), 409, /has new commits/)
  await refused(delivery({ headSha: moved, instruction: `update-pr 101 --head=${moved}` }), 409, /has new commits/)
  // somebody else's PR
  await refused(delivery({ target: { pr: 106 }, instruction: 'fix-pr 106' }), 422, /./)
  await refused(delivery({ instruction: 'please rename the retry helper' }), 400, /must start with fix-pr or update-pr/)
  await refused(delivery({ extra: 1 }), 400, /unknown field extra/)
  assert.equal(r.launch.children.length, 0)
})

test('an instruction is one known command on the target PR with its own flags, and nothing else', () => {
  assert.deepEqual(parseInstruction('/fix-pr 101 --source=local --severity=P1', 101, head101), { command: 'fix-pr', args: ['101', '--source=local', '--severity=P1'] })
  assert.deepEqual(parseInstruction(`update-pr 101 --head=${head101.toUpperCase()}`, 101, head101), { command: 'update-pr', headSha: head101 })
  for (const text of ['', 'review-pr 101', 'fix-ci 101', 'fix-pr', 'fix-pr 102', 'fix-pr 101 --emit-json=/tmp/x', 'fix-pr 101 --new-pr=x', 'fix-pr 101 --extra-instructions', 'fix-pr 101 --source=local --source=both', 'fix-pr 101; rm x', 'fix-pr 101\n/review-pr 101', 'update-pr 101', `update-pr 101 --head=${'f'.repeat(40)}`]) {
    assert.throws(() => parseInstruction(text, 101, head101), (error) => (error as { status?: number }).status === 400, text)
  }
})

test('with a work store that cannot be opened, the three buttons start as before and say they had no prior context', async (t) => {
  const r = await start(t, { broken: true })
  assert.equal(r.server.handoffs, null)
  assert.equal((await r.context()).choice.text, 'Starts in a new session with no prior context: the work store is not open.')
  const { status, body } = await r.send('POST', '/api/prs/101/runs', { repo, viewer, kind: 'fix' })
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body.context, { mode: 'fresh', text: 'Started in a new session with no prior context: the work store is not open.' })
  const { args } = r.launch.children[0]!.request
  assert.ok(!args.includes('--resume') && !args.includes('--append-system-prompt'))
  assert.equal((body as unknown as RunView).sessionStart?.mode, 'fresh')
})

for (const action of ['update', 'resolveConflicts']) {
  test(`with a work store that cannot be opened, ${action} starts once and says it had no prior context`, async (t) => {
    const r = await start(t, { broken: true, conflicting: true })
    const { status, body } = await r.send('POST', '/api/prs/101/actions', update({ action }))
    assert.equal(status, 200, JSON.stringify(body))
    assert.deepEqual(body.context, { mode: 'fresh', text: 'Started in a new session with no prior context: the work store is not open.' })
    assert.equal(r.launch.children.length, 1)
  })
}

test('a Fix session is started on Codex when the start names it, passing over the Claude session, and its run row records the runner', async (t) => {
  const r = await start(t)
  await r.session(10 * minute)
  const { status, body } = await r.send('POST', '/api/prs/101/runs', { repo, viewer, kind: 'fix', runner: 'codex' })
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(r.server.cache.runsFor(repo, 101)[0]!.runner, 'codex')
  const { command, args } = r.launch.children[0]!.request
  assert.deepEqual([command, args[0]], ['codex', 'exec'])
  assert.match(args.at(-1)!, /\$fix-pr 101 --emit-json=/)
  const [entry] = (await r.context()).starts
  assert.deepEqual([entry!.runner, entry!.mode, entry!.retryOf], ['codex', 'fresh', null])
  assert.match(entry!.passed.find(({ sessionKey }) => sessionKey === `claude:${sessionId}`)!.why, /only through a handoff/)
})

test('Update branch and POST /api/deliver take a runner, Claude or Codex alone', async (t) => {
  const r = await start(t)
  await r.session(10 * minute)
  for (const runner of ['hermes', 'agy', 7, null]) {
    assert.equal((await r.send('POST', '/api/prs/101/actions', update({ runner }))).status, 400, String(runner))
    assert.equal((await r.send('POST', '/api/deliver', delivery({ runner }))).status, 400, String(runner))
  }
  assert.equal((await r.send('POST', '/api/prs/101/actions', { action: 'markReady', repo, runner: 'codex' })).status, 400)
  assert.equal(r.launch.children.length, 0)
  const { status, body } = await r.send('POST', '/api/deliver', delivery({ runner: 'codex' }))
  assert.equal(status, 200, JSON.stringify(body))
  assert.match(r.launch.children[0]!.request.args.at(-1)!, new RegExp(`\\$update-pr 101 --head=${head101} `))
})

test('a Fix session Claude stops at a limit goes on once on Codex by itself, and the drawer\'s data says which provider did the work', async (t) => {
  const r = await start(t)
  await r.session(10 * minute)
  const started = await r.send('POST', '/api/prs/101/runs', { repo, viewer, kind: 'fix' })
  assert.equal(started.status, 200, JSON.stringify(started.body))
  const limited = r.launch.children[0]!
  await limited.stream({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'You\'ve hit your weekly limit.' })
  limited.exit(1)
  await waitFor(() => r.launch.children.length === 2)
  const second = r.launch.children[1]!
  assert.equal(second.request.command, 'codex')
  await waitFor(() => /took its work over on Codex$/.test(r.server.cache.getRun(started.body.id as number)?.note ?? ''))
  await second.stream({ type: 'thread.started', thread_id: 'invented-thread' }, { type: 'turn.failed', error: { message: 'You\'ve hit your usage limit.' } })
  second.exit(1)
  const secondId = r.server.cache.runsFor(repo, 101).find((run) => run.runner === 'codex')!.id
  await r.server.launcher.settled(secondId)
  await r.server.poller.idle()
  const { starts } = await r.context()
  const retry = starts.find((entry) => entry.runId === secondId)!
  assert.deepEqual([retry.runner, retry.retryOf], ['codex', started.body.id])
  assert.match(retry.text, /^Run \d+ on Claude stopped at a provider limit \(You've hit your weekly limit\), so its work moved to Codex\. Started in a new session on Codex/)
  assert.match(r.server.cache.getRun(secondId)!.note!, /^providerLimit: You've hit your usage limit/)
  assert.equal(r.launch.children.length, 2, 'once only')
})

for (const [what, change, expected] of [
  ['the PR is as it was', {}, /; run \d+ took its work over on Codex$/],
  ['its head has moved', { head: 'f'.repeat(40) }, /; not retried on Codex: #101's head moved from e37eacd to fffffff since it started$/],
  ['its base has changed', { base: 'release' }, /; not retried on Codex: #101 now targets release, not main$/],
] as const) {
  test(`a Fix CI started by hand that Claude stops at a limit, when ${what}`, async (t) => {
    const r = await start(t, { failing: true })
    const started = await r.send('POST', '/api/prs/101/runs', { repo, viewer, kind: 'fixCi', runner: 'claude' })
    assert.equal(started.status, 200, JSON.stringify(started.body))
    Object.assign(r.moved, change)
    const child = r.launch.children[0]!
    await child.stream({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'You\'ve hit your weekly limit.' })
    child.exit(1)
    const note = (): string => r.server.cache.getRun(started.body.id as number)?.note ?? ''
    await waitFor(() => / on Codex/.test(note()))
    assert.match(note(), expected)
    assert.deepEqual(r.launch.children.map((entry) => entry.request.command), 'head' in change || 'base' in change ? ['claude'] : ['claude', 'codex'])
  })
}
