// src/handoffwrite.ts
// Write handoff on a PR (section 14 of DESIGN.md, Handoffs): the PR's newest linked Claude or Codex session is forked once, headless, and asked only for the handoff document, which is stored when the fork ends; with no session that can be asked, Pit View assembles a generated pack at once. A fork never writes the parent's session file (section 14, Resume and fork), so a session open in the desktop app or a terminal is left as it is
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { expandHome } from './config.ts'
import type { Clock } from './config.ts'
import { documentHead } from './handoffs.ts'
import { handoffFileOf } from './launcher.ts'
import type { Exit, HoldResult, Kill, Spawn } from './launcher.ts'
import type { Timers } from './poller.ts'
import type { SessionView } from './sessions.ts'

// a session whose file is older than this is not asked (section 14, The context rule, context.maxSessionAgeDays)
export const writeMaxSessionAgeMs = 14 * 24 * 60 * 60_000
// a session that wrote to its file this recently may be mid-turn, so it is not forked until it settles
export const writeBusyMs = 2 * 60_000
// how long a fork has to write the document before it is stopped
export const writeTimeoutMs = 10 * 60_000
// grace period after SIGTERM before escalating to SIGKILL on the fork's process group
export const writeStopGraceMs = 10_000

export type WriteChoice =
  | { mode: 'fork', session: SessionView }
  | { mode: 'busy', session: SessionView }
  | { mode: 'generated', why: string }

const forkable = (session: SessionView): boolean => session.provider === 'claude' || session.provider === 'codex'

// which way Write handoff goes for a PR: its newest linked session that a headless fork can continue, unless that one is busy; otherwise a generated pack, with the reason it is one
export const chooseWrite = (sessions: readonly SessionView[], number: number, nowMs: number, present: (session: SessionView) => boolean = () => true): WriteChoice => {
  const linked = sessions.filter((session) => session.prNumbers.includes(number))
    .sort((a, b) => Date.parse(b.lastAt ?? '') - Date.parse(a.lastAt ?? '') || 0)
  if (linked.length === 0) return { mode: 'generated', why: 'no session is linked to this PR' }
  const usable = linked.filter(forkable)
  if (usable.length === 0) return { mode: 'generated', why: 'no linked session can be continued headless here' }
  // a session whose directory is gone cannot be found by a fork, so it is passed over for one that can, or for a pack
  const placed = usable.filter(present)
  if (placed.length === 0) return { mode: 'generated', why: 'the directory each linked session ran in is gone' }
  const fresh = placed.filter((session) => session.lastAt !== null && nowMs - Date.parse(session.lastAt) <= writeMaxSessionAgeMs)
  const newest = fresh[0]
  if (newest === undefined) return { mode: 'generated', why: `every linked session is more than ${writeMaxSessionAgeMs / (24 * 60 * 60_000)} days old` }
  if (nowMs - Date.parse(newest.lastAt ?? '') < writeBusyMs) return { mode: 'busy', session: newest }
  return { mode: 'fork', session: newest }
}

// the one message the fork is sent: the document and where it goes, and that nothing else is to change
export const writeMessage = ({ repo, number, headSha, documentPath, prompt }: { repo: string, number: number, headSha: string | null, documentPath: string, prompt: string }): string => [
  `Write a handoff document for pull request #${number} of ${repo}, from what this session knows of the work.`,
  `Read ${prompt} first and follow it for what the document holds and how it is laid out.`,
  `Write it to ${documentPath}, the file this request names, and not to ${handoffFileOf(number)}, which a Fix or Update session may be writing.`,
  headSha === null ? 'The PR\'s head is not known here.' : `The PR's head is now ${headSha}.`,
  'On the document\'s PR line, name the full SHA of the last head of the PR\'s branch this session saw, even when it is older than the PR\'s head now; Pit View stores the document at that commit. Never name a commit this session did not see.',
  'Do only that: change no other file, make no commit, push nothing, and make no GitHub write of any kind. Then stop.',
].join('\n')

export type ForkSpec = { command: string, args: string[], stdin: string | null, cwd: string, forkKey: string | null }

