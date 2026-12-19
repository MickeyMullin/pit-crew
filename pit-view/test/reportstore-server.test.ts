// test/reportstore-server.test.ts
// report storage through the real server (section 10 of DESIGN.md, Report storage): the import at server start, which sweeps nothing, the import at the start of each refresh cycle before any GitHub call, the PRs' closing times and the sweep of the cycle's repository after it, and a run's end storing its report through the real launcher. Every fixture is invented
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import type { Runner } from '../src/github.ts'
import { startServer } from '../src/server.ts'
import type { PitServer } from '../src/server.ts'
import { scenario } from './fixtures/scenario.ts'
import { reviewBody } from './fixtures/reports.ts'
import { fakeLaunch, fakeTime, fixtureRunner, reviewResult, tempDir, waitFor } from './helpers.ts'
import type { FakeLaunch } from './helpers.ts'

const repo = scenario.repo
const day = 24 * 60 * 60_000

type Rig = { time: ReturnType<typeof fakeTime>, home: string, reportsDir: string, cachePath: string, launch: FakeLaunch, calls: string[][], hook: { onApi: (() => void) | null }, start: () => Promise<PitServer>, cleanup: () => Promise<void> }

const rig = async (): Promise<Rig> => {
  const { dir: home, cleanup } = await tempDir()
  const configPath = join(home, '.config', 'pit-view', 'config.json')
  await mkdir(dirname(configPath), { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }), 'utf8')
  const reportsDir = join(home, 'agents', 'output')
  await mkdir(reportsDir, { recursive: true })
  const stateDir = join(home, '.local', 'state', 'pit-view')
  const cachePath = join(stateDir, 'cache.sqlite')
  const time = fakeTime()
  const fixtures = fixtureRunner()
  const calls: string[][] = []
  const hook: Rig['hook'] = { onApi: null }
  const runner: Runner = async (args, options) => {
    calls.push(args)
    if (args[0] === 'api') hook.onApi?.()
    return fixtures.runner(args, options)
  }
  const launch = fakeLaunch()
  const start = (): Promise<PitServer> => startServer({
    home, port: 0, runner, clock: time.clock, timers: time.timers, timeZone: scenario.timeZone, configPath, cachePath, stateDir,
    publicDir: join(home, 'public'), launch: launch.deps, log: () => {}, pageSize: scenario.pageSize,
  })
  return { time, home, reportsDir, cachePath, launch, calls, hook, start, cleanup }
}

const cycle = async (server: PitServer): Promise<void> => {
  server.poller.refresh('manual')
  await server.poller.idle()
}

const handRun = reviewBody(113, 'fix/sticky-header', '02a2a602cd0000000000000000000000000000aa', ['P3'])

test('at server start, before any cycle or GitHub call, a hand-run report in the folder is imported, and no sweep runs until a refresh cycle has finished', async () => {
  const r = await rig()
  try {
    // a first start fills the cache with the open PRs, and leaves a report of a PR that closed 20 days ago
    const first = await r.start()
    await cycle(first)
    first.cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, pr_closed_at, body, created_at, ingested_at) VALUES ($repo, 90, \'pr-90@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h\', $closed, \'text\', $closed, $closed)')
      .run({ repo, closed: new Date(Date.parse(scenario.now) - 20 * day).toISOString() })
    // as if the last sweep had never run, so one is due
    first.cache.db.exec('DELETE FROM report_sweeps')
    await first.close()
    await writeFile(join(r.reportsDir, 'PR-113.md'), handRun, 'utf8')
    const before = r.calls.length
    const server = await r.start()
    try {
      assert.deepEqual(server.reports.list(repo, 113).map((row) => [row.fileName, row.ingest, row.runId, row.verdict]), [['PR-113.md', 'file', null, 'clean']])
      assert.equal(r.calls.slice(before).filter((args) => args[0] === 'api').length, 0)
      // the start swept nothing: the sweep waits for a cycle to have read the PRs' states from GitHub
      assert.equal(server.reports.list(repo, 90).length, 1)
      assert.equal(server.cache.lastReportSweep(repo), null)
      await cycle(server)
      assert.deepEqual(server.reports.list(repo, 90), [])
      assert.equal(server.cache.lastReportSweep(repo), new Date(Date.parse(scenario.now)).toISOString())
    } finally {
      await server.close()
    }
  } finally {
    await r.cleanup()
  }
})

