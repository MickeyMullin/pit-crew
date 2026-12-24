// test/ui-next-action.test.ts
// the Agent drawer's Next Action section (section 8 of DESIGN.md, Drawer, Next Action): every row of the Mine and Others' tables through the pure nextActions, with the expected buttons written out by hand from the tables rather than computed by the code under test; the precedence the owner decided; that only what the drawer already offers enabled is chosen; when the section is hidden; and, in the real drawer on the fake document in test/fake-dom.ts, that the section sits under the header above Start, that its buttons copy and do not move the originals, that each opens the same confirmation as its original and Cancel and Escape bring focus back to it, and that a patch that leaves the choice as it was replaces no button. Every PR, login, and branch is invented. This is the fake document, not a browser, and the light theme is not exercised
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { OpenRow } from '../src/derive.ts'
import type { AgentCell, StartOption } from '../public/agent.ts'
import { createDrawer } from '../public/drawer.ts'
import { drawerModel, nextActions } from '../public/drawerview.ts'
import type { DrawerInput, NextAction } from '../public/drawerview.ts'
import { slideOutsOf } from '../public/slideout.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const head = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'
const repo = 'octo-example/orbit'
const viewer = 'vera-quill'
const busy = 'a run for #101 is already in flight'

const start = (kind: StartOption['kind'], label: string, button: string, patch: Partial<StartOption> = {}): StartOption => ({
  kind, label, button, command: kind === 'fix' ? 'fix-pr' : kind === 'fixCi' ? 'fix-ci' : kind === 'relevancy' ? 'relevancy-pr' : kind === 'stack' ? 'review-stack' : 'review-pr',
  args: ['101'], runners: ['claude'], posts: { kind: 'nothing', text: 'Posts nothing.' }, repo, viewer, unavailable: null, ...patch,
})

// the starts the server offers on the viewer's own PR: the self-review in tandem first, the plain one, and the relevancy check; a Fix session or Fix CI only where a test adds one
const mineStarts = (extra: StartOption[] = []): StartOption[] => [
  start('tandem', 'Tandem self-review', 'Self-review in tandem'),
  start('default', 'Self-review', 'Self-review'),
  start('relevancy', 'Relevancy check', 'Check relevancy'),
  ...extra,
]
const fixStart = (fix: NonNullable<StartOption['fix']>, patch: Partial<StartOption> = {}): StartOption => start('fix', 'Fix session', 'Fix requested changes', { fix, ...patch })
const fixCiStart = (patch: Partial<StartOption> = {}): StartOption => start('fixCi', 'Fix CI', 'Fix CI', { fixCi: { failing: 2, head: head.slice(0, 7) }, ...patch })

const cell = (patch: Partial<AgentCell> = {}): AgentCell => ({
  state: 'idle', label: 'Tandem self-review', action: { kind: 'selfReview', label: 'Tandem self-review', command: 'review-pr', args: ['101', '--tandem', '--no-post'], runner: 'claude' },
  starts: mineStarts(), models: { claude: 'Sonnet', codex: 'Codex default' }, lastReviewAt: null,
  runId: null, runner: null, command: null, args: null, status: null, startedAt: null, lastStepAt: null, step: null, steps: [], tandem: false, commit: null,
  finishedAt: null, text: null, result: null, question: null, note: null, jumped: false, resolvedByHand: false, firstNote: null, resume: null, costUsd: null,
  extraInstructions: null, recorded: null, sessionStart: null, origin: null, queuedAt: null, posted: null, postOffer: null, storedOffer: null, stackRun: null,
  ...patch,
} as AgentCell)

const review = (findings: number, verdict: 'changesRequested' | 'approve' = findings > 0 ? 'changesRequested' : 'approve') => ({
  kind: 'review', verdict, recommendation: null, findings, ci: 'green', posted: null, notPostedReason: 'noPost', report: '~/agents/output/PR-101.md',
}) as unknown as AgentCell['result']

const ran = (patch: Partial<AgentCell> = {}): Partial<AgentCell> => ({
  runId: 7, runner: 'claude', command: 'review-pr', args: ['101', '--no-post'], startedAt: '2026-10-28T13:00:00Z', ...patch,
})

// the viewer's own PR waiting on a requested reviewer, unless a test says otherwise
const mine = (patch: Record<string, unknown> = {}): OpenRow => ({
  number: 101, section: 'mine', url: `https://example.test/${repo}/pull/101`, title: 'fix(retry): back off between attempts',
  author: { login: viewer, alias: 'You' }, headRef: 'fix/retry', baseRef: 'main', primaryBase: true, headOid: head.slice(0, 7), headSha: head,
  group: 'awaitingReview', stage: 'awaitingReview', merge: { state: 'needsReview', label: 'Needs review' }, issues: [],
  reviewers: [{ login: 'sam-tran', alias: 'Sam', state: 'requested' }],
  selfReview: { state: 'current', reviewedOid: head.slice(0, 7), headOid: head.slice(0, 7), tandem: false, id: 5, file: 'PR-101.md', at: '2026-10-28T12:00:00Z' },
  changesRequested: null, p3: null, stack: null, basedOn: null, agent: cell(), ...patch,
} as unknown as OpenRow)

