// public/workflowsview.ts
// the Actions section as words, pure: one line per run it shows (a workflow's latest run, and its latest success while the latest failed, was canceled, or timed out), one per empty state, and the heading's count. Every time becomes text through public/format.ts
import type { PersonView } from '../src/derive.ts'
import type { RunTone, WorkflowRow, WorkflowRunView, WorkflowsView } from '../src/workflowrows.ts'
import { formatCached, formatSince, plural } from './format.ts'

export type RunLine = {
  kind: 'run'
  // the workflow's name and 'latest', or 'lastSuccess'
  key: string
  // the first column: the workflow's name on its latest run, and "Last success" under it
  workflow: string
  workflowUrl: string | null
  lead: boolean
  run: string
  runUrl: string
  // what started it, and the attempt when it is a re-run
  runDetail: string
  label: string
  tone: RunTone
  ref: string | null
  sha: string
  // the start time as every clock time reads, and how long ago, beside it
  started: string
  age: string
  actor: PersonView
  // bot, a re-run's first actor: what the actor's name alone does not say
  actorNotes: string[]
}

export type NoteLine = {
  kind: 'note'
  key: string
  workflow: string
  workflowUrl: string | null
  lead: boolean
  text: string
}

export type WorkflowLine = RunLine | NoteLine

const runLine = (row: WorkflowRow, run: WorkflowRunView, which: 'latest' | 'lastSuccess', nowMs: number, timeZone?: string): RunLine => {
  const lead = which === 'latest'
  const notes: string[] = []
  if (run.bot) notes.push('bot')
  if (run.firstActor !== null) notes.push(`re-run of ${run.firstActor.alias}'s run`)
  return {
    kind: 'run',
    key: `${row.name}:${which}`,
    workflow: lead ? row.name : 'Last success',
    workflowUrl: lead ? row.url : null,
    lead,
    run: `#${run.number}`,
    runUrl: run.url,
    runDetail: run.attempt > 1 ? `${run.trigger} · attempt ${run.attempt}` : run.trigger,
    label: run.label,
    tone: run.tone,
    ref: run.ref,
    sha: run.sha,
    started: formatCached(run.startedAt, nowMs, timeZone),
    age: formatSince(run.startedAt, nowMs),
    actor: run.actor,
    actorNotes: notes,
  }
}

// the rows in the configured order; timeZone is named only by tests
export const workflowLines = (view: WorkflowsView, nowMs: number, timeZone?: string): WorkflowLine[] => view.rows.flatMap((row): WorkflowLine[] => {
  if (row.latest === null) return [{ kind: 'note', key: `${row.name}:note`, workflow: row.name, workflowUrl: row.url, lead: true, text: row.note ?? 'Nothing to show.' }]
  const lines: WorkflowLine[] = [runLine(row, row.latest, 'latest', nowMs, timeZone)]
  if (row.lastSuccess !== null) lines.push(runLine(row, row.lastSuccess, 'lastSuccess', nowMs, timeZone))
  else if (row.successNote !== null) lines.push({ kind: 'note', key: `${row.name}:successNote`, workflow: 'Last success', workflowUrl: null, lead: false, text: row.successNote })
  return lines
})

// what the table says when the config names no workflow
export const noWorkflowsText = 'No workflows configured. Name them in Settings, under Dashboard.'

// the heading's count: how many workflows, and how many are running or failing now
export const workflowsCount = (view: WorkflowsView): string => {
  if (view.rows.length === 0) return 'none configured'
  const outcomes = view.rows.map((row) => row.latest?.outcome ?? null)
  const going = outcomes.filter((outcome) => outcome === 'queued' || outcome === 'running' || outcome === 'waiting').length
  const failing = outcomes.filter((outcome) => outcome === 'failure' || outcome === 'timedOut' || outcome === 'startupFailure').length
  return [plural(view.rows.length, 'workflow', 'workflows'), going > 0 ? `${going} running` : '', failing > 0 ? `${failing} failing` : ''].filter((part) => part !== '').join(' · ')
}
