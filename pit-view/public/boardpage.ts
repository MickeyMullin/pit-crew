// public/boardpage.ts
// the Board (board.html, served at /board, and at / when the homePage setting is board; section 13 of DESIGN.md, The Board). GET /api/work is read at load, after every change made here, and every 30 seconds while the page is in view and nothing on it is being typed in. A card, or its Plan lines button, opens the plan drawer (public/plandrawer.ts), read again with the list while open. A card's Merge or Reply opens the PR page's own drawer, fed by GET /api/view, read at load and every 10 seconds while the drawer is open; Verify closes the Dispatch task with a note; the header's Work queue button is the PR page's, over GET /api/queue, read with the list; the unlinked PRs take Create work item and Attach as on the Work tab
import type { View } from '../src/poller.ts'
import type { QueueView } from '../src/queue.ts'
import type { WorkList } from '../src/work.ts'
import { boardPage } from './boardview.ts'
import type { BoardState } from './boardview.ts'
import { byId, h } from './dom.ts'
import { createDrawer } from './drawer.ts'
import { plainCardOf } from './drawerview.ts'
import { parseTimeFormat, setTimeFormat } from './format.ts'
import { drawWorkCount } from './nav.ts'
import { createPlanDrawer } from './plandrawer.ts'
import { createQueueLogPanel } from './queuelog.ts'
import { createQueueMenu } from './queuemenu.ts'
import { createReportPanel } from './reportpanel.ts'
import { selectsTextIn } from './rowclick.ts'
import { getJson, readToken } from './runapi.ts'
import { focusedKey, refocus } from './sessionline.ts'
import { findClosedRow, findOpenRow } from './state.ts'
import { mountSidebar } from './sidebar.ts'
import { mountSlideOuts, slideOutsOf } from './slideout.ts'
import { mountStickyHeader } from './sticky.ts'
import { labelOf } from './buildview.ts'
import type { BuildRunner } from './buildview.ts'
import { createStartPanel } from './startpanel.ts'
import { failText, readWorkList, startBuild, verifyItem } from './workapi.ts'
import { createWorkPopover } from './workform.ts'
import type { FormMode } from './workform.ts'

const listPollMs = 30_000
const viewPollMs = 10_000

mountSidebar(document, 'board')

const token = readToken(document)
const main = byId('main')
const live = byId('agent-live')

const say = (text: string): void => {
  live.textContent = live.textContent === text ? `${text} ` : text
}

let list: WorkList | null = null
let listError = ''
const state: BoardState = { verify: null, doneOpen: false, start: null }
let view: View | null = null

const popover = createWorkPopover(document)
// the Start panel, whose Start is sendStart below
const startPanel = createStartPanel(document, { token, say, start: (id, runner, model, trial) => void sendStart(id, runner, model, trial) })

const draw = (): void => {
  drawWorkCount(document, list)
  if (list === null) {
    main.replaceChildren(h('p', { class: 'load-state', role: 'status' }, listError === '' ? 'Loading the work items…' : `The work items could not be read: ${listError}`))
    return
  }
  // a redraw gives focus back to the control that had it, by its focus key, and the Verify note keeps its caret and its own scroll (its text is in state)
  const focused = focusedKey(main, document.activeElement)
  const before = main.querySelector<HTMLTextAreaElement>('[data-verify-note]')
  const place = before === null ? null : { id: before.dataset.verifyNote, start: before.selectionStart, end: before.selectionEnd, top: before.scrollTop }
  main.replaceChildren(...boardPage(list, state, Date.now()))
  const after = main.querySelector<HTMLTextAreaElement>('[data-verify-note]')
  if (place !== null && after !== null && after.dataset.verifyNote === place.id) {
    after.setSelectionRange(place.start, place.end)
    after.scrollTop = place.top
  }
  refocus(main, focused)
}

// the work queue (section 20 of DESIGN.md), read with the list; one that could not be read stays as it was. Only the newest read is kept, so a slow one never puts an older switch back
let queue: QueueView | null = null
let queueRead = 0
const loadQueue = async (): Promise<void> => {
  queueRead += 1
  const mine = queueRead
  const answer = await getJson<QueueView | null>('/api/queue')
  if (mine !== queueRead || (!answer.ok && answer.status !== 503)) return
  queue = answer.ok ? answer.value : null
  queueMenu.update()
  queueLog.update()
}

const reload = async (): Promise<void> => {
  void loadQueue()
  void planDrawer.refresh()
  const answer = await readWorkList()
  if (answer.ok) {
    list = answer.value
    listError = ''
    // a Verify open on an item that has left Verify is closed
    if (state.verify !== null && !list.items.some((item) => item.id === state.verify?.id && item.action.kind === 'verify')) state.verify = null
  } else {
    listError = failText(answer)
  }
  draw()
}

const planDrawer = createPlanDrawer({ root: byId('plan-drawer') })
// a card's plan drawer: another card switches it, and the card it shows closes it
const togglePlan = (id: number): void => {
  if (!slideOutsOf(document).makeWay('plan-drawer')) return
  if (planDrawer.id() === id) return planDrawer.close()
  planDrawer.open(id)
}

