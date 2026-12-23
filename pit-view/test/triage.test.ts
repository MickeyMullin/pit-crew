// test/triage.test.ts
// the Inbox's rules as pure functions (section 16 of DESIGN.md, The Inbox and promotion): the share of words two lines have in common, the older line a waiting line looks like a renamed copy of, which lines link by ticket key, and the title, body, and ticket key Promote offers. Every line is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RegisterLine } from '../src/intake.ts'
import { planTicketAttach, promoteBody, promoteTitle, renameCandidate, renameThreshold, similarity, ticketOffer, wordsOf } from '../src/triage.ts'

const lineOf = (number: number, over: Partial<RegisterLine> = {}): RegisterLine => ({
  number, sourceKind: 'sow', key: `invented-${number}`, text: null, owner: null, askedBy: null, due: null, status: 'open', verdict: null, evidence: null, statedVerdict: null, statedEvidence: null, sourceUrl: null,
  group: null, detail: null, weeks: null, tickets: [], prs: [], firstBatch: 1, lastBatch: 1, dismissedAt: null, dismissedWhy: null, dismissedBy: null, mergedInto: null, ...over,
})

test('two texts are compared by the share of their words in common, whatever their case and punctuation', () => {
  assert.deepEqual([...wordsOf('Route-optimizer, for DISPATCHERS!')], ['route', 'optimizer', 'for', 'dispatchers'])
  assert.equal(similarity(wordsOf('Driver scorecards'), wordsOf('driver   SCORECARDS')), 1)
  assert.equal(similarity(wordsOf('Route optimizer for dispatchers'), wordsOf('Route optimizer for dispatch staff')), 0.5)
  assert.equal(similarity(wordsOf(''), wordsOf('anything')), 0)
  assert.equal(similarity(wordsOf('alpha'), wordsOf('beta')), 0)
  assert.equal(renameThreshold, 0.5)
})

test('a waiting line is offered as a renamed copy of an older line of the same source that was left out of its batch and shares enough of its words; the closest wins', () => {
  const copy = lineOf(5, { text: 'Route optimizer for dispatch staff', firstBatch: 3, lastBatch: 3 })
  const older = lineOf(1, { text: 'Route optimizer for dispatchers', lastBatch: 2 })
  const closer = lineOf(2, { text: 'Route optimizer for the dispatch staff', lastBatch: 2 })
  assert.deepEqual(renameCandidate(copy, [copy, older]), { number: 1, text: 'Route optimizer for dispatchers', score: 0.5 })
  assert.equal(renameCandidate(copy, [copy, older, closer])?.number, 2)
  // sent in the same batch as the copy, so not renamed
  assert.equal(renameCandidate(copy, [lineOf(1, { text: older.text, lastBatch: 3 })]), null)
  // another source, dismissed, merged, or too different
  assert.equal(renameCandidate(copy, [lineOf(1, { text: older.text, sourceKind: 'meeting' })]), null)
  assert.equal(renameCandidate(copy, [lineOf(1, { text: older.text, dismissedAt: '2026-12-01T00:00:00.000Z' })]), null)
  assert.equal(renameCandidate(copy, [lineOf(1, { text: older.text, mergedInto: 9 })]), null)
  assert.equal(renameCandidate(copy, [lineOf(1, { text: 'Driver scorecards' })]), null)
  // a line with no batch is offered nothing
  assert.equal(renameCandidate({ ...copy, firstBatch: null }, [older]), null)
})

test('a line links by ticket key to the one work item carrying it, in any case; a key two items share links to neither, a dismissed line to none, and a link already there or removed by hand is not made again', () => {
  const items = [{ id: 11, ticketKey: 'INV-1' }, { id: 12, ticketKey: 'INV-2' }, { id: 13, ticketKey: 'INV-2' }, { id: 14, ticketKey: null }, { id: 15, ticketKey: 'INV-3' }]
  const lines = [
    lineOf(1, { tickets: ['inv-1', 'INV-2'] }),
    lineOf(2, { tickets: ['INV-1', 'INV-3'] }),
    lineOf(3, { tickets: ['INV-1'], dismissedAt: '2026-12-01T00:00:00.000Z' }),
    lineOf(4, { tickets: ['INV-3'] }),
  ]
  const links = [{ dispatchId: 15, kind: 'register', ref: '4' }, { dispatchId: 11, kind: 'pr', ref: '2' }]
  assert.deepEqual(planTicketAttach({ items, lines, links }), [{ dispatchId: 11, number: 1 }, { dispatchId: 11, number: 2 }, { dispatchId: 15, number: 2 }])
})

