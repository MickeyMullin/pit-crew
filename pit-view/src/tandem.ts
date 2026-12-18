// src/tandem.ts
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Clock, Config } from './config.ts'
import { endGroup, runStep, statusAnswerOf } from './conductor.ts'
import type { AttemptEnd, AttemptRecord, AttemptWatch, Child, ChildExit, ConductorDeps, ConductorEvent, ConductorSettings, Judged, RunOutcome, StepRun } from './conductor.ts'
import type { ModelEntry, ModelRunner } from './models.ts'
import { namesInText, normalizeForScan } from './models.ts'
import { parseResult } from './launcher.ts'
import type { NotPostedReason, Parsed, Posted, Priority, ReviewResult, StepName, StepState } from './launcher.ts'
import type { Timers } from './poller.ts'
import { reportHash } from './reports.ts'
import type { DecisionPlan } from './decisionlog.ts'
import { stallQuestion } from './decisions.ts'
import type { Decider } from './decisions.ts'

// a review in tandem run by Pit View's conductor (section 8 of DESIGN.md, Launching runs, Tandem): N reviewers write drafts, one consolidator merges them into the report and writes the consolidation record, and Pit View checks the record and scans the report before the consolidator may post. The parts here are the review-specific ones; the watching is src/conductor.ts

// how long a reviewer may go with no output and no draft growth before it is stalled, and the model the status check runs on, both fixed by the owner
export const stallMinutes = 5
export const statusCheckModel = 'haiku'
// the settings' defaults (section 1 of DESIGN.md, Configuration)
export const defaultReviewerTimeoutMinutes = 30
export const defaultConductorWakeSeconds = 30
// how long the conductor waits after a SIGTERM before it sends SIGKILL to a child's group
const killGraceMs = 10_000

// the watcher's settings under a config: its wake and the reviewer timeout from the file, absent meaning the defaults, and the stall window and kill grace fixed
export const conductorSettingsOf = (config: Pick<Config, 'reviewerTimeoutMinutes' | 'conductorWakeSeconds'>): ConductorSettings => ({
  wakeMs: (config.conductorWakeSeconds ?? defaultConductorWakeSeconds) * 1000,
  timeoutMs: (config.reviewerTimeoutMinutes ?? defaultReviewerTimeoutMinutes) * 60_000,
  stallMs: stallMinutes * 60_000,
  killGraceMs,
})

const priorities: readonly Priority[] = ['P0', 'P1', 'P2', 'P3']
const rank = (priority: Priority): number => priorities.indexOf(priority)

// Pit View's checks of a reviewer's draft: a draft exists, its first non-blank line is its Reviewed commit: line, a hex token on that line and the pinned commit are one a prefix of the other, and it has a ## Summary section
export type DraftCheck = { ok: true } | { ok: false, reason: string }

export const validateDraft = (text: string | null, commit: string): DraftCheck => {
  if (text === null || text.trim() === '') return { ok: false, reason: 'it wrote no draft' }
  const first = text.split('\n').find((line) => line.trim() !== '') ?? ''
  if (!first.startsWith('Reviewed commit:')) return { ok: false, reason: 'the draft does not start with its Reviewed commit: line' }
  const pin = commit.toLowerCase()
  const pinned = (first.match(/[0-9a-f]{7,40}/gi) ?? []).some((token) => {
    const sha = token.toLowerCase()
    return pin.startsWith(sha) || sha.startsWith(pin)
  })
  if (!pinned) return { ok: false, reason: 'the draft reviewed other code than the pinned commit' }
  if (!/^## Summary/m.test(text)) return { ok: false, reason: 'the draft has no ## Summary section' }
  return { ok: true }
}

export type DraftFinding = { priority: Priority, summary: string }

// the text of a draft's or a report's ## <name> section, up to the next ## heading, or null when it has none
const sectionOf = (text: string, name: string): string | null => {
  const start = text.search(new RegExp(`^## ${name}`, 'm'))
  if (start < 0) return null
  const rest = text.slice(start).replace(new RegExp(`^## ${name}[^\\n]*\\n?`), '')
  const next = rest.search(/^## /m)
  return next < 0 ? rest : rest.slice(0, next)
}

// the draft format's finding heading, alone on its line: **[P1] Title**
const findingHeading = /^\*\*\[(P[0-3])\]\s+(.+?)\*\*\s*$/

// a draft's or a report's line as the parser and every scan read it, the one normalization applied to each line before any of them looks at it: Unicode NFKC (which folds full-width letters and brackets to ASCII), every format character and every other default-ignorable one (zero-width spaces and joiners, the word joiner, the byte order mark, the soft hyphen, fillers, and the like) removed, every space separator and tab made a plain space, the line trimmed, and any leading blockquote markers removed, so no line reads one way to the parser and another to a scan
const markerLine = (line: string): string => line.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[\p{Zs}\t]/gu, ' ').trim().replace(/^(?:>\s*)+/, '')

// a ## Findings heading, as markerLine gives it, in the plural or the singular (## Finding), and the text after it on its line
const findingsHeading = /^## Findings?(?![\p{L}\p{N}_])(.*)$/su

// a ## Findings heading line as the parser and every scan read it: the heading written ## Findings, and any text after it on its line, its leading separators (a colon, a dash, and whitespace) removed, read as the section's first line below it
const findingsHeadingLines = (line: string): string[] => {
  const heading = findingsHeading.exec(line)
  if (heading === null) return [line]
  const rest = heading[1]!.replace(/^[\s:–—-]+/u, '')
  return rest === '' ? ['## Findings'] : ['## Findings', rest]
}

// a raw line's indent, which markerLine trims away: the width of the whitespace before its content once format and default-ignorable characters are removed, counted after its last leading blockquote marker, a tab reaching the next multiple of four
const indentOf = (raw: string): number => {
  const lead = /^[\p{Zs}\t>]*/u.exec(raw.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, ''))![0]
  let width = 0
  for (const char of lead.slice(lead.lastIndexOf('>') + 1)) width = char === '\t' ? width + 4 - (width % 4) : width + 1
  return width
}

// a draft's or a report's lines as markerLine gives them, its ## Findings heading line as findingsHeadingLines gives it, each beside the indent of the raw line it came from
const markerLines = (text: string): Array<{ line: string, indent: number }> => text.split('\n').flatMap((raw) => {
  const indent = indentOf(raw)
  return findingsHeadingLines(markerLine(raw)).map((line) => ({ line, indent }))
})

// a draft's or a report's text with every line as markerLine gives it and its ## Findings heading line as findingsHeadingLines gives it, which the parser and every scan read, its sections included
const markerText = (text: string): string => markerLines(text).map(({ line }) => line).join('\n')

// a line's marker core: the line, as markerLine gives it, with its leading run of everything that is neither a letter nor a digit (Markdown punctuation, list markup, brackets of any script, symbols, and combining marks) and any numbered-list prefix (1. or 1)) removed
const markerCore = (line: string): string => line.replace(/^(?:[^\p{L}\p{N}]|\p{Nd}+[.)])+/u, '')

// a line, as markerLine gives it, up to its last letter or digit, read from the end so a long run of punctuation costs one pass
const upToLastWord = (line: string): string => {
  let end = line.length
  while (end > 0 && !/[\p{L}\p{N}]/u.test(line[end - 1]!)) end -= 1
  return line.slice(0, end)
}

// a priority as a reviewer may write it, in any case: P1, P-1, P 1, Priority 1, or Priority: 1, its digit 0 to 3 captured, and not followed by a letter, a digit, or a hyphen
const priorityToken = 'p(?:riority)?[\\s:-]*([0-3])(?![\\p{L}\\p{N}-])'
const priorityHead = new RegExp(`^${priorityToken}`, 'iu')
// such a priority in square brackets or parentheses, anywhere in a line: [P1], (P1), or [Priority 1]
const bracketedPriority = new RegExp(`[[(]\\s*${priorityToken}\\s*[\\])]`, 'iu')

