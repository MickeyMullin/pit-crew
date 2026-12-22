// test/context-world.ts
// the context rule's rig: the real launcher and stores, a fake claude, and a real git clone with real worktrees, all in a temp home. Every repository, branch, and session is invented
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openCache } from '../src/cache.ts'
import type { Run } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config, RunnerName } from '../src/config.ts'
import { createDeliverer } from '../src/context.ts'
import type { ContextDeps, DeliverRequest, Deliverer } from '../src/context.ts'
import { openDeliveryStore } from '../src/deliverystore.ts'
import type { Delivery } from '../src/deliverystore.ts'
import { commandRunner, createGh } from '../src/github.ts'
import type { Runner } from '../src/github.ts'
import type { HandoffRecord } from '../src/handoffs.ts'
import { createLauncher, createReviewLine, updateRequest } from '../src/launcher.ts'
import type { Launcher } from '../src/launcher.ts'
import type { ProviderProblems } from '../src/providers.ts'
import type { SessionView } from '../src/sessions.ts'
import { openWorkStore } from '../src/workstore.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeLaunch, fakeTime, fixResult, fixtureRunner, tempDir } from './helpers.ts'

export const repo = scenario.repo
export const head101 = 'e37eacd2ed3b5053796e287306e816198192777d'
export const branch101 = 'fix/webhook-retry'
export const minute = 60_000
export const day = 24 * 60 * minute

