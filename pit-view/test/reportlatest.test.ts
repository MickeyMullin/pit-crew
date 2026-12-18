// test/reportlatest.test.ts
// GET /api/prs/{number}/reports/latest and its aliases GET /pr/{number} and GET /api/pr/{number} (section 3 of DESIGN.md, HTTP API): a PR's newest stored report that nothing superseded, a review or a self-review unless kind asks otherwise, with the reports folder imported first and nothing else written. Every fixture is invented
import assert from 'node:assert/strict'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DatabaseSync } from 'node:sqlite'
import { hashToken } from '../src/tokens.ts'
import { ask, startPlain } from './api-world.ts'
import { fixBody, reviewBody } from './fixtures/reports.ts'
import { scenario } from './fixtures/scenario.ts'

const repo = scenario.repo
// an invented read token, and the tokens.json that knows it
const readToken = 'pv_invented-read-token-for-the-latest-tests-01'
const tokensFile = `${JSON.stringify([{ name: 'fixer', scope: 'read', sha256: hashToken(readToken), createdAt: '2026-12-01T09:00:00.000Z' }], null, 2)}\n`
// #113's head in the open-PR fixture
const head113 = '02a2a602cde66dc3d2ba258865f2684382c6df9a'

type Row = {
  number: number, kind: 'review' | 'self' | 'fix', role?: 'consolidator' | 'reviewer', createdAt: string, body: string, reviewedOid?: string | null, verdict?: string | null,
  findings?: unknown[] | null, supersededAt?: string | null, runId?: number | null, slot?: number | null, tandem?: boolean, postedForm?: string | null, postedUrl?: string | null, postedAt?: string | null, notPostedReason?: string | null,
}

// one row as an ingest would have stored it, written straight into the table
const insert = (db: DatabaseSync, row: Row): number => Number(db.prepare(`INSERT INTO reports (repo, pr_number, run_id, group_id, kind, command, role, slot, tandem, reviewed_oid, outcome, verdict, findings, posted_form, posted_url, posted_at, not_posted_reason, ingest, body_hash, superseded_at, body, created_at, ingested_at)
  VALUES ($repo, $number, $runId, $group, $kind, $command, $role, $slot, $tandem, $reviewed, 'done', $verdict, $findings, $postedForm, $postedUrl, $postedAt, $notPosted, $ingest, $hash, $superseded, $body, $createdAt, $createdAt)`).run({
  repo, number: row.number, runId: row.runId ?? null, group: row.runId === undefined || row.runId === null ? `pr-${row.number}@none` : `run-${row.runId}`, kind: row.kind,
  command: row.kind === 'fix' ? 'fix-pr' : 'review-pr', role: row.role ?? 'consolidator', slot: row.slot ?? null, tandem: row.tandem === true ? 1 : 0, reviewed: row.reviewedOid ?? null,
  verdict: row.verdict ?? null, findings: row.findings === undefined || row.findings === null ? null : JSON.stringify(row.findings), postedForm: row.postedForm ?? null, postedUrl: row.postedUrl ?? null,
  postedAt: row.postedAt ?? null, notPosted: row.notPostedReason ?? null, ingest: row.runId === undefined || row.runId === null ? 'file' : 'result', hash: `hash-${row.body}`, superseded: row.supersededAt ?? null,
  body: row.body, createdAt: row.createdAt,
}).lastInsertRowid)

// one refresh cycle, so the cache holds the open PRs and their heads
const cycle = async (server: { poller: { refresh: (why: 'manual') => unknown, idle: () => Promise<void> } }): Promise<void> => {
  server.poller.refresh('manual')
  await server.poller.idle()
}

const getJson = async (port: number, path: string): Promise<{ status: number, body: Record<string, unknown> }> => {
  const answer = await ask(port, 'GET', path)
  return { status: answer.status, body: JSON.parse(answer.body) as Record<string, unknown> }
}

const findings = [{ priority: 'P1', summary: 'An invented race in the retry loop', files: ['src/retry.ts'] }, { priority: 'P3', summary: 'An invented naming nit', files: [] }]

