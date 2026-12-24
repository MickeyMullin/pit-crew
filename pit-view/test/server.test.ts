// test/server.test.ts
import assert from 'node:assert/strict'
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultAutoReview } from '../src/autoreview.ts'
import { openCache } from '../src/cache.ts'
import type { ReportEntry } from '../src/reportlist.ts'
import type { Config } from '../src/config.ts'
import type { Notice } from '../src/notify.ts'
import { serializeReleaseLog } from '../src/releaselog.ts'
import type { Patch, View } from '../src/poller.ts'
import { keyPrefix } from '../src/openrouter.ts'
import { readMissingCommands } from '../src/commands.ts'
import { hostAllowed, isRegularFile, originAllowed, PortInUseError, resolveRuntime, startServer } from '../src/server.ts'
import type { PitServer } from '../src/server.ts'
import { iso } from '../src/time.ts'
import { cellModel, showsMerge, showsReReview } from '../public/agent.ts'
import { scenario } from './fixtures/scenario.ts'
import { ciStateOf } from '../src/derive.ts'
import type { LastReadings, MineRow, OpenRow } from '../src/derive.ts'
import type { RawOpenPr, RunResult } from '../src/github.ts'
import { closedSearch, conductorCall, emptySweepResult, failed, fakeLaunch, fakeRunner, fakeTime, field, fixtureRunner, gate, gatedRunner, githubCalls, ok, openPage1, openPage2, reviewResult, singlePr, sweepResult, tempDir, waitFor } from './helpers.ts'
import type { FakeLaunch, FakeRunner, FakeTime, Gate } from './helpers.ts'

type Harness = { server: PitServer, time: FakeTime, runner: FakeRunner, launch: FakeLaunch, home: string, configPath: string, base: string, cleanup: () => Promise<void> }

const setup = async ({ config = {}, runner = fixtureRunner(), files = {}, launch = fakeLaunch(), deliver, releaseLog, log = () => {} }: {
  config?: Partial<Config>
  runner?: FakeRunner
  launch?: FakeLaunch
  // receives what would reach the OS; nothing is delivered when left out
  deliver?: (notice: Notice) => Promise<void>
  // files under the temp home, path to contents
  files?: Record<string, string | Buffer>
  // a path under the temp home for the release log the version label reads; no label when left out
  releaseLog?: string
  log?: (line: string) => void
} = {}): Promise<Harness> => {
  const { dir: home, cleanup: removeHome } = await tempDir()
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(join(home, path, '..'), { recursive: true })
    await writeFile(join(home, path), contents)
  }
  const configPath = join(home, '.config', 'pit-view', 'config.json')
  await mkdir(join(configPath, '..'), { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo: scenario.repo, viewer: scenario.viewer, ...config }), 'utf8')
  const time = fakeTime()
  const server = await startServer({
    home,
    port: 0,
    runner: runner.runner,
    clock: time.clock,
    timers: time.timers,
    timeZone: scenario.timeZone,
    configPath,
    cachePath: join(home, '.local', 'state', 'pit-view', 'cache.sqlite'),
    stateDir: join(home, '.local', 'state', 'pit-view'),
    publicDir: join(home, 'public'),
    ...(releaseLog === undefined ? {} : { releaseLogPath: join(home, releaseLog) }),
    launch: launch.deps,
    log,
    pageSize: scenario.pageSize,
    deliver,
  })
  // closes the server the harness holds now, which a restart may have replaced
  const cleanup = async (): Promise<void> => {
    await harness.server.close()
    await removeHome()
  }
  const harness: Harness = { server, time, runner, launch, home, configPath, base: server.url, cleanup }
  return harness
}

const getJson = async <T>(url: string): Promise<{ status: number, body: T }> => {
  const response = await fetch(url)
  return { status: response.status, body: await response.json() as T }
}

const send = async (url: string, method: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number, body: Record<string, unknown> }> => {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

// a save as the Settings page makes it, with its Origin and its token
const saveConfigAs = (server: PitServer, body: unknown): Promise<{ status: number, body: Record<string, unknown> }> =>
  send(`${server.url}/api/config`, 'PUT', body, { Origin: server.url, 'x-pit-view-token': server.token })

// a raw request, for headers fetch will not let a test set (Host) or paths it would normalize
const raw = (port: number, path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number, type: string, body: string }> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })

// an event stream reader: frames are split on blank lines
const openStream = async (base: string, query: string) => {
  const controller = new AbortController()
  const response = await fetch(`${base}/api/events?${query}`, { signal: controller.signal })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const frame = async (): Promise<string> => {
    for (;;) {
      const end = buffer.indexOf('\n\n')
      if (end >= 0) {
        const text = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        return text
      }
      const { value, done } = await reader.read()
      if (done) throw new Error('the stream ended')
      buffer += decoder.decode(value, { stream: true })
    }
  }
  const patch = async (): Promise<Patch> => {
    for (;;) {
      const text = await frame()
      if (!text.startsWith('event: patch\n')) continue
      return JSON.parse(text.slice(text.indexOf('data: ') + 6)) as Patch
    }
  }
  // patches up to and including the one that ends the current cycle
  const untilCycleEnds = async (): Promise<Patch[]> => {
    const patches: Patch[] = []
    for (;;) {
      const next = await patch()
      patches.push(next)
      if (next.sync?.cycle !== null && next.sync?.cycle !== undefined && next.sync.cycle.state !== 'running') return patches
    }
  }
  // the first patch that says what a test is waiting for, passing over those before it
  // bounded, so a patch that never comes fails its test rather than holding the whole run open
  const until = (wanted: (next: Patch) => boolean): Promise<Patch> => {
    const search = async (): Promise<Patch> => {
      for (;;) {
        const next = await patch()
        if (wanted(next)) return next
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the patch waited for never arrived')), 15_000)
    })
    return Promise.race([search(), expired]).finally(() => clearTimeout(timer))
  }
  const close = (): void => {
    controller.abort()
    reader.cancel().catch(() => {})
  }
  return { frame, patch, until, untilCycleEnds, close }
}

const until = async (check: () => boolean): Promise<void> => {
  for (let tries = 0; tries < 200 && !check(); tries += 1) await delay(5)
  assert.ok(check(), 'condition reached')
}

test('GET /api/view answers from the cache at once, with no GitHub call', async () => {
  const h = await setup()
  try {
    const { status, body } = await getJson<View>(`${h.base}/api/view`)
    assert.equal(status, 200)
    assert.equal(body.version, 0)
    assert.equal(body.repo, scenario.repo)
    assert.equal(body.viewer.login, scenario.viewer)
    assert.equal(body.autoReview, null)
    assert.equal(body.sync.cycle, null)
    assert.equal(body.sync.refreshSeconds, 300)
    assert.deepEqual(body.sync.ui, { activeClients: 0, nextCycleAt: null })
    assert.equal(body.sync.sections.open.state, 'loading')
    assert.deepEqual(body.mine.groups.map((group) => group.key), ['changesRequested', 'readyToMerge', 'awaitingReview', 'drafts'])
    assert.equal(h.runner.calls.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('the event stream registers the client, starts the active cycle and streams versioned patches', async () => {
  const h = await setup()
  try {
    const stream = await openStream(h.base, 'client=tab-1&visible=true&paused=false')
    const patches = await stream.untilCycleEnds()
    patches.forEach((patch, index) => assert.equal(patch.version, index + 1))
    assert.equal(patches[0]?.sync?.cycle?.trigger, 'active')
    assert.equal(patches[patches.length - 1]?.sync?.cycle?.state, 'finished')
    // the fix router looks at what the cycle read, and its page part follows
    patches.push(await stream.patch())
    assert.deepEqual(patches[patches.length - 1]?.router?.items.map((item) => [item.number, item.kind, item.state]), [[101, 'changesRequested', 'open']])
    assert.equal(patches[patches.length - 1]?.router?.enabled, false)
    assert.equal(h.server.clients.size(), 1)

    // the cache now answers with everything the patches carried
    const { body: view } = await getJson<View>(`${h.base}/api/view`)
    assert.equal(view.version, patches.length)
    assert.equal(view.sync.cycle?.trigger, 'active')
    assert.equal(view.sync.ui.activeClients, 1)
    assert.equal(view.counts.mine.open + view.counts.others.open, 17)

    // hiding is reported by POST and patches the shared polling state
    assert.deepEqual((await send(`${h.base}/api/clients/tab-1`, 'POST', { visible: false, paused: false })).body, { active: false, cycle: null })
    const hidden = await stream.patch()
    assert.equal(hidden.version, patches.length + 1)
    assert.deepEqual(hidden.sync?.ui, { activeClients: 0, nextCycleAt: null })
    assert.equal(h.time.pending(), 2, 'only the keepalive timer and the daily worktree cleanup are left')

    // returning within 30 seconds of the last start shows the cache and starts nothing
    assert.deepEqual((await send(`${h.base}/api/clients/tab-1`, 'POST', { visible: true, paused: false })).body, { active: true, cycle: null })
    const calls = githubCalls(h.runner).length
    assert.equal(calls > 0, true)

    // an id with no stream is unknown, and bad bodies are refused
    assert.equal((await send(`${h.base}/api/clients/tab-9`, 'POST', { visible: true, paused: false })).status, 404)
    assert.equal((await send(`${h.base}/api/clients/tab-1`, 'POST', { visible: 'yes' })).status, 400)
    assert.equal((await send(`${h.base}/api/clients/tab-1`, 'POST', '{"visible":true,"paused":false}', { 'Content-Type': 'text/plain' })).status, 415)

    stream.close()
    await until(() => h.server.clients.size() === 0)
    assert.equal(h.time.pending(), 1, 'no client, no timer but the daily worktree cleanup')
    assert.equal(githubCalls(h.runner).length, calls)
  } finally {
    await h.cleanup()
  }
})

test('a reload within the interval keeps the schedule: no active cycle on arrival, and the interval cycle on time', async () => {
  const h = await setup()
  try {
    const first = await openStream(h.base, 'client=load-1&visible=true&paused=false')
    await first.untilCycleEnds()
    await h.server.poller.idle()
    const startedAt = h.server.cache.latestCycle(scenario.repo)?.startedAt ?? ''
    first.close()
    await until(() => h.server.clients.size() === 0)

    // two minutes on, the page reloads carrying the start its browser stored: nothing runs
    h.time.advance(2 * 60_000)
    const calls = githubCalls(h.runner).length
    const reload = await openStream(h.base, `client=load-2&visible=true&paused=false&lastUpdate=${encodeURIComponent(startedAt)}`)
    const arrived = await reload.patch()
    assert.deepEqual(arrived.sync?.ui, { activeClients: 1, nextCycleAt: iso(Date.parse(startedAt) + 300_000) })
    assert.equal(githubCalls(h.runner).length, calls)
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.id, 1)

    // the interval cycle comes five minutes after the first start, not five after the reload
    h.time.advance(3 * 60_000)
    for (;;) {
      const next = await reload.patch()
      if (next.sync?.cycle?.id === 2 && next.sync.cycle.state !== 'running') break
    }
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.trigger, 'interval')
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.startedAt, iso(Date.parse(startedAt) + 300_000))
    await h.server.poller.idle()
    reload.close()
    await until(() => h.server.clients.size() === 0)

    // without a stored time, the same reload refreshes on arrival under the 30-second rule
    h.time.advance(2 * 60_000)
    const fresh = await openStream(h.base, 'client=load-3&visible=true&paused=false')
    const patches = await fresh.untilCycleEnds()
    assert.equal(patches.find((patch) => patch.sync?.cycle?.id === 3)?.sync?.cycle?.trigger, 'active')
    await h.server.poller.idle()
    fresh.close()

    assert.equal((await raw(h.server.port, '/api/events?client=load-4&lastUpdate=soon')).status, 400)
  } finally {
    await h.cleanup()
  }
})

test('a stream opened hidden or paused causes no cycle, and keepalives arrive every 30 seconds', async () => {
  const h = await setup()
  try {
    const hidden = await openStream(h.base, 'client=tab-1&visible=false&paused=false')
    const paused = await openStream(h.base, 'client=tab-2&visible=true&paused=true')
    assert.equal(await hidden.frame(), ': connected')
    assert.equal(await paused.frame(), ': connected')
    await until(() => h.server.clients.size() === 2)
    h.time.advance(30_000)
    assert.equal(await hidden.frame(), ': keepalive')
    assert.equal(await paused.frame(), ': keepalive')
    h.time.advance(60 * 60_000)
    assert.equal(githubCalls(h.runner).length, 0)
    assert.equal(h.server.cache.latestCycle(scenario.repo), null)
    // bad stream queries are refused
    assert.equal((await raw(h.server.port, '/api/events?client=a%20b')).status, 400)
    assert.equal((await raw(h.server.port, '/api/events?client=tab-3&visible=maybe')).status, 400)
    hidden.close()
    paused.close()
  } finally {
    await h.cleanup()
  }
})

test('an idle page counts as paused: no active cycle, no interval, and its first activity refreshes under the 30-second rule', async () => {
  const h = await setup()
  try {
    // opened idle (a reconnect while idle), the page starts nothing
    const stream = await openStream(h.base, 'client=tab-1&visible=true&paused=false&idle=true')
    assert.equal(await stream.frame(), ': connected')
    await until(() => h.server.clients.size() === 1)
    assert.deepEqual(h.server.clients.get('tab-1'), { visible: true, paused: false, idle: true })
    h.time.advance(60 * 60_000)
    assert.equal(githubCalls(h.runner).length, 0)

    // activity ends idle: the page is active and the active rule starts a cycle
    assert.deepEqual((await send(`${h.base}/api/clients/tab-1`, 'POST', { visible: true, paused: false, idle: false })).body, { active: true, cycle: 1 })
    await stream.untilCycleEnds()
    await h.server.poller.idle()
    // what the fix router saw in the cycle
    assert.equal((await stream.patch()).router?.items.length, 1)
    assert.equal(h.time.pending(), 3, 'the keepalive, the interval timer, and the daily worktree cleanup')

    // going idle while visible clears the interval timer and nextCycleAt, as pausing does
    assert.deepEqual((await send(`${h.base}/api/clients/tab-1`, 'POST', { visible: true, paused: false, idle: true })).body, { active: false, cycle: null })
    assert.deepEqual((await stream.patch()).sync?.ui, { activeClients: 0, nextCycleAt: null })
    assert.equal(h.time.pending(), 2, 'only the keepalive timer and the daily worktree cleanup are left')
    const calls = githubCalls(h.runner).length
    h.time.advance(3 * 60 * 60_000)
    assert.equal(githubCalls(h.runner).length, calls)

    // returning after hours refreshes once; a page that leaves idle out of its report is not idle
    assert.deepEqual((await send(`${h.base}/api/clients/tab-1`, 'POST', { visible: true, paused: false })).body, { active: true, cycle: 2 })
    const back = await stream.untilCycleEnds()
    assert.equal(back[0]?.sync?.cycle?.trigger, 'active')
    assert.equal((await send(`${h.base}/api/clients/tab-1`, 'POST', { visible: true, paused: false, idle: 'yes' })).status, 400)
    assert.equal((await raw(h.server.port, '/api/events?client=tab-2&idle=maybe')).status, 400)
    stream.close()
  } finally {
    await h.cleanup()
  }
})

test('POST /api/refresh starts a cycle whatever the clients, or joins the running one', async () => {
  const runner = gatedRunner(fixtureRunner())
  const h = await setup({ runner })
  try {
    assert.deepEqual((await send(`${h.base}/api/refresh`, 'POST')).body, { started: true, cycle: 1 })
    assert.deepEqual((await send(`${h.base}/api/refresh`, 'POST')).body, { started: false, cycle: 1 })
    // the view never waits on the held cycle
    const { body: view } = await getJson<View>(`${h.base}/api/view`)
    assert.equal(view.sync.cycle?.state, 'running')
    assert.equal(view.sync.cycle?.trigger, 'manual')
    runner.release()
    await h.server.poller.idle()
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.state, 'finished')
    assert.equal(h.time.pending(), 1, 'only the daily worktree cleanup')
  } finally {
    await h.cleanup()
  }
})

// GitHub unreachable: gh exits as it does with no network, then the network comes back
test('with GitHub unreachable the view still answers from the cache with the failed cycle and stale rows, and the next interval cycle recovers', async () => {
  const base = fixtureRunner()
  let reachable = true
  const runner = fakeRunner((args) => !reachable && args[0] === 'api' ? failed('error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com') : base.runner(args))
  const h = await setup({ runner })
  try {
    const stream = await openStream(h.base, 'client=tab-1&visible=true&paused=false')
    await stream.untilCycleEnds()
    const { body: before } = await getJson<View>(`${h.base}/api/view`)

    reachable = false
    h.time.advance(300_000)
    const failing = await stream.untilCycleEnds()
    const end = failing[failing.length - 1]!
    assert.equal(end.sync?.cycle?.trigger, 'interval')
    assert.equal(end.sync?.cycle?.state, 'failed')
    assert.match(end.sync?.cycle?.error ?? '', /error connecting/)
    // the end patch re-sends every row the cycle never reached, now stale
    assert.equal(end.rows.length, before.counts.mine.open + before.counts.others.open + before.counts.others.drafts)
    assert.ok(end.rows.every((row) => row.freshness.state === 'stale'))

    const { status, body: down } = await getJson<View>(`${h.base}/api/view`)
    assert.equal(status, 200)
    assert.deepEqual(down.counts, before.counts)
    assert.deepEqual(down.closed.today.rows, before.closed.today.rows)
    assert.equal(down.sync.lastSuccessAt, before.sync.lastSuccessAt)
    assert.deepEqual([down.sync.sections.open.state, down.sync.sections.closed.state], ['stale', 'stale'])
    assert.match(down.sync.sections.open.error ?? '', /error connecting/)
    assert.ok([...down.mine.groups, ...down.others.groups].every((group) => group.rows.every((row) => row.freshness.state === 'stale')))
    // the retry waits for the interval, as the banner says
    assert.equal(down.sync.ui.nextCycleAt, new Date(Date.parse(end.sync!.cycle!.startedAt) + 300_000).toISOString().replace('.000Z', 'Z'))

    reachable = true
    h.time.advance(300_000)
    const recovered = await stream.untilCycleEnds()
    assert.equal(recovered[recovered.length - 1]?.sync?.cycle?.state, 'finished')
    const { body: back } = await getJson<View>(`${h.base}/api/view`)
    assert.deepEqual([back.sync.sections.open.state, back.sync.sections.closed.state], ['current', 'current'])
    assert.ok([...back.mine.groups, ...back.others.groups].every((group) => group.rows.every((row) => row.freshness.state === 'current')))
    stream.close()
  } finally {
    await h.cleanup()
  }
})

test('with an empty cache and GitHub unreachable, the view answers with loading sections and the failed cycle', async () => {
  const runner = fakeRunner((args) => args[0] === 'api' ? failed('error connecting to api.github.com') : fixtureRunner().runner(args))
  const h = await setup({ runner })
  try {
    assert.deepEqual((await send(`${h.base}/api/refresh`, 'POST')).body, { started: true, cycle: 1 })
    await h.server.poller.idle()
    const { status, body: view } = await getJson<View>(`${h.base}/api/view`)
    assert.equal(status, 200)
    assert.equal(view.sync.cycle?.state, 'failed')
    assert.deepEqual([view.sync.sections.open.state, view.sync.sections.closed.state], ['loading', 'loading'])
    assert.equal(view.sync.lastSuccessAt, null)
    assert.ok(view.mine.groups.every((group) => group.rows.length === 0))
  } finally {
    await h.cleanup()
  }
})

test('GET and PUT /api/config read, validate and save the config, and a change that needs it starts a config cycle', async () => {
  const h = await setup()
  try {
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    assert.equal(stored.repo, scenario.repo)
    assert.equal(stored.refreshSeconds, 300)

    const bad = await saveConfigAs(h.server, { ...stored, refreshSeconds: 10 })
    assert.equal(bad.status, 400)
    assert.match(String(bad.body.error), /refreshSeconds/)
    assert.equal((await saveConfigAs(h.server, '{nope')).status, 400)

    const next = { ...stored, refreshSeconds: 60, people: [{ login: 'alex-mendez', alias: 'Alex', initials: 'AM', color: '#0F766E', avatar: 'github' }] }
    const saved = await saveConfigAs(h.server, next)
    assert.equal(saved.status, 200)
    assert.deepEqual(saved.body, next)
    assert.deepEqual(JSON.parse(await readFile(h.configPath, 'utf8')), next)
    await h.server.poller.idle()
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.trigger, 'config')
    const { body: view } = await getJson<View>(`${h.base}/api/view`)
    assert.equal(view.sync.refreshSeconds, 60)

    // display-only settings start no cycle
    const cycles = h.server.cache.latestCycle(scenario.repo)?.id
    assert.equal((await saveConfigAs(h.server, { ...next, density: 'compact' })).status, 200)
    await h.server.poller.idle()
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.id, cycles)
  } finally {
    await h.cleanup()
  }
})

test('PUT /api/config refuses Concurrent auto-reviews above Concurrent reviews on the autoReview.concurrency path, saves it at or below, and accepts a daily limit of 0', async () => {
  const h = await setup()
  try {
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    const base = { ...stored, maxConcurrentReviews: 2 }
    const auto = defaultAutoReview()
    const over = await saveConfigAs(h.server, { ...base, autoReview: { ...auto, concurrency: 3 } })
    assert.equal(over.status, 400)
    assert.equal(over.body.error, 'autoReview.concurrency must be no more than maxConcurrentReviews (2)')
    const equal = await saveConfigAs(h.server, { ...base, autoReview: { ...auto, concurrency: 2 } })
    assert.equal(equal.status, 200)
    // nothing was written by the refused save
    assert.equal((await getJson<Config>(`${h.base}/api/config`)).body.autoReview?.concurrency, 2)
    // lowering the cap below a saved Concurrent auto-reviews is refused the same way
    const lower = await saveConfigAs(h.server, { ...base, maxConcurrentReviews: 1, autoReview: { ...auto, concurrency: 2 } })
    assert.equal(lower.status, 400)
    assert.equal(lower.body.error, 'autoReview.concurrency must be no more than maxConcurrentReviews (1)')
    // a daily limit of 0 saves, and a negative one is refused with 0 or more
    const none = await saveConfigAs(h.server, { ...base, autoReview: { ...auto, dailyLimit: 0 } })
    assert.equal(none.status, 200)
    assert.equal((await getJson<Config>(`${h.base}/api/config`)).body.autoReview?.dailyLimit, 0)
    const negative = await saveConfigAs(h.server, { ...base, autoReview: { ...auto, dailyLimit: -1 } })
    assert.equal(negative.status, 400)
    assert.equal(negative.body.error, 'autoReview.dailyLimit must be a whole number of 0 or more')
  } finally {
    await h.cleanup()
  }
})

test('PUT /api/config refuses a model slug with a space or a leading dash, saves a sound registry and an unknown slot id, and GET reads the setting back', async () => {
  const h = await setup()
  try {
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    const entry = { id: 'mine', runner: 'hermes', provider: 'openrouter', model: 'vendor/model-x' }
    const spaced = await saveConfigAs(h.server, { ...stored, models: { registry: [{ ...entry, model: 'vendor/model x' }] } })
    assert.equal(spaced.status, 400)
    assert.match(String(spaced.body.error), /models\.registry\[0\] \(mine\): model must have no spaces/)
    const dashed = await saveConfigAs(h.server, { ...stored, models: { registry: [{ ...entry, model: '--force' }] } })
    assert.equal(dashed.status, 400)
    assert.match(String(dashed.body.error), /must not start with a dash/)
    // nothing was written by a refused save
    assert.equal((await getJson<Config>(`${h.base}/api/config`)).body.models, undefined)
    // an unknown slot id is a warning in Settings, not a refusal
    const models = { registry: [entry], slots: { stack: 'ghost' } }
    assert.equal((await saveConfigAs(h.server, { ...stored, models })).status, 200)
    assert.deepEqual((await getJson<Config>(`${h.base}/api/config`)).body.models, models)
  } finally {
    await h.cleanup()
  }
})

test('PUT /api/config stores only the known fields of a registry entry, and refuses a credential-like field by name', async () => {
  const h = await setup()
  try {
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    const entry = { id: 'mine', runner: 'hermes', provider: 'openrouter', model: 'vendor/model-x' }
    // an ordinary unknown field is dropped from the file, the response, and a later read
    const saved = await saveConfigAs(h.server, { ...stored, models: { registry: [{ ...entry, note: 'keep me out', color: 'red' }], slots: { stack: 'mine' } } })
    assert.equal(saved.status, 200)
    const expected = { registry: [entry], slots: { stack: 'mine' } }
    assert.deepEqual(saved.body.models, expected)
    assert.deepEqual(JSON.parse(await readFile(h.configPath, 'utf8')).models, expected)
    assert.deepEqual((await getJson<Config>(`${h.base}/api/config`)).body.models, expected)
    // a field whose name looks like a credential is refused, naming the field, and nothing is written
    for (const name of ['apiKey', 'secret', 'token', 'password', 'Authorization', 'bearer', 'credential', 'key']) {
      const refused = await saveConfigAs(h.server, { ...stored, models: { registry: [{ ...entry, [name]: 'sk-live-value' }] } })
      assert.equal(refused.status, 400, name)
      assert.match(String(refused.body.error), new RegExp(`models\\.registry\\[0\\]\\.${name}`), name)
      assert.doesNotMatch(String(refused.body.error), /sk-live-value/)
    }
    assert.doesNotMatch(await readFile(h.configPath, 'utf8'), /sk-live-value/)
    assert.deepEqual((await getJson<Config>(`${h.base}/api/config`)).body.models, expected)
  } finally {
    await h.cleanup()
  }
})

