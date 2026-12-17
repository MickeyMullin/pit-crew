// src/conductor.ts
import type { Clock } from './config.ts'
import type { Timers } from './poller.ts'

// the generic watcher (section 8 of DESIGN.md, Launching runs, Tandem): a step of N runs, each with a role, a slot, a pinned commit, a launch, and an optional fallback launch. It uses no model of its own and knows nothing of reviews, drafts, or posting: what a launch is, how a child is spawned, how its activity is read, and how its end is judged all come from its caller, so a fix or build job can run on it too

// how a child ended: its exit code, the signal that ended it, or the error that kept it from running
export type ChildExit = { code: number | null, signal: string | null, error: string | null }

// a spawned child: its end, a way to signal its process group, and that group's id when it has one, which the activity probe may read the group's processes by
export type Child = { exited: Promise<ChildExit>, kill: (signal: 'SIGTERM' | 'SIGKILL') => void, pid?: number | null }

// one attempt's launch, or why it cannot start (a model no longer in the registry, a runner that cannot run now)
export type Attempt<L> = { launch: L | null, unavailable: string | null }

export type StepRun<L> = {
  // unique within the step
  key: string
  role: string
  slot: number
  // the commit every run of the step works on
  commit: string
  first: Attempt<L>
  // the pinned fallback, tried once when the first attempt does not succeed; null for a run with none
  fallback: Attempt<L> | null
}

export type AttemptEnd = 'succeeded' | 'failed' | 'timedOut' | 'stalled' | 'invalid' | 'unavailable'
export type AttemptRecord = { attempt: number, fallback: boolean, end: AttemptEnd, detail: string | null, startedAt: string | null, endedAt: string }

// a run's outcome: the launch that succeeded, or missing once every attempt it had failed
export type RunOutcome<L> = { key: string, role: string, slot: number, state: 'succeeded' | 'missing', launch: L | null, attempts: AttemptRecord[] }

// the caller's reading of an ended child: what it left behind is usable, or why not
export type Judged = { ok: true } | { ok: false, end: 'failed' | 'invalid', detail: string }

// the status check's answer, read from the first word of its one line
export type StatusAnswer = 'working' | 'stuck' | 'asking' | 'unknown'

export type ConductorEvent =
  | { kind: 'started', key: string, slot: number, attempt: number, fallback: boolean }
  | { kind: 'stalled', key: string, slot: number, attempt: number }
  | { kind: 'statusChecked', key: string, slot: number, attempt: number, answer: StatusAnswer, line: string }
  | { kind: 'ended', key: string, slot: number, attempt: number, end: AttemptEnd, detail: string | null }

export type ConductorSettings = {
  // how often the watcher wakes to read each child's activity
  wakeMs: number
  // how long one attempt may run, from its spawn
  timeoutMs: number
  // how long a child may go with no activity before it is stalled and the status check starts
  stallMs: number
  // how long a child has to end after SIGTERM before it gets SIGKILL
  killGraceMs: number
}

export type ConductorDeps<L> = {
  clock: Clock
  timers: Timers
  spawn: (launch: L) => Child
  // a reading that changes while the child works (its output, its draft, and its processes' CPU time), read once at the spawn and then on every wake; a child whose reading has not changed for the stall window is stalled
  activity: (launch: L, child: Child) => Promise<number | string>
  // whether what the ended child left is usable
  judge: (launch: L, exit: ChildExit) => Promise<Judged>
  // the status check for a stalled child: one line, starting with working, stuck, or asking
  statusCheck: (run: StepRun<L>, launch: L) => Promise<string>
  onEvent: (event: ConductorEvent) => void
  settings: ConductorSettings
}

