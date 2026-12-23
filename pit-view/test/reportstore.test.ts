// test/reportstore.test.ts
// report storage (section 10 of DESIGN.md, Report storage): the reports table and its migration, the ingest of a run's result and of the files in the reports folder, the supersede rule, the PR's closing time, the weekly sweep on a fake clock, and the posted columns. Every fixture is invented (test/fixtures/reports.ts)
import assert from 'node:assert/strict'
import { chmod, lstat, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { isReviewedAtHead } from '../src/autoreview.ts'
import { selfReviewOf } from '../src/derive.ts'
import { githubTablesVersion, openCache, reportSweepQuery, schemaVersion } from '../src/cache.ts'
import type { Cache, Run } from '../src/cache.ts'
import { createReportSweeper, lastScheduledSweep, maxStoredReportBytes, modelAccessOf, nextScheduledSweep, openReportStore, reportRetentionDays, reportSweepHour, sweepDue } from '../src/reportstore.ts'
import type { IngestContext, PrFacts, ReportStore, StoredReport } from '../src/reportstore.ts'
import { foldSteps, stepsOf } from '../src/launcher.ts'
import { reportHash } from '../src/reports.ts'
import { fixBody, fixModels, heads, reportCases, reportsRepo, reviewBody } from './fixtures/reports.ts'
import type { ReportCase } from './fixtures/reports.ts'
import { fakeTime, fixResult, reviewResult, tempDir } from './helpers.ts'
import type { FakeTime } from './helpers.ts'

const day = 24 * 60 * 60_000
const repo = reportsRepo
// a Monday afternoon in New York
const monday = '2026-11-02T20:00:00.000Z'
const zone = 'America/New_York'

const isoOf = (ms: number): string => new Date(ms).toISOString()

type World = {
  home: string
  reportsDir: string
  time: FakeTime
  cache: Cache
  store: ReportStore
  logs: string[]
  facts: Map<number, PrFacts>
  context: () => IngestContext
  // writes files into the reports folder, each with the modification time given
  put: (files: Record<string, string>, at?: number) => Promise<void>
  // a finished run of a case, its report files written first
  finish: (found: ReportCase, patch?: Partial<Run>) => Promise<Run>
  cleanup: () => Promise<void>
}

const openFacts = (own = false, headRef: string | null = null): PrFacts => ({ state: 'open', closedAt: null, own, headRef })

const world = async (start = monday): Promise<World> => {
  const { dir: home, cleanup } = await tempDir()
  const reportsDir = join(home, 'agents', 'output')
  await mkdir(reportsDir, { recursive: true })
  const time = fakeTime(start)
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const logs: string[] = []
  const store = openReportStore({ db: cache.db, clock: time.clock, home, currentRun: cache.getRun, log: (line) => logs.push(line) })
  const facts = new Map<number, PrFacts>([
    [106, openFacts(false, reportCases.tandem.branch)],
    [107, openFacts(false, reportCases.degraded.branch)],
    [103, openFacts(true, reportCases.builtTandem.branch)],
    [113, openFacts(false, reportCases.byHand.branch)],
    [101, openFacts(true, reportCases.fix.branch)],
  ])
  const context = (): IngestContext => ({ repo, reportsDir, facts: (number) => facts.get(number) ?? { state: 'unknown', closedAt: null, own: false, headRef: null } })
  const put = async (files: Record<string, string>, at = time.clock.now()): Promise<void> => {
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(reportsDir, name), text, 'utf8')
      await utimes(join(reportsDir, name), new Date(at), new Date(at))
    }
  }
  const finish = async (found: ReportCase, patch: Partial<Run> = {}): Promise<Run> => {
    assert.ok(found.run)
    const startedAt = isoOf(time.clock.now())
    time.advance(60_000)
    await put(found.files)
    const created = cache.createRun({
      repo, number: found.number, command: found.run.command, args: found.run.args, label: found.run.label, runner: 'claude', cwd: '~/dev/orbit', sessionId: null, pid: null, pidStartedAt: null,
      startedAt, lastStepAt: null, step: null, stepState: null, finishedAt: null, status: 'running', result: null, note: null, costUsd: null, resume: null, models: found.run.models,
    }, (id) => `~/.local/state/pit-view/runs/${id}`)
    time.advance(60_000)
    return cache.updateRun(created.id, { status: 'done', result: found.result as never, finishedAt: isoOf(time.clock.now()), ...patch })
  }
  return { home, reportsDir, time, cache, store, logs, facts, context, put, finish, cleanup }
}

const finals = (rows: readonly StoredReport[]): StoredReport[] => rows.filter((row) => row.role === 'consolidator')
const drafts = (rows: readonly StoredReport[]): StoredReport[] => rows.filter((row) => row.role === 'reviewer')
const count = (cache: Cache): number => Number(cache.db.prepare('SELECT count(*) AS n FROM reports').get()?.n)

// the cache

test('the reports tables are as versions 24 and 25 made them: version 24 added the reports and report_sweeps tables, version 25 the repository of each sweep, and neither changed a GitHub table, nor did version 26, 28, 29, 31, 32, or 33 after them, while versions 27 and 30 did', () => {
  assert.equal(schemaVersion, 34)
  assert.equal(githubTablesVersion, 30)
  const cache = openCache({ path: ':memory:', clock: fakeTime().clock })
  const columns = cache.db.prepare('PRAGMA table_info(reports)').all().map((column) => String(column.name))
  assert.deepEqual(columns, [
    'id', 'repo', 'pr_number', 'run_id', 'group_id', 'kind', 'command', 'role', 'slot', 'attempt', 'tandem', 'degraded', 'reviewed_oid', 'head_ref',
    'model', 'model_id', 'runner', 'provider', 'model_access', 'model_choice', 'fallback', 'outcome', 'models', 'verdict', 'findings', 'fix_attempts', 'ci',
    'posted_form', 'posted_url', 'posted_at', 'not_posted_reason', 'ingest', 'file_name', 'file_mtime', 'body_hash', 'pr_closed_at', 'superseded_at', 'body', 'created_at', 'ingested_at',
  ])
  assert.deepEqual(cache.db.prepare('PRAGMA table_info(report_sweeps)').all().map((column) => String(column.name)), ['id', 'repo', 'at', 'cutoff', 'deleted'])
})

test('a version 24 cache whose report_sweeps has no repo column opens without error and gains it, its sweeps on record reading as no repository\'s, so each repository\'s first finished cycle sweeps', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'cache.sqlite')
    const time = fakeTime(monday)
    openCache({ path, clock: time.clock }).close()
    // the shape a build of version 24 made before the sweep was recorded per repository
    const old = new DatabaseSync(path)
    old.exec('DROP TABLE report_sweeps')
    old.exec('CREATE TABLE report_sweeps (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, cutoff TEXT NOT NULL, deleted INTEGER NOT NULL)')
    old.exec('INSERT INTO report_sweeps (at, cutoff, deleted) VALUES (\'2026-11-02T11:00:00.000Z\', \'2026-10-19T11:00:00.000Z\', 0)')
    old.exec('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, body, created_at, ingested_at) VALUES (\'octo-example/orbit\', 113, \'pr-113@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h\', \'text\', \'2026-11-02T12:00:00.000Z\', \'2026-11-02T12:00:00.000Z\')')
    old.exec('UPDATE meta SET value = \'24\' WHERE key = \'schemaVersion\'')
    old.close()
    const cache = openCache({ path, clock: time.clock })
    assert.equal(cache.db.prepare('SELECT value FROM meta WHERE key = \'schemaVersion\'').get()?.value, String(schemaVersion))
    assert.ok(cache.db.prepare('PRAGMA table_info(report_sweeps)').all().some((column) => column.name === 'repo'))
    assert.deepEqual(cache.db.prepare('SELECT repo, at FROM report_sweeps').all().map((row) => ({ ...row })), [{ repo: '', at: '2026-11-02T11:00:00.000Z' }])
    assert.equal(count(cache), 1)
    assert.equal(cache.lastReportSweep(repo), null)
    assert.equal(cache.sweepReports(time.clock.now(), repo), 0)
    assert.equal(cache.lastReportSweep(repo), monday)
    cache.close()
  } finally {
    await cleanup()
  }
})

test('a version 24 cache with the single-column reports_by_closed an earlier build made has it rebuilt on (repo, pr_closed_at), which the sweep query reads; a version 24 cache with the new index and a version 25 cache open with it unchanged; each keeps its reports, and a second open changes nothing', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const time = fakeTime(monday)
    const indexColumns = (db: DatabaseSync): string[] => db.prepare('PRAGMA index_info(reports_by_closed)').all().map((column) => String(column.name))
    const plan = (db: DatabaseSync): string => db.prepare(`EXPLAIN QUERY PLAN ${reportSweepQuery}`).all({ repo, cutoff: monday }).map((row) => String(row.detail)).join(' ')
    const cases: { name: string, version: string, oldIndex: boolean }[] = [
      { name: 'old-24.sqlite', version: '24', oldIndex: true },
      { name: 'new-24.sqlite', version: '24', oldIndex: false },
      { name: 'at-25.sqlite', version: '25', oldIndex: false },
    ]
    for (const { name, version, oldIndex } of cases) {
      const path = join(dir, name)
      openCache({ path, clock: time.clock }).close()
      const old = new DatabaseSync(path)
      if (oldIndex) {
        old.exec('DROP INDEX reports_by_closed')
        old.exec('CREATE INDEX reports_by_closed ON reports (pr_closed_at)')
        assert.deepEqual(indexColumns(old), ['pr_closed_at'])
      }
      old.exec('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, body, created_at, ingested_at) VALUES (\'octo-example/orbit\', 113, \'pr-113@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h\', \'text\', \'2026-11-02T12:00:00.000Z\', \'2026-11-02T12:00:00.000Z\')')
      old.prepare('UPDATE meta SET value = $version WHERE key = \'schemaVersion\'').run({ version })
      old.close()
      for (let open = 0; open < 2; open += 1) {
        const cache = openCache({ path, clock: time.clock })
        assert.equal(cache.db.prepare('SELECT value FROM meta WHERE key = \'schemaVersion\'').get()?.value, String(schemaVersion), name)
        assert.deepEqual(indexColumns(cache.db), ['repo', 'pr_closed_at'], name)
        assert.match(plan(cache.db), /USING (COVERING )?INDEX reports_by_closed \(repo=\? AND pr_closed_at<\?\)/, name)
        assert.equal(count(cache), 1, name)
        cache.close()
      }
    }
  } finally {
    await cleanup()
  }
})

