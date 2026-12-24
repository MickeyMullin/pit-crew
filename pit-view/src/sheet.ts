// src/sheet.ts
// the statement of work as a sheet (section 16 of DESIGN.md, The statement of work): a CSV reader that takes quoted cells across lines, and the sow batch made from one tab of the owner's sheet through the column mapping in config.json (the sheet key). Pure: the CSV text and the mapping are arguments, and the batch made is the same for the same sheet, so posting an unchanged sheet again is a repeat that changes nothing
import { createHash } from 'node:crypto'
import type { SheetPlan, SheetSettings } from './config.ts'
import { intakeSchema } from './intake.ts'
import type { SheetOwners } from './sheetowner.ts'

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
export const headerKey = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase()

// a cell as stored: line breaks kept, the space around it dropped, and an empty cell nothing
const cellText = (value: string | undefined): string | null => {
  const text = (value ?? '').replace(/\r\n?/g, '\n').trim()
  return text === '' ? null : text
}

export type SheetItem = {
  key: string
  // the number of a line stored under an earlier key form that this row is, so the line is updated in place (reconcileEarlier)
  number?: number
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

// what was made, beside the batch: how many rows were read, the rows left out for having no text, and, with a plan tab, how many deliverables with text it names and how many of them matched a row of the sheet by name
export type SheetRead = { batch: SheetBatch, rows: number, skipped: number[], plan: { deliverables: number, matched: number } | null }

const mapped = ['text', 'group', 'detail', 'weeks', 'status', 'evidence'] as const

// a CSV's rows below its header: the header is the first row that is not empty, each later row that is not empty is kept with its row in the file as the spreadsheet numbers it, and a column is found by its name, trimmed and in any case; where names the mapping in a refusal
type Table = { column: (name: string, field: string) => number, rows: { at: number, cells: string[] }[] }

const readTable = (csv: string, where: string, what: string): Table => {
  const rows = parseCsv(csv)
  const blank = (row: readonly string[]): boolean => row.every((cell) => cell.trim() === '')
  const headerAt = rows.findIndex((row) => !blank(row))
  if (headerAt < 0) throw new SheetError(`${what} has no header row`)
  const names = rows[headerAt] as string[]
  const header = names.map(headerKey)
  const column = (name: string, field: string): number => {
    const wanted = headerKey(name)
    const at = header.indexOf(wanted)
    if (at < 0) throw new SheetError(`${where}.${field} names the column ${JSON.stringify(name)}, which the header${what === 'the file' ? '' : ` of ${what}`} does not have; it has ${names.filter((cell) => cell.trim() !== '').map((cell) => JSON.stringify(cell.trim())).join(', ')}`)
    if (header.indexOf(wanted, at + 1) >= 0) throw new SheetError(`${where}.${field} names the column ${JSON.stringify(name)}, which the header${what === 'the file' ? '' : ` of ${what}`} has more than once`)
    return at
  }
  return { column, rows: rows.flatMap((cells, index) => index <= headerAt || blank(cells) ? [] : [{ at: index + 1, cells }]) }
}

// each row's key within its sheet, unique and stable: a row's key is the slug of its text, and the second and later rows of the same text add ~2, ~3, and so on in their order. A slug is only letters, digits, and hyphens, so a generated key can never be another row's own slug: adding a row named Foo 2 (foo-2) beside two rows named Foo leaves their keys foo and foo~2 as they were
export const uniqueSlugs = (texts: readonly string[]): string[] => {
  const seen = new Map<string, number>()
  return texts.map((text) => {
    const slug = slugOf(text)
    const count = (seen.get(slug) ?? 0) + 1
    seen.set(slug, count)
    return count === 1 ? slug : `${slug}~${count}`
  })
}

// a deliverable's name as two tabs are matched by it: trimmed, its inner spaces and line breaks made one space, and in any case. Punctuation counts, unlike in a slug, so API: setup and API setup are two deliverables
const nameKey = (text: string): string => headerKey(text.normalize('NFC'))

// the plan tab's text for each deliverable it names, by its name (nameKey): its mapped columns' cells, each under its column's name when there are several, a deliverable's rows in the tab's order, all as one text
const planDetails = (csv: string, plan: SheetPlan): Map<string, string> => {
  const table = readTable(csv, 'sheet.plan.columns', 'the plan file')
  const textAt = table.column(plan.columns.text, 'text')
  const detailAt = plan.columns.detail.map((name) => ({ name: name.trim(), at: table.column(name, 'detail') }))
  const details = new Map<string, string[]>()
  for (const row of table.rows) {
    const text = cellText(row.cells[textAt])
    if (text === null) continue
    const parts = detailAt.flatMap(({ name, at }) => {
      const cell = cellText(row.cells[at])
      return cell === null ? [] : [detailAt.length > 1 ? `${name}\n${cell}` : cell]
    })
    if (parts.length === 0) continue
    const name = nameKey(text)
    details.set(name, [...details.get(name) ?? [], parts.join('\n\n')])
  }
  return new Map([...details].map(([name, texts]) => [name, texts.join('\n\n')]))
}

// the sow batch from a sheet's CSV: every row with text in the text column is an item, in the sheet's order, and a row with no text is left out and named by its row. Each key is the sheet's source id, a slash, and the row's unique slug, so two sheets never share a line. With the plan tab's CSV, a row whose name a plan row has takes the plan's text as its detail. The batch carries no date or time, so the same files always make the same batch
export const sheetBatch = (csv: string, settings: SheetSettings, planCsv?: string): SheetRead => {
  const table = readTable(csv, 'sheet.columns', 'the file')
  const { columns } = settings
  const at = new Map<typeof mapped[number], number>()
  for (const field of mapped) {
    const name = columns[field]
    if (name !== undefined) at.set(field, table.column(name, field))
  }
  const refs = (columns.refs ?? []).map((name) => table.column(name, 'refs'))
  if (planCsv !== undefined && settings.plan === undefined) throw new SheetError('a plan file was given, but config.json\'s sheet key has no plan mapping (sheet.plan.columns)')
  const plan = planCsv === undefined || settings.plan === undefined ? null : planDetails(planCsv, settings.plan)
  const textAt = at.get('text') as number
  const skipped: number[] = []
  const kept = table.rows.flatMap((row) => {
    const text = cellText(row.cells[textAt])
    if (text === null) {
      skipped.push(row.at)
      return []
    }
    return [{ row: row.cells, text }]
  })
  const slugs = uniqueSlugs(kept.map(({ text }) => text))
  const matched = new Set<string>()
  const items = kept.map(({ row, text }, index): SheetItem => {
    const item: SheetItem = { key: `${settings.sourceId}/${slugs[index] as string}`, text }
    for (const field of mapped) {
      if (field === 'text') continue
      const column = at.get(field)
      if (column !== undefined) item[field] = cellText(row[column])
    }
    const planned = plan?.get(nameKey(text))
    if (planned !== undefined) {
      item.detail = planned
      matched.add(nameKey(text))
    }
    if (refs.length > 0) {
      const free = refs.map((column) => row[column] ?? '').join('\n')
      item.tickets = ticketsIn(free, settings.ticketPattern)
      item.prs = prsIn(free)
    }
    return item
  })
  const source: SheetBatch['source'] = { kind: 'sow', id: settings.sourceId }
  if (settings.title !== undefined) source.title = settings.title
  if (settings.url !== undefined) source.url = settings.url
  return { batch: { schema: intakeSchema, source, items }, rows: table.rows.length, skipped, plan: plan === null ? null : { deliverables: plan.size, matched: matched.size } }
}

// a sow line as the work store holds it, for reconcileEarlier
export type StoredSheetLine = { number: number, key: string, text: string | null, mergedInto: number | null }

// where a batch made by hand from the sheet cut its slugs
const handSlug = 60

// whether a stored key is an earlier form of a row's key: the bare slug, the slug with -2, -3 for a repeated name (both from builds before keys led with the source id), or either after sow/ (the form of a batch made by hand from the sheet, which cut a longer slug at 60 characters), and never a key of this form, which leads with a source id and a slash
export const isEarlierKey = (key: string, slug: string): boolean => {
  const byHand = key.startsWith('sow/')
  const rest = byHand ? key.slice('sow/'.length) : key
  const cut = slug.slice(0, handSlug)
  // a slug is only letters, digits, and hyphens, so it is compared as text; a cut that fell on a hyphen may have kept it or dropped it
  const forms = byHand ? [slug, cut, cut.replace(/-+$/, '')] : [slug]
  return forms.some((form) => rest === form || (rest.startsWith(`${form}-`) && /^\d+$/.test(rest.slice(form.length + 1))))
}

// the rows whose key is not on file and that are a line this sheet took, or may take, under an earlier key form. First the line the sheet's own batches last named by that very key (owners, from the stored batches), wherever a merge has since put it. Then, for the rest, the line of the same name, as slugs, whose key is an earlier form of the row's and which no other sheet has taken, a row first taking the line whose text is its own name (nameKey), and then the nth row left taking the nth such line left by number. Each such row is sent with the line's number, so the intake updates the line in place, with its number and links, rather than making a second line, and no line is given to two rows of a batch. known is every sow key the store answers to, a line's own and those a merge handed it, each with its line. Returns how many rows were matched
export const reconcileEarlier = (batch: SheetBatch, lines: readonly StoredSheetLine[], known: ReadonlyMap<string, number>, owners: Pick<SheetOwners, 'lineOf' | 'mayUpdate'>): number => {
  const { id } = batch.source
  const used = new Set(batch.items.flatMap((item) => known.get(item.key) ?? []))
  const unknown = batch.items.filter((item) => !known.has(item.key))
  let matched = 0
  const give = (item: SheetItem, number: number): void => {
    item.number = number
    used.add(number)
    matched += 1
  }
  for (const item of unknown) {
    const number = owners.lineOf(item.key)
    if (number !== undefined && !used.has(number)) give(item, number)
  }
  const candidates = new Map<string, StoredSheetLine[]>()
  for (const line of [...lines].sort((a, b) => a.number - b.number)) {
    if (line.mergedInto !== null || line.text === null || line.key.startsWith(`${id}/`)) continue
    if (used.has(line.number) || !owners.mayUpdate(id, line.number)) continue
    const slug = slugOf(line.text)
    if (!isEarlierKey(line.key, slug)) continue
    candidates.set(slug, [...candidates.get(slug) ?? [], line])
  }
  // two names that differ only in punctuation share a slug, so the line of the very name goes first, whatever order the rows are in now
  for (const sameName of [true, false]) {
    for (const item of unknown) {
      if (item.number !== undefined) continue
      const lines = candidates.get(slugOf(item.text)) ?? []
      const at = sameName ? lines.findIndex((line) => nameKey(line.text ?? '') === nameKey(item.text)) : 0
      const [line] = at < 0 ? [] : lines.splice(at, 1)
      if (line !== undefined) give(item, line.number)
    }
  }
  return matched
}
