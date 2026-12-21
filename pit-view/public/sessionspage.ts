// public/sessionspage.ts
// the Sessions tab (sessions.html, served at /sessions; section 14 of DESIGN.md, The Sessions tab and session lines). GET /api/sessions?days=14 is read at load and every 30 seconds while the page is in view; GET /api/work is read with it for the Work tab's count. Unlinked only filters the rows in the page alone, and Copy puts a row's resume command on the clipboard
import type { WorkList } from '../src/work.ts'
import { byId, h } from './dom.ts'
import { parseTimeFormat, setTimeFormat } from './format.ts'
import { loadInstance, showInstance, showSignOut, showVersion } from './instance.ts'
import { drawNav } from './nav.ts'
import { getJson } from './runapi.ts'
import { copyFromClick, focusedKey, latestReads, refocus } from './sessionline.ts'
import { sessionsPage, sessionsRoute } from './sessionsview.ts'
import type { SessionsAnswer, SessionsFilter } from './sessionsview.ts'
import { mountStickyHeader } from './sticky.ts'
import { mountThemeToggle } from './theme.ts'
import { failText, readWorkList } from './workapi.ts'

const pollMs = 30_000

const main = byId('main')
const nav = byId('site-nav')
const live = byId('agent-live')

const say = (text: string): void => {
  live.textContent = live.textContent === text ? `${text} ` : text
}

let answer: SessionsAnswer | null = null
let answerError = ''
let work: WorkList | null = null
// a read is shown only while no newer one has begun, so a slow answer never replaces a newer one
const reads = latestReads()
const filter: SessionsFilter = { unlinked: false }

const draw = (): void => {
  drawNav(nav, 'sessions', work, true)
  if (answer === null) {
    main.replaceChildren(h('h1', { class: 'work-page-title' }, 'Sessions'), h('p', { class: 'load-state', role: 'status' }, answerError === '' ? 'Loading the sessions…' : `The sessions could not be read: ${answerError}`))
    return
  }
  // a redraw gives focus back to the control that had it: the filter, a PR or work item link, or a Copy button, by its focus key
  const focused = focusedKey(main, document.activeElement)
  main.replaceChildren(...sessionsPage(answer, filter, Date.now()))
  refocus(main, focused)
}

const reload = async (): Promise<void> => {
  const latest = reads.begin()
  const [sessions, list] = await Promise.all([getJson<SessionsAnswer>(sessionsRoute), readWorkList()])
  if (!latest()) return
  if (sessions.ok && Array.isArray(sessions.value?.sessions)) {
    answer = sessions.value
    answerError = ''
  } else {
    answerError = sessions.ok ? 'the answer was not a list of sessions' : failText(sessions)
  }
  work = list.ok ? list.value : null
  draw()
}

const loadTimeFormat = async (): Promise<void> => {
  const config = await getJson<{ timeFormat?: unknown }>('/api/config')
  if (config.ok) setTimeFormat(parseTimeFormat(config.value.timeFormat))
}

main.addEventListener('click', (event) => {
  copyFromClick(event.target instanceof Element ? event.target : null, say)
})

main.addEventListener('change', (event) => {
  const target = event.target instanceof HTMLInputElement ? event.target : null
  if (target === null || !target.hasAttribute('data-sessions-unlinked')) return
  filter.unlinked = target.checked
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
  if (document.visibilityState !== 'hidden') void reload()
}, pollMs)
