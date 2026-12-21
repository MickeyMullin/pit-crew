// test/inbox-server.test.ts
// the Inbox on a started server against an invented Dispatch (section 16 of DESIGN.md, The Inbox and promotion): Promote makes one Dispatch task with the project, the client code, the ticket key, and the line's text and source link, and links the line, and doing it again, or twice at once, makes no second; a line naming the ticket key of a work item is attached with no click, whichever arrives first; the Inbox lists the waiting lines, today's ranked ones first; Attach and Dismiss take a line out of it; and a renamed copy is merged into the older line. Every name, key, and link is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hashToken } from '../src/tokens.ts'
import type { RegisterLine } from '../src/intake.ts'
import type { InboxAnswer, InboxLine, MergeResult, PromoteResult } from '../src/triage.ts'
import type { WorkItemDetail } from '../src/work.ts'
import { ask, startPlain } from './api-world.ts'
import type { Answer } from './api-world.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject } from './dispatch-world.ts'
import type { FakeDispatch } from './dispatch-world.ts'

const readToken = 'pv_invented-read-token-for-the-inbox-tests-0001'
const writeToken = 'pv_invented-write-token-for-the-inbox-test-0002'
const tokensFile = JSON.stringify([
  { name: 'reader', scope: 'read', sha256: hashToken(readToken), createdAt: '2026-12-01T09:00:00.000Z' },
  { name: 'cowork', scope: 'write', sha256: hashToken(writeToken), createdAt: '2026-12-01T09:00:00.000Z' },
])
const work = { dispatchUrl: fakeDispatchUrl, project: fakeProject, client: 'INV' }

const start = async (world: FakeDispatch, config: Record<string, unknown> = { work }) =>
  startPlain({ config, files: { 'tokens.json': tokensFile }, extra: { dispatch: { fetch: world.fetch, socket: null } } })

