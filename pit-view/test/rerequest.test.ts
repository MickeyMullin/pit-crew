// test/rerequest.test.ts
// an Others' PR the viewer reviewed at its head (sections 5 and 10 of DESIGN.md): CI is no prerequisite for a review, a description edit alone leaves the PR with its author, and the author re-requesting the viewer makes it the viewer's move and its head eligible for one more auto run
import assert from 'node:assert/strict'
import { mkdir, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildQueue, defaultAutoReview, isReviewedAtHead } from '../src/autoreview.ts'
import type { AutoRun, QueueInput } from '../src/autoreview.ts'
import type { LogEntry } from '../src/autoreviewlog.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { deriveOpenRow, deriveOpenRows, viewerRequestedAt } from '../src/derive.ts'
import type { DeriveContext, OtherRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import type { StoredReview } from '../src/reportstore.ts'
import { scenario } from './fixtures/scenario.ts'
import { openPage1, openPage2 } from './helpers.ts'
import { autoRuns, finish, running, setup, tick } from './scheduler-world.ts'
import type { World } from './scheduler-world.ts'

const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer }
const ctx: DeriveContext = { config, clock: { now: () => Date.parse(scenario.now) }, timeZone: scenario.timeZone }

const allOpen = async (): Promise<RawOpenPr[]> => [...(await openPage1()).data.repository?.pullRequests.nodes ?? [], ...(await openPage2()).data.repository?.pullRequests.nodes ?? []]

// #116: lee-park's PR, which the viewer (vera-quill) reviewed with a comment at its head at 2026-10-24T13:00:00Z; no one is requested and its checks are green
const owners = 116
const base = async (): Promise<RawOpenPr> => {
  const found = (await allOpen()).find((pr) => pr.number === owners)
  assert.ok(found)
  return structuredClone(found)
}
const reviewedAt = '2026-10-24T13:00:00Z'
const editedAt = '2026-10-26T12:00:00Z'
const requestedAt = '2026-10-26T12:30:00Z'

// each change GitHub would report, made in place so the scheduler's fake gh can apply the same ones
const describe = (pr: RawOpenPr, at: string = editedAt): void => {
  Object.assign(pr, { lastEditedAt: at, userContentEdits: { nodes: [{ createdAt: at, editor: { login: 'lee-park' } }] } })
}
const reRequest = (pr: RawOpenPr, at: string = requestedAt): void => {
  const viewer = { __typename: 'User' as const, login: scenario.viewer }
  if (!pr.reviewRequests.nodes.some((node) => node.requestedReviewer?.__typename === 'User' && node.requestedReviewer.login === scenario.viewer)) pr.reviewRequests.nodes.push({ requestedReviewer: viewer })
  pr.timelineItems.nodes = [...pr.timelineItems.nodes, { __typename: 'ReviewRequestedEvent' as const, actor: { login: 'lee-park' }, createdAt: at, requestedReviewer: viewer }].slice(-5)
}
const failGate = (pr: RawOpenPr): void => {
  const commit = pr.headCommit.nodes[0]?.commit
  assert.ok(commit?.statusCheckRollup)
  const nodes = [...commit.statusCheckRollup.contexts.nodes, { __typename: 'CheckRun', name: 'Gate', conclusion: 'FAILURE', status: 'COMPLETED', detailsUrl: 'https://example.test/gate', checkSuite: { workflowRun: { workflow: { name: 'Gate' } } } }]
  commit.statusCheckRollup = { contexts: { totalCount: nodes.length, nodes } } as never
}
const noChecks = (pr: RawOpenPr): void => {
  const commit = pr.headCommit.nodes[0]?.commit
  assert.ok(commit)
  commit.statusCheckRollup = null
}
// green as the fixture has it, a failing gate, and no checks at all (CI not run)
const green = (): void => {}
const ciCases: readonly ((pr: RawOpenPr) => void)[] = [green, failGate, noChecks]
const conflicting = (pr: RawOpenPr): void => {
  pr.mergeable = 'CONFLICTING'
}

