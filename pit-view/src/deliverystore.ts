// src/deliverystore.ts
// the deliveries table of work.sqlite (section 14 of DESIGN.md, The context rule): one row per start of a Fix session, Update branch, or Resolve conflicts, holding the context it ran in and why no better one was used, and, for one that waits for a busy session, everything needed to start it later, so a restart loses nothing
import type { DatabaseSync } from 'node:sqlite'
import type { Clock, RunnerName } from './config.ts'
import type { StartRequest } from './launcher.ts'

// resume: a session Pit View started, under its own id. fork: a copy of a session it did not start. handoff: a new session given the PR's handoff. fresh: a new session given a generated pack, or nothing when even that could not be made
export type ContextMode = 'resume' | 'fork' | 'handoff' | 'fresh'

// a better mode that was not used, the session it was about when there was one, and why
export type PassedOver = { mode: Exclude<ContextMode, 'fresh'>, sessionKey: string | null, why: string }

// starting: its checks are running and no process exists. waiting: its session is busy. started: its run exists, and is named before its process is. ended: it never started a run, and note says why
export type DeliveryState = 'starting' | 'waiting' | 'started' | 'ended'

// the owner's answer to a session that stopped to ask (section 15 of DESIGN.md): the question, the reply, and the session that asked, which the start goes back to before any other
export type DeliveredAnswer = { question: string, reply: string, sessionKey: string | null }

// a run its provider stopped, whose work this delivery takes to the other provider (section 14 of DESIGN.md, A provider that cannot go on): said is what the drawer reads of it, and told what the new session does
export type RetriedRun = { run: number, said: string, told: string }

export type NewDelivery = { request: StartRequest & { number: number, answer?: DeliveredAnswer }, headSha: string | null, base: string | null, viewer: string, actor: string, fresh: boolean, retry?: RetriedRun }

export type StartedIn = {
  runId: number
  // the provider the run is on
  runner: RunnerName
  mode: ContextMode
  sessionKey: string | null
  parentKey: string | null
  forkKey: string | null
  handoffId: number | null
  // written with ~
  cwd: string | null
  // why the session did not start in its own directory, or null when it did or there was no session
  cwdWhy: string | null
  passed: readonly PassedOver[]
  // the same, as the drawer says it
  words: string
  // the running total the session had reached when the run took it up; null when it is not known, and for a new session
  baseCostUsd: number | null
}

export type Delivery = Omit<StartedIn, 'runId' | 'runner' | 'mode' | 'words'> & {
  id: number
  repo: string
  number: number
  command: string
  args: string[]
  label: string
  // what is started, kept only while the delivery has not started
  request: NewDelivery['request'] | null
  fresh: boolean
  headSha: string | null
  base: string | null
  viewer: string
  state: DeliveryState
  // when it first waited, or null when it never did
  waitedAt: string | null
  mode: ContextMode | null
  // null until it has started
  runner: RunnerName | null
  runId: number | null
  // the run whose work it took to the other provider, or null
  retryOf: number | null
  // the owner's answer it carries, kept so that a retry carries it too
  answer: DeliveredAnswer | null
  words: string | null
  note: string | null
  createdAt: string
  updatedAt: string
}

// what a PR was when a run on it was asked for, and as whom, for a run that starts through no delivery (Fix CI by hand, Resolve P3s): a retry of it is held to these (section 14 of DESIGN.md, A provider that cannot go on)
export type RunStart = { headSha: string, base: string, viewer: string }

export type DeliveryStore = {
  // a delivery whose checks have passed; throws when the PR already has one that has not started
  create: (input: NewDelivery) => Delivery
  get: (id: number) => Delivery | null
  wait: (id: number, on: { sessionKey: string, why: string, passed: readonly PassedOver[] }) => void
  // a waiting delivery being tried again
  retry: (id: number) => void
  // the run and its context, written before the run's process exists; a second call for the same run, after a command that failed to start, replaces the first
  start: (id: number, started: StartedIn) => void
  end: (id: number, note: string) => void
  // every delivery that has not started, oldest first
  pending: () => Delivery[]
  waitingFor: (repo: string, number: number) => Delivery | null
  // the PR's deliveries, newest first
  list: (repo: string, number: number, limit?: number) => Delivery[]
  ofRun: (runId: number) => Delivery | null
  // what a run's own cost is reckoned from when it took up an earlier session; null for a run that started a new one
  baseOf: (runId: number) => { usd: number | null } | null
  // the delivery that took a run's work to the other provider, whatever became of it; there is never a second
  retryOfRun: (runId: number) => Delivery | null
  recordStart: (run: { id: number, repo: string, number: number }, start: RunStart) => void
  startOf: (run: { id: number, repo: string, number: number }) => RunStart | null
  // each fork's session key with its parent's, for the scanner to record. A Codex fork's own id is known only once its run has read it, so it is asked for by run
  parents: (sessionKeyOf: (runId: number) => string | null) => ReadonlyMap<string, string>
}

type Row = Record<string, unknown>
const str = (value: unknown): string | null => typeof value === 'string' ? value : null
const num = (value: unknown): number | null => typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null
const parsed = <T>(value: unknown, otherwise: T): T => {
  if (typeof value !== 'string') return otherwise
  try {
    return JSON.parse(value) as T
  } catch {
    return otherwise
  }
}

