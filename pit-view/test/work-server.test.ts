// test/work-server.test.ts
// work items on a started server against an invented Dispatch: the poll cycle reads the project and links PRs by ticket key, a link removed by hand stays removed, an unreachable Dispatch leaves the PR page as it was and says why the work list is empty, and the routes create items and links as the page or a write token
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { ask, startPlain } from './api-world.ts'
import type { Answer } from './api-world.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject, fakeSockets } from './dispatch-world.ts'
import type { FakeDispatch } from './dispatch-world.ts'
import { scenario } from './fixtures/scenario.ts'
import type { WorkItemDetail, WorkList } from '../src/work.ts'
import type { SocketFactory } from '../src/dispatch.ts'

const work = { dispatchUrl: fakeDispatchUrl, project: fakeProject }
const readToken = 'pv_invented-read-token-for-work-tests-0000000'
const writeToken = 'pv_invented-write-token-for-work-tests-000000'
const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex')
const tokensFile = JSON.stringify([
  { name: 'reader', scope: 'read', sha256: hashOf(readToken), createdAt: '2026-12-01T09:00:00.000Z' },
  { name: 'builder', scope: 'write', sha256: hashOf(writeToken), createdAt: '2026-12-01T09:00:00.000Z' },
])

// the invented project: a task per ticket key in the fixture PRs' titles, two tasks sharing one key, a dismissed task, and a blocked one
const seedWorld = (world: FakeDispatch) => ({
  retry: world.add({ title: 'Invented webhook retries', externalTicket: { system: 'jira', key: 'orb-251', url: null } }).id,
  fuzzy: world.add({ title: 'Invented fuzzy search', externalTicket: { system: 'jira', key: 'ORB-290', url: null } }).id,
  keysA: world.add({ title: 'Invented session keys, part one', externalTicket: { system: 'jira', key: 'ORB-198', url: null } }).id,
  keysB: world.add({ title: 'Invented session keys, part two', externalTicket: { system: 'jira', key: 'ORB-198', url: null } }).id,
  dismissed: world.add({ title: 'Invented dismissed task', status: 'dismissed' }).id,
  blocked: world.add({ title: 'Invented blocked task', readiness: { ready: false, blockers: [{ code: 'dependency', taskId: 1, title: 'Invented', state: 'open', reason: 'waits on #1' }] } }).id,
})

const start = async (world: FakeDispatch, { config = { work }, socket = null }: { config?: Record<string, unknown>, socket?: SocketFactory | null } = {}) =>
  startPlain({ config, files: { 'tokens.json': tokensFile }, extra: { dispatch: { fetch: world.fetch, socket } } })

