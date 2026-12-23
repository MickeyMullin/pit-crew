// src/routerstore.ts
// what the fix router keeps in work.sqlite (section 15 of DESIGN.md): the attention records, one per thing that needs work on a PR's head; each PR's count of automatic rounds and the head last marked ready; and the router log, in the shape of the auto-review log
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { Clock, RoutedKind } from './config.ts'
import type { ContextMode } from './deliverystore.ts'
import { iso } from './time.ts'

// question is a run started by hand that stopped to ask: it has no fix to route, only an answer to give
export type AttentionKind = RoutedKind | 'question'

// open: seen, and nothing is done about it yet. routed: its fix is starting, waiting for a busy session, or running. fixed: its fix ended well. skipped: left alone on purpose, and reason says why. needsYou: only the owner can move it. gone: its condition or its head is no longer there
export type AttentionState = 'open' | 'routed' | 'fixed' | 'skipped' | 'needsYou' | 'gone'

// why a record needs the owner (question, failed, cap, ask), or why it is skipped
export type AttentionReason = 'question' | 'failed' | 'cap' | 'ask' | 'off' | 'approvedP3' | 'notPrimary' | 'stopped' | 'dismissed'

export type Attention = {
  id: number
  repo: string
  number: number
  kind: AttentionKind
  // the PR's head it was seen on, and what on that head it is about (a review's id, a report's hash, a run); '' when the head alone says it
  head: string
  sourceRef: string
  state: AttentionState
  reason: AttentionReason | null
  // what was seen, in words
  seen: string | null
  // what became of it, in words
  note: string | null
  question: string | null
  // the run that asked it, which stays while the runs of its answers come and go
  askedRunId: number | null
  // the automatic round its latest fix was, null for one the owner started
  round: number | null
  failures: number
  mode: ContextMode | null
  runId: number | null
  deliveryId: number | null
  sessionKey: string | null
  // why the router itself ended the run, so its end reads as a failure and not as the owner's Stop
  stopWhy: string | null
  routedAt: string | null
  // when its condition was last seen gone on the same head, so that its return opens the record again
  clearedAt: string | null
  createdAt: string
  updatedAt: string
}

export type AttentionChanges = Partial<Pick<Attention, 'state' | 'reason' | 'seen' | 'note' | 'question' | 'askedRunId' | 'round' | 'failures' | 'mode' | 'runId' | 'deliveryId' | 'sessionKey' | 'stopWhy' | 'routedAt' | 'clearedAt'>>
export type NewAttention = Pick<Attention, 'repo' | 'number' | 'kind' | 'head' | 'sourceRef' | 'seen'> & AttentionChanges

export type PrRounds = { rounds: number, readyHead: string | null, readyTries: number }

// one line of the router log: what it saw (kind and reason), what it chose (decision), which context mode, and which run
export const routerDecisions = ['detected', 'routed', 'waiting', 'started', 'replied', 'skipped', 'needsYou', 'fixed', 'failed', 'stopped', 'gone', 'markedReady'] as const
export type RouterDecision = typeof routerDecisions[number]
// why something was not started: a reason a record keeps, or one that passes
export type RouterSkip = AttentionReason | 'switchOff' | 'inFlight' | 'atCapacity' | 'stale' | 'refused' | 'waitEnded'

export type RouterLogEntry = {
  id: number
  repo: string
  number: number
  title: string | null
  kind: AttentionKind | 'markReady'
  decision: RouterDecision
  reason: string | null
  note: string | null
  head: string | null
  mode: ContextMode | null
  runId: number | null
  round: number | null
  // when the line began, and when its stretch was last seen
  at: string
  lastAt: string
  count: number
}

export type NewRouterLogEntry = Pick<RouterLogEntry, 'repo' | 'number' | 'kind' | 'decision'> & Partial<Pick<RouterLogEntry, 'title' | 'reason' | 'note' | 'head' | 'mode' | 'runId' | 'round'>>

// the most lines the log holds, whatever the days say
export const routerLogCeiling = 2000

