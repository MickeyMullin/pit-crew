// test/build-server.test.ts
// builds of work items on a started server (section 13 of DESIGN.md, Builds): a start makes the worktree and the branch and hands the session its brief, a finished build links its session and PR and tells Dispatch, a question waits in Needs you and starts nothing, an answer goes on in the session that asked, a provider's limit moves the work once, and a restart finds a build again. Everything named is invented
import assert from 'node:assert/strict'
import { access, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { BuildView } from '../src/buildstore.ts'
import type { WorkList } from '../src/work.ts'
import { day, minute } from '../src/time.ts'
import { openWorkStore } from '../src/workstore.ts'
import { ask } from './api-world.ts'
import { body, briefOf, buildBranch, buildDir, buildPr, buildsOf, buildTitle, constraints, finish, git, handoffText, itemOf, leaveHandoff, page, post, questionResult, resultOf, startBuild, startBuilds, summaryText, told } from './build-world.ts'
import type { BuildWorld } from './build-world.ts'
import { fakeRunner, fixtureRunner, waitFor } from './helpers.ts'

const withBuilds = async (options: Parameters<typeof startBuilds>[0], run: (world: BuildWorld) => Promise<void>): Promise<void> => {
  const world = await startBuilds(options)
  try {
    await run(world)
  } finally {
    await world.cleanup()
  }
}
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)
const claude = { runner: 'claude' }
const limit = { type: 'result', is_error: true, api_error_status: 429, result: 'You have hit your session limit' }
const flag = (args: readonly string[], name: string): string | undefined => args[args.indexOf(name) + 1]

test('a start makes the worktree and the branch from the template off the fetched primary branch, and hands the session a brief with the task, its checklist, its sources, and the constraints', () => withBuilds({ task: { externalTicket: { system: 'jira', key: 'INV-7', url: 'https://tickets.example.test/INV-7' } } }, async ({ server, home, clone, origin, launch, world, asked }) => {
  // a line about the task, and a ticket the intake sent
  const batch = { schema: 'pit-view/intake@1', source: { kind: 'meeting', id: 'invented-1', title: 'Invented', url: 'https://notes.example.test/1' }, items: [{ key: 'invented-1/1', text: 'Search misses near spellings', detail: 'Accept one wrong letter', sourceUrl: 'https://notes.example.test/1#a' }], tickets: [{ key: 'INV-7', summary: 'Invented search ticket', status: 'To Do', statusCategory: 'new' }] }
  const sent = await post(server, '/api/intake/batches', batch)
  assert.equal(sent.status, 201, sent.body)
  assert.equal((await post(server, '/api/work/1001/links', { kind: 'register', ref: '1' })).status, 201)
  // origin has moved on since the clone last fetched
  const old = await git(clone, 'rev-parse', 'HEAD')
  await git(clone, 'commit', '--quiet', '--allow-empty', '-m', 'Second')
  await git(clone, 'push', '--quiet', 'origin', 'main')
  await git(clone, 'reset', '--quiet', '--hard', old)
  await git(clone, 'update-ref', 'refs/remotes/origin/main', old)
  const primary = await git(origin, 'rev-parse', 'main')

  // a register line and a ticket are what the item is about, so it can start though its stage is Planned
  const before = await itemOf(server)
  assert.deepEqual([before.stage, before.action], ['planned', { kind: 'start' }])
  const build = await startBuild(server)
  assert.deepEqual([build.status, build.kind, build.runner, build.branch, build.base, build.baseSha, build.actor], ['running', 'start', 'claude', buildBranch, 'main', primary, 'pit-view'])
  assert.equal(build.worktree, '~/agents/worktrees/orbit-feat-fuzzy-customer-search')
  const worktree = join(home, 'agents', 'worktrees', 'orbit-feat-fuzzy-customer-search')
  assert.deepEqual([await git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), await git(worktree, 'rev-parse', 'HEAD')], [buildBranch, primary])
  // it tracks nothing, so a bare push can never reach the primary branch
  await assert.rejects(git(worktree, 'rev-parse', '--abbrev-ref', '@{upstream}'))
  assert.ok(asked.some((args) => args.includes('fetch')))

  const child = launch.children[0]!
  assert.equal(launch.children.length, 1)
  assert.equal(child.request.cwd, worktree)
  assert.equal(child.request.command, 'claude')
  assert.match(child.writes[0]!, new RegExp(`/build-item 1001 --extra-instructions --emit-json=${buildDir(home, build.id)}`))
  // it commits and pushes for the owner, so the repository's hooks run
  assert.equal(child.request.env.GIT_CONFIG_KEY_2, undefined)
  const brief = await briefOf(home, build.id)
  for (const part of [`Dispatch task #1001 (work): ${buildTitle}`, 'http://dispatch.example.test:4200/tasks/1001', 'Match customer names that are nearly right.', '- [ ] A near miss is found', 'INV-7: Invented search ticket (To Do)', 'Search misses near spellings', 'Accept one wrong letter', 'https://notes.example.test/1#a', constraints, `Branch: ${buildBranch}`, `Base: main at ${primary}`]) assert.ok(brief.includes(part), `${part} is not in\n${brief}`)

  // Dispatch: claimed as pit-view with the session and model, and a note
  const task = world.tasks.get(1001)!
  assert.deepEqual([task.claimedBy, task.claimedModel, task.claimedSession], ['pit-view', 'sonnet', build.sessionId])
  assert.match((await told(server, world, 1))[0]!, /^Pit View started a build on Claude \(sonnet\), on branch feat\/fuzzy-customer-search off main\.$/)
  const item = await itemOf(server)
  assert.deepEqual([item.stage, item.build?.status], ['agentsWorking', 'running'])
  assert.match(item.reason, /^A build on Claude is running/)
  assert.deepEqual(item.links.filter((link) => link.origin === 'launch').map((link) => [link.kind, link.ref]), [['branch', buildBranch], ['session', `claude:${build.sessionId}`]])
}))

