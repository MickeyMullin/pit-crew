// public/reportentries.ts
// what the drawer's Reports and the Reports page show of one entry of the reports list (section 8 of DESIGN.md, Drawer, Reports): its source icon with its tooltip, its kind, commit, verdict, and post in words, the reviewers of a review in tandem, and the control that opens it. Pure but for the elements: every string from a report is set as text, and a link to GitHub is built only from an address safeHref accepts
import type { EntryModel, EntryPart, EntryReviewer, ReportEntry, ReportSource } from '../src/reportlist.ts'
import { postedForms, roleOutcomeWords, runnerLabels, unpostedWords } from './agent.ts'
import type { DoneTone } from './agent.ts'
import { h, newTab, svg } from './dom.ts'
import type { Shape } from './dom.ts'
import { formatDayClock, formatSince, shortSha } from './format.ts'
import { safeHref } from './safeurl.ts'

export type Chip = { text: string, tone: DoneTone | 'blue', tip?: string }

// what an Open button opens: a stored report by its id, or a file by its name, which also titles a stored one
export type Opens = { name: string, storedId: number | null }

export type ReviewerRow = { label: string, text: string, chips: Chip[], opens: Opens | null }

export type EntryRow = {
  key: string
  source: ReportSource
  // the source icon's tooltip and accessible name
  sourceTip: string
  kind: string
  number: number
  title: string | null
  // the PR's state, only when it is closed or no longer known to the cache
  prState: Chip | null
  at: string
  // the file's name, for an entry that is still a file
  file: string | null
  commit: string
  verdict: Chip | null
  chips: Chip[]
  posted: { text: string, url: string | null }
  // the model that wrote the report, or for a review in tandem the one that consolidated it; null for a GitHub post, which records none
  model: { term: string, text: string } | null
  // null for a report with no reviewers to list; empty for a tandem whose reviewers were not recorded
  reviewers: ReviewerRow[] | null
  opens: Opens | null
  // a GitHub post's own address
  link: string | null
}

const kindWords: Readonly<Record<ReportEntry['kind'], string>> = { review: 'Review', self: 'Self-review', fix: 'Fix report', comment: 'Comment' }
const accessWords: Readonly<Record<string, string>> = { claudeSubscription: 'Claude subscription', codexSubscription: 'Codex subscription', googleSubscription: 'Google subscription', openrouter: 'OpenRouter', api: 'API key' }
const modelRunners: Readonly<Record<string, string>> = runnerLabels
const postForms: Readonly<Record<string, string>> = postedForms
const githubTips: Readonly<Record<string, string>> = { approve: 'your approval', requestChanges: 'your request for changes', comment: 'your comment', dismissed: 'your review, which was dismissed' }

// a model in words; a recorded runner with no model named is Codex on its own default
export const modelText = (model: EntryModel | null): string => {
  if (model === null) return 'not recorded'
  const runner = model.runner === null ? null : modelRunners[model.runner] ?? model.runner
  const name = model.id ?? model.name ?? (model.runner === 'codex' ? 'Codex default' : null)
  return name === null ? runner ?? 'not recorded' : runner === null ? name : `${name} (${runner})`
}

// the model and how it is paid for; with no model recorded, that is all there is to say
const partText = (part: EntryPart): string =>
  part.model === null ? 'not recorded' : `${modelText(part.model)} · ${part.access === null ? 'access not recorded' : accessWords[part.access] ?? part.access}`

const fallbackChip: Chip = { text: 'Fallback', tone: 'amber', tip: 'The pinned fallback model stood in for the one configured' }

const verdictChip = (verdict: ReportEntry['verdict']): Chip | null =>
  verdict === 'changesRequested' ? { text: 'Changes requested', tone: 'red' } : verdict === 'clean' ? { text: 'Clean', tone: 'green' } : null

// review-stack's report, stored or still a file: STACK-<top layer's PR number>.md
const isStackReport = (entry: ReportEntry): boolean => entry.name !== null && /^STACK-\d+\.md$/.test(entry.name)

export const sourceTip = (entry: ReportEntry): string => {
  if (entry.source === 'github') return `On GitHub: ${githubTips[entry.posted?.form ?? ''] ?? 'your post'}`
  // a layer's list cannot say the report is not stored: it is stored on the PR its review was started from, which may be another layer
  if (entry.source === 'disk' && isStackReport(entry)) return `On disk: ${entry.name}, the stack's report in the reports folder, not stored for this PR`
  if (entry.source === 'disk') return `On disk: ${entry.name === null ? 'drafts' : `${entry.name}, a file`} in the reports folder, not stored in the database`
  if (entry.importedFrom !== null) return `In the database: imported from ${entry.importedFrom}`
  if (entry.runId !== null) return `In the database: stored from run ${entry.runId}`
  return 'In the database'
}

