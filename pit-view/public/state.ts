// public/state.ts
// the page's data model: the view from /api/view with patches applied in order, regrouped
// client-side, plus the freshness and sync readings the header and rows show; no DOM here
import type { ClosedRow, ClosedView, FreshnessState, MineRow, MineSection, OpenRow, OtherRow, OthersSection } from '../src/derive.ts'
import type { Patch, Sync, View } from '../src/poller.ts'

export type { Patch, View }

// every open row the view holds, across both sections
export const openRows = (view: Pick<View, 'mine' | 'others'>): OpenRow[] => [
  ...view.mine.groups.flatMap((group) => group.rows),
  ...view.others.groups.flatMap((group) => group.rows),
]

type InFlightCell = { state: string, stackRun?: { ownStatus: string | null } | null }

// whether the row's own latest run is in flight, queued or running: the Agent runs tile's filter predicate in both open tables, and what its count counts. A stack run started from another PR is that PR's run, so a layer that shows one counts by its own
export const runInFlight = (row: { agent: InFlightCell | null }): boolean => {
  const covered = row.agent?.stackRun
  const status = covered == null ? row.agent?.state : covered.ownStatus
  return status === 'queued' || status === 'running'
}

export const countRunsInFlight = (rows: readonly { agent: InFlightCell | null }[]): number => rows.filter(runInFlight).length

// attention order, as the server sorts. Others' Your move: Re-review first, then the rest of the group (the PRs only requested of the viewer), each oldest activity first, so the PR that has waited longest is on top. Every other group keeps Re-review, then Requested of you, then most recent activity first. Across groups, which only the flat list shows, tiers keep this a total order: Re-review in Your move, Re-review elsewhere, the rest of Your move, Requested of you elsewhere, everything else, then Others' Drafts last (Requested of you first inside it). Ties go to the higher number
const attentionTier = (row: OpenRow): number => {
  if (row.section !== 'others') return 4
  if (row.group === 'drafts') return row.flags.some((flag) => flag.kind === 'requestedOfYou') ? 5 : 6
  const reReview = row.flags.some((flag) => flag.kind === 'reReview')
  if (row.group === 'yourMove') return reReview ? 0 : 2
  if (reReview) return 1
  return row.flags.some((flag) => flag.kind === 'requestedOfYou') ? 3 : 4
}

export const attentionOrder = (a: OpenRow, b: OpenRow): number => {
  const tier = attentionTier(a)
  const age = Date.parse(b.lastActivity.at) - Date.parse(a.lastActivity.at)
  return tier - attentionTier(b) || (tier === 0 || tier === 2 ? -age : age) || b.number - a.number
}

// the bot group takes the bot's alias when only one bot appears
export const botGroupLabel = (rows: readonly OtherRow[]): string => {
  const aliases = [...new Set(rows.map((row) => row.author.alias))]
  return aliases.length === 1 && aliases[0] !== undefined ? aliases[0] : 'Bots'
}

// patches carry no groups, so rows are regrouped here; labels, subs and collapsible come from
// the view's own groups, which are always all present and in display order
export const regroup = (
  shape: Pick<View, 'mine' | 'others'>,
  rows: readonly OpenRow[],
): { mine: MineSection, others: OthersSection } => {
  const sorted = [...rows].sort(attentionOrder)
  const mine = sorted.filter((row): row is MineRow => row.section === 'mine')
  const others = sorted.filter((row): row is OtherRow => row.section === 'others')
  return {
    mine: { groups: shape.mine.groups.map((group) => ({ ...group, rows: mine.filter((row) => row.group === group.key) })) },
    others: {
      groups: shape.others.groups.map((group) => {
        const groupRows = others.filter((row) => row.group === group.key)
        return { ...group, label: group.key === 'bots' ? botGroupLabel(groupRows) : group.label, rows: groupRows }
      }),
    },
  }
}

