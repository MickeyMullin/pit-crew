// src/dispatch.ts
// the Dispatch client (section 13 of DESIGN.md, Dispatch): a project's tasks, one task, create, note, claim, release, and close over Dispatch's HTTP API, and its websocket followed so a task changed there is read again without waiting for a cycle. Every dependency is an argument: the base URL, the token's read, fetch, the WebSocket constructor, and the timers
import { join } from 'node:path'
import { readGuarded } from './signin.ts'
import type { Timers } from './poller.ts'

// a reason Dispatch gives that a task cannot start now (Dispatch's own Blocker, the fields Pit View reads)
export type DispatchBlocker = { code: string, taskId: number | null, title: string | null, reason: string | null }

export type DispatchStatus = 'open' | 'done' | 'dismissed'

// a task as Pit View reads it from Dispatch; every other field Dispatch sends is dropped
export type DispatchTask = {
  id: number
  title: string
  body: string
  status: DispatchStatus
  project: string | null
  kind: string | null
  parentId: number | null
  executionPolicy: string | null
  externalTicket: { system: string, key: string | null, url: string | null } | null
  readiness: { ready: boolean, blockers: DispatchBlocker[] }
  updatedAt: string | null
  // the size of model Dispatch suggests for the task; absent when it suggests none
  suggestedModel?: SuggestedModel
  // its place in Dispatch's own ranking, the lowest first; absent when Dispatch sent none
  priority?: number
  // the task's checklist in its own order, present only when Dispatch sent one (a single task's read does; a project's list may not)
  checklist?: DispatchCheckItem[]
}

// Dispatch's own sizes, smallest first
export const suggestedModels = ['small', 'medium', 'large', 'epic'] as const
export type SuggestedModel = typeof suggestedModels[number]

export type DispatchCheckItem = { text: string, checked: boolean }
// one item of a task's checklist, in Dispatch's order
export type ChecklistItem = { id: number, text: string, checked: boolean, checkedAt: string | null, checkedBy: string | null }
// a note from the task's event log
export type DispatchNote = { id: number, text: string, actor: string | null, at: string | null }
// a claim from the task's event log, which keeps every claim ever made, released ones too
export type DispatchClaim = { actor: string | null, session: string | null }
// a task with what the work item page shows beside it, its checklist in order and its notes, newest first, and what the builds ask of its claims: every one made, oldest first, the one in force (null when nobody holds it), and who made the last release (null with none)
export type TaskDetail = { task: DispatchTask, checklist: ChecklistItem[], notes: DispatchNote[], claims: DispatchClaim[], holder: DispatchClaim | null, releasedBy: string | null }

export type NewTask = { title: string, body?: string, project: string, client?: string, externalTicket?: { system: string, key: string, url?: string }, actor: string }

// why a call failed: Dispatch could not be reached (a refused connection, a timeout), it answered with an error status, or it answered something that is not what its API sends
export type DispatchErrorKind = 'unreachable' | 'status' | 'answer'

export class DispatchError extends Error {
  override name = 'DispatchError'
  kind: DispatchErrorKind
  status: number | null
  // false when no connection was made, so Dispatch cannot have acted on the call
  sent: boolean
  constructor (kind: DispatchErrorKind, message: string, status: number | null = null, sent = true) {
    super(message)
    this.kind = kind
    this.status = status
    this.sent = sent
  }
}

export type Fetch = (url: string, init: { method: string, headers: Record<string, string>, body?: string, signal: AbortSignal }) => Promise<{ status: number, ok: boolean, text: () => Promise<string> }>

// the token Pit View sends Dispatch, read at every call: null when there is none, which Dispatch accepts while its token enforcement is off
export type DispatchToken = () => Promise<string | null>

export type DispatchClient = {
  baseUrl: string
  // the project's tasks in every status; Dispatch has no paging, so this is one request
  listProject: (project: string) => Promise<DispatchTask[]>
  // one task; null when Dispatch has none by that id
  getTask: (id: number) => Promise<DispatchTask | null>
  // one task with its checklist and notes; null when Dispatch has none by that id
  readTask: (id: number) => Promise<TaskDetail | null>
  // checks or unchecks one checklist item
  checkItem: (id: number, itemId: number, checked: boolean, actor: string) => Promise<void>
  createTask: (task: NewTask) => Promise<DispatchTask>
  addNote: (id: number, text: string, actor: string) => Promise<void>
  // a claim held by someone else is a DispatchError of kind status, 409, whose message names the holder
  claim: (id: number, claim: { actor: string, model?: string, session?: string }) => Promise<DispatchTask>
  release: (id: number, actor: string) => Promise<DispatchTask>
  // marks the task done, after a note when one is given
  close: (id: number, actor: string, note?: string) => Promise<DispatchTask>
  // a single-use ticket for the websocket, which Dispatch asks for only while its token enforcement is on
  wsTicket: () => Promise<string>
}

