// src/workstore.ts
import { closeSync, fsyncSync, mkdirSync, openSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// a change from one version of the work store to the next: SQL that only adds (tables, indexes, and columns), or a function, which may also fill in what it added. Either way the migration is rolled back unless everything that was there before it still is, unchanged
export type Migration = { from: number, to: number } & ({ sql: string, run?: never } | { run: (db: DatabaseSync) => void, sql?: never })

export type WorkStore = { db: DatabaseSync, path: string, close: () => void }

export type WorkStoreOptions = {
  stateDir: string
  migrations?: readonly Migration[]
  // writes a consistent copy of the open database into the empty file at path
  copyDatabase?: (db: DatabaseSync, path: string) => void
}

export class WorkStoreError extends Error {}

// the Inbox's objects and the Jira reader's table, each added only where it is missing, so every version 8 store ends up with the same shape
const inboxShape = (db: DatabaseSync): void => {
  const registerColumns = db.prepare('SELECT name FROM pragma_table_info(\'register\')').all().map((row) => String(row.name))
  if (!registerColumns.includes('merged_into')) db.exec('ALTER TABLE register ADD COLUMN merged_into INTEGER')
  db.exec('CREATE TABLE IF NOT EXISTS register_keys (source_kind TEXT NOT NULL, ext_key TEXT NOT NULL, number INTEGER NOT NULL, created_at TEXT, PRIMARY KEY (source_kind, ext_key))')
  db.exec('CREATE INDEX IF NOT EXISTS register_keys_number ON register_keys (number)')
  db.exec('CREATE TABLE IF NOT EXISTS jira_reader (id INTEGER PRIMARY KEY, site TEXT NOT NULL, account_id TEXT, display_name TEXT, email TEXT, read_at TEXT NOT NULL, complete INTEGER NOT NULL, count INTEGER NOT NULL)')
}

type Finding = { verdict: string | null, evidence: string | null }

// the register's two pairs of verdict and evidence, what its source states and what research found, filled in from the stored batches: each is replayed in order onto the lines it named, a research batch onto the research pair, which it replaces whole, and any other onto the stated pair, field by field. A merge is replayed at the time it was made, since the older line took what the copy then held. A batch stored before version 2 kept no answer, so its items with no number are found by their source kind and key. A line no readable batch named has only what the register holds, which goes to the pair its last batch writes
const splitEvidence = (db: DatabaseSync): void => {
  for (const column of ['stated_verdict', 'stated_evidence', 'research_verdict', 'research_evidence']) db.exec(`ALTER TABLE register ADD COLUMN ${column} TEXT`)
  const empty = (): Finding => ({ verdict: null, evidence: null })
  const textOf = (value: unknown): string | null => typeof value === 'string' ? value : null
  const rows = db.prepare('SELECT number, source_kind, ext_key, verdict, evidence, last_batch, dismissed_at, merged_into FROM register ORDER BY number').all()
  const lines = new Map(rows.map((row) => [Number(row.number), { stated: empty(), research: empty(), named: false }]))
  const merges = rows.filter((row) => row.merged_into !== null).map((row) => ({ copy: Number(row.number), kind: String(row.source_kind), key: String(row.ext_key), into: Number(row.merged_into), at: String(row.dismissed_at ?? '') })).sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : b.copy - a.copy)
  // the line that first held each key, which is the one a batch from before version 2 named, since every merge came later. A merge made its copy's key merged:<its number>:<key>, so the earliest merge of a key names its first holder; the key the older line gave up went into register_keys as the merge was made, and later merges moved only the number there, so that key's first holder is the older line of the merge that wrote it, not the line it now names
  const firstHolder = new Map<string, number>()
  const hold = (kind: unknown, key: unknown, number: number): void => {
    firstHolder.set(JSON.stringify([kind, key]), number)
  }
  for (const row of rows) hold(row.source_kind, row.ext_key, Number(row.number))
  const unmatched = [...merges]
  for (const former of db.prepare('SELECT source_kind, ext_key, number, created_at FROM register_keys ORDER BY created_at, rowid').all()) {
    const index = unmatched.findIndex((merge) => merge.kind === former.source_kind && merge.at >= String(former.created_at))
    hold(former.source_kind, former.ext_key, index === -1 ? Number(former.number) : unmatched.splice(index, 1)[0]!.into)
  }
  for (const { copy, kind, key } of [...merges].reverse()) hold(kind, key.replace(`merged:${copy}:`, ''), copy)
  const mergeUntil = (at: string | null): void => {
    while (merges.length > 0 && (at === null || merges[0]!.at < at)) {
      const { copy, into } = merges.shift()!
      const from = lines.get(copy)
      const to = lines.get(into)
      if (from === undefined || to === undefined) continue
      to.stated = { verdict: from.stated.verdict ?? to.stated.verdict, evidence: from.stated.evidence ?? to.stated.evidence }
      if (from.research.verdict !== null || from.research.evidence !== null) to.research = { ...from.research }
      to.named ||= from.named
    }
  }
  const kinds = new Map<number, string>()
  for (const batch of db.prepare('SELECT id, source_kind, received_at, payload, result FROM intake_batches ORDER BY id').iterate()) {
    kinds.set(Number(batch.id), String(batch.source_kind))
    if (batch.received_at !== null) mergeUntil(String(batch.received_at))
    let items: unknown
    let numbers: Record<string, unknown>
    try {
      items = (JSON.parse(String(batch.payload)) as { items?: unknown } | null)?.items
      numbers = (JSON.parse(String(batch.result ?? '{}')) as { numbers?: Record<string, unknown> } | null)?.numbers ?? {}
    } catch {
      continue
    }
    if (!Array.isArray(items)) continue
    for (const item of items as (Record<string, unknown> | null)[]) {
      if (typeof item !== 'object' || item === null) continue
      const key = String(item.key)
      const line = lines.get(Number(Object.hasOwn(numbers, key) ? numbers[key] : item.number ?? firstHolder.get(JSON.stringify([batch.source_kind, key]))))
      if (line === undefined) continue
      line.named = true
      if (batch.source_kind !== 'research') {
        if ('verdict' in item) line.stated.verdict = textOf(item.verdict)
        if ('evidence' in item) line.stated.evidence = textOf(item.evidence)
      } else if ('verdict' in item || 'evidence' in item) line.research = { verdict: textOf(item.verdict), evidence: textOf(item.evidence) }
    }
  }
  mergeUntil(null)
  const fill = db.prepare('UPDATE register SET stated_verdict = ?, stated_evidence = ?, research_verdict = ?, research_evidence = ? WHERE number = ?')
  for (const row of rows) {
    const line = lines.get(Number(row.number))!
    if (!line.named) line[kinds.get(Number(row.last_batch)) === 'research' ? 'research' : 'stated'] = { verdict: textOf(row.verdict), evidence: textOf(row.evidence) }
    fill.run(line.stated.verdict, line.stated.evidence, line.research.verdict, line.research.evidence, Number(row.number))
  }
}

