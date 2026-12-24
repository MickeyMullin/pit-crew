// public/sessionsview.ts
// the Sessions tab's filters, table, and drawer's PR switcher, as elements made from GET /api/sessions?days=14&page=<n>&size=<m>, and the address that keeps the filters, the page, and the open drawer (section 14 of DESIGN.md, The Sessions tab and session lines). Pure but for the elements: every control carries a data attribute that public/sessionspage.ts acts on, the filter bar is made once and kept, so a redraw of the list never touches a field being typed in, and every string from a session is set as text, never as HTML
import type { SessionListing, SessionListPage } from '../src/sessionlines.ts'
import { h, newTab } from './dom.ts'
import { formatAge, plural } from './format.ts'
import { lineText, providerLabels, resumeCommand } from './sessionline.ts'
import { stageChip } from './workview.ts'

// the days the tab reads, which the line above its filters names
export const sessionWindowDays = 14

// every session of a read that asks for no page, as a work item's page reads its own
export type SessionsAnswer = { repo: string, scannedAt: string | null, sessions: SessionListing[] }

// the filters as the bar holds them; an empty string keeps everything, and unlinked is 'true' or empty
export type SessionsFilter = { q: string, provider: string, origin: string, pr: string, work: string, unlinked: string }
export type FilterName = keyof SessionsFilter

export const noFilter = (): SessionsFilter => ({ q: '', provider: '', origin: '', pr: '', work: '', unlinked: '' })
export const isFiltered = (filter: SessionsFilter): boolean => Object.values(filter).some((value) => value.trim() !== '')

type Choice = { name: 'provider' | 'origin', label: string, options: readonly (readonly [value: string, text: string])[] }

export const filterChoices: readonly Choice[] = [
  { name: 'provider', label: 'Provider', options: [['', 'Every provider'], ['claude', providerLabels.claude], ['codex', providerLabels.codex], ['hermes', providerLabels.hermes]] },
  { name: 'origin', label: 'Started by', options: [['', 'Started by anything'], ['pitview', 'Started by Pit View'], ['discovered', 'Found on disk']] },
]

const isNumber = (text: string): boolean => text.trim() === '' || /^#?[1-9]\d{0,8}$/.test(text.trim())

// what is wrong with a number typed, or null; the server is not asked with one it would refuse
export const filterProblem = (filter: SessionsFilter): string | null => {
  if (!isNumber(filter.pr)) return 'The PR filter takes a PR number, such as 101.'
  return isNumber(filter.work) ? null : 'The work item filter takes a work item\'s number, such as 1301.'
}

