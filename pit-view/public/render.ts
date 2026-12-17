// public/render.ts
// draws a frame: the header, the offline banner, the summary tiles, the changes-requested
// banner and the three sections, each table filtered, grouped and sorted by this page's own controls, then the Actions section below them
import type { ClosedRange, ClosedRow, MineRow, OtherRow } from '../src/derive.ts'
import type { View } from '../src/poller.ts'
import { fixStart } from './agent.ts'
import { changesRequestedHref } from './anchors.ts'
import { icons } from './cells.ts'
import { closedSummary, customFor, customRange, cycleLimitNote, limitNote, mondayNote, rangeButtons, resolveChoice } from './closed.ts'
import type { CustomClosed } from './closed.ts'
import { byId, h, newTab, setText, svg, sync } from './dom.ts'
import type { Part } from './dom.ts'
import { renderFilterBar } from './filterbar.ts'
import type { FilterBarActions, SelectModel } from './filterbar.ts'
import {
  arrange, authorOptions, isFiltered, matchesClosed, matchesMine, matchesOthers, mineIssueOptions, mineMergeOptions, openAttention, queryTerms,
  othersIssueOptions, othersMergeOptions, outcomeOptions, selfReviewOptions, shownText, statusOptions,
} from './filters.ts'
import type { Arrangement, ClosedRangeKey, Controls, TileKey } from './filters.ts'
import { formatAge } from './format.ts'
import type { GetNewState, GetNewTable } from './getnew.ts'
import { emptyMessage, hiddenHits, highlighted, hitsLine, matchesPage, searchTerms } from './pagesearch.ts'
import { safeHref } from './safeurl.ts'
import { countRunsInFlight, openRows } from './state.ts'
import { sweepHeaderModel } from './sweepview.ts'
import { offlineBadge, offlineBanner, sectionMarker, syncStatus, tableState } from './status.ts'
import type { SyncStatus } from './status.ts'
import { stackPlan } from './stacks.ts'
import { closedColumns, countText, mineColumns, openFreshness, othersColumns, renderTable, stackHead } from './tables.ts'
import type { CellContext, Column, TableKey } from './tables.ts'
import { drawWorkflows } from './workflowsection.ts'

export type Density = 'comfortable' | 'compact'

// the parts of the config the page reads; everything else arrives in the view
export type Settings = { density: Density, showAgentColumn: boolean, idleMinutes: number }

// this page's own state: none of it is part of the view, and only paused outlives a reload, idle
// never; filters, sort, grouping and the active tile live in memory (Controls in filters.ts)
export type UiState = Controls & {
  // collapsible groups the viewer opened, as 'mine:drafts', 'others:bots', and 'others:drafts', and stacks the viewer opened, as 'others:stack-110'
  openGroups: Set<string>
  paused: boolean
  // no user activity for idleMinutes; the server counts the page as not active
  idle: boolean
}

export type Actions = FilterBarActions & {
  toggleSection: (table: TableKey) => void
  toggleGroup: (table: TableKey, key: string) => void
  sortBy: (table: TableKey, key: string) => void
  pressTile: (tile: TileKey) => void
  setRange: (range: ClosedRangeKey) => void
  // a Closed date field changed: YYYY-MM-DD, or empty for no bound on that side
  setDate: (field: 'from' | 'to', value: string) => void
  // Get new on the Mine or Others' heading
  getNew: (table: GetNewTable) => void
}

// custom is the read of the Closed section's own dates, which the page keeps (public/page.ts)
// getNew is what the Get new buttons show (public/page.ts keeps it); left out, they show nothing running and no result
export type Frame = { view: View, ui: UiState, settings: Settings, nowMs: number, custom?: CustomClosed | null, getNew?: GetNewState }

// the sync status as the header shows it: the clock icon and the short words, hidden from screen readers, then the full words for them, which are its tooltip too; rebuilt only when either changes
const syncSigs = new WeakMap<HTMLElement, string>()

export const drawSyncStatus = (element: HTMLElement, status: SyncStatus): void => {
  const sig = JSON.stringify([status.shown, status.text])
  if (syncSigs.get(element) === sig) return
  syncSigs.set(element, sig)
  const { before, clock, after } = status.shown
  element.replaceChildren(
    h('span', { class: 'sync-shown', 'aria-hidden': 'true' }, before === '' ? null : before, clock ? svg(icons.clock, { size: 12, className: 'sync-clock' }) : null, after === '' ? null : after),
    h('span', { class: 'sr-only' }, status.text),
  )
  element.title = status.text
}

