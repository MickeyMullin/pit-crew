// test/tandem.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkRecord, draftFindings, parseRecord, prePostDecision, validateDraft } from '../src/tandem.ts'
import * as tandem from '../src/tandem.ts'
import type { ConsolidationRecord, RecordFinding } from '../src/tandem.ts'
import { builtInRegistry } from '../src/models.ts'
import type { ModelEntry } from '../src/models.ts'

const pin = 'abc1234def5678abc1234def5678abc1234def56'

const draft = (findings: string[] = [], first = 'Reviewed commit: `feature/retry` @ `abc1234`'): string => [
  first,
  '',
  '## Summary',
  '',
  findings.length === 0 ? 'No actionable findings.' : findings.map((finding) => `- ${finding}`).join('\n'),
  '',
  '## Findings',
  '',
  ...findings.map((finding) => {
    const [priority, ...words] = finding.split(' ')
    return `**[${priority}] ${words.join(' ')}**\n\nExplanation.\n`
  }),
].join('\n')

test('a draft is valid only when it starts with Reviewed commit: naming the pinned commit and holds a summary, as bin/tandem-secondary checked', () => {
  assert.deepEqual(validateDraft(draft(['P1 Retry loop never backs off']), pin), { ok: true })
  // blank lines before the first line are skipped
  assert.deepEqual(validateDraft(`\n\n${draft()}`, pin), { ok: true })
  // the full SHA, and a pin given short, both match either way round
  assert.deepEqual(validateDraft(draft([], `Reviewed commit: \`main\` @ \`${pin}\``), pin), { ok: true })
  assert.deepEqual(validateDraft(draft(), 'abc1234'), { ok: true })
  assert.deepEqual(validateDraft(null, pin), { ok: false, reason: 'it wrote no draft' })
  assert.deepEqual(validateDraft('   \n', pin), { ok: false, reason: 'it wrote no draft' })
  assert.deepEqual(validateDraft(draft([], '# Review'), pin), { ok: false, reason: 'the draft does not start with its Reviewed commit: line' })
  assert.deepEqual(validateDraft(draft([], 'Reviewed commit: `main` @ `fff9999`'), pin), { ok: false, reason: 'the draft reviewed other code than the pinned commit' })
  assert.deepEqual(validateDraft('Reviewed commit: `main` @ `abc1234`\n\nNo summary here.', pin), { ok: false, reason: 'the draft has no ## Summary section' })
})

test('a draft\'s findings are read from its Findings headings, in order', () => {
  assert.deepEqual(draftFindings(draft(['P1 Retry loop never backs off', 'P2 Timeout is not configurable', 'P3 Typo in a log line'])), [
    { priority: 'P1', summary: 'Retry loop never backs off' },
    { priority: 'P2', summary: 'Timeout is not configurable' },
    { priority: 'P3', summary: 'Typo in a log line' },
  ])
  assert.deepEqual(draftFindings(draft()), [])
})

const finding = (patch: Partial<RecordFinding>): RecordFinding => ({
  slot: 1, summary: 'A finding', original: 'P2', final: 'P2', disposition: 'kept', mergedInto: null, refutation: null, ...patch,
})

const record = (findings: RecordFinding[]): ConsolidationRecord => ({ schema: 'pit-view/consolidation@1', findings })

test('a consolidation record is parsed strictly: its schema, each disposition, and a refutation as a file, a line, and a sentence', () => {
  const good = record([finding({ disposition: 'dropped', final: null, refutation: { file: 'src/retry.ts', line: 42, quote: 'await sleep(backoff(attempt))', reason: 'The loop sleeps first.' } })])
  assert.deepEqual(parseRecord(JSON.stringify(good)), { ok: true, value: good })
  assert.equal(parseRecord('{').ok, false)
  assert.equal(parseRecord(JSON.stringify({ schema: 'other', findings: [] })).ok, false)
  assert.equal(parseRecord(JSON.stringify(record([{ ...finding({}), disposition: 'ignored' as never }]))).ok, false)
  assert.equal(parseRecord(JSON.stringify(record([{ ...finding({}), original: 'P9' as never }]))).ok, false)
  assert.equal(parseRecord(JSON.stringify(record([{ ...finding({}), slot: 0 }]))).ok, false)
})

