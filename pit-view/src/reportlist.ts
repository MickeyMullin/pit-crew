// src/reportlist.ts
// the reports viewer's list (section 8 of DESIGN.md, Drawer, Reports, and section 14, The Reports page): the stored reports, the files in the reports folder that are not stored yet, and the viewer's own posts on GitHub, as one list of entries, newest first, each saying where it came from. A review in tandem is one entry with its reviewers under it. Pure but for reading what it is given: nothing here writes, asks GitHub, or reads a report's text
import type { ViewerPost } from './github.ts'
import type { RecordedRole } from './models.ts'
import { stackTopOf } from './reports.ts'
import type { ReportListing, ReportVerdict } from './reports.ts'
import { modelAccessOf, sameCommit } from './reportstore.ts'
import type { ModelAccess, ReportKind, ReportSummary } from './reportstore.ts'

export type ReportSource = 'database' | 'disk' | 'github'

// what a run recorded of a model; name is null for a runner that was given none, which is Codex's own default
export type EntryModel = { id: string | null, name: string | null, runner: string | null, provider: string | null }

// how one model took part: which it was (null when nothing was recorded), how it is paid for, whether it was the fallback, and how it ended
export type EntryPart = { model: EntryModel | null, access: ModelAccess | null, fallback: boolean, outcome: string | null }

// one reviewer's attempt in a review in tandem. id is its stored draft and name its draft's file; both are null for an attempt that left no draft
export type EntryReviewer = EntryPart & { id: number | null, name: string | null, slot: number | null, attempt: number, at: string | null, verdict: ReportVerdict | null }

export type ReportEntry = EntryPart & {
  // the same for the same report on every read, and never shared by two entries
  key: string
  source: ReportSource
  prNumber: number
  title: string | null
  prState: 'open' | 'closed' | 'unknown'
  prClosedAt: string | null
  // a comment is a plain comment on GitHub, which may be no report
  kind: ReportKind | 'comment'
  // the stored report's id, for GET /api/stored-reports/<id>; null for every other source, and for drafts whose final report is not stored
  id: number | null
  // the report's file name; null for a GitHub post, and for drafts with no final report
  name: string | null
  runId: number | null
  // when the report was last written, or the post was made
  at: string
  reviewedCommit: string | null
  // null when the PR's head or the report's commit is not known
  isCurrentHead: boolean | null
  verdict: ReportVerdict | null
  posted: { form: string, url: string | null, at: string | null } | null
  notPostedReason: string | null
  // the file a stored report was imported from; null for one a run stored
  importedFrom: string | null
  supersededAt: string | null
  tandem: boolean
  degraded: boolean
  reviewers: EntryReviewer[]
}

// what the cache knows of a PR when its entries are listed
export type EntryPr = { title: string | null, state: 'open' | 'closed' | 'unknown', closedAt: string | null, headOid: string | null, own: boolean }

type Pr = (number: number) => EntryPr

const noPart: EntryPart = { model: null, access: null, fallback: false, outcome: null }

// a stored verdict in the two words the viewer knows; any other text reads as none
const verdictOf = (value: string | null): ReportVerdict | null => value === 'changesRequested' || value === 'clean' ? value : null

// a report names its commit in full or as a prefix, and a head that starts with it is the same commit, the rule GET /api/prs/<n>/reports/latest uses
const currentHead = (head: string | null, reviewed: string | null): boolean | null =>
  head === null || reviewed === null || reviewed === '' ? null : head.toLowerCase().startsWith(reviewed.toLowerCase())

const prFields = (pr: EntryPr, number: number): Pick<ReportEntry, 'prNumber' | 'title' | 'prState' | 'prClosedAt'> => ({ prNumber: number, title: pr.title, prState: pr.state, prClosedAt: pr.closedAt })

