// test/build-claims.test.ts
// the claims and releases of builds of work items whose answer is lost or late (section 13 of DESIGN.md, Builds, What Dispatch is told): requests are held, dropped, and let go in every order, and none may leave the task claimed by nobody's build or take it from one that has it. Everything named is invented
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import type { BuildView } from '../src/buildstore.ts'
import { day, minute } from '../src/time.ts'
import { openWorkStore } from '../src/workstore.ts'
import { body, buildDir, buildsOf, buildTitle, finish, leaveHandoff, post, questionResult, resultOf, startBuild, startBuilds, told } from './build-world.ts'
import type { BuildWorld } from './build-world.ts'
import { waitFor } from './helpers.ts'

const withBuilds = async (options: Parameters<typeof startBuilds>[0], run: (world: BuildWorld) => Promise<void>): Promise<void> => {
  const world = await startBuilds(options)
  try {
    await run(world)
  } finally {
    await world.cleanup()
  }
}
const claude = { runner: 'claude' }
// a build that came to nothing, with no PR
const nothing = resultOf({ status: 'failed', pr: null, error: 'An invented failure.' })
const untoldOf = async ({ server }: Pick<BuildWorld, 'server'>): Promise<number[]> => (await buildsOf(server)).map((build) => build.untold)
const releasesOf = ({ world }: BuildWorld): number => world.calls.filter((call) => call.path.endsWith('/release')).length
// what a build's row still has to tell Dispatch, read from the file as another process would after a crash
const outboxOf = (home: string, id: number): string | null => {
  const store = openWorkStore({ stateDir: join(home, '.local', 'state', 'pit-view') })
  try {
    return store.db.prepare('SELECT outbox FROM builds WHERE id = ?').get(id)?.outbox as string | null
  } finally {
    store.close()
  }
}
// a Codex build whose claim with the session Codex named got no answer, though the same claim sent again did
const reclaimed = async (built: BuildWorld): Promise<BuildView> => {
  const { server, world, launch } = built
  const build = await startBuild(server, { runner: 'codex' })
  await told(server, world, 1)
  world.loseClaim = 'late'
  await launch.children[0]!.stream({ type: 'thread.started', thread_id: 'invented-thread-1' })
  await server.builds!.check()
  await waitFor(() => world.loseClaim === null)
  await server.builds!.retry()
  assert.equal(world.tasks.get(1001)!.claimedSession, 'invented-thread-1')
  return build
}

