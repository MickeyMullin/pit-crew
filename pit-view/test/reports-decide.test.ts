// test/reports-decide.test.ts
// what decides from the reports table (sections 5 and 10 of DESIGN.md): self-review detection and the duplicate-run guard read the stored reports, a report written since the last refresh cycle is imported before either reads, and the viewer's comment on GitHub at the head counts for the guard. Driven through the real server, its store, and its scheduler, with a fake gh that never reaches GitHub. Every PR, login, and SHA is the invented scenario's
import assert from 'node:assert/strict'
import { chmod, mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { MineRow, OtherRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { scenario } from './fixtures/scenario.ts'
import { openStream } from './get-new-world.ts'
import { openPage1 } from './helpers.ts'
import { autoRuns, finish, setup } from './scheduler-world.ts'
import type { World } from './scheduler-world.ts'

const reportText = (branch: string, sha: string): string => `Reviewed commit: \`${branch}\` @ \`${sha.slice(0, 7)}\`\nFix attempts: 0\n\n## Summary\n\nNo actionable findings.\n`

// a report file in the reports folder, written as a review command run by hand would write it
const put = async (world: World, name: string, text: string): Promise<void> => {
  const dir = join(world.home, 'agents', 'output')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, name), text, 'utf8')
  const at = new Date(world.time.clock.now())
  await utimes(join(dir, name), at, at)
}

const listed = async (world: World): Promise<void> => {
  world.server.poller.refresh('manual')
  await world.server.poller.idle()
}

const pr = (world: World, number: number): RawOpenPr => {
  const row = world.server.cache.readView(scenario.repo).open.find((entry) => entry.number === number)
  assert.ok(row, `#${number} is open`)
  return row.pr
}

// Run now, which reuses the cycle that just finished, so only the tick's own import can bring in a file written after it
const runNow = async (world: World): Promise<void> => {
  assert.equal(world.server.scheduler.runNow()?.started, true)
  await world.server.scheduler.idle()
}

const yourMove = (world: World): number[] => world.server.poller.openRows()
  .filter((row): row is OtherRow => row.section === 'others' && row.group === 'yourMove' && row.number !== 114 && row.number !== 115)
  .map((row) => row.number)

test('a self-review written since the last cycle is imported by the tick before the guard reads, so the draft is not queued, and its row reads Current from the stored report', async () => {
  const world = await setup({ auto: { others: false, own: true } })
  try {
    await listed(world)
    const draft = pr(world, 103)
    await put(world, 'PR-103.md', reportText(draft.headRefName, draft.headRefOid))
    await runNow(world)
    assert.deepEqual(autoRuns(world).filter((run) => run.number === 103), [])
    const row = world.server.poller.openRows().find((entry) => entry.number === 103) as MineRow | undefined
    assert.equal(row?.selfReview.state, 'current')
    assert.equal(row?.selfReview.file, 'PR-103.md')
    const stored = world.server.reports.list(scenario.repo, 103)
    assert.equal(stored.length, 1)
    assert.equal(row?.selfReview.id, stored[0]?.id)
    // a stale one at an older commit leaves the draft a candidate, and the next tick queues it
    const other = await setup({ auto: { others: false, own: true } })
    try {
      await listed(other)
      await put(other, 'PR-103.md', reportText(draft.headRefName, '0123abc'))
      await runNow(other)
      assert.deepEqual(autoRuns(other).map((run) => run.number), [103])
      assert.equal((other.server.poller.openRows().find((entry) => entry.number === 103) as MineRow | undefined)?.selfReview.state, 'stale')
    } finally {
      await other.cleanup()
    }
  } finally {
    await world.cleanup()
  }
})

test('a tick whose import cannot read the reports folder skips, so a report on disk the table may lack never lets the guard queue the PR again', async () => {
  const world = await setup({ auto: { others: false, own: true } })
  const dir = join(world.home, 'agents', 'output')
  try {
    await listed(world)
    const draft = pr(world, 103)
    await put(world, 'PR-103.md', reportText(draft.headRefName, draft.headRefOid))
    await chmod(dir, 0o000)
    await runNow(world)
    assert.deepEqual(autoRuns(world), [])
    // once the folder reads again, the tick imports the report and the draft stays reviewed at its head
    await chmod(dir, 0o755)
    await runNow(world)
    assert.deepEqual(autoRuns(world).filter((run) => run.number === 103), [])
    assert.equal((world.server.poller.openRows().find((entry) => entry.number === 103) as MineRow | undefined)?.selfReview.state, 'current')
  } finally {
    await chmod(dir, 0o755).catch(() => undefined)
    await world.cleanup()
  }
})

