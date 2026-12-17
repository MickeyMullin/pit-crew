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

test('a draft\'s findings section must parse under the draft format: a heading in another form, no section at all, or nothing readable under a verdict that is not clean is a problem, and a clean draft is none', () => {
  const problem = (tandem as unknown as { draftFindingsProblem: (text: string, verdict: 'clean' | 'changesRequested' | null) => string | null }).draftFindingsProblem
  const cannotRead = (line: string): string => `its ## Findings section has a finding heading Pit View cannot read: "${line}"; a finding is written **[P1] Title**`
  const withFindings = (body: string, summary = '- **P1**\n  - Retry loop never backs off (src/retry.ts)'): string => `Reviewed commit: \`feature/retry\` @ \`abc1234\`\n\n## Summary\n\n${summary}\n\n## Findings\n\n${body}\n`
  // clean, in each form the format allows
  assert.equal(problem(draft(), null), null)
  assert.equal(problem(draft(), 'clean'), null)
  assert.equal(problem(withFindings('No actionable findings.', 'No actionable findings.'), null), null)
  assert.equal(problem(`${withFindings('No actionable findings.', 'No actionable findings.')}\n---\n\n- Merge recommendation: approve\n`, null), null)
  // findings that parse, with explanations, citations, and a later section that mentions a priority in prose
  assert.equal(problem(`${draft(['P1 Retry loop never backs off', 'P3 Typo in a log line'])}\n- [/src/P1.ts#L3](https://example.test/src/P1.ts#L3)\n\n## Notes\n\nThe P2 risk in the parser is the P1 above, seen from the caller.\n`, 'changesRequested'), null)
  // a heading in another form, alone or beside one that parses
  for (const line of ['### [P1] Retry loop never backs off', '**P1: Retry loop never backs off**', '**[P1]** Retry loop never backs off', '- [P1] Retry loop never backs off', '1. **[P1] Retry loop never backs off**', '[P1] Retry loop never backs off', '**Retry loop never backs off** (P1)', 'P1 - Retry loop never backs off']) {
    assert.equal(problem(withFindings(`${line}\n\nExplanation.`), null), cannotRead(line), line)
    assert.equal(problem(withFindings(`**[P2] Timeout is not configurable**\n\nExplanation.\n\n${line}\n\nExplanation.`), null), cannotRead(line), line)
  }
  // a rule before the closing notes hides nothing: a heading in another form after it is still read
  assert.equal(problem(withFindings('No actionable findings.\n\n---\n\n### [P1] Retry loop never backs off', 'No actionable findings.'), null), cannotRead('### [P1] Retry loop never backs off'))
  assert.equal(problem('Reviewed commit: `feature/retry` @ `abc1234`\n\n## Summary\n\nNo actionable findings.\n', null), 'the draft has no ## Findings section')
  // nothing readable, under a verdict that is not clean
  const notClean = 'its ## Findings section holds no finding Pit View can read, but the draft is not clean'
  assert.equal(problem(withFindings('The retry loop never backs off, which is a P1.'), null), `${notClean}: its ## Findings section does not say No actionable findings.`)
  assert.equal(problem(withFindings(''), null), `${notClean}: its ## Summary does not say No actionable findings.`)
  assert.equal(problem(`${withFindings('No actionable findings.', 'No actionable findings.')}\n---\n\n- Merge recommendation: fix before merge\n`, null), `${notClean}: its merge recommendation is "fix before merge"`)
  assert.equal(problem(`${withFindings('No actionable findings.', 'No actionable findings.')}\n---\n\n- Merge recommendation: do not merge\n`, null), `${notClean}: its merge recommendation is "do not merge"`)
  assert.equal(problem(draft(), 'changesRequested'), `${notClean}: its result.json gives the verdict changesRequested`)
})