const header = (frame: Frame): void => {
  const { view, ui, nowMs } = frame
  const repo = byId('repo-name')
  setText(repo, view.repo)
  const status = syncStatus(view.sync, { paused: ui.paused, idle: ui.idle, nowMs })
  const text = byId('sync-status')
  drawSyncStatus(text, status)
  text.dataset.tone = status.tone
  byId('offline-badge').hidden = !offlineBadge(view.sync)
  const running = view.sync.cycle?.state === 'running'
  const refresh = byId('refresh')
  refresh.toggleAttribute('data-running', running)
  const search = byId<HTMLInputElement>('page-search')
  // typing already put the text there; a tile press or a clear changes it from outside
  if (search.value !== ui.pageSearch) search.value = ui.pageSearch
  byId('page-search-clear').hidden = ui.pageSearch === ''
  const pause = byId('pause')
  const label = ui.paused ? 'Resume updates' : 'Pause updates'
  if (pause.getAttribute('aria-label') !== label) {
    pause.setAttribute('aria-pressed', String(ui.paused))
    pause.setAttribute('aria-label', label)
    pause.title = label
    pause.replaceChildren(svg(ui.paused ? icons.play : icons.pause, { size: 14, fill: true }))
  }
}

// the amber strip while the latest cycle has failed; the sync region announces the change, so
// the strip itself stays quiet and its ticking age is never read out
const renderOffline = (frame: Frame): void => {
  const slot = byId('offline-banner')
  const banner = offlineBanner(frame.view.sync, { paused: frame.ui.paused, nowMs: frame.nowMs })
  slot.hidden = banner === null
  sync(slot, banner === null ? [] : [{
    key: 'banner',
    sig: JSON.stringify(banner),
    build: () => h('div', { class: 'banner-offline', role: 'status', 'aria-live': 'off' },
      svg(icons.offline, { size: 16, stroke: '2.2', className: 'offline-icon' }),
      h('span', { class: 'offline-lead' }, banner.lead),
      h('span', {}, banner.detail)),
  }])
}

type TileTone = 'blue' | 'red' | 'green' | 'gray' | 'purple'
type Tile = { key: TileKey, count: number, label: string, sub: string, tone: TileTone, alarm: boolean, targets: readonly TableKey[] }

// each tile is a filter preset (filters.ts, tilePresets); the section it targets is its id
export const tiles = (view: View, nowMs: number): Tile[] => {
  const t = view.tiles
  const detail = t.mineChangesRequestedDetail
  const previous = t.closedPrevious
  return [
    { key: 'yourMove', count: t.yourMove, label: 'Your move', sub: 'others\' PRs waiting on your review', tone: 'blue', alarm: false, targets: ['others'] },
    {
      key: 'mineChangesRequested',
      count: t.mineChangesRequested,
      label: 'Changes requested on yours',
      sub: detail === null ? 'nothing to address' : `#${detail.number} · ${detail.by}, ${formatAge(detail.at, nowMs)} ago`,
      // red only while there is something to address
      tone: t.mineChangesRequested > 0 ? 'red' : 'gray',
      alarm: t.mineChangesRequested > 0,
      targets: ['mine'],
    },
    { key: 'mineReadyToMerge', count: t.mineReadyToMerge, label: 'Yours ready to merge', sub: 'approved, green, no conflicts', tone: 'green', alarm: false, targets: ['mine'] },
    { key: 'waitingOnAuthor', count: t.waitingOnAuthor, label: 'Waiting on author', sub: 'conflicts, changes requested, no push since your review, or not requested of you', tone: 'gray', alarm: false, targets: ['others'] },
    {
      key: 'closedToday',
      count: t.closedToday,
      label: 'Closed today',
      sub: `${previous.count} ${previous.label} · ${previous.merged} merged, ${previous.closed} closed`,
      tone: 'purple',
      alarm: false,
      targets: ['closed'],
    },
    // counted on the client from the rows the tables hold, so it follows every row patch (the server's tiles do not carry it)
    { key: 'agentRuns', count: countRunsInFlight(openRows(view)), label: 'Agent runs', sub: 'runs in flight right now', tone: 'blue', alarm: false, targets: ['mine', 'others'] },
  ]
}