// the head a report's commit is compared with: the PR's own, or for a stack review the top layer's, which is what it read
const headFor = (name: string | null, stack: boolean, facts: EntryPr, pr: Pr): string | null => {
  if (!stack) return facts.headOid
  const top = stackTopOf(name)
  return top === null ? null : pr(top).headOid
}

const writtenAt = (row: ReportSummary): string => row.fileMtime !== null && row.fileMtime > row.createdAt ? row.fileMtime : row.createdAt

const partOfRow = (row: ReportSummary): EntryPart => ({
  model: row.modelId === null && row.model === null && row.runner === null ? null : { id: row.modelId, name: row.model, runner: row.runner, provider: row.provider },
  access: row.modelAccess,
  fallback: row.fallback,
  outcome: row.outcome,
})

const partOfRole = (role: RecordedRole): EntryPart => ({
  model: { id: role.id, name: role.model, runner: role.runner, provider: role.provider },
  access: modelAccessOf(role.runner, role.provider),
  fallback: role.fallback,
  outcome: role.outcome,
})

const bySlot = (a: EntryReviewer, b: EntryReviewer): number =>
  (a.slot ?? Infinity) - (b.slot ?? Infinity) || a.attempt - b.attempt || (a.name ?? '').localeCompare(b.name ?? '')

// the role a draft with no model of its own was written by, when its run recorded one the file names: PR-<n>-<id>.md is the entry's id, or the agent's own name for a reviewer started by hand
const roleOfDraft = (name: string | null, roles: readonly RecordedRole[]): RecordedRole | null => {
  const suffix = /^PR-\d+-(.+)\.md$/.exec(name ?? '')?.[1]?.toLowerCase()
  if (suffix === undefined) return null
  const named = roles.filter((role) => role.id?.toLowerCase() === suffix)
  const matched = named.length > 0 ? named : roles.filter((role) => role.runner === suffix)
  return matched.length === 1 ? matched[0] ?? null : null
}

// one report as it is grouped: a stored row, or a file not stored yet
type Piece = { row: ReportSummary, file: null } | { row: null, file: ReportListing }
type Final = { piece: Piece, drafts: Piece[] }

const numberOf = ({ row, file }: Piece): number => row === null ? file.number : row.prNumber
const commitOf = ({ row, file }: Piece): string | null => row === null ? file.sha : row.reviewedOid
// when it was first written, which orders a draft before its report
const createdOf = ({ row, file }: Piece): string => row === null ? file.modifiedAt : row.createdAt
const lastWritten = ({ row, file }: Piece): string => row === null ? file.modifiedAt : writtenAt(row)

// the reviewers of one review in tandem: a line per draft, stored or still a file, and one per attempt the run recorded that left no draft (a reviewer that timed out, say), so none is missing without a word
const reviewersOf = (drafts: readonly Piece[], roles: readonly RecordedRole[]): EntryReviewer[] => {
  const taken = new Set<RecordedRole>()
  const listed = drafts.map(({ row, file }): EntryReviewer => {
    if (row === null) {
      const role = roleOfDraft(file.name, roles)
      if (role !== null) taken.add(role)
      return { ...role === null ? noPart : partOfRole(role), id: null, name: file.name, slot: null, attempt: 1, at: file.modifiedAt, verdict: file.verdict }
    }
    const own = partOfRow(row)
    const conducted = roles.find((role) => role.role === 'reviewer' && role.slot !== undefined && role.slot === row.slot && (role.attempt ?? 1) === row.attempt)
    const role = conducted ?? (own.model === null ? roleOfDraft(row.fileName, roles) : roles.find((one) => one.role !== 'consolidator' && one.id !== null && one.id === row.modelId)) ?? null
    if (role !== null) taken.add(role)
    const part = own.model === null && role !== null ? { ...partOfRole(role), outcome: row.outcome } : own
    return { ...part, id: row.id, name: row.fileName, slot: row.slot, attempt: row.attempt, at: writtenAt(row), verdict: verdictOf(row.verdict) }
  })
  // one recorded role is the model a review was started with, not a reviewer of its own; the primary of an older tandem is the final report's
  const missing = roles.length <= 1 ? [] : roles.filter((role) => (role.role === 'reviewer' || role.role === 'secondary') && !taken.has(role))
  return [...listed, ...missing.map((role): EntryReviewer => ({ ...partOfRole(role), id: null, name: null, slot: role.slot ?? null, attempt: role.attempt ?? 1, at: null, verdict: null }))].sort(bySlot)
}

