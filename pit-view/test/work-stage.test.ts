// test/work-stage.test.ts
// stageOf, one test for each row of the stage table in section 13 of DESIGN.md, and the order the rows are tried in; planLinks, auto-linking a PR to a work item
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentWindowMs, branchTaskId, planLinks, prRef, stageOf, stages } from '../src/work.ts'
import type { LinkRow, PrFact, StageInput } from '../src/work.ts'

const now = Date.parse('2026-10-26T14:00:00.000Z')
const ago = (ms: number): string => new Date(now - ms).toISOString()

// an open, ready task with nothing linked
const base: StageInput = { status: 'open', ready: true, blockers: 0, prs: [], attention: [], sessions: [], runs: [], branches: 0, deliveryLinks: 0, now }
const with_ = (patch: Partial<StageInput>): StageInput => ({ ...base, ...patch })
const pr = (state: StageInput['prs'][number]['state'], approvedMergeable = false): StageInput['prs'][number] => ({ state, approvedMergeable })

test('the stage table has nine rows, in the order section 13 gives them', () => {
  assert.deepEqual(stages, ['done', 'verify', 'needsYou', 'agentsWorking', 'waitingOnReview', 'building', 'blocked', 'ready', 'planned'])
})

test('Done: the Dispatch task is done, whatever else is true', () => {
  assert.equal(stageOf(with_({ status: 'done' })), 'done')
  assert.equal(stageOf(with_({ status: 'done', prs: [pr('open', true)], attention: [{ state: 'needsYou' }], blockers: 2, deliveryLinks: 1 })), 'done')
})

test('Verify: at least one linked PR, all merged, task still open', () => {
  assert.equal(stageOf(with_({ prs: [pr('merged')], deliveryLinks: 1 })), 'verify')
  assert.equal(stageOf(with_({ prs: [pr('merged'), pr('merged')], deliveryLinks: 2, attention: [{ state: 'needsYou' }] })), 'verify')
  // one still open is not all merged
  assert.notEqual(stageOf(with_({ prs: [pr('merged'), pr('open')], deliveryLinks: 2 })), 'verify')
  // no PR at all is not Verify
  assert.notEqual(stageOf(with_({ prs: [] })), 'verify')
  // a PR whose outcome is not known is not merged
  assert.notEqual(stageOf(with_({ prs: [pr('merged'), pr('unknown')], deliveryLinks: 2 })), 'verify')
  // a PR closed without merging is set aside, so the merged one alone decides
  assert.equal(stageOf(with_({ prs: [pr('merged'), pr('closed')], deliveryLinks: 2 })), 'verify')
  assert.notEqual(stageOf(with_({ prs: [pr('closed')], deliveryLinks: 1 })), 'verify')
})

test('Needs you: an attention record that needs you, a session stopped with a question, or a PR approved and mergeable', () => {
  assert.equal(stageOf(with_({ prs: [pr('open')], attention: [{ state: 'needsYou' }], deliveryLinks: 1 })), 'needsYou')
  assert.equal(stageOf(with_({ sessions: [{ lastAt: ago(agentWindowMs * 10), question: true }], deliveryLinks: 1 })), 'needsYou')
  assert.equal(stageOf(with_({ prs: [pr('open')], runs: [{ status: 'needsInput' }], deliveryLinks: 1 })), 'needsYou')
  assert.equal(stageOf(with_({ prs: [pr('open', true)], deliveryLinks: 1 })), 'needsYou')
  // it comes before Agents working
  assert.equal(stageOf(with_({ prs: [pr('open', true)], runs: [{ status: 'running' }], deliveryLinks: 1 })), 'needsYou')
})

test('Agents working: a linked session wrote in the last 3 minutes, or a Pit View run is running or queued', () => {
  assert.equal(stageOf(with_({ sessions: [{ lastAt: ago(agentWindowMs), question: false }], deliveryLinks: 1 })), 'agentsWorking')
  assert.equal(stageOf(with_({ sessions: [{ lastAt: ago(agentWindowMs + 1), question: false }], deliveryLinks: 1 })), 'building')
  assert.equal(stageOf(with_({ prs: [pr('open')], runs: [{ status: 'running' }], deliveryLinks: 1 })), 'agentsWorking')
  assert.equal(stageOf(with_({ prs: [pr('draft')], runs: [{ status: 'queued' }], deliveryLinks: 1 })), 'agentsWorking')
  // a run that ended counts for nothing
  assert.equal(stageOf(with_({ prs: [pr('open')], runs: [{ status: 'done' }], deliveryLinks: 1 })), 'waitingOnReview')
})

test('Waiting on review: an open, non-draft PR with no open attention', () => {
  assert.equal(stageOf(with_({ prs: [pr('open')], deliveryLinks: 1 })), 'waitingOnReview')
  assert.equal(stageOf(with_({ prs: [pr('open')], attention: [{ state: 'fixed' }, { state: 'gone' }, { state: 'skipped' }], deliveryLinks: 1 })), 'waitingOnReview')
  // open attention holds it back; with nothing else, a ready task with a link is Planned
  assert.equal(stageOf(with_({ prs: [pr('open')], attention: [{ state: 'open' }], deliveryLinks: 1 })), 'planned')
  assert.equal(stageOf(with_({ prs: [pr('open')], attention: [{ state: 'routed' }], deliveryLinks: 1 })), 'planned')
  // it comes before Building
  assert.equal(stageOf(with_({ prs: [pr('open'), pr('draft')], deliveryLinks: 2 })), 'waitingOnReview')
})

