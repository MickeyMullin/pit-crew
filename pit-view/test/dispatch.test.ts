// test/dispatch.test.ts
// the Dispatch client against an invented Dispatch held in memory: what each call sends and reads, how a failure reads, the token file, and the websocket follower
import assert from 'node:assert/strict'
import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createDispatchClient, DispatchError, fileDispatchToken, followDispatch, followRetryMs, parseTask, tasksChanged } from '../src/dispatch.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject, fakeSockets } from './dispatch-world.ts'
import { fakeTime, tempDir } from './helpers.ts'

const noToken = (): Promise<string | null> => Promise.resolve(null)

test('listProject asks for every status of the one project and keeps only that project\'s tasks', async () => {
  const world = fakeDispatch()
  world.add({ title: 'Invented open task', externalTicket: { system: 'jira', key: 'INV-1', url: null } })
  world.add({ title: 'Invented done task', status: 'done' })
  world.add({ title: 'Invented other project', project: 'Another Invented' })
  const client = createDispatchClient({ baseUrl: `${fakeDispatchUrl}/`, token: noToken, fetch: world.fetch })
  const tasks = await client.listProject(fakeProject)
  assert.deepEqual(tasks.map((task) => task.title), ['Invented open task', 'Invented done task'])
  assert.deepEqual(tasks[0]?.externalTicket, { system: 'jira', key: 'INV-1', url: null })
  assert.deepEqual(tasks[0]?.readiness, { ready: true, blockers: [] })
  assert.equal(world.calls[0]?.path, `/api/tasks?status=all&project=${encodeURIComponent(fakeProject)}`)
  assert.equal(world.calls[0]?.authorization, null)
})

test('getTask reads one task, and answers null for one Dispatch does not have', async () => {
  const world = fakeDispatch()
  const made = world.add({ title: 'Invented task', readiness: { ready: false, blockers: [{ code: 'dependency', taskId: 7, title: 'Invented blocker', state: 'open', reason: 'waits on #7' }] } })
  const client = createDispatchClient({ baseUrl: fakeDispatchUrl, token: noToken, fetch: world.fetch })
  const task = await client.getTask(made.id)
  assert.equal(task?.title, 'Invented task')
  assert.deepEqual(task?.readiness.blockers, [{ code: 'dependency', taskId: 7, title: 'Invented blocker', reason: 'waits on #7' }])
  assert.equal(await client.getTask(9999), null)
})

test('createTask, addNote, claim, release, and close send what Dispatch takes, with the actor', async () => {
  const world = fakeDispatch()
  const client = createDispatchClient({ baseUrl: fakeDispatchUrl, token: noToken, fetch: world.fetch })
  const made = await client.createTask({ title: 'Invented new task', body: 'Invented body', project: fakeProject, externalTicket: { system: 'jira', key: 'INV-9' }, actor: 'invented-agent' })
  assert.deepEqual(world.calls.at(-1), { method: 'POST', path: '/api/tasks', body: { title: 'Invented new task', body: 'Invented body', project: fakeProject, externalTicket: { system: 'jira', key: 'INV-9' }, actor: 'invented-agent', origin: 'api' }, authorization: null })
  assert.equal(made.project, fakeProject)
  await client.addNote(made.id, 'Invented note', 'invented-agent')
  assert.deepEqual(world.tasks.get(made.id)?.notes, [{ text: 'Invented note', actor: 'invented-agent' }])
  await client.claim(made.id, { actor: 'invented-agent', model: 'invented-model' })
  assert.deepEqual(world.calls.at(-1)?.body, { actor: 'invented-agent', model: 'invented-model' })
  // a claim someone else holds is a 409 that names the holder
  await assert.rejects(client.claim(made.id, { actor: 'someone-else' }), (error: Error) => error instanceof DispatchError && error.status === 409 && /held by invented-agent/.test(error.message))
  await client.release(made.id, 'invented-agent')
  assert.deepEqual(world.calls.at(-1)?.body, { actor: 'invented-agent', expectedActor: 'invented-agent' })
  const closed = await client.close(made.id, 'invented-agent', 'Invented closing note')
  assert.equal(closed.status, 'done')
  assert.deepEqual(world.calls.slice(-2).map((call) => `${call.method} ${call.path}`), [`POST /api/tasks/${made.id}/notes`, `PATCH /api/tasks/${made.id}`])
})

