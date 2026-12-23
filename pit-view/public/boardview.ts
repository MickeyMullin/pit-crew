// public/boardview.ts
// what the Board shows (section 13 of DESIGN.md, The Board), as elements made from GET /api/work's answer: a lane for each stage group, one card per work item with the reason it is in its lane and one primary action, and the unlinked PRs below. Pure but for the elements: every control carries a data attribute that public/boardpage.ts acts on, and every string from Dispatch or GitHub is set as text, never as HTML
import type { Lane } from '../src/board.ts'
import type { WorkItemView, WorkList } from '../src/work.ts'
import { startButtons } from './buildview.ts'
import type { StartState } from './buildview.ts'
import { h } from './dom.ts'
import { sessionLine } from './sessionline.ts'
import { prStateChip, stageChip, ticketAnchor, unlinkedSection } from './workview.ts'

// the lanes in the order drawn, the same as lanes in src/board.ts, which a test keeps in step (the page cannot import that module's code)
export const boardLanes: readonly { key: Lane, label: string, empty: string }[] = [
  { key: 'needsYou', label: 'Needs you', empty: 'Nothing waits on you.' },
  { key: 'agentsWorking', label: 'Agents working', empty: 'No agent is working on an item.' },
  { key: 'waitingOnReview', label: 'Waiting on review', empty: 'No item is waiting on review.' },
  { key: 'readyToStart', label: 'Ready to start', empty: 'No item is waiting to start.' },
  { key: 'blocked', label: 'Blocked', empty: 'No item is blocked.' },
  { key: 'verify', label: 'Verify', empty: 'No item is waiting to be checked.' },
  { key: 'done', label: 'Done', empty: 'No item is done yet.' },
]

// the items of each lane, in the order the list gave them
export const itemsByLane = (items: readonly WorkItemView[]): Map<Lane, WorkItemView[]> => {
  const byLane = new Map<Lane, WorkItemView[]>(boardLanes.map((lane) => [lane.key, []]))
  for (const item of items) byLane.get(item.lane)?.push(item)
  return byLane
}

// a Verify the owner has opened on one card: the note as typed, whether it is on its way, and the refusal when there was one
export type VerifyForm = { id: number, note: string, busy: boolean, error: string }

const actionButton = (item: WorkItemView): HTMLElement => {
  const action = item.action
  if (action.kind === 'merge') return h('button', { type: 'button', class: 'button button-small button-primary', 'data-open-pr': action.pr, 'data-focus-key': `board-pr:${item.id}:${action.pr}`, title: 'Open the PR\'s drawer, where Merge asks before it merges' }, `Merge #${action.pr}`)
  if (action.kind === 'reply' && action.pr !== null) return h('button', { type: 'button', class: 'button button-small button-primary', 'data-open-pr': action.pr, 'data-focus-key': `board-pr:${item.id}:${action.pr}`, title: 'Open the PR\'s drawer, where the question waits' }, `Reply on #${action.pr}`)
  if (action.kind === 'reply') return h('a', { class: 'button button-small button-primary', href: `/work/${item.id}`, 'data-focus-key': `board-action:${item.id}` }, 'Reply')
  if (action.kind === 'verify') return h('button', { type: 'button', class: 'button button-small button-primary', 'data-board-verify': item.id, 'data-focus-key': `board-verify:${item.id}` }, 'Verify')
  return h('a', { class: 'button button-small', href: `/work/${item.id}`, 'data-focus-key': `board-action:${item.id}` }, 'Open')
}

// the ticket key, with its Jira status when one is known, linked to Jira when the key has an address
const boardTicket = (item: WorkItemView): HTMLElement | null => {
  if (item.ticketKey === null) return null
  const label = item.ticketStatus === null ? item.ticketKey : `${item.ticketKey} · ${item.ticketStatus}`
  const chip = ticketAnchor(item.ticketKey, item.ticketUrl, `board-ticket:${item.id}`, 'chip chip-small chip-link tone-blue mono', label) ?? h('span', { class: 'chip chip-small tone-blue mono' }, label)
  chip.setAttribute('data-ticket', item.ticketKey)
  return chip
}

