// src/decisionlog.ts
// the decision log (section 18 of DESIGN.md): every question a decision point asked the decision model, kept in work.sqlite's decisions table; GET /api/decisions, which reads it newest first; the server's own gate, which the end-of-run point and POST /api/decisions/{point} ask through; and that route. The conductor process writes a stall check's record through a connection of its own
import type { DatabaseSync } from 'node:sqlite'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Handler } from './api.ts'
import type { Clock, Config } from './config.ts'
import { buildSizeQuestion, decisionClient, decisionPoints, defaultDecisionConfidence, makeDecider, prLinkQuestion } from './decisions.ts'
import type { Decider, DecisionPoint, DecisionRecord, DecisionSettings, PointQuestion } from './decisions.ts'
import { readOpenRouterKey } from './openrouter.ts'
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

export type StoreDeciderDeps = {
  // the settings as they stand now, read at each call, so a change to the config takes effect at the next decision
  settings: () => DecisionSettings
  // the file Pit View's OpenRouter key is in, read afresh for each request; undefined means no key
  keyFile: string | undefined
  // the open work store's database, or null when it could not be opened, which makes each record a logged failure that changes no answer
  db: () => DatabaseSync | null
  fetch: typeof fetch
  clock: Clock
  log: (line: string) => void
}

// reads Pit View's OpenRouter key afresh from keyFile, or null when absent or unreadable
export const openRouterKeyReader = (keyFile: string | undefined) => async (): Promise<string | null> => {
  if (keyFile === undefined) return null
  const read = await readOpenRouterKey(keyFile)
  return 'key' in read ? read.key : null
}

// the server's gate: undefined while no decision model is set, so a caller runs its existing check exactly as before, and otherwise a gate over the settings in effect now, which records into the open work store
export const storeDecider = ({ settings, keyFile, db, fetch: fetchFn, clock, log }: StoreDeciderDeps) => (): Decider | undefined => {
  const now = settings()
  if (now.model === null) return undefined
  return makeDecider({
    settings: now,
    ask: decisionClient({ fetch: fetchFn, readKey: openRouterKeyReader(keyFile) }),
    record: (entry) => {
      const open = db()
      if (open === null) throw new Error('the work store is not open')
      recordDecision(open, entry)
    },
    clock,
    log,
  })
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

export class FilterError extends Error {}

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
  // the server's gate as the settings stand now, undefined while no decision model is set
  decider: () => Decider | undefined
  // the existing check of build sizing and a PR link: the Haiku check (src/decisioncheck.ts), answering a label or null
  check: Check
  // Pit View's OpenRouter key, read afresh so a request whose subject, state, or candidates holds it is refused before either check runs or anything is recorded
  readKey?: () => Promise<string | null>
  readJson: (req: IncomingMessage) => Promise<unknown>
  json: (res: ServerResponse, status: number, body: unknown) => void
}

// the points asked through POST /api/decisions/{point}: build sizing and an ambiguous PR link, whose callers (the orchestrator today, the Build job and auto-linking later) live outside the conductor and the launcher. The stall check and the end of a run are asked by Pit View's own conductor and launcher
export const askablePoints = ['buildSize', 'prLink'] as const
export type AskablePoint = typeof askablePoints[number]

// what a caller sends: what is being decided, the state both checks read, and for a PR link the candidate work items, made into the question
export type AskBody = { subject: string, state: string, asked: PointQuestion }

// an existing check of a typed question: the label it answers, or null when it gave none
export type Check = (asked: PointQuestion, state: string) => Promise<string | null>

const maxState = 100_000
const maxCandidates = 20