const variant = async (...changes: ((pr: RawOpenPr) => void)[]): Promise<RawOpenPr> => {
  const pr = await base()
  for (const change of changes) change(pr)
  return pr
}
const others = (pr: RawOpenPr): OtherRow => {
  const row = deriveOpenRow(pr, ctx, new Map())
  assert.equal(row?.section, 'others')
  return row as OtherRow
}
const kinds = (row: OtherRow): string[] => row.issues.map((issue) => issue.kind)

const descriptionFlag = { kind: 'reReview', label: 'Re-review · description edited since yours' }
const requestedFlag = { kind: 'requestedOfYou', label: 'Requested of you' }

// grouping

test('the owner\'s case: reviewed at the head, the description edited, the viewer re-requested after it, no new commit, and a failing gate is Your move with Re-review and Requested of you', async () => {
  const pr = await variant(describe, reRequest, failGate)
  const row = others(pr)
  assert.equal(row.headSha, (await base()).headRefOid)
  assert.equal(row.group, 'yourMove')
  assert.deepEqual(row.flags, [descriptionFlag, requestedFlag])
  // CI still shows, and still holds back the merge
  assert.ok(kinds(row).includes('ciFailing'))
  assert.equal(row.merge.state, 'blocked')
})

test('a description edit alone, with no push and no re-request, stays Waiting on author whatever CI says; its Re-review flag is only a label', async () => {
  for (const ci of ciCases) {
    const row = others(await variant(describe, ci))
    assert.equal(row.group, 'waitingOnAuthor', ci.name)
    assert.deepEqual(row.flags, [descriptionFlag], ci.name)
  }
  // the PR before the edit was already waiting on its author, with no flag
  const plain = others(await base())
  assert.equal(plain.group, 'waitingOnAuthor')
  assert.deepEqual(plain.flags, [])
})

test('a description edit with the viewer re-requested after the review is Your move whatever CI says; conflicts still wait on the author', async () => {
  for (const ci of ciCases) {
    const row = others(await variant(describe, reRequest, ci))
    assert.equal(row.group, 'yourMove', ci.name)
    assert.deepEqual(row.flags, [descriptionFlag, requestedFlag], ci.name)
  }
  const notRun = others(await variant(describe, reRequest, noChecks))
  assert.ok(kinds(notRun).includes('ciNotRun'))
  assert.equal(others(await variant(describe, reRequest, conflicting)).group, 'waitingOnAuthor')
  assert.equal(others(await variant(describe, reRequest, failGate, conflicting)).group, 'waitingOnAuthor')
})

test('CI failing or not run moves nothing on its own: a pushed PR is still the viewer\'s move, and an unchanged one still the author\'s', async () => {
  // #106: two pushes since the viewer's review, green
  const pushed = (await allOpen()).find((pr) => pr.number === 106)
  assert.ok(pushed)
  for (const ci of ciCases) {
    const pr: RawOpenPr = structuredClone(pushed)
    ci(pr)
    assert.equal(others(pr).group, 'yourMove', ci.name)
    assert.equal(others(await variant(ci)).group, 'waitingOnAuthor', ci.name)
  }
})

test('a changes request by the viewer waits on the author until a push or a re-request of the viewer, and conflicts still hold it in Waiting on author', async () => {
  // #118: the viewer requested changes at the head at 2026-10-26T13:50:04Z
  const asked = (await allOpen()).find((pr) => pr.number === 118)
  assert.ok(asked)
  const after = '2026-10-26T14:00:00Z'
  const edit = (pr: RawOpenPr): void => {
    Object.assign(pr, { lastEditedAt: after, userContentEdits: { nodes: [{ createdAt: after, editor: { login: 'alex-mendez' } }] } })
  }
  const of = (...changes: ((pr: RawOpenPr) => void)[]): OtherRow => {
    const pr = structuredClone(asked)
    for (const change of changes) change(pr)
    return others(pr)
  }
  assert.equal(of().group, 'waitingOnAuthor')
  assert.equal(of(edit).group, 'waitingOnAuthor')
  assert.equal(of((pr) => reRequest(pr, '2026-10-26T14:01:00Z')).group, 'yourMove')
  assert.equal(of((pr) => reRequest(pr, '2026-10-26T14:01:00Z'), failGate).group, 'yourMove')
  assert.equal(of((pr) => reRequest(pr, '2026-10-26T14:01:00Z'), (pr) => { pr.mergeable = 'CONFLICTING' }).group, 'waitingOnAuthor')
  // when another reviewer also has an unanswered change request, re-requesting only the viewer keeps it waiting on the author until a push or description edit
  const otherChanges = (pr: RawOpenPr): void => {
    const other = { author: { login: 'sam-tran' }, state: 'CHANGES_REQUESTED' as const, submittedAt: '2026-10-26T13:55:00Z', commit: { oid: pr.headRefOid } }
    pr.latestReviews.nodes.push(other)
    pr.latestOpinionatedReviews.nodes.push(other)
  }
  assert.equal(of(otherChanges, (pr) => reRequest(pr, '2026-10-26T14:01:00Z')).group, 'waitingOnAuthor')
  assert.equal(of(otherChanges, edit, (pr) => reRequest(pr, '2026-10-26T14:01:00Z')).group, 'yourMove')
  assert.equal(of(edit, (pr) => reRequest(pr, '2026-10-26T14:01:00Z')).group, 'yourMove')
  assert.equal(of(edit, (pr) => reRequest(pr, '2026-10-26T14:01:00Z'), failGate).group, 'yourMove')
})

