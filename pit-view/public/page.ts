// public/page.ts
// the page's controls and its feed: the actions every control calls, the view and the patches taken in order, and the draw that follows each; public/app.ts creates it and adds the browser around it (the stream, the drawers, focus and scroll), and a test drives the same wiring on the fake document
import type { NewPrsResult, Patch, View } from '../src/poller.ts'
import type { ClosedAnswer } from '../src/derive.ts'
import { customFor, editDates, resolveChoice } from './closed.ts'
import type { CustomClosed } from './closed.ts'
import { clearFilters, cycleSort, pressTile, setClosedRange, setFilter, setGrouped, setPageSearch, toggleSection } from './filters.ts'
import type { ClosedDates, ClosedRangeKey, Controls, Filters, TileKey } from './filters.ts'
import { getNewResultMs, getNewText, idleGetNew } from './getnew.ts'
import type { GetNewState, GetNewTable } from './getnew.ts'
import { shownCounts } from './pagesearch.ts'
import { closedRangeOf, render } from './render.ts'
import type { Actions, Settings, UiState } from './render.ts'
import { emptyFeed, receivePatch, receiveView, restartFeed } from './state.ts'
import type { FeedStep } from './state.ts'
import type { Answer } from './runapi.ts'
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
  // reads the Closed section's own dates (GET /api/closed); without it, dates other than Today's and Yesterday's stay loading
  fetchClosed?: (dates: ClosedDates) => Promise<{ ok: true, answer: ClosedAnswer } | { ok: false, error: string }>
  // Get new on the Mine and Others' headings (POST /api/prs/new); without it, the buttons do nothing
  fetchNew?: () => Promise<Answer<NewPrsResult>>
  // runs once after ms, to take a Get new result away after a moment; setTimeout when left out
  later?: (run: () => void, ms: number) => void
}

// what the tables and filter bars call, and the header's page search
export type PageActions = Actions & { setPageSearch: (query: string) => void }

export type Page = {
  // the view as the patches taken so far leave it; null until the first view
  view: () => View | null
  actions: PageActions
  draw: () => void
  // the read of the Closed section's own dates for the view's repository, or null
  custom: () => CustomClosed | null
  // what each Get new button shows now
  getNew: () => GetNewState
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
  // the Closed section's own dates as last read; asked numbers each read, so only the newest one's answer is kept
  let custom: CustomClosed | null = null
  let asked = 0
  // Get new: each heading's button, and a number per press so only the newest press of a button may take its result away
  const getNew = idleGetNew()
  const pressed: Record<GetNewTable, number> = { mine: 0, others: 0 }
  const later = options.later ?? ((run: () => void, ms: number): void => {
    setTimeout(run, ms)
  })

  const draw = (): void => {
    const view = feed.view
    if (view === null) return
    const after = options.around()
    render({ view, ui, settings: options.settings(), nowMs: options.nowMs(), custom, getNew }, actions)
    after(view)
  }

  // reads the viewer's own dates when the section shows them and has not read them for this repository, and reads dates that
  // reach today again once the view holds a closed search newer than the one they were read beside, since a PR may have closed
  // since; that holds whether the search came while they showed or while Today or Yesterday did. A read that failed is tried
  // again, whatever its dates, when the viewer chooses the range again (chosen) or a newer closed search arrives, and never on
  // every patch. A read again keeps the rows it has until it answers; a read for other dates, or after a failure, shows the
  // table loading
  const readCustom = (chosen: boolean): void => {
    const view = feed.view
    const fetchClosed = options.fetchClosed
    if (view === null || fetchClosed === undefined) return
    const resolved = resolveChoice(view.closed, ui.closedRange)
    if (resolved.key !== 'custom') return
    const { dates } = resolved
    const searched = view.sync.sections.closed.fetchedAt
    const held = customFor(custom, view.repo, dates)
    const reachesToday = dates.to === '' || dates.to >= view.closed.today.fromDay
    const failed = held?.state === 'failed'
    const again = failed ? chosen || held.searched !== searched : reachesToday && held?.searched !== searched
    if (held !== null && !again) return
    asked += 1
    const ticket = asked
    const repo = view.repo
    custom = held === null || failed ? { repo, dates, searched, state: 'loading', answer: null, error: null } : { ...held, searched }
    void fetchClosed(dates).then((result) => {
      if (ticket !== asked) return
      custom = result.ok
        ? { repo: result.answer.repo, dates, searched, state: 'ready', answer: result.answer, error: null }
        : { repo, dates, searched, state: 'failed', answer: null, error: result.error }
      draw()
    })
  }

  // a reducer from filters.ts applied to this page's controls, then a redraw
  const update = (next: Controls): void => {
    const before = ui.closedRange
    Object.assign(ui, next)
    readCustom(ui.closedRange !== before)
    draw()
  }

  const actions: PageActions = {
    pressTile: (tile: TileKey): void => update(pressTile(ui, tile)),
    // switches locally between the two cached ranges, filling the date fields with their days; releases a tile only when the range changes
    setRange: (range: ClosedRangeKey): void => update(setClosedRange(ui, range)),
    // a date field changed: the range becomes the dates the two fields hold, read from the server unless they are Today's or Yesterday's days. A date before 1970, which a year being typed digit by digit passes through, changes nothing
    setDate: (field: 'from' | 'to', value: string): void => {
      const view = feed.view
      if (view === null || (value !== '' && !(/^\d{4}-\d{2}-\d{2}$/.test(value) && value >= '1970-01-01'))) return
      update(setClosedRange(ui, editDates(resolveChoice(view.closed, ui.closedRange).dates, field, value)))
    },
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
      const counts = view === null ? { mine: 0, others: 0, closed: 0 } : shownCounts(view, closedRangeOf(view, ui, custom), ui.filters, query)
      update(setPageSearch(ui, query, counts))
    },
    toggleSection: (table: TableKey): void => update(toggleSection(ui, table)),
    // one request for both tables, whatever the page's pause or idle; the rows arrive as a patch on the event stream, so the answer only says how many of this table's PRs were new. A press while this button's own request runs does nothing
    getNew: (table: GetNewTable): void => {
      const fetchNew = options.fetchNew
      if (fetchNew === undefined || getNew[table].running) return
      pressed[table] += 1
      const press = pressed[table]
      getNew[table] = { running: true, result: null }
      draw()
      void fetchNew().then((answer) => {
        const result = getNewText(table, answer)
        getNew[table] = { running: false, result }
        draw()
        if (result.failed) return
        later(() => {
          if (pressed[table] !== press || getNew[table].running) return
          getNew[table] = { running: false, result: null }
          draw()
        }, getNewResultMs)
      })
    },
    toggleGroup: (table: TableKey, key: string): void => {
      const id = `${table}:${key}`
      if (ui.openGroups.has(id)) ui.openGroups.delete(id)
      else ui.openGroups.add(id)
      draw()
    },
  }

  const take = (step: FeedStep): void => {
    feed = step.feed
    if (step.render) {
      // a view of another repository reads the dates again for it, and a new closed search re-reads dates that reach today
      readCustom(false)
      draw()
    }
    if (step.refetch) options.refetch()
  }

  return {
    view: () => feed.view,
    // a read made for another repository than the view's is not this page's
    custom: () => custom !== null && custom.repo === feed.view?.repo ? custom : null,
    getNew: () => getNew,
    actions,
    draw,
    takeView: (view) => take(receiveView(feed, view)),
    takePatch: (patch) => take(receivePatch(feed, patch)),
    restart: () => {
      feed = restartFeed(feed)
    },
  }
}
