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