// a fake checkout at the pinned commit, holding these files, each of 60 lines that say which line they are
const files = (...paths: string[]) => async (path: string): Promise<string | null> => paths.includes(path) ? Array.from({ length: 60 }, (_, index) => `const line${index + 1} = ${index + 1}`).join('\n') : null
// a refutation citing one of those lines, quoting it
const cite = (file: string, line: number, reason: string): NonNullable<RecordFinding['refutation']> => ({ file, line, quote: `const line${line} = ${line}`, reason })

const raisedBy2 = [
  { slot: 1, findings: [] },
  { slot: 2, findings: [{ priority: 'P1' as const, summary: 'Retry loop never backs off' }, { priority: 'P2' as const, summary: 'Timeout is not configurable' }] },
]

test('a two-reviewer run where one draft\'s P1 and P2 are both dropped with code refutations is accepted, and the record is kept as written', async () => {
  const written = record([
    finding({ slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'dropped', refutation: cite('src/retry.ts', 42, 'The loop sleeps for backoff(attempt) before each retry.') }),
    finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: null, disposition: 'dropped', refutation: cite('src/config.ts', 7, 'timeoutMs is read from the config file.') }),
  ])
  const checked = await checkRecord(written, raisedBy2, files('src/retry.ts', 'src/config.ts'))
  assert.deepEqual(checked.problems, [])
  assert.deepEqual(checked.record, written)
})

test('the same P1 and P2 dropped with no file:line refutation are not accepted, each named as a problem', async () => {
  const written = record([
    finding({ slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'dropped', refutation: null }),
    // a severity argument alone, with no code that refutes it
    finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: null, disposition: 'dropped', refutation: { file: '', line: 0, quote: '', reason: 'The weekly sweep covers it.' } }),
  ])
  const checked = await checkRecord(written, raisedBy2, files('src/retry.ts'))
  assert.deepEqual(checked.problems, [
    'Reviewer 2\'s P1 "Retry loop never backs off" was dropped with no file:line in the code that refutes it.',
    'Reviewer 2\'s P2 "Timeout is not configurable" was dropped with no file:line in the code that refutes it.',
  ])
})

test('a refutation must name a file present at the pinned commit, a line, and a sentence', async () => {
  const dropped = (refutation: RecordFinding['refutation']) => record([finding({ slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'dropped', refutation }), finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2' })])
  const problems = async (refutation: RecordFinding['refutation']): Promise<string[]> => (await checkRecord(dropped(refutation), raisedBy2, files('src/retry.ts'))).problems
  assert.deepEqual(await problems(cite('src/missing.ts', 3, 'It is handled there.')), ['Reviewer 2\'s P1 "Retry loop never backs off" was dropped citing src/missing.ts, which is not in the pinned commit.'])
  assert.deepEqual(await problems(cite('src/retry.ts', 0, 'It is handled there.')), ['Reviewer 2\'s P1 "Retry loop never backs off" was dropped with no file:line in the code that refutes it.'])
  assert.deepEqual(await problems(cite('src/retry.ts', 4, '  ')), ['Reviewer 2\'s P1 "Retry loop never backs off" was dropped with no sentence saying how src/retry.ts:4 refutes it.'])
  assert.deepEqual(await problems(cite('src/retry.ts', 4, 'The retry waits there.')), [])
})

test('a finding lowered with no refutation is restored to its higher priority, and the run is not accepted; one lowered with a refutation stands', async () => {
  const lowered = record([
    finding({ slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: 'P3', disposition: 'reranked', refutation: null }),
    finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: 'P3', disposition: 'reranked', refutation: cite('src/retry.ts', 9, 'Only tests pass a timeout.') }),
  ])
  const checked = await checkRecord(lowered, raisedBy2, files('src/retry.ts'))
  assert.deepEqual(checked.problems, ['Reviewer 2\'s P1 "Retry loop never backs off" was lowered to P3 with no file:line in the code that refutes it, so it stays P1.'])
  assert.deepEqual(checked.record.findings.map((entry) => [entry.final, entry.restored ?? false]), [['P1', true], ['P3', false]])
  // raising a priority needs no refutation: the higher priority stands
  const raised = record([finding({ slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: 'P1' }), finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: 'P1', disposition: 'reranked' })])
  assert.deepEqual((await checkRecord(raised, raisedBy2, files())).problems, [])
})

