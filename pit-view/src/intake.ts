// src/intake.ts
// intake and the register (section 16 of DESIGN.md): a pit-view/intake@1 batch checked as plain data, its lines numbered for good in the work store, its ranking and ticket snapshot stored beside them, and the reads the API answers from. Nothing in a batch is run or obeyed: every string is stored as given and handed back as JSON
import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'
import type { Clock } from './config.ts'
import { readSheetOwners } from './sheetowner.ts'
import { rowStands } from './tickettime.ts'

export const intakeSchema = 'pit-view/intake@1'
export const sourceKinds = ['meeting', 'sow', 'jira', 'research', 'planner'] as const
export type SourceKind = typeof sourceKinds[number]

// the request header that says when the sheet a sow batch was made from was read
export const sheetReadHeader = 'x-pit-view-sheet-read-at'

// a batch that is not a pit-view/intake@1 batch, a line that does not exist, or a request that cannot be applied: the message says which and where, and nothing was written
export class IntakeError extends Error {
  override name = 'IntakeError'
  status: number
  constructor (message: string, status = 400) {
    super(message)
    this.status = status
  }
}

// a copy of a sheet not read after the one last taken, which would undo it: nothing was written
export class OlderSheetError extends IntakeError {
  override name = 'OlderSheetError'
  constructor (message: string) {
    super(message, 409)
  }
}

export type IntakeItem = {
  key: string
  number: number | null
  // each field below is absent when the item leaves it out, which keeps what the line holds; null clears it
  text?: string | null
  owner?: string | null
  askedBy?: string | null
  due?: string | null
  status?: string | null
  verdict?: string | null
  evidence?: string | null
  sourceUrl?: string | null
  group?: string | null
  detail?: string | null
  weeks?: string | null
  tickets?: string[]
  prs?: number[]
}

export type IntakeTicket = { key: string, summary: string | null, status: string | null, statusCategory: string | null, assignee: string | null, parent: string | null, url: string | null, updated: string | null }

export type IntakeBatch = {
  source: { kind: SourceKind, id: string, title: string | null, url: string | null, date: string | null }
  window: { from: string | null, to: string | null }
  items: IntakeItem[]
  today: { key: string | null, number: number | null, why: string | null }[] | null
  tickets: IntakeTicket[]
}

// what a batch answers: its id, whether it was a repeat, every item's key with its number, and which numbers it added and which it updated
export type BatchResult = { batch: number, repeat: boolean, numbers: Record<string, number>, added: number[], updated: number[], tickets: number }

export type RegisterLine = {
  number: number
  sourceKind: string
  key: string
  text: string | null
  owner: string | null
  askedBy: string | null
  due: string | null
  status: string | null
  // what the newest research batch that named the line found: a verdict and the evidence it rests on, written together and by research alone
  verdict: string | null
  evidence: string | null
  // the verdict and evidence the line's source states, such as the sheet's Evidence cell, which no research batch touches
  statedVerdict: string | null
  statedEvidence: string | null
  sourceUrl: string | null
  group: string | null
  detail: string | null
  weeks: string | null
  tickets: string[]
  prs: number[]
  firstBatch: number | null
  lastBatch: number | null
  dismissedAt: string | null
  dismissedWhy: string | null
  dismissedBy: string | null
  // the line this one was merged into by the Inbox (a renamed copy of it), or null
  mergedInto: number | null
}

export type BatchSummary = { id: number, sourceKind: string, sourceId: string, title: string | null, url: string | null, windowFrom: string | null, windowTo: string | null, receivedAt: string | null, actor: string | null, payloadSha: string, items: number, numbers: Record<string, number> }

export type StoredTicket = IntakeTicket & { fetchedAt: string | null, source: string | null }

export type RegisterFilter = { source?: string, status?: string, dismissed?: boolean }

export type Intake = {
  // stores a batch, or answers the stored result of the same one; actor is who sent it: a token's name, page, or inbox
  // readAt is when the caller read the sheet a sow batch was made from, in milliseconds, and now when it is not said; no other source uses it. doubted says that time may be wrong, being well ahead of the clock, so it can only show the copy to be older
  importBatch: (body: unknown, actor: string, readAt?: number, doubted?: boolean) => BatchResult
  listBatches: (limit: number) => BatchSummary[]
  register: (filter: RegisterFilter) => { lines: RegisterLine[], today: { batch: number, items: { rank: number, number: number, why: string | null }[] } | null }
  patchLine: (number: number, body: unknown, actor: string) => RegisterLine
  tickets: () => StoredTicket[]
}

