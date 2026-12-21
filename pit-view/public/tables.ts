// public/tables.ts
// the three tables: column definitions, the arrangement of rows into groups, and keyed rendering
import type { ClosedRange, ClosedRow, MineRow, OpenRow, OtherRow } from '../src/derive.ts'
import type { View } from '../src/poller.ts'
import { showsMerge, showsReReview } from './agent.ts'
import { agentCellNodes, agentCellSig } from './agentcell.ts'
import { avatar, basedOnChip, chip, icons, issueChip, issueTone, mergeChip, mergeTone, pip, ticketChip } from './cells.ts'
import { closedTally, hasTickets, showsDate, whenText } from './closed.ts'
import { copilotNote, copilotRequestsChanges } from './copilot.ts'
import { h, newTab, svg, sync } from './dom.ts'
import type { Keyed, Part } from './dom.ts'
import { closedSortValues, mineSortValues, othersSortValues, shownSelfReview } from './filters.ts'
import type { Sort, SortValue } from './filters.ts'
import { formatAge, plural, shortSha } from './format.ts'
import { hiddenHits, highlighted, hitsLine } from './pagesearch.ts'
import { activityHref, changesRequestedHref, reReviewHref } from './anchors.ts'
import { safeHref } from './safeurl.ts'
import { stackSummary } from './stacks.ts'
import { rowFreshness } from './state.ts'
import { sweepLinkFor } from './sweepview.ts'
import type { SweepHeaderModel } from './sweepview.ts'
import { refreshButton, rowMarker } from './status.ts'
import type { Marker, TableState } from './status.ts'

export type TableKey = 'mine' | 'others' | 'closed'

// what every cell builder can read besides its row; paused is this page's own, terms are the page search's words, which cells highlight, and queryTerms are the table's own search, which only the PR number and title cells highlight, since it reads nothing else
export type CellContext = { view: View, nowMs: number, paused: boolean, terms: readonly string[], queryTerms: readonly string[] }

// one column: its header, its width in the colgroup, how a row fills it, and the value it
// sorts by; a column without one has a plain header
export type Column<R> = {
  key: string
  label: string
  width: string
  cell: (row: R, ctx: CellContext) => { sig: unknown, build: () => Node[] }
  sort?: SortValue<R>
  // the header names the column for screen readers only
  hideLabel?: true
}

// the Agent cell (section 8 of DESIGN.md), shown while config.showAgentColumn is on; app.ts
// handles its buttons, and a running cell's timer moves without rebuilding it (agentcell.ts)
const agentColumn = <R extends OpenRow>(): Column<R> => ({
  key: 'agent',
  label: 'Agent',
  width: '196px',
  cell: (row, { view, nowMs }) => {
    // a Dependabot PR that a settled sweep reviewed at this head gets a broom beside the cell's button; the link is read from the sweeps' rows, never from the Agent cell
    const link = sweepLinkFor(view.sweeps.items, row.number, row.headOid)
    return {
      sig: [agentCellSig(row.agent, row.number, nowMs, showsMerge(row), showsReReview(row)), link],
      build: () => {
        const nodes = agentCellNodes(row.agent, row.number, nowMs, showsMerge(row), showsReReview(row))
        if (link === null) return nodes
        return [h('span', { class: 'agent-with-sweep' }, nodes,
          h('button', {
            type: 'button',
            class: 'sweep-link',
            'data-sweep': 'open',
            'data-sweep-id': link.sweepId,
            'data-sweep-pr': row.number,
            'aria-label': link.name,
            title: link.tip,
            'data-focus': 'agent-sweep',
            'data-focus-key': `sweep-link:${row.number}`,
          }, svg(icons.broom, { size: 14, stroke: '2.2' })))]
      },
    }
  },
})

// the row's own refresh, last and fixed-width so showing it never moves a column; app.ts
// handles its clicks, and focus comes back to it by data-focus when a patch rebuilds it
const refreshColumn = <R extends OpenRow>(): Column<R> => ({
  key: 'refresh',
  label: 'Refresh',
  hideLabel: true,
  width: '52px',
  cell: (row) => {
    const button = refreshButton(row)
    return {
      sig: button,
      build: () => [h('button', {
        type: 'button',
        class: 'row-refresh',
        'data-refresh': row.number,
        'data-state': button.state,
        'aria-label': button.label,
        'aria-busy': button.state === 'running' ? 'true' : null,
        title: button.tip,
        'data-focus': 'refresh',
        'data-focus-key': `refresh:${row.number}`,
      }, svg(icons.refresh, { size: 14, stroke: '2.2' }))],
    }
  },
})

