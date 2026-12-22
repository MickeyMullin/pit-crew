// src/contextroutes.ts
// the context rule's routes (section 14 of DESIGN.md, The context rule), registered in src/server.ts by their ids in the route table: what a follow-up on a PR would start in and what its earlier ones did, POST /api/deliver, and the end of a wait
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Handler } from './api.ts'
import type { RunnerName } from './config.ts'
import type { ContextPreview, ContextPreviews, Deliverer, WaitingView } from './context.ts'
import type { ContextMode, DeliveryStore, PassedOver } from './deliverystore.ts'

export type ContextRouteId = 'prContext' | 'deliver' | 'deliverStop'

// what a run started in, as the drawer's cards read it
export type ContextStart = { runId: number, runner: RunnerName, retryOf: number | null, mode: ContextMode, text: string, sessionKey: string | null, parentKey: string | null, cwd: string | null, cwdWhy: string | null, passed: readonly PassedOver[] }

// what GET /api/prs/{number}/context answers
export type ContextAnswer = {
  number: number
  // what a start would do now, and what it would do with Start in a fresh session
  choice: ContextPreview
  fresh: ContextPreview
  // the same two, held to each provider
  on: Record<RunnerName, ContextPreviews>
  // the delivery waiting for a busy session, or null
  waiting: WaitingView | null
  // the PR's newest delivery when it waited and then ended without a run: what it was and why
  ended: { label: string, at: string, why: string } | null
  starts: ContextStart[]
}

// a known command with its flags, checked: nothing else is ever run
export type Instruction = { command: 'fix-pr', args: string[] } | { command: 'update-pr', headSha: string }

const deliverUsage = 'send { "target": { "pr": 106 }, "instruction": "fix-pr 106 [--source=remote|local|both] [--severity=P0|P1|P2|P3]" | "update-pr 106 --head=<full head SHA shown>", "repo": "<owner/name shown>", "viewer": "<login shown>", "headSha": "<full head SHA shown>", "base": "<base branch shown>", "freshSession": true | false, "runner": "claude" | "codex" }'

export class DeliverError extends Error {
  status: number
  constructor (status: number, message: string) {
    super(message)
    this.status = status
  }
}