test('GET /api/config and GET /api/models never return a credential-like field, even from a hand-edited config file', async () => {
  const entry = { id: 'mine', runner: 'claude', provider: 'anthropic', model: 'house-1' }
  const h = await setup({ config: { models: { registry: [{ ...entry, apiKey: 'sk-hand-edited', token: 'tok-hand-edited', authorization: 'Bearer abc' }], secret: 'top' } } })
  try {
    const config = await getJson<Config>(`${h.base}/api/config`)
    assert.equal(config.status, 200)
    assert.deepEqual(config.body.models, { registry: [entry] })
    const view = await getJson<unknown>(`${h.base}/api/models`)
    assert.doesNotMatch(JSON.stringify([config.body, view.body]), /sk-hand-edited|tok-hand-edited|Bearer abc|apiKey|authorization|"top"/)
    // saving what was read back writes none of it either
    assert.equal((await saveConfigAs(h.server, config.body)).status, 200)
    assert.doesNotMatch(await readFile(h.configPath, 'utf8'), /sk-hand-edited|tok-hand-edited|Bearer abc|apiKey|authorization|"top"/)
  } finally {
    await h.cleanup()
  }
})

test('GET /api/models serves the effective registry, the pinned fallback, each slot by id, and the warnings, and never a key or a spend figure', async () => {
  const h = await setup()
  try {
    const first = await getJson<{ registry: { id: string }[], fallback: { id: string }, slots: Record<string, string | string[]>, warnings: string[] }>(`${h.base}/api/models`)
    assert.equal(first.status, 200)
    assert.deepEqual(first.body.registry.map((entry) => entry.id), ['sonnet', 'opus', 'gpt-6.1-terra', 'gpt-6.1-sol', 'deepseek-flash', 'kimi-code', 'qwen-coder-flash', 'gemini-4-neon-medium', 'gemini-4-carbon-medium', 'gemini-4-hydrogen-medium'])
    assert.equal(first.body.fallback.id, 'kimi-code')
    assert.deepEqual(first.body.slots, { review: ['sonnet', 'gpt-6.1-terra'], stack: 'sonnet', sweep: 'sonnet', autoReviewHuman: ['sonnet', 'gpt-6.1-terra'], autoReviewBot: 'sonnet', consolidator: 'sonnet', build: 'sonnet' })
    assert.deepEqual(first.body.warnings, [])
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    assert.equal((await saveConfigAs(h.server, { ...stored, models: { slots: { stack: 'ghost', review: ['opus', 'gpt-6.1-sol'] } } })).status, 200)
    const next = await getJson<{ slots: Record<string, string | string[]>, warnings: string[] }>(`${h.base}/api/models`)
    assert.deepEqual(next.body.slots.review, ['opus', 'gpt-6.1-sol'])
    assert.equal(next.body.slots.stack, 'sonnet')
    assert.equal(next.body.warnings.length, 1)
    assert.match(next.body.warnings[0] ?? '', /stack.*ghost/)
    assert.doesNotMatch(JSON.stringify(next.body), /key|spend|cost/i)
  } finally {
    await h.cleanup()
  }
})

test('static files come from public/, with .ts served as JavaScript and nothing outside the folder', async () => {
  const h = await setup({
    files: {
      'public/index.html': '<!-- public/index.html -->\n<!doctype html><title>Pit View</title>\n',
      'public/app.ts': '// public/app.ts\nimport type { View } from \'./types.ts\'\nconst greet = (view: View | null): string => \'ready\'\nexport { greet }\n',
      'public/broken.ts': 'const = ;\n',
      'public/.secret': 'hidden',
      'outside.txt': 'not public',
    },
  })
  try {
    const index = await raw(h.server.port, '/')
    assert.equal(index.status, 200)
    assert.match(index.type, /^text\/html/)
    assert.match(index.body, /<title>Pit View<\/title>/)

    const app = await raw(h.server.port, '/app.ts')
    assert.equal(app.status, 200)
    assert.match(app.type, /^text\/javascript/)
    assert.match(app.body, /const greet = \(view\s*\)\s*=> 'ready'/)
    assert.doesNotMatch(app.body, /import type|: string/)
    // served again from memory until the file changes
    assert.equal((await raw(h.server.port, '/app.ts')).body, app.body)
    await writeFile(join(h.home, 'public', 'app.ts'), '// public/app.ts\nexport const later: number = 2\n')
    const changed = await raw(h.server.port, '/app.ts')
    assert.match(changed.body, /export const later\s*= 2/)

    assert.equal((await raw(h.server.port, '/broken.ts')).status, 500)
    assert.equal((await raw(h.server.port, '/.secret')).status, 404)
    assert.equal((await raw(h.server.port, '/%2e%2e/outside.txt')).status, 404)
    assert.equal((await raw(h.server.port, '/..%2foutside.txt')).status, 404)
    assert.equal((await raw(h.server.port, '/missing.css')).status, 404)
    assert.equal((await raw(h.server.port, '/api/missing')).status, 404)
    assert.equal((await raw(h.server.port, '/', {}, 'POST')).status, 405)
    assert.equal((await raw(h.server.port, '/api/view', {}, 'DELETE')).status, 405)
  } finally {
    await h.cleanup()
  }
})

test('requests for another host name, or writes from another origin, are refused', async () => {
  const h = await setup()
  try {
    assert.equal((await raw(h.server.port, '/api/view', { Host: 'pit-view.attacker.test' })).status, 403)
    assert.equal((await raw(h.server.port, '/api/view', { Host: `localhost:${h.server.port}` })).status, 200)
    assert.equal((await send(`${h.base}/api/refresh`, 'POST', undefined, { Origin: 'http://attacker.test' })).status, 403)
    assert.equal(h.server.cache.latestCycle(scenario.repo), null)
    assert.equal((await send(`${h.base}/api/refresh`, 'POST', undefined, { Origin: h.base })).status, 200)
    await h.server.poller.idle()
  } finally {
    await h.cleanup()
  }
})

test('hostAllowed accepts the loopback names on the server\'s port, and allowed hosts with any port or none', () => {
  const allowed = ['pit.example.test']
  for (const header of ['127.0.0.1:4791', 'localhost:4791', '[::1]:4791', 'pit.example.test', 'pit.example.test:443', 'PIT.Example.test:8443']) {
    assert.equal(hostAllowed(header, 4791, allowed), true, header)
  }
  for (const header of [undefined, '', '127.0.0.1', '127.0.0.1:4792', 'localhost', 'pit.example.test.evil.test', 'evil.pit.example.test', 'pit.example.test:', 'pit.example.test:abc', 'pit.example.test/x', 'user@pit.example.test']) {
    assert.equal(hostAllowed(header, 4791, allowed), false, String(header))
  }
  assert.equal(hostAllowed('pit.example.test', 4791, []), false)
})

test('originAllowed accepts only the origin for the effective scheme, Host, and port', () => {
  for (const [origin, host, scheme] of ([
    ['http://127.0.0.1:4791', '127.0.0.1:4791', 'http'],
    ['http://localhost:4791', 'localhost:4791', 'http'],
    ['https://pit.example.test', 'pit.example.test', 'https'],
    ['https://pit.example.test:8443', 'pit.example.test:8443', 'https'],
  ]) as const) assert.equal(originAllowed(origin, host, scheme), true, origin)
  for (const [origin, host, scheme] of ([
    ['https://127.0.0.1:4791', '127.0.0.1:4791', 'http'],
    ['http://127.0.0.1:4792', '127.0.0.1:4791', 'http'],
    ['http://localhost:4791', '127.0.0.1:4791', 'http'],
    ['http://pit.example.test:4791', 'pit.example.test', 'https'],
    ['https://pit.example.test:8443', 'pit.example.test', 'https'],
    ['http://attacker.test:4791', 'pit.example.test:4791', 'http'],
    ['null', 'pit.example.test:4791', 'http'],
  ]) as const) assert.equal(originAllowed(origin, host, scheme), false, origin)
  assert.equal(originAllowed('http://localhost:4791', undefined, 'http'), false)
})

// the signed-in proxy path, the stream's headers through the proxy included, is test/signin.test.ts's
test('with allowedHosts set and no sign-in set up, the proxied host is accepted but closed: no page, no API answer, no write, and no event stream', async () => {
  const h = await setup({ config: { allowedHosts: ['pit.example.test'] } })
  try {
    assert.equal((await raw(h.server.port, '/', { Host: 'pit.example.test' })).status, 503)
    assert.equal((await raw(h.server.port, '/api/view', { Host: 'pit.example.test' })).status, 401)
    assert.equal((await raw(h.server.port, '/api/view', { Host: 'other.example.test' })).status, 403)
    const write = (origin: string): Promise<{ status: number, type: string, body: string }> =>
      raw(h.server.port, '/api/refresh', { Host: 'pit.example.test', Origin: origin, 'X-Forwarded-Proto': 'https' }, 'POST')
    assert.equal((await write('http://attacker.test')).status, 403)
    assert.equal((await write('https://pit.example.test')).status, 401)
    assert.equal(h.server.cache.latestCycle(scenario.repo), null)
    assert.equal((await raw(h.server.port, '/api/events?client=proxied&visible=true&paused=false', { Host: 'pit.example.test' })).status, 401)
    assert.equal(h.server.clients.size(), 0)
    // loopback stays open
    assert.equal((await raw(h.server.port, '/api/view', { Host: `127.0.0.1:${h.server.port}` })).status, 200)
  } finally {
    await h.cleanup()
  }
})

test('allowedHosts saved through PUT /api/config apply at once, and a malformed one is refused', async () => {
  const h = await setup()
  try {
    assert.equal((await raw(h.server.port, '/api/view', { Host: 'pit.example.test' })).status, 403)
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    assert.deepEqual(stored.allowedHosts, [])
    const bad = await saveConfigAs(h.server, { ...stored, allowedHosts: ['https://pit.example.test'] })
    assert.equal(bad.status, 400)
    assert.match(String(bad.body.error), /allowedHosts/)
    assert.equal((await saveConfigAs(h.server, { ...stored, allowedHosts: ['Pit.Example.Test'] })).status, 200)
    assert.deepEqual(JSON.parse(await readFile(h.configPath, 'utf8')).allowedHosts, ['pit.example.test'])
    // the name is accepted now, so the answer asks for sign-in rather than refusing the host
    assert.equal((await raw(h.server.port, '/api/view', { Host: 'pit.example.test' })).status, 401)
    await h.server.poller.idle()
  } finally {
    await h.cleanup()
  }
})

test('a local avatar is served from its configured file under home, and nothing else is', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const h = await setup({
    config: {
      people: [
        { login: 'vera-quill', alias: 'Vera', initials: 'VQ', color: '#1D4ED8', avatar: '~/pictures/vera.png' },
        { login: 'lee-park', alias: 'Lee', initials: 'LP', color: '#BE123C', avatar: '~/pictures/lee.svg' },
        { login: 'sam-tran', alias: 'Sam', initials: 'ST', color: '#7C3AED', avatar: '~/../escape.png' },
        { login: 'priya-k', alias: 'Priya', initials: 'PK', color: '#B45309', avatar: 'initials' },
      ],
    },
    files: { 'pictures/vera.png': png, 'pictures/lee.svg': '<svg/>' },
  })
  try {
    const { body: view } = await getJson<View>(`${h.base}/api/view`)
    assert.equal(view.viewer.avatarUrl, '/api/avatar/vera-quill')
    const response = await fetch(`${h.base}${view.viewer.avatarUrl}`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png)
    assert.equal((await raw(h.server.port, '/api/avatar/Vera-Quill')).status, 200)
    assert.equal((await raw(h.server.port, '/api/avatar/lee-park')).status, 404)
    assert.equal((await raw(h.server.port, '/api/avatar/sam-tran')).status, 404)
    assert.equal((await raw(h.server.port, '/api/avatar/priya-k')).status, 404)
    assert.equal((await raw(h.server.port, '/api/avatar/nobody')).status, 404)
  } finally {
    await h.cleanup()
  }
})

test('people suggestions list the cached logins that config.people does not', async () => {
  const h = await setup({ config: { people: [{ login: 'alex-mendez', alias: 'Alex', initials: 'AM', color: '#0F766E', avatar: 'github' }] } })
  try {
    assert.deepEqual((await getJson(`${h.base}/api/people/suggestions`)).body, [])
    await send(`${h.base}/api/refresh`, 'POST')
    await h.server.poller.idle()
    const { body } = await getJson<{ login: string, avatarUrl: string, count: number }[]>(`${h.base}/api/people/suggestions`)
    const logins = body.map((entry) => entry.login)
    assert.ok(logins.includes('sam-tran'))
    assert.ok(logins.includes('dependabot'))
    assert.ok(!logins.includes('alex-mendez'))
    // the viewer always shows as You
    assert.ok(!logins.some((login) => login.toLowerCase() === scenario.viewer.toLowerCase()))
    assert.ok(body.every((entry) => entry.count > 0 && entry.avatarUrl.startsWith('https://')))
  } finally {
    await h.cleanup()
  }
})

test('a port already in use is an error naming the port, and the running server\'s cache is left alone', async () => {
  const runner = gatedRunner(fixtureRunner())
  const h = await setup({ runner })
  try {
    // the running server is mid-cycle; a second start must not mark that cycle interrupted
    const { cycle } = h.server.poller.refresh('manual')
    await assert.rejects(startServer({
      home: h.home,
      port: h.server.port,
      runner: fixtureRunner().runner,
      clock: h.time.clock,
      timers: h.time.timers,
      timeZone: scenario.timeZone,
      configPath: h.configPath,
      cachePath: join(h.home, '.local', 'state', 'pit-view', 'cache.sqlite'),
      stateDir: join(h.home, '.local', 'state', 'pit-view'),
      publicDir: join(h.home, 'public'),
      launch: fakeLaunch().deps,
      log: () => {},
    }), (error: unknown) => error instanceof PortInUseError && error.message.includes(String(h.server.port)))
    assert.equal(h.server.cache.cycle(cycle!)?.state, 'running')
    runner.release()
    await h.server.poller.idle()
    assert.equal(h.server.cache.cycle(cycle!)?.state, 'finished')
  } finally {
    await h.cleanup()
  }
})

test('GET /api/instance names the default instance, its config file under ~, its process, and the repository and viewer in effect', async () => {
  const h = await setup()
  try {
    const { status, body } = await getJson<Record<string, unknown>>(`${h.base}/api/instance`)
    assert.equal(status, 200)
    assert.deepEqual(body, { name: '', configPath: '~/.config/pit-view/config.json', pid: process.pid, loginAgent: { installed: false }, repo: scenario.repo, viewer: { login: scenario.viewer, alias: 'You', initials: 'VQ', color: null, avatarUrl: `https://github.com/${scenario.viewer}.png` } })
    // the same person the dashboard's own view names
    assert.deepEqual(body.viewer, (await getJson<View>(`${h.base}/api/view`)).body.viewer)
  } finally {
    await h.cleanup()
  }
})

test('GET /api/instance says whether the optional login agent is installed, by its plist under the home folder', async () => {
  const h = await setup({ files: { 'Library/LaunchAgents/com.mickey.pit-view.plist': '<plist></plist>' } })
  try {
    const { body } = await getJson<{ loginAgent: { installed: boolean } }>(`${h.base}/api/instance`)
    assert.deepEqual(body.loginAgent, { installed: true })
  } finally {
    await h.cleanup()
  }
  // another launch agent in the same folder is not Pit View's
  const other = await setup({ files: { 'Library/LaunchAgents/com.example.other.plist': '<plist></plist>' } })
  try {
    const { body } = await getJson<{ loginAgent: { installed: boolean } }>(`${other.base}/api/instance`)
    assert.deepEqual(body.loginAgent, { installed: false })
  } finally {
    await other.cleanup()
  }
})

test('a dev instance runs beside the app with its own config and cache, sharing neither', async () => {
  const h = await setup()
  const dev = resolveRuntime({ PIT_VIEW_INSTANCE: 'dev' }, h.home)
  await mkdir(join(dev.configPath, '..'), { recursive: true })
  await writeFile(dev.configPath, JSON.stringify({ repo: scenario.repo, viewer: scenario.viewer }), 'utf8')
  const server = await startServer({
    home: h.home,
    instance: dev.instance,
    port: 0,
    runner: fixtureRunner().runner,
    clock: h.time.clock,
    timers: h.time.timers,
    timeZone: scenario.timeZone,
    configPath: dev.configPath,
    cachePath: dev.cachePath,
    stateDir: dev.stateDir,
    publicDir: join(h.home, 'public'),
    launch: fakeLaunch().deps,
    log: () => {},
    pageSize: scenario.pageSize,
  })
  try {
    const { body } = await getJson<Record<string, unknown>>(`${server.url}/api/instance`)
    assert.deepEqual(body, { name: 'dev', configPath: '~/.config/pit-view-dev/config.json', pid: process.pid, loginAgent: { installed: false }, repo: scenario.repo, viewer: { login: scenario.viewer, alias: 'You', initials: 'VQ', color: null, avatarUrl: `https://github.com/${scenario.viewer}.png` } })
    const stored = (await getJson<Config>(`${server.url}/api/config`)).body
    const saved = await saveConfigAs(server, { ...stored, repo: 'octo-org/dev-only' })
    assert.equal(saved.status, 200)
    assert.equal(JSON.parse(await readFile(dev.configPath, 'utf8')).repo, 'octo-org/dev-only')
    assert.equal(JSON.parse(await readFile(h.configPath, 'utf8')).repo, scenario.repo)
    assert.equal((await getJson<View>(`${h.base}/api/view`)).body.repo, scenario.repo)
    // a save's new repository is the one the next read names
    assert.equal((await getJson<{ repo: string }>(`${server.url}/api/instance`)).body.repo, 'octo-org/dev-only')
    await server.poller.idle()
    // the save started a config cycle in the dev cache only
    assert.notEqual(server.cache.latestCycle('octo-org/dev-only'), null)
    assert.equal(h.server.cache.latestCycle('octo-org/dev-only'), null)
    assert.notEqual(dev.cachePath, join(h.home, '.local', 'state', 'pit-view', 'cache.sqlite'))
  } finally {
    await server.close()
    await h.cleanup()
  }
})

test('an empty viewer is read from gh\'s local config at start, not from the GitHub API', async () => {
  const base = fixtureRunner()
  const runner: FakeRunner = {
    calls: base.calls,
    runner: async (args, options) => {
      if (args[0] === 'config' && args[1] === 'get') {
        base.calls.push({ args, options })
        return { code: 0, stdout: `${scenario.viewer}\n`, stderr: '' }
      }
      return base.runner(args, options)
    },
  }
  const h = await setup({ runner, config: { viewer: '' } })
  try {
    const { body: view } = await getJson<View>(`${h.base}/api/view`)
    assert.equal(view.viewer.login, scenario.viewer)
    assert.equal(githubCalls(runner).length, 0)
    // the stored config keeps its empty viewer
    assert.equal((await getJson<Config>(`${h.base}/api/config`)).body.viewer, '')
  } finally {
    await h.cleanup()
  }
})

// a server whose notifications are on, with gates on the local login lookup, on page 2 of the open list, and on the one-PR fetch; `requested` is the PR that the open list and the fetch show as asking the viewer for review
const identityRig = async ({ viewer = scenario.viewer as string, localLogin = scenario.viewer as string | null } = {}) => {
  const fixtures = fixtureRunner()
  const state = { logins: [] as Gate[], page2: undefined as Gate | undefined, single: undefined as Gate | undefined, requested: null as number | null }
  const asking = async (pr: RawOpenPr): Promise<RawOpenPr> => {
    const nodes = (await openPage1()).data.repository!.pullRequests.nodes
    return { ...pr, reviewRequests: nodes.find((node) => node.number === 109)!.reviewRequests }
  }
  const runner = fakeRunner(async (args) => {
    if (args[0] === 'config' && args[1] === 'get') {
      await state.logins.shift()?.hold()
      return localLogin === null ? failed('no account') : ok(`${localLogin}\n`)
    }
    const query = field(args, 'query') ?? ''
    if (query.includes('query OpenPullRequests')) {
      const later = field(args, 'after') !== undefined
      if (later) await state.page2?.hold()
      const raw = later ? await openPage2() : await openPage1()
      const repository = raw.data.repository!
      const nodes = await Promise.all(repository.pullRequests.nodes.map((pr) => pr.number === state.requested ? asking(pr) : pr))
      return ok(JSON.stringify({ data: { ...raw.data, repository: { ...repository, pullRequests: { ...repository.pullRequests, nodes } } } }))
    }
    if (query.includes('query SinglePullRequest')) {
      await state.single?.hold()
      const number = Number(field(args, 'number'))
      if (number !== state.requested) return fixtures.runner(args)
      const single = await singlePr(number)
      return ok(JSON.stringify({ data: { ...single.data, repository: { ...single.data.repository!, pullRequest: await asking(single.data.repository!.pullRequest!) } } }))
    }
    return fixtures.runner(args)
  })
  const notices: Notice[] = []
  const deliver = async (notice: Notice): Promise<void> => { notices.push(notice) }
  const h = await setup({ runner, deliver, config: { viewer, notifications: { enabled: true, kinds: ['reviewRequested'] } } })
  const save = async (patch: Partial<Config>): Promise<{ status: number }> => {
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    return saveConfigAs(h.server, { ...stored, ...patch })
  }
  // delivery is a turn behind the comparison
  const delivered = async (): Promise<Notice[]> => {
    await delay(0)
    return notices
  }
  return { h, state, save, delivered }
}

test('with no change of identity, the same gated cycle fires the transition, so the tests below show the identity is what silences it', async () => {
  const { h, state, delivered } = await identityRig()
  try {
    await filled(h)
    const fetching = gate()
    state.page2 = fetching
    state.requested = 113
    assert.equal((await send(`${h.base}/api/refresh`, 'POST')).status, 200)
    await fetching.reached
    fetching.release()
    await h.server.poller.idle()
    assert.deepEqual((await delivered()).map((notice) => notice.subtitle), ['Review requested of you'])
  } finally {
    await h.cleanup()
  }
})

test('a save that moves the viewer away and back across the local login lookup leaves a cycle in flight comparing nothing', async () => {
  const { h, state, save, delivered } = await identityRig()
  try {
    await filled(h)
    const fetching = gate()
    state.page2 = fetching
    state.requested = 113
    assert.equal((await send(`${h.base}/api/refresh`, 'POST')).status, 200)
    await fetching.reached
    // the stored viewer empties, so the effective one is unresolved until the lookup finds the same login
    const lookup = gate()
    state.logins.push(lookup)
    const saving = save({ viewer: '' })
    await lookup.reached
    lookup.release()
    assert.equal((await saving).status, 200)
    assert.equal((await getJson<View>(`${h.base}/api/view`)).body.viewer.login, scenario.viewer)
    fetching.release()
    await h.server.poller.idle()
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.state, 'finished')
    assert.deepEqual(await delivered(), [])
  } finally {
    await h.cleanup()
  }
})

test('a cycle that ends inside the local login lookup of a save that moves the viewer away and back leaves nothing for the next cycle to fire', async () => {
  const { h, state, save, delivered } = await identityRig()
  try {
    await filled(h)
    const fetching = gate()
    state.page2 = fetching
    state.requested = 113
    assert.equal((await send(`${h.base}/api/refresh`, 'POST')).status, 200)
    await fetching.reached
    const lookup = gate()
    state.logins.push(lookup)
    const saving = save({ viewer: '' })
    await lookup.reached
    fetching.release()
    await h.server.poller.idle()
    lookup.release()
    assert.equal((await saving).status, 200)
    await h.server.poller.idle()
    state.page2 = undefined
    await filled(h)
    assert.deepEqual(await delivered(), [])
  } finally {
    await h.cleanup()
  }
})

test('a cycle that ends while the second of two overlapping saves is still in its local login lookup compares nothing, once the first has moved the identity away and back', async () => {
  const { h, state, save, delivered } = await identityRig()
  try {
    await filled(h)
    const fetching = gate()
    state.page2 = fetching
    state.requested = 113
    assert.equal((await send(`${h.base}/api/refresh`, 'POST')).status, 200)
    await fetching.reached
    const first = gate()
    const second = gate()
    state.logins.push(first, second)
    const saveAway = save({ repo: 'octo-example/elsewhere', viewer: '' })
    await first.reached
    const saveBack = save({ repo: scenario.repo, viewer: '' })
    await second.reached
    // the first lookup answers: the repository and the viewer are what they were when the cycle started
    first.release()
    assert.equal((await saveAway).status, 200)
    fetching.release()
    await h.server.poller.idle()
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.state, 'finished')
    assert.deepEqual(await delivered(), [])
    second.release()
    assert.equal((await saveBack).status, 200)
    await h.server.poller.idle()
    assert.deepEqual(await delivered(), [])
  } finally {
    await h.cleanup()
  }
})

test('the cycle that resolves an unresolved viewer is not stale by its own resolution: its comparison is the baseline and the next change fires', async () => {
  const { h, state, delivered } = await identityRig({ viewer: '', localLogin: null })
  try {
    assert.equal((await getJson<View>(`${h.base}/api/view`)).body.viewer.login, '')
    await filled(h)
    assert.deepEqual(await delivered(), [])
    state.requested = 113
    await filled(h)
    assert.deepEqual((await delivered()).map((notice) => notice.subtitle), ['Review requested of you'])
  } finally {
    await h.cleanup()
  }
})

