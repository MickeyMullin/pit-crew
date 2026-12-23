// public/plansview.ts
// the Plans tab (section 16 of DESIGN.md, The Plans tab), as elements made from GET /api/plans: the source documents, the statement of work first, each line with the work items behind it, their stages, and what the source itself states, and a line with nothing behind it marked; or the work items under their milestones. Pure but for the elements: each control carries a data attribute that public/planspage.ts acts on, every string from a source or from Dispatch is set as text, never as HTML, and a link out is made only through the page's URL check. Nothing here writes anywhere
import type { PlanDocument, PlanMilestone, PlanRow, PlansAnswer, TextLink } from '../src/plans.ts'
import { h, newTab } from './dom.ts'
import { formatAge } from './format.ts'
import { safeHref } from './safeurl.ts'
import { stageChip } from './workview.ts'

export const plansRoute = '/api/plans'

export type PlansView = 'sources' | 'milestones'
// the group control's values: all for every group of a document, none for the rows with no group, and g: before a group's own name, so no name is mistaken for either
export const allGroups = 'all'
export const noGroup = 'none'

// the tab's choices, kept in memory only: the grouping shown, and for each document the group chosen, when one was
export type PlansFilter = { view: PlansView, groups: Record<string, string> }

export const documentKey = (doc: Pick<PlanDocument, 'sourceKind' | 'sourceId'>): string => `${doc.sourceKind}:${doc.sourceId}`

export const groupValue = (name: string | null): string => name === null ? noGroup : `g:${name}`
const sameGroup = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

// the group a document shows: the one chosen on the page, else the owner's group when the document has it, else all of them
export const chosenGroup = (doc: PlanDocument, filter: PlansFilter, ownGroup: string | null): string => {
  const chosen = filter.groups[documentKey(doc)]
  if (chosen !== undefined && (chosen === allGroups || doc.groups.some((group) => groupValue(group.name) === chosen))) return chosen
  const own = ownGroup === null ? undefined : doc.groups.find((group) => group.name !== null && sameGroup(group.name, ownGroup))
  return own === undefined ? allGroups : groupValue(own.name)
}

export const shownRows = (doc: PlanDocument, group: string): PlanRow[] => group === allGroups ? doc.rows : doc.rows.filter((row) => groupValue(row.group) === group)

const isSheet = (doc: Pick<PlanDocument, 'sourceKind'>): boolean => doc.sourceKind === 'sow'
const kindLabels: Readonly<Record<string, string>> = { sow: 'statement of work', meeting: 'meeting', jira: 'Jira', research: 'research', planner: 'planner' }

const groupLabel = (name: string | null, ownGroup: string | null): string => name === null ? 'No group' : ownGroup !== null && sameGroup(name, ownGroup) ? `${name} (yours)` : name

const groupControl = (doc: PlanDocument, chosen: string, ownGroup: string | null): HTMLElement | null => {
  if (doc.groups.length < 2 && doc.groups.every((group) => group.name === null)) return null
  const key = documentKey(doc)
  const button = (value: string, label: string, count: number): HTMLButtonElement => h('button', {
    type: 'button', class: 'segment', 'aria-pressed': value === chosen ? 'true' : 'false', 'data-plans-group': value, 'data-plans-doc': key, 'data-focus-key': `group:${key}:${value}`,
  }, label, ' ', h('span', { class: 'section-count' }, String(count)))
  return h('div', { class: 'segmented plans-groups', role: 'group', 'aria-label': `Groups of ${doc.title ?? doc.sourceId}` },
    ...doc.groups.map((group) => button(groupValue(group.name), groupLabel(group.name, ownGroup), group.rows)),
    button(allGroups, 'All', doc.rows.length))
}

// a ticket key as a link to it in Jira, or null when it has no address or one the page's URL check refuses
const ticketAnchor = (key: string, url: string | undefined, focusKey: string, cls: string | null = null): HTMLElement | null => {
  const href = safeHref(url)
  return href === null ? null : h('a', { ...newTab, class: cls, href, 'data-focus-key': focusKey, title: `Open ${key.toUpperCase()} in Jira` }, key)
}

const ticketChip = (row: PlanRow, key: string): HTMLElement => {
  const chip = ticketAnchor(key, row.links.tickets[key], `ticket:${row.number}:${key}`, 'chip chip-small chip-link tone-gray mono') ?? h('span', { class: 'chip chip-small tone-gray mono' }, key)
  chip.setAttribute('data-ticket', key)
  return chip
}

// a text as written, with each ticket key in it that has an address a link
const linkedText = (text: string, links: readonly TextLink[], focusKey: string): (string | HTMLElement)[] => {
  const parts: (string | HTMLElement)[] = []
  let from = 0
  for (const { at, length, url } of links) {
    const key = text.slice(at, at + length)
    parts.push(text.slice(from, at), ticketAnchor(key, url, `${focusKey}:${at}`) ?? key)
    from = at + length
  }
  return [...parts, text.slice(from)].filter((part) => part !== '')
}

