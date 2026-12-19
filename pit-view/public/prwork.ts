// public/prwork.ts
// work items on the PR page (section 13 of DESIGN.md, The pages): the header's nav row, and on each row of Mine and Others' a tag naming the PR's work item, linking to its page, or for a PR on none a Work item button that opens Create work item and Attach. All of it appears only while work items are on: with them off, GET /api/work says so and the page is left exactly as it was. The list is read at load, every 30 seconds while the page is in view, and after a change made here; the tags are put back after every draw, since a redraw of a title cell drops them
import type { WorkList } from '../src/work.ts'
import { h } from './dom.ts'
import { drawNav, navShown } from './nav.ts'
import { readWorkList } from './workapi.ts'
import { createWorkPopover } from './workform.ts'

export const prWorkPollMs = 30_000

// what a row's tag is: the work item it is on, a button for a PR on none, or nothing (work items off, or the PR is in neither list yet)
export type RowMark = { kind: 'item', id: number, title: string, stageLabel: string } | { kind: 'unlinked' } | null

export const rowMarks = (list: WorkList | null): Map<number, RowMark> => {
  const marks = new Map<number, RowMark>()
  if (!navShown(list) || list === null) return marks
  for (const item of list.items) {
    for (const pr of item.prs) if (pr.state === 'open' || pr.state === 'draft') marks.set(pr.number, { kind: 'item', id: item.id, title: item.title, stageLabel: item.stageLabel })
  }
  for (const pr of list.unlinked) if (!marks.has(pr.number)) marks.set(pr.number, { kind: 'unlinked' })
  return marks
}

const sigOf = (mark: RowMark): string => mark === null ? '' : mark.kind === 'unlinked' ? 'unlinked' : `${mark.id}|${mark.title}|${mark.stageLabel}`

const tagOf = (mark: Exclude<RowMark, null>, number: number): HTMLElement => mark.kind === 'item'
  ? h('a', { class: 'chip chip-small tone-purple work-tag', href: `/work/${mark.id}`, title: `Work item #${mark.id}: ${mark.title}`, 'data-work-tag': '' }, `#${mark.id} · ${mark.stageLabel}`)
  : h('button', { type: 'button', class: 'work-tag work-add', 'data-work-tag': '', 'data-work-add': number, title: 'Create a work item for this PR, or attach it to one', 'aria-label': `Work item for #${number}` }, '+ Work item')

// puts each open row's tag in its title cell, rebuilding only a tag whose work item changed
export const decorateRows = (root: ParentNode, marks: ReadonlyMap<number, RowMark>): void => {
  for (const row of root.querySelectorAll<HTMLElement>('tr[data-pr][data-table]')) {
    if (row.dataset.table !== 'mine' && row.dataset.table !== 'others') continue
    const cell = row.querySelector<HTMLElement>('.title-cell')
    if (cell === null) continue
    const number = Number(row.dataset.pr)
    const mark = marks.get(number) ?? null
    const sig = sigOf(mark)
    const current = cell.querySelector<HTMLElement>('[data-work-tag]')
    if (current !== null && current.dataset.workSig === sig) continue
    current?.remove()
    if (mark === null) continue
    const tag = tagOf(mark, number)
    tag.dataset.workSig = sig
    cell.append(tag)
  }
}

export type PrWork = { decorate: () => void, load: () => Promise<void>, stop: () => void }

export const mountPrWork = ({ doc, token, say, title }: { doc: Document, token: string, say: (text: string) => void, title: (number: number) => { title: string, tickets: string[] } | null }): PrWork => {
  const nav = doc.getElementById('site-nav')
  let list: WorkList | null = null
  let marks = new Map<number, RowMark>()
  const popover = createWorkPopover(doc)
  const decorate = (): void => decorateRows(doc, marks)
  const load = async (): Promise<void> => {
    const answer = await readWorkList()
    // a failed read leaves the page as it was: off, or what the last read showed
    if (answer.ok) list = answer.value
    else if (answer.status === 503 || answer.status === 404) list = null
    marks = rowMarks(list)
    if (nav !== null) drawNav(nav, 'prs', list)
    decorate()
  }
  doc.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-work-add]') : null
    if (button === null || list === null) return
    const number = Number(button.dataset.workAdd)
    const pr = title(number)
    if (pr === null) return
    popover.open(button, { token, pr: { number, ...pr }, items: list.items, mode: 'create', done: (_id, what) => void load().then(() => say(what)) })
  })
  void load()
  const timer = setInterval(() => {
    if (doc.visibilityState !== 'hidden' && !popover.isOpen()) void load()
  }, prWorkPollMs)
  return { decorate, load, stop: () => clearInterval(timer) }
}
