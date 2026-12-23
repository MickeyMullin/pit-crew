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
import { hour, minute } from './time.ts'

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

// the run whose session reviews the PR, once it has started; why it has not started yet; or why none will be started
export type BuildReview = { run: number } | { waits: string } | { ended: string }

export type OwedReview = {
  repo: string
  number: number
  // when the build finished
  since: string
  now: () => number
  // the PR's runs, newest first, and the PR as the cache has it open; null when it does not
  runs: () => readonly Run[]
  open: () => RawOpenPr | null
  // reads the PR again from GitHub, into the cache
  refresh: () => Promise<Pick<PrRefreshResult, 'outcome' | 'error'>>
  start: (pr: RawOpenPr) => Promise<number>
}

// a run has started once its process exists. One with a result had one, though the database refused its pid
const hasStarted = (run: Run): boolean => run.pid !== null || run.status === 'done' || run.status === 'needsInput'

// how long after the last of so many starts in a row that came to nothing the next is made: none after the first, which a restart of the server may have ended, then 5 minutes, doubling to an hour, since each leaves a failed run on the PR
const startAgainMs = (failures: number): number => failures < 2 ? 0 : Math.min(hour, 5 * minute * 2 ** (failures - 2))

// the review is owed until one has started: a run that is only queued, or still being launched, may yet be superseded, fail its checks, or end with the server, and then another is started. Any review the PR has had since the build finished stands for it, however it was started and however it ended, so none is doubled. Throws when one cannot be asked for now
export const owedReview = async ({ repo, number, since, now, runs, open, refresh, start }: OwedReview): Promise<BuildReview> => {
  // what the runs say; null when a review is to be started
  const look = (): BuildReview | null => {
    const had = runs().filter((run) => run.command === 'review-pr' && Date.parse(run.startedAt) >= Date.parse(since))
    const started = had.find(hasStarted)
    if (started !== undefined) return { run: started.id }
    const coming = had.find((run) => run.status === 'queued' || run.status === 'running')
    if (coming !== undefined) return { waits: coming.status === 'queued' ? `run ${coming.id} waits in the review queue` : `run ${coming.id} is being started` }
    const [last] = had
    if (last === undefined) return null
    // only the owner stops a run, and what the owner took out of the queue is not put back (section 10, the duplicate-run guard)
    if (last.status === 'stopped') return { ended: `you stopped run ${last.id} before it started` }
    const failures = had.filter((run) => run.status === 'failed').length
    return now() < Date.parse(last.finishedAt ?? last.startedAt) + startAgainMs(failures) ? { waits: `run ${last.id} did not start: ${last.note ?? last.status}` } : null
  }
  const before = look()
  if (before !== null) return before
  let pr = open()
  if (pr === null) {
    const { outcome, error } = await refresh()
    if (outcome === 'closed') return { ended: `#${number} is closed` }
    if (outcome === 'failed') throw new Error(`#${number} could not be read from GitHub: ${error ?? 'unknown'}`)
    pr = open()
    if (pr === null) throw new Error(`#${number} is not among the open PRs of ${repo} that Pit View has fetched`)
    const meanwhile = look()
    if (meanwhile !== null) return meanwhile
  }
  const id = await start(pr)
  // the start may have been queued, or have failed before its process, which its row says
  return look() ?? { waits: `run ${id} did not start: ${runs().find((run) => run.id === id)?.note ?? 'unknown'}` }
}