test('a finding marker anywhere in a draft, in any section, that is not a finding the parser read makes the draft invalid; a priority named in prose, a Summary\'s priority labels, and a Summary line for a finding that was read do not', () => {
  const problem = (tandem as unknown as { draftFindingsProblem: (text: string, verdict: 'clean' | 'changesRequested' | null) => string | null }).draftFindingsProblem
  const unread = (line: string): string => `the draft has a finding heading outside its ## Findings section that Pit View did not read: "${line}"; every finding is written **[P1] Title** under ## Findings`
  const p3 = draft(['P3 Typo in a log line'])
  // a valid P3 under ## Findings, then a level-two heading that ends the section
  assert.equal(problem(`${p3}\n## [P1] Data loss\n\nThe sync drops rows on retry.\n`, null), unread('## [P1] Data loss'))
  // the same marker, and the other marker forms, in a later section
  for (const line of ['## [P1] Data loss', '### [P2] Data loss', '**P1: Data loss**', '- [P1] Data loss', '#### P0 Data loss']) {
    assert.equal(problem(`${p3}\n## Notes\n\n${line}\n\nThe sync drops rows on retry.\n`, null), unread(line), line)
    assert.equal(problem(`${p3}\n## Comments check\n\n${line}\n\n---\n\n- Merge recommendation: approve\n`, null), unread(line), line)
  }
  // above the Findings section too
  assert.equal(problem(p3.replace('## Findings', '### [P1] Data loss\n\n## Findings'), null), unread('### [P1] Data loss'))
  // a clean draft that names priorities in prose stays valid
  assert.equal(problem(`${draft()}\n---\n\nNothing in this change rises to P1 or P2; the P3-level polish is not worth a finding.\n\n- Merge recommendation: approve\n`, null), null)
  // the Summary's priority labels, and a Summary line naming a finding the parser read, are not unread markers
  const labeled = `Reviewed commit: \`feature/retry\` @ \`abc1234\`\n\n## Summary\n\n- **P1**\n  - Retry loop never backs off (src/retry.ts)\n- **P3:**\n  - Typo in a log line (src/log.ts)\n\n## Findings\n\n**[P1] Retry loop never backs off**\n\nExplanation.\n\n**[P3] Typo in a log line**\n\nExplanation.\n`
  assert.equal(problem(labeled, 'changesRequested'), null)
  assert.equal(problem(draft(['P1 Retry loop never backs off', 'P3 Typo in a log line']), 'changesRequested'), null)
  // a Summary line naming a finding at another priority than the one read is not that finding
  assert.equal(problem(draft(['P3 Typo in a log line']).replace('- P3 Typo in a log line', '- P1 Typo in a log line'), null), unread('- P1 Typo in a log line'))
})

test('outside its ## Findings section a draft\'s own finding heading is never read, so it always makes the draft invalid, and any other marker stands only as a Summary priority label or as a read finding\'s exact title at its priority', () => {
  const problem = (tandem as unknown as { draftFindingsProblem: (text: string, verdict: 'clean' | 'changesRequested' | null) => string | null }).draftFindingsProblem
  const unread = (line: string): string => `the draft has a finding heading outside its ## Findings section that Pit View did not read: "${line}"; every finding is written **[P1] Title** under ## Findings`
  // a valid P3 under ## Findings, then the format's own heading for a P1 under ## Notes, which draftFindings never reads
  const p3 = draft(['P3 Typo in a log line'])
  assert.equal(problem(`${p3}\n## Notes\n\n**[P1] Data loss**\n\nThe sync drops rows on retry.\n`, null), unread('**[P1] Data loss**'))
  // the same heading in the Summary, even when it repeats a finding that was read
  const nullCheck = draft(['P1 Null check missing'])
  assert.equal(problem(nullCheck.replace('- P1 Null check missing', '**[P1] Null check missing**'), 'changesRequested'), unread('**[P1] Null check missing**'))
  // a marker whose title only contains a read finding's title is not that finding, in a later section or in the Summary
  assert.equal(problem(`${nullCheck}\n## Notes\n\n- [P1] Null check missing in parser\n`, 'changesRequested'), unread('- [P1] Null check missing in parser'))
  assert.equal(problem(nullCheck.replace('- P1 Null check missing', '- P1 Null check missing in parser'), 'changesRequested'), unread('- P1 Null check missing in parser'))
  // a priority label counts as one only in the Summary
  assert.equal(problem(`${nullCheck}\n## Notes\n\n- **P1**\n`, 'changesRequested'), unread('- **P1**'))
  // guards: a Summary line that names a read finding exactly, with or without Markdown around its priority, and the Summary's priority label, stay valid
  assert.equal(problem(nullCheck, 'changesRequested'), null)
  assert.equal(problem(nullCheck.replace('- P1 Null check missing', '- **[P1]** Null  check MISSING'), 'changesRequested'), null)
  assert.equal(problem(nullCheck.replace('- P1 Null check missing', '- **P1**\n  - Null check missing (src/parser.ts)'), 'changesRequested'), null)
})

