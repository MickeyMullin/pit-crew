// src/conductor.ts
import type { Clock } from './config.ts'
import type { Timers } from './poller.ts'

// the generic watcher (section 8 of DESIGN.md, Launching runs, Tandem): a step of N runs, each with a role, a slot, a pinned commit, a launch, and an optional fallback launch. It uses no model of its own and knows nothing of reviews, drafts, or posting: what a launch is, how a child is spawned, how its activity is read, and how its end is judged all come from its caller, so a fix or build job can run on it too

// how a child ended: its exit code, the signal that ended it, or the error that kept it from running
export type ChildExit = { code: number | null, signal: string | null, error: string | null }

// a spawned child: its end, a way to signal its process group, that group's id when it has one, which the activity probe may read the group's processes by, and whether any process of its group is left, which stays true after the child exits while anything it started is still there; a child that cannot say counts its group as gone once it has exited
export type Child = { exited: Promise<ChildExit>, kill: (signal: 'SIGTERM' | 'SIGKILL') => void, pid?: number | null, alive?: () => boolean }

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
  // the run as a whole has failed: every attempt it had is over and none succeeded
  | { kind: 'missing', key: string, slot: number, attempts: readonly AttemptRecord[] }

// what a status check may know of its attempt: whether its end has been decided, and a promise that resolves the moment it is
export type AttemptWatch = { settled: () => boolean, ended: Promise<void> }

export type ConductorSettings = {
  // how often the watcher wakes to read each child's activity
  wakeMs: number
  // how long one attempt may run, from its spawn
  timeoutMs: number
  // how long a child may go with no activity before it is stalled and the status check starts
  stallMs: number
  // how long a child's group has to end after SIGTERM before it gets SIGKILL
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
  // the status check for a stalled child: one line, starting with working, stuck, or asking. It is handed its attempt's watch, so it can ask, after each of its own waits and just before it spawns anything, whether the attempt has settled, and learn at once when it does
  statusCheck: (run: StepRun<L>, launch: L, watch: AttemptWatch) => Promise<string>
  onEvent: (event: ConductorEvent) => void
  settings: ConductorSettings
}

// how long Stop gives the children's groups after SIGTERM before it sends SIGKILL, how often it asks whether a group is gone, how often it sends SIGKILL again to a group still there, and how long after the first SIGKILL it keeps on before it gives a group up as left: past the launcher's own grace before it escalates (10 seconds), so while any group remains the conductor is alive, and its children still its descendants, should the launcher escalate
const stopGraceMs = 5_000
const stopPollMs = 100
const stopKillEveryMs = 1_000
export const stopBoundMs = 30_000

// what ending a group needs of the system: a signal to a whole group, whether any process of a group is left, and a pause
export type GroupOps = { signal: (pgid: number, name: 'SIGTERM' | 'SIGKILL') => void, alive: (pgid: number) => boolean, sleep: (ms: number) => Promise<void> }

