// src/builds.ts
// builds of work items (section 13 of DESIGN.md, Builds): a start in Claude, Codex, Gemini (agy), or an OpenRouter model (Hermes), on the model picked in the Start panel (src/startpanel.ts), claims the item's Dispatch task, makes a worktree and a branch off the fetched primary branch, and starts pit-crew's build-item there with the task as its brief. The conductor watches the session as it watches a review in tandem's reviewers; its result links the PR and the session to the item, tells Dispatch, and hands the PR to a review, after which the fix router takes over. A question waits for the owner and starts nothing. Every dependency is an argument
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { mkdir } from 'node:fs/promises'
import { anyModel, buildActor, buildAnswerMax, buildArgs, buildCommand, buildHandoffFile, buildInvocation, branchFor, answerWords, chooseBuildModel, doneNote, endedNote, instructionsText, parseBuildResult, provenBy, questionNote, startNote } from './build.ts'
import type { BuildAnswer, BuildEarlier, BuildModel, BuildPlace, BuildResult } from './build.ts'
import { taskBrief } from './buildbrief.ts'
import { buildFact, buildView, openBuildStore } from './buildstore.ts'
import type { Build, BuildFact, BuildStatus, BuildView, OutboxItem, Unanswered } from './buildstore.ts'
import type { BuildReview } from './buildreview.ts'
import { runStep } from './conductor.ts'
import type { AttemptRecord, Child, ChildExit } from './conductor.ts'
import { expandHome, tildePath } from './config.ts'
import type { Clock, Config, RunRunner } from './config.ts'
import type { Decider, PointQuestion } from './decisions.ts'
import { DispatchError } from './dispatch.ts'
import type { DispatchClient, TaskDetail } from './dispatch.ts'
import type { Runner } from './github.ts'
import { documentHead, readPlainFile, sha256Of } from './handoffs.ts'
import type { HandoffStore } from './handoffs.ts'
import { shownEvent, withoutKeys } from './keyclear.ts'
import { keyTailMargin } from './keyfiles.ts'
import type { BuildKeys } from './keyfiles.ts'
import { childEnv, descendantGroups, emptyStream, extraInstructionsFile, foldStream, gitConfigEnv, remoteNamesRepo } from './launcher.ts'
import type { Kill, LauncherFs, LaunchSpec, Procs, Spawn, SpawnedProcess, StreamState } from './launcher.ts'
import type { Timers } from './poller.ts'
import { providerFailureKinds } from './providerfailure.ts'
import { buildLabels, buildRunners, otherProvider, providers, sessionKeyOf } from './providers.ts'
import type { BuildProblems } from './providers.ts'
import { fixStallMs, fixWakeMs, runActivity, stallAnswer } from './routerjob.ts'
import { day } from './time.ts'
import type { Work } from './work.ts'

const minuteMs = 60_000
// a build may take hours where a review takes minutes: the plan names no limit, so this is a Derived choice, and the stall check ends a stuck one long before it
export const buildTimeoutMs = 4 * 60 * minuteMs
export const buildPollMs = 1_000
const buildStopGraceMs = 10_000
const fetchRetryMs = 1_000
// how long a claim or a release Dispatch never answered is watched for, from Dispatch's first answer about it. A request given up on after seconds lives on only in a connection or a server that stalled, a machine asleep overnight included, so after a day it can no longer arrive
export const unansweredWatchMs = day
// how many names a taken branch is tried under
const branchTries = 50
// how much of what a session printed on stderr a failure note shows
const stderrTailLength = 600

// a refusal the routes answer with its status
export class BuildRefused extends Error {
  override name = 'BuildRefused'
  status: number
  // whether a start of any other item would be refused for the same reason: the clone, gh's login, Dispatch out of reach
  everyItem: boolean
  constructor (status: number, message: string, everyItem = false) {
    super(message)
    this.status = status
    this.everyItem = everyItem
  }
}

// a failed read or claim as the refusal the routes answer, with what that leaves undone
export const dispatchRefusal = (error: unknown, undone = '. Nothing was started'): BuildRefused => {
  if (!(error instanceof DispatchError)) return new BuildRefused(502, messageOf(error), true)
  const status = error.status === 404 ? 404 : error.kind === 'status' && error.status !== null && error.status < 500 && error.status !== 401 ? 409 : 502
  return new BuildRefused(status, `${error.message}${undone}`, status === 502)
}

// a PR as GitHub has it now
export type BuildPr = { branch: string, head: string, url: string | null }

export type BuildsDeps = {
  db: DatabaseSync
  work: Pick<Work, 'item' | 'launchLink' | 'dropLaunchLinks'>
  handoffs: Pick<HandoffStore, 'add' | 'list'>
  config: () => Config
  // a Dispatch client for the address a build's task came from
  client: (dispatchUrl: string) => DispatchClient
  git: Runner
  spawn: Spawn
  fs: Pick<LauncherFs, 'createFile' | 'readOwn' | 'readFrom' | 'realpath' | 'exists'>
  kill: Kill
  procs: Procs
  clock: Clock
  timers: Timers
  timeZone: string
  home: string
  stateDir: string
  env: Readonly<Record<string, string | undefined>>
  newSessionId: () => string
  // why each provider cannot run build-item now
  problems: () => Promise<BuildProblems>
  // the OpenRouter keys a Hermes session is started with, and taking them out of what it leaves
  keys: BuildKeys
  // the login gh is signed in as, which must be the viewer: a build pushes and opens a PR as it
  login: () => Promise<string>
  // one PR read again from GitHub; null when it could not be read
  pr: (repo: string, number: number) => Promise<BuildPr | null>
  // starts the review that follows a build finished at this time, or finds the one its PR has had since, and says whether it has started; throws when it cannot be asked for now
  review: (repo: string, number: number, since: string) => Promise<BuildReview>
  cpuTime: (pid: number) => Promise<number | null>
  decide: () => Decider | undefined
  check: (asked: PointQuestion, state: string) => Promise<string | null>
  log: (line: string) => void
  // a build has ended, or stopped with a question; what it came to is stored by then
  onEnd?: () => void
  timeoutMs?: number
  pollMs?: number
}

// what a start that is not the owner's own asks last: why the task, as Dispatch has it now, may not be started, or null. Asked once the task has been read, and again in the turn that claims it, where no other build can start meanwhile
export type StartCheck = (detail: TaskDetail) => string | null