// add one entry per version, in order; never edit or remove one that has shipped
export const migrationList: readonly Migration[] = [
  // version 2: intake (section 16 of DESIGN.md): a line's optional group, acceptance text, weeks, ticket keys and PR numbers, and why and by whom it was dismissed; a batch's stored answer, so a repeat answers the same numbers; and the ranking read by batch
  { from: 1, to: 2, sql: 'ALTER TABLE register ADD COLUMN group_name TEXT; ALTER TABLE register ADD COLUMN detail TEXT; ALTER TABLE register ADD COLUMN weeks TEXT; ALTER TABLE register ADD COLUMN tickets TEXT; ALTER TABLE register ADD COLUMN prs TEXT; ALTER TABLE register ADD COLUMN dismissed_why TEXT; ALTER TABLE register ADD COLUMN dismissed_by TEXT; ALTER TABLE intake_batches ADD COLUMN result TEXT; CREATE INDEX today_batch ON today (batch_id)' },
  // version 3: the decision log (section 18 of DESIGN.md): each question a decision point asked the decision model, with the existing check's answer beside it
  { from: 2, to: 3, sql: 'CREATE TABLE decisions (id INTEGER PRIMARY KEY, at TEXT NOT NULL, point TEXT NOT NULL, subject TEXT, model TEXT, mode TEXT, model_answer TEXT, model_confidence REAL, model_error TEXT, existing_answer TEXT, used TEXT, answer TEXT, agreed INTEGER); CREATE INDEX decisions_point ON decisions (point, id)' },
  // version 4: the usage meters' readings (section 19 of DESIGN.md), one row per change of a window's value
  { from: 3, to: 4, sql: 'CREATE TABLE usage_readings (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, window TEXT NOT NULL, used_pct REAL NOT NULL, resets_at TEXT, read_at TEXT NOT NULL, seen_at TEXT NOT NULL, source TEXT, used_usd REAL, limit_usd REAL); CREATE INDEX usage_readings_window ON usage_readings (provider, window, id); CREATE INDEX usage_readings_seen ON usage_readings (seen_at)' },
  // version 5: the session scanners (section 14 of DESIGN.md, The session scanners): the PR numbers a session's own records name and how its PRs were linked, where its title came from, and how far each session file has been read and where its session started, for every file looked at, kept or not
  {
    from: 4,
    to: 5,
    sql: [
      'ALTER TABLE sessions ADD COLUMN pr_links TEXT',
      'ALTER TABLE sessions ADD COLUMN pr_via TEXT',
      'ALTER TABLE sessions ADD COLUMN title_source TEXT',
      'CREATE TABLE session_files (repo TEXT NOT NULL, path TEXT NOT NULL, provider TEXT, state TEXT, session_key TEXT, size INTEGER, mtime TEXT, scan_offset INTEGER, scanned_at TEXT, cwd TEXT, PRIMARY KEY (repo, path))',
    ].join('; '),
  },
  // version 6 (work items, section 13 of DESIGN.md): what a linked PR last was, which outlives the cache's closed window so a merged PR still reads as merged, who made each link, and the Dispatch project and address each work item was read from
  { from: 5, to: 6, sql: 'CREATE TABLE pr_states (repo TEXT NOT NULL, number INTEGER NOT NULL, title TEXT, url TEXT, head_ref TEXT, state TEXT, seen_at TEXT, PRIMARY KEY (repo, number)); ALTER TABLE links ADD COLUMN actor TEXT; ALTER TABLE work_items ADD COLUMN project TEXT; ALTER TABLE work_items ADD COLUMN dispatch_url TEXT' },
  // version 7 (handoffs, section 14 of DESIGN.md, Handoffs): the run a handoff came from, so a run's end stores it once, the command that wrote it, the file it was copied from, who asked for a written or generated one, and the PR's handoffs read newest first
  {
    from: 6,
    to: 7,
    sql: [
      'ALTER TABLE handoffs ADD COLUMN run_id INTEGER',
      'ALTER TABLE handoffs ADD COLUMN command TEXT',
      'ALTER TABLE handoffs ADD COLUMN source_path TEXT',
      'ALTER TABLE handoffs ADD COLUMN actor TEXT',
      'CREATE UNIQUE INDEX handoffs_run ON handoffs (run_id)',
      'CREATE INDEX handoffs_pr ON handoffs (repo, pr_number, id)',
    ].join('; '),
  },
  // version 8 (the Jira reader, section 16 of DESIGN.md): the reader's last read that worked, one row: the site, who the token belongs to, when, and whether it returned every ticket
  { from: 7, to: 8, sql: 'CREATE TABLE jira_reader (id INTEGER PRIMARY KEY, site TEXT NOT NULL, account_id TEXT, display_name TEXT, email TEXT, read_at TEXT NOT NULL, complete INTEGER NOT NULL, count INTEGER NOT NULL)' },
  // version 9 (the Inbox, section 16 of DESIGN.md, The Inbox and promotion): the line a register line was merged into, and the keys a line answers to besides its own after a merge. Builds of the Inbox that never reached master made version 8 as register.merged_into, or as merged_into and register_keys, without jira_reader, so this adds whichever of the three a version 8 store lacks
  { from: 8, to: 9, run: (db) => inboxShape(db) },
  // version 10 (research on register lines, section 16 of DESIGN.md): each research run Pit View started, by schedule or by hand, what it was handed and found, and the batch it posted
  {
    from: 9,
    to: 10,
    sql: [
      'CREATE TABLE research_runs (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, origin TEXT NOT NULL, actor TEXT, runner TEXT NOT NULL, model TEXT, status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, dir TEXT, cwd TEXT, session_id TEXT, pid INTEGER, pid_started_at TEXT, lines INTEGER, researched INTEGER, left_over INTEGER, batch_id INTEGER, verdicts INTEGER, summary TEXT, note TEXT)',
      'CREATE INDEX research_runs_repo ON research_runs (repo, id)',
    ].join('; '),
  },
  // version 11 (the context rule, section 14 of DESIGN.md): each start of a Fix session, Update branch, or Resolve conflicts, with the context it ran in and why no better one was used, and the ones that wait for a busy session, of which a PR holds at most one
  {
    from: 10,
    to: 11,
    sql: [
      'CREATE TABLE deliveries (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, pr_number INTEGER NOT NULL, command TEXT NOT NULL, args TEXT, label TEXT, request TEXT, fresh INTEGER, head_sha TEXT, base TEXT, viewer TEXT, actor TEXT, state TEXT NOT NULL, waited_at TEXT, mode TEXT, session_key TEXT, parent_key TEXT, fork_key TEXT, handoff_id INTEGER, cwd TEXT, cwd_why TEXT, passed TEXT, words TEXT, base_cost_usd REAL, run_id INTEGER, note TEXT, created_at TEXT, updated_at TEXT)',
      'CREATE UNIQUE INDEX deliveries_run ON deliveries (run_id)',
      'CREATE INDEX deliveries_pr ON deliveries (repo, pr_number, id)',
      'CREATE UNIQUE INDEX deliveries_pending ON deliveries (repo, pr_number) WHERE state IN (\'starting\', \'waiting\')',
    ].join('; '),
  },
  // version 12 (the fix router, section 15 of DESIGN.md): what an attention record needs besides version 1's columns (why it stands where it does, what was seen, the question a session asked and the run that asked it, how many of its runs failed, the delivery it waits on, why the router ended its run, when it was routed, and when its condition was last seen gone), each PR's count of automatic rounds and the head last marked ready, and the router log
  {
    from: 11,
    to: 12,
    sql: [
      'ALTER TABLE attention ADD COLUMN reason TEXT',
      'ALTER TABLE attention ADD COLUMN seen TEXT',
      'ALTER TABLE attention ADD COLUMN question TEXT',
      'ALTER TABLE attention ADD COLUMN asked_run INTEGER',
      'ALTER TABLE attention ADD COLUMN failures INTEGER',
      'ALTER TABLE attention ADD COLUMN delivery_id INTEGER',
      'ALTER TABLE attention ADD COLUMN stop_why TEXT',
      'ALTER TABLE attention ADD COLUMN routed_at TEXT',
      'ALTER TABLE attention ADD COLUMN cleared_at TEXT',
      'CREATE INDEX attention_state ON attention (repo, state)',
      'CREATE TABLE router_prs (repo TEXT NOT NULL, pr_number INTEGER NOT NULL, rounds INTEGER NOT NULL DEFAULT 0, ready_head TEXT, ready_tries INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (repo, pr_number))',
      'CREATE TABLE router_log (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, number INTEGER NOT NULL, title TEXT, kind TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT, note TEXT, head TEXT, mode TEXT, run_id INTEGER, round INTEGER, at TEXT NOT NULL, last_at TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 1)',
      'CREATE INDEX router_log_lane ON router_log (repo, number, kind, id)',
      'CREATE INDEX router_log_time ON router_log (repo, last_at)',
    ].join('; '),
  },
  // version 13: which provider each follow-up ran on, the run whose work it took over from the other provider, and the answer it carried, and what the PR was when a run that is no delivery started (section 14 of DESIGN.md, A provider that cannot go on). A run's work is taken over once, which the unique index holds
  {
    from: 12,
    to: 13,
    sql: [
      'ALTER TABLE deliveries ADD COLUMN runner TEXT',
      'ALTER TABLE deliveries ADD COLUMN retry_of INTEGER',
      'ALTER TABLE deliveries ADD COLUMN answer TEXT',
      'CREATE UNIQUE INDEX deliveries_retry ON deliveries (retry_of)',
      'CREATE TABLE run_starts (run_id INTEGER PRIMARY KEY, repo TEXT NOT NULL, pr_number INTEGER NOT NULL, head_sha TEXT NOT NULL, base TEXT NOT NULL, viewer TEXT NOT NULL, created_at TEXT NOT NULL)',
    ].join('; '),
  },
  // version 14: the builds of work items (section 13 of DESIGN.md, Builds), one row per session: a start, the one retry on the other provider, or the session an answer went to, each naming the row it continues. brief is what every session of the build is handed, outbox what Dispatch has still to be told
  {
    from: 13,
    to: 14,
    sql: [
      'CREATE TABLE builds (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, dispatch_url TEXT NOT NULL, dispatch_id INTEGER NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, continues INTEGER, runner TEXT NOT NULL, model TEXT, model_source TEXT, model_notice TEXT, size TEXT, status TEXT NOT NULL, branch TEXT, base TEXT, base_sha TEXT, worktree TEXT, dir TEXT, brief TEXT, session_id TEXT, pid INTEGER, pid_started_at TEXT, started_at TEXT NOT NULL, finished_at TEXT, pr_number INTEGER, summary TEXT, question TEXT, answer TEXT, note TEXT, cost_usd REAL, outbox TEXT, review_wanted INTEGER NOT NULL DEFAULT 0, review_run INTEGER, review_note TEXT)',
      'CREATE INDEX builds_item ON builds (dispatch_id, id)',
      'CREATE INDEX builds_status ON builds (status)',
    ].join('; '),
  },
  // version 15: when each statement of work was last read, by its source id, so a copy of the sheet read before the one last taken never undoes it (section 16 of DESIGN.md, Idempotency)
  { from: 14, to: 15, sql: 'CREATE TABLE sheet_reads (source_id TEXT PRIMARY KEY, read_at TEXT NOT NULL)' },
  // version 16 (the work queue, section 20 of DESIGN.md): what the queue asks of each Dispatch task, whether it may be started without the owner and its place in Dispatch's ranking, and the queue log, one line per start and per stretch of the same skip
  {
    from: 15,
    to: 16,
    sql: [
      'ALTER TABLE work_items ADD COLUMN execution_policy TEXT',
      'ALTER TABLE work_items ADD COLUMN priority INTEGER',
      'CREATE TABLE queue_log (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, dispatch_id INTEGER, title TEXT, decision TEXT NOT NULL, reason TEXT, note TEXT, runner TEXT, model TEXT, build_id INTEGER, at TEXT NOT NULL, last_at TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 1)',
      'CREATE INDEX queue_log_item ON queue_log (repo, dispatch_id, id)',
      'CREATE INDEX queue_log_time ON queue_log (repo, last_at)',
    ].join('; '),
  },
  // version 17 (section 16 of DESIGN.md, Two writers of a verdict): what a line's source states and what research found, apart, so neither writer replaces the other's. The verdict and evidence columns of version 1, which both wrote, are kept as they were and no longer read or written
  { from: 16, to: 17, run: (db) => splitEvidence(db) },
]