test('a version 23 cache gains the reports tables in place, keeping its runs, sweeps, and ticks while version 27 refetches its PRs, and a stored report survives a restart and a rebuild', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'cache.sqlite')
    const time = fakeTime(monday)
    openCache({ path, clock: time.clock }).close()
    const old = new DatabaseSync(path)
    old.exec('DROP TABLE reports')
    old.exec('DROP TABLE report_sweeps')
    old.exec('INSERT INTO prs (repo, number, state, updated_at, head_oid, fetched_at, cycle, last_seen_at, data) VALUES (\'octo-example/orbit\', 106, \'open\', \'2026-11-02T12:00:00Z\', \'abc\', \'2026-11-02T12:00:00Z\', 1, \'2026-11-02T12:00:00Z\', \'{"number":106}\')')
    old.exec('INSERT INTO runs (repo, number, command, args, label, runner, cwd, dir, started_at, finished_at, status) VALUES (\'octo-example/orbit\', 106, \'review-pr\', \'["106"]\', \'Review\', \'claude\', \'~/dev/orbit\', \'~/runs/1\', \'2026-11-02T12:00:00Z\', \'2026-11-02T12:10:00Z\', \'done\')')
    old.exec('INSERT INTO sweeps (repo, command, args, label, runner, cwd, dir, started_at, finished_at, status) VALUES (\'octo-example/orbit\', \'review-dependabot-sweep\', \'[]\', \'Dependabot sweep\', \'claude\', \'~/dev/orbit\', \'~/sweeps/1\', \'2026-11-02T12:00:00Z\', \'2026-11-02T12:20:00Z\', \'done\')')
    old.exec('INSERT INTO ticks (repo, started_at, finished_at, state) VALUES (\'octo-example/orbit\', \'2026-11-02T12:00:00Z\', \'2026-11-02T12:00:05Z\', \'done\')')
    old.exec('UPDATE meta SET value = \'23\' WHERE key = \'schemaVersion\'')
    old.close()
    const cache = openCache({ path, clock: time.clock })
    // version 27 changed what the GitHub tables hold, so the cached PR is refetched; nothing else is
    assert.equal(Number(cache.db.prepare('SELECT count(*) AS n FROM prs').get()?.n), 0)
    assert.deepEqual(cache.db.prepare('SELECT number, command, status FROM runs').all().map((row) => ({ ...row })), [{ number: 106, command: 'review-pr', status: 'done' }])
    assert.deepEqual(cache.db.prepare('SELECT command, status FROM sweeps').all().map((row) => ({ ...row })), [{ command: 'review-dependabot-sweep', status: 'done' }])
    assert.deepEqual(cache.db.prepare('SELECT repo, state FROM ticks').all().map((row) => ({ ...row })), [{ repo: 'octo-example/orbit', state: 'done' }])
    assert.equal(cache.db.prepare('SELECT value FROM meta WHERE key = \'schemaVersion\'').get()?.value, String(schemaVersion))
    assert.equal(count(cache), 0)
    cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, body, created_at, ingested_at) VALUES ($repo, 113, \'pr-113@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h\', \'text\', $at, $at)').run({ repo, at: monday })
    cache.close()
    const again = openCache({ path, clock: time.clock })
    assert.equal(count(again), 1)
    // an older cache still has its GitHub tables rebuilt, and the reports are not one of them
    again.db.exec('UPDATE meta SET value = \'2\' WHERE key = \'schemaVersion\'')
    again.close()
    const rebuilt = openCache({ path, clock: time.clock })
    assert.equal(Number(rebuilt.db.prepare('SELECT count(*) AS n FROM prs').get()?.n), 0)
    assert.equal(count(rebuilt), 1)
    rebuilt.close()
  } finally {
    await cleanup()
  }
})

test('model access is derived from the runner and, for hermes, the provider: openrouter only for provider openrouter, api for any other, an unknown provider included', () => {
  assert.equal(modelAccessOf('claude', 'anthropic'), 'claudeSubscription')
  assert.equal(modelAccessOf('codex', 'openai'), 'codexSubscription')
  assert.equal(modelAccessOf('codex', null), 'codexSubscription')
  assert.equal(modelAccessOf('hermes', 'openrouter'), 'openrouter')
  assert.equal(modelAccessOf('hermes', 'deepinfra'), 'api')
  assert.equal(modelAccessOf('hermes', null), 'api')
  // an agy run uses the owner's own Google sign-in, as Claude and Codex use theirs
  assert.equal(modelAccessOf('agy', 'google'), 'googleSubscription')
  assert.equal(modelAccessOf(null, null), null)
})

// ingest from a run

test('a tandem whose two reviewers ran on two models stores its final report and one row per draft, each with its own model and slot', async () => {
  const w = await world()
  try {
    const run = await w.finish(reportCases.tandem)
    const stored = await w.store.ingestRun(run, w.context())
    assert.equal(stored.length, 3)
    const [final] = finals(stored)
    assert.ok(final)
    const body = reportCases.tandem.files['PR-106.md']
    assert.deepEqual({ ...final, id: 0 }, {
      id: 0, repo, prNumber: 106, runId: run.id, groupId: `run-${run.id}`, kind: 'review', command: 'review-pr', role: 'consolidator', slot: null, attempt: 1, tandem: true, degraded: false,
      reviewedOid: heads[106], headRef: reportCases.tandem.branch, model: 'opus', modelId: 'opus', runner: 'claude', provider: 'anthropic', modelAccess: 'claudeSubscription', modelChoice: null, fallback: false,
      outcome: 'done', models: reportCases.tandem.run.models, verdict: 'changesRequested', findings: [{ priority: 'P1', summary: 'Retry loop never backs off', files: ['src/retry.ts'], file: 'src/retry.ts', line: 12, body: 'The retry loop sleeps a fixed second, so a failing call is retried at full rate.' }], fixAttempts: 1, ci: 'green',
      postedForm: 'requestChanges', postedUrl: 'https://github.com/octo-example/orbit/pull/106#pullrequestreview-1', postedAt: run.finishedAt, notPostedReason: null,
      ingest: 'result', fileName: 'PR-106.md', fileMtime: isoOf(Date.parse(monday) + 60_000), bodyHash: reportHash(body), prClosedAt: null, supersededAt: null, body,
      createdAt: isoOf(Date.parse(monday) + 60_000), ingestedAt: isoOf(w.time.clock.now()),
    })
    assert.deepEqual(drafts(stored).map((row) => [row.slot, row.fileName, row.model, row.modelId, row.runner, row.provider, row.modelAccess, row.outcome, row.groupId, row.tandem, row.verdict, row.reviewedOid, row.runId]), [
      [1, 'PR-106-gpt-6.1-terra.md', 'gpt-6.1-terra', 'gpt-6.1-terra', 'codex', 'openai', 'codexSubscription', 'done', `run-${run.id}`, true, 'changesRequested', heads[106].slice(0, 7), run.id],
      [2, 'PR-106-sonnet.md', 'sonnet', 'sonnet', 'claude', 'anthropic', 'claudeSubscription', 'done', `run-${run.id}`, true, 'changesRequested', heads[106].slice(0, 7), run.id],
    ])
    assert.deepEqual(w.store.list(repo, 106).map((row) => row.id), stored.map((row) => row.id))
  } finally {
    await w.cleanup()
  }
})

test('the built tandem puts its one recorded model on the final row, and its drafts\' models stay null', async () => {
  const w = await world()
  try {
    const run = await w.finish(reportCases.builtTandem)
    const stored = await w.store.ingestRun(run, w.context())
    const [final] = finals(stored)
    assert.deepEqual([final?.kind, final?.model, final?.modelId, final?.runner, final?.provider, final?.modelAccess, final?.tandem, final?.notPostedReason, final?.postedForm], ['self', 'sonnet', 'sonnet', 'claude', 'anthropic', 'claudeSubscription', true, 'ownPr', null])
    assert.deepEqual(drafts(stored).map((row) => [row.slot, row.fileName, row.kind, row.model, row.modelId, row.runner, row.provider, row.modelAccess, row.fallback]), [
      [1, 'PR-103-gpt-6.1-terra.md', 'self', null, null, null, null, null, false],
      [2, 'PR-103-sonnet.md', 'self', null, null, null, null, null, false],
    ])
  } finally {
    await w.cleanup()
  }
})