const page = (server: { token: string, url: string }): Record<string, string> => ({ 'X-Pit-View-Token': server.token, Origin: server.url })
const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` })
const body = <T>(answer: Answer): T => JSON.parse(answer.body) as T

// one refresh cycle and the work refresh it starts, both finished
const cycle = async (server: Awaited<ReturnType<typeof start>>['server']): Promise<void> => {
  await server.poller.idle()
  await ask(server.port, 'POST', '/api/refresh')
  await server.poller.idle()
  await server.work?.refresh()
}

test('the poll cycle reads the project: a PR whose title carries a task\'s ticket key shows as linked, and dismissed tasks are not shown', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    const list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
    assert.equal(list.dispatch.state, 'ok')
    assert.equal(list.note, null)
    assert.deepEqual(list.items.map((item) => item.id), [ids.retry, ids.fuzzy, ids.keysA, ids.keysB, ids.blocked])
    const retry = list.items.find((item) => item.id === ids.retry)
    assert.equal(retry?.ticketKey, 'ORB-251')
    assert.deepEqual(retry?.prs.map((pr) => [pr.number, pr.state, pr.origin]), [[101, 'open', 'auto']])
    // its PR has a standing change request, which the fix router sees and would work on, so it is not waiting on a reviewer
    assert.equal(retry?.stage, 'building')
    // a draft PR's item is Building
    const fuzzy = list.items.find((item) => item.id === ids.fuzzy)
    assert.deepEqual(fuzzy?.prs.map((pr) => [pr.number, pr.state]), [[103, 'draft']])
    assert.equal(fuzzy?.stage, 'building')
    // one key on two tasks links neither, and the PR is unlinked with the reason
    assert.deepEqual(list.items.filter((item) => item.id === ids.keysA || item.id === ids.keysB).map((item) => item.prs.length), [0, 0])
    assert.match(list.unlinked.find((pr) => pr.number === 108)?.reason ?? '', /ORB-198 is the ticket of more than one work item/)
    // a PR with no key and no token is unlinked with no reason
    assert.equal(list.unlinked.find((pr) => pr.number === 109)?.reason, null)
    assert.equal(list.items.find((item) => item.id === ids.blocked)?.stage, 'blocked')
    // filters
    assert.deepEqual(body<WorkList>(await ask(server.port, 'GET', '/api/work?stage=building')).items.map((item) => item.id), [ids.retry, ids.fuzzy])
    assert.deepEqual(body<WorkList>(await ask(server.port, 'GET', '/api/work?ticket=orb-251')).items.map((item) => item.id), [ids.retry])
    assert.deepEqual(body<WorkList>(await ask(server.port, 'GET', '/api/work?q=session%20keys')).items.map((item) => item.id), [ids.keysA, ids.keysB])
    assert.equal((await ask(server.port, 'GET', '/api/work?stage=nonsense')).status, 400)
    // a read token reads it
    assert.equal((await ask(server.port, 'GET', `/api/work/${ids.retry}`, bearer(readToken))).status, 200)
  } finally {
    await cleanup()
  }
})

test('a refresh cycle alone reads Dispatch and links the PRs, with no other call', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const { server, cleanup } = await start(world)
  try {
    await server.poller.idle()
    await ask(server.port, 'POST', '/api/refresh')
    await server.poller.idle()
    let list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
    for (let tries = 0; list.dispatch.state !== 'ok' && tries < 100; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
    }
    assert.equal(list.dispatch.state, 'ok')
    assert.deepEqual(list.items.find((item) => item.id === ids.retry)?.prs.map((pr) => pr.number), [101])
  } finally {
    await cleanup()
  }
})

test('a link removed by hand is not made again by the next cycle, and the PR is listed as unlinked with the reason', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    const before = body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${ids.retry}`))
    const linkId = before.prs[0]?.linkId
    assert.ok(linkId !== undefined)
    // the page's token and Origin are needed
    assert.equal((await ask(server.port, 'DELETE', `/api/work/${ids.retry}/links/${linkId}`)).status, 403)
    const removed = await ask(server.port, 'DELETE', `/api/work/${ids.retry}/links/${linkId}`, page(server))
    assert.equal(removed.status, 200)
    assert.equal(body<{ removedAt: string | null }>(removed).removedAt, new Date(Date.parse(scenario.now)).toISOString())
    await cycle(server)
    await cycle(server)
    const after = body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${ids.retry}`))
    assert.deepEqual(after.prs, [])
    assert.deepEqual(after.removedLinks.map((link) => [link.id, link.ref, link.actor]), [[linkId, `${scenario.repo}#101`, 'pit-view']])
    assert.equal(after.stage, 'ready')
    const list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
    assert.match(list.unlinked.find((pr) => pr.number === 101)?.reason ?? '', /removed by hand/)
    // attaching it again by hand brings it back as a manual link
    const again = await ask(server.port, 'POST', `/api/work/${ids.retry}/links`, page(server), JSON.stringify({ kind: 'pr', ref: 101 }))
    assert.equal(again.status, 201)
    assert.deepEqual(body<{ id: number, origin: string, removedAt: null }>(again), { ...body<object>(again), id: linkId, origin: 'manual', removedAt: null })
  } finally {
    await cleanup()
  }
})