test('a refused connection is an unreachable error that says where, and an error status says what Dispatch said', async () => {
  const world = fakeDispatch()
  const client = createDispatchClient({ baseUrl: fakeDispatchUrl, token: noToken, fetch: world.fetch })
  world.down = true
  await assert.rejects(client.listProject(fakeProject), (error: Error) => error instanceof DispatchError && error.kind === 'unreachable' && !error.sent && error.message.includes(fakeDispatchUrl) && /ECONNREFUSED/.test(error.message))
  world.down = false
  world.failWith = { status: 401, error: 'Invalid token' }
  await assert.rejects(client.listProject(fakeProject), (error: Error) => error instanceof DispatchError && error.kind === 'status' && error.status === 401 && /Invalid token/.test(error.message) && /dispatch\.json/.test(error.message))
  world.failWith = null
  const odd = createDispatchClient({ baseUrl: fakeDispatchUrl, token: noToken, fetch: async () => ({ status: 200, ok: true, text: async () => '{"not":"a list"}' }) })
  await assert.rejects(odd.listProject(fakeProject), (error: Error) => error instanceof DispatchError && error.kind === 'answer')
})

test('a claim whose connection was lost or timed out may have reached Dispatch, and the task\'s log says which claims were made', async () => {
  const world = fakeDispatch()
  const { id } = world.add({ title: 'Invented' })
  const client = createDispatchClient({ baseUrl: fakeDispatchUrl, token: noToken, fetch: world.fetch })
  for (const [lose, sent] of [['refused', false], ['late', true], [500, true], ['down', true]] as const) {
    world.loseClaim = lose
    await assert.rejects(client.claim(id, { actor: 'pit-view', session: `s-${lose}` }), (error: Error) => error instanceof DispatchError && error.sent === sent, String(lose))
  }
  world.down = false
  await client.release(id, 'pit-view')
  const freed = await client.readTask(id)
  assert.deepEqual(freed?.claims, [{ actor: 'pit-view', session: 's-500' }, { actor: 'pit-view', session: 's-down' }])
  // who has it now, and who last gave it back
  assert.deepEqual([freed?.holder, freed?.releasedBy], [null, 'pit-view'])
  await client.claim(id, { actor: 'invented-agent', session: 's-now' })
  assert.deepEqual((await client.readTask(id))?.holder, { actor: 'invented-agent', session: 's-now' })
})

test('parseTask refuses what is not a task and keeps only the fields Pit View reads', () => {
  assert.equal(parseTask(null), null)
  assert.equal(parseTask({ id: 1, title: 'x', status: 'archived' }), null)
  assert.equal(parseTask({ id: 0, title: 'x', status: 'open' }), null)
  const task = parseTask({ id: 3, title: 'Invented', status: 'open', secret: 'dropped', readiness: { ready: true, blockers: [{ code: 'policy', reason: 'manual' }] } })
  assert.deepEqual(task?.readiness.blockers, [{ code: 'policy', taskId: null, title: null, reason: 'manual' }])
  assert.equal(Object.hasOwn(task ?? {}, 'secret'), false)
})

test('a task carries the model size Dispatch suggests, and none for one it does not name or a size Pit View does not know', () => {
  const task = { id: 5, title: 'Invented task', status: 'open', project: fakeProject }
  for (const size of ['small', 'medium', 'large', 'epic']) assert.equal(parseTask({ ...task, suggestedModel: size })?.suggestedModel, size)
  for (const size of [undefined, null, '', 'huge', 3]) assert.equal('suggestedModel' in parseTask({ ...task, suggestedModel: size })!, false, String(size))
})