const maxKey = 200
const maxText = 20_000
const maxItems = 5_000
const maxList = 100

type Fields = Record<string, unknown>

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)

// an object with no key beyond those named, or the error naming the first that is not
const objectAt = (value: unknown, where: string, allowed: readonly string[]): Fields => {
  if (!isObject(value)) throw new IntakeError(`${where} must be an object`)
  const extra = Object.keys(value).find((key) => !allowed.includes(key))
  if (extra !== undefined) throw new IntakeError(`${where} has a field this schema does not know: ${JSON.stringify(extra.slice(0, maxKey))}`)
  return value
}

const stringAt = (value: unknown, where: string, max = maxText): string => {
  if (typeof value !== 'string') throw new IntakeError(`${where} must be a string`)
  if (value.length > max) throw new IntakeError(`${where} is longer than ${max} characters`)
  return value
}

const keyAt = (value: unknown, where: string): string => {
  const key = stringAt(value, where, maxKey)
  if (key.trim() === '') throw new IntakeError(`${where} must not be empty`)
  return key
}

const optionalString = (value: unknown, where: string, max = maxText): string | null => value === undefined || value === null ? null : stringAt(value, where, max)

// a link the page may later render: http or https, and nothing else, so no javascript: or data: address is ever stored
const urlAt = (value: unknown, where: string): string | null => {
  const text = optionalString(value, where, 2_000)
  if (text === null) return null
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    throw new IntakeError(`${where} is not a URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new IntakeError(`${where} must be an http or https URL`)
  return text
}

const numberAt = (value: unknown, where: string): number | null => {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new IntakeError(`${where} must be a positive whole number or null`)
  return value
}

const listAt = <T>(value: unknown, where: string, each: (item: unknown, at: string) => T, max: number): T[] => {
  if (!Array.isArray(value)) throw new IntakeError(`${where} must be a list`)
  if (value.length > max) throw new IntakeError(`${where} has more than ${max} entries`)
  return value.map((item, index) => each(item, `${where}[${index}]`))
}

const itemFields = ['key', 'number', 'text', 'owner', 'askedBy', 'due', 'status', 'verdict', 'evidence', 'sourceUrl', 'group', 'detail', 'weeks', 'tickets', 'prs'] as const
const textFields = ['text', 'owner', 'askedBy', 'due', 'status', 'verdict', 'evidence', 'group', 'detail'] as const

const parseItem = (value: unknown, where: string): IntakeItem => {
  const raw = objectAt(value, where, itemFields)
  const item: IntakeItem = { key: keyAt(raw.key, `${where}.key`), number: numberAt(raw.number, `${where}.number`) }
  for (const field of textFields) {
    if (field in raw) item[field] = optionalString(raw[field], `${where}.${field}`)
  }
  if ('sourceUrl' in raw) item.sourceUrl = urlAt(raw.sourceUrl, `${where}.sourceUrl`)
  if ('weeks' in raw) {
    // a sheet's Week(s) cell is text such as 3-4, or a bare number
    item.weeks = typeof raw.weeks === 'number' && Number.isFinite(raw.weeks) ? String(raw.weeks) : optionalString(raw.weeks, `${where}.weeks`, maxKey)
  }
  if ('tickets' in raw) item.tickets = raw.tickets === null ? [] : listAt(raw.tickets, `${where}.tickets`, (key, at) => keyAt(key, at), maxList)
  if ('prs' in raw) {
    item.prs = raw.prs === null ? [] : listAt(raw.prs, `${where}.prs`, (number, at) => {
      const parsed = numberAt(number, at)
      if (parsed === null) throw new IntakeError(`${at} must be a PR number`)
      return parsed
    }, maxList)
  }
  return item
}

const parseTicket = (value: unknown, where: string): IntakeTicket => {
  const raw = objectAt(value, where, ['key', 'summary', 'status', 'statusCategory', 'assignee', 'parent', 'url', 'updated'])
  return {
    key: keyAt(raw.key, `${where}.key`),
    summary: optionalString(raw.summary, `${where}.summary`),
    status: optionalString(raw.status, `${where}.status`, maxKey),
    statusCategory: optionalString(raw.statusCategory, `${where}.statusCategory`, maxKey),
    assignee: optionalString(raw.assignee, `${where}.assignee`, maxKey),
    parent: raw.parent === undefined || raw.parent === null ? null : keyAt(raw.parent, `${where}.parent`),
    url: urlAt(raw.url, `${where}.url`),
    updated: optionalString(raw.updated, `${where}.updated`, maxKey),
  }
}

// a pit-view/intake@1 batch, checked field by field; anything else is refused whole with the path of the first problem
export const parseBatch = (body: unknown): IntakeBatch => {
  const raw = objectAt(body, 'the batch', ['schema', 'source', 'window', 'items', 'today', 'tickets'])
  if (raw.schema !== intakeSchema) throw new IntakeError(`the batch's schema must be ${JSON.stringify(intakeSchema)}`)
  const source = objectAt(raw.source, 'source', ['kind', 'id', 'title', 'url', 'date'])
  if (!sourceKinds.includes(source.kind as SourceKind)) throw new IntakeError(`source.kind must be one of ${sourceKinds.join(', ')}`)
  const window = raw.window === undefined || raw.window === null ? {} : objectAt(raw.window, 'window', ['from', 'to'])
  const items = raw.items === undefined ? [] : listAt(raw.items, 'items', parseItem, maxItems)
  const keys = new Set<string>()
  const numbers = new Set<number>()
  items.forEach((item, index) => {
    if (keys.has(item.key)) throw new IntakeError(`items[${index}].key repeats a key earlier in the batch`)
    keys.add(item.key)
    if (item.number !== null && numbers.has(item.number)) throw new IntakeError(`items[${index}].number repeats a number earlier in the batch`)
    if (item.number !== null) numbers.add(item.number)
  })
  const today = raw.today === undefined || raw.today === null ? null : listAt(raw.today, 'today', (entry, where) => {
    const fields = objectAt(entry, where, ['key', 'number', 'why'])
    const key = fields.key === undefined || fields.key === null ? null : keyAt(fields.key, `${where}.key`)
    const number = numberAt(fields.number, `${where}.number`)
    if (key === null && number === null) throw new IntakeError(`${where} must name a key or a number`)
    return { key, number, why: optionalString(fields.why, `${where}.why`) }
  }, maxItems)
  const tickets = raw.tickets === undefined || raw.tickets === null ? [] : listAt(raw.tickets, 'tickets', parseTicket, maxItems)
  const ticketKeys = new Set<string>()
  tickets.forEach((ticket, index) => {
    if (ticketKeys.has(ticket.key)) throw new IntakeError(`tickets[${index}].key repeats a ticket earlier in the batch`)
    ticketKeys.add(ticket.key)
  })
  return {
    source: { kind: source.kind as SourceKind, id: keyAt(source.id, 'source.id'), title: optionalString(source.title, 'source.title'), url: urlAt(source.url, 'source.url'), date: optionalString(source.date, 'source.date', maxKey) },
    window: { from: optionalString(window.from, 'window.from', maxKey), to: optionalString(window.to, 'window.to', maxKey) },
    items,
    today,
    tickets,
  }
}

// JSON with every object's keys in order, so the same batch hashes the same however its keys were ordered or spaced
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  return JSON.stringify(value)
}