export const schemaVersion = 1 + migrationList.length

export const workStoreFile = (stateDir: string): string => join(stateDir, 'work.sqlite')

// version 1; a later change to these tables is a migration, never an edit here. The columns of each unique constraint are NOT NULL because SQLite counts every NULL as distinct, and a NOT NULL cannot be added later without rewriting the table
const tables = [
  'CREATE TABLE work_items (dispatch_id INTEGER PRIMARY KEY, repo TEXT, title TEXT, ticket_key TEXT, dispatch_status TEXT, kind TEXT, parent_id INTEGER, ready INTEGER, blockers TEXT, updated_at TEXT, fetched_at TEXT)',
  'CREATE TABLE links (id INTEGER PRIMARY KEY, dispatch_id INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, origin TEXT, created_at TEXT, removed_at TEXT, UNIQUE (dispatch_id, kind, ref))',
  'CREATE TABLE sessions (key TEXT PRIMARY KEY, provider TEXT, session_id TEXT, origin TEXT, entrypoint TEXT, cwd TEXT, repo TEXT, branch TEXT, title TEXT, pr_numbers TEXT, parent_key TEXT, run_id INTEGER, first_at TEXT, last_at TEXT, file_path TEXT, file_size INTEGER, file_mtime TEXT, scan_offset INTEGER)',
  'CREATE TABLE handoffs (id INTEGER PRIMARY KEY, repo TEXT, pr_number INTEGER, dispatch_id INTEGER, head_sha TEXT, session_key TEXT, kind TEXT, path TEXT, sha256 TEXT, created_at TEXT)',
  'CREATE TABLE attention (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, pr_number INTEGER NOT NULL, kind TEXT NOT NULL, head_sha TEXT NOT NULL, source_ref TEXT NOT NULL DEFAULT \'\', state TEXT, round INTEGER, mode TEXT, run_id INTEGER, session_key TEXT, note TEXT, created_at TEXT, updated_at TEXT, UNIQUE (repo, pr_number, kind, head_sha, source_ref))',
  'CREATE TABLE intake_batches (id INTEGER PRIMARY KEY, source_kind TEXT NOT NULL, source_id TEXT NOT NULL, title TEXT, url TEXT, window_from TEXT, window_to TEXT, received_at TEXT, actor TEXT, payload_sha TEXT NOT NULL, payload TEXT, UNIQUE (source_kind, source_id, payload_sha))',
  'CREATE TABLE register (number INTEGER PRIMARY KEY AUTOINCREMENT, source_kind TEXT NOT NULL, ext_key TEXT NOT NULL, text TEXT, owner TEXT, asked_by TEXT, due TEXT, status TEXT, verdict TEXT, evidence TEXT, source_url TEXT, first_batch INTEGER, last_batch INTEGER, dismissed_at TEXT, UNIQUE (source_kind, ext_key))',
  'CREATE TABLE today (batch_id INTEGER, rank INTEGER, number INTEGER, why TEXT)',
  'CREATE TABLE tickets (key TEXT PRIMARY KEY, summary TEXT, status TEXT, status_category TEXT, assignee TEXT, parent_key TEXT, url TEXT, updated TEXT, fetched_at TEXT, source TEXT)',
]

