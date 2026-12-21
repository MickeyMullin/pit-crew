// test/tandem.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkRecord, draftFindings, parseRecord, prePostDecision, validateDraft } from '../src/tandem.ts'
import { renderFindings, structuredFindingsProblem, unlistedFindings, unlistedWords, withRenderedFindings } from '../src/findings.ts'
import type { StructuredFinding } from '../src/findings.ts'
import type { Priority } from '../src/launcher.ts'
import * as tandem from '../src/tandem.ts'
import type { ConsolidationRecord, RecordFinding } from '../src/tandem.ts'
import { builtInRegistry } from '../src/models.ts'
import type { ModelEntry } from '../src/models.ts'

const pin = 'abc1234def5678abc1234def5678abc1234def56'

test('a reviewer draft without a Findings section is invalid even when result.json says findings are empty', () => {
  const malformed = 'Reviewed commit: `feature/retry` @ `abc1234`\n\n## Summary\n\nNo actionable findings.\n'
  assert.deepEqual(validateDraft(malformed, pin), { ok: false, reason: 'the draft has no ## Findings section' })
})

test('rendering preserves closing notes before a later heading', () => {
  const text = `## Summary

No actionable findings.

## Findings

old prose

- Merge recommendation: do not merge

## Notes

CI is still running.
`
  const rendered = withRenderedFindings(text, [])
  assert.match(rendered, /---\n\n- Merge recommendation: do not merge\n\n## Notes\n\nCI is still running\./)
})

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

// a reviewer's findings list, each entry written PRIORITY Title, as a review's result.json holds it
const listed = (...entries: string[]): StructuredFinding[] => entries.map((entry) => {
  const [priority, ...words] = entry.split(' ')
  return { priority: priority as Priority, summary: words.join(' '), files: ['src/sync.ts'], file: 'src/sync.ts', line: 3, body: 'Explanation.' }
})

test('a review\'s findings are a required list of structured entries: a missing list is a problem, an empty one is valid, and an entry in the old shape or with a bad field is named', () => {
  assert.equal(structuredFindingsProblem(undefined), 'it has no findings list: a review lists its findings in result.json, [] when it found none')
  assert.equal(structuredFindingsProblem([]), null)
  assert.equal(structuredFindingsProblem(listed('P1 Data loss', 'P3 Typo in a log line')), null)
  // a finding about the PR as a whole names no file and no line
  assert.equal(structuredFindingsProblem([{ ...listed('P2 No changelog entry')[0]!, files: [], file: null, line: null }]), null)
  const bad = (patch: Record<string, unknown>): string | null => structuredFindingsProblem([{ ...listed('P1 Data loss')[0]!, ...patch }])
  for (const patch of [{ file: undefined }, { line: 0 }, { line: 2.5 }, { file: null, line: 3 }, { body: '  ' }, { body: undefined }, { priority: 'P4' }, { summary: '' }, { files: 'src/sync.ts' }]) {
    assert.match(bad(patch) ?? '', /^findings\[0\]/, JSON.stringify(patch))
    assert.match(bad(patch) ?? '', /each finding is \{ priority, summary, files, file, line, body \}$/, JSON.stringify(patch))
  }
  // a list in the shape results had before the change, with no file, line, or body
  assert.notEqual(structuredFindingsProblem([{ priority: 'P1', summary: 'Data loss', files: ['src/sync.ts'] }]), null)
  assert.notEqual(structuredFindingsProblem('none'), null)
})

test('Pit View renders a draft\'s or a report\'s ## Findings section from the list, in the draft format, whatever the prose there said, and rendering twice changes nothing', () => {
  const written = `${draft(['P1 Retry loop never backs off'])}\n---\n\n- Merge recommendation: fix before merge\n`
  const rendered = withRenderedFindings(written, listed('P2 Timeout is not configurable'))
  assert.equal(rendered, `${draft(['P1 Retry loop never backs off']).split('## Findings')[0]}## Findings\n\n**[P2] Timeout is not configurable**\n\nExplanation.\n\n---\n\n- Merge recommendation: fix before merge\n`)
  assert.equal(withRenderedFindings(rendered, listed('P2 Timeout is not configurable')), rendered)
  assert.deepEqual(draftFindings(rendered), [{ priority: 'P2', summary: 'Timeout is not configurable' }])
  // an empty list renders as No actionable findings., and a section that ran to the end of the text is closed with a rule
  assert.equal(withRenderedFindings(draft(['P1 Retry loop never backs off']), []), `${draft().split('## Findings')[0]}## Findings\n\nNo actionable findings.\n\n---\n`.replace('No actionable findings.\n\n## Findings', '- P1 Retry loop never backs off\n\n## Findings'))
  assert.equal(renderFindings([]), 'No actionable findings.\n')
  // a text with no Findings section has one put after its Summary
  const unsectioned = 'Reviewed commit: `feature/retry` @ `abc1234`\n\n## Summary\n\nOne finding.\n\n## Notes\n\nNothing else.\n'
  const placed = withRenderedFindings(unsectioned, listed('P1 Data loss'))
  assert.ok(placed.indexOf('## Summary') < placed.indexOf('## Findings') && placed.indexOf('## Findings') < placed.indexOf('## Notes'), placed)
  assert.deepEqual(draftFindings(placed), [{ priority: 'P1', summary: 'Data loss' }])
  // a title is set on one line with its stars escaped, and a body cannot end the section or open a level-two heading of its own
  const awkward: StructuredFinding = { priority: 'P1', summary: 'The **bold**\nretry', files: [], file: null, line: null, body: 'First.\n\n## Not a section\n\n---\n\nLast.' }
  const shown = withRenderedFindings(draft(), [awkward])
  assert.ok(shown.includes('**[P1] The \\*\\*bold\\*\\* retry**'), shown)
  assert.ok(shown.includes('### Not a section') && !shown.includes('\n## Not a section'), shown)
  assert.deepEqual(unlistedFindings(shown, [awkward]), [])
  assert.equal(withRenderedFindings(shown, [awkward]), shown)
})

test('prose is never read for findings: a line elsewhere that marks a finding the list does not hold is only flagged, in any section and in any of the forms a reviewer drifts into', () => {
  const p3 = listed('P3 Typo in a log line')
  const text = draft(['P3 Typo in a log line'])
  const inFindings = (line: string): string => `${text}\n${line}\n\nThe sync drops rows on retry.\n`
  const inNotes = (line: string): string => `${text}\n## Notes\n\n${line}\n\nThe sync drops rows on retry.\n`
  for (const line of ['**[P1] Data loss**', '### [P1] Data loss', '**P1: Data loss**', '**[P1]** Data loss', '- [P1] Data loss', '1. **[P1] Data loss**', '1) **[P1] Data loss**', 'P1 - Data loss', '**Data loss** (P1)', 'Data loss (P1)', 'p1: Data loss', 'Priority 1: Data loss', 'P-1 Data loss', '**[P 1] Data loss**', 'Note: **[P1] Data loss**', '<b>[P1]</b> Data loss', 'The sync drops rows (P1) on retry.', '<!-- P1 Data loss -->']) {
    assert.deepEqual(unlistedFindings(inFindings(line), p3), [line], JSON.stringify(line))
    assert.deepEqual(unlistedFindings(inNotes(line), p3), [line], JSON.stringify(line))
  }
  // a line in a fence is scanned the same, and each flagged line comes once
  assert.deepEqual(unlistedFindings(inNotes('```\n**[P1] Data loss**\n```\n\n**[P1] Data loss**'), p3), ['**[P1] Data loss**'])
  // a line naming a listed finding at its priority, the Summary's lines and priority labels, and a priority in prose are not flagged
  assert.deepEqual(unlistedFindings(inNotes('**[P3] Typo in a log line**'), p3), [])
  assert.deepEqual(unlistedFindings(text.replace('- P3 Typo in a log line', '- **P3**\n  - Typo in a log line (src/log.ts)'), p3), [])
  assert.deepEqual(unlistedFindings(inFindings('This is not a P1, since the retry is idempotent.'), p3), [])
  assert.deepEqual(unlistedFindings(inNotes('Nothing here rises to P1 or P2; the P3-level polish is not worth a finding.'), p3), [])
  // the same title at another priority is not the listed finding
  assert.deepEqual(unlistedFindings(inNotes('**[P1] Typo in a log line**'), p3), ['**[P1] Typo in a log line**'])
  // an empty list flags every marker, the Summary line of a finding it does not hold among them
  assert.deepEqual(unlistedFindings(text, []), ['- P3 Typo in a log line', '**[P3] Typo in a log line**'])
  // a long line is clipped
  const long = `**[P1] ${'Data loss '.repeat(20).trim()}**`
  assert.deepEqual(unlistedFindings(inNotes(long), p3), [`${long.slice(0, 120)}…`])
})

test('every line is normalized once before the scan, so invisible characters, odd spaces, full-width forms, and any two prefixes of markup cannot hide a stated finding from the flag', () => {
  const p3 = listed('P3 Typo in a log line')
  const text = draft(['P3 Typo in a log line'])
  for (const line of ['​**[P1] Data loss**', '**​[P1] Data loss**', '﻿**[P1] Data loss**', '  **[P1] Data loss**', '　**[P1] Data loss**', '\t**[P1] Data loss**', '**［Ｐ１］ Data loss**', '**【P1】 Data loss**', '- > **[P1] Data loss**']) {
    assert.equal(unlistedFindings(`${text}\n## Notes\n\n${line}\n`, p3).length, 1, JSON.stringify(line))
    // and a line in the draft format's heading, so normalized, names a listed finding when the list holds it; a marker in another form may still be flagged, which only informs
    if (!line.includes('\u3010') && !line.startsWith('- ')) assert.deepEqual(unlistedFindings(`${text}\n## Notes\n\n${line}\n`, [...p3, ...listed('P1 Data loss')]), [], JSON.stringify(line))
  }
  const prefixes = ['​', '‌', '‍', '⁠', '﻿', '­', '͏', 'ㅤ', ' ', '   ', ' ', ' ', '　', '\t', '>', '> ', '-', '- ', '*', '* ', '+ ', '1.', '1. ', '1) ', '#', '# ', '### ', '【', '<!-- ', '́']
  const combined = [...prefixes, ...prefixes.flatMap((first) => prefixes.map((second) => first + second))]
  const hidden: string[] = []
  for (const prefix of combined) {
    for (const placed of [`${text}\n${prefix}**[P1] Data loss**\n`, `${text}\n**${prefix}[P1] Data loss**\n`, `${text}\n## Notes\n\n${prefix}**[P1] Data loss**\n`]) {
      if (unlistedFindings(placed, p3).length === 0) hidden.push(JSON.stringify(placed.slice(text.length)))
    }
  }
  assert.deepEqual(hidden, [])
})

// a re-review draft with one P3, whose closing notes after the rule hold the given lines between its merge recommendation and its validation line
const closingNotes = (lines: string[], after = ''): string => `${draft(['P3 Typo in a log line'])}\n---\n\n- Merge recommendation: approve\n${lines.join('\n')}\n- Validation: ran the unit tests locally; CI not inspected.\n${after}`

test('the closing notes\' Previous findings bullet and every line nested under it cite an earlier review\'s findings, so nothing there is flagged, and a marker past its block is', () => {
  const p3 = listed('P3 Typo in a log line')
  const block = ['- Previous findings (`1a2b3c4d5`):', '  - **[P1] Query on `legacy_total`, a column absent from the schema**: resolved.', '  - [P2] Timeout is not configurable: partially resolved.', '  - (P3) Typo in a log line: unresolved.']
  assert.deepEqual(unlistedFindings(closingNotes(block), p3), [])
  assert.deepEqual(unlistedFindings(closingNotes(['- Previous findings (`1a2b3c4d5`): [P2] a saved filter is not restored on reload: resolved.']), p3), [])
  assert.deepEqual(unlistedFindings(closingNotes([...block, '- [P1] Data loss']), p3), ['- [P1] Data loss'])
  assert.deepEqual(unlistedFindings(closingNotes(block, '\n## Notes\n\n**[P1] Data loss**\n'), p3), ['**[P1] Data loss**'])
  assert.deepEqual(unlistedFindings(closingNotes([...block, '', '[P1] Data loss on retry is back.']), p3), ['[P1] Data loss on retry is back.'])
  // a bullet that only mentions previous findings later in its text opens no block
  assert.deepEqual(unlistedFindings(closingNotes(['- Notes on previous findings:', '  - [P1] Data loss: resolved.']), p3), ['- [P1] Data loss: resolved.'])
})

test('a flag says whose prose it was, how many lines, and each line, and that Pit View ignored them', () => {
  assert.equal(unlistedWords('Reviewer 1', ['**[P1] Data loss**']), 'Reviewer 1\'s prose appears to state a finding its findings list does not hold, which Pit View ignored: "**[P1] Data loss**"')
  assert.equal(unlistedWords('The report', ['- [P1] Data loss', 'P2: Timeout']), 'The report\'s prose appears to state 2 findings its findings list does not hold, which Pit View ignored: "- [P1] Data loss", "P2: Timeout"')
})

test('a report in the old format, written before findings were data, is still read by its headings: indented, quoted, and zero-width-prefixed headings under ## Findings are read, and a heading in another form is not', async () => {
  const p3 = draft(['P3 Typo in a log line'])
  for (const heading of ['  **[P1] Data loss**', '\t**[P1] Data loss**', '> **[P1] Data loss**', '​**[P1] Data loss**', '## Findings: **[P1] Data loss**']) {
    const text = heading.startsWith('## ') ? `Reviewed commit: \`feature/retry\` @ \`abc1234\`\n\n## Summary\n\nTwo.\n\n${heading}\n\n**[P3] Typo in a log line**\n` : `${p3}\n${heading}\n\nThe sync drops rows on retry.\n`
    assert.deepEqual(new Set(draftFindings(text).map((found) => `${found.priority} ${found.summary}`)), new Set(['P3 Typo in a log line', 'P1 Data loss']), JSON.stringify(heading))
  }
  assert.deepEqual(draftFindings(`${p3}\n**【P1】 Data loss**\n`), [{ priority: 'P3', summary: 'Typo in a log line' }])
  assert.deepEqual(draftFindings(`${p3}\n## Notes\n\n**[P1] Data loss**\n`), [{ priority: 'P3', summary: 'Typo in a log line' }])
})

test('the record is matched against the report\'s findings list, and the report must be the rendering of that list', () => {
  const kept = record([finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: 'P2' })])
  assert.deepEqual(tandem.reportDisagreements(kept, listed('P2 Timeout is not configurable')), [])
  assert.deepEqual(tandem.reportDisagreements(kept, []), ['Reviewer 2\'s P2 "Timeout is not configurable" is kept in the record, but the report does not hold it.'])
  assert.deepEqual(tandem.reportDisagreements(kept, listed('P3 Timeout is not configurable')), ['Reviewer 2\'s "Timeout is not configurable" is P2 in the record, but the report shows it as P3.'])
  // whatever the report's prose says: a P1 stated in its Notes is not one of its findings
  const report = withRenderedFindings(`${draft()}\n## Notes\n\n**[P1] Data loss**\n`, listed('P2 Timeout is not configurable'))
  assert.equal(tandem.renderedProblem(report, listed('P2 Timeout is not configurable')), null)
  assert.match(tandem.renderedProblem(draft(['P2 Timeout is not configurable']), listed('P2 Timeout is not configurable')) ?? '', /^its ## Findings section is not the one Pit View rendered from its findings list/)
})

