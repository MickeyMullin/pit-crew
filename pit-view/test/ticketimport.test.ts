// test/ticketimport.test.ts
// the CSV import over a real work store (section 16 of DESIGN.md, The CSV import): the columns read by name from an export with repeated headers and multi-line cells, both kinds of date, each refusal, which of two readings of a ticket stands, whether the second comes in an export or an intake batch, and the mark on a ticket the latest import does not hold. Every key, name, and word is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openIntake } from '../src/intake.ts'
import type { StoredTicket } from '../src/intake.ts'
import { writeJiraRead } from '../src/jira.ts'
import { csvState, importTickets, parseExport, setCsvViewer } from '../src/ticketimport.ts'
import type { ImportResult } from '../src/ticketimport.ts'
import { jiraSource, rowStands, ticketTime } from '../src/tickettime.ts'
import { ticketRows, viewerNames } from '../src/tickets.ts'
import { openWorkStore } from '../src/workstore.ts'
import { tempDir } from './helpers.ts'
import { exportHeader, jiraExport } from './jira-export.ts'
import type { ExportRow } from './jira-export.ts'

const zone = 'America/New_York'

type World = { load: (rows: readonly ExportRow[], at: string) => ImportResult, tickets: () => Record<string, StoredTicket>, db: ReturnType<typeof openWorkStore>['db'], intake: ReturnType<typeof openIntake>, at: (iso: string) => void }

const withStore = async (run: (world: World) => void): Promise<void> => {
  const { dir, cleanup } = await tempDir()
  const store = openWorkStore({ stateDir: dir })
  let now = '2026-12-22T12:00:00.000Z'
  const clock = { now: () => Date.parse(now) }
  const intake = openIntake({ db: store.db, clock, timeZone: zone })
  try {
    run({
      db: store.db,
      intake,
      at: (iso) => { now = iso },
      load: (rows, at) => {
        now = at
        return importTickets({ db: store.db, clock, timeZone: zone, tickets: parseExport(jiraExport(rows), zone), actor: 'page' })
      },
      tickets: () => Object.fromEntries(intake.tickets().map((ticket) => [ticket.key, ticket])),
    })
  } finally {
    store.close()
    await cleanup()
  }
}

test('an export is read by its headers\' names, past a byte order mark, repeated headers, and quoted cells over several lines', () => {
  const [first, second, ...rest] = parseExport(jiraExport([
    { key: 'ABC-12', summary: 'Invented, with a comma', status: 'In Review', category: 'In Progress', assignee: 'Alex Example', parent: 'ABC-1', updated: '22/Dec/26 3:45 PM' },
    { key: 'ABC-13', status: 'Released', category: 'Done', updated: '2026-12-21T09:30:00.000-0500' },
  ]), zone)
  assert.deepEqual(first, { key: 'ABC-12', summary: 'Invented, with a comma', status: 'In Review', statusCategory: 'indeterminate', assignee: 'Alex Example', parent: 'ABC-1', updated: '2026-12-22T20:45:00.000Z', undated: false })
  assert.deepEqual(second, { key: 'ABC-13', summary: 'Invented ABC-13', status: 'Released', statusCategory: 'done', assignee: null, parent: null, updated: '2026-12-21T14:30:00.000Z', undated: false })
  assert.equal(rest.length, 0)
})

test('headers match trimmed and in any case, a repeated one by its first column, and the optional columns may be missing', () => {
  assert.deepEqual(parseExport(' ISSUE KEY ,summary,Status,Status\nABC-12,Invented,To Do,Wrong\n\n', zone), [{ key: 'ABC-12', summary: 'Invented', status: 'To Do', statusCategory: null, assignee: null, parent: null, updated: null, undated: false }])
})

test('Updated is read in Jira\'s own style and as ISO, in the machine\'s zone when it names none, and anything else is no time', () => {
  const cases: [string, string | null][] = [
    ['22/Dec/26 3:45 PM', '2026-12-22T20:45:00.000Z'],
    ['1/Jul/26 12:05 am', '2026-07-01T04:05:00.000Z'],
    ['01/Jul/2026 12:05 PM', '2026-07-01T16:05:00.000Z'],
    ['22/Dec/26 15:45', '2026-12-22T20:45:00.000Z'],
    ['2026-12-22T15:45:10Z', '2026-12-22T15:45:10.000Z'],
    ['2026-12-22T15:45:10.123+0200', '2026-12-22T13:45:10.123Z'],
    ['2026-12-22T15:45:10+02:00', '2026-12-22T13:45:10.000Z'],
    ['2026-12-22 15:45', '2026-12-22T20:45:00.000Z'],
    ['2026-12-22', '2026-12-22T05:00:00.000Z'],
    ['31/Feb/26 3:45 PM', null],
    ['22/Dec/26 13:45 PM', null],
    ['2026-12-22T25:00:00Z', null],
    ['12/22/26 3:45 PM', null],
    ['yesterday', null],
    ['', null],
  ]
  for (const [text, expected] of cases) assert.equal(ticketTime(text, zone), expected, text)
})

