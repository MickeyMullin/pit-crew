// src/work.ts
// work items (section 13 of DESIGN.md): the stage, a pure function of what is linked; auto-linking a PR to a work item by its ticket key or a dispatch-<id> branch token; and the service the routes and the poll cycle use, over the work store's read copy of Dispatch and its links
import type { DatabaseSync } from 'node:sqlite'
import type { RunStatus } from './cache.ts'
import type { Clock, Config, WorkSettings } from './config.ts'
import type { ClosedRow, OpenRow } from './derive.ts'
import { explainStage, laneOfStage } from './board.ts'
import type { CardAction, Lane } from './board.ts'
import type { BuildFact } from './buildstore.ts'
import { DispatchError } from './dispatch.ts'
import type { ChecklistItem, DispatchBlocker, DispatchClient, DispatchNote, DispatchStatus, DispatchTask, Follower } from './dispatch.ts'
import type { OwningSession } from './sessionlines.ts'
import { webUrl } from './tickets.ts'

// the stage table, in the order its rules are tried: the first that matches wins
export const stages = ['done', 'verify', 'needsYou', 'agentsWorking', 'waitingOnReview', 'building', 'blocked', 'ready', 'planned'] as const
export type Stage = typeof stages[number]
export const stageLabels: Readonly<Record<Stage, string>> = {
  done: 'Done',
  verify: 'Verify',
  needsYou: 'Needs you',
  agentsWorking: 'Agents working',
  waitingOnReview: 'Waiting on review',
  building: 'Building',
  blocked: 'Blocked',
  ready: 'Ready',
  planned: 'Planned',
}
export const isStage = (value: unknown): value is Stage => stages.includes(value as Stage)

// what a linked PR is: open, a draft, merged, closed without merging, or left the open list with no outcome seen
export type PrState = 'open' | 'draft' | 'merged' | 'closed' | 'unknown'
// the attention record's states (section 4 of the plan); open, routed, and needsYou are still open
export type AttentionState = 'open' | 'routed' | 'fixed' | 'skipped' | 'needsYou' | 'gone'
const openAttention: readonly string[] = ['open', 'routed', 'needsYou']

export type StageInput = {
  status: DispatchStatus
  // Dispatch's readiness
  ready: boolean
  blockers: number
  prs: readonly { state: PrState, approvedMergeable: boolean }[]
  attention: readonly { state: string }[]
  // a linked session: when it last wrote to its file, and whether it stopped with a question
  sessions: readonly { lastAt: string | null, question: boolean }[]
  // Pit View's runs on the linked PRs
  runs: readonly { status: RunStatus }[]
  // active links of kind branch
  branches: number
  // active links of every kind, register lines and tickets included
  links: number
  // the item's newest build (section 13 of DESIGN.md, Builds); null or absent with none
  build?: Pick<BuildFact, 'status'> | null
  now: number
}

// a session counts as working while it wrote to its file this recently
export const agentWindowMs = 3 * 60_000

// the stage table of section 13 of DESIGN.md, first match wins. Every linked PR counts, a PR closed without merging too: it keeps an item out of Verify, and an item with one is past having no PR
export const stageOf = (input: StageInput): Stage => {
  const prs = input.prs
  if (input.status === 'done') return 'done'
  if (prs.length > 0 && prs.every((pr) => pr.state === 'merged')) return 'verify'
  if (input.attention.some((record) => record.state === 'needsYou')
    || input.sessions.some((session) => session.question)
    || input.runs.some((run) => run.status === 'needsInput')
    || input.build?.status === 'needsInput'
    || prs.some((pr) => pr.state === 'open' && pr.approvedMergeable)) return 'needsYou'
  if (input.sessions.some((session) => session.lastAt !== null && input.now - Date.parse(session.lastAt) <= agentWindowMs)
    || input.runs.some((run) => run.status === 'running' || run.status === 'queued')
    || input.build?.status === 'running') return 'agentsWorking'
  if (prs.some((pr) => pr.state === 'open') && !input.attention.some((record) => openAttention.includes(record.state))) return 'waitingOnReview'
  // past the rule above, an open PR has attention the router is to fix, or is fixing: its work goes on
  if (prs.some((pr) => pr.state === 'draft' || pr.state === 'open') || (prs.length === 0 && (input.branches > 0 || input.sessions.length > 0))) return 'building'
  if (input.blockers > 0) return 'blocked'
  // it could start again, but its last build failed: the owner looks first (section 20 of DESIGN.md, What it starts). Past the rules above it has no open PR, branch, or session
  if (input.ready && prs.length === 0 && input.build?.status === 'failed') return 'needsYou'
  if (input.ready && input.links === 0) return 'ready'
  return 'planned'
}

// a PR as auto-linking and the stage read it
export type PrFact = { number: number, title: string, url: string, headRef: string, tickets: string[], state: PrState, approvedMergeable: boolean }

const keysOf = (tickets: readonly { label: string }[]): string[] => tickets.map((ticket) => ticket.label.toUpperCase()).filter((label) => label !== 'NO-TICKET')

export const prFactOfOpen = (row: OpenRow): PrFact => ({
  number: row.number,
  title: row.title,
  url: row.url,
  headRef: row.headRef,
  tickets: keysOf(row.tickets),
  state: row.group === 'drafts' ? 'draft' : 'open',
  approvedMergeable: row.group === 'readyToMerge',
})

export const prFactOfClosed = (row: ClosedRow): PrFact => ({
  number: row.number,
  title: row.title,
  url: row.url,
  headRef: row.headRef,
  tickets: keysOf(row.tickets),
  state: row.outcome === 'merged' ? 'merged' : 'closed',
  approvedMergeable: false,
})

export type LinkKind = 'pr' | 'session' | 'handoff' | 'register' | 'ticket' | 'branch'
export const linkKinds: readonly LinkKind[] = ['pr', 'session', 'handoff', 'register', 'ticket', 'branch']
export type LinkOrigin = 'auto' | 'manual' | 'launch'

export type LinkRow = { id: number, dispatchId: number, kind: string, ref: string, origin: string | null, actor: string | null, createdAt: string | null, removedAt: string | null }

