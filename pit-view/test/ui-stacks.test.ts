// test/ui-stacks.test.ts
// grouped stacks in Mine and Others' (section 6 of DESIGN.md, Stacks): which rows share a stack GitHub marks, which status group holds a stack whose members' groups differ, where it sits under attention order and under a column sort, that it starts collapsed and opens while a filter is set, what its header row says, and that its expanded members keep their stack n/m chips. Run under Node against rows derived from the invented fixtures, whose stack is #110, #111 and #112, and through the real table renderer on the fake document
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import { deriveOpenRows, groupRows } from '../src/derive.ts'
import type { MineRow, OpenRow, OtherRow } from '../src/derive.ts'
import { arrange, openAttention, othersSortValues } from '../public/filters.ts'
import type { ArrangeInput, SourceGroup } from '../public/filters.ts'
import { stackKeys, stackPlan, stackSummary, urgencyOf } from '../public/stacks.ts'
import { othersColumns, renderTable, stackHead } from '../public/tables.ts'
import type { ShownEntry, ShownGroup, TableModel } from '../public/tables.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeTime, openPage1, openPage2 } from './helpers.ts'

const rows = async (): Promise<OpenRow[]> => {
  const prs = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  return deriveOpenRows(prs, scenario.defaultBranch, { config: { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer }, clock: fakeTime().clock, timeZone: scenario.timeZone })
}

const othersOf = (all: readonly OpenRow[]): SourceGroup<OtherRow>[] => groupRows(all).others.groups

const arrangeOthers = (source: SourceGroup<OtherRow>[], change: Partial<ArrangeInput<OtherRow>> = {}) =>
  arrange<OtherRow>({ table: 'others', groups: source, match: () => true, sortValue: null, dir: 'asc', grouped: true, filtered: false, openGroups: new Set(), attention: openAttention, stacks: stackPlan(source.flatMap((group) => group.rows)), ...change })

// a group's entries as numbers, a stack as its members' numbers in brackets
const layout = (group: ShownGroup<OpenRow> | undefined): string =>
  (group?.entries ?? []).map((entry: ShownEntry<OpenRow>) => entry.kind === 'row' ? String(entry.row.number) : `[${entry.stack.members.map((row) => row.number).join(' ')}]`).join(' ')

const groupOf = <R extends OpenRow>(groups: readonly ShownGroup<R>[], key: string): ShownGroup<OpenRow> | undefined =>
  groups.find((group) => group.key === key) as ShownGroup<OpenRow> | undefined

test('the three layers GitHub marks share one stack, keyed by its bottom layer; an unmarked row and a marked row with no linked layer share none', async () => {
  const all = await rows()
  const keys = stackKeys(all)
  assert.deepEqual([...keys.entries()].sort(([a], [b]) => a - b), [[110, 'stack-110'], [111, 'stack-110'], [112, 'stack-110']])
  // the middle layer alone in its table forms no stack
  assert.equal(stackKeys(all.filter((row) => row.number === 111)).size, 0)
  // the same size and adjacent positions without a branch link are not one stack
  const unlinked = all.filter((row) => row.number === 110 || row.number === 111).map((row) => row.number === 111 ? { ...row, baseRef: 'feat/elsewhere' } : row)
  assert.equal(stackKeys(unlinked).size, 0)
  // a size that differs is not one stack either
  const resized = all.filter((row) => row.number === 110 || row.number === 111).map((row) => row.number === 111 ? { ...row, stack: { position: 2, size: 4 } } : row)
  assert.equal(stackKeys(resized).size, 0)
})

