// test/sheet.test.ts
// the statement of work as a sheet (section 16 of DESIGN.md, The statement of work): the CSV reader with quoted cells across lines, doubled quotes, CRLF, and a byte-order mark; the slug a row is keyed by; ticket keys and PR numbers pulled from free text; the sow batch made through the column mapping, the same for the same sheet; and rows matched to lines stored under an earlier key. Every deliverable, track, and key is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SheetSettings } from '../src/config.ts'
import { parseBatch, payloadShaOf } from '../src/intake.ts'
import { isEarlierKey, parseCsv, prsIn, reconcileEarlier, SheetError, sheetBatch, slugOf, ticketsIn, uniqueSlugs } from '../src/sheet.ts'
import { sheetOwners } from '../src/sheetowner.ts'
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
    { key: 'invented-sow/invented-route-planner', text: 'Invented route planner', group: 'A', detail: 'Plans load in under a second;\nevery stop has a time window', weeks: '1', status: 'Complete', evidence: 'PLN-11 done Oct 2, PLN-12 in review (#45)', tickets: ['PLN-11', 'PLN-12'], prs: [45] },
    { key: 'invented-sow/invented-depot-labels-phase-2', text: 'Invented "depot" labels, phase 2', group: 'A', detail: 'Labels print, with the yard code', weeks: '2-3', status: 'In Progress', evidence: 'PLN-21 open; see https://github.com/example/orbit/pull/46', tickets: ['PLN-21'], prs: [46] },
    { key: 'invented-sow/invented-driver-handoff', text: 'Invented driver handoff', group: 'B', detail: 'Handoff note sent', weeks: '4', status: 'No ticket', evidence: 'Waiting on the vendor.\n\nNothing filed yet', tickets: [], prs: [] },
    // the same name twice is told apart by its order; every key leads with the sheet's source id, so two sheets never share a line
    { key: 'invented-sow/invented-route-planner~2', text: 'Invented route planner', group: 'B', detail: 'The same name in the other track', weeks: '6', status: 'To Do', evidence: null, tickets: [], prs: [] },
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
  assert.deepEqual(minimal.batch, { schema: 'pit-view/intake@1', source: { kind: 'sow', id: 'invented' }, items: [{ key: 'invented/only-text', text: 'Only text' }] })
  assert.throws(() => sheetBatch(sheetCsv, { ...settings, columns: { ...settings.columns, weeks: 'Weeks' } }), (error: unknown) => error instanceof SheetError && error.message.startsWith('sheet.columns.weeks names the column "Weeks", which the header does not have; it has "Deliverable", "Track", "Source", "Week(s)"'))
  assert.throws(() => sheetBatch('Deliverable,deliverable\nx,y\n', { sourceId: 'invented', columns: { text: 'Deliverable' } }), /which the header has more than once/)
  assert.throws(() => sheetBatch('\n,\n', settings), /no header row/)
})

test('every key is unique and stays put: a repeated name adds ~2, ~3 in order, which no row\'s own slug can be, so a new row never takes or shifts another\'s key', () => {
  assert.deepEqual(uniqueSlugs(['Foo', 'Foo', 'Foo 2']), ['foo', 'foo~2', 'foo-2'])
  assert.deepEqual(uniqueSlugs(['Foo 2', 'Foo', 'Foo', 'Foo']), ['foo-2', 'foo', 'foo~2', 'foo~3'])
  assert.deepEqual(uniqueSlugs(['Foo', 'foo!', 'Foo~2', 'FOO']), ['foo', 'foo~2', 'foo-2', 'foo~3'])
  // two rows named Foo, then the sheet gains a row named Foo 2: the second Foo keeps its key, and the new row has its own
  const before = sheetBatch('Deliverable\nFoo\nFoo\n', { sourceId: 'invented', columns: { text: 'Deliverable' } }).batch.items.map((item) => item.key)
  const after = sheetBatch('Deliverable\nFoo\nFoo\nFoo 2\n', { sourceId: 'invented', columns: { text: 'Deliverable' } }).batch
  assert.deepEqual(before, ['invented/foo', 'invented/foo~2'])
  assert.deepEqual(after.items.map((item) => item.key), ['invented/foo', 'invented/foo~2', 'invented/foo-2'])
  // and the batch passes the intake's check for repeated keys
  assert.equal(parseBatch(JSON.parse(JSON.stringify(after))).items.length, 3)
})