// the priority a line marks a finding with, and the title the line gives it, deny by default: a line, as markerLine gives it, whose marker core opens with a priority (priorityToken: P0 to P3, P-1, P 1, Priority 1, or Priority: 1, in any case), whatever the rest of it looks like, or one that ends, once its trailing punctuation is removed, with P0 to P3 set off from the title before it by punctuation (**Title** (P1), Title: P1), or one that holds a bracketed priority anywhere ([P1] or (P1), so Note: **[P1] Title** and <b>[P1]</b> Title are markers, their title the line without it); null for any other line, so a priority named in a sentence without brackets ("this is not a P1", "it rises to P1.") marks nothing
const markerOf = (line: string): { priority: Priority, title: string } | null => {
  const core = markerCore(line)
  const head = priorityHead.exec(core)
  if (head !== null) return { priority: `P${head[1]}` as Priority, title: core.slice(head[0].length) }
  const tail = upToLastWord(line)
  const end = /p([0-3])$/i.exec(tail.slice(-2))
  const before = tail.slice(0, -2).trimEnd()
  if (end !== null && before !== '' && !/[\p{L}\p{N}]/u.test(before.at(-1)!) && !/[\p{L}\p{N}]/u.test(tail.at(-3) ?? '')) return { priority: `P${end[1]}` as Priority, title: before }
  const bracketed = bracketedPriority.exec(line)
  if (bracketed === null) return null
  return { priority: `P${bracketed[1]}` as Priority, title: `${line.slice(0, bracketed.index)} ${line.slice(bracketed.index + bracketed[0].length)}` }
}

// a draft's or a report's findings, from the headings of its ## Findings section (**[P1] Title**, each line read as markerLine gives it) in order, up to the next ## heading: what a reviewer raised, read from its draft itself, and what the consolidated report holds
export const draftFindings = (text: string): DraftFinding[] => {
  const section = sectionOf(markerText(text), 'Findings')
  if (section === null) return []
  return section.split('\n').flatMap((line) => {
    const match = findingHeading.exec(line)
    return match === null ? [] : [{ priority: match[1] as Priority, summary: match[2]!.trim() }]
  })
}

// a line, as markerLine gives it, that only labels a priority, as the Summary's groups do (- **P1**, or - **Priority 1**): not a Markdown heading, and nothing but punctuation after its priority, no title of a finding
const priorityLabel = (line: string): boolean => !line.startsWith('#') && /^p(?:riority)?[\s:-]*[0-3][^\p{L}\p{N}]*$/iu.test(markerCore(line))

// a title as a marker outside ## Findings is compared by: its Markdown punctuation and the separators at either end dropped, and its whitespace collapsed, in any case
const markerKey = (text: string): string => text.replace(/[*_#`[\]()<>~|]/g, ' ').replace(/^[\s:.–—-]+|[\s:.–—-]+$/g, '').replace(/\s+/g, ' ').trim().toLowerCase()

// whether a line, as markerLine gives it, that marks a finding is one of the findings read from the ## Findings section, such as the Summary's line for it: the same priority, and, once the priority is removed, exactly that finding's title, never a title that only contains it
const namesRead = (line: string, read: readonly DraftFinding[]): boolean => {
  const marker = markerOf(line)
  if (marker === null) return false
  const title = markerKey(marker.title)
  return read.some((found) => found.priority === marker.priority && title === markerKey(found.summary))
}

// the indexes of a section's lines, its heading excluded, up to the next ## heading: the first section of that name, as sectionOf reads it
const sectionLines = (lines: readonly string[], name: string): Set<number> => {
  const start = lines.findIndex((line) => line.startsWith(`## ${name}`))
  const inside = new Set<number>()
  if (start < 0) return inside
  for (let at = start + 1; at < lines.length && !lines[at]!.startsWith('## '); at += 1) inside.add(at)
  return inside
}

// a rule, as markerLine gives its line, such as the --- the closing notes follow
const ruleLine = /^(?:-{3,}|\*{3,}|_{3,})$/

// the indexes of the closing notes' Previous findings bullet and of every line nested under it, which cite an earlier review's findings, not this one's: a list item (-, *, +, or 1. or 1)), as markerLine gives it, whose marker core begins with Previous findings, in any case, and is not one of the lines skip names, and each line after it indented deeper than it, blank lines included, up to the first other line that begins with # (a heading), is a rule, or is no deeper than the bullet (the next list item at its indent or shallower, or a paragraph not indented under it)
const citedLines = (lines: ReadonlyArray<{ line: string, indent: number }>, skip: (at: number) => boolean): Set<number> => {
  const cited = new Set<number>()
  for (let at = 0; at < lines.length; at += 1) {
    const bullet = lines[at]!
    if (skip(at) || !/^(?:[-*+]|\p{Nd}+[.)])(?:\s|$)/u.test(bullet.line) || !/^previous findings(?![\p{L}\p{N}])/iu.test(markerCore(bullet.line))) continue
    cited.add(at)
    while (at + 1 < lines.length) {
      const { line, indent } = lines[at + 1]!
      if (line !== '' && (line.startsWith('#') || ruleLine.test(line) || indent <= bullet.indent)) break
      at += 1
      cited.add(at)
    }
  }
  return cited
}

// whether a section says, and says only, the format's sentence for a review with no findings
const saysNoFindings = (section: string): boolean => /^no actionable findings\.?$/i.test(section.trim().replace(/\s+/g, ' '))

// why a reviewer's draft does not hold findings Pit View can read, or null when it does: its ## Findings section must parse under the draft format, so no section at all, or no finding read from a draft that is not clean, is a problem, never a draft with no findings. Every line is read as markerLine gives it, by the parser and by each scan alike, and the check is deny by default: every line of the draft, in any section and in a fenced block alike, that marks a finding (markerOf), other than the closing notes' Previous findings bullet and the lines nested under it (citedLines), which cite an earlier review's findings, must be a finding the parser read (the format's **[P1] Title** under ## Findings), a priority label in the Summary, or, outside ## Findings, a line whose title, once its priority is removed, is exactly the title of a finding read at the same priority (a Summary line for it, say). Any other marker is a problem, and outside ## Findings the format's own heading always is, since it is never read there, even when it repeats a finding that was read. A draft with no findings is clean only when its ## Findings section is empty or says No actionable findings., its ## Summary says so, its merge recommendation (when it gives one) is neither fix before merge nor do not merge, and its result.json's verdict, when it has one, is not changesRequested
export const draftFindingsProblem = (text: string, verdict: ReviewResult['verdict'] | null): string | null => {
  const normal = markerText(text)
  const section = sectionOf(normal, 'Findings')
  if (section === null) return 'the draft has no ## Findings section'
  const entries = markerLines(text)
  const lines = entries.map(({ line }) => line)
  const findingsLines = sectionLines(lines, 'Findings')
  // the findings themselves: the ## Findings section's lines before its first rule, after which the closing notes follow
  const closing = [...findingsLines].find((at) => ruleLine.test(lines[at]!)) ?? Infinity
  const cited = citedLines(entries, (at) => findingsLines.has(at) && at < closing)
  // the ## Findings section is scanned as before, with each cited line left blank
  const unread = (sectionOf(lines.map((line, at) => cited.has(at) ? '' : line).join('\n'), 'Findings') ?? '').split('\n').find((line) => markerOf(line) !== null && !findingHeading.test(line))
  if (unread !== undefined) return `its ## Findings section has a finding heading Pit View cannot read: "${clip(unread, 80)}"; a finding is written **[P1] Title**`
  const read = draftFindings(text)
  const summaryLines = sectionLines(lines, 'Summary')
  const elsewhere = lines.find((line, at) => !findingsLines.has(at) && !cited.has(at) && (findingHeading.test(line) || (markerOf(line) !== null && !(summaryLines.has(at) && priorityLabel(line)) && !namesRead(line, read))))
  if (elsewhere !== undefined) return `the draft has a finding heading outside its ## Findings section that Pit View did not read: "${clip(elsewhere, 80)}"; every finding is written **[P1] Title** under ## Findings`
  if (read.length > 0) return null
  const notClean = 'its ## Findings section holds no finding Pit View can read, but the draft is not clean'
  // the closing notes follow the findings after a --- rule, with no heading between; every line of the section was scanned for a marker above, so a rule hides nothing
  const findingsText = section.split(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/m)[0] ?? ''
  if (findingsText.trim() !== '' && !saysNoFindings(findingsText)) return `${notClean}: its ## Findings section does not say No actionable findings.`
  if (!saysNoFindings(sectionOf(normal, 'Summary') ?? '')) return `${notClean}: its ## Summary does not say No actionable findings.`
  const recommendation = /^\s*(?:[-*]\s+)?(?:\*\*)?Merge recommendation:?(?:\*\*)?:?\s*(.*)$/im.exec(normal)?.[1] ?? ''
  const against = /fix before merge|do not merge/i.exec(recommendation)?.[0]
  if (against !== undefined) return `${notClean}: its merge recommendation is "${against.toLowerCase()}"`
  if (verdict === 'changesRequested') return `${notClean}: its result.json gives the verdict changesRequested`
  return null
}

// a list of findings in words, for a problem or a reason: P1 "Title", or none
const findingWords = (findings: readonly DraftFinding[]): string => findings.length === 0 ? 'none' : listWords(findings.map((found) => `${found.priority} "${found.summary}"`))

// whether two lists hold the same findings, each by its title (whitespace collapsed, in any case) and its priority, in any order and with the same count
const sameFindings = (one: readonly DraftFinding[], other: readonly DraftFinding[]): boolean => {
  const keys = (list: readonly DraftFinding[]): string[] => list.map((found) => `${found.priority} ${titleKey(found.summary)}`).sort()
  const [a, b] = [keys(one), keys(other)]
  return a.length === b.length && a.every((key, index) => key === b[index])
}

// why a result.json beside a draft does not list the draft's findings, or null when it lists exactly them (or there is no result.json): the draft is the source of a reviewer's findings, so a list that differs from it is an invalid output, never one that stands in for it
export const resultDisagrees = (draft: string, result: Pick<ReviewResult, 'findings'> | null): string | null => {
  if (result === null) return null
  const drafted = draftFindings(draft)
  if (sameFindings(drafted, result.findings)) return null
  return `its result.json lists other findings than its draft: the draft raises ${findingWords(drafted)}, and the result.json lists ${findingWords(result.findings)}`
}

// the consolidation record the consolidator writes into its own folder (consolidator/consolidation.json, the one folder of the run's that a sandboxed runner may write besides the reports folder): every finding any draft raised, with the reviewer slot that raised it, its original and final priority, what became of it, and for a finding dropped or lowered, the code that refutes it. Pit View checks it; it is never posted
export type Disposition = 'kept' | 'merged' | 'dropped' | 'reranked'
export const dispositions: readonly Disposition[] = ['kept', 'merged', 'dropped', 'reranked']
// quote is the code at line, copied from the pinned commit: Pit View reads that line there and compares the two
export type Refutation = { file: string, line: number, quote: string, reason: string }
export type RecordFinding = {
  slot: number
  summary: string
  original: Priority
  // null for a dropped finding
  final: Priority | null
  disposition: Disposition
  // the kept finding a merged one went into
  mergedInto: string | null
  refutation: Refutation | null
  // set by Pit View on a priority it put back, since the consolidator lowered it with no refutation
  restored?: true
}
export const recordSchema = 'pit-view/consolidation@1'
export type ConsolidationRecord = { schema: typeof recordSchema, findings: RecordFinding[] }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isPriority = (value: unknown): value is Priority => priorities.includes(value as Priority)

const parseFinding = (value: unknown, index: number): RecordFinding => {
  const where = `findings[${index}]`
  if (!isObject(value)) throw new Error(`${where} must be an object`)
  const { slot, summary, original, final, disposition, mergedInto, refutation } = value
  if (!Number.isInteger(slot) || (slot as number) < 1) throw new Error(`${where}.slot must be a reviewer number from 1`)
  if (typeof summary !== 'string' || summary.trim() === '') throw new Error(`${where}.summary must be text`)
  if (!isPriority(original)) throw new Error(`${where}.original must be P0, P1, P2, or P3`)
  if (final !== null && !isPriority(final)) throw new Error(`${where}.final must be P0, P1, P2, P3, or null`)
  if (!dispositions.includes(disposition as Disposition)) throw new Error(`${where}.disposition must be kept, merged, dropped, or reranked`)
  if (mergedInto !== undefined && mergedInto !== null && typeof mergedInto !== 'string') throw new Error(`${where}.mergedInto must be text or null`)
  let parsed: Refutation | null = null
  if (refutation !== undefined && refutation !== null) {
    if (!isObject(refutation)) throw new Error(`${where}.refutation must be an object or null`)
    const { file, line, quote, reason } = refutation
    if (typeof file !== 'string' || typeof reason !== 'string' || typeof line !== 'number') throw new Error(`${where}.refutation must hold file, line, quote, and reason`)
    if (quote !== undefined && typeof quote !== 'string') throw new Error(`${where}.refutation.quote must be text`)
    parsed = { file, line, quote: quote ?? '', reason }
  }
  return { slot: slot as number, summary, original, final: final as Priority | null, disposition: disposition as Disposition, mergedInto: (mergedInto as string | null | undefined) ?? null, refutation: parsed }
}

export const parseRecord = (text: string): Parsed<ConsolidationRecord> => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, error: 'consolidation.json is not valid JSON' }
  }
  try {
    if (!isObject(value) || value.schema !== recordSchema) throw new Error(`the schema must be ${recordSchema}`)
    if (!Array.isArray(value.findings)) throw new Error('findings must be a list')
    return { ok: true, value: { schema: recordSchema, findings: value.findings.map(parseFinding) } }
  } catch (error) {
    return { ok: false, error: `consolidation.json: ${(error as Error).message}` }
  }
}

