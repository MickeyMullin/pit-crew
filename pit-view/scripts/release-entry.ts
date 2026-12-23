// scripts/release-entry.ts
// pnpm release:entry: writes this branch's entry at the top of the committed release log
// (pit-view/release-log.json), against master's copy of it, before the branch's last commit,
// listing the tasks it brings as the Dispatch board gives them. It reads git and the board (GETs
// only) and writes that one file, nothing else, with the client's names (src/clientnames.ts) in
// any title or summary replaced by made-up ones, since the file is public; a deploy never runs it. It returns an exit code
// rather than calling process.exit, so the tests drive it directly
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { clientEnvFile, keysIn, readClientNames, withoutNames } from '../src/clientnames.ts'
import { configFile, readConfig, tildePath } from '../src/config.ts'
import { easternDate, listedTaskIds, parseReleaseLog, releaseLogPath, ReleaseLogError, serializeReleaseLog, writeBranchEntry } from '../src/releaselog.ts'
import type { ReleaseEntry, ReleaseLog, ReleaseTask } from '../src/releaselog.ts'
import { boardReader, boardUrl, BoardError, gatherTasks, releaseProject } from '../src/releasetasks.ts'
import type { Fetch } from '../src/releasetasks.ts'

export const usage = `usage: pnpm release:entry [--task <id>[=<summary>]]... [--board <url>] [--check] [--base <ref>] [--date <YYYY-MM-DD>] [--branch <name>]

  writes this branch's entry at the top of ${releaseLogPath}, or replaces it on a re-run, listing
  the tasks the branch brings: those named with --task, and every finished task of the Dispatch
  project ${releaseProject}, of any kind and whenever finished, that no entry lists yet. A branch that brings none adds no entry

  --task <id>      a Dispatch task this branch lands, which is not done until after it lands; repeat
                   for each. Add =<summary> to give the sentence the notes show for it
  --board <url>    the Dispatch board to read (default $DISPATCH_URL, else dispatchUrl in the
                   instance's config); $DISPATCH_TOKEN, when set, is sent as its bearer token
  --check          write nothing and read no board; fail unless the file is already what the writer
                   would write from the tasks it lists (on top of the base's copy, keeping the
                   entry's own date)
  --base <ref>     master's copy to build on (default origin/master; fetch first)
  --date <day>     the entry's date (default today in Eastern time)
  --branch <name>  the branch the entry is for (default the checked-out branch)`

export type Io = { out: (line: string) => void, err: (line: string) => void }
// home is where the instance's config is found, and is written as ~ in anything read from the board;
// fetch reaches the board, the global one unless a test passes its own
export type ReleaseEntryDeps = { cwd: string, nowMs: number, env: Record<string, string | undefined>, home: string, fetch?: Fetch }

// the board's address: --board, else DISPATCH_URL, else the instance's dispatchUrl setting; null
// with the reason when none is set
const findBoard = async (given: string | null, deps: ReleaseEntryDeps): Promise<{ url: string | null, reason: string }> => {
  if (given !== null) return { url: boardUrl(given), reason: '' }
  const fromEnv = deps.env.DISPATCH_URL ?? ''
  if (fromEnv.trim() !== '') return { url: boardUrl(fromEnv), reason: '' }
  const file = configFile(deps.home, deps.env.PIT_VIEW_INSTANCE ?? '')
  try {
    const config = await readConfig(file)
    if (config.dispatchUrl !== undefined) return { url: boardUrl(config.dispatchUrl), reason: '' }
    return { url: null, reason: `no board is set: pass --board, set DISPATCH_URL, or set dispatchUrl in ${tildePath(file, deps.home)}` }
  } catch (error) {
    return { url: null, reason: `no board is set, and ${tildePath(file, deps.home)} could not be read: ${error instanceof Error ? error.message : String(error)}` }
  }
}

// --task's value: a task id, then optionally = and the summary to show for it
const namedTask = (value: string): [number, string | undefined] | null => {
  const match = /^(\d+)(?:=([\s\S]*))?$/.exec(value)
  const id = Number(match?.[1])
  if (match === null || !Number.isSafeInteger(id) || id < 1) return null
  const summary = match[2]?.trim()
  return [id, summary === undefined || summary === '' ? undefined : summary]
}

const taskLine = (task: ReleaseEntry['tasks'][number]): string => `  #${task.id} ${task.date} ${task.title}${task.summary === undefined ? '' : ` — ${task.summary}`}`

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