const prCell = <R extends { number: number, url: string }>(hover: boolean): Column<R>['cell'] => (row, { terms, queryTerms }) => ({
  sig: [row.number, row.url, hover, terms, queryTerms],
  build: () => [h('a', { ...newTab, class: 'pr-link mono', href: safeHref(row.url), 'data-focus': 'pr', 'data-hover': hover ? 'pr' : null }, highlighted(`#${row.number}`, terms, queryTerms.filter((phrase) => String(row.number).includes(phrase))))],
})

const titleCell = (aliasShown: boolean) => (row: OpenRow, { view, terms, queryTerms }: CellContext): { sig: unknown, build: () => Node[] } => {
  const hits = hiddenHits(terms, row, { tickets: true, alias: aliasShown })
  return {
    sig: [row.title, row.stack, row.basedOn, view.repo, terms, queryTerms, hits],
    build: () => [h('span', { class: 'title-cell' },
      h('span', { class: 'title-text', 'data-hover': 'title' }, highlighted(row.title, terms, queryTerms)),
      row.stack === null ? null : chip(`stack ${row.stack.position}/${row.stack.size}`, 'gray', { class: 'chip chip-small tone-gray', title: 'Stacked PR: its position in the stack, as GitHub marks it' }),
      // a PR whose base is another open PR's branch: an indication that never says stack, and that leaves the count to the stack chip on a PR GitHub marks
      row.basedOn === null ? null : basedOnChip(row.basedOn, view.repo, row.stack !== null),
      hitsLine(hits, terms))],
  }
}

// the Changes requested chip links to the review that requested changes, or to the PR URL when its id is unknown
const issuesCell = (row: OpenRow, { view }: CellContext): { sig: unknown, build: () => Node[] } => ({
  sig: [row.issues, row.url, view.repo],
  build: () => [h('span', { class: 'chips' }, row.issues.map((issue) => issueChip(issue, changesRequestedHref(issue.anchor, view.repo, row.number, row.url))))],
})

// the stale dot sits before the age, and a muted age carries its reason; color is never the only sign
const ageLine = (age: string, marker: Marker): HTMLElement => {
  if (marker === null) return h('span', { class: 'age mono' }, age)
  if (marker.kind === 'muted') return h('span', { class: 'age age-muted mono', title: marker.tip }, age, h('span', { class: 'sr-only' }, ` (${marker.tip})`))
  return h('span', { class: 'age age-stale mono' }, h('span', { class: 'fresh-dot', role: 'img', 'aria-label': marker.tip, title: marker.tip }), age)
}

// the marker is in the sig, so a cell rebuilds when its row turns stale, pending or current
const activityCell = (row: OpenRow, { view, nowMs, paused }: CellContext): { sig: unknown, build: () => Node[] } => {
  const age = formatAge(row.lastActivity.at, nowMs)
  const marker = rowMarker(row, view.sync, { paused, nowMs })
  const href = safeHref(activityHref(row.lastActivity.anchor, view.repo, row.number) ?? row.url)
  return {
    sig: [age, row.lastActivity.text, href, marker],
    build: () => [h('span', { class: 'activity' },
      ageLine(age, marker),
      h('a', { ...newTab, class: 'activity-text', title: row.lastActivity.text, href }, row.lastActivity.text))],
  }
}

const mergeCell = (row: OpenRow): { sig: unknown, build: () => Node[] } => ({
  sig: row.merge,
  build: () => [mergeChip(row.merge.state, row.merge.label)],
})

const stageLabels: Record<MineRow['stage'], string> = {
  changesRequested: 'Changes requested',
  reReviewRequested: 'Re-review requested',
  updatedNotRequested: 'Updated · re-review not requested',
  awaitingReview: 'Awaiting review',
  approved: 'Approved',
  draft: 'Draft',
}

const selfReviewParts = (self: MineRow['selfReview']): { label: string, detail: string } => {
  const tandem = self.tandem ? ' · tandem' : ''
  if (self.state === 'current') return { label: `✓ Current${tandem}`, detail: `at ${shortSha(self.reviewedOid ?? self.headOid)}` }
  if (self.state === 'stale') return { label: `Stale${tandem}`, detail: `${shortSha(self.reviewedOid ?? '')} → ${shortSha(self.headOid)}` }
  return { label: 'None', detail: 'no report found' }
}

