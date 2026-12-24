// test/plans-server.test.ts
// the statement of work end to end on a started server (section 16 of DESIGN.md, The statement of work and The Plans tab): pnpm intake:sheet posts a sheet with quoted cells across lines, its lines carry the mapped fields and the ticket keys pulled from the free-text column, they attach to the invented Dispatch's work items by those keys, GET /api/plans marks the row with nothing behind it and shows each of several work items with its stage, the milestone view follows the parent chain, an unchanged sheet posted again, or dropped in the inbox folder, changes nothing in the work store, and lines stored under an earlier key are updated in place with their numbers and links. Every deliverable, key, task, and token is invented
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { SheetSettings } from '../src/config.ts'
import type { RegisterLine } from '../src/intake.ts'
import { intakeSheet } from '../src/intake-sheet.ts'
import { sheetBatch } from '../src/sheet.ts'
import type { SheetPost } from '../src/intake-sheet.ts'
import type { PlanItemAnswer, PlansAnswer } from '../src/plans.ts'
import { hashToken } from '../src/tokens.ts'
import type { WorkList } from '../src/work.ts'
import { ask, startPlain } from './api-world.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject } from './dispatch-world.ts'
import { sheetCsv } from './sheet-world.ts'

const writeToken = 'pv_invented-write-token-for-the-sheet-tests-01'
const tokensFile = `${JSON.stringify([{ name: 'sheet', scope: 'write', sha256: hashToken(writeToken), createdAt: '2026-12-01T09:00:00.000Z' }])}\n`
const sheet: SheetSettings = {
  sourceId: 'invented-sow',
  title: 'Invented statement of work',
  columns: { text: 'Deliverable', group: 'Track', detail: 'Acceptance Criteria', weeks: 'Week(s)', status: 'Status', evidence: 'Evidence', refs: ['Evidence'] },
  ownGroup: 'A',
}
const work = { dispatchUrl: fakeDispatchUrl, project: fakeProject }
const body = <T>(answer: { body: string }): T => JSON.parse(answer.body) as T
const post: SheetPost = (url, init) => fetch(url, init)

// what the script printed, and its exit code
const run = async (home: string, env: Record<string, string>, argv: string[]): Promise<{ code: number, out: string, err: string }> => {
  let out = ''
  let err = ''
  const code = await intakeSheet({ argv, home, env, out: (text) => { out += text }, err: (text) => { err += text }, post })
  return { code, out, err }
}

// every table the intake writes, row by row, but sheet_reads, which holds only when the sheet was last read, so a second import can be shown to have changed nothing at all
const dump = (path: string): string => {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return JSON.stringify(['intake_batches', 'register', 'register_keys', 'today', 'tickets', 'links'].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()))
  } finally {
    db.close()
  }
}

