// src/poller.ts
import { runnersUnread } from './runners.ts'
import type { RunnerAvailability } from './runners.ts'
import type { AutoReviewView } from './autoreview.ts'
import type { QueueView } from './queue.ts'
import type { RouterView } from './router.ts'
import type { Cache, CachedView, Cycle, CycleErrorKind, FinishResult, SectionFreshness, SnapshotKind, Trigger } from './cache.ts'
import { expandHome } from './config.ts'
import type { Clock, Config } from './config.ts'
import { deriveView, isMine } from './derive.ts'
import type { ClosedView, Counts, DerivedView, Freshness, MineSection, OpenRow, OthersSection, PersonView, RowRefresh, Tiles } from './derive.ts'
import { closedSearchLimited, fetchClosedPrs, fetchNewPrs, fetchOpenPrs, fetchPr, GhError } from './github.ts'
import type { Gh, RawOpenPr } from './github.ts'
import { agentCell, stackRunCover } from './launcher.ts'
import type { Queueing } from './launcher.ts'
import { runDetail } from './notifications.ts'
import { noneMissing } from './commands.ts'
import type { MissingCommands } from './commands.ts'
import { hermesUnread } from './openrouter.ts'
import type { HermesState } from './openrouter.ts'
import type { PushedNotification } from './notifications.ts'
import { baselineOf, compareRows, runEvent } from './notify.ts'
import type { NotifyEvent, RowBaseline } from './notify.ts'
import { scanReports } from './reports.ts'
import type { ReportInfo, ReportTarget } from './reports.ts'
import { createSweepMemory, sweepOffersOf, sweepsView } from './sweeps.ts'
import type { SweepMemory, SweepsView } from './sweeps.ts'
import { closedSearchWindow, iso } from './time.ts'
import { deriveWorkflows } from './workflowrows.ts'
import type { WorkflowsView } from './workflowrows.ts'
import { fetchWorkflows } from './workflows.ts'

export type { Trigger } from './cache.ts'

// setTimeout and clearTimeout, injected so tests can drive them with a fake clock
export type Timers = { set: (run: () => void, ms: number) => unknown, clear: (handle: unknown) => void }

export const systemTimers: Timers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

// the API shapes in section 3 of DESIGN.md that the server adds around the derived view

export type CycleView = Pick<Cycle, 'id' | 'trigger' | 'state' | 'startedAt' | 'finishedAt' | 'error' | 'errorKind' | 'prsUpdated' | 'prsTotal'>

export type UiSync = { activeClients: number, nextCycleAt: string | null }

export type Sync = {
  refreshSeconds: number
  lastSuccessAt: string | null
  ui: UiSync
  cycle: CycleView | null
  sections: { open: SectionFreshness, closed: SectionFreshness }
}

export type View = {
  version: number
  repo: string
  viewer: PersonView
  sync: Sync
  now: string
  // null until the config has the autoReview key
  autoReview: AutoReviewView | null
  // the fix router's switch and what it sees; null when the work store is not open
  router: RouterView | null
  // the work queue's switch and what it would start; absent when the work store is not open or work items are off, and null in a patch once they are turned off
  queue?: QueueView | null
  tiles: Tiles
  counts: Counts
  mine: MineSection
  others: OthersSection
  closed: ClosedView
  // Dependabot sweeps are their own concept, held beside the rows and not in their Agent cells
  sweeps: SweepsView
  // the Actions section: the configured workflows' runs, below the PR tables
  workflows: WorkflowsView
}

// rows and removed are keyed by PR number, and closed, when not null, replaces the Closed
// section; tiles, counts and sync are merged into the view; repo and viewer appear only when
// a saved config changed them
export type Patch = {
  version: number
  now: string
  rows: OpenRow[]
  removed: number[]
  closed: ClosedView | null
  tiles?: Tiles
  counts?: Counts
  sync?: Sync
  // the sweeps as they now stand, replacing the page's: sent whole whenever a sweep, the repository, or the start text's config changed
  sweeps?: SweepsView
  // the scheduler as it now stands, replacing the page's: sent whole whenever it differs from what was last sent
  autoReview?: AutoReviewView | null
  // the fix router as it now stands, replacing the page's: sent whole whenever it differs from what was last sent
  router?: RouterView | null
  // the work queue as it now stands, on the same terms
  queue?: QueueView | null
  // the Actions section as it now stands, replacing the page's: sent whole whenever it differs from what was last sent
  workflows?: WorkflowsView
  // the notifications just stored, for pages that are open; the rest are read from GET /api/notifications
  notifications?: PushedNotification[]
  repo?: string
  viewer?: PersonView
}

export type PatchBody = Partial<Omit<Patch, 'version' | 'now'>>

export type RefreshResult = { started: boolean, cycle: number | null }

// a one-PR refresh: still open, found closed or merged (and removed from the open rows), or
// failed with GitHub's reason; joined when it rode along with a refresh already in flight
export type PrRefreshResult = {
  number: number
  outcome: 'open' | 'closed' | 'failed'
  joined: boolean
  error: string | null
  errorKind: Extract<RowRefresh, { state: 'failed' }>['errorKind'] | null
}

// Get new: the PRs it added to the cache, by number and by the table each lands in, or why the query failed; joined when it rode along with a Get new already in flight
export type NewPrsResult = {
  repo: string
  outcome: 'done' | 'failed'
  found: number[]
  mine: number[]
  others: number[]
  joined: boolean
  error: string | null
  errorKind: Extract<RowRefresh, { state: 'failed' }>['errorKind'] | null
}