test('every finding any draft raised must be in the record', async () => {
  const short = record([finding({ slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: 'P1' })])
  assert.deepEqual((await checkRecord(short, raisedBy2, files())).problems, ['Reviewer 2\'s P2 "Timeout is not configurable" is not in the record.'])
})

const plainReport = '## Summary\n\n- **P2**\n  - Timeout is not configurable (src/config.ts)\n'
const scanNames: ModelEntry[] = [...builtInRegistry, { id: 'acme-coder', runner: 'hermes', provider: 'openrouter', model: 'acme/coder-large' }]

test('a degraded review never posts, whatever the posting setting says', () => {
  assert.deepEqual(prePostDecision({ degraded: true, posting: true, report: plainReport, names: scanNames, record: null }), { post: false, reason: 'degraded', note: 'a reviewer is missing, so nothing is posted' })
  assert.deepEqual(prePostDecision({ degraded: true, posting: false, report: plainReport, names: scanNames, record: null }), { post: false, reason: 'degraded', note: 'a reviewer is missing, so nothing is posted' })
})

test('a review that may not post posts nothing, and one that may and passes the scan posts', () => {
  assert.deepEqual(prePostDecision({ degraded: false, posting: false, report: plainReport, names: scanNames, record: null }), { post: false, reason: 'noPost', note: 'this run does not post: nothing is posted' })
  assert.deepEqual(prePostDecision({ degraded: false, posting: true, report: plainReport, names: scanNames, record: null }), { post: true })
})

test('the scan reads every registry slug and id before any post: a report naming one is not posted', () => {
  const byId = `${plainReport}\nChecked against acme-coder as well.\n`
  const bySlug = `${plainReport}\nThe acme/coder-large draft agreed.\n`
  for (const report of [byId, bySlug]) {
    assert.deepEqual(prePostDecision({ degraded: false, posting: true, report, names: scanNames, record: null }), { post: false, reason: 'postBlocked', note: 'the report names a model, a runner, or a reviewer: nothing is posted' })
  }
  // a name only the built-in table holds is found too, and so is the review-mode word
  assert.equal(prePostDecision({ degraded: false, posting: true, report: `${plainReport}\nkimi-code says so.`, names: scanNames, record: null }).post, false)
  assert.equal(prePostDecision({ degraded: false, posting: true, report: `${plainReport}\nThe tandem agreed.`, names: scanNames, record: null }).post, false)
})

test('the consolidation record never reaches a posted body: a report holding a reason from it, or a reviewer by number, is not posted', () => {
  const kept = record([finding({ slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'dropped', refutation: cite('src/retry.ts', 42, 'The loop sleeps for backoff(attempt) before each retry.') })])
  const leaked = `${plainReport}\nThe loop sleeps for backoff(attempt) before each retry.\n`
  assert.equal(prePostDecision({ degraded: false, posting: true, report: leaked, names: scanNames, record: kept }).post, false)
  assert.equal(prePostDecision({ degraded: false, posting: true, report: `${plainReport}\nReviewer 2 raised this.\n`, names: scanNames, record: kept }).post, false)
  assert.equal(prePostDecision({ degraded: false, posting: true, report: plainReport, names: scanNames, record: kept }).post, true)
})

