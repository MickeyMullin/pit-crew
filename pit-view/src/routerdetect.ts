// src/routerdetect.ts
// what the fix router sees on one of the viewer's own open PRs (section 15 of DESIGN.md, Detection): a conflict, a self-review of the current head with findings, a change request nobody has answered, and failing CI, all read from what Pit View already holds. Pure: no store, no clock, no GitHub
import type { Run } from './cache.ts'
import type { RoutedKind } from './config.ts'
import { changesResponse, ciStateOf, deriveIssues, failingChecksOf, hasStandingChangeRequest, latestReviewsOf } from './derive.ts'
import type { RawOpenPr } from './github.ts'
import { p3Scan } from './p3.ts'
import { parseVerdict } from './reports.ts'

// the PR's latest stored self-review, as the reports table holds it
export type SelfReport = { hash: string, reviewed: string | null, findings: readonly unknown[] | null, body: string }

// present: the condition holds. absent: it does not. unknown: GitHub has not worked it out yet, so nothing is started and nothing is called settled
export type Detection = { kind: RoutedKind, presence: 'present' | 'absent' | 'unknown', sourceRef: string, seen: string }

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`

// two commits are the same when one SHA is a prefix of the other: a report names the commit it read by either form
const sameCommit = (a: string, b: string): boolean => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()]
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x))
}

export const readsHead = (report: SelfReport, head: string): boolean => report.reviewed !== null && sameCommit(report.reviewed, head)

export type SelfFindings = { count: number, onlyP3: boolean, p3s: string[], omitted: number }

// what a self-review found: from its result, or, for a report imported as a file, from the finding headings its text has. Null when the text cannot say
export const selfFindingsOf = (report: SelfReport): SelfFindings | null => {
  if (report.findings !== null) {
    const found = report.findings.filter((entry): entry is { priority: string, summary: string } => typeof entry === 'object' && entry !== null && typeof (entry as { priority?: unknown }).priority === 'string')
    const p3s = found.filter((entry) => entry.priority === 'P3').map((entry) => String(entry.summary))
    return { count: found.length, onlyP3: found.length > 0 && p3s.length === found.length, p3s, omitted: 0 }
  }
  const verdict = parseVerdict(report.body)
  if (verdict === null) return null
  const scan = p3Scan(report.body)
  if (verdict === 'clean') return { count: scan.total, onlyP3: scan.total > 0, p3s: scan.titles, omitted: scan.total - scan.titles.length }
  const headings = report.body.split('\n').filter((line) => /^\s*\*\*\[P[0-3]\]/.test(line)).length
  return { count: Math.max(1, headings), onlyP3: false, p3s: scan.titles, omitted: scan.total - scan.titles.length }
}

// the review's own recommendation, the last Merge recommendation line of its text that is not a quote: approve outright, approve once CI has passed, or anything else
export const recommendationOf = (body: string): 'approve' | 'approveOnCi' | null => {
  const line = body.split('\n').map((raw) => /^\s{0,3}(?:[-*+]\s+)?[*_]*Merge recommendation[*_]*:[*_]*\s*(.+)$/i.exec(raw)?.[1]).filter((found) => found !== undefined).at(-1)
  const words = line?.replace(/[`*_]/g, '').trim().toLowerCase()
  const rest = words === undefined ? undefined : /^approved?\b(.*)$/.exec(words)?.[1]
  if (rest === undefined) return null
  if (!/\b(?:once|after|when|if|pending|provided|unless|until|but|with|subject)\b/.test(rest)) return 'approve'
  return /\b(?:ci|checks?|pipelines?|workflows?)\b/.test(rest) ? 'approveOnCi' : null
}

// whether a draft is ready by its self-review: the review read this head, recommends approve, and names nothing above P3. A draft that conflicts or whose CI fails is not, whatever the review said, since the fix for either moves the head
export const readyBySelfReview = (pr: RawOpenPr, report: SelfReport | null): boolean => {
  if (!pr.isDraft || report === null || !readsHead(report, pr.headRefOid)) return false
  const [found, recommended] = [selfFindingsOf(report), recommendationOf(report.body)]
  if (recommended === null || found === null || (found.count > 0 && !found.onlyP3)) return false
  return !deriveIssues(pr).some((issue) => issue.kind === 'conflicts') && (recommended === 'approveOnCi' ? ciStateOf(pr) === 'green' : failingChecksOf(pr) === 0)
}