test('a report stored on the other side, as one stored while another viewer was in effect would be, decides nothing: a review of an own PR is no self-review, and a self-review of an Others\' PR does not mark it reviewed', async () => {
  const world = await setup({ auto: { others: true, own: true, concurrency: 20, dailyLimit: 100 }, config: { maxConcurrentReviews: 20 } })
  try {
    await listed(world)
    const draft = pr(world, 103)
    const others = yourMove(world)[0]
    assert.ok(others !== undefined)
    const theirs = pr(world, others)
    await put(world, 'PR-103.md', reportText(draft.headRefName, draft.headRefOid))
    await put(world, `PR-${others}.md`, reportText(theirs.headRefName, theirs.headRefOid))
    // stored as the other side's: the draft as another's PR, the Others' PR as the viewer's own
    const facts = (number: number) => ({ state: 'open' as const, closedAt: null, own: number !== 103, headRef: number === 103 ? draft.headRefName : theirs.headRefName })
    await world.server.reports.importFiles({ repo: scenario.repo, reportsDir: join(world.home, 'agents', 'output'), facts })
    assert.deepEqual(world.server.reports.list(scenario.repo, 103).map((report) => report.kind), ['review'])
    assert.deepEqual(world.server.reports.list(scenario.repo, others).map((report) => report.kind), ['self'])
    await runNow(world)
    const queued = autoRuns(world).map((run) => run.number)
    assert.ok(queued.includes(103))
    assert.ok(queued.includes(others))
    assert.equal((world.server.poller.openRows().find((entry) => entry.number === 103) as MineRow | undefined)?.selfReview.state, 'none')
  } finally {
    await world.cleanup()
  }
})

test('an Others\' PR whose stored report names its head is not queued, and a report on disk for a PR the cache does not know is never stored and decides nothing', async () => {
  const world = await setup({ auto: { others: true, concurrency: 20, dailyLimit: 100 }, config: { maxConcurrentReviews: 20 } })
  try {
    await listed(world)
    const qualifying = yourMove(world)
    assert.ok(qualifying.length >= 2)
    const [reviewed, ...rest] = qualifying as [number, ...number[]]
    const target = pr(world, reviewed)
    await put(world, `PR-${reviewed}.md`, reportText(target.headRefName, target.headRefOid))
    // a PR number the cache has never seen, open or closed
    await put(world, 'PR-9001.md', reportText('feat/nowhere', 'abcdef0'))
    await runNow(world)
    const queued = new Set(autoRuns(world).map((run) => run.number))
    assert.equal(queued.has(reviewed), false)
    for (const number of rest) assert.ok(queued.has(number), `#${number} is queued`)
    assert.deepEqual(world.server.reports.list(scenario.repo, 9001), [])
    // the folder is only read
    assert.deepEqual((await readdir(join(world.home, 'agents', 'output'))).sort(), [`PR-${reviewed}.md`, 'PR-9001.md'].sort())
  } finally {
    await world.cleanup()
  }
})

