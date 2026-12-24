// test/reportlist.test.ts
// the reports viewer's list (section 8 of DESIGN.md, Drawer, Reports, and section 14, The Reports page): how stored reports, files in the reports folder, and the viewer's GitHub posts become entries, and the two routes that answer them, GET /api/prs/{number}/reports and GET /api/reports. Every fixture is invented
import assert from 'node:assert/strict'
import { mkdir, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DatabaseSync } from 'node:sqlite'
import { openCache } from '../src/cache.ts'
import type { Run } from '../src/cache.ts'
import type { ViewerPost } from '../src/github.ts'
import { githubEntries, isImported, newestFirst, reportEntries, reportFiltersOf, reportPage } from '../src/reportlist.ts'
import type { EntryPr, ReportEntry, ReportPage } from '../src/reportlist.ts'
import { openReportFolder, reportHash } from '../src/reports.ts'
import type { ReportListing } from '../src/reports.ts'
import { openReportStore } from '../src/reportstore.ts'
import type { IngestContext, ReportStore, ReportSummary } from '../src/reportstore.ts'
import { startServer } from '../src/server.ts'
import { ask, startPlain } from './api-world.ts'
import { entryOf } from './fixtures/entries.ts'
import { fixBody, heads, reportCases, reviewBody } from './fixtures/reports.ts'
import type { ReportCase } from './fixtures/reports.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeLaunch, fakeTime, fixtureRunner, reviewResult, tempDir, waitFor } from './helpers.ts'

const repo = scenario.repo
const openPr = (patch: Partial<EntryPr> = {}): EntryPr => ({ title: 'An invented title', state: 'open', closedAt: null, headOid: null, own: false, ...patch })

type World = { store: ReportStore, dir: string, context: IngestContext, files: ReturnType<typeof openReportFolder>, put: (files: Record<string, string>) => Promise<void>, finish: (found: ReportCase, patch?: Partial<Run>) => Promise<Run>, later: (ms: number) => void, close: () => Promise<void> }

const world = async (own: readonly number[] = []): Promise<World> => {
  const { dir: home, cleanup } = await tempDir()
  const dir = join(home, 'agents', 'output')
  await mkdir(dir, { recursive: true })
  const time = fakeTime()
  const cache = openCache({ path: ':memory:', clock: time.clock })
  const store = openReportStore({ db: cache.db, clock: time.clock, home, currentRun: cache.getRun })
  const put = async (files: Record<string, string>): Promise<void> => {
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(dir, name), text, 'utf8')
      await utimes(join(dir, name), new Date(time.clock.now()), new Date(time.clock.now()))
    }
  }
  return {
    store, dir, files: openReportFolder(), put, later: (ms) => time.advance(ms),
    context: { repo, reportsDir: dir, facts: (number) => ({ state: 'open', closedAt: null, own: own.includes(number), headRef: null }) },
    finish: async (found, patch = {}) => {
      const created = cache.createRun({
        repo, number: found.number, command: found.run!.command, args: found.run!.args, label: found.run!.label, runner: 'claude', cwd: '~/dev/orbit', sessionId: null, pid: null, pidStartedAt: null,
        startedAt: new Date(time.clock.now()).toISOString(), lastStepAt: null, step: null, stepState: null, finishedAt: null, status: 'running', result: null, note: null, costUsd: null, resume: null, models: found.run!.models,
      }, (id) => `~/.local/state/pit-view/runs/${id}`)
      time.advance(60_000)
      await put(found.files)
      time.advance(60_000)
      return cache.updateRun(created.id, { status: 'done', result: found.result as never, finishedAt: new Date(time.clock.now()).toISOString(), ...patch })
    },
    close: async () => { cache.close(); await cleanup() },
  }
}

// ---- entries ----

test('a review in tandem is one entry with its reviewers under it, each with its model, access, and outcome', async () => {
  const w = await world()
  try {
    const run = await w.finish(reportCases.tandem)
    await w.store.ingestRun(run, w.context)
    const entries = reportEntries(w.store.summaries(repo), [], () => openPr({ headOid: heads[106] }))
    assert.equal(entries.length, 1)
    const [entry] = entries
    assert.deepEqual([entry?.source, entry?.kind, entry?.tandem, entry?.degraded, entry?.name, entry?.runId, entry?.reviewedCommit, entry?.isCurrentHead, entry?.importedFrom], ['database', 'review', true, false, 'PR-106.md', run.id, heads[106], true, null])
    assert.deepEqual([entry?.model?.id, entry?.access], ['opus', 'claudeSubscription'])
    assert.deepEqual(entry?.reviewers.map((one) => [one.name, one.model?.id, one.access, one.outcome, one.fallback, one.verdict]).sort(), [
      ['PR-106-gpt-6.1-terra.md', 'gpt-6.1-terra', 'codexSubscription', 'done', false, 'changesRequested'],
      ['PR-106-sonnet.md', 'sonnet', 'claudeSubscription', 'done', false, 'changesRequested'],
    ])
    assert.ok(entry?.reviewers.every((one) => typeof one.id === 'number'))
  } finally {
    await w.close()
  }
})