test('a PR that closed more than 14 days ago and reopened while Pit View was stopped keeps its reports: the start sweeps nothing on the cached states, and the first cycle sees it open before it sweeps', async () => {
  const r = await rig()
  try {
    const first = await r.start()
    await cycle(first)
    // the cache last saw #113 closed, and its report carries a closing time 20 days old
    first.cache.db.prepare('UPDATE prs SET state = \'closed\' WHERE repo = $repo AND number = 113').run({ repo })
    first.cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, pr_closed_at, body, created_at, ingested_at) VALUES ($repo, 113, \'pr-113@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h113\', $closed, \'text\', $closed, $closed)')
      .run({ repo, closed: new Date(Date.parse(scenario.now) - 20 * day).toISOString() })
    first.cache.db.exec('DELETE FROM report_sweeps')
    await first.close()
    const server = await r.start()
    try {
      assert.equal(server.reports.list(repo, 113).length, 1)
      assert.equal(server.cache.lastReportSweep(repo), null)
      // GitHub lists #113 open again: the cycle clears its closing time, then sweeps
      await cycle(server)
      assert.notEqual(server.cache.lastReportSweep(repo), null)
      assert.deepEqual(server.reports.list(repo, 113).map((row) => [row.body, row.prClosedAt]), [['text', null]])
    } finally {
      await server.close()
    }
  } finally {
    await r.cleanup()
  }
})

test('a refresh cycle sweeps only the repository it refreshed', async () => {
  const r = await rig()
  try {
    const server = await r.start()
    try {
      const other = 'octo-example/comet'
      const closed = new Date(Date.parse(scenario.now) - 20 * day).toISOString()
      for (const [which, number] of [[repo, 90], [other, 90]] as const) {
        server.cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, pr_closed_at, body, created_at, ingested_at) VALUES ($which, $number, \'pr-90@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h\', $closed, \'text\', $closed, $closed)')
          .run({ which, number, closed })
      }
      // a sweep is due, however the start went
      server.cache.db.exec('DELETE FROM report_sweeps')
      await cycle(server)
      assert.notEqual(server.cache.lastReportSweep(repo), null)
      assert.deepEqual(server.reports.list(repo, 90), [])
      assert.equal(server.reports.list(other, 90).length, 1)
      // the sweep is on record for the repository it swept, so the other's own is still due
      assert.equal(server.cache.lastReportSweep(other), null)
    } finally {
      await server.close()
    }
  } finally {
    await r.cleanup()
  }
})

test('each refresh cycle imports the folder before its first GitHub call, and after it sets a closed PR\'s closing time and clears a reopened one\'s', async () => {
  const r = await rig()
  try {
    const server = await r.start()
    try {
      await cycle(server)
      await writeFile(join(r.reportsDir, 'PR-113.md'), handRun, 'utf8')
      // #100 is in the closed search; #113 is open, though its stored report says it had closed
      server.cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, body, created_at, ingested_at) VALUES ($repo, 100, \'pr-100@none\', \'self\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h100\', \'text\', $at, $at)').run({ repo, at: scenario.now })
      server.cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, pr_closed_at, body, created_at, ingested_at) VALUES ($repo, 113, \'pr-113@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h113\', $at, \'old\', \'2026-10-01T00:00:00.000Z\', $at)').run({ repo, at: scenario.now })
      const seen: number[] = []
      r.hook.onApi = () => {
        if (seen.length === 0) seen.push(server.reports.list(repo, 113).filter((row) => row.fileName === 'PR-113.md').length)
      }
      await cycle(server)
      assert.deepEqual(seen, [1], 'the file was stored before the cycle asked GitHub anything')
      assert.deepEqual(server.reports.list(repo, 100).map((row) => row.prClosedAt), ['2026-10-26T13:10:00.000Z'])
      assert.deepEqual(server.reports.list(repo, 113).map((row) => row.prClosedAt), [null, null])
    } finally {
      await server.close()
    }
  } finally {
    await r.cleanup()
  }
})