// a record entry; its advice, unless given, follows its disposition: adopted, or for a dropped finding dismissed as refuted by the code its refutation cites
const finding = (patch: Partial<RecordFinding>): RecordFinding => {
  const entry: RecordFinding = { slot: 1, summary: 'A finding', original: 'P2', final: 'P2', disposition: 'kept', mergedInto: null, refutation: null, ...patch }
  if ('advice' in patch) return entry
  return { ...entry, advice: entry.disposition === 'dropped' ? { disposition: 'dismissed', basis: 'refuted', reason: entry.refutation?.reason.trim() || 'The code refutes it.' } : { disposition: 'adopted', basis: null, reason: null } }
}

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

const plainReport = '## Summary\n\n- **P2**\n  - Timeout is not configurable (src/config.ts)\n\n## Findings\n\n**[P2] Timeout is not configurable**\n'
const scanNames: ModelEntry[] = [...builtInRegistry, { id: 'acme-coder', runner: 'hermes', provider: 'openrouter', model: 'acme/coder-large' }]

// a record Pit View accepted, with nothing dropped
const accepted = record([finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: 'P2' })])

test('a degraded review never posts, whatever the posting setting says', () => {
  assert.deepEqual(prePostDecision({ degraded: true, posting: true, report: plainReport, names: scanNames, record: accepted }), { post: false, reason: 'degraded', note: 'a reviewer is missing, so nothing is posted' })
  assert.deepEqual(prePostDecision({ degraded: true, posting: false, report: plainReport, names: scanNames, record: accepted }), { post: false, reason: 'degraded', note: 'a reviewer is missing, so nothing is posted' })
})

