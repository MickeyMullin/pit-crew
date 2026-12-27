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

type MergeMade = { copy: number, into: number, at: string, kind: string, key: string }
// items: null when the payload cannot be read. numbers: the lines the batch's answer gave its keys, or null when no answer was kept
type StoredBatch = { id: number, kind: string, receivedAt: string | null, items: Record<string, unknown>[] | null, numbers: Record<string, unknown> | null }

const parsed = (value: unknown): Record<string, unknown> | null => {
  try {
    const found: unknown = JSON.parse(String(value))
    return typeof found === 'object' && found !== null ? found as Record<string, unknown> : null
  } catch {
    return null
  }
}

// the stored batches, in order
const storedBatches = function* (db: DatabaseSync): Generator<StoredBatch> {
  for (const row of db.prepare('SELECT id, source_kind, received_at, payload, result FROM intake_batches ORDER BY id').iterate()) {
    const items = parsed(row.payload)?.items
    const answer = row.result === null ? null : parsed(row.result)
    const numbers = answer?.numbers
    yield {
      id: Number(row.id),
      kind: String(row.source_kind),
      receivedAt: row.received_at === null ? null : String(row.received_at),
      // an answer that was kept and cannot be read leaves the lines of its items unknown too
      items: Array.isArray(items) && (row.result === null || answer !== null) ? items.filter((item) => typeof item === 'object' && item !== null) : null,
      numbers: typeof numbers === 'object' && numbers !== null ? numbers as Record<string, unknown> : null,
    }
  }
}

const answered = ({ numbers }: StoredBatch, key: string): unknown => numbers !== null && Object.hasOwn(numbers, key) ? numbers[key] : undefined

// the line an item names by the batch's answer or by its own number, or null when it gave only a key and no answer was kept
const numberNamed = (batch: StoredBatch, item: Record<string, unknown>): number | null => {
  const named = answered(batch, String(item.key)) ?? item.number
  return typeof named === 'number' ? named : null
}

const keyId = (kind: unknown, key: unknown): string => JSON.stringify([kind, key])