test('a sheet posted by pnpm intake:sheet carries the mapped fields and the keys from the free text, the Plans tab marks the row with nothing behind it and shows each of several work items with its stage, and posting it again changes nothing', async () => {
  const world = fakeDispatch()
  const program = world.add({ title: 'Invented program', kind: 'program' })
  const milestone = world.add({ title: 'Invented phase one', kind: 'milestone', parentId: program.id })
  const planner = world.add({ title: 'Invented planner build', parentId: milestone.id, externalTicket: { system: 'jira', key: 'PLN-11', url: null } })
  const review = world.add({ title: 'Invented planner review', parentId: milestone.id, status: 'done', externalTicket: { system: 'jira', key: 'PLN-12', url: null } })
  const labels = world.add({ title: 'Invented labels', externalTicket: { system: 'jira', key: 'PLN-21', url: null } })
  const { server, home, cleanup } = await startPlain({ config: { work, sheet }, files: { 'tokens.json': tokensFile }, extra: { dispatch: { fetch: world.fetch, socket: null } } })
  try {
    await server.poller.idle()
    await server.work?.refresh()
    const file = join(home, 'invented-sow.csv')
    await writeFile(file, sheetCsv)
    const env = { PIT_VIEW_PORT: String(server.port), PIT_VIEW_TOKEN: writeToken }
    const first = await run(home, env, [file])
    assert.equal(first.code, 0, first.err)
    assert.equal(first.out, 'posted as batch 1: 4 new lines (#1 to #4), 0 lines updated\n')
    assert.match(first.err, /^intake-sheet: 4 rows read, 1 row with no text left out \(row 6 of the file\); 3 ticket keys found, 2 rows naming none\n$/)

    // the mapped fields, the cell across lines kept whole, and the keys pulled from the Evidence column
    const lines = body<{ lines: RegisterLine[] }>(await ask(server.port, 'GET', '/api/register?source=sow')).lines
    assert.deepEqual(lines.map((line) => [line.number, line.key, line.text, line.group, line.weeks, line.tickets, line.prs]), [
      [1, 'invented-sow/invented-route-planner', 'Invented route planner', 'A', '1', ['PLN-11', 'PLN-12'], [45]],
      [2, 'invented-sow/invented-depot-labels-phase-2', 'Invented "depot" labels, phase 2', 'A', '2-3', ['PLN-21'], [46]],
      [3, 'invented-sow/invented-driver-handoff', 'Invented driver handoff', 'B', '4', [], []],
      [4, 'invented-sow/invented-route-planner~2', 'Invented route planner', 'B', '6', [], []],
    ])
    assert.equal(lines[0]?.detail, 'Plans load in under a second;\nevery stop has a time window')
    assert.deepEqual([lines[2]?.status, lines[2]?.statedEvidence], ['No ticket', 'Waiting on the vendor.\n\nNothing filed yet'])

    // the rows with ticket keys attached to the work items carrying them, with no click
    const items = new Map(body<WorkList>(await ask(server.port, 'GET', '/api/work')).items.map((item) => [item.id, item]))
    const plans = body<PlansAnswer>(await ask(server.port, 'GET', '/api/plans'))
    assert.equal(plans.work, 'ok')
    assert.equal(plans.note, null)
    assert.equal(plans.ownGroup, 'A')
    const [doc, ...others] = plans.documents
    assert.equal(others.length, 0)
    assert.deepEqual([doc?.sourceKind, doc?.sourceId, doc?.title, doc?.imports], ['sow', 'invented-sow', 'Invented statement of work', 1])
    assert.deepEqual(doc?.groups, [{ name: 'A', rows: 2, uncovered: 0 }, { name: 'B', rows: 2, uncovered: 2 }])
    assert.deepEqual(doc?.counts, { rows: 4, covered: 2, uncovered: 2, dismissed: 0 })
    const rows = doc?.rows ?? []
    assert.deepEqual(rows.map((row) => [row.number, row.coverage, row.current]), [[1, 'covered', true], [2, 'covered', true], [3, 'uncovered', true], [4, 'uncovered', true]])
    // a row with several work items shows each with its own derived stage, as the Work tab derives it
    assert.deepEqual(rows[0]?.items.map((item) => [item.id, item.stage, item.stageLabel]), [planner, review].map((task) => [task.id, items.get(task.id)?.stage, items.get(task.id)?.stageLabel]))
    assert.equal(items.get(review.id)?.stage, 'done')
    assert.notEqual(items.get(planner.id)?.stage, 'done')
    // and what the sheet itself states stands beside them
    assert.deepEqual(rows[0]?.stated, { status: 'Complete', evidence: 'PLN-11 done Oct 2, PLN-12 in review (#45)' })
    assert.deepEqual(rows[2]?.items, [])

    // by milestone: the items under their nearest milestone, its program above it, and the item under none last
    assert.deepEqual(plans.milestones.map((group) => [group.id, group.title, group.kind, group.path, group.items.map((item) => [item.id, item.sources.map((source) => source.number)])]), [
      [milestone.id, 'Invented phase one', 'milestone', ['Invented program'], [[planner.id, [1]], [review.id, [1]]]],
      [null, null, null, [], [[labels.id, [2]]]],
    ])

    // the same sheet again: a repeat, and nothing in the work store changes, not even a receipt time
    const store = join(home, '.local', 'state', 'pit-view', 'work.sqlite')
    const before = dump(store)
    const again = await run(home, env, [file])
    assert.equal(again.code, 0, again.err)
    assert.equal(again.out, 'unchanged: the sheet is the same as batch 1, so nothing was changed\n')
    assert.equal(dump(store), before)

    // through the inbox folder, with no token: the file is imported at the next cycle as a repeat, and still nothing changes
    const dropped = await run(home, { PIT_VIEW_PORT: String(server.port) }, [file])
    assert.equal(dropped.code, 0, dropped.err)
    assert.match(dropped.out, /^wrote ~\/\.local\/state\/pit-view\/inbox\/sheet-invented-sow-\d{13}-[0-9a-f]{12}\.json; the server imports it at the start of its next refresh cycle/)
    await ask(server.port, 'POST', '/api/refresh')
    await server.poller.idle()
    const inbox = join(home, '.local', 'state', 'pit-view', 'inbox')
    assert.deepEqual(readdirSync(inbox).filter((name) => name.endsWith('.json')), [])
    assert.equal(readdirSync(join(inbox, 'done')).length, 1)
    assert.ok(!existsSync(join(inbox, 'failed')) || readdirSync(join(inbox, 'failed')).length === 0)
    assert.equal(dump(store), before)
  } finally {
    await cleanup()
  }
})

