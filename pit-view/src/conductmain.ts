// src/conductmain.ts
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stopBoundMs, stopGroups } from './conductor.ts'
import type { Child, GroupOps } from './conductor.ts'
import { emptyStream, foldStream, systemSpawn } from './launcher.ts'
import type { Spawn, SpawnedProcess } from './launcher.ts'
import { systemTimers } from './poller.ts'
import { planSchema, runTandem, systemTandemFs } from './tandem.ts'
import { recordInStore } from './decisionlog.ts'
import { decisionClient, makeDecider } from './decisions.ts'
import type { Decider } from './decisions.ts'
import { readOpenRouterKey } from './openrouter.ts'
import type { ChildLaunch, TandemFs, TandemPlan } from './tandem.ts'

// the conductor process (section 8 of DESIGN.md, Launching runs, Tandem): node src/conductmain.ts <run-dir>, spawned by the launcher in a review in tandem's place, detached in a group of its own. It reads plan.json, which the server wrote, runs the job, and exits; like src/server.ts it is the one place in its process that resolves the real clock, timers, spawn, and files. What it prints goes to the run's stream.jsonl and stderr.log, plain lines that name no model

// how often a Claude child's stream is read for its result event, after which its stdin is closed as a single Claude run's is
const streamReadMs = 2_000

// Stop's ending of every group, which the watcher and the conductor's way out share, lives in src/conductor.ts
export { stopGroups } from './conductor.ts'
export type { GroupOps } from './conductor.ts'

// a child spawned detached in a group of its own, its output in its folder; Kill signals the whole group, so whatever it started goes with it, and alive says whether any process of the group is left, the child or anything it started. live holds every group the job has started and that may still have a process in it: a group stays in it after its leader exits while anything it started is left, so Stop and the conductor's way out reach that too, and leaves it once the group is seen gone
// stopping says whether Stop has been received or the conductor's way out has begun: from then on nothing new is started, no fallback, no status check, no consolidator, and no post, so the throw reads to the watcher as a child that could not start
export const childSpawner = (spawn: Spawn, fs: TandemFs, signal: (pid: number, name: 'SIGTERM' | 'SIGKILL') => void, live: Set<number>, readEveryMs = streamReadMs, alive: (pgid: number) => boolean = () => false, stopping: () => boolean = () => false) => (launch: ChildLaunch): Child => {
  if (stopping()) throw new Error('the run is stopping, so nothing new starts')
  const held = launch.runner === 'claude' && launch.role !== 'statusCheck'
  const spawned: SpawnedProcess = spawn({
    command: launch.command,
    args: launch.args,
    cwd: launch.cwd,
    env: launch.env,
    stdoutPath: join(launch.dir, 'stream.jsonl'),
    stderrPath: join(launch.dir, 'stderr.log'),
    stdin: launch.stdin === null ? 'ignore' : 'pipe',
  })
  const pid = spawned.pid
  if (pid !== null) live.add(pid)
  if (launch.stdin !== null && spawned.stdin !== null) {
    spawned.stdin.write(launch.stdin)
    // a Claude stream run keeps its stdin open until its result event, with nothing left in the background, as the launcher keeps a single Claude run's; anything else reads its stdin to the end at once
    if (!held) spawned.stdin.end()
  }
  let reader: ReturnType<typeof setInterval> | null = null
  if (held && spawned.stdin !== null) {
    let state = emptyStream()
    let offset = 0
    let pending = ''
    const stdin = spawned.stdin
    reader = setInterval(() => {
      void fs.read(join(launch.dir, 'stream.jsonl')).then((text) => {
        if (text === null || text.length <= offset) return
        pending += text.slice(offset)
        offset = text.length
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) {
          const folded = foldStream(state, line, 'claude')
          state = folded.state
          if (folded.closeStdin && reader !== null) {
            clearInterval(reader)
            reader = null
            stdin.end()
          }
        }
      })
    }, readEveryMs)
  }
  let ended = false
  const exited = spawned.exited.then((exit) => {
    ended = true
    if (reader !== null) clearInterval(reader)
    if (pid !== null && !alive(pid)) live.delete(pid)
    return exit
  })
  return {
    exited,
    pid,
    alive: () => {
      // a child whose exit no listener heard is read for it here, so its end counts as one observed
      const reaped = spawned.ended?.() === true
      const left = (!ended && !reaped) || (pid !== null && alive(pid))
      if (!left && pid !== null) live.delete(pid)
      return left
    },
    kill: (name) => {
      if (pid !== null) signal(pid, name)
    },
  }
}

