// test/get-new-world.ts
// the invented repository of the fixtures as a fake GitHub for Get new: PRs opened since the fixtures' cycle can be added to it, listed by the open-PR query or only by the newest-created query, and each query can be held or made to fail on its own. Every name and number here is made up
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Config } from '../src/config.ts'
import type { RawNewResponse, RawOpenPr, RawOpenResponse } from '../src/github.ts'
import type { Patch } from '../src/poller.ts'
import { startServer } from '../src/server.ts'
import type { PitServer } from '../src/server.ts'
import { scenario } from './fixtures/scenario.ts'
import { failed, fakeLaunch, fakeRunner, fakeTime, field, fixtureRunner, gate, ok, openPage1, openPage2, tempDir } from './helpers.ts'
import type { FakeRunner, FakeTime, Gate } from './helpers.ts'

// a PR opened on GitHub since the fixtures' cycle: a fixture PR copied under a new number, author, and creation time; listed says whether the open-PR query returns it too
export type Opened = { pr: RawOpenPr, listed: boolean }

const fixtureNodes = async (): Promise<RawOpenPr[]> => [
  ...(await openPage1()).data.repository!.pullRequests.nodes,
  ...(await openPage2()).data.repository!.pullRequests.nodes,
]

// a fixture PR as a new one: its fields, a new number, title, and creation time, and changes on top
export const copyOf = async (from: number, number: number, createdAt: string, change: Partial<RawOpenPr> = {}): Promise<RawOpenPr> => {
  const source = (await fixtureNodes()).find((node) => node.number === from)
  if (source === undefined) throw new Error(`no fixture PR #${from}`)
  return { ...structuredClone(source), number, title: `invented PR ${number}`, url: `https://github.com/${scenario.repo}/pull/${number}`, headRefName: `feat/invented-${number}`, createdAt, updatedAt: createdAt, ...change }
}

export const isQuery = (args: string[], name: string): boolean =>
  args[0] === 'api' && args[1] === 'graphql' && (field(args, 'query') ?? '').includes(`query ${name}(`)

export type World = {
  runner: FakeRunner
  // PRs opened since the fixtures, newest or not; the newest-created query sorts them in
  opened: Opened[]
  // a cached PR as the newest-created query answers it, changed, to show that Get new never writes it
  changed: Map<number, Partial<RawOpenPr>>
  // while set, the newest-created query fails with this stderr: on every page, or with failNewAfterFirst only on the pages after the first
  failNew: string | null
  failNewAfterFirst: boolean
  // while set, the next newest-created query, or the next first open page, waits at the gate
  holdNew: Gate | null
  // while set, the next newest-created query for a page after the first waits at the gate
  holdNewLater: Gate | null
  holdOpen: Gate | null
}

