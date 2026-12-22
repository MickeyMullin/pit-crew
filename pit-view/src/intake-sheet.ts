// src/intake-sheet.ts
// pnpm intake:sheet <file.csv>: one tab of the statement of work, downloaded as CSV, made into a sow batch through the column mapping in config.json (the sheet key), and posted to the instance with the write token in PIT_VIEW_TOKEN, or, with no token, written into the instance's inbox folder for its next refresh cycle (section 16 of DESIGN.md, The statement of work). --dry-run prints the batch and sends nothing. The instance follows PIT_VIEW_INSTANCE and PIT_VIEW_PORT as the server's does
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ConfigError, readConfig, tildePath } from './config.ts'
import { inboxDir, maxInboxFile } from './inbox.ts'
import type { BatchResult } from './intake.ts'
import { IntakeError, lastSheetRead, parseBatch, payloadShaOf, sheetReadHeader } from './intake.ts'
import { resolveRuntime } from './server.ts'
import { reconcileEarlier, SheetError, sheetBatch, slugOf } from './sheet.ts'
import type { SheetBatch, StoredSheetLine } from './sheet.ts'
import { readSheetOwners, sheetOwners } from './sheetowner.ts'
import type { SheetOwners } from './sheetowner.ts'
import { readNumbered, sheetReadsDir } from './sheetread.ts'
import { workStoreFile } from './workstore.ts'

const usage = 'usage: pnpm intake:sheet <file.csv> [--plan <plan.csv>] [--dry-run]'

const example = '"sheet": { "sourceId": "statement-of-work", "title": "Statement of work", "columns": { "text": "Deliverable", "group": "Track", "detail": "Acceptance Criteria", "weeks": "Week(s)", "status": "Status", "evidence": "Evidence", "refs": ["Evidence"] }, "ownGroup": "A" }'

// the most characters of a file read, so a whole workbook is refused before it is parsed; whether the batch made from it fits is refusalOf's to say
const maxCsv = 1024 * 1024

// why the intake would refuse a batch as it is sent, or null when it would take it: its size in bytes, which quoting, letters beyond ASCII, and a plan's text make larger than the files it came from, and the intake's own check of every field. Asked before anything is sent, since a file in the inbox folder is refused only at the next refresh cycle, when nobody is watching
const refusalOf = (batch: SheetBatch, body: string): string | null => {
  const bytes = Buffer.byteLength(body)
  if (bytes > maxInboxFile) return `the batch it makes is ${bytes} bytes, more than the ${maxInboxFile} the intake takes; map fewer columns or shorten the longest cells`
  try {
    parseBatch(JSON.parse(body))
    return null
  } catch (error) {
    if (!(error instanceof IntakeError)) throw error
    const at = /^items\[(\d+)\]/.exec(error.message)?.[1]
    const row = at === undefined ? undefined : batch.items[Number(at)]
    return `the intake would refuse the batch it makes: ${error.message}${row === undefined ? '' : ` (the row ${JSON.stringify(row.text.slice(0, 80))})`}`
  }
}

export type SheetPost = (url: string, init: { method: 'POST', headers: Record<string, string>, body: string }) => Promise<{ status: number, text: () => Promise<string> }>

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`

// the numbers in a short form: #3, #5 to #8, #12
const numbersText = (numbers: readonly number[]): string => {
  const sorted = [...numbers].sort((a, b) => a - b)
  const runs: string[] = []
  for (let at = 0; at < sorted.length;) {
    let end = at
    while (end + 1 < sorted.length && sorted[end + 1] === (sorted[end] as number) + 1) end += 1
    runs.push(end - at >= 2 ? `#${sorted[at]} to #${sorted[end]}` : sorted.slice(at, end + 1).map((n) => `#${n}`).join(', '))
    at = end + 1
  }
  return runs.join(', ')
}

// the sow lines the instance's work store holds, every sow key it answers to with its line, and which sheet each line belongs to, read without writing: none when there is no store yet. Reading the file directly works whether or not the server is running, so the inbox folder's batch is reconciled too
export const storedSheetLines = (path: string, exists: (path: string) => boolean): { lines: StoredSheetLine[], known: Map<string, number>, owners: SheetOwners } => {
  if (!exists(path)) return { lines: [], known: new Map(), owners: sheetOwners([], new Map()) }
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const lines = db.prepare("SELECT number, ext_key, text, merged_into FROM register WHERE source_kind = 'sow'").all().map((row) => ({
      number: Number(row.number),
      key: String(row.ext_key),
      text: row.text === null ? null : String(row.text),
      mergedInto: row.merged_into === null || row.merged_into === undefined ? null : Number(row.merged_into),
    }))
    const handed = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'register_keys'").get() === undefined ? [] : db.prepare("SELECT ext_key, number FROM register_keys WHERE source_kind = 'sow'").all().map((row) => [String(row.ext_key), Number(row.number)] as const)
    // a line's own key comes last, since it wins over one handed on, as in the intake
    return { lines, known: new Map([...handed, ...lines.map((line) => [line.key, line.number] as const)]), owners: readSheetOwners(db) }
  } finally {
    db.close()
  }
}

