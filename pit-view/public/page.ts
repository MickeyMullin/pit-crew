// public/page.ts
// the page's controls and its feed: the actions every control calls, the view and the patches taken in order, and the draw that follows each; public/app.ts creates it and adds the browser around it (the stream, the drawers, focus and scroll), and a test drives the same wiring on the fake document
import type { Patch, View } from '../src/poller.ts'
import { clearFilters, cycleSort, pressTile, setClosedRange, setFilter, setGrouped, setPageSearch, toggleSection } from './filters.ts'
import type { ClosedRangeKey, Controls, Filters, TileKey } from './filters.ts'
import { shownCounts } from './pagesearch.ts'
import { closedRangeOf, render } from './render.ts'
import type { Actions, Settings, UiState } from './render.ts'
import { emptyFeed, receivePatch, receiveView, restartFeed } from './state.ts'
import type { FeedStep } from './state.ts'
import type { TableKey } from './tables.ts'

export type PageOptions = {
  // the page's controls, kept in memory; the page changes them in place
  ui: UiState
  settings: () => Settings
  nowMs: () => number
  // runs before the tables are drawn and returns what runs after them, with the view just drawn
  around: () => (view: View) => void
  // a step found a gap in the patches: the view is fetched again
  refetch: () => void
}

// what the tables and filter bars call, and the header's page search
export type PageActions = Actions & { setPageSearch: (query: string) => void }

export type Page = {
  // the view as the patches taken so far leave it; null until the first view
  view: () => View | null
  actions: PageActions
  draw: () => void
  // the answer to /api/view
  takeView: (view: View) => void
  // a patch from the event stream, in the order it arrived
  takePatch: (patch: Patch) => void
  // the stream opened again or went down: patches wait for a fresh view
  restart: () => void
}

export const createPage = (options: PageOptions): Page => {
  const { ui } = options
  let feed = emptyFeed()

  const draw = (): void => {
    const view = feed.view
    if (view === null) return
    const after = options.around()
    render({ view, ui, settings: options.settings(), nowMs: options.nowMs() }, actions)
    after(view)
  }

  // a reducer from filters.ts applied to this page's controls, then a redraw
  const update = (next: Controls): void => {
    Object.assign(ui, next)
    draw()
  }

  const actions: PageActions = {
    pressTile: (tile: TileKey): void => update(pressTile(ui, tile)),
    // switches locally between the two cached ranges; releases a tile only when the range changes
    setRange: (range: ClosedRangeKey): void => update(setClosedRange(ui, range)),
    setQuery: (table: TableKey, query: string): void => update(setFilter(ui, table, { query })),
    // the select's options come from filters.ts, so its value is one of that field's own
    setSelect: (table: TableKey, field: string, value: string): void => update(setFilter(ui, table, { [field]: value } as Partial<Filters[TableKey]>)),
    setGrouped: (table: TableKey, grouped: boolean): void => {
      if (table !== 'closed') update(setGrouped(ui, table, grouped))
    },
    clear: (table: TableKey): void => update(clearFilters(ui, table)),
    sortBy: (table: TableKey, key: string): void => update(cycleSort(ui, table, key)),
    // the page search follows the view it was typed against, so sections open for what it finds now
    setPageSearch: (query: string): void => {
      const view = feed.view
      const counts = view === null ? { mine: 0, others: 0, closed: 0 } : shownCounts(view, closedRangeOf(view, ui), ui.filters, query)
      update(setPageSearch(ui, query, counts))
    },
    toggleSection: (table: TableKey): void => update(toggleSection(ui, table)),
    toggleGroup: (table: TableKey, key: string): void => {
      const id = `${table}:${key}`
      if (ui.openGroups.has(id)) ui.openGroups.delete(id)
      else ui.openGroups.add(id)
      draw()
    },
  }

  const take = (step: FeedStep): void => {
    feed = step.feed
    if (step.render) draw()
    if (step.refetch) options.refetch()
  }

  return {
    view: () => feed.view,
    actions,
    draw,
    takeView: (view) => take(receiveView(feed, view)),
    takePatch: (patch) => take(receivePatch(feed, patch)),
    restart: () => {
      feed = restartFeed(feed)
    },
  }
}