// the plan tab as a spreadsheet downloads it: a deliverable over two weeks, one written with other punctuation, one with no detail, and detail across lines
const planCsv = [
  'Week,Track,Deliverable,Deliverable Detail,Acceptance Criteria',
  '1,A,Invented route planner,"• Load the stops',
  '• Order them by window","• Plans load in under a second"',
  '2,A,invented route PLANNER,• Tune the order,',
  '2,A,"invented  ""Depot"" labels,\nphase 2",• Print labels,• Labels scan',
  '3,B,Invented driver handoff,,',
].join('\r\n') + '\r\n'

test('the plan tab\'s detail and full acceptance text become the detail of the sheet\'s rows of the same name, its weeks in order; a name that does not match leaves the row\'s own detail', () => {
  const plan = { columns: { text: 'Deliverable', detail: ['Deliverable Detail', 'Acceptance Criteria'] } }
  const { batch, plan: counts } = sheetBatch(sheetCsv, { ...settings, plan }, planCsv)
  const detail = new Map(batch.items.map((item) => [item.key, item.detail]))
  // both rows named Invented route planner take it, the second track's included
  const planned = 'Deliverable Detail\n• Load the stops\n• Order them by window\n\nAcceptance Criteria\n• Plans load in under a second\n\nDeliverable Detail\n• Tune the order'
  assert.equal(detail.get('invented-sow/invented-route-planner'), planned)
  assert.equal(detail.get('invented-sow/invented-route-planner~2'), planned)
  // a name written in another case or with other spacing is the same name
  assert.equal(detail.get('invented-sow/invented-depot-labels-phase-2'), 'Deliverable Detail\n• Print labels\n\nAcceptance Criteria\n• Labels scan')
  // a plan row with no text in its detail columns gives nothing, so the row keeps its own
  assert.equal(detail.get('invented-sow/invented-driver-handoff'), 'Handoff note sent')
  assert.deepEqual(counts, { deliverables: 2, matched: 2 })
  // one detail column is taken as it is, with no heading
  const single = sheetBatch(sheetCsv, { ...settings, plan: { columns: { text: 'Deliverable', detail: ['Acceptance Criteria'] } } }, planCsv)
  assert.equal(single.batch.items[1]?.detail, '• Labels scan')
  // the same files make the same batch
  assert.equal(payloadShaOf(sheetBatch(sheetCsv, { ...settings, plan }, planCsv).batch), payloadShaOf(batch))
  assert.throws(() => sheetBatch(sheetCsv, { ...settings, plan: { columns: { text: 'Name', detail: ['Acceptance Criteria'] } } }, planCsv), (error: unknown) => error instanceof SheetError && error.message.startsWith('sheet.plan.columns.text names the column "Name", which the header of the plan file does not have'))
  assert.throws(() => sheetBatch(sheetCsv, settings, planCsv), /has no plan mapping/)
})

test('two deliverables whose names differ only in punctuation are two names, though their slugs are one: each takes its own plan detail, and one the plan does not name keeps its own', () => {
  const both = { sourceId: 'invented-sow', columns: { text: 'Deliverable', detail: 'Acceptance' }, plan: { columns: { text: 'Deliverable', detail: ['Detail'] } } }
  const made = sheetBatch('Deliverable,Acceptance\nAPI: setup,own one\nAPI setup,own two\nAPI (setup),own three\n', both, 'Deliverable,Detail\nAPI setup,planned two\napi:  Setup,planned one\n')
  assert.deepEqual(made.batch.items.map((item) => item.detail), ['planned one', 'planned two', 'own three'])
  assert.deepEqual(made.plan, { deliverables: 2, matched: 2 })
  const none = sheetBatch('Deliverable,Acceptance\nAPI: setup,own one\n', both, 'Deliverable,Detail\nAPI setup,planned two\n')
  assert.deepEqual([none.batch.items[0]?.detail, none.plan], ['own one', { deliverables: 1, matched: 0 }])
})

