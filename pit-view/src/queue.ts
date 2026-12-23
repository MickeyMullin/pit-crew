// src/queue.ts
// the work queue (section 20 of DESIGN.md): it starts the Ready work items as builds, in the Today order and then Dispatch's, a few at a time and only inside its hours, while its switch is on, and once when Run queue is pressed. The pure rules come first: which items may start and in what order, when the queue is open, and which provider still has room in its week. Then the service that keeps them. Every dependency is an argument
import { isActiveAt, nextActiveStart, startBudget, windowClosesAt } from './autoreview.ts'
import { buildActor } from './build.ts'
import { BuildRefused } from './builds.ts'
import type { StartCheck } from './builds.ts'
import type { BuildView } from './buildstore.ts'
import { defaultQueue } from './config.ts'
import type { ActiveHours, Clock, Config, QueueSettings, RunnerName } from './config.ts'
import type { Timers } from './poller.ts'
import { providerLabels } from './providers.ts'
import type { ProviderProblems } from './providers.ts'
import type { NewQueueLogEntry, QueueSkip, QueueStore } from './queuestore.ts'
import { addDays, hour, iso, localDateOf, minute, startOfDate, startOfDay } from './time.ts'
import type { Meter, UsageView } from './usage.ts'
import type { WorkItemView } from './work.ts'

// ---- which items, in what order

// why an item that could start is left to the owner
export type QueueHold = Extract<QueueSkip, 'manual' | 'lastFailed' | 'lastStopped'>
type Startable = Pick<WorkItemView, 'id' | 'title' | 'action' | 'build' | 'executionPolicy' | 'priority'>

// an item no policy is known for is held as a manual one is: only Dispatch's own word lets a build start without the owner
export const holdOf = (item: Pick<Startable, 'executionPolicy' | 'build'>): QueueHold | null =>
  item.executionPolicy !== 'automatic' ? 'manual' : item.build?.status === 'failed' ? 'lastFailed' : item.build?.status === 'stopped' ? 'lastStopped' : null

// the items a Start button could start now, which leaves out any with a PR, a session, a branch, or a question: those the queue takes, and those it leaves alone. Ranked ones come first, by rank, then the rest by Dispatch's priority, the lowest first
export const queueOf = <Item extends Startable>(items: readonly Item[], ranks: ReadonlyMap<number, number>): { next: Item[], held: { item: Item, why: QueueHold }[] } => {
  const last = Number.POSITIVE_INFINITY
  const ordered = items.filter((item) => item.action.kind === 'start').sort((a, b) => {
    const [rankA, rankB] = [ranks.get(a.id) ?? last, ranks.get(b.id) ?? last]
    if (rankA !== rankB) return rankA - rankB
    const [priorityA, priorityB] = [a.priority ?? last, b.priority ?? last]
    return priorityA === priorityB ? a.id - b.id : priorityA - priorityB
  })
  const next: Item[] = []
  const held: { item: Item, why: QueueHold }[] = []
  for (const item of ordered) {
    const why = holdOf(item)
    if (why === null) next.push(item)
    else held.push({ item, why })
  }
  return { next, held }
}

// ---- when it is open

// whether the switch is on: one whose end has come is off, whatever the config still says
export const switchedOn = (settings: Pick<QueueSettings, 'enabled' | 'until'>, now: number): boolean =>
  settings.enabled && (settings.until === undefined || now < Date.parse(settings.until))

// the settings with a switch-on that has ended taken off, which is how a save and a start of the server leave them
export const settledQueue = (settings: QueueSettings, now: number): QueueSettings => {
  if (!settings.enabled || switchedOn(settings, now)) return settings
  const { until: _until, ...rest } = settings
  return { ...rest, enabled: false }
}

// how long a switch-on lasts, as the header offers it: until the active hours close, for two hours, or until it is turned off
export const queueSpans = ['window', 'twoHours', 'off'] as const
export type QueueSpan = typeof queueSpans[number]

// when the active hours that are open now close, or, while they are shut, when the next ones do; null when none ever open. A window ends by 23:59 at the latest, so the last minute of its day is always shut
export const windowEnd = (hours: ActiveHours, now: number, timeZone: string): number | null => {
  const from = isActiveAt(hours, now, timeZone) ? now : nextActiveStart(hours, now, timeZone)
  if (from === null) return null
  return windowClosesAt(hours, from, startOfDate(addDays(localDateOf(from, timeZone), 1), timeZone) - minute, timeZone)
}

