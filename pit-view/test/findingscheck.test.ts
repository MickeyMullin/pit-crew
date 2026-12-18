// test/findingscheck.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { checkFindingsBeforePost, findingsCheckScriptText, sha256Of } from '../src/findingscheck.ts'
import { reviewResult, tempDir } from './helpers.ts'

const run = promisify(execFile)
const findings = reviewResult().findings
const written = 'Reviewed commit: `x` @ `f00dfac`\n\n## Summary\n\n- **P1**\n  - Retry loop never backs off (src/retry.ts)\n\n## Findings\n\nAs first written.\n\n## Notes\n\n**[P2] Data loss on retry**\n'

const folders = async () => {
  const temp = await tempDir()
  const runDir = join(temp.dir, 'runs', '7')
  const reports = join(temp.dir, 'agents', 'output')
  await mkdir(runDir, { recursive: true })
  await mkdir(reports, { recursive: true })
  await writeFile(join(reports, 'PR-106.md'), written)
  return { ...temp, runDir, report: join(reports, 'PR-106.md') }
}

test('the findings check refuses a missing or unstructured list and writes nothing, so a run that heeds it posts nothing', async () => {
  const f = await folders()
  try {
    const missing = await checkFindingsBeforePost(f.runDir, f.report, f.dir)
    assert.equal(missing.ok, false)
    assert.match(missing.ok ? '' : missing.problem, /^there is no findings\.json in /)
    await writeFile(join(f.runDir, 'findings.json'), JSON.stringify([{ priority: 'P1', summary: 'Retry loop never backs off', files: ['src/retry.ts'] }]))
    const legacy = await checkFindingsBeforePost(f.runDir, f.report, f.dir)
    assert.match(legacy.ok ? '' : legacy.problem, /^findings\.json: findings\[0\]/)
    await writeFile(join(f.runDir, 'findings.json'), '{')
    assert.match((await checkFindingsBeforePost(f.runDir, f.report, f.dir) as { problem: string }).problem, /not valid JSON/)
    assert.equal(await readFile(f.report, 'utf8'), written)
    await assert.rejects(readFile(join(f.runDir, 'findings-check.json'), 'utf8'))
  } finally {
    await f.cleanup()
  }
})

test('a passing check renders the report\'s Findings section from the list in place, records its hash and the list, and names prose it ignored', async () => {
  const f = await folders()
  try {
    await writeFile(join(f.runDir, 'findings.json'), JSON.stringify(findings))
    const checked = await checkFindingsBeforePost(f.runDir, '~/agents/output/PR-106.md', f.dir)
    assert.ok(checked.ok)
    const rendered = await readFile(f.report, 'utf8')
    assert.ok(rendered.includes('## Findings\n\n**[P1] Retry loop never backs off**\n\nThe retry loop sleeps a fixed second, so a failing call is retried at full rate.\n\n## Notes'), rendered)
    assert.deepEqual(checked.flagged, ['**[P2] Data loss on retry**'])
    assert.deepEqual(JSON.parse(await readFile(join(f.runDir, 'findings-check.json'), 'utf8')), { schema: 'pit-view/findings-check@1', report: f.report, sha256: sha256Of(rendered), findings, verdict: 'changesRequested', ignored: ['**[P2] Data loss on retry**'] })
    // checking again changes nothing
    assert.ok((await checkFindingsBeforePost(f.runDir, f.report, f.dir)).ok)
    assert.equal(await readFile(f.report, 'utf8'), rendered)
  } finally {
    await f.cleanup()
  }
})

test('the script the launcher writes runs the check with the given Node, quoting every path, and exits non-zero on a refused list', async () => {
  const f = await folders()
  try {
    const odd = join(f.dir, 'it\'s runs')
    await mkdir(odd, { recursive: true })
    const script = findingsCheckScriptText(process.execPath, odd)
    assert.ok(script.includes(`'${f.dir}/it'\\''s runs' "$@"`), script)
    await writeFile(join(odd, 'check-findings.sh'), script)
    await assert.rejects(run('sh', [join(odd, 'check-findings.sh'), f.report]), (error: { code: number, stderr: string }) => error.code === 1 && /^findings check failed, so post nothing: there is no findings\.json/.test(error.stderr))
    await writeFile(join(odd, 'findings.json'), JSON.stringify(findings))
    const passed = await run('sh', [join(odd, 'check-findings.sh'), f.report])
    assert.match(passed.stdout, /^ignored: this line appears to state a finding the list does not hold, and is not one of the review's findings: \*\*\[P2\] Data loss on retry\*\*\nfindings check passed: one finding, verdict changesRequested, so the form of any post is request changes \(or comment, where review-pr\.md says to\); never approve\. Post /)
  } finally {
    await f.cleanup()
  }
})