test('a renamed row arrives as a new line and the old one is listed as no longer in the sheet; with work items off nothing is marked as having nothing behind it', async () => {
  const { server, home, cleanup } = await startPlain({ config: { sheet }, files: { 'tokens.json': tokensFile } })
  try {
    const file = join(home, 'invented-sow.csv')
    const env = { PIT_VIEW_PORT: String(server.port), PIT_VIEW_TOKEN: writeToken }
    await writeFile(file, sheetCsv)
    assert.equal((await run(home, env, [file])).code, 0)
    await writeFile(file, sheetCsv.replace('Invented driver handoff,', 'Invented driver handoff note,'))
    const renamed = await run(home, env, [file])
    assert.equal(renamed.out, 'posted as batch 2: 1 new line (#5), 3 lines updated\n')
    const plans = body<PlansAnswer>(await ask(server.port, 'GET', '/api/plans'))
    assert.equal(plans.work, 'off')
    assert.match(plans.note ?? '', /^Work items are off/)
    assert.deepEqual(plans.milestones, [])
    const doc = plans.documents[0]
    assert.equal(doc?.imports, 2)
    // the sheet's order, the new name in its place, and the old name after the rest as no longer in the sheet
    assert.deepEqual(doc?.rows.map((row) => [row.number, row.text, row.current, row.coverage]), [
      [1, 'Invented route planner', true, 'unknown'],
      [2, 'Invented "depot" labels, phase 2', true, 'unknown'],
      [5, 'Invented driver handoff note', true, 'unknown'],
      [4, 'Invented route planner', true, 'unknown'],
      [3, 'Invented driver handoff', false, 'unknown'],
    ])
    assert.deepEqual(doc?.counts, { rows: 5, covered: 0, uncovered: 0, dismissed: 0 })
    // the Inbox offers the merge, and once merged the copy is shown only as the line it was merged into
    const inbox = body<{ batches: { lines: { number: number, rename: { number: number } | null }[] }[] }>(await ask(server.port, 'GET', '/api/inbox'))
    assert.equal(inbox.batches.flatMap((batch) => batch.lines).find((line) => line.number === 5)?.rename?.number, 3)
    const merged = await ask(server.port, 'POST', '/api/register/5/merge', { 'X-Pit-View-Token': server.token, Origin: server.url }, JSON.stringify({ into: 3 }))
    assert.equal(merged.status, 200, merged.body)
    const after = body<PlansAnswer>(await ask(server.port, 'GET', '/api/plans')).documents[0]
    assert.deepEqual(after?.rows.map((row) => [row.number, row.text, row.current]), [
      [1, 'Invented route planner', true],
      [2, 'Invented "depot" labels, phase 2', true],
      [3, 'Invented driver handoff note', true],
      [4, 'Invented route planner', true],
    ])
  } finally {
    await cleanup()
  }
})

