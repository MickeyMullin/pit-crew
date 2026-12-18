// src/findingscheck.ts
import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expandHome } from './config.ts'
import { listVerdict, structuredFindingsProblem, unlistedFindings, withRenderedFindings } from './findings.ts'
import type { StructuredFinding } from './findings.ts'

// the check a single review-pr run makes of its findings before any post (section 8 of DESIGN.md, Machine-readable call and response, Structured findings, The check before a single run posts): sh <run-dir>/check-findings.sh <report>, a script the launcher writes into the run's folder, runs node src/findingscheck.ts <run-dir> <report>. It reads the list the run wrote to findings.json, refuses one that is not structured, renders the report's ## Findings section from it in place, and records what it checked in findings-check.json: the report's path, the SHA-256 of the report as rendered, the list, the verdict the list gives, which selects the form of the post, and each line of the report's prose, as the run wrote it, that appears to state a finding the list does not hold, which the launcher carries to the run's note since the rendering may have removed it. The run posts the report only after it passes, and the launcher fails a run that posted anything but the report and the list a passing check recorded

export const findingsListFile = 'findings.json'
export const findingsCheckFile = 'findings-check.json'
export const findingsCheckScript = 'check-findings.sh'
export const findingsCheckSchema = 'pit-view/findings-check@1'

export type FindingsCheckRecord = { schema: typeof findingsCheckSchema, report: string, sha256: string, findings: StructuredFinding[], verdict: 'changesRequested' | 'clean', ignored: string[] }

export type FindingsCheck = { ok: true, record: FindingsCheckRecord, flagged: string[] } | { ok: false, problem: string }

export const sha256Of = (text: string): string => createHash('sha256').update(text).digest('hex')

// the script the launcher writes into a single review-pr run's folder: it runs this file with the server's own Node, naming the run's folder, so the run needs to know no path of Pit View's
export const findingsCheckScriptText = (node: string, runDir: string): string => {
  const quoted = (text: string): string => `'${text.replace(/'/g, '\'\\\'\'')}'`
  return `#!/bin/sh\n# written by Pit View: checks this run's findings list and renders the report's ## Findings section from it, before any post\nexec ${quoted(node)} ${quoted(fileURLToPath(import.meta.url))} ${quoted(runDir)} "$@"\n`
}

const readText = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

// a file's whole text replaced through a temp file in its folder and a rename, so a reader sees the old text or the new
const replaceText = async (path: string, text: string): Promise<void> => {
  const temp = join(dirname(path), `.${process.pid}.${Date.now()}.findings-check.tmp`)
  await writeFile(temp, text)
  await rename(temp, path)
}

// the check itself: the list and the report read, the report rendered and written back when it changed, and the record written, or why it failed, in which case nothing is written
export const checkFindingsBeforePost = async (runDir: string, report: string, home: string = homedir()): Promise<FindingsCheck> => {
  const listText = await readText(join(runDir, findingsListFile))
  if (listText === null) return { ok: false, problem: `there is no ${findingsListFile} in ${runDir}: write the findings list there first, [] when there are none` }
  let list: unknown
  try {
    list = JSON.parse(listText)
  } catch {
    return { ok: false, problem: `${findingsListFile} is not valid JSON` }
  }
  const problem = structuredFindingsProblem(list)
  if (problem !== null) return { ok: false, problem: `${findingsListFile}: ${problem}` }
  const findings = list as StructuredFinding[]
  const path = resolve(expandHome(report, home))
  const text = await readText(path)
  if (text === null) return { ok: false, problem: `there is no report at ${path}: write the report first` }
  const rendered = withRenderedFindings(text, findings)
  if (rendered !== text) await replaceText(path, rendered)
  const ignored = unlistedFindings(text, findings)
  const record: FindingsCheckRecord = { schema: findingsCheckSchema, report: path, sha256: sha256Of(rendered), findings, verdict: listVerdict(findings), ignored }
  await writeFile(join(runDir, findingsCheckFile), `${JSON.stringify(record, null, 2)}\n`)
  return { ok: true, record, flagged: ignored }
}

const main = async (): Promise<number> => {
  const [runDir, report] = process.argv.slice(2)
  if (runDir === undefined || report === undefined) {
    console.error('usage: sh <run-dir>/check-findings.sh <report>')
    return 2
  }
  const checked = await checkFindingsBeforePost(runDir, report)
  if (!checked.ok) {
    console.error(`findings check failed, so post nothing: ${checked.problem}`)
    return 1
  }
  for (const line of checked.flagged) console.log(`ignored: this line appears to state a finding the list does not hold, and is not one of the review's findings: ${line}`)
  const form = checked.record.verdict === 'changesRequested' ? 'request changes (or comment, where review-pr.md says to); never approve' : 'approve (or comment, where review-pr.md says to); never request changes'
  console.log(`findings check passed: ${checked.record.findings.length === 1 ? 'one finding' : `${checked.record.findings.length} findings`}, verdict ${checked.record.verdict}, so the form of any post is ${form}. Post ${checked.record.report} as it now stands, unedited; run the check again after any change to the report or the list`)
  return 0
}

if (import.meta.main === true) {
  main().then((code) => process.exit(code), (error: unknown) => {
    console.error(`findings check failed, so post nothing: ${(error as Error).message}`)
    process.exit(1)
  })
}
