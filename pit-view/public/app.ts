// public/app.ts
// the page: opens the event stream, then fetches the view, applies patches in order and draws;
// reports visibility, pause and idle; keeps focus, the hover card and scroll across every update
import type { Config } from '../src/config.ts'
import type { ClosedAnswer } from '../src/derive.ts'
import type { Patch, View } from '../src/poller.ts'
import { createAccountMenu } from './accountmenu.ts'
import { announcements } from './agent.ts'
import { tickTimers, updateAgentCells } from './agentcell.ts'
import { createAutoReviewLogPanel } from './autoreviewlog.ts'
import { openLoggedRun } from './autoreviewlogopen.ts'
import { createAutoReviewMenu } from './autoreviewmenu.ts'
import { byId, setText } from './dom.ts'
import { createDrawer } from './drawer.ts'
import { closeOnOutsidePress, escapeApplies } from './drawerview.ts'
import { initialControls } from './filters.ts'
import { parseTimeFormat, setTimeFormat } from './format.ts'
import { requestNew } from './getnew.ts'
import { createHoverCard } from './hovercard.ts'
import { createIdleTracker } from './idle.ts'
import { loadInstance, showInstance, showSignOut, showVersion } from './instance.ts'
import { createLive } from './live.ts'
import { openNotice } from './noticeopen.ts'
import { createNotices } from './notices.ts'
import { createPage } from './page.ts'
import { mountPrWork } from './prwork.ts'
import { slashApplies } from './pagesearch.ts'
import { createReportPanel } from './reportpanel.ts'
import { createQueueLogPanel } from './queuelog.ts'
import { createQueueMenu } from './queuemenu.ts'
import { createRouterLogPanel } from './routerlog.ts'
import { createRouterMenu } from './routermenu.ts'
import type { Settings, UiState } from './render.ts'
import { mountRowClicks } from './rowclick.ts'
import { getJson, readToken } from './runapi.ts'
import { findClosedRow, findOpenRow, openRows } from './state.ts'
import { lastUpdateOf, readLastUpdate, writeLastUpdate } from './schedule.ts'
import type { ScheduleStorage } from './schedule.ts'
import { configChannel } from './settings-form.ts'
import { syncStatus } from './status.ts'
import { createSweepDrawer, updateSweepAges } from './sweepdrawer.ts'
import { sweepAnnounceKey, sweepAnnouncement, sweepLinkFor } from './sweepview.ts'
import { mountStickyHeader } from './sticky.ts'
import { mountThemeToggle } from './theme.ts'

const pausedKey = 'pit-view.paused'

// sessionStorage keeps a reload paused while a new tab starts unpaused; unavailable means unpaused
const readPaused = (): boolean => {
  try {
    return window.sessionStorage.getItem(pausedKey) === '1'
  } catch {
    return false
  }
}

const writePaused = (paused: boolean): void => {
  try {
    if (paused) window.sessionStorage.setItem(pausedKey, '1')
    else window.sessionStorage.removeItem(pausedKey)
  } catch {
    // the page still pauses; only a reload forgets it
  }
}

const clientId = crypto.randomUUID()
// the view as page.ts holds it, with the patches taken so far applied; null until the first view
const feed = {
  get view(): View | null {
    return page.view()
  },
}
// the server's clock minus ours, from the latest view or patch, so ages agree with the server
let skewMs = 0
// the shipped defaults until the config loads
let settings: Settings = { density: 'comfortable', showAgentColumn: false, idleMinutes: 90 }
// filters, the page search, sort, grouping, and the active tile are kept in memory only: a reload starts clean
const ui: UiState = {
  ...initialControls(),
  openGroups: new Set(),
  paused: readPaused(),
  // never kept: a reload starts active
  idle: false,
}

const nowMs = (): number => Date.now() + skewMs
const visible = (): boolean => document.visibilityState === 'visible'