const renderTiles = (frame: Frame, actions: Actions): void => {
  sync(byId('tiles'), tiles(frame.view, frame.nowMs).map((tile): Part => {
    const pressed = frame.ui.tile === tile.key
    const sub = pressed ? 'showing only these · click to show all' : tile.sub
    return {
      key: tile.key,
      sig: JSON.stringify([tile, pressed]),
      build: () => {
        const button = h('button', {
          type: 'button',
          class: `tile tile-${tile.tone}${tile.alarm ? ' tile-alarm' : ''}`,
          'aria-pressed': String(pressed),
          'aria-controls': tile.targets.join(' '),
          'data-target': tile.targets.join(' '),
          'data-focus-key': `tile:${tile.key}`,
        },
        h('span', { class: 'tile-count' }, String(tile.count)),
        h('span', { class: 'tile-label' }, tile.label),
        h('span', { class: 'tile-sub' }, sub))
        button.addEventListener('click', () => actions.pressTile(tile.key))
        return button
      },
    }
  }))
}

// the red call-out above Mine: announced as an alert only when it first appears, never per patch
const renderBanner = (frame: Frame, terms: readonly string[]): void => {
  const slot = byId('mine-banner')
  const all = frame.view.mine.groups.find((group) => group.key === 'changesRequested')?.rows ?? []
  // the page search hides the entries it does not match; the banner element stays, so it is not announced again when they return
  const page = matchesPage(terms)
  const rows = all.filter(page)
  if (all.length > 0 && rows.length === 0) {
    slot.hidden = true
    const list = slot.querySelector('.banner-list')
    if (list !== null) sync(list, [])
    return
  }
  if (rows.length === 0) {
    slot.replaceChildren()
    slot.hidden = true
    return
  }
  const entries = rows.map((row): Part => {
    const who = row.changesRequested?.alias ?? 'A reviewer'
    const age = row.changesRequested === null ? null : formatAge(row.changesRequested.at, frame.nowMs)
    // the Fix session sits beside Open agent while the row offers one, available or not
    const fix = fixStart(row.agent) !== null
    const hits = hiddenHits(terms, row, { tickets: true, alias: false })
    const reviewHref = changesRequestedHref(row.changesRequested?.anchor, frame.view.repo, row.number, row.url)
    return {
      key: `pr-${row.number}`,
      sig: JSON.stringify([who, age, row.url, reviewHref, row.title, fix, terms, hits]),
      build: () => h('li', { class: 'banner-entry' },
        h('span', { class: 'banner-text' },
          h('span', { class: 'banner-lead' }, `${who} requested changes on `, h('a', { ...newTab, href: safeHref(row.url) }, highlighted(`#${row.number}`, terms)), age === null ? '' : ` · ${age} ago`),
          h('span', { class: 'banner-detail' }, highlighted(row.title, terms), hitsLine(hits, terms))),
        h('span', { class: 'banner-actions' },
          h('button', {
            type: 'button',
            class: 'button',
            'data-open-agent': row.number,
            'data-focus-key': `banner-open:${row.number}`,
            'aria-label': `Open agent for #${row.number}`,
          }, 'Open agent'),
          fix ? h('button', {
            type: 'button',
            class: 'button',
            'data-fix-session': row.number,
            'data-focus-key': `banner-fix:${row.number}`,
            'aria-label': `Fix session for #${row.number}`,
          }, 'Fix session') : null,
          h('a', { ...newTab, class: 'button button-danger', href: safeHref(reviewHref) }, 'Open review'))),
    }
  })
  let banner = slot.firstElementChild
  if (banner === null) {
    banner = h('div', { class: 'banner banner-changes', role: 'alert' }, svg(icons.alert, { size: 20, stroke: '2.2', className: 'banner-icon' }), h('ul', { class: 'banner-list' }))
    slot.appendChild(banner)
  } else {
    banner.removeAttribute('role')
  }
  slot.hidden = false
  const list = banner.querySelector('.banner-list')
  if (list !== null) sync(list, entries)
}

