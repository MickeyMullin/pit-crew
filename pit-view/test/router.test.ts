// test/router.test.ts
// the fix router (section 15 of DESIGN.md): what it starts, what it leaves alone and why, when it needs the owner, and what its log says of each. Every PR, run, and report is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../src/cache.ts'
import { LaunchError } from '../src/launcher.ts'
import type { RunResultJson } from '../src/launcher.ts'
import { fixResult, relevancyResult, reviewResult, updateResult } from './helpers.ts'
import { changeRequest, check, head1, head2, head3, quietPr, report, repo, routerWorld, withChecks } from './router-world.ts'

// a Fix CI session's result has a fix's fields but its own schema
const fixCiResult = (patch: Record<string, unknown> = {}): Record<string, unknown> => fixResult({ schema: 'pit-crew/fix-ci-result@1', command: 'fix-ci', ...patch })
const json = (value: Record<string, unknown>): RunResultJson => value as unknown as RunResultJson

test('a conflict is routed to update-pr on the head shown, and a self-review of an older head is ignored', async (t) => {
  const w = await routerWorld(t)
  w.put(await quietPr(201, { mergeable: 'CONFLICTING' }))
  w.reports.set(201, report(head2, ['P1']))
  await w.pass()
  assert.deepEqual(w.commands(), [`update-pr 201 --head=${head1}`])
  assert.equal(w.asked[0]!.actor, 'router')
  assert.deepEqual(w.states(201), [['conflict', 'routed', null]])
  assert.deepEqual(w.lines(201), [['conflict', 'detected', null, null, null], ['conflict', 'routed', null, 'resume', 1]])
  assert.deepEqual(w.watching.map(({ run, timeoutMs }) => [run.id, timeoutMs]), [[1, 30 * 60_000]], 'the run is a job on the conductor')
})

test('each kind has its own command, taken one at a time in order, and a PR of somebody else is never touched', async (t) => {
  const w = await routerWorld(t)
  const pr = withChecks(await quietPr(202, { mergeable: 'CONFLICTING', reviewDecision: 'CHANGES_REQUESTED', latestReviews: { nodes: [changeRequest(9, head1)] } } as never), [check('unit', 'FAILURE')])
  w.put(pr)
  w.put({ ...await quietPr(203, { mergeable: 'CONFLICTING' }), author: { __typename: 'User', login: 'alex-mendez' } } as never)
  w.reports.set(202, report(head1, ['P2', 'P3']))
  await w.pass()
  for (let expected = 2; expected <= 4; expected++) {
    // a run that ends well and pushed nothing leaves the head, so the next kind is taken on the same one
    await w.end(w.runs.at(-1)!, { status: 'done', result: json((w.runs.at(-1)!.command === 'update-pr' ? updateResult : fixResult)({ pushed: null, notPushedReason: w.runs.at(-1)!.command === 'update-pr' ? 'upToDate' : 'nothingToFix' })) })
    assert.equal(w.runs.length, expected)
  }
  assert.deepEqual(w.commands(), [`update-pr 202 --head=${head1}`, 'fix-pr 202 --source=local', 'fix-pr 202 --source=remote', 'fix-ci 202'])
  assert.deepEqual(w.states(203), [])
  assert.deepEqual(w.refreshed, [202, 202, 202], 'the PR is read from GitHub again after each run, before anything is decided')
})

test('the sixth automatic round on one PR lands in Needs you instead of starting, and the owner\'s Start goes on', async (t) => {
  const w = await routerWorld(t)
  const heads = Array.from({ length: 7 }, (_, index) => String(index + 1).repeat(40))
  w.put(await quietPr(204, { mergeable: 'CONFLICTING', headRefOid: heads[0] }))
  await w.pass()
  for (let round = 1; round <= 5; round++) {
    assert.equal(w.runs.length, round, `round ${round} started`)
    const run = w.runs.at(-1)!
    w.put(await quietPr(204, { mergeable: 'CONFLICTING', headRefOid: heads[round] }))
    await w.end(run, { status: 'done', result: w.pushed(run, heads[round - 1]!, heads[round]!) })
  }
  assert.equal(w.runs.length, 5, 'nothing started a sixth time')
  const capped = w.store.ofPr(repo, 204).at(-1)!
  assert.deepEqual([capped.state, capped.reason, capped.note], ['needsYou', 'cap', 'the PR has had 5 automatic rounds, the most it may have'])
  assert.deepEqual(w.lines(204).at(-1), ['conflict', 'needsYou', 'cap', null, null])
  await w.pass()
  assert.equal(w.runs.length, 5, 'and it stays there')
  assert.equal(w.router.view().needsYou, 1)

  await w.router.start(capped.id)
  assert.equal(w.runs.length, 6)
  assert.equal(w.asked.at(-1)!.actor, 'page')
  assert.deepEqual(w.lines(204).at(-1), ['conflict', 'started', null, 'resume', 6])
  assert.equal(w.store.rounds(repo, 204).rounds, 0, 'the rounds are counted afresh from the owner\'s Start')
})

