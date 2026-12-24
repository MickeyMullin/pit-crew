// test/plans.test.ts
// the Plans tab's data, pure (section 16 of DESIGN.md, The Plans tab): a line belongs to the document of the newest batch of its own kind that sent it, in the newest batch's order, with the work items behind it through active links only; a line with none is marked, a dismissed one is not, and none is marked while the work items are unknown; ticket keys carry their address in Jira, in the Tickets column and inside the stated text; the statement of work leads; and the milestone view follows the parent chain through the read copy. Every line, task, and key is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RegisterLine } from '../src/intake.ts'
import { planDocuments, planMilestones, planOfItem, plansNote, plansOf, textLinks } from '../src/plans.ts'
import type { PlanBatch } from '../src/plans.ts'
import type { LinkView, WorkItemView } from '../src/work.ts'

const lineOf = (number: number, over: Partial<RegisterLine> = {}): RegisterLine => ({
  number, sourceKind: 'sow', key: `invented-${number}`, text: `Invented line ${number}`, owner: null, askedBy: null, due: null, status: 'To Do', verdict: null, evidence: null, statedVerdict: null, statedEvidence: null, sourceUrl: null,
  group: 'A', detail: null, weeks: null, tickets: [], prs: [], firstBatch: 1, lastBatch: 1, dismissedAt: null, dismissedWhy: null, dismissedBy: null, mergedInto: null, ...over,
})

const link = (ref: number, over: Partial<LinkView> = {}): LinkView => ({ id: ref, kind: 'register', ref: String(ref), origin: 'auto', actor: 'pit-view', createdAt: null, removedAt: null, ...over })

const itemOf = (id: number, over: Partial<WorkItemView> = {}): WorkItemView => ({
  id, title: `Invented item ${id}`, ticketKey: null, status: 'open', kind: 'work', parentId: null, ready: true, blockers: [],
  stage: 'ready', stageLabel: 'Ready to start', lane: 'readyToStart', reason: '', action: { kind: 'open' }, ticketStatus: null, prs: [], links: [], updatedAt: null, fetchedAt: null, ...over,
})

const batch = (id: number, over: Partial<PlanBatch> = {}): PlanBatch => ({ id, sourceKind: 'sow', sourceId: 'invented-sow', title: 'Invented sheet', url: null, receivedAt: '2026-12-16T10:00:00.000Z', sent: null, ...over })

test('a document lists its lines in the newest batch\'s order, then the ones it no longer names; each line carries the work items behind it, and a line with none is marked', () => {
  const lines = [lineOf(1), lineOf(2, { group: 'B' }), lineOf(3, { lastBatch: 1 }), lineOf(4, { firstBatch: 3, lastBatch: 3 }), lineOf(5, { dismissedAt: '2026-12-16T11:00:00.000Z', dismissedWhy: 'invented: not ours' })]
  const batches = [batch(1), batch(2, { sourceKind: 'meeting', sourceId: 'standup', title: 'Invented standup' }), batch(3, { sent: [4, 2, 1, 5] })]
  const items = [
    itemOf(11, { links: [link(1)], stage: 'building', stageLabel: 'Building' }),
    itemOf(12, { links: [link(1), link(4)], stage: 'done', stageLabel: 'Done', status: 'done' }),
    // a link detached by hand does not count, and neither does a milestone's own link
    itemOf(13, { links: [link(2, { removedAt: '2026-12-16T09:00:00.000Z' })] }),
    itemOf(14, { kind: 'milestone', links: [link(2)] }),
  ]
  const [doc, ...rest] = planDocuments({ lines, batches, items })
  // the meeting batch brought no line, so it is no document here
  assert.equal(rest.length, 0)
  assert.deepEqual([doc?.batch, doc?.imports, doc?.title], [3, 2, 'Invented sheet'])
  assert.deepEqual(doc?.rows.map((row) => [row.number, row.current, row.coverage, row.items.map((item) => [item.id, item.stage])]), [
    [4, true, 'covered', [[12, 'done']]],
    [2, true, 'uncovered', []],
    [1, true, 'covered', [[11, 'building'], [12, 'done']]],
    [5, true, 'dismissed', []],
    [3, false, 'uncovered', []],
  ])
  assert.deepEqual(doc?.groups, [{ name: 'A', rows: 4, uncovered: 1 }, { name: 'B', rows: 1, uncovered: 1 }])
  assert.deepEqual(doc?.counts, { rows: 5, covered: 2, uncovered: 2, dismissed: 1 })
  assert.equal(doc?.rows[3]?.dismissedWhy, 'invented: not ours')
  // with the work items unknown, nothing is marked either way
  assert.deepEqual(planDocuments({ lines, batches, items: null })[0]?.rows.map((row) => row.coverage), ['unknown', 'unknown', 'unknown', 'dismissed', 'unknown'])
})