// the amber dot beside a stale section's counts, with its reason as tooltip and accessible name
const sectionFresh = (table: TableKey, frame: Frame): void => {
  const sections = frame.view.sync.sections
  const marker = sectionMarker(table === 'closed' ? sections.closed : sections.open, { paused: frame.ui.paused, nowMs: frame.nowMs })
  sync(byId(`${table}-fresh`), marker === null ? [] : [{
    key: 'dot',
    sig: marker.tip,
    build: () => h('span', { class: 'fresh-dot', role: 'img', 'aria-label': `${tableNames[table]}: ${marker.tip}`, title: marker.tip }),
  }])
}

const sectionChrome = (table: TableKey, frame: Frame, count: string, actions: Actions): void => {
  sectionFresh(table, frame)
  const expanded = frame.ui.expanded[table]
  const toggle = byId(`${table}-toggle`)
  toggle.setAttribute('aria-expanded', String(expanded))
  if (toggle.dataset.wired === undefined) {
    toggle.dataset.wired = ''
    toggle.addEventListener('click', () => actions.toggleSection(table))
  }
  byId(`${table}-body`).hidden = !expanded
  setText(byId(`${table}-count`), count)
}

// Get new beside the Mine or Others' counts: a button of its own, outside the disclosure, so pressing it never collapses the section. While its own request runs it is disabled with aria-disabled and aria-busy, which keep it focusable so focus is not lost, and a press then does nothing (public/page.ts); its result shows beside it in a status region
const getNewControls = (table: GetNewTable, frame: Frame, actions: Actions): void => {
  const shown = frame.getNew?.[table] ?? { running: false, result: null }
  const button = byId<HTMLButtonElement>(`${table}-get-new`)
  if (button.dataset.wired === undefined) {
    button.dataset.wired = ''
    button.addEventListener('click', () => actions.getNew(table))
  }
  for (const name of ['aria-disabled', 'aria-busy']) {
    if (shown.running) button.setAttribute(name, 'true')
    else button.removeAttribute(name)
  }
  const result = byId(`${table}-get-new-result`)
  setText(result, shown.result?.text ?? '')
  if (shown.result?.failed === true) result.dataset.failed = ''
  else delete result.dataset.failed
}

const tableNames: Record<TableKey, string> = { mine: 'Mine', others: 'Others\'', closed: 'Closed' }

// the sorted column's values, if the sort names a sortable column of this table
const sortOf = <R>(table: TableKey, columns: readonly Column<R>[], ui: UiState) => {
  const sort = ui.sort[table]
  const value = sort === null ? undefined : columns.find((column) => column.key === sort.key)?.sort
  return { sortValue: value ?? null, dir: sort?.dir ?? 'asc' }
}

// the section heading while the page search is set: the rows shown of the rows held, and a plain word when the page search finds nothing in the section
const searchCount = (arranged: Arrangement<unknown>, pageMatches: number): string =>
  `${arranged.matched} of ${arranged.total}${pageMatches === 0 ? ' · no match' : ''}`

const filterBar = (table: TableKey, ui: UiState, arranged: Arrangement<unknown>, selects: SelectModel[], actions: Actions): void => {
  renderFilterBar(byId(`${table}-box`), {
    table,
    name: tableNames[table],
    query: ui.filters[table].query,
    selects,
    grouped: table === 'closed' ? null : ui.grouped[table],
    count: shownText(arranged),
    filtered: isFiltered(table, ui.filters),
  }, actions)
}

// the rows the Closed table shows: Today's or Yesterday's from the view, or those of the viewer's own dates once read
export const closedRangeOf = (view: View, ui: UiState, custom: CustomClosed | null = null): ClosedRange => {
  const resolved = resolveChoice(view.closed, ui.closedRange)
  return resolved.key === 'custom' ? customRange(customFor(custom, view.repo, resolved.dates), resolved.dates) : view.closed[resolved.key]
}

const datesWired = new WeakSet<HTMLElement>()