export const dispatchTimeoutMs = 10_000

// the file the Dispatch token is kept in, beside config.json: { "token": "..." }, mode 0600
export const dispatchTokenFileName = 'dispatch.json'

// reads the token through the guarded open oauth.json uses; a missing file is no token, and a file that cannot be used is no token too, logged once per reason
export const fileDispatchToken = (configDir: string, shown: string, log: (line: string) => void): DispatchToken => {
  let logged: string | null = null
  return async () => {
    const read = await readGuarded(join(configDir, dispatchTokenFileName), shown)
    let problem: string | null = null
    let token: string | null = null
    if ('problem' in read) problem = read.problem
    else if ('text' in read) {
      try {
        const value = JSON.parse(read.text) as unknown
        const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
        if (record === null || Object.keys(record).some((key) => key !== 'token') || typeof record.token !== 'string') problem = `${shown} must be { "token": "..." } and nothing else`
        else token = record.token.trim() === '' ? null : record.token.trim()
      } catch {
        problem = `${shown} is not valid JSON`
      }
    }
    if (problem !== null && problem !== logged) log(`dispatch: no token is sent: ${problem}`)
    logged = problem
    return token
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): string | null => typeof value === 'string' ? value : null
const whole = (value: unknown): number | null => Number.isSafeInteger(value) ? value as number : null

// a task as Dispatch sends it, or null when the answer is not a task
export const parseTask = (value: unknown): DispatchTask | null => {
  if (!isRecord(value)) return null
  const id = whole(value.id)
  const title = text(value.title)
  const status = value.status
  if (id === null || id < 1 || title === null || (status !== 'open' && status !== 'done' && status !== 'dismissed')) return null
  const ticket = isRecord(value.externalTicket) && typeof value.externalTicket.system === 'string'
    ? { system: value.externalTicket.system, key: text(value.externalTicket.key), url: text(value.externalTicket.url) }
    : null
  const readiness = isRecord(value.readiness) ? value.readiness : {}
  const blockers = Array.isArray(readiness.blockers)
    ? readiness.blockers.filter(isRecord).map((blocker) => ({ code: text(blocker.code) ?? 'unknown', taskId: whole(blocker.taskId), title: text(blocker.title), reason: text(blocker.reason) }))
    : []
  return {
    id,
    title,
    body: text(value.body) ?? '',
    status,
    project: text(value.project),
    kind: text(value.kind),
    parentId: whole(value.parentId),
    executionPolicy: text(value.executionPolicy),
    externalTicket: ticket,
    readiness: { ready: readiness.ready === true, blockers },
    updatedAt: text(value.updatedAt),
    ...(suggestedModels.includes(value.suggestedModel as SuggestedModel) ? { suggestedModel: value.suggestedModel as SuggestedModel } : {}),
    ...(whole(value.priority) === null ? {} : { priority: value.priority as number }),
    ...Array.isArray(value.checklist) ? { checklist: checklistOf(value.checklist) } : {},
  }
}

// the items that carry text, by their position when they have one, else in the order sent
const checklistOf = (items: unknown[]): DispatchCheckItem[] =>
  items.filter(isRecord).map((item, index) => ({ text: text(item.text), checked: item.checked === true, position: whole(item.position) ?? index }))
    .filter((item): item is { text: string, checked: boolean, position: number } => item.text !== null)
    .sort((a, b) => a.position - b.position)
    .map(({ text: line, checked }) => ({ text: line, checked }))

// the checklist, notes, claims, holder, and last release of a task as Dispatch sends it with its event log; what is not one is left out
export const parseDetail = (value: unknown): Omit<TaskDetail, 'task'> => {
  const record = isRecord(value) ? value : {}
  const items = Array.isArray(record.checklist) ? record.checklist.filter(isRecord) : []
  const checklist = items
    .map((item) => ({ id: whole(item.id), text: text(item.text), position: whole(item.position), checked: item.checked === true, checkedAt: text(item.checkedAt), checkedBy: text(item.checkedBy) }))
    .filter((item): item is typeof item & { id: number, text: string } => item.id !== null && item.text !== null)
    .map((item, index) => ({ ...item, order: item.position ?? index }))
    .sort((a, b) => a.order - b.order)
    .map(({ id, text: itemText, checked, checkedAt, checkedBy }) => ({ id, text: itemText, checked, checkedAt, checkedBy }))
  const events = Array.isArray(record.events) ? record.events.filter(isRecord) : []
  const notes = events
    .filter((event) => event.kind === 'note' && isRecord(event.detail) && typeof event.detail.text === 'string')
    .map((event) => {
      const detail = event.detail as Record<string, unknown>
      return { id: whole(event.id) ?? 0, text: detail.text as string, actor: text(detail.actor), at: text(event.createdAt) }
    })
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '') || b.id - a.id)
  const claims = events
    .filter((event) => event.kind === 'claimed' && isRecord(event.detail))
    .map((event) => {
      const detail = event.detail as Record<string, unknown>
      return { actor: text(detail.actor), session: text(detail.session) }
    })
  const holder = text(record.claimedBy) === null ? null : { actor: text(record.claimedBy), session: text(record.claimedSession) }
  const released = events.filter((event) => event.kind === 'released' && isRecord(event.detail)).at(-1)?.detail as Record<string, unknown> | undefined
  return { checklist, notes, claims, holder, releasedBy: text(released?.actor) }
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
// the failures that come before there is a connection to send anything over
const unsentCodes: readonly unknown[] = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']