const reviewerRow = (reviewer: EntryReviewer, entry: ReportEntry): ReviewerRow => {
  const label = reviewer.slot === null ? 'Reviewer' : `Reviewer ${reviewer.slot}${reviewer.attempt > 1 ? `, attempt ${reviewer.attempt}` : ''}`
  const file = reviewer.name !== null && reviewer.name.startsWith('PR-') ? reviewer.name : null
  const outcome = reviewer.outcome === null ? 'outcome not recorded' : roleOutcomeWords[reviewer.outcome] ?? reviewer.outcome
  const verdict = verdictChip(reviewer.verdict)
  return {
    label,
    text: `${partText(reviewer)} · ${outcome}${reviewer.id === null && reviewer.name === null ? ', no draft stored' : ''}${file === null ? '' : ` · ${file}`}`,
    chips: [...verdict === null ? [] : [verdict], ...reviewer.fallback ? [fallbackChip] : []],
    opens: reviewer.id !== null
      ? { name: file ?? `PR-${entry.prNumber}, ${label.toLowerCase()}'s draft`, storedId: reviewer.id }
      : reviewer.name === null ? null : { name: reviewer.name, storedId: null },
  }
}

const postedText = (entry: ReportEntry): EntryRow['posted'] => {
  if (entry.posted !== null) return { text: entry.source === 'github' ? 'On GitHub' : postForms[entry.posted.form] ?? 'Posted', url: entry.source === 'github' ? null : safeHref(entry.posted.url) }
  if (entry.notPostedReason !== null) return { text: unpostedWords[entry.notPostedReason] ?? 'Not posted', url: null }
  if (entry.kind === 'fix') return { text: 'Never posted', url: null }
  // a file carries no record of a post, and neither does a report imported from one
  return { text: entry.source === 'disk' || entry.importedFrom !== null ? 'No post recorded' : 'Not posted', url: null }
}

const commitText = (entry: ReportEntry): string => {
  if (entry.reviewedCommit === null) return 'no commit recorded'
  const at = `at ${shortSha(entry.reviewedCommit)}`
  return entry.isCurrentHead === null ? at : entry.isCurrentHead ? `${at}, the current head` : `${at}, not the current head`
}

export const entryRow = (entry: ReportEntry): EntryRow => {
  const fixCi = entry.kind === 'fix' && entry.name?.startsWith('FIX-CI-') === true
  const draftsOnly = entry.source !== 'github' && entry.id === null && entry.name === null
  const dismissed = entry.source === 'github' && entry.posted?.form === 'dismissed'
  return {
    key: entry.key,
    source: entry.source,
    sourceTip: sourceTip(entry),
    kind: draftsOnly ? `${kindWords[entry.kind]} drafts, no final report` : fixCi ? 'CI fix report' : isStackReport(entry) ? 'Stack review' : kindWords[entry.kind],
    number: entry.prNumber,
    title: entry.title,
    prState: entry.prState === 'closed' ? { text: 'Closed', tone: 'gray', tip: 'This PR is closed; its stored reports are kept for at least 14 days after it closed' } : null,
    at: entry.at,
    file: entry.source === 'disk' ? entry.name : null,
    commit: commitText(entry),
    verdict: entry.source === 'github' && entry.verdict === 'clean' ? { text: 'Approved', tone: 'green' } : dismissed ? { text: 'Dismissed', tone: 'gray' } : verdictChip(entry.verdict),
    chips: [
      ...entry.tandem ? [{ text: 'Tandem', tone: 'blue' as const }] : [],
      ...entry.degraded ? [{ text: 'Degraded', tone: 'amber' as const, tip: 'A review in tandem that ended with one reviewer missing' }] : [],
      ...entry.fallback ? [fallbackChip] : [],
      ...entry.supersededAt === null ? [] : [{ text: 'Superseded', tone: 'gray' as const, tip: 'A newer report of this kind replaced it' }],
    ],
    posted: postedText(entry),
    model: entry.source === 'github' || draftsOnly ? null : { term: entry.tandem ? 'Consolidated by' : 'Model', text: partText(entry) },
    reviewers: entry.tandem ? entry.reviewers.map((reviewer) => reviewerRow(reviewer, entry)) : null,
    opens: entry.source === 'github' || draftsOnly ? null : { name: entry.name ?? `${entry.kind === 'fix' ? 'FIX' : 'PR'}-${entry.prNumber}.md`, storedId: entry.id },
    link: entry.source === 'github' ? safeHref(entry.posted?.url) : null,
  }
}