// one patch onto a view: removed and upserted rows by number, closed replaced when present, tiles, counts, sync, sweeps, and the Actions section's workflows replaced whole, repo and viewer only when a config change sent them
export const applyPatch = (view: View, patch: Patch): View => {
  const rows = new Map(openRows(view).map((row) => [row.number, row]))
  for (const number of patch.removed) rows.delete(number)
  for (const row of patch.rows) rows.set(row.number, row)
  return {
    ...view,
    version: patch.version,
    now: patch.now,
    repo: patch.repo ?? view.repo,
    viewer: patch.viewer ?? view.viewer,
    tiles: patch.tiles ?? view.tiles,
    counts: patch.counts ?? view.counts,
    sync: patch.sync ?? view.sync,
    // sent whole, null included, only when it changed; absent leaves the page's own
    autoReview: patch.autoReview === undefined ? view.autoReview : patch.autoReview,
    router: patch.router === undefined ? view.router : patch.router,
    ...(patch.queue === undefined ? {} : { queue: patch.queue }),
    closed: patch.closed ?? view.closed,
    // sent whole when a sweep or its start text changed
    sweeps: patch.sweeps ?? view.sweeps,
    // sent whole when the Actions section changed
    workflows: patch.workflows ?? view.workflows,
    ...regroup(view, [...rows.values()]),
  }
}

// the stream opens first, then the view is fetched: patches wait in the buffer until it arrives
export type Feed = {
  view: View | null
  buffer: Patch[]
  // a view fetch is wanted or in flight; patches are buffered meanwhile
  awaiting: boolean
}

// what the page should do after a step: draw the new view, and fetch /api/view again
export type FeedStep = { feed: Feed, render: boolean, refetch: boolean }

export const emptyFeed = (): Feed => ({ view: null, buffer: [], awaiting: true })

// a reconnect means the page refetches the view and starts again from it; the old view stays shown
export const restartFeed = (feed: Feed): Feed => ({ view: feed.view, buffer: [], awaiting: true })

export const receivePatch = (feed: Feed, patch: Patch): FeedStep => {
  if (feed.awaiting || feed.view === null) return { feed: { ...feed, buffer: [...feed.buffer, patch] }, render: false, refetch: false }
  if (patch.version <= feed.view.version) return { feed, render: false, refetch: false }
  if (patch.version !== feed.view.version + 1) return { feed: { view: feed.view, buffer: [patch], awaiting: true }, render: false, refetch: true }
  return { feed: { ...feed, view: applyPatch(feed.view, patch) }, render: true, refetch: false }
}

// a fetched view is the new base, whatever its version (a restarted server counts from zero
// again); buffered patches at or below it are dropped and the rest applied in order
export const receiveView = (feed: Feed, view: View): FeedStep => {
  const later = feed.buffer.filter((patch) => patch.version > view.version).sort((a, b) => a.version - b.version)
  let current = view
  for (const patch of later) {
    if (patch.version !== current.version + 1) {
      return { feed: { view: current, buffer: later.filter((p) => p.version > current.version), awaiting: true }, render: true, refetch: true }
    }
    current = applyPatch(current, patch)
  }
  return { feed: { view: current, buffer: [], awaiting: false }, render: true, refetch: false }
}

// rows are not re-sent as pending when a cycle starts: while one runs, a row fetched before it
// started is pending; otherwise the row's own state stands
export const rowFreshness = (row: Pick<OpenRow, 'freshness'>, sync: Pick<Sync, 'cycle'>): FreshnessState => {
  const cycle = sync.cycle
  if (cycle !== null && cycle.state === 'running' && Date.parse(row.freshness.fetchedAt) < Date.parse(cycle.startedAt)) return 'pending'
  return row.freshness.state
}

// a Closed row of either range, whichever the table shows, or of the viewer's own dates as last read
export const findClosedRow = (view: { closed: ClosedView }, number: number, custom: { answer: { range: { rows: readonly ClosedRow[] } } | null } | null = null): ClosedRow | undefined =>
  [...view.closed.today.rows, ...view.closed.yesterday.rows, ...custom?.answer?.range.rows ?? []].find((row) => row.number === number)

export const findOpenRow = (view: View, number: number): OpenRow | undefined =>
  openRows(view).find((row) => row.number === number)
