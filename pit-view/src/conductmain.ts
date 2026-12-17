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

// the conductor process (section 8 of DESIGN.md, Launching runs, The conductor): node src/conductmain.ts <run-dir>, spawned by the launcher in a review in tandem's place, detached in a group of its own. It reads plan.json, which the server wrote, runs the job, and exits; like src/server.ts it is the one place in its process that resolves the real clock, timers, spawn, and files. What it prints goes to the run's stream.jsonl and stderr.log, plain lines that name no model

// how often a Claude child's stream is read for its result event, after which its stdin is closed as a single Claude run's is
const streamReadMs = 2_000

// a child spawned detached in a group of its own, its output in its folder; Kill signals the whole group, so whatever it started goes with it
export const childSpawner = (spawn: Spawn, fs: TandemFs, signal: (pid: number, name: 'SIGTERM' | 'SIGKILL') => void, live: Set<number>, readEveryMs = streamReadMs) => (launch: ChildLaunch): Child => {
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
    if (pid !== null) live.delete(pid)
    return exit
  })
  return {
    exited,
    kill: (name) => {
      if (pid !== null) signal(pid, name)
    },
  }
}

// whether a path is a file at the pinned commit in the run's checkout, asked of git with no shell
export const gitFileAt = (cwd: string, commit: string) => (path: string): Promise<boolean> => new Promise((resolveAt) => {
  if (path === '' || path.startsWith('/') || path.split('/').includes('..')) {
    resolveAt(false)
    return
  }
  execFile('git', ['-C', cwd, 'cat-file', '-e', `${commit}:${path}`], (error) => resolveAt(error === null))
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
  // a Stop reaches the conductor first: every child's group is signaled before it exits, and the launcher's escalation reaches any that outlives it
  const ending = (name: 'SIGTERM' | 'SIGINT'): void => {
    for (const pid of live) signal(pid, 'SIGTERM')
    console.log(`conductor: ${name}: stopping every child`)
    process.exit(name === 'SIGTERM' ? 143 : 130)
  }
  process.on('SIGTERM', () => ending('SIGTERM'))
  process.on('SIGINT', () => ending('SIGINT'))
  // the launcher passes --no-post when its spawn gate took the run's leave to post away after the plan was written
  const posting = plan.posting && !process.argv.slice(3).includes('--no-post')
  const end = await runTandem({ ...plan, posting }, {
    clock: { now: () => Date.now() },
    timers: systemTimers,
    fs: systemTandemFs,
    spawn: childSpawner(systemSpawn, systemTandemFs, signal, live),
    fileAt: gitFileAt(plan.consolidator.cwd, plan.commit),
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