test('automatic links are weighed again each cycle: a key a second task takes later unlinks the PR with the reason, a hand link stays, and the link comes back when the key is one task\'s again', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    assert.deepEqual(body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${ids.retry}`)).prs.map((pr) => [pr.number, pr.origin]), [[101, 'auto']])
    // PR 104 carries ORB-260, which no task has yet; link it by hand to the blocked task
    assert.equal((await ask(server.port, 'POST', `/api/work/${ids.blocked}/links`, page(server), JSON.stringify({ kind: 'pr', ref: 104 }))).status, 201)
    const second = world.add({ title: 'Invented webhook retries, again', externalTicket: { system: 'jira', key: 'ORB-251', url: null } }).id
    world.add({ title: 'Invented task taking the hand-linked key', externalTicket: { system: 'jira', key: 'ORB-260', url: null } })
    await cycle(server)
    const list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
    assert.deepEqual(list.items.filter((item) => item.id === ids.retry || item.id === second).map((item) => item.prs.length), [0, 0])
    assert.match(list.unlinked.find((pr) => pr.number === 101)?.reason ?? '', /ORB-251 is the ticket of more than one work item/)
    // the dropped automatic link is not a removal by hand
    assert.deepEqual(body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${ids.retry}`)).removedLinks, [])
    // the hand link is left where it was
    assert.deepEqual(list.items.find((item) => item.id === ids.blocked)?.prs.map((pr) => [pr.number, pr.origin]), [[104, 'manual']])
    assert.equal(list.unlinked.some((pr) => pr.number === 104), false)
    // once the key is one task's again, the automatic link is made again
    const task = world.tasks.get(second)
    assert.ok(task !== undefined)
    task.status = 'dismissed'
    await cycle(server)
    assert.deepEqual(body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${ids.retry}`)).prs.map((pr) => [pr.number, pr.origin]), [[101, 'auto']])
  } finally {
    await cleanup()
  }
})

test('a ready item with any link is no longer Ready: a ticket or a register line counts as much as a PR', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    const stage = async (id: number): Promise<string> => body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${id}`)).stage
    // the two tasks sharing a key have no PR and Dispatch calls them ready
    assert.equal(await stage(ids.keysA), 'ready')
    assert.equal(await stage(ids.keysB), 'ready')
    assert.equal((await ask(server.port, 'POST', `/api/work/${ids.keysA}/links`, page(server), JSON.stringify({ kind: 'ticket', ref: 'ORB-198' }))).status, 201)
    // a register line must be in the register to be linked
    assert.equal((await ask(server.port, 'POST', `/api/work/${ids.keysB}/links`, page(server), JSON.stringify({ kind: 'register', ref: 3 }))).status, 404)
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', page(server), JSON.stringify({ schema: 'pit-view/intake@1', source: { kind: 'meeting', id: 'invented-standup' }, items: [{ key: 'invented-standup/3', number: 3, text: 'An invented line' }] }))).status, 201)
    assert.equal((await ask(server.port, 'POST', `/api/work/${ids.keysB}/links`, page(server), JSON.stringify({ kind: 'register', ref: 3 }))).status, 201)
    assert.equal(await stage(ids.keysA), 'planned')
    assert.equal(await stage(ids.keysB), 'planned')
  } finally {
    await cleanup()
  }
})