test('a one-PR refresh started while the viewer was unresolved is stale once the viewer resolves, so its row fires at the next cycle and not at its own end', async () => {
  const { h, state, delivered } = await identityRig({ viewer: '', localLogin: null })
  try {
    const held = gate()
    state.single = held
    const refreshing = h.server.poller.refreshPr(113)
    await held.reached
    await filled(h)
    state.requested = 113
    held.release()
    await refreshing
    assert.deepEqual(await delivered(), [])
    state.single = undefined
    await filled(h)
    assert.deepEqual((await delivered()).map((notice) => notice.subtitle), ['Review requested of you'])
  } finally {
    await h.cleanup()
  }
})

test('close ends the open streams and fails the cycle in flight', async () => {
  const runner = gatedRunner(fixtureRunner())
  const h = await setup({ runner })
  const stream = await openStream(h.base, 'client=tab-1&visible=true&paused=false')
  const first = await stream.patch()
  assert.equal(first.sync?.cycle?.state, 'running')
  const cache = h.server.cache
  const cycle = cache.runningCycle()
  await h.server.close()
  await assert.rejects(stream.frame(), /ended|terminated|aborted/i)
  runner.release()
  // the cache is closed; reopening it shows the cycle failed by the shutdown
  const reopened = openCache({ path: join(h.home, '.local', 'state', 'pit-view', 'cache.sqlite'), clock: h.time.clock })
  assert.equal(reopened.cycle(cycle!.id)?.state, 'failed')
  assert.match(reopened.cycle(cycle!.id)?.error ?? '', /^stopped/)
  reopened.close()
  await delay(10)
  await rm(h.home, { recursive: true, force: true })
})

// one-PR refreshes

const isSingle = (args: string[]): boolean => args[0] === 'api' && (field(args, 'query') ?? '').includes('query SinglePullRequest')

// the fixture gh, with the one-PR query answered by answer whenever it returns a result
const withSingle = (answer: (number: number) => RunResult | null | Promise<RunResult | null>): FakeRunner => {
  const base = fixtureRunner()
  return fakeRunner(async (args) => (isSingle(args) ? await answer(Number(field(args, 'number'))) : null) ?? base.runner(args))
}

const singleCalls = (fake: FakeRunner) => githubCalls(fake).filter((call) => isSingle(call.args))

const rowsOf = (view: View): OpenRow[] => [...view.mine.groups, ...view.others.groups].flatMap((group) => group.rows as OpenRow[])

const rowIn = (view: View, number: number): OpenRow | undefined => rowsOf(view).find((row) => row.number === number)

const filled = async (h: Harness): Promise<void> => {
  assert.equal((await send(`${h.base}/api/refresh`, 'POST')).status, 200)
  await h.server.poller.idle()
}

test('POST /api/prs/<n>/refresh fetches that PR alone and patches its row to every page, paused and hidden ones too, with no cycle', async () => {
  const retitled = 'fix(webhooks): retry with backoff, take two'
  const runner = withSingle(async (number) => number === 101 ? ok(JSON.stringify(await singlePr(101, { patch: { title: retitled } }))) : null)
  const h = await setup({ runner })
  try {
    await filled(h)
    const paused = await openStream(h.base, 'client=tab-1&visible=true&paused=true')
    const hidden = await openStream(h.base, 'client=tab-2&visible=false&paused=false')
    const before = githubCalls(runner).length
    const { status, body } = await send(`${h.base}/api/prs/101/refresh`, 'POST')
    assert.equal(status, 200)
    assert.deepEqual(body, { number: 101, outcome: 'open', joined: false, error: null, errorKind: null })
    // exactly one GitHub call, the one-PR query for #101
    const made = githubCalls(runner).slice(before)
    assert.equal(made.length, 1)
    assert.match(field(made[0]!.args, 'query') ?? '', /^query SinglePullRequest\(/)
    assert.equal(field(made[0]!.args, 'number'), '101')
    for (const stream of [paused, hidden]) {
      // first the row alone, marked refreshing
      const started = await stream.patch()
      assert.deepEqual(started.rows.map((row) => [row.number, row.refresh?.state]), [[101, 'running']])
      assert.deepEqual([started.removed, started.tiles, started.sync], [[], undefined, undefined])
      // then the fetched row, with tiles and counts, and no sync: no cycle ran
      const done = await stream.patch()
      assert.equal(done.version, started.version + 1)
      const row = done.rows.find((entry) => entry.number === 101)
      assert.deepEqual([row?.title, row?.refresh, row?.freshness.state], [retitled, null, 'current'])
      assert.ok(done.rows.every((entry) => entry.number === 101))
      assert.ok(done.tiles !== undefined && done.counts !== undefined)
      assert.equal(done.sync, undefined)
      stream.close()
    }
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.id, 1)
    assert.equal(h.server.cache.runningCycle(), null)
    const { body: view } = await getJson<View>(`${h.base}/api/view`)
    assert.equal(rowIn(view, 101)?.title, retitled)
    assert.equal(view.sync.cycle?.id, 1)
  } finally {
    await h.cleanup()
  }
})

test('refreshes of one PR already in flight are joined, each PR asking GitHub once', async () => {
  const runner = gatedRunner(fixtureRunner())
  const h = await setup({ runner })
  try {
    runner.release()
    await filled(h)
    runner.hold()
    const asks = [101, 101, 104].map((number) => send(`${h.base}/api/prs/${number}/refresh`, 'POST'))
    await delay(30)
    runner.release()
    const answers = await Promise.all(asks)
    assert.deepEqual(answers.map((answer) => [answer.body.number, answer.body.outcome]), [[101, 'open'], [101, 'open'], [104, 'open']])
    assert.deepEqual([answers[0]!.body.joined, answers[1]!.body.joined].sort(), [false, true])
    assert.equal(answers[2]!.body.joined, false)
    assert.deepEqual(singleCalls(runner).map((call) => field(call.args, 'number')).sort(), ['101', '104'])
    // done is done: the next ask fetches again
    assert.equal((await send(`${h.base}/api/prs/101/refresh`, 'POST')).body.joined, false)
    assert.equal(singleCalls(runner).length, 3)
  } finally {
    await h.cleanup()
  }
})

test('a PR found merged or closed leaves the open rows at once, and the next cycle\'s closed search shows it', async () => {
  const runner = withSingle(async (number) => number === 102 ? ok(JSON.stringify(await singlePr(102, { state: 'MERGED' }))) : null)
  const h = await setup({ runner })
  try {
    await filled(h)
    const { body: before } = await getJson<View>(`${h.base}/api/view`)
    const stream = await openStream(h.base, 'client=tab-1&visible=true&paused=true')
    assert.deepEqual((await send(`${h.base}/api/prs/102/refresh`, 'POST')).body, { number: 102, outcome: 'closed', joined: false, error: null, errorKind: null })
    await stream.patch()
    const done = await stream.patch()
    assert.deepEqual([done.removed, done.rows], [[102], []])
    assert.equal(done.counts?.mine.open, before.counts.mine.open - 1)
    assert.equal(done.tiles?.mineReadyToMerge, before.tiles.mineReadyToMerge - 1)
    stream.close()
    const { body: after } = await getJson<View>(`${h.base}/api/view`)
    assert.equal(rowIn(after, 102), undefined)
    // Closed is the closed search's, unchanged until the next cycle
    assert.deepEqual(after.closed, before.closed)
    const stored = h.server.cache.db.prepare('SELECT state FROM prs WHERE repo = $repo AND number = 102').get({ repo: scenario.repo })
    assert.equal(stored?.state, 'closed')
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.id, 1)
  } finally {
    await h.cleanup()
  }
})

test('a failed one-PR refresh stays on its row with its kind, and the board never reads offline', async () => {
  let mode: 'up' | 'auth' | 'limited' | 'down' | 'missing' = 'up'
  const runner = withSingle((number) => {
    if (mode === 'auth') return failed('HTTP 401: Bad credentials (https://api.github.com/graphql)')
    if (mode === 'limited') return { code: 1, stdout: JSON.stringify({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }), stderr: '' }
    if (mode === 'down') return failed('error connecting to api.github.com')
    if (mode === 'missing') return { code: 1, stdout: JSON.stringify({ errors: [{ type: 'NOT_FOUND', message: `Could not resolve to a PullRequest with the number of ${number}.` }] }), stderr: '' }
    return null
  })
  const h = await setup({ runner })
  try {
    await filled(h)
    for (const [next, kind] of [['auth', 'auth'], ['limited', 'rateLimit'], ['down', 'network'], ['missing', 'graphql']] as const) {
      mode = next
      const { status, body } = await send(`${h.base}/api/prs/101/refresh`, 'POST')
      assert.equal(status, 200)
      assert.deepEqual([body.outcome, body.errorKind, typeof body.error], ['failed', kind, 'string'])
      const { body: view } = await getJson<View>(`${h.base}/api/view`)
      const row = rowIn(view, 101)
      assert.deepEqual([row?.refresh?.state, row?.refresh?.state === 'failed' ? row.refresh.errorKind : null], ['failed', kind])
      // the cached row and every section stay as they were; no cycle failed
      assert.equal(row?.freshness.state, 'current')
      assert.deepEqual([view.sync.cycle?.state, view.sync.cycle?.errorKind], ['finished', null])
      assert.deepEqual([view.sync.sections.open.state, view.sync.sections.closed.state], ['current', 'current'])
      assert.ok(rowsOf(view).filter((entry) => entry.number !== 101).every((entry) => entry.refresh === null))
    }
    // a cycle that fetches the row clears its failure
    mode = 'up'
    await filled(h)
    assert.equal(rowIn((await getJson<View>(`${h.base}/api/view`)).body, 101)?.refresh, null)
    // and so does a refresh of its own that succeeds
    mode = 'auth'
    await send(`${h.base}/api/prs/101/refresh`, 'POST')
    mode = 'up'
    assert.equal((await send(`${h.base}/api/prs/101/refresh`, 'POST')).body.outcome, 'open')
    assert.equal(rowIn((await getJson<View>(`${h.base}/api/view`)).body, 101)?.refresh, null)
  } finally {
    await h.cleanup()
  }
})

test('a one-PR refresh takes the stack from GitHub\'s marker: a layer GitHub no longer marks leaves the stack and shows the based-on indication, and its rescan of a self-review report still works', async () => {
  const runner = withSingle(async (number) => number === 111 ? ok(JSON.stringify(await singlePr(111, { patch: { stack: null, stackEntry: null } }))) : null)
  const h = await setup({ runner })
  try {
    await filled(h)
    const { body: before } = await getJson<View>(`${h.base}/api/view`)
    assert.deepEqual([110, 111, 112].map((number) => rowIn(before, number)?.stack), [{ position: 1, size: 3 }, { position: 2, size: 3 }, { position: 3, size: 3 }])
    assert.deepEqual([110, 111, 112].map((number) => rowIn(before, number)?.basedOn), [null, { number: 110, position: 2, size: 3 }, { number: 111, position: 3, size: 3 }])
    const stream = await openStream(h.base, 'client=tab-1&visible=false&paused=false')
    await send(`${h.base}/api/prs/111/refresh`, 'POST')
    await stream.patch()
    const done = await stream.patch()
    // #111 is no longer marked: it is still based on #110, now with its chain's numbers, and the layers GitHub still marks keep theirs
    assert.deepEqual(done.rows.map((row) => [row.number, row.stack, row.basedOn]), [[111, null, { number: 110, position: 2, size: 3 }]])
    stream.close()

    // a self-review written since the last cycle shows on the next refresh of that PR
    assert.equal((rowIn(before, 101) as MineRow).selfReview.state, 'none')
    await mkdir(join(h.home, 'agents', 'output'), { recursive: true })
    await writeFile(join(h.home, 'agents', 'output', 'PR-101.md'), 'Reviewed commit: `fix/webhook-retry` @ `e37eacd`\n', 'utf8')
    await send(`${h.base}/api/prs/101/refresh`, 'POST')
    assert.equal((rowIn((await getJson<View>(`${h.base}/api/view`)).body, 101) as MineRow).selfReview.state, 'current')
  } finally {
    await h.cleanup()
  }
})

test('a one-PR refresh passes the Host, Origin and content-type checks for writes, and wants a PR number', async () => {
  const h = await setup()
  try {
    await filled(h)
    const before = githubCalls(h.runner).length
    assert.equal((await send(`${h.base}/api/prs/101/refresh`, 'POST', undefined, { Origin: 'http://attacker.test' })).status, 403)
    assert.equal((await raw(h.server.port, '/api/prs/101/refresh', { Host: 'pit-view.attacker.test' }, 'POST')).status, 403)
    assert.equal((await send(`${h.base}/api/prs/101/refresh`, 'POST', 'number=101', { 'Content-Type': 'text/plain' })).status, 415)
    assert.equal((await send(`${h.base}/api/prs/abc/refresh`, 'POST')).status, 400)
    assert.equal((await send(`${h.base}/api/prs/0/refresh`, 'POST')).status, 400)
    assert.equal((await raw(h.server.port, '/api/prs/101/refresh')).status, 405)
    assert.equal(githubCalls(h.runner).length, before)
    // the page's own origin, with no body or a JSON one
    assert.equal((await send(`${h.base}/api/prs/101/refresh`, 'POST', undefined, { Origin: h.base })).status, 200)
    assert.equal((await send(`${h.base}/api/prs/101/refresh`, 'POST', {})).status, 200)
    assert.equal(singleCalls(h.runner).length, 2)
  } finally {
    await h.cleanup()
  }
})

// phase 2: starting and stopping review runs

const page = (title: string): string => `<!-- public/${title}.html -->\n<!doctype html>\n<html>\n<head>\n<meta charset="utf-8">\n<title>${title}</title>\n</head>\n<body></body>\n</html>\n`

test('each served page carries this start\'s token in a meta tag, added at serve time and never written to disk', async () => {
  const files = { 'public/index.html': page('index'), 'public/settings.html': page('settings'), 'public/app.ts': '// public/app.ts\nexport const x = 1\n' }
  const h = await setup({ files })
  try {
    assert.match(h.server.token, /^[A-Za-z0-9_-]{43}$/)
    const tag = `<meta name="pit-view-token" content="${h.server.token}">\n</head>`
    for (const [path, name] of [['/', 'index'], ['/settings.html', 'settings']] as const) {
      const response = await fetch(`${h.base}${path}`)
      const body = await response.text()
      assert.ok(body.includes(tag), `${path} carries the token`)
      assert.equal(body.split('pit-view-token').length, 2)
      // a stored copy would hold a token the next start no longer accepts
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(await readFile(join(h.home, 'public', `${name}.html`), 'utf8'), page(name))
    }
    assert.ok(!(await (await fetch(`${h.base}/app.ts`)).text()).includes(h.server.token))
  } finally {
    await h.cleanup()
  }
})

test('each served page carries the release log\'s top version and its key in meta tags, read once a start, and neither when the log is missing or cannot be read', async () => {
  const files = { 'public/index.html': page('index'), 'public/settings.html': page('settings'), 'release-log.json': serializeReleaseLog({ entries: [
    { key: 2, version: 'v 2026 Dec 15 (2)', date: '2026-12-15', branch: 'night-crew/b', tasks: [] },
    { key: 1, version: 'v 2026 Dec 15', date: '2026-12-15', branch: 'night-crew/a', tasks: [] },
  ] }) }
  const h = await setup({ files, releaseLog: 'release-log.json' })
  try {
    for (const path of ['/', '/settings.html']) {
      const body = await (await fetch(`${h.base}${path}`)).text()
      assert.ok(body.includes('<meta name="pit-view-version" content="v 2026 Dec 15 (2)">\n<meta name="pit-view-release" content="2">\n</head>'), `${path} carries the version and its key`)
      assert.ok(body.includes(`<meta name="pit-view-token" content="${h.server.token}">`), `${path} still carries the token`)
    }
    // a change to the file waits for the next start
    await writeFile(join(h.home, 'release-log.json'), serializeReleaseLog({ entries: [] }))
    assert.ok((await (await fetch(`${h.base}/`)).text()).includes('content="v 2026 Dec 15 (2)"'))
  } finally {
    await h.cleanup()
  }
  for (const [contents, problem] of [[null, /ENOENT/], ['{ broken', /JSON/], [serializeReleaseLog({ entries: [] }), /no entries/]] as const) {
    const lines: string[] = []
    const broken = await setup({ files: { 'public/index.html': page('index'), ...(contents === null ? {} : { 'release-log.json': contents }) }, releaseLog: 'release-log.json', log: (line) => lines.push(line) })
    try {
      const body = await (await fetch(`${broken.base}/`)).text()
      assert.ok(!body.includes('pit-view-version') && !body.includes('pit-view-release'))
      assert.ok(lines.some((line) => line.startsWith('version label off: ') && problem.test(line)), lines.join('\n'))
    } finally {
      await broken.cleanup()
    }
  }
  // a server started without a log, as every other test here starts one, shows no label and says nothing
  const none = await setup({ files: { 'public/index.html': page('index') } })
  try {
    assert.ok(!(await (await fetch(`${none.base}/`)).text()).includes('pit-view-version'))
  } finally {
    await none.cleanup()
  }
})

test('GET /api/release-notes answers work.dispatchUrl as the board\'s address when dispatchUrl is unset, and dispatchUrl over it when both are set', async () => {
  const work = { dispatchUrl: 'http://127.0.0.1:4200', project: 'Example' }
  const address = async (config: Record<string, unknown>): Promise<unknown> => {
    const h = await setup({ config })
    try {
      return (await (await fetch(`${h.base}/api/release-notes`)).json() as { dispatchUrl: unknown }).dispatchUrl
    } finally {
      await h.cleanup()
    }
  }
  assert.equal(await address({ work }), 'http://127.0.0.1:4200')
  assert.equal(await address({ work, dispatchUrl: 'https://board.example.test' }), 'https://board.example.test')
})

test('GET /api/release-notes answers the log as it is on disk, the release this start runs, and the board\'s address only when the config names one', async () => {
  const task = { id: 7, title: 'Invented task 7', date: '2026-12-15', summary: 'Adds the invented thing.' }
  const two = serializeReleaseLog({ entries: [
    { key: 2, version: 'v 2026 Dec 15 (2)', date: '2026-12-15', branch: 'night-crew/b', tasks: [task] },
    { key: 1, version: 'v 2026 Dec 15', date: '2026-12-15', branch: 'night-crew/a', tasks: [] },
  ] })
  const h = await setup({ files: { 'release-log.json': two }, releaseLog: 'release-log.json', config: { dispatchUrl: 'https://board.example.test' } })
  try {
    const notes = await (await fetch(`${h.base}/api/release-notes`)).json() as Record<string, unknown>
    assert.deepEqual(notes, { running: { key: 2, version: 'v 2026 Dec 15 (2)' }, dispatchUrl: 'https://board.example.test', entries: JSON.parse(two).entries, problem: null })
    // a newer entry written while it runs is listed, and the running release stays the one read at the start
    const three = JSON.parse(two) as { entries: unknown[] }
    await writeFile(join(h.home, 'release-log.json'), serializeReleaseLog({ entries: [{ key: 3, version: 'v 2026 Dec 16', date: '2026-12-16', branch: 'night-crew/c', tasks: [{ ...task, id: 8 }] }, ...three.entries] as never }))
    const later = await (await fetch(`${h.base}/api/release-notes`)).json() as { running: unknown, entries: { key: number }[] }
    assert.deepEqual(later.entries.map((e) => e.key), [3, 2, 1])
    assert.deepEqual(later.running, { key: 2, version: 'v 2026 Dec 15 (2)' })
    // a log broken on disk says why, with no entries
    await writeFile(join(h.home, 'release-log.json'), '{ broken')
    const broken = await (await fetch(`${h.base}/api/release-notes`)).json() as { entries: unknown[], problem: string }
    assert.deepEqual(broken.entries, [])
    assert.match(broken.problem, /JSON/)
    // it is listed in the route catalog as a read
    const routes = await (await fetch(`${h.base}/api/routes`)).json() as { routes?: { path: string, scope: string }[] } | { path: string, scope: string }[]
    const list = Array.isArray(routes) ? routes : routes.routes ?? []
    assert.equal(list.find((route) => route.path === '/api/release-notes')?.scope, 'read')
  } finally {
    await h.cleanup()
  }
  // no board in the config and no log: no address, no entries, and the reason
  const bare = await setup()
  try {
    assert.deepEqual(await (await fetch(`${bare.base}/api/release-notes`)).json(), { running: null, dispatchUrl: null, entries: [], problem: 'this server was started without a release log' })
  } finally {
    await bare.cleanup()
  }
})

test('every icon file is served by the static path with its type, byte for byte, and every page head links them', async () => {
  const publicDir = join(import.meta.dirname, '..', 'public')
  const types: [string, string][] = [
    ['favicon-16.png', 'image/png'], ['favicon-32.png', 'image/png'], ['favicon.ico', 'image/x-icon'], ['apple-touch-icon.png', 'image/png'],
    ['icon-192.png', 'image/png'], ['icon-512.png', 'image/png'], ['logo.png', 'image/png'], ['site.webmanifest', 'application/manifest+json'],
  ]
  const files: Record<string, string | Buffer> = {}
  for (const [name] of types) files[`public/${name}`] = await readFile(join(publicDir, name))
  for (const page of ['index.html', 'settings.html']) files[`public/${page}`] = await readFile(join(publicDir, page), 'utf8')
  const h = await setup({ files })
  try {
    for (const [name, type] of types) {
      const response = await fetch(`${h.base}/${name}`)
      assert.equal(response.status, 200, name)
      assert.equal(response.headers.get('content-type'), type, name)
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(files[`public/${name}`] as Buffer), `${name} is served byte for byte`)
    }
    for (const path of ['/', '/settings.html']) {
      const head = (await (await fetch(`${h.base}${path}`)).text()).split('</head>')[0]!
      for (const href of ['/favicon-16.png', '/favicon-32.png', '/apple-touch-icon.png', '/site.webmanifest']) assert.ok(head.includes(`href="${href}"`), `${path} links ${href}`)
    }
  } finally {
    await h.cleanup()
  }
})

test('the header\'s auto-review animation is served by the static path as image/webp, byte for byte, and is an animated WebP', async () => {
  const bytes = await readFile(join(import.meta.dirname, '..', 'public', 'robot-working.webp'))
  // RIFF, then WEBP, then the extended header whose flags byte has the animation bit
  assert.equal(bytes.subarray(0, 4).toString('latin1'), 'RIFF')
  assert.equal(bytes.subarray(8, 16).toString('latin1'), 'WEBPVP8X')
  assert.equal(bytes[20]! & 0x02, 0x02, 'the animation flag is set')
  const h = await setup({ files: { 'public/robot-working.webp': bytes } })
  try {
    const response = await fetch(`${h.base}/robot-working.webp`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'image/webp')
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), 'served byte for byte')
  } finally {
    await h.cleanup()
  }
})

const token = (h: Harness): Record<string, string> => ({ 'X-Pit-View-Token': h.server.token })

test('starting and stopping a run need the token as well as the Host and Origin checks; one run per PR', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const url = `${h.base}/api/prs/106/runs`
    assert.equal((await send(url, 'POST')).status, 403)
    assert.match(String((await send(url, 'POST', undefined, { 'X-Pit-View-Token': 'not-the-token' })).body.error), /token/)
    assert.equal((await send(url, 'POST', undefined, { ...token(h), Origin: 'http://attacker.test' })).status, 403)
    assert.equal((await raw(h.server.port, '/api/prs/106/runs', { ...token(h), Host: 'pit-view.attacker.test' }, 'POST')).status, 403)
    assert.equal(h.launch.children.length, 0)

    const started = await send(url, 'POST', { repo: scenario.repo }, { ...token(h), Origin: h.base })
    assert.equal(started.status, 200)
    assert.equal(started.body.status, 'running')
    assert.equal(started.body.command, 'review-pr')
    // a start that names no kind is the first one offered, the tandem review
    assert.deepEqual(started.body.args, ['106', '--tandem'])
    assert.equal(started.body.label, 'Tandem re-review')
    assert.equal(started.body.runner, 'claude')
    assert.equal(started.body.cwd, '~/dev/orbit')
    assert.equal(h.launch.children.length, 1)
    const busy = await send(url, 'POST', { repo: scenario.repo }, token(h))
    assert.equal(busy.status, 409)
    assert.match(String(busy.body.error), /already in flight/)

    const id = Number(started.body.id)
    const listed = await getJson<Record<string, unknown>[]>(url)
    assert.equal(listed.status, 200)
    assert.deepEqual(listed.body.map((run) => run.id), [id])
    assert.deepEqual((await getJson<unknown[]>(`${h.base}/api/prs/113/runs`)).body, [])

    const stopUrl = `${h.base}/api/runs/${id}/stop`
    assert.equal((await send(stopUrl, 'POST')).status, 403)
    const settled = h.server.launcher.settled(id)
    const stopping = await send(stopUrl, 'POST', undefined, token(h))
    assert.equal(stopping.status, 200)
    assert.equal((await settled).status, 'stopped')
    assert.deepEqual(h.launch.kills, [{ pid: -h.launch.children[0]!.pid, signal: 'SIGTERM' }])
    assert.equal((await send(stopUrl, 'POST', undefined, token(h))).status, 409)
    assert.equal((await send(`${h.base}/api/runs/999/stop`, 'POST', undefined, token(h))).status, 404)
    assert.equal((await send(`${h.base}/api/runs/abc/stop`, 'POST', undefined, token(h))).status, 400)
    assert.equal((await getJson<Record<string, unknown>[]>(url)).body[0]?.status, 'stopped')

    // stopped, the PR may start again, with the other runner for this one run
    const codex = await send(url, 'POST', { repo: scenario.repo, kind: 'default', runner: 'codex' }, token(h))
    assert.equal(codex.status, 200)
    assert.equal(codex.body.runner, 'codex')
    assert.deepEqual((await getJson<Record<string, unknown>[]>(url)).body.map((run) => run.id), [Number(codex.body.id), id])
  } finally {
    await h.cleanup()
  }
})

