// public/workpage.ts
// the Work tab and a work item's page (work.html, served at /work and /work/<id>; section 13 of DESIGN.md, The pages). The address says which: /work lists the work items and the unlinked PRs, /work/<id> shows one item. The list is read at load, after every change made here, and every 30 seconds while the page is in view; an item's Dispatch task is read at load and after a change to its checklist. A PR on an item's page opens the PR page's own drawer, fed by GET /api/view, which is read at load and again every 10 seconds while the drawer is open
import type { View } from '../src/poller.ts'
import type { WorkItemDetail, WorkList, WorkTask } from '../src/work.ts'
import { byId, h } from './dom.ts'
import { createDrawer } from './drawer.ts'
import { closeOnOutsidePress, escapeApplies } from './drawerview.ts'
import { parseTimeFormat, setTimeFormat } from './format.ts'
import { loadInstance, showInstance, showSignOut, showVersion } from './instance.ts'
import { drawNav } from './nav.ts'
import { createReportPanel } from './reportpanel.ts'
import { createChecklistChanges } from './serial.ts'
import { getJson, readToken } from './runapi.ts'
import { findClosedRow, findOpenRow } from './state.ts'
import { mountStickyHeader } from './sticky.ts'
import { mountThemeToggle } from './theme.ts'
import { emptyBuildPanel } from './buildview.ts'
import type { BuildRunner } from './buildview.ts'
import { answerBuild, attachPr, checkItem, detachLink, failText, readBuilds, readWorkItem, readWorkList, readWorkTask, startBuild, stopBuild } from './workapi.ts'
import { createWorkPopover } from './workform.ts'
import type { FormMode } from './workform.ts'
import { copyFromClick, focusedKey, latestReads, refocus } from './sessionline.ts'
import type { SessionsAnswer } from './sessionsview.ts'
import { workItemPage, workListPage } from './workview.ts'
import type { ItemSessions, TaskState, WorkFilter } from './workview.ts'
import { refreshReads, routeOf } from './workroute.ts'

const listPollMs = 30_000
const viewPollMs = 10_000

const token = readToken(document)
const main = byId('main')
const nav = byId('site-nav')
const live = byId('agent-live')
const route = routeOf(window.location.pathname)

const say = (text: string): void => {
  live.textContent = live.textContent === text ? `${text} ` : text
}

let list: WorkList | null = null
let listError = ''
let filter: WorkFilter = { stage: '', q: '' }
let item: WorkItemDetail | null = null
let itemError = ''
let task: TaskState = { state: 'loading' }
let attachError = ''
// the item's sessions (GET /api/sessions?work=<id>), read with the item; a read is shown only while no newer one has begun
let itemSessions: ItemSessions = { state: 'loading' }
const sessionReads = latestReads()
// the item's builds (GET /api/work/<id>/builds), read with the item, and what is being done to them here
const build = emptyBuildPanel()
const buildReads = latestReads()
// checklist changes, one at a time (public/serial.ts); the item page reads its busy items from here
const checklist = createChecklistChanges<WorkTask>({
  send: async (itemId, checked) => {
    if (route.kind !== 'item') return { ok: false, error: 'not a work item page' }
    const answer = await checkItem(token, route.id, itemId, checked)
    return answer.ok ? { ok: true, value: answer.value } : { ok: false, error: failText(answer) }
  },
  show: (value) => {
    task = { state: 'ok', task: value }
  },
  fail: (error) => say(`The checklist could not be changed: ${error}`),
  drawn: () => draw(),
})
const busyItems = checklist.busy
let view: View | null = null

const popover = createWorkPopover(document)

const loadState = (text: string): HTMLElement => h('p', { class: 'load-state', role: 'status' }, text)

// the list's table alone, so typing in the search box keeps its focus
const drawListItems = (): void => {
  if (list === null) return
  const fresh = workListPage(list, filter)
  const table = fresh.find((element) => element.id === 'work-items')
  const count = fresh.find((element) => element.classList.contains('work-filters'))?.querySelector('.section-count')
  const here = document.getElementById('work-items')
  if (table !== undefined && here !== null) here.replaceWith(table)
  const hereCount = main.querySelector('.work-filters .section-count')
  if (count != null && hereCount !== null) hereCount.textContent = count.textContent
}