// how groups are ended, by Stop, by the conductor on its way out, and by the watcher for an attempt it ends or that ends on its own: SIGTERM to every group still there, SIGKILL to each still there after the grace, then SIGKILL again every second to each still there, until every group is gone or the bound after the first SIGKILL has passed. groups is read afresh at each signal and each check, never copied once, so a group that joined it after the ending began is signaled too, and a group already gone is sent nothing. It answers the groups still there at the end, which is none unless even repeated SIGKILLs did not end them within the bound
export const stopGroups = async (groups: Iterable<number>, ops: GroupOps, graceMs = stopGraceMs, pollMs = stopPollMs, boundMs = stopBoundMs, killEveryMs = stopKillEveryMs): Promise<number[]> => {
  // the groups with a process left, read from the live set now
  const left = (): number[] => [...groups].filter((pgid) => ops.alive(pgid))
  for (const pgid of left()) ops.signal(pgid, 'SIGTERM')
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

// ends one child's process group the way stopGroups ends them all, on the caller's timers, and answers whether the group is gone: true at once, with nothing sent, for a group already gone. exited says whether the child itself has exited; a pause ends early when the child exits meanwhile, so a child that heeds SIGTERM is not waited on for the rest of a poll
export const endGroup = async (child: Child, exited: () => boolean, timers: Timers, graceMs: number): Promise<boolean> => {
  const alive = (): boolean => child.alive === undefined ? !exited() : child.alive()
  const pause = (ms: number): Promise<void> => new Promise((resume) => {
    const timer = timers.set(() => resume(), ms)
    if (!exited()) {
      void child.exited.then(() => {
        timers.clear(timer)
        resume()
      })
    }
  })
  const left = await stopGroups([child.pid ?? 0], { signal: (_pgid, name) => child.kill(name), alive, sleep: pause }, graceMs)
  return left.length === 0
}

export const statusAnswerOf = (line: string): StatusAnswer => {
  const word = /^\s*([a-z]+)/i.exec(line)?.[1]?.toLowerCase()
  return word === 'working' || word === 'stuck' || word === 'asking' ? word : 'unknown'
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

// one attempt from spawn to end: the child's own exit judged by the caller, the timeout, or a stall the status check calls stuck or asking. The watcher wakes on its interval and never overlaps one wake with the next. A status check runs beside the wakes rather than inside one, so the timeout is still decided on schedule while a check is out, and the stall window counts from the spawn, against a reading taken then. However the attempt ends, it is answered only once the child's process group is gone (endGroup): a child the watcher gives up on is sent SIGTERM and then SIGKILL as Stop sends them, and whatever a child that exited on its own left in its group is ended before the child is judged. A group still there at the bound ends the attempt as failed, whatever the child's own exit was and unjudged, so it is never a success; it is said in the detail, and left says so to the run
const attemptOnce = <L>(run: StepRun<L>, launch: L, attempt: number, fallback: boolean, deps: ConductorDeps<L>): Promise<{ end: AttemptEnd, detail: string | null, startedAt: string, left: boolean }> => {
  const { clock, timers, settings } = deps
  const startedAt = new Date(clock.now()).toISOString()
  const ids = { key: run.key, slot: run.slot, attempt }
  let child: Child
  try {
    child = deps.spawn(launch)
  } catch (error) {
    return Promise.resolve({ end: 'failed' as const, detail: `cannot start: ${messageOf(error)}`, startedAt, left: false })
  }
  deps.onEvent({ kind: 'started', ...ids, fallback })
  return new Promise((resolveAttempt) => {
    const spawnedAt = clock.now()
    let lastActivity = spawnedAt
    let seen: number | string | null = null
    // the attempt's end has been decided: from then on nothing else ends it, and it is answered once its group is gone
    let settled = false
    let markSettled: () => void = () => {}
    const watch: AttemptWatch = { settled: () => settled, ended: new Promise<void>((resolveSettled) => {
      markSettled = resolveSettled
    }) }
    let wake: unknown = null
    let exited = false
    // a status check that is out: no second one starts until it answers, and the wakes go on meanwhile
    let checking = false
    // the reading at the spawn, which the first wake compares against, so a child silent from its start is stalled when the stall window has passed since its spawn
    void deps.activity(launch, child).then((reading) => {
      if (seen === null) seen = reading
    }, () => {})
    const settle = (): boolean => {
      if (settled) return false
      settled = true
      markSettled()
      if (wake !== null) timers.clear(wake)
      wake = null
      return true
    }
    // ends the child's group, or what is left of it, and says why not when it outlived the bound
    const reap = async (): Promise<string | null> => (await endGroup(child, () => exited, timers, settings.killGraceMs)) ? null : `its process group was still there ${Math.round(stopBoundMs / 1000)} seconds after SIGKILL`
    // a group that outlived the bound makes the attempt failed, however it ended otherwise: it is never a success
    const finish = (end: AttemptEnd, detail: string | null, left: string | null): void => {
      const said = left === null ? detail : detail === null ? left : `${detail}; ${left}`
      const ended = left === null ? end : 'failed'
      deps.onEvent({ kind: 'ended', ...ids, end: ended, detail: said })
      resolveAttempt({ end: ended, detail: said, startedAt, left: left !== null })
    }
    // ends a child the watcher gave up on
    const stop = (end: AttemptEnd, detail: string | null): void => {
      if (!settle()) return
      void reap().then((left) => finish(end, detail, left))
    }
    void child.exited.then(async (exit) => {
      exited = true
      if (!settle()) return
      const left = await reap()
      // an exit whose group is still there is not judged: whatever it left behind, the attempt has failed
      if (left !== null) {
        finish('failed', null, left)
        return
      }
      const judged = await deps.judge(launch, exit).catch((error: unknown): Judged => ({ ok: false, end: 'failed', detail: `cannot read its end: ${messageOf(error)}` }))
      finish(judged.ok ? 'succeeded' : judged.end, judged.ok ? null : judged.detail, left)
    })
    // the status check of a stall, beside the wakes: its answer is acted on when it comes, unless the attempt has ended by then, and it is handed the attempt's watch, so it starts nothing once the attempt has settled
    const check = (): void => {
      checking = true
      deps.onEvent({ kind: 'stalled', ...ids })
      void deps.statusCheck(run, launch, watch).catch((error: unknown) => `unknown: the status check failed: ${messageOf(error)}`).then((line) => {
        checking = false
        if (settled) return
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
      if (settled) return
      if (clock.now() - spawnedAt >= settings.timeoutMs) {
        stop('timedOut', `ran past ${Math.round(settings.timeoutMs / 60_000)} minutes`)
        return
      }
      const now = await deps.activity(launch, child).catch(() => seen ?? 0)
      if (settled) return
      if (seen !== null && now !== seen) lastActivity = clock.now()
      seen = now
      if (!checking && clock.now() - lastActivity >= settings.stallMs) check()
      if (!settled) wake = timers.set(() => void tick(), settings.wakeMs)
    }
    wake = timers.set(() => void tick(), settings.wakeMs)
  })
}

// one run: its first attempt, then, when that does not succeed, its one retry on the fallback, which is never started while the first attempt's group is still there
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
    if (ended.left) break
  }
  deps.onEvent({ kind: 'missing', key: run.key, slot: run.slot, attempts })
  return { key: run.key, role: run.role, slot: run.slot, state: 'missing', launch: null, attempts }
}

// every run of the step side by side, answered in the order given once all have ended
export const runStep = <L>(runs: readonly StepRun<L>[], deps: ConductorDeps<L>): Promise<RunOutcome<L>[]> =>
  Promise.all(runs.map((run) => conduct(run, deps)))
