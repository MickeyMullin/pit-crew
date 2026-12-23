// test/ui-drawer.test.ts
// the Agent drawer's words and shapes (public/drawerview.ts): every state of the cards, the start
// buttons and their confirmation, the step bar, the lists, what is refetched and when, where focus
// goes and what Escape closes
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { OpenRow } from '../src/derive.ts'
import type { NotPostedReason } from '../src/launcher.ts'
import type { ReportEntry } from '../src/reportlist.ts'
import { entryRow } from '../public/reportentries.ts'
import { entryOf } from './fixtures/entries.ts'
import { clearMarkRequest, postRequest, refusalText, rereadRequest, startRequest } from '../public/agent.ts'
import type { AgentCell, RunView, StartOption, StepSlot } from '../public/agent.ts'
import {
  autoRunRows, cardKind, clearMarkAskModel, clearMarkOffer, commentsCheckOn, specialInstructionsSent, standingInstructionsSent, commitModel, readyPointer, cellFromRun, confirmHolds, closeOnOutsidePress, drawerOpenerSelector, outsidePressCloses, rereadBound, rereadOffer, defaultRunner, drawerModel, escapeApplies, escapeTarget, focusKeySelector, latestCell, formatCost, headerModel, loadErrorText, newestNote, mayMoveFocus, noteText, optionOf, quoteAttr, refetchKeys, reportListKey,
  queuedStopModel, reportName, resumeReadyText, returnSelector, runRows, runText, startConfirmModel, startsModel, stepModels, stepsName, stopModel, summaryOf,
} from '../public/drawerview.ts'
import type { DrawerInput, Loadable } from '../public/drawerview.ts'

const now = Date.parse('2026-10-28T15:00:00Z')
const ago = (ms: number): string => new Date(now - ms).toISOString()
const s = 1000
const m = 60 * s
const h = 60 * m

const options = (patch: Partial<Record<string, Partial<StartOption>>> = {}): StartOption[] => [
  {
    kind: 'tandem', label: 'Tandem re-review', button: 'Re-review in tandem', command: 'review-pr', args: ['101', '--tandem'], runners: ['claude'],
    posts: { kind: 'review', text: 'Posts its report to the PR as @viewer: an approval, a request for changes, or a comment, per the findings.' },
    repo: 'octo-example/orbit',
    viewer: 'viewer',
    unavailable: null, ...patch.tandem,
  },
  {
    kind: 'default', label: 'Re-review', button: 'Re-review PR', command: 'review-pr', args: ['101'], runners: ['claude', 'codex'],
    posts: { kind: 'review', text: 'Posts its report to the PR as @viewer: an approval, a request for changes, or a comment, per the findings.' },
    repo: 'octo-example/orbit',
    viewer: 'viewer',
    unavailable: null, ...patch.default,
  },
  {
    kind: 'stack', label: 'Review stack', button: 'Review stack', command: 'review-stack', args: ['101'], runners: ['claude', 'codex'],
    posts: { kind: 'offer', text: 'Posts nothing; writes the report only. It stops to offer posting it on the top PR, and you answer in the session.' },
    repo: 'octo-example/orbit',
    viewer: 'viewer',
    unavailable: null, ...patch.stack,
  },
]

const slots = (states: Partial<Record<StepSlot['step'], [StepSlot['state'], string | null, string | null]>> = {}): StepSlot[] =>
  (['resolveBase', 'review', 'consolidate', 'writeReport', 'post'] as const).map((step) => {
    const [state, at, note] = states[step] ?? ['pending', null, null]
    return { step, state, at, note }
  })

const idle = (patch: Partial<AgentCell> = {}): AgentCell => ({
  jumped: false, clearMark: null, markCleared: null,
  state: 'idle',
  label: 'Re-review',
  action: { kind: 'reReview', label: 'Re-review', command: 'review-pr', args: ['101'], runner: 'claude' },
  starts: options(),
  models: { claude: 'Sonnet', codex: 'Codex default' },
  lastReviewAt: null,
  runId: null, runner: null, command: null, args: null, status: null, startedAt: null, lastStepAt: null, step: null,
  steps: slots(), tandem: false, commit: null,
  extraInstructions: null, recorded: null, sessionStart: null, origin: null, queuedAt: null, posted: null,
  finishedAt: null, text: null, result: null, question: null, note: null, firstNote: null, resolvedByHand: false, resume: null, costUsd: null, postOffer: null, storedOffer: null, stackRun: null,
  ...patch,
})

const running = (patch: Partial<AgentCell> = {}): AgentCell => idle({
  state: 'running', runId: 7, runner: 'claude', command: 'review-pr', args: ['101'], status: 'running', label: 'Re-review',
  startedAt: ago(3 * m + 5 * s), lastStepAt: ago(20 * s), step: { name: 'review', state: 'started' },
  steps: slots({ resolveBase: ['done', ago(3 * m), null], review: ['started', ago(20 * s), 'reviewing the diff'] }),
  starts: options({ default: { unavailable: 'a run for #101 is already in flight' }, tandem: { unavailable: 'a run for #101 is already in flight' }, stack: { unavailable: 'a run for #101 is already in flight' } }),
  ...patch,
})

const finished = (patch: Partial<AgentCell> = {}): AgentCell => running({
  state: 'done', status: 'done', finishedAt: ago(17 * h), text: 'Changes requested', costUsd: 0.42, resume: 'cd ~/dev/orbit && claude --resume 6f1c',
  step: { name: 'post', state: 'done' },
  result: {
    kind: 'review', verdict: 'changesRequested', recommendation: null, findings: 3, ci: 'green',
    posted: { form: 'requestChanges', url: 'https://example.test/owner/name/pull/101#pullrequestreview-1' }, notPostedReason: null, report: '~/agents/output/PR-101.md',
  },
  ...patch,
})

const row = (agent: AgentCell | null): OpenRow => ({
  number: 101,
  url: 'https://example.test/owner/name/pull/101',
  title: 'fix(retry): back off between attempts',
  author: { login: 'alex-mendez', alias: 'Alex' },
  headRef: 'fix/retry', baseRef: 'main', headOid: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7',
  agent,
} as unknown as OpenRow)

const input = (agent: AgentCell | null, patch: Partial<DrawerInput> = {}): DrawerInput => ({
  row: row(agent), open: true, runs: { state: 'loading' }, reports: { state: 'loading' }, confirm: null, ...patch,
})

test('the header carries the PR as the row does: number, link, author, title, head to base and head SHA', () => {
  assert.deepEqual(headerModel(row(idle())), {
    number: 101,
    url: 'https://example.test/owner/name/pull/101',
    heading: 'Agent for #101',
    author: 'Alex · @alex-mendez',
    title: 'fix(retry): back off between attempts',
    refs: 'fix/retry → main · head 755b78b',
  })
})

test('an idle PR offers every start in the order the server gives, the tandem review first and the plain review next, and shows no card', () => {
  const model = drawerModel(input(idle()))
  assert.deepEqual(model.starts.buttons.map((button) => [button.kind, button.text, button.disabled]), [
    ['tandem', 'Re-review in tandem', false], ['default', 'Re-review PR', false], ['stack', 'Review stack', false],
  ])
  assert.equal(model.starts.shared, null)
  assert.equal(model.card, 'none')
  assert.deepEqual([model.running, model.waiting, model.result, model.gone, model.confirm], [null, null, null, null, null])
})

test('a start that cannot run is disabled and says why, once when every start has the same reason', () => {
  const same = startsModel(running(), true, 101)
  assert.ok(same.buttons.every((button) => button.disabled && button.reason === null))
  assert.equal(same.shared, 'A run for #101 is already in flight.')
  const noClone = 'set cloneDir in the config to your local clone of owner/name before starting a run'
  const mixed = startsModel(idle({ starts: options({ tandem: { unavailable: noClone } }) }), true, 101)
  assert.deepEqual(mixed.buttons.map((button) => [button.disabled, button.reason]), [
    [true, 'Set cloneDir in the config to your local clone of owner/name before starting a run.'], [false, null], [false, null],
  ])
  assert.equal(mixed.shared, null)
})

test('the start confirmation names the PR title, the command, the runner choice and what it does on GitHub', () => {
  const ask = startConfirmModel(row(idle()), idle(), 'default', 'claude')
  assert.ok(ask !== null)
  assert.equal(ask.heading, 'Re-review #101?')
  assert.equal(ask.title, 'fix(retry): back off between attempts')
  assert.equal(ask.command, '/review-pr 101')
  assert.deepEqual(ask.runners, [{ name: 'claude', label: 'Claude Code' }, { name: 'codex', label: 'Codex' }])
  assert.equal(ask.effect, 'Posts its report to the PR as @viewer: an approval, a request for changes, or a comment, per the findings.')
  assert.equal(ask.confirm, 'Start')
  // choosing Codex rewrites the command with a dollar sign
  assert.equal(startConfirmModel(row(idle()), idle(), 'default', 'codex')?.command, '$review-pr 101')
  assert.equal(startConfirmModel(row(idle()), idle(), 'stack', 'claude')?.command, '/review-stack 101')
  // no choice is shown for a start that works with one runner only
  const tandem = startConfirmModel(row(idle()), idle(), 'tandem', 'codex')
  assert.equal(tandem?.runner, 'claude')
  assert.equal(tandem?.runners.length, 1)
  assert.equal(tandem?.command, '/review-pr 101 --tandem')
  // a start the PR does not offer has no confirmation
  assert.equal(startConfirmModel(row(idle()), idle({ starts: options().slice(0, 1) }), 'stack', 'claude'), null)
})

test('the runner a start opens with: the configured one, Claude for tandem, never one it does not work with', () => {
  const [tandem, def, stack] = options() as [StartOption, StartOption, StartOption]
  assert.equal(defaultRunner(def, 'codex'), 'codex')
  assert.equal(defaultRunner(tandem, 'codex'), 'claude')
  assert.equal(defaultRunner(stack, 'claude'), 'claude')
  assert.equal(defaultRunner({ kind: 'default', runners: ['claude'] }, 'codex'), 'claude')
})

test('the step bar always has five steps in order, each with a mark and a word that differ by state', () => {
  const steps = stepModels(slots({
    resolveBase: ['done', ago(3 * m), null], review: ['started', ago(s), null], consolidate: ['skipped', ago(2 * s), 'no tandem review'],
  }))
  assert.deepEqual(steps.map((step) => [step.label, step.state, step.glyph, step.text]), [
    ['Resolve base', 'done', '✓', 'done'],
    ['Review', 'started', '◐', 'started'],
    ['Consolidate', 'skipped', '–', 'skipped'],
    ['Write report', 'pending', '○', 'pending'],
    ['Post', 'pending', '○', 'pending'],
  ])
  assert.equal(new Set(steps.map((step) => step.glyph)).size, 4, 'each state has its own mark')
  assert.equal(stepsName(steps), 'Progress. Resolve base: done. Review: started. Consolidate: skipped. Write report: pending. Post: pending')
  // a cell with no steps still draws five pending ones
  assert.deepEqual(stepModels([]).map((step) => step.state), ['pending', 'pending', 'pending', 'pending', 'pending'])
})

test('the newest step\'s note is shown, and an older note is not', () => {
  assert.deepEqual(newestNote(slots({ review: ['started', ago(s), 'reviewing the diff'] })), { label: 'Review', note: 'reviewing the diff' })
  assert.equal(newestNote(slots({ consolidate: ['skipped', ago(5 * m), 'no tandem review'], review: ['started', ago(s), null] })), null)
  assert.equal(newestNote(slots()), null)
})

test('a running PR shows the card with its label, tandem tag, line with the head SHA, steps and note', () => {
  const model = drawerModel(input(running()))
  assert.equal(model.card, 'running')
  assert.equal(model.running?.label, 'Re-review')
  assert.equal(model.running?.tandem, false)
  assert.equal(model.running?.sha, '755b78b')
  assert.equal(model.running?.runnerLabel, 'Claude Code')
  assert.deepEqual(model.running?.note, { label: 'Review', note: 'reviewing the diff' })
  assert.equal(model.running?.steps.length, 5)
  assert.equal(model.stop?.confirm, 'Stop run')
  const tandem = drawerModel(input(running({ tandem: true, args: ['101', '--tandem'] })))
  assert.equal(tandem.running?.tandem, true)
  // every start is disabled while it runs, with one reason
  assert.equal(model.starts.shared, 'A run for #101 is already in flight.')
})

test('the stop confirmation names the run, its runner and what stopping leaves behind; Stop and open says what follows', () => {
  const plain = stopModel(101, { label: 'Re-review', runner: 'codex' }, false)
  assert.equal(plain.heading, 'Stop the run on #101?')
  assert.equal(plain.detail, 'Re-review in Codex')
  assert.match(plain.effect, /already posted stays on GitHub/)
  assert.match(plain.effect, /~\/agents\/worktrees may remain/)
  assert.equal(plain.confirm, 'Stop run')
  assert.equal(plain.after, null)
  const open = stopModel(101, { label: 'Re-review', runner: 'claude' }, true)
  assert.equal(open.confirm, 'Stop and open')
  assert.match(open.after ?? '', /resume/)
  // the card's model carries the confirm the drawer asked for
  assert.equal(drawerModel(input(running(), { confirm: { type: 'stop', andOpen: true, runId: 7 } })).stop?.confirm, 'Stop and open')
})

test('a run waiting for an answer shows the question and the resume command to copy', () => {
  const waiting = finished({ status: 'needsInput', text: 'Needs your answer', question: 'The tandem draft fails its checks; consolidate anyway?', result: null })
  const model = drawerModel(input(waiting))
  assert.equal(model.card, 'waiting')
  assert.deepEqual(model.waiting, {
    question: 'The tandem draft fails its checks; consolidate anyway?',
    resume: 'cd ~/dev/orbit && claude --resume 6f1c',
    copyName: 'Copy resume command for #101',
    extra: [],
    models: { term: 'Models', text: 'not recorded', flags: [] },
    record: null,
    jumped: null,
    session: null,
  })
  assert.equal(model.result, null)
  assert.match(drawerModel(input(finished({ status: 'needsInput', question: null }))).waiting?.question ?? '', /did not record/)
})

test('a finished run shows the server\'s text, when it finished, the cost, what it found and the resume command', () => {
  const model = drawerModel(input(finished()))
  assert.equal(model.card, 'result')
  assert.equal(model.result?.text, 'Changes requested')
  assert.equal(model.result?.tone, 'red')
  assert.equal(model.result?.finishedAt, ago(17 * h))
  assert.equal(model.result?.cost, '$0.42')
  assert.equal(model.result?.resume, 'cd ~/dev/orbit && claude --resume 6f1c')
  assert.equal(model.result?.stale, null)
  assert.deepEqual(model.result?.facts, [
    { label: 'Findings', value: '3 findings', href: null },
    { label: 'CI', value: 'green', href: null },
    { label: 'Posted', value: 'a request for changes', href: 'https://example.test/owner/name/pull/101#pullrequestreview-1' },
    { label: 'Report', value: '~/agents/output/PR-101.md', href: null },
  ])
  const clean = drawerModel(input(finished({
    text: 'Clean', result: { kind: 'review', verdict: 'clean', recommendation: null, findings: 1, ci: 'none', posted: null, notPostedReason: 'noPost', report: null }, costUsd: null,
  })))
  assert.equal(clean.result?.tone, 'green')
  assert.equal(clean.result?.cost, null)
  assert.deepEqual(clean.result?.facts.map((fact) => fact.value), ['1 finding', 'none', 'nothing: the run was told not to post'])
})

