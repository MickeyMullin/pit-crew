// test/ui-plans.test.ts
// the Plans tab on the fake document (section 16 of DESIGN.md, The Plans tab): the statement of work opens on the owner's group with the rest one click away, each row shows the work items behind it with their stages and what the sheet states beside them, a row with nothing behind it is marked, a link out is made only through the URL check, a ticket key links to Jira in the Tickets column and inside the stated text, and the milestone view lists the items under each milestone. Every deliverable, key, and link is invented, and this is the fake document, not a browser
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PlanDocument, PlanRow, PlansAnswer } from '../src/plans.ts'
import { navTabs } from '../public/nav.ts'
import { allGroups, chosenGroup, coverageText, documentKey, groupValue, plansPage, plansRoute, shownRows } from '../public/plansview.ts'
import type { PlansFilter } from '../public/plansview.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const now = Date.parse('2026-12-16T12:00:00.000Z')

const row = (number: number, over: Partial<PlanRow> = {}): PlanRow => ({
  number, key: `invented-${number}`, text: `Invented deliverable ${number}`, group: 'A', detail: null, weeks: null, tickets: [], prs: [], sourceUrl: null,
  stated: { status: 'To Do', evidence: null }, items: [], coverage: 'uncovered', dismissedWhy: null, current: true, links: { tickets: {}, status: [], evidence: [] }, ...over,
})

const sow: PlanDocument = {
  sourceKind: 'sow', sourceId: 'invented-sow', title: 'Invented statement of work', url: 'javascript:alert(1)', batch: 2, receivedAt: '2026-12-16T09:00:00.000Z', imports: 2,
  groups: [{ name: 'A', rows: 3, uncovered: 1 }, { name: 'B', rows: 1, uncovered: 1 }],
  rows: [
    row(1, { weeks: '1', tickets: ['PLN-11', 'PLN-12'], prs: [45], detail: '<i>Invented</i> acceptance', coverage: 'covered', stated: { status: 'Complete', evidence: 'PLN-11 done Oct 2' }, items: [
      { id: 1003, title: 'Invented planner build', ticketKey: 'PLN-11', stage: 'building', stageLabel: 'Building' },
      { id: 1004, title: 'Invented planner review', ticketKey: 'PLN-12', stage: 'done', stageLabel: 'Done' },
    ] }),
    row(2, { weeks: '2', stated: { status: 'No ticket', evidence: null } }),
    row(4, { group: 'B', weeks: '4' }),
    row(3, { weeks: '3', current: false, coverage: 'dismissed', dismissedWhy: 'invented: dropped' }),
  ],
  counts: { rows: 4, covered: 1, uncovered: 2, dismissed: 1 },
}

const meeting: PlanDocument = {
  sourceKind: 'meeting', sourceId: 'standup-16', title: null, url: 'https://notes.example.test/standup', batch: 3, receivedAt: '2026-12-16T11:00:00.000Z', imports: 1,
  groups: [{ name: null, rows: 1, uncovered: 0 }],
  rows: [row(9, { group: null, coverage: 'covered', stated: { status: 'open', evidence: null }, items: [{ id: 1005, title: 'Invented labels', ticketKey: null, stage: 'ready', stageLabel: 'Ready to start' }] })],
  counts: { rows: 1, covered: 1, uncovered: 0, dismissed: 0 },
}

const answer: PlansAnswer = {
  work: 'ok', note: null, ownGroup: 'a', documents: [sow, meeting],
  milestones: [
    { id: 1002, title: 'Invented phase one', kind: 'milestone', path: ['Invented program'], items: [{ id: 1003, title: 'Invented planner build', ticketKey: 'PLN-11', stage: 'building', stageLabel: 'Building', status: 'open', sources: [{ number: 1, sourceKind: 'sow', text: 'Invented deliverable 1' }] }] },
    { id: null, title: null, kind: null, path: [], items: [{ id: 1005, title: 'Invented labels', ticketKey: null, stage: 'ready', stageLabel: 'Ready to start', status: 'open', sources: [] }] },
  ],
}

const lineNumbers = (section: FakeElement): (string | null)[] => section.querySelectorAll('tr[data-line]').map((tr) => tr.getAttribute('data-line'))