test('two sheets that name the same deliverable are two documents: the second never updates or takes over the first\'s line', async () => {
  const { server, home, cleanup } = await startPlain({ config: { sheet }, files: { 'tokens.json': tokensFile } })
  try {
    const file = join(home, 'invented-sow.csv')
    await writeFile(file, sheetCsv)
    assert.equal((await run(home, { PIT_VIEW_PORT: String(server.port), PIT_VIEW_TOKEN: writeToken }, [file])).code, 0)
    const other = sheetBatch('Deliverable,Track,Status\nInvented route planner,C,Blocked by the vendor\n', { sourceId: 'invented-other-sow', title: 'Invented second sheet', columns: { text: 'Deliverable', group: 'Track', status: 'Status' } }).batch
    const posted = await ask(server.port, 'POST', '/api/intake/batches', { Authorization: `Bearer ${writeToken}` }, JSON.stringify(other))
    assert.equal(posted.status, 201, posted.body)
    assert.deepEqual(body<{ added: number[], updated: number[] }>(posted).added, [5])
    assert.deepEqual(body<{ updated: number[] }>(posted).updated, [])
    const lines = body<{ lines: RegisterLine[] }>(await ask(server.port, 'GET', '/api/register?source=sow')).lines
    assert.deepEqual(lines.filter((line) => line.text === 'Invented route planner').map((line) => [line.number, line.key, line.group, line.status]), [
      [1, 'invented-sow/invented-route-planner', 'A', 'Complete'],
      [4, 'invented-sow/invented-route-planner~2', 'B', 'To Do'],
      [5, 'invented-other-sow/invented-route-planner', 'C', 'Blocked by the vendor'],
    ])
    const docs = body<PlansAnswer>(await ask(server.port, 'GET', '/api/plans')).documents
    assert.deepEqual(docs.map((doc) => [doc.sourceId, doc.rows.map((row) => row.number)]), [['invented-other-sow', [5]], ['invented-sow', [1, 2, 3, 4]]])
  } finally {
    await cleanup()
  }
})

test('a row named Foo 2 added beside two rows named Foo becomes a new line, and the two Foo lines keep their numbers, content, and links', async () => {
  const { server, cleanup } = await startPlain({ config: { sheet }, files: { 'tokens.json': tokensFile } })
  try {
    const settings = { sourceId: 'invented-sow', columns: { text: 'Deliverable', status: 'Status' } }
    const send = async (csv: string): Promise<{ numbers: Record<string, number>, added: number[], updated: number[] }> => {
      const answer = await ask(server.port, 'POST', '/api/intake/batches', { Authorization: `Bearer ${writeToken}` }, JSON.stringify(sheetBatch(csv, settings).batch))
      assert.ok(answer.status === 201, answer.body)
      return body(answer)
    }
    const first = await send('Deliverable,Status\nFoo,first\nFoo,second\n')
    assert.deepEqual(first.numbers, { 'invented-sow/foo': 1, 'invented-sow/foo~2': 2 })
    const second = await send('Deliverable,Status\nFoo,first\nFoo,second\nFoo 2,new\n')
    assert.deepEqual([second.numbers, second.added, second.updated], [{ 'invented-sow/foo': 1, 'invented-sow/foo~2': 2, 'invented-sow/foo-2': 3 }, [3], [1, 2]])
    const lines = body<{ lines: RegisterLine[] }>(await ask(server.port, 'GET', '/api/register?source=sow')).lines
    assert.deepEqual(lines.map((line) => [line.number, line.text, line.status]), [[1, 'Foo', 'first'], [2, 'Foo', 'second'], [3, 'Foo 2', 'new']])
  } finally {
    await cleanup()
  }
})