// the Review cell's second line, the self-review, only while the row has no reviewer (shownSelfReview); null while any reviewer hides it
const selfReviewLine = (row: MineRow): { state: MineRow['selfReview']['state'], label: string, detail: string } | null => {
  const state = shownSelfReview(row)
  return state === null ? null : { state, ...selfReviewParts(row.selfReview) }
}

export const mineColumns = (agent: boolean): Column<MineRow>[] => [
  { key: 'pr', label: 'PR', width: '72px', cell: prCell(true), sort: mineSortValues.pr },
  { key: 'title', label: 'Title', width: 'auto', cell: titleCell(false), sort: mineSortValues.title },
  {
    // the stage label and reviewer pips, then the self-review on a second line while no reviewer hides it
    key: 'review',
    label: 'Review',
    width: '296px',
    sort: mineSortValues.review,
    cell: (row) => {
      const self = selfReviewLine(row)
      return {
        sig: [row.stage, row.reviewers, self],
        build: () => [h('span', { class: 'review-cell' },
          h('span', { class: 'review' },
            h('span', { class: `stage stage-${row.stage}` }, stageLabels[row.stage]),
            row.reviewers.map(pip)),
          self === null ? null : h('span', { class: 'self-line' },
            h('span', { class: 'self-name' }, 'Self-review'),
            h('span', { class: `self self-${self.state}` }, self.label),
            h('span', { class: 'detail mono' }, self.detail)))],
      }
    },
  },
  { key: 'issues', label: 'Issues', width: '180px', cell: issuesCell, sort: mineSortValues.issues },
  { key: 'activity', label: 'Last activity', width: '176px', cell: activityCell, sort: mineSortValues.activity },
  { key: 'merge', label: 'Merge', width: '120px', cell: mergeCell, sort: mineSortValues.merge },
  ...(agent ? [agentColumn<MineRow>()] : []),
  refreshColumn<MineRow>(),
]

export const othersColumns = (agent: boolean): Column<OtherRow>[] => [
  {
    key: 'author',
    label: 'Author',
    width: '128px',
    sort: othersSortValues.author,
    cell: (row, { terms }) => ({
      sig: [row.author, terms],
      build: () => [h('span', { class: 'person' }, avatar(row.author, 'row'), h('span', { class: 'person-name' }, highlighted(row.author.alias, terms)))],
    }),
  },
  { key: 'pr', label: 'PR', width: '72px', cell: prCell(true), sort: othersSortValues.pr },
  { key: 'title', label: 'Title', width: 'auto', cell: titleCell(true), sort: othersSortValues.title },
  {
    key: 'review',
    label: 'Review',
    width: '200px',
    sort: othersSortValues.review,
    cell: (row, { view }) => ({
      sig: [row.flags, row.reviewers, row.url, view.repo],
      build: () => [h('span', { class: 'review' },
        row.flags.map((flag) => flag.kind === 'reReview'
          ? h('a', { ...newTab, class: 'chip tone-blue chip-link', href: safeHref(reReviewHref(flag.sinceSha, view.repo, row.number, row.url)) }, flag.label)
          : chip(flag.label, 'blue')),
        row.reviewers.map(pip),
        copilotRequestsChanges(row) ? chip(copilotNote, 'red') : null,
        row.flags.length === 0 && row.reviewers.length === 0 ? h('span', { class: 'muted small' }, 'no reviews yet') : null)],
    }),
  },
  { key: 'issues', label: 'Issues', width: '180px', cell: issuesCell, sort: othersSortValues.issues },
  { key: 'activity', label: 'Last activity', width: '176px', cell: activityCell, sort: othersSortValues.activity },
  { key: 'merge', label: 'Merge', width: '120px', cell: mergeCell, sort: othersSortValues.merge },
  ...(agent ? [agentColumn<OtherRow>()] : []),
  refreshColumn<OtherRow>(),
]

// the Ticket column, between PR and Title, only when a row in the range has a ticket
const ticketColumn = (): Column<ClosedRow> => ({
  key: 'ticket',
  label: 'Ticket',
  width: '112px',
  sort: closedSortValues.ticket,
  cell: (row, { terms }) => ({ sig: [row.tickets, terms], build: () => [h('span', { class: 'tickets' }, row.tickets.map((ticket) => ticketChip(ticket, terms)))] }),
})

