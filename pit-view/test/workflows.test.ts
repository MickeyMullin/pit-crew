// test/workflows.test.ts
// the Actions section's GitHub side and storage: the read-only REST calls src/workflows.ts makes for the configured workflows, the snapshot it keeps, the cache's workflow_runs table with its freshness, format, and migration, and the actionsWorkflows setting as the server and the settings form check it
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openCache, schemaVersion } from '../src/cache.ts'
import type { NewRun } from '../src/cache.ts'
import { actionsLimits, actionsWorkflowsProblem, defaultActionsWorkflows, defaultConfig, readConfig, saveConfig, validateConfig } from '../src/config.ts'
import { createGh, GhError } from '../src/github.ts'
import { fetchWorkflows, namesWorkflow, readWorkflowsSnapshot, toCachedRun, workflowsFormat } from '../src/workflows.ts'
import type { WorkflowsSnapshot } from '../src/workflows.ts'
import { actionsLimits as formLimits, actionsWorkflowsError, parseActionsWorkflows, serverError, toConfig, toForm, validateForm } from '../public/settings-form.ts'
import { actionsAnswer, actionsBot, actionsWorld, isActionsRead, listedLogin, run } from './fixtures/workflows.ts'
import type { ActionsWorld } from './fixtures/workflows.ts'
import { scenario } from './fixtures/scenario.ts'
import { failed, fakeRunner, ok, tempDir } from './helpers.ts'

const handClock = (start = scenario.now) => {
  let at = Date.parse(start)
  return { clock: { now: () => at }, tick: (ms: number) => { at += ms } }
}

// a gh that answers only the Actions API of the invented world, and the token read before it
const actionsGh = (world: ActionsWorld = actionsWorld()) => {
  const fake = fakeRunner((args) => {
    if (args[0] === 'auth' && args[1] === 'token') return ok('gho_fixture_token\n')
    return actionsAnswer(world, args) ?? failed(`no answer for gh ${args.join(' ')}`)
  })
  return { fake, gh: createGh(fake.runner) }
}

const apiCalls = (fake: ReturnType<typeof actionsGh>['fake']): string[][] => fake.calls.map((call) => call.args).filter((args) => args[0] === 'api')

// fetching

test('fetchWorkflows reads the workflow list, then only the configured workflows, every call a plain GET', async () => {
  const { fake, gh } = actionsGh()
  // a name in another case, and with spaces around it, still names its workflow
  const snapshot = await fetchWorkflows(gh, scenario.repo, ['deploy main to dev', '  Apply Azure Infrastructure ', 'Deploy Version to QA', 'Promote Tested QA Digests to Production'])
  const calls = apiCalls(fake)
  for (const args of calls) {
    assert.equal(args.length, 2, `a read is gh api <path> alone: ${args.join(' ')}`)
    assert.ok(isActionsRead(args), args.join(' '))
    assert.ok(!args.some((arg) => arg === '--method' || arg === '-X' || arg === '-f' || arg === '-F' || arg === '--input'), args.join(' '))
  }
  const paths = calls.map((args) => args[1]).sort()
  assert.deepEqual(paths, [
    `repos/${scenario.repo}/actions/workflows/501/runs?per_page=10&exclude_pull_requests=true`,
    `repos/${scenario.repo}/actions/workflows/502/runs?per_page=10&exclude_pull_requests=true`,
    `repos/${scenario.repo}/actions/workflows/503/runs?per_page=10&exclude_pull_requests=true`,
    // 503 and 504 hold no success among their newest runs, so their newest success is read on its own; 501 and 502 do, so it is not
    `repos/${scenario.repo}/actions/workflows/503/runs?status=success&per_page=1&exclude_pull_requests=true`,
    `repos/${scenario.repo}/actions/workflows/504/runs?per_page=10&exclude_pull_requests=true`,
    `repos/${scenario.repo}/actions/workflows/504/runs?status=success&per_page=1&exclude_pull_requests=true`,
    `repos/${scenario.repo}/actions/workflows?per_page=100`,
  ])
  // every workflow the repository lists is kept, so a configured name can be told missing; only configured ones have runs
  assert.deepEqual(snapshot.workflows.map((workflow) => workflow.id), [501, 502, 503, 504, 505])
  assert.deepEqual(Object.keys(snapshot.runs).sort(), ['501', '502', '503', '504'])
  assert.deepEqual(snapshot.runs['502']?.map((found) => found.id), [9202, 9201])
  assert.deepEqual(snapshot.runs['503']?.map((found) => found.id), [9302, 9300], 'the separate success is added after the newest runs')
  assert.deepEqual(snapshot.runs['504']?.map((found) => found.id), [9402])
  const rerun = snapshot.runs['503']?.[0]
  assert.deepEqual(rerun, {
    id: 9302, workflowId: 503, number: 17, attempt: 2, event: 'push', status: 'in_progress', conclusion: null, ref: 'v2.4.0',
    sha: `93020000${'a'.repeat(32)}`, url: `https://github.com/${scenario.repo}/actions/runs/9302`,
    createdAt: '2026-10-26T09:00:00Z', startedAt: '2026-10-26T14:00:00Z',
    actor: { login: 'sam-tran', avatarUrl: 'https://avatars.example.test/sam-tran.png', bot: false },
    triggeringActor: { login: scenario.viewer, avatarUrl: `https://avatars.example.test/${scenario.viewer}.png`, bot: false },
  })
})