// the start of the newest cycle seen, kept in localStorage so a reload keeps the refresh schedule;
// written only when it changes
const scheduleStorage = (): ScheduleStorage => window.localStorage
let seenUpdate = readLastUpdate(scheduleStorage)
const keepLastUpdate = (view: View): void => {
  const at = lastUpdateOf(view.sync)
  if (at === null || at === seenUpdate) return
  seenUpdate = at
  writeLastUpdate(scheduleStorage, at)
}

const hover = createHoverCard(byId('hovercard'), () => feed.view === null ? null : { view: feed.view, nowMs: nowMs() })

// focus and scroll stay with their PR and their place across a redraw; a rebuilt tile, sort
// header or group toggle gets focus back by its data-focus-key
type Kept = {
  focus: { table: string, pr: string, part: string } | null
  focusKey: string | null
  x: number
  y: number
  boxes: Map<string, number>
}

const keep = (): Kept => {
  const active = document.activeElement
  const row = active?.closest<HTMLElement>('tr[data-pr][data-table]')
  const part = active instanceof HTMLElement ? active.dataset.focus : undefined
  const boxes = new Map<string, number>()
  for (const box of document.querySelectorAll<HTMLElement>('.table-box')) boxes.set(box.id, box.scrollLeft)
  return {
    focus: row != null && part !== undefined ? { table: row.dataset.table ?? '', pr: row.dataset.pr ?? '', part } : null,
    focusKey: active instanceof HTMLElement ? active.dataset.focusKey ?? null : null,
    x: window.scrollX,
    y: window.scrollY,
    boxes,
  }
}

// an Agent cell changes its buttons with its state (Review becomes Stop, Stop goes away), so
// focus on one of them moves to the cell's new button, or to the PR link when it has none
const focusIn = (row: Element, part: string): HTMLElement | null =>
  row.querySelector<HTMLElement>(`[data-focus="${part}"]`)
    ?? (part.startsWith('agent') ? row.querySelector<HTMLElement>('[data-focus^="agent"]') ?? row.querySelector<HTMLElement>('[data-focus="pr"]') : null)

const restore = (kept: Kept): void => {
  const lost = document.activeElement === null || document.activeElement === document.body
  if (lost && kept.focus !== null) {
    const { table, pr, part } = kept.focus
    const row = document.querySelector(`tr[data-table="${table}"][data-pr="${pr}"]`)
    if (row !== null) focusIn(row, part)?.focus({ preventScroll: true })
  } else if (lost && kept.focusKey !== null) {
    document.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(kept.focusKey)}"]`)?.focus({ preventScroll: true })
  }
  for (const [id, left] of kept.boxes) {
    const box = document.getElementById(id)
    if (box !== null && box.scrollLeft !== left) box.scrollLeft = left
  }
  if (window.scrollX !== kept.x || window.scrollY !== kept.y) window.scrollTo(kept.x, kept.y)
}

// the live region speaks once per cycle start and end, once per Pause or Resume, and once on
// entering or leaving idle
let announcedKey: string | null = null
const announce = (view: View): void => {
  const status = syncStatus(view.sync, { paused: ui.paused, idle: ui.idle, nowMs: nowMs() })
  if (status.key === announcedKey) return
  // the first reading is what the page already shows; nothing to announce
  if (announcedKey !== null) setText(byId('sync-live'), status.text)
  announcedKey = status.key
}

// the Agent column says politely when a run starts or finishes, once per change: never per
// timer tick, and nothing for what the page already showed when it loaded
let agentKeys: Map<number, string> | null = null
const announceRuns = (view: View): void => {
  // the drawer starts and stops runs whether or not the column is shown
  if (!settings.showAgentColumn && !drawer.isOpen()) {
    agentKeys = null
    return
  }
  const { next, messages } = announcements(agentKeys, openRows(view))
  agentKeys = next
  if (messages.length > 0) setText(byId('agent-live'), messages.join('. '))
}