test('a file that is not a usable export is refused with the reason', () => {
  const without = (name: string): string => jiraExport([{ key: 'ABC-12' }], { header: exportHeader.filter((header) => header !== name) })
  const refused = (csv: string, reason: RegExp): void => assert.throws(() => parseExport(csv, zone), reason)
  refused(without('Issue key'), /no Issue key column/)
  refused(without('Summary'), /no Summary column/)
  refused(without('Status'), /no Status column/)
  refused('Name,Color\nInvented,blue\n', /no Issue key, Summary, or Status column/)
  refused('', /empty/)
  refused(jiraExport([]), /no tickets/)
  refused(jiraExport([{ key: 'ABC-12' }, { key: 'not a key' }]), /row 3.*not a ticket key/)
  refused(jiraExport([{ key: 'ABC-12' }, { key: 'ABC-12' }]), /row 3 repeats ABC-12/)
  refused('Issue key,Summary,Status\nABC-12,Invented\n', /row 2 ends before its Status column/)
  refused('Issue key,Summary,Status\nABC-12,"Invented,To Do\n', /never closed/)
  refused(jiraExport([{ key: 'ABC-12', summary: 'x'.repeat(20_001) }]), /row 2.*Summary.*longer/)
})

test('an import stores each ticket, says what it did, and a later one marks the tickets it lacks until an import holds them again', () => withStore(({ load, tickets, db }) => {
  assert.equal(csvState(db).latest, null)
  assert.deepEqual(load([{ key: 'ABC-12', updated: '20/Dec/26 9:00 AM' }, { key: 'ABC-13', updated: 'soon' }], '2026-12-22T12:00:00.000Z'), { importedAt: '2026-12-22T12:00:00.000Z', tickets: 2, added: 2, updated: 0, kept: 0, missing: 0, undated: 1 })
  assert.deepEqual([tickets()['ABC-12']?.source, tickets()['ABC-12']?.fetchedAt, tickets()['ABC-12']?.url], ['jira-csv', '2026-12-22T12:00:00.000Z', null])
  assert.deepEqual([...csvState(db).missing], [])
  assert.deepEqual(load([{ key: 'ABC-12', status: 'Done', category: 'Done', updated: '22/Dec/26 9:00 AM' }], '2026-12-23T12:00:00.000Z'), { importedAt: '2026-12-23T12:00:00.000Z', tickets: 1, added: 0, updated: 1, kept: 0, missing: 1, undated: 0 })
  assert.equal(tickets()['ABC-12']?.status, 'Done')
  // kept as it was, and marked
  assert.equal(tickets()['ABC-13']?.status, 'To Do')
  assert.deepEqual([...csvState(db).missing], ['ABC-13'])
  assert.deepEqual(csvState(db).latest, { importedAt: '2026-12-23T12:00:00.000Z', tickets: 1 })
  load([{ key: 'ABC-12' }, { key: 'ABC-13' }], '2026-12-24T12:00:00.000Z')
  assert.deepEqual([...csvState(db).missing], [])
}))

test('the mark is only for tickets that came from a CSV import', () => withStore(({ load, db, intake }) => {
  intake.importBatch({ schema: 'pit-view/intake@1', source: { kind: 'jira', id: 'invented' }, tickets: [{ key: 'ABC-40', summary: 'Invented' }] }, 'page')
  writeJiraRead(db, 'https://invented.example.test', { account: { accountId: null, displayName: null, email: null }, complete: true, tickets: [{ key: 'ABC-41', summary: null, status: null, statusCategory: null, assignee: null, parent: null, url: 'https://invented.example.test/browse/ABC-41', updated: null }] }, '2026-12-22T12:00:00.000Z', '2026-12-22T12:00:00.000Z', zone)
  load([{ key: 'ABC-12' }], '2026-12-22T13:00:00.000Z')
  load([{ key: 'ABC-13' }], '2026-12-22T14:00:00.000Z')
  assert.deepEqual([...csvState(db).missing], ['ABC-12'])
}))

