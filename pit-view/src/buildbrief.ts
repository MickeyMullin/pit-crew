// src/buildbrief.ts
// the brief of a work item (section 13 of DESIGN.md, Builds, The brief) made from its Dispatch task as just read, and the register lines and ticket the work store has for it: what a build's sessions are handed, and what the Start panel's Copy prompt holds
import type { DatabaseSync } from 'node:sqlite'
import { briefText } from './build.ts'
import type { BriefLine, BriefTicket } from './build.ts'
import type { Config, WorkSettings } from './config.ts'
import type { DispatchTask, TaskDetail } from './dispatch.ts'

const linesOf = (db: DatabaseSync, dispatchId: number): BriefLine[] =>
  db.prepare(`SELECT r.number, r.source_kind, r.text, r.detail, r.source_url FROM links l JOIN register r ON r.number = CAST(l.ref AS INTEGER)
    WHERE l.dispatch_id = ? AND l.kind = 'register' AND l.removed_at IS NULL ORDER BY r.number`).all(dispatchId).map((row) => ({
    number: Number(row.number),
    sourceKind: String(row.source_kind),
    text: row.text === null ? null : String(row.text),
    detail: row.detail === null ? null : String(row.detail),
    sourceUrl: row.source_url === null ? null : String(row.source_url),
  }))

const ticketOf = (db: DatabaseSync, task: DispatchTask): BriefTicket | null => {
  const key = task.externalTicket?.key ?? null
  if (key === null) return null
  const row = db.prepare('SELECT summary, status, url FROM tickets WHERE key = ? COLLATE NOCASE').get(key)
  const text = (name: string): string | null => typeof row?.[name] === 'string' ? row[name] : null
  return { key, summary: text('summary'), status: text('status'), url: text('url') ?? task.externalTicket?.url ?? null }
}

// the task's page on the board: at the address people open it, when the config names one apart from the API's
export const taskUrlOf = (config: Pick<Config, 'dispatchUrl'>, work: WorkSettings, dispatchId: number): string =>
  `${(config.dispatchUrl ?? work.dispatchUrl).replace(/\/+$/, '')}/tasks/${dispatchId}`

export const taskBrief = (db: DatabaseSync, config: Pick<Config, 'dispatchUrl'>, work: WorkSettings, { task, checklist }: Pick<TaskDetail, 'task' | 'checklist'>): string => briefText({
  task: { id: task.id, title: task.title, kind: task.kind, body: task.body, url: taskUrlOf(config, work, task.id) },
  checklist,
  register: linesOf(db, task.id),
  ticket: ticketOf(db, task),
  constraints: work.constraints ?? null,
})