export const statusAnswerOf = (line: string): StatusAnswer => {
  const word = /^\s*([a-z]+)/i.exec(line)?.[1]?.toLowerCase()
  return word === 'working' || word === 'stuck' || word === 'asking' ? word : 'unknown'
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

// one attempt from spawn to end: the child's own exit judged by the caller, the timeout, or a stall the status check calls stuck or asking. The watcher wakes on its interval and never overlaps one wake with the next. A status check runs beside the wakes rather than inside one, so the timeout is still decided on schedule while a check is out, and the stall window counts from the spawn, against a reading taken then
const attemptOnce = <L>(run: StepRun<L>, launch: L, attempt: number, fallback: boolean, deps: ConductorDeps<L>): Promise<{ end: AttemptEnd, detail: string | null, startedAt: string }> => {
  const { clock, timers, settings } = deps
  const startedAt = new Date(clock.now()).toISOString()
  const ids = { key: run.key, slot: run.slot, attempt }
  let child: Child
  try {
    child = deps.spawn(launch)
  } catch (error) {
    return Promise.resolve({ end: 'failed' as const, detail: `cannot start: ${messageOf(error)}`, startedAt })
  }
  deps.onEvent({ kind: 'started', ...ids, fallback })
  return new Promise((resolveAttempt) => {
    const spawnedAt = clock.now()
    let lastActivity = spawnedAt
    let seen: number | string | null = null
    let ended = false
    let wake: unknown = null
    let killTimer: unknown = null
    let exited = false
    // a status check that is out: no second one starts until it answers, and the wakes go on meanwhile
    let checking = false
    // the reading at the spawn, which the first wake compares against, so a child silent from its start is stalled when the stall window has passed since its spawn
    void deps.activity(launch, child).then((reading) => {
      if (seen === null) seen = reading
    }, () => {})
    const finish = (end: AttemptEnd, detail: string | null): void => {
      if (ended) return
      ended = true
      if (wake !== null) timers.clear(wake)
      wake = null
      deps.onEvent({ kind: 'ended', ...ids, end, detail })
      resolveAttempt({ end, detail, startedAt })
    }
    // ends a child the watcher gave up on: SIGTERM now, SIGKILL after the grace period unless it has ended by then
    const stop = (end: AttemptEnd, detail: string | null): void => {
      finish(end, detail)
      child.kill('SIGTERM')
      if (!exited) {
        killTimer = timers.set(() => {
          killTimer = null
          if (!exited) child.kill('SIGKILL')
        }, settings.killGraceMs)
      }
    }
    void child.exited.then(async (exit) => {
      exited = true
      if (killTimer !== null) timers.clear(killTimer)
      if (ended) return
      const judged = await deps.judge(launch, exit).catch((error: unknown): Judged => ({ ok: false, end: 'failed', detail: `cannot read its end: ${messageOf(error)}` }))
      finish(judged.ok ? 'succeeded' : judged.end, judged.ok ? null : judged.detail)
    })
    // the status check of a stall, beside the wakes: its answer is acted on when it comes, unless the attempt has ended by then
    const check = (): void => {
      checking = true
      deps.onEvent({ kind: 'stalled', ...ids })
      void deps.statusCheck(run, launch).catch((error: unknown) => `unknown: the status check failed: ${messageOf(error)}`).then((line) => {
        checking = false
        if (ended) return
        const answer = statusAnswerOf(line)
        deps.onEvent({ kind: 'statusChecked', ...ids, answer, line })
        if (answer === 'stuck' || answer === 'asking') {
          stop('stalled', line)
          return
        }
        // working, or an answer that says nothing: a new stall window starts, and the timeout still bounds the attempt
        lastActivity = clock.now()
      })
    }
    const tick = async (): Promise<void> => {
      wake = null
      if (ended) return
      if (clock.now() - spawnedAt >= settings.timeoutMs) {
        stop('timedOut', `ran past ${Math.round(settings.timeoutMs / 60_000)} minutes`)
        return
      }
      const now = await deps.activity(launch, child).catch(() => seen ?? 0)
      if (ended) return
      if (seen !== null && now !== seen) lastActivity = clock.now()
      seen = now
      if (!checking && clock.now() - lastActivity >= settings.stallMs) check()
      if (!ended) wake = timers.set(() => void tick(), settings.wakeMs)
    }
    wake = timers.set(() => void tick(), settings.wakeMs)
  })
}

// one run: its first attempt, then, when that does not succeed, its one retry on the fallback
const conduct = async <L>(run: StepRun<L>, deps: ConductorDeps<L>): Promise<RunOutcome<L>> => {
  const attempts: AttemptRecord[] = []
  const tries: { attempt: Attempt<L>, fallback: boolean }[] = [{ attempt: run.first, fallback: false }, ...(run.fallback === null ? [] : [{ attempt: run.fallback, fallback: true }])]
  for (const [index, { attempt, fallback }] of tries.entries()) {
    const number = index + 1
    if (attempt.launch === null) {
      const endedAt = new Date(deps.clock.now()).toISOString()
      const detail = attempt.unavailable ?? 'no launch'
      deps.onEvent({ kind: 'ended', key: run.key, slot: run.slot, attempt: number, end: 'unavailable', detail })
      attempts.push({ attempt: number, fallback, end: 'unavailable', detail, startedAt: null, endedAt })
      continue
    }
    const ended = await attemptOnce(run, attempt.launch, number, fallback, deps)
    attempts.push({ attempt: number, fallback, end: ended.end, detail: ended.detail, startedAt: ended.startedAt, endedAt: new Date(deps.clock.now()).toISOString() })
    if (ended.end === 'succeeded') return { key: run.key, role: run.role, slot: run.slot, state: 'succeeded', launch: attempt.launch, attempts }
  }
  return { key: run.key, role: run.role, slot: run.slot, state: 'missing', launch: null, attempts }
}

// every run of the step side by side, answered in the order given once all have ended
export const runStep = <L>(runs: readonly StepRun<L>[], deps: ConductorDeps<L>): Promise<RunOutcome<L>[]> =>
  Promise.all(runs.map((run) => conduct(run, deps)))