const toDelivery = (row: Row): Delivery => ({
  id: num(row.id) ?? 0,
  repo: str(row.repo) ?? '',
  number: num(row.pr_number) ?? 0,
  command: str(row.command) ?? '',
  args: parsed<string[]>(row.args, []),
  label: str(row.label) ?? '',
  request: parsed<Delivery['request']>(row.request, null),
  fresh: num(row.fresh) === 1,
  headSha: str(row.head_sha),
  base: str(row.base),
  viewer: str(row.viewer) ?? '',
  state: (str(row.state) ?? 'ended') as DeliveryState,
  waitedAt: str(row.waited_at),
  mode: str(row.mode) as ContextMode | null,
  sessionKey: str(row.session_key),
  parentKey: str(row.parent_key),
  forkKey: str(row.fork_key),
  handoffId: num(row.handoff_id),
  cwd: str(row.cwd),
  cwdWhy: str(row.cwd_why),
  passed: parsed<PassedOver[]>(row.passed, []),
  words: str(row.words),
  baseCostUsd: num(row.base_cost_usd),
  // every delivery from before the column ran on Claude
  runner: str(row.runner) === 'codex' ? 'codex' : str(row.mode) === null ? null : 'claude',
  runId: num(row.run_id),
  retryOf: num(row.retry_of),
  answer: parsed<DeliveredAnswer | null>(row.answer, null),
  note: str(row.note),
  createdAt: str(row.created_at) ?? '',
  updatedAt: str(row.updated_at) ?? '',
})

export const openDeliveryStore = ({ db, clock }: { db: DatabaseSync, clock: Clock }): DeliveryStore => {
  const iso = (): string => new Date(clock.now()).toISOString()
  const all = (sql: string, ...values: (string | number)[]): Delivery[] => db.prepare(sql).all(...values).map((row) => toDelivery(row as Row))
  const one = (sql: string, ...values: (string | number)[]): Delivery | null => all(sql, ...values)[0] ?? null
  const get = (id: number): Delivery | null => one('SELECT * FROM deliveries WHERE id = ?', id)
  return {
    create: ({ request, headSha, base, viewer, actor, fresh, retry }) => {
      const at = iso()
      const { lastInsertRowid } = db.prepare('INSERT INTO deliveries (repo, pr_number, command, args, label, request, fresh, head_sha, base, viewer, actor, retry_of, answer, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'starting\', ?, ?)')
        .run(request.repo, request.number, request.command, JSON.stringify(request.args), request.label, JSON.stringify(request), fresh ? 1 : 0, headSha, base, viewer, actor, retry?.run ?? null, request.answer === undefined ? null : JSON.stringify(request.answer), at, at)
      return get(Number(lastInsertRowid))!
    },
    get,
    wait: (id, { sessionKey, why, passed }) => {
      const at = iso()
      db.prepare('UPDATE deliveries SET state = \'waiting\', waited_at = COALESCE(waited_at, ?), session_key = ?, note = ?, passed = ?, updated_at = ? WHERE id = ? AND state <> \'ended\'').run(at, sessionKey, why, JSON.stringify(passed), at, id)
    },
    retry: (id) => {
      db.prepare('UPDATE deliveries SET state = \'starting\', updated_at = ? WHERE id = ? AND state = \'waiting\'').run(iso(), id)
    },
    start: (id, started) => {
      db.prepare('UPDATE deliveries SET state = \'started\', run_id = ?, runner = ?, mode = ?, session_key = ?, parent_key = ?, fork_key = ?, handoff_id = ?, cwd = ?, cwd_why = ?, passed = ?, words = ?, base_cost_usd = ?, request = NULL, note = NULL, updated_at = ? WHERE id = ?')
        .run(started.runId, started.runner, started.mode, started.sessionKey, started.parentKey, started.forkKey, started.handoffId, started.cwd, started.cwdWhy, JSON.stringify(started.passed), started.words, started.baseCostUsd, iso(), id)
    },
    end: (id, note) => {
      db.prepare('UPDATE deliveries SET state = \'ended\', note = ?, request = NULL, updated_at = ? WHERE id = ?').run(note, iso(), id)
    },
    pending: () => all('SELECT * FROM deliveries WHERE state IN (\'starting\', \'waiting\') ORDER BY id'),
    waitingFor: (repo, number) => one('SELECT * FROM deliveries WHERE repo = ? AND pr_number = ? AND state = \'waiting\'', repo, number),
    list: (repo, number, limit = 50) => all('SELECT * FROM deliveries WHERE repo = ? AND pr_number = ? ORDER BY id DESC LIMIT ?', repo, number, limit),
    ofRun: (runId) => one('SELECT * FROM deliveries WHERE run_id = ?', runId),
    baseOf: (runId) => {
      const row = one('SELECT * FROM deliveries WHERE run_id = ?', runId)
      return row === null || (row.mode !== 'resume' && row.mode !== 'fork') ? null : { usd: row.baseCostUsd }
    },
    retryOfRun: (runId) => one('SELECT * FROM deliveries WHERE retry_of = ?', runId),
    // a run id is the cache's, which counts from 1 again once it is rebuilt, so a later run of the same id replaces the record, and one of another PR is not read
    recordStart: ({ id, repo, number }, { headSha, base, viewer }) => {
      db.prepare('INSERT OR REPLACE INTO run_starts (run_id, repo, pr_number, head_sha, base, viewer, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, repo, number, headSha, base, viewer, iso())
    },
    startOf: ({ id, repo, number }) => {
      const row = db.prepare('SELECT * FROM run_starts WHERE run_id = ? AND repo = ? AND pr_number = ?').get(id, repo, number) as Row | undefined
      return row === undefined ? null : { headSha: str(row.head_sha)!, base: str(row.base)!, viewer: str(row.viewer)! }
    },
    parents: (sessionKeyOf) => new Map(all('SELECT * FROM deliveries WHERE run_id IS NOT NULL AND parent_key IS NOT NULL').flatMap((row): [string, string][] => {
      const key = row.forkKey ?? sessionKeyOf(row.runId!)
      return key === null ? [] : [[key, row.parentKey!]]
    })),
  }
}
