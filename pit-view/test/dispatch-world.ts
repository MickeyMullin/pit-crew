// test/dispatch-world.ts
// an invented Dispatch held in memory: the HTTP API work items call, answered through a fake fetch, and a websocket a test drives by hand. Every project, task, and key here is made up
import type { Fetch, SocketFactory, SocketLike } from '../src/dispatch.ts'

export const fakeDispatchUrl = 'http://dispatch.example.test:4200'
export const fakeProject = 'Invented Client'

export type FakeTask = {
  id: number
  title: string
  body: string
  status: 'open' | 'done' | 'dismissed'
  project: string | null
  kind: string
  parentId: number | null
  executionPolicy: string
  externalTicket: { system: string, key: string | null, url: string | null } | null
  readiness: { ready: boolean, blockers: { code: string, taskId: number | null, title: string | null, state: string | null, reason: string | null }[] }
  claimedBy: string | null
  // what the holder said of itself, and the size of model Dispatch suggests
  claimedModel?: string | null
  claimedSession?: string | null
  suggestedModel?: 'small' | 'medium' | 'large' | 'epic' | null
  // its place in Dispatch's ranking, the lowest first
  priority?: number
  updatedAt: string
  // every claim made, as Dispatch's log keeps them
  claims: { actor: string, session: string | null }[]
  // who made each release that ended a claim, as Dispatch's log keeps them
  releases: string[]
  notes: { text: string, actor: string, at?: string }[]
  checklist: { id: number, text: string, position: number, checked: boolean, checkedAt: string | null, checkedBy: string | null }[]
  actor?: string
}

export type FakeCall = { method: string, path: string, body: unknown, authorization: string | null }

// one call kept from being answered: arrived once it is there, and answered once let go
export type HeldCall = { arrived: () => boolean, letGo: () => void }

export type FakeDispatch = {
  tasks: Map<number, FakeTask>
  calls: FakeCall[]
  fetch: Fetch
  // true: every call fails as a refused connection does
  down: boolean
  // the addresses, other than its own, where nothing answers any more
  gone: Set<string>
  // set to answer every call with this status and error
  failWith: { status: number, error: string } | null
  // set to have the next claim made and its answer lost: 'down' drops the connection and leaves Dispatch down, and a status answers with that status and nothing of the task. 'late' times out with the claim not made yet, and landClaim makes it; 'refused' never connects
  loseClaim: 'down' | 'late' | 'refused' | number | null
  landClaim: () => void
  // true: every note is answered with a server error
  failNotes: boolean
  // set to have the next release time out without being made yet; landRelease makes it
  loseRelease: boolean
  landRelease: () => void
  // holds the next read of one task, claim, or release: a read has its answer already, and a claim or a release is made only once let go
  hold: (kind: 'read' | 'claim' | 'release') => HeldCall
  add: (patch: Partial<FakeTask> & { title: string }) => FakeTask
}