test('a stack sits in its most urgent member\'s group, Waiting on author before Ready to merge, in the place of its first member there, its members by position', async () => {
  const arranged = arrangeOthers(othersOf(await rows()))
  assert.equal(layout(groupOf(arranged.groups, 'waitingOnAuthor')), '108 118 113 [110 111 112] 116')
  // #110 went with its stack, so Ready to merge holds nothing and is not drawn
  assert.deepEqual(groupOf(arranged.groups, 'readyToMerge')?.rows, [])
  assert.deepEqual(groupOf(arranged.groups, 'waitingOnAuthor')?.rows.map((row) => row.number), [108, 118, 113, 110, 111, 112, 116])
  assert.equal(arranged.total, arranged.matched)
  const stack = groupOf(arranged.groups, 'waitingOnAuthor')!.entries!.find((entry) => entry.kind === 'stack')!
  assert.ok(stack.kind === 'stack')
  // the lead is the bottom-most member of the most urgent group
  assert.equal(stack.stack.lead.number, 111)
  assert.equal(stack.stack.leadGroup, 'Waiting on author')
})

test('a member in Your move takes the whole stack there, to that member\'s place in Your move\'s order', async () => {
  const all = (await rows()).map((row) => row.number === 112 && row.section === 'others' ? { ...row, group: 'yourMove' as const, flags: [{ kind: 'requestedOfYou' as const, label: 'Requested of you' }] } : row)
  const arranged = arrangeOthers(othersOf(all))
  const yourMove = groupOf(arranged.groups, 'yourMove')!
  assert.match(layout(yourMove), /\[110 111 112\]/)
  assert.deepEqual(yourMove.rows.filter((row) => row.stack !== null).map((row) => row.number), [110, 111, 112])
  assert.equal(layout(groupOf(arranged.groups, 'waitingOnAuthor')), '108 118 113 116')
  const entry = yourMove.entries!.find((item) => item.kind === 'stack')!
  assert.ok(entry.kind === 'stack')
  assert.equal(entry.stack.lead.number, 112)
  // where #112 alone sits in Your move's attention order
  const alone = arrangeOthers(othersOf(all), { stacks: undefined })
  const at = groupOf(alone.groups, 'yourMove')!.rows.map((row) => row.number).indexOf(112)
  assert.equal(yourMove.entries!.indexOf(entry), at)
})

test('a column sort orders stacks by their first member in the group\'s sorted order, and keeps the members by position inside', async () => {
  const source = othersOf(await rows())
  const down = arrangeOthers(source, { sortValue: othersSortValues.pr, dir: 'desc' })
  assert.equal(layout(groupOf(down.groups, 'waitingOnAuthor')), '118 116 113 [110 111 112] 108')
  const up = arrangeOthers(source, { sortValue: othersSortValues.pr, dir: 'asc' })
  assert.equal(layout(groupOf(up.groups, 'waitingOnAuthor')), '108 [110 111 112] 113 116 118')
})

test('stacks start collapsed, open by the viewer\'s toggle, and open without one while a filter or the page search is set', async () => {
  const source = othersOf(await rows())
  const stackIn = (arranged: ReturnType<typeof arrangeOthers>) => {
    const entry = groupOf(arranged.groups, 'waitingOnAuthor')!.entries!.find((item) => item.kind === 'stack')!
    assert.ok(entry.kind === 'stack')
    return entry.stack
  }
  assert.deepEqual([stackIn(arrangeOthers(source)).collapsible, stackIn(arrangeOthers(source)).open], [true, false])
  assert.equal(stackIn(arrangeOthers(source, { openGroups: new Set(['others:stack-110']) })).open, true)
  // another table's key does nothing
  assert.equal(stackIn(arrangeOthers(source, { openGroups: new Set(['mine:stack-110']) })).open, false)
  const filtered = stackIn(arrangeOthers(source, { filtered: true }))
  assert.deepEqual([filtered.collapsible, filtered.open], [false, true])
})

test('a filter that hides a middle layer leaves the others one stack; one that leaves a single layer shows it as a plain row in its own group', async () => {
  const source = othersOf(await rows())
  const no111 = arrangeOthers(source, { match: (row) => row.number !== 111, filtered: true })
  // the lead is now #112, the only Waiting on author member left
  assert.equal(layout(groupOf(no111.groups, 'waitingOnAuthor')), '108 118 113 [110 112] 116')
  assert.equal(no111.matched, no111.total - 1)
  const only110 = arrangeOthers(source, { match: (row) => row.number !== 111 && row.number !== 112, filtered: true })
  assert.equal(layout(groupOf(only110.groups, 'readyToMerge')), '110')
  assert.equal(layout(groupOf(only110.groups, 'waitingOnAuthor')), '108 118 113 116')
  // the Status filter's group decides it: with Ready to merge alone, #110 shows there by itself
  const ready = arrangeOthers(source, { match: (row) => row.group === 'readyToMerge', filtered: true })
  assert.equal(layout(groupOf(ready.groups, 'readyToMerge')), '110')
})

