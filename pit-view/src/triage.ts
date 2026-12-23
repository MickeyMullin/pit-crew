// src/triage.ts
// the Inbox (section 16 of DESIGN.md, The Inbox and promotion): the register lines no work item has yet, newest batch first with today's ranking; Promote, which makes the Dispatch task from a line and links the line, once; a line attached to the one work item its ticket key names, with no click; and a renamed copy of an older line merged into it. Every string from a batch stays data: it is stored as given and answered as JSON
import type { DatabaseSync } from 'node:sqlite'
import type { Clock } from './config.ts'
import { IntakeError, lineOf, transaction } from './intake.ts'
import type { Intake, RegisterLine } from './intake.ts'
import { WorkError } from './work.ts'
import type { DispatchState, LinkRow, Work, WorkItemDetail } from './work.ts'

// the share of words two lines' texts must have in common for the newer to be offered as a renamed copy of the older
export const renameThreshold = 0.5

const ticketPattern = /^[A-Za-z][A-Za-z0-9_]*-\d+$/
const titleMax = 300
const bodyMax = 50_000

// a line as the Inbox shows it: its place in today's ranking, the task Promote would make, and the older line it looks like a renamed copy of
export type InboxLine = RegisterLine & {
  rank: number | null
  why: string | null
  offer: { title: string, ticketKey: string | null }
  rename: { number: number, text: string | null, score: number } | null
}
export type InboxBatch = { id: number, sourceKind: string, sourceId: string, title: string | null, url: string | null, receivedAt: string | null, lines: InboxLine[] }
export type InboxAnswer = {
  // whether Promote and Attach can work: Dispatch's state as the work items have it
  work: DispatchState['state']
  note: string | null
  // the ranked lines still waiting, in rank order, from the newest batch that sent a ranking; null when no batch has
  today: { batch: number, lines: InboxLine[] } | null
  // every other waiting line, under the newest batch that sent it, newest batch first
  batches: InboxBatch[]
  counts: { waiting: number, linked: number, dismissed: number }
}

export type PromoteResult = { item: WorkItemDetail, line: RegisterLine, created: boolean }
export type MergeResult = { line: RegisterLine, merged: RegisterLine }

export type Triage = {
  inbox: () => InboxAnswer
  // makes the Dispatch task from a line and links the line to it; a line already on a work item answers that item and makes nothing
  promote: (number: number, input: unknown, actor: string) => Promise<PromoteResult>
  // merges the line, a renamed copy, into the older line named by { into }
  merge: (number: number, input: unknown, actor: string) => MergeResult
  // links every line whose tickets name the ticket key of exactly one work item to that item; answers the links made
  attachByTicket: () => { dispatchId: number, number: number }[]
}

// the words of a text, lowercased, for comparing two lines
export const wordsOf = (text: string | null): Set<string> => new Set((text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word !== ''))

// the share of words two texts have in common (Jaccard): 1 for the same words, 0 for none in common or an empty text
export const similarity = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const word of a) if (b.has(word)) shared += 1
  return shared / (a.size + b.size - shared)
}

type RenameFacts = Pick<RegisterLine, 'number' | 'sourceKind' | 'text' | 'firstBatch' | 'lastBatch' | 'dismissedAt' | 'mergedInto'>

// the older line a waiting line looks like a renamed copy of: of the same source, neither dismissed nor merged, last sent before the batch that brought the waiting line (so it was left out of that batch), and sharing at least renameThreshold of its words; the closest wins, the newest of equals
export const renameCandidate = (line: RenameFacts, others: readonly RenameFacts[], words: (line: RenameFacts) => ReadonlySet<string> = (one) => wordsOf(one.text)): InboxLine['rename'] => {
  if (line.firstBatch === null) return null
  const own = words(line)
  let best: InboxLine['rename'] = null
  for (const other of others) {
    if (other.number === line.number || other.sourceKind !== line.sourceKind || other.dismissedAt !== null || other.mergedInto !== null) continue
    if (other.lastBatch === null || other.lastBatch >= line.firstBatch) continue
    const score = similarity(own, words(other))
    if (score < renameThreshold) continue
    if (best === null || score > best.score || (score === best.score && other.number > best.number)) best = { number: other.number, text: other.text, score: Math.round(score * 100) / 100 }
  }
  return best
}