test('the statement of work opens on the owner\'s group, matched in any case, with every other group and All one click away; a choice made on the page wins', () => {
  assert.equal(plansRoute, '/api/plans')
  assert.ok(navTabs.some((tab) => tab.key === 'plans' && tab.path === 'plans'))
  const filter: PlansFilter = { view: 'sources', groups: {} }
  assert.equal(chosenGroup(sow, filter, 'a'), groupValue('A'))
  assert.deepEqual(shownRows(sow, chosenGroup(sow, filter, 'a')).map((one) => one.number), [1, 2, 3])
  // no owner's group, or one the document lacks: every row
  assert.equal(chosenGroup(sow, filter, null), allGroups)
  assert.equal(chosenGroup(sow, filter, 'Z'), allGroups)
  assert.equal(chosenGroup(sow, { view: 'sources', groups: { [documentKey(sow)]: groupValue('B') } }, 'a'), groupValue('B'))
  // a choice for a group the document no longer has falls back
  assert.equal(chosenGroup(sow, { view: 'sources', groups: { [documentKey(sow)]: groupValue('Gone') } }, 'a'), groupValue('A'))
  assert.equal(coverageText([row(1)], true), '1 of 1 line has nothing behind it')
  assert.equal(coverageText([row(1, { coverage: 'covered' })], true), '1 line, each with a work item or dismissed')
})

test('each row shows its work items with their stages, what the sheet states beside them, and a mark when nothing is behind it; the rows the sheet no longer has stand apart; nothing on the tab writes', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    root.append(...plansPage(answer, { view: 'sources', groups: {} }, now) as unknown as FakeElement[])
    assert.equal(root.querySelector('h1')!.textContent, 'Plans')
    const docs = root.querySelectorAll('section[data-doc]')
    assert.deepEqual(docs.map((doc) => doc.getAttribute('data-doc')), ['sow:invented-sow', 'meeting:standup-16'])
    const sheet = docs[0]!
    // the owner's group is pressed, and the others and All are there
    assert.deepEqual(sheet.querySelectorAll('[data-plans-group]').map((button) => [button.getAttribute('data-plans-group'), button.textContent, button.getAttribute('aria-pressed')]), [['g:A', 'A (yours) 3', 'true'], ['g:B', 'B 1', 'false'], ['all', 'All 4', 'false']])
    const tables = sheet.querySelectorAll('table')
    assert.equal(tables.length, 2)
    assert.deepEqual(lineNumbers(tables[0]!), ['1', '2'])
    assert.deepEqual(tables[0]!.querySelectorAll('th').map((th) => th.textContent), ['Line', 'Deliverable', 'Weeks', 'Tickets', 'Work items', 'Stated in the sheet'])
    assert.match(sheet.textContent, /No longer in the sheet 1/)
    assert.deepEqual(lineNumbers(tables[1]!), ['3'])
    assert.match(tables[1]!.textContent, /Dismissed in the Inbox: invented: dropped/)
    assert.equal(sheet.querySelector('[data-plans-coverage]')!.textContent, '1 of 2 lines has nothing behind it.')
    const [several, none] = tables[0]!.querySelectorAll('tr[data-line]')
    // a row with several work items shows each with its stage, each linking to its page
    assert.deepEqual(several!.querySelectorAll('[data-work]').map((item) => [item.getAttribute('data-work'), item.querySelector('a')!.getAttribute('href'), item.querySelector('[data-stage]')!.getAttribute('data-stage'), item.querySelector('[data-stage]')!.textContent]), [['1003', '/work/1003', 'building', 'Building'], ['1004', '/work/1004', 'done', 'Done']])
    assert.deepEqual(several!.querySelectorAll('[data-ticket]').map((chip) => chip.textContent), ['PLN-11', 'PLN-12'])
    assert.deepEqual(several!.querySelectorAll('[data-pr]').map((chip) => chip.textContent), ['#45'])
    assert.match(several!.querySelector('.plans-stated')!.textContent, /^CompletePLN-11 done Oct 2$/)
    // markup in a cell is text
    assert.match(several!.textContent, /<i>Invented<\/i> acceptance/)
    // a row with nothing behind it is marked as such
    assert.equal(none!.getAttribute('class'), 'plans-row-uncovered')
    assert.equal(none!.querySelector('[data-coverage]')!.textContent, 'Nothing behind it')
    assert.match(none!.textContent, /No ticket/)
    // a javascript: address is shown as text; an http one links out in a new tab
    assert.equal(sheet.querySelector('h2')!.querySelectorAll('a').length, 0)
    const meetingLink = docs[1]!.querySelector('h2 a')!
    assert.deepEqual([meetingLink.getAttribute('href'), meetingLink.getAttribute('target'), meetingLink.textContent], ['https://notes.example.test/standup', '_blank', 'standup-16'])
    assert.deepEqual(docs[1]!.querySelectorAll('[data-plans-group]'), [])
    assert.deepEqual(docs[1]!.querySelectorAll('th').map((th) => th.textContent), ['Line', 'Text', 'Tickets', 'Work items', 'Stated in the source'])
    // the controls only choose what is shown
    assert.equal(root.querySelectorAll('form').length, 0)
    assert.equal(root.querySelectorAll('input').length, 0)
    assert.ok(root.querySelectorAll('button').every((button) => button.getAttribute('data-plans-group') !== null || button.getAttribute('data-plans-view') !== null))

    // All shows every row of the sheet
    const all = browser.document.createElement('main')
    all.append(...plansPage(answer, { view: 'sources', groups: { [documentKey(sow)]: allGroups } }, now) as unknown as FakeElement[])
    assert.deepEqual(lineNumbers(all.querySelectorAll('section[data-doc]')[0]!.querySelectorAll('table')[0]!), ['1', '2', '4'])
  } finally {
    browser.restore()
  }
})

