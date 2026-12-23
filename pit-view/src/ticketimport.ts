// src/ticketimport.ts
// the CSV import (section 16 of DESIGN.md, The CSV import): a CSV exported from Jira read by its headers' names, its tickets written into the work store's tickets table beside the intake's and the Jira reader's, the newer of two readings of a ticket standing, and what the latest import held, which marks the tickets it did not. A file is read whole before anything is written, so one that is refused changes nothing
import type { DatabaseSync } from 'node:sqlite'
import type { Clock } from './config.ts'
import { transaction } from './intake.ts'
import { jiraSource, ticketKey } from './jira.ts'
import { headerKey, parseCsv, SheetError } from './sheet.ts'
import { instantAt, parseDayKey } from './time.ts'

// the source a ticket written by an import is stored under, beside the intake's source kinds and the Jira reader's
export const csvSource = 'jira-csv'
// the largest file taken: an export of 500 tickets with long descriptions is several megabytes
export const maxImportBytes = 16 * 1024 * 1024
// the longest a cell that is stored may be, as an intake batch's fields are held to
const maxSummary = 20_000
const maxCell = 200

// a file that is not a usable export: the message says why, and nothing was written
export class TicketImportError extends Error {
  override name = 'TicketImportError'
}

// a ticket as an export holds it; undated is true when its Updated cell holds something that cannot be read as a time
export type ExportTicket = { key: string, summary: string | null, status: string | null, statusCategory: string | null, assignee: string | null, parent: string | null, updated: string | null, undated: boolean }

// what an import did: the tickets the file held, how many of them were new, replaced, and kept as they were because what was stored is newer, how many tickets of earlier imports it lacks, and how many had an Updated that could not be read
export type ImportResult = { importedAt: string, tickets: number, added: number, updated: number, kept: number, missing: number, undated: number }

// the latest import, the tickets of earlier ones it lacks, and the name the export gives the viewer
export type CsvState = { latest: { importedAt: string, tickets: number } | null, missing: ReadonlySet<string>, viewer: string | null }

const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
// 22/Dec/26 3:45 PM, as Jira writes a time, with a year of two digits or four and a clock of 12 hours or 24
const jiraTime = /^(\d{1,2})\/([a-z]{3})\/(\d{4}|\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap]m))?$/i
// 2026-12-22, alone or with a time, which may name its offset
const isoTime = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?\s*(?:(Z)|([+-])(\d{2}):?(\d{2}))?)?$/i

// a time in an export as ISO 8601 in UTC, or null when it is not one. A time that names no offset is read in timeZone, the machine's, since the export does not say whose it is
export const exportTime = (text: string, timeZone: string): string | null => {
  const jira = jiraTime.exec(text.trim())
  const iso = jira === null ? isoTime.exec(text.trim()) : null
  const parts = jira ?? iso
  if (parts === null) return null
  const number = (at: number): number => Number(parts[at] ?? 0)
  const two = (value: number): string => String(value).padStart(2, '0')
  const month = jira === null ? number(2) : months.indexOf((jira[2] as string).toLowerCase()) + 1
  const year = jira === null ? number(1) : jira[3]?.length === 2 ? 2000 + number(3) : number(3)
  const date = parseDayKey(`${year}-${two(month)}-${two(jira === null ? number(3) : number(1))}`)
  let hours = number(4)
  const half = jira?.[7]?.toLowerCase()
  if (half !== undefined) {
    if (hours < 1 || hours > 12) return null
    hours = hours % 12 + (half === 'pm' ? 12 : 0)
  }
  if (date === null || hours > 23 || number(5) > 59 || number(6) > 59) return null
  const past = number(6) * 1000 + (iso === null ? 0 : Number((iso[7] ?? '').padEnd(3, '0')))
  const minutes = hours * 60 + number(5)
  if (iso?.[8] === undefined && iso?.[9] === undefined) return new Date(instantAt(date, minutes, timeZone) + past).toISOString()
  const offset = iso[9] === undefined ? 0 : (iso[9] === '-' ? -1 : 1) * (number(10) * 60 + number(11))
  return new Date(Date.UTC(date.year, date.month - 1, date.day) + (minutes - offset) * 60_000 + past).toISOString()
}

// Jira's names for its three status categories, as the keys the reader and the intake's batches store; any other name is stored as none, so the status's own words decide whether the ticket is done
const categories = new Map([['to do', 'new'], ['new', 'new'], ['in progress', 'indeterminate'], ['indeterminate', 'indeterminate'], ['done', 'done']])

const required = ['Issue key', 'Summary', 'Status'] as const
const optional = ['Status category', 'Assignee', 'Parent key', 'Updated'] as const
type Column = typeof required[number] | typeof optional[number]

const listed = (names: readonly string[]): string => names.length < 3 ? names.join(' or ') : `${names.slice(0, -1).join(', ')}, or ${names.at(-1) ?? ''}`

