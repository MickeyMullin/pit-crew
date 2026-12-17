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

// the conflicted file as one side of the merge has it: the lines outside every conflict, and each
// conflict's first side (ours, HEAD's in a merge) or last (theirs, the merged-in commit's), the
// others dropped, in either conflict style (merge or diff3). null when the markers do not nest the
// way git writes them. An untouched conflict gives back each side's file exactly, so any
// difference is an edit made in the working file
export const conflictSide = (text: string, side: 'ours' | 'theirs'): string | null => {
  const kept: string[] = []
  let state: 'outside' | 'ours' | 'base' | 'theirs' = 'outside'
  for (const line of text.split('\n')) {
    if (/^<{7}( |$)/.test(line)) {
      if (state !== 'outside') return null
      state = 'ours'
    } else if (/^\|{7}( |$)/.test(line)) {
      if (state !== 'ours') return null
      state = 'base'
    } else if (/^={7}$/.test(line)) {
      if (state !== 'ours' && state !== 'base') return null
      state = 'theirs'
    } else if (/^>{7}( |$)/.test(line)) {
      if (state !== 'theirs') return null
      state = 'outside'
    } else if (state === 'outside' || state === side) {
      kept.push(line)
    }
  }
  return state === 'outside' ? kept.join('\n') : null
}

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
  const gitRun = (args: readonly string[], input?: string): { status: number | null, stdout: string, stderr: string } => {
    const run = spawnSync('git', args, { cwd: deps.cwd, env, encoding: 'utf8', input: input ?? '', stdio: ['pipe', 'pipe', 'pipe'] })
    return { status: run.status, stdout: run.stdout ?? '', stderr: (run.stderr ?? '').trim() }
  }
  const git = (...args: string[]): { ok: boolean, stdout: string, stderr: string } => {
    const { status, stdout, stderr } = gitRun(args)
    return { ok: status === 0, stdout, stderr }
  }
  // the conflict git wrote for the log, rebuilt from the index's merge stages (an empty base when
  // both sides added the file); null when the index holds no unresolved conflict for it
  const pristineConflict = (): string | null => {
    const stage = (n: number): string | null => {
      const id = git('rev-parse', '--quiet', '--verify', `:${n}:${releaseLogPath}`)
      return id.ok ? id.stdout.trim() : null
    }
    const ours = stage(2)
    const theirs = stage(3)
    if (ours === null || theirs === null) return null
    let base = stage(1)
    if (base === null) {
      const empty = gitRun(['hash-object', '-w', '--stdin'], '')
      if (empty.status !== 0) return null
      base = empty.stdout.trim()
    }
    // merge-file exits with the number of conflicts, so only a negative or signal exit is a failure
    const merged = gitRun(['merge-file', '-p', '--object-id', ours, base, theirs])
    return merged.status !== null && merged.status >= 0 && merged.status < 128 ? merged.stdout : null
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
        // (and its task list) on top of the older master entries the writer already recognizes.
        // Mid-rebase or mid-cherry-pick it is not, so the branch's entry would be lost
        if (git('rev-parse', '--quiet', '--verify', 'REBASE_HEAD').ok || git('rev-parse', '--quiet', '--verify', 'CHERRY_PICK_HEAD').ok) {
          io.err(`${releaseLogPath} is conflicted during a rebase or cherry-pick, where HEAD is not this branch's last commit; resolve it by hand, or finish or abort that first and merge ${base} in instead`)
          return 1
        }
        // the working file is rebuilt from HEAD's copy only when it holds nothing but the conflict
        // git wrote: each side of it, auto-merged lines included, as git's own merge of the index's
        // stages gives it. A task list edited in it, or a conflict resolved by hand in part, would
        // be lost; so would anything in a file whose markers do not nest the way git writes them,
        // or whose conflict the index no longer holds
        const ours = git('show', `HEAD:${releaseLogPath}`)
        const pristine = pristineConflict()
        const untouched = pristine !== null && (['ours', 'theirs'] as const).every((side) => {
          const working = conflictSide(text, side)
          return working !== null && working === conflictSide(pristine, side)
        })
        if (!ours.ok || !untouched) {
          io.err(`${releaseLogPath} is conflicted and also holds edits beyond the conflict git wrote (a changed task list, or a conflict resolved in part), which a rebuild would discard; nothing was written. Finish resolving it by hand, keeping master's entries as master has them and this branch's entry on top, then run pnpm release:entry again`)
          return 1
        }
        current = parseReleaseLog(JSON.parse(ours.stdout))
        io.out(`${releaseLogPath} holds merge conflict markers; rebuilding it from ${base}'s copy with this branch's entry from HEAD`)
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
