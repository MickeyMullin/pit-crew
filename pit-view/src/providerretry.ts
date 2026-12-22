// src/providerretry.ts
// a run its provider stopped (section 14 of DESIGN.md, A provider that cannot go on): when a Fix session, Fix CI, Update branch, or Resolve conflicts fails on a usage limit or an unavailable model, its work is started once more on the other provider, in a new session given the PR's handoff. Once only: a retry that fails the same way is left failed, and so is a run whose PR has moved on since
import type { Run } from './cache.ts'
import { extraInstructionsFlag, pushesToPr } from './launcher.ts'
import type { Clock, Config, RunnerName } from './config.ts'
import type { Delivered, DeliverRequest } from './context.ts'
import type { Delivery, DeliveryStore, RetriedRun } from './deliverystore.ts'
import { providerFailureIn } from './providerfailure.ts'
import type { ProviderFailure } from './providerfailure.ts'
import { otherProvider, providerLabels, providers } from './providers.ts'
import type { ProviderProblems } from './providers.ts'

export type ProviderRetryDeps = {
  // null while the work store is not open, where nothing could record that a run was retried
  deliveries: () => Pick<DeliveryStore, 'ofRun' | 'retryOfRun' | 'startOf'> | null
  deliver: (input: DeliverRequest) => Promise<Delivered>
  // writes a run's note
  annotate: (id: number, note: string) => void
  problems: (command: string | null, now: boolean) => Promise<ProviderProblems>
  // reads the PR from GitHub again; false when it could not be read
  refresh: (repo: string, number: number) => Promise<boolean>
  // why the PR is no longer the one the run was started for, or null
  moved: (target: Pick<Delivery, 'repo' | 'number' | 'headSha' | 'base'>) => string | null
  config: () => Config
  clock: Clock
  log: (line: string) => void
}