const draft = (patch: Record<string, unknown> = {}): OpenRow => mine({ group: 'drafts', stage: 'draft', merge: { state: 'draft', label: '—' }, reviewers: [], ...patch })
const approved = (patch: Record<string, unknown> = {}): OpenRow => mine({ group: 'readyToMerge', stage: 'approved', merge: { state: 'ready', label: 'Ready' }, reviewers: [{ login: 'sam-tran', alias: 'Sam', state: 'approved' }], ...patch })
const chip = (kind: string) => ({ kind, label: kind })

const othersStarts = (again: boolean, extra: StartOption[] = []): StartOption[] => [
  start('tandem', again ? 'Tandem re-review' : 'Tandem review', again ? 'Re-review in tandem' : 'Review in tandem'),
  start('default', again ? 'Re-review' : 'Review', again ? 'Re-review PR' : 'Review PR'),
  ...extra,
]

const others = (patch: Record<string, unknown> = {}, starts: StartOption[] = othersStarts(false)): OpenRow => ({
  ...mine(), section: 'others', author: { login: 'sam-tran', alias: 'Sam' }, group: 'yourMove', flags: [{ kind: 'requestedOfYou', label: 'Requested of you' }],
  reviewers: [{ login: viewer, alias: 'You', state: 'requested' }], agent: cell({ starts }), ...patch,
} as unknown as OpenRow)

// what a test compares: each button's kind and text, as the table names it
const shown = (actions: readonly NextAction[]): string[][] => actions.map((action) => [action.kind, action.text])
const pick = (row: OpenRow, open = true) => {
  const choice = nextActions(row, open)
  return { rule: choice.rule, buttons: shown(choice.actions) }
}

// ---- the Mine table, one row at a time ----

test('Mine rows 1 to 4: a live run\'s own controls, then a blocked post, win over the PR\'s state', () => {
  // a conflicting PR, so the state rows would offer Resolve conflicts if the run did not win
  const busyStarts = mineStarts().map((option) => ({ ...option, unavailable: busy }))
  const conflicting = { issues: [chip('conflicts')], merge: { state: 'blocked', label: 'Blocked' } }
  assert.deepEqual(pick(mine({ ...conflicting, agent: cell({ ...ran({ status: 'queued' }), state: 'queued', starts: busyStarts }) })), { rule: 'M1', buttons: [['stop', 'Remove from queue']] })
  assert.deepEqual(pick(mine({ ...conflicting, agent: cell({ ...ran({ status: 'running' }), state: 'running', starts: busyStarts }) })), { rule: 'M2', buttons: [['stop', 'Stop'], ['stop', 'Stop and open']] })
  const waiting = cell({ ...ran({ status: 'needsInput' }), state: 'done', question: 'Post it?', resume: 'cd ~/dev/orbit && claude --resume 6f1c' })
  assert.deepEqual(pick(mine({ ...conflicting, agent: waiting })), { rule: 'M3', buttons: [['copyResume', 'Copy resume command'], ['reread', 'Re-read result']] })
  const blocked = cell({
    ...ran({ status: 'done' }), state: 'done', text: 'Review done · post not made',
    result: { ...review(2), notPostedReason: 'postBlocked', posted: null, report: '~/agents/output/PR-101.md' } as AgentCell['result'],
    postOffer: { runId: 7, form: 'requestChanges', headSha: head, repo, viewer } as unknown as AgentCell['postOffer'],
  })
  assert.deepEqual(pick(mine({ ...conflicting, agent: blocked })), { rule: 'M4', buttons: [['post', 'Post it'], ['report', 'Open report']] })
})

test('Mine row 5: conflicts offer Resolve conflicts, ahead of Fix requested changes', () => {
  const row = mine({ group: 'changesRequested', stage: 'changesRequested', merge: { state: 'blocked', label: 'Blocked' }, issues: [chip('changesRequested'), chip('conflicts')], agent: cell({ starts: mineStarts([fixStart({ remote: true, selfReview: null, relevancy: null })]) }) })
  assert.deepEqual(pick(row), { rule: 'M5', buttons: [['action', 'Resolve conflicts']] })
})