// the body of POST /api/decisions/{point}, checked: every message names the field and never echoes its value
export const askBodyOf = (point: AskablePoint, body: unknown): AskBody => {
  if (!isObject(body)) throw new FilterError(`the body must be a JSON object with subject and state${point === 'prLink' ? ', and candidates' : ''}`)
  const allowed = point === 'prLink' ? ['subject', 'state', 'candidates'] : ['subject', 'state']
  const extra = Object.keys(body).find((name) => !allowed.includes(name))
  if (extra !== undefined) throw new FilterError(`${extra.length > 40 ? 'a field' : extra} is not a field of a ${point} question`)
  const { subject, state } = body
  if (typeof subject !== 'string' || subject.trim() === '' || subject.length > 200 || /[\u0000-\u001f\u007f]/.test(subject)) throw new FilterError('subject must be one line of text, at most 200 characters')
  if (typeof state !== 'string' || state.trim() === '' || state.length > maxState) throw new FilterError(`state must be text, not empty, at most ${maxState} characters`)
  let asked: PointQuestion = buildSizeQuestion
  if (point === 'prLink') {
    const candidates = body.candidates
    if (!Array.isArray(candidates) || candidates.length === 0 || candidates.length > maxCandidates) throw new FilterError(`candidates must be a list of 1 to ${maxCandidates} work items, each { "id", "title" }`)
    const seen = new Set<number>()
    for (const candidate of candidates) {
      if (!isObject(candidate) || Object.keys(candidate).some((name) => name !== 'id' && name !== 'title') || !Number.isSafeInteger(candidate.id) || (candidate.id as number) < 1 || typeof candidate.title !== 'string' || candidate.title.length > 300) throw new FilterError('each candidate must be { "id": a positive whole number, "title": text of at most 300 characters }')
      if (seen.has(candidate.id as number)) throw new FilterError('a candidate id appears twice')
      seen.add(candidate.id as number)
    }
    asked = prLinkQuestion((candidates as { id: number, title: string }[]).map(({ id, title }) => ({ id, title })))
  }
  return { subject: subject.trim(), state, asked }
}

// what the route answers: the answer to act on (null when neither side gave one), whose it is, and the model's confidence when it was the model's
export type AskAnswer = { point: AskablePoint, answer: string | null, used: 'model' | 'existing', confidence: number | null }
type Gated = { answer: string | null, used: 'model' | 'existing', confidence: number | null }

// one question through the gate, model first: the existing check runs only when the gate needs it. With no decision model set it is the existing check alone, with nothing asked of the model or recorded; in shadow both answer and the existing check's answer is used; with shadow off the model's answer is used at or above the confidence, and below it the existing check is run and its answer used
export const askThroughGate = async (decide: Decider | undefined, point: AskablePoint, ask: AskBody, check: Check): Promise<AskAnswer> => {
  const existing = async (): Promise<Gated> => ({ answer: await check(ask.asked, ask.state), used: 'existing', confidence: null })
  if (decide === undefined) return { point, ...await existing() }
  const gated = await decide<Gated>({
    point,
    subject: ask.subject,
    state: ask.state,
    asked: ask.asked,
    existing,
    labelOf: (value) => value.answer,
    fromModel: (label, confidence) => ({ answer: label, used: 'model', confidence }),
  })
  return { point, ...gated }
}

// GET /api/decisions: the settings in effect and the log, newest first (query limit, point, and disagreed); POST /api/decisions/{point}: one build sizing or PR link question through the gate
export const decisionHandlers = ({ db, settings, decider, check, readKey, readJson, json }: DecisionRouteDeps): { decisions: Handler, decisionAsk: Handler } => ({
  decisionAsk: async (req, res, _url, match) => {
    const point = decodeURIComponent(match[1] ?? '')
    if (!(askablePoints as readonly string[]).includes(point)) return json(res, 404, { error: `only ${askablePoints.join(' and ')} are asked through this route` })
    let ask: AskBody
    try {
      ask = askBodyOf(point as AskablePoint, await readJson(req))
    } catch (error) {
      if (!(error instanceof FilterError)) throw error
      return json(res, 400, { error: error.message })
    }
    if (readKey !== undefined) {
      const key = await readKey().catch(() => null)
      if (key !== null && key.trim() !== '') {
        const trimmed = key.trim()
        const holdsKey = (text: string): boolean => text.includes(key) || text.includes(trimmed)
        if (holdsKey(ask.subject) || holdsKey(ask.state) || holdsKey(JSON.stringify(ask.asked))) return json(res, 400, { error: 'the request holds the OpenRouter key, so nothing was asked' })
      }
    }
    json(res, 200, await askThroughGate(decider(), point as AskablePoint, ask, check))
  },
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
