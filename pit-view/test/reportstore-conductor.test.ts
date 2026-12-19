// test/reportstore-conductor.test.ts
// a review in tandem's reports as the conductor leaves them (section 10 of DESIGN.md, Report storage): a row for each draft a reviewer left in its own folder, with its slot, attempt, fallback, outcome, and model, the final report's row on the consolidator's model, the consolidation record in its own table keyed to the reports by group, and the weekly sweep that deletes a record with the reports it belongs to, through the indexes cache version 29 added. Every fixture is invented
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { consolidationSweepQuery, githubTablesVersion, openCache, schemaVersion } from '../src/cache.ts'
import type { Cache, Run } from '../src/cache.ts'
import type { RunModels } from '../src/models.ts'
import { foldSteps, stepsOf } from '../src/launcher.ts'
import { openReportStore } from '../src/reportstore.ts'
import type { IngestContext, ReportStore } from '../src/reportstore.ts'
import { reportHash } from '../src/reports.ts'
import type { ConductorRecord, ConductorRole, ConsolidationRecord } from '../src/tandem.ts'
import { heads, reportsRepo, reviewBody } from './fixtures/reports.ts'
import { fakeTime, reviewResult, tempDir } from './helpers.ts'
import type { FakeTime } from './helpers.ts'

const repo = reportsRepo
const monday = '2026-11-02T20:00:00.000Z'
const branch = 'refactor/orb-377-invoice-renderer'
const sha = heads[106]

type World = { home: string, reportsDir: string, time: FakeTime, cache: Cache, store: ReportStore, context: () => IngestContext, cleanup: () => Promise<void> }

const world = async (): Promise<World> => {
  const { dir: home, cleanup } = await tempDir()
  const reportsDir = join(home, 'agents', 'output')
  await mkdir(reportsDir, { recursive: true })
  const time = fakeTime(monday)
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const store = openReportStore({ db: cache.db, clock: time.clock, home, currentRun: cache.getRun })
  const context = (): IngestContext => ({ repo, reportsDir, facts: () => ({ state: 'open', closedAt: null, own: false, headRef: branch }) })
  return { home, reportsDir, time, cache, store, context, cleanup }
}

const role = (slot: number | null, attempt: number, id: string, runner: ConductorRole['runner'], outcome: ConductorRole['outcome']): ConductorRole =>
  ({ role: slot === null ? 'consolidator' : 'reviewer', slot, attempt, id, runner, provider: runner === 'claude' ? 'anthropic' : runner === 'codex' ? 'openai' : 'openrouter', model: id, fallback: attempt === 2, outcome, detail: null })

const record: ConsolidationRecord = {
  schema: 'pit-view/consolidation@1',
  findings: [
    { slot: 1, summary: 'Retry loop never backs off', original: 'P1', final: 'P1', disposition: 'kept', mergedInto: null, refutation: null },
    { slot: 2, summary: 'Retries forever', original: 'P2', final: null, disposition: 'merged', mergedInto: 'Retry loop never backs off', refutation: null },
    { slot: 2, summary: 'Unused import', original: 'P3', final: null, disposition: 'dropped', mergedInto: null, refutation: { file: 'src/retry.ts', line: 4, quote: 'return backoff(attempt)', reason: 'The import is used by the backoff helper below it.' } },
  ],
}