// a PR the cache no longer holds may still have its closing time on the row
const rowPrFields = (row: ReportSummary, facts: EntryPr): Pick<ReportEntry, 'prNumber' | 'title' | 'prState' | 'prClosedAt'> => ({
  ...prFields(facts, row.prNumber),
  ...facts.state === 'unknown' && row.prClosedAt !== null ? { prState: 'closed' as const } : {}, prClosedAt: facts.state === 'open' ? null : facts.closedAt ?? row.prClosedAt,
})

const storedEntry = (final: ReportSummary, drafts: readonly Piece[], pr: Pr): ReportEntry => {
  const facts = pr(final.prNumber)
  const tandem = final.tandem || drafts.length > 0
  return {
    ...partOfRow(final), ...rowPrFields(final, facts),
    key: `database:${final.id}`, source: 'database', kind: final.kind, id: final.id, name: final.fileName, runId: final.runId, at: writtenAt(final),
    reviewedCommit: final.reviewedOid, isCurrentHead: currentHead(headFor(final.fileName, final.command === 'review-stack', facts, pr), final.reviewedOid), verdict: verdictOf(final.verdict),
    posted: final.postedForm === null ? null : { form: final.postedForm, url: final.postedUrl, at: final.postedAt }, notPostedReason: final.notPostedReason,
    importedFrom: final.ingest === 'file' ? final.fileName : null, supersededAt: final.supersededAt, tandem, degraded: final.degraded,
    reviewers: tandem ? reviewersOf(drafts, final.models?.roles ?? []) : [],
  }
}

const fileKind = (file: ReportListing, facts: EntryPr): ReportKind => file.kind === 'fix' ? 'fix' : facts.own ? 'self' : 'review'

const fileEntry = (file: ReportListing, drafts: readonly Piece[], facts: EntryPr, pr: Pr): ReportEntry => ({
  ...noPart, ...prFields(facts, file.number),
  key: `disk:${file.name}`, source: 'disk', kind: fileKind(file, facts), id: null, name: file.name, runId: null, at: file.modifiedAt,
  reviewedCommit: file.sha, isCurrentHead: currentHead(headFor(file.name, stackTopOf(file.name) !== null, facts, pr), file.sha), verdict: file.verdict, posted: null, notPostedReason: null,
  importedFrom: null, supersededAt: null, tandem: drafts.length > 0, degraded: false, reviewers: reviewersOf(drafts, []),
})

// drafts with no final report, as one entry: the database's when any of them is stored
const draftsEntry = (drafts: readonly Piece[], pr: Pr): ReportEntry | null => {
  const sorted = drafts.toSorted((a, b) => lastWritten(b).localeCompare(lastWritten(a)))
  const newest = sorted[0]
  if (newest === undefined) return null
  const facts = pr(numberOf(newest))
  const rows = sorted.flatMap(({ row }) => row === null ? [] : [row])
  const [row] = rows
  const commit = commitOf(newest)
  return {
    ...noPart, ...row === undefined ? prFields(facts, numberOf(newest)) : rowPrFields(row, facts),
    // the oldest draft's id, which a draft stored later does not change
    key: row === undefined ? `disk:drafts:${numberOf(newest)}@${commit ?? 'none'}` : `database:drafts:${Math.min(...rows.map((one) => one.id))}`,
    source: row === undefined ? 'disk' : 'database', kind: row !== undefined ? row.kind : newest.file === null ? 'review' : fileKind(newest.file, facts), id: null, name: null, runId: row?.runId ?? null, at: lastWritten(newest),
    reviewedCommit: commit, isCurrentHead: currentHead(facts.headOid, commit), verdict: null, posted: null, notPostedReason: null,
    importedFrom: null, supersededAt: row !== undefined && rows.length === drafts.length && rows.every((one) => one.supersededAt !== null) ? row.supersededAt : null, tandem: true, degraded: row?.degraded ?? false,
    reviewers: reviewersOf(drafts, row?.models?.roles ?? []),
  }
}