test('Promote offers the line\'s text on one line as the title, and its one ticket key when no work item has it', () => {
  assert.equal(promoteTitle(lineOf(7, { text: '  Explain\nthe invented\ttotals \u0007 ' })), 'Explain the invented totals')
  assert.equal(promoteTitle(lineOf(7, { text: '   ' })), 'Register line #7')
  const long = promoteTitle(lineOf(7, { text: 'word '.repeat(100) }))
  assert.equal([...long].length, 300)
  assert.ok(long.endsWith('…'))
  assert.equal(ticketOffer(lineOf(1, { tickets: ['inv-9'] }), []), 'INV-9')
  assert.equal(ticketOffer(lineOf(1, { tickets: ['INV-9', 'inv-9'] }), []), 'INV-9')
  assert.equal(ticketOffer(lineOf(1, { tickets: ['INV-9'] }), [{ ticketKey: 'INV-9' }]), null)
  assert.equal(ticketOffer(lineOf(1, { tickets: ['INV-9', 'INV-10'] }), []), null)
  assert.equal(ticketOffer(lineOf(1, { tickets: ['not a key'] }), []), null)
})

test('the task\'s body carries the line\'s text, its acceptance text, where it came from, and its source link, as plain text', () => {
  const body = promoteBody(lineOf(12, { sourceKind: 'meeting', text: 'Explain the <b>invented</b> totals\u0000', detail: 'Both totals match', askedBy: 'Pat Example', due: '2026-12-21', sourceUrl: 'https://notes.example.test/s#3', tickets: ['INV-12'], prs: [104] }), 'Invented standup')
  assert.equal(body, [
    'Explain the <b>invented</b> totals',
    'Acceptance: Both totals match',
    'From register line #12 (meeting: Invented standup), asked by Pat Example, due 2026-12-21.',
    'Source: https://notes.example.test/s#3',
    'Tickets: INV-12',
    'PRs: #104',
  ].join('\n\n'))
  assert.equal(promoteBody(lineOf(3), null), 'From register line #3 (sow).')
})

test('a body longer than Dispatch takes is cut in its text, acceptance text, and origin, longest first, and keeps its source link whole', () => {
  const sourceUrl = `https://notes.example.test/${'s'.repeat(1_900)}#end`
  const body = promoteBody(lineOf(7, { sourceKind: 'meeting', text: 'T'.repeat(20_000), detail: 'D'.repeat(20_000), askedBy: 'A'.repeat(20_000), due: '2026-12-21', sourceUrl, tickets: ['INV-7'] }), null)
  assert.ok(body.length <= 50_000, String(body.length))
  assert.ok(body.includes(`\n\nSource: ${sourceUrl}\n\n`))
  assert.ok(body.endsWith('\n\nTickets: INV-7'))
  const [text, acceptance, origin] = body.split('\n\n')
  // the three long parts are held to one length, each cut with an ellipsis
  assert.equal(new Set([text!.length, acceptance!.length, origin!.length]).size, 1)
  assert.ok([text, acceptance, origin].every((part) => part!.endsWith('…')))
  assert.ok(text!.startsWith('TTT') && acceptance!.startsWith('Acceptance: DDD') && origin!.startsWith('From register line #7 (meeting), asked by AAA'))
  // a short part beside long ones is left whole
  const short = promoteBody(lineOf(8, { text: 'Short invented text', detail: 'D'.repeat(30_000), askedBy: 'A'.repeat(30_000), sourceUrl }), null)
  assert.ok(short.startsWith('Short invented text\n\nAcceptance: DDD'))
  assert.ok(short.length <= 50_000 && short.length > 49_000 && short.endsWith(`Source: ${sourceUrl}`))
})
