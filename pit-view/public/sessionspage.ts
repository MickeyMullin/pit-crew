// public/sessionspage.ts
// the Sessions tab (sessions.html, served at /sessions; section 14 of DESIGN.md, The Sessions tab and session lines). One page of GET /api/sessions?days=14 is read at load, whenever a filter, the page, or the page size changes, and every 30 seconds while the page is in view; GET /api/work is read with it for the Work tab's count. The filters, the page, and the open drawer are kept in the page's address. The filter bar and the pager are drawn once and the list between them on every read, so typing is never interrupted, and Copy puts a row's resume command on the clipboard. A click on a row, or its Open button, opens the PR page's own drawer on the session's PR, fed by GET /api/view, which is read before each open and every 10 seconds while the drawer is open. An open still being read is dropped once the drawer is closed or used, and one whose read fails says so and opens nothing
import type { View } from '../src/poller.ts'
import type { SessionListing, SessionListPage } from '../src/sessionlines.ts'
import type { WorkList } from '../src/work.ts'
import { byId, h, newTab } from './dom.ts'
import { createDrawer } from './drawer.ts'
import { parseTimeFormat, setTimeFormat } from './format.ts'
import { drawWorkCount } from './nav.ts'
import { plainRowOf } from './drawerview.ts'
import { createPager } from './pager.ts'
import { createReportPanel } from './reportpanel.ts'
import { selectsTextIn } from './rowclick.ts'
import { getJson, readToken } from './runapi.ts'
import { copyFromClick, focusedKey, latestReads, refocus } from './sessionline.ts'
import { addressFilter, countText, drawerPr, filterBar, filterProblem, githubPull, noFilter, openerKey, prSwitcher, sessionsAddress, sessionsList, sessionsRoute, sessionWindowDays } from './sessionsview.ts'
import type { FilterName, OpenDrawer } from './sessionsview.ts'
import { mountSidebar } from './sidebar.ts'
import { mountSlideOuts, slideOutsOf } from './slideout.ts'
import { findClosedRow, findOpenRow } from './state.ts'
import { mountStickyHeader } from './sticky.ts'
import { failText, readWorkList } from './workapi.ts'

const pollMs = 30_000
const viewPollMs = 10_000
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
// the same from a picked size, when only Previous and Next are behind
let resizing = false
// the open drawer, with the session it was opened from as last read; and the one the address asked for, until it has been opened or refused
let shown: { number: number, session: SessionListing | null } | null = null
let asked: OpenDrawer | null = opened.open ?? null
let view: View | null = null
// reads of the PRs are numbered as they begin, so one that answers after a later one has been taken is left
let viewsBegun = 0
let viewTaken = 0
// a pending open is dropped when a later one begins, the drawer closes, or it is switched to another PR
const opens = latestReads()
// the reads of the open drawer's session, from the list or on its own
const sessionReads = latestReads()
let answer: SessionListPage | null = null
let problem = ''
let work: WorkList | null = null
let typing: ReturnType<typeof setTimeout> | undefined
// a read is shown only while no newer one has begun, so a slow answer to an earlier filter never replaces a newer one
const reads = latestReads()

