// public/filters.ts
// the page's own table controls, pure: filters and their predicates, the sort cycle and its
// keys, Group by status, and the summary tiles as filter presets; no DOM here
import type { ClosedRow, MineGroup, MineRow, OpenRow, OtherGroup, OtherRow } from '../src/derive.ts'
import { plural } from './format.ts'
import type { StackPlan } from './stacks.ts'
import { attentionOrder, runInFlight } from './state.ts'
import type { ShownEntry, ShownGroup, ShownStack, TableKey } from './tables.ts'

export type MineFilters = {
  query: string
  status: 'any' | MineGroup
  issues: 'any' | 'none' | 'changesRequested' | 'conflicts' | 'behind' | 'ciFailing'
  selfReview: 'any' | 'current' | 'stale' | 'none'
  merge: 'any' | 'ready' | 'notReady'
  // only rows whose own latest run is queued or running, set by the Agent runs tile
  inFlight: boolean
}

export type OthersFilters = {
  query: string
  status: 'any' | OtherGroup
  // an alias, or '' for all authors
  author: string
  issues: 'any' | 'none' | 'changesRequested' | 'conflicts' | 'behind' | 'ciFailing' | 'ciRunning'
  merge: 'any' | 'ready' | 'needsReview' | 'blocked'
  // only rows whose own latest run is queued or running, set by the Agent runs tile
  inFlight: boolean
}

export type ClosedFilters = {
  query: string
  author: string
  outcome: 'all' | 'merged' | 'closed'
}

export type Filters = { mine: MineFilters, others: OthersFilters, closed: ClosedFilters }

// a column's sort, or null for attention order
export type Sort = { key: string, dir: 'asc' | 'desc' } | null

export type TileKey = 'yourMove' | 'mineChangesRequested' | 'mineReadyToMerge' | 'waitingOnAuthor' | 'closedToday' | 'agentRuns'

export type ClosedRangeKey = 'today' | 'yesterday'

// the Closed section's own dates, each YYYY-MM-DD or empty for no bound on that side
export type ClosedDates = { from: string, to: string }

// what the Closed section shows: Today or Yesterday, which follow the day as it turns, or dates the viewer picked
export type ClosedChoice = ClosedRangeKey | ClosedDates

// the controls the tiles, filter bars and headers change; all in memory, so a reload starts clean
export type Controls = {
  expanded: Record<TableKey, boolean>
  closedRange: ClosedChoice
  filters: Filters
  sort: Record<TableKey, Sort>
  grouped: { mine: boolean, others: boolean }
  // the tile whose preset is applied, until a filter is changed by hand
  tile: TileKey | null
  // the header search's text, applied on top of each table's own search and filters
  pageSearch: string
  // sections the page search opened, so it can close them again (setPageSearch)
  searchOpened: TableKey[]
  // sections the viewer toggled by hand during the search, which the search leaves alone until it is emptied
  searchTouched: TableKey[]
}

export const noFilters = (): Filters => ({
  mine: { query: '', status: 'any', issues: 'any', selfReview: 'any', merge: 'any', inFlight: false },
  others: { query: '', status: 'any', author: '', issues: 'any', merge: 'any', inFlight: false },
  closed: { query: '', author: '', outcome: 'all' },
})

export const initialControls = (): Controls => ({
  expanded: { mine: true, others: true, closed: true },
  closedRange: 'today',
  filters: noFilters(),
  sort: { mine: null, others: null, closed: null },
  grouped: { mine: true, others: true },
  tile: null,
  pageSearch: '',
  searchOpened: [],
  searchTouched: [],
})

export const isFiltered = (table: TableKey, filters: Filters): boolean =>
  JSON.stringify(filters[table]) !== JSON.stringify(noFilters()[table])

// the options each filter select offers, first option the default
export type Option = { value: string, label: string }

export const mineIssueOptions: Option[] = [
  { value: 'any', label: 'Issues: any' },
  { value: 'none', label: 'No issues' },
  { value: 'changesRequested', label: 'Changes requested' },
  { value: 'conflicts', label: 'Conflicts' },
  { value: 'behind', label: 'Behind base' },
  { value: 'ciFailing', label: 'CI failing' },
]

export const othersIssueOptions: Option[] = [...mineIssueOptions, { value: 'ciRunning', label: 'CI running' }]

export const selfReviewOptions: Option[] = [
  { value: 'any', label: 'Self-review: any' },
  { value: 'current', label: 'Current' },
  { value: 'stale', label: 'Stale' },
  { value: 'none', label: 'None' },
]