const verifyPanel = (item: WorkItemView, form: VerifyForm): HTMLElement => {
  const note = h('textarea', { id: `board-verify-note-${item.id}`, class: 'input', rows: 3, 'data-verify-note': item.id, 'data-focus-key': `board-verify-note:${item.id}`, placeholder: 'What you checked (optional)', disabled: form.busy })
  note.value = form.note
  return h('form', { class: 'board-verify', 'data-verify-form': item.id, novalidate: true },
    h('label', { class: 'work-form-label', for: `board-verify-note-${item.id}` }, 'Close the Dispatch task with a note'),
    note,
    h('div', { class: 'board-verify-row' },
      h('button', { type: 'submit', class: 'button button-small button-primary', 'data-focus-key': `board-verify-send:${item.id}`, disabled: form.busy }, form.busy ? 'Closing…' : 'Close the task'),
      h('button', { type: 'button', class: 'button button-small', 'data-verify-cancel': item.id, 'data-focus-key': `board-verify-cancel:${item.id}`, disabled: form.busy }, 'Cancel'),
      h('span', { class: 'work-form-status', role: 'status', 'data-tone': form.error === '' ? null : 'red' }, form.error)))
}

// one card: the reason it is in its lane, its title linking to its page, its ticket and PR chips, its Plan lines button, its owning session's last line and age, and its one action
export const boardCard = (item: WorkItemView, verify: VerifyForm | null, nowMs: number, start: StartState | null = null): HTMLElement =>
  h('article', { class: 'board-card', 'data-work': item.id, 'data-lane': item.lane, 'aria-labelledby': `board-card-${item.id}` },
    h('p', { class: 'board-why', 'data-reason': '' }, item.reason),
    h('h3', { class: 'board-title', id: `board-card-${item.id}` }, h('a', { href: `/work/${item.id}`, 'data-focus-key': `board-title:${item.id}` }, h('span', { class: 'mono muted' }, `#${item.id}`), ' ', item.title)),
    h('div', { class: 'chips board-chips' },
      stageChip(item.stage, item.stageLabel),
      boardTicket(item),
      ...item.prs.map((pr) => h('span', { class: 'work-pr-chip', 'data-pr': pr.number }, h('span', { class: 'mono' }, `#${pr.number}`), ' ', prStateChip(pr.state))),
      // the keyboard's way to the drawer a click on the card opens, and where focus goes back to
      h('button', { type: 'button', class: 'button button-small board-plan', 'data-open-plan': item.id, 'data-focus-key': `board-plan:${item.id}`, 'aria-label': `Plan lines of #${item.id}` }, 'Plan lines')),
    item.session == null ? null : sessionLine(item.session, nowMs),
    verify !== null && verify.id === item.id && item.action.kind === 'verify'
      ? verifyPanel(item, verify)
      : h('div', { class: 'board-actions' }, item.action.kind === 'start' ? startButtons(item.id, start) : actionButton(item)))

// what the page keeps between draws: the Verify open on a card, whether Done has been opened, and the build a card's Start was pressed for
export type BoardState = { verify: VerifyForm | null, doneOpen: boolean, start?: StartState | null }

const laneSection = (lane: typeof boardLanes[number], items: readonly WorkItemView[], { verify, doneOpen, start }: BoardState, nowMs: number): HTMLElement => {
  const heading = [lane.label, ' ', h('span', { class: 'section-count' }, String(items.length))]
  const body = items.length === 0 ? h('p', { class: 'work-empty muted' }, lane.empty) : h('div', { class: 'board-cards' }, items.map((item) => boardCard(item, verify, nowMs, start ?? null)))
  // Done is drawn collapsed: its heading opens it
  if (lane.key === 'done') {
    return h('section', { class: 'board-lane', 'data-lane': lane.key, 'aria-labelledby': 'board-lane-done' },
      h('details', { class: 'board-done', open: doneOpen }, h('summary', { class: 'work-heading', id: 'board-lane-done', 'data-focus-key': 'board-done' }, ...heading), body))
  }
  return h('section', { class: 'board-lane', 'data-lane': lane.key, 'aria-labelledby': `board-lane-${lane.key}` },
    h('h2', { class: 'work-heading', id: `board-lane-${lane.key}` }, ...heading), body)
}

// the Board: the note, a lane for each group of stages, and the unlinked PRs; nowMs ages the session lines
export const boardPage = (list: WorkList, state: BoardState, nowMs: number = Date.now()): HTMLElement[] => {
  const byLane = itemsByLane(list.items)
  const parts: (HTMLElement | null)[] = [
    list.note === null ? null : h('p', { class: 'work-note', role: 'status' }, list.note),
    ...boardLanes.map((lane) => laneSection(lane, byLane.get(lane.key) ?? [], state, nowMs)),
    unlinkedSection(list.unlinked),
  ]
  return parts.filter((element): element is HTMLElement => element !== null)
}