// a PR link's ref: the repository and the number, so a second repository later needs no new column
export const prRef = (repo: string, number: number): string => `${repo}#${number}`
export const prNumberOfRef = (repo: string, ref: string): number | null => {
  if (!ref.startsWith(`${repo}#`)) return null
  const number = Number(ref.slice(repo.length + 1))
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

// a branch that names its Dispatch task: dispatch-<id>, in any case, not inside a longer word or number
export const branchTaskId = (branch: string): number | null => {
  const match = /(?:^|[^a-z0-9])dispatch-(\d{1,9})(?![0-9])/i.exec(branch)
  return match === null ? null : Number(match[1])
}

export type LinkPlan = { add: { dispatchId: number, number: number, ref: string }[], drop: { id: number }[], unlinked: Map<number, string | null> }

// which PRs to link and which stay unlinked, and why: a PR linked by hand or by a launch is left alone; for every other PR the ticket keys Pit View derives are matched against each item's ticket key, and only when none matches, a dispatch-<id> token in the branch. A key on two items links to neither. An automatic link is weighed again on every pass, so one the answer no longer gives is dropped (deleted, not marked removed, so it can be made again later). A link removed by hand is never made again
export const planLinks = ({ repo, items, prs, links }: { repo: string, items: readonly { id: number, ticketKey: string | null }[], prs: readonly PrFact[], links: readonly LinkRow[] }): LinkPlan => {
  const plan: LinkPlan = { add: [], drop: [], unlinked: new Map() }
  const ids = new Set(items.map((item) => item.id))
  const current = links.filter((link) => link.kind === 'pr' && link.removedAt === null && ids.has(link.dispatchId))
  const kept = new Set(current.filter((link) => link.origin !== 'auto').map((link) => link.ref))
  const removed = new Set(links.filter((link) => link.kind === 'pr' && link.removedAt !== null).map((link) => `${link.dispatchId} ${link.ref}`))
  const seen = new Set<string>()
  for (const pr of prs) {
    const ref = prRef(repo, pr.number)
    if (kept.has(ref) || seen.has(ref)) continue
    seen.add(ref)
    const auto = current.filter((link) => link.ref === ref)
    const settle = (target: number | null, reason: string | null): void => {
      for (const link of auto) {
        if (link.dispatchId !== target) plan.drop.push({ id: link.id })
      }
      if (target === null) {
        plan.unlinked.set(pr.number, reason)
      } else if (!auto.some((link) => link.dispatchId === target)) {
        plan.add.push({ dispatchId: target, number: pr.number, ref })
      }
    }
    const byKey = new Map<number, string>()
    for (const item of items) {
      if (item.ticketKey !== null && pr.tickets.includes(item.ticketKey)) byKey.set(item.id, item.ticketKey)
    }
    if (byKey.size > 1) {
      const keys = [...new Set(byKey.values())].join(', ')
      settle(null, `${keys} is the ticket of more than one work item (${[...byKey.keys()].sort((a, b) => a - b).map((id) => `#${id}`).join(', ')}), so it is linked to none; link it by hand`)
      continue
    }
    let target: number
    if (byKey.size === 1) {
      target = [...byKey.keys()][0] as number
    } else {
      const named = branchTaskId(pr.headRef)
      if (named === null) {
        settle(null, null)
        continue
      }
      if (!ids.has(named)) {
        settle(null, `its branch names Dispatch task #${named}, which is not a work item of this project`)
        continue
      }
      target = named
    }
    if (removed.has(`${target} ${ref}`)) {
      settle(null, `its link to work item #${target} was removed by hand, so it is not made again`)
      continue
    }
    settle(target, null)
  }
  return plan
}

// the work store's rows

type ItemRow = { dispatchId: number, title: string, ticketKey: string | null, ticketUrl: string | null, status: DispatchStatus, kind: string | null, parentId: number | null, ready: boolean, blockers: DispatchBlocker[], updatedAt: string | null, fetchedAt: string | null, executionPolicy: string | null, priority: number | null }

const parseBlockers = (text: unknown): DispatchBlocker[] => {
  try {
    const value = JSON.parse(String(text ?? '[]')) as unknown
    return Array.isArray(value) ? value as DispatchBlocker[] : []
  } catch {
    return []
  }
}

const itemOf = (row: Record<string, unknown>): ItemRow => ({
  dispatchId: Number(row.dispatch_id),
  title: String(row.title ?? ''),
  ticketKey: row.ticket_key === null ? null : String(row.ticket_key),
  ticketUrl: row.ticket_url === null ? null : String(row.ticket_url),
  status: row.dispatch_status === 'done' ? 'done' : 'open',
  kind: row.kind === null ? null : String(row.kind),
  parentId: row.parent_id === null ? null : Number(row.parent_id),
  ready: Number(row.ready) === 1,
  blockers: parseBlockers(row.blockers),
  updatedAt: row.updated_at === null ? null : String(row.updated_at),
  fetchedAt: row.fetched_at === null ? null : String(row.fetched_at),
  executionPolicy: row.execution_policy === null ? null : String(row.execution_policy),
  priority: row.priority === null ? null : Number(row.priority),
})

const linkOf = (row: Record<string, unknown>): LinkRow => ({
  id: Number(row.id),
  dispatchId: Number(row.dispatch_id),
  kind: String(row.kind),
  ref: String(row.ref),
  origin: row.origin === null ? null : String(row.origin),
  actor: row.actor === null ? null : String(row.actor),
  createdAt: row.created_at === null ? null : String(row.created_at),
  removedAt: row.removed_at === null ? null : String(row.removed_at),
})

export const ticketKeyOf = (task: DispatchTask): string | null => {
  const key = task.externalTicket?.key?.trim() ?? ''
  return key === '' ? null : key.toUpperCase()
}

// views

export type LinkView = { id: number, kind: string, ref: string, origin: string | null, actor: string | null, createdAt: string | null, removedAt: string | null }
export type WorkPr = { linkId: number, number: number, title: string | null, url: string | null, state: PrState, origin: string | null }
export type WorkItemView = {
  id: number
  title: string
  ticketKey: string | null
  status: DispatchStatus
  kind: string | null
  parentId: number | null
  ready: boolean
  blockers: DispatchBlocker[]
  stage: Stage
  stageLabel: string
  // the Board (src/board.ts): the lane the stage is shown in, why the item is in its stage, and its card's one primary action
  lane: Lane
  reason: string
  action: CardAction
  // the ticket's status as the latest intake snapshot has it (the tickets table), or null when it has no ticket or none was sent
  ticketStatus: string | null
  // the ticket key's address by the config's ticket settings, else the one its Dispatch task carries, null with no ticket or no address
  ticketUrl?: string | null
  prs: WorkPr[]
  links: LinkView[]
  updatedAt: string | null
  fetchedAt: string | null
  // the owning session and its last line (src/sessionlines.ts), set by the server on GET /api/work and GET /api/work/{id} from the session scanners; null when no session is on the item, absent where the server does not set it
  session?: OwningSession | null
  // the item's newest build (section 13 of DESIGN.md, Builds); absent with none
  build?: BuildFact
  // what the work queue asks of the Dispatch task (section 20 of DESIGN.md): automatic when it may start without the owner, and its place in Dispatch's ranking, the lowest first; null when Dispatch has said neither
  executionPolicy?: string | null
  priority?: number | null
}
// a register line linked to the item, as the work item page's Sources shows it (section 16 of DESIGN.md, The Inbox and promotion)
// verdict and evidence are what research found, statedVerdict and statedEvidence what the line's source says (section 16 of DESIGN.md, Two writers of a verdict); null when neither has said
export type RegisterSource = { number: number, sourceKind: string, text: string | null, sourceUrl: string | null, status: string | null, verdict: string | null, evidence: string | null, statedVerdict: string | null, statedEvidence: string | null }
// registerLines: the linked register lines that are still in the register, set on GET /api/work/{id} only
export type WorkItemDetail = WorkItemView & { removedLinks: LinkView[], registerLines?: RegisterSource[] }

export type DispatchState = {
  // off: work items are not configured; unread: not read since the server started; ok: the last read worked; failed: it did not
  state: 'off' | 'unread' | 'ok' | 'failed'
  url: string | null
  project: string | null
  error: string | null
  lastAttemptAt: string | null
  lastSuccessAt: string | null
}

// tickets: the keys Pit View derives for the PR, which the page offers as a new work item's ticket
export type UnlinkedPr = { number: number, title: string, url: string, tickets: string[], reason: string | null }

// the work item page's Goal and Activity, read from Dispatch when asked rather than kept: the task's address on the Dispatch board, its body, its checklist in order, and its notes, newest first
export type WorkTask = { id: number, url: string, title: string, body: string, checklist: ChecklistItem[], notes: DispatchNote[], readAt: string }

export type WorkList = { dispatch: DispatchState, note: string | null, items: WorkItemView[], unlinked: UnlinkedPr[] }

export type WorkFilters = { stage?: Stage, ticket?: string, q?: string }

// a refusal the routes answer with its status
export class WorkError extends Error {
  override name = 'WorkError'
  status: number
  constructor (status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type WorkDeps = {
  db: DatabaseSync
  config: () => Config
  clock: Clock
  log: (line: string) => void
  // a Dispatch client for the settings in effect
  client: (settings: WorkSettings) => DispatchClient
  // follows Dispatch's websocket for those settings, calling back with the tasks changed (null: any); none when left out
  follow?: (client: DispatchClient, onTasks: (ids: number[] | null) => void) => Follower
  // the PRs of the repository in effect as the cache holds them now: open rows and the closed search's
  prs: () => { open: PrFact[], closed: PrFact[] }
  // Pit View's runs on one PR, newest first
  runsFor: (repo: string, number: number) => readonly { id?: number, status: RunStatus }[]
  // one Pit View run by its id, for deriving a linked session's question state
  runById?: (id: number) => { status: RunStatus } | null
  // the item's newest build, or null
  build?: (dispatchId: number) => BuildFact | null
  // a ticket key's address in Jira by the config in effect, or null
  ticketLink?: (key: string) => string | null
  // called once the PRs have followed a read of Dispatch, and after a work item is made: the Inbox attaches register lines by ticket key here (src/triage.ts)
  afterSync?: () => void
}

export type NewWorkItem = { title: string, body?: string, ticketKey?: string, ticketSystem?: string }

export type Work = {
  // the poll cycle's step: Dispatch read again, then the linked PRs' states and the auto-links follow the cache; a failure to reach Dispatch is recorded and changes nothing else
  refresh: () => Promise<void>
  // the websocket's step: these tasks read again, then the PRs followed as after a whole read
  refreshTasks: (ids: readonly number[]) => Promise<void>
  list: (filters?: WorkFilters) => WorkList
  item: (id: number) => WorkItemDetail | null
  create: (input: unknown, actor: string) => Promise<WorkItemDetail>
  addLink: (id: number, input: unknown, actor: string) => { link: LinkView, created: boolean }
  removeLink: (id: number, linkId: number, actor: string) => LinkView
  // the item's Dispatch task as Dispatch has it now, with its checklist and notes
  task: (id: number) => Promise<WorkTask>
  // checks or unchecks one item of the task's checklist in Dispatch, then reads the task again
  checkItem: (id: number, itemId: number, input: unknown, actor: string) => Promise<WorkTask>
  // Verify on the Board: closes the Dispatch task of an item in Verify, with a note saying so and the owner's own words when given, then answers the item as it then is
  verify: (id: number, input: unknown, actor: string) => Promise<WorkItemDetail>
  status: () => DispatchState
  // a link a build makes (section 13 of DESIGN.md, Builds), of origin launch, in the build's own repository whatever the settings are now; answers why it could not be made, or null. A PR auto-linked to another item moves to this one, and one linked elsewhere by hand stays there
  launchLink: (id: number, link: { repo: string, kind: 'pr' | 'session' | 'branch', ref: string }) => string | null
  // takes back the links a build made that came to nothing; a link made by hand stays
  dropLaunchLinks: (id: number, links: readonly { kind: 'session' | 'branch', ref: string }[]) => void
  // the work items of the settings in effect, with only what linking by ticket key needs; none while work items are off
  ticketItems: () => { id: number, ticketKey: string | null, status: DispatchStatus }[]
  // the work settings may have changed: the follower starts over for the new ones, a read begun under the old ones is dropped, and nothing is read until the next refresh
  configChanged: () => void
  // stops following and resolves once a read in flight has ended, so nothing writes to the store after it closes
  close: () => Promise<void>
}

const sameSettings = (a: WorkSettings | undefined, b: WorkSettings | undefined): boolean => a?.dispatchUrl === b?.dispatchUrl && a?.project === b?.project

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

const ticketPattern = /^[A-Za-z][A-Za-z0-9_]*-\d+$/
const plainText = (value: string): boolean => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)

export const createWork = (deps: WorkDeps): Work => {
  const { db, clock, log } = deps
  const iso = (): string => new Date(clock.now()).toISOString()
  let settings: WorkSettings | undefined = deps.config().work
  let client: DispatchClient | null = settings === undefined ? null : deps.client(settings)
  let follower: Follower | null = null
  let state: DispatchState = { state: settings === undefined ? 'off' : 'unread', url: settings?.dispatchUrl ?? null, project: settings?.project ?? null, error: null, lastAttemptAt: null, lastSuccessAt: null }
  // one Dispatch read at a time; a request while one runs is served by one more read after it
  let running: Promise<void> | null = null
  let again: { ids: Set<number> | null } | null = null
  let closed = false
  // moves on at every change of the work settings: a read begun under older settings is dropped when it ends, whatever it found
  let generation = 0

  const repo = (): string => deps.config().repo

  // the rows of the settings in effect: the repository, the Dispatch address, and the project they were read for. Rows read under other settings stay in the store and are shown again only if those settings come back
  type Scope = { repo: string, url: string, project: string }
  const scopeNow = (): Scope | null => settings === undefined ? null : { repo: repo(), url: settings.dispatchUrl, project: settings.project }
  const offMessage = 'work items are off; set the Dispatch address and project in Settings first'
  const items = (scope: Scope | null = scopeNow()): ItemRow[] => scope === null
    ? []
    : db.prepare('SELECT * FROM work_items WHERE repo = ? AND dispatch_url = ? AND project = ? ORDER BY dispatch_id').all(scope.repo, scope.url, scope.project).map(itemOf)
  const itemRow = (id: number): ItemRow | null => {
    const scope = scopeNow()
    if (scope === null) return null
    const row = db.prepare('SELECT * FROM work_items WHERE repo = ? AND dispatch_url = ? AND project = ? AND dispatch_id = ?').get(scope.repo, scope.url, scope.project, id)
    return row === undefined ? null : itemOf(row)
  }
  const links = (): LinkRow[] => db.prepare('SELECT * FROM links ORDER BY id').all().map(linkOf)
  const linksOf = (id: number): LinkRow[] => db.prepare('SELECT * FROM links WHERE dispatch_id = ? ORDER BY id').all(id).map(linkOf)

  const writeTask = (task: DispatchTask, scope: Scope, at: string): void => {
    db.prepare(`INSERT INTO work_items (dispatch_id, repo, title, ticket_key, dispatch_status, kind, parent_id, ready, blockers, updated_at, fetched_at, project, dispatch_url, execution_policy, priority, ticket_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (dispatch_id) DO UPDATE SET repo = excluded.repo, title = excluded.title, ticket_key = excluded.ticket_key, dispatch_status = excluded.dispatch_status, kind = excluded.kind, parent_id = excluded.parent_id, ready = excluded.ready, blockers = excluded.blockers, updated_at = excluded.updated_at, fetched_at = excluded.fetched_at, project = excluded.project, dispatch_url = excluded.dispatch_url, execution_policy = excluded.execution_policy, priority = excluded.priority, ticket_url = excluded.ticket_url`)
      .run(task.id, scope.repo, task.title, ticketKeyOf(task), task.status, task.kind, task.parentId, task.readiness.ready ? 1 : 0, JSON.stringify(task.readiness.blockers), task.updatedAt, at, scope.project, scope.url, task.executionPolicy, task.priority ?? null, task.externalTicket?.url ?? null)
  }
  const dropTask = (id: number, scope: Scope): void => {
    db.prepare('DELETE FROM work_items WHERE dispatch_id = ? AND repo = ? AND dispatch_url = ? AND project = ?').run(id, scope.repo, scope.url, scope.project)
  }

  // a dismissed task, or one that left the project, is no work item: its read copy goes, and its links stay
  const keepTask = (task: DispatchTask, scope: Scope): boolean => task.status !== 'dismissed' && task.project === scope.project

  const transaction = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  const recordFailure = (error: unknown, at: string): void => {
    const message = messageOf(error)
    if (state.error !== message) log(`work: ${message}`)
    state = { ...state, state: 'failed', error: message, lastAttemptAt: at }
  }

  // a read is kept only when the settings it was begun under are still the ones in effect, the repository included, and the service is open
  const stillCurrent = (begun: number, scope: Scope): boolean => {
    const now = scopeNow()
    return !closed && begun === generation && now !== null && now.repo === scope.repo
  }

  const readAll = async (): Promise<void> => {
    const scope = scopeNow()
    if (client === null || scope === null) return
    const begun = generation
    const at = iso()
    let tasks: DispatchTask[]
    try {
      tasks = await client.listProject(scope.project)
    } catch (error) {
      if (stillCurrent(begun, scope)) recordFailure(error, at)
      return
    }
    if (!stillCurrent(begun, scope)) return
    const kept = tasks.filter((task) => keepTask(task, scope))
    transaction(() => {
      const ids = new Set(kept.map((task) => task.id))
      for (const row of items(scope)) {
        if (!ids.has(row.dispatchId)) dropTask(row.dispatchId, scope)
      }
      for (const task of kept) writeTask(task, scope, at)
    })
    if (state.state === 'failed') log('work: Dispatch can be read again')
    state = { ...state, state: 'ok', error: null, lastAttemptAt: at, lastSuccessAt: at }
  }

  const readSome = async (ids: ReadonlySet<number>): Promise<void> => {
    const scope = scopeNow()
    if (client === null || scope === null) return
    const begun = generation
    const at = iso()
    // every task is read before any is written, so a batch is kept or dropped whole
    const read: { id: number, task: DispatchTask | null }[] = []
    for (const id of ids) {
      try {
        read.push({ id, task: await client.getTask(id) })
      } catch (error) {
        if (stillCurrent(begun, scope)) recordFailure(error, at)
        return
      }
      if (!stillCurrent(begun, scope)) return
    }
    transaction(() => {
      for (const { id, task } of read) {
        if (task !== null && keepTask(task, scope)) writeTask(task, scope, at)
        else dropTask(id, scope)
      }
    })
  }

  // what the cache says of the PRs now: each linked PR's state is kept in pr_states, which outlives the closed window, and new auto-links are made
  const syncPrs = (): void => {
    const { open, closed: gone } = deps.prs()
    const at = iso()
    const facts = new Map<number, PrFact>()
    for (const pr of gone) facts.set(pr.number, pr)
    for (const pr of open) facts.set(pr.number, pr)
    const openNumbers = new Set(open.map((pr) => pr.number))
    const plan = planLinks({ repo: repo(), items: items().map((item) => ({ id: item.dispatchId, ticketKey: item.ticketKey })), prs: [...open, ...gone], links: links() })
    transaction(() => {
      for (const drop of plan.drop) {
        db.prepare('DELETE FROM links WHERE id = ? AND origin = \'auto\' AND removed_at IS NULL').run(drop.id)
      }
      for (const add of plan.add) {
        db.prepare('INSERT OR IGNORE INTO links (dispatch_id, kind, ref, origin, actor, created_at, removed_at) VALUES (?, \'pr\', ?, \'auto\', \'pit-view\', ?, NULL)').run(add.dispatchId, add.ref, at)
      }
      for (const link of links()) {
        if (link.kind !== 'pr' || link.removedAt !== null) continue
        const number = prNumberOfRef(repo(), link.ref)
        if (number === null) continue
        const fact = facts.get(number)
        if (fact !== undefined) {
          db.prepare(`INSERT INTO pr_states (repo, number, title, url, head_ref, state, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (repo, number) DO UPDATE SET title = excluded.title, url = excluded.url, head_ref = excluded.head_ref, state = excluded.state, seen_at = excluded.seen_at`)
            .run(repo(), number, fact.title, fact.url, fact.headRef, fact.state, at)
        } else if (!openNumbers.has(number)) {
          // it left the open list and the closed search did not see how: unknown until a read says
          db.prepare('UPDATE pr_states SET state = \'unknown\', seen_at = ? WHERE repo = ? AND number = ? AND state IN (\'open\', \'draft\')').run(at, repo(), number)
        }
      }
    })
  }

  const run = (ids: Set<number> | null): Promise<void> => {
    if (running !== null) {
      // a full read covers any ids; ids are added to a pending read of ids
      if (again === null) again = { ids }
      else if (again.ids !== null) again.ids = ids === null ? null : new Set([...again.ids, ...ids])
      return running
    }
    running = (async () => {
      let next: { ids: Set<number> | null } | null = { ids }
      while (next !== null && !closed) {
        const { ids: wanted } = next
        next = null
        // work items that are off read nothing and link nothing
        if (settings === undefined) break
        const begun = generation
        try {
          if (wanted === null) await readAll()
          else await readSome(wanted)
          // the settings changed, or work items were turned off, while it read: the PRs follow at the next read instead
          if (begun === generation && !closed && settings !== undefined) {
            syncPrs()
            deps.afterSync?.()
            await closeByTicket()
          }
        } catch (error) {
          log(`work: ${messageOf(error)}`)
        }
        next = again
        again = null
      }
    })().finally(() => {
      running = null
    })
    return running
  }

  const startFollowing = (): void => {
    follower?.stop()
    follower = null
    if (client === null || deps.follow === undefined) return
    follower = deps.follow(client, (ids) => {
      void run(ids === null ? null : new Set(ids))
    })
  }

  const prFacts = (): Map<number, { title: string | null, url: string | null, state: PrState, approvedMergeable: boolean }> => {
    const facts = new Map<number, { title: string | null, url: string | null, state: PrState, approvedMergeable: boolean }>()
    for (const row of db.prepare('SELECT * FROM pr_states WHERE repo = ?').all(repo())) {
      facts.set(Number(row.number), { title: row.title === null ? null : String(row.title), url: row.url === null ? null : String(row.url), state: String(row.state) as PrState, approvedMergeable: false })
    }
    const { open } = deps.prs()
    for (const pr of open) facts.set(pr.number, { title: pr.title, url: pr.url, state: pr.state, approvedMergeable: pr.approvedMergeable })
    return facts
  }

  // the ticket's status as the latest intake snapshot sent it
  const ticketStatusOf = (key: string | null): string | null => {
    if (key === null) return null
    const row = db.prepare('SELECT status FROM tickets WHERE key = ? COLLATE NOCASE').get(key)
    return row === undefined || row.status === null ? null : String(row.status)
  }

  // the address the ticket settings give the key, else the one Dispatch's task carries for its ticket when that is a web address
  const ticketUrlOf = (key: string | null, own: string | null): string | null => key === null ? null : deps.ticketLink?.(key) ?? webUrl(own)

  const linkView = (link: LinkRow): LinkView => ({ id: link.id, kind: link.kind, ref: link.ref, origin: link.origin, actor: link.actor, createdAt: link.createdAt, removedAt: link.removedAt })

  const viewOf = (item: ItemRow, all: readonly LinkRow[], facts: ReturnType<typeof prFacts>): WorkItemDetail => {
    const own = all.filter((link) => link.dispatchId === item.dispatchId)
    const active = own.filter((link) => link.removedAt === null)
    const prs: WorkPr[] = []
    for (const link of active) {
      if (link.kind !== 'pr') continue
      const number = prNumberOfRef(repo(), link.ref)
      if (number === null) continue
      const fact = facts.get(number)
      prs.push({ linkId: link.id, number, title: fact?.title ?? null, url: fact?.url ?? null, state: fact?.state ?? 'unknown', origin: link.origin })
    }
    const sessionKeys = active.filter((link) => link.kind === 'session').map((link) => link.ref)
    const numbers = prs.map((pr) => pr.number)
    const sessions = db.prepare('SELECT key, last_at, pr_numbers, run_id FROM sessions WHERE repo = ?').all(repo()).filter((row) => {
      if (sessionKeys.includes(String(row.key))) return true
      try {
        const listed = JSON.parse(String(row.pr_numbers ?? '[]')) as unknown
        return Array.isArray(listed) && listed.some((number) => numbers.includes(number as number))
      } catch {
        return false
      }
    })
    const linkedSessionKeys = sessions.map((row) => String(row.key))
    const prAttention = numbers.length === 0 ? [] : db.prepare(`SELECT pr_number, kind, state FROM attention WHERE repo = ? AND pr_number IN (${numbers.map(() => '?').join(', ')}) ORDER BY id`).all(repo(), ...numbers)
    const sessionNeedsYou = linkedSessionKeys.length === 0
      ? new Set<string>()
      : new Set(
        db.prepare(`SELECT session_key FROM attention WHERE repo = ? AND state = 'needsYou' AND session_key IN (${linkedSessionKeys.map(() => '?').join(', ')})`)
          .all(repo(), ...linkedSessionKeys)
          .map((row) => String(row.session_key)),
      )
    // only active runs (running/queued) or the newest run of each linked PR govern the stage, so an older resolved needsInput run (or a session tied to it) never leaves an item in Needs you
    const relevantRuns: { id?: number, status: RunStatus, pr: number }[] = []
    const supersededRunIds = new Set<number>()
    for (const number of numbers) {
      const history = deps.runsFor(repo(), number)
      if (history.length === 0) continue
      const activeRuns = history.filter((run) => run.status === 'running' || run.status === 'queued')
      const kept = activeRuns.length > 0 ? activeRuns : [history[0]!]
      const keptSet = new Set(kept)
      relevantRuns.push(...kept.map((run) => ({ ...run, pr: number })))
      for (const run of history) {
        if (!keptSet.has(run) && typeof run.id === 'number') supersededRunIds.add(run.id)
      }
    }
    const build = deps.build?.(item.dispatchId) ?? null
    const known = {
      ready: item.ready,
      prs: prs.map((pr) => ({ number: pr.number, state: pr.state, approvedMergeable: facts.get(pr.number)?.approvedMergeable ?? false })),
      attention: prAttention.map((row) => ({ pr: Number(row.pr_number), kind: String(row.kind), state: String(row.state) })),
      sessions: sessions.map((row) => {
        const key = String(row.key)
        const runId = typeof row.run_id === 'number' ? row.run_id : null
        const runNeedsInput = runId !== null && !supersededRunIds.has(runId) && deps.runById?.(runId)?.status === 'needsInput'
        return { lastAt: row.last_at === null ? null : String(row.last_at), question: sessionNeedsYou.has(key) || runNeedsInput }
      }),
      runs: relevantRuns,
      build,
      branches: active.filter((link) => link.kind === 'branch').length,
      links: active.length,
      now: clock.now(),
    }
    const stage = stageOf({ ...known, status: item.status, blockers: item.blockers.length })
    const explained = explainStage(stage, {
      ...known,
      runs: relevantRuns.map((run) => ({ pr: run.pr, status: run.status })),
      blockers: item.blockers.map((blocker) => blocker.reason ?? blocker.title ?? blocker.code),
      linkKinds: active.map((link) => link.kind),
    })
    return {
      id: item.dispatchId,
      title: item.title,
      ticketKey: item.ticketKey,
      status: item.status,
      kind: item.kind,
      parentId: item.parentId,
      ready: item.ready,
      blockers: item.blockers,
      stage,
      stageLabel: stageLabels[stage],
      lane: laneOfStage[stage],
      reason: explained.reason,
      action: explained.action,
      ticketStatus: ticketStatusOf(item.ticketKey),
      ticketUrl: ticketUrlOf(item.ticketKey, item.ticketUrl),
      prs,
      links: active.map(linkView),
      updatedAt: item.updatedAt,
      fetchedAt: item.fetchedAt,
      ...(build === null ? {} : { build }),
      executionPolicy: item.executionPolicy,
      priority: item.priority,
      removedLinks: own.filter((link) => link.removedAt !== null).map(linkView),
    }
  }

  const status = (): DispatchState => ({ ...state })

  // why the list is empty, or why what it shows may be old; null when there is nothing to say
  const noteOf = (count: number): string | null => {
    if (state.state === 'off') return 'Work items are off: set the Dispatch URL and project under Settings, Dashboard, Work items.'
    if (state.state === 'failed') {
      return count === 0
        ? `No work items: Dispatch could not be read (${state.error}). Pit View reads it again at each refresh.`
        : `Dispatch could not be read at ${state.lastAttemptAt} (${state.error}); these are the work items as ${state.lastSuccessAt === null ? 'last stored' : `read at ${state.lastSuccessAt}`}.`
    }
    if (state.state === 'unread' && count === 0) return 'No work items yet: Dispatch has not been read since Pit View started. It is read at each refresh.'
    if (count === 0) return `No work items: the Dispatch project ${state.project ?? ''} has no open or done tasks.`
    return null
  }

  const list = (filters: WorkFilters = {}): WorkList => {
    const all = links()
    const facts = prFacts()
    // items stored before work items were turned off, or under another project or address, are not shown
    const stored = items()
    let views = stored.map((item) => viewOf(item, all, facts)).map(({ removedLinks: _removed, ...view }) => view)
    if (filters.stage !== undefined) views = views.filter((view) => view.stage === filters.stage)
    if (filters.ticket !== undefined && filters.ticket.trim() !== '') {
      const key = filters.ticket.trim().toUpperCase()
      views = views.filter((view) => view.ticketKey === key)
    }
    if (filters.q !== undefined && filters.q.trim() !== '') {
      const q = filters.q.trim().toLowerCase()
      views = views.filter((view) => view.title.toLowerCase().includes(q) || (view.ticketKey ?? '').toLowerCase().includes(q) || `#${view.id}` === q || String(view.id) === q)
    }
    const open = state.state === 'off' ? [] : deps.prs().open
    const plan = planLinks({ repo: repo(), items: stored.map((item) => ({ id: item.dispatchId, ticketKey: item.ticketKey })), prs: open, links: all })
    const unlinked = open.filter((pr) => plan.unlinked.has(pr.number)).map((pr) => ({ number: pr.number, title: pr.title, url: pr.url, tickets: pr.tickets, reason: plan.unlinked.get(pr.number) ?? null }))
    return { dispatch: status(), note: noteOf(stored.length), items: views, unlinked }
  }

  const item = (id: number): WorkItemDetail | null => {
    if (settings === undefined) throw new WorkError(409, offMessage)
    const row = itemRow(id)
    if (row === null) return null
    const view = viewOf(row, linksOf(id), prFacts())
    const numbers = view.links.filter((link) => link.kind === 'register').map((link) => Number(link.ref)).filter((number) => Number.isSafeInteger(number))
    const registerLines = numbers.length === 0 ? [] : db.prepare(`SELECT number, source_kind, text, source_url, status, research_verdict, research_evidence, stated_verdict, stated_evidence FROM register WHERE number IN (${numbers.map(() => '?').join(', ')}) ORDER BY number`).all(...numbers).map((line) => ({
      number: Number(line.number),
      sourceKind: String(line.source_kind),
      text: line.text === null ? null : String(line.text),
      sourceUrl: line.source_url === null ? null : String(line.source_url),
      status: line.status === null ? null : String(line.status),
      verdict: line.research_verdict === null ? null : String(line.research_verdict),
      evidence: line.research_evidence === null ? null : String(line.research_evidence),
      statedVerdict: line.stated_verdict === null ? null : String(line.stated_verdict),
      statedEvidence: line.stated_evidence === null ? null : String(line.stated_evidence),
    }))
    return { ...view, registerLines }
  }

  const requireItem = (id: number): ItemRow => {
    if (settings === undefined) throw new WorkError(409, offMessage)
    const row = itemRow(id)
    if (row === null) throw new WorkError(404, `work item ${id} is not in the work store`)
    return row
  }

  const create = async (input: unknown, actor: string): Promise<WorkItemDetail> => {
    const scope = scopeNow()
    if (client === null || settings === undefined || scope === null) throw new WorkError(409, offMessage)
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new WorkError(400, 'send { "title", "body"?, "ticketKey"?, "ticketSystem"? }')
    const body = input as Record<string, unknown>
    const extra = Object.keys(body).find((key) => !['title', 'body', 'ticketKey', 'ticketSystem'].includes(key))
    if (extra !== undefined) throw new WorkError(400, `${extra} is not a field of a new work item`)
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    if (title === '' || [...title].length > 300 || !plainText(title) || /[\r\n]/.test(title)) throw new WorkError(400, 'title must be one line of plain text, 1 to 300 characters')
    if (body.body !== undefined && (typeof body.body !== 'string' || body.body.length > 50_000 || !plainText(body.body))) throw new WorkError(400, 'body must be plain text of at most 50,000 characters')
    let ticket: { system: string, key: string } | undefined
    if (body.ticketKey !== undefined && body.ticketKey !== '') {
      if (typeof body.ticketKey !== 'string' || !ticketPattern.test(body.ticketKey.trim())) throw new WorkError(400, 'ticketKey must be a ticket key such as ABC-123')
      const system = body.ticketSystem === undefined ? 'jira' : body.ticketSystem
      if (typeof system !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(system)) throw new WorkError(400, 'ticketSystem must be lowercase letters, digits, and -, such as jira')
      ticket = { system, key: body.ticketKey.trim().toUpperCase() }
    } else if (body.ticketSystem !== undefined) {
      throw new WorkError(400, 'ticketSystem needs a ticketKey')
    }
    const begun = generation
    let task: DispatchTask
    try {
      // the client code is read from the config at each call, so a change to it alone needs no restart of the follower
      const clientCode = deps.config().work?.client
      task = await client.createTask({ title, ...(typeof body.body === 'string' && body.body.trim() !== '' ? { body: body.body } : {}), project: settings.project, ...(clientCode === undefined ? {} : { client: clientCode }), ...(ticket === undefined ? {} : { externalTicket: ticket }), actor })
    } catch (error) {
      if (error instanceof DispatchError) throw new WorkError(error.status === 409 ? 409 : 502, error.message)
      throw error
    }
    const at = iso()
    if (!keepTask(task, scope)) throw new WorkError(502, `Dispatch made task ${task.id}, but not in the project ${scope.project}`)
    // the settings may have changed while Dispatch made it: store and read it only if the original scope is still in effect; otherwise report the completed creation against its original scope rather than failing or reading an unrelated item
    if (stillCurrent(begun, scope)) {
      writeTask(task, scope, at)
      try {
        syncPrs()
        deps.afterSync?.()
      } catch (error) {
        log(`work: ${messageOf(error)}`)
      }
      const made = item(task.id)
      if (made !== null) return made
    }
    const stage = stageOf({ status: task.status, ready: task.readiness.ready, blockers: task.readiness.blockers.length, prs: [], attention: [], sessions: [], runs: [], branches: 0, links: 0, now: clock.now() })
    const explained = explainStage(stage, { ready: task.readiness.ready, blockers: task.readiness.blockers.map((blocker) => blocker.reason ?? blocker.title ?? blocker.code), prs: [], attention: [], sessions: [], runs: [], branches: 0, links: 0, linkKinds: [], now: clock.now() })
    return {
      id: task.id,
      title: task.title,
      ticketKey: ticketKeyOf(task),
      status: task.status,
      kind: task.kind,
      parentId: task.parentId,
      ready: task.readiness.ready,
      blockers: task.readiness.blockers,
      stage,
      stageLabel: stageLabels[stage],
      lane: laneOfStage[stage],
      reason: explained.reason,
      action: explained.action,
      ticketStatus: ticketStatusOf(ticketKeyOf(task)),
      ticketUrl: ticketUrlOf(ticketKeyOf(task), task.externalTicket?.url ?? null),
      prs: [],
      links: [],
      updatedAt: task.updatedAt,
      fetchedAt: at,
      removedLinks: [],
    }
  }

  // a ref as stored for its kind, or a refusal
  const refOf = (kind: LinkKind, value: unknown): string => {
    if (kind === 'pr') {
      const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim().replace(/^#/, '')) : NaN
      if (!Number.isSafeInteger(number) || number < 1) throw new WorkError(400, 'a pr link\'s ref is the PR number, such as 101')
      return prRef(repo(), number)
    }
    if (kind === 'register' || kind === 'handoff') {
      const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN
      if (!Number.isSafeInteger(number) || number < 1) throw new WorkError(400, `a ${kind} link's ref is its number`)
      return String(number)
    }
    if (typeof value !== 'string') throw new WorkError(400, `a ${kind} link's ref is a string`)
    const ref = value.trim()
    if (kind === 'ticket') {
      if (!ticketPattern.test(ref)) throw new WorkError(400, 'a ticket link\'s ref is a ticket key such as ABC-123')
      return ref.toUpperCase()
    }
    if (ref === '' || ref.length > 255 || /\s/.test(ref) || !plainText(ref)) throw new WorkError(400, `a ${kind} link's ref is 1 to 255 characters with no spaces`)
    return ref
  }

  const addLink = (id: number, input: unknown, actor: string): { link: LinkView, created: boolean } => {
    requireItem(id)
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new WorkError(400, 'send { "kind", "ref" }')
    const body = input as Record<string, unknown>
    const extra = Object.keys(body).find((key) => key !== 'kind' && key !== 'ref')
    if (extra !== undefined) throw new WorkError(400, `${extra} is not a field of a link`)
    if (!linkKinds.includes(body.kind as LinkKind)) throw new WorkError(400, `kind must be one of ${linkKinds.join(', ')}`)
    const kind = body.kind as LinkKind
    const ref = refOf(kind, body.ref)
    if (kind === 'register' && db.prepare('SELECT 1 FROM register WHERE number = ?').get(Number(ref)) === undefined) throw new WorkError(404, `register line ${ref} does not exist`)
    const at = iso()
    const result = transaction((): { link: LinkView, created: boolean } => {
      if (kind === 'pr') {
        // a PR belongs to at most one work item
        const other = links().find((link) => link.kind === 'pr' && link.ref === ref && link.removedAt === null && link.dispatchId !== id && itemRow(link.dispatchId) !== null)
        if (other !== undefined) throw new WorkError(409, `PR #${prNumberOfRef(repo(), ref)} is linked to work item #${other.dispatchId}; remove that link first`)
      }
      const existing = db.prepare('SELECT * FROM links WHERE dispatch_id = ? AND kind = ? AND ref = ?').get(id, kind, ref)
      if (existing !== undefined && existing.removed_at === null) {
        // linking by hand what auto-linking already made makes it a hand link, so a later pass never moves or drops it
        if (existing.origin === 'auto') db.prepare('UPDATE links SET origin = \'manual\', actor = ? WHERE id = ?').run(actor, Number(existing.id))
        return { link: linkView(linkOf(db.prepare('SELECT * FROM links WHERE id = ?').get(Number(existing.id)) as Record<string, unknown>)), created: false }
      }
      if (existing !== undefined) db.prepare('UPDATE links SET origin = \'manual\', actor = ?, created_at = ?, removed_at = NULL WHERE id = ?').run(actor, at, Number(existing.id))
      else db.prepare('INSERT INTO links (dispatch_id, kind, ref, origin, actor, created_at, removed_at) VALUES (?, ?, ?, \'manual\', ?, ?, NULL)').run(id, kind, ref, actor, at)
      return { link: linkView(linkOf(db.prepare('SELECT * FROM links WHERE dispatch_id = ? AND kind = ? AND ref = ?').get(id, kind, ref) as Record<string, unknown>)), created: true }
    })
    if (kind === 'pr') {
      // the PR's state is recorded at once, so the item's stage does not wait for a cycle
      try {
        syncPrs()
      } catch (error) {
        log(`work: ${messageOf(error)}`)
      }
    }
    return result
  }

  // a removed link is kept, marked removed, so auto-linking never makes it again
  const removeLink = (id: number, linkId: number, actor: string): LinkView => {
    requireItem(id)
    const row = db.prepare('SELECT * FROM links WHERE id = ? AND dispatch_id = ?').get(linkId, id)
    if (row === undefined) throw new WorkError(404, `work item ${id} has no link ${linkId}`)
    if (row.removed_at === null) db.prepare('UPDATE links SET removed_at = ?, actor = ? WHERE id = ?').run(iso(), actor, linkId)
    return linkView(linkOf(db.prepare('SELECT * FROM links WHERE id = ?').get(linkId) as Record<string, unknown>))
  }

  const launchLink: Work['launchLink'] = (id, { repo: ownRepo, kind, ref: given }) => {
    const ref = kind === 'pr' ? prRef(ownRepo, Number(given)) : given
    const problem = transaction((): string | null => {
      if (kind === 'pr') {
        for (const other of links().filter((link) => link.kind === 'pr' && link.ref === ref && link.removedAt === null && link.dispatchId !== id)) {
          if (other.origin !== 'auto') return `PR #${given} is already linked to work item #${other.dispatchId}`
          db.prepare('DELETE FROM links WHERE id = ?').run(other.id)
        }
      }
      db.prepare(`INSERT INTO links (dispatch_id, kind, ref, origin, actor, created_at, removed_at) VALUES (?, ?, ?, 'launch', 'pit-view', ?, NULL)
        ON CONFLICT (dispatch_id, kind, ref) DO UPDATE SET origin = CASE WHEN origin = 'manual' AND removed_at IS NULL THEN 'manual' ELSE 'launch' END, removed_at = NULL`).run(id, kind, ref, iso())
      return null
    })
    if (problem === null && kind === 'pr') {
      try {
        syncPrs()
      } catch (error) {
        log(`work: ${messageOf(error)}`)
      }
    }
    return problem
  }

  const dropLaunchLinks: Work['dropLaunchLinks'] = (id, dropped) => {
    for (const { kind, ref } of dropped) db.prepare('DELETE FROM links WHERE dispatch_id = ? AND kind = ? AND ref = ? AND origin = \'launch\'').run(id, kind, ref)
  }

  // a Dispatch refusal or failure as the routes answer it: Dispatch's 404 as 404, anything else as 502
  const fromDispatch = (error: unknown): never => {
    if (error instanceof DispatchError) throw new WorkError(error.status === 404 ? 404 : 502, error.message)
    throw error
  }

  // the task's page on the Dispatch board: the board's own address when the config names one, else the address work items read
  const taskUrl = (id: number, base: string): string => `${(deps.config().dispatchUrl ?? base).replace(/\/+$/, '')}/tasks/${id}`

  const task = async (id: number): Promise<WorkTask> => {
    requireItem(id)
    if (client === null || settings === undefined) throw new WorkError(409, offMessage)
    const base = settings.dispatchUrl
    let detail: Awaited<ReturnType<DispatchClient['readTask']>>
    try {
      detail = await client.readTask(id)
    } catch (error) {
      return fromDispatch(error)
    }
    if (detail === null) throw new WorkError(404, `Dispatch has no task ${id}`)
    return { id, url: taskUrl(id, base), title: detail.task.title, body: detail.task.body, checklist: detail.checklist, notes: detail.notes, readAt: iso() }
  }

  const checkItem = async (id: number, itemId: number, input: unknown, actor: string): Promise<WorkTask> => {
    requireItem(id)
    if (client === null || settings === undefined) throw new WorkError(409, offMessage)
    if (typeof input !== 'object' || input === null || Array.isArray(input) || Object.keys(input).some((key) => key !== 'checked') || typeof (input as { checked?: unknown }).checked !== 'boolean') {
      throw new WorkError(400, 'send { "checked": true } or { "checked": false }')
    }
    try {
      await client.checkItem(id, itemId, (input as { checked: boolean }).checked, actor)
    } catch (error) {
      return fromDispatch(error)
    }
    return task(id)
  }

  const verifyNoteMax = 10_000
  const mergedWords = (view: WorkItemView): string => `every linked PR is merged (${view.prs.map((pr) => `#${pr.number}`).join(', ')})`

  // the task closed in Dispatch is written to the read copy at once, when the settings it was closed under are still in effect, so the item moves to Done without waiting for a cycle. The note goes first (Verify, whose refusal the owner sees and whose words must not be lost) or only once the close has worked (closing by ticket, which is tried again at every read, so a close refused after its note was written never writes the note twice); a note that fails after the close is logged. The note is written through the client that closed the task, so settings changed while the close was on its way never send it to another Dispatch, or lose it when work items were turned off
  const closeTask = async (id: number, actor: string, note: string, noteFirst: boolean): Promise<void> => {
    const scope = scopeNow()
    const dispatch = client
    if (dispatch === null || scope === null) throw new WorkError(409, offMessage)
    const begun = generation
    let closedTask: DispatchTask
    try {
      closedTask = noteFirst ? await dispatch.close(id, actor, note) : await dispatch.close(id, actor)
    } catch (error) {
      return fromDispatch(error)
    }
    if (!noteFirst) {
      try {
        await dispatch.addNote(id, note, actor)
      } catch (error) {
        log(`work: work item #${id} was closed, but its note could not be written: ${messageOf(error)}`)
      }
    }
    if (!stillCurrent(begun, scope)) return
    if (keepTask(closedTask, scope)) writeTask(closedTask, scope, iso())
    else dropTask(id, scope)
  }

  const verify = async (id: number, input: unknown, actor: string): Promise<WorkItemDetail> => {
    const row = requireItem(id)
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new WorkError(400, 'send { "note"? }')
    const body = input as Record<string, unknown>
    const extra = Object.keys(body).find((key) => key !== 'note')
    if (extra !== undefined) throw new WorkError(400, `${extra} is not a field of a verify`)
    if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > verifyNoteMax || !plainText(body.note))) throw new WorkError(400, `note must be plain text of at most ${verifyNoteMax.toLocaleString('en-US')} characters`)
    const view = viewOf(row, linksOf(id), prFacts())
    if (view.stage !== 'verify') throw new WorkError(409, `work item ${id} is in ${view.stageLabel}, not Verify; Verify closes a task once every linked PR is merged`)
    const own = typeof body.note === 'string' ? body.note.trim() : ''
    await closeTask(id, actor, `Verified in Pit View: ${mergedWords(view)}.${own === '' ? '' : `\n\n${own}`}`, true)
    return item(id) ?? view
  }

  // the plan's other way to Done: an item in Verify whose ticket the latest intake snapshot has in the Done status category is closed with a note naming the ticket's status. A refusal is logged once per item and reason, and tried again at the next read
  const closeFailures = new Map<number, string>()
  const closeByTicket = async (): Promise<void> => {
    for (const row of items()) {
      if (closed || settings === undefined) return
      if (row.status === 'done' || row.ticketKey === null) continue
      const ticket = db.prepare('SELECT status, status_category FROM tickets WHERE key = ? COLLATE NOCASE').get(row.ticketKey)
      if (ticket === undefined || String(ticket.status_category ?? '').trim().toLowerCase() !== 'done') continue
      const view = viewOf(row, links(), prFacts())
      if (view.stage !== 'verify') continue
      const status = ticket.status === null ? 'Done' : String(ticket.status)
      try {
        await closeTask(row.dispatchId, 'pit-view', `Closed by Pit View: ${mergedWords(view)}, and ${row.ticketKey} is ${status} in Jira.`, false)
        closeFailures.delete(row.dispatchId)
        log(`work: closed work item #${row.dispatchId}: ${row.ticketKey} is ${status}`)
      } catch (error) {
        const message = messageOf(error)
        if (closeFailures.get(row.dispatchId) !== message) log(`work: work item #${row.dispatchId} could not be closed: ${message}`)
        closeFailures.set(row.dispatchId, message)
      }
    }
  }

  const configChanged = (): void => {
    const next = deps.config().work
    if (sameSettings(settings, next)) return
    settings = next
    generation += 1
    client = settings === undefined ? null : deps.client(settings)
    state = { state: settings === undefined ? 'off' : 'unread', url: settings?.dispatchUrl ?? null, project: settings?.project ?? null, error: null, lastAttemptAt: null, lastSuccessAt: null }
    startFollowing()
  }

  startFollowing()

  return {
    refresh: () => run(null),
    refreshTasks: (ids) => run(new Set(ids)),
    list,
    item,
    create,
    addLink,
    removeLink,
    task,
    checkItem,
    verify,
    status,
    launchLink,
    dropLaunchLinks,
    ticketItems: () => items().map((row) => ({ id: row.dispatchId, ticketKey: row.ticketKey, status: row.status })),
    configChanged,
    close: async () => {
      closed = true
      follower?.stop()
      follower = null
      await running
    },
  }
}