export const closedColumns = (range: ClosedRange): Column<ClosedRow>[] => [
  {
    key: 'outcome',
    label: 'Outcome',
    width: '88px',
    sort: closedSortValues.outcome,
    cell: (row) => ({
      sig: row.outcome,
      build: () => [row.outcome === 'merged' ? chip('Merged', 'purple') : chip('Closed', 'red')],
    }),
  },
  { key: 'pr', label: 'PR', width: '72px', cell: prCell(false), sort: closedSortValues.pr },
  ...(hasTickets(range) ? [ticketColumn()] : []),
  {
    key: 'title',
    label: 'Title',
    width: 'auto',
    sort: closedSortValues.title,
    cell: (row, { terms, queryTerms }) => {
      const hits = hiddenHits(terms, row, { tickets: false, alias: true })
      return {
        sig: [row.title, terms, queryTerms, hits],
        build: () => [h('span', { class: 'title-cell' }, h('span', { class: 'title-text', title: row.title }, highlighted(row.title, terms, queryTerms)), hitsLine(hits, terms))],
      }
    },
  },
  {
    key: 'author',
    label: 'Author',
    width: '144px',
    sort: closedSortValues.author,
    cell: (row, { terms }) => ({
      sig: [row.author, terms],
      build: () => [h('span', { class: 'person' }, avatar(row.author, 'closed'), h('span', { class: 'person-name' }, highlighted(row.author.alias, terms)))],
    }),
  },
  {
    key: 'closedBy',
    label: 'Closed by',
    width: '162px',
    sort: closedSortValues.closedBy,
    cell: (row) => ({ sig: row.closedBy.text, build: () => [h('span', { class: 'muted small' }, row.closedBy.text)] }),
  },
  {
    key: 'when',
    label: 'When',
    // a range of days that shows the date needs room for it, the year included
    width: showsDate(range) ? '176px' : '112px',
    sort: closedSortValues.when,
    cell: (row, { nowMs }) => {
      const when = whenText(row.closedAt, range, nowMs)
      return { sig: when, build: () => [h('time', { class: 'mono small', datetime: row.closedAt }, when)] }
    },
  },
]

// a stack as a table shows it (filters.ts, arrange): its shown members by position, the most urgent of them and the label of the group it puts the stack in, and whether its header can collapse it and whether it is open
export type ShownStack<R> = { key: string, members: R[], lead: R, leadGroup: string, collapsible: boolean, open: boolean }

// what a group lists, in order: a row on its own, or a stack under its header row
export type ShownEntry<R> = { kind: 'row', row: R } | { kind: 'stack', stack: ShownStack<R> }

// a group as the table shows it, its rows already filtered and sorted (filters.ts, arrange); rows are every row under it, a stack's members included, and entries the same rows with each stack as one entry (absent, every row stands alone);
// plain groups (the Closed range, or an open table not grouped by status) have no header row
export type ShownGroup<R> = { key: string, label: string, sub: string, collapsible: boolean, open: boolean, rows: R[], entries?: ShownEntry<R>[], plain?: boolean }

const groupTone: Record<string, string> = {
  'others:yourMove': 'blue',
  'others:readyToMerge': 'green',
  'others:waitingOnAuthor': 'gray',
  'others:bots': 'gray',
  'others:drafts': 'gray',
}

const cellParts = <R>(columns: readonly Column<R>[], row: R, ctx: CellContext): Part[] =>
  columns.map((column) => {
    const { sig, build } = column.cell(row, ctx)
    return {
      key: column.key,
      sig: JSON.stringify(sig),
      build: () => h('td', { class: `col-${column.key}` }, build()),
    }
  })

// placeholder rows while nothing has ever been fetched, or the note once the first cycle failed
const emptyBody = (key: string, columns: number, text: string, loading: boolean): Keyed => ({
  key,
  create: () => h('tbody', { class: loading ? 'loading' : 'empty' }),
  update: (element) => {
    const parts: Part[] = loading
      ? [0, 1, 2].map((index) => ({
          key: `placeholder-${index}`,
          sig: String(columns),
          build: () => h('tr', { class: 'placeholder', 'aria-hidden': 'true' },
            Array.from({ length: columns }, () => h('td', {}, h('span', { class: 'bar' })))),
        }))
      : []
    parts.push({
      key: 'note',
      sig: `${columns}:${text}`,
      build: () => h('tr', { class: 'note' }, h('td', { colspan: columns, role: 'status' }, text)),
    })
    sync(element, parts)
  },
})

