// src/research.ts
// research on register lines (section 16 of DESIGN.md, Research on register lines): pit-crew's research-items command, started by Pit View on a schedule or by hand, reads the open register lines from the API, looks into each one read-only in the clone, and leaves one research batch, a verdict and its evidence per line, in its run folder; Pit View checks the batch and posts it into the register as the intake's API would, under the actor research-items. The pure half comes first (the result and batch checks, the schedule, and the command line), then the runner, which spawns the command the way Write handoff spawns its fork: through the launcher's spawn and child environment, with its record in the work store, never in the cache
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isActiveAt, nextActiveStart } from './autoreview.ts'
import { missingCommandText } from './commands.ts'
import type { MissingCommands } from './commands.ts'
import { expandHome, tildePath } from './config.ts'
import type { Clock, Config, ResearchSettings, RunnerName } from './config.ts'
import { IntakeError, intakeSchema } from './intake.ts'
import type { Intake, RegisterLine } from './intake.ts'
import { codexInvocation, requestText } from './launcher.ts'
import type { Exit, Kill, OwnRead, Procs, Spawn } from './launcher.ts'
import type { Timers } from './poller.ts'
import { addDays, localDateOf, minute, startOfDate, startOfDay } from './time.ts'

export const researchCommand = 'research-items'
export const researchResultSchema = 'pit-crew/research-result@1'
// who the register records as having sent a research run's batch
export const researchActor = 'research-items'
// the verdicts a research batch may give a line, as the daily review's research named them
export const researchVerdicts = ['Done', 'In progress', 'Not started', 'Can\'t verify', 'Not code'] as const
export type ResearchVerdict = typeof researchVerdicts[number]
// the longest evidence one line may carry, well under the intake's own limit, so a verdict stays readable on a card
export const maxEvidence = 4_000
// how long a run may take before it is stopped, and how long its process group has after SIGTERM before SIGKILL
export const researchTimeoutMs = 60 * minute
export const researchStopGraceMs = 10_000
// how often the schedule is looked at, and how often a run found again after a restart is looked for its result
export const researchTickMs = minute
// the runs the view lists, newest first
export const researchListed = 10
// the most lines one run is handed; the command gives each about a minute and stops taking new ones 45 minutes in, well inside the run's hour
export const researchLinesPerRun = 40

export type ResearchStatus = 'running' | 'done' | 'failed'
export type ResearchOrigin = 'auto' | 'manual'

// one research run as the work store records it; dir and cwd are written with ~
export type ResearchRun = {
  id: number
  repo: string
  origin: ResearchOrigin
  actor: string | null
  runner: RunnerName
  model: string | null
  status: ResearchStatus
  startedAt: string
  finishedAt: string | null
  dir: string | null
  cwd: string | null
  sessionId: string | null
  // the open lines when it started, and what its result said it researched and left for the next run
  lines: number | null
  researched: number | null
  left: number | null
  // the intake batch its verdicts were posted as, and how many verdicts that was
  batch: number | null
  verdicts: number | null
  summary: string | null
  // why it failed: a kind such as noResult, badResult, badBatch, timedOut, or spawnFailed, then ': ' and the detail; for a run that did, the command's own error
  note: string | null
}

// the command's result.json
export type ResearchResult = {
  schema: typeof researchResultSchema
  command: typeof researchCommand
  status: 'done' | 'failed'
  batch: 'batch.json' | null
  researched: number
  left: number
  summary: string | null
  error: string | null
}

const resultFields = ['schema', 'command', 'status', 'batch', 'researched', 'left', 'summary', 'error']

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const clip = (text: string, max = 300): string => text.length > max ? `${text.slice(0, max)}…` : text