test('a degraded tandem says so, and the fallback reviewer that left no draft is listed with how it ended', async () => {
  const w = await world()
  try {
    await w.store.ingestRun(await w.finish(reportCases.degraded), w.context)
    const [entry] = reportEntries(w.store.summaries(repo), [], () => openPr())
    assert.deepEqual([entry?.degraded, entry?.notPostedReason, entry?.posted], [true, 'noPost', null])
    assert.deepEqual(entry?.reviewers.map((one) => [one.model?.id, one.access, one.outcome, one.fallback, one.id === null]).sort(), [['kimi-code', 'openrouter', 'failed', true, true], ['sonnet', 'claudeSubscription', 'done', false, false]])
  } finally {
    await w.close()
  }
})

test('a conductor\'s attempts are told apart by slot and attempt: the attempt that timed out has no draft, and its fallback has one', () => {
  const role = (slot: number, attempt: number, id: string, outcome: string, fallback = false) => ({ role: 'reviewer', id, runner: 'claude' as const, provider: 'anthropic', model: id, fallback, slot, attempt, outcome })
  const models = { roles: [role(1, 1, 'opus', 'done'), role(2, 1, 'opus', 'timedOut'), role(2, 2, 'sonnet', 'done', true), { ...role(0, 1, 'opus', 'done'), role: 'consolidator' }], degraded: false }
  const final = summary({ id: 1, runId: 9, groupId: 'run-9', tandem: true, models })
  const draft = (id: number, slot: number, attempt: number, model: string, fallback: boolean): ReportSummary => summary({ id, runId: 9, groupId: 'run-9', role: 'reviewer', tandem: true, slot, attempt, fallback, model, modelId: model, runner: 'claude', provider: 'anthropic', modelAccess: 'claudeSubscription', models, fileName: `reviewers/${slot}-${attempt}/draft.md`, createdAt: '2026-10-26T11:00:00.000Z' })
  const [entry] = reportEntries([final, draft(2, 1, 1, 'opus', false), draft(3, 2, 2, 'sonnet', true)], [], () => openPr())
  assert.deepEqual(entry?.reviewers.map((one) => [one.slot, one.attempt, one.id, one.model?.id, one.outcome, one.fallback]), [[1, 1, 2, 'opus', 'done', false], [2, 1, null, 'opus', 'timedOut', false], [2, 2, 3, 'sonnet', 'done', true]])
})

// a stored row with only what a test cares about given
const summary = (patch: Partial<ReportSummary> = {}): ReportSummary => ({
  id: 1, repo, prNumber: 113, runId: null, groupId: 'pr-113@abc1234', kind: 'review', command: 'review-pr', role: 'consolidator', slot: null, attempt: 1, tandem: false, degraded: false, reviewedOid: 'abc1234', headRef: null,
  model: null, modelId: null, runner: null, provider: null, modelAccess: null, modelChoice: null, fallback: false, outcome: 'done', models: null, verdict: 'clean', fixAttempts: null, ci: null, postedForm: null, postedUrl: null, postedAt: null,
  notPostedReason: null, ingest: 'file', fileName: 'PR-113.md', fileMtime: '2026-10-26T12:00:00.000Z', bodyHash: 'hash-1', prClosedAt: null, supersededAt: null, createdAt: '2026-10-26T12:00:00.000Z', ingestedAt: '2026-10-26T12:00:00.000Z', ...patch,
})

test('a review with no recorded model has a null model, and a superseded report keeps when it was', () => {
  const [old, now] = reportEntries([summary({ id: 1, supersededAt: '2026-10-26T13:00:00.000Z' }), summary({ id: 2, groupId: 'pr-113@def5678', reviewedOid: 'def5678', bodyHash: 'hash-2' })], [], () => openPr({ headOid: `def5678${'0'.repeat(33)}` }))
  assert.deepEqual([old?.supersededAt, old?.isCurrentHead, old?.model, old?.access], ['2026-10-26T13:00:00.000Z', false, null, null])
  assert.deepEqual([now?.supersededAt, now?.isCurrentHead], [null, true])
})

