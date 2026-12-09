// src/workflows.ts
// the Actions section's GitHub side (section 3 of DESIGN.md, GitHub queries, Workflow runs): the read-only REST calls a cycle makes for the configured workflows, the compact shape the cache keeps of what they answer, and the check every cached copy passes before it is read. Nothing here writes to GitHub
import { GhError } from './github.ts'
import type { Gh } from './github.ts'

// what GitHub's REST API answers, as far as Pit View reads it

export type RawRestActor = { login: string, avatar_url?: string | null, type?: string | null }

export type RawWorkflow = { id: number, name: string, path: string, state: string }

export type RawWorkflowList = { total_count: number, workflows: RawWorkflow[] }

export type RawWorkflowRun = {
  id: number
  workflow_id: number
  run_number: number
  run_attempt?: number | null
  event: string
  // queued, in_progress, completed, waiting, requested, or pending
  status: string | null
  // set once completed: success, failure, cancelled, timed_out, startup_failure, action_required, skipped, neutral, or stale
  conclusion: string | null
  // the branch, or the tag for a run a tag started; null when GitHub names neither
  head_branch: string | null
  head_sha: string
  html_url: string
  created_at: string
  // when the run's latest attempt started, which a re-run moves on
  run_started_at?: string | null
  // who started the run's first attempt, and who started its latest one (a re-run's)
  actor: RawRestActor | null
  triggering_actor?: RawRestActor | null
}

export type RawWorkflowRunList = { total_count: number, workflow_runs: RawWorkflowRun[] }

// the cached shape: one per repository, replaced whole by every cycle that reads it

// the version of the cached snapshot's shape; a cached snapshot of any other version reads as nothing cached, so a change to the shape needs no schema bump and never shows a half-understood copy
export const workflowsFormat = 1

export type WorkflowActor = { login: string, avatarUrl: string | null, bot: boolean }

export type CachedWorkflow = { id: number, name: string, path: string, state: string }

export type CachedWorkflowRun = {
  id: number
  workflowId: number
  number: number
  attempt: number
  event: string
  status: string
  conclusion: string | null
  ref: string | null
  sha: string
  url: string
  createdAt: string
  // the start of the latest attempt, or the creation time when GitHub gives none
  startedAt: string
  actor: WorkflowActor | null
  triggeringActor: WorkflowActor | null
}

// every workflow the repository lists, and the runs read for each configured one, by workflow id; a configured workflow whose id has no entry was not read
export type WorkflowsSnapshot = { workflows: CachedWorkflow[], runs: Record<string, CachedWorkflowRun[]> }

// how many of a workflow's newest runs a cycle reads; the newest success is read on its own when none of them is one
export const runsPerWorkflow = 10

// a configured name names a workflow when the two match once trimmed, in any case
export const namesWorkflow = (configured: string, name: string): boolean =>
  configured.trim().toLowerCase() === name.trim().toLowerCase()

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown): string | null => typeof value === 'string' ? value : null
const whole = (value: unknown): number | null => Number.isSafeInteger(value) ? value as number : null

const toActor = (value: unknown): WorkflowActor | null => {
  if (!isObject(value)) return null
  const login = text(value.login)
  if (login === null || login === '') return null
  const avatarUrl = text(value.avatar_url ?? value.avatarUrl)
  const bot = value.type === 'Bot' || value.bot === true || /\[bot\]$/i.test(login)
  return { login, avatarUrl: avatarUrl === '' ? null : avatarUrl, bot }
}

// one run as GitHub sends it, in the cached shape; null when a field Pit View needs is missing
export const toCachedRun = (raw: unknown): CachedWorkflowRun | null => {
  if (!isObject(raw)) return null
  const id = whole(raw.id)
  const workflowId = whole(raw.workflow_id)
  const number = whole(raw.run_number)
  const url = text(raw.html_url)
  const createdAt = text(raw.created_at)
  const sha = text(raw.head_sha)
  if (id === null || workflowId === null || number === null || url === null || createdAt === null || sha === null) return null
  const attempt = whole(raw.run_attempt)
  return {
    id,
    workflowId,
    number,
    attempt: attempt === null || attempt < 1 ? 1 : attempt,
    event: text(raw.event) ?? '',
    status: text(raw.status) ?? '',
    conclusion: text(raw.conclusion),
    ref: text(raw.head_branch),
    sha,
    url,
    createdAt,
    startedAt: text(raw.run_started_at) ?? createdAt,
    actor: toActor(raw.actor),
    triggeringActor: toActor(raw.triggering_actor),
  }
}

const splitRepo = (repo: string): { owner: string, name: string } => {
  const [owner, name, ...rest] = repo.split('/')
  if (!owner || !name || rest.length > 0) throw new GhError('command', `repo must look like owner/name, got ${repo}`)
  return { owner, name }
}