test('with the switch off nothing starts, not a mark-ready either, and detection still shows; turned on, the same record starts', async (t) => {
  const w = await routerWorld(t, { router: { enabled: false } })
  w.put(await quietPr(205, { mergeable: 'CONFLICTING' }))
  w.put(await quietPr(206, { isDraft: true }))
  w.reports.set(206, report(head1, [], { body: '- Merge recommendation: approve\n' }))
  await w.pass()
  await w.pass()
  assert.deepEqual([w.asked.length, w.ready.length, w.runs.length], [0, 0, 0])
  const view = w.router.view()
  assert.equal(view.enabled, false)
  assert.deepEqual(view.items.map((item) => [item.number, item.kind, item.state, item.seen, item.canStart]), [[205, 'conflict', 'open', 'it conflicts with main', true]])
  assert.deepEqual(w.lines(205), [['conflict', 'detected', null, null, null], ['conflict', 'skipped', 'switchOff', null, null]])
  assert.equal(w.store.entries(repo, 14).find((entry) => entry.reason === 'switchOff')?.count, 2, 'a skip that repeats is one line')

  w.config.current = { ...w.config.current, router: { enabled: true } }
  await w.pass()
  assert.deepEqual([w.commands(), w.ready], [[`update-pr 205 --head=${head1}`], [206]])
})

test('a config that says nothing routes only where the instance does by default', async (t) => {
  for (const onByDefault of [true, false]) {
    const w = await routerWorld(t, { router: null, onByDefault })
    w.put(await quietPr(207, { mergeable: 'CONFLICTING' }))
    await w.pass()
    assert.equal(w.asked.length, onByDefault ? 1 : 0)
  }
})

test('a policy of ask waits in Needs you for the owner\'s Start, off is left alone, and a change of policy is followed', async (t) => {
  const w = await routerWorld(t, { router: { enabled: true, policies: { conflict: 'ask', ci: 'off' } } })
  w.put(withChecks(await quietPr(208, { mergeable: 'CONFLICTING' }), [check('unit', 'FAILURE')]))
  await w.pass()
  assert.deepEqual(w.states(208), [['conflict', 'needsYou', 'ask'], ['ci', 'skipped', 'off']])
  assert.equal(w.asked.length, 0)
  w.config.current = { ...w.config.current, router: { enabled: true, policies: { conflict: 'ask' } } }
  await w.pass()
  assert.deepEqual(w.commands(), ['fix-ci 208'])
  assert.deepEqual(w.states(208), [['conflict', 'needsYou', 'ask'], ['ci', 'routed', null]])
  await assert.rejects(w.router.start(999), /no such record/)
})

test('every end of a routed run is settled and logged with its run and context mode: fixed, failed twice, stopped by the owner, stopped by the router', async (t) => {
  const w = await routerWorld(t)
  w.put(await quietPr(209, { mergeable: 'CONFLICTING' }))
  await w.pass()
  await w.end(w.runs[0]!, { status: 'failed', note: 'noResult' })
  assert.equal(w.runs.length, 2, 'a first failure is tried once more')
  await w.end(w.runs[1]!, { status: 'done', result: json(updateResult({ pushed: null, notPushedReason: 'checksFailed' })) })
  assert.equal(w.runs.length, 2, 'a second needs the owner')
  assert.deepEqual(w.states(209), [['conflict', 'needsYou', 'failed']])
  assert.equal(w.store.ofPr(repo, 209)[0]!.note, 'its checks failed, so it pushed nothing')
  assert.deepEqual(w.lines(209), [
    ['conflict', 'detected', null, null, null],
    ['conflict', 'routed', null, 'resume', 1], ['conflict', 'failed', null, 'resume', 1],
    ['conflict', 'routed', null, 'resume', 2], ['conflict', 'failed', null, 'resume', 2], ['conflict', 'needsYou', 'failed', 'resume', 2],
  ])
  assert.equal(w.store.rounds(repo, 209).rounds, 2, 'both runs were rounds')

  w.put(await quietPr(210, { mergeable: 'CONFLICTING' }))
  await w.pass()
  await w.end(w.runs.at(-1)!, { status: 'stopped' })
  await w.pass()
  assert.deepEqual([w.states(210), w.lines(210).at(-1)], [[['conflict', 'skipped', 'stopped']], ['conflict', 'stopped', null, 'resume', 3]], 'the owner\'s Stop holds')

  w.put(await quietPr(211, { mergeable: 'CONFLICTING' }))
  await w.pass()
  w.watching.at(-1)!.giveUp('it ran past 30 minutes')
  await w.end(w.runs.at(-1)!, { status: 'stopped' })
  assert.equal(w.runs.length, 5, 'one the router itself ended is a failure, tried once more')
  assert.equal(w.store.entries(repo, 14).find((entry) => entry.number === 211 && entry.decision === 'failed')?.note, 'it ran past 30 minutes')

  await w.end(w.runs.at(-1)!, { status: 'done', result: json(updateResult({ head: { sha: head1 }, pushed: { branch: 'x', head: head2, forced: true } })) })
  assert.deepEqual([w.states(211), w.lines(211).at(-1)], [[['conflict', 'fixed', null]], ['conflict', 'fixed', null, 'resume', 5]])
})

