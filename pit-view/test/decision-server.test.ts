// test/decision-server.test.ts
// the decision model through the server (section 18 of DESIGN.md): a review in tandem's plan carries the decision setting only when a model is set, as paths and never the key, and GET /api/decisions answers the settings in effect and the log. The conductor is a fake child here, so nothing is asked of any model
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Config } from '../src/config.ts'
import type { Runner } from '../src/github.ts'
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

// the claude command as a stub for the Haiku check: every argument list it is run with, answered with the given output and exit code
const claudeStub = (stdout: string, code = 0) => {
  const calls: string[][] = []
  const runner: Runner = async (args) => {
    calls.push(args)
    return { code, stdout, stderr: '' }
  }
  return { calls, runner }
}

const setup = async (config: Partial<Config> & Record<string, unknown> = {}, decisionFetch?: typeof fetch, checkRunner?: Runner) => {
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
    ...(checkRunner === undefined ? {} : { checkRunner }),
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
    await child.result(reviewResult({ verdict: 'clean', findings: [], posted: { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/106#pullrequestreview-1' } }))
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

// the end-of-run point: the Haiku check is the existing check, run beside the model in shadow and on low confidence with shadow off

const question = 'Two fixes are possible here. Should I keep the old timeout or use the new setting? I will wait for your answer.'

test('end of run, no decision model: a run is judged from its result alone, and neither the decision model nor Haiku runs', async () => {
  const api = decisionsApi({ type: 'noul', noul: 0.99 })
  const claude = claudeStub('yes: it asks a question\n')
  const h = await setup({}, api.fetchFn, claude.runner)
  try {
    assert.deepEqual(await h.finishReview(question), { status: 'done', question: null })
    assert.equal(api.sent.length, 0)
    assert.equal(claude.calls.length, 0)
    assert.deepEqual(await h.log(), [])
  } finally {
    await h.cleanup()
  }
})

test('end of run, shadow: both the decision model and Haiku answer, Haiku\'s answer is used, and disagreements against Haiku are logged', async () => {
  // decision model says asking, Haiku says finished: stays done, disagreement logged against Haiku
  const api = decisionsApi({ type: 'noul', noul: 0.97 })
  const haikuFinished = claudeStub('no: it finished its work\n')
  const h = await setup({ models: { decision: 'invented/decider' } }, api.fetchFn, haikuFinished.runner)
  try {
    assert.deepEqual(await h.finishReview(question), { status: 'done', question: null })
    assert.equal(api.sent.length, 1)
    assert.equal(haikuFinished.calls.length, 1)
    assert.equal(api.sent[0]?.headers.authorization, `Bearer ${key}`)
    assert.equal(api.sent[0]?.body.model, 'invented/decider')
    assert.match(String(api.sent[0]?.body.state), /Should I keep the old timeout/)
    assert.equal(JSON.stringify(api.sent[0]?.body).includes(key), false)
    const args = haikuFinished.calls[0] ?? []
    assert.deepEqual(args.slice(0, 7), ['-p', '--model', 'haiku', '--permission-mode', 'plan', '--output-format', 'text'])
    assert.match(args[7] ?? '', /Should I keep the old timeout/)
    const [entry] = await h.log()
    assert.deepEqual([entry?.point, entry?.mode, entry?.modelAnswer, entry?.existingAnswer, entry?.used, entry?.agreed], ['endOfRun', 'shadow', 'asking', 'finished', 'existing', false])
    assert.match(String(entry?.subject), /^octo-example\/orbit#106 review-pr run \d+$/)
  } finally {
    await h.cleanup()
  }
  // decision model says finished, Haiku says asking: Haiku's answer is used (not result.json's done), and disagreement against Haiku is logged
  const apiFinished = decisionsApi({ type: 'noul', noul: 0.05 })
  const haikuAsking = claudeStub('yes: it waits for an answer\n')
  const s = await setup({ models: { decision: 'invented/decider' } }, apiFinished.fetchFn, haikuAsking.runner)
  try {
    const run = await s.finishReview(question)
    assert.equal(run.status, 'needsInput')
    assert.match(String(run.question), /^The end-of-run check read the end of this session as a question for you/)
    assert.equal(haikuAsking.calls.length, 1)
    const [entry] = await s.log()
    assert.deepEqual([entry?.point, entry?.mode, entry?.modelAnswer, entry?.existingAnswer, entry?.used, entry?.agreed], ['endOfRun', 'shadow', 'finished', 'asking', 'existing', false])
  } finally {
    await s.cleanup()
  }
})

test('end of run, shadow off: a confident model answer skips Haiku, and an unconfident one falls through to Haiku', async () => {
  const sure = decisionsApi({ type: 'noul', noul: 0.95 })
  const unused = claudeStub('no: finished\n')
  const h = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, sure.fetchFn, unused.runner)
  try {
    const run = await h.finishReview(question)
    assert.equal(run.status, 'needsInput')
    assert.match(String(run.question), /^The decision model read the end of this session as a question for you \(confidence 0\.95\)/)
    assert.equal(unused.calls.length, 0)
    assert.equal((await h.log())[0]?.used, 'model')
  } finally {
    await h.cleanup()
  }
  const unsure = decisionsApi({ type: 'noul', noul: 0.6 })
  const haikuAsking = claudeStub('yes: waiting for the owner\n')
  const u = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, unsure.fetchFn, haikuAsking.runner)
  try {
    const run = await u.finishReview(question)
    assert.equal(run.status, 'needsInput')
    assert.match(String(run.question), /^The end-of-run check read the end of this session as a question for you/)
    assert.equal(haikuAsking.calls.length, 1)
    const [entry] = await u.log()
    assert.deepEqual([entry?.modelAnswer, entry?.existingAnswer, entry?.used, entry?.agreed], ['asking', 'asking', 'existing', true])
  } finally {
    await u.cleanup()
  }
  // a Haiku fallback that fails leaves result.json's judgement standing
  const failing = claudeStub('', 1)
  const f = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, unsure.fetchFn, failing.runner)
  try {
    assert.deepEqual(await f.finishReview(question), { status: 'done', question: null })
    assert.equal(failing.calls.length, 1)
    const [entry] = await f.log()
    assert.deepEqual([entry?.existingAnswer, entry?.used, entry?.agreed], [null, 'existing', null])
  } finally {
    await f.cleanup()
  }
})

// build sizing and an ambiguous PR link: the Haiku check is the existing check, run only when the gate needs it

const sizing = { subject: 'Invented task 12', state: 'Rename one constant in one file.' }
const sure = { type: 'choice', choice: 'small', probabilities: { small: 0.93, medium: 0.05, large: 0.02 }, confidence: 0.93 }
const unsure = { type: 'choice', choice: 'small', probabilities: { small: 0.6, medium: 0.3, large: 0.1 }, confidence: 0.6 }

test('POST /api/decisions/buildSize with no decision model is the Haiku check alone, asking the model nothing and recording nothing', async () => {
  const api = decisionsApi(sure)
  const claude = claudeStub('medium: an ordinary change\n')
  const h = await setup({}, api.fetchFn, claude.runner)
  try {
    assert.deepEqual(await h.ask('buildSize', sizing), { status: 200, body: { point: 'buildSize', answer: 'medium', used: 'existing', confidence: null } })
    assert.equal(api.sent.length, 0)
    assert.equal(claude.calls.length, 1)
    const args = claude.calls[0] ?? []
    assert.deepEqual(args.slice(0, 7), ['-p', '--model', 'haiku', '--permission-mode', 'plan', '--output-format', 'text'])
    assert.match(args[7] ?? '', /^You are answering one question/)
    assert.match(args[7] ?? '', /starts with one of these words: small, medium, large\./)
    assert.match(args[7] ?? '', /Rename one constant in one file\.$/)
    assert.deepEqual(await h.log(), [])
  } finally {
    await h.cleanup()
  }
})

test('POST /api/decisions/buildSize in shadow asks both and answers the Haiku check\'s, recording the disagreement', async () => {
  const api = decisionsApi(sure)
  const claude = claudeStub('medium: an ordinary change\n')
  const h = await setup({ models: { decision: 'invented/decider' } }, api.fetchFn, claude.runner)
  try {
    assert.deepEqual((await h.ask('buildSize', sizing)).body, { point: 'buildSize', answer: 'medium', used: 'existing', confidence: null })
    assert.equal(api.sent.length, 1)
    assert.equal(api.sent[0]?.body.state, sizing.state)
    assert.equal(claude.calls.length, 1)
    const [entry] = await h.log()
    assert.deepEqual([entry?.point, entry?.subject, entry?.mode, entry?.modelAnswer, entry?.existingAnswer, entry?.agreed], ['buildSize', 'Invented task 12', 'shadow', 'small', 'medium', false])
  } finally {
    await h.cleanup()
  }
})

test('POST /api/decisions/buildSize with shadow off asks the model first: a confident answer is used and the Haiku check never runs; an unconfident one falls through to it', async () => {
  const confident = claudeStub('medium: an ordinary change\n')
  const h = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, decisionsApi(sure).fetchFn, confident.runner)
  try {
    assert.deepEqual((await h.ask('buildSize', sizing)).body, { point: 'buildSize', answer: 'small', used: 'model', confidence: 0.93 })
    assert.equal(confident.calls.length, 0)
    assert.equal((await h.log())[0]?.used, 'model')
  } finally {
    await h.cleanup()
  }
  const fallsThrough = claudeStub('large: touches many parts\n')
  const u = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, decisionsApi(unsure).fetchFn, fallsThrough.runner)
  try {
    assert.deepEqual((await u.ask('buildSize', sizing)).body, { point: 'buildSize', answer: 'large', used: 'existing', confidence: null })
    assert.equal(fallsThrough.calls.length, 1)
    const [entry] = await u.log()
    assert.deepEqual([entry?.modelAnswer, entry?.modelConfidence, entry?.existingAnswer, entry?.used], ['small', 0.6, 'large', 'existing'])
  } finally {
    await u.cleanup()
  }
  // a Haiku check that fails answers nothing
  const failing = claudeStub('', 1)
  const f = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, decisionsApi(unsure).fetchFn, failing.runner)
  try {
    assert.deepEqual((await f.ask('buildSize', sizing)).body, { point: 'buildSize', answer: null, used: 'existing', confidence: null })
  } finally {
    await f.cleanup()
  }
})