// Today / Yesterday in the Closed heading: a labeled group of toggle buttons; a rebuilt button gets focus back by its
// data-focus-key. Beside it the From and To dates, which show the range's days; a field being edited keeps what is typed
const renderRange = (frame: Frame, actions: Actions): void => {
  const resolved = resolveChoice(frame.view.closed, frame.ui.closedRange)
  sync(byId('closed-range'), rangeButtons(frame.view.closed, resolved.key).map((button): Part => ({
    key: button.key,
    sig: JSON.stringify(button),
    build: () => {
      const element = h('button', { type: 'button', class: 'segment', 'aria-pressed': String(button.pressed), title: button.tip, 'data-focus-key': `range:${button.key}` }, button.label)
      element.addEventListener('click', () => actions.setRange(button.key))
      return element
    },
  })))
  for (const field of ['from', 'to'] as const) {
    const input = byId<HTMLInputElement>(`closed-${field}`)
    if (!datesWired.has(input)) {
      datesWired.add(input)
      input.addEventListener('change', () => actions.setDate(field, input.value))
    }
    if (document.activeElement !== input && input.value !== resolved.dates[field]) input.value = resolved.dates[field]
  }
  const notes = [
    mondayNote(frame.view.closed),
    resolved.key === 'custom' ? limitNote(customFor(frame.custom ?? null, frame.view.repo, resolved.dates)) : cycleLimitNote(frame.view.closed, resolved.key),
  ].filter((note) => note !== null)
  const slot = byId('closed-note')
  setText(slot, notes.join(' '))
  slot.hidden = notes.length === 0
}

