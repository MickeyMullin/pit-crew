// test/queue-server.test.ts
// the work queue through a started server (section 20 of DESIGN.md): its switch and how long it stays on, the builds it starts from an invented Dispatch in the Today order, Run queue, its log, a config saved from an old page, a restart after its end, and who may call its routes
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { BuildView } from '../src/buildstore.ts'
import type { Config, QueueSettings } from '../src/config.ts'
import type { View } from '../src/poller.ts'
import type { QueueRun, QueueView } from '../src/queue.ts'
import type { QueueLogEntry } from '../src/queuestore.ts'
import { ask, startPlain } from './api-world.ts'
import { body, buildsOf, finish, itemOf, page, post, questionResult, resultOf, startBuild, startBuilds } from './build-world.ts'
import type { BuildWorld } from './build-world.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject } from './dispatch-world.ts'
import { tempDir, waitFor } from './helpers.ts'

// the fixture's now is a Monday, 10:05 in New York, inside the default hours
const minute = 60_000

const start = async (t: TestContext, options: Parameters<typeof startBuilds>[0] = {}) => {
  const built = await startBuilds(options)
  t.after(built.cleanup)
  return {
    built,
    view: async (): Promise<QueueView> => body<QueueView>(await ask(built.server.port, 'GET', '/api/queue')),
    log: async (): Promise<QueueLogEntry[]> => body<{ entries: QueueLogEntry[] }>(await ask(built.server.port, 'GET', '/api/queue/log')).entries,
    turn: (sent: unknown) => post(built.server, '/api/queue/switch', sent),
    file: async (): Promise<Config> => JSON.parse(await readFile(join(built.home, '.config', 'pit-view', 'config.json'), 'utf8')) as Config,
  }
}
// waits until what the server answers is so
const eventually = async (so: () => Promise<boolean>): Promise<void> => {
  const end = Date.now() + 5_000
  while (!await so()) {
    if (Date.now() > end) throw new Error('timed out waiting for the server')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
const newest = async (built: BuildWorld, id: number): Promise<BuildView | undefined> => (await buildsOf(built.server, id))[0]

test('switched on, it starts the ready automatic items as builds, at most two at once, in the Today order and then by priority, never a manual one, and goes on when one ends', async (t) => {
  const { built, view, log, turn } = await start(t, { task: { priority: 50 } })
  const { server, world } = built
  world.add({ title: 'Second invented item', priority: 40 })
  world.add({ title: 'Third invented item', priority: 90 })
  world.add({ title: 'Held for the owner', priority: 1, executionPolicy: 'manual' })
  world.add({ title: 'Not ready yet', priority: 2, readiness: { ready: false, blockers: [{ code: 'dependency', taskId: 1001, title: null, state: null, reason: 'waits on another' }] } })
  await server.work!.refresh()
  // the third is on today's ranking through its register line
  const sent = await post(server, '/api/intake/batches', { schema: 'pit-view/intake@1', source: { kind: 'meeting', id: 'standup-1', title: 'Invented standup' }, items: [{ key: 'k1', text: 'An invented line' }], today: [{ key: 'k1', why: 'first' }] })
  assert.ok(sent.status < 300, sent.body)
  assert.equal((await post(server, '/api/work/1003/links', { kind: 'register', ref: String(Object.values(body<{ numbers: Record<string, number> }>(sent).numbers)[0]) })).status, 201)
  const off = await view()
  assert.deepEqual([off.state, off.next.map((item) => item.id), off.held.map((item) => [item.id, item.why]), off.running], ['off', [1003, 1002, 1001], [[1004, 'manual']], 0])

  const on = await turn({ enabled: true })
  assert.equal(on.status, 200, on.body)
  await eventually(async () => (await log()).some((entry) => entry.reason === 'maxBuilds'))
  assert.deepEqual([(await newest(built, 1003))?.status, (await newest(built, 1002))?.status, await newest(built, 1001), await newest(built, 1004)], ['running', 'running', undefined, undefined])
  assert.equal((await newest(built, 1003))?.actor, 'work queue')
  assert.equal(world.tasks.get(1003)!.claimedBy, 'pit-view')
  const now = await view()
  assert.deepEqual([now.state, now.until, now.running, now.startedToday, now.next.map((item) => item.id)], ['on', null, 2, 2, [1001]])

  // one ends with a question, and the next takes its place without waiting for a refresh; the question waits for the owner
  await finish(built, (await newest(built, 1003))!.id, questionResult('Which invented one?', { branch: (await newest(built, 1003))!.branch }))
  await eventually(async () => (await log()).filter((entry) => entry.decision === 'started').length === 3)
  assert.equal((await itemOf(server, 1003)).stage, 'needsYou')
  assert.deepEqual((await view()).held.map((item) => item.id), [1004])
  assert.deepEqual((await log()).filter((entry) => entry.decision === 'started').map((entry) => entry.dispatchId).reverse(), [1003, 1002, 1001])
  assert.equal(world.calls.some((call) => call.path === '/api/tasks/1004/claim'), false)
})

test('an item whose last build failed waits in Needs you with a Start button, and the queue does not start it again', async (t) => {
  const { built, view, turn } = await start(t)
  const build = await startBuild(built.server)
  await finish(built, build.id, resultOf({ status: 'failed', pr: null, error: 'The invented tests failed.' }))
  await waitFor(() => built.world.tasks.get(1001)!.claimedBy === null)
  await turn({ enabled: true })
  const run = body<QueueRun>(await post(built.server, '/api/queue/run'))
  assert.deepEqual([run.started, run.skipped.map((skip) => [skip.id, skip.why])], [[], [[1001, 'lastFailed']]])
  const item = await itemOf(built.server)
  assert.deepEqual([item.stage, item.action], ['needsYou', { kind: 'start' }])
  assert.deepEqual((await view()).held.map((held) => held.why), ['lastFailed'])
  // the owner's own Start still works
  assert.equal((await startBuild(built.server)).status, 'running')
})

test('a task made manual in Dispatch since it was last read is not started, though the page still lists it', async (t) => {
  const { built, view, log, turn } = await start(t)
  // a page has just been refreshed, so nothing is read again before the start
  built.server.poller.refresh('manual')
  await built.server.poller.idle()
  await built.server.work!.refresh()
  assert.deepEqual((await view()).next.map((item) => item.id), [1001])
  built.world.tasks.get(1001)!.executionPolicy = 'manual'
  await turn({ enabled: true })
  await eventually(async () => (await log()).some((entry) => entry.reason === 'manual'))
  assert.deepEqual(await buildsOf(built.server), [])
  assert.equal(built.world.tasks.get(1001)!.claims.length, 0)
})

test('the three spans are saved with their end, the switch turns itself off then, and the file says so', async (t) => {
  // nothing is ready, so only the switch moves
  const { built, view, log, turn, file } = await start(t, { task: { readiness: { ready: false, blockers: [] } } })
  assert.equal(body<QueueView>(await turn({ enabled: true, span: 'window' })).until, '2026-10-26T22:00:00.000Z')
  assert.equal(body<QueueView>(await turn({ enabled: true, span: 'off' })).until, null)
  const two = body<QueueView>(await turn({ enabled: true, span: 'twoHours' }))
  assert.equal(Date.parse(two.until!) - built.time.clock.now(), 120 * minute)
  const saved = (await file()).queue as QueueSettings
  assert.deepEqual([saved.enabled, saved.until], [true, two.until])
  built.time.advance(119 * minute)
  assert.equal((await view()).state, 'on')
  built.time.advance(minute)
  assert.equal((await view()).state, 'off')
  await built.server.queue!.check()
  await eventually(async () => (await file()).queue?.enabled === false)
  assert.equal((await file()).queue?.until, undefined)
  assert.deepEqual((await log()).filter((entry) => entry.decision !== 'skipped').map((entry) => [entry.decision, entry.reason])[0], ['turnedOff', 'until'])
})

test('a config saved from a page loaded before the end does not turn the queue on again, and one saved with it on lets it start', async (t) => {
  const { built, file } = await start(t)
  const config = body<Config>(await ask(built.server.port, 'GET', '/api/config'))
  const put = async (queue: Record<string, unknown>) => ask(built.server.port, 'PUT', '/api/config', page(built.server), JSON.stringify({ ...config, queue }))
  const ended = await put({ enabled: true, until: '2026-10-26T14:00:00Z' })
  assert.equal(ended.status, 200, ended.body)
  assert.equal(body<Config>(ended).queue?.enabled, false)
  assert.equal((await file()).queue?.enabled, false)
  await built.server.queue!.check()
  assert.deepEqual(await buildsOf(built.server), [])
  assert.equal((await put({ enabled: true })).status, 200)
  await eventually(async () => (await newest(built, 1001))?.status === 'running')
  assert.equal((await put({ enabled: true, maxBuilds: 0 })).status, 400)
})

test('a server started after the end begins with the switch off, and saves that; one started before it goes on', async (t) => {
  const { built, file } = await start(t, { task: { readiness: { ready: false, blockers: [] } } })
  await post(built.server, '/api/queue/switch', { enabled: true, span: 'twoHours' })
  await built.server.close()
  await built.restart()
  assert.equal((await file()).queue?.enabled, true)
  await built.server.close()
  built.time.advance(3 * 60 * minute)
  await built.restart()
  await eventually(async () => (await file()).queue?.enabled === false)
  assert.equal(body<QueueView>(await ask(built.server.port, 'GET', '/api/queue')).state, 'off')
})

test('switches and saves made at once are each kept: none is written from what another has just replaced', async (t) => {
  const { built, file, turn } = await start(t, { task: { readiness: { ready: false, blockers: [] } } })
  await Promise.all([turn({ enabled: true }), post(built.server, '/api/router/switch', { enabled: true }), turn({ enabled: true, span: 'twoHours' }), post(built.server, '/api/router/switch', { enabled: false }), turn({ enabled: true, span: 'off' })])
  const saved = await file()
  assert.deepEqual([saved.queue?.enabled, saved.queue?.until, saved.router?.enabled], [true, undefined, false])
})

test('Run queue starts the list once with the switch off, and the page\'s view carries the queue', async (t) => {
  const { built, log } = await start(t)
  const answer = await post(built.server, '/api/queue/run')
  assert.equal(answer.status, 200, answer.body)
  assert.deepEqual(body<QueueRun>(answer).started.map(({ id, runner }) => [id, runner]), [[1001, 'claude']])
  assert.equal((await log())[0]?.note, 'Run queue was pressed')
  const shown = body<View>(await ask(built.server.port, 'GET', '/api/view')).queue
  assert.deepEqual([shown?.state, shown?.running, shown?.startedToday], ['off', 1, 1])
})

test('with an empty list, a task made ready in Dispatch since the last read is found by the queue itself, and by Run queue however recent that read is', async (t) => {
  const blocked = { ready: false, blockers: [{ code: 'dependency', taskId: 9, title: null, state: null, reason: 'waits on another' }] }
  for (const press of [false, true]) {
    const { built, view, turn } = await start(t, { task: { readiness: blocked } })
    if (press) {
      // a page has just been refreshed, so the PRs are not read again
      built.server.poller.refresh('manual')
      await built.server.poller.idle()
    }
    await built.server.work!.refresh()
    assert.equal((await view()).waiting, 0)
    built.world.tasks.get(1001)!.readiness = { ready: true, blockers: [] }
    assert.equal((await (press ? post(built.server, '/api/queue/run') : turn({ enabled: true }))).status, 200)
    await eventually(async () => (await newest(built, 1001))?.status === 'running')
  }
})

test('a start whose claim fails takes nothing from the daily limit', async (t) => {
  const { built, view } = await start(t)
  built.world.loseClaim = 500
  const run = body<QueueRun>(await post(built.server, '/api/queue/run'))
  assert.deepEqual([run.started, run.skipped.map((skip) => skip.why)], [[], ['refused']])
  assert.equal((await newest(built, 1001))?.status, 'failed')
  assert.equal((await view()).startedToday, 0)
})

test('the switch refuses what it does not know, every write needs the page\'s token and Origin, and with work items off there is no queue to run', async (t) => {
  const { built, turn } = await start(t)
  for (const sent of [{}, { enabled: 'yes' }, { enabled: true, span: 'forever' }, { enabled: false, span: 'window' }, { enabled: true, extra: 1 }, []]) assert.equal((await turn(sent)).status, 400, JSON.stringify(sent))
  for (const path of ['/api/queue/switch', '/api/queue/run']) assert.equal((await ask(built.server.port, 'POST', path, {}, JSON.stringify({ enabled: true }))).status, 403, path)
  const config = JSON.parse((await ask(built.server.port, 'GET', '/api/config')).body) as Config
  await ask(built.server.port, 'PUT', '/api/config', page(built.server), JSON.stringify({ ...config, queue: { activeHours: { days: ['mon'], from: '08:00', to: '08:01' } } }))
  const off = await startPlain()
  t.after(off.cleanup)
  assert.equal((await ask(off.server.port, 'GET', '/api/queue')).body, 'null')
  assert.equal((await post(off.server, '/api/queue/switch', { enabled: true })).status, 409)
  assert.equal((await post(off.server, '/api/queue/run')).status, 409)
  assert.equal((await post(off.server, '/api/queue/switch', { enabled: false })).status, 200)
})

test('without a work store the queue\'s routes say so and the page works', async (t) => {
  const spare = await tempDir()
  await writeFile(join(spare.dir, 'work.sqlite'), 'invented: not a database, and longer than its header '.repeat(20))
  const plain = await startPlain({ config: { work: { dispatchUrl: fakeDispatchUrl, project: fakeProject } }, extra: { stateDir: spare.dir, dispatch: { fetch: fakeDispatch().fetch, socket: null } } })
  t.after(async () => {
    await plain.cleanup()
    await spare.cleanup()
  })
  for (const [method, path] of [['GET', '/api/queue'], ['GET', '/api/queue/log'], ['POST', '/api/queue/switch'], ['POST', '/api/queue/run']] as const) {
    assert.equal((await ask(plain.server.port, method, path, page(plain.server), method === 'GET' ? undefined : JSON.stringify({ enabled: true }))).status, 503, path)
  }
  assert.equal((await ask(plain.server.port, 'GET', '/api/view')).status, 200)
})
