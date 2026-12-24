// test/research.test.ts
// research on register lines, the pure half (section 16 of DESIGN.md, Research on register lines): result.json read strictly, a research batch that only sets the verdict and evidence of lines on file, the schedule's once-a-day rule inside its hours, the command line on each runner, the queue of lines a run takes, and the research setting in the config. Every line and run is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateConfig } from '../src/config.ts'
import { lastResearchedOf, nextResearchAt, parseResearchResult, researchBatchProblem, researchDue, researchInvocation, researchQueue } from '../src/research.ts'
import type { RegisterLine } from '../src/intake.ts'
import { openIntake } from '../src/intake.ts'
import { openWorkStore } from '../src/workstore.ts'
import { join } from 'node:path'
import { fakeTime, tempDir } from './helpers.ts'
import type { ResearchRun } from '../src/research.ts'
import { defaultConfig } from '../src/config.ts'

const result = (over: Record<string, unknown> = {}): string => JSON.stringify({ schema: 'pit-crew/research-result@1', command: 'research-items', status: 'done', batch: 'batch.json', researched: 2, left: 0, summary: 'Invented summary', error: null, ...over })

test('result.json is read strictly: every field, nothing else, and a done run names batch.json exactly when it researched a line', () => {
  assert.deepEqual(parseResearchResult(result()), { ok: true, value: JSON.parse(result()) })
  assert.ok(parseResearchResult(result({ batch: null, researched: 0 })).ok)
  assert.ok(parseResearchResult(result({ status: 'failed', batch: null, researched: 0, error: 'the API could not be read' })).ok)
  const refused: [Record<string, unknown> | string, RegExp][] = [
    ['not json', /not JSON/],
    [{ schema: 'pit-crew/review-result@1' }, /expected pit-crew\/research-result@1/],
    [{ extra: 1 }, /does not know: "extra"/],
    [{ command: 'review-pr' }, /command must be research-items/],
    [{ status: 'needsInput' }, /status must be done or failed/],
    [{ batch: '../elsewhere.json' }, /batch must be "batch.json" or null/],
    [{ researched: -1 }, /whole numbers/],
    [{ batch: null }, /names batch.json exactly when it researched a line/],
    [{ researched: 0 }, /names batch.json exactly when it researched a line/],
    [{ status: 'failed', batch: null, researched: 0, error: '' }, /says why in error/],
    [{ error: 'done but erred' }, /a done run has no error/],
  ]
  for (const [over, why] of refused) {
    const parsed = parseResearchResult(typeof over === 'string' ? over : result(over))
    assert.ok(!parsed.ok && why.test(parsed.error), `${JSON.stringify(over)}: ${JSON.stringify(parsed)}`)
  }
  const { summary: _summary, ...lacking } = JSON.parse(result()) as Record<string, unknown>
  const parsed = parseResearchResult(JSON.stringify(lacking))
  assert.ok(!parsed.ok && /lacks summary/.test(parsed.error))
})