test('the statement of work leads, then the other documents newest first; a merged copy is shown only as the line it was merged into, in its place', () => {
  const lines = [
    lineOf(1, { sourceKind: 'meeting', firstBatch: 1, lastBatch: 1, group: null }),
    lineOf(2, { firstBatch: 2, lastBatch: 2 }),
    lineOf(3, { sourceKind: 'meeting', firstBatch: 3, lastBatch: 3, group: null }),
    lineOf(4, { firstBatch: 2, lastBatch: 4 }),
    lineOf(5, { firstBatch: 4, lastBatch: 4, mergedInto: 4, dismissedAt: '2026-12-16T12:00:00.000Z' }),
  ]
  const batches = [
    batch(1, { sourceKind: 'meeting', sourceId: 'standup-15', sent: [1] }),
    batch(2, { sent: [2, 4] }),
    batch(3, { sourceKind: 'meeting', sourceId: 'standup-16', sent: [3] }),
    batch(4, { sent: [5, 2] }),
  ]
  const docs = planDocuments({ lines, batches, items: [] })
  assert.deepEqual(docs.map((doc) => [doc.sourceKind, doc.sourceId, doc.rows.map((row) => [row.number, row.current])]), [
    ['sow', 'invented-sow', [[4, true], [2, true]]],
    ['meeting', 'standup-16', [[3, true]]],
    ['meeting', 'standup-15', [[1, true]]],
  ])
  assert.deepEqual(docs[1]?.groups, [{ name: null, rows: 1, uncovered: 1 }])
})

test('a research batch that sets a line\'s verdict and evidence neither moves the line to another document nor changes what its source stated, and a merged copy\'s batch counts for the older line', () => {
  const found = { verdict: 'Done', evidence: 'Invented finding', lastBatch: 4 }
  const lines = [
    // first sent by an earlier sheet, taken over by the newest one, and then researched, so its last batch is no longer its source's
    lineOf(1, { ...found, statedEvidence: 'PLN-11 done' }),
    // its source states no evidence, so none is shown for it, and never research's
    lineOf(2, found),
    // the newer sheet names it only through its renamed copy, line 4
    lineOf(3, { ...found, statedEvidence: 'PLN-13 open' }),
    lineOf(4, { firstBatch: 2, lastBatch: 4, mergedInto: 3, dismissedAt: '2026-12-16T12:00:00.000Z' }),
    // a line research itself sent has research for its source
    lineOf(5, { ...found, sourceKind: 'research', firstBatch: 4 }),
  ]
  const batches = [
    batch(1, { sourceId: 'invented-hand-sow', sent: [1, 2, 3] }),
    batch(2, { sent: [1, 2, 4] }),
    batch(4, { sourceKind: 'research', sourceId: 'invented-research', sent: [1, 2, 3, 4, 5] }),
  ]
  const docs = planDocuments({ lines, batches, items: [] })
  assert.deepEqual(docs.map((doc) => [doc.sourceId, doc.rows.map((row) => [row.number, row.current, row.stated.evidence])]), [
    ['invented-sow', [[1, true, 'PLN-11 done'], [2, true, null], [3, true, 'PLN-13 open']]],
    ['invented-research', [[5, true, 'Invented finding']]],
  ])
})