export const runReleaseEntry = async (argv: readonly string[], io: Io, deps: ReleaseEntryDeps): Promise<number> => {
  let base = 'origin/master'
  let date: string | null = null
  let branch: string | null = null
  let board: string | null = null
  let check = false
  const named = new Map<number, string | undefined>()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = argv[i + 1]
    if (arg === '--check') {
      check = true
    } else if (arg === '--task' && value !== undefined) {
      const task = namedTask(value)
      if (task === null) {
        io.err(`--task takes a task id, then optionally =<summary>, got ${JSON.stringify(value)}\n\n${usage}`)
        return 2
      }
      named.set(task[0], task[1] ?? named.get(task[0]))
      i++
    } else if ((arg === '--base' || arg === '--date' || arg === '--branch' || arg === '--board') && value !== undefined && value !== '' && !value.startsWith('--')) {
      if (arg === '--base') base = value
      else if (arg === '--date') date = value
      else if (arg === '--board') board = value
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
  if (check && (named.size > 0 || board !== null)) {
    io.err(`--check reads no board, so it takes neither --task nor --board\n\n${usage}`)
    return 2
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
    ? readLog(JSON.parse(git('show', `${ref}:${releaseLogPath}`).stdout))
    : { entries: [] }

  const top = git('rev-parse', '--show-toplevel')
  if (!top.ok) {
    io.err(`not inside a git repository: ${top.stderr}`)
    return 1
  }
  const file = join(top.stdout.trim(), releaseLogPath)

  // the client's names, kept out of every title and summary the file gets, in entries already
  // released as well as this branch's: a task's title is the board's, and the board is private.
  // Every copy of the log is read through this, so master's and the branch's still compare equal
  const envFile = clientEnvFile(deps.home, deps.env)
  const { names, unset, problem } = readClientNames(envFile)
  if (problem !== null || unset.length > 0) {
    const why = `${tildePath(envFile, deps.home)}: ${problem ?? `not set: ${unset.join(', ')}`}`
    // a title copied without every name to look for could publish one, so the writer needs them all.
    // The check copies nothing from the board, so it goes on and says what it could not look for
    if (!check) {
      io.err(`release log not written: the client's names cannot all be kept out of it: ${why}. Fill that file in (.env.example says what each value is) and run pnpm release:entry again`)
      return 1
    }
    io.err(`the client's names were NOT all looked for in the release log: ${why}`)
  }
  const cleanTask = (task: ReleaseTask): ReleaseTask => ({ ...task, title: withoutNames(task.title, names), ...(task.summary === undefined ? {} : { summary: withoutNames(task.summary, names) }) })
  const readLog = (raw: unknown): ReleaseLog => ({ entries: parseReleaseLog(raw).entries.map((entry) => ({ ...entry, tasks: entry.tasks.map(cleanTask) })) })
  // what no stand-in can fix is refused: a name in an entry's branch, which says whose entry it is
  const refuseNames = (log: ReleaseLog): void => {
    const held = log.entries.find((entry) => keysIn(JSON.stringify(entry), names).length > 0)
    if (held !== undefined) throw new ReleaseLogError(`the entry with key ${held.key} would hold one of the client's names (${keysIn(JSON.stringify(held), names).join(', ')} in ${tildePath(envFile, deps.home)}), most likely in its branch's name; rename the branch and run pnpm release:entry again`)
  }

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
      const current = readLog(JSON.parse(text))
      const ours = current.entries[0]
      const expected = writeBranchEntry({ base: baseLog, current, date: date ?? (ours?.branch === branch ? ours.date : easternDate(deps.nowMs)), branch, ancestor })
      refuseNames(expected.log)
      const what = expected.entry === null ? 'no entry for this branch' : `${expected.entry.version}, key ${expected.entry.key}`
      if (serializeReleaseLog(expected.log) !== text) {
        io.err(`${releaseLogPath} is not what the writer would write for ${branch} on top of ${base}'s copy; run pnpm release:entry (expected ${what})`)
        return 1
      }
      io.out(expected.entry === null
        ? `${releaseLogPath} is current: ${branch} lists no tasks, so it has no entry`
        : `${releaseLogPath} is current: ${expected.entry.version} (key ${expected.entry.key}) for ${branch}`)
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
        current = readLog(JSON.parse(ours.stdout))
        io.out(`${releaseLogPath} holds merge conflict markers; rebuilding it from ${base}'s copy with this branch's entry from HEAD`)
      } else {
        current = readLog(JSON.parse(text))
      }
    }

    const day = date ?? easternDate(deps.nowMs)
    // a first pass checks the file and finds the branch's own entry, whose tasks are carried over
    const { replaced } = writeBranchEntry({ base: baseLog, current, date: day, branch, ancestor })
    const found = await findBoard(board, deps)
    if (found.url === null) io.err(found.reason)
    const reader = found.url === null ? null : boardReader({ fetch: deps.fetch ?? (globalThis.fetch as unknown as Fetch), url: found.url, ...(deps.env.DISPATCH_TOKEN === undefined ? {} : { token: deps.env.DISPATCH_TOKEN }) })
    const gathered = await gatherTasks({ board: reader, named, held: replaced?.tasks ?? [], listed: listedTaskIds(baseLog), date: day, home: deps.home })
    for (const warning of gathered.warnings) io.err(warning)
    const { log, entry } = writeBranchEntry({ base: baseLog, current, date: day, branch, ancestor, tasks: gathered.tasks.map(cleanTask) })
    refuseNames(log)
    writeFileSync(file, serializeReleaseLog(log))
    if (entry === null) {
      io.out(replaced === null
        ? 'no tasks to list, so no entry was added and no version number taken'
        : `removed this branch's entry ${replaced.version} (key ${replaced.key}): it lists no tasks`)
    } else {
      const what = `${entry.version} (key ${entry.key})`
      if (replaced === null) io.out(`added ${what}`)
      else if (replaced.key === entry.key && replaced.version === entry.version) io.out(`kept this branch's entry ${what}`)
      else io.out(`renumbered this branch's entry from ${replaced.version} (key ${replaced.key}) to ${what}`)
      for (const task of entry.tasks) io.out(taskLine(task))
    }
    if (!gathered.complete) io.err('the board was not read in full, so this entry may miss tasks; run pnpm release:entry again when it answers')
    return 0
  } catch (error) {
    const message = error instanceof ReleaseLogError || error instanceof SyntaxError || error instanceof BoardError ? error.message : String(error)
    io.err(`${check ? 'release log check failed' : 'release log not written'}: ${message}`)
    return 1
  }
}

if (import.meta.main) {
  process.exitCode = await runReleaseEntry(process.argv.slice(2), { out: (line) => console.log(line), err: (line) => console.error(line) }, { cwd: process.cwd(), nowMs: Date.now(), env: process.env, home: homedir() })
}