export const createDispatchClient = ({ baseUrl, token, fetch, timeoutMs = dispatchTimeoutMs }: { baseUrl: string, token: DispatchToken, fetch: Fetch, timeoutMs?: number }): DispatchClient => {
  const base = baseUrl.replace(/\/+$/, '')
  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const bearer = await token()
    if (bearer !== null) headers.authorization = `Bearer ${bearer}`
    let answer: Awaited<ReturnType<Fetch>>
    let raw: string
    try {
      answer = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs) })
      raw = await answer.text()
    } catch (error) {
      const cause = (error as { cause?: unknown }).cause
      throw new DispatchError('unreachable', `Dispatch at ${base} cannot be reached: ${cause === undefined ? messageOf(error) : `${messageOf(error)} (${messageOf(cause)})`}`, null, !unsentCodes.includes((cause as { code?: unknown } | null | undefined)?.code))
    }
    let parsed: unknown = null
    try {
      parsed = raw === '' ? null : JSON.parse(raw)
    } catch {
      if (answer.ok) throw new DispatchError('answer', `Dispatch at ${base} answered ${method} ${path} with something that is not JSON`, answer.status)
    }
    if (!answer.ok) {
      const said = isRecord(parsed) && typeof parsed.error === 'string' ? parsed.error : `status ${answer.status}`
      const holder = isRecord(parsed) && typeof parsed.claimedBy === 'string' ? `; held by ${parsed.claimedBy}` : ''
      const hint = answer.status === 401 ? `; put a Dispatch token in ${dispatchTokenFileName} beside config.json` : ''
      throw new DispatchError('status', `Dispatch refused ${method} ${path} (${answer.status}): ${said}${holder}${hint}`, answer.status)
    }
    return parsed
  }
  const taskOf = (value: unknown, what: string): DispatchTask => {
    const task = parseTask(value)
    if (task === null) throw new DispatchError('answer', `Dispatch at ${base} answered ${what} with something that is not a task`)
    return task
  }
  const listProject = async (project: string): Promise<DispatchTask[]> => {
    const answer = await call('GET', `/api/tasks?status=all&project=${encodeURIComponent(project)}`)
    if (!Array.isArray(answer)) throw new DispatchError('answer', `Dispatch at ${base} answered the task list with something that is not a list`)
    // Dispatch filters by project already; a task of another project is never taken as this one's
    return answer.map((item) => taskOf(item, 'the task list')).filter((task) => task.project === project)
  }
  const getTask = async (id: number): Promise<DispatchTask | null> => {
    try {
      return taskOf(await call('GET', `/api/tasks/${id}`), `task ${id}`)
    } catch (error) {
      if (error instanceof DispatchError && error.status === 404) return null
      throw error
    }
  }
  const readTask = async (id: number): Promise<TaskDetail | null> => {
    let answer: unknown
    try {
      answer = await call('GET', `/api/tasks/${id}`)
    } catch (error) {
      if (error instanceof DispatchError && error.status === 404) return null
      throw error
    }
    return { task: taskOf(answer, `task ${id}`), ...parseDetail(answer) }
  }
  const checkItem = async (id: number, itemId: number, checked: boolean, actor: string): Promise<void> => {
    await call('PATCH', `/api/tasks/${id}/checklist/${itemId}`, { checked, actor })
  }
  const createTask = async (task: NewTask): Promise<DispatchTask> => taskOf(await call('POST', '/api/tasks', {
    title: task.title,
    ...(task.body === undefined ? {} : { body: task.body }),
    project: task.project,
    ...(task.client === undefined ? {} : { client: task.client }),
    ...(task.externalTicket === undefined ? {} : { externalTicket: task.externalTicket }),
    actor: task.actor,
    origin: 'api',
  }), 'the new task')
  const addNote = async (id: number, note: string, actor: string): Promise<void> => {
    await call('POST', `/api/tasks/${id}/notes`, { text: note, actor })
  }
  const claim = async (id: number, { actor, model, session }: { actor: string, model?: string, session?: string }): Promise<DispatchTask> =>
    taskOf(await call('POST', `/api/tasks/${id}/claim`, { actor, ...(model === undefined ? {} : { model }), ...(session === undefined ? {} : { session }) }), `the claim of task ${id}`)
  const release = async (id: number, actor: string): Promise<DispatchTask> => taskOf(await call('POST', `/api/tasks/${id}/release`, { actor, expectedActor: actor }), `the release of task ${id}`)
  const close = async (id: number, actor: string, note?: string): Promise<DispatchTask> => {
    if (note !== undefined && note.trim() !== '') await addNote(id, note, actor)
    return taskOf(await call('PATCH', `/api/tasks/${id}`, { status: 'done', actor }), `the close of task ${id}`)
  }
  const wsTicket = async (): Promise<string> => {
    const answer = await call('POST', '/api/auth/ws-ticket', {})
    if (!isRecord(answer) || typeof answer.ticket !== 'string') throw new DispatchError('answer', `Dispatch at ${base} answered the websocket ticket with something that is not one`)
    return answer.ticket
  }
  return { baseUrl: base, listProject, getTask, readTask, checkItem, createTask, addNote, claim, release, close, wsTicket }
}