test('the newer data stands: a ticket the Jira reader read after the export\'s Updated is kept, one read before it is replaced and keeps its address', () => withStore(({ load, tickets, db }) => {
  const read = (key: string) => ({ key, summary: 'From the reader', status: 'In Review', statusCategory: 'indeterminate', assignee: 'Alex Example', parent: null, url: `https://invented.example.test/browse/${key}`, updated: '2026-12-01T00:00:00.000+0000' })
  writeJiraRead(db, 'https://invented.example.test', { account: { accountId: null, displayName: null, email: null }, complete: true, tickets: [read('ABC-12'), read('ABC-13'), read('ABC-14')] }, '2026-12-22T12:00:00.000Z', '2026-12-22T12:00:00.000Z', zone)
  const result = load([
    // 11:00 and 13:00 UTC, on either side of the read, and one whose time is unknown, so nothing shows it to be newer
    { key: 'ABC-12', updated: '22/Dec/26 6:00 AM' }, { key: 'ABC-13', updated: '22/Dec/26 8:00 AM' }, { key: 'ABC-14', updated: '' },
  ], '2026-12-23T12:00:00.000Z')
  assert.deepEqual([result.added, result.updated, result.kept], [0, 1, 2])
  assert.deepEqual(['ABC-12', 'ABC-13', 'ABC-14'].map((key) => [tickets()[key]?.source, tickets()[key]?.status]), [['jira-api', 'In Review'], ['jira-csv', 'To Do'], ['jira-api', 'In Review']])
  assert.equal(tickets()['ABC-13']?.url, 'https://invented.example.test/browse/ABC-13')
  // the kept ones were in the import, so a later import without them marks them
  load([{ key: 'ABC-13', updated: '22/Dec/26 8:00 AM' }], '2026-12-24T12:00:00.000Z')
  assert.deepEqual([...csvState(db).missing], ['ABC-12', 'ABC-14'])
}))

test('an older export imported after a newer one does not take a ticket back', () => withStore(({ load, tickets }) => {
  load([{ key: 'ABC-12', status: 'Done', category: 'Done', updated: '22/Dec/26 9:00 AM' }], '2026-12-22T15:00:00.000Z')
  assert.equal(load([{ key: 'ABC-12', status: 'To Do', updated: '20/Dec/26 9:00 AM' }], '2026-12-22T16:00:00.000Z').kept, 1)
  assert.equal(tickets()['ABC-12']?.status, 'Done')
}))

// a batch of tickets, each with a status and, unless it has none, an Updated; its id makes each a new batch
let batches = 0
const sent = (intake: World['intake'], tickets: readonly { key: string, status: string, updated?: string | null }[]): number => {
  batches += 1
  return intake.importBatch({ schema: 'pit-view/intake@1', source: { kind: 'meeting', id: `invented-${batches}` }, tickets }, 'page').tickets
}
const standing = (tickets: Record<string, StoredTicket>): unknown[][] => Object.values(tickets).map((ticket) => [ticket.key, ticket.source, ticket.status, ticket.updated])

test('an export whose Updated is missing or cannot be read never replaces a dated ticket, whatever wrote it, nor drops its time', () => withStore(({ load, tickets, intake }) => {
  sent(intake, [{ key: 'ABC-12', status: 'In Review', updated: '2026-12-20T09:00:00.000Z' }, { key: 'ABC-13', status: 'In Review', updated: '2026-12-20T09:00:00.000Z' }])
  load([{ key: 'ABC-14', status: 'In Review', updated: '2026-12-20T09:00:00.000Z' }, { key: 'ABC-15', status: 'In Review', updated: '2026-12-20T09:00:00.000Z' }], '2026-12-21T12:00:00.000Z')
  const before = standing(tickets())
  const result = load([{ key: 'ABC-12' }, { key: 'ABC-13', updated: 'soon' }, { key: 'ABC-14' }, { key: 'ABC-15', updated: 'soon' }], '2026-12-22T12:00:00.000Z')
  assert.deepEqual([result.added, result.updated, result.kept, result.undated], [0, 0, 4, 2])
  assert.deepEqual(standing(tickets()), before)
}))