test('two reviews of one commit share an imported group: each draft goes with the first report written after it, and drafts with no report are an entry of their own', () => {
  const at = (hour: number): string => `2026-10-26T${String(hour).padStart(2, '0')}:00:00.000Z`
  const draft = (id: number, hour: number, name: string): ReportSummary => summary({ id, role: 'reviewer', tandem: true, slot: 1, fileName: name, createdAt: at(hour), fileMtime: at(hour), bodyHash: `draft-${id}` })
  const entries = reportEntries([
    draft(1, 9, 'PR-113-codex.md'), summary({ id: 2, createdAt: at(10), fileMtime: at(10), tandem: true, supersededAt: at(12) }),
    draft(3, 11, 'PR-113-Claude.md'), summary({ id: 4, createdAt: at(12), fileMtime: at(12), tandem: true }),
    { ...draft(5, 13, 'PR-113-hermes.md'), groupId: 'pr-113@none', reviewedOid: null },
  ], [], () => openPr())
  assert.deepEqual(entries.map((entry) => [entry.key, entry.id, entry.name, entry.reviewers.map((one) => one.id)]), [['database:2', 2, 'PR-113.md', [1]], ['database:4', 4, 'PR-113.md', [3]], ['database:drafts:5', null, null, [5]]])
})

test('the files on disk are entries of their own, a draft under the report of its commit, and a fix-ci report is one too', async () => {
  const w = await world()
  try {
    await w.put({
      'PR-103.md': reviewBody(103, 'feat/x', heads[103], ['P2']), 'PR-103-codex.md': reviewBody(103, 'feat/x', heads[103], []), 'PR-103-Claude.md': reviewBody(103, 'feat/x', heads[101], ['P1']),
      'FIX-CI-103.md': fixBody(103, 'feat/x', heads[103]), 'STACK-103-codex.md': 'not one', 'notes.md': 'not one',
    })
    const entries = newestFirst(reportEntries([], await w.files.list(w.dir), () => openPr({ own: true, headOid: heads[103] })))
    // all written at one moment, so in their keys' order
    assert.deepEqual(entries.map((entry) => [entry.key, entry.source, entry.kind, entry.name, entry.verdict, entry.isCurrentHead, entry.tandem, entry.reviewers.map((one) => [one.name, one.model, one.outcome])]), [
      ['disk:drafts:103@101eeee', 'disk', 'self', null, null, false, true, [['PR-103-Claude.md', null, null]]],
      ['disk:FIX-CI-103.md', 'disk', 'fix', 'FIX-CI-103.md', null, true, false, []],
      ['disk:PR-103.md', 'disk', 'self', 'PR-103.md', 'changesRequested', true, true, [['PR-103-codex.md', null, null]]],
    ])
  } finally {
    await w.close()
  }
})

test('an imported file is one entry, from the database and naming its file, and it is a disk entry again only once its text changes', async () => {
  const w = await world()
  const list = async (): Promise<unknown[]> => {
    const files = await w.files.list(w.dir, 113)
    return newestFirst(reportEntries(w.store.summaries(repo, 113), files, () => openPr())).map((entry) => [entry.source, entry.name, entry.importedFrom])
  }
  try {
    await w.put(reportCases.byHand.files)
    assert.deepEqual(await list(), [['disk', 'PR-113.md', null]])
    await w.store.importFiles(w.context)
    assert.deepEqual(await list(), [['database', 'PR-113.md', 'PR-113.md']])
    // the same text written again later is still that report, though its time has moved and no import has run
    w.later(60_000)
    await w.put(reportCases.byHand.files)
    assert.deepEqual(await list(), [['database', 'PR-113.md', 'PR-113.md']])
    w.later(60_000)
    await w.put({ 'PR-113.md': reviewBody(113, 'fix/sticky-header', heads[101], ['P1']) })
    assert.deepEqual(await list(), [['disk', 'PR-113.md', null], ['database', 'PR-113.md', 'PR-113.md']])
  } finally {
    await w.close()
  }
})

test('a file is told from a stored one by its PR, kind, role, and text, so two with the same text are not taken for each other', () => {
  const file = { name: 'PR-113-codex.md', number: 113, kind: 'review' as const, draft: 'codex', modifiedAt: '2026-10-26T15:00:00.000Z', sha: 'abc1234', verdict: null, hash: 'hash-1' }
  assert.equal(isImported(file, [summary()]), false, 'a draft with its report\'s text is still its own file')
  assert.equal(isImported(file, [summary({ role: 'reviewer', fileName: 'PR-113-Claude.md' })]), false)
  assert.equal(isImported(file, [summary({ role: 'reviewer', fileName: 'PR-113-codex.md' })]), true)
  assert.equal(isImported({ ...file, draft: null, name: 'PR-113.md' }, [summary({ kind: 'fix' })]), false)
  assert.equal(isImported({ ...file, draft: null, name: 'PR-114.md', number: 114 }, [summary()]), false)
  assert.equal(isImported({ ...file, draft: null, name: 'PR-113.md', hash: null }, [summary()]), false, 'a file too large to hash is never taken for a stored one')
})

// a file with only what a test cares about given
const listing = (patch: Partial<ReportListing> = {}): ReportListing => ({ name: 'PR-113-codex.md', number: 113, kind: 'review', draft: 'codex', modifiedAt: '2026-10-26T11:00:00.000Z', sha: 'abc1234', verdict: 'clean', hash: 'file-hash', ...patch })

