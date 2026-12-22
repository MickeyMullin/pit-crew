// test/board-server.test.ts
// the Board on a started server against an invented Dispatch (section 13 of DESIGN.md, The Board): / stays the PR page until the homePage setting names the Board, /board and /prs always serve their pages, each work item carries its lane, reason, and action, Verify closes the Dispatch task of an item in Verify with a note and refuses any other, and an item in Verify whose ticket the intake snapshot has in Done is closed at the next read
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { ask, startPlain } from './api-world.ts'
import type { Answer } from './api-world.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject } from './dispatch-world.ts'
import type { FakeDispatch } from './dispatch-world.ts'
import type { WorkItemDetail, WorkList } from '../src/work.ts'

const work = { dispatchUrl: fakeDispatchUrl, project: fakeProject }
const readToken = 'pv_invented-read-token-for-board-tests-00000'
const writeToken = 'pv_invented-write-token-for-board-tests-0000'
const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex')
const tokensFile = JSON.stringify([
  { name: 'reader', scope: 'read', sha256: hashOf(readToken), createdAt: '2026-12-01T09:00:00.000Z' },
  { name: 'builder', scope: 'write', sha256: hashOf(writeToken), createdAt: '2026-12-01T09:00:00.000Z' },
])

const start = async (world: FakeDispatch, config: Record<string, unknown> = { work }) =>
  startPlain({ config, files: { 'tokens.json': tokensFile }, extra: { dispatch: { fetch: world.fetch, socket: null } } })

