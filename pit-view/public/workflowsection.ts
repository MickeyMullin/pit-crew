// public/workflowsection.ts
// the Actions section's elements, below the PR tables: its heading's count and stale dot, its own disclosure, and the table of runs from public/workflowsview.ts. Each run links to GitHub in a new tab, and its actor is drawn by the avatar the PR rows use
import type { WorkflowsView } from '../src/workflowrows.ts'
import { avatar, chip } from './cells.ts'
import { h, newTab, setText, sync } from './dom.ts'
import type { Part } from './dom.ts'
import { safeHref } from './safeurl.ts'
import { sectionMarker } from './status.ts'
import { noWorkflowsText, workflowLines, workflowsCount } from './workflowsview.ts'
import type { WorkflowLine } from './workflowsview.ts'

// the section's elements, which the page finds by id and a test makes on its own document
export type WorkflowParts = { toggle: HTMLElement, body: HTMLElement, count: HTMLElement, fresh: HTMLElement, table: HTMLTableElement }

export type WorkflowReading = { paused: boolean, nowMs: number, timeZone?: string }

const columns = ['Workflow', 'Run', 'Status', 'Branch or tag', 'Started', 'Triggered by'] as const

const workflowCell = (line: WorkflowLine): HTMLElement => {
  const href = safeHref(line.workflowUrl)
  const name = href === null ? line.workflow : h('a', { ...newTab, href, title: `Open ${line.workflow} on GitHub` }, line.workflow)
  return h('td', { class: `col-workflow${line.lead ? '' : ' workflow-sub'}` }, name)
}

const lineRow = (line: WorkflowLine): HTMLElement => {
  const rowClass = `row workflow-row${line.lead ? '' : ' workflow-row-sub'}`
  if (line.kind === 'note') {
    return h('tr', { class: rowClass, 'data-workflow-line': line.key },
      workflowCell(line),
      h('td', { class: 'col-workflow-note muted', colspan: columns.length - 1 }, line.text))
  }
  const href = safeHref(line.runUrl)
  const run = href === null ? line.run : h('a', { ...newTab, href, class: 'mono', title: `Open run ${line.run} on GitHub` }, line.run)
  return h('tr', { class: rowClass, 'data-workflow-line': line.key },
    workflowCell(line),
    h('td', { class: 'col-run' }, run, h('span', { class: 'workflow-detail muted' }, line.runDetail)),
    h('td', { class: 'col-status' }, chip(line.label, line.tone)),
    h('td', { class: 'col-ref' }, line.ref === null ? h('span', { class: 'muted' }, 'none') : h('span', { class: 'mono', title: 'Branch or tag' }, line.ref), h('span', { class: 'workflow-detail muted mono' }, line.sha)),
    h('td', { class: 'col-started mono' }, line.started, h('span', { class: 'workflow-detail muted' }, line.age)),
    h('td', { class: 'col-actor' },
      h('span', { class: 'person' }, avatar(line.actor, 'row'), h('span', { class: 'person-name', title: line.actor.login }, line.actor.alias)),
      line.actorNotes.length === 0 ? null : h('span', { class: 'workflow-detail muted' }, line.actorNotes.join(' · '))))
}

// the stale dot beside the count, worded as the PR sections' are
const drawFresh = (fresh: HTMLElement, view: WorkflowsView, reading: WorkflowReading): void => {
  const marker = sectionMarker(view.freshness, reading)
  sync(fresh, marker === null ? [] : [{
    key: 'dot',
    sig: marker.tip,
    build: () => h('span', { class: 'fresh-dot', role: 'img', 'aria-label': `Actions: ${marker.tip}`, title: marker.tip }),
  }])
}

const wire = (parts: WorkflowParts): void => {
  if (parts.toggle.dataset.wired !== undefined) return
  parts.toggle.dataset.wired = ''
  // the section's own disclosure: no tile, filter, or page search opens or closes it
  parts.toggle.addEventListener('click', () => {
    const open = parts.toggle.getAttribute('aria-expanded') !== 'true'
    parts.toggle.setAttribute('aria-expanded', String(open))
    parts.body.hidden = !open
  })
}

// draws the section from the view's workflows; a view without them (one from before this build reached the page) draws nothing
export const drawWorkflows = (parts: WorkflowParts, view: WorkflowsView | undefined, reading: WorkflowReading): void => {
  wire(parts)
  if (view === undefined) return
  setText(parts.count, workflowsCount(view))
  drawFresh(parts.fresh, view, reading)
  if (parts.table.firstElementChild === null) {
    parts.table.append(h('thead', {}, h('tr', {}, ...columns.map((name) => h('th', { scope: 'col' }, name)))), h('tbody', {}))
  }
  const body = parts.table.querySelector('tbody')
  if (body === null) return
  const lines = workflowLines(view, reading.nowMs, reading.timeZone)
  const items: Part[] = lines.length === 0
    ? [{ key: 'none', sig: noWorkflowsText, build: () => h('tr', { class: 'row workflow-row' }, h('td', { class: 'muted', colspan: columns.length }, noWorkflowsText, ' ', h('a', { href: '/settings.html#dashboard/f-actionsWorkflows' }, 'Open Settings'))) }]
    // the signature holds every text drawn, the start time and its age included, so a change of time format or of the hour rebuilds the line
    : lines.map((line) => ({ key: line.key, sig: JSON.stringify(line), build: () => lineRow(line) }))
  sync(body, items)
}