// the statements a SQL migration may hold. The split is on every semicolon, so one inside a string or a comment refuses the migration rather than hiding a statement
const additive = /^(create\s+table|create\s+(unique\s+)?index|alter\s+table\s+\S+\s+add)\s/i

const checkMigrations = (migrations: readonly Migration[]): void => {
  migrations.forEach(({ from, to, sql }, index) => {
    if (from !== index + 1 || to !== from + 1) throw new WorkStoreError(`work store migration ${from} to ${to} is out of order: migration ${index + 1} must go from version ${index + 1} to ${index + 2}`)
    for (const statement of (sql ?? '').split(';').map((part) => part.trim()).filter((part) => part !== '')) {
      if (!additive.test(statement)) throw new WorkStoreError(`work store migration ${from} to ${to} may only add tables, columns, and indexes, not: ${statement}`)
    }
  })
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`

type Shape = { facts: Set<string>, columns: Map<string, string[]> }

// every table, column, index, and AUTOINCREMENT counter the file holds
const shapeOf = (db: DatabaseSync): Shape => {
  const facts = new Set<string>()
  const columns = new Map<string, string[]>()
  for (const { type, name, sql } of db.prepare('SELECT type, name, sql FROM sqlite_master').all()) {
    if (type === 'index') facts.add(`index ${String(name)} ${String(sql)}`)
    if (type !== 'table') continue
    if (name === 'sqlite_sequence') {
      for (const row of db.prepare('SELECT name, seq FROM sqlite_sequence').all()) facts.add(`sequence ${JSON.stringify(row)}`)
      continue
    }
    const table = String(name)
    facts.add(`table ${table}`)
    if (/\bautoincrement\b/i.test(String(sql))) facts.add(`autoincrement ${table}`)
    const found = db.prepare(`PRAGMA table_info(${quoted(table)})`).all()
    columns.set(table, found.map((column) => String(column.name)))
    for (const column of found) facts.add(`column ${table} ${JSON.stringify([column.name, column.type, column.notnull, column.dflt_value, column.pk])}`)
  }
  return { facts, columns }
}

// the rows of the given tables, read through the given columns only, in an order of their own
const rowsOf = (db: DatabaseSync, columns: Shape['columns']): string => JSON.stringify([...columns].map(([table, names]) => {
  const statement = db.prepare(`SELECT ${names.map(quoted).join(', ')} FROM ${quoted(table)}`)
  statement.setReadBigInts(true)
  return [table, statement.all().map((row) => JSON.stringify(row, (_key, value: unknown) => typeof value === 'bigint' ? String(value) : value)).sort()]
}))

const applyMigration = (db: DatabaseSync, { from, to, sql, run }: Migration): void => {
  const before = shapeOf(db)
  const rows = rowsOf(db, before.columns)
  if (sql === undefined) run(db)
  else db.exec(sql)
  const after = shapeOf(db).facts
  const lost = [...before.facts].find((fact) => !after.has(fact))
  if (lost !== undefined) throw new WorkStoreError(`work store migration ${from} to ${to} would lose ${lost}`)
  if (rowsOf(db, before.columns) !== rows) throw new WorkStoreError(`work store migration ${from} to ${to} would change rows that were there before it`)
}

const transaction = (db: DatabaseSync, work: () => void): void => {
  db.exec('BEGIN IMMEDIATE')
  try {
    work()
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

const sync = (path: string): void => {
  const handle = openSync(path, 'r')
  try {
    fsyncSync(handle)
  } finally {
    closeSync(handle)
  }
}

// creates an empty file of mode 0600, or returns false when one is already there
const createPrivate = (path: string): boolean => {
  try {
    closeSync(openSync(path, 'wx', 0o600))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}

const vacuumInto = (db: DatabaseSync, path: string): void => {
  db.prepare('VACUUM INTO ?').run(path)
}

// a copy of the database as it stands at the version being left, under a name no earlier backup has, on disk before this returns
const backUp = (db: DatabaseSync, stateDir: string, version: number, copy: NonNullable<WorkStoreOptions['copyDatabase']>): void => {
  const name = (attempt: number): string => `${workStoreFile(stateDir)}.pre-v${version}${attempt === 1 ? '' : `-${attempt}`}.bak`
  let attempt = 1
  while (!createPrivate(name(attempt))) attempt++
  const path = name(attempt)
  try {
    copy(db, path)
    sync(path)
    sync(stateDir)
  } catch (error) {
    // only the file this call made
    unlinkSync(path)
    throw error
  }
}

// the file's version, 0 for an empty one. Refuses, having written nothing, a later version and a database that has tables but no version, which is some other database
const versionOf = (db: DatabaseSync, path: string, target: number): number => {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
  if (version > target) throw new WorkStoreError(`${path} is a work store of version ${version}, and this Pit View reads version ${target} or earlier; run the newer Pit View`)
  if (version === 0 && db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get() !== undefined) throw new WorkStoreError(`${path} is a database that is not a work store`)
  return version
}

// opens <stateDir>/work.sqlite, the durable data that the cache's rebuilds never touch, creating or migrating it first. The version is kept in the file's user_version
export const openWorkStore = ({ stateDir, migrations = migrationList, copyDatabase = vacuumInto }: WorkStoreOptions): WorkStore => {
  checkMigrations(migrations)
  const target = 1 + migrations.length
  const path = workStoreFile(stateDir)
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  // SQLite gives its -wal and -shm files the mode of the database file, and would create the database itself as 0644
  if (!createPrivate(path)) {
    const { size } = statSync(path)
    // SQLite can take a file shorter than its header for an empty database and write over it
    if (size > 0 && size < 100) throw new WorkStoreError(`${path} is not a SQLite database`)
  }
  const db = new DatabaseSync(path, { timeout: 5000 })
  try {
    let version = versionOf(db, path, target)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = FULL')
    while (version < target) {
      if (version > 0) backUp(db, stateDir, version, copyDatabase)
      // read again under the write lock: another process may have created or migrated the file meanwhile
      transaction(db, () => {
        const found = versionOf(db, path, target)
        if (found !== version) return
        if (found === 0) {
          for (const statement of tables) db.exec(statement)
          for (const migration of migrations) applyMigration(db, migration)
          db.exec(`PRAGMA user_version = ${target}`)
        } else {
          applyMigration(db, migrations[found - 1]!)
          db.exec(`PRAGMA user_version = ${found + 1}`)
        }
      })
      version = versionOf(db, path, target)
    }
  } catch (error) {
    db.close()
    if ((error as { errcode?: number }).errcode === 26) throw new WorkStoreError(`${path} is not a SQLite database`)
    throw error
  }
  return {
    db,
    path,
    close: () => {
      // leaves the whole database in work.sqlite, even while another connection keeps the WAL file in place
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      db.close()
    },
  }
}