test('the flat list keeps a stack together, where its first member in the lead\'s group falls in attention order', async () => {
  const source = othersOf(await rows())
  const flat = arrangeOthers(source, { grouped: false })
  const all = flat.groups[0]!
  assert.equal(flat.groups.length, 1)
  assert.equal(all.plain, true)
  const plain = arrangeOthers(source, { grouped: false, stacks: undefined }).groups[0]!.rows.map((row) => row.number)
  const before = plain.slice(0, plain.indexOf(111)).filter((number) => number !== 110)
  assert.equal(layout(all).startsWith(`${before.join(' ')} [110 111 112]`), true, layout(all))
  assert.equal(all.rows.length, plain.length)
})

test('without a plan, as for Closed, every row stands alone', async () => {
  const source = othersOf(await rows())
  const arranged = arrangeOthers(source, { stacks: undefined })
  assert.ok(arranged.groups.every((group) => group.entries!.every((entry) => entry.kind === 'row')))
  assert.equal(layout(groupOf(arranged.groups, 'readyToMerge')), '110')
})

test('Mine\'s precedence: Changes requested, then Waiting for user action, then Ready to merge, then Drafts', async () => {
  const urgency = (group: MineRow['group']) => urgencyOf({ section: 'mine', group })
  assert.deepEqual(['changesRequested', 'awaitingReview', 'readyToMerge', 'drafts'].map((group) => urgency(group as MineRow['group'])), [0, 1, 2, 3])
  const others = (group: OtherRow['group']) => urgencyOf({ section: 'others', group })
  assert.deepEqual(['yourMove', 'waitingOnAuthor', 'readyToMerge', 'bots', 'drafts'].map((group) => others(group as OtherRow['group'])), [0, 1, 2, 3, 4])
  // a stack of the viewer's own: #102 (Ready to merge) under #104 (Waiting for user action) sits in Waiting for user action
  const all = (await rows()).flatMap((row): OpenRow[] => {
    if (row.number === 102) return [{ ...row, headRef: 'mine/base', baseRef: 'main', stack: { position: 1, size: 2 } }]
    if (row.number === 104) return [{ ...row, headRef: 'mine/top', baseRef: 'mine/base', stack: { position: 2, size: 2 } }]
    return [row]
  })
  const source = groupRows(all).mine.groups
  const arranged = arrange<MineRow>({ table: 'mine', groups: source, match: () => true, sortValue: null, dir: 'asc', grouped: true, filtered: false, openGroups: new Set(), attention: openAttention, stacks: stackPlan(source.flatMap((group) => group.rows)) })
  assert.match(layout(groupOf(arranged.groups, 'awaitingReview')), /\[102 104\]/)
  assert.deepEqual(groupOf(arranged.groups, 'readyToMerge')?.rows, [])
})

test('the header summary: GitHub\'s size, the top layer\'s title, the most urgent member and its group, the most urgent issue, and the merge state furthest from merging', async () => {
  const all = await rows()
  const members = [110, 111, 112].map((number) => all.find((row) => row.number === number)!)
  const lead = members[1]!
  const summary = stackSummary(members, lead, 'Waiting on author')
  assert.equal(summary.size, 3)
  assert.equal(summary.shown, 3)
  assert.deepEqual(summary.top, { number: 112, title: members[2]!.title })
  assert.deepEqual(summary.next, { number: 111, group: 'Waiting on author' })
  assert.equal(summary.issue?.number, 112)
  assert.equal(summary.issue?.issue.kind, 'ciRunning')
  assert.deepEqual([summary.merge.number, summary.merge.state], [112, 'blocked'])
  // fewer members shown than GitHub counts, and none with an issue
  const two = stackSummary(members.slice(0, 2), lead, 'Waiting on author')
  assert.deepEqual([two.size, two.shown, two.issue, two.top.number, two.merge.state], [3, 2, null, 111, 'needsReview'])
  // ties go to the bottom-most member
  const tied = stackSummary(members.map((row) => ({ ...row, issues: [{ kind: 'conflicts' as const, label: 'Conflicts' }], merge: { state: 'blocked' as const, label: 'Blocked' } })), lead, 'x')
  assert.deepEqual([tied.issue?.number, tied.merge.number], [110, 110])
})