// git with no config but the repository's own
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: 'tester@example.test', GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: 'tester@example.test' }
export const git = (at: string, ...args: string[]): string => execFileSync('git', ['-C', at, ...args], { env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

export const contextWorld = async ({ config = {} }: { config?: Partial<Config> } = {}) => {
  const temp = await tempDir()
  const home = await realpath(temp.dir)
  const clone = join(home, 'dev', 'orbit')
  const trees = join(home, 'trees')
  const stateDir = join(home, '.local', 'state', 'pit-view')
  const projects = join(home, '.claude', 'projects', 'invented')
  for (const dir of [clone, trees, projects, join(home, 'agents', 'output'), join(home, 'agents', 'worktrees')]) await mkdir(dir, { recursive: true })
  git(clone, 'init', '-q', '-b', 'main')
  git(clone, 'remote', 'add', 'origin', `git@github.com:${repo}.git`)
  git(clone, 'commit', '-q', '--allow-empty', '-m', 'Invented: start')
  git(clone, 'branch', branch101)
  git(clone, 'branch', 'other')

  const time = fakeTime()
  const settings = { current: { ...defaultConfig(), repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', ...config } as Config }
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const launch = fakeLaunch()
  let ids = 0
  const realGit = commandRunner('git')
  // every git call the rule makes, and a step a test runs before one
  const gitCalls: { args: string[], env: Record<string, string> | undefined }[] = []
  const before: { current: ((args: string[]) => void | Promise<void>) | null } = { current: null }
  const runGit: Runner = async (args, options) => {
    gitCalls.push({ args, env: options?.env as Record<string, string> | undefined })
    await before.current?.(args)
    return realGit(args, options)
  }
  const sessions: SessionView[] = []
  const handoffs: { record: HandoffRecord, text: string | null }[] = []
  const packs: string[] = []
  const world = { head: head101 as string | null, standing: null as string | null, packProblem: null as string | null, refreshes: 0, refreshOk: true, problems: {} as ProviderProblems }
  const logs: string[] = []
  let work = openWorkStore({ stateDir })
  const made: { launcher: Launcher, deliverer: Deliverer }[] = []

  const make = () => {
    const store = openDeliveryStore({ db: work.db, clock: time.clock })
    const launcher = createLauncher({
      cache, gh: createGh(fixtureRunner().runner), git: realGit, spawn: (request) => launch.deps.spawn(request), fs: launch.deps.fs, kill: launch.deps.kill, procs: launch.deps.procs,
      clock: time.clock, timers: time.timers, config: () => settings.current, home, stateDir, env: launch.deps.env,
      newSessionId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
      onWatch: () => {}, onChange: () => {}, contextBase: store.baseOf, log: (line) => logs.push(line),
      line: createReviewLine({ config: () => settings.current, timers: time.timers }),
    })
    const deps: ContextDeps = {
      store, launcher, git: runGit, problems: async () => world.problems, home, clock: time.clock, timers: time.timers, timeZone: scenario.timeZone, config: () => settings.current,
      sessions: async () => sessions, run: (id) => cache.getRun(id),
      handoffs: {
        list: () => handoffs.map((entry) => entry.record),
        read: async (id) => {
          const found = handoffs.find((entry) => entry.record.id === id)
          return found === undefined ? null : found.text === null ? { record: found.record, problem: 'its copy is gone' } : { record: found.record, text: found.text }
        },
      },
      pack: async (_repo, number, why) => {
        if (world.packProblem !== null) throw new Error(world.packProblem)
        packs.push(why)
        return { id: 90 + packs.length, text: `# Invented pack for #${number}\n` }
      },
      prHead: () => world.head,
      refresh: async () => {
        world.refreshes++
        return world.refreshOk
      },
      standing: (delivery: Delivery) => world.standing ?? (delivery.headSha !== null && delivery.headSha !== world.head ? `#${delivery.number}'s head moved from ${delivery.headSha.slice(0, 7)} to ${world.head?.slice(0, 7) ?? 'nothing'}` : null),
      log: (line) => logs.push(line),
    }
    const deliverer = createDeliverer(deps)
    const entry = { launcher, deliverer, store, deps }
    made.push(entry)
    return entry
  }
  const first = make()

  const claude = { file: (id: string) => join(projects, `${id}.jsonl`) }
  // a session linked to PR 101 with a real file, last written so long ago
  const session = async (id: string, patch: Partial<SessionView> = {}, writtenAgo = 60 * minute): Promise<SessionView> => {
    const path = claude.file(id)
    await writeFile(path, `{"type":"user","sessionId":"${id}"}\n`)
    await touch(id, writtenAgo)
    const view: SessionView = {
      key: `claude:${id}`, provider: 'claude', sessionId: id, origin: 'discovered', entrypoint: 'claude-desktop', cwd: clone, branch: branch101, title: 'Invented session',
      prNumbers: [101], prVia: 'prLink', parentKey: null, runId: null, firstAt: '2026-10-14T15:00:00.000Z', lastAt: new Date(time.clock.now() - writtenAgo).toISOString(), file: { path, size: 40 }, ...patch,
    }
    sessions.push(view)
    return view
  }
  const touch = async (id: string, writtenAgo: number): Promise<void> => {
    const at = new Date(time.clock.now() - writtenAgo)
    await utimes(claude.file(id), at, at)
  }
  // the same, written by Codex: its rollout names what opened it
  const codexSession = async (id: string, patch: Partial<SessionView> = {}, { opening = 'Invented request', source = 'vscode' as unknown, writtenAgo = 60 * minute } = {}): Promise<SessionView> => {
    const view = await session(id, { key: `codex:${id}`, provider: 'codex', entrypoint: 'Codex Desktop', ...patch }, writtenAgo)
    await writeFile(claude.file(id), [
      { type: 'session_meta', payload: { id, source } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: opening }] } },
    ].map((entry) => `${JSON.stringify(entry)}\n`).join(''))
    await touch(id, writtenAgo)
    return view
  }
  // a finished run of Pit View's with its session
  const ranSession = async (patch: Partial<SessionView> = {}, { writtenAgo = 60 * minute, command = 'fix-pr', cost = 1.5, runner = 'claude' }: { writtenAgo?: number, command?: string, cost?: number, runner?: RunnerName } = {}): Promise<{ run: Run, view: SessionView }> => {
    const started = await first.launcher.start({ repo, number: 101, command, args: ['101'], label: 'Fix session', runner })
    const child = launch.children.at(-1)!
    await child.stream(runner === 'codex' ? { type: 'thread.started', thread_id: `invented-thread-${started.id}` } : { type: 'result', subtype: 'success', is_error: false, total_cost_usd: cost, session_id: started.sessionId, result: 'done' })
    await child.result(fixResult())
    child.exit(0)
    const run = await first.launcher.settled(started.id)
    launch.children.length = 0
    const own: Partial<SessionView> = { origin: 'pitview', runId: run.id, prVia: 'run', ...patch }
    return { run, view: runner === 'codex' ? await codexSession(run.sessionId!, { entrypoint: 'codex_exec', ...own }, { writtenAgo }) : await session(run.sessionId!, { entrypoint: 'sdk-cli', ...own }, writtenAgo) }
  }
  const handoff = (id: number, text: string | null = `# Invented handoff ${id}\n`, patch: Partial<HandoffRecord> = {}): void => {
    handoffs.unshift({ text, record: { id, repo, prNumber: 101, dispatchId: null, headSha: head101, sessionKey: 'claude:earlier', kind: 'session', path: '~/x.md', sha256: 'x', createdAt: '2026-10-20T00:00:00.000Z', runId: 3, command: 'fix-pr', sourcePath: null, actor: null, ...patch } })
  }
  const fix = (patch: Partial<DeliverRequest> = {}): DeliverRequest => ({ request: { repo, number: 101, command: 'fix-pr', args: ['101', '--source=local'], label: 'Fix session' }, headSha: head101, base: 'main', viewer: scenario.viewer, actor: 'page', fresh: false, ...patch })
  const resolve = (patch: Partial<DeliverRequest> = {}): DeliverRequest => fix({ request: updateRequest(repo, 101, head101, 'resolveConflicts') as DeliverRequest['request'], ...patch })
  // a worktree of the branch, as a session's own directory was
  const worktree = (name: string, branch = branch101): string => {
    const path = join(trees, name)
    git(clone, 'worktree', 'add', '-q', path, branch)
    return path
  }

  return {
    ...first, home, clone, trees, stateDir, time, settings, cache, launch, sessions, handoffs, packs, world, logs, gitCalls, before, session, codexSession, touch, ranSession, handoff, fix, resolve, worktree,
    file: claude.file,
    exists: existsSync,
    // the server stopped and started again over the same files
    restart: async () => {
      for (const entry of made) await Promise.all([entry.deliverer.close(), entry.launcher.close()])
      work.close()
      work = openWorkStore({ stateDir })
      const entry = make()
      await entry.launcher.recover()
      entry.deliverer.recover()
      return entry
    },
    cleanup: async () => {
      for (const entry of made) await Promise.all([entry.deliverer.close(), entry.launcher.close()])
      work.close()
      cache.close()
      await temp.cleanup()
    },
    removeTree: (path: string) => rm(path, { recursive: true, force: true }),
    mtimeOf: async (path: string) => (await stat(path)).mtimeMs,
  }
}

export type ContextWorld = Awaited<ReturnType<typeof contextWorld>>