test('a review that posted nothing because CI had not finished or the head moved says so: the Posted fact, the Auto-review list, and every run row, with the reason in words', () => {
  const posted = (reason: NotPostedReason): unknown => drawerModel(input(finished({
    text: 'Clean · not posted', result: { kind: 'review', verdict: 'clean', recommendation: null, findings: 0, ci: 'pending', posted: null, notPostedReason: reason, report: '~/agents/output/PR-101.md' },
  }))).result?.facts.find((entry) => entry.label === 'Posted')
  assert.deepEqual(posted('ciPending'), { label: 'Posted', value: 'nothing: CI had not finished', href: null })
  assert.deepEqual(posted('headMoved'), { label: 'Posted', value: 'nothing: the head moved since the review', href: null })
  // the reasons before them keep their words
  assert.deepEqual(posted('noPost'), { label: 'Posted', value: 'nothing: the run was told not to post', href: null })
  const run = (id: number, origin: 'auto' | 'manual', reason: string | null, verdict = 'clean'): RunView => ({
    id, repo: 'owner/name', number: 101, command: 'review-pr', args: ['101'], label: 'Review', runner: 'claude', cwd: '~/dev/orbit', dir: `~/state/runs/${id}`,
    sessionId: null, pid: 4000 + id, pidStartedAt: 'x', startedAt: '2026-10-28T13:00:00Z', lastStepAt: null, step: null, stepState: null, steps: slots(),
    finishedAt: '2026-10-28T13:04:00Z', status: 'done', note: null, costUsd: null, resume: null, tandem: false, extraInstructions: null,
    origin, tick: origin === 'auto' ? 3 : null, headOid: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', reason: origin === 'auto' ? 'pushed' : null, queuedAt: origin === 'auto' ? '2026-10-28T12:50:00Z' : null, posting: true, worktree: null,
    result: {
      schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: null, reviewed: { kind: 'commit', sha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7' }, verdict, recommendation: null,
      findings: [], ci: 'pending', fixAttempts: 0, posted: null, notPostedReason: reason, report: '~/agents/output/PR-101.md', question: null, error: null,
    },
  } as unknown as RunView)
  const autoRuns = [run(9, 'auto', 'ciPending'), run(8, 'auto', 'headMoved', 'changesRequested'), run(7, 'auto', 'noPost'), run(6, 'auto', null)]
  assert.deepEqual(autoRunRows(autoRuns).map((entry) => [entry.id, entry.text, entry.tone, entry.posted]), [
    [9, 'Clean · not posted', 'green', 'Not posted: CI had not finished'],
    [8, 'Changes requested · not posted', 'red', 'Not posted: the head moved'],
    [7, 'Clean', 'green', 'Not posted: set to not post'],
    [6, 'Clean', 'green', 'No'],
  ])
  // a run the owner started reads the same in Previous runs, where there is no Posted column
  assert.deepEqual(runRows([run(5, 'manual', 'ciPending'), run(4, 'manual', 'headMoved'), run(3, 'manual', null), run(2, 'manual', 'noPost')], null).map((entry) => [entry.id, entry.text]), [
    [5, 'Clean · not posted'], [4, 'Clean · not posted'], [3, 'Clean'], [2, 'Clean'],
  ])
  assert.deepEqual(runText(run(1, 'manual', 'headMoved', 'changesRequested')), { text: 'Changes requested · not posted', tone: 'red' })
})

test('a post that failed may have landed, so the fact does not say nothing was posted', () => {
  const fact = drawerModel(input(finished({
    result: { kind: 'review', verdict: 'clean', recommendation: null, findings: 0, ci: 'green', posted: null, notPostedReason: 'ghFailed', report: null },
  }))).result?.facts.find((entry) => entry.label === 'Posted')
  assert.deepEqual(fact, { label: 'Posted', value: 'unknown: the post failed and may have landed', href: null })
})

test('a posted review links only when its URL is http or https; anything else is shown as plain text', () => {
  const posted = (url: string) => drawerModel(input(finished({
    result: { kind: 'review', verdict: 'changesRequested', recommendation: null, findings: 1, ci: 'green', posted: { form: 'comment', url }, notPostedReason: null, report: null },
  }))).result?.facts.find((fact) => fact.label === 'Posted')
  assert.equal(posted('https://example.test/owner/name/pull/101#pullrequestreview-1')?.href, 'https://example.test/owner/name/pull/101#pullrequestreview-1')
  for (const url of ['javascript:alert(1)', 'java\tscript:alert(1)', 'java&#115;cript:alert(1)', 'data:text/html,x', '/pull/101', ' https://example.test']) {
    const fact = posted(url)
    assert.equal(fact?.href, null, url)
    assert.equal(fact?.value, 'a comment')
  }
})

test('a failed run shows why in words, with the detail kept, and a stopped run shows Stopped', () => {
  const failed = drawerModel(input(finished({ status: 'failed', text: 'Failed · no result', note: 'noResult: exited with code 1', result: null, costUsd: null })))
  assert.equal(failed.result?.tone, 'red')
  assert.equal(failed.result?.note, 'The run ended without a valid result file: exited with code 1')
  assert.equal(noteText('noReport'), 'The run said it was done, but its report file is missing.')
  // the command's own error is shown as it came
  assert.equal(noteText('gh could not read the PR'), 'gh could not read the PR')
  // an advisory, a finding set aside or prose flagged, reads as one that changed nothing
  assert.equal(noteText('noResult: no result.json · advisory: Set aside: one finding'), 'The run ended without a valid result file: no result.json · For your attention, and it changed no outcome: Set aside: one finding')
  assert.equal(noteText('advisory: Set aside: Reviewer 2\'s P1 "Data loss", dismissed as out of date: the sync was rewritten'), 'For your attention, and it changed no outcome: Set aside: Reviewer 2\'s P1 "Data loss", dismissed as out of date: the sync was rewritten')
  assert.equal(noteText(null), null)
  assert.equal(noteText('  '), null)
  const stopped = drawerModel(input(finished({ status: 'stopped', text: 'Stopped', note: null, result: null })))
  assert.equal(stopped.result?.text, 'Stopped')
  assert.equal(stopped.result?.tone, 'gray')
  assert.equal(stopped.result?.note, null)
  assert.equal(stopped.result?.resume, 'cd ~/dev/orbit && claude --resume 6f1c')
})

test('an idle cell after a run still shows that run, and says the head has moved', () => {
  const model = drawerModel(input(finished({ state: 'idle' })))
  assert.equal(model.card, 'result')
  assert.match(model.result?.stale ?? '', /head has moved/)
  assert.equal(cardKind(idle()), 'none')
})

test('a PR that left the open tables keeps its last content, says so, and cannot be started', () => {
  const model = drawerModel(input(finished(), { open: false }))
  assert.equal(model.gone, '#101 is no longer open')
  assert.equal(model.header.title, 'fix(retry): back off between attempts')
  assert.equal(model.card, 'result')
  assert.ok(model.starts.buttons.every((button) => button.disabled))
  assert.equal(model.starts.shared, 'Starting is off: #101 is no longer open.')
})

test('a start confirmation is in the model only while asked for and while the PR still offers it', () => {
  assert.equal(drawerModel(input(idle())).confirm, null)
  const asked = drawerModel(input(idle(), { confirm: { type: 'start', kind: 'tandem', runner: 'claude' } }))
  assert.equal(asked.confirm?.kind, 'tandem')
  assert.equal(asked.confirm?.command, '/review-pr 101 --tandem')
  assert.equal(drawerModel(input(null)).starts.buttons.length, 0)
})

test('the Auto-review list holds every auto run of the PR, with its reason, head, outcome, whether it posted, and its times; Previous runs keep to the owner\'s own', () => {
  const run = (id: number, patch: Partial<RunView> = {}): RunView => ({
    id, repo: 'owner/name', number: 101, command: 'review-pr', args: ['101'], label: 'Review', runner: 'claude', cwd: '~/dev/orbit', dir: `~/state/runs/${id}`,
    sessionId: null, pid: 4000 + id, pidStartedAt: 'x', startedAt: '2026-10-28T13:00:00Z', lastStepAt: null, step: null, stepState: null, steps: slots(),
    finishedAt: '2026-10-28T13:04:00Z', status: 'done', result: null, note: null, costUsd: null, resume: null, tandem: false, extraInstructions: null,
    origin: 'auto', tick: 3, headOid: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', reason: 'pushed', queuedAt: '2026-10-28T12:50:00Z', posting: false, worktree: null, ...patch,
  } as RunView)
  const review = (patch: Record<string, unknown>) => ({
    schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: null, reviewed: { kind: 'commit', sha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7' }, verdict: 'changesRequested', recommendation: null,
    findings: [], ci: 'green', fixAttempts: 0, posted: null, notPostedReason: 'noPost', report: '~/agents/output/PR-101.md', question: null, error: null, ...patch,
  }) as unknown as RunView['result']
  const runs = [
    run(9, { status: 'queued', reason: 'requested', startedAt: '2026-10-28T14:50:00Z', queuedAt: '2026-10-28T14:50:00Z', finishedAt: null, pid: null }),
    run(8, { status: 'running', reason: 'new', startedAt: '2026-10-28T14:40:00Z', finishedAt: null }),
    run(7, { result: review({}), posting: false }),
    run(6, { result: review({ verdict: 'clean', posted: { form: 'approve', url: 'https://example.test/r/1' }, notPostedReason: null }), posting: true, reason: 'new' }),
    run(5, { result: review({ notPostedReason: 'postBlocked' }), posting: true }),
    run(4, { status: 'failed', note: 'noResult: exited with code 1', result: null }),
    run(3, { status: 'skipped', note: 'closed', pid: null, startedAt: '2026-10-28T12:50:00Z', finishedAt: '2026-10-28T12:55:00Z', reason: 'selfReview', headOid: null }),
    run(2, { origin: 'manual', tick: null, reason: null, queuedAt: null, headOid: null }),
  ]
  const model = drawerModel(input(idle(), { runs: { state: 'ready', items: runs } }))
  assert.deepEqual(model.autoRuns.map((entry) => [entry.id, entry.reason, entry.sha, entry.text, entry.tone, entry.posted]), [
    [9, 'Review requested', '755b78b', 'Queued', 'blue', 'Not yet'],
    [8, 'New PR', '755b78b', 'Running', 'blue', 'Not yet'],
    [7, 'Pushed since the last review', '755b78b', 'Changes requested', 'red', 'Not posted: set to not post'],
    [6, 'New PR', '755b78b', 'Approved', 'green', 'Posted as an approval'],
    [5, 'Pushed since the last review', '755b78b', 'Changes requested · post not made', 'amber', 'Not posted: a permission check refused the post'],
    [4, 'Pushed since the last review', '755b78b', 'Failed · no result', 'red', 'No'],
    [3, 'Self-review', null, 'Skipped', 'gray', 'No'],
  ])
  // queued, started, and finished: a queued run has no start, a run that never spawned has none either, and a finished one has all three
  assert.deepEqual(model.autoRuns.map((entry) => [entry.id, entry.queuedAt, entry.startedAt, entry.finishedAt]), [
    [9, '2026-10-28T14:50:00Z', null, null],
    [8, '2026-10-28T12:50:00Z', '2026-10-28T14:40:00Z', null],
    [7, '2026-10-28T12:50:00Z', '2026-10-28T13:00:00Z', '2026-10-28T13:04:00Z'],
    [6, '2026-10-28T12:50:00Z', '2026-10-28T13:00:00Z', '2026-10-28T13:04:00Z'],
    [5, '2026-10-28T12:50:00Z', '2026-10-28T13:00:00Z', '2026-10-28T13:04:00Z'],
    [4, '2026-10-28T12:50:00Z', '2026-10-28T13:00:00Z', '2026-10-28T13:04:00Z'],
    [3, '2026-10-28T12:50:00Z', null, '2026-10-28T12:55:00Z'],
  ])
  assert.equal(model.autoRuns.find((entry) => entry.id === 3)?.note, 'closed')
  // Previous runs hold the manual run only; the card\'s own run is never listed twice
  assert.deepEqual(model.runs.rows.map((entry) => entry.id), [2])
  // no auto runs, no list; a list still loading or failed has no rows either
  assert.deepEqual(drawerModel(input(idle(), { runs: { state: 'ready', items: [runs[7]!] } })).autoRuns, [])
  assert.deepEqual(drawerModel(input(idle())).autoRuns, [])
})

test('previous runs list every run but the one the card shows: label, runner, outcome, age and cost', () => {
  const run = (id: number, patch: Partial<RunView> = {}): RunView => ({
    id, repo: 'owner/name', number: 101, command: 'review-pr', args: ['101'], label: 'Review', runner: 'claude', cwd: '~/dev/orbit', dir: `~/state/runs/${id}`,
    sessionId: null, pid: null, pidStartedAt: null, startedAt: ago(id * h), lastStepAt: null, step: null, stepState: null, steps: slots(),
    finishedAt: null, status: 'done', result: null, note: null, costUsd: null, resume: null, tandem: false, extraInstructions: null, ...patch,
  } as RunView)
  const rows = runRows([
    run(7),
    run(6, { status: 'failed', note: 'noResult: exited with code 1', costUsd: 0.2 }),
    run(5, { status: 'stopped', runner: 'codex' }),
    run(4, { status: 'needsInput' }),
  ], 7)
  assert.deepEqual(rows.map((entry) => [entry.id, entry.runner, entry.text, entry.tone, entry.cost]), [
    [6, 'Claude Code', 'Failed · no result', 'red', '$0.20'],
    [5, 'Codex', 'Stopped', 'gray', null],
    [4, 'Claude Code', 'Needs your answer', 'amber', null],
  ])
  assert.deepEqual(runText({ status: 'running', result: null, note: null }), { text: 'Running', tone: 'blue' })
  assert.deepEqual(runText({ status: 'done', result: null, note: null }), { text: 'Done', tone: 'gray' })
  const reviewed = (verdict: 'clean' | 'changesRequested', posted: 'approve' | 'comment' | null) => ({
    status: 'done' as const, note: null,
    result: { schema: 'pit-crew/review-result@1', verdict, posted: posted === null ? null : { form: posted, url: 'https://example.test/x' }, notPostedReason: null } as unknown as RunView['result'],
  })
  assert.equal(runText(reviewed('changesRequested', null)).text, 'Changes requested')
  assert.equal(runText(reviewed('clean', 'approve')).text, 'Approved')
  assert.equal(runText(reviewed('clean', 'comment')).text, 'Clean · CI failed')
  assert.equal(runText(reviewed('clean', null)).text, 'Clean')
  assert.equal(formatCost(0.5), '$0.50')
})

test('each report is a row with its short SHA, its verdict, and an Open for the stored report or the file, and a file named for it', () => {
  const rows = [
    entryOf({ reviewedCommit: '755b78b2c4e1', isCurrentHead: true, verdict: 'changesRequested', tandem: true }),
    entryOf({ key: 'disk:PR-101.md', source: 'disk', id: null, runId: null, reviewedCommit: 'abc1234', isCurrentHead: false, verdict: 'clean' }),
    entryOf({ verdict: null }),
  ].map(entryRow)
  assert.deepEqual([rows[0]?.commit, rows[0]?.verdict, rows[0]?.opens, rows[0]?.file], ['at 755b78b, the current head', { text: 'Changes requested', tone: 'red' }, { name: 'PR-101.md', storedId: 12 }, null])
  assert.deepEqual([rows[1]?.commit, rows[1]?.verdict, rows[1]?.opens, rows[1]?.file], ['at abc1234, not the current head', { text: 'Clean', tone: 'green' }, { name: 'PR-101.md', storedId: null }, 'PR-101.md'])
  assert.deepEqual([rows[2]?.commit, rows[2]?.verdict], ['no commit recorded', null])
})

test('the reports list is read again when the head moves, the row is read again, its run posts, or another self-review is the latest, and not when a step moves', () => {
  const at = (cell: AgentCell | null, patch: Partial<OpenRow> = {}): string => reportListKey({ ...row(cell), ...patch } as OpenRow)
  const base = at(finished({ posted: false }))
  assert.equal(at(finished({ posted: false, lastStepAt: ago(s) })), base)
  assert.notEqual(at(finished({ posted: true })), base)
  assert.notEqual(at(finished({ posted: false }), { headSha: 'f'.repeat(40) }), base)
  assert.notEqual(at(finished({ posted: false }), { freshness: { state: 'fresh', fetchedAt: ago(s) } } as unknown as Partial<OpenRow>), base)
  assert.notEqual(at(finished({ posted: false }), { selfReview: { id: 99 } } as unknown as Partial<OpenRow>), base)
})

test('the lists say when they are loading, empty or failed, and the model carries each state', () => {
  const model = (runs: Loadable<RunView>, reports: Loadable<ReportEntry>) => drawerModel(input(idle(), { runs, reports }))
  const loading = model({ state: 'loading' }, { state: 'loading' })
  assert.deepEqual([loading.runs.state, loading.reports.state], ['loading', 'loading'])
  const failed = model({ state: 'error', message: 'Could not load runs: Pit View did not answer.' }, { state: 'ready', items: [] })
  assert.equal(failed.runs.message, 'Could not load runs: Pit View did not answer.')
  assert.deepEqual([failed.reports.state, failed.reports.rows.length], ['ready', 0])
  assert.equal(loadErrorText('runs', 0, null), 'Could not load runs: Pit View did not answer.')
  assert.equal(loadErrorText('reports', 400, 'bad report name'), 'Could not load reports. Bad report name.')
  assert.equal(loadErrorText('runs', 500, null), 'Could not load runs: Pit View answered 500.')
})

test('runs refetch when the row\'s run, status, step or state changes, never for a timer or a step\'s time; reports when a run starts or ends', () => {
  const base = refetchKeys(running())
  assert.deepEqual(refetchKeys(running({ lastStepAt: ago(s), startedAt: ago(h) })), base)
  assert.notDeepEqual(refetchKeys(running({ step: { name: 'consolidate', state: 'started' } })).runs, base.runs)
  assert.notDeepEqual(refetchKeys(running({ step: { name: 'review', state: 'done' } })).runs, base.runs)
  assert.notDeepEqual(refetchKeys(running({ runId: 8 })).runs, base.runs)
  const settled = refetchKeys(finished())
  assert.notEqual(settled.runs, base.runs)
  // a step moving does not touch the reports; the run ending does
  assert.equal(refetchKeys(running({ step: { name: 'post', state: 'started' } })).reports, base.reports)
  assert.notEqual(settled.reports, base.reports)
  assert.deepEqual(refetchKeys(null), { runs: 'none', reports: 'none' })
})

test('focus goes back to the control that opened the drawer, else the PR link, else nowhere', () => {
  const present = (...selectors: string[]) => (selector: string): boolean => selectors.includes(selector)
  const opener = { key: 'agent-open:101', number: 101 }
  assert.equal(returnSelector(opener, 101, present('[data-focus-key="agent-open:101"]', 'tr[data-pr="101"] [data-focus="pr"]')), '[data-focus-key="agent-open:101"]')
  // the opener is gone (the column was turned off, the cell rebuilt away): the PR link
  assert.equal(returnSelector(opener, 101, present('tr[data-pr="101"] [data-focus="pr"]')), 'tr[data-pr="101"] [data-focus="pr"]')
  assert.equal(returnSelector({ key: 'banner-open:101', number: 101 }, 101, present('[data-focus-key="banner-open:101"]')), '[data-focus-key="banner-open:101"]')
  assert.equal(returnSelector(opener, 101, present()), null)
  assert.equal(returnSelector(null, 101, present('tr[data-pr="101"] [data-focus="pr"]')), 'tr[data-pr="101"] [data-focus="pr"]')
})

test('Escape closes the report panel first, then a confirmation, then the drawer, and never a confirmation mid-request', () => {
  assert.equal(escapeTarget({ report: true, confirm: true, busy: false, drawer: true }), 'report')
  assert.equal(escapeTarget({ report: false, confirm: true, busy: false, drawer: true }), 'confirm')
  assert.equal(escapeTarget({ report: false, confirm: false, busy: false, drawer: true }), 'drawer')
  assert.equal(escapeTarget({ report: false, confirm: true, busy: true, drawer: true }), null)
  assert.equal(escapeTarget({ report: false, confirm: false, busy: false, drawer: false }), null)
})

test('a press outside the drawer closes it, unless it is in a panel, on a drawer opener, or mid-request', () => {
  assert.equal(outsidePressCloses({ inPanel: false, opener: false, busy: false }), true)
  // the page behind, its header and its tables: outside
  assert.equal(outsidePressCloses({ inPanel: false, opener: false, busy: true }), false)
  // inside the drawer, a confirmation included, or inside its report panel
  assert.equal(outsidePressCloses({ inPanel: true, opener: false, busy: false }), false)
  assert.equal(outsidePressCloses({ inPanel: true, opener: false, busy: true }), false)
  // another row's Agent cell: the click switches the drawer to that row
  assert.equal(outsidePressCloses({ inPanel: false, opener: true, busy: false }), false)
  assert.equal(outsidePressCloses({ inPanel: false, opener: true, busy: true }), false)
})

test('the page closes the drawer on a press outside it and leaves the controls that open a drawer to their own click', async () => {
  const read = (name: string): Promise<string> => readFile(join(import.meta.dirname, '..', 'public', name), 'utf8')
  const [app, drawer, tables, notices] = [await read('app.ts'), await read('drawer.ts'), await read('tables.ts'), await read('notices.ts')]
  // the press is caught on the page, and the drawer owns the guard for a request on its way
  assert.match(app, /addEventListener\('pointerdown', \(event\) => \{/)
  assert.match(app, /closeOnOutsidePress\(\[drawer, sweepDrawer\], target\)/)
  assert.match(drawer, /if \(number === null \|\| !outsidePressCloses\(\{ \.\.\.where, busy \}\)\) return false\s+close\(\)/)
  // every control that opens a drawer is named, so none of them closes it first
  for (const attribute of ['data-agent="open"', 'data-open-agent', 'data-fix-session', 'data-sweep', 'data-notice-open']) {
    assert.ok(drawerOpenerSelector.includes(attribute), attribute)
    assert.ok(app.includes(attribute) || tables.includes(attribute) || notices.includes(attribute), attribute)
  }
})

test('Stop and open says when the resume command is ready, or that there is no session', () => {
  assert.equal(resumeReadyText(101, true), '#101: run stopped. The resume command is ready to copy.')
  assert.equal(resumeReadyText(101, false), '#101: run stopped. It has no session to resume.')
})

// a PR that left the open tables

const runView = (patch: Partial<RunView> = {}): RunView => ({
  id: 7, repo: 'owner/name', number: 101, command: 'review-pr', args: ['101'], label: 'Re-review', runner: 'claude', cwd: '~/dev/orbit', dir: '~/state/runs/7',
  sessionId: null, pid: null, pidStartedAt: null, startedAt: ago(5 * m), lastStepAt: ago(s), step: 'review', stepState: 'started', steps: slots(),
  finishedAt: null, status: 'running', result: null, note: null, costUsd: null, resume: 'cd ~/dev/orbit && claude --resume 6f1c', tandem: false, ...patch,
} as RunView)

test('for a PR that left the open tables the card follows the newest run read from the server, not the stale row', () => {
  const stale = running()
  // still running: the card stays, with the run's own steps
  const still = latestCell(stale, { state: 'ready', items: [runView({ steps: slots({ resolveBase: ['done', ago(m), null] }) })] })
  assert.equal(still?.state, 'running')
  assert.equal(still?.steps[0]?.state, 'done')
  // it ended while nobody was watching: the card settles to the run's outcome
  const ended = latestCell(stale, { state: 'ready', items: [runView({
    status: 'done', finishedAt: ago(s), costUsd: 0.5,
    result: { schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: null, reviewed: null, verdict: 'changesRequested', recommendation: null, findings: [{ priority: 'P1', summary: 'x', files: [] }], ci: 'green', fixAttempts: 0, posted: null, notPostedReason: 'noPost', report: null, question: null, error: null },
  })] })
  assert.equal(ended?.state, 'done')
  assert.equal(ended?.text, 'Changes requested')
  assert.equal(ended?.result?.kind === 'review' ? ended.result.findings : null, 1)
  assert.equal(ended?.costUsd, 0.5)
  assert.equal(cardKind(ended as AgentCell), 'result')
  assert.equal(cellFromRun(stale, runView({ status: 'needsInput', result: { schema: 'pit-crew/review-result@1', question: 'Post it?', findings: [], verdict: null, recommendation: null, ci: null, posted: null, notPostedReason: null, report: null } as unknown as RunView['result'] })).question, 'Post it?')
  assert.equal(cellFromRun(stale, runView({ status: 'stopped' })).text, 'Stopped')
  // nothing read yet, a failed read or an older run leaves the row's cell alone
  assert.equal(latestCell(stale, { state: 'loading' }), stale)
  assert.equal(latestCell(stale, { state: 'error', message: 'x' }), stale)
  assert.equal(latestCell(stale, { state: 'ready', items: [runView({ id: 3, status: 'done' })] }), stale)
  assert.equal(latestCell(null, { state: 'ready', items: [runView()] }), null)
})

test('Stop is not offered on a guess: a PR that left the open tables enables it only once its runs are read', () => {
  const model = (open: boolean, runs: Loadable<RunView>) => drawerModel(input(running(), { open, runs }))
  assert.equal(model(true, { state: 'loading' }).stopsEnabled, true)
  assert.equal(model(false, { state: 'loading' }).stopsEnabled, false)
  assert.equal(model(false, { state: 'error', message: 'x' }).stopsEnabled, false)
  assert.equal(model(false, { state: 'ready', items: [runView()] }).stopsEnabled, true)
})

test('a confirmation is dropped as soon as it cannot be built: its run ended, its start vanished, or the PR left', () => {
  const stop = { type: 'stop', andOpen: false, runId: 7 } as const
  assert.equal(confirmHolds(stop, running(), true), true)
  assert.equal(confirmHolds(stop, finished(), true), false, 'the run ended')
  assert.equal(confirmHolds(stop, running({ runId: 8 }), true), false, 'another run now')
  assert.equal(confirmHolds(stop, null, true), false)
  const start = { type: 'start', kind: 'tandem', runner: 'claude' } as const
  assert.equal(confirmHolds(start, idle(), true), true)
  assert.equal(confirmHolds(start, idle(), false), false, 'the PR left the open tables')
  assert.equal(confirmHolds(start, running(), true), false, 'a run started meanwhile makes every start unavailable')
  assert.equal(confirmHolds(start, idle({ starts: options().slice(1, 2) }), true), false, 'the start is no longer offered')
  assert.equal(confirmHolds({ ...start, kind: 'stack' }, idle(), true), true)
})

test('a queued run gets a card of its own: no steps or timer, a note on why it waits, and a removal that asks first; the lists say Queued', () => {
  const queued = running({ state: 'queued', status: 'queued', startedAt: ago(4 * m), lastStepAt: null, step: null, steps: slots(), resume: null, tandem: true, args: ['101', '--tandem'], label: 'Tandem re-review' })
  assert.equal(cardKind(queued), 'queued')
  const model = drawerModel(input(queued))
  assert.equal(model.card, 'queued')
  assert.equal(model.running, null)
  assert.deepEqual(model.queued, {
    extra: [],
    label: 'Tandem re-review',
    tandem: true,
    runnerLabel: 'Claude Code',
    note: 'Waiting for a review slot: it starts by itself when an earlier review or sweep ends, in the order it was queued.',
  })
  assert.deepEqual(model.stop, {
    heading: 'Remove #101 from the queue?',
    detail: 'Tandem re-review in Claude Code',
    effect: 'It has not started, so nothing ran and nothing was posted. It stays in the list of runs as stopped.',
    after: null,
    confirm: 'Remove from queue',
    busy: 'Removing…',
  })
  assert.deepEqual(queuedStopModel(101, { label: 'Re-review', runner: 'codex' }).detail, 'Re-review in Codex')
  // the removal's confirmation holds while the run is queued, and once it has started, since the stop is for the same run
  const stop = { type: 'stop', andOpen: false, runId: 7 } as const
  assert.equal(confirmHolds(stop, queued, true), true)
  assert.equal(confirmHolds(stop, running(), true), true, 'it started meanwhile: the stop is for the same run')
  assert.equal(confirmHolds(stop, finished(), true), false)
  // every start is unavailable meanwhile, for the server's reason
  assert.equal(model.starts.shared, 'A run for #101 is already in flight.')
  assert.deepEqual(runText({ status: 'queued', result: null, note: null }), { text: 'Queued', tone: 'blue' })
  const rebuilt = cellFromRun(running(), runView({ status: 'queued', lastStepAt: null, step: null, stepState: null, resume: null }))
  assert.deepEqual([rebuilt.state, rebuilt.text], ['queued', null])
})

test('focus is moved only from inside the drawer or from nothing, never out of a field in use elsewhere', () => {
  assert.equal(mayMoveFocus({ insideDrawer: true, onBody: false }), true)
  assert.equal(mayMoveFocus({ insideDrawer: false, onBody: true }), true)
  assert.equal(mayMoveFocus({ insideDrawer: false, onBody: false }), false)
})

test('Escape acts inside the panels and anywhere that is not a text field, and leaves a field of the page behind its own Escape', () => {
  const at = (tag: string, patch: Partial<{ editable: boolean, inPanel: boolean }> = {}) => escapeApplies({ tag, editable: false, inPanel: false, ...patch })
  assert.equal(at('BUTTON'), true)
  assert.equal(at('BODY'), true)
  assert.equal(at('A'), true)
  assert.equal(at('INPUT'), false, 'a search box clears itself')
  assert.equal(at('textarea'), false)
  assert.equal(at('SELECT'), false)
  assert.equal(at('DIV', { editable: true }), false)
  assert.equal(at('INPUT', { inPanel: true }), true, 'a runner radio in the confirmation')
})

test('a focus key goes into a quoted attribute selector with its quote and backslash escaped', () => {
  assert.equal(focusKeySelector('agent-open:101'), '[data-focus-key="agent-open:101"]')
  assert.equal(focusKeySelector('report:PR-101-r2.v1.md'), '[data-focus-key="report:PR-101-r2.v1.md"]')
  assert.equal(quoteAttr('a"b\\c'), 'a\\"b\\\\c')
  assert.equal(focusKeySelector('x"] , body [a="'), '[data-focus-key="x\\"] , body [a=\\""]')
  assert.equal(quoteAttr('a\nb'), 'a\\a b')
  // the return selector uses it too, and the PR number is always a number
  assert.equal(returnSelector({ key: 'k"x', number: 1 }, 1, (selector) => selector === '[data-focus-key="k\\"x"]'), '[data-focus-key="k\\"x"]')
  assert.equal(returnSelector(null, Number('101"]'), () => true), 'tr[data-pr="NaN"] [data-focus="pr"]')
})

// the Fix session (P2.6)

const fixOption: StartOption = {
  kind: 'fix', label: 'Fix session', button: 'Fix requested changes', command: 'fix-pr', args: ['101'], runners: ['claude'],
  posts: { kind: 'push', text: 'Pushes new commits to fix/retry on GitHub. It posts no replies or reviews, and stops to ask when a request needs judgment.' },
  repo: 'octo-example/orbit',
  viewer: 'viewer',
  unavailable: null,
}

const own = (patch: Partial<AgentCell> = {}): AgentCell => idle({
  label: 'Self-review',
  action: { kind: 'selfReview', label: 'Self-review', command: 'review-pr', args: ['101', '--no-post'], runner: 'codex' },
  starts: [
    { kind: 'default', label: 'Self-review', button: 'Self-review', command: 'review-pr', args: ['101', '--no-post'], runners: ['claude', 'codex'], posts: { kind: 'nothing', text: 'Posts nothing.' }, repo: 'octo-example/orbit', viewer: 'viewer', unavailable: null },
    fixOption,
  ],
  ...patch,
})

type FixSummary = Extract<NonNullable<AgentCell['result']>, { kind: 'fix' }>

const fixSummary = (patch: Partial<FixSummary> = {}): FixSummary => ({
  kind: 'fix',
  requests: 3,
  triage: { needsJudgment: 0, noChange: 0, disagree: 0, outOfScope: 1, clear: 2 },
  outcomes: { fixed: 2, notFixed: 1, awaitingAnswer: 0 },
  pushed: {
    branch: 'fix/retry', head: '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432', count: 2,
    commits: [{ sha: '1a2b3c4', subject: 'Back off between retries' }, { sha: '9f8e7d6', subject: 'Log the attempt number' }],
  },
  notPushedReason: null,
  checks: [{ name: 'pnpm test', result: 'passed' }],
  worktree: null,
  report: '~/agents/output/FIX-101.md',
  ...patch,
})

const fixed = (patch: Partial<AgentCell> = {}, summary: Partial<FixSummary> = {}): AgentCell => own({
  state: 'done', runId: 9, runner: 'claude', command: 'fix-pr', args: ['101'], status: 'done', label: 'Fix session',
  startedAt: ago(10 * m), lastStepAt: ago(m), step: { name: 'post', state: 'done' }, finishedAt: ago(m),
  text: 'Fixed · pushed 2 commits', result: fixSummary(summary), costUsd: 1.1, resume: 'cd ~/dev/orbit && claude --resume 9a8b',
  ...patch,
})

test('a Fix session\'s confirmation says it addresses the more recent of GitHub\'s requests and the self-review report, and names the report at its short SHA when the PR has one', () => {
  const withFix = (fix: StartOption['fix']): AgentCell => own({ starts: [...own().starts.slice(0, -1), { ...fixOption, ...(fix === undefined ? {} : { fix }) }] })
  const lineOf = (cell: AgentCell): string | null | undefined => startConfirmModel(row(cell), cell, 'fix', 'claude')?.sources
  assert.equal(lineOf(withFix({ remote: true, selfReview: { sha: '1a2b3c4', findings: 2 }, relevancy: null })), 'It addresses the more recent of GitHub\'s requested changes and your self-review report at 1a2b3c4.')
  assert.equal(lineOf(withFix({ remote: false, selfReview: { sha: '1a2b3c4', findings: 2 }, relevancy: null })), 'It addresses the more recent of GitHub\'s requested changes and your self-review report at 1a2b3c4; GitHub shows no request, so it addresses that report.')
  assert.equal(lineOf(withFix({ remote: true, selfReview: null, relevancy: null })), 'It addresses the more recent of GitHub\'s requested changes and your self-review report; this PR has no self-review report for its current head, so it addresses GitHub\'s requests.')
  // an entry from before the field, and a review's confirmation, say nothing about sources
  assert.equal(lineOf(withFix(undefined)), null)
  assert.equal(startConfirmModel(row(own()), own(), 'default', 'claude')?.sources, null)
  // the command is still /fix-pr <n>: no --source, so the command's own default applies
  assert.equal(startConfirmModel(row(withFix({ remote: true, selfReview: null, relevancy: null })), withFix({ remote: true, selfReview: null, relevancy: null }), 'fix', 'claude')?.command, '/fix-pr 101')
})

test('a Fix session\'s confirmation names the push: the branch in its heading, the command, what it does, and a Start of its own', () => {
  const ask = startConfirmModel(row(own()), own(), 'fix', 'codex')
  assert.ok(ask !== null)
  assert.equal(ask.heading, 'Push fixes to fix/retry?')
  assert.equal(ask.title, 'fix(retry): back off between attempts')
  assert.equal(ask.command, '/fix-pr 101')
  // Claude only, whatever the configured runner: no choice is offered
  assert.equal(ask.runner, 'claude')
  assert.deepEqual(ask.runners, [{ name: 'claude', label: 'Claude Code' }])
  assert.equal(ask.effect, fixOption.posts.text)
  assert.equal(ask.effectKind, 'push')
  assert.equal(ask.caution, 'It pushes new commits to fix/retry on GitHub under your account, and never force-pushes.')
  assert.equal(ask.confirm, 'Start fix session')
  assert.equal(ask.busy, 'Starting fix session…')
  // a review's confirmation keeps its own words and no caution
  const review = startConfirmModel(row(own()), own(), 'default', 'claude')
  assert.equal(review?.caution, null)
  assert.equal(review?.confirm, 'Start')
  assert.equal(review?.heading, 'Self-review #101?')
  // the drawer's model carries it while asked, and drops it once a run makes the start unavailable
  assert.equal(drawerModel(input(own(), { confirm: { type: 'start', kind: 'fix', runner: 'claude' } })).confirm?.heading, 'Push fixes to fix/retry?')
  assert.equal(confirmHolds({ type: 'start', kind: 'fix', runner: 'claude' }, own({ starts: [{ ...fixOption, unavailable: 'a run for #101 is already in flight' }] }), true), false)
  assert.deepEqual(drawerModel(input(own())).starts.buttons.map((button) => button.text), ['Self-review', 'Fix requested changes'])
})

// the viewer's own PR with the comments check on offer, as the server sends it
const ownChecking = (): AgentCell => {
  const cell = own()
  return { ...cell, starts: cell.starts.map((option) => option.kind === 'default' ? { ...option, checkCommentsArgs: ['101', '--no-post', '--check-comments'] } : option) }
}

test('the Self-review confirmation shows the comments check unchecked, and checking it changes the command and what the request sends', () => {
  // a new confirmation opens with it off, and the command is the same as without the option
  const fresh = drawerModel(input(ownChecking(), { confirm: { type: 'start', kind: 'default', runner: 'claude' } })).confirm
  assert.deepEqual(fresh?.commentsCheck, { label: 'Also check the latest comments', detail: 'Reads the PR\'s latest comments from anyone and reports which points the branch has not addressed. It changes nothing.', checked: false })
  assert.equal(fresh?.command, '/review-pr 101 --no-post')
  // on, the command shows the flag after --no-post for the chosen runner, and the rest stays as it was
  const on = drawerModel(input(ownChecking(), { confirm: { type: 'start', kind: 'default', runner: 'claude', checkComments: true } })).confirm
  assert.equal(on?.commentsCheck?.checked, true)
  assert.equal(on?.command, '/review-pr 101 --no-post --check-comments')
  assert.equal(on?.heading, fresh?.heading)
  assert.equal(on?.effect, fresh?.effect)
  assert.equal(on?.confirm, 'Start')
  assert.equal(startConfirmModel(row(ownChecking()), ownChecking(), 'default', 'codex', true)?.command, '$review-pr 101 --no-post --check-comments')
  // the box feeds the request: what the confirmation shows is what is sent
  const cell = ownChecking()
  const self = optionOf(cell, 'default') as StartOption
  const sent = (asked: { type: 'start', kind: 'default', runner: 'claude', checkComments?: boolean }): string | undefined =>
    startRequest(101, asked.kind, asked.runner, self.repo, self.viewer, 't', commentsCheckOn(asked, self)).init.body
  assert.equal(JSON.parse(sent({ type: 'start', kind: 'default', runner: 'claude', checkComments: true }) ?? '{}').checkComments, true)
  assert.equal(sent({ type: 'start', kind: 'default', runner: 'claude', checkComments: false }), '{"kind":"default","runner":"claude","repo":"octo-example/orbit","viewer":"viewer"}')
  assert.equal(sent({ type: 'start', kind: 'default', runner: 'claude' }), '{"kind":"default","runner":"claude","repo":"octo-example/orbit","viewer":"viewer"}')
})

test('a start that does not offer the comments check shows no box and sends none, whatever the drawer\'s state says', () => {
  const asked = { type: 'start', kind: 'default', runner: 'claude', checkComments: true } as const
  // someone else's PR, and the viewer's own PR's other starts
  const others = idle()
  const review = drawerModel(input(others, { confirm: asked })).confirm
  assert.equal(review?.commentsCheck, null)
  assert.equal(review?.command, '/review-pr 101')
  assert.equal(commentsCheckOn(asked, optionOf(others, 'default') as StartOption), false)
  const fix = drawerModel(input(ownChecking(), { confirm: { ...asked, kind: 'fix' } })).confirm
  assert.equal(fix?.commentsCheck, null)
  assert.equal(fix?.command, '/fix-pr 101')
  assert.equal(commentsCheckOn(asked, optionOf(ownChecking(), 'fix') as StartOption), false)
})

test('the box\'s state lives in the confirmation: a change of a start\'s entry keeps it without a rebuild for the toggle, and Start, Cancel, or a new ask leave nothing behind', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'public', 'drawer.ts'), 'utf8')
  // a new ask opens it off, and nothing else in the drawer holds the state
  assert.match(source, /confirm = \{ type: 'start', kind, runner: defaultRunner\(option, cell\.action\.runner\), \.\.\.\(fixPrompt === undefined \? \{\} : \{ fixPrompt \}\) \}/)
  assert.equal(source.match(/checkComments:/g)?.length, 1)
  // the signature ignores whether it is checked, so toggling the box or a patch never rebuilds it under the pointer, and the paint keeps it true to the state
  assert.match(source, /commentsCheck: model\.confirm\.commentsCheck === null \? null : ''/)
  assert.match(source, /querySelector<HTMLInputElement>\('input\[name="drawer-comments"\]'\)/)
  // the state keeps the command the confirmation shows through a patch that rebuilds it
  const before = ownChecking()
  const patched = { ...before, starts: before.starts.map((option) => ({ ...option, button: option.kind === 'default' ? 'Queue self-review' : option.button })) }
  assert.equal(drawerModel(input(patched, { confirm: { type: 'start', kind: 'default', runner: 'claude', checkComments: true } })).confirm?.command, '/review-pr 101 --no-post --check-comments')
  // the confirmation does not hold once the start is unavailable, and with it goes the state
  assert.equal(confirmHolds({ type: 'start', kind: 'default', runner: 'claude', checkComments: true }, { ...before, starts: before.starts.map((option) => ({ ...option, unavailable: 'a run for #101 is already in flight' })) }, true), false)
})

test('a running Fix session shows its label, no Tandem tag, and the steps by its own names, in the bar and for screen readers', () => {
  const cell = own({
    state: 'running', runId: 9, runner: 'claude', command: 'fix-pr', args: ['101'], status: 'running', label: 'Fix session',
    startedAt: ago(2 * m), lastStepAt: ago(5 * s), step: { name: 'consolidate', state: 'started' },
    steps: slots({ resolveBase: ['done', ago(2 * m), null], review: ['done', ago(m), '3 requests, 2 clear'], consolidate: ['started', ago(5 * s), 'running pnpm test'] }),
  })
  const model = drawerModel(input(cell))
  assert.equal(model.running?.label, 'Fix session')
  assert.equal(model.running?.tandem, false)
  assert.deepEqual(model.running?.steps.map((step) => step.label), ['Resolve', 'Triage', 'Fix and check', 'Write report', 'Push'])
  assert.equal(model.running?.stepsName, 'Progress. Resolve: done. Triage: done. Fix and check: started. Write report: pending. Push: pending')
  assert.deepEqual(model.running?.note, { label: 'Fix and check', note: 'running pnpm test' })
  assert.deepEqual(stepModels([], 'fix-pr').map((step) => step.label), ['Resolve', 'Triage', 'Fix and check', 'Write report', 'Push'])
  assert.deepEqual(newestNote(slots({ review: ['started', ago(s), 'triaging'] }), 'fix-pr'), { label: 'Triage', note: 'triaging' })
})

test('a Fix session that pushed shows its text, the commits with the branch, the counts in words, the checks and its report', () => {
  const model = drawerModel(input(fixed()))
  assert.equal(model.card, 'result')
  assert.equal(model.result?.text, 'Fixed · pushed 2 commits')
  assert.equal(model.result?.tone, 'green')
  assert.deepEqual(model.result?.facts, [], 'a review\'s facts are not shown for a fix')
  assert.deepEqual(model.result?.fix, {
    pushed: { branch: 'fix/retry', commits: [{ sha: '1a2b3c4', subject: 'Back off between retries' }, { sha: '9f8e7d6', subject: 'Log the attempt number' }] },
    requests: '3 requests: 2 clear, 1 out of scope',
    outcomes: '2 fixed, 1 not fixed',
    checks: [{ name: 'pnpm test', text: 'passed', tone: 'green' }],
    worktree: null,
    report: { name: 'FIX-101.md', openName: 'Open report FIX-101.md' },
  })
  // a review's result has no fix block
  assert.equal(drawerModel(input(finished())).result?.fix, null)
})

test('a Fix session with nothing to fix says so, with no commits, no checks and no zero counts', () => {
  const model = drawerModel(input(fixed({ text: 'Nothing to fix' }, {
    requests: 2, triage: { needsJudgment: 0, noChange: 1, disagree: 0, outOfScope: 1, clear: 0 }, outcomes: { fixed: 0, notFixed: 2, awaitingAnswer: 0 },
    pushed: null, notPushedReason: 'nothingToFix', checks: [],
  })))
  assert.equal(model.result?.text, 'Nothing to fix')
  assert.equal(model.result?.tone, 'gray')
  assert.equal(model.result?.fix?.pushed, null)
  assert.equal(model.result?.fix?.requests, '2 requests: 1 needing no change, 1 out of scope')
  assert.equal(model.result?.fix?.outcomes, '2 not fixed')
  assert.deepEqual(model.result?.fix?.checks, [])
  const none = drawerModel(input(fixed({ text: 'Nothing to fix' }, {
    requests: 0, triage: { needsJudgment: 0, noChange: 0, disagree: 0, outOfScope: 0, clear: 0 }, outcomes: { fixed: 0, notFixed: 0, awaitingAnswer: 0 },
    pushed: null, notPushedReason: 'nothingToFix', checks: [],
  })))
  assert.equal(none.result?.fix?.requests, 'No requests to act on')
  assert.equal(none.result?.fix?.outcomes, null)
})

test('a Fix session that did not push names the worktree holding its commits, and each check\'s result', () => {
  const model = drawerModel(input(fixed({ text: 'Not pushed · checks failed' }, {
    requests: 1, triage: { needsJudgment: 0, noChange: 0, disagree: 0, outOfScope: 0, clear: 1 }, outcomes: { fixed: 1, notFixed: 0, awaitingAnswer: 0 },
    pushed: null, notPushedReason: 'checksFailed', worktree: '~/agents/worktrees/orbit-fix-101',
    checks: [{ name: 'pnpm test', result: 'failed' }, { name: 'pnpm lint', result: 'notRun' }, { name: 'pnpm check', result: 'passed' }],
  })))
  assert.equal(model.result?.tone, 'amber')
  assert.equal(model.result?.fix?.requests, '1 request: 1 clear')
  assert.equal(model.result?.fix?.worktree, 'Commits not pushed are in ~/agents/worktrees/orbit-fix-101')
  assert.deepEqual(model.result?.fix?.checks.map((check) => [check.name, check.text, check.tone]), [
    ['pnpm test', 'failed', 'red'], ['pnpm lint', 'not run', 'amber'], ['pnpm check', 'passed', 'green'],
  ])
  // a push that landed but left its worktree behind does not say commits are unpushed
  assert.equal(drawerModel(input(fixed({}, { worktree: '~/agents/worktrees/orbit-fix-101' }))).result?.fix?.worktree, 'Its worktree was left behind in ~/agents/worktrees/orbit-fix-101')
  // a refused push fails the run, in red, with git's error as the note
  const refused = drawerModel(input(fixed({ status: 'failed', text: 'Failed · push refused', note: 'git push was rejected' }, { pushed: null, notPushedReason: 'pushFailed', report: null })))
  assert.equal(refused.result?.tone, 'red')
  assert.equal(refused.result?.note, 'git push was rejected')
  assert.equal(refused.result?.fix?.report, null)
  // once the head moves on, the run shows as the last one without telling the owner to review
  assert.equal(drawerModel(input(fixed({ state: 'idle' }))).result?.stale, 'The head has moved since this run, so it covers an earlier commit.')
})

test('a Fix session waiting for an answer shows the question and the resume command, as a review does', () => {
  const model = drawerModel(input(fixed({ status: 'needsInput', text: 'Needs your answer', question: 'Reviewer asks to rename the module; do it?' }, { pushed: null, notPushedReason: 'awaitingAnswer', report: null })))
  assert.equal(model.card, 'waiting')
  assert.equal(model.waiting?.question, 'Reviewer asks to rename the module; do it?')
  assert.equal(model.waiting?.resume, 'cd ~/dev/orbit && claude --resume 9a8b')
})

test('a report is opened by its file name only, and only a Markdown file name will do', () => {
  assert.equal(reportName('~/agents/output/FIX-101.md'), 'FIX-101.md')
  assert.equal(reportName('FIX-101.md'), 'FIX-101.md')
  assert.equal(reportName(null), null)
  assert.equal(reportName('~/agents/output/'), null)
  assert.equal(reportName('~/agents/output/FIX-101.txt'), null)
  assert.equal(reportName('~/agents/output/a b.md'), null)
})

const fixResult = (patch: Record<string, unknown> = {}): RunView['result'] => ({
  schema: 'pit-crew/fix-result@1', command: 'fix-pr', status: 'done',
  target: { repo: 'owner/name', pr: 101, branch: 'fix/retry' }, head: { sha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7' },
  requests: [
    { id: 'T1', kind: 'thread', author: 'sam', path: 'src/retry.ts', line: 4, outdated: false, url: 'https://example.test/t1', summary: 'Back off', triage: 'clear', outcome: 'fixed', commits: ['1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d'] },
    { id: 'R1', kind: 'review', author: 'sam', path: null, line: null, outdated: false, url: 'https://example.test/r1', summary: 'Rename', triage: 'outOfScope', outcome: 'notFixed', commits: [] },
  ],
  checks: [{ name: 'pnpm test', result: 'passed' }],
  pushed: { branch: 'fix/retry', head: '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d', commits: [{ sha: '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d', subject: 'Back off between retries' }] },
  notPushedReason: null, worktree: null, report: '~/agents/output/FIX-101.md', question: null, error: null,
  ...patch,
} as unknown as RunView['result'])

test('previous Fix sessions read as the server says: pushed, nothing to fix, not pushed and why, push refused', () => {
  const done = (patch: Record<string, unknown>) => runText({ status: 'done', note: null, result: fixResult(patch) })
  assert.deepEqual(done({}), { text: 'Fixed · pushed 1 commit', tone: 'green' })
  assert.equal(done({ pushed: { branch: 'fix/retry', head: 'a'.repeat(40), commits: [{ sha: 'a'.repeat(40), subject: 'x' }, { sha: 'b'.repeat(40), subject: 'y' }] } }).text, 'Fixed · pushed 2 commits')
  assert.deepEqual(done({ pushed: null, notPushedReason: 'nothingToFix' }), { text: 'Nothing to fix', tone: 'gray' })
  assert.deepEqual(done({ pushed: null, notPushedReason: 'checksFailed' }), { text: 'Not pushed · checks failed', tone: 'amber' })
  assert.deepEqual(done({ pushed: null, notPushedReason: 'checksNotRun' }), { text: 'Not pushed · checks not run', tone: 'amber' })
  assert.deepEqual(done({ pushed: null, notPushedReason: 'awaitingAnswer' }), { text: 'Not pushed', tone: 'amber' })
  assert.deepEqual(done({ pushed: null, notPushedReason: 'pushFailed' }), { text: 'Not pushed · push refused', tone: 'amber' })
  assert.deepEqual(runText({ status: 'failed', note: 'git push was rejected', result: fixResult({ status: 'failed', pushed: null, notPushedReason: 'pushFailed' }) }), { text: 'Failed · push refused', tone: 'red' })
  // Pit View's own failure kinds come first, as on the server
  assert.equal(runText({ status: 'failed', note: 'noReport', result: fixResult({ pushed: null, notPushedReason: 'pushFailed' }) }).text, 'Failed · no report')
  assert.equal(runText({ status: 'failed', note: 'badResult: pushed.branch other is not the target branch', result: fixResult() }).text, 'Failed · bad result')
  assert.equal(runText({ status: 'needsInput', note: null, result: fixResult({ status: 'needsInput', pushed: null, notPushedReason: 'awaitingAnswer' }) }).text, 'Needs your answer')
})

test('a Fix session read from the runs list gets the same summary and text the server would send', () => {
  const run = runView({ id: 9, command: 'fix-pr', label: 'Fix session', status: 'done', finishedAt: ago(s), result: fixResult() })
  const cell = cellFromRun(own(), run)
  assert.equal(cell.text, 'Fixed · pushed 1 commit')
  assert.deepEqual(cell.result, {
    kind: 'fix', requests: 2,
    triage: { needsJudgment: 0, noChange: 0, disagree: 0, outOfScope: 1, clear: 1 },
    outcomes: { fixed: 1, notFixed: 1, awaitingAnswer: 0 },
    pushed: { branch: 'fix/retry', head: '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d', count: 1, commits: [{ sha: '1a2b3c4', subject: 'Back off between retries' }] },
    notPushedReason: null, checks: [{ name: 'pnpm test', result: 'passed' }], worktree: null, report: '~/agents/output/FIX-101.md',
  })
  assert.equal(summaryOf(null), null)
  assert.equal(summaryOf({ schema: 'pit-crew/review-result@1', verdict: 'clean', recommendation: null, findings: [], ci: 'green', posted: null, notPostedReason: 'ownPr', report: null } as unknown as RunView['result'])?.kind, 'review')
})

test('a fix\'s report says which fix it is, and carries no post and no verdict', () => {
  const fix = entryRow(entryOf({ kind: 'fix', name: 'FIX-101.md', reviewedCommit: 'aaaaaaa' }))
  assert.deepEqual([fix.kind, fix.commit, fix.verdict, fix.posted.text, fix.opens], ['Fix report', 'at aaaaaaa', null, 'Never posted', { name: 'FIX-101.md', storedId: 12 }])
  assert.equal(entryRow(entryOf({ key: 'disk:FIX-CI-101.md', source: 'disk', id: null, kind: 'fix', name: 'FIX-CI-101.md' })).kind, 'CI fix report')
})

test('a run start names the repository and viewer of the option the confirmation shows, and the confirmation is rebuilt when that option changes', async () => {
  const shown = idle({ starts: options({ default: { viewer: 'vera-quill' } }) })
  assert.equal(optionOf(shown, 'default')?.viewer, 'vera-quill')
  const confirmation = (cell: AgentCell) => ({ ...startConfirmModel(row(cell), cell, 'default', 'claude'), runner: '', command: '' })
  // the repository is part of the option too
  assert.equal(optionOf(idle({ starts: options({ default: { repo: 'octo-example/other' } }) }), 'default')?.repo, 'octo-example/other')
  // the viewer is part of the posts text the confirmation displays, so a change of viewer changes what the page rebuilds on
  const switched = idle({ starts: options({ default: { viewer: 'someone-else', posts: { kind: 'review', text: 'Posts its report to the PR as @someone-else: an approval, a request for changes, or a comment, per the findings.' } } }) })
  assert.notDeepEqual(confirmation(shown), confirmation(switched))
  const source = await readFile(join(import.meta.dirname, '..', 'public', 'drawer.ts'), 'utf8')
  // the confirmation's signature holds every option, so a change of repository rebuilds it too
  assert.match(source, /sig: JSON\.stringify\(\[model\.starts,/)
  assert.match(source, /startRequest\(n, asked\.kind, sent\.runner, option\.repo, option\.viewer, options\.token, commentsCheckOn\(asked, option\), specialInstructionsSent\(asked, option\), jump && option\.jump !== undefined, asked\.fixPrompt, sent\.model, standingInstructionsSent\(asked, option\), asked\.freshSession === true && \(option\.resumable !== undefined \|\| followsContext\(asked\.kind\)\), second, asked\.provider\)\)/)
})

// an Update session's finished run: its method and why, the push, and its conflicts and checks
type UpdateSummary = Extract<NonNullable<AgentCell['result']>, { kind: 'update' }>

const updateSummary = (patch: Partial<UpdateSummary> = {}): UpdateSummary => ({
  kind: 'update',
  base: 'main',
  upstream: '1c2d3e4',
  method: 'rebase',
  methodReason: 'only your commits are on the branch, and no open PR is based on it',
  conflicts: [{ path: 'src/retry.ts', resolution: 'kept the backoff and the renamed logger' }],
  checks: [{ name: 'pnpm test', result: 'passed' }],
  pushed: { branch: 'fix/retry', head: '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432', forced: true },
  notPushedReason: null,
  worktree: null,
  ...patch,
})

const updated = (patch: Partial<AgentCell> = {}, summary: Partial<UpdateSummary> = {}): AgentCell => own({
  state: 'done', runId: 11, runner: 'claude', command: 'update-pr', args: ['101', `--head=${'d'.repeat(40)}`], status: 'done', label: 'Update branch',
  startedAt: ago(6 * m), lastStepAt: ago(m), step: { name: 'post', state: 'done' }, finishedAt: ago(m),
  text: 'Rebased onto main', result: updateSummary(summary), costUsd: 0.8, resume: 'cd ~/dev/orbit && claude --resume 7c6d',
  ...patch,
})

test('a finished Update session shows its method and why, the push with its lease, the conflicts it resolved, and the checks', () => {
  const result = drawerModel(input(updated())).result
  assert.ok(result !== null)
  assert.deepEqual([result.text, result.tone, result.fix], ['Rebased onto main', 'green', null])
  assert.deepEqual(result.facts.map((fact) => [fact.label, fact.value]), [
    ['Method', 'rebase onto main at 1c2d3e4: only your commits are on the branch, and no open PR is based on it'],
    ['Pushed', 'fix/retry at 9f8e7d6, with --force-with-lease'],
    ['Conflicts', '1 resolved: src/retry.ts (kept the backoff and the renamed logger)'],
    ['Checks', 'pnpm test passed'],
  ])
  const merged = drawerModel(input(updated({ text: 'Merged main in' }, {
    method: 'merge', methodReason: 'sam-tran has commits on the branch', conflicts: [], checks: [],
    pushed: { branch: 'fix/retry', head: '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432', forced: false },
  }))).result
  assert.deepEqual(merged?.facts.map((fact) => fact.value), [
    'merge of main at 1c2d3e4: sam-tran has commits on the branch', 'fix/retry at 9f8e7d6', 'none', 'none run: no conflict needed resolving',
  ])
  // already up to date: nothing to say beyond the text, which needs nothing (gray)
  const current = drawerModel(input(updated({ text: 'Already up to date' }, { method: null, methodReason: null, conflicts: [], checks: [], pushed: null, notPushedReason: 'upToDate' }))).result
  assert.deepEqual([current?.tone, current?.facts], ['gray', []])
  // a failed check leaves the update in its worktree, which wants a look
  const unpushed = drawerModel(input(updated({ status: 'needsInput', state: 'done', text: 'Needs your answer' }, { pushed: null, notPushedReason: 'checksFailed', checks: [{ name: 'pnpm test', result: 'failed' }], worktree: '~/agents/worktrees/orbit-update-101-x' })))
  assert.equal(unpushed.card, 'waiting')
  const left = drawerModel(input(updated({ text: 'Not pushed · checks failed' }, { pushed: null, notPushedReason: 'checksFailed', checks: [{ name: 'pnpm test', result: 'failed' }], worktree: '~/agents/worktrees/orbit-update-101-x' }))).result
  assert.deepEqual([left?.tone, left?.facts.at(-1)?.value], ['amber', 'The update not pushed is in ~/agents/worktrees/orbit-update-101-x'])
  // the head moved on: the run is shown as the last run, with the fix run's note
  assert.equal(drawerModel(input(updated({ state: 'idle' }))).result?.stale, 'The head has moved since this run, so it covers an earlier commit.')
})

const updateJson = (patch: Record<string, unknown> = {}): RunView['result'] => ({
  schema: 'pit-crew/update-result@1', command: 'update-pr', status: 'done',
  target: { repo: 'owner/name', pr: 101, branch: 'fix/retry', base: 'main' }, head: { sha: 'd'.repeat(40) }, upstream: { sha: '1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d' },
  method: 'rebase', methodReason: 'only your commits', conflicts: [], checks: [],
  pushed: { branch: 'fix/retry', head: '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432', forced: true }, notPushedReason: null, worktree: null, question: null, error: null,
  ...patch,
} as unknown as RunView['result'])

test('an Update run read from the runs list gets the server\'s texts and summary, client side', () => {
  const run = (patch: Partial<RunView>): RunView => runView({ command: 'update-pr', label: 'Update branch', status: 'done', finishedAt: ago(s), ...patch })
  assert.deepEqual(runText(run({ result: updateJson() })), { text: 'Rebased onto main', tone: 'green' })
  assert.deepEqual(runText(run({ result: updateJson({ method: 'merge', pushed: { branch: 'fix/retry', head: '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432', forced: false } }) })).text, 'Merged main in')
  assert.deepEqual(runText(run({ result: updateJson({ method: null, pushed: null, notPushedReason: 'upToDate' }) })), { text: 'Already up to date', tone: 'gray' })
  assert.deepEqual(runText(run({ result: updateJson({ pushed: null, notPushedReason: 'checksNotRun' }) })), { text: 'Not pushed · checks not run', tone: 'amber' })
  assert.deepEqual(runText(run({ status: 'failed', note: 'rejected', result: updateJson({ status: 'failed', pushed: null, notPushedReason: 'pushFailed', error: 'rejected' }) })), { text: 'Failed · push refused', tone: 'red' })
  assert.deepEqual(summaryOf(updateJson()), {
    kind: 'update', base: 'main', upstream: '1c2d3e4', method: 'rebase', methodReason: 'only your commits', conflicts: [], checks: [],
    pushed: { branch: 'fix/retry', head: '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432', forced: true }, notPushedReason: null, worktree: null,
  })
})

// Re-read result, on the latest-run card (section 8, Drawer)

const deniedCell = (patch: Partial<AgentCell> = {}): AgentCell => finished({
  status: 'failed', text: 'Failed · permission denied', note: 'permissionDenied: Bash',
  result: { kind: 'review', verdict: 'clean', recommendation: null, findings: 0, ci: 'green', posted: null, notPostedReason: 'ghFailed', report: '~/agents/output/PR-101.md' },
  ...patch,
})

test('a failed run, or one waiting for an answer, that has a session offers Re-read result; nothing else does', () => {
  const failed = drawerModel(input(deniedCell()))
  assert.deepEqual(failed.reread, { button: 'Re-read result', disabled: false, reason: null, runId: 7 })
  assert.equal(failed.rereadAsk, null)
  const waiting = drawerModel(input(finished({ status: 'needsInput', text: 'Needs your answer', question: 'Post it?' })))
  assert.equal(waiting.card, 'waiting')
  assert.equal(waiting.reread?.button, 'Re-read result')
  // a run that finished, one still going, and one with no session to resume were not finished by hand
  assert.equal(drawerModel(input(finished())).reread, null)
  assert.equal(drawerModel(input(running())).reread, null)
  assert.equal(drawerModel(input(deniedCell({ resume: null }))).reread, null)
  assert.equal(drawerModel(input(deniedCell({ status: 'stopped', text: 'Stopped' }))).reread, null)
  assert.equal(drawerModel(input(idle())).reread, null)
  // a PR that left the open tables has no head and base to bind the request to: shown off, with the reason as text
  const gone = drawerModel(input(deniedCell(), { open: false }))
  assert.deepEqual([gone.reread?.disabled, gone.reread?.reason], [true, 'Re-reading is off: #101 is no longer open.'])
  assert.equal(rereadOffer(deniedCell({ starts: [] }), true, 101), null)
})

test('the re-read confirmation names the PR, the run, what is read and replaced, and the head and base it is bound to', () => {
  const ask = { type: 'reread', runId: 7, repo: 'octo-example/orbit', viewer: 'viewer', headSha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', baseRef: 'main' } as const
  const model = drawerModel(input(deniedCell(), { confirm: ask }))
  assert.equal(model.rereadAsk?.heading, 'Read the result of #101 again?')
  assert.equal(model.rereadAsk?.title, 'fix(retry): back off between attempts')
  assert.match(model.rereadAsk?.detail ?? '', /^Re-review in Claude Code, recorded as Failed · permission denied$/)
  assert.match(model.rereadAsk?.reads ?? '', /Nothing is posted to GitHub/)
  assert.match(model.rereadAsk?.effect ?? '', /stays as it is and this says why/)
  assert.equal(model.rereadAsk?.bound, 'For the head 755b78b on main in octo-example/orbit, as viewer.')
  assert.deepEqual([model.rereadAsk?.confirm, model.rereadAsk?.busy], ['Re-read result', 'Reading…'])
  // no confirmation unless asked, and none on a card that has no Re-read
  assert.equal(drawerModel(input(deniedCell())).rereadAsk, null)
  assert.equal(drawerModel(input(finished(), { confirm: ask })).rereadAsk, null)
})

test('a re-read confirmation is dropped when its run changed, the PR left, or the head, base, repository or viewer it showed no longer holds', () => {
  const ask = { type: 'reread', runId: 7, repo: 'octo-example/orbit', viewer: 'viewer', headSha: 'a'.repeat(40), baseRef: 'main' } as const
  assert.equal(confirmHolds(ask, deniedCell(), true), true)
  assert.equal(confirmHolds(ask, deniedCell(), false), false, 'the PR left the open tables')
  assert.equal(confirmHolds(ask, deniedCell({ runId: 8 }), true), false, 'another run now')
  assert.equal(confirmHolds(ask, finished(), true), false, 'the run finished after all')
  assert.equal(confirmHolds(ask, null, true), false)
  const bound = (patch: Record<string, unknown>, repo = 'octo-example/orbit'): boolean => rereadBound(ask, { headSha: 'a'.repeat(40), baseRef: 'main', agent: deniedCell(), ...patch } as never, repo)
  assert.equal(bound({}), true)
  assert.equal(bound({ headSha: 'b'.repeat(40) }), false, 'new commits')
  assert.equal(bound({ baseRef: 'release/1' }), false, 'retargeted')
  assert.equal(bound({}, 'octo-example/other'), false, 'another repository')
  assert.equal(bound({ agent: deniedCell({ starts: options({ default: { viewer: 'someone-else' }, tandem: { viewer: 'someone-else' }, stack: { viewer: 'someone-else' } }) }) }), false, 'another viewer')
})

test('the re-read request carries the token and everything the confirmation showed', async () => {
  const request = rereadRequest(7, { repo: 'octo-example/orbit', viewer: 'viewer', number: 101, headSha: 'a'.repeat(40), base: 'main' }, 'tok')
  assert.equal(request.url, '/api/runs/7/reread')
  assert.equal(request.init.method, 'POST')
  assert.equal(request.init.headers['X-Pit-View-Token'], 'tok')
  assert.deepEqual(JSON.parse(request.init.body ?? ''), { repo: 'octo-example/orbit', viewer: 'viewer', number: 101, headSha: 'a'.repeat(40), base: 'main' })
  const source = await readFile(join(import.meta.dirname, '..', 'public', 'drawer.ts'), 'utf8')
  assert.match(source, /rereadRequest\(asked\.runId, \{ repo: asked\.repo, viewer: asked\.viewer, number: n, headSha: asked\.headSha, base: asked\.baseRef \}, options\.token\)/)
  // the same confirmation machinery as every other: Cancel first, a role="alert" line, and a labeled group
  assert.match(source, /rereadBlock[\s\S]*role: 'group', 'aria-labelledby': 'drawer-confirm-heading'[\s\S]*errorLine\(\)/)
  assert.match(source, /askReread[\s\S]*byKey\('confirm-cancel'\)\?\.focus/)
})

test('a run finished by hand reads as its new outcome with the original failure told in words, in the card and in the runs list', () => {
  const approved = finished({
    text: 'Approved · finished by hand', resolvedByHand: true, note: 'permissionDenied: Bash',
    result: { kind: 'review', verdict: 'clean', recommendation: null, findings: 0, ci: 'green', posted: { form: 'approve', url: 'https://example.test/owner/name/pull/101#pullrequestreview-9' }, notPostedReason: null, report: '~/agents/output/PR-101.md' },
  })
  const model = drawerModel(input(approved))
  assert.equal(model.result?.text, 'Approved · finished by hand')
  assert.equal(model.result?.tone, 'green')
  assert.equal(model.result?.note, null)
  assert.equal(model.result?.byHand, 'Finished by hand after a denied tool call (Bash): Pit View read the result again at your request.')
  assert.deepEqual(model.result?.facts.find((fact) => fact.label === 'Posted'), { label: 'Posted', value: 'an approval', href: 'https://example.test/owner/name/pull/101#pullrequestreview-9' })
  assert.equal(model.reread, null)
  // an answered run kept no note; one that failed another way names it
  assert.equal(drawerModel(input(approved.note === null ? approved : { ...approved, note: null })).result?.byHand, 'Finished by hand: Pit View read the result again at your request.')
  assert.match(drawerModel(input({ ...approved, note: 'no PR exists for this branch' })).result?.byHand ?? '', /^Finished by hand after an earlier failure \(no PR exists for this branch\): /)
  // a run never finished by hand has no such line, and a run that failed again shows its failure
  assert.equal(drawerModel(input(finished())).result?.byHand, null)
  const again = drawerModel(input(deniedCell({ resolvedByHand: true, note: 'gh pr review failed' })))
  assert.deepEqual([again.result?.byHand, again.result?.note], [null, 'gh pr review failed'])
  // a run that failed again before it was finished tells the original denial, not the failure it ended on
  const history = drawerModel(input({ ...approved, note: 'could not reach GitHub', firstNote: 'permissionDenied: Bash' })).result
  assert.equal(history?.byHand, 'Finished by hand after a denied tool call (Bash): Pit View read the result again at your request.')
  // a run that began with no note and failed before it was finished tells no failure as history, since the failure it ended on was not the original
  assert.equal(drawerModel(input({ ...approved, note: 'could not reach GitHub', firstNote: '' })).result?.byHand, 'Finished by hand: Pit View read the result again at your request.')
  // the PR left the open tables: the card is rebuilt from the runs list, which carries the flag
  const run = { id: 7, label: 'Re-review', runner: 'claude', status: 'done', note: 'permissionDenied: Bash', resolvedByHand: true, result: null, steps: slots(), tandem: false } as unknown as RunView
  assert.equal(cellFromRun(deniedCell(), run).resolvedByHand, true)
  assert.equal(cellFromRun(deniedCell(), { ...run, firstNote: 'permissionDenied: Bash' } as unknown as RunView).firstNote, 'permissionDenied: Bash')
  assert.equal(runText(run).text, 'Done · finished by hand')
  assert.equal(runText({ ...run, status: 'failed', note: null }).text, 'Failed')
})

test('the commit a run reviewed links to GitHub as a short SHA, and says when the head has moved past it', () => {
  const reviewed = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'
  const head = reviewed
  assert.deepEqual(commitModel(reviewed, 'octo-example/orbit', head, 'review-pr'), {
    short: '755b78b', href: `https://github.com/octo-example/orbit/commit/${reviewed}`, moved: false,
  })
  assert.equal(commitModel(reviewed, 'octo-example/orbit', 'aaaaaaa2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', 'review-pr')?.moved, true)
  // a SHA the run recorded short, in capitals, still matches the head it names
  assert.deepEqual(commitModel('755B78B', 'octo-example/orbit', head, 'fix-pr'), { short: '755b78b', href: 'https://github.com/octo-example/orbit/commit/755b78b', moved: false })
  // a stack review reads the top layer, whose commit is not this PR's head
  assert.equal(commitModel(reviewed, 'octo-example/orbit', 'aaaaaaa2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', 'review-stack')?.moved, false)
})

test('a run record without a usable commit shows no SHA and no link', () => {
  const head = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'
  assert.equal(commitModel(null, 'octo-example/orbit', head, 'review-pr'), null)
  for (const bad of ['', 'abc123', 'zzzzzzzz', '755b78b"><script>', '755b78b 1', 'g'.repeat(40), 'a'.repeat(41)]) {
    assert.equal(commitModel(bad, 'octo-example/orbit', head, 'review-pr'), null, bad)
  }
})

test('the commit link is built only for a plausible owner/name repository', () => {
  const head = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'
  for (const bad of ['', 'orbit', 'a/b/c', 'a b/c', '../x', 'o/n?x=1', 'o/n#frag', 'o//n', 'javascript:alert(1)//x']) {
    const model = commitModel('755b78b', bad, head, 'review-pr')
    assert.deepEqual(model, { short: '755b78b', href: null, moved: false }, bad)
  }
})

test('the latest-run card carries the cell\'s commit; none when the record has none', () => {
  const sha = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'
  const withCommit = drawerModel(input(finished({ commit: sha })))
  assert.deepEqual(withCommit.result?.commit, { short: '755b78b', href: `https://github.com/octo-example/orbit/commit/${sha}`, moved: false })
  assert.equal(drawerModel(input(finished({ commit: null }))).result?.commit, null)
  const moved = drawerModel(input(finished({ state: 'idle', commit: 'aaaaaaa2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7' })))
  assert.equal(moved.result?.commit?.moved, true)
})

test('a card rebuilt from the runs list takes the commit from the run record', () => {
  const sha = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'
  const review = { schema: 'pit-crew/review-result@1', reviewed: { kind: 'commit', sha }, findings: [], verdict: 'clean', recommendation: null, ci: null, posted: null, notPostedReason: null, report: null }
  const fix = { schema: 'pit-crew/fix-result@1', head: { sha }, requests: [], pushed: null, notPushedReason: null, checks: [], worktree: null, report: null }
  assert.equal(cellFromRun(idle(), runView({ status: 'done', result: review } as unknown as Partial<RunView>)).commit, sha)
  assert.equal(cellFromRun(idle(), runView({ status: 'done', result: fix } as unknown as Partial<RunView>)).commit, sha)
  assert.equal(cellFromRun(idle(), runView({ status: 'stopped', result: null })).commit, null)
})

const cleanDraft = (patch: Partial<AgentCell> = {}): AgentCell => finished({ text: 'Clean · mark ready?', ...patch })
const ownRow = (agent: AgentCell, state: string, section = 'mine'): OpenRow => ({ ...row(agent), section, merge: { state }, issues: [], reviewers: [], selfReview: { state: 'none' }, primaryBase: true } as unknown as OpenRow)

test('the ready ask on the latest-run card says where Mark ready is, on the viewer\'s own draft only', () => {
  const pointer = 'Mark it ready from the Actions section above: Mark ready.'
  assert.equal(drawerModel(input(null, { row: ownRow(cleanDraft(), 'draft') })).result?.ready, pointer)
  assert.equal(drawerModel(input(null, { row: ownRow(cleanDraft({ text: 'Clean · mark ready? · finished by hand' }), 'draft') })).result?.ready, pointer)
  assert.equal(drawerModel(input(null, { row: ownRow(cleanDraft(), 'ready') })).result?.ready, null)
  assert.equal(drawerModel(input(null, { row: ownRow(cleanDraft(), 'draft', 'others') })).result?.ready, null)
  assert.equal(drawerModel(input(null, { row: ownRow(cleanDraft(), 'draft'), open: false })).result?.ready, null)
  assert.equal(drawerModel(input(null, { row: ownRow(finished({ text: 'Clean' }), 'draft') })).result?.ready, null)
  assert.equal(drawerModel(input(null, { row: ownRow(finished(), 'draft') })).result?.ready, null)
})

test('readyPointer needs both the done text and the offered action', () => {
  assert.equal(readyPointer('Clean · mark ready?', [{ action: 'markReady', text: 'Mark ready' }]) !== null, true)
  assert.equal(readyPointer('Clean · mark ready?', [{ action: 'convertToDraft', text: 'Convert to draft' }]), null)
  assert.equal(readyPointer('Clean · mark ready?', []), null)
  assert.equal(readyPointer(null, [{ action: 'markReady', text: 'Mark ready' }]), null)
  assert.equal(readyPointer('Approved', [{ action: 'markReady', text: 'Mark ready' }]), null)
})

// Post it, on the latest-run card (section 8, Drawer)

const headSha = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'

const postOfferOf = (patch: Partial<NonNullable<AgentCell['postOffer']>> = {}): NonNullable<AgentCell['postOffer']> => ({
  runId: 7, form: 'approve', report: 'PR-101.md', reportPath: '~/agents/output/PR-101.md', headSha, repo: 'octo-example/orbit', viewer: 'viewer',
  command: 'gh pr review 101 --repo octo-example/orbit --approve --body-file ~/agents/output/PR-101.md', ...patch,
})

const blocked = (patch: Partial<AgentCell> = {}): AgentCell => finished({
  text: 'Clean · post not made',
  result: { kind: 'review', verdict: 'clean', recommendation: null, findings: 0, ci: 'green', posted: null, notPostedReason: 'postBlocked', report: '~/agents/output/PR-101.md' },
  postOffer: postOfferOf(),
  ...patch,
})

const postConfirm = { type: 'post', runId: 7, repo: 'octo-example/orbit', viewer: 'viewer', headSha, form: 'approve' } as const

test('a blocked post reads as a finished review with its post not made, its report one click away', () => {
  const model = drawerModel(input(blocked()))
  assert.equal(model.card, 'result')
  assert.equal(model.waiting, null)
  assert.equal(model.result?.text, 'Clean · post not made')
  assert.equal(model.result?.tone, 'amber')
  assert.equal(model.result?.notPosted, 'Review done, post not made: a permission check refused the post before it ran, so nothing reached GitHub.')
  assert.deepEqual(model.result?.report, { name: 'PR-101.md', openName: 'Open report PR-101.md' })
  assert.deepEqual(model.result?.facts.find((fact) => fact.label === 'Posted'), { label: 'Posted', value: 'nothing: a permission check refused the post', href: null })
  assert.deepEqual(model.postIt, { button: 'Post it', disabled: false, reason: null, runId: 7 })
  assert.equal(model.postAsk, null)
  // a denied run is not this: it reads as it always did and offers no post
  const denied = drawerModel(input(deniedCell()))
  assert.equal(denied.postIt, null)
  assert.equal(denied.result?.notPosted, null)
  assert.equal(denied.result?.report, null)
})

test('Post it is offered only while the server offers it, and is off for a PR that left the open tables', () => {
  assert.equal(drawerModel(input(finished())).postIt, null)
  assert.equal(drawerModel(input(blocked({ postOffer: null }))).postIt, null)
  const gone = drawerModel(input(blocked(), { open: false }))
  assert.deepEqual([gone.postIt?.disabled, gone.postIt?.reason], [true, 'Posting is off: #101 is no longer open.'])
  assert.equal(drawerModel(input(blocked(), { open: false, confirm: postConfirm })).postAsk, null)
})

test('the confirmation names the PR, the form, the report, the command, and the account, and its button posts', () => {
  const approve = drawerModel(input(blocked(), { confirm: postConfirm })).postAsk
  assert.equal(approve?.heading, 'Post the report on #101 as an approval?')
  assert.equal(approve?.title, 'fix(retry): back off between attempts')
  assert.equal(approve?.report, 'PR-101.md')
  assert.equal(approve?.command, 'gh pr review 101 --repo octo-example/orbit --approve --body-file ~/agents/output/PR-101.md')
  assert.equal(approve?.effect, 'Posts the saved report ~/agents/output/PR-101.md to #101 as an approval, under your account (@viewer), once. Pit View cannot undo it.')
  assert.equal(approve?.bound, 'For the head 755b78b in octo-example/orbit, as viewer.')
  assert.equal(approve?.confirm, 'Post it')
  assert.equal(approve?.busy, 'Posting…')
  const changes = drawerModel(input(blocked({ postOffer: postOfferOf({ form: 'requestChanges' }) }), { confirm: { ...postConfirm, form: 'requestChanges' } })).postAsk
  assert.equal(changes?.heading, 'Post the report on #101 as a request for changes?')
  const comment = drawerModel(input(blocked({ postOffer: postOfferOf({ form: 'comment' }) }), { confirm: { ...postConfirm, form: 'comment' } })).postAsk
  assert.equal(comment?.heading, 'Post the report on #101 as a comment?')
})

test('the confirmation holds only while the offer is the one it showed', () => {
  assert.equal(confirmHolds(postConfirm, blocked(), true), true)
  assert.equal(confirmHolds(postConfirm, blocked(), false), false)
  assert.equal(confirmHolds(postConfirm, blocked({ postOffer: null }), true), false)
  assert.equal(confirmHolds(postConfirm, blocked({ postOffer: postOfferOf({ runId: 8 }) }), true), false)
  assert.equal(confirmHolds(postConfirm, blocked({ postOffer: postOfferOf({ form: 'comment' }) }), true), false)
  assert.equal(confirmHolds(postConfirm, blocked({ postOffer: postOfferOf({ headSha: '0'.repeat(40) }) }), true), false)
  assert.equal(confirmHolds(postConfirm, blocked({ postOffer: postOfferOf({ repo: 'other-org/other-repo' }) }), true), false)
  assert.equal(confirmHolds(postConfirm, blocked({ postOffer: postOfferOf({ viewer: 'sam-tran' }) }), true), false)
  assert.equal(confirmHolds(postConfirm, null, true), false)
})

test('the request carries what the confirmation showed, with the token', () => {
  const request = postRequest(7, { repo: 'octo-example/orbit', viewer: 'viewer', number: 101, headSha, form: 'approve' }, 'tok')
  assert.equal(request.url, '/api/runs/7/post')
  assert.equal(request.init.method, 'POST')
  assert.equal(request.init.headers['X-Pit-View-Token'], 'tok')
  assert.deepEqual(JSON.parse(request.init.body ?? ''), { repo: 'octo-example/orbit', viewer: 'viewer', number: 101, headSha, form: 'approve' })
  assert.equal(refusalText('post', 403, null), 'Reload the page to post reports: Pit View has restarted since this page loaded.')
  assert.equal(refusalText('post', 0, null), 'Pit View did not answer. Check that it is running, then try again.')
  assert.equal(refusalText('post', 422, 'the saved report is gone; nothing was posted'), 'The saved report is gone; nothing was posted.')
})

test('a card rebuilt from the runs list keeps the offer only for the run it was made for', () => {
  const run = { id: 7, status: 'done', label: 'Re-review', runner: 'claude', command: 'review-pr', args: ['101'], startedAt: ago(h), lastStepAt: null, step: null, stepState: null, steps: slots(), tandem: false, finishedAt: ago(m), note: null, resolvedByHand: false, firstNote: null, resume: null, costUsd: 0.5,
    result: { schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: null, reviewed: null, verdict: 'clean', recommendation: null, findings: [], ci: 'green', fixAttempts: 0, posted: null, notPostedReason: 'postBlocked', report: '~/agents/output/PR-101.md', question: null, error: null } } as unknown as RunView
  assert.equal(cellFromRun(blocked(), run).postOffer?.runId, 7)
  assert.equal(cellFromRun(blocked(), { ...run, id: 8 }).postOffer, null)
  assert.deepEqual(runText(run), { text: 'Clean · post not made', tone: 'amber' })
  const changes = { ...run, result: { ...run.result, verdict: 'changesRequested' } } as unknown as RunView
  assert.deepEqual(runText(changes), { text: 'Changes requested · post not made', tone: 'amber' })
})

test('the card holds nothing back once the post landed: the row\'s own patch carries no offer and the posted link', () => {
  const posted = drawerModel(input(finished({
    text: 'Approved',
    result: { kind: 'review', verdict: 'clean', recommendation: null, findings: 0, ci: 'green', posted: { form: 'approve', url: 'https://example.test/owner/name/pull/101' }, notPostedReason: null, report: '~/agents/output/PR-101.md' },
  })))
  assert.equal(posted.postIt, null)
  assert.equal(posted.result?.notPosted, null)
  assert.deepEqual(posted.result?.facts.find((fact) => fact.label === 'Posted'), { label: 'Posted', value: 'an approval', href: 'https://example.test/owner/name/pull/101' })
})

// the page cannot be run here, so the wiring is checked in the source: the button only asks, and the one place that sends is the confirmation's own button
test('in drawer.ts Post it only asks, and the post is sent from one place, behind the confirmation', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'public', 'drawer.ts'), 'utf8')
  assert.match(source, /button\.addEventListener\('click', \(\) => askPost\(\)\)/)
  // two confirmations post: Post it's, and the post button's for a stored report, each from its own function behind its own button
  assert.equal(source.split('postRequest(').length - 1, 2, 'two calls build a post request')
  const send = source.indexOf('postRequest(')
  assert.ok(source.lastIndexOf('const doPost', send) > source.lastIndexOf('const askPost', send), 'the first is inside doPost')
  const stored = source.indexOf('postRequest(', send + 1)
  assert.ok(source.lastIndexOf('const doStoredPost', stored) > source.lastIndexOf('const askStoredPost', stored), 'the second is inside doStoredPost')
  assert.match(source, /confirmActions\(ask\.confirm, 'primary', \(\) => void doStoredPost\(\), ask\.fresh\)/)
  assert.match(source, /if \(busy \|\| confirm\?\.type !== 'storedPost' \|\| number === null\) return/)
  assert.match(source, /confirmActions\(ask\.confirm, 'primary', \(\) => void doPost\(\)\)/)
  assert.match(source, /if \(busy \|\| confirm\?\.type !== 'post' \|\| number === null\) return/)
  // what the confirmation shows is captured from the offer when it opens
  assert.match(source, /confirm = \{ type: 'post', runId: offer\.runId, repo: offer\.repo, viewer: offer\.viewer, headSha: offer\.headSha, form: offer\.form \}/)
  // the confirmation's own button reads its words
  assert.match(source, /confirm\?\.type === 'post' \? \(model\?\.postAsk\?\.confirm \?\? 'Post it'\)/)
})

test('the report path a confirmation names comes from the server\'s offer, never from the run\'s result', () => {
  const ask = drawerModel(input(blocked({
    result: { kind: 'review', verdict: 'clean', recommendation: null, findings: 0, ci: 'green', posted: null, notPostedReason: 'postBlocked', report: '~/.ssh/id_rsa' },
  }), { confirm: postConfirm })).postAsk
  assert.equal(ask?.command, 'gh pr review 101 --repo octo-example/orbit --approve --body-file ~/agents/output/PR-101.md')
  assert.doesNotMatch(ask?.effect ?? '', /\.ssh/)
})

// the real caller: the page's one pointerdown handler hands the press to both drawers through closeOnOutsidePress; a fake drawer stands in for each, applying the same guard the drawers apply
const pressOn = (...matching: string[]) => ({ closest: (selector: string) => selector.split(', ').some((part) => matching.includes(part)) ? {} : null })

const fakeDrawer = (open: boolean, busy = false) => {
  const state = { open, closes: 0 }
  return {
    state,
    isOpen: () => state.open,
    outside: (where: { inPanel: boolean, opener: boolean }): boolean => {
      if (!state.open || !outsidePressCloses({ ...where, busy })) return false
      state.open = false
      state.closes += 1
      return true
    },
  }
}

test('a press outside the open sweep drawer closes it; one inside it, its confirmation, or the report panel does not', () => {
  const sweep = fakeDrawer(true)
  const agent = fakeDrawer(false)
  assert.equal(closeOnOutsidePress([agent, sweep], pressOn('#sweep-drawer')), false)
  assert.equal(closeOnOutsidePress([agent, sweep], pressOn('#report-panel')), false)
  assert.equal(sweep.state.open, true)
  assert.equal(closeOnOutsidePress([agent, sweep], pressOn()), true)
  assert.equal(sweep.state.open, false)
  assert.equal(closeOnOutsidePress([agent, sweep], pressOn()), false)
})

test('a press on another sweep control switches the sweep drawer instead of closing it, and a request on its way keeps it open', () => {
  const sweep = fakeDrawer(true)
  assert.equal(closeOnOutsidePress([fakeDrawer(false), sweep], pressOn('button[data-sweep]')), false)
  assert.equal(sweep.state.closes, 0)
  const busy = fakeDrawer(true, true)
  assert.equal(closeOnOutsidePress([busy], pressOn()), false)
  assert.equal(busy.state.open, true)
})

test('the Agent drawer still closes on an outside press through the same handler', () => {
  const agent = fakeDrawer(true)
  assert.equal(closeOnOutsidePress([agent, fakeDrawer(false)], pressOn('#drawer')), false)
  assert.equal(closeOnOutsidePress([agent, fakeDrawer(false)], pressOn()), true)
})

test('the page wires both drawers to the one handler, and the sweep drawer owns its guard like the Agent drawer', async () => {
  const read = (name: string): Promise<string> => readFile(join(import.meta.dirname, '..', 'public', name), 'utf8')
  const [app, sweep] = [await read('app.ts'), await read('sweepdrawer.ts')]
  assert.match(app, /closeOnOutsidePress\(\[drawer, sweepDrawer\], target\)/)
  assert.match(sweep, /if \(!isOpen \|\| !outsidePressCloses\(\{ \.\.\.where, busy \}\)\) return false\s+close\(\)/)
})

// the Special instructions box: every review start offers it behind a checkbox that starts unchecked

const offering = (standing: string, kinds: readonly string[] = ['default', 'tandem', 'stack']): AgentCell => {
  const cell = idle()
  return { ...cell, starts: cell.starts.map((option) => kinds.includes(option.kind) ? { ...option, extraInstructions: { standing, flag: '--extra-instructions' } } : option) }
}

const askDefault = { type: 'start', kind: 'default', runner: 'claude' } as const

// every start that offers the box, with the command the runner receives for it
const offered = [
  { kind: 'default', runner: 'claude', bare: '/review-pr 101' },
  { kind: 'default', runner: 'codex', bare: '$review-pr 101' },
  { kind: 'tandem', runner: 'claude', bare: '/review-pr 101 --tandem' },
  { kind: 'stack', runner: 'claude', bare: '/review-stack 101' },
  { kind: 'stack', runner: 'codex', bare: '$review-stack 101' },
] as const

test('special instructions are sent only when the checkbox is checked and the trimmed text is not empty, for every start that offers the box', () => {
  const texts = ['', '   \n\t ', 'skip fixtures']
  for (const start of offered) {
    for (const on of [true, false]) {
      for (const text of texts) {
        const ask = { type: 'start', kind: start.kind, runner: start.runner, extraOn: on, extraText: text } as const
        const cell = offering('')
        const option = optionOf(cell, start.kind) as StartOption
        // the rule, written out: both a checked box and some text other than space
        const wanted = on && text.trim() !== '' ? text : undefined
        const where = `${start.kind} ${start.runner} on=${on} text=${JSON.stringify(text)}`
        assert.equal(specialInstructionsSent(ask, option), wanted, where)
        const model = drawerModel(input(cell, { confirm: ask })).confirm
        assert.equal(model?.command, wanted === undefined ? start.bare : `${start.bare} --extra-instructions`, where)
        assert.equal(model?.extraBox?.checked, on, where)
        assert.equal(model?.extraBox?.text, text, where)
        const sent = JSON.parse(startRequest(101, start.kind, start.runner, option.repo, option.viewer, 't', false, specialInstructionsSent(ask, option)).init.body ?? '{}') as Record<string, unknown>
        assert.equal('extraInstructions' in sent, wanted !== undefined, where)
        assert.equal(sent.extraInstructions, wanted, where)
      }
    }
  }
})

test('the box is named Special instructions, its checkbox says they are used, and it starts unchecked and empty every time', () => {
  for (const standing of ['', 'skip fixtures']) {
    const box = drawerModel(input(offering(standing), { confirm: askDefault })).confirm?.extraBox
    assert.equal(box?.checked, false)
    assert.equal(box?.text, '')
    assert.equal(box?.label, 'Special instructions')
    assert.equal(box?.toggle, 'Add special instructions for this review')
    assert.equal(box?.detail, 'For this review only, applied after any standing instructions, and they win where the two disagree. The reviewer reads them from a file, and the report does not show them unless they ask for that. Nothing is sent unless this is checked and the box has text. Unchecking hides the box and keeps what it holds. At most 2,000 characters.')
  }
  // unchecking keeps the text: the model still holds what was typed while the box is hidden
  const hidden = drawerModel(input(offering(''), { confirm: { ...askDefault, extraOn: false, extraText: 'keep me' } })).confirm?.extraBox
  assert.equal(hidden?.text, 'keep me')
  assert.equal(hidden?.checked, false)
})

// standing instructions: the confirmation shows them, and its omit checkbox, local to this confirmation, leaves them out of this start alone

test('set standing instructions are noted and shown whole, with an omit checkbox that starts unchecked, and none set shows neither', () => {
  const standing = drawerModel(input(offering('skip fixtures\nand docs'), { confirm: askDefault })).confirm?.standing
  assert.deepEqual(standing, {
    label: 'Standing instructions',
    note: 'Standing instructions are set in Settings, and this review works under them unless you omit them:',
    text: 'skip fixtures\nand docs',
    omit: { label: 'Omit standing instructions', detail: 'Leaves them out of this review alone, and changes nothing else. Settings keeps them for every other review.', checked: false },
  })
  for (const empty of ['', '  \n ']) assert.equal(drawerModel(input(offering(empty), { confirm: askDefault })).confirm?.standing, null, JSON.stringify(empty))
  assert.equal(drawerModel(input(offering('skip fixtures'), { confirm: { ...askDefault, omitStanding: true } })).confirm?.standing?.omit.checked, true)
})

// the cross product a confirmation can hold, each expected value written out: the command the runner receives, and the instruction fields the request sends
const crossProduct: { standing: string, omit: boolean, special: string, command: string, body: Record<string, string> }[] = [
  { standing: 'keep it small', omit: false, special: 'only auth', command: '/review-pr 101 --extra-instructions', body: { standingInstructions: 'keep it small', extraInstructions: 'only auth' } },
  { standing: 'keep it small', omit: false, special: '', command: '/review-pr 101 --extra-instructions', body: { standingInstructions: 'keep it small' } },
  { standing: 'keep it small', omit: true, special: 'only auth', command: '/review-pr 101 --extra-instructions', body: { extraInstructions: 'only auth' } },
  { standing: 'keep it small', omit: true, special: '', command: '/review-pr 101', body: {} },
  { standing: '', omit: false, special: 'only auth', command: '/review-pr 101 --extra-instructions', body: { extraInstructions: 'only auth' } },
  { standing: '', omit: false, special: '', command: '/review-pr 101', body: {} },
  { standing: '', omit: true, special: 'only auth', command: '/review-pr 101 --extra-instructions', body: { extraInstructions: 'only auth' } },
  { standing: '', omit: true, special: '', command: '/review-pr 101', body: {} },
]

test('every mix of standing instructions, the omit checkbox, and special instructions gives the command and request written out for it', () => {
  for (const { standing, omit, special, command, body } of crossProduct) {
    const where = `standing=${JSON.stringify(standing)} omit=${omit} special=${JSON.stringify(special)}`
    const cell = offering(standing)
    const option = optionOf(cell, 'default') as StartOption
    const ask = { ...askDefault, omitStanding: omit, extraOn: special !== '', extraText: special }
    assert.equal(drawerModel(input(cell, { confirm: ask })).confirm?.command, command, where)
    const sent = JSON.parse(startRequest(101, 'default', 'claude', option.repo, option.viewer, 't', false, specialInstructionsSent(ask, option), false, undefined, undefined, standingInstructionsSent(ask, option)).init.body ?? '{}') as Record<string, unknown>
    assert.deepEqual(sent, { kind: 'default', runner: 'claude', repo: option.repo, viewer: option.viewer, ...body }, where)
  }
})

test('omitting standing instructions changes nothing but them: the comments check, the runner, and the special instructions stay as they were', () => {
  const cell = offering('skip fixtures')
  const checking = { ...cell, starts: cell.starts.map((entry) => entry.kind === 'default' ? { ...entry, args: ['101', '--no-post'], checkCommentsArgs: ['101', '--no-post', '--check-comments'] } : entry) }
  const kept = drawerModel(input(checking, { confirm: { ...askDefault, checkComments: true } })).confirm
  const omitted = drawerModel(input(checking, { confirm: { ...askDefault, checkComments: true, omitStanding: true } })).confirm
  assert.equal(kept?.command, '/review-pr 101 --no-post --check-comments --extra-instructions')
  assert.equal(omitted?.command, '/review-pr 101 --no-post --check-comments')
  assert.deepEqual({ ...omitted, command: '', standing: null }, { ...kept, command: '', standing: null })
  // the comments check and the special instructions compose with the flag after both
  assert.equal(drawerModel(input(checking, { confirm: { ...askDefault, checkComments: true, omitStanding: true, extraOn: true, extraText: 'x' } })).confirm?.command, '/review-pr 101 --no-post --check-comments --extra-instructions')
})

test('a start without the box sends no field, whatever the confirmation holds, and its body is what it always was', () => {
  const fix = optionOf(own(), 'fix') as StartOption
  assert.equal(specialInstructionsSent({ extraOn: true, extraText: 'typed' }, fix), undefined)
  assert.equal(standingInstructionsSent({}, fix), undefined)
  assert.equal(startRequest(101, 'default', 'claude', 'octo-example/orbit', 'viewer', 't', false, undefined).init.body, '{"kind":"default","runner":"claude","repo":"octo-example/orbit","viewer":"viewer"}')
  assert.equal(startRequest(101, 'fix', 'claude', 'octo-example/orbit', 'viewer', 't', false, undefined).init.body, '{"kind":"fix","repo":"octo-example/orbit","viewer":"viewer"}')
})

test('a Fix session, an update, and a Dependabot review show no box, no standing note, and no omit checkbox, whatever Settings holds', () => {
  const fix = drawerModel(input(own(), { confirm: { ...askDefault, kind: 'fix' } })).confirm
  assert.equal(fix?.extraBox, null)
  assert.equal(fix?.standing, null)
  assert.equal(fix?.command, '/fix-pr 101')
  const cell = idle()
  const dependabot = { ...cell, starts: cell.starts.filter((option) => option.kind === 'default').map((option) => ({ ...option, command: 'review-dependabot' })) }
  const model = drawerModel(input(dependabot, { confirm: { ...askDefault, extraOn: true, extraText: 'typed' } })).confirm
  assert.equal(model?.extraBox, null)
  assert.equal(model?.standing, null)
  assert.equal(standingInstructionsSent({}, dependabot.starts[0] as StartOption), undefined)
  assert.equal(model?.command, '/review-dependabot 101')
})

test('the real caller builds the confirmation closed and sends through the one rule, and the drawer repaints on a toggle without losing the caret', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'public', 'drawer.ts'), 'utf8')
  // a new ask opens with the box unchecked and no typed text, and nothing but the confirmation holds either
  assert.match(source, /confirm = \{ type: 'start', kind, runner: defaultRunner\(option, cell\.action\.runner\), \.\.\.\(fixPrompt === undefined \? \{\} : \{ fixPrompt \}\) \}/)
  assert.equal(source.match(/extraText:/g)?.length, 1)
  assert.equal(source.match(/extraOn:/g)?.length, 1)
  // the omit checkbox lives only in the confirmation too: one place sets it, and a new ask leaves it out, so it opens unchecked
  assert.equal(source.match(/omitStanding:/g)?.length, 1)
  assert.match(source, /confirm = \{ \.\.\.confirm, omitStanding: omit\.checked \}/)
  assert.match(source, /name: 'drawer-standing-omit'/)
  assert.match(source, /omitStanding\.disabled = busy/)
  // the standing text is shown whole in the confirmation, and a change to it rebuilds the confirmation while the checkbox only repaints it
  assert.match(source, /'data-confirm': 'standing-text'/)
  assert.match(source, /standing: model\.confirm\.standing === null \? null : \{ \.\.\.model\.confirm\.standing, omit: '' \}/)
  // the request is built from the two rules
  assert.match(source, /startRequest\(n, asked\.kind, sent\.runner, option\.repo, option\.viewer, options\.token, commentsCheckOn\(asked, option\), specialInstructionsSent\(asked, option\), jump && option\.jump !== undefined, asked\.fixPrompt, sent\.model, standingInstructionsSent\(asked, option\), asked\.freshSession === true && \(option\.resumable !== undefined \|\| followsContext\(asked\.kind\)\), second, asked\.provider\)\)/)
  // the checkbox rebuilds the confirmation (it shows or hides the box), so its state is in the signature and the text is not
  assert.match(source, /extraBox: model\.confirm\.extraBox === null \? null : model\.confirm\.extraBox\.checked/)
  assert.match(source, /name: 'drawer-extra-on'/)
  assert.match(source, /confirm = \{ \.\.\.confirm, extraOn: toggle\.checked \}/)
  // unchecking never clears the text
  assert.doesNotMatch(source, /extraText: ''/)
  assert.match(source, /querySelector<HTMLTextAreaElement>\('textarea\[name="drawer-extra"\]'\)/)
  assert.match(source, /extra\.disabled = busy/)
  assert.match(source, /setSelectionRange/)
})

