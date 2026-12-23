// src/queueroutes.ts
// the work queue's routes (section 20 of DESIGN.md), registered in src/server.ts by their ids in the route table: what it would start and what it leaves alone, its log, its switch with how long it stays on, and Run queue
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Handler } from './api.ts'
import { QueueRefused, queueSpans } from './queue.ts'
import type { Queue, QueueSpan, QueueView } from './queue.ts'
import type { QueueLogEntry } from './queuestore.ts'

export type QueueRouteId = 'queue' | 'queueLog' | 'queueSwitch' | 'queueRun'

export type QueueRouteDeps = {
  // null when the work store could not be opened
  queue: () => Queue | null
  // null while work items are off
  view: () => QueueView | null
  log: () => { days: number, entries: QueueLogEntry[] }
  // saves the switch in the config, as Settings does, and lets the queue act on it
  turn: (to: { enabled: false } | { enabled: true, span: QueueSpan }) => Promise<void>
  readJson: (req: IncomingMessage) => Promise<unknown>
  // a write that takes no body still refuses one that is not JSON
  noBody: (req: IncomingMessage) => Promise<void>
  json: (res: ServerResponse, status: number, body: unknown) => void
}

const offWords = 'work items are off; set the Dispatch address and project in Settings first'
const switchUsage = 'send { "enabled": false } or { "enabled": true, "span"?: "window" | "twoHours" | "off" }'

// what the switch is asked for; a span left out is on until it is turned off
export const switchOf = (body: unknown): { enabled: false } | { enabled: true, span: QueueSpan } => {
  const fields = typeof body === 'object' && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {}
  const { enabled, span, ...rest } = fields
  if (Object.keys(rest).length > 0 || typeof enabled !== 'boolean' || (!enabled && span !== undefined)) throw new QueueRefused(400, switchUsage)
  if (!enabled) return { enabled }
  if (span !== undefined && !queueSpans.includes(span as QueueSpan)) throw new QueueRefused(400, switchUsage)
  return { enabled, span: span as QueueSpan | undefined ?? 'off' }
}

export const queueHandlers = (deps: QueueRouteDeps): Record<QueueRouteId, Handler> => {
  const { json } = deps
  const using = (run: (queue: Queue, ...args: Parameters<Handler>) => Promise<void> | void): Handler => async (...args) => {
    const [, res] = args
    const queue = deps.queue()
    if (queue === null) return json(res, 503, { error: "the work store is not open; the server's log says why" })
    try {
      await run(queue, ...args)
    } catch (error) {
      if (!(error instanceof QueueRefused)) throw error
      json(res, error.status, { error: error.message })
    }
  }
  return {
    // null while work items are off: there is nothing to queue, and the pages show no queue
    queue: using((_queue, _req, res) => json(res, 200, deps.view())),
    queueLog: using((_queue, _req, res) => json(res, 200, deps.log())),
    queueSwitch: using(async (_queue, req, res) => {
      const to = switchOf(await deps.readJson(req))
      // turning it off always works
      if (to.enabled && deps.view() === null) throw new QueueRefused(409, offWords)
      await deps.turn(to)
      json(res, 200, deps.view())
    }),
    queueRun: using(async (queue, req, res) => {
      await deps.noBody(req)
      if (deps.view() === null) throw new QueueRefused(409, offWords)
      json(res, 200, await queue.runOnce())
    }),
  }
}