// the first reading of the runs is what the page already shows. With the column off nothing has
// read them yet when the drawer opens from the banner, so a run started in its first seconds would
// be taken for the baseline and never announced: read it now
const seedRuns = (): void => {
  if (agentKeys === null && feed.view !== null) agentKeys = announcements(null, openRows(feed.view)).next
}

// the bot group's sweep status, and the drawer's sweeps, say politely when the newest sweep starts or finishes: once per change of its status, never per timer tick, and nothing for what the page showed when it loaded
let sweepKey: string | null = null
const announceSweeps = (view: View): void => {
  const key = sweepAnnounceKey(view.sweeps.items)
  if (key === sweepKey) return
  const first = sweepKey === null
  sweepKey = key
  const message = sweepAnnouncement(view.sweeps.items)
  if (!first && message !== null) setText(byId('agent-live'), message)
}

// the controls, the feed, and the actions live in page.ts; around the tables it draws, the page keeps focus and scroll, updates the Agent cells and the drawers, and announces what changed
const page = createPage({
  ui,
  settings: () => settings,
  nowMs,
  around: () => {
    const kept = keep()
    return (view) => {
      if (settings.showAgentColumn) updateAgentCells(document, openRows(view), nowMs())
      // the bot group header's sweep status: its running line and finish age move in place
      tickTimers(document, nowMs())
      updateSweepAges(document, nowMs())
      // one part failing must not stop the rest of the page drawing
      try {
        accountMenu.update()
        autoReviewMenu.update()
        routerMenu.update()
        queueMenu.update()
        notices.update()
        drawer.update()
        sweepDrawer.update()
        logPanel.update()
        routerLog.update()
        queueLog.update()
        reportPanel.refresh()
      } catch (error) {
        console.error('pit-view: the agent drawer could not update', error)
      }
      // the work item tags in the title cells, put back after the redraw dropped them; nothing while work items are off
      try {
        prWork.decorate()
      } catch (error) {
        console.error('pit-view: the work item tags could not update', error)
      }
      restore(kept)
      hover.refresh()
      announce(view)
      announceRuns(view)
      announceSweeps(view)
      keepLastUpdate(view)
    }
  },
  refetch: () => void loadView(),
  // the Closed section's own dates; status 0 is no answer at all
  fetchClosed: async (dates) => {
    const answer = await getJson<ClosedAnswer>(`/api/closed?from=${encodeURIComponent(dates.from)}&to=${encodeURIComponent(dates.to)}`)
    return answer.ok ? { ok: true, answer: answer.value } : { ok: false, error: answer.error ?? (answer.status === 0 ? 'Pit View did not answer' : `HTTP ${answer.status}`) }
  },
  // Get new on the Mine and Others' headings, paused, idle, or not; the new rows arrive as a patch on the stream
  fetchNew: requestNew,
})
const draw = page.draw
const actions = page.actions

const loadSettings = async (): Promise<void> => {
  try {
    const response = await fetch('/api/config', { cache: 'no-store' })
    if (!response.ok) return
    const config = await response.json() as Partial<Config>
    settings = {
      density: config.density === 'compact' ? 'compact' : 'comfortable',
      showAgentColumn: config.showAgentColumn === true,
      idleMinutes: typeof config.idleMinutes === 'number' ? config.idleMinutes : 90,
    }
    setTimeFormat(parseTimeFormat(config.timeFormat))
    idleTracker.setMinutes(settings.idleMinutes)
    draw()
  } catch {
    // the defaults stand until the next view load
  }
}

// only the newest view request counts; an older answer arriving late is dropped
let viewRequest = 0
let viewRetry: ReturnType<typeof setTimeout> | undefined

const loadView = async (): Promise<void> => {
  void notices.load()
  viewRequest += 1
  const request = viewRequest
  clearTimeout(viewRetry)
  try {
    const response = await fetch('/api/view', { cache: 'no-store' })
    if (!response.ok) throw new Error(`GET /api/view answered ${response.status}`)
    const view = await response.json() as View
    if (request !== viewRequest) return
    skewMs = Date.parse(view.now) - Date.now()
    page.takeView(view)
  } catch {
    if (request === viewRequest) viewRetry = setTimeout(() => void loadView(), 2_000)
  }
}

