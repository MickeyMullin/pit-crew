// test/ui-mine-review.test.ts
// the Mine table's combined Review cell (section 6 of DESIGN.md, Columns): the stage label and reviewer pips on line one, and the self-review on a second line only while the row has no reviewer. Each reviewer case (none, requested only, approved, changes requested, mixed) is crossed with each self-review state (current, stale, none) on a draft and a ready PR, through the real table renderer, the real Mine filter and sort, and the real page with its changes-requested banner, on the fake document in test/fake-dom.ts. Every expectation is written out here rather than read from the code under test
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { deriveOpenRows } from '../src/derive.ts'
import type { MineRow, OpenRow, OtherRow, Reviewer, ReviewerState, SelfReview } from '../src/derive.ts'
import { createGh } from '../src/github.ts'
import { createPoller } from '../src/poller.ts'
import type { View } from '../src/poller.ts'
import { comparator, initialControls, matchesMine, mineSortValues, noFilters } from '../public/filters.ts'
import type { Filters } from '../public/filters.ts'
import { createPage } from '../public/page.ts'
import type { Settings, UiState } from '../public/render.ts'
import { closedColumns, mineColumns, othersColumns, renderTable } from '../public/tables.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeTime, fixtureRunner, openPage1, openPage2 } from './helpers.ts'
import { openTable } from './table-model.ts'

// invented SHAs: the commit a report reviewed and the PR's head after a push
const reviewedOid = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d'
const headOid = '9f8e7d6c5b4a39281706f5e4d3c2b1a0f9e8d7c6'

const person = (login: string, alias: string, state: ReviewerState): Reviewer => ({
  login, alias, initials: alias.slice(0, 2).toUpperCase(), color: null, avatarUrl: null, state,
})

const reviewerCases: Record<string, Reviewer[]> = {
  none: [],
  requestedOnly: [person('lee-park', 'Lee', 'requested')],
  approved: [person('alex-mendez', 'Alex', 'approved')],
  changesRequested: [person('sam-tran', 'Sam', 'changes')],
  mixed: [person('alex-mendez', 'Alex', 'approved'), person('sam-tran', 'Sam', 'changes'), person('priya-k', 'Priya', 'commented'), person('lee-park', 'Lee', 'requested')],
}

type SelfCase = { name: string, self: SelfReview, words: [string, string, string] }

// each self-review state, tandem and not, and what its line reads: the name, the state with its tandem marker, and the SHA detail
const selfCases: SelfCase[] = [
  { name: 'current', self: { state: 'current', reviewedOid: headOid, headOid, tandem: false, id: 1, file: 'PR-101.md', at: scenario.now }, words: ['Self-review', '✓ Current', 'at 9f8e7d6'] },
  { name: 'current tandem', self: { state: 'current', reviewedOid: headOid, headOid, tandem: true, id: 1, file: 'PR-101.md', at: scenario.now }, words: ['Self-review', '✓ Current · tandem', 'at 9f8e7d6'] },
  { name: 'stale', self: { state: 'stale', reviewedOid, headOid, tandem: false, id: 1, file: 'PR-101.md', at: scenario.now }, words: ['Self-review', 'Stale', '1a2b3c4 → 9f8e7d6'] },
  { name: 'stale tandem', self: { state: 'stale', reviewedOid, headOid, tandem: true, id: 1, file: 'PR-101.md', at: scenario.now }, words: ['Self-review', 'Stale · tandem', '1a2b3c4 → 9f8e7d6'] },
  { name: 'none', self: { state: 'none', reviewedOid: null, headOid, tandem: false, id: null, file: null, at: null }, words: ['Self-review', 'None', 'no report found'] },
]

// a ready PR's stage follows its reviewers, as section 5 derives it; a draft's is always Draft
const readyStage: Record<string, { stage: MineRow['stage'], group: MineRow['group'], label: string }> = {
  none: { stage: 'awaitingReview', group: 'awaitingReview', label: 'Awaiting review' },
  requestedOnly: { stage: 'awaitingReview', group: 'awaitingReview', label: 'Awaiting review' },
  approved: { stage: 'approved', group: 'readyToMerge', label: 'Approved' },
  changesRequested: { stage: 'changesRequested', group: 'changesRequested', label: 'Changes requested' },
  mixed: { stage: 'changesRequested', group: 'changesRequested', label: 'Changes requested' },
}
const draftStage = { stage: 'draft', group: 'drafts', label: 'Draft' } as const