export type Poller = {
  // the whole dashboard from the cache, never waiting on GitHub
  view: () => Promise<View>
  // manual, config and autoReview one-shots; joins a running cycle
  refresh: (trigger: Exclude<Trigger, 'active' | 'interval'>) => RefreshResult
  // fetches one PR and patches its row, outside any cycle; joins a refresh of that PR in flight
  refreshPr: (number: number, repo?: string) => Promise<PrRefreshResult>
  // Get new: one small query for open PRs the cache has never held, added in place and patched, outside any cycle; joins one in flight for the same repo
  fetchNew: (repo?: string) => Promise<NewPrsResult>
  // the refresh that follows a GitHub write: starts after the write settled, so an earlier one in flight, which may have read before the write, is followed by exactly one more
  refreshPrAfterWrite: (repo: string, number: number) => Promise<PrRefreshResult>
  // the clients changed; returns the cycle started or joined under the active rule, or null
  setActive: (activeCount: number, becameActive: boolean) => number | null
  // whatever writes the effective repo or viewer calls this in the same synchronous step: if either differs from what the poller last saw, the notification baseline's generation moves on at once; calling it with no change does nothing
  identityChanged: () => void
  // a saved config replaced `before`; emits the recomputed rows and starts a config cycle when needed
  configChanged: (before: Config) => Promise<void>
  // the launcher created this run in this process, or adopted it as still running at startup; only such runs notify, and each at most once when it settles
  runWatched: (run: { id: number, repo: string, number: number }) => void
  // a run of this PR started, stepped or settled: one patch upserting its row
  runChanged: (repo: string, number: number) => void
  // something that can change a row's Agent cell or the launcher's answer to whether a new review would wait happened: every open row is derived again and sent, whether or not it differs from any earlier one
  queueingChanged: () => void
  // a sweep of this repo started, stepped, or settled: one patch carrying the sweeps whole
  sweepsChanged: (repo: string) => void
  // the scheduler's state may have changed: one patch carrying it, when it differs from what was last sent
  autoReviewChanged: () => void
  // the fix router's view may have changed; pages get it when it did. Quiet, it is only taken as what pages already hold, which is what the server does once before any page can connect
  routerChanged: (quiet?: boolean) => void
  // the same for the work queue's view
  queueChanged: (quiet?: boolean) => void
  // these were just stored: one patch carrying them
  notified: (stored: PushedNotification[]) => void
  // the open rows of the repository in effect, derived from the cache as it is now, every group included
  openRows: () => OpenRow[]
  // resolves once no cycle is running, including any follow-up cycle
  idle: () => Promise<void>
  // how many cycles, one-PR refreshes, and Get new requests hold an open record of what patches carried: one each while in flight, and none once they end or the poller stops
  patchRecords: () => number
  // clears the timer and fails a running cycle; nothing starts afterward
  stop: () => void
  version: () => number
}

export type PollerOptions = {
  cache: Cache
  gh: Gh
  clock: Clock
  timers: Timers
  // the config in effect, read afresh at every step
  config: () => Config
  home: string
  // the machine's IANA zone
  timeZone: string
  // receives every patch, in version order
  emit: (patch: Patch) => void
  log?: (line: string) => void
  // runs before a cycle fetches anything; a throw fails the cycle
  beforeCycle?: () => Promise<void>
  // runs once a cycle has finished without error, with what it removed from the open list; a throw is logged and changes nothing about the cycle
  afterCycle?: (cycle: Cycle, removed: readonly number[]) => void
  // runs once a refresh has read PRs from GitHub and written them to the cache, before the patch that shows them: a one-PR refresh with the PR it read open, and a cycle that finished without error with every open PR its pages read. readStartedMs is when that read of GitHub began (the one-PR query, or the cycle's first page), taken before any request was made, so what the PRs show is no older than it. Pit View settles the marks of posts of unknown outcome here (section 8 of DESIGN.md, Launching runs, Clearing the mark); a throw is logged and changes nothing about the refresh
  afterRead?: (repo: string, prs: readonly RawOpenPr[], readStartedMs: number) => void
  pageSize?: number
  // the active trigger's floor: no cycle when the last one started this recently
  activeFloorMs?: number
  // the sweeps held in memory; none when left out
  sweeps?: SweepMemory
  // receives the notification events a transition produces (section 9); the notifier decides whether the config wants them
  notify?: (events: NotifyEvent[]) => void
  // whether a new review of each kind would wait in the queue now, read from the launcher that decides it; the review buttons in the Agent cells say so. None when left out
  queueing?: () => Queueing
  // whether a Hermes model can be chosen now, as the server last read it; a slot start's confirmation offers a Hermes slot's model only while it can. Unread when left out
  hermes?: () => HermesState
  // which runners cannot run now and why (src/runners.ts), as the server last read it; a slot start's confirmation disables their models. Every runner can run when left out
  runners?: () => RunnerAvailability
  // the Claude commands not installed now, read again for every view, so the buttons that start them follow an install without a restart (src/commands.ts). None missing when left out
  missingCommands?: () => MissingCommands
  // the scheduler's state for the view and its patches; null when left out
  autoReview?: () => AutoReviewView | null
  // the fix router's view; null, or left out, when there is none
  router?: () => RouterView | null
  // the work queue's view; null, or left out, when there is none
  queue?: () => QueueView | null
  // reads the reports folder; the real scan when left out, and a test holds it open to pin the order of events around a config save
  scan?: typeof scanReports
  // reads the configured workflows' runs from GitHub; the real read through gh when left out, and a test holds it open to see a cycle in flight
  fetchWorkflows?: typeof fetchWorkflows
}