test('a stored ticket with no time that can be read gives way to any export, dated or not', () => withStore(({ load, tickets, intake }) => {
  // the last is no time, though Date.parse finds a year in it
  sent(intake, [{ key: 'ABC-12', status: 'In Review' }, { key: 'ABC-13', status: 'In Review', updated: null }, { key: 'ABC-14', status: 'In Review', updated: 'sprint 2030' }])
  const result = load([{ key: 'ABC-12' }, { key: 'ABC-13', updated: '2026-12-20T09:00:00Z' }, { key: 'ABC-14', updated: '2026-12-20T09:00:00Z' }], '2026-12-22T12:00:00.000Z')
  assert.deepEqual([result.updated, result.kept], [3, 0])
  assert.deepEqual(standing(tickets()), [['ABC-12', 'jira-csv', 'To Do', null], ['ABC-13', 'jira-csv', 'To Do', '2026-12-20T09:00:00.000Z'], ['ABC-14', 'jira-csv', 'To Do', '2026-12-20T09:00:00.000Z']])
}))

test('an intake batch that arrives after an import replaces only what it is not older than, and never a dated ticket when it gives no time', () => withStore(({ load, tickets, intake, at }) => {
  const updated = '2026-12-20T09:00:00.000Z'
  load(['ABC-12', 'ABC-13', 'ABC-14', 'ABC-15', 'ABC-16'].map((key) => ({ key, status: 'Done', category: 'Done', updated })), '2026-12-21T12:00:00.000Z')
  at('2026-12-22T12:00:00.000Z')
  assert.equal(sent(intake, [
    { key: 'ABC-12', status: 'In Review', updated: '2026-12-19T09:00:00Z' },
    { key: 'ABC-13', status: 'In Review', updated: '2026-12-21T09:00:00Z' },
    { key: 'ABC-14', status: 'In Review' },
    { key: 'ABC-15', status: 'In Review', updated: 'sprint 2030' },
    { key: 'ABC-16', status: 'In Review', updated: '2026-12-20T09:00:00Z' },
    { key: 'ABC-17', status: 'In Review' },
  ]), 6, 'every ticket the batch named is counted')
  assert.deepEqual(standing(tickets()), [
    ['ABC-12', 'jira-csv', 'Done', updated],
    ['ABC-13', 'meeting', 'In Review', '2026-12-21T09:00:00Z'],
    ['ABC-14', 'jira-csv', 'Done', updated],
    ['ABC-15', 'jira-csv', 'Done', updated],
    ['ABC-16', 'meeting', 'In Review', '2026-12-20T09:00:00Z'],
    ['ABC-17', 'meeting', 'In Review', null],
  ])
  // a kept row keeps when it was read, too
  assert.equal(tickets()['ABC-12']?.fetchedAt, '2026-12-21T12:00:00.000Z')
}))

test('an older intake batch does not take back a newer one, and one with no time does not replace what the Jira reader read', () => withStore(({ tickets, intake, db }) => {
  sent(intake, [{ key: 'ABC-12', status: 'Done', updated: '2026-12-20T09:00:00Z' }])
  sent(intake, [{ key: 'ABC-12', status: 'To Do', updated: '2026-12-19T09:00:00Z' }])
  const read = (key: string) => ({ key, summary: null, status: 'Done', statusCategory: 'done', assignee: null, parent: null, url: `https://invented.example.test/browse/${key}`, updated: '2026-12-01T00:00:00.000+0000' })
  writeJiraRead(db, 'https://invented.example.test', { account: { accountId: null, displayName: null, email: null }, complete: true, tickets: ['ABC-13', 'ABC-14', 'ABC-15'].map(read) }, '2026-12-22T12:00:00.000Z', '2026-12-22T12:00:00.000Z', zone)
  sent(intake, [{ key: 'ABC-13', status: 'To Do' }, { key: 'ABC-14', status: 'To Do', updated: '2026-12-22T11:00:00Z' }, { key: 'ABC-15', status: 'To Do', updated: '2026-12-22T13:00:00Z' }])
  assert.deepEqual(Object.values(tickets()).map((ticket) => [ticket.key, ticket.status]), [['ABC-12', 'Done'], ['ABC-13', 'Done'], ['ABC-14', 'Done'], ['ABC-15', 'To Do']])
}))

