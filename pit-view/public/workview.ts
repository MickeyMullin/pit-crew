// public/workview.ts
// what the Work tab and a work item's page show (section 13 of DESIGN.md, The pages), as elements made from the routes' answers. Pure but for the elements: every control carries a data attribute that public/workpage.ts acts on, and every string from Dispatch or GitHub is set as text, never as HTML
import type { DispatchNote } from '../src/dispatch.ts'
import type { LinkView, PrState, Stage, UnlinkedPr, WorkItemDetail, WorkItemView, WorkList, WorkPr, WorkTask } from '../src/work.ts'
import { buildPanel } from './buildview.ts'
import type { BuildPanel } from './buildview.ts'
import type { Tone } from './cells.ts'
import { h, newTab } from './dom.ts'
import { formatDayClock } from './format.ts'
import { safeHref } from './safeurl.ts'
import { statedBlock, verdictBlock } from './verdictview.ts'
import { lineAge, lineText, providerLabels, resumeCommand, sessionLine } from './sessionline.ts'
import type { SessionListing } from '../src/sessionlines.ts'

export const stageTones: Readonly<Record<Stage, Tone>> = {
  done: 'green',
  verify: 'purple',
  needsYou: 'amber',
  agentsWorking: 'blue',
  waitingOnReview: 'blue',
  building: 'blue',
  blocked: 'red',
  ready: 'gray',
  planned: 'gray',
}

export const prStateLabels: Readonly<Record<PrState, string>> = { open: 'open', draft: 'draft', merged: 'merged', closed: 'closed unmerged', unknown: 'state unknown' }
const prStateTones: Readonly<Record<PrState, Tone>> = { open: 'blue', draft: 'gray', merged: 'green', closed: 'red', unknown: 'gray' }

const chip = (label: string, tone: Tone, attrs: Record<string, string> = {}): HTMLSpanElement => h('span', { ...attrs, class: `chip chip-small tone-${tone}` }, label)

// a ticket key as a link to it in Jira, in a new tab, or null when it has no address or one the page's URL check refuses
export const ticketAnchor = (key: string, url: string | null | undefined, focusKey: string, cls: string | null = null, label: string = key): HTMLElement | null => {
  const href = safeHref(url)
  return href === null ? null : h('a', { ...newTab, class: cls, href, 'data-focus-key': focusKey, title: `Open ${key.toUpperCase()} in Jira` }, label)
}

export const stageChip = (stage: Stage, label: string): HTMLSpanElement => chip(label, stageTones[stage], { 'data-stage': stage })
export const prStateChip = (state: PrState): HTMLSpanElement => chip(prStateLabels[state], prStateTones[state], { 'data-state': state })

// the Work tab's filters, kept in memory only
export type WorkFilter = { stage: Stage | '', q: string }

export const filterItems = (items: readonly WorkItemView[], filter: WorkFilter): WorkItemView[] => {
  const q = filter.q.trim().toLowerCase()
  return items.filter((item) => (filter.stage === '' || item.stage === filter.stage) &&
    (q === '' || item.title.toLowerCase().includes(q) || (item.ticketKey ?? '').toLowerCase().includes(q) || `#${item.id}` === q || String(item.id) === q))
}

const prChips = (prs: readonly WorkPr[]): HTMLElement =>
  h('span', { class: 'chips' }, prs.map((pr) => h('span', { class: 'work-pr-chip', 'data-pr': pr.number }, h('span', { class: 'mono' }, `#${pr.number}`), ' ', prStateChip(pr.state))))