// when the copy of a sheet the instance last took was read, or 0 when it has none, read without writing
const storedRead = (path: string, exists: (path: string) => boolean, sourceId: string): number => {
  if (!exists(path)) return 0
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return lastSheetRead(db, sourceId) ?? 0
  } finally {
    db.close()
  }
}

// exit codes: 0 sent, written, or printed (a repeat included), 1 refused or failed, 2 bad usage or no usable mapping
export const intakeSheet = async ({ argv, home, env, out, err, post, read = (path) => readFile(path, 'utf8'), random = (size) => randomBytes(size), exists = existsSync, now = Date.now }: {
  argv: readonly string[]
  home: string
  env: Readonly<Record<string, string | undefined>>
  out: (text: string) => void
  err: (text: string) => void
  post: SheetPost
  read?: (path: string) => Promise<string>
  random?: (size: number) => Buffer
  exists?: (path: string) => boolean
  now?: () => number
}): Promise<number> => {
  // the sheet's file, --dry-run, and --plan with the plan tab's file, as --plan <file> or --plan=<file>
  const files: string[] = []
  let dryRun = false
  let planFile: string | undefined
  let bad = false
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at] as string
    if (arg === '--dry-run') dryRun = true
    else if (arg === '--plan' && planFile === undefined && at + 1 < argv.length && !(argv[at + 1] as string).startsWith('--')) planFile = argv[(at += 1)]
    else if (arg.startsWith('--plan=') && planFile === undefined && arg.length > '--plan='.length) planFile = arg.slice('--plan='.length)
    else if (arg.startsWith('--')) bad = true
    else files.push(arg)
  }
  if (files.length !== 1 || bad) {
    err(`${usage}\n`)
    return 2
  }
  const file = files[0] as string
  let runtime: ReturnType<typeof resolveRuntime>
  try {
    runtime = resolveRuntime({ ...env }, home)
  } catch (error) {
    err(`intake-sheet: ${(error as Error).message}\n`)
    return 2
  }
  const shownConfig = tildePath(runtime.configPath, home)
  let config: Awaited<ReturnType<typeof readConfig>>
  try {
    config = await readConfig(runtime.configPath)
  } catch (error) {
    err(`intake-sheet: ${error instanceof ConfigError ? error.message : `cannot read ${shownConfig}`}\n`)
    return 2
  }
  if (config.sheet === undefined) {
    err(`intake-sheet: ${shownConfig} has no sheet key, which says which column holds what; add one such as\n  ${example}\n`)
    return 2
  }
  if (planFile !== undefined && config.sheet.plan === undefined) {
    err(`intake-sheet: --plan was given, but the sheet key in ${shownConfig} has no plan mapping; add one such as\n  "plan": { "columns": { "text": "Deliverable", "detail": ["Deliverable Detail", "Acceptance Criteria"] } }\n`)
    return 2
  }
  // the files as read, or why they cannot be
  const readFiles = async (): Promise<{ csv: string, planCsv: string | undefined } | { failed: string }> => {
    const texts: string[] = []
    for (const path of planFile === undefined ? [file] : [file, planFile]) {
      let content: string
      try {
        content = await read(path)
      } catch (error) {
        return { failed: `cannot read ${path}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}` }
      }
      if (content.length > maxCsv) return { failed: `${path} is larger than 1 MiB; download the one tab, not the whole workbook` }
      texts.push(content)
    }
    return { csv: texts[0] as string, planCsv: texts[1] }
  }
  // the reading's number, by which the intake tells an older copy of the sheet from a newer one; a dry run sends nothing, so it takes none
  const readsDir = sheetReadsDir(runtime.stateDir)
  const store = workStoreFile(runtime.stateDir)
  const storeFailed = (error: unknown): number => {
    err(`intake-sheet: cannot read ${tildePath(store, home)} to match lines stored under an earlier key: ${(error as Error).message}; nothing was sent\n`)
    return 1
  }
  let readAt = 0
  let sheets: Awaited<ReturnType<typeof readFiles>>
  if (dryRun) sheets = await readFiles()
  else {
    // also past the copy last taken, which a batch that came another way may have dated ahead of every number and of a clock set back
    let taken: number
    try {
      taken = storedRead(store, exists, config.sheet.sourceId)
    } catch (error) {
      return storeFailed(error)
    }
    try {
      ({ readAt, value: sheets } = await readNumbered(readsDir, () => Math.max(now(), taken + 1), readFiles))
    } catch (error) {
      err(`intake-sheet: cannot write into ${tildePath(readsDir, home)}, which says when the sheet was read: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}; nothing was sent\n`)
      return 1
    }
  }
  if ('failed' in sheets) {
    err(`intake-sheet: ${sheets.failed}\n`)
    return 1
  }
  const { csv, planCsv } = sheets
  let made: ReturnType<typeof sheetBatch>
  try {
    made = sheetBatch(csv, config.sheet, planCsv)
  } catch (error) {
    if (!(error instanceof SheetError)) throw error
    err(`intake-sheet: ${/plan/.test(error.message) && planFile !== undefined ? planFile : file}: ${error.message}\n`)
    return 1
  }
  const { batch, rows, skipped, plan } = made
  // a line stored under an earlier key form is updated in place rather than doubled
  let reconciled: number
  try {
    const { lines, known, owners } = storedSheetLines(store, exists)
    reconciled = reconcileEarlier(batch, lines, known, owners)
  } catch (error) {
    return storeFailed(error)
  }
  const body = JSON.stringify(batch)
  const refusal = refusalOf(batch, body)
  if (refusal !== null) {
    err(`intake-sheet: ${file}${planFile === undefined ? '' : ` with ${planFile}`}: ${refusal}; nothing was sent\n`)
    return 1
  }
  const tickets = new Set(batch.items.flatMap((item) => item.tickets ?? []))
  const withNone = batch.items.filter((item) => (item.tickets ?? []).length === 0).length
  const summary = `${plural(batch.items.length, 'row')} read${skipped.length === 0 ? '' : `, ${plural(skipped.length, 'row')} with no text left out (row ${skipped.join(', ')} of the file)`}; ${plural(tickets.size, 'ticket key')} found${config.sheet.columns.refs === undefined ? ' (no refs column is mapped)' : `, ${plural(withNone, 'row')} naming none`}${plan === null ? '' : `; ${plan.matched} of ${plural(plan.deliverables, 'plan deliverable')} matched a row by name and became its detail`}${reconciled === 0 ? '' : `; ${plural(reconciled, 'row')} matched a line stored under an earlier key and will update it in place`}`
  if (dryRun) {
    out(`${JSON.stringify(batch, null, 2)}\n`)
    err(`intake-sheet: ${summary}; nothing was sent (--dry-run)\n`)
    return 0
  }
  if (batch.items.length === 0) {
    err(`intake-sheet: ${file}: no row has text in the ${JSON.stringify(config.sheet.columns.text)} column, so there is nothing to send (${plural(rows, 'row')} below the header)\n`)
    return 1
  }
  const token = env.PIT_VIEW_TOKEN?.trim() ?? ''
  if (token === '') {
    // the inbox folder: written under a dot name and renamed into place, so the server never reads half a file. The name carries when the sheet was read and the batch's hash, so no copy takes the place of another, and the file's own time is when the sheet was read, by which the intake tells an older copy from a newer one
    const dir = inboxDir(runtime.stateDir)
    const name = `sheet-${slugOf(batch.source.id).slice(0, 60)}-${readAt}-${payloadShaOf(batch).slice(0, 12)}.json`
    const temp = join(dir, `.${name}.${random(6).toString('hex')}.tmp`)
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(temp, body, { mode: 0o600, flag: 'wx' })
      await utimes(temp, new Date(readAt), new Date(readAt))
      await rename(temp, join(dir, name))
    } catch (error) {
      await rm(temp, { force: true })
      err(`intake-sheet: cannot write into ${tildePath(dir, home)}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}\n`)
      return 1
    }
    err(`intake-sheet: ${summary}\n`)
    out(`wrote ${tildePath(join(dir, name), home)}; the server imports it at the start of its next refresh cycle (set PIT_VIEW_TOKEN to a write token from pnpm token:new to post it now)\n`)
    return 0
  }
  const url = `http://127.0.0.1:${runtime.port}/api/intake/batches`
  let answer: { status: number, text: string }
  try {
    const response = await post(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, [sheetReadHeader]: new Date(readAt).toISOString() }, body })
    answer = { status: response.status, text: await response.text() }
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code
    err(`intake-sheet: cannot reach Pit View at ${url}${cause === undefined ? '' : ` (${cause})`}; start it, or unset PIT_VIEW_TOKEN to write the batch into its inbox folder\n`)
    return 1
  }
  let parsed: unknown = null
  try {
    parsed = JSON.parse(answer.text)
  } catch {
    parsed = null
  }
  if (answer.status !== 200 && answer.status !== 201) {
    const reason = typeof parsed === 'object' && parsed !== null && typeof (parsed as { error?: unknown }).error === 'string' ? (parsed as { error: string }).error : answer.text.slice(0, 500)
    err(`intake-sheet: Pit View refused the batch (${answer.status}): ${reason}\n`)
    return 1
  }
  const result = parsed as BatchResult
  err(`intake-sheet: ${summary}\n`)
  if (result.repeat) {
    out(`unchanged: the sheet is the same as batch ${result.batch}, so nothing was changed\n`)
  } else {
    out(`posted as batch ${result.batch}: ${result.added.length === 0 ? 'no new line' : `${plural(result.added.length, 'new line')} (${numbersText(result.added)})`}, ${plural(result.updated.length, 'line')} updated\n`)
  }
  return 0
}

export const main = async (): Promise<void> => {
  process.exitCode = await intakeSheet({
    argv: process.argv.slice(2),
    home: homedir(),
    env: process.env,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    post: (url, init) => fetch(url, init),
  })
}

if (import.meta.main) await main()
