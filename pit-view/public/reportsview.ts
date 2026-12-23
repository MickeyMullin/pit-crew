// public/reportsview.ts
// the Reports page's filters, table, and pager, as elements made from GET /api/reports (section 14 of DESIGN.md, The Reports page). Pure but for the elements: every control carries a data attribute that public/reportspage.ts acts on. The filter bar is made once and kept, so a redraw of the list never touches a field being typed in
import type { ReportPage } from '../src/reportlist.ts'
import { h, newTab } from './dom.ts'
import { plural } from './format.ts'
import { chip, entryAge, entryControl, entryRow, postedPart, reviewersPart, sourceIcon } from './reportentries.ts'
import type { EntryRow, OpenReport } from './reportentries.ts'
import { githubPull } from './sessionsview.ts'

// the filters as the bar holds them, kept in memory only; an empty string keeps everything
export type ReportsFilter = { q: string, pr: string, kind: string, verdict: string, tandem: string, posted: string, source: string }
export type FilterName = keyof ReportsFilter

export const noFilter = (): ReportsFilter => ({ q: '', pr: '', kind: '', verdict: '', tandem: '', posted: '', source: '' })
export const isFiltered = (filter: ReportsFilter): boolean => Object.values(filter).some((value) => value.trim() !== '')

type Choice = { name: Exclude<FilterName, 'q' | 'pr'>, label: string, options: readonly (readonly [value: string, text: string])[] }

export const filterChoices: readonly Choice[] = [
  { name: 'kind', label: 'Kind', options: [['', 'Every kind'], ['review', 'Reviews'], ['self', 'Self-reviews'], ['fix', 'Fix reports']] },
  { name: 'verdict', label: 'Verdict', options: [['', 'Any verdict'], ['changesRequested', 'Changes requested'], ['clean', 'Clean'], ['none', 'No verdict']] },
  { name: 'tandem', label: 'Tandem', options: [['', 'Tandem or not'], ['true', 'In tandem'], ['false', 'Not in tandem']] },
  { name: 'posted', label: 'Posted', options: [['', 'Posted or not'], ['true', 'Posted'], ['false', 'No post recorded']] },
  { name: 'source', label: 'Where it is', options: [['', 'Database and disk'], ['database', 'Database'], ['disk', 'Disk']] },
]

// what is wrong with the PR number typed, or null; the server is not asked with one it would refuse
export const prProblem = (filter: ReportsFilter): string | null =>
  filter.pr.trim() === '' || /^#?[1-9]\d{0,8}$/.test(filter.pr.trim()) ? null : 'The PR filter takes a PR number, such as 101.'

export const reportsRoute = (filter: ReportsFilter, page: number): string => {
  const query = new URLSearchParams()
  for (const [name, value] of Object.entries(filter)) if (value.trim() !== '') query.set(name, value.trim())
  if (page > 1) query.set('page', String(page))
  const text = query.toString()
  return text === '' ? '/api/reports' : `/api/reports?${text}`
}

export const filterBar = (filter: ReportsFilter): HTMLElement => {
  const field = (name: 'q' | 'pr', label: string, placeholder: string, type: string): HTMLElement => {
    const input = h('input', { type, class: `input reports-${name}`, 'data-reports-filter': name, 'aria-label': label, placeholder, autocomplete: 'off', spellcheck: 'false' })
    input.value = filter[name]
    return input
  }
  return h('div', { class: 'work-filters', role: 'search', 'aria-label': 'Filter the reports' },
    field('q', 'Search by PR number or title', 'Search by PR number or title', 'search'),
    field('pr', 'PR number', 'PR number', 'text'),
    filterChoices.map((choice) => {
      const select = h('select', { class: 'input reports-select', 'data-reports-filter': choice.name, 'aria-label': choice.label }, choice.options.map(([value, text]) => h('option', { value }, text)))
      select.value = filter[choice.name]
      return select
    }),
    h('button', { type: 'button', class: 'button button-small', 'data-reports-clear': '' }, 'Clear filters'))
}

const columns = ['Source', 'Report', 'PR', 'Commit', 'Verdict', 'Posted', 'Model', 'Written', 'Open'] as const

