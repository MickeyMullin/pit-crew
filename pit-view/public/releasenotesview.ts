// public/releasenotesview.ts
// the release notes page's content, built from GET /api/release-notes: one card per release,
// newest first, the release this server is running marked, and each task with its day, its title
// and its one-sentence summary. Every string from the log is set as text, never as HTML, and a
// task links to its Dispatch page only when the config names the board and the link is an http or
// https URL
import type { ReleaseEntry, ReleaseTask } from '../src/releaselog.ts'
import { h, newTab } from './dom.ts'
import { releaseAnchor } from './instance.ts'
import { safeHref } from './safeurl.ts'

export type ReleaseNotes = {
  running: { key: number, version: string } | null
  dispatchUrl: string | null
  entries: ReleaseEntry[]
  problem: string | null
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// a YYYY-MM-DD day in the version's own words, `2026 Dec 15`; anything else is shown as it is
export const dayText = (date: string): string => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  const month = months[Number(match?.[2]) - 1]
  return match === null || month === undefined ? date : `${match[1]} ${month} ${Number(match[3])}`
}

// a task's page on the board, or null when there is no board or the address is not a web link
export const taskHref = (dispatchUrl: string | null, id: number): string | null =>
  dispatchUrl === null ? null : safeHref(`${dispatchUrl.replace(/\/+$/, '')}/tasks/${id}`)

// the running release is the one this server read at its start; the file on disk may have moved on
export const isRunning = (entry: ReleaseEntry, running: ReleaseNotes['running']): boolean =>
  running !== null && entry.key === running.key && entry.version === running.version

export const countText = (count: number): string => count === 1 ? '1 task' : `${count} tasks`

const taskItem = (task: ReleaseTask, dispatchUrl: string | null): HTMLElement => {
  const href = taskHref(dispatchUrl, task.id)
  const id = `#${task.id}`
  return h('li', { class: 'release-task' },
    h('div', { class: 'release-task-line' },
      href === null
        ? h('span', { class: 'release-task-id mono' }, id)
        : h('a', { class: 'release-task-id mono', href, ...newTab, title: `Open task ${task.id} on the Dispatch board` }, id),
      h('span', { class: 'release-task-title' }, task.title),
      h('span', { class: 'release-task-date muted small' }, dayText(task.date))),
    task.summary === undefined ? null : h('p', { class: 'release-task-summary muted' }, task.summary))
}

export const releaseCard = (entry: ReleaseEntry, notes: Pick<ReleaseNotes, 'running' | 'dispatchUrl'>): HTMLElement => {
  const running = isRunning(entry, notes.running)
  const titleId = `release-${entry.key}-title`
  return h('section', { class: running ? 'release-card release-running' : 'release-card', id: releaseAnchor(entry.key), 'aria-labelledby': titleId },
    h('div', { class: 'release-head' },
      h('h2', { class: 'release-title', id: titleId }, entry.version),
      running ? h('span', { class: 'release-badge', title: 'The release this server is running' }, 'Running') : null,
      h('span', { class: 'release-count muted small' }, countText(entry.tasks.length))),
    entry.tasks.length === 0
      ? h('p', { class: 'release-empty muted' }, 'No tasks were listed for this release.')
      : h('ul', { class: 'release-tasks' }, entry.tasks.map((task) => taskItem(task, notes.dispatchUrl))))
}

// what the load-state line says once the notes are read: null hides it
export const stateText = (notes: ReleaseNotes): string | null => {
  if (notes.entries.length > 0) return null
  return notes.problem === null ? 'No releases are listed yet.' : `The release log could not be read: ${notes.problem}`
}

// the page's whole content: the cards in the log's order, which is newest first
export const releaseCards = (notes: ReleaseNotes): HTMLElement[] => notes.entries.map((entry) => releaseCard(entry, notes))