test('the viewer\'s plain comment at the head keeps an Others\' PR in Your move without it being queued again; a comment that names no commit does not count', async () => {
  // what GitHub says of the PR's comments can change between answers; every other PR is as the fixture has it
  const state: { number: number | null, body: string } = { number: null, body: '' }
  const world = await setup({
    auto: { others: true, concurrency: 20, dailyLimit: 100 },
    config: { maxConcurrentReviews: 20 },
    patch: (node) => {
      if (node.number !== state.number) return
      Object.assign(node, { comments: { totalCount: 1, nodes: [{ databaseId: 9301, author: { login: scenario.viewer }, createdAt: '2026-10-26T13:00:00Z', url: `https://github.com/${scenario.repo}/pull/${node.number}#issuecomment-9301`, body: state.body }] } })
    },
  })
  try {
    await listed(world)
    const number = yourMove(world)[0]
    assert.ok(number !== undefined)
    const target = pr(world, number)
    state.number = number
    // a comment whose Reviewed commit line names no SHA after its @ is at no head
    state.body = `Reviewed commit: \`${target.headRefName}\` @ (not recorded)\n\nLooks fine.\n`
    await listed(world)
    await runNow(world)
    assert.ok(autoRuns(world).some((run) => run.number === number))
  } finally {
    await world.cleanup()
  }
  const commented = await setup({
    auto: { others: true, concurrency: 20, dailyLimit: 100 },
    config: { maxConcurrentReviews: 20 },
    patch: (node) => {
      if (node.number !== state.number) return
      Object.assign(node, { comments: { totalCount: 1, nodes: [{ databaseId: 9301, author: { login: scenario.viewer }, createdAt: '2026-10-26T13:00:00Z', url: `https://github.com/${scenario.repo}/pull/${node.number}#issuecomment-9301`, body: state.body }] } })
    },
  })
  try {
    const number = state.number
    assert.ok(number !== null)
    await listed(commented)
    const target = pr(commented, number)
    state.body = `${reportText(target.headRefName, target.headRefOid)}\n- **P3**\n`
    await listed(commented)
    // a plain comment is no GitHub review, so the PR is still the viewer's move
    const row = commented.server.poller.openRows().find((entry) => entry.number === number) as OtherRow | undefined
    assert.equal(row?.group, 'yourMove')
    await runNow(commented)
    assert.deepEqual(autoRuns(commented).filter((run) => run.number === number), [])
    const log = await (await fetch(`${commented.server.url}/api/auto-review/log`)).json() as { entries: { number: number | null, reason: string | null }[] }
    assert.ok(log.entries.some((entry) => entry.number === number && entry.reason === 'alreadyReviewed'))
  } finally {
    await commented.cleanup()
  }
})

test('a one-PR refresh imports the reports folder before the row is derived again, so a self-review written since the cycle reads on the row', async () => {
  const world = await setup({ auto: { enabled: false } })
  try {
    await listed(world)
    const own = pr(world, 101)
    const before = world.server.poller.openRows().find((entry) => entry.number === 101) as MineRow | undefined
    assert.equal(before?.selfReview.state, 'none')
    await put(world, 'PR-101.md', reportText(own.headRefName, own.headRefOid))
    assert.equal((await world.server.poller.refreshPr(101)).outcome, 'open')
    const after = world.server.poller.openRows().find((entry) => entry.number === 101) as MineRow | undefined
    assert.deepEqual([after?.selfReview.state, after?.selfReview.file, after?.selfReview.reviewedOid], ['current', 'PR-101.md', own.headRefOid.slice(0, 7)])
  } finally {
    await world.cleanup()
  }
})

test('the first cycle ever, on an empty cache with a report already on disk, imports it once its page has brought the PR, so the row reads Current at once', async () => {
  const world = await setup({ auto: { enabled: false } })
  try {
    // #101 as the fixture has it, read from its page rather than from a cache, which must stay empty here
    const known = (await openPage1()).data.repository!.pullRequests.nodes.find((node) => node.number === 101) as RawOpenPr | undefined
    assert.ok(known)
    assert.deepEqual(world.server.cache.readView(scenario.repo).open, [])
    await put(world, 'PR-101.md', reportText(known.headRefName, known.headRefOid))
    await listed(world)
    const row = world.server.poller.openRows().find((entry) => entry.number === 101) as MineRow | undefined
    assert.deepEqual([row?.selfReview.state, row?.selfReview.file], ['current', 'PR-101.md'])
  } finally {
    await world.cleanup()
  }
})