test('nothing starts from a PR read before a run pushed it', async (t) => {
  const w = await routerWorld(t)
  w.put(withChecks(await quietPr(212, { mergeable: 'CONFLICTING' }), [check('unit', 'FAILURE')]))
  await w.pass()
  const entry = w.prs.get(212)!
  const { readAt } = entry
  const run = w.runs[0]!
  w.time.advance(60_000)
  Object.assign(run, { status: 'done', finishedAt: new Date(w.time.clock.now()).toISOString(), result: w.pushed(run, head1, head2) })
  entry.readAt = readAt
  await w.router.check()
  assert.equal(w.runs.length, 1, 'the checks shown are the old head\'s')
  assert.deepEqual(w.lines(212).at(-1), ['ci', 'skipped', 'stale', null, null])
})

test('only so many fixes run at once, and the next starts when one ends', async (t) => {
  const w = await routerWorld(t, { router: { enabled: true, maxRunning: 1 } })
  for (const number of [213, 214]) w.put(await quietPr(number, { mergeable: 'CONFLICTING' }))
  await w.pass()
  assert.deepEqual(w.runs.map((run) => run.number), [213])
  assert.deepEqual(w.lines(214).at(-1), ['conflict', 'skipped', 'atCapacity', null, null])
  await w.end(w.runs[0]!, { status: 'stopped' })
  assert.deepEqual(w.runs.map((run) => run.number), [213, 214])
})

test('an approved PR with only P3 findings is not pushed to and offers a new PR; a P2 among them is routed', async (t) => {
  const w = await routerWorld(t)
  w.put(await quietPr(215, { reviewDecision: 'APPROVED' }))
  w.put(await quietPr(216, { reviewDecision: 'APPROVED' }))
  w.reports.set(215, report(head1, ['P3', 'P3']))
  w.reports.set(216, report(head1, ['P2', 'P3']))
  await w.pass()
  assert.deepEqual(w.commands(), ['fix-pr 216 --source=local'])
  assert.deepEqual(w.states(215), [['selfReview', 'skipped', 'approvedP3']])
  const [offered, routed] = w.router.view().items
  assert.deepEqual(offered!.newPr, { branch: 'feature/invented-215-p3', base: 'main', findings: ['Invented finding 1', 'Invented finding 2'], omitted: 0 })
  assert.deepEqual([routed!.approved, routed!.newPr], [true, null], 'the card can say the approval goes with the push')

  await w.router.start(offered!.id)
  assert.equal(w.asked.length, 1, 'nothing went to the PR\'s own branch')
  assert.deepEqual([w.newPrs[0]!.branch, w.newPrs[0]!.head, w.newPrs[0]!.base], ['feature/invented-215-p3', head1, 'main'])
  assert.match(String(w.newPrs[0]!.requests), /1\. Invented finding 1\n2\. Invented finding 2/)
  assert.deepEqual(w.lines(215).at(-1), ['selfReview', 'started', null, 'fresh', 2])
})