// a finished conductor run of #106: its run folder holds conductor.json and each reviewer attempt's draft that was written, and the reports folder holds the final report
const finishConductor = async (w: World, roles: ConductorRole[], drafts: Record<string, string>, degraded: boolean, checked: ConsolidationRecord | null): Promise<Run> => {
  const startedAt = new Date(w.time.clock.now()).toISOString()
  w.time.advance(60_000)
  const models: RunModels = { roles: roles.map(({ detail: _, ...kept }) => kept), degraded }
  const created = w.cache.createRun({
    repo, number: 106, command: 'review-pr', args: ['106', '--tandem'], label: 'Tandem review', runner: 'claude', cwd: '~/dev/orbit', sessionId: null, pid: null, pidStartedAt: null,
    startedAt, lastStepAt: null, step: null, stepState: null, finishedAt: null, status: 'running', result: null, note: null, costUsd: null, resume: null, models,
  }, (id) => `~/.local/state/pit-view/runs/${id}`)
  const runDir = join(w.home, '.local', 'state', 'pit-view', 'runs', String(created.id))
  await mkdir(runDir, { recursive: true })
  for (const [folder, text] of Object.entries(drafts)) {
    await mkdir(join(runDir, 'reviewers', folder), { recursive: true })
    await writeFile(join(runDir, 'reviewers', folder, 'draft.md'), text, 'utf8')
  }
  const conductor: ConductorRecord = { schema: 'pit-view/conductor@1', commit: sha, degraded, roles, statusChecks: [], record: checked === null ? null : join(runDir, 'consolidator', 'consolidation.json'), checked, problems: [] }
  await writeFile(join(runDir, 'conductor.json'), `${JSON.stringify(conductor, null, 2)}\n`, 'utf8')
  await writeFile(join(w.reportsDir, 'PR-106.md'), reviewBody(106, branch, sha, ['P1']), 'utf8')
  w.time.advance(60_000)
  const result = reviewResult({ target: { repo, pr: 106 }, reviewed: { kind: 'commit', sha }, report: '~/agents/output/PR-106.md', posted: null, notPostedReason: degraded ? 'degraded' : 'ciPending', ci: 'pending' })
  return w.cache.updateRun(created.id, { status: 'done', result: result as never, finishedAt: new Date(w.time.clock.now()).toISOString() })
}

const twoReviewers = [role(1, 1, 'sonnet', 'claude', 'done'), role(2, 1, 'gpt-6.1-terra', 'codex', 'done'), role(null, 1, 'opus', 'claude', 'done')]

test('cache version 29 adds the consolidations table and the indexes the sweep reads, and changes no GitHub table', () => {
  assert.equal(schemaVersion, 30)
  assert.equal(githubTablesVersion, 30)
  const cache = openCache({ path: ':memory:', clock: fakeTime(monday).clock })
  assert.deepEqual(cache.db.prepare('PRAGMA table_info(consolidations)').all().map((column) => String(column.name)), ['id', 'repo', 'run_id', 'group_id', 'record', 'created_at'])
  assert.deepEqual(cache.db.prepare('PRAGMA index_info(consolidations_by_group)').all().map((column) => String(column.name)), ['repo', 'group_id'])
  assert.deepEqual(cache.db.prepare('PRAGMA index_info(reports_by_group)').all().map((column) => String(column.name)), ['repo', 'group_id'])
  cache.close()
})

test('a version 27 cache gains the consolidations table and both indexes in place, keeping its reports, and the sweep\'s record query reads the indexes on a fresh cache and on the upgraded one', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const time = fakeTime(monday)
    const plan = (db: DatabaseSync): string => db.prepare(`EXPLAIN QUERY PLAN ${consolidationSweepQuery}`).all({ repo }).map((row) => String(row.detail)).join(' | ')
    const fresh = openCache({ path: ':memory:', clock: time.clock })
    assert.match(plan(fresh.db), /SEARCH consolidations USING (COVERING )?INDEX consolidations_by_group \(repo=\?\)/)
    assert.match(plan(fresh.db), /SEARCH reports USING (COVERING )?INDEX reports_by_group \(repo=\? AND group_id=\?\)/)
    fresh.close()
    const path = join(dir, 'cache.sqlite')
    openCache({ path, clock: time.clock }).close()
    const old = new DatabaseSync(path)
    old.exec('DROP TABLE consolidations')
    old.exec('DROP INDEX reports_by_group')
    old.exec('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, body, created_at, ingested_at) VALUES (\'octo-example/orbit\', 113, \'pr-113@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h\', \'text\', \'2026-11-02T12:00:00.000Z\', \'2026-11-02T12:00:00.000Z\')')
    old.exec('UPDATE meta SET value = \'27\' WHERE key = \'schemaVersion\'')
    old.close()
    for (let open = 0; open < 2; open += 1) {
      const cache = openCache({ path, clock: time.clock })
      assert.equal(cache.db.prepare('SELECT value FROM meta WHERE key = \'schemaVersion\'').get()?.value, String(schemaVersion))
      assert.equal(Number(cache.db.prepare('SELECT count(*) AS n FROM reports').get()?.n), 1)
      assert.match(plan(cache.db), /SEARCH consolidations USING (COVERING )?INDEX consolidations_by_group \(repo=\?\)/)
      assert.match(plan(cache.db), /SEARCH reports USING (COVERING )?INDEX reports_by_group \(repo=\? AND group_id=\?\)/)
      cache.close()
    }
  } finally {
    await cleanup()
  }
})

