// public/cells.ts
// the small pieces rows are made of: avatars, chips, reviewer pips and icons
import type { BasedOn, Issue, IssueKind, MergeStateKind, PersonView, Reviewer, ReviewerState, Ticket } from '../src/derive.ts'
import { pullHref } from './anchors.ts'
import { h, newTab, svg } from './dom.ts'
import { highlighted } from './pagesearch.ts'
import { safeHref, safeImage } from './safeurl.ts'
import type { Shape } from './dom.ts'

export type Tone = 'blue' | 'red' | 'amber' | 'green' | 'purple' | 'gray' | 'none'

export const chip = (label: string, tone: Tone, attrs: Record<string, string> = {}): HTMLSpanElement =>
  h('span', { ...attrs, class: `chip tone-${tone}` }, label)

// the PR this one is based on: "based on #N (n/m)" for a PR GitHub does not mark as a stack, and "based on #N" for one it marks, whose stack chip beside it already gives the position and size. It never says stack, and it links to the named PR in a new tab only when that PR's URL can be built safely, otherwise it is plain text
export const basedOnChip = (basedOn: BasedOn, repo: string | undefined, stacked = false): HTMLElement => {
  const label = stacked ? `based on #${basedOn.number}` : `based on #${basedOn.number} (${basedOn.position}/${basedOn.size})`
  const title = stacked ? `Based on the branch of #${basedOn.number}` : `Based on the branch of #${basedOn.number}; GitHub does not mark these PRs as a stack`
  const href = safeHref(pullHref(repo, basedOn.number))
  return href === null
    ? h('span', { class: 'chip chip-small tone-gray', title }, label)
    : h('a', { ...newTab, class: 'chip chip-small chip-link tone-gray', href, title }, label)
}

export const icons = {
  external: [['path', { d: 'M14 4h6v6' }], ['path', { d: 'M20 4l-9 9' }], ['path', { d: 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5' }]],
  chevron: [['path', { d: 'M6 9l6 6 6-6' }]],
  refresh: [['path', { d: 'M20 12a8 8 0 1 1-2.3-5.6' }], ['path', { d: 'M20 4v5h-5' }]],
  pause: [['rect', { x: '6', y: '4.5', width: '4', height: '15', rx: '1' }], ['rect', { x: '14', y: '4.5', width: '4', height: '15', rx: '1' }]],
  play: [['path', { d: 'M7 4.5v15l12-7.5z' }]],
  // a broom: the handle, then the bristles; it marks the sweep a Dependabot PR belongs to
  broom: [['path', { d: 'M19.5 3.5l-7 7' }], ['path', { d: 'M13.5 9.5l1 1' }], ['path', { d: 'M12 10c-3-.5-6 1.5-7 5l-1.5 5.5L9 19c3-1 5-4 4.5-7' }], ['path', { d: 'M7.5 15.5l1.5 3' }]],
  alert: [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M12 7.5v5.5' }], ['path', { d: 'M12 16.5v.01' }]],
  // the header's sync status: it stands where the word "updated" stood
  clock: [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M12 7v5l3 2' }]],
  offline: [['path', { d: 'M2 8.5a15 15 0 0 1 20 0' }], ['path', { d: 'M5.5 12a10 10 0 0 1 13 0' }], ['path', { d: 'M9 15.5a5 5 0 0 1 6 0' }], ['path', { d: 'M3 3l18 18' }]],
} satisfies Record<string, Shape[]>

// initials on the person's color, or their image; the name beside it carries the meaning
export const avatar = (person: PersonView, size: 'row' | 'closed' | 'pip' | 'header'): HTMLSpanElement => {
  const element = h('span', { class: `avatar avatar-${size}`, 'aria-hidden': 'true' }, person.initials)
  // config data, not styling: the stylesheet reads it as --person
  if (person.color !== null) element.style.setProperty('--person', person.color)
  const source = safeImage(person.avatarUrl)
  if (source !== null) {
    const image = h('img', { src: source, alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' })
    // a broken image falls back to the initials underneath
    image.addEventListener('error', () => image.remove(), { once: true })
    element.appendChild(image)
  }
  return element
}

const issueTones: Record<IssueKind, Tone> = {
  changesRequested: 'red',
  conflicts: 'amber',
  behind: 'amber',
  ciFailing: 'red',
  ciRunning: 'amber',
  ciCanceled: 'gray',
  ciNotRun: 'gray',
  blockedByGithub: 'amber',
}

export const issueTone = (kind: IssueKind): Tone => issueTones[kind]

// a failing check links to its job run, with the job name as its tooltip
export const issueChip = (issue: Issue, reviewHref?: string): HTMLElement => {
  const href = safeHref(issue.kind === 'changesRequested' ? reviewHref : issue.url)
  // a chip that is not a link keeps its tip as a tooltip (Behind says what fixes it); a failing check's tip promises a link, so without one it has none
  if (href === null) return chip(issue.label, issueTones[issue.kind], issue.tip === undefined || issue.kind === 'ciFailing' ? {} : { title: issue.tip })
  return h('a', { ...newTab, class: `chip chip-link tone-${issueTones[issue.kind]}`, href, title: issue.tip ?? null },
    issue.label, svg(icons.external, { size: 10, stroke: '2.6' }))
}

const mergeTones: Record<MergeStateKind, Tone> = {
  ready: 'green',
  needsReview: 'gray',
  needsApproval: 'gray',
  checking: 'gray',
  blocked: 'none',
  draft: 'none',
}

const mergeAttributes: Partial<Record<MergeStateKind, Record<string, string>>> = {
  draft: { 'aria-label': 'draft' },
  checking: { title: 'GitHub has not worked out whether this merges cleanly yet; the next refresh asks again' },
}

export const mergeTone = (state: MergeStateKind): Tone => mergeTones[state]

export const mergeChip = (state: MergeStateKind, label: string): HTMLSpanElement =>
  chip(label, mergeTones[state], mergeAttributes[state] ?? {})

const marks: Record<ReviewerState, { mark: string, text: string }> = {
  approved: { mark: '✓', text: 'approved' },
  changes: { mark: '✗', text: 'requested changes' },
  commented: { mark: '…', text: 'commented' },
  requested: { mark: '○', text: 'review requested, pending' },
}

export const pip = (reviewer: Reviewer): HTMLSpanElement => {
  const { mark, text } = marks[reviewer.state]
  const label = `${reviewer.alias}${reviewer.team === true ? ' (team)' : ''}: ${text}`
  return h('span', { class: `pip pip-${reviewer.state}`, title: label },
    avatar(reviewer, 'pip'),
    h('span', { class: 'pip-mark', 'aria-hidden': 'true' }, mark),
    h('span', { class: 'sr-only' }, label))
}

// a ticket chip, linked when its system gives it a URL
export const ticketChip = (ticket: Ticket, terms: readonly string[] = []): HTMLElement => {
  const tip = ticket.system === 'none' ? 'Description carries the no-ticket marker' : `${ticket.system} ${ticket.label}`
  const href = safeHref(ticket.url)
  if (href === null) return h('span', { class: 'ticket', title: tip }, highlighted(ticket.label, terms))
  return h('a', { ...newTab, class: 'ticket', href, title: `Open ${tip}` }, highlighted(ticket.label, terms))
}