test('nothing is imported while the viewer is unresolved, so an own PR\'s report found at a restart is stored as a self-review once gh has said who the viewer is, never as a review of someone else\'s PR', async () => {
  const world = await setup({ auto: { enabled: false } })
  try {
    await listed(world)
    const own = pr(world, 101)
    await put(world, 'PR-101.md', reportText(own.headRefName, own.headRefOid))
    // the config names no viewer from here on, and gh's own config names none, so the restart knows the PRs and not whose they are
    const config = JSON.parse(await readFile(world.configPath, 'utf8')) as Record<string, unknown>
    await writeFile(world.configPath, JSON.stringify({ ...config, viewer: '' }), 'utf8')
    await world.restart()
    assert.deepEqual(world.server.reports.list(scenario.repo, 101), [])
    await listed(world)
    assert.deepEqual(world.server.reports.list(scenario.repo, 101).map((report) => report.kind), ['self'])
    assert.equal((world.server.poller.openRows().find((entry) => entry.number === 101) as MineRow | undefined)?.selfReview.state, 'current')
  } finally {
    await world.cleanup()
  }
})

test('a self-review Pit View ran is on its row as soon as its report is stored, with the stored report\'s id and no file, and open pages are sent the row without waiting for a cycle', async () => {
  const world = await setup({ auto: { others: false, own: true } })
  try {
    await listed(world)
    await runNow(world)
    const run = autoRuns(world).find((entry) => entry.number === 103)
    assert.ok(run)
    const draft = pr(world, 103)
    const page = await openStream(world.server.url, 'client=c1&visible=false&paused=true')
    try {
      await finish(world, run, { reviewed: { kind: 'commit', sha: draft.headRefOid } })
      const sent = await page.until((patch) => patch.rows.some((row) => row.number === 103 && (row as MineRow).selfReview.id !== null))
      const [stored] = world.server.reports.list(scenario.repo, 103)
      assert.deepEqual([stored?.kind, stored?.ingest], ['self', 'result'])
      const row = sent.rows.find((entry) => entry.number === 103) as MineRow | undefined
      assert.deepEqual([row?.selfReview.state, row?.selfReview.id, row?.selfReview.file], ['current', stored?.id, null])
      // the id opens the stored text, whatever is in the reports folder now
      await put(world, 'PR-103.md', 'written over')
      const opened = await fetch(`${world.server.url}/api/stored-reports/${row?.selfReview.id}`)
      assert.equal((await opened.json() as { raw: string }).raw, stored?.body)
    } finally {
      page.close()
    }
  } finally {
    await world.cleanup()
  }
})

test('GET /api/stored-reports/<id> serves the self-review the row names after its file is written over or deleted, and nothing of another repository', async () => {
  const world = await setup({ auto: { others: false, own: true } })
  try {
    await listed(world)
    const draft = pr(world, 103)
    const text = `${reportText(draft.headRefName, draft.headRefOid)}\n<script>alert(1)</script>\n`
    await put(world, 'PR-103.md', text)
    await listed(world)
    const row = world.server.poller.openRows().find((entry) => entry.number === 103) as MineRow | undefined
    const id = row?.selfReview.id
    assert.ok(id != null)
    const read = async (what: string | number) => {
      const answer = await fetch(`${world.server.url}/api/stored-reports/${what}`)
      return { status: answer.status, body: await answer.json() as Record<string, unknown> }
    }
    const before = await read(id)
    assert.equal(before.status, 200)
    assert.deepEqual(Object.keys(before.body).sort(), ['html', 'modifiedAt', 'name', 'raw'])
    assert.deepEqual([before.body.name, before.body.raw, before.body.modifiedAt], ['PR-103.md', text, row?.selfReview.at])
    assert.match(String(before.body.html), /<h2>Summary<\/h2>/)
    assert.ok(!String(before.body.html).includes('<script'))
    await put(world, 'PR-103.md', 'written over')
    assert.deepEqual(await read(id), before)
    await rm(join(world.home, 'agents', 'output', 'PR-103.md'))
    assert.deepEqual(await read(id), before)
    assert.equal((await fetch(`${world.server.url}/api/reports/PR-103.md`)).status, 404)
    assert.deepEqual(await read(id + 999), { status: 404, body: { error: `no stored report ${id + 999}` } })
    for (const bad of ['0', 'abc', '-1', '1.5', 'PR-103.md']) assert.equal((await read(bad)).status, 400, bad)
    world.server.cache.db.prepare('UPDATE reports SET repo = ? WHERE id = ?').run('octo-example/elsewhere', id)
    assert.equal((await read(id)).status, 404)
  } finally {
    await world.cleanup()
  }
})
