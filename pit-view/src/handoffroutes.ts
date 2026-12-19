// src/handoffroutes.ts
// the handoffs' routes (section 14 of DESIGN.md, Handoffs), registered in src/server.ts by their ids in the route table: a PR's handoffs with what Write handoff would do, Write handoff itself, and one handoff rendered like a report, with whether it was written at an older head than the PR's now
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Actor, Handler } from './api.ts'
import { assemblePack, handoffView } from './handoffs.ts'
import type { HandoffStore, PackDeps } from './handoffs.ts'
import { chooseWrite, WriteBusyError, WriteRefusedError } from './handoffwrite.ts'
import type { Writer } from './handoffwrite.ts'
import { actorName } from './intakeroutes.ts'
import { renderMarkdown } from './markdown.ts'
import type { SessionView } from './sessions.ts'

export type HandoffRouteId = 'handoffList' | 'handoffWrite' | 'handoff'

export type HandoffRouteDeps = {
  // the store over the open work store, or null when it could not be opened
  store: () => HandoffStore | null
  writer: Writer
  // whether a launcher run for the PR is already starting, queued, or running, so Write handoff waits rather than running alongside it
  runBusy: (repo: string, number: number) => boolean
  repo: () => string
  // the PR's head as the cache holds it now, or null when the cache does not hold the PR
  prHead: (number: number) => string | null
  // the repository's sessions, scanned first when the last scan is stale; throws when the work store is not open
  sessions: () => Promise<readonly SessionView[]>
  // what the pack is assembled from, besides the store's own links
  pack: Omit<PackDeps, 'workItemOf' | 'db'> & { db: () => PackDeps['db'] | null }
  // what the fork needs from the config in effect
  fork: () => { claudeModel: string, codexModel?: string }
  // whether a session's directory is still there, so a fork can find it (sessionPresent in src/handoffwrite.ts)
  present: (session: SessionView) => boolean
  nowMs: () => number
  readJson: (req: IncomingMessage) => Promise<unknown>
  json: (res: ServerResponse, status: number, body: unknown) => void
}

export class HandoffError extends Error {
  status: number
  constructor (status: number, message: string) {
    super(message)
    this.status = status
  }
}

const positive = (raw: string, what: string): number => {
  if (!/^[1-9]\d{0,8}$/.test(raw)) throw new HandoffError(400, `the ${what} must be a positive integer`)
  return Number(raw)
}

// what Write handoff would do for the PR now, in the drawer's words
export type WriteOffer = { mode: 'fork' | 'busy' | 'generated', text: string, sessionKey: string | null }

const placeOf = (session: SessionView): string => session.entrypoint === 'claude-desktop' ? 'the desktop app' : session.origin === 'pitview' ? 'a Pit View run' : session.provider === 'codex' ? 'Codex' : 'a terminal'

export const offerOf = (sessions: readonly SessionView[], number: number, nowMs: number, present?: (session: SessionView) => boolean): WriteOffer => {
  const choice = chooseWrite(sessions, number, nowMs, present)
  if (choice.mode === 'generated') return { mode: 'generated', text: `Assembles a generated pack, since ${choice.why}.`, sessionKey: null }
  const { session } = choice
  const started = session.firstAt === null ? '' : `, started ${session.firstAt.slice(0, 10)}`
  const named = `${session.title === null ? session.key : `"${session.title}"`} (${placeOf(session)}${started})`
  if (choice.mode === 'busy') return { mode: 'busy', text: `Waits: ${named} wrote in the last 2 minutes, so it is not forked mid-turn.`, sessionKey: session.key }
  return { mode: 'fork', text: `Forks ${named} once and asks it only for the document.`, sessionKey: session.key }
}

