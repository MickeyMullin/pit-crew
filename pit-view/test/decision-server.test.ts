// test/decision-server.test.ts
// the decision model through the server (section 18 of DESIGN.md): a review in tandem's plan carries the decision setting only when a model is set, as paths and never the key, and GET /api/decisions answers the settings in effect and the log. The conductor is a fake child here, so nothing is asked of any model
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Config } from '../src/config.ts'
import { recordInStore } from '../src/decisionlog.ts'
import { startServer } from '../src/server.ts'
import { scenario } from './fixtures/scenario.ts'
import { conductorCall, fakeLaunch, fakeTime, fixtureRunner, tempDir } from './helpers.ts'
import type { FakeChild } from './helpers.ts'

// an invented key, never a real one
const key = 'sk-or-v1-invented1111111111111111111111111111111111111111111111'

const setup = async (config: Partial<Config> & Record<string, unknown> = {}) => {
  const { dir: home, cleanup: removeHome } = await tempDir()
  const configPath = join(home, '.config', 'pit-view', 'config.json')
  await mkdir(dirname(configPath), { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', maxConcurrentReviews: 50, ...config }), 'utf8')
  await writeFile(join(dirname(configPath), 'openrouter.json'), JSON.stringify({ apiKey: key }), { mode: 0o600 })
  const stateDir = join(home, '.local', 'state', 'pit-view')
  const time = fakeTime()
  const launch = fakeLaunch()
  const server = await startServer({
    home,
    port: 0,
    runner: fixtureRunner().runner,
    clock: time.clock,
    timers: time.timers,
    timeZone: scenario.timeZone,
    configPath,
    cachePath: join(stateDir, 'cache.sqlite'),
    stateDir,
    publicDir: join(home, 'public'),
    launch: launch.deps,
    log: () => {},
    pageSize: scenario.pageSize,
  })
  const refreshed = await fetch(`${server.url}/api/refresh`, { method: 'POST', headers: { Origin: server.url } })
  assert.equal(refreshed.status, 200)
  await server.poller.idle()
  const startTandem = async (): Promise<{ status: number, plan: string, call: ReturnType<typeof conductorCall> }> => {
    const response = await fetch(`${server.url}/api/prs/113/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: server.url, 'X-Pit-View-Token': server.token },
      body: JSON.stringify({ repo: scenario.repo, kind: 'tandem', runner: 'claude' }),
    })
    const call = conductorCall((launch.children.at(-1) as FakeChild).request)
    return { status: response.status, plan: call === null ? '' : await readFile(join(call.runDir, 'plan.json'), 'utf8'), call }
  }
  return { server, home, stateDir, configPath, startTandem, cleanup: async () => {
    await server.close()
    await removeHome()
  } }
}

test('with no decision model set, a review in tandem\'s plan carries no decision setting', async () => {
  const h = await setup()
  try {
    const started = await h.startTandem()
    assert.equal(started.status, 200)
    assert.ok(started.call !== null)
    assert.equal(Object.hasOwn(started.call.plan, 'decision'), false)
    assert.equal(started.plan.includes('decision'), false)
  } finally {
    await h.cleanup()
  }
})

test('with a decision model set, a review in tandem\'s plan names it, its settings, and where the key and the work store are, and never holds the key', async () => {
  const h = await setup({ models: { decision: 'invented/decider' }, decision: { confidence: 0.9 } })
  try {
    const started = await h.startTandem()
    assert.equal(started.status, 200)
    assert.deepEqual(started.call?.plan.decision, { model: 'invented/decider', confidence: 0.9, shadow: true, keyFile: join(dirname(h.configPath), 'openrouter.json'), stateDir: h.stateDir })
    assert.equal(started.plan.includes(key), false)
  } finally {
    await h.cleanup()
  }
})

test('GET /api/decisions answers the settings in effect and the log the conductor wrote, newest first', async () => {
  const h = await setup({ models: { decision: 'invented/decider' } })
  try {
    const empty = await fetch(`${h.server.url}/api/decisions`)
    assert.equal(empty.status, 200)
    assert.deepEqual(await empty.json(), { settings: { model: 'invented/decider', confidence: 0.85, shadow: true }, decisions: [] })
    // the conductor process writes through a connection of its own while the server holds the store open
    recordInStore(h.stateDir)({ at: '2026-12-01T10:00:00.000Z', point: 'stallCheck', subject: 'octo-example/orbit#113 Reviewer 2', model: 'invented/decider', mode: 'shadow', modelAnswer: 'stuck', modelConfidence: 0.9, modelError: null, existingAnswer: 'working', used: 'existing', answer: 'working', agreed: false })
    const one = await (await fetch(`${h.server.url}/api/decisions?disagreed=true`)).json() as { decisions: { subject: string, agreed: boolean }[] }
    assert.deepEqual(one.decisions.map((entry) => [entry.subject, entry.agreed]), [['octo-example/orbit#113 Reviewer 2', false]])
  } finally {
    await h.cleanup()
  }
})