// a checkout at the pinned commit with these files and their text: src/retry.ts has 6 lines, the backoff on line 4
const retrySource = ['export const retry = async (work: () => Promise<void>, attempts: number): Promise<void> => {', '  for (let attempt = 1; attempt <= attempts; attempt += 1) {', '    try { return await work() } catch {}', '    await sleep(backoff(attempt))', '  }', '}', ''].join('\n')
const checkout = (texts: Record<string, string>) => async (path: string): Promise<string | null> => texts[path] ?? null
const at = checkout({ 'src/retry.ts': retrySource, 'src/config.ts': 'export const timeoutMs = read("timeoutMs")\n' })
const sound = { file: 'src/retry.ts', line: 4, quote: 'await sleep(backoff(attempt))', reason: 'The loop sleeps for backoff(attempt) before each retry.' }
const raisedP1P2 = [{ slot: 1, findings: [] }, { slot: 2, findings: [{ priority: 'P1' as const, summary: 'Retry loop never backs off' }, { priority: 'P2' as const, summary: 'Timeout is not configurable' }] }]
// read through the module, so this file still loads against a tandem.ts that has no phrase list
const severityPhrases: readonly string[] = (tandem as { severityPhrases?: readonly string[] }).severityPhrases ?? []
const keptP2 = finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: 'P2' })
const dropP1 = (refutation: RecordFinding['refutation']): RecordFinding => finding({ slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'dropped', refutation })

test('a dropped P1 whose refutation cites a real file and line, quotes that line, and argues from the code is accepted', async () => {
  const checked = await checkRecord(record([dropP1(sound), keptP2]), raisedP1P2, at)
  assert.deepEqual(checked.problems, [])
  // the quote matches the line after whitespace is normalized, and may span the lines that follow it
  assert.deepEqual((await checkRecord(record([dropP1({ ...sound, quote: '  await   sleep(backoff(attempt))' }), keptP2]), raisedP1P2, at)).problems, [])
  assert.deepEqual((await checkRecord(record([dropP1({ ...sound, line: 4, quote: 'await sleep(backoff(attempt))\n}' }), keptP2]), raisedP1P2, at)).problems, [])
})

test('a dropped P1 whose reason argues severity, not code, is refused even with a valid file, line, and quote: "The weekly sweep covers it."', async () => {
  const checked = await checkRecord(record([dropP1({ ...sound, reason: 'The weekly sweep covers it.' }), keptP2]), raisedP1P2, at)
  assert.deepEqual(checked.problems, ['Reviewer 2\'s P1 "Retry loop never backs off" was dropped on a severity argument ("the weekly sweep"), not on the code at src/retry.ts:4.'])
  for (const phrase of ['covered by', 'the weekly sweep', 'low risk', 'unlikely', 'out of scope', 'not important', 'minor']) assert.ok(severityPhrases.includes(phrase), phrase)
  // the list is for P1 and P2 drops: a P3 dropped as minor, with real code cited, is the consolidator's call
  const p3 = [{ slot: 2, findings: [{ priority: 'P3' as const, summary: 'Unused import' }] }]
  assert.deepEqual((await checkRecord(record([finding({ slot: 2, summary: 'Unused import', original: 'P3', final: null, disposition: 'dropped', refutation: { ...sound, reason: 'A minor point; the import is used on line 4.' } })]), p3, at)).problems, [])
})

test('a refutation citing a line past the end of the file at the pinned commit is refused', async () => {
  const checked = await checkRecord(record([dropP1({ ...sound, line: 7 }), keptP2]), raisedP1P2, at)
  assert.deepEqual(checked.problems, ['Reviewer 2\'s P1 "Retry loop never backs off" was dropped citing src/retry.ts:7, past the end of the file (6 lines) at the pinned commit.'])
})

test('a refutation whose quote is not the code at its line, or that has no quote, is refused', async () => {
  const wrong = await checkRecord(record([dropP1({ ...sound, quote: 'await sleep(1000)' }), keptP2]), raisedP1P2, at)
  assert.deepEqual(wrong.problems, ['Reviewer 2\'s P1 "Retry loop never backs off" was dropped citing src/retry.ts:4, whose quote is not the code at that line.'])
  const none = await checkRecord(record([dropP1({ ...sound, quote: ' ' }), keptP2]), raisedP1P2, at)
  assert.deepEqual(none.problems, ['Reviewer 2\'s P1 "Retry loop never backs off" was dropped citing src/retry.ts:4 with no quote of the code there.'])
})