const page = (server: { token: string, url: string }): Record<string, string> => ({ 'X-Pit-View-Token': server.token, Origin: server.url })
const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` })
const body = <T>(answer: Answer): T => JSON.parse(answer.body) as T

const cycle = async (server: Awaited<ReturnType<typeof start>>['server']): Promise<void> => {
  await server.poller.idle()
  await ask(server.port, 'POST', '/api/refresh')
  await server.poller.idle()
  await server.work?.refresh()
}

// the invented project: a task whose ticket key only the fixture's merged #99 carries, so it is in Verify, and one whose key the open #101 carries, so it is waiting on review
const seed = (world: FakeDispatch) => ({
  merged: world.add({ title: 'Invented weekly summary', externalTicket: { system: 'jira', key: 'ORB-280', url: null } }).id,
  open: world.add({ title: 'Invented webhook retries', externalTicket: { system: 'jira', key: 'ORB-251', url: null } }).id,
})

test('the home page stays the PR page until the homePage setting is changed; /board and /prs always serve their own pages', async () => {
  const world = fakeDispatch()
  const { server, cleanup } = await start(world)
  try {
    const served = async (path: string): Promise<string> => {
      const answer = await ask(server.port, 'GET', path)
      assert.equal(answer.status, 200, path)
      assert.match(answer.type, /^text\/html/, path)
      assert.match(answer.body, new RegExp(`<meta name="pit-view-token" content="${server.token}">`), path)
      return /<title>([^<]*)<\/title>/.exec(answer.body)?.[1] ?? ''
    }
    const stored = body<Record<string, unknown>>(await ask(server.port, 'GET', '/api/config'))
    assert.equal(Object.hasOwn(stored, 'homePage'), false)
    assert.equal(await served('/'), 'fixture')
    assert.equal(await served('/prs'), 'fixture')
    assert.equal(await served('/board'), 'board fixture')
    // a bearer token is never served a page
    for (const path of ['/', '/board', '/prs']) assert.equal((await ask(server.port, 'GET', path, bearer(readToken))).status, 403, path)
    // only prs and board are taken
    const refused = await ask(server.port, 'PUT', '/api/config', page(server), JSON.stringify({ ...stored, homePage: 'work' }))
    assert.equal(refused.status, 400)
    assert.match(body<{ error: string }>(refused).error, /config\.homePage must be one of prs, board/)
    assert.equal(await served('/'), 'fixture')
    // the Board as the home page, at once; the PR page is still at /prs
    const saved = await ask(server.port, 'PUT', '/api/config', page(server), JSON.stringify({ ...stored, homePage: 'board' }))
    assert.equal(saved.status, 200, saved.body)
    assert.equal(body<{ homePage: string }>(saved).homePage, 'board')
    assert.equal(await served('/'), 'board fixture')
    assert.equal(await served('/prs'), 'fixture')
    assert.equal(await served('/index.html'), 'fixture')
    // and back
    assert.equal((await ask(server.port, 'PUT', '/api/config', page(server), JSON.stringify({ ...stored, homePage: 'prs' }))).status, 200)
    assert.equal(await served('/'), 'fixture')
  } finally {
    await cleanup()
  }
})

test('each work item carries its lane, the reason it is there, and its action; Verify closes the task of an item in Verify with a note, and refuses any other', async () => {
  const world = fakeDispatch()
  const ids = seed(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    const list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
    const merged = list.items.find((item) => item.id === ids.merged)!
    assert.deepEqual([merged.stage, merged.lane, merged.reason, merged.action], ['verify', 'verify', 'Every linked PR is merged (#99); check the result, then close the task.', { kind: 'verify' }])
    const open = list.items.find((item) => item.id === ids.open)!
    assert.deepEqual([open.stage, open.lane, open.reason, open.action], ['building', 'agentsWorking', 'Building: #101 has something to fix: changes requested.', { kind: 'open' }])

    // an item not in Verify is refused, and Dispatch is not asked
    const before = world.calls.length
    const early = await ask(server.port, 'POST', `/api/work/${ids.open}/verify`, page(server), '{}')
    assert.equal(early.status, 409)
    assert.match(body<{ error: string }>(early).error, /is in Building, not Verify/)
    assert.equal(world.calls.length, before)
    // bad bodies are refused before Dispatch is asked
    for (const bad of ['[]', '{"note":7}', '{"text":"x"}', JSON.stringify({ note: 'x'.repeat(10_001) })]) {
      assert.equal((await ask(server.port, 'POST', `/api/work/${ids.merged}/verify`, page(server), bad)).status, 400, bad)
    }
    // a read token may not, and the page needs its token
    assert.equal((await ask(server.port, 'POST', `/api/work/${ids.merged}/verify`, bearer(readToken), '{}')).status, 403)
    assert.equal((await ask(server.port, 'POST', `/api/work/${ids.merged}/verify`, { Origin: server.url }, '{}')).status, 403)
    assert.equal(world.calls.length, before)

    // a write token verifies under its own name, with its words after Pit View's
    const verified = await ask(server.port, 'POST', `/api/work/${ids.merged}/verify`, bearer(writeToken), JSON.stringify({ note: '  Checked the summary email in QA.  ' }))
    assert.equal(verified.status, 200, verified.body)
    const item = body<WorkItemDetail>(verified)
    assert.deepEqual([item.status, item.stage, item.lane], ['done', 'done', 'done'])
    const task = world.tasks.get(ids.merged)!
    assert.equal(task.status, 'done')
    assert.deepEqual(task.notes, [{ text: 'Verified in Pit View: every linked PR is merged (#99).\n\nChecked the summary email in QA.', actor: 'builder' }])
    assert.deepEqual(world.calls.filter((call) => call.method === 'PATCH').map((call) => [call.path, call.body]), [[`/api/tasks/${ids.merged}`, { status: 'done', actor: 'builder' }]])
    // the read copy moved at once
    assert.equal(body<WorkList>(await ask(server.port, 'GET', '/api/work')).items.find((entry) => entry.id === ids.merged)?.lane, 'done')
    // again is refused: it is done now
    assert.equal((await ask(server.port, 'POST', `/api/work/${ids.merged}/verify`, page(server), '{}')).status, 409)
  } finally {
    await cleanup()
  }
})

test('the page verifies as pit-view with no words of its own, and a refusal from Dispatch is answered 502 with the task left open', async () => {
  const world = fakeDispatch()
  const ids = seed(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    world.failWith = { status: 500, error: 'Invented outage' }
    const failed = await ask(server.port, 'POST', `/api/work/${ids.merged}/verify`, page(server), '{}')
    assert.equal(failed.status, 502)
    assert.match(body<{ error: string }>(failed).error, /Invented outage/)
    assert.equal(world.tasks.get(ids.merged)?.status, 'open')
    world.failWith = null
    const verified = await ask(server.port, 'POST', `/api/work/${ids.merged}/verify`, page(server), '{}')
    assert.equal(verified.status, 200, verified.body)
    assert.deepEqual(world.tasks.get(ids.merged)?.notes, [{ text: 'Verified in Pit View: every linked PR is merged (#99).', actor: 'pit-view' }])
  } finally {
    await cleanup()
  }
})

test('an item in Verify whose ticket the intake snapshot has in Done is closed at the next read with a note naming the status; one In Progress, or not in Verify, is left open', async () => {
  const world = fakeDispatch()
  const ids = seed(world)
  const { server, cleanup, logs } = await start(world)
  try {
    await cycle(server)
    const snapshot = (statusCategory: string, status: string) => JSON.stringify({
      schema: 'pit-view/intake@1',
      source: { kind: 'jira', id: `snapshot-${statusCategory}` },
      items: [],
      tickets: [
        { key: 'ORB-280', summary: 'Invented summary', status, statusCategory, assignee: 'viewer', parent: null, updated: '2026-12-16T10:00:00Z' },
        { key: 'ORB-251', summary: 'Invented retries', status: 'Closed', statusCategory: 'done', assignee: 'viewer', parent: null, updated: '2026-12-16T10:00:00Z' },
      ],
    })
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', bearer(writeToken), snapshot('indeterminate', 'In Progress'))).status, 201)
    await server.work?.refresh()
    assert.equal(world.tasks.get(ids.merged)?.status, 'open')
    const shown = body<WorkList>(await ask(server.port, 'GET', '/api/work')).items.find((item) => item.id === ids.merged)
    assert.equal(shown?.ticketStatus, 'In Progress')
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', bearer(writeToken), snapshot('Done', 'Released'))).status, 201)
    await server.work?.refresh()
    assert.equal(world.tasks.get(ids.merged)?.status, 'done')
    assert.deepEqual(world.tasks.get(ids.merged)?.notes, [{ text: 'Closed by Pit View: every linked PR is merged (#99), and ORB-280 is Released in Jira.', actor: 'pit-view' }])
    assert.ok(logs.includes(`work: closed work item #${ids.merged}: ORB-280 is Released`))
    // its PR is open, so a Done ticket does not close it
    assert.equal(world.tasks.get(ids.open)?.status, 'open')
    assert.equal(body<WorkList>(await ask(server.port, 'GET', '/api/work')).items.find((item) => item.id === ids.merged)?.lane, 'done')
  } finally {
    await cleanup()
  }
})

