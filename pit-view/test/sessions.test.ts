// test/sessions.test.ts
// the session scanners (section 14 of DESIGN.md, The session scanners): invented Claude, Codex, and Hermes session files in a throwaway home, the rows and PR links they produce, the bytes each scan reads, the sessions of other repositories left out, and GET /api/sessions on a started server
import assert from 'node:assert/strict'
import { appendFile, chmod, mkdir, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { startServer } from '../src/server.ts'
import { claudeProjectName } from '../src/sessionfiles.ts'
import { createSessionScanner, linkPrs, remoteUrls, startSessions, systemScanIo, urlNamesRepo, worktreesOf } from '../src/sessions.ts'
import type { PrRefs, RunRef, ScanIo, SessionRecord } from '../src/sessions.ts'
import { openWorkStore } from '../src/workstore.ts'
import { ask } from './api-world.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeLaunch, fakeTime, fixtureRunner, tempDir } from './helpers.ts'

const repo = 'octo-example/orbit'
const fileTime = new Date('2026-11-02T10:00:00.000Z')
const clock = { now: () => Date.parse('2026-11-02T12:00:00.000Z') }

// invented ids, one per session
const id = {
  named: 'c0000000-0000-4000-8000-000000000001',
  onBranch: 'c0000000-0000-4000-8000-000000000002',
  inWorktree: 'c0000000-0000-4000-8000-000000000003',
  sibling: 'c0000000-0000-4000-8000-000000000004',
  elsewhere: 'c0000000-0000-4000-8000-000000000005',
  pitview: 'c0000000-0000-4000-8000-000000000006',
  pending: 'c0000000-0000-4000-8000-000000000007',
  codexClone: '0190a000-0000-7000-8000-00000000000a',
  codexUrl: '0190a000-0000-7000-8000-00000000000b',
  codexOther: '0190a000-0000-7000-8000-00000000000c',
}

const refs: PrRefs = { defaultBranch: 'main', prs: [{ number: 7, headRef: 'feature/seven' }, { number: 8, headRef: 'feature/alpha' }, { number: 9, headRef: 'feature/nine' }] }

const runs: RunRef[] = [
  { id: 31, repo, runner: 'claude', sessionId: id.pitview, number: 9 },
  { id: 32, repo, runner: 'hermes', sessionId: 'hermes_run_1', number: 9 },
  // another repository's run makes no session of this one
  { id: 33, repo: 'octo-example/other', runner: 'claude', sessionId: id.sibling, number: 1 },
]

const jsonl = (...records: unknown[]): string => records.map((record) => `${JSON.stringify(record)}\n`).join('')

type World = {
  home: string
  clone: string
  worktree: string
  paths: { named: string, elsewhere: string, codexClone: string, hermes: string, pending: string }
  sizes: Record<string, number>
}

// a throwaway home holding a clone of the invented repository with one linked worktree, written as git writes its own files, and session files of every provider, some in the repository and some not
const buildWorld = async (home: string): Promise<World> => {
  const clone = join(home, 'dev', 'orbit')
  const worktree = join(home, 'worktrees', 'alpha')
  const sibling = join(home, 'dev', 'orbit-tools')
  const elsewhere = join(home, 'dev', 'elsewhere')
  await mkdir(join(clone, '.git', 'worktrees', 'alpha'), { recursive: true })
  await mkdir(worktree, { recursive: true })
  await writeFile(join(clone, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(clone, '.git', 'config'), '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:octo-example/orbit.git\n')
  // a clone of another repository beside it, whose folder's name starts like the clone's
  await mkdir(join(sibling, '.git'), { recursive: true })
  await writeFile(join(sibling, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(sibling, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/octo-example/orbit-tools.git\n')
  await writeFile(join(clone, '.git', 'worktrees', 'alpha', 'gitdir'), `${join(worktree, '.git')}\n`)
  await writeFile(join(clone, '.git', 'worktrees', 'alpha', 'HEAD'), 'ref: refs/heads/feature/alpha\n')
  await writeFile(join(worktree, '.git'), `gitdir: ${join(clone, '.git', 'worktrees', 'alpha')}\n`)

  const sizes: Record<string, number> = {}
  const put = async (path: string, content: string): Promise<string> => {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, content)
    await utimes(path, fileTime, fileTime)
    sizes[path] = Buffer.byteLength(content)
    return path
  }
  const claude = (cwd: string, session: string): string => join(home, '.claude', 'projects', claudeProjectName(cwd), `${session}.jsonl`)

  const named = await put(claude(clone, id.named), jsonl(
    { type: 'session-owner', sessionId: id.named },
    { type: 'user', cwd: clone, gitBranch: 'feature/seven', entrypoint: 'claude-desktop', sessionId: id.named, timestamp: '2026-11-02T09:00:00.000Z', message: { role: 'user', content: 'Invented request' } },
    { type: 'ai-title', aiTitle: 'Invented first title', sessionId: id.named },
    { type: 'pr-link', sessionId: id.named, prNumber: 7, prUrl: 'https://github.com/octo-example/orbit/pull/7', prRepository: 'octo-example/orbit', timestamp: '2026-11-02T09:05:00.000Z' },
    { type: 'pr-link', sessionId: id.named, prNumber: 99, prUrl: 'https://github.com/octo-example/other/pull/99', prRepository: 'octo-example/other', timestamp: '2026-11-02T09:06:00.000Z' },
    { type: 'custom-title', customTitle: 'Invented named session', sessionId: id.named },
    { type: 'ai-title', aiTitle: 'Invented later title', sessionId: id.named },
    { type: 'assistant', cwd: join(clone, 'src'), gitBranch: 'feature/seven-b', sessionId: id.named, timestamp: '2026-11-02T09:30:00.000Z' },
  ))
  await put(claude(worktree, id.onBranch), jsonl(
    { type: 'user', cwd: worktree, gitBranch: 'feature/alpha', entrypoint: 'cli', sessionId: id.onBranch, timestamp: '2026-11-01T08:00:00.000Z' },
  ))
  await put(claude(join(worktree, 'sub'), id.inWorktree), jsonl(
    { type: 'user', cwd: join(worktree, 'sub'), entrypoint: 'sdk-cli', sessionId: id.inWorktree, timestamp: '2026-11-01T07:00:00.000Z' },
  ))
  // a sibling folder whose name starts like the clone's: read far enough to see it is not the repository's
  await put(claude(sibling, id.sibling), jsonl(
    { type: 'user', cwd: sibling, gitBranch: 'feature/alpha', sessionId: id.sibling, timestamp: '2026-11-01T06:00:00.000Z' },
    { type: 'pr-link', sessionId: id.sibling, prNumber: 7, prRepository: 'octo-example/orbit-tools' },
  ))
  // a folder of no place of the repository: never opened
  const elsewhereFile = await put(claude(elsewhere, id.elsewhere), jsonl(
    { type: 'user', cwd: elsewhere, gitBranch: 'feature/alpha', sessionId: id.elsewhere, timestamp: '2026-11-01T05:00:00.000Z', message: { content: 'x'.repeat(5000) } },
  ))
  // Pit View's own run, wherever it ran
  await put(claude(elsewhere, id.pitview), jsonl(
    { type: 'user', cwd: elsewhere, entrypoint: 'sdk-cli', sessionId: id.pitview, timestamp: '2026-11-01T04:00:00.000Z' },
  ))
  // no working directory yet
  const pending = await put(claude(clone, id.pending), jsonl({ type: 'session-owner', sessionId: id.pending }))

  const rollout = (session: string): string => join(home, '.codex', 'sessions', '2026', '11', '02', `rollout-2026-11-02T09-00-00-${session}.jsonl`)
  const meta = (session: string, cwd: string, git: Record<string, string>): unknown => ({ timestamp: '2026-11-02T09:00:00.000Z', type: 'session_meta', payload: { id: session, timestamp: '2026-11-02T08:59:00.000Z', cwd, originator: 'codex_exec', source: 'exec', git } })
  const codexClone = await put(rollout(id.codexClone), jsonl(meta(id.codexClone, clone, { branch: 'feature/alpha', repository_url: 'git@github.com:octo-example/orbit.git' }), { type: 'event_msg', payload: { type: 'task_started' } }))
  await put(rollout(id.codexUrl), jsonl(meta(id.codexUrl, elsewhere, { branch: 'feature/nine', repository_url: 'https://github.com/octo-example/orbit' })))
  await put(rollout(id.codexOther), jsonl(meta(id.codexOther, elsewhere, { branch: 'feature/alpha', repository_url: 'https://github.com/octo-example/orbit-tools.git' })))
  await put(join(home, '.codex', 'session_index.jsonl'), jsonl(
    { id: id.codexClone, thread_name: 'Invented codex thread', updated_at: '2026-11-02T09:01:00.000Z' },
    { id: id.codexOther, thread_name: 'Invented other thread', updated_at: '2026-11-02T09:01:00.000Z' },
  ))

  const hermes = async (path: string, rows: unknown[][]): Promise<void> => {
    await mkdir(join(path, '..'), { recursive: true })
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, cwd TEXT, git_branch TEXT, git_repo_root TEXT, title TEXT, started_at REAL NOT NULL, last_activity_at REAL, parent_session_id TEXT)')
    const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    for (const row of rows) insert.run(...(row as (string | number | null)[]))
    db.close()
    await utimes(path, fileTime, fileTime)
  }
  const hermesDb = join(home, '.hermes', 'state.db')
  await hermes(hermesDb, [
    ['h_alpha', 'cli', worktree, null, null, 'Invented hermes session', 1793610000, 1793611000.5, null],
    ['h_elsewhere', 'cron', elsewhere, null, null, 'Invented cron', 1793610000, null, null],
    ['h_child', 'gui', clone, null, null, null, 1793612000, null, 'h_alpha'],
  ])
  await hermes(join(home, '.hermes', 'profiles', 'pitview', 'state.db'), [
    ['hermes_run_1', 'oneshot', null, null, null, 'Invented run', 1793613000, 1793613100, null],
  ])
  return { home, clone, worktree, paths: { named, elsewhere: elsewhereFile, codexClone, hermes: hermesDb, pending }, sizes }
}

// the real file system, with every byte of a session file read through it counted, by file
const counting = (): { io: ScanIo, reads: Map<string, number>, hermesReads: () => number, reset: () => void } => {
  const reads = new Map<string, number>()
  let hermesCount = 0
  return {
    io: {
      ...systemScanIo,
      read: async (path, position, length) => {
        const bytes = await systemScanIo.read(path, position, length)
        reads.set(path, (reads.get(path) ?? 0) + bytes.length)
        return bytes
      },
      hermes: (path) => {
        hermesCount++
        return systemScanIo.hermes(path)
      },
    },
    reads,
    hermesReads: () => hermesCount,
    reset: () => {
      reads.clear()
      hermesCount = 0
    },
  }
}

const withWorld = async (run: (world: World, stateDir: string) => Promise<void>): Promise<void> => {
  const { dir, cleanup } = await tempDir()
  try {
    await run(await buildWorld(dir), join(dir, '.local', 'state', 'pit-view'))
  } finally {
    await cleanup()
  }
}

const scannerFor = (world: World, db: DatabaseSync, io: ScanIo) => createSessionScanner({ db, home: world.home, config: () => ({ repo, cloneDir: world.clone }), runs: () => runs, prs: () => refs, clock, log: () => {}, io })

const iso = (date: Date): string => date.toISOString()
const none: Omit<SessionRecord, 'key' | 'provider' | 'sessionId'> = { origin: 'discovered', entrypoint: null, cwd: null, repo, branch: null, title: null, titleSource: null, prNumbers: [], prVia: null, prLinks: [], parentKey: null, runId: null, firstAt: null, lastAt: null, filePath: null, fileSize: null, fileMtime: null, scanOffset: null }

test('fixture session files of each provider produce the expected rows and PR links, and nothing of another repository', () => withWorld(async (world, stateDir) => {
  const store = openWorkStore({ stateDir })
  try {
    const { io } = counting()
    const stats = await scannerFor(world, store.db, io).scan()
    const claudePath = (cwd: string, session: string): string => join(world.home, '.claude', 'projects', claudeProjectName(cwd), `${session}.jsonl`)
    const claudeFile = (cwd: string, session: string) => {
      const path = claudePath(cwd, session)
      return { filePath: path, fileSize: world.sizes[path]!, fileMtime: iso(fileTime), scanOffset: world.sizes[path]! }
    }
    const codexPath = (session: string): string => join(world.home, '.codex', 'sessions', '2026', '11', '02', `rollout-2026-11-02T09-00-00-${session}.jsonl`)
    const codexFirstLine = (session: string): number => Buffer.byteLength(`${JSON.stringify({ timestamp: '2026-11-02T09:00:00.000Z', type: 'session_meta', payload: { id: session } })}`)
    const hermesSize = (await stat(world.paths.hermes)).size
    const profileDb = join(world.home, '.hermes', 'profiles', 'pitview', 'state.db')
    const expected: SessionRecord[] = [
      { ...none, key: `claude:${id.named}`, provider: 'claude', sessionId: id.named, entrypoint: 'claude-desktop', cwd: world.clone, branch: 'feature/seven-b', title: 'Invented named session', titleSource: 'custom', prNumbers: [7], prVia: 'prLink', prLinks: [7], firstAt: '2026-11-02T09:00:00.000Z', lastAt: iso(fileTime), ...claudeFile(world.clone, id.named) },
      { ...none, key: `claude:${id.onBranch}`, provider: 'claude', sessionId: id.onBranch, entrypoint: 'cli', cwd: world.worktree, branch: 'feature/alpha', prNumbers: [8], prVia: 'branch', firstAt: '2026-11-01T08:00:00.000Z', lastAt: iso(fileTime), ...claudeFile(world.worktree, id.onBranch) },
      { ...none, key: `claude:${id.inWorktree}`, provider: 'claude', sessionId: id.inWorktree, entrypoint: 'sdk-cli', cwd: join(world.worktree, 'sub'), prNumbers: [8], prVia: 'worktree', firstAt: '2026-11-01T07:00:00.000Z', lastAt: iso(fileTime), ...claudeFile(join(world.worktree, 'sub'), id.inWorktree) },
      { ...none, key: `claude:${id.pitview}`, provider: 'claude', sessionId: id.pitview, origin: 'pitview', runId: 31, entrypoint: 'sdk-cli', cwd: join(world.home, 'dev', 'elsewhere'), prNumbers: [9], prVia: 'run', firstAt: '2026-11-01T04:00:00.000Z', lastAt: iso(fileTime), ...claudeFile(join(world.home, 'dev', 'elsewhere'), id.pitview) },
      { ...none, key: `codex:${id.codexClone}`, provider: 'codex', sessionId: id.codexClone, entrypoint: 'codex_exec', cwd: world.clone, branch: 'feature/alpha', title: 'Invented codex thread', titleSource: 'codex', prNumbers: [8], prVia: 'branch', firstAt: '2026-11-02T08:59:00.000Z', lastAt: iso(fileTime), filePath: codexPath(id.codexClone), fileSize: world.sizes[codexPath(id.codexClone)]!, fileMtime: iso(fileTime), scanOffset: 0 },
      { ...none, key: `codex:${id.codexUrl}`, provider: 'codex', sessionId: id.codexUrl, entrypoint: 'codex_exec', cwd: join(world.home, 'dev', 'elsewhere'), branch: 'feature/nine', prNumbers: [9], prVia: 'branch', firstAt: '2026-11-02T08:59:00.000Z', lastAt: iso(fileTime), filePath: codexPath(id.codexUrl), fileSize: world.sizes[codexPath(id.codexUrl)]!, fileMtime: iso(fileTime), scanOffset: 0 },
      { ...none, key: 'hermes:h_alpha', provider: 'hermes', sessionId: 'h_alpha', entrypoint: 'cli', cwd: world.worktree, title: 'Invented hermes session', titleSource: 'hermes', prNumbers: [8], prVia: 'worktree', firstAt: new Date(1793610000 * 1000).toISOString(), lastAt: new Date(1793611000.5 * 1000).toISOString(), filePath: world.paths.hermes, fileSize: hermesSize, fileMtime: iso(fileTime) },
      { ...none, key: 'hermes:h_child', provider: 'hermes', sessionId: 'h_child', entrypoint: 'gui', cwd: world.clone, parentKey: 'hermes:h_alpha', firstAt: new Date(1793612000 * 1000).toISOString(), lastAt: new Date(1793612000 * 1000).toISOString(), filePath: world.paths.hermes, fileSize: hermesSize, fileMtime: iso(fileTime) },
      { ...none, key: 'hermes:hermes_run_1', provider: 'hermes', sessionId: 'hermes_run_1', origin: 'pitview', runId: 32, entrypoint: 'oneshot', title: 'Invented run', titleSource: 'hermes', prNumbers: [9], prVia: 'run', firstAt: new Date(1793613000 * 1000).toISOString(), lastAt: new Date(1793613100 * 1000).toISOString(), filePath: profileDb, fileSize: (await stat(profileDb)).size, fileMtime: iso(fileTime) },
    ]
    const rows = scannerFor(world, store.db, io).list(repo)
    // a Codex row's offset is its first line's end; checked apart from the rest, since the line's length depends on the invented path
    for (const row of rows.filter((record) => record.provider === 'codex')) {
      assert.ok(row.scanOffset !== null && row.scanOffset > codexFirstLine(row.sessionId), row.key)
      row.scanOffset = 0
    }
    const byKey = (a: SessionRecord, b: SessionRecord): number => a.key.localeCompare(b.key)
    assert.deepEqual([...rows].sort(byKey), [...expected].sort(byKey))
    // most recently active first
    assert.deepEqual(rows.map((row) => row.lastAt), [...rows.map((row) => row.lastAt)].sort().reverse())
    // nothing of another repository: no row, and no other repository's PR among the links
    const stored = store.db.prepare('SELECT key, cwd, pr_numbers FROM sessions').all()
    assert.equal(stored.length, expected.length)
    for (const leftOut of [id.sibling, id.elsewhere, id.pending, id.codexOther, 'h_elsewhere']) assert.ok(!stored.some((row) => String(row.key).endsWith(`:${leftOut}`)), leftOut)
    assert.ok(!stored.some((row) => String(row.pr_numbers).includes('99')))
    // judged another repository's: the sibling's and the unrelated folder's Claude sessions, and the other repository's Codex session
    assert.deepEqual({ kept: stats.kept, other: stats.other }, { kept: 9, other: 3 })
  } finally {
    store.close()
  }
}))

test('a session from another repository is not stored, and its file is read once, no further than its head', () => withWorld(async (world, stateDir) => {
  const store = openWorkStore({ stateDir })
  try {
    const { io, reads } = counting()
    await scannerFor(world, store.db, io).scan()
    // the unrelated folder's file is read for where its session started, a 64 KB chunk at most, and never again
    assert.ok((reads.get(world.paths.elsewhere) ?? 0) <= 64 * 1024)
    reads.clear()
    await scannerFor(world, store.db, io).scan()
    assert.equal(reads.has(world.paths.elsewhere), false, 'not read a second time')
    const keys = store.db.prepare('SELECT key FROM sessions').all().map((row) => String(row.key))
    assert.ok(!keys.includes(`claude:${id.sibling}`), 'a sibling folder whose session started outside the repository')
    assert.ok(!keys.includes(`claude:${id.elsewhere}`))
    assert.ok(!keys.includes(`codex:${id.codexOther}`), 'a Codex session of another repository')
    assert.ok(!keys.includes('hermes:h_elsewhere'), 'a Hermes session outside the repository')
    // the same files seen from that other repository's side give it its own two sessions and nothing of this one
    const other = createSessionScanner({ db: store.db, home: world.home, config: () => ({ repo: 'octo-example/orbit-tools', cloneDir: join(world.home, 'dev', 'orbit-tools') }), runs: () => [], prs: () => ({ defaultBranch: 'main', prs: [] }), clock, log: () => {}, io })
    await other.scan()
    assert.deepEqual(other.list('octo-example/orbit-tools').map((row) => row.key).sort(), [`claude:${id.sibling}`, `codex:${id.codexOther}`])
    // with no clone configured, only what names the repository itself is kept: a Codex remote, Pit View's runs, and a session in a checkout whose own remote is the repository; the worktree's sessions are not, as its gitdir names no common folder whose remote could be read
    const { dir: bare, cleanup } = await tempDir()
    try {
      const noClone = openWorkStore({ stateDir: bare })
      const scanner = createSessionScanner({ db: noClone.db, home: world.home, config: () => ({ repo }), runs: () => runs, prs: () => refs, clock, log: () => {}, io })
      await scanner.scan()
      assert.deepEqual(scanner.list(repo).map((row) => row.key).sort(), [`claude:${id.named}`, `claude:${id.pitview}`, `codex:${id.codexClone}`, `codex:${id.codexUrl}`, 'hermes:h_child', 'hermes:hermes_run_1'])
      noClone.close()
    } finally {
      await cleanup()
    }
  } finally {
    store.close()
  }
}))

test('a second scan of unchanged files reads zero bytes, after a restart too, and a grown file is read only from where the last scan stopped', () => withWorld(async (world, stateDir) => {
  const { io, reads, hermesReads, reset } = counting()
  let store = openWorkStore({ stateDir })
  try {
    const first = await scannerFor(world, store.db, io).scan()
    assert.ok(first.bytesRead > 0)
    assert.ok(hermesReads() > 0)
    reset()
    const scanner = scannerFor(world, store.db, io)
    const second = await scanner.scan()
    assert.equal(second.bytesRead, 0)
    assert.deepEqual([...reads], [], 'no session file is read')
    assert.equal(hermesReads(), 0, 'no Hermes database is queried')
    store.close()
    // a new process on the same work store
    store = openWorkStore({ stateDir })
    reset()
    const restarted = await scannerFor(world, store.db, io).scan()
    assert.equal(restarted.bytesRead, 0)
    assert.deepEqual([...reads], [])
    assert.equal(hermesReads(), 0)

    // the named session gains a line: only that line is read, and its new PR joins the links
    const added = jsonl({ type: 'pr-link', sessionId: id.named, prNumber: 8, prRepository: 'octo-example/orbit', timestamp: '2026-11-02T11:00:00.000Z' })
    await appendFile(world.paths.named, added)
    // a Codex rollout grows: nothing past its first line is read
    await appendFile(world.paths.codexClone, jsonl({ type: 'event_msg', payload: { type: 'task_complete' } }))
    const later = new Date('2026-11-02T11:30:00.000Z')
    await utimes(world.paths.named, later, later)
    await utimes(world.paths.codexClone, later, later)
    reset()
    const third = await scannerFor(world, store.db, io).scan()
    assert.deepEqual([...reads], [[world.paths.named, Buffer.byteLength(added)]])
    assert.equal(third.bytesRead, Buffer.byteLength(added))
    const scannerNow = scannerFor(world, store.db, io)
    const named = scannerNow.get(repo, `claude:${id.named}`)
    assert.deepEqual(named?.prNumbers, [7, 8])
    assert.equal(named?.lastAt, later.toISOString())
    assert.equal(named?.scanOffset, world.sizes[world.paths.named]! + Buffer.byteLength(added))
    assert.equal(scannerNow.get(repo, `codex:${id.codexClone}`)?.lastAt, later.toISOString())
  } finally {
    store.close()
  }
}))

test('a line still being written is read again whole once it ends, and a session that names its directory late is kept', () => withWorld(async (world, stateDir) => {
  const store = openWorkStore({ stateDir })
  try {
    const { io, reads, reset } = counting()
    const first = jsonl({ type: 'user', cwd: world.clone, sessionId: id.pending, timestamp: '2026-11-02T09:00:00.000Z' })
    const partial = '{"type":"custom-title","customTitle":"Invented'
    await appendFile(world.paths.pending, first + partial)
    await scannerFor(world, store.db, io).scan()
    const before = scannerFor(world, store.db, io).get(repo, `claude:${id.pending}`)
    assert.equal(before?.cwd, world.clone)
    assert.equal(before?.title, null)
    const offset = before?.scanOffset ?? 0
    assert.equal(offset, world.sizes[world.paths.pending]! + Buffer.byteLength(first))
    const rest = ' late title","sessionId":"x"}\n'
    await appendFile(world.paths.pending, rest)
    reset()
    await scannerFor(world, store.db, io).scan()
    assert.equal(reads.get(world.paths.pending), Buffer.byteLength(partial + rest))
    assert.equal(scannerFor(world, store.db, io).get(repo, `claude:${id.pending}`)?.title, 'Invented late title')
  } finally {
    store.close()
  }
}))

test('a session Pit View forked is recorded with its parent, on a scan that reads no file again, and keeps it', () => withWorld(async (world, stateDir) => {
  const store = openWorkStore({ stateDir })
  try {
    const { io, reads } = counting()
    const key = `claude:${id.pitview}`
    await scannerFor(world, store.db, io).scan()
    const parents = new Map([[key, `claude:${id.named}`]])
    const scanner = createSessionScanner({ db: store.db, home: world.home, config: () => ({ repo, cloneDir: world.clone }), runs: () => runs, prs: () => refs, parents: () => parents, clock, log: () => {}, io })
    assert.equal(scanner.get(repo, key)?.parentKey, null)
    reads.clear()
    await scanner.scan()
    assert.equal(reads.size, 0)
    assert.equal(scanner.get(repo, key)?.parentKey, `claude:${id.named}`)
    parents.clear()
    await scanner.scan()
    assert.equal(scanner.get(repo, key)?.parentKey, `claude:${id.named}`)
  } finally {
    store.close()
  }
}))

test('a build\'s session is recorded as Pit View\'s own, with no run and the PR the build opened, and a build of another repository claims none', () => withWorld(async (world, stateDir) => {
  const store = openWorkStore({ stateDir })
  try {
    const builds = [{ repo, runner: 'claude', sessionId: id.elsewhere, number: 7 }, { repo, runner: 'claude', sessionId: id.onBranch, number: null }, { repo: 'octo-example/other', runner: 'claude', sessionId: id.inWorktree, number: 9 }]
    const scanner = (given: typeof builds) => createSessionScanner({ db: store.db, home: world.home, config: () => ({ repo, cloneDir: world.clone }), runs: () => runs, builds: () => given, prs: () => ({ defaultBranch: 'main', prs: [] }), clock, log: () => {}, io: systemScanIo })
    const read = (session: string) => {
      const record = scanner(builds).get(repo, `claude:${session}`)
      return record === null ? null : [record.origin, record.runId, record.prNumbers, record.prVia]
    }
    await scanner([]).scan()
    assert.deepEqual([read(id.elsewhere), read(id.onBranch)], [null, ['discovered', null, [], null]])
    await scanner(builds).scan()
    // the build's PR is one of its session's, and a build that has opened none adds none
    assert.deepEqual([read(id.elsewhere), read(id.onBranch), read(id.inWorktree)], [['pitview', null, [7], 'run'], ['pitview', null, [], null], ['discovered', null, [], null]])
    // a review run's own session keeps its run
    assert.deepEqual(read(id.pitview), ['pitview', 31, [9], 'run'])
  } finally {
    store.close()
  }
}))

test('a file judged another repository\'s is judged again when it becomes one of Pit View\'s runs or the clone is set, and a file that shrank is read again from its start', () => withWorld(async (world, stateDir) => {
  const store = openWorkStore({ stateDir })
  try {
    const { io } = counting()
    // a Codex session in the worktree that names no remote, scanned before any clone is set: the worktree's own remote cannot be read, as its gitdir names no common folder
    const lateClone = '0190a000-0000-7000-8000-00000000000d'
    const latePath = join(world.home, '.codex', 'sessions', '2026', '11', '02', `rollout-2026-11-02T09-30-00-${lateClone}.jsonl`)
    await writeFile(latePath, jsonl({ timestamp: '2026-11-02T09:30:00.000Z', type: 'session_meta', payload: { id: lateClone, timestamp: '2026-11-02T09:30:00.000Z', cwd: world.worktree, originator: 'codex_exec', git: {} } }))
    const scan = (cloneDir: string | undefined, withRuns: readonly RunRef[]) => createSessionScanner({ db: store.db, home: world.home, config: () => ({ repo, cloneDir }), runs: () => withRuns, prs: () => refs, clock, log: () => {}, io })
    await scan(undefined, runs).scan()
    assert.equal(scan(undefined, runs).get(repo, `codex:${lateClone}`), null)
    await scan(world.clone, runs).scan()
    assert.equal(scan(world.clone, runs).get(repo, `codex:${lateClone}`)?.cwd, world.worktree, 'kept once the clone is set')
    // the sibling's session and another repository's Codex session, unchanged, become this repository's when a run of it takes their ids
    assert.equal(scan(world.clone, runs).get(repo, `claude:${id.sibling}`), null)
    const adopted: RunRef[] = [...runs, { id: 40, repo, runner: 'claude', sessionId: id.sibling, number: 7 }, { id: 41, repo, runner: 'codex', sessionId: id.codexOther, number: 8 }]
    await scan(world.clone, adopted).scan()
    assert.deepEqual([scan(world.clone, adopted).get(repo, `claude:${id.sibling}`)?.origin, scan(world.clone, adopted).get(repo, `claude:${id.sibling}`)?.runId], ['pitview', 40])
    assert.deepEqual(scan(world.clone, adopted).get(repo, `codex:${id.codexOther}`)?.prNumbers, [8])

    // a kept Claude file whose last line was unfinished is replaced by a shorter one that still reaches past the offset read
    const first = jsonl({ type: 'user', cwd: world.clone, sessionId: id.pending, timestamp: '2026-11-02T09:00:00.000Z' }, { type: 'custom-title', customTitle: 'Invented one', sessionId: id.pending })
    const partial = `{"type":"custom-title","customTitle":"${'x'.repeat(400)}`
    await writeFile(world.paths.pending, first + partial)
    await scan(world.clone, runs).scan()
    assert.equal(scan(world.clone, runs).get(repo, `claude:${id.pending}`)?.title, 'Invented one')
    const replaced = jsonl({ type: 'user', cwd: world.clone, sessionId: id.pending, timestamp: '2026-11-02T09:00:00.000Z' }, { type: 'custom-title', customTitle: 'Invented two', sessionId: id.pending, pad: 'y'.repeat(150) })
    assert.ok(Buffer.byteLength(replaced) > Buffer.byteLength(first) && Buffer.byteLength(replaced) < Buffer.byteLength(first + partial))
    await writeFile(world.paths.pending, replaced)
    await scan(world.clone, runs).scan()
    assert.equal(scan(world.clone, runs).get(repo, `claude:${id.pending}`)?.title, 'Invented two')
  } finally {
    store.close()
  }
}))

test('a session in a separate clone of the repository, or in a worktree of that clone, is kept by the clone\'s remote; one in a clone of another repository is not', () => withWorld(async (world, stateDir) => {
  // a second clone of the same repository, its own worktree, and a clone of another repository, written as git writes them
  const copy = join(world.home, 'src', 'orbit-copy')
  const copyWorktree = join(world.home, 'src', 'orbit-copy-fix')
  const tools = join(world.home, 'dev', 'orbit-tools')
  await mkdir(join(copy, '.git', 'worktrees', 'fix'), { recursive: true })
  await writeFile(join(copy, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(copy, '.git', 'config'), '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:octo-example/orbit.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n')
  await writeFile(join(copy, '.git', 'worktrees', 'fix', 'HEAD'), 'ref: refs/heads/feature/nine\n')
  await writeFile(join(copy, '.git', 'worktrees', 'fix', 'commondir'), '../..\n')
  await mkdir(copyWorktree, { recursive: true })
  await writeFile(join(copyWorktree, '.git'), `gitdir: ${join(copy, '.git', 'worktrees', 'fix')}\n`)
  await mkdir(join(tools, '.git'), { recursive: true })
  await writeFile(join(tools, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(tools, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/octo-example/orbit-tools.git\n')
  const inCopy = 'c0000000-0000-4000-8000-000000000011'
  const inCopyWorktree = 'c0000000-0000-4000-8000-000000000012'
  // a session whose directory is gone, under the separate clone, which is still there
  const inGone = 'c0000000-0000-4000-8000-000000000013'
  const gone = join(copy, '.claude', 'worktrees', 'removed')
  const claudePath = (cwd: string, session: string): string => join(world.home, '.claude', 'projects', claudeProjectName(cwd), `${session}.jsonl`)
  for (const [cwd, session, branch] of [[join(copy, 'src'), inCopy, 'feature/seven'], [copyWorktree, inCopyWorktree, 'feature/nine'], [gone, inGone, 'feature/gone']] as const) {
    await mkdir(join(claudePath(cwd, session), '..'), { recursive: true })
    await writeFile(claudePath(cwd, session), jsonl({ type: 'user', cwd, gitBranch: branch, sessionId: session, timestamp: '2026-11-02T09:00:00.000Z' }))
  }
  const hermesDb = join(world.home, '.hermes', 'profiles', 'pitview', 'state.db')
  const db = new DatabaseSync(hermesDb)
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('h_copy', 'cli', copy, null, null, 'Invented copy session', 1793614000, null, null)
  // a session on another volume, which is never looked at: a drive that does not answer would hold the read forever
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('h_volume', 'cli', '/invented-volume/orbit', null, null, 'Invented volume session', 1793614000, null, null)
  db.close()
  const store = openWorkStore({ stateDir })
  try {
    const { io: base } = counting()
    const small: string[] = []
    const io: ScanIo = { ...base, readSmall: (path) => {
      small.push(path)
      return base.readSmall(path)
    } }
    const scanner = scannerFor(world, store.db, io)
    await scanner.scan()
    const keys = scanner.list(repo).map((row) => row.key)
    for (const key of [`claude:${inCopy}`, `claude:${inCopyWorktree}`, `claude:${inGone}`, 'hermes:h_copy']) assert.ok(keys.includes(key), key)
    assert.deepEqual(scanner.get(repo, `claude:${inCopyWorktree}`)?.prNumbers, [9], 'linked by its branch')
    // the clone of another repository keeps nothing here, though its folder's name starts like the clone's
    assert.ok(!keys.includes(`claude:${id.sibling}`))
    assert.ok(!keys.includes('hermes:h_volume'))
    assert.deepEqual(small.filter((path) => !path.startsWith(`${world.home}/`)), [], 'no git file outside the home folder is read')
  } finally {
    store.close()
  }
}))

test('the configured clone counts only while its own remote is the repository: after the repository setting changes, its sessions are not the new repository\'s', () => withWorld(async (world, stateDir) => {
  const store = openWorkStore({ stateDir })
  try {
    const { io } = counting()
    // the setting now names another repository, and cloneDir still names this clone
    const moved = createSessionScanner({ db: store.db, home: world.home, config: () => ({ repo: 'octo-example/elsewhere', cloneDir: world.clone }), runs: () => [], prs: () => refs, clock, log: () => {}, io })
    await moved.scan()
    assert.deepEqual(moved.list('octo-example/elsewhere'), [])
    // and the clone's own repository still has them
    const own = scannerFor(world, store.db, io)
    await own.scan()
    assert.ok(own.get(repo, `claude:${id.named}`) !== null)
  } finally {
    store.close()
  }
}))

test('a checkout nested in one of the clone\'s places is judged by its own remote: a clone or submodule of another repository is not kept, a nested clone of this one is', () => withWorld(async (world, stateDir) => {
  // a clone of another repository inside the worktree, a submodule of the clone pointing into its git folder, and a clone of this repository nested in the clone
  const nestedOther = join(world.worktree, 'vendor', 'lib')
  await mkdir(join(nestedOther, '.git'), { recursive: true })
  await writeFile(join(nestedOther, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(nestedOther, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/octo-example/library.git\n')
  const submodule = join(world.clone, 'modules', 'theme')
  await mkdir(join(world.clone, '.git', 'modules', 'theme'), { recursive: true })
  await writeFile(join(world.clone, '.git', 'modules', 'theme', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(world.clone, '.git', 'modules', 'theme', 'config'), '[remote "origin"]\n\turl = git@github.com:octo-example/theme.git\n')
  await mkdir(submodule, { recursive: true })
  await writeFile(join(submodule, '.git'), 'gitdir: ../../.git/modules/theme\n')
  const nestedSame = join(world.clone, 'scratch', 'copy')
  await mkdir(join(nestedSame, '.git'), { recursive: true })
  await writeFile(join(nestedSame, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(nestedSame, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/octo-example/orbit\n')
  const sessions = { inNestedOther: 'c0000000-0000-4000-8000-000000000041', inSubmodule: 'c0000000-0000-4000-8000-000000000042', inNestedSame: 'c0000000-0000-4000-8000-000000000043' }
  const codexNested = '0190a000-0000-7000-8000-000000000041'
  for (const [cwd, session] of [[join(nestedOther, 'src'), sessions.inNestedOther], [submodule, sessions.inSubmodule], [nestedSame, sessions.inNestedSame]] as const) {
    const path = join(world.home, '.claude', 'projects', claudeProjectName(cwd), `${session}.jsonl`)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, jsonl({ type: 'user', cwd, gitBranch: 'feature/alpha', sessionId: session, timestamp: '2026-11-02T09:00:00.000Z' }))
  }
  await writeFile(join(world.home, '.codex', 'sessions', '2026', '11', '02', `rollout-2026-11-02T11-00-00-${codexNested}.jsonl`), jsonl({ timestamp: '2026-11-02T11:00:00.000Z', type: 'session_meta', payload: { id: codexNested, timestamp: '2026-11-02T11:00:00.000Z', cwd: nestedOther, originator: 'codex_exec', git: { branch: 'feature/alpha' } } }))
  const store = openWorkStore({ stateDir })
  try {
    const { io, reads, reset } = counting()
    const scanner = scannerFor(world, store.db, io)
    await scanner.scan()
    assert.equal(scanner.get(repo, `claude:${sessions.inNestedOther}`), null, 'a clone of another repository inside the worktree')
    assert.equal(scanner.get(repo, `claude:${sessions.inSubmodule}`), null, 'a submodule of another repository')
    assert.equal(scanner.get(repo, `codex:${codexNested}`), null, 'a Codex session in the nested clone')
    assert.ok(scanner.get(repo, `claude:${sessions.inNestedSame}`) !== null, 'a nested clone of this repository')
    assert.deepEqual(scanner.get(repo, `claude:${id.inWorktree}`)?.prNumbers, [8], 'a plain folder of the worktree is still the worktree')
    // judged again on every scan with nothing read, since they lie inside a place
    reset()
    await scannerFor(world, store.db, io).scan()
    assert.deepEqual([...reads], [])
  } finally {
    store.close()
  }
}))

test('a session judged another repository\'s is kept once a worktree of the clone is registered where it started, with nothing else read', () => withWorld(async (world, stateDir) => {
  const beta = join(world.home, 'worktrees', 'beta')
  await mkdir(beta, { recursive: true })
  const claudeId = 'c0000000-0000-4000-8000-000000000021'
  const codexId = '0190a000-0000-7000-8000-000000000021'
  const claudePath = join(world.home, '.claude', 'projects', claudeProjectName(beta), `${claudeId}.jsonl`)
  const codexPath = join(world.home, '.codex', 'sessions', '2026', '11', '02', `rollout-2026-11-02T10-00-00-${codexId}.jsonl`)
  await mkdir(join(claudePath, '..'), { recursive: true })
  await writeFile(claudePath, jsonl({ type: 'user', cwd: beta, sessionId: claudeId, timestamp: '2026-11-02T10:00:00.000Z' }))
  await writeFile(codexPath, jsonl({ timestamp: '2026-11-02T10:00:00.000Z', type: 'session_meta', payload: { id: codexId, timestamp: '2026-11-02T10:00:00.000Z', cwd: beta, originator: 'codex_exec', git: {} } }))
  const store = openWorkStore({ stateDir })
  try {
    const { io, reads, reset } = counting()
    await scannerFor(world, store.db, io).scan()
    assert.equal(scannerFor(world, store.db, io).get(repo, `claude:${claudeId}`), null)
    assert.equal(scannerFor(world, store.db, io).get(repo, `codex:${codexId}`), null)
    // the same clone, a worktree registered at that directory
    await mkdir(join(world.clone, '.git', 'worktrees', 'beta'), { recursive: true })
    await writeFile(join(world.clone, '.git', 'worktrees', 'beta', 'gitdir'), `${join(beta, '.git')}\n`)
    await writeFile(join(world.clone, '.git', 'worktrees', 'beta', 'HEAD'), 'ref: refs/heads/feature/nine\n')
    reset()
    const scanner = scannerFor(world, store.db, io)
    await scanner.scan()
    assert.equal(scanner.get(repo, `claude:${claudeId}`)?.cwd, beta)
    assert.deepEqual(scanner.get(repo, `codex:${codexId}`)?.prNumbers, [9])
    // and Codex's small title index, read again for the newly kept Codex session's title
    assert.deepEqual([...reads.keys()].sort(), [claudePath, codexPath, join(world.home, '.codex', 'session_index.jsonl')].sort(), 'only the two files judged again are read')
  } finally {
    store.close()
  }
}))

test('a Codex session kept after its title line was read still gets its title, in the same process and after a restart', () => withWorld(async (world, stateDir) => {
  const late = '0190a000-0000-7000-8000-00000000000e'
  const latePath = join(world.home, '.codex', 'sessions', '2026', '11', '03', `rollout-2026-11-03T09-00-00-${late}.jsonl`)
  await appendFile(join(world.home, '.codex', 'session_index.jsonl'), jsonl({ id: late, thread_name: 'Invented late thread', updated_at: '2026-11-03T09:00:00.000Z' }))
  const store = openWorkStore({ stateDir })
  try {
    const { io } = counting()
    const scanner = scannerFor(world, store.db, io)
    await scanner.scan()
    await mkdir(join(latePath, '..'), { recursive: true })
    await writeFile(latePath, jsonl({ timestamp: '2026-11-03T09:00:00.000Z', type: 'session_meta', payload: { id: late, timestamp: '2026-11-03T09:00:00.000Z', cwd: world.clone, originator: 'codex_exec', git: {} } }))
    await scanner.scan()
    assert.equal(scanner.get(repo, `codex:${late}`)?.title, 'Invented late thread')
    // a new process, whose first read of the index starts past that line
    store.db.exec(`DELETE FROM sessions WHERE key = 'codex:${late}'`)
    store.db.prepare('DELETE FROM session_files WHERE path = ?').run(latePath)
    const restarted = scannerFor(world, store.db, io)
    await restarted.scan()
    assert.equal(restarted.get(repo, `codex:${late}`)?.title, 'Invented late thread')
  } finally {
    store.close()
  }
}))

test('a git config\'s remotes are the url of each remote section, unquoted, and nothing else', () => {
  const config = [
    '[core]',
    '\turl = https://github.com/octo-example/orbit.git',
    '[remote "origin"]',
    '\turl = "https://github.com/octo-example/orbit.git"',
    '\tpushurl = https://github.com/octo-example/elsewhere.git',
    '\tfetch = +refs/heads/*:refs/remotes/origin/*',
    '[remote "fork"]',
    '\tURL = git@github.com:someone/orbit.git ; a comment',
    '[submodule "vendor"]',
    '\turl = https://github.com/octo-example/orbit.git',
    '# url = https://github.com/octo-example/commented.git',
  ].join('\n')
  assert.deepEqual(remoteUrls(config), ['https://github.com/octo-example/orbit.git', 'git@github.com:someone/orbit.git'])
  // a repository whose only mention of the tracked one is a submodule names some other repository
  assert.deepEqual(remoteUrls('[remote "origin"]\n\turl = https://github.com/octo-example/orbit-tools.git\n[submodule "orbit"]\n\turl = https://github.com/octo-example/orbit.git\n'), ['https://github.com/octo-example/orbit-tools.git'])
})

test('no git file is read through a link or a git pointer that leads out of the home folder', () => withWorld(async (world, stateDir) => {
  // a clone of the repository outside the home folder, reached from inside it by a link, and a checkout whose .git file points out of the home folder
  const { dir: outside, cleanup } = await tempDir()
  try {
    const away = join(outside, 'orbit-away')
    await mkdir(join(away, '.git'), { recursive: true })
    await writeFile(join(away, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(away, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/octo-example/orbit.git\n')
    const linked = join(world.home, 'linked')
    await symlink(away, linked)
    const pointer = join(world.home, 'pointer')
    await mkdir(pointer, { recursive: true })
    await writeFile(join(pointer, '.git'), `gitdir: ${join(away, '.git')}\n`)
    const viaLink = 'c0000000-0000-4000-8000-000000000031'
    const viaPointer = 'c0000000-0000-4000-8000-000000000032'
    for (const [cwd, session] of [[join(linked, 'src'), viaLink], [pointer, viaPointer]] as const) {
      const path = join(world.home, '.claude', 'projects', claudeProjectName(cwd), `${session}.jsonl`)
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, jsonl({ type: 'user', cwd, sessionId: session, timestamp: '2026-11-02T09:00:00.000Z' }))
    }
    const store = openWorkStore({ stateDir })
    try {
      const { io: base } = counting()
      const small: string[] = []
      const io: ScanIo = { ...base, readSmall: (path) => {
        small.push(path)
        return base.readSmall(path)
      } }
      const scanner = scannerFor(world, store.db, io)
      await scanner.scan()
      assert.equal(scanner.get(repo, `claude:${viaLink}`), null)
      assert.equal(scanner.get(repo, `claude:${viaPointer}`), null)
      assert.deepEqual(small.filter((path) => path.startsWith(linked) || path.startsWith(outside)), [], 'nothing through the link or the pointer')
      // the pointer file itself, inside the home folder, is read
      assert.ok(small.includes(join(pointer, '.git')))
    } finally {
      store.close()
    }
  } finally {
    await cleanup()
  }
}))

test('a remote names the repository only on github.com', () => {
  for (const url of ['git@github.com:octo-example/orbit.git', 'https://github.com/octo-example/orbit', 'https://github.com/Octo-Example/Orbit.git/', 'ssh://git@github.com/octo-example/orbit.git', 'https://someone@github.com/octo-example/orbit.git']) assert.ok(urlNamesRepo(url, repo), url)
  for (const url of ['https://git.example.com/octo-example/orbit', 'git@gitlab.com:octo-example/orbit.git', 'https://github.com/octo-example/orbit-tools', 'https://github.com/other/octo-example/orbit', 'https://notgithub.com/octo-example/orbit']) assert.ok(!urlNamesRepo(url, repo), url)
})

test('the clone and its worktrees are read from git\'s own files', () => withWorld(async (world) => {
  assert.deepEqual(await worktreesOf(systemScanIo, world.clone), [{ path: world.clone, branch: 'main' }, { path: world.worktree, branch: 'feature/alpha' }])
  assert.deepEqual(await worktreesOf(systemScanIo, join(world.home, 'missing')), [{ path: join(world.home, 'missing'), branch: null }])
}))

test('PR links take the strongest rank that finds any (prLink, branch, worktree, then run), keep what a weaker rank cannot see, and never link the primary branch', () => {
  const blank = { prLinks: [], branch: null, cwd: null, prNumbers: [], prVia: null }
  const alpha = { path: '/invented/alpha', branch: 'feature/alpha' }
  assert.deepEqual(linkPrs({ ...blank, prLinks: [9], branch: 'feature/alpha' }, [7], refs, alpha), { prNumbers: [9], prVia: 'prLink' })
  // a matching branch ranks above a Pit View run, so a resumed session on another PR's branch links to that branch's PR
  assert.deepEqual(linkPrs({ ...blank, branch: 'feature/alpha' }, [7], refs, alpha), { prNumbers: [8], prVia: 'branch' })
  assert.deepEqual(linkPrs({ ...blank, branch: 'feature/nine' }, [], refs, alpha), { prNumbers: [9], prVia: 'branch' })
  assert.deepEqual(linkPrs({ ...blank, branch: 'main' }, [7], refs, alpha), { prNumbers: [8], prVia: 'worktree' })
  assert.deepEqual(linkPrs({ ...blank, branch: 'main' }, [7], refs, null), { prNumbers: [7], prVia: 'run' })
  assert.deepEqual(linkPrs({ ...blank, branch: 'main' }, [], { ...refs, prs: [...refs.prs, { number: 5, headRef: 'main' }] }, null), { prNumbers: [], prVia: null })
  // a PR gone from the cache keeps its link; the same rank adds; a stronger one replaces
  assert.deepEqual(linkPrs({ ...blank, branch: 'feature/nine', prNumbers: [9], prVia: 'branch' }, [], { defaultBranch: 'main', prs: [] }, null), { prNumbers: [9], prVia: 'branch' })
  assert.deepEqual(linkPrs({ ...blank, branch: 'feature/nine', prNumbers: [4], prVia: 'branch' }, [], refs, null), { prNumbers: [4, 9], prVia: 'branch' })
  assert.deepEqual(linkPrs({ ...blank, prLinks: [3], prNumbers: [4], prVia: 'branch' }, [], refs, null), { prNumbers: [3], prVia: 'prLink' })
  assert.deepEqual(linkPrs({ ...blank, branch: 'feature/nine', prNumbers: [3], prVia: 'prLink' }, [], refs, null), { prNumbers: [3], prVia: 'prLink' })
})

test('Claude and Codex sessions classified as another repository are reconsidered when their checkout remote later changes to the tracked repository', () => withWorld(async (world, stateDir) => {
  const store = openWorkStore({ stateDir })
  try {
    const ext = join(world.home, 'dev', 'switched-repo')
    await mkdir(join(ext, '.git'), { recursive: true })
    await writeFile(join(ext, '.git', 'HEAD'), 'ref: refs/heads/feature/nine\n')
    await writeFile(join(ext, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:other-org/unrelated.git\n')
    const claudeId = '11111111-1111-4111-8111-111111111199'
    const codexId = '22222222-2222-4222-8222-222222222299'
    const claudeDir = join(world.home, '.claude', 'projects', claudeProjectName(ext))
    await mkdir(claudeDir, { recursive: true })
    await writeFile(join(claudeDir, `${claudeId}.jsonl`), `${JSON.stringify({ timestamp: '2026-11-02T10:00:00.000Z', cwd: ext, gitBranch: 'feature/nine', type: 'user', message: { content: 'Switch test' } })}\n`)
    const codexDir = join(world.home, '.codex', 'sessions', '2026', '11', '02')
    await mkdir(codexDir, { recursive: true })
    await writeFile(join(codexDir, `rollout-2026-11-02T10-00-00-${codexId}.jsonl`), `${JSON.stringify({ timestamp: '2026-11-02T10:00:00.000Z', type: 'session_meta', payload: { id: codexId, cwd: ext, git: { branch: 'feature/nine' } } })}\n`)

    const scanner = scannerFor(world, store.db, systemScanIo)
    await scanner.scan()
    assert.equal(scanner.list(repo).some((row) => row.key === `claude:${claudeId}` || row.key === `codex:${codexId}`), false)

    // change the checkout's remote to the tracked repository (still outside configured clone/worktrees and not a Pit View run)
    await writeFile(join(ext, '.git', 'config'), `[remote "origin"]\n\turl = git@github.com:${repo}.git\n`)
    await scanner.scan()
    const keys = new Set(scanner.list(repo).map((row) => row.key))
    assert.equal(keys.has(`claude:${claudeId}`), true)
    assert.equal(keys.has(`codex:${codexId}`), true)
  } finally {
    store.close()
  }
}))

test('an unchanged Hermes database is reconsidered when a new Pit View run associates one of its sessions with the tracked repository', () => withWorld(async (world, stateDir) => {
  const store = openWorkStore({ stateDir })
  try {
    const dynamicRuns: RunRef[] = [...runs]
    const scanner = createSessionScanner({ db: store.db, home: world.home, config: () => ({ repo, cloneDir: world.clone }), runs: () => dynamicRuns, prs: () => refs, clock, log: () => {}, io: systemScanIo })
    await scanner.scan()
    // h_elsewhere lives in world.paths.hermes with cwd outside the repo, so the first scan excludes it
    assert.equal(scanner.get(repo, 'hermes:h_elsewhere'), null)
    // a new Pit View run associates h_elsewhere with the tracked repo without touching state.db
    dynamicRuns.push({ id: 99, repo, number: 8, runner: 'hermes', sessionId: 'h_elsewhere' })
    await scanner.scan()
    const found = scanner.get(repo, 'hermes:h_elsewhere')
    assert.ok(found !== null)
    assert.equal(found.runId, 99)
    assert.equal(found.origin, 'pitview')
  } finally {
    store.close()
  }
}))

test('GET /api/sessions answers the repository\'s sessions with paths written with ~, and GET /api/sessions/{key} one of them', () => withWorld(async (world) => {
  const configDir = join(world.home, '.config', 'pit-view')
  const configPath = join(configDir, 'config.json')
  await mkdir(configDir, { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo, viewer: scenario.viewer, cloneDir: world.clone }))
  await mkdir(join(world.home, 'public'), { recursive: true })
  await writeFile(join(world.home, 'public', 'index.html'), '<!doctype html>\n<html><head><title>fixture</title></head><body></body></html>\n')
  const time = fakeTime()
  const server = await startServer({
    home: world.home,
    port: 0,
    runner: fixtureRunner().runner,
    clock: time.clock,
    timers: time.timers,
    timeZone: scenario.timeZone,
    configPath,
    cachePath: join(world.home, '.local', 'state', 'pit-view', 'cache.sqlite'),
    stateDir: join(world.home, '.local', 'state', 'pit-view'),
    publicDir: join(world.home, 'public'),
    launch: fakeLaunch().deps,
    log: () => {},
    pageSize: scenario.pageSize,
  })
  try {
    const answer = await ask(server.port, 'GET', '/api/sessions')
    assert.equal(answer.status, 200)
    const body = JSON.parse(answer.body) as { repo: string, scannedAt: string | null, sessions: { key: string, cwd: string | null, file: { path: string } | null, prNumbers: number[], prVia: string | null }[] }
    assert.equal(body.repo, repo)
    assert.equal(typeof body.scannedAt, 'string')
    // the cache holds no runs and no PRs of these branches here: what is kept is what lies in the clone and its worktree, and what names the repository
    assert.deepEqual(body.sessions.map((session) => session.key).sort(), [`claude:${id.inWorktree}`, `claude:${id.named}`, `claude:${id.onBranch}`, `codex:${id.codexClone}`, `codex:${id.codexUrl}`, 'hermes:h_alpha', 'hermes:h_child'].sort())
    const named = body.sessions.find((session) => session.key === `claude:${id.named}`)
    assert.equal(named?.cwd, '~/dev/orbit')
    assert.equal(named?.file?.path, `~/.claude/projects/${claudeProjectName(world.clone)}/${id.named}.jsonl`)
    assert.deepEqual([named?.prNumbers, named?.prVia], [[7], 'prLink'])
    assert.ok(!answer.body.includes(world.home), 'no path is answered whole')
    const one = await ask(server.port, 'GET', `/api/sessions/${encodeURIComponent(`claude:${id.named}`)}`)
    assert.equal(one.status, 200)
    assert.deepEqual(JSON.parse(one.body), named)
    assert.equal((await ask(server.port, 'GET', `/api/sessions/claude:${id.named}`)).status, 200)
    assert.equal((await ask(server.port, 'GET', `/api/sessions/claude:${id.sibling}`)).status, 404)
    assert.equal((await ask(server.port, 'GET', '/api/sessions/%E0%A4%A')).status, 404)
  } finally {
    await server.close()
  }
}))

test('a work store that cannot be opened leaves Pit View running and the sessions routes answering why', () => withWorld(async (world) => {
  const stateDir = join(world.home, '.local', 'state', 'pit-view')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'work.sqlite'), 'invented text, not a database\n'.repeat(10))
  const configPath = join(world.home, '.config', 'pit-view', 'config.json')
  await mkdir(join(configPath, '..'), { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo, viewer: scenario.viewer }))
  const time = fakeTime()
  const logs: string[] = []
  const server = await startServer({ home: world.home, port: 0, runner: fixtureRunner().runner, clock: time.clock, timers: time.timers, timeZone: scenario.timeZone, configPath, cachePath: join(stateDir, 'cache.sqlite'), stateDir, publicDir: join(world.home, 'public'), launch: fakeLaunch().deps, log: (line) => logs.push(line), pageSize: scenario.pageSize })
  try {
    const answer = await ask(server.port, 'GET', '/api/sessions')
    assert.equal(answer.status, 503)
    assert.match(JSON.parse(answer.body).error, /work store cannot be opened/)
    assert.equal((await ask(server.port, 'GET', '/api/view')).status, 200)
    assert.ok(logs.some((line) => line.startsWith('sessions: the work store cannot be opened')))
  } finally {
    await server.close()
  }
}))

test('rescanned answers only from a scan begun after it was asked, and throws when that scan fails, where list answers from the last one', async () => {
  const { dir: home, cleanup } = await tempDir()
  const held = Promise.withResolvers<void>()
  let scans = 0
  let broken = false
  const io: ScanIo = { ...systemScanIo, list: async (dir) => {
    if (dir === join(home, '.claude', 'projects')) {
      scans += 1
      if (scans === 1) await held.promise
      if (broken) throw new Error('the folder cannot be read')
    }
    return systemScanIo.list(dir)
  } }
  const service = startSessions({ open: () => openWorkStore({ stateDir: home }), home, config: () => ({ repo }), runs: () => [], prs: () => ({ defaultBranch: 'main', prs: [] }), clock: { now: () => 0 }, log: () => {}, io })
  try {
    // the scan at start is under way, and is not the one that answers
    const asked = service.rescanned(repo)
    held.resolve()
    assert.deepEqual(await asked, [])
    assert.equal(scans, 2)
    broken = true
    assert.deepEqual((await service.list(repo)).sessions, [])
    await assert.rejects(service.rescanned(repo), /cannot be read/)
  } finally {
    await service.close()
    await cleanup()
  }
})

test('rescanned throws when the real readers meet something that is there and cannot be read, in every source, and list goes on without it; what is only missing is no failure', async () => {
  const { dir: home, cleanup } = await tempDir()
  const clone = join(home, 'dev', 'orbit')
  const folder = join(home, '.claude', 'projects', 'invented')
  const day = join(home, '.codex', 'sessions', '2026', '11', '02')
  const profile = join(home, '.hermes', 'profiles', 'reviews')
  const session = 'c0000000-0000-4000-8000-000000000041'
  await mkdir(join(clone, '.git', 'worktrees', 'run-1'), { recursive: true })
  await writeFile(join(clone, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(clone, '.git', 'config'), `[remote "origin"]\n\turl = https://github.com/${repo}.git\n`)
  await writeFile(join(clone, '.git', 'worktrees', 'run-1', 'gitdir'), `${join(home, 'gone', '.git')}\n`)
  const service = startSessions({ open: () => openWorkStore({ stateDir: home }), home, config: () => ({ repo, cloneDir: clone }), runs: () => [], prs: () => ({ defaultBranch: 'main', prs: [] }), clock: { now: () => 0 }, log: () => {} })
  try {
    // no agent has a folder yet, and a linked worktree's own folder is gone
    assert.deepEqual(await service.rescanned(repo), [])
    await mkdir(folder, { recursive: true })
    await mkdir(day, { recursive: true })
    await mkdir(profile, { recursive: true })
    await writeFile(join(home, '.claude', 'projects', '.DS_Store'), '')
    await writeFile(join(folder, `${session}.jsonl`), `${JSON.stringify({ type: 'user', cwd: clone, timestamp: '2026-11-02T09:00:00.000Z' })}\n`)
    // a database with no sessions table holds no session
    new DatabaseSync(join(home, '.hermes', 'state.db')).close()
    assert.deepEqual((await service.rescanned(repo)).map((found) => found.sessionId), [session])
    for (const path of [join(home, '.claude', 'projects'), folder, join(home, '.codex', 'sessions'), day, join(home, '.hermes', 'profiles'), profile, join(clone, '.git', 'config'), join(clone, '.git', 'worktrees'), join(clone, '.git', 'worktrees', 'run-1', 'gitdir')]) {
      const { mode } = await stat(path)
      await chmod(path, 0o000)
      try {
        await assert.rejects(service.rescanned(repo), /the scan could not read ~\/.*EACCES/, path)
        // every other read goes on with what the scans have found
        assert.deepEqual((await service.list(repo)).sessions.map((found) => found.sessionId), [session], path)
      } finally {
        await chmod(path, mode)
      }
      assert.equal((await service.rescanned(repo)).length, 1, path)
    }
    await chmod(folder, 0o600)
    await assert.rejects(service.rescanned(repo), /could not read .*EACCES/, 'names without their times')
    await chmod(folder, 0o700)
    await writeFile(join(profile, 'state.db'), 'not a database, and long enough to be read as one'.repeat(20))
    await assert.rejects(service.rescanned(repo), /could not read ~\/\.hermes\/profiles\/reviews\/state\.db/)
  } finally {
    await service.close()
    await cleanup()
  }
})

test('rescanned gives a Hermes session with no recorded activity no last activity, since its start says nothing of a resume; list still shows its start', async () => {
  const { dir: home, cleanup } = await tempDir()
  await mkdir(join(home, '.hermes'), { recursive: true })
  const db = new DatabaseSync(join(home, '.hermes', 'state.db'))
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at REAL NOT NULL, last_activity_at REAL)')
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?), (?, ?, ?)').run('h_unknown', 1793614000, null, 'h_known', 1793614000, 1793617600)
  db.close()
  const runs = ['h_unknown', 'h_known'].map((sessionId, index) => ({ id: index + 1, repo, runner: 'hermes', sessionId, number: 7 }))
  const service = startSessions({ open: () => openWorkStore({ stateDir: home }), home, config: () => ({ repo }), runs: () => runs, prs: () => ({ defaultBranch: 'main', prs: [] }), clock: { now: () => 0 }, log: () => {} })
  try {
    const times = (sessions: readonly { sessionId: string, lastAt: string | null }[]) => Object.fromEntries(sessions.map(({ sessionId, lastAt }) => [sessionId, lastAt === null ? null : Date.parse(lastAt) / 1000]))
    assert.deepEqual(times(await service.rescanned(repo)), { h_unknown: null, h_known: 1793617600 })
    assert.deepEqual(times((await service.list(repo)).sessions), { h_unknown: 1793614000, h_known: 1793617600 })
  } finally {
    await service.close()
    await cleanup()
  }
})