test('POST /api/decisions/prLink asks a choice over the candidates, model first, and answers a work item id or neither', async () => {
  const body = { subject: 'octo-example/orbit#106', state: 'Invented PR title and description', candidates: [{ id: 7, title: 'Invented item seven' }, { id: 8, title: 'Invented item eight' }] }
  const api = decisionsApi({ type: 'choice', choice: 'item8', probabilities: { item7: 0.04, item8: 0.95, neither: 0.01 }, confidence: 0.95 })
  const claude = claudeStub('item7: the title names it\n')
  const h = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, api.fetchFn, claude.runner)
  try {
    assert.deepEqual((await h.ask('prLink', body)).body, { point: 'prLink', answer: '8', used: 'model', confidence: 0.95 })
    assert.deepEqual(Object.keys((api.sent[0]?.body.questions as { q: { criteria: Record<string, string> } }).q.criteria), ['item7', 'item8', 'neither'])
    assert.equal(claude.calls.length, 0)
  } finally {
    await h.cleanup()
  }
  const low = decisionsApi({ type: 'choice', choice: 'item8', probabilities: { item7: 0.4, item8: 0.5, neither: 0.1 }, confidence: 0.5 })
  const u = await setup({ models: { decision: 'invented/decider' }, decision: { shadow: false } }, low.fetchFn, claude.runner)
  try {
    assert.deepEqual((await u.ask('prLink', body)).body, { point: 'prLink', answer: '7', used: 'existing', confidence: null })
    assert.equal(claude.calls.length, 1)
  } finally {
    await u.cleanup()
  }
})

