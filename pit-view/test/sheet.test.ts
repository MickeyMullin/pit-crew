// test/sheet.test.ts
// the statement of work as a sheet (section 16 of DESIGN.md, The statement of work): the CSV reader with quoted cells across lines, doubled quotes, CRLF, and a byte-order mark; the slug a row is keyed by; ticket keys and PR numbers pulled from free text; and the sow batch made through the column mapping, the same for the same sheet. Every deliverable, track, and key is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SheetSettings } from '../src/config.ts'
import { parseBatch, payloadShaOf } from '../src/intake.ts'
import { parseCsv, prsIn, SheetError, sheetBatch, slugOf, ticketsIn } from '../src/sheet.ts'
import { sheetCsv } from './sheet-world.ts'

const settings: SheetSettings = {
  sourceId: 'invented-sow',
  title: 'Invented statement of work',
  columns: { text: 'Deliverable', group: 'Track', detail: 'Acceptance Criteria', weeks: 'Week(s)', status: 'Status', evidence: 'Evidence', refs: ['Evidence'] },
  ownGroup: 'A',
}


test('the CSV reader keeps a quoted cell across lines with its commas and doubled quotes, and reads CRLF, LF, and CR rows alike', () => {
  assert.deepEqual(parseCsv('a,b\r\n"one, two","say ""hi""\nthen\r\nbye"\n3,\n'), [['a', 'b'], ['one, two', 'say "hi"\nthen\nbye'], ['3', '']])
  assert.deepEqual(parseCsv('﻿a,b\rc,d'), [['a', 'b'], ['c', 'd']])
  // a quote inside a cell that did not start with one is text, as spreadsheets read it
  assert.deepEqual(parseCsv('5" screen,x\n'), [['5" screen', 'x']])
  assert.deepEqual(parseCsv('"",x'), [['', 'x']])
  assert.deepEqual(parseCsv(''), [])
  assert.throws(() => parseCsv('a,b\n"open cell\nnever closed'), (error: unknown) => error instanceof SheetError && /starts on line 2 is never closed/.test(error.message))
})

test('a row is keyed by the slug of its text, accents and symbols dropped, and text with no letter or digit by a hash of itself', () => {
  assert.equal(slugOf('Invented "depot" labels, phase 2'), 'invented-depot-labels-phase-2')
  assert.equal(slugOf('Café→depot route + crème brûlée'), 'cafe-depot-route-creme-brulee')
  assert.equal(slugOf('  Trailing   space  '), 'trailing-space')
  assert.match(slugOf('→ — →'), /^row-[0-9a-f]{12}$/)
  assert.equal(slugOf('x'.repeat(300)).length, 120)
})

test('ticket keys and PR numbers come out of free text by pattern, each once', () => {
  assert.deepEqual(ticketsIn('PLN-11 done, pln-12 lower, PLN-11 again, ABC2-7 and X-1'), ['PLN-11', 'ABC2-7'])
  assert.deepEqual(ticketsIn('ops ticket OPS_7 and PLN-11', 'OPS_\\d+'), ['OPS_7'])
  assert.deepEqual(prsIn('see #45, PR 46, PR #47, PRs #48 and https://github.com/example/orbit/pull/49, not PLN-12 or v0.4.0'), [45, 46, 47, 48, 49])
})

test('the batch carries the mapped fields of every row with text, in the sheet\'s order, the keys pulled from the refs column, and nothing that changes between two reads of one sheet', () => {
  const { batch, rows, skipped } = sheetBatch(sheetCsv, settings)
  assert.equal(rows, 5)
  // the row with no deliverable is left out and named by its row in the file, as the spreadsheet numbers it
  assert.deepEqual(skipped, [6])
  assert.deepEqual(batch.source, { kind: 'sow', id: 'invented-sow', title: 'Invented statement of work' })
  assert.deepEqual(batch.items, [
    { key: 'invented-route-planner', text: 'Invented route planner', group: 'A', detail: 'Plans load in under a second;\nevery stop has a time window', weeks: '1', status: 'Complete', evidence: 'PLN-11 done Oct 2, PLN-12 in review (#45)', tickets: ['PLN-11', 'PLN-12'], prs: [45] },
    { key: 'invented-depot-labels-phase-2', text: 'Invented "depot" labels, phase 2', group: 'A', detail: 'Labels print, with the yard code', weeks: '2-3', status: 'In Progress', evidence: 'PLN-21 open; see https://github.com/example/orbit/pull/46', tickets: ['PLN-21'], prs: [46] },
    { key: 'invented-driver-handoff', text: 'Invented driver handoff', group: 'B', detail: 'Handoff note sent', weeks: '4', status: 'No ticket', evidence: 'Waiting on the vendor.\n\nNothing filed yet', tickets: [], prs: [] },
    // the same name twice is told apart by its order
    { key: 'invented-route-planner-2', text: 'Invented route planner', group: 'B', detail: 'The same name in the other track', weeks: '6', status: 'To Do', evidence: null, tickets: [], prs: [] },
  ])
  // what the intake would store: the batch passes its own check
  assert.equal(parseBatch(JSON.parse(JSON.stringify(batch))).items.length, 4)
  // the same sheet makes the same batch, byte for byte, so a second post is a repeat
  assert.equal(payloadShaOf(sheetBatch(sheetCsv, settings).batch), payloadShaOf(batch))
  // the same sheet saved with LF rows makes it too
  assert.equal(payloadShaOf(sheetBatch(sheetCsv.replace(/\r\n/g, '\n'), settings).batch), payloadShaOf(batch))
})

test('only the mapped columns are sent, a header is matched trimmed and in any case, and a column the header lacks or holds twice is named', () => {
  const minimal = sheetBatch('  deliverable \nOnly text\n', { sourceId: 'invented', columns: { text: 'Deliverable' } })
  assert.deepEqual(minimal.batch, { schema: 'pit-view/intake@1', source: { kind: 'sow', id: 'invented' }, items: [{ key: 'only-text', text: 'Only text' }] })
  assert.throws(() => sheetBatch(sheetCsv, { ...settings, columns: { ...settings.columns, weeks: 'Weeks' } }), (error: unknown) => error instanceof SheetError && error.message.startsWith('sheet.columns.weeks names the column "Weeks", which the header does not have; it has "Deliverable", "Track", "Source", "Week(s)"'))
  assert.throws(() => sheetBatch('Deliverable,deliverable\nx,y\n', { sourceId: 'invented', columns: { text: 'Deliverable' } }), /which the header has more than once/)
  assert.throws(() => sheetBatch('\n,\n', settings), /no header row/)
})