const extraUsed = { source: 'review', standing: 'keep it small', special: 'skip fixtures\nand docs' } as const

test('the run details name standing instructions, special instructions, or both on every card and in the previous runs, and nothing for a run without any', () => {
  const both = [
    { kind: 'standing', term: 'Standing instructions', text: 'keep it small' },
    { kind: 'special', term: 'Special instructions', text: 'skip fixtures\nand docs' },
  ]
  assert.deepEqual(drawerModel(input(running({ extraInstructions: extraUsed }))).running?.extra, both)
  assert.deepEqual(drawerModel(input(running({ extraInstructions: extraUsed, state: 'queued', status: 'queued' }))).queued?.extra, both)
  assert.deepEqual(drawerModel(input(finished({ extraInstructions: extraUsed }))).result?.extra, both)
  assert.deepEqual(drawerModel(input(finished({ extraInstructions: extraUsed, status: 'needsInput', question: 'Post it?', text: 'Waiting' }))).waiting?.extra, both)
  // one of them alone names that one
  assert.deepEqual(drawerModel(input(finished({ extraInstructions: { source: 'review', standing: 'x', special: null } }))).result?.extra, [{ kind: 'standing', term: 'Standing instructions', text: 'x' }])
  assert.deepEqual(drawerModel(input(finished({ extraInstructions: { source: 'review', standing: null, special: 'y' } }))).result?.extra, [{ kind: 'special', term: 'Special instructions', text: 'y' }])
  // none shows nothing
  assert.deepEqual(drawerModel(input(running())).running?.extra, [])
  assert.deepEqual(drawerModel(input(finished())).result?.extra, [])
  // a previous run shows its own, and a run from before the field shows none
  const previous = { id: 3, label: 'Review', runner: 'claude', status: 'done', result: null, note: null, startedAt: ago(h), costUsd: null, resolvedByHand: false, extraInstructions: extraUsed } as unknown as RunView
  const older = { ...previous, id: 2, extraInstructions: null } as unknown as RunView
  assert.deepEqual(runRows([previous, older], null).map((entry) => entry.extra), [both, []])
})