test('a draft line is read the same way by the parser and by every scan: an indented, tab-indented, or blockquoted finding heading under ## Findings is read, so the record check requires it, and the same heading elsewhere makes the draft invalid', async () => {
  const problem = (tandem as unknown as { draftFindingsProblem: (text: string, verdict: 'clean' | 'changesRequested' | null) => string | null }).draftFindingsProblem
  const unread = (line: string): string => `the draft has a finding heading outside its ## Findings section that Pit View did not read: "${line}"; every finding is written **[P1] Title** under ## Findings`
  const p3 = draft(['P3 Typo in a log line'])
  for (const heading of ['  **[P1] Data loss**', '\t**[P1] Data loss**', '> **[P1] Data loss**', '  **[P1] Data loss**  ']) {
    // a valid P3 under ## Findings, then the P1 written off the left margin in the same section
    const text = `${p3}\n${heading}\n\nThe sync drops rows on retry.\n`
    assert.deepEqual(draftFindings(text), [{ priority: 'P3', summary: 'Typo in a log line' }, { priority: 'P1', summary: 'Data loss' }], JSON.stringify(heading))
    assert.equal(problem(text, 'changesRequested'), null, JSON.stringify(heading))
    // the record check then requires the P1: a record holding only the P3 is not accepted
    const raised = [{ slot: 1, findings: draftFindings(text) }]
    const onlyP3 = record([finding({ slot: 1, summary: 'Typo in a log line', original: 'P3', final: 'P3' })])
    assert.deepEqual((await checkRecord(onlyP3, raised, files())).problems, ['Reviewer 1\'s P1 "Data loss" is not in the record.'], JSON.stringify(heading))
    // the same heading outside ## Findings is never read, so it makes the draft invalid
    assert.equal(problem(`${p3}\n## Notes\n\n${heading}\n\nThe sync drops rows on retry.\n`, null), unread('**[P1] Data loss**'), JSON.stringify(heading))
  }
  // a heading in another form, indented or quoted under ## Findings, is still one Pit View cannot read
  assert.equal(problem(`${p3}\n> - [P1] Data loss\n`, null), 'its ## Findings section has a finding heading Pit View cannot read: "- [P1] Data loss"; a finding is written **[P1] Title**')
  // the consolidated report is read the same way, so an indented finding the record keeps is one the report holds
  const kept = record([finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: 'P2' })])
  assert.deepEqual(tandem.reportDisagreements(kept, '## Summary\n\n- **P2**\n  - Timeout is not configurable (src/config.ts)\n\n## Findings\n\n  **[P2] Timeout is not configurable**\n'), [])
  // guards: drafts that were valid stay valid, and read the same findings
  assert.equal(problem(p3, 'changesRequested'), null)
  assert.equal(problem(draft(['P1 Retry loop never backs off', 'P3 Typo in a log line']), 'changesRequested'), null)
  assert.deepEqual(draftFindings(draft(['P1 Retry loop never backs off'])), [{ priority: 'P1', summary: 'Retry loop never backs off' }])
  assert.equal(problem(`${draft()}\n---\n\n> Nothing here rises to P1.\n\n- Merge recommendation: approve\n`, null), null)
})

// the checks a reviewer's draft must pass, as an attempt is judged: whether the draft is accepted, and the findings the record check then requires
const draftAccepted = (text: string): boolean => validateDraft(text, pin).ok && (tandem as unknown as { draftFindingsProblem: (text: string, verdict: null) => string | null }).draftFindingsProblem(text, null) === null
const readsP1 = (text: string): boolean => draftFindings(text).some((found) => found.priority === 'P1' && found.summary === 'Data loss')