// a draft a run did not store: a file, or a row imported from one. Only its PR, its commit, and its time say which review it was of
const isLoose = ({ row }: Piece): boolean => row === null || row.runId === null

// whether a run's report is a review in tandem whose drafts were written to the reports folder, so one of them may still be a file, or have been imported from it. A conductor's reviewers, which have slots, write theirs to the run's own folder
const draftsInFolder = (row: ReportSummary): boolean =>
  row.tandem && row.fileName === `PR-${row.prNumber}.md` && (row.models?.roles ?? []).every((role) => role.slot === undefined)

// the final report a draft is under, or null. A run's draft goes by the run's group. A loose one goes with the first final report of its PR and commit written at or after it, wherever each of the two is, else with the last, though never with a run's report from before it: that run was over. A stack's report takes none, since its own drafts are never listed
const finalOf = (draft: Piece, finals: readonly Final[]): Final | null => {
  if (!isLoose(draft)) return finals.find(({ piece }) => piece.row?.groupId === draft.row?.groupId && piece.row?.kind === draft.row?.kind) ?? null
  const near = finals
    .filter(({ piece }) => (piece.row ?? piece.file).kind !== 'fix' && stackTopOf(piece.file?.name ?? null) === null && sameCommit(commitOf(piece), commitOf(draft)) && (isLoose(piece) || (piece.row !== null && draftsInFolder(piece.row))))
    .sort((a, b) => createdOf(a.piece).localeCompare(createdOf(b.piece)))
  return near.find(({ piece }) => createdOf(piece) >= createdOf(draft)) ?? near.findLast(({ piece }) => isLoose(piece)) ?? null
}

// whether a file's report is stored already: the same file at the same time, or the same text in the same kind and role, which is how the import itself tells (importFiles in src/reportstore.ts). fix-ci's report is stored by nothing, so it is always the folder's, even with the text of a stored fix report. A stack review's row is on the PR its run was started from, so a stack's file may be any PR's row among those given
export const isImported = (file: ReportListing, rows: readonly ReportSummary[]): boolean => !file.name.startsWith('FIX-CI-') && rows.some((row) => {
  if ((row.command === 'review-stack') !== (stackTopOf(file.name) !== null)) return false
  if ((row.prNumber !== file.number && row.command !== 'review-stack') || (row.kind === 'fix') !== (file.kind === 'fix')) return false
  if (row.fileName === file.name && row.fileMtime === file.modifiedAt) return true
  return file.hash !== null && row.bodyHash === file.hash && (row.role === 'reviewer') === (file.draft !== null) && (file.draft === null || row.fileName === file.name)
})