const onPatch = (patch: Patch): void => {
  skewMs = Date.parse(patch.now) - Date.now()
  if (patch.repo !== undefined || patch.viewer !== undefined) void loadSettings()
  // handed over before the feed's own order is settled, since each is added once by its id; the list belongs to one repository
  if (patch.notifications !== undefined) notices.take(patch.notifications)
  if (patch.repo !== undefined) void notices.load()
  page.takePatch(patch)
}

const live = createLive({
  clientId,
  state: () => ({ visible: visible(), paused: ui.paused, idle: ui.idle }),
  // read from storage each time, since another tab may have seen a newer cycle
  lastUpdate: () => readLastUpdate(scheduleStorage),
  onOpen: () => {
    // a first open and a reconnect alike start again from a fresh view
    page.restart()
    void loadView()
    void loadSettings()
  },
  onPatch,
  onDown: () => {
    page.restart()
  },
})

// idle after idleMinutes with no activity; only entering and leaving it is reported, so pointer
// moves cost a clock read and nothing more
const idleTracker = createIdleTracker({
  minutes: settings.idleMinutes,
  now: () => Date.now(),
  timers: { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
  onChange: (idle) => {
    ui.idle = idle
    void live.report()
    draw()
  },
})

// capturing on the window also catches focus and scroll on elements, which do not bubble
for (const name of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'scroll', 'touchstart', 'focus']) {
  window.addEventListener(name, idleTracker.activity, { capture: true, passive: true })
}

// the header's page search: typing filters at once; Escape or the clear button empties it, and "/" brings the cursor there from anywhere no field has focus
const pageSearch = byId<HTMLInputElement>('page-search')
pageSearch.addEventListener('input', () => actions.setPageSearch(pageSearch.value))
pageSearch.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || pageSearch.value === '') return
  actions.setPageSearch('')
  event.preventDefault()
})
byId('page-search-clear').addEventListener('click', () => {
  actions.setPageSearch('')
  // the button hides itself, so focus goes back to the field
  pageSearch.focus()
})
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented) return
  const target = event.target instanceof Element ? event.target : null
  const applies = slashApplies({
    key: event.key,
    tag: target?.tagName ?? '',
    editable: target instanceof HTMLElement && target.isContentEditable,
    ctrl: event.ctrlKey,
    meta: event.metaKey,
    alt: event.altKey,
  })
  if (!applies) return
  event.preventDefault()
  pageSearch.focus()
  pageSearch.select()
})

byId('refresh').addEventListener('click', () => {
  void fetch('/api/refresh', { method: 'POST' }).catch(() => {})
})

// a row's own refresh: one PR, paused or not; its patches redraw the row, so the answer is unused
document.addEventListener('click', (event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button.row-refresh[data-refresh]') : null
  if (button === null) return
  void fetch(`/api/prs/${encodeURIComponent(button.dataset.refresh ?? '')}/refresh`, { method: 'POST' }).catch(() => {})
})

const say = (text: string): void => {
  const live = byId('agent-live')
  // the same words twice in a row are still said again
  live.textContent = live.textContent === text ? `${text}\u00a0` : text
}

// the drawer opens from an Agent cell or the changes-requested banner, never starts anything by
// itself, and sends runs with this start's token. The report panel sits beside it
const reportPanel = createReportPanel({
  root: byId('report-panel'),
  nowMs,
  // back to the Open button that showed the report or the heading of the drawer it was opened from
  onClosed: (key) => (sweepDrawer.isOpen() ? sweepDrawer : drawer).focusKey(key, true),
  say,
})