export type TableModel<R> = {
  table: TableKey
  columns: Column<R>[]
  groups: ShownGroup<R>[]
  ctx: CellContext
  // loading: nothing fetched yet; missing: nothing cached, and no fetch on its way
  state: TableState
  emptyText: string
  numberOf: (row: R) => number
  rowClass: (row: R) => string
  freshnessOf: (row: R) => string | null
  onToggleGroup: (key: string) => void
  // the bot group's sweep controls (Others' only); app.ts handles their clicks
  sweep?: SweepHeaderModel | null
  sort: Sort
  onSort: (key: string) => void
  // a stack's header row (stackHead, below), for the open tables; its disclosure toggles the stack by its key, kept with the opened groups
  stackHead?: (stack: ShownStack<R>) => Part
}

// Run sweep, or Queue sweep while a sweep would wait, and the latest sweep's state beside it. The status leaves out how long it has waited, the running timer, and the finish age, which updateSweepAges and tickTimers set in place
const sweepControls = (sweep: SweepHeaderModel): HTMLElement => {
  const run = h('button', {
    type: 'button',
    class: 'button button-small',
    'data-sweep': 'start',
    'data-focus-key': 'sweep-start',
    'aria-label': sweep.start.name,
    // a start that cannot run now says why, and stays focusable
    'aria-disabled': sweep.start.disabled ? 'true' : null,
    'aria-describedby': sweep.start.reason === null ? null : 'sweep-start-reason',
    title: sweep.start.reason,
  }, sweep.start.label)
  const status = sweep.status
  return h('span', { class: 'sweep-controls' },
    run,
    sweep.start.reason === null ? null : h('span', { id: 'sweep-start-reason', class: 'sr-only' }, sweep.start.reason),
    status === null ? null : h('button', {
      type: 'button',
      class: 'sweep-status',
      'data-sweep': 'open',
      'data-sweep-id': status.sweepId,
      'data-focus-key': 'sweep-status',
      'aria-label': status.name,
      title: status.tip,
    },
    // the label and the moving line share one run of text, the button's only flex item: a flex container drops a space at the edge of each of its items, so the space that leads the line shows only inside a shared run
    h('span', { class: 'sweep-status-text' },
      h('span', { class: `tone-text-${status.tone}` }, status.label),
      status.queued
        ? h('span', { 'data-sweep-queued': status.startedAt, class: 'sweep-status-line' }, '')
        : status.running
          ? h('span', { 'data-agent-timer': '', 'data-started': status.startedAt, 'data-step-at': status.lastStepAt, 'data-prefix': ' ', class: 'sweep-status-line' }, '')
          : status.finishedAt === null ? null : h('span', { 'data-sweep-age': status.finishedAt, class: 'sweep-status-line' }, ''))))
}

export const groupHead = <R>(model: TableModel<R>, group: ShownGroup<R>, bodyId: string): Part => {
  const tone = groupTone[`${model.table}:${group.key}`] ?? 'ink'
  const sweep = model.table === 'others' && group.key === 'bots' ? model.sweep ?? null : null
  // the status's moving text is not in the signature
  const sweepSig = sweep === null ? null : { ...sweep, status: sweep.status === null ? null : { ...sweep.status, text: '' } }
  return {
    key: 'head',
    sig: JSON.stringify([group.label, group.sub, group.rows.length, group.collapsible, group.open, model.columns.length, tone, sweepSig]),
    build: () => {
      const label = h('span', { class: `group-label tone-text-${tone}` }, group.label)
      // a collapsible group leads with the sections' own disclosure (chevron, then the label), so the glyph, placement, states, and keyboard behavior match
      const toggle = group.collapsible
        ? h('button', { type: 'button', class: 'disclosure', 'aria-expanded': String(group.open), 'aria-controls': bodyId, 'data-focus-key': `group:${model.table}:${group.key}` },
            svg(icons.chevron, { size: 16, stroke: '2.6' }), label)
        : null
      toggle?.addEventListener('click', () => model.onToggleGroup(group.key))
      return h('tr', { class: 'group-head' },
        h('th', { colspan: model.columns.length, scope: 'rowgroup' },
          h('span', { class: 'group-bar' },
            toggle ?? label,
            h('span', { class: 'group-count mono' }, String(group.rows.length)),
            h('span', { class: 'group-sub' }, group.sub),
            h('span', { class: 'spacer' }),
            sweep === null ? null : sweepControls(sweep))))
    },
  }
}

