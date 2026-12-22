// src/buildroutes.ts
// the routes of builds of work items (section 13 of DESIGN.md, Builds), registered in src/server.ts by their ids in the route table: a start, an item's builds, the answer to a build's question, and a stop
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Actor, Handler } from './api.ts'
import { BuildRefused } from './builds.ts'
import type { Builds } from './builds.ts'
import { WorkError } from './work.ts'

export type BuildRouteId = 'workStart' | 'workBuilds' | 'buildAnswer' | 'buildStop'

export type BuildRouteDeps = {
  // the runner over the open work store, or null when the store could not be opened
  builds: () => Builds | null
  readJson: (req: IncomingMessage) => Promise<unknown>
  // a write that takes no body still refuses one that is not JSON
  noBody: (req: IncomingMessage) => Promise<void>
  json: (res: ServerResponse, status: number, body: unknown) => void
  actorName: (actor: Actor) => string
}

const closedStore = { error: "the work store is not open; the server's log says why" }

export const buildHandlers = ({ builds, readJson, noBody, json, actorName }: BuildRouteDeps): Record<BuildRouteId, Handler> => {
  const answered = async (res: ServerResponse, status: number, run: (runner: Builds) => unknown): Promise<void> => {
    const runner = builds()
    if (runner === null) return json(res, 503, closedStore)
    try {
      json(res, status, await run(runner))
    } catch (error) {
      if (error instanceof BuildRefused || error instanceof WorkError) return json(res, error.status, { error: error.message })
      throw error
    }
  }
  const idOf = (raw: string | undefined): number => {
    if (raw === undefined || !/^\d{1,9}$/.test(raw) || Number(raw) < 1) throw new BuildRefused(400, `${raw} is not an id`)
    return Number(raw)
  }
  return {
    workStart: async (req, res, _url, match, { actor }) => {
      const body = await readJson(req)
      await answered(res, 201, (runner) => runner.start(idOf(match[1]), body, actorName(actor)))
    },
    workBuilds: (_req, res, _url, match) => answered(res, 200, (runner) => ({ builds: runner.list(idOf(match[1])) })),
    buildAnswer: async (req, res, _url, match, { actor }) => {
      const body = await readJson(req)
      await answered(res, 200, (runner) => runner.answer(idOf(match[1]), body, actorName(actor)))
    },
    buildStop: async (req, res, _url, match, { actor }) => {
      await noBody(req)
      await answered(res, 200, (runner) => runner.stop(idOf(match[1]), actorName(actor)))
    },
  }
}