// which register lines to link by ticket key: for each line not dismissed, each of its ticket keys that is the ticket of exactly one work item names that item. A link already there, or one removed by hand, is never made again
export const planTicketAttach = ({ items, lines, links }: { items: readonly { id: number, ticketKey: string | null }[], lines: readonly Pick<RegisterLine, 'number' | 'tickets' | 'dismissedAt'>[], links: readonly Pick<LinkRow, 'dispatchId' | 'kind' | 'ref'>[] }): { dispatchId: number, number: number }[] => {
  const byKey = new Map<string, number[]>()
  for (const item of items) {
    if (item.ticketKey === null) continue
    const key = item.ticketKey.toUpperCase()
    byKey.set(key, [...(byKey.get(key) ?? []), item.id])
  }
  const known = new Set(links.filter((link) => link.kind === 'register').map((link) => `${link.dispatchId}:${link.ref}`))
  const add: { dispatchId: number, number: number }[] = []
  for (const line of lines) {
    if (line.dismissedAt !== null) continue
    const targets = new Set<number>()
    for (const ticket of line.tickets) {
      const ids = byKey.get(ticket.trim().toUpperCase()) ?? []
      if (ids.length === 1) targets.add(ids[0]!)
    }
    for (const dispatchId of targets) {
      if (known.has(`${dispatchId}:${line.number}`)) continue
      known.add(`${dispatchId}:${line.number}`)
      add.push({ dispatchId, number: line.number })
    }
  }
  return add
}

// control characters other than tab and newline are dropped, so what Dispatch is sent is plain text
const plain = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')

// the title Promote offers: the line's text on one line, at most 300 characters, or the line's number when it has no text
export const promoteTitle = (line: Pick<RegisterLine, 'number' | 'text'>): string => {
  const one = plain(line.text ?? '').replace(/\s+/g, ' ').trim()
  if (one === '') return `Register line #${line.number}`
  const chars = [...one]
  return chars.length <= titleMax ? one : `${chars.slice(0, titleMax - 1).join('').trimEnd()}…`
}

// the body of the task Promote makes: the line's text, its acceptance text, and where it came from, with the source link
export const promoteBody = (line: RegisterLine, batchTitle: string | null): string => {
  const origin = [`From register line #${line.number} (${line.sourceKind}${batchTitle === null || batchTitle.trim() === '' ? '' : `: ${plain(batchTitle).replace(/\s+/g, ' ').trim()}`})`]
  if (line.askedBy !== null && line.askedBy.trim() !== '') origin.push(`asked by ${plain(line.askedBy).trim()}`)
  if (line.due !== null && line.due.trim() !== '') origin.push(`due ${plain(line.due).trim()}`)
  // the parts a long body may cut, and the source link, which it never does: an intake's fields can add up to more than Dispatch takes, and the link is what leads back to where the line came from
  const parts: { text: string, keep: boolean }[] = [
    { text: plain(line.text ?? '').trim(), keep: false },
    { text: line.detail === null || line.detail.trim() === '' ? '' : `Acceptance: ${plain(line.detail).trim()}`, keep: false },
    { text: `${origin.join(', ')}.`, keep: false },
    { text: line.sourceUrl === null ? '' : `Source: ${line.sourceUrl}`, keep: true },
    { text: line.tickets.length > 0 ? `Tickets: ${line.tickets.join(', ')}` : '', keep: false },
    { text: line.prs.length > 0 ? `PRs: ${line.prs.map((number) => `#${number}`).join(', ')}` : '', keep: false },
  ].filter((part) => part.text !== '')
  return fitBody(parts).join('\n\n')
}

// cuts the parts that may be cut, longest first, to the same length, so the body with its separators is at most bodyMax characters and every kept part is whole
const fitBody = (parts: readonly { text: string, keep: boolean }[]): string[] => {
  const separators = 2 * Math.max(0, parts.length - 1)
  if (parts.reduce((sum, part) => sum + part.text.length, separators) <= bodyMax) return parts.map((part) => part.text)
  const budget = bodyMax - separators - parts.filter((part) => part.keep).reduce((sum, part) => sum + part.text.length, 0)
  const cuttable = parts.filter((part) => !part.keep).map((part) => part.text.length)
  // the largest length every cuttable part can be held to and still fit
  let low = 0
  let high = Math.max(0, ...cuttable)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (cuttable.reduce((sum, length) => sum + Math.min(length, mid), 0) <= budget) low = mid
    else high = mid - 1
  }
  return parts.map((part) => part.keep || part.text.length <= low ? part.text : `${part.text.slice(0, Math.max(0, low - 1))}…`)
}

