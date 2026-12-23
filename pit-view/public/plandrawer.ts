// public/plandrawer.ts
// the Board's plan drawer (section 13 of DESIGN.md, The Board): one work item as it relates to Pit View's own plans, read from GET /api/work/{id}/plan when a card opens it and again while it is open. It only reads, and every string from Dispatch or a source document is set as text, never as HTML
import type { PlanItemAnswer, PlanItemLine } from '../src/plans.ts'
import { h, newTab, svg } from './dom.ts'
import { linkedText, ticketChip } from './plansview.ts'
import { getJson } from './runapi.ts'
import { safeHref } from './safeurl.ts'
import { focusedKey, latestReads, refocus } from './sessionline.ts'
import { slideOutsOf } from './slideout.ts'
import { failText } from './workapi.ts'
import { stageChip, ticketAnchor } from './workview.ts'

export type PlanDrawer = {
  open: (id: number) => void
  close: () => void
  // the work item it shows, or null when it is closed
  id: () => number | null
  // reads the open drawer's item again; nothing when it is closed
  refresh: () => Promise<void>
}

const fact = (term: string, ...value: (string | HTMLElement)[]): HTMLElement => h('div', { class: 'drawer-fact' }, h('dt', {}, term), h('dd', {}, ...value))

const lineSection = (line: PlanItemLine): HTMLElement => {
  const { document: source, stated } = line
  const href = safeHref(source.url)
  const title = source.title ?? source.sourceId
  return h('section', { class: 'drawer-section plan-line', 'data-line': line.number },
    h('h3', { class: 'drawer-section-title' }, `Line #${line.number}`),
    h('p', { class: 'muted plan-source' },
      href === null ? title : h('a', { ...newTab, href, 'data-focus-key': `source:${line.number}` }, title),
      line.group === null ? null : ` · ${line.group}`,
      line.current ? null : ' · no longer in the newest import'),
    h('p', { class: 'plan-text' }, line.text ?? 'No text'),
    h('dl', { class: 'drawer-facts' },
      line.detail === null ? null : fact('Acceptance', line.detail),
      line.weeks === null ? null : fact('Weeks', line.weeks),
      line.tickets.length === 0 ? null : fact('Tickets', h('span', { class: 'chips' }, line.tickets.map((key) => ticketChip(line, key)))),
      line.prs.length === 0 ? null : fact('PRs', h('span', { class: 'chips' }, line.prs.map((number) => h('span', { class: 'chip chip-small tone-gray mono', 'data-pr': number }, `#${number}`)))),
      stated.status === null ? null : fact('Status', ...linkedText(stated.status, line.links.status, `stated:${line.number}:status`)),
      stated.evidence === null ? null : fact('Evidence', ...linkedText(stated.evidence, line.links.evidence, `stated:${line.number}:evidence`))))
}

const milestoneText = ({ milestone, kind }: PlanItemAnswer): string => {
  if (milestone === null) return kind === 'milestone' || kind === 'program' ? `This item is itself a ${kind}.` : 'Under no milestone or program.'
  return [...milestone.path, milestone.title ?? `Task #${milestone.id}, which is not among the work items read`].join(' / ')
}

const content = (plan: PlanItemAnswer): HTMLElement[] => [
  h('section', { class: 'drawer-section' },
    h('p', { class: 'drawer-pr-title' }, plan.title),
    h('div', { class: 'chips' },
      stageChip(plan.stage, plan.stageLabel),
      plan.ticketKey === null ? null : ticketAnchor(plan.ticketKey, plan.ticketUrl, 'plan-ticket', 'chip chip-small chip-link tone-blue mono') ?? h('span', { class: 'chip chip-small tone-blue mono' }, plan.ticketKey)),
    h('dl', { class: 'drawer-facts' }, fact('Milestone or program', milestoneText(plan))),
    h('a', { href: `/work/${plan.id}`, 'data-focus-key': 'plan-item' }, 'Open the item\'s page')),
  ...plan.lines.length === 0
    ? [h('p', { class: 'muted' }, 'No plan line is behind this item.')]
    : plan.lines.map(lineSection),
]

export const createPlanDrawer = ({ root }: { root: HTMLElement }): PlanDrawer => {
  const heading = h('h2', { id: 'plan-drawer-heading', class: 'drawer-heading', tabindex: '-1' })
  const closeButton = h('button', { type: 'button', class: 'icon-button drawer-close', 'aria-label': 'Close plan drawer', title: 'Close plan drawer' },
    svg([['path', { d: 'M6 6l12 12' }], ['path', { d: 'M18 6L6 18' }]], { size: 14, stroke: '2.4' }))
  const body = h('div', { class: 'drawer-body' })
  root.replaceChildren(h('div', { class: 'drawer-head' }, h('div', { class: 'drawer-titles' }, heading), closeButton), body)

  let id: number | null = null
  // what was last read of the open item, and why the newest read failed, or ''
  let plan: PlanItemAnswer | null = null
  let problem = ''
  // what the body was last drawn from, so a read that changes nothing leaves it, and any selection in it, alone
  let drawn = ''
  const reads = latestReads()

  const paint = (): void => {
    const signature = JSON.stringify([id, plan, problem])
    if (signature === drawn) return
    drawn = signature
    const parts: HTMLElement[] = []
    if (problem !== '') parts.push(h('p', { class: 'work-problem', role: 'status' }, `The plan lines could not be read: ${problem}`))
    else if (plan?.note != null) parts.push(h('p', { class: 'work-problem', role: 'status' }, plan.note))
    if (plan !== null) parts.push(...content(plan))
    else if (problem === '') parts.push(h('p', { class: 'muted', role: 'status' }, 'Reading the plan lines…'))
    const focused = focusedKey(body, document.activeElement)
    body.replaceChildren(...parts)
    refocus(body, focused)
  }

  const slide = slideOutsOf(document).create({
    root,
    heading,
    closed: () => {
      id = null
      plan = null
      problem = ''
      drawn = ''
      body.replaceChildren()
    },
  })
  closeButton.addEventListener('click', () => slide.close())

  const refresh = async (): Promise<void> => {
    const wanted = id
    if (wanted === null) return
    const latest = reads.begin()
    const answer = await getJson<PlanItemAnswer>(`/api/work/${wanted}/plan`)
    if (!latest() || id !== wanted) return
    // a failed read after a good one keeps what was read
    if (answer.ok && Array.isArray(answer.value?.lines)) {
      plan = answer.value
      problem = ''
    } else {
      problem = answer.ok ? 'the answer was not a plan' : failText(answer)
    }
    paint()
  }

  return {
    open: (next) => {
      id = next
      plan = null
      problem = ''
      heading.textContent = `Plan lines for #${next}`
      slide.open((scope) => scope.querySelector<HTMLElement>(`[data-focus-key="board-plan:${next}"]`), () => {
        paint()
        body.scrollTop = 0
      })
      void refresh()
    },
    close: () => slide.close(),
    id: () => id,
    refresh,
  }
}