test('a fix-ci report is always listed from the folder, even with the text of a stored fix report', () => {
  const stored = summary({ kind: 'fix', command: 'fix-pr', fileName: 'FIX-113.md', bodyHash: 'same' })
  const file = listing({ name: 'FIX-CI-113.md', kind: 'fix', draft: null, verdict: null, hash: 'same' })
  assert.equal(isImported(file, [stored]), false)
  assert.deepEqual(reportEntries([stored], [file, { ...file, name: 'FIX-113.md' }], () => openPr()).map((entry) => [entry.source, entry.name]), [['database', 'FIX-113.md'], ['disk', 'FIX-CI-113.md']])
})

test('a tandem only partly imported is one entry, whichever of its reports is still a file', () => {
  const shape = (rows: ReportSummary[], files: ReportListing[], pr = openPr()): unknown[] => reportEntries(rows, files, () => pr).map((entry) => [entry.key, entry.tandem, entry.reviewers.map((one) => [one.id, one.name])])
  const claude = summary({ id: 2, role: 'reviewer', tandem: true, slot: 1, fileName: 'PR-113-Claude.md', bodyHash: 'draft', createdAt: '2026-10-26T11:30:00.000Z', fileMtime: '2026-10-26T11:30:00.000Z' })
  const both = [[2, 'PR-113-Claude.md'], [null, 'PR-113-codex.md']]
  // a draft the import could not store is under the stored report, whose commit may be the full SHA; a self-review's too, once the cache no longer knows whose PR it is
  assert.deepEqual(shape([summary({ tandem: true }), claude], [listing({ hash: null })]), [['database:1', true, both]])
  assert.deepEqual(shape([summary({ kind: 'self', reviewedOid: `abc1234${'0'.repeat(33)}` })], [listing()], openPr({ state: 'unknown' })), [['database:1', true, [[null, 'PR-113-codex.md']]]])
  // the report is still a file and a draft is stored; and both drafts are waiting for it
  const final = listing({ name: 'PR-113.md', draft: null, modifiedAt: '2026-10-26T12:00:00.000Z', hash: 'final' })
  assert.deepEqual(shape([claude], [final, listing()]), [['disk:PR-113.md', true, both]])
  assert.deepEqual(shape([claude], [listing()]), [['database:drafts:2', true, both]])
  // another commit's draft is not this review's
  assert.deepEqual(shape([summary()], [listing({ sha: 'def5678' })]), [['database:1', false, []], ['disk:drafts:113@def5678', true, [[null, 'PR-113-codex.md']]]])
})

test('a new tandem of a commit reviewed before keeps its drafts under its own report, not the older one', () => {
  const drafts = (rows: ReportSummary[], files: ReportListing[]): unknown[] => reportEntries(rows, files, () => openPr()).map((entry) => [entry.key, entry.reviewers.map((one) => one.name)])
  const later = listing({ modifiedAt: '2026-10-26T14:00:00.000Z' })
  const final = listing({ name: 'PR-113.md', draft: null, modifiedAt: '2026-10-26T15:00:00.000Z', hash: 'final' })
  assert.deepEqual(drafts([summary()], [final, later]), [['database:1', []], ['disk:PR-113.md', ['PR-113-codex.md']]])
  assert.deepEqual(drafts([summary(), summary({ id: 2, role: 'reviewer', fileName: 'PR-113-codex.md', createdAt: later.modifiedAt, fileMtime: later.modifiedAt, bodyHash: 'draft' })], [final]), [['database:1', []], ['disk:PR-113.md', ['PR-113-codex.md']]])
})

test('a run\'s tandem takes a draft of its own still in the folder, with the model its run recorded, and no draft that is not its', () => {
  const role = (id: string, name: string, slot?: number) => ({ role: name, id, runner: 'claude' as const, provider: 'anthropic', model: id, fallback: false, outcome: 'done', ...slot === undefined ? {} : { slot, attempt: 1 } })
  const run = (roles: ReturnType<typeof role>[], tandem = true): ReportSummary => summary({ runId: 9, groupId: 'run-9', ingest: 'result', tandem, models: { roles, degraded: false } })
  const list = (row: ReportSummary, file: ReportListing): unknown[] => reportEntries([row], [file], () => openPr()).map((entry) => [entry.key, entry.reviewers.map((one) => [one.name, one.model?.id, one.outcome])])
  const file = listing({ name: 'PR-113-sonnet.md', draft: 'sonnet' })
  const roles = [role('opus', 'consolidator'), role('sonnet', 'reviewer')]
  assert.deepEqual(list(run(roles), file), [['database:1', [['PR-113-sonnet.md', 'sonnet', 'done']]]])
  const apart = ['disk:drafts:113@abc1234', [['PR-113-sonnet.md', undefined, null]]]
  // written after the run's report, of a review with no second reviewer, and of a conductor, whose drafts are in the run's own folder
  assert.deepEqual(list(run(roles), { ...file, modifiedAt: '2026-10-26T13:00:00.000Z' })[1], apart)
  assert.deepEqual(list(run([], false), file), [['database:1', []], apart])
  assert.deepEqual(list(run([role('opus', 'consolidator', 0), role('sonnet', 'reviewer', 1)]), file)[1], apart)
})

