// src/buildstore.ts
// the builds of work items in work.sqlite (section 13 of DESIGN.md, Builds): one row per session, each naming the row it continues, with what Dispatch has still to be told of it in its outbox
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { RunRunner } from './config.ts'
import type { SuggestedModel } from './dispatch.ts'
import type { BuildModelSource } from './build.ts'
import { shellPath, shellWord } from './launcher.ts'

// start: the owner's Start. retry: the one fresh session on the other provider after a provider limit. answer: the session an answer went to
export type BuildKind = 'start' | 'retry' | 'answer'
// answered: it asked, and the session its answer went to goes on
export type BuildStatus = 'running' | 'needsInput' | 'answered' | 'done' | 'failed' | 'stopped'

// a claim, by the session it names, or a release (session null) that was sent and has no answer yet, so it may take effect at any time: written before it is sent, taken off by its answer, and otherwise watched until its outcome is known or can no longer matter. A row has at most one for a session, which stands for every such request of it. only: no other claim is ever made with this session, so one in Dispatch's log is this one. since: when Dispatch was first asked about it and answered, which starts the last day it is watched
export type Unanswered = { op: 'settle', session: string | null, only?: true, since?: string }
// one thing to tell Dispatch, kept until it has been told, or one request to watch
export type OutboxItem = { op: 'note', text: string } | { op: 'claim', model?: string, session?: string } | { op: 'release' } | Unanswered

export type Build = {
  id: number
  repo: string
  dispatchUrl: string
  dispatchId: number
  actor: string
  kind: BuildKind
  continues: number | null
  runner: RunRunner
  // null is Codex's own configured model
  model: string | null
  // the provider Hermes is told to run the model through; null for every other runner
  provider: string | null
  modelSource: BuildModelSource
  modelNotice: string | null
  size: SuggestedModel | null
  status: BuildStatus
  branch: string | null
  base: string | null
  baseSha: string | null
  // both written with ~
  worktree: string | null
  dir: string | null
  brief: string | null
  sessionId: string | null
  pid: number | null
  pidStartedAt: string | null
  startedAt: string
  finishedAt: string | null
  pr: number | null
  // the PR was read on GitHub, on the build's own branch; false when it is there on the build's word alone
  prSeen: boolean
  summary: string | null
  question: string | null
  // the owner's answer this session was given; null for any but an answer's
  answer: string | null
  // why it failed or was stopped, or what a finished build could not do
  note: string | null
  costUsd: number | null
  outbox: OutboxItem[]
  // the review that follows a finished build: whether it is still to be started, its run once there is one, and why there is none, or none yet
  reviewWanted: boolean
  reviewRun: number | null
  reviewNote: string | null
}

const columns: Readonly<Record<keyof Build, string>> = {
  id: 'id', repo: 'repo', dispatchUrl: 'dispatch_url', dispatchId: 'dispatch_id', actor: 'actor', kind: 'kind', continues: 'continues', runner: 'runner', model: 'model', provider: 'provider', modelSource: 'model_source', modelNotice: 'model_notice', size: 'size',
  status: 'status', branch: 'branch', base: 'base', baseSha: 'base_sha', worktree: 'worktree', dir: 'dir', brief: 'brief', sessionId: 'session_id', pid: 'pid', pidStartedAt: 'pid_started_at', startedAt: 'started_at', finishedAt: 'finished_at',
  pr: 'pr_number', prSeen: 'pr_seen', summary: 'summary', question: 'question', answer: 'answer', note: 'note', costUsd: 'cost_usd', outbox: 'outbox', reviewWanted: 'review_wanted', reviewRun: 'review_run', reviewNote: 'review_note',
}

const outboxOf = (value: SQLOutputValue | undefined): OutboxItem[] => {
  if (typeof value !== 'string') return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed as OutboxItem[] : []
  } catch {
    return []
  }
}

const toBuild = (row: Record<string, SQLOutputValue>): Build => {
  const values = Object.fromEntries(Object.entries(columns).map(([key, column]) => [key, row[column] ?? null]))
  return { ...values, outbox: outboxOf(row.outbox), prSeen: Number(row.pr_seen) === 1, reviewWanted: Number(row.review_wanted) === 1 } as unknown as Build
}

const stored = (key: keyof Build, value: Build[keyof Build]): string | number | null =>
  key === 'outbox' ? ((value as OutboxItem[]).length === 0 ? null : JSON.stringify(value)) : typeof value === 'boolean' ? Number(value) : value as string | number | null

export type NewBuild = Pick<Build, 'repo' | 'dispatchUrl' | 'dispatchId' | 'actor' | 'kind' | 'continues' | 'runner' | 'model' | 'modelSource' | 'modelNotice' | 'size' | 'startedAt'> & Partial<Pick<Build, 'branch' | 'base' | 'baseSha' | 'worktree' | 'brief' | 'answer' | 'sessionId' | 'pr' | 'provider'>>

// what a finished build ran on, which is what it proves
export type FinishedOn = Pick<Build, 'runner' | 'model' | 'provider'>