test('a review that may not post posts nothing, and one that may and passes the check posts', () => {
  assert.deepEqual(prePostDecision({ degraded: false, posting: false, report: plainReport, names: scanNames, record: accepted }), { post: false, reason: 'noPost', note: 'this run does not post: nothing is posted' })
  assert.deepEqual(prePostDecision({ degraded: false, posting: true, report: plainReport, names: scanNames, record: accepted }), { post: true })
})

// the shared check and the record scan are read through the module, so this file still loads against a tandem.ts that has neither
type Gate = (report: string, names: readonly ModelEntry[], facts: { degraded: boolean, record: ConsolidationRecord | null, problems: readonly string[] }) => { reason: string, note: string } | null
const postGate: Gate = (tandem as { postGate?: Gate }).postGate ?? (() => assert.fail('postGate is not exported'))
const recordInText = (tandem as { recordInText?: (report: string, record: ConsolidationRecord | null) => string | null }).recordInText ?? (() => assert.fail('recordInText is not exported'))
const refusedBy = (report: string, kept: ConsolidationRecord = accepted): string | null => prePostDecision({ degraded: false, posting: true, report, names: scanNames, record: kept }).post ? null : (prePostDecision({ degraded: false, posting: true, report, names: scanNames, record: kept }) as { reason: string }).reason

