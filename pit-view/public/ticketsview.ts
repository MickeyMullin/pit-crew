// public/ticketsview.ts
// the Tickets tab (section 16 of DESIGN.md, The Tickets tab), as elements made from GET /api/tickets: where the tickets came from and how old they are, the Needs attention group of mismatches on top, then the rest. Pure but for the elements: each control carries a data attribute that public/ticketspage.ts acts on, every string from a ticket is set as text, never as HTML, and a link out to Jira is made only through the page's URL check. Nothing here writes anywhere
import type { TicketRow, TicketsAnswer } from '../src/tickets.ts'
import { avatar } from './cells.ts'
import { h, newTab } from './dom.ts'
import { formatAge } from './format.ts'
import { safeHref } from './safeurl.ts'
import { idleImport, importBar } from './ticketimport.ts'
import type { ImportState } from './ticketimport.ts'
import { prStateChip, stageChip } from './workview.ts'

export const ticketsRoute = '/api/tickets'

// the tab's one filter, kept in memory only: the viewer's tickets, or everyone's
export type TicketsFilter = { everyone: boolean }

export const shownTickets = (tickets: readonly TicketRow[], filter: TicketsFilter): TicketRow[] => filter.everyone ? [...tickets] : tickets.filter((ticket) => ticket.mine)

const ago = (iso: string, nowMs: number): string => `${formatAge(iso, nowMs)} ago`

// where the tickets came from and how old they are, in words, and whether it is a problem the owner should see
export const sourceLine = (answer: Pick<TicketsAnswer, 'jira' | 'snapshotAt' | 'jiraReadAt' | 'csv'>, nowMs: number): { text: string, problem: boolean } => {
  const { jira, snapshotAt, jiraReadAt, csv } = answer
  const snapshot = snapshotAt === null ? null : `the intake snapshot, received ${ago(snapshotAt, nowMs)}`
  const lastRead = jiraReadAt === null ? null : `Jira, read ${ago(jiraReadAt, nowMs)}`
  const imported = csv === null ? null : `made ${ago(csv.importedAt, nowMs)}`
  const parts = [lastRead, snapshot, imported === null ? null : `a CSV import, ${imported}`].filter((part): part is string => part !== null)
  // each part has a comma of its own, so three are set apart by semicolons
  const asOf = parts.length < 3 ? parts.join(' and ') : `${parts.slice(0, -1).join('; ')}; and ${parts.at(-1) ?? ''}`
  const shown = asOf === '' ? 'No ticket has been read yet.' : `Shown as last read from ${asOf}.`
  if (jira.state === 'ok') return { text: `Read from Jira${jira.site === null ? '' : ` at ${jira.site}`} ${jiraReadAt === null ? 'just now' : ago(jiraReadAt, nowMs)}, at each refresh${jira.complete === false ? '; the read stopped at its page limit, so some tickets may be missing' : ''}.${imported === null ? '' : ` The last CSV import was ${imported}.`}`, problem: jira.complete === false }
  if (jira.state === 'failed') {
    const reason = jira.error ?? 'no reason was given'
    return { text: `Jira could not be read: ${reason}${/[.!?]$/.test(reason) ? '' : '.'} ${shown}`, problem: true }
  }
  if (jira.state === 'unread') return { text: `Jira has not been read yet; it is read at each refresh. ${shown}`, problem: false }
  if (asOf === '') return { text: 'No ticket has arrived yet: none came in an intake batch or a CSV import, and Jira is not read directly until jira.json is made beside config.json.', problem: false }
  return { text: `From ${asOf}. Jira is not read directly until jira.json is made beside config.json.`, problem: false }
}

const ticketLink = (ticket: TicketRow): HTMLElement => {
  const href = safeHref(ticket.link)
  return href === null
    ? h('span', { class: 'mono' }, ticket.key)
    : h('a', { ...newTab, class: 'mono', href, 'data-focus-key': `ticket:${ticket.key}`, title: `Open ${ticket.key} in Jira` }, ticket.key)
}

const statusChip = (ticket: TicketRow): HTMLElement => {
  const category = ticket.statusCategory?.toLowerCase() ?? ''
  const tone = ticket.done ? 'green' : category === 'indeterminate' ? 'blue' : 'gray'
  return h('span', { class: `chip chip-small tone-${tone}`, 'data-status': ticket.status ?? '' }, ticket.status ?? 'no status')
}

const prsCell = (ticket: TicketRow): HTMLElement => {
  if (ticket.prs.length === 0) return h('td', { class: 'muted' }, 'none')
  return h('td', {}, h('span', { class: 'chips' }, ticket.prs.map((pr) => {
    const href = safeHref(pr.url)
    const number = href === null ? h('span', { class: 'mono' }, `#${pr.number}`) : h('a', { ...newTab, class: 'mono', href, 'data-focus-key': `pr:${ticket.key}:${pr.number}` }, `#${pr.number}`)
    return h('span', { class: 'work-pr-chip', 'data-pr': pr.number }, number, ' ', prStateChip(pr.state))
  })))
}

const workCell = (ticket: TicketRow): HTMLElement => {
  if (ticket.workItems.length === 0) return h('td', { class: 'muted' }, 'none')
  return h('td', {}, ticket.workItems.map((item) => h('div', { 'data-work': item.id },
    h('a', { href: `/work/${item.id}`, 'data-focus-key': `work:${ticket.key}:${item.id}` }, h('span', { class: 'mono muted' }, `#${item.id}`), ' ', item.title),
    ' ', stageChip(item.stage, item.stageLabel))))
}