test('the latest stored review of a PR: a superseded report, a fix report, and a tandem\'s reviewer drafts are skipped, and the answer carries the verdict, commit, head match, post, findings, and body', async () => {
  const { server, runner, cleanup } = await startPlain()
  try {
    await cycle(server)
    const db = server.cache.db
    insert(db, { number: 113, kind: 'review', createdAt: '2026-03-01T10:00:00.000Z', body: 'old review', reviewedOid: '1111111', verdict: 'clean', supersededAt: '2026-03-02T10:00:00.000Z' })
    const wanted = insert(db, {
      number: 113, kind: 'review', runId: 41, tandem: true, createdAt: '2026-03-02T10:00:00.000Z', body: 'the consolidated review', reviewedOid: head113, verdict: 'changesRequested', findings,
      notPostedReason: 'CI had not finished',
    })
    // the tandem's drafts are newer rows of the same run, and never the answer
    insert(db, { number: 113, kind: 'review', role: 'reviewer', runId: 41, slot: 1, tandem: true, createdAt: '2026-03-02T10:05:00.000Z', body: 'draft one', reviewedOid: head113, verdict: 'clean' })
    insert(db, { number: 113, kind: 'review', role: 'reviewer', runId: 41, slot: 2, tandem: true, createdAt: '2026-03-02T10:06:00.000Z', body: 'draft two', reviewedOid: head113, verdict: 'clean' })
    // a fix report newer than the review is not a review finding
    const fix = insert(db, { number: 113, kind: 'fix', createdAt: '2026-03-03T10:00:00.000Z', body: 'the fix report', reviewedOid: head113 })
    // another PR's newer review is another PR's
    insert(db, { number: 114, kind: 'review', createdAt: '2026-03-04T10:00:00.000Z', body: 'another PR', verdict: 'clean' })
    const callsBefore = runner.calls.length
    const rowsBefore = server.reports.list(repo).length

    const latest = await getJson(server.port, '/api/prs/113/reports/latest')
    assert.equal(latest.status, 200)
    assert.deepEqual(latest.body, {
      id: wanted, repo, prNumber: 113, kind: 'review', verdict: 'changesRequested', reviewedCommit: head113, isCurrentHead: true, createdAt: '2026-03-02T10:00:00.000Z',
      posted: null, notPostedReason: 'CI had not finished', findings, body: 'the consolidated review', importProblem: null,
    })

    // the fix report is there when asked for by kind
    const fixed = await getJson(server.port, '/api/prs/113/reports/latest?kind=fix')
    assert.equal(fixed.status, 200)
    assert.equal(fixed.body.id, fix)
    assert.equal(fixed.body.kind, 'fix')
    assert.equal(fixed.body.body, 'the fix report')
    // and a self-review is asked for alone: #113 has none
    const self = await getJson(server.port, '/api/prs/113/reports/latest?kind=self')
    assert.deepEqual([self.status, self.body], [404, { error: 'PR #113 has no stored self-review report' }])

    // a read: no GitHub call, and the table is as it was
    assert.equal(runner.calls.length, callsBefore)
    assert.equal(server.reports.list(repo).length, rowsBefore)
  } finally {
    await cleanup()
  }
})