test('/plans is served as every page is, and GET /api/plans answers an empty plan before anything has arrived', async () => {
  const { server, cleanup } = await startPlain()
  try {
    const page = await ask(server.port, 'GET', '/plans')
    assert.equal(page.status, 200)
    assert.match(page.body, /plans fixture/)
    const empty = body<PlansAnswer>(await ask(server.port, 'GET', '/api/plans'))
    assert.deepEqual([empty.documents, empty.milestones, empty.ownGroup], [[], [], null])
  } finally {
    await cleanup()
  }
})

test('a sheet imported before keys led with the source id is matched by name on the next import: its lines are updated in place with their numbers and links, the Plans tab shows them under the sheet, and an import after that is a repeat', async () => {
  const world = fakeDispatch()
  const planner = world.add({ title: 'Invented planner build', externalTicket: { system: 'jira', key: 'PLN-11', url: null } })
  const { server, home, cleanup } = await startPlain({ config: { work, sheet }, files: { 'tokens.json': tokensFile }, extra: { dispatch: { fetch: world.fetch, socket: null } } })
  try {
    await server.poller.idle()
    await server.work?.refresh()
    // the sheet as an earlier build sent it: bare slugs, -2 for the repeated name, and one key after sow/ as a batch made by hand
    const earlier = sheetBatch(sheetCsv, sheet).batch
    earlier.source.id = 'invented-hand-sow'
    const keys = ['invented-route-planner', 'sow/invented-depot-labels-phase-2', 'invented-driver-handoff', 'invented-route-planner-2']
    earlier.items.forEach((item, index) => { item.key = keys[index] ?? item.key })
    const posted = await ask(server.port, 'POST', '/api/intake/batches', { Authorization: `Bearer ${writeToken}` }, JSON.stringify(earlier))
    assert.equal(posted.status, 201, posted.body)
    const linked = async (): Promise<string[]> => body<{ items: { id: number, links: { kind: string, ref: string }[] }[] }>(await ask(server.port, 'GET', '/api/work')).items.filter((item) => item.id === planner.id).flatMap((item) => item.links.filter((link) => link.kind === 'register').map((link) => link.ref))
    assert.deepEqual(await linked(), ['1'])

    const file = join(home, 'invented-sow.csv')
    await writeFile(file, sheetCsv)
    const env = { PIT_VIEW_PORT: String(server.port), PIT_VIEW_TOKEN: writeToken }
    const dry = await run(home, env, [file, '--dry-run'])
    assert.equal(dry.code, 0, dry.err)
    assert.deepEqual((JSON.parse(dry.out) as { items: { key: string, number?: number }[] }).items.map((item) => [item.key, item.number]), [
      ['invented-sow/invented-route-planner', 1],
      ['invented-sow/invented-depot-labels-phase-2', 2],
      ['invented-sow/invented-driver-handoff', 3],
      ['invented-sow/invented-route-planner~2', 4],
    ])
    const first = await run(home, env, [file])
    assert.equal(first.code, 0, first.err)
    assert.equal(first.out, 'posted as batch 2: no new line, 4 lines updated\n')
    assert.match(first.err, /; 4 rows matched a line stored under an earlier key and will update it in place\n$/)
    const lines = body<{ lines: RegisterLine[] }>(await ask(server.port, 'GET', '/api/register?source=sow')).lines
    assert.deepEqual(lines.map((line) => [line.number, line.key, line.text, line.group]), [
      [1, 'invented-route-planner', 'Invented route planner', 'A'],
      [2, 'sow/invented-depot-labels-phase-2', 'Invented "depot" labels, phase 2', 'A'],
      [3, 'invented-driver-handoff', 'Invented driver handoff', 'B'],
      [4, 'invented-route-planner-2', 'Invented route planner', 'B'],
    ])
    assert.deepEqual(await linked(), ['1'])
    const docs = body<PlansAnswer>(await ask(server.port, 'GET', '/api/plans')).documents
    const doc = docs.find((entry) => entry.sourceId === 'invented-sow')
    assert.deepEqual(doc?.rows.map((row) => [row.number, row.current, row.items.map((item) => item.id)]), [[1, true, [planner.id]], [2, true, []], [3, true, []], [4, true, []]])
    assert.deepEqual(docs.filter((entry) => entry.sourceId === 'invented-hand-sow').flatMap((entry) => entry.rows), [])

    // a research batch then sets a verdict and evidence on two of the lines: they stay under the sheet, which still states its own words
    const researched = await ask(server.port, 'POST', '/api/intake/batches', { Authorization: `Bearer ${writeToken}` }, JSON.stringify({ schema: 'pit-view/intake@1', source: { kind: 'research', id: 'invented-research' }, items: [1, 3].map((number) => ({ key: `research/${number}`, number, verdict: 'Done', evidence: 'Invented finding' })) }))
    assert.equal(researched.status, 201, researched.body)
    assert.equal(body<{ lines: RegisterLine[] }>(await ask(server.port, 'GET', '/api/register?source=sow')).lines[0]?.evidence, 'Invented finding')
    const later = body<PlansAnswer>(await ask(server.port, 'GET', '/api/plans')).documents
    assert.deepEqual(later, docs)
    assert.deepEqual(later[0]?.rows.map((row) => row.stated.evidence?.split('\n')[0] ?? null), ['PLN-11 done Oct 2, PLN-12 in review (#45)', 'PLN-21 open; see https://github.com/example/orbit/pull/46', 'Waiting on the vendor.', null])

    // the next import sends the same numbers, so it is a repeat and the store is untouched
    const store = join(home, '.local', 'state', 'pit-view', 'work.sqlite')
    const before = dump(store)
    const again = await run(home, env, [file])
    assert.equal(again.out, 'unchanged: the sheet is the same as batch 2, so nothing was changed\n')
    assert.equal(dump(store), before)
  } finally {
    await cleanup()
  }
})