const prCell = (row: EntryRow, repo: string): HTMLElement => {
  const href = githubPull(repo, row.number)
  return h('td', { class: 'report-pr' },
    href === null ? h('span', { class: 'mono' }, `#${row.number}`) : h('a', { ...newTab, class: 'mono', href, 'data-focus-key': `report-pr:${row.key}` }, `#${row.number}`),
    row.prState === null ? null : [' ', chip(row.prState)],
    h('div', { class: 'report-pr-title' }, row.title ?? h('span', { class: 'muted' }, 'title not in the cache')))
}

const entryRows = (row: EntryRow, repo: string, nowMs: number, open: OpenReport): HTMLElement[] => {
  const reviewers = reviewersPart(row, open)
  return [
    h('tr', { 'data-report': row.key, class: reviewers === null ? null : 'has-reviewers' },
      h('td', {}, sourceIcon(row)),
      h('td', { class: 'report-name' }, h('span', { class: 'report-kind' }, row.kind), row.chips.flatMap((one) => [' ', chip(one)]), row.file === null ? null : h('div', { class: 'mono muted' }, row.file)),
      prCell(row, repo),
      h('td', {}, row.commit),
      h('td', {}, row.verdict === null ? h('span', { class: 'muted' }, 'none') : chip(row.verdict)),
      h('td', {}, postedPart(row)),
      h('td', {}, row.model === null ? '' : row.model.term === 'Model' ? row.model.text : `${row.model.term} ${row.model.text}`),
      h('td', { class: 'muted report-written' }, entryAge(row.at, nowMs)),
      h('td', { class: 'work-actions' }, entryControl(row, open))),
    ...reviewers === null ? [] : [h('tr', { class: 'report-reviewers-row' }, h('td', {}), h('td', { colspan: columns.length - 1 }, reviewers))],
  ]
}

// which entries the page shows, of how many
export const countText = (page: ReportPage): string => {
  if (page.total === 0) return 'No reports'
  const from = (page.page - 1) * page.size + 1
  return page.pages === 1 ? plural(page.total, 'report', 'reports') : `${from} to ${from + page.entries.length - 1} of ${plural(page.total, 'report', 'reports')}`
}

const pager = (page: ReportPage): HTMLElement | null => page.pages === 1
  ? null
  : h('nav', { class: 'reports-pager', 'aria-label': 'Pages of reports' },
    h('button', { type: 'button', class: 'button button-small', 'data-reports-page': page.page - 1, 'data-focus-key': 'reports-previous', disabled: page.page <= 1 }, 'Previous'),
    h('span', { class: 'muted' }, `Page ${page.page} of ${page.pages}`),
    h('button', { type: 'button', class: 'button button-small', 'data-reports-page': page.page + 1, 'data-focus-key': 'reports-next', disabled: page.page >= page.pages }, 'Next'))

// the list under the filter bar: the count, the table, and the pager. An answer that failed keeps the list last read, with why above it
export const reportsList = (page: ReportPage | null, problem: string, filter: ReportsFilter, nowMs: number, open: OpenReport): HTMLElement[] => {
  const failed = problem === '' ? [] : [h('p', { class: 'load-state', role: 'alert' }, problem)]
  if (page === null) return failed.length > 0 ? failed : [h('p', { class: 'load-state', role: 'status' }, 'Loading the reports…')]
  return [
    ...failed,
    h('p', { class: 'section-count', 'data-reports-count': '' }, countText(page)),
    page.entries.length === 0
      ? h('p', { class: 'work-empty muted' }, isFiltered(filter) ? 'No report matches these filters.' : 'No report is stored, and none waits in the reports folder.')
      : h('div', { class: 'card' }, h('div', { class: 'table-box' }, h('table', { class: 'work-table reports-table', 'aria-label': 'Reports' },
        h('thead', {}, h('tr', {}, columns.map((label) => h('th', { scope: 'col' }, label)))),
        h('tbody', {}, page.entries.flatMap((entry) => entryRows(entryRow(entry), page.repo, nowMs, open)))))),
    ...[pager(page)].filter((element) => element !== null),
  ]
}
