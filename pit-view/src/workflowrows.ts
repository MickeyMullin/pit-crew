// src/workflowrows.ts
// the Actions section's rows (section 5 of DESIGN.md, Actions), pure: from the cached snapshot of the configured workflows' runs, its freshness, and the config, with no I/O and no clock. Each configured workflow shows its latest run, and also its latest successful run when the latest failed, was canceled, or timed out
import type { SectionFreshness } from './cache.ts'
import type { Config } from './config.ts'
import { personView } from './derive.ts'
import type { PersonView } from './derive.ts'
import { namesWorkflow } from './workflows.ts'
import type { CachedWorkflow, CachedWorkflowRun, WorkflowActor, WorkflowsSnapshot } from './workflows.ts'

// what a run's status and conclusion say, in one word the page colors by
export type RunOutcome =
  | 'success' | 'failure' | 'cancelled' | 'timedOut' | 'startupFailure' | 'actionRequired' | 'skipped' | 'neutral' | 'stale' | 'completed'
  | 'queued' | 'running' | 'waiting' | 'unknown'

export type RunTone = 'green' | 'red' | 'amber' | 'blue' | 'gray'

export type WorkflowRunView = {
  id: number
  // the run's page on GitHub
  url: string
  number: number
  attempt: number
  outcome: RunOutcome
  // the outcome in words: Success, Failed, Canceled, Timed out, Queued, Running, Waiting, and the rest
  label: string
  tone: RunTone
  // the branch or tag the run ran on, or null when GitHub names neither
  ref: string | null
  // the short commit
  sha: string
  // what started it, in words: push, manual, scheduled, and so on
  trigger: string
  // the start of its latest attempt, as GitHub gives it; the page formats it
  startedAt: string
  // who started the run's latest attempt (a re-run's actor for a re-run), as the people settings show them, by the same rule as a PR's author; ghost when GitHub names nobody
  actor: PersonView
  // set only for a re-run started by someone else than the first attempt: who started that one
  firstActor: PersonView | null
  bot: boolean
}

// ok shows runs; the rest are the empty states: nothing read from GitHub yet, no workflow of that name in the repository, a workflow the last read did not cover (the name was added since), and a workflow with no run yet
export type WorkflowRowState = 'ok' | 'loading' | 'missing' | 'unread' | 'noRuns'

export type WorkflowRow = {
  // the name as configured
  name: string
  // the workflow's page under the repository's Actions tab, null when no workflow of that name is known
  url: string | null
  state: WorkflowRowState
  // the empty state in words, null for ok
  note: string | null
  latest: WorkflowRunView | null
  // only while the latest failed, was canceled, or timed out
  lastSuccess: WorkflowRunView | null
  // why no latest success shows when one would: no successful run is on record
  successNote: string | null
}

export type WorkflowsView = {
  repo: string
  freshness: SectionFreshness
  rows: WorkflowRow[]
}

export type WorkflowsInput = {
  repo: string
  snapshot: WorkflowsSnapshot | null
  freshness: SectionFreshness
}

const shortSha = (sha: string): string => sha.slice(0, 7)

const capitalize = (text: string): string => text === '' ? text : `${text[0]!.toUpperCase()}${text.slice(1)}`

const words = (text: string): string => text.replaceAll('_', ' ')

// a run's status and conclusion read as one outcome: a run still going says so whatever its conclusion field holds
export const runOutcome = (run: Pick<CachedWorkflowRun, 'status' | 'conclusion'>): { outcome: RunOutcome, label: string, tone: RunTone } => {
  switch (run.status) {
    case 'queued':
    case 'requested':
    case 'pending':
      return { outcome: 'queued', label: 'Queued', tone: 'blue' }
    case 'in_progress':
      return { outcome: 'running', label: 'Running', tone: 'blue' }
    case 'waiting':
      return { outcome: 'waiting', label: 'Waiting', tone: 'amber' }
    case 'completed':
      break
    default:
      return { outcome: 'unknown', label: run.status === '' ? 'Unknown' : capitalize(words(run.status)), tone: 'gray' }
  }
  switch (run.conclusion) {
    case 'success':
      return { outcome: 'success', label: 'Success', tone: 'green' }
    case 'failure':
      return { outcome: 'failure', label: 'Failed', tone: 'red' }
    case 'cancelled':
      return { outcome: 'cancelled', label: 'Canceled', tone: 'gray' }
    case 'timed_out':
      return { outcome: 'timedOut', label: 'Timed out', tone: 'red' }
    case 'startup_failure':
      return { outcome: 'startupFailure', label: 'Startup failure', tone: 'red' }
    case 'action_required':
      return { outcome: 'actionRequired', label: 'Action required', tone: 'amber' }
    case 'skipped':
      return { outcome: 'skipped', label: 'Skipped', tone: 'gray' }
    case 'neutral':
      return { outcome: 'neutral', label: 'Neutral', tone: 'gray' }
    case 'stale':
      return { outcome: 'stale', label: 'Stale', tone: 'gray' }
    default:
      return { outcome: 'completed', label: 'Completed', tone: 'gray' }
  }
}