test('with a site in the config\'s Jira ticket system, GET /api/plans gives each ticket key, in the Tickets column and inside the stated text, its address by the link template; a system that is off, or one with no site, gives none', async () => {
  const jira = { enabled: true, kind: 'jira', name: 'Jira', source: 'title-then-branch', pattern: '\\b[a-z]+-\\d+\\b', baseUrl: 'https://example.atlassian.net/', linkTemplate: '{baseUrl}/jira/browse/{key}' }
  const linksWith = async (system: typeof jira): Promise<{ tickets: Record<string, string>, evidence: string[][] }> => {
    const { server, home, cleanup } = await startPlain({ config: { sheet, tickets: [system] }, files: { 'tokens.json': tokensFile } })
    try {
      const file = join(home, 'invented-sow.csv')
      await writeFile(file, sheetCsv)
      assert.equal((await run(home, { PIT_VIEW_PORT: String(server.port), PIT_VIEW_TOKEN: writeToken }, [file])).code, 0)
      const row = body<PlansAnswer>(await ask(server.port, 'GET', '/api/plans')).documents[0]!.rows[0]!
      return { tickets: row.links.tickets, evidence: row.links.evidence.map((one) => [row.stated.evidence!.slice(one.at, one.at + one.length), one.url]) }
    } finally {
      await cleanup()
    }
  }
  const first = 'https://example.atlassian.net/jira/browse/PLN-11'
  const second = 'https://example.atlassian.net/jira/browse/PLN-12'
  assert.deepEqual(await linksWith(jira), { tickets: { 'PLN-11': first, 'PLN-12': second }, evidence: [['PLN-11', first], ['PLN-12', second]] })
  assert.deepEqual(await linksWith({ ...jira, enabled: false }), { tickets: {}, evidence: [] })
  assert.deepEqual(await linksWith({ ...jira, baseUrl: '' }), { tickets: {}, evidence: [] })
})

