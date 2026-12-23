// src/plans.ts
// the Plans tab's data (section 16 of DESIGN.md, The Plans tab): the same work items grouped two ways, by the source document their register lines came from, the statement of work first, and by the Dispatch milestone or program they sit under. Each line of a document carries the work items behind it with their derived stages and what the sheet itself states, and a line with nothing behind it is marked. Pure: the lines, the batches, the work items, and the owner's group are arguments, and nothing here writes anywhere
import type { RegisterLine } from './intake.ts'
import { defaultTicketPattern } from './sheet.ts'
import type { DispatchState, Stage, WorkItemView } from './work.ts'

export type PlanItem = { id: number, title: string, ticketKey: string | null, stage: Stage, stageLabel: string }

// covered: on at least one work item; uncovered: on none, with nothing behind it; dismissed: set aside in the Inbox; unknown: the work items are off or not read yet, so it cannot be said
export type Coverage = 'covered' | 'uncovered' | 'dismissed' | 'unknown'

// a ticket key inside a text: where it starts, how long it is, and its address in Jira
export type TextLink = { at: number, length: number, url: string }

export type PlanRow = {
  number: number
  key: string
  text: string | null
  group: string | null
  detail: string | null
  weeks: string | null
  tickets: string[]
  prs: number[]
  sourceUrl: string | null
  // what the source itself says, kept beside the derived stages so the two can be compared: the sheet's Status and Evidence text
  stated: { status: string | null, evidence: string | null }
  // the addresses in Jira of the line's ticket keys, by key, and of the keys inside its stated status and evidence, in their order; a key with no address is left out
  links: { tickets: Record<string, string>, status: TextLink[], evidence: TextLink[] }
  items: PlanItem[]
  coverage: Coverage
  dismissedWhy: string | null
  // named by the newest batch of its document: false for a row the sheet no longer has
  current: boolean
}

export type PlanGroup = { name: string | null, rows: number, uncovered: number }

export type PlanDocument = {
  sourceKind: string
  sourceId: string
  title: string | null
  url: string | null
  // the newest batch of the document, when it was received, and how many batches it has had
  batch: number
  receivedAt: string | null
  imports: number
  groups: PlanGroup[]
  rows: PlanRow[]
  counts: { rows: number, covered: number, uncovered: number, dismissed: number }
}

// a register line on a work item, as the milestone view lists it under the item
export type PlanSource = { number: number, sourceKind: string, text: string | null }

export type PlanMilestone = {
  // the nearest milestone or program the items sit under, or a parent task outside the read copy (title null), or null for the items under none
  id: number | null
  title: string | null
  kind: string | null
  // the titles of the milestones and programs above it, outermost first
  path: string[]
  items: (PlanItem & { status: string, sources: PlanSource[] })[]
}

export type PlansAnswer = {
  work: DispatchState['state']
  note: string | null
  // the group the statement of work opens on, from config.json's sheet.ownGroup, or null
  ownGroup: string | null
  documents: PlanDocument[]
  milestones: PlanMilestone[]
}

// one of a document's lines as the Board's plan drawer shows it, with the document it came from
export type PlanItemLine = PlanRow & { document: Pick<PlanDocument, 'sourceKind' | 'sourceId' | 'title' | 'url'> }

// one work item as it relates to the plans (section 13 of DESIGN.md, The Board): its stage, the nearest milestone or program it sits under, and the lines it carries
export type PlanItemAnswer = Pick<WorkItemView, 'id' | 'title' | 'ticketKey' | 'kind' | 'stage' | 'stageLabel'> & {
  ticketUrl: string | null
  note: string | null
  milestone: Pick<PlanMilestone, 'id' | 'title' | 'kind' | 'path'> | null
  lines: PlanItemLine[]
}

// a batch as the Plans tab needs it: its document; for the newest batch of each document the numbers of its items in the batch's order; and, when its payload could be read, the lines it named, each with the evidence it gave, null for a cleared one and undefined for one left out
export type PlanBatch = { id: number, sourceKind: string, sourceId: string, title: string | null, url: string | null, receivedAt: string | null, order: number[] | null, sent?: ReadonlyMap<number, string | null | undefined> | null }

