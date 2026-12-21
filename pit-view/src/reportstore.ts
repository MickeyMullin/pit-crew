// src/reportstore.ts
// report storage (section 10 of DESIGN.md, Report storage): the reports table's rows, made from a run's result.json when it ends and from the files in reportsDir, the supersede rule, the PRs' closing times, the post a button makes later, and the weekly sweep's clock. Ingest is one-sided: this reads reportsDir and never writes to it, and the review commands never read or write the table
import { constants } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { reportRetentionDays } from './cache.ts'
import type { Cache, Run } from './cache.ts'
import { expandHome } from './config.ts'
import type { Clock } from './config.ts'
import { isTandemRun } from './launcher.ts'
import type { FixResult, Posted, ReviewResult } from './launcher.ts'
import type { RecordedRole, RunModels } from './models.ts'
import { branchReportName, isReportName, parseFixHead, parseReviewedBranch, parseReviewedCommit, parseVerdict, reportHash } from './reports.ts'
import { addDays, day, instantAt, localDateOf, weekdayOf } from './time.ts'

export { reportRetentionDays }

// the weekly sweep runs on Monday at this hour, local time
export const reportSweepWeekday = 1
export const reportSweepHour = 6

// a report longer than this is not stored, and a log line says so
export const maxStoredReportBytes = 2 * 1024 * 1024
// how much of a report is read for its verdict, as the drawer's listing reads it
const verdictBytes = 256 * 1024
const headLines = 20

export type ReportKind = 'review' | 'self' | 'fix'
export type ReportRole = 'consolidator' | 'reviewer'
export type ReportOutcome = 'done' | 'failed' | 'timedOut' | 'invalidDraft'
const reviewerOutcomes: readonly string[] = ['done', 'failed', 'timedOut', 'invalidDraft']
export type ModelAccess = 'claudeSubscription' | 'codexSubscription' | 'googleSubscription' | 'openrouter' | 'api'

// the commands whose reports are stored; an update and a relevancy check write none, and a sweep's summary is not a report
const storedCommands: readonly string[] = ['review-pr', 'review-stack', 'review-dependabot', 'fix-pr']

export type StoredReport = {
  id: number
  repo: string
  prNumber: number
  runId: number | null
  groupId: string
  kind: ReportKind
  command: string
  role: ReportRole
  slot: number | null
  attempt: number
  tandem: boolean
  degraded: boolean
  reviewedOid: string | null
  headRef: string | null
  model: string | null
  modelId: string | null
  runner: string | null
  provider: string | null
  modelAccess: ModelAccess | null
  modelChoice: string | null
  fallback: boolean
  outcome: ReportOutcome
  models: RunModels | null
  verdict: string | null
  findings: unknown[] | null
  fixAttempts: number | null
  ci: string | null
  postedForm: string | null
  postedUrl: string | null
  postedAt: string | null
  notPostedReason: string | null
  ingest: 'result' | 'file'
  fileName: string | null
  fileMtime: string | null
  bodyHash: string
  prClosedAt: string | null
  supersededAt: string | null
  body: string
  createdAt: string
  ingestedAt: string
}

// what the cache knows of one PR when a report of it is stored: whether it is open, closed (with when), or unknown to the cache, whether it is the viewer's own, and its head branch
export type PrFacts = { state: 'open' | 'closed' | 'unknown', closedAt: string | null, own: boolean, headRef: string | null }

// what one ingest reads against: the repository in effect, the reports folder as an absolute path, the PRs as the cache has them, and the viewer's own open PRs with their head branches, whose branch-named report (review-local's, written before the PR existed) is imported as the PR's self-review
export type IngestContext = { repo: string, reportsDir: string, facts: (number: number) => PrFacts, ownBranches?: readonly { number: number, headRef: string }[] }

// a PR's stored review as self-review detection and the duplicate-run guard read it (sections 5 and 10 of DESIGN.md): a final report of a review-pr review or self-review, never a draft, a fix report, or a stack or Dependabot review. file is the file it was imported from, and null for a report stored from a run's result
// at is the report's own time; writtenAt is the latest time its text was written to the reports folder, later than at when an import found the same text written again (a manual review that wrote the same report), which the duplicate-run guard compares with a review request
export type StoredReview = { id: number, number: number, kind: 'review' | 'self', reviewedOid: string | null, at: string, writtenAt: string, tandem: boolean, file: string | null }

// what a refresh cycle saw: the PRs it listed as open, those the closed search gave a closing time, and those that left the open list with none
export type SeenPrs = { open: readonly number[], closed: readonly { number: number, closedAt: string }[], gone: readonly number[] }

