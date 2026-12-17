// src/releasetasks.ts
// what a release entry lists, read from the Dispatch board by `pnpm release:entry` in the
// development shell, never by the server or the page: the finished tasks of the Dispatch project
// Pit View that no entry lists yet, and the tasks the branch lands, named with --task because a
// task is not done until after it lands. Each becomes its id, title, day and a one-sentence summary
// taken from its closing note, with no model call, so the writer never waits on or fails from a
// model. The board is reached through an injected fetch, so the tests drive it with invented tasks
import { easternDate, ReleaseLogError } from './releaselog.ts'
import type { ReleaseTask } from './releaselog.ts'

// the Dispatch project whose tasks are Pit View's
export const releaseProject = 'Pit View'

// the longest summary kept, in characters; a longer first sentence is cut at a word and ends in …
export const summaryLimit = 240

// a task as the board's list gives it
export type BoardRow = { id: number, title: string, kind: string, status: string, project: string | null, completedAt: string | null }
// a note on a task, and the moments it was marked done, as the task's own page gives them
export type BoardNote = { actor: string | null, text: string, at: string }
export type BoardTask = BoardRow & { notes: BoardNote[], doneAt: string[] }

export type Fetch = (url: string, init: { headers: Record<string, string>, signal: AbortSignal }) => Promise<{ ok: boolean, status: number, json: () => Promise<unknown> }>

export class BoardError extends Error {
  override name = 'BoardError'
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown): string | null => typeof value === 'string' ? value : null

// the board answers ids as numbers; a numeric string is taken too
const taskId = (value: unknown): number | null => {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null
}

const toRow = (value: unknown): BoardRow | null => {
  if (!isRecord(value)) return null
  const id = taskId(value.id)
  const title = text(value.title)
  if (id === null || title === null) return null
  return { id, title, kind: text(value.kind) ?? '', status: text(value.status) ?? '', project: text(value.project), completedAt: text(value.completedAt) }
}

// the task's own page: its notes, and when its status went to done, from its event log
export const toBoardTask = (value: unknown): BoardTask | null => {
  const row = toRow(value)
  if (row === null || !isRecord(value)) return null
  const events = Array.isArray(value.events) ? value.events.filter(isRecord) : []
  const notes: BoardNote[] = []
  const doneAt: string[] = []
  for (const event of events) {
    const detail = isRecord(event.detail) ? event.detail : {}
    const at = text(event.createdAt)
    if (at === null) continue
    if (event.kind === 'note' && typeof detail.text === 'string') notes.push({ actor: text(detail.actor), text: detail.text, at })
    if (event.kind === 'status' && detail.to === 'done') doneAt.push(at)
  }
  return { ...row, notes, doneAt }
}

// the home folder written as ~, so a path in a title or a note never reaches the committed log
export const withTilde = (value: string, home: string): string => {
  if (home === '' || home === '/') return value
  const escaped = home.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  return value.replace(new RegExp(`${escaped}(?![\\w-]|\\.\\w)`, 'g'), '~')
}