test('fetchWorkflows reads a success it already holds only once, and a success page that repeats a newest run adds nothing', async () => {
  const world = actionsWorld()
  // the newest success of 504 is also among its newest runs on the success read's answer: it is not added twice
  const waiting = world.runs[504]![0]!
  world.successes[504] = [{ ...waiting }]
  const { gh } = actionsGh(world)
  const snapshot = await fetchWorkflows(gh, scenario.repo, ['Promote Tested QA Digests to Production'])
  assert.deepEqual(snapshot.runs['504']?.map((found) => found.id), [9402])
})

test('fetchWorkflows fails as gh does: a repository without Actions, an answer that is not JSON, or one without its list', async () => {
  const other = actionsGh()
  await assert.rejects(fetchWorkflows(other.gh, 'octo-example/elsewhere', defaultActionsWorkflows), (error: unknown) => error instanceof GhError)
  const bad = (stdout: string) => createGh(fakeRunner((args) => args[0] === 'auth' ? ok('gho_fixture_token\n') : ok(stdout)).runner)
  await assert.rejects(fetchWorkflows(bad('not json'), scenario.repo, defaultActionsWorkflows), (error: unknown) => error instanceof GhError && error.kind === 'parse')
  await assert.rejects(fetchWorkflows(bad('[]'), scenario.repo, defaultActionsWorkflows), (error: unknown) => error instanceof GhError && error.kind === 'parse')
  await assert.rejects(fetchWorkflows(bad('{"total_count":0}'), scenario.repo, defaultActionsWorkflows), (error: unknown) => error instanceof GhError && error.kind === 'parse')
  await assert.rejects(fetchWorkflows(other.gh, 'not-a-repo', defaultActionsWorkflows), (error: unknown) => error instanceof GhError && error.kind === 'command')
})

test('a configured name names a workflow once trimmed, in any case, and never by a part of its name', () => {
  assert.equal(namesWorkflow(' deploy MAIN to dev ', 'Deploy Main to Dev'), true)
  assert.equal(namesWorkflow('Deploy Main', 'Deploy Main to Dev'), false)
  assert.equal(namesWorkflow('Deploy Main to Dev', 'Deploy Main to Dev 2'), false)
})

