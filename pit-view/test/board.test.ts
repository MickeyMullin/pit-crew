// test/board.test.ts
// the Board's pure parts (section 13 of DESIGN.md, The Board): each stage of the stage table has a lane, a fixture item in each stage lands in the right lane with a reason naming the rule that put it there, and its card offers the action that answers it; the page's lane list stays in step with the server's
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { explainStage, laneOfStage, lanes } from '../src/board.ts'
import type { CardAction, Lane, ReasonInput } from '../src/board.ts'
import { agentWindowMs, stageOf, stages } from '../src/work.ts'
import type { Stage, StageInput } from '../src/work.ts'
import type { BuildFact } from '../src/buildstore.ts'
import { boardLanes } from '../public/boardview.ts'

const now = Date.parse('2026-10-26T14:00:00.000Z')
const ago = (ms: number): string => new Date(now - ms).toISOString()

// an open, ready task with nothing linked, in both shapes: what the stage reads and what the reason reads
type Fixture = { status?: 'open' | 'done' } & Partial<ReasonInput>
const facts = (fixture: Fixture): { stage: StageInput, reason: ReasonInput } => {
  const reason: ReasonInput = { ready: true, blockers: [], prs: [], attention: [], sessions: [], runs: [], branches: 0, links: 0, linkKinds: [], now, ...fixture }
  return { reason, stage: { ...reason, status: fixture.status ?? 'open', blockers: reason.blockers.length } }
}

const pr = (number: number, state: ReasonInput['prs'][number]['state'], approvedMergeable = false) => ({ number, state, approvedMergeable })

const build = (status: BuildFact['status'], patch: Partial<BuildFact> = {}): BuildFact => ({ id: 1, status, runner: 'codex', model: null, branch: 'feat/invented', startedAt: ago(5 * 60_000), question: null, note: null, pr: null, ...patch })