const list = h('div', { id: 'sessions-list' })
const bar = h('div', {}, filterBar(filter))
// why a drawer did not open
const notice = h('div', {})
const pager = createPager({
  name: 'sessions',
  label: 'Pages of sessions',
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
main.replaceChildren(h('p', { class: 'muted sessions-window' }, `Last ${sessionWindowDays} days`), notice, bar, list, pager.element)

const draw = (): void => {
  drawWorkCount(document, work)
  // a redraw gives focus back to the control that had it, by its focus key
  const focused = focusedKey(list, document.activeElement)
  list.replaceChildren(...sessionsList(answer, problem, filter, Date.now()))
  refocus(list, focused)
  pager.show(answer)
}

// the address names the filters, the page, and the open drawer, so a reload, a saved link, and coming back from a work item open the same ones; it replaces the entry in the history rather than adding one for each filter
const keepAddress = (): void => {
  const address = sessionsAddress(filter, wanted, shown === null ? asked : { number: shown.number, session: shown.session?.key ?? '' })
  if (address !== `${window.location.pathname}${window.location.search}`) window.history.replaceState(null, '', address)
}

// the held list to cut the page from: the one on screen, so Previous, Next, and a new size neither repeat nor skip a row when a session has become active since. A changed filter begins a new list, and so does the timed read of page 1, which is how new activity comes in; past page 1 the timed read keeps the rows where they are
const listFor = (timed: boolean): string => answer === null || outdated || (timed && wanted === 1) ? '' : answer.list

// announce is false for the timed read and the first one, which nobody pressed anything for
const reload = async (announce = false): Promise<void> => {
  const latest = reads.begin()
  keepAddress()
  const refused = filterProblem(filter)
  if (refused !== null) {
    problem = refused
    draw()
    return
  }
  const held = listFor(!announce)
  const route = sessionsRoute(filter, wanted, pager.size(), held)
  const [sessions, items] = await Promise.all([getJson<SessionListPage>(route), readWorkList()])
  // a filter changed since is about to be read for itself, and an answer to the one before it would undo the first page it starts from
  if (!latest() || sessionsRoute(filter, wanted, pager.size(), held) !== route) return
  if (sessions.ok && Array.isArray(sessions.value?.sessions)) {
    answer = sessions.value
    outdated = false
    resizing = false
    void followSession(sessions.value.sessions)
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

// the open drawer's switcher follows what was just read of its session, which is read by its key when the page of results does not hold it; a failed read of it keeps what was read before
const followSession = async (listed: readonly SessionListing[]): Promise<void> => {
  const key = shown?.session?.key
  if (key === undefined) return
  const latest = sessionReads.begin()
  let read = listed.find((session) => session.key === key)
  if (read === undefined) {
    const one = await getJson<SessionListing>(`/api/sessions/${encodeURIComponent(key)}`)
    if (!latest() || !one.ok || one.value?.key !== key) return
    read = one.value
  }
  if (shown?.session?.key !== key) return
  shown.session = read
  drawer.update()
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

// ---- the PR page's drawer, for a session's PR ----

const reportPanel = createReportPanel({ root: byId('report-panel'), nowMs: () => Date.now(), say })

const drawer = createDrawer({
  root: byId('drawer'),
  token: readToken(document),
  nowMs: () => Date.now(),
  rowOf: (number) => view === null ? undefined : findOpenRow(view, number),
  closedOf: (number) => view === null ? undefined : findClosedRow(view, number),
  repo: () => view?.repo ?? '',
  viewer: () => view?.viewer.login ?? '',
  say,
  reports: reportPanel,
  sweepLink: () => null,
  openSweep: () => {},
  switcher: (number) => {
    const session = shown?.session ?? null
    if (session === null || session.prNumbers.length < 2 || !session.prNumbers.includes(number)) return null
    const repo = view?.repo ?? ''
    return {
      sig: JSON.stringify([session.key, number, repo, session.prNumbers, session.heldPrs]),
      build: () => prSwitcher(session, number, repo, (next, key) => void switchTo(next, key)),
    }
  },
  closed: () => {
    opens.begin()
    shown = null
    keepAddress()
  },
})

// false when the read failed and no later one has been taken, so what is held may be out of date
const loadView = async (): Promise<boolean> => {
  viewsBegun += 1
  const mine = viewsBegun
  const read = await getJson<View>('/api/view')
  if (mine < viewTaken) return true
  if (!read.ok || read.value === null) return false
  viewTaken = mine
  view = read.value
  try {
    drawer.update()
    reportPanel.refresh()
  } catch (error) {
    console.error('pit-view: the drawer could not update', error)
  }
  return true
}

// why a PR's drawer did not open, above the filters, with a link to it on GitHub
const refuseOpen = (number: number, why: string): void => {
  const href = githubPull(view?.repo ?? answer?.repo ?? '', number)
  notice.replaceChildren(h('p', { class: 'load-state', role: 'alert' }, `${why} `, href === null ? null : h('a', { ...newTab, href }, `#${number} on GitHub`)))
}

const unread = (number: number): string => `#${number} could not be opened: the pull requests could not be read.`

// an open or Closed row opens its own form; a PR Pit View only holds in its cache opens as one no longer open, under its title. False when there is nothing to show it from
const showDrawer = (number: number, session: SessionListing | null): boolean => {
  if (view === null) return false
  const listed = findOpenRow(view, number) !== undefined || findClosedRow(view, number) !== undefined
  const held = session?.heldPrs.find((pr) => pr.number === number)
  if (!listed && held === undefined) return false
  shown = { number, session }
  asked = null
  notice.replaceChildren()
  drawer.open(number, { key: openerKey(session?.key ?? ''), number }, undefined, listed ? undefined : { title: held?.title ?? null })
  keepAddress()
  return true
}

// the PRs are read before each open, so a page left alone never opens from old rows; of clicks that come while they are read, only the newest opens, and none once the drawer has since been closed or put to use
const openPr = async (number: number, session: SessionListing): Promise<void> => {
  const latest = opens.begin()
  asked = null
  notice.replaceChildren()
  keepAddress()
  const read = await loadView()
  // a confirmation opened since the click is what the owner is doing now, and a request or text not sent holds the drawer as it would against the click itself
  if (!latest() || drawer.asking() || !slideOutsOf(document).free('drawer')) return
  if (!read || !showDrawer(number, session)) refuseOpen(number, unread(number))
}

const toggle = (session: SessionListing): void => {
  const number = drawerPr(session)
  // a drawer whose request is on its way, or that holds text not sent, keeps its place, and one with a confirmation open loses only that
  if (number === null || !slideOutsOf(document).makeWay('drawer')) return
  if (drawer.isOpen() && shown?.session?.key === session.key) return drawer.close()
  void openPr(number, session)
}

// another of the session's PRs in the same drawer, unless it must stay as it is
const switchTo = (number: number, key: string): void => {
  const session = shown?.session ?? null
  if (session === null || !slideOutsOf(document).free('drawer')) return
  opens.begin()
  if (!showDrawer(number, session)) return
  const control = byId('drawer').querySelector<HTMLButtonElement>(`[data-focus-key="${key}"]`)
  drawer.focusKey(control?.disabled === true ? 'switch-pr' : key, true)
}

// the drawer the address named, opened once the PRs are read, with the session it names; without one, the newest linked to the PR
const openAsked = async (): Promise<void> => {
  const wantedDrawer = asked
  if (wantedDrawer === null) return
  const latest = opens.begin()
  const { number, session: key } = wantedDrawer
  const [read, viewRead] = await Promise.all([
    key === '' ? getJson<{ sessions?: SessionListing[] }>(`/api/sessions?pr=${number}`) : getJson<SessionListing>(`/api/sessions/${encodeURIComponent(key)}`),
    loadView(),
  ])
  if (!latest()) return
  const found = !read.ok || read.value === null ? null : 'key' in read.value ? read.value : read.value.sessions?.[0] ?? null
  if (viewRead && showDrawer(number, found !== null && found.prNumbers.includes(number) ? found : null)) return
  asked = null
  refuseOpen(number, viewRead ? `Pit View holds no details for #${number}.` : unread(number))
  keepAddress()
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
  // the row's own button, or a click on the row off its links, controls, and resume command that selected no text
  const row = target === null || event.defaultPrevented || (event.button ?? 0) !== 0 ? null
    : target.closest('.session-open')?.closest<HTMLElement>('tr[data-session]')
      ?? (target.closest('code') === null ? plainRowOf<HTMLElement>(target) : null)
  if (row != null) {
    const session = answer?.sessions.find((each) => each.key === row.dataset.session)
    if (session !== undefined && (target?.closest('.session-open') != null || !selectsTextIn(row))) toggle(session)
    return
  }
  if (target?.closest('[data-sessions-clear]') != null) {
    Object.assign(filter, noFilter())
    wanted = 1
    outdated = true
    clearTimeout(typing)
    bar.replaceChildren(filterBar(filter))
    bar.querySelector<HTMLElement>('[data-sessions-filter]')?.focus()
    void reload(true)
  }
})

// Escape and a press outside, for the drawer and the report panel; last, so what opens over them takes Escape first
mountSlideOuts(document)

mountStickyHeader(byId('site-header'))
draw()
void loadTimeFormat()
void reload()
void openAsked()

setInterval(() => {
  if (document.visibilityState !== 'hidden') void reload()
}, pollMs)
setInterval(() => {
  if (document.visibilityState === 'hidden' || !drawer.isOpen()) return
  reportPanel.refresh()
  void loadView()
}, viewPollMs)