// when the viewer was requested

test('the viewer\'s request is timed by its event, and is no earlier than the viewer\'s own latest review', async () => {
  assert.equal(viewerRequestedAt(await base(), scenario.viewer), null)
  assert.equal(viewerRequestedAt(await variant(describe), scenario.viewer), null)
  assert.equal(viewerRequestedAt(await variant(reRequest), scenario.viewer), requestedAt)
  // the login compares without case
  assert.equal(viewerRequestedAt(await variant(reRequest), scenario.viewer.toUpperCase()), requestedAt)
  // the event fell out of the timeline's window: submitting a review clears a request, so the pending one is later than the review
  const lost = await variant(reRequest)
  lost.timelineItems.nodes = lost.timelineItems.nodes.filter((item) => item.__typename !== 'ReviewRequestedEvent')
  assert.equal(viewerRequestedAt(lost, scenario.viewer), reviewedAt)
  // an event for someone else, or a team, does not time the viewer's request
  const other = await variant(reRequest)
  other.timelineItems.nodes = other.timelineItems.nodes.map((item) => item.__typename === 'ReviewRequestedEvent' ? { ...item, requestedReviewer: { __typename: 'Team', name: scenario.viewer } } : item)
  assert.equal(viewerRequestedAt(other, scenario.viewer), reviewedAt)
  // a request with no event and no review of the viewer's says nothing of when
  const never = (await allOpen()).find((pr) => pr.number === 113)
  assert.ok(never)
  const asked = structuredClone(never)
  asked.reviewRequests.nodes.push({ requestedReviewer: { __typename: 'User', login: scenario.viewer } })
  asked.timelineItems.nodes = asked.timelineItems.nodes.filter((item) => item.__typename !== 'ReviewRequestedEvent')
  assert.equal(viewerRequestedAt(asked, scenario.viewer), null)
})

// the duplicate-run guard

const autoRun = (patch: Partial<AutoRun>): AutoRun => ({
  id: 1, repo: scenario.repo, origin: 'auto', command: 'review-pr', number: owners, headOid: null, status: 'done', startedAt: null, posting: false, postStarted: false, posted: false, ghFailed: false, ...patch,
})