const batch = (items: unknown[], over: Record<string, unknown> = {}): Record<string, unknown> => ({ schema: 'pit-view/intake@1', source: { kind: 'research', id: 'research-2026-12-21-1035', title: 'Research 2026-12-21', date: '2026-12-21' }, items, ...over })
const item = (number: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({ key: `research/${number}`, number, verdict: 'Done', evidence: `Invented evidence for line ${number}`, ...over })
const onFile = (number: number): boolean => [1, 2, 3].includes(number)

test('a research batch only sets the verdict and evidence of lines on file: no new line, no other field, no ranking or tickets, and only the five verdicts', () => {
  assert.equal(researchBatchProblem(batch([item(1), item(2, { verdict: 'Can\'t verify' }), item(3, { verdict: 'Not code' })]), onFile), null)
  const refused: [unknown, RegExp][] = [
    [null, /must be an object/],
    [batch([item(1)], { today: [] }), /no "today"/],
    [batch([item(1)], { tickets: [] }), /no "tickets"/],
    [batch([item(1)], { schema: 'pit-view/intake@2' }), /schema must be pit-view\/intake@1/],
    [batch([item(1)], { source: { kind: 'meeting', id: 'x' } }), /source\.kind must be research/],
    [batch([item(1)], { source: { kind: 'research', id: 'x', window: 1 } }), /source has a field/],
    [batch([]), /at least one item/],
    [batch([item(1, { text: 'a new text' })]), /items\[0\] has "text"/],
    [batch([item(1, { number: null })]), /items\[0\]\.number must name a register line/],
    [batch([item(4)]), /line 4, which is not on file/],
    [batch([item(1), item(1)]), /names line 1 a second time/],
    [batch([item(1, { verdict: 'done' })]), /verdict must be one of Done, In progress, Not started, Can't verify, Not code/],
    [batch([item(1, { evidence: '  ' })]), /evidence must say what the verdict rests on/],
    [batch([item(1, { evidence: 'x'.repeat(4001) })]), /longer than 4000 characters/],
  ]
  for (const [body, why] of refused) {
    const problem = researchBatchProblem(body, onFile)
    assert.ok(problem !== null && why.test(problem), `${why}: ${problem}`)
  }
})

const hours = { days: ['mon', 'tue', 'wed', 'thu', 'fri'] as ('mon' | 'tue' | 'wed' | 'thu' | 'fri')[], from: '10:35', to: '12:35' }
const zone = 'America/New_York'
// Monday 2026-12-21, Eastern Standard Time
const at = (hhmm: string, day = '2026-12-21'): number => Date.parse(`${day}T${hhmm}:00-05:00`)
const run = (over: Partial<ResearchRun> = {}): Pick<ResearchRun, 'origin' | 'startedAt' | 'status'> => ({ origin: 'auto', startedAt: new Date(at('10:35')).toISOString(), status: 'done', ...over })

test('the schedule starts one run a chosen day inside its hours, never while one runs, and a run by hand neither counts nor holds it back', () => {
  const on = { enabled: true, hours }
  assert.equal(researchDue(on, [], at('10:34'), zone), false)
  assert.equal(researchDue(on, [], at('10:35'), zone), true)
  assert.equal(researchDue(on, [], at('12:34'), zone), true)
  assert.equal(researchDue(on, [], at('12:35'), zone), false)
  // Saturday is not a chosen day
  assert.equal(researchDue(on, [], at('11:00', '2026-12-26'), zone), false)
  assert.equal(researchDue(undefined, [], at('11:00'), zone), false)
  assert.equal(researchDue({ enabled: false, hours }, [], at('11:00'), zone), false)
  // once today, whatever its end
  assert.equal(researchDue(on, [run({ status: 'failed' })], at('11:00'), zone), false)
  // yesterday's does not count, and neither does one started by hand today
  assert.equal(researchDue(on, [run({ startedAt: new Date(at('10:40', '2026-12-18')).toISOString() })], at('11:00'), zone), true)
  assert.equal(researchDue(on, [run({ origin: 'manual', startedAt: new Date(at('09:00')).toISOString() })], at('11:00'), zone), true)
  // a run in flight holds it, by hand or not
  assert.equal(researchDue(on, [run({ origin: 'manual', status: 'running', startedAt: new Date(at('10:30')).toISOString() })], at('11:00'), zone), false)

  assert.equal(nextResearchAt(undefined, [], at('09:00'), zone), null)
  assert.equal(nextResearchAt(on, [], at('09:00'), zone), at('10:35'))
  assert.equal(nextResearchAt(on, [], at('11:00'), zone), at('11:00'))
  assert.equal(nextResearchAt(on, [run()], at('11:00'), zone), at('10:35', '2026-12-22'))
  // Friday after its hours: next Monday
  assert.equal(nextResearchAt(on, [], at('13:00', '2026-12-25'), zone), at('10:35', '2026-12-28'))
})

test('the command line: Claude in print mode with the request on stdin and its own session id; Codex through the launcher\'s sandbox; each names the API and the run folder', () => {
  const spec = { apiUrl: 'http://127.0.0.1:4791', cwd: '/home/tester/code/orbit', runDir: '/home/tester/.local/state/pit-view/research/7', home: '/home/tester', sessionId: '00000000-0000-4000-8000-000000000001', claudeModel: 'sonnet', reportsDir: '/home/tester/agents/output', worktreesDir: '/home/tester/agents/worktrees' }
  const claude = researchInvocation({ ...spec, runner: 'claude' })
  assert.equal(claude.command, 'claude')
  assert.deepEqual(claude.args, ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'sonnet', '--session-id', '00000000-0000-4000-8000-000000000001', '--permission-mode', 'auto', '--add-dir', '/home/tester/agents'])
  assert.equal(claude.stdin, '/research-items --api=http://127.0.0.1:4791 --emit-json=/home/tester/.local/state/pit-view/research/7')
  const codex = researchInvocation({ ...spec, runner: 'codex', codexModel: 'gpt-invented' })
  assert.equal(codex.command, 'codex')
  assert.equal(codex.stdin, null)
  assert.deepEqual(codex.args.slice(0, 6), ['exec', '--json', '-m', 'gpt-invented', '-C', '/home/tester/code/orbit'])
  assert.ok(codex.args.includes('workspace-write'))
  assert.match(codex.args.at(-1) ?? '', /^\$research-items --api=http:\/\/127\.0\.0\.1:4791 --emit-json=\/home\/tester\/\.local\/state\/pit-view\/research\/7\n/)
})

test('the research setting: enabled and hours required, runner claude or codex, and nothing else', () => {
  const base = defaultConfig()
  assert.deepEqual(validateConfig({ ...base, research: { enabled: true, hours } }).research, { enabled: true, hours })
  assert.deepEqual(validateConfig({ ...base, research: { enabled: false, hours, runner: 'codex' } }).research, { enabled: false, hours, runner: 'codex' })
  assert.equal(validateConfig(base).research, undefined)
  assert.throws(() => validateConfig({ ...base, research: { enabled: true } }), /research\.hours must be an object/)
  assert.throws(() => validateConfig({ ...base, research: { hours } }), /research\.enabled/)
  assert.throws(() => validateConfig({ ...base, research: { enabled: true, hours, runner: 'hermes' } }), /research\.runner must be claude or codex/)
  assert.throws(() => validateConfig({ ...base, research: { enabled: true, hours, at: '10:35' } }), /research\.at is not a known setting/)
  assert.throws(() => validateConfig({ ...base, research: { enabled: true, hours: { ...hours, from: '13:00' } } }), /research\.hours\.from must be before to/)
})

const line = (number: number): RegisterLine => ({ number, sourceKind: 'meeting', key: `invented/${number}`, text: `Invented line ${number}`, owner: null, askedBy: null, due: null, status: 'open', verdict: null, evidence: null, statedVerdict: null, statedEvidence: null, sourceUrl: null, group: null, detail: null, weeks: null, tickets: [], prs: [], firstBatch: 1, lastBatch: 1, dismissedAt: null, dismissedWhy: null, dismissedBy: null, mergedInto: null })

test('a run takes the lines no research has reached first, ranked ones leading, then the ones researched longest ago, so every open line is reached in turn', () => {
  const open = [1, 2, 3, 4, 5, 6].map(line)
  const numbers = (queue: { lines: RegisterLine[] }): number[] => queue.lines.map((entry) => entry.number)
  // nothing researched yet: today's ranked lines in rank order, then the highest numbers
  assert.deepEqual(numbers(researchQueue(open, new Map([[2, 1], [5, 2]]), new Map())), [2, 5, 6, 4, 3, 1])
  // three lines per run, with lines 2, 5, and 6 ranked every day: the ranking never holds the rest back
  const ranks = new Map([[2, 1], [5, 2], [6, 3]])
  const last = new Map<number, number>()
  const runs: number[][] = []
  for (let batch = 10; batch < 13; batch += 1) {
    const queue = researchQueue(open, ranks, last, 3)
    assert.equal(queue.left, 3)
    runs.push(numbers(queue))
    for (const entry of queue.lines) last.set(entry.number, batch)
  }
  assert.deepEqual(runs, [[2, 5, 6], [4, 3, 1], [2, 5, 6]])
  // once researched, the line researched longest ago comes first, whatever its rank
  assert.deepEqual(numbers(researchQueue(open, ranks, new Map([[1, 7], [2, 9], [3, 8], [4, 7], [5, 9], [6, 7]]))), [6, 4, 1, 3, 2, 5])
})

test('when a line was last researched is read from the research batches the register stored, and no other source counts', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const store = openWorkStore({ stateDir: join(dir, 'state') })
    const intake = openIntake({ db: store.db, clock: fakeTime().clock, timeZone: 'America/New_York' })
    intake.importBatch({ schema: 'pit-view/intake@1', source: { kind: 'meeting', id: 'invented-1', title: 'Invented' }, items: [1, 2, 3].map((n) => ({ key: `invented/${n}`, text: `Invented line ${n}` })) }, 'tester')
    const research = (id: string, numbers: number[]) => intake.importBatch({ schema: 'pit-view/intake@1', source: { kind: 'research', id, title: id }, items: numbers.map((number) => ({ key: `research/${number}`, number, verdict: 'Done', evidence: 'invented' })) }, 'research-items')
    const first = research('research-a', [1, 2]).batch
    const second = research('research-b', [2]).batch
    intake.importBatch({ schema: 'pit-view/intake@1', source: { kind: 'meeting', id: 'invented-2', title: 'Invented again' }, items: [{ key: 'invented/3', text: 'Invented line 3, reworded' }] }, 'tester')
    assert.deepEqual([...lastResearchedOf(store.db).entries()].sort((a, b) => a[0] - b[0]), [[1, first], [2, second]])
    store.close()
  } finally {
    await cleanup()
  }
})