test('a start is refused with a clear error: unknown PR, no cloneDir, another gh account, a bad body', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const unknown = await send(`${h.base}/api/prs/999/runs`, 'POST', { repo: scenario.repo }, token(h))
    assert.equal(unknown.status, 422)
    assert.match(String(unknown.body.error), /#999 is not an open PR/)
    assert.equal((await send(`${h.base}/api/prs/abc/runs`, 'POST', { repo: scenario.repo }, token(h))).status, 400)
    assert.equal((await send(`${h.base}/api/prs/106/runs`, 'POST', { repo: scenario.repo, runner: 'hermes' }, token(h))).status, 400)
    assert.equal((await send(`${h.base}/api/prs/106/runs`, 'POST', { repo: scenario.repo, runner: 'claude', tandem: true }, token(h))).status, 400)
    assert.equal((await send(`${h.base}/api/prs/106/runs`, 'POST', 'runner=codex', { ...token(h), 'Content-Type': 'text/plain' })).status, 415)
    assert.equal(h.launch.children.length, 0)
  } finally {
    await h.cleanup()
  }
  const unset = await setup()
  try {
    await filled(unset)
    const refused = await send(`${unset.base}/api/prs/106/runs`, 'POST', { repo: scenario.repo }, token(unset))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /set cloneDir/)
  } finally {
    await unset.cleanup()
  }
  const fixtures = fixtureRunner()
  const other = fakeRunner((args) => args[0] === 'api' && args[1] === 'user' ? ok('someone-else\n') : fixtures.runner(args))
  const mismatch = await setup({ runner: other, config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(mismatch)
    const refused = await send(`${mismatch.base}/api/prs/106/runs`, 'POST', { repo: scenario.repo }, token(mismatch))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /gh is signed in as someone-else, but the viewer is vera-quill/)
    assert.equal(mismatch.launch.children.length, 0)
  } finally {
    await mismatch.cleanup()
  }
})

test('the view carries each row\'s Agent cell, and a start on the viewer\'s own PR passes --no-post', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const view = (await getJson<View>(`${h.base}/api/view`)).body
    assert.deepEqual([rowIn(view, 106)?.agent?.state, rowIn(view, 106)?.agent?.action.label], ['idle', 'Tandem re-review'])
    assert.deepEqual(rowIn(view, 113)?.agent?.action, { kind: 'review', label: 'Tandem review', command: 'review-pr', args: ['113', '--tandem'], runner: 'claude' })
    assert.deepEqual(rowIn(view, 101)?.agent?.action.args, ['101', '--tandem', '--no-post'])
    assert.equal(rowIn(view, 114)?.agent?.action.command, 'review-dependabot')
    const own = await send(`${h.base}/api/prs/101/runs`, 'POST', { repo: scenario.repo }, token(h))
    assert.equal(own.status, 200)
    assert.deepEqual(own.body.args, ['101', '--tandem', '--no-post'])
    assert.equal(own.body.label, 'Tandem self-review')
    const own101 = tandemTexts(h, 0)
    assert.equal(own101.noPost, true)
    assert.match(own101.consolidator, /^\/review-pr 101 --consolidate=\S+ --no-post --emit-json=/)
    const after = rowIn((await getJson<View>(`${h.base}/api/view`)).body, 101)
    assert.deepEqual([after?.agent?.state, after?.agent?.runId, after?.agent?.label], ['running', Number(own.body.id), 'Tandem self-review'])
  } finally {
    await h.cleanup()
  }
})

for (const [name, reviewed, state] of [['whose head has moved', '0123abc', 'stale'], ['at its current head', 'e37eacd', 'current']] as const) {
  test(`a ready PR of the owner's with a self-review ${name} still offers the manual Self-review start and the server accepts it with --no-post`, async () => {
    const h = await setup({ config: { cloneDir: '~/dev/orbit' }, files: { 'agents/output/PR-101.md': `Reviewed commit: \`fix/webhook-retry\` @ \`${reviewed}\`\n` } })
    try {
      await filled(h)
      const row = rowIn((await getJson<View>(`${h.base}/api/view`)).body, 101) as MineRow
      assert.deepEqual([row.stage === 'draft', row.selfReview.state], [false, state])
      assert.deepEqual([row.agent?.action.kind, row.agent?.action.args], ['selfReview', ['101', '--tandem', '--no-post']])
      assert.deepEqual(row.agent?.starts.find((start) => start.kind === 'default')?.args, ['101', '--no-post'])
      const started = await send(`${h.base}/api/prs/101/runs`, 'POST', { repo: scenario.repo, kind: 'default' }, token(h))
      assert.equal(started.status, 200)
      assert.deepEqual([started.body.args, started.body.label, started.body.origin], [['101', '--no-post'], 'Self-review', 'manual'])
      assert.match(h.launch.children[0]!.writes[0] ?? '', /\/review-pr 101 --no-post --emit-json=/)
    } finally {
      await h.cleanup()
    }
  })
}

for (const [name, reviewed, button] of [['stale', '0123abc', 'Re-review'], ['current', 'e37eacd', 'Tandem self-review']] as const) {
  test(`the served row of an own PR with a ${name} self-review draws ${button}, and the run it leads to is the same one`, async () => {
    const h = await setup({ config: { cloneDir: '~/dev/orbit' }, files: { 'agents/output/PR-101.md': `Reviewed commit: \`fix/webhook-retry\` @ \`${reviewed}\`\n` } })
    try {
      await filled(h)
      const row = rowIn((await getJson<View>(`${h.base}/api/view`)).body, 101) as MineRow
      assert.ok(row.agent !== null)
      assert.equal(row.selfReview.state, name)
      const model = cellModel(row.agent, 101, Date.parse(scenario.now), showsMerge(row), showsReReview(row))
      assert.deepEqual([model.state, model.state === 'idle' ? model.button : null, model.name], ['idle', button, `${button} #101: open agent`])
      // the drawer's first Start, and the route's default, are the tandem self-review either way
      const first = row.agent.starts[0]
      assert.deepEqual([first?.kind, first?.args], ['tandem', ['101', '--tandem', '--no-post']])
      const started = await send(`${h.base}/api/prs/101/runs`, 'POST', { repo: scenario.repo, viewer: scenario.viewer, kind: first?.kind, runner: 'claude' }, token(h))
      assert.deepEqual([started.status, started.body.args, started.body.label], [200, ['101', '--tandem', '--no-post'], 'Tandem self-review'])
      const texts = tandemTexts(h, 0)
      assert.equal(texts.noPost, true)
      for (const text of texts.reviewers) assert.match(text, /^[/$]review-pr 101 --reviewer=\S+@[0-9a-f]{40} --no-post --emit-json=/)
    } finally {
      await h.cleanup()
    }
  })
}

// the Closed section's own dates (section 3, HTTP API, GET /api/closed)
const closedSearches = (fake: FakeRunner): string[] =>
  githubCalls(fake).filter((call) => (field(call.args, 'query') ?? '').includes('query ClosedPullRequests')).map((call) => field(call.args, 'q') ?? '')

type ClosedAnswerBody = { repo: string, range: { from: string, to: string, fromDay: string, toDay: string, rows: { number: number, closedAt: string }[] }, total: number, limited: boolean, source: string, fetchedAt: string }

test('GET /api/closed answers dates inside the cached closed search from it, asking GitHub nothing', async () => {
  const runner = fixtureRunner()
  const h = await setup({ runner })
  try {
    await filled(h)
    const searches = closedSearches(runner).length
    // Saturday and Sunday in New York: 02:30 Saturday through 22:30 Sunday local
    const weekend = await getJson<ClosedAnswerBody>(`${h.base}/api/closed?from=2026-10-24&to=2026-10-25`)
    assert.equal(weekend.status, 200)
    assert.deepEqual([weekend.body.source, weekend.body.repo, weekend.body.limited], ['cache', scenario.repo, false])
    assert.deepEqual([weekend.body.range.from, weekend.body.range.to, weekend.body.range.fromDay, weekend.body.range.toDay], ['2026-10-24T04:00:00Z', '2026-10-26T04:00:00Z', '2026-10-24', '2026-10-25'])
    assert.deepEqual(weekend.body.range.rows.map((row) => row.closedAt), ['2026-10-26T02:30:00Z', '2026-10-25T21:53:00Z', '2026-10-24T06:30:00Z'])
    // since Friday, with no end, runs to now and holds every cached row, newest first
    const since = await getJson<ClosedAnswerBody>(`${h.base}/api/closed?from=2026-10-23&to=`)
    assert.deepEqual([since.body.source, since.body.range.to, since.body.range.toDay, since.body.range.rows.length], ['cache', scenario.now, '', 8])
    // a range that starts after today is empty, and still asks nothing
    const ahead = await getJson<ClosedAnswerBody>(`${h.base}/api/closed?from=2026-11-02&to=2026-11-03`)
    assert.deepEqual([ahead.body.range.rows.length, ahead.body.total], [0, 0])
    assert.equal(closedSearches(runner).length, searches)
    // two days on with no cycle since, the cached search still answers what ended before it was made, but not days after it, which it knows nothing of
    h.time.advance(2 * 24 * 60 * 60_000)
    assert.equal((await getJson<ClosedAnswerBody>(`${h.base}/api/closed?from=2026-10-24&to=2026-10-25`)).body.source, 'cache')
    assert.equal(closedSearches(runner).length, searches)
    const after = await getJson<ClosedAnswerBody>(`${h.base}/api/closed?from=2026-10-24&to=2026-10-28`)
    assert.equal(after.body.source, 'github')
    assert.equal(closedSearches(runner).length, searches + 1)
  } finally {
    await h.cleanup()
  }
})

test('GET /api/closed searches GitHub for dates the cached search does not cover, keeps only PRs closed inside them, and stores nothing', async () => {
  const runner = fixtureRunner()
  const h = await setup({ runner })
  try {
    await filled(h)
    const searches = closedSearches(runner).length
    const before = (await getJson<View>(`${h.base}/api/view`)).body.closed
    const earlier = await getJson<ClosedAnswerBody>(`${h.base}/api/closed?from=2026-10-01&to=2026-10-23`)
    assert.equal(earlier.status, 200)
    assert.deepEqual(closedSearches(runner).slice(searches), [`repo:${scenario.repo} is:pr is:closed closed:2026-10-01T04:00:00+00:00..2026-10-24T03:59:59+00:00 sort:updated-desc`])
    assert.equal(earlier.body.source, 'github')
    // the fixture answers every search with the same eight PRs; only Friday's three fall inside these dates
    assert.deepEqual(earlier.body.range.rows.map((row) => row.closedAt), ['2026-10-23T19:40:00Z', '2026-10-23T15:12:00Z', '2026-10-23T09:00:00Z'])
    assert.equal(earlier.body.limited, false)
    // no lower bound searches up to the end of the last day
    const through = await getJson<ClosedAnswerBody>(`${h.base}/api/closed?to=2026-10-20`)
    assert.deepEqual([through.body.range.from, through.body.range.fromDay, through.body.range.rows.length], ['', '', 0])
    assert.equal(closedSearches(runner).at(-1), `repo:${scenario.repo} is:pr is:closed closed:<=2026-10-21T03:59:59+00:00 sort:updated-desc`)
    // and neither changed the view's Today and Yesterday
    assert.deepEqual((await getJson<View>(`${h.base}/api/view`)).body.closed, before)
  } finally {
    await h.cleanup()
  }
})

test('GET /api/closed does not answer from a cached closed search GitHub cut short at its limit', async () => {
  const base = fixtureRunner()
  // the cycle's search counts more PRs than it returns
  const runner = fakeRunner(async (args) => {
    if (!(field(args, 'query') ?? '').includes('query ClosedPullRequests')) return base.runner(args)
    const answer = await closedSearch()
    return ok(JSON.stringify({ ...answer, data: { ...answer.data, search: { ...answer.data.search, issueCount: 1200 } } }))
  })
  const h = await setup({ runner })
  try {
    await filled(h)
    const searches = closedSearches(runner).length
    const weekend = await getJson<ClosedAnswerBody>(`${h.base}/api/closed?from=2026-10-24&to=2026-10-25`)
    assert.equal(weekend.body.source, 'github')
    assert.equal(closedSearches(runner).length, searches + 1)
    assert.deepEqual([weekend.body.total, weekend.body.limited], [1200, true])
    // and the view's Today and Yesterday say the same search was cut short
    assert.equal((await getJson<View>(`${h.base}/api/view`)).body.closed.limited, true)
  } finally {
    await h.cleanup()
  }
})

test('a PR the cycle\'s closed search finds only because it was updated in the range reaches neither the view nor GET /api/closed, which still answers from the cache', async () => {
  const base = fixtureRunner()
  // GitHub's answer to the updated: search adds a PR that closed the Thursday before Yesterday* began
  const runner = fakeRunner(async (args) => {
    if (!(field(args, 'query') ?? '').includes('query ClosedPullRequests')) return base.runner(args)
    const answer = await closedSearch()
    const [first] = answer.data.search.nodes
    assert.ok(first)
    const nodes = [...answer.data.search.nodes, { ...first, number: 90, closedAt: '2026-10-22T18:00:00Z' }]
    return ok(JSON.stringify({ ...answer, data: { ...answer.data, search: { ...answer.data.search, issueCount: nodes.length, nodes } } }))
  })
  const h = await setup({ runner })
  try {
    await filled(h)
    const view = (await getJson<View>(`${h.base}/api/view`)).body
    const numbers = [...view.closed.today.rows, ...view.closed.yesterday.rows].map((row) => row.number)
    assert.deepEqual(numbers.toSorted((a, b) => a - b), [93, 94, 95, 96, 97, 98, 99, 100])
    assert.equal(view.closed.limited, false)
    assert.equal(view.tiles.closedPrevious.count, 6)
    const searches = closedSearches(runner).length
    const since = await getJson<ClosedAnswerBody>(`${h.base}/api/closed?from=2026-10-23&to=`)
    assert.deepEqual([since.body.source, since.body.range.rows.length, since.body.total, since.body.limited], ['cache', 8, 8, false])
    assert.equal(closedSearches(runner).length, searches)
  } finally {
    await h.cleanup()
  }
})