const fixtureMine = async (): Promise<MineRow> => {
  const prs = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer }
  const rows = deriveOpenRows(prs, scenario.defaultBranch, { config, clock: fakeTime().clock, timeZone: scenario.timeZone })
  return rows.find((row): row is MineRow => row.section === 'mine')!
}

type Case = { row: MineRow, reviewers: string, self: SelfCase, draft: boolean, label: string }

// every reviewer case crossed with every self-review case, on a ready PR and on a draft
const allCases = (base: MineRow): Case[] => {
  const cases: Case[] = []
  let number = 500
  for (const draft of [false, true]) {
    for (const [reviewers, list] of Object.entries(reviewerCases)) {
      for (const self of selfCases) {
        const stage = draft ? draftStage : readyStage[reviewers]!
        number += 1
        const row: MineRow = { ...base, number, title: `Invented change ${number}`, stage: stage.stage, group: stage.group, reviewers: list, selfReview: self.self }
        cases.push({ row, reviewers, self, draft, label: stage.label })
      }
    }
  }
  return cases
}

const describe = (c: Case): string => `${c.draft ? 'draft' : 'ready'}, reviewers ${c.reviewers}, self-review ${c.self.name}`

// draws rows with the real renderer and gives back each row's Review cell
const drawMine = (rows: readonly MineRow[], element?: FakeElement): { element: FakeElement, cell: (number: number) => FakeElement } => {
  const table = element ?? (globalThis.document as unknown as { createElement: (tag: string) => FakeElement }).createElement('table')
  renderTable(table as unknown as HTMLTableElement, openTable('mine', rows as unknown as OpenRow[], Date.parse(scenario.now)))
  return {
    element: table,
    cell: (number) => table.querySelector(`tr[data-pr="${number}"]`)!.querySelector('td.col-review')!,
  }
}

const lineOf = (cell: FakeElement): string[] | null => {
  const line = cell.querySelector('.self-line')
  return line === null ? null : line.children.map((child) => child.textContent)
}

test('the Mine table has no Self-review column and its header row matches its columns, while Others\' and Closed keep theirs', () => {
  assert.deepEqual(mineColumns(true).map((column) => column.key), ['pr', 'title', 'review', 'issues', 'activity', 'merge', 'agent', 'refresh'])
  assert.deepEqual(mineColumns(false).map((column) => column.key), ['pr', 'title', 'review', 'issues', 'activity', 'merge', 'refresh'])
  assert.deepEqual(othersColumns(true).map((column) => [column.key, column.width]), [
    ['author', '128px'], ['pr', '72px'], ['title', 'auto'], ['review', '200px'], ['issues', '180px'], ['activity', '176px'], ['merge', '120px'], ['agent', '196px'], ['refresh', '52px'],
  ])
  const range = { label: 'Today', from: scenario.todayFrom, to: scenario.now, fromDay: '2026-10-26', toDay: '2026-10-26', isMondayRule: false, rows: [] }
  assert.deepEqual(closedColumns(range).map((column) => column.key), ['outcome', 'pr', 'title', 'author', 'closedBy', 'when'])
  assert.equal('selfReview' in mineSortValues, false)

  const fake = installFakeBrowser((async () => new Response('[]')) as typeof fetch)
  try {
    const { element } = drawMine([])
    const heads = element.querySelectorAll('thead th')
    assert.deepEqual(heads.map((cell) => cell.textContent.replace(/[↑↓]/g, '')), ['PR', 'Title', 'Review', 'Issues', 'Last activity', 'Merge', 'Agent', 'Refresh'])
    // the pinned header is the table's own header row: each col and each th carry the same column, in order, so they stay aligned
    assert.deepEqual(element.querySelectorAll('col').map((col) => col.className), heads.map((cell) => cell.className))
  } finally {
    fake.restore()
  }
})

