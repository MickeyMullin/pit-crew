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

test('the design says a reviewer draft whose findings cannot be read is invalid, never a draft with no findings, and that an unreadable result.json is invalid too', async () => {
  const design = await readFile(new URL('../DESIGN.md', import.meta.url), 'utf8')
  const bullet = design.slice(design.indexOf('  - **One retry, then degraded.**'), design.indexOf('  - **One consolidator.**'))
  assert.match(bullet, /its `## Findings` section parses under the draft format \(`draftFindingsProblem`\)/)
  assert.match(bullet, /a draft whose findings cannot be read is not a draft with no findings/)
  assert.match(bullet, /The check is deny by default: a line is a finding marker when/)
  assert.match(bullet, /Any other finding marker makes the draft invalid/)
  assert.ok(!bullet.includes('reads as a finding heading in another form'), 'the old list of marker forms is gone')
  assert.match(bullet, /written `P1`, `P-1`, `P 1`, `Priority 1`, or `Priority: 1`, in any case/)
  assert.match(bullet, /holds such a priority in square brackets or parentheses anywhere/)
  assert.match(bullet, /A `## Findings` heading may also be written `## Finding`, and any text after it on its line/)
  assert.match(bullet, /The check catches a reviewer drifting from the draft format[^.]*; it is not a defense against a reviewer that hides a finding on purpose, for example under prompt injection from the PR's content/)
  assert.match(bullet, /What limits a finding hidden on purpose is the independent second reviewer[^.]*and the consolidation record/)
  assert.match(bullet, /a `result\.json` that is there but cannot be read, as JSON or as a review result, fails the attempt too/)
  assert.ok(!bullet.includes('a reviewer with no `result.json` is judged by its draft alone)'), 'the old sentence that let a draft with no result.json pass on any heading format is gone')
  assert.match(design.slice(design.indexOf('  - **Retry.**')), /^ {2}- \*\*Retry\.\*\*[^\n]*copied in and checked again, its `## Findings` section included/)
})