export const render = (frame: Frame, actions: Actions): void => {
  const { view, ui, settings, nowMs } = frame
  document.body.dataset.density = settings.density
  header(frame)
  renderOffline(frame)
  renderTiles(frame, actions)
  const terms = searchTerms(ui.pageSearch)
  const searching = terms.length > 0
  const page = matchesPage(terms)
  const ctx = (query: string): CellContext => ({ view, nowMs, paused: ui.paused, terms, queryTerms: queryTerms(query) })
  const range = closedRangeOf(view, ui, frame.custom ?? null)
  const resolved = resolveChoice(view.closed, ui.closedRange)
  const custom = resolved.key === 'custom' ? customFor(frame.custom ?? null, view.repo, resolved.dates) : null
  const freshness = openFreshness(view)
  const openTable = tableState(view.sync.sections.open, view.sync, ui.paused)

  const { mine: mineFilters, others: othersFilters, closed: closedFilters } = ui.filters

  renderBanner(frame, terms)
  const mineCols = mineColumns(settings.showAgentColumn)
  const mine = arrange<MineRow>({
    table: 'mine',
    groups: view.mine.groups,
    match: (row) => matchesMine(mineFilters)(row) && page(row),
    ...sortOf('mine', mineCols, ui),
    grouped: ui.grouped.mine,
    filtered: isFiltered('mine', ui.filters) || searching,
    openGroups: ui.openGroups,
    attention: openAttention,
    stacks: stackPlan(view.mine.groups.flatMap((group) => group.rows)),
  })
  const minePage = searching ? view.mine.groups.flatMap((group) => group.rows).filter(page).length : null
  sectionChrome('mine', frame, searching ? searchCount(mine, minePage ?? 0) : countText('mine', view, range), actions)
  getNewControls('mine', frame, actions)
  filterBar('mine', ui, mine, [
    { field: 'status', label: 'Filter Mine by status group', value: mineFilters.status, options: statusOptions(view.mine.groups) },
    { field: 'issues', label: 'Filter Mine by issue', value: mineFilters.issues, options: mineIssueOptions },
    { field: 'selfReview', label: 'Filter Mine by self-review', value: mineFilters.selfReview, options: selfReviewOptions },
    { field: 'merge', label: 'Filter Mine by merge state', value: mineFilters.merge, options: mineMergeOptions },
  ], actions)
  renderTable<MineRow>(byId<HTMLTableElement>('mine-table'), {
    table: 'mine',
    columns: mineCols,
    groups: mine.groups,
    ctx: ctx(mineFilters.query),
    state: openTable,
    emptyText: emptyMessage(mine.total, mine.matched, minePage, 'You have no open PRs.'),
    numberOf: (row) => row.number,
    rowClass: (row) => row.group === 'changesRequested' ? 'row row-changes' : 'row',
    freshnessOf: freshness,
    onToggleGroup: (key) => actions.toggleGroup('mine', key),
    stackHead: (stack) => stackHead('mine', mineCols.length, stack, (key) => actions.toggleGroup('mine', key)),
    sort: ui.sort.mine,
    onSort: (key) => actions.sortBy('mine', key),
  })

  const othersCols = othersColumns(settings.showAgentColumn)
  const others = arrange<OtherRow>({
    table: 'others',
    groups: view.others.groups,
    match: (row) => matchesOthers(othersFilters)(row) && page(row),
    ...sortOf('others', othersCols, ui),
    grouped: ui.grouped.others,
    filtered: isFiltered('others', ui.filters) || searching,
    openGroups: ui.openGroups,
    attention: openAttention,
    stacks: stackPlan(view.others.groups.flatMap((group) => group.rows)),
  })
  const othersPage = searching ? view.others.groups.flatMap((group) => group.rows).filter(page).length : null
  sectionChrome('others', frame, searching ? searchCount(others, othersPage ?? 0) : countText('others', view, range), actions)
  getNewControls('others', frame, actions)
  filterBar('others', ui, others, [
    { field: 'status', label: 'Filter Others\' by status group', value: othersFilters.status, options: statusOptions(view.others.groups) },
    { field: 'author', label: 'Filter Others\' by author', value: othersFilters.author, options: authorOptions(view.others.groups.flatMap((group) => group.rows), othersFilters.author) },
    { field: 'issues', label: 'Filter Others\' by issue', value: othersFilters.issues, options: othersIssueOptions },
    { field: 'merge', label: 'Filter Others\' by merge state', value: othersFilters.merge, options: othersMergeOptions },
  ], actions)
  renderTable<OtherRow>(byId<HTMLTableElement>('others-table'), {
    table: 'others',
    columns: othersCols,
    groups: others.groups,
    ctx: ctx(othersFilters.query),
    state: openTable,
    emptyText: emptyMessage(others.total, others.matched, othersPage, 'No open PRs from anyone else.'),
    numberOf: (row) => row.number,
    rowClass: () => 'row',
    freshnessOf: freshness,
    onToggleGroup: (key) => actions.toggleGroup('others', key),
    stackHead: (stack) => stackHead('others', othersCols.length, stack, (key) => actions.toggleGroup('others', key)),
    // Run sweep and the latest sweep's state, in the bot group's header
    sweep: sweepHeaderModel(view.sweeps, nowMs),
    sort: ui.sort.others,
    onSort: (key) => actions.sortBy('others', key),
  })

  renderRange(frame, actions)
  const closedCols = closedColumns(range)
  const closed = arrange<ClosedRow>({
    table: 'closed',
    groups: [{ key: 'all', label: range.label, sub: '', collapsible: false, rows: range.rows }],
    match: (row) => matchesClosed(closedFilters)(row) && page(row),
    ...sortOf('closed', closedCols, ui),
    grouped: false,
    filtered: isFiltered('closed', ui.filters) || searching,
    openGroups: ui.openGroups,
  })
  const closedPage = searching ? range.rows.filter(page).length : null
  sectionChrome('closed', frame, searching ? searchCount(closed, closedPage ?? 0) : closedSummary(range), actions)
  filterBar('closed', ui, closed, [
    { field: 'author', label: 'Filter Closed by author', value: closedFilters.author, options: authorOptions(range.rows, closedFilters.author) },
    { field: 'outcome', label: 'Filter Closed by outcome', value: closedFilters.outcome, options: outcomeOptions },
  ], actions)
  renderTable<ClosedRow>(byId<HTMLTableElement>('closed-table'), {
    table: 'closed',
    columns: closedCols,
    groups: closed.groups,
    ctx: ctx(closedFilters.query),
    // the viewer's own dates are loading until their read answers, and a failed read says why where the rows would be
    state: resolved.key !== 'custom' ? tableState(view.sync.sections.closed, view.sync, ui.paused) : custom === null || custom.state === 'loading' ? 'loading' : 'ready',
    emptyText: custom?.state === 'failed'
      ? `Could not read these dates: ${custom.error ?? 'no answer'}`
      : emptyMessage(closed.total, closed.matched, closedPage, resolved.key === 'today' ? 'Nothing merged or closed yet today.' : 'Nothing merged or closed in this range.'),
    numberOf: (row) => row.number,
    rowClass: () => 'row',
    freshnessOf: () => null,
    onToggleGroup: () => {},
    sort: ui.sort.closed,
    onSort: (key) => actions.sortBy('closed', key),
  })

  // the Actions section, below the PR tables: it follows the repository in the view and none of the tables' filters, tiles, or page search
  drawWorkflows({
    toggle: byId('workflows-toggle'),
    body: byId('workflows-body'),
    count: byId('workflows-count'),
    fresh: byId('workflows-fresh'),
    table: byId<HTMLTableElement>('workflows-table'),
  }, view.workflows, { paused: ui.paused, nowMs })
}