test('a batch\'s Updated that names no offset is read in the machine\'s zone, as an export\'s is, so the two compare', () => withStore(({ load, tickets, intake }) => {
  // 20:45 UTC, then an export from 17:00 UTC, which only a reading of the first as UTC would call newer
  sent(intake, [{ key: 'ABC-12', status: 'Done', updated: '22/Dec/26 3:45 PM' }, { key: 'ABC-13', status: 'Done', updated: '2026-12-22T15:45:00' }])
  assert.equal(load([{ key: 'ABC-12', updated: '2026-12-22T17:00:00Z' }, { key: 'ABC-13', updated: '2026-12-22T17:00:00Z' }], '2026-12-23T12:00:00.000Z').kept, 2)
  sent(intake, [{ key: 'ABC-12', status: 'To Do', updated: '2026-12-22T17:00:00Z' }])
  assert.equal(tickets()['ABC-12']?.status, 'Done')
}))

test('the imports\' own assignees are kept, also for a ticket whose stored row is newer', () => withStore(({ load, tickets, intake, db }) => {
  assert.deepEqual(csvState(db).assignees, [])
  sent(intake, [{ key: 'ABC-12', status: 'Done', updated: '2026-12-22T09:00:00Z' }, { key: 'ABC-13', status: 'Done', updated: '2026-12-22T09:00:00Z' }])
  const older = '2026-12-20T09:00:00Z'
  assert.equal(load([{ key: 'ABC-12', assignee: 'Pat Example', updated: older }, { key: 'ABC-13', assignee: 'Alex Example', updated: older }], '2026-12-22T12:00:00.000Z').kept, 2)
  assert.deepEqual(Object.values(tickets()).map((ticket) => ticket.source), ['meeting', 'meeting'])
  assert.deepEqual(csvState(db).assignees, ['Alex Example', 'Pat Example'])
  // the name a ticket has in the last import that held it, once each, and none for an unassigned one
  load([{ key: 'ABC-12', assignee: 'Sam Example', updated: older }, { key: 'ABC-14', assignee: 'Sam Example' }, { key: 'ABC-15' }], '2026-12-23T12:00:00.000Z')
  assert.deepEqual(csvState(db).assignees, ['Alex Example', 'Sam Example'])
}))

test('an import that fails partway changes nothing', () => withStore(({ load, tickets, db }) => {
  load([{ key: 'ABC-12' }], '2026-12-22T12:00:00.000Z')
  db.exec('CREATE TRIGGER invented_stop BEFORE INSERT ON tickets WHEN NEW.key = \'ABC-14\' BEGIN SELECT RAISE(ABORT, \'invented stop\'); END')
  assert.throws(() => load([{ key: 'ABC-13' }, { key: 'ABC-14' }], '2026-12-23T12:00:00.000Z'), /invented stop/)
  assert.deepEqual(Object.keys(tickets()), ['ABC-12'])
  assert.deepEqual([csvState(db).latest?.importedAt, [...csvState(db).missing]], ['2026-12-22T12:00:00.000Z', []])
}))

test('the viewer\'s tickets are known by the name chosen from the export, with no Jira reader', () => withStore(({ load, db, intake }) => {
  load([{ key: 'ABC-12', assignee: 'Alex Example' }, { key: 'ABC-13', assignee: 'Pat Example' }], '2026-12-22T12:00:00.000Z')
  const mine = (): string[] => {
    const { viewer, missing } = csvState(db)
    return ticketRows({ tickets: intake.tickets(), items: null, prs: [], viewer: viewerNames(null, viewer), jira: null, missing }).filter((ticket) => ticket.mine).map((ticket) => ticket.key)
  }
  assert.deepEqual(mine(), [])
  setCsvViewer(db, ' alex example ')
  assert.deepEqual(mine(), ['ABC-12'])
  load([{ key: 'ABC-12', assignee: 'Alex Example' }], '2026-12-23T12:00:00.000Z')
  assert.deepEqual(mine(), ['ABC-12'])
  setCsvViewer(db, null)
  assert.deepEqual([csvState(db).viewer, mine()], [null, []])
}))

test('a row the Jira reader wrote is as new as the later of its read and its Updated', () => {
  const row = { source: jiraSource, updated: '2026-12-22T15:00:00.000Z', fetched_at: '2026-12-22T12:00:00.000Z' }
  assert.equal(rowStands(row, '2026-12-22T13:00:00Z', 'UTC'), true)
  assert.equal(rowStands(row, '2026-12-22T16:00:00Z', 'UTC'), false)
})

test('a time with an offset no zone has is no time', () => {
  for (const offset of ['-99:99', '+15:00', '+02:75']) assert.equal(ticketTime(`2026-12-22T12:00:00${offset}`, 'UTC'), null, offset)
  assert.equal(ticketTime('2026-12-22T12:00:00+14:00', 'UTC'), '2026-12-21T22:00:00.000Z')
})