// result.json read strictly: every field named, nothing else, and a done run's batch is batch.json in its own folder, or null when it researched nothing
export const parseResearchResult = (text: string): { ok: true, value: ResearchResult } | { ok: false, error: string } => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { ok: false, error: `result.json is not JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!isObject(value)) return { ok: false, error: 'result.json must hold an object' }
  if (value.schema !== researchResultSchema) return { ok: false, error: `result.json: expected ${researchResultSchema}, found ${clip(JSON.stringify(value.schema) ?? 'nothing', 80)}` }
  const extra = Object.keys(value).find((key) => !resultFields.includes(key))
  if (extra !== undefined) return { ok: false, error: `result.json has a field this schema does not know: ${clip(JSON.stringify(extra), 80)}` }
  const missing = resultFields.find((key) => !Object.hasOwn(value, key))
  if (missing !== undefined) return { ok: false, error: `result.json lacks ${missing}` }
  if (value.command !== researchCommand) return { ok: false, error: `result.json: command must be ${researchCommand}` }
  if (value.status !== 'done' && value.status !== 'failed') return { ok: false, error: 'result.json: status must be done or failed' }
  if (value.batch !== null && value.batch !== 'batch.json') return { ok: false, error: 'result.json: batch must be "batch.json" or null' }
  if (!isCount(value.researched) || !isCount(value.left)) return { ok: false, error: 'result.json: researched and left must be whole numbers of 0 or more' }
  if (value.summary !== null && typeof value.summary !== 'string') return { ok: false, error: 'result.json: summary must be a string or null' }
  if (value.error !== null && typeof value.error !== 'string') return { ok: false, error: 'result.json: error must be a string or null' }
  if (value.status === 'done' && value.error !== null) return { ok: false, error: 'result.json: a done run has no error' }
  if (value.status === 'failed' && (value.error === null || value.error.trim() === '')) return { ok: false, error: 'result.json: a failed run says why in error' }
  if (value.status === 'done' && (value.batch === null) !== (value.researched === 0)) return { ok: false, error: 'result.json: a done run names batch.json exactly when it researched a line' }
  return { ok: true, value: value as ResearchResult }
}

const itemFields = ['key', 'number', 'verdict', 'evidence']
const sourceFields = ['kind', 'id', 'title', 'url', 'date']

// what a research batch may hold, beyond what the intake checks for every batch: a research source, and items that each name a line already on file by its number and carry only a verdict from the list and its evidence. So a research batch only ever sets the verdict and evidence of lines that exist, and never adds a line, a ranking, or a ticket. Null when it may be posted
export const researchBatchProblem = (body: unknown, onFile: (number: number) => boolean): string | null => {
  if (!isObject(body)) return 'the batch must be an object'
  const extra = Object.keys(body).find((key) => !['schema', 'source', 'items'].includes(key))
  if (extra !== undefined) return `a research batch has no ${clip(JSON.stringify(extra), 80)}; it holds schema, source, and items only`
  if (body.schema !== intakeSchema) return `the batch's schema must be ${intakeSchema}`
  if (!isObject(body.source) || body.source.kind !== 'research') return 'the batch\'s source.kind must be research'
  const sourceExtra = Object.keys(body.source).find((key) => !sourceFields.includes(key))
  if (sourceExtra !== undefined) return `source has a field this schema does not know: ${clip(JSON.stringify(sourceExtra), 80)}`
  if (!Array.isArray(body.items) || body.items.length === 0) return 'the batch must hold at least one item'
  const seen = new Set<number>()
  for (const [index, item] of body.items.entries()) {
    const where = `items[${index}]`
    if (!isObject(item)) return `${where} must be an object`
    const unknown = Object.keys(item).find((key) => !itemFields.includes(key))
    if (unknown !== undefined) return `${where} has ${clip(JSON.stringify(unknown), 80)}; a research item holds key, number, verdict, and evidence only`
    const number = item.number
    if (!Number.isSafeInteger(number) || (number as number) < 1) return `${where}.number must name a register line`
    if (seen.has(number as number)) return `${where} names line ${String(number)} a second time`
    seen.add(number as number)
    if (!onFile(number as number)) return `${where} names line ${String(number)}, which is not on file`
    if (!(researchVerdicts as readonly unknown[]).includes(item.verdict)) return `${where}.verdict must be one of ${researchVerdicts.join(', ')}`
    if (typeof item.evidence !== 'string' || item.evidence.trim() === '') return `${where}.evidence must say what the verdict rests on`
    if (item.evidence.length > maxEvidence) return `${where}.evidence is longer than ${maxEvidence} characters`
  }
  return null
}

// whether an auto run of the research started on ms's local day
const ranToday = (runs: readonly Pick<ResearchRun, 'origin' | 'startedAt'>[], ms: number, timeZone: string): boolean => {
  const from = startOfDay(ms, timeZone)
  const to = startOfDate(addDays(localDateOf(ms, timeZone), 1), timeZone)
  return runs.some((run) => {
    const at = Date.parse(run.startedAt)
    return run.origin === 'auto' && at >= from && at < to
  })
}

// whether the schedule starts a run now: on, inside its hours on a chosen day, no run in flight, and no scheduled run yet on this local day. A run started by hand neither counts nor holds the day's scheduled one back
export const researchDue = (settings: ResearchSettings | undefined, runs: readonly Pick<ResearchRun, 'origin' | 'startedAt' | 'status'>[], ms: number, timeZone: string): boolean =>
  settings?.enabled === true && isActiveAt(settings.hours, ms, timeZone) && !runs.some((run) => run.status === 'running') && !ranToday(runs, ms, timeZone)