test('a draft its current self-review recommends to approve is marked ready once, P3 findings and all; not on an older head, a higher finding, a conflict, or failing CI', async (t) => {
  const w = await routerWorld(t, { router: { enabled: true, policies: { selfReview: 'off', conflict: 'off', ci: 'off' } } })
  const approve = '- Merge recommendation: approve.\n'
  const draft = (number: number, patch = {}) => quietPr(number, { isDraft: true, ...patch })
  w.put(await draft(217))
  w.reports.set(217, report(head1, ['P3'], { body: approve }))
  w.put(await draft(218))
  w.reports.set(218, report(head2, [], { body: approve }))
  w.put(await draft(219))
  w.reports.set(219, report(head1, ['P2'], { body: approve }))
  w.put(await draft(220, { mergeable: 'CONFLICTING' }))
  w.reports.set(220, report(head1, [], { body: approve }))
  w.put(withChecks(await draft(221), [check('unit', 'FAILURE')]))
  w.reports.set(221, report(head1, [], { body: approve }))
  w.put(await draft(222))
  w.reports.set(222, report(head1, [], { body: '- Merge recommendation: fix before merge\n' }))
  w.put(await quietPr(223))
  w.reports.set(223, report(head1, [], { body: approve }))
  await w.pass()
  await w.pass()
  assert.deepEqual(w.ready, [217], 'a draft the owner makes of it again on this head stays one')
  assert.deepEqual(w.store.entries(repo, 14).filter((entry) => entry.decision === 'markedReady').map((entry) => [entry.kind, entry.number, entry.count]), [['markReady', 217, 1]])

  w.config.current = { ...w.config.current, router: { ...w.config.current.router, markReady: false } }
  w.put(await draft(224))
  w.reports.set(224, report(head1, [], { body: approve }))
  await w.pass()
  assert.deepEqual(w.ready, [217])
})

test('a gh pr ready GitHub refuses is tried three times on one head and no more', async (t) => {
  const w = await routerWorld(t)
  w.world.readyRefusal = new Error('GitHub said no')
  w.put(await quietPr(225, { isDraft: true }))
  w.reports.set(225, report(head1, [], { body: 'Merge recommendation: approve\n' }))
  for (let passes = 0; passes < 5; passes++) await w.pass()
  const line = w.store.entries(repo, 14).find((entry) => entry.number === 225)!
  assert.deepEqual([line.decision, line.note, line.count], ['failed', 'GitHub said no', 3])
})

test('a routed session\'s question becomes a Needs you record, holds the PR\'s other fixes, and the answer goes back to it as its own command', async (t) => {
  const w = await routerWorld(t)
  w.put(withChecks(await quietPr(226, { mergeable: 'CONFLICTING' }), [check('unit', 'FAILURE')]))
  await w.pass()
  await w.end(w.runs[0]!, { status: 'needsInput', result: json(updateResult({ status: 'needsInput', head: { sha: head1 }, pushed: null, notPushedReason: 'awaitingAnswer', question: 'Keep the invented flag?' })) })
  const [asked] = w.router.view().items
  assert.deepEqual([asked!.state, asked!.reason, asked!.question, asked!.canReply, asked!.canStart], ['needsYou', 'question', 'Keep the invented flag?', true, false])
  assert.equal(w.runs.length, 1, 'CI is not fixed over the question')
  assert.deepEqual(w.lines(226).at(-1), ['ci', 'skipped', 'question', null, null])

  await assert.rejects(w.router.reply(asked!.id, '  '), /empty/)
  await assert.rejects(w.router.start(asked!.id), /send the answer/)
  await w.router.reply(asked!.id, 'Yes, keep it.')
  const sent = w.asked.at(-1)!
  assert.equal([sent.request.command, ...sent.request.args].join(' '), `update-pr 226 --head=${head1}`)
  assert.deepEqual(sent.request.answer, { question: 'Keep the invented flag?', reply: 'Yes, keep it.', sessionKey: 'claude:session-1' })
  assert.deepEqual(w.states(226)[0], ['conflict', 'routed', null])
  assert.ok(w.lines(226).some(([, decision, , , runId]) => decision === 'replied' && runId === 1))
})