export type ReportStore = {
  // a run that ended: its final report, and a tandem's drafts present beside it, each a row; nothing for a run already stored or one whose command writes no report. Answers the rows stored or taken over from an earlier import of the same files
  ingestRun: (run: Run, context: IngestContext) => Promise<StoredReport[]>
  // the files in the reports folder newer than what is stored for their PR and commit, for an open PR or one inside its window; answers the rows stored
  importFiles: (context: IngestContext) => Promise<StoredReport[]>
  // a cycle's view of the PRs: a closing time set on the reports of a PR seen closed, and cleared on one seen open again
  syncPrStates: (repo: string, seen: SeenPrs) => void
  // a post Post it or the post button made later: on a run's final report, or on the stored report with a sweep row's hash
  recordRunPost: (runId: number, posted: Posted) => void
  recordRowPost: (repo: string, number: number, hash: string, posted: Posted) => void
  // a repository's reports, or one PR's, oldest first
  list: (repo: string, number?: number) => StoredReport[]
  // a repository's stored reviews by PR, each PR's newest first by the report's own time: what self-review detection and the duplicate-run guard read
  reviews: (repo: string) => Map<number, StoredReview[]>
  // the text of a PR's stored final report whose body has this hash, or null when none is stored: what a post from Pit View sends
  bodyOf: (repo: string, number: number, hash: string) => string | null
}

// how the model is paid for, derived and never observed: a pure function, so a registry setting can replace it later
export const modelAccessOf = (runner: string | null, provider: string | null): ModelAccess | null => {
  if (runner === 'claude') return 'claudeSubscription'
  if (runner === 'codex') return 'codexSubscription'
  if (runner === 'agy') return 'googleSubscription'
  if (runner === 'hermes') return provider === 'openrouter' ? 'openrouter' : 'api'
  return null
}

// every time the table holds, written with its milliseconds so that text order is time order
const stamp = (value: string | number): string => new Date(value).toISOString()

type Row = Record<string, unknown>

const text = (row: Row, key: string): string | null => typeof row[key] === 'string' ? row[key] : null
const num = (row: Row, key: string): number | null => row[key] === null || row[key] === undefined ? null : Number(row[key])
const json = <T>(row: Row, key: string): T | null => typeof row[key] === 'string' ? JSON.parse(row[key]) as T : null

const toReport = (row: Row): StoredReport => ({
  id: Number(row.id),
  repo: String(row.repo),
  prNumber: Number(row.pr_number),
  runId: num(row, 'run_id'),
  groupId: String(row.group_id),
  kind: String(row.kind) as ReportKind,
  command: String(row.command),
  role: String(row.role) as ReportRole,
  slot: num(row, 'slot'),
  attempt: Number(row.attempt),
  tandem: Number(row.tandem) === 1,
  degraded: Number(row.degraded) === 1,
  reviewedOid: text(row, 'reviewed_oid'),
  headRef: text(row, 'head_ref'),
  model: text(row, 'model'),
  modelId: text(row, 'model_id'),
  runner: text(row, 'runner'),
  provider: text(row, 'provider'),
  modelAccess: text(row, 'model_access') as ModelAccess | null,
  modelChoice: text(row, 'model_choice'),
  fallback: Number(row.fallback) === 1,
  outcome: String(row.outcome) as ReportOutcome,
  models: json<RunModels>(row, 'models'),
  verdict: text(row, 'verdict'),
  findings: json<unknown[]>(row, 'findings'),
  fixAttempts: num(row, 'fix_attempts'),
  ci: text(row, 'ci'),
  postedForm: text(row, 'posted_form'),
  postedUrl: text(row, 'posted_url'),
  postedAt: text(row, 'posted_at'),
  notPostedReason: text(row, 'not_posted_reason'),
  ingest: String(row.ingest) as 'result' | 'file',
  fileName: text(row, 'file_name'),
  fileMtime: text(row, 'file_mtime'),
  bodyHash: String(row.body_hash),
  prClosedAt: text(row, 'pr_closed_at'),
  supersededAt: text(row, 'superseded_at'),
  body: String(row.body),
  createdAt: String(row.created_at),
  ingestedAt: String(row.ingested_at),
})

// the columns a new row is written with, by name; every other column takes its default
type NewReport = Omit<StoredReport, 'id' | 'supersededAt'>

const columnOf: Record<keyof NewReport, string> = {
  repo: 'repo', prNumber: 'pr_number', runId: 'run_id', groupId: 'group_id', kind: 'kind', command: 'command', role: 'role', slot: 'slot', attempt: 'attempt', tandem: 'tandem', degraded: 'degraded',
  reviewedOid: 'reviewed_oid', headRef: 'head_ref', model: 'model', modelId: 'model_id', runner: 'runner', provider: 'provider', modelAccess: 'model_access', modelChoice: 'model_choice', fallback: 'fallback',
  outcome: 'outcome', models: 'models', verdict: 'verdict', findings: 'findings', fixAttempts: 'fix_attempts', ci: 'ci', postedForm: 'posted_form', postedUrl: 'posted_url', postedAt: 'posted_at',
  notPostedReason: 'not_posted_reason', ingest: 'ingest', fileName: 'file_name', fileMtime: 'file_mtime', bodyHash: 'body_hash', prClosedAt: 'pr_closed_at', body: 'body', createdAt: 'created_at', ingestedAt: 'ingested_at',
}