export type RouterStore = {
  // the record of one thing on one head, made when it is not there yet
  add: (input: NewAttention) => Attention
  get: (id: number) => Attention | null
  find: (repo: string, number: number, kind: AttentionKind, head: string, sourceRef: string) => Attention | null
  update: (id: number, changes: AttentionChanges) => Attention
  // a PR's records, oldest first
  ofPr: (repo: string, number: number) => Attention[]
  // every record in one of the states, oldest first; every repository's when repo is null
  inStates: (repo: string | null, states: readonly AttentionState[]) => Attention[]
  rounds: (repo: string, number: number) => PrRounds
  setRounds: (repo: string, number: number, changes: Partial<PrRounds>) => void
  // writes one line, or extends the stretch it repeats: the last line of its PR and kind when it says the same about the same head and run
  log: (entry: NewRouterLogEntry) => void
  // the repository's lines last seen within days, newest first
  entries: (repo: string, days: number) => RouterLogEntry[]
  prune: (days: number) => number
}

type Row = Record<string, unknown>
const text = (value: unknown): string | null => typeof value === 'string' ? value : null
const whole = (value: unknown): number | null => value === null || value === undefined ? null : Number(value)

const toAttention = (row: Row): Attention => ({
  id: Number(row.id),
  repo: String(row.repo),
  number: Number(row.pr_number),
  kind: String(row.kind) as AttentionKind,
  head: String(row.head_sha),
  sourceRef: String(row.source_ref),
  state: (text(row.state) ?? 'gone') as AttentionState,
  reason: text(row.reason) as AttentionReason | null,
  seen: text(row.seen),
  note: text(row.note),
  question: text(row.question),
  askedRunId: whole(row.asked_run),
  round: whole(row.round),
  failures: whole(row.failures) ?? 0,
  mode: text(row.mode) as ContextMode | null,
  runId: whole(row.run_id),
  deliveryId: whole(row.delivery_id),
  sessionKey: text(row.session_key),
  stopWhy: text(row.stop_why),
  routedAt: text(row.routed_at),
  clearedAt: text(row.cleared_at),
  createdAt: text(row.created_at) ?? '',
  updatedAt: text(row.updated_at) ?? '',
})

const toEntry = (row: Row): RouterLogEntry => ({
  id: Number(row.id),
  repo: String(row.repo),
  number: Number(row.number),
  title: text(row.title),
  kind: String(row.kind) as RouterLogEntry['kind'],
  decision: String(row.decision) as RouterDecision,
  reason: text(row.reason),
  note: text(row.note),
  head: text(row.head),
  mode: text(row.mode) as ContextMode | null,
  runId: whole(row.run_id),
  round: whole(row.round),
  at: String(row.at),
  lastAt: String(row.last_at),
  count: Number(row.count),
})

const columns: Readonly<Record<keyof AttentionChanges, string>> = {
  state: 'state', reason: 'reason', seen: 'seen', note: 'note', question: 'question', askedRunId: 'asked_run', round: 'round', failures: 'failures', mode: 'mode', runId: 'run_id',
  deliveryId: 'delivery_id', sessionKey: 'session_key', stopWhy: 'stop_why', routedAt: 'routed_at', clearedAt: 'cleared_at',
}

const dayMs = 24 * 60 * 60_000

