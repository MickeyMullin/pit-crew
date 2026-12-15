// public/mergeoffer.ts
// the one rule for offering Merge, shared by the merge state (deriveMerge in src/derive.ts), the page (the idle Agent button and the drawer's Squash and merge), and the server's guard (src/actions.ts), so they cannot disagree. Merge is offered only on a non-draft PR into the primary branch that is approved (reviewDecision APPROVED; REVIEW_REQUIRED and null are not approved), not conflicting, with no withholding chip (Changes requested, Conflicts, CI failing, or CI running; CI not run and CI canceled do not withhold), and whose merge status is CLEAN, HAS_HOOKS, or UNKNOWN, when it is the viewer's own; a bot's PR is offered Merge alone, and only with CLEAN or HAS_HOOKS, never UNKNOWN; anyone else's PR never. It imports types only, because the server and the browser both load it.
import type { Issue, IssueKind, MergeState, MineGroup } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'

// a change is requested, the PR conflicts, or a check is failing or still running: these withhold Merge whatever GitHub reports. CI not run and CI canceled do not: a repository without checks merges, and a canceled run says nothing about the head. Behind and Blocked by GitHub do not either, since the merge status that raises them is never offered anyway; the Conflicts chip a DIRTY status raises does, like any other
const withholdingIssues: readonly IssueKind[] = ['changesRequested', 'conflicts', 'ciFailing', 'ciRunning']

const carries = (issues: readonly Pick<Issue, 'kind'>[], kinds: readonly IssueKind[]): boolean => issues.some((issue) => kinds.includes(issue.kind))

// the states of a PR the rule admits, read before anything else about its merge state. Ready when GitHub's answer is mergeable, Checking when GitHub has not finished computing it (the server's live read before the write refuses if it is still unknown), and null otherwise. UNSTABLE, GitHub's status for a mergeable PR whose failing or pending checks are not required, is one of those others: it reads Blocked and offers no Merge. Approval comes first, so no merge status can read Ready without it, and only a chip that withholds can stop it, so CI not run cannot turn an UNKNOWN PR into a Blocked one. approved is the caller's base-aware reading (isApprovedForMerge in src/derive.ts): GitHub's APPROVED on the primary branch, where alone Merge is offered
export const offerableMergeState = (pr: Pick<RawOpenPr, 'mergeStateStatus'>, approved: boolean, issues: readonly Pick<Issue, 'kind'>[]): 'ready' | 'checking' | null => {
  if (!approved || carries(issues, withholdingIssues)) return null
  if (pr.mergeStateStatus === 'CLEAN' || pr.mergeStateStatus === 'HAS_HOOKS') return 'ready'
  return pr.mergeStateStatus === 'UNKNOWN' ? 'checking' : null
}

type OfferRow = { merge: Pick<MergeState, 'state'>, group: MineGroup | string, issues: readonly Pick<Issue, 'kind'>[], primaryBase: boolean }

// Squash and merge is offered on a row whose base is the primary branch, with no chip that withholds it, whose merge state the rule admitted: ready, or checking while the row groups as Ready to merge. A draft reads the draft state and is never offered. Whose PR it is sits with mergeOfferedTo below
export const mergeOffered = (row: OfferRow): boolean =>
  row.primaryBase && !carries(row.issues, withholdingIssues) && (row.merge.state === 'ready' || (row.merge.state === 'checking' && row.group === 'readyToMerge'))

// whose PR it is, as far as Merge cares: the viewer's own, a bot's (its author login holds an entry of config.bots), or anyone else's
export type MergeAuthor = 'viewer' | 'bot' | 'other'

// the author kind of a row the page holds: a Mine row is the viewer's own, and an Others' row in the bots group is a bot's, which is exactly how the rows are derived (isMine first, then isBotLogin)
export const mergeAuthorOfRow = (row: { section: string, group: string }): MergeAuthor =>
  row.section === 'mine' ? 'viewer' : row.section === 'others' && row.group === 'bots' ? 'bot' : 'other'

// the one rule for every reader, page and server alike: the viewer's own PR by mergeOffered, a bot's PR (Dependabot's, say) only while its merge state is ready, with the same primary base and no withholding chip, never while GitHub is still checking it, and anyone else's never. A bot's PR that is a draft, conflicts, is UNSTABLE, has a failing or running check, is still checking, or targets another branch is not offered
export const mergeOfferedTo = (author: MergeAuthor, row: OfferRow): boolean => {
  if (author === 'viewer') return mergeOffered(row)
  if (author === 'bot') return row.primaryBase && !carries(row.issues, withholdingIssues) && row.merge.state === 'ready'
  return false
}