export type Raised = { slot: number, findings: readonly DraftFinding[] }
export type RecordCheck = { record: ConsolidationRecord, problems: string[] }

// the reasons that argue severity rather than code, which a P0, P1, or P2 dropped may not rest on, matched as whole words in any case. This list is the only check of what a reason says: Pit View verifies that a refutation cites a real line at the pinned commit and quotes it, but a reason that argues severity in other words, while citing real code, passes
export const severityPhrases: readonly string[] = ['covered by', 'the weekly sweep', 'low risk', 'unlikely', 'out of scope', 'not important', 'minor']

// a title as the record and a draft are matched by: whitespace collapsed, in any case
const titleKey = (summary: string): string => summary.replace(/\s+/g, ' ').trim().toLowerCase()
const flatCode = (text: string): string => text.replace(/\s+/g, ' ').trim()
const fileLines = (text: string): string[] => {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}
const severityPhrase = (reason: string): string | null =>
  severityPhrases.find((phrase) => new RegExp(`(?<![\\p{L}\\p{N}_])${phrase.replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}_])`, 'iu').test(reason)) ?? null

// Pit View's check of the record, which the model cannot waive (section 8 of DESIGN.md, Launching runs, Tandem). The record is matched to the drafts, not counted: every finding each draft raised (by its slot and its title) appears exactly once, with its true original priority, and an entry no draft raised is refused. A finding dropped, or lowered below its original priority (merged into a finding of lower priority counts as lowered, the target's priority being the merged finding's), carries a refutation that cites a line that exists at the pinned commit, quotes that line, and gives a sentence; a P0, P1, or P2 dropped on a reason that argues severity (severityPhrases) is refused even so. A lowered finding without a sound refutation is put back to its original priority, a merge target raised to it. Any problem stops the run for the owner
export const checkRecord = async (record: ConsolidationRecord, raised: readonly Raised[], textAt: (path: string) => Promise<string | null>): Promise<RecordCheck> => {
  const problems: string[] = []
  // each entry's true original priority: the draft's, once the entry is matched to a finding the draft raised
  const truth: Priority[] = record.findings.map((entry) => entry.original)
  const matched = new Set<number>()
  for (const reviewer of raised) {
    const titles = [...new Set(reviewer.findings.map((found) => titleKey(found.summary)))]
    for (const title of titles) {
      const drafted = reviewer.findings.filter((found) => titleKey(found.summary) === title)
      const entries = record.findings.flatMap((entry, index) => entry.slot === reviewer.slot && titleKey(entry.summary) === title ? [index] : [])
      entries.forEach((index) => matched.add(index))
      const shown = drafted[0]!.summary
      // the same priority first, then what is left paired in order: a pair that differs is a wrong original priority
      const leftDrafted = [...drafted.map((found) => found.priority)]
      const leftEntries: number[] = []
      for (const index of entries) {
        const at = leftDrafted.indexOf(record.findings[index]!.original)
        if (at >= 0) leftDrafted.splice(at, 1)
        else leftEntries.push(index)
      }
      while (leftDrafted.length > 0 && leftEntries.length > 0) {
        const priority = leftDrafted.shift()!
        const index = leftEntries.shift()!
        truth[index] = priority
        problems.push(`Reviewer ${reviewer.slot}'s "${shown}" is recorded as ${record.findings[index]!.original}, but its draft raised it as ${priority}.`)
      }
      for (const priority of leftDrafted) problems.push(`Reviewer ${reviewer.slot}'s ${priority} "${shown}" is not in the record.`)
      if (leftEntries.length > 0) problems.push(`Reviewer ${reviewer.slot}'s "${shown}" is in the record ${entries.length} times, but its draft raised it ${drafted.length === 1 ? 'once' : `${drafted.length} times`}.`)
    }
  }
  record.findings.forEach((entry, index) => {
    if (!matched.has(index)) problems.push(`The record lists Reviewer ${entry.slot}'s "${entry.summary}", which no draft raised.`)
  })

  // why a refutation does not stand, or null when it does
  const refutationProblem = async (refutation: Refutation | null, what: string, severityMatters: boolean): Promise<string | null> => {
    if (refutation === null || refutation.file.trim() === '' || !Number.isInteger(refutation.line) || refutation.line < 1) return `${what} with no file:line in the code that refutes it`
    const where = `${refutation.file}:${refutation.line}`
    const text = await textAt(refutation.file).catch(() => null)
    if (text === null) return `${what} citing ${refutation.file}, which is not in the pinned commit`
    const lines = fileLines(text)
    if (refutation.line > lines.length) return `${what} citing ${where}, past the end of the file (${lines.length} line${lines.length === 1 ? '' : 's'}) at the pinned commit`
    const quoted = refutation.quote.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '')
    if (flatCode(quoted) === '') return `${what} citing ${where} with no quote of the code there`
    const span = quoted.split('\n').length
    if (flatCode(lines.slice(refutation.line - 1, refutation.line - 1 + span).join('\n')) !== flatCode(quoted)) return `${what} citing ${where}, whose quote is not the code at that line`
    if (refutation.reason.trim() === '') return `${what} with no sentence saying how ${where} refutes it`
    const phrase = severityMatters ? severityPhrase(refutation.reason) : null
    if (phrase !== null) return `${what} on a severity argument ("${phrase}"), not on the code at ${where}`
    return null
  }

  const findings: RecordFinding[] = [...record.findings]
  // every entry but a merged one: a drop or a lowered priority needs a sound refutation
  for (const [index, entry] of record.findings.entries()) {
    if (entry.disposition === 'merged') continue
    const original = truth[index]!
    if (entry.disposition !== 'dropped' && entry.final === null) {
      problems.push(`Reviewer ${entry.slot}'s ${original} "${entry.summary}" is ${entry.disposition} with no final priority.`)
      continue
    }
    const dropped = entry.disposition === 'dropped'
    const lowered = !dropped && entry.final !== null && rank(entry.final) > rank(original)
    if (!dropped && !lowered) continue
    const problem = await refutationProblem(entry.refutation, `Reviewer ${entry.slot}'s ${original} "${entry.summary}" was ${dropped ? 'dropped' : `lowered to ${entry.final}`}`, dropped && rank(original) <= rank('P2'))
    if (problem === null) continue
    // on a priority disagreement the higher priority stands unless code refutes it
    if (lowered) {
      problems.push(`${problem}, so it stays ${original}.`)
      findings[index] = { ...entry, final: original, restored: true }
    } else problems.push(`${problem}.`)
  }
  // a merged entry: its priority is now its target's, so a merge into a finding of lower priority lowers it
  for (const [index, entry] of record.findings.entries()) {
    if (entry.disposition !== 'merged') continue
    const original = truth[index]!
    const who = `Reviewer ${entry.slot}'s ${original} "${entry.summary}"`
    if (entry.mergedInto === null || entry.mergedInto.trim() === '') {
      problems.push(`${who} was merged into nothing the record names.`)
      continue
    }
    const targets = findings.flatMap((candidate, at) => at !== index && (candidate.disposition === 'kept' || candidate.disposition === 'reranked') && titleKey(candidate.summary) === titleKey(entry.mergedInto!) ? [at] : [])
    if (targets.length !== 1) {
      problems.push(`${who} was merged into "${entry.mergedInto}", which is not one finding in the report.`)
      continue
    }
    const at = targets[0]!
    const target = findings[at]!
    if (target.final === null || rank(target.final) <= rank(original)) continue
    const problem = await refutationProblem(entry.refutation, `${who} was merged into "${target.summary}" at ${target.final}`, false)
    if (problem === null) continue
    problems.push(`${problem}, so it stays ${original}.`)
    findings[at] = { ...target, final: original, restored: true }
  }
  return { record: { ...record, findings }, problems }
}

