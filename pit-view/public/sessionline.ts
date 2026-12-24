// public/sessionline.ts
// a session's last line and its age, as the Board's cards, a work item's page, the PR drawer, and the Sessions tab show it (section 14 of DESIGN.md, The Sessions tab and session lines), and the Copy button beside a resume command. Pure but for the elements: every string from a session is set as text, never as HTML; the Copy button carries its command in a data attribute, which copyFromClick acts on
import type { Provider } from '../src/sessions.ts'
import type { LastLine, OwningSession, SessionListing } from '../src/sessionlines.ts'
import { copyText } from './agentcell.ts'
import { h } from './dom.ts'
import { formatAge } from './format.ts'

export const providerLabels: Readonly<Record<Provider, string>> = { claude: 'Claude', codex: 'Codex', hermes: 'Hermes' }

// the words a session's line reads: its last line, or why there is none
export const lineText = (line: LastLine | null): string => line === null ? 'No message yet.' : line.text

// the age a line is shown with: of its message when that has a time, else of the session's last activity, else none
export const lineAge = (line: LastLine | null, lastAt: string | null, nowMs: number): string | null => {
  const at = line?.at ?? lastAt
  return at === null || Number.isNaN(Date.parse(at)) ? null : formatAge(at, nowMs)
}

// the owning session's line: its provider, its last line, and how long ago, with where it started and its title as the tip
export const sessionLine = (session: OwningSession, nowMs: number): HTMLElement => {
  const age = lineAge(session.lastLine, session.lastAt, nowMs)
  return h('p', { class: 'session-line', 'data-session-line': session.key, title: [session.title, session.startedIn].filter((part) => part !== null && part !== '').join(' · ') },
    h('span', { class: 'session-provider' }, providerLabels[session.provider]),
    ' ',
    h('span', { class: 'session-text' }, lineText(session.lastLine)),
    age === null ? null : h('span', { class: 'session-age muted' }, ` · ${age}`))
}

// the sessions linked to a PR, newest first, as the drawer reads them; the first is the PR's owning session
export const sessionsOfPrRoute = (number: number): string => `/api/sessions?pr=${number}`

// a listed session's line, as the drawer shows the PR's owning session
export const owningLine = (session: SessionListing, nowMs: number): HTMLElement =>
  sessionLine({ key: session.key, provider: session.provider, title: session.title, startedIn: session.startedIn, lastAt: session.lastAt, lastLine: session.lastLine }, nowMs)

// reads that may overlap, of which only the newest begun is shown: begin() before a read, and the answer it returns says, once the read ends, whether a newer one has begun since
export const latestReads = (): { begin: () => () => boolean } => {
  let begun = 0
  return {
    begin: () => {
      begun += 1
      const mine = begun
      return () => mine === begun
    },
  }
}

// a resume command as text a person can select, with Copy beside it
export const resumeCommand = (command: string, focusKey: string, label = 'Copy'): HTMLElement =>
  h('span', { class: 'session-resume' },
    h('code', { class: 'session-command mono' }, command),
    h('button', { type: 'button', class: 'button button-small', 'data-copy-command': command, 'data-focus-key': focusKey, 'aria-label': 'Copy the resume command', title: 'Copy the resume command' }, label))

// the focus key of the control that has focus inside root, so a redraw can give it back; null when focus is elsewhere or on a control with none
export const focusedKey = (root: Element, active: Element | null): string | null =>
  active !== null && root.contains(active) ? active.closest('[data-focus-key]')?.getAttribute('data-focus-key') ?? null : null

// focus back on the control with this key after a redraw, without scrolling to it, so the reader's place stays; when it is gone, focus stays where the redraw left it
export const refocus = (root: Element, key: string | null): void => {
  if (key === null) return
  const found = [...root.querySelectorAll<HTMLElement>('[data-focus-key]')].find((element) => element.getAttribute('data-focus-key') === key)
  found?.focus({ preventScroll: true })
}

// a press on a Copy button puts its command on the clipboard and says so; true when the press was on one
export const copyFromClick = (target: Element | null, say: (text: string) => void): boolean => {
  const button = target?.closest<HTMLElement>('[data-copy-command]') ?? null
  if (button === null) return false
  const command = button.dataset.copyCommand ?? ''
  void copyText(command).then((copied) => say(copied ? 'Resume command copied' : 'Could not copy the resume command: the browser refused the clipboard.'))
  return true
}