test('the scan reads every registry slug and id before any post: a report naming one is refused, and ends reportRefused, which nothing offers to post', () => {
  const byId = `${plainReport}\nChecked against acme-coder as well.\n`
  const bySlug = `${plainReport}\nThe acme/coder-large draft agreed.\n`
  for (const report of [byId, bySlug]) assert.equal(refusedBy(report), 'reportRefused', report)
  // a name only the built-in table holds is found too, and so is each review-mode word, degraded among them
  assert.equal(refusedBy(`${plainReport}\nkimi-code says so.`), 'reportRefused')
  assert.equal(refusedBy(`${plainReport}\nThe tandem agreed.`), 'reportRefused')
  assert.equal(refusedBy(`${plainReport}\nThe consolidator merged two findings.`), 'reportRefused')
  assert.equal(refusedBy(`${plainReport}\nThis review is degraded.`), 'reportRefused')
})

test('the one check before any post refuses a degraded review, a missing record, and a record that did not pass, and says which', () => {
  assert.deepEqual(postGate(plainReport, scanNames, { degraded: false, record: accepted, problems: [] }), null)
  assert.equal(postGate(plainReport, scanNames, { degraded: true, record: accepted, problems: [] })?.reason, 'degraded')
  assert.deepEqual(postGate(plainReport, scanNames, { degraded: false, record: null, problems: [] }), { reason: 'reportRefused', note: 'there is no consolidation record Pit View accepted: nothing is posted' })
  assert.deepEqual(postGate(plainReport, scanNames, { degraded: false, record: accepted, problems: ['Reviewer 2\'s P1 "Retry loop never backs off" is not in the record.'] }), { reason: 'reportRefused', note: 'the consolidation record did not pass Pit View\'s check: nothing is posted' })
  assert.deepEqual(postGate(`${plainReport}\nThe tandem agreed; this one is degraded.\n`, scanNames, { degraded: false, record: accepted, problems: [] }), { reason: 'reportRefused', note: 'the report names "tandem" and "degraded": nothing is posted' })
  // a run told not to post is still checked first, so a report the check refuses is never offered for a post later
  assert.equal(prePostDecision({ degraded: false, posting: false, report: `${plainReport}\nThe tandem agreed.\n`, names: scanNames, record: accepted }).post === false && (prePostDecision({ degraded: false, posting: false, report: `${plainReport}\nThe tandem agreed.\n`, names: scanNames, record: accepted }) as { reason: string }).reason, 'reportRefused')
  assert.equal((prePostDecision({ degraded: false, posting: true, report: plainReport, names: scanNames, record: accepted, problems: ['a problem'] }) as { reason?: string }).reason, 'reportRefused')
})

