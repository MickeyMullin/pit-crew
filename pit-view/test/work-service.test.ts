// test/work-service.test.ts
// the work service over a real work store in a temp folder and an invented Dispatch: a read begun under older settings is dropped, the read copy is scoped to the project and address it was read for, and with work items off nothing is shown or changed
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { Config, WorkSettings } from '../src/config.ts'
import { defaultConfig } from '../src/config.ts'
import { createDispatchClient } from '../src/dispatch.ts'
import type { Fetch } from '../src/dispatch.ts'
import { createWork, WorkError } from '../src/work.ts'
import type { PrFact } from '../src/work.ts'
import { openWorkStore } from '../src/workstore.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject } from './dispatch-world.ts'
import type { FakeDispatch } from './dispatch-world.ts'
import { gate, tempDir } from './helpers.ts'

const repo = 'octo-example/orbit'
const otherProject = 'Another Invented Client'

const world = async (run: (setup: { dispatch: FakeDispatch, setWork: (work: WorkSettings | undefined) => void, service: ReturnType<typeof createWork>, open: PrFact[], hold: (fetch: Fetch) => void, db: DatabaseSync }) => Promise<void>): Promise<void> => {
  const { dir, cleanup } = await tempDir()
  const store = openWorkStore({ stateDir: dir })
  const dispatch = fakeDispatch()
  let config: Config = { ...defaultConfig(), repo, work: { dispatchUrl: fakeDispatchUrl, project: fakeProject } }
  let fetch: Fetch = dispatch.fetch
  const open: PrFact[] = []
  const service = createWork({
    db: store.db,
    config: () => config,
    clock: { now: () => Date.parse('2026-10-26T14:00:00.000Z') },
    log: () => {},
    client: (settings) => createDispatchClient({ baseUrl: settings.dispatchUrl, token: async () => null, fetch: (url, init) => fetch(url, init) }),
    prs: () => ({ open, closed: [] }),
    runsFor: () => [],
  })
  try {
    await run({
      dispatch,
      setWork: (work) => {
        const { work: _old, ...rest } = config
        config = work === undefined ? rest : { ...rest, work }
        service.configChanged()
      },
      service,
      open,
      hold: (next) => {
        fetch = next
      },
      db: store.db,
    })
  } finally {
    await service.close()
    store.close()
    await cleanup()
  }
}

test('a read begun before the settings changed is dropped when it ends: it neither writes rows nor changes the state', () => world(async ({ dispatch, setWork, service, hold }) => {
  dispatch.add({ title: 'Invented task', externalTicket: { system: 'jira', key: 'INV-1', url: null } })
  const held = gate()
  hold(async (url, init) => {
    await held.hold()
    return dispatch.fetch(url, init)
  })
  const reading = service.refresh()
  await held.reached
  setWork(undefined)
  held.release()
  await reading
  assert.equal(service.status().state, 'off')
  assert.deepEqual(service.list().items, [])
  // turned back on, nothing from the dropped read is there: the first read is still to come
  hold(dispatch.fetch)
  setWork({ dispatchUrl: fakeDispatchUrl, project: fakeProject })
  assert.equal(service.status().state, 'unread')
  assert.deepEqual(service.list().items, [])
  await service.refresh()
  assert.equal(service.list().items.length, 1)
}))

test('a failure of a read begun under older settings is not recorded either', () => world(async ({ dispatch, setWork, service, hold }) => {
  const held = gate()
  hold(async (url, init) => {
    await held.hold()
    dispatch.down = true
    return dispatch.fetch(url, init)
  })
  const reading = service.refresh()
  await held.reached
  setWork({ dispatchUrl: fakeDispatchUrl, project: otherProject })
  held.release()
  await reading
  assert.equal(service.status().state, 'unread')
  assert.equal(service.status().error, null)
}))