// the tickets of an export, in its order. The header is the first row; a column is found by its name, trimmed and in any case, a repeated name by its first column, and every other column is ignored. Rows are numbered as a spreadsheet numbers them
export const parseExport = (csv: string, timeZone: string): ExportTicket[] => {
  let rows: string[][]
  try {
    rows = parseCsv(csv)
  } catch (error) {
    if (error instanceof SheetError) throw new TicketImportError(`the file cannot be read as CSV: ${error.message}`)
    throw error
  }
  const [names, ...below] = rows
  if (names === undefined) throw new TicketImportError('the file is empty')
  const header = names.map(headerKey)
  const missing = required.filter((name) => !header.includes(headerKey(name)))
  if (missing.length > 0) throw new TicketImportError(`the file has no ${listed(missing)} column, so it is not a Jira export Pit View can use`)
  const columns = new Map<Column, number>([...required, ...optional].map((name) => [name, header.indexOf(headerKey(name))]))
  const seen = new Set<string>()
  const tickets = below.flatMap((cells, index): ExportTicket[] => {
    if (cells.every((cell) => cell.trim() === '')) return []
    const row = `row ${index + 2}`
    const cell = (name: Column, max = maxCell): string | null => {
      const at = columns.get(name) ?? -1
      if (at < 0) return null
      const value = cells[at]
      if (value === undefined) throw new TicketImportError(`${row} ends before its ${name} column, so the file may be cut short`)
      const text = value.trim()
      if (text.length > max) throw new TicketImportError(`${row} has a ${name} longer than ${max} characters`)
      return text === '' ? null : text
    }
    const key = cell('Issue key')?.toUpperCase() ?? ''
    if (!ticketKey.test(key)) throw new TicketImportError(`${row} has an Issue key that is not a ticket key such as ABC-12`)
    if (seen.has(key)) throw new TicketImportError(`${row} repeats ${key}, which an earlier row holds`)
    seen.add(key)
    const parent = cell('Parent key')?.toUpperCase() ?? ''
    const updated = cell('Updated')
    const at = updated === null ? null : exportTime(updated, timeZone)
    return [{
      key,
      summary: cell('Summary', maxSummary),
      status: cell('Status'),
      statusCategory: categories.get(cell('Status category')?.toLowerCase() ?? '') ?? null,
      assignee: cell('Assignee'),
      parent: ticketKey.test(parent) ? parent : null,
      updated: at,
      undated: updated !== null && at === null,
    }]
  })
  if (tickets.length === 0) throw new TicketImportError('the file has no tickets below its header')
  return tickets
}

// whether what is stored of a ticket is newer than the export's: a row the Jira reader wrote, when it was read after the export's Updated or the export gives none; any other row, when its own Updated is later
const isNewer = (row: Record<string, unknown>, updated: string | null): boolean => {
  if (row.source === jiraSource) return updated === null || Date.parse(String(row.fetched_at)) > Date.parse(updated)
  return updated !== null && row.updated !== null && Date.parse(String(row.updated)) > Date.parse(updated)
}

// writes an export's tickets in one transaction, and which import last held each. A ticket the export does not hold is left as it is
export const importTickets = ({ db, clock, tickets, actor }: { db: DatabaseSync, clock: Clock, tickets: readonly ExportTicket[], actor: string }): ImportResult => transaction(db, () => {
  const importedAt = new Date(clock.now()).toISOString()
  const id = Number(db.prepare('INSERT INTO csv_imports (imported_at, actor, tickets) VALUES (?, ?, ?)').run(importedAt, actor, tickets.length).lastInsertRowid)
  const stored = db.prepare('SELECT source, url, updated, fetched_at FROM tickets WHERE key = ?')
  const write = db.prepare('INSERT OR REPLACE INTO tickets (key, summary, status, status_category, assignee, parent_key, url, updated, fetched_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const held = db.prepare('INSERT OR REPLACE INTO csv_tickets (key, import_id) VALUES (?, ?)')
  let added = 0
  let kept = 0
  for (const ticket of tickets) {
    held.run(ticket.key, id)
    const row = stored.get(ticket.key)
    if (row === undefined) added += 1
    else if (isNewer(row, ticket.updated)) {
      kept += 1
      continue
    }
    // the export has no address, so one stored before is kept
    write.run(ticket.key, ticket.summary, ticket.status, ticket.statusCategory, ticket.assignee, ticket.parent, row?.url ?? null, ticket.updated, importedAt, csvSource)
  }
  const missing = Number(db.prepare('SELECT COUNT(*) AS n FROM csv_tickets WHERE import_id < ?').get(id)?.n)
  return { importedAt, tickets: tickets.length, added, updated: tickets.length - added - kept, kept, missing, undated: tickets.filter((ticket) => ticket.undated).length }
})

export const csvState = (db: DatabaseSync): CsvState => {
  const latest = db.prepare('SELECT id, imported_at, tickets FROM csv_imports ORDER BY id DESC LIMIT 1').get()
  const viewer = db.prepare('SELECT name FROM csv_viewer WHERE id = 1').get()
  return {
    latest: latest === undefined ? null : { importedAt: String(latest.imported_at), tickets: Number(latest.tickets) },
    missing: new Set(latest === undefined ? [] : db.prepare('SELECT key FROM csv_tickets WHERE import_id < ? ORDER BY key').all(Number(latest.id)).map((row) => String(row.key))),
    viewer: viewer === undefined ? null : String(viewer.name),
  }
}

// the name the export gives the viewer, or null to forget it
export const setCsvViewer = (db: DatabaseSync, name: string | null): void => {
  if (name === null) db.prepare('DELETE FROM csv_viewer').run()
  else db.prepare('INSERT OR REPLACE INTO csv_viewer (id, name) VALUES (1, ?)').run(name.trim())
}

// the name in { "name": "..." }, or null in { "name": null }, or the refusal of anything else
export const viewerNameOf = (body: unknown): string | null => {
  const usage = `send { "name": "..." }, the assignee's name as the export has it, 1 to ${maxCell} characters, or { "name": null }`
  if (typeof body !== 'object' || body === null || !('name' in body) || Object.keys(body).length !== 1) throw new TicketImportError(usage)
  const { name } = body
  if (name === null) return null
  if (typeof name !== 'string' || name.trim() === '' || name.length > maxCell) throw new TicketImportError(usage)
  return name.trim()
}
