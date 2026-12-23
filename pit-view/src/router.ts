// src/router.ts
// the fix router (section 15 of DESIGN.md): at the end of each refresh cycle and after each run settles it looks at the viewer's own open PRs, keeps a record of each thing that needs work, and sends each one, by its kind's policy, to the session that knows the PR. It replaces the script that watched for self-reviews. Every pass reads what is on record and moves it on from there, so a pass can be repeated or cut short, and a restart takes up where it stopped
import type { Run } from './cache.ts'
import { extraInstructionsProblem, normalizeExtraInstructions, routedKinds } from './config.ts'
import type { Config, Clock, RoutedKind, RouterPolicy } from './config.ts'
import { workCommands } from './context.ts'
import type { Delivered } from './context.ts'
import { sessionKeyOf } from './providers.ts'
import type { DeliveredAnswer, Delivery, NewDelivery } from './deliverystore.ts'
import { isApprovedForMerge, isPrimaryBase } from './derive.ts'
import type { RawOpenPr } from './github.ts'
import { doneText, LaunchError, offersFix, updateRequest } from './launcher.ts'
import type { StartRequest } from './launcher.ts'
import { p3Branch } from './p3.ts'
import { detectAttention, pushedSince, readsHead, readyBySelfReview, selfFindingsOf } from './routerdetect.ts'
import type { Detection, SelfReport } from './routerdetect.ts'
import type { Attention, AttentionChanges, AttentionKind, AttentionReason, NewRouterLogEntry, RouterSkip, RouterStore } from './routerstore.ts'

export type RouterSettings = { enabled: boolean, policies: Record<RoutedKind, RouterPolicy>, markReady: boolean, maxRounds: number, maxRunning: number, timeoutMinutes: number }

export const routerDefaults = { policy: 'auto', markReady: true, maxRounds: 5, maxRunning: 2, timeoutMinutes: 30 } as const

// how often a failed gh pr ready is tried on one head
const readyTryLimit = 3
// a fix whose runs fail this often on one head needs the owner
const failureLimit = 2

// the settings in effect; onByDefault is whether the router runs in an instance whose config does not say
export const routerSettingsOf = (config: Pick<Config, 'router'>, onByDefault: boolean): RouterSettings => {
  const router = config.router ?? {}
  return {
    enabled: router.enabled ?? onByDefault,
    policies: Object.fromEntries(routedKinds.map((kind) => [kind, router.policies?.[kind] ?? routerDefaults.policy])) as Record<RoutedKind, RouterPolicy>,
    markReady: router.markReady ?? routerDefaults.markReady,
    maxRounds: router.maxRounds ?? routerDefaults.maxRounds,
    maxRunning: router.maxRunning ?? routerDefaults.maxRunning,
    timeoutMinutes: router.timeoutMinutes ?? routerDefaults.timeoutMinutes,
  }
}

export type RouterPr = { pr: RawOpenPr, readAt: string }

export type RouterDeps = {
  store: RouterStore
  deliveries: { get: (id: number) => Delivery | null, ofRun: (runId: number) => Delivery | null, list: (repo: string, number: number) => Delivery[] }
  config: () => Config
  onByDefault: boolean
  clock: Clock
  // the open PRs of the repository in effect as they were last read, or null while none have been
  prs: () => { defaultBranch: string | null, open: readonly RouterPr[] } | null
  runsFor: (repo: string, number: number) => readonly Run[]
  run: (id: number) => Run | null
  // what became of a run its provider stopped (src/providerretry.ts): not decided yet, the delivery that took its work to the other provider, or null when it stays failed
  retried: (run: Run) => 'deciding' | Delivery | null
  // the PR's latest stored self-review
  report: (repo: string, number: number) => SelfReport | null
  // whether anything runs, starts, or waits on the PR
  busy: (repo: string, number: number) => boolean
  deliver: (input: Omit<NewDelivery, 'viewer'>) => Promise<Delivered>
  // the owner's P3 findings resolved in a new PR (section 8 of DESIGN.md, Resolve P3s)
  // the owner's answer to a run the context rule does not deliver to (src/answers.ts), started by the launcher in the session that asked, or in a new one that is told it
  answer: (run: Run, answer: DeliveredAnswer, head: string) => Promise<Run>
  startNewPr: (input: { repo: string, number: number, head: string, base: string, branch: string, requests: string }) => Promise<Run>
  markReady: (repo: string, number: number) => Promise<void>
  // reads the PR from GitHub again; false when it could not be read
  refresh: (repo: string, number: number) => Promise<boolean>
  // watches a routed run to its end on the conductor
  watch: (run: Run, options: { timeoutMs: number, giveUp: (why: string) => void }) => Promise<void>
  // the router's view may have changed
  changed: () => void
  log: (line: string) => void
}

