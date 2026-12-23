// src/researchroutes.ts
// the research run's routes (section 16 of DESIGN.md, Research on register lines), registered in src/server.ts by their ids in the route table: what the schedule and the runs are, the lines a run researches and in what order, and a run started now from the Inbox. A run writes nothing to GitHub; what it finds reaches the register as a research batch once it ends
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Actor, Handler } from './api.ts'
import { ResearchRefused } from './research.ts'
import type { Research } from './research.ts'

export type ResearchRouteId = 'research' | 'researchLines' | 'researchStart'

export type ResearchRouteDeps = {
  // the runner over the open work store, or null when the store could not be opened
  research: () => Research | null
  // a write that takes no body still refuses one that is not JSON
  noBody: (req: IncomingMessage) => Promise<void>
  json: (res: ServerResponse, status: number, body: unknown) => void
  actorName: (actor: Actor) => string
}

const closedStore = { error: "the work store is not open; the server's log says why" }

export const researchHandlers = ({ research, noBody, json, actorName }: ResearchRouteDeps): Record<ResearchRouteId, Handler> => ({
  research: (_req, res) => {
    const runner = research()
    if (runner === null) return json(res, 503, closedStore)
    json(res, 200, runner.view())
  },
  researchLines: (_req, res) => {
    const runner = research()
    if (runner === null) return json(res, 503, closedStore)
    json(res, 200, runner.queue())
  },
  researchStart: async (req, res, _url, _match, { actor }) => {
    await noBody(req)
    const runner = research()
    if (runner === null) return json(res, 503, closedStore)
    try {
      json(res, 201, await runner.start('manual', actorName(actor)))
    } catch (error) {
      if (!(error instanceof ResearchRefused)) throw error
      json(res, error.status, { error: error.message })
    }
  },
})