test('a routed session\'s question outlives what it was fixing: a conflict gone and CI green again on the same head leave it, its reply box, and its way back', async (t) => {
  const w = await routerWorld(t)
  const asks = (patch: Record<string, unknown>) => json({ ...patch, status: 'needsInput', head: { sha: head1 }, pushed: null, notPushedReason: 'awaitingAnswer', question: 'Keep the invented flag?' })
  w.put(await quietPr(301, { mergeable: 'CONFLICTING' }))
  w.put(withChecks(await quietPr(302), [check('unit', 'FAILURE')]))
  await w.pass()
  const [conflict, ci] = [w.runs.find((run) => run.number === 301)!, w.runs.find((run) => run.number === 302)!]
  await w.end(conflict, { status: 'needsInput', result: asks(updateResult()) })
  await w.end(ci, { status: 'needsInput', result: asks(fixCiResult()) })
  // what each was fixing is over, with no push
  for (const number of [301, 302]) w.put(await quietPr(number))
  await w.pass()
  await w.pass()
  for (const [number, kind, run] of [[301, 'conflict', conflict], [302, 'ci', ci]] as const) {
    assert.deepEqual(w.states(number), [[kind, 'needsYou', 'question']])
    const item = w.router.view().items.find((entry) => entry.number === number)!
    assert.deepEqual([item.canReply, item.question], [true, 'Keep the invented flag?'])
    await w.router.reply(item.id, 'Yes, keep it.')
    assert.deepEqual([w.asked.at(-1)!.request.command, w.asked.at(-1)!.request.answer!.sessionKey], [run.command, `claude:${run.sessionId}`])
    await w.end(w.runs.at(-1)!, { status: 'done', result: json(number === 301 ? updateResult({ head: { sha: head1 }, pushed: null, notPushedReason: 'upToDate' }) : fixCiResult({ head: { sha: head1 }, pushed: null, notPushedReason: 'nothingToFix' })) })
    assert.deepEqual(w.states(number), [[kind, 'fixed', null]])
  }
  // and it still closes when the PR moves on without the answer
  w.put(await quietPr(303, { mergeable: 'CONFLICTING' }))
  await w.pass()
  await w.end(w.runs.at(-1)!, { status: 'needsInput', result: asks(updateResult()) })
  w.put(await quietPr(303, { headRefOid: head2 }))
  await w.pass()
  assert.deepEqual(w.states(303), [['conflict', 'gone', null]])
})

test('a question from any other command is a Needs you record too: a review of each kind and a relevancy check, each answered by its own command in its own session, whatever ran after it', async (t) => {
  const w = await routerWorld(t)
  const commands = [['review-pr', 'Self-review', reviewResult], ['review-stack', 'Stack review', reviewResult], ['relevancy-pr', 'Relevancy check', relevancyResult]] as const
  for (const [index, [command, label, result]] of commands.entries()) {
    const number = 310 + index
    w.put(withChecks(await quietPr(number), [check('unit', 'FAILURE')]))
    const asking = w.run(number, { command, label, status: 'needsInput', args: [String(number), '--no-post'], result: json(result({ status: 'needsInput', ...(command === 'relevancy-pr' ? { head: { sha: head1 } } : { reviewed: { kind: 'commit', sha: head1 } }), question: `Which base, ${command}?` })) })
    await w.pass()
    const item = w.router.view().items.find((entry) => entry.number === number && entry.kind === 'question')!
    assert.deepEqual([item.state, item.reason, item.question, item.canReply, item.canStart], ['needsYou', 'question', `Which base, ${command}?`, true, false])
    assert.equal(w.runs.filter((run) => run.number === number).length, 1, 'its CI fix waits for the answer')
    await w.router.reply(item.id, 'Main.')
    assert.deepEqual(w.answered.at(-1), { run: asking.id, answer: { question: `Which base, ${command}?`, reply: 'Main.', sessionKey: `claude:${asking.sessionId}` }, head: head1 })
    const answering = w.runs.at(-1)!
    assert.deepEqual(w.lines(number).filter(([kind]) => kind === 'question'), [['question', 'needsYou', 'question', null, asking.id], ['question', 'replied', null, null, asking.id], ['question', 'started', null, 'resume', answering.id]])
    assert.ok(w.watching.every(({ run }) => run.id !== answering.id), 'a review keeps its own time limits')
    await w.end(answering, { status: 'done', result: json(result({ status: 'done', question: null })) })
    assert.deepEqual(w.store.ofPr(repo, number).find((record) => record.kind === 'question')!.state, 'fixed')
    assert.equal(w.asked.at(-1)!.request.command, 'fix-ci', 'and the PR\'s fix goes on')
    await w.end(w.runs.at(-1)!, { status: 'stopped' })
  }
})

test('a review\'s question and a fix\'s stand beside each other; one of an older head, or with a newer run of its command, is not asked', async (t) => {
  const w = await routerWorld(t)
  const review = (number: number, sha: string, patch: Record<string, unknown> = {}) => w.run(number, { command: 'review-pr', label: 'Self-review', status: 'needsInput', result: json(reviewResult({ status: 'needsInput', reviewed: { kind: 'commit', sha }, question: 'Review question?' })), ...patch })
  for (const number of [320, 321, 322]) w.put(await quietPr(number))
  w.run(320, { status: 'needsInput', result: json(fixResult({ status: 'needsInput', head: { sha: head1 }, pushed: null, notPushedReason: 'awaitingAnswer', question: 'Fix question?' })) })
  review(320, head1)
  review(321, head2)
  review(322, head1)
  review(322, head1, { status: 'done', result: json(reviewResult({ reviewed: { kind: 'commit', sha: head1 } })) })
  await w.pass()
  await w.pass()
  assert.deepEqual(w.router.view().items.map((item) => [item.number, item.question]), [[320, 'Fix question?'], [320, 'Review question?']])
  assert.equal(w.router.view().needsYou, 1)
})

