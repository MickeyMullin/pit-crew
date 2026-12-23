// src/reportlist.ts
// the reports viewer's list (section 8 of DESIGN.md, Drawer, Reports, and section 14, The Reports page): the stored reports, the files in the reports folder that are not stored yet, and the viewer's own posts on GitHub, as one list of entries, newest first, each saying where it came from. A review in tandem is one entry with its reviewers under it. Pure but for reading what it is given: nothing here writes, asks GitHub, or reads a report's text
import type { ViewerPost } from './github.ts'
import type { RecordedRole } from './models.ts'
import type { ReportListing, ReportVerdict } from './reports.ts'
import { modelAccessOf } from './reportstore.ts'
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
const roleOfDraft = (row: ReportSummary, roles: readonly RecordedRole[]): RecordedRole | null => {
  const suffix = /^PR-\d+-(.+)\.md$/.exec(row.fileName ?? '')?.[1]?.toLowerCase()
  if (suffix === undefined) return null
  const named = roles.filter((role) => role.id?.toLowerCase() === suffix)
  const matched = named.length > 0 ? named : roles.filter((role) => role.runner === suffix)
  return matched.length === 1 ? matched[0] ?? null : null
}

// the reviewers of one review in tandem: a line per stored draft, and one per attempt the run recorded that left no draft (a reviewer that timed out, say), so none is missing without a word
const reviewersOf = (drafts: readonly ReportSummary[], roles: readonly RecordedRole[]): EntryReviewer[] => {
  const taken = new Set<RecordedRole>()
  const listed = drafts.map((row): EntryReviewer => {
    const own = partOfRow(row)
    const conducted = roles.find((role) => role.role === 'reviewer' && role.slot !== undefined && role.slot === row.slot && (role.attempt ?? 1) === row.attempt)
    const role = conducted ?? (own.model === null ? roleOfDraft(row, roles) : roles.find((one) => one.role !== 'consolidator' && one.id !== null && one.id === row.modelId)) ?? null
    if (role !== null) taken.add(role)
    const part = own.model === null && role !== null ? { ...partOfRole(role), outcome: row.outcome } : own
    return { ...part, id: row.id, name: row.fileName, slot: row.slot, attempt: row.attempt, at: writtenAt(row), verdict: verdictOf(row.verdict) }
  })
  // one recorded role is the model a review was started with, not a reviewer of its own; the primary of an older tandem is the final report's
  const missing = roles.length <= 1 ? [] : roles.filter((role) => (role.role === 'reviewer' || role.role === 'secondary') && !taken.has(role))
  return [...listed, ...missing.map((role): EntryReviewer => ({ ...partOfRole(role), id: null, name: null, slot: role.slot ?? null, attempt: role.attempt ?? 1, at: null, verdict: null }))].sort(bySlot)
}

// the stored rows as entries: one per final report, a tandem's drafts under it. A run's group holds one final report; the group of imported files is a PR and a commit, so a second report of that commit shares it, and a draft goes with the first final report written after it. Drafts with no final report are one entry of their own
export const storedEntries = (rows: readonly ReportSummary[], pr: Pr): ReportEntry[] => {
  const groups = new Map<string, ReportSummary[]>()
  for (const row of rows) {
    const key = `${row.prNumber} ${row.groupId} ${row.kind}`
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [row])
    else group.push(row)
  }
  const entries: ReportEntry[] = []
  for (const group of groups.values()) {
    const finals = group.filter((row) => row.role === 'consolidator').sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id)
    const draftsOf = new Map<ReportSummary | null, ReportSummary[]>()
    for (const draft of group.filter((row) => row.role === 'reviewer')) {
      const final = finals.find((row) => row.createdAt >= draft.createdAt) ?? finals.at(-1) ?? null
      draftsOf.set(final, [...draftsOf.get(final) ?? [], draft])
    }
    for (const final of finals) {
      const facts = pr(final.prNumber)
      const drafts = draftsOf.get(final) ?? []
      const tandem = final.tandem || drafts.length > 0
      entries.push({
        ...partOfRow(final), ...prFields(facts, final.prNumber),
        // a PR the cache no longer holds may still have its closing time on the row
        ...facts.state === 'unknown' && final.prClosedAt !== null ? { prState: 'closed' as const } : {}, prClosedAt: facts.state === 'open' ? null : facts.closedAt ?? final.prClosedAt,
        key: `database:${final.id}`, source: 'database', kind: final.kind, id: final.id, name: final.fileName, runId: final.runId, at: writtenAt(final),
        reviewedCommit: final.reviewedOid, isCurrentHead: currentHead(facts.headOid, final.reviewedOid), verdict: verdictOf(final.verdict),
        posted: final.postedForm === null ? null : { form: final.postedForm, url: final.postedUrl, at: final.postedAt }, notPostedReason: final.notPostedReason,
        importedFrom: final.ingest === 'file' ? final.fileName : null, supersededAt: final.supersededAt, tandem, degraded: final.degraded,
        reviewers: tandem ? reviewersOf(drafts, final.models?.roles ?? []) : [],
      })
    }
    const orphans = draftsOf.get(null)
    const newest = orphans?.toSorted((a, b) => writtenAt(b).localeCompare(writtenAt(a)) || b.id - a.id)[0]
    if (orphans === undefined || newest === undefined) continue
    const facts = pr(newest.prNumber)
    entries.push({
      ...noPart, ...prFields(facts, newest.prNumber),
      ...facts.state === 'unknown' && newest.prClosedAt !== null ? { prState: 'closed' as const } : {}, prClosedAt: facts.state === 'open' ? null : facts.closedAt ?? newest.prClosedAt,
      // the oldest draft's id, which a draft stored later does not change
      key: `database:drafts:${Math.min(...orphans.map((row) => row.id))}`, source: 'database', kind: newest.kind, id: null, name: null, runId: newest.runId, at: writtenAt(newest),
      reviewedCommit: newest.reviewedOid, isCurrentHead: currentHead(facts.headOid, newest.reviewedOid), verdict: null, posted: null, notPostedReason: null,
      importedFrom: null, supersededAt: orphans.every((row) => row.supersededAt !== null) ? newest.supersededAt : null, tandem: true, degraded: newest.degraded,
      reviewers: reviewersOf(orphans, newest.models?.roles ?? []),
    })
  }
  return entries
}