test('Mine row 6: unanswered changes requested offer Fix requested changes, and the last Fix session\'s resume command when it has one', () => {
  const fix = fixStart({ remote: true, selfReview: null, relevancy: null })
  const base = { group: 'changesRequested', stage: 'changesRequested', merge: { state: 'blocked', label: 'Blocked' }, issues: [chip('changesRequested'), chip('behind')] }
  assert.deepEqual(pick(mine({ ...base, agent: cell({ starts: mineStarts([fix]) }) })), { rule: 'M6', buttons: [['start', 'Fix requested changes']] })
  const fixed = cell({ ...ran({ command: 'fix-pr', args: ['101'], status: 'done' }), state: 'done', text: 'Not pushed', resume: 'cd ~/dev/orbit && claude --resume 9a2b', starts: mineStarts([fix]) })
  assert.deepEqual(pick(mine({ ...base, agent: fixed })), { rule: 'M6', buttons: [['start', 'Fix requested changes'], ['copyResume', 'Copy resume command']] })
  // a review's resume command is not a Fix session to open
  const reviewed = cell({ ...ran({ status: 'done' }), state: 'done', text: 'Changes requested', result: review(2), resume: 'cd ~/dev/orbit && claude --resume 1c3d', starts: mineStarts([fix]) })
  assert.deepEqual(pick(mine({ ...base, agent: reviewed })).buttons, [['start', 'Fix requested changes']])
})

test('Mine row 7: a branch behind the primary branch offers Update branch, ahead of Squash and merge on an approved PR', () => {
  // both are offered in the Actions section here; the owner's decision is that Update branch comes first
  assert.deepEqual(pick(approved({ issues: [chip('behind')] })), { rule: 'M7', buttons: [['action', 'Update branch']] })
  // a stack's upper layer has no Update branch, so its row falls through
  assert.notEqual(pick(approved({ issues: [chip('behind')], primaryBase: false, baseRef: 'feat/lower' })).rule, 'M7')
})

test('Mine row 8: ready to merge into the primary branch offers Squash and merge; a stacked or release base falls through', () => {
  assert.deepEqual(pick(approved()), { rule: 'M8', buttons: [['action', 'Squash and merge']] })
  assert.deepEqual(pick(mine({ group: 'readyToMerge', stage: 'approved', merge: { state: 'checking', label: 'Checking' }, reviewers: [{ login: 'sam-tran', alias: 'Sam', state: 'approved' }] })), { rule: 'M8', buttons: [['action', 'Squash and merge']] })
  assert.notEqual(pick(approved({ primaryBase: false, baseRef: 'release/2.4' })).rule, 'M8')
})

test('Mine row 9: a draft with no self-review yet offers the self-review in tandem', () => {
  assert.deepEqual(pick(draft({ selfReview: { state: 'none', reviewedOid: null, headOid: head.slice(0, 7), tandem: false, id: null, file: null, at: null } })), { rule: 'M9', buttons: [['start', 'Self-review in tandem']] })
})

test('Mine row 10: a draft whose self-review came back clean offers Mark ready, and Self-review again once the head has moved', () => {
  const clean = { ...ran({ status: 'done' }), text: 'Clean · mark ready?', result: review(0) }
  assert.deepEqual(pick(draft({ agent: cell({ ...clean, state: 'done' }) })), { rule: 'M10', buttons: [['action', 'Mark ready']] })
  assert.deepEqual(pick(draft({ agent: cell({ ...clean, state: 'idle' }) })), { rule: 'M10', buttons: [['action', 'Mark ready'], ['start', 'Self-review in tandem']] })
})

test('Mine row 11: a draft whose self-review of its head has findings offers the same Fix requested changes start as row 6, and its report', () => {
  const findings = { ...ran({ status: 'done' }), state: 'done' as const, text: 'Changes requested', result: review(3) }
  const fix = fixStart({ remote: false, selfReview: { sha: head.slice(0, 7), findings: 3 }, relevancy: null })
  assert.deepEqual(pick(draft({ agent: cell({ ...findings, starts: mineStarts([fix]) }) })), { rule: 'M11', buttons: [['start', 'Fix requested changes'], ['report', 'Open report']] })
  // even after a later non-review run becomes latest, M11 still offers Open report from the current self-review report on disk
  const afterRelevancy = { ...ran({ command: 'relevancy-pr', args: ['101'], status: 'done' }), state: 'done' as const, text: 'Relevant', result: { kind: 'relevancy', verdict: 'relevant', reason: 'Still needed.' } as unknown as AgentCell['result'] }
  assert.deepEqual(pick(draft({ agent: cell({ ...afterRelevancy, starts: mineStarts([fix]) }) })), { rule: 'M11', buttons: [['start', 'Fix requested changes'], ['report', 'Open report']] })
  // Open report opens the current self-review's stored report by its id, whether it came from a file or, with no file named, from a run, and also while the latest run is the review itself
  const opened = (row: OpenRow) => nextActions(row, true).actions.flatMap((action) => action.kind === 'report' ? [[action.name, action.storedId]] : [])
  assert.deepEqual(opened(draft({ agent: cell({ ...afterRelevancy, starts: mineStarts([fix]) }) })), [['PR-101.md', 5]])
  assert.deepEqual(opened(draft({ agent: cell({ ...findings, starts: mineStarts([fix]) }) })), [['PR-101.md', 5]])
  const fromRun = nextActions(draft({ agent: cell({ ...afterRelevancy, starts: mineStarts([fix]) }), selfReview: { state: 'current', reviewedOid: head.slice(0, 7), headOid: head.slice(0, 7), tandem: false, id: 7, file: null, at: '2026-10-26T12:00:00Z' } }), true)
  assert.deepEqual(fromRun.actions.flatMap((action) => action.kind === 'report' ? [[action.name, action.storedId]] : []), [['PR-101.md', 7]])
  // a review whose report is not stored has only its file to open
  const unstored = { state: 'none', reviewedOid: null, headOid: head.slice(0, 7), tandem: false, id: null, file: null, at: null }
  assert.deepEqual(opened(draft({ agent: cell({ ...findings, starts: mineStarts([fix]) }), selfReview: unstored })), [['PR-101.md', null]])
  // without the Fix session the server offers for a self-review's findings, nothing is put in its place, even when CI is failing
  assert.deepEqual(pick(draft({ issues: [chip('ciFailing')], agent: cell({ ...findings, starts: mineStarts([fixCiStart()]) }) })), { rule: 'M11', buttons: [] })
  // and when the Fix session is offered but unavailable, M11 still holds and does not substitute Fix CI
  assert.deepEqual(pick(draft({ issues: [chip('ciFailing')], agent: cell({ ...findings, starts: mineStarts([fixStart({ remote: false, selfReview: { sha: head.slice(0, 7), findings: 3 }, relevancy: null }, { unavailable: busy }), fixCiStart()]) }) })), { rule: 'M11', buttons: [] })
})