const draw = (): void => {
  drawNav(nav, 'work', list, true)
  if (route.kind === 'unknown') {
    main.replaceChildren(h('h1', { class: 'work-page-title' }, 'Work'), loadState('No such page: work item pages are /work/<id>.'), h('p', {}, h('a', { href: '/work' }, 'All work items')))
    return
  }
  if (route.kind === 'list') {
    if (list === null) {
      main.replaceChildren(loadState(listError === '' ? 'Loading the work items…' : `The work items could not be read: ${listError}`))
      return
    }
    main.replaceChildren(...workListPage(list, filter))
    return
  }
  document.title = item === null ? `Work item #${route.id} · Pit View` : `#${item.id} ${item.title} · Pit View`
  if (item === null) {
    main.replaceChildren(h('p', { class: 'work-crumbs' }, h('a', { href: '/work' }, 'Work'), ` / Work item #${route.id}`), loadState(itemError === '' ? 'Loading the work item…' : itemError))
    return
  }
  // a Copy button that had focus has it again after the redraw
  const focused = focusedKey(main, document.activeElement)
  main.replaceChildren(...workItemPage({ item, task, repo: view?.repo ?? '', nowMs: Date.now(), attachError, busyItems, sessions: itemSessions, build }))
  refocus(main, focused)
}

const loadList = async (): Promise<void> => {
  const answer = await readWorkList()
  if (answer.ok) {
    list = answer.value
    listError = ''
  } else {
    listError = failText(answer)
  }
}

const loadItem = async (id: number): Promise<void> => {
  const answer = await readWorkItem(id)
  if (answer.ok) {
    item = answer.value
    itemError = ''
  } else {
    item = null
    itemError = answer.status === 404 ? `There is no work item #${id}: ${failText(answer)}` : `The work item could not be read: ${failText(answer)}`
  }
}

const loadSessions = async (id: number): Promise<void> => {
  const latest = sessionReads.begin()
  const answer = await getJson<SessionsAnswer>(`/api/sessions?work=${id}`)
  if (!latest()) return
  if (answer.ok && Array.isArray(answer.value?.sessions)) itemSessions = { state: 'ok', sessions: answer.value.sessions }
  // a failed read after a good one keeps what was read
  else if (itemSessions.state !== 'ok') itemSessions = { state: 'failed', error: answer.ok ? 'the answer was not a list of sessions' : failText(answer) }
}

const loadBuilds = async (id: number): Promise<void> => {
  const latest = buildReads.begin()
  const answer = await readBuilds(id)
  if (!latest()) return
  if (answer.ok && Array.isArray(answer.value?.builds)) {
    // an answer typed for one question is not left in the box of another
    if (build.builds?.[0]?.id !== answer.value.builds[0]?.id) build.answer = ''
    build.builds = answer.value.builds
    build.problem = ''
  } else if (build.builds === null) build.problem = answer.ok ? 'the answer was not a list of builds' : failText(answer)
}

const loadTask = async (id: number): Promise<void> => {
  await checklist.read(
    () => readWorkTask(id),
    (answer) => {
      task = answer.ok ? { state: 'ok', task: answer.value } : { state: 'failed', error: failText(answer) }
    },
  )
}

// periodic: the timer's reload, which reads the item's Dispatch task again too (refreshReads)
const reload = async (periodic = false): Promise<void> => {
  const reads = refreshReads(route, { periodic, checking: busyItems.size })
  await Promise.all([
    reads.includes('list') ? loadList() : Promise.resolve(),
    route.kind === 'item' && reads.includes('item') ? loadItem(route.id) : Promise.resolve(),
    route.kind === 'item' && reads.includes('item') ? loadSessions(route.id) : Promise.resolve(),
    route.kind === 'item' && reads.includes('item') ? loadBuilds(route.id) : Promise.resolve(),
    route.kind === 'item' && reads.includes('task') ? loadTask(route.id) : Promise.resolve(),
  ])
  draw()
}