// the first sentence of a note: its first paragraph after any heading lines, without a list mark,
// on one line, up to the first full stop, question or exclamation mark that ends a word, cut to
// summaryLimit; null when nothing is left
export const firstSentence = (note: string, home: string): string | null => {
  const body = withTilde(note, home).split('\n').filter((line) => !/^\s*#{1,6}\s/.test(line)).join('\n')
  const paragraph = body.trim().split(/\n\s*\n/)[0] ?? ''
  const line = paragraph.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').replace(/\s+/g, ' ').trim()
  const sentence = /^(.+?[.!?])(?=\s|$)/.exec(line)?.[1] ?? line
  if (sentence === '') return null
  if (sentence.length <= summaryLimit) return sentence
  const cut = sentence.slice(0, summaryLimit - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > summaryLimit / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, '')}…`
}

// a shipping report Night Crew writes when it lands a task: where it landed, its checks and logs,
// never what changed, so it is no summary
const isShippingReport = (note: BoardNote): boolean => note.actor === 'night-crew' || note.text.trimStart().startsWith('[night-crew')

// a sentence that names an AI model, its provider, or an agent: a closing note often records who
// built or reviewed the work, and the release log is published, so it never carries that credit
const agentNames = /\b(?:claude|codex|opus|sonnet|haiku|fable|gpt|grok|gemini|llama|mistral|anthropic|openai|xai|openrouter|hermes|luci|agy|copilot|llm)\b|night[ -]crew/i
export const namesAgent = (sentence: string): boolean => agentNames.test(sentence)

// the closing note's first sentence: the last note written at or before the task was last marked
// done (its completion time when the log shows none). null when there is no such note, when it is
// a shipping report, or when its first sentence names a model or an agent; an earlier note is never
// taken instead, since it was not the closing one
export const closingSummary = (task: BoardTask, home: string): string | null => {
  const doneAt = task.doneAt.at(-1) ?? task.completedAt
  if (doneAt === null) return null
  const until = Date.parse(doneAt)
  const closing = task.notes.filter((note) => Date.parse(note.at) <= until).at(-1)
  if (closing === undefined || isShippingReport(closing)) return null
  const sentence = firstSentence(closing.text, home)
  return sentence === null || namesAgent(sentence) ? null : sentence
}

// the day a task was finished, in Eastern time as an entry's own day is; null when it is not done
export const finishedDay = (task: Pick<BoardRow, 'status' | 'completedAt'>): string | null => {
  if (task.status !== 'done' || task.completedAt === null) return null
  const ms = Date.parse(task.completedAt)
  return Number.isNaN(ms) ? null : easternDate(ms)
}

// one task as the entry lists it. A finished task carries its own day; a task the branch lands is
// not done yet, so it carries the entry's day. The summary is the one given with --task; else, for
// a finished task, its closing note's; else, for a task not done yet, the one the entry already
// held, which a --task on an earlier run gave, since such a task has no closing note to read
export const releaseTask = (task: BoardTask, { date, home, given, held }: { date: string, home: string, given?: string, held?: ReleaseTask }): ReleaseTask => {
  const finished = finishedDay(task) !== null
  const summary = given ?? (finished ? closingSummary(task, home) : held?.summary) ?? undefined
  return { id: task.id, title: withTilde(task.title, home).replace(/\s+/g, ' ').trim(), date: finishedDay(task) ?? date, ...(summary === undefined ? {} : { summary }) }
}

// the finished tasks the release lists unasked: every finished task of this project, of any kind and
// whenever it was finished, that no entry lists yet
export const unlistedDone = (rows: readonly BoardRow[], { listed }: { listed: ReadonlySet<number> }): BoardRow[] =>
  rows.filter((row) => row.project === releaseProject && finishedDay(row) !== null && !listed.has(row.id))

// the board's address as the writer takes it: an http or https URL, kept without a trailing slash
export const boardUrl = (value: string): string => {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new ReleaseLogError(`the board's address is not a URL: ${JSON.stringify(value)}`)
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new ReleaseLogError(`the board's address must be a plain http or https URL: ${JSON.stringify(value)}`)
  }
  return url.href.replace(/\/+$/, '')
}