test('GET /api/closed refuses dates it cannot read, and says so when GitHub\'s search fails', async () => {
  let failing = false
  const base = fixtureRunner()
  const runner = fakeRunner(async (args) => failing && (field(args, 'query') ?? '').includes('query ClosedPullRequests') ? failed('HTTP 502: Bad Gateway') : base.runner(args))
  const h = await setup({ runner })
  try {
    await filled(h)
    for (const query of ['from=2026-02-30', 'to=26-10-01', 'from=1969-12-31', 'from=2026-10-25&to=2026-10-24']) {
      const refused = await getJson<{ error: string }>(`${h.base}/api/closed?${query}`)
      assert.equal(refused.status, 400, query)
      assert.match(refused.body.error, /YYYY-MM-DD|after/, query)
    }
    failing = true
    const down = await getJson<{ error: string }>(`${h.base}/api/closed?from=2026-09-01&to=2026-09-30`)
    assert.equal(down.status, 502)
    assert.match(down.body.error, /^GitHub's search failed: /)
  } finally {
    await h.cleanup()
  }
})

// the read-only drawer on a Closed row (section 8, Drawer, Closed PRs): what the server still says of a PR that closed, and that it still refuses every action on it

test('GET /api/prs/<n>/last answers what the cache last held of a closed PR, its review, CI, and merge readings, and asks GitHub nothing', async () => {
  const runner = withSingle(async (number) => number === 106 ? ok(JSON.stringify(await singlePr(106, { state: 'MERGED' }))) : null)
  const h = await setup({ runner, config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const before = rowIn((await getJson<View>(`${h.base}/api/view`)).body, 106)
    assert.ok(before)
    const pr = (await openPage1()).data.repository?.pullRequests.nodes.find((each) => each.number === 106)
    assert.ok(pr)
    // found closed two minutes after it was last read open, which is the time the readings carry
    h.time.advance(2 * 60_000)
    assert.equal((await send(`${h.base}/api/prs/106/refresh`, 'POST')).body.outcome, 'closed')
    await h.server.poller.idle()
    assert.equal(rowIn((await getJson<View>(`${h.base}/api/view`)).body, 106), undefined)
    const asked = h.runner.calls.length
    const { status, body } = await getJson<{ last: LastReadings | null }>(`${h.base}/api/prs/106/last`)
    assert.equal(status, 200)
    assert.deepEqual(body.last, {
      headRef: before.headRef, baseRef: before.baseRef, headSha: before.headSha, asOf: before.freshness.fetchedAt, reviewers: before.reviewers, ci: ciStateOf(pr), merge: before.merge,
    })
    assert.equal(h.runner.calls.length, asked)
  } finally {
    await h.cleanup()
  }
})

test('GET /api/prs/<n>/last says null for a PR the cache does not hold, and refuses what is not a PR number', async () => {
  const h = await setup()
  try {
    await filled(h)
    assert.deepEqual(await getJson(`${h.base}/api/prs/97/last`), { status: 200, body: { last: null } })
    for (const bad of ['0', 'x', '1e3', '-4']) assert.equal((await getJson(`${h.base}/api/prs/${bad}/last`)).status, 400, bad)
    assert.notEqual((await send(`${h.base}/api/prs/97/last`, 'POST', {}, token(h))).status, 200)
  } finally {
    await h.cleanup()
  }
})

test('a closed PR keeps its run history and reports on their own routes, and every action on it is refused with nothing started and nothing written', async () => {
  const runner = withSingle(async (number) => number === 106 ? ok(JSON.stringify(await singlePr(106, { state: 'MERGED' }))) : null)
  const h = await setup({ runner, config: { cloneDir: '~/dev/orbit' }, files: { 'agents/output/PR-97.md': '# Review\n' } })
  try {
    await filled(h)
    const started = await send(`${h.base}/api/prs/106/runs`, 'POST', { repo: scenario.repo }, token(h))
    assert.equal(started.status, 200)
    assert.equal((await send(`${h.base}/api/runs/${String(started.body.id)}/stop`, 'POST', undefined, token(h))).status, 200)
    await waitFor(() => h.server.cache.getRun(Number(started.body.id))?.status === 'stopped')
    assert.equal((await send(`${h.base}/api/prs/106/refresh`, 'POST')).body.outcome, 'closed')
    await h.server.poller.idle()
    const list = async (number: number, what: string): Promise<unknown[]> => (await getJson<unknown[]>(`${h.base}/api/prs/${number}/${what}`)).body
    // one with run history and the viewer's own post on GitHub, one with a report only, and one with neither
    assert.deepEqual([(await list(106, 'runs')).length, (await list(106, 'reports') as ReportEntry[]).map((entry) => [entry.source, entry.prState])], [1, [['github', 'closed']]])
    assert.deepEqual([(await list(97, 'runs')).length, (await list(97, 'reports')).length], [0, 1])
    assert.deepEqual([(await list(95, 'runs')).length, (await list(95, 'reports')).length], [0, 0])
    const children = h.launch.children.length
    const asked = githubCalls(h.runner).length
    const origin = { Origin: h.server.url, ...token(h) }
    for (const number of [106, 97, 95]) {
      for (const kind of ['default', 'tandem', 'stack', 'fix']) {
        const refused = await send(`${h.base}/api/prs/${number}/runs`, 'POST', { repo: scenario.repo, kind }, token(h))
        assert.equal(refused.status, 422, `#${number} ${kind}`)
        assert.match(String(refused.body.error), /not an open PR/)
      }
      const bound = { repo: scenario.repo, headSha: 'a'.repeat(40), base: scenario.defaultBranch }
      for (const body of [{ action: 'merge', ...bound }, { action: 'update', viewer: scenario.viewer, ...bound }, { action: 'resolveConflicts', viewer: scenario.viewer, ...bound }, { action: 'markReady', repo: scenario.repo }, { action: 'convertToDraft', repo: scenario.repo }]) {
        const refused = await send(`${h.base}/api/prs/${number}/actions`, 'POST', body, origin)
        assert.equal(refused.status, 422, `#${number} ${body.action}: ${String(refused.body.error)}`)
        assert.match(String(refused.body.error), /not an open PR/)
      }
    }
    const shown = { repo: scenario.repo, viewer: scenario.viewer, number: 106, headSha: 'a'.repeat(40) }
    const reread = await send(`${h.base}/api/runs/${String(started.body.id)}/reread`, 'POST', { ...shown, base: scenario.defaultBranch }, token(h))
    assert.equal(reread.status, 409)
    assert.match(String(reread.body.error), /not an open PR/)
    const posted = await send(`${h.base}/api/runs/${String(started.body.id)}/post`, 'POST', { ...shown, form: 'comment' }, origin)
    assert.equal(posted.status, 422, String(posted.body.error))
    assert.match(String(posted.body.error), /not an open PR/)
    assert.equal(h.launch.children.length, children)
    assert.equal(githubCalls(h.runner).length, asked)
  } finally {
    await h.cleanup()
  }
})

// the owner's re-read of a failed run (section 8, Launching runs, Re-reading a result)

test('POST /api/runs/<id>/reread needs the token and carries what the confirmation showed; a differing repository, viewer, PR, head or base is 409 and reads nothing', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const row = rowIn((await getJson<View>(`${h.base}/api/view`)).body, 106)!
    const shown = { repo: scenario.repo, viewer: scenario.viewer, number: 106, headSha: row.headSha, base: row.baseRef }
    // a run that was denied a tool, then finished by hand in its resumed session
    await mkdir(join(h.home, 'agents', 'output'), { recursive: true })
    await writeFile(join(h.home, 'agents', 'output', 'PR-106.md'), 'Reviewed commit: `x` @ `f00dfac`\n')
    const started = await send(`${h.base}/api/prs/106/runs`, 'POST', { repo: scenario.repo }, token(h))
    const id = Number(started.body.id)
    const child = h.launch.children.at(-1)!
    await child.stream({ type: 'result', total_cost_usd: 0.5, permission_denials: [{ tool_name: 'Bash', tool_use_id: 'b1' }] })
    await child.result(reviewResult({ posted: null, notPostedReason: 'ghFailed', verdict: 'clean', findings: [] }))
    const settled = h.server.launcher.settled(id)
    child.exit(0)
    assert.deepEqual([(await settled).status, (await settled).note], ['failed', 'permissionDenied: Bash'])
    const approved = reviewResult({ verdict: 'clean', findings: [], notPostedReason: null, posted: { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/106#pullrequestreview-9' } })
    await writeFile(join(child.runDir, 'result.json'), JSON.stringify(approved))

    const url = `${h.base}/api/runs/${id}/reread`
    const unchanged = (): string | undefined => h.server.cache.getRun(id)?.status
    // the same token, Host, and Origin checks as starting a run
    assert.equal((await send(url, 'POST', shown)).status, 403)
    assert.match(String((await send(url, 'POST', shown, { 'X-Pit-View-Token': 'not-the-token' })).body.error), /token/)
    assert.equal((await send(url, 'POST', shown, { ...token(h), Origin: 'http://attacker.test' })).status, 403)
    assert.equal((await raw(h.server.port, `/api/runs/${id}/reread`, { ...token(h), Host: 'pit-view.attacker.test' }, 'POST')).status, 403)
    assert.equal(unchanged(), 'failed')
    // the request must name all five things and nothing else
    for (const body of [{}, { ...shown, repo: undefined }, { ...shown, viewer: undefined }, { ...shown, number: '106' }, { ...shown, headSha: row.headSha.slice(0, 7) }, { ...shown, base: '' }, { ...shown, extra: 1 }]) {
      assert.equal((await send(url, 'POST', body, token(h))).status, 400, JSON.stringify(body))
    }
    assert.equal((await send(`${h.base}/api/runs/abc/reread`, 'POST', shown, token(h))).status, 400)
    assert.equal((await send(`${h.base}/api/runs/999/reread`, 'POST', shown, token(h))).status, 404)
    // anything that differs from what is in effect now: 409, nothing read
    for (const [patch, message] of [
      [{ repo: 'octo-example/other' }, /repository is now/],
      [{ viewer: 'someone-else' }, /viewer is now/],
      [{ number: 107 }, /not a run of #107/],
      [{ headSha: 'a'.repeat(40) }, /new commits/],
      [{ base: 'release/1' }, /now targets main, not release\/1/],
    ] as const) {
      const refused = await send(url, 'POST', { ...shown, ...patch }, token(h))
      assert.equal(refused.status, 409, JSON.stringify(patch))
      assert.match(String(refused.body.error), message)
      assert.equal(unchanged(), 'failed')
    }
    assert.equal(h.server.cache.getRun(id)?.resolvedByHand, false)

    const ok = await send(url, 'POST', shown, { ...token(h), Origin: h.base })
    assert.equal(ok.status, 200)
    assert.deepEqual([ok.body.status, ok.body.resolvedByHand, ok.body.note], ['done', true, 'permissionDenied: Bash'])
    // the cell is patched in place and reads Approved, finished by hand
    const cell = rowIn((await getJson<View>(`${h.base}/api/view`)).body, 106)?.agent
    assert.deepEqual([cell?.text, cell?.resolvedByHand], ['Approved · finished by hand', true])
    // a settled run is not read twice
    assert.equal((await send(url, 'POST', shown, token(h))).status, 409)
  } finally {
    await h.cleanup()
  }
})

test('at the review cap a start answers with the run queued, its row reads queued, a queued run stops at once, and a saved higher cap starts the queue', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', maxConcurrentReviews: 1 } })
  try {
    await filled(h)
    const first = await send(`${h.base}/api/prs/106/runs`, 'POST', { repo: scenario.repo }, token(h))
    const second = await send(`${h.base}/api/prs/113/runs`, 'POST', { repo: scenario.repo }, token(h))
    const third = await send(`${h.base}/api/prs/118/runs`, 'POST', { repo: scenario.repo }, token(h))
    assert.deepEqual([first.status, second.status, third.status], [200, 200, 200])
    assert.deepEqual([first.body.status, second.body.status, third.body.status], ['running', 'queued', 'queued'])
    assert.equal(h.launch.children.length, 1)
    const view = (await getJson<View>(`${h.base}/api/view`)).body
    assert.equal(rowIn(view, 113)?.agent?.state, 'queued')
    // a second start of a queued PR is refused like one of a running PR
    assert.equal((await send(`${h.base}/api/prs/113/runs`, 'POST', { repo: scenario.repo }, token(h))).status, 409)
    // the queued run is taken out of the queue at once
    const stopped = await send(`${h.base}/api/runs/${String(second.body.id)}/stop`, 'POST', undefined, token(h))
    assert.deepEqual([stopped.status, stopped.body.status], [200, 'stopped'])
    // raising the cap in Settings starts what still waits
    const stored = (await getJson<Config>(`${h.base}/api/config`)).body
    assert.equal((await saveConfigAs(h.server, { ...stored, maxConcurrentReviews: 2 })).status, 200)
    await until(() => h.launch.children.length === 2)
    assert.equal(h.server.cache.getRun(Number(third.body.id))?.status, 'running')
    // a cap of zero is refused like any invalid setting
    const refused = await saveConfigAs(h.server, { ...stored, maxConcurrentReviews: 0 })
    assert.equal(refused.status, 400)
    assert.match(String(refused.body.error), /config\.maxConcurrentReviews must be a whole number of 1 or more/)
  } finally {
    await h.cleanup()
  }
})

test('a re-read refused by a guard is 422 with the reason, and a PR that left the open tables is 409', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const row = rowIn((await getJson<View>(`${h.base}/api/view`)).body, 106)!
    const shown = { repo: scenario.repo, viewer: scenario.viewer, number: 106, headSha: row.headSha, base: row.baseRef }
    const started = await send(`${h.base}/api/prs/106/runs`, 'POST', { repo: scenario.repo }, token(h))
    const id = Number(started.body.id)
    const child = h.launch.children.at(-1)!
    await child.result(reviewResult({ status: 'failed', error: 'no PR exists for this branch', reviewed: null, verdict: null, findings: [], posted: null, report: null }))
    const settled = h.server.launcher.settled(id)
    child.exit(0)
    await settled
    // result.json now names another PR
    await writeFile(join(child.runDir, 'result.json'), JSON.stringify(reviewResult({ target: { repo: scenario.repo, pr: 107 }, report: null, status: 'failed', error: 'other', reviewed: null, verdict: null, findings: [], posted: null })))
    const refused = await send(`${h.base}/api/runs/${id}/reread`, 'POST', shown, token(h))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /targets #107, not #106; the run is unchanged/)
    assert.equal(h.server.cache.getRun(id)?.status, 'failed')
    // a PR Pit View does not hold as open has nothing to compare the confirmation with
    const stray = h.server.cache.createRun({
      repo: scenario.repo, number: 9000, command: 'review-pr', args: ['9000'], label: 'Review', runner: 'claude', cwd: '~/dev/orbit', sessionId: 's', pid: null, pidStartedAt: null,
      startedAt: '2026-10-26T14:00:00Z', lastStepAt: null, step: null, stepState: null, finishedAt: '2026-10-26T14:05:00Z', status: 'failed', result: null, note: 'noResult', costUsd: null, resume: 'cd ~/dev/orbit && claude --resume s',
    }, (runId) => `~/runs/${runId}`)
    const closed = await send(`${h.base}/api/runs/${stray.id}/reread`, 'POST', { ...shown, number: 9000 }, token(h))
    assert.equal(closed.status, 409)
    assert.match(String(closed.body.error), /not an open PR/)
  } finally {
    await h.cleanup()
  }
})

// the same fixtures with GitHub reporting no stack for any PR, as it does for PRs based on another PR's branch by hand
const unmarkedRunner = (): FakeRunner => {
  const fixtures = fixtureRunner()
  return fakeRunner(async (args) => {
    const result = await fixtures.runner(args)
    const query = field(args, 'query') ?? ''
    if (!query.includes('query OpenPullRequests') && !query.includes('query SinglePullRequest')) return result
    const strip = (pr: RawOpenPr): RawOpenPr => ({ ...pr, stack: null, stackEntry: null })
    const body = JSON.parse(result.stdout) as { data: { repository: { pullRequests?: { nodes: RawOpenPr[] }, pullRequest?: RawOpenPr } } }
    const repository = body.data.repository
    if (repository.pullRequests !== undefined) repository.pullRequests.nodes = repository.pullRequests.nodes.map(strip)
    if (repository.pullRequest !== undefined) repository.pullRequest = strip(repository.pullRequest)
    return { ...result, stdout: JSON.stringify(body) }
  })
}

test('a PR based on another PR\'s branch that GitHub does not mark has no stack, shows what it is based on, and is refused a Review stack start', async () => {
  const h = await setup({ runner: unmarkedRunner(), config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const { body: view } = await getJson<View>(`${h.base}/api/view`)
    assert.deepEqual([110, 111, 112].map((number) => rowIn(view, number)?.stack), [null, null, null])
    assert.deepEqual([110, 111, 112].map((number) => rowIn(view, number)?.basedOn), [null, { number: 110, position: 2, size: 3 }, { number: 111, position: 3, size: 3 }])
    // the Agent cell offers no Review stack to a layer the chain suggests
    for (const number of [110, 111, 112]) assert.ok(!(rowIn(view, number)?.agent?.starts ?? []).some((start) => start.kind === 'stack'), `#${number}`)
    const refused = await send(`${h.base}/api/prs/111/runs`, 'POST', { repo: scenario.repo, kind: 'stack', runner: 'claude' }, token(h))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /#111.*GitHub does not mark it as part of a stack/)
    assert.equal(h.launch.children.length, 0)
  } finally {
    await h.cleanup()
  }
})

const lastWrite = (h: Harness): string => h.launch.children.at(-1)?.writes[0] ?? ''

// a review in tandem's process is the conductor; what its reviewers and its consolidator are told is in its plan
const tandemTexts = (h: Harness, index = -1): { noPost: boolean, reviewers: string[], consolidator: string } => {
  const call = conductorCall(h.launch.children.at(index)!.request)
  assert.ok(call !== null, 'the run is a conductor')
  return { noPost: call.noPost, reviewers: call.reviewers, consolidator: call.consolidator }
}

test('a start takes a kind beside the runner: default, tandem, or stack, each with its own command line and label', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', agent: { runner: 'codex', claudeModel: 'sonnet' } } })
  try {
    await filled(h)
    const url = (number: number): string => `${h.base}/api/prs/${number}/runs`
    const stop = async (run: Record<string, unknown>): Promise<void> => {
      const settled = h.server.launcher.settled(Number(run.id))
      await send(`${h.base}/api/runs/${run.id}/stop`, 'POST', undefined, token(h))
      await settled
    }

    // omitted and explicit default are the same start, with the configured runner
    const plain = await send(url(113), 'POST', { repo: scenario.repo, kind: 'default' }, token(h))
    assert.equal(plain.status, 200)
    assert.deepEqual([plain.body.runner, plain.body.label, plain.body.args, plain.body.tandem], ['codex', 'Review', ['113'], false])
    // Codex gets its request as an argument, not on stdin
    assert.equal(lastWrite(h), '')
    await stop(plain.body)

    // a tandem's run is its consolidator's, on Claude by the consolidator slot's default, whatever the configured runner is; its reviewers never post, and its consolidator writes the report for the conductor to post
    const tandem = await send(url(113), 'POST', { repo: scenario.repo, kind: 'tandem' }, token(h))
    assert.equal(tandem.status, 200)
    assert.deepEqual([tandem.body.runner, tandem.body.command, tandem.body.args, tandem.body.label, tandem.body.tandem], ['claude', 'review-pr', ['113', '--tandem'], 'Tandem review', true])
    const texts = tandemTexts(h)
    assert.equal(texts.noPost, false)
    assert.equal(texts.reviewers.length, 2)
    for (const text of texts.reviewers) assert.match(text, /^[/$]review-pr 113 --reviewer=\S+@[0-9a-f]{40} --no-post --emit-json=/)
    assert.match(texts.consolidator, /^\/review-pr 113 --consolidate=\S+ --no-post --emit-json=/)
    assert.equal(tandem.body.steps instanceof Array && tandem.body.steps.length, 5)
    await stop(tandem.body)

    // on the viewer's own PR a tandem review still passes --no-post
    const own = await send(url(104), 'POST', { repo: scenario.repo, kind: 'tandem', runner: 'claude' }, token(h))
    assert.deepEqual([own.status, own.body.args, own.body.label], [200, ['104', '--tandem', '--no-post'], 'Tandem self-review'])
    assert.equal(tandemTexts(h).noPost, true)
    await stop(own.body)

    // a stack review starts from any layer, with either runner
    const stack = await send(url(111), 'POST', { repo: scenario.repo, kind: 'stack', runner: 'claude' }, token(h))
    assert.deepEqual([stack.status, stack.body.command, stack.body.args, stack.body.label], [200, 'review-stack', ['111'], 'Review stack'])
    assert.match(lastWrite(h), /^\{.*\/review-stack 111 --emit-json=/)
    await stop(stack.body)
    const codexStack = await send(url(112), 'POST', { repo: scenario.repo, kind: 'stack' }, token(h))
    assert.deepEqual([codexStack.status, codexStack.body.runner, codexStack.body.args], [200, 'codex', ['112']])
  } finally {
    await h.cleanup()
  }
})

test('a kind that cannot start is refused before anything runs: bad kind 400, not offered 422, and the usual checks still apply', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const url = (number: number): string => `${h.base}/api/prs/${number}/runs`
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, kind: 'lint' }, token(h))).status, 400)
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, kind: 7 }, token(h))).status, 400)
    // a body that is not a plain object of known fields, or a field of the wrong type, is 400
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, kind: null }, token(h))).status, 400)
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, runner: null }, token(h))).status, 400)
    assert.equal((await send(url(113), 'POST', ['tandem'], token(h))).status, 400)
    assert.equal((await send(url(113), 'POST', 'tandem', token(h))).status, 400)
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, kind: ['tandem'] }, token(h))).status, 400)
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, kind: { toString: 'tandem' } }, token(h))).status, 400)
    // an own __proto__ key (JSON.parse makes it a plain property) is an unknown field, not a prototype
    const proto = await fetch(url(113), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: h.base, ...token(h) },
      body: '{"__proto__":{"kind":"tandem"}}',
    })
    assert.equal(proto.status, 400)
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, kind: 'tandem', fix: true }, token(h))).status, 400)
    const dependabot = await send(url(114), 'POST', { repo: scenario.repo, kind: 'tandem' }, token(h))
    assert.equal(dependabot.status, 422)
    assert.match(String(dependabot.body.error), /#114.*no tandem mode/)
    const flat = await send(url(113), 'POST', { repo: scenario.repo, kind: 'stack' }, token(h))
    assert.equal(flat.status, 422)
    assert.match(String(flat.body.error), /#113.*GitHub does not mark it as part of a stack/)
    assert.equal((await send(url(999), 'POST', { repo: scenario.repo, kind: 'tandem' }, token(h))).status, 422)
    assert.equal((await send(url(111), 'POST', { repo: scenario.repo, kind: 'stack' })).status, 403)
    assert.equal(h.launch.children.length, 0)
    // the one-run-per-PR rule holds across kinds
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, kind: 'tandem' }, token(h))).status, 200)
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, kind: 'default' }, token(h))).status, 409)
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, kind: 'tandem' }, token(h))).status, 409)
    assert.equal(h.launch.children.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('the view\'s Agent cell lists the starts a row offers, and the run list carries steps and tandem', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const view = (await getJson<View>(`${h.base}/api/view`)).body
    const kinds = (number: number): string[] => (rowIn(view, number)?.agent?.starts ?? []).map((start) => start.kind)
    assert.deepEqual(kinds(113), ['tandem', 'default'])
    assert.deepEqual(kinds(111), ['tandem', 'default', 'stack'])
    assert.deepEqual(kinds(114), ['default'])
    assert.deepEqual(rowIn(view, 111)?.agent?.starts.find((start) => start.kind === 'default'), {
      kind: 'default', label: 'Review', button: 'Review PR', command: 'review-pr', args: ['111'], runners: ['claude', 'codex'],
      posts: { kind: 'review', text: 'Posts its report to the PR as @vera-quill: an approval, a request for changes, or a comment, per the findings.' },
      repo: scenario.repo,
      viewer: 'vera-quill',
      unavailable: null,
      extraInstructions: { standing: '', flag: '--extra-instructions' },
      // a single-runner review reads the review slot, which is unset here, so it opens on the agent settings' runner as the fallback
      choice: {
        slot: 'review',
        runner: 'claude',
        byRunner: {
          claude: { text: 'Sonnet (Claude Code), the fallback in the agent settings', source: 'fallback', args: ['111'], posts: { kind: 'review', text: 'Posts its report to the PR as @vera-quill: an approval, a request for changes, or a comment, per the findings.' } },
          codex: { text: 'Codex default (Codex), a per-run override', source: 'override', args: ['111'], posts: { kind: 'review', text: 'Posts its report to the PR as @vera-quill: an approval, a request for changes, or a comment, per the findings.' } },
          // an agy model can always be picked, so the command and post line it would run with are there for it
          agy: { text: null, source: null, args: ['111'], posts: { kind: 'review', text: `Posts its report to the PR as @${scenario.viewer}: an approval, a request for changes, or a comment, per the findings.` } },
        },
        notice: null,
        // every registry model can be picked for this run, a Hermes model only while Hermes is available, which it is not here, and an agy model always
        picks: [
          { id: 'sonnet', runner: 'claude', label: 'sonnet (Claude Code, sonnet)', text: 'Sonnet (Claude Code), a per-run override', source: 'override', disabled: null },
          { id: 'opus', runner: 'claude', label: 'opus (Claude Code, opus)', text: 'Opus (Claude Code), a per-run override', source: 'override', disabled: null },
          { id: 'gpt-6.1-terra', runner: 'codex', label: 'gpt-6.1-terra (Codex, gpt-6.1-terra)', text: 'gpt-6.1-terra (Codex), a per-run override', source: 'override', disabled: null },
          { id: 'gpt-6.1-sol', runner: 'codex', label: 'gpt-6.1-sol (Codex, gpt-6.1-sol)', text: 'gpt-6.1-sol (Codex), a per-run override', source: 'override', disabled: null },
          { id: 'deepseek-flash', runner: 'hermes', label: 'deepseek-flash (Hermes, ~deepseek/deepseek-flash-latest)', text: 'deepseek-flash (Hermes), a per-run override', source: 'override', disabled: 'Hermes is unavailable' },
          { id: 'kimi-code', runner: 'hermes', label: 'kimi-code (Hermes, moonshotai/kimi-k2.7-code)', text: 'kimi-code (Hermes), a per-run override', source: 'override', disabled: 'Hermes is unavailable' },
          { id: 'qwen-coder-flash', runner: 'hermes', label: 'qwen-coder-flash (Hermes, qwen/qwen3-coder-flash)', text: 'qwen-coder-flash (Hermes), a per-run override', source: 'override', disabled: 'Hermes is unavailable' },
          ...['neon', 'carbon', 'hydrogen'].map((name) => ({ id: `gemini-4-${name}-medium`, runner: 'agy', label: `gemini-4-${name}-medium (Antigravity, gemini-4-${name}-medium)`, text: `gemini-4-${name}-medium (Antigravity), a per-run override`, source: 'override', disabled: null })),
        ],
      },
    })
    assert.equal(rowIn(view, 113)?.agent?.tandem, false)
    assert.equal(rowIn(view, 113)?.agent?.steps.length, 5)

    const started = await send(`${h.base}/api/prs/113/runs`, 'POST', { repo: scenario.repo, kind: 'tandem' }, token(h))
    const id = Number(started.body.id)
    // the child writes a step, and the row's patch carries it
    const stream = await openStream(h.base, 'client=steps&visible=true&paused=false')
    try {
      const child = h.launch.children[0]!
      await child.events({ at: '2026-10-28T14:00:00Z', step: 'review', state: 'started', note: 'primary reviewing' })
      await h.server.launcher.check()
      let carried: Patch | null = null
      while (carried === null) {
        const next = await stream.patch()
        if (next.rows.some((row) => row.number === 113 && (row as OpenRow).agent?.steps[1]?.note === 'primary reviewing')) carried = next
      }
      const cell = (carried.rows.find((row) => row.number === 113) as OpenRow).agent!
      assert.deepEqual([cell.state, cell.tandem, cell.steps[1]?.state, cell.runId], ['running', true, 'started', id])
      assert.deepEqual(cell.starts.map((start) => start.unavailable?.includes('in flight')), [true, true])
    } finally {
      stream.close()
    }
    const listed = await getJson<Record<string, unknown>[]>(`${h.base}/api/prs/113/runs`)
    assert.deepEqual([listed.body[0]?.tandem, (listed.body[0]?.steps as { note: string }[])[1]?.note], [true, 'primary reviewing'])
    assert.ok('sessionId' in (listed.body[0] ?? {}) && 'resume' in (listed.body[0] ?? {}) && 'costUsd' in (listed.body[0] ?? {}))
  } finally {
    await h.cleanup()
  }
})

test('a fix session starts only on the viewer\'s own PR: fix-pr on Claude or Codex, never --no-post, after the identity check; others\' PRs 422, Hermes and agy 400', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', agent: { runner: 'codex', claudeModel: 'sonnet' } } })
  try {
    await filled(h)
    const url = (number: number): string => `${h.base}/api/prs/${number}/runs`
    const view = (await getJson<View>(`${h.base}/api/view`)).body
    // offered on the viewer's own PR that GitHub shows as changes requested, and listed after the reviews; the default is still Self-review. The others have no request and no self-review yet
    assert.equal(rowIn(view, 101)?.agent?.starts.at(-1)?.kind, 'fix')
    for (const number of [103, 104, 120]) assert.ok(!(rowIn(view, number)?.agent?.starts ?? []).some((start) => start.kind === 'fix'), `#${number}`)
    for (const number of [113, 106, 114, 115]) assert.ok(!(rowIn(view, number)?.agent?.starts ?? []).some((start) => start.kind === 'fix'), `#${number}`)
    assert.deepEqual(rowIn(view, 101)?.agent?.starts.find((start) => start.kind === 'fix'), {
      kind: 'fix', label: 'Fix session', button: 'Fix requested changes', command: 'fix-pr', args: ['101'], runners: ['claude', 'codex'],
      posts: { kind: 'push', text: 'Pushes new commits to fix/webhook-retry on GitHub. It posts no replies or reviews, and stops to ask when a request needs judgment.' },
      repo: scenario.repo,
      viewer: 'vera-quill',
      unavailable: null,
      fix: { remote: true, selfReview: null, relevancy: null },
    })
    assert.deepEqual([rowIn(view, 101)?.agent?.action.kind, rowIn(view, 101)?.agent?.action.args], ['selfReview', ['101', '--tandem', '--no-post']])

    // refusals come before anything runs: a PR with nothing to fix is refused whatever the page sends
    const nothing = await send(url(104), 'POST', { repo: scenario.repo, kind: 'fix' }, token(h))
    assert.equal(nothing.status, 422)
    assert.match(String(nothing.body.error), /GitHub shows no request to act on, no finished self-review of its current head has findings, and no relevancy check of its current head wrote a prompt/)
    const others = await send(url(113), 'POST', { repo: scenario.repo, kind: 'fix' }, token(h))
    assert.equal(others.status, 422)
    assert.match(String(others.body.error), /Fix session is offered only on your own PRs, and #113 is not yours/)
    assert.equal((await send(url(114), 'POST', { repo: scenario.repo, kind: 'fix', runner: 'claude' }, token(h))).status, 422)
    for (const runner of ['hermes', 'agy']) {
      const refused = await send(url(101), 'POST', { repo: scenario.repo, kind: 'fix', runner }, token(h))
      assert.equal(refused.status, 400, runner)
      assert.match(String(refused.body.error), /Fix session runs on Claude or Codex/)
    }
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, kind: 'fix', runner: 'codex' }, token(h))).status, 422)
    assert.equal((await send(url(101), 'POST', { repo: scenario.repo, kind: 'fix' })).status, 403)
    assert.equal(h.launch.children.length, 0)
    assert.equal(githubCalls(h.runner).filter((call) => call.args[1] === 'user').length, 0)

    // held to Claude it is Claude's, whatever the configured default is
    const started = await send(url(101), 'POST', { repo: scenario.repo, kind: 'fix', runner: 'claude' }, token(h))
    assert.equal(started.status, 200)
    assert.deepEqual([started.body.runner, started.body.command, started.body.args, started.body.label, started.body.tandem], ['claude', 'fix-pr', ['101'], 'Fix session', false])
    assert.match(lastWrite(h), /"\/fix-pr 101 --emit-json=[^"]+"/)
    assert.ok(!lastWrite(h).includes('--no-post'))
    // the kind the page asks for reaches the spawn: a Fix session keeps the repository's git hooks
    assert.equal(h.launch.children.at(-1)?.request.env.GIT_CONFIG_COUNT, '2')
    assert.equal(h.launch.children.at(-1)?.request.env.GIT_CONFIG_KEY_2, undefined)
    assert.equal(githubCalls(h.runner).filter((call) => call.args[1] === 'user').length, 1)
    // one run per PR, whatever the kind
    assert.equal((await send(url(101), 'POST', { repo: scenario.repo }, token(h))).status, 409)
  } finally {
    await h.cleanup()
  }
})

test('a start that names no kind is the tandem review, with its first reviewer on whatever runner it asks for, and the single review of a Dependabot PR', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', maxConcurrentReviews: 5 } })
  try {
    await filled(h)
    const url = (number: number): string => `${h.base}/api/prs/${number}/runs`
    const tandem = await send(url(106), 'POST', { repo: scenario.repo }, token(h))
    assert.deepEqual([tandem.status, tandem.body.args, tandem.body.runner, tandem.body.tandem], [200, ['106', '--tandem'], 'claude', true])
    // the run's runner is its consolidator's; the runner asked for is its first reviewer's
    const codex = await send(url(113), 'POST', { repo: scenario.repo, runner: 'codex' }, token(h))
    assert.deepEqual([codex.status, codex.body.args, codex.body.runner, codex.body.tandem], [200, ['113', '--tandem'], 'claude', true])
    assert.equal(conductorCall(h.launch.children.at(-1)!.request)?.plan.reviewers[0]?.first.runner, 'codex')
    const dependabot = await send(url(114), 'POST', { repo: scenario.repo }, token(h))
    assert.deepEqual([dependabot.status, dependabot.body.command, dependabot.body.args, dependabot.body.tandem], [200, 'review-dependabot', ['114'], false])
  } finally {
    await h.cleanup()
  }
})

