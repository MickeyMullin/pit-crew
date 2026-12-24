// src/sessions.ts
// the session scanners (section 14 of DESIGN.md, The session scanners): every Claude, Codex, and Hermes session on the machine whose repository is the tracked one, read from the agents' own files into the work store's sessions table, incrementally by each file's size and offset, and linked to its PRs
import type { Stats } from 'node:fs'
import { lstat, open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Clock } from './config.ts'

export type Provider = 'claude' | 'codex' | 'hermes'
export type SessionOrigin = 'discovered' | 'pitview'
// how a session's PRs were found, strongest first: a pr-link record in its own file, the Pit View run it belongs to, its branch equal to a PR's head ref, and its working directory inside a worktree of a PR's head ref
export type PrVia = 'prLink' | 'run' | 'branch' | 'worktree'
export type TitleSource = 'custom' | 'ai' | 'codex' | 'hermes'

export type SessionRecord = {
  key: string
  provider: Provider
  sessionId: string
  origin: SessionOrigin
  entrypoint: string | null
  cwd: string | null
  repo: string
  branch: string | null
  title: string | null
  titleSource: TitleSource | null
  prNumbers: number[]
  prVia: PrVia | null
  prLinks: number[]
  parentKey: string | null
  runId: number | null
  firstAt: string | null
  lastAt: string | null
  filePath: string | null
  fileSize: number | null
  fileMtime: string | null
  scanOffset: number | null
}

// what a scan is told of Pit View's own runs: a session whose id is one of these is recorded as origin pitview
export type RunRef = { id: number, repo: string, runner: string, sessionId: string | null, number: number }
// the same of a build of a work item (section 13 of DESIGN.md, Builds), which is no run of the cache: its session is Pit View's own, with no run id, and number is the PR it opened, null while there is none
export type BuildRef = { repo: string, runner: string, sessionId: string | null, number: number | null }
// the PRs a session may be linked to, open and recently closed, with the repository's primary branch, which never links one
export type PrRefs = { defaultBranch: string | null, prs: readonly { number: number, headRef: string }[] }

export type FileStat = { size: number, mtimeMs: number }
export type HermesRow = { id: string, source: string | null, cwd: string | null, gitBranch: string | null, gitRepoRoot: string | null, title: string | null, startedAt: number | null, lastActivityAt: number | null, parentId: string | null }

// the file system as a scan uses it; tests count the bytes read through it. Each answers with nothing only for what is not there, and throws for what is there and cannot be read, which a scan goes on past and reports (ScanStats, unread)
export type ScanIo = {
  // a folder's entries, none when it is missing
  list: (dir: string) => Promise<string[]>
  // a regular file's size and modification time, null for anything else
  stat: (path: string) => Promise<FileStat | null>
  // up to length bytes of a session file from position
  read: (path: string, position: number, length: number) => Promise<Buffer>
  // a small file of git's own, whole, or null
  readSmall: (path: string) => Promise<string | null>
  // the path with every link resolved, or null
  realpath: (path: string) => Promise<string | null>
  // what is at the path itself, a link never followed: a link, something else, or null for nothing there
  kind: (path: string) => Promise<'link' | 'other' | null>
  // the sessions of a Hermes state.db, opened read only, or null when it has no sessions table
  hermes: (path: string) => HermesRow[] | null
}

// unread is what was there and could not be read, so a session it holds may be missing, or shown as an earlier scan found it
export type ScanStats = { files: number, bytesRead: number, kept: number, other: number, hermesReads: number, unread: { path: string, why: string }[] }

export type SessionScannerOptions = {
  db: DatabaseSync
  home: string
  config: () => { repo: string, cloneDir?: string | undefined }
  runs: () => readonly RunRef[]
  // the sessions of the builds of work items; none when left out
  builds?: () => readonly BuildRef[]
  prs: () => PrRefs
  // the parent of each session Pit View forked, by the fork's key (src/deliverystore.ts); none when left out
  parents?: () => ReadonlyMap<string, string>
  clock: Clock
  log: (line: string) => void
  io?: ScanIo
}

export type SessionScanner = {
  // one scan; a call while one runs joins it
  scan: () => Promise<ScanStats>
  // settles when no scan is running
  idle: () => Promise<void>
  // when the last scan finished, null before the first
  lastScanAt: () => number | null
  // the repository's sessions, most recently active first
  list: (repo: string) => SessionRecord[]
  get: (repo: string, key: string) => SessionRecord | null
}

const chunkBytes = 1 << 20
// a file's head, read only to learn where its session started, a smaller chunk at a time
const headChunkBytes = 64 << 10
// a Claude file that names no working directory within this many bytes is not a session of any repository
const claudeHeadLimit = 1 << 20
// a Codex rollout whose first line is longer than this is not read further
const codexLineLimit = 4 << 20
// Codex's title index is read again from its start for a newly kept session only while it is no larger than this
const indexRereadLimit = 1 << 20

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value : null
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const iso = (ms: number): string => new Date(ms).toISOString()
const epochIso = (seconds: number | null): string | null => seconds === null || !Number.isFinite(seconds) ? null : iso(seconds * 1000)
const later = (a: string | null, b: string | null): string | null => a === null ? b : b === null ? a : (Date.parse(b) > Date.parse(a) ? b : a)
const earlier = (a: string | null, b: string | null): string | null => a === null ? b : b === null ? a : (Date.parse(b) < Date.parse(a) ? b : a)
const mtimeOf = (file: FileStat): string => iso(file.mtimeMs)
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

const isFileStats = (found: Stats): FileStat | null => found.isFile() ? { size: found.size, mtimeMs: found.mtimeMs } : null