const valueOf = (value: unknown): SQLInputValue => {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (value !== null && typeof value === 'object') return JSON.stringify(value)
  return (value ?? null) as SQLInputValue
}

// one report file as read: its name, its modification time, and its text
type ReportFileRead = { name: string, mtime: string, text: string }

// the PR, the role, and the draft's suffix a name in the reports folder stands for: PR-<n>.md, PR-<n>-<suffix>.md, and FIX-<n>.md; anything else is not a report this stores
const codeOf = (error: unknown): string => String((error as NodeJS.ErrnoException | null)?.code ?? '')

type Named = { number: number, kind: 'review' | 'fix', role: ReportRole, suffix: string | null }
const nameOf = (name: string): Named | null => {
  if (!isReportName(name)) return null
  const fix = /^FIX-([1-9]\d*)\.md$/.exec(name)
  if (fix !== null) return { number: Number(fix[1]), kind: 'fix', role: 'consolidator', suffix: null }
  const own = /^PR-([1-9]\d*)\.md$/.exec(name)
  if (own !== null) return { number: Number(own[1]), kind: 'review', role: 'consolidator', suffix: null }
  const draft = /^PR-([1-9]\d*)-([A-Za-z0-9._-]+)\.md$/.exec(name)
  if (draft !== null) return { number: Number(draft[1]), kind: 'review', role: 'reviewer', suffix: draft[2] ?? null }
  return null
}