// version 28 is runs.session_start, which a live cache on master may hold, and an earlier build of this table numbered it 28 too: either shape gains what it lacks and keeps what it has
test('a version 28 cache gains the consolidations table and both indexes in place, keeping its runs\' session starts and its reports, and one that already has the table gains runs.session_start', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const time = fakeTime(monday)
    for (const shape of ['session start', 'consolidations'] as const) {
      const path = join(dir, `cache-${shape.replace(' ', '-')}.sqlite`)
      const first = openCache({ path, clock: time.clock })
      const start = { mode: 'fresh' as const, reason: 'session file not found', fromRun: null }
      const created = first.createRun({
        repo, number: 106, command: 'review-pr', args: ['106'], label: 'Re-review', runner: 'claude', cwd: '~/dev/orbit', sessionId: null, pid: null, pidStartedAt: null,
        startedAt: monday, lastStepAt: null, step: null, stepState: null, finishedAt: null, status: 'done', result: null, note: null, costUsd: null, resume: null, sessionStart: shape === 'session start' ? start : null,
      }, (id) => `~/.local/state/pit-view/runs/${id}`)
      first.close()
      const old = new DatabaseSync(path)
      if (shape === 'session start') {
        old.exec('DROP TABLE consolidations')
        old.exec('DROP INDEX reports_by_group')
      } else {
        old.exec('ALTER TABLE runs DROP COLUMN session_start')
        old.exec('INSERT INTO consolidations (repo, run_id, group_id, record, created_at) VALUES (\'octo-example/orbit\', 7, \'run-7\', \'{}\', \'2026-11-02T20:00:00.000Z\')')
      }
      old.exec('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, body, created_at, ingested_at) VALUES (\'octo-example/orbit\', 113, \'run-7\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h\', \'body\', \'2026-11-02T20:00:00.000Z\', \'2026-11-02T20:00:00.000Z\')')
      old.exec('UPDATE meta SET value = \'28\' WHERE key = \'schemaVersion\'')
      old.close()
      const cache = openCache({ path, clock: time.clock })
      assert.equal(cache.db.prepare('SELECT value FROM meta WHERE key = \'schemaVersion\'').get()?.value, String(schemaVersion), shape)
      assert.equal(Number(cache.db.prepare('SELECT count(*) AS n FROM reports').get()?.n), 1, shape)
      assert.deepEqual(cache.getRun(created.id)?.sessionStart, shape === 'session start' ? start : null, shape)
      assert.equal(Number(cache.db.prepare('SELECT count(*) AS n FROM consolidations').get()?.n), shape === 'session start' ? 0 : 1, shape)
      assert.deepEqual(cache.db.prepare('PRAGMA index_info(reports_by_group)').all().map((column) => String(column.name)), ['repo', 'group_id'], shape)
      assert.deepEqual(cache.updateRun(created.id, { sessionStart: start }).sessionStart, start, shape)
      cache.close()
    }
  } finally {
    await cleanup()
  }
})