const drawer = createDrawer({
  root: byId('drawer'),
  token: readToken(document),
  nowMs,
  rowOf: (number) => feed.view === null ? undefined : findOpenRow(feed.view, number),
  closedOf: (number) => feed.view === null ? undefined : findClosedRow(feed.view, number, page.custom()),
  repo: () => feed.view?.repo ?? '',
  viewer: () => feed.view?.viewer.login ?? '',
  say,
  reports: reportPanel,
  // a PR in a settled sweep at its current head links to it; one in none shows nothing
  sweepLink: (number) => {
    const row = feed.view === null ? undefined : findOpenRow(feed.view, number)
    return feed.view === null || row === undefined ? null : sweepLinkFor(feed.view.sweeps.items, number, row.headOid)
  },
  openSweep: (link) => {
    drawer.close()
    sweepDrawer.open({ key: `sweep-link:${link.number}` }, { sweepId: link.sweepId, pr: link.number })
  },
  router: () => feed.view?.router ?? null,
})

// work items on this page (section 13 of DESIGN.md, The pages): the nav row and each open row's work item tag, both only while work items are on
const prWork = mountPrWork({
  doc: document,
  token: readToken(document),
  say,
  title: (number) => {
    const row = feed.view === null ? undefined : findOpenRow(feed.view, number)
    return row === undefined ? null : { title: row.title, tickets: row.tickets.map((ticket) => ticket.label) }
  },
})

// the header's portrait at the far right: its menu holds the handle, Settings, and the Sign out form that showSignOut reveals on a signed-in page
const accountMenu = createAccountMenu({
  root: byId('account'),
  button: byId<HTMLButtonElement>('account-button'),
  portrait: byId('account-portrait'),
  menu: byId('account-menu'),
  handle: byId('account-handle'),
  viewer: () => feed.view?.viewer ?? null,
})

// the header's auto-review button: hidden until the config has autoReview; its popover lists the last ticks and offers Run now
const autoReviewMenu = createAutoReviewMenu({
  root: byId('auto-review'),
  button: byId<HTMLButtonElement>('auto-review-button'),
  popover: byId('auto-review-popover'),
  token: readToken(document),
  nowMs,
  view: () => feed.view,
  // the log takes the drawer's place: neither drawer shows beside it
  onLog: () => {
    drawer.close()
    sweepDrawer.close()
    routerLog.close()
    queueLog.close()
    logPanel.open()
  },
})

// the header's fix router button (section 15 of DESIGN.md): its switch, what needs the owner, and the way to the router log; hidden when the server has no router
const routerMenu = createRouterMenu({
  root: byId('router'),
  button: byId<HTMLButtonElement>('router-button'),
  count: byId('router-count'),
  popover: byId('router-popover'),
  token: readToken(document),
  router: () => feed.view?.router ?? null,
  onLog: () => {
    drawer.close()
    sweepDrawer.close()
    logPanel.close()
    queueLog.close()
    routerLog.open()
  },
  openPr: (number) => {
    seedRuns()
    sweepDrawer.close()
    logs.close()
    drawer.open(number, { key: 'router-button', number })
  },
})

// the header's work queue button (section 20 of DESIGN.md): its switch, what it would start, Run queue, and the way to the queue log; hidden while work items are off
const queueMenu = createQueueMenu({
  root: byId('queue'),
  button: byId<HTMLButtonElement>('queue-button'),
  popover: byId('queue-popover'),
  token: readToken(document),
  nowMs,
  queue: () => feed.view?.queue ?? null,
  // the feed brings what a press changed
  changed: () => {},
  onLog: () => {
    drawer.close()
    sweepDrawer.close()
    logs.close()
    queueLog.open()
  },
  say,
})

// the sweep drawer is the repository's, not one PR's: the bot group's Run sweep and status open it, and so does the broom beside a Dependabot PR's agent button. It and the PR drawer never show together
const sweepDrawer = createSweepDrawer({
  root: byId('sweep-drawer'),
  token: readToken(document),
  nowMs,
  sweeps: () => feed.view === null ? null : feed.view.sweeps,
  say,
  reports: reportPanel,
})