// the filters set, as the route and the address both write them: trimmed, and a number without its #
const queryOf = (filter: SessionsFilter): [string, string][] => Object.entries(filter).flatMap(([name, value]): [string, string][] => {
  const text = name === 'pr' || name === 'work' ? value.trim().replace(/^#/, '') : value.trim()
  return text === '' ? [] : [[name, text]]
})

// list is the held list the page is cut from, or empty for the sessions as they stand
export const sessionsRoute = (filter: SessionsFilter, page: number, size: number, list = ''): string =>
  `/api/sessions?${new URLSearchParams([['days', String(sessionWindowDays)], ...queryOf(filter), ['page', String(page)], ['size', String(size)], ...list === '' ? [] : [['list', list]]])}`

// the drawer that is open: its PR, and the session it was opened from, empty when none
export type OpenDrawer = { number: number, session: string }

// the page's own address with its filters, its page past the first, and the open drawer
export const sessionsAddress = (filter: SessionsFilter, page: number, open: OpenDrawer | null = null): string => {
  const drawer: [string, string][] = open === null ? [] : [['open', String(open.number)], ...open.session === '' ? [] : [['session', open.session] as [string, string]]]
  const query = new URLSearchParams([...queryOf(filter), ...page > 1 ? [['page', String(page)]] : [], ...drawer]).toString()
  return query === '' ? '/sessions' : `/sessions?${query}`
}

// the filters and the page an address names; a choice that is none of its filter's, and a page that is no page, are left out, since the bar could not show them
export const addressFilter = (search: string): { filter: SessionsFilter, page: number, open?: OpenDrawer } => {
  const query = new URLSearchParams(search)
  const filter = noFilter()
  for (const name of ['q', 'pr', 'work'] as const) filter[name] = query.get(name) ?? ''
  for (const { name, options } of filterChoices) filter[name] = options.find(([value]) => value === query.get(name))?.[0] ?? ''
  if (query.get('unlinked') === 'true') filter.unlinked = 'true'
  const page = query.get('page') ?? ''
  const number = query.get('open') ?? ''
  const open = /^[1-9]\d{0,8}$/.test(number) ? { open: { number: Number(number), session: query.get('session') ?? '' } } : {}
  return { filter, page: /^[1-9]\d{0,5}$/.test(page) ? Number(page) : 1, ...open }
}

export const filterBar = (filter: SessionsFilter): HTMLElement => {
  const field = (name: 'q' | 'pr' | 'work', label: string, type: string): HTMLElement => {
    const input = h('input', { type, class: `input sessions-${name}`, 'data-sessions-filter': name, 'aria-label': label, placeholder: label, autocomplete: 'off', spellcheck: 'false' })
    input.value = filter[name]
    return input
  }
  const unlinked = h('input', { id: 'sessions-unlinked', type: 'checkbox', 'data-sessions-filter': 'unlinked' })
  unlinked.checked = filter.unlinked === 'true'
  return h('div', { class: 'work-filters', role: 'search', 'aria-label': 'Filter the sessions' },
    field('q', 'Search by title, last line, or branch', 'search'),
    filterChoices.map((choice) => {
      const select = h('select', { class: 'input sessions-select', 'data-sessions-filter': choice.name, 'aria-label': choice.label }, choice.options.map(([value, text]) => h('option', { value }, text)))
      select.value = filter[choice.name]
      return select
    }),
    field('pr', 'PR number', 'text'),
    field('work', 'Work item number', 'text'),
    h('label', { class: 'sessions-filter', for: 'sessions-unlinked' }, unlinked, ' Unlinked only'),
    h('button', { type: 'button', class: 'button button-small', 'data-sessions-clear': '' }, 'Clear filters'))
}

// unlinked: no PR and no work item, the server's own rule (isUnlinked in src/sessionlines.ts), which a test keeps in step
export const isUnlinkedSession = (session: Pick<SessionListing, 'prNumbers' | 'workItem'>): boolean => session.prNumbers.length === 0 && session.workItem === null

// a PR's address on GitHub; null when the repository is not an owner and a name
export const githubPull = (repo: string, number: number): string | null => /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}/pull/${number}` : null

// the PR a session's row opens: the newest Pit View holds details of, or null when it holds none
export const drawerPr = (session: Pick<SessionListing, 'heldPrs'>): number | null => session.heldPrs.length === 0 ? null : Math.max(...session.heldPrs.map((pr) => pr.number))

// the focus key of the row's Open button, which focus goes back to when the drawer closes
export const openerKey = (session: string): string => `session-open:${session}`

const prLink = (repo: string, number: number, attrs: Record<string, string> = {}): HTMLElement => {
  const href = githubPull(repo, number)
  return href === null ? h('span', { class: 'mono' }, `#${number}`) : h('a', { ...newTab, class: 'mono', href, ...attrs }, `#${number}`)
}