const textOf = (node: FakeElement): string => node.textContent

test('the table draws a collapsed stack as one header row with a disclosure, and an open one with each member under it keeping its stack n/m chip', async () => {
  const source = othersOf(await rows())
  const fake = installFakeBrowser((async () => new Response('[]')) as typeof fetch)
  try {
    const element: FakeElement = fake.document.createElement('table')
    fake.document.body.appendChild(element)
    const columns = othersColumns(false)
    const toggled: string[] = []
    const draw = (openGroups: Set<string>) => {
      const arranged = arrangeOthers(source, { openGroups })
      const model = {
        table: 'others',
        columns,
        groups: arranged.groups,
        ctx: { view: { repo: scenario.repo, sweeps: { items: [] }, now: scenario.now, sync: { cycle: null } }, nowMs: Date.parse(scenario.now), paused: false, terms: [], queryTerms: [] },
        state: 'ready',
        emptyText: 'none',
        numberOf: (row: OtherRow) => row.number,
        rowClass: () => 'row',
        freshnessOf: () => null,
        onToggleGroup: () => undefined,
        stackHead: (stack: never) => stackHead('others', columns.length, stack, (key) => toggled.push(key)),
        sort: null,
        onSort: () => undefined,
      } as unknown as TableModel<OtherRow>
      renderTable(element as unknown as HTMLTableElement, model)
    }
    draw(new Set())
    const heads = element.querySelectorAll('tr.stack-head')
    assert.equal(heads.length, 1)
    const head = heads[0]!
    const button = head.querySelector('button')!
    assert.equal(button.getAttribute('aria-expanded'), 'false')
    assert.equal(button.getAttribute('aria-controls'), null)
    assert.match(textOf(button), /Stack of 3/)
    assert.match(textOf(head), /#112/)
    assert.match(textOf(head), /next #111 · Waiting on author/)
    assert.match(textOf(head), /CI running/)
    assert.match(textOf(head), /Blocked/)
    assert.equal(head.querySelector('th')!.getAttribute('colspan'), String(columns.length))
    // collapsed: none of the members is drawn
    assert.equal(element.querySelectorAll('tr.stack-member').length, 0)
    assert.ok(element.querySelectorAll('tr').every((row) => !['110', '111', '112'].includes(row.dataset.pr ?? '')))
    button.dispatch('click')
    assert.deepEqual(toggled, ['stack-110'])

    draw(new Set(['others:stack-110']))
    const open = element.querySelector('tr.stack-head button')!
    assert.equal(open.getAttribute('aria-expanded'), 'true')
    assert.equal(open.getAttribute('aria-controls'), 'others-pr-110 others-pr-111 others-pr-112')
    const members = element.querySelectorAll('tr.stack-member')
    assert.deepEqual(members.map((row) => row.dataset.pr), ['110', '111', '112'])
    assert.deepEqual(members.map((row) => row.id), ['others-pr-110', 'others-pr-111', 'others-pr-112'])
    assert.deepEqual(members.map((row) => /stack (\d)\/3/.exec(textOf(row))?.[1]), ['1', '2', '3'])
    // the header row sits directly above its members, inside the group's body
    const body = element.querySelector('#others-group-waitingOnAuthor')!
    const order = body.children.map((row) => row.dataset.pr ?? (row.classList.contains('stack-head') ? 'head' : row.className))
    assert.deepEqual(order.slice(order.indexOf('head'), order.indexOf('head') + 4), ['head', '110', '111', '112'])
  } finally {
    fake.restore()
  }
})