test('an answer to a review that waits in the review queue, or whose server stopped before it was recorded, is followed to its end', async (t) => {
  const w = await routerWorld(t)
  w.put(await quietPr(330))
  const asking = w.run(330, { command: 'review-pr', label: 'Self-review', status: 'needsInput', result: json(reviewResult({ status: 'needsInput', reviewed: null, question: 'Which base?' })) })
  await w.pass()
  w.world.queues = true
  const [record] = w.store.ofPr(repo, 330)
  await w.router.reply(record!.id, 'Main.')
  const queued = w.runs.at(-1)!
  assert.deepEqual([w.store.get(record!.id)!.state, w.router.view().running], ['routed', 0], 'a review is no fix, so it takes no fix\'s place')
  // as a server that stopped between the start and its record leaves it
  w.store.update(record!.id, { runId: null })
  const again = w.make()
  await again.recover()
  assert.equal(w.store.get(record!.id)!.runId, queued.id)
  // and with no run made, the question stands for the run that asked
  w.runs.pop()
  w.store.update(record!.id, { runId: null })
  await again.recover()
  const after = w.store.get(record!.id)!
  assert.deepEqual([after.state, after.reason, after.runId], ['needsYou', 'question', asking.id])
})

test('an answer whose run fails, is stopped, or could not push leaves the question to be answered again, for a review, a relevancy check, a fix by hand, and a routed fix alike', async (t) => {
  const w = await routerWorld(t)
  const cases = [
    ['review-pr', (patch: Record<string, unknown>) => reviewResult({ reviewed: { kind: 'commit', sha: head1 }, ...patch })],
    ['relevancy-pr', (patch: Record<string, unknown>) => relevancyResult({ head: { sha: head1 }, ...patch })],
    ['fix-pr', (patch: Record<string, unknown>) => fixResult({ head: { sha: head1 }, pushed: null, ...patch })],
    ['update-pr', (patch: Record<string, unknown>) => updateResult({ head: { sha: head1 }, pushed: null, ...patch })],
  ] as const
  for (const [index, [command, result]] of cases.entries()) {
    const number = 340 + index
    const routed = command === 'update-pr'
    w.put(await quietPr(number, routed ? { mergeable: 'CONFLICTING' } : {}))
    if (!routed) w.run(number, { command, args: [String(number)], status: 'needsInput', result: json(result({ status: 'needsInput', question: 'Which one?' })) })
    await w.pass()
    const asking = w.runs.at(-1)!
    if (routed) await w.end(asking, { status: 'needsInput', result: json(result({ status: 'needsInput', question: 'Which one?' })) })
    const card = () => w.router.view().items.find((item) => item.number === number)!
    const { id } = card()
    const ends: [Partial<Run>, RegExp, string][] = [
      [{ status: 'failed', note: 'noResult: exit 1' }, /run your answer started failed: noResult: exit 1; answer again/, 'failed'],
      [{ status: 'stopped' }, /you stopped the run your answer started/, 'stopped'],
      ...(routed || command === 'fix-pr' ? [[{ status: 'done', result: json(result({ status: 'done', notPushedReason: 'checksFailed' })) }, /its checks failed/, 'failed']] as [Partial<Run>, RegExp, string][] : []),
    ]
    for (const [end, words, decision] of ends) {
      await w.router.reply(id, 'The first.')
      const answering = w.runs.at(-1)!
      assert.notEqual(answering.id, asking.id)
      await w.pass()
      assert.equal(w.store.get(id)!.state, 'routed', 'a pass while it runs changes nothing')
      await w.end(answering, end)
      // and it is still there after the next cycles
      await w.pass()
      await w.pass()
      const item = card()
      assert.deepEqual([item.id, item.state, item.reason, item.question, item.canReply, item.runId], [id, 'needsYou', 'question', 'Which one?', true, asking.id], `${command} ${decision}`)
      assert.match(item.note!, words)
      assert.ok(w.lines(number).some((line) => line[1] === decision && line[4] === answering.id), 'the log has the end')
    }
    // the next answer goes to the run that asked, and its good end closes the question
    await w.router.reply(id, 'The second.')
    if (command === 'fix-pr' || routed) assert.deepEqual(w.asked.at(-1)!.request.answer, { question: 'Which one?', reply: 'The second.', sessionKey: `claude:${asking.sessionId}` })
    else assert.deepEqual([w.answered.at(-1)!.run, w.answered.at(-1)!.answer.reply], [asking.id, 'The second.'])
    await w.end(w.runs.at(-1)!, { status: 'done', result: json(result({ status: 'done', question: null, ...(routed ? { notPushedReason: 'upToDate' } : command === 'fix-pr' ? { notPushedReason: 'nothingToFix' } : {}) })) })
    await w.pass()
    assert.equal(w.store.get(id)!.state, 'fixed')
    assert.equal(w.router.view().items.filter((item) => item.number === number && item.canReply).length, 0)
  }
})