test('the token is read from dispatch.json in the config folder through the guarded open, and sent as a bearer', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const logs: string[] = []
    const token = fileDispatchToken(dir, '~/.config/pit-view/dispatch.json', (line) => logs.push(line))
    assert.equal(await token(), null)
    await writeFile(join(dir, 'dispatch.json'), JSON.stringify({ token: 'invented-dispatch-token' }), { mode: 0o600 })
    assert.equal(await token(), 'invented-dispatch-token')
    const world = fakeDispatch()
    await createDispatchClient({ baseUrl: fakeDispatchUrl, token, fetch: world.fetch }).listProject(fakeProject)
    assert.equal(world.calls[0]?.authorization, 'Bearer invented-dispatch-token')
    // a file others can read is not used, and the reason is logged once, never the token
    await chmod(join(dir, 'dispatch.json'), 0o644)
    assert.equal(await token(), null)
    assert.equal(await token(), null)
    assert.equal(logs.length, 1)
    assert.match(logs[0] ?? '', /must be 0600/)
    assert.doesNotMatch(logs.join('\n'), /invented-dispatch-token/)
    await chmod(join(dir, 'dispatch.json'), 0o600)
    await writeFile(join(dir, 'dispatch.json'), JSON.stringify({ token: 'x', extra: true }))
    assert.equal(await token(), null)
    assert.match(logs.at(-1) ?? '', /must be \{ "token": "\.\.\." \}/)
  } finally {
    await cleanup()
  }
})

test('tasksChanged reads Dispatch\'s tasks messages: the ids, null for any, and undefined for anything else', () => {
  assert.deepEqual(tasksChanged(JSON.stringify({ type: 'tasks', reason: 'updated', ids: [3, 4], at: 'x' })), [3, 4])
  assert.equal(tasksChanged(JSON.stringify({ type: 'tasks', reason: 'reordered', at: 'x' })), null)
  assert.equal(tasksChanged(JSON.stringify({ type: 'tasks', ids: [] })), null)
  assert.equal(tasksChanged(JSON.stringify({ type: 'settings', at: 'x' })), undefined)
  assert.equal(tasksChanged('not json'), undefined)
  assert.equal(tasksChanged(new Uint8Array([1])), undefined)
})

test('the follower opens /ws, reads everything once open, hands on each tasks message, and opens again after a growing wait', async () => {
  const world = fakeDispatch()
  const client = createDispatchClient({ baseUrl: fakeDispatchUrl, token: noToken, fetch: world.fetch })
  const time = fakeTime()
  const sockets = fakeSockets()
  const seen: (number[] | null)[] = []
  const logs: string[] = []
  const follower = followDispatch({ client, token: noToken, socket: sockets.factory, timers: time.timers, onTasks: (ids) => seen.push(ids), log: (line) => logs.push(line) })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sockets.opened.length, 1)
  assert.equal(sockets.opened[0]?.url, 'ws://dispatch.example.test:4200/ws')
  sockets.opened[0]?.emit('open')
  sockets.opened[0]?.emit('message', JSON.stringify({ type: 'tasks', reason: 'note', ids: [1001], at: 'x' }))
  sockets.opened[0]?.emit('message', JSON.stringify({ type: 'scan', scanId: 1, at: 'x' }))
  assert.deepEqual(seen, [null, [1001]])
  sockets.opened[0]?.emit('close')
  sockets.opened[0]?.emit('error')
  time.advance(followRetryMs.first - 1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sockets.opened.length, 1)
  time.advance(1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sockets.opened.length, 2)
  // a second close waits twice as long
  sockets.opened[1]?.emit('close')
  time.advance(followRetryMs.first * 2 - 1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sockets.opened.length, 2)
  time.advance(1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sockets.opened.length, 3)
  assert.equal(logs.length, 1)
  follower.stop()
  assert.equal(sockets.opened[2]?.closed, true)
  assert.equal(time.pending(), 0)
})

test('with a token set, the follower asks for a single-use ticket and opens /ws with it', async () => {
  const world = fakeDispatch()
  const token = (): Promise<string | null> => Promise.resolve('invented-dispatch-token')
  const client = createDispatchClient({ baseUrl: fakeDispatchUrl, token, fetch: world.fetch })
  const sockets = fakeSockets()
  const follower = followDispatch({ client, token, socket: sockets.factory, timers: fakeTime().timers, onTasks: () => {}, log: () => {} })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(sockets.opened[0]?.url, 'ws://dispatch.example.test:4200/ws?ticket=invented-ticket')
  assert.equal(world.calls[0]?.path, '/api/auth/ws-ticket')
  follower.stop()
})