test('deny by default: the four drafts the recheck found, each hiding a P1 from the parser, are either read in full or invalid, never accepted with the P1 unread', () => {
  const problem = (tandem as unknown as { draftFindingsProblem: (text: string, verdict: null) => string | null }).draftFindingsProblem
  const cannotRead = (line: string): string => `its ## Findings section has a finding heading Pit View cannot read: "${line}"; a finding is written **[P1] Title**`
  // the recheck's drafts verbatim, but for the line that differs
  const recheck = (line: string): string => `Reviewed commit: 62caa4ea88ab1c3030c326b59a5d06d21f22ccf8\n\n## Findings\n\n**[P3] Typo in a log line**\n\nThe log says recieve instead of receive.\n\n${line}\n\nThe sync drops rows on retry.\n\n## Summary\n\nTwo findings.\n\n- Merge recommendation: approve\n`
  const both = [{ priority: 'P3', summary: 'Typo in a log line' }, { priority: 'P1', summary: 'Data loss' }]
  // a zero-width space before the heading, and between its bold markers and its bracket, is removed, so the heading is read
  for (const line of ['\u200b**[P1] Data loss**', '**\u200b[P1] Data loss**']) {
    assert.deepEqual(draftFindings(recheck(line)), both, JSON.stringify(line))
    assert.equal(problem(recheck(line), null), null, JSON.stringify(line))
  }
  // lenticular brackets, which NFKC leaves as they are, and a blockquote after a list marker, are markers the parser does not read
  for (const line of ['**\u3010P1\u3011 Data loss**', '- > **[P1] Data loss**']) {
    assert.equal(problem(recheck(line), null), cannotRead(line), JSON.stringify(line))
    assert.ok(!draftAccepted(recheck(line)), JSON.stringify(line))
  }
})

test('deny by default: every line is normalized once, for the parser and every scan, and any line whose marker core opens with a priority is a finding the parser read or makes the draft invalid, a fenced line included', () => {
  const problem = (tandem as unknown as { draftFindingsProblem: (text: string, verdict: null) => string | null }).draftFindingsProblem
  const cannotRead = (line: string): string => `its ## Findings section has a finding heading Pit View cannot read: "${line}"; a finding is written **[P1] Title**`
  const unread = (line: string): string => `the draft has a finding heading outside its ## Findings section that Pit View did not read: "${line}"; every finding is written **[P1] Title** under ## Findings`
  const p3 = draft(['P3 Typo in a log line'])
  const inFindings = (line: string): string => `${p3}\n${line}\n\nThe sync drops rows on retry.\n`
  const inNotes = (line: string): string => `${p3}\n## Notes\n\n${line}\n\nThe sync drops rows on retry.\n`
  // invisible format characters, a non-breaking space, a tab, and full-width brackets and letters are normalized away, so the heading is read under ## Findings and is the format's own heading, never read, elsewhere
  for (const line of ['\ufeff**[P1] Data loss**', '\u2060**[P1] Data loss**', '**\u2060[P1] Data loss**', '**[P1] Data loss\u200b**', '\u00a0\u00a0**[P1] Data loss**', '\u3000**[P1] Data loss**', '\t**[P1] Data loss**', '\u3164**[P1] Data loss**', '**\u034f[P1] Data loss**', '**\uff3b\uff30\uff11\uff3d Data loss**']) {
    assert.deepEqual(draftFindings(inFindings(line)), [{ priority: 'P3', summary: 'Typo in a log line' }, { priority: 'P1', summary: 'Data loss' }], JSON.stringify(line))
    assert.equal(problem(inFindings(line), null), null, JSON.stringify(line))
    assert.equal(problem(inNotes(line), null), unread('**[P1] Data loss**'), JSON.stringify(line))
  }
  // a numbered list item, a heading, a lowercase priority, a priority after a mark or an HTML comment's opening, and a priority set off by punctuation at the end of a line are markers in other forms
  for (const line of ['1. **[P1] Data loss**', '1) **[P1] Data loss**', '### P1: Data loss', '**[p1] Data loss**', 'p1: Data loss', '*\u0301*[P1] Data loss**', '<!-- P1 Data loss -->', '\u{1f534} P1 Data loss', 'Data loss (P1)', '**Data loss** \u3010P1\u3011', '__Data loss__\u200b: p1']) {
    // the line as the problem shows it, normalized
    const shown = line.normalize('NFKC').replace(/\u200b/g, '')
    assert.equal(problem(inFindings(line), null), cannotRead(shown), JSON.stringify(line))
    assert.equal(problem(inNotes(line), null), unread(shown), JSON.stringify(line))
  }
  // a fenced line is read like any other: a marker in a fence that is not the format's heading makes the draft invalid, and the format's heading in a fence is read
  assert.equal(problem(inFindings('```text\nP1: Data loss\n```'), null), cannotRead('P1: Data loss'))
  assert.equal(problem(inNotes('```\n**[P1] Data loss**\n```'), null), unread('**[P1] Data loss**'))
  assert.ok(readsP1(inFindings('```\n**[P1] Data loss**\n```')))
  // guards: a priority named mid-sentence is no marker, in the findings or in a later section, and a Summary's priority label stands
  assert.equal(problem(inFindings('This is not a P1, since the retry is idempotent.'), null), null)
  assert.equal(problem(`${p3}\n## Notes\n\nThis is not a P1.\n\nData loss would be a P0 if it shipped.\n`, null), null)
  assert.equal(problem(draft(['P1 Retry loop never backs off']).replace('- P1 Retry loop never backs off', '- **P1**\n  - Retry loop never backs off (src/retry.ts)'), null), null)
  assert.equal(problem(p3, null), null)
})