export type BuildStore = {
  create: (build: NewBuild) => Build
  update: (id: number, patch: Partial<Omit<Build, 'id'>>) => Build
  // a row whose session never started, as if it had not been made
  remove: (id: number) => void
  get: (id: number) => Build | null
  // an item's builds, newest first
  list: (dispatchUrl: string, dispatchId: number) => Build[]
  newest: (dispatchUrl: string, dispatchId: number) => Build | null
  running: () => Build[]
  // the rows with something left to do once their session has ended: Dispatch to tell, or a review to start
  pending: () => Build[]
  // what every build that finished with a PR seen on GitHub ran on, whichever repository or item it was of
  finishedOn: () => FinishedOn[]
  // every session a build ran in, for the scanners
  sessions: () => { repo: string, runner: string, sessionId: string | null, number: number | null }[]
}

export const openBuildStore = (db: DatabaseSync): BuildStore => {
  const get = (id: number): Build | null => {
    const row = db.prepare('SELECT * FROM builds WHERE id = ?').get(id)
    return row === undefined ? null : toBuild(row)
  }
  const write = (sql: string, patch: Partial<Build>, tail: (string | number)[]): number | bigint =>
    db.prepare(sql).run(...Object.entries(patch).map(([key, value]) => stored(key as keyof Build, value as Build[keyof Build])), ...tail).lastInsertRowid
  const names = (patch: Partial<Build>): string[] => Object.keys(patch).map((key) => columns[key as keyof Build])
  return {
    create: (build) => {
      const row: Partial<Build> = { ...build, status: 'running' }
      return get(Number(write(`INSERT INTO builds (${names(row).join(', ')}) VALUES (${names(row).map(() => '?').join(', ')})`, row, [])))!
    },
    update: (id, patch) => {
      if (Object.keys(patch).length > 0) write(`UPDATE builds SET ${names(patch).map((name) => `${name} = ?`).join(', ')} WHERE id = ?`, patch, [id])
      return get(id)!
    },
    remove: (id) => void db.prepare('DELETE FROM builds WHERE id = ?').run(id),
    get,
    list: (dispatchUrl, dispatchId) => db.prepare('SELECT * FROM builds WHERE dispatch_id = ? AND dispatch_url = ? ORDER BY id DESC').all(dispatchId, dispatchUrl).map(toBuild),
    newest: (dispatchUrl, dispatchId) => {
      const row = db.prepare('SELECT * FROM builds WHERE dispatch_id = ? AND dispatch_url = ? ORDER BY id DESC LIMIT 1').get(dispatchId, dispatchUrl)
      return row === undefined ? null : toBuild(row)
    },
    running: () => db.prepare('SELECT * FROM builds WHERE status = \'running\' ORDER BY id').all().map(toBuild),
    pending: () => db.prepare('SELECT * FROM builds WHERE outbox IS NOT NULL OR review_wanted = 1 ORDER BY id').all().map(toBuild),
    finishedOn: () => db.prepare('SELECT DISTINCT runner, model, provider FROM builds WHERE status = \'done\' AND pr_seen = 1').all()
      .map((row) => ({ runner: String(row.runner) as RunRunner, model: row.model === null ? null : String(row.model), provider: row.provider === null ? null : String(row.provider) })),
    sessions: () => db.prepare('SELECT repo, runner, session_id, pr_number FROM builds WHERE session_id IS NOT NULL ORDER BY id').all()
      .map((row) => ({ repo: String(row.repo), runner: String(row.runner), sessionId: String(row.session_id), number: row.pr_number === null ? null : Number(row.pr_number) })),
  }
}

// the command that goes on with an agy conversation by hand, null for any other runner: the pages list Claude, Codex, and Hermes sessions with theirs already, from the session scanners, and nothing scans agy's
const resumeOf = ({ runner, sessionId, worktree, model }: Build): string | null =>
  runner !== 'agy' || sessionId === null || worktree === null ? null : `cd ${shellPath(worktree)} && agy --conversation ${shellWord(sessionId)}${model === null ? '' : ` --model ${shellWord(model)}`}`

// a build as the pages and the API show it: never its brief, its process, or what Dispatch has still to be told in full
export type BuildView = Omit<Build, 'brief' | 'pid' | 'pidStartedAt' | 'prSeen' | 'outbox' | 'dispatchUrl'> & { untold: number, resume: string | null }

export const buildView = (build: Build): BuildView => {
  const { brief: _brief, pid: _pid, pidStartedAt: _started, prSeen: _seen, outbox, dispatchUrl: _url, ...shown } = build
  return { ...shown, untold: outbox.length, resume: resumeOf(build) }
}

// what the stage, the reason, and the item's page need of the item's newest build
export type BuildFact = Pick<Build, 'id' | 'runner' | 'model' | 'status' | 'question' | 'note' | 'branch' | 'pr' | 'startedAt'>

export const buildFact = ({ id, runner, model, status, question, note, branch, pr, startedAt }: Build): BuildFact => ({ id, runner, model, status, question, note, branch, pr, startedAt })