// whether a file's report is stored already: the same file at the same time, or the same text in the same kind and role, which is how the import itself tells (importFiles in src/reportstore.ts). fix-ci's report is stored by nothing, so it is always the folder's
export const isImported = (file: ReportListing, rows: readonly ReportSummary[]): boolean => rows.some((row) => {
  if (row.prNumber !== file.number || (row.kind === 'fix') !== (file.kind === 'fix')) return false
  if (row.fileName === file.name && row.fileMtime === file.modifiedAt) return true
  return file.hash !== null && row.bodyHash === file.hash && (row.role === 'reviewer') === (file.draft !== null) && (file.draft === null || row.fileName === file.name)
})

// the files not stored yet as entries. A PR's drafts of the commit its report is about are under it, as the import groups them; drafts of any other commit are an entry of their own, with no final report
export const diskEntries = (files: readonly ReportListing[], pr: Pr): ReportEntry[] => {
  const entries: ReportEntry[] = []
  const reviewer = (file: ReportListing): EntryReviewer => ({ ...noPart, id: null, name: file.name, slot: null, attempt: 1, at: file.modifiedAt, verdict: file.verdict })
  const entry = (file: ReportListing, final: boolean, drafts: readonly ReportListing[]): ReportEntry => {
    const facts = pr(file.number)
    return {
      ...noPart, ...prFields(facts, file.number),
      key: final ? `disk:${file.name}` : `disk:drafts:${file.number}@${file.sha ?? 'none'}`, source: 'disk', kind: file.kind === 'fix' ? 'fix' : facts.own ? 'self' : 'review', id: null, name: final ? file.name : null, runId: null, at: file.modifiedAt,
      reviewedCommit: file.sha, isCurrentHead: currentHead(facts.headOid, file.sha), verdict: final ? file.verdict : null, posted: null, notPostedReason: null,
      importedFrom: null, supersededAt: null, tandem: drafts.length > 0, degraded: false, reviewers: drafts.map(reviewer).sort(bySlot),
    }
  }
  const drafts = new Map<string, ReportListing[]>()
  const groupOf = (file: ReportListing): string => `${file.number}@${file.sha ?? 'none'}`
  for (const file of files) if (file.draft !== null) drafts.set(groupOf(file), [...drafts.get(groupOf(file)) ?? [], file])
  for (const file of files) {
    if (file.draft !== null) continue
    const own = file.kind === 'review' ? drafts.get(groupOf(file)) ?? [] : []
    if (own.length > 0) drafts.delete(groupOf(file))
    entries.push(entry(file, true, own))
  }
  for (const group of drafts.values()) {
    const newest = group.toSorted((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))[0]
    if (newest !== undefined) entries.push(entry(newest, false, group))
  }
  return entries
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
  const byPr = new Map<number, ReportSummary[]>()
  for (const row of rows) byPr.set(row.prNumber, [...byPr.get(row.prNumber) ?? [], row])
  return [...storedEntries(rows, pr), ...diskEntries(files.filter((file) => !isImported(file, byPr.get(file.number) ?? [])), pr)]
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