test('a degraded tandem stores its one surviving draft, and both rows say it was degraded', async () => {
  const w = await world()
  try {
    const run = await w.finish(reportCases.degraded)
    const stored = await w.store.ingestRun(run, w.context())
    assert.deepEqual(stored.map((row) => [row.role, row.slot, row.fileName, row.degraded, row.tandem, row.model, row.outcome, row.verdict]), [
      ['consolidator', null, 'PR-107.md', true, true, 'sonnet', 'done', 'clean'],
      ['reviewer', 1, 'PR-107-sonnet.md', true, true, 'sonnet', 'done', 'clean'],
    ])
    assert.equal(finals(stored)[0]?.notPostedReason, 'noPost')
  } finally {
    await w.cleanup()
  }
})

test('a fix run\'s report is stored as kind fix, at the head the fix read, on the branch it names', async () => {
  const w = await world()
  try {
    const run = await w.finish(reportCases.fix)
    const stored = await w.store.ingestRun(run, w.context())
    assert.deepEqual(stored.map((row) => [row.kind, row.command, row.role, row.reviewedOid, row.headRef, row.verdict, row.findings, row.fixAttempts, row.ci, row.postedForm, row.notPostedReason, row.model, row.tandem, row.fileName]), [
      ['fix', 'fix-pr', 'consolidator', heads[101], 'fix/webhook-retry', null, null, null, null, null, null, 'sonnet', false, 'FIX-101.md'],
    ])
  } finally {
    await w.cleanup()
  }
})

test('a run whose command writes no report, whose result names none, or whose report is outside the reports folder stores nothing', async () => {
  const w = await world()
  try {
    const none = await w.finish(reportCases.tandem, { result: reviewResult({ report: null }) as never })
    assert.deepEqual(await w.store.ingestRun(none, w.context()), [])
    const outside = await w.finish(reportCases.tandem, { result: reviewResult({ report: '~/elsewhere/PR-106.md' }) as never })
    assert.deepEqual(await w.store.ingestRun(outside, w.context()), [])
    const update = await w.finish(reportCases.tandem, { command: 'update-pr' })
    assert.deepEqual(await w.store.ingestRun(update, w.context()), [])
    assert.equal(count(w.cache), 0)
  } finally {
    await w.cleanup()
  }
})

test('ingesting the same run twice, or importing the same files twice, stores one row each', async () => {
  const w = await world()
  try {
    const run = await w.finish(reportCases.tandem)
    assert.equal((await w.store.ingestRun(run, w.context())).length, 3)
    assert.deepEqual(await w.store.ingestRun(run, w.context()), [])
    await w.put(reportCases.byHand.files)
    assert.equal((await w.store.importFiles(w.context())).length, 1)
    assert.deepEqual(await w.store.importFiles(w.context()), [])
    assert.equal(count(w.cache), 4)
  } finally {
    await w.cleanup()
  }
})

// import from a file

test('a review run by hand is imported from its file with no run, model, or access, its tandem flag read from sibling drafts', async () => {
  const w = await world()
  try {
    const at = w.time.clock.now() - 3_600_000
    await w.put(reportCases.byHand.files, at)
    const [row, ...rest] = await w.store.importFiles(w.context())
    assert.deepEqual(rest, [])
    const body = reportCases.byHand.files['PR-113.md']
    assert.deepEqual({ ...row, id: 0 }, {
      id: 0, repo, prNumber: 113, runId: null, groupId: `pr-113@${heads[113].slice(0, 7)}`, kind: 'review', command: 'review-pr', role: 'consolidator', slot: null, attempt: 1, tandem: false, degraded: false,
      reviewedOid: heads[113].slice(0, 7), headRef: 'fix/sticky-header', model: null, modelId: null, runner: null, provider: null, modelAccess: null, modelChoice: null, fallback: false,
      outcome: 'done', models: null, verdict: 'clean', findings: null, fixAttempts: null, ci: null, postedForm: null, postedUrl: null, postedAt: null, notPostedReason: null,
      ingest: 'file', fileName: 'PR-113.md', fileMtime: isoOf(at), bodyHash: reportHash(body), prClosedAt: null, supersededAt: null, body, createdAt: isoOf(at), ingestedAt: isoOf(w.time.clock.now()),
    })
    // a hand-run tandem: the final report's flag comes from its siblings, and each draft is a reviewer row of its own
    await w.put(reportCases.tandem.files, at)
    const tandem = await w.store.importFiles(w.context())
    assert.deepEqual(tandem.map((found) => [found.role, found.slot, found.fileName, found.tandem, found.runId, found.model]), [
      ['consolidator', null, 'PR-106.md', true, null, null],
      ['reviewer', 1, 'PR-106-gpt-6.1-terra.md', true, null, null],
      ['reviewer', 2, 'PR-106-sonnet.md', true, null, null],
    ])
  } finally {
    await w.cleanup()
  }
})

test('a fix report in the folder is imported as kind fix, and an own PR\'s review as a self-review', async () => {
  const w = await world()
  try {
    await w.put({ ...reportCases.fix.files, 'PR-103.md': reportCases.builtTandem.files['PR-103.md'] })
    const stored = await w.store.importFiles(w.context())
    assert.deepEqual(stored.map((row) => [row.prNumber, row.kind, row.command, row.reviewedOid, row.verdict]).sort(), [
      [101, 'fix', 'fix-pr', heads[101].slice(0, 7), null],
      [103, 'self', 'review-pr', heads[103].slice(0, 7), 'changesRequested'],
    ])
  } finally {
    await w.cleanup()
  }
})

test('a file the run already stored is not imported again, and a file imported before its run settled is taken over by the run', async () => {
  const w = await world()
  try {
    const run = await w.finish(reportCases.tandem)
    await w.store.ingestRun(run, w.context())
    assert.deepEqual(await w.store.importFiles(w.context()), [])
    assert.equal(count(w.cache), 3)
    // the files of #107 arrive while its run is still going, and a cycle imports them first
    await w.put(reportCases.degraded.files)
    const imported = await w.store.importFiles(w.context())
    assert.deepEqual(imported.map((row) => [row.fileName, row.runId, row.ingest]), [['PR-107.md', null, 'file'], ['PR-107-sonnet.md', null, 'file']])
    const later = await w.finish(reportCases.degraded)
    const taken = await w.store.ingestRun(later, w.context())
    assert.deepEqual(taken.map((row) => [row.id, row.fileName, row.runId, row.ingest, row.groupId, row.model, row.degraded]), [
      [imported[0]?.id, 'PR-107.md', later.id, 'result', `run-${later.id}`, 'sonnet', true],
      [imported[1]?.id, 'PR-107-sonnet.md', later.id, 'result', `run-${later.id}`, 'sonnet', true],
    ])
    assert.equal(count(w.cache), 5)
    assert.deepEqual(await w.store.importFiles(w.context()), [])
  } finally {
    await w.cleanup()
  }
})

test('a file is imported only when it is newer than the stored report for the same PR and commit', async () => {
  const w = await world()
  try {
    const at = w.time.clock.now()
    await w.put(reportCases.byHand.files, at)
    assert.equal((await w.store.importFiles(w.context())).length, 1)
    // rewritten at the same commit with older time: not newer, so not imported
    await w.put({ 'PR-113.md': `${reportCases.byHand.files['PR-113.md']}\nAn edit.` }, at - 60_000)
    assert.deepEqual(await w.store.importFiles(w.context()), [])
    // newer at the same commit: imported
    await w.put({ 'PR-113.md': `${reportCases.byHand.files['PR-113.md']}\nA newer edit.` }, at + 60_000)
    assert.equal((await w.store.importFiles(w.context())).length, 1)
    // at another commit: imported
    await w.put({ 'PR-113.md': reviewBody(113, 'fix/sticky-header', '113ffff0000000000000000000000000000000f9', ['P1']) }, at + 120_000)
    const [moved] = await w.store.importFiles(w.context())
    assert.deepEqual([moved?.reviewedOid, moved?.verdict], ['113ffff', 'changesRequested'])
    assert.equal(count(w.cache), 3)
  } finally {
    await w.cleanup()
  }
})

test('two reviewer drafts with the same text are two rows, and so are a draft and a final report with the same text', async () => {
  const w = await world()
  try {
    const same = reviewBody(106, reportCases.tandem.branch, heads[106], ['P2'])
    await w.put({ 'PR-106.md': reportCases.tandem.files['PR-106.md'], 'PR-106-sonnet.md': same, 'PR-106-gpt-6.1-terra.md': same })
    const stored = await w.store.importFiles(w.context())
    assert.deepEqual(stored.map((row) => [row.role, row.slot, row.fileName]), [
      ['consolidator', null, 'PR-106.md'],
      ['reviewer', 1, 'PR-106-gpt-6.1-terra.md'],
      ['reviewer', 2, 'PR-106-sonnet.md'],
    ])
    // the run that wrote them takes each draft over by its own file, so neither is lost and no id changes hands
    const run = await w.finish({ ...reportCases.tandem, files: {} })
    const taken = await w.store.ingestRun(run, w.context())
    assert.deepEqual(taken.map((row) => [row.id, row.fileName, row.runId, row.model]), [
      [stored[0]?.id, 'PR-106.md', run.id, 'opus'],
      [stored[1]?.id, 'PR-106-gpt-6.1-terra.md', run.id, 'gpt-6.1-terra'],
      [stored[2]?.id, 'PR-106-sonnet.md', run.id, 'sonnet'],
    ])
    // a single reviewer's draft that says just what the final report says
    const text = reportCases.byHand.files['PR-113.md']
    await w.put({ 'PR-113.md': text, 'PR-113-sonnet.md': text })
    assert.deepEqual((await w.store.importFiles(w.context())).map((row) => [row.role, row.fileName]), [['consolidator', 'PR-113.md'], ['reviewer', 'PR-113-sonnet.md']])
    assert.equal(count(w.cache), 5)
  } finally {
    await w.cleanup()
  }
})