test('rows whose names share a slug take the lines of their very names first, whatever order the sheet has them in now', () => {
  const lines = [{ number: 1, key: 'api-setup', text: 'API: setup', mergedInto: null }, { number: 2, key: 'api-setup-2', text: 'API setup', mergedInto: null }]
  const numbersOf = (rows: string[]): (number | undefined)[] => {
    const { batch } = sheetBatch(`Deliverable\n${rows.join('\n')}\n`, { sourceId: 'invented-sow', columns: { text: 'Deliverable' } })
    reconcileEarlier(batch, lines, new Map(), sheetOwners([], new Map()))
    return batch.items.map((item) => item.number)
  }
  assert.deepEqual(numbersOf(['API setup', 'API: setup']), [2, 1])
  // one whose punctuation was changed since still finds the line left over
  assert.deepEqual(numbersOf(['API (setup)', 'API: setup']), [2, 1])
})

test('a key is an earlier form of a row\'s when it is the bare slug, the slug with -2 for a repeated name, or either after sow/, and never one that leads with a source id', () => {
  for (const key of ['foo', 'foo-2', 'foo-13', 'sow/foo', 'sow/foo-3']) assert.equal(isEarlierKey(key, 'foo'), true, key)
  for (const key of ['invented-sow/foo', 'foo~2', 'foo-bar', 'foo-', 'foo-2a', 'sow/foo-bar', 'food', 'sow/sow/foo']) assert.equal(isEarlierKey(key, 'foo'), false, key)
})

test('a batch made by hand cut a long slug at 60 characters, so that key is an earlier form of the whole slug, and its line is updated in place; a bare key cut there, or one cut elsewhere, is not', () => {
  const name = 'Invented depot labels with every route and driver printed on both sides'
  const slug = slugOf(name)
  const cut = slug.slice(0, 60)
  assert.ok(slug.length > 60)
  for (const key of [`sow/${cut}`, `sow/${cut}-2`, `sow/${slug}`]) assert.equal(isEarlierKey(key, slug), true, key)
  for (const key of [cut, `sow/${slug.slice(0, 50)}`, `sow/${cut}x`]) assert.equal(isEarlierKey(key, slug), false, key)
  // a cut that falls on a hyphen, kept or dropped
  const hyphen = `${'a'.repeat(59)}-tail`
  for (const key of [`sow/${'a'.repeat(59)}-`, `sow/${'a'.repeat(59)}`]) assert.equal(isEarlierKey(key, hyphen), true, key)
  const { batch } = sheetBatch(`Deliverable\n${name}\n`, { sourceId: 'invented-sow', columns: { text: 'Deliverable' } })
  assert.equal(reconcileEarlier(batch, [{ number: 6, key: `sow/${cut}`, text: name, mergedInto: null }], new Map(), sheetOwners([], new Map())), 1)
  assert.deepEqual(batch.items.map((item) => [item.key, item.number]), [[`invented-sow/${slug}`, 6]])
})