// whether two recorded commits are the same one: a full SHA and the prefix a report carries name the same commit, and two reports with no commit line are taken to be about the same one
const sameCommit = (a: string | null, b: string | null): boolean => {
  if (a === null || b === null) return a === b
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  return x.startsWith(y) || y.startsWith(x)
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

export type ReportStoreOptions = { db: DatabaseSync, clock: Clock, home: string, log?: (line: string) => void }

// the table is the cache's own (src/cache.ts, version 24); this reads and writes it through the cache's handle
export const openReportStore = ({ db, clock, home, log = () => {} }: ReportStoreOptions): ReportStore => {
  const now = (): string => stamp(clock.now())
  const all = (sql: string, params: Record<string, SQLInputValue> = {}): Row[] => db.prepare(sql).all(params) as Row[]
  const get = (sql: string, params: Record<string, SQLInputValue> = {}): Row | undefined => db.prepare(sql).get(params) as Row | undefined
  const exec = (sql: string, params: Record<string, SQLInputValue> = {}): number => Number(db.prepare(sql).run(params).changes)

  // a write that joins the transaction already open, or opens its own
  const atomically = <T>(work: () => T): T => {
    if (db.isTransaction) return work()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  // a file too large is said once per file and time, not at every cycle
  const toldTooLarge = new Set<string>()

  // one report file read whole, only when it is a regular file directly in the folder: a symbolic link is never followed, and a file over the limit is not read. A file that exists but cannot be read (a denied permission, an I/O error) is added to unreadable when the caller passes it, so an import can say its reading is incomplete; a file gone since the listing and a symbolic link are no failure
  const readFile = async (dir: string, name: string, unreadable?: string[]): Promise<ReportFileRead | null> => {
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (error) {
      if (!['ENOENT', 'ELOOP', 'EMLINK'].includes(codeOf(error))) unreadable?.push(name)
      return null
    }
    try {
      const info = await handle.stat()
      if (!info.isFile()) return null
      const mtime = stamp(info.mtimeMs)
      if (info.size > maxStoredReportBytes) {
        const key = `${dir}/${name}@${mtime}`
        if (!toldTooLarge.has(key)) {
          toldTooLarge.add(key)
          log(`reports: ${name} is not stored: it is ${info.size} bytes, over the 2 MiB a stored report may be`)
        }
        return null
      }
      const buffer = Buffer.alloc(info.size)
      const { bytesRead } = await handle.read(buffer, 0, info.size, 0)
      return { name, mtime, text: buffer.subarray(0, bytesRead).toString('utf8') }
    } catch {
      unreadable?.push(name)
      return null
    } finally {
      await handle.close()
    }
  }

  // the regular files directly in the folder; a missing folder has none, and a symbolic link is not a file here
  const listFiles = async (dir: string, strict = false): Promise<string[]> => {
    try {
      return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name).sort()
    } catch (error) {
      // an import reads a folder it cannot list (a denied permission, an I/O error) as a failure, never as an empty folder, so nothing decides from a table that may lack a report on disk
      if (strict && codeOf(error) !== 'ENOENT') throw new Error(`cannot list ${dir}: ${messageOf(error)}`)
      return []
    }
  }

  const insert = (report: NewReport): number => {
    const keys = Object.keys(columnOf) as (keyof NewReport)[]
    const params = Object.fromEntries(keys.map((key) => [key, valueOf(report[key])]))
    return Number(db.prepare(`INSERT INTO reports (${keys.map((key) => columnOf[key]).join(', ')}) VALUES (${keys.map((key) => `$${key}`).join(', ')})`).run(params).lastInsertRowid)
  }

  const byIds = (ids: readonly number[]): StoredReport[] => ids.flatMap((id) => {
    const row = get('SELECT * FROM reports WHERE id = $id', { id })
    return row === undefined ? [] : [toReport(row)]
  })

  // a PR's closing time for a new row: the cache's, or the one its other reports already carry
  const closedAtOf = (repo: string, number: number, facts: PrFacts): string | null => {
    if (facts.state === 'open') return null
    if (facts.state === 'closed' && facts.closedAt !== null) return stamp(facts.closedAt)
    return text(get('SELECT max(pr_closed_at) AS at FROM reports WHERE repo = $repo AND pr_number = $number', { repo, number }) ?? {}, 'at')
  }

  // storing a final report supersedes the PR's earlier final reports of the same kind and their drafts: every row of that PR and kind outside the rows just stored, when the newest final report is one of them; when an older report arrived late, it is the one superseded. Only a row whose superseded_at is null is ever set, so a row keeps the time it was first superseded. Nothing is deleted
  const supersede = (repo: string, number: number, kind: ReportKind, batch: readonly number[]): void => {
    if (batch.length === 0) return
    const newest = get('SELECT id FROM reports WHERE repo = $repo AND pr_number = $number AND kind = $kind AND role = \'consolidator\' ORDER BY created_at DESC, id DESC LIMIT 1', { repo, number, kind })
    if (newest === undefined) return
    const ids = batch.join(', ')
    if (batch.includes(Number(newest.id))) exec(`UPDATE reports SET superseded_at = $at WHERE repo = $repo AND pr_number = $number AND kind = $kind AND superseded_at IS NULL AND id NOT IN (${ids})`, { at: now(), repo, number, kind })
    else exec(`UPDATE reports SET superseded_at = $at WHERE superseded_at IS NULL AND id IN (${ids})`, { at: now() })
  }

  // an earlier import of the same text for the PR, in the run's kind and the same role, with no run, which a run that wrote it takes over; a draft's must also be the same file, so two drafts with the same text are each taken over by their own, and a review and a fix with the same text never take over each other's rows
  const importedTwin = (repo: string, number: number, kind: ReportKind, role: ReportRole, hash: string, name: string): number | null => {
    const row = get('SELECT id FROM reports WHERE repo = $repo AND pr_number = $number AND kind = $kind AND role = $role AND body_hash = $hash AND run_id IS NULL AND ingest = \'file\' AND ($role = \'consolidator\' OR file_name = $name) ORDER BY id DESC LIMIT 1', { repo, number, kind, role, hash, name })
    return row === undefined ? null : Number(row.id)
  }

  // a row taken over by its run keeps its id, and becomes the run's; this never writes superseded_at, which the supersede rule then sets or leaves as it does for any row of the batch
  const takeOver = (id: number, report: NewReport): void => {
    const keys = (Object.keys(columnOf) as (keyof NewReport)[]).filter((key) => key !== 'ingestedAt' && key !== 'prClosedAt')
    db.prepare(`UPDATE reports SET ${keys.map((key) => `${columnOf[key]} = $${key}`).join(', ')} WHERE id = $id`).run({ id, ...Object.fromEntries(keys.map((key) => [key, valueOf(report[key])])) })
  }

  const ingestRun = async (run: Run, context: IngestContext): Promise<StoredReport[]> => {
    if (!storedCommands.includes(run.command)) return []
    const result = run.result as ReviewResult | FixResult | null
    if (result === null || (result.schema !== 'pit-crew/review-result@1' && result.schema !== 'pit-crew/fix-result@1') || result.report === null) return []
    const dir = resolve(context.reportsDir)
    const path = resolve(expandHome(result.report, home))
    if (dirname(path) !== dir) return []
    const finalName = basename(path)
    const final = await readFile(dir, finalName)
    if (final === null) return []
    // a tandem's drafts are the files named after its report with a reviewer's id before .md, written since the run started
    const base = finalName.replace(/\.md$/, '')
    const startedAt = Date.parse(run.startedAt)
    const draftNames = isTandemRun(run.args) ? (await listFiles(dir)).filter((name) => name.startsWith(`${base}-`) && name.endsWith('.md') && name.length > base.length + 4 && isReportName(name)) : []
    const draftReads = (await Promise.all(draftNames.map((name) => readFile(dir, name)))).filter((read): read is ReportFileRead => read !== null && !(Date.parse(read.mtime) < startedAt))

    return atomically(() => {
      if (get('SELECT 1 AS found FROM reports WHERE run_id = $id', { id: run.id }) !== undefined) return []
      const { repo, number } = run
      const facts = context.facts(number)
      const fix = result.schema === 'pit-crew/fix-result@1'
      const kind: ReportKind = fix ? 'fix' : facts.own || run.reason === 'selfReview' ? 'self' : 'review'
      const tandem = isTandemRun(run.args)
      const degraded = run.models?.degraded === true
      const head = final.text.split('\n').slice(0, headLines)
      const reviewed = fix ? result.head?.sha ?? parseFixHead(head) : result.reviewed?.sha ?? parseReviewedCommit(head)
      const headRef = fix ? result.target?.branch ?? facts.headRef : facts.headRef
      const prClosedAt = closedAtOf(repo, number, facts)
      // the one recorded role goes on the final report, as a scheduled tandem records only the model it was started with. A tandem the owner starts records its primary and its secondary, and the primary consolidates, so the primary's goes there. Once a run records a consolidator (#1109), the consolidator's goes there and each reviewer's on the draft its registry id names
      const roles = run.models?.roles ?? []
      const finalRole: RecordedRole | null = roles.length <= 1 ? roles[0] ?? null : roles.find((role) => role.role === 'consolidator') ?? roles.find((role) => role.role === 'primary') ?? null
      const reviewerRoles = roles.length <= 1 ? [] : roles.filter((role) => role.role === 'reviewer')
      const ingestedAt = now()
      const shared = { repo, prNumber: number, runId: run.id, groupId: `run-${run.id}`, kind, command: run.command, attempt: 1, tandem, degraded, headRef, models: run.models, ingest: 'result' as const, prClosedAt, ingestedAt }
      const modelOf = (role: RecordedRole | null) => ({
        model: role?.model ?? null,
        modelId: role?.id ?? null,
        runner: role?.runner ?? null,
        provider: role?.provider ?? null,
        modelAccess: role === null ? null : modelAccessOf(role.runner, role.provider),
        // where a slot start's model came from; a start that read no slot, and a run recorded before the source was, has none
        modelChoice: role?.choice ?? null,
        fallback: role?.fallback ?? false,
      })
      const review = fix ? null : result as ReviewResult
      const finalReport: NewReport = {
        ...shared, ...modelOf(finalRole), role: 'consolidator', slot: null, outcome: 'done', reviewedOid: reviewed,
        verdict: review?.verdict ?? null, findings: review?.findings ?? null, fixAttempts: review?.fixAttempts ?? null, ci: review?.ci ?? null,
        postedForm: review?.posted?.form ?? null, postedUrl: review?.posted?.url ?? null, postedAt: review === null || review.posted === null ? null : stamp(run.finishedAt ?? ingestedAt), notPostedReason: review?.notPostedReason ?? null,
        fileName: final.name, fileMtime: final.mtime, bodyHash: reportHash(final.text), body: final.text, createdAt: final.mtime,
      }
      const ids: number[] = []
      const twin = importedTwin(repo, number, kind, 'consolidator', finalReport.bodyHash, final.name)
      if (twin === null) ids.push(insert(finalReport))
      else {
        takeOver(twin, finalReport)
        ids.push(twin)
      }
      draftReads.forEach((read, index) => {
        const suffix = read.name.slice(base.length + 1, -3)
        const role = reviewerRoles.find((candidate) => candidate.id === suffix) ?? null
        const draftHead = read.text.split('\n').slice(0, headLines)
        const draft: NewReport = {
          ...shared, ...modelOf(role), role: 'reviewer', slot: index + 1, outcome: role !== null && reviewerOutcomes.includes(role.outcome ?? '') ? role.outcome as ReportOutcome : 'done',
          reviewedOid: parseReviewedCommit(draftHead) ?? reviewed, verdict: parseVerdict(read.text.slice(0, verdictBytes)), findings: null, fixAttempts: null, ci: null,
          postedForm: null, postedUrl: null, postedAt: null, notPostedReason: null, fileName: read.name, fileMtime: read.mtime, bodyHash: reportHash(read.text), body: read.text, createdAt: read.mtime,
        }
        const draftTwin = importedTwin(repo, number, kind, 'reviewer', draft.bodyHash, read.name)
        if (draftTwin === null) ids.push(insert(draft))
        else {
          takeOver(draftTwin, draft)
          ids.push(draftTwin)
        }
      })
      // every row of this batch, taken over or inserted, follows the supersede rule, which only ever sets superseded_at on a row where it is null: a taken-over row keeps a superseded_at it already has, and when a newer final report of the PR came in between, every row of the batch still without one, a taken-over draft included, is superseded with the final report it belongs to
      supersede(repo, number, kind, ids)
      return byIds(ids)
    })
  }

  // whether a PR's files may be imported: an open PR, or one that closed less than the days kept ago, so a sweep is never undone; a PR the cache does not know is left alone
  const importable = (facts: PrFacts): boolean => {
    if (facts.state === 'open') return true
    if (facts.state !== 'closed' || facts.closedAt === null) return false
    return Date.parse(facts.closedAt) > clock.now() - reportRetentionDays * day
  }

  const importFiles = async (context: IngestContext): Promise<StoredReport[]> => {
    const dir = resolve(context.reportsDir)
    const names = await listFiles(dir, true)
    const unreadable: string[] = []
    // branch is set on a branch-named report whose name more than one own PR's branch gives: it is that PR's only when its Reviewed commit line names the PR's branch
    const byPr = new Map<number, { name: string, named: Named, branch: string | null }[]>()
    const add = (name: string, named: Named, branch: string | null = null): void => {
      byPr.set(named.number, [...byPr.get(named.number) ?? [], { name, named, branch }])
    }
    // the branch-named report of each of the viewer's own open PRs: the head branch with every character that is not alphanumeric, - or _ replaced by -, runs collapsed, plus .md, as section 5 names it. A name that is already a PR's or a fix report's is read as that, so a fix report never becomes a self-review
    const byBranch = new Map<string, { number: number, headRef: string }[]>()
    for (const own of context.ownBranches ?? []) {
      const name = branchReportName(own.headRef)
      if (nameOf(name) === null) byBranch.set(name, [...byBranch.get(name) ?? [], own])
    }
    for (const name of names) {
      const named = nameOf(name)
      if (named !== null) add(name, named)
      const owners = byBranch.get(name) ?? []
      for (const { number, headRef } of owners) add(name, { number, kind: 'review', role: 'consolidator', suffix: null }, owners.length > 1 ? headRef : null)
    }
    const stored: StoredReport[] = []
    for (const number of [...byPr.keys()].sort((a, b) => a - b)) {
      const facts = context.facts(number)
      if (!importable(facts)) continue
      const entries = byPr.get(number) ?? []
      // finals first, then the drafts by name, then the fix report
      const order = (entry: { named: Named }): number => entry.named.kind === 'fix' ? 2 : entry.named.role === 'consolidator' ? 0 : 1
      entries.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name))
      const reads = await Promise.all(entries.map(async (entry) => ({ ...entry, read: await readFile(dir, entry.name, unreadable) })))
      const draftNames = entries.filter((entry) => entry.named.role === 'reviewer').map((entry) => entry.name)
      stored.push(...atomically(() => {
        const { repo } = context
        const ids = new Map<ReportKind, number[]>()
        for (const { name, named, branch, read } of reads) {
          if (read === null) continue
          if (branch !== null && parseReviewedBranch(read.text.split('\n').slice(0, headLines)) !== branch) continue
          const kind: ReportKind = named.kind === 'fix' ? 'fix' : facts.own ? 'self' : 'review'
          const hash = reportHash(read.text)
          // the import key: the file's name and modification time; and the same text already stored, by any path, for the PR in the same kind and role, and for a draft in the same file, so two drafts with the same text, or a draft and a final report, are each stored
          if (get('SELECT 1 AS found FROM reports WHERE repo = $repo AND pr_number = $number AND ((file_name = $name AND file_mtime = $mtime) OR (body_hash = $hash AND kind = $kind AND role = $role AND ($role = \'consolidator\' OR file_name = $name)))', { repo, number, name, mtime: read.mtime, hash, kind, role: named.role }) !== undefined) {
            // the same text written again later is no new report, but its row keeps the newer write time, so a review that wrote the same report after a review request still counts as one made since it
            exec('UPDATE reports SET file_mtime = $mtime WHERE repo = $repo AND pr_number = $number AND body_hash = $hash AND kind = $kind AND role = $role AND ($role = \'consolidator\' OR file_name = $name) AND (file_mtime IS NULL OR file_mtime < $mtime)', { repo, number, name, mtime: read.mtime, hash, kind, role: named.role })
            continue
          }
          const head = read.text.split('\n').slice(0, headLines)
          const reviewed = named.kind === 'fix' ? parseFixHead(head) : parseReviewedCommit(head)
          // newer than the stored report for the same PR and commit, or not imported
          const rivals = all('SELECT reviewed_oid, created_at, file_name FROM reports WHERE repo = $repo AND pr_number = $number AND kind = $kind AND role = $role', { repo, number, kind, role: named.role })
            .filter((row) => sameCommit(text(row, 'reviewed_oid'), reviewed) && (named.role === 'consolidator' || text(row, 'file_name') === name))
          if (rivals.some((row) => String(row.created_at) >= read.mtime)) continue
          const id = insert({
            repo, prNumber: number, runId: null, groupId: `pr-${number}@${reviewed ?? 'none'}`, kind, command: named.kind === 'fix' ? 'fix-pr' : 'review-pr', role: named.role,
            slot: named.role === 'reviewer' ? draftNames.indexOf(name) + 1 : null, attempt: 1, tandem: named.kind === 'review' && (named.role === 'reviewer' || draftNames.length > 0), degraded: false,
            reviewedOid: reviewed, headRef: facts.headRef, model: null, modelId: null, runner: null, provider: null, modelAccess: null, modelChoice: null, fallback: false, outcome: 'done', models: null,
            verdict: named.kind === 'fix' ? null : parseVerdict(read.text.slice(0, verdictBytes)), findings: null, fixAttempts: null, ci: null,
            postedForm: null, postedUrl: null, postedAt: null, notPostedReason: null, ingest: 'file', fileName: name, fileMtime: read.mtime, bodyHash: hash,
            prClosedAt: closedAtOf(repo, number, facts), body: read.text, createdAt: read.mtime, ingestedAt: now(),
          })
          ids.set(kind, [...ids.get(kind) ?? [], id])
        }
        for (const [kind, batch] of ids) {
          if (batch.some((id) => get('SELECT 1 AS found FROM reports WHERE id = $id AND role = \'consolidator\'', { id }) !== undefined)) supersede(repo, number, kind, batch)
        }
        return byIds([...ids.values()].flat().sort((a, b) => a - b))
      }))
    }
    // every readable file is stored first, so one unreadable file holds nothing else back; the import then fails, so a reader that decides from the table (the duplicate-run guard) knows a report on disk may be missing from it
    if (unreadable.length > 0) throw new Error(`cannot read ${unreadable.join(', ')} in ${dir}`)
    return stored
  }

  const syncPrStates = (repo: string, seen: SeenPrs): void => atomically(() => {
    const open = new Set(seen.open)
    const at = now()
    // a closing time once set is kept; the closed search's own time comes before a PR that only left the list, and an open PR is cleared last, so a reopened PR the closed search still lists reads as open
    for (const { number, closedAt } of seen.closed) {
      if (!open.has(number)) exec('UPDATE reports SET pr_closed_at = $closedAt WHERE repo = $repo AND pr_number = $number AND pr_closed_at IS NULL', { repo, number, closedAt: stamp(closedAt) })
    }
    for (const number of seen.gone) {
      if (!open.has(number)) exec('UPDATE reports SET pr_closed_at = $at WHERE repo = $repo AND pr_number = $number AND pr_closed_at IS NULL', { repo, number, at })
    }
    for (const number of open) exec('UPDATE reports SET pr_closed_at = NULL WHERE repo = $repo AND pr_number = $number AND pr_closed_at IS NOT NULL', { repo, number })
  })

  const recordRunPost = (runId: number, posted: Posted): void => {
    exec('UPDATE reports SET posted_form = $form, posted_url = $url, posted_at = $at, not_posted_reason = NULL WHERE run_id = $runId AND role = \'consolidator\'', { runId, form: posted.form, url: posted.url, at: now() })
  }

  const recordRowPost = (repo: string, number: number, hash: string, posted: Posted): void => {
    exec('UPDATE reports SET posted_form = $form, posted_url = $url, posted_at = $at, not_posted_reason = NULL WHERE id = (SELECT id FROM reports WHERE repo = $repo AND pr_number = $number AND role = \'consolidator\' AND body_hash = $hash ORDER BY id DESC LIMIT 1)', { repo, number, hash, form: posted.form, url: posted.url, at: now() })
  }

  const list = (repo: string, number?: number): StoredReport[] => (number === undefined
    ? all('SELECT * FROM reports WHERE repo = $repo ORDER BY id', { repo })
    : all('SELECT * FROM reports WHERE repo = $repo AND pr_number = $number ORDER BY id', { repo, number })).map(toReport)

  // only the columns detection and the guard read, never the bodies. Both kinds are read with the kind kept: an own PR's detection and guard count only its self-reviews, an Others' PR's guard only its reviews, so a report stored while another viewer was in effect never counts on the wrong side
  const reviews = (repo: string): Map<number, StoredReview[]> => {
    const found = new Map<number, StoredReview[]>()
    // Stack and Dependabot reviews are reviews of Others' PRs too; only self-reviews are restricted to review-pr. A rewritten imported report is newest by its effective write time, not its original created_at.
    const rows = all('SELECT id, pr_number, kind, reviewed_oid, created_at, file_mtime, tandem, ingest, file_name FROM reports WHERE repo = $repo AND role = \'consolidator\' AND ((kind = \'self\' AND command = \'review-pr\') OR (kind = \'review\' AND command IN (\'review-pr\', \'review-stack\', \'review-dependabot\'))) ORDER BY MAX(created_at, COALESCE(file_mtime, created_at)) DESC, id DESC', { repo })
    for (const row of rows) {
      const number = Number(row.pr_number)
      const review: StoredReview = { id: Number(row.id), number, kind: row.kind === 'self' ? 'self' : 'review', reviewedOid: text(row, 'reviewed_oid')?.toLowerCase() ?? null, at: String(row.created_at), writtenAt: [String(row.created_at), text(row, 'file_mtime') ?? ''].reduce((latest, time) => time > latest ? time : latest), tandem: Number(row.tandem) === 1, file: row.ingest === 'file' ? text(row, 'file_name') : null }
      found.set(number, [...found.get(number) ?? [], review])
    }
    return found
  }

  const bodyOf = (repo: string, number: number, hash: string): string | null => {
    const row = get('SELECT body FROM reports WHERE repo = $repo AND pr_number = $number AND role = \'consolidator\' AND body_hash = $hash ORDER BY id DESC LIMIT 1', { repo, number, hash })
    const body = row === undefined ? null : text(row, 'body')
    // the hash is checked again on the text itself, so only the text that hash names is ever handed out
    return body !== null && reportHash(body) === hash ? body : null
  }

  return {
    ingestRun: async (run, context) => {
      try {
        return await ingestRun(run, context)
      } catch (error) {
        log(`reports: cannot store the report of run ${run.id}: ${messageOf(error)}`)
        return []
      }
    },
    importFiles,
    syncPrStates,
    recordRunPost,
    recordRowPost,
    list,
    reviews,
    bodyOf,
  }
}