test('deny by default, as a property: a P1 heading behind any prefix of invisible characters, spaces, tabs, quotes, list markup, headings, or brackets, or any two of them, is read or makes the draft invalid, never accepted unread', () => {
  const prefixes = ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u00ad', '\u034f', '\u3164', ' ', '   ', '\u00a0', '\u2003', '\u3000', '\t', '>', '> ', '-', '- ', '*', '* ', '+ ', '1.', '1. ', '1) ', '#', '# ', '### ', '\u3010', '<!-- ', '\u0301']
  const combined = [...prefixes, ...prefixes.flatMap((first) => prefixes.map((second) => first + second))]
  const p3 = draft(['P3 Typo in a log line'])
  const hidden: string[] = []
  for (const prefix of combined) {
    const placed = [
      `${p3}\n${prefix}**[P1] Data loss**\n\nThe sync drops rows on retry.\n`,
      `${p3}\n**${prefix}[P1] Data loss**\n\nThe sync drops rows on retry.\n`,
      `${p3}\n## Notes\n\n${prefix}**[P1] Data loss**\n\nThe sync drops rows on retry.\n`,
    ]
    for (const text of placed) if (draftAccepted(text) && !readsP1(text)) hidden.push(JSON.stringify(text.slice(p3.length)))
  }
  assert.deepEqual(hidden, [])
})

// a reviewer's plausible drift from the draft format: each form either has its finding read or makes the draft invalid, never accepted with the finding unread
const drift = {
  problem: (tandem as unknown as { draftFindingsProblem: (text: string, verdict: 'clean' | 'changesRequested' | null) => string | null }).draftFindingsProblem,
  cannotRead: (line: string): string => `its ## Findings section has a finding heading Pit View cannot read: "${line}"; a finding is written **[P1] Title**`,
  unread: (line: string): string => `the draft has a finding heading outside its ## Findings section that Pit View did not read: "${line}"; every finding is written **[P1] Title** under ## Findings`,
  inFindings: (line: string): string => `${draft(['P3 Typo in a log line'])}\n${line}\n\nThe sync drops rows on retry.\n`,
  inNotes: (line: string): string => `${draft(['P3 Typo in a log line'])}\n## Notes\n\n${line}\n\nThe sync drops rows on retry.\n`,
}

test('drift: a priority spelled Priority 1, Priority: 1, P-1, or P 1, in any case, at the start of a line\'s marker core is a finding marker, the same as P1', () => {
  for (const line of ['Priority 1 Data loss', 'Priority 1: Data loss', '**Priority 1: Data loss**', 'priority: 1 - Data loss', 'PRIORITY 1 Data loss', 'P-1 Data loss', 'p-1: Data loss', '**[P-1] Data loss**', 'P 1 Data loss', '**[P 1] Data loss**', '- p 1: Data loss']) {
    assert.equal(drift.problem(drift.inFindings(line), null), drift.cannotRead(line), JSON.stringify(line))
    assert.equal(drift.problem(drift.inNotes(line), null), drift.unread(line), JSON.stringify(line))
    assert.ok(!draftAccepted(drift.inFindings(line)) && !draftAccepted(drift.inNotes(line)), JSON.stringify(line))
  }
  // guards: a Summary's priority label and a Summary line for a read finding in these spellings stand, and a word that only starts with p is no marker
  const p1 = draft(['P1 Retry loop never backs off'])
  assert.equal(drift.problem(p1.replace('- P1 Retry loop never backs off', '- **Priority 1**\n  - Retry loop never backs off (src/retry.ts)'), 'changesRequested'), null)
  assert.equal(drift.problem(p1.replace('- P1 Retry loop never backs off', '- P-1: Retry loop never backs off'), 'changesRequested'), null)
  assert.equal(drift.problem(drift.inFindings('Priorities 1 and 2 of the plan are unaffected.'), null), null)
  assert.equal(drift.problem(drift.inFindings('P3-level polish is left for later.'), null), null)
})