test('the milestone view groups items under their nearest milestone with the programs above it, through work tasks between, and a parent outside the read copy or none after them', () => {
  const items = [
    itemOf(1, { kind: 'program', title: 'Invented program' }),
    itemOf(2, { kind: 'milestone', title: 'Invented phase', parentId: 1 }),
    itemOf(3, { parentId: 2, stage: 'done', stageLabel: 'Done', links: [link(7), link(9)] }),
    itemOf(4, { parentId: 3 }),
    itemOf(5, { parentId: 2 }),
    itemOf(6, { parentId: 900 }),
    itemOf(7),
    itemOf(8, { kind: 'milestone', title: 'Invented empty phase' }),
    // a parent chain that loops ends without a milestone
    itemOf(20, { parentId: 21 }),
    itemOf(21, { parentId: 20 }),
  ]
  const lines = [lineOf(7, { sourceKind: 'meeting', text: 'Invented ask' }), lineOf(9, { mergedInto: 7 })]
  const groups = planMilestones({ lines, items })
  assert.deepEqual(groups.map((group) => [group.id, group.title, group.kind, group.path, group.items.map((item) => item.id)]), [
    [2, 'Invented phase', 'milestone', ['Invented program'], [4, 5, 3]],
    [900, null, null, [], [6]],
    [null, null, null, [], [7, 20, 21]],
  ])
  assert.deepEqual(groups[0]?.items.find((item) => item.id === 3)?.sources, [{ number: 7, sourceKind: 'meeting', text: 'Invented ask' }])
  assert.deepEqual(planMilestones({ lines, items: null }), [])
})

test('the answer says why the rows cannot be marked: work items off, or not read yet', () => {
  assert.match(plansNote('off', false) ?? '', /^Work items are off/)
  assert.match(plansNote('unread', false) ?? '', /^Dispatch has not been read/)
  assert.equal(plansNote('ok', true), null)
  const answer = plansOf({ lines: [], batches: [], items: null, work: 'off', ownGroup: 'A' })
  assert.deepEqual([answer.documents, answer.milestones, answer.ownGroup], [[], [], 'A'])
})

const site = 'https://example.atlassian.net/jira/browse'
const linkOf = (key: string): string => `${site}/${key}`
// the pieces of a text its links cover, with where each leads
const linked = (text: string | null, links: readonly { at: number, length: number, url: string }[]): string[][] => links.map((one) => [(text ?? '').slice(one.at, one.at + one.length), one.url])

test('a key in a stated text is found by the sheet\'s ticket pattern, or as one of the line\'s own keys in any case, each time it stands and only as a whole key', () => {
  const text = 'ABC-12 done, abc-12 again (ABC-123), phase-2, and XABC-12'
  assert.deepEqual(linked(text, textLinks(text, ['ABC-12'], linkOf)), [['ABC-12', `${site}/ABC-12`], ['abc-12', `${site}/ABC-12`], ['ABC-123', `${site}/ABC-123`], ['XABC-12', `${site}/XABC-12`]])
  // the sheet's own pattern replaces the default, and the line's keys still count beside it
  assert.deepEqual(linked(text, textLinks(text, ['ABC-12'], linkOf, 'ABC-\\d{3}')), [['ABC-12', `${site}/ABC-12`], ['abc-12', `${site}/ABC-12`], ['ABC-123', `${site}/ABC-123`]])
  // a pattern that takes the space around a key links the key alone
  assert.deepEqual(linked('see ABC-12 now', textLinks('see ABC-12 now', [], linkOf, '\\s[A-Z]+-\\d+\\s')), [['ABC-12', `${site}/ABC-12`]])
  // where a match and one of the line's own keys overlap, or two of its keys do, the longer is linked, whichever is found first
  const long = 'ABC-12-34, abc-12-34, and ABC-12'
  const whole = [['ABC-12-34', `${site}/ABC-12-34`], ['abc-12-34', `${site}/ABC-12-34`], ['ABC-12', `${site}/ABC-12`]]
  for (const keys of [['ABC-12-34'], ['ABC-12', 'ABC-12-34'], ['ABC-12-34', 'ABC-12']]) assert.deepEqual(linked(long, textLinks(long, keys, linkOf)), whole)
  assert.deepEqual(linked('ABC-12-34', textLinks('ABC-12-34', ['ABC-12'], linkOf, '[A-Z]+-\\d+-\\d+')), [['ABC-12-34', `${site}/ABC-12-34`]])
  // a key is text, never a pattern of its own
  assert.deepEqual(textLinks('ABCx12', ['ABC.12'], linkOf), [])
  assert.deepEqual(textLinks(null, ['ABC-12'], linkOf), [])
  assert.deepEqual(textLinks(text, ['ABC-12'], () => null), [])
})

