// src/board.ts
// the Board (section 13 of DESIGN.md, The Board): which lane each stage is shown in, the reason a work item is in its stage, said in words from the same facts the stage was found from, and the one primary action its card offers. Pure: the facts come in, the words and the action go out
import type { BuildFact } from './buildstore.ts'
import type { RunStatus } from './cache.ts'
import { providerLabels } from './providers.ts'
import type { PrState, Stage } from './work.ts'

// the Board's lanes, in the order the page draws them; Done is drawn collapsed
export const lanes = ['needsYou', 'agentsWorking', 'waitingOnReview', 'readyToStart', 'blocked', 'verify', 'done'] as const
export type Lane = typeof lanes[number]

// every stage has a lane. Building has none of its own and is shown under Agents working, since an agent is building it; Planned is shown under Ready to start, since nothing has started and it waits on the owner
export const laneOfStage: Readonly<Record<Stage, Lane>> = {
  done: 'done',
  verify: 'verify',
  needsYou: 'needsYou',
  agentsWorking: 'agentsWorking',
  waitingOnReview: 'waitingOnReview',
  building: 'agentsWorking',
  blocked: 'blocked',
  ready: 'readyToStart',
  planned: 'readyToStart',
}

// the card's one primary action: open the PR's drawer to merge it, open the PR's drawer to answer what waits there (with no PR, the item's page, where a build's question is answered), close the task once checked, start a build in Claude or Codex, or open the item's page
export type CardAction = { kind: 'merge', pr: number } | { kind: 'reply', pr: number | null } | { kind: 'verify' } | { kind: 'start' } | { kind: 'open' }

// the facts the stage was found from, with the PR each one is about, so the reason can name it
export type ReasonInput = {
  ready: boolean
  // each blocker as Dispatch words it: its reason, else its title, else its code
  blockers: readonly string[]
  prs: readonly { number: number, state: PrState, approvedMergeable: boolean }[]
  attention: readonly { pr: number, kind: string, state: string }[]
  sessions: readonly { lastAt: string | null, question: boolean }[]
  runs: readonly { pr: number, status: RunStatus }[]
  branches: number
  // active links of every kind, and of the kinds named
  links: number
  linkKinds: readonly string[]
  // the item's newest build (section 13 of DESIGN.md, Builds); null or absent with none
  build?: BuildFact | null
  now: number
}

// an item a build can start on: Dispatch marks it ready and nothing has started on it. Links to register lines, tickets, and handoffs are what it is about, not work on it, so an item promoted from the Inbox starts though its stage is Planned
export const canStart = (stage: Stage, input: Pick<ReasonInput, 'ready' | 'prs' | 'sessions' | 'branches'>): boolean =>
  (stage === 'ready' || stage === 'planned') && input.ready && input.prs.length === 0 && input.sessions.length === 0 && input.branches === 0

const clip = (text: string, length = 240): string => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > length ? `${line.slice(0, length - 1)}…` : line
}

// what an earlier build that came to nothing adds to the reason of an item that can start again
const lastBuildWords = (build: BuildFact | null | undefined): string => {
  if (build == null || (build.status !== 'failed' && build.status !== 'stopped')) return ''
  return ` The last build, on ${providerLabels[build.runner]}, ${build.status === 'stopped' ? 'was stopped' : 'failed'}${build.note === null ? '.' : `: ${clip(build.note)}`}`
}

export type Explained = { reason: string, action: CardAction }

const attentionWords: Readonly<Record<string, string>> = {
  conflict: 'conflicts',
  ci: 'failing CI',
  changesRequested: 'changes requested',
  selfReview: 'self-review findings',
  question: 'a question',
}

const numbers = (prs: readonly { number: number }[]): string => prs.map((pr) => `#${pr.number}`).join(', ')
const isAre = (count: number): string => count === 1 ? 'is' : 'are'