// the assignee: the person in Settings they are, with Jira's name as the tooltip, or the name as it came
const assigneeCell = ({ assignee, person }: TicketRow): HTMLElement => person === null
  ? h('td', { class: 'muted', 'data-assignee': '' }, assignee ?? 'unassigned')
  : h('td', { 'data-assignee': '' }, h('span', { class: 'person' }, avatar(person, 'closed'), h('span', { class: 'person-name', title: assignee ?? '' }, person.alias)))

// one ticket's row; in Needs attention its flags stand under its summary
export const ticketRow = (ticket: TicketRow, nowMs: number): HTMLElement =>
  h('tr', { 'data-ticket': ticket.key },
    h('td', {}, ticketLink(ticket)),
    h('td', { class: 'ticket-main' },
      h('div', {}, ticket.summary ?? h('span', { class: 'muted' }, 'No summary')),
      ticket.notInLatestImport ? h('div', {}, h('span', { class: 'chip chip-small tone-gray', 'data-not-in-import': '', title: 'It came in an earlier CSV import and the latest one does not hold it, so it is shown as last known' }, 'Not in the latest import')) : null,
      ticket.flags.length === 0 ? null : h('ul', { class: 'ticket-flags' }, ticket.flags.map((flag) => h('li', { class: 'ticket-flag', 'data-flag': flag.kind }, flag.text)))),
    h('td', {}, statusChip(ticket)),
    assigneeCell(ticket),
    prsCell(ticket),
    workCell(ticket),
    h('td', { class: 'muted' }, ticket.updated === null || Number.isNaN(Date.parse(ticket.updated)) ? '' : formatAge(ticket.updated, nowMs)))

const ticketTable = (label: string, tickets: readonly TicketRow[], nowMs: number): HTMLElement =>
  h('div', { class: 'card' }, h('div', { class: 'table-box' }, h('table', { class: 'work-table tickets-table', 'aria-label': label },
    h('thead', {}, h('tr', {}, ...['Ticket', 'Summary', 'Status', 'Assignee', 'PRs', 'Work item', 'Updated'].map((name) => h('th', { scope: 'col' }, name)))),
    h('tbody', {}, tickets.map((ticket) => ticketRow(ticket, nowMs))))))

const group = (id: string, title: string, tickets: readonly TicketRow[], empty: string, nowMs: number): HTMLElement =>
  h('section', { class: 'work-section', 'aria-labelledby': id, 'data-group': id },
    h('h2', { id, class: 'work-heading' }, title, ' ', h('span', { class: 'section-count' }, String(tickets.length))),
    tickets.length === 0 ? h('p', { class: 'work-empty muted' }, empty) : ticketTable(title, tickets, nowMs))

// which assignee of the exports is the viewer, chosen from the names the imports themselves held, since a newer stored row may name them otherwise: asked once there is an import, unless the Jira reader or their Jira names in Settings have said who they are; a name already chosen can always be changed
const viewerPicker = (answer: TicketsAnswer): HTMLElement | null => {
  const { viewerName, viewerKnown, viewerMapped, csv, csvAssignees } = answer
  if (viewerMapped) return null
  if (viewerName === null && (csv === null || viewerKnown)) return null
  const names = [...new Set([...csvAssignees, ...viewerName === null ? [] : [viewerName]])].sort((a, b) => a.localeCompare(b))
  const select = h('select', { id: 'tickets-viewer', class: 'input', 'data-tickets-viewer': '', 'data-focus-key': 'tickets-viewer' }, h('option', { value: '' }, 'Choose your name'), names.map((name) => h('option', { value: name }, name)))
  select.value = viewerName ?? ''
  return h('div', { class: 'work-filters' },
    h('label', { for: 'tickets-viewer' }, 'Your name in the export'), select,
    viewerName === null ? h('span', { class: 'muted' }, 'Choose your name to see your own tickets.') : null)
}

// the tab: its heading, where the tickets came from, Import CSV, the viewer's name, the filter, Needs attention, and the rest
export const ticketsPage = (answer: TicketsAnswer, filter: TicketsFilter, nowMs: number, importState: ImportState = idleImport()): HTMLElement[] => {
  const shown = shownTickets(answer.tickets, filter)
  const attention = shown.filter((ticket) => ticket.flags.length > 0)
  const rest = shown.filter((ticket) => ticket.flags.length === 0)
  const source = sourceLine(answer, nowMs)
  const everyone = h('input', { id: 'tickets-everyone', type: 'checkbox', 'data-tickets-everyone': '', 'data-focus-key': 'tickets-everyone' })
  everyone.checked = filter.everyone
  const picker = viewerPicker(answer)
  const mineCount = answer.tickets.filter((ticket) => ticket.mine).length
  return [
    h('h1', { class: 'work-page-title' }, 'Tickets'),
    h('p', { class: source.problem ? 'work-note' : 'muted tickets-source', role: 'status', 'data-tickets-source': answer.jira.state }, source.text),
    importBar(importState),
    ...picker === null ? [] : [picker],
    ...answer.workItems === 'unknown' ? [h('p', { class: 'muted', 'data-tickets-work-unknown': '' }, 'Work items are off or not read from Dispatch yet, so no ticket is flagged for having no work item.')] : [],
    h('div', { class: 'work-filters' },
      h('label', { class: 'sessions-filter', for: 'tickets-everyone' }, everyone, " Everyone's tickets"),
      h('span', { class: 'section-count' }, filter.everyone ? `${shown.length} tickets` : `${mineCount} of ${answer.tickets.length} assigned to you`)),
    group('tickets-attention', 'Needs attention', attention, 'No ticket needs attention.', nowMs),
    group('tickets-rest', filter.everyone ? 'Every other ticket' : 'Your other tickets', rest, shown.length === 0 ? (filter.everyone ? 'No ticket is stored.' : 'No ticket is assigned to you.') : 'Every ticket shown needs attention.', nowMs),
  ]
}