type Server = Awaited<ReturnType<typeof start>>['server']
const page = (server: Server): Record<string, string> => ({ 'X-Pit-View-Token': server.token, Origin: server.url })
const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` })
const body = <T>(answer: Answer): T => JSON.parse(answer.body) as T

const cycle = async (server: Server): Promise<void> => {
  await server.poller.idle()
  await ask(server.port, 'POST', '/api/refresh')
  await server.poller.idle()
  await server.work?.refresh()
}

const post = (server: Server, batch: unknown): Promise<Answer> => ask(server.port, 'POST', '/api/intake/batches', page(server), JSON.stringify({ schema: 'pit-view/intake@1', ...batch as object }))
const inbox = async (server: Server): Promise<InboxAnswer> => body<InboxAnswer>(await ask(server.port, 'GET', '/api/inbox'))
const waiting = (answer: InboxAnswer): InboxLine[] => [...answer.today?.lines ?? [], ...answer.batches.flatMap((batch) => batch.lines)]
const creates = (world: FakeDispatch) => world.calls.filter((call) => call.method === 'POST' && call.path === '/api/tasks')

const meeting = {
  source: { kind: 'meeting', id: 'invented-standup-1', title: 'Invented standup', url: 'https://notes.example.test/standup-1' },
  items: [
    { key: 'invented-standup-1/1', text: 'Explain why the invented report shows two totals', askedBy: 'Pat Example', due: '2026-12-21', tickets: ['INV-12'], sourceUrl: 'https://notes.example.test/standup-1#1' },
    { key: 'invented-standup-1/2', text: 'Send the invented export to the client' },
  ],
}

test('Promote makes one Dispatch task with the project, client code, ticket key, and the line\'s text and source link, and links the line; promoting it again, or twice at once, makes no second task', async () => {
  const world = fakeDispatch()
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    assert.equal((await post(server, meeting)).status, 201)
    const before = await inbox(server)
    assert.equal(before.work, 'ok')
    assert.deepEqual(waiting(before).map((line) => [line.number, line.offer.title, line.offer.ticketKey]), [[1, 'Explain why the invented report shows two totals', 'INV-12'], [2, 'Send the invented export to the client', null]])

    const first = await ask(server.port, 'POST', '/api/register/1/promote', page(server), '{}')
    assert.equal(first.status, 201, first.body)
    const made = body<PromoteResult>(first)
    assert.equal(made.created, true)
    assert.equal(made.item.ticketKey, 'INV-12')
    assert.ok(made.item.links.some((link) => link.kind === 'register' && link.ref === '1' && link.origin === 'manual' && link.actor === 'pit-view'))
    assert.equal(creates(world).length, 1)
    const sent = creates(world)[0]!.body as Record<string, unknown>
    assert.equal(sent.title, 'Explain why the invented report shows two totals')
    assert.equal(sent.project, fakeProject)
    assert.equal(sent.client, 'INV')
    assert.equal(sent.origin, 'api')
    assert.equal(sent.actor, 'pit-view')
    assert.deepEqual(sent.externalTicket, { system: 'jira', key: 'INV-12' })
    assert.match(String(sent.body), /^Explain why the invented report shows two totals\n\n/)
    assert.match(String(sent.body), /From register line #1 \(meeting: Invented standup\), asked by Pat Example, due 2026-12-21\./)
    assert.match(String(sent.body), /Source: https:\/\/notes\.example\.test\/standup-1#1/)

    // again: the item it is on, no second task
    const again = await ask(server.port, 'POST', '/api/register/1/promote', page(server), '{}')
    assert.equal(again.status, 200, again.body)
    assert.deepEqual([body<PromoteResult>(again).created, body<PromoteResult>(again).item.id], [false, made.item.id])
    assert.equal(creates(world).length, 1)
    assert.deepEqual(waiting(await inbox(server)).map((line) => line.number), [2])

    // twice at once, as a write token: one task
    const both = await Promise.all([1, 2].map(() => ask(server.port, 'POST', '/api/register/2/promote', bearer(writeToken), JSON.stringify({ title: 'Send the export', ticketKey: '' }))))
    assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 201])
    assert.equal(creates(world).length, 2)
    assert.equal(new Set(both.map((answer) => body<PromoteResult>(answer).item.id)).size, 1)
    const second = creates(world)[1]!.body as Record<string, unknown>
    assert.deepEqual([second.title, second.actor, 'externalTicket' in second], ['Send the export', 'cowork', false])
    assert.deepEqual(waiting(await inbox(server)), [])
    assert.deepEqual((await inbox(server)).counts, { waiting: 0, linked: 2, dismissed: 0 })
    // the work item page's Sources carry the line
    const detail = body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${made.item.id}`))
    assert.deepEqual(detail.registerLines?.map((line) => [line.number, line.text, line.sourceUrl]), [[1, 'Explain why the invented report shows two totals', 'https://notes.example.test/standup-1#1']])
  } finally {
    await cleanup()
  }
})

test('Promote refuses a read token, a missing line, a dismissed line, and work items that are off, before Dispatch is called', async () => {
  const world = fakeDispatch()
  const { server, cleanup } = await start(world)
  const off = await start(fakeDispatch(), {})
  try {
    await cycle(server)
    await post(server, meeting)
    assert.equal((await ask(server.port, 'POST', '/api/register/1/promote', bearer(readToken), '{}')).status, 403)
    assert.equal((await ask(server.port, 'POST', '/api/register/9/promote', page(server), '{}')).status, 404)
    assert.equal((await ask(server.port, 'POST', '/api/register/1/promote', page(server), JSON.stringify({ project: 'other' }))).status, 400)
    assert.equal((await ask(server.port, 'PATCH', '/api/register/2', page(server), JSON.stringify({ dismissed: true, why: 'not ours' }))).status, 200)
    assert.equal((await ask(server.port, 'POST', '/api/register/2/promote', page(server), '{}')).status, 409)
    assert.equal(creates(world).length, 0)
    await post(off.server, meeting)
    const refused = await ask(off.server.port, 'POST', '/api/register/1/promote', page(off.server), '{}')
    assert.equal(refused.status, 409)
    assert.match(body<{ error: string }>(refused).error, /work items are off/)
    const offInbox = await inbox(off.server)
    assert.equal(offInbox.work, 'off')
    assert.match(offInbox.note ?? '', /Work items are off/)
    assert.equal(waiting(offInbox).length, 2)
  } finally {
    await cleanup()
    await off.cleanup()
  }
})