test('closing by ticket refused by Dispatch writes no note, and the next read that closes it writes the note once', async () => {
  const world = fakeDispatch()
  const ids = seed(world)
  // Dispatch refuses only the status change while refusing is set
  let refusing = true
  const fetch: FakeDispatch['fetch'] = (url, init) => refusing && init.method === 'PATCH'
    ? Promise.resolve({ status: 403, ok: false, text: () => Promise.resolve(JSON.stringify({ error: 'Invented refusal' })) })
    : world.fetch(url, init)
  const { server, cleanup, logs } = await startPlain({ config: { work }, files: { 'tokens.json': tokensFile }, extra: { dispatch: { fetch, socket: null } } })
  try {
    await cycle(server)
    const snapshot = JSON.stringify({ schema: 'pit-view/intake@1', source: { kind: 'jira', id: 'snapshot' }, items: [], tickets: [{ key: 'ORB-280', summary: 'Invented summary', status: 'Done', statusCategory: 'done', assignee: 'viewer', parent: null, updated: '2026-12-16T10:00:00Z' }] })
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', bearer(writeToken), snapshot)).status, 201)
    await server.work?.refresh()
    await server.work?.refresh()
    assert.equal(world.tasks.get(ids.merged)?.status, 'open')
    assert.deepEqual(world.tasks.get(ids.merged)?.notes, [])
    // logged once for the two refusals
    assert.equal(logs.filter((line) => line.startsWith(`work: work item #${ids.merged} could not be closed:`)).length, 1)
    refusing = false
    await server.work?.refresh()
    await server.work?.refresh()
    assert.equal(world.tasks.get(ids.merged)?.status, 'done')
    assert.deepEqual(world.tasks.get(ids.merged)?.notes, [{ text: 'Closed by Pit View: every linked PR is merged (#99), and ORB-280 is Done in Jira.', actor: 'pit-view' }])
  } finally {
    await cleanup()
  }
})

test('a close by ticket still writes its note to the Dispatch that closed the task when work items are turned off while the close is on its way', async () => {
  const world = fakeDispatch()
  const ids = seed(world)
  // the status change waits until the test lets it through
  let hold: Promise<void> | null = null
  let release = (): void => {}
  let reached = (): void => {}
  const arrived = new Promise<void>((resolve) => {
    reached = resolve
  })
  const fetch: FakeDispatch['fetch'] = async (url, init) => {
    if (hold !== null && init.method === 'PATCH') {
      reached()
      await hold
    }
    return world.fetch(url, init)
  }
  const { server, cleanup, logs } = await startPlain({ config: { work }, files: { 'tokens.json': tokensFile }, extra: { dispatch: { fetch, socket: null } } })
  try {
    await cycle(server)
    const snapshot = JSON.stringify({ schema: 'pit-view/intake@1', source: { kind: 'jira', id: 'snapshot' }, items: [], tickets: [{ key: 'ORB-280', summary: 'Invented summary', status: 'Done', statusCategory: 'done', assignee: 'viewer', parent: null, updated: '2026-12-16T10:00:00Z' }] })
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', bearer(writeToken), snapshot)).status, 201)
    hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const refreshing = server.work?.refresh()
    await arrived
    const stored = body<Record<string, unknown>>(await ask(server.port, 'GET', '/api/config'))
    const { work: _work, ...off } = stored
    assert.equal((await ask(server.port, 'PUT', '/api/config', page(server), JSON.stringify(off))).status, 200)
    release()
    await refreshing
    assert.equal(world.tasks.get(ids.merged)?.status, 'done')
    assert.deepEqual(world.tasks.get(ids.merged)?.notes, [{ text: 'Closed by Pit View: every linked PR is merged (#99), and ORB-280 is Done in Jira.', actor: 'pit-view' }])
    assert.equal(logs.some((line) => line.includes('its note could not be written')), false)
  } finally {
    await cleanup()
  }
})