// the auto-review log (section 10 of DESIGN.md, The log): opened from the header's Auto-review menu, it sits where the drawers sit and shows apart from them. A run link closes it and opens that run's drawer, whose close puts focus back on the header's Auto-review button
const logPanel = createAutoReviewLogPanel({
  root: byId('auto-log'),
  nowMs,
  view: () => feed.view,
  isOpen: (number) => feed.view !== null && findOpenRow(feed.view, number) !== undefined,
  openRun: openLoggedRun({ drawer, sweepDrawer, seedRuns, backToLog: (entryId) => logPanel.restore(entryId) }),
  returnTo: () => document.getElementById('auto-review-button'),
})

// the router log: the same panel over the fix router's lines, in the same place, never beside the other
const routerLog = createRouterLogPanel({
  root: byId('router-log'),
  nowMs,
  view: () => feed.view,
  isOpen: (number) => feed.view !== null && findOpenRow(feed.view, number) !== undefined,
  openRun: openLoggedRun({ drawer, sweepDrawer, seedRuns, backToLog: (entryId) => routerLog.restore(entryId), opener: 'router-button' }),
  returnTo: () => document.getElementById('router-button'),
})
// the queue log: the same panel over what the work queue started and left
const queueLog = createQueueLogPanel({
  root: byId('queue-log'),
  nowMs,
  queue: () => feed.view?.queue ?? null,
  returnTo: () => document.getElementById('queue-button'),
})
// whatever takes their place closes all three
const logs = {
  close: (): void => {
    logPanel.close()
    routerLog.close()
    queueLog.close()
  },
}

// the header's bell, its panel, and the toasts (section 6 of DESIGN.md, Notifications area); another tab's marks show here at once
const notices = createNotices({
  root: byId('notifications'),
  button: byId<HTMLButtonElement>('notifications-button'),
  badge: byId('notifications-count'),
  panel: byId('notifications-panel'),
  toastBox: byId('toasts'),
  nowMs,
  phone: () => getComputedStyle(byId('notifications-panel')).getPropertyValue('--phone-width').trim() === '1',
  windowWidth: () => document.documentElement.clientWidth,
  holds: (number) => feed.view !== null && (findOpenRow(feed.view, number) !== undefined || findClosedRow(feed.view, number, page.custom()) !== undefined),
  open: openNotice({ drawer, sweepDrawer, logPanel: logs, seedRuns }),
  storage: () => window.localStorage,
  timers: { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
})
window.addEventListener('storage', (event) => notices.storageChanged(event.key))
window.addEventListener('resize', () => notices.resize())

document.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null
  const sweep = target?.closest<HTMLButtonElement>('button[data-sweep]') ?? null
  if (sweep === null) return
  const pr = sweep.dataset.sweepPr
  const id = sweep.dataset.sweepId
  drawer.close()
  logs.close()
  if (sweep.dataset.sweep === 'start') {
    // a start that cannot run now still opens the drawer, which says why
    sweepDrawer.open({ key: 'sweep-start' }, { ask: sweep.getAttribute('aria-disabled') !== 'true' })
  } else {
    sweepDrawer.open({ key: pr === undefined ? 'sweep-status' : `sweep-link:${pr}` }, {
      ...(id === undefined ? {} : { sweepId: Number(id) }),
      ...(pr === undefined ? {} : { pr: Number(pr) }),
    })
  }
})