const hermesColumns = { id: 'id', source: 'source', cwd: 'cwd', gitBranch: 'git_branch', gitRepoRoot: 'git_repo_root', title: 'title', startedAt: 'started_at', lastActivityAt: 'last_activity_at', parentId: 'parent_session_id' } as const

const readHermes = (path: string): HermesRow[] | null => {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const present = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((column) => String(column.name)))
    if (present.size === 0) return null
    if (!present.has('id')) throw new Error('its sessions table has no id')
    const picked = Object.entries(hermesColumns).map(([as, column]) => present.has(column) ? `${column} AS ${as}` : `NULL AS ${as}`)
    return db.prepare(`SELECT ${picked.join(', ')} FROM sessions`).all().map((row) => ({
      id: String(row.id),
      source: typeof row.source === 'string' ? row.source : null,
      cwd: typeof row.cwd === 'string' ? row.cwd : null,
      gitBranch: typeof row.gitBranch === 'string' ? row.gitBranch : null,
      gitRepoRoot: typeof row.gitRepoRoot === 'string' ? row.gitRepoRoot : null,
      title: typeof row.title === 'string' ? row.title : null,
      startedAt: typeof row.startedAt === 'number' ? row.startedAt : null,
      lastActivityAt: typeof row.lastActivityAt === 'number' ? row.lastActivityAt : null,
      parentId: typeof row.parentId === 'string' ? row.parentId : null,
    }))
  } finally {
    db?.close()
  }
}

// a read of what may not be there: none when nothing is at the path, or for the further codes a caller names, and the error itself for anything else
const orAbsent = async <T>(ask: () => Promise<T>, none: T, ...codes: string[]): Promise<T> => {
  try {
    return await ask()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code !== undefined && ['ENOENT', 'ENOTDIR', ...codes].includes(code)) return none
    throw error
  }
}

export const systemScanIo: ScanIo = {
  list: (dir) => orAbsent(() => readdir(dir), []),
  stat: (path) => orAbsent(async () => isFileStats(await stat(path)), null),
  read: async (path, position, length) => {
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, position)
      return buffer.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  },
  // a clone's .git is asked for as a file and is mostly a folder
  readSmall: (path) => orAbsent(() => readFile(path, 'utf8'), null, 'EISDIR'),
  realpath: (path) => orAbsent(() => realpath(path), null),
  kind: (path) => orAbsent(async () => (await lstat(path)).isSymbolicLink() ? 'link' : 'other', null),
  hermes: readHermes,
}

// the same readers for one scan, which goes on past what cannot be read as if it were not there, each failure handed to unread. The contents of a session file still throw, and end the scan
const reportingIo = (io: ScanIo, unread: (path: string, error: unknown) => void): ScanIo => {
  const orReport = <T>(ask: (path: string) => Promise<T>, none: () => T) => async (path: string): Promise<T> => {
    try {
      return await ask(path)
    } catch (error) {
      unread(path, error)
      return none()
    }
  }
  return {
    read: io.read,
    list: orReport(io.list, () => []),
    stat: orReport(io.stat, () => null),
    readSmall: orReport(io.readSmall, () => null),
    realpath: orReport(io.realpath, () => null),
    kind: orReport(io.kind, () => null),
    hermes: (path) => {
      try {
        return io.hermes(path)
      } catch (error) {
        unread(path, error)
        return null
      }
    },
  }
}

// a worktree of the tracked clone, the clone itself first, with the branch it has checked out (null when detached)
export type Worktree = { path: string, branch: string | null }

const branchOfHead = (head: string | null): string | null => {
  const match = /^ref: refs\/heads\/(.+)$/.exec((head ?? '').trim())
  return match?.[1] ?? null
}

// the clone and its linked worktrees, read from git's own files (HEAD, and worktrees/<name>/gitdir and HEAD) without running git
export const worktreesOf = async (io: ScanIo, clone: string): Promise<Worktree[]> => {
  let gitDir = join(clone, '.git')
  const pointer = await io.readSmall(gitDir)
  // a clone whose .git is a file points at its git folder
  if (pointer !== null) {
    const target = /^gitdir: (.+)$/m.exec(pointer)?.[1]?.trim()
    if (target === undefined) return []
    gitDir = resolve(clone, target)
  }
  const found: Worktree[] = [{ path: clone, branch: branchOfHead(await io.readSmall(join(gitDir, 'HEAD'))) }]
  const linked = join(gitDir, 'worktrees')
  for (const name of (await io.list(linked)).sort()) {
    const gitdir = (await io.readSmall(join(linked, name, 'gitdir')))?.trim()
    if (gitdir === undefined || gitdir === '') continue
    found.push({ path: dirname(resolve(linked, name, gitdir)), branch: branchOfHead(await io.readSmall(join(linked, name, 'HEAD'))) })
  }
  return found
}

const inside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)

// the repository's places on disk for one scan: every worktree of the configured clone under each name it is known by, the literal one and the one with links resolved. None when the clone's own remotes do not name the repository, as when the repository setting changed and cloneDir still names the clone of the one before
type Places = { roots: Worktree[] }

const placesOf = async (io: ScanIo, home: string, cloneDir: string | undefined, repo: string): Promise<Places> => {
  if (cloneDir === undefined || cloneDir === '') return { roots: [] }
  const clone = cloneDir === '~' ? home : cloneDir.startsWith('~/') ? join(home, cloneDir.slice(2)) : cloneDir
  const gitDir = await gitDirAt(io.readSmall, clone)
  if (gitDir === null || !(await configRemotes(io.readSmall, gitDir)).some((url) => urlNamesRepo(url, repo))) return { roots: [] }
  const roots: Worktree[] = []
  for (const worktree of await worktreesOf(io, clone)) {
    roots.push(worktree)
    const real = await io.realpath(worktree.path)
    if (real !== null && real !== worktree.path) roots.push({ path: real, branch: worktree.branch })
  }
  return { roots }
}