// a review and a fix of #106 that say the same thing, word for word; the folder's names give a fix no drafts (FIX-<n>-<suffix>.md is no report's name), so the fix's draft is the row an import of another kind with the same file and text would leave, written straight into the table
const sameText = fixBody(106, reportCases.tandem.branch, heads[106])
const fixOf106: ReportCase = {
  number: 106,
  branch: reportCases.tandem.branch,
  run: { command: 'fix-pr', args: ['106'], label: 'Fix session', models: fixModels },
  result: fixResult({ target: { repo, pr: 106, branch: reportCases.tandem.branch }, head: { sha: heads[106] }, report: '~/agents/output/FIX-106.md' }),
  files: {},
}
const putFixDraft = (w: World, at: number): void => {
  w.cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, slot, outcome, ingest, file_name, file_mtime, body_hash, body, created_at, ingested_at) VALUES ($repo, 106, \'pr-106@none\', \'fix\', \'fix-pr\', \'reviewer\', 1, \'done\', \'file\', \'PR-106-sonnet.md\', $at, $hash, $body, $at, $at)')
    .run({ repo, at: isoOf(at), hash: reportHash(sameText), body: sameText })
}
const shapes = (w: World): unknown[][] => w.store.list(repo, 106).map((row) => [row.id, row.kind, row.role, row.fileName, row.runId, row.command])

test('a review run takes over only the review\'s imported rows, never a fix\'s final report or draft with the same text', async () => {
  const w = await world()
  try {
    const at = w.time.clock.now()
    await w.put({ 'PR-106.md': sameText, 'PR-106-sonnet.md': sameText, 'FIX-106.md': sameText }, at)
    const imported = await w.store.importFiles(w.context())
    assert.deepEqual(imported.map((row) => [row.kind, row.role, row.fileName]), [['review', 'consolidator', 'PR-106.md'], ['review', 'reviewer', 'PR-106-sonnet.md'], ['fix', 'consolidator', 'FIX-106.md']])
    putFixDraft(w, at)
    const before = shapes(w)
    const [reviewFinal, reviewDraft, fixFinal, fixDraft] = before.map((row) => row[0])
    const run = await w.finish({ ...reportCases.tandem, files: {} })
    const taken = await w.store.ingestRun(run, w.context())
    assert.deepEqual(taken.map((row) => [row.id, row.kind, row.role, row.fileName, row.runId]), [[reviewFinal, 'review', 'consolidator', 'PR-106.md', run.id], [reviewDraft, 'review', 'reviewer', 'PR-106-sonnet.md', run.id]])
    assert.deepEqual(shapes(w), [
      [reviewFinal, 'review', 'consolidator', 'PR-106.md', run.id, 'review-pr'],
      [reviewDraft, 'review', 'reviewer', 'PR-106-sonnet.md', run.id, 'review-pr'],
      [fixFinal, 'fix', 'consolidator', 'FIX-106.md', null, 'fix-pr'],
      [fixDraft, 'fix', 'reviewer', 'PR-106-sonnet.md', null, 'fix-pr'],
    ])
    // the fix run then takes over its own final report, and nothing of the review's
    const fix = await w.finish(fixOf106)
    const fixTaken = await w.store.ingestRun(fix, w.context())
    assert.deepEqual(fixTaken.map((row) => [row.id, row.kind, row.fileName, row.runId]), [[fixFinal, 'fix', 'FIX-106.md', fix.id]])
    assert.equal(count(w.cache), 4)
    // storing the fix's final report supersedes the fix's draft, which its run did not store, and nothing of the review's
    assert.deepEqual(w.store.list(repo, 106).map((row) => row.supersededAt), [null, null, null, isoOf(w.time.clock.now())])
  } finally {
    await w.cleanup()
  }
})

test('a fix run takes over only the fix\'s imported final report, never a review\'s final report or draft with the same text', async () => {
  const w = await world()
  try {
    // the fix's report is imported first, so the review's rows, imported later, are the newer ones
    const at = w.time.clock.now()
    await w.put({ 'FIX-106.md': sameText }, at)
    assert.deepEqual((await w.store.importFiles(w.context())).map((row) => [row.kind, row.fileName]), [['fix', 'FIX-106.md']])
    putFixDraft(w, at)
    await w.put({ 'PR-106.md': sameText, 'PR-106-sonnet.md': sameText }, at + 60_000)
    assert.deepEqual((await w.store.importFiles(w.context())).map((row) => [row.kind, row.role, row.fileName]), [['review', 'consolidator', 'PR-106.md'], ['review', 'reviewer', 'PR-106-sonnet.md']])
    const [fixFinal, fixDraft, reviewFinal, reviewDraft] = shapes(w).map((row) => row[0])
    const fix = await w.finish(fixOf106)
    const fixTaken = await w.store.ingestRun(fix, w.context())
    assert.deepEqual(fixTaken.map((row) => [row.id, row.kind, row.fileName, row.runId]), [[fixFinal, 'fix', 'FIX-106.md', fix.id]])
    assert.deepEqual(shapes(w), [
      [fixFinal, 'fix', 'consolidator', 'FIX-106.md', fix.id, 'fix-pr'],
      [fixDraft, 'fix', 'reviewer', 'PR-106-sonnet.md', null, 'fix-pr'],
      [reviewFinal, 'review', 'consolidator', 'PR-106.md', null, 'review-pr'],
      [reviewDraft, 'review', 'reviewer', 'PR-106-sonnet.md', null, 'review-pr'],
    ])
    // the review run, started before its files were written, then takes over the review's rows, and the fix's draft stays as it was
    const run = await w.finish({ ...reportCases.tandem, files: {} })
    const taken = await w.store.ingestRun({ ...run, startedAt: isoOf(at) }, w.context())
    assert.deepEqual(taken.map((row) => [row.id, row.kind, row.role, row.runId]), [[reviewFinal, 'review', 'consolidator', run.id], [reviewDraft, 'review', 'reviewer', run.id]])
    assert.deepEqual(shapes(w)[1], [fixDraft, 'fix', 'reviewer', 'PR-106-sonnet.md', null, 'fix-pr'])
    assert.equal(count(w.cache), 4)
  } finally {
    await w.cleanup()
  }
})

test('the same text in the same file, written again later, is still one row', async () => {
  const w = await world()
  try {
    const at = w.time.clock.now()
    await w.put({ ...reportCases.byHand.files, 'PR-106-sonnet.md': reportCases.tandem.files['PR-106-sonnet.md'] }, at)
    assert.equal((await w.store.importFiles(w.context())).length, 2)
    await w.put({ ...reportCases.byHand.files, 'PR-106-sonnet.md': reportCases.tandem.files['PR-106-sonnet.md'] }, at + 60_000)
    assert.deepEqual(await w.store.importFiles(w.context()), [])
    assert.equal(count(w.cache), 2)
  } finally {
    await w.cleanup()
  }
})

test('only an open PR, or one closed less than 14 days ago, has its files imported, so a sweep is never undone; a PR the cache does not know is left alone', async () => {
  const w = await world()
  try {
    await w.put({ ...reportCases.byHand.files, ...reportCases.degraded.files, 'PR-120.md': reviewBody(120, 'feat/unknown', '1200000000000000000000000000000000000120', []) })
    const now = w.time.clock.now()
    w.facts.set(113, { state: 'closed', closedAt: isoOf(now - 14 * day), own: false, headRef: 'fix/sticky-header' })
    w.facts.set(107, { state: 'closed', closedAt: isoOf(now - 14 * day + 1000), own: false, headRef: 'perf/batch-inserts' })
    const stored = await w.store.importFiles(w.context())
    assert.deepEqual([...new Set(stored.map((row) => row.prNumber))], [107])
    // a PR inside its window takes its closing time
    assert.deepEqual(stored.map((row) => row.prClosedAt), [isoOf(now - 14 * day + 1000), isoOf(now - 14 * day + 1000)])
  } finally {
    await w.cleanup()
  }
})

test('a symbolic link and a name that is no report\'s are skipped, and a body over 2 MiB is not stored and a log line says why', async () => {
  const w = await world()
  try {
    const outside = join(w.home, 'outside.md')
    await writeFile(outside, reportCases.byHand.files['PR-113.md'], 'utf8')
    await symlink(outside, join(w.reportsDir, 'PR-113.md'))
    await w.put({ 'notes.md': 'nothing', 'PR-abc.md': 'nothing', 'dependabot-sweep-orbit-2026-11-02.md': 'a sweep summary' })
    assert.deepEqual(await w.store.importFiles(w.context()), [])
    assert.equal(maxStoredReportBytes, 2 * 1024 * 1024)
    await w.put({ 'PR-107.md': `${reviewBody(107, 'perf/batch-inserts', heads[107], [])}\n${'x'.repeat(maxStoredReportBytes)}` })
    assert.deepEqual(await w.store.importFiles(w.context()), [])
    assert.ok(w.logs.some((line) => line.includes('PR-107.md') && line.includes('2 MiB')), w.logs.join('\n'))
    // the same limit at a run's end
    const run = await w.finish(reportCases.fix, {})
    await w.put({ 'FIX-101.md': 'y'.repeat(maxStoredReportBytes + 1) })
    assert.deepEqual(await w.store.ingestRun(run, w.context()), [])
    assert.ok(w.logs.some((line) => line.includes('FIX-101.md') && line.includes('2 MiB')))
    assert.equal(count(w.cache), 0)
  } finally {
    await w.cleanup()
  }
})

