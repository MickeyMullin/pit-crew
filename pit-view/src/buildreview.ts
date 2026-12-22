// src/buildreview.ts
// the review a finished build hands its PR to (section 13 of DESIGN.md, Builds): the self-review the PR's own Start button would start first, in tandem on the review pair, under the standing instructions and the review cap; the plain one when a reviewer of the pair cannot run now
import type { Run } from './cache.ts'
import type { RawOpenPr } from './github.ts'
import type { Config } from './config.ts'
import type { HermesState } from './openrouter.ts'
import { chooseStartModel, defaultRun, isTandemRun, LaunchError, reviewInstructions, singleRun, tandemSecondaryOf, withExtraInstructions } from './launcher.ts'
import type { DefaultRun, SecondaryChoice, StartRequest } from './launcher.ts'
import { resolveModels } from './models.ts'
import type { PrRefreshResult } from './poller.ts'
import type { RunnerAvailability } from './runners.ts'

export type BuildReviewDeps = { config: Config, hermes: HermesState, available: RunnerAvailability }

const requestOf = (pr: RawOpenPr, run: DefaultRun, { config, hermes, available }: BuildReviewDeps): StartRequest => {
  const tandem = isTandemRun(run.args)
  const choice = chooseStartModel(config, 'review', {}, hermes, available)
  let secondary: SecondaryChoice | null = null
  if (tandem) {
    secondary = tandemSecondaryOf(config)
    const blocked = available[secondary.runner] ?? (secondary.runner === 'hermes' && !hermes.available ? hermes.reason ?? 'Hermes is unavailable' : undefined)
    if (blocked !== undefined) throw new LaunchError('runnerUnavailable', blocked)
  }
  // a review in tandem's row runs on its consolidator's runner, and names its models in its choice; a hermes or agy model is named by its registry id
  const runner = tandem ? resolveModels(config.models).slots.consolidator.runner : choice.runner
  const model = !tandem && (choice.runner === 'hermes' || choice.runner === 'agy') ? choice.id : null
  return withExtraInstructions({
    repo: config.repo,
    number: pr.number,
    command: run.command,
    args: run.args,
    label: run.label,
    runner,
    ...(model === null ? {} : { model }),
    choice: { source: choice.source, notice: choice.notice, id: choice.id, provider: choice.provider, model: choice.model, ...(secondary === null ? {} : { secondary, runner: choice.runner }) },
    ...(tandem ? { head: pr.headRefOid } : {}),
  }, reviewInstructions(config.extraReviewInstructions, ''))
}

// starts it and answers its run id; throws when neither review can start
export const startBuildReview = async (pr: RawOpenPr, deps: BuildReviewDeps, start: (request: StartRequest) => Promise<{ id: number }>): Promise<number> => {
  const run = defaultRun(pr, deps.config)
  let request: StartRequest
  try {
    request = requestOf(pr, run, deps)
  } catch (error) {
    if (!(error instanceof LaunchError) || !isTandemRun(run.args)) throw error
    request = requestOf(pr, singleRun(pr, deps.config), deps)
  }
  return (await start(request)).id
}

// the run that reviews the PR, or why none ever will
export type BuildReview = { run: number } | { ended: string }

export type OwedReview = {
  repo: string
  number: number
  // when the build finished
  since: string
  // the PR's runs, and the PR as the cache has it open; null when it does not
  runs: () => readonly Run[]
  open: () => RawOpenPr | null
  // reads the PR again from GitHub, into the cache
  refresh: () => Promise<Pick<PrRefreshResult, 'outcome' | 'error'>>
  start: (pr: RawOpenPr) => Promise<number>
}

// a review is asked for again until it starts, so one the PR has had since the build finished stands for it: one the owner started meanwhile, or one a server started and stopped before it could say so. One that failed or never ran does not. Throws when the review cannot start now
export const owedReview = async ({ repo, number, since, runs, open, refresh, start }: OwedReview): Promise<BuildReview> => {
  const had = (): Run | undefined => runs().find((run) => run.command === 'review-pr' && run.status !== 'failed' && run.status !== 'skipped' && Date.parse(run.startedAt) >= Date.parse(since))
  const before = had()
  if (before !== undefined) return { run: before.id }
  let pr = open()
  if (pr === null) {
    const { outcome, error } = await refresh()
    if (outcome === 'closed') return { ended: `#${number} is closed` }
    if (outcome === 'failed') throw new Error(`#${number} could not be read from GitHub: ${error ?? 'unknown'}`)
    pr = open()
    if (pr === null) throw new Error(`#${number} is not among the open PRs of ${repo} that Pit View has fetched`)
    const meanwhile = had()
    if (meanwhile !== undefined) return { run: meanwhile.id }
  }
  return { run: await start(pr) }
}