test('Mine row 12: a PR just marked ready, with no reviewer yet, offers Request review', () => {
  assert.deepEqual(pick(mine({ reviewers: [] })), { rule: 'M12', buttons: [['action', 'Request review']] })
})

test('Mine row 13: pushed since the review with no re-request offers Request review, then the self-review', () => {
  const row = mine({ stage: 'updatedNotRequested', reviewers: [{ login: 'sam-tran', alias: 'Sam', state: 'changes' }], issues: [chip('changesRequested')], merge: { state: 'blocked', label: 'Blocked' } })
  assert.deepEqual(pick(row), { rule: 'M13', buttons: [['action', 'Request review'], ['start', 'Self-review in tandem']] })
})

test('Mine row 14: waiting on a reviewer offers nothing', () => {
  assert.deepEqual(pick(mine()), { rule: 'M14', buttons: [] })
  assert.deepEqual(pick(mine({ stage: 'reReviewRequested', reviewers: [{ login: 'sam-tran', alias: 'Sam', state: 'requested' }], issues: [chip('changesRequested')], merge: { state: 'blocked', label: 'Blocked' } })), { rule: 'M14', buttons: [] })
})

test('Mine row 15: CI failing with nothing above matched offers Fix CI, and nothing in its place without it', () => {
  const failing = { group: 'awaitingReview', stage: 'approved', merge: { state: 'blocked', label: 'Blocked' }, reviewers: [{ login: 'sam-tran', alias: 'Sam', state: 'approved' }], issues: [chip('ciFailing')] }
  assert.deepEqual(pick(mine({ ...failing, agent: cell({ starts: mineStarts([fixCiStart()]) }) })), { rule: 'M15', buttons: [['start', 'Fix CI']] })
  assert.deepEqual(pick(mine(failing)), { rule: 'M15', buttons: [] })
})

test('Mine row 16: an approved PR GitHub is still checking, with no Merge offered, offers nothing', () => {
  assert.deepEqual(pick(mine({ group: 'readyToMerge', stage: 'approved', merge: { state: 'checking', label: 'Checking' }, primaryBase: false, baseRef: 'feat/lower', reviewers: [{ login: 'sam-tran', alias: 'Sam', state: 'approved' }] })), { rule: 'M16', buttons: [] })
})

// ---- the Others' table ----

test('Others\' rows start, as Mine rows do, with a live run\'s own controls and then a blocked post, ahead of the review starts', () => {
  const refused = othersStarts(false).map((option) => ({ ...option, unavailable: busy }))
  assert.deepEqual(pick(others({ agent: cell({ ...ran({ status: 'queued' }), state: 'queued', starts: refused }) })), { rule: 'O0a', buttons: [['stop', 'Remove from queue']] })
  assert.deepEqual(pick(others({ agent: cell({ ...ran({ status: 'running' }), state: 'running', starts: refused }) })), { rule: 'O0b', buttons: [['stop', 'Stop'], ['stop', 'Stop and open']] })
  const waiting = cell({ ...ran({ status: 'needsInput' }), state: 'done', question: 'Post it?', resume: 'cd ~/dev/orbit && claude --resume 6f1c', starts: othersStarts(false) })
  assert.deepEqual(pick(others({ agent: waiting })), { rule: 'O0c', buttons: [['copyResume', 'Copy resume command'], ['reread', 'Re-read result']] })
  const blocked = cell({
    ...ran({ status: 'done' }), state: 'done', text: 'Review done · post not made', starts: othersStarts(false),
    result: { ...review(2), notPostedReason: 'postBlocked', posted: null, report: '~/agents/output/PR-101.md' } as AgentCell['result'],
    postOffer: { runId: 7, form: 'requestChanges', headSha: head, repo, viewer } as unknown as AgentCell['postOffer'],
  })
  assert.deepEqual(pick(others({ agent: blocked })), { rule: 'O0d', buttons: [['post', 'Post it'], ['report', 'Open report']] })
  // a waiting-on-author PR, which offers nothing by its state, still shows its live run's controls
  assert.deepEqual(pick(others({ group: 'waitingOnAuthor', flags: [], agent: cell({ ...ran({ status: 'running' }), state: 'running', starts: refused }) })).rule, 'O0b')
})

