// src/sessionfiles.ts
// where an earlier run's session lives on disk, and how large it is, for a re-review deciding whether to resume it (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session). Only names, sizes, and a Hermes session's byte count are read, never what a session says
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expandHome } from './config.ts'
import type { RunRunner } from './config.ts'
import type { Run } from './cache.ts'
import type { SessionFile } from './launcher.ts'

// Claude names a project's folder after its working directory, with every character that is not a letter or a digit made a hyphen
export const claudeProjectName = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-')

const sizeOf = async (path: string): Promise<SessionFile | null> => {
  try {
    const found = await stat(path)
    return found.isFile() ? { path, bytes: found.size } : null
  } catch {
    return null
  }
}

const entriesOf = async (dir: string): Promise<string[]> => {
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}

// a Claude session's file: in the folder of the run's own working directory, or, when that was a link or has moved, in whichever project folder holds a file of its id
const claudeFile = async (home: string, run: Pick<Run, 'sessionId' | 'cwd'>, id: string): Promise<SessionFile | null> => {
  const projects = join(home, '.claude', 'projects')
  const expected = await sizeOf(join(projects, claudeProjectName(expandHome(run.cwd, home)), `${id}.jsonl`))
  if (expected !== null) return expected
  for (const folder of await entriesOf(projects)) {
    const found = await sizeOf(join(projects, folder, `${id}.jsonl`))
    if (found !== null) return found
  }
  return null
}

// a Codex session's rollouts, under sessions/<year>/<month>/<day>, each named for its id at the end; a session resumed before has more than one, and its size is all of them
const codexFile = async (home: string, id: string): Promise<SessionFile | null> => {
  const sessions = join(home, '.codex', 'sessions')
  const found: SessionFile[] = []
  for (const year of await entriesOf(sessions)) {
    for (const month of await entriesOf(join(sessions, year))) {
      for (const day of await entriesOf(join(sessions, year, month))) {
        for (const name of await entriesOf(join(sessions, year, month, day))) {
          if (!name.startsWith('rollout-') || !name.endsWith(`-${id}.jsonl`)) continue
          const file = await sizeOf(join(sessions, year, month, day, name))
          if (file !== null) found.push(file)
        }
      }
    }
  }
  if (found.length === 0) return null
  return { path: found.sort((a, b) => a.path.localeCompare(b.path)).at(-1)!.path, bytes: found.reduce((sum, file) => sum + file.bytes, 0) }
}

// the message columns a Hermes session's size is counted from, where the profile's state.db has them
const hermesColumns = ['content', 'tool_calls', 'reasoning', 'reasoning_content'] as const

// a Hermes session lives in its profile's state.db, not a file of its own: it is found when the sessions table holds its id, and its size is the bytes its messages hold, which is what a resume reads back. The database is opened read only
const hermesFile = (home: string, profile: string, id: string): SessionFile | null => {
  const path = join(home, '.hermes', 'profiles', profile, 'state.db')
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(path, { readOnly: true })
    if (db.prepare('SELECT 1 AS found FROM sessions WHERE id = ?').get(id) === undefined) return null
    const present = db.prepare('PRAGMA table_info(messages)').all().map((column) => String(column.name))
    const counted = hermesColumns.filter((column) => present.includes(column))
    if (counted.length === 0) return { path, bytes: 0 }
    const sum = counted.map((column) => `COALESCE(LENGTH(CAST(${column} AS BLOB)), 0)`).join(' + ')
    const row = db.prepare(`SELECT COALESCE(SUM(${sum}), 0) AS bytes FROM messages WHERE session_id = ?`).get(id)
    return { path, bytes: Number(row?.bytes ?? 0) }
  } catch {
    return null
  } finally {
    db?.close()
  }
}

// the lookup the launcher is given: an earlier run's session file by its runner and session id, or null when it is not there or cannot be read. agy has no headless resume form, so its sessions are never looked for
export const sessionFiles = (home: string, hermesProfile: () => string) => async (runner: RunRunner, run: Pick<Run, 'id' | 'sessionId' | 'cwd'>): Promise<SessionFile | null> => {
  const id = run.sessionId
  if (id === null || id === '' || id.includes('/') || id.includes('\\') || id.startsWith('.')) return null
  if (runner === 'claude') return claudeFile(home, run, id)
  if (runner === 'codex') return codexFile(home, id)
  if (runner === 'hermes') return hermesFile(home, hermesProfile(), id)
  return null
}
