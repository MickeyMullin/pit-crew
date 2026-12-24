// public/reportspage.ts
// the Reports page (reports.html, served at /reports; section 14 of DESIGN.md, The Reports page). GET /api/reports is read at load, whenever a filter, the page, or the page size changes, and every 30 seconds while the page is in view; GET /api/work is read with it for the Work tab's count. The filter bar is drawn once and the list under it on every read, so typing is never interrupted. Open shows a report read-only in the report panel; nothing here posts, edits, or deletes
import type { ReportPage } from '../src/reportlist.ts'
import type { WorkList } from '../src/work.ts'
import { byId, h } from './dom.ts'
import { parseTimeFormat, setTimeFormat } from './format.ts'
import { drawWorkCount } from './nav.ts'
import { createPager } from './pager.ts'
import { createReportPanel } from './reportpanel.ts'
import type { OpenReport } from './reportentries.ts'
import { countText, filterBar, noFilter, prProblem, reportsList, reportsRoute } from './reportsview.ts'
import type { FilterName } from './reportsview.ts'
import { getJson } from './runapi.ts'
import { focusedKey, latestReads, refocus } from './sessionline.ts'
import { mountSidebar } from './sidebar.ts'
import { mountSlideOuts } from './slideout.ts'
import { mountStickyHeader } from './sticky.ts'
import { failText, readWorkList } from './workapi.ts'

const pollMs = 30_000
// how long after the last key a search or a PR number is asked for
const typingMs = 250

mountSidebar(document, 'reports')

const main = byId('main')
const live = byId('agent-live')

const say = (text: string): void => {
  live.textContent = live.textContent === text ? `${text} ` : text
}

const filter = noFilter()
let wanted = 1
// set from a changed filter until its answer is drawn: the pager on screen still counts the old filter's pages
let outdated = false
// the same from a picked size, when only Previous and Next are behind
let resizing = false
let answer: ReportPage | null = null
let problem = ''
let work: WorkList | null = null
let typing: ReturnType<typeof setTimeout> | undefined
// a read is shown only while no newer one has begun, so a slow answer to an earlier filter never replaces a newer one
const reads = latestReads()

const list = h('div', { id: 'reports-list' })
const bar = h('div', {}, filterBar(filter))
const pager = createPager({
  name: 'reports',
  label: 'Pages of reports',
  turn: (page) => {
    if (outdated || resizing) return
    wanted = Math.max(1, page)
    clearTimeout(typing)
    void reload(true)
  },
  resize: (page) => {
    wanted = outdated ? 1 : page
    resizing = true
    clearTimeout(typing)
    void reload(true)
  },
})
main.replaceChildren(bar, list, pager.element)

const panel = createReportPanel({ root: byId('report-panel'), nowMs: () => Date.now(), say })
const open: OpenReport = (opens, key) => panel.open(opens.name, key, opens.storedId)

const draw = (): void => {
  drawWorkCount(document, work)
  // a redraw gives focus back to the control that had it, by its focus key
  const focused = focusedKey(list, document.activeElement)
  list.replaceChildren(...reportsList(answer, problem, filter, Date.now(), open))
  refocus(list, focused)
  pager.show(answer)
}

const reload = async (announce = false): Promise<void> => {
  const latest = reads.begin()
  const refused = prProblem(filter)
  if (refused !== null) {
    problem = refused
    draw()
    return
  }
  const route = reportsRoute(filter, wanted, pager.size())
  const [reports, items] = await Promise.all([getJson<ReportPage>(route), readWorkList()])
  // a filter changed since is about to be read for itself, and an answer to the one before it would undo the first page it starts from
  if (!latest() || reportsRoute(filter, wanted, pager.size()) !== route) return
  if (reports.ok && Array.isArray(reports.value?.entries)) {
    answer = reports.value
    outdated = false
    resizing = false
    // the server answers the last page for one past it
    wanted = answer.page
    problem = ''
    if (announce) say(countText(answer))
  } else {
    problem = `The reports could not be read: ${reports.ok ? 'the answer was not a list of reports' : failText(reports)}`
  }
  work = items.ok ? items.value : null
  draw()
}

// a changed filter starts from the first page
const changed = (name: FilterName, value: string, wait: number): void => {
  if (filter[name] === value) return
  filter[name] = value
  wanted = 1
  outdated = true
  clearTimeout(typing)
  typing = setTimeout(() => void reload(true), wait)
}

const filterOf = (event: Event): HTMLInputElement | HTMLSelectElement | null => {
  const target = event.target
  return (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) && target.getAttribute('data-reports-filter') !== null ? target : null
}

main.addEventListener('input', (event) => {
  const field = filterOf(event)
  if (field !== null) changed(field.getAttribute('data-reports-filter') as FilterName, field.value, field instanceof HTMLSelectElement ? 0 : typingMs)
})

main.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest('[data-reports-clear]') != null) {
    Object.assign(filter, noFilter())
    wanted = 1
    outdated = true
    clearTimeout(typing)
    bar.replaceChildren(filterBar(filter))
    bar.querySelector<HTMLElement>('[data-reports-filter]')?.focus()
    void reload(true)
  }
})

// Escape and a press outside, for the report panel
mountSlideOuts(document)

const loadTimeFormat = async (): Promise<void> => {
  const config = await getJson<{ timeFormat?: unknown }>('/api/config')
  if (!config.ok) return
  setTimeFormat(parseTimeFormat(config.value.timeFormat))
  draw()
}

mountStickyHeader(byId('site-header'))
draw()
void loadTimeFormat()
void reload()

setInterval(() => {
  if (document.visibilityState === 'hidden') return
  panel.refresh()
  void reload()
}, pollMs)