// an instruction names one of the commands Pit View starts on the viewer's own PR, on the target PR, with that command's own flags and no others. Plain text is refused: no session has a permission set made for it
export const parseInstruction = (text: string, number: number, headSha: string): Instruction => {
  const refuse = (why: string): never => {
    throw new DeliverError(400, `${why}; ${deliverUsage}`)
  }
  const [command, target, ...flags] = text.trim().replace(/^\//, '').split(/ +/)
  if (command !== 'fix-pr' && command !== 'update-pr') return refuse('instruction must start with fix-pr or update-pr, the commands Pit View delivers')
  if (target !== String(number)) return refuse(`instruction must name the target, #${number}`)
  const allowed = command === 'fix-pr' ? [/^--source=(?:remote|local|both)$/, /^--severity=P[0-3]$/] : [/^--head=[0-9a-fA-F]{40}$/]
  const names = flags.map((flag) => flag.split('=')[0])
  const bad = flags.find((flag, index) => !allowed.some((pattern) => pattern.test(flag)) || names.indexOf(names[index]) !== index)
  if (bad !== undefined) return refuse(`${JSON.stringify(bad)} is not a flag ${command} is delivered with`)
  if (command === 'fix-pr') return { command, args: [String(number), ...flags] }
  if (flags[0]?.slice('--head='.length).toLowerCase() !== headSha) return refuse('update-pr needs --head, the same full head SHA as headSha')
  return { command, headSha }
}

export type DeliverBody = { number: number, instruction: Instruction, repo: string, viewer: string, headSha: string, base: string, fresh: boolean, runner?: RunnerName }

export const parseDeliver = (body: unknown): DeliverBody => {
  const usage = (): never => {
    throw new DeliverError(400, deliverUsage)
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return usage()
  const { target, instruction, repo, viewer, headSha, base, freshSession, runner, ...rest } = body as Record<string, unknown>
  if (Object.keys(rest).length > 0) throw new DeliverError(400, `unknown field ${Object.keys(rest)[0]}; ${deliverUsage}`)
  if (typeof target !== 'object' || target === null || Array.isArray(target) || Object.keys(target).join() !== 'pr') return usage()
  const { pr } = target as { pr: unknown }
  if (typeof pr !== 'number' || !Number.isInteger(pr) || pr < 1) return usage()
  if (typeof instruction !== 'string' || typeof repo !== 'string' || repo === '' || typeof viewer !== 'string' || viewer === '' || typeof base !== 'string' || base === '') return usage()
  if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/i.test(headSha) || (freshSession !== undefined && typeof freshSession !== 'boolean')) return usage()
  if (runner !== undefined && runner !== 'claude' && runner !== 'codex') return usage()
  const head = headSha.toLowerCase()
  return { number: pr, instruction: parseInstruction(instruction, pr, head), repo, viewer, headSha: head, base, fresh: freshSession === true, ...(runner === undefined ? {} : { runner }) }
}

export type ContextRouteDeps = {
  // null when the work store could not be opened
  store: () => DeliveryStore | null
  deliverer: () => Deliverer | null
  // what every start does while there is none
  noStore: string
  // the configured runner, which such a start runs on when it names none
  runner: () => RunnerName
  repo: () => string
  // starts what the body asks for behind the same checks as the drawer's own start of it, and answers the request
  start: (res: ServerResponse, body: DeliverBody) => Promise<void>
  // a wait has been ended
  stopped?: () => void
  readJson: (req: IncomingMessage) => Promise<unknown>
  json: (res: ServerResponse, status: number, body: unknown) => void
}

export const contextHandlers = (deps: ContextRouteDeps): Record<ContextRouteId, Handler> => {
  const { json } = deps
  const positive = (raw: string): number => {
    if (!/^[1-9]\d{0,8}$/.test(raw)) throw new DeliverError(400, 'the PR number must be a positive integer')
    return Number(raw)
  }
  const guarded = (run: Handler): Handler => async (req, res, url, match, context) => {
    try {
      await run(req, res, url, match, context)
    } catch (error) {
      if (error instanceof DeliverError) return json(res, error.status, { error: error.message })
      throw error
    }
  }
  return {
    prContext: guarded(async (_req, res, _url, match) => {
      const number = positive(match[1] ?? '')
      const [store, deliverer, repo] = [deps.store(), deps.deliverer(), deps.repo()]
      if (store === null || deliverer === null) {
        const none: ContextPreview = { mode: 'fresh', text: deps.noStore, sessionKey: null, cwd: null, cwdWhy: null, passed: [], runner: deps.runner() }
        const on = (runner: RunnerName): ContextPreviews => ({ choice: { ...none, runner }, fresh: { ...none, runner } })
        return json(res, 200, { number, choice: none, fresh: none, on: { claude: on('claude'), codex: on('codex') }, waiting: null, ended: null, starts: [] } satisfies ContextAnswer)
      }
      const { choice, fresh, on } = await deliverer.preview(repo, number)
      const rows = store.list(repo, number)
      const newest = rows[0]
      json(res, 200, {
        number,
        choice,
        fresh,
        on,
        waiting: deliverer.waiting(repo, number),
        ended: newest === undefined || newest.state !== 'ended' || newest.waitedAt === null ? null : { label: newest.label, at: newest.updatedAt, why: newest.note ?? '' },
        starts: rows.flatMap((row): ContextStart[] => row.runId === null || row.mode === null ? [] : [{ runId: row.runId, runner: row.runner ?? 'claude', retryOf: row.retryOf, mode: row.mode, text: row.words ?? '', sessionKey: row.sessionKey, parentKey: row.parentKey, cwd: row.cwd, cwdWhy: row.cwdWhy, passed: row.passed }]),
      } satisfies ContextAnswer)
    }),
    deliver: guarded(async (req, res) => {
      await deps.start(res, parseDeliver(await deps.readJson(req)))
    }),
    deliverStop: guarded((_req, res, _url, match) => {
      const number = positive(match[1] ?? '')
      if (deps.deliverer()?.cancel(deps.repo(), number) !== true) throw new DeliverError(404, `nothing waits to start on #${number}`)
      deps.stopped?.()
      json(res, 200, { number, stopped: true })
    }),
  }
}