test('a row whose key is not on file is sent with the number of the line of its name stored under an earlier key, the nth row of a name taking the nth such line, and a merged copy, a line of this form, or a key on file is never matched', () => {
  const { batch } = sheetBatch('Deliverable,Status\nFoo,first\nBar,new\nFoo,second\nFoo,third\nBaz,kept\nQux,known\n', { sourceId: 'invented-sow', columns: { text: 'Deliverable', status: 'Status' } })
  const lines = [
    { number: 9, key: 'foo-2', text: 'Foo', mergedInto: null },
    { number: 4, key: 'foo', text: 'Foo', mergedInto: null },
    { number: 7, key: 'sow/foo-3', text: 'Foo', mergedInto: 2 },
    { number: 5, key: 'baz', text: 'Baz', mergedInto: null },
    { number: 6, key: 'invented-sow/baz', text: 'Baz', mergedInto: null },
    { number: 8, key: 'qux', text: 'Qux', mergedInto: null },
    { number: 3, key: 'sow/bar', text: 'Bar renamed', mergedInto: null },
    { number: 1, key: 'invented-other-sow/foo', text: 'Foo', mergedInto: null },
  ]
  const nobody = sheetOwners([], new Map())
  const matched = reconcileEarlier(batch, lines, new Map([['invented-sow/baz', 6], ['invented-sow/qux', 10]]), nobody)
  assert.equal(matched, 2)
  assert.deepEqual(batch.items.map((item) => [item.key, item.number]), [
    ['invented-sow/foo', 4],
    ['invented-sow/bar', undefined],
    ['invented-sow/foo~2', 9],
    ['invented-sow/foo~3', undefined],
    ['invented-sow/baz', undefined],
    ['invented-sow/qux', undefined],
  ])
  // the batch is still one the intake accepts, the numbers riding on the items
  assert.deepEqual(parseBatch(JSON.parse(JSON.stringify(batch))).items.map((item) => item.number), [4, null, 9, null, null, null])
  // nothing stored: nothing matched and nothing changed
  const fresh = sheetBatch('Deliverable\nFoo\n', { sourceId: 'invented-sow', columns: { text: 'Deliverable' } }).batch
  assert.equal(reconcileEarlier(fresh, [], new Map(), nobody), 0)
  assert.deepEqual(fresh.items, [{ key: 'invented-sow/foo', text: 'Foo' }])
})

test('a line belongs to the first sheet whose batch named it by a key of that sheet, through merges, and only that sheet may match it again', () => {
  const owners = sheetOwners([
    { sourceId: 'invented-hand', named: [['foo', 1], ['foo-2', 2], ['bar', 3]] },
    { sourceId: 'sheet-a', named: [['sheet-a/foo', 1], ['sheet-a/baz', 4]] },
    // a batch from before ownership was kept, which shared line 1
    { sourceId: 'sheet-b', named: [['sheet-b/foo', 1]] },
    { sourceId: 'sheet-b', named: [['sheet-b/bar', 3]] },
  ], new Map([[4, 2]]))
  assert.deepEqual([1, 2, 3, 5].map((number) => [...owners.ownersOf(number)]), [['sheet-a'], ['sheet-a'], ['sheet-b'], []])
  assert.deepEqual(['sheet-a/foo', 'sheet-a/baz', 'sheet-b/foo', 'sheet-b/bar', 'foo'].map(owners.lineOf), [1, 2, undefined, 3, undefined])
  const lines = [{ number: 1, key: 'foo', text: 'Foo', mergedInto: null }, { number: 5, key: 'foo-3', text: 'Foo', mergedInto: null }]
  const numbersFor = (id: string): (number | undefined)[] => {
    const { batch } = sheetBatch('Deliverable\nFoo\nFoo\n', { sourceId: id, columns: { text: 'Deliverable' } })
    reconcileEarlier(batch, lines, new Map(), owners)
    return batch.items.map((item) => item.number)
  }
  // its own line first, then one nobody has taken; another sheet gets only the latter
  assert.deepEqual([numbersFor('sheet-a'), numbersFor('sheet-b'), numbersFor('sheet-c')], [[1, 5], [5, undefined], [5, undefined]])
})

test('a batch made by hand under the source id sow keys its rows sow/ too, and does not take the lines it made; a sheet named sow takes a line it names under a new key', () => {
  const owners = sheetOwners([{ sourceId: 'sow', named: [['sow/foo', 1], ['bar', 2]] }, { sourceId: 'sow', named: [['sow/foo', 1], ['sow/bar', 2]] }], new Map())
  assert.deepEqual([1, 2].map((number) => [...owners.ownersOf(number)]), [[], ['sow']])
})