test('Pit View never writes to the reports folder: every file there is as it was after every ingest', async () => {
  const w = await world()
  try {
    const cases = [reportCases.tandem, reportCases.degraded, reportCases.builtTandem, reportCases.fix]
    const runs: Run[] = []
    for (const found of cases) runs.push(await w.finish(found))
    await w.put(reportCases.byHand.files)
    const before = async (): Promise<string[]> => Promise.all((await readdir(w.reportsDir)).sort().map(async (name) => {
      const info = await lstat(join(w.reportsDir, name))
      return `${name} ${info.mtimeMs} ${info.size} ${reportHash(await readFile(join(w.reportsDir, name), 'utf8'))}`
    }))
    const listed = await before()
    for (const run of runs) await w.store.ingestRun(run, w.context())
    await w.store.importFiles(w.context())
    w.store.syncPrStates(repo, { open: [], closed: [{ number: 106, closedAt: isoOf(w.time.clock.now() - 20 * day) }], gone: [] })
    w.cache.sweepReports(w.time.clock.now(), repo)
    assert.deepEqual(await before(), listed)
  } finally {
    await w.cleanup()
  }
})

// supersede and retention

test('a newer final report supersedes the earlier final reports of the same PR and kind and their drafts, deleting nothing', async () => {
  const w = await world()
  try {
    const first = await w.finish(reportCases.tandem)
    await w.store.ingestRun(first, w.context())
    // a fix report of the same PR is another kind, and stays current
    await w.put({ 'FIX-106.md': fixBody(106, reportCases.tandem.branch, heads[106]) })
    await w.store.importFiles(w.context())
    w.time.advance(3_600_000)
    const second = await w.finish(reportCases.tandem, { result: reviewResult({ target: { repo, pr: 106 }, reviewed: { kind: 'commit', sha: heads[106] }, report: '~/agents/output/PR-106.md', verdict: 'clean', findings: [] }) as never })
    await w.put({ 'PR-106.md': reviewBody(106, reportCases.tandem.branch, heads[106], []) })
    const newer = await w.store.ingestRun({ ...second, startedAt: isoOf(w.time.clock.now()) }, w.context())
    assert.deepEqual(newer.map((row) => row.fileName), ['PR-106.md'])
    const rows = w.store.list(repo, 106)
    assert.equal(rows.length, 5)
    const at = isoOf(w.time.clock.now())
    assert.deepEqual(rows.map((row) => [row.runId, row.kind, row.role, row.supersededAt]), [
      [first.id, 'review', 'consolidator', at],
      [first.id, 'review', 'reviewer', at],
      [first.id, 'review', 'reviewer', at],
      [null, 'fix', 'consolidator', null],
      [second.id, 'review', 'consolidator', null],
    ])
  } finally {
    await w.cleanup()
  }
})

test('a run that takes over its imported final report still supersedes the drafts it stores when a newer final report came in between', async () => {
  const w = await world()
  try {
    // the run of #107 has written its final report, and a cycle imports it before the draft is there
    const finalAt = w.time.clock.now()
    await w.put({ 'PR-107.md': reportCases.degraded.files['PR-107.md'] }, finalAt)
    const [imported] = await w.store.importFiles(w.context())
    assert.ok(imported)
    // a newer review of #107 is stored before that run settles
    w.time.advance(60_000)
    const newer = await w.finish({
      number: 107, branch: reportCases.degraded.branch, run: { command: 'review-pr', args: ['107'], label: 'Review', models: null },
      result: reviewResult({ target: { repo, pr: 107 }, reviewed: { kind: 'commit', sha: heads[107] }, report: '~/agents/output/perf-batch-inserts.md' }),
      files: { 'perf-batch-inserts.md': reviewBody(107, reportCases.degraded.branch, heads[107], ['P2']) },
    })
    const [newerFinal] = await w.store.ingestRun(newer, w.context())
    const supersededAt = isoOf(w.time.clock.now())
    // the first run settles with its draft beside the final report it took over
    w.time.advance(60_000)
    const run = await w.finish({ ...reportCases.degraded, files: { 'PR-107-sonnet.md': reportCases.degraded.files['PR-107-sonnet.md'] } })
    const taken = await w.store.ingestRun(run, w.context())
    assert.deepEqual(taken.map((row) => [row.id, row.role, row.runId]), [[imported.id, 'consolidator', run.id], [taken[1]?.id, 'reviewer', run.id]])
    const at = isoOf(w.time.clock.now())
    assert.deepEqual(w.store.list(repo, 107).map((row) => [row.fileName, row.role, row.supersededAt]), [
      ['PR-107.md', 'consolidator', supersededAt],
      ['perf-batch-inserts.md', 'consolidator', null],
      ['PR-107-sonnet.md', 'reviewer', at],
    ])
    assert.equal(newerFinal?.supersededAt, null)
  } finally {
    await w.cleanup()
  }
})

test('a PR\'s closing time is set when a cycle sees it closed or merged, kept once set, and cleared when it reopens', async () => {
  const w = await world()
  try {
    await w.store.ingestRun(await w.finish(reportCases.tandem), w.context())
    await w.store.ingestRun(await w.finish(reportCases.degraded), w.context())
    const now = w.time.clock.now()
    // the closed search gives #106 its time, and #107 left the open list with no time of its own, so it takes the cycle's
    w.store.syncPrStates(repo, { open: [], closed: [{ number: 106, closedAt: '2026-11-01T10:00:00Z' }], gone: [107] })
    const closedAt = (number: number): (string | null)[] => w.store.list(repo, number).map((row) => row.prClosedAt)
    assert.deepEqual(closedAt(106), ['2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z'])
    assert.deepEqual(closedAt(107), [isoOf(now), isoOf(now)])
    w.time.advance(day)
    w.store.syncPrStates(repo, { open: [], closed: [], gone: [107] })
    assert.deepEqual(closedAt(107), [isoOf(now), isoOf(now)])
    // reopened: the open list wins over a closed search that still lists it
    w.store.syncPrStates(repo, { open: [106], closed: [{ number: 106, closedAt: '2026-11-01T10:00:00Z' }], gone: [] })
    assert.deepEqual(closedAt(106), [null, null, null])
    // a report stored for a PR the cache knows is closed takes its closing time
    w.facts.set(101, { state: 'closed', closedAt: '2026-10-31T09:00:00Z', own: true, headRef: 'fix/webhook-retry' })
    const [fix] = await w.store.ingestRun(await w.finish(reportCases.fix), w.context())
    assert.equal(fix?.prClosedAt, '2026-10-31T09:00:00.000Z')
  } finally {
    await w.cleanup()
  }
})

test('a PR that closed, reopened, and closed again with no cycle seeing it open takes its newest closing time, so its reports are swept 14 days after the last close; an earlier time never replaces a later one', async () => {
  const w = await world()
  try {
    await w.store.ingestRun(await w.finish(reportCases.tandem), w.context())
    await w.store.ingestRun(await w.finish(reportCases.degraded), w.context())
    const closedAt = (number: number): (string | null)[] => w.store.list(repo, number).map((row) => row.prClosedAt)
    const start = w.time.clock.now()
    const firstClose = isoOf(start - 20 * day)
    const secondClose = isoOf(start - 2 * day)
    // a cycle sees #106 closed
    w.store.syncPrStates(repo, { open: [], closed: [{ number: 106, closedAt: firstClose }], gone: [] })
    assert.deepEqual(closedAt(106), [firstClose, firstClose, firstClose])
    // it reopened and closed again between cycles, so the next cycle sees it closed with GitHub's newer closedAt
    w.store.syncPrStates(repo, { open: [], closed: [{ number: 106, closedAt: secondClose }], gone: [] })
    assert.deepEqual(closedAt(106), [secondClose, secondClose, secondClose])
    // a stale closed search naming the first close again moves nothing back
    w.store.syncPrStates(repo, { open: [], closed: [{ number: 106, closedAt: firstClose }], gone: [] })
    assert.deepEqual(closedAt(106), [secondClose, secondClose, secondClose])
    // the sweep keeps them though the first close is more than 14 days ago, and takes them 14 days after the second
    assert.equal(w.cache.sweepReports(start, repo), 0)
    assert.equal(w.store.list(repo, 106).length, 3)
    w.time.advance(12 * day)
    assert.equal(w.cache.sweepReports(w.time.clock.now(), repo), 3)
    assert.deepEqual(w.store.list(repo, 106), [])
    // a PR that left the open list takes the cycle's time; the closed search's earlier closedAt for it leaves that time, and a later one replaces it
    const goneAt = isoOf(w.time.clock.now())
    w.store.syncPrStates(repo, { open: [], closed: [], gone: [107] })
    assert.deepEqual(closedAt(107), [goneAt, goneAt])
    w.store.syncPrStates(repo, { open: [], closed: [{ number: 107, closedAt: isoOf(w.time.clock.now() - 1000) }], gone: [] })
    assert.deepEqual(closedAt(107), [goneAt, goneAt])
    w.time.advance(day)
    const reclosed = isoOf(w.time.clock.now() - 1000)
    w.store.syncPrStates(repo, { open: [], closed: [{ number: 107, closedAt: reclosed }], gone: [] })
    assert.deepEqual(closedAt(107), [reclosed, reclosed])
  } finally {
    await w.cleanup()
  }
})