// the git folder of a checkout at exactly this directory: .git itself, or where a .git file points
// a read that touches nothing outside within: the path must lie inside it, and no part of it below within may be a link, checked with lstat, which reads the link itself and never follows it. A path whose part is missing is read no further. So a read never reaches another volume through a link or a git pointer, since a read from a drive that does not answer never returns, and the few threads Node reads files on would all end up waiting on it. Each part's kind is asked once per guard
export const guardedReader = (io: ScanIo, within: string): (path: string) => Promise<string | null> => {
  const top = resolve(within)
  const kinds = new Map<string, Promise<'link' | 'other' | null>>()
  const kindOf = (path: string): Promise<'link' | 'other' | null> => {
    let found = kinds.get(path)
    if (found === undefined) {
      found = io.kind(path)
      kinds.set(path, found)
    }
    return found
  }
  return async (path) => {
    const target = resolve(path)
    if (target === top || !inside(target, top)) return null
    const parts = target.slice(top.length + 1).split('/')
    let walked = top
    for (const part of parts) {
      walked = join(walked, part)
      const kind = await kindOf(walked)
      if (kind !== 'other') return null
    }
    return io.readSmall(target)
  }
}

const gitDirAt = async (read: (path: string) => Promise<string | null>, level: string): Promise<string | null> => {
  const dotGit = join(level, '.git')
  const pointer = await read(dotGit)
  if (pointer !== null) {
    const target = /^gitdir: (.+)$/m.exec(pointer)?.[1]?.trim()
    return target === undefined ? null : resolve(level, target)
  }
  return await read(join(dotGit, 'HEAD')) === null ? null : dotGit
}

// the URLs of a git config's remotes: url in each [remote "name"] section, a quoted value unquoted. A url in any other section, a submodule's for one, is not a remote of this repository
export const remoteUrls = (config: string): string[] => {
  const urls: string[] = []
  let inRemote = false
  for (const raw of config.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const section = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"[^"]*")?\s*\]/.exec(line)
    if (section !== null) {
      inRemote = section[1]!.toLowerCase() === 'remote'
      continue
    }
    if (!inRemote) continue
    const setting = /^url\s*=\s*(.*)$/i.exec(line)
    if (setting === null) continue
    let value = setting[1]!.replace(/\s+[#;].*$/, '').trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1)
    if (value !== '') urls.push(value)
  }
  return urls
}

// the remotes of the repository a git folder belongs to, read from its config (a linked worktree's or a submodule's through its commondir, when it has one)
const configRemotes = async (read: (path: string) => Promise<string | null>, gitDir: string): Promise<string[]> => {
  const common = (await read(join(gitDir, 'commondir')))?.trim()
  const config = await read(join(common === undefined || common === '' ? gitDir : resolve(gitDir, common), 'config'))
  return config === null ? [] : remoteUrls(config)
}

// the checkout a directory is in: the nearest level at or above it, past levels that no longer exist, that holds a .git, with its git folder; null when none does. Only levels inside within are looked at
export const checkoutAt = async (read: (path: string) => Promise<string | null>, dir: string, within: string): Promise<{ level: string, gitDir: string } | null> => {
  const top = resolve(within)
  for (let level = resolve(dir); inside(level, top); level = dirname(level)) {
    const gitDir = await gitDirAt(read, level)
    if (gitDir !== null) return { level, gitDir }
    if (dirname(level) === level) return null
  }
  return null
}

// the remote URLs of the checkout a directory is in, read without running git, every read through the guard; null when no checkout holds it
export const remotesAt = async (read: (path: string) => Promise<string | null>, dir: string, within: string): Promise<string[] | null> => {
  const found = await checkoutAt(read, dir, within)
  return found === null ? null : configRemotes(read, found.gitDir)
}

const inRepo = (places: Places, ...paths: (string | null)[]): boolean => paths.some((path) => path !== null && places.roots.some((root) => inside(path, root.path)))

// the worktree a directory is in: the deepest root that holds it
const worktreeAt = (places: Places, cwd: string | null): Worktree | null => {
  if (cwd === null) return null
  return places.roots.filter((root) => inside(cwd, root.path)).sort((a, b) => b.path.length - a.path.length)[0] ?? null
}

// whether a remote URL is the repository's on github.com, in the forms git writes: https://github.com/owner/name, git@github.com:owner/name, and ssh://git@github.com/owner/name, each with or without .git. A remote on any other host names some other repository
const githubRemote = /^(?:https?:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|git@github\.com:|ssh:\/\/git@github\.com(?::\d+)?\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/
export const urlNamesRepo = (url: string, repo: string): boolean => githubRemote.exec(url.trim().toLowerCase())?.[1] === repo.toLowerCase()

type Row = Record<string, unknown>

const numbers = (value: unknown): number[] => {
  if (typeof value !== 'string') return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is number => Number.isInteger(item)) : []
  } catch {
    return []
  }
}
const str = (value: unknown): string | null => typeof value === 'string' ? value : null
const int = (value: unknown): number | null => typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null

const toRecord = (row: Row): SessionRecord => ({
  key: String(row.key),
  provider: String(row.provider) as Provider,
  sessionId: String(row.session_id),
  origin: String(row.origin) as SessionOrigin,
  entrypoint: str(row.entrypoint),
  cwd: str(row.cwd),
  repo: String(row.repo),
  branch: str(row.branch),
  title: str(row.title),
  titleSource: str(row.title_source) as TitleSource | null,
  prNumbers: numbers(row.pr_numbers),
  prVia: str(row.pr_via) as PrVia | null,
  prLinks: numbers(row.pr_links),
  parentKey: str(row.parent_key),
  runId: int(row.run_id),
  firstAt: str(row.first_at),
  lastAt: str(row.last_at),
  filePath: str(row.file_path),
  fileSize: int(row.file_size),
  fileMtime: str(row.file_mtime),
  scanOffset: int(row.scan_offset),
})