// the two reads the writer makes, each a GET. A failed read throws BoardError with the reason; a
// task the board does not have is null. The token, when there is one, goes only in the header
export const boardReader = ({ fetch, url, token, timeoutMs = 15000 }: { fetch: Fetch, url: string, token?: string, timeoutMs?: number }) => {
  const headers: Record<string, string> = { accept: 'application/json', ...(token === undefined || token === '' ? {} : { authorization: `Bearer ${token}` }) }
  const get = async (path: string): Promise<unknown> => {
    let response: Awaited<ReturnType<Fetch>>
    try {
      response = await fetch(`${url}${path}`, { headers, signal: AbortSignal.timeout(timeoutMs) })
    } catch (error) {
      throw new BoardError(`${url}${path} did not answer: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (response.status === 404) return null
    if (!response.ok) throw new BoardError(`${url}${path} answered ${response.status}`)
    try {
      return await response.json()
    } catch {
      throw new BoardError(`${url}${path} did not answer JSON`)
    }
  }
  return {
    // every finished task of the project, as the list gives them
    done: async (): Promise<BoardRow[]> => {
      const body = await get(`/api/tasks?status=done&project=${encodeURIComponent(releaseProject)}`)
      const rows = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.tasks) ? body.tasks : null
      if (rows === null) throw new BoardError(`${url}/api/tasks did not answer a task list`)
      return rows.map(toRow).filter((row): row is BoardRow => row !== null)
    },
    task: async (id: number): Promise<BoardTask | null> => {
      const body = await get(`/api/tasks/${id}`)
      if (body === null) return null
      const task = toBoardTask(body)
      if (task === null) throw new BoardError(`${url}/api/tasks/${id} did not answer a task`)
      return task
    },
  }
}

export type BoardReader = ReturnType<typeof boardReader>

export type GatherResult = { tasks: ReleaseTask[], warnings: string[], complete: boolean }

// the entry's task list. `named` holds the ids given with --task and their summaries, `held` the
// branch entry's tasks as the file has them, `listed` every id master's entries list. With no board
// (null), or a read that fails, it says so and lists what it can: a held task as it was, and never
// a task it could not read. A named task the board does not have, or one of another project, is
// refused, since naming it was a mistake to fix rather than a gap to note
export const gatherTasks = async ({ board, named, held, listed, date, home }: {
  board: BoardReader | null
  named: ReadonlyMap<number, string | undefined>
  held: readonly ReleaseTask[]
  listed: ReadonlySet<number>
  date: string
  home: string
}): Promise<GatherResult> => {
  const warnings: string[] = []
  let complete = board !== null
  const heldById = new Map(held.map((task) => [task.id, task]))
  for (const id of named.keys()) {
    if (listed.has(id)) warnings.push(`task ${id} is already listed in an earlier entry, so it is not listed again`)
  }
  const wanted = new Set([...named.keys(), ...heldById.keys()].filter((id) => !listed.has(id)))
  const rows = new Map<number, BoardRow>()
  if (board !== null) {
    try {
      for (const row of unlistedDone(await board.done(), { listed })) {
        rows.set(row.id, row)
        wanted.add(row.id)
      }
    } catch (error) {
      complete = false
      warnings.push(`could not list the board's finished tasks: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const tasks: ReleaseTask[] = []
  for (const id of [...wanted].sort((a, b) => a - b)) {
    const given = named.get(id)
    const kept = heldById.get(id)
    let task: BoardTask | null = null
    let missing = false
    if (board !== null) {
      try {
        task = await board.task(id)
        missing = task === null
      } catch (error) {
        complete = false
        warnings.push(`could not read task ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (task !== null) {
      if (task.project !== releaseProject) {
        if (named.has(id)) throw new ReleaseLogError(`task ${id} belongs to ${task.project === null ? 'no project' : `the project ${task.project}`}, not ${releaseProject}; name only ${releaseProject} tasks with --task`)
        warnings.push(`task ${id} is no longer a ${releaseProject} task, so it is dropped`)
        continue
      }
      tasks.push(releaseTask(task, { date, home, ...(given === undefined ? {} : { given: firstSentence(given, home) ?? given }), ...(kept === undefined ? {} : { held: kept }) }))
      continue
    }
    if (missing) {
      // the board answered and has no such task
      if (named.has(id)) throw new ReleaseLogError(`the board has no task ${id}; check the id given with --task`)
      warnings.push(`the board has no task ${id} any more, so it is dropped`)
      continue
    }
    // the board could not be asked: keep what the file held, or what the list gave, and never invent one
    const row = rows.get(id)
    if (kept !== undefined) {
      tasks.push(given === undefined ? kept : { ...kept, summary: firstSentence(given, home) ?? given })
    } else if (row !== undefined) {
      tasks.push(releaseTask({ ...row, notes: [], doneAt: [] }, { date, home, ...(given === undefined ? {} : { given: firstSentence(given, home) ?? given }) }))
    } else {
      warnings.push(`task ${id} could not be read, so it is not listed; run the writer again when the board answers`)
    }
  }
  if (board === null) complete = false
  return { tasks, warnings, complete }
}