export const untilOf = (span: QueueSpan, hours: ActiveHours, now: number, timeZone: string): number | null =>
  span === 'twoHours' ? now + 2 * hour : span === 'window' ? windowEnd(hours, now, timeZone) : null

// ---- the usage guard

// past this share of its week a provider is skipped whatever its pace
export const usageCeilingPct = 90

const points = (value: number): string => String(Math.round(value))

// why a provider's week leaves no room for a build, or null. A provider with no weekly reading, or whose week has started again since it, is not held back: nothing says it is ahead
export const usageHold = (meter: Pick<Meter, 'pct' | 'pace'> | null, guard: number): { why: Extract<QueueSkip, 'overLimit' | 'aheadOfPace'>, note: string } | null => {
  if (meter === null) return null
  if (meter.pct > usageCeilingPct) return { why: 'overLimit', note: `${points(meter.pct)} percent of its week is used, and past ${usageCeilingPct} it is left alone` }
  if (meter.pace !== null && meter.pct - meter.pace > guard) return { why: 'aheadOfPace', note: `${points(meter.pct)} percent of its week is used with ${points(meter.pace)} percent of the week gone, more than ${guard} points ahead` }
  return null
}

const weekOf = (usage: UsageView | null, runner: RunnerName): Meter | null =>
  usage?.providers.find((provider) => provider.provider === runner)?.meters.find((meter) => meter.window === 'week') ?? null

// ---- the service

