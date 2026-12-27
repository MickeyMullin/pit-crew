// test/build-world.ts
// a started server for the tests of builds (section 13 of DESIGN.md, Builds): an invented Dispatch, fake runners, and a real clone of a real bare origin in the temp home, so a build's worktree and branch are git's own. Every task, ticket, register line, and constraint here is invented
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import type { BuildView } from '../src/buildstore.ts'
import type { RunnerName } from '../src/config.ts'
import { commandRunner } from '../src/github.ts'
import type { WorkItemDetail } from '../src/work.ts'
import { startServer } from '../src/server.ts'
import type { PitServer } from '../src/server.ts'
import { ask, startPlain } from './api-world.ts'
import type { Answer } from './api-world.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject } from './dispatch-world.ts'
import type { FakeDispatch, FakeTask } from './dispatch-world.ts'
import { fakeLaunch, fakeRemotes, fakeTime, fixtureRunner, waitFor } from './helpers.ts'
import type { FakeLaunch, FakeRunner, FakeTime } from './helpers.ts'
import { scenario } from './fixtures/scenario.ts'

const run = promisify(execFile)
// git with no config of the machine it runs on
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.test', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.test' }
export const git = async (cwd: string, ...args: string[]): Promise<string> => (await run('git', ['-C', cwd, ...args], { env: gitEnv })).stdout.trim()

// the fixture's draft PR of the viewer, which a build with this title and template opens
export const buildPr = 103
export const buildBranch = 'feat/fuzzy-customer-search'
export const buildTitle = 'Fuzzy customer search'
export const constraints = 'Every PR is a draft.\nIts title ends with the invented ticket key.'
export const summaryText = 'Adds the invented fuzzy search and its tests.'

export type BuildWorld = {
  server: PitServer
  home: string
  clone: string
  origin: string
  time: FakeTime
  launch: FakeLaunch
  world: FakeDispatch
  logs: string[]
  // what the server's git was asked, in order
  asked: string[][]
  // set to have something happen just before a git command of the server's runs
  gitHook: { before: ((args: string[]) => Promise<void>) | null }
  // the status checks made, what each was sent, and the word the next is answered with; never a real one
  checks: { count: number, word: string, sent: string[] }
  // the estimates run, by provider and arguments, and how the next is answered; never a real one
  estimates: { runs: { runner: RunnerName, args: string[] }[], answer: (runner: RunnerName, signal: AbortSignal | undefined) => Promise<{ code: number, stdout: string, stderr: string }> }
  // another server over the same home, as after a restart; the first must be closed
  restart: () => Promise<PitServer>
  cleanup: () => Promise<void>
}