// where the consolidated report disagrees with the record (section 8 of DESIGN.md, Launching runs, Tandem, The record check), read from the report's own Findings headings: every finding the record keeps or reranks is in the report under its title at the record's final priority and nowhere lower, and the finding a merged one went into is in the report at the priority the record gives it, so a merge can neither drop a finding nor lower it unseen. The record given is the checked one, whose lowered priorities are put back. A finding the report holds that the record does not name, such as a point from the comments check, is the report's own
export const reportDisagreements = (record: ConsolidationRecord, report: string): string[] => {
  const shown = draftFindings(report)
  const shownAt = (title: string): Priority[] => shown.filter((found) => titleKey(found.summary) === titleKey(title)).map((found) => found.priority)
  const standing = record.findings.filter((entry) => (entry.disposition === 'kept' || entry.disposition === 'reranked') && entry.final !== null)
  const problems: string[] = []
  for (const entry of standing) {
    const final = entry.final!
    const priorities = shownAt(entry.summary)
    const lower = priorities.filter((priority) => rank(priority) > rank(final))
    if (priorities.length === 0) problems.push(`Reviewer ${entry.slot}'s ${final} "${entry.summary}" is ${entry.disposition} in the record, but the report does not hold it.`)
    else if (!priorities.includes(final)) problems.push(`Reviewer ${entry.slot}'s "${entry.summary}" is ${final} in the record, but the report shows it as ${listWords(priorities)}.`)
    else if (lower.length > 0) problems.push(`Reviewer ${entry.slot}'s "${entry.summary}" is ${final} in the record, but the report also shows it as ${listWords(lower)}.`)
  }
  for (const entry of record.findings) {
    if (entry.disposition !== 'merged' || entry.mergedInto === null) continue
    // a target that is not one finding of the record is the record check's problem already
    const targets = standing.filter((candidate) => candidate !== entry && titleKey(candidate.summary) === titleKey(entry.mergedInto!))
    if (targets.length !== 1) continue
    const target = targets[0]!
    const priorities = shownAt(target.summary)
    if (priorities.length === 0) problems.push(`Reviewer ${entry.slot}'s ${entry.original} "${entry.summary}" was merged into "${target.summary}", which the report does not hold.`)
    else if (!priorities.includes(target.final!)) problems.push(`Reviewer ${entry.slot}'s ${entry.original} "${entry.summary}" was merged into "${target.summary}", which the report shows as ${listWords(priorities)}, not ${target.final}.`)
  }
  return problems
}

// why the consolidator's result.json does not describe its report, or null when it lists exactly the report's findings with the verdict they give: the report is what posts, so a result that says otherwise (an approval beside a P1, say) is never what the run records
export const resultReportDisagreement = (report: string, result: Pick<ReviewResult, 'findings' | 'verdict'>): string | null => {
  const shown = draftFindings(report)
  if (!sameFindings(shown, result.findings)) return `The result.json beside the report lists other findings than the report: the report holds ${findingWords(shown)}, and the result.json lists ${findingWords(result.findings)}.`
  const verdict = shown.some((found) => rank(found.priority) <= rank('P2')) ? 'changesRequested' : 'clean'
  if (result.verdict !== verdict) return `The result.json beside the report gives the verdict ${result.verdict ?? 'null'}, but the report's findings give ${verdict}.`
  return null
}

export type PostDecision = { post: true } | { post: false, reason: NotPostedReason, note: string }

// the reviewers by the labels the record, the drafts, and the drawer use for them (Reviewer 2, reviewer #2, or Reviewer two): never words a posted report may carry
const reviewerLabel = /(?<![\p{L}\p{N}_])reviewer\s*#?\s*(?:\d+|one|two|three|four|five)(?![\p{L}\p{N}_])/iu
const dispositionWord = /(?<![\p{L}\p{N}_])(?:kept|merged|dropped|reranked)(?![\p{L}\p{N}_])/iu
const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
// text as the record scan compares it: entities decoded, Markdown markers and every other mark that is not a letter or a digit dropped, whitespace collapsed, in any case, so a reason is found however it is quoted, emphasized, or punctuated
const scanWords = (text: string): string => ` ${normalizeForScan(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `

// where a posted body repeats the consolidation record, in words for a refusal, or null (section 8 of DESIGN.md, Launching runs, Tandem, What the record scan finds). The scan does not depend on the consolidator copying the record exactly: it finds any reason of four words or more however it is punctuated or emphasized, a refutation's file and line (by its path or its file name, as file:line, file#Lline, or file line n) in the same paragraph as a disposition word (kept, merged, dropped, or reranked), a reviewer by its label, and the record's own heading, table, schema, or fields. A paraphrase that keeps none of these is not found, so the record's content restated in other words is not stopped here
export const recordInText = (report: string, record: ConsolidationRecord | null): string | null => {
  if (reviewerLabel.test(normalizeForScan(report))) return 'it names a reviewer by its label'
  if (/pit-view\/consolidation@1|consolidation\s+record|"(?:disposition|mergedInto|refutation)"\s*:/i.test(report)) return 'it holds the consolidation record'
  const lines = report.split('\n')
  if (lines.some((line) => /^\s{0,3}#{1,6}\s.*(?:consolidation|disposition)/i.test(line))) return 'it holds the consolidation record\'s heading'
  if (lines.some((line) => /^\s*\|/.test(line) && (/(?<![\p{L}])disposition(?![\p{L}])/iu.test(line) || (/(?<![\p{L}])original(?![\p{L}])/iu.test(line) && /(?<![\p{L}])final(?![\p{L}])/iu.test(line))))) return 'it holds the consolidation record\'s table'
  const findings = record?.findings ?? []
  const body = scanWords(report)
  for (const entry of findings) {
    const reason = entry.refutation === null ? '' : scanWords(entry.refutation.reason)
    if (reason.trim().split(' ').length >= 4 && body.includes(reason)) return 'it repeats a reason from the consolidation record'
  }
  const paragraphs = report.split(/\n\s*\n/)
  for (const entry of findings) {
    const refutation = entry.refutation
    if (refutation === null || refutation.file.trim() === '') continue
    const name = refutation.file.split('/').pop() ?? refutation.file
    const cited = new RegExp(`(?<![\\w.-])(?:[\\w.-]+/)*${escapeRegex(name)}(?:\\s*:\\s*|#L|,?\\s+line\\s+)${refutation.line}(?!\\d)`, 'i')
    if (paragraphs.some((paragraph) => cited.test(paragraph) && dispositionWord.test(paragraph))) return `it cites ${refutation.file}:${refutation.line} beside a disposition from the consolidation record`
  }
  return null
}

// what Pit View knows of a review in tandem when it judges its report for a post: whether it ended degraded, its consolidation record as checked (null when there is none), and what the record check could not accept
export type GateFacts = { degraded: boolean, record: ConsolidationRecord | null, problems: readonly string[] }
export type GateRefusal = { reason: 'degraded' | 'reportRefused', note: string }

// the one check before any post of a review in tandem's report, on every path that can send one to GitHub: the conductor's own post, Post it, the stored report's post button, a Retry's, and a scheduled run's (section 8 of DESIGN.md, Launching runs, Tandem). A degraded review never posts; a record that is missing or did not pass Pit View's check refuses the post, and so does a report that disagrees with the record (reportDisagreements); and so does a report that names any registry id or full slug, a model the run may start, a provider, a runner, a vendor, a term for AI, a review-mode word (tandem, consolidator, or degraded), a reviewer by its label, or anything of the consolidation record. Null when the report may go. No click overrides it
export const postGate = (report: string, names: readonly ModelEntry[], facts: GateFacts): GateRefusal | null => {
  if (facts.degraded) return { reason: 'degraded', note: 'a reviewer is missing, so nothing is posted' }
  if (facts.record === null) return { reason: 'reportRefused', note: 'there is no consolidation record Pit View accepted: nothing is posted' }
  if (facts.problems.length > 0) return { reason: 'reportRefused', note: 'the consolidation record did not pass Pit View\'s check: nothing is posted' }
  const disagreements = reportDisagreements(facts.record, report)
  if (disagreements.length > 0) return { reason: 'reportRefused', note: `the report does not agree with the consolidation record: ${disagreements.join(' ').replace(/\.$/, '')}, so nothing is posted` }
  const hits = namesInText({ registry: [...names] }, report)
  if (hits.length > 0) return { reason: 'reportRefused', note: `the report names ${listWords(hits.map((hit) => `"${hit.term}"`))}: nothing is posted` }
  const leak = recordInText(report, facts.record)
  if (leak !== null) return { reason: 'reportRefused', note: `the report ${leak.replace(/^it /, '')}: nothing is posted` }
  return null
}

// whether the consolidated report goes to the consolidator's post phase, decided by Pit View before any post: the one check (postGate) first, so a report it refuses is never offered for a post later, then whether this run may post at all
export const prePostDecision = (input: { degraded: boolean, posting: boolean, report: string, names: readonly ModelEntry[], record: ConsolidationRecord | null, problems?: readonly string[] }): PostDecision => {
  const refused = postGate(input.report, input.names, { degraded: input.degraded, record: input.record, problems: input.problems ?? [] })
  if (refused !== null) return { post: false, ...refused }
  if (!input.posting) return { post: false, reason: 'noPost', note: 'this run does not post: nothing is posted' }
  return { post: true }
}

// the job: what the conductor process runs from the plan the server wrote into the run folder

// one child the job may spawn: who it is (its label, its role, and the model it records), where its files go, and its command line, built by the server from the launcher's own runner table
export type ChildRole = 'reviewer' | 'consolidator' | 'poster' | 'statusCheck'
export type ChildLaunch = {
  // the words notes and drafts.json use for it: Reviewer 1, Consolidator; never a model or a runner
  label: string
  role: ChildRole
  id: string | null
  runner: ModelRunner
  provider: string
  model: string | null
  // its own folder: its output, its events, its result, and for a reviewer its draft
  dir: string
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  // what goes to its stdin, which stays open until its stream's result event on Claude; null for a child whose stdin is closed from the start
  stdin: string | null
  // files written before the spawn: a hermes prompt, the run's extra instructions
  files: { path: string, text: string }[]
}

// one reviewer: its first launch and its one retry on the pinned fallback, each with why it cannot run now when it cannot
// reuse is, for a retry of a degraded review, the draft this reviewer left in the run it retries, on the same commit, with the provenance of the attempt that wrote it there (its attempt number, whether it was the pinned fallback, and its model): it is copied into that attempt's folder and checked, recorded under that provenance, and the reviewer is not started again unless the copy fails its checks
export type Reuse = { path: string, attempt: number, fallback: boolean, id: string | null, runner: ModelRunner, provider: string, model: string | null }
export type ReviewerPlan = { slot: number, first: ChildLaunch, unavailable: string | null, fallback: ChildLaunch | null, fallbackUnavailable: string | null, reuse?: Reuse | null }

export const planSchema = 'pit-view/tandem-plan@1'
export type TandemPlan = {
  schema: typeof planSchema
  repo: string
  number: number
  // the pinned commit, a full SHA
  commit: string
  runDir: string
  // the report the consolidator writes, as result.json names it (with ~), and the same file's absolute path
  report: string
  reportFile: string
  // whether the run may post at all: false for a self-review and for a scheduled run whose posting switch is off
  posting: boolean
  reviewers: ReviewerPlan[]
  consolidator: ChildLaunch
  // the consolidator's post phase, started only once Pit View's checks pass
  poster: ChildLaunch
  // the status check's launch; each check gets its own folder and question
  statusCheck: ChildLaunch
  settings: ConductorSettings
  // every name the pre-post scan looks for: the registry, the agent settings' models, and the run's own roles
  names: ModelEntry[]
  // the decision model the stall check asks first (section 18 of DESIGN.md), or null or absent for none, which leaves the status check exactly as it was
  decision?: DecisionPlan | null
}

export type TandemFs = {
  read: (path: string) => Promise<string | null>
  write: (path: string, text: string) => Promise<void>
  append: (path: string, text: string) => Promise<void>
  mkdir: (path: string) => Promise<void>
  size: (path: string) => Promise<number>
}

export const systemTandemFs: TandemFs = {
  read: (path) => readFile(path, 'utf8').catch(() => null),
  write: async (path, text) => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text)
  },
  append: async (path, text) => {
    await mkdir(dirname(path), { recursive: true })
    await appendFile(path, text)
  },
  mkdir: async (path) => {
    await mkdir(path, { recursive: true })
  },
  size: async (path) => (await stat(path).catch(() => null))?.size ?? 0,
}

export type TandemDeps = {
  clock: Clock
  timers: Timers
  fs: TandemFs
  spawn: (launch: ChildLaunch) => Child
  // a file's text at the pinned commit, or null when the path names no file there
  textAt: (path: string) => Promise<string | null>
  // the CPU time, in seconds, of every process in a child's process group, or null when it cannot be read; the watcher counts a rise as the child working
  cpuTime: (pgid: number) => Promise<number | null>
  log: (line: string) => void
  // whether the conductor is stopping or on its way out, from which point no status check starts; absent, it never is
  halted?: () => boolean
  // hands every status check, from its start, to the conductor, whose way out waits for each before it reaps
  track?: (check: Promise<unknown>) => void
  // the decision model's gate (src/decisions.ts), which the stall check goes through; absent, the status check runs alone, as it always did
  decide?: Decider
}