const columns = ['key', 'provider', 'session_id', 'origin', 'entrypoint', 'cwd', 'repo', 'branch', 'title', 'title_source', 'pr_numbers', 'pr_via', 'pr_links', 'parent_key', 'run_id', 'first_at', 'last_at', 'file_path', 'file_size', 'file_mtime', 'scan_offset'] as const

const valuesOf = (record: SessionRecord): (string | number | null)[] => [
  record.key, record.provider, record.sessionId, record.origin, record.entrypoint, record.cwd, record.repo, record.branch, record.title, record.titleSource,
  JSON.stringify(record.prNumbers), record.prVia, JSON.stringify(record.prLinks), record.parentKey, record.runId, record.firstAt, record.lastAt, record.filePath, record.fileSize, record.fileMtime, record.scanOffset,
]

type FileState = 'kept' | 'other' | 'pending' | 'index' | 'db'
// cwd is where the file's session started, kept for a file judged another repository's so a later scan can judge it again without reading it
type FileRow = { provider: Provider, state: FileState, sessionKey: string | null, size: number, mtime: string, scanOffset: number, cwd?: string | null }

const viaRank: Record<PrVia, number> = { prLink: 0, branch: 1, worktree: 2, run: 3 }
const sameList = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((value, index) => value === b[index])
const sorted = (values: Iterable<number>): number[] => [...new Set(values)].sort((a, b) => a - b)

// the session's PRs by the strongest rank that finds any (prLink, branch, worktree, then run); a rank weaker than the one stored never replaces it, and the same rank adds to it, so a PR that has left the cache keeps its link
export const linkPrs = (record: Pick<SessionRecord, 'prLinks' | 'branch' | 'cwd' | 'prNumbers' | 'prVia'>, runNumbers: readonly number[], refs: PrRefs, worktree: Worktree | null): { prNumbers: number[], prVia: PrVia | null } => {
  const usable = (branch: string | null): branch is string => branch !== null && branch !== '' && branch !== 'HEAD' && branch !== refs.defaultBranch
  const headsOf = (branch: string | null): number[] => usable(branch) ? refs.prs.filter((pr) => pr.headRef === branch).map((pr) => pr.number) : []
  const found: [PrVia, number[]][] = [
    ['prLink', [...record.prLinks]],
    ['branch', headsOf(record.branch)],
    ['worktree', headsOf(worktree?.branch ?? null)],
    ['run', [...runNumbers]],
  ]
  const best = found.find(([, list]) => list.length > 0)
  if (best === undefined) return { prNumbers: record.prNumbers, prVia: record.prVia }
  const [via, list] = best
  if (record.prVia === null || viaRank[via] < viaRank[record.prVia]) return { prNumbers: sorted(list), prVia: via }
  if (viaRank[via] === viaRank[record.prVia]) return { prNumbers: sorted([...record.prNumbers, ...list]), prVia: via }
  return { prNumbers: record.prNumbers, prVia: record.prVia }
}

// lines of a file from an offset, a chunk at a time; consumed is the offset just past the last whole line handed over, so a line still being written is read again next time
// keepGoing is asked before each chunk with the bytes read so far, and ends the read when it answers false
const readLines = async (io: ScanIo, path: string, from: number, size: number, onLine: (line: string) => boolean, count: (bytes: number) => void, keepGoing: (read: number) => boolean = () => true, chunkSize = chunkBytes): Promise<{ consumed: number, stopped: boolean }> => {
  let position = from
  let consumed = from
  let carry: Buffer = Buffer.alloc(0)
  while (position < size && keepGoing(position - from)) {
    const chunk = await io.read(path, position, Math.min(chunkSize, size - position))
    count(chunk.length)
    if (chunk.length === 0) break
    position += chunk.length
    const data = carry.length === 0 ? chunk : Buffer.concat([carry, chunk])
    let start = 0
    for (let newline = data.indexOf(10, start); newline !== -1; newline = data.indexOf(10, start)) {
      const line = data.subarray(start, newline).toString('utf8')
      start = newline + 1
      consumed = position - (data.length - start)
      if (line.trim() !== '' && !onLine(line)) return { consumed, stopped: true }
    }
    carry = data.subarray(start)
  }
  return { consumed, stopped: false }
}