// when the schedule next starts one, as far as the settings and the day's runs say: now while it is due, else the next time its hours open on a chosen day that has had no scheduled run; null while it is off
export const nextResearchAt = (settings: ResearchSettings | undefined, runs: readonly Pick<ResearchRun, 'origin' | 'startedAt' | 'status'>[], ms: number, timeZone: string): number | null => {
  if (settings?.enabled !== true) return null
  if (isActiveAt(settings.hours, ms, timeZone) && !ranToday(runs, ms, timeZone)) return ms
  return nextActiveStart(settings.hours, ms, timeZone)
}

// what the runner needs to make the command line
export type ResearchSpec = {
  runner: RunnerName
  apiUrl: string
  cwd: string
  runDir: string
  home: string
  sessionId: string
  claudeModel: string
  codexModel?: string
  reportsDir: string
  worktreesDir: string
}

// the command as the runner receives it: Claude in print mode with the request on stdin, under a session id of Pit View's choosing; Codex through the launcher's own command line and sandbox. The one argument besides the run folder is the address it reads the register from
export const researchInvocation = (spec: ResearchSpec): { command: string, args: string[], stdin: string | null } => {
  const args = [`--api=${spec.apiUrl}`]
  if (spec.runner === 'claude') {
    return {
      command: 'claude',
      args: ['-p', '--output-format', 'stream-json', '--verbose', '--model', spec.claudeModel, '--session-id', spec.sessionId, '--permission-mode', 'auto', '--add-dir', join(spec.home, 'agents')],
      stdin: requestText('/', researchCommand, args, spec.runDir),
    }
  }
  return codexInvocation({
    command: researchCommand,
    args,
    cwd: spec.cwd,
    runDir: spec.runDir,
    home: spec.home,
    sessionId: null,
    claudeModel: spec.claudeModel,
    ...(spec.codexModel === undefined ? {} : { codexModel: spec.codexModel }),
    reportsDir: spec.reportsDir,
    worktreesDir: spec.worktreesDir,
  })
}

// the lines one run researches, in order: first the lines no research batch has named yet, today's ranked ones in rank order and then the highest numbers; then the lines researched before, the one researched longest ago first, ties going the same way. A line researched now goes to the back, so every open line, ranked or not, is reached in turn and none is left out for good however many there are. lastResearched maps a line's number to the id of the newest research batch that named it
export type ResearchQueue = { lines: RegisterLine[], left: number }
export const researchQueue = (open: readonly RegisterLine[], ranks: ReadonlyMap<number, number>, lastResearched: ReadonlyMap<number, number>, limit: number = researchLinesPerRun): ResearchQueue => {
  const ordered = [...open].sort((a, b) => {
    const lastA = lastResearched.get(a.number) ?? 0
    const lastB = lastResearched.get(b.number) ?? 0
    if (lastA !== lastB) return lastA - lastB
    const rankA = ranks.get(a.number) ?? Number.POSITIVE_INFINITY
    const rankB = ranks.get(b.number) ?? Number.POSITIVE_INFINITY
    if (rankA !== rankB) return rankA - rankB
    return b.number - a.number
  })
  return { lines: ordered.slice(0, limit), left: Math.max(0, ordered.length - limit) }
}

// the newest research batch that named each line, read from the batches the register has stored
export const lastResearchedOf = (db: DatabaseSync): Map<number, number> => {
  const last = new Map<number, number>()
  for (const row of db.prepare('SELECT id, result FROM intake_batches WHERE source_kind = \'research\' ORDER BY id').all()) {
    let numbers: unknown = null
    try {
      numbers = (JSON.parse(String(row.result ?? '{}')) as { numbers?: unknown }).numbers
    } catch {
      continue
    }
    if (typeof numbers !== 'object' || numbers === null) continue
    for (const number of Object.values(numbers)) if (Number.isSafeInteger(number)) last.set(number as number, Number(row.id))
  }
  return last
}

// the work store's rows

const text = (value: SQLOutputValue | undefined): string | null => value === null || value === undefined ? null : String(value)
const integer = (value: SQLOutputValue | undefined): number | null => value === null || value === undefined ? null : Number(value)

const runOf = (row: Record<string, SQLOutputValue>): ResearchRun => ({
  id: Number(row.id),
  repo: String(row.repo),
  origin: row.origin === 'auto' ? 'auto' : 'manual',
  actor: text(row.actor),
  runner: row.runner === 'codex' ? 'codex' : 'claude',
  model: text(row.model),
  status: row.status === 'done' ? 'done' : row.status === 'failed' ? 'failed' : 'running',
  startedAt: String(row.started_at),
  finishedAt: text(row.finished_at),
  dir: text(row.dir),
  cwd: text(row.cwd),
  sessionId: text(row.session_id),
  lines: integer(row.lines),
  researched: integer(row.researched),
  left: integer(row.left_over),
  batch: integer(row.batch_id),
  verdicts: integer(row.verdicts),
  summary: text(row.summary),
  note: text(row.note),
})

