// src/planroutes.ts
// GET /api/plans (section 16 of DESIGN.md, The Plans tab): the register's lines by source document with the work items behind each, and the work items by milestone; and GET /api/work/{id}/plan, one work item's share of the same (section 13, The Board). Both are read from the work store and the work items as GET /api/work has them. A read only: nothing here writes to Dispatch, Jira, or GitHub
import type { ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { Handler } from './api.ts'
import type { Intake } from './intake.ts'
import { planDocuments, planMilestones, planOfItem, plansOf } from './plans.ts'
import type { PlanBatch, PlanItemAnswer, PlansAnswer } from './plans.ts'
import { ticketLinkOf } from './tickets.ts'
import type { Work } from './work.ts'

export type PlanRouteDeps = {
  // the intake and the work store's database, or null when the store could not be opened
  intake: () => Intake | null
  db: () => DatabaseSync | null
  work: () => Work | null
  // the group the statement of work opens on, from config.json's sheet.ownGroup
  ownGroup: () => string | null
  // the enabled Jira ticket systems of the config in effect, whose link template addresses a ticket key, and its repository
  links: () => { systems: readonly { baseUrl: string, linkTemplate: string }[], repo: string }
  // the sheet's own pattern for ticket keys, from config.json's sheet.ticketPattern, or undefined for the default
  ticketPattern: () => string | undefined
  json: (res: ServerResponse, status: number, body: unknown) => void
}

const text = (value: unknown): string | null => value === null || value === undefined ? null : String(value)

// every batch's document, the lines it named with the evidence it gave each, and for the newest batch of each document the numbers of its items in the batch's order
export const planBatches = (db: DatabaseSync): PlanBatch[] => {
  const newest = new Set(db.prepare('SELECT MAX(id) AS id FROM intake_batches GROUP BY source_kind, source_id').all().map((row) => Number(row.id)))
  return db.prepare('SELECT id, source_kind, source_id, title, url, received_at, payload, result FROM intake_batches ORDER BY id').all().map((row) => {
    let sent: Map<number, string | null | undefined> | null = null
    try {
      const payload = JSON.parse(String(row.payload)) as { items?: { key?: unknown, number?: unknown, evidence?: string | null }[] }
      const numbers = JSON.parse(String(row.result ?? '{}')) as { numbers?: Record<string, unknown> }
      const map = numbers.numbers ?? {}
      sent = new Map((payload.items ?? []).flatMap((item) => {
        const key = typeof item.key === 'string' ? item.key : null
        const number = key !== null && Object.hasOwn(map, key) ? map[key] : item.number
        return typeof number === 'number' ? [[number, item.evidence] as const] : []
      }))
    } catch {
      // a payload that cannot be read leaves the lines in number order
      sent = null
    }
    const id = Number(row.id)
    return {
      id,
      sourceKind: String(row.source_kind),
      sourceId: String(row.source_id),
      title: text(row.title),
      url: text(row.url),
      receivedAt: text(row.received_at),
      order: sent !== null && newest.has(id) ? [...sent.keys()] : null,
      sent,
    }
  })
}

export const plansAnswer = ({ intake, db, work, ownGroup, links, ticketPattern }: Omit<PlanRouteDeps, 'json'>): PlansAnswer | null => {
  const store = intake()
  const database = db()
  if (store === null || database === null) return null
  const list = work()?.list() ?? null
  const state = list?.dispatch.state ?? 'off'
  // the work items are known once Dispatch has been read; while they are off or unread, no row is said to have nothing behind it
  const known = list !== null && state !== 'off' && state !== 'unread'
  const { systems, repo } = links()
  const answer = plansOf({ lines: store.register({}).lines, batches: planBatches(database), items: known ? list.items : null, work: state, ownGroup: ownGroup(), linkOf: (key) => ticketLinkOf(key, null, null, systems, repo), ticketPattern: ticketPattern() })
  // a failed read keeps the items as last read, and the work list says since when
  return state === 'failed' && answer.note === null ? { ...answer, note: list?.note ?? null } : answer
}

// one work item's share of the same data, for the items as GET /api/work lists them, which the Board shows even before Dispatch has been read since the start; or the status and words of a refusal
export const planItemAnswer = ({ intake, db, work, links, ticketPattern }: Omit<PlanRouteDeps, 'json' | 'ownGroup'>, id: number): { answer: PlanItemAnswer } | { status: number, error: string } => {
  const store = intake()
  const database = db()
  const list = work()?.list() ?? null
  if (store === null || database === null || list === null) return { status: 503, error: "the work store is not open; the server's log says why" }
  if (list.dispatch.state === 'off') return { status: 409, error: 'work items are off; set the Dispatch address and project in Settings first' }
  const item = list.items.find((one) => one.id === id)
  if (item === undefined) return { status: 404, error: `work item ${id} is not in the work store` }
  const { systems, repo } = links()
  const lines = store.register({}).lines
  const documents = planDocuments({ lines, batches: planBatches(database), items: list.items, linkOf: (key) => ticketLinkOf(key, null, null, systems, repo), ticketPattern: ticketPattern() })
  return { answer: { ...planOfItem(item, documents, planMilestones({ lines, items: list.items })), note: list.dispatch.state === 'failed' ? list.note : null } }
}

export const planHandlers = (deps: PlanRouteDeps): { plans: Handler, workPlan: Handler } => ({
  workPlan: (_req, res, _url, match) => {
    const found = planItemAnswer(deps, Number(match[1]))
    if ('answer' in found) return deps.json(res, 200, found.answer)
    deps.json(res, found.status, { error: found.error })
  },
  plans: (_req, res) => {
    const answer = plansAnswer(deps)
    if (answer === null) return deps.json(res, 503, { error: "the work store is not open; the server's log says why" })
    deps.json(res, 200, answer)
  },
})