test('the folder reader reads a file again only when it changed, and one it cannot read is still listed', async () => {
  const w = await world()
  try {
    await w.put({ 'PR-113.md': reviewBody(113, 'x', heads[101], ['P1']) })
    const [first] = await w.files.list(w.dir)
    w.later(5_000)
    await w.put({ 'PR-113.md': reviewBody(113, 'x', heads[103], []) })
    const [second] = await w.files.list(w.dir)
    assert.deepEqual([first?.sha, first?.verdict, second?.sha, second?.verdict], ['101eeee', 'changesRequested', '103cccc', 'clean'])
    assert.equal(second?.hash, reportHash(reviewBody(113, 'x', heads[103], [])))
    // another folder is another folder's files, whatever their names
    const other = join(w.dir, 'other')
    await mkdir(other)
    assert.deepEqual(await w.files.list(other), [])
    assert.equal((await w.files.list(w.dir)).length, 1)
  } finally {
    await w.close()
  }
})

test('the viewer\'s GitHub posts are entries with their form, commit, and link, and two with no address never share a key', () => {
  const posts: ViewerPost[] = [
    { kind: 'review', form: 'requestChanges', commit: heads[106], at: '2026-10-26T10:00:00Z', url: 'https://github.example/pull/106#pullrequestreview-1' },
    { kind: 'comment', form: 'comment', commit: null, at: '2026-10-26T11:00:00Z', url: null },
    { kind: 'comment', form: 'comment', commit: null, at: '2026-10-26T11:00:00Z', url: null },
  ]
  const entries = githubEntries(posts, 106, () => openPr({ headOid: heads[106] }))
  assert.deepEqual(entries.map((entry) => [entry.source, entry.kind, entry.verdict, entry.isCurrentHead, entry.posted?.form, entry.posted?.url]), [
    ['github', 'review', 'changesRequested', true, 'requestChanges', 'https://github.example/pull/106#pullrequestreview-1'], ['github', 'comment', null, null, 'comment', null], ['github', 'comment', null, null, 'comment', null],
  ])
  assert.equal(new Set(entries.map((entry) => entry.key)).size, 3)
})

// ---- a stack's report ----

const stackBody = (sha: string): string => `Reviewed stack: \`90\` \u2014 \`feat/import-staging\` @ \`${sha.slice(0, 7)}\` (3 layers, #110\u2013#112)\n\n## Summary\n\n- **P2**\n  - Invented (a.ts) \u2014 #111\n`

test('a stack\'s report is one entry at the top layer\'s head, takes no other review\'s draft, and is the stored row wherever that row is', () => {
  const file = listing({ name: 'STACK-112.md', number: 112, draft: null, modifiedAt: '2026-10-26T12:00:00.000Z', hash: 'stack' })
  const pr = (number: number): EntryPr => openPr({ headOid: number === 112 ? `abc1234${'0'.repeat(33)}` : 'f'.repeat(40) })
  const list = (rows: ReportSummary[], files: ReportListing[]): unknown[] => reportEntries(rows, files, pr).map((entry) => [entry.key, entry.prNumber, entry.kind, entry.isCurrentHead, entry.tandem])
  // on a lower layer, whose own head is another commit
  assert.deepEqual(list([], [{ ...file, number: 110 }]), [['disk:STACK-112.md', 110, 'review', true, false]])
  // a draft of the top layer's own review at the same commit is not the stack's
  assert.deepEqual(list([], [file, listing({ name: 'PR-112-codex.md', number: 112 })]), [['disk:STACK-112.md', 112, 'review', true, false], ['disk:drafts:112@abc1234', 112, 'review', true, true]])
  // stored on the PR the run was started from: the Reports page has it once, as that row
  const row = summary({ id: 9, prNumber: 110, runId: 4, groupId: 'run-4', command: 'review-stack', ingest: 'result', fileName: 'STACK-112.md', fileMtime: file.modifiedAt, bodyHash: 'stack' })
  assert.deepEqual(list([row], [file]), [['database:9', 110, 'review', true, false]])
  assert.deepEqual(list([row], [{ ...file, modifiedAt: '2026-10-26T13:00:00.000Z', hash: 'newer' }]), [['database:9', 110, 'review', true, false], ['disk:STACK-112.md', 112, 'review', true, false]])
  // the same text stored as one PR's review is not the stack's report
  assert.equal(isImported(file, [summary({ prNumber: 112, bodyHash: 'stack' })]), false)
  // an older report named for the stack's own number, which is no PR's, says nothing of the head
  assert.deepEqual(reportEntries([{ ...row, fileName: 'STACK-90.md' }], [], (number) => number === 90 ? openPr({ state: 'unknown' }) : pr(number)).map((entry) => entry.isCurrentHead), [null])
})