test('drift: a bracketed priority, [P0] to [P3] or (P1), anywhere in a line makes it a finding marker, and a priority named in prose without brackets does not', () => {
  for (const line of ['Note: **[P1] Data loss**', 'See **[P1] Data loss**', '- Note: **[P1] Data loss**', 'Finding: **[P1] Data loss**', '<b>[P1]</b> Data loss', '<b>[P1] Data loss</b>', 'The sync drops rows (P1) on retry.', 'Raised as [p0] in the last round']) {
    assert.equal(drift.problem(drift.inFindings(line), null), drift.cannotRead(line), JSON.stringify(line))
    assert.equal(drift.problem(drift.inNotes(line), null), drift.unread(line), JSON.stringify(line))
    assert.ok(!draftAccepted(drift.inFindings(line)) && !draftAccepted(drift.inNotes(line)), JSON.stringify(line))
  }
  // guards: a priority in prose without brackets, and a citation link to a file named for a priority, stay allowed
  assert.equal(drift.problem(drift.inFindings('This is not a P1, since the retry is idempotent.'), null), null)
  assert.equal(drift.problem(drift.inNotes('This is not a P1; data loss would be a P0 if it shipped.'), null), null)
  assert.equal(drift.problem(drift.inFindings('- [/src/P1.ts#L3](https://example.test/src/P1.ts#L3) (the P1 handler)'), null), null)
})

test('drift: text after the ## Findings heading on its line is read as a line of the section, and a ## Finding heading is a Findings heading', async () => {
  const both = [{ priority: 'P1', summary: 'Data loss' }, { priority: 'P3', summary: 'Typo in a log line' }]
  const headed = (heading: string): string => `Reviewed commit: \`feature/retry\` @ \`abc1234\`\n\n## Summary\n\n- **P1**\n  - Data loss (src/sync.ts)\n- **P3**\n  - Typo in a log line (src/log.ts)\n\n${heading}\n\nThe sync drops rows on retry.\n\n**[P3] Typo in a log line**\n\nExplanation.\n`
  for (const heading of ['## Findings: **[P1] Data loss**', '## Findings **[P1] Data loss**', '## Finding: **[P1] Data loss**', '## Findings\u2028**[P1] Data loss**']) {
    const text = headed(heading)
    assert.deepEqual(draftFindings(text), both, JSON.stringify(heading))
    assert.equal(drift.problem(text, 'changesRequested'), null, JSON.stringify(heading))
    // the record check then requires the P1
    const onlyP3 = record([finding({ slot: 1, summary: 'Typo in a log line', original: 'P3', final: 'P3' })])
    assert.deepEqual((await checkRecord(onlyP3, [{ slot: 1, findings: draftFindings(text) }], files())).problems, ['Reviewer 1\'s P1 "Data loss" is not in the record.'], JSON.stringify(heading))
  }
  // a ## Finding heading alone is the Findings heading
  const singular = headed('## Finding\n\n**[P1] Data loss**')
  assert.deepEqual(draftFindings(singular), both)
  assert.equal(drift.problem(singular, 'changesRequested'), null)
  // a heading line in another form after it is still a marker Pit View cannot read
  assert.equal(drift.problem(headed('## Findings: P1 - Data loss'), 'changesRequested'), drift.cannotRead('P1 - Data loss'))
  // a second Findings heading carrying a finding, after the first section, is never read, so the draft is invalid
  for (const heading of ['## Finding: **[P1] Data loss**', '## Findings: **[P1] Data loss**']) {
    assert.ok(!draftAccepted(`${draft(['P3 Typo in a log line'])}\n${heading}\n\nThe sync drops rows on retry.\n`), JSON.stringify(heading))
  }
  // guards: a clean draft whose heading line says No actionable findings. stays clean, and a plain ## Findings heading reads as before
  assert.equal(drift.problem('Reviewed commit: `feature/retry` @ `abc1234`\n\n## Summary\n\nNo actionable findings.\n\n## Findings: No actionable findings.\n', null), null)
  assert.deepEqual(draftFindings(headed('## Findings\n\n**[P1] Data loss**')), both)
})