// the PR page's drawer, for a card's Merge or Reply
const reportPanel = createReportPanel({
  root: byId('report-panel'),
  nowMs: () => Date.now(),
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

// the header's work queue button and the queue log, as on the PR page
const queueLog = createQueueLogPanel({
  root: byId('queue-log'),
  nowMs: () => Date.now(),
  queue: () => queue,
  returnTo: () => document.getElementById('queue-button'),
})
const queueMenu = createQueueMenu({
  root: byId('queue'),
  button: byId<HTMLButtonElement>('queue-button'),
  popover: byId('queue-popover'),
  token,
  nowMs: () => Date.now(),
  queue: () => queue,
  // the cards too: a run of the queue moves the items it started
  changed: async () => {
    await loadQueue()
    void reload()
  },
  onLog: () => {
    if (slideOutsOf(document).makeWay('queue-log')) queueLog.open()
  },
  say,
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

const openForm = (anchor: HTMLElement, number: number, mode: FormMode): void => {
  const pr = list?.unlinked.find((candidate) => candidate.number === number)
  if (pr === undefined || list === null) return
  startPanel.close()
  popover.open(anchor, {
    token,
    pr: { number: pr.number, title: pr.title, tickets: pr.tickets },
    items: list.items,
    mode,
    done: (_id, what) => {
      void reload().then(() => say(what))
    },
  })
}

const sendVerify = async (id: number): Promise<void> => {
  const form = state.verify
  if (form === null || form.id !== id || form.busy) return
  form.busy = true
  form.error = ''
  draw()
  const answer = await verifyItem(token, id, form.note)
  if (state.verify?.id !== id) return
  if (answer.ok) {
    state.verify = null
    await reload()
    say(`Work item #${id} is verified, and its Dispatch task is closed`)
    return
  }
  state.verify = { ...form, busy: false, error: failText(answer) }
  draw()
}

// Start, pressed in the Start panel: the answer comes once the session has started, a fetch and a worktree later
const sendStart = async (id: number, runner: BuildRunner, model: string | null, trial: boolean): Promise<void> => {
  if (state.start?.runner != null) return
  state.start = { id, runner, error: '' }
  draw()
  const answer = await startBuild(token, id, runner, model, trial)
  state.start = answer.ok ? null : { id, runner: null, error: failText(answer) }
  await reload()
  if (answer.ok) say(`A build of work item #${id} has started in ${labelOf(runner)}`)
}

main.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null
  if (target === null) return
  const create = target.closest<HTMLElement>('[data-work-create]')
  if (create !== null) return openForm(create, Number(create.dataset.workCreate), 'create')
  const attach = target.closest<HTMLElement>('[data-work-attach]')
  if (attach !== null) return openForm(attach, Number(attach.dataset.workAttach), 'attach')
  const open = target.closest<HTMLElement>('[data-open-pr]')
  if (open !== null) {
    const number = Number(open.dataset.openPr)
    if (!slideOutsOf(document).makeWay('drawer')) return
    if (drawer.number() === number) return drawer.close()
    drawer.open(number, { key: open.dataset.focusKey ?? '', number })
    void loadView()
    return
  }
  const plans = target.closest<HTMLElement>('[data-open-plan]')
  if (plans !== null) return togglePlan(Number(plans.dataset.openPlan))
  const starts = target.closest<HTMLElement>('[data-build-start]')
  if (starts !== null) {
    // the work item panel stays open while it holds text not sent, and nothing opens over it
    if (!popover.isOpen()) startPanel.toggle(starts, Number(starts.dataset.buildStart))
    return
  }
  const verify = target.closest<HTMLElement>('[data-board-verify]')
  if (verify !== null) {
    const id = Number(verify.dataset.boardVerify)
    if (state.verify?.busy === true) return
    state.verify = { id, note: '', busy: false, error: '' }
    draw()
    document.getElementById(`board-verify-note-${id}`)?.focus()
    return
  }
  const cancel = target.closest<HTMLElement>('[data-verify-cancel]')
  if (cancel !== null && state.verify?.busy !== true) {
    const id = Number(cancel.dataset.verifyCancel)
    state.verify = null
    draw()
    main.querySelector<HTMLElement>(`[data-board-verify="${id}"]`)?.focus()
    return
  }
  // the card itself, off its links, buttons, and Verify form; a drag that selected text in it opens nothing
  if (event.defaultPrevented || (event.button ?? 0) !== 0) return
  const card = plainCardOf<HTMLElement>(target)
  if (card !== null && !selectsTextIn(card)) togglePlan(Number(card.dataset.work))
})

main.addEventListener('input', (event) => {
  const target = event.target instanceof HTMLTextAreaElement ? event.target : null
  if (target === null || state.verify === null || Number(target.dataset.verifyNote) !== state.verify.id) return
  state.verify.note = target.value
})

main.addEventListener('submit', (event) => {
  const form = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-verify-form]') : null
  if (form === null) return
  event.preventDefault()
  void sendVerify(Number(form.dataset.verifyForm))
})

// Done is drawn collapsed; once opened it stays open across the reads
main.addEventListener('toggle', (event) => {
  const target = event.target instanceof HTMLDetailsElement ? event.target : null
  if (target?.classList.contains('board-done') === true) state.doneOpen = target.open
}, { capture: true })

// Escape and a press outside, for every slide-out on the page; last, so what opens over them takes Escape first
mountSlideOuts(document)
mountStickyHeader(byId('site-header'))
draw()
void loadTimeFormat()
void Promise.all([reload(), loadView()])

setInterval(() => {
  if (document.visibilityState === 'hidden' || popover.isOpen() || startPanel.isOpen() || state.verify !== null) return
  const active = document.activeElement
  if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && main.contains(active)) return
  void reload()
}, listPollMs)
setInterval(() => {
  if (document.visibilityState !== 'hidden' && drawer.isOpen()) void loadView()
}, viewPollMs)