test('a batch of tasks from a websocket message is kept or dropped whole when the settings change while it reads', () => world(async ({ dispatch, setWork, service, hold }) => {
  const first = dispatch.add({ title: 'Invented first' })
  const second = dispatch.add({ title: 'Invented second' })
  await service.refresh()
  first.title = 'Invented first, renamed'
  second.title = 'Invented second, renamed'
  const held = gate()
  let calls = 0
  hold(async (url, init) => {
    calls += 1
    // the second task's read waits until the settings have changed
    if (calls === 2) await held.hold()
    return dispatch.fetch(url, init)
  })
  // what a websocket message asks for: the two tasks by id
  const reading = service.refreshTasks([first.id, second.id])
  await held.reached
  setWork({ dispatchUrl: fakeDispatchUrl, project: otherProject })
  held.release()
  await reading
  hold(dispatch.fetch)
  setWork({ dispatchUrl: fakeDispatchUrl, project: fakeProject })
  assert.deepEqual(service.list().items.map((item) => item.title), ['Invented first', 'Invented second'])
}))

test('a read dropped because work items were turned off does not update the linked PRs\' states', () => world(async ({ dispatch, setWork, service, hold, open, db }) => {
  const task = dispatch.add({ title: 'Invented task', externalTicket: { system: 'jira', key: 'INV-5', url: null } })
  open.push({ number: 101, title: 'Invented PR', url: 'https://github.example.test/pr/101', headRef: 'feature/invented', tickets: ['INV-5'], state: 'open', approvedMergeable: false })
  await service.refresh()
  assert.deepEqual(service.item(task.id)?.prs.map((pr) => [pr.number, pr.state]), [[101, 'open']])
  // the PR leaves the open list, and a read is under way when work items are turned off
  open.length = 0
  const held = gate()
  hold(async (url, init) => {
    await held.hold()
    return dispatch.fetch(url, init)
  })
  const reading = service.refresh()
  await held.reached
  setWork(undefined)
  held.release()
  await reading
  assert.equal(db.prepare('SELECT state FROM pr_states WHERE number = 101').get()?.state, 'open')
}))

test('the read copy is the project\'s and the address\'s: another project shows none of it, and links cannot reach it', () => world(async ({ dispatch, setWork, service }) => {
  const mine = dispatch.add({ title: 'Invented task' })
  const theirs = dispatch.add({ title: 'Invented task of another project', project: otherProject })
  await service.refresh()
  assert.deepEqual(service.list().items.map((item) => item.id), [mine.id])
  setWork({ dispatchUrl: fakeDispatchUrl, project: otherProject })
  // until the other project is read, nothing of the first is shown under it
  assert.deepEqual(service.list().items, [])
  assert.equal(service.item(mine.id), null)
  assert.throws(() => service.addLink(mine.id, { kind: 'branch', ref: 'feature/invented' }, 'pit-view'), (error: Error) => error instanceof WorkError && error.status === 404)
  await service.refresh()
  assert.deepEqual(service.list().items.map((item) => item.id), [theirs.id])
  // the same project at another address is another copy too
  setWork({ dispatchUrl: 'http://dispatch-two.example.test:4200', project: otherProject })
  assert.deepEqual(service.list().items, [])
  // and the first comes back as it was when its settings do
  setWork({ dispatchUrl: fakeDispatchUrl, project: fakeProject })
  assert.deepEqual(service.list().items.map((item) => item.id), [mine.id])
}))

test('with work items off, no item is shown, read, or linked, whatever the store holds', () => world(async ({ dispatch, setWork, service }) => {
  const task = dispatch.add({ title: 'Invented task' })
  await service.refresh()
  const link = service.addLink(task.id, { kind: 'branch', ref: 'feature/invented' }, 'pit-view').link
  setWork(undefined)
  assert.deepEqual(service.list().items, [])
  assert.match(service.list().note ?? '', /Work items are off/)
  const off = (error: Error): boolean => error instanceof WorkError && error.status === 409 && /work items are off/.test(error.message)
  assert.throws(() => service.item(task.id), off)
  assert.throws(() => service.addLink(task.id, { kind: 'branch', ref: 'feature/other' }, 'pit-view'), off)
  assert.throws(() => service.removeLink(task.id, link.id, 'pit-view'), off)
  await assert.rejects(service.create({ title: 'Invented' }, 'pit-view'), off)
}))

