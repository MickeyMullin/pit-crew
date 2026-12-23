// public/sessionsview.ts
// the Sessions tab's rows and its Unlinked only filter, as elements made from GET /api/sessions?days=14 (section 14 of DESIGN.md, The Sessions tab and session lines). Pure but for the elements: every control carries a data attribute that public/sessionspage.ts acts on, and every string from a session is set as text, never as HTML
import type { SessionListing } from '../src/sessionlines.ts'
import { h, newTab } from './dom.ts'
import { formatAge } from './format.ts'
import { lineText, providerLabels, resumeCommand } from './sessionline.ts'
import { stageChip } from './workview.ts'

// the days the tab reads, which its heading names
export const sessionWindowDays = 14
export const sessionsRoute = `/api/sessions?days=${sessionWindowDays}`

export type SessionsAnswer = { repo: string, scannedAt: string | null, sessions: SessionListing[] }

// the tab's one filter, kept in memory only
export type SessionsFilter = { unlinked: boolean }

// unlinked: no PR and no work item, the server's own rule (isUnlinked in src/sessionlines.ts), which a test keeps in step
export const isUnlinkedSession = (session: Pick<SessionListing, 'prNumbers' | 'workItem'>): boolean => session.prNumbers.length === 0 && session.workItem === null

export const filterSessionRows = (sessions: readonly SessionListing[], filter: SessionsFilter): SessionListing[] =>
  filter.unlinked ? sessions.filter(isUnlinkedSession) : [...sessions]

// a PR's address on GitHub; null when the repository is not an owner and a name
export const githubPull = (repo: string, number: number): string | null => /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}/pull/${number}` : null

const prCell = (session: SessionListing, repo: string): HTMLElement => {
  if (session.prNumbers.length === 0) return h('td', { class: 'muted' }, 'none')
  return h('td', { class: 'session-prs' }, session.prNumbers.flatMap((number, index) => {
    const href = githubPull(repo, number)
    const link = href === null ? h('span', { class: 'mono' }, `#${number}`) : h('a', { ...newTab, class: 'mono', href, 'data-focus-key': `pr:${session.key}:${number}` }, `#${number}`)
    return index === 0 ? [link] : [', ', link]
  }))
}

const workCell = (session: SessionListing): HTMLElement => {
  const item = session.workItem
  if (item === null) return h('td', {}, isUnlinkedSession(session) ? h('span', { class: 'chip chip-small tone-gray', 'data-unlinked-session': '' }, 'unlinked') : h('span', { class: 'muted' }, 'none'))
  return h('td', { 'data-work': item.id },
    h('a', { href: `/work/${item.id}`, 'data-focus-key': `work:${session.key}` }, h('span', { class: 'mono muted' }, `#${item.id}`), ' ', item.ticketKey ?? item.title),
    ' ', stageChip(item.stage, item.stageLabel))
}

// one session's row; its title is the session's own, else its id
export const sessionRow = (session: SessionListing, repo: string, nowMs: number): HTMLElement =>
  h('tr', { 'data-session': session.key },
    h('td', {}, providerLabels[session.provider]),
    h('td', {}, session.startedIn),
    h('td', { class: 'session-main' },
      h('div', { class: 'session-title' }, session.title ?? h('span', { class: 'mono' }, session.sessionId)),
      h('div', { class: 'session-text muted', 'data-session-line': session.key }, lineText(session.lastLine))),
    h('td', { class: 'mono' }, session.branch ?? ''),
    prCell(session, repo),
    workCell(session),
    h('td', { class: 'muted' }, session.lastAt === null ? 'unknown' : formatAge(session.lastAt, nowMs)),
    h('td', {}, session.resume === null ? null : resumeCommand(session.resume, `copy:${session.key}`)))

const sessionsTable = (sessions: readonly SessionListing[], total: number, repo: string, nowMs: number): HTMLElement => {
  if (sessions.length === 0) return h('p', { class: 'work-empty muted' }, total === 0 ? `No session in the last ${sessionWindowDays} days.` : 'No session is unlinked.')
  return h('div', { class: 'card' }, h('div', { class: 'table-box' }, h('table', { class: 'work-table sessions-table', 'aria-label': 'Sessions' },
    h('thead', {}, h('tr', {}, ...['Provider', 'Started in', 'Session', 'Branch', 'PR', 'Work item', 'Last activity', 'Resume'].map((label) => h('th', { scope: 'col' }, label)))),
    h('tbody', {}, sessions.map((session) => sessionRow(session, repo, nowMs))))))
}

// the tab: its heading, the filter, and the table
export const sessionsPage = (answer: SessionsAnswer, filter: SessionsFilter, nowMs: number): HTMLElement[] => {
  const shown = filterSessionRows(answer.sessions, filter)
  const unlinked = h('input', { id: 'sessions-unlinked', type: 'checkbox', 'data-sessions-unlinked': '', 'data-focus-key': 'sessions-unlinked' })
  unlinked.checked = filter.unlinked
  return [
    h('h1', { class: 'work-page-title' }, 'Sessions', ' ', h('span', { class: 'muted' }, `· last ${sessionWindowDays} days`)),
    h('div', { class: 'work-filters' },
      h('label', { class: 'sessions-filter', for: 'sessions-unlinked' }, unlinked, ' Unlinked only'),
      h('span', { class: 'section-count' }, `${shown.length} of ${answer.sessions.length}`)),
    h('div', { id: 'sessions-list' }, sessionsTable(shown, answer.sessions.length, answer.repo, nowMs)),
  ]
}