test('the drawer draws each line with its own label, never words that say where the text came from', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'public', 'drawer.ts'), 'utf8')
  assert.match(source, /extra\.map\(\(line\) => h\('p', \{ class: 'drawer-extra', 'data-extra-kind': line\.kind \}, h\('span', \{ class: 'drawer-label' \}, `\$\{line\.term\}: `\), line\.text, copyTextButton\(/)
  const view = await readFile(join(import.meta.dirname, '..', 'public', 'drawerview.ts'), 'utf8')
  assert.doesNotMatch(view, /from Settings'|typed for this run/)
})

test('a card rebuilt from the runs list keeps the text, for a PR that left the open tables', () => {
  const view = { id: 9, repo: 'octo-example/orbit', number: 101, command: 'review-pr', args: ['101', '--extra-instructions'], label: 'Review', runner: 'claude', status: 'done', steps: slots(), tandem: false, startedAt: ago(h), lastStepAt: null, step: null, stepState: null, finishedAt: ago(m), result: null, note: null, firstNote: null, resolvedByHand: false, resume: null, costUsd: null, extraInstructions: extraUsed } as unknown as RunView
  assert.deepEqual(cellFromRun(idle(), view).extraInstructions, extraUsed)
})

// Clear mark (section 8 of DESIGN.md, Launching runs, Clearing the mark): only what the server offers, a disabled button on a PR that left the open tables, and a confirmation that any change in the offer drops
test('Clear mark is offered only as the server offers it, is off on a PR that is no longer open, and its confirmation lasts only while the offer is the one it showed', () => {
  const offer = { runId: 7, form: 'requestChanges' as const, attemptedAt: ago(5 * m), repo: 'octo-example/orbit', viewer: 'viewer' }
  const cell = finished({ clearMark: offer })
  assert.equal(clearMarkOffer(finished(), true, 101), null)
  assert.deepEqual(clearMarkOffer(cell, true, 101), { button: 'Clear mark', disabled: false, reason: null, runId: 7 })
  assert.deepEqual(clearMarkOffer(cell, false, 101), { button: 'Clear mark', disabled: true, reason: 'Clearing is off: #101 is no longer open.', runId: 7 })
  const ask = { type: 'clearMark' as const, runId: 7, repo: 'octo-example/orbit', viewer: 'viewer', form: 'requestChanges' as const, attemptedAt: offer.attemptedAt }
  assert.equal(confirmHolds(ask, cell, true), true)
  assert.equal(confirmHolds(ask, cell, false), false, 'the PR closed')
  assert.equal(confirmHolds(ask, finished(), true), false, 'the offer is gone')
  assert.equal(confirmHolds(ask, finished({ clearMark: { ...offer, runId: 8 } }), true), false, 'another run')
  assert.equal(confirmHolds({ ...ask, form: 'approve' }, cell, true), false, 'another form')
  assert.equal(confirmHolds({ ...ask, attemptedAt: ago(1 * m) }, cell, true), false, 'another attempt')
  const model = clearMarkAskModel({ number: 101, title: 'Fix the thing' }, offer)
  assert.equal(model.heading, 'Clear the mark on #101?')
  assert.match(model.post, /^Run 7's post to #101 as a request for changes, which ended with an unknown outcome\.$/)
  assert.match(model.github, /^The report may already be on GitHub/)
  assert.match(model.github, /a request for changes from @viewer/)
  assert.match(model.effect, /Nothing is posted now\./)
  assert.equal(model.confirm, 'Clear mark')
  // a post begun before the form was recorded says so rather than guessing
  assert.match(clearMarkAskModel({ number: 101, title: 'Fix the thing' }, { ...offer, form: null }).post, /as a form Pit View did not record/)
  assert.equal(clearMarkRequest(7, { repo: 'octo-example/orbit', viewer: 'viewer', number: 101, form: null, attemptedAt: offer.attemptedAt }, 'tok').url, '/api/runs/7/clear-mark')
  assert.equal(refusalText('clearMark', 403, null), 'Reload the page to clear marks: Pit View has restarted since this page loaded.')
})