export const startBuilds = async ({ config = {}, work = {}, runner = fixtureRunner(), launch = fakeLaunch(), task = {}, runners = {} }: { config?: Record<string, unknown>, work?: Record<string, unknown>, runner?: FakeRunner, launch?: FakeLaunch, task?: Partial<FakeTask>, runners?: Record<string, string> } = {}): Promise<BuildWorld> => {
  const world = fakeDispatch()
  world.add({ title: buildTitle, body: 'Match customer names that are nearly right.', checklist: [{ id: 1, text: 'A near miss is found', position: 0, checked: false, checkedAt: null, checkedBy: null }], ...task })
  const time = fakeTime()
  const real = commandRunner('git')
  const asked: string[][] = []
  const gitHook: BuildWorld['gitHook'] = { before: null }
  launch.deps.git = async (args, options) => {
    asked.push(args)
    await gitHook.before?.(args)
    // the clone's origin is a folder here, so what names the repository is answered for it
    if (args.includes('remote')) return { code: 0, stdout: fakeRemotes(scenario.repo), stderr: '' }
    return real(args, { ...options, env: { ...options?.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
  }
  launch.deps.runners = async () => runners
  let session = 0
  launch.deps.newSessionId = () => `00000000-0000-4000-8000-${String(++session).padStart(12, '0')}`
  const checks: BuildWorld['checks'] = { count: 0, word: 'working', sent: [] }
  const checkRunner = async (...asked: unknown[]) => {
    checks.count += 1
    checks.sent.push(JSON.stringify(asked))
    return { code: 0, stdout: `${checks.word}\n`, stderr: '' }
  }
  const estimates: BuildWorld['estimates'] = { runs: [], answer: async () => ({ code: 0, stdout: 'large: it touches every invented part\n', stderr: '' }) }
  const estimator = (runner: RunnerName) => (args: string[], options?: { signal?: AbortSignal }) => {
    estimates.runs.push({ runner, args })
    return estimates.answer(runner, options?.signal)
  }
  const extra = { checkRunner, estimateRunners: { claude: estimator('claude'), codex: estimator('codex') }, clock: time.clock, timers: time.timers, dispatch: { fetch: world.fetch, socket: null }, launch: launch.deps }
  const started = await startPlain({ runner, config: { work: { dispatchUrl: fakeDispatchUrl, project: fakeProject, branchTemplate: '{type}/{slug}', constraints, ...work }, cloneDir: '~/clone', ...config }, extra })
  const { home, logs } = started
  const [origin, clone] = [join(home, 'origin.git'), join(home, 'clone')]
  await mkdir(clone, { recursive: true })
  await git(home, 'init', '--quiet', '--bare', '--initial-branch=main', origin)
  await git(home, 'init', '--quiet', '--initial-branch=main', clone)
  await writeFile(join(clone, 'README.md'), 'invented\n')
  await git(clone, 'add', '.')
  await git(clone, 'commit', '--quiet', '-m', 'First')
  await git(clone, 'remote', 'add', 'origin', origin)
  await git(clone, 'push', '--quiet', 'origin', 'main')
  await started.server.work?.refresh()
  let current = started.server
  return {
    get server () {
      return current
    },
    home, clone, origin, time, launch, world, logs, asked, gitHook, checks, estimates,
    restart: async () => {
      const configDir = join(home, '.config', 'pit-view')
      current = await startServer({
        home, port: 0, runner: runner.runner, timeZone: scenario.timeZone, configPath: join(configDir, 'config.json'), cachePath: join(home, '.local', 'state', 'pit-view', 'cache.sqlite'), stateDir: join(home, '.local', 'state', 'pit-view'), publicDir: join(home, 'public'), log: (line) => logs.push(line), pageSize: scenario.pageSize, ...extra,
      })
      return current
    },
    cleanup: async () => {
      if (current === started.server) return started.cleanup()
      await current.close()
      await rm(home, { recursive: true, force: true })
    },
  }
}

// the OpenRouter key the Hermes profile of a temp home holds, without which no Hermes build starts
export const plantKey = async (home: string, key: string): Promise<void> => {
  const dir = join(home, '.hermes', 'profiles', 'pitview')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, '.env'), `OPENROUTER_API_KEY=${key}\n`, { mode: 0o600 })
}

// an earlier build of some other item that finished on this model, which is what has the model offered
export const proveModel = (home: string, runner: 'agy' | 'hermes', model: string, provider: string | null = null, over: { status?: string, seen?: 0 | 1 } = {}): void => {
  const db = new DatabaseSync(join(home, '.local', 'state', 'pit-view', 'work.sqlite'))
  try {
    db.prepare('INSERT INTO builds (repo, dispatch_url, dispatch_id, actor, kind, runner, model, provider, model_source, status, started_at, pr_number, pr_seen) VALUES (?, ?, 9001, ?, ?, ?, ?, ?, ?, ?, ?, 9, ?)')
      .run('octo-example/earlier', 'http://earlier.example.test', 'viewer', 'start', runner, model, provider, 'picked', over.status ?? 'done', '2026-10-01T12:00:00.000Z', over.seen ?? 1)
  } finally {
    db.close()
  }
}

export const page = (server: PitServer): Record<string, string> => ({ 'X-Pit-View-Token': server.token, Origin: server.url })
export const body = <T>(answer: Answer): T => JSON.parse(answer.body) as T
export const post = (server: PitServer, path: string, sent?: unknown): Promise<Answer> => ask(server.port, 'POST', path, page(server), sent === undefined ? undefined : JSON.stringify(sent))
export const itemOf = async (server: PitServer, id = 1001): Promise<WorkItemDetail> => body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${id}`))
export const buildsOf = async (server: PitServer, id = 1001): Promise<BuildView[]> => body<{ builds: BuildView[] }>(await ask(server.port, 'GET', `/api/work/${id}/builds`)).builds

// a start that must work, answering the build
export const startBuild = async (server: PitServer, sent: Record<string, unknown> = { runner: 'claude' }, id = 1001): Promise<BuildView> => {
  const answer = await post(server, `/api/work/${id}/start`, sent)
  if (answer.status !== 201) throw new Error(`the start was refused: ${answer.status} ${answer.body}`)
  return body<BuildView>(answer)
}

export const buildDir = (home: string, id: number): string => join(home, '.local', 'state', 'pit-view', 'builds', String(id))
export const briefOf = (home: string, id: number): Promise<string> => readFile(join(buildDir(home, id), 'extra-instructions.txt'), 'utf8')

export const resultOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'pit-crew/build-result@1', command: 'build-item', status: 'done', branch: buildBranch, pr: buildPr, handoff: null, summary: summaryText, question: null, error: null, ...over,
})
export const questionResult = (question: string, over: Record<string, unknown> = {}): Record<string, unknown> => resultOf({ status: 'needsInput', pr: null, question, ...over })

export const handoffText = `# Handoff: Fuzzy customer search\n\nPR: #${buildPr} \`${buildBranch}\` @ \`6d5d12c\` into \`main\`\nWritten by: build-item\n\nAn invented handoff.\n`
// the handoff a finished build leaves, and the path its result names
export const leaveHandoff = async (home: string, id: number, text = handoffText): Promise<string> => {
  const path = join(buildDir(home, id), 'HANDOFF.md')
  await writeFile(path, text)
  return path
}

// the build's process ends with this result, and the build is settled
export const finish = async ({ server, launch, home }: Pick<BuildWorld, 'server' | 'launch' | 'home'>, id: number, result: Record<string, unknown> | null): Promise<BuildView> => {
  const settled = server.builds!.settled(id)
  const child = launch.children.find((each) => each.runDir === buildDir(home, id))!
  if (result !== null) await child.result(result)
  child.exit()
  return settled
}

// what Dispatch has been told once nothing is on its way
export const told = async (server: PitServer, world: FakeDispatch, count: number, id = 1001): Promise<string[]> => {
  await waitFor(() => (world.tasks.get(id)?.notes.length ?? 0) >= count)
  await server.builds!.retry()
  return world.tasks.get(id)!.notes.map((note) => note.text)
}