test('a review in tandem with two reviewers stores the final report on the consolidator\'s model and a row for each draft with its slot, attempt, outcome, and model, and its consolidation record under the run\'s group, with the stored body unchanged', async () => {
  const w = await world()
  try {
    const drafts = { '1-1': reviewBody(106, branch, sha, ['P1']), '2-1': reviewBody(106, branch, sha, ['P2', 'P3']) }
    const run = await finishConductor(w, twoReviewers, drafts, false, record)
    await w.store.ingestRun(run, w.context())
    const rows = w.store.list(repo, 106)
    assert.deepEqual(rows.map((row) => [row.role, row.slot, row.attempt, row.fallback, row.outcome, row.modelId, row.runner, row.degraded, row.groupId]), [
      ['consolidator', null, 1, false, 'done', 'opus', 'claude', false, `run-${run.id}`],
      ['reviewer', 1, 1, false, 'done', 'sonnet', 'claude', false, `run-${run.id}`],
      ['reviewer', 2, 1, false, 'done', 'gpt-6.1-terra', 'codex', false, `run-${run.id}`],
    ])
    assert.deepEqual(rows.slice(1).map((row) => row.body), [drafts['1-1'], drafts['2-1']])
    // the record is stored beside the reports, never in a body: the final report's body is the file as written
    const final = rows[0]!
    assert.equal(final.body, reviewBody(106, branch, sha, ['P1']))
    assert.equal(final.bodyHash, reportHash(final.body))
    assert.doesNotMatch(rows.map((row) => row.body).join('\n'), /disposition|refut|Unused import/)
    assert.deepEqual(w.store.consolidation(repo, `run-${run.id}`), record)
    assert.equal(w.store.consolidation(repo, 'run-999'), null)
  } finally {
    await w.cleanup()
  }
})

test('a degraded review in tandem stores the surviving draft and a fallback draft that was written, each with its attempt and outcome, and marks every row degraded; a reviewer that left no draft has no row', async () => {
  const w = await world()
  try {
    const roles = [role(1, 1, 'sonnet', 'claude', 'done'), role(2, 1, 'gpt-6.1-terra', 'codex', 'failed'), role(2, 2, 'kimi-code', 'hermes', 'invalidDraft'), role(null, 1, 'sonnet', 'claude', 'done')]
    const run = await finishConductor(w, roles, { '1-1': reviewBody(106, branch, sha, ['P2']), '2-2': 'not a draft\n' }, true, null)
    await w.store.ingestRun(run, w.context())
    const rows = w.store.list(repo, 106)
    assert.deepEqual(rows.map((row) => [row.role, row.slot, row.attempt, row.fallback, row.outcome, row.modelId, row.degraded]), [
      ['consolidator', null, 1, false, 'done', 'sonnet', true],
      ['reviewer', 1, 1, false, 'done', 'sonnet', true],
      ['reviewer', 2, 2, true, 'invalidDraft', 'kimi-code', true],
    ])
    assert.equal(rows[0]?.notPostedReason, 'degraded')
    // a review with no record stores none
    assert.equal(w.store.consolidation(repo, `run-${run.id}`), null)
  } finally {
    await w.cleanup()
  }
})

test('the weekly sweep deletes a consolidation record with the reports of its group, and keeps one whose reports are kept', async () => {
  const w = await world()
  try {
    const first = await finishConductor(w, twoReviewers, { '1-1': reviewBody(106, branch, sha, ['P1']) }, false, record)
    await w.store.ingestRun(first, w.context())
    const second = await finishConductor(w, twoReviewers, { '1-1': reviewBody(106, branch, sha, ['P1']) }, false, record)
    await w.store.ingestRun(second, w.context())
    // the first run's reports belong to a PR that closed long enough ago; the second's are kept
    w.cache.db.prepare('UPDATE reports SET pr_closed_at = $closed WHERE group_id = $group').run({ closed: '2026-10-01T00:00:00.000Z', group: `run-${first.id}` })
    w.cache.sweepReports(w.time.clock.now(), repo)
    assert.equal(w.store.consolidation(repo, `run-${first.id}`), null)
    assert.deepEqual(w.store.consolidation(repo, `run-${second.id}`), record)
  } finally {
    await w.cleanup()
  }
})

test('a run\'s consolidation record is the stored one, or for a run whose reports were not stored, such as one that stopped to ask, the one its conductor.json holds; a run that is not a tandem has none', async () => {
  const w = await world()
  try {
    const stored = await finishConductor(w, twoReviewers, { '1-1': reviewBody(106, branch, sha, ['P1']) }, false, record)
    await w.store.ingestRun(stored, w.context())
    assert.deepEqual(await w.store.runConsolidation(stored), record)
    // a stop to ask stores no report, so its record is read from its run folder
    const asked = await finishConductor(w, twoReviewers, {}, false, record)
    const waiting = w.cache.updateRun(asked.id, { status: 'needsInput', result: null })
    assert.deepEqual(w.store.list(repo, 106).filter((row) => row.runId === asked.id), [])
    assert.deepEqual(await w.store.runConsolidation(waiting), record)
    assert.equal(await w.store.runConsolidation({ ...waiting, args: ['106'] }), null)
  } finally {
    await w.cleanup()
  }
})

