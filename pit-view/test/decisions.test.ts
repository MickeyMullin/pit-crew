// test/decisions.test.ts
// the decision model (section 18 of DESIGN.md): the Decisions API client, the gate every decision point goes through, the settings, the log in work.sqlite, and the page carrying both settings through a save. No request leaves the machine: every fetch here is a stub
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { deciderOf } from '../src/conductmain.ts'
import { defaultConfig, validateConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { decisionHandlers, decisionPlanOf, decisionSettingsOf, listDecisions, recordDecision, recordInStore } from '../src/decisionlog.ts'
import { buildSizeQuestion, decisionClient, decisionsEndpoint, endOfRunQuestion, makeDecider, prLinkQuestion, readAnswer, stallQuestion } from '../src/decisions.ts'
import type { Ask, AskResult, DecideInput, DecisionRecord, DecisionSettings } from '../src/decisions.ts'
import { checkLabel, checkPrompt, haikuCheck } from '../src/decisioncheck.ts'
import { asksEndOfRun, decideEndOfRun } from '../src/endofrun.ts'
import type { Judgement, RunResultJson } from '../src/launcher.ts'
import { modelsSaveProblem, projectModels } from '../src/models.ts'
import { openWorkStore } from '../src/workstore.ts'
import { toModelsForm } from '../public/models-form.ts'
import { atPaneDefaults, resetPane, toConfig, toForm } from '../public/settings-form.ts'
import { tempDir } from './helpers.ts'

// an invented key, never a real one
const key = 'sk-or-v1-invented0000000000000000000000000000000000000000000000'
const at = Date.parse('2026-12-01T10:00:00Z')
const clock = { now: () => at }

type Sent = { url: string, init: RequestInit }
const stubFetch = (status: number, body: unknown, sent: Sent[] = []): typeof fetch => (async (url: string | URL | Request, init?: RequestInit) => {
  sent.push({ url: String(url), init: init ?? {} })
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}) as typeof fetch

// the client

test('the client posts one typed question to the Decisions endpoint, the key only in its Authorization header', async () => {
  const sent: Sent[] = []
  const ask = decisionClient({ fetch: stubFetch(200, { answers: { q: { type: 'choice', choice: 'stuck', probabilities: { working: 0.05, stuck: 0.93, asking: 0.02 }, confidence: 0.93 } } }, sent), readKey: async () => key })
  assert.deepEqual(await ask('invented/decider', 'the tail of a run', stallQuestion), { ok: true, answer: 'stuck', confidence: 0.93 })
  assert.equal(sent.length, 1)
  assert.equal(sent[0]?.url, decisionsEndpoint)
  assert.equal(sent[0]?.init.method, 'POST')
  const headers = sent[0]?.init.headers as Record<string, string>
  assert.equal(headers.authorization, `Bearer ${key}`)
  assert.equal(headers['content-type'], 'application/json')
  const body = String(sent[0]?.init.body)
  assert.deepEqual(JSON.parse(body), { model: 'invented/decider', state: 'the tail of a run', questions: { q: stallQuestion.question } })
  assert.equal(body.includes(key), false)
})

test('a state that holds the key is never sent, and neither is any request without a key', async () => {
  const sent: Sent[] = []
  const fetchFn = stubFetch(200, {}, sent)
  const held = await decisionClient({ fetch: fetchFn, readKey: async () => key })('invented/decider', `output that printed ${key} somewhere`, stallQuestion)
  assert.deepEqual(held, { ok: false, error: 'the state holds the OpenRouter key, so it was not sent' })
  for (const readKey of [async () => null, async () => '  ', async () => {
    throw new Error('unreadable')
  }]) {
    const missing = await decisionClient({ fetch: fetchFn, readKey })('invented/decider', 'state', stallQuestion)
    assert.deepEqual(missing, { ok: false, error: "Pit View's OpenRouter key is not set" })
  }
  assert.equal(sent.length, 0)
})

test('a refused request, an unreachable endpoint, and an answer with no JSON are errors that never name the key', async () => {
  const refused = await decisionClient({ fetch: stubFetch(402, { error: { code: 402, message: `insufficient credits for ${key}` } }), readKey: async () => key })('invented/decider', 'state', stallQuestion)
  assert.deepEqual(refused, { ok: false, error: 'the Decisions API answered 402: insufficient credits for [key]' })
  const unreachable = await decisionClient({ fetch: (async () => {
    throw new Error(`connect refused, key ${key}`)
  }) as typeof fetch, readKey: async () => key })('invented/decider', 'state', stallQuestion)
  assert.deepEqual(unreachable, { ok: false, error: 'cannot reach the Decisions API: connect refused, key [key]' })
  const garbled = await decisionClient({ fetch: stubFetch(200, 'not json'), readKey: async () => key })('invented/decider', 'state', stallQuestion)
  assert.deepEqual(garbled, { ok: false, error: 'the Decisions API answered 200 with no JSON' })
})

test('answers are read into labels and confidences: a noul with no confidence of its own takes the side it falls on', () => {
  // the shape the endpoint answered with on 2026-12-17: a noul with no confidence field
  assert.deepEqual(readAnswer(endOfRunQuestion, { type: 'noul', noul: 0.99 }), { ok: true, answer: 'asking', confidence: 0.99 })
  assert.deepEqual(readAnswer(endOfRunQuestion, { type: 'noul', noul: 0.1 }), { ok: true, answer: 'finished', confidence: 0.9 })
  assert.deepEqual(readAnswer(endOfRunQuestion, { type: 'noul', noul: 0.0412, confidence: 0.9588 }), { ok: true, answer: 'finished', confidence: 0.9588 })
  assert.deepEqual(readAnswer(buildSizeQuestion, { type: 'choice', choice: 'large', probabilities: { small: 0.1, medium: 0.2, large: 0.7 } }), { ok: true, answer: 'large', confidence: 0.7 })
  const scale = { question: { type: 'score' as const, instructions: 'How worn?', criteria: ['new', 'worn', 'broken'] }, labels: { 0: 'new', 1: 'worn', 2: 'broken' } }
  assert.deepEqual(readAnswer(scale, { type: 'score', score: 1.84, probabilities: { 0: 0.01, 1: 0.14, 2: 0.85 } }), { ok: true, answer: 'broken', confidence: 0.85 })
  const link = prLinkQuestion([{ id: 7, title: 'Invented item seven' }, { id: 8, title: 'Invented item eight' }])
  assert.deepEqual(Object.keys(link.question.criteria), ['item7', 'item8', 'neither'])
  assert.deepEqual(readAnswer(link, { type: 'choice', choice: 'item8', probabilities: { item7: 0.1, item8: 0.9, neither: 0 }, confidence: 0.9 }), { ok: true, answer: '8', confidence: 0.9 })
  assert.deepEqual(readAnswer(stallQuestion, { type: 'refusal' }), { ok: false, error: 'the model refused the question' })
  assert.deepEqual(readAnswer(stallQuestion, { type: 'noul', noul: 1 }), { ok: false, error: 'the answer is of type noul, not choice' })
  assert.deepEqual(readAnswer(stallQuestion, { type: 'choice', choice: 'sleeping', confidence: 1 }), { ok: false, error: 'the answer is not one of the choices' })
  assert.deepEqual(readAnswer(stallQuestion, { type: 'choice', choice: '__proto__', confidence: 1 }), { ok: false, error: 'the answer is not one of the choices' })
  assert.deepEqual(readAnswer(stallQuestion, { type: 'choice', choice: 'stuck' }), { ok: false, error: 'the answer carries no confidence' })
  assert.deepEqual(readAnswer(stallQuestion, undefined), { ok: false, error: 'the answer is missing' })
})

// the gate

type World = { asks: number, existing: number, records: DecisionRecord[], lines: string[] }
const gate = (settings: Partial<DecisionSettings>, answer: AskResult | Error, existingAnswer = 'working', record?: () => void) => {
  const w: World = { asks: 0, existing: 0, records: [], lines: [] }
  const ask: Ask = async () => {
    w.asks += 1
    if (answer instanceof Error) throw answer
    return answer
  }
  const decide = makeDecider({ settings: { model: 'invented/decider', confidence: 0.85, shadow: true, ...settings }, ask, record: record ?? ((entry) => {
    w.records.push(entry)
  }), clock, log: (line) => w.lines.push(line) })
  const input: DecideInput<string> = {
    point: 'stallCheck',
    subject: 'octo-example/orbit#7 Reviewer 1',
    state: 'tail',
    asked: stallQuestion,
    existing: async () => {
      w.existing += 1
      return `${existingAnswer}: from the existing check`
    },
    labelOf: (line) => line.split(':')[0] ?? null,
    fromModel: (label, confidence) => `${label}: model at ${confidence}`,
  }
  return { w, run: () => decide(input) }
}

test('with no decision model set, the gate is the existing check alone: nothing is asked, recorded, or logged', async () => {
  for (const shadow of [true, false]) {
    const { w, run } = gate({ model: null, shadow }, { ok: true, answer: 'stuck', confidence: 1 })
    assert.equal(await run(), 'working: from the existing check')
    assert.deepEqual(w, { asks: 0, existing: 1, records: [], lines: [] })
  }
})

test('with shadow off, an answer at or above the confidence is used and the existing check is not run', async () => {
  for (const confidence of [0.85, 0.99]) {
    const { w, run } = gate({ shadow: false }, { ok: true, answer: 'stuck', confidence })
    assert.equal(await run(), `stuck: model at ${confidence}`)
    assert.equal(w.existing, 0)
    assert.deepEqual(w.records, [{ at: '2026-12-01T10:00:00.000Z', point: 'stallCheck', subject: 'octo-example/orbit#7 Reviewer 1', model: 'invented/decider', mode: 'live', modelAnswer: 'stuck', modelConfidence: confidence, modelError: null, existingAnswer: null, used: 'model', answer: 'stuck', agreed: null }])
    assert.deepEqual(w.lines, [])
  }
})

test('with shadow off, an answer below the confidence, an error, and a failed request each fall through to the existing check', async () => {
  const cases: [AskResult | Error, string | null, string | null][] = [
    [{ ok: true, answer: 'stuck', confidence: 0.849 }, 'stuck', null],
    [{ ok: false, error: 'the Decisions API answered 429: rate limited' }, null, 'the Decisions API answered 429: rate limited'],
    [new Error('boom'), null, 'the request failed: boom'],
  ]
  for (const [answer, modelAnswer, modelError] of cases) {
    const { w, run } = gate({ shadow: false, confidence: 0.85 }, answer)
    assert.equal(await run(), 'working: from the existing check')
    assert.equal(w.existing, 1)
    assert.equal(w.records.length, 1)
    assert.equal(w.records[0]?.used, 'existing')
    assert.equal(w.records[0]?.answer, 'working')
    assert.equal(w.records[0]?.modelAnswer, modelAnswer)
    assert.equal(w.records[0]?.modelError, modelError)
    assert.equal(w.records[0]?.agreed, modelAnswer === null ? null : false)
  }
})

test('in shadow mode the existing answer is always used, however confident the model; each disagreement is recorded and logged, an agreement only recorded', async () => {
  const disagree = gate({ shadow: true }, { ok: true, answer: 'stuck', confidence: 1 })
  assert.equal(await disagree.run(), 'working: from the existing check')
  assert.equal(disagree.w.asks, 1)
  assert.equal(disagree.w.existing, 1)
  assert.deepEqual(disagree.w.records.map((entry) => [entry.mode, entry.modelAnswer, entry.existingAnswer, entry.used, entry.answer, entry.agreed]), [['shadow', 'stuck', 'working', 'existing', 'working', false]])
  assert.deepEqual(disagree.w.lines, ['decision: stall check of octo-example/orbit#7 Reviewer 1: the decision model said stuck (1.00), the existing check said working; the existing answer stands'])
  const agree = gate({ shadow: true }, { ok: true, answer: 'working', confidence: 0.5 })
  assert.equal(await agree.run(), 'working: from the existing check')
  assert.equal(agree.w.records[0]?.agreed, true)
  assert.deepEqual(agree.w.lines, [])
  const failed = gate({ shadow: true }, new Error('boom'))
  assert.equal(await failed.run(), 'working: from the existing check')
  assert.equal(failed.w.records[0]?.agreed, null)
  assert.equal(failed.w.records[0]?.modelError, 'the request failed: boom')
})

test('a record that cannot be stored changes no answer and is logged', async () => {
  const { w, run } = gate({ shadow: false }, { ok: true, answer: 'asking', confidence: 0.9 }, 'working', () => {
    throw new Error('database is locked')
  })
  assert.equal(await run(), 'asking: model at 0.9')
  assert.deepEqual(w.lines, ['decision: cannot record it: database is locked'])
})

// the settings

const configWith = (patch: Record<string, unknown>): Config => validateConfig({ ...defaultConfig(), ...patch })

test('models.decision names the model and decision holds its confidence and shadow switch, each with its default', () => {
  assert.deepEqual(decisionSettingsOf(defaultConfig()), { model: null, confidence: 0.85, shadow: true })
  assert.deepEqual(decisionSettingsOf(configWith({ models: { decision: '' } })), { model: null, confidence: 0.85, shadow: true })
  assert.deepEqual(decisionSettingsOf(configWith({ models: { decision: 'invented/decider' } })), { model: 'invented/decider', confidence: 0.85, shadow: true })
  assert.deepEqual(decisionSettingsOf(configWith({ models: { decision: 'invented/decider' }, decision: { confidence: 0.7, shadow: false } })), { model: 'invented/decider', confidence: 0.7, shadow: false })
  assert.deepEqual(projectModels({ decision: 'invented/decider', other: 1 }), { decision: 'invented/decider' })
  assert.equal(modelsSaveProblem({ decision: 'invented/decider' }), null)
  assert.equal(modelsSaveProblem({ decision: '' }), null)
  assert.equal(modelsSaveProblem({ decision: 4 }), 'models.decision must be an OpenRouter Decisions model slug such as vendor/model-name, or empty for none')
  assert.equal(modelsSaveProblem({ decision: '-x' }), 'models.decision: model must not start with a dash')
  assert.throws(() => configWith({ decision: { confidence: 0 } }), /config.decision.confidence must be a number above 0 and at most 1/)
  assert.throws(() => configWith({ decision: { confidence: 1.5 } }), /config.decision.confidence must be a number above 0 and at most 1/)
  assert.throws(() => configWith({ decision: { shadow: 'yes' } }), /config.decision.shadow must be true or false/)
  assert.throws(() => configWith({ decision: { apiKey: 'x' } }), /config.decision.apiKey is not a known setting/)
  assert.throws(() => configWith({ decision: true }), /config.decision must be an object/)
})

test('a run is planned with the decision model only when one is set, as paths and never the key', () => {
  assert.equal(decisionPlanOf(defaultConfig(), '/invented/openrouter.json', '/invented/state'), null)
  const config = configWith({ models: { decision: 'invented/decider' }, decision: { shadow: false } })
  assert.equal(decisionPlanOf(config, undefined, '/invented/state'), null)
  assert.deepEqual(decisionPlanOf(config, '/invented/openrouter.json', '/invented/state'), { model: 'invented/decider', confidence: 0.85, shadow: false, keyFile: '/invented/openrouter.json', stateDir: '/invented/state' })
})

test('the Settings page carries models.decision and decision through a save and a reset of the models pane, though it shows no control for either', () => {
  const base = configWith({ models: { decision: 'invented/decider' }, decision: { confidence: 0.9, shadow: false } })
  let next = 0
  const makeId = (): string => `row-${next++}`
  const form = toForm(base, makeId)
  const saved = toConfig(form, base)
  assert.deepEqual(saved.models, { decision: 'invented/decider' })
  assert.deepEqual(saved.decision, { confidence: 0.9, shadow: false })
  assert.equal(atPaneDefaults(form, 'models'), true)
  const reset = toConfig(resetPane(form, 'models', makeId), base)
  assert.deepEqual(reset.models, { decision: 'invented/decider' })
  assert.equal(toModelsForm({ decision: 'invented/decider' }, makeId).original.decision, 'invented/decider')
  const plain = defaultConfig()
  const untouched = toConfig(toForm(plain, makeId), plain)
  assert.equal(untouched.models, undefined)
  assert.equal(untouched.decision, undefined)
})

// the log

const entry = (patch: Partial<DecisionRecord>): DecisionRecord => ({ at: '2026-12-01T10:00:00.000Z', point: 'stallCheck', subject: 'octo-example/orbit#7 Reviewer 1', model: 'invented/decider', mode: 'shadow', modelAnswer: 'stuck', modelConfidence: 0.91, modelError: null, existingAnswer: 'working', used: 'existing', answer: 'working', agreed: false, ...patch })

test('the log keeps every record in work.sqlite and lists them newest first, by point and by disagreement', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    recordInStore(dir)(entry({}))
    recordInStore(dir)(entry({ point: 'endOfRun', modelAnswer: 'finished', existingAnswer: 'finished', answer: 'finished', agreed: true }))
    recordInStore(dir)(entry({ mode: 'live', used: 'model', existingAnswer: null, answer: 'stuck', agreed: null }))
    const store = openWorkStore({ stateDir: dir })
    try {
      const all = listDecisions(store.db, { limit: 10 })
      assert.deepEqual(all.map((one) => [one.point, one.mode, one.agreed]), [['stallCheck', 'live', null], ['endOfRun', 'shadow', true], ['stallCheck', 'shadow', false]])
      assert.deepEqual(all[2], entry({}))
      assert.deepEqual(listDecisions(store.db, { limit: 10, disagreed: true }), [entry({})])
      assert.equal(listDecisions(store.db, { limit: 10, point: 'endOfRun' }).length, 1)
      assert.equal(listDecisions(store.db, { limit: 1 }).length, 1)
      recordDecision(store.db, entry({ subject: 'another' }))
      assert.equal(listDecisions(store.db, { limit: 1 })[0]?.subject, 'another')
    } finally {
      store.close()
    }
  } finally {
    await cleanup()
  }
})