export type ResearchEnd = Pick<ResearchRun, 'status' | 'researched' | 'left' | 'batch' | 'verdicts' | 'summary' | 'note'>

export const openResearchStore = (db: DatabaseSync, clock: Clock) => {
  const iso = (): string => new Date(clock.now()).toISOString()
  const get = (id: number): ResearchRun | null => {
    const row = db.prepare('SELECT * FROM research_runs WHERE id = ?').get(id)
    return row === undefined ? null : runOf(row)
  }
  return {
    get,
    list: (repo: string, limit: number): ResearchRun[] => db.prepare('SELECT * FROM research_runs WHERE repo = ? ORDER BY id DESC LIMIT ?').all(repo, limit).map(runOf),
    // every run the scheduler weighs: the running ones and the scheduled ones of the last two days, which is all a day's rule reads
    recent: (repo: string, sinceIso: string): ResearchRun[] => db.prepare('SELECT * FROM research_runs WHERE repo = ? AND (status = \'running\' OR started_at >= ?) ORDER BY id').all(repo, sinceIso).map(runOf),
    running: (): ResearchRun[] => db.prepare('SELECT * FROM research_runs WHERE status = \'running\' ORDER BY id').all().map(runOf),
    create: (fields: Pick<ResearchRun, 'repo' | 'origin' | 'actor' | 'runner' | 'model' | 'cwd' | 'lines'>): ResearchRun => {
      const id = Number(db.prepare('INSERT INTO research_runs (repo, origin, actor, runner, model, status, started_at, cwd, lines) VALUES (?, ?, ?, ?, ?, \'running\', ?, ?, ?)')
        .run(fields.repo, fields.origin, fields.actor, fields.runner, fields.model, iso(), fields.cwd, fields.lines).lastInsertRowid)
      return get(id)!
    },
    started: (id: number, fields: { dir: string, sessionId: string | null, pid: number | null }): void => {
      db.prepare('UPDATE research_runs SET dir = ?, session_id = ?, pid = ? WHERE id = ?').run(fields.dir, fields.sessionId, fields.pid, id)
    },
    // the start time ps gives for the run's pid, which tells its process from one that reused the pid after a restart
    pidStarted: (id: number, startedAt: string | null): void => {
      db.prepare('UPDATE research_runs SET pid_started_at = ? WHERE id = ?').run(startedAt, id)
    },
    process: (id: number): { pid: number | null, startedAt: string | null } => {
      const row = db.prepare('SELECT pid, pid_started_at FROM research_runs WHERE id = ?').get(id)
      return { pid: integer(row?.pid), startedAt: text(row?.pid_started_at) }
    },
    // a running run's end, written once: a run already ended keeps the end it has
    end: (id: number, end: ResearchEnd): ResearchRun => {
      db.prepare('UPDATE research_runs SET status = ?, finished_at = ?, researched = ?, left_over = ?, batch_id = ?, verdicts = ?, summary = ?, note = ? WHERE id = ? AND status = \'running\'')
        .run(end.status, iso(), end.researched, end.left, end.batch, end.verdicts, end.summary, end.note, id)
      return get(id)!
    },
  }
}

export type ResearchStore = ReturnType<typeof openResearchStore>

// the runner