test('Building: a draft PR, or a linked branch or session with no PR yet', () => {
  assert.equal(stageOf(with_({ prs: [pr('draft')], deliveryLinks: 1 })), 'building')
  assert.equal(stageOf(with_({ branches: 1, deliveryLinks: 1 })), 'building')
  assert.equal(stageOf(with_({ sessions: [{ lastAt: null, question: false }], deliveryLinks: 1 })), 'building')
  // a branch beside a PR that is not a draft is not Building
  assert.notEqual(stageOf(with_({ prs: [pr('unknown')], branches: 1, deliveryLinks: 2 })), 'building')
  // it comes before Blocked
  assert.equal(stageOf(with_({ prs: [pr('draft')], blockers: 1, ready: false, deliveryLinks: 1 })), 'building')
})

test('Blocked: Dispatch readiness has blockers', () => {
  assert.equal(stageOf(with_({ ready: false, blockers: 1 })), 'blocked')
  assert.equal(stageOf(with_({ ready: false, blockers: 2, deliveryLinks: 1 })), 'blocked')
})

test('Ready: Dispatch says ready and nothing is linked', () => {
  assert.equal(stageOf(with_({})), 'ready')
  // a source (a register line or a ticket) is not delivery, so it does not hold Ready back
  assert.equal(stageOf(with_({ deliveryLinks: 0 })), 'ready')
  assert.equal(stageOf(with_({ deliveryLinks: 1 })), 'planned')
})

test('Planned: everything else, such as a manual task Dispatch does not call ready', () => {
  assert.equal(stageOf(with_({ ready: false })), 'planned')
  assert.equal(stageOf(with_({ prs: [pr('unknown')], deliveryLinks: 1 })), 'planned')
})

const repo = 'octo-example/orbit'
const fact = (number: number, patch: Partial<PrFact> = {}): PrFact => ({ number, title: `Invented PR ${number}`, url: `https://github.example.test/${repo}/pull/${number}`, headRef: `feature/invented-${number}`, tickets: [], state: 'open', approvedMergeable: false, ...patch })
const link = (id: number, dispatchId: number, number: number, removedAt: string | null = null, kind = 'pr'): LinkRow => ({ id, dispatchId, kind, ref: prRef(repo, number), origin: 'auto', actor: 'pit-view', createdAt: ago(0), removedAt })

test('planLinks: a PR whose ticket key is one work item\'s ticket links to it', () => {
  const plan = planLinks({ repo, items: [{ id: 7, ticketKey: 'INV-12' }, { id: 8, ticketKey: 'INV-13' }], prs: [fact(101, { tickets: ['INV-12'] }), fact(102)], links: [] })
  assert.deepEqual(plan.add, [{ dispatchId: 7, number: 101, ref: `${repo}#101` }])
  assert.equal(plan.unlinked.get(102), null)
  assert.equal(plan.unlinked.has(101), false)
})

test('planLinks: a key on two work items links to neither, and the PR is unlinked with the reason', () => {
  const plan = planLinks({ repo, items: [{ id: 7, ticketKey: 'INV-12' }, { id: 9, ticketKey: 'INV-12' }], prs: [fact(101, { tickets: ['INV-12'], headRef: 'feature/dispatch-7' })], links: [] })
  assert.deepEqual(plan.add, [])
  assert.match(plan.unlinked.get(101) ?? '', /INV-12 is the ticket of more than one work item \(#7, #9\)/)
})

test('planLinks: with no key matching, a dispatch-<id> token in the branch links to that work item', () => {
  const plan = planLinks({ repo, items: [{ id: 7, ticketKey: null }], prs: [fact(101, { headRef: 'feature/Dispatch-7-invented' }), fact(102, { headRef: 'feature/dispatch-70' }), fact(103, { headRef: 'feature/redispatch-7' })], links: [] })
  assert.deepEqual(plan.add, [{ dispatchId: 7, number: 101, ref: `${repo}#101` }])
  assert.match(plan.unlinked.get(102) ?? '', /names Dispatch task #70, which is not a work item/)
  assert.equal(plan.unlinked.get(103), null)
  assert.equal(branchTaskId('dispatch-7'), 7)
  assert.equal(branchTaskId('feature/dispatch-12x'), 12)
  assert.equal(branchTaskId('dispatch-'), null)
})

test('planLinks: the ticket key wins over the branch token', () => {
  const plan = planLinks({ repo, items: [{ id: 7, ticketKey: 'INV-12' }, { id: 8, ticketKey: null }], prs: [fact(101, { tickets: ['INV-12'], headRef: 'feature/dispatch-8' })], links: [] })
  assert.deepEqual(plan.add, [{ dispatchId: 7, number: 101, ref: `${repo}#101` }])
})

test('planLinks: a link removed by hand is not made again, and a PR already linked is left alone', () => {
  const items = [{ id: 7, ticketKey: 'INV-12' }, { id: 8, ticketKey: 'INV-14' }]
  const removed = planLinks({ repo, items, prs: [fact(101, { tickets: ['INV-12'] })], links: [link(1, 7, 101, ago(1000))] })
  assert.deepEqual(removed.add, [])
  assert.match(removed.unlinked.get(101) ?? '', /removed by hand/)
  // linked by hand to another item: not linked again and not listed as unlinked
  const manual = planLinks({ repo, items, prs: [fact(101, { tickets: ['INV-12'] })], links: [link(1, 8, 101)] })
  assert.deepEqual(manual.add, [])
  assert.equal(manual.unlinked.has(101), false)
  // a link to an item no longer in the project does not count
  const stale = planLinks({ repo, items, prs: [fact(101, { tickets: ['INV-12'] })], links: [link(1, 99, 101)] })
  assert.deepEqual(stale.add, [{ dispatchId: 7, number: 101, ref: `${repo}#101` }])
})
