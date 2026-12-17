// src/conductmain.ts
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Child } from './conductor.ts'
import { emptyStream, foldStream, systemSpawn } from './launcher.ts'
import type { Spawn, SpawnedProcess } from './launcher.ts'
import { systemTimers } from './poller.ts'
import { planSchema, runTandem, systemTandemFs } from './tandem.ts'
import type { ChildLaunch, TandemFs, TandemPlan } from './tandem.ts'

// the conductor process (section 8 of DESIGN.md, Launching runs, Tandem): node src/conductmain.ts <run-dir>, spawned by the launcher in a review in tandem's place, detached in a group of its own. It reads plan.json, which the server wrote, runs the job, and exits; like src/server.ts it is the one place in its process that resolves the real clock, timers, spawn, and files. What it prints goes to the run's stream.jsonl and stderr.log, plain lines that name no model

// how often a Claude child's stream is read for its result event, after which its stdin is closed as a single Claude run's is
const streamReadMs = 2_000

// how long Stop gives the children's groups after SIGTERM before it sends SIGKILL, how often it sends SIGKILL again to a group still there, and how long after the first SIGKILL it keeps on before it gives a group up as left: past the launcher's own grace before it escalates (10 seconds), so while any group remains the conductor is alive, and its children still its descendants, should the launcher escalate
const stopGraceMs = 5_000
const stopPollMs = 100
const stopKillEveryMs = 1_000
const stopBoundMs = 30_000

// a child spawned detached in a group of its own, its output in its folder; Kill signals the whole group, so whatever it started goes with it. live holds every group the job has started and that may still have a process in it: a group stays in it after its leader exits while anything it started is left, so Stop reaches that too
// stopping says whether Stop has been received: from then on nothing new is started, no fallback, no status check, no consolidator, and no post, so the throw reads to the watcher as a child that could not start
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
  const exited = spawned.exited.then((exit) => {
    if (reader !== null) clearInterval(reader)
    if (pid !== null && !alive(pid)) live.delete(pid)
    return exit
  })
  return {
    exited,
    pid,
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

// what Stop needs of the system: a signal to a whole group, whether any process of a group is left, and a pause
export type GroupOps = { signal: (pgid: number, name: 'SIGTERM' | 'SIGKILL') => void, alive: (pgid: number) => boolean, sleep: (ms: number) => Promise<void> }

// Stop's part in the conductor: SIGTERM to every child group, SIGKILL to each still there after the grace, then SIGKILL again every second to each still there, until every group is gone or the bound after the first SIGKILL has passed. groups is read afresh at each signal and each check, never copied once, so a group that joined it after Stop began is signaled too. It answers the groups still there at the end, which is none unless even repeated SIGKILLs did not end them within the bound
export const stopGroups = async (groups: Iterable<number>, ops: GroupOps, graceMs = stopGraceMs, pollMs = stopPollMs, boundMs = stopBoundMs, killEveryMs = stopKillEveryMs): Promise<number[]> => {
  // the groups with a process left, read from the live set now
  const left = (): number[] => [...groups].filter((pgid) => ops.alive(pgid))
  for (const pgid of [...groups]) ops.signal(pgid, 'SIGTERM')
  for (let waited = 0; left().length > 0 && waited < graceMs; waited += pollMs) await ops.sleep(pollMs)
  let sinceKill = 0
  for (let waited = 0; left().length > 0 && waited < boundMs; waited += pollMs) {
    if (waited === 0 || sinceKill >= killEveryMs) {
      for (const pgid of left()) ops.signal(pgid, 'SIGKILL')
      sinceKill = 0
    }
    await ops.sleep(pollMs)
    sinceKill += pollMs
  }
  return left()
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
  // a Stop reaches the conductor first: from then on it starts nothing new, and it signals every child's group and does not exit until each is gone, sending SIGKILL to any that outlives the grace and again every second, up to its bound, so no reviewer it started outlives the run or its slot. While it waits it is alive, so the launcher's own escalation still finds its children among its descendants; a group still there at the bound is written to stderr.log as a failure
  let stopping = false
  const ending = (name: 'SIGTERM' | 'SIGINT'): void => {
    if (stopping) return
    stopping = true
    console.log(`conductor: ${name}: stopping every child`)
    void stopGroups(live, { signal, alive: groupAlive, sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)) }).then((left) => {
      if (left.length > 0) console.error(`conductor: failed to stop ${left.length} child group${left.length === 1 ? '' : 's'}: still running ${Math.round(stopBoundMs / 1000)} seconds after SIGKILL`)
      process.exit(name === 'SIGTERM' ? 143 : 130)
    })
  }
  process.on('SIGTERM', () => ending('SIGTERM'))
  process.on('SIGINT', () => ending('SIGINT'))
  // the launcher passes --no-post when its spawn gate took the run's leave to post away after the plan was written
  const posting = plan.posting && !process.argv.slice(3).includes('--no-post')
  const end = await runTandem({ ...plan, posting }, {
    clock: { now: () => Date.now() },
    timers: systemTimers,
    fs: systemTandemFs,
    spawn: childSpawner(systemSpawn, systemTandemFs, signal, live, streamReadMs, groupAlive, () => stopping),
    textAt: gitTextAt(plan.consolidator.cwd, plan.commit),
    cpuTime: groupCpuTime(systemExec),
    log: (line) => console.log(`conductor: ${line}`),
  })
  console.log(`conductor: ended ${end.status}`)
  return 0
}

if (import.meta.main === true) {
  main().then((code) => process.exit(code), (error: unknown) => {
    console.error(`conductor: ${(error as Error).message}`)
    process.exit(1)
  })
}