// the fork's command line: Claude under a new session id of Pit View's choosing, the message on stdin; Codex with its working root and sandbox between exec and fork, and the reports folder writable
export const forkInvocation = ({ session, cwd, home, message, claudeModel, codexModel, outputDir, newSessionId }: {
  session: SessionView, cwd: string, home: string, message: string, claudeModel: string, codexModel?: string, outputDir: string, newSessionId: string,
}): ForkSpec => {
  if (session.provider === 'claude') {
    return {
      command: 'claude',
      args: ['-p', '--resume', session.sessionId, '--fork-session', '--session-id', newSessionId, '--output-format', 'json', '--model', claudeModel, '--permission-mode', 'auto', '--add-dir', join(home, 'agents')],
      stdin: message,
      cwd,
      forkKey: `claude:${newSessionId}`,
    }
  }
  return {
    command: 'codex',
    args: ['exec', '--json', ...(codexModel === undefined ? [] : ['-m', codexModel]), '-C', cwd, '-s', 'workspace-write', '--add-dir', outputDir, 'fork', session.sessionId, message],
    stdin: null,
    cwd,
    // Codex names the fork's id in its first event, which is not read here
    forkKey: null,
  }
}

// a write in flight or the last one that failed, per PR, for the drawer to show
export type WriteState = { state: 'writing', startedAt: string, sessionKey: string } | { state: 'failed', startedAt: string, sessionKey: string, error: string }

export type WriteDeps = {
  spawn: Spawn
  kill: Kill
  timers: Timers
  clock: Clock
  home: string
  stateDir: string
  env: Record<string, string>
  log: (line: string) => void
  newSessionId?: () => string
  // reserves the PR on the launcher's per-PR concurrency guard for the life of the fork, so a fork never starts concurrently with an active or queued run and no run starts while the fork writes
  hold?: (repo: string, number: number, reason: string) => HoldResult
  // the file the fork must write, mtime included, read when it ends
  readDocument: (path: string) => Promise<{ text: string, mtimeMs: number } | null>
  // the document as written, stored at the head given; throws when it cannot be
  store: (input: { repo: string, number: number, headSha: string | null, sessionKey: string, body: string, sourcePath: string }) => Promise<unknown>
}

export type ForkRequest = { repo: string, number: number, headSha: string | null, session: SessionView, claudeModel: string, codexModel?: string }

export type Writer = {
  // starts the fork, or throws when one is already writing for this PR
  fork: (request: ForkRequest) => Promise<{ startedAt: string, sessionKey: string, forkKey: string | null }>
  state: (repo: string, number: number) => WriteState | null
  // resolves once every fork in flight has ended
  idle: () => Promise<void>
}

export class WriteBusyError extends Error {}
// a fork that cannot be made as things stand, such as one whose session's directory is gone with no clone to work from
export class WriteRefusedError extends Error {}

const prKey = (repo: string, number: number): string => `${repo}#${number}`

// where the fork works: the session's own directory, and only while it exists, since a Claude session is found through the directory it ran in; null once it is gone, and such a session is not forked
export const cwdOf = (session: SessionView, home: string): string | null => {
  const own = session.cwd === null ? null : expandHome(session.cwd, home)
  return own !== null && existsSync(own) ? own : null
}

// whether a session can be forked where it ran: its directory is still there
export const sessionPresent = (home: string) => (session: SessionView): boolean => cwdOf(session, home) !== null

// the output folder as Codex must be told it: through its symbolic links
const resolved = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