test('a run as GitHub sends it becomes the cached shape: bots by type or by login, a start time even when GitHub gives none, and a first attempt by default', () => {
  const scheduled = toCachedRun(run({ id: 1, workflow_id: 2, run_number: 3, event: 'schedule', actor: actionsBot, triggering_actor: actionsBot }))
  assert.equal(scheduled?.actor?.bot, true)
  assert.equal(scheduled?.triggeringActor?.bot, true)
  const byLogin = toCachedRun(run({ id: 1, workflow_id: 2, run_number: 3, actor: { login: 'deploy-helper[bot]' }, triggering_actor: null }))
  assert.deepEqual(byLogin?.actor, { login: 'deploy-helper[bot]', avatarUrl: null, bot: true })
  assert.equal(byLogin?.triggeringActor, null)
  const listed = toCachedRun(run({ id: 1, workflow_id: 2, run_number: 3 }))
  assert.equal(listed?.actor?.login, listedLogin)
  assert.equal(listed?.actor?.bot, false)
  const bare = toCachedRun({ ...run({ id: 1, workflow_id: 2, run_number: 3 }), run_started_at: null, run_attempt: null, head_branch: null, actor: null })
  assert.equal(bare?.startedAt, bare?.createdAt)
  assert.equal(bare?.attempt, 1)
  assert.equal(bare?.ref, null)
  assert.equal(bare?.actor, null)
  assert.equal(toCachedRun({ id: 1 }), null)
  assert.equal(toCachedRun(null), null)
})

test('a cached snapshot is read back field by field: what this build does not write is dropped, and a value that is not a snapshot reads as none', () => {
  const good = toCachedRun(run({ id: 7, workflow_id: 501, run_number: 1 }))!
  const read = readWorkflowsSnapshot({
    workflows: [{ id: 501, name: 'Deploy Main to Dev', path: '.github/workflows/deploy-dev.yml', state: 'active' }, { id: 'x', name: 'bad' }, null],
    runs: { 501: [good, { id: 8 }, 'junk'], bad: [good], 502: 'not a list' },
  })
  assert.deepEqual(read, { workflows: [{ id: 501, name: 'Deploy Main to Dev', path: '.github/workflows/deploy-dev.yml', state: 'active' }], runs: { 501: [good] } })
  assert.deepEqual(readWorkflowsSnapshot(JSON.parse(JSON.stringify(read))), read)
  for (const value of [null, [], 'text', { workflows: [] }, { runs: {} }, { workflows: {}, runs: {} }]) assert.equal(readWorkflowsSnapshot(value), null, JSON.stringify(value))
})

// the cache

const snapshotOf = async (): Promise<WorkflowsSnapshot> => fetchWorkflows(actionsGh().gh, scenario.repo, defaultActionsWorkflows)

test('the cache keeps one snapshot per repository, with the freshness of the PR sections: current, pending while a cycle runs, stale after a failed read with its own error, and loading for another repository', async () => {
  const time = handClock()
  const cache = openCache({ path: ':memory:', clock: time.clock })
  try {
    const snapshot = await snapshotOf()
    assert.deepEqual(cache.readWorkflows(scenario.repo), { snapshot: null, cycle: null, freshness: { state: 'loading', fetchedAt: null, error: null } })

    // a failed first read: still loading, and it says why
    const first = cache.startCycle(scenario.repo, 'manual')
    cache.recordWorkflowsError(first.id, 'gh: Not Found (HTTP 404)', 'command')
    cache.finishCycle(first.id)
    assert.deepEqual(cache.readWorkflows(scenario.repo).freshness, { state: 'loading', fetchedAt: null, error: 'gh: Not Found (HTTP 404)' })

    time.tick(60_000)
    const second = cache.startCycle(scenario.repo, 'manual')
    cache.writeWorkflows(second.id, snapshot)
    cache.finishCycle(second.id)
    const fetchedAt = new Date(time.clock.now()).toISOString().replace('.000Z', 'Z')
    assert.deepEqual(cache.readWorkflows(scenario.repo), { snapshot, cycle: second.id, freshness: { state: 'current', fetchedAt, error: null } })

    time.tick(60_000)
    const third = cache.startCycle(scenario.repo, 'manual')
    assert.deepEqual(cache.readWorkflows(scenario.repo).freshness, { state: 'pending', fetchedAt, error: null })
    // the read fails while the PRs are read: the snapshot stays, and the section alone is stale with its own error
    cache.recordWorkflowsError(third.id, 'gh: Resource not accessible by integration (HTTP 403)', 'auth')
    cache.finishCycle(third.id)
    const stale = cache.readWorkflows(scenario.repo)
    assert.deepEqual(stale.snapshot, snapshot)
    assert.deepEqual(stale.freshness, { state: 'stale', fetchedAt, error: 'gh: Resource not accessible by integration (HTTP 403)' })
    assert.equal(cache.readView(scenario.repo).cycle?.error, null, 'the cycle itself did not fail')

    // a cycle that failed on its own, offline, names its failure
    const fourth = cache.startCycle(scenario.repo, 'manual')
    cache.finishCycle(fourth.id, 'gh: could not connect', 'network')
    assert.deepEqual(cache.readWorkflows(scenario.repo).freshness, { state: 'stale', fetchedAt, error: 'gh: could not connect' })

    // a later read succeeds, and clears the error
    const fifth = cache.startCycle(scenario.repo, 'manual')
    cache.writeWorkflows(fifth.id, { workflows: [], runs: {} })
    cache.finishCycle(fifth.id)
    assert.deepEqual(cache.readWorkflows(scenario.repo).snapshot, { workflows: [], runs: {} })
    assert.equal(cache.readWorkflows(scenario.repo).freshness.state, 'current')

    // another repository has nothing cached
    assert.deepEqual(cache.readWorkflows('octo-example/elsewhere'), { snapshot: null, cycle: null, freshness: { state: 'loading', fetchedAt: null, error: null } })
    // a cycle that is no longer running cannot write
    assert.throws(() => cache.writeWorkflows(fifth.id, snapshot))
  } finally {
    cache.close()
  }
})

