// src/tandem.ts
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Clock, Config } from './config.ts'
import { endGroup, runStep, statusAnswerOf } from './conductor.ts'
import type { AttemptEnd, AttemptRecord, AttemptWatch, Child, ChildExit, ConductorDeps, ConductorEvent, ConductorSettings, Judged, RunOutcome, StepRun } from './conductor.ts'
import type { ModelEntry, ModelRunner, PostedTextHit } from './models.ts'
import { contextAround, namesInText, normalizeForScan } from './models.ts'
import { isStructured, listVerdict, structuredFindingsProblem, unlistedFindings, unlistedWords, withRenderedFindings } from './findings.ts'
import type { StructuredFinding } from './findings.ts'
import { parseResult } from './launcher.ts'
import type { NotPostedReason, Parsed, Priority, ReviewPart, ReviewResult, StepName, StepState } from './launcher.ts'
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

// Pit View's checks of a reviewer's draft: a draft exists, its first non-blank line is its Reviewed commit: line, a hex token on that line and the pinned commit are one a prefix of the other, and it has a ## Summary section and a ## Findings section, whose text Pit View replaces with the findings list's rendering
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
  if (!/^## Findings?(?![\p{L}\p{N}_])/mu.test(text)) return { ok: false, reason: 'the draft has no ## Findings section' }
  return { ok: true }
}

// a finding as the record check matches it: its priority and its title, from a findings list
export type DraftFinding = Pick<StructuredFinding, 'priority' | 'summary'>

// the verdict a list of findings gives: changesRequested with any P0, P1, or P2, clean otherwise
export const verdictOf = listVerdict

// the consolidation record the consolidator writes into its own folder (consolidator/consolidation.json, the one folder of the run's that a sandboxed runner may write besides the reports folder): every finding any draft raised, with the reviewer slot that raised it, its original and final priority, what became of it in the report, what became of its advice, and for a finding dropped or lowered on code, the code that refutes it. Pit View checks it; it is never posted
export type Disposition = 'kept' | 'merged' | 'dropped' | 'reranked'
export const dispositions: readonly Disposition[] = ['kept', 'merged', 'dropped', 'reranked']
// quote is the code at line, copied from the pinned commit: Pit View reads that line there and compares the two
export type Refutation = { file: string, line: number, quote: string, reason: string }
// a finding is advice, never a command (section 8 of DESIGN.md, Launching runs, Tandem, Findings are advice): adopted when the report follows it (kept, reranked, or merged), dismissed when it is set aside as refuted by the code or out of date (the code or the CI state it was raised against has changed), and superseded when it is set aside because a later instruction from the owner or a related process or task overrides it. A finding set aside is dropped from the report, and the owner sees each one in the run's log and its notification
export type AdviceDisposition = 'adopted' | 'dismissed' | 'superseded'
export const adviceDispositions: readonly AdviceDisposition[] = ['adopted', 'dismissed', 'superseded']
export type AdviceBasis = 'refuted' | 'outOfDate' | 'ownerInstruction' | 'relatedProcess'
// the bases each way of setting a finding aside may rest on
export const adviceBases: Readonly<Record<Exclude<AdviceDisposition, 'adopted'>, readonly AdviceBasis[]>> = { dismissed: ['refuted', 'outOfDate'], superseded: ['ownerInstruction', 'relatedProcess'] }
// the bases in the owner's words, for the log and a notification
export const basisWords: Readonly<Record<AdviceBasis, string>> = { refuted: 'refuted by the code', outOfDate: 'out of date', ownerInstruction: 'overridden by a later instruction from the owner', relatedProcess: 'overridden by a related process' }
// basis and reason are null for an adopted finding; for one set aside, reason says which code, change, instruction, or process, specifically
export type Advice = { disposition: AdviceDisposition, basis: AdviceBasis | null, reason: string | null }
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
  // what became of the finding's advice; absent only from a record written before the field, which the record check refuses
  advice?: Advice | null
  // set by Pit View on a priority it put back, since the consolidator lowered it with no refutation
  restored?: true
}
export const recordSchema = 'pit-view/consolidation@1'
export type ConsolidationRecord = { schema: typeof recordSchema, findings: RecordFinding[] }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isPriority = (value: unknown): value is Priority => priorities.includes(value as Priority)