test('Others\' row O1: Your move on a PR the viewer never reviewed offers the review in tandem, then the single review', () => {
  assert.deepEqual(pick(others()), { rule: 'O1', buttons: [['start', 'Review in tandem'], ['start', 'Review PR']] })
})

test('Others\' row O1 offers the single review alone when the review in tandem cannot start', () => {
  const noTandem = othersStarts(false).map((option) => option.kind === 'tandem' ? { ...option, unavailable: 'the secondary reviewer cannot run' } : option)
  assert.deepEqual(pick(others({}, noTandem)), { rule: 'O1', buttons: [['start', 'Review PR']] })
  assert.deepEqual(pick(others({}, othersStarts(false).filter((option) => option.kind !== 'tandem'))), { rule: 'O1', buttons: [['start', 'Review PR']] })
})

test('Others\' row O2: Your move on a PR the viewer reviewed before offers the re-review in tandem alone', () => {
  assert.deepEqual(pick(others({ flags: [{ kind: 'reReview', label: 'Re-review' }] }, othersStarts(true))), { rule: 'O2', buttons: [['start', 'Re-review in tandem']] })
})

test('Others\' row O3: a PR in a stack offers Review stack, then Review PR', () => {
  const stacked = others({ group: 'waitingOnAuthor', flags: [], stack: { position: 2, size: 3 } }, othersStarts(false, [start('stack', 'Review stack', 'Review stack')]))
  assert.deepEqual(pick(stacked), { rule: 'O3', buttons: [['start', 'Review stack'], ['start', 'Review PR']] })
})

test('Others\' row O4: a Dependabot PR offers its single review', () => {
  const bump = others({ group: 'bots', flags: [], author: { login: 'dependabot[bot]', alias: 'Dependabot' } }, [start('default', 'Review', 'Review PR', { command: 'review-dependabot' })])
  assert.deepEqual(pick(bump), { rule: 'O4', buttons: [['start', 'Review PR']] })
})

test('Others\' row O5: ready to merge, waiting on author, and another bot\'s PR offer nothing', () => {
  assert.deepEqual(pick(others({ group: 'readyToMerge', flags: [] })), { rule: 'O5', buttons: [] })
  assert.deepEqual(pick(others({ group: 'waitingOnAuthor', flags: [] })), { rule: 'O5', buttons: [] })
  const otherBot = others({ group: 'bots', flags: [], merge: { state: 'ready', label: 'Ready' } }, [start('default', 'Review', 'Review PR')])
  assert.deepEqual(pick(otherBot), { rule: 'O5', buttons: [] })
})

// ---- what is never chosen, and when the section is hidden ----

test('a start or an action the drawer shows disabled is never chosen, and nothing else is put in its place', () => {
  // a run in flight: every start is refused by the server, so Your move offers nothing and does not fall through to Review stack
  const refused = othersStarts(false, [start('stack', 'Review stack', 'Review stack')]).map((option) => option.kind === 'stack' ? option : { ...option, unavailable: busy })
  assert.deepEqual(pick(others({ stack: { position: 2, size: 3 } }, refused)), { rule: 'O1', buttons: [] })
  // the alternate is dropped alone when only it is refused
  const single = othersStarts(false).map((option) => option.kind === 'default' ? { ...option, unavailable: 'set cloneDir first' } : option)
  assert.deepEqual(pick(others({}, single)).buttons, [['start', 'Review in tandem']])
  // Resolve conflicts shown disabled while Claude's update-pr command is not installed: stops at M5 and does not fall through to Fix requested changes
  const conflictingWithChanges = mine({
    group: 'changesRequested', stage: 'changesRequested', merge: { state: 'blocked', label: 'Blocked' },
    issues: [chip('changesRequested'), chip('conflicts')],
    agent: cell({ updateRefusal: 'install update-pr', starts: mineStarts([fixStart({ remote: true, selfReview: null, relevancy: null })]) }),
  })
  assert.deepEqual(pick(conflictingWithChanges), { rule: 'M5', buttons: [] })
  // stacked PR with conflicts (no Resolve conflicts offered): still stops at M5 and does not offer Fix requested changes
  const stackedConflicts = mine({
    group: 'changesRequested', stage: 'changesRequested', merge: { state: 'blocked', label: 'Blocked' }, primaryBase: false, baseRef: 'feat/lower',
    issues: [chip('changesRequested'), chip('conflicts')],
    agent: cell({ starts: mineStarts([fixStart({ remote: true, selfReview: null, relevancy: null })]) }),
  })
  assert.deepEqual(pick(stackedConflicts), { rule: 'M5', buttons: [] })
  // Update branch shown disabled while approved and behind main: stops at M7 and does not fall through to Squash and merge
  const behindBlocked = approved({ issues: [chip('behind')], agent: cell({ updateRefusal: 'install update-pr' }) })
  assert.deepEqual(pick(behindBlocked), { rule: 'M7', buttons: [] })
  // a Fix session offered only for a relevancy check's prompt has no Start button, so M6 offers nothing and does not fall through to Update branch or Fix CI
  const promptOnly = fixStart({ remote: false, selfReview: null, relevancy: { runId: 9 } })
  assert.deepEqual(pick(mine({ group: 'changesRequested', stage: 'changesRequested', merge: { state: 'blocked', label: 'Blocked' }, issues: [chip('changesRequested'), chip('behind'), chip('ciFailing')], agent: cell({ starts: mineStarts([promptOnly, fixCiStart()]) }) })), { rule: 'M6', buttons: [] })
})