test('a cached snapshot of another format, or one that does not parse, reads as nothing cached, and the next read replaces it', async () => {
  const cache = openCache({ path: ':memory:', clock: handClock().clock })
  try {
    const snapshot = await snapshotOf()
    const cycle = cache.startCycle(scenario.repo, 'manual')
    cache.writeWorkflows(cycle.id, snapshot)
    cache.finishCycle(cycle.id)
    assert.equal(cache.db.prepare('SELECT format FROM workflow_runs').get()?.format, workflowsFormat)

    cache.db.exec(`UPDATE workflow_runs SET format = ${workflowsFormat + 1}`)
    assert.deepEqual(cache.readWorkflows(scenario.repo), { snapshot: null, cycle: null, freshness: { state: 'loading', fetchedAt: null, error: null } })
    cache.db.exec(`UPDATE workflow_runs SET format = ${workflowsFormat}, payload = '{"workflows": [' `)
    assert.equal(cache.readWorkflows(scenario.repo).snapshot, null)
    cache.db.exec('UPDATE workflow_runs SET payload = \'"a string"\'')
    assert.equal(cache.readWorkflows(scenario.repo).snapshot, null)

    const next = cache.startCycle(scenario.repo, 'manual')
    cache.writeWorkflows(next.id, snapshot)
    cache.finishCycle(next.id)
    assert.deepEqual(cache.readWorkflows(scenario.repo).snapshot, snapshot)
  } finally {
    cache.close()
  }
})

const newRun = (number: number): NewRun => ({
  repo: scenario.repo, number, command: 'review-pr', args: [String(number)], label: 'Review', runner: 'claude', cwd: '~/dev/orbit',
  sessionId: null, pid: null, pidStartedAt: null, startedAt: '2026-10-26T14:00:00Z', lastStepAt: null, step: null, stepState: null,
  finishedAt: null, status: 'running', result: null, note: null, costUsd: null, resume: null,
})