const ticketsCell = (row: PlanRow): HTMLElement => {
  if (row.tickets.length === 0 && row.prs.length === 0) return h('td', { class: 'muted' }, 'none')
  return h('td', {}, h('span', { class: 'chips' },
    ...row.tickets.map((key) => ticketChip(row, key)),
    ...row.prs.map((number) => h('span', { class: 'chip chip-small tone-gray mono', 'data-pr': number }, `#${number}`))))
}

// the work items behind a line with their derived stages, or the mark that it has nothing behind it
const behindCell = (row: PlanRow): HTMLElement => {
  if (row.coverage === 'uncovered') return h('td', {}, h('span', { class: 'chip chip-small tone-amber', 'data-coverage': 'uncovered' }, 'Nothing behind it'))
  if (row.coverage === 'dismissed') return h('td', { class: 'muted', 'data-coverage': 'dismissed' }, `Dismissed in the Inbox${row.dismissedWhy === null ? '' : `: ${row.dismissedWhy}`}`)
  if (row.coverage === 'unknown') return h('td', { class: 'muted', 'data-coverage': 'unknown' }, 'Not known')
  return h('td', { 'data-coverage': 'covered' }, row.items.map((item) => h('div', { class: 'plans-item', 'data-work': item.id },
    h('a', { href: `/work/${item.id}`, 'data-focus-key': `work:${row.number}:${item.id}` }, h('span', { class: 'mono muted' }, `#${item.id}`), ' ', item.title),
    ' ', stageChip(item.stage, item.stageLabel))))
}

// what the source itself says about the line: the sheet's Status and Evidence text, as written, with the ticket keys in it linking to Jira
const statedCell = (row: PlanRow): HTMLElement => {
  const { status, evidence } = row.stated
  if (status === null && evidence === null) return h('td', { class: 'muted' }, 'nothing')
  return h('td', { class: 'plans-stated' },
    status === null ? null : h('div', { class: 'plans-stated-status' }, linkedText(status, row.links.status, `stated:${row.number}:status`)),
    evidence === null ? null : h('div', { class: 'muted plans-stated-evidence' }, linkedText(evidence, row.links.evidence, `stated:${row.number}:evidence`)))
}

export const planRow = (row: PlanRow, weeks: boolean): HTMLElement =>
  h('tr', { 'data-line': row.number, class: row.coverage === 'uncovered' ? 'plans-row-uncovered' : null },
    h('td', { class: 'mono muted' }, `#${row.number}`),
    h('td', { class: 'plans-text' },
      h('div', {}, row.text ?? h('span', { class: 'muted' }, 'No text')),
      row.detail === null ? null : h('div', { class: 'muted plans-detail' }, row.detail)),
    weeks ? h('td', { class: 'muted' }, row.weeks ?? '') : null,
    ticketsCell(row),
    behindCell(row),
    statedCell(row))

const rowTable = (label: string, rows: readonly PlanRow[], sheet: boolean): HTMLElement => {
  const weeks = rows.some((row) => row.weeks !== null)
  const heads = ['Line', sheet ? 'Deliverable' : 'Text', ...weeks ? ['Weeks'] : [], 'Tickets', 'Work items', sheet ? 'Stated in the sheet' : 'Stated in the source']
  return h('div', { class: 'card' }, h('div', { class: 'table-box' }, h('table', { class: 'work-table plans-table', 'aria-label': label },
    h('thead', {}, h('tr', {}, ...heads.map((name) => h('th', { scope: 'col' }, name)))),
    h('tbody', {}, rows.map((row) => planRow(row, weeks))))))
}

const documentTitle = (doc: PlanDocument): HTMLElement => {
  const name = doc.title ?? doc.sourceId
  const href = safeHref(doc.url)
  return href === null ? h('span', {}, name) : h('a', { ...newTab, href, 'data-focus-key': `doc:${documentKey(doc)}` }, name)
}

// how many of the rows shown have nothing behind them, in words
export const coverageText = (rows: readonly PlanRow[], known: boolean): string => {
  if (!known) return `${rows.length} ${rows.length === 1 ? 'line' : 'lines'}`
  const uncovered = rows.filter((row) => row.coverage === 'uncovered').length
  if (uncovered === 0) return `${rows.length} ${rows.length === 1 ? 'line' : 'lines'}, each with a work item or dismissed`
  return `${uncovered} of ${rows.length} ${rows.length === 1 ? 'line' : 'lines'} ${uncovered === 1 ? 'has nothing behind it' : 'have nothing behind them'}`
}