document.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null
  const cell = target?.closest<HTMLButtonElement>('button[data-agent="open"][data-pr]') ?? null
  const banner = target?.closest<HTMLButtonElement>('button[data-open-agent]') ?? null
  // the banner's Fix session opens the drawer with that start's confirmation already asked
  const fix = target?.closest<HTMLButtonElement>('button[data-fix-session]') ?? null
  if (cell !== null || banner !== null || fix !== null) {
    seedRuns()
    // the PR drawer and the sweep drawer never show together, nor either with the log
    sweepDrawer.close()
    logs.close()
  }
  // a Merge button opens the drawer with the Squash and merge confirmation already asked; nothing is sent until that confirmation's own button
  if (cell !== null) drawer.open(Number(cell.dataset.pr), { key: `agent-open:${cell.dataset.pr}`, number: Number(cell.dataset.pr) }, cell.dataset.agentAsk === 'merge' ? 'merge' : undefined)
  else if (banner !== null) drawer.open(Number(banner.dataset.openAgent), { key: `banner-open:${banner.dataset.openAgent}`, number: Number(banner.dataset.openAgent) })
  else if (fix !== null) drawer.open(Number(fix.dataset.fixSession), { key: `banner-fix:${fix.dataset.fixSession}`, number: Number(fix.dataset.fixSession) }, 'fix')
})

// a click anywhere else in a PR's row opens the same drawer, a Closed row's read-only, or closes the one that already shows that PR
mountRowClicks({ drawer, sweepDrawer, logPanel: logs, seedRuns })

// Escape closes what is topmost: the report panel, a confirmation in the drawer, then the drawer
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented) return
  const target = event.target instanceof Element ? event.target : null
  // a text field of the page behind keeps its own Escape (a search box clears itself)
  const applies = escapeApplies({
    tag: target?.tagName ?? '',
    editable: target instanceof HTMLElement && target.isContentEditable,
    inPanel: target?.closest('#drawer, #sweep-drawer, #report-panel') != null,
  })
  if (applies && (drawer.escape() || sweepDrawer.escape())) event.preventDefault()
})

// a press outside the PR drawer or the sweep drawer closes it, with Escape's focus return, through the one handler both share (closeOnOutsidePress). A press inside the drawer or its report panel is the drawer's own, and one on a control that opens a drawer is left to that control: another row's Agent cell switches this drawer to its row rather than closing and reopening it. A request on its way keeps the drawer open, as it does for Escape
const takesFocus = 'a[href], button, input, select, textarea, [tabindex], [contenteditable=""]'
document.addEventListener('pointerdown', (event) => {
  if (!drawer.isOpen() && !sweepDrawer.isOpen()) return
  const target = event.target instanceof Element ? event.target : null
  const closed = closeOnOutsidePress([drawer, sweepDrawer], target)
  // focus went back to the control that opened the drawer, as Escape's close does; a press on a control that takes focus outside is left to move it there, and a press on plain page area would only drop it on the body, so that press does not undo the return
  if (closed && (target === null || target.closest(takesFocus) === null)) event.preventDefault()
}, { capture: true })

byId('pause').addEventListener('click', () => {
  ui.paused = !ui.paused
  writePaused(ui.paused)
  void live.report()
  draw()
})

document.addEventListener('visibilitychange', () => {
  // becoming visible is activity; when it ends idle, onChange has already reported the change
  const wasIdle = ui.idle
  if (visible()) idleTracker.activity()
  if (ui.idle === wasIdle) void live.report()
  // a returning page shows what it holds at once, with ages brought up to date
  if (visible()) draw()
})

// ages and "updated 38s ago" move with the clock; a local redraw, never a request
setInterval(() => {
  if (visible()) draw()
}, 15_000)

// a running cell's "running 3m · last step 20s ago" moves every second on its own, without a
// redraw; with no run in flight there is nothing to tick
setInterval(() => {
  if (visible()) tickTimers(document, nowMs())
}, 1_000)

// the Settings page says when it saved, so density and the agent column follow at once
try {
  new BroadcastChannel(configChannel).addEventListener('message', () => void loadSettings())
} catch {
  // without the channel the settings apply on the next stream open
}

mountStickyHeader(byId('site-header'))
mountThemeToggle(byId<HTMLButtonElement>('theme'))
showSignOut(document)
showVersion(document)
void loadInstance().then((info) => {
  if (info !== null) showInstance(info)
})

// the stream first, so no patch is missed; the view follows once it opens
live.start()