test('the combined Review column is wide enough for both lines, wider than either column it replaces, and leaves the title more room', async () => {
  const widths = Object.fromEntries(mineColumns(true).map((column) => [column.key, column.width]))
  const px = (value: string | undefined): number => Number(/^(\d+)px$/.exec(value ?? '')?.[1])
  const review = px(widths.review)
  // the two columns it replaces were 180px and 162px; the longest second line is the name, "Stale · tandem", and a 17-character SHA pair, roughly 60 + 95 + 112px plus two 6px gaps, inside 6px of cell padding each side, at either density, which changes only row padding
  assert.ok(review > 180 && review < 180 + 162, `${review}px`)
  assert.ok(review - 12 >= 60 + 95 + 112 + 12, `${review}px holds the longest self-review line`)
  const fixed = Object.entries(widths).filter(([key]) => key !== 'title').reduce((sum, [, width]) => sum + px(width), 0)
  const css = await readFile(join(import.meta.dirname, '..', 'public', 'styles.css'), 'utf8')
  const minWidth = px(/\.prs-open \{\n\s+min-width: (\d+px);/.exec(css)?.[1])
  assert.ok(minWidth - fixed > 1180 - (72 + 180 + 162 + 180 + 176 + 120 + 196 + 52), 'the title column gains the width the old pair took beyond the new column')
  // density changes only the rows' padding, never a font or a column width
  assert.match(css, /body\[data-density='compact'\] \{\n\s+--row-pad: 6px;\n\}/)
  assert.match(css, /\.self-line \{\n\s+display: flex;\n\s+flex-wrap: wrap;/)
})

test('every reviewer case and self-review state, draft or ready: line one keeps the stage and pips, and line two shows the self-review only with no reviewer', async () => {
  const base = await fixtureMine()
  const fake = installFakeBrowser((async () => new Response('[]')) as typeof fetch)
  try {
    const cases = allCases(base)
    assert.equal(cases.length, 2 * 5 * 5)
    const { cell } = drawMine(cases.map((c) => c.row))
    for (const c of cases) {
      const review = cell(c.row.number)
      assert.equal(review.querySelector('.review .stage')!.textContent, c.label, describe(c))
      assert.equal(review.querySelectorAll('.review .pip').length, reviewerCases[c.reviewers]!.length, describe(c))
      const expected = c.reviewers === 'none' ? c.self.words : null
      assert.deepEqual(lineOf(review), expected, describe(c))
      if (expected !== null) assert.equal(review.querySelector('.self-line .self')!.className, `self self-${c.self.self.state}`, describe(c))
    }
    // drafts with no reviewer show it, in each state
    assert.deepEqual(cases.filter((c) => c.draft && lineOf(cell(c.row.number)) !== null).map((c) => c.self.name), selfCases.map((s) => s.name))
  } finally {
    fake.restore()
  }
})

test('a reviewer hides the self-review line, and removing every reviewer shows it again, on the same drawn row', async () => {
  const base = await fixtureMine()
  const fake = installFakeBrowser((async () => new Response('[]')) as typeof fetch)
  try {
    const stale = selfCases.find((c) => c.name === 'stale tandem')!
    const row: MineRow = { ...base, number: 600, stage: 'awaitingReview', group: 'awaitingReview', reviewers: [], selfReview: stale.self }
    const first = drawMine([row])
    assert.deepEqual(lineOf(first.cell(600)), stale.words)
    for (const reviewers of [reviewerCases.requestedOnly!, reviewerCases.approved!, reviewerCases.changesRequested!, reviewerCases.mixed!]) {
      drawMine([{ ...row, reviewers }], first.element)
      assert.equal(lineOf(first.cell(600)), null, reviewers.map((reviewer) => reviewer.state).join(','))
      drawMine([row], first.element)
      assert.deepEqual(lineOf(first.cell(600)), stale.words)
    }
  } finally {
    fake.restore()
  }
})

test('the Others\' Review cell is unchanged: no self-review line, and "no reviews yet" with no reviewer', async () => {
  const fake = installFakeBrowser((async () => new Response('[]')) as typeof fetch)
  try {
    const prs = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
    const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer }
    const other = deriveOpenRows(prs, scenario.defaultBranch, { config, clock: fakeTime().clock, timeZone: scenario.timeZone }).find((row): row is OtherRow => row.section === 'others')!
    const bare: OtherRow = { ...other, flags: [], reviewers: [] }
    const table = (globalThis.document as unknown as { createElement: (tag: string) => FakeElement }).createElement('table')
    renderTable(table as unknown as HTMLTableElement, openTable('others', [bare], Date.parse(scenario.now)))
    const cell = table.querySelector(`tr[data-pr="${bare.number}"]`)!.querySelector('td.col-review')!
    assert.equal(cell.textContent, 'no reviews yet')
    assert.equal(cell.querySelector('.self-line'), null)
  } finally {
    fake.restore()
  }
})

test('the Self-review filter matches the state the cell shows: a row whose reviewers hide it matches only any', async () => {
  const cases = allCases(await fixtureMine())
  const filter = (selfReview: Filters['mine']['selfReview']) => matchesMine({ ...noFilters().mine, selfReview })
  for (const c of cases) {
    const shown = c.reviewers === 'none' ? c.self.self.state : null
    assert.equal(filter('any')(c.row), true, describe(c))
    for (const state of ['current', 'stale', 'none'] as const) {
      assert.equal(filter(state)(c.row), shown === state, `${describe(c)}, filter ${state}`)
    }
  }
  // the filter reads the row and never changes it
  const hidden = cases.find((c) => c.reviewers === 'approved' && c.self.name === 'stale')!
  filter('stale')(hidden.row)
  assert.equal(hidden.row.selfReview.state, 'stale')
  assert.equal(hidden.row.reviewers.length, 1)
})

test('sorting by Review keeps the stage order, then breaks ties by the shown self-review, stale, none, current, with hidden ones after', async () => {
  const cases = allCases(await fixtureMine())
  const stageOrder: MineRow['stage'][] = ['changesRequested', 'reReviewRequested', 'updatedNotRequested', 'awaitingReview', 'approved', 'draft']
  // re-review requested, updated, and awaiting review share one place in the stage order
  const stagePlace = (stage: string): number => ({ changesRequested: 0, reReviewRequested: 1, updatedNotRequested: 1, awaitingReview: 1, approved: 2, draft: 3 } as Record<string, number>)[stage]!
  const selfPlace = (c: Case): number => c.reviewers === 'none' ? ['stale', 'none', 'current'].indexOf(c.self.self.state) : 3
  const rows = cases.map((c) => c.row)
  const byRow = new Map(cases.map((c) => [c.row.number, c]))
  const expected = [...cases].sort((a, b) => stagePlace(a.row.stage) - stagePlace(b.row.stage) || selfPlace(a) - selfPlace(b) || 0).map((c) => c.row.number)
  const ascending = [...rows].sort(comparator(mineSortValues.review, 'asc')).map((row) => row.number)
  assert.deepEqual(ascending, expected)
  // descending reverses the keys, and ties keep the order the rows came in
  const descendingExpected = [...cases].sort((a, b) => stagePlace(b.row.stage) - stagePlace(a.row.stage) || selfPlace(b) - selfPlace(a) || 0).map((c) => c.row.number)
  assert.deepEqual([...rows].sort(comparator(mineSortValues.review, 'desc')).map((row) => row.number), descendingExpected)
  // the stage order is the one it always was
  const firsts = [...new Set(ascending.map((number) => byRow.get(number)!.row.stage))]
  assert.deepEqual(firsts, stageOrder.filter((stage) => firsts.includes(stage)))
  // a spelled-out stretch: the ready Awaiting review rows, stale before none before current, then the requested-only ones the reviewer hides
  const awaiting = ascending.map((number) => byRow.get(number)!).filter((c) => !c.draft && c.row.stage === 'awaitingReview')
  assert.deepEqual(awaiting.map((c) => [c.reviewers, c.self.name]), [
    ['none', 'stale'], ['none', 'stale tandem'], ['none', 'none'], ['none', 'current'], ['none', 'current tandem'],
    ['requestedOnly', 'current'], ['requestedOnly', 'current tandem'], ['requestedOnly', 'stale'], ['requestedOnly', 'stale tandem'], ['requestedOnly', 'none'],
  ])
})

// no real reports folder is ever read: this home does not exist
const nowhere = '/nonexistent/pit-view-test-home'

test('through the real page: the banner names no self-review, the filter select follows the shown state, and the Review header sorts with the tie-break', async () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request expected'))) as typeof fetch)
  const time = fakeTime()
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const config = (): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer })
  const poller = createPoller({ cache, gh: createGh(fixtureRunner().runner), clock: time.clock, timers: time.timers, config, home: nowhere, timeZone: scenario.timeZone, emit: () => undefined, pageSize: scenario.pageSize })
  try {
    browser.document.loadPage(await readFile(new URL('../public/index.html', import.meta.url), 'utf8'))
    for (const table of ['mine', 'others', 'closed']) {
      const box = browser.document.getElementById(`${table}-box`)!
      const card = browser.document.createElement('div')
      card.className = 'card'
      browser.document.body.appendChild(card)
      card.appendChild(box)
    }
    poller.setActive(1, true)
    await poller.idle()
    const view = JSON.parse(JSON.stringify(await poller.view())) as View
    const changes = view.mine.groups.find((group) => group.key === 'changesRequested')!.rows
    assert.ok(changes.length > 0, 'the fixtures hold a PR with changes requested')
    // every Mine row in turn current, stale, or none, so the banner, the filter, and the sort each meet states that reviewers hide and states they do not
    const states = selfCases.filter((c) => !c.self.tandem || c.name === 'stale tandem')
    const awaiting = view.mine.groups.find((group) => group.key === 'awaitingReview')!.rows
    // the fixtures' ready rows all have reviewers, so three invented ones with none join the group, out of the tie-break's order
    const model = awaiting.find((row) => row.stage === 'awaitingReview')!
    for (const [number, state] of [[701, 'current'], [702, 'none'], [703, 'stale']] as const) {
      awaiting.push({ ...model, number, title: `Invented change ${number}`, reviewers: [], selfReview: selfCases.find((c) => c.name === state)!.self })
    }
    const all = view.mine.groups.flatMap((group) => group.rows)
    all.filter((row) => row.number < 700).forEach((row, index) => {
      row.selfReview = states[index % states.length]!.self
    })
    assert.ok(all.some((row) => row.reviewers.length === 0) && all.some((row) => row.reviewers.length > 0), 'Mine rows with and without reviewers')
    // the Drafts group opened, so the unfiltered table shows every row
    const ui: UiState = { ...initialControls(), openGroups: new Set(['mine:drafts']), paused: false, idle: false }
    const settings: Settings = { density: 'compact', showAgentColumn: true, idleMinutes: 90 }
    const page = createPage({ ui, settings: () => settings, nowMs: () => time.clock.now(), around: () => () => undefined, refetch: () => undefined })
    page.takeView(view)

    const banner = browser.document.getElementById('mine-banner')!
    const details = banner.querySelectorAll('.banner-detail')
    assert.deepEqual(details.map((detail) => detail.textContent), changes.map((row) => row.title))
    assert.doesNotMatch(banner.textContent, /self-review/i)

    // the Self-review select stays, with its four choices, and filters by what the Review cell shows
    const select = browser.document.querySelectorAll('select.filter-select').find((found) => found.getAttribute('aria-label') === 'Filter Mine by self-review')!
    assert.deepEqual(select.querySelectorAll('option').map((option) => option.textContent), ['Self-review: any', 'Current', 'Stale', 'None'])
    // a row whose reviewers hide a state its report holds is what the filter must now leave out
    assert.ok(all.some((row) => row.reviewers.length > 0 && row.selfReview.state !== 'none'))
    const shown = (): number[] => browser.document.getElementById('mine-table')!.querySelectorAll('tr[data-pr]').map((row) => Number(row.getAttribute('data-pr'))).sort((a, b) => a - b)
    for (const state of ['current', 'stale', 'none'] as const) {
      select.value = state
      select.dispatch('change')
      const expected = all.filter((row) => row.reviewers.length === 0 && row.selfReview.state === state).map((row) => row.number).sort((a, b) => a - b)
      assert.deepEqual(shown(), expected, state)
    }
    select.value = 'any'
    select.dispatch('change')
    assert.deepEqual(shown(), all.map((row) => row.number).sort((a, b) => a - b))

    // the header has no Self-review sort; Review's button sorts with the tie-break inside each group
    const mineTable = browser.document.getElementById('mine-table')!
    assert.equal(mineTable.querySelector('th.col-selfReview'), null)
    assert.ok(awaiting.filter((row) => row.reviewers.length === 0).length >= 2, 'the group holds rows whose self-review shows, so the tie-break decides their order')
    press(mineTable.querySelector('th.col-review button')!)
    assert.deepEqual(ui.sort.mine, { key: 'review', dir: 'asc' })
    const group = mineTable.querySelector('#mine-group-awaitingReview')!
    const drawn = group.querySelectorAll('tr[data-pr]').map((row) => Number(row.getAttribute('data-pr')))
    const place = (row: MineRow): number => row.reviewers.length > 0 ? 3 : ['stale', 'none', 'current'].indexOf(row.selfReview.state)
    const stagePlace = (row: MineRow): number => (row.stage === 'changesRequested' ? 0 : row.stage === 'approved' ? 2 : row.stage === 'draft' ? 3 : 1)
    const expectedOrder = [...awaiting].sort((a, b) => stagePlace(a) - stagePlace(b) || place(a) - place(b)).map((row) => row.number)
    assert.deepEqual(drawn, expectedOrder)
  } finally {
    poller.stop()
    browser.restore()
  }
})