export const openRouterStore = ({ db, clock, ceiling = routerLogCeiling }: { db: DatabaseSync, clock: Clock, ceiling?: number }): RouterStore => {
  const now = (): string => iso(clock.now())
  const all = (sql: string, ...values: SQLInputValue[]): Row[] => db.prepare(sql).all(...values) as Row[]
  const one = (sql: string, ...values: SQLInputValue[]): Attention | null => {
    const row = db.prepare(sql).get(...values) as Row | undefined
    return row === undefined ? null : toAttention(row)
  }
  const get = (id: number): Attention | null => one('SELECT * FROM attention WHERE id = ?', id)
  const update = (id: number, changes: AttentionChanges): Attention => {
    const keys = (Object.keys(changes) as (keyof AttentionChanges)[]).filter((key) => changes[key] !== undefined)
    db.prepare(`UPDATE attention SET ${[...keys.map((key) => `${columns[key]} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ?`).run(...keys.map((key) => changes[key] as SQLInputValue), now(), id)
    const row = get(id)
    if (row === null) throw new Error(`attention record ${id} does not exist`)
    return row
  }
  const find: RouterStore['find'] = (repo, number, kind, head, sourceRef) => one('SELECT * FROM attention WHERE repo = ? AND pr_number = ? AND kind = ? AND head_sha = ? AND source_ref = ?', repo, number, kind, head, sourceRef)
  const rounds: RouterStore['rounds'] = (repo, number) => {
    const row = db.prepare('SELECT rounds, ready_head, ready_tries FROM router_prs WHERE repo = ? AND pr_number = ?').get(repo, number) as Row | undefined
    return { rounds: whole(row?.rounds) ?? 0, readyHead: text(row?.ready_head), readyTries: whole(row?.ready_tries) ?? 0 }
  }
  return {
    add: ({ repo, number, kind, head, sourceRef, seen, ...changes }) => {
      const at = now()
      db.prepare('INSERT INTO attention (repo, pr_number, kind, head_sha, source_ref, seen, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, \'open\', ?, ?) ON CONFLICT DO NOTHING').run(repo, number, kind, head, sourceRef, seen, at, at)
      const row = find(repo, number, kind, head, sourceRef)!
      return Object.keys(changes).length === 0 ? row : update(row.id, changes)
    },
    get,
    find,
    update,
    ofPr: (repo, number) => all('SELECT * FROM attention WHERE repo = ? AND pr_number = ? ORDER BY id', repo, number).map(toAttention),
    inStates: (repo, states) => {
      const marks = states.map(() => '?').join(', ')
      return (repo === null ? all(`SELECT * FROM attention WHERE state IN (${marks}) ORDER BY id`, ...states) : all(`SELECT * FROM attention WHERE repo = ? AND state IN (${marks}) ORDER BY id`, repo, ...states)).map(toAttention)
    },
    rounds,
    setRounds: (repo, number, changes) => {
      const next = { ...rounds(repo, number), ...changes }
      db.prepare('INSERT INTO router_prs (repo, pr_number, rounds, ready_head, ready_tries, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (repo, pr_number) DO UPDATE SET rounds = excluded.rounds, ready_head = excluded.ready_head, ready_tries = excluded.ready_tries, updated_at = excluded.updated_at')
        .run(repo, number, next.rounds, next.readyHead, next.readyTries, now())
    },
    log: (entry) => {
      const at = now()
      const fields = { title: entry.title ?? null, reason: entry.reason ?? null, note: entry.note ?? null, head: entry.head ?? null, mode: entry.mode ?? null, runId: entry.runId ?? null, round: entry.round ?? null }
      const last = db.prepare('SELECT * FROM router_log WHERE repo = ? AND number = ? AND kind = ? ORDER BY id DESC LIMIT 1').get(entry.repo, entry.number, entry.kind) as Row | undefined
      const same = last === undefined ? null : toEntry(last)
      if (same !== null && same.decision === entry.decision && same.reason === fields.reason && same.head === fields.head && same.runId === fields.runId) {
        db.prepare('UPDATE router_log SET last_at = max(last_at, ?), count = count + 1, note = ?, title = coalesce(?, title) WHERE id = ?').run(at, fields.note, fields.title, same.id)
        return
      }
      db.prepare('INSERT INTO router_log (repo, number, title, kind, decision, reason, note, head, mode, run_id, round, at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(entry.repo, entry.number, fields.title, entry.kind, entry.decision, fields.reason, fields.note, fields.head, fields.mode, fields.runId, fields.round, at, at)
      db.prepare('DELETE FROM router_log WHERE id NOT IN (SELECT id FROM router_log ORDER BY id DESC LIMIT ?)').run(ceiling)
    },
    entries: (repo, days) => all('SELECT * FROM router_log WHERE repo = ? AND last_at >= ? ORDER BY last_at DESC, id DESC', repo, iso(clock.now() - days * dayMs)).map(toEntry),
    prune: (days) => Number(db.prepare('DELETE FROM router_log WHERE last_at < ?').run(iso(clock.now() - days * dayMs)).changes),
  }
}