test('the milestone view lists the items under each milestone with its programs, their stages, and the lines behind them; the note and an empty tab say why', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    root.append(...plansPage(answer, { view: 'milestones', groups: {} }, now) as unknown as FakeElement[])
    assert.deepEqual(root.querySelectorAll('[data-plans-view]').map((button) => [button.getAttribute('data-plans-view'), button.getAttribute('aria-pressed')]), [['sources', 'false'], ['milestones', 'true']])
    const groups = root.querySelectorAll('section[data-milestone]')
    assert.deepEqual(groups.map((group) => group.querySelector('h2')!.textContent), ['Invented program › Invented phase one milestone 1', 'Not under a milestone  1'])
    assert.match(groups[0]!.querySelector('tr[data-work]')!.textContent, /#1003 Invented planner buildPLN-11Building#1 Invented deliverable 1 \(statement of work\)/)
    const empty = browser.document.createElement('main')
    empty.append(...plansPage({ ...answer, work: 'off', note: 'Work items are off, so no row can say what is behind it.', documents: [], milestones: [] }, { view: 'sources', groups: {} }, now) as unknown as FakeElement[])
    assert.equal(empty.querySelector('.work-note')!.textContent, 'Work items are off, so no row can say what is behind it.')
    assert.match(empty.textContent, /No source document has arrived yet\. pnpm intake:sheet <file\.csv> brings the statement of work/)
  } finally {
    browser.restore()
  }
})

test('a ticket key links to Jira in a new tab, in the Tickets column and inside the stated text, whose other words stay as written; a key with no address, or one the URL check refuses, stays plain', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const url = 'https://example.atlassian.net/jira/browse/ABC-12'
    const evidence = '<b>ABC-12</b> done,\nABC-12 and ABC-34'
    const linkedRow = row(1, {
      tickets: ['ABC-12', 'ABC-34', 'ABC-56'], stated: { status: 'After ABC-12', evidence },
      links: { tickets: { 'ABC-12': url, 'ABC-34': 'javascript:alert(1)' }, status: [{ at: 6, length: 6, url }], evidence: [{ at: 3, length: 6, url }, { at: 20, length: 6, url }, { at: 31, length: 6, url: 'javascript:alert(1)' }] },
    })
    const root = browser.document.createElement('main')
    root.append(...plansPage({ ...answer, documents: [{ ...sow, rows: [linkedRow] }] }, { view: 'sources', groups: {} }, now) as unknown as FakeElement[])
    const chips = root.querySelectorAll('[data-ticket]')
    assert.deepEqual(chips.map((chip) => [chip.tagName.toLowerCase(), chip.textContent, chip.getAttribute('href')]), [['a', 'ABC-12', url], ['span', 'ABC-34', null], ['span', 'ABC-56', null]])
    assert.deepEqual([chips[0]!.getAttribute('target'), chips[0]!.getAttribute('rel')], ['_blank', 'noopener'])
    const stated = root.querySelector('.plans-stated')!
    assert.equal(stated.querySelector('.plans-stated-status')!.textContent, 'After ABC-12')
    assert.equal(stated.querySelector('.plans-stated-evidence')!.textContent, evidence)
    const anchors = stated.querySelectorAll('a')
    assert.deepEqual(anchors.map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('rel')]), [1, 2, 3].map(() => ['ABC-12', url, '_blank', 'noopener']))
    // every link has a focus key of its own, so a redraw gives focus back to the one that had it
    const keys = root.querySelectorAll('tr[data-line] a').map((a) => a.getAttribute('data-focus-key'))
    assert.equal(keys.length, 4)
    assert.ok(keys.every((key) => key !== null))
    assert.equal(new Set(keys).size, keys.length)
  } finally {
    browser.restore()
  }
})