test('the sweep deletes the reports, drafts included, of the repository\'s PRs closed 14 or more days before it, never an open PR\'s nor another repository\'s, in one indexed query, and records when it ran', async () => {
  const w = await world()
  try {
    await w.store.ingestRun(await w.finish(reportCases.tandem), w.context())
    await w.store.ingestRun(await w.finish(reportCases.degraded), w.context())
    await w.store.ingestRun(await w.finish(reportCases.builtTandem), w.context())
    const sweepAt = w.time.clock.now()
    w.store.syncPrStates(repo, { open: [103], closed: [{ number: 106, closedAt: isoOf(sweepAt - reportRetentionDays * day) }, { number: 107, closedAt: isoOf(sweepAt - reportRetentionDays * day + 1) }], gone: [] })
    // another repository's report of a PR that closed long ago waits for a cycle of its own repository
    const other = 'octo-example/comet'
    w.cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, pr_closed_at, body, created_at, ingested_at) VALUES ($other, 106, \'pr-106@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h\', $closed, \'text\', $closed, $closed)')
      .run({ other, closed: isoOf(sweepAt - 30 * day) })
    assert.equal(w.cache.lastReportSweep(repo), null)
    assert.equal(w.cache.sweepReports(sweepAt, repo), 3)
    assert.deepEqual([...new Set(w.store.list(repo).map((row) => row.prNumber))].sort(), [103, 107])
    assert.equal(w.store.list(other).length, 1)
    assert.equal(w.cache.lastReportSweep(repo), isoOf(sweepAt))
    // the sweep is recorded as the repository's own, so the other has none on record
    assert.equal(w.cache.lastReportSweep(other), null)
    assert.deepEqual(w.cache.db.prepare('SELECT repo, deleted FROM report_sweeps').all().map((row) => ({ ...row })), [{ repo, deleted: 3 }])
    // the plan of the statement the sweep itself runs
    assert.match(reportSweepQuery, /^DELETE FROM reports WHERE /)
    const plan = w.cache.db.prepare(`EXPLAIN QUERY PLAN ${reportSweepQuery}`).all({ repo, cutoff: isoOf(sweepAt) }).map((row) => String(row.detail)).join(' ')
    assert.match(plan, /USING (COVERING )?INDEX reports_by_closed \(repo=\? AND pr_closed_at<\?\)/)
    // a day later #107 has passed its 14 days; the open PR #103 is never touched
    w.time.advance(day)
    assert.equal(w.cache.sweepReports(w.time.clock.now(), repo), 2)
    assert.deepEqual([...new Set(w.store.list(repo).map((row) => row.prNumber))], [103])
    assert.equal(w.cache.sweepReports(w.time.clock.now(), other), 1)
    assert.deepEqual(w.store.list(other), [])
  } finally {
    await w.cleanup()
  }
})

test('the last 52 sweeps of each repository are kept, so one repository\'s sweeps never push another\'s out of the record', () => {
  const time = fakeTime(monday)
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const other = 'octo-example/comet'
  const sweepsOf = (which: string): string[] => cache.db.prepare('SELECT at FROM report_sweeps WHERE repo = $which ORDER BY id').all({ which }).map((row) => String(row.at))
  cache.sweepReports(time.clock.now(), other)
  const otherAt = isoOf(time.clock.now())
  const ours: string[] = []
  for (let week = 0; week < 53; week += 1) {
    time.advance(7 * day)
    ours.push(isoOf(time.clock.now()))
    cache.sweepReports(time.clock.now(), repo)
  }
  // this repository keeps its newest 52, and the other's one sweep, older than all of them, is still its last
  assert.deepEqual(sweepsOf(repo), ours.slice(1))
  assert.deepEqual(sweepsOf(other), [otherAt])
  assert.equal(cache.lastReportSweep(other), otherAt)
  assert.equal(cache.lastReportSweep(repo), ours.at(-1))
  cache.close()
})