test('an answer whose wait ends undelivered leaves the question standing', async (t) => {
  const w = await routerWorld(t)
  w.put(await quietPr(227))
  w.run(227, { status: 'needsInput', args: ['227', '--source=remote'], result: json(fixResult({ status: 'needsInput', head: { sha: head1 }, pushed: null, notPushedReason: 'awaitingAnswer', question: 'Which invented name?' })) })
  await w.pass()
  const [record] = w.store.ofPr(repo, 227)
  assert.deepEqual([record!.kind, record!.state, record!.question], ['question', 'needsYou', 'Which invented name?'], 'a run started by hand asks here too')
  w.world.busySession = true
  await w.router.reply(record!.id, 'The first one')
  assert.equal(w.router.view().items[0]!.waiting, true)
  w.deliveries.end(w.deliveries.waitingFor(repo, 227)!.id, 'you stopped the wait')
  await w.pass()
  const [after] = w.store.ofPr(repo, 227)
  assert.deepEqual([after!.state, after!.reason, after!.runId, after!.note], ['needsYou', 'question', 1, 'your answer was not delivered: you stopped the wait'])
  w.world.busySession = false
  await w.router.reply(record!.id, 'The first one')
  assert.equal(w.runs.length, 2, 'and it can be answered again')
})

test('a delivery that waits for a busy session is named by the run it becomes, and is one round', async (t) => {
  const w = await routerWorld(t)
  w.world.busySession = true
  w.put(await quietPr(228, { mergeable: 'CONFLICTING' }))
  await w.pass()
  await w.pass()
  assert.deepEqual([w.asked.length, w.store.rounds(repo, 228).rounds], [1, 0])
  const run = w.begin(w.deliveries.waitingFor(repo, 228)!.id)
  w.router.runStarted(run)
  await w.router.idle()
  assert.deepEqual(w.lines(228).slice(1), [['conflict', 'waiting', null, null, null], ['conflict', 'routed', null, 'resume', 1]])
  assert.deepEqual([w.store.rounds(repo, 228).rounds, w.watching.length], [1, 1])
})

test('a wait the owner stops is not started again on that head', async (t) => {
  const w = await routerWorld(t)
  w.world.busySession = true
  w.put(await quietPr(229, { mergeable: 'CONFLICTING' }))
  await w.pass()
  w.deliveries.end(w.deliveries.waitingFor(repo, 229)!.id, 'you stopped the wait')
  await w.pass()
  await w.pass()
  assert.deepEqual([w.states(229), w.asked.length], [[['conflict', 'skipped', 'stopped']], 1])
})

test('a refused start leaves the record open for the next pass', async (t) => {
  const w = await routerWorld(t)
  w.world.refuse = new LaunchError('identityUnknown', 'gh did not answer')
  w.put(await quietPr(230, { mergeable: 'CONFLICTING' }))
  await w.pass()
  assert.deepEqual([w.states(230), w.lines(230).at(-1)], [[['conflict', 'open', null]], ['conflict', 'skipped', 'refused', null, null]])
  assert.equal(w.store.rounds(repo, 230).rounds, 0)
  w.world.refuse = null
  await w.pass()
  assert.equal(w.runs.length, 1)
})

test('a router started again settles what ended meanwhile, watches what still runs, and finds a run named only by its delivery', async (t) => {
  const w = await routerWorld(t)
  for (const number of [231, 232]) w.put(await quietPr(number, { mergeable: 'CONFLICTING' }))
  await w.pass()
  Object.assign(w.runs[0]!, { status: 'done', finishedAt: new Date(w.time.clock.now()).toISOString(), result: w.pushed(w.runs[0]!, head1, head2) })
  // the server stopped after the run was recorded and before the router named it
  const cut = w.store.ofPr(repo, 232)[0]!
  w.store.update(cut.id, { runId: null, deliveryId: null })
  await w.router.close()
  const again = w.make()
  await again.recover()
  assert.deepEqual([w.states(231), w.states(232)], [[['conflict', 'fixed', null]], [['conflict', 'routed', null]]])
  assert.equal(w.store.get(cut.id)!.runId, 2)
  assert.equal(w.watching.at(-1)!.run.id, 2)
  assert.equal(w.asked.length, 2, 'nothing was started twice')
})