export const handoffHandlers = (deps: HandoffRouteDeps): Record<HandoffRouteId, Handler> => {
  const { json } = deps
  const guarded = (run: (store: HandoffStore, req: IncomingMessage, res: ServerResponse, match: RegExpExecArray, actor: Actor) => Promise<void> | void): Handler => async (req, res, _url, match, { actor }) => {
    const store = deps.store()
    if (store === null) return json(res, 503, { error: "the work store is not open; the server's log says why" })
    try {
      await run(store, req, res, match, actor)
    } catch (error) {
      if (error instanceof HandoffError) return json(res, error.status, { error: error.message })
      throw error
    }
  }

  // the sessions, or none with the reason when they cannot be read, so the list still answers
  const sessionsOrNone = async (): Promise<{ sessions: readonly SessionView[], problem: string | null }> => {
    try {
      return { sessions: await deps.sessions(), problem: null }
    } catch (error) {
      return { sessions: [], problem: error instanceof Error ? error.message : String(error) }
    }
  }

  const generate = async (store: HandoffStore, repo: string, number: number, why: string, actor: string) => {
    const db = deps.pack.db()
    if (db === null) throw new HandoffError(503, "the work store is not open; the server's log says why")
    let assembled
    try {
      assembled = await assemblePack({ ...deps.pack, db, workItemOf: store.workItemOf }, repo, number, why)
    } catch (error) {
      throw new HandoffError(502, `the pack could not be assembled: ${error instanceof Error ? error.message : String(error)}`)
    }
    return store.add({ repo, number, headSha: assembled.headSha, sessionKey: null, kind: 'generated', body: assembled.markdown, command: 'generate', actor })
  }

  return {
    handoffList: guarded(async (store, _req, res, match) => {
      const number = positive(match[1] ?? '', 'PR number')
      const repo = deps.repo()
      const head = deps.prHead(number)
      const { sessions, problem } = await sessionsOrNone()
      const write = deps.writer.state(repo, number)
      const busy = write?.state !== 'writing' && deps.runBusy(repo, number)
      json(res, 200, {
        number,
        head,
        handoffs: store.list(repo, number).map((record) => handoffView(record, head)),
        write,
        offer: busy ? { mode: 'busy', text: `Waits: a run for #${number} is already in flight.`, sessionKey: null } : offerOf(sessions, number, deps.nowMs(), deps.present),
        sessionsProblem: problem,
      })
    }),
    // body: {} to do what the offer says, or { "generated": true } for a generated pack whatever sessions there are
    handoffWrite: guarded(async (store, req, res, match, actor) => {
      const number = positive(match[1] ?? '', 'PR number')
      const body = await deps.readJson(req)
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HandoffError(400, 'send {} or { "generated": true }')
      const fields = body as Record<string, unknown>
      const extra = Object.keys(fields).find((key) => key !== 'generated')
      if (extra !== undefined) throw new HandoffError(400, `${extra} is not a field of a handoff request`)
      if ('generated' in fields && typeof fields.generated !== 'boolean') throw new HandoffError(400, 'generated must be true or false')
      const who = actorName(actor)
      const repo = deps.repo()
      if (fields.generated === true) {
        const record = await generate(store, repo, number, 'asked for by hand', who)
        return json(res, 201, { mode: 'generated', handoff: handoffView(record, deps.prHead(number)) })
      }
      if (deps.writer.state(repo, number)?.state === 'writing') throw new HandoffError(409, `a handoff for #${number} is already being written`)
      if (deps.runBusy(repo, number)) throw new HandoffError(409, `a run for #${number} is already in flight`)
      const { sessions } = await sessionsOrNone()
      // a run or another handoff write may have started while the sessions were scanned
      if (deps.writer.state(repo, number)?.state === 'writing') throw new HandoffError(409, `a handoff for #${number} is already being written`)
      if (deps.runBusy(repo, number)) throw new HandoffError(409, `a run for #${number} is already in flight`)
      const choice = chooseWrite(sessions, number, deps.nowMs(), deps.present)
      if (choice.mode === 'busy') throw new HandoffError(409, `${choice.session.key} wrote to its file in the last 2 minutes; Write handoff forks it once it settles`)
      if (choice.mode === 'generated') {
        const record = await generate(store, repo, number, choice.why, who)
        return json(res, 201, { mode: 'generated', handoff: handoffView(record, deps.prHead(number)) })
      }
      const config = deps.fork()
      try {
        const started = await deps.writer.fork({ repo, number, headSha: deps.prHead(number), session: choice.session, ...config })
        json(res, 202, { mode: 'fork', ...started })
      } catch (error) {
        if (error instanceof WriteBusyError) throw new HandoffError(409, error.message)
        // the session's directory went away since it was chosen: a pack, as when it was gone before
        if (error instanceof WriteRefusedError) {
          const record = await generate(store, repo, number, 'the directory the linked session ran in is gone', who)
          return json(res, 201, { mode: 'generated', handoff: handoffView(record, deps.prHead(number)) })
        }
        throw new HandoffError(500, `the fork could not start: ${error instanceof Error ? error.message : String(error)}`)
      }
    }),
    handoff: guarded(async (store, _req, res, match) => {
      const id = positive(match[1] ?? '', 'handoff id')
      const read = await store.read(id)
      if (read === null || read.record.repo !== deps.repo()) throw new HandoffError(404, 'no such handoff')
      const view = handoffView(read.record, deps.prHead(read.record.prNumber))
      if ('problem' in read) throw new HandoffError(410, read.problem)
      json(res, 200, { ...view, modifiedAt: read.record.createdAt, html: renderMarkdown(read.text), raw: read.text })
    }),
  }
}
