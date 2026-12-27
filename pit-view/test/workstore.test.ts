// test/workstore.test.ts
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openCache, schemaVersion as cacheSchemaVersion } from '../src/cache.ts'
import { cacheFile, stateDir } from '../src/config.ts'
import { migrationList, openWorkStore, schemaVersion, workStoreFile, WorkStoreError } from '../src/workstore.ts'
import type { Migration } from '../src/workstore.ts'
import { openIntake } from '../src/intake.ts'
import { createTriage } from '../src/triage.ts'
import { tempDir } from './helpers.ts'

const at = '2026-03-02T09:00:00.000Z'
const clock = { now: () => Date.parse(at) }

// the tables as version 1 made them; later versions only add
const tableColumns: Record<string, string[]> = {
  work_items: ['dispatch_id', 'repo', 'title', 'ticket_key', 'dispatch_status', 'kind', 'parent_id', 'ready', 'blockers', 'updated_at', 'fetched_at'],
  links: ['id', 'dispatch_id', 'kind', 'ref', 'origin', 'created_at', 'removed_at'],
  sessions: ['key', 'provider', 'session_id', 'origin', 'entrypoint', 'cwd', 'repo', 'branch', 'title', 'pr_numbers', 'parent_key', 'run_id', 'first_at', 'last_at', 'file_path', 'file_size', 'file_mtime', 'scan_offset'],
  handoffs: ['id', 'repo', 'pr_number', 'dispatch_id', 'head_sha', 'session_key', 'kind', 'path', 'sha256', 'created_at'],
  attention: ['id', 'repo', 'pr_number', 'kind', 'head_sha', 'source_ref', 'state', 'round', 'mode', 'run_id', 'session_key', 'note', 'created_at', 'updated_at'],
  intake_batches: ['id', 'source_kind', 'source_id', 'title', 'url', 'window_from', 'window_to', 'received_at', 'actor', 'payload_sha', 'payload'],
  register: ['number', 'source_kind', 'ext_key', 'text', 'owner', 'asked_by', 'due', 'status', 'verdict', 'evidence', 'source_url', 'first_batch', 'last_batch', 'dismissed_at'],
  today: ['batch_id', 'rank', 'number', 'why'],
  tickets: ['key', 'summary', 'status', 'status_category', 'assignee', 'parent_key', 'url', 'updated', 'fetched_at', 'source'],
}

// the tables later versions add, with the version that adds each
const laterColumns: Record<string, string[]> = {
  usage_readings: ['id', 'provider', 'window', 'used_pct', 'resets_at', 'read_at', 'seen_at', 'source', 'used_usd', 'limit_usd'],
  session_files: ['repo', 'path', 'provider', 'state', 'session_key', 'size', 'mtime', 'scan_offset', 'scanned_at', 'cwd'],
  pr_states: ['repo', 'number', 'title', 'url', 'head_ref', 'state', 'seen_at'],
  jira_reader: ['id', 'site', 'account_id', 'display_name', 'email', 'read_at', 'complete', 'count'],
  research_runs: ['id', 'repo', 'origin', 'actor', 'runner', 'model', 'status', 'started_at', 'finished_at', 'dir', 'cwd', 'session_id', 'pid', 'pid_started_at', 'lines', 'researched', 'left_over', 'batch_id', 'verdicts', 'summary', 'note'],
  deliveries: ['id', 'repo', 'pr_number', 'command', 'args', 'label', 'request', 'fresh', 'head_sha', 'base', 'viewer', 'actor', 'state', 'waited_at', 'mode', 'session_key', 'parent_key', 'fork_key', 'handoff_id', 'cwd', 'cwd_why', 'passed', 'words', 'base_cost_usd', 'run_id', 'note', 'created_at', 'updated_at', 'runner', 'retry_of', 'answer'],
  router_prs: ['repo', 'pr_number', 'rounds', 'ready_head', 'ready_tries', 'updated_at'],
  run_starts: ['run_id', 'repo', 'pr_number', 'head_sha', 'base', 'viewer', 'created_at'],
  // version 14's: the builds of work items
  builds: ['id', 'repo', 'dispatch_url', 'dispatch_id', 'actor', 'kind', 'continues', 'runner', 'model', 'model_source', 'model_notice', 'size', 'status', 'branch', 'base', 'base_sha', 'worktree', 'dir', 'brief', 'session_id', 'pid', 'pid_started_at', 'started_at', 'finished_at', 'pr_number', 'summary', 'question', 'answer', 'note', 'cost_usd', 'outbox', 'review_wanted', 'review_run', 'review_note', 'provider', 'pr_seen'],
  // version 15's: when each statement of work was last read
  sheet_reads: ['source_id', 'read_at'],
  // version 16's: the queue log
  queue_log: ['id', 'repo', 'dispatch_id', 'title', 'decision', 'reason', 'note', 'runner', 'model', 'build_id', 'at', 'last_at', 'count'],
  // version 17's: the CSV imports of Jira exports, with version 18's assignee
  csv_imports: ['id', 'imported_at', 'actor', 'tickets'],
  csv_tickets: ['key', 'import_id', 'assignee'],
  csv_viewer: ['id', 'name'],
  router_log: ['id', 'repo', 'number', 'title', 'kind', 'decision', 'reason', 'note', 'head', 'mode', 'run_id', 'round', 'at', 'last_at', 'count'],
}

// invented rows, two per table
const invented = [
  `INSERT INTO work_items (dispatch_id, repo, title, ticket_key, dispatch_status, kind, parent_id, ready, blockers, updated_at, fetched_at) VALUES (11, 'octo-example/orbit', 'Invented item one', 'ABC-1', 'open', 'task', NULL, 1, '[]', '${at}', '${at}'), (12, 'octo-example/orbit', 'Invented item two', NULL, 'open', 'task', 11, 0, '[11]', '${at}', '${at}')`,
  `INSERT INTO links (id, dispatch_id, kind, ref, origin, created_at, removed_at) VALUES (1, 11, 'pr', '7', 'auto', '${at}', NULL), (2, 11, 'branch', 'feature/invented', 'manual', '${at}', '${at}')`,
  `INSERT INTO sessions (${tableColumns.sessions!.join(', ')}) VALUES ('claude:aaaa', 'claude', 'aaaa', 'discovered', 'cli', '/invented/a', 'octo-example/orbit', 'feature/invented', 'Invented', '[7]', NULL, NULL, '${at}', '${at}', '/invented/a.jsonl', 10, '${at}', 10), ('claude:bbbb', 'claude', 'bbbb', 'pitview', 'cli', '/invented/b', 'octo-example/orbit', 'main', 'Invented', '[]', 'claude:aaaa', 3, '${at}', '${at}', '/invented/b.jsonl', 0, '${at}', 0)`,
  `INSERT INTO handoffs VALUES (1, 'octo-example/orbit', 7, 11, 'abc123', 'claude:aaaa', 'session', '/invented/h.md', 'ffff', '${at}'), (2, 'octo-example/orbit', 8, 12, 'def456', 'claude:bbbb', 'generated', '/invented/i.md', 'eeee', '${at}')`,
  `INSERT INTO attention VALUES (1, 'octo-example/orbit', 7, 'ci', 'abc123', '', 'open', 0, 'resume', NULL, NULL, NULL, '${at}', '${at}'), (2, 'octo-example/orbit', 8, 'selfReview', 'def456', 'beef', 'fixed', 2, 'fork', 3, 'claude:aaaa', 'invented note', '${at}', '${at}')`,
  `INSERT INTO intake_batches VALUES (1, 'meeting', 'standup-1', 'Invented standup', 'https://example.com/1', '${at}', '${at}', '${at}', 'tester', 'aaaa', '{"items":[]}'), (2, 'sow', 'sow-1', 'Invented sheet', 'https://example.com/2', NULL, NULL, '${at}', 'tester', 'bbbb', '{}')`,
  `INSERT INTO register VALUES (41, 'meeting', 'k1', 'Invented line one', 'someone', 'someone-else', '${at}', 'open', NULL, NULL, 'https://example.com/1', 1, 1, NULL), (42, 'meeting', 'k2', 'Invented line two', NULL, NULL, NULL, 'done', 'yes', 'invented', NULL, 1, 2, '${at}')`,
  `INSERT INTO today VALUES (1, 1, 41, 'invented why'), (1, 2, 42, 'invented why')`,
  `INSERT INTO tickets VALUES ('ABC-1', 'Invented summary', 'To Do', 'new', 'someone', NULL, 'https://example.com/ABC-1', '${at}', '${at}', 'intake'), ('ABC-2', 'Invented summary', 'Done', 'done', NULL, 'ABC-1', 'https://example.com/ABC-2', '${at}', '${at}', 'intake')`,
]