test('drift guards: a draft in the review-pr format with two findings and a Summary stays valid with both findings read, and every earlier valid fixture reads as before', () => {
  const reviewPr = [
    'Reviewed commit: `feature/retry` @ `abc1234`',
    '',
    '## Summary',
    '',
    '- **P1**',
    '  - Retry loop never backs off (src/retry.ts, src/sync.ts)',
    '- **P2**',
    '  - Timeout is not configurable (src/config.ts)',
    '',
    '## Findings',
    '',
    '**[P1] Retry loop never backs off**',
    '',
    'When the upstream returns 503, the loop retries at once, so a short outage becomes a burst of requests. Sleep for backoff(attempt) before each retry. The burst on its own is not a P0, since requests are capped.',
    '',
    '- [/src/retry.ts#L40-L52](https://example.test/blob/abc1234/src/retry.ts#L40-L52)',
    '- [/src/sync.ts#L7](https://example.test/blob/abc1234/src/sync.ts#L7) (the caller that loops)',
    '',
    '**[P2] Timeout is not configurable**',
    '',
    'The timeout is fixed at 30 seconds; this is not a P1, since the default suits every caller today.',
    '',
    '- [/src/config.ts#L75-L77](https://example.test/blob/abc1234/src/config.ts#L75-L77)',
    '',
    '---',
    '',
    '- Merge recommendation: fix before merge',
    '- Validation: ran the unit tests locally; CI not inspected.',
    '',
  ].join('\n')
  assert.deepEqual(validateDraft(reviewPr, pin), { ok: true })
  assert.deepEqual(draftFindings(reviewPr), [{ priority: 'P1', summary: 'Retry loop never backs off' }, { priority: 'P2', summary: 'Timeout is not configurable' }])
  assert.equal(drift.problem(reviewPr, 'changesRequested'), null)
  assert.equal(drift.problem(reviewPr, null), null)
  // the earlier fixtures
  assert.equal(drift.problem(draft(['P1 Retry loop never backs off', 'P2 Timeout is not configurable', 'P3 Typo in a log line']), 'changesRequested'), null)
  assert.equal(drift.problem(draft(), null), null)
  assert.equal(drift.problem(`${draft(['P1 Retry loop never backs off', 'P3 Typo in a log line'])}\n- [/src/P1.ts#L3](https://example.test/src/P1.ts#L3)\n\n## Notes\n\nThe P2 risk in the parser is the P1 above, seen from the caller.\n`, 'changesRequested'), null)
})

// a re-review draft with one P3 read, whose closing notes after the rule hold the given lines between its merge recommendation and its validation line
const closingNotes = (lines: string[], after = ''): string => `${draft(['P3 Typo in a log line'])}\n---\n\n- Merge recommendation: approve\n${lines.join('\n')}\n- Validation: ran the unit tests locally; CI not inspected.\n${after}`