// a record that dropped a P1 on the code at src/retry.ts:42
const dropped = record([
  finding({ slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'dropped', refutation: { file: 'src/retry.ts', line: 42, quote: 'await sleep(backoff(attempt))', reason: 'The loop sleeps for backoff(attempt) before each retry.' } }),
  finding({ slot: 1, summary: 'Cache key ignores the locale', original: 'P2', final: null, disposition: 'dropped', refutation: { file: 'src/cache.ts', line: 7, quote: 'const key = `${locale}:${id}`', reason: 'It is a nop.' } }),
  finding({ slot: 1, summary: 'Timeout is not configurable', original: 'P2', final: null, disposition: 'dropped', refutation: { file: 'src/config.ts', line: 3, quote: 'export const timeoutMs = read("timeoutMs")', reason: 'Always guarded by isReady().' } }),
])

test('the consolidation record never reaches a posted body: its reasons are found whatever their punctuation or emphasis, at four words or more, however short', () => {
  assert.equal(recordInText(plainReport, dropped), null)
  assert.equal(recordInText(`${plainReport}\nThe loop sleeps for backoff(attempt) before each retry.\n`, dropped), 'it repeats a reason from the consolidation record')
  // a reason the body puts in code spans and emphasis, and one with other punctuation
  assert.equal(recordInText(`${plainReport}\nThis is *always* guarded by \`isReady()\`, as noted.\n`, dropped), 'it repeats a reason from the consolidation record')
  assert.equal(recordInText(`${plainReport}\nThe loop sleeps for \`backoff(attempt)\`, before each retry!\n`, dropped), 'it repeats a reason from the consolidation record')
  // a reason of four words shorter than twelve characters is still looked for
  assert.equal(recordInText(`${plainReport}\nThe change: it is a nop.\n`, dropped), 'it repeats a reason from the consolidation record')
  for (const report of [`${plainReport}\nThe loop sleeps for backoff(attempt) before each retry.\n`, `${plainReport}\nThis is always guarded by \`isReady()\`.\n`, `${plainReport}\nIt is a nop.\n`]) assert.equal(refusedBy(report, dropped), 'reportRefused', report)
})