// the weekly sweep's clock: Monday at reportSweepHour, local time

const sweepMinutes = reportSweepHour * 60

// the latest scheduled sweep at or before ms
export const lastScheduledSweep = (ms: number, timeZone: string): number => {
  const today = localDateOf(ms, timeZone)
  for (let back = 0; back <= 7; back += 1) {
    const date = addDays(today, -back)
    if (weekdayOf(date) !== reportSweepWeekday) continue
    const at = instantAt(date, sweepMinutes, timeZone)
    if (at <= ms) return at
  }
  return instantAt(addDays(today, -7 - ((weekdayOf(today) - reportSweepWeekday + 7) % 7)), sweepMinutes, timeZone)
}

// the first scheduled sweep after ms
export const nextScheduledSweep = (ms: number, timeZone: string): number => {
  const today = localDateOf(ms, timeZone)
  for (let ahead = 0; ahead <= 7; ahead += 1) {
    const date = addDays(today, ahead)
    if (weekdayOf(date) !== reportSweepWeekday) continue
    const at = instantAt(date, sweepMinutes, timeZone)
    if (at > ms) return at
  }
  return instantAt(addDays(today, 7 + ((reportSweepWeekday - weekdayOf(today) + 7) % 7)), sweepMinutes, timeZone)
}