const parseAdvice = (value: unknown, where: string): Advice | null => {
  if (value === undefined || value === null) return null
  if (!isObject(value)) throw new Error(`${where}.advice must be an object or null`)
  const { disposition, basis, reason } = value
  if (!adviceDispositions.includes(disposition as AdviceDisposition)) throw new Error(`${where}.advice.disposition must be adopted, dismissed, or superseded`)
  if (basis !== undefined && basis !== null && !['refuted', 'outOfDate', 'ownerInstruction', 'relatedProcess'].includes(basis as string)) throw new Error(`${where}.advice.basis must be refuted, outOfDate, ownerInstruction, relatedProcess, or null`)
  if (reason !== undefined && reason !== null && typeof reason !== 'string') throw new Error(`${where}.advice.reason must be text or null`)
  return { disposition: disposition as AdviceDisposition, basis: (basis as AdviceBasis | null | undefined) ?? null, reason: (reason as string | null | undefined) ?? null }
}

const parseFinding = (value: unknown, index: number): RecordFinding => {
  const where = `findings[${index}]`
  if (!isObject(value)) throw new Error(`${where} must be an object`)
  const { slot, summary, original, final, disposition, mergedInto, refutation, advice } = value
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
  return { slot: slot as number, summary, original, final: final as Priority | null, disposition: disposition as Disposition, mergedInto: (mergedInto as string | null | undefined) ?? null, refutation: parsed, advice: parseAdvice(advice, where) }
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
  // every entry's advice: each finding was considered, and the record says what became of it, adopted or set aside on one of the owner's grounds with the specifics, never set aside unseen (section 8 of DESIGN.md, Launching runs, Tandem, Findings are advice)
  for (const [index, entry] of record.findings.entries()) {
    const who = `Reviewer ${entry.slot}'s ${truth[index]!} "${entry.summary}"`
    const advice = entry.advice ?? null
    if (advice === null) {
      problems.push(`${who} has no advice disposition: every finding is recorded as adopted, dismissed, or superseded.`)
      continue
    }
    const dropped = entry.disposition === 'dropped'
    if (advice.disposition === 'adopted') {
      if (dropped) problems.push(`${who} is dropped, but its advice is recorded as adopted.`)
      continue
    }
    if (!dropped) {
      problems.push(`${who} is ${entry.disposition} in the report, but its advice is recorded as ${advice.disposition}.`)
      continue
    }
    const allowed = adviceBases[advice.disposition]
    if (advice.basis === null || !allowed.includes(advice.basis)) {
      problems.push(`${who} is ${advice.disposition} ${advice.basis === null ? 'on no ground' : `on the ground ${advice.basis}`}: a finding ${advice.disposition} rests on ${listWords(allowed.map((basis) => basisWords[basis]))}.`)
      continue
    }
    if ((advice.reason ?? '').trim() === '') {
      problems.push(`${who} is ${advice.disposition} as ${basisWords[advice.basis]} with no reason saying which.`)
      continue
    }
    // a ground that is not the code argues from a change, an instruction, or a process, never from severity
    const phrase = advice.basis !== 'refuted' && rank(truth[index]!) <= rank('P2') ? severityPhrase(advice.reason!) : null
    if (phrase !== null) problems.push(`${who} is ${advice.disposition} as ${basisWords[advice.basis]} on a severity argument ("${phrase}").`)
  }
  // every entry but a merged one: a drop on the code or a lowered priority needs a sound refutation
  for (const [index, entry] of record.findings.entries()) {
    if (entry.disposition === 'merged') continue
    const original = truth[index]!
    if (entry.disposition !== 'dropped' && entry.final === null) {
      problems.push(`Reviewer ${entry.slot}'s ${original} "${entry.summary}" is ${entry.disposition} with no final priority.`)
      continue
    }
    const dropped = entry.disposition === 'dropped'
    // a finding set aside as out of date or overridden rests on its advice's reason, checked above, and on no line of code
    if (dropped && entry.advice != null && entry.advice.basis !== null && entry.advice.basis !== 'refuted') continue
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

// where the consolidated report disagrees with the record (section 8 of DESIGN.md, Launching runs, Tandem, The record check), read from the report's findings list, the consolidator's result.json from which Pit View rendered the report's ## Findings section: every finding the record keeps or reranks is in the list under its title at the record's final priority and nowhere lower, and the finding a merged one went into is in the list at the priority the record gives it, so a merge can neither drop a finding nor lower it unseen. The record given is the checked one, whose lowered priorities are put back. A finding the list holds that the record does not name, such as a point from the comments check, is the report's own
export const reportDisagreements = (record: ConsolidationRecord, shown: readonly DraftFinding[]): string[] => {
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

// the lines that say which findings the consolidator set aside, and why, for the run's log, its note, and its notification: each one, never silent (section 8 of DESIGN.md, Launching runs, Tandem, Findings are advice)
export const setAsideLines = (record: ConsolidationRecord): string[] => record.findings.flatMap((entry) => {
  const advice = entry.advice ?? null
  if (advice === null || advice.disposition === 'adopted') return []
  const basis = advice.basis === null ? 'on no ground' : basisWords[advice.basis]
  return [`Set aside: Reviewer ${entry.slot}'s ${entry.original} "${entry.summary}", ${advice.disposition} as ${basis}: ${(advice.reason ?? '').trim() || 'no reason given'}`]
})

export type PostDecision = { post: true } | { post: false, reason: NotPostedReason, note: string }

// the reviewers by the labels the record, the drafts, and the drawer use for them (Reviewer 2, reviewer #2, or Reviewer two)
const reviewerLabel = /(?<![\p{L}\p{N}_])reviewer\s*#?\s*(?:\d+|one|two|three|four|five)(?![\p{L}\p{N}_])/iu
const schemaLiteral = /pit-view\/consolidation@1/i

// genuine structural leaks of the consolidation record or reviewer slot labels, returned as overridable hits for manual post paths: only the verbatim schema string and explicit Reviewer N labels, never ordinary prose, reasons, headings, or tables
export const recordHitsInText = (report: string): PostedTextHit[] => {
  const hits: PostedTextHit[] = []
  const schema = schemaLiteral.exec(report)
  if (schema !== null) hits.push({ term: recordSchema, context: contextAround(report, schema.index, schema[0].length) })
  const normalized = normalizeForScan(report)
  const label = reviewerLabel.exec(normalized)
  if (label !== null) hits.push({ term: label[0].toLowerCase().replace(/\s+/g, ' '), context: contextAround(normalized, label.index, label[0].length) })
  return hits
}

// where a posted body carries a genuine structural leak of the consolidation record, in words for a refusal, or null: only the verbatim schema string (pit-view/consolidation@1) or a reviewer slot label (Reviewer 2, reviewer #2, or Reviewer two). Ordinary prose, reasons, headings, and tables are never stopped here
export const recordInText = (report: string, _record?: ConsolidationRecord | null): string | null => {
  if (reviewerLabel.test(normalizeForScan(report))) return 'it names a reviewer by its label'
  if (schemaLiteral.test(report)) return 'it holds the consolidation record'
  return null
}

// what Pit View knows of a review in tandem when it judges its report for a post: whether it ended degraded, its consolidation record as checked (null when there is none), and what the record check could not accept
export type GateFacts = { degraded: boolean, record: ConsolidationRecord | null, problems: readonly string[] }
export type GateRefusal = { reason: 'degraded' | 'reportRefused', note: string }

// the non-overridable state and integrity check for a review in tandem: a degraded review (a missing reviewer) never posts, and a missing or rejected consolidation record refuses the post
export const tandemStateProblem = (facts: GateFacts): GateRefusal | null => {
  if (facts.degraded) return { reason: 'degraded', note: 'a reviewer is missing, so nothing is posted' }
  if (facts.record === null) return { reason: 'reportRefused', note: 'there is no consolidation record Pit View accepted: nothing is posted' }
  if (facts.problems.length > 0) return { reason: 'reportRefused', note: 'the consolidation record did not pass Pit View\'s check: nothing is posted' }
  return null
}

// the check before an automatic post of a review in tandem's report (section 8 of DESIGN.md, Launching runs, Tandem). A degraded review never posts; a record that is missing or did not pass Pit View's check refuses the post; and a report that names a model, vendor, runner, provider, AI-attribution phrase (namesInText), a reviewer slot label, or the verbatim consolidation record schema (recordInText) is refused for automatic posting, while remaining postable by the owner's explicit click with the second-click override in src/actions.ts
export const postGate = (report: string, names: readonly ModelEntry[], facts: GateFacts): GateRefusal | null => {
  const state = tandemStateProblem(facts)
  if (state !== null) return state
  const hits = namesInText({ registry: [...names] }, report)
  if (hits.length > 0) return { reason: 'reportRefused', note: `the report names ${listWords(hits.map((hit) => `"${hit.term}"`))}: nothing is posted` }
  const leak = recordInText(report)
  if (leak !== null) return { reason: 'reportRefused', note: `the report ${leak.replace(/^it /, '')}: nothing is posted` }
  return null
}

// whether the consolidated report goes on to Pit View's own post, decided by Pit View before any post: a degraded review never posts, a run told not to post ends noPost, and only a run allowed to post runs the text check (postGate)
export const prePostDecision = (input: { degraded: boolean, posting: boolean, report: string, names: readonly ModelEntry[], record: ConsolidationRecord | null, problems?: readonly string[] }): PostDecision => {
  if (input.degraded) return { post: false, reason: 'degraded', note: 'a reviewer is missing, so nothing is posted' }
  if (!input.posting) return { post: false, reason: 'noPost', note: 'this run does not post: nothing is posted' }
  const refused = postGate(input.report, input.names, { degraded: input.degraded, record: input.record, problems: input.problems ?? [] })
  if (refused !== null) return { post: false, ...refused }
  return { post: true }
}

// the copy of a checked report a conductor hands to Pit View's own post: post-check.json in the run folder, naming the copy, its SHA-256, and the pinned commit, and the copy itself, always post/body.md in the run folder
export const postCheckFile = 'post-check.json'
export const postCheckSchema = 'pit-view/post-check@2'
export const checkedBodyFile = (runDir: string): string => join(runDir, 'post', 'body.md')
// the post step's note while the checked report waits for Pit View's post
export const handedNote = 'checked: Pit View posts it'
export type CheckedCopy = { text: string, sha256: string, commit: string }

// the checked copy as the conductor left it: post-check.json read, the copy read from its one place, and its hash compared with the one the conductor recorded when its check passed. Null when either file is missing or cannot be read, or when the copy is not the text that was checked, which no post goes past
export const readCheckedCopy = async (fs: Pick<TandemFs, 'read'>, runDir: string): Promise<CheckedCopy | null> => {
  const recorded = await fs.read(join(runDir, postCheckFile))
  if (recorded === null) return null
  let check: Record<string, unknown>
  try {
    check = JSON.parse(recorded) as Record<string, unknown>
  } catch {
    return null
  }
  if (typeof check !== 'object' || check === null || check.schema !== postCheckSchema || typeof check.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(check.sha256) || typeof check.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(check.commit)) return null
  const text = await fs.read(checkedBodyFile(runDir))
  if (text === null || reportHash(text) !== check.sha256) return null
  return { text, sha256: check.sha256, commit: check.commit.toLowerCase() }
}

// the job: what the conductor process runs from the plan the server wrote into the run folder

// one child the job may spawn: who it is (its label, its role, and the model it records), where its files go, and its command line, built by the server from the launcher's own runner table
export type ChildRole = 'reviewer' | 'consolidator' | 'statusCheck'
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
  // whether the run may post at all: false for a self-review and for a scheduled run whose posting switch is off. A run that may post hands its checked report to Pit View's own post, whatever runner the consolidator is on
  posting: boolean
  reviewers: ReviewerPlan[]
  consolidator: ChildLaunch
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
  // what the owner must see though it changes no outcome: each finding the consolidator set aside and why, and each part whose prose appears to state a finding its list does not hold; absent from a record written before it
  advisories?: string[]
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

// a reviewer's findings, from its result.json, which a reviewer under --emit-json always writes: a result.json that is missing, cannot be read, or does not list its findings as data makes the attempt invalid as a draft that fails its checks does. The draft's prose is never read for findings
const reviewerFindingsIn = async (fs: TandemFs, dir: string): Promise<{ ok: true, value: StructuredFinding[] } | { ok: false, reason: string }> => {
  const text = await fs.read(join(dir, 'result.json'))
  if (text === null) return { ok: false, reason: 'it wrote no result.json, which lists its findings' }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'its result.json cannot be read: result.json is not valid JSON' }
  }
  // a result.json with no findings key is a list missing, never a review with no findings
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && !('findings' in raw)) return { ok: false, reason: `its result.json does not list its findings: ${structuredFindingsProblem(undefined)}` }
  const parsed = parseResult(text)
  if (!parsed.ok) return { ok: false, reason: `its result.json cannot be read: ${parsed.error}` }
  if (parsed.value.schema !== 'pit-crew/review-result@1') return { ok: false, reason: `its result.json cannot be read: it is a ${parsed.value.schema}, not a review result` }
  const problem = structuredFindingsProblem(parsed.value.findings)
  if (problem !== null) return { ok: false, reason: `its result.json does not list its findings as data: ${problem}` }
  return { ok: true, value: parsed.value.findings as StructuredFinding[] }
}

