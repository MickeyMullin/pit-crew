// src/tandemplan.ts
import { join } from 'node:path'
import type { ConductorSettings } from './conductor.ts'
import type { Invocation, LaunchSpec } from './launcher.ts'
import type { ModelEntry, ModelRunner } from './models.ts'
import { planSchema, statusCheckModel } from './tandem.ts'
import type { ChildLaunch, ChildRole, Reuse, TandemPlan } from './tandem.ts'

// a model a child runs on: a registry entry, or a start's own pick, which names no registry id when it is a model no entry lists, and no model when Codex runs its own default
export type PlanEntry = { id: string | null, runner: ModelRunner, provider: string, model: string | null }

// what the server knows when it starts a review in tandem (section 8 of DESIGN.md, Launching runs, Tandem): the PR and its pinned commit, the run's folder and report, the models each role runs on, and how the launcher builds a runner's command line, passed in so this module never imports the launcher's values
export type TandemPlanInput = {
  repo: string
  number: number
  commit: string
  runDir: string
  report: string
  reportFile: string
  posting: boolean
  // the start's Comments box: the consolidator alone reads the comments
  checkComments: boolean
  // the run's instructions as extra-instructions.txt holds them, or null
  extraText: string | null
  // reviewer 1 first; two for the review pair, any number the caller gives
  reviewers: readonly PlanEntry[]
  fallback: ModelEntry
  consolidator: ModelEntry
  // the run's own Claude session, so the row's resume command opens the consolidator's session; null when the consolidator is not on Claude
  consolidatorSession: string | null
  // why a model cannot run now (a Hermes model while Hermes is not set up, say), or null
  unavailable: (entry: PlanEntry) => string | null
  base: Pick<LaunchSpec, 'cwd' | 'home' | 'claudeModel' | 'reportsDir' | 'worktreesDir' | 'gitRoots' | 'hermesProfile'>
  env: Record<string, string>
  newSessionId: () => string
  invocationOf: (runner: ModelRunner, spec: LaunchSpec) => Invocation
  settings: ConductorSettings
  names: ModelEntry[]
  // for a retry of a degraded review: each surviving reviewer's draft in the run it retries, with the provenance of the attempt that wrote it, by slot
  reuse?: Readonly<Record<number, Reuse>>
}

// one child's launch through its runner's own command line, as a single run on that runner is started: the request is review-pr with the child's flags, and its --emit-json folder is the child's own
const childLaunch = (input: TandemPlanInput, label: string, role: ChildRole, entry: PlanEntry, dir: string, flags: readonly string[], instructions: boolean, sessionId: string | null): ChildLaunch => {
  const args = [String(input.number), ...flags, ...(instructions ? ['--extra-instructions'] : [])]
  const spec: LaunchSpec = {
    ...input.base,
    command: 'review-pr',
    args,
    runDir: dir,
    sessionId: entry.runner === 'claude' ? sessionId ?? input.newSessionId() : null,
    claudeModel: entry.runner === 'claude' ? entry.model ?? input.base.claudeModel : input.base.claudeModel,
    ...(entry.runner === 'codex' && entry.model !== null ? { codexModel: entry.model } : {}),
    ...(entry.runner === 'hermes' ? { hermes: { provider: entry.provider, model: entry.model ?? '' } } : {}),
    ...(entry.runner === 'agy' ? { agyModel: entry.model ?? '' } : {}),
  }
  const invocation = input.invocationOf(entry.runner, spec)
  return {
    label,
    role,
    id: entry.id,
    runner: entry.runner,
    provider: entry.provider,
    model: entry.model,
    dir,
    command: invocation.command,
    args: invocation.args,
    cwd: input.base.cwd,
    env: input.env,
    stdin: invocation.stdin,
    files: [
      ...(invocation.promptFile === undefined ? [] : [{ path: invocation.promptFile.path, text: `${invocation.promptFile.text}\n` }]),
      ...(instructions && input.extraText !== null ? [{ path: join(dir, 'extra-instructions.txt'), text: `${input.extraText}\n` }] : []),
    ],
  }
}

// every launch the conductor may make for one review in tandem: each reviewer read only on the pinned commit with --no-post (never --check-comments), its one retry on the pinned fallback, the consolidator's write phase with --no-post, its post phase, and the status check
export const tandemPlan = (input: TandemPlanInput): TandemPlan => {
  const instructions = input.extraText !== null
  const reviewer = (slot: number, attempt: number, entry: PlanEntry): ChildLaunch => {
    const dir = join(input.runDir, 'reviewers', `${slot}-${attempt}`)
    return childLaunch(input, attempt === 1 ? `Reviewer ${slot}` : `Reviewer ${slot} fallback`, 'reviewer', entry, dir, [`--reviewer=${dir}@${input.commit}`, '--no-post'], instructions, null)
  }
  const consolidatorDir = join(input.runDir, 'consolidator')
  return {
    schema: planSchema,
    repo: input.repo,
    number: input.number,
    commit: input.commit,
    runDir: input.runDir,
    report: input.report,
    reportFile: input.reportFile,
    posting: input.posting,
    reviewers: input.reviewers.map((entry, index) => ({
      slot: index + 1,
      first: reviewer(index + 1, 1, entry),
      unavailable: input.unavailable(entry),
      fallback: reviewer(index + 1, 2, input.fallback),
      fallbackUnavailable: input.unavailable(input.fallback),
      reuse: input.reuse?.[index + 1] ?? null,
    })),
    consolidator: childLaunch(input, 'Consolidator', 'consolidator', input.consolidator, consolidatorDir, [`--consolidate=${input.runDir}`, '--no-post', ...(input.checkComments ? ['--check-comments'] : [])], instructions, input.consolidatorSession),
    poster: childLaunch(input, 'Poster', 'poster', input.consolidator, join(input.runDir, 'post'), [`--post-checked=${input.runDir}`], false, null),
    statusCheck: {
      label: 'Status check',
      role: 'statusCheck',
      id: null,
      runner: 'claude',
      provider: 'anthropic',
      model: statusCheckModel,
      dir: join(input.runDir, 'status'),
      command: 'claude',
      args: ['-p', '--model', statusCheckModel, '--permission-mode', 'plan', '--output-format', 'text'],
      cwd: input.base.cwd,
      env: input.env,
      stdin: null,
      files: [],
    },
    settings: input.settings,
    names: input.names,
  }
}
