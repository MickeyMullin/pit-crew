// public/ticketspage.ts
// the Tickets tab (tickets.html, served at /tickets; section 16 of DESIGN.md, The Tickets tab). GET /api/tickets is read at load and every 30 seconds while the page is in view; GET /api/work is read with it for the nav row's Work count. Everyone's tickets filters the rows in the page alone. Its writes are Import CSV and the viewer's name in an export (public/ticketimport.ts), both to Pit View alone, and every ticket links out to Jira
import type { WorkList } from '../src/work.ts'
import { byId, h } from './dom.ts'
import { parseTimeFormat, setTimeFormat } from './format.ts'
import { loadInstance, showInstance, showSignOut, showVersion } from './instance.ts'
import { drawNav } from './nav.ts'
import { getJson, readToken } from './runapi.ts'
import { focusedKey, latestReads, refocus } from './sessionline.ts'
import { mountStickyHeader } from './sticky.ts'
import { mountThemeToggle } from './theme.ts'
import { idleImport, importBar, mountTicketImport } from './ticketimport.ts'
import { ticketsPage, ticketsRoute } from './ticketsview.ts'
import type { TicketsFilter } from './ticketsview.ts'
import type { TicketsAnswer } from '../src/tickets.ts'
import { failText, readWorkList } from './workapi.ts'

const pollMs = 30_000

const main = byId('main')
const nav = byId('site-nav')
const live = byId('agent-live')

let answer: TicketsAnswer | null = null
let answerError = ''
let work: WorkList | null = null
// a read is shown only while no newer one has begun, so a slow answer never replaces a newer one
const reads = latestReads()
const filter: TicketsFilter = { everyone: false }
const importState = idleImport()

const draw = (): void => {
  drawNav(nav, 'tickets', work, true)
  // a redraw gives focus back to the control that had it, the filter or a link, by its focus key
  const focused = focusedKey(main, document.activeElement)
  if (answer === null) {
    main.replaceChildren(h('h1', { class: 'work-page-title' }, 'Tickets'), h('p', { class: 'load-state', role: 'status' }, answerError === '' ? 'Loading the tickets…' : `The tickets could not be read: ${answerError}`), importBar(importState))
    refocus(main, focused)
    return
  }
  main.replaceChildren(...ticketsPage(answer, filter, Date.now(), importState))
  refocus(main, focused)
}

const reload = async (): Promise<void> => {
  const latest = reads.begin()
  const [tickets, list] = await Promise.all([getJson<TicketsAnswer>(ticketsRoute), readWorkList()])
  if (!latest()) return
  if (tickets.ok && Array.isArray(tickets.value?.tickets)) {
    answer = tickets.value
    answerError = ''
  } else {
    answerError = tickets.ok ? 'the answer was not a list of tickets' : failText(tickets)
  }
  work = list.ok ? list.value : null
  draw()
}

const loadTimeFormat = async (): Promise<void> => {
  const config = await getJson<{ timeFormat?: unknown }>('/api/config')
  if (config.ok) setTimeFormat(parseTimeFormat(config.value.timeFormat))
}

const importing = mountTicketImport({
  state: importState,
  token: readToken(document),
  input: byId<HTMLInputElement>('tickets-file'),
  draw,
  reload,
  say: (text) => {
    // the same words twice are still a change, so they are said again
    live.textContent = live.textContent === text ? `${text} ` : text
  },
})

// the list of names is held open from the press that opens it to a choice or to leaving it, and a poll waits meanwhile, since a redraw would close it
let choosing = false
const opensNames = (event: Event): void => {
  if (event.target instanceof HTMLSelectElement) choosing = true
}
main.addEventListener('mousedown', opensNames)
main.addEventListener('keydown', opensNames)
main.addEventListener('focusout', () => {
  choosing = false
})

main.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null
  if (target !== null && target.closest('[data-tickets-import]') !== null) importing.open()
})

main.addEventListener('change', (event) => {
  if (event.target instanceof HTMLSelectElement && event.target.getAttribute('data-tickets-viewer') !== null) {
    choosing = false
    void importing.chooseViewer(event.target.value)
    return
  }
  const target = event.target instanceof HTMLInputElement ? event.target : null
  if (target === null || !target.hasAttribute('data-tickets-everyone')) return
  filter.everyone = target.checked
  draw()
})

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
  if (document.visibilityState !== 'hidden' && !choosing) void reload()
}, pollMs)
