// public/stacks.ts
// grouped stacks in Mine and Others' (DESIGN.md section 6, Stacks), pure: which rows of one table share a stack GitHub marks, how urgent each member is, and what a stack's header row says; no DOM here. filters.ts arranges the stacks into the groups and tables.ts draws them
import type { Issue, IssueKind, MergeStateKind, OpenRow } from '../src/derive.ts'

type Linked = Pick<OpenRow, 'number' | 'headRef' | 'baseRef' | 'stack'>

// how arrange (filters.ts) reads stacks, kept generic so the Closed table needs none: the stack a row is in (null for a row in none, or in a stack with no other member in its table), how urgent its own status group is (lower is more urgent), and its position in its stack
export type StackPlan<R> = {
  keyOf: (row: R) => string | null
  urgency: (row: R) => number
  position: (row: R) => number
}

// the stacks among one table's rows, as a key per row, for each stack with at least two of its members in the table. GitHub's marker names no stack, so two rows share one when they report the same size, sit at adjacent positions, and one's base is the other's head, the same test markedStackMembers in src/derive.ts makes; the key names the bottom member, the lowest position (then the lowest number), so it holds while the members above it change
export const stackKeys = (rows: readonly Linked[]): Map<number, string> => {
  const marked = rows.filter((row): row is Linked & { stack: NonNullable<Linked['stack']> } => row.stack !== null)
  const parent = new Map<number, number>(marked.map((row) => [row.number, row.number]))
  const find = (number: number): number => {
    let root = number
    while (parent.get(root) !== root) root = parent.get(root) ?? root
    parent.set(number, root)
    return root
  }
  for (const [index, a] of marked.entries()) {
    for (const b of marked.slice(index + 1)) {
      if (a.stack.size !== b.stack.size || Math.abs(a.stack.position - b.stack.position) !== 1) continue
      if (a.baseRef !== b.headRef && b.baseRef !== a.headRef) continue
      parent.set(find(a.number), find(b.number))
    }
  }
  const components = new Map<number, (typeof marked)[number][]>()
  for (const row of marked) components.set(find(row.number), [...components.get(find(row.number)) ?? [], row])
  const keys = new Map<number, string>()
  for (const members of components.values()) {
    if (members.length < 2) continue
    const bottom = [...members].sort((a, b) => a.stack.position - b.stack.position || a.number - b.number)[0]!
    for (const row of members) keys.set(row.number, `stack-${bottom.number}`)
  }
  return keys
}

// which status group holds a stack whose members' groups differ: the most urgent member's, by this precedence (the V3.1 decision), whatever order the groups show in. Others': Your move, Waiting on author, Ready to merge, Bots, Drafts. Mine: Changes requested, then the rest by stage, Waiting for user action (awaiting review or answered) before Ready to merge (approved), then Drafts
const groupUrgency: Record<string, number> = {
  'others:yourMove': 0,
  'others:waitingOnAuthor': 1,
  'others:readyToMerge': 2,
  'others:bots': 3,
  'others:drafts': 4,
  'mine:changesRequested': 0,
  'mine:awaitingReview': 1,
  'mine:readyToMerge': 2,
  'mine:drafts': 3,
}

export const urgencyOf = (row: Pick<OpenRow, 'section' | 'group'>): number => groupUrgency[`${row.section}:${row.group}`] ?? Object.keys(groupUrgency).length

// the plan for one open table: its stacks, read once from every row it holds, filtered or not, so a filter that hides a middle layer never splits a stack in two
export const stackPlan = <R extends OpenRow>(rows: readonly R[]): StackPlan<R> => {
  const keys = stackKeys(rows)
  return {
    keyOf: (row) => keys.get(row.number) ?? null,
    urgency: urgencyOf,
    position: (row) => row.stack?.position ?? 0,
  }
}

// the most urgent issue among the members is the one a row's chips list first, in this order
const issueOrder: readonly IssueKind[] = ['changesRequested', 'conflicts', 'behind', 'ciFailing', 'ciRunning', 'ciCanceled', 'ciNotRun', 'blockedByGithub']

// the merge state furthest from merging, the reverse of the Merge column's ascending sort, since a stack lands bottom up and is only as ready as the member that holds it back
const mergeDistance: Record<MergeStateKind, number> = { draft: 5, blocked: 4, checking: 3, needsApproval: 2, needsReview: 1, ready: 0 }

// what a stack's header row shows: GitHub's size and how many of its members the table shows, the top PR (the highest position shown), the most urgent member and the group it puts the stack in, and the most urgent issue chip and the merge state furthest from merging among the members, each with the PR it comes from. Ties go to the bottom-most member, since a stack lands from the bottom
export type StackSummary = {
  size: number
  shown: number
  top: { number: number, title: string }
  next: { number: number, group: string }
  issue: { number: number, issue: Issue } | null
  merge: { number: number, state: MergeStateKind, label: string }
}

// members by position, as arrange gives them; lead is the most urgent member, groupLabel the label of its group
export const stackSummary = (members: readonly OpenRow[], lead: OpenRow, groupLabel: string): StackSummary => {
  const top = members.reduce((best, row) => (row.stack?.position ?? 0) > (best.stack?.position ?? 0) ? row : best)
  let issue: StackSummary['issue'] = null
  for (const row of members) {
    for (const found of row.issues) {
      if (issue === null || issueOrder.indexOf(found.kind) < issueOrder.indexOf(issue.issue.kind)) issue = { number: row.number, issue: found }
    }
  }
  const merge = members.reduce((best, row) => mergeDistance[row.merge.state] > mergeDistance[best.merge.state] ? row : best)
  return {
    size: Math.max(...members.map((row) => row.stack?.size ?? 0)),
    shown: members.length,
    top: { number: top.number, title: top.title },
    next: { number: lead.number, group: groupLabel },
    issue,
    merge: { number: merge.number, state: merge.merge.state, label: merge.merge.label },
  }
}