test('with Dispatch unreachable, the PR page answers as it does with work items off, and the work list says why it is empty', async () => {
  const world = fakeDispatch()
  seedWorld(world)
  world.down = true
  const down = await start(world)
  const off = await start(fakeDispatch(), { config: {} })
  try {
    await cycle(down.server)
    await cycle(off.server)
    const normalize = (text: string, run: { server: { port: number, token: string }, home: string }): unknown => JSON.parse(text.split(run.home).join('{home}').split(run.server.token).join('{token}').split(`:${run.server.port}`).join(':{port}'))
    const view = await ask(down.server.port, 'GET', '/api/view')
    assert.equal(view.status, 200)
    // the work queue shows only while work items are on, and with nothing to queue it is all that differs
    const { queue, ...rest } = normalize(view.body, down) as { queue?: { waiting: number, state: string } }
    assert.deepEqual([queue?.state, queue?.waiting], ['off', 0])
    assert.deepEqual(rest, normalize((await ask(off.server.port, 'GET', '/api/view')).body, off))
    // and it holds the PRs, so the comparison is of a real page, not of two empty ones
    const shown = body<{ mine: { groups: { rows: unknown[] }[] }, others: { groups: { rows: unknown[] }[] } }>(view)
    assert.equal([...shown.mine.groups, ...shown.others.groups].reduce((count, group) => count + group.rows.length, 0), scenario.openTotal)
    const list = body<WorkList>(await ask(down.server.port, 'GET', '/api/work'))
    assert.equal(list.dispatch.state, 'failed')
    assert.deepEqual(list.items, [])
    assert.match(list.note ?? '', /^No work items: Dispatch could not be read \(Dispatch at http:\/\/dispatch\.example\.test:4200 cannot be reached: .*ECONNREFUSED/)
    assert.equal(down.logs.filter((line) => line.startsWith('work: ')).length, 1, 'the failure is logged once, not every cycle')
    // with work items off, the list says how to turn them on, and nothing asked Dispatch
    const offList = body<WorkList>(await ask(off.server.port, 'GET', '/api/work'))
    assert.equal(offList.dispatch.state, 'off')
    assert.match(offList.note ?? '', /Work items are off/)
    // and creating one says the same
    assert.equal((await ask(off.server.port, 'POST', '/api/work', page(off.server), JSON.stringify({ title: 'Invented' }))).status, 409)
  } finally {
    await down.cleanup()
    await off.cleanup()
  }
})

test('items read before Dispatch became unreachable are still shown, with a note saying when they were read', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    world.down = true
    await cycle(server)
    const list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
    assert.equal(list.dispatch.state, 'failed')
    assert.ok(list.items.some((item) => item.id === ids.retry))
    assert.match(list.note ?? '', /these are the work items as read at /)
    world.down = false
    await cycle(server)
    assert.equal(body<WorkList>(await ask(server.port, 'GET', '/api/work')).dispatch.state, 'ok')
  } finally {
    await cleanup()
  }
})

test('POST /api/work makes the Dispatch task in the project with its ticket, as the page or a write token, and links a PR carrying the key at once', async () => {
  const world = fakeDispatch()
  seedWorld(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    const made = await ask(server.port, 'POST', '/api/work', page(server), JSON.stringify({ title: 'Invented sync status', body: 'Invented body', ticketKey: 'orb-260' }))
    assert.equal(made.status, 201)
    const item = body<WorkItemDetail>(made)
    const task = world.tasks.get(item.id)
    assert.equal(task?.project, fakeProject)
    assert.deepEqual(task?.externalTicket, { url: null, system: 'jira', key: 'ORB-260' })
    assert.equal(task?.actor, 'pit-view')
    assert.equal(item.ticketKey, 'ORB-260')
    // PR 104's title carries ORB-260
    assert.deepEqual(item.prs.map((pr) => pr.number), [104])
    const byToken = await ask(server.port, 'POST', '/api/work', bearer(writeToken), JSON.stringify({ title: 'Invented by a token' }))
    assert.equal(byToken.status, 201)
    assert.equal(world.tasks.get(body<WorkItemDetail>(byToken).id)?.actor, 'builder')
    assert.equal((await ask(server.port, 'POST', '/api/work', bearer(readToken), JSON.stringify({ title: 'Invented' }))).status, 403)
    assert.equal((await ask(server.port, 'POST', '/api/work', page(server), JSON.stringify({ title: '' }))).status, 400)
    assert.equal((await ask(server.port, 'POST', '/api/work', page(server), JSON.stringify({ title: 'x', ticketKey: 'not a key' }))).status, 400)
    assert.equal((await ask(server.port, 'POST', '/api/work', page(server), JSON.stringify({ title: 'x', extra: 1 }))).status, 400)
    world.down = true
    const failed = await ask(server.port, 'POST', '/api/work', page(server), JSON.stringify({ title: 'Invented while down' }))
    assert.equal(failed.status, 502)
    assert.match(body<{ error: string }>(failed).error, /cannot be reached/)
  } finally {
    await cleanup()
  }
})