test('a run that ends stores its report through the real launcher, with the model it was started with', async () => {
  const r = await rig()
  try {
    const server = await r.start()
    try {
      await cycle(server)
      const head = server.cache.readView(repo).open.find((row) => row.number === 113)?.headOid ?? ''
      const run = await server.launcher.start({ repo, number: 113, command: 'review-pr', args: ['113'], label: 'Review' })
      const child = r.launch.children.at(-1)!
      await writeFile(join(r.reportsDir, 'PR-113.md'), reviewBody(113, 'fix/sticky-header', head, ['P1']), 'utf8')
      await child.result(reviewResult({ target: { repo, pr: 113 }, reviewed: { kind: 'commit', sha: head }, report: '~/agents/output/PR-113.md', posted: null, notPostedReason: 'ciPending', ci: 'pending' }))
      child.exit(0)
      await server.launcher.settled(run.id)
      await waitFor(() => server.reports.list(repo, 113).length > 0)
      assert.deepEqual(server.reports.list(repo, 113).map((row) => [row.runId, row.ingest, row.kind, row.reviewedOid, row.model, row.runner, row.modelAccess, row.notPostedReason, row.verdict, row.headRef]), [
        [run.id, 'result', 'review', head, 'sonnet', 'claude', 'claudeSubscription', 'ciPending', 'changesRequested', 'fix/sticky-header'],
      ])
      // the next cycle finds the same file and stores nothing more
      await cycle(server)
      assert.equal(server.reports.list(repo, 113).length, 1)
    } finally {
      await server.close()
    }
  } finally {
    await r.cleanup()
  }
})

test('a slot start\'s report is stored with where its model came from, and a start that read no slot stores none', async () => {
  const r = await rig()
  try {
    const server = await r.start()
    try {
      await cycle(server)
      const head = server.cache.readView(repo).open.find((row) => row.number === 113)?.headOid ?? ''
      const settle = async (request: Parameters<typeof server.launcher.start>[0]): Promise<void> => {
        const run = await server.launcher.start(request)
        const child = r.launch.children.at(-1)!
        await writeFile(join(r.reportsDir, `PR-${request.number}.md`), reviewBody(request.number, 'fix/sticky-header', head, ['P1']), 'utf8')
        await child.result(reviewResult({ target: { repo, pr: request.number }, reviewed: { kind: 'commit', sha: head }, report: `~/agents/output/PR-${request.number}.md`, posted: null, notPostedReason: 'ciPending', ci: 'pending' }))
        child.exit(0)
        await server.launcher.settled(run.id)
      }
      await settle({ repo, number: 113, command: 'review-pr', args: ['113'], label: 'Review', runner: 'claude', choice: { source: 'slot', notice: null, id: 'opus', provider: 'anthropic', model: 'opus' } })
      await waitFor(() => server.reports.list(repo, 113).length > 0)
      assert.deepEqual(server.reports.list(repo, 113).map((row) => [row.model, row.modelId, row.modelChoice]), [['opus', 'opus', 'slot']])
      // a start confirmed on an entry that lists the same runner and model as an earlier one stores the entry it was confirmed with, not the first that matches
      await settle({ repo, number: 111, command: 'review-pr', args: ['111'], label: 'Review', runner: 'claude', choice: { source: 'override', notice: null, id: 'opus-review', provider: 'acme', model: 'opus' } })
      await waitFor(() => server.reports.list(repo, 111).length > 0)
      assert.deepEqual(server.reports.list(repo, 111).map((row) => [row.model, row.modelId, row.provider, row.modelChoice]), [['opus', 'opus-review', 'acme', 'override']])
      // a review in tandem records its reviewers and its consolidator, and the final report carries the consolidator's model, which reads no start's choice
      await settle({ repo, number: 106, command: 'review-pr', args: ['106', '--tandem'], label: 'Tandem review', runner: 'claude', head })
      await waitFor(() => server.reports.list(repo, 106).length > 0)
      assert.deepEqual(server.reports.list(repo, 106).map((row) => [row.model, row.modelChoice]), [['sonnet', null]])
      await settle({ repo, number: 116, command: 'review-pr', args: ['116', '--tandem'], label: 'Tandem review', runner: 'claude', head, choice: { source: 'slot', notice: null, id: 'opus', provider: 'anthropic', model: 'opus', runner: 'claude', secondary: { id: 'gpt-6.1-terra', runner: 'codex', provider: 'openai', model: 'gpt-6.1-terra', notice: null } } })
      await waitFor(() => server.reports.list(repo, 116).length > 0)
      assert.deepEqual(server.reports.list(repo, 116).filter((row) => row.role === 'consolidator').map((row) => [row.role, row.model, row.modelId, row.runner, row.modelChoice]), [['consolidator', 'sonnet', 'sonnet', 'claude', null]])
    } finally {
      await server.close()
    }
  } finally {
    await r.cleanup()
  }
})