test('the comments check rides on a Self-review start as a boolean: true adds --check-comments after --no-post, false or none is today\'s start, and nothing else can ask for it', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const url = (number: number): string => `${h.base}/api/prs/${number}/runs`
    const stop = async (run: Record<string, unknown>): Promise<void> => {
      const settled = h.server.launcher.settled(Number(run.id))
      await send(`${h.base}/api/runs/${run.id}/stop`, 'POST', undefined, token(h))
      await settled
    }

    // a value that is not a boolean is 400, whatever the PR, and before anything runs
    for (const value of ['true', 1, null, [], {}]) {
      for (const number of [104, 113]) {
        const bad = await send(url(number), 'POST', { repo: scenario.repo, checkComments: value }, token(h))
        assert.equal(bad.status, 400, `${JSON.stringify(value)} on #${number}`)
        assert.match(String(bad.body.error), /checkComments must be true or false/)
      }
    }
    // a start that is not a Self-review is refused, whatever the kind, and nothing runs
    const refusals: [number, Record<string, unknown>][] = [
      [113, {}], [113, { kind: 'default' }], [113, { kind: 'tandem' }], [113, { kind: 'stack' }],
      [106, {}], [114, {}], [115, {}],
      // a Self-review that names no kind is the tandem one, which takes no comments check
      [104, {}], [104, { kind: 'tandem' }], [104, { kind: 'stack' }], [104, { kind: 'fix' }],
    ]
    for (const [number, ask] of refusals) {
      const refused = await send(url(number), 'POST', { repo: scenario.repo, checkComments: true, ...ask }, token(h))
      assert.equal(refused.status, 422, `#${number} ${JSON.stringify(ask)}`)
      assert.match(String(refused.body.error), /not offered|offered only|GitHub does not mark it as part of a stack/, `#${number} ${JSON.stringify(ask)}`)
    }
    assert.equal(h.launch.children.length, 0)
    assert.equal(githubCalls(h.runner).filter((call) => call.args[1] === 'user').length, 0)

    // checked, on the viewer's own PR: the same arguments with the flag after --no-post, with either runner
    const checked = await send(url(104), 'POST', { repo: scenario.repo, kind: 'default', checkComments: true }, token(h))
    assert.equal(checked.status, 200)
    assert.deepEqual([checked.body.command, checked.body.args, checked.body.label, checked.body.tandem], ['review-pr', ['104', '--no-post', '--check-comments'], 'Self-review', false])
    assert.match(lastWrite(h), /"\/review-pr 104 --no-post --check-comments --emit-json=[^"]+"/)
    await stop(checked.body)
    const codex = await send(url(101), 'POST', { repo: scenario.repo, kind: 'default', runner: 'codex', checkComments: true }, token(h))
    assert.deepEqual([codex.status, codex.body.runner, codex.body.args], [200, 'codex', ['101', '--no-post', '--check-comments']])
    assert.ok(h.launch.children.at(-1)?.request.args.some((arg) => arg.startsWith('$review-pr 101 --no-post --check-comments --emit-json=')))
    await stop(codex.body)

    // off, or not sent, is today's start, on any PR
    const off = await send(url(104), 'POST', { repo: scenario.repo, kind: 'default', checkComments: false }, token(h))
    assert.deepEqual([off.status, off.body.args, off.body.label], [200, ['104', '--no-post'], 'Self-review'])
    assert.match(lastWrite(h), /"\/review-pr 104 --no-post --emit-json=[^"]+"/)
    await stop(off.body)
    const unchanged = await send(url(104), 'POST', { repo: scenario.repo, kind: 'default' }, token(h))
    assert.deepEqual([unchanged.status, unchanged.body.args], [200, ['104', '--no-post']])
    await stop(unchanged.body)
    const others = await send(url(113), 'POST', { repo: scenario.repo, kind: 'default', checkComments: false }, token(h))
    assert.deepEqual([others.status, others.body.args], [200, ['113']])
    assert.match(lastWrite(h), /"\/review-pr 113 --emit-json=[^"]+"/)
    await stop(others.body)

    // the feed offers it on the Self-review start alone, and the row's own action stays as it was
    const view = (await getJson<View>(`${h.base}/api/view`)).body
    assert.deepEqual((rowIn(view, 104)?.agent?.starts ?? []).map((start) => [start.kind, start.checkCommentsArgs]).filter(([, args]) => args !== undefined), [['default', ['104', '--no-post', '--check-comments']]])
    assert.deepEqual(rowIn(view, 104)?.agent?.action.args, ['104', '--tandem', '--no-post'])
    assert.ok((rowIn(view, 113)?.agent?.starts ?? []).every((start) => start.checkCommentsArgs === undefined))
  } finally {
    await h.cleanup()
  }
})

test('a checked Self-review meets the review cap as an unchecked one does: it queues at the cap, keeps its flag, and starts with it', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', maxConcurrentReviews: 1 } })
  try {
    await filled(h)
    const url = (number: number): string => `${h.base}/api/prs/${number}/runs`
    const first = await send(url(113), 'POST', { repo: scenario.repo }, token(h))
    assert.equal(first.body.status, 'running')
    const queued = await send(url(104), 'POST', { repo: scenario.repo, kind: 'default', checkComments: true }, token(h))
    assert.deepEqual([queued.status, queued.body.status, queued.body.args], [200, 'queued', ['104', '--no-post', '--check-comments']])
    assert.equal(h.launch.children.length, 1)
    // the button that asks for it reads Queue, as for an unchecked one
    const view = (await getJson<View>(`${h.base}/api/view`)).body
    assert.equal(rowIn(view, 101)?.agent?.starts.find((start) => start.kind === 'default')?.button, 'Queue self-review')
    const settled = h.server.launcher.settled(Number(first.body.id))
    await send(`${h.base}/api/runs/${first.body.id}/stop`, 'POST', undefined, token(h))
    await settled
    await until(() => h.launch.children.length === 2)
    assert.match(lastWrite(h), /"\/review-pr 104 --no-post --check-comments --emit-json=[^"]+"/)
  } finally {
    await h.cleanup()
  }
})

test('Start immediately (jump queue) through the server: the row offers it with the count from the launcher, and the start runs at once past the cap and is served as started ahead of the queue', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', maxConcurrentReviews: 1 } })
  try {
    await filled(h)
    const url = (number: number): string => `${h.base}/api/prs/${number}/runs`
    const startsOf = async (number: number) => rowIn((await getJson<View>(`${h.base}/api/view`)).body, number)?.agent?.starts ?? []
    // with room, no start offers the jump
    assert.ok((await startsOf(106)).every((start) => start.jump === undefined))
    const first = await send(url(113), 'POST', { repo: scenario.repo }, token(h))
    assert.equal(first.body.status, 'running')
    await until(() => h.server.launcher.queueing().review)
    // the cap is full: every review start on another row reads Queue and offers the jump, naming one running now and two once it starts
    const starts = await startsOf(106)
    const reviewStarts = starts.filter((start) => start.kind !== 'fix')
    assert.ok(reviewStarts.length > 0)
    for (const start of reviewStarts) {
      assert.match(start.button, /^Queue /)
      assert.deepEqual(start.jump, { button: 'Start immediately (jump queue)', text: 'This review starts now, ahead of the queue, and 2 reviews will be running, above the review cap (2 running, cap 1). Nothing else starts until the count falls below the cap.' })
    }
    // the request carries the ordinary start's fields plus the flag
    const jumped = await send(url(106), 'POST', { repo: scenario.repo, viewer: scenario.viewer, kind: 'default', runner: 'claude', jump: true }, token(h))
    assert.deepEqual([jumped.status, jumped.body.status, jumped.body.jumped], [200, 'running', true])
    assert.equal(h.launch.children.length, 2)
    // nothing else starts while the count is above the cap: an ordinary start queues
    const queued = await send(url(118), 'POST', { repo: scenario.repo, kind: 'default' }, token(h))
    assert.deepEqual([queued.body.status, queued.body.jumped], ['queued', false])
    assert.equal(h.launch.children.length, 2)
    // the run's list serves the record too
    const listed = (await getJson<Record<string, unknown>[]>(`${h.base}/api/prs/106/runs`)).body
    assert.equal(listed.find((run) => run.id === jumped.body.id)?.jumped, true)
  } finally {
    await h.cleanup()
  }
})

test('a stale jump is the ordinary start, and the server refuses a jump on a Fix session, on a sweep, and one that is not true or false', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', maxConcurrentReviews: 2 } })
  try {
    await filled(h)
    const url = (number: number): string => `${h.base}/api/prs/${number}/runs`
    // the cap has room and nothing is queued, so the flag changes nothing
    const stale = await send(url(106), 'POST', { repo: scenario.repo, kind: 'default', jump: true }, token(h))
    assert.deepEqual([stale.status, stale.body.status, stale.body.jumped], [200, 'running', false])
    assert.equal((await send(url(113), 'POST', { repo: scenario.repo, kind: 'default', jump: 'yes' }, token(h))).status, 400)
    // #101 is the viewer's own with a change request standing, so it offers a Fix session, which never jumps
    const fix = await send(url(101), 'POST', { repo: scenario.repo, kind: 'fix', jump: true }, token(h))
    assert.equal(fix.status, 422)
    assert.match(String(fix.body.error), /Start immediately \(jump queue\) is offered only on a review/)
    const sweep = await send(`${h.base}/api/sweeps`, 'POST', { repo: scenario.repo, jump: true }, token(h))
    assert.equal(sweep.status, 400)
    assert.match(String(sweep.body.error), /unknown field jump/)
    assert.equal(h.launch.children.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('Start in a fresh session: the server offers it on a review-pr start of a PR with an earlier review session, passes it to the launcher, and refuses one that is not true or false, or on a start that continues no session', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', maxConcurrentReviews: 3 } })
  try {
    await filled(h)
    const url = (number: number): string => `${h.base}/api/prs/${number}/runs`
    const earlier = (number: number) => h.server.cache.createRun({
      repo: scenario.repo, number, command: 'review-pr', args: [String(number)], label: 'Re-review', runner: 'claude', cwd: '~/dev/orbit', sessionId: `earlier-${number}`, pid: null, pidStartedAt: null,
      startedAt: '2026-10-26T14:00:00Z', lastStepAt: null, step: null, stepState: null, finishedAt: '2026-10-26T14:30:00Z', status: 'done', note: null, costUsd: null, resume: `cd ~/dev/orbit && claude --resume earlier-${number}`,
      result: reviewResult({ target: { repo: scenario.repo, pr: number } }) as never,
    }, (runId) => `~/runs/${runId}`)
    const first = earlier(106)
    const second = earlier(118)
    h.server.poller.runChanged(scenario.repo, 106)
    const starts = rowIn((await getJson<View>(`${h.base}/api/view`)).body, 106)?.agent?.starts ?? []
    assert.equal(starts.find((start) => start.kind === 'default')?.resumable?.runId, first.id)
    assert.equal((await send(url(106), 'POST', { repo: scenario.repo, kind: 'default', freshSession: 'yes' }, token(h))).status, 400)
    const relevancy = await send(url(101), 'POST', { repo: scenario.repo, kind: 'relevancy', freshSession: true }, token(h))
    assert.equal(relevancy.status, 422)
    assert.match(String(relevancy.body.error), /Start in a fresh session is offered only on/)
    assert.equal(h.launch.children.length, 0)
    const fresh = await send(url(106), 'POST', { repo: scenario.repo, kind: 'default', freshSession: true }, token(h))
    assert.equal(fresh.status, 200)
    assert.deepEqual(fresh.body.sessionStart, { mode: 'fresh', reason: 'fresh session chosen', fromRun: first.id })
    // a server given no session-file lookup finds no session to resume, and says so
    const missing = await send(url(118), 'POST', { repo: scenario.repo, kind: 'default' }, token(h))
    assert.deepEqual(missing.body.sessionStart, { mode: 'fresh', reason: 'session file not found', fromRun: second.id })
    assert.equal(h.launch.children.length, 2)
  } finally {
    await h.cleanup()
  }
})

test('a fix start reads the self-review that finished last, not the one created last: an earlier-created run that finished later and is clean refuses it with a 422', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const url = `${h.base}/api/prs/104/runs`
    const fixOf = async () => rowIn((await getJson<View>(`${h.base}/api/view`)).body, 104)?.agent?.starts.find((start) => start.kind === 'fix')
    const sha = h.server.cache.readView(scenario.repo).open.find((entry) => entry.number === 104)!.pr.headRefOid
    const record = (finishedAt: string, clean: boolean) => h.server.cache.createRun({
      repo: scenario.repo, number: 104, command: 'review-pr', args: ['104', '--no-post'], label: 'Self-review', runner: 'claude', cwd: '~/dev/orbit', sessionId: 's', pid: null, pidStartedAt: null,
      startedAt: '2026-10-26T14:00:00Z', lastStepAt: null, step: null, stepState: null, finishedAt, status: 'done', note: null, costUsd: null, resume: 'cd ~/dev/orbit && claude --resume s',
      result: reviewResult({ target: { repo: scenario.repo, pr: 104 }, reviewed: { kind: 'commit', sha }, posted: null, notPostedReason: 'noPost', ...(clean ? { findings: [], verdict: 'clean' } : {}) }) as never,
    }, (runId) => `~/runs/${runId}`)
    // the first-created run finishes last and is clean; the second-created run finished earlier and has findings
    record('2026-10-26T15:00:00Z', true)
    record('2026-10-26T14:05:00Z', false)
    assert.equal(await fixOf(), undefined)
    assert.equal((await send(url, 'POST', { repo: scenario.repo, kind: 'fix' }, token(h))).status, 422)
    // a run that finishes after both, with findings, is the one the offer reads
    record('2026-10-26T16:00:00Z', false)
    assert.deepEqual((await fixOf())?.fix, { remote: false, selfReview: { sha: sha.slice(0, 7), findings: 1 }, relevancy: null })
  } finally {
    await h.cleanup()
  }
})

test('a fix start is offered and runs as fix-pr with no --source on a PR with only a finished self-review of its head, and not once that review is for another head', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const url = `${h.base}/api/prs/104/runs`
    const fixOf = async () => rowIn((await getJson<View>(`${h.base}/api/view`)).body, 104)?.agent?.starts.find((start) => start.kind === 'fix')
    assert.equal(await fixOf(), undefined)
    const sha = h.server.cache.readView(scenario.repo).open.find((entry) => entry.number === 104)!.pr.headRefOid
    const record = (reviewed: string, status: 'done' | 'failed' = 'done') => h.server.cache.createRun({
      repo: scenario.repo, number: 104, command: 'review-pr', args: ['104', '--no-post'], label: 'Self-review', runner: 'claude', cwd: '~/dev/orbit', sessionId: 's', pid: null, pidStartedAt: null,
      startedAt: '2026-10-26T14:00:00Z', lastStepAt: null, step: null, stepState: null, finishedAt: '2026-10-26T14:05:00Z', status, note: null, costUsd: null, resume: 'cd ~/dev/orbit && claude --resume s',
      result: reviewResult({ target: { repo: scenario.repo, pr: 104 }, reviewed: { kind: 'commit', sha: reviewed }, posted: null, notPostedReason: 'noPost' }) as never,
    }, (runId) => `~/runs/${runId}`)
    // a self-review of another head offers nothing, and the start is refused
    record('0123456789abcdef0123456789abcdef01234567')
    assert.equal((await send(url, 'POST', { repo: scenario.repo, kind: 'fix' }, token(h))).status, 422)
    // a self-review of the head with findings offers it, and the start carries no --source
    record(sha)
    const option = await fixOf()
    assert.deepEqual(option?.fix, { remote: false, selfReview: { sha: sha.slice(0, 7), findings: 1 }, relevancy: null })
    const started = await send(url, 'POST', { repo: scenario.repo, kind: 'fix' }, token(h))
    assert.equal(started.status, 200)
    assert.deepEqual([started.body.command, started.body.args], ['fix-pr', ['104']])
    assert.match(lastWrite(h), /"\/fix-pr 104 --emit-json=[^"]+"/)
    assert.ok(!lastWrite(h).includes('--source'))
  } finally {
    await h.cleanup()
  }
})

test('a start whose Claude command file is missing is offered disabled with the reason and refused before anything runs, and the same start runs once the file is installed, with no restart', async () => {
  // the real read, of command files under the test's own home, which is known only once the harness has made it
  const where = { home: '' }
  const launch = fakeLaunch()
  launch.deps.missingCommands = () => readMissingCommands(where.home, isRegularFile)
  const h = await setup({ config: { cloneDir: '~/dev/orbit' }, launch })
  try {
    where.home = h.home
    const folder = join(h.home, '.claude', 'commands')
    await mkdir(folder, { recursive: true })
    // installed except review-pr, update-pr, and the sweep
    for (const command of ['review-stack', 'review-dependabot', 'relevancy-pr', 'fix-pr']) await writeFile(join(folder, `${command}.md`), '')
    await filled(h)
    const view = async (): Promise<View> => (await getJson<View>(`${h.base}/api/view`)).body
    const reason = (command: string): string => `the Claude command /${command} is not installed: ~/.claude/commands/${command}.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew`
    const before = await view()
    const starts = rowIn(before, 106)?.agent?.starts ?? []
    assert.deepEqual(starts.map((start) => [start.kind, start.unavailable, start.commandMissing ?? null]), [['tandem', reason('review-pr'), reason('review-pr')], ['default', null, reason('review-pr')]])
    // Codex can run update-pr, so the buttons stay
    assert.equal(rowIn(before, 101)?.agent?.updateRefusal, undefined)
    assert.equal(before.sweeps.start.commandMissing, reason('review-dependabot-sweep'))
    // the server refuses every start on Claude, and a Codex start of the same command is not refused
    for (const body of [{ repo: scenario.repo }, { repo: scenario.repo, kind: 'tandem' }, { repo: scenario.repo, kind: 'default', runner: 'claude' }]) {
      const refused = await send(`${h.base}/api/prs/106/runs`, 'POST', body, token(h))
      assert.equal(refused.status, 422, JSON.stringify(body))
      assert.equal(refused.body.error, reason('review-pr'))
    }
    const sha = h.server.cache.readView(scenario.repo).open.find((entry) => entry.number === 101)!.pr.headRefOid
    const update = { action: 'update', repo: scenario.repo, viewer: scenario.viewer, headSha: sha, base: 'main', runner: 'claude' }
    const updateRefused = await send(`${h.base}/api/prs/101/actions`, 'POST', update, { ...token(h), Origin: h.base })
    assert.equal(updateRefused.status, 422)
    assert.equal(updateRefused.body.error, reason('update-pr'))
    const sweepRefused = await send(`${h.base}/api/sweeps`, 'POST', { repo: scenario.repo, viewer: scenario.viewer, runner: 'claude' }, token(h))
    assert.equal(sweepRefused.status, 422)
    assert.equal(sweepRefused.body.error, reason('review-dependabot-sweep'))
    assert.equal(h.launch.children.length, 0)
    const codex = await send(`${h.base}/api/prs/113/runs`, 'POST', { repo: scenario.repo, kind: 'default', runner: 'codex' }, token(h))
    assert.equal(codex.status, 200)
    assert.equal(h.launch.children.length, 1)

    // installed while the server runs: the next view offers the starts, and they run
    for (const command of ['review-pr', 'update-pr', 'review-dependabot-sweep']) await writeFile(join(folder, `${command}.md`), '')
    const after = await view()
    assert.deepEqual((rowIn(after, 106)?.agent?.starts ?? []).map((start) => [start.kind, start.unavailable, start.commandMissing ?? null]), [['tandem', null, null], ['default', null, null]])
    assert.equal(rowIn(after, 101)?.agent?.updateRefusal, undefined)
    assert.equal(after.sweeps.start.commandMissing, undefined)
    const started = await send(`${h.base}/api/prs/106/runs`, 'POST', { repo: scenario.repo }, token(h))
    assert.equal(started.status, 200)
    assert.deepEqual([started.body.command, started.body.runner], ['review-pr', 'claude'])
    assert.match(tandemTexts(h).consolidator, /^\/review-pr 106 --consolidate=\S+ --no-post --emit-json=/)
    const updated = await send(`${h.base}/api/prs/101/actions`, 'POST', update, { ...token(h), Origin: h.base })
    assert.equal(updated.status, 200, JSON.stringify(updated.body))
    assert.match(lastWrite(h), /"\/update-pr 101 --head=/)
  } finally {
    await h.cleanup()
  }
})

test('a fix start is refused when gh is signed in as someone else, even on the viewer\'s own PR', async () => {
  const fixtures = fixtureRunner()
  const other = fakeRunner((args) => args[0] === 'api' && args[1] === 'user' ? ok('someone-else\n') : fixtures.runner(args))
  const h = await setup({ config: { cloneDir: '~/dev/orbit' }, runner: other })
  try {
    await filled(h)
    const refused = await send(`${h.base}/api/prs/101/runs`, 'POST', { repo: scenario.repo, kind: 'fix' }, token(h))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /gh is signed in as someone-else, but the viewer is vera-quill/)
    assert.equal(h.launch.children.length, 0)
  } finally {
    await h.cleanup()
  }
})

const reportBody = (priorities: string[], sha = 'abc1234'): string =>
  `Reviewed commit: \`feat/x\` @ \`${sha}\`\n\n## Summary\n\n${priorities.length === 0 ? 'No actionable findings.' : priorities.map((priority) => `- **${priority}**\n  - Something (a.ts)`).join('\n')}\n`

test('GET /api/prs/<n>/reports lists a PR\'s reports newest first, and GET /api/reports/<name> serves one as HTML and raw Markdown', async () => {
  const hostile = '## Findings\n\n**[P1] Bad**\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1)) ![y](javascript:alert(2)) [ok](https://example.test/a)\n'
  const h = await setup({ files: {
    'agents/output/PR-101.md': reportBody(['P1']),
    'agents/output/PR-101-codex.md': reportBody([]),
    'agents/output/PR-102.md': hostile,
    'agents/output/PR-1010.md': reportBody(['P3']),
  } })
  try {
    const listed = await getJson<ReportEntry[]>(`${h.base}/api/prs/101/reports`)
    assert.equal(listed.status, 200)
    // the draft of the same commit is under its report, not an entry of its own
    const own = listed.body[0]!
    assert.deepEqual([listed.body.length, own.source, own.name, own.reviewedCommit, own.verdict, own.tandem, Number.isNaN(Date.parse(own.at))], [1, 'disk', 'PR-101.md', 'abc1234', 'changesRequested', true, false])
    assert.deepEqual(own.reviewers.map((reviewer) => [reviewer.name, reviewer.verdict, reviewer.model]), [['PR-101-codex.md', 'clean', null]])
    assert.deepEqual(Object.keys(own).sort(), ['access', 'at', 'degraded', 'fallback', 'id', 'importedFrom', 'isCurrentHead', 'key', 'kind', 'model', 'name', 'notPostedReason', 'outcome', 'posted', 'prClosedAt', 'prNumber', 'prState', 'reviewedCommit', 'reviewers', 'runId', 'source', 'supersededAt', 'tandem', 'title', 'verdict'])
    assert.deepEqual((await getJson<unknown[]>(`${h.base}/api/prs/103/reports`)).body, [])
    assert.equal((await getJson<unknown>(`${h.base}/api/prs/abc/reports`)).status, 400)

    const report = await getJson<{ name: string, modifiedAt: string, html: string, raw: string }>(`${h.base}/api/reports/PR-102.md`)
    assert.equal(report.status, 200)
    assert.deepEqual(Object.keys(report.body).sort(), ['html', 'modifiedAt', 'name', 'raw'])
    assert.equal(report.body.raw, hostile)
    assert.match(report.body.html, /<h2>Findings<\/h2>/)
    assert.ok(!report.body.html.includes('<script'))
    assert.ok(!/javascript:/i.test(report.body.html))
    assert.match(report.body.html, /<a href="https:\/\/example\.test\/a" target="_blank" rel="noopener noreferrer nofollow">ok<\/a>/)
    assert.equal((await getJson<unknown>(`${h.base}/api/reports/PR-103.md`)).status, 404)
  } finally {
    await h.cleanup()
  }
})

test('the report endpoints read nothing outside reportsDir: odd names, symlinks out, directories and big files', async () => {
  const h = await setup({ files: { 'agents/output/PR-101.md': reportBody([]), 'secret/PR-104.md': 'outside', 'agents/PR-105.md': 'parent' } })
  try {
    const output = join(h.home, 'agents', 'output')
    await symlink(join(h.home, 'secret', 'PR-104.md'), join(output, 'PR-104.md'))
    await symlink(join(h.home, 'agents', 'PR-105.md'), join(output, 'PR-105.md'))
    await mkdir(join(output, 'PR-106.md'))
    await writeFile(join(output, 'PR-107.md'), 'x'.repeat(1024 * 1024 + 1))
    await writeFile(join(output, 'PR-108.md'), 'x'.repeat(1024 * 1024))
    const get = (name: string) => raw(h.server.port, `/api/reports/${name}`)
    assert.equal((await get('PR-101.md')).status, 200)
    assert.equal((await get('PR-108.md')).status, 200)
    assert.equal((await get('PR-107.md')).status, 413)
    for (const name of ['PR-104.md', 'PR-105.md', 'PR-106.md', 'PR-999.md']) {
      const refused = await get(name)
      assert.equal(refused.status, 404, name)
      assert.ok(!refused.body.includes('outside') && !refused.body.includes('parent'), name)
    }
    for (const name of ['..%2Fsecret%2FPR-104.md', '..%2FPR-105.md', '%2e%2e%2fPR-105.md', 'PR-1%2F..%2FPR-101.md', '%2Fetc%2Fpasswd', 'PR-101.md%00', 'PR-..md', 'notes.md', 'PR-101.txt', '%E0%A4%A']) {
      assert.equal((await get(name)).status, 400, name)
    }
    for (const path of ['/api/reports/../PR-105.md', '/api/reports//PR-101.md', '/api/reports/', '/api/reports/sub/PR-101.md']) {
      assert.ok([400, 404].includes((await raw(h.server.port, path)).status), path)
    }
    // the listing skips the symlinks, the directory and any file that is not this PR's
    assert.deepEqual((await getJson<unknown[]>(`${h.base}/api/prs/104/reports`)).body, [])
    assert.deepEqual((await getJson<unknown[]>(`${h.base}/api/prs/106/reports`)).body, [])
  } finally {
    await h.cleanup()
  }
})