// what the register still says of the merges made in it: the merges in the order they were made, the lines above each merged one, nearest first, and the line that first held each key.
// Times alone cannot order merges, since two can carry the same one, so what each merge wrote settles it. A merge gives the copy's key to the older line, names the copy merged:<its number>:<key>, and puts the key the older line gave up into register_keys, where later merges change only the number, to that of the line now at the top. So of the merges of one time, those into a line come before the line's own, and those into the same line go by when the key each gave it was given up in turn
const mergeHistory = (db: DatabaseSync): { merges: MergeMade[], above: (number: number) => number[], firstHolder: Map<string, number> } => {
  const rows = db.prepare('SELECT number, source_kind, ext_key, first_batch, dismissed_at, merged_into FROM register ORDER BY number').all().map((row) => {
    const number = Number(row.number)
    const own = String(row.ext_key)
    const into = row.merged_into === null ? null : Number(row.merged_into)
    const prefix = `merged:${number}:`
    return { number, kind: String(row.source_kind), key: into !== null && own.startsWith(prefix) ? own.slice(prefix.length) : own, firstBatch: row.first_batch, at: String(row.dismissed_at ?? ''), into }
  })
  const parent = new Map(rows.map((row) => [row.number, row.into]))
  const above = (number: number): number[] => {
    const found: number[] = []
    for (let next = parent.get(number) ?? null; next !== null && !found.includes(next); next = parent.get(next) ?? null) found.push(next)
    return found
  }
  const former = db.prepare('SELECT source_kind, ext_key, number FROM register_keys ORDER BY created_at, rowid').all().map((row) => ({ kind: String(row.source_kind), id: keyId(row.source_kind, row.ext_key), top: Number(row.number) }))
  const givenUp = new Map(former.map((row, index) => [row.id, index]))
  const turn = (merge: MergeMade): number => givenUp.get(keyId(merge.kind, merge.key)) ?? former.length
  const merges = rows.flatMap(({ number, kind, key, at, into }): MergeMade[] => into === null ? [] : [{ copy: number, into, at, kind, key }])
    .sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : above(b.copy).length - above(a.copy).length || turn(a) - turn(b) || b.copy - a.copy)

  // a line nothing was merged into only ever held the one key
  const firstMerge = new Map<number, MergeMade>()
  for (const merge of merges) if (!firstMerge.has(merge.into)) firstMerge.set(merge.into, merge)
  const firstHolder = new Map(rows.filter((row) => !firstMerge.has(row.number)).map((row) => [keyId(row.kind, row.key), row.number]))
  // a former key no merge handed on is the first key of a line merged into, given up in that line's first merge. The lines and keys under one top line pair off in the order those merges were made
  const handed = new Set(merges.map((merge) => keyId(merge.kind, merge.key)))
  const holders = new Map<string, number[]>()
  for (const { kind, into } of firstMerge.values()) {
    const top = keyId(kind, above(into).at(-1) ?? into)
    holders.set(top, [...holders.get(top) ?? [], into])
  }
  const keys = new Map<string, string[]>()
  for (const { kind, id, top } of former) if (!handed.has(id)) keys.set(keyId(kind, top), [...keys.get(keyId(kind, top)) ?? [], id])
  // where a readable batch first named each key, for first merges of one time: a batch numbers the lines it adds in the order of its items
  const named = new Map<string, { batch: number, number: number | null }>()
  if (merges.length > 0) {
    for (const batch of storedBatches(db)) {
      for (const item of batch.items ?? []) {
        const id = keyId(batch.kind, String(item.key))
        if (!named.has(id)) named.set(id, { batch: batch.id, number: numberNamed(batch, item) })
      }
    }
  }
  const namedOrder = new Map([...named.keys()].map((id, index) => [id, index]))
  const firstBatch = new Map(rows.map((row) => [row.number, row.firstBatch === null ? null : Number(row.firstBatch)]))
  for (const [top, waiting] of holders) {
    const left = keys.get(top) ?? []
    while (waiting.length > 0) {
      const { at } = firstMerge.get(waiting[0]!)!
      const lines = waiting.splice(0, waiting.filter((number) => firstMerge.get(number)!.at === at).length)
      const ids = left.splice(0, lines.length)
      const pair = (id: string, number: number): void => {
        firstHolder.set(id, number)
        ids.splice(ids.indexOf(id), 1)
        lines.splice(lines.indexOf(number), 1)
      }
      if (lines.length > 1) {
        for (const id of [...ids]) {
          const number = named.get(id)?.number ?? null
          if (number !== null && lines.includes(number)) pair(id, number)
        }
        for (const id of ids.filter((one) => named.has(one)).sort((a, b) => namedOrder.get(a)! - namedOrder.get(b)!)) {
          const number = lines.filter((line) => firstBatch.get(line) === named.get(id)!.batch).sort((a, b) => a - b)[0]
          if (number !== undefined) pair(id, number)
        }
      }
      for (const id of [...ids]) if (lines[0] !== undefined) pair(id, lines[0])
    }
  }
  return { merges, above, firstHolder }
}

const findingFields = ['verdict', 'evidence'] as const
type FindingField = typeof findingFields[number]
// what a column both writers wrote holds by the batches replayed so far, and the batch that wrote it last
type LastWrite = { value: string | null, kind: string, batch: number }
// unreadRun: a research batch that cannot be read replaced the research pair, so what the replay holds of an earlier run no longer stands
type SplitLine = { stated: Finding, research: Finding, last: Partial<Record<FindingField, LastWrite>>, unreadRun: boolean }

