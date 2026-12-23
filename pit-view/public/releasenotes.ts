// public/releasenotes.ts
// the release notes page (release-notes.html): reads GET /api/release-notes once at load and shows every release, grouped by day with the newest day first, through public/releasenotesview.ts, opens and closes the days, and opens the day of the card the address names before scrolling to it; the left panel is every page's (public/sidebar.ts)
import { byId, setText } from './dom.ts'
import { releaseDays, setDayOpen, stateText } from './releasenotesview.ts'
import type { ReleaseNotes } from './releasenotesview.ts'
import { mountSidebar } from './sidebar.ts'
import { mountStickyHeader } from './sticky.ts'

// the card the address names, such as #release-2 from the left panel's version label: its day is opened, then it is scrolled to. The cards arrive after the page loads, when the browser found nothing to scroll to
export const revealTarget = (list: HTMLElement, hash: string): void => {
  const id = hash.replace(/^#/, '')
  if (id === '') return
  const card = Array.from(list.querySelectorAll<HTMLElement>('.release-card')).find((each) => each.id === id)
  if (card === undefined) return
  const day = card.closest('.release-day')
  if (day !== null) setDayOpen(day, true)
  card.scrollIntoView({ block: 'start' })
}

export const loadReleaseNotes = async (): Promise<void> => {
  const state = byId('load-state')
  const list = byId('releases')
  let notes: ReleaseNotes
  try {
    const response = await fetch('/api/release-notes', { cache: 'no-store' })
    if (!response.ok) throw new Error(`the server answered ${response.status}`)
    notes = await response.json() as ReleaseNotes
  } catch (error) {
    setText(state, `The release notes could not be loaded: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  const text = stateText(notes)
  if (text === null) state.hidden = true
  else setText(state, text)
  list.replaceChildren(...releaseDays(notes))
  list.hidden = notes.entries.length === 0
  revealTarget(list, window.location.hash)
}

mountSidebar(document, 'release-notes')
mountStickyHeader(byId('site-header'))

byId('releases').addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null
  if (target === null) return
  const list = byId('releases')
  const toggle = target.closest('.release-day-toggle')
  const day = toggle?.closest('.release-day')
  if (day !== null && day !== undefined) return setDayOpen(day, toggle?.getAttribute('aria-expanded') !== 'true')
  const all = target.closest('[data-expand-all]') !== null
  if (!all && target.closest('[data-collapse-all]') === null) return
  for (const each of Array.from(list.querySelectorAll('.release-day'))) setDayOpen(each, all)
})

window.addEventListener('hashchange', () => revealTarget(byId('releases'), window.location.hash))

// a link to the hash the address already has, such as the version label pressed again, fires no hashchange
document.addEventListener('click', (event) => {
  const link = event.target instanceof Element ? event.target.closest('a[href]') : null
  const href = link?.getAttribute('href') ?? ''
  const at = href.indexOf('#')
  if (at >= 0 && href.slice(at) === window.location.hash && (at === 0 || href.slice(0, at) === '/release-notes.html')) revealTarget(byId('releases'), window.location.hash)
})
void loadReleaseNotes()