test('a stack\'s report is never imported, even as the report of a branch with its name', async () => {
  const w = await world([112])
  try {
    await w.put({ 'STACK-112.md': stackBody(heads[106]) })
    assert.deepEqual(await w.store.importFiles({ ...w.context, ownBranches: [{ number: 112, headRef: 'STACK-112' }] }), [])
  } finally {
    await w.close()
  }
})

// ---- the page's filters and pages ----

const query = (text: string): ReturnType<typeof reportFiltersOf> => reportFiltersOf(new URLSearchParams(text))
const keysFor = (entries: readonly ReportEntry[], text: string): string[] => {
  const filters = query(text)
  assert.ok(!('error' in filters), text)
  return reportPage(repo, entries, filters).entries.map((entry) => entry.key)
}

test('each filter keeps what it names, they combine, and the search finds a PR by its number or its title', () => {
  const entries = [
    entryOf({ key: 'a', prNumber: 101, title: 'Retry webhook deliveries', kind: 'review', verdict: 'clean', tandem: true, posted: { form: 'approve', url: null, at: null }, at: '2026-10-26T14:00:00.000Z' }),
    entryOf({ key: 'b', prNumber: 1012, title: 'Export invoices', kind: 'self', verdict: 'changesRequested', at: '2026-10-26T13:00:00.000Z' }),
    entryOf({ key: 'c', prNumber: 103, title: null, kind: 'fix', source: 'disk', at: '2026-10-26T12:00:00.000Z' }),
  ]
  for (const [text, keys] of [
    ['', ['a', 'b', 'c']], ['pr=101', ['a']], ['pr=%23101', ['a']], ['kind=self', ['b']], ['kind=fix', ['c']], ['verdict=clean', ['a']], ['verdict=none', ['c']], ['tandem=true', ['a']], ['tandem=false', ['b', 'c']],
    ['posted=true', ['a']], ['posted=false', ['b', 'c']], ['source=disk', ['c']], ['source=database', ['a', 'b']], ['source=database&posted=false', ['b']],
    ['q=101', ['a', 'b']], ['q=%231012', ['b']], ['q=WEBHOOK', ['a']], ['q=invoices+export', ['b']], ['q=nothing', []], ['q=', ['a', 'b', 'c']],
  ] as const) assert.deepEqual(keysFor(entries, text), keys, text)
})

test('a filter that is unknown, repeated, or malformed is refused in words, never ignored', () => {
  for (const [text, words] of [
    ['state=open', /state is not a filter/], ['pr=1&pr=2', /pr is given more than once/], ['pr=0', /pr must be a PR number/], ['kind=stack', /kind must be/], ['kind=', /kind must be/], ['verdict=bad', /verdict must be/],
    ['tandem=yes', /tandem must be true or false/], ['posted=1', /posted must be true or false/], ['source=github', /source must be database or disk/], ['page=0', /page must be/], ['size=201', /size must be a whole number from 1 to 200/], ['size=ten', /size must be/],
  ] as const) {
    const refused = query(text)
    assert.ok('error' in refused, text)
    assert.match(refused.error, words)
  }
})

test('a page is 50 entries unless asked otherwise, every entry is on exactly one, and a page past the last is the last', () => {
  // all of one moment, so only the tie rule orders them
  const entries = Array.from({ length: 123 }, (_, index) => entryOf({ key: `database:${index}`, id: index }))
  const pageOf = (text: string): ReportPage => {
    const filters = query(text)
    assert.ok(!('error' in filters))
    return reportPage(repo, entries.toReversed(), filters)
  }
  const pages = [1, 2, 3].map((page) => pageOf(`page=${page}`))
  assert.deepEqual(pages.map((page) => [page.page, page.pages, page.size, page.total, page.entries.length]), [[1, 3, 50, 123, 50], [2, 3, 50, 123, 50], [3, 3, 50, 123, 23]])
  assert.equal(new Set(pages.flatMap((page) => page.entries.map((entry) => entry.key))).size, 123)
  assert.deepEqual([pageOf('page=9').page, pageOf('page=9').entries.length, pageOf('size=200').pages], [3, 23, 1])
  const none = reportPage(repo, [], { words: [], page: 4, size: 50 })
  assert.deepEqual([none.page, none.pages, none.total], [1, 1, 0])
})

// ---- the routes ----

type Started = Awaited<ReturnType<typeof startPlain>>['server']