const input = (row: OpenRow, patch: Partial<DrawerInput> = {}): DrawerInput => ({ row, open: true, runs: { state: 'loading' }, reports: { state: 'loading' }, confirm: null, ...patch })

test('the section is hidden for a PR that left the open tables, a run the log asked for, an older run on the card, and the read-only form', () => {
  assert.deepEqual(shown(drawerModel(input(approved())).next), [['action', 'Squash and merge']])
  assert.deepEqual(drawerModel(input(approved(), { open: false })).next, [])
  assert.deepEqual(drawerModel(input(approved(), { asked: { runId: 4, state: 'loading', text: 'Loading run 4…' } })).next, [])
  assert.deepEqual(drawerModel(input(approved(), { olderRun: true })).next, [])
  const closedRow = { number: 101, url: 'https://example.test/x', title: 't', author: { login: viewer, alias: 'You' }, headRef: 'fix/retry', outcome: 'merged', closedBy: { alias: 'You', login: viewer, text: 'merged' }, closedAt: '2026-10-28T12:00:00Z', tickets: [] } as unknown as NonNullable<DrawerInput['closed']>['row']
  assert.deepEqual(drawerModel(input(approved(), { closed: { row: closedRow, last: { state: 'loading' }, nowMs: 0 } })).next, [])
  assert.deepEqual(drawerModel(input(mine())).next, [])
})

test('the choice is a pure function of the row and its latest run: a step, a timer, or a title changes nothing', () => {
  const running = cell({ ...ran({ status: 'running' }), state: 'running', starts: mineStarts().map((option) => ({ ...option, unavailable: busy })) })
  const before = drawerModel(input(mine({ agent: running }))).next
  const after = drawerModel(input(mine({ title: 'fix(retry): a new title', lastActivity: { at: '2026-10-28T14:00:00Z' }, agent: { ...running, lastStepAt: '2026-10-28T14:59:00Z', step: { name: 'consolidate', state: 'started' } } }))).next
  assert.equal(JSON.stringify(after), JSON.stringify(before))
})

// ---- the real drawer on the fake document ----

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}
const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

type Live = { row: OpenRow }

const withDrawer = async (first: OpenRow, check: (root: FakeElement, drawer: ReturnType<typeof createDrawer>, live: Live, active: () => FakeElement | null, sent: string[], opened: unknown[][]) => Promise<void>): Promise<void> => {
  const sent: string[] = []
  const opened: unknown[][] = []
  const fake = installFakeBrowser((async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') sent.push(String(url))
    return answer(200, [])
  }) as typeof fetch)
  const live: Live = { row: first }
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement,
      token: 'token-1',
      nowMs: () => Date.parse('2026-10-28T15:00:00Z'),
      rowOf: (number) => number === 101 ? live.row : undefined,
      repo: () => repo,
      viewer: () => viewer,
      say: () => undefined,
      reports: { open: (...asked) => { opened.push(asked) }, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
      sweepLink: () => null,
      openSweep: () => undefined,
    })
    drawer.open(101, { key: 'agent:101', number: 101 })
    await settle()
    await check(root, drawer, live, () => fake.document.activeElement, sent, opened)
  } finally {
    fake.restore()
  }
}

// the Next Action buttons, by their focus keys' prefix, which the fake document's selectors do not read
const nextButtons = (root: FakeElement): FakeElement[] => root.querySelectorAll('button').filter((button) => button.dataset.focusKey?.startsWith('next:') === true)
const titles = (root: FakeElement): string[] => root.querySelector('.drawer-body')!.children.map((child) => child.querySelector('.drawer-section-title')?.textContent ?? '')
const confirmHeading = (root: FakeElement): string => root.querySelector('#drawer-confirm-heading')?.textContent ?? ''