// the id a stack member's row carries, which its stack's disclosure names in aria-controls
const memberId = (table: TableKey, number: number): string => `${table}-pr-${number}`

// a stack's header row in Mine or Others': a disclosure (chevron, then "Stack of n", with "k shown" when the table shows fewer than GitHub counts) that collapses the stack alone, the top PR's number and title, the most urgent member and the group it puts the stack in, then the most urgent issue chip and the merge state furthest from merging, each naming its PR in a tooltip. While a filter holds it open it has no toggle, as a group's header has none then
export const stackHead = <R extends OpenRow>(table: TableKey, columns: number, stack: ShownStack<R>, onToggle: (key: string) => void): Part => {
  const summary = stackSummary(stack.members, stack.lead, stack.leadGroup)
  return {
    key: `head-${stack.key}`,
    sig: JSON.stringify([summary, stack.collapsible, stack.open, columns, stack.members.map((row) => row.number)]),
    build: () => {
      const label = h('span', { class: 'stack-label' }, `Stack of ${summary.size}`)
      const toggle = stack.collapsible
        ? h('button', {
            type: 'button',
            class: 'disclosure',
            'aria-expanded': String(stack.open),
            'aria-controls': stack.open ? stack.members.map((row) => memberId(table, row.number)).join(' ') : null,
            'data-focus-key': `stack:${table}:${stack.key}`,
          }, svg(icons.chevron, { size: 14, stroke: '2.6' }), label)
        : null
      toggle?.addEventListener('click', () => onToggle(stack.key))
      const { issue, merge } = summary
      return h('tr', { class: 'stack-head', 'data-stack': stack.key },
        h('th', { colspan: columns },
          h('span', { class: 'stack-bar' },
            toggle ?? label,
            summary.shown < summary.size ? h('span', { class: 'stack-count' }, `${summary.shown} shown`) : null,
            h('span', { class: 'stack-top' }, h('span', { class: 'mono' }, `#${summary.top.number}`), ' ', h('span', { class: 'stack-title', title: summary.top.title }, summary.top.title)),
            h('span', { class: 'stack-next' }, `next #${summary.next.number} · ${summary.next.group}`),
            h('span', { class: 'chips' },
              issue === null ? null : chip(issue.issue.label, issueTone(issue.issue.kind), { title: `#${issue.number}: ${issue.issue.label}` }),
              chip(merge.label, mergeTone(merge.state), { title: `#${merge.number}: ${merge.label}`, ...merge.state === 'draft' ? { 'aria-label': `#${merge.number}: draft` } : {} })))))
    },
  }
}

const rowItem = <R>(model: TableModel<R>, row: R, stacked = false): Keyed => {
  const number = model.numberOf(row)
  return {
    key: `pr-${number}`,
    // an open row's keyboard path is its Agent button; a Closed row has none, so the row itself takes focus (public/rowclick.ts)
    create: () => h('tr', { 'data-pr': number, 'data-table': model.table, ...model.table === 'closed' ? { tabindex: '0', 'data-focus-key': `closed-row:${number}`, 'aria-label': `#${number}: open details` } : {} }),
    update: (element) => {
      // a stack's member is set in under its header, and carries the id the header's disclosure controls
      element.className = stacked ? `${model.rowClass(row)} stack-member` : model.rowClass(row)
      if (stacked) element.setAttribute('id', memberId(model.table, number))
      else element.removeAttribute('id')
      const freshness = model.freshnessOf(row)
      if (freshness === null) {
        element.removeAttribute('data-freshness')
      } else if (element.getAttribute('data-freshness') !== freshness) {
        element.setAttribute('data-freshness', freshness)
      }
      sync(element, cellParts(model.columns, row, model.ctx))
    },
  }
}

const ariaSort = { asc: 'ascending', desc: 'descending' } as const
const arrows = { asc: '↑', desc: '↓' } as const