// what a run pushed to the PR's own branch: the head it started from, the one it left, and whether it acted on GitHub's requests. Null for a run that pushed nothing, and for one that pushed another branch
const pushOf = (run: Run): { from: string, to: string, answers: boolean } | null => {
  const { result } = run
  if (result?.schema !== 'pit-crew/fix-result@1' && result?.schema !== 'pit-crew/fix-ci-result@1' && result?.schema !== 'pit-crew/update-result@1') return null
  if (result.pushed === null || result.head === null) return null
  const fix = result.schema === 'pit-crew/fix-result@1' ? result : null
  return fix?.newPr != null ? null : { from: result.head.sha, to: result.pushed.head, answers: fix !== null && fix.source !== 'local' }
}

// the head as it was before the pushes that answered no reviewer, so that a rebase or a CI fix never reads as the answer to a change request
export const answeredHeadOf = (head: string, runs: readonly Run[]): string => {
  const pushes = runs.map(pushOf).filter((push) => push !== null && !push.answers)
  let at = head
  for (let steps = 0; steps < pushes.length; steps++) {
    const push = pushes.find((entry) => entry !== null && sameCommit(entry.to, at))
    if (push == null || sameCommit(push.from, at)) break
    at = push.from
  }
  return at
}

// whether a run has pushed the PR's branch since the PR was last read: what the cache shows of it is then over, and nothing is started on it until it has been read again
export const pushedSince = (head: string, readAt: string, runs: readonly Run[]): boolean => runs.some((run) => {
  const push = pushOf(run)
  return push !== null && !sameCommit(push.to, head) && run.finishedAt !== null && Date.parse(run.finishedAt) >= Date.parse(readAt)
})

const standingReviews = (pr: RawOpenPr): string[] => latestReviewsOf(pr)
  .filter((review) => review.state === 'CHANGES_REQUESTED' && review.author !== null && review.author.login.toLowerCase() !== pr.author?.login.toLowerCase())
  .map((review) => String(review.databaseId ?? review.submittedAt ?? review.author?.login))
  .sort()

export const detectAttention = (pr: RawOpenPr, { report, runs }: { report: SelfReport | null, runs: readonly Run[] }): Detection[] => {
  const conflicting = deriveIssues(pr).some((issue) => issue.kind === 'conflicts')
  const conflict: Detection = { kind: 'conflict', presence: conflicting ? 'present' : pr.mergeable === 'UNKNOWN' ? 'unknown' : 'absent', sourceRef: '', seen: `it conflicts with ${pr.baseRefName}` }

  const current = report !== null && readsHead(report, pr.headRefOid) ? report : null
  const found = current === null ? null : selfFindingsOf(current)
  const selfReview: Detection = {
    kind: 'selfReview', presence: found !== null && found.count > 0 ? 'present' : 'absent', sourceRef: current?.hash ?? '',
    seen: found === null ? '' : `your self-review of this head has ${plural(found.count, found.onlyP3 ? 'P3 finding' : 'finding')}`,
  }

  const asking = standingReviews(pr)
  const standing = hasStandingChangeRequest(pr) && changesResponse({ ...pr, headRefOid: answeredHeadOf(pr.headRefOid, runs) }) === null
  const changesRequested: Detection = { kind: 'changesRequested', presence: standing ? 'present' : 'absent', sourceRef: asking.join(' '), seen: asking.length > 1 ? `${asking.length} reviewers request changes` : 'a reviewer requests changes' }

  const failing = failingChecksOf(pr)
  const ci: Detection = { kind: 'ci', presence: failing > 0 ? 'present' : 'absent', sourceRef: '', seen: `${plural(failing, 'check')} ${failing === 1 ? 'fails' : 'fail'} on this head` }
  return [conflict, selfReview, changesRequested, ci]
}
