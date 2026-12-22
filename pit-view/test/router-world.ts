// test/router-world.ts
// the fix router's rig: the real router, attention store, and work.sqlite, with invented PRs, runs, and self-reviews, and a deliver that only records what it was asked to start
import type { Run } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import type { Delivered } from '../src/context.ts'
import { openDeliveryStore } from '../src/deliverystore.ts'
import type { DeliveredAnswer, Delivery, NewDelivery } from '../src/deliverystore.ts'
import type { RawCheckContext, RawOpenPr, RawReview } from '../src/github.ts'
import type { RunResultJson } from '../src/launcher.ts'
import { createRouter } from '../src/router.ts'
import type { Router } from '../src/router.ts'
import type { SelfReport } from '../src/routerdetect.ts'
import { openRouterStore } from '../src/routerstore.ts'
import { openWorkStore } from '../src/workstore.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeTime, fixResult, openPage2, openPage1, tempDir, updateResult } from './helpers.ts'

export const { repo, viewer } = scenario
export const head1 = '1111111111111111111111111111111111111111'
export const head2 = '2222222222222222222222222222222222222222'
export const head3 = '3333333333333333333333333333333333333333'

export const check = (name: string, conclusion: 'SUCCESS' | 'FAILURE' | null, patch: Record<string, unknown> = {}): RawCheckContext => ({ __typename: 'CheckRun', name, status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED', conclusion, detailsUrl: null, startedAt: null, completedAt: null, checkSuite: null, ...patch } as unknown as RawCheckContext)

export const withChecks = (pr: RawOpenPr, contexts: RawCheckContext[]): RawOpenPr => {
  const node = structuredClone(pr.headCommit.nodes[0]!)
  node.commit.statusCheckRollup!.contexts.nodes = contexts
  return { ...pr, headCommit: { ...pr.headCommit, nodes: [node] } }
}

// an open PR of the viewer's with nothing to act on, changed by patch
export const quietPr = async (number: number, patch: Partial<RawOpenPr> = {}): Promise<RawOpenPr> => {
  const nodes = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  const pr = structuredClone(nodes.find((node) => node.number === 104)!)
  return { ...withChecks(pr, [check('unit', 'SUCCESS')]), number, title: `Invented change ${number}`, headRefOid: head1, headRefName: `feature/invented-${number}`, ...patch }
}

export const changeRequest = (id: number, on: string, login = 'alex-mendez'): RawReview => ({ databaseId: id, author: { __typename: 'User', login }, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-20T10:00:00Z', commit: { oid: on } } as unknown as RawReview)

export const report = (reviewed: string, priorities: string[], patch: Partial<SelfReport> = {}): SelfReport => ({
  hash: `report-${reviewed.slice(0, 4)}-${priorities.join('')}`, reviewed, findings: priorities.map((priority, index) => ({ priority, summary: `Invented finding ${index + 1}`, files: ['src/a.ts'] })), body: '# Invented report\n', ...patch,
})

export const routerWorld = async (t: { after: (run: () => Promise<void>) => void }, { router: conf = { enabled: true }, onByDefault = false }: { router?: Config['router'] | null, onByDefault?: boolean } = {}) => {
  const temp = await tempDir()
  const time = fakeTime()
  const work = openWorkStore({ stateDir: temp.dir })
  const store = openRouterStore({ db: work.db, clock: time.clock })
  const deliveries = openDeliveryStore({ db: work.db, clock: time.clock })
  const config: { current: Config } = { current: { ...defaultConfig(), repo, viewer, ...(conf === null ? {} : { router: conf }) } }
  const prs = new Map<number, { pr: RawOpenPr, readAt: string }>()
  const runs: Run[] = []
  const reports = new Map<number, SelfReport>()
  const asked: Omit<NewDelivery, 'viewer'>[] = []
  const newPrs: Record<string, unknown>[] = []
  const answered: { run: number, answer: DeliveredAnswer, head: string }[] = []
  const ready: number[] = []
  const refreshed: number[] = []
  const watching: { run: Run, timeoutMs: number, giveUp: (why: string) => void }[] = []
  const logs: string[] = []
  const world = { busySession: false, queues: false, refuse: null as Error | null, readyRefusal: null as Error | null, retried: (_run: Run): 'deciding' | Delivery | null => null }
  const iso = (): string => new Date(time.clock.now()).toISOString()

  const run = (number: number, patch: Partial<Run> = {}): Run => {
    const made = {
      id: runs.length + 1, repo, number, command: 'fix-pr', args: [String(number)], label: 'Fix session', runner: 'claude', cwd: '~/dev/orbit', dir: '~/x', sessionId: `session-${runs.length + 1}`, pid: 1, status: 'running', result: null, note: null,
      startedAt: iso(), finishedAt: null, extraInstructions: null, ...patch,
    } as unknown as Run
    runs.push(made)
    return made
  }
  const put = (pr: RawOpenPr): void => {
    prs.set(pr.number, { pr, readAt: iso() })
  }
  const routers: Router[] = []
  const make = (): Router => {
    const router = createRouter({
      store, deliveries, config: () => config.current, onByDefault, clock: time.clock,
      prs: () => ({ defaultBranch: 'main', open: [...prs.values()] }),
      runsFor: (_repo, number) => runs.filter((entry) => entry.number === number),
      run: (id) => runs.find((entry) => entry.id === id) ?? null,
      retried: (target) => world.retried(target),
      report: (_repo, number) => reports.get(number) ?? null,
      busy: (_repo, number) => runs.some((entry) => entry.number === number && entry.status === 'running') || deliveries.waitingFor(repo, number) !== null,
      deliver: async (input): Promise<Delivered> => {
        if (world.refuse !== null) throw world.refuse
        asked.push(input)
        const row = deliveries.create({ ...input, viewer })
        if (world.busySession) {
          deliveries.wait(row.id, { sessionKey: 'claude:owner', why: 'it wrote to its file in the last 2 minutes', passed: [] })
          return { waiting: { id: row.id, label: row.label, since: iso(), sessionKey: 'claude:owner', text: `${row.label} waits for claude:owner.` } }
        }
        return { run: begin(row.id), context: { mode: 'resume', text: 'Resumed the session of run 1.' } }
      },
      answer: async (asking, answer, head) => {
        if (world.refuse !== null) throw world.refuse
        answered.push({ run: asking.id, answer, head })
        return run(asking.number, { command: asking.command, args: asking.args, label: asking.label, status: world.queues ? 'queued' : 'running', sessionStart: { mode: 'resumed', fromRun: asking.id, fromSession: asking.sessionId!, runner: 'claude', model: 'opus', baseCostUsd: null } })
      },
      startNewPr: async (input) => {
        newPrs.push(input)
        return run(input.number, { label: 'Resolve P3s', args: [String(input.number), `--new-pr=${input.branch}`] })
      },
      markReady: async (_repo, number) => {
        if (world.readyRefusal !== null) throw world.readyRefusal
        ready.push(number)
      },
      refresh: async (_repo, number) => {
        refreshed.push(number)
        const entry = prs.get(number)
        if (entry !== undefined) entry.readAt = iso()
        return true
      },
      watch: async (watched, options) => {
        watching.push({ run: watched, ...options })
      },
      changed: () => {},
      log: (line) => logs.push(line),
    })
    routers.push(router)
    return router
  }
  // the run a delivery becomes, as the launcher's gate records it
  const begin = (deliveryId: number): Run => {
    const row = deliveries.get(deliveryId)!
    const { request } = row
    const made = run(row.number, { command: row.command, args: row.args, label: row.label, ...(request?.extraInstructions === undefined ? {} : { extraInstructions: request.extraInstructions }) })
    deliveries.start(deliveryId, { runId: made.id, runner: 'claude', mode: 'resume', sessionKey: 'claude:owner', parentKey: null, forkKey: null, handoffId: null, cwd: null, cwdWhy: null, passed: [], words: 'Resumed the session of run 1.', baseCostUsd: null })
    return made
  }
  const router = make()
  // a run's end, with what it pushed when it pushed
  const end = async (target: Run, patch: Partial<Run>, using: Router = router): Promise<void> => {
    time.advance(60_000)
    Object.assign(target, { finishedAt: iso() }, patch)
    await using.runSettled(target)
    await using.idle()
  }
  const pushed = (target: Run, from: string, to: string, patch: Record<string, unknown> = {}): RunResultJson => {
    const push = { branch: 'feature/invented', head: to }
    return (target.command === 'update-pr' ? updateResult({ head: { sha: from }, pushed: { ...push, forced: true } }) : fixResult({ head: { sha: from }, pushed: { ...push, commits: [] }, source: target.args.includes('--source=local') ? 'local' : 'remote', ...patch })) as unknown as RunResultJson
  }
  t.after(async () => {
    for (const entry of routers) await entry.close()
    work.close()
    await temp.cleanup()
  })
  const pass = async (using: Router = router): Promise<void> => {
    time.advance(60_000)
    for (const entry of prs.values()) entry.readAt = iso()
    await using.check()
    await using.idle()
  }
  const lines = (number: number) => store.entries(repo, 14).reverse().filter((entry) => entry.number === number).map((entry) => [entry.kind, entry.decision, entry.reason, entry.mode, entry.runId])
  const states = (number: number) => store.ofPr(repo, number).map((entry) => [entry.kind, entry.state, entry.reason])
  return { router, make, store, deliveries, config, prs, put, runs, run, begin, reports, asked, newPrs, answered, ready, refreshed, watching, logs, world, time, pass, end, pushed, lines, states, commands: () => asked.map(({ request }) => [request.command, ...request.args].join(' ')) }
}