const withDir = async (run: (dir: string) => void | Promise<void>): Promise<void> => {
  const { dir, cleanup } = await tempDir()
  try {
    await run(dir)
  } finally {
    await cleanup()
  }
}

// the columns each version's migration added, after version 1's
const addedColumns: Record<string, string[]> = {
  register: ['group_name', 'detail', 'weeks', 'tickets', 'prs', 'dismissed_why', 'dismissed_by', 'merged_into', 'stated_verdict', 'stated_evidence', 'research_verdict', 'research_evidence'],
  intake_batches: ['result'],
  sessions: ['pr_links', 'pr_via', 'title_source'],
  work_items: ['project', 'dispatch_url', 'execution_policy', 'priority', 'ticket_url'],
  links: ['actor'],
  handoffs: ['run_id', 'command', 'source_path', 'actor'],
  attention: ['reason', 'seen', 'question', 'asked_run', 'failures', 'delivery_id', 'stop_why', 'routed_at', 'cleared_at'],
}
// the tables a later version's migration added: version 3's decision log, version 4's usage readings, version 5's session files, and version 6's pr_states
const addedTables: Record<string, string[]> = {
  decisions: ['id', 'at', 'point', 'subject', 'model', 'mode', 'model_answer', 'model_confidence', 'model_error', 'existing_answer', 'used', 'answer', 'agreed'],
  // version 9's: the keys a register line answers to besides its own, after a merge
  register_keys: ['source_kind', 'ext_key', 'number', 'created_at'],
  // version 20's: each work item's newest model size estimate
  estimates: ['dispatch_url', 'dispatch_id', 'size', 'reason', 'runner', 'model', 'estimated_at', 'actor', 'task_sha'],
  ...laterColumns,
}
const currentColumns: Record<string, string[]> = { ...Object.fromEntries(Object.entries(tableColumns).map(([table, columns]) => [table, [...columns, ...addedColumns[table] ?? []]])), ...addedTables }

// a version 1 store holding the invented rows, so the migration mechanism is shown from version 1 whatever the code's version
const seed = (dir: string, migrations: readonly Migration[] = []): void => {
  const store = openWorkStore({ stateDir: dir, migrations })
  for (const statement of invented) store.db.exec(statement)
  store.close()
}
const seedV1 = (dir: string): void => seed(dir, [])

// the same rows in a store at the code's version, with no backup beside it
const seedCurrent = (dir: string): void => {
  seed(dir)
  openWorkStore({ stateDir: dir }).close()
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.bak'))) unlinkSync(join(dir, name))
}

const raw = <T>(path: string, read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(path)
  try {
    return read(db)
  } finally {
    db.close()
  }
}
const userVersion = (path: string): number => raw(path, (db) => Number(db.prepare('PRAGMA user_version').get()?.user_version))
const dump = (path: string): Record<string, unknown[]> => raw(path, (db) => Object.fromEntries(Object.keys(tableColumns).map((table) => [table, db.prepare(`SELECT ${tableColumns[table]!.join(', ')} FROM ${table} ORDER BY 1, 2`).all()])))
const hash = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')
const mode = (path: string): number => statSync(path).mode & 0o777
// every file of the folder that starts with work.sqlite, with what would show a write to it
const workFiles = (dir: string): string[] => readdirSync(dir).filter((name) => name.startsWith('work.sqlite')).sort().map((name) => {
  const path = join(dir, name)
  return `${name} ${hash(path)} ${statSync(path).mtimeMs}`
})

const addColumn: Migration = { from: 1, to: 2, sql: 'ALTER TABLE register ADD COLUMN invented_extra TEXT; CREATE TABLE invented_new (id INTEGER PRIMARY KEY); CREATE INDEX invented_index ON register (status)' }

test('a new store is at the current version with exactly the planned tables and columns, and no backup', () => withDir((dir) => {
  const store = openWorkStore({ stateDir: dir })
  assert.equal(schemaVersion, 22)
  assert.equal(store.path, join(dir, 'work.sqlite'))
  assert.equal(store.db.prepare('PRAGMA user_version').get()?.user_version, 22)
  const names = store.db.prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\' ORDER BY name').all().map((row) => String(row.name))
  assert.deepEqual(names, Object.keys(currentColumns).sort())
  for (const [table, columns] of Object.entries(currentColumns)) assert.deepEqual(store.db.prepare(`PRAGMA table_info(${table})`).all().map((column) => String(column.name)), columns, table)
  assert.ok(store.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'index\' AND name = \'today_batch\'').get() !== undefined)
  assert.ok(store.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'index\' AND name = \'decisions_point\'').get() !== undefined)
  assert.ok(store.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'index\' AND name = \'handoffs_run\'').get() !== undefined)
  assert.ok(store.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'index\' AND name = \'handoffs_pr\'').get() !== undefined)
  assert.ok(store.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'index\' AND name = \'research_runs_repo\'').get() !== undefined)
  for (const index of ['deliveries_run', 'deliveries_pr', 'deliveries_pending', 'deliveries_retry', 'attention_state', 'router_log_lane', 'router_log_time', 'builds_item', 'builds_status', 'queue_log_item', 'queue_log_time']) assert.ok(store.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'index\' AND name = ?').get(index) !== undefined, index)
  store.close()
  assert.deepEqual(readdirSync(dir), ['work.sqlite'])
}))