const cycle = async (server: Started): Promise<void> => {
  server.poller.refresh('manual')
  await server.poller.idle()
}

const read = async <T>(server: Started, path: string): Promise<{ status: number, body: T }> => {
  const answer = await ask(server.port, 'GET', path)
  return { status: answer.status, body: JSON.parse(answer.body) as T }
}

const store = (db: DatabaseSync, row: { number: number, closedAt?: string | null, createdAt: string, body: string }): void => {
  db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, file_name, body_hash, pr_closed_at, body, created_at, ingested_at) VALUES ($repo, $number, $group, \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', $name, $hash, $closed, $body, $createdAt, $createdAt)')
    .run({ repo, number: row.number, group: `pr-${row.number}@none`, name: `PR-${row.number}.md`, hash: reportHash(row.body), closed: row.closedAt ?? null, body: row.body, createdAt: row.createdAt })
}

test('GET /api/prs/{number}/reports merges the three sources newest first, imports nothing, and asks GitHub nothing', async () => {
  const { server, runner, home, cleanup } = await startPlain()
  try {
    await cycle(server)
    store(server.cache.db, { number: 106, createdAt: '2026-10-20T10:00:00.000Z', body: 'an older stored review' })
    const dir = join(home, 'agents', 'output')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'PR-106.md'), reviewBody(106, 'refactor/x', heads[106], ['P1']), 'utf8')
    const calls = runner.calls.length
    const { status, body } = await read<ReportEntry[]>(server, '/api/prs/106/reports')
    assert.equal(status, 200)
    assert.deepEqual([...new Set(body.map((entry) => entry.source))].sort(), ['database', 'disk', 'github'])
    assert.deepEqual(body.map((entry) => entry.at), body.map((entry) => entry.at).sort().reverse())
    assert.ok(body.every((entry) => entry.prNumber === 106 && entry.prState === 'open' && entry.title !== null))
    const post = body.find((entry) => entry.source === 'github')
    assert.deepEqual([post?.kind, post?.posted?.form, post?.isCurrentHead], ['review', 'comment', false])
    assert.equal(runner.calls.length, calls)
    assert.equal(server.reports.list(repo, 106).length, 1, 'the file was listed and not imported')
    // the page's list has the stored reports and the files, never the posts
    const page = await read<ReportPage>(server, '/api/reports?pr=106')
    assert.deepEqual([page.body.total, page.body.entries.map((entry) => entry.source).sort()], [2, ['database', 'disk']])
    assert.equal((await read(server, '/api/reports?kind=nope')).status, 400)
    assert.equal((await ask(server.port, 'GET', '/reports')).status, 200)
  } finally {
    await cleanup()
  }
})

test('a PR closed inside its window keeps its reports in both lists, labeled closed with its closing time and its title', async () => {
  const { server, cleanup } = await startPlain()
  try {
    await cycle(server)
    // #100 is in the closed search; #90 closed longer ago than the search reaches, and only its stored report says so
    store(server.cache.db, { number: 100, createdAt: '2026-10-26T09:00:00.000Z', body: 'a review of a merged PR' })
    store(server.cache.db, { number: 90, createdAt: '2026-10-15T09:00:00.000Z', closedAt: '2026-10-16T09:00:00.000Z', body: 'a review of a PR that closed ten days ago' })
    const [merged] = (await read<ReportEntry[]>(server, '/api/prs/100/reports')).body
    assert.deepEqual([merged?.source, merged?.prState, merged?.prClosedAt, typeof merged?.title], ['database', 'closed', '2026-10-26T13:10:00Z', 'string'])
    const page = (await read<ReportPage>(server, '/api/reports')).body
    assert.deepEqual(page.entries.map((entry) => [entry.prNumber, entry.prState, entry.prClosedAt]), [[100, 'closed', '2026-10-26T13:10:00Z'], [90, 'closed', '2026-10-16T09:00:00.000Z']])
    assert.deepEqual((await read<ReportPage>(server, `/api/reports?q=${encodeURIComponent(merged?.title ?? '')}`)).body.entries.map((entry) => entry.prNumber), [100])
  } finally {
    await cleanup()
  }
})