// a file's text at the pinned commit in the run's checkout, asked of git with no shell, or null when the path is not a plain relative path or names no file there: the record check reads the line a refutation cites, and the quote it carries, from this
export const gitTextAt = (cwd: string, commit: string) => (path: string): Promise<string | null> => new Promise((resolveAt) => {
  if (path === '' || path.startsWith('/') || path.split('/').includes('..')) {
    resolveAt(null)
    return
  }
  execFile('git', ['-C', cwd, 'cat-file', 'blob', `${commit}:${path}`], { maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => resolveAt(error === null ? stdout : null))
})

// the status checks the job has started and that have not finished: the job hands each one in as it starts (track), and once the way out has closed the list (close), no new check starts (closed) and settled answers when every check on it has finished
export type CheckTracker = { track: (check: Promise<unknown>) => void, closed: () => boolean, close: () => void, settled: () => Promise<void> }
export const checkTracker = (): CheckTracker => {
  const pending = new Set<Promise<void>>()
  let shut = false
  return {
    track: (check) => {
      const held: Promise<void> = check.then(() => {}, () => {}).finally(() => {
        pending.delete(held)
      })
      pending.add(held)
    },
    closed: () => shut,
    close: () => {
      shut = true
    },
    settled: async () => {
      while (pending.size > 0) await Promise.allSettled([...pending])
    },
  }
}

// the conductor's way out, however its job ended: the job's end; then the status check list closed, so no new check starts, and every check still out awaited; then Stop's ending over every group the job ever started, read from the live set as it stands then and never a copy taken earlier, so no child it started, a status check's included, outlives it. Groups still there at the bound are handed to report, which is awaited, and a job's error still reaches the caller once the groups are gone
export const runThenReap = async <T>(job: () => Promise<T>, groups: Iterable<number>, ops: GroupOps, report: (left: number[]) => unknown, checks: CheckTracker = checkTracker()): Promise<T> => {
  try {
    return await job()
  } finally {
    checks.close()
    await checks.settled()
    const left = await stopGroups(groups, ops)
    if (left.length > 0) await report(left)
  }
}

// Stop's way out: the status check list closed, so no new check starts; Stop's ending over every group the job has started, which ends a check already out with its group, so the check settles at once; then every check still out awaited, for no longer than the stop bound (wait is the seam tests replace); and only then Stop's ending once more over the live set as it stands then, so a group that joined it meanwhile is ended too, the groups still there handed to report, which is awaited, before exit
export const stopThenExit = async (checks: CheckTracker, groups: Iterable<number>, ops: GroupOps, report: (left: number[]) => unknown, exit: () => void, wait: (ms: number) => Promise<void> = ops.sleep, boundMs = stopBoundMs): Promise<void> => {
  checks.close()
  await stopGroups(groups, ops)
  await Promise.race([checks.settled(), wait(boundMs)])
  const left = await stopGroups(groups, ops)
  if (left.length > 0) await report(left)
  exit()
}

// groups the conductor could not end, added to the error of the run's result.json, after any error already there, so the run's own record says so and not only stderr.log; a result.json that is missing or cannot be read is left as it is
export const recordGroupsLeft = async (fs: TandemFs, runDir: string, left: readonly number[]): Promise<void> => {
  const path = join(runDir, 'result.json')
  const text = await fs.read(path)
  if (text === null) return
  let result: Record<string, unknown>
  try {
    result = JSON.parse(text) as Record<string, unknown>
  } catch {
    return
  }
  const said = `groupsLeft: ${left.length} child group${left.length === 1 ? ' was' : 's were'} still running ${Math.round(stopBoundMs / 1000)} seconds after SIGKILL when the conductor exited`
  const error = typeof result.error === 'string' && result.error !== '' ? `${result.error}; ${said}` : said
  await fs.write(path, `${JSON.stringify({ ...result, error }, null, 2)}\n`)
}

// whether any process of a group is left, asked with signal 0, which sends nothing; a group the conductor may not signal still counts as there
export const groupAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// a CPU time as ps prints it, in seconds: [[DD-]HH:]MM:SS[.ss], which covers macOS (MMM:SS.ss) and Linux ([DD-]HH:MM:SS); null for anything else
export const parseCpuSeconds = (text: string): number | null => {
  const match = /^(?:(\d+)-)?((?:\d+:)*\d+(?:\.\d+)?)$/.exec(text.trim())
  if (match === null) return null
  const seconds = match[2]!.split(':').reduce((sum, part) => sum * 60 + Number(part), 0)
  return Number(match[1] ?? 0) * 86_400 + seconds
}

// the CPU time, in seconds, of every process in one group, from one ps listing of every process's group and time under LC_ALL=C (so the format is the C locale's); null when ps cannot be read or no process of the group is left. exec is the seam tests replace
export type Exec = (command: string, args: string[], env: Record<string, string | undefined>) => Promise<string>
export const groupCpuTime = (exec: Exec) => async (pgid: number): Promise<number | null> => {
  let listing: string
  try {
    listing = await exec('ps', ['-A', '-o', 'pgid=', '-o', 'time='], { ...process.env, LC_ALL: 'C' })
  } catch {
    return null
  }
  let total: number | null = null
  for (const line of listing.split('\n')) {
    const [group, time] = line.trim().split(/\s+/)
    if (Number(group) !== pgid || time === undefined) continue
    const seconds = parseCpuSeconds(time)
    if (seconds !== null) total = (total ?? 0) + seconds
  }
  return total
}

const systemExec: Exec = (command, args, env) => new Promise((resolveExec, rejectExec) => {
  execFile(command, args, { env, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => error === null ? resolveExec(stdout) : rejectExec(error))
})

// the stall check's gate under the plan's decision setting, or undefined when the plan names no decision model, which leaves the status check as it always was. The key is read from its file at each ask and goes nowhere but the request's header; each question is recorded in the work store, and each disagreement is also a line of the run's log
export const deciderOf = (plan: Pick<TandemPlan, 'decision'>, log: (line: string) => void, fetchFn: typeof fetch = fetch): Decider | undefined => {
  const decision = plan.decision
  if (decision === undefined || decision === null) return undefined
  return makeDecider({
    settings: { model: decision.model, confidence: decision.confidence, shadow: decision.shadow },
    ask: decisionClient({ fetch: fetchFn, readKey: async () => {
      const read = await readOpenRouterKey(decision.keyFile)
      return 'key' in read ? read.key : null
    } }),
    record: recordInStore(decision.stateDir),
    clock: { now: () => Date.now() },
    log,
  })
}

const readPlan = async (runDir: string): Promise<TandemPlan> => {
  const plan = JSON.parse(await readFile(join(runDir, 'plan.json'), 'utf8')) as TandemPlan
  if (plan.schema !== planSchema) throw new Error(`plan.json is not ${planSchema}`)
  if (plan.runDir !== runDir) throw new Error('plan.json names another run folder')
  return plan
}

const main = async (): Promise<number> => {
  const runDir = process.argv[2]
  if (runDir === undefined) {
    console.error('usage: node src/conductmain.ts <run-dir>')
    return 2
  }
  const plan = await readPlan(runDir)
  const live = new Set<number>()
  const signal = (pid: number, name: 'SIGTERM' | 'SIGKILL'): void => {
    try {
      process.kill(-pid, name)
    } catch {
      // the group has already gone
    }
  }
  const groupOps: GroupOps = { signal, alive: groupAlive, sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)) }
  const failedToStop = (left: number[]): void => console.error(`conductor: failed to stop ${left.length} child group${left.length === 1 ? '' : 's'}: still running ${Math.round(stopBoundMs / 1000)} seconds after SIGKILL`)
  // a group still there when the conductor exits is written to stderr.log and to the run's result.json both
  const groupsLeft = async (left: number[]): Promise<void> => {
    failedToStop(left)
    await recordGroupsLeft(systemTandemFs, runDir, left)
  }
  // a Stop reaches the conductor first: from then on it starts nothing new, and it signals every child's group and does not exit until each is gone, sending SIGKILL to any that outlives the grace and again every second, up to its bound, so no reviewer it started outlives the run or its slot; then it waits for every status check still out, up to the same bound, and ends any group still there once more before it exits (stopThenExit). While it waits it is alive, so the launcher's own escalation still finds its children among its descendants; a group still there at the bound is written to stderr.log as a failure, and to the run's result.json when that is there
  let stopping = false
  let stopped: Promise<void> | null = null
  // every status check the job starts, which the way out and Stop close and wait for before they reap
  const checks = checkTracker()
  const ending = (name: 'SIGTERM' | 'SIGINT'): void => {
    if (stopping) return
    stopping = true
    console.log(`conductor: ${name}: stopping every child`)
    stopped = stopThenExit(checks, live, groupOps, groupsLeft, () => process.exit(name === 'SIGTERM' ? 143 : 130))
  }
  process.on('SIGTERM', () => ending('SIGTERM'))
  process.on('SIGINT', () => ending('SIGINT'))
  // the launcher passes --no-post when its spawn gate took the run's leave to post away after the plan was written
  const posting = plan.posting && !process.argv.slice(3).includes('--no-post')
  const decide = deciderOf(plan, (line) => console.log(`conductor: ${line}`))
  // the job, then, before the conductor exits for any reason, its status checks closed and awaited, and then the same ending over every group it ever started; after a Stop, Stop's own ending above runs as well
  const end = await runThenReap(() => runTandem({ ...plan, posting }, {
    clock: { now: () => Date.now() },
    timers: systemTimers,
    fs: systemTandemFs,
    spawn: childSpawner(systemSpawn, systemTandemFs, signal, live, streamReadMs, groupAlive, () => stopping || checks.closed()),
    textAt: gitTextAt(plan.consolidator.cwd, plan.commit),
    cpuTime: groupCpuTime(systemExec),
    log: (line) => console.log(`conductor: ${line}`),
    halted: () => stopping || checks.closed(),
    track: checks.track,
    ...(decide === undefined ? {} : { decide }),
  }), live, groupOps, groupsLeft, checks)
  console.log(`conductor: ended ${end.status}`)
  // after a Stop, the exit is Stop's, with its code, once its own ending is done
  if (stopped !== null) await stopped
  return 0
}

if (import.meta.main === true) {
  main().then((code) => process.exit(code), (error: unknown) => {
    console.error(`conductor: ${(error as Error).message}`)
    process.exit(1)
  })
}