test('a fixed condition stays fixed on its head until it has been seen gone; a moved head and a closed PR close their records', async (t) => {
  const w = await routerWorld(t)
  const failing = withChecks(await quietPr(233), [check('unit', 'FAILURE')])
  w.put(failing)
  await w.pass()
  await w.end(w.runs[0]!, { status: 'done', result: json(fixResult({ pushed: null, notPushedReason: 'nothingToFix' })) })
  await w.pass()
  assert.equal(w.runs.length, 1, 'a flaky failure left alone is not fixed again and again')
  w.put(withChecks(failing, [check('unit', 'SUCCESS')]))
  await w.pass()
  w.put(failing)
  await w.pass()
  assert.equal(w.runs.length, 2, 'it failed again after it had passed')
  await w.end(w.runs[1]!, { status: 'stopped' })
  w.put({ ...failing, headRefOid: head3 })
  await w.pass()
  assert.deepEqual(w.states(233), [['ci', 'gone', null], ['ci', 'routed', null]])
  await w.end(w.runs[2]!, { status: 'stopped' })
  w.prs.delete(233)
  await w.pass()
  assert.deepEqual(w.states(233), [['ci', 'gone', null], ['ci', 'gone', null]])
})

test('a dismissed record is left alone and leaves the view; an unknown mergeability decides nothing', async (t) => {
  const w = await routerWorld(t, { router: { enabled: true, policies: { conflict: 'ask' } } })
  w.put(await quietPr(234, { mergeable: 'CONFLICTING' }))
  await w.pass()
  const [item] = w.router.view().items
  w.put(await quietPr(234, { mergeable: 'UNKNOWN' }))
  await w.pass()
  assert.deepEqual(w.states(234), [['conflict', 'needsYou', 'ask']])
  await w.router.dismiss(item!.id)
  w.put(await quietPr(234, { mergeable: 'CONFLICTING' }))
  await w.pass()
  assert.deepEqual([w.states(234), w.router.view().items], [[['conflict', 'skipped', 'dismissed']], []])
})

test('the page is refused a Start on a head that moved, and on a repository that changed', async (t) => {
  const w = await routerWorld(t, { router: { enabled: false } })
  w.put(await quietPr(235, { mergeable: 'CONFLICTING' }))
  await w.pass()
  const [record] = w.store.ofPr(repo, 235)
  w.put(await quietPr(235, { mergeable: 'CONFLICTING', headRefOid: head2 }))
  await assert.rejects(w.router.start(record!.id), /has new commits/)
  w.config.current = { ...w.config.current, repo: 'octo-example/other' }
  await assert.rejects(w.router.start(record!.id), /the repository is now octo-example\/other/)
  assert.equal(w.asked.length, 0)
})

test('a run its provider stopped is not a failed fix: the record waits while its retry is decided, then follows the run that took its work over, in the same round', async (t) => {
  const w = await routerWorld(t)
  w.put(await quietPr(231, { mergeable: 'CONFLICTING' }))
  await w.pass()
  const [first] = w.runs
  w.world.retried = (run) => run.id === first!.id ? 'deciding' : null
  await w.end(first!, { status: 'failed', note: 'providerLimit: invented' })
  await w.pass()
  assert.deepEqual([w.states(231), w.runs.length], [[['conflict', 'routed', null]], 1], 'nothing is decided of it yet')

  // the retry, started outside the router on the other provider
  const { request, ...rest } = w.asked[0]!
  const row = w.deliveries.create({ ...rest, request, viewer: 'invented', retry: { run: first!.id, said: 'Invented.', told: 'Invented.' } })
  const second = w.begin(row.id)
  w.world.retried = (run) => run.id === first!.id ? w.deliveries.get(row.id) : null
  await w.router.runSettled(first!)
  await w.router.idle()
  assert.deepEqual([w.states(231), w.store.ofPr(repo, 231)[0]!.runId, w.runs.length], [[['conflict', 'routed', null]], second.id, 2])
  assert.equal(w.watching.at(-1)!.run.id, second.id)
  await w.end(second, { status: 'done', result: w.pushed(second, head1, head2) })
  assert.deepEqual(w.states(231), [['conflict', 'fixed', null]])
  assert.equal(w.lines(231).some(([, decision]) => decision === 'failed'), false)
  assert.equal(w.store.rounds(repo, 231).rounds, 1)
})