test('a paraphrase of a refutation is found by its file and line beside a disposition word, by a reviewer label, or by the record\'s heading or table', () => {
  // the reason in other words, but the cited line and the word dropped in one paragraph
  assert.equal(recordInText(`${plainReport}\nThe backoff at \`src/retry.ts:42\` waits first, so the retry finding was dropped.\n`, dropped), 'it cites src/retry.ts:42 beside a disposition from the consolidation record')
  assert.equal(recordInText(`${plainReport}\nretry.ts line 42 waits; that finding was not kept.\n`, dropped), 'it cites src/retry.ts:42 beside a disposition from the consolidation record')
  assert.equal(recordInText(`${plainReport}\nSee src/retry.ts#L42 for the wait. Merged into the summary.\n`, dropped), 'it cites src/retry.ts:42 beside a disposition from the consolidation record')
  // the same line cited as evidence, with no disposition near it, is an ordinary citation; another line of the file is not the refutation's
  assert.equal(recordInText(`${plainReport}\nThe wait is at src/retry.ts:42.\n\nThat finding was dropped.\n`, dropped), null)
  assert.equal(recordInText(`${plainReport}\nsrc/retry.ts:420 was dropped.\n`, dropped), null)
  for (const label of ['Reviewer 2 raised this.', 'reviewer #1 and the other agreed', 'As Reviewer two said']) assert.equal(recordInText(`${plainReport}\n${label}\n`, dropped), 'it names a reviewer by its label', label)
  assert.equal(recordInText(`${plainReport}\n## Consolidation\n\nNothing dropped.\n`, accepted), 'it holds the consolidation record\'s heading')
  assert.equal(recordInText(`${plainReport}\n| Finding | Original | Final |\n| --- | --- | --- |\n| Retry | P1 | - |\n`, accepted), 'it holds the consolidation record\'s table')
  assert.equal(recordInText(`${plainReport}\n| Finding | Disposition |\n| --- | --- |\n`, accepted), 'it holds the consolidation record\'s table')
  assert.equal(recordInText(`${plainReport}\n\`\`\`json\n{ "disposition": "dropped" }\n\`\`\`\n`, accepted), 'it holds the consolidation record')
  for (const report of [`${plainReport}\nThe backoff at src/retry.ts:42 waits first, so it was dropped.\n`, `${plainReport}\n## Consolidation\n`]) assert.equal(refusedBy(report, dropped), 'reportRefused', report)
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

// the record agrees with the report on every path that can post it: the one check before any post reads the report's own Findings headings against the record it was given
const findingsReport = (findings: string[]): string => ['Reviewed commit: `feature/retry` @ `abc1234`', '', '## Summary', '', '## Findings', '', ...findings.map((found) => `**[${found.slice(0, 2)}] ${found.slice(3)}**\n\nExplanation.\n`)].join('\n')
const keptP1 = record([finding({ slot: 1, summary: 'Retry loop never backs off', original: 'P1', final: 'P1' })])

test('the check before any post refuses a report that omits a finding the record keeps, or shows it at a lower priority, and passes one that agrees', () => {
  const facts = { degraded: false, record: keptP1, problems: [] }
  assert.equal(postGate(findingsReport(['P1 Retry loop never backs off']), scanNames, facts), null)
  // a finding the report holds that the record does not name, such as a point from the comments, is the report's own
  assert.equal(postGate(findingsReport(['P1 Retry loop never backs off', 'P2 A comment not addressed']), scanNames, facts), null)
  for (const report of [findingsReport([]), findingsReport(['P3 Retry loop never backs off']), findingsReport(['P1 Retry loop never backs off', 'P3 Retry loop never backs off'])]) {
    const refused = postGate(report, scanNames, facts)
    assert.equal(refused?.reason, 'reportRefused', report)
    assert.match(refused?.note ?? '', /^the report does not agree with the consolidation record: Reviewer 1's/, report)
  }
})

test('with the report\'s findings list, the check before any post reads the list, not the prose: a report rendered from it passes, one whose Findings section was edited after is refused, and one with no findings and a do not merge recommendation passes', () => {
  const gate = tandem.postGate
  const list = listed('P1 Retry loop never backs off')
  const report = withRenderedFindings(`${findingsReport([])}\n---\n\n- Merge recommendation: fix before merge\n`, list)
  assert.equal(gate(report, scanNames, { degraded: false, record: keptP1, problems: [], findings: list }), null)
  // a P1 stated in prose but not in the list is not one of the report's findings, so the record's P1 must still be listed
  const prose = withRenderedFindings(`${findingsReport([])}\n## Notes\n\n**[P1] Retry loop never backs off**\n`, [])
  assert.match(gate(prose, scanNames, { degraded: false, record: keptP1, problems: [], findings: [] })?.note ?? '', /^the report does not agree with the consolidation record: Reviewer 1's P1 "Retry loop never backs off" is kept in the record, but the report does not hold it/)
  // the Findings section edited after rendering
  assert.match(gate(report.replace('Explanation.', 'Edited.'), scanNames, { degraded: false, record: keptP1, problems: [], findings: list })?.note ?? '', /^the report's ## Findings section is not the one Pit View rendered from its findings list \(P1 "Retry loop never backs off"\): nothing is posted$/)
  // a review that found nothing actionable and still recommends against merging: the shape of a report that once degraded
  const empty = record([])
  const doNotMerge = withRenderedFindings(`${findingsReport([])}\n---\n\n- Merge recommendation: do not merge\n- Validation: the branch does not build; CI is red.\n`, [])
  assert.equal(gate(doNotMerge, scanNames, { degraded: false, record: empty, problems: [], findings: [] }), null)
})