// every sortable header is a button; the th carries the sort state as aria-sort
const headerCell = <R>(model: TableModel<R>, column: Column<R>): HTMLTableCellElement => {
  const dir = model.sort !== null && model.sort.key === column.key ? model.sort.dir : null
  const attrs = { scope: 'col', class: `col-${column.key}`, 'aria-sort': dir === null ? null : ariaSort[dir] }
  if (column.sort === undefined) return h('th', attrs, column.hideLabel === true ? h('span', { class: 'sr-only' }, column.label) : column.label)
  const button = h('button', { type: 'button', class: dir === null ? 'sort' : 'sort sort-active', title: `Sort by ${column.label}`, 'data-focus-key': `sort:${model.table}:${column.key}` },
    column.label,
    h('span', { class: 'sort-arrow', 'aria-hidden': 'true' }, dir === null ? '' : arrows[dir]))
  button.addEventListener('click', () => model.onSort(column.key))
  return h('th', attrs, button)
}

// thead and one tbody per group, keyed so a patch moves or rebuilds only the rows it touched
export const renderTable = <R>(table: HTMLTableElement, model: TableModel<R>): void => {
  const columnsSig = JSON.stringify([model.columns.map((column) => [column.key, column.label, column.width, column.sort !== undefined]), model.sort])
  const items: Keyed[] = [
    {
      key: 'colgroup',
      create: () => h('colgroup'),
      update: (element) => sync(element, model.columns.map((column) => ({
        key: column.key,
        sig: column.width,
        build: () => h('col', { class: `col-${column.key}`, style: column.width === 'auto' ? null : `width: ${column.width}` }),
      }))),
    },
    {
      key: 'thead',
      create: () => h('thead'),
      update: (element) => sync(element, [{
        key: 'row',
        sig: columnsSig,
        build: () => h('tr', {}, model.columns.map((column) => headerCell(model, column))),
      }]),
    },
  ]
  const shown = model.groups.filter((group) => group.rows.length > 0)
  if (model.state !== 'ready') {
    items.push(emptyBody(`state-${model.state}`, model.columns.length, model.state === 'loading' ? 'Loading from GitHub…' : 'No cached data yet', model.state === 'loading'))
  } else if (shown.length === 0) {
    items.push(emptyBody('empty', model.columns.length, model.emptyText, false))
  }
  for (const group of model.state === 'ready' ? shown : []) {
    const bodyId = `${model.table}-group-${group.key}`
    items.push({
      key: `group-${group.key}`,
      create: () => h('tbody', { id: bodyId, class: 'group' }),
      update: (element) => {
        const entries = group.entries ?? group.rows.map((row): ShownEntry<R> => ({ kind: 'row', row }))
        const rows = !group.open ? [] : entries.flatMap((entry): (Part | Keyed)[] => {
          if (entry.kind === 'row') return [rowItem(model, entry.row)]
          const { stack } = entry
          return [
            ...model.stackHead === undefined ? [] : [model.stackHead(stack)],
            ...stack.open || model.stackHead === undefined ? stack.members.map((row) => rowItem(model, row, model.stackHead !== undefined)) : [],
          ]
        })
        sync(element, [...(group.plain === true ? [] : [groupHead(model, group, bodyId)]), ...rows])
      },
    })
  }
  sync(table, items)
}

// the counts beside each section heading
export const countText = (table: TableKey, view: View, range: ClosedRange): string => {
  if (table === 'mine') {
    const { open, drafts } = view.counts.mine
    return drafts > 0 ? `${open} open · ${plural(drafts, 'draft', 'drafts')}` : `${open} open`
  }
  if (table === 'others') {
    const bots = view.others.groups.find((group) => group.key === 'bots')
    const botCount = bots?.rows.length ?? 0
    // open leaves out Others' Drafts, which follow as their own count, as Mine's do
    const { open, drafts } = view.counts.others
    const draftText = drafts > 0 ? ` · ${plural(drafts, 'draft', 'drafts')}` : ''
    if (bots === undefined || botCount === 0) return `${open} open${draftText}`
    const botLabel = bots.label === 'Bots' ? 'bots' : bots.label
    return `${open} open · ${open - botCount} people's, ${botCount} ${botLabel}${draftText}`
  }
  return closedTally(range.rows)
}

// freshness for open rows, null for closed ones, whose section carries it
export const openFreshness = (view: View) => (row: OpenRow): string => rowFreshness(row, view.sync)