const prCell = (session: SessionListing, repo: string): HTMLElement => {
  if (session.prNumbers.length === 0) return h('td', { class: 'muted' }, 'none')
  const number = drawerPr(session)
  return h('td', { class: 'session-prs' },
    number === null ? null : h('button', { type: 'button', class: 'button button-small session-open', 'data-open-pr': number, 'data-focus-key': openerKey(session.key), 'aria-label': `Open the drawer for #${number}` }, 'Open'),
    session.prNumbers.flatMap((each, index) => {
      const link = prLink(repo, each, { 'data-focus-key': `pr:${session.key}:${each}` })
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
  // data-pr and data-table mark a row that opens a drawer, which the press handling leaves to the row (plainRowOf in drawerview.ts)
  h('tr', { 'data-session': session.key, 'data-pr': drawerPr(session), 'data-table': drawerPr(session) === null ? null : 'sessions' },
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

const sessionsTable = (sessions: readonly SessionListing[], repo: string, nowMs: number): HTMLElement =>
  h('div', { class: 'card' }, h('div', { class: 'table-box' }, h('table', { class: 'work-table sessions-table', 'aria-label': 'Sessions' },
    h('thead', {}, h('tr', {}, ...['Provider', 'Started in', 'Session', 'Branch', 'PR', 'Work item', 'Last activity', 'Resume'].map((label) => h('th', { scope: 'col' }, label)))),
    h('tbody', {}, sessions.map((session) => sessionRow(session, repo, nowMs))))))

// which sessions the page shows, of how many
export const countText = (page: SessionListPage): string => {
  if (page.total === 0) return 'No sessions'
  const from = (page.page - 1) * page.size + 1
  return page.pages === 1 ? plural(page.total, 'session', 'sessions') : `${from} to ${from + page.sessions.length - 1} of ${plural(page.total, 'session', 'sessions')}`
}

// the switcher at the top of the drawer of a session with several PRs: those Pit View holds in a list, with Previous and Next, and the others as links to GitHub
export const prSwitcher = (session: Pick<SessionListing, 'prNumbers' | 'heldPrs'>, current: number, repo: string, go: (number: number, key: string) => void): HTMLElement => {
  const held = session.heldPrs.toSorted((a, b) => a.number - b.number)
  const at = held.findIndex((pr) => pr.number === current)
  const step = (text: string, key: string, label: string, to: number): HTMLElement => {
    const target = held[to]
    const button = h('button', { type: 'button', class: 'button button-small', 'data-focus-key': key, 'aria-label': label, title: label, disabled: target === undefined }, text)
    if (target !== undefined) button.addEventListener('click', () => go(target.number, key))
    return button
  }
  const select = h('select', { class: 'input pr-switcher-select', 'data-focus-key': 'switch-pr', 'aria-label': 'PR of this session' },
    held.map((pr) => h('option', { value: pr.number }, `#${pr.number} ${pr.title}`)))
  select.value = String(current)
  select.addEventListener('change', () => {
    const picked = Number(select.value)
    // the list reads as what the drawer shows until it shows another, which may be refused
    select.value = String(current)
    go(picked, 'switch-pr')
  })
  const others = session.prNumbers.filter((number) => !held.some((pr) => pr.number === number))
  return h('div', { class: 'pr-switcher', role: 'group', 'aria-label': 'This session\'s pull requests' },
    h('div', { class: 'pr-switcher-row' }, step('Previous', 'switch-previous', 'Previous PR of this session', at - 1), select, step('Next', 'switch-next', 'Next PR of this session', at + 1)),
    h('p', { class: 'muted pr-switcher-count' }, `${at + 1} of ${held.length} ${others.length === 0 ? 'in this session' : 'that Pit View holds'}`),
    others.length === 0 ? null : h('p', { class: 'muted pr-switcher-others' }, 'Only on GitHub: ', others.flatMap((number, index) => index === 0 ? [prLink(repo, number)] : [', ', prLink(repo, number)])))
}

// the list under the filter bar: the count and the table; the pager under it is the page's own (pager.ts). A read that failed keeps the list last read, with why above it
export const sessionsList = (page: SessionListPage | null, problem: string, filter: SessionsFilter, nowMs: number): HTMLElement[] => {
  const failed = problem === '' ? [] : [h('p', { class: 'load-state', role: 'alert' }, problem)]
  if (page === null) return failed.length > 0 ? failed : [h('p', { class: 'load-state', role: 'status' }, 'Loading the sessions…')]
  return [
    ...failed,
    h('p', { class: 'section-count' }, countText(page)),
    page.sessions.length === 0
      ? h('p', { class: 'work-empty muted' }, isFiltered(filter) ? `No session of the last ${sessionWindowDays} days matches these filters.` : `No session in the last ${sessionWindowDays} days.`)
      : sessionsTable(page.sessions, page.repo, nowMs),
  ]
}