test('GET /api/decisions answers the settings and the log, refuses a bad query, and says when the work store is not open', async () => {
  const { dir, cleanup } = await tempDir()
  const store = openWorkStore({ stateDir: dir })
  try {
    recordDecision(store.db, entry({}))
    const answers: { status: number, body: unknown }[] = []
    const json = (_res: unknown, status: number, body: unknown): void => {
      answers.push({ status, body })
    }
    const settings = (): DecisionSettings => ({ model: 'invented/decider', confidence: 0.85, shadow: true })
    const call = (handlers: ReturnType<typeof decisionHandlers>, query: string): void => {
      void handlers.decisions({} as never, {} as never, new URL(`http://localhost/api/decisions${query}`), [] as unknown as RegExpExecArray, { signedIn: null, actor: { kind: 'page' } })
    }
    const open = decisionHandlers({ db: () => store.db, settings, decider: () => undefined, check: async () => null, readJson: async () => ({}), json })
    call(open, '?disagreed=true')
    assert.deepEqual(answers.pop(), { status: 200, body: { settings: settings(), decisions: [entry({})] } })
    for (const [query, error] of [['?limit=0', 'limit must be a whole number from 1 to 500'], ['?point=elsewhere', 'point must be one of stallCheck, endOfRun, buildSize, prLink'], ['?disagreed=maybe', 'disagreed must be true or false']]) {
      call(open, query!)
      assert.deepEqual(answers.pop(), { status: 400, body: { error } })
    }
    call(decisionHandlers({ db: () => null, settings, decider: () => undefined, check: async () => null, readJson: async () => ({}), json }), '')
    assert.deepEqual(answers.pop(), { status: 503, body: { error: "the work store is not open; the server's log says why" } })
  } finally {
    store.close()
    await cleanup()
  }
})