// one PR's rows and files as entries: one per final report, a tandem's drafts under it whether each is stored or still a file, so a tandem only partly imported is still one entry; and one for the drafts of a review with no final report
const entriesOfPr = (rows: readonly ReportSummary[], files: readonly ReportListing[], pr: Pr): ReportEntry[] => {
  const pieces: Piece[] = [...rows.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id).map((row): Piece => ({ row, file: null })), ...files.filter((file) => !isImported(file, rows)).map((file): Piece => ({ row: null, file }))]
  const isDraft = ({ row, file }: Piece): boolean => row === null ? file.draft !== null : row.role === 'reviewer'
  const finals = pieces.filter((piece) => !isDraft(piece)).map((piece): Final => ({ piece, drafts: [] }))
  const alone: Piece[][] = []
  for (const draft of pieces.filter(isDraft)) {
    const home = finalOf(draft, finals)?.drafts ?? alone.find(([first]) => first !== undefined && isLoose(first) === isLoose(draft) && (isLoose(draft) ? sameCommit(commitOf(first), commitOf(draft)) : first.row?.groupId === draft.row?.groupId && first.row?.kind === draft.row?.kind))
    if (home === undefined) alone.push([draft])
    else home.push(draft)
  }
  return [
    ...finals.map(({ piece: { row, file }, drafts }) => row === null ? fileEntry(file, drafts, pr(file.number), pr) : storedEntry(row, drafts, pr)),
    ...alone.flatMap((drafts) => draftsEntry(drafts, pr) ?? []),
  ]
}

// a review that approves or requests changes is a verdict of its own; a comment and a dismissed review are none
const postVerdicts: Partial<Readonly<Record<ViewerPost['form'], ReportVerdict>>> = { approve: 'clean', requestChanges: 'changesRequested' }

// the viewer's posts on the PR as entries, whether or not Pit View made them. A post a stored report made is here too: that entry is the report, and this one is what GitHub has
export const githubEntries = (posts: readonly ViewerPost[], number: number, pr: Pr): ReportEntry[] => {
  const facts = pr(number)
  const used = new Map<string, number>()
  return posts.map((post) => {
    const base = `github:${number}:${post.url ?? `${post.kind}:${post.form}:${post.at}`}`
    const count = (used.get(base) ?? 0) + 1
    used.set(base, count)
    return {
      ...noPart, ...prFields(facts, number),
      key: count === 1 ? base : `${base}:${count}`, source: 'github' as const, kind: post.kind, id: null, name: null, runId: null, at: new Date(post.at).toISOString(),
      reviewedCommit: post.commit, isCurrentHead: currentHead(facts.headOid, post.commit), verdict: postVerdicts[post.form] ?? null,
      posted: { form: post.form, url: post.url, at: new Date(post.at).toISOString() }, notPostedReason: null,
      importedFrom: null, supersededAt: null, tandem: false, degraded: false, reviewers: [],
    }
  })
}

// newest first; entries of one moment keep one order, so a page never shows one twice
export const newestFirst = (entries: readonly ReportEntry[]): ReportEntry[] => entries.toSorted((a, b) => b.at.localeCompare(a.at) || b.prNumber - a.prNumber || a.key.localeCompare(b.key))

// the stored reports and the files not stored yet, as entries. The files are listed before the rows are read, so a file imported in between is only ever its row
export const reportEntries = (rows: readonly ReportSummary[], files: readonly ReportListing[], pr: Pr): ReportEntry[] => {
  const byPr = new Map<number, { rows: ReportSummary[], files: ReportListing[] }>()
  const of = (number: number): { rows: ReportSummary[], files: ReportListing[] } => {
    const found = byPr.get(number) ?? { rows: [], files: [] }
    byPr.set(number, found)
    return found
  }
  for (const row of rows) of(row.prNumber).rows.push(row)
  // a stack's report is stored on the PR its run was started from, which may not be the PR its file is listed for
  for (const file of files) if (stackTopOf(file.name) === null || !isImported(file, rows)) of(file.number).files.push(file)
  return [...byPr.values()].flatMap((one) => entriesOfPr(one.rows, one.files, pr))
}

// the Reports page's query

export const defaultPageSize = 50
export const maxPageSize = 200

export type ReportFilters = {
  pr?: number
  kind?: ReportKind
  verdict?: ReportVerdict | 'none'
  tandem?: boolean
  posted?: boolean
  source?: 'database' | 'disk'
  // the words searched for, each in the PR's number or title
  words: string[]
  page: number
  size: number
}