test('a build\'s links: made as launch links in its own repository, a PR taken over from an automatic link and never from one made by hand, and taken back only while they are the build\'s own', () => world(async ({ dispatch, service }) => {
  dispatch.add({ title: 'Invented first' })
  dispatch.add({ title: 'Invented second' })
  await service.refresh()
  const [first, second] = service.list().items.map((item) => item.id).sort() as [number, number]
  const linksOf = (id: number): string[] => service.item(id)!.links.map((link) => `${link.kind} ${link.ref} ${link.origin}`).sort()
  assert.equal(service.launchLink(first, { repo, kind: 'branch', ref: 'feat/invented' }), null)
  assert.equal(service.launchLink(first, { repo, kind: 'session', ref: 'claude:s-1' }), null)
  assert.equal(service.launchLink(first, { repo, kind: 'pr', ref: '7' }), null)
  // made twice, it is one link
  assert.equal(service.launchLink(first, { repo, kind: 'pr', ref: '7' }), null)
  assert.deepEqual(linksOf(first), ['branch feat/invented launch', `pr ${repo}#7 launch`, 'session claude:s-1 launch'])
  // a PR another item holds by hand, or by its own build, stays there
  service.addLink(second, { kind: 'pr', ref: '8' }, 'tester')
  assert.equal(service.launchLink(first, { repo, kind: 'pr', ref: '8' }), `PR #8 is already linked to work item #${second}`)
  assert.equal(service.launchLink(second, { repo, kind: 'pr', ref: '7' }), `PR #7 is already linked to work item #${first}`)
  assert.deepEqual(linksOf(second), [`pr ${repo}#8 manual`])
  // a link made by hand keeps its origin when a build makes it too, and is not taken back
  service.addLink(second, { kind: 'branch', ref: 'feat/by-hand' }, 'tester')
  assert.equal(service.launchLink(second, { repo, kind: 'branch', ref: 'feat/by-hand' }), null)
  service.dropLaunchLinks(second, [{ kind: 'branch', ref: 'feat/by-hand' }])
  assert.deepEqual(linksOf(second), ['branch feat/by-hand manual', `pr ${repo}#8 manual`])
  service.dropLaunchLinks(first, [{ kind: 'branch', ref: 'feat/invented' }, { kind: 'session', ref: 'claude:s-1' }])
  assert.deepEqual(linksOf(first), [`pr ${repo}#7 launch`])
}))

test('a PR an automatic link put on another item moves to the item whose build opened it', () => world(async ({ dispatch, service, open }) => {
  dispatch.add({ title: 'Invented first', externalTicket: { system: 'jira', key: 'INV-1', url: null } })
  dispatch.add({ title: 'Invented second' })
  open.push({ number: 7, title: 'Invented change', url: 'https://github.example.test/7', headRef: 'feat/invented', tickets: ['INV-1'], state: 'draft', approvedMergeable: false })
  await service.refresh()
  const [first, second] = service.list().items.map((item) => item.id).sort() as [number, number]
  assert.deepEqual(service.item(first)!.links.map((link) => [link.ref, link.origin]), [[`${repo}#7`, 'auto']])
  assert.equal(service.launchLink(second, { repo, kind: 'pr', ref: '7' }), null)
  await service.refresh()
  assert.deepEqual(service.item(first)!.links, [])
  assert.deepEqual(service.item(second)!.links.map((link) => [link.ref, link.origin]), [[`${repo}#7`, 'launch']])
}))
