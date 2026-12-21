// test/research.test.ts
// research on register lines, the pure half (section 16 of DESIGN.md, Research on register lines): result.json read strictly, a research batch that only sets the verdict and evidence of lines on file, the schedule's once-a-day rule inside its hours, the command line on each runner, and the research setting in the config. Every line and run is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateConfig } from '../src/config.ts'
import { nextResearchAt, parseResearchResult, researchBatchProblem, researchDue, researchInvocation } from '../src/research.ts'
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
