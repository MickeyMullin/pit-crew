// test/work-pages.test.ts
// the Work tab and a work item's page on a started server against an invented Dispatch (section 13 of DESIGN.md, The pages): both addresses serve work.html with the page's token, the item's Dispatch task is read for its body, checklist, and notes, the checklist is changed through Dispatch, and the page's own attach and detach requests reach the work store
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ask, startPlain } from './api-world.ts'
import type { Answer } from './api-world.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject } from './dispatch-world.ts'
import type { FakeDispatch } from './dispatch-world.ts'
import type { WorkItemDetail, WorkTask } from '../src/work.ts'
import { attachPr, detachLink } from '../public/workapi.ts'

const work = { dispatchUrl: fakeDispatchUrl, project: fakeProject }

const start = async (world: FakeDispatch, config: Record<string, unknown> = { work }) =>
  startPlain({ config, extra: { dispatch: { fetch: world.fetch, socket: null } } })

const page = (server: { token: string, url: string }): Record<string, string> => ({ 'X-Pit-View-Token': server.token, Origin: server.url })
const body = <T>(answer: Answer): T => JSON.parse(answer.body) as T

// an invented task with a body, a checklist given out of order, and three notes written on different days
const seed = (world: FakeDispatch): number => world.add({
  title: 'Invented harbor crane retries',
  body: 'Retry the crane call twice.\n\nThen stop and report.',
  externalTicket: { system: 'jira', key: 'ORB-251', url: null },
  checklist: [
    { id: 72, text: 'Reported once retries run out', position: 2, checked: false, checkedAt: null, checkedBy: null },
    { id: 71, text: 'Retries twice on a timeout', position: 1, checked: true, checkedAt: '2026-10-25T10:00:00.000Z', checkedBy: 'someone' },
  ],
  notes: [
    { text: 'Started on the retry loop.', actor: 'builder', at: '2026-10-24T09:00:00.000Z' },
    { text: 'Second retry needs a longer wait.', actor: 'reviewer', at: '2026-10-26T08:00:00.000Z' },
    { text: 'Asked the owner about the cap.', actor: 'builder', at: '2026-10-25T15:00:00.000Z' },
  ],
}).id

const cycle = async (server: Awaited<ReturnType<typeof start>>['server']): Promise<void> => {
  await server.poller.idle()
  await ask(server.port, 'POST', '/api/refresh')
  await server.poller.idle()
  await server.work?.refresh()
}

test('/work and /work/<id> serve the work page with the page token, and refuse a bearer token as every page does', async () => {
  const world = fakeDispatch()
  const { server, cleanup } = await start(world)
  try {
    for (const path of ['/work', '/work/1001', '/work/nonsense']) {
      const answer = await ask(server.port, 'GET', path)
      assert.equal(answer.status, 200, path)
      assert.match(answer.type, /^text\/html/, path)
      assert.match(answer.body, /work fixture/, path)
      assert.match(answer.body, new RegExp(`<meta name="pit-view-token" content="${server.token}">`), path)
      assert.equal(answer.headers['cache-control'], 'no-store', path)
    }
    // a bearer token is never served a page
    for (const path of ['/work', '/work/1001']) assert.equal((await ask(server.port, 'GET', path, { Authorization: 'Bearer pv_anything' })).status, 403, path)
  } finally {
    await cleanup()
  }
})

test('the item\'s Dispatch task is read at each request: its body, its checklist in order, and its notes newest first, with the task\'s address on the board', async () => {
  const world = fakeDispatch()
  const id = seed(world)
  const { server, cleanup } = await start(world, { work, dispatchUrl: 'https://board.example.test' })
  try {
    // before Dispatch was read, the item is not in the work store
    assert.equal((await ask(server.port, 'GET', `/api/work/${id}/task`)).status, 404)
    await cycle(server)
    const answer = await ask(server.port, 'GET', `/api/work/${id}/task`)
    assert.equal(answer.status, 200)
    const task = body<WorkTask>(answer)
    assert.equal(task.url, `https://board.example.test/tasks/${id}`)
    assert.equal(task.title, 'Invented harbor crane retries')
    assert.equal(task.body, 'Retry the crane call twice.\n\nThen stop and report.')
    assert.deepEqual(task.checklist.map((item) => [item.id, item.text, item.checked]), [[71, 'Retries twice on a timeout', true], [72, 'Reported once retries run out', false]])
    assert.deepEqual(task.notes.map((note) => [note.actor, note.text]), [
      ['reviewer', 'Second retry needs a longer wait.'],
      ['builder', 'Asked the owner about the cap.'],
      ['builder', 'Started on the retry loop.'],
    ])
    // it is read again each time, so a note written in Dispatch shows on the next read
    world.tasks.get(id)?.notes.push({ text: 'Merged.', actor: 'owner', at: '2026-10-27T08:00:00.000Z' })
    assert.equal(body<WorkTask>(await ask(server.port, 'GET', `/api/work/${id}/task`)).notes[0]?.text, 'Merged.')
    // Dispatch down: 502 with Dispatch's reason, and the read copy is untouched
    world.down = true
    const down = await ask(server.port, 'GET', `/api/work/${id}/task`)
    assert.equal(down.status, 502)
    assert.match(body<{ error: string }>(down).error, /cannot be reached/)
    assert.equal((await ask(server.port, 'GET', `/api/work/${id}`)).status, 200)
    world.down = false
    // a task Dispatch no longer has is 404
    world.tasks.delete(id)
    assert.equal((await ask(server.port, 'GET', `/api/work/${id}/task`)).status, 404)
  } finally {
    await cleanup()
  }
})