test('the guard: a re-request of the viewer after a done auto run at the same head makes the head eligible again; a description edit alone does not', async () => {
  const pr = await base()
  const row = { number: owners, headSha: pr.headRefOid }
  const ranAt = '2026-10-26T12:10:00Z'
  const done = [autoRun({ headOid: pr.headRefOid, startedAt: ranAt })]
  // no request: reviewed
  assert.equal(isReviewedAtHead(row, undefined, done, viewerRequestedAt(await variant(describe), scenario.viewer)), true)
  assert.equal(isReviewedAtHead(row, undefined, done), true)
  // re-requested after the run started: eligible, the head compared in its short form too
  const after = viewerRequestedAt(await variant(describe, reRequest), scenario.viewer)
  assert.equal(after, requestedAt)
  assert.equal(isReviewedAtHead(row, undefined, done, after), false)
  assert.equal(isReviewedAtHead(row, undefined, [autoRun({ headOid: pr.headRefOid.slice(0, 7), startedAt: ranAt })], after), false)
  // a request made before the run started is the one that run answered
  assert.equal(isReviewedAtHead(row, undefined, [autoRun({ headOid: pr.headRefOid, startedAt: '2026-10-26T12:45:00Z' })], after), true)
  // a done run whose start is unknown cannot be shown older, so it still counts
  assert.equal(isReviewedAtHead(row, undefined, [autoRun({ headOid: pr.headRefOid, startedAt: null })], after), true)
  // a run waiting for input, queued, or running still holds the head, request or not
  for (const status of ['needsInput', 'queued', 'running'] as const) {
    assert.equal(isReviewedAtHead(row, undefined, [autoRun({ headOid: pr.headRefOid, startedAt: ranAt, status })], after), true, status)
  }
  // a report at the head counts the same way: written before the request it no longer does, after it it still does
  const report = (at: string): { reports: StoredReview[] } => ({ reports: [{ id: 1, number: owners, kind: 'review', reviewedOid: pr.headRefOid.slice(0, 7), at, writtenAt: at, tandem: false, file: `PR-${owners}.md` }] })
  assert.equal(isReviewedAtHead(row, report(ranAt), [], after), false)
  assert.equal(isReviewedAtHead(row, report('2026-10-26T12:45:00Z'), [], after), true)
  assert.equal(isReviewedAtHead(row, report(ranAt), []), true)
  // both: either one newer than the request still counts
  assert.equal(isReviewedAtHead(row, report('2026-10-26T12:45:00Z'), done, after), true)
  assert.equal(isReviewedAtHead(row, report(ranAt), done, after), false)
  // the viewer's comment on GitHub at the head counts the same way: made before the request it no longer does, after it it still does
  const comment = (at: string): { posts: { kind: 'comment', form: 'comment', commit: string, at: string, url: null }[] } => ({ posts: [{ kind: 'comment', form: 'comment', commit: pr.headRefOid.slice(0, 7), at, url: null }] })
  assert.equal(isReviewedAtHead(row, comment(ranAt), [], after), false)
  assert.equal(isReviewedAtHead(row, comment('2026-10-26T12:45:00Z'), [], after), true)
  assert.equal(isReviewedAtHead(row, comment(ranAt), []), true)
  // a review of the viewer's at the head counts until the viewer is requested again, since submitting it cleared any request then pending
  const review = { posts: [{ kind: 'review' as const, form: 'comment' as const, commit: pr.headRefOid, at: '2026-10-26T12:45:00Z', url: null }] }
  assert.equal(isReviewedAtHead(row, review, []), true)
  assert.equal(isReviewedAtHead(row, review, [], after), false)
})

const queueOf = (prs: RawOpenPr[], runs: AutoRun[]): ReturnType<typeof buildQueue> => {
  const rows = deriveOpenRows(prs, scenario.defaultBranch, ctx).filter((row) => row.number === owners)
  const input: QueueInput = { rows, openPrs: prs, settings: { ...defaultAutoReview(), enabled: true }, reports: new Map(), runs, sweeps: [], lastSweepRows: null, viewer: scenario.viewer }
  return buildQueue(input)
}

test('the queue: the owner\'s case after a done auto run at the same head is queued as requested; requested before that run with only a description edit after it is already reviewed', async () => {
  const head = (await base()).headRefOid
  const ran = autoRun({ headOid: head, startedAt: '2026-10-26T12:10:00Z' })
  const queued = queueOf([await variant(describe, reRequest, failGate)], [ran])
  assert.deepEqual(queued.items, [{ kind: 'others', number: owners, reason: 'requested', retry: false, headSha: head }])
  assert.deepEqual(queued.skipped, [])
  // requested at 12:30, the auto run started at 12:45 and ended done, and then the author edited the description: the request is the one that run answered
  const answered = autoRun({ headOid: head, startedAt: '2026-10-26T12:45:00Z' })
  const editedLater = queueOf([await variant(reRequest, (pr) => describe(pr, '2026-10-26T13:30:00Z'), failGate)], [answered])
  assert.deepEqual(editedLater.items, [])
  assert.deepEqual(editedLater.skipped, [{ number: owners, reason: 'alreadyReviewed' }])
  assert.equal(editedLater.alreadyCurrent, 1)
  // a description edit with no request is not even a candidate: it waits on the author
  const alone = queueOf([await variant(describe, failGate)], [ran])
  assert.equal(alone.qualified, 0)
  assert.deepEqual(alone.items, [])
})