// the conductor process

test('the conductor builds no gate for a plan without a decision model, and one that reads the key file and records into the work store for a plan with one', async () => {
  assert.equal(deciderOf({}, () => {}), undefined)
  assert.equal(deciderOf({ decision: null }, () => {}), undefined)
  const { dir, cleanup } = await tempDir()
  try {
    const keyFile = join(dir, 'config', 'openrouter.json')
    await mkdir(join(dir, 'config'), { recursive: true })
    await writeFile(keyFile, JSON.stringify({ apiKey: key }), { mode: 0o600 })
    const sent: Sent[] = []
    const lines: string[] = []
    const decide = deciderOf({ decision: { model: 'invented/decider', confidence: 0.85, shadow: true, keyFile, stateDir: join(dir, 'state') } }, (line) => lines.push(line), stubFetch(200, { answers: { q: { type: 'choice', choice: 'asking', probabilities: { asking: 0.97 }, confidence: 0.97 } } }, sent))
    assert.ok(decide !== undefined)
    const answer = await decide({ point: 'stallCheck', subject: 'octo-example/orbit#7 Reviewer 1', state: 'tail', asked: stallQuestion, existing: async () => 'working: still reading', labelOf: (line) => line.split(':')[0] ?? null, fromModel: (label) => label })
    assert.equal(answer, 'working: still reading')
    assert.equal((sent[0]?.init.headers as Record<string, string>).authorization, `Bearer ${key}`)
    assert.equal(lines.length, 1)
    const store = openWorkStore({ stateDir: join(dir, 'state') })
    try {
      assert.deepEqual(listDecisions(store.db, { limit: 5 }).map((one) => [one.modelAnswer, one.existingAnswer, one.agreed]), [['asking', 'working', false]])
    } finally {
      store.close()
    }
  } finally {
    await cleanup()
  }
})