test('the intake, decision log, usage, session, work-item, handoff, Inbox, research, delivery, router, build, sheet, queue, CSV import, export assignee, evidence, estimate, ticket address, and build provider migrations take a version 1 store to version 22: every row kept, the new columns empty but for the evidence already there, and a backup before each step', () => withDir((dir) => {
  seed(dir)
  const path = workStoreFile(dir)
  const before = dump(path)
  openWorkStore({ stateDir: dir }).close()
  assert.equal(userVersion(path), 22)
  assert.deepEqual(dump(path), before)
  assert.equal(userVersion(`${path}.pre-v1.bak`), 1)
  assert.equal(userVersion(`${path}.pre-v2.bak`), 2)
  assert.equal(userVersion(`${path}.pre-v3.bak`), 3)
  assert.equal(userVersion(`${path}.pre-v4.bak`), 4)
  assert.equal(userVersion(`${path}.pre-v5.bak`), 5)
  assert.equal(userVersion(`${path}.pre-v6.bak`), 6)
  assert.equal(userVersion(`${path}.pre-v7.bak`), 7)
  assert.equal(userVersion(`${path}.pre-v8.bak`), 8)
  assert.equal(userVersion(`${path}.pre-v9.bak`), 9)
  assert.equal(userVersion(`${path}.pre-v10.bak`), 10)
  assert.equal(userVersion(`${path}.pre-v11.bak`), 11)
  assert.equal(userVersion(`${path}.pre-v12.bak`), 12)
  assert.equal(userVersion(`${path}.pre-v13.bak`), 13)
  assert.equal(userVersion(`${path}.pre-v14.bak`), 14)
  assert.equal(userVersion(`${path}.pre-v15.bak`), 15)
  assert.equal(userVersion(`${path}.pre-v16.bak`), 16)
  assert.equal(userVersion(`${path}.pre-v17.bak`), 17)
  assert.equal(userVersion(`${path}.pre-v18.bak`), 18)
  assert.equal(userVersion(`${path}.pre-v19.bak`), 19)
  assert.equal(userVersion(`${path}.pre-v20.bak`), 20)
  assert.equal(raw(path, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM decisions').get()?.n)), 0)
  assert.equal(raw(path, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM session_files').get()?.n)), 0)
  assert.equal(raw(path, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM pr_states').get()?.n)), 0)
  assert.equal(raw(path, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM jira_reader').get()?.n)), 0)
  assert.equal(raw(path, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM register_keys').get()?.n)), 0)
  assert.equal(raw(path, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM research_runs').get()?.n)), 0)
  // line 42's verdict and evidence, last written by a sheet's batch whose payload names no line, are what its source states
  assert.deepEqual(raw(path, (db) => db.prepare('SELECT number, stated_verdict, stated_evidence, research_verdict, research_evidence FROM register ORDER BY number').all().map((row) => Object.values(row))), [[41, null, null, null, null], [42, 'yes', 'invented', null, null]])
  for (const [table, columns] of Object.entries(addedColumns)) {
    for (const row of raw(path, (db) => db.prepare(`SELECT ${columns.filter((column) => !/^(stated|research)_/.test(column)).join(', ')} FROM ${table}`).all())) assert.ok(Object.values(row).every((value) => value === null), table)
  }
  assert.deepEqual(raw(path, (db) => db.prepare('PRAGMA table_info(usage_readings)').all().map((column) => String(column.name))), laterColumns.usage_readings)
  assert.deepEqual(raw(path, (db) => db.prepare('PRAGMA table_info(session_files)').all().map((column) => String(column.name))), laterColumns.session_files)
  assert.deepEqual(raw(path, (db) => db.prepare('PRAGMA table_info(pr_states)').all().map((column) => String(column.name))), laterColumns.pr_states)
  assert.deepEqual(raw(path, (db) => db.prepare('PRAGMA table_info(jira_reader)').all().map((column) => String(column.name))), laterColumns.jira_reader)
  assert.deepEqual(raw(path, (db) => db.prepare('PRAGMA table_info(research_runs)').all().map((column) => String(column.name))), laterColumns.research_runs)
  assert.deepEqual(raw(path, (db) => db.prepare('PRAGMA table_info(deliveries)').all().map((column) => String(column.name))), laterColumns.deliveries)
}))

test('a version 10 store, the one before deliveries, gains the later tables a step at a time, with its rows kept and a backup before each', () => withDir((dir) => {
  seed(dir)
  openWorkStore({ stateDir: dir, migrations: migrationList.slice(0, 9) }).close()
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.bak'))) unlinkSync(join(dir, name))
  const path = workStoreFile(dir)
  assert.equal(userVersion(path), 10)
  const before = dump(path)
  openWorkStore({ stateDir: dir }).close()
  assert.equal(userVersion(path), 22)
  assert.deepEqual(dump(path), before)
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.bak')), ['work.sqlite.pre-v10.bak', 'work.sqlite.pre-v11.bak', 'work.sqlite.pre-v12.bak', 'work.sqlite.pre-v13.bak', 'work.sqlite.pre-v14.bak', 'work.sqlite.pre-v15.bak', 'work.sqlite.pre-v16.bak', 'work.sqlite.pre-v17.bak', 'work.sqlite.pre-v18.bak', 'work.sqlite.pre-v19.bak', 'work.sqlite.pre-v20.bak', 'work.sqlite.pre-v21.bak'])
}))

test('a version 11 store, the one before the fix router, gains its columns and tables, and then the deliveries columns, with its attention rows kept and a backup of each version', () => withDir((dir) => {
  seed(dir)
  openWorkStore({ stateDir: dir, migrations: migrationList.slice(0, 10) }).close()
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.bak'))) unlinkSync(join(dir, name))
  const path = workStoreFile(dir)
  assert.equal(userVersion(path), 11)
  const before = dump(path)
  openWorkStore({ stateDir: dir }).close()
  assert.equal(userVersion(path), 22)
  assert.deepEqual(dump(path), before)
  for (const table of ['attention', 'router_prs', 'router_log']) assert.deepEqual(raw(path, (db) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => String(column.name))), currentColumns[table], table)
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.bak')), ['work.sqlite.pre-v11.bak', 'work.sqlite.pre-v12.bak', 'work.sqlite.pre-v13.bak', 'work.sqlite.pre-v14.bak', 'work.sqlite.pre-v15.bak', 'work.sqlite.pre-v16.bak', 'work.sqlite.pre-v17.bak', 'work.sqlite.pre-v18.bak', 'work.sqlite.pre-v19.bak', 'work.sqlite.pre-v20.bak', 'work.sqlite.pre-v21.bak'])
}))

test('a version 13 store, the one before builds, gains the builds table and then the sheets\' read times, with its rows kept and a backup before each', () => withDir((dir) => {
  seed(dir)
  openWorkStore({ stateDir: dir, migrations: migrationList.slice(0, 12) }).close()
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.bak'))) unlinkSync(join(dir, name))
  const path = workStoreFile(dir)
  assert.equal(userVersion(path), 13)
  const before = dump(path)
  openWorkStore({ stateDir: dir }).close()
  assert.equal(userVersion(path), 22)
  assert.deepEqual(dump(path), before)
  assert.equal(raw(path, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM builds').get()?.n)), 0)
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.bak')), ['work.sqlite.pre-v13.bak', 'work.sqlite.pre-v14.bak', 'work.sqlite.pre-v15.bak', 'work.sqlite.pre-v16.bak', 'work.sqlite.pre-v17.bak', 'work.sqlite.pre-v18.bak', 'work.sqlite.pre-v19.bak', 'work.sqlite.pre-v20.bak', 'work.sqlite.pre-v21.bak'])
}))

test('a version 17 store gains the exports\' own assignees, filled in from the tickets an import still holds and left empty for the rest', () => withDir((dir) => {
  seed(dir)
  const store = openWorkStore({ stateDir: dir, migrations: migrationList.slice(0, 16) })
  store.db.exec(`INSERT INTO tickets (key, assignee, source) VALUES ('ABC-3', 'Alex Example', 'jira-csv'), ('ABC-4', 'Pat Example', 'meeting'), ('ABC-5', NULL, 'jira-csv')`)
  store.db.exec('INSERT INTO csv_tickets (key, import_id) VALUES (\'ABC-3\', 1), (\'ABC-4\', 1), (\'ABC-5\', 1)')
  store.close()
  const path = workStoreFile(dir)
  assert.equal(userVersion(path), 17)
  openWorkStore({ stateDir: dir }).close()
  assert.deepEqual(raw(path, (db) => db.prepare('SELECT key, import_id, assignee FROM csv_tickets ORDER BY key').all().map((row) => Object.values(row))), [['ABC-3', 1, 'Alex Example'], ['ABC-4', 1, null], ['ABC-5', 1, null]])
}))

test('a version 18 store\'s verdicts and evidence are split from its stored batches into what each line\'s source stated and what research found, whichever was written last, with merges replayed when they were made', () => withDir((dir) => {
  openWorkStore({ stateDir: dir, migrations: migrationList.slice(0, 17) }).close()
  const path = workStoreFile(dir)
  raw(path, (db) => {
    const insert = db.prepare('INSERT INTO intake_batches (id, source_kind, source_id, received_at, payload_sha, payload, result) VALUES (?, ?, ?, ?, ?, ?, ?)')
    const addBatch = (id: number, kind: string, hour: string, items: Record<string, unknown>[], numbers: Record<string, number>): void => {
      insert.run(id, kind, `invented-${kind}`, `2026-12-20T${hour}:00.000Z`, `sha-${id}`, JSON.stringify({ items }), JSON.stringify({ numbers }))
    }
    addBatch(1, 'sow', '10:00', [{ key: 'a', evidence: 'sheet a' }, { key: 'b', evidence: 'sheet b' }, { key: 'c', evidence: 'sheet c' }, { key: 'd', evidence: 'sheet d' }, { key: 'd2', evidence: 'copy d' }], { a: 1, b: 2, c: 3, d: 5, d2: 6 })
    addBatch(2, 'research', '11:00', [1, 2, 3].map((number) => ({ key: `research/${number}`, number, verdict: 'Done', evidence: `found ${number}` })), { 'research/1': 1, 'research/2': 2, 'research/3': 3 })
    // the changed sheet: a's cell has new text, b's column is left out, c was renamed c2 with an empty cell, and d is sent again
    addBatch(3, 'sow', '12:00', [{ key: 'a', evidence: 'sheet a, changed' }, { key: 'b' }, { key: 'c2', evidence: null }, { key: 'd', evidence: 'sheet d, changed' }], { a: 1, b: 2, c2: 4, d: 5 })
    // a meeting that names a line of the sheet by its number
    addBatch(4, 'meeting', '13:00', [{ key: 'by-number', number: 7, verdict: 'said so', evidence: 'the meeting' }], { 'by-number': 7 })
    addBatch(5, 'research', '14:00', [], {})
    db.exec('UPDATE intake_batches SET payload = \'not JSON\' WHERE id = 5')
    const line = db.prepare('INSERT INTO register (number, source_kind, ext_key, verdict, evidence, first_batch, last_batch, dismissed_at, merged_into) VALUES (?, \'sow\', ?, ?, ?, 1, ?, ?, ?)')
    const mergedAt = '2026-12-20T12:30:00.000Z'
    // the fault: research's verdict beside the sheet's evidence
    line.run(1, 'a', 'Done', 'sheet a, changed', 3, null, null)
    line.run(2, 'b', 'Done', 'found 2', 3, null, null)
    line.run(3, 'c2', 'Done', 'found 3', 3, null, null)
    line.run(4, 'merged:4:c2', null, null, 3, mergedAt, 3)
    // the merge took the copy's text though the older line's was newer
    line.run(5, 'd2', null, 'copy d', 3, null, null)
    line.run(6, 'merged:6:d2', null, 'copy d', 1, mergedAt, 5)
    line.run(7, 'e', 'said so', 'the meeting', 4, null, null)
    // named only by a batch that cannot be read
    line.run(8, 'f', 'Not started', 'found 8', 5, null, null)
  })
  const before = dump(path)
  openWorkStore({ stateDir: dir }).close()
  assert.equal(userVersion(path), 22)
  assert.deepEqual(dump(path), before)
  assert.deepEqual(raw(path, (db) => db.prepare('SELECT number, stated_verdict, stated_evidence, research_verdict, research_evidence FROM register ORDER BY number').all().map((row) => Object.values(row))), [
    [1, null, 'sheet a, changed', 'Done', 'found 1'],
    [2, null, 'sheet b', 'Done', 'found 2'],
    [3, null, 'sheet c', 'Done', 'found 3'],
    [4, null, null, null, null],
    [5, null, 'copy d', null, null],
    [6, null, 'copy d', null, null],
    [7, 'said so', 'the meeting', null, null],
    [8, null, null, 'Not started', 'found 8'],
  ])
}))

test('a batch stored before version 2, which kept no answer, still gives its lines what their source stated: its items with no number are found by source kind and key, through a merge too', () => withDir((dir) => {
  openWorkStore({ stateDir: dir, migrations: [] }).close()
  const path = workStoreFile(dir)
  raw(path, (db) => {
    const insert = db.prepare('INSERT INTO intake_batches (id, source_kind, source_id, received_at, payload_sha, payload) VALUES (?, ?, ?, ?, ?, ?)')
    insert.run(1, 'sow', 'invented-sow', '2026-12-10T10:00:00.000Z', 'sha-1', JSON.stringify({ items: ['a', 'old', 'copy', 'gone'].map((key) => ({ key, ...key === 'a' ? {} : { number: null }, evidence: `sheet ${key}` })) }))
    // the same key under another source kind is another line
    insert.run(2, 'meeting', 'invented-standup', '2026-12-10T11:00:00.000Z', 'sha-2', JSON.stringify({ items: [{ key: 'a', evidence: 'the meeting' }] }))
    insert.run(3, 'research', 'invented-run', '2026-12-10T12:00:00.000Z', 'sha-3', JSON.stringify({ items: [1, 2].map((number) => ({ key: `research/${number}`, number, verdict: 'Done', evidence: `found ${number}` })) }))
    const line = db.prepare('INSERT INTO register (number, source_kind, ext_key, verdict, evidence, first_batch, last_batch) VALUES (?, ?, ?, ?, ?, ?, ?)')
    line.run(1, 'sow', 'a', 'Done', 'found 1', 1, 3)
    line.run(2, 'sow', 'old', 'Done', 'found 2', 1, 3)
    line.run(3, 'sow', 'copy', null, 'sheet copy', 1, 1)
    line.run(4, 'meeting', 'a', null, 'the meeting', 2, 2)
  })
  openWorkStore({ stateDir: dir, migrations: migrationList.slice(0, 17) }).close()
  // the Inbox then merges line 3 into line 2, which takes its key and its evidence
  raw(path, (db) => db.exec(`UPDATE register SET ext_key = 'merged:3:copy', merged_into = 2, dismissed_at = '2026-12-20T12:30:00.000Z' WHERE number = 3;
    UPDATE register SET ext_key = 'copy', evidence = 'sheet copy' WHERE number = 2;
    INSERT INTO register_keys VALUES ('sow', 'old', 2, '2026-12-20T12:30:00.000Z')`))
  openWorkStore({ stateDir: dir }).close()
  assert.deepEqual(raw(path, (db) => db.prepare('SELECT number, stated_evidence, research_verdict, research_evidence FROM register ORDER BY number').all().map((row) => Object.values(row))), [
    [1, 'sheet a', 'Done', 'found 1'],
    [2, 'sheet copy', 'Done', 'found 2'],
    [3, 'sheet copy', null, null],
    [4, 'the meeting', null, null],
  ])
}))

test('a version 1 batch\'s key names the line that first held it, though that line took another key in one merge and was then merged itself', () => withDir((dir) => {
  openWorkStore({ stateDir: dir, migrations: migrationList.slice(0, 17) }).close()
  const path = workStoreFile(dir)
  raw(path, (db) => {
    const insert = db.prepare('INSERT INTO intake_batches (id, source_kind, source_id, received_at, payload_sha, payload, result) VALUES (?, \'sow\', \'invented-sow\', ?, ?, ?, ?)')
    insert.run(1, '2026-12-10T10:00:00.000Z', 'sha-1', JSON.stringify({ items: [{ key: 'p', evidence: 'sheet p' }, { key: 'm', evidence: 'sheet m' }, { key: 'n', evidence: null }] }), null)
    insert.run(2, '2026-12-20T10:00:00.000Z', 'sha-2', JSON.stringify({ items: [{ key: 'p', evidence: 'sheet p, changed' }] }), JSON.stringify({ numbers: { p: 1 } }))
    // line 3 was merged into line 2, which took the key n, and then line 2 into line 1, which took it in turn; both former keys now name line 1
    const line = db.prepare('INSERT INTO register (number, source_kind, ext_key, evidence, first_batch, last_batch, dismissed_at, merged_into) VALUES (?, \'sow\', ?, ?, 1, ?, ?, ?)')
    line.run(1, 'n', 'sheet m', 2, null, null)
    line.run(2, 'merged:2:n', 'sheet m', 1, '2026-12-20T12:00:00.002Z', 1)
    line.run(3, 'merged:3:n', null, 1, '2026-12-20T11:00:00.002Z', 2)
    db.exec('INSERT INTO register_keys VALUES (\'sow\', \'m\', 1, \'2026-12-20T11:00:00.001Z\'), (\'sow\', \'p\', 1, \'2026-12-20T12:00:00.001Z\')')
  })
  openWorkStore({ stateDir: dir }).close()
  assert.deepEqual(raw(path, (db) => db.prepare('SELECT number, stated_evidence FROM register ORDER BY number').all().map((row) => Object.values(row))), [[1, 'sheet m'], [2, 'sheet m'], [3, null]])
}))

test('first merges of one time under one line are told apart by the batch that named their keys, and merges into one line of one time are replayed in the order they were made', () => withDir((dir) => {
  openWorkStore({ stateDir: dir, migrations: migrationList.slice(0, 17) }).close()
  const path = workStoreFile(dir)
  raw(path, (db) => {
    db.prepare('INSERT INTO intake_batches (id, source_kind, source_id, received_at, payload_sha, payload) VALUES (1, \'sow\', \'invented-sow\', \'2026-12-10T10:00:00.000Z\', \'sha-1\', ?)')
      .run(JSON.stringify({ items: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((key) => ({ key, evidence: key === 'c' || key === 'd' ? null : `sheet ${key}` })) }))
    const line = db.prepare('INSERT INTO register (number, source_kind, ext_key, evidence, first_batch, last_batch, dismissed_at, merged_into) VALUES (?, \'sow\', ?, ?, 1, 1, ?, ?)')
    const key = db.prepare('INSERT INTO register_keys VALUES (\'sow\', ?, ?, ?)')
    const time = '2026-12-20T12:00:00.000Z'
    // all at one time: 4 into 2, 3 into 1, and 2 into 1; and into 5, 6 and then 7
    line.run(1, 'd', 'sheet b', null, null)
    line.run(2, 'merged:2:d', 'sheet b', time, 1)
    line.run(3, 'merged:3:c', null, time, 1)
    line.run(4, 'merged:4:d', null, time, 2)
    line.run(5, 'g', 'sheet g', null, null)
    line.run(6, 'merged:6:f', 'sheet f', time, 5)
    line.run(7, 'merged:7:g', 'sheet g', time, 5)
    for (const [former, number] of [['b', 1], ['a', 1], ['c', 1], ['e', 5], ['f', 5]] as const) key.run(former, number, time)
  })
  openWorkStore({ stateDir: dir }).close()
  assert.deepEqual(raw(path, (db) => db.prepare('SELECT stated_evidence FROM register ORDER BY number').all().map((row) => row.stated_evidence)), ['sheet b', 'sheet b', null, null, 'sheet g', 'sheet f', 'sheet g'])
}))

test('what only a batch that cannot be read said is kept from the register, field by field, though a later batch that can be read names the line', () => withDir((dir) => {
  openWorkStore({ stateDir: dir, migrations: migrationList.slice(0, 17) }).close()
  const path = workStoreFile(dir)
  raw(path, (db) => {
    const insert = db.prepare('INSERT INTO intake_batches (id, source_kind, source_id, received_at, payload_sha, payload, result) VALUES (?, ?, ?, ?, ?, ?, ?)')
    const addBatch = (id: number, kind: string, items: Record<string, unknown>[] | null, numbers: Record<string, number>): void => {
      insert.run(id, kind, `invented-${kind}`, `2026-12-20T1${id}:00:00.000Z`, `sha-${id}`, items === null ? 'not JSON' : JSON.stringify({ items }), JSON.stringify({ numbers }))
    }
    addBatch(1, 'sow', null, { a: 1, b: 2, c: 3, d: 4, e: 5 })
    addBatch(2, 'research', [{ key: 'research/4', number: 4, verdict: 'Not started', evidence: 'found first' }, { key: 'research/5', number: 5, verdict: 'Not started', evidence: 'found first' }], { 'research/4': 4, 'research/5': 5 })
    addBatch(3, 'research', null, { 'research/2': 2, 'research/3': 3, 'research/4': 4, 'research/5': 5 })
    // an ordinary update that gives neither field, but for c's and e's evidence
    addBatch(4, 'sow', [{ key: 'a' }, { key: 'b' }, { key: 'c', evidence: 'sheet c' }, { key: 'd' }, { key: 'e', evidence: 'sheet e' }], { a: 1, b: 2, c: 3, d: 4, e: 5 })
    const line = db.prepare('INSERT INTO register (number, source_kind, ext_key, verdict, evidence, first_batch, last_batch) VALUES (?, \'sow\', ?, ?, ?, 1, 4)')
    line.run(1, 'a', null, 'sheet a')
    line.run(2, 'b', 'Done', 'found b')
    line.run(3, 'c', 'Done', 'sheet c')
    line.run(4, 'd', 'Done', 'found again')
    line.run(5, 'e', 'Done', 'sheet e')
  })
  openWorkStore({ stateDir: dir }).close()
  assert.deepEqual(raw(path, (db) => db.prepare('SELECT number, stated_verdict, stated_evidence, research_verdict, research_evidence FROM register ORDER BY number').all().map((row) => Object.values(row))), [
    [1, null, 'sheet a', null, null],
    [2, null, null, 'Done', 'found b'],
    // the run's evidence is lost, and the sheet's is not taken for it
    [3, null, 'sheet c', 'Done', null],
    [4, null, null, 'Done', 'found again'],
    // nor is an earlier run's
    [5, null, 'sheet e', 'Done', null],
  ])
}))

test('a research run that cannot be read replaces an earlier run\'s finding even when both gave the same verdict, and a later run or a merged copy\'s finding still stands', () => withDir((dir) => {
  openWorkStore({ stateDir: dir, migrations: migrationList.slice(0, 17) }).close()
  const path = workStoreFile(dir)
  raw(path, (db) => {
    const insert = db.prepare('INSERT INTO intake_batches (id, source_kind, source_id, received_at, payload_sha, payload, result) VALUES (?, ?, ?, ?, ?, ?, ?)')
    const addBatch = (id: number, kind: string, items: Record<string, unknown>[] | null, numbers: Record<string, number> | null): void => {
      insert.run(id, kind, `invented-${kind}`, `2026-12-20T1${id}:00:00.000Z`, `sha-${id}`, items === null ? 'not JSON' : JSON.stringify({ items }), numbers === null ? null : JSON.stringify({ numbers }))
    }
    const run = (found: string, numbers: number[]): [Record<string, unknown>[], Record<string, number>] => [numbers.map((number) => ({ key: `research/${number}`, number, verdict: 'Done', evidence: `${found} ${number}` })), Object.fromEntries(numbers.map((number) => [`research/${number}`, number]))]
    const all = { a: 1, b: 2, c: 3, d: 4, e: 5 }
    addBatch(1, 'sow', Object.keys(all).map((key) => ({ key })), all)
    addBatch(2, 'research', ...run('first', [1, 2, 3, 4, 5]))
    // the second run found the same verdict for lines 1, 3, and 4, and its batch cannot be read
    addBatch(3, 'research', null, run('second', [1, 3, 4])[1])
    addBatch(4, 'research', ...run('third', [3]))
    // line 5 is merged into line 4 here, and hands it the first run's finding
    addBatch(5, 'sow', Object.keys(all).map((key) => ({ key, evidence: `sheet ${key}` })), { ...all, e: 4 })
    const line = db.prepare('INSERT INTO register (number, source_kind, ext_key, verdict, evidence, first_batch, last_batch, dismissed_at, merged_into) VALUES (?, \'sow\', ?, \'Done\', ?, 1, ?, ?, ?)')
    line.run(1, 'a', 'sheet a', 5, null, null)
    line.run(2, 'b', 'sheet b', 5, null, null)
    line.run(3, 'c', 'sheet c', 5, null, null)
    line.run(4, 'e', 'sheet e', 5, null, null)
    line.run(5, 'merged:5:e', 'first 5', 2, '2026-12-20T14:30:00.000Z', 4)
    db.exec('INSERT INTO register_keys VALUES (\'sow\', \'d\', 4, \'2026-12-20T14:30:00.000Z\')')
  })
  const found = (): unknown[] => raw(path, (db) => db.prepare('SELECT number, research_verdict, research_evidence FROM register ORDER BY number').all().map((row) => Object.values(row)))
  const kept = readFileSync(path)
  openWorkStore({ stateDir: dir }).close()
  assert.deepEqual(found(), [[1, 'Done', null], [2, 'Done', 'first 2'], [3, 'Done', 'third 3'], [4, 'Done', 'first 5'], [5, 'Done', 'first 5']])
  // with its answer gone too, the second run may have named line 2 as well
  writeFileSync(path, kept)
  raw(path, (db) => db.exec('UPDATE intake_batches SET result = NULL WHERE id = 3'))
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.bak'))) unlinkSync(join(dir, name))
  openWorkStore({ stateDir: dir }).close()
  assert.deepEqual(found(), [[1, 'Done', null], [2, 'Done', null], [3, 'Done', 'third 3'], [4, 'Done', 'first 5'], [5, 'Done', 'first 5']])
}))

test('whatever merges the Inbox made, several in one millisecond too, the split of a version 18 store ends with what a store that kept the two apart all along holds, and with a batch that cannot be read nothing the register held is lost and no verdict gets another run\'s evidence', async () => {
  // a fixed sequence, so a failure repeats
  let state = 1275
  const upTo = (count: number): number => {
    state = (state * 48271) % 2147483647
    return state % count
  }
  for (let round = 0; round < 40; round++) {
    await withDir((dir) => {
      let now = Date.parse(at)
      const moving = { now: () => now }
      const store = openWorkStore({ stateDir: dir })
      const intake = openIntake({ db: store.db, clock: moving, timeZone: 'UTC' })
      const triage = createTriage({ db: store.db, intake, work: () => null, clock: moving, log: () => {} })
      let keys = 0
      let sent = 0
      // the one verdict and the one evidence column, as version 18 wrote them
      const held = new Map<number, { verdict: unknown, evidence: unknown }>()
      const send = (kind: string, items: Record<string, unknown>[]): void => {
        now += 1
        sent += 1
        const { numbers } = intake.importBatch({ schema: 'pit-view/intake@1', source: { kind, id: `invented-${kind}-${sent}` }, items }, 'tester')
        for (const item of items) held.set(numbers[String(item.key)]!, { ...held.get(numbers[String(item.key)]!) ?? { verdict: null, evidence: null }, ...'verdict' in item ? { verdict: item.verdict } : {}, ...'evidence' in item ? { evidence: item.evidence } : {} })
      }
      const itemOf = (key: string): Record<string, unknown> => ({ key, ...[{ evidence: `${key} in ${sent}` }, { evidence: `${key} in ${sent}` }, { evidence: null }, {}][upTo(4)] })
      const added = (count: number): Record<string, unknown>[] => Array.from({ length: count }, () => itemOf(`k${keys++}`))
      // two batches as version 1 stored them, their answers taken away below, then merges, a batch, and a research run by turns
      send('meeting', added(4))
      send('meeting', [itemOf('k1'), ...added(4)])
      for (let turn = 0; turn < 3; turn++) {
        now += 1
        for (let count = upTo(5); count > 0; count--) {
          const open = intake.register({}).lines.filter((line) => line.mergedInto === null).map((line) => line.number)
          if (open.length < 2) break
          const [copy] = open.splice(upTo(open.length), 1)
          const into = open[upTo(open.length)]!
          triage.merge(copy!, { into }, 'viewer')
          held.set(into, { verdict: held.get(copy!)!.verdict ?? held.get(into)!.verdict, evidence: held.get(copy!)!.evidence ?? held.get(into)!.evidence })
        }
        send('meeting', [...added(upTo(3)), itemOf(`k${upTo(4)}`), itemOf(`k${4 + upTo(4)}`)])
        const number = 1 + upTo(8)
        send('research', [{ key: `research/${number}`, number, verdict: 'Done', evidence: `found in ${sent}` }])
      }
      const pairs = 'SELECT number, stated_verdict, stated_evidence, research_verdict, research_evidence FROM register ORDER BY number'
      const apart = store.db.prepare(pairs).all()
      store.db.exec('UPDATE intake_batches SET result = NULL WHERE id <= 2')
      const tables = ['intake_batches', 'register', 'register_keys'].map((table) => ({ table, rows: store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() }))
      store.close()

      const split = (name: string, unreadable: number | null, answer = true): Record<string, unknown>[] => {
        const old = join(dir, name)
        const before = openWorkStore({ stateDir: old, migrations: migrationList.slice(0, 17) })
        for (const { table, rows } of tables) {
          const columns = before.db.prepare(`PRAGMA table_info(${table})`).all().map((column) => String(column.name))
          const insert = before.db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
          for (const row of rows) insert.run(...columns.map((column) => row[column]!))
        }
        for (const [number, { verdict, evidence }] of held) before.db.prepare('UPDATE register SET verdict = ?, evidence = ? WHERE number = ?').run(verdict as string | null, evidence as string | null, number)
        if (unreadable !== null) before.db.prepare('UPDATE intake_batches SET payload = \'not JSON\' WHERE id = ?').run(unreadable)
        if (!answer) before.db.prepare('UPDATE intake_batches SET result = NULL WHERE id = ?').run(unreadable)
        before.close()
        openWorkStore({ stateDir: old }).close()
        return raw(workStoreFile(old), (db) => db.prepare(pairs).all())
      }
      assert.deepEqual(split('readable', null), apart, `round ${round}`)
      const lost = 1 + upTo(sent)
      for (const [index, row] of split('unreadable', lost, upTo(2) === 0).entries()) {
        const was = held.get(Number(row.number))!
        const truth = apart[index]!
        // a merge hands on the copy's finding whole, so the one column can hold what neither pair does any more
        for (const field of ['verdict', 'evidence'] as const) assert.ok(was[field] === null || ![truth[`stated_${field}`], truth[`research_${field}`]].includes(was[field] as string) || [row[`stated_${field}`], row[`research_${field}`]].includes(was[field] as string), `round ${round}, batch ${lost}, line ${row.number}: ${field} ${was[field]}`)
        assert.ok(row.research_evidence === null || row.research_evidence === truth.research_evidence, `round ${round}, batch ${lost}, line ${row.number}: ${row.research_evidence}`)
      }
    })
  }
})

test('the planned unique constraints refuse a second row', () => withDir((dir) => {
  seed(dir)
  const store = openWorkStore({ stateDir: dir })
  const refused = (sql: string): void => assert.throws(() => store.db.exec(sql), /UNIQUE|NOT NULL/, sql)
  refused('INSERT INTO links (dispatch_id, kind, ref) VALUES (11, \'pr\', \'7\')')
  refused('INSERT INTO attention (repo, pr_number, kind, head_sha) VALUES (\'octo-example/orbit\', 7, \'ci\', \'abc123\')')
  refused('INSERT INTO attention (repo, pr_number, kind, head_sha, source_ref) VALUES (\'octo-example/orbit\', 7, \'ci\', \'abc123\', NULL)')
  refused('INSERT INTO intake_batches (source_kind, source_id, payload_sha) VALUES (\'meeting\', \'standup-1\', \'aaaa\')')
  refused('INSERT INTO register (source_kind, ext_key) VALUES (\'meeting\', \'k1\')')
  refused('INSERT INTO sessions (key) VALUES (\'claude:aaaa\')')
  refused('INSERT INTO tickets (key) VALUES (\'ABC-1\')')
  store.close()
}))

test('a register number is never reused', () => withDir((dir) => {
  seed(dir)
  const store = openWorkStore({ stateDir: dir })
  store.db.exec('DELETE FROM register WHERE number = 42')
  store.db.exec('INSERT INTO register (source_kind, ext_key) VALUES (\'meeting\', \'k3\')')
  assert.equal(store.db.prepare('SELECT number FROM register WHERE ext_key = \'k3\'').get()?.number, 43)
  store.close()
}))

test('the folder is created 0700 and the file and its sidecars 0600, whatever the umask', () => withDir((dir) => {
  const previous = process.umask(0)
  try {
    const folder = join(dir, 'state', 'pit-view')
    const store = openWorkStore({ stateDir: folder })
    store.db.exec(invented[0]!)
    assert.equal(mode(folder), 0o700)
    assert.equal(mode(store.path), 0o600)
    assert.equal(mode(`${store.path}-wal`), 0o600)
    assert.equal(mode(`${store.path}-shm`), 0o600)
    store.close()
  } finally {
    process.umask(previous)
  }
}))

test('the store uses WAL with full sync, and close leaves no data in the WAL even with another reader open', () => withDir((dir) => {
  const store = openWorkStore({ stateDir: dir })
  assert.equal(store.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
  assert.equal(store.db.prepare('PRAGMA synchronous').get()?.synchronous, 2)
  const reader = new DatabaseSync(store.path)
  reader.prepare('SELECT count(*) FROM register').get()
  store.db.exec(invented[0]!)
  assert.ok(statSync(`${store.path}-wal`).size > 0)
  store.close()
  assert.equal(statSync(`${store.path}-wal`).size, 0)
  reader.close()
  assert.equal(existsSync(`${store.path}-wal`), false)
}))

test('opening and closing a current store does not change its bytes', () => withDir((dir) => {
  seedCurrent(dir)
  const before = hash(workStoreFile(dir))
  for (let index = 0; index < 2; index++) {
    openWorkStore({ stateDir: dir }).close()
    assert.equal(hash(workStoreFile(dir)), before)
    assert.deepEqual(readdirSync(dir), ['work.sqlite'])
  }
}))

test('the work store sits beside the cache in the instance state folder', () => withDir((home) => {
  const store = openWorkStore({ stateDir: stateDir(home, 'dev') })
  assert.equal(dirname(store.path), dirname(cacheFile(home, 'dev')))
  assert.equal(store.path, join(home, '.local', 'state', 'pit-view-dev', 'work.sqlite'))
  store.close()
}))

test('a cache schema bump, a cache rebuild, and a removed cache leave the work store byte-identical', () => withDir((dir) => {
  seed(dir)
  const cachePath = join(dir, 'cache.sqlite')
  openCache({ path: cachePath, clock }).close()
  const before = workFiles(dir)
  assert.equal(before.length, 1)
  const reopenAs = (version: number): void => {
    raw(cachePath, (db) => db.prepare('UPDATE meta SET value = ? WHERE key = \'schemaVersion\'').run(String(version)))
    const cache = openCache({ path: cachePath, clock })
    assert.equal(cache.db.prepare('SELECT value FROM meta WHERE key = \'schemaVersion\'').get()?.value, String(cacheSchemaVersion))
    cache.close()
    assert.deepEqual(workFiles(dir), before)
  }
  reopenAs(cacheSchemaVersion - 1)
  reopenAs(1)
  writeFileSync(cachePath, '')
  openCache({ path: cachePath, clock }).close()
  assert.deepEqual(workFiles(dir), before)
}))

test('a cache rebuild while the work store is open leaves its file and WAL alone', () => withDir((dir) => {
  const store = openWorkStore({ stateDir: dir })
  store.db.exec(invented[0]!)
  const cachePath = join(dir, 'cache.sqlite')
  openCache({ path: cachePath, clock }).close()
  const before = [hash(store.path), hash(`${store.path}-wal`)]
  raw(cachePath, (db) => db.exec('UPDATE meta SET value = \'1\' WHERE key = \'schemaVersion\''))
  openCache({ path: cachePath, clock }).close()
  assert.deepEqual([hash(store.path), hash(`${store.path}-wal`)], before)
  store.close()
}))

test('a migration keeps every row, moves the version, and writes a 0600 backup first', () => withDir((dir) => {
  seedV1(dir)
  const path = workStoreFile(dir)
  const before = dump(path)
  for (const table of Object.keys(tableColumns)) assert.equal(before[table]!.length, 2, table)
  const backup = `${path}.pre-v1.bak`
  let backupSeen: Record<string, unknown[]> | null = null
  const previous = process.umask(0)
  try {
    openWorkStore({ stateDir: dir, migrations: [{ from: 1, to: 2, run: (db) => {
      backupSeen = dump(backup)
      db.exec('ALTER TABLE register ADD COLUMN invented_extra TEXT')
      db.exec('UPDATE register SET invented_extra = \'filled\'')
    } }] }).close()
  } finally {
    process.umask(previous)
  }
  assert.deepEqual(backupSeen, before)
  assert.deepEqual(dump(backup), before)
  assert.equal(userVersion(backup), 1)
  assert.equal(mode(backup), 0o600)
  assert.deepEqual(dump(path), before)
  assert.equal(userVersion(path), 2)
  assert.equal(raw(path, (db) => db.prepare('SELECT invented_extra FROM register WHERE number = 41').get()?.invented_extra), 'filled')
}))

test('additive SQL migrations run in order, each after its own backup', () => withDir((dir) => {
  seedV1(dir)
  const path = workStoreFile(dir)
  const before = dump(path)
  openWorkStore({ stateDir: dir, migrations: [addColumn, { from: 2, to: 3, sql: 'ALTER TABLE today ADD COLUMN invented_more TEXT' }] }).close()
  assert.equal(userVersion(path), 3)
  assert.deepEqual(dump(path), before)
  assert.equal(userVersion(`${path}.pre-v1.bak`), 1)
  assert.equal(userVersion(`${path}.pre-v2.bak`), 2)
}))

test('a new file under later code gets every migration and no backup', () => withDir((dir) => {
  openWorkStore({ stateDir: dir, migrations: [addColumn] }).close()
  assert.equal(userVersion(workStoreFile(dir)), 2)
  assert.deepEqual(readdirSync(dir), ['work.sqlite'])
}))

test('a failed migration rolls back, and a retry never overwrites the earlier backup', () => withDir((dir) => {
  seedV1(dir)
  const path = workStoreFile(dir)
  const before = dump(path)
  const failing: Migration = { from: 1, to: 2, run: (db) => {
    db.exec('ALTER TABLE register ADD COLUMN invented_extra TEXT')
    throw new Error('invented failure')
  } }
  assert.throws(() => openWorkStore({ stateDir: dir, migrations: [failing] }), /invented failure/)
  assert.equal(userVersion(path), 1)
  assert.deepEqual(dump(path), before)
  assert.ok(!raw(path, (db) => db.prepare('PRAGMA table_info(register)').all().some((column) => column.name === 'invented_extra')))
  const first = hash(`${path}.pre-v1.bak`)
  assert.throws(() => openWorkStore({ stateDir: dir, migrations: [failing] }), /invented failure/)
  openWorkStore({ stateDir: dir, migrations: [addColumn] }).close()
  assert.equal(hash(`${path}.pre-v1.bak`), first)
  assert.deepEqual(dump(`${path}.pre-v1-2.bak`), before)
  assert.deepEqual(dump(`${path}.pre-v1-3.bak`), before)
}))

test('a migration does not start when its backup cannot be written', () => withDir((dir) => {
  seedV1(dir)
  const path = workStoreFile(dir)
  let ran = false
  assert.throws(() => openWorkStore({
    stateDir: dir,
    migrations: [{ from: 1, to: 2, run: () => { ran = true } }],
    copyDatabase: () => { throw new Error('invented full disk') },
  }), /invented full disk/)
  assert.equal(ran, false)
  assert.equal(userVersion(path), 1)
  assert.deepEqual(readdirSync(dir), ['work.sqlite'])
}))

test('SQL that could drop, rewrite, or delete is refused before anything is touched', () => withDir((dir) => {
  seedV1(dir)
  const before = workFiles(dir)
  for (const sql of [
    'DROP TABLE register',
    'ALTER TABLE register DROP COLUMN due',
    'DELETE FROM register',
    'ALTER TABLE register RENAME TO old_register',
    'UPDATE register SET text = NULL',
    'CREATE TABLE invented_new (id INTEGER); DROP INDEX invented_index',
    '-- invented comment\nDELETE FROM today',
  ]) {
    assert.throws(() => openWorkStore({ stateDir: dir, migrations: [{ from: 1, to: 2, sql }] }), WorkStoreError, sql)
    assert.deepEqual(workFiles(dir), before, sql)
  }
}))

test('a migration function that loses or changes anything is rolled back', () => withDir((dir) => {
  seedV1(dir)
  const path = workStoreFile(dir)
  const before = dump(path)
  const rewrite = 'CREATE TABLE copy AS SELECT * FROM register; DROP TABLE register; ALTER TABLE copy RENAME TO register'
  for (const sql of [
    'DELETE FROM today WHERE rank = 2',
    'UPDATE register SET text = \'changed\' WHERE number = 41',
    'INSERT INTO today VALUES (2, 1, 41, \'added\')',
    'DROP TABLE tickets',
    'ALTER TABLE register DROP COLUMN verdict',
    // every row survives these, but the register loses AUTOINCREMENT and its unique constraint
    rewrite,
  ]) {
    assert.throws(() => openWorkStore({ stateDir: dir, migrations: [{ from: 1, to: 2, run: (db) => db.exec(sql) }] }), WorkStoreError, sql)
    assert.equal(userVersion(path), 1, sql)
    assert.deepEqual(dump(path), before, sql)
  }
}))

test('migrations that do not step one version at a time are refused', () => withDir((dir) => {
  seedV1(dir)
  assert.throws(() => openWorkStore({ stateDir: dir, migrations: [{ from: 1, to: 3, sql: 'CREATE TABLE invented_new (id INTEGER)' }] }), WorkStoreError)
  assert.deepEqual(readdirSync(dir), ['work.sqlite'])
}))

test('a store from a later version is refused, naming both versions, and left as it is', () => withDir((dir) => {
  seed(dir)
  const path = workStoreFile(dir)
  raw(path, (db) => db.exec(`PRAGMA user_version = ${schemaVersion + 1}`))
  const before = workFiles(dir)
  assert.throws(() => openWorkStore({ stateDir: dir }), (error: Error) => error instanceof WorkStoreError && new RegExp(`version ${schemaVersion + 1}\\b`).test(error.message) && new RegExp(`version ${schemaVersion}\\b`).test(error.message))
  assert.deepEqual(workFiles(dir), before)
}))

test('a file that is not a SQLite database is refused and never overwritten', () => withDir((dir) => {
  const path = workStoreFile(dir)
  for (const content of ['x', 'invented text, not a database\n'.repeat(200)]) {
    writeFileSync(path, content)
    assert.throws(() => openWorkStore({ stateDir: dir }), WorkStoreError)
    assert.equal(readFileSync(path, 'utf8'), content)
    assert.deepEqual(readdirSync(dir), ['work.sqlite'])
  }
}))

test('another database with tables and no version, such as a cache, is refused and left as it is', () => withDir((dir) => {
  const path = workStoreFile(dir)
  openCache({ path, clock }).close()
  const before = workFiles(dir)
  assert.throws(() => openWorkStore({ stateDir: dir }), WorkStoreError)
  assert.deepEqual(workFiles(dir), before)
}))

// the version 8 shapes a store can be found in: master's, with the Jira reader's table, and the two that builds of the Inbox made before it reached master
const version8Shapes: Record<string, string> = {
  'the Jira reader': 'CREATE TABLE jira_reader (id INTEGER PRIMARY KEY, site TEXT NOT NULL, account_id TEXT, display_name TEXT, email TEXT, read_at TEXT NOT NULL, complete INTEGER NOT NULL, count INTEGER NOT NULL)',
  'an Inbox build with merged_into': 'ALTER TABLE register ADD COLUMN merged_into INTEGER',
  'an Inbox build with merged_into and register_keys': 'ALTER TABLE register ADD COLUMN merged_into INTEGER; CREATE TABLE register_keys (source_kind TEXT NOT NULL, ext_key TEXT NOT NULL, number INTEGER NOT NULL, created_at TEXT, PRIMARY KEY (source_kind, ext_key)); CREATE INDEX register_keys_number ON register_keys (number)',
}

for (const [name, sql] of Object.entries(version8Shapes)) {
  test(`a version 8 store made by ${name} moves to the current version with every planned table and column, keeps its rows, and opens the intake`, () => withDir((dir) => {
    seed(dir)
    openWorkStore({ stateDir: dir, migrations: migrationList.slice(0, 6) }).close()
    const path = workStoreFile(dir)
    raw(path, (db) => {
      db.exec(`${sql}; PRAGMA user_version = 8`)
      db.exec('INSERT INTO register (source_kind, ext_key, text, first_batch, last_batch) VALUES (\'meeting\', \'invented-a\', \'Invented line\', 1, 1)')
      const tables = new Set(db.prepare('SELECT name FROM sqlite_master WHERE type = \'table\'').all().map((row) => String(row.name)))
      if (tables.has('jira_reader')) db.exec(`INSERT INTO jira_reader VALUES (1, 'https://invented.example', 'acct', 'Invented Person', NULL, '${at}', 1, 2)`)
      if (tables.has('register_keys')) db.exec(`INSERT INTO register_keys VALUES ('meeting', 'invented-old', 1, '${at}')`)
      if (sql.includes('merged_into')) db.exec('UPDATE register SET merged_into = 1')
    })
    const before = raw(path, (db) => JSON.stringify(['register', 'jira_reader', 'register_keys'].map((table) => db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(table) === undefined ? [] : db.prepare(`SELECT * FROM ${table}`).all())))
    const store = openWorkStore({ stateDir: dir })
    assert.equal(store.db.prepare('PRAGMA user_version').get()?.user_version, schemaVersion)
    const names = store.db.prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\' ORDER BY name').all().map((row) => String(row.name))
    assert.deepEqual(names, Object.keys(currentColumns).sort())
    for (const [table, columns] of Object.entries(currentColumns)) assert.deepEqual(store.db.prepare(`PRAGMA table_info(${table})`).all().map((column) => String(column.name)), columns, table)
    assert.ok(store.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'index\' AND name = \'register_keys_number\'').get())
    const after = JSON.parse(JSON.stringify(['register', 'jira_reader', 'register_keys'].map((table) => store.db.prepare(`SELECT * FROM ${table}`).all()))) as Record<string, unknown>[][]
    // rows that were there read the same, with merged_into empty where the column is new, and the verdict and evidence they had, which no batch's payload explains, as what their source states
    const expected = (JSON.parse(before) as Record<string, unknown>[][]).map((rows, index) => index === 0 ? rows.map((row) => ({ ...row, merged_into: row.merged_into ?? null, stated_verdict: row.verdict, stated_evidence: row.evidence, research_verdict: null, research_evidence: null })) : rows)
    assert.deepEqual(after, expected)
    openIntake({ db: store.db, clock, timeZone: 'America/New_York' })
    store.close()
    assert.equal(userVersion(`${path}.pre-v8.bak`), 8)
  }))
}