// through the real scheduler

const logOf = async (world: World): Promise<LogEntry[]> => {
  const answer = await fetch(`${world.server.url}/api/auto-review/log`)
  assert.equal(answer.status, 200)
  return (await answer.json() as { entries: LogEntry[] }).entries
}

test('a scheduler tick queues the owner\'s case with the reason requested, runs it as any other, and queues it once more at the same head only after a new re-request', async () => {
  // what GitHub says of #116 can change between ticks; every other open PR is as the fixture has it
  const state = { editedAt, requestedAt }
  const world = await setup({
    auto: { concurrency: 20, dailyLimit: 100 },
    config: { maxConcurrentReviews: 20 },
    patch: (pr) => {
      if (pr.number !== owners) return
      describe(pr, state.editedAt)
      reRequest(pr, state.requestedAt)
      failGate(pr)
    },
  })
  try {
    await tick(world)
    const row = world.server.poller.openRows().find((entry) => entry.number === owners) as OtherRow | undefined
    assert.equal(row?.group, 'yourMove')
    assert.deepEqual(row?.flags, [descriptionFlag, requestedFlag])
    const first = autoRuns(world).filter((run) => run.number === owners)
    assert.equal(first.length, 1)
    const run = first[0]
    assert.ok(run)
    assert.equal(run.reason, 'requested')
    assert.equal(run.headOid, (await base()).headRefOid)
    assert.equal(run.command, 'review-pr')
    // the same arguments as any others' run: tandem and not posting (the launcher adds the run folder's --emit-json)
    assert.deepEqual(run.args, [String(owners), '--tandem', '--no-post'])
    assert.ok(running(world).some((entry) => entry.id === run.id))
    const lines = (await logOf(world)).filter((line) => line.run?.kind === 'run' && line.run.id === run.id)
    const queuedLine = lines.find((line) => line.decision === 'queued')
    assert.ok(queuedLine)
    assert.equal(queuedLine.reason, 'requested')
    assert.equal(queuedLine.head, run.headOid)
    assert.deepEqual(lines.map((line) => line.decision).sort(), ['queued', 'started'])
    // the run ends done, its report naming the head; on a real clock the file is written after the run starts, so its time is set to the fake clock's
    await finish(world, run, { reviewed: { kind: 'commit', sha: run.headOid }, verdict: 'commented' })
    const report = join(world.home, 'agents', 'output', `PR-${owners}.md`)
    await mkdir(join(world.home, 'agents', 'output'), { recursive: true })
    await writeFile(report, `Reviewed commit: \`${row?.headRef ?? 'branch'}\` @ \`${run.headOid?.slice(0, 7)}\`\n`)
    const writtenAt = new Date(world.time.clock.now())
    await utimes(report, writtenAt, writtenAt)
    // the next tick: the request it answered is older than the run, so the head is already reviewed
    await tick(world)
    assert.equal(autoRuns(world).filter((entry) => entry.number === owners).length, 1)
    // a description edit after it is no request: still nothing
    state.editedAt = new Date(world.time.clock.now()).toISOString()
    await tick(world)
    assert.equal(autoRuns(world).filter((entry) => entry.number === owners).length, 1)
    // the author re-requests the viewer after that run, at the same head: queued once more, as requested
    state.requestedAt = new Date(world.time.clock.now()).toISOString()
    await tick(world)
    const again = autoRuns(world).filter((entry) => entry.number === owners && entry.id !== run.id)
    assert.equal(again.length, 1)
    assert.equal(again[0]?.reason, 'requested')
    assert.equal(again[0]?.headOid, run.headOid)
    // and once only: the new run is newer than the request
    await tick(world)
    assert.equal(autoRuns(world).filter((entry) => entry.number === owners).length, 2)
  } finally {
    await world.cleanup()
  }
})