// the ticket key Promote offers: the line's one ticket key, when it names exactly one and no work item carries it already
export const ticketOffer = (line: Pick<RegisterLine, 'tickets'>, items: readonly { ticketKey: string | null }[]): string | null => {
  const keys = [...new Set(line.tickets.map((key) => key.trim().toUpperCase()))].filter((key) => ticketPattern.test(key))
  if (keys.length !== 1) return null
  const key = keys[0]!
  return items.some((item) => item.ticketKey?.toUpperCase() === key) ? null : key
}

type Fields = Record<string, unknown>

export type TriageDeps = {
  db: DatabaseSync
  intake: Intake
  // the work items, or null when they cannot be made (no work store)
  work: () => Work | null
  clock: Clock
  log: (line: string) => void
}

export const createTriage = ({ db, intake, work, clock, log }: TriageDeps): Triage => {
  const iso = (): string => new Date(clock.now()).toISOString()
  const byNumber = db.prepare('SELECT * FROM register WHERE number = ?')
  const lineAt = (number: number): RegisterLine | null => {
    const row = byNumber.get(number)
    return row === undefined ? null : lineOf(row as Fields)
  }
  const registerLinks = (): LinkRow[] => db.prepare('SELECT * FROM links WHERE kind = \'register\' ORDER BY id').all().map((row) => ({
    id: Number(row.id),
    dispatchId: Number(row.dispatch_id),
    kind: String(row.kind),
    ref: String(row.ref),
    origin: row.origin === null ? null : String(row.origin),
    actor: row.actor === null ? null : String(row.actor),
    createdAt: row.created_at === null ? null : String(row.created_at),
    removedAt: row.removed_at === null ? null : String(row.removed_at),
  }))
  const items = (): { id: number, ticketKey: string | null }[] => work()?.ticketItems() ?? []

  // the work items of the settings in effect each line is on, through an active link
  const linkedItems = (): Map<number, number[]> => {
    const ids = new Set(items().map((item) => item.id))
    const linked = new Map<number, number[]>()
    for (const link of registerLinks()) {
      if (link.removedAt !== null || !ids.has(link.dispatchId)) continue
      const number = Number(link.ref)
      linked.set(number, [...(linked.get(number) ?? []), link.dispatchId])
    }
    return linked
  }

  const writeLink = (dispatchId: number, number: number, origin: 'auto' | 'manual', actor: string): void => {
    db.prepare(`INSERT INTO links (dispatch_id, kind, ref, origin, actor, created_at, removed_at) VALUES (?, 'register', ?, ?, ?, ?, NULL)
      ON CONFLICT (dispatch_id, kind, ref) DO UPDATE SET origin = excluded.origin, actor = excluded.actor, created_at = excluded.created_at, removed_at = NULL`).run(dispatchId, String(number), origin, actor, iso())
  }

  const attachByTicket: Triage['attachByTicket'] = () => {
    const current = items()
    if (current.length === 0) return []
    const lines = db.prepare('SELECT * FROM register WHERE dismissed_at IS NULL AND tickets IS NOT NULL AND tickets != \'[]\'').all().map((row) => lineOf(row as Fields))
    const add = planTicketAttach({ items: current, lines, links: registerLinks() })
    if (add.length === 0) return []
    transaction(db, () => {
      for (const link of add) {
        db.prepare('INSERT OR IGNORE INTO links (dispatch_id, kind, ref, origin, actor, created_at, removed_at) VALUES (?, \'register\', ?, \'auto\', \'pit-view\', ?, NULL)').run(link.dispatchId, String(link.number), iso())
      }
    })
    for (const link of add) log(`inbox: attached register line ${link.number} to work item #${link.dispatchId} by its ticket key`)
    return add
  }

  const noteOf = (state: DispatchState['state'] | null): string | null => {
    if (state === null) return 'Work items are unavailable, so a line can be dismissed but not promoted or attached; the server\'s log says why.'
    if (state === 'off') return 'Work items are off, so a line can be dismissed but not promoted or attached: set the Dispatch address and project under Settings, Dashboard, Work items.'
    return null
  }

  const inbox: Triage['inbox'] = () => {
    const service = work()
    const current = items()
    const linked = linkedItems()
    const { lines, today } = intake.register({})
    const waiting = lines.filter((line) => line.dismissedAt === null && !linked.has(line.number))
    const ranks = new Map((today?.items ?? []).map((entry) => [entry.number, entry]))
    const wordCache = new Map<number, Set<string>>()
    const words = (line: RenameFacts): Set<string> => {
      let found = wordCache.get(line.number)
      if (found === undefined) {
        found = wordsOf(line.text)
        wordCache.set(line.number, found)
      }
      return found
    }
    const shown = (line: RegisterLine): InboxLine => ({
      ...line,
      rank: ranks.get(line.number)?.rank ?? null,
      why: ranks.get(line.number)?.why ?? null,
      offer: { title: promoteTitle(line), ticketKey: ticketOffer(line, current) },
      rename: renameCandidate(line, lines, words),
    })
    const all = waiting.map(shown)
    const ranked = all.filter((line) => line.rank !== null).sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
    const rest = all.filter((line) => line.rank === null)
    // a line is listed under the newest batch that sent it, so a line a later batch updated is news again
    const batchOf = (line: InboxLine): number => line.lastBatch ?? line.firstBatch ?? 0
    const batchIds = [...new Set(rest.map(batchOf))].sort((a, b) => b - a)
    const batchRows = new Map(batchIds.length === 0 ? [] : db.prepare(`SELECT id, source_kind, source_id, title, url, received_at FROM intake_batches WHERE id IN (${batchIds.map(() => '?').join(', ')})`).all(...batchIds).map((row) => [Number(row.id), row]))
    const batches = batchIds.map((id) => {
      const row = batchRows.get(id)
      return {
        id,
        sourceKind: row === undefined ? rest.find((line) => batchOf(line) === id)?.sourceKind ?? '' : String(row.source_kind),
        sourceId: row === undefined ? '' : String(row.source_id),
        title: row?.title === null || row?.title === undefined ? null : String(row.title),
        url: row?.url === null || row?.url === undefined ? null : String(row.url),
        receivedAt: row?.received_at === null || row?.received_at === undefined ? null : String(row.received_at),
        lines: rest.filter((line) => batchOf(line) === id),
      }
    })
    const state = service === null ? null : service.status().state
    return {
      work: state ?? 'off',
      note: noteOf(state),
      today: today === null ? null : { batch: today.batch, lines: ranked },
      batches,
      counts: { waiting: waiting.length, linked: lines.filter((line) => line.dismissedAt === null && linked.has(line.number)).length, dismissed: lines.filter((line) => line.dismissedAt !== null).length },
    }
  }

  const parsePromote = (input: unknown): { title?: string, ticketKey?: string } => {
    if (input === undefined || input === null) return {}
    if (typeof input !== 'object' || Array.isArray(input)) throw new WorkError(400, 'send { "title"?, "ticketKey"? }')
    const body = input as Fields
    const extra = Object.keys(body).find((key) => key !== 'title' && key !== 'ticketKey')
    if (extra !== undefined) throw new WorkError(400, `${extra} is not a field of a promote`)
    if (body.title !== undefined && typeof body.title !== 'string') throw new WorkError(400, 'title must be a string')
    if (body.ticketKey !== undefined && typeof body.ticketKey !== 'string') throw new WorkError(400, 'ticketKey must be a string; send "" for none')
    return { ...(body.title === undefined ? {} : { title: body.title }), ...(body.ticketKey === undefined ? {} : { ticketKey: body.ticketKey }) }
  }

  const promoteOnce = async (number: number, input: unknown, actor: string): Promise<PromoteResult> => {
    const service = work()
    if (service === null) throw new WorkError(503, 'work items are unavailable; the server\'s log says why')
    const fields = parsePromote(input)
    const line = lineAt(number)
    if (line === null) throw new WorkError(404, `register line ${number} does not exist`)
    if (line.dismissedAt !== null) throw new WorkError(409, `register line ${number} is dismissed; take the dismissal back before promoting it`)
    // a line already on a work item answers it, so promoting twice never makes a second task
    const onItem = linkedItems().get(number)?.[0]
    if (onItem !== undefined) {
      const item = service.item(onItem)
      if (item !== null) return { item, line, created: false }
    }
    const ticketKey = fields.ticketKey ?? ticketOffer(line, service.ticketItems()) ?? ''
    const batchTitle = line.firstBatch === null ? null : db.prepare('SELECT title FROM intake_batches WHERE id = ?').get(line.firstBatch)?.title
    const made = await service.create({ title: fields.title ?? promoteTitle(line), body: promoteBody(line, typeof batchTitle === 'string' ? batchTitle : null), ...(ticketKey.trim() === '' ? {} : { ticketKey }) }, actor)
    // the link is kept by the task's id whatever the settings are now, so the task made is never lost to the line
    writeLink(made.id, number, 'manual', actor)
    try {
      attachByTicket()
    } catch (error) {
      log(`inbox: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { item: service.item(made.id) ?? made, line: lineAt(number) ?? line, created: true }
  }

  // one promote of a line at a time: a second while the first is on its way waits for it and answers the same item, made once
  const inFlight = new Map<number, Promise<PromoteResult>>()
  const promote: Triage['promote'] = (number, input, actor) => {
    const running = inFlight.get(number)
    if (running !== undefined) return running.then((result) => ({ ...result, created: false }))
    const attempt = promoteOnce(number, input, actor).finally(() => {
      inFlight.delete(number)
    })
    inFlight.set(number, attempt)
    return attempt
  }

  const merge: Triage['merge'] = (number, input, actor) => {
    if (typeof input !== 'object' || input === null || Array.isArray(input) || Object.keys(input).some((key) => key !== 'into')) throw new IntakeError('send { "into": <the older line\'s number> }')
    const into = (input as Fields).into
    if (typeof into !== 'number' || !Number.isSafeInteger(into) || into < 1) throw new IntakeError('into must be a register line number')
    if (into === number) throw new IntakeError('a line cannot be merged into itself')
    // a promote waiting on Dispatch would link its new task to a copy the merge dismisses, and leave the older line waiting to be promoted again
    for (const line of [number, into]) {
      if (inFlight.has(line)) throw new IntakeError(`register line ${line} is being promoted; merge once its task is made`, 409)
    }
    const onItems = linkedItems()
    const result = transaction(db, (): MergeResult => {
      const copy = lineAt(number)
      const older = lineAt(into)
      if (copy === null) throw new IntakeError(`register line ${number} does not exist`, 404)
      if (older === null) throw new IntakeError(`register line ${into} does not exist`, 404)
      if (copy.sourceKind !== older.sourceKind) throw new IntakeError(`register line ${number} is from ${copy.sourceKind} and line ${into} from ${older.sourceKind}; only lines of one source merge`, 409)
      if (copy.mergedInto !== null) throw new IntakeError(`register line ${number} was already merged into line ${copy.mergedInto}`, 409)
      if (copy.dismissedAt !== null) throw new IntakeError(`register line ${number} is dismissed; take the dismissal back before merging it`, 409)
      // a copy on a work item of the settings in effect keeps its link through the merge, so the older line would wait in the Inbox for a second task for the same work. A link to an item of other settings does not count, as in the Inbox, where such a line waits and is offered the merge
      const onItem = onItems.get(number)?.[0]
      if (onItem !== undefined) throw new IntakeError(`register line ${number} is on work item #${onItem}; only a line waiting in the Inbox merges as a renamed copy`, 409)
      if (older.mergedInto !== null) throw new IntakeError(`register line ${into} was merged into line ${older.mergedInto}; merge into that line instead`, 409)
      // the older line takes the copy's key, so the next batch that sends it updates the older line, and the copy's fields where it has them, its research verdict and evidence as one, so neither stands with the other line's. Its own former key, and every key handed to the copy before, still name it, so a sheet that goes back to the old name, or a source that keeps sending it, updates the older line rather than making a second one
      db.prepare('UPDATE register SET ext_key = ? WHERE number = ?').run(`merged:${number}:${copy.key}`, number)
      db.prepare('DELETE FROM register_keys WHERE source_kind = ? AND ext_key = ?').run(older.sourceKind, copy.key)
      db.prepare('UPDATE register_keys SET number = ? WHERE number = ?').run(into, number)
      db.prepare('INSERT OR REPLACE INTO register_keys (source_kind, ext_key, number, created_at) VALUES (?, ?, ?, ?)').run(older.sourceKind, older.key, into, iso())
      db.prepare(`UPDATE register SET ext_key = ?,
        text = COALESCE(c.text, register.text), owner = COALESCE(c.owner, register.owner), asked_by = COALESCE(c.asked_by, register.asked_by), due = COALESCE(c.due, register.due),
        status = COALESCE(c.status, register.status), stated_verdict = COALESCE(c.stated_verdict, register.stated_verdict), stated_evidence = COALESCE(c.stated_evidence, register.stated_evidence), source_url = COALESCE(c.source_url, register.source_url),
        research_verdict = CASE WHEN COALESCE(c.research_verdict, c.research_evidence) IS NULL THEN register.research_verdict ELSE c.research_verdict END,
        research_evidence = CASE WHEN COALESCE(c.research_verdict, c.research_evidence) IS NULL THEN register.research_evidence ELSE c.research_evidence END,
        group_name = COALESCE(c.group_name, register.group_name), detail = COALESCE(c.detail, register.detail), weeks = COALESCE(c.weeks, register.weeks),
        tickets = COALESCE(c.tickets, register.tickets), prs = COALESCE(c.prs, register.prs), last_batch = MAX(COALESCE(c.last_batch, 0), COALESCE(register.last_batch, 0))
        FROM (SELECT * FROM register WHERE number = ?) AS c WHERE register.number = ?`).run(copy.key, number, into)
      db.prepare('UPDATE register SET dismissed_at = ?, dismissed_why = ?, dismissed_by = ?, merged_into = ? WHERE number = ?').run(iso(), `Merged into line ${into}, as a renamed copy of it`, actor, into, number)
      db.prepare('UPDATE today SET number = ? WHERE number = ?').run(into, number)
      return { line: lineAt(into)!, merged: lineAt(number)! }
    })
    try {
      attachByTicket()
    } catch (error) {
      log(`inbox: ${error instanceof Error ? error.message : String(error)}`)
    }
    return result
  }

  return { inbox, promote, merge, attachByTicket }
}