test('the Next Action section is the drawer body\'s first section, headed "Next Action", directly above Start', async () => {
  await withDrawer(approved(), async (root) => {
    const order = titles(root)
    assert.equal(order[0], 'Next Action')
    assert.equal(order[1], 'Start')
    assert.equal(order[2], 'Actions')
    const buttons = nextButtons(root)
    assert.deepEqual(buttons.map((button) => button.textContent), ['Squash and merge'])
  })
})

test('Open report in Next Action hands the report panel the self-review\'s stored id', async () => {
  const agent = cell({ ...ran({ status: 'done' }), state: 'done', text: 'Changes requested', result: review(3), starts: mineStarts([fixStart({ remote: false, selfReview: { sha: head.slice(0, 7), findings: 3 }, relevancy: null })]) })
  await withDrawer(draft({ agent }), async (root, _drawer, _live, _active, _sent, opened) => {
    press(root.querySelector('[data-focus-key="next:report:PR-101.md"]')!)
    assert.deepEqual(opened, [['PR-101.md', 'next:report:PR-101.md', 5]])
  })
})

test('a PR waiting on a reviewer has no Next Action section at all, and the rest of the drawer keeps its order', async () => {
  await withDrawer(mine(), async (root) => {
    assert.equal(nextButtons(root).length, 0)
    const order = titles(root)
    assert.ok(!order.includes('Next Action'))
    assert.deepEqual(order.slice(0, 2), ['Start', 'Actions'])
  })
})

test('Squash and merge in Next Action is a copy: the Actions section keeps its own, both open the same confirmation, and Cancel and Escape bring focus back to the button that asked', async () => {
  await withDrawer(approved(), async (root, drawer, _live, active, sent) => {
    assert.ok(root.querySelector('[data-focus-key="action:merge"]') !== null, 'the original stays in Actions')
    press(root.querySelector('[data-focus-key="action:merge"]')!)
    await settle()
    const fromOriginal = confirmHeading(root)
    assert.equal(fromOriginal, 'Squash and merge #101 into main?')
    press(root.querySelector('[data-focus-key="confirm-cancel"]')!)
    assert.equal(active()?.dataset.focusKey, 'action:merge')

    press(root.querySelector('[data-focus-key="next:action:merge"]')!)
    await settle()
    assert.equal(confirmHeading(root), fromOriginal)
    assert.equal(active()?.dataset.focusKey, 'confirm-cancel', 'Cancel takes focus first')
    press(root.querySelector('[data-focus-key="confirm-cancel"]')!)
    assert.equal(active()?.dataset.focusKey, 'next:action:merge')
    assert.equal(confirmHeading(root), '')

    press(root.querySelector('[data-focus-key="next:action:merge"]')!)
    await settle()
    assert.equal(slideOutsOf(document).escape(), true, 'Escape cancels the confirmation before it closes the drawer')
    assert.equal(drawer.isOpen(), true)
    assert.equal(active()?.dataset.focusKey, 'next:action:merge')
    assert.deepEqual(sent, [], 'asking sends nothing')
  })
})

test('Fix requested changes in Next Action opens the same Fix session confirmation as its Start button', async () => {
  const row = mine({ group: 'changesRequested', stage: 'changesRequested', merge: { state: 'blocked', label: 'Blocked' }, issues: [chip('changesRequested')], agent: cell({ starts: mineStarts([fixStart({ remote: true, selfReview: null, relevancy: null })]) }) })
  await withDrawer(row, async (root, _drawer, _live, active) => {
    assert.ok(root.querySelector('[data-focus-key="start:fix"]') !== null, 'the original stays in Start')
    press(root.querySelector('[data-focus-key="start:fix"]')!)
    await settle()
    const fromOriginal = confirmHeading(root)
    assert.notEqual(fromOriginal, '')
    press(root.querySelector('[data-focus-key="confirm-cancel"]')!)
    press(root.querySelector('[data-focus-key="next:start:fix"]')!)
    await settle()
    assert.equal(confirmHeading(root), fromOriginal)
    press(root.querySelector('[data-focus-key="confirm-cancel"]')!)
    assert.equal(active()?.dataset.focusKey, 'next:start:fix')
  })
})

test('a run waiting on an answer holds the section even without a resume command, so no state action is offered while it waits', () => {
  // an approved PR ready to merge, whose state row would offer Squash and merge
  const asking = (patch: Partial<AgentCell>): OpenRow => approved({ agent: cell({ ...ran({ status: 'needsInput' }), state: 'done', question: 'Post it?', ...patch }) })
  assert.deepEqual(pick(asking({ resume: null })), { rule: 'M3', buttons: [] })
  assert.deepEqual(drawerModel(input(asking({ resume: null }))).next, [])
  const others101 = others({ group: 'readyToMerge', flags: [], agent: cell({ ...ran({ status: 'needsInput' }), state: 'done', question: 'Post it?', resume: null, starts: othersStarts(false) }) })
  assert.deepEqual(pick(others101), { rule: 'O0c', buttons: [] })
})

