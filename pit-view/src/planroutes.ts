// src/planroutes.ts
// GET /api/plans (section 16 of DESIGN.md, The Plans tab): the register's lines by source document with the work items behind each, and the work items by milestone, read from the work store and the work items as GET /api/work has them. A read only: nothing here writes to Dispatch, Jira, or GitHub
import type { ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { Handler } from './api.ts'
import type { Intake } from './intake.ts'
import { plansOf } from './plans.ts'
import type { PlanBatch, PlansAnswer } from './plans.ts'
import type { Work } from './work.ts'

export type PlanRouteDeps = {
  // the intake and the work store's database, or null when the store could not be opened
  intake: () => Intake | null
  db: () => DatabaseSync | null
  work: () => Work | null
  // the group the statement of work opens on, from config.json's sheet.ownGroup
  ownGroup: () => string | null
  json: (res: ServerResponse, status: number, body: unknown) => void
}

const text = (value: unknown): string | null => value === null || value === undefined ? null : String(value)

// every batch's document, and for the newest batch of each document the numbers of its items in the batch's order
export const planBatches = (db: DatabaseSync): PlanBatch[] => {
  const newest = new Map(db.prepare('SELECT id, payload, result FROM intake_batches WHERE id IN (SELECT MAX(id) FROM intake_batches GROUP BY source_kind, source_id)').all().map((row) => {
    let order: number[] | null = null
    try {
      const payload = JSON.parse(String(row.payload)) as { items?: { key?: unknown, number?: unknown }[] }
      const numbers = JSON.parse(String(row.result ?? '{}')) as { numbers?: Record<string, unknown> }
      const map = numbers.numbers ?? {}
      order = (payload.items ?? []).flatMap((item) => {
        const key = typeof item.key === 'string' ? item.key : null
        const number = key !== null && Object.hasOwn(map, key) ? map[key] : item.number
        return typeof number === 'number' ? [number] : []
      })
    } catch {
      // a payload that cannot be read leaves the lines in number order
      order = null
    }
    return [Number(row.id), order]
  }))
  return db.prepare('SELECT id, source_kind, source_id, title, url, received_at FROM intake_batches ORDER BY id').all().map((row) => ({
    id: Number(row.id),
    sourceKind: String(row.source_kind),
    sourceId: String(row.source_id),
    title: text(row.title),
    url: text(row.url),
    receivedAt: text(row.received_at),
    order: newest.get(Number(row.id)) ?? null,
  }))
}

export const plansAnswer = ({ intake, db, work, ownGroup }: Omit<PlanRouteDeps, 'json'>): PlansAnswer | null => {
  const store = intake()
  const database = db()
  if (store === null || database === null) return null
  const list = work()?.list() ?? null
  const state = list?.dispatch.state ?? 'off'
  // the work items are known once Dispatch has been read; while they are off or unread, no row is said to have nothing behind it
  const known = list !== null && state !== 'off' && state !== 'unread'
  const answer = plansOf({ lines: store.register({}).lines, batches: planBatches(database), items: known ? list.items : null, work: state, ownGroup: ownGroup() })
  // a failed read keeps the items as last read, and the work list says since when
  return state === 'failed' && answer.note === null ? { ...answer, note: list?.note ?? null } : answer
}

export const planHandlers = (deps: PlanRouteDeps): { plans: Handler } => ({
  plans: (_req, res) => {
    const answer = plansAnswer(deps)
    if (answer === null) return deps.json(res, 503, { error: "the work store is not open; the server's log says why" })
    deps.json(res, 200, answer)
  },
})