// the PR page's drawer, for a PR on an item's page
const reportPanel = createReportPanel({
  root: byId('report-panel'),
  nowMs: () => Date.now(),
  onClosed: (key) => drawer.focusKey(key, true),
  say,
})
const drawer = createDrawer({
  root: byId('drawer'),
  token,
  nowMs: () => Date.now(),
  rowOf: (number) => view === null ? undefined : findOpenRow(view, number),
  closedOf: (number) => view === null ? undefined : findClosedRow(view, number),
  repo: () => view?.repo ?? '',
  viewer: () => view?.viewer.login ?? '',
  say,
  reports: reportPanel,
  sweepLink: () => null,
  openSweep: () => {},
})

const loadView = async (): Promise<void> => {
  const answer = await getJson<View>('/api/view')
  if (!answer.ok) return
  view = answer.value
  try {
    drawer.update()
    reportPanel.refresh()
  } catch (error) {
    console.error('pit-view: the drawer could not update', error)
  }
}

const loadTimeFormat = async (): Promise<void> => {
  const answer = await getJson<{ timeFormat?: unknown }>('/api/config')
  if (answer.ok) setTimeFormat(parseTimeFormat(answer.value.timeFormat))
}

const prChoice = (number: number): { number: number, title: string, tickets: string[] } | null => {
  const pr = list?.unlinked.find((candidate) => candidate.number === number)
  return pr === undefined ? null : { number: pr.number, title: pr.title, tickets: pr.tickets }
}

const openForm = (anchor: HTMLElement, number: number, mode: FormMode): void => {
  const pr = prChoice(number)
  if (pr === null || list === null) return
  popover.open(anchor, {
    token,
    pr,
    items: list.items,
    mode,
    done: (_id, what) => {
      void reload().then(() => say(what))
    },
  })
}

// a start, an answer, or a stop, one at a time; the page reads the item again once it has ended
const sendStart = async (id: number, runner: BuildRunner): Promise<void> => {
  if (build.start?.runner != null) return
  build.start = { id, runner, error: '' }
  draw()
  const answer = await startBuild(token, id, runner)
  build.start = answer.ok ? null : { id, runner: null, error: failText(answer) }
  await reload()
  if (answer.ok) say(`The build has started in ${runner === 'claude' ? 'Claude' : 'Codex'}`)
}
const sendToBuild = async (busy: 'answer' | 'stop', id: number): Promise<void> => {
  if (build.busy !== null) return
  if (busy === 'answer' && build.answer.trim() === '') {
    build.error = 'Write an answer first.'
    return draw()
  }
  build.busy = busy
  build.error = ''
  draw()
  const answer = busy === 'answer' ? await answerBuild(token, id, build.answer) : await stopBuild(token, id)
  build.busy = null
  if (answer.ok) build.answer = ''
  else build.error = failText(answer)
  await reload()
  if (answer.ok) say(busy === 'answer' ? 'Your answer was sent, and the build goes on' : 'The build is stopping')
}

