// public/releasenotesview.ts
// the release notes page's content, built from GET /api/release-notes: one card per release, newest first, grouped by the day it was released, each day opening and closing, the release this server is running marked, and each task with its day, its title, and its one-sentence summary. Every string from the log is set as text, never as HTML, and a task's number, at the head of its line or in a title or a summary, links to its Dispatch page only when the config names the board and the link is an http or https URL
import type { ReleaseEntry, ReleaseTask } from '../src/releaselog.ts'
import { h, newTab, svg } from './dom.ts'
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

const taskLink = (url: string, id: number, className: string): HTMLElement =>
  h('a', { class: className, href: safeHref(url), ...newTab, title: `Open task ${id} on the Dispatch board` }, `#${id}`)

// a title or a summary as text, with each bare #number linked to that task, whether or not the log lists it. A number right after a name is that repository's (owner/repo#12 or repo#12) and stays text, and so does anything that is not a whole number token, such as #12ab, #000000, or #1.5. A slash or a hyphen before the # joins it to what came before, so it links only straight after a bare number (#5/#6 or #8-#9)
const withRefs = (text: string, dispatchUrl: string | null): (HTMLElement | string)[] => {
  const parts: (HTMLElement | string)[] = []
  let from = 0
  let bareEnd = -1
  for (const match of text.matchAll(/(?<![\p{L}\p{N}_&#])#([1-9]\d*)(?![\p{L}\p{N}_]|[.-][\p{L}\p{N}_])/gu)) {
    if ('/-'.includes(text[match.index - 1] ?? ' ') && bareEnd !== match.index - 1) continue
    bareEnd = match.index + match[0].length
    const id = Number(match[1])
    const href = taskHref(dispatchUrl, id)
    if (href === null) continue
    parts.push(text.slice(from, match.index), taskLink(href, id, 'release-ref'))
    from = bareEnd
  }
  parts.push(text.slice(from))
  return parts.filter((part) => part !== '')
}

const taskItem = (task: ReleaseTask, dispatchUrl: string | null): HTMLElement => {
  const href = taskHref(dispatchUrl, task.id)
  return h('li', { class: 'release-task' },
    h('div', { class: 'release-task-line' },
      href === null ? h('span', { class: 'release-task-id mono' }, `#${task.id}`) : taskLink(href, task.id, 'release-task-id mono'),
      h('span', { class: 'release-task-title' }, withRefs(task.title, dispatchUrl)),
      h('span', { class: 'release-task-date muted small' }, dayText(task.date))),
    task.summary === undefined ? null : h('p', { class: 'release-task-summary muted' }, withRefs(task.summary, dispatchUrl)))
}

export const releaseCard = (entry: ReleaseEntry, notes: Pick<ReleaseNotes, 'running' | 'dispatchUrl'>): HTMLElement => {
  const running = isRunning(entry, notes.running)
  const titleId = `release-${entry.key}-title`
  return h('section', { class: running ? 'release-card release-running' : 'release-card', id: releaseAnchor(entry.key), 'aria-labelledby': titleId },
    h('div', { class: 'release-head' },
      h('h3', { class: 'release-title', id: titleId }, entry.version),
      running ? h('span', { class: 'release-badge', title: 'The release this server is running' }, 'Running') : null,
      h('span', { class: 'release-count muted small' }, countText(entry.tasks.length))),
    entry.tasks.length === 0
      ? h('p', { class: 'release-empty muted' }, 'No tasks were listed for this release.')
      : h('ul', { class: 'release-tasks' }, entry.tasks.map((task) => taskItem(task, notes.dispatchUrl))))
}

// one day's releases under a heading that opens and closes them
const releaseDay = (date: string, entries: ReleaseEntry[], open: boolean, notes: Pick<ReleaseNotes, 'running' | 'dispatchUrl'>): HTMLElement => {
  const bodyId = `release-day-${date}`
  const releases = entries.length === 1 ? '1 release' : `${entries.length} releases`
  return h('section', { class: 'release-day', 'data-day': date },
    h('h2', { class: 'release-day-heading' },
      h('button', { type: 'button', class: 'disclosure release-day-toggle', 'aria-expanded': String(open), 'aria-controls': bodyId },
        svg([['path', { d: 'M6 9l6 6 6-6' }]], { stroke: '2.6' }),
        h('span', { class: 'release-day-date' }, dayText(date)),
        h('span', { class: 'release-day-count muted small' }, `${releases} · ${countText(entries.reduce((sum, entry) => sum + entry.tasks.length, 0))}`))),
    h('div', { class: 'release-day-body', id: bodyId, hidden: !open }, entries.map((entry) => releaseCard(entry, notes))))
}

export const setDayOpen = (day: Element, open: boolean): void => {
  day.querySelector('.release-day-toggle')?.setAttribute('aria-expanded', String(open))
  const body = day.querySelector<HTMLElement>('.release-day-body')
  if (body !== null) body.hidden = !open
}

// what the load-state line says once the notes are read: null hides it
export const stateText = (notes: ReleaseNotes): string | null => {
  if (notes.entries.length > 0) return null
  return notes.problem === null ? 'No releases are listed yet.' : `The release log could not be read: ${notes.problem}`
}

// the page's whole content: Expand all and Collapse all, then the days, newest date first whatever order the log lists them in (an entry can be written with an earlier date than one under it), with only the newest open and each day's releases in the log's order; nothing without a release
export const releaseDays = (notes: ReleaseNotes): HTMLElement[] => {
  if (notes.entries.length === 0) return []
  const days = new Map<string, ReleaseEntry[]>()
  for (const entry of notes.entries) days.set(entry.date, [...days.get(entry.date) ?? [], entry])
  return [
    h('div', { class: 'release-controls' },
      h('button', { type: 'button', class: 'button button-small', 'data-expand-all': '' }, 'Expand all'),
      h('button', { type: 'button', class: 'button button-small', 'data-collapse-all': '' }, 'Collapse all')),
    ...[...days].sort(([a], [b]) => b.localeCompare(a)).map(([date, entries], index) => releaseDay(date, entries, index === 0, notes)),
  ]
}