export const createWriter = (deps: WriteDeps): Writer => {
  const states = new Map<string, WriteState>()
  const running = new Set<Promise<void>>()
  const iso = (): string => new Date(deps.clock.now()).toISOString()

  const fork = async (request: ForkRequest): Promise<{ startedAt: string, sessionKey: string, forkKey: string | null }> => {
    const key = prKey(request.repo, request.number)
    if (states.get(key)?.state === 'writing') throw new WriteBusyError(`a handoff for #${request.number} is already being written`)
    const held = deps.hold?.(request.repo, request.number, `a handoff for #${request.number} is already being written`) ?? { ok: true as const, release: () => {} }
    if (!held.ok) throw new WriteBusyError(held.reason)
    const cwd = cwdOf(request.session, deps.home)
    if (cwd === null) {
      held.release()
      throw new WriteRefusedError(`the directory ${request.session.cwd ?? '(none)'} the session ran in is gone, so it cannot be forked; ask again for a generated pack`)
    }
    const startedAt = iso()
    const startMs = deps.clock.now()
    const sessionKey = request.session.key
    states.set(key, { state: 'writing', startedAt, sessionKey })
    // a file of its own, never HANDOFF-<n>.md, which a Fix or Update session of the same PR may be writing at the same time; removed once read
    const outputDir = join(deps.home, 'agents', 'output')
    const documentPath = join(outputDir, `HANDOFF-${request.number}-write-${startMs}.md`)
    const fail = (error: string): void => {
      states.set(key, { state: 'failed', startedAt, sessionKey, error })
      deps.log(`handoff for #${request.number}: ${error}`)
    }
    let spec: ForkSpec
    let exited: Promise<Exit>
    let timedOut = false
    try {
      const message = writeMessage({ repo: request.repo, number: request.number, headSha: request.headSha, documentPath, prompt: join(deps.home, 'agents', 'prompts', 'handoff', 'handoff-document.md') })
      spec = forkInvocation({
        session: request.session,
        cwd,
        home: deps.home,
        message,
        claudeModel: request.claudeModel,
        ...(request.codexModel === undefined ? {} : { codexModel: request.codexModel }),
        outputDir: resolved(outputDir),
        newSessionId: (deps.newSessionId ?? randomUUID)(),
      })
      const dir = join(deps.stateDir, 'handoffs', 'writes')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await mkdir(outputDir, { recursive: true })
      const stem = join(dir, `${startedAt.replace(/[:.]/g, '-')}-${request.number}`)
      const child = deps.spawn({ command: spec.command, args: spec.args, cwd: spec.cwd, env: deps.env, stdoutPath: `${stem}.out`, stderrPath: `${stem}.err`, stdin: spec.stdin === null ? 'ignore' : 'pipe' })
      if (spec.stdin !== null) {
        child.stdin?.write(spec.stdin)
        child.stdin?.end()
      }
      let settled = false
      let killTimer: unknown = null
      const signalGroup = (signal: NodeJS.Signals): void => {
        if (settled || child.pid === null || child.ended?.() === true) return
        try {
          deps.kill(-child.pid, signal)
        } catch (error) {
          deps.log(`handoff for #${request.number}: cannot send ${signal} to process group ${child.pid}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const timer = deps.timers.set(() => {
        if (settled || child.ended?.() === true) return
        timedOut = true
        signalGroup('SIGTERM')
        killTimer = deps.timers.set(() => {
          killTimer = null
          signalGroup('SIGKILL')
        }, writeStopGraceMs)
      }, writeTimeoutMs)
      exited = child.exited.finally(() => {
        settled = true
        deps.timers.clear(timer)
        if (killTimer !== null) {
          deps.timers.clear(killTimer)
          killTimer = null
        }
      })
    } catch (error) {
      fail(`the fork could not start: ${error instanceof Error ? error.message : String(error)}`)
      held.release()
      throw error
    }
    const done = exited.then(async (exit) => {
      if (timedOut) {
        await rm(documentPath, { force: true })
        fail(`the fork timed out after ${writeTimeoutMs / 60_000} minutes`)
        return
      }
      const read = await deps.readDocument(documentPath).finally(() => rm(documentPath, { force: true }))
      if (read === null || read.mtimeMs < startMs - 1000) {
        fail(exit.error ?? `the fork ended (${exit.code === null ? `signal ${exit.signal ?? 'unknown'}` : `exit ${exit.code}`}) without writing ${basename(documentPath)}`)
        return
      }
      // stored at the commit the document says it describes, which may be older than the head the fork was given
      await deps.store({ repo: request.repo, number: request.number, headSha: documentHead(read.text, request.number, request.headSha), sessionKey, body: read.text, sourcePath: documentPath })
      states.delete(key)
      deps.log(`handoff for #${request.number}: written by a fork of ${sessionKey}${exit.code === 0 ? '' : ` (it ended with exit ${exit.code ?? exit.signal ?? 'unknown'})`}`)
    }).catch((error: unknown) => fail(`the handoff could not be stored: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => held.release())
    running.add(done)
    void done.finally(() => running.delete(done))
    return { startedAt, sessionKey, forkKey: spec.forkKey }
  }

  return {
    fork,
    state: (repo, number) => states.get(prKey(repo, number)) ?? null,
    idle: async () => {
      while (running.size > 0) await Promise.all([...running])
    },
  }
}