// the hash a sheet's payload is stored under when it arrives again after a different one: the payload's own, an @, and the batch it follows, so it is a new row beside the first and still says which payload it is
const resentSha = (sha: string, after: number): string => `${sha}@${after}`
const shaOfStored = (stored: string): string => stored.split('@')[0] as string

export const payloadShaOf = (body: unknown): string => createHash('sha256').update(canonical(body)).digest('hex')

// the fields written the same way whatever sent them; a verdict and its evidence go by who did (findingsOf, below)
const plainFields = ['text', 'owner', 'askedBy', 'due', 'status', 'group', 'detail', 'sourceUrl', 'weeks'] as const

const columnOf: Record<typeof plainFields[number], string> = {
  text: 'text',
  owner: 'owner',
  askedBy: 'asked_by',
  due: 'due',
  status: 'status',
  sourceUrl: 'source_url',
  group: 'group_name',
  detail: 'detail',
  weeks: 'weeks',
}

const text = (value: unknown): string | null => value === null || value === undefined ? null : String(value)
const integer = (value: unknown): number | null => value === null || value === undefined ? null : Number(value)

const jsonList = <T>(value: unknown): T[] => {
  if (typeof value !== 'string') return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed as T[] : []
  } catch {
    return []
  }
}

export const lineOf = (row: Fields): RegisterLine => ({
  number: Number(row.number),
  sourceKind: String(row.source_kind),
  key: String(row.ext_key),
  text: text(row.text),
  owner: text(row.owner),
  askedBy: text(row.asked_by),
  due: text(row.due),
  status: text(row.status),
  verdict: text(row.research_verdict),
  evidence: text(row.research_evidence),
  statedVerdict: text(row.stated_verdict),
  statedEvidence: text(row.stated_evidence),
  sourceUrl: text(row.source_url),
  group: text(row.group_name),
  detail: text(row.detail),
  weeks: text(row.weeks),
  tickets: jsonList<string>(row.tickets),
  prs: jsonList<number>(row.prs),
  firstBatch: integer(row.first_batch),
  lastBatch: integer(row.last_batch),
  dismissedAt: text(row.dismissed_at),
  dismissedWhy: text(row.dismissed_why),
  dismissedBy: text(row.dismissed_by),
  mergedInto: integer(row.merged_into),
})