for (const restarted of [false, true]) {
  const after = restarted ? ', across a restart' : ''

  test(`a claim no answer came to is still watched once the same claim sent again is answered, and is given back when it takes effect after the build's release${after}`, () => withBuilds({}, async (built) => {
    const { world, launch, time } = built
    const task = world.tasks.get(1001)!
    const build = await reclaimed(built)
    if (restarted) {
      await built.server.close()
      await built.restart()
      await built.server.builds!.retry()
      const settled = built.server.builds!.settled(build.id)
      await launch.children[0]!.result(nothing)
      launch.alive.delete(launch.children[0]!.pid)
      await built.server.builds!.check()
      await settled
    } else await finish(built, build.id, nothing)
    await built.server.builds!.retry()
    assert.equal(task.claimedBy, null)
    world.landClaim()
    assert.equal(task.claimedBy, 'pit-view')
    await built.server.builds!.retry()
    assert.equal(task.claimedBy, null)
    // which of the two claims the log shows cannot be told, so the watch ends with its day
    assert.deepEqual(await untoldOf(built), [1])
    time.advance(day)
    await built.server.builds!.retry()
    assert.deepEqual(await untoldOf(built), [0])
  }))

  test(`a start that begins while a claim to settle is read keeps its own claim${after}`, () => withBuilds({}, async (built) => {
    const { world } = built
    const task = world.tasks.get(1001)!
    world.loseClaim = 'late'
    assert.equal((await post(built.server, '/api/work/1001/start', claude)).status, 502)
    await built.server.builds!.retry()
    world.landClaim()
    if (restarted) await built.server.close()
    const read = world.hold('read')
    if (restarted) {
      await built.restart()
      await built.server.work?.refresh()
    }
    const settling = built.server.builds!.retry()
    await waitFor(read.arrived)
    // the start reads the task for itself, and then waits for what is on its way
    const starting = startBuild(built.server)
    await new Promise((resolve) => setTimeout(resolve, 100))
    read.letGo()
    const [later] = await Promise.all([starting, settling])
    await built.server.builds!.retry()
    assert.deepEqual([task.claimedBy, task.claimedSession], ['pit-view', later.sessionId])
  }))

  test(`a start waits for a release that is on its way, so the release cannot take its claim${after}`, () => withBuilds({}, async (built) => {
    const { world } = built
    const task = world.tasks.get(1001)!
    world.loseClaim = 'late'
    assert.equal((await post(built.server, '/api/work/1001/start', claude)).status, 502)
    await built.server.builds!.retry()
    world.landClaim()
    if (restarted) await built.server.close()
    const release = world.hold('release')
    if (restarted) {
      await built.restart()
      await built.server.work?.refresh()
    }
    const settling = built.server.builds!.retry()
    await waitFor(release.arrived)
    const claims = task.claims.length
    const starting = startBuild(built.server)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(task.claims.length, claims)
    release.letGo()
    const [later] = await Promise.all([starting, settling])
    await built.server.builds!.retry()
    assert.deepEqual([task.claimedBy, task.claimedSession], ['pit-view', later.sessionId])
  }))

  test(`a release that takes effect only after a later build's claim is made good for that build${after}`, () => withBuilds({}, async (built) => {
    const { world, time } = built
    const task = world.tasks.get(1001)!
    const first = await startBuild(built.server)
    await told(built.server, world, 1)
    world.loseRelease = true
    await finish(built, first.id, nothing)
    await waitFor(() => !world.loseRelease)
    if (restarted) {
      await built.server.close()
      await built.restart()
      await built.server.work?.refresh()
    }
    const later = await startBuild(built.server)
    await built.server.builds!.retry()
    world.landRelease()
    assert.equal(task.claimedBy, null)
    await built.server.builds!.retry()
    assert.deepEqual([task.claimedBy, task.claimedSession], ['pit-view', later.sessionId])
    // a person who frees the task is not overruled
    Object.assign(task, { claimedBy: null, claimedSession: null })
    task.releases.push('invented-person')
    await built.server.builds!.retry()
    assert.equal(task.claimedBy, null)
    time.advance(day)
    await built.server.builds!.retry()
    assert.equal((await untoldOf(built))[1], 0)
  }))
}

test('a claim is on record before it is sent, so one a crash leaves without its answer is watched by the next server', () => withBuilds({}, async (built) => {
  const { world, launch, home } = built
  const task = world.tasks.get(1001)!
  const build = await startBuild(built.server, { runner: 'codex' })
  await told(built.server, world, 1)
  const claim = world.hold('claim')
  await launch.children[0]!.stream({ type: 'thread.started', thread_id: 'invented-thread-1' })
  await built.server.builds!.check()
  await waitFor(claim.arrived)
  const crashed = outboxOf(home, build.id)
  claim.letGo()
  await built.server.close()
  // the file as the crash would have left it, with the claim never made
  const store = openWorkStore({ stateDir: join(home, '.local', 'state', 'pit-view') })
  store.db.prepare('UPDATE builds SET outbox = ? WHERE id = ?').run(crashed, build.id)
  store.close()
  await built.restart()
  await built.server.builds!.retry()
  const settled = built.server.builds!.settled(build.id)
  await launch.children[0]!.result(nothing)
  launch.alive.delete(launch.children[0]!.pid)
  await built.server.builds!.check()
  await settled
  await built.server.builds!.retry()
  assert.equal(task.claimedBy, null)
  // the first server's claim lands now
  Object.assign(task, { claimedBy: 'pit-view', claimedSession: 'invented-thread-1' })
  task.claims.push({ actor: 'pit-view', session: 'invented-thread-1' })
  await built.server.builds!.retry()
  assert.equal(task.claimedBy, null)
}))