test('a duplicated entry cannot hide an omitted P1: the record is matched finding by finding, not counted', async () => {
  // the reviewer raised a P1 and a P2; the record lists the P2 twice and the P1 not at all, so the count per slot still matches
  const checked = await checkRecord(record([keptP2, keptP2]), raisedP1P2, at)
  assert.deepEqual(checked.problems, [
    'Reviewer 2\'s P1 "Retry loop never backs off" is not in the record.',
    'Reviewer 2\'s "Timeout is not configurable" is in the record 2 times, but its draft raised it once.',
  ])
})

test('an entry with the wrong original priority is refused, and the true priority is the one its drop or rank is judged by', async () => {
  // recorded as a P3 dropped as minor, when the draft raised it as a P1
  const checked = await checkRecord(record([finding({ slot: 2, summary: 'Retry loop never backs off', original: 'P3', final: null, disposition: 'dropped', refutation: { ...sound, reason: 'Minor.' } }), keptP2]), raisedP1P2, at)
  assert.deepEqual(checked.problems, [
    'Reviewer 2\'s "Retry loop never backs off" is recorded as P3, but its draft raised it as P1.',
    'Reviewer 2\'s P1 "Retry loop never backs off" was dropped on a severity argument ("minor"), not on the code at src/retry.ts:4.',
  ])
})

test('an entry no draft raised is refused', async () => {
  const checked = await checkRecord(record([dropP1(sound), keptP2, finding({ slot: 2, summary: 'Something invented', original: 'P1', final: 'P1' })]), raisedP1P2, at)
  assert.deepEqual(checked.problems, ['The record lists Reviewer 2\'s "Something invented", which no draft raised.'])
})

test('a P1 merged into a P3 is lowered to P3: it needs a refutation, and without one the target is put back to P1 and the run stops', async () => {
  const raised = [{ slot: 1, findings: [{ priority: 'P3' as const, summary: 'Retry count is a magic number' }] }, { slot: 2, findings: [{ priority: 'P1' as const, summary: 'Retry loop never backs off' }] }]
  const target = finding({ slot: 1, summary: 'Retry count is a magic number', original: 'P3', final: 'P3' })
  const merged = finding({ slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'merged', mergedInto: 'Retry count is a magic number' })
  const checked = await checkRecord(record([target, merged]), raised, at)
  assert.deepEqual(checked.problems, ['Reviewer 2\'s P1 "Retry loop never backs off" was merged into "Retry count is a magic number" at P3 with no file:line in the code that refutes it, so it stays P1.'])
  assert.deepEqual(checked.record.findings.map((entry) => [entry.summary, entry.final, entry.restored ?? false]), [['Retry count is a magic number', 'P1', true], ['Retry loop never backs off', null, false]])
  // merged into a finding of the same or a higher priority, it needs nothing more
  const up = finding({ slot: 1, summary: 'Retry count is a magic number', original: 'P3', final: 'P1', disposition: 'reranked' })
  assert.deepEqual((await checkRecord(record([up, merged]), raised, at)).problems, [])
})

test('a merged entry must name one finding that is in the report', async () => {
  const raised = [{ slot: 2, findings: [{ priority: 'P2' as const, summary: 'Timeout is not configurable' }] }]
  const nowhere = finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: null, disposition: 'merged', mergedInto: 'No such finding' })
  assert.deepEqual((await checkRecord(record([nowhere]), raised, at)).problems, ['Reviewer 2\'s P2 "Timeout is not configurable" was merged into "No such finding", which is not one finding in the report.'])
  const unnamed = finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: null, disposition: 'merged', mergedInto: null })
  assert.deepEqual((await checkRecord(record([unnamed]), raised, at)).problems, ['Reviewer 2\'s P2 "Timeout is not configurable" was merged into nothing the record names.'])
})

test('a refutation\'s quote is parsed with the rest of the record', () => {
  const written = record([finding({ disposition: 'dropped', final: null, refutation: sound })])
  assert.deepEqual(parseRecord(JSON.stringify(written)), { ok: true, value: written })
  assert.equal(parseRecord(JSON.stringify(record([finding({ disposition: 'dropped', final: null, refutation: { ...sound, quote: 7 as never } })]))).ok, false)
})