test('a list asked for as a run ends waits for that run\'s report to be stored, and never answers without it', async () => {
  const { dir: home, cleanup } = await tempDir()
  const time = fakeTime()
  const launch = fakeLaunch()
  const configPath = join(home, '.config', 'pit-view', 'config.json')
  await mkdir(join(home, '.config', 'pit-view'), { recursive: true })
  await mkdir(join(home, 'agents', 'output'), { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }), 'utf8')
  const server = await startServer({ home, port: 0, runner: fixtureRunner().runner, clock: time.clock, timers: time.timers, timeZone: scenario.timeZone, configPath, stateDir: join(home, 'state'), cachePath: join(home, 'state', 'cache.sqlite'), publicDir: join(home, 'public'), launch: launch.deps, log: () => {}, pageSize: scenario.pageSize })
  try {
    await cycle(server)
    const head = server.cache.readView(repo).open.find((row) => row.number === 113)?.headOid ?? ''
    const run = await server.launcher.start({ repo, number: 113, command: 'review-pr', args: ['113'], label: 'Review' })
    // the ingest is held where it reads the reports it stores, as a slow disk would hold it
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    const ingest = server.reports.ingestRun
    server.reports.ingestRun = async (...args) => { await held; return ingest(...args) }
    const child = launch.children.at(-1)!
    await writeFile(join(home, 'agents', 'output', 'PR-113.md'), reviewBody(113, 'fix/sticky-header', head, ['P1']), 'utf8')
    await child.result(reviewResult({ target: { repo, pr: 113 }, reviewed: { kind: 'commit', sha: head }, report: '~/agents/output/PR-113.md', posted: null, notPostedReason: 'ciPending', ci: 'pending' }))
    child.exit(0)
    await waitFor(() => server.cache.getRun(run.id)?.status === 'done')
    let answered = 0
    const asked = Promise.all([
      read<ReportEntry[]>(server, '/api/prs/113/reports').finally(() => { answered += 1 }),
      read<ReportPage>(server, '/api/reports').finally(() => { answered += 1 }),
    ])
    // a list of a PR with no ingest under way is answered meanwhile
    assert.deepEqual((await read<ReportEntry[]>(server, '/api/prs/95/reports')).body, [])
    assert.equal(answered, 0)
    release()
    const [list, page] = await asked
    for (const entries of [list.body, page.body.entries]) assert.deepEqual(entries.filter((entry) => entry.source !== 'github').map((entry) => [entry.source, entry.runId, entry.isCurrentHead, entry.notPostedReason]), [['database', run.id, true, 'ciPending']])
  } finally {
    await server.close()
    await cleanup()
  }
})

test('GET /api/prs/{number}/reports lists the stack\'s report on every layer GitHub marks and on no other PR, and each layer can open it', async () => {
  const { server, home, cleanup } = await startPlain()
  try {
    await cycle(server)
    const dir = join(home, 'agents', 'output')
    await mkdir(dir, { recursive: true })
    const top = server.cache.readView(repo).open.find((row) => row.number === 112)?.headOid ?? ''
    await writeFile(join(dir, 'STACK-112.md'), stackBody(top), 'utf8')
    await writeFile(join(dir, 'STACK-110.md'), stackBody(top), 'utf8')
    const stacksOf = async (number: number): Promise<unknown[]> => (await read<ReportEntry[]>(server, `/api/prs/${number}/reports`)).body
      .filter((entry) => entry.name?.startsWith('STACK-') === true).map((entry) => [entry.source, entry.name, entry.prNumber, entry.reviewedCommit, entry.isCurrentHead, entry.verdict])
    for (const layer of [110, 111, 112]) assert.deepEqual(await stacksOf(layer), [['disk', 'STACK-112.md', layer, top.slice(0, 7), true, 'changesRequested']], `#${layer}`)
    assert.deepEqual(await stacksOf(113), [])
    const opened = await read<{ name: string, raw: string }>(server, '/api/reports/STACK-112.md')
    assert.deepEqual([opened.status, opened.body.name, opened.body.raw], [200, 'STACK-112.md', stackBody(top)])
    for (const [name, status] of [['STACK-999.md', 404], ['STACK-112-codex.md', 400], ['..%2FSTACK-112.md', 400]] as const) assert.equal((await read(server, `/api/reports/${name}`)).status, status, name)
    // a run started from the bottom layer stores its row there; that layer shows the row, the others the file
    const { mtimeMs } = await stat(join(dir, 'STACK-112.md'))
    server.cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, file_name, file_mtime, body_hash, reviewed_oid, body, created_at, ingested_at) VALUES ($repo, 110, \'run-9\', \'review\', \'review-stack\', \'consolidator\', \'done\', \'result\', \'STACK-112.md\', $at, $hash, $top, $body, $at, $at)')
      .run({ repo, at: new Date(mtimeMs).toISOString(), hash: reportHash(stackBody(top)), top, body: stackBody(top) })
    assert.deepEqual((await stacksOf(110)).map((entry) => (entry as unknown[]).slice(0, 5)), [['database', 'STACK-112.md', 110, top, true]])
    for (const layer of [111, 112]) assert.deepEqual((await stacksOf(layer)).map((entry) => (entry as unknown[])[0]), ['disk'], `#${layer}`)
    // the Reports page has it once
    const page = (await read<ReportPage>(server, '/api/reports')).body.entries.filter((entry) => entry.name === 'STACK-112.md')
    assert.deepEqual(page.map((entry) => [entry.source, entry.prNumber]), [['database', 110]])
  } finally {
    await cleanup()
  }
})