// the end-of-run point's wrapper around the judge and the Haiku check

test('the end-of-run point asks only about a run judged done or needsInput from a result, uses Haiku in shadow and on low confidence, and rejudges only when the chosen reading differs', async () => {
  const result = { schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'needsInput', question: 'Which base should this go to?' } as unknown as RunResultJson
  const waiting: Judgement = { status: 'needsInput', note: null, result }
  assert.equal(asksEndOfRun(waiting), true)
  assert.equal(asksEndOfRun({ status: 'failed', note: 'noResult', result: null }), false)
  assert.equal(asksEndOfRun({ status: 'failed', note: 'boom', result }), false)
  assert.equal(asksEndOfRun({ status: 'done', note: null, result: null }), false)
  const records: DecisionRecord[] = []
  const gate = (shadow: boolean, answer: AskResult) => makeDecider({ settings: { model: 'invented/decider', confidence: 0.85, shadow }, ask: async () => answer, record: (one) => { records.push(one) }, clock })
  const rejudged: RunResultJson[] = []
  const rejudge = (value: RunResultJson): Judgement => {
    rejudged.push(value)
    return { status: value.status === 'done' ? 'done' : 'needsInput', note: null, result: value }
  }
  // live + confident: model answer is used and Haiku check never runs
  let checkCalls = 0
  const countingCheck = (answer: string | null) => async () => {
    checkCalls += 1
    return answer
  }
  const finished = await decideEndOfRun({ decide: gate(false, { ok: true, answer: 'finished', confidence: 0.9 }), check: countingCheck('asking'), subject: 'octo-example/orbit#7 review-pr run 3', tail: '', judgement: waiting, rejudge })
  assert.equal(finished.status, 'done')
  assert.equal(checkCalls, 0)
  assert.deepEqual([rejudged[0]?.status, rejudged[0]?.question], ['done', null])
  // an answer that agrees with the judge leaves the judgement as it was, unjudged again
  const same = await decideEndOfRun({ decide: gate(false, { ok: true, answer: 'asking', confidence: 0.9 }), check: countingCheck('finished'), subject: 'x', tail: 'tail', judgement: waiting, rejudge })
  assert.equal(same, waiting)
  assert.equal(checkCalls, 0)
  assert.equal(rejudged.length, 1)
  // live + low confidence: falls through to Haiku check, whose answer is used and recorded
  const doneResult = { schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', question: null } as unknown as RunResultJson
  const doneJudgement: Judgement = { status: 'done', note: null, result: doneResult }
  const fellThrough = await decideEndOfRun({ decide: gate(false, { ok: true, answer: 'finished', confidence: 0.55 }), check: countingCheck('asking'), subject: 'octo-example/orbit#7 review-pr run 4', tail: 'Should I proceed?', judgement: doneJudgement, rejudge })
  assert.equal(checkCalls, 1)
  assert.equal(fellThrough.status, 'needsInput')
  assert.match(String(fellThrough.result?.question), /^The end-of-run check read the end of this session as a question for you/)
  assert.deepEqual([records.at(-1)?.existingAnswer, records.at(-1)?.used, records.at(-1)?.agreed], ['asking', 'existing', false])
  // shadow: both answer, Haiku's answer is used and compared against the model (not result.json)
  const shadowed = await decideEndOfRun({ decide: gate(true, { ok: true, answer: 'finished', confidence: 0.96 }), check: countingCheck('asking'), subject: 'octo-example/orbit#7 review-pr run 5', tail: 'Should I proceed?', judgement: doneJudgement, rejudge })
  assert.equal(checkCalls, 2)
  assert.equal(shadowed.status, 'needsInput')
  assert.deepEqual([records.at(-1)?.modelAnswer, records.at(-1)?.existingAnswer, records.at(-1)?.used, records.at(-1)?.agreed], ['finished', 'asking', 'existing', false])
  // Haiku returning null leaves the original judgement standing
  const noAnswer = await decideEndOfRun({ decide: gate(true, { ok: true, answer: 'asking', confidence: 0.96 }), check: countingCheck(null), subject: 'octo-example/orbit#7 review-pr run 6', tail: 'tail', judgement: doneJudgement, rejudge })
  assert.equal(noAnswer, doneJudgement)
  assert.deepEqual([records.at(-1)?.existingAnswer, records.at(-1)?.agreed], [null, null])
})

// the Haiku check, the existing check of build sizing and a PR link

test('the Haiku check is asked the point\'s own question and its choices, and its first word is read as a label', () => {
  const prompt = checkPrompt(buildSizeQuestion, 'Invented task text')
  assert.match(prompt, /^You are answering one question for a local dashboard\. You only read; you change nothing, run nothing, and post nothing\.\n/)
  assert.match(prompt, /\nQuestion: The state is a task an agent is about to build\./)
  assert.match(prompt, /\n- small: A small, mechanical change/)
  assert.match(prompt, /\nThe state:\nInvented task text$/)
  assert.equal(checkLabel(buildSizeQuestion, '\n  **Large**: many parts\n'), 'large')
  assert.equal(checkLabel(buildSizeQuestion, 'medium'), 'medium')
  assert.equal(checkLabel(buildSizeQuestion, 'huge: everything'), null)
  assert.equal(checkLabel(buildSizeQuestion, ''), null)
  const link = prLinkQuestion([{ id: 7, title: 'Invented item seven' }])
  assert.equal(checkLabel(link, 'item7: it names it'), '7')
  assert.equal(checkLabel(link, 'neither: no match'), 'neither')
  assert.equal(checkLabel(endOfRunQuestion, 'yes: it asks'), 'asking')
  assert.equal(checkLabel(endOfRunQuestion, 'No, it finished'), 'finished')
  assert.equal(checkLabel(stallQuestion, 'constructor: x'), null)
})

test('the Haiku check refuses to run when its prompt would hold the OpenRouter key', async () => {
  let called = 0
  const check = haikuCheck(async () => {
    called += 1
    return { code: 0, stdout: 'small: one file\n', stderr: '' }
  }, async () => key)
  assert.equal(await check(buildSizeQuestion, `leaked ${key}`), null)
  assert.equal(called, 0)
  assert.equal(await check(buildSizeQuestion, 'clean task text'), 'small')
  assert.equal(called, 1)
})

test('an unexpected answer type that echoes the OpenRouter key is scrubbed from the error', async () => {
  const ask = decisionClient({ fetch: stubFetch(200, { answers: { q: { type: `bad ${key}` } } }), readKey: async () => key })
  const res = await ask('invented/decider', 'clean state', buildSizeQuestion)
  assert.equal(res.ok, false)
  if (!res.ok) {
    assert.equal(res.error.includes(key), false)
    assert.match(res.error, /\[key\]/)
  }
})