test('with no ticket settings that give an address, a work item\'s ticket links to the one its Dispatch task carries, in the list, on the item, and in its plan; only a web address, and only while the task carries it', async () => {
  const world = fakeDispatch()
  const own = 'https://tickets.example.test/browse/PLN-11'
  const linked = world.add({ title: 'Invented planner build', externalTicket: { system: 'jira', key: 'PLN-11', url: own } })
  world.add({ title: 'Invented unsafe address', externalTicket: { system: 'jira', key: 'PLN-12', url: 'javascript:alert(1)' } })
  world.add({ title: 'Invented ticket with no address', externalTicket: { system: 'jira', key: 'PLN-13', url: null } })
  const { server, cleanup } = await startPlain({ config: { work, tickets: [] }, extra: { dispatch: { fetch: world.fetch, socket: null } } })
  try {
    await server.poller.idle()
    await server.work?.refresh()
    const listed = async (): Promise<(string | null | undefined)[]> => body<WorkList>(await ask(server.port, 'GET', '/api/work')).items.map((item) => item.ticketUrl)
    assert.deepEqual(await listed(), [own, null, null])
    assert.equal(body<{ ticketUrl: string }>(await ask(server.port, 'GET', `/api/work/${linked.id}`)).ticketUrl, own)
    assert.equal(body<PlanItemAnswer>(await ask(server.port, 'GET', `/api/work/${linked.id}/plan`)).ticketUrl, own)
    linked.externalTicket!.url = null
    await server.work?.refresh()
    assert.deepEqual(await listed(), [null, null, null])
  } finally {
    await cleanup()
  }
})

test('GET /api/work/{id}/plan gives one item\'s plan lines and milestone, and GET /api/work and the item carry the ticket\'s address from the ticket settings; an item that is not there is 404, and with work items off it is 409', async () => {
  const jira = { enabled: true, kind: 'jira', name: 'Jira', source: 'title-then-branch', pattern: '\\b[a-z]+-\\d+\\b', baseUrl: 'https://example.atlassian.net/', linkTemplate: '{baseUrl}/browse/{key}' }
  const world = fakeDispatch()
  const milestone = world.add({ title: 'Invented phase one', kind: 'milestone' })
  const planner = world.add({ title: 'Invented planner build', parentId: milestone.id, externalTicket: { system: 'jira', key: 'PLN-11', url: null } })
  const lone = world.add({ title: 'Invented lone task' })
  // the settings' address wins over the one the task carries
  world.tasks.get(planner.id)!.externalTicket!.url = 'https://tickets.example.test/PLN-11'
  const { server, home, cleanup } = await startPlain({ config: { work, sheet, tickets: [jira] }, files: { 'tokens.json': tokensFile }, extra: { dispatch: { fetch: world.fetch, socket: null } } })
  try {
    await server.poller.idle()
    await server.work?.refresh()
    const file = join(home, 'invented-sow.csv')
    await writeFile(file, sheetCsv)
    assert.equal((await run(home, { PIT_VIEW_PORT: String(server.port), PIT_VIEW_TOKEN: writeToken }, [file])).code, 0)
    const address = 'https://example.atlassian.net/browse/PLN-11'
    const list = body<WorkList>(await ask(server.port, 'GET', '/api/work'))
    assert.deepEqual(list.items.filter((item) => item.id === planner.id || item.id === lone.id).map((item) => item.ticketUrl), [address, null])
    assert.equal(body<{ ticketUrl: string }>(await ask(server.port, 'GET', `/api/work/${planner.id}`)).ticketUrl, address)
    const answer = await ask(server.port, 'GET', `/api/work/${planner.id}/plan`)
    assert.equal(answer.status, 200)
    const plan = body<PlanItemAnswer>(answer)
    assert.deepEqual([plan.id, plan.ticketUrl, plan.milestone?.title, plan.note], [planner.id, address, 'Invented phase one', null])
    assert.ok(plan.lines.length > 0)
    assert.ok(plan.lines.every((line) => line.tickets.includes('PLN-11') && line.document.title === 'Invented statement of work'))
    assert.deepEqual(body<PlanItemAnswer>(await ask(server.port, 'GET', `/api/work/${lone.id}/plan`)).lines, [])
    assert.equal((await ask(server.port, 'GET', '/api/work/999999/plan')).status, 404)
  } finally {
    await cleanup()
  }
  const off = await startPlain({ config: { sheet } })
  try {
    assert.equal((await ask(off.server.port, 'GET', '/api/work/1/plan')).status, 409)
  } finally {
    await off.cleanup()
  }
})