export const documentSection = (doc: PlanDocument, filter: PlansFilter, answer: Pick<PlansAnswer, 'ownGroup' | 'note' | 'work'>, nowMs: number): HTMLElement => {
  const key = documentKey(doc)
  const chosen = chosenGroup(doc, filter, answer.ownGroup)
  const rows = shownRows(doc, chosen)
  const current = rows.filter((row) => row.current)
  const gone = rows.filter((row) => !row.current)
  const known = doc.rows.some((row) => row.coverage !== 'unknown') || doc.rows.length === 0
  const sheet = isSheet(doc)
  const id = `plans-doc-${key.replace(/[^A-Za-z0-9_-]/g, '-')}`
  return h('section', { class: 'work-section plans-document', 'aria-labelledby': id, 'data-doc': key },
    h('h2', { id, class: 'work-heading' }, documentTitle(doc), ' ', h('span', { class: 'chip chip-small tone-gray' }, kindLabels[doc.sourceKind] ?? doc.sourceKind)),
    h('p', { class: 'muted plans-doc-line' },
      `${doc.receivedAt === null || Number.isNaN(Date.parse(doc.receivedAt)) ? 'Imported' : `Imported ${formatAge(doc.receivedAt, nowMs)} ago`}${doc.imports > 1 ? `, ${doc.imports} imports` : ''}. `,
      h('span', { 'data-plans-coverage': '' }, `${coverageText(current, known)}.`)),
    groupControl(doc, chosen, answer.ownGroup),
    current.length === 0 ? h('p', { class: 'work-empty muted' }, 'No line in this group.') : rowTable(doc.title ?? doc.sourceId, current, sheet),
    gone.length === 0 ? null : h('h3', { class: 'work-heading plans-gone' }, sheet ? 'No longer in the sheet' : 'Not in the newest import', ' ', h('span', { class: 'section-count' }, String(gone.length))),
    gone.length === 0 ? null : rowTable(`${doc.title ?? doc.sourceId}, no longer in it`, gone, sheet))
}

const milestoneTitle = (group: PlanMilestone): string => {
  if (group.id === null) return 'Not under a milestone'
  if (group.title === null) return `Task #${group.id}, outside this project`
  return [...group.path, group.title].join(' › ')
}

const milestoneRow = (item: PlanMilestone['items'][number]): HTMLElement =>
  h('tr', { 'data-work': item.id },
    h('td', {}, h('a', { href: `/work/${item.id}`, 'data-focus-key': `ms-work:${item.id}` }, h('span', { class: 'mono muted' }, `#${item.id}`), ' ', item.title)),
    h('td', { class: 'mono' }, item.ticketKey ?? ''),
    h('td', {}, stageChip(item.stage, item.stageLabel)),
    item.sources.length === 0
      ? h('td', { class: 'muted' }, 'none')
      : h('td', {}, item.sources.map((source) => h('div', { class: 'plans-source', 'data-line': source.number },
        h('span', { class: 'mono muted' }, `#${source.number}`), ' ', source.text ?? '', ' ', h('span', { class: 'muted' }, `(${kindLabels[source.sourceKind] ?? source.sourceKind})`)))))

export const milestoneSection = (group: PlanMilestone): HTMLElement => {
  const id = `plans-ms-${group.id ?? 'none'}`
  const table = h('table', { class: 'work-table plans-table', 'aria-label': milestoneTitle(group) },
    h('thead', {}, h('tr', {}, ...['Work item', 'Ticket', 'Stage', 'Sources'].map((name) => h('th', { scope: 'col' }, name)))),
    h('tbody', {}, group.items.map(milestoneRow)))
  return h('section', { class: 'work-section plans-milestone', 'aria-labelledby': id, 'data-milestone': group.id ?? 'none' },
    h('h2', { id, class: 'work-heading' }, milestoneTitle(group), ' ', group.kind === null ? null : h('span', { class: 'chip chip-small tone-gray' }, group.kind), ' ', h('span', { class: 'section-count' }, String(group.items.length))),
    h('div', { class: 'card' }, h('div', { class: 'table-box' }, table)))
}

const viewControl = (view: PlansView): HTMLElement => {
  const button = (value: PlansView, label: string): HTMLButtonElement => h('button', { type: 'button', class: 'segment', 'aria-pressed': value === view ? 'true' : 'false', 'data-plans-view': value, 'data-focus-key': `view:${value}` }, label)
  return h('div', { class: 'segmented', role: 'group', 'aria-label': 'Group the plans' }, button('sources', 'By source document'), button('milestones', 'By milestone'))
}

// the tab: its heading, the note when there is one, the grouping, and the documents or the milestones
export const plansPage = (answer: PlansAnswer, filter: PlansFilter, nowMs: number): HTMLElement[] => {
  const body = filter.view === 'sources'
    ? answer.documents.length === 0
      ? [h('p', { class: 'work-empty muted' }, 'No source document has arrived yet. pnpm intake:sheet <file.csv> brings the statement of work, and the meeting notes arrive as intake batches.')]
      : answer.documents.map((doc) => documentSection(doc, filter, answer, nowMs))
    : answer.milestones.length === 0
      ? [h('p', { class: 'work-empty muted' }, answer.work === 'off' ? 'Work items are off, so there is no milestone to show.' : 'No work item yet.')]
      : answer.milestones.map(milestoneSection)
  return [
    h('h1', { class: 'work-page-title' }, 'Plans'),
    answer.note === null ? null : h('p', { class: 'work-note', role: 'status' }, answer.note),
    h('div', { class: 'work-filters' }, viewControl(filter.view)),
    ...body,
  ].filter((part): part is HTMLElement => part !== null)
}
