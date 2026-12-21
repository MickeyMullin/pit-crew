// src/sheet.ts
// the statement of work as a sheet (section 16 of DESIGN.md, The statement of work): a CSV reader that takes quoted cells across lines, and the sow batch made from one tab of the owner's sheet through the column mapping in config.json (the sheet key). Pure: the CSV text and the mapping are arguments, and the batch made is the same for the same sheet, so posting an unchanged sheet again is a repeat that changes nothing
import { createHash } from 'node:crypto'
import type { SheetSettings } from './config.ts'
import { intakeSchema } from './intake.ts'

// a CSV that cannot be read: the message names the line where the problem starts
export class SheetError extends Error {
  override name = 'SheetError'
}

// RFC 4180 as spreadsheets write it: cells split by commas, a cell in double quotes may hold commas, line breaks, and "" for a quote, and a row ends at CRLF, LF, or CR. A quote inside a cell that did not start with one is kept as it is, and so is text after a closing quote, as spreadsheets read them. A byte-order mark at the start is dropped. A file that ends inside a quoted cell is refused
export const parseCsv = (input: string): string[][] => {
  const text = input.startsWith('﻿') ? input.slice(1) : input
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  // whether the cell began with a quote, so a quote later in it closes it
  let opened = false
  let line = 1
  let openedAt = 1
  const endCell = (): void => {
    row.push(cell)
    cell = ''
    opened = false
  }
  const endRow = (): void => {
    endCell()
    rows.push(row)
    row = []
  }
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at] as string
    if (quoted) {
      if (char === '"') {
        if (text[at + 1] === '"') {
          cell += '"'
          at += 1
        } else {
          quoted = false
        }
      } else if (char === '\r') {
        // a line break inside a cell is kept as one newline, whichever the file used
        cell += '\n'
        if (text[at + 1] === '\n') at += 1
        line += 1
      } else {
        if (char === '\n') line += 1
        cell += char
      }
      continue
    }
    if (char === '"' && cell === '' && !opened) {
      quoted = true
      opened = true
      openedAt = line
    } else if (char === ',') {
      endCell()
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && text[at + 1] === '\n') at += 1
      line += 1
      endRow()
    } else {
      cell += char
    }
  }
  if (quoted) throw new SheetError(`the quoted cell that starts on line ${openedAt} is never closed`)
  // the last row, unless the file ended with its line break
  if (cell !== '' || row.length > 0 || opened) endRow()
  return rows
}