test('the section shows a waiting run\'s question above its buttons, and no question for any other row', () => {
  const waiting = drawerModel(input(approved({ agent: cell({ ...ran({ status: 'needsInput' }), state: 'done', question: 'Post the request for changes?', resume: 'cd ~/dev/orbit && claude --resume 6f1c' }) })))
  assert.equal(waiting.nextQuestion, 'Post the request for changes?')
  assert.deepEqual(shown(waiting.next), [['copyResume', 'Copy resume command'], ['reread', 'Re-read result']])
  // a question the run did not record reads as the Waiting card says it
  const unrecorded = drawerModel(input(approved({ agent: cell({ ...ran({ status: 'needsInput' }), state: 'done', question: null, resume: 'cd ~/dev/orbit && claude --resume 6f1c' }) })))
  assert.equal(unrecorded.nextQuestion, 'The run stopped to ask a question but did not record it. Open its session to see it.')
  assert.equal(drawerModel(input(approved())).nextQuestion, null)
})

test('in the real drawer, the Next Action section shows the waiting run\'s question above Copy resume command, and a question-only patch updates the text without replacing the buttons', async () => {
  const waiting = (question: string) => cell({ ...ran({ status: 'needsInput' }), state: 'done', question, resume: 'cd ~/dev/orbit && claude --resume 6f1c' })
  await withDrawer(approved({ agent: waiting('Post the request for changes?') }), async (root, drawer, live, active) => {
    const question = root.querySelector('[data-next-question]')
    assert.equal(question?.textContent, 'Post the request for changes?')
    assert.equal(titles(root)[0], 'Next Action')
    assert.deepEqual(nextButtons(root).map((button) => button.textContent), ['Copy resume command', 'Re-read result'])
    const copy = root.querySelector('[data-focus-key="next:copy-resume"]')!
    copy.focus()
    live.row = approved({ agent: waiting('Post as comment instead?') })
    drawer.update()
    await settle()
    assert.equal(root.querySelector('[data-next-question]')?.textContent, 'Post as comment instead?')
    assert.equal(root.querySelector('[data-focus-key="next:copy-resume"]'), copy, 'same button element across question-only patch')
    assert.equal(active(), copy, 'focus stays on the button')
  })
})

test('Stop in Next Action opens the Running card\'s own stop confirmation', async () => {
  const running = cell({ ...ran({ status: 'running' }), state: 'running', starts: mineStarts().map((option) => ({ ...option, unavailable: busy })) })
  await withDrawer(mine({ agent: running }), async (root, _drawer, _live, active) => {
    assert.deepEqual(nextButtons(root).map((button) => button.textContent), ['Stop', 'Stop and open'])
    press(root.querySelector('[data-focus-key="next:stop"]')!)
    await settle()
    assert.ok(root.querySelector('.drawer-running [data-focus-key="confirm-cancel"]') !== null, 'the confirmation is the Running card\'s')
    press(root.querySelector('[data-focus-key="confirm-cancel"]')!)
    assert.equal(active()?.dataset.focusKey, 'next:stop')
  })
})

test('a patch that leaves the chosen actions as they were replaces no Next Action button, and a change of state does', async () => {
  await withDrawer(approved(), async (root, drawer, live, active) => {
    const button = root.querySelector('[data-focus-key="next:action:merge"]')!
    button.focus()
    live.row = approved({ title: 'fix(retry): retitled', lastActivity: { at: '2026-10-28T14:59:00Z' } })
    drawer.update()
    await settle()
    assert.equal(root.querySelector('[data-focus-key="next:action:merge"]'), button, 'the same element')
    assert.equal(active(), button, 'focus stays on it')
    live.row = approved({ issues: [chip('behind')] })
    drawer.update()
    await settle()
    assert.deepEqual(nextButtons(root).map((element) => element.textContent), ['Update branch'])
  })
})

// the wiring in the source: each Next Action button calls the handler its original calls, and the section is drawn before every other part of the body
test('the drawer draws the Next Action part first and sends each button to its original\'s handler', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'public', 'drawer.ts'), 'utf8')
  assert.match(source, /const next = nextPart\(model, number\)\n {4}if \(next !== null\) items\.push\(next\)\n {4}if \(model\.gone !== null\) items\.push\(goneNote\(model\.gone\)\)/)
  assert.match(source, /sig: JSON\.stringify\(model\.next\)/)
  for (const call of ['askStart(action.start, undefined, key)', 'void askAction(action.action, key)', 'askStop(action.andOpen, key)', 'askReread(key)', 'else askPost(key)', 'return options.reports.open(action.name, key, action.storedId)', 'if (busy) return\n      if (action.kind === \'start\')']) {
    assert.ok(source.includes(call), call)
  }
})