test('linking by hand a PR auto-linking already linked makes it a hand link, which a later key clash leaves in place', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    const before = body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${ids.retry}`)).prs
    assert.deepEqual(before.map((pr) => [pr.number, pr.origin]), [[101, 'auto']])
    const claimed = await ask(server.port, 'POST', `/api/work/${ids.retry}/links`, bearer(writeToken), JSON.stringify({ kind: 'pr', ref: 101 }))
    assert.equal(claimed.status, 200)
    assert.deepEqual(body<{ id: number, origin: string, actor: string, removedAt: null }>(claimed), { ...body<object>(claimed), id: before[0]?.linkId, origin: 'manual', actor: 'builder', removedAt: null })
    // a second task taking the key would unlink an automatic link; the hand link stays
    world.add({ title: 'Invented webhook retries, again', externalTicket: { system: 'jira', key: 'ORB-251', url: null } })
    await cycle(server)
    const list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
    assert.deepEqual(list.items.find((item) => item.id === ids.retry)?.prs.map((pr) => [pr.number, pr.origin]), [[101, 'manual']])
    assert.equal(list.unlinked.some((pr) => pr.number === 101), false)
    // a repeat of a hand link leaves it as it is
    const repeat = await ask(server.port, 'POST', `/api/work/${ids.retry}/links`, page(server), JSON.stringify({ kind: 'pr', ref: 101 }))
    assert.equal(repeat.status, 200)
    assert.equal(body<{ actor: string }>(repeat).actor, 'builder')
  } finally {
    await cleanup()
  }
})

test('links by hand: a PR belongs to one work item, a repeat is answered as it stands, and bad input is refused', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    const taken = await ask(server.port, 'POST', `/api/work/${ids.blocked}/links`, page(server), JSON.stringify({ kind: 'pr', ref: '#101' }))
    assert.equal(taken.status, 409)
    assert.match(body<{ error: string }>(taken).error, new RegExp(`linked to work item #${ids.retry}`))
    const branch = await ask(server.port, 'POST', `/api/work/${ids.blocked}/links`, bearer(writeToken), JSON.stringify({ kind: 'branch', ref: 'feature/invented' }))
    assert.equal(branch.status, 201)
    assert.equal(body<{ actor: string }>(branch).actor, 'builder')
    assert.equal((await ask(server.port, 'POST', `/api/work/${ids.blocked}/links`, page(server), JSON.stringify({ kind: 'branch', ref: 'feature/invented' }))).status, 200)
    // a branch with no PR yet is Building, ahead of Blocked
    assert.equal(body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${ids.blocked}`)).stage, 'building')
    assert.equal((await ask(server.port, 'POST', `/api/work/${ids.blocked}/links`, page(server), JSON.stringify({ kind: 'nonsense', ref: 'x' }))).status, 400)
    assert.equal((await ask(server.port, 'POST', `/api/work/${ids.blocked}/links`, page(server), JSON.stringify({ kind: 'pr', ref: 'abc' }))).status, 400)
    assert.equal((await ask(server.port, 'POST', '/api/work/987654/links', page(server), JSON.stringify({ kind: 'branch', ref: 'x' }))).status, 404)
    assert.equal((await ask(server.port, 'DELETE', `/api/work/${ids.blocked}/links/987654`, page(server))).status, 404)
    assert.equal((await ask(server.port, 'GET', '/api/work/987654')).status, 404)
    assert.equal((await ask(server.port, 'GET', '/api/work/abc')).status, 400)
    assert.equal((await ask(server.port, 'POST', `/api/work/${ids.blocked}/links`, bearer(readToken), JSON.stringify({ kind: 'branch', ref: 'y' }))).status, 403)
  } finally {
    await cleanup()
  }
})

test('a task changed in Dispatch is read again from its websocket message, without waiting for a cycle', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const sockets = fakeSockets()
  const { server, cleanup } = await start(world, { socket: sockets.factory })
  try {
    await cycle(server)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(sockets.opened.length, 1)
    world.tasks.get(ids.fuzzy)!.title = 'Invented fuzzy search, renamed'
    world.tasks.get(ids.blocked)!.status = 'dismissed'
    const calls = world.calls.length
    sockets.opened[0]?.emit('message', JSON.stringify({ type: 'tasks', reason: 'updated', ids: [ids.fuzzy, ids.blocked], at: 'x' }))
    await server.work?.refresh()
    const list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
    assert.equal(list.items.find((item) => item.id === ids.fuzzy)?.title, 'Invented fuzzy search, renamed')
    assert.equal(list.items.some((item) => item.id === ids.blocked), false)
    assert.ok(world.calls.slice(calls).some((call) => call.path === `/api/tasks/${ids.fuzzy}`))
  } finally {
    await cleanup()
  }
})

test('the work settings are saved with the config and refused when they are not sound; a save turns work items on at once', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const { server, cleanup } = await start(world, { config: {} })
  try {
    const stored = body<Record<string, unknown>>(await ask(server.port, 'GET', '/api/config'))
    assert.equal(Object.hasOwn(stored, 'work'), false)
    for (const [bad, message] of [
      [{ dispatchUrl: 'ftp://dispatch.example.test', project: 'x' }, /work\.dispatchUrl must start with http/],
      [{ dispatchUrl: 'http://user:pw@dispatch.example.test', project: 'x' }, /user name or password/],
      [{ dispatchUrl: 'http://dispatch.example.test/?a=1', project: 'x' }, /query or a fragment/],
      [{ dispatchUrl: fakeDispatchUrl, project: '  ' }, /work\.project must name/],
      [{ dispatchUrl: fakeDispatchUrl }, /work\.project must be a string/],
      [{ dispatchUrl: fakeDispatchUrl, project: 'x', token: 'y' }, /work\.token is not a known setting/],
    ] as const) {
      const answer = await ask(server.port, 'PUT', '/api/config', page(server), JSON.stringify({ ...stored, work: bad }))
      assert.equal(answer.status, 400, JSON.stringify(bad))
      assert.match(body<{ error: string }>(answer).error, message)
    }
    const saved = await ask(server.port, 'PUT', '/api/config', page(server), JSON.stringify({ ...stored, work: { dispatchUrl: `${fakeDispatchUrl}/`, project: ` ${fakeProject} ` } }))
    assert.equal(saved.status, 200)
    assert.deepEqual(body<{ work: unknown }>(saved).work, work)
    await server.work?.refresh()
    const list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
    assert.equal(list.dispatch.state, 'ok')
    assert.ok(list.items.some((item) => item.id === ids.retry))
  } finally {
    await cleanup()
  }
})

test('an old needsInput run (even with a linked session) superseded by a newer done run does not leave the work item in Needs you', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const { server, home, cleanup } = await start(world)
  try {
    await cycle(server)
    const base = {
      repo: scenario.repo, number: 101, command: 'review-pr', args: ['101'], runner: 'claude' as const, label: 'Review', cwd: '~/agents/worktrees/run-1',
      origin: 'manual' as const, pid: null, pidStartedAt: null, lastStepAt: null, step: null, stepState: null,
      sessionId: null, result: null, note: null, costUsd: null, resume: null, posting: false,
    }
    const oldRun = server.cache.createRun({ ...base, status: 'needsInput', sessionId: 'sess-old', startedAt: '2026-10-26T10:00:00Z', finishedAt: '2026-10-26T10:01:00Z' }, (id) => `~/runs/${id}`)
    const workDb = new (await import('node:sqlite')).DatabaseSync((await import('../src/workstore.ts')).workStoreFile((await import('../src/config.ts')).stateDir(home)))
    try {
      workDb.prepare(`INSERT INTO sessions (key, provider, session_id, origin, repo, pr_numbers, run_id, last_at) VALUES (?, 'claude', 'sess-old', 'pitview', ?, '[101]', ?, '2020-01-01T00:00:00.000Z')`).run('claude:sess-old', scenario.repo, oldRun.id)
    } finally {
      workDb.close()
    }
    assert.equal(body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${ids.retry}`)).stage, 'needsYou')
    server.cache.createRun({ ...base, status: 'done', startedAt: '2026-10-26T10:05:00Z', finishedAt: '2026-10-26T10:06:00Z' }, (id) => `~/runs/${id}`)
    assert.notEqual(body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${ids.retry}`)).stage, 'needsYou')
  } finally {
    await cleanup()
  }
})

test('a linked session whose Pit View run is needsInput puts the work item in Needs you', async () => {
  const world = fakeDispatch()
  const ids = seedWorld(world)
  const { server, home, cleanup } = await start(world)
  try {
    await cycle(server)
    const run = server.cache.createRun({
      repo: scenario.repo, number: 999, command: 'review-pr', args: ['999'], runner: 'claude', label: 'Review', cwd: '~/agents/worktrees/run-q',
      status: 'needsInput', origin: 'manual', pid: null, pidStartedAt: null, startedAt: '2026-10-26T10:00:00Z', lastStepAt: null, step: null, stepState: null,
      finishedAt: '2026-10-26T10:01:00Z', sessionId: 'sess-q', result: null, note: null, costUsd: null, resume: null, posting: false,
    }, (id) => `~/runs/${id}`)
    // link a session row directly to the blocked item (no PR linked) whose run_id points at the needsInput run
    const workDb = new (await import('node:sqlite')).DatabaseSync((await import('../src/workstore.ts')).workStoreFile((await import('../src/config.ts')).stateDir(home)))
    try {
      workDb.prepare(`INSERT INTO sessions (key, provider, session_id, origin, repo, run_id, last_at) VALUES (?, 'claude', 'sess-q', 'pitview', ?, ?, '2020-01-01T00:00:00.000Z')`).run('claude:sess-q', scenario.repo, run.id)
    } finally {
      workDb.close()
    }
    const linked = await ask(server.port, 'POST', `/api/work/${ids.blocked}/links`, page(server), JSON.stringify({ kind: 'session', ref: 'claude:sess-q' }))
    assert.equal(linked.status, 201)
    assert.equal(body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${ids.blocked}`)).stage, 'needsYou')
  } finally {
    await cleanup()
  }
})

test('POST /api/work still reports the created task against its original scope if work settings change while Dispatch creates it', async () => {
  const world = fakeDispatch()
  seedWorld(world)
  const inCreate = Promise.withResolvers<void>()
  const waitCreate = Promise.withResolvers<void>()
  const origFetch = world.fetch
  world.fetch = async (url, init) => {
    if (init?.method === 'POST' && url.endsWith('/api/tasks')) {
      inCreate.resolve()
      await waitCreate.promise
    }
    return origFetch(url, init)
  }
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    const pending = ask(server.port, 'POST', '/api/work', page(server), JSON.stringify({ title: 'Created across settings switch' }))
    await inCreate.promise
    const stored = body<Record<string, unknown>>(await ask(server.port, 'GET', '/api/config'))
    const switched = await ask(server.port, 'PUT', '/api/config', page(server), JSON.stringify({ ...stored, work: { dispatchUrl: fakeDispatchUrl, project: 'Other Project' } }))
    assert.equal(switched.status, 200)
    waitCreate.resolve()
    const created = await pending
    assert.equal(created.status, 201)
    assert.equal(body<WorkItemDetail>(created).title, 'Created across settings switch')
  } finally {
    await cleanup()
  }
})
