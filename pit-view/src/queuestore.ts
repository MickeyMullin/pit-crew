// src/queuestore.ts
// what the work queue keeps in work.sqlite (section 20 of DESIGN.md): the queue log, in the shape of the router log; and what it reads there: the Today order of the work items, and how many builds it has started since an instant
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { Clock, RunnerName } from './config.ts'
import { day, iso } from './time.ts'

// who a build the queue started was started by, in the builds' actor column. A token's name holds no space, so no token can be taken for it
export const queueActor = 'work queue'

export const queueDecisions = ['started', 'skipped', 'turnedOn', 'turnedOff'] as const
export type QueueDecision = typeof queueDecisions[number]

// why nothing was started. Of one item: manual to claimed, and refused, whose note is the refusal. Of a provider: overLimit to providerProblem. Of the whole pass: the rest
export const queueSkips = ['manual', 'lastFailed', 'lastStopped', 'claimed', 'refused', 'overLimit', 'aheadOfPace', 'providerProblem', 'outsideHours', 'off', 'dailyLimit', 'maxBuilds', 'noRunner', 'dispatchUnread', 'prsUnread'] as const
export type QueueSkip = typeof queueSkips[number]

export type QueueLogEntry = {
  id: number
  repo: string
  // null for a line about the queue itself or a provider
  dispatchId: number | null
  title: string | null
  decision: QueueDecision
  // a skip's reason, or until for a switch that turned itself off
  reason: QueueSkip | 'until' | null
  note: string | null
  runner: RunnerName | null
  model: string | null
  buildId: number | null
  // when the line began, and when its stretch was last seen
  at: string
  lastAt: string
  count: number
}

export type NewQueueLogEntry = Pick<QueueLogEntry, 'repo' | 'decision'> & Partial<Pick<QueueLogEntry, 'dispatchId' | 'title' | 'reason' | 'note' | 'runner' | 'model' | 'buildId'>>

// the most lines the log holds, whatever the days say
export const queueLogCeiling = 2000

export type QueueStore = {
  // writes the lines in one transaction; a skip that repeats the last line of its item or provider extends that line instead
  log: (entries: readonly NewQueueLogEntry[]) => void
  // the repository's lines last seen within days, newest first
  entries: (repo: string, days: number) => QueueLogEntry[]
  prune: (days: number) => number
  // each work item's best place in today's ranking (the newest batch that has one), through the register lines linked to it
  ranks: () => Map<number, number>
  // the builds the queue has started from an instant on, each counted once however many sessions it took. One whose claim or worktree failed never had a process and counts for nothing; one still being started counts, so two starts at once cannot pass the daily limit
  startedSince: (ms: number) => number
}

type Row = Record<string, unknown>
const text = (value: unknown): string | null => typeof value === 'string' ? value : null
const whole = (value: unknown): number | null => value === null || value === undefined ? null : Number(value)

const toEntry = (row: Row): QueueLogEntry => ({
  id: Number(row.id),
  repo: String(row.repo),
  dispatchId: whole(row.dispatch_id),
  title: text(row.title),
  decision: String(row.decision) as QueueDecision,
  reason: text(row.reason) as QueueLogEntry['reason'],
  note: text(row.note),
  runner: text(row.runner) as RunnerName | null,
  model: text(row.model),
  buildId: whole(row.build_id),
  at: String(row.at),
  lastAt: String(row.last_at),
  count: Number(row.count),
})

export const openQueueStore = ({ db, clock, ceiling = queueLogCeiling }: { db: DatabaseSync, clock: Clock, ceiling?: number }): QueueStore => {
  const all = (sql: string, ...values: SQLInputValue[]): Row[] => db.prepare(sql).all(...values) as Row[]
  const write = (entry: NewQueueLogEntry): void => {
    const at = iso(clock.now())
    const { repo, decision, dispatchId = null, title = null, reason = null, note = null, runner = null, model = null, buildId = null } = entry
    const last = db.prepare('SELECT id, decision, reason FROM queue_log WHERE repo = ? AND dispatch_id IS ? AND runner IS ? ORDER BY id DESC LIMIT 1').get(repo, dispatchId, runner)
    if (decision === 'skipped' && last?.decision === 'skipped' && last.reason === reason) {
      db.prepare('UPDATE queue_log SET last_at = max(last_at, ?), count = count + 1, note = ?, title = coalesce(?, title) WHERE id = ?').run(at, note, title, last.id as number)
      return
    }
    db.prepare('INSERT INTO queue_log (repo, dispatch_id, title, decision, reason, note, runner, model, build_id, at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(repo, dispatchId, title, decision, reason, note, runner, model, buildId, at, at)
  }
  return {
    log: (entries) => {
      if (entries.length === 0) return
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const entry of entries) write(entry)
        db.prepare('DELETE FROM queue_log WHERE id NOT IN (SELECT id FROM queue_log ORDER BY id DESC LIMIT ?)').run(ceiling)
        db.exec('COMMIT')
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    },
    entries: (repo, days) => all('SELECT * FROM queue_log WHERE repo = ? AND last_at >= ? ORDER BY last_at DESC, id DESC', repo, iso(clock.now() - days * day)).map(toEntry),
    prune: (days) => Number(db.prepare('DELETE FROM queue_log WHERE last_at < ?').run(iso(clock.now() - days * day)).changes),
    ranks: () => new Map(all(`SELECT l.dispatch_id, MIN(t.rank) AS rank FROM today t JOIN links l ON l.kind = 'register' AND l.removed_at IS NULL AND CAST(l.ref AS INTEGER) = t.number
      WHERE t.batch_id = (SELECT MAX(batch_id) FROM today) GROUP BY l.dispatch_id`).map((row) => [Number(row.dispatch_id), Number(row.rank)])),
    startedSince: (ms) => Number(db.prepare('SELECT COUNT(*) AS count FROM builds WHERE actor = ? AND kind = \'start\' AND started_at >= ? AND (pid IS NOT NULL OR status = \'running\')').get(queueActor, new Date(ms).toISOString())?.count ?? 0),
  }
}
