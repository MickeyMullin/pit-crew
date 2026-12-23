// src/routerroutes.ts
// the fix router's routes (section 15 of DESIGN.md), registered in src/server.ts by their ids in the route table: what it sees and does now, its log, its switch, and the owner's Start, answer, and Dismiss on one record
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Handler } from './api.ts'
import { RouterError } from './router.ts'
import type { Router } from './router.ts'
import type { RouterLogEntry } from './routerstore.ts'

export type RouterRouteId = 'router' | 'routerLog' | 'routerSwitch' | 'routerStart' | 'routerReply' | 'routerDismiss'

export type RouterRouteDeps = {
  // null when the work store could not be opened
  router: () => Router | null
  log: () => { days: number, entries: RouterLogEntry[] }
  // saves the switch in the config, as Settings does, and lets the router act on it
  setEnabled: (enabled: boolean) => Promise<void>
  readJson: (req: IncomingMessage) => Promise<unknown>
  // a write that takes no body still refuses one that is not JSON
  noBody: (req: IncomingMessage) => Promise<void>
  json: (res: ServerResponse, status: number, body: unknown) => void
}

const fieldOf = (body: unknown, key: string, type: 'string' | 'boolean', usage: string): unknown => {
  const fields = typeof body === 'object' && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {}
  if (Object.keys(fields).join() !== key || typeof fields[key] !== type) throw new RouterError(400, `send ${usage}`)
  return fields[key]
}

export const routerHandlers = (deps: RouterRouteDeps): Record<RouterRouteId, Handler> => {
  const { json } = deps
  const using = (run: (router: Router, ...args: Parameters<Handler>) => Promise<void> | void): Handler => async (...args) => {
    const [, res] = args
    const router = deps.router()
    if (router === null) return json(res, 503, { error: "the work store is not open; the server's log says why" })
    try {
      await run(router, ...args)
    } catch (error) {
      if (!(error instanceof RouterError)) throw error
      json(res, error.status, { error: error.message })
    }
  }
  const idOf = (match: RegExpExecArray): number => {
    if (!/^[1-9]\d{0,14}$/.test(match[1] ?? '')) throw new RouterError(400, 'the record id must be a positive integer')
    return Number(match[1])
  }
  return {
    router: using((router, _req, res) => json(res, 200, router.view())),
    routerLog: using((_router, _req, res) => json(res, 200, deps.log())),
    routerSwitch: using(async (router, req, res) => {
      await deps.setEnabled(fieldOf(await deps.readJson(req), 'enabled', 'boolean', '{ "enabled": true | false }') as boolean)
      json(res, 200, router.view())
    }),
    routerStart: using(async (router, req, res, _url, match) => {
      const id = idOf(match)
      await deps.noBody(req)
      json(res, 200, await router.start(id))
    }),
    routerReply: using(async (router, req, res, _url, match) => {
      const id = idOf(match)
      json(res, 200, await router.reply(id, fieldOf(await deps.readJson(req), 'text', 'string', '{ "text": "<your answer>" }') as string))
    }),
    routerDismiss: using(async (router, req, res, _url, match) => {
      const id = idOf(match)
      await deps.noBody(req)
      json(res, 200, await router.dismiss(id))
    }),
  }
}
