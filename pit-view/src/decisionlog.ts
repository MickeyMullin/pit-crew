// src/decisionlog.ts
// the decision log (section 18 of DESIGN.md): every question a decision point asked the decision model, kept in work.sqlite's decisions table, and GET /api/decisions, which reads it newest first. The conductor process writes it; the server only reads it
import type { DatabaseSync } from 'node:sqlite'
import type { ServerResponse } from 'node:http'
import type { Handler } from './api.ts'
import type { Config } from './config.ts'
import { decisionPoints, defaultDecisionConfidence } from './decisions.ts'
import type { DecisionPoint, DecisionRecord, DecisionSettings } from './decisions.ts'
import { openWorkStore } from './workstore.ts'

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// the settings in effect under a config: models.decision names the model (absent or empty for none), and decision.confidence and decision.shadow take their defaults when absent
export const decisionSettingsOf = (config: Pick<Config, 'models' | 'decision'>): DecisionSettings => {
  const named = isObject(config.models) && typeof config.models.decision === 'string' ? config.models.decision.trim() : ''
  return { model: named === '' ? null : named, confidence: config.decision?.confidence ?? defaultDecisionConfidence, shadow: config.decision?.shadow ?? true }
}

// what a run's plan carries so its conductor can ask: the settings, and where the key and the work store are. Paths only, never the key. Null when no decision model is set, so the conductor asks nothing and records nothing
export type DecisionPlan = DecisionSettings & { model: string, keyFile: string, stateDir: string }
export const decisionPlanOf = (config: Pick<Config, 'models' | 'decision'>, keyFile: string | undefined, stateDir: string): DecisionPlan | null => {
  const settings = decisionSettingsOf(config)
  if (settings.model === null || keyFile === undefined) return null
  return { ...settings, model: settings.model, keyFile, stateDir }
}

export const recordDecision = (db: DatabaseSync, entry: DecisionRecord): void => {
  db.prepare('INSERT INTO decisions (at, point, subject, model, mode, model_answer, model_confidence, model_error, existing_answer, used, answer, agreed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    entry.at, entry.point, entry.subject, entry.model, entry.mode, entry.modelAnswer, entry.modelConfidence, entry.modelError, entry.existingAnswer, entry.used, entry.answer, entry.agreed === null ? null : entry.agreed ? 1 : 0,
  )
}

// one record into the work store under stateDir, opened for it and closed after: the conductor asks rarely, and a process that dies leaves nothing open
export const recordInStore = (stateDir: string) => (entry: DecisionRecord): void => {
  const store = openWorkStore({ stateDir })
  try {
    recordDecision(store.db, entry)
  } finally {
    store.close()
  }
}

export type DecisionFilter = { limit: number, point?: DecisionPoint, disagreed?: boolean }

export const listDecisions = (db: DatabaseSync, filter: DecisionFilter): DecisionRecord[] => {
  const where: string[] = []
  const values: (string | number)[] = []
  if (filter.point !== undefined) {
    where.push('point = ?')
    values.push(filter.point)
  }
  if (filter.disagreed === true) where.push('agreed = 0')
  const rows = db.prepare(`SELECT * FROM decisions ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`} ORDER BY id DESC LIMIT ?`).all(...values, filter.limit)
  return rows.map((row) => ({
    at: String(row.at),
    point: row.point as DecisionPoint,
    subject: String(row.subject ?? ''),
    model: String(row.model ?? ''),
    mode: row.mode === 'live' ? 'live' : 'shadow',
    modelAnswer: row.model_answer === null ? null : String(row.model_answer),
    modelConfidence: row.model_confidence === null ? null : Number(row.model_confidence),
    modelError: row.model_error === null ? null : String(row.model_error),
    existingAnswer: row.existing_answer === null ? null : String(row.existing_answer),
    used: row.used === 'model' ? 'model' : 'existing',
    answer: row.answer === null ? null : String(row.answer),
    agreed: row.agreed === null ? null : Number(row.agreed) === 1,
  }))
}

class FilterError extends Error {}

const filterOf = (url: URL): DecisionFilter => {
  const raw = url.searchParams.get('limit')
  if (raw !== null && (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > 500)) throw new FilterError('limit must be a whole number from 1 to 500')
  const filter: DecisionFilter = { limit: raw === null ? 100 : Number(raw) }
  const point = url.searchParams.get('point')
  if (point !== null) {
    if (!(decisionPoints as readonly string[]).includes(point)) throw new FilterError(`point must be one of ${decisionPoints.join(', ')}`)
    filter.point = point as DecisionPoint
  }
  const disagreed = url.searchParams.get('disagreed')
  if (disagreed !== null) {
    if (disagreed !== 'true' && disagreed !== 'false') throw new FilterError('disagreed must be true or false')
    filter.disagreed = disagreed === 'true'
  }
  return filter
}

export type DecisionRouteDeps = {
  // the open work store's database, or null when it could not be opened
  db: () => DatabaseSync | null
  // the settings in effect now
  settings: () => DecisionSettings
  json: (res: ServerResponse, status: number, body: unknown) => void
}

// GET /api/decisions: the settings in effect and the log, newest first (query limit, point, and disagreed)
export const decisionHandlers = ({ db, settings, json }: DecisionRouteDeps): { decisions: Handler } => ({
  decisions: (_req, res, url) => {
    let filter: DecisionFilter
    try {
      filter = filterOf(url)
    } catch (error) {
      if (!(error instanceof FilterError)) throw error
      return json(res, 400, { error: error.message })
    }
    const open = db()
    if (open === null) return json(res, 503, { error: "the work store is not open; the server's log says why" })
    json(res, 200, { settings: settings(), decisions: listDecisions(open, filter) })
  },
})