export type ProviderRetry = {
  // whether a run that just ended is one to decide on; answered at once
  takes: (run: Run) => boolean
  // starts the run's work on the other provider, or records on its note why not. Waits for the server to be up, never throws, and answers a run it does not take by doing nothing
  decide: (run: Run) => Promise<void>
  // what became of a failed run: still being decided, the delivery that took its work over, or null when it stays failed
  of: (run: Run) => 'deciding' | Delivery | null
  // the server is up, so what recovery settled may be started
  open: () => void
  close: () => Promise<void>
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
const providerOf = (run: Pick<Run, 'runner'>): RunnerName | null => providers.find((name) => name === run.runner) ?? null

const reasonOf = ({ kind, message }: ProviderFailure): string => `${kind === 'limit' ? 'stopped at a provider limit' : 'stopped because its model is not available'} (${message.replace(/[\s.]+$/, '')})`

// what is said of the run whose work moves: to the owner, and to the session that takes it over
export const retriedRun = (run: Pick<Run, 'id' | 'step'>, from: RunnerName, failure: ProviderFailure): RetriedRun => {
  const why = reasonOf(failure)
  return {
    run: run.id,
    said: `Run ${run.id} on ${providerLabels[from]} ${why}, so its work moved to ${providerLabels[otherProvider(from)]}.`,
    told: [
      `Run ${run.id} of this same command on this PR, on ${providerLabels[from]}, ${why}, and you take its work over.`,
      run.step === null ? 'It recorded no step.' : `The last step it recorded is ${run.step}.`,
      'What it pushed is on the PR; what it did not push is not, and none of it was checked. It may have left a throwaway worktree of its own behind: take nothing from it, and change and remove nothing in it. Run the whole command from its start, on the PR as it is now.',
    ].join(' '),
  }
}

export const createProviderRetry = (deps: ProviderRetryDeps): ProviderRetry => {
  const since = new Date(deps.clock.now()).toISOString()
  const decided = new Set<number>()
  const going = new Set<Promise<void>>()
  let closed = false
  let open = (): void => {}
  const up = new Promise<void>((resolve) => {
    open = resolve
  })

  // the provider's failure of a run whose work may move: a retry's own never does
  const failureOf = (run: Run): { from: RunnerName, failure: ProviderFailure } | null => {
    const from = providerOf(run)
    const failure = run.status === 'failed' && pushesToPr(run.command) ? providerFailureIn(run.note) : null
    const store = deps.deliveries()
    return from === null || failure === null || store === null || store.ofRun(run.id)?.retryOf != null ? null : { from, failure }
  }

  const start = async (run: Run, from: RunnerName, failure: ProviderFailure): Promise<string> => {
    const to = otherProvider(from)
    const stays = (why: string): string => `not retried on ${providerLabels[to]}: ${why.replace(/\.$/, '')}`
    const { repo, number, command, args, label, extraInstructions } = run
    const delivery = deps.deliveries()!.ofRun(run.id)
    const config = deps.config()
    if (repo !== config.repo) return stays(`the repository is now ${config.repo}`)
    // a run whose head and base were never recorded could not be told from one whose PR has moved on, so it stays
    const { headSha, base, viewer } = delivery ?? deps.deliveries()!.startOf(run) ?? { headSha: null, base: null, viewer: null }
    if (headSha === null || base === null || viewer === null) return stays(`the head and base #${number} had when it started are not on record`)
    if (viewer.toLowerCase() !== config.viewer.toLowerCase()) return stays(`the viewer is now ${config.viewer}`)
    const problem = (await deps.problems(command, true))[to]
    if (problem !== undefined) return stays(problem)
    // what the run pushed before it stopped moves the head, and the work left is then no longer the work it was started for
    if (!await deps.refresh(repo, number)) return stays(`#${number} could not be read from GitHub`)
    const why = deps.moved({ repo, number, headSha, base })
    if (why !== null) return stays(why)
    if (closed) return stays('Pit View was stopping')
    const answer = delivery?.answer ?? null
    const delivered = await deps.deliver({
      request: {
        repo, number, command, args: args.filter((arg) => arg !== extraInstructionsFlag || extraInstructions !== null), label, runner: to,
        ...(extraInstructions === null ? {} : { extraInstructions }),
        ...(answer === null ? {} : { answer }),
      },
      headSha, base, viewer: config.viewer, actor: 'pit-view', fresh: false, retry: retriedRun(run, from, failure),
    })
    if ('waiting' in delivered) return stays('its start had to wait')
    return delivered.context === null ? stays(delivered.run.note ?? 'it did not start') : `run ${delivered.run.id} took its work over on ${providerLabels[to]}`
  }

  const decideNow = async (run: Run): Promise<void> => {
    await up
    const found = closed ? null : failureOf(run)
    if (found === null || deps.deliveries()!.retryOfRun(run.id) !== null) return
    const became = await start(run, found.from, found.failure).catch((error: unknown) => `not retried on ${providerLabels[otherProvider(found.from)]}: ${messageOf(error)}`)
    deps.log(`run ${run.id}: ${became}`)
    if (closed) return
    try {
      deps.annotate(run.id, `${run.note}; ${became}`)
    } catch (error) {
      deps.log(`run ${run.id}: cannot note what became of its work: ${messageOf(error)}`)
    }
  }

  return {
    takes: (run) => failureOf(run) !== null,
    decide: (run) => {
      const job = decideNow(run).catch((error: unknown) => deps.log(`run ${run.id}: cannot decide on a retry: ${messageOf(error)}`)).finally(() => {
        decided.add(run.id)
        going.delete(job)
      })
      going.add(job)
      return job
    },
    of: (run) => {
      if (failureOf(run) === null) return null
      const retry = deps.deliveries()?.retryOfRun(run.id) ?? null
      if (retry?.state === 'started') return retry
      // one that ended before this server started was decided, or left undecided, by the last one
      return decided.has(run.id) || closed || (run.finishedAt ?? '') < since ? null : 'deciding'
    },
    open: () => open(),
    close: async () => {
      closed = true
      open()
      await Promise.all(going)
    },
  }
}