// why a child's exit is not a clean one, or null for exit code 0 with no signal: a part succeeds only on a clean exit and a valid output both, so a draft or a result left behind by a process that failed or was killed is not used
export const exitProblem = (exit: ChildExit): string | null => {
  if (exit.error !== null) return `cannot start: ${exit.error}`
  if (exit.signal !== null) return `it was killed by ${exit.signal}`
  if (exit.code === null) return 'it ended with no exit code'
  if (exit.code !== 0) return `it exited with code ${exit.code}`
  return null
}

// how each role ended, as conductor.json, request.json, and the run row's models record it
export type RoleOutcome = 'done' | 'failed' | 'timedOut' | 'stalled' | 'invalidDraft' | 'unavailable'
export type ConductorRole = { role: 'reviewer' | 'consolidator', slot: number | null, attempt: number, id: string | null, runner: ModelRunner, provider: string, model: string | null, fallback: boolean, outcome: RoleOutcome, detail: string | null }
export type StatusCheckLine = { slot: number | null, attempt: number, at: string, answer: string, line: string }
export const conductorSchema = 'pit-view/conductor@1'
export type ConductorRecord = {
  schema: typeof conductorSchema
  commit: string
  degraded: boolean
  roles: ConductorRole[]
  statusChecks: StatusCheckLine[]
  // the consolidation record's path, and Pit View's reading of it: the record with any lowered priority put back, and what it could not accept
  record: string | null
  checked: ConsolidationRecord | null
  problems: string[]
}

export type TandemEnd = { status: 'done' | 'failed' | 'needsInput' }

const outcomeOf: Readonly<Record<AttemptEnd, RoleOutcome>> = { succeeded: 'done', failed: 'failed', timedOut: 'timedOut', stalled: 'stalled', invalid: 'invalidDraft', unavailable: 'unavailable' }

const draftOf = (launch: ChildLaunch): string => join(launch.dir, 'draft.md')

// why an attempt did not succeed, in words that name no model or runner
const attemptWords = (attempt: AttemptRecord): string => {
  const detail = attempt.detail ?? 'no reason recorded'
  if (attempt.end === 'invalid') return `its draft failed its checks (${detail})`
  if (attempt.end === 'timedOut') return `it ${detail}`
  if (attempt.end === 'stalled') return `it stalled (${detail})`
  if (attempt.end === 'unavailable') return `its model could not run (${detail})`
  return `it failed (${detail})`
}

const missingWhy = (attempts: readonly AttemptRecord[]): string => {
  const [first, retry] = attempts
  if (first === undefined) return 'it never ran'
  if (retry === undefined) return attemptWords(first)
  if (retry.end === first.end) return `${attemptWords(first)}, and so did the retry on the pinned fallback (${retry.detail ?? 'no reason recorded'})`
  return `${attemptWords(first)}, and the retry on the pinned fallback: ${attemptWords(retry)}`
}

const listWords = (items: readonly string[]): string =>
  items.length <= 1 ? items.join('') : items.length === 2 ? `${items[0]} and ${items[1]}` : `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`

const clip = (text: string, length = 200): string => text.length > length ? `${text.slice(0, length)}…` : text

// the result.json the run ends with, the review-result@1 every review writes, so the engine settles it as any review
const finalResult = (plan: TandemPlan, patch: Partial<ReviewResult>): ReviewResult => ({
  schema: 'pit-crew/review-result@1',
  command: 'review-pr',
  status: 'done',
  target: { repo: plan.repo, pr: plan.number },
  reviewed: { kind: 'commit', sha: plan.commit },
  verdict: null,
  recommendation: null,
  findings: [],
  ci: null,
  fixAttempts: 0,
  posted: null,
  notPostedReason: null,
  report: null,
  question: null,
  error: null,
  ...patch,
})

// a reviewer's result.json: none, a review result, or one that is there but cannot be read, which makes the attempt invalid as a draft that fails its checks does, since a reviewer under --emit-json always writes one
const reviewerResultIn = async (fs: TandemFs, dir: string): Promise<{ ok: true, value: ReviewResult | null } | { ok: false, reason: string }> => {
  const text = await fs.read(join(dir, 'result.json'))
  if (text === null) return { ok: true, value: null }
  const parsed = parseResult(text)
  if (!parsed.ok) return { ok: false, reason: `its result.json cannot be read: ${parsed.error}` }
  if (parsed.value.schema !== 'pit-crew/review-result@1') return { ok: false, reason: `its result.json cannot be read: it is a ${parsed.value.schema}, not a review result` }
  return { ok: true, value: parsed.value }
}

const reviewResultIn = async (fs: TandemFs, dir: string): Promise<ReviewResult | null> => {
  const text = await fs.read(join(dir, 'result.json'))
  if (text === null) return null
  const parsed = parseResult(text)
  return parsed.ok && parsed.value.schema === 'pit-crew/review-result@1' ? parsed.value : null
}