export const fakeDispatch = (): FakeDispatch => {
  const tasks = new Map<number, FakeTask>()
  const calls: FakeCall[] = []
  let nextId = 1001
  const refused = (): Error => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4200'), { code: 'ECONNREFUSED' }) })
  const timedOut = (): Error => new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  const holds = new Map<string, { arrived: boolean, gate: Promise<void> }>()
  const passHold = async (kind: string): Promise<void> => {
    const held = holds.get(kind)
    if (held === undefined) return
    holds.delete(kind)
    held.arrived = true
    await held.gate
  }
  const world: FakeDispatch = {
    tasks,
    calls,
    down: false,
    gone: new Set(),
    failWith: null,
    loseClaim: null,
    landClaim: () => {
      throw new Error('no claim is on its way')
    },
    failNotes: false,
    loseRelease: false,
    landRelease: () => {
      throw new Error('no release is on its way')
    },
    hold: (kind) => {
      let letGo: () => void = () => {}
      const held = { arrived: false, gate: new Promise<void>((resolve) => {
        letGo = resolve
      }) }
      holds.set(kind, held)
      return { arrived: () => held.arrived, letGo }
    },
    add: (patch) => {
      const task: FakeTask = {
        id: nextId++,
        body: '',
        status: 'open',
        project: fakeProject,
        kind: 'work',
        parentId: null,
        executionPolicy: 'automatic',
        externalTicket: null,
        readiness: { ready: true, blockers: [] },
        claimedBy: null,
        updatedAt: '2026-10-26T12:00:00.000Z',
        claims: [],
        releases: [],
        notes: [],
        checklist: [],
        ...patch,
      }
      tasks.set(task.id, task)
      return task
    },
    fetch: async (url, init) => {
      const parsed = new URL(url)
      const body = init.body === undefined ? undefined : JSON.parse(init.body) as Record<string, unknown>
      calls.push({ method: init.method, path: `${parsed.pathname}${parsed.search}`, body, authorization: init.headers.authorization ?? null })
      if (world.down || world.gone.has(`${parsed.protocol}//${parsed.host}`)) throw refused()
      const answer = (status: number, value: unknown): ReturnType<Fetch> => {
        const sent = JSON.stringify(value)
        return Promise.resolve({ status, ok: status >= 200 && status < 300, text: () => Promise.resolve(sent) })
      }
      if (world.failWith !== null) return answer(world.failWith.status, { error: world.failWith.error })
      if (`${parsed.protocol}//${parsed.host}` !== fakeDispatchUrl) return answer(404, { error: 'Not found' })
      const path = parsed.pathname
      const view = ({ notes: _notes, claims: _claims, releases: _releases, actor: _actor, ...task }: FakeTask): Omit<FakeTask, 'notes' | 'claims' | 'releases' | 'actor'> => task
      // the event log Dispatch sends with one task: a created event, the claims, the releases, then each note in the order written
      const events = (task: FakeTask): unknown[] => [
        { id: task.id * 100, taskId: task.id, kind: 'created', detail: { origin: 'api' }, createdAt: '2026-10-20T09:00:00.000Z' },
        ...task.claims.map((claim, index) => ({ id: task.id * 100 + 50 + index, taskId: task.id, kind: 'claimed', detail: { actor: claim.actor, ...(claim.session === null ? {} : { session: claim.session }) }, createdAt: '2026-10-26T12:00:00.000Z' })),
        ...task.releases.map((actor, index) => ({ id: task.id * 100 + 70 + index, taskId: task.id, kind: 'released', detail: { actor }, createdAt: '2026-10-26T12:00:00.000Z' })),
        ...task.notes.map((note, index) => ({ id: task.id * 100 + index + 1, taskId: task.id, kind: 'note', detail: { text: note.text, actor: note.actor }, createdAt: note.at ?? '2026-10-26T12:00:00.000Z' })),
      ]
      const checklistPath = /^\/api\/tasks\/(\d+)\/checklist\/(\d+)$/.exec(parsed.pathname)
      if (checklistPath !== null && init.method === 'PATCH') {
        const task = tasks.get(Number(checklistPath[1]))
        const item = task?.checklist.find((entry) => entry.id === Number(checklistPath[2]))
        if (task === undefined || item === undefined) return answer(404, { error: 'Checklist item not found' })
        item.checked = body?.checked === true
        item.checkedAt = item.checked ? '2026-10-26T12:30:00.000Z' : null
        item.checkedBy = item.checked ? String(body?.actor) : null
        return answer(200, item)
      }
      if (init.method === 'GET' && path === '/api/tasks') {
        const status = parsed.searchParams.get('status') ?? 'open'
        const project = parsed.searchParams.get('project')
        return answer(200, [...tasks.values()].filter((task) => (status === 'all' || task.status === status) && (project === null || task.project === project)).map(view))
      }
      const one = /^\/api\/tasks\/(\d+)(\/[a-z]+)?$/.exec(path)
      if (path === '/api/tasks' && init.method === 'POST') {
        const made = world.add({ title: String(body?.title), body: String(body?.body ?? ''), project: (body?.project as string | undefined) ?? null, externalTicket: body?.externalTicket === undefined ? null : { url: null, ...body.externalTicket as { system: string, key: string } }, actor: String(body?.actor) })
        return answer(201, view(made))
      }
      if (path === '/api/auth/ws-ticket' && init.method === 'POST') return answer(201, { ticket: 'invented-ticket', expiresAt: '2026-10-26T12:00:30.000Z' })
      if (one === null) return answer(404, { error: 'Not found' })
      const task = tasks.get(Number(one[1]))
      if (task === undefined) return answer(404, { error: 'Task not found' })
      const action = one[2] ?? ''
      if (init.method === 'GET' && action === '') {
        const read = answer(200, { ...view(task), events: events(task) })
        await passHold('read')
        return read
      }
      if (init.method === 'POST' && action === '/notes') {
        if (world.failNotes) return answer(503, { error: 'Invented trouble' })
        task.notes.push({ text: String(body?.text), actor: String(body?.actor) })
        return answer(201, [])
      }
      if (init.method === 'POST' && action === '/claim') {
        await passHold('claim')
        // the holder may claim again, which replaces its model and session
        if (task.claimedBy !== null && task.claimedBy !== body?.actor) return answer(409, { error: 'Task already claimed', claimedBy: task.claimedBy, claimedAt: null, claimedModel: null, claimedSession: null })
        const make = (): void => {
          if (task.claimedBy !== null && task.claimedBy !== body?.actor) return
          task.claimedBy = String(body?.actor)
          task.claimedModel = (body?.model as string | undefined) ?? null
          task.claimedSession = (body?.session as string | undefined) ?? null
          task.claims.push({ actor: task.claimedBy, session: task.claimedSession })
        }
        const lost = world.loseClaim
        world.loseClaim = null
        if (lost === 'refused') throw refused()
        if (lost === 'late') {
          world.landClaim = make
          throw timedOut()
        }
        make()
        if (lost === 'down') {
          world.down = true
          throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })
        }
        if (lost !== null) return answer(lost, { error: 'Invented trouble' })
        return answer(200, view(task))
      }
      if (init.method === 'POST' && action === '/release') {
        await passHold('release')
        const heldByOther = (): boolean => body?.expectedActor !== undefined && task.claimedBy !== null && task.claimedBy !== body.expectedActor
        if (heldByOther()) return answer(409, { error: 'Task is held by someone else', claimedBy: task.claimedBy })
        const free = (): void => {
          if (task.claimedBy === null || heldByOther()) return
          Object.assign(task, { claimedBy: null, claimedModel: null, claimedSession: null })
          task.releases.push(String(body?.actor))
        }
        if (world.loseRelease) {
          world.loseRelease = false
          world.landRelease = free
          throw timedOut()
        }
        free()
        return answer(200, view(task))
      }
      if (init.method === 'PATCH' && action === '') {
        if (body?.status === 'done' || body?.status === 'open' || body?.status === 'dismissed') task.status = body.status
        return answer(200, view(task))
      }
      return answer(404, { error: 'Not found' })
    },
  }
  return world
}

// sockets a test opens, sends to, and closes by hand
export type FakeSocket = SocketLike & { url: string, closed: boolean, emit: (type: 'open' | 'message' | 'close' | 'error', data?: unknown) => void }

export const fakeSockets = (): { factory: SocketFactory, opened: FakeSocket[] } => {
  const opened: FakeSocket[] = []
  const factory: SocketFactory = (url) => {
    const listeners = new Map<string, ((event: { data?: unknown }) => void)[]>()
    const socket: FakeSocket = {
      url,
      closed: false,
      addEventListener: (type, listener) => listeners.set(type, [...listeners.get(type) ?? [], listener]),
      close: () => {
        socket.closed = true
      },
      emit: (type, data) => {
        for (const listener of listeners.get(type) ?? []) listener({ data })
      },
    }
    opened.push(socket)
    return socket
  }
  return { factory, opened }
}
