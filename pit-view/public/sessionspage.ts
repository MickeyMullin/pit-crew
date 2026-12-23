// public/sessionspage.ts
// the Sessions tab (sessions.html, served at /sessions; section 14 of DESIGN.md, The Sessions tab and session lines). One page of GET /api/sessions?days=14 is read at load, whenever a filter or the page changes, and every 30 seconds while the page is in view; GET /api/work is read with it for the Work tab's count. The filters and the page are kept in the page's address. The filter bar is drawn once and the list under it on every read, so typing is never interrupted, and Copy puts a row's resume command on the clipboard
import type { SessionListPage } from '../src/sessionlines.ts'
import type { WorkList } from '../src/work.ts'
import { byId, h } from './dom.ts'
import { parseTimeFormat, setTimeFormat } from './format.ts'
import { drawWorkCount } from './nav.ts'
import { getJson } from './runapi.ts'
import { copyFromClick, focusedKey, latestReads, refocus } from './sessionline.ts'
import { addressFilter, countText, filterBar, filterProblem, noFilter, sessionsAddress, sessionsList, sessionsRoute, sessionWindowDays } from './sessionsview.ts'
import type { FilterName } from './sessionsview.ts'
import { mountSidebar } from './sidebar.ts'
import { mountStickyHeader } from './sticky.ts'
import { failText, readWorkList } from './workapi.ts'

const pollMs = 30_000
// how long after the last key a search or a number is asked for
const typingMs = 250

mountSidebar(document, 'sessions')

const main = byId('main')
const live = byId('agent-live')

const say = (text: string): void => {
  live.textContent = live.textContent === text ? `${text} ` : text
}

const opened = addressFilter(window.location.search)
const filter = opened.filter
let wanted = opened.page
// set from a changed filter until its answer is drawn: the pager on screen still counts the old filter's pages
let outdated = false
let answer: SessionListPage | null = null
let problem = ''
let work: WorkList | null = null
let typing: ReturnType<typeof setTimeout> | undefined
// a read is shown only while no newer one has begun, so a slow answer to an earlier filter never replaces a newer one
const reads = latestReads()

const list = h('div', { id: 'sessions-list' })
const bar = h('div', {}, filterBar(filter))
main.replaceChildren(h('h1', { class: 'work-page-title' }, 'Sessions', ' ', h('span', { class: 'muted' }, `· last ${sessionWindowDays} days`)), bar, list)

const draw = (): void => {
  drawWorkCount(document, work)
  // a redraw gives focus back to the control that had it, by its focus key; Next on the last page and Previous on the first are disabled, so focus goes to the other
  const focused = focusedKey(list, document.activeElement)
  list.replaceChildren(...sessionsList(answer, problem, filter, Date.now()))
  refocus(list, focused)
  if (focused === 'sessions-next' && answer !== null && answer.page >= answer.pages) refocus(list, 'sessions-previous')
  if (focused === 'sessions-previous' && answer !== null && answer.page <= 1) refocus(list, 'sessions-next')
}

// the address names the filters and the page, so a reload, and coming back from a work item, open the same ones; it replaces the entry in the history rather than adding one for each filter
const keepAddress = (): void => {
  const address = sessionsAddress(filter, wanted)
  if (address !== `${window.location.pathname}${window.location.search}`) window.history.replaceState(null, '', address)
}

const reload = async (announce = false): Promise<void> => {
  const latest = reads.begin()
  keepAddress()
  const refused = filterProblem(filter)
  if (refused !== null) {
    problem = refused
    draw()
    return
  }
  const route = sessionsRoute(filter, wanted)
  const [sessions, items] = await Promise.all([getJson<SessionListPage>(route), readWorkList()])
  // a filter changed since is about to be read for itself, and an answer to the one before it would undo the first page it starts from
  if (!latest() || sessionsRoute(filter, wanted) !== route) return
  if (sessions.ok && Array.isArray(sessions.value?.sessions)) {
    answer = sessions.value
    outdated = false
    // the server answers the last page for one past it
    wanted = answer.page
    keepAddress()
    problem = ''
    if (announce) say(countText(answer))
  } else {
    problem = `The sessions could not be read: ${sessions.ok ? 'the answer was not a list of sessions' : failText(sessions)}`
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

const loadTimeFormat = async (): Promise<void> => {
  const config = await getJson<{ timeFormat?: unknown }>('/api/config')
  if (config.ok) setTimeFormat(parseTimeFormat(config.value.timeFormat))
}

main.addEventListener('input', (event) => {
  const field = event.target
  if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement)) return
  const name = field.getAttribute('data-sessions-filter') as FilterName | null
  // the checkbox is read on its change
  if (name !== null && name !== 'unlinked') changed(name, field.value, field instanceof HTMLSelectElement ? 0 : typingMs)
})

main.addEventListener('change', (event) => {
  const box = event.target
  if (box instanceof HTMLInputElement && box.getAttribute('data-sessions-filter') === 'unlinked') changed('unlinked', box.checked ? 'true' : '', 0)
})

main.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null
  if (copyFromClick(target, say)) return
  if (target?.closest('[data-sessions-clear]') != null) {
    Object.assign(filter, noFilter())
    wanted = 1
    outdated = true
    clearTimeout(typing)
    bar.replaceChildren(filterBar(filter))
    bar.querySelector<HTMLElement>('[data-sessions-filter]')?.focus()
    void reload(true)
    return
  }
  const button = target?.closest('[data-sessions-page]') ?? null
  if (button === null || outdated || button.getAttribute('disabled') !== null) return
  wanted = Math.max(1, Number(button.getAttribute('data-sessions-page')))
  clearTimeout(typing)
  void reload(true)
})

mountStickyHeader(byId('site-header'))
draw()
void loadTimeFormat()
void reload()

setInterval(() => {
  if (document.visibilityState !== 'hidden') void reload()
}, pollMs)