export const runTandem = async (plan: TandemPlan, deps: TandemDeps): Promise<TandemEnd> => {
  const { fs, clock } = deps
  const now = (): string => new Date(clock.now()).toISOString()
  let writes: Promise<void> = Promise.resolve()
  // events.jsonl lines, one at a time and in order
  const event = (step: StepName, state: StepState, note: string | null = null): Promise<void> => {
    writes = writes.then(() => fs.append(join(plan.runDir, 'events.jsonl'), `${JSON.stringify({ at: now(), step, state, note })}\n`)).catch((error: unknown) => deps.log(`cannot write events.jsonl: ${(error as Error).message}`))
    return writes
  }
  const roles: ConductorRole[] = []
  const statusChecks: StatusCheckLine[] = []
  const record: ConductorRecord = { schema: conductorSchema, commit: plan.commit, degraded: false, roles, statusChecks, record: null, checked: null, problems: [] }
  const saveRecord = (): Promise<void> => fs.write(join(plan.runDir, 'conductor.json'), `${JSON.stringify(record, null, 2)}\n`)
  const end = async (result: ReviewResult): Promise<TandemEnd> => {
    await writes
    await saveRecord()
    await fs.write(join(plan.runDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
    return { status: result.status }
  }
  // a line a status check wrote can name a model, so a line that does is cut to its answer
  const scrubbed = (line: string): string => namesInText({ registry: plan.names }, line).length > 0 ? line.split(/[\s:,]/)[0] ?? 'unknown' : line

  // every child's folder and its files, made before anything is spawned
  const launches = [...plan.reviewers.flatMap((reviewer) => [reviewer.first, ...(reviewer.fallback === null ? [] : [reviewer.fallback])]), plan.consolidator, plan.poster]
  for (const launch of launches) {
    await fs.mkdir(launch.dir)
    for (const file of launch.files) await fs.write(file.path, file.text)
  }

  const nameOf = (run: StepRun<ChildLaunch>): string => run.role === 'reviewer' ? `Reviewer ${run.slot}` : run.role === 'consolidator' ? 'The consolidator' : 'The post'
  const checks = new Map<string, number>()
  // why a status check may not start now, or null when it may: its attempt has settled, or the conductor is stopping or on its way out. It is asked before the check's first wait, after each of its waits, and just before it spawns, so a check whose part ended meanwhile starts nothing
  const checkBarred = (watch: AttemptWatch): string | null => watch.settled() ? 'unknown: the part ended before its status check started' : deps.halted?.() === true ? 'unknown: the run is ending, so no status check starts' : null
  const statusCheck = async (run: StepRun<ChildLaunch>, launch: ChildLaunch, watch: AttemptWatch): Promise<string> => {
    let barred = checkBarred(watch)
    if (barred !== null) return barred
    const key = `${run.slot}-${run.key.endsWith('fallback') ? 2 : 1}`
    const count = (checks.get(key) ?? 0) + 1
    checks.set(key, count)
    const dir = join(plan.runDir, 'status', `${run.slot}-${launch === run.first.launch ? 1 : 2}-${count}`)
    const stream = ((await fs.read(join(launch.dir, 'stream.jsonl'))) ?? '').slice(-3000)
    barred = checkBarred(watch)
    if (barred !== null) return barred
    const tail = stream + ((await fs.read(join(launch.dir, 'stderr.log'))) ?? '').slice(-1000)
    barred = checkBarred(watch)
    if (barred !== null) return barred
    // the status check #1109 defines: a short Claude run on the status check model, which reads the tail and answers one line
    const haiku = async (): Promise<string> => {
      const question = [
        'You are checking on another agent run that has written no output for several minutes. You only read; you change nothing, run nothing, and post nothing.',
        'Below is the end of its output. Answer with exactly one line that starts with one word: working (it is still doing something that takes time), stuck (it has stopped making progress or is waiting on something that will not come), or asking (it is waiting for an answer from a person). After the word, a colon and a few words saying why.',
        'Answer working, stuck, or asking, and nothing else.',
        '',
        tail === '' ? '(it has written no output at all)' : tail,
      ].join('\n')
      const child: ChildLaunch = { ...plan.statusCheck, label: `Status check of ${nameOf(run)}`, dir, stdin: question, files: [] }
      await fs.mkdir(dir)
      // the last ask, with nothing awaited between it and the spawn
      barred = checkBarred(watch)
      if (barred !== null) return barred
      const spawned = deps.spawn(child)
      let exited = false
      const ended = spawned.exited.then(() => {
        exited = true
      })
      // the check is short: one that has not answered in two minutes is ended as a timed-out attempt is, and answers nothing, and one whose attempt settles meanwhile is ended at once, since its answer would be acted on by nothing. Either way its answer is read only once its process group is gone, whatever its process left in it included
      let bound: unknown = null
      await Promise.race([ended, watch.ended, new Promise<void>((resolveBound) => {
        bound = deps.timers.set(() => resolveBound(), 2 * 60_000)
      })])
      deps.timers.clear(bound)
      await endGroup(spawned, () => exited, deps.timers, plan.settings.killGraceMs)
      const answer = ((await fs.read(join(dir, 'stream.jsonl'))) ?? '').split('\n').map((line) => line.trim()).find((line) => line !== '') ?? 'unknown: the status check gave no answer'
      return clip(scrubbed(answer))
    }
    if (deps.decide === undefined) return haiku()
    // with a decision model set, the gate asks it first: in shadow it only records its answer beside the status check's, and otherwise a confident answer is the check's line and an unconfident one falls through to the status check
    return deps.decide({
      point: 'stallCheck',
      subject: `${plan.repo}#${plan.number} ${nameOf(run)}`,
      state: tail === '' ? '(it has written no output at all)' : tail,
      asked: stallQuestion,
      existing: haiku,
      labelOf: (line) => {
        const answer = statusAnswerOf(line)
        return answer === 'unknown' ? null : answer
      },
      fromModel: (label, confidence) => `${label}: the decision model's answer, at confidence ${confidence.toFixed(2)}`,
    })
  }
  const conductorDeps = (step: StepName, judge: (launch: ChildLaunch, exit: ChildExit) => Promise<Judged>): ConductorDeps<ChildLaunch> => ({
    clock: deps.clock,
    timers: deps.timers,
    spawn: deps.spawn,
    // the child's files (its output, its events, and its draft) and its process group's CPU time: a child is stalled only when none of them has moved for the stall window, so one that thinks or runs a quiet command for minutes is not
    activity: async (launch, child) => {
      const sizes = await Promise.all(['stream.jsonl', 'stderr.log', 'events.jsonl', 'draft.md'].map((name) => fs.size(join(launch.dir, name))))
      const cpu = child.pid == null ? null : await deps.cpuTime(child.pid).catch(() => null)
      return `${sizes.reduce((sum, size) => sum + size, 0)}:${cpu ?? '-'}`
    },
    judge,
    statusCheck: (run, launch, watch) => {
      const check = statusCheck(run, launch, watch)
      deps.track?.(check)
      return check
    },
    onEvent: (seen: ConductorEvent) => {
      const name = seen.key === 'consolidator' ? 'The consolidator' : seen.key === 'poster' ? 'The post' : `Reviewer ${seen.slot}`
      if (seen.kind === 'statusChecked') {
        statusChecks.push({ slot: seen.key.startsWith('reviewer') ? seen.slot : null, attempt: seen.attempt, at: now(), answer: seen.answer, line: seen.line })
        const note = `${name} stalled; status check: ${seen.line}`
        deps.log(note)
        void event(step, 'started', note)
      } else if (seen.kind === 'started' && seen.fallback) {
        void event(step, 'started', `${name}: retrying on the pinned fallback`)
      } else if (seen.kind === 'ended' && seen.end !== 'succeeded') {
        void event(step, 'started', `${name}: ${seen.end === 'timedOut' ? 'timed out' : seen.end === 'invalid' ? 'its draft failed its checks' : seen.end}`)
      }
    },
    settings: plan.settings,
  })
  const rolesOf = (outcome: RunOutcome<ChildLaunch>, launches: { first: ChildLaunch, fallback: ChildLaunch | null }, role: ConductorRole['role']): ConductorRole[] =>
    outcome.attempts.map((attempt) => {
      const launch = attempt.fallback ? launches.fallback ?? launches.first : launches.first
      return { role, slot: role === 'reviewer' ? outcome.slot : null, attempt: attempt.attempt, id: launch.id, runner: launch.runner, provider: launch.provider, model: launch.model, fallback: attempt.fallback, outcome: outcomeOf[attempt.end], detail: attempt.detail === null ? null : clip(scrubbed(attempt.detail)) }
    })

  await event('resolveBase', 'started')
  await event('resolveBase', 'done', `pinned ${plan.commit.slice(0, 7)}`)
  await event('review', 'started', `${plan.reviewers.length} reviewers`)

  // a retry's surviving drafts, copied in from the run it retries once each passes its checks again: each into the folder of the attempt that wrote it, and recorded as that attempt, on the model that ran it, so the run's record says what actually produced the draft
  const reused = new Map<number, { outcome: RunOutcome<ChildLaunch>, launch: ChildLaunch }>()
  for (const reviewer of plan.reviewers) {
    const reuse = reviewer.reuse
    if (reuse == null) continue
    const text = await fs.read(reuse.path)
    if (text === null || !validateDraft(text, plan.commit).ok || draftFindingsProblem(text, null) !== null) continue
    const launch: ChildLaunch = { ...reviewer.first, label: reuse.attempt === 1 ? `Reviewer ${reviewer.slot}` : `Reviewer ${reviewer.slot} fallback`, id: reuse.id, runner: reuse.runner, provider: reuse.provider, model: reuse.model, dir: join(plan.runDir, 'reviewers', `${reviewer.slot}-${reuse.attempt}`) }
    await fs.mkdir(launch.dir)
    await fs.write(draftOf(launch), text)
    reused.set(reviewer.slot, { launch, outcome: { key: `reviewer-${reviewer.slot}`, role: 'reviewer', slot: reviewer.slot, state: 'succeeded', launch, attempts: [{ attempt: reuse.attempt, fallback: reuse.fallback, end: 'succeeded', detail: 'reused from the run it retries', startedAt: null, endedAt: now() }] } })
  }
  const running = plan.reviewers.filter((reviewer) => !reused.has(reviewer.slot))

  // the reviewers: an attempt succeeds only with a clean exit (code 0, no signal), a draft that exists and passes Pit View's draft checks (validateDraft), a result.json that is absent or can be read, a ## Findings section that parses under the draft format (draftFindingsProblem), and no result.json that lists other findings than the draft (resultDisagrees)
  const ran = await runStep(running.map((reviewer): StepRun<ChildLaunch> => ({
    key: `reviewer-${reviewer.slot}`,
    role: 'reviewer',
    slot: reviewer.slot,
    commit: plan.commit,
    first: { launch: reviewer.unavailable === null ? reviewer.first : null, unavailable: reviewer.unavailable },
    fallback: reviewer.fallback === null ? null : { launch: reviewer.fallbackUnavailable === null ? reviewer.fallback : null, unavailable: reviewer.fallbackUnavailable },
  })), conductorDeps('review', async (launch, exit) => {
    const unclean = exitProblem(exit)
    if (unclean !== null) return { ok: false, end: 'failed', detail: unclean }
    const text = await fs.read(draftOf(launch))
    if (text === null || text.trim() === '') return { ok: false, end: 'failed', detail: 'it wrote no draft' }
    const checked = validateDraft(text, plan.commit)
    if (!checked.ok) return { ok: false, end: 'invalid', detail: checked.reason }
    // a result.json that is there but cannot be read is an invalid output, never one that is ignored
    const result = await reviewerResultIn(fs, launch.dir)
    if (!result.ok) return { ok: false, end: 'invalid', detail: result.reason }
    // a draft whose findings cannot be read is not a draft with no findings
    const unreadable = draftFindingsProblem(text, result.value?.verdict ?? null)
    if (unreadable !== null) return { ok: false, end: 'invalid', detail: unreadable }
    // the draft is the source of the reviewer's findings: a result.json beside it that lists others is an invalid output, retried on the fallback as any other
    const disagrees = resultDisagrees(text, result.value)
    return disagrees === null ? { ok: true } : { ok: false, end: 'invalid', detail: disagrees }
  }))
  const reviewed = plan.reviewers.map((reviewer) => reused.get(reviewer.slot)?.outcome ?? ran[running.indexOf(reviewer)]!)
  for (const [index, outcome] of reviewed.entries()) {
    const reviewer = plan.reviewers[index]!
    const own = reused.get(reviewer.slot)?.launch
    roles.push(...rolesOf(outcome, own === undefined ? reviewer : { first: own, fallback: own }, 'reviewer'))
  }
  const surviving = reviewed.filter((outcome) => outcome.state === 'succeeded')
  const missing = reviewed.filter((outcome) => outcome.state === 'missing')
  record.degraded = missing.length > 0
  await saveRecord()
  const missingNote = missing.length === 0 ? '' : `: ${listWords(missing.map((outcome) => `Reviewer ${outcome.slot}`))} ${missing.length === 1 ? 'is' : 'are'} missing`
  if (surviving.length === 0) {
    await event('review', 'done', `0 of ${plan.reviewers.length} drafts`)
    return end(finalResult(plan, { status: 'failed', reviewed: null, error: `noDraft: every reviewer failed: ${missing.map((outcome) => `Reviewer ${outcome.slot}: ${missingWhy(outcome.attempts)}`).join('; ')}` }))
  }
  await event('review', 'done', `${surviving.length} of ${plan.reviewers.length} drafts${missingNote}`)

  // the consolidator reads what survived, and is told plainly which reviewer is missing and why
  await fs.write(join(plan.runDir, 'drafts.json'), `${JSON.stringify({
    schema: 'pit-view/drafts@1',
    commit: plan.commit,
    drafts: surviving.map((outcome) => ({ slot: outcome.slot, path: draftOf(outcome.launch!) })),
    missing: missing.map((outcome) => ({ slot: outcome.slot, why: clip(scrubbed(missingWhy(outcome.attempts)), 600) })),
  }, null, 2)}\n`)
  await event('consolidate', 'started', surviving.length === 1 ? 'one draft' : `${surviving.length} drafts`)
  // the consolidator succeeds, as a reviewer does, only on a clean exit with its result written
  const [consolidated] = await runStep([{ key: 'consolidator', role: 'consolidator', slot: 0, commit: plan.commit, first: { launch: plan.consolidator, unavailable: null }, fallback: null }], conductorDeps('consolidate', async (launch, exit) => {
    const unclean = exitProblem(exit)
    if (unclean !== null) return { ok: false, end: 'failed', detail: unclean }
    return (await reviewResultIn(fs, launch.dir)) === null ? { ok: false, end: 'failed', detail: 'it wrote no result' } : { ok: true }
  }))
  roles.push(...rolesOf(consolidated!, { first: plan.consolidator, fallback: null }, 'consolidator'))
  await saveRecord()
  const merged = consolidated!.state === 'succeeded' ? await reviewResultIn(fs, plan.consolidator.dir) : null
  if (merged === null) return end(finalResult(plan, { status: 'failed', error: `consolidationFailed: ${missingWhy(consolidated!.attempts)}` }))
  if (merged.status === 'failed') return end(finalResult(plan, { status: 'failed', error: merged.error }))
  if (merged.status === 'needsInput') return end(finalResult(plan, { status: 'needsInput', question: merged.question, verdict: merged.verdict, findings: merged.findings, report: merged.report }))
  await event('consolidate', 'done')

  // Pit View's own check of the report and the record, before anything may post
  await event('writeReport', 'started')
  const report = await fs.read(plan.reportFile)
  if (report === null) return end(finalResult(plan, { status: 'failed', error: `noReport: ${plan.report} does not exist` }))
  const base = { verdict: merged.verdict, findings: merged.findings, fixAttempts: merged.fixAttempts, report: plan.report }
  const recordPath = join(plan.consolidator.dir, 'consolidation.json')
  const recordText = await fs.read(recordPath)
  const parsedRecord = recordText === null ? null : parseRecord(recordText)
  if (parsedRecord === null || !parsedRecord.ok) {
    record.problems = [`The consolidation record ${parsedRecord === null ? 'is missing' : `cannot be read: ${parsedRecord.error}`}.`]
  } else {
    record.record = recordPath
    // each reviewer's findings come from its draft itself, the same parse for a draft it wrote now and one reused on a Retry, whatever other files lie beside it
    const raised: Raised[] = []
    for (const outcome of surviving) raised.push({ slot: outcome.slot, findings: draftFindings((await fs.read(draftOf(outcome.launch!))) ?? '') })
    const checked = await checkRecord(parsedRecord.value, raised, deps.textAt)
    record.checked = checked.record
    // the record must agree with the report it describes, and the result.json with the report it sits beside
    const described = resultReportDisagreement(report, merged)
    record.problems = [...checked.problems, ...reportDisagreements(checked.record, report), ...(described === null ? [] : [described])]
  }
  await saveRecord()
  await event('writeReport', 'done')
  if (record.problems.length > 0) {
    await event('post', 'skipped', 'the consolidation record did not pass Pit View\'s check: nothing is posted')
    return end(finalResult(plan, { ...base, status: 'needsInput', notPostedReason: null, question: `Pit View did not post this review: ${record.problems.join(' ')} The report and the consolidation record are stored; read them in the drawer, then post by hand or start a new review.` }))
  }

  const decision = prePostDecision({ degraded: record.degraded, posting: plan.posting, report, names: plan.names, record: record.checked, problems: record.problems })
  if (!decision.post) {
    await event('post', 'skipped', decision.note)
    return end(finalResult(plan, { ...base, notPostedReason: decision.reason }))
  }
  // the post phase is handed the body the check approved, byte for byte: a copy in the post's own folder, read back and compared before the post starts and again after it ends, with its hash in post-check.json, which the post checks before it posts that file and nothing else. The report file itself may change meanwhile (a later review writes the same name); the copy is what was checked
  const approved = reportHash(report)
  const bodyFile = join(plan.poster.dir, 'body.md')
  await fs.write(bodyFile, report)
  if ((await fs.read(bodyFile)) !== report) {
    await event('post', 'skipped', 'the copy of the checked report could not be written: nothing is posted')
    return end(finalResult(plan, { ...base, notPostedReason: 'reportRefused', error: 'the copy of the checked report for the post is not the report Pit View checked' }))
  }
  await fs.write(join(plan.runDir, 'post-check.json'), `${JSON.stringify({ schema: 'pit-view/post-check@2', report: plan.report, body: bodyFile, sha256: approved, commit: plan.commit }, null, 2)}\n`)
  await event('post', 'started')
  const [posting] = await runStep([{ key: 'poster', role: 'poster', slot: 0, commit: plan.commit, first: { launch: plan.poster, unavailable: null }, fallback: null }], conductorDeps('post', async (launch, exit) => {
    if (exit.error !== null) return { ok: false, end: 'failed', detail: `cannot start: ${exit.error}` }
    return (await reviewResultIn(fs, launch.dir)) === null ? { ok: false, end: 'failed', detail: 'it wrote no result' } : { ok: true }
  }))
  const post = posting!.state === 'succeeded' ? await reviewResultIn(fs, plan.poster.dir) : null
  // a post phase that left no result may or may not have posted, so it reads as a failed post, which offers nothing
  if (post === null) {
    await event('post', 'skipped', 'the post did not finish: it may or may not have landed')
    return end(finalResult(plan, { ...base, notPostedReason: 'ghFailed', error: `the post did not finish: ${missingWhy(posting!.attempts)}` }))
  }
  const posted: Posted | null = post.posted
  // the copy the post was handed must still be what the check approved; one that changed while the post ran is said plainly, since what landed may not be the checked text
  const after = await fs.read(bodyFile)
  const altered = after === null || reportHash(after) !== approved
  if (altered) deps.log('the copy of the checked report changed while the post ran')
  await event('post', posted === null ? 'skipped' : 'done', posted === null ? `not posted: ${post.notPostedReason ?? 'no reason given'}` : `posted as ${posted.form}${altered ? '; the checked copy changed while it ran' : ''}`)
  const error = altered ? `bodyChanged: the copy of the checked report changed while the post ran${posted === null ? '' : ', so what was posted may not be the checked text'}` : post.error
  return end(finalResult(plan, { ...base, ci: post.ci, posted, notPostedReason: posted === null ? post.notPostedReason : null, error }))
}