export const mineMergeOptions: Option[] = [
  { value: 'any', label: 'Merge: any' },
  { value: 'ready', label: 'Ready' },
  { value: 'notReady', label: 'Not ready' },
]

export const othersMergeOptions: Option[] = [
  { value: 'any', label: 'Merge: any' },
  { value: 'ready', label: 'Ready' },
  { value: 'needsReview', label: 'Needs review' },
  { value: 'blocked', label: 'Blocked' },
]

export const outcomeOptions: Option[] = [
  { value: 'all', label: 'Outcome: all' },
  { value: 'merged', label: 'Merged' },
  { value: 'closed', label: 'Closed unmerged' },
]

// the status groups by their current labels, so the bots option reads as the bots group does
export const statusOptions = (groups: readonly { key: string, label: string }[]): Option[] => [
  { value: 'any', label: 'Status: any' },
  ...groups.map((group) => ({ value: group.key, label: group.label })),
]

// every alias seen, sorted; a selected author no longer present stays listed, so the select
// never silently shows a different choice than the one filtering
export const authorOptions = (rows: readonly { author: { alias: string } }[], selected: string): Option[] => {
  const aliases = new Set(rows.map((row) => row.author.alias))
  if (selected !== '') aliases.add(selected)
  return [
    { value: '', label: 'Author: all' },
    ...[...aliases].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })).map((alias) => ({ value: alias, label: alias })),
  ]
}

// predicates