export type Builds = {
  start: (dispatchId: number, input: unknown, actor: string, mayStart?: StartCheck) => Promise<BuildView>
  // the owner's answer to a build that stopped with a question
  answer: (buildId: number, input: unknown, actor: string) => Promise<BuildView>
  // ends a running build, or gives up on one that waits for an answer
  stop: (buildId: number, actor: string) => Promise<BuildView>
  // an item's builds, newest first
  list: (dispatchId: number) => BuildView[]
  // the newest build of an item of the settings in effect, for its stage; null with none
  fact: (dispatchId: number) => BuildFact | null
  // every session a build ran in, for the session scanners
  sessions: () => ReturnType<ReturnType<typeof openBuildStore>['sessions']>
  // how many builds are running, whichever items they are of
  running: () => number
  // tells Dispatch what it has not been told, and starts the reviews still owed
  retry: () => Promise<void>
  // the builds a stopped server left running are watched again
  recover: () => Promise<void>
  // reads what the live builds have written, now rather than at the next poll
  check: () => Promise<void>
  settled: (buildId: number) => Promise<BuildView>
  close: () => Promise<void>
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
const firstLine = (text: string): string => text.trim().split('\n')[0] ?? ''
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// a session being watched. groups are the process groups last seen under it: a command it runs may be in one of its own, which outlives it
type Live = {
  id: number
  pid: number | null
  exited: Promise<ChildExit>
  // false once the session's own process has ended
  up: () => boolean
  // a session found again after a restart: how its end is told
  gone: (() => void) | null
  groups: Set<number>
  stdin: SpawnedProcess['stdin']
  stream: StreamState
  offset: number
  carry: Buffer
  pump: Promise<void>
  // the owner's Stop
  stopping: boolean
  // what the status check said, when it ended the build
  verdict: string | null
}

type Prepared = { resume: { sessionId: string, words: string } | null, earlier: BuildEarlier | null, answer: BuildAnswer | null }

export const createBuilds = (deps: BuildsDeps): Builds => {
  const { db, work, git, timers, clock, home, log } = deps
  const store = openBuildStore(db)
  const pollMs = deps.pollMs ?? buildPollMs
  const timeoutMs = deps.timeoutMs ?? buildTimeoutMs
  const iso = (): string => new Date(clock.now()).toISOString()
  const live = new Map<number, Live>()
  // items with a start or an answer on its way
  const starting = new Set<number>()
  const waiters = new Map<number, ((build: Build) => void)[]>()
  const inFlight = new Set<Promise<unknown>>()
  let closed = false
  let timer: unknown = null

  const track = <T>(promise: Promise<T>): Promise<T> => {
    inFlight.add(promise)
    void promise.finally(() => inFlight.delete(promise)).catch(() => {})
    return promise
  }
  const pause = (ms: number): Promise<void> => new Promise((resume) => void timers.set(resume, ms))
  const quietGit = { env: { ...gitConfigEnv('worktree') } }

  // ---- Dispatch ----

  const told = (id: number, ...items: OutboxItem[]): void => {
    store.update(id, { outbox: [...store.get(id)!.outbox, ...items] })
  }

  // what a claim names as its session: the build's own, or until Codex names one a mark no other build has, so Dispatch's log can be asked whether this claim was made
  const claimSession = (row: Build, session: string | null | undefined): string => session ?? `pit-view-build-${row.id}-${Date.parse(row.startedAt)}`

  // whether a claim or a release that failed was surely not made: it never left, or Dispatch itself said no. After anything else, a lost connection, a timeout, a server error, or an answer that cannot be read, it may have been made, or may still be
  const notMade = (error: unknown): boolean => error instanceof DispatchError && (!error.sent || (error.kind === 'status' && error.status !== null && error.status < 500 && error.status !== 408))

  // whether the task is this build's to hold: until it has come to nothing with no PR
  const holds = (row: Build | null): boolean => row !== null && (row.status === 'running' || row.status === 'needsInput' || row.status === 'done' || row.pr !== null)

  // everything that claims or releases runs here, one at a time and to its answer: what a step reads of the builds and of the task still stands when it sends, no claim is made while a release is on its way, and no release while a claim is
  let turn: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(step: () => Promise<T>): Promise<T> => {
    const mine = turn.then(step)
    turn = mine.catch(() => {})
    return track(mine)
  }

  const watchedOf = (id: number, session: string | null): Unanswered | undefined => store.get(id)?.outbox.find((each): each is Unanswered => each.op === 'settle' && each.session === session)
  const unwatch = (id: number, session: string | null): void => {
    store.update(id, { outbox: store.get(id)!.outbox.filter((each) => each.op !== 'settle' || each.session !== session) })
  }
  const watchFor = (id: number, entry: Omit<Unanswered, 'op'>): void => {
    store.update(id, { outbox: [...store.get(id)!.outbox.filter((each) => each.op !== 'settle' || each.session !== entry.session), { op: 'settle', ...entry }] })
  }

  // the one way a claim (by its session) or a release (null) is sent, only ever from inTurn. It is on record before it leaves, so neither a lost answer nor a stopped server forgets it. An answer takes it off again, but not when an earlier one like it is still without its own: the answer to the second says nothing of the first
  const send = async (id: number, session: string | null, request: () => Promise<unknown>, only = false): Promise<void> => {
    const earlier = watchedOf(id, session)
    watchFor(id, { session, ...(only && earlier === undefined ? { only: true } : {}) })
    try {
      await request()
    } catch (error) {
      if (notMade(error) && earlier === undefined) unwatch(id, session)
      throw error
    }
    if (earlier === undefined) unwatch(id, session)
  }
  const sendClaim = (row: Build, { model, session, only }: { model: string | null, session: string, only?: boolean }): Promise<void> =>
    send(row.id, session, () => deps.client(row.dispatchUrl).claim(row.dispatchId, { actor: buildActor, ...(model === null ? {} : { model }), session }), only)
  const sendRelease = (row: Build): Promise<void> => send(row.id, null, () => deps.client(row.dispatchUrl).release(row.dispatchId, buildActor))

  const tell = async (row: Build, item: Exclude<OutboxItem, Unanswered>): Promise<void> => {
    if (item.op === 'note') return deps.client(row.dispatchUrl).addNote(row.dispatchId, item.text, buildActor)
    if (item.op === 'claim') {
      // a build that has ended has no more to say of its session, and what it sent before is watched by itself
      if (row.status === 'running') await sendClaim(row, { model: item.model ?? null, session: claimSession(row, item.session) })
      return
    }
    // a later build of the item has the claim now, so this one's release would take it away. That build gives the task back itself if it comes to nothing
    if (!holds(store.newest(row.dispatchUrl, row.dispatchId))) await sendRelease(row)
  }

  // asks Dispatch what became of a request it never answered, and puts right what a late one did: a claim that nobody's build has any more is given back, and a release that took the task from the build that has it is made good. True once there is nothing left to watch for
  const settleUnanswered = async (row: Build, entry: Unanswered): Promise<boolean> => {
    const detail = await deps.client(row.dispatchUrl).readTask(row.dispatchId)
    // a task that is closed or gone is nobody's to hold
    if (detail === null || detail.task.status !== 'open') return true
    // no other claim or release can have been sent since the read, but a build may have ended during it, so the builds are read only now
    const builds = store.list(row.dispatchUrl, row.dispatchId)
    // what Dispatch shows is judged once it has been told all there is to tell
    if (builds.some((each) => each.outbox.some(({ op }) => op === 'claim' || op === 'release'))) return false
    const newest = builds[0]!
    const { holder } = detail
    if (entry.session === null) {
      // when somebody else made the last release, the task stays free
      if (holds(newest) && holder === null && detail.releasedBy === buildActor) {
        await sendClaim(newest, { model: newest.model, session: claimSession(newest, newest.sessionId) })
        log(`builds: build ${row.id}: a release Dispatch never answered took the task from build ${newest.id}, which has claimed it again`)
      }
    } else {
      if (!holds(newest) && holder?.actor === buildActor && holder.session === entry.session) {
        await sendRelease(row)
        log(`builds: build ${row.id}: the claim Dispatch never answered was made, and is given back`)
      }
      // it has been made, so it cannot come again: given back above, or undone with the claim of the build that has the task
      if (entry.only === true && detail.claims.some((claim) => claim.actor === buildActor && claim.session === entry.session)) return true
    }
    // nothing shows that a request will never arrive, so it is watched for a day of Dispatch being there to take it. Each cycle costs one read until then
    const since = entry.since ?? iso()
    if (clock.now() - Date.parse(since) >= unansweredWatchMs) {
      log(`builds: build ${row.id}: a ${entry.session === null ? 'release' : 'claim'} Dispatch never answered has not taken effect in a day, so it is no longer watched`)
      return true
    }
    if (entry.since === undefined) watchFor(row.id, { ...entry, since })
    return false
  }

  // by address, what was last said of a Dispatch that did not take a call, so it is said once
  const lastTrouble = new Map<string, string>()
  // one call to Dispatch, answering whether it is settled. A refusal is Dispatch's answer and is not sent again; a Dispatch that cannot be reached is tried again with the next cycle
  const attempt = async ({ id, dispatchUrl }: Build, op: OutboxItem['op'], call: () => Promise<void>): Promise<boolean> => {
    try {
      await call()
      lastTrouble.delete(dispatchUrl)
      return true
    } catch (error) {
      const refused = error instanceof DispatchError && error.status !== null && [400, 404, 409, 422].includes(error.status)
      const said = messageOf(error)
      if (refused || said !== lastTrouble.get(dispatchUrl)) log(`builds: build ${id}: Dispatch was not told (${op}): ${said}${refused ? '' : '; it is tried again'}`)
      if (!refused) lastTrouble.set(dispatchUrl, said)
      return refused
    }
  }
  const nextToTell = (row: Build): number => row.outbox.findIndex((each) => each.op !== 'settle')
  // what Dispatch has not been told, in order for each build, and then the requests to watch, since one of those may wait long and holds nothing up. A Dispatch that does not take a call is left until the next cycle, and only it: a build keeps the address its task came from, and one the settings have left behind must not hold up the builds of another
  const flushOnce = async (): Promise<void> => {
    const troubled = new Set<string>()
    for (const { id, dispatchUrl } of store.pending()) {
      if (troubled.has(dispatchUrl)) continue
      for (let row = store.get(id)!, at = nextToTell(row); at !== -1; row = store.get(id)!, at = nextToTell(row)) {
        if (closed) return
        const [telling, item] = [row, row.outbox[at] as Exclude<OutboxItem, Unanswered>]
        if (!await attempt(telling, item.op, () => tell(telling, item))) {
          troubled.add(dispatchUrl)
          break
        }
        // only this takes one off, and what was added meanwhile went to the end, so it is still the first to tell
        const now = store.get(id)!
        store.update(id, { outbox: now.outbox.toSpliced(nextToTell(now), 1) })
      }
    }
    for (const row of store.pending()) {
      const { id, dispatchUrl, outbox } = row
      for (const each of outbox) {
        if (closed) return
        if (troubled.has(dispatchUrl)) break
        const entry = each.op === 'settle' ? watchedOf(id, each.session) : undefined
        if (entry === undefined) continue
        // a refusal says nothing of the request watched, so it stays
        if (!await attempt(row, 'settle', async () => {
          if (await settleUnanswered(store.get(id)!, entry)) unwatch(id, entry.session)
        })) troubled.add(dispatchUrl)
      }
    }
  }
  const flush = (): Promise<void> => inTurn(flushOnce).catch((error: unknown) => log(`builds: ${messageOf(error)}`))

  // ---- the review that follows ----

  const reviewing = new Set<number>()
  // the review is owed until one has started, the owner stopped it before it could, or the PR is closed. Whatever else holds it, a place in the queue, GitHub out of reach, a run in the way, a provider signed out, may pass or be put right, so it is looked at again with each cycle
  const startReview = async (id: number): Promise<void> => {
    const row = store.get(id)
    if (row === null || !row.reviewWanted || row.pr === null || reviewing.has(id) || closed) return
    reviewing.add(id)
    const waits = (why: string): void => {
      if (closed || why === row.reviewNote) return
      store.update(id, { reviewNote: why })
      log(`builds: build ${id}: the review of #${row.pr} has not started yet: ${why}`)
    }
    try {
      const review = await deps.review(row.repo, row.pr, row.finishedAt ?? row.startedAt)
      if ('waits' in review) return waits(review.waits)
      if ('ended' in review) {
        store.update(id, { reviewWanted: false, reviewNote: review.ended })
        log(`builds: build ${id}: no review was started on #${row.pr}: ${review.ended}`)
        return
      }
      store.update(id, { reviewWanted: false, reviewRun: review.run, reviewNote: null })
      log(`builds: build ${id}: #${row.pr} is in review run ${review.run}`)
    } catch (error) {
      waits(messageOf(error))
    } finally {
      reviewing.delete(id)
    }
  }

  // ---- the end of a build ----

  const linksOfRow = (row: Build): { kind: 'session' | 'branch', ref: string }[] => {
    const session = sessionKeyOf(row)
    return [...(row.branch === null ? [] : [{ kind: 'branch' as const, ref: row.branch }]), ...(session === null ? [] : [{ kind: 'session' as const, ref: session }])]
  }
  // the links of the whole chain, from this row back to the owner's start
  const chainOf = (row: Build): Build[] => {
    const chain = [row]
    for (let at = row.continues; at !== null;) {
      const before = store.get(at)
      if (before === null) break
      chain.push(before)
      at = before.continues
    }
    return chain
  }

  const done = (id: number): void => {
    const row = store.get(id)!
    live.delete(id)
    if (row.runner === 'hermes') deps.keys.forget(id)
    log(`builds: build ${id} of work item #${row.dispatchId} ${row.status}${row.note === null ? '' : `: ${row.note.slice(0, 300)}`}`)
    for (const waiter of waiters.get(id) ?? []) waiter(row)
    waiters.delete(id)
    deps.onEnd?.()
  }

  // a build that came to nothing gives the item back: with no PR the task is released and the links it made go, so the item can start again. With one the work goes on from the PR, so both stay
  const giveUp = (id: number, status: Extract<BuildStatus, 'failed' | 'stopped'>, note: string, patch: Partial<Build> = {}, tellOwner = true): void => {
    const row = store.get(id)!
    const pr = patch.pr ?? row.pr
    const outbox: OutboxItem[] = tellOwner ? [{ op: 'note', text: endedNote(row.runner, status === 'stopped' ? `was stopped: ${note}.` : `failed: ${note}`, row.worktree === null ? null : row.branch, pr === null) }] : []
    if (pr === null) {
      outbox.push({ op: 'release' })
      for (const each of chainOf(row)) work.dropLaunchLinks(row.dispatchId, linksOfRow(each))
    }
    store.update(id, { ...patch, status, note, finishedAt: iso(), outbox: [...row.outbox, ...outbox] })
    done(id)
    void flush()
  }

  const costOf = (state: StreamState): Partial<Build> => state.costUsd === null ? {} : { costUsd: state.costUsd }

  // the PR a result names, read from GitHub: it must be on the build's own branch
  const takePr = async (row: Build, number: number): Promise<{ pr: BuildPr | null } | { problem: string }> => {
    const found = await deps.pr(row.repo, number).catch(() => null)
    if (found === null) {
      log(`builds: build ${row.id}: #${number} could not be read from GitHub, so it is linked on the build's word`)
      return { pr: null }
    }
    return found.branch === row.branch ? { pr: found } : { problem: `badResult: #${number} is on branch ${found.branch}, not the build's own ${row.branch}` }
  }

  const storeHandoff = async (row: Build, number: number, prHead: string | null, named: string | null): Promise<string | null> => {
    if (named === null) return null
    const path = join(expandHome(row.dir!, home), buildHandoffFile)
    if (expandHome(named, home) !== path) return `its handoff ${named} is not ${buildHandoffFile} in its run folder, so it was not stored`
    const read = await readPlainFile(path)
    if (read === null) return 'its handoff could not be read, so it was not stored'
    const sha = sha256Of(read.text)
    if (deps.handoffs.list(row.repo, number).some((record) => record.sha256 === sha)) return null
    await deps.handoffs.add({ repo: row.repo, number, headSha: documentHead(read.text, number, prHead) ?? prHead, sessionKey: sessionKeyOf(row), kind: 'session', body: read.text, command: buildCommand, sourcePath: tildePath(path, home), actor: buildActor, origin: 'launch' })
    return null
  }

  const linkAll = (row: Build): void => {
    for (const { kind, ref } of linksOfRow(row)) work.launchLink(row.dispatchId, { repo: row.repo, kind, ref })
  }

  // what a session on agy or Hermes said last, since neither tells Pit View why it stopped in a way it can read: the last event of its stream and the end of its stderr, with every key out of both
  const lastWords = async (row: Build, watched: Live, secrets: readonly string[]): Promise<string> => {
    if (row.runner !== 'agy' && row.runner !== 'hermes') return ''
    const stderr = await deps.fs.readFrom(join(expandHome(row.dir!, home), 'stderr.log'), 0).catch(() => Buffer.alloc(0))
    const tail = withoutKeys(stderr.toString('utf8'), secrets).trim().replace(/\s*\n\s*/g, ' | ').slice(-stderrTailLength)
    return `; last event: ${shownEvent(watched.stream.lastEvent, secrets) ?? 'none'}${tail === '' ? '' : `; stderr: ${tail}`}`
  }

  const howItEnded = (attempt: AttemptRecord | undefined, exit: ChildExit | null, watched: Live): string => {
    if (attempt?.end === 'timedOut') return `timedOut: it ran past ${Math.round(timeoutMs / minuteMs)} minutes and was stopped, with no result.json`
    if (attempt?.end === 'stalled') return `stalled: ${watched.verdict ?? 'it showed no sign of work'}, so it was stopped, with no result.json`
    if (attempt?.end === 'failed' && attempt.detail !== null) return `noResult: ${attempt.detail}`
    const how = exit === null ? 'its end was not seen' : exit.error ?? (exit.code === null ? `signal ${exit.signal ?? 'unknown'}` : `exit ${exit.code}`)
    return `noResult: it ended (${how}) without writing result.json${watched.stream.denials.length === 0 ? '' : `; these tools were denied: ${watched.stream.denials.join(', ')}`}`
  }

  const settle = async (watched: Live, attempt: AttemptRecord | undefined, exit: ChildExit | null): Promise<void> => {
    await pump(watched)
    let row = store.get(watched.id)
    if (closed || row === null || row.status !== 'running') return
    const dir = expandHome(row.dir!, home)
    // before anything it left is read: a Hermes session has no sandbox and may have written its key anywhere in its folder
    const secrets = row.runner === 'hermes' ? await deps.keys.clear(row.id, dir) : []
    if (closed || secrets === null) return
    const cost = costOf(watched.stream)
    const read = await deps.fs.readOwn(join(dir, 'result.json'))
    const parsed = read.kind === 'file' ? parseBuildResult(read.text, row.branch!) : null
    const result: BuildResult | null = parsed?.ok === true ? parsed.value : null
    // a PR it opened is linked however it ended
    let pr: { number: number, url: string | null, seen: boolean } | null = null
    let problem = read.kind === 'unsafe' ? 'badResult: result.json is not a plain file of its own' : parsed?.ok === false ? `badResult: ${parsed.error}` : null
    const notes: string[] = []
    if (result?.pr != null) {
      const taken = await takePr(row, result.pr)
      if (closed) return
      if ('problem' in taken) problem = taken.problem
      else {
        const refused = work.launchLink(row.dispatchId, { repo: row.repo, kind: 'pr', ref: String(result.pr) })
        if (refused !== null) notes.push(refused)
        pr = { number: result.pr, url: taken.pr?.url ?? null, seen: taken.pr !== null }
        const handoff = await storeHandoff(row, result.pr, taken.pr?.head ?? null, result.handoff).catch((error: unknown) => `its handoff could not be stored: ${messageOf(error)}`)
        if (handoff !== null) notes.push(handoff)
        if (closed) return
      }
    }
    row = store.get(watched.id)!
    const patch: Partial<Build> = { ...cost, ...(pr === null ? {} : { pr: pr.number, prSeen: pr.seen }), summary: result?.summary ?? null }
    if (watched.stopping) return giveUp(row.id, 'stopped', 'stopped by you', patch)
    if (problem !== null) return giveUp(row.id, 'failed', problem, patch)
    if (result === null) {
      const said = await lastWords(row, watched, secrets)
      return closed ? undefined : endWithoutResult(watched, row, `${howItEnded(attempt, exit, watched)}${said}`, patch)
    }
    if (result.status === 'failed') return giveUp(row.id, 'failed', result.error!, patch)
    linkAll(row)
    if (result.status === 'needsInput') {
      store.update(row.id, { ...patch, status: 'needsInput', question: result.question, note: notes.length === 0 ? null : notes.join('; '), finishedAt: iso(), outbox: [...row.outbox, { op: 'note', text: questionNote(row.runner, result.question!) }] })
      done(row.id)
      void flush()
      return
    }
    store.update(row.id, {
      ...patch,
      status: 'done',
      note: notes.length === 0 ? null : notes.join('; '),
      finishedAt: iso(),
      outbox: [...row.outbox, { op: 'note', text: doneNote(row.runner, result.pr!, pr?.url ?? null, result.summary, clock.now() - Date.parse(row.startedAt), sessionKeyOf(row)) }],
      reviewWanted: true,
    })
    done(row.id)
    void flush()
    void track(startReview(row.id))
  }

  // a session its provider stopped leaves its work to one fresh session on the other provider, in the same worktree and on the same branch; any other end with no result is a failure
  const endWithoutResult = async (watched: Live, row: Build, why: string, patch: Partial<Build>): Promise<void> => {
    const failure = watched.stream.providerFailure
    // only Claude and Codex say in their streams that they were stopped, so a build on another runner is never moved
    const from = providers.find((runner) => runner === row.runner)
    if (failure === null || from === undefined) return giveUp(row.id, 'failed', why, patch)
    const note = `${providerFailureKinds[failure.kind]}: ${failure.message}`
    if (row.kind === 'retry') return giveUp(row.id, 'failed', `${note}; it was already moved from ${buildLabels[otherProvider(from)]} once`, patch)
    const other = otherProvider(from)
    const problem = (await deps.problems().catch((error: unknown): BuildProblems => ({ [other]: messageOf(error) })))[other]
    if (closed) return
    if (problem !== undefined) return giveUp(row.id, 'failed', `${note}; ${buildLabels[other]} cannot take it over: ${problem}`, patch)
    const model = chooseBuildModel(deps.config(), other, row.size)
    if ('problem' in model) return giveUp(row.id, 'failed', `${note}; ${model.problem}`, patch)
    const earlier = await leftOff(row, `The last session of this build ran on ${buildLabels[row.runner]}, which stopped it: ${failure.message}. You go on with its work, on ${buildLabels[other]}.`)
    if (closed) return
    if (watched.stopping) return giveUp(row.id, 'stopped', 'stopped by you', patch)
    const next = store.create({
      ...continued(row), kind: 'retry', runner: other, sessionId: newSession(other), model: model.model, modelSource: model.source, modelNotice: model.notice, answer: row.answer,
    })
    try {
      await launch(next.id, { resume: null, earlier, answer: row.answer === null ? null : { question: askedBefore(row), answer: row.answer } })
    } catch (error) {
      store.remove(next.id)
      return giveUp(row.id, 'failed', `${note}; a session on ${buildLabels[other]} could not be started: ${messageOf(error)}`, patch)
    }
    store.update(row.id, { ...patch, status: 'failed', note: `${note}; its work went on in a ${buildLabels[other]} session`, finishedAt: iso() })
    done(row.id)
    told(next.id, { op: 'claim', ...(next.model === null ? {} : { model: next.model }), ...(store.get(next.id)!.sessionId === null ? {} : { session: store.get(next.id)!.sessionId! }) }, { op: 'note', text: `${buildLabels[row.runner]} stopped the build (${failure.message}), so its work goes on in a new session on ${buildLabels[other]}, on the same branch.` })
    void flush()
  }

  // what a row that goes on from another keeps of it
  const newSession = (runner: RunRunner): string | null => runner === 'claude' ? deps.newSessionId() : null
  const continued = (row: Build): Pick<Build, 'repo' | 'dispatchUrl' | 'dispatchId' | 'actor' | 'continues' | 'size' | 'startedAt' | 'branch' | 'base' | 'baseSha' | 'worktree' | 'brief' | 'pr'> => ({
    repo: row.repo, dispatchUrl: row.dispatchUrl, dispatchId: row.dispatchId, actor: row.actor, continues: row.id, size: row.size, startedAt: iso(), branch: row.branch, base: row.base, baseSha: row.baseSha, worktree: row.worktree, brief: row.brief, pr: row.pr,
  })
  const askedBefore = (row: Build): string => chainOf(row).find((each) => each.question !== null)?.question ?? '(not on record)'

  // where a session left off: the handoff it wrote, else what git says of its branch
  const leftOff = async (row: Build, why: string): Promise<BuildEarlier> => {
    const handoff = row.dir === null ? null : (await readPlainFile(join(expandHome(row.dir, home), buildHandoffFile)))?.text ?? null
    if (handoff !== null) return { why, handoff, commits: null, changes: null }
    const at = expandHome(row.worktree!, home)
    const said = async (args: string[], none: string): Promise<string | null> => {
      const answer = await git(['-C', at, ...args]).catch(() => null)
      return answer?.code === 0 ? answer.stdout.trimEnd() || none : null
    }
    return { why, handoff: null, commits: await said(['log', '--oneline', '-n', '50', `${row.baseSha}..HEAD`], '(none)'), changes: await said(['status', '--porcelain'], '(nothing)') }
  }

  // ---- the session ----

  // reads what the stream has gained: the session a run names (Claude's is chosen for it), a provider's refusal, the cost, and the result after which Claude's stdin is closed. One read at a time for a session
  const readNew = async (watched: Live): Promise<void> => {
    const row = store.get(watched.id)
    if (row === null || row.dir === null) return
    const bytes = await deps.fs.readFrom(join(expandHome(row.dir, home), 'stream.jsonl'), watched.offset)
    if (bytes.length === 0) return
    watched.offset += bytes.length
    let rest = Buffer.concat([watched.carry, bytes])
    for (let at = rest.indexOf(10); at !== -1; at = rest.indexOf(10)) {
      const folded = foldStream(watched.stream, rest.subarray(0, at).toString('utf8'), row.runner)
      rest = rest.subarray(at + 1)
      watched.stream = folded.state
      if (folded.closeStdin && watched.stdin !== null) {
        watched.stdin.end()
        watched.stdin = null
      }
    }
    watched.carry = rest
    const named = watched.stream.sessionId
    // a resumed Hermes session may end under another id than it was resumed by, and its last event names the one to go on from
    if (closed || named === null || named === row.sessionId || (row.sessionId !== null && row.runner !== 'hermes')) return
    if (row.runner === 'hermes' && await deps.keys.holds(row.id, named)) return
    if (closed) return
    const known = store.update(row.id, { sessionId: named })
    work.launchLink(row.dispatchId, { repo: row.repo, kind: 'session', ref: sessionKeyOf(known)! })
    told(row.id, { op: 'claim', ...(row.model === null ? {} : { model: row.model }), session: named })
    void flush()
  }
  const pump = (watched: Live): Promise<void> => {
    watched.pump = watched.pump.then(() => readNew(watched)).catch((error: unknown) => log(`builds: build ${watched.id}: cannot read its stream: ${messageOf(error)}`))
    return track(watched.pump)
  }

  const answers = (pid: number): boolean => {
    try {
      deps.kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
  }
  // whether the pid a build recorded is still its process: a pid with another start time is another process's, and one whose start time cannot be read is not known to be either
  const holderOf = async (row: Build): Promise<'ours' | 'gone' | 'unknown'> => {
    if (row.pid === null || !answers(row.pid)) return 'gone'
    const now = await deps.procs.startTime(row.pid).catch(() => null)
    if (now === null || row.pidStartedAt === null) return 'unknown'
    return now === row.pidStartedAt ? 'ours' : 'gone'
  }

  const seeGroups = async (watched: Live): Promise<void> => {
    if (watched.pid === null || !watched.up()) return
    const entries = await deps.procs.list().catch(() => null)
    if (entries !== null && watched.up()) for (const group of descendantGroups(entries, watched.pid)) watched.groups.add(group)
  }
  const signal = async (watched: Live, name: 'SIGTERM' | 'SIGKILL'): Promise<void> => {
    if (closed || watched.pid === null) return
    // a session found again whose pid may be another process's by now is never signaled
    if (watched.gone !== null && watched.up() && await holderOf(store.get(watched.id)!) !== 'ours') return
    await seeGroups(watched)
    for (const group of watched.groups) {
      try {
        deps.kill(-group, name)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') log(`builds: build ${watched.id}: cannot send ${name} to process group ${group}: ${messageOf(error)}`)
      }
    }
  }
  const anyLeft = (watched: Live): boolean => !closed && ((watched.pid !== null && watched.up() && answers(watched.pid)) || [...watched.groups].some((group) => answers(-group)))

  // one session on the conductor, from here to its end
  const watch = (watched: Live): void => {
    const row = store.get(watched.id)!
    const dir = expandHome(row.dir!, home)
    live.set(watched.id, watched)
    let exit: ChildExit | null = null
    const child: Child = { exited: watched.exited, pid: watched.pid, kill: (name) => void track(signal(watched, name)), alive: () => anyLeft(watched) }
    const spent = Math.max(0, clock.now() - Date.parse(row.startedAt))
    // not tracked: closing the server never waits on a session, which keeps going for the next start to find
    void runStep<number>([{ key: `build-${row.id}`, role: 'builder', slot: 1, commit: row.baseSha ?? '', first: { launch: row.id, unavailable: null }, fallback: null }], {
      clock,
      timers,
      spawn: () => child,
      activity: async () => {
        await seeGroups(watched)
        return runActivity(dir, watched.pid === null ? null : await deps.cpuTime(watched.pid))
      },
      judge: async (_launch, ended) => {
        exit = ended
        return { ok: true }
      },
      statusCheck: (_step, _launch, attempt) => stallAnswer(deps, `${row.repo} build ${row.id}`, dir, attempt, row.runner === 'hermes' ? { margin: keyTailMargin, cut: (text, length) => deps.keys.tail(row.id, text, length) } : undefined),
      onEvent: (event) => {
        if (event.kind !== 'statusChecked') return
        watched.verdict = event.answer === 'stuck' ? 'a status check found it stuck' : event.answer === 'asking' ? 'a status check found it waiting for an answer' : null
        log(`builds: build ${row.id}: no sign of work for ${fixStallMs / minuteMs} minutes; status check: ${event.answer}`)
      },
      settings: { wakeMs: fixWakeMs, timeoutMs: Math.max(fixWakeMs, timeoutMs - spent), stallMs: fixStallMs, killGraceMs: buildStopGraceMs },
    }).then(([outcome]) => closed ? undefined : track(settle(watched, outcome?.attempts[0], exit)))
      .catch(async (error: unknown) => {
        log(`builds: build ${row.id}: ${messageOf(error)}`)
        if (row.runner === 'hermes' && !closed && await track(deps.keys.clear(row.id, dir)).catch(() => []) === null) return
        if (!closed && store.get(row.id)?.status === 'running') giveUp(row.id, 'failed', `badResult: ${messageOf(error)}`)
      })
    schedule()
  }

  const schedule = (): void => {
    if (closed || timer !== null || live.size === 0) return
    timer = timers.set(() => {
      timer = null
      void check().finally(schedule)
    }, pollMs)
  }
  const check = async (): Promise<void> => {
    await Promise.all([...live.values()].map(async (watched) => {
      await pump(watched)
      if (watched.gone !== null && watched.pid !== null && watched.up() && !answers(watched.pid)) watched.gone()
    }))
  }

  // starts the row's session in its worktree: the run folder, the brief, and the process. Throws when it cannot, with nothing running
  const launch = async (id: number, { resume, earlier, answer }: Prepared): Promise<void> => {
    const row = store.get(id)!
    const dir = join(deps.stateDir, 'builds', String(id))
    const cwd = expandHome(row.worktree!, home)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const place: BuildPlace = { repo: row.repo, branch: row.branch!, base: row.base!, baseSha: row.baseSha!, worktree: row.worktree! }
    await deps.fs.createFile(join(dir, extraInstructionsFile), instructionsText(row.brief!, place, earlier, answer))
    const resolved = (path: string): Promise<string> => deps.fs.realpath(path).catch(() => path)
    const spec: LaunchSpec = {
      command: buildCommand,
      args: buildArgs(row.dispatchId),
      cwd,
      runDir: dir,
      home,
      sessionId: resume?.sessionId ?? row.sessionId,
      claudeModel: row.runner === 'claude' && row.model !== null ? row.model : deps.config().agent.claudeModel,
      ...(row.runner === 'codex' && row.model !== null ? { codexModel: row.model } : {}),
      reportsDir: await resolved(join(home, 'agents', 'output')),
      worktreesDir: await resolved(join(home, 'agents', 'worktrees')),
      ...(row.runner === 'agy' && row.model !== null ? { agyModel: row.model } : {}),
      ...(row.runner === 'hermes' && row.model !== null && row.provider !== null ? { hermes: { provider: row.provider, model: row.model } } : {}),
      ...(deps.config().agent.hermesProfile === undefined ? {} : { hermesProfile: deps.config().agent.hermesProfile }),
    }
    // the two that write only the folders they are given
    if (row.runner === 'codex' || row.runner === 'agy') {
      const roots = await git(['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--git-dir'])
      if (roots.code !== 0) throw new Error(`the worktree's git folder cannot be found: ${firstLine(roots.stderr)}`)
      spec.gitRoots = [...new Set(roots.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== ''))]
    }
    const invocation = buildInvocation(row.runner, spec, resume)
    if (invocation.promptFile !== undefined) await deps.fs.createFile(invocation.promptFile.path, invocation.promptFile.text)
    if (row.runner === 'hermes') await deps.keys.read(id)
    if (closed) throw new Error('the server is closing')
    const child = deps.spawn({ command: invocation.command, args: invocation.args, cwd, env: childEnv(deps.env, home, buildCommand), stdoutPath: join(dir, 'stream.jsonl'), stderrPath: join(dir, 'stderr.log'), stdin: invocation.stdin === null ? 'ignore' : 'pipe' })
    if (invocation.stdin !== null) child.stdin?.write(invocation.stdin)
    if (row.runner === 'hermes') deps.keys.hold(id, child.pid)
    const started = store.update(id, { dir: tildePath(dir, home), pid: child.pid, sessionId: spec.sessionId })
    let up = true
    const exited = child.exited.then((ended) => {
      up = false
      return ended
    })
    watch({ id, pid: child.pid, exited, up: () => up && child.ended?.() !== true, gone: null, groups: new Set(child.pid === null ? [] : [child.pid]), stdin: child.stdin, stream: emptyStream(), offset: 0, carry: Buffer.alloc(0), pump: Promise.resolve(), stopping: false, verdict: null })
    linkAll(started)
    // the start time of its pid, for a later server to tell this process from one that reused the pid
    if (child.pid !== null) {
      void track(deps.procs.startTime(child.pid).catch(() => null).then((at) => {
        if (up && at !== null) store.update(id, { pidStartedAt: at })
      }))
    }
    log(`builds: build ${id} of work item #${row.dispatchId} started on ${row.runner} in ${row.worktree}`)
  }

  // ---- the worktree ----

  const cloneFor = async (config: Config): Promise<string> => {
    if (config.cloneDir === undefined) throw new BuildRefused(409, `set cloneDir in the config to your local clone of ${config.repo} before starting a build`, true)
    const dir = expandHome(config.cloneDir, home)
    const remotes = await git(['-C', dir, 'remote', '-v']).catch((error: unknown) => ({ code: 1, stdout: '', stderr: messageOf(error) }))
    if (remotes.code !== 0) throw new BuildRefused(409, `cloneDir ${config.cloneDir} is not a git clone: ${firstLine(remotes.stderr)}`, true)
    if (!remoteNamesRepo(remotes.stdout, config.repo)) throw new BuildRefused(409, `cloneDir ${config.cloneDir} has no remote for ${config.repo}`, true)
    return dir
  }

  const must = async (args: string[], what: string): Promise<string> => {
    const answer = await git(args, quietGit)
    if (answer.code !== 0) throw new Error(`${what}: ${firstLine(answer.stderr) || `git exited ${answer.code}`}`)
    return answer.stdout
  }

  // the primary branch as origin names it, fetched now, and a new branch in a worktree of its own, off the commit the build records as its base: another fetch may move the remote-tracking branch at any time. A name the clone, origin, or the worktrees folder has already is tried again with -2, -3, and so on
  const makeWorktree = async (clone: string, repo: string, name: string): Promise<Pick<Build, 'branch' | 'base' | 'baseSha' | 'worktree'>> => {
    const heads = await must(['-C', clone, 'ls-remote', '--symref', 'origin', 'HEAD', 'refs/heads/*'], 'origin cannot be read')
    const base = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(heads)?.[1]
    if (base === undefined) throw new Error('origin names no primary branch')
    const taken = new Set([...heads.matchAll(/\srefs\/heads\/(\S+)$/gm)].map((match) => match[1]!.toLowerCase()))
    const fetchBase = ['-C', clone, 'fetch', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`]
    // a fetch that lost a race for a lock fails, and the next succeeds
    if ((await git(fetchBase, quietGit)).code !== 0) {
      await pause(fetchRetryMs)
      await must(fetchBase, 'git fetch failed')
    }
    const baseSha = (await must(['-C', clone, 'rev-parse', '--verify', `refs/remotes/origin/${base}^{commit}`], `origin/${base} cannot be read`)).trim()
    await must(['check-ref-format', '--branch', name], `${name} is not a branch name git takes`)
    const folder = join(home, 'agents', 'worktrees')
    await mkdir(folder, { recursive: true })
    for (let index = 1; index <= branchTries; index++) {
      const branch = index === 1 ? name : `${name}-${index}`
      const path = join(folder, `${repo.split('/')[1]}-${branch.replaceAll('/', '-')}`)
      if (taken.has(branch.toLowerCase()) || (await git(['-C', clone, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0 || await deps.fs.exists(path)) continue
      await must(['-C', clone, 'worktree', 'add', '--no-track', '-b', branch, path, baseSha], 'git worktree add failed')
      return { branch, base, baseSha, worktree: tildePath(path, home) }
    }
    throw new Error(`${name} and its ${branchTries - 1} numbered names are all taken`)
  }

  // a worktree and a branch no session ever ran in are taken away again: git refuses the first when anything is in it, and the second when it has moved
  const unmake = async (clone: string, row: Build): Promise<void> => {
    if (row.worktree === null || row.dir !== null) return
    for (const args of [['worktree', 'remove', expandHome(row.worktree, home)], ['update-ref', '-d', `refs/heads/${row.branch}`, row.baseSha!]]) {
      const answer = await git(['-C', clone, ...args], quietGit).catch((error: unknown) => ({ code: 1, stdout: '', stderr: messageOf(error) }))
      if (answer.code !== 0) return log(`builds: build ${row.id}: git ${args[0]} failed: ${firstLine(answer.stderr)}`)
    }
  }

  // ---- a start ----

  const open = (): void => {
    if (closed) throw new BuildRefused(503, 'the server is closing', true)
  }

  const start = async (dispatchId: number, input: unknown, actor: string, mayStart?: StartCheck): Promise<BuildView> => {
    open()
    const usage = 'send { "runner": "claude" | "codex" | "agy" | "hermes", "model"?: "a registry id of that runner, or for claude the name of a model family", "trial"?: true }'
    if (!isObject(input)) throw new BuildRefused(400, usage)
    const { runner: asked, model: picked, trial, ...rest } = input
    if (Object.keys(rest).length > 0) throw new BuildRefused(400, `unknown field ${Object.keys(rest)[0]}; ${usage}`)
    const runner = buildRunners.find((name) => name === asked)
    if (runner === undefined) throw new BuildRefused(400, `runner must be claude, codex, agy, or hermes; ${usage}`)
    if (picked !== undefined && (typeof picked !== 'string' || picked === '')) throw new BuildRefused(400, `model must be a registry id; ${usage}`)
    if (trial !== undefined && (trial !== true || picked === undefined)) throw new BuildRefused(400, `trial must be true, with the model it tries; ${usage}`)
    const config = deps.config()
    const item = work.item(dispatchId)
    if (item === null || config.work === undefined) throw new BuildRefused(404, `work item ${dispatchId} is not in the work store`)
    if (starting.has(dispatchId)) throw new BuildRefused(409, `a build of work item ${dispatchId} is already starting`)
    if (item.action.kind !== 'start') throw new BuildRefused(409, `work item ${dispatchId} cannot be started now. ${item.reason}`)
    starting.add(dispatchId)
    try {
      const settings = config.work
      const { dispatchUrl } = settings
      const clone = await cloneFor(config)
      const problem = (await deps.problems())[runner]
      if (problem !== undefined) throw new BuildRefused(409, `${problem}. Nothing was started`)
      const login = await deps.login().catch((error: unknown) => {
        throw new BuildRefused(502, `gh's login cannot be read: ${messageOf(error)}. Nothing was started`, true)
      })
      if (login.toLowerCase() !== config.viewer.toLowerCase()) throw new BuildRefused(409, `gh is signed in as ${login || 'nobody'}, but the viewer is ${config.viewer}; switch with gh auth switch before starting a build`, true)
      const client = deps.client(dispatchUrl)
      // the task as Dispatch has it now, not as the last cycle read it
      const detail = await client.readTask(dispatchId).catch((error: unknown) => {
        throw dispatchRefusal(error)
      })
      if (detail === null) throw new BuildRefused(404, `Dispatch has no task ${dispatchId}`)
      const { task } = detail
      if (task.status !== 'open' || !task.readiness.ready) throw new BuildRefused(409, `Dispatch does not have task ${dispatchId} ready now${task.readiness.blockers.length === 0 ? '' : `: ${task.readiness.blockers.map((blocker) => blocker.reason ?? blocker.title ?? blocker.code).join('; ')}`}. Nothing was started`)
      const permitted = (): void => {
        const refusal = mayStart?.(detail) ?? null
        if (refusal !== null) throw new BuildRefused(409, `${refusal}. Nothing was started`)
      }
      permitted()
      const size = task.suggestedModel ?? null
      const offered = chooseBuildModel(config, runner, size, picked ?? null, provenBy(store.finishedOn()))
      // a trial of a model that is offered by now is a start like any other
      const model = trial === true && 'problem' in offered ? chooseBuildModel(config, runner, size, picked, anyModel) : offered
      if ('problem' in model) throw new BuildRefused(422, `${model.problem}. Nothing was started`)
      const modelNotice = model !== offered ? 'A trial build: once it finishes with its PR on GitHub, the Start panel offers this model.' : model.notice
      const brief = taskBrief(db, config, settings, detail)
      // what Dispatch has still to be told of an earlier build goes first. A release that cannot be sent now is not sent later either while this build has the task
      await flush()
      // the row is made in the turn that claims, so whatever comes after it, a release above all, sees this build. It is there before the claim, so a server that stops between the two gives the task back at its next start
      const { row, failure } = await inTurn(async () => {
        open()
        permitted()
        const made = store.create({ repo: config.repo, dispatchUrl, dispatchId, actor, kind: 'start', continues: null, runner, model: model.model, provider: model.provider ?? null, modelSource: model.source, modelNotice, size, startedAt: iso(), brief, sessionId: newSession(runner) })
        const failed = await sendClaim(made, { model: model.model, session: claimSession(made, made.sessionId), only: true }).then(() => null, (error: unknown) => ({ error }))
        return { row: made, failure: failed }
      })
      if (failure !== null) {
        const { error } = failure
        if (notMade(error)) {
          store.remove(row.id)
          throw dispatchRefusal(error)
        }
        // the claim may be held all the same, or be made yet, so the row stays to give it back: released now, and again once Dispatch shows it was made, for which its record stays too. A release of a claim never made, or of someone else's, changes nothing
        giveUp(row.id, 'failed', `startFailed: the claim was not confirmed: ${messageOf(error)}`, {}, false)
        throw new BuildRefused(502, `${messageOf(error)}. Nothing was started. In case Dispatch takes the claim, the task is released once it shows it`, true)
      }
      try {
        const made = store.update(row.id, await makeWorktree(clone, config.repo, branchFor(settings, task, clock.now(), deps.timeZone)))
        await launch(row.id, { resume: null, earlier: null, answer: null })
        told(row.id, { op: 'note', text: startNote(runner, model.model, made.branch!, made.base!) })
      } catch (error) {
        const why = messageOf(error)
        await unmake(clone, store.get(row.id)!)
        giveUp(row.id, 'failed', `startFailed: ${why}`, {}, false)
        throw new BuildRefused(closed ? 503 : 500, `the build could not be started: ${why}. The task is released`, true)
      }
      void flush()
      return buildView(store.get(row.id)!)
    } finally {
      starting.delete(dispatchId)
    }
  }

  // the newest build of its item, or a refusal
  const current = (buildId: number): Build => {
    const row = store.get(buildId)
    if (row === null) throw new BuildRefused(404, `build ${buildId} does not exist`)
    const newest = store.newest(row.dispatchUrl, row.dispatchId)
    if (newest?.id !== row.id) throw new BuildRefused(409, `build ${buildId} is not the newest build of work item ${row.dispatchId}`)
    return row
  }

  const answer = async (buildId: number, input: unknown, actor: string): Promise<BuildView> => {
    open()
    if (!isObject(input) || Object.keys(input).some((key) => key !== 'answer') || typeof input.answer !== 'string') throw new BuildRefused(400, 'send { "answer": "your answer" }')
    const words = input.answer.replace(/\r\n?/g, '\n').trim()
    if (words === '' || words.length > buildAnswerMax || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(words)) throw new BuildRefused(400, `answer must be plain text of 1 to ${buildAnswerMax.toLocaleString('en-US')} characters`)
    const row = current(buildId)
    if (row.status !== 'needsInput' || row.question === null) throw new BuildRefused(409, `build ${buildId} is not waiting for an answer`)
    if (starting.has(row.dispatchId)) throw new BuildRefused(409, `an answer to build ${buildId} is already on its way`)
    starting.add(row.dispatchId)
    try {
      const config = deps.config()
      if (config.repo !== row.repo) throw new BuildRefused(409, `the repository is now ${config.repo}, and build ${buildId} is of ${row.repo}`)
      const problems = await deps.problems()
      // the runner that asked; when it cannot run now, the other of Claude and Codex, and for a question from Gemini or OpenRouter the agent settings' own of the two first
      const own = providers.find((name) => name === row.runner)
      const tried: RunRunner[] = own !== undefined ? [own, otherProvider(own)] : [row.runner, config.agent.runner, otherProvider(config.agent.runner)]
      const runner = tried.find((name) => problems[name] === undefined)
      if (runner === undefined) throw new BuildRefused(409, `${tried.map((name) => problems[name]).join('; ')}. Nothing was started`)
      // a worktree removed while the question waited is made again from the build's branch
      if (!await deps.fs.exists(expandHome(row.worktree!, home))) {
        const clone = await cloneFor(config)
        await must(['-C', clone, 'worktree', 'add', expandHome(row.worktree!, home), row.branch!], `the worktree ${row.worktree} is gone and cannot be made again`).catch((error: unknown) => {
          throw new BuildRefused(409, messageOf(error))
        })
      }
      open()
      // the session that asked, under its own id; with none to go on in, or its provider out, a new session with what it left
      const same = runner === row.runner
      const resume = same && row.sessionId !== null ? { sessionId: row.sessionId, words: answerWords(words) } : null
      const model: BuildModel | { problem: string } = same ? { model: row.model, ...(row.provider === null ? {} : { provider: row.provider }), source: row.modelSource, notice: row.modelNotice } : chooseBuildModel(config, runner, row.size)
      if ('problem' in model) throw new BuildRefused(422, model.problem)
      const earlier = resume === null ? await leftOff(row, `The last session of this build ran on ${buildLabels[row.runner]} and stopped with a question, which the owner has answered. You go on with its work.`) : null
      const next = store.create({ ...continued(row), kind: 'answer', actor, runner, sessionId: resume?.sessionId ?? newSession(runner), model: model.model, provider: model.provider ?? null, modelSource: model.source, modelNotice: model.notice, answer: words })
      try {
        await launch(next.id, { resume, earlier, answer: { question: row.question, answer: words } })
      } catch (error) {
        // the question stands, to be answered again
        store.remove(next.id)
        if (runner === 'hermes') deps.keys.forget(next.id)
        throw new BuildRefused(closed ? 503 : 500, `the answer could not be delivered: ${messageOf(error)}. The question still waits`)
      }
      store.update(row.id, { status: 'answered' })
      const session = store.get(next.id)!.sessionId
      told(next.id, { op: 'claim', ...(model.model === null ? {} : { model: model.model }), ...(session === null ? {} : { session }) }, { op: 'note', text: `The question was answered, and the build goes on in ${resume === null ? 'a new' : 'the same'} session on ${buildLabels[runner]}.\n\n${words}` })
      void flush()
      return buildView(store.get(next.id)!)
    } finally {
      starting.delete(row.dispatchId)
    }
  }

  const stop = async (buildId: number, actor: string): Promise<BuildView> => {
    open()
    const row = current(buildId)
    if (row.status === 'needsInput') {
      if (starting.has(row.dispatchId)) throw new BuildRefused(409, `an answer to build ${buildId} is already on its way`)
      giveUp(row.id, 'stopped', 'its question was set aside by you')
      return buildView(store.get(row.id)!)
    }
    if (row.status !== 'running') throw new BuildRefused(409, `build ${buildId} has already ended`)
    const watched = live.get(row.id)
    if (watched === undefined) throw new BuildRefused(409, `build ${buildId} is still starting; stop it once it runs`)
    if (!watched.stopping) {
      watched.stopping = true
      log(`builds: build ${row.id}: stopped by ${actor}`)
      await signal(watched, 'SIGTERM')
      // the conductor ends what is left once the session itself has gone; this is for a session that does not go
      timers.set(() => {
        if (live.get(row.id) === watched && watched.up()) void track(signal(watched, 'SIGKILL'))
      }, buildStopGraceMs)
    }
    return buildView(store.get(row.id)!)
  }

  const recover = async (): Promise<void> => {
    for (const row of store.running()) {
      if (row.dir === null || row.worktree === null) {
        // a claim the server stopped in before Dispatch answered is on record already, and is watched beside this release
        giveUp(row.id, 'failed', 'startFailed: the server stopped while the build was starting', {}, false)
        continue
      }
      const holder = await holderOf(row)
      let up = holder !== 'gone'
      let gone: () => void = () => {}
      const exited = new Promise<ChildExit>((resolve) => {
        gone = () => {
          up = false
          resolve({ code: null, signal: null, error: 'it ended while Pit View was not running, or was found again after a restart' })
        }
      })
      if (!up) gone()
      log(`builds: build ${row.id} was running when the server stopped, and ${up ? 'still is, so it is watched again' : 'has ended since, so it is settled now'}`)
      watch({ id: row.id, pid: row.pid, exited, up: () => up, gone, groups: new Set(holder === 'ours' && row.pid !== null ? [row.pid] : []), stdin: null, stream: emptyStream(), offset: 0, carry: Buffer.alloc(0), pump: Promise.resolve(), stopping: false, verdict: null })
    }
  }

  const retry = async (): Promise<void> => {
    await flush()
    for (const { id, reviewWanted } of store.pending()) if (reviewWanted) await track(startReview(id))
  }

  return {
    start,
    answer,
    stop,
    list: (dispatchId) => {
      const url = deps.config().work?.dispatchUrl
      return url === undefined ? [] : store.list(url, dispatchId).map(buildView)
    },
    fact: (dispatchId) => {
      const url = deps.config().work?.dispatchUrl
      const row = url === undefined ? null : store.newest(url, dispatchId)
      return row === null ? null : buildFact(row)
    },
    sessions: () => store.sessions(),
    running: () => store.running().length,
    retry,
    recover,
    check,
    settled: (buildId) => {
      const row = store.get(buildId)
      if (row === null) return Promise.reject(new Error(`build ${buildId} does not exist`))
      if (row.status !== 'running') return Promise.resolve(buildView(row))
      return new Promise((resolve) => waiters.set(buildId, [...waiters.get(buildId) ?? [], (ended) => resolve(buildView(ended))]))
    },
    close: async () => {
      closed = true
      if (timer !== null) timers.clear(timer)
      timer = null
      while (inFlight.size > 0) await Promise.allSettled([...inFlight])
    },
  }
}
