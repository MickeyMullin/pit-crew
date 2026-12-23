// public/reportspage.ts
// the Reports page (reports.html, served at /reports; section 14 of DESIGN.md, The Reports page). GET /api/reports is read at load, whenever a filter or the page changes, and every 30 seconds while the page is in view; GET /api/work is read with it for the Work tab's count. The filter bar is drawn once and the list under it on every read, so typing is never interrupted. Open shows a report read-only in the report panel; nothing here posts, edits, or deletes
import type { ReportPage } from '../src/reportlist.ts'
import type { WorkList } from '../src/work.ts'
import { byId, h } from './dom.ts'
import { escapeApplies } from './drawerview.ts'
import { parseTimeFormat, setTimeFormat } from './format.ts'
import { loadInstance, showInstance, showSignOut, showVersion } from './instance.ts'
import { drawNav } from './nav.ts'
import { createReportPanel } from './reportpanel.ts'
import type { OpenReport } from './reportentries.ts'
import { countText, filterBar, noFilter, prProblem, reportsList, reportsRoute } from './reportsview.ts'
import type { FilterName } from './reportsview.ts'
import { getJson } from './runapi.ts'
import { focusedKey, latestReads, refocus } from './sessionline.ts'
import { mountStickyHeader } from './sticky.ts'
import { mountThemeToggle } from './theme.ts'
import { failText, readWorkList } from './workapi.ts'

const pollMs = 30_000
// how long after the last key a search or a PR number is asked for
const typingMs = 250

const main = byId('main')
const nav = byId('site-nav')
const live = byId('agent-live')

const say = (text: string): void => {
  live.textContent = live.textContent === text ? `${text} ` : text
}

const filter = noFilter()
let wanted = 1
let answer: ReportPage | null = null
let problem = ''
let work: WorkList | null = null
let typing: ReturnType<typeof setTimeout> | undefined
// a read is shown only while no newer one has begun, so a slow answer to an earlier filter never replaces a newer one
const reads = latestReads()

const list = h('div', { id: 'reports-list' })
const bar = h('div', {}, filterBar(filter))
main.replaceChildren(h('h1', { class: 'work-page-title' }, 'Reports'), bar, list)

const panel = createReportPanel({ root: byId('report-panel'), nowMs: () => Date.now(), onClosed: (key) => refocus(main, key), say })
const open: OpenReport = (opens, key) => panel.open(opens.name, key, opens.storedId)

const draw = (): void => {
  drawNav(nav, 'reports', work, true)
  // a redraw gives focus back to the control that had it, by its focus key; Next on the last page and Previous on the first are disabled, so focus goes to the other
  const focused = focusedKey(list, document.activeElement)
  list.replaceChildren(...reportsList(answer, problem, filter, Date.now(), open))
  refocus(list, focused)
  if (focused === 'reports-next' && answer !== null && answer.page >= answer.pages) refocus(list, 'reports-previous')
  if (focused === 'reports-previous' && answer !== null && answer.page <= 1) refocus(list, 'reports-next')
}

const reload = async (announce = false): Promise<void> => {
  const latest = reads.begin()
  const refused = prProblem(filter)
  if (refused !== null) {
    problem = refused
    draw()
    return
  }
  const route = reportsRoute(filter, wanted)
  const [reports, items] = await Promise.all([getJson<ReportPage>(route), readWorkList()])
  // a filter changed since is about to be read for itself, and an answer to the one before it would undo the first page it starts from
  if (!latest() || reportsRoute(filter, wanted) !== route) return
  if (reports.ok && Array.isArray(reports.value?.entries)) {
    answer = reports.value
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
    clearTimeout(typing)
    bar.replaceChildren(filterBar(filter))
    bar.querySelector<HTMLElement>('[data-reports-filter]')?.focus()
    void reload(true)
    return
  }
  const button = target?.closest('[data-reports-page]') ?? null
  if (button === null || button.getAttribute('disabled') !== null) return
  wanted = Math.max(1, Number(button.getAttribute('data-reports-page')))
  clearTimeout(typing)
  void reload(true)
})

// Escape closes the report panel, wherever focus is but a field of the page
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented || !panel.isOpen()) return
  const target = event.target instanceof Element ? event.target : null
  if (!escapeApplies({ tag: target?.tagName ?? '', editable: target instanceof HTMLElement && target.isContentEditable, inPanel: target?.closest('#report-panel') != null })) return
  event.preventDefault()
  panel.close()
})

const loadTimeFormat = async (): Promise<void> => {
  const config = await getJson<{ timeFormat?: unknown }>('/api/config')
  if (!config.ok) return
  setTimeFormat(parseTimeFormat(config.value.timeFormat))
  draw()
}

void loadInstance().then((info) => {
  if (info !== null) showInstance(info)
})
mountStickyHeader(byId('site-header'))
mountThemeToggle(byId<HTMLButtonElement>('theme'))
showSignOut(document)
showVersion(document)
draw()
void loadTimeFormat()
void reload()

setInterval(() => {
  if (document.visibilityState === 'hidden') return
  panel.refresh()
  void reload()
}, pollMs)