test('GET /api/prs/<n>/reports lists FIX-<n>.md beside the review reports, and GET /api/reports/FIX-<n>.md serves it', async () => {
  const fix = 'PR: #101 `fix/webhook-retry` @ `aaaaaaa`\nBase: `main`\nPush: pushed `bbbbbbb` (2 commits)\n\n## Summary\n\n- **P1** is not a verdict here\n\n[x](javascript:alert(1))\n'
  const h = await setup({ files: {
    'agents/output/PR-101.md': reportBody(['P1']),
    'agents/output/FIX-101.md': fix,
    'agents/output/FIX-1010.md': fix,
    'agents/output/FIX-101-old.md': fix,
    'secret/FIX-104.md': 'outside',
  } })
  try {
    const output = join(h.home, 'agents', 'output')
    await symlink(join(h.home, 'secret', 'FIX-104.md'), join(output, 'FIX-104.md'))
    const listed = await getJson<ReportEntry[]>(`${h.base}/api/prs/101/reports`)
    assert.deepEqual(listed.body.map((entry) => [entry.name, entry.kind, entry.reviewedCommit, entry.verdict, entry.tandem]).sort(), [
      ['FIX-101.md', 'fix', 'aaaaaaa', null, false],
      ['PR-101.md', 'review', 'abc1234', 'changesRequested', false],
    ])
    assert.deepEqual((await getJson<unknown[]>(`${h.base}/api/prs/1010/reports`)).body.length, 1)
    assert.deepEqual((await getJson<unknown[]>(`${h.base}/api/prs/104/reports`)).body, [])
    const served = await getJson<{ name: string, html: string, raw: string }>(`${h.base}/api/reports/FIX-101.md`)
    assert.equal(served.status, 200)
    assert.equal(served.body.raw, fix)
    assert.ok(!/javascript:/i.test(served.body.html))
    const get = (name: string) => raw(h.server.port, `/api/reports/${name}`)
    assert.equal((await get('FIX-104.md')).status, 404)
    assert.ok(!(await get('FIX-104.md')).body.includes('outside'))
    for (const name of ['FIX-101-old.md', '..%2Fsecret%2FFIX-104.md', 'FIX-1%2F..%2FFIX-101.md', 'fix-101.md', 'FIX-101.md%00', 'FIX-.md']) {
      assert.equal((await get(name)).status, 400, name)
    }
    // a fix report is never a self-review
    await filled(h)
    const view = (await getJson<View>(`${h.base}/api/view`)).body
    assert.equal((rowIn(view, 101) as MineRow | undefined)?.selfReview.file, 'PR-101.md')
  } finally {
    await h.cleanup()
  }
})

test('the report endpoints are reads with no token, but the Host check applies; a missing reportsDir means no reports', async () => {
  const h = await setup({ config: { reportsDir: '~/missing/output' }, files: { 'agents/output/PR-101.md': reportBody([]) } })
  try {
    assert.equal((await raw(h.server.port, '/api/prs/101/reports', { Host: 'pit-view.attacker.test' })).status, 403)
    assert.equal((await raw(h.server.port, '/api/reports/PR-101.md', { Host: 'pit-view.attacker.test' })).status, 403)
    assert.deepEqual((await getJson<unknown[]>(`${h.base}/api/prs/101/reports`)).body, [])
    assert.equal((await getJson<unknown>(`${h.base}/api/reports/PR-101.md`)).status, 404)
    assert.equal((await raw(h.server.port, '/api/reports/PR-101.md', {}, 'POST')).status, 405)
    await saveConfigAs(h.server, { ...(await getJson<Config>(`${h.base}/api/config`)).body, reportsDir: '~/agents/output' })
    assert.equal((await getJson<unknown[]>(`${h.base}/api/prs/101/reports`)).body.length, 1)
    assert.equal((await getJson<unknown>(`${h.base}/api/reports/PR-101.md`)).status, 200)
  } finally {
    await h.cleanup()
  }
})

// Dependabot sweeps: their own endpoints, view, and live feed (section 8, Sweeps)

const sweepsUrl = (h: Harness): string => `${h.base}/api/sweeps`

const writeSweepSummary = (h: Harness): Promise<void> =>
  mkdir(join(h.home, 'agents', 'output'), { recursive: true }).then(() => writeFile(join(h.home, 'agents', 'output', 'dependabot-sweep-octo-example-orbit-2026-10-26.md'), '# sweep\n'))

test('a Dependabot sweep started through the server is never a tandem: no --tandem on its row, its request, or the line the process is given', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    const started = await send(sweepsUrl(h), 'POST', { repo: scenario.repo }, { ...token(h), Origin: h.base })
    assert.equal(started.status, 200)
    assert.doesNotMatch(JSON.stringify(started.body), /--tandem/)
    assert.match(lastWrite(h), /\/review-dependabot-sweep /)
    assert.doesNotMatch(lastWrite(h), /--tandem/)
    const recorded = JSON.parse(await readFile(join(h.home, '.local', 'state', 'pit-view', 'sweeps', String(started.body.id), 'request.json'), 'utf8')) as { command: string, args: string[] }
    assert.equal(recorded.command, 'review-dependabot-sweep')
    assert.equal(recorded.args.some((arg) => arg.includes('tandem')), false)
  } finally {
    await h.cleanup()
  }
})

test('starting a sweep needs the token and the Host, Origin, and content-type checks, takes only a runner, and is one per repository', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    const url = sweepsUrl(h)
    assert.equal((await send(url, 'POST')).status, 403)
    assert.match(String((await send(url, 'POST', undefined, { 'X-Pit-View-Token': 'not-the-token' })).body.error), /token/)
    assert.equal((await send(url, 'POST', undefined, { ...token(h), Origin: 'http://attacker.test' })).status, 403)
    assert.equal((await raw(h.server.port, '/api/sweeps', { ...token(h), Host: 'pit-view.attacker.test' }, 'POST')).status, 403)
    assert.equal((await send(url, 'POST', 'runner=codex', { ...token(h), 'Content-Type': 'text/plain' })).status, 415)
    // the body may carry the runner and nothing else: no --no-post, no arguments
    assert.equal((await send(url, 'POST', { runner: 'hermes' }, token(h))).status, 400)
    assert.equal((await send(url, 'POST', { noPost: true }, token(h))).status, 400)
    assert.equal((await send(url, 'POST', { args: ['--no-post'] }, token(h))).status, 400)
    assert.equal((await send(url, 'POST', ['codex'], token(h))).status, 400)
    assert.equal(h.launch.children.length, 0)

    const started = await send(url, 'POST', { repo: scenario.repo }, { ...token(h), Origin: h.base })
    assert.equal(started.status, 200)
    assert.deepEqual([started.body.status, started.body.command, started.body.args, started.body.label, started.body.runner, started.body.cwd],
      ['running', 'review-dependabot-sweep', [scenario.repo, '--parallel', '1'], 'Dependabot sweep', 'claude', '~/dev/orbit'])
    assert.equal('number' in started.body, false)
    const line = lastWrite(h)
    assert.match(line, /\/review-dependabot-sweep octo-example\/orbit --parallel 1 --emit-json=.*\/sweeps\/1/)
    assert.doesNotMatch(line, /--no-post/)
    // the start's one GitHub call is the identity check
    assert.equal(githubCalls(h.runner).filter((call) => call.args[0] === 'api' && call.args[1] === 'user').length, 1)

    const busy = await send(url, 'POST', {}, token(h))
    assert.equal(busy.status, 409)
    assert.match(String(busy.body.error), /sweep for octo-example\/orbit is already in flight/)
    assert.equal(h.launch.children.length, 1)
    // a sweep does not hold up a PR's own run, and its record is not in that PR's runs
    await filled(h)
    const run = await send(`${h.base}/api/prs/106/runs`, 'POST', { repo: scenario.repo }, token(h))
    assert.equal(run.status, 200)
    assert.deepEqual((await getJson<Record<string, unknown>[]>(`${h.base}/api/prs/106/runs`)).body.map((entry) => entry.command), ['review-pr'])
  } finally {
    await h.cleanup()
  }
})

test('a sweep start naming a repository that is no longer the one in effect is refused with 409 and starts nothing', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    const url = sweepsUrl(h)
    const stale = await send(url, 'POST', { runner: 'claude', repo: 'octo-example/other' }, token(h))
    assert.equal(stale.status, 409)
    assert.match(String(stale.body.error), /octo-example\/other/)
    assert.equal((await send(url, 'POST', { repo: 7 }, token(h))).status, 400)
    assert.equal(h.launch.children.length, 0)
    assert.deepEqual((await getJson<unknown[]>(url)).body, [])
    // the repository changes under an open confirmation: the one it showed is stale now
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    assert.equal((await saveConfigAs(h.server, { ...stored, repo: 'octo-example/other' })).status, 200)
    const moved = await send(url, 'POST', { runner: 'claude', repo: scenario.repo }, token(h))
    assert.equal(moved.status, 409)
    assert.equal(h.launch.children.length, 0)
    assert.deepEqual((await getJson<unknown[]>(url)).body, [])
  } finally {
    await h.cleanup()
  }
})

test('a run start naming a repository that is no longer the one in effect is refused with 409 and starts nothing, and one naming none is refused with 400', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const url = `${h.base}/api/prs/106/runs`
    // an older page that names no repository is refused rather than guessed at
    const omitted = await send(url, 'POST', { kind: 'default', runner: 'claude', viewer: scenario.viewer }, token(h))
    assert.equal(omitted.status, 400)
    assert.match(String(omitted.body.error), /repo is required/)
    assert.equal((await send(url, 'POST', undefined, token(h))).status, 400)
    assert.equal((await send(url, 'POST', { repo: 7 }, token(h))).status, 400)
    // another repository than the one in effect
    const stale = await send(url, 'POST', { kind: 'default', runner: 'claude', repo: 'octo-example/other', viewer: scenario.viewer }, token(h))
    assert.equal(stale.status, 409)
    assert.match(String(stale.body.error), /octo-example\/other/)
    assert.equal(h.launch.children.length, 0)
    assert.deepEqual((await getJson<unknown[]>(url)).body, [])
    // the repository changes under an open confirmation: the one it showed is stale now, though the PR number may exist in the new one
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    assert.equal((await saveConfigAs(h.server, { ...stored, repo: 'octo-example/other' })).status, 200)
    const moved = await send(url, 'POST', { kind: 'default', runner: 'claude', repo: scenario.repo, viewer: scenario.viewer }, token(h))
    assert.equal(moved.status, 409)
    assert.equal(h.launch.children.length, 0)
  } finally {
    await h.cleanup()
  }
})

// the viewer and the gh account change together while a confirmation is open: the server's configuration has moved on, and the page still shows the old account until its feed patch arrives
const switchedAccount = async (): Promise<{ h: Harness, switchTo: (login: string) => Promise<void> }> => {
  let login: string = scenario.viewer
  const fixtures = fixtureRunner()
  const runner = fakeRunner((args) => args[0] === 'api' && args[1] === 'user' ? ok(`${login}\n`) : fixtures.runner(args))
  const h = await setup({ runner, config: { cloneDir: '~/dev/orbit' } })
  const switchTo = async (next: string): Promise<void> => {
    login = next
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    assert.equal((await saveConfigAs(h.server, { ...stored, viewer: next })).status, 200)
  }
  return { h, switchTo }
}

test('a sweep start naming a viewer that is no longer the one in effect is refused with 409 and starts nothing', async () => {
  const { h, switchTo } = await switchedAccount()
  try {
    const url = sweepsUrl(h)
    assert.equal((await send(url, 'POST', { repo: scenario.repo, viewer: 7 }, token(h))).status, 400)
    await switchTo('new-account')
    const stale = await send(url, 'POST', { runner: 'claude', repo: scenario.repo, viewer: scenario.viewer }, token(h))
    assert.equal(stale.status, 409)
    assert.match(String(stale.body.error), /new-account/)
    assert.match(String(stale.body.error), new RegExp(scenario.viewer))
    assert.equal(h.launch.children.length, 0)
    assert.deepEqual((await getJson<unknown[]>(url)).body, [])
    // the confirmation named the viewer now in effect, in any letter case, so it starts
    const current = await send(url, 'POST', { runner: 'claude', repo: scenario.repo, viewer: 'NEW-ACCOUNT' }, token(h))
    assert.equal(current.status, 200)
    assert.equal(h.launch.children.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('a run start naming a viewer that is no longer the one in effect is refused with 409 and starts nothing', async () => {
  const { h, switchTo } = await switchedAccount()
  try {
    await filled(h)
    const url = `${h.base}/api/prs/106/runs`
    assert.equal((await send(url, 'POST', { repo: scenario.repo, viewer: 7 }, token(h))).status, 400)
    await switchTo('new-account')
    const stale = await send(url, 'POST', { kind: 'default', runner: 'claude', repo: scenario.repo, viewer: scenario.viewer }, token(h))
    assert.equal(stale.status, 409)
    assert.match(String(stale.body.error), /new-account/)
    assert.equal(h.launch.children.length, 0)
    assert.deepEqual((await getJson<unknown[]>(url)).body, [])
    // the confirmation named the viewer now in effect, in any letter case, so it starts
    const current = await send(url, 'POST', { kind: 'default', runner: 'claude', repo: scenario.repo, viewer: 'NEW-ACCOUNT' }, token(h))
    assert.equal(current.status, 200)
    assert.equal(h.launch.children.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('the sweeps the cache prunes leave memory, the list, and the feed with the same ids', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    const { cache } = h.server
    const fields = { command: 'review-dependabot-sweep', args: [scenario.repo, '--parallel', '1'], label: 'Dependabot sweep', runner: 'claude' as const, cwd: '~/dev/orbit', sessionId: null, pid: null, pidStartedAt: null, startedAt: '2026-10-26T17:00:00Z', lastStepAt: null, step: null, stepState: null, finishedAt: '2026-10-26T17:05:00Z', status: 'done' as const, result: null, note: null, costUsd: null, resume: null }
    const oldest = cache.createSweep({ ...fields, repo: scenario.repo }, (id) => `~/s/${id}`)
    // memory holds it, as the launcher's change announces it
    h.server.sweeps.set(oldest)
    assert.deepEqual((await getJson<{ id: number }[]>(sweepsUrl(h))).body.map((sweep) => sweep.id), [oldest.id])
    for (let index = 0; index < 49; index += 1) cache.createSweep({ ...fields, repo: 'octo-example/other' }, (id) => `~/s/${id}`)
    const stream = await openStream(h.base, 'client=tab-1&visible=false&paused=false')
    // the 51st sweep pushes the oldest out of the table
    const started = await send(sweepsUrl(h), 'POST', undefined, token(h))
    assert.equal(started.status, 200)
    assert.equal(cache.getSweep(oldest.id), null)
    assert.equal(h.server.sweeps.get(oldest.id), undefined)
    assert.deepEqual((await getJson<{ id: number }[]>(sweepsUrl(h))).body.map((sweep) => sweep.id), [started.body.id])
    const view = (await getJson<{ sweeps: { items: { id: number }[] } }>(`${h.base}/api/view`)).body
    assert.deepEqual(view.sweeps.items.map((sweep) => sweep.id), [started.body.id])
    // the feed announced the start, then the removal, each with the sweeps whole; the queue announcement of the slot it took may come between them, with the sweeps as they then stood
    const first = await stream.until((patch) => patch.sweeps !== undefined)
    assert.deepEqual(first.sweeps?.items.map((sweep) => sweep.id), [started.body.id, oldest.id])
    const second = await stream.until((patch) => patch.sweeps?.items.length === 1)
    assert.deepEqual(second.sweeps?.items.map((sweep) => sweep.id), [started.body.id])
    stream.close()
  } finally {
    await h.cleanup()
  }
})

test('a sweep start is refused with a clear error: no cloneDir, a folder that is not the clone, or another gh account', async () => {
  const unset = await setup()
  try {
    const refused = await send(sweepsUrl(unset), 'POST', undefined, token(unset))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /set cloneDir/)
    assert.equal(unset.launch.children.length, 0)
  } finally {
    await unset.cleanup()
  }
  const notClone = await setup({ config: { cloneDir: '~/dev/orbit' }, launch: fakeLaunch({ remotes: 'origin\thttps://github.com/octo-example/other (fetch)\n' }) })
  try {
    const refused = await send(sweepsUrl(notClone), 'POST', undefined, token(notClone))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /no remote for octo-example\/orbit/)
  } finally {
    await notClone.cleanup()
  }
  const fixtures = fixtureRunner()
  const other = fakeRunner((args) => args[0] === 'api' && args[1] === 'user' ? ok('someone-else\n') : fixtures.runner(args))
  const mismatch = await setup({ runner: other, config: { cloneDir: '~/dev/orbit' } })
  try {
    const refused = await send(sweepsUrl(mismatch), 'POST', undefined, token(mismatch))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /gh is signed in as someone-else, but the viewer is vera-quill/)
    assert.equal(mismatch.launch.children.length, 0)
  } finally {
    await mismatch.cleanup()
  }
})

test('GET /api/sweeps lists the repository\'s sweeps newest first with the parsed result, and a sweep stops at its own path with the same rules', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    assert.deepEqual((await getJson<unknown[]>(sweepsUrl(h))).body, [])
    await writeSweepSummary(h)
    const first = await send(sweepsUrl(h), 'POST', undefined, token(h))
    const child = h.launch.children[0]!
    await child.result(sweepResult())
    const settled = h.server.sweepLauncher.settled(Number(first.body.id))
    child.exit(0)
    await settled
    const second = await send(sweepsUrl(h), 'POST', undefined, token(h))
    const listed = await getJson<Record<string, any>[]>(sweepsUrl(h))
    assert.equal(listed.status, 200)
    assert.deepEqual(listed.body.map((sweep) => [sweep.id, sweep.status]), [[second.body.id, 'running'], [first.body.id, 'done']])
    assert.equal(listed.body[1]?.text, 'Done · 2 swept')
    assert.deepEqual(listed.body[1]?.result.counts, { swept: 2, fresh: 1, reused: 1, failed: 0 })
    assert.deepEqual(listed.body[1]?.result.rows.map((row: Record<string, unknown>) => row.number), [201, 202])
    assert.equal(listed.body[1]?.result.summary, '~/agents/output/dependabot-sweep-octo-example-orbit-2026-10-26.md')
    assert.equal('result' in (listed.body[0] ?? {}) && listed.body[0]?.result, null)

    // why stop has a path of its own: sweeps and runs count their ids apart
    const stopUrl = `${h.base}/api/sweeps/${second.body.id}/stop`
    assert.equal((await send(stopUrl, 'POST')).status, 403)
    assert.equal((await send(stopUrl, 'POST', undefined, { ...token(h), Origin: 'http://attacker.test' })).status, 403)
    assert.equal((await send(`${h.base}/api/sweeps/abc/stop`, 'POST', undefined, token(h))).status, 400)
    assert.equal((await send(`${h.base}/api/sweeps/999/stop`, 'POST', undefined, token(h))).status, 404)
    const stopping = h.server.sweepLauncher.settled(Number(second.body.id))
    const stopped = await send(stopUrl, 'POST', undefined, token(h))
    assert.equal(stopped.status, 200)
    assert.equal(stopped.body.status, 'running')
    assert.equal((await stopping).status, 'stopped')
    assert.deepEqual(h.launch.kills, [{ pid: -h.launch.children[1]!.pid, signal: 'SIGTERM' }])
    assert.equal((await send(stopUrl, 'POST', undefined, token(h))).status, 409)
    // a run's stop path does not reach a sweep
    assert.equal((await send(`${h.base}/api/runs/${first.body.id}/stop`, 'POST', undefined, token(h))).status, 404)
  } finally {
    await h.cleanup()
  }
})

test('the server\'s review engine and sweep engine share one count and one queue: a sweep waits behind a review, Run sweep says so, and it starts as the review ends', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', maxConcurrentReviews: 1 } })
  try {
    await filled(h)
    const before = (await getJson<View>(`${h.base}/api/view`)).body
    assert.equal(before.sweeps.start.button, 'Run sweep')
    assert.doesNotMatch(rowIn(before, 118)?.agent?.action.label ?? '', /^Queue /)
    const first = await send(`${h.base}/api/prs/113/runs`, 'POST', { repo: scenario.repo }, token(h))
    assert.equal(first.body.status, 'running')
    // a loaded view reads the answer as it is
    const full = (await getJson<View>(`${h.base}/api/view`)).body
    assert.deepEqual([full.sweeps.start.button, full.sweeps.start.name], ['Queue sweep', 'Queue a Dependabot sweep of octo-example/orbit'])

    const sweep = await send(sweepsUrl(h), 'POST', undefined, token(h))
    assert.deepEqual([sweep.status, sweep.body.status, sweep.body.text, sweep.body.pid], [200, 'queued', null, null])
    assert.equal(h.launch.children.length, 1)
    // a queued sweep holds its repository
    assert.equal((await send(sweepsUrl(h), 'POST', undefined, token(h))).status, 409)
    const waiting = (await getJson<View>(`${h.base}/api/view`)).body
    assert.match(waiting.sweeps.start.unavailable ?? '', /already in flight/)
    assert.equal(waiting.sweeps.items[0]?.status, 'queued')
    // and a review of another PR queues behind it, which its button says
    assert.match(rowIn(waiting, 118)?.agent?.action.label ?? '', /^Queue /)

    const settled = h.server.launcher.settled(Number(first.body.id))
    h.launch.children[0]!.exit(1)
    await settled
    await until(() => h.launch.children.length === 2)
    assert.match(lastWrite(h), /\/review-dependabot-sweep octo-example\/orbit --parallel 1 --emit-json=/)
    await until(() => h.server.sweeps.get(Number(sweep.body.id))?.status === 'running')
    assert.equal(h.server.cache.getSweep(Number(sweep.body.id))?.status, 'running')
    // the sweep now holds the one slot, so the same cap still reads queue
    const after = (await getJson<View>(`${h.base}/api/view`)).body
    assert.equal(after.sweeps.start.button, 'Queue sweep')
    assert.match(rowIn(after, 118)?.agent?.action.label ?? '', /^Queue /)
  } finally {
    await h.cleanup()
  }
})

test('a queued sweep stops at its own path and leaves the list as stopped, and a sweep started first holds the review behind it', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', maxConcurrentReviews: 1 } })
  try {
    await filled(h)
    const running = await send(sweepsUrl(h), 'POST', undefined, token(h))
    assert.equal(running.body.status, 'running')
    const review = await send(`${h.base}/api/prs/113/runs`, 'POST', { repo: scenario.repo }, token(h))
    assert.equal(review.body.status, 'queued')
    await send(`${h.base}/api/sweeps/${String(running.body.id)}/stop`, 'POST', undefined, token(h))
    const stoppedAt = h.server.sweepLauncher.settled(Number(running.body.id))
    h.launch.children[0]!.exit(0, 'SIGTERM')
    assert.equal((await stoppedAt).status, 'stopped')
    await until(() => h.launch.children.length === 2)

    const queued = await send(sweepsUrl(h), 'POST', undefined, token(h))
    assert.equal(queued.body.status, 'queued')
    const stopped = await send(`${h.base}/api/sweeps/${String(queued.body.id)}/stop`, 'POST', undefined, token(h))
    assert.deepEqual([stopped.status, stopped.body.status, stopped.body.text], [200, 'stopped', 'Stopped'])
    assert.equal(h.launch.children.length, 2)
    // it is settled, so a second stop is 409 as for any finished sweep
    assert.equal((await send(`${h.base}/api/sweeps/${String(queued.body.id)}/stop`, 'POST', undefined, token(h))).status, 409)
  } finally {
    await h.cleanup()
  }
})

test('the queue answer goes out with the sweeps: a slot moving sends the rows and the sweeps whole, a saved cap sends them in the same patch, and a queued sweep moves on the saved cap', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', maxConcurrentReviews: 1 } })
  try {
    await filled(h)
    const stream = await openStream(h.base, 'client=tab-1&visible=false&paused=false')
    const first = await send(`${h.base}/api/prs/113/runs`, 'POST', { repo: scenario.repo }, token(h))
    // the review took the last slot: the coalesced announcement carries the new wording
    const announced = await stream.until((patch) => patch.sweeps?.start.button === 'Queue sweep')
    assert.ok(announced.rows.length > 0)

    // with nothing queued, the saved config's own patch carries the new wording with the rows, since nothing in the launcher moved to announce it
    const stored = (await getJson<Config>(`${h.base}/api/config`)).body
    assert.equal((await saveConfigAs(h.server, { ...stored, maxConcurrentReviews: 3 })).status, 200)
    const raised = await stream.until((patch) => patch.sync !== undefined && patch.sweeps !== undefined)
    assert.equal(raised.sweeps?.start.button, 'Run sweep')
    assert.ok(raised.rows.length > 0)
    assert.equal((await saveConfigAs(h.server, { ...stored, maxConcurrentReviews: 1 })).status, 200)
    const lowered = await stream.until((patch) => patch.sync !== undefined && patch.sweeps !== undefined)
    assert.equal(lowered.sweeps?.start.button, 'Queue sweep')

    const sweep = await send(sweepsUrl(h), 'POST', undefined, token(h))
    assert.equal(sweep.body.status, 'queued')
    const queued = await stream.until((patch) => patch.sweeps?.items[0]?.status === 'queued')
    assert.equal(queued.sweeps?.items[0]?.id, sweep.body.id)

    // a saved cap lets the queued sweep go: its own patch still says queue, as the sweep is ahead of any new start, and the wording follows once the sweep has its slot
    assert.equal((await saveConfigAs(h.server, { ...stored, maxConcurrentReviews: 3 })).status, 200)
    const saved = await stream.until((patch) => patch.sync !== undefined && patch.sweeps !== undefined)
    assert.equal(saved.sweeps?.start.button, 'Queue sweep')
    await stream.until((patch) => patch.sweeps?.start.button === 'Run sweep')
    await until(() => h.launch.children.length === 2)
    await until(() => h.server.sweeps.get(Number(sweep.body.id))?.status === 'running')
    assert.notEqual(first.body.id, undefined)
  } finally {
    await h.cleanup()
  }
})