test('a version 25 cache gains the empty workflow_runs table and keeps its runs, and version 27 refetches its cached PRs', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'cache.sqlite')
    const first = openCache({ path, clock: handClock().clock })
    const created = first.createRun(newRun(106), (id) => `~/runs/${id}`)
    first.close()
    const old = new DatabaseSync(path)
    old.exec('INSERT INTO prs (repo, number, state, updated_at, head_oid, fetched_at, cycle, last_seen_at, data) VALUES (\'octo-example/orbit\', 106, \'open\', \'2026-10-26T12:00:00Z\', \'abc\', \'2026-10-26T12:00:00Z\', 1, \'2026-10-26T12:00:00Z\', \'{"number":106}\')')
    old.exec('DROP TABLE workflow_runs')
    old.exec('UPDATE meta SET value = \'25\' WHERE key = \'schemaVersion\'')
    old.close()
    assert.equal(schemaVersion, 28)
    const cache = openCache({ path, clock: handClock().clock })
    assert.equal(cache.db.prepare('SELECT COUNT(*) AS n FROM prs').get()?.n, 0, 'version 27 changed what a PR row holds, so the GitHub tables are rebuilt')
    assert.equal(cache.getRun(created.id)?.number, 106)
    assert.equal(cache.db.prepare('SELECT COUNT(*) AS n FROM workflow_runs').get()?.n, 0)
    assert.equal(cache.readWorkflows(scenario.repo).freshness.state, 'loading')
    assert.equal(cache.db.prepare('SELECT value FROM meta WHERE key = \'schemaVersion\'').get()?.value, String(schemaVersion))
    const cycle = cache.startCycle(scenario.repo, 'manual')
    const snapshot = await snapshotOf()
    cache.writeWorkflows(cycle.id, snapshot)
    cache.finishCycle(cycle.id)
    cache.close()
    const again = openCache({ path, clock: handClock().clock })
    assert.deepEqual(again.readWorkflows(scenario.repo).snapshot, snapshot)
    again.close()
  } finally {
    await cleanup()
  }
})

test('a cache from before version 21 has its GitHub tables rebuilt, workflow_runs among them, so its runs read as nothing fetched', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'cache.sqlite')
    const first = openCache({ path, clock: handClock().clock })
    const cycle = first.startCycle(scenario.repo, 'manual')
    first.writeWorkflows(cycle.id, await snapshotOf())
    first.finishCycle(cycle.id)
    first.close()
    const old = new DatabaseSync(path)
    old.exec('UPDATE meta SET value = \'20\' WHERE key = \'schemaVersion\'')
    old.close()
    const cache = openCache({ path, clock: handClock().clock })
    assert.equal(cache.db.prepare('SELECT COUNT(*) AS n FROM workflow_runs').get()?.n, 0)
    assert.equal(cache.readWorkflows(scenario.repo).snapshot, null)
    cache.close()
  } finally {
    await cleanup()
  }
})

// the setting

test('actionsWorkflows defaults to the four deploy workflows, in the example config too, and a config file without it reads as the default', async () => {
  assert.deepEqual(defaultActionsWorkflows, ['Deploy Main to Dev', 'Apply Azure Infrastructure', 'Deploy Version to QA', 'Promote Tested QA Digests to Production'])
  assert.deepEqual(defaultConfig().actionsWorkflows, defaultActionsWorkflows)
  const example = JSON.parse(await readFile(new URL('../config.example.json', import.meta.url), 'utf8')) as Record<string, unknown>
  assert.deepEqual(example.actionsWorkflows, defaultActionsWorkflows)
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    await writeFile(file, JSON.stringify({ repo: scenario.repo }), 'utf8')
    assert.deepEqual((await readConfig(file)).actionsWorkflows, defaultActionsWorkflows)
    // saved trimmed, and read back as saved; an empty list is a choice that is kept
    await saveConfig(file, { ...defaultConfig(), actionsWorkflows: ['  Nightly Build ', 'Deploy Main to Dev'] })
    assert.deepEqual((await readConfig(file)).actionsWorkflows, ['Nightly Build', 'Deploy Main to Dev'])
    await saveConfig(file, { ...defaultConfig(), actionsWorkflows: [] })
    assert.deepEqual((await readConfig(file)).actionsWorkflows, [])
  } finally {
    await cleanup()
  }
})