// the default pattern for ticket keys in the free text: a project key and a number, such as ABC-12
export const defaultTicketPattern = '\\b[A-Z][A-Z0-9]+-\\d+\\b'
// a PR named in free text: #12, PR 12, PR #12, or a GitHub pull request address
const prPattern = /(?:\/pull\/|\bPRs?\s*#?|#)(\d{1,7})\b/gi

export const ticketsIn = (text: string, pattern: string = defaultTicketPattern): string[] => {
  const found = new Set<string>()
  for (const match of text.matchAll(new RegExp(pattern, 'gu'))) {
    const key = match[0].trim().toUpperCase()
    if (key !== '') found.add(key)
  }
  return [...found]
}

export const prsIn = (text: string): number[] => {
  const found = new Set<number>()
  for (const match of text.matchAll(prPattern)) {
    const number = Number(match[1])
    if (Number.isSafeInteger(number) && number > 0) found.add(number)
  }
  return [...found]
}

// the longest slug a key is cut to, well inside the batch's 200-character key
const maxSlug = 120

// a row's key: the slug of its text, lowercase letters and digits joined by single hyphens, accents dropped; text with no letter or digit at all is keyed by a hash of itself
export const slugOf = (text: string): string => {
  const slug = text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const cut = slug.slice(0, maxSlug).replace(/-+$/, '')
  return cut !== '' ? cut : `row-${createHash('sha256').update(text).digest('hex').slice(0, 12)}`
}

// a header as it is matched: trimmed, its inner spaces made one, and in any case
const headerKey = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase()

// a cell as stored: line breaks kept, the space around it dropped, and an empty cell nothing
const cellText = (value: string | undefined): string | null => {
  const text = (value ?? '').replace(/\r\n?/g, '\n').trim()
  return text === '' ? null : text
}

export type SheetItem = {
  key: string
  text: string
  group?: string | null
  detail?: string | null
  weeks?: string | null
  status?: string | null
  evidence?: string | null
  tickets?: string[]
  prs?: number[]
}

export type SheetBatch = {
  schema: typeof intakeSchema
  source: { kind: 'sow', id: string, title?: string, url?: string }
  items: SheetItem[]
}

// what was made, beside the batch: how many rows were read, and the rows left out for having no text
export type SheetRead = { batch: SheetBatch, rows: number, skipped: number[] }

const mapped = ['text', 'group', 'detail', 'weeks', 'status', 'evidence'] as const

// the sow batch from a sheet's CSV: the first row that is not empty is the header, every later row with text in the text column is an item, in the sheet's order, and a row with no text is left out and named by its line. The batch carries no date or time, so the same sheet always makes the same batch
export const sheetBatch = (csv: string, settings: SheetSettings): SheetRead => {
  const rows = parseCsv(csv)
  const blank = (row: readonly string[]): boolean => row.every((cell) => cell.trim() === '')
  const headerAt = rows.findIndex((row) => !blank(row))
  if (headerAt < 0) throw new SheetError('the file has no header row')
  const header = (rows[headerAt] as string[]).map(headerKey)
  const columnOf = (name: string, field: string): number => {
    const wanted = headerKey(name)
    const at = header.indexOf(wanted)
    if (at < 0) throw new SheetError(`sheet.columns.${field} names the column ${JSON.stringify(name)}, which the header does not have; it has ${(rows[headerAt] as string[]).filter((cell) => cell.trim() !== '').map((cell) => JSON.stringify(cell.trim())).join(', ')}`)
    if (header.indexOf(wanted, at + 1) >= 0) throw new SheetError(`sheet.columns.${field} names the column ${JSON.stringify(name)}, which the header has more than once`)
    return at
  }
  const { columns } = settings
  const at = new Map<typeof mapped[number], number>()
  for (const field of mapped) {
    const name = columns[field]
    if (name !== undefined) at.set(field, columnOf(name, field))
  }
  const refs = (columns.refs ?? []).map((name) => columnOf(name, 'refs'))
  const textAt = at.get('text') as number
  const items: SheetItem[] = []
  const skipped: number[] = []
  const used = new Map<string, number>()
  let read = 0
  rows.slice(headerAt + 1).forEach((row, index) => {
    if (blank(row)) return
    read += 1
    const text = cellText(row[textAt])
    if (text === null) {
      // the row's place in the sheet, counting the header as row 1 of the rows that are not empty
      skipped.push(headerAt + index + 2)
      return
    }
    // two rows of the same text are told apart by their order: the second is -2, the third -3
    const slug = slugOf(text)
    const seen = (used.get(slug) ?? 0) + 1
    used.set(slug, seen)
    const item: SheetItem = { key: seen === 1 ? slug : `${slug}-${seen}`, text }
    for (const field of mapped) {
      if (field === 'text') continue
      const column = at.get(field)
      if (column !== undefined) item[field] = cellText(row[column])
    }
    if (refs.length > 0) {
      const free = refs.map((column) => row[column] ?? '').join('\n')
      item.tickets = ticketsIn(free, settings.ticketPattern)
      item.prs = prsIn(free)
    }
    items.push(item)
  })
  const source: SheetBatch['source'] = { kind: 'sow', id: settings.sourceId }
  if (settings.title !== undefined) source.title = settings.title
  if (settings.url !== undefined) source.url = settings.url
  return { batch: { schema: intakeSchema, source, items }, rows: read, skipped }
}
