// src/intakeroutes.ts
// the intake's routes (section 16 of DESIGN.md), registered in src/server.ts by their ids in the route table: a batch in, the batches, the register and one line's change, and the ticket snapshot. Every answer is JSON, so the text a batch carried goes back out as data
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Actor, Handler } from './api.ts'
import { IntakeError, sourceKinds } from './intake.ts'
import type { Intake, RegisterFilter } from './intake.ts'

export type IntakeRouteId = 'intakePost' | 'intakeList' | 'register' | 'registerPatch' | 'tickets'

export type IntakeRouteDeps = {
  // the intake over the open work store, or null when the store could not be opened
  intake: () => Intake | null
  readJson: (req: IncomingMessage) => Promise<unknown>
  json: (res: ServerResponse, status: number, body: unknown) => void
  // called after a batch that changed something is stored: the Inbox attaches its lines by ticket key
  afterImport?: () => void
}

// the name a write is recorded under: the token's, or page for the page's own request
export const actorName = (actor: Actor): string => actor.kind === 'token' ? actor.name : 'page'

// the same range a batch's number takes: any positive safe integer (at most 16 digits)
const lineNumber = (raw: string): number => {
  if (!/^[1-9]\d{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new IntakeError('the line number must be a positive integer')
  return Number(raw)
}

const limitOf = (url: URL): number => {
  const raw = url.searchParams.get('limit')
  if (raw === null) return 50
  if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > 500) throw new IntakeError('limit must be a whole number from 1 to 500')
  return Number(raw)
}

const filterOf = (url: URL): RegisterFilter => {
  const filter: RegisterFilter = {}
  const source = url.searchParams.get('source')
  if (source !== null) {
    if (!(sourceKinds as readonly string[]).includes(source)) throw new IntakeError(`source must be one of ${sourceKinds.join(', ')}`)
    filter.source = source
  }
  const status = url.searchParams.get('status')
  if (status !== null) filter.status = status
  const dismissed = url.searchParams.get('dismissed')
  if (dismissed !== null) {
    if (dismissed !== 'true' && dismissed !== 'false') throw new IntakeError('dismissed must be true or false')
    filter.dismissed = dismissed === 'true'
  }
  return filter
}

export const intakeHandlers = ({ intake, readJson, json, afterImport }: IntakeRouteDeps): Record<IntakeRouteId, Handler> => {
  // the intake, or the answer that the work store is not open; an IntakeError is answered with its own status and message
  const withIntake = (run: (store: Intake, req: IncomingMessage, res: ServerResponse, url: URL, match: RegExpExecArray, actor: Actor) => Promise<void> | void): Handler => async (req, res, url, match, { actor }) => {
    const store = intake()
    if (store === null) return json(res, 503, { error: "the work store is not open; the server's log says why" })
    try {
      await run(store, req, res, url, match, actor)
    } catch (error) {
      if (!(error instanceof IntakeError)) throw error
      json(res, error.status, { error: error.message })
    }
  }
  return {
    intakePost: withIntake(async (store, req, res, _url, _match, actor) => {
      const body = await readJson(req)
      const result = store.importBatch(body, actorName(actor))
      if (!result.repeat) afterImport?.()
      json(res, result.repeat ? 200 : 201, result)
    }),
    intakeList: withIntake((store, _req, res, url) => json(res, 200, { batches: store.listBatches(limitOf(url)) })),
    register: withIntake((store, _req, res, url) => json(res, 200, store.register(filterOf(url)))),
    registerPatch: withIntake(async (store, req, res, _url, match, actor) => {
      const number = lineNumber(match[1] ?? '')
      const body = await readJson(req)
      json(res, 200, store.patchLine(number, body, actorName(actor)))
    }),
    tickets: withIntake((store, _req, res) => json(res, 200, { tickets: store.tickets() })),
  }
}