test('a refresh cycle on or after Monday at 6:00 runs the weekly sweep the server is due, and one before it runs none, with no timer of its own', async () => {
  const r = await rig()
  try {
    const server = await r.start()
    try {
      // the scenario's clock is Monday 26 October 2026, after 6:00 in New York: the start sweeps nothing, and the first cycle sweeps
      const started = new Date(Date.parse(scenario.now)).toISOString()
      assert.equal(server.cache.lastReportSweep(repo), null)
      await cycle(server)
      assert.equal(server.cache.lastReportSweep(repo), started)
      server.cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, pr_closed_at, body, created_at, ingested_at) VALUES ($repo, 91, \'pr-91@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h\', $closed, \'text\', $closed, $closed)')
        .run({ repo, closed: new Date(Date.parse(scenario.now) - 10 * day).toISOString() })
      // Sunday 1 November: no sweep yet
      r.time.advance(Date.parse('2026-11-01T23:00:00Z') - Date.parse(scenario.now))
      await cycle(server)
      assert.equal(server.cache.lastReportSweep(repo), started)
      // #113 reopened since its report was marked closed 20 days before Monday; the cycle sees it open before it sweeps
      server.cache.db.prepare('INSERT INTO reports (repo, pr_number, group_id, kind, command, role, outcome, ingest, body_hash, pr_closed_at, body, created_at, ingested_at) VALUES ($repo, 113, \'pr-113@none\', \'review\', \'review-pr\', \'consolidator\', \'done\', \'file\', \'h113\', $closed, \'text\', $closed, $closed)')
        .run({ repo, closed: new Date(Date.parse('2026-11-02T14:00:00Z') - 20 * day).toISOString() })
      // Monday 2 November, 9:00 in New York: the cycle sweeps, and #91 closed 17 days before it
      r.time.advance(Date.parse('2026-11-02T14:00:00Z') - r.time.clock.now())
      await cycle(server)
      assert.equal(server.cache.lastReportSweep(repo), '2026-11-02T14:00:00.000Z')
      assert.deepEqual(server.reports.list(repo, 91), [])
      assert.deepEqual(server.reports.list(repo, 113).map((row) => row.prClosedAt), [null])
    } finally {
      await server.close()
    }
  } finally {
    await r.cleanup()
  }
})

// the cache a test opens beside a server is never the server's: this one only checks the file the rig names exists after a start
test('the reports live in the instance\'s own cache file', async () => {
  const r = await rig()
  try {
    const server = await r.start()
    await server.close()
    const cache = openCache({ path: r.cachePath, clock: fakeTime().clock })
    assert.ok(cache.db.prepare('SELECT 1 AS found FROM sqlite_master WHERE name = \'reports\'').get())
    cache.close()
  } finally {
    await r.cleanup()
  }
})