test('a line naming the ticket key of a work item is attached with no click, whether the line or the task comes first; a key two items share attaches to neither', async () => {
  const world = fakeDispatch()
  const held = world.add({ title: 'Invented report totals', externalTicket: { system: 'jira', key: 'INV-12', url: null } })
  world.add({ title: 'Invented shared one', externalTicket: { system: 'jira', key: 'INV-40', url: null } })
  world.add({ title: 'Invented shared two', externalTicket: { system: 'jira', key: 'INV-40', url: null } })
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    // the task first: the batch's line is attached as it is imported
    assert.equal((await post(server, meeting)).status, 201)
    const after = await inbox(server)
    assert.deepEqual(waiting(after).map((line) => line.number), [2])
    const item = body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${held.id}`))
    assert.ok(item.links.some((link) => link.kind === 'register' && link.ref === '1' && link.origin === 'auto' && link.actor === 'pit-view'))
    assert.equal(creates(world).length, 0)
    // the line first: attached at the next read of Dispatch once its task appears
    await post(server, { source: { kind: 'meeting', id: 'invented-standup-2' }, items: [{ key: 'invented-standup-2/1', text: 'Invented follow-up', tickets: ['inv-77'] }, { key: 'invented-standup-2/2', text: 'Invented shared', tickets: ['INV-40'] }] })
    assert.deepEqual(waiting(await inbox(server)).map((line) => line.number).sort(), [2, 3, 4])
    const later = world.add({ title: 'Invented follow-up task', externalTicket: { system: 'jira', key: 'INV-77', url: null } })
    await cycle(server)
    assert.deepEqual(waiting(await inbox(server)).map((line) => line.number).sort(), [2, 4])
    assert.ok(body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${later.id}`)).links.some((link) => link.kind === 'register' && link.ref === '3'))
    // a link removed by hand is not made again
    const link = body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${later.id}`)).links.find((each) => each.kind === 'register' && each.ref === '3')!
    assert.equal((await ask(server.port, 'DELETE', `/api/work/${later.id}/links/${link.id}`, page(server))).status, 200)
    await cycle(server)
    assert.deepEqual(waiting(await inbox(server)).map((line) => line.number).sort(), [2, 3, 4])
  } finally {
    await cleanup()
  }
})

test('the Inbox lists the waiting lines, today\'s ranked ones first in rank order, then the rest by batch, newest first; Attach and Dismiss take a line out of it', async () => {
  const world = fakeDispatch()
  const target = world.add({ title: 'Invented attach target' })
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    await post(server, { source: { kind: 'meeting', id: 'invented-a', title: 'Invented first' }, items: [{ key: 'a/1', text: 'Invented alpha' }, { key: 'a/2', text: 'Invented beta' }] })
    await post(server, { source: { kind: 'meeting', id: 'invented-b', title: 'Invented second' }, items: [{ key: 'b/1', text: 'Invented gamma' }, { key: 'b/2', text: 'Invented delta' }], today: [{ key: 'b/2', why: 'invented: asked twice' }, { number: 1, why: 'invented: oldest' }] })
    const answer = await inbox(server)
    assert.deepEqual(answer.today?.lines.map((line) => [line.number, line.rank, line.why]), [[4, 1, 'invented: asked twice'], [1, 2, 'invented: oldest']])
    assert.deepEqual(answer.batches.map((batch) => [batch.id, batch.title, batch.lines.map((line) => line.number)]), [[2, 'Invented second', [3]], [1, 'Invented first', [2]]])
    // a line a newer batch updates is listed under that batch, newest first
    await post(server, { source: { kind: 'meeting', id: 'invented-a', title: 'Invented first, again' }, items: [{ key: 'a/2', text: 'Invented beta, restated' }] })
    const moved = await inbox(server)
    assert.deepEqual(moved.batches.map((batch) => [batch.id, batch.title, batch.lines.map((line) => [line.number, line.text])]), [[3, 'Invented first, again', [[2, 'Invented beta, restated']]], [2, 'Invented second', [[3, 'Invented gamma']]]])
    // Attach is the work item's link route
    assert.equal((await ask(server.port, 'POST', `/api/work/${target.id}/links`, page(server), JSON.stringify({ kind: 'register', ref: 3 }))).status, 201)
    // Dismiss records why and who
    const dismissed = await ask(server.port, 'PATCH', '/api/register/2', page(server), JSON.stringify({ dismissed: true, why: 'invented: done already' }))
    assert.deepEqual([body<RegisterLine>(dismissed).dismissedWhy, body<RegisterLine>(dismissed).dismissedBy], ['invented: done already', 'page'])
    const after = await inbox(server)
    assert.deepEqual(waiting(after).map((line) => line.number), [4, 1])
    assert.deepEqual(after.counts, { waiting: 2, linked: 1, dismissed: 1 })
    // the page is served at /inbox
    const served = await ask(server.port, 'GET', '/inbox')
    assert.equal(served.status, 200)
    assert.match(served.body, /inbox fixture/)
  } finally {
    await cleanup()
  }
})

test('a renamed copy is offered as a merge into the older line; the merge gives the older line its key, so the next batch updates it, and the copy cannot be taken back', async () => {
  const world = fakeDispatch()
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    const sheet = (id: string, rows: { key: string, text: string, tickets?: string[] }[]) => post(server, { source: { kind: 'sow', id }, items: rows })
    await sheet('invented-sheet-1', [{ key: 'route-optimizer-for-dispatchers', text: 'Route optimizer for dispatchers' }, { key: 'driver-scorecards', text: 'Driver scorecards' }])
    // the second sheet renames the first row and keeps the second
    await sheet('invented-sheet-2', [{ key: 'route-optimizer-for-dispatch-staff', text: 'Route optimizer for dispatch staff', tickets: ['INV-5'] }, { key: 'driver-scorecards', text: 'Driver scorecards' }])
    const offered = waiting(await inbox(server)).find((line) => line.number === 3)
    assert.equal(offered?.rename?.number, 1)
    assert.ok((offered?.rename?.score ?? 0) >= 0.5)
    // the row sent in both sheets is offered nothing, and neither is the older line
    assert.equal(waiting(await inbox(server)).find((line) => line.number === 2)?.rename, null)
    assert.equal(waiting(await inbox(server)).find((line) => line.number === 1)?.rename, null)
    // lines of two sources do not merge
    await post(server, { source: { kind: 'meeting', id: 'invented-m' }, items: [{ key: 'm/1', text: 'Route optimizer for dispatch staff' }] })
    assert.equal((await ask(server.port, 'POST', '/api/register/4/merge', page(server), JSON.stringify({ into: 1 }))).status, 409)
    assert.equal((await ask(server.port, 'POST', '/api/register/3/merge', bearer(readToken), JSON.stringify({ into: 1 }))).status, 403)

    const merged = await ask(server.port, 'POST', '/api/register/3/merge', page(server), JSON.stringify({ into: 1 }))
    assert.equal(merged.status, 200, merged.body)
    const result = body<MergeResult>(merged)
    assert.deepEqual([result.line.number, result.line.key, result.line.text, result.line.tickets, result.line.lastBatch], [1, 'route-optimizer-for-dispatch-staff', 'Route optimizer for dispatch staff', ['INV-5'], 2])
    assert.deepEqual([result.merged.mergedInto, result.merged.dismissedWhy, result.merged.dismissedBy], [1, 'Merged into line 1, as a renamed copy of it', 'pit-view'])
    assert.deepEqual(waiting(await inbox(server)).map((line) => line.number).sort(), [1, 2, 4])
    // the next sheet updates line 1, and numbers it 1
    const third = await sheet('invented-sheet-3', [{ key: 'route-optimizer-for-dispatch-staff', text: 'Route optimizer for dispatch staff, phase two' }])
    assert.deepEqual(body<{ numbers: Record<string, number> }>(third).numbers, { 'route-optimizer-for-dispatch-staff': 1 })
    assert.equal(waiting(await inbox(server)).find((line) => line.number === 1)?.text, 'Route optimizer for dispatch staff, phase two')
    // a sheet that goes back to the old name, or a source still sending it, updates line 1 too, and makes no new line
    const reverted = await sheet('invented-sheet-4', [{ key: 'route-optimizer-for-dispatchers', text: 'Route optimizer for dispatchers' }])
    assert.deepEqual([body<{ numbers: Record<string, number> }>(reverted).numbers, body<{ added: number[] }>(reverted).added], [{ 'route-optimizer-for-dispatchers': 1 }, []])
    assert.equal(waiting(await inbox(server)).find((line) => line.number === 1)?.text, 'Route optimizer for dispatchers')
    assert.equal(body<{ lines: RegisterLine[] }>(await ask(server.port, 'GET', '/api/register')).lines.length, 4)
    // a second merge carries the keys the copy answered to: a fifth sheet renames line 1 again, and its merge keeps both earlier keys on line 1
    await sheet('invented-sheet-5', [{ key: 'route-optimizer-for-dispatch-teams', text: 'Route optimizer for dispatch teams' }])
    assert.equal(waiting(await inbox(server)).find((line) => line.number === 5)?.rename?.number, 1)
    assert.equal((await ask(server.port, 'POST', '/api/register/5/merge', page(server), JSON.stringify({ into: 1 }))).status, 200)
    for (const key of ['route-optimizer-for-dispatchers', 'route-optimizer-for-dispatch-staff', 'route-optimizer-for-dispatch-teams']) {
      const again = await sheet(`invented-sheet-${key}`, [{ key, text: `Invented text for ${key}` }])
      assert.deepEqual(body<{ numbers: Record<string, number> }>(again).numbers, { [key]: 1 }, key)
    }
    // the merged copy stays dismissed
    assert.equal((await ask(server.port, 'PATCH', '/api/register/3', page(server), JSON.stringify({ dismissed: false }))).status, 409)
    assert.equal((await ask(server.port, 'POST', '/api/register/3/merge', page(server), JSON.stringify({ into: 2 }))).status, 409)
  } finally {
    await cleanup()
  }
})

test('a renamed copy is not merged while it or the older line is being promoted, nor once it is on a work item, so the older line never waits for a second task', async () => {
  const world = fakeDispatch()
  // holds each task Dispatch is asked to make until the test lets it through
  const held: (() => void)[] = []
  const gated: FakeDispatch = { ...world, fetch: async (url, init) => {
    if (init.method === 'POST' && new URL(url).pathname === '/api/tasks') await new Promise<void>((resolve) => held.push(resolve))
    return world.fetch(url, init)
  } }
  const { server, cleanup } = await start(gated)
  try {
    await cycle(server)
    const sheet = (id: string, rows: { key: string, text: string }[]) => post(server, { source: { kind: 'sow', id }, items: rows })
    await sheet('invented-sheet-1', [{ key: 'route-optimizer-for-dispatchers', text: 'Route optimizer for dispatchers' }])
    await sheet('invented-sheet-2', [{ key: 'route-optimizer-for-dispatch-staff', text: 'Route optimizer for dispatch staff' }])
    assert.equal(waiting(await inbox(server)).find((line) => line.number === 2)?.rename?.number, 1)

    // the copy's promote is waiting on Dispatch: the merge is refused, either way round
    const promoting = ask(server.port, 'POST', '/api/register/2/promote', page(server), '{}')
    while (held.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    const during = await ask(server.port, 'POST', '/api/register/2/merge', page(server), JSON.stringify({ into: 1 }))
    assert.equal(during.status, 409, during.body)
    assert.match(during.body, /line 2 is being promoted/)
    held.shift()!()
    const promoted = await promoting
    assert.equal(promoted.status, 201, promoted.body)

    // once the copy is on a work item, it does not merge, and the older line keeps waiting alone
    const after = await ask(server.port, 'POST', '/api/register/2/merge', page(server), JSON.stringify({ into: 1 }))
    assert.equal(after.status, 409, after.body)
    assert.match(after.body, new RegExp(`line 2 is on work item #${body<PromoteResult>(promoted).item.id}`))
    const lines = body<{ lines: RegisterLine[] }>(await ask(server.port, 'GET', '/api/register')).lines
    assert.deepEqual(lines.map((line) => [line.number, line.key, line.dismissedAt, line.mergedInto]), [[1, 'route-optimizer-for-dispatchers', null, null], [2, 'route-optimizer-for-dispatch-staff', null, null]])

    // the older line's promote is waiting: a third sheet's copy does not merge into it
    await sheet('invented-sheet-3', [{ key: 'route-optimizer-for-dispatch-teams', text: 'Route optimizer for dispatch teams' }])
    const older = ask(server.port, 'POST', '/api/register/1/promote', page(server), '{}')
    while (held.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    const intoPromoting = await ask(server.port, 'POST', '/api/register/3/merge', page(server), JSON.stringify({ into: 1 }))
    assert.equal(intoPromoting.status, 409, intoPromoting.body)
    assert.match(intoPromoting.body, /line 1 is being promoted/)
    held.shift()!()
    assert.equal((await older).status, 201)
    // with no promote on its way, the copy merges into the older line, which keeps its one task
    assert.equal((await ask(server.port, 'POST', '/api/register/3/merge', page(server), JSON.stringify({ into: 1 }))).status, 200)
    assert.equal(creates(world).length, 2)
  } finally {
    for (const release of held) release()
    await cleanup()
  }
})