export const createWorld = (): World => {
  const base = fixtureRunner()
  const world: World = {
    opened: [],
    changed: new Map(),
    failNew: null,
    failNewAfterFirst: false,
    holdNew: null,
    holdNewLater: null,
    holdOpen: null,
    runner: fakeRunner(async (args) => {
      if (isQuery(args, 'NewPullRequests')) {
        const held = world.holdNew
        world.holdNew = null
        if (held !== null) await held.hold()
        const after = field(args, 'after')
        const later = after === undefined ? null : world.holdNewLater
        if (later !== null) {
          world.holdNewLater = null
          await later.hold()
        }
        // fails every page while set, or only pages past the first while failNewAfterFirst is
        if (world.failNew !== null && (!world.failNewAfterFirst || after !== undefined)) return failed(world.failNew)
        const first = Number(field(args, 'first'))
        const offset = after === undefined ? 0 : Number(after.replace('new:', ''))
        const all = [...world.opened.map((entry) => entry.pr), ...(await fixtureNodes()).map((node) => ({ ...node, ...world.changed.get(node.number) }))]
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        const more = all.length > offset + first
        const answer: RawNewResponse = {
          data: {
            rateLimit: { cost: 1, remaining: 4990, resetAt: '2026-10-26T15:00:00Z' },
            repository: { defaultBranchRef: { name: scenario.defaultBranch }, pullRequests: { pageInfo: { hasNextPage: more, endCursor: more ? `new:${offset + first}` : null }, nodes: all.slice(offset, offset + first) } },
          },
        }
        return ok(JSON.stringify(answer))
      }
      if (isQuery(args, 'OpenPullRequests') && field(args, 'after') === undefined) {
        const held = world.holdOpen
        world.holdOpen = null
        if (held !== null) await held.hold()
        const page: RawOpenResponse = await openPage1()
        const listed = world.opened.filter((entry) => entry.listed).map((entry) => entry.pr)
        page.data.repository!.pullRequests.nodes = [...listed, ...page.data.repository!.pullRequests.nodes]
        return ok(JSON.stringify(page))
      }
      // an opened PR read on its own, as a row's Refresh reads it
      const single = isQuery(args, 'SinglePullRequest') ? world.opened.find((entry) => entry.pr.number === Number(field(args, 'number'))) : undefined
      if (single !== undefined) {
        return ok(JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 4990, resetAt: '2026-10-26T15:00:00Z' }, repository: { defaultBranchRef: { name: scenario.defaultBranch }, pullRequest: { ...single.pr, state: 'OPEN' } } } }))
      }
      return base.runner(args)
    }),
  }
  return world
}

export const newCalls = (world: World): string[][] => world.runner.calls.filter((call) => isQuery(call.args, 'NewPullRequests')).map((call) => call.args)

export type Harness = { server: PitServer, time: FakeTime, world: World, home: string, base: string, cleanup: () => Promise<void> }

// a server over the world, with the fixtures' cycle already in the cache
export const setup = async (config: Partial<Config> = {}): Promise<Harness> => {
  const { dir: home, cleanup: removeHome } = await tempDir()
  const configPath = join(home, '.config', 'pit-view', 'config.json')
  await mkdir(join(configPath, '..'), { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo: scenario.repo, viewer: scenario.viewer, ...config }), 'utf8')
  const time = fakeTime()
  const world = createWorld()
  const server = await startServer({
    home,
    port: 0,
    runner: world.runner.runner,
    clock: time.clock,
    timers: time.timers,
    timeZone: scenario.timeZone,
    configPath,
    cachePath: join(home, '.local', 'state', 'pit-view', 'cache.sqlite'),
    stateDir: join(home, '.local', 'state', 'pit-view'),
    publicDir: join(home, 'public'),
    launch: fakeLaunch().deps,
    log: () => {},
    pageSize: scenario.pageSize,
  })
  server.poller.refresh('manual')
  await server.poller.idle()
  await server.router?.idle()
  return {
    server,
    time,
    world,
    home,
    base: server.url,
    cleanup: async () => {
      await server.close()
      await removeHome()
    },
  }
}

// an event stream as a page holds it: patches in order, read until one says what is wanted
export const openStream = async (base: string, query: string) => {
  const controller = new AbortController()
  const response = await fetch(`${base}/api/events?${query}`, { signal: controller.signal })
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const patches: Patch[] = []
  const read = async (): Promise<void> => {
    const { value, done } = await reader.read()
    if (done) throw new Error('the stream ended')
    buffer += decoder.decode(value, { stream: true })
    for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
      const text = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      if (text.startsWith('event: patch\n')) patches.push(JSON.parse(text.slice(text.indexOf('data: ') + 6)) as Patch)
    }
  }
  // bounded, so a patch that never comes fails its test rather than holding the run open
  const until = async (wanted: (patch: Patch) => boolean): Promise<Patch> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the patch waited for never arrived')), 10_000)
    })
    try {
      for (;;) {
        const found = patches.find(wanted)
        if (found !== undefined) return found
        await Promise.race([read(), expired])
      }
    } finally {
      clearTimeout(timer)
    }
  }
  const close = (): void => {
    controller.abort()
    reader.cancel().catch(() => {})
  }
  return { patches, until, close }
}

export { gate }