const parse = (line: string): Record<string, unknown> | null => {
  try {
    const value = JSON.parse(line) as unknown
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

const blank = (provider: Provider, id: string, repo: string): SessionRecord => ({
  key: `${provider}:${id}`, provider, sessionId: id, origin: 'discovered', entrypoint: null, cwd: null, repo, branch: null, title: null, titleSource: null,
  prNumbers: [], prVia: null, prLinks: [], parentKey: null, runId: null, firstAt: null, lastAt: null, filePath: null, fileSize: null, fileMtime: null, scanOffset: null,
})

export const createSessionScanner = (options: SessionScannerOptions): SessionScanner => {
  const { db, home, clock, log } = options
  const files = options.io ?? systemScanIo
  const select = db.prepare('SELECT * FROM sessions WHERE key = ?')
  const upsert = db.prepare(`INSERT INTO sessions (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT (key) DO UPDATE SET ${columns.filter((column) => column !== 'key').map((column) => `${column} = excluded.${column}`).join(', ')}`)
  const fileSelect = db.prepare('SELECT * FROM session_files WHERE repo = ? AND path = ?')
  const fileUpsert = db.prepare('INSERT INTO session_files (repo, path, provider, state, session_key, size, mtime, scan_offset, scanned_at, cwd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repo, path) DO UPDATE SET provider = excluded.provider, state = excluded.state, session_key = excluded.session_key, size = excluded.size, mtime = excluded.mtime, scan_offset = excluded.scan_offset, scanned_at = excluded.scanned_at, cwd = excluded.cwd')
  const listRows = db.prepare('SELECT * FROM sessions WHERE repo = ? ORDER BY last_at DESC, key')
  const oneRow = db.prepare('SELECT * FROM sessions WHERE repo = ? AND key = ?')

  const readRecord = (key: string): SessionRecord | null => {
    const row = select.get(key)
    return row === undefined ? null : toRecord(row)
  }
  const write = (record: SessionRecord): void => {
    upsert.run(...valuesOf(record))
  }
  const fileOf = (repo: string, path: string): FileRow | null => {
    const row = fileSelect.get(repo, path)
    if (row === undefined) return null
    return { provider: String(row.provider) as Provider, state: String(row.state) as FileState, sessionKey: str(row.session_key), size: int(row.size) ?? -1, mtime: String(row.mtime), scanOffset: int(row.scan_offset) ?? 0, cwd: str(row.cwd) }
  }
  const putFile = (repo: string, path: string, file: FileRow): void => {
    fileUpsert.run(repo, path, file.provider, file.state, file.sessionKey, file.size, file.mtime, file.scanOffset, iso(clock.now()), file.cwd ?? null)
  }

  // every Codex title this process has read from the index, by session id, so a session kept after its title line was read still gets it
  const indexTitles = new Map<string, string>()
  let running: Promise<ScanStats> | null = null
  let finishedAt: number | null = null

  const scanOnce = async (): Promise<ScanStats> => {
    const stats: ScanStats = { files: 0, bytesRead: 0, kept: 0, other: 0, hermesReads: 0, unread: [] }
    const io = reportingIo(files, (path, error) => {
      stats.unread.push({ path, why: messageOf(error) })
    })
    const count = (bytes: number): void => {
      stats.bytesRead += bytes
    }
    const { repo, cloneDir } = options.config()
    if (repo === '') return stats
    const places = await placesOf(io, home, cloneDir, repo)
    // Pit View's own runs of this repository, by provider and session id; a session several runs resumed belongs to the latest of them, and is linked to all of their PRs
    const runsBySession = new Map<string, (BuildRef & { id: number | null })[]>()
    const parents = options.parents?.() ?? new Map<string, string>()
    for (const run of [...options.runs(), ...(options.builds?.() ?? []).map((build) => ({ ...build, id: null }))]) {
      if (run.repo !== repo || run.sessionId === null || run.sessionId === '') continue
      const key = `${run.runner}:${run.sessionId}`
      runsBySession.set(key, [...(runsBySession.get(key) ?? []), run])
    }
    const codexRunIds = [...runsBySession.keys()].filter((key) => key.startsWith('codex:')).map((key) => key.slice('codex:'.length))
    const touched = new Set<string>()
    // whether a session that started in a directory is the repository's, judged by the nearest checkout at or above it: the configured clone or one of its worktrees, or any other checkout under the home folder whose own remote is the repository on github.com, a separate clone included. A checkout nested inside one of the clone's places, a clone of another repository or a submodule, is judged by its own remote, not by where it sits. When no checkout can be read above a directory inside a place (one outside the home folder, or a worktree whose folder has gone), the place decides. Judged once per directory per scan
    const verdicts = new Map<string, Promise<boolean>>()
    const guarded = guardedReader(io, home)
    // a directory outside every place of the clone is judged too, wherever on the machine it is, and one that cannot be read there hides nothing of the clone's worktrees, so it is not reported
    const elsewhere = guardedReader(reportingIo(files, () => {}), home)
    const judge = (dir: string): Promise<boolean> => {
      let verdict = verdicts.get(dir)
      if (verdict === undefined) {
        verdict = (async () => {
          const place = worktreeAt(places, dir)
          const reader = place === null ? elsewhere : guarded
          const found = await checkoutAt(reader, dir, home)
          if (place !== null && (found === null || found.level === place.path || !inside(found.level, place.path))) return true
          if (found === null) return false
          return (await configRemotes(reader, found.gitDir)).some((url) => urlNamesRepo(url, repo))
        })()
        verdicts.set(dir, verdict)
      }
      return verdict
    }
    const belongs = async (...dirs: (string | null)[]): Promise<boolean> => {
      for (const dir of dirs) {
        if (dir !== null && await judge(dir)) return true
      }
      return false
    }

    // origin and run from Pit View's runs; called for every record written
    const stamp = (record: SessionRecord): SessionRecord => {
      const runs = runsBySession.get(record.key)
      if (runs === undefined) return record
      const ids = runs.map((run) => run.id).filter((id) => id !== null)
      return { ...record, origin: 'pitview', runId: ids.length === 0 ? null : Math.max(...ids), parentKey: parents.get(record.key) ?? record.parentKey }
    }

    // ---- Claude: ~/.claude/projects/<cwd-slug>/<uuid>.jsonl
    const claudeFile = async (path: string, id: string, file: FileStat): Promise<void> => {
      const key = `claude:${id}`
      const known = fileOf(repo, path)
      // a file whose session started outside the repository stays out unless its checkout now belongs to the tracked repository (for example, its remote changed or its directory became a worktree) or the session has since become one of Pit View's runs; judged with nothing read
      if (known?.state === 'other') {
        if (!runsBySession.has(key) && !(await belongs(known.cwd ?? null))) return
      } else if (known !== null && known.size === file.size && known.mtime === mtimeOf(file)) return
      stats.files++
      const stored = known?.state === 'kept' ? readRecord(key) : null
      // a kept file read on from where it stopped, unless it shrank; anything else from its start
      const from = stored !== null && known !== null && file.size >= known.size ? known.scanOffset : 0
      let record = stored !== null && from > 0 ? stored : blank('claude', id, repo)
      if (stored === null && !runsBySession.has(key)) {
        // where the session started, from the file's head alone
        let started: string | null = null
        await readLines(io, path, 0, file.size, (line) => {
          started = text(parse(line)?.cwd)
          return started === null
        }, count, (read) => read < claudeHeadLimit, headChunkBytes)
        const cwd = started as string | null
        if (cwd === null) {
          // no working directory yet: read again from the start when it grows, unless it is past its head
          const past = file.size > claudeHeadLimit
          putFile(repo, path, { provider: 'claude', state: past ? 'other' : 'pending', sessionKey: null, size: file.size, mtime: mtimeOf(file), scanOffset: 0 })
          if (past) stats.other++
          return
        }
        if (!(await belongs(cwd))) {
          putFile(repo, path, { provider: 'claude', state: 'other', sessionKey: null, size: file.size, mtime: mtimeOf(file), scanOffset: 0, cwd })
          stats.other++
          return
        }
      }
      const onLine = (line: string): boolean => {
        const entry = parse(line)
        if (entry === null) return true
        const at = text(entry.timestamp)
        if (at !== null && !Number.isNaN(Date.parse(at))) record = { ...record, firstAt: earlier(record.firstAt, at), lastAt: later(record.lastAt, at) }
        const cwd = text(entry.cwd)
        if (cwd !== null && record.cwd === null) record = { ...record, cwd }
        const branch = text(entry.gitBranch)
        if (branch !== null) record = { ...record, branch }
        const entrypoint = text(entry.entrypoint)
        if (entrypoint !== null && record.entrypoint === null) record = { ...record, entrypoint }
        if (entry.type === 'pr-link' && typeof entry.prRepository === 'string' && entry.prRepository.toLowerCase() === repo.toLowerCase() && Number.isInteger(entry.prNumber)) {
          record = { ...record, prLinks: sorted([...record.prLinks, entry.prNumber as number]) }
        }
        const custom = text(entry.customTitle)
        if (entry.type === 'custom-title' && custom !== null) record = { ...record, title: custom, titleSource: 'custom' }
        const ai = text(entry.aiTitle)
        if (entry.type === 'ai-title' && ai !== null && record.titleSource !== 'custom') record = { ...record, title: ai, titleSource: 'ai' }
        return true
      }
      const { consumed } = await readLines(io, path, from, file.size, onLine, count)
      record = { ...record, lastAt: later(record.lastAt, mtimeOf(file)), filePath: path, fileSize: file.size, fileMtime: mtimeOf(file), scanOffset: consumed }
      write(stamp(record))
      putFile(repo, path, { provider: 'claude', state: 'kept', sessionKey: key, size: file.size, mtime: mtimeOf(file), scanOffset: consumed })
      touched.add(key)
    }

    const projects = join(home, '.claude', 'projects')
    for (const folder of (await io.list(projects)).sort()) {
      const names = await io.list(join(projects, folder))
      for (const name of names.sort()) {
        if (!name.endsWith('.jsonl')) continue
        const id = name.slice(0, -'.jsonl'.length)
        if (!idPattern.test(id)) continue
        const path = join(projects, folder, name)
        const file = await io.stat(path)
        if (file === null) continue
        await claudeFile(path, id, file)
      }
    }

    // ---- Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, whose first line says everything read
    const newCodex: string[] = []
    const codexFile = async (path: string, file: FileStat): Promise<void> => {
      const known = fileOf(repo, path)
      if (known?.state === 'other') {
        // looked at again when its checkout now belongs to the tracked repository (for example, its remote changed or its directory became a worktree), or its id, which ends its name, has since become one of Pit View's runs
        if (!(await belongs(known.cwd ?? null)) && !codexRunIds.some((runId) => path.endsWith(`-${runId}.jsonl`))) return
      } else if (known !== null && known.size === file.size && known.mtime === mtimeOf(file)) return
      if (known?.state === 'kept' && known.sessionKey !== null) {
        // the first line is already read: the rest of a rollout says nothing the scanner keeps, so only its size and time move
        const stored = readRecord(known.sessionKey)
        if (stored !== null) {
          const newest = stored.fileMtime === null || file.mtimeMs >= Date.parse(stored.fileMtime)
          write(stamp({ ...stored, lastAt: later(stored.lastAt, mtimeOf(file)), ...(newest ? { filePath: path, fileSize: file.size, fileMtime: mtimeOf(file) } : {}) }))
          touched.add(stored.key)
        }
        putFile(repo, path, { ...known, size: file.size, mtime: mtimeOf(file) })
        return
      }
      stats.files++
      let first: Record<string, unknown> | null = null
      const { consumed, stopped } = await readLines(io, path, 0, file.size, (line) => {
        first = parse(line)
        return false
      }, count, (read) => read < codexLineLimit)
      const meta = first as Record<string, unknown> | null
      const payload = meta !== null && isRecord(meta.payload) ? meta.payload : null
      const id = text(payload?.id)
      if (!stopped || payload === null || id === null || !idPattern.test(id)) {
        // no whole first line yet, or one that is no session's: looked at again when it grows, unless it is past reading
        const past = file.size > codexLineLimit || (stopped && (payload === null || id === null))
        putFile(repo, path, { provider: 'codex', state: past ? 'other' : 'pending', sessionKey: null, size: file.size, mtime: mtimeOf(file), scanOffset: 0 })
        if (past) stats.other++
        return
      }
      const key = `codex:${id}`
      const cwd = text(payload.cwd)
      const git = isRecord(payload.git) ? payload.git : null
      const url = text(git?.repository_url)
      const kept = runsBySession.has(key) || (url !== null && urlNamesRepo(url, repo)) || await belongs(cwd)
      if (!kept) {
        putFile(repo, path, { provider: 'codex', state: 'other', sessionKey: null, size: file.size, mtime: mtimeOf(file), scanOffset: 0, cwd })
        stats.other++
        return
      }
      const stored = readRecord(key)
      if (stored === null) newCodex.push(id)
      const base = stored ?? blank('codex', id, repo)
      const started = text(payload.timestamp) ?? text(meta?.timestamp)
      const newest = base.fileMtime === null || file.mtimeMs >= Date.parse(base.fileMtime)
      write(stamp({
        ...base,
        repo,
        cwd: base.cwd ?? cwd,
        branch: newest ? (text(git?.branch) ?? base.branch) : base.branch,
        entrypoint: base.entrypoint ?? text(payload.originator),
        firstAt: earlier(base.firstAt, started !== null && !Number.isNaN(Date.parse(started)) ? started : null),
        lastAt: later(base.lastAt, mtimeOf(file)),
        ...(newest ? { filePath: path, fileSize: file.size, fileMtime: mtimeOf(file), scanOffset: consumed } : {}),
      }))
      putFile(repo, path, { provider: 'codex', state: 'kept', sessionKey: key, size: file.size, mtime: mtimeOf(file), scanOffset: consumed })
      touched.add(key)
    }
    const sessionsDir = join(home, '.codex', 'sessions')
    for (const year of (await io.list(sessionsDir)).sort()) {
      for (const month of (await io.list(join(sessionsDir, year))).sort()) {
        for (const day of (await io.list(join(sessionsDir, year, month))).sort()) {
          for (const name of (await io.list(join(sessionsDir, year, month, day))).sort()) {
            if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue
            const path = join(sessionsDir, year, month, day, name)
            const file = await io.stat(path)
            if (file !== null) await codexFile(path, file)
          }
        }
      }
    }
    // Codex keeps each session's title in session_index.jsonl, appended to as titles change; read on from where the last scan stopped, from its start when it shrank. A session kept now whose title was in what an earlier scan read takes it from the titles this process has read, or, when this process has not read it and the index is small, from one read of the index from its start
    const indexPath = join(home, '.codex', 'session_index.jsonl')
    const index = await io.stat(indexPath)
    if (index !== null) {
      const known = fileOf(repo, indexPath)
      const unchanged = known !== null && known.size === index.size && known.mtime === mtimeOf(index)
      const titles = new Map<string, string>()
      const readIndex = async (from: number): Promise<number> => {
        stats.files++
        const { consumed } = await readLines(io, indexPath, from, index.size, (line) => {
          const entry = parse(line)
          const id = text(entry?.id)
          const name = text(entry?.thread_name)
          if (id !== null && name !== null) {
            titles.set(id, name)
            indexTitles.set(id, name)
          }
          return true
        }, count)
        return consumed
      }
      const start = known !== null && index.size >= known.size ? known.scanOffset : 0
      // an index rewritten smaller replaces every title read of the one before it
      if (known !== null && index.size < known.size) indexTitles.clear()
      let consumed = unchanged ? start : await readIndex(start)
      const untitled = newCodex.filter((id) => !titles.has(id) && !indexTitles.has(id))
      if (untitled.length > 0 && start > 0 && index.size <= indexRereadLimit) {
        titles.clear()
        consumed = await readIndex(0)
      }
      for (const id of newCodex) {
        const title = indexTitles.get(id)
        if (title !== undefined && !titles.has(id)) titles.set(id, title)
      }
      for (const [id, title] of titles) {
        const stored = readRecord(`codex:${id}`)
        if (stored === null || stored.repo !== repo || stored.title === title) continue
        write({ ...stored, title, titleSource: 'codex' })
      }
      if (!unchanged || consumed !== start) putFile(repo, indexPath, { provider: 'codex', state: 'index', sessionKey: null, size: index.size, mtime: mtimeOf(index), scanOffset: consumed })
    }

    // ---- Hermes: each profile's state.db, a table of sessions rather than a file of one, read only when the database, its WAL, the worktrees, or Hermes run associations changed
    const hermesRuns = [...runsBySession.keys()].filter((key) => key.startsWith('hermes:')).sort().join(',')
    const hermesDbs = [join(home, '.hermes', 'state.db'), ...(await io.list(join(home, '.hermes', 'profiles'))).sort().map((profile) => join(home, '.hermes', 'profiles', profile, 'state.db'))]
    for (const path of hermesDbs) {
      const file = await io.stat(path)
      if (file === null) continue
      const wal = await io.stat(`${path}-wal`)
      // the clone's worktrees and Hermes run associations are part of what a row is judged against, so a change queries the database again
      const signature = `${mtimeOf(file)} ${wal === null ? '-' : `${wal.size}@${mtimeOf(wal)}`} ${places.roots.map((root) => root.path).join('|')} ${hermesRuns}`
      const known = fileOf(repo, path)
      if (known !== null && known.size === file.size && known.mtime === signature) continue
      stats.files++
      stats.hermesReads++
      const rows = io.hermes(path)
      if (rows === null) continue
      for (const row of rows) {
        if (!idPattern.test(row.id)) continue
        const key = `hermes:${row.id}`
        if (!runsBySession.has(key) && !(await belongs(row.cwd, row.gitRepoRoot))) continue
        const base = readRecord(key) ?? blank('hermes', row.id, repo)
        const last = epochIso(row.lastActivityAt) ?? epochIso(row.startedAt)
        write(stamp({
          ...base,
          repo,
          entrypoint: row.source,
          cwd: row.cwd,
          branch: row.gitBranch ?? base.branch,
          title: row.title ?? base.title,
          titleSource: row.title === null ? base.titleSource : 'hermes',
          parentKey: row.parentId === null ? null : `hermes:${row.parentId}`,
          firstAt: epochIso(row.startedAt),
          lastAt: later(base.lastAt, last),
          filePath: path,
          fileSize: file.size,
          fileMtime: mtimeOf(file),
        }))
        touched.add(key)
      }
      putFile(repo, path, { provider: 'hermes', state: 'db', sessionKey: null, size: file.size, mtime: signature, scanOffset: 0 })
    }

    // ---- links: every session of the repository, read or not, against the PRs as they stand now; nothing is written when nothing moved
    const refs = options.prs()
    for (const row of listRows.all(repo)) {
      const record = toRecord(row)
      const stamped = stamp(record)
      const runs = runsBySession.get(record.key) ?? []
      const linked = linkPrs(stamped, sorted(runs.map((run) => run.number).filter((number) => number !== null)), refs, worktreeAt(places, record.cwd))
      if (stamped.origin === record.origin && stamped.runId === record.runId && stamped.parentKey === record.parentKey && linked.prVia === record.prVia && sameList(linked.prNumbers, record.prNumbers)) continue
      write({ ...stamped, ...linked })
    }
    stats.kept = touched.size
    return stats
  }

  const scan = (): Promise<ScanStats> => {
    if (running !== null) return running
    running = scanOnce().then((stats) => {
      finishedAt = clock.now()
      return stats
    }, (error: unknown) => {
      log(`sessions: scan failed: ${messageOf(error)}`)
      throw error
    }).finally(() => {
      running = null
    })
    return running
  }

  return {
    scan,
    idle: async () => {
      await running?.then(() => {}, () => {})
    },
    lastScanAt: () => finishedAt,
    list: (repo) => listRows.all(repo).map(toRecord),
    get: (repo, key) => {
      const row = oneRow.get(repo, key)
      return row === undefined ? null : toRecord(row)
    },
  }
}

// what GET /api/sessions and GET /api/sessions/{key} answer for one session: paths written with ~
export type SessionView = {
  key: string
  provider: Provider
  sessionId: string
  origin: SessionOrigin
  entrypoint: string | null
  cwd: string | null
  branch: string | null
  title: string | null
  prNumbers: number[]
  prVia: PrVia | null
  parentKey: string | null
  runId: number | null
  firstAt: string | null
  lastAt: string | null
  file: { path: string, size: number | null } | null
}

const tilde = (path: string, home: string): string => path === home ? '~' : path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path

export const sessionView = (record: SessionRecord, home: string): SessionView => ({
  key: record.key,
  provider: record.provider,
  sessionId: record.sessionId,
  origin: record.origin,
  entrypoint: record.entrypoint,
  cwd: record.cwd === null ? null : tilde(record.cwd, home),
  branch: record.branch,
  title: record.title,
  prNumbers: record.prNumbers,
  prVia: record.prVia,
  parentKey: record.parentKey,
  runId: record.runId,
  firstAt: record.firstAt,
  lastAt: record.lastAt,
  file: record.filePath === null ? null : { path: tilde(record.filePath, home), size: record.fileSize },
})

// how old the last scan may be before a read waits for a new one
export const sessionFreshMs = 15_000

export type SessionService = {
  // why sessions cannot be answered (the work store could not be opened), or null
  problem: string | null
  list: (repo: string) => Promise<{ repo: string, scannedAt: string | null, sessions: SessionView[] }>
  get: (repo: string, key: string) => Promise<SessionView | null>
  // the sessions as a scan begun after the call finds them, for a caller about to act on one not having been used: it joins no scan already under way, and it throws when that scan fails or could not read something that was there, since a session's activity may be what it missed. A Hermes session whose database records no activity has its start as lastAt everywhere else, and null here, since that says nothing of a resume
  rescanned: (repo: string) => Promise<SessionView[]>
  close: () => Promise<void>
}

// the server's side: the work store opened, a scan at start, and the reads, each after a scan when the last is older than sessionFreshMs, so nothing scans while nobody asks. A store that cannot be opened leaves the rest of Pit View running and these routes answering why
export const startSessions = (options: Omit<SessionScannerOptions, 'db'> & { open: () => { db: DatabaseSync, close: () => void } }): SessionService => {
  const { clock, log, home } = options
  let store: { db: DatabaseSync, close: () => void }
  try {
    store = options.open()
  } catch (error) {
    const problem = `the work store cannot be opened: ${messageOf(error)}`
    log(`sessions: ${problem}`)
    const refuse = async (): Promise<never> => {
      throw new Error(problem)
    }
    return { problem, list: refuse, get: refuse, rescanned: refuse, close: async () => {} }
  }
  const scanner = createSessionScanner({ ...options, db: store.db })
  scanner.scan().catch(() => {})
  const fresh = async (): Promise<void> => {
    const last = scanner.lastScanAt()
    if (last !== null && clock.now() - last < sessionFreshMs) return
    await scanner.scan().catch(() => {})
  }
  return {
    problem: null,
    list: async (repo) => {
      await fresh()
      const last = scanner.lastScanAt()
      return { repo, scannedAt: last === null ? null : iso(last), sessions: scanner.list(repo).map((record) => sessionView(record, home)) }
    },
    get: async (repo, key) => {
      await fresh()
      const record = scanner.get(repo, key)
      return record === null ? null : sessionView(record, home)
    },
    rescanned: async (repo) => {
      await scanner.idle()
      const { unread } = await scanner.scan()
      if (unread[0] !== undefined) throw new Error(`the scan could not read ${tilde(unread[0].path, home)}${unread.length === 1 ? '' : ` and ${unread.length - 1} more`}: ${unread[0].why}`)
      return scanner.list(repo).map((record) => sessionView(record.provider === 'hermes' && record.lastAt === record.firstAt ? { ...record, lastAt: null } : record, home))
    },
    close: async () => {
      await scanner.idle()
      store.close()
    },
  }
}