test('a copy linked only to a work item of other settings waits in the Inbox, and the merge offered on it goes through', async () => {
  const world = fakeDispatch()
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    const sheet = (id: string, rows: { key: string, text: string }[]) => post(server, { source: { kind: 'sow', id }, items: rows })
    await sheet('invented-sheet-1', [{ key: 'route-optimizer-for-dispatchers', text: 'Route optimizer for dispatchers' }])
    await sheet('invented-sheet-2', [{ key: 'route-optimizer-for-dispatch-staff', text: 'Route optimizer for dispatch staff' }])
    const promoted = await ask(server.port, 'POST', '/api/register/2/promote', page(server), '{}')
    assert.equal(promoted.status, 201, promoted.body)
    assert.equal((await ask(server.port, 'POST', '/api/register/2/merge', page(server), JSON.stringify({ into: 1 }))).status, 409)

    // the settings move to another project: the copy's item is not one of theirs, so the copy waits again and is offered the merge
    const stored = body<Record<string, unknown>>(await ask(server.port, 'GET', '/api/config'))
    assert.equal((await ask(server.port, 'PUT', '/api/config', page(server), JSON.stringify({ ...stored, work: { dispatchUrl: fakeDispatchUrl, project: 'Other Invented Project' } }))).status, 200)
    await server.work?.refresh()
    const offered = waiting(await inbox(server)).find((line) => line.number === 2)
    assert.equal(offered?.rename?.number, 1)
    const merged = await ask(server.port, 'POST', '/api/register/2/merge', page(server), JSON.stringify({ into: 1 }))
    assert.equal(merged.status, 200, merged.body)
    assert.deepEqual([body<MergeResult>(merged).line.key, body<MergeResult>(merged).merged.mergedInto], ['route-optimizer-for-dispatch-staff', 1])
    assert.equal(creates(world).length, 1)
  } finally {
    await cleanup()
  }
})