test('at a server start a sweep still queued fails as serverRestarted, as a queued review does, and memory shows it', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit', maxConcurrentReviews: 1 } })
  try {
    await filled(h)
    const run = await send(`${h.base}/api/prs/113/runs`, 'POST', { repo: scenario.repo }, token(h))
    const queued = await send(sweepsUrl(h), 'POST', undefined, token(h))
    assert.equal(queued.body.status, 'queued')
    const again = await restart(h)
    const failed = again.sweeps.get(Number(queued.body.id))
    assert.deepEqual([failed?.status, failed?.note, failed?.text], ['failed', 'serverRestarted: it was still queued, so it never started', 'Failed · server restarted'])
    assert.equal(again.cache.getSweep(Number(queued.body.id))?.status, 'failed')
    assert.equal(h.launch.children.length, 1)
    // nothing about it is left behind: the repository may sweep again, and it queues behind the review whose process is still alive
    assert.equal(again.cache.getRun(Number(run.body.id))?.status, 'running')
    assert.equal(again.launcher.queueing().review, true)
  } finally {
    await h.cleanup()
  }
})

test('the view carries the sweeps and how to start one, and the live feed sends them whole when a sweep starts, steps, and settles', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const before = (await getJson<View>(`${h.base}/api/view`)).body
    assert.deepEqual(before.sweeps.items, [])
    assert.match(before.sweeps.start.heading, /octo-example\/orbit/)
    assert.equal(before.sweeps.start.unavailable, null)
    assert.match(before.sweeps.start.posts, /@vera-quill/)
    const stream = await openStream(h.base, 'client=tab-1&visible=false&paused=false')

    const started = await send(sweepsUrl(h), 'POST', undefined, token(h))
    // the start takes a slot, so its patch and the queue announcement both go out, each with the sweeps whole
    const first = await stream.until((patch) => patch.sweeps?.items[0]?.pid != null)
    assert.deepEqual(first.sweeps?.items.map((sweep) => [sweep.id, sweep.status]), [[started.body.id, 'running']])
    assert.match(first.sweeps?.start.unavailable ?? '', /already in flight/)

    // a step moves no slot, so it is one patch with the sweeps and no rows
    await h.server.sweepLauncher.flushed()
    const child = h.launch.children[0]!
    await child.events({ at: '2026-10-26T14:06:00Z', step: 'resolveBase', state: 'done', note: null })
    await h.server.sweepLauncher.check()
    const stepped = await stream.until((patch) => patch.sweeps?.items[0]?.step === 'resolveBase')
    assert.equal(stepped.sweeps?.items[0]?.step, 'resolveBase')
    assert.deepEqual(stepped.rows, [])

    await writeSweepSummary(h)
    await child.result(sweepResult())
    const settled = h.server.sweepLauncher.settled(Number(started.body.id))
    child.exit(0)
    await settled
    const done = await stream.until((patch) => patch.sweeps?.items[0]?.status === 'done')
    assert.deepEqual([done.sweeps?.items[0]?.status, done.sweeps?.items[0]?.text, done.sweeps?.start.unavailable], ['done', 'Done · 2 swept', null])
    assert.equal(done.sweeps?.items[0]?.result?.rows.length, 2)
    // sweeps are not an Agent cell: no row of the view mentions them
    const after = (await getJson<View>(`${h.base}/api/view`)).body
    assert.equal(after.sweeps.items[0]?.id, started.body.id)
    assert.equal(JSON.stringify([...after.mine.groups, ...after.others.groups]).includes('sweep'), false)
    stream.close()
  } finally {
    await h.cleanup()
  }
})

test('a sweep with nothing to sweep settles done with zero counts, and the feed shows it so', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    const started = await send(sweepsUrl(h), 'POST', undefined, token(h))
    const child = h.launch.children[0]!
    await child.result(emptySweepResult())
    const settled = h.server.sweepLauncher.settled(Number(started.body.id))
    child.exit(0)
    await settled
    const listed = (await getJson<Record<string, any>[]>(sweepsUrl(h))).body[0]
    assert.deepEqual([listed?.status, listed?.note, listed?.text], ['done', null, 'Done · nothing to sweep'])
    assert.deepEqual([listed?.result.counts, listed?.result.rows, listed?.result.summary], [{ swept: 0, fresh: 0, reused: 0, failed: 0 }, [], null])
  } finally {
    await h.cleanup()
  }
})

// a second start over the same home, cache, and state folder: what a restart of the server is
const restart = async (h: Harness): Promise<PitServer> => {
  await h.server.close()
  h.server = await startServer(restartOptions(h))
  return h.server
}

test('sweeps survive a restart: one still running is watched again, one whose process is gone settles from its result or fails as serverRestarted', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await writeSweepSummary(h)
    const live = await send(sweepsUrl(h), 'POST', undefined, token(h))
    const liveChild = h.launch.children[0]!
    let again = await restart(h)
    // memory is rebuilt at startup: the sweep is there, running, and its process is watched
    assert.deepEqual(again.sweeps.list(scenario.repo).map((sweep) => [sweep.id, sweep.status]), [[live.body.id, 'running']])
    const view = await (await fetch(`${again.url}/api/view`)).json() as View
    assert.deepEqual(view.sweeps.items.map((sweep) => sweep.status), ['running'])
    assert.match(view.sweeps.start.unavailable ?? '', /already in flight/)
    await liveChild.result(sweepResult())
    const settled = again.sweepLauncher.settled(Number(live.body.id))
    liveChild.exit(0)
    h.time.advance(20_000)
    assert.equal((await settled).status, 'done')
    assert.equal(again.sweeps.get(Number(live.body.id))?.text, 'Done · 2 swept')

    // a second sweep is lost while the server is down: with a result on disk it settles from it
    const withResult = await fetch(`${again.url}/api/sweeps`, { method: 'POST', headers: { 'X-Pit-View-Token': again.token } }).then((response) => response.json()) as Record<string, unknown>
    const child = h.launch.children[1]!
    await child.result(emptySweepResult())
    h.launch.alive.delete(child.pid)
    again = await restart(h)
    assert.deepEqual(again.sweeps.get(Number(withResult.id))?.text, 'Done · nothing to sweep')

    // and without one it fails as serverRestarted
    const lost = await fetch(`${again.url}/api/sweeps`, { method: 'POST', headers: { 'X-Pit-View-Token': again.token } }).then((response) => response.json()) as Record<string, unknown>
    h.launch.alive.delete(h.launch.children[2]!.pid)
    again = await restart(h)
    const failed = again.sweeps.get(Number(lost.id))
    assert.deepEqual([failed?.status, failed?.note, failed?.text], ['failed', 'serverRestarted', 'Failed · server restarted'])
    // the runs table never held any of them
    assert.deepEqual(again.cache.runningRuns(), [])
  } finally {
    await h.cleanup()
  }
})

const restartOptions = (h: Harness) => ({
  home: h.home,
  port: 0,
  runner: h.runner.runner,
  clock: h.time.clock,
  timers: h.time.timers,
  timeZone: scenario.timeZone,
  configPath: h.configPath,
  cachePath: join(h.home, '.local', 'state', 'pit-view', 'cache.sqlite'),
  stateDir: join(h.home, '.local', 'state', 'pit-view'),
  publicDir: join(h.home, 'public'),
  launch: h.launch.deps,
  log: () => {},
  pageSize: scenario.pageSize,
})

test('malformed nested models settings are refused on a save and never served from a hand-edited file', async () => {
  const h = await setup()
  try {
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    for (const [models, path] of [
      [{ slots: { stack: { apiKey: 'sk-nested-value' } } }, 'models.slots.stack.apiKey'],
      [{ fallback: { 'x-api-key': 'sk-nested-value' } }, 'models.fallback.x-api-key'],
      [{ registry: [{ id: 'a', runner: 'claude', provider: 'x', model: 'm', deep: [{ client_secret: 'sk-nested-value' }] }] }, 'models.registry[0].deep[0].client_secret'],
    ] as [unknown, string][]) {
      const refused = await saveConfigAs(h.server, { ...stored, models })
      assert.equal(refused.status, 400, path)
      assert.ok(String(refused.body.error).includes(path), String(refused.body.error))
      assert.doesNotMatch(String(refused.body.error), /sk-nested-value/)
    }
    assert.doesNotMatch(await readFile(h.configPath, 'utf8'), /sk-nested-value/)
  } finally {
    await h.cleanup()
  }
  const hand = await setup({ config: { models: { slots: { stack: { apiKey: 'sk-hand-nested' }, sweep: 'opus' }, fallback: { token: 'sk-hand-nested' }, registry: [{ id: { secret: 'sk-hand-nested' } }] } } })
  try {
    const config = await getJson<Config>(`${hand.base}/api/config`)
    const view = await getJson<unknown>(`${hand.base}/api/models`)
    assert.equal(config.status, 200)
    assert.doesNotMatch(JSON.stringify([config.body, view.body]), /sk-hand-nested|apiKey|secret|token/)
    assert.equal((await saveConfigAs(hand.server, config.body)).status, 200)
    assert.doesNotMatch(await readFile(hand.configPath, 'utf8'), /sk-hand-nested|apiKey|secret|token/)
  } finally {
    await hand.cleanup()
  }
})

test('a models value that is not a plain object is refused by PUT /api/config naming models and never the value, and a hand-edited one is never served', async () => {
  const values: unknown[] = [[{ apiKey: 'sk-array-value' }], [], 'sk-array-value', 7, true, null]
  const h = await setup()
  try {
    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    for (const value of values) {
      const refused = await saveConfigAs(h.server, { ...stored, models: value })
      assert.equal(refused.status, 400, JSON.stringify(value))
      assert.match(String(refused.body.error), /models/)
      assert.doesNotMatch(String(refused.body.error), /sk-array-value|apiKey/)
    }
    assert.doesNotMatch(await readFile(h.configPath, 'utf8'), /sk-array-value|apiKey/)
  } finally {
    await h.cleanup()
  }
  for (const value of values) {
    const hand = await setup({ config: { models: value } })
    try {
      const config = await getJson<Config>(`${hand.base}/api/config`)
      const view = await getJson<unknown>(`${hand.base}/api/models`)
      assert.equal(config.status, 200, JSON.stringify(value))
      assert.equal(view.status, 200)
      assert.doesNotMatch(JSON.stringify([config.body, view.body]), /sk-array-value|apiKey/)
      assert.ok(config.body.models === undefined || JSON.stringify(config.body.models) === '{}', JSON.stringify(config.body.models))
      assert.equal((await saveConfigAs(hand.server, config.body)).status, 200)
      assert.doesNotMatch(await readFile(hand.configPath, 'utf8'), /sk-array-value|apiKey/)
    } finally {
      await hand.cleanup()
    }
  }
})

// the OpenRouter key (section 8 of DESIGN.md, The OpenRouter key): Pit View reads openrouter.json and the Hermes profile's .env and writes neither; one read-only route says whether each is set and whether they agree
const plantedKey = 'sk-or-v1-PLANTEDfakefakefakefakefakefake77aa'
const staleKey = 'sk-or-v1-PLANTEDstalestalestalestalestale55bb'
const keyRoute = (h: Harness): string => `${h.base}/api/openrouter-key`
const keyFile = (h: Harness): string => join(h.home, '.config', 'pit-view', 'openrouter.json')
const envFile = (h: Harness): string => join(h.home, '.hermes', 'profiles', 'pitview', '.env')
const keyFiles = (file: string | null, env: string | null): Record<string, string> => ({
  ...(file === null ? {} : { '.config/pit-view/openrouter.json': `${JSON.stringify({ apiKey: file })}\n` }),
  ...(env === null ? {} : { '.hermes/profiles/pitview/.env': `OTHER=1\nOPENROUTER_API_KEY=${env}\nGIT_CONFIG_COUNT=3\n` }),
})
// a harness with both files planted at 0600 and long ago, so a write shows in the bytes or the modification time
const keyed = async (file: string | null, env: string | null, config = {}): Promise<Harness> => {
  const h = await setup({ files: keyFiles(file, env), config })
  for (const path of [keyFile(h), envFile(h)]) {
    if (await stat(path).then(() => true, () => false)) {
      await chmod(path, 0o600)
      await utimes(path, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'))
    }
  }
  return h
}
type KeyAnswer = { keyFile: string, profileEnv: string, sync: string, prefixes: { keyFile: string, profileEnv: string } | null, problems: { keyFile: string | null, profileEnv: string | null } }

test('GET /api/openrouter-key says whether each file holds a key and whether they agree, and shows the 8-character hash prefixes only when they differ', async () => {
  const none = await keyed(null, null)
  try {
    assert.deepEqual((await getJson<KeyAnswer>(keyRoute(none))).body, { keyFile: 'missing', profileEnv: 'missing', sync: 'unknown', prefixes: null, problems: { keyFile: null, profileEnv: null } })
  } finally {
    await none.cleanup()
  }
  const same = await keyed(plantedKey, plantedKey)
  try {
    const view = await getJson<KeyAnswer>(keyRoute(same))
    assert.deepEqual(view.body, { keyFile: 'set', profileEnv: 'set', sync: 'in sync', prefixes: null, problems: { keyFile: null, profileEnv: null } })
  } finally {
    await same.cleanup()
  }
  const differs = await keyed(plantedKey, staleKey)
  try {
    const view = await getJson<KeyAnswer>(keyRoute(differs))
    assert.equal(view.body.sync, 'differs')
    assert.deepEqual(view.body.prefixes, { keyFile: keyPrefix(plantedKey), profileEnv: keyPrefix(staleKey) })
    assert.doesNotMatch(JSON.stringify(view), /PLANTED/)
  } finally {
    await differs.cleanup()
  }
  const half = await keyed(plantedKey, null)
  try {
    assert.deepEqual((await getJson<KeyAnswer>(keyRoute(half))).body, { keyFile: 'set', profileEnv: 'missing', sync: 'unknown', prefixes: null, problems: { keyFile: null, profileEnv: null } })
  } finally {
    await half.cleanup()
  }
})

test('a file with the wrong mode is a problem that names the file and never its contents, on either side, and the sides are then unknown', async () => {
  const h = await keyed(plantedKey, staleKey)
  try {
    await chmod(keyFile(h), 0o644)
    await chmod(envFile(h), 0o640)
    const view = await getJson<KeyAnswer>(keyRoute(h))
    assert.equal(view.body.keyFile, 'problem')
    assert.equal(view.body.profileEnv, 'problem')
    assert.equal(view.body.sync, 'unknown')
    assert.match(view.body.problems.keyFile ?? '', /openrouter\.json.*0644/)
    assert.match(view.body.problems.profileEnv ?? '', /\.hermes\/profiles\/pitview\/\.env.*0640/)
    assert.doesNotMatch(JSON.stringify(view.body), /PLANTED/)
  } finally {
    await h.cleanup()
  }
})

test('the profile whose .env is read is the one the config names', async () => {
  const h = await setup({ config: { agent: { runner: 'claude', claudeModel: 'sonnet', hermesProfile: 'review2' } }, files: { '.hermes/profiles/review2/.env': `OPENROUTER_API_KEY=${plantedKey}\n`, ...keyFiles(plantedKey, staleKey) } })
  try {
    await chmod(join(h.home, '.hermes', 'profiles', 'review2', '.env'), 0o600)
    await chmod(keyFile(h), 0o600)
    assert.equal((await getJson<KeyAnswer>(keyRoute(h))).body.sync, 'in sync')
  } finally {
    await h.cleanup()
  }
})

test('no route writes either key file: every route, including a settings save, a start of a hermes run, and a PUT, POST, or DELETE on the key route, leaves both files byte for byte and in modification time as planted, and none is made', async () => {
  const h = await keyed(plantedKey, staleKey, { cloneDir: '~/dev/orbit' })
  try {
    await filled(h)
    const before = await Promise.all([keyFile(h), envFile(h)].map(async (path) => ({ path, bytes: await readFile(path), stat: await stat(path) })))
    const config = await getJson<Config>(`${h.base}/api/config`)
    const headers = { Origin: h.server.url, ...token(h) }
    const answers = [
      await saveConfigAs(h.server, { ...config.body, refreshSeconds: 120 }),
      await send(keyRoute(h), 'PUT', { apiKey: 'sk-or-v1-PLANTEDnew' }, headers),
      await send(keyRoute(h), 'POST', { apiKey: 'sk-or-v1-PLANTEDnew' }, headers),
      await send(keyRoute(h), 'DELETE', undefined, headers),
      await send(`${h.base}/api/prs/106/runs`, 'POST', { repo: scenario.repo, runner: 'hermes', model: 'kimi-code' }, token(h)),
    ]
    for (const answer of answers.slice(1, 4)) assert.ok(answer.status >= 400 && answer.status < 500, JSON.stringify(answer))
    assert.equal(answers[0]?.status, 200)
    assert.equal(answers[4]?.status, 200)
    for (const url of ['/api/config', '/api/models', '/api/instance', '/api/openrouter-key', '/api/prs']) await getJson<unknown>(`${h.base}${url}`)
    for (const file of before) {
      assert.deepEqual(await readFile(file.path), file.bytes, file.path)
      const after = await stat(file.path)
      assert.equal(after.mtimeMs, file.stat.mtimeMs, file.path)
      assert.equal(after.mode, file.stat.mode, file.path)
    }
    assert.deepEqual(await readdir(join(h.home, '.config', 'pit-view')).then((names) => names.filter((name) => name.startsWith('openrouter'))), ['openrouter.json'])
    assert.deepEqual(await readdir(join(h.home, '.hermes', 'profiles', 'pitview')), ['.env'])
  } finally {
    await h.cleanup()
  }
})

test('neither GET /api/config, GET /api/models, GET /api/instance, the key route, nor a saved config ever holds a key, and a key smuggled into a save is dropped or refused', async () => {
  const h = await keyed(plantedKey, staleKey)
  try {
    const config = await getJson<Config>(`${h.base}/api/config`)
    for (const change of [{}, { refreshSeconds: 120 }, { agent: { runner: 'codex', claudeModel: 'opus' } }, { models: { slots: { stack: 'opus' } } }]) {
      assert.equal((await saveConfigAs(h.server, { ...config.body, ...change })).status, 200)
    }
    const smuggled = await saveConfigAs(h.server, { ...config.body, openRouterKey: plantedKey })
    assert.ok(smuggled.status === 400 || !(await readFile(h.configPath, 'utf8')).includes('PLANTED'))
    for (const url of ['/api/config', '/api/models', '/api/instance', '/api/openrouter-key']) {
      assert.doesNotMatch(JSON.stringify((await getJson<unknown>(`${h.base}${url}`)).body), /PLANTED/, url)
    }
    assert.doesNotMatch(await readFile(h.configPath, 'utf8'), /PLANTED|apiKey|OPENROUTER/)
  } finally {
    await h.cleanup()
  }
})

test('a start may name hermes with a registry id: the run is hermes, its child gets no key, and no answer or run view carries the key; no model, an unknown one, and a fix start are refused', async () => {
  const h = await keyed(plantedKey, plantedKey, { cloneDir: '~/dev/orbit' })
  try {
    await filled(h)
    const url = `${h.base}/api/prs/106/runs`
    const refused = [
      await send(url, 'POST', { repo: scenario.repo, runner: 'hermes' }, token(h)),
      await send(url, 'POST', { repo: scenario.repo, runner: 'hermes', model: 'ghost' }, token(h)),
      await send(url, 'POST', { repo: scenario.repo, runner: 'hermes', model: 'sonnet' }, token(h)),
      await send(url, 'POST', { repo: scenario.repo, runner: 'hermes', model: 7 }, token(h)),
      await send(url, 'POST', { repo: scenario.repo, runner: 'claude', model: 'kimi-code' }, token(h)),
      await send(url, 'POST', { repo: scenario.repo, runner: 'hermes', model: 'kimi-code', kind: 'fix' }, token(h)),
    ]
    assert.deepEqual(refused.map((answer) => answer.status), [400, 400, 400, 400, 400, 400])
    assert.equal(h.launch.children.length, 0)
    const started = await send(url, 'POST', { repo: scenario.repo, kind: 'default', runner: 'hermes', model: 'kimi-code' }, token(h))
    assert.equal(started.status, 200, JSON.stringify(started.body))
    assert.equal(started.body.runner, 'hermes')
    const child = h.launch.children[0]!
    assert.equal(child.request.command, 'hermes')
    assert.equal('OPENROUTER_API_KEY' in child.request.env, false)
    assert.doesNotMatch(JSON.stringify(child.request), /PLANTED/)
    assert.ok(child.request.args.includes('moonshotai/kimi-k2.7-code'))
    assert.doesNotMatch(JSON.stringify([started.body, (await getJson<unknown>(url)).body, refused.map((answer) => answer.body)]), /PLANTED/)
  } finally {
    await h.cleanup()
  }
})

test('a refreshSeconds of 900 saved through PUT /api/config is in effect at once: a reload ten minutes on keeps the schedule, the interval cycle comes at 15 minutes, and a restart reads 900 back', async () => {
  const h = await setup()
  try {
    const first = await openStream(h.base, 'client=slow-1&visible=true&paused=false')
    await first.untilCycleEnds()
    await h.server.poller.idle()
    const startedAt = h.server.cache.latestCycle(scenario.repo)?.startedAt ?? ''
    first.close()
    await until(() => h.server.clients.size() === 0)

    const { body: stored } = await getJson<Config>(`${h.base}/api/config`)
    const saved = await saveConfigAs(h.server, { ...stored, refreshSeconds: 900 })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.refreshSeconds, 900)
    assert.equal(JSON.parse(await readFile(h.configPath, 'utf8')).refreshSeconds, 900)
    assert.equal((await getJson<View>(`${h.base}/api/view`)).body.sync.refreshSeconds, 900)

    // ten minutes on is past 5 minutes but under 15, so the reload refreshes nothing on arrival
    h.time.advance(10 * 60_000)
    const calls = githubCalls(h.runner).length
    const reload = await openStream(h.base, `client=slow-2&visible=true&paused=false&lastUpdate=${encodeURIComponent(startedAt)}`)
    const arrived = await reload.patch()
    assert.deepEqual(arrived.sync?.ui, { activeClients: 1, nextCycleAt: iso(Date.parse(startedAt) + 900_000) })
    assert.equal(githubCalls(h.runner).length, calls)
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.id, 1)

    // the interval cycle comes fifteen minutes after the first start
    h.time.advance(5 * 60_000)
    await reload.until((next) => next.sync?.cycle?.id === 2 && next.sync.cycle.state !== 'running')
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.trigger, 'interval')
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.startedAt, iso(Date.parse(startedAt) + 900_000))
    await h.server.poller.idle()
    reload.close()
    await until(() => h.server.clients.size() === 0)

    const again = await restart(h)
    assert.equal((await getJson<Config>(`${again.url}/api/config`)).body.refreshSeconds, 900)
    assert.equal((await getJson<View>(`${again.url}/api/view`)).body.sync.refreshSeconds, 900)
  } finally {
    await h.cleanup()
  }
})

test('with the default of 300, the same reload ten minutes on does not keep the schedule and refreshes on arrival', async () => {
  const h = await setup()
  try {
    const first = await openStream(h.base, 'client=slow-3&visible=true&paused=false')
    await first.untilCycleEnds()
    await h.server.poller.idle()
    const startedAt = h.server.cache.latestCycle(scenario.repo)?.startedAt ?? ''
    first.close()
    await until(() => h.server.clients.size() === 0)

    h.time.advance(10 * 60_000)
    const reload = await openStream(h.base, `client=slow-4&visible=true&paused=false&lastUpdate=${encodeURIComponent(startedAt)}`)
    const patches = await reload.untilCycleEnds()
    assert.equal(patches.find((patch) => patch.sync?.cycle?.id === 2)?.sync?.cycle?.trigger, 'active')
    await h.server.poller.idle()
    reload.close()
  } finally {
    await h.cleanup()
  }
})

test('a start may name retryOf, the degraded review in tandem it retries: a value that is not a run id, or one on another kind, is 400, and a run that is not a degraded review of this PR is 409, before anything runs', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    await filled(h)
    const url = `${h.base}/api/prs/113/runs`
    for (const retryOf of ['1', 0, -2, 1.5, null]) assert.equal((await send(url, 'POST', { repo: scenario.repo, kind: 'tandem', retryOf }, token(h))).status, 400, JSON.stringify(retryOf))
    assert.equal((await send(url, 'POST', { repo: scenario.repo, kind: 'default', retryOf: 1 }, token(h))).status, 400)
    const missing = await send(url, 'POST', { repo: scenario.repo, kind: 'tandem', retryOf: 99 }, token(h))
    assert.equal(missing.status, 409)
    assert.match(String(missing.body.error), /run 99 is not a review in tandem of #113/)
    assert.equal(h.launch.children.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('a sweep request that asks for a tandem, by any field, is refused at the server, and nothing is started', async () => {
  const h = await setup({ config: { cloneDir: '~/dev/orbit' } })
  try {
    for (const body of [{ repo: scenario.repo, tandem: true }, { repo: scenario.repo, kind: 'tandem' }, { repo: scenario.repo, args: ['--tandem'] }, { repo: scenario.repo, tandem: 'codex' }]) {
      const refused = await send(sweepsUrl(h), 'POST', body, { ...token(h), Origin: h.base })
      assert.equal(refused.status, 400, JSON.stringify(body))
      assert.match(String(refused.body.error), /^unknown field /, JSON.stringify(body))
    }
    assert.equal(h.launch.children.length, 0)
  } finally {
    await h.cleanup()
  }
})