// a table's own search as the phrase highlighting looks for: the whole query trimmed and lowercased as a whole string, a leading # ignored; empty when nothing is typed
export const queryTerms = (query: string): string[] => {
  const wanted = query.trim().toLowerCase().replace(/^#/, '')
  return wanted === '' ? [] : [wanted]
}

// title or number, a leading # ignored
export const matchesQuery = (query: string, row: { number: number, title: string }): boolean => {
  const wanted = query.trim().toLowerCase().replace(/^#/, '')
  return wanted === '' || row.title.toLowerCase().includes(wanted) || String(row.number).includes(wanted)
}

const matchesIssues = (issues: string, row: OpenRow): boolean => {
  if (issues === 'any') return true
  if (issues === 'none') return row.issues.length === 0
  return row.issues.some((issue) => issue.kind === issues)
}

// the self-review state a Mine row's Review cell shows: only while the row has no reviewer, so any requested or submitted reviewer hides it; null while hidden. The row's own selfReview is unchanged either way
export const shownSelfReview = (row: Pick<MineRow, 'reviewers' | 'selfReview'>): MineRow['selfReview']['state'] | null =>
  row.reviewers.length === 0 ? row.selfReview.state : null

// the Self-review filter matches the state the Review cell shows, so a row whose reviewers hide it matches only any
export const matchesMine = (filters: MineFilters) => (row: MineRow): boolean =>
  (filters.status === 'any' || row.group === filters.status)
  && matchesQuery(filters.query, row)
  && matchesIssues(filters.issues, row)
  && (filters.selfReview === 'any' || shownSelfReview(row) === filters.selfReview)
  && (filters.merge === 'any' || (filters.merge === 'ready') === (row.merge.state === 'ready'))
  && (!filters.inFlight || runInFlight(row))

const othersMerge: Record<Exclude<OthersFilters['merge'], 'any'>, readonly string[]> = {
  ready: ['ready'],
  needsReview: ['needsReview', 'needsApproval'],
  blocked: ['blocked'],
}

export const matchesOthers = (filters: OthersFilters) => (row: OtherRow): boolean =>
  (filters.status === 'any' || row.group === filters.status)
  && matchesQuery(filters.query, row)
  && (filters.author === '' || row.author.alias === filters.author)
  && matchesIssues(filters.issues, row)
  && (filters.merge === 'any' || othersMerge[filters.merge].includes(row.merge.state))
  && (!filters.inFlight || runInFlight(row))

export const matchesClosed = (filters: ClosedFilters) => (row: ClosedRow): boolean =>
  matchesQuery(filters.query, row)
  && (filters.author === '' || row.author.alias === filters.author)
  && (filters.outcome === 'all' || row.outcome === filters.outcome)

// sorting: each sortable column maps a row to a value; ascending puts the smallest first

export type SortValue<R> = (row: R) => number | string

const compareValues = (a: number | string, b: number | string): number =>
  typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' })

// a comparator for a column's values; ties keep the order the rows came in (attention order)
export const comparator = <R>(value: SortValue<R>, dir: 'asc' | 'desc') => (a: R, b: R): number =>
  (dir === 'asc' ? 1 : -1) * compareValues(value(a), value(b))

// first click ascending, second descending, third back to attention order
export const nextSort = (current: Sort, key: string): Sort => {
  if (current === null || current.key !== key) return { key, dir: 'asc' }
  return current.dir === 'asc' ? { key, dir: 'desc' } : null
}

const mergeRank: Record<OpenRow['merge']['state'], number> = { ready: 0, needsReview: 1, needsApproval: 1, checking: 2, blocked: 3, draft: 4 }
const stageRank: Record<MineRow['stage'], number> = { changesRequested: 0, reReviewRequested: 1, updatedNotRequested: 1, awaitingReview: 1, approved: 2, draft: 3 }
const selfReviewRank: Record<MineRow['selfReview']['state'], number> = { stale: 0, none: 1, current: 2 }
// inside one stage, the self-review the Review cell shows (stale, none, current), then the rows whose reviewers hide it
const shownSelfReviewRank = (row: MineRow): number => {
  const state = shownSelfReview(row)
  return state === null ? 3 : selfReviewRank[state]
}

const openValues = {
  pr: (row: OpenRow) => row.number,
  title: (row: OpenRow) => row.title,
  // more issues first
  issues: (row: OpenRow) => -row.issues.length,
  // most recent first when ascending
  activity: (row: OpenRow) => -Date.parse(row.lastActivity.at),
  merge: (row: OpenRow) => mergeRank[row.merge.state],
}

export const mineSortValues = {
  ...openValues,
  // the stage first, then the shown self-review breaks ties within it
  review: (row: MineRow) => stageRank[row.stage] * 4 + shownSelfReviewRank(row),
} satisfies Record<string, SortValue<MineRow>>

export const othersSortValues = {
  ...openValues,
  author: (row: OtherRow) => row.author.alias,
  // flags first, then reviewed by anyone, then unreviewed (requested reviewers only, or nobody)
  review: (row: OtherRow) => row.flags.length > 0 ? 0 : row.reviewers.some((reviewer) => reviewer.state !== 'requested') ? 1 : 2,
} satisfies Record<string, SortValue<OtherRow>>

export const closedSortValues = {
  outcome: (row: ClosedRow) => row.outcome === 'merged' ? 0 : 1,
  pr: (row: ClosedRow) => row.number,
  // the first ticket's label; a row without one sorts after every label
  ticket: (row: ClosedRow) => row.tickets[0]?.label ?? '\uFFFF',
  title: (row: ClosedRow) => row.title,
  author: (row: ClosedRow) => row.author.alias,
  closedBy: (row: ClosedRow) => row.closedBy.text,
  when: (row: ClosedRow) => Date.parse(row.closedAt),
} satisfies Record<string, SortValue<ClosedRow>>

// arranging a table: filter, then group or flatten, then sort within each group

export type SourceGroup<R> = { key: string, label: string, sub: string, collapsible: boolean, rows: R[] }

export type Arrangement<R> = {
  groups: ShownGroup<R>[]
  // rows in the table, and rows that pass the filters
  total: number
  matched: number
}

export type ArrangeInput<R> = {
  table: TableKey
  groups: readonly SourceGroup<R>[]
  match: (row: R) => boolean
  // the sorted column's values, or null for attention order
  sortValue: SortValue<R> | null
  dir: 'asc' | 'desc'
  // false: one flat list with no group headers
  grouped: boolean
  filtered: boolean
  // collapsible groups the viewer opened, as 'mine:drafts'
  openGroups: ReadonlySet<string>
  // attention order across groups, for the flat list; absent keeps the groups' own order
  attention?: (a: R, b: R) => number
  // the table's stacks (stacks.ts), which group their members under one header; absent, as for Closed, every row stands alone
  stacks?: StackPlan<R>
}

// the stacks the matched rows form: a stack shows as one when at least two of its members pass the filters, its members by position, and its lead the most urgent of them (its own status group's urgency, ties to the bottom-most). groupOf names the source group each row is in
const matchedStacks = <R>(input: ArrangeInput<R>, matched: readonly R[], groupOf: ReadonlyMap<R, SourceGroup<R>>): Map<string, ShownStack<R> & { group: SourceGroup<R> | undefined }> => {
  const plan = input.stacks
  const byKey = new Map<string, R[]>()
  if (plan === undefined) return new Map()
  for (const row of matched) {
    const key = plan.keyOf(row)
    if (key !== null) byKey.set(key, [...byKey.get(key) ?? [], row])
  }
  const stacks = new Map<string, ShownStack<R> & { group: SourceGroup<R> | undefined }>()
  for (const [key, rows] of byKey) {
    if (rows.length < 2) continue
    const members = [...rows].sort((a, b) => plan.position(a) - plan.position(b))
    const lead = members.reduce((best, row) => plan.urgency(row) < plan.urgency(best) ? row : best)
    const group = groupOf.get(lead)
    stacks.set(key, {
      key,
      members,
      lead,
      leadGroup: group?.label ?? '',
      // stacks start collapsed, and open without a toggle while any filter or the page search is set
      collapsible: !input.filtered,
      open: input.filtered || input.openGroups.has(`${input.table}:${key}`),
      group,
    })
  }
  return stacks
}

// a group's rows in order, with each shown stack in the place of its first member that is in the stack's own group (the lead's), and the stack's other members taken out of wherever else they would be
const entriesOf = <R>(rows: readonly R[], plan: StackPlan<R> | undefined, stacks: ReadonlyMap<string, ShownStack<R> & { group: SourceGroup<R> | undefined }>, groupOf: ReadonlyMap<R, SourceGroup<R>>): ShownEntry<R>[] => {
  const placed = new Set<string>()
  const entries: ShownEntry<R>[] = []
  for (const row of rows) {
    const key = plan?.keyOf(row) ?? null
    const stack = key === null ? undefined : stacks.get(key)
    if (stack === undefined) {
      entries.push({ kind: 'row', row })
    } else if (!placed.has(stack.key) && groupOf.get(row) === stack.group) {
      placed.add(stack.key)
      const { group: _group, ...shown } = stack
      entries.push({ kind: 'stack', stack: shown })
    }
  }
  return entries
}

// collapsible groups open, without a toggle, while any filter is set. A stack (stacks.ts) sits in the group of its most urgent member, where that member's group order places its first member there, under the sorted column's order as under attention order; inside it, its members go by position
export const arrange = <R>(input: ArrangeInput<R>): Arrangement<R> => {
  const all = input.groups.flatMap((group) => group.rows)
  const matchedRows = all.filter(input.match)
  const groupOf = new Map<R, SourceGroup<R>>(input.groups.flatMap((group) => group.rows.map((row): [R, SourceGroup<R>] => [row, group])))
  const stacks = matchedStacks(input, matchedRows, groupOf)
  const order = (rows: R[]): R[] => input.sortValue === null ? rows : [...rows].sort(comparator(input.sortValue, input.dir))
  const source: readonly SourceGroup<R>[] = input.grouped
    ? input.groups
    : [{ key: 'all', label: 'All', sub: '', collapsible: false, rows: input.attention === undefined ? all : [...all].sort(input.attention) }]
  const groups = source.map((group): ShownGroup<R> => {
    const entries = entriesOf(order(group.rows.filter(input.match)), input.stacks, stacks, groupOf)
    return {
      key: group.key,
      label: group.label,
      sub: group.sub,
      collapsible: group.collapsible && !input.filtered,
      open: !group.collapsible || input.filtered || input.openGroups.has(`${input.table}:${group.key}`),
      rows: entries.flatMap((entry) => entry.kind === 'row' ? [entry.row] : entry.stack.members),
      entries,
      ...(input.grouped ? {} : { plain: true }),
    }
  })
  return { groups, total: all.length, matched: matchedRows.length }
}

// attention order for the flat open lists, as the server sorts within a group
export const openAttention: (a: OpenRow, b: OpenRow) => number = attentionOrder

// the filter bar's count
export const shownText = ({ total, matched }: { total: number, matched: number }): string =>
  matched === total ? plural(total, 'PR', 'PRs') : `${matched} of ${total} shown`

// reducers: each returns the next controls

const allOpen = (): Record<TableKey, boolean> => ({ mine: true, others: true, closed: true })

const opening = (targets: readonly TableKey[]): Record<TableKey, boolean> => ({ mine: targets.includes('mine'), others: targets.includes('others'), closed: targets.includes('closed') })

// targets are the sections the tile opens and controls; the rest collapse
// unsort names the tables whose manual column sort the tile clears, so the table shows attention order
type Preset = { targets: readonly TableKey[], apply: (filters: Filters) => Filters, range?: ClosedRangeKey, unsort?: readonly TableKey[] }

export const tilePresets: Record<TileKey, Preset> = {
  yourMove: { targets: ['others'], apply: (f) => ({ ...f, others: { ...f.others, status: 'yourMove' } }), unsort: ['others'] },
  mineChangesRequested: { targets: ['mine'], apply: (f) => ({ ...f, mine: { ...f.mine, status: 'changesRequested' } }) },
  // the group, not Merge = Ready, since an approved PR GitHub is still checking counts too
  mineReadyToMerge: { targets: ['mine'], apply: (f) => ({ ...f, mine: { ...f.mine, status: 'readyToMerge' } }) },
  waitingOnAuthor: { targets: ['others'], apply: (f) => ({ ...f, others: { ...f.others, status: 'waitingOnAuthor' } }) },
  closedToday: { targets: ['closed'], apply: (f) => f, range: 'today' },
  // the one tile that opens two sections: it shows every open PR whose own latest run is queued or running
  agentRuns: { targets: ['mine', 'others'], apply: (f) => ({ ...f, mine: { ...f.mine, inFlight: true }, others: { ...f.others, inFlight: true } }) },
}

// a tile clears every filter, the page search included, opens its section or sections and collapses the rest, and applies its preset; pressing the active tile again clears every filter and reopens all three sections
export const pressTile = (controls: Controls, tile: TileKey): Controls => {
  if (controls.tile === tile) return { ...controls, tile: null, filters: noFilters(), pageSearch: '', searchOpened: [], searchTouched: [], expanded: allOpen() }
  const preset = tilePresets[tile]
  const sort = { ...controls.sort }
  for (const table of preset.unsort ?? []) sort[table] = null
  return { ...controls, tile, sort, filters: preset.apply(noFilters()), pageSearch: '', searchOpened: [], searchTouched: [], expanded: opening(preset.targets), closedRange: preset.range ?? controls.closedRange }
}

// the page search changed: it releases a tile, as any filter does, and the sections follow it. matches counts the rows each section would show for the new text. A collapsed section with a match opens and is remembered; a section the search opened closes again when nothing in it matches any more, or the search is emptied
export const setPageSearch = (controls: Controls, pageSearch: string, matches: Record<TableKey, number>): Controls => {
  const expanded = { ...controls.expanded }
  const opened = new Set(controls.searchOpened)
  const searching = pageSearch.trim() !== ''
  const touched = new Set(searching ? controls.searchTouched : [])
  for (const table of ['mine', 'others', 'closed'] as const) {
    if (touched.has(table)) continue
    if (searching && matches[table] > 0) {
      if (!expanded[table]) opened.add(table)
      expanded[table] = true
    } else if (opened.has(table)) {
      opened.delete(table)
      expanded[table] = false
    }
  }
  return { ...controls, tile: null, pageSearch, expanded, searchOpened: [...opened], searchTouched: [...touched] }
}

// opening or closing a section by hand is the viewer's choice; the page search no longer owns it, and while the search has text it leaves the section alone
export const toggleSection = (controls: Controls, table: TableKey): Controls => ({
  ...controls,
  expanded: { ...controls.expanded, [table]: !controls.expanded[table] },
  searchOpened: controls.searchOpened.filter((key) => key !== table),
  searchTouched: controls.pageSearch.trim() === '' || controls.searchTouched.includes(table) ? controls.searchTouched : [...controls.searchTouched, table],
})

// a filter changed by hand releases the tile; the filters stay as they are
export const setFilter = <T extends TableKey>(controls: Controls, table: T, change: Partial<Filters[T]>): Controls => {
  // choosing Status = Your move from another status clears the Others' manual sort, as the tile does: Your move opens in its own order
  const enteringYourMove = table === 'others' && (change as Partial<Filters['others']>).status === 'yourMove' && controls.filters.others.status !== 'yourMove'
  return {
    ...controls,
    tile: null,
    sort: enteringYourMove ? { ...controls.sort, others: null } : controls.sort,
    filters: { ...controls.filters, [table]: { ...controls.filters[table], ...change } },
  }
}

export const clearFilters = (controls: Controls, table: TableKey): Controls => ({
  ...controls,
  tile: null,
  filters: { ...controls.filters, [table]: noFilters()[table] },
})

const sameChoice = (a: ClosedChoice, b: ClosedChoice): boolean =>
  typeof a === 'string' || typeof b === 'string' ? a === b : a.from === b.from && a.to === b.to

// the Closed range is the Closed tile's filter, so changing it by hand releases a tile too
export const setClosedRange = (controls: Controls, range: ClosedChoice): Controls =>
  sameChoice(range, controls.closedRange) ? controls : { ...controls, closedRange: range, tile: null }

// sorting, grouping and collapsing are not filters: the tile stays
export const cycleSort = (controls: Controls, table: TableKey, key: string): Controls => ({
  ...controls,
  sort: { ...controls.sort, [table]: nextSort(controls.sort[table], key) },
})

export const setGrouped = (controls: Controls, table: 'mine' | 'others', grouped: boolean): Controls => ({
  ...controls,
  grouped: { ...controls.grouped, [table]: grouped },
})
