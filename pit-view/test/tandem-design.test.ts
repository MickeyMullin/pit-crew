// test/tandem-design.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// the design says what the code does (section 8 of DESIGN.md, Launching runs, Tandem, and the result schema's notPostedReason)
test('the design states the not-posted order the conductor applies, the Stop wait it keeps, and exactly what the record scan finds', async () => {
  const design = await readFile(new URL('../DESIGN.md', import.meta.url), 'utf8')
  assert.ok(!design.includes('which wins over every other reason'), 'noPost does not win over a review in tandem\'s own checks')
  assert.ok(design.includes('`noPost` (run with `--no-post`; for a review in tandem it comes last: a consolidation record that fails its check stops the run as `needsInput` with this field null, then `degraded`, then `reportRefused`, and only a tandem none of those stopped ends `noPost`'))
  assert.ok(!design.includes('It waits less than the launcher\'s own 10 seconds'))
  assert.match(design, /sends SIGKILL again every second to any group still there, for up to 30 seconds more/)
  assert.ok(!design.includes('The record never leaves'))
  assert.match(design, /A paraphrase that carries none of these is not detected: the record's content restated in other words is not stopped by the scan\./)
})

test('the design says a reviewer draft whose findings cannot be read is invalid, never a draft with no findings, and that an unreadable result.json is invalid too', async () => {
  const design = await readFile(new URL('../DESIGN.md', import.meta.url), 'utf8')
  const bullet = design.slice(design.indexOf('  - **One retry, then degraded.**'), design.indexOf('  - **One consolidator.**'))
  assert.match(bullet, /its `## Findings` section parses under the draft format \(`draftFindingsProblem`\)/)
  assert.match(bullet, /a draft whose findings cannot be read is not a draft with no findings/)
  assert.match(bullet, /The check is deny by default: a line is a finding marker when/)
  assert.match(bullet, /Any other finding marker makes the draft invalid/)
  assert.ok(!bullet.includes('reads as a finding heading in another form'), 'the old list of marker forms is gone')
  assert.match(bullet, /a `result\.json` that is there but cannot be read, as JSON or as a review result, fails the attempt too/)
  assert.ok(!bullet.includes('a reviewer with no `result.json` is judged by its draft alone)'), 'the old sentence that let a draft with no result.json pass on any heading format is gone')
  assert.match(design.slice(design.indexOf('  - **Retry.**')), /^ {2}- \*\*Retry\.\*\*[^\n]*copied in and checked again, its `## Findings` section included/)
})