test('a post Post it or the post button records on a review in tandem before its ingest has stored the report goes on the final report\'s row, never on a reviewer\'s draft, and so does one recorded after it', async () => {
  const w = await world()
  try {
    const run = await finishConductor(w, twoReviewers, { '1-1': reviewBody(106, branch, sha, ['P1']), '2-1': reviewBody(106, branch, sha, ['P2']) }, false, record)
    const url = 'https://github.com/octo-example/orbit/pull/106#pullrequestreview-11'
    // the post lands while the report is still being read: on the run, and on no stored row yet
    w.time.advance(30_000)
    const postedAt = new Date(w.time.clock.now()).toISOString()
    assert.ok(run.result?.schema === 'pit-crew/review-result@1')
    w.cache.updateRun(run.id, {
      result: { ...run.result, posted: { form: 'comment', url }, notPostedReason: null },
      steps: foldSteps(stepsOf(run), [{ at: postedAt, step: 'post', state: 'done', note: 'posted from Pit View' }]),
    })
    w.store.recordRunPost(run.id, { form: 'comment', url })
    assert.deepEqual(w.store.list(repo, 106), [])
    w.time.advance(30_000)
    await w.store.ingestRun(run, w.context())
    const posts = (): unknown[][] => w.store.list(repo, 106).map((row) => [row.role, row.slot, row.postedForm, row.postedUrl, row.postedAt, row.notPostedReason])
    assert.deepEqual(posts(), [
      ['consolidator', null, 'comment', url, postedAt, null],
      ['reviewer', 1, null, null, null, null],
      ['reviewer', 2, null, null, null, null],
    ])
    // a second post recorded on the run later replaces the final row's, and still touches no draft
    w.time.advance(60_000)
    const laterUrl = 'https://github.com/octo-example/orbit/pull/106#pullrequestreview-12'
    w.store.recordRunPost(run.id, { form: 'approve', url: laterUrl })
    assert.deepEqual(posts(), [
      ['consolidator', null, 'approve', laterUrl, new Date(w.time.clock.now()).toISOString(), null],
      ['reviewer', 1, null, null, null, null],
      ['reviewer', 2, null, null, null, null],
    ])
  } finally {
    await w.cleanup()
  }
})

test('a review in tandem\'s rows, drafts included, take the PR\'s newest closing time, so the weekly sweep deletes them and their consolidation record 14 days after the last close and not before', async () => {
  const w = await world()
  try {
    const run = await finishConductor(w, twoReviewers, { '1-1': reviewBody(106, branch, sha, ['P1']), '2-1': reviewBody(106, branch, sha, ['P2']) }, false, record)
    await w.store.ingestRun(run, w.context())
    const day = 24 * 60 * 60_000
    const start = w.time.clock.now()
    const firstClose = new Date(start - 20 * day).toISOString()
    const secondClose = new Date(start - 2 * day).toISOString()
    const closedAt = (): (string | null)[] => w.store.list(repo, 106).map((row) => row.prClosedAt)
    w.store.syncPrStates(repo, { open: [], closed: [{ number: 106, closedAt: firstClose }], gone: [] })
    assert.deepEqual(closedAt(), [firstClose, firstClose, firstClose])
    // it reopened and closed again with no cycle seeing it open
    w.store.syncPrStates(repo, { open: [], closed: [{ number: 106, closedAt: secondClose }], gone: [] })
    assert.deepEqual(closedAt(), [secondClose, secondClose, secondClose])
    // the first close is more than 14 days ago, but the newest is not: the rows and the record stay
    assert.equal(w.cache.sweepReports(start, repo), 0)
    assert.deepEqual(w.store.consolidation(repo, `run-${run.id}`), record)
    w.time.advance(12 * day)
    assert.equal(w.cache.sweepReports(w.time.clock.now(), repo), 3)
    assert.deepEqual(w.store.list(repo, 106), [])
    assert.equal(w.store.consolidation(repo, `run-${run.id}`), null)
  } finally {
    await w.cleanup()
  }
})