// what GET /api/reports answers: one page of the entries the filters keep. page is the one answered, the last when the one asked for is past it
export type ReportPage = { repo: string, total: number, page: number, pages: number, size: number, entries: ReportEntry[] }

const filterNames = ['pr', 'kind', 'verdict', 'tandem', 'posted', 'source', 'q', 'page', 'size']
const choices = <T extends string>(...values: T[]): readonly T[] => values

// the filters a query names, or what is wrong with it; a name given twice, or one that is none of these, is refused, so a mistyped filter never answers every report
export const reportFiltersOf = (query: URLSearchParams): ReportFilters | { error: string } => {
  const names = [...query.keys()]
  const unknown = names.find((name) => !filterNames.includes(name))
  if (unknown !== undefined) return { error: `${unknown} is not a filter; the filters are pr, kind, verdict, tandem, posted, source, and q, with page and size` }
  const repeated = names.find((name, index) => names.indexOf(name) !== index)
  if (repeated !== undefined) return { error: `${repeated} is given more than once` }
  const filters: ReportFilters = { words: (query.get('q') ?? '').toLowerCase().split(/\s+/).filter((word) => word !== ''), page: 1, size: defaultPageSize }
  const pr = query.get('pr')
  if (pr !== null) {
    if (!/^#?[1-9]\d{0,8}$/.test(pr)) return { error: 'pr must be a PR number' }
    filters.pr = Number(pr.replace('#', ''))
  }
  const kind = choices('review', 'self', 'fix').find((value) => value === query.get('kind'))
  if (kind !== undefined) filters.kind = kind
  else if (query.has('kind')) return { error: 'kind must be review, self, or fix' }
  const verdict = choices('changesRequested', 'clean', 'none').find((value) => value === query.get('verdict'))
  if (verdict !== undefined) filters.verdict = verdict
  else if (query.has('verdict')) return { error: 'verdict must be changesRequested, clean, or none' }
  const source = choices('database', 'disk').find((value) => value === query.get('source'))
  if (source !== undefined) filters.source = source
  else if (query.has('source')) return { error: 'source must be database or disk' }
  for (const name of ['tandem', 'posted'] as const) {
    const value = query.get(name)
    if (value === null) continue
    if (value !== 'true' && value !== 'false') return { error: `${name} must be true or false` }
    filters[name] = value === 'true'
  }
  for (const [name, most] of [['page', 1_000_000], ['size', maxPageSize]] as const) {
    const value = query.get(name)
    if (value === null) continue
    if (!/^[1-9]\d{0,6}$/.test(value) || Number(value) > most) return { error: `${name} must be a whole number from 1 to ${most}` }
    filters[name] = Number(value)
  }
  return filters
}

const keeps = (entry: ReportEntry, filters: ReportFilters): boolean => {
  if (filters.pr !== undefined && entry.prNumber !== filters.pr) return false
  if (filters.kind !== undefined && entry.kind !== filters.kind) return false
  if (filters.verdict !== undefined && (entry.verdict ?? 'none') !== filters.verdict) return false
  if (filters.tandem !== undefined && entry.tandem !== filters.tandem) return false
  if (filters.posted !== undefined && (entry.posted !== null) !== filters.posted) return false
  if (filters.source !== undefined && entry.source !== filters.source) return false
  const title = (entry.title ?? '').toLowerCase()
  return filters.words.every((word) => title.includes(word) || (/^#?\d+$/.test(word) && String(entry.prNumber).startsWith(word.replace('#', ''))))
}

export const reportPage = (repo: string, entries: readonly ReportEntry[], filters: ReportFilters): ReportPage => {
  const kept = newestFirst(entries.filter((entry) => keeps(entry, filters)))
  const pages = Math.max(1, Math.ceil(kept.length / filters.size))
  const page = Math.min(filters.page, pages)
  return { repo, total: kept.length, page, pages, size: filters.size, entries: kept.slice((page - 1) * filters.size, page * filters.size) }
}