// why a start is refused: the status the route answers it with, and the words
export class ResearchRefused extends Error {
  readonly status: number
  constructor (status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type ResearchDeps = {
  db: DatabaseSync
  intake: Intake
  spawn: Spawn
  kill: Kill
  // the start time of a pid, which tells a run's process from one that reused its pid (the launcher's procs)
  procs: Pick<Procs, 'startTime'>
  // a file in the run's own folder, read only when it is a plain file with one link (the launcher's readOwn)
  readOwn: (path: string) => Promise<OwnRead>
  // whether a folder is there, for the clone
  isDir: (path: string) => boolean
  clock: Clock
  timers: Timers
  timeZone: string
  home: string
  stateDir: string
  // the child's environment, the few variables every run's child gets
  env: Record<string, string>
  config: () => Config
  // the address the command reads the register from: this server's own loopback port
  apiUrl: () => string
  log: (line: string) => void
  newSessionId?: () => string
  missingCommands?: () => MissingCommands
  // after a batch is posted: the Inbox attaches lines by ticket key, as after any batch
  afterImport?: () => void
  timeoutMs?: number
  tickMs?: number
}

export type ResearchView = {
  settings: ResearchSettings | null
  // when the schedule next starts one, or null while it is off
  next: string | null
  // why a start would be refused now, or null when one would start
  blocked: string | null
  running: ResearchRun | null
  runs: ResearchRun[]
  // what a run started now would be: its runner and model, the open lines there are, how many of them it takes at most, and when it is stopped
  will: { runner: RunnerName, model: string | null, openLines: number, linesPerRun: number, stopAfterMinutes: number }
}

export type Research = {
  view: () => ResearchView
  // the open lines a run researches now, in order, and how many are left past them
  queue: () => ResearchQueue
  // starts a run now, or throws ResearchRefused
  start: (origin: ResearchOrigin, actor: string) => Promise<ResearchRun>
  // looks at the schedule now, as its timer does; resolves once a start it made has spawned
  tick: () => Promise<void>
  // resolves once the run has ended
  settled: (id: number) => Promise<ResearchRun>
  // after a config save: arms the timer when the schedule was turned on
  configChanged: () => void
  // stops the timer and waits for every settle in flight; a run's process keeps going, for the next start of the server to find
  close: () => Promise<void>
}

const resolvedPath = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

export const createResearch = (deps: ResearchDeps): Research => {
  const store = openResearchStore(deps.db, deps.clock)
  const timeoutMs = deps.timeoutMs ?? researchTimeoutMs
  const tickMs = deps.tickMs ?? researchTickMs
  const waiters = new Map<number, ((run: ResearchRun) => void)[]>()
  const settling = new Set<number>()
  const inFlight = new Set<Promise<unknown>>()
  // runs found running at the server's start: when their time is up, and when their process group was sent SIGTERM, once it was
  const recovered = new Map<number, { stopAt: number, termAt: number | null }>()
  let closed = false
  let timer: unknown = null
  let starting = false
  // the last refusal the schedule logged, so a refusal that stands is logged once, not every minute
  let lastRefusal: string | null = null

  const track = <T>(promise: Promise<T>): Promise<T> => {
    inFlight.add(promise)
    void promise.finally(() => inFlight.delete(promise)).catch(() => {})
    return promise
  }

  const repoOf = (): string => deps.config().repo

  const onFile = (number: number): boolean => deps.db.prepare('SELECT 1 FROM register WHERE number = ?').get(number) !== undefined

  // the open lines a run is handed: not dismissed, and open, as GET /api/register?status=open&dismissed=false answers them
  const openLines = (): number => deps.intake.register({ status: 'open', dismissed: false }).lines.length

  const runnerOf = (config: Config): RunnerName => config.research?.runner ?? config.agent.runner
  // the model the run's command line names: null for Codex with none set, which then uses its own default
  const modelOf = (config: Config): string | null => runnerOf(config) === 'claude' ? config.agent.claudeModel : config.agent.codexModel ?? null

  // why a start would be refused now, with the status the route answers
  const refusal = (): ResearchRefused | null => {
    const config = deps.config()
    const running = store.running().find((run) => run.repo === config.repo)
    if (running !== undefined) return new ResearchRefused(409, `research run ${running.id} is already running`)
    if (starting) return new ResearchRefused(409, 'a research run is starting')
    if (config.cloneDir === undefined) return new ResearchRefused(409, `set cloneDir in the config to your local clone of ${config.repo} before starting a research run`)
    if (!deps.isDir(expandHome(config.cloneDir, deps.home))) return new ResearchRefused(409, `the clone ${config.cloneDir} is not a folder`)
    if (runnerOf(config) === 'claude' && (deps.missingCommands?.() ?? new Set()).has(researchCommand)) return new ResearchRefused(409, missingCommandText(researchCommand))
    return null
  }

  const resolveWaiters = (run: ResearchRun): void => {
    for (const waiter of waiters.get(run.id) ?? []) waiter(run)
    waiters.delete(run.id)
  }

  const end = (id: number, ending: ResearchEnd): ResearchRun => {
    const run = store.end(id, ending)
    deps.log(`research: run ${id} ${run.status}${run.note === null ? '' : `: ${clip(run.note)}`}${run.verdicts === null || run.verdicts === 0 ? '' : `, ${run.verdicts} verdict${run.verdicts === 1 ? '' : 's'} posted as batch ${String(run.batch)}`}`)
    resolveWaiters(run)
    return run
  }

  const failed = (note: string, result: ResearchResult | null = null): ResearchEnd =>
    ({ status: 'failed', researched: result?.researched ?? null, left: result?.left ?? null, batch: null, verdicts: null, summary: result?.summary ?? null, note })

  // a run that ended with no result.json, or one that cannot be read: the batch.json it rewrites after each line holds the verdicts it finished, which are posted, under the same checks, while the run still reads as failed
  const partial = async (dir: string, why: string): Promise<ResearchEnd> => {
    const read = await deps.readOwn(join(dir, 'batch.json'))
    if (read.kind === 'absent') return failed(why)
    if (read.kind === 'unsafe') return failed(`${why}; its batch.json is not a plain file of its own, so nothing was posted`)
    let body: unknown
    try {
      body = JSON.parse(read.text)
    } catch {
      return failed(`${why}; its batch.json is not JSON, so nothing was posted`)
    }
    const problem = researchBatchProblem(body, onFile)
    if (problem !== null) return failed(`${why}; its batch.json was not posted: ${problem}`)
    try {
      const posted = deps.intake.importBatch(body, researchActor)
      try {
        deps.afterImport?.()
      } catch (error) {
        deps.log(`research: attaching lines after batch ${posted.batch}: ${messageOf(error)}`)
      }
      const verdicts = (body as { items: unknown[] }).items.length
      return { status: 'failed', researched: verdicts, left: null, batch: posted.batch, verdicts, summary: null, note: `${why}; the ${verdicts} verdict${verdicts === 1 ? '' : 's'} its batch.json held ${verdicts === 1 ? 'was' : 'were'} posted as batch ${posted.batch}` }
    } catch (error) {
      if (error instanceof IntakeError) return failed(`${why}; its batch.json was not posted: ${error.message}`)
      throw error
    }
  }

  // reads what the run left and posts its batch: result.json first, then batch.json when it names one. Nothing the run wrote is obeyed; the batch is checked as plain data before the intake stores it
  const settleFromFolder = async (run: ResearchRun, exit: Exit | null, timedOut: boolean): Promise<ResearchRun> => {
    const dir = expandHome(run.dir ?? '', deps.home)
    const how = exit === null ? 'it was found again after a restart' : exit.error !== null ? exit.error : exit.code === null ? `signal ${exit.signal ?? 'unknown'}` : `exit ${exit.code}`
    const read = await deps.readOwn(join(dir, 'result.json'))
    // a result that cannot be trusted or read, cut short by a stop or a crash while it was written, says nothing about the batch, which is checked on its own and posted when it passes, as when there is no result
    if (read.kind === 'unsafe') return end(run.id, await partial(dir, 'badResult: result.json is not a plain file of its own'))
    if (read.kind === 'absent') return end(run.id, await partial(dir, timedOut ? `timedOut: it ran past ${Math.round(timeoutMs / minute)} minutes and was stopped, with no result.json` : `noResult: it ended (${how}) without writing result.json`))
    const parsed = parseResearchResult(read.text)
    if (!parsed.ok) return end(run.id, await partial(dir, `badResult: ${parsed.error}`))
    const result = parsed.value
    if (result.status === 'failed') return end(run.id, failed(result.error ?? 'failed', result))
    if (result.batch === null) return end(run.id, { status: 'done', researched: result.researched, left: result.left, batch: null, verdicts: 0, summary: result.summary, note: null })
    const batchRead = await deps.readOwn(join(dir, 'batch.json'))
    if (batchRead.kind !== 'file') return end(run.id, failed(batchRead.kind === 'absent' ? 'badBatch: result.json names batch.json, which is not there' : 'badBatch: batch.json is not a plain file of its own', result))
    let body: unknown
    try {
      body = JSON.parse(batchRead.text)
    } catch (error) {
      return end(run.id, failed(`badBatch: batch.json is not JSON: ${messageOf(error)}`, result))
    }
    const problem = researchBatchProblem(body, onFile)
    if (problem !== null) return end(run.id, failed(`badBatch: ${problem}`, result))
    try {
      const posted = deps.intake.importBatch(body, researchActor)
      try {
        deps.afterImport?.()
      } catch (error) {
        deps.log(`research: attaching lines after batch ${posted.batch}: ${messageOf(error)}`)
      }
      return end(run.id, { status: 'done', researched: result.researched, left: result.left, batch: posted.batch, verdicts: (body as { items: unknown[] }).items.length, summary: result.summary, note: null })
    } catch (error) {
      if (error instanceof IntakeError) return end(run.id, failed(`badBatch: ${error.message}`, result))
      throw error
    }
  }

  const settle = (run: ResearchRun, exit: Exit | null, timedOut: boolean): Promise<ResearchRun> => {
    if (settling.has(run.id)) return new Promise((resolve) => waiters.set(run.id, [...waiters.get(run.id) ?? [], resolve]))
    settling.add(run.id)
    return track(settleFromFolder(run, exit, timedOut).catch((error: unknown) => end(run.id, failed(`badResult: ${messageOf(error)}`)))
      .finally(() => {
        settling.delete(run.id)
        recovered.delete(run.id)
      }))
  }

  const start = async (origin: ResearchOrigin, actor: string): Promise<ResearchRun> => {
    if (closed) throw new ResearchRefused(503, 'the server is closing')
    const refused = refusal()
    if (refused !== null) throw refused
    const config = deps.config()
    const cloneDir = config.cloneDir!
    const runner = runnerOf(config)
    const model = modelOf(config)
    const lines = openLines()
    const run = store.create({ repo: config.repo, origin, actor, runner, model, cwd: cloneDir, lines })
    // with no open line there is nothing to research, so no session is started for it
    if (lines === 0) return end(run.id, { status: 'done', researched: 0, left: 0, batch: null, verdicts: 0, summary: 'No open register line to research.', note: null })
    starting = true
    let exited: Promise<Exit>
    let timedOut = false
    let exitSeen = false
    try {
      const dir = join(deps.stateDir, 'research', String(run.id))
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const sessionId = runner === 'claude' ? (deps.newSessionId ?? randomUUID)() : ''
      const spec = researchInvocation({
        runner,
        apiUrl: deps.apiUrl(),
        cwd: expandHome(cloneDir, deps.home),
        runDir: dir,
        home: deps.home,
        sessionId,
        claudeModel: config.agent.claudeModel,
        ...(config.agent.codexModel === undefined ? {} : { codexModel: config.agent.codexModel }),
        reportsDir: resolvedPath(join(deps.home, 'agents', 'output')),
        worktreesDir: resolvedPath(join(deps.home, 'agents', 'worktrees')),
      })
      const child = deps.spawn({ command: spec.command, args: spec.args, cwd: expandHome(cloneDir, deps.home), env: deps.env, stdoutPath: join(dir, 'stream.jsonl'), stderrPath: join(dir, 'stderr.txt'), stdin: spec.stdin === null ? 'ignore' : 'pipe' })
      if (spec.stdin !== null) {
        child.stdin?.write(spec.stdin)
        child.stdin?.end()
      }
      store.started(run.id, { dir: tildePath(dir, deps.home), sessionId: runner === 'claude' ? sessionId : null, pid: child.pid })
      deps.log(`research: run ${run.id} started (${origin}) on ${runner} with ${lines} open line${lines === 1 ? '' : 's'}`)
      let ended = false
      let killTimer: unknown = null
      const signalGroup = (signal: NodeJS.Signals): void => {
        // a closed server has handed the run on to the next one, which stops it itself if it runs past its time
        if (ended || closed || child.pid === null || child.ended?.() === true) return
        try {
          deps.kill(-child.pid, signal)
        } catch (error) {
          deps.log(`research: run ${run.id}: cannot send ${signal} to process group ${child.pid}: ${messageOf(error)}`)
        }
      }
      const stopTimer = deps.timers.set(() => {
        if (ended || closed || child.ended?.() === true) return
        timedOut = true
        signalGroup('SIGTERM')
        killTimer = deps.timers.set(() => {
          killTimer = null
          signalGroup('SIGKILL')
        }, researchStopGraceMs)
      }, timeoutMs)
      exited = child.exited.finally(() => {
        ended = true
        exitSeen = true
        deps.timers.clear(stopTimer)
        if (killTimer !== null) deps.timers.clear(killTimer)
      })
    } catch (error) {
      return end(run.id, failed(`spawnFailed: ${messageOf(error)}`))
    } finally {
      starting = false
    }
    // the start time of its pid, for a later server to tell this process from one that reused the pid; an answer that comes after the exit may be another process's, and is dropped
    const pid = store.process(run.id).pid
    if (pid !== null) {
      void track(deps.procs.startTime(pid).catch(() => null).then((startedAt) => {
        if (!exitSeen) store.pidStarted(run.id, startedAt)
      }))
    }
    // the wait for the child is not tracked, so closing the server never waits on a run, which keeps going for the next start to find; only its settle is
    void exited.then((exit) => {
      if (!closed) void settle(store.get(run.id)!, exit, timedOut)
    })
    return store.get(run.id)!
  }

  // who holds the pid recorded for a run: 'ours' while it is alive with the start time recorded at the spawn, 'gone' once nothing holds it or a process with another start time does, and 'unknown' while it is alive but its start time, then or now, could not be read, which proves neither and is never signaled
  const holderOf = async (id: number): Promise<'ours' | 'gone' | 'unknown'> => {
    const { pid, startedAt } = store.process(id)
    if (pid === null) return 'gone'
    try {
      deps.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') return 'gone'
    }
    if (startedAt === null) return 'unknown'
    const current = await deps.procs.startTime(pid).catch(() => null)
    if (current === null) return 'unknown'
    return current === startedAt ? 'ours' : 'gone'
  }

  const signalRecovered = (id: number, signal: NodeJS.Signals): void => {
    const { pid } = store.process(id)
    if (pid === null) return
    try {
      deps.kill(-pid, signal)
      deps.log(`research: run ${id} found again after a restart ran past its time, so its process group ${pid} was sent ${signal}`)
    } catch (error) {
      deps.log(`research: run ${id}: cannot send ${signal} to process group ${pid}: ${messageOf(error)}`)
    }
  }

  // a run the last server left running: settled from its folder once its result is there. Once its time is up, its process group, while the pid is still that run's, is sent SIGTERM, then SIGKILL after the grace, and only then is the run settled, so a new run never starts beside it. A live pid that cannot be told from another process's is never signaled, and holds the run for one more hour before it is settled anyway, so a reused pid cannot hold it forever
  const lookAtRecovered = async (): Promise<void> => {
    for (const [id, state] of recovered) {
      const run = store.get(id)
      if (run === null || run.status !== 'running') {
        recovered.delete(id)
        continue
      }
      const read = await deps.readOwn(join(expandHome(run.dir ?? '', deps.home), 'result.json'))
      if (read.kind !== 'absent') {
        await settle(run, null, false)
        continue
      }
      const now = deps.clock.now()
      if (now < state.stopAt || closed) continue
      const holder = await holderOf(id)
      if (holder === 'unknown' && now < state.stopAt + timeoutMs) continue
      if (holder === 'ours') {
        if (state.termAt === null) {
          state.termAt = now
          signalRecovered(id, 'SIGTERM')
          continue
        }
        if (now < state.termAt + researchStopGraceMs) continue
        signalRecovered(id, 'SIGKILL')
      }
      await settle(run, null, true)
    }
  }

  const tick = async (): Promise<void> => {
    if (closed) return
    await lookAtRecovered()
    const config = deps.config()
    const now = deps.clock.now()
    const runs = store.recent(config.repo, new Date(now - 2 * 24 * 60 * minute).toISOString())
    if (!researchDue(config.research, runs, now, deps.timeZone)) return
    try {
      await start('auto', 'pit-view')
      lastRefusal = null
    } catch (error) {
      const why = messageOf(error)
      if (why !== lastRefusal) deps.log(`research: the scheduled run did not start: ${why}`)
      lastRefusal = why
    }
  }

  // the timer runs only while there is something for it to do: the schedule on, or a run the last server left running; a save that turns the schedule on arms it again (configChanged)
  const wanted = (): boolean => deps.config().research?.enabled === true || recovered.size > 0
  const schedule = (): void => {
    if (closed || timer !== null || !wanted()) return
    timer = deps.timers.set(() => {
      timer = null
      void track(tick().catch((error: unknown) => deps.log(`research: ${messageOf(error)}`))).finally(schedule)
    }, tickMs)
  }

  // the runs the last server left running are looked at again now and at every tick
  for (const run of store.running()) {
    recovered.set(run.id, { stopAt: Date.parse(run.startedAt) + timeoutMs, termAt: null })
    deps.log(`research: run ${run.id} was still running at the last stop; it is settled once its result is there, or once its hour is up and its process, while still its own, has been stopped`)
  }
  schedule()

  return {
    view: () => {
      const config = deps.config()
      const now = deps.clock.now()
      const runs = store.list(config.repo, researchListed)
      const next = nextResearchAt(config.research, store.recent(config.repo, new Date(now - 2 * 24 * 60 * minute).toISOString()), now, deps.timeZone)
      return {
        settings: config.research ?? null,
        next: next === null ? null : new Date(next).toISOString(),
        blocked: refusal()?.message ?? null,
        running: runs.find((run) => run.status === 'running') ?? null,
        runs,
        will: { runner: runnerOf(config), model: modelOf(config), openLines: openLines(), linesPerRun: researchLinesPerRun, stopAfterMinutes: Math.round(timeoutMs / minute) },
      }
    },
    queue: () => {
      const { lines, today } = deps.intake.register({ status: 'open', dismissed: false })
      return researchQueue(lines, new Map((today?.items ?? []).map((item) => [item.number, item.rank])), lastResearchedOf(deps.db))
    },
    start,
    tick: () => track(tick()),
    settled: (id) => {
      const run = store.get(id)
      if (run === null) return Promise.reject(new Error(`research run ${id} does not exist`))
      if (run.status !== 'running') return Promise.resolve(run)
      return new Promise((resolve) => waiters.set(id, [...waiters.get(id) ?? [], resolve]))
    },
    configChanged: schedule,
    close: async () => {
      closed = true
      if (timer !== null) deps.timers.clear(timer)
      timer = null
      while (inFlight.size > 0) await Promise.allSettled([...inFlight])
    },
  }
}