test('without a board address the task links to the address work items read, and with work items off the route says so', async () => {
  const world = fakeDispatch()
  const id = seed(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    assert.equal(body<WorkTask>(await ask(server.port, 'GET', `/api/work/${id}/task`)).url, `${fakeDispatchUrl}/tasks/${id}`)
  } finally {
    await cleanup()
  }
  const off = await start(fakeDispatch(), {})
  try {
    assert.equal((await ask(off.server.port, 'GET', '/api/work/1001/task')).status, 409)
  } finally {
    await off.cleanup()
  }
})

test('a checklist item is checked and unchecked through Dispatch, by the page with its token and Origin, and the answer is the task as it then is', async () => {
  const world = fakeDispatch()
  const id = seed(world)
  const { server, cleanup } = await start(world)
  try {
    await cycle(server)
    const path = `/api/work/${id}/checklist/72`
    // the page's token and Origin are needed
    assert.equal((await ask(server.port, 'PATCH', path, {}, JSON.stringify({ checked: true }))).status, 403)
    assert.equal(world.tasks.get(id)?.checklist.find((item) => item.id === 72)?.checked, false)
    const checked = await ask(server.port, 'PATCH', path, page(server), JSON.stringify({ checked: true }))
    assert.equal(checked.status, 200)
    assert.deepEqual(body<WorkTask>(checked).checklist.map((item) => item.checked), [true, true])
    const call = world.calls.find((entry) => entry.method === 'PATCH' && entry.path === `/api/tasks/${id}/checklist/72`)
    assert.deepEqual(call?.body, { checked: true, actor: 'pit-view' })
    const unchecked = await ask(server.port, 'PATCH', `/api/work/${id}/checklist/71`, page(server), JSON.stringify({ checked: false }))
    assert.deepEqual(body<WorkTask>(unchecked).checklist.map((item) => item.checked), [false, true])
    // a body that is not { checked } is refused before Dispatch is called
    const before = world.calls.length
    assert.equal((await ask(server.port, 'PATCH', path, page(server), JSON.stringify({ checked: 'yes' }))).status, 400)
    assert.equal((await ask(server.port, 'PATCH', path, page(server), JSON.stringify({ checked: true, more: 1 }))).status, 400)
    assert.equal(world.calls.length, before)
    // an item Dispatch does not have is Dispatch's 404
    assert.equal((await ask(server.port, 'PATCH', `/api/work/${id}/checklist/99`, page(server), JSON.stringify({ checked: true }))).status, 404)
  } finally {
    await cleanup()
  }
})

test('the page\'s attach and detach requests, as public/workapi.ts sends them, put a PR on a work item and take it off again', async () => {
  const world = fakeDispatch()
  const id = world.add({ title: 'Invented work with no ticket' }).id
  const { server, cleanup } = await start(world)
  const realFetch = globalThis.fetch
  // the browser's fetch: a relative address on the page's origin, with the Origin header a browser adds to a write
  globalThis.fetch = ((url: string, init: RequestInit = {}) => realFetch(`${server.url}${url}`, { ...init, headers: { ...init.headers as Record<string, string>, Origin: server.url } })) as typeof fetch
  try {
    await cycle(server)
    // 109 carries no ticket key, so it is unlinked
    const attached = await attachPr(server.token, id, 109)
    assert.equal(attached.ok, true)
    let item = body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${id}`))
    assert.deepEqual(item.prs.map((pr) => [pr.number, pr.origin]), [[109, 'manual']])
    assert.equal(item.links[0]?.actor, 'pit-view')
    const linkId = item.prs[0]!.linkId
    const detached = await detachLink(server.token, id, linkId)
    assert.equal(detached.ok, true)
    item = body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${id}`))
    assert.deepEqual(item.prs, [])
    // kept as removed, so auto-linking never makes it again
    assert.deepEqual(item.removedLinks.map((link) => link.ref.split('#')[1]), ['109'])
    // a wrong token is refused with the server's words
    const refused = await attachPr('wrong', id, 109)
    assert.equal(refused.ok, false)
    assert.equal(refused.status, 403)
  } finally {
    globalThis.fetch = realFetch
    await cleanup()
  }
})