// the outcomes after which the latest success shows too; a startup failure is a failure that never got going
export const wantsLastSuccess = (outcome: RunOutcome): boolean =>
  outcome === 'failure' || outcome === 'cancelled' || outcome === 'timedOut' || outcome === 'startupFailure'

const triggerWords: Readonly<Record<string, string>> = {
  push: 'push',
  workflow_dispatch: 'manual',
  schedule: 'scheduled',
  release: 'release',
  workflow_run: 'after another workflow',
  workflow_call: 'called by another workflow',
  repository_dispatch: 'API dispatch',
  pull_request: 'pull request',
  pull_request_target: 'pull request',
  merge_group: 'merge queue',
}

export const triggerOf = (event: string): string => triggerWords[event] ?? (event === '' ? 'unknown' : words(event))

const ghost = 'ghost'

const personOf = (actor: WorkflowActor | null, config: Config): PersonView =>
  personView(actor?.login ?? ghost, actor?.avatarUrl ?? null, config)

const sameLogin = (a: WorkflowActor | null, b: WorkflowActor | null): boolean =>
  a !== null && b !== null && a.login.toLowerCase() === b.login.toLowerCase()

export const runView = (run: CachedWorkflowRun, config: Config): WorkflowRunView => {
  const { outcome, label, tone } = runOutcome(run)
  // the latest attempt's actor; a run cached without one falls back to the first attempt's
  const latest = run.triggeringActor ?? run.actor
  const rerunByAnother = run.attempt > 1 && run.actor !== null && latest !== null && !sameLogin(run.actor, latest)
  return {
    id: run.id,
    url: run.url,
    number: run.number,
    attempt: run.attempt,
    outcome,
    label,
    tone,
    ref: run.ref,
    sha: shortSha(run.sha),
    trigger: triggerOf(run.event),
    startedAt: run.startedAt,
    actor: personOf(latest, config),
    firstActor: rerunByAnother ? personOf(run.actor, config) : null,
    bot: latest?.bot ?? false,
  }
}

// newest first: the start of the latest attempt, so a re-run counts from when it began; the run id breaks a tie
const newestFirst = (a: CachedWorkflowRun, b: CachedWorkflowRun): number =>
  Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.id - a.id

const isSuccess = (run: CachedWorkflowRun): boolean => run.status === 'completed' && run.conclusion === 'success'

// the workflow's page under the Actions tab, by its file name; null when the path names no file
const workflowUrl = (repo: string, workflow: CachedWorkflow): string | null => {
  const file = workflow.path.split('/').at(-1) ?? ''
  return /^[\w.-]+\.ya?ml$/.test(file) ? `https://github.com/${repo}/actions/workflows/${file}` : null
}

const emptyRow = (name: string, url: string | null, state: Exclude<WorkflowRowState, 'ok'>, note: string): WorkflowRow =>
  ({ name, url, state, note, latest: null, lastSuccess: null, successNote: null })

// one row per configured workflow, in the configured order. Two workflows that share a name are read as one: their runs together
export const deriveWorkflowRow = (name: string, input: WorkflowsInput, config: Config): WorkflowRow => {
  const { snapshot, repo } = input
  if (snapshot === null) {
    const error = input.freshness.error
    return emptyRow(name, null, 'loading', error === null ? 'Not read from GitHub yet.' : `Not read from GitHub yet: ${error}`)
  }
  const workflows = snapshot.workflows.filter((workflow) => namesWorkflow(name, workflow.name)).sort((a, b) => a.id - b.id)
  if (workflows.length === 0) return emptyRow(name, null, 'missing', `No workflow named "${name}" in ${repo}.`)
  const url = workflows.map((workflow) => workflowUrl(repo, workflow)).find((found) => found !== null) ?? null
  const read = workflows.flatMap((workflow) => snapshot.runs[String(workflow.id)] === undefined ? [] : [snapshot.runs[String(workflow.id)]!])
  if (read.length === 0) return emptyRow(name, url, 'unread', 'Not read yet; the next refresh reads it.')
  const runs = read.flat().sort(newestFirst)
  const newest = runs[0]
  if (newest === undefined) return emptyRow(name, url, 'noRuns', 'No runs yet.')
  const latest = runView(newest, config)
  if (!wantsLastSuccess(latest.outcome)) return { name, url, state: 'ok', note: null, latest, lastSuccess: null, successNote: null }
  const success = runs.find(isSuccess)
  return {
    name,
    url,
    state: 'ok',
    note: null,
    latest,
    lastSuccess: success === undefined ? null : runView(success, config),
    successNote: success === undefined ? 'No successful run on record.' : null,
  }
}

export const deriveWorkflows = (input: WorkflowsInput, config: Config): WorkflowsView => ({
  repo: input.repo,
  freshness: input.freshness,
  // a config built without the key, as a hand-made one in a test can be, shows none
  rows: (config.actionsWorkflows ?? []).map((name) => deriveWorkflowRow(name, input, config)),
})