test('the aliases GET /pr/{number} and GET /api/pr/{number} answer the same body, 404, and 400s as the full path, kind query included, and a read token reads through them', async () => {
  const { server, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile } })
  try {
    await cycle(server)
    const db = server.cache.db
    insert(db, { number: 113, kind: 'review', createdAt: '2026-03-02T10:00:00.000Z', body: 'a review', reviewedOid: '0000000', verdict: 'clean', postedForm: 'approve', postedUrl: 'https://github.com/octo-example/orbit/pull/113#pullrequestreview-1', postedAt: '2026-03-02T10:01:00.000Z' })
    insert(db, { number: 113, kind: 'fix', createdAt: '2026-03-03T10:00:00.000Z', body: 'a fix' })
    for (const query of ['', '?kind=fix', '?kind=review']) {
      const full = await ask(server.port, 'GET', `/api/prs/113/reports/latest${query}`)
      assert.equal(full.status, 200)
      for (const alias of ['/pr/113', '/api/pr/113']) {
        const short = await ask(server.port, 'GET', `${alias}${query}`)
        assert.deepEqual([short.status, short.type, short.body], [full.status, full.type, full.body], `${alias}${query}`)
      }
      // a read token reads the bare alias too, though the static fallback beside it takes no token
      const withToken = await ask(server.port, 'GET', `/pr/113${query}`, { Authorization: `Bearer ${readToken}` })
      assert.deepEqual([withToken.status, withToken.body], [full.status, full.body], `bearer /pr/113${query}`)
    }
    const review = JSON.parse((await ask(server.port, 'GET', '/api/pr/113')).body) as Record<string, unknown>
    // the reviewed commit is not the cached head's prefix, and the post is the one on record
    assert.equal(review.isCurrentHead, false)
    assert.deepEqual(review.posted, { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/113#pullrequestreview-1', at: '2026-03-02T10:01:00.000Z' })
    assert.equal(review.findings, null)
    // no report: the same 404 on both
    const missingFull = await ask(server.port, 'GET', '/api/prs/120/reports/latest')
    assert.equal(missingFull.status, 404)
    assert.deepEqual(JSON.parse(missingFull.body), { error: 'PR #120 has no stored review or self-review report' })
    for (const alias of ['/pr/120', '/api/pr/120']) {
      const missingShort = await ask(server.port, 'GET', alias)
      assert.deepEqual([missingShort.status, missingShort.body], [missingFull.status, missingFull.body], alias)
    }
    // a bad kind and a bad number are 400 on all three
    for (const path of ['/api/prs/113/reports/latest?kind=draft', '/api/pr/113?kind=draft', '/pr/113?kind=draft', '/api/pr/113?kind=review&kind=fix', '/pr/113?kind=review&kind=fix', '/api/pr/0', '/pr/0', '/api/prs/abc/reports/latest', '/pr/abc']) {
      assert.equal((await ask(server.port, 'GET', path)).status, 400, path)
    }
    // the bare alias is a GET alone, and the static fallback still answers the paths beside it
    const posted = await ask(server.port, 'POST', '/pr/113', { Origin: server.url })
    assert.deepEqual([posted.status, posted.allow], [405, 'GET'])
    assert.equal((await ask(server.port, 'GET', '/pr/113/more')).status, 404)
    assert.equal((await ask(server.port, 'GET', '/')).status, 200)
  } finally {
    await cleanup()
  }
})

test('a report file written to the reports folder just before the call is imported first and answered; a PR the cache does not hold has no head to compare', async () => {
  const { server, runner, home, cleanup } = await startPlain()
  try {
    await cycle(server)
    const dir = join(home, 'agents', 'output')
    await mkdir(dir, { recursive: true })
    assert.equal((await ask(server.port, 'GET', '/api/pr/113')).status, 404)
    const text = reviewBody(113, 'fix/sticky-header', head113, ['P1'])
    await writeFile(join(dir, 'PR-113.md'), text, 'utf8')
    // a fix report beside it is imported too, and still not the default answer
    await writeFile(join(dir, 'FIX-113.md'), fixBody(113, 'fix/sticky-header', head113), 'utf8')
    const callsBefore = runner.calls.length
    const found = await getJson(server.port, '/api/prs/113/reports/latest')
    assert.equal(found.status, 200)
    assert.equal(found.body.kind, 'review')
    assert.equal(found.body.body, text)
    assert.equal(found.body.verdict, 'changesRequested')
    assert.equal(found.body.reviewedCommit, head113.slice(0, 7))
    assert.equal(found.body.isCurrentHead, true)
    assert.equal(found.body.findings, null)
    assert.equal(found.body.importProblem, null)
    assert.equal(runner.calls.length, callsBefore)
    // asked again, the same row: the import stored it once
    assert.equal((await getJson(server.port, '/api/pr/113')).body.id, found.body.id)
    assert.equal(server.reports.list(repo, 113).filter((row) => row.kind === 'review').length, 1)

    // a row of a PR the cache does not hold: its head is unknown
    insert(server.cache.db, { number: 9001, kind: 'review', createdAt: '2026-03-02T10:00:00.000Z', body: 'an uncached PR', reviewedOid: 'abcdef1', verdict: 'clean' })
    assert.equal((await getJson(server.port, '/api/pr/9001')).body.isCurrentHead, null)
  } finally {
    await cleanup()
  }
})