test('each line carries the addresses of its ticket keys and of the keys inside its stated status and evidence, and none with no site', () => {
  const evidence = 'ABC-12 done Oct 2\nthen ABC-34'
  const lines = [lineOf(1, { tickets: ['ABC-12'], status: 'Blocked by ABC-56', statedEvidence: evidence }), lineOf(2, { status: null })]
  const input = { lines, batches: [batch(1)], items: [] }
  const rows = planDocuments({ ...input, linkOf })[0]!.rows
  assert.deepEqual(rows[0]!.links.tickets, { 'ABC-12': `${site}/ABC-12` })
  assert.deepEqual(linked(rows[0]!.stated.status, rows[0]!.links.status), [['ABC-56', `${site}/ABC-56`]])
  assert.deepEqual(linked(rows[0]!.stated.evidence, rows[0]!.links.evidence), [['ABC-12', `${site}/ABC-12`], ['ABC-34', `${site}/ABC-34`]])
  assert.deepEqual(rows[0]!.stated, { status: 'Blocked by ABC-56', evidence })
  assert.deepEqual(rows[1]!.links, { tickets: {}, status: [], evidence: [] })
  assert.deepEqual(planDocuments(input)[0]!.rows[0]!.links, { tickets: {}, status: [], evidence: [] })
})

test('one item as it relates to the plans: each line it carries with its document, the milestone it sits under, and its stage; a milestone\'s own line counts, and an item with no line has none', () => {
  const lines = [lineOf(1, { detail: 'Invented acceptance', weeks: '2-3', tickets: ['PLN-1'], prs: [41], status: 'Invented status', statedEvidence: 'Invented evidence', verdict: 'Done', evidence: 'Invented finding' }), lineOf(2, { sourceKind: 'meeting', firstBatch: 2, lastBatch: 2, group: null })]
  const batches = [batch(1), batch(2, { sourceKind: 'meeting', sourceId: 'standup', title: 'Invented standup', url: 'https://example.test/standup' })]
  const items = [
    itemOf(10, { kind: 'milestone', title: 'Invented phase one', links: [link(2)] }),
    itemOf(11, { parentId: 10, links: [link(1), link(2)], stage: 'building', stageLabel: 'Building', ticketKey: 'PLN-1', ticketUrl: 'https://example.test/browse/PLN-1' }),
    itemOf(12, {}),
  ]
  const documents = planDocuments({ lines, batches, items })
  const milestones = planMilestones({ lines, items })
  const one = planOfItem(items[1]!, documents, milestones)
  assert.deepEqual([one.id, one.title, one.stage, one.stageLabel, one.ticketKey, one.ticketUrl], [11, 'Invented item 11', 'building', 'Building', 'PLN-1', 'https://example.test/browse/PLN-1'])
  assert.deepEqual(one.milestone, { id: 10, title: 'Invented phase one', kind: 'milestone', path: [] })
  assert.deepEqual(one.lines.map((line) => [line.number, line.text, line.detail, line.weeks, line.tickets, line.prs, line.stated, line.document.title, line.document.sourceKind]), [
    [1, 'Invented line 1', 'Invented acceptance', '2-3', ['PLN-1'], [41], { status: 'Invented status', evidence: 'Invented evidence' }, 'Invented sheet', 'sow'],
    [2, 'Invented line 2', null, null, [], [], { status: 'To Do', evidence: null }, 'Invented standup', 'meeting'],
  ])
  assert.equal(one.lines[1]!.document.url, 'https://example.test/standup')
  // a milestone is under no milestone, and its own line is still shown
  const holder = planOfItem(items[0]!, documents, milestones)
  assert.deepEqual([holder.milestone, holder.lines.map((line) => line.number)], [null, [2]])
  const bare = planOfItem(items[2]!, documents, milestones)
  assert.deepEqual([bare.milestone, bare.lines, bare.ticketUrl], [null, [], null])
})