export class RouterError extends Error {
  status: number
  constructor (status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type RouterItem = {
  id: number
  number: number
  title: string
  kind: AttentionKind
  state: Attention['state']
  reason: AttentionReason | null
  seen: string | null
  note: string | null
  question: string | null
  head: string
  round: number | null
  runId: number | null
  // the delivery waits for a busy session
  waiting: boolean
  // GitHub shows the PR approved and this record's run would push to it, which dismisses that approval where the repository is set to
  approved: boolean
  canStart: boolean
  canReply: boolean
  // set on an approved PR whose self-review has only P3 findings: Start resolves them in a new PR
  newPr: { branch: string, base: string, findings: string[], omitted: number } | null
  updatedAt: string
}

export type RouterView = RouterSettings & {
  // how many fixes the router has going, and how many PRs need the owner
  running: number
  needsYou: number
  items: RouterItem[]
}

export type Router = {
  // the end of a refresh cycle, a saved config: look again. A call while a pass runs asks for one more after it
  check: () => Promise<void>
  // a run ended: its PR is read again when the run may have changed it, and then everything is looked at
  runSettled: (run: Run) => Promise<void>
  // a run is under way: a delivery that waited is named by the run it became
  runStarted: (run: Run) => void
  // the owner's Start on a record: its fix now, whatever the switch, its policy, and the cap say
  start: (id: number) => Promise<Attention>
  // the owner's answer, delivered to the session that asked
  reply: (id: number, text: string) => Promise<Attention>
  // the owner's Dismiss: left alone until it is seen anew
  dismiss: (id: number) => Promise<Attention>
  view: () => RouterView
  // takes up the fixes a stopped server left running; called once, after the runs are recovered
  recover: () => Promise<void>
  // resolves once nothing asked of it is left to do
  idle: () => Promise<void>
  close: () => Promise<void>
}

// the commands that work on a PR's branch, whose starts the context rule delivers and the router watches; every other one is a review of some kind or a relevancy check, which the launcher runs as it does one started by hand
const worksOnPr = (run: Pick<Run, 'command'> | null): boolean => run !== null && workCommands.includes(run.command)

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
const short = (sha: string): string => sha.slice(0, 7).toLowerCase()
const live: readonly Attention['state'][] = ['open', 'routed', 'needsYou', 'skipped']
// reasons a pass decides afresh each time, since a setting, a count, or a review may have changed
const reconsidered: readonly (AttentionReason | null)[] = ['ask', 'cap', 'off', 'approvedP3', 'notPrimary']

const fixArgs = (kind: RoutedKind, repo: string, number: number, head: string): StartRequest & { number: number } => {
  if (kind === 'conflict') return { ...updateRequest(repo, number, head, 'resolveConflicts'), number }
  if (kind === 'ci') return { repo, number, command: 'fix-ci', args: [String(number)], label: 'Fix CI' }
  return { repo, number, command: 'fix-pr', args: [String(number), `--source=${kind === 'selfReview' ? 'local' : 'remote'}`], label: 'Fix session' }
}

// a done run that pushed nothing because it could not is a fix that failed
const unfinishedPush: Readonly<Record<string, string>> = { checksFailed: 'its checks failed, so it pushed nothing', checksNotRun: 'its checks could not run, so it pushed nothing', pushFailed: 'its push failed' }

type Ending = { end: 'fixed' | 'failed' | 'asked' | 'stopped', note: string }

// how a routed run ended, for its record
export const endingOf = (run: Run): Ending => {
  if (run.status === 'needsInput') return { end: 'asked', note: 'its session asked a question' }
  if (run.status === 'stopped') return { end: 'stopped', note: 'you stopped it' }
  if (run.status !== 'done') return { end: 'failed', note: run.note ?? `run ${run.id} ended ${run.status}` }
  const { result } = run
  if (result?.schema === 'pit-crew/fix-result@1' || result?.schema === 'pit-crew/fix-ci-result@1' || result?.schema === 'pit-crew/update-result@1') {
    const why = result.pushed === null ? unfinishedPush[result.notPushedReason ?? ''] : undefined
    if (why !== undefined) return { end: 'failed', note: why }
  }
  return { end: 'fixed', note: doneText(run, false) }
}

export const createRouter = (deps: RouterDeps): Router => {
  const { store, clock, log } = deps
  const now = (): string => new Date(clock.now()).toISOString()
  let closed = false
  let tail: Promise<unknown> = Promise.resolve()
  let queued: Promise<void> | null = null
  const watched = new Set<number>()
  const following = new Set<Promise<unknown>>()

  // the open PRs' titles as last read, for the log's lines
  let titles = new Map<number, string>()

  // one thing at a time: a pass, a Start, a reply, each in its turn, and the pages see what it left
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const done = tail.then(work).finally(() => deps.changed())
    tail = done.catch(() => {})
    return done
  }

  const settings = (): RouterSettings => routerSettingsOf(deps.config(), deps.onByDefault)
  const keyOf = (record: Attention): Pick<NewRouterLogEntry, 'repo' | 'number' | 'kind' | 'head'> => ({ repo: record.repo, number: record.number, kind: record.kind, head: short(record.head) })
  const say = (record: Attention, entry: Omit<NewRouterLogEntry, 'repo' | 'number' | 'kind' | 'head'>): void => {
    store.log({ ...keyOf(record), title: titles.get(record.number) ?? null, ...entry })
    if (entry.decision !== 'skipped' && entry.decision !== 'detected') log(`router: PR #${record.number}: ${record.kind}: ${entry.decision}${entry.runId == null ? '' : ` run ${entry.runId}`}${entry.note == null ? '' : `: ${entry.note}`}`)
  }
  const change = (record: Attention, changes: AttentionChanges): Attention => store.update(record.id, changes)

  // ---- settle

  const follow = (record: Attention, run: Run): void => {
    // a review keeps its own time limits, a review in tandem's conductor's among them
    if (watched.has(run.id) || run.status !== 'running' || closed || !worksOnPr(run)) return
    watched.add(run.id)
    const job = deps.watch(run, { timeoutMs: settings().timeoutMinutes * 60_000, giveUp: (why) => void store.update(record.id, { stopWhy: why }) })
      .catch((error: unknown) => log(`router: run ${run.id}: cannot watch it: ${messageOf(error)}`))
      .finally(() => {
        watched.delete(run.id)
        following.delete(job)
      })
    following.add(job)
  }

  // the record's run exists: it is named with the context it started in, and the round is counted when the router started it by itself
  const begun = (record: Attention, run: Run): Attention => {
    const delivery = deps.deliveries.ofRun(run.id)
    const automatic = record.round !== null
    // a run the launcher continued or started by itself says so on its own row
    const { sessionStart } = run
    const mode = delivery?.mode ?? (sessionStart?.mode === 'resumed' ? 'resume' : 'fresh')
    const words = delivery?.words ?? (sessionStart == null ? null : sessionStart.mode === 'resumed' ? `Resumed the session of run ${sessionStart.fromRun}.` : `Started in a new session: ${sessionStart.reason}.`)
    if (automatic) store.setRounds(record.repo, record.number, { rounds: record.round! })
    const next = change(record, { runId: run.id, mode, sessionKey: sessionKeyOf(run) ?? delivery?.sessionKey ?? null, note: words })
    say(next, { decision: automatic ? 'routed' : 'started', reason: null, mode, runId: run.id, round: next.round, note: words })
    follow(next, run)
    return next
  }

  const settle = (record: Attention): Attention => {
    if (record.runId === null) {
      // its delivery waits for a session, or a server that stopped between the two writes left it unnamed
      const delivery = record.deliveryId === null
        ? deps.deliveries.list(record.repo, record.number).find((row) => record.routedAt !== null && row.createdAt >= record.routedAt) ?? null
        : deps.deliveries.get(record.deliveryId)
      if (delivery !== null && (delivery.state === 'waiting' || delivery.state === 'starting')) return record.deliveryId === null ? change(record, { deliveryId: delivery.id }) : record
      const run = delivery?.runId == null ? null : deps.run(delivery.runId)
      if (run !== null) return settle(begun(record, run))
      // an answer to a review is no delivery: the run it became, when the server stopped before that was written
      const became = record.question === null || delivery !== null ? null : deps.runsFor(record.repo, record.number).find((entry) => entry.sessionStart?.fromRun === record.askedRunId && record.routedAt !== null && entry.startedAt >= record.routedAt) ?? null
      if (became !== null) return settle(begun(record, became))
      const why = delivery?.note ?? 'it never started'
      const stopped = why === 'you stopped the wait'
      const next = change(record, record.question !== null
        ? { state: 'needsYou', reason: 'question', note: `your answer was not delivered: ${why}`, deliveryId: null, runId: record.askedRunId }
        : stopped ? { state: 'skipped', reason: 'stopped', note: why, deliveryId: null } : { state: 'open', reason: null, note: why, deliveryId: null })
      say(next, { decision: 'skipped', reason: stopped ? 'stopped' : 'waitEnded' satisfies RouterSkip, note: why })
      return next
    }
    const run = deps.run(record.runId)
    if (run !== null && (run.status === 'running' || run.status === 'queued')) {
      follow(record, run)
      return record
    }
    const retry = run === null ? null : deps.retried(run)
    if (retry === 'deciding') return record
    // its provider stopped it and the other took the work over, in the same round: that run is this record's from here, and the one that stopped is no failure of the fix
    if (retry !== null) return settle(change(record, { deliveryId: retry.id, runId: null, stopWhy: null }))
    const ending: Ending = run === null ? { end: 'failed', note: 'its run is no longer on record' } : endingOf(run)
    const base = { mode: record.mode, runId: record.runId, round: record.round }
    if (ending.end === 'asked') {
      const next = change(record, { state: 'needsYou', reason: 'question', question: questionOf(run!), askedRunId: run!.id, note: ending.note })
      say(next, { ...base, decision: 'needsYou', reason: 'question', note: next.question })
      return next
    }
    if (ending.end !== 'fixed' && record.question !== null) {
      // the run an answer started did not carry it out, so the question stands for the run that asked, and can be answered again
      const stopped = ending.end === 'stopped' && record.stopWhy === null
      const why = record.stopWhy ?? ending.note
      say(record, { ...base, decision: stopped ? 'stopped' : 'failed', note: why })
      const next = change(record, { state: 'needsYou', reason: 'question', note: `${stopped ? 'you stopped the run your answer started' : `the run your answer started failed: ${why}`}; answer again to go on`, runId: record.askedRunId, deliveryId: null, stopWhy: null })
      say(next, { decision: 'needsYou', reason: 'question', runId: next.runId, note: next.note })
      return next
    }
    if (ending.end === 'stopped' && record.stopWhy === null) {
      const next = change(record, { state: 'skipped', reason: 'stopped', question: null, note: ending.note })
      say(next, { ...base, decision: 'stopped', note: ending.note })
      return next
    }
    if (ending.end === 'fixed') {
      const next = change(record, { state: 'fixed', reason: null, question: null, note: ending.note, failures: 0 })
      say(next, { ...base, decision: 'fixed', note: ending.note })
      return next
    }
    const note = record.stopWhy ?? ending.note
    const failures = record.failures + 1
    say(record, { ...base, decision: 'failed', note })
    // one the owner started is theirs to start again
    if (failures < failureLimit && record.round !== null) return change(record, { state: 'open', reason: null, note, failures, stopWhy: null })
    const next = change(record, { state: 'needsYou', reason: 'failed', question: null, note, failures, stopWhy: null })
    say(next, { ...base, decision: 'needsYou', reason: 'failed', note })
    return next
  }

  // ---- detect

  const gone = (record: Attention, note: string): void => {
    say(change(record, { state: 'gone', reason: null, note }), { decision: 'gone', note })
  }

  // the runs whose question still stands: the PR's work is one line and each other command its own, since a review is no answer to a fix's question, nor a fix to a review's, and a question stands until a newer run of its line ends well or asks its own. One that is still going, failed, or was stopped has settled nothing
  const askingRuns = (runs: readonly Run[]): Run[] => {
    const newest = new Map<string, Run>()
    for (const run of runs) {
      if (!['fixed', 'asked'].includes(endingOf(run).end)) continue
      const line = worksOnPr(run) ? 'work' : run.command
      if ((newest.get(line)?.id ?? 0) < run.id) newest.set(line, run)
    }
    return [...newest.values()].filter((run) => run.status === 'needsInput').sort((x, y) => x.id - y.id)
  }

  // the commit a run left the PR's branch at, or read it at; null when its result does not say
  const leftAt = ({ result }: Run): string | null => {
    if (result === null) return null
    if ('pushed' in result && result.pushed !== null && !('newPr' in result && result.newPr != null)) return (result.pushed as { head: string }).head
    if ('head' in result) return result.head?.sha ?? null
    return 'reviewed' in result ? result.reviewed?.sha ?? null : null
  }

  const watchQuestions = (repo: string, pr: RawOpenPr, records: readonly Attention[]): void => {
    // a question counts while the PR still stands where its run left it
    const askers = askingRuns(deps.runsFor(repo, pr.number)).filter((run) => {
      const left = leftAt(run)
      return left === null || short(left) === short(pr.headRefOid)
    })
    for (const record of records) {
      if (record.state !== 'needsYou' || record.reason !== 'question' || askers.some((run) => run.id === record.askedRunId)) continue
      const run = record.askedRunId === null ? null : deps.run(record.askedRunId)
      if (run?.status === 'done') {
        const next = change(record, { state: 'fixed', reason: null, question: null, note: doneText(run, false) })
        say(next, { decision: 'fixed', mode: next.mode, runId: next.runId, round: next.round, note: next.note })
      } else gone(record, 'the PR has moved on since the question')
    }
    for (const asker of askers) {
      if (records.some((record) => record.askedRunId === asker.id)) continue
      const record = store.add({ repo, number: pr.number, kind: 'question', head: pr.headRefOid.toLowerCase(), sourceRef: `run-${asker.id}`, seen: `run ${asker.id} (${asker.label}) stopped to ask`, state: 'needsYou', reason: 'question', question: questionOf(asker), askedRunId: asker.id, runId: asker.id, sessionKey: sessionKeyOf(asker) })
      say(record, { decision: 'needsYou', reason: 'question', runId: asker.id, note: record.question })
    }
  }

  const note = (repo: string, pr: RawOpenPr, found: Detection, records: readonly Attention[]): void => {
    const head = pr.headRefOid.toLowerCase()
    const here = records.filter((record) => record.kind === found.kind && record.head === head)
    if (found.presence === 'unknown') return
    const matching = found.presence === 'present' ? here.find((record) => record.sourceRef === found.sourceRef) : undefined
    for (const record of here) {
      // its fix stopped to ask: the session waits for the answer whether or not what it was fixing is still there
      if (record === matching || (record.state === 'needsYou' && record.reason === 'question')) continue
      if (record.state === 'open' || record.state === 'needsYou' || record.state === 'skipped') gone(record, 'it is no longer there')
      if (record.clearedAt === null && record.state !== 'routed') store.update(record.id, { clearedAt: now() })
    }
    if (found.presence === 'absent') return
    if (matching === undefined) {
      // a review a fix has answered, or the owner has set aside, is not started again because the head moved
      const handled = found.kind === 'changesRequested' && records.some((record) => record.kind === found.kind && record.sourceRef === found.sourceRef && (record.state === 'fixed' || (record.state === 'gone' && record.reason === 'dismissed')))
      if (handled) return
      const record = store.add({ repo, number: pr.number, kind: found.kind, head, sourceRef: found.sourceRef, seen: found.seen })
      say(record, { decision: 'detected', note: found.seen })
      return
    }
    if (matching.state === 'gone' || matching.clearedAt !== null) {
      const next = change(matching, { state: 'open', reason: null, seen: found.seen, note: null, question: null, askedRunId: null, failures: 0, runId: null, deliveryId: null, clearedAt: null })
      say(next, { decision: 'detected', note: found.seen })
    } else if (matching.seen !== found.seen) change(matching, { seen: found.seen })
  }

  const detect = (repo: string, open: readonly RouterPr[], mine: readonly RouterPr[]): void => {
    for (const record of store.inStates(repo, live)) {
      if (record.state !== 'routed' && !mine.some(({ pr }) => pr.number === record.number)) gone(record, open.some(({ pr }) => pr.number === record.number) ? 'it is no longer yours' : 'the PR is no longer open')
    }
    for (const { pr } of mine) {
      const head = pr.headRefOid.toLowerCase()
      for (const record of store.ofPr(repo, pr.number)) {
        if (record.head === head || record.reason === 'question' || !live.includes(record.state) || record.state === 'routed') continue
        // the owner's Dismiss of a review holds on the next head too
        if (record.reason === 'dismissed') store.update(record.id, { state: 'gone' })
        else gone(record, `the head moved to ${short(head)}`)
      }
      watchQuestions(repo, pr, store.ofPr(repo, pr.number))
      const report = deps.report(repo, pr.number)
      for (const found of detectAttention(pr, { report, runs: deps.runsFor(repo, pr.number) })) note(repo, pr, found, store.ofPr(repo, pr.number))
    }
  }

  // ---- route

  // sends a record's fix to the session that knows the PR, or makes the start it is given. round is null for a start of the owner's
  const send = async (record: Attention, pr: RawOpenPr, round: number | null, request: NewDelivery['request'] | (() => Promise<Run>)): Promise<Attention> => {
    const before = { state: record.state, reason: record.reason, note: record.note, runId: record.runId, round: record.round }
    let current = change(record, { state: 'routed', reason: null, note: null, round, mode: null, runId: null, deliveryId: null, stopWhy: null, routedAt: now() })
    deps.changed()
    let delivered: Delivered
    try {
      delivered = typeof request === 'function' ? { run: await request(), context: null } : await deps.deliver({ request, headSha: pr.headRefOid, base: pr.baseRefName, actor: round === null ? 'page' : 'router', fresh: false })
    } catch (error) {
      change(current, before)
      throw error
    }
    if ('waiting' in delivered) {
      const { waiting } = delivered
      current = change(current, { deliveryId: waiting.id, sessionKey: waiting.sessionKey, note: waiting.text })
      say(current, { decision: 'waiting', round, note: waiting.text })
      return current
    }
    return settle(begun(current, delivered.run))
  }

  // why a record's fix may not start by itself now: a reason kept on the record, or one that only this pass has
  const heldBack = (record: Attention, { pr, readAt }: RouterPr, defaultBranch: string | null, conf: RouterSettings): { keep: 'needsYou' | 'skipped', reason: AttentionReason, note: string } | { skip: RouterSkip, note: string | null } | null => {
    const kind = record.kind as RoutedKind
    const { repo, number } = record
    if (!conf.enabled) return { skip: 'switchOff', note: null }
    if (conf.policies[kind] === 'off') return { keep: 'skipped', reason: 'off', note: 'its policy is off' }
    if (kind === 'conflict' && !isPrimaryBase(pr.baseRefName, defaultBranch)) return { keep: 'skipped', reason: 'notPrimary', note: `it targets ${pr.baseRefName}, and an update follows the primary branch alone` }
    if (kind === 'selfReview' && newPrOf(record, pr, defaultBranch) !== null) return { keep: 'skipped', reason: 'approvedP3', note: 'the PR is approved and its self-review has only P3 findings, so nothing is pushed to it' }
    if (conf.policies[kind] === 'ask') return { keep: 'needsYou', reason: 'ask', note: 'it waits for your Start' }
    const { rounds } = store.rounds(repo, number)
    const capped = rounds >= conf.maxRounds ? { keep: 'needsYou', reason: 'cap', note: `the PR has had ${rounds} automatic ${rounds === 1 ? 'round' : 'rounds'}, the most it may have` } as const : null
    if (capped !== null && record.reason === 'cap') return capped
    if (pushedSince(pr.headRefOid, readAt, deps.runsFor(repo, number))) return { skip: 'stale', note: 'a run has pushed since the PR was last read' }
    if (deps.busy(repo, number) || store.ofPr(repo, number).some((other) => other.state === 'routed')) return { skip: 'inFlight', note: null }
    // another fix would leave the question behind, so the PR waits for the answer
    if (store.ofPr(repo, number).some((other) => other.state === 'needsYou' && other.reason === 'question')) return { skip: 'question', note: 'a session on this PR waits for your answer' }
    if (capped !== null) return capped
    if (running() >= conf.maxRunning) return { skip: 'atCapacity', note: `${conf.maxRunning} ${conf.maxRunning === 1 ? 'fix is' : 'fixes are'} already running` }
    return null
  }
  // a review that has been given its answer is no fix, and counts under its own cap
  const running = (): number => store.inStates(null, ['routed']).filter((record) => record.runId !== null && worksOnPr(deps.run(record.runId))).length

  // the new PR an approved PR's P3 findings may be resolved in, or null when that is not where the record stands
  const newPrOf = (record: Attention, pr: RawOpenPr, defaultBranch: string | null): RouterItem['newPr'] => {
    if (record.kind !== 'selfReview' || !isApprovedForMerge(pr, isPrimaryBase(pr.baseRefName, defaultBranch))) return null
    const report = deps.report(record.repo, record.number)
    const found = report === null || report.hash !== record.sourceRef || !readsHead(report, pr.headRefOid) ? null : selfFindingsOf(report)
    if (found === null || !found.onlyP3) return null
    return { branch: p3Branch(pr.headRefName), base: defaultBranch !== null && defaultBranch !== '' ? defaultBranch : pr.baseRefName, findings: found.p3s.map((title) => title.replace(/\s+/g, ' ').trim()), omitted: found.omitted }
  }

  const route = async (entry: RouterPr, defaultBranch: string | null, conf: RouterSettings): Promise<void> => {
    const { pr } = entry
    const { repo } = deps.config()
    for (const kind of routedKinds) {
      for (const record of store.ofPr(repo, pr.number)) {
        if (record.kind !== kind || record.head !== pr.headRefOid.toLowerCase()) continue
        if (record.state !== 'open' && !((record.state === 'needsYou' || record.state === 'skipped') && reconsidered.includes(record.reason))) continue
        if (closed) return
        const held = heldBack(record, entry, defaultBranch, conf)
        if (held !== null && 'keep' in held) {
          if (record.state === held.keep && record.reason === held.reason) continue
          const next = change(record, { state: held.keep, reason: held.reason, note: held.note })
          say(next, { decision: held.keep, reason: held.reason, note: held.note })
          continue
        }
        if (held !== null) {
          // what was kept back by a setting that has since changed is open again, while the switch leaves things as they are
          if (record.state !== 'open' && held.skip !== 'switchOff') change(record, { state: 'open', reason: null, note: null })
          say(record, { decision: 'skipped', reason: held.skip, note: held.note })
          continue
        }
        try {
          await send(record, pr, store.rounds(repo, pr.number).rounds + 1, fixArgs(kind, repo, pr.number, pr.headRefOid))
        } catch (error) {
          // the launcher refused: nothing started, and the next pass asks again
          const next = change(record, { state: 'open', reason: null, note: messageOf(error) })
          say(next, { decision: 'skipped', reason: 'refused' satisfies RouterSkip, note: messageOf(error) })
        }
      }
    }
  }

  const markReady = async ({ pr, readAt }: RouterPr): Promise<void> => {
    const { repo } = deps.config()
    const head = pr.headRefOid.toLowerCase()
    const { readyHead, readyTries } = store.rounds(repo, pr.number)
    const tries = readyHead === head ? readyTries : 0
    if (tries >= readyTryLimit || !readyBySelfReview(pr, deps.report(repo, pr.number)) || deps.busy(repo, pr.number) || pushedSince(pr.headRefOid, readAt, deps.runsFor(repo, pr.number))) return
    const entry = { repo, number: pr.number, title: pr.title, kind: 'markReady' as const, head: short(head) }
    // counted before it is asked, so a draft the owner makes of it again on this head stays one
    store.setRounds(repo, pr.number, { readyHead: head, readyTries: readyTryLimit })
    try {
      await deps.markReady(repo, pr.number)
      store.log({ ...entry, decision: 'markedReady', note: 'its self-review of this head recommends approve' })
      log(`router: PR #${pr.number}: marked ready for review`)
    } catch (error) {
      // a GitHub that did not answer, or another action on the PR, is no refusal
      const passing = ['identityUnknown', 'busy'].includes(String((error as { code?: unknown }).code))
      store.setRounds(repo, pr.number, { readyHead: head, readyTries: tries + (passing ? 0 : 1) })
      store.log({ ...entry, decision: 'failed', note: messageOf(error) })
      log(`router: PR #${pr.number}: could not be marked ready: ${messageOf(error)}`)
    }
  }

  // ---- one pass

  const mineOf = (open: readonly RouterPr[], config: Config): RouterPr[] => open.filter(({ pr }) => offersFix(pr, config))

  const pass = async (): Promise<void> => {
    if (closed) return
    for (const record of store.inStates(null, ['routed'])) settle(record)
    const config = deps.config()
    const seen = deps.prs()
    if (config.viewer === '' || seen === null) return
    titles = new Map(seen.open.map(({ pr }) => [pr.number, pr.title]))
    const mine = mineOf(seen.open, config)
    detect(config.repo, seen.open, mine)
    for (const { pr: { number } } of mine) {
      // each start takes a while, so the switch, the repository, and the PR are read again before the next
      const [latest, conf] = [deps.prs(), settings()]
      const entry = latest?.open.find(({ pr }) => pr.number === number)
      if (closed || latest === null || entry === undefined || deps.config().repo !== config.repo) return
      if (conf.enabled && conf.markReady) await markReady(entry)
      await route(entry, latest.defaultBranch, conf)
    }
  }

  const check = (): Promise<void> => {
    if (closed) return Promise.resolve()
    queued ??= inTurn(async () => {
      queued = null
      await pass().catch((error: unknown) => log(`router: ${messageOf(error)}`))
    })
    return queued
  }

  // ---- the owner's own

  const standing = (id: number): { record: Attention, entry: RouterPr, defaultBranch: string | null } => {
    const record = store.get(id)
    if (record === null) throw new RouterError(404, 'there is no such record')
    const config = deps.config()
    if (record.repo !== config.repo) throw new RouterError(409, `the repository is now ${config.repo}, not ${record.repo}; nothing was started`)
    const seen = deps.prs()
    const entry = seen === null ? undefined : mineOf(seen.open, config).find(({ pr }) => pr.number === record.number)
    if (seen === null || entry === undefined) throw new RouterError(409, `#${record.number} is not an open PR of yours that Pit View has read; nothing was started`)
    return { record, entry, defaultBranch: seen.defaultBranch }
  }

  const refusal = (error: unknown): unknown => error instanceof LaunchError ? new RouterError(error.code === 'busy' ? 409 : 422, error.message) : error

  const start: Router['start'] = (id) => inTurn(async () => {
    const { record, entry: { pr }, defaultBranch } = standing(id)
    if (record.kind === 'question' || record.reason === 'question') throw new RouterError(409, 'its session asked a question; send the answer instead')
    if (!['open', 'needsYou', 'skipped'].includes(record.state)) throw new RouterError(409, `nothing waits to be started there (${record.state})`)
    if (record.head !== pr.headRefOid.toLowerCase()) throw new RouterError(409, `#${record.number} has new commits since; nothing was started`)
    const offer = newPrOf(record, pr, defaultBranch)
    if (record.kind === 'conflict' && !isPrimaryBase(pr.baseRefName, defaultBranch)) throw new RouterError(422, `#${record.number} targets ${pr.baseRefName}, and an update follows the primary branch alone`)
    try {
      if (offer !== null) {
        const run = await deps.startNewPr({ repo: record.repo, number: pr.number, head: pr.headRefOid.toLowerCase(), base: offer.base, branch: offer.branch, requests: newPrRequests(pr, offer, deps.config().reportsDir) })
        return settle(begun(change(record, { state: 'routed', reason: null, round: null, runId: null, deliveryId: null, stopWhy: null, routedAt: now() }), run))
      }
      const next = await send(record, pr, null, fixArgs(record.kind, record.repo, pr.number, pr.headRefOid))
      // the owner has looked at it, so its automatic rounds are counted from here
      store.setRounds(record.repo, record.number, { rounds: 0 })
      return change(next, { failures: 0 })
    } catch (error) {
      throw refusal(error)
    }
  })

  const reply: Router['reply'] = (id, raw) => inTurn(async () => {
    const problem = extraInstructionsProblem(raw)
    const words = normalizeExtraInstructions(raw)
    if (problem !== null) throw new RouterError(400, `the answer ${problem}`)
    if (words === '') throw new RouterError(400, 'the answer is empty')
    const { record, entry: { pr } } = standing(id)
    const asked = record.askedRunId === null ? null : deps.run(record.askedRunId)
    if (record.state !== 'needsYou' || record.reason !== 'question' || asked === null) throw new RouterError(409, 'no question waits for an answer there')
    const answer: DeliveredAnswer = { question: record.question ?? '', reply: words, sessionKey: sessionKeyOf(asked) }
    const { extraInstructions } = asked
    const request: NewDelivery['request'] | (() => Promise<Run>) = !worksOnPr(asked) ? () => deps.answer(asked, answer, pr.headRefOid) : {
      // the command that asked, once more, on the PR as it is now
      repo: record.repo, number: pr.number, command: asked.command, label: asked.label,
      args: asked.args.map((arg) => asked.command === 'update-pr' && arg.startsWith('--head=') ? `--head=${pr.headRefOid}` : arg),
      ...(extraInstructions === null ? {} : { extraInstructions }),
      answer,
    }
    say(record, { decision: 'replied', runId: asked.id, note: words })
    try {
      const next = await send(record, pr, null, request)
      store.setRounds(record.repo, record.number, { rounds: 0 })
      return next
    } catch (error) {
      throw refusal(error)
    }
  })

  const dismiss: Router['dismiss'] = (id) => inTurn(async () => {
    const record = store.get(id)
    if (record === null) throw new RouterError(404, 'there is no such record')
    if (!['open', 'needsYou', 'skipped'].includes(record.state)) throw new RouterError(409, `there is nothing to dismiss there (${record.state})`)
    const next = change(record, { state: 'skipped', reason: 'dismissed', note: 'you dismissed it' })
    say(next, { decision: 'skipped', reason: 'dismissed', note: next.note })
    return next
  })

  const view = (): RouterView => {
    const { repo } = deps.config()
    const seen = deps.prs()
    const items = seen === null ? [] : store.inStates(repo, live).flatMap((record): RouterItem[] => {
      const pr = seen.open.find((entry) => entry.pr.number === record.number)?.pr
      if (pr === undefined || (record.state === 'skipped' && record.reason === 'dismissed')) return []
      const asks = record.state === 'needsYou' && record.reason === 'question'
      const newPr = record.state === 'routed' ? null : newPrOf(record, pr, seen.defaultBranch)
      return [{
        id: record.id, number: record.number, title: pr.title, kind: record.kind, state: record.state, reason: record.reason, seen: record.seen, note: record.note,
        question: asks ? record.question : null, head: short(record.head), round: record.round, runId: record.runId, waiting: record.state === 'routed' && record.runId === null,
        approved: isApprovedForMerge(pr, isPrimaryBase(pr.baseRefName, seen.defaultBranch)) && (record.kind !== 'question' || record.runId === null || worksOnPr(deps.run(record.runId))),
        canStart: !asks && record.state !== 'routed' && record.reason !== 'notPrimary' && record.kind !== 'question' && record.head === pr.headRefOid.toLowerCase(),
        canReply: asks, newPr, updatedAt: record.updatedAt,
      }]
    })
    return { ...settings(), running: running(), needsYou: new Set(items.filter((item) => item.state === 'needsYou').map((item) => item.number)).size, items }
  }

  return {
    check,
    runSettled: async (run) => {
      if (closed) return
      // what the run pushed is read before anything is decided from the PR
      if (worksOnPr(run) && run.repo === deps.config().repo) await deps.refresh(run.repo, run.number).catch(() => false)
      await check()
    },
    runStarted: (run) => {
      if (!closed && worksOnPr(run) && store.ofPr(run.repo, run.number).some((record) => record.state === 'routed' && record.runId === null)) void check()
    },
    start,
    reply,
    dismiss,
    view,
    recover: () => inTurn(async () => {
      for (const record of store.inStates(null, ['routed'])) settle(record)
    }),
    idle: async () => {
      for (let seen: unknown = null; seen !== tail;) {
        seen = tail
        await tail
      }
    },
    close: async () => {
      closed = true
      await tail
    },
  }
}

// the question a run stopped on, from its result when its row holds none
const questionOf = (run: Run): string => {
  const { result } = run
  return result !== null && 'question' in result && typeof result.question === 'string' && result.question.trim() !== '' ? result.question : 'It asked no question in words; its session has the details.'
}

// what the session that opens the new PR is handed: the self-review's P3 findings, as requests
export const newPrRequests = (pr: Pick<RawOpenPr, 'number' | 'headRefOid'>, offer: NonNullable<RouterItem['newPr']>, reportsDir: string): string => [
  `The P3 findings of the PR author's self-review of #${pr.number} at ${pr.headRefOid.toLowerCase()}:`,
  '',
  ...offer.findings.map((finding, index) => `${index + 1}. ${finding}`),
  '',
  `The review's full text is ${reportsDir}/PR-${pr.number}.md while that file still reads this commit.${offer.omitted === 0 ? '' : ` It names ${offer.omitted} more P3 ${offer.omitted === 1 ? 'finding' : 'findings'} than are listed here.`}`,
].join('\n')
