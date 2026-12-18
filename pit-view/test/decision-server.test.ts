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
import { conductorCall, fakeLaunch, fakeTime, fixtureRunner, reviewResult, tempDir } from './helpers.ts'
import type { FakeChild } from './helpers.ts'

// an invented key, never a real one
const key = 'sk-or-v1-invented1111111111111111111111111111111111111111111111'

// the Decisions API as a stub: every request it is sent, answered with the given answer to question q
type Sent = { url: string, headers: Record<string, string>, body: Record<string, unknown> }
const decisionsApi = (answer: Record<string, unknown>) => {
  const sent: Sent[] = []
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> })
    return new Response(JSON.stringify({ answers: { q: answer } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { sent, fetchFn }
}

const setup = async (config: Partial<Config> & Record<string, unknown> = {}, decisionFetch?: typeof fetch) => {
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
    ...(decisionFetch === undefined ? {} : { decisionFetch }),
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
  // a single review of #106 that writes the given last output and a done result with its report, then exits; answers the run as it settled
  const finishReview = async (lastOutput: string): Promise<{ status: string, question: string | null }> => {
    await mkdir(join(home, 'agents', 'output'), { recursive: true })
    await writeFile(join(home, 'agents', 'output', 'PR-106.md'), 'Reviewed commit: `x` @ `f00dfac`\n')
    const response = await fetch(`${server.url}/api/prs/106/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: server.url, 'X-Pit-View-Token': server.token },
      body: JSON.stringify({ repo: scenario.repo }),
    })
    assert.equal(response.status, 200)
    const id = Number(((await response.json()) as { id: number }).id)
    const child = launch.children.at(-1) as FakeChild
    await child.stream({ type: 'assistant', message: { content: [{ type: 'text', text: lastOutput }] } })
    await child.result(reviewResult({ verdict: 'clean', findings: [] }))
    const settled = server.launcher.settled(id)
    child.exit(0)
    const run = await settled
    return { status: String(run?.status), question: (run as { result?: { question?: string | null } } | null)?.result?.question ?? null }
  }
  const ask = async (point: string, body: unknown, headers: Record<string, string> = { Origin: server.url, 'X-Pit-View-Token': server.token }): Promise<{ status: number, body: Record<string, unknown> }> => {
    const response = await fetch(`${server.url}/api/decisions/${point}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() as Record<string, unknown> }
  }
  const log = async (): Promise<Record<string, unknown>[]> => ((await (await fetch(`${server.url}/api/decisions`)).json()) as { decisions: Record<string, unknown>[] }).decisions
  return { server, home, stateDir, configPath, startTandem, finishReview, ask, log, cleanup: async () => {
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

// the end-of-run point: the launcher's judge is the existing check

const question = 'Two fixes are possible here. Should I keep the old timeout or use the new setting? I will wait for your answer.'

test('end of run, no decision model: a run is judged from its result alone, and nothing is asked or recorded', async () => {
  const api = decisionsApi({ type: 'noul', noul: 0.99 })
  const h = await setup({}, api.fetchFn)
  try {
    assert.deepEqual(await h.finishReview(question), { status: 'done', question: null })
    assert.equal(api.sent.length, 0)
    assert.deepEqual(await h.log(), [])
  } finally {
    await h.cleanup()
  }
})

test('end of run, shadow: the run settles on its result, and the decision model\'s reading of its last output is recorded beside it', async () => {
  const api = decisionsApi({ type: 'noul', noul: 0.97 })
  const h = await setup({ models: { decision: 'invented/decider' } }, api.fetchFn)
  try {
    assert.deepEqual(await h.finishReview(question), { status: 'done', question: null })
    assert.equal(api.sent.length, 1)
    assert.equal(api.sent[0]?.headers.authorization, `Bearer ${key}`)
    assert.equal(api.sent[0]?.body.model, 'invented/decider')
    assert.match(String(api.sent[0]?.body.state), /Should I keep the old timeout/)
    assert.equal(JSON.stringify(api.sent[0]?.body).includes(key), false)
    const [entry] = await h.log()
    assert.deepEqual([entry?.point, entry?.mode, entry?.modelAnswer, entry?.existingAnswer, entry?.used, entry?.agreed], ['endOfRun', 'shadow', 'asking', 'finished', 'existing', false])
    assert.match(String(entry?.subject), /^octo-example\/orbit#106 review-pr run \d+$/)
  } finally {
    await h.cleanup()
  }
})

test('end of run, shadow off: a confident reading of a question makes a done run wait for an answer, and an unconfident one leaves it done', async () => {
  const sure = decisionsApi({ type: 'noul', noul: 0.95 })
  const h = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, sure.fetchFn)
  try {
    const run = await h.finishReview(question)
    assert.equal(run.status, 'needsInput')
    assert.match(String(run.question), /^The decision model read the end of this session as a question for you \(confidence 0\.95\)/)
    assert.equal((await h.log())[0]?.used, 'model')
  } finally {
    await h.cleanup()
  }
  const unsure = decisionsApi({ type: 'noul', noul: 0.6 })
  const u = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, unsure.fetchFn)
  try {
    assert.deepEqual(await u.finishReview(question), { status: 'done', question: null })
    assert.equal((await u.log())[0]?.used, 'existing')
  } finally {
    await u.cleanup()
  }
})

// build sizing and an ambiguous PR link: the caller's answer is the existing check

const sizing = { subject: 'Invented task 12', state: 'Rename one constant in one file.', existing: 'medium' }

test('POST /api/decisions/buildSize with no decision model answers the caller\'s own answer, asking and recording nothing', async () => {
  const api = decisionsApi({ type: 'choice', choice: 'small', confidence: 0.99 })
  const h = await setup({}, api.fetchFn)
  try {
    assert.deepEqual(await h.ask('buildSize', sizing), { status: 200, body: { point: 'buildSize', answer: 'medium', used: 'existing', confidence: null } })
    assert.equal(api.sent.length, 0)
    assert.deepEqual(await h.log(), [])
  } finally {
    await h.cleanup()
  }
})

test('POST /api/decisions/buildSize in shadow answers the caller\'s answer and records the disagreement; with shadow off a confident answer is the model\'s', async () => {
  const api = decisionsApi({ type: 'choice', choice: 'small', probabilities: { small: 0.93, medium: 0.05, large: 0.02 }, confidence: 0.93 })
  const h = await setup({ models: { decision: 'invented/decider' } }, api.fetchFn)
  try {
    assert.deepEqual((await h.ask('buildSize', sizing)).body, { point: 'buildSize', answer: 'medium', used: 'existing', confidence: null })
    const [entry] = await h.log()
    assert.deepEqual([entry?.point, entry?.subject, entry?.modelAnswer, entry?.existingAnswer, entry?.agreed], ['buildSize', 'Invented task 12', 'small', 'medium', false])
    assert.equal(api.sent[0]?.body.state, sizing.state)
  } finally {
    await h.cleanup()
  }
  const live = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, api.fetchFn)
  try {
    assert.deepEqual((await live.ask('buildSize', { ...sizing, existing: null })).body, { point: 'buildSize', answer: 'small', used: 'model', confidence: 0.93 })
  } finally {
    await live.cleanup()
  }
})

test('POST /api/decisions/prLink asks a choice over the candidates and answers a work item id or neither', async () => {
  const api = decisionsApi({ type: 'choice', choice: 'item8', probabilities: { item7: 0.04, item8: 0.95, neither: 0.01 }, confidence: 0.95 })
  const h = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, api.fetchFn)
  try {
    const body = { subject: 'octo-example/orbit#106', state: 'Invented PR title and description', existing: null, candidates: [{ id: 7, title: 'Invented item seven' }, { id: 8, title: 'Invented item eight' }] }
    assert.deepEqual((await h.ask('prLink', body)).body, { point: 'prLink', answer: '8', used: 'model', confidence: 0.95 })
    assert.deepEqual(Object.keys((api.sent[0]?.body.questions as { q: { criteria: Record<string, string> } }).q.criteria), ['item7', 'item8', 'neither'])
  } finally {
    await h.cleanup()
  }
})

test('POST /api/decisions/{point} refuses a point it does not ask, a bad body, and a request without the page token or a write token', async () => {
  const h = await setup({ models: { decision: 'invented/decider' } })
  try {
    assert.deepEqual(await h.ask('stallCheck', sizing), { status: 404, body: { error: 'only buildSize and prLink are asked through this route' } })
    const refusals: [string, unknown, string][] = [
      ['buildSize', [], 'the body must be a JSON object with subject, state, and existing'],
      ['buildSize', { ...sizing, extra: 1 }, 'extra is not a field of a buildSize question'],
      ['buildSize', { ...sizing, subject: 'two\nlines' }, 'subject must be one line of text, at most 200 characters'],
      ['buildSize', { ...sizing, state: '' }, 'state must be text, not empty, at most 100000 characters'],
      ['buildSize', { ...sizing, existing: 'huge' }, 'existing must be null or one of small, medium, large'],
      ['prLink', { ...sizing, existing: null }, 'candidates must be a list of 1 to 20 work items, each { "id", "title" }'],
      ['prLink', { ...sizing, existing: null, candidates: [{ id: 0, title: 'x' }] }, 'each candidate must be { "id": a positive whole number, "title": text of at most 300 characters }'],
      ['prLink', { ...sizing, existing: null, candidates: [{ id: 3, title: 'x' }, { id: 3, title: 'y' }] }, 'a candidate id appears twice'],
      ['prLink', { ...sizing, existing: '4', candidates: [{ id: 3, title: 'x' }] }, 'existing must be null or one of 3, neither'],
    ]
    for (const [point, body, error] of refusals) assert.deepEqual(await h.ask(point, body), { status: 400, body: { error } }, error)
    assert.equal((await h.ask('buildSize', sizing, { Origin: h.server.url })).status, 403)
    assert.deepEqual(await h.log(), [])
  } finally {
    await h.cleanup()
  }
})