// one invented work item per row of the stage table, and some rows twice, for each rule of the row: the stage it must be in, the lane it must be drawn in, what its reason must say, and its action
const cases: { name: string, fixture: Fixture, stage: Stage, lane: Lane, reason: RegExp, action: CardAction }[] = [
  { name: 'a done task', fixture: { status: 'done', prs: [pr(101, 'merged')], links: 1, linkKinds: ['pr'] }, stage: 'done', lane: 'done', reason: /^The Dispatch task is done\.$/, action: { kind: 'open' } },
  { name: 'every PR merged', fixture: { prs: [pr(101, 'merged'), pr(102, 'merged')], links: 2, linkKinds: ['pr', 'pr'] }, stage: 'verify', lane: 'verify', reason: /^Every linked PR is merged \(#101, #102\); check the result, then close the task\.$/, action: { kind: 'verify' } },
  { name: 'a fix that needs the owner', fixture: { prs: [pr(103, 'open')], attention: [{ pr: 103, kind: 'ci', state: 'needsYou' }], links: 1, linkKinds: ['pr'] }, stage: 'needsYou', lane: 'needsYou', reason: /^A fix on #103 needs you: failing CI\.$/, action: { kind: 'reply', pr: 103 } },
  { name: 'a run waiting for input', fixture: { prs: [pr(104, 'open')], runs: [{ pr: 104, status: 'needsInput' }], links: 1, linkKinds: ['pr'] }, stage: 'needsYou', lane: 'needsYou', reason: /^A Pit View run on #104 is waiting for your answer\.$/, action: { kind: 'reply', pr: 104 } },
  { name: 'a session with a question', fixture: { prs: [pr(105, 'draft')], sessions: [{ lastAt: ago(60 * 60_000), question: true }], links: 1, linkKinds: ['pr'] }, stage: 'needsYou', lane: 'needsYou', reason: /^A linked session stopped with a question\.$/, action: { kind: 'reply', pr: 105 } },
  { name: 'an approved, mergeable PR', fixture: { prs: [pr(106, 'open', true)], links: 1, linkKinds: ['pr'] }, stage: 'needsYou', lane: 'needsYou', reason: /^#106 is approved and ready to merge\.$/, action: { kind: 'merge', pr: 106 } },
  { name: 'a running run', fixture: { prs: [pr(107, 'open')], runs: [{ pr: 107, status: 'running' }], links: 1, linkKinds: ['pr'] }, stage: 'agentsWorking', lane: 'agentsWorking', reason: /^A Pit View run on #107 is running\.$/, action: { kind: 'open' } },
  { name: 'a session writing now', fixture: { sessions: [{ lastAt: ago(2 * 60_000), question: false }], links: 1, linkKinds: ['session'] }, stage: 'agentsWorking', lane: 'agentsWorking', reason: /^A linked session wrote to its file 2 minutes ago\.$/, action: { kind: 'open' } },
  { name: 'an open PR with no attention', fixture: { prs: [pr(108, 'open')], links: 1, linkKinds: ['pr'] }, stage: 'waitingOnReview', lane: 'waitingOnReview', reason: /^#108 is open and waiting for review\.$/, action: { kind: 'open' } },
  { name: 'a draft PR', fixture: { prs: [pr(109, 'draft')], links: 1, linkKinds: ['pr'] }, stage: 'building', lane: 'agentsWorking', reason: /^Building: #109 is still a draft\.$/, action: { kind: 'open' } },
  { name: 'a branch and no PR', fixture: { branches: 1, links: 1, linkKinds: ['branch'] }, stage: 'building', lane: 'agentsWorking', reason: /^Building: a branch is linked and has no PR yet\.$/, action: { kind: 'open' } },
  { name: 'a blocker', fixture: { ready: false, blockers: ['waits on #1', 'Invented parent'] }, stage: 'blocked', lane: 'blocked', reason: /^Blocked: waits on #1; Invented parent\.$/, action: { kind: 'open' } },
  { name: 'ready with nothing linked', fixture: {}, stage: 'ready', lane: 'readyToStart', reason: /^Dispatch marks it ready, and nothing is linked or started yet\.$/, action: { kind: 'start' } },
  { name: 'a manual task', fixture: { ready: false }, stage: 'planned', lane: 'readyToStart', reason: /^Planned: Dispatch does not mark it ready, so it waits for you to look first\.$/, action: { kind: 'open' } },
  { name: 'ready with a ticket and a register line linked', fixture: { links: 2, linkKinds: ['ticket', 'register'] }, stage: 'planned', lane: 'readyToStart', reason: /^Planned: a ticket and a register line are linked, and no work has started\.$/, action: { kind: 'start' } },
  { name: 'a handoff linked and Dispatch not ready', fixture: { ready: false, links: 1, linkKinds: ['handoff'] }, stage: 'planned', lane: 'readyToStart', reason: /^Planned: Dispatch does not mark it ready/, action: { kind: 'open' } },
  { name: 'a build that runs', fixture: { build: build('running'), branches: 1, links: 1, linkKinds: ['branch'] }, stage: 'agentsWorking', lane: 'agentsWorking', reason: /^A build on Codex is running, started 5 minutes ago\.$/, action: { kind: 'open' } },
  { name: 'a build that ended with a question', fixture: { build: build('needsInput', { question: 'Which  one?\nThis?' }), branches: 1, sessions: [{ lastAt: ago(60_000), question: false }], links: 2, linkKinds: ['branch', 'session'] }, stage: 'needsYou', lane: 'needsYou', reason: /^The build on Codex stopped with a question: Which one\? This\?$/, action: { kind: 'reply', pr: null } },
  { name: 'a build that failed', fixture: { build: build('failed', { note: 'noResult: it ended' }) }, stage: 'ready', lane: 'readyToStart', reason: /^Dispatch marks it ready, and nothing is linked or started yet\. The last build, on Codex, failed: noResult: it ended$/, action: { kind: 'start' } },
  { name: 'a build that was stopped, on a promoted item', fixture: { build: build('stopped', { note: null }), links: 1, linkKinds: ['register'] }, stage: 'planned', lane: 'readyToStart', reason: /no work has started\. The last build, on Codex, was stopped\.$/, action: { kind: 'start' } },
  { name: 'a build that finished with its draft PR', fixture: { build: build('done'), prs: [pr(111, 'draft')], links: 1, linkKinds: ['pr'] }, stage: 'building', lane: 'agentsWorking', reason: /^Building: #111 is still a draft\.$/, action: { kind: 'open' } },
  { name: 'a PR closed without merging', fixture: { prs: [pr(110, 'closed')], links: 1, linkKinds: ['pr'] }, stage: 'planned', lane: 'readyToStart', reason: /^Planned: #110 was closed without a merge seen, and nothing is open\.$/, action: { kind: 'open' } },
]

test('every stage places a fixture item in the right lane, with a reason that names the rule that put it there and the action that answers it', () => {
  for (const { name, fixture, stage, lane, reason, action } of cases) {
    const { stage: stageInput, reason: reasonInput } = facts(fixture)
    const found = stageOf(stageInput)
    assert.equal(found, stage, name)
    assert.equal(laneOfStage[found], lane, name)
    const explained = explainStage(found, reasonInput)
    assert.match(explained.reason, reason, name)
    assert.deepEqual(explained.action, action, name)
  }
  // every row of the stage table has a case
  assert.deepEqual([...new Set(cases.map((entry) => entry.stage))].sort(), [...stages].sort())
})

test('the lanes are the plan\'s seven, in its order, and every stage has one; Building is drawn with the agents and Planned with what is ready to start', () => {
  assert.deepEqual(lanes, ['needsYou', 'agentsWorking', 'waitingOnReview', 'readyToStart', 'blocked', 'verify', 'done'])
  for (const stage of stages) assert.ok(lanes.includes(laneOfStage[stage]), stage)
  assert.equal(laneOfStage.building, 'agentsWorking')
  assert.equal(laneOfStage.planned, 'readyToStart')
  // the page's own list, which it cannot import, is the same lanes in the same order
  assert.deepEqual(boardLanes.map((lane) => lane.key), [...lanes])
  assert.deepEqual(boardLanes.map((lane) => lane.label), ['Needs you', 'Agents working', 'Waiting on review', 'Ready to start', 'Blocked', 'Verify', 'Done'])
})

test('a session at the edge of the working window is said to have written just now, and several open PRs are named together', () => {
  const working = facts({ sessions: [{ lastAt: ago(30_000), question: false }, { lastAt: ago(agentWindowMs), question: false }], links: 2, linkKinds: ['session', 'session'] })
  assert.equal(explainStage(stageOf(working.stage), working.reason).reason, 'A linked session wrote to its file less than a minute ago.')
  const waiting = facts({ prs: [pr(111, 'open'), pr(112, 'open')], links: 2, linkKinds: ['pr', 'pr'] })
  assert.equal(explainStage(stageOf(waiting.stage), waiting.reason).reason, '#111, #112 are open and waiting for review.')
})
