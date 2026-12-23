// test/tandem-design.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// the design says what the code does (section 8 of DESIGN.md, Launching runs, Tandem, and the result schema's notPostedReason)
test('the design states the not-posted order the conductor applies, the Stop wait it keeps, and exactly what the record scan finds', async () => {
  const design = await readFile(new URL('../DESIGN.md', import.meta.url), 'utf8')
  assert.ok(!design.includes('which wins over every other reason'), 'noPost does not win over a review in tandem\'s own checks')
  assert.ok(design.includes('`noPost` (run with `--no-post`; for a review in tandem, a consolidation record that fails its check stops the run as `needsInput` with this field null, then `degraded`, then `noPost`, and only a run allowed to post runs `postGate` and can end `reportRefused`'))
  assert.ok(!design.includes('It waits less than the launcher\'s own 10 seconds'))
  assert.match(design, /sends SIGKILL again every second to any group still there, for up to 30 seconds more/)
  assert.ok(!design.includes('The record never leaves'))
  assert.match(design, /The check before an automatic post scans the body only for genuine structural leaks \(`recordInText` in `src\/tandem\.ts`\): the record's verbatim schema string \(`pit-view\/consolidation@1`\) and a reviewer by its slot label/)
})

test('the design says a reviewer\'s findings are the list in its result.json, which Pit View renders the draft from, that a missing or unstructured list fails the attempt, and that prose is only flagged', async () => {
  const design = await readFile(new URL('../DESIGN.md', import.meta.url), 'utf8')
  const bullet = design.slice(design.indexOf('  - **One retry, then degraded.**'), design.indexOf('  - **One consolidator.**'))
  assert.match(bullet, /its `result\.json` lists its findings as data \(`reviewerFindingsIn`, Structured findings, above\)/)
  assert.match(bullet, /The reviewer's findings are that list and nothing else: the draft's prose is never read for them\./)
  assert.match(bullet, /so a draft with no list is never taken for a draft with no findings; an empty list is a draft with no findings, whatever its merge recommendation says/)
  assert.match(bullet, /Pit View rewrites its draft with the `## Findings` section rendered from the list/)
  assert.ok(!bullet.includes('draftFindingsProblem'), 'the prose parse no longer judges a draft')
  assert.ok(!bullet.includes('resultDisagrees'), 'a result.json is no longer compared with the draft\'s prose')
  assert.match(design.slice(design.indexOf('  - **Retry.**')), /^ {2}- \*\*Retry\.\*\*[^\n]*copied in with the `result\.json` beside it and checked again, its findings list included/)
})

test('the design states structured findings: the required list, rendering, the prose flag, the marker scan, and old reports still loading', async () => {
  const design = await readFile(new URL('../DESIGN.md', import.meta.url), 'utf8')
  const section = design.slice(design.indexOf('- **Structured findings** (`src/findings.ts`)'), design.indexOf('- **Stopping to say so is a failure, not a question**'))
  assert.match(section, /A `review-pr` result with no `findings` key fails the run as `noResult`/)
  assert.match(section, /An empty list is valid whatever the closing notes recommend: a review that found nothing actionable and still recommends `do not merge` is accepted/)
  assert.match(section, /`withRenderedFindings` replaces the text's `## Findings` section/)
  assert.match(section, /Prose is ignored for findings, and flagged\.\*\* `unlistedFindings`/)
  assert.match(section, /The scan changes nothing about the run/)
  assert.match(section, /written `P1`, `P-1`, `P 1`, `Priority 1`, or `Priority: 1`, in any case/)
  assert.match(section, /Reports in the old format still load\.\*\*/)
  assert.match(section, /The check before a single run posts\*\* \(`src\/findingscheck\.ts`\)\. A single review posts its own report from inside its process, so Pit View checks the list before that post rather than after it\./)
  assert.match(section, /otherwise the run fails as `badResult` \(`it posted a report its findings check did not cover: \.\.\.`\), though its post landed/)
  assert.match(section, /judged before anything else reads the result, so a run whose post a permission check refused/)
  assert.match(section, /The verdict and the form of a post follow from the list too \(`listVerdict`/)
  assert.match(section, /The launcher carries `ignored` to the run's advisory when the run settles/)
  assert.match(section, /keeps both: the judgment's note first, so its kind still leads, then ` · advisory: `/)
})

test('the design states that findings are advice, the four grounds for setting one aside, and that each one set aside is shown to the owner', async () => {
  const design = await readFile(new URL('../DESIGN.md', import.meta.url), 'utf8')
  const bullet = design.slice(design.indexOf('  - **Findings are advice.**'), design.indexOf('  - **The check before any post.**'))
  for (const basis of ['`refuted`', '`outOfDate`', '`ownerInstruction`', '`relatedProcess`']) assert.ok(bullet.includes(basis), basis)
  assert.match(bullet, /Every finding set aside is shown to the owner: `setAsideLines` gives one line for each/)
  const record = design.slice(design.indexOf('  - **The record check, which the model cannot waive.**'), design.indexOf('  - **Findings are advice.**'))
  assert.match(record, /Every entry must carry its advice, and it must fit the entry/)
  assert.match(record, /The record must then agree with the report's findings list \(`reportDisagreements`\)/)
  assert.ok(!record.includes('resultReportDisagreement'), 'the consolidator\'s result.json is the list, not a copy compared with the prose')
})