test('a post the post button makes later is recorded on the stored report: a run\'s by its run, a sweep row\'s by its report\'s hash', async () => {
  const w = await world()
  try {
    const run = await w.finish(reportCases.degraded)
    await w.store.ingestRun(run, w.context())
    w.store.recordRunPost(run.id, { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/107#pullrequestreview-7' })
    const [final] = finals(w.store.list(repo, 107))
    assert.deepEqual([final?.postedForm, final?.postedUrl, final?.postedAt, final?.notPostedReason], ['approve', 'https://github.com/octo-example/orbit/pull/107#pullrequestreview-7', isoOf(w.time.clock.now()), null])
    assert.equal(drafts(w.store.list(repo, 107))[0]?.postedForm, null)
    await w.put(reportCases.byHand.files)
    await w.store.importFiles(w.context())
    w.store.recordRowPost(repo, 113, 'not-the-hash', { form: 'comment', url: 'https://github.com/octo-example/orbit/pull/113#issuecomment-1' })
    assert.equal(w.store.list(repo, 113)[0]?.postedForm, null)
    w.store.recordRowPost(repo, 113, reportHash(reportCases.byHand.files['PR-113.md']), { form: 'comment', url: 'https://github.com/octo-example/orbit/pull/113#issuecomment-1' })
    assert.equal(w.store.list(repo, 113)[0]?.postedForm, 'comment')
  } finally {
    await w.cleanup()
  }
})

test('a post Post it or the post button records on the run before its ingest has stored the report is on the stored report', async () => {
  const w = await world()
  try {
    // the run as the launcher hands it to ingest, settled and not posted
    const run = await w.finish(reportCases.degraded)
    const url = 'https://github.com/octo-example/orbit/pull/107#pullrequestreview-8'
    // the post lands while the report is still being read: on the run, and on no stored row yet
    w.time.advance(30_000)
    const postedAt = isoOf(w.time.clock.now())
    assert.ok(run.result?.schema === 'pit-crew/review-result@1')
    w.cache.updateRun(run.id, {
      result: { ...run.result, posted: { form: 'approve', url }, notPostedReason: null },
      steps: foldSteps(stepsOf(run), [{ at: postedAt, step: 'post', state: 'done', note: 'posted from Pit View' }]),
    })
    w.store.recordRunPost(run.id, { form: 'approve', url })
    assert.deepEqual(w.store.list(repo, 107), [])
    w.time.advance(30_000)
    const stored = await w.store.ingestRun(run, w.context())
    const [final] = finals(stored)
    assert.deepEqual([final?.postedForm, final?.postedUrl, final?.postedAt, final?.notPostedReason], ['approve', url, postedAt, null])
    assert.equal(drafts(stored)[0]?.postedForm, null)
  } finally {
    await w.cleanup()
  }
})

// what detection, the guard, and a post read from the table (sections 5 and 10 of DESIGN.md)

test('the stored reviews are each PR\'s final reports, the last written first: a file\'s name kept only for a report imported from a file, tandem from the row, a stack and a Dependabot review counted for someone else\'s PR and a stack review never as a self-review, and never a draft or a fix report', async () => {
  const w = await world()
  try {
    const at = w.time.clock.now()
    // a self-review stored from its run's result, then one imported from a file
    const built = await w.finish(reportCases.builtTandem)
    await w.store.ingestRun(built, w.context())
    // a tandem draft alone is not a review, a fix report is never one, and PR-10's drafts make no other PR tandem
    await w.put({
      'PR-120-secondary.md': reviewBody(120, 'chore/flags-to-env', '982d87f0000000000000000000000000000000ff', []),
      'FIX-101.md': fixBody(101, 'fix/webhook-retry', 'aaaaaaa0000000000000000000000000000000aa'),
      'PR-102.md': reviewBody(102, 'docs/local-setup', '59182cb0000000000000000000000000000000bb', []),
      'PR-10-secondary.md': reviewBody(10, 'other', '1111111000000000000000000000000000000011', []),
      // a Reviewed commit line past line 20 is not read
      'PR-104.md': `${'filler\n'.repeat(20)}Reviewed commit: \`feat/sync-status-endpoint\` @ \`e3baedc\`\n`,
    }, at + 5 * 60_000)
    for (const [number, own, branch] of [[120, true, 'chore/flags-to-env'], [102, false, 'docs/local-setup'], [10, false, 'other'], [104, true, 'feat/sync-status-endpoint']] as const) w.facts.set(number, openFacts(own, branch))
    await w.store.importFiles(w.context())
    // Stored stack and Dependabot reports are reviews of Others' PRs and both count for the guard.
    w.cache.db.prepare('UPDATE reports SET command = \'review-stack\' WHERE pr_number = 102').run()
    const reviews = w.store.reviews(repo)
    assert.deepEqual([...reviews.keys()].sort((a, b) => a - b), [102, 103, 104])
    w.cache.db.prepare('UPDATE reports SET command = \'review-dependabot\' WHERE pr_number = 102').run()
    assert.equal(w.store.reviews(repo).get(102)?.length, 1)
    // the guard reads both, so an unposted one at the head holds the PR
    assert.equal(isReviewedAtHead({ number: 102, headSha: '59182cb0000000000000000000000000000000bb' }, { reports: w.store.reviews(repo).get(102) ?? [] }, []), true)
    // a stack review of the viewer's own PRs reads the top layer, so it is no self-review of the PR it is stored on
    w.cache.db.prepare('UPDATE reports SET command = \'review-stack\' WHERE pr_number = 104').run()
    assert.equal(w.store.reviews(repo).has(104), false)
    const [self] = reviews.get(103) ?? []
    assert.ok(self)
    assert.deepEqual([self.reviewedOid, self.tandem, self.file], [heads[103], true, null])
    assert.equal(self.id, finals(w.store.list(repo, 103))[0]?.id)
    assert.deepEqual([reviews.get(104)?.[0]?.reviewedOid, reviews.get(104)?.[0]?.file], [null, 'PR-104.md'])
    // the newer report of a PR comes first, whatever its path
    await w.put({ 'PR-103.md': reviewBody(103, reportCases.builtTandem.branch, 'bbbbbbb0000000000000000000000000000000bb', []) }, at + 10 * 60_000)
    await w.store.importFiles(w.context())
    await w.put({ 'PR-103.md': reviewBody(103, reportCases.builtTandem.branch, 'aaaaaaaa00000000000000000000000000000000aa', []) }, at + 20 * 60_000)
    await w.store.importFiles(w.context())
    assert.deepEqual(w.store.reviews(repo).get(103)?.map((review) => [review.reviewedOid, review.file]), [['aaaaaaa', 'PR-103.md'], ['bbbbbbb', 'PR-103.md'], [heads[103], null]])
  } finally {
    await w.cleanup()
  }
})

test('review-local\'s branch-named report is imported as the self-review of the viewer\'s own open PR on that branch; a fix report\'s name never makes one, and another person\'s PR has none', async () => {
  const w = await world()
  try {
    w.facts.set(120, openFacts(true, 'chore/flags-to-env'))
    w.facts.set(7, openFacts(true, 'FIX-7'))
    w.facts.set(118, openFacts(false, 'feat/audit-log-pagination'))
    await w.put({
      'chore-flags-to-env.md': reviewBody(120, 'chore/flags-to-env', '01fb2340000000000000000000000000000000cc', []),
      'FIX-7.md': reviewBody(7, 'FIX-7', 'abc1234000000000000000000000000000000077', []),
      'feat-audit-log-pagination.md': reviewBody(118, 'feat/audit-log-pagination', '84aed2e000000000000000000000000000000088', []),
    })
    const ownBranches = [{ number: 120, headRef: 'chore/flags-to-env' }, { number: 7, headRef: 'FIX-7' }]
    const stored = await w.store.importFiles({ ...w.context(), ownBranches })
    assert.deepEqual(stored.map((row) => [row.prNumber, row.kind, row.fileName]), [[7, 'fix', 'FIX-7.md'], [120, 'self', 'chore-flags-to-env.md']])
    assert.deepEqual([...w.store.reviews(repo).keys()], [120])
    assert.equal(w.store.reviews(repo).get(120)?.[0]?.reviewedOid, '01fb234')
    // importing again stores nothing more
    assert.deepEqual(await w.store.importFiles({ ...w.context(), ownBranches }), [])
  } finally {
    await w.cleanup()
  }
})

test('a branch-named report whose name two own branches give is the self-review only of the PR whose branch its Reviewed commit line names', async () => {
  const w = await world()
  try {
    w.facts.set(121, openFacts(true, 'feat/invented'))
    w.facts.set(122, openFacts(true, 'feat-invented'))
    await w.put({ 'feat-invented.md': reviewBody(122, 'feat-invented', '5ab6c7d000000000000000000000000000000099', []) })
    const ownBranches = [{ number: 121, headRef: 'feat/invented' }, { number: 122, headRef: 'feat-invented' }]
    const stored = await w.store.importFiles({ ...w.context(), ownBranches })
    assert.deepEqual(stored.map((row) => [row.prNumber, row.kind, row.fileName]), [[122, 'self', 'feat-invented.md']])
    assert.deepEqual([...w.store.reviews(repo).keys()], [122])
  } finally {
    await w.cleanup()
  }
})

test('an import that cannot read the folder, or a file in it, fails after storing every file it could read, while a folder that does not exist yet has nothing to import', async () => {
  const w = await world()
  try {
    await w.put({ ...reportCases.byHand.files, ...reportCases.builtTandem.files })
    // a file it cannot read: the others are stored, then the import fails naming it
    await chmod(join(w.reportsDir, 'PR-113.md'), 0o000)
    await assert.rejects(w.store.importFiles(w.context()), /cannot read PR-113\.md/)
    assert.equal(w.store.reviews(repo).has(103), true)
    assert.equal(w.store.reviews(repo).has(113), false)
    await chmod(join(w.reportsDir, 'PR-113.md'), 0o644)
    // a folder it cannot list is a failure, never an empty folder
    await chmod(w.reportsDir, 0o000)
    await assert.rejects(w.store.importFiles(w.context()), /cannot list/)
    await chmod(w.reportsDir, 0o755)
    assert.equal((await w.store.importFiles(w.context())).some((row) => row.prNumber === 113), true)
    await rm(w.reportsDir, { recursive: true })
    assert.deepEqual(await w.store.importFiles(w.context()), [])
  } finally {
    await chmod(w.reportsDir, 0o755).catch(() => undefined)
    await w.cleanup()
  }
})

test('the same report written again after a review request keeps its row and its own time, but the newer write is when it reads as written, so it counts for the guard as a review made since the request', async () => {
  const w = await world()
  try {
    const first = w.time.clock.now()
    await w.put(reportCases.byHand.files, first)
    assert.equal((await w.store.importFiles(w.context())).length, 1)
    const row = { number: 113, headSha: heads[113] }
    w.time.advance(60 * 60_000)
    const requestedAt = isoOf(w.time.clock.now())
    const reviewsOf113 = () => w.store.reviews(repo).get(113) ?? []
    assert.equal(isReviewedAtHead(row, { reports: reviewsOf113() }, [], requestedAt), false)
    // a manual review after the request writes the very same text: no new row, the report's own time unchanged, the write time newer
    w.time.advance(60 * 60_000)
    await w.put(reportCases.byHand.files, w.time.clock.now())
    assert.deepEqual(await w.store.importFiles(w.context()), [])
    assert.equal(reviewsOf113().length, 1)
    assert.equal(w.store.list(repo, 113)[0]?.createdAt, isoOf(first))
    assert.equal(reviewsOf113()[0]?.at, isoOf(w.time.clock.now()))
    assert.equal(isReviewedAtHead(row, { reports: reviewsOf113() }, [], requestedAt), true)
    // an older write of the same text never moves the write time back
    await w.put(reportCases.byHand.files, first)
    await w.store.importFiles(w.context())
    assert.equal(reviewsOf113()[0]?.at, isoOf(w.time.clock.now()))
  } finally {
    await w.cleanup()
  }
})

test('a self-review written again once the PR is back at the head it reviewed is the latest again, for detection, the latest report, and supersede alike, with no new row', async () => {
  const w = await world()
  try {
    const at = (sha: string): string => reviewBody(103, reportCases.builtTandem.branch, sha, [])
    const [headA, headB] = ['aaaaaaa0000000000000000000000000000000aa', 'bbbbbbb0000000000000000000000000000000bb']
    const store = async (files: Record<string, string>): Promise<void> => {
      w.time.advance(60 * 60_000)
      await w.put(files)
      await w.store.importFiles(w.context())
    }
    const current = (): (string | null)[] => finals(w.store.list(repo, 103)).filter((row) => row.supersededAt === null).map((row) => row.reviewedOid)
    const state = (sha: string): string => selfReviewOf(w.store.reviews(repo).get(103)?.[0], sha).state
    // a review in tandem at head A, then a single one at head B
    await store({ 'PR-103.md': at(headA), 'PR-103-secondary.md': `${at(headA)}\nA draft.\n` })
    const first = finals(w.store.list(repo, 103))[0]
    await rm(join(w.reportsDir, 'PR-103-secondary.md'))
    await store({ 'PR-103.md': at(headB) })
    assert.deepEqual([state(headA), state(headB), w.store.latest(repo, 103, ['self'])?.reviewedOid, current()], ['stale', 'current', 'bbbbbbb', ['bbbbbbb']])
    // the PR goes back to head A, and a review there writes the very same text
    await store({ 'PR-103.md': at(headA) })
    assert.equal(finals(w.store.list(repo, 103)).length, 2)
    assert.deepEqual([state(headA), state(headB)], ['current', 'stale'])
    assert.equal(w.store.reviews(repo).get(103)?.[0]?.id, first?.id)
    assert.equal(w.store.latest(repo, 103, ['self'])?.id, first?.id)
    assert.deepEqual(current(), ['aaaaaaa'])
    // the drafts superseded beside it are current again with it
    assert.deepEqual(drafts(w.store.list(repo, 103)).map((row) => row.supersededAt), [null])
    // the next import changes nothing, and back at head B the other report takes its place again
    const settled = JSON.stringify(w.store.list(repo, 103))
    await w.store.importFiles(w.context())
    assert.equal(JSON.stringify(w.store.list(repo, 103)), settled)
    await store({ 'PR-103.md': at(headB) })
    assert.deepEqual([state(headA), state(headB), w.store.latest(repo, 103, ['self'])?.reviewedOid, current()], ['stale', 'current', 'bbbbbbb', ['bbbbbbb']])
    // a report that is already the latest keeps its drafts when its text is written again
    await store({ 'PR-103.md': at(headA), 'PR-103-secondary.md': `${at(headA)}\nA draft.\n` })
    await rm(join(w.reportsDir, 'PR-103-secondary.md'))
    await store({ 'PR-103.md': at(headA) })
    assert.deepEqual(drafts(w.store.list(repo, 103)).map((row) => row.supersededAt), [null])
  } finally {
    await w.cleanup()
  }
})

test('a file for a PR outside the 14-day window is never stored, so it decides nothing', async () => {
  const w = await world()
  try {
    const now = w.time.clock.now()
    w.facts.set(113, { state: 'closed', closedAt: isoOf(now - 20 * day), own: false, headRef: 'fix/sticky-header' })
    await w.put(reportCases.byHand.files)
    await w.store.importFiles(w.context())
    assert.equal(w.store.reviews(repo).has(113), false)
    assert.equal(w.store.bodyOf(repo, 113, reportHash(reportCases.byHand.files['PR-113.md'])), null)
  } finally {
    await w.cleanup()
  }
})

test('a stored body is found by its PR and its hash, and only a final report\'s, so a post sends the text its run finished with whatever the file says now', async () => {
  const w = await world()
  try {
    const run = await w.finish(reportCases.degraded)
    await w.store.ingestRun(run, w.context())
    const text = reportCases.degraded.files['PR-107.md']
    assert.ok(text)
    // the file is rewritten afterward, as a review run by hand would
    await w.put({ 'PR-107.md': `${text}\nEdited since.\n` })
    assert.equal(w.store.bodyOf(repo, 107, reportHash(text)), text)
    assert.equal(w.store.bodyOf(repo, 106, reportHash(text)), null)
    assert.equal(w.store.bodyOf(repo, 107, 'f'.repeat(64)), null)
    const draft = drafts(w.store.list(repo, 107))[0]
    assert.ok(draft)
    assert.equal(w.store.bodyOf(repo, 107, draft.bodyHash), null)
  } finally {
    await w.cleanup()
  }
})

// the weekly sweep's clock

test('the scheduled sweep is Monday at 6:00 a.m. local time, across a change of the clocks', () => {
  assert.equal(reportSweepHour, 6)
  // Monday 2 November 2026, 15:00 in New York (EST, UTC-5)
  const afternoon = Date.parse('2026-11-02T20:00:00Z')
  assert.equal(isoOf(lastScheduledSweep(afternoon, zone)), '2026-11-02T11:00:00.000Z')
  assert.equal(isoOf(nextScheduledSweep(afternoon, zone)), '2026-11-09T11:00:00.000Z')
  // exactly at the time: that is the last one, and the next is a week on
  assert.equal(isoOf(lastScheduledSweep(Date.parse('2026-11-02T11:00:00Z'), zone)), '2026-11-02T11:00:00.000Z')
  assert.equal(isoOf(nextScheduledSweep(Date.parse('2026-11-02T11:00:00Z'), zone)), '2026-11-09T11:00:00.000Z')
  // Sunday 1 November, after the clocks went back: the last was in EDT (UTC-4)
  assert.equal(isoOf(lastScheduledSweep(Date.parse('2026-11-01T18:00:00Z'), zone)), '2026-10-26T10:00:00.000Z')
  assert.equal(isoOf(nextScheduledSweep(Date.parse('2026-11-01T18:00:00Z'), zone)), '2026-11-02T11:00:00.000Z')
  // a minute before Monday's time
  assert.equal(isoOf(lastScheduledSweep(Date.parse('2026-11-02T10:59:00Z'), zone)), '2026-10-26T10:00:00.000Z')
  assert.equal(isoOf(lastScheduledSweep(Date.parse('2026-11-02T10:59:00Z'), 'UTC')), '2026-11-02T06:00:00.000Z')
  assert.equal(isoOf(lastScheduledSweep(Date.parse('2026-11-02T05:59:00Z'), 'UTC')), '2026-10-26T06:00:00.000Z')
})

test('a sweep is due when none ran, when the last was more than 7 days ago, or when a scheduled time passed since it', () => {
  const now = Date.parse('2026-11-04T15:00:00Z')
  assert.equal(sweepDue(null, now, zone), true)
  // the last ran Monday at its time: not due
  assert.equal(sweepDue(Date.parse('2026-11-02T11:00:00Z'), now, zone), false)
  // the last ran Sunday: Monday's time passed since, so it was missed
  assert.equal(sweepDue(Date.parse('2026-11-01T15:00:00Z'), now, zone), true)
  // more than 7 days ago
  assert.equal(sweepDue(Date.parse('2026-10-28T14:59:00Z'), now, zone), true)
})

test('the sweeper on a fake clock: the first check runs a missed sweep, and then the first check on or after each Monday at 6:00 runs one for the repository checked, each recorded, with no timer of its own', () => {
  // Wednesday 4 November 2026, with the last sweep on Sunday 1 November
  const time = fakeTime('2026-11-04T15:00:00Z')
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const logs: string[] = []
  const sweeps: string[] = []
  const recording: Cache = { ...cache, sweepReports: (at, swept) => { sweeps.push(`${swept} ${isoOf(at)}`); return cache.sweepReports(at, swept) } }
  cache.db.prepare('INSERT INTO report_sweeps (repo, at, cutoff, deleted) VALUES ($repo, $at, $cutoff, 0)').run({ repo, at: '2026-11-01T15:00:00.000Z', cutoff: '2026-10-18T15:00:00.000Z' })
  const sweeper = createReportSweeper({ cache: recording, clock: time.clock, timeZone: zone, log: (line) => logs.push(line) })
  assert.equal(sweeper.check(repo), true)
  assert.deepEqual(sweeps, [`${repo} 2026-11-04T15:00:00.000Z`])
  assert.equal(cache.lastReportSweep(repo), '2026-11-04T15:00:00.000Z')
  assert.equal(time.pending(), 0)
  // checks through the week run nothing, up to a second before Monday at 6:00 in New York
  for (const at of ['2026-11-05T15:00:00Z', '2026-11-08T23:00:00Z', '2026-11-09T10:59:59Z']) {
    time.advance(Date.parse(at) - time.clock.now())
    assert.equal(sweeper.check(repo), false)
  }
  assert.equal(sweeps.length, 1)
  time.advance(1000)
  assert.equal(sweeper.check(repo), true)
  assert.equal(sweeper.check(repo), false)
  // a Monday the server was not running: the first check after it, on Wednesday, catches up
  time.advance(Date.parse('2026-11-18T09:00:00Z') - time.clock.now())
  assert.equal(sweeper.check(repo), true)
  assert.deepEqual(sweeps, [`${repo} 2026-11-04T15:00:00.000Z`, `${repo} 2026-11-09T11:00:00.000Z`, `${repo} 2026-11-18T09:00:00.000Z`])
  assert.equal(time.pending(), 0)
  assert.ok(logs.some((line) => line.includes('weekly sweep removed 0 reports')))
})

test('each repository\'s sweep is due on its own last sweep: after one repository\'s Monday sweep, the other\'s first cycle that Monday still sweeps it once, a second cycle of the first sweeps nothing, and neither deletes the other\'s reports', () => {
  // Monday 2 November 2026, 9:00 in New York, with both repositories last swept the Monday before
  const time = fakeTime('2026-11-02T14:00:00Z')
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const other = 'octo-example/comet'
  for (const which of [repo, other]) cache.db.prepare('INSERT INTO report_sweeps (repo, at, cutoff, deleted) VALUES ($which, $at, $cutoff, 0)').run({ which, at: '2026-10-26T14:00:00.000Z', cutoff: '2026-10-12T14:00:00.000Z' })
  const closed = isoOf(time.clock.now() - 20 * day)
  for (const which of [repo, other]) {
    cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, pr_closed_at, body, created_at, ingested_at) VALUES ($which, 90, \'pr-90@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h\', $closed, \'text\', $closed, $closed)').run({ which, closed })
  }
  const reportsOf = (which: string): number => Number(cache.db.prepare('SELECT count(*) AS n FROM reports WHERE repo = $which').get({ which })?.n)
  const sweeps: string[] = []
  const recording: Cache = { ...cache, sweepReports: (at, swept) => { sweeps.push(`${swept} ${isoOf(at)}`); return cache.sweepReports(at, swept) } }
  const sweeper = createReportSweeper({ cache: recording, clock: time.clock, timeZone: zone, log: () => {} })
  // the first repository's cycle sweeps it, and only its reports
  assert.equal(sweeper.check(repo), true)
  assert.deepEqual([reportsOf(repo), reportsOf(other)], [0, 1])
  // an hour later the other's cycle still finds its own sweep due, and sweeps it once
  time.advance(60 * 60_000)
  assert.equal(sweeper.check(other), true)
  assert.deepEqual([reportsOf(repo), reportsOf(other)], [0, 0])
  assert.equal(sweeper.check(other), false)
  // a second cycle of the first repository that day sweeps nothing
  time.advance(60 * 60_000)
  assert.equal(sweeper.check(repo), false)
  assert.deepEqual(sweeps, [`${repo} 2026-11-02T14:00:00.000Z`, `${other} 2026-11-02T15:00:00.000Z`])
  assert.equal(cache.lastReportSweep(repo), '2026-11-02T14:00:00.000Z')
  assert.equal(cache.lastReportSweep(other), '2026-11-02T15:00:00.000Z')
  cache.close()
})

test('a sweep that fails is logged, and the next check tries again', () => {
  const time = fakeTime('2026-11-04T15:00:00Z')
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const logs: string[] = []
  let broken = true
  const flaky: Cache = { ...cache, sweepReports: (at, swept) => { if (broken) throw new Error('disk full'); return cache.sweepReports(at, swept) } }
  const sweeper = createReportSweeper({ cache: flaky, clock: time.clock, timeZone: zone, log: (line) => logs.push(line) })
  assert.equal(sweeper.check(repo), false)
  assert.ok(logs.some((line) => line.includes('disk full')))
  broken = false
  assert.equal(sweeper.check(repo), true)
})