// a refusal the routes answer with its status
export class QueueRefused extends Error {
  override name = 'QueueRefused'
  status: number
  constructor (status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type QueueItem = { id: number, title: string }
export type QueueView = {
  // outsideHours: on, but its hours are shut
  state: 'off' | 'on' | 'outsideHours'
  until: string | null
  // when its hours open next while they are shut, and when they close while they are open
  opensAt: string | null
  closesAt: string | null
  dailyLimit: number
  maxBuilds: number
  runners: RunnerName[]
  // every build running, and the queue's own starts of this local day
  running: number
  startedToday: number
  // the first of the items it would start, in order, and how many there are
  next: QueueItem[]
  waiting: number
  // the first of the items it leaves to the owner, and how many there are
  held: (QueueItem & { why: QueueHold })[]
  heldCount: number
  // a pass is under way
  busy: boolean
}

// what one press of Run queue did: the builds started, and each skip, an item's, a provider's, or the pass's own
export type QueueRun = {
  started: (QueueItem & { runner: RunnerName, build: number })[]
  skipped: { id: number | null, title: string | null, runner: RunnerName | null, why: QueueSkip, note: string | null }[]
}

export type QueueDeps = {
  store: QueueStore
  config: () => Config
  // the work items as the Board has them
  items: () => WorkItemView[]
  // null when Dispatch's last read worked, else why the items may be out of date
  unread: () => string | null
  // reads the PRs, and Dispatch after them, again when the last read is not recent; a press of Run queue reads Dispatch again in any case. False when the PRs could not be read
  refresh: (press: boolean) => Promise<boolean>
  // how many builds are running
  running: () => number
  start: (dispatchId: number, runner: RunnerName, check: StartCheck) => Promise<BuildView>
  // why each provider cannot run build-item now
  problems: () => Promise<ProviderProblems>
  usage: () => UsageView | null
  // saves the switch off, unless it has been turned on anew since: until is the end of the switch-on that has ended
  turnOff: (until: string) => Promise<void>
  clock: Clock
  timers: Timers
  timeZone: string
  log: (line: string) => void
  // the view may have changed
  changed: () => void
}

export type Queue = {
  view: () => QueueView
  // looks at the list and starts what may start; joins the pass under way with one more after it
  check: () => Promise<void>
  // Run queue: the list once, now, whatever the switch and the hours say
  runOnce: () => Promise<QueueRun>
  // the config was saved: the switch's change is logged, the timer is set again, and the list is looked at
  configChanged: () => void
  close: () => Promise<void>
}

export const queueSettingsOf = (config: Pick<Config, 'queue'>): QueueSettings => config.queue ?? defaultQueue()

// while it is open the queue looks at least this often, since with no page open nothing else reads the PRs or Dispatch
export const queueTickMs = 15 * minute
// after a refusal every item would meet, or a start that failed, it waits this long before it starts anything by itself
export const queuePauseMs = 15 * minute
// how old the last read of the PRs may be for a start: as old as the default refresh interval, so with a page open they are read no more than they were
export const queueFreshMs = 5 * minute
const longestTimer = 2 ** 31 - 1
const listed = 10

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
const others = (waiting: number): string => waiting <= 1 ? '' : `, and ${waiting - 1} more ${waiting === 2 ? 'waits' : 'wait'} behind it`

export const createQueue = (deps: QueueDeps): Queue => {
  const { store, clock, timers, timeZone, log } = deps
  const settings = (): QueueSettings => queueSettingsOf(deps.config())
  const repo = (): string => deps.config().repo
  let closed = false
  let timer: unknown = null
  // a pass is wanted, a press of Run queue waits, and the loop that serves both, one pass at a time
  let wanted = false
  let press: { resolve: (run: QueueRun) => void, reject: (error: unknown) => void } | null = null
  let active: Promise<void> | null = null
  let pressing = false
  let pausedUntil = 0
  let offAgainAt = 0
  // the switch as last seen, so its changes are logged however they were made
  let seen = { on: settings().enabled, until: settings().until ?? null }

  const write = (...entries: Omit<NewQueueLogEntry, 'repo'>[]): void => {
    try {
      store.log(entries.map((entry) => ({ repo: repo(), ...entry })))
    } catch (error) {
      log(`queue: its log could not be written: ${messageOf(error)}`)
    }
  }

  const startedToday = (): number => store.startedSince(startOfDay(clock.now(), timeZone))

  // why nothing may start at this moment, or null. The press of Run queue passes the switch and the hours, never the limits
  const shut = (once: boolean): { why: Extract<QueueSkip, 'off' | 'outsideHours' | 'dailyLimit' | 'maxBuilds'>, note: string } | null => {
    const { activeHours, dailyLimit, maxBuilds, ...rest } = settings()
    const now = clock.now()
    if (!once && !switchedOn(rest, now)) return { why: 'off', note: 'the switch is off' }
    if (!once && !isActiveAt(activeHours, now, timeZone)) return { why: 'outsideHours', note: 'it is outside the active hours' }
    const [running, today] = [deps.running(), startedToday()]
    const budget = startBudget({ concurrency: maxBuilds, inFlight: running, dailyLimit, startedToday: today, capRoom: Number.POSITIVE_INFINITY })
    if (budget.skip === 'dailyLimit') return { why: 'dailyLimit', note: `${today} of ${dailyLimit} builds were started today` }
    if (budget.count === 0) return { why: 'maxBuilds', note: `${running} of ${maxBuilds} builds are running` }
    return null
  }

  const pass = async (once: boolean): Promise<QueueRun> => {
    const run: QueueRun = { started: [], skipped: [] }
    const entries: Omit<NewQueueLogEntry, 'repo'>[] = []
    const skip = (why: QueueSkip, note: string | null, item: QueueItem | null = null, runner: RunnerName | null = null): void => {
      run.skipped.push({ id: item?.id ?? null, title: item?.title ?? null, runner, why, note })
      entries.push({ decision: 'skipped', reason: why, note, runner, ...(item === null ? {} : { dispatchId: item.id, title: item.title }) })
    }
    const list = (): ReturnType<typeof queueOf<WorkItemView>> => queueOf(deps.items(), store.ranks())
    try {
      const now = shut(once)
      if (now?.why === 'off' || (!once && clock.now() < pausedUntil)) return run
      let { next, held } = list()
      if (now?.why === 'outsideHours') {
        if (next.length > 0) skip('outsideHours', `${next.length} ${next.length === 1 ? 'item waits' : 'items wait'}`)
        return run
      }
      if (now === null) {
        // the list and what is linked are looked at afresh before anything starts, an empty list too: with no page open nothing else reads them, so an item that has become ready since would never be seen
        if (!await deps.refresh(once)) {
          skip('prsUnread', 'GitHub could not be read, so a PR opened since may have been missed')
          return run
        }
        const unread = deps.unread()
        if (unread !== null) {
          skip('dispatchUnread', unread)
          return run
        }
        // turned off meanwhile
        if (shut(once)?.why === 'off') return run
        ;({ next, held } = list())
      }
      for (const { item, why } of held) skip(why, null, item)
      if (next.length === 0) return run
      const problems = now === null ? await deps.problems() : {}
      const told = new Set<RunnerName>()
      const tried = new Set<number>()
      for (;;) {
        if (closed) return run
        // looked at again after every start: a start takes a while, and any of it may have changed
        const waiting = list().next.filter((item) => next.some((each) => each.id === item.id) && !tried.has(item.id))
        const item = waiting[0]
        if (item === undefined) return run
        const why = shut(once)
        if (why !== null) {
          // turned off meanwhile: there is nothing to say of the items
          if (why.why !== 'off') skip(why.why, `${why.note}${others(waiting.length)}`, item)
          return run
        }
        const usable: RunnerName[] = []
        for (const runner of settings().runners) {
          const hold = usageHold(weekOf(deps.usage(), runner), settings().usageGuard)
          const problem = problems[runner]
          if (hold === null && problem === undefined) {
            usable.push(runner)
            continue
          }
          if (told.has(runner)) continue
          told.add(runner)
          if (hold !== null) skip(hold.why, hold.note, null, runner)
          else skip('providerProblem', problem ?? null, null, runner)
        }
        if (usable.length === 0) {
          skip('noRunner', `no provider it may use has room${others(waiting.length)}`, item)
          return run
        }
        tried.add(item.id)
        if (!await startOne(item, usable, once, run, skip, entries)) return run
      }
    } finally {
      write(...entries.splice(0))
    }
  }

  // one item on the first provider that takes it. False when the pass ends with it
  const startOne = async (item: QueueItem, runners: readonly RunnerName[], once: boolean, run: QueueRun, skip: (why: QueueSkip, note: string | null, item: QueueItem) => void, entries: Omit<NewQueueLogEntry, 'repo'>[]): Promise<boolean> => {
    for (const [index, runner] of runners.entries()) {
      // what held it back at the last moment, by the task as Dispatch has it now and the switch, the hours, and the limits as they are now
      const late: { hold: { why: QueueSkip, note: string } | null } = { hold: null }
      const check: StartCheck = ({ task, holder }) => {
        late.hold = task.executionPolicy !== 'automatic'
          ? { why: 'manual', note: 'it was made manual in Dispatch' }
          : holder !== null && holder.actor !== buildActor ? { why: 'claimed', note: `${holder.actor ?? 'someone'} has the task in Dispatch` } : closed ? { why: 'off', note: 'the server is closing' } : shut(once)
        return late.hold?.note ?? null
      }
      try {
        const build = await deps.start(item.id, runner, check)
        run.started.push({ id: item.id, title: item.title, runner, build: build.id })
        entries.push({ decision: 'started', dispatchId: item.id, title: item.title, runner, model: build.model, buildId: build.id, note: once ? 'Run queue was pressed' : null })
        // kept at once: the next start may take a while
        write(...entries.splice(0))
        log(`queue: started build ${build.id} of work item #${item.id} on ${runner}`)
        deps.changed()
        return true
      } catch (error) {
        if (late.hold !== null) {
          skip(late.hold.why, late.hold.note, item)
          return late.hold.why === 'manual' || late.hold.why === 'claimed'
        }
        // no model of this provider fits the task, so the next one is asked
        if (error instanceof BuildRefused && error.status === 422 && index < runners.length - 1) continue
        skip('refused', `${providerLabels[runner]}: ${messageOf(error)}`, item)
        const everyItem = !(error instanceof BuildRefused) || error.everyItem
        if (everyItem) pausedUntil = clock.now() + queuePauseMs
        return !everyItem
      }
    }
    return true
  }

  // a switch-on whose end has come is saved as off, and its end is logged
  const expire = async (): Promise<void> => {
    const { enabled, until } = settings()
    if (!enabled || until === undefined || clock.now() < Date.parse(until)) return
    // one that cannot be saved is tried again in a minute; the switch reads as off meanwhile
    offAgainAt = clock.now() + minute
    await deps.turnOff(until)
    offAgainAt = 0
  }

  const noteSwitch = (): void => {
    const { enabled, until = null } = settings()
    if (enabled === seen.on && until === seen.until) return
    // the end that came is the one last seen, not one the owner chose since
    const ended = !enabled && seen.until !== null && clock.now() >= Date.parse(seen.until)
    seen = { on: enabled, until }
    write(enabled ? { decision: 'turnedOn', note: until === null ? 'until it is turned off' : `until ${until}` } : { decision: 'turnedOff', reason: ended ? 'until' : null })
    log(`queue: turned ${enabled ? `on${until === null ? '' : ` until ${until}`}` : `off${ended ? ', its end time having come' : ''}`}`)
  }

  const drain = async (): Promise<void> => {
    while (!closed && (wanted || press !== null)) {
      if (press !== null) {
        const asked = press
        press = null
        await pass(true).then(asked.resolve, asked.reject)
        continue
      }
      wanted = false
      try {
        await expire()
        await pass(false)
      } catch (error) {
        log(`queue: ${messageOf(error)}`)
      }
    }
  }
  const work = (): Promise<void> => {
    active ??= drain().finally(() => {
      active = null
      // something asked in the moment between the loop's last look and here
      if (!closed && (wanted || press !== null)) return void work()
      plan()
      deps.changed()
    })
    return active
  }
  const check = (): Promise<void> => {
    if (closed) return Promise.resolve()
    wanted = true
    return work()
  }

  // the one timer: the end of the switch-on, the hours opening or closing, or the next look, whichever comes first
  const plan = (): void => {
    if (timer !== null) timers.clear(timer)
    timer = null
    const { enabled, until, activeHours } = settings()
    if (closed || !enabled) return
    const now = clock.now()
    const open = isActiveAt(activeHours, now, timeZone)
    const times = [open ? now + queueTickMs : null, open ? windowEnd(activeHours, now, timeZone) : nextActiveStart(activeHours, now, timeZone)]
    if (until !== undefined) times.push(Math.max(Date.parse(until), offAgainAt))
    const at = Math.min(...times.filter((time): time is number => time !== null))
    if (at === Number.POSITIVE_INFINITY) return
    timer = timers.set(() => {
      timer = null
      void check()
    }, Math.min(Math.max(1, at - now), longestTimer))
  }

  return {
    view: () => {
      const { until, activeHours, dailyLimit, maxBuilds, runners, enabled } = settings()
      const now = clock.now()
      const on = switchedOn({ enabled, ...(until === undefined ? {} : { until }) }, now)
      const open = isActiveAt(activeHours, now, timeZone)
      const { next, held } = queueOf(deps.items(), store.ranks())
      const at = (ms: number | null): string | null => ms === null ? null : iso(ms)
      return {
        state: !on ? 'off' : open ? 'on' : 'outsideHours',
        until: on ? until ?? null : null,
        opensAt: open ? null : at(nextActiveStart(activeHours, now, timeZone)),
        closesAt: open ? at(windowEnd(activeHours, now, timeZone)) : null,
        dailyLimit,
        maxBuilds,
        runners,
        running: deps.running(),
        startedToday: startedToday(),
        next: next.slice(0, listed).map(({ id, title }) => ({ id, title })),
        waiting: next.length,
        held: held.slice(0, listed).map(({ item, why }) => ({ id: item.id, title: item.title, why })),
        heldCount: held.length,
        busy: pressing,
      }
    },
    check,
    runOnce: () => {
      if (closed) return Promise.reject(new QueueRefused(503, 'the server is closing'))
      if (pressing) return Promise.reject(new QueueRefused(409, 'the queue is already being run'))
      pressing = true
      deps.changed()
      return new Promise<QueueRun>((resolve, reject) => {
        press = { resolve, reject }
        void work()
      }).finally(() => {
        pressing = false
        deps.changed()
      })
    },
    configChanged: () => {
      if (closed) return
      noteSwitch()
      pausedUntil = 0
      deps.changed()
      plan()
      void check()
    },
    close: async () => {
      closed = true
      if (timer !== null) timers.clear(timer)
      timer = null
      await active
      press?.reject(new QueueRefused(503, 'the server is closing'))
      press = null
    },
  }
}