// the list of work items: one row each, its id and title linking to its page
export const itemsTable = (items: readonly WorkItemView[], total: number): HTMLElement => {
  if (items.length === 0) return h('p', { class: 'work-empty muted' }, total === 0 ? 'No work items.' : 'No work item matches.')
  return h('div', { class: 'card' }, h('div', { class: 'table-box' }, h('table', { class: 'work-table', 'aria-label': 'Work items' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Item'), h('th', { scope: 'col' }, 'Ticket'), h('th', { scope: 'col' }, 'Stage'), h('th', { scope: 'col' }, 'PRs'))),
    h('tbody', {}, items.map((item) => h('tr', { 'data-work': item.id },
      h('td', {}, h('a', { class: 'work-title-link', href: `/work/${item.id}` }, h('span', { class: 'mono muted' }, `#${item.id}`), ' ', item.title)),
      h('td', { class: 'mono' }, item.ticketKey === null ? '' : ticketAnchor(item.ticketKey, item.ticketUrl, `ticket:${item.id}`) ?? item.ticketKey),
      h('td', {}, stageChip(item.stage, item.stageLabel)),
      h('td', {}, item.prs.length === 0 ? h('span', { class: 'muted' }, 'none') : prChips(item.prs))))))))
}

export const unlinkedReason = (pr: UnlinkedPr): string => pr.reason ?? 'No ticket key that names a work item, and no dispatch-<id> in its branch.'

// the open PRs no work item has, each with Create work item and Attach
export const unlinkedSection = (unlinked: readonly UnlinkedPr[]): HTMLElement =>
  h('section', { class: 'work-section', 'aria-labelledby': 'work-unlinked-heading' },
    h('h2', { id: 'work-unlinked-heading', class: 'work-heading' }, 'Unlinked PRs', ' ', h('span', { class: 'section-count' }, String(unlinked.length))),
    unlinked.length === 0
      ? h('p', { class: 'work-empty muted' }, 'Every open PR is on a work item.')
      : h('div', { class: 'card' }, h('div', { class: 'table-box' }, h('table', { class: 'work-table', 'aria-label': 'Unlinked PRs' },
        h('tbody', {}, unlinked.map((pr) => h('tr', { 'data-unlinked': pr.number },
          h('td', {}, prLink(pr.number, pr.url, `unlinked-pr:${pr.number}`), ' ', pr.title),
          h('td', { class: 'muted' }, unlinkedReason(pr)),
          h('td', { class: 'work-actions' },
            h('button', { type: 'button', class: 'button button-small', 'data-work-create': pr.number, 'data-focus-key': `unlinked-create:${pr.number}` }, 'Create work item'),
            h('button', { type: 'button', class: 'button button-small', 'data-work-attach': pr.number, 'data-focus-key': `unlinked-attach:${pr.number}` }, 'Attach')))))))))

const prLink = (number: number, url: string | null, focusKey: string | null = null): HTMLElement => {
  const href = safeHref(url)
  return href === null ? h('span', { class: 'mono' }, `#${number}`) : h('a', { ...newTab, class: 'mono', href, 'data-focus-key': focusKey }, `#${number}`)
}

// the Work tab: the note, the filters, the list, and the unlinked PRs
export const workListPage = (list: WorkList, filter: WorkFilter): HTMLElement[] => {
  const stageSelect = h('select', { id: 'work-stage', class: 'input', 'aria-label': 'Stage' },
    h('option', { value: '' }, 'Every stage'),
    ...[...new Set(list.items.map((item) => item.stage))].map((stage) => h('option', { value: stage }, list.items.find((item) => item.stage === stage)?.stageLabel ?? stage)))
  stageSelect.value = filter.stage
  const search = h('input', { id: 'work-search', class: 'input', type: 'search', placeholder: 'Search work items', 'aria-label': 'Search work items by title, ticket, or #id', autocomplete: 'off', spellcheck: 'false' })
  search.value = filter.q
  const shown = filterItems(list.items, filter)
  const parts: (HTMLElement | null)[] = [
    list.note === null ? null : h('p', { class: 'work-note', role: 'status' }, list.note),
    h('div', { class: 'work-filters' }, stageSelect, search, h('span', { class: 'section-count' }, `${shown.length} of ${list.items.length}`)),
    h('div', { id: 'work-items' }, itemsTable(shown, list.items.length)),
    unlinkedSection(list.unlinked),
  ]
  return parts.filter((element): element is HTMLElement => element !== null)
}

// what the page knows of the Dispatch task: reading, read, or why it could not be
export type TaskState = { state: 'loading' } | { state: 'ok', task: WorkTask } | { state: 'failed', error: string }

const panel = (key: string, title: string, ...children: (Node | string | null)[]): HTMLElement =>
  h('section', { class: 'work-panel', 'data-panel': key, 'aria-labelledby': `work-panel-${key}` },
    h('h3', { id: `work-panel-${key}`, class: 'work-panel-title' }, title),
    ...children)

const taskProblem = (task: TaskState): HTMLElement | null => {
  if (task.state === 'loading') return h('p', { class: 'muted' }, 'Reading Dispatch…')
  if (task.state === 'failed') return h('p', { class: 'work-problem' }, `Dispatch could not be read: ${task.error} `, h('button', { type: 'button', class: 'button button-small', 'data-task-retry': '' }, 'Try again'))
  return null
}

const goalPanel = (task: TaskState, busyItems: ReadonlySet<number>): HTMLElement => {
  const problem = taskProblem(task)
  if (problem !== null || task.state !== 'ok') return panel('goal', 'Goal', problem)
  const { body, checklist } = task.task
  const href = safeHref(task.task.url)
  return panel('goal', 'Goal',
    body.trim() === '' ? h('p', { class: 'muted' }, 'The Dispatch task has no body.') : h('div', { class: 'work-body' }, body),
    checklist.length === 0
      ? h('p', { class: 'muted' }, 'No checklist.')
      : h('ul', { class: 'work-checklist', 'aria-label': 'Checklist' }, checklist.map((item) => h('li', {},
        h('label', { class: 'work-check' },
          h('input', { type: 'checkbox', 'data-check-item': item.id, checked: item.checked, disabled: busyItems.has(item.id) }),
          h('span', {}, item.text))))),
    href === null ? null : h('p', { class: 'work-edit' }, h('a', { ...newTab, href }, 'Edit in Dispatch')))
}

const linkedHow = (link: { origin: string | null, actor: string | null }): string => {
  if (link.origin === 'auto') return 'by its ticket or branch'
  if (link.origin === 'launch') return 'by a launch'
  return link.actor === null ? 'by hand' : `by hand (${link.actor})`
}

const deliveryPanel = (item: WorkItemDetail, repo: string, attachError: string): HTMLElement => {
  const removed = item.removedLinks.filter((link) => link.kind === 'pr')
  const input = h('input', { id: 'work-attach-pr', class: 'input mono', type: 'text', inputmode: 'numeric', placeholder: 'PR number', autocomplete: 'off', 'aria-label': 'PR number to attach' })
  return panel('delivery', 'Delivery',
    item.prs.length === 0
      ? h('p', { class: 'muted' }, 'No PR is attached.')
      : h('table', { class: 'work-table', 'aria-label': 'PRs' },
        h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'PR'), h('th', { scope: 'col' }, 'State'), h('th', { scope: 'col' }, 'Linked'), h('th', { scope: 'col' }, h('span', { class: 'sr-only' }, 'Actions')))),
        h('tbody', {}, item.prs.map((pr) => h('tr', { 'data-pr-link': pr.linkId },
          h('td', {},
            h('button', { type: 'button', class: 'work-pr-open', 'data-open-pr': pr.number, 'data-focus-key': `work-pr:${pr.number}`, title: 'Open the PR\'s drawer' }, h('span', { class: 'mono' }, `#${pr.number}`), ' ', pr.title ?? ''),
            ' ', prLink(pr.number, pr.url ?? githubPull(repo, pr.number))),
          h('td', {}, prStateChip(pr.state)),
          h('td', { class: 'muted' }, linkedHow(item.links.find((link) => link.id === pr.linkId) ?? { origin: pr.origin, actor: null })),
          h('td', { class: 'work-actions' }, h('button', { type: 'button', class: 'button button-small', 'data-detach': pr.linkId, 'aria-label': `Detach #${pr.number}` }, 'Detach')))))),
    removed.length === 0 ? null : h('p', { class: 'hint' }, `Detached by hand, so not linked again automatically: ${removed.map((link) => `#${link.ref.split('#').pop() ?? link.ref}`).join(', ')}.`),
    h('form', { class: 'work-attach', 'data-attach-form': '', novalidate: true },
      h('label', { class: 'work-form-label', for: 'work-attach-pr' }, 'Attach a PR'), input,
      h('button', { type: 'submit', class: 'button button-small' }, 'Attach'),
      h('span', { class: 'work-form-status', role: 'status', 'data-tone': attachError === '' ? null : 'red' }, attachError)))
}