// a cylinder for the database, a drive for the reports folder, and the octocat's ear-and-tail outline for GitHub
const shapes: Readonly<Record<ReportSource, readonly Shape[]>> = {
  database: [['ellipse', { cx: '12', cy: '5.5', rx: '8', ry: '3' }], ['path', { d: 'M4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13' }], ['path', { d: 'M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3' }]],
  disk: [['path', { d: 'M6 4h12l3 9v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5z' }], ['path', { d: 'M3 13h18' }], ['path', { d: 'M7 16.5h.01' }], ['path', { d: 'M11 16.5h.01' }]],
  github: [['path', { d: 'M15 21v-3.6c0-1-.3-1.7-.8-2.1 3-.3 5.8-1.5 5.8-6 0-1.3-.5-2.5-1.3-3.4.2-.6.4-1.7-.1-3.1 0 0-1.2-.3-3.6 1.3a12 12 0 0 0-6 0C6.6 2.5 5.4 2.8 5.4 2.8c-.5 1.4-.3 2.5-.1 3.1A5 5 0 0 0 4 9.3c0 4.5 2.8 5.7 5.8 6-.5.4-.8 1.1-.8 2.1V21' }], ['path', { d: 'M9 18.5c-2.5.8-4-.5-5-2.5' }]],
}

export const sourceIcon = (row: Pick<EntryRow, 'source' | 'sourceTip'>): HTMLElement =>
  h('span', { class: 'report-source', role: 'img', 'aria-label': row.sourceTip, title: row.sourceTip, 'data-source': row.source }, svg(shapes[row.source], { size: 15 }))

export const chip = (one: Chip): HTMLElement => h('span', { class: `chip chip-small tone-${one.tone}`, title: one.tip ?? null }, one.text)

export type OpenReport = (opens: Opens, focusKey: string) => void

const openButton = (opens: Opens, focusKey: string, open: OpenReport): HTMLElement => {
  const name = `Open report ${opens.name}`
  const button = h('button', { type: 'button', class: 'button button-small', 'aria-label': name, title: name, 'data-open-report': '', 'data-focus-key': focusKey }, 'Open')
  button.addEventListener('click', () => open(opens, focusKey))
  return button
}

// the control that opens an entry: a button for the report panel, a link in a new tab for a GitHub post, and nothing for drafts alone, whose own rows open them, or a post with no address
export const entryControl = (row: EntryRow, open: OpenReport): HTMLElement | null => {
  if (row.opens !== null) return openButton(row.opens, `report:${row.key}`, open)
  if (row.link === null) return null
  const name = `Open this ${row.kind.toLowerCase()} on GitHub`
  return h('a', { ...newTab, class: 'button button-small', href: safeHref(row.link), 'aria-label': name, title: name, 'data-focus-key': `report:${row.key}` }, 'Open')
}

// the post in words, a link to it when its address is one
export const postedPart = (row: EntryRow): HTMLElement | string =>
  row.posted.url === null ? row.posted.text : h('a', { ...newTab, href: safeHref(row.posted.url), 'data-focus-key': `report-post:${row.key}` }, row.posted.text)

// the reviewers of a review in tandem, each with its model, access, and outcome, and Open on its draft
export const reviewersPart = (row: EntryRow, open: OpenReport): HTMLElement | null => {
  if (row.reviewers === null) return null
  if (row.reviewers.length === 0) return h('p', { class: 'report-reviewers-none muted' }, 'Reviewers: not recorded')
  return h('ul', { class: 'report-reviewers', 'aria-label': `Reviewers of this ${row.kind.toLowerCase()}` },
    row.reviewers.map((reviewer, index) => h('li', { class: 'report-reviewer' },
      h('span', { class: 'report-reviewer-text' }, h('span', { class: 'report-reviewer-name' }, `${reviewer.label}: `), reviewer.text),
      reviewer.chips.map(chip),
      reviewer.opens === null ? null : openButton(reviewer.opens, `report:${row.key}:${reviewer.opens.storedId ?? reviewer.opens.name}:${index}`, open))))
}

// an entry's age, which the page moves in place (data-age), with the time itself as its tip
export const entryAge = (at: string, nowMs: number): HTMLElement =>
  h('span', { class: 'drawer-age', 'data-age': at, 'data-age-prefix': '', title: formatDayClock(at, nowMs) }, formatSince(at, nowMs))
