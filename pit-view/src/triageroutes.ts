// src/triageroutes.ts
// the Inbox's routes (section 16 of DESIGN.md, The Inbox and promotion), registered in src/server.ts by their ids in the route table: the Inbox's lines, Promote, and Merge. Attach is the work item link route and Dismiss the register's own PATCH, so neither is here
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Actor, Handler } from './api.ts'
import { IntakeError } from './intake.ts'
import type { Triage } from './triage.ts'
import { WorkError } from './work.ts'

export type TriageRouteId = 'inbox' | 'registerPromote' | 'registerMerge'

export type TriageRouteDeps = {
  // the Inbox over the open work store, or null when the store could not be opened
  triage: () => Triage | null
  readJson: (req: IncomingMessage) => Promise<unknown>
  json: (res: ServerResponse, status: number, body: unknown) => void
  // the name a write is recorded under: pit-view for the page, as every work item write is, or the token's name
  actorName: (actor: Actor) => string
}

const lineNumber = (raw: string): number => {
  if (!/^[1-9]\d{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new IntakeError('the line number must be a positive integer')
  return Number(raw)
}

export const triageHandlers = ({ triage, readJson, json, actorName }: TriageRouteDeps): Record<TriageRouteId, Handler> => {
  const withTriage = (run: (inbox: Triage, req: IncomingMessage, res: ServerResponse, match: RegExpExecArray, actor: Actor) => Promise<void> | void): Handler => async (req, res, _url, match, { actor }) => {
    const store = triage()
    if (store === null) return json(res, 503, { error: "the work store is not open; the server's log says why" })
    try {
      await run(store, req, res, match, actor)
    } catch (error) {
      if (error instanceof IntakeError || error instanceof WorkError) return json(res, error.status, { error: error.message })
      throw error
    }
  }
  return {
    inbox: withTriage((store, _req, res) => json(res, 200, store.inbox())),
    registerPromote: withTriage(async (store, req, res, match, actor) => {
      const number = lineNumber(match[1] ?? '')
      const body = await readJson(req)
      const result = await store.promote(number, body, actorName(actor))
      json(res, result.created ? 201 : 200, result)
    }),
    registerMerge: withTriage(async (store, req, res, match, actor) => {
      const number = lineNumber(match[1] ?? '')
      const body = await readJson(req)
      json(res, 200, store.merge(number, body, actorName(actor)))
    }),
  }
}