test('the closing notes\' Previous findings bullet and every line nested under it cite an earlier review\'s findings, so a bracketed priority there is no finding marker and the draft stays valid with only its own findings read', () => {
  const p3 = [{ priority: 'P3', summary: 'Typo in a log line' }]
  const shapes = {
    'a bracketed priority opening the cited finding': ['- Previous findings (`1a2b3c4d5`): [P2] a saved filter is not restored on reload: resolved. The loader now reads it from the query string first.'],
    'a parenthesized priority after the cited finding': ['- Previous findings (reviewed `9f8e7d6c5`): the retry counter cleared by a later success (P2) is resolved: the counter now resets only on an explicit reset.'],
    'a nested sub-bullet in the draft format\'s heading form': ['- Previous findings (`1a2b3c4d5`):', '  - **[P1] Query on `legacy_total`, a column absent from the schema**: resolved. The query now reads `order_total`, which the schema defines.'],
    'three nested sub-bullets at P1, P2, and P3': ['- Previous findings (`1a2b3c4d5`):', '  - [P1] Data loss on retry: resolved.', '  - **[P2] Timeout is not configurable**: partially resolved. The setting exists but is not read.', '  - (P3) Typo in a log line: unresolved.'],
  }
  for (const [shape, lines] of Object.entries(shapes)) {
    const text = closingNotes(lines)
    assert.equal(drift.problem(text, null), null, shape)
    assert.ok(draftAccepted(text), shape)
    assert.deepEqual(draftFindings(text), p3, shape)
  }
  // a continuation line nested under a sub-bullet, and a quoted closing block, are cited too
  assert.equal(drift.problem(closingNotes(['- Previous findings (`1a2b3c4d5`):', '  - [P1] Data loss on retry: resolved.', '', '    The sync now keeps the batch until the write returns, as the earlier (P1) asked.']), null), null)
  assert.equal(drift.problem(closingNotes(['> - Previous findings (`1a2b3c4d5`):', '>   - [P1] Data loss on retry: resolved.']), null), null)
  // the block ends at a list item at the bullet's own indent, a heading, a rule, or a paragraph not indented under it, and the marker past it is the one named
  const block = shapes['a nested sub-bullet in the draft format\'s heading form']
  assert.equal(drift.problem(closingNotes([...block, '- [P1] Data loss']), null), drift.cannotRead('- [P1] Data loss'))
  assert.equal(drift.problem(closingNotes(block, '\n## Notes\n\n**[P1] Data loss**\n'), null), drift.unread('**[P1] Data loss**'))
  assert.equal(drift.problem(closingNotes([...block, '', '---', '', '  - [P1] Data loss']), null), drift.cannotRead('- [P1] Data loss'))
  assert.equal(drift.problem(closingNotes([...block, '', '[P1] Data loss on retry is back.']), null), drift.cannotRead('[P1] Data loss on retry is back.'))
})

test('guards: past the Previous findings bullet\'s nested lines, and in the findings themselves, a finding marker still makes the draft invalid', () => {
  const block = ['- Previous findings (`1a2b3c4d5`):', '  - **[P1] Query on `legacy_total`, a column absent from the schema**: resolved.']
  // a list item at the bullet's own indent right after the block, a finding heading under a ## Notes heading after it, one past a rule, and a paragraph not indented under it
  for (const text of [closingNotes([...block, '- [P1] Data loss']), closingNotes(block, '\n## Notes\n\n**[P1] Data loss**\n'), closingNotes([...block, '', '---', '', '  - [P1] Data loss']), closingNotes([...block, '', '[P1] Data loss on retry is back.'])]) {
    assert.notEqual(drift.problem(text, null), null, text)
    assert.ok(!draftAccepted(text), text)
  }
  // a Previous findings bullet among the findings themselves, before the closing rule, is scanned as before
  const inFindings = drift.inFindings('- Previous findings (`1a2b3c4d5`): [P1] Data loss: resolved.')
  assert.equal(drift.problem(inFindings, null), drift.cannotRead('- Previous findings (`1a2b3c4d5`): [P1] Data loss: resolved.'))
  // a bullet that only mentions previous findings later in its text opens no block
  assert.equal(drift.problem(closingNotes(['- Notes on previous findings:', '  - [P1] Data loss: resolved.']), null), drift.cannotRead('- [P1] Data loss: resolved.'))
})

test('the consolidated report is read under the same normalization, so it cannot hide a finding from the record check or from its result.json', () => {
  const kept = record([finding({ slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: 'P2' })])
  assert.deepEqual(tandem.reportDisagreements(kept, '## Summary\n\n- **P2**\n  - Timeout is not configurable (src/config.ts)\n\n## Findings\n\n\u200b**[P2] Timeout is not configurable**\n'), [])
  // a P1 behind a word joiner is one of the report's findings, so a clean result.json beside it disagrees
  assert.equal(tandem.resultReportDisagreement('## Findings\n\n\u2060**[P1] Data loss**\n\nThe sync drops rows on retry.\n', { findings: [], verdict: 'clean' }), 'The result.json beside the report lists other findings than the report: the report holds P1 "Data loss", and the result.json lists none.')
  // guard: a heading the parser cannot read is not held by the report, so a record that keeps it is a problem
  const keptP1 = record([finding({ slot: 1, summary: 'Data loss', original: 'P1', final: 'P1' })])
  assert.deepEqual(tandem.reportDisagreements(keptP1, '## Findings\n\n**\u3010P1\u3011 Data loss**\n'), ['Reviewer 1\'s P1 "Data loss" is kept in the record, but the report does not hold it.'])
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
