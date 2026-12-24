// src/routerjob.ts
// one routed fix as a job on the conductor (section 15 of DESIGN.md, The Fix job): the launcher has started the run, and the conductor watches it as it watches a review in tandem's reviewers. It wakes every 30 seconds, asks a status check when the run has shown no sign of work for 5 minutes, and ends a run that is stuck or asking, or that ran past its limit
import { open, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Run } from './cache.ts'
import { runStep } from './conductor.ts'
import type { AttemptWatch, Child, ConductorSettings } from './conductor.ts'
import { expandHome } from './config.ts'
import type { Clock } from './config.ts'
import { stallQuestion } from './decisions.ts'
import type { Decider, PointQuestion } from './decisions.ts'
import { descendantGroups } from './launcher.ts'
import type { Launcher, Procs } from './launcher.ts'
import type { Timers } from './poller.ts'

const minuteMs = 60_000
export const fixWakeMs = 30_000
export const fixStallMs = 5 * minuteMs
// longer than the launcher's own grace before it escalates a stop, so the run's end is the launcher's to record
const killGraceMs = 15_000

export type FixJobDeps = {
  launcher: Pick<Launcher, 'settled' | 'stop'>
  run: (id: number) => Run | null
  home: string
  clock: Clock
  timers: Timers
  // the CPU seconds of a run's processes, or null when they cannot be read
  cpuTime: (pid: number) => Promise<number | null>
  // the decision model's gate as the settings stand now, or none
  decide: () => Decider | undefined
  check: (asked: PointQuestion, state: string) => Promise<string | null>
  log: (line: string) => void
}

// the CPU seconds of every process group a runner's process has started, its own included: a command it runs may be in a group of its own
export const runCpuTime = (procs: Pick<Procs, 'list'>, groupTime: (pgid: number) => Promise<number | null>) => async (pid: number): Promise<number | null> => {
  const entries = await procs.list().catch(() => null)
  if (entries === null) return null
  const times = await Promise.all(descendantGroups(entries, pid).map(groupTime))
  return times.reduce((sum, time) => sum === null ? time : sum + (time ?? 0), null)
}

// the end of a file, or '' when it cannot be read
const readTail = async (path: string, length: number): Promise<string> => {
  const file = await open(path, 'r').catch(() => null)
  if (file === null) return ''
  try {
    const { size } = await file.stat()
    const { buffer, bytesRead } = await file.read(Buffer.alloc(Math.min(size, length)), 0, Math.min(size, length), Math.max(0, size - length))
    return buffer.subarray(0, bytesRead).toString('utf8')
  } catch {
    return ''
  } finally {
    await file.close()
  }
}

const sizeOf = (path: string): Promise<number> => stat(path).then((found) => found.size, () => 0)

// a reading of a run's folder and processes that changes while it works
export const runActivity = async (dir: string, cpu: number | null): Promise<string> => {
  const sizes = await Promise.all(['stream.jsonl', 'stderr.log', 'events.jsonl'].map((name) => sizeOf(join(dir, name))))
  return `${sizes.reduce((sum, size) => sum + size, 0)}:${cpu ?? '-'}`
}

const stallTailLength = 3000

// the status check of a run that has gone quiet: the decision model when there is one, else the short check, on the end of what it wrote. clean, for a run whose output may hold a key, takes every key out of a longer end and cuts it to the length given, so what a model is sent holds none, and no piece of one
export const stallAnswer = async (deps: Pick<FixJobDeps, 'decide' | 'check'>, subject: string, dir: string, watch: AttemptWatch, clean?: { margin: number, cut: (text: string, length: number) => Promise<string> }): Promise<string> => {
  const path = join(dir, 'stream.jsonl')
  const tail = clean === undefined ? await readTail(path, stallTailLength) : await clean.cut(await readTail(path, stallTailLength + clean.margin), stallTailLength)
  if (watch.settled()) return 'unknown'
  const state = tail === '' ? '(it has written no output at all)' : tail
  const existing = async (): Promise<string> => await deps.check(stallQuestion, state) ?? 'unknown'
  const decide = deps.decide()
  if (decide === undefined) return existing()
  return decide({
    point: 'stallCheck',
    subject,
    state,
    asked: stallQuestion,
    existing,
    labelOf: (label) => label === 'unknown' ? null : label,
    fromModel: (label) => label,
  })
}

// watches one run to its end. giveUp is told why just before the run is stopped, so its end is recorded as the router's doing and not the owner's; the promise resolves once the run has ended
export const watchFix = async (deps: FixJobDeps, run: Run, { timeoutMs, giveUp }: { timeoutMs: number, giveUp: (why: string) => void }): Promise<void> => {
  const { launcher, clock, timers, log } = deps
  const dir = expandHome(run.dir, deps.home)
  // a run taken up again after a restart has had part of its time already
  const spent = Math.max(0, clock.now() - Date.parse(run.startedAt))
  const settings: ConductorSettings = { wakeMs: fixWakeMs, timeoutMs: Math.max(fixWakeMs, timeoutMs - spent), stallMs: fixStallMs, killGraceMs }
  let status: string | null = null
  const running = (): boolean => deps.run(run.id)?.status === 'running'
  const child: Child = {
    exited: launcher.settled(run.id).then(() => ({ code: 0, signal: null, error: null }), (error: unknown) => ({ code: null, signal: null, error: String(error) })),
    // the launcher ends the run's processes and escalates by itself, so the one signal it needs is the first
    kill: (signal) => {
      if (signal !== 'SIGTERM' || !running()) return
      giveUp(status ?? `it ran past ${Math.round(timeoutMs / minuteMs)} minutes`)
      try {
        launcher.stop(run.id)
      } catch (error) {
        log(`run ${run.id}: the router could not stop it: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
    alive: running,
  }
  await runStep([{ key: `fix-${run.id}`, role: 'fixer', slot: 1, commit: '', first: { launch: run, unavailable: null }, fallback: null }], {
    clock,
    timers,
    spawn: () => child,
    activity: async () => {
      const pid = deps.run(run.id)?.pid ?? null
      return runActivity(dir, pid === null ? null : await deps.cpuTime(pid))
    },
    judge: async () => {
      const ended = deps.run(run.id)
      return ended?.status === 'done' || ended?.status === 'needsInput' ? { ok: true } : { ok: false, end: 'failed', detail: ended?.note ?? ended?.status ?? 'its record is gone' }
    },
    statusCheck: (_step, _launch, watch) => stallAnswer(deps, `${run.repo}#${run.number} run ${run.id}`, dir, watch),
    onEvent: (event) => {
      if (event.kind !== 'statusChecked') return
      status = event.answer === 'stuck' ? 'it stalled: a status check found it stuck' : event.answer === 'asking' ? 'it stalled: a status check found it waiting for an answer' : null
      log(`run ${run.id}: no sign of work for ${fixStallMs / minuteMs} minutes; status check: ${event.answer}`)
    },
    settings,
  })
}