const ageWords = (lastAt: string, now: number): string => {
  const minutes = Math.max(0, Math.floor((now - Date.parse(lastAt)) / 60_000))
  return minutes === 0 ? 'less than a minute ago' : minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`
}

const kindWords: Readonly<Record<string, string>> = { pr: 'a PR', ticket: 'a ticket', register: 'a register line', session: 'a session', branch: 'a branch', handoff: 'a handoff' }

// why the item is in this stage, in the order the stage table tries its rules, so the reason given is the rule that matched; and the action that answers it
export const explainStage = (stage: Stage, input: ReasonInput): Explained => {
  const open = { kind: 'open' } as const
  switch (stage) {
    case 'done':
      return { reason: 'The Dispatch task is done.', action: open }
    case 'verify':
      return { reason: `Every linked PR is merged (${numbers(input.prs)}); check the result, then close the task.`, action: { kind: 'verify' } }
    case 'needsYou': {
      const asked = input.attention.find((record) => record.state === 'needsYou')
      if (asked !== undefined) return { reason: `A fix on #${asked.pr} needs you: ${attentionWords[asked.kind] ?? asked.kind}.`, action: { kind: 'reply', pr: asked.pr } }
      const waiting = input.runs.find((run) => run.status === 'needsInput')
      if (waiting !== undefined) return { reason: `A Pit View run on #${waiting.pr} is waiting for your answer.`, action: { kind: 'reply', pr: waiting.pr } }
      if (input.build?.status === 'needsInput') return { reason: `The build on ${providerLabels[input.build.runner]} stopped with a question: ${clip(input.build.question ?? '')}`, action: { kind: 'reply', pr: null } }
      if (input.sessions.some((session) => session.question)) return { reason: 'A linked session stopped with a question.', action: { kind: 'reply', pr: input.prs.find((pr) => pr.state === 'open' || pr.state === 'draft')?.number ?? null } }
      const approved = input.prs.find((pr) => pr.state === 'open' && pr.approvedMergeable)
      if (approved !== undefined) return { reason: `#${approved.number} is approved and ready to merge.`, action: { kind: 'merge', pr: approved.number } }
      if (input.build?.status === 'failed') return { reason: lastBuildWords(input.build).trim(), action: { kind: 'start' } }
      return { reason: 'Something on it needs you.', action: open }
    }
    case 'agentsWorking': {
      if (input.build?.status === 'running') return { reason: `A build on ${providerLabels[input.build.runner]} is running, started ${ageWords(input.build.startedAt, input.now)}.`, action: open }
      const running = input.runs.find((run) => run.status === 'running') ?? input.runs.find((run) => run.status === 'queued')
      if (running !== undefined) return { reason: `A Pit View run on #${running.pr} is ${running.status === 'running' ? 'running' : 'queued'}.`, action: open }
      const latest = input.sessions.map((session) => session.lastAt).filter((at): at is string => at !== null).sort().at(-1)
      return { reason: latest === undefined ? 'A linked session is working.' : `A linked session wrote to its file ${ageWords(latest, input.now)}.`, action: open }
    }
    case 'waitingOnReview': {
      const waiting = input.prs.filter((pr) => pr.state === 'open')
      return { reason: `${numbers(waiting)} ${isAre(waiting.length)} open and waiting for review.`, action: open }
    }
    case 'building': {
      const drafts = input.prs.filter((pr) => pr.state === 'draft')
      if (drafts.length > 0) return { reason: `Building: ${numbers(drafts)} ${isAre(drafts.length)} still ${drafts.length === 1 ? 'a draft' : 'drafts'}.`, action: open }
      const fixing = input.attention.find((record) => record.state === 'open' || record.state === 'routed')
      if (fixing !== undefined) return { reason: `Building: #${fixing.pr} has something to fix: ${attentionWords[fixing.kind] ?? fixing.kind}.`, action: open }
      if (input.branches > 0) return { reason: 'Building: a branch is linked and has no PR yet.', action: open }
      return { reason: 'Building: a session is linked and has no PR yet.', action: open }
    }
    case 'blocked':
      return { reason: `Blocked: ${input.blockers.join('; ')}.`, action: open }
    case 'ready':
      return { reason: `Dispatch marks it ready, and nothing is linked or started yet.${lastBuildWords(input.build)}`, action: { kind: 'start' } }
    case 'planned': {
      if (!input.ready) return { reason: 'Planned: Dispatch does not mark it ready, so it waits for you to look first.', action: open }
      const unmerged = input.prs.filter((pr) => pr.state === 'closed' || pr.state === 'unknown')
      if (unmerged.length > 0) return { reason: `Planned: ${numbers(unmerged)} ${unmerged.length === 1 ? 'was' : 'were'} closed without a merge seen, and nothing is open.`, action: open }
      const kinds = [...new Set(input.linkKinds)].map((kind) => kindWords[kind] ?? kind)
      return { reason: `Planned: ${kinds.length === 0 ? 'something' : kinds.join(' and ')} ${kinds.length > 1 ? 'are' : 'is'} linked, and no work has started.${lastBuildWords(input.build)}`, action: canStart(stage, input) ? { kind: 'start' } : open }
    }
  }
}