main.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null
  if (target === null) return
  if (copyFromClick(target, say)) return
  const create = target.closest<HTMLElement>('[data-work-create]')
  if (create !== null) return openForm(create, Number(create.dataset.workCreate), 'create')
  const attach = target.closest<HTMLElement>('[data-work-attach]')
  if (attach !== null) return openForm(attach, Number(attach.dataset.workAttach), 'attach')
  const open = target.closest<HTMLElement>('[data-open-pr]')
  if (open !== null) {
    const number = Number(open.dataset.openPr)
    if (drawer.number() === number && drawer.isOpen()) return drawer.close()
    drawer.open(number, { key: `work-pr:${number}`, number })
    return
  }
  const starts = target.closest<HTMLElement>('[data-build-start]')
  if (starts !== null) return void sendStart(Number(starts.dataset.buildStart), starts.dataset.runner === 'codex' ? 'codex' : 'claude')
  const stops = target.closest<HTMLElement>('[data-build-stop]')
  if (stops !== null) return void sendToBuild('stop', Number(stops.dataset.buildStop))
  const detach = target.closest<HTMLButtonElement>('[data-detach]')
  if (detach !== null && route.kind === 'item') {
    detach.disabled = true
    void detachLink(token, route.id, Number(detach.dataset.detach)).then(async (answer) => {
      attachError = answer.ok ? '' : failText(answer)
      await reload()
      if (answer.ok) say('Detached')
    })
    return
  }
  if (target.closest('[data-task-retry]') !== null && route.kind === 'item') {
    task = { state: 'loading' }
    draw()
    void loadTask(route.id).then(draw)
  }
})

main.addEventListener('change', (event) => {
  const target = event.target as HTMLInputElement | HTMLSelectElement | null
  if (target === null) return
  if (target.id === 'work-stage') {
    filter = { ...filter, stage: target.value as WorkFilter['stage'] }
    drawListItems()
    return
  }
  const itemId = Number((target as HTMLInputElement).dataset.checkItem)
  if (route.kind !== 'item' || !Number.isSafeInteger(itemId) || itemId < 1) return
  void checklist.change(itemId, (target as HTMLInputElement).checked)
})

main.addEventListener('input', (event) => {
  const target = event.target as HTMLInputElement | HTMLTextAreaElement | null
  if (target?.dataset.buildAnswer !== undefined) build.answer = target.value
  if (target?.id !== 'work-search') return
  filter = { ...filter, q: target.value }
  drawListItems()
})

main.addEventListener('submit', (event) => {
  const answers = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-build-answer-form]') : null
  if (answers !== null) {
    event.preventDefault()
    return void sendToBuild('answer', Number(answers.dataset.buildAnswerForm))
  }
  const form = event.target instanceof Element ? event.target.closest('[data-attach-form]') : null
  if (form === null || route.kind !== 'item') return
  event.preventDefault()
  const input = form.querySelector<HTMLInputElement>('input')
  const number = Number((input?.value ?? '').trim().replace(/^#/, ''))
  if (!Number.isSafeInteger(number) || number < 1) {
    attachError = 'Give the PR\'s number, such as 101.'
    draw()
    return
  }
  void attachPr(token, route.id, number).then(async (answer) => {
    attachError = answer.ok ? '' : failText(answer)
    await reload()
    if (answer.ok) say(`Attached #${number}`)
  })
})

// Escape closes the drawer, and a press outside it closes it, as on the PR page
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || popover.isOpen()) return
  const target = event.target instanceof Element ? event.target : null
  const applies = escapeApplies({ tag: target?.tagName ?? '', editable: target instanceof HTMLElement && target.isContentEditable, inPanel: target?.closest('#drawer, #report-panel') != null })
  if (applies && drawer.escape()) event.preventDefault()
})
document.addEventListener('pointerdown', (event) => {
  if (!drawer.isOpen()) return
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest('[data-open-pr]') != null) return
  closeOnOutsidePress([drawer], target)
}, { capture: true })

void loadInstance().then((info) => {
  if (info !== null) showInstance(info)
})
mountStickyHeader(byId('site-header'))
mountThemeToggle(byId<HTMLButtonElement>('theme'))
showSignOut(document)
showVersion(document)
draw()
void loadTimeFormat()
void Promise.all([reload(), route.kind === 'item' ? loadTask(route.id) : Promise.resolve(), loadView()]).then(draw)

setInterval(() => {
  if (document.visibilityState === 'hidden' || popover.isOpen()) return
  // a list being searched or an item's page being typed in keeps what is on it
  const active = document.activeElement
  if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && main.contains(active)) return
  void reload(true)
}, listPollMs)
setInterval(() => {
  if (document.visibilityState !== 'hidden' && drawer.isOpen()) void loadView()
}, viewPollMs)