export type PlanInputs = {
  lines: readonly RegisterLine[]
  batches: readonly PlanBatch[]
  // the work items of the settings in effect, or null while they are off or not read yet
  items: readonly WorkItemView[] | null
  work: DispatchState['state']
  ownGroup: string | null
  // a ticket key's address in Jira, or null when the config gives none, and the sheet's own pattern for ticket keys (sheet.ticketPattern) when it has one
  linkOf?: (key: string) => string | null
  ticketPattern?: string
}

// the kinds of Dispatch task that hold other tasks rather than being work
export const containerKinds: ReadonlySet<string> = new Set(['milestone', 'program'])

const planItem = (item: WorkItemView): PlanItem => ({ id: item.id, title: item.title, ticketKey: item.ticketKey, stage: item.stage, stageLabel: item.stageLabel })

const docKey = (kind: string, id: string): string => `${kind}\u0000${id}`

// why the rows cannot say what is behind them, or null
export const plansNote = (work: DispatchState['state'], known: boolean): string | null => {
  if (work === 'off') return 'Work items are off, so no row can say what is behind it: set the Dispatch address and project under Settings, Dashboard, Work items.'
  if (!known) return 'Dispatch has not been read since Pit View started, so no row is marked as having nothing behind it yet. It is read at each refresh.'
  return null
}