const githubPull = (repo: string, number: number): string | null => /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}/pull/${number}` : null

const linkList = (links: readonly LinkView[], label: (link: LinkView) => string, empty: string): HTMLElement =>
  links.length === 0 ? h('p', { class: 'muted' }, empty) : h('ul', { class: 'work-links' }, links.map((link) => h('li', { 'data-link': link.id }, label(link), ' ', h('span', { class: 'muted' }, linkedHow(link)))))

const sourceLabel = (link: LinkView): string => link.kind === 'register' ? `Register line ${link.ref}` : link.kind === 'ticket' ? `Ticket ${link.ref}` : `${link.kind} ${link.ref}`
// the Sources panel: each linked register line with its source kind, its text, its source link when it has an http or https one (section 16, The Inbox and promotion), what its source states, and its research verdict and evidence, each when it has them (section 16, Two writers of a verdict), then the tickets, as their refs
const sourcesList = (item: WorkItemDetail, links: readonly LinkView[]): HTMLElement => {
  if (links.length === 0) return h('p', { class: 'muted' }, 'No register line or ticket is linked.')
  return h('ul', { class: 'work-links' }, links.map((link) => {
    const line = link.kind === 'register' ? item.registerLines?.find((each) => String(each.number) === link.ref) : undefined
    if (line === undefined) return h('li', { 'data-link': link.id }, sourceLabel(link), ' ', h('span', { class: 'muted' }, linkedHow(link)))
    const href = safeHref(line.sourceUrl)
    return h('li', { 'data-link': link.id, 'data-register-line': line.number },
      h('div', {}, `Register line ${line.number}`, h('span', { class: 'muted' }, ` · ${line.sourceKind} · ${link.origin === 'auto' ? 'by its ticket key' : linkedHow(link)}`), href === null ? null : [' · ', h('a', { ...newTab, href }, 'Source')]),
      line.text === null ? null : h('div', { class: 'work-body' }, line.text),
      statedBlock(line),
      verdictBlock(line))
  }))
}
const sessionLabel = (link: LinkView): string => link.kind === 'branch' ? `Branch ${link.ref}` : link.kind === 'handoff' ? `Handoff ${link.ref}` : `Session ${link.ref}`

const noteLine = (note: DispatchNote, nowMs: number): HTMLElement =>
  h('li', { class: 'work-note-line' },
    h('div', { class: 'work-note-head' }, h('b', {}, note.actor ?? 'someone'), note.at === null ? null : h('span', { class: 'muted' }, ` · ${formatDayClock(note.at, nowMs)}`)),
    h('div', { class: 'work-body' }, note.text))

const activityPanel = (task: TaskState, nowMs: number): HTMLElement => {
  const problem = taskProblem(task)
  if (problem !== null || task.state !== 'ok') return panel('activity', 'Activity', problem)
  return panel('activity', 'Activity',
    task.task.notes.length === 0 ? h('p', { class: 'muted' }, 'No notes on the Dispatch task.') : h('ol', { class: 'work-notes', 'aria-label': 'Dispatch notes, newest first' }, task.task.notes.map((note) => noteLine(note, nowMs))))
}

// the item's sessions as GET /api/sessions?work=<id> answers them: reading, read, or why they could not be
export type ItemSessions = { state: 'loading' } | { state: 'ok', sessions: SessionListing[] } | { state: 'failed', error: string }

export type ItemPageState = { item: WorkItemDetail, task: TaskState, repo: string, nowMs: number, attachError: string, busyItems: ReadonlySet<number>, sessions?: ItemSessions, build?: BuildPanel }

// one of the item's sessions: its provider, title, where it started, and age, its last line, and its resume command with Copy
const sessionEntry = (session: SessionListing, nowMs: number): HTMLElement => {
  const age = lineAge(null, session.lastAt, nowMs)
  return h('li', { class: 'work-session', 'data-session': session.key },
    h('div', {}, h('b', {}, providerLabels[session.provider]), ' ', session.title ?? h('span', { class: 'mono' }, session.sessionId), h('span', { class: 'muted' }, ` · ${session.startedIn}${age === null ? '' : ` · ${age}`}`)),
    h('div', { class: 'session-text muted', 'data-session-line': session.key }, lineText(session.lastLine)),
    session.resume === null ? null : resumeCommand(session.resume, `copy:${session.key}`))
}

// the Sessions panel: the owning session's line, the item's sessions with their resume commands, then the branches, the handoffs, and any linked session the scanners have not found, as their refs
const sessionsPanel = (item: WorkItemDetail, sessions: ItemSessions | undefined, nowMs: number): HTMLElement => {
  const listed = sessions?.state === 'ok' ? sessions.sessions : null
  const refs = item.links.filter((link) => link.kind === 'branch' || link.kind === 'handoff' || (link.kind === 'session' && !(listed ?? []).some((session) => session.key === link.ref)))
  return panel('sessions', 'Sessions',
    item.session == null ? null : sessionLine(item.session, nowMs),
    sessions === undefined ? null
      : sessions.state === 'loading' ? h('p', { class: 'muted' }, 'Reading the sessions…')
        : sessions.state === 'failed' ? h('p', { class: 'work-problem' }, `The sessions could not be read: ${sessions.error}`)
          : sessions.sessions.length === 0 ? h('p', { class: 'muted' }, 'No session is on this item.')
            : h('ul', { class: 'work-sessions' }, sessions.sessions.map((session) => sessionEntry(session, nowMs))),
    refs.length === 0 && listed !== null ? null : linkList(refs, sessionLabel, 'No session, branch, or handoff is linked.'))
}

// one work item's page: the way back, the header, then Goal, Delivery, and Sources beside Build, Sessions, and Activity
export const workItemPage = ({ item, task, repo, nowMs, attachError, busyItems, sessions, build }: ItemPageState): HTMLElement[] => {
  const href = task.state === 'ok' ? safeHref(task.task.url) : null
  const sources = item.links.filter((link) => link.kind === 'register' || link.kind === 'ticket')
  const parts: (HTMLElement | null)[] = [
    h('p', { class: 'work-crumbs' }, h('a', { href: '/work' }, 'Work'), ` / Work item #${item.id}`),
    h('div', { class: 'work-item-head' },
      h('h2', { class: 'work-page-title' }, item.title),
      stageChip(item.stage, item.stageLabel),
      item.ticketKey === null ? null : ticketAnchor(item.ticketKey, item.ticketUrl, `ticket:${item.id}`, 'chip chip-small chip-link tone-blue mono') ?? chip(item.ticketKey, 'blue', { class: 'mono' }),
      href === null ? h('span', { class: 'muted' }, `Dispatch #${item.id}`) : h('a', { ...newTab, href }, `Dispatch #${item.id}`)),
    item.blockers.length === 0 ? null : h('p', { class: 'work-problem' }, `Blocked: ${item.blockers.map((blocker) => blocker.reason ?? blocker.title ?? blocker.code).join('; ')}`),
    h('div', { class: 'work-columns' },
      h('div', { class: 'work-column' },
        goalPanel(task, busyItems),
        deliveryPanel(item, repo, attachError),
        panel('sources', 'Sources', sourcesList(item, sources))),
      h('div', { class: 'work-column' },
        build === undefined ? null : buildPanel(item, build, nowMs),
        sessionsPanel(item, sessions, nowMs),
        activityPanel(task, nowMs))),
  ]
  return parts.filter((element): element is HTMLElement => element !== null)
}