// Pit View may not be running at the scheduled time, so a sweep is due whenever none has run, the last was more than 7 days ago, or a scheduled time has passed since it
export const sweepDue = (last: number | null, now: number, timeZone: string): boolean =>
  last === null || now - last > 7 * day || last < lastScheduledSweep(now, timeZone)

export type ReportSweeper = { check: (repo: string) => boolean }

// runs the sweep of one repository's reports when that repository's own last sweep makes it due, so a sweep of one repository never makes another wait, checked only once a refresh cycle of that repository has finished and set the closing times from what GitHub said, never at server start on the cached states, so a PR that reopened while the server was stopped is never swept on a stale closing time. It holds no timer of its own and the server still idles with nobody looking: the sweep runs at the first finished cycle on or after Monday at its hour. A sweep that fails is logged, and the next check tries again
export const createReportSweeper = ({ cache, clock, timeZone, log }: { cache: Pick<Cache, 'sweepReports' | 'lastReportSweep'>, clock: Clock, timeZone: string, log: (line: string) => void }): ReportSweeper => {
  const check = (repo: string): boolean => {
    try {
      const last = cache.lastReportSweep(repo)
      if (!sweepDue(last === null ? null : Date.parse(last), clock.now(), timeZone)) return false
      const deleted = cache.sweepReports(clock.now(), repo)
      log(`reports: the weekly sweep removed ${deleted} ${deleted === 1 ? 'report' : 'reports'} of ${repo}'s PRs closed ${reportRetentionDays} or more days ago`)
      return true
    } catch (error) {
      log(`reports: the weekly sweep failed: ${messageOf(error)}`)
      return false
    }
  }
  return { check }
}