test('a self-review is the default answer on the viewer\'s own PR, and the newer of a review and a self-review that nothing superseded wins', async () => {
  const { server, cleanup } = await startPlain()
  try {
    await cycle(server)
    const db = server.cache.db
    insert(db, { number: 130, kind: 'review', createdAt: '2026-03-01T10:00:00.000Z', body: 'a review from before' })
    const self = insert(db, { number: 130, kind: 'self', createdAt: '2026-03-05T10:00:00.000Z', body: 'a self-review' })
    const answer = await getJson(server.port, '/api/pr/130')
    assert.deepEqual([answer.body.id, answer.body.kind], [self, 'self'])
    // ties on the report's own time fall to the higher id
    const later = insert(db, { number: 130, kind: 'review', createdAt: '2026-03-05T10:00:00.000Z', body: 'the same moment' })
    assert.equal((await getJson(server.port, '/api/pr/130')).body.id, later)
  } finally {
    await cleanup()
  }
})

test('an import that is not whole is said in importProblem: a reports folder that cannot be listed, and a file of the PR that cannot be read, answer the stored report with why it may be stale', { skip: process.getuid?.() === 0 ? 'root reads any file' : false }, async () => {
  const { server, home, logs, cleanup } = await startPlain()
  const dir = join(home, 'agents', 'output')
  try {
    await cycle(server)
    await mkdir(dir, { recursive: true })
    insert(server.cache.db, { number: 113, kind: 'review', createdAt: '2026-03-02T10:00:00.000Z', body: 'the stored review', reviewedOid: '0000000', verdict: 'clean' })
    // a file of the PR that cannot be read
    await writeFile(join(dir, 'PR-113.md'), reviewBody(113, 'fix/sticky-header', head113, ['P1']), 'utf8')
    await chmod(join(dir, 'PR-113.md'), 0o000)
    // another PR's unreadable file is not this PR's problem
    await writeFile(join(dir, 'PR-114.md'), 'another PR', 'utf8')
    await chmod(join(dir, 'PR-114.md'), 0o000)
    const unreadable = await getJson(server.port, '/api/prs/113/reports/latest')
    assert.equal(unreadable.status, 200)
    assert.equal(unreadable.body.body, 'the stored review')
    assert.match(String(unreadable.body.importProblem), /^cannot read PR-113\.md: /)
    assert.doesNotMatch(String(unreadable.body.importProblem), /PR-114/)
    await chmod(join(dir, 'PR-113.md'), 0o600)
    await chmod(join(dir, 'PR-114.md'), 0o600)
    // a folder that cannot be listed
    await chmod(dir, 0o000)
    const unlisted = await getJson(server.port, '/pr/113')
    assert.equal(unlisted.status, 200)
    assert.equal(unlisted.body.body, 'the stored review')
    assert.match(String(unlisted.body.importProblem), /^cannot list the reports folder: .*agents\/output/)
    // and with no stored report, the 404 says the import was not whole
    const missing = await getJson(server.port, '/pr/120')
    assert.equal(missing.status, 404)
    assert.match(String(missing.body.error), /^PR #120 has no stored review or self-review report; the reports folder could not be imported first: cannot list /)
    assert.ok(logs.some((line) => line.startsWith('reports: the import of PR #113\'s files from ~/agents/output was not whole: cannot list ')), logs.join('\n'))
    // readable again, the file is imported and answered, and nothing is said
    await chmod(dir, 0o700)
    const whole = await getJson(server.port, '/pr/113')
    assert.equal(whole.body.importProblem, null)
    assert.equal(whole.body.verdict, 'changesRequested')
  } finally {
    await chmod(dir, 0o700).catch(() => {})
    await cleanup()
  }
})

test('a missing reports folder is no import problem', async () => {
  const { server, cleanup } = await startPlain()
  try {
    await cycle(server)
    insert(server.cache.db, { number: 113, kind: 'review', createdAt: '2026-03-02T10:00:00.000Z', body: 'the stored review' })
    assert.equal((await getJson(server.port, '/pr/113')).body.importProblem, null)
  } finally {
    await cleanup()
  }
})