test('POST /api/decisions/{point} refuses a point it does not ask, a bad body, and a request without the page token or a write token, running neither check', async () => {
  const api = decisionsApi(sure)
  const claude = claudeStub('medium: x\n')
  const h = await setup({ models: { decision: 'invented/decider' } }, api.fetchFn, claude.runner)
  try {
    assert.deepEqual(await h.ask('stallCheck', sizing), { status: 404, body: { error: 'only buildSize and prLink are asked through this route' } })
    const refusals: [string, unknown, string][] = [
      ['buildSize', [], 'the body must be a JSON object with subject and state'],
      ['buildSize', { ...sizing, existing: 'medium' }, 'existing is not a field of a buildSize question'],
      ['buildSize', { ...sizing, subject: 'two\nlines' }, 'subject must be one line of text, at most 200 characters'],
      ['buildSize', { ...sizing, state: '' }, 'state must be text, not empty, at most 100000 characters'],
      ['prLink', sizing, 'candidates must be a list of 1 to 20 work items, each { "id", "title" }'],
      ['prLink', { ...sizing, candidates: [{ id: 0, title: 'x' }] }, 'each candidate must be { "id": a positive whole number, "title": text of at most 300 characters }'],
      ['prLink', { ...sizing, candidates: [{ id: 7, title: 'x', extra: key }] }, 'each candidate must be { "id": a positive whole number, "title": text of at most 300 characters }'],
      ['prLink', { ...sizing, candidates: [{ id: 3, title: 'x' }, { id: 3, title: 'y' }] }, 'a candidate id appears twice'],
      ['buildSize', { ...sizing, subject: `leaked ${key}` }, 'the request holds the OpenRouter key, so nothing was asked'],
      ['buildSize', { ...sizing, state: `leaked ${key}` }, 'the request holds the OpenRouter key, so nothing was asked'],
      ['prLink', { ...sizing, candidates: [{ id: 7, title: `leaked ${key}` }] }, 'the request holds the OpenRouter key, so nothing was asked'],
    ]
    for (const [point, body, error] of refusals) assert.deepEqual(await h.ask(point, body), { status: 400, body: { error } }, error)
    assert.equal((await h.ask('buildSize', sizing, { Origin: h.server.url })).status, 403)
    assert.equal(api.sent.length, 0)
    assert.equal(claude.calls.length, 0)
    assert.deepEqual(await h.log(), [])
  } finally {
    await h.cleanup()
  }
})
