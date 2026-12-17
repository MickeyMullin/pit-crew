// scripts/release-entry.ts
// pnpm release:entry: writes this branch's entry at the top of the committed release log
// (pit-view/release-log.json), against master's copy of it, before the branch's last commit. It
// reads git and writes that one file, nothing else; a deploy never runs it. It returns an exit
// code rather than calling process.exit, so the tests drive it directly
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { easternDate, parseReleaseLog, releaseLogPath, ReleaseLogError, serializeReleaseLog, writeBranchEntry } from '../src/releaselog.ts'
import type { ReleaseLog } from '../src/releaselog.ts'

export const usage = `usage: pnpm release:entry [--check] [--base <ref>] [--date <YYYY-MM-DD>] [--branch <name>]

  writes this branch's entry at the top of ${releaseLogPath}, or replaces it on a re-run

  --check          write nothing; fail unless the file is already what the writer would write
                   (an entry for this branch, on top of the base's copy, keeping its own date)
  --base <ref>     master's copy to build on (default origin/master; fetch first)
  --date <day>     the entry's date (default today in Eastern time)
  --branch <name>  the branch the entry is for (default the checked-out branch)`

export type Io = { out: (line: string) => void, err: (line: string) => void }
export type ReleaseEntryDeps = { cwd: string, nowMs: number, env: Record<string, string | undefined> }

// git variables a hook exports (GIT_DIR, GIT_INDEX_FILE) would point git at another repository
const cleanEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((pair): pair is [string, string] => !pair[0].startsWith('GIT_') && pair[1] !== undefined))

const conflictPattern = /^(<{7}|={7}|>{7})( |$)/m

export const runReleaseEntry = (argv: readonly string[], io: Io, deps: ReleaseEntryDeps): number => {
  let base = 'origin/master'
  let date: string | null = null
  let branch: string | null = null
  let check = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = argv[i + 1]
    if (arg === '--check') {
      check = true
    } else if ((arg === '--base' || arg === '--date' || arg === '--branch') && value !== undefined && value !== '' && !value.startsWith('--')) {
      if (arg === '--base') base = value
      else if (arg === '--date') date = value
      else branch = value
      i++
    } else if (arg === '--help' || arg === '-h') {
      io.out(usage)
      return 0
    } else {
      io.err(`unknown argument ${JSON.stringify(arg)}\n\n${usage}`)
      return 2
    }
  }

  const env = cleanEnv(deps.env)
  const git = (...args: string[]): { ok: boolean, stdout: string, stderr: string } => {
    const run = spawnSync('git', args, { cwd: deps.cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { ok: run.status === 0, stdout: run.stdout ?? '', stderr: (run.stderr ?? '').trim() }
  }
  // the log as committed at a ref, or no entries when the ref predates it
  const logAt = (ref: string): ReleaseLog => git('cat-file', '-e', `${ref}:${releaseLogPath}`).ok
    ? parseReleaseLog(JSON.parse(git('show', `${ref}:${releaseLogPath}`).stdout))
    : { entries: [] }

  const top = git('rev-parse', '--show-toplevel')
  if (!top.ok) {
    io.err(`not inside a git repository: ${top.stderr}`)
    return 1
  }
  const file = join(top.stdout.trim(), releaseLogPath)

  try {
    if (branch === null) {
      const head = git('symbolic-ref', '--quiet', '--short', 'HEAD')
      if (!head.ok) {
        io.err('HEAD is not on a branch; check out the branch being landed, or name it with --branch')
        return 1
      }
      branch = head.stdout.trim()
    }
    if (!git('rev-parse', '--verify', '--quiet', `${base}^{commit}`).ok) {
      io.err(`no commit named ${base}; run git fetch, or name master's copy with --base`)
      return 1
    }
    // a master that predates the log has no entries yet, so this branch's entry is the first
    const baseLog = logAt(base)
    // the log where this branch left master, which tells an entry the branch edited from one that
    // master corrected since; mid-merge, HEAD is still the branch's last commit, so this holds then too
    const fork = git('merge-base', 'HEAD', base)
    if (!fork.ok) {
      io.err(`HEAD shares no history with ${base}; a release entry is written on a branch of master`)
      return 1
    }
    const ancestor = logAt(fork.stdout.trim())

    const text = existsSync(file) ? readFileSync(file, 'utf8') : null
    if (check) {
      // the check rebuilds the file the way the writer would and compares it byte for byte. Unless
      // --date names one, it keeps the branch entry's own date, so an entry written yesterday
      // still passes today; only a re-run of the writer redates it
      if (text === null || conflictPattern.test(text)) {
        io.err(`${releaseLogPath} is ${text === null ? 'missing' : 'conflicted'}; run pnpm release:entry`)
        return 1
      }
      const current = parseReleaseLog(JSON.parse(text))
      const ours = current.entries[0]
      const expected = writeBranchEntry({ base: baseLog, current, date: date ?? (ours?.branch === branch ? ours.date : easternDate(deps.nowMs)), branch, ancestor })
      if (serializeReleaseLog(expected.log) !== text) {
        io.err(`${releaseLogPath} is not what the writer would write for ${branch} on top of ${base}'s copy; run pnpm release:entry (expected ${expected.entry.version}, key ${expected.entry.key})`)
        return 1
      }
      io.out(`${releaseLogPath} is current: ${expected.entry.version} (key ${expected.entry.key}) for ${branch}`)
      return 0
    }

    let current: ReleaseLog | null = null
    if (text !== null) {
      if (conflictPattern.test(text)) {
        // mid-merge, HEAD is still the branch's last commit, so its copy holds the branch's entry
        // (and its task list) on top of the older master entries the writer already recognizes
        const ours = git('show', `HEAD:${releaseLogPath}`)
        current = ours.ok ? parseReleaseLog(JSON.parse(ours.stdout)) : null
        io.out(`${releaseLogPath} holds merge conflict markers; rebuilding it from ${base}'s copy${current === null ? '' : " with this branch's entry from HEAD"}`)
      } else {
        current = parseReleaseLog(JSON.parse(text))
      }
    }

    const { log, entry, replaced } = writeBranchEntry({ base: baseLog, current, date: date ?? easternDate(deps.nowMs), branch, ancestor })
    writeFileSync(file, serializeReleaseLog(log))
    const what = `${entry.version} (key ${entry.key})`
    if (replaced === null) io.out(`added ${what}`)
    else if (replaced.key === entry.key && replaced.version === entry.version) io.out(`kept this branch's entry ${what}`)
    else io.out(`renumbered this branch's entry from ${replaced.version} (key ${replaced.key}) to ${what}`)
    return 0
  } catch (error) {
    const message = error instanceof ReleaseLogError || error instanceof SyntaxError ? error.message : String(error)
    io.err(`${check ? 'release log check failed' : 'release log not written'}: ${message}`)
    return 1
  }
}

if (import.meta.main) {
  process.exitCode = runReleaseEntry(process.argv.slice(2), { out: (line) => console.log(line), err: (line) => console.error(line) }, { cwd: process.cwd(), nowMs: Date.now(), env: process.env })
}