test('actionsWorkflows is checked on save: a list of at most twelve distinct one-line names of at most 100 characters', async () => {
  const save = (value: unknown) => {
    const config: Record<string, unknown> = { ...defaultConfig(), actionsWorkflows: value }
    if (value === undefined) delete config.actionsWorkflows
    return () => validateConfig(config)
  }
  const refusals: [unknown, RegExp][] = [
    [undefined, /config\.actionsWorkflows must be a list of workflow names$/],
    ['Deploy Main to Dev', /must be a list of workflow names/],
    [Array.from({ length: 13 }, (_, index) => `Workflow ${index}`), /must name at most 12 workflows; it names 13/],
    [['Deploy', 7], /entry 2 is not text/],
    [['Deploy', '   '], /entry 2 is empty/],
    [['Deploy\nMain'], /entry 1 must be plain text on one line/],
    // the page splits a name at these line separators, so a hand-edited config must not store one inside a name
    [['Deploy\u2028Main'], /entry 1 must be plain text on one line/],
    [['Deploy', 'Nightly\u2029Build'], /entry 2 must be plain text on one line/],
    [['x'.repeat(101)], /entry 1 must be at most 100 characters/],
    [['Deploy Main to Dev', ' deploy main to DEV'], /entry 2 repeats deploy main to DEV/],
  ]
  for (const [value, pattern] of refusals) assert.throws(save(value), pattern, JSON.stringify(value))
  assert.deepEqual(validateConfig({ ...defaultConfig(), actionsWorkflows: Array.from({ length: 12 }, (_, index) => `Workflow ${index}`) }).actionsWorkflows.length, 12)
  assert.deepEqual(validateConfig({ ...defaultConfig(), actionsWorkflows: ['x'.repeat(100)] }).actionsWorkflows, ['x'.repeat(100)])
  const { dir, cleanup } = await tempDir()
  try {
    await assert.rejects(saveConfig(join(dir, 'config.json'), { ...defaultConfig(), actionsWorkflows: ['a', 'A'] }), /config\.actionsWorkflows entry 2 repeats A/)
  } finally {
    await cleanup()
  }
})

test('the settings form takes one workflow per line, refuses what the server refuses, and places a server refusal on its field', () => {
  assert.deepEqual(formLimits, actionsLimits)
  const form = toForm({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer }, () => 'id')
  assert.equal(form.actionsWorkflows, defaultActionsWorkflows.join('\n'))
  assert.deepEqual(toConfig(form, defaultConfig()).actionsWorkflows, defaultActionsWorkflows)
  assert.deepEqual(parseActionsWorkflows('  Deploy Main to Dev \r\n\n\nNightly Build\n'), ['Deploy Main to Dev', 'Nightly Build'])
  assert.deepEqual(parseActionsWorkflows('Deploy\u2028Main\u2029Nightly'), ['Deploy', 'Main', 'Nightly'])
  assert.deepEqual(toConfig({ ...form, actionsWorkflows: '' }, defaultConfig()).actionsWorkflows, [])
  // the two rules agree on what they accept
  const texts = [
    '',
    defaultActionsWorkflows.join('\n'),
    Array.from({ length: 12 }, (_, index) => `W${index}`).join('\n'),
    Array.from({ length: 13 }, (_, index) => `W${index}`).join('\n'),
    'x'.repeat(100),
    'x'.repeat(101),
    'Deploy\nDEPLOY',
    'Deploy\tMain',
    'Deploy\u0085Main',
    'Deploy\u2028Main\u2029Nightly',
  ]
  for (const text of texts) {
    const page = actionsWorkflowsError(text)
    const server = actionsWorkflowsProblem(parseActionsWorkflows(text))
    assert.equal(page === null, server === null, `${JSON.stringify(text)}: page ${page}, server ${server}`)
  }
  assert.equal(actionsWorkflowsError('Deploy\nDEPLOY'), 'DEPLOY is listed twice.')
  assert.deepEqual(validateForm({ ...form, actionsWorkflows: 'a\nA' }).find((error) => error.field === 'actionsWorkflows'), { field: 'actionsWorkflows', message: 'A is listed twice.' })
  assert.deepEqual(serverError('config.actionsWorkflows entry 2 repeats A', form), { field: 'actionsWorkflows', message: 'Entry 2 repeats A.' })
})