test('a finished build links its session and PR, stores its handoff, notes the Dispatch task, keeps the claim, and hands the PR to a tandem self-review', () => withBuilds({}, async (built) => {
  const { server, home, launch, world, time } = built
  const build = await startBuild(server)
  const handoff = await leaveHandoff(home, build.id)
  time.advance(12 * minute)
  const done = await finish(built, build.id, resultOf({ handoff }))
  assert.deepEqual([done.status, done.pr, done.summary, done.note], ['done', buildPr, summaryText, null])
  const item = await itemOf(server)
  assert.deepEqual(item.links.filter((link) => ['pr', 'session', 'branch', 'handoff'].includes(link.kind)).map((link) => [link.kind, link.ref, link.origin]).sort(), [['branch', buildBranch, 'launch'], ['handoff', '1', 'launch'], ['pr', `octo-example/orbit#${buildPr}`, 'launch'], ['session', `claude:${build.sessionId}`, 'launch']])
  const [stored] = server.handoffs!.list('octo-example/orbit', buildPr)
  assert.deepEqual([stored?.command, stored?.dispatchId, stored?.sessionKey, stored?.headSha], ['build-item', 1001, `claude:${build.sessionId}`, '6d5d12cf8046613dac1e4756218c2786690e46dc'])
  const notes = await told(server, world, 2)
  assert.equal(notes.length, 2)
  assert.match(notes[1]!, /^The build on Claude finished in 12 min and opened draft PR #103 \(https:\/\/github\.com\/octo-example\/orbit\/pull\/103\)\.\n\nAdds the invented fuzzy search and its tests\.\n\nSession: claude:/)
  assert.deepEqual([world.tasks.get(1001)!.claimedBy, world.tasks.get(1001)!.status], ['pit-view', 'open'])
  // the review: one run on the PR, in tandem, posting nothing
  await waitFor(() => server.cache.runsFor('octo-example/orbit', buildPr).length > 0)
  const [run] = server.cache.runsFor('octo-example/orbit', buildPr)
  assert.deepEqual([run?.command, run?.args], ['review-pr', ['103', '--tandem', '--no-post']])
  await waitFor(() => launch.children.length === 2)
  await waitFor(() => server.builds!.list(1001)[0]?.reviewRun === run?.id)
  // a second start is refused: the work goes on from the PR
  assert.equal((await post(server, '/api/work/1001/start', claude)).status, 409)
}))

test('a build that ends with a question shows in Needs you, says it on Dispatch, and starts nothing else', () => withBuilds({}, async (built) => {
  const { server, launch, world, time } = built
  const build = await startBuild(server)
  const asked = await finish(built, build.id, questionResult('Should a near miss rank below an exact match?'))
  assert.deepEqual([asked.status, asked.question], ['needsInput', 'Should a near miss rank below an exact match?'])
  const list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
  const item = list.items.find((each) => each.id === 1001)!
  assert.deepEqual([item.stage, item.lane, item.action], ['needsYou', 'needsYou', { kind: 'reply', pr: null }])
  assert.equal(item.reason, 'The build on Claude stopped with a question: Should a near miss rank below an exact match?')
  const notes = await told(server, world, 2)
  assert.match(notes[1]!, /stopped with a question.*\n\nShould a near miss rank below an exact match\?$/)
  // time passes, and nothing starts: no other session, no review, no retry, and a second start is refused
  for (let wake = 0; wake < 20; wake++) time.advance(minute)
  await server.builds!.retry()
  assert.equal(launch.children.length, 1)
  assert.deepEqual((await buildsOf(server)).map((each) => [each.id, each.status, each.reviewRun]), [[build.id, 'needsInput', null]])
  assert.equal((await post(server, '/api/work/1001/start', { runner: 'codex' })).status, 409)
  assert.equal(world.tasks.get(1001)!.claimedBy, 'pit-view')
}))

test('the answer to a question goes to the session that asked, in the same worktree, and that session\'s result finishes the build', () => withBuilds({}, async (built) => {
  const { server, home, launch, world } = built
  const build = await startBuild(server)
  await finish(built, build.id, questionResult('Rank near misses lower?'))
  for (const bad of [{}, { answer: ' ' }, { answer: 'x', more: 1 }]) assert.equal((await post(server, `/api/builds/${build.id}/answer`, bad)).status, 400)
  const answer = await post(server, `/api/builds/${build.id}/answer`, { answer: 'Yes, below every exact match.' })
  assert.equal(answer.status, 200, answer.body)
  const next = body<BuildView>(answer)
  assert.deepEqual([next.kind, next.continues, next.sessionId, next.worktree, next.branch, next.status], ['answer', build.id, build.sessionId, build.worktree, build.branch, 'running'])
  const child = launch.children[1]!
  assert.equal(flag(child.request.args, '--resume'), build.sessionId)
  assert.ok(!child.request.args.includes('--fork-session'))
  assert.match(child.writes[0]!, /Yes, below every exact match\./)
  assert.match(child.writes[0]!, new RegExp(`/build-item 1001 --extra-instructions --emit-json=${buildDir(home, next.id)}`))
  const brief = await briefOf(home, next.id)
  for (const part of ['Match customer names', 'Rank near misses lower?', 'Yes, below every exact match.']) assert.ok(brief.includes(part), part)
  // the question no longer waits, and a second answer is refused
  assert.equal((await itemOf(server)).stage, 'agentsWorking')
  assert.equal((await post(server, `/api/builds/${build.id}/answer`, { answer: 'Again' })).status, 409)
  const done = await finish(built, next.id, resultOf({ handoff: await leaveHandoff(home, next.id) }))
  assert.equal(done.status, 'done')
  assert.deepEqual((await buildsOf(server)).map((each) => each.status), ['done', 'answered'])
  assert.equal((await told(server, world, 4)).length, 4)
}))

test('a start in Codex runs build-item in the worktree with the sandbox a linked worktree needs, on the model the task\'s size names, and links the session once Codex names it', () => withBuilds({ task: { suggestedModel: 'large' } }, async (built) => {
  const { server, home, clone, launch, world } = built
  const build = await startBuild(server, { runner: 'codex' })
  assert.deepEqual([build.model, build.modelSource, build.sessionId], ['gpt-6.1-sol', 'size', null])
  const { request } = launch.children[0]!
  const worktree = join(home, 'agents', 'worktrees', 'orbit-feat-fuzzy-customer-search')
  assert.deepEqual([request.command, request.cwd, flag(request.args, '-m'), flag(request.args, '-C')], ['codex', worktree, 'gpt-6.1-sol', worktree])
  const dirs = request.args.flatMap((arg, index) => request.args[index - 1] === '--add-dir' ? [arg] : [])
  const real = await git(clone, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  assert.ok(dirs.includes(real) && dirs.some((dir) => dir.startsWith(`${real}/worktrees/`)), dirs.join(' '))
  assert.match(request.args.at(-1)!, /^\$build-item 1001 --extra-instructions --emit-json=/)
  await launch.children[0]!.stream({ type: 'thread.started', thread_id: 'invented-thread-1' })
  await server.builds!.check()
  await server.builds!.retry()
  assert.equal(world.tasks.get(1001)!.claimedSession, 'invented-thread-1')
  assert.ok((await itemOf(server)).links.some((link) => link.kind === 'session' && link.ref === 'codex:invented-thread-1' && link.origin === 'launch'))
  const done = await finish(built, build.id, resultOf({ handoff: await leaveHandoff(home, build.id) }))
  assert.deepEqual([done.status, done.pr], ['done', buildPr])
}))

test('a build its provider\'s limit stops goes on once in a fresh session on the other provider, with the handoff, and a second limit is a failure', () => withBuilds({}, async (built) => {
  const { server, home, launch, world } = built
  const build = await startBuild(server)
  await leaveHandoff(home, build.id, 'An invented half-done handoff.\n')
  await launch.children[0]!.stream(limit)
  const first = await finish(built, build.id, null)
  assert.equal(first.status, 'failed')
  assert.match(first.note!, /^providerLimit: You have hit your session limit; its work went on in a Codex session$/)
  const [next] = await buildsOf(server)
  assert.deepEqual([next?.kind, next?.runner, next?.continues, next?.status, next?.worktree, next?.branch], ['retry', 'codex', build.id, 'running', build.worktree, build.branch])
  assert.equal(launch.children.length, 2)
  const brief = await briefOf(home, next!.id)
  assert.ok(brief.includes('Where the last session left off') && brief.includes('An invented half-done handoff.') && brief.includes('Match customer names'))
  const item = await itemOf(server)
  assert.match(item.reason, /^A build on Codex is running/)
  assert.equal(world.tasks.get(1001)!.claimedBy, 'pit-view')
  // the other provider stops too
  await launch.children[1]!.stream({ type: 'turn.failed', error: { message: 'usage limit reached' } })
  const second = await finish(built, next!.id, null)
  assert.equal(second.status, 'failed')
  assert.match(second.note!, /^providerLimit: .*already moved from Claude once$/)
  assert.equal(launch.children.length, 2)
  await waitFor(() => world.tasks.get(1001)!.claimedBy === null)
}))

test('a build that fails with no PR releases the task and gives the item back, with the reason on its card and the next branch numbered', () => withBuilds({}, async (built) => {
  const { server, home, world } = built
  const build = await startBuild(server)
  const failed = await finish(built, build.id, resultOf({ status: 'failed', pr: null, summary: 'Nothing was pushed.', error: 'The invented tests could not be run.' }))
  assert.deepEqual([failed.status, failed.note], ['failed', 'The invented tests could not be run.'])
  await waitFor(() => world.tasks.get(1001)!.claimedBy === null)
  const item = await itemOf(server)
  assert.deepEqual([item.stage, item.action, item.links], ['needsYou', { kind: 'start' }, []])
  assert.match(item.reason, /^The last build, on Claude, failed: The invented tests could not be run\.$/)
  // what it made is kept
  assert.ok(await exists(join(home, 'agents', 'worktrees', 'orbit-feat-fuzzy-customer-search')))
  const again = await startBuild(server)
  assert.equal(again.branch, `${buildBranch}-2`)
  await server.builds!.retry()
  // the first build's release never takes the second's claim away
  assert.equal(world.tasks.get(1001)!.claimedBy, 'pit-view')
}))

test('a result that is not the build\'s own is a failure and links no PR: another branch, a PR on another branch, a missing handoff, or no result at all', () => withBuilds({}, async (built) => {
  const { server } = built
  for (const [result, why] of [
    [resultOf({ branch: 'main', handoff: '/x' }), /^badResult: branch must be feat\/fuzzy-customer-search/],
    [resultOf({ branch: `${buildBranch}-2`, pr: 101, handoff: '/x' }), /^badResult: #101 is on branch fix\/webhook-retry/],
    [resultOf({ branch: `${buildBranch}-3` }), /^badResult: a done build must name its handoff/],
    [null, /^noResult: it ended \(exit 0\) without writing result\.json/],
  ] as const) {
    const build = await startBuild(server)
    const failed = await finish(built, build.id, result as Record<string, unknown> | null)
    assert.equal(failed.status, 'failed')
    assert.match(failed.note!, why)
    assert.deepEqual((await itemOf(server)).prs, [])
  }
}))

test('a start is refused with nothing claimed or started: held by someone else, not ready, another account, a runner that cannot run, no clone, a bad body, a missing token', () => withBuilds({ runners: { codex: 'codex is signed out' } }, async ({ server, launch, world, asked }) => {
  const task = world.tasks.get(1001)!
  task.claimedBy = 'invented-agent'
  const held = await post(server, '/api/work/1001/start', claude)
  assert.equal(held.status, 409)
  assert.match(held.body, /held by invented-agent/)
  assert.deepEqual(await buildsOf(server), [])
  assert.equal((await itemOf(server)).stage, 'ready')
  task.claimedBy = null
  assert.match((await post(server, '/api/work/1001/start', { runner: 'codex' })).body, /codex is signed out/)
  for (const bad of [{}, { runner: 'openrouter' }, { runner: 'claude', model: 3 }, { runner: 'claude', force: true }]) assert.equal((await post(server, '/api/work/1001/start', bad)).status, 400)
  assert.equal((await post(server, '/api/work/1001/start', { runner: 'claude', model: 'gpt-6.1-sol' })).status, 422)
  assert.equal((await post(server, '/api/work/4242/start', claude)).status, 404)
  assert.equal((await ask(server.port, 'POST', '/api/work/1001/start', { Origin: server.url }, JSON.stringify(claude))).status, 403)
  // the task is read again at the start, so one blocked since the last cycle is not started
  task.readiness = { ready: false, blockers: [{ code: 'dependency', taskId: 9, title: 'Invented', state: 'open', reason: 'waits on #9' }] }
  assert.match((await post(server, '/api/work/1001/start', claude)).body, /waits on #9/)
  task.readiness = { ready: true, blockers: [] }
  world.down = true
  assert.equal((await post(server, '/api/work/1001/start', claude)).status, 502)
  world.down = false
  assert.equal(launch.children.length, 0)
  assert.equal(task.claimedBy, null)
  assert.ok(!asked.some((args) => args.includes('add')))
}))

test('a claim Dispatch took before the connection failed is given back once Dispatch answers, and the item can start again', () => withBuilds({}, async ({ server, launch, world, asked }) => {
  const task = world.tasks.get(1001)!
  world.loseClaim = 'down'
  const answer = await post(server, '/api/work/1001/start', claude)
  assert.equal(answer.status, 502)
  assert.match(answer.body, /cannot be reached.*Nothing was started\. In case Dispatch takes the claim, the task is released once it shows it/)
  assert.equal(launch.children.length, 0)
  assert.ok(!asked.some((args) => args.includes('add')))
  // the claim stands, and the row is what remembers to give it back
  await server.builds!.retry()
  assert.equal(task.claimedBy, 'pit-view')
  const [kept] = await buildsOf(server)
  assert.equal(kept?.status, 'failed')
  assert.match(kept?.note ?? '', /^startFailed: the claim was not confirmed: /)
  assert.equal(kept?.untold, 2)
  world.down = false
  await server.builds!.retry()
  assert.equal(task.claimedBy, null)
  assert.equal((await buildsOf(server))[0]?.untold, 0)
  await startBuild(server)
  assert.equal(task.claimedBy, 'pit-view')
}))

test('a claim answered with a server error, a timeout, or something unreadable is given back too, and one someone else took meanwhile stays theirs', () => withBuilds({}, async ({ server, launch, world }) => {
  const task = world.tasks.get(1001)!
  for (const status of [500, 408, 200]) {
    world.loseClaim = status
    assert.equal((await post(server, '/api/work/1001/start', claude)).status, 502, String(status))
    await server.builds!.retry()
    assert.equal(task.claimedBy, null, String(status))
    assert.equal((await buildsOf(server))[0]?.untold, 0, String(status))
  }
  world.loseClaim = 'down'
  assert.equal((await post(server, '/api/work/1001/start', claude)).status, 502)
  task.claimedBy = 'invented-agent'
  world.down = false
  await server.builds!.retry()
  assert.equal(task.claimedBy, 'invented-agent')
  assert.equal((await buildsOf(server))[0]?.untold, 0)
  assert.equal(launch.children.length, 0)
}))

for (const runner of ['claude', 'codex']) {
  test(`a claim that takes effect after its release is given back as well (${runner})`, () => withBuilds({}, async ({ server, world, logs }) => {
    const task = world.tasks.get(1001)!
    world.loseClaim = 'late'
    assert.equal((await post(server, '/api/work/1001/start', { runner })).status, 502)
    await server.builds!.retry()
    await server.builds!.retry()
    // the release found nothing to undo, and the claim is still waited for
    assert.ok(world.calls.some((call) => call.path.endsWith('/release')))
    assert.equal((await buildsOf(server))[0]?.untold, 1)
    world.landClaim()
    assert.equal(task.claimedBy, 'pit-view')
    await server.builds!.retry()
    assert.equal(task.claimedBy, null)
    assert.equal((await buildsOf(server))[0]?.untold, 0)
    assert.ok(logs.some((line) => /the claim Dispatch never answered was made, and is given back/.test(line)))
  }))
}

test('a claim still waited for outlives a restart, leaves a later build its claim, and is given back once that build has ended', () => withBuilds({}, async (built) => {
  const { world } = built
  const task = world.tasks.get(1001)!
  world.loseClaim = 'late'
  assert.equal((await post(built.server, '/api/work/1001/start', claude)).status, 502)
  await built.server.builds!.retry()
  await built.server.close()
  const server = await built.restart()
  await server.work?.refresh()
  const later = await startBuild(server)
  await server.builds!.retry()
  assert.equal(task.claimedBy, 'pit-view')
  assert.equal(task.claimedSession, later.sessionId)
  await finish(built, later.id, resultOf({ status: 'failed', pr: null, error: 'An invented failure.' }))
  await server.builds!.retry()
  assert.equal(task.claimedBy, null)
  assert.equal((await buildsOf(server))[1]?.untold, 1)
  world.landClaim()
  await server.builds!.retry()
  assert.equal(task.claimedBy, null)
  assert.equal((await buildsOf(server))[1]?.untold, 0)
}))

test('a claim that takes effect while a later build runs takes nothing from that build', () => withBuilds({}, async (built) => {
  const { server, world } = built
  const task = world.tasks.get(1001)!
  world.loseClaim = 'late'
  assert.equal((await post(server, '/api/work/1001/start', claude)).status, 502)
  const later = await startBuild(server)
  world.landClaim()
  await server.builds!.retry()
  assert.equal(task.claimedBy, 'pit-view')
  // it has been made, and goes with the later build's own release, so nothing is waited for any more
  assert.equal((await buildsOf(server))[1]?.untold, 0)
  await finish(built, later.id, resultOf({ status: 'failed', pr: null, error: 'An invented failure.' }))
  await server.builds!.retry()
  assert.equal(task.claimedBy, null)
  assert.deepEqual((await buildsOf(server)).map((build) => build.untold), [0, 0])
}))

test('a claim still waited for ends with the task, and beside a later build that keeps the task it is watched for its day and takes nothing', () => withBuilds({}, async (built) => {
  const { server, world, time } = built
  const task = world.tasks.get(1001)!
  world.loseClaim = 'late'
  assert.equal((await post(server, '/api/work/1001/start', claude)).status, 502)
  await server.builds!.retry()
  task.status = 'done'
  await server.builds!.retry()
  assert.equal((await buildsOf(server))[0]?.untold, 0)
  task.status = 'open'
  world.loseClaim = 'late'
  assert.equal((await post(server, '/api/work/1001/start', claude)).status, 502)
  const later = await startBuild(server)
  assert.equal((await finish(built, later.id, resultOf({ handoff: await leaveHandoff(built.home, later.id) }))).status, 'done')
  await server.builds!.retry()
  // the owner may unlink the PR and start the item again, so the claim still matters
  assert.equal((await buildsOf(server))[1]?.untold, 1)
  time.advance(day)
  await server.builds!.retry()
  assert.equal((await buildsOf(server))[1]?.untold, 0)
  assert.equal(task.claimedBy, 'pit-view')
}))

test('a claim that never reached Dispatch leaves no build', () => withBuilds({}, async ({ server, world }) => {
  world.loseClaim = 'refused'
  const answer = await post(server, '/api/work/1001/start', claude)
  assert.equal(answer.status, 502)
  assert.match(answer.body, /cannot be reached.*Nothing was started"/)
  assert.deepEqual(await buildsOf(server), [])
}))

test('a later claim no answer came to is given back when it takes effect after the build has ended', () => withBuilds({}, async (built) => {
  const { server, world, launch, time } = built
  const task = world.tasks.get(1001)!
  const build = await startBuild(server, { runner: 'codex' })
  await told(server, world, 1)
  world.loseClaim = 'late'
  await launch.children[0]!.stream({ type: 'thread.started', thread_id: 'invented-thread-1' })
  await server.builds!.check()
  await waitFor(() => world.loseClaim === null)
  world.down = true
  await finish(built, build.id, resultOf({ status: 'failed', pr: null, error: 'An invented failure.' }))
  world.down = false
  await server.builds!.retry()
  assert.equal(task.claimedBy, null)
  assert.equal((await buildsOf(server))[0]?.untold, 1)
  world.landClaim()
  assert.equal(task.claimedBy, 'pit-view')
  await server.builds!.retry()
  assert.equal(task.claimedBy, null)
  time.advance(day)
  await server.builds!.retry()
  assert.equal((await buildsOf(server))[0]?.untold, 0)
}))

test('a start whose session cannot be spawned releases the task and takes its empty worktree and branch away again', () => withBuilds({}, async ({ server, home, clone, launch, world }) => {
  launch.spawnError = new Error('invented spawn failure')
  const answer = await post(server, '/api/work/1001/start', claude)
  assert.equal(answer.status, 500)
  assert.match(answer.body, /invented spawn failure\. The task is released/)
  await waitFor(() => world.tasks.get(1001)!.claimedBy === null)
  assert.ok(!await exists(join(home, 'agents', 'worktrees', 'orbit-feat-fuzzy-customer-search')))
  assert.equal(await git(clone, 'branch', '--list', buildBranch), '')
  assert.deepEqual((await itemOf(server)).action, { kind: 'start' })
}))

test('Stop ends a running build and its processes, and sets a waiting question aside; the task is released either way', () => withBuilds({}, async (built) => {
  const { server, launch, world } = built
  const build = await startBuild(server)
  const child = launch.children[0]!
  // a command it runs in a process group of its own
  launch.processes.push({ pid: 9001, ppid: child.pid, pgid: 9001 })
  launch.alive.add(9001)
  const settled = server.builds!.settled(build.id)
  assert.equal((await post(server, `/api/builds/${build.id}/stop`)).status, 200)
  const stopped = await settled
  assert.deepEqual([stopped.status, stopped.note], ['stopped', 'stopped by you'])
  assert.deepEqual(launch.kills.filter((kill) => kill.signal === 'SIGTERM').map((kill) => kill.pid).sort((a, b) => a - b), [-9001, -child.pid].sort((a, b) => a - b))
  await waitFor(() => world.tasks.get(1001)!.claimedBy === null)
  assert.equal((await post(server, `/api/builds/${build.id}/stop`)).status, 409)

  const second = await startBuild(server)
  await finish(built, second.id, questionResult('An invented question?', { branch: second.branch }))
  const aside = await post(server, `/api/builds/${second.id}/stop`)
  assert.deepEqual([aside.status, body<BuildView>(aside).status], [200, 'stopped'])
  assert.deepEqual((await itemOf(server)).action, { kind: 'start' })
  await waitFor(() => world.tasks.get(1001)!.claimedBy === null)
}))

test('a build still running when the server restarts is watched again and settled from what it leaves, and one that ended meanwhile is settled at once', () => withBuilds({}, async (built) => {
  const { launch, home } = built
  const build = await startBuild(built.server)
  const child = launch.children[0]!
  await waitFor(() => launch.alive.has(child.pid))
  await built.server.close()
  const server = await built.restart()
  assert.equal((await buildsOf(server))[0]?.status, 'running')
  assert.deepEqual(launch.kills, [])
  await child.result(resultOf({ handoff: await leaveHandoff(home, build.id) }))
  const settled = server.builds!.settled(build.id)
  launch.alive.delete(child.pid)
  await server.builds!.check()
  assert.deepEqual([(await settled).status, (await settled).pr], ['done', buildPr])
}))

test('a build that ended while the server was down is settled at the next start, and one the server stopped in the middle of starting gives its task back', () => withBuilds({}, async (built) => {
  const { launch, world } = built
  const build = await startBuild(built.server)
  await waitFor(() => launch.alive.has(launch.children[0]!.pid))
  await launch.children[0]!.result(questionResult('An invented question?'))
  await built.server.close()
  launch.alive.delete(launch.children[0]!.pid)
  // a row with no session and its claim on record without an answer, as a server that stopped in the claim leaves
  world.add({ title: 'Another invented task', claimedBy: 'pit-view' })
  const store = openWorkStore({ stateDir: join(built.home, '.local', 'state', 'pit-view') })
  store.db.exec(`INSERT INTO builds (repo, dispatch_url, dispatch_id, actor, kind, runner, status, session_id, started_at, outbox) VALUES ('octo-example/orbit', 'http://dispatch.example.test:4200', 1002, 'pit-view', 'start', 'claude', 'running', 's-invented', '2026-10-26T14:00:00.000Z', '[{"op":"settle","session":"s-invented","only":true}]')`)
  store.close()
  const server = await built.restart()
  assert.equal((await server.builds!.settled(build.id)).status, 'needsInput')
  assert.match((await server.builds!.settled(build.id + 1)).note!, /^startFailed: the server stopped while the build was starting/)
  await waitFor(() => world.tasks.get(1002)!.claimedBy === null)
  // the claim it had sent may take effect only now
  await server.builds!.retry()
  Object.assign(world.tasks.get(1002)!, { claimedBy: 'pit-view', claimedSession: 's-invented', claims: [{ actor: 'pit-view', session: 's-invented' }] })
  await server.builds!.retry()
  assert.equal(world.tasks.get(1002)!.claimedBy, null)
}))

test('what Dispatch could not be told is told once it answers, in order', () => withBuilds({}, async (built) => {
  const { server, world } = built
  const build = await startBuild(server)
  await told(server, world, 1)
  world.down = true
  await finish(built, build.id, resultOf({ status: 'failed', pr: null, error: 'An invented failure.' }))
  await server.builds!.retry()
  assert.equal((await buildsOf(server))[0]?.untold, 2)
  world.down = false
  await server.builds!.retry()
  assert.equal((await buildsOf(server))[0]?.untold, 0)
  assert.equal(world.tasks.get(1001)!.claimedBy, null)
  assert.match(world.tasks.get(1001)!.notes.at(-1)!.text, /failed: An invented failure\..*The task is released\.$/)
}))

test('a build that shows no sign of work for five minutes gets a status check: working lets it go on, stuck ends it', () => withBuilds({}, async (built) => {
  const { server, time, checks } = built
  const build = await startBuild(server)
  const settled = server.builds!.settled(build.id)
  let over = false
  void settled.then(() => {
    over = true
  })
  const wakes = async (done: () => boolean, most: number): Promise<number> => {
    let wake = 0
    for (; !done() && wake < most; wake++) {
      time.advance(minute / 2)
      await new Promise((resume) => setTimeout(resume, 4))
    }
    return wake
  }
  assert.ok(await wakes(() => checks.count === 1, 40) >= 10)
  assert.equal(over, false)
  checks.word = 'stuck'
  await wakes(() => over, 60)
  assert.equal(checks.count, 2)
  assert.match((await settled).note!, /^stalled: a status check found it stuck, so it was stopped/)
}))

test('a build past its time is stopped, however busy it is', () => withBuilds({}, async (built) => {
  const { server, launch, time } = built
  const build = await startBuild(server)
  const settled = server.builds!.settled(build.id)
  let over: BuildView | null = null
  void settled.then((ended) => {
    over = ended
  })
  for (let wake = 0; over === null && wake < 600; wake++) {
    await launch.children[0]!.stream({ type: 'assistant', wake })
    time.advance(minute / 2)
    await new Promise((resume) => setTimeout(resume, 2))
  }
  assert.match((await settled).note!, /^timedOut: it ran past 240 minutes/)
}))

test('a worktree removed while the question waited is made again from the build\'s branch', () => withBuilds({}, async (built) => {
  const { server, home, clone } = built
  const build = await startBuild(server)
  await finish(built, build.id, questionResult('An invented question?'))
  const worktree = join(home, 'agents', 'worktrees', 'orbit-feat-fuzzy-customer-search')
  await rm(worktree, { recursive: true })
  await git(clone, 'worktree', 'prune')
  assert.equal((await post(server, `/api/builds/${build.id}/answer`, { answer: 'An invented answer.' })).status, 200)
  assert.equal(await git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), buildBranch)
}))

test('the stored handoff is the document the session wrote, and one outside its run folder is not taken', () => withBuilds({}, async (built) => {
  const { server, home } = built
  const build = await startBuild(server)
  await leaveHandoff(home, build.id)
  const done = await finish(built, build.id, resultOf({ handoff: join(home, 'HANDOFF.md') }))
  assert.equal(done.status, 'done')
  assert.match(done.note!, /is not HANDOFF\.md in its run folder/)
  assert.deepEqual(server.handoffs!.list('octo-example/orbit', buildPr), [])
  assert.equal(await readFile(join(buildDir(home, build.id), 'HANDOFF.md'), 'utf8'), handoffText)
  assert.equal((await ask(server.port, 'GET', '/api/work/1001/builds', page(server))).status, 200)
}))

test('the review after a build is the plain one when a reviewer of the pair cannot run, still posting nothing', () => withBuilds({ runners: { codex: 'codex is signed out' } }, async (built) => {
  const { server, home } = built
  const build = await startBuild(server)
  await finish(built, build.id, resultOf({ handoff: await leaveHandoff(home, build.id) }))
  await waitFor(() => server.cache.runsFor('octo-example/orbit', buildPr).length > 0)
  const [run] = server.cache.runsFor('octo-example/orbit', buildPr)
  assert.deepEqual([run?.command, run?.args], ['review-pr', ['103', '--no-post']])
}))

for (const way of ['ahead', 'back']) {
  test(`a build starts at the base it records when another fetch moves the remote-tracking branch ${way} meanwhile`, () => withBuilds({}, async ({ server, home, clone, origin, gitHook, asked }) => {
    const first = await git(clone, 'rev-parse', 'HEAD')
    await git(clone, 'commit', '--quiet', '--allow-empty', '-m', 'Second')
    await git(clone, 'push', '--quiet', 'origin', 'main')
    const primary = await git(origin, 'rev-parse', 'main')
    await git(clone, 'commit', '--quiet', '--allow-empty', '-m', 'Third')
    const moved = way === 'ahead' ? await git(clone, 'rev-parse', 'HEAD') : first
    // the first command after the base was read
    gitHook.before = async (args) => {
      if (args[0] === 'check-ref-format') await git(clone, 'update-ref', 'refs/remotes/origin/main', moved)
    }
    const build = await startBuild(server)
    assert.ok(asked.some((args) => args[0] === 'check-ref-format'))
    assert.equal(await git(clone, 'rev-parse', 'refs/remotes/origin/main'), moved)
    assert.equal(build.baseSha, primary)
    const worktree = join(home, 'agents', 'worktrees', 'orbit-feat-fuzzy-customer-search')
    assert.equal(await git(worktree, 'rev-parse', 'HEAD'), primary)
    await assert.rejects(git(worktree, 'rev-parse', '--abbrev-ref', '@{upstream}'))
  }))
}

test('a review that cannot start yet stays owed, is tried again with each cycle and after a restart, and starts once', () => {
  const real = fixtureRunner()
  let trouble = false
  const runner = fakeRunner((args) => trouble && args[0] === 'api' && args[1] === 'user' ? { code: 1, stdout: '', stderr: 'invented trouble' } : real.runner(args))
  return withBuilds({ runner }, async (built) => {
    const { home, logs } = built
    const newest = async (): Promise<BuildView> => (await buildsOf(built.server))[0]!
    const runs = (): number => built.server.cache.runsFor('octo-example/orbit', buildPr).length
    const build = await startBuild(built.server)
    trouble = true
    await finish(built, build.id, resultOf({ handoff: await leaveHandoff(home, build.id) }))
    await waitFor(() => built.server.builds!.list(1001)[0]!.reviewNote !== null)
    const waiting = await newest()
    assert.deepEqual([waiting.status, waiting.reviewWanted, waiting.reviewRun], ['done', true, null])
    assert.match(waiting.reviewNote!, /cannot confirm which account gh uses/)
    await built.server.builds!.retry()
    assert.deepEqual([(await newest()).reviewWanted, runs()], [true, 0])
    assert.equal(logs.filter((line) => line.includes('has not started yet')).length, 1)
    await built.server.close()
    trouble = false
    await built.restart()
    await waitFor(() => built.server.builds!.list(1001)[0]!.reviewRun !== null)
    const started = await newest()
    assert.deepEqual([started.reviewWanted, started.reviewNote, started.reviewRun], [false, null, built.server.cache.runsFor('octo-example/orbit', buildPr)[0]!.id])
    await built.server.builds!.retry()
    assert.equal(runs(), 1)
  })
})

// a finished build whose review waits behind another at the cap
const queuedReview = (run: (built: BuildWorld, queued: number, newest: () => Promise<BuildView>) => Promise<void>): Promise<void> => withBuilds({ config: { maxConcurrentReviews: 1 } }, async (built) => {
  const { home, launch } = built
  await built.server.launcher.start({ repo: 'octo-example/orbit', number: 101, command: 'review-pr', args: ['101', '--no-post'], label: 'Self-review', runner: 'claude' })
  const build = await startBuild(built.server)
  await finish(built, build.id, resultOf({ handoff: await leaveHandoff(home, build.id) }))
  const reviews = () => built.server.cache.runsFor('octo-example/orbit', buildPr)
  await waitFor(() => built.server.builds!.list(1001)[0]!.reviewNote !== null)
  assert.deepEqual(reviews().map((each) => [each.status, each.pid]), [['queued', null]])
  const queued = reviews()[0]!.id
  const newest = async (): Promise<BuildView> => (await buildsOf(built.server))[0]!
  const waiting = await newest()
  assert.deepEqual([waiting.reviewWanted, waiting.reviewRun, waiting.reviewNote], [true, null, `run ${queued} waits in the review queue`])
  await built.server.builds!.retry()
  assert.deepEqual([(await newest()).reviewWanted, reviews().length, launch.children.length], [true, 1, 2])
  await run(built, queued, newest)
})

test('a review that waits in the queue is owed until its session starts', () => queuedReview(async (built, queued, newest) => {
  const { server, launch } = built
  launch.children[0]!.exit()
  await waitFor(() => server.cache.getRun(queued)?.pid != null)
  await server.builds!.retry()
  const started = await newest()
  assert.deepEqual([started.reviewWanted, started.reviewRun, started.reviewNote], [false, queued, null])
}))

test('a review still queued when the server stops is started again by the next one', () => queuedReview(async (built, queued, newest) => {
  const { launch } = built
  await built.server.close()
  launch.alive.delete(launch.children[0]!.pid)
  await built.restart()
  await built.server.builds!.retry()
  await waitFor(() => built.server.builds!.list(1001)[0]!.reviewRun !== null)
  assert.match(built.server.cache.getRun(queued)!.note!, /^serverRestarted/)
  const started = await newest()
  assert.equal(started.reviewWanted, false)
  assert.ok(started.reviewRun! > queued)
  assert.notEqual(built.server.cache.getRun(started.reviewRun!)!.pid, null)
}))

test('a review the owner takes out of the queue stays out, and the build says so', () => queuedReview(async (built, queued, newest) => {
  const { server } = built
  assert.equal((await post(server, `/api/runs/${queued}/stop`)).status, 200)
  await server.builds!.retry()
  await server.builds!.retry()
  const ended = await newest()
  assert.deepEqual([ended.reviewWanted, ended.reviewRun, ended.reviewNote], [false, null, `you stopped run ${queued} before it started`])
  assert.equal(server.cache.runsFor('octo-example/orbit', buildPr).length, 1)
}))
