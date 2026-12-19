// public/releasenotes.ts
// the release notes page (release-notes.html): reads GET /api/release-notes once at load and shows
// every release, newest first, through public/releasenotesview.ts, then scrolls to the card the
// address names; the header is the Settings page's, with the version label, the instance badge,
// the theme toggle and Sign out
import { byId, setText } from './dom.ts'
import { loadInstance, showInstance, showSignOut, showVersion } from './instance.ts'
import { releaseCards, stateText } from './releasenotesview.ts'
import type { ReleaseNotes } from './releasenotesview.ts'
import { mountStickyHeader } from './sticky.ts'
import { mountThemeToggle } from './theme.ts'

// the card the address names, such as #release-2 from the header's version label, scrolled to once
// the cards are in: they arrive after the page loads, when the browser found nothing to scroll to
export const revealTarget = (list: HTMLElement, hash: string): void => {
  const id = hash.replace(/^#/, '')
  if (id === '') return
  Array.from(list.querySelectorAll<HTMLElement>('.release-card')).find((card) => card.id === id)?.scrollIntoView({ block: 'start' })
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
  list.replaceChildren(...releaseCards(notes))
  list.hidden = notes.entries.length === 0
  revealTarget(list, window.location.hash)
}

void loadInstance().then((info) => {
  if (info !== null) showInstance(info)
})
mountStickyHeader(byId('site-header'))
mountThemeToggle(byId<HTMLButtonElement>('theme'))
showSignOut(document)
showVersion(document)
void loadReleaseNotes()