// the consolidator's result.json, or why it is no review result, so a list left out of it is named to the owner rather than read as no result at all
const reviewResultIn = async (fs: TandemFs, dir: string): Promise<{ value: ReviewResult, problem: null } | { value: null, problem: string }> => {
  const text = await fs.read(join(dir, 'result.json'))
  if (text === null) return { value: null, problem: 'it wrote no result' }
  const parsed = parseResult(text)
  if (!parsed.ok) return { value: null, problem: `its result cannot be read: ${parsed.error}` }
  return parsed.value.schema === 'pit-crew/review-result@1' ? { value: parsed.value, problem: null } : { value: null, problem: `its result is a ${parsed.value.schema}, not a review result` }
}

// the lane a reviewer's lines go in, by its slot: the first is the primary, and every other shares the secondary's
const partOfSlot = (slot: number): ReviewPart => slot === 1 ? 'primary' : 'secondary'

// how an attempt that left no draft ended, in the words a missing reviewer's lane says it in
const missingEnd: Readonly<Record<AttemptEnd, string>> = { succeeded: 'ended', failed: 'failed', timedOut: 'timed out', stalled: 'stalled', invalid: 'wrote a draft that failed its checks', unavailable: 'could not start' }

export const runTandem = async (plan: TandemPlan, deps: TandemDeps): Promise<TandemEnd> => {
  const { fs, clock } = deps
  const now = (): string => new Date(clock.now()).toISOString()
  let writes: Promise<void> = Promise.resolve()
  // events.jsonl lines, one at a time and in order
  const event = (step: StepName, state: StepState, note: string | null = null, part: ReviewPart | null = null): Promise<void> => {
    writes = writes.then(() => fs.append(join(plan.runDir, 'events.jsonl'), `${JSON.stringify({ at: now(), step, state, note, ...(part === null ? {} : { part }) })}\n`)).catch((error: unknown) => deps.log(`cannot write events.jsonl: ${(error as Error).message}`))
    return writes
  }
  // how each reviewer ended, by its slot, and the lanes that have started
  const ends = new Map<number, { state: StepState, note: string | null }>()
  const begun = new Set<ReviewPart>()
  // where one reviewer is: a line naming its part, which moves its lane and never the review step. Reviewers that share a lane start it once, and it ends only once every one of them has: done when each left a draft, and skipped, naming each that did not, otherwise. Until then one's end is only a note on the lane
  const reviewerEvent = (slot: number, state: StepState, note: string | null = null): void => {
    const part = partOfSlot(slot)
    const say = (laneState: StepState, laneNote: string | null): void => {
      begun.add(part)
      void event('review', laneState, laneNote, part)
    }
    if (state === 'started') {
      if (note !== null || !begun.has(part)) say(state, note)
      return
    }
    ends.set(slot, { state, note })
    const sharing = plan.reviewers.filter((reviewer) => partOfSlot(reviewer.slot) === part).map((reviewer) => reviewer.slot)
    const ended = sharing.flatMap((one) => ends.get(one) ?? [])
    if (ended.length < sharing.length) say('started', note)
    else if (sharing.length === 1) say(state, note)
    else {
      const missing = ended.filter((one) => one.state === 'skipped')
      if (missing.length === 0) say('done', `${listWords(sharing.map((one) => `Reviewer ${one}`))}: drafts written`)
      else say('skipped', missing.map((one) => one.note).join('; '))
    }
  }
  const roles: ConductorRole[] = []
  const statusChecks: StatusCheckLine[] = []
  const advisories: string[] = []
  const record: ConductorRecord = { schema: conductorSchema, commit: plan.commit, degraded: false, roles, statusChecks, record: null, checked: null, problems: [], advisories }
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
  const launches = [...plan.reviewers.flatMap((reviewer) => [reviewer.first, ...(reviewer.fallback === null ? [] : [reviewer.fallback])]), plan.consolidator]
  for (const launch of launches) {
    await fs.mkdir(launch.dir)
    for (const file of launch.files) await fs.write(file.path, file.text)
  }

  const nameOf = (run: StepRun<ChildLaunch>): string => run.role === 'reviewer' ? `Reviewer ${run.slot}` : 'The consolidator'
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
      const reviewer = seen.key !== 'consolidator'
      const name = reviewer ? `Reviewer ${seen.slot}` : 'The consolidator'
      const say = (note: string): void => reviewer ? reviewerEvent(seen.slot, 'started', note) : void event(step, 'started', note)
      if (seen.kind === 'statusChecked') {
        statusChecks.push({ slot: seen.key.startsWith('reviewer') ? seen.slot : null, attempt: seen.attempt, at: now(), answer: seen.answer, line: seen.line })
        const note = `${name} stalled; status check: ${seen.line}`
        deps.log(note)
        say(note)
      } else if (seen.kind === 'started' && seen.fallback) {
        say(`${name}: retrying on the pinned fallback`)
      } else if (seen.kind === 'started' && reviewer) {
        reviewerEvent(seen.slot, 'started')
      } else if (seen.kind === 'ended' && seen.end !== 'succeeded') {
        say(`${name}: ${seen.end === 'timedOut' ? 'timed out' : seen.end === 'invalid' ? 'its draft failed its checks' : seen.end}`)
      } else if (seen.kind === 'ended' && reviewer) {
        reviewerEvent(seen.slot, 'done', `${name}: draft written`)
      } else if (seen.kind === 'missing' && reviewer) {
        reviewerEvent(seen.slot, 'skipped', `${name}: no draft, ${seen.attempts.map((attempt) => `${attempt.fallback ? 'the pinned fallback ' : ''}${missingEnd[attempt.end]}`).join(', then ')}`)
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

  // each surviving reviewer's findings, by its folder: the list its result.json holds, which the record check reads and from which its draft's ## Findings section is rendered
  const listedIn = new Map<string, StructuredFinding[]>()
  // a reviewer's draft once its findings are read: its ## Findings section rendered from the list, so the consolidator reads the list and nothing else as the findings, and its prose scanned for a finding the list leaves out, which is flagged and changes nothing
  const renderDraft = async (launch: ChildLaunch, slot: number, text: string, findings: StructuredFinding[]): Promise<void> => {
    const flagged = unlistedFindings(text, findings)
    if (flagged.length > 0) {
      const line = unlistedWords(`Reviewer ${slot}`, flagged)
      advisories.push(line)
      deps.log(line)
      // the step's note counts the lines and quotes none: a part's text is cleared of keys only once the run settles, and a step is shown before that
      await event('review', 'started', `Reviewer ${slot}'s prose appears to state ${flagged.length === 1 ? 'a finding' : `${flagged.length} findings`} its list does not hold, ignored: see the run's note`)
    }
    const rendered = withRenderedFindings(text, findings)
    if (rendered !== text) await fs.write(draftOf(launch), rendered)
    listedIn.set(launch.dir, findings)
  }

  // a retry's surviving drafts, copied in from the run it retries, each with the result.json beside it, once each passes its checks again: each into the folder of the attempt that wrote it, and recorded as that attempt, on the model that ran it, so the run's record says what actually produced the draft. A draft whose result.json does not list its findings as data, one written before findings were, is not reused, and its reviewer runs again
  const reused = new Map<number, { outcome: RunOutcome<ChildLaunch>, launch: ChildLaunch }>()
  for (const reviewer of plan.reviewers) {
    const reuse = reviewer.reuse
    if (reuse == null) continue
    const text = await fs.read(reuse.path)
    if (text === null || !validateDraft(text, plan.commit).ok) continue
    const listed = await reviewerFindingsIn(fs, dirname(reuse.path))
    const resultText = await fs.read(join(dirname(reuse.path), 'result.json'))
    if (!listed.ok || resultText === null) continue
    const launch: ChildLaunch = { ...reviewer.first, label: reuse.attempt === 1 ? `Reviewer ${reviewer.slot}` : `Reviewer ${reviewer.slot} fallback`, id: reuse.id, runner: reuse.runner, provider: reuse.provider, model: reuse.model, dir: join(plan.runDir, 'reviewers', `${reviewer.slot}-${reuse.attempt}`) }
    await fs.mkdir(launch.dir)
    await fs.write(draftOf(launch), text)
    await fs.write(join(launch.dir, 'result.json'), resultText)
    await renderDraft(launch, reviewer.slot, text, listed.value)
    reviewerEvent(reviewer.slot, 'done', `Reviewer ${reviewer.slot}: draft reused from the run it retries`)
    reused.set(reviewer.slot, { launch, outcome: { key: `reviewer-${reviewer.slot}`, role: 'reviewer', slot: reviewer.slot, state: 'succeeded', launch, attempts: [{ attempt: reuse.attempt, fallback: reuse.fallback, end: 'succeeded', detail: 'reused from the run it retries', startedAt: null, endedAt: now() }] } })
  }
  const running = plan.reviewers.filter((reviewer) => !reused.has(reviewer.slot))

  // the reviewers: an attempt succeeds only with a clean exit (code 0, no signal), a draft that exists and passes Pit View's draft checks (validateDraft), and a result.json that lists its findings as data (reviewerFindingsIn), an empty list for a review that found nothing. Its draft's ## Findings section is then rendered from that list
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
    // the list is the source of the reviewer's findings: a result.json that is missing, cannot be read, or lists none as data is an invalid output, retried on the fallback as any other, never a review with no findings
    const listed = await reviewerFindingsIn(fs, launch.dir)
    if (!listed.ok) return { ok: false, end: 'invalid', detail: listed.reason }
    const slot = plan.reviewers.find((reviewer) => reviewer.first.dir === launch.dir || reviewer.fallback?.dir === launch.dir)?.slot ?? 0
    await renderDraft(launch, slot, text, listed.value)
    return { ok: true }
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
    const { problem } = await reviewResultIn(fs, launch.dir)
    return problem === null ? { ok: true } : { ok: false, end: 'failed', detail: problem }
  }))
  roles.push(...rolesOf(consolidated!, { first: plan.consolidator, fallback: null }, 'consolidator'))
  await saveRecord()
  const merged = consolidated!.state === 'succeeded' ? (await reviewResultIn(fs, plan.consolidator.dir)).value : null
  if (merged === null) return end(finalResult(plan, { status: 'failed', error: `consolidationFailed: ${missingWhy(consolidated!.attempts)}` }))
  if (merged.status === 'failed') return end(finalResult(plan, { status: 'failed', error: merged.error }))
  if (merged.status === 'needsInput') return end(finalResult(plan, { status: 'needsInput', question: merged.question, verdict: merged.verdict, findings: isStructured(merged.findings) ? merged.findings : [], report: merged.report }))
  await event('consolidate', 'done')

  // Pit View's own check of the report and the record, before anything may post
  await event('writeReport', 'started')
  const written = await fs.read(plan.reportFile)
  if (written === null) return end(finalResult(plan, { status: 'failed', error: `noReport: ${plan.report} does not exist` }))
  // the consolidator's findings are its result.json's list, as a reviewer's are: one with no list as data stops the run for the owner, never reads as a report with no findings
  const unlisted = structuredFindingsProblem(merged.findings)
  const listed: StructuredFinding[] = unlisted === null ? merged.findings as StructuredFinding[] : []
  // the report's ## Findings section is rendered from that list, so what posts is the list, and its prose is scanned for a finding the list leaves out, which is flagged and changes nothing
  let report = written
  if (unlisted === null) {
    const flagged = unlistedFindings(written, listed)
    if (flagged.length > 0) {
      const line = unlistedWords('The report', flagged)
      advisories.push(line)
      deps.log(line)
      await event('writeReport', 'started', clip(line, 600))
    }
    report = withRenderedFindings(written, listed)
    if (report !== written) await fs.write(plan.reportFile, report)
  }
  // the verdict follows from the list alone, whatever the consolidator wrote, so a report with no findings is clean even when its prose advises against merging
  const base = { verdict: unlisted === null ? verdictOf(listed) : merged.verdict, findings: listed, fixAttempts: merged.fixAttempts, report: plan.report }
  const recordPath = join(plan.consolidator.dir, 'consolidation.json')
  const recordText = await fs.read(recordPath)
  const parsedRecord = recordText === null ? null : parseRecord(recordText)
  if (unlisted !== null) {
    record.problems = [`The consolidator's result.json does not list the report's findings as data: ${unlisted}.`]
  } else if (parsedRecord === null || !parsedRecord.ok) {
    record.problems = [`The consolidation record ${parsedRecord === null ? 'is missing' : `cannot be read: ${parsedRecord.error}`}.`]
  } else {
    record.record = recordPath
    // each reviewer's findings come from its result.json's list, the same for a draft it wrote now and one reused on a Retry
    const raised: Raised[] = surviving.map((outcome) => ({ slot: outcome.slot, findings: listedIn.get(outcome.launch!.dir) ?? [] }))
    const checked = await checkRecord(parsedRecord.value, raised, deps.textAt)
    record.checked = checked.record
    // the record must agree with the report's findings list it describes
    record.problems = [...checked.problems, ...reportDisagreements(checked.record, listed)]
    // every finding set aside is said, in the log and the run's notification, never silently
    for (const line of setAsideLines(checked.record)) {
      advisories.push(line)
      deps.log(line)
      await event('writeReport', 'started', clip(line, 600))
    }
  }
  await saveRecord()
  const setAside = record.checked === null ? 0 : setAsideLines(record.checked).length
  await event('writeReport', 'done', setAside === 0 ? null : `${setAside === 1 ? 'one finding' : `${setAside} findings`} set aside: see the run's note`)
  if (record.problems.length > 0) {
    await event('post', 'skipped', 'the consolidation record did not pass Pit View\'s check: nothing is posted')
    return end(finalResult(plan, { ...base, status: 'needsInput', notPostedReason: null, question: `Pit View did not post this review: ${record.problems.join(' ')} The report and the consolidation record are stored; read them in the drawer, then post by hand or start a new review.` }))
  }

  const decision = prePostDecision({ degraded: record.degraded, posting: plan.posting, report, names: plan.names, record: record.checked, problems: record.problems })
  if (!decision.post) {
    await event('post', 'skipped', decision.note)
    return end(finalResult(plan, { ...base, notPostedReason: decision.reason }))
  }
  // the checked report goes to Pit View's own post, whatever runner the consolidator is on (section 8 of DESIGN.md, Launching runs, Tandem): the approved text, byte for byte, as a copy in the run's post folder, read back and compared, with its hash in post-check.json. Once this run has settled, Pit View reads that copy, checks its hash, runs the check before any post on it again, re-reads the head, and posts exactly that copy. The report file itself may change meanwhile (a later review writes the same name); the copy is what was checked
  const approved = reportHash(report)
  const bodyFile = checkedBodyFile(plan.runDir)
  await fs.write(bodyFile, report)
  if ((await fs.read(bodyFile)) !== report) {
    await event('post', 'skipped', 'the copy of the checked report could not be written: nothing is posted')
    return end(finalResult(plan, { ...base, notPostedReason: 'reportRefused', error: 'the copy of the checked report for the post is not the report Pit View checked' }))
  }
  await fs.write(join(plan.runDir, postCheckFile), `${JSON.stringify({ schema: postCheckSchema, report: plan.report, body: bodyFile, sha256: approved, commit: plan.commit }, null, 2)}\n`)
  // the run ends here with nothing posted and no reason not to: its post step stays started until Pit View's post records how it went
  await event('post', 'started', handedNote)
  return end(finalResult(plan, { ...base, posted: null, notPostedReason: null }))
}