// what a line's own source last said of it: the newest batch of its own kind that named it, and the evidence those batches gave, undefined when none gave any. The register's last_batch and evidence cannot say either once a research batch has set the line's verdict and evidence. A copy merged into an older line counts for that line, where a null of the copy's clears nothing, as in the merge
export const sourceRecords = (lines: readonly RegisterLine[], batches: readonly PlanBatch[]): Map<number, { batch: PlanBatch, evidence: string | null | undefined }> => {
  const byNumber = new Map(lines.map((line) => [line.number, line]))
  const records = new Map<number, { batch: PlanBatch, evidence: string | null | undefined }>()
  for (const batch of [...batches].sort((a, b) => a.id - b.id)) {
    for (const [number, evidence] of batch.sent ?? []) {
      let line = byNumber.get(number)
      if (line === undefined || line.sourceKind !== batch.sourceKind) continue
      const seen = new Set<number>()
      while (line.mergedInto !== null && !seen.has(line.number)) {
        seen.add(line.number)
        const older = byNumber.get(line.mergedInto)
        if (older === undefined) break
        line = older
      }
      const given = evidence === null && line.number !== number ? undefined : evidence
      records.set(line.number, { batch, evidence: given === undefined ? records.get(line.number)?.evidence : given })
    }
  }
  return records
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

// the ticket keys inside a text that have an address: every match of the pattern the sheet's keys are found by, then every place one of the line's own keys stands as a whole, in any case, that no match covers
export const textLinks = (text: string | null, keys: readonly string[], linkOf: (key: string) => string | null, pattern: string = defaultTicketPattern): TextLink[] => {
  if (text === null) return []
  const own = keys.filter((key) => key !== '').map((key) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(key)}(?![\\p{L}\\p{N}_])`, 'giu'))
  const found: { at: number, key: string }[] = []
  for (const regex of [new RegExp(pattern, 'gu'), ...own]) {
    for (const match of text.matchAll(regex)) {
      const key = match[0].trim()
      const at = match.index + match[0].length - match[0].trimStart().length
      if (key !== '' && !found.some((one) => at < one.at + one.key.length && one.at < at + key.length)) found.push({ at, key })
    }
  }
  return found.sort((a, b) => a.at - b.at).flatMap(({ at, key }) => {
    const url = linkOf(key.toUpperCase())
    return url === null ? [] : [{ at, length: key.length, url }]
  })
}

// every source document with its lines, the statement of work first and then the newest; a line belongs to the document of the newest batch of its own kind that sent it, and a line merged into another is shown only as that one
export const planDocuments = ({ lines, batches, items, linkOf = () => null, ticketPattern }: Pick<PlanInputs, 'lines' | 'batches' | 'items' | 'linkOf' | 'ticketPattern'>): PlanDocument[] => {
  const byBatch = new Map(batches.map((batch) => [batch.id, batch]))
  // the register lines each work item carries, through its active links
  const itemsOf = new Map<number, PlanItem[]>()
  for (const item of items ?? []) {
    if (containerKinds.has(item.kind ?? '')) continue
    for (const link of item.links) {
      if (link.kind !== 'register' || link.removedAt !== null) continue
      const number = Number(link.ref)
      itemsOf.set(number, [...(itemsOf.get(number) ?? []), planItem(item)])
    }
  }
  const docs = new Map<string, { newest: PlanBatch, imports: number, lines: RegisterLine[] }>()
  for (const batch of batches) {
    const key = docKey(batch.sourceKind, batch.sourceId)
    const doc = docs.get(key)
    if (doc === undefined) docs.set(key, { newest: batch, imports: 1, lines: [] })
    else {
      doc.imports += 1
      if (batch.id > doc.newest.id) doc.newest = batch
    }
  }
  const records = sourceRecords(lines, batches)
  for (const line of lines) {
    if (line.mergedInto !== null) continue
    // the newest batch of the line's own kind that sent it, so a line a later sheet updated in place moves to that sheet, and a research batch that sets a line's verdict does not move it. When no readable batch of its kind names it, its last batch when that is of its kind, else its first
    const last = byBatch.get(line.lastBatch ?? -1)
    const home = records.get(line.number)?.batch ?? (last !== undefined && last.sourceKind === line.sourceKind ? last : byBatch.get(line.firstBatch ?? -1))
    if (home === undefined) continue
    docs.get(docKey(home.sourceKind, home.sourceId))?.lines.push(line)
  }
  const shown = [...docs.values()].filter((doc) => doc.lines.length > 0)
  shown.sort((a, b) => Number(b.newest.sourceKind === 'sow') - Number(a.newest.sourceKind === 'sow') || b.newest.id - a.newest.id)
  return shown.map(({ newest, imports, lines: own }) => {
    // the newest batch's order first, then the lines it no longer names, by number
    const place = new Map((newest.order ?? []).map((number, index) => [number, index]))
    // a copy merged into an older line hands it its place, as it handed it its key
    for (const line of lines) {
      const at = place.get(line.number)
      if (line.mergedInto !== null && at !== undefined && !place.has(line.mergedInto)) place.set(line.mergedInto, at)
    }
    const ordered = [...own].sort((a, b) => (place.get(a.number) ?? Infinity) - (place.get(b.number) ?? Infinity) || a.number - b.number)
    const rows = ordered.map((line): PlanRow => {
      const behind = itemsOf.get(line.number) ?? []
      const record = records.get(line.number)
      const coverage: Coverage = line.dismissedAt !== null ? 'dismissed' : items === null ? 'unknown' : behind.length > 0 ? 'covered' : 'uncovered'
      const stated = { status: line.status, evidence: record === undefined ? line.evidence : record.evidence ?? null }
      const linksIn = (text: string | null): TextLink[] => textLinks(text, line.tickets, linkOf, ticketPattern)
      return {
        number: line.number,
        key: line.key,
        text: line.text,
        group: line.group,
        detail: line.detail,
        weeks: line.weeks,
        tickets: line.tickets,
        prs: line.prs,
        sourceUrl: line.sourceUrl,
        stated,
        links: {
          tickets: Object.fromEntries(line.tickets.flatMap((key) => {
            const url = linkOf(key.toUpperCase())
            return url === null ? [] : [[key, url]]
          })),
          status: linksIn(stated.status),
          evidence: linksIn(stated.evidence),
        },
        items: behind,
        coverage,
        dismissedWhy: line.dismissedWhy,
        current: newest.order === null || place.has(line.number),
      }
    })
    const groups = new Map<string | null, PlanGroup>()
    for (const row of rows) {
      const group = groups.get(row.group) ?? { name: row.group, rows: 0, uncovered: 0 }
      group.rows += 1
      if (row.coverage === 'uncovered') group.uncovered += 1
      groups.set(row.group, group)
    }
    const count = (coverage: Coverage): number => rows.filter((row) => row.coverage === coverage).length
    return {
      sourceKind: newest.sourceKind,
      sourceId: newest.sourceId,
      title: newest.title,
      url: newest.url,
      batch: newest.id,
      receivedAt: newest.receivedAt,
      imports,
      groups: [...groups.values()],
      rows,
      counts: { rows: rows.length, covered: count('covered'), uncovered: count('uncovered'), dismissed: count('dismissed') },
    }
  })
}

// the work items under their nearest milestone or program, followed up the parent chain through the read copy; a chain that leaves the read copy is grouped under the first parent outside it, and an item with no parent under none
export const planMilestones = ({ lines, items }: Pick<PlanInputs, 'lines' | 'items'>): PlanMilestone[] => {
  if (items === null) return []
  const byId = new Map(items.map((item) => [item.id, item]))
  const lineByNumber = new Map(lines.map((line) => [line.number, line]))
  // the containers above an item, nearest first, and where its chain ends: a container, a parent outside the read copy, or nothing
  const chainOf = (item: WorkItemView): { containers: WorkItemView[], outside: number | null } => {
    const containers: WorkItemView[] = []
    const seen = new Set<number>([item.id])
    let parent = item.parentId
    while (parent !== null && !seen.has(parent)) {
      seen.add(parent)
      const above = byId.get(parent)
      if (above === undefined) return { containers, outside: containers.length === 0 ? parent : null }
      if (containerKinds.has(above.kind ?? '')) containers.push(above)
      parent = above.parentId
    }
    return { containers, outside: null }
  }
  const groups = new Map<string, PlanMilestone>()
  for (const item of items) {
    if (containerKinds.has(item.kind ?? '')) continue
    const { containers, outside } = chainOf(item)
    const nearest = containers[0]
    const key = nearest !== undefined ? `item:${nearest.id}` : outside !== null ? `outside:${outside}` : 'none'
    let group = groups.get(key)
    if (group === undefined) {
      group = nearest !== undefined
        ? { id: nearest.id, title: nearest.title, kind: nearest.kind, path: containers.slice(1).reverse().map((above) => above.title), items: [] }
        : { id: outside, title: null, kind: null, path: [], items: [] }
      groups.set(key, group)
    }
    const sources = item.links
      .filter((link) => link.kind === 'register' && link.removedAt === null)
      .map((link) => lineByNumber.get(Number(link.ref)))
      .filter((line): line is RegisterLine => line !== undefined && line.mergedInto === null)
      .sort((a, b) => a.number - b.number)
      .map((line) => ({ number: line.number, sourceKind: line.sourceKind, text: line.text }))
    group.items.push({ ...planItem(item), status: item.status, sources })
  }
  // the items still open first, by id, and the done ones after them
  for (const group of groups.values()) group.items.sort((a, b) => Number(a.stage === 'done') - Number(b.stage === 'done') || a.id - b.id)
  // milestones by id, parents outside the read copy after them, and the items under none last
  const rank = (group: PlanMilestone): number => group.id === null ? 2 : group.title === null ? 1 : 0
  return [...groups.values()].sort((a, b) => rank(a) - rank(b) || (a.id ?? 0) - (b.id ?? 0))
}

// one item out of the Plans tab's documents and milestones. Its lines are those its own active register links name, so a milestone or program, which no line lists among the work behind it, shows its own too
export const planOfItem = (item: WorkItemView, documents: readonly PlanDocument[], milestones: readonly PlanMilestone[]): Omit<PlanItemAnswer, 'note'> => {
  const numbers = new Set(item.links.filter((link) => link.kind === 'register' && link.removedAt === null).map((link) => Number(link.ref)))
  const holder = milestones.find((group) => group.id !== null && group.items.some((one) => one.id === item.id))
  return {
    id: item.id,
    title: item.title,
    ticketKey: item.ticketKey,
    ticketUrl: item.ticketUrl ?? null,
    kind: item.kind,
    stage: item.stage,
    stageLabel: item.stageLabel,
    milestone: holder === undefined ? null : { id: holder.id, title: holder.title, kind: holder.kind, path: holder.path },
    lines: documents.flatMap(({ sourceKind, sourceId, title, url, rows }) => rows.filter((row) => numbers.has(row.number)).map((row) => ({ ...row, document: { sourceKind, sourceId, title, url } }))),
  }
}

export const plansOf = (input: PlanInputs): PlansAnswer => {
  const known = input.items !== null
  return {
    work: input.work,
    note: plansNote(input.work, known),
    ownGroup: input.ownGroup,
    documents: planDocuments(input),
    milestones: planMilestones(input),
  }
}