// the register's two pairs of verdict and evidence, what its source states and what research found, filled in from the stored batches: each is replayed in order onto the lines it named, a research batch onto the research pair, which it replaces whole, and any other onto the stated pair, field by field. A merge is replayed at the time it was made, since the older line took what the copy then held. A batch stored before version 2 kept no answer, so its items with no number go to the line that first held their key, every merge having come later.
// A batch that cannot be read is made up for from the register: beside the pairs, the replay keeps what the one verdict and the one evidence column would hold, and where the register holds something else, a batch that cannot be read wrote it, so it goes to the pair that batch writes
const splitEvidence = (db: DatabaseSync): void => {
  for (const column of ['stated_verdict', 'stated_evidence', 'research_verdict', 'research_evidence']) db.exec(`ALTER TABLE register ADD COLUMN ${column} TEXT`)
  const textOf = (value: unknown): string | null => typeof value === 'string' ? value : null
  const rows = new Map(db.prepare('SELECT number, verdict, evidence, first_batch, last_batch FROM register ORDER BY number').all().map((row) => [Number(row.number), { verdict: textOf(row.verdict), evidence: textOf(row.evidence), firstBatch: Number(row.first_batch ?? 0), lastBatch: Number(row.last_batch ?? 0) }]))
  const lines = new Map([...rows.keys()].map((number): [number, SplitLine] => [number, { stated: { verdict: null, evidence: null }, research: { verdict: null, evidence: null }, last: {}, unreadRun: false }]))
  const { merges, above, firstHolder } = mergeHistory(db)
  // the first batch of each line or of any line merged into it, whose values it may hold
  const firstBatch = new Map([...rows].map(([number, row]) => [number, row.firstBatch]))
  for (const [number, row] of rows) for (const older of above(number)) firstBatch.set(older, Math.min(firstBatch.get(older) ?? row.firstBatch, row.firstBatch))
  // the batches that cannot be read, each with the lines its answer named and those they were merged into, or null when no answer was kept
  const kinds = new Map<number, string>()
  const unread: { id: number, kind: string, named: Set<number> | null }[] = []
  for (const { id, kind, items, numbers } of storedBatches(db)) {
    kinds.set(id, kind)
    if (items === null) unread.push({ id, kind, named: numbers === null ? null : new Set(Object.values(numbers).flatMap((number) => [Number(number), ...above(Number(number))])) })
  }

  // the kind of the batch that wrote a value the replay does not account for: the newest unreadable one that could have, after the last readable one that gave the field. A verdict goes to a research batch when one could have written it, since each of its items gives one and a sheet gives none. With no such batch, a value no readable batch gave is taken as the line's last batch's
  const writerOf = (number: number, field: FindingField): { kind: string, batch: number } | null => {
    const { lastBatch } = rows.get(number)!
    const { last } = lines.get(number)!
    const could = unread.filter(({ id, named }) => named === null ? id >= firstBatch.get(number)! && id <= lastBatch : named.has(number))
    const later = could.filter(({ id }) => id > (last[field]?.batch ?? 0))
    const among = later.length > 0 ? later : could
    const writer = (field === 'verdict' ? among.findLast(({ kind }) => kind === 'research') : undefined) ?? among.at(-1)
    if (writer !== undefined) return { kind: writer.kind, batch: writer.id }
    return last[field] === undefined ? { kind: kinds.get(lastBatch) ?? '', batch: lastBatch } : null
  }
  const makeUp = (number: number): void => {
    const held = rows.get(number)!
    const line = lines.get(number)!
    const found = findingFields.flatMap((field) => {
      const writer = held[field] === (line.last[field]?.value ?? null) ? null : writerOf(number, field)
      return writer === null ? [] : [{ field, ...writer }]
    })
    for (const { field, kind, batch } of found) {
      line.last[field] = { value: held[field], kind, batch }
      if (kind !== 'research') line.stated[field] = held[field]
    }
    // a run's verdict and evidence are one finding, so half of it never joins half of an earlier run's: the other half is what the register holds when research wrote that too, and is otherwise lost
    if (line.unreadRun || found.some(({ kind }) => kind === 'research')) {
      const half = (field: FindingField): string | null => line.last[field]?.kind === 'research' ? line.last[field].value : null
      line.research = { verdict: half('verdict'), evidence: half('evidence') }
      // a run whose finding is lost whole still replaced the earlier one, here and in a line this one is merged into
      line.unreadRun = line.research.verdict === null && line.research.evidence === null
    }
  }

  const replayMerges = (count: number, reached: number): void => {
    for (const { copy, into } of merges.splice(0, count)) {
      const from = lines.get(copy)
      const to = lines.get(into)
      if (from === undefined || to === undefined) continue
      // the copy's row still says what it held at the merge unless a later batch named it by its number
      if (rows.get(copy)!.lastBatch < reached) makeUp(copy)
      to.stated = { verdict: from.stated.verdict ?? to.stated.verdict, evidence: from.stated.evidence ?? to.stated.evidence }
      if (from.unreadRun || from.research.verdict !== null || from.research.evidence !== null) {
        to.research = { ...from.research }
        to.unreadRun = from.unreadRun
      }
      for (const field of findingFields) if ((from.last[field]?.value ?? null) !== null) to.last[field] = { ...from.last[field]! }
    }
  }
  for (const batch of storedBatches(db)) {
    // the merges made before the batch. One of the batch's own time came first when the batch's answer gives the copy's key to a line above the copy
    const { id, kind, receivedAt } = batch
    if (receivedAt !== null) replayMerges(merges.findLastIndex((merge) => merge.at < receivedAt || (merge.at === receivedAt && merge.kind === kind && above(merge.copy).includes(Number(answered(batch, merge.key))))) + 1, id)
    // a run gives every line it names a verdict and evidence, so one that cannot be read replaced the pair of each line its answer named. With no answer kept it may have named any line on file, and an earlier run's evidence is not vouched for
    if (batch.items === null && kind === 'research') {
      const named = batch.numbers === null ? null : new Set(Object.values(batch.numbers).map(Number))
      for (const [number, line] of lines) {
        if (named === null ? (line.research.verdict !== null || line.research.evidence !== null) && rows.get(number)!.lastBatch >= id : named.has(number)) line.unreadRun = true
      }
    }
    for (const item of batch.items ?? []) {
      const line = lines.get(numberNamed(batch, item) ?? firstHolder.get(keyId(kind, String(item.key))) ?? NaN)
      if (line === undefined) continue
      const given = findingFields.filter((field) => field in item)
      for (const field of given) {
        line.last[field] = { value: textOf(item[field]), kind, batch: id }
        if (kind !== 'research') line.stated[field] = textOf(item[field])
      }
      if (kind === 'research' && given.length > 0) {
        line.research = { verdict: textOf(item.verdict), evidence: textOf(item.evidence) }
        line.unreadRun = false
      }
    }
  }
  replayMerges(merges.length, Infinity)
  const fill = db.prepare('UPDATE register SET stated_verdict = ?, stated_evidence = ?, research_verdict = ?, research_evidence = ? WHERE number = ?')
  for (const [number, line] of lines) {
    makeUp(number)
    fill.run(line.stated.verdict, line.stated.evidence, line.research.verdict, line.research.evidence, number)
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
  // version 17 (the CSV import, section 16 of DESIGN.md): each import of a Jira export, the import that last held each ticket, and the name the export gives the viewer, one row
  {
    from: 16,
    to: 17,
    sql: [
      'CREATE TABLE csv_imports (id INTEGER PRIMARY KEY AUTOINCREMENT, imported_at TEXT NOT NULL, actor TEXT, tickets INTEGER NOT NULL)',
      'CREATE TABLE csv_tickets (key TEXT PRIMARY KEY, import_id INTEGER NOT NULL)',
      'CREATE TABLE csv_viewer (id INTEGER PRIMARY KEY, name TEXT NOT NULL)',
    ].join('; '),
  },
  // version 18 (section 16 of DESIGN.md, The CSV import): the assignee the import that last held a ticket named, kept apart from the ticket's row, which a newer reading may hold. A function, since it fills the name in from each row an import still holds
  {
    from: 17,
    to: 18,
    run: (db) => {
      db.exec('ALTER TABLE csv_tickets ADD COLUMN assignee TEXT')
      db.exec("UPDATE csv_tickets SET assignee = (SELECT assignee FROM tickets WHERE tickets.key = csv_tickets.key AND tickets.source = 'jira-csv')")
    },
  },
  // version 19 (section 16 of DESIGN.md, Two writers of a verdict): what a line's source states and what research found, apart, so neither writer replaces the other's. The verdict and evidence columns of version 1, which both wrote, are kept as they were and no longer read or written
  { from: 18, to: 19, run: (db) => splitEvidence(db) },
  // version 20 (section 13 of DESIGN.md, Builds, The estimate): the newest model size estimate of each work item, with the hash of the task text it read
  { from: 19, to: 20, sql: 'CREATE TABLE estimates (dispatch_url TEXT NOT NULL, dispatch_id INTEGER NOT NULL, size TEXT NOT NULL, reason TEXT, runner TEXT NOT NULL, model TEXT NOT NULL, estimated_at TEXT NOT NULL, actor TEXT NOT NULL, task_sha TEXT NOT NULL, PRIMARY KEY (dispatch_url, dispatch_id))' },
  // version 21 (section 13 of DESIGN.md, The Work tab): the address each Dispatch task carries for its ticket, which links the key when the ticket settings give it none
  { from: 20, to: 21, sql: 'ALTER TABLE work_items ADD COLUMN ticket_url TEXT' },
  // version 22 (section 13 of DESIGN.md, Builds, The model and Proven models): the provider a Hermes build's model runs through, which its command line names beside the model, so an answered question goes on with the same two; and whether the PR a build says it opened was read on GitHub on the build's own branch, without which a finished build proves nothing of its model
  { from: 21, to: 22, sql: 'ALTER TABLE builds ADD COLUMN provider TEXT; ALTER TABLE builds ADD COLUMN pr_seen INTEGER' },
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