// one read through gh, parsed; GitHub's REST answers are JSON objects
const getJson = async (gh: Gh, path: string): Promise<Record<string, unknown>> => {
  // a plain gh api call with no fields and no --method is a GET, which is how every read in Pit View is written; --method marks a write
  const stdout = await gh.run(['api', path])
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new GhError('parse', `gh api ${path.split('?')[0]} did not answer with JSON`)
  }
  if (!isObject(parsed)) throw new GhError('parse', `gh api ${path.split('?')[0]} did not answer with an object`)
  return parsed
}

const runsOf = (answer: Record<string, unknown>, path: string): CachedWorkflowRun[] => {
  if (!Array.isArray(answer.workflow_runs)) throw new GhError('parse', `gh api ${path.split('?')[0]} answered without workflow_runs`)
  return answer.workflow_runs.map(toCachedRun).filter((run): run is CachedWorkflowRun => run !== null)
}

const isSuccess = (run: CachedWorkflowRun): boolean => run.status === 'completed' && run.conclusion === 'success'

// reads the repository's workflows, then the newest runs of each one a configured name names, and its newest success when those hold none. Every call is a GET; any failure throws, and the cache keeps what it had. The poller does not call it when no name is configured
export const fetchWorkflows = async (gh: Gh, repo: string, names: readonly string[]): Promise<WorkflowsSnapshot> => {
  const { owner, name } = splitRepo(repo)
  const base = `repos/${owner}/${name}/actions/workflows`
  const listPath = `${base}?per_page=100`
  const list = await getJson(gh, listPath)
  if (!Array.isArray(list.workflows)) throw new GhError('parse', `gh api ${base} answered without workflows`)
  const workflows: CachedWorkflow[] = []
  for (const entry of list.workflows) {
    if (!isObject(entry)) continue
    const id = whole(entry.id)
    const workflowName = text(entry.name)
    if (id === null || workflowName === null) continue
    workflows.push({ id, name: workflowName, path: text(entry.path) ?? '', state: text(entry.state) ?? '' })
  }
  const wanted = workflows.filter((workflow) => names.some((configured) => namesWorkflow(configured, workflow.name)))
  const runs: Record<string, CachedWorkflowRun[]> = {}
  await Promise.all(wanted.map(async (workflow) => {
    const pagePath = `${base}/${workflow.id}/runs?per_page=${runsPerWorkflow}&exclude_pull_requests=true`
    const page = runsOf(await getJson(gh, pagePath), pagePath)
    if (!page.some(isSuccess)) {
      const successPath = `${base}/${workflow.id}/runs?status=success&per_page=1&exclude_pull_requests=true`
      for (const run of runsOf(await getJson(gh, successPath), successPath)) {
        if (!page.some((seen) => seen.id === run.id)) page.push(run)
      }
    }
    runs[String(workflow.id)] = page
  }))
  return { workflows, runs }
}

const toCachedWorkflow = (value: unknown): CachedWorkflow | null => {
  if (!isObject(value)) return null
  const id = whole(value.id)
  const name = text(value.name)
  if (id === null || name === null) return null
  return { id, name, path: text(value.path) ?? '', state: text(value.state) ?? '' }
}

// a run as the cache holds it, checked field by field; null when it is not one
const readCachedRun = (value: unknown): CachedWorkflowRun | null => {
  if (!isObject(value)) return null
  const id = whole(value.id)
  const workflowId = whole(value.workflowId)
  const number = whole(value.number)
  const attempt = whole(value.attempt)
  const url = text(value.url)
  const createdAt = text(value.createdAt)
  const startedAt = text(value.startedAt)
  const sha = text(value.sha)
  const status = text(value.status)
  const event = text(value.event)
  if (id === null || workflowId === null || number === null || attempt === null || url === null || createdAt === null || startedAt === null || sha === null || status === null || event === null) return null
  const conclusion = value.conclusion === null ? null : text(value.conclusion)
  const ref = value.ref === null ? null : text(value.ref)
  if (conclusion === null && value.conclusion !== null) return null
  if (ref === null && value.ref !== null) return null
  return { id, workflowId, number, attempt, event, status, conclusion, ref, sha, url, createdAt, startedAt, actor: toActor(value.actor), triggeringActor: toActor(value.triggeringActor) }
}

// a cached snapshot read back: whatever is not the shape this build writes is dropped entry by entry, and a value that is not a snapshot at all reads as none
export const readWorkflowsSnapshot = (value: unknown): WorkflowsSnapshot | null => {
  if (!isObject(value) || !Array.isArray(value.workflows) || !isObject(value.runs)) return null
  const workflows = value.workflows.map(toCachedWorkflow).filter((workflow): workflow is CachedWorkflow => workflow !== null)
  const runs: Record<string, CachedWorkflowRun[]> = {}
  for (const [id, list] of Object.entries(value.runs)) {
    if (!/^\d+$/.test(id) || !Array.isArray(list)) continue
    runs[id] = list.map(readCachedRun).filter((run): run is CachedWorkflowRun => run !== null)
  }
  return { workflows, runs }
}