test('a claim made again for an answered question, under the session the start used, is not taken for the start\'s own once its answer is lost', () => withBuilds({}, async (built) => {
  const { server, world, launch, home } = built
  const task = world.tasks.get(1001)!
  const first = await startBuild(server)
  await finish(built, first.id, questionResult('An invented question?'))
  await told(server, world, 2)
  world.loseClaim = 'late'
  const next = body<BuildView>(await post(server, `/api/builds/${first.id}/answer`, { answer: 'An invented answer.' }))
  assert.equal(next.sessionId, first.sessionId)
  await waitFor(() => world.loseClaim === null)
  world.down = true
  const settled = server.builds!.settled(next.id)
  const child = launch.children.find((each) => each.runDir === buildDir(home, next.id))!
  await child.result(nothing)
  child.exit()
  await settled
  world.down = false
  await server.builds!.retry()
  await server.builds!.retry()
  assert.equal(task.claimedBy, null)
  world.landClaim()
  await server.builds!.retry()
  assert.equal(task.claimedBy, null)
}))

test('an earlier build\'s release that waited behind a note does not take the task from a later build that is done', () => withBuilds({ task: { title: 'Another invented search' } }, async (built) => {
  const { server, world, home } = built
  const task = world.tasks.get(1001)!
  const first = await startBuild(server)
  await told(server, world, 1)
  world.failNotes = true
  await finish(built, first.id, nothing)
  await server.builds!.retry()
  // the later build's branch is the one the fixture's PR is on
  task.title = buildTitle
  const later = await startBuild(server)
  assert.equal((await finish(built, later.id, resultOf({ handoff: await leaveHandoff(home, later.id) }))).status, 'done')
  world.failNotes = false
  await server.builds!.retry()
  assert.deepEqual(await untoldOf(built), [0, 0])
  assert.equal(task.claimedBy, 'pit-view')
}))

test('a claim that never takes effect is watched for a day of Dispatch\'s answers and no longer, with nothing released', () => withBuilds({}, async (built) => {
  const { server, world, time, logs } = built
  world.loseClaim = 'late'
  assert.equal((await post(server, '/api/work/1001/start', claude)).status, 502)
  world.down = true
  time.advance(2 * day)
  await server.builds!.retry()
  world.down = false
  // the day starts with the first answer, so an outage is not taken for a wait
  await server.builds!.retry()
  assert.deepEqual(await untoldOf(built), [1])
  const releases = releasesOf(built)
  time.advance(day - minute)
  await server.builds!.retry()
  assert.deepEqual(await untoldOf(built), [1])
  time.advance(minute)
  await server.builds!.retry()
  assert.deepEqual(await untoldOf(built), [0])
  assert.equal(releasesOf(built), releases)
  assert.ok(logs.some((line) => /has not taken effect in a day, so it is no longer watched/.test(line)))
  const calls = world.calls.length
  await server.builds!.retry()
  assert.equal(world.calls.length, calls)
}))

for (const [what, left] of [['a note', { op: 'note', text: 'An invented note.' }], ['a request to watch', { op: 'settle', session: 's-invented' }]] as const) {
  test(`${what} left for an address where Dispatch no longer is does not hold up what a build of another has to tell or watch`, () => withBuilds({}, async (built) => {
    const { world, home, logs } = built
    const task = world.tasks.get(1001)!
    const old = 'http://old-dispatch.example.test:4200'
    world.gone.add(old)
    // an earlier build, made while the settings named the old address
    const store = openWorkStore({ stateDir: join(home, '.local', 'state', 'pit-view') })
    store.db.prepare(`INSERT INTO builds (repo, dispatch_url, dispatch_id, actor, kind, runner, status, started_at, finished_at, outbox) VALUES ('octo-example/orbit', ?, 7, 'pit-view', 'start', 'claude', 'failed', '2026-10-20T14:00:00.000Z', '2026-10-20T15:00:00.000Z', ?)`).run(old, JSON.stringify([left]))
    store.close()
    // a claim whose answer is lost, to watch, and its release, to tell
    world.loseClaim = 'late'
    assert.equal((await post(built.server, '/api/work/1001/start', claude)).status, 502)
    await built.server.builds!.retry()
    assert.equal(releasesOf(built), 1)
    world.landClaim()
    assert.equal(task.claimedBy, 'pit-view')
    await built.server.builds!.retry()
    assert.equal(task.claimedBy, null)
    assert.deepEqual(await untoldOf(built), [0])
    // what the old address was to be told is kept, and its trouble is said once
    assert.match(outboxOf(home, 1)!, /invented/)
    assert.equal(logs.filter((line) => line.includes(old)).length, 1)
  }))
}