export const transaction = <T>(db: DatabaseSync, work: () => T): T => {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

// an item's verdict and evidence, as the columns its batch's kind writes (section 16 of DESIGN.md, Two writers of a verdict). A research batch replaces its pair whole, so a verdict never stands with evidence it does not rest on; any other source writes what it states, each field it gives
const findingsOf = (kind: SourceKind, { verdict, evidence }: IntakeItem): [string, SQLInputValue][] => {
  if (kind === 'research') return verdict === undefined && evidence === undefined ? [] : [['research_verdict', verdict ?? null], ['research_evidence', evidence ?? null]]
  const pairs: [string, SQLInputValue][] = []
  if (verdict !== undefined) pairs.push(['stated_verdict', verdict])
  if (evidence !== undefined) pairs.push(['stated_evidence', evidence])
  return pairs
}

// the item's fields that were given, as columns and values
const assignments = (kind: SourceKind, item: IntakeItem): [string, SQLInputValue][] => {
  const pairs = findingsOf(kind, item)
  for (const field of plainFields) {
    const value = item[field]
    if (value !== undefined) pairs.push([columnOf[field], value])
  }
  if (item.tickets !== undefined) pairs.push(['tickets', JSON.stringify(item.tickets)])
  if (item.prs !== undefined) pairs.push(['prs', JSON.stringify(item.prs)])
  return pairs
}

// when the copy of a sheet last taken was read, in milliseconds, or null when none was: the time kept for its source id, or, for a sheet last taken before those were kept (or a store from before them), when its newest batch arrived
export const lastSheetRead = (db: DatabaseSync, sourceId: string): number | null => {
  const has = (table: string): boolean => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined
  const at = (has('sheet_reads') ? text(db.prepare('SELECT read_at FROM sheet_reads WHERE source_id = ?').get(sourceId)?.read_at) : null)
    ?? (has('intake_batches') ? text(db.prepare("SELECT received_at FROM intake_batches WHERE source_kind = 'sow' AND source_id = ? ORDER BY id DESC LIMIT 1").get(sourceId)?.received_at) : null)
  return at === null ? null : Date.parse(at)
}

export const openIntake = ({ db, clock, timeZone }: { db: DatabaseSync, clock: Clock, timeZone: string }): Intake => {
  const byNumber = db.prepare('SELECT * FROM register WHERE number = ?')
  const ownKey = db.prepare('SELECT * FROM register WHERE source_kind = ? AND ext_key = ?')
  const formerKey = db.prepare('SELECT register.* FROM register_keys JOIN register ON register.number = register_keys.number WHERE register_keys.source_kind = ? AND register_keys.ext_key = ?')
  // the line a key names for its source: the line holding it, else the line it was handed to by a merge (The Inbox and promotion), so a former key never makes a second line
  const byKey = { get: (kind: string, key: string): Record<string, SQLOutputValue> | undefined => ownKey.get(kind, key) ?? formerKey.get(kind, key) }
  const repeatOf = db.prepare('SELECT id, result FROM intake_batches WHERE source_kind = ? AND source_id = ? AND payload_sha = ?')

  const newestOf = db.prepare('SELECT id, payload_sha, result FROM intake_batches WHERE source_kind = ? AND source_id = ? ORDER BY id DESC LIMIT 1')

  const noteRead = db.prepare('INSERT INTO sheet_reads (source_id, read_at) VALUES (?, ?) ON CONFLICT (source_id) DO UPDATE SET read_at = excluded.read_at WHERE excluded.read_at > sheet_reads.read_at')

  const updateLine = (kind: SourceKind, number: number, item: IntakeItem, batch: number): void => {
    const pairs = assignments(kind, item)
    pairs.push(['last_batch', batch])
    db.prepare(`UPDATE register SET ${pairs.map(([column]) => `${column} = ?`).join(', ')} WHERE number = ?`).run(...pairs.map(([, value]) => value), number)
  }

  // a new line under the number given, or under the next number the store has never assigned when none is
  const insertLine = (kind: SourceKind, item: IntakeItem, batch: number, sourceUrl: string | null): number => {
    const pairs = assignments(kind, item)
    if (item.sourceUrl === undefined && sourceUrl !== null) pairs.push(['source_url', sourceUrl])
    if (item.status === undefined) pairs.push(['status', 'open'])
    pairs.push(['source_kind', kind], ['ext_key', item.key], ['first_batch', batch], ['last_batch', batch])
    if (item.number !== null) pairs.push(['number', item.number])
    const result = db.prepare(`INSERT INTO register (${pairs.map(([column]) => column).join(', ')}) VALUES (${pairs.map(() => '?').join(', ')})`).run(...pairs.map(([, value]) => value))
    return Number(result.lastInsertRowid)
  }

  const importBatch = (body: unknown, actor: string, readAt?: number, doubted = false): BatchResult => {
    const batch = parseBatch(body)
    const sha = payloadShaOf(body)
    const { kind } = batch.source
    return transaction(db, () => {
      // a sow batch is the whole sheet as it is now, so only the sheet's newest batch sent again is a repeat: one that matches an older batch is a sheet changed back, and is applied. For any other source, a payload ever seen is a repeat
      const newest = kind === 'sow' ? newestOf.get(kind, batch.source.id) : undefined
      const known = repeatOf.get(kind, batch.source.id, sha)
      const seen = kind !== 'sow' ? known : newest !== undefined && shaOfStored(String(newest.payload_sha)) === sha ? newest : undefined
      const storedSha = known !== undefined && newest !== undefined ? resentSha(sha, Number(newest.id)) : sha
      if (kind === 'sow') {
        // copies of one sheet arrive through two doors and in any order, so the time each was read says which is newer, never the order they came in. A repeat is noted too, since it says the sheet is still so. A time said is taken as said however far ahead of the clock it is, since after the clock is set back the readings go on from the last one's number. A batch that does not say was read as it arrived, after everything taken so far, and so was one whose time is doubted, unless that time is no later than the last one's: then it is older by its own word, and must not undo the newer copy
        const last = lastSheetRead(db, batch.source.id)
        const said = readAt === undefined ? null : Math.round(readAt)
        const read = said === null || (doubted && (last === null || said > last)) ? Math.max(clock.now(), last === null ? 0 : last + 1) : said
        const at = new Date(read).toISOString()
        // pnpm intake:sheet gives no two readings one time, so a different copy with the very time of the one last taken cannot be shown to be newer, and the one taken stands
        if (seen === undefined && last !== null && read <= last) throw new OlderSheetError(`this copy of the sheet ${JSON.stringify(batch.source.id)} was read at ${at}, not after the one last taken (${new Date(last).toISOString()}), so it is not imported`)
        noteRead.run(batch.source.id, at)
      }
      if (seen !== undefined) return { ...JSON.parse(String(seen.result)) as Omit<BatchResult, 'repeat'>, repeat: true }
      const receivedAt = new Date(clock.now()).toISOString()
      const inserted = db.prepare('INSERT INTO intake_batches (source_kind, source_id, title, url, window_from, window_to, received_at, actor, payload_sha, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(kind, batch.source.id, batch.source.title, batch.source.url, batch.window.from, batch.window.to, receivedAt, actor, storedSha, JSON.stringify(body))
      const id = Number(inserted.lastInsertRowid)
      // a Map, so a key such as __proto__ is an entry like any other
      const numbers = new Map<string, number>()
      const added: number[] = []
      const updated: number[] = []
      // a sow line a sheet has taken is updated by that sheet alone (section 16 of DESIGN.md, The statement of work): another source that names it by its bare key, or by a number chosen before the sheet took it, gets a line of its own, a bare key then stored after the source's id and a slash
      const owners = kind === 'sow' ? readSheetOwners(db) : null
      const resolve = (key: string): { key: string, line: Record<string, SQLOutputValue> | undefined } => {
        const line = byKey.get(kind, key)
        const owner = line === undefined ? undefined : owners?.keyOwner(key, Number(line.number))
        if (owner === undefined || owner === batch.source.id || key.startsWith(`${owner}/`)) return { key, line }
        const own = `${batch.source.id}/${key}`
        return { key: own, line: byKey.get(kind, own) }
      }
      batch.items.forEach((given, index) => {
        const { key, line: keyed } = resolve(given.key)
        const taken = given.number !== null && owners !== null && !owners.mayUpdate(batch.source.id, given.number)
        const item: IntakeItem = { ...given, key, number: taken ? null : given.number }
        let number: number
        if (item.number !== null) {
          // the number decides the line; the key must not name a different one of this source
          if (keyed !== undefined && Number(keyed.number) !== item.number) throw new IntakeError(`items[${index}] names number ${item.number}, but its key is line ${Number(keyed.number)}`)
          if (byNumber.get(item.number) !== undefined) {
            updateLine(kind, item.number, item, id)
            updated.push(item.number)
            number = item.number
          } else {
            number = insertLine(kind, item, id, batch.source.url)
            added.push(number)
          }
        } else if (keyed !== undefined) {
          number = Number(keyed.number)
          updateLine(kind, number, item, id)
          updated.push(number)
        } else {
          number = insertLine(kind, item, id, batch.source.url)
          added.push(number)
        }
        numbers.set(given.key, number)
      })
      if (batch.today !== null) {
        const rank = db.prepare('INSERT INTO today (batch_id, rank, number, why) VALUES (?, ?, ?, ?)')
        batch.today.forEach((entry, index) => {
          const number = entry.number ?? (entry.key === null ? undefined : numbers.get(entry.key) ?? integer(resolve(entry.key).line?.number) ?? undefined)
          if (number === undefined || byNumber.get(number) === undefined) throw new IntakeError(`today[${index}] names no line in the register or in this batch`)
          rank.run(id, index + 1, number, entry.why)
        })
      }
      // the snapshot of each ticket named, replaced whole unless what is stored is newer, or is dated and the batch's is not
      const stored = db.prepare('SELECT source, updated, fetched_at FROM tickets WHERE key = ?')
      const ticket = db.prepare('INSERT OR REPLACE INTO tickets (key, summary, status, status_category, assignee, parent_key, url, updated, fetched_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      for (const entry of batch.tickets) {
        const row = stored.get(entry.key)
        if (row !== undefined && rowStands(row, entry.updated, timeZone)) continue
        ticket.run(entry.key, entry.summary, entry.status, entry.statusCategory, entry.assignee, entry.parent, entry.url, entry.updated, receivedAt, kind)
      }
      // fromEntries defines each key as an own property, __proto__ included, so the answer and the stored repeat carry every key
      const result = { batch: id, numbers: Object.fromEntries(numbers) as Record<string, number>, added, updated, tickets: batch.tickets.length }
      db.prepare('UPDATE intake_batches SET result = ? WHERE id = ?').run(JSON.stringify(result), id)
      return { ...result, repeat: false }
    })
  }

  const listBatches = (limit: number): BatchSummary[] => db.prepare('SELECT id, source_kind, source_id, title, url, window_from, window_to, received_at, actor, payload_sha, result FROM intake_batches ORDER BY id DESC LIMIT ?').all(limit).map((row) => {
    const result = JSON.parse(String(row.result ?? '{}')) as Partial<BatchResult>
    return {
      id: Number(row.id),
      sourceKind: String(row.source_kind),
      sourceId: String(row.source_id),
      title: text(row.title),
      url: text(row.url),
      windowFrom: text(row.window_from),
      windowTo: text(row.window_to),
      receivedAt: text(row.received_at),
      actor: text(row.actor),
      payloadSha: shaOfStored(String(row.payload_sha)),
      items: Object.keys(result.numbers ?? {}).length,
      numbers: result.numbers ?? {},
    }
  })

  const register: Intake['register'] = (filter) => {
    const where: string[] = []
    const values: SQLInputValue[] = []
    if (filter.source !== undefined) {
      where.push('source_kind = ?')
      values.push(filter.source)
    }
    if (filter.status !== undefined) {
      where.push('status = ?')
      values.push(filter.status)
    }
    if (filter.dismissed !== undefined) where.push(filter.dismissed ? 'dismissed_at IS NOT NULL' : 'dismissed_at IS NULL')
    const lines = db.prepare(`SELECT * FROM register${where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`} ORDER BY number`).all(...values).map(lineOf)
    // the ranking of the newest batch that sent one
    const newest = db.prepare('SELECT MAX(batch_id) AS batch FROM today').get()?.batch
    const today = newest === null || newest === undefined ? null : {
      batch: Number(newest),
      items: db.prepare('SELECT rank, number, why FROM today WHERE batch_id = ? ORDER BY rank').all(newest).map((row) => ({ rank: Number(row.rank), number: Number(row.number), why: text(row.why) })),
    }
    return { lines, today }
  }

  // dismiss a line with why, or take the dismissal back; the status may be set beside either
  const patchLine = (number: number, body: unknown, actor: string): RegisterLine => {
    const raw = objectAt(body, 'the body', ['dismissed', 'why', 'status'])
    if (raw.dismissed !== undefined && typeof raw.dismissed !== 'boolean') throw new IntakeError('dismissed must be true or false')
    if (raw.why !== undefined && raw.dismissed !== true) throw new IntakeError('why goes with dismissed: true')
    const why = optionalString(raw.why, 'why')
    const status = raw.status === undefined ? undefined : optionalString(raw.status, 'status', maxKey)
    if (raw.dismissed === undefined && status === undefined) throw new IntakeError('send dismissed, status, or both')
    return transaction(db, () => {
      const row = byNumber.get(number)
      if (row === undefined) throw new IntakeError(`register line ${number} does not exist`, 404)
      if (raw.dismissed === true) {
        // a line already dismissed keeps when it was; the reason and who can be restated
        db.prepare('UPDATE register SET dismissed_at = COALESCE(dismissed_at, ?), dismissed_why = ?, dismissed_by = ? WHERE number = ?').run(new Date(clock.now()).toISOString(), why, actor, number)
      } else if (raw.dismissed === false) {
        // a merged line handed its key to the line it was merged into, so taking it back would show a line no batch can reach
        if (row.merged_into !== null && row.merged_into !== undefined) throw new IntakeError(`register line ${number} was merged into line ${Number(row.merged_into)}, so its dismissal cannot be taken back`, 409)
        db.prepare('UPDATE register SET dismissed_at = NULL, dismissed_why = NULL, dismissed_by = NULL WHERE number = ?').run(number)
      }
      if (status !== undefined) db.prepare('UPDATE register SET status = ? WHERE number = ?').run(status, number)
      return lineOf(byNumber.get(number) as Fields)
    })
  }

  const tickets = (): StoredTicket[] => db.prepare('SELECT * FROM tickets ORDER BY key').all().map((row) => ({
    key: String(row.key),
    summary: text(row.summary),
    status: text(row.status),
    statusCategory: text(row.status_category),
    assignee: text(row.assignee),
    parent: text(row.parent_key),
    url: text(row.url),
    updated: text(row.updated),
    fetchedAt: text(row.fetched_at),
    source: text(row.source),
  }))

  return { importBatch, listBatches, register, patchLine, tickets }
}