// the part of a WebSocket the follower uses; Node's global WebSocket fits it
export type SocketLike = {
  addEventListener: (type: 'open' | 'message' | 'close' | 'error', listener: (event: { data?: unknown }) => void) => void
  close: () => void
}
export type SocketFactory = (url: string) => SocketLike

// what a websocket message says about tasks: the ids changed, or null for "any task may have changed" (a message without ids); undefined for a message about something else
export const tasksChanged = (data: unknown): number[] | null | undefined => {
  if (typeof data !== 'string') return undefined
  let message: unknown
  try {
    message = JSON.parse(data)
  } catch {
    return undefined
  }
  if (!isRecord(message) || message.type !== 'tasks') return undefined
  if (!Array.isArray(message.ids)) return null
  const ids = message.ids.filter((id): id is number => Number.isSafeInteger(id))
  return ids.length === 0 ? null : ids
}

export const followRetryMs = { first: 2_000, max: 60_000 } as const

export type Follower = { stop: () => void }

// follows Dispatch's websocket (/ws): every tasks message is handed on, and a closed socket is opened again after a wait that doubles up to a minute, and starts over once one stays open. A ticket is asked for first only when a token is set, since only then does Dispatch check one
export const followDispatch = ({ client, token, socket, timers, onTasks, log }: { client: DispatchClient, token: DispatchToken, socket: SocketFactory, timers: Timers, onTasks: (ids: number[] | null) => void, log: (line: string) => void }): Follower => {
  let stopped = false
  let current: SocketLike | null = null
  let timer: unknown = null
  let wait: number = followRetryMs.first
  let lastProblem: string | null = null
  const wsUrl = (): string => `${client.baseUrl.replace(/^http/, 'ws')}/ws`
  const retry = (problem: string): void => {
    if (stopped) return
    if (problem !== lastProblem) log(`dispatch: the websocket is closed (${problem}); trying again`)
    lastProblem = problem
    timer = timers.set(() => {
      timer = null
      void open()
    }, wait)
    wait = Math.min(wait * 2, followRetryMs.max)
  }
  const open = async (): Promise<void> => {
    if (stopped) return
    let url = wsUrl()
    try {
      if (await token() !== null) url = `${url}?ticket=${encodeURIComponent(await client.wsTicket())}`
    } catch (error) {
      return retry(messageOf(error))
    }
    if (stopped) return
    let opened: SocketLike
    try {
      opened = socket(url)
    } catch (error) {
      return retry(messageOf(error))
    }
    current = opened
    let closed = false
    opened.addEventListener('open', () => {
      wait = followRetryMs.first
      if (lastProblem !== null) log('dispatch: the websocket is open again')
      lastProblem = null
      // what changed while it was closed is not known, so everything is read again
      onTasks(null)
    })
    opened.addEventListener('message', (event) => {
      const ids = tasksChanged(event.data)
      if (ids !== undefined) onTasks(ids)
    })
    const ended = (): void => {
      if (closed) return
      closed = true
      if (current === opened) current = null
      retry('it closed')
    }
    opened.addEventListener('close', ended)
    opened.addEventListener('error', ended)
  }
  void open()
  return {
    stop: () => {
      stopped = true
      if (timer !== null) timers.clear(timer)
      timer = null
      current?.close()
      current = null
    },
  }
}