// thrown from the page callback to stop pagination once the cycle has failed
class CycleStopped extends Error {
  override name = 'CycleStopped'
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

const cycleView = (cycle: Cycle | null): CycleView | null => cycle === null ? null : {
  id: cycle.id,
  trigger: cycle.trigger,
  state: cycle.state,
  startedAt: cycle.startedAt,
  finishedAt: cycle.finishedAt,
  error: cycle.error,
  errorKind: cycle.errorKind,
  prsUpdated: cycle.prsUpdated,
  prsTotal: cycle.prsTotal,
}

// the cache read once and derived once: what every view and patch is cut from
type Snapshot = { cached: CachedView, view: DerivedView, rows: Map<number, OpenRow> }

// configs whose change needs GitHub again, since they change which rows exist or what they say; actionsWorkflows names the workflows the Actions section reads
export const cycleKeys = ['repo', 'viewer', 'people', 'tickets', 'bots', 'actionsWorkflows'] as const
const reportKeys = ['repo', 'viewer', 'reportsDir'] as const
const capKeys = ['maxConcurrentReviews', 'selfReviewOverCap'] as const

export const createPoller = (options: PollerOptions): Poller => {
  const { cache, gh, clock, timers, home, timeZone, emit } = options
  const scan = options.scan ?? scanReports
  const readWorkflows = options.fetchWorkflows ?? fetchWorkflows
  const config = options.config
  const log = options.log ?? (() => {})
  const activeFloorMs = options.activeFloorMs ?? 30_000
  const pageSize = options.pageSize ?? 100

  let version = 0
  let activeCount = 0
  let timer: unknown = null
  let current: { cycle: Cycle, done: Promise<void> } | null = null
  // a repo change that arrived while a cycle for the old repo ran
  let followUp = false
  let stopped = false
  // the ui part of sync as pages last received it; every view starts with no active client
  let lastUi = JSON.stringify({ activeClients: 0, nextCycleAt: null })
  // the start of the last cycle of any trigger, which both the active and interval rules count from
  let lastStart: number | null = (() => {
    const latest = cache.latestCycle(config().repo)
    return latest === null ? null : Date.parse(latest.startedAt)
  })()

  const notify = options.notify ?? (() => {})
  const sweeps = options.sweeps ?? createSweepMemory(cache)
  // notifications (section 9): the rows as last compared, and the runs this process is responsible for watching, by run id, until each settles
  // the baseline carries the identity it was built for: its repo and viewer, and the generation, which identityChanged bumps at the moment either changes, since work begun before a change away and back cannot be told apart from work of the identity in effect by repo and viewer alone
  let baseline: RowBaseline | null = null
  let generation = 0
  let baselineGeneration = 0
  let identity = { repo: config().repo, viewer: config().viewer }
  const watched = new Map<number, { repo: string, number: number }>()

  // self-review reports for the viewer's PRs, and the head branch each was looked up for
  let reports = new Map<number, ReportInfo>()
  let scanned: Map<number, string> | null = null

  const reportsDir = (settings: Config): string => expandHome(settings.reportsDir, home)

  const ownTargets = (prs: readonly RawOpenPr[], settings: Config): ReportTarget[] =>
    prs.filter((pr) => isMine(pr, settings)).map((pr) => ({ number: pr.number, headRefName: pr.headRefName }))

  // every cached own PR, at the start of each cycle and whenever the config moves the folder
  const rescan = async (settings: Config): Promise<void> => {
    const targets = ownTargets(cache.readView(settings.repo).open.map((row) => row.pr), settings)
    try {
      reports = await scan(reportsDir(settings), targets)
      scanned = new Map(targets.map((target) => [target.number, target.headRefName]))
    } catch (error) {
      log(`reports: cannot scan ${settings.reportsDir}: ${messageOf(error)}`)
      scanned ??= new Map()
    }
  }

  // own PRs a page brings that the cycle's scan did not cover (new, or on a new branch), or with
  // force every own PR given, since a one-PR refresh may be after a new report; keep, checked once the scan answers, drops a target a newer read has moved on from
  const scanNew = async (prs: readonly RawOpenPr[], settings: Config, force = false, keep: (target: ReportTarget) => boolean = () => true): Promise<void> => {
    const known = scanned ?? new Map<number, string>()
    const targets = ownTargets(prs, settings).filter((target) => force || known.get(target.number) !== target.headRefName)
    if (targets.length === 0) return
    try {
      const found = await scan(reportsDir(settings), targets)
      for (const target of targets) {
        if (!keep(target)) continue
        known.set(target.number, target.headRefName)
        const report = found.get(target.number)
        if (report === undefined) {
          reports.delete(target.number)
        } else {
          reports.set(target.number, report)
        }
      }
      scanned = known
    } catch (error) {
      log(`reports: cannot scan ${settings.reportsDir}: ${messageOf(error)}`)
    }
  }

  // one-PR refreshes by repo and number: running, or failed until the row is next fetched
  const rowRefreshes = new Map<string, RowRefresh>()
  const prJobs = new Map<string, Promise<PrRefreshResult>>()
  const prKey = (repo: string, number: number): string => `${repo}#${number}`

  // the launcher's answer to whether a new review would wait; nothing remembers what any page received, since one remembered value cannot describe pages that loaded at different moments
  const noQueueing: Queueing = { review: false, selfReview: false }
  const queueingNow = (): Queueing => options.queueing?.() ?? noQueueing

  // the sweeps as the page holds them, with the post button's offer of every open PR in the cache, rendered or not
  const sweepsNow = (settings: Config, queueing: Queueing): SweepsView => {
    const offers = sweepOffersOf(settings, cache.readView(settings.repo).open.map((row) => row.pr), cache.sweepsFor(settings.repo), cache.runsByPr(settings.repo), cache.postRecords(settings.repo))
    return sweepsView(settings, sweeps, queueing, offers, options.hermes?.() ?? hermesUnread, options.missingCommands?.() ?? noneMissing)
  }

  // the Actions section from the cache as it is now and the config given; derived on every read, so nothing remembers what any page received
  const workflowsNow = (settings: Config): WorkflowsView => {
    const cached = cache.readWorkflows(settings.repo)
    return deriveWorkflows({ repo: settings.repo, snapshot: cached.snapshot, freshness: cached.freshness }, settings)
  }

  const snapshot = (settings: Config, reportMap: ReadonlyMap<number, ReportInfo>, queueing: Queueing = queueingNow()): Snapshot => {
    const cached = cache.readView(settings.repo)
    const runs = cache.latestRuns(settings.repo)
    const history = cache.runsByPr(settings.repo)
    // what Pit View knows of each PR's posts: a post that may have landed offers no report of the PR, and a post on record offers none at its head
    const posts = cache.postRecords(settings.repo)
    // derived on every read from the runs and the PRs as they are now, so nothing remembers which layers a stack run covered
    const cover = stackRunCover(runs.values(), cached.open.map((row) => row.pr))
    // one read of the command files for the whole view, so every row's buttons agree
    const missing = options.missingCommands?.() ?? noneMissing
    const freshness = new Map<number, Freshness>(cached.open.map((row) => [row.number, { state: row.freshness.state, fetchedAt: row.freshness.fetchedAt }]))
    const view = deriveView({
      open: cached.open.map((row) => row.pr),
      defaultBranch: cached.defaultBranch,
      closed: cached.closed?.result.prs ?? [],
      closedLimited: cached.closed !== null && closedSearchLimited(cached.closed.result),
    }, {
      config: settings,
      clock,
      timeZone,
      reports: reportMap,
      freshness: (number) => freshness.get(number) ?? { state: 'current', fetchedAt: iso(clock.now()) },
      refresh: (number) => rowRefreshes.get(prKey(settings.repo, number)) ?? null,
      agent: (pr, stack) => agentCell(pr, settings, runs.get(pr.number), reportMap.get(pr.number), stack, queueing, cover.get(pr.number), history.get(pr.number), posts.get(pr.number), options.hermes?.() ?? hermesUnread, missing, options.runners?.() ?? runnersUnread),
    })
    const rows = new Map<number, OpenRow>()
    for (const group of [...view.mine.groups, ...view.others.groups]) {
      for (const row of group.rows) rows.set(row.number, row)
    }
    return { cached, view, rows }
  }

  // the previous state transitions are compared against, taken from the cache before a fetch changes it; the first load (no successful cycle recorded) fires nothing, while a successful one that found no rows is a baseline like any other, so the next PR to arrive fires. It is kept for one repo and viewer: a change of either rebuilds it silently, and while the viewer is still unresolved (empty) there is none, so nothing compares.
  const ensureBaseline = (settings: Config): void => {
    if (settings.viewer === '') {
      baseline = null
    } else if (baselineFor(settings) === null) {
      const snap = snapshot(settings, reports)
      baseline = baselineOf(settings.repo, settings.viewer, [...snap.rows.values()], snap.cached.lastSuccessAt !== null)
      baselineGeneration = generation
    }
  }

  const identityChanged = (): void => {
    const { repo, viewer } = config()
    if (repo === identity.repo && viewer === identity.viewer) return
    identity = { repo, viewer }
    generation += 1
  }

  // the baseline, if it is for the repo, viewer, and generation in effect
  const baselineFor = (settings: Config): RowBaseline | null =>
    baseline !== null && baseline.repo === settings.repo && baseline.viewer === settings.viewer && baselineGeneration === generation ? baseline : null

  // a cycle or a one-PR refresh that began under an older generation compares nothing; when it succeeds, the baseline for the settings in effect is an empty one unless a newer path has already built one, so the next comparison records the rows and fires nothing
  const installEmptyBaseline = (settings: Config): void => {
    if (settings.viewer === '' || baselineFor(settings) !== null) return
    baseline = baselineOf(settings.repo, settings.viewer, [], false)
    baselineGeneration = generation
  }

  // the next interval cycle: refreshSeconds after the last start of any trigger, only while a client is active
  const nextDue = (): number | null => {
    if (activeCount === 0) return null
    return lastStart === null ? clock.now() : lastStart + config().refreshSeconds * 1000
  }

  const uiSync = (): UiSync => {
    const due = nextDue()
    return { activeClients: activeCount, nextCycleAt: due === null ? null : iso(due) }
  }

  const syncOf = (cached: CachedView, settings: Config): Sync => ({
    refreshSeconds: settings.refreshSeconds,
    lastSuccessAt: cached.lastSuccessAt,
    ui: uiSync(),
    cycle: cycleView(cached.cycle),
    sections: cached.sections,
  })

  const syncNow = (): Sync => syncOf(cache.readView(config().repo), config())

  // the numbers of the rows every patch carried, kept by each cycle, one-PR refresh, and Get new for as long as it is in flight: it compares its end against what it knew before an await, and a row another path sent in between can read as that again while the page holds what was sent. Numbers only, so nothing remembers an answer, and each record ends with its owner
  const records = new Set<Set<number>>()
  const recordingPatches = async <T>(work: (carried: Set<number>) => Promise<T>): Promise<T> => {
    const carried = new Set<number>()
    records.add(carried)
    try {
      return await work(carried)
    } finally {
      records.delete(carried)
    }
  }

  // the one place versions are assigned: exactly one more per patch
  // the sweeps as every page last received them, as JSON; null until a patch carried them. A patch that carries none still carries them when they differ, since a PR's head, its reviews, or a post mark can change a post button's offer with no change to any sweep, and a PR the open tables hide has no row to carry it
  let sentSweeps: string | null = null
  // the Actions section as every page last received it, as JSON, on the same terms: a cycle starting or ending, a read of the workflows, and a config save can each change it with no row changing
  let sentWorkflows: string | null = null

  const patch = (body: PatchBody): void => {
    version += 1
    if (body.sweeps === undefined) {
      const now = sweepsNow(config(), queueingNow())
      if (JSON.stringify(now) !== sentSweeps) body = { ...body, sweeps: now }
    }
    if (body.sweeps !== undefined) sentSweeps = JSON.stringify(body.sweeps)
    if (body.workflows === undefined) {
      const now = workflowsNow(config())
      if (JSON.stringify(now) !== sentWorkflows) body = { ...body, workflows: now }
    }
    if (body.workflows !== undefined) sentWorkflows = JSON.stringify(body.workflows)
    const full: Patch = { version, now: iso(clock.now()), rows: [], removed: [], closed: null, ...body }
    if (full.sync !== undefined) lastUi = JSON.stringify(full.sync.ui)
    for (const carried of records) {
      for (const row of full.rows) carried.add(row.number)
    }
    emit(full)
  }

  // a patch only when the Actions section differs from what the pages last received; patch attaches it
  const emitWorkflowsIfChanged = (): void => {
    if (JSON.stringify(workflowsNow(config())) !== sentWorkflows) patch({})
  }

  const emitUiIfChanged = (): void => {
    if (JSON.stringify(uiSync()) !== lastUi) patch({ sync: syncNow() })
  }

  const schedule = (): void => {
    if (timer !== null) {
      timers.clear(timer)
      timer = null
    }
    // no timer while nothing is active, and none while a cycle runs: its end reschedules
    if (stopped || activeCount === 0 || current !== null) return
    const due = nextDue()
    if (due === null) return
    timer = timers.set(() => {
      timer = null
      if (activeCount === 0 || current !== null || start('interval') === null) schedule()
    }, Math.max(0, due - clock.now()))
  }

  // one patch per arrived open-PR page: its rows (or their removal when the snapshot holds no row for one), tiles, counts, sync
  const applyPage = (numbers: readonly number[], sent: Map<number, string>, carried: Set<number>): void => {
    const settings = config()
    const snap = snapshot(settings, reports)
    const rows: OpenRow[] = []
    const removed: number[] = []
    for (const number of numbers) {
      const row = snap.rows.get(number)
      if (row === undefined) {
        removed.push(number)
      } else {
        rows.push(row)
        sent.set(number, JSON.stringify(row))
      }
    }
    patch({ rows, removed, tiles: snap.view.tiles, counts: snap.view.counts, sync: syncOf(snap.cached, settings) })
    // sent records these answers, so only a patch after this one makes them unknown again
    for (const row of rows) carried.delete(row.number)
  }

  const applyClosed = (): void => {
    const settings = config()
    const snap = snapshot(settings, reports)
    patch({ closed: snap.view.closed, tiles: snap.view.tiles, sync: syncOf(snap.cached, settings) })
  }

  // the end of a cycle: removals, every row that changed since its page patch (based-on indications span
  // pages), that another patch carried since then, or that the cycle never reached (now stale), and the final sync
  const applyFinish = (finished: FinishResult, sent: ReadonlyMap<number, string>, carried: ReadonlySet<number>): void => {
    const settings = config()
    const snap = snapshot(settings, reports)
    const rows = [...snap.rows.values()].filter((row) => carried.has(row.number) || sent.get(row.number) !== JSON.stringify(row))
    patch({ rows, removed: finished.removed, tiles: snap.view.tiles, counts: snap.view.counts, sync: syncOf(snap.cached, settings) })
  }

  const run = async (cycle: Cycle, carried: Set<number>): Promise<void> => {
    const { repo } = cycle
    let failure: string | null = null
    let failureKind: CycleErrorKind | null = null
    let pagesDone = 0
    const sent = new Map<number, string>()
    let startedGeneration = generation
    const startedUnresolved = config().viewer === ''
    if (!stopped && config().repo === repo) ensureBaseline(config())
    const live = (): boolean => !stopped && failure === null
    // a cycle for a repo the config has since left still fills the cache but patches nothing
    const shown = (): boolean => config().repo === repo

    const fail = (kind: SnapshotKind, page: number | null, error: unknown): void => {
      if (stopped) return
      const message = messageOf(error)
      if (failure === null) {
        failure = message
        failureKind = error instanceof GhError ? error.kind : 'internal'
      }
      try {
        cache.recordError(cycle.id, kind, page, message)
      } catch (recordError) {
        log(`cycle ${cycle.id}: cannot record the error: ${messageOf(recordError)}`)
      }
      log(`cycle ${cycle.id}: ${kind}${page === null ? '' : ` ${page}`} failed: ${message}`)
    }

    try {
      await options.beforeCycle?.()
    } catch (error) {
      fail('open-page', 1, error)
    }
    // a cycle that began with the viewer unresolved has no baseline and has fetched nothing yet, and it may be the one whose beforeCycle just resolved the viewer, so its generation starts here
    if (startedUnresolved) startedGeneration = generation
    // a viewer that was unresolved at the start is known now: its first comparison is a baseline. A cycle the generation has left installs nothing here, so that it installs nothing if it goes on to fail
    if (live() && startedGeneration === generation && config().repo === repo && baselineFor(config()) === null && config().viewer !== '') {
      baseline = baselineOf(repo, config().viewer, [], false)
      baselineGeneration = generation
    }
    if (live()) await rescan(config())

    // the newest accepted open PRs this cycle's own pages wrote, keyed by PR number so a PR seen on two pages keeps the later accepted copy, and when the first of those reads began, for afterRead
    const pagesRead = new Map<number, RawOpenPr>()
    let readStartedAt: number | null = null
    if (live()) {
      const window = closedSearchWindow(clock, { todayStartsAt: config().todayStartsAt, timeZone })
      readStartedAt = clock.now()
      // the two fetch units run concurrently; the first failure stops both
      const openUnit = fetchOpenPrs(gh, repo, async (page) => {
        if (!live()) throw new CycleStopped()
        await scanNew(page.prs, config())
        if (!live()) throw new CycleStopped()
        const written = cache.writeOpenPage(cycle.id, page)
        for (const row of written) pagesRead.set(row.number, row.pr)
        // a row the cycle fetched no longer carries its own failed refresh
        for (const row of written) {
          if (rowRefreshes.get(prKey(repo, row.number))?.state === 'failed') rowRefreshes.delete(prKey(repo, row.number))
        }
        pagesDone = page.page
        if (shown()) applyPage(written.map((row) => row.number), sent, carried)
      }, { pageSize }).then(() => {}, (error: unknown) => {
        if (!(error instanceof CycleStopped)) fail('open-page', pagesDone + 1, error)
      })
      const closedUnit = fetchClosedPrs(gh, repo, window.from, window.to, { pageSize }).then((result) => {
        if (!live()) return
        cache.writeClosed(cycle.id, result)
        if (shown()) applyClosed()
      }).catch((error: unknown) => fail('closed', null, error))
      // the Actions section's read-only REST calls, a third unit beside the two: it neither fails the cycle nor stops with it, so a repository without Actions, or a token that cannot read them, never marks the PRs stale. A failure keeps the cached runs and records why for the section alone
      // a config built without the key, as a hand-made one in a test can be, reads nothing
      const names = config().actionsWorkflows ?? []
      const actionsUnit = names.length === 0 ? Promise.resolve() : readWorkflows(gh, repo, names).then((result) => {
        if (stopped) return
        cache.writeWorkflows(cycle.id, result)
        if (shown()) emitWorkflowsIfChanged()
      }, (error: unknown) => {
        if (stopped) return
        const message = messageOf(error)
        log(`cycle ${cycle.id}: actions failed: ${message}`)
        try {
          cache.recordWorkflowsError(cycle.id, message, error instanceof GhError ? error.kind : 'internal')
        } catch (recordError) {
          log(`cycle ${cycle.id}: cannot record the actions error: ${messageOf(recordError)}`)
        }
        if (shown()) emitWorkflowsIfChanged()
      })
      await Promise.all([openUnit, closedUnit, actionsUnit])
    }

    if (stopped) return
    // keep only PRs whose newest cache writer is still this cycle, dropping any a newer one-PR refresh overwrote mid-cycle
    const accepted = failure === null && readStartedAt !== null ? [...pagesRead.values()].filter((pr) => cache.cycleCurrent(cycle.id, pr.number)) : []
    const finished = cache.finishCycle(cycle.id, failure, failureKind)
    if (failure === null && readStartedAt !== null && accepted.length > 0) read(repo, accepted, readStartedAt)
    log(`cycle ${cycle.id} (${cycle.trigger}) ${failure === null ? `finished: ${finished.cycle.prsUpdated} PRs, ${finished.removed.length} removed` : `failed: ${failure}`}`)
    if (shown()) applyFinish(finished, sent, carried)
    if (failure === null) {
      try {
        options.afterCycle?.(finished.cycle, finished.removed)
      } catch (error) {
        log(`cycle ${cycle.id}: after it finished: ${messageOf(error)}`)
      }
    }
    // only a finished cycle compares; after a failed one the next success compares against the same baseline, so a transition is neither lost nor fired from stale rows, and a failed one the generation has left installs nothing, so the next cycle or refresh rebuilds from the cache
    if (failure === null && shown()) {
      const current = config()
      if (startedGeneration !== generation) {
        installEmptyBaseline(current)
        return
      }
      const known = baselineFor(current)
      if (known !== null) notify(compareRows(known, snapshot(current, reports).rows))
    }
  }

  const settle = (cycle: Cycle): void => {
    if (current?.cycle.id === cycle.id) current = null
    if (stopped) return
    if (followUp) {
      followUp = false
      if (start('config') !== null) return
    }
    schedule()
  }

  const start = (trigger: Trigger): Cycle | null => {
    if (stopped || current !== null) return null
    let cycle: Cycle
    try {
      cycle = cache.startCycle(config().repo, trigger)
    } catch (error) {
      log(`cannot start a ${trigger} cycle: ${messageOf(error)}`)
      // counted as a start, so a broken cache retries at the interval rather than at once
      lastStart = clock.now()
      schedule()
      return null
    }
    lastStart = clock.now()
    const entry = { cycle, done: Promise.resolve() }
    current = entry
    schedule()
    log(`cycle ${cycle.id} (${trigger}) started`)
    patch({ sync: syncNow() })
    entry.done = recordingPatches((carried) => run(cycle, carried))
      .catch((error: unknown) => {
        log(`cycle ${cycle.id} crashed: ${messageOf(error)}`)
        if (cache.cycle(cycle.id)?.state === 'running') cache.finishCycle(cycle.id, `internal error: ${messageOf(error)}`, 'internal')
      })
      .finally(() => settle(cycle))
    return cycle
  }

  const refresh = (trigger: Exclude<Trigger, 'active' | 'interval'>): RefreshResult => {
    if (current !== null) return { started: false, cycle: current.cycle.id }
    const cycle = start(trigger)
    return { started: cycle !== null, cycle: cycle?.id ?? null }
  }

  // one PR on its own: a patch marking its row refreshing, the fetch, then one patch with that row, any other its change moved (based-on indications), and any another patch carried during the fetch, or its removal once closed; a failure stays on the row and never touches the cycles, so the board does not read offline. repo is the repository the caller meant (a write's), not whatever the configuration says now: while it is not the one in effect, the cache of that repository is still refreshed, but nothing of it reaches the board, the baseline, or a notification
  // what a refresh read, handed on once it is in the cache (afterRead)
  const read = (repo: string, prs: readonly RawOpenPr[], readStartedMs: number): void => {
    if (options.afterRead === undefined) return
    try {
      options.afterRead(repo, prs, readStartedMs)
    } catch (error) {
      log(`after reading ${repo}: ${messageOf(error)}`)
    }
  }

  const runPrRefresh = async (number: number, repo: string, carried: ReadonlySet<number>): Promise<PrRefreshResult> => {
    const settings = config()
    const key = prKey(repo, number)
    const startedGeneration = generation
    const shown = (): boolean => !stopped && config().repo === repo
    const before = shown() ? snapshot(settings, reports) : null
    if (shown()) ensureBaseline(settings)
    rowRefreshes.set(key, { state: 'running', startedAt: iso(clock.now()) })
    const started = shown() ? snapshot(settings, reports).rows.get(number) : undefined
    if (started !== undefined) patch({ rows: [started] })
    let outcome: PrRefreshResult['outcome'] = 'failed'
    let failure: Extract<RowRefresh, { state: 'failed' }> | null = null
    try {
      // numbered before the read begins, so a newer read that lands first is not overwritten by this older one
      const ticket = cache.beginRefresh()
      // when this read of GitHub began, taken before the request, so a slow answer is judged as old as it may be
      const readStartedAt = clock.now()
      const found = await fetchPr(gh, repo, number)
      if (!stopped) {
        if (found.state === 'OPEN') {
          if (shown()) await scanNew([found.pr], config(), true)
          const written = cache.writePr(repo, found.pr, found.defaultBranch, ticket)
          // only an accepted read settles marks: a stale response rejected by writePr carries older state than the cache already holds
          if (written?.pr === found.pr) read(repo, [found.pr], readStartedAt)
        } else {
          // the next cycle's closed search shows it in Closed
          cache.closePr(repo, number, ticket)
        }
        // what the cache holds now, which is the newer read's answer when one got there first
        outcome = cache.readView(repo).open.some((row) => row.number === number) ? 'open' : 'closed'
      }
      rowRefreshes.delete(key)
    } catch (error) {
      failure = { state: 'failed', at: iso(clock.now()), error: messageOf(error), errorKind: error instanceof GhError ? error.kind : 'internal' }
      rowRefreshes.set(key, failure)
      log(`PR #${number}: refresh failed: ${failure.error}`)
    }
    // what happens now is decided by what is on show now: a refresh that began off the board has no earlier rows to tell a change by, so it sends them all, and the only ones it can have removed are its own and those another patch carried meanwhile
    if (shown()) {
      const next = snapshot(config(), reports)
      const rows = [...next.rows.values()].filter((row) => row.number === number || carried.has(row.number) || !same(row, before?.rows.get(row.number)))
      const removed = [...new Set([...(before === null ? [number] : before.rows.keys()), ...carried])].filter((known) => !next.rows.has(known))
      patch({ rows, removed, tiles: next.view.tiles, counts: next.view.counts })
      if (failure === null) {
        if (startedGeneration !== generation) {
          installEmptyBaseline(config())
        } else {
          const known = baselineFor(config())
          if (known !== null) notify(compareRows(known, next.rows, number))
        }
      }
    }
    return { number, outcome, joined: false, error: failure?.error ?? null, errorKind: failure?.errorKind ?? null }
  }

  const refreshPr = (number: number, repo: string = config().repo): Promise<PrRefreshResult> => {
    const key = prKey(repo, number)
    const running = prJobs.get(key)
    if (running !== undefined) return running.then((result) => ({ ...result, joined: true }))
    const job = recordingPatches((carried) => runPrRefresh(number, repo, carried)).finally(() => prJobs.delete(key))
    prJobs.set(key, job)
    return job
  }

  // Get new (section 3 of DESIGN.md, POST /api/prs/new): every PR created after the newest one the cache holds is new, read page by page, and only those are added, each only while the cache holds no row for it. No cycle is started, joined, or delayed; one patch carries what it added, and a failure or nothing new sends none
  const newJobs = new Map<string, Promise<NewPrsResult>>()
  const runFetchNew = async (repo: string, carried: ReadonlySet<number>): Promise<NewPrsResult> => {
    const startedGeneration = generation
    const shown = (): boolean => !stopped && config().repo === repo
    const before = shown() ? snapshot(config(), reports) : null
    if (shown()) ensureBaseline(config())
    const added: RawOpenPr[] = []
    let failure: Extract<RowRefresh, { state: 'failed' }> | null = null
    try {
      // numbered before the read begins, so a cycle that started later and listed every open PR wins over this older answer
      const ticket = cache.beginRefresh()
      // the PRs held when the press began mark where the new ones end, so a newer PR another read writes between pages does not cut the walk short; addPr still refuses it. Every page answers before anything is added, so a failure partway leaves the cache as it was
      const held = cache.heldNumbers(repo)
      const newest = await fetchNewPrs(gh, repo, (number) => held.has(number))
      const fresh = newest.prs
      if (!stopped) {
        for (const pr of fresh) {
          if (cache.addPr(repo, pr, newest.defaultBranch, ticket) !== null) added.push(pr)
        }
      }
      // the viewer's new PRs may already have a self-review report; a newer read that moved one to another branch while the scan ran keeps its own
      if (added.length > 0 && shown()) await scanNew(added, config(), false, (target) => cache.readPr(repo, target.number)?.pr.headRefName === target.headRefName)
    } catch (error) {
      failure = { state: 'failed', at: iso(clock.now()), error: messageOf(error), errorKind: error instanceof GhError ? error.kind : 'internal' }
      log(`get new: ${repo}: failed: ${failure.error}`)
    }
    const numbers = added.map((pr) => pr.number)
    if (added.length > 0) log(`get new: ${repo}: added ${numbers.map((number) => `#${number}`).join(', ')}`)
    if (added.length > 0 && shown()) {
      const next = snapshot(config(), reports)
      const rows = [...next.rows.values()].filter((row) => numbers.includes(row.number) || carried.has(row.number) || !same(row, before?.rows.get(row.number)))
      const removed = [...new Set([...(before?.rows.keys() ?? []), ...carried])].filter((known) => !next.rows.has(known))
      patch({ rows, removed, tiles: next.view.tiles, counts: next.view.counts })
      if (startedGeneration !== generation) {
        installEmptyBaseline(config())
      } else {
        const known = baselineFor(config())
        if (known !== null) notify(numbers.flatMap((number) => compareRows(known, next.rows, number)))
      }
    }
    const settings = config()
    return {
      repo,
      outcome: failure === null ? 'done' : 'failed',
      found: numbers,
      mine: added.filter((pr) => isMine(pr, settings)).map((pr) => pr.number),
      others: added.filter((pr) => !isMine(pr, settings)).map((pr) => pr.number),
      joined: false,
      error: failure?.error ?? null,
      errorKind: failure?.errorKind ?? null,
    }
  }

  const fetchNew = (repo: string = config().repo): Promise<NewPrsResult> => {
    const running = newJobs.get(repo)
    if (running !== undefined) return running.then((result) => ({ ...result, joined: true }))
    const job = recordingPatches((carried) => runFetchNew(repo, carried)).finally(() => newJobs.delete(repo))
    newJobs.set(repo, job)
    return job
  }

  // a refresh in flight may have read GitHub before the write, so joining it could show the old state; one more starts when it ends, and any number of asks meanwhile share that one
  const afterWrite = new Map<string, Promise<PrRefreshResult>>()
  const refreshPrAfterWrite = (repo: string, number: number): Promise<PrRefreshResult> => {
    const key = prKey(repo, number)
    const running = prJobs.get(key)
    if (running === undefined) return refreshPr(number, repo)
    const queued = afterWrite.get(key)
    if (queued !== undefined) return queued
    const next = running.catch(() => undefined).then(() => {
      afterWrite.delete(key)
      return refreshPr(number, repo)
    })
    afterWrite.set(key, next)
    return next
  }

  const setActive = (count: number, becameActive: boolean): number | null => {
    activeCount = count
    let joined: number | null = null
    if (becameActive && !stopped) {
      if (current !== null) joined = current.cycle.id
      else if (lastStart === null || clock.now() - lastStart > activeFloorMs) joined = start('active')?.id ?? null
    }
    schedule()
    emitUiIfChanged()
    return joined
  }

  const configChanged = async (before: Config): Promise<void> => {
    // synchronously, before any await: a change made in the caller's own synchronous step, such as the login a save just looked up, is noted here
    identityChanged()
    const previousReports = reports
    if (reportKeys.some((key) => !same(before[key], config()[key]))) await rescan(config())
    // read after the rescan, so the new config is the one in effect now and not one taken before the await
    const after = config()
    const changed = (key: keyof Config): boolean => !same(before[key], after[key])
    // both sides come from the cache as it is now, so the difference is the config's alone
    const queueing = queueingNow()
    const previous = snapshot(before, previousReports, queueing)
    const next = snapshot(after, reports, queueing)
    // a cap or overage setting that moved can change the review buttons of every row, which the launcher cannot announce since it reads the config as it is
    const everyRow = capKeys.some(changed)
    const body: PatchBody = {
      rows: [...next.rows.values()].filter((row) => everyRow || !same(row, previous.rows.get(row.number))),
      removed: [...previous.rows.keys()].filter((number) => !next.rows.has(number)),
      closed: same(previous.view.closed, next.view.closed) ? null : next.view.closed,
      tiles: next.view.tiles,
      counts: next.view.counts,
      sync: syncOf(next.cached, after),
    }
    // the repository, the viewer, and cloneDir all show in the sweep's start text, and the cap can change what Run sweep says, as it can a row's buttons
    const sweepsBefore = sweepsNow(before, queueing)
    const sweepsAfter = sweepsNow(after, queueing)
    if (everyRow || !same(sweepsBefore, sweepsAfter)) body.sweeps = sweepsAfter
    if (changed('repo')) body.repo = after.repo
    if (!same(previous.view.viewer, next.view.viewer)) body.viewer = next.view.viewer
    patch(body)
    if (changed('refreshSeconds')) schedule()
    if (!cycleKeys.some(changed)) return
    // a running cycle for the same repo is joined; one for the old repo is followed by a fresh one
    if (current !== null && current.cycle.repo !== after.repo) {
      followUp = true
    } else {
      refresh('config')
    }
  }

  const runWatched = (run: { id: number, repo: string, number: number }): void => {
    watched.set(run.id, { repo: run.repo, number: run.number })
  }

  // something that can change the queue answer happened: every open row of the repository on show, and Run sweep, go with the answer now, whether or not it differs from any earlier one
  const queueingChanged = (): void => {
    if (stopped) return
    const settings = config()
    const queueing = queueingNow()
    patch({ rows: [...snapshot(settings, reports, queueing).rows.values()], sweeps: sweepsNow(settings, queueing) })
  }

  const runChanged = (repo: string, number: number): void => {
    if (stopped) return
    // the rows go out with the launcher's one coalesced announcement (queueingChanged), which every run change marks, so this sends none and derives only for a notification
    // a watched run is looked up by id, so it counts even when its PR has left the open rows; once settled it is forgotten, which is what makes it fire at most once
    for (const [id, found] of watched) {
      if (found.repo !== repo || found.number !== number) continue
      const run = cache.getRun(id)
      // a review waiting in the queue has not settled either
      if (run?.status === 'running' || run?.status === 'queued') continue
      watched.delete(id)
      // the repository in effect is the run's own, decided here and not by any scan in flight
      if (run === null || config().repo !== repo) continue
      const row = snapshot(config(), reports, queueingNow()).rows.get(number)
      const event = runEvent(repo, { number, title: row?.title ?? null }, run, runDetail(run))
      if (event !== null) notify([event])
    }
  }

  // the sweeps go out whole, the post buttons' offers with them, since a sweep that settles, starts, or records a post changes what they offer
  const sweepsChanged = (repo: string): void => {
    if (stopped) return
    const settings = config()
    if (settings.repo === repo) patch({ sweeps: sweepsNow(settings, queueingNow()) })
  }

  // what the pages last received; a server with no scheduler state has nothing to send
  let sentAutoReview = JSON.stringify(null)
  const autoReviewNow = (): AutoReviewView | null => options.autoReview?.() ?? null

  const autoReviewChanged = (): void => {
    if (stopped) return
    const now = autoReviewNow()
    const text = JSON.stringify(now)
    if (text === sentAutoReview) return
    sentAutoReview = text
    patch({ autoReview: now })
  }

  let sentRouter = JSON.stringify(null)
  const routerNow = (): RouterView | null => options.router?.() ?? null

  const routerChanged = (quiet = false): void => {
    if (stopped) return
    const now = routerNow()
    const text = JSON.stringify(now)
    if (text === sentRouter) return
    sentRouter = text
    if (!quiet) patch({ router: now })
  }

  let sentQueue = JSON.stringify(null)
  const queueNow = (): QueueView | null => options.queue?.() ?? null

  const queueChanged = (quiet = false): void => {
    if (stopped) return
    const now = queueNow()
    const text = JSON.stringify(now)
    if (text === sentQueue) return
    sentQueue = text
    if (!quiet) patch({ queue: now })
  }

  const notified = (stored: PushedNotification[]): void => {
    if (!stopped) patch({ notifications: stored })
  }

  const openRows = (): OpenRow[] => [...snapshot(config(), reports).rows.values()]

  const view = async (): Promise<View> => {
    if (scanned === null) await rescan(config())
    // read and derive in one synchronous step, so version matches what the view holds
    const settings = config()
    const snap = snapshot(settings, reports)
    const queue = queueNow()
    return {
      version,
      repo: settings.repo,
      viewer: snap.view.viewer,
      sync: syncOf(snap.cached, settings),
      now: snap.view.now,
      autoReview: autoReviewNow(),
      router: routerNow(),
      ...(queue === null ? {} : { queue }),
      tiles: snap.view.tiles,
      counts: snap.view.counts,
      mine: snap.view.mine,
      others: snap.view.others,
      closed: snap.view.closed,
      sweeps: sweepsNow(settings, queueingNow()),
      workflows: workflowsNow(settings),
    }
  }

  const idle = async (): Promise<void> => {
    while (current !== null) await current.done
  }

  const stop = (): void => {
    if (stopped) return
    stopped = true
    if (timer !== null) timers.clear(timer)
    timer = null
    records.clear()
    if (current !== null) {
      try {
        cache.finishCycle(current.cycle.id, 'stopped: Pit View shut down before the cycle finished', 'interrupted')
      } catch (error) {
        log(`cannot close cycle ${current.cycle.id}: ${messageOf(error)}`)
      }
      current = null
    }
  }

  return { view, refresh, refreshPr, fetchNew, refreshPrAfterWrite, setActive, identityChanged, configChanged, runWatched, runChanged, queueingChanged, sweepsChanged, autoReviewChanged, routerChanged, queueChanged, notified, openRows, idle, patchRecords: () => records.size, stop, version: () => version }
}
