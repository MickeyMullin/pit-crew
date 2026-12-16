// test/get-new.test.ts
// Get new (POST /api/prs/new): one small query for open PRs the cache has never held, added in place and sent as a patch, outside any cycle. Every case runs against the fake GitHub in test/get-new-world.ts over the invented fixtures; the expected counts and groups are read from the fixtures' own descriptions (test/fixtures/scenario.ts), not from the code under test. Real GitHub and a browser are not exercised
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { MineRow, OpenRow } from '../src/derive.ts'
import { fetchNewPrs, GhError, newPrsQuery, openPrsQuery, singlePrQuery } from '../src/github.ts'
import { createGh } from '../src/github.ts'
import { createPoller } from '../src/poller.ts'
import type { NewPrsResult, Patch, View } from '../src/poller.ts'
import type { StoredReview } from '../src/reportstore.ts'
import { scenario } from './fixtures/scenario.ts'
import { copyOf, createWorld, gate, isQuery, newCalls, openStream, setup } from './get-new-world.ts'
import type { Harness } from './get-new-world.ts'
import { fakeRunner, fakeTime, ok, within } from './helpers.ts'

// the fixtures' cycle, counted by hand from test/fixtures/scenario.ts: Mine holds 101, 102, 103 (a draft), 104, and 120; Others' holds 13 PRs, of which 119 is its one draft and 114 and 115 its two bots, so 12 open
const fixtureCounts = { mine: { open: 5, drafts: 1 }, others: { open: 12, drafts: 1 } }

const post = async (base: string, body?: string, headers: Record<string, string> = {}): Promise<{ status: number, body: Record<string, unknown> }> => {
  const response = await fetch(`${base}/api/prs/new`, { method: 'POST', headers, body })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

const getNew = async (h: Harness): Promise<NewPrsResult> => {
  const answer = await post(h.base)
  assert.equal(answer.status, 200)
  return answer.body as unknown as NewPrsResult
}

const view = async (h: Harness): Promise<View> => await (await fetch(`${h.base}/api/view`)).json() as View

const rowsOf = (shown: View): OpenRow[] => [...shown.mine.groups, ...shown.others.groups].flatMap((group) => group.rows as OpenRow[])

// where each row sits: its number, section, and group
const placeOf = (shown: View, number: number): [number, string, string] | undefined => {
  const row = rowsOf(shown).find((entry) => entry.number === number)
  return row === undefined ? undefined : [row.number, row.section, row.group]
}

// what the cache holds of every PR of the repository, open or closed, as it was written
const cacheRows = (h: Harness): string[] =>
  h.server.cache.readView(scenario.repo).open.map((row) => JSON.stringify([row.number, row.fetchedAt, row.cycle, row.pr]))

// someone opens a PR and asks the viewer to review it: Your move, by section 5's first Others' rule
const askingViewer = { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User' as const, login: scenario.viewer } }] } }

const done = (found: number[], mine: number[], others: number[]): NewPrsResult =>
  ({ repo: scenario.repo, outcome: 'done', found, mine, others, joined: false, error: null, errorKind: null })

test('the new-PR query asks for the open PRs newest created first, a page of ten at a time, with exactly the open query\'s PR fields', () => {
  assert.match(newPrsQuery, /^query NewPullRequests\(/)
  assert.match(newPrsQuery, /pullRequests\(states: OPEN, orderBy: \{ field: CREATED_AT, direction: DESC \}, first: \$first, after: \$after\)/)
  assert.doesNotMatch(newPrsQuery, /mutation/)
  // the PR fields, from the first to the last, are the same text in all three queries
  const fields = (query: string): string => query.slice(query.indexOf('number title url isDraft'), query.lastIndexOf('HeadRefForcePushedEvent'))
  assert.ok(fields(openPrsQuery).length > 1000)
  assert.equal(fields(newPrsQuery), fields(openPrsQuery))
  assert.equal(fields(singlePrQuery), fields(openPrsQuery))
})

test('fetchNewPrs reads page after page up to the first PR it knows, skips a PR a page repeats, and refuses a repository GitHub does not show', async () => {
  // three pages of two, newest created first: 125 and 124, then 124 again (a PR opened meanwhile moved the list down) and 123, then 122 and 113, which is known
  const pages: Record<string, { numbers: number[], next: string | null }> = {
    start: { numbers: [125, 124], next: 'p2' },
    p2: { numbers: [124, 123], next: 'p3' },
    p3: { numbers: [122, 113], next: 'p4' },
  }
  const nodes = async (numbers: number[]) => Promise.all(numbers.map((number) => copyOf(113, number, '2026-10-26T13:00:00Z')))
  const asked: (string | undefined)[] = []
  const runner = fakeRunner(async (args) => {
    if (args[0] === 'auth') return ok('token\n')
    if (!args.includes('owner=octo-example')) return ok(JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 10, resetAt: '2026-10-26T15:00:00Z' }, repository: null } }))
    const after = args.find((arg) => arg.startsWith('after='))?.slice(6)
    asked.push(after)
    const page = pages[after ?? 'start']!
    return ok(JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 10, resetAt: '2026-10-26T15:00:00Z' }, repository: { defaultBranchRef: { name: 'main' }, pullRequests: { pageInfo: { hasNextPage: page.next !== null, endCursor: page.next }, nodes: await nodes(page.numbers) } } } }))
  })
  const gh = createGh(runner.runner)
  const found = await fetchNewPrs(gh, scenario.repo, (number) => number === 113, 2)
  assert.deepEqual([found.prs.map((entry) => entry.number), found.pages, found.defaultBranch], [[125, 124, 123, 122], 3, 'main'])
  assert.deepEqual(asked, [undefined, 'p2', 'p3'])
  // a list with nothing known ends at its last page
  pages.p3 = { numbers: [122], next: null }
  assert.deepEqual((await fetchNewPrs(gh, scenario.repo, () => false, 2)).prs.map((entry) => entry.number), [125, 124, 123, 122])
  await assert.rejects(fetchNewPrs(gh, 'octo-example-gone/orbit', () => false), (error: unknown) => error instanceof GhError && error.kind === 'graphql')
})

test('the cache adds a PR for Get new only when it holds no row for it, open or closed, and only when no newer read of the whole repository passed it', async () => {
  const h = await setup()
  try {
    const cache = h.server.cache
    // a PR the cache holds open: nothing is written over it
    const held = cache.readPr(scenario.repo, 101)
    assert.equal(cache.addPr(scenario.repo, await copyOf(101, 101, '2026-10-26T13:00:00Z'), 'main', cache.beginRefresh()), null)
    assert.deepEqual(cache.readPr(scenario.repo, 101), held)
    // a PR the cache holds closed: it stays closed
    assert.equal(cache.closePr(scenario.repo, 104), true)
    assert.equal(cache.addPr(scenario.repo, await copyOf(104, 104, '2026-10-26T13:00:00Z'), 'main', cache.beginRefresh()), null)
    assert.equal(cache.readPr(scenario.repo, 104)?.state, 'closed')
    // a read that began before a cycle that listed every open PR loses to it
    const early = cache.beginRefresh()
    h.time.advance(60_000)
    h.server.poller.refresh('manual')
    await h.server.poller.idle()
    assert.equal(cache.addPr(scenario.repo, await copyOf(113, 130, '2026-10-26T13:00:00Z'), 'main', early), null)
    assert.equal(cache.readPr(scenario.repo, 130), null)
    // a PR it has never held, read after that cycle, is added as current
    const added = cache.addPr(scenario.repo, await copyOf(113, 131, '2026-10-26T13:00:00Z'), 'main', cache.beginRefresh())
    assert.deepEqual([added?.number, added?.state, added?.freshness.state], [131, 'open', 'current'])
    assert.equal(cache.readPr(scenario.repo, 131)?.pr.title, 'invented PR 131')
  } finally {
    await h.cleanup()
  }
})

test('with no new PR, Get new answers No new with one read of GitHub, sends no patch, and changes nothing in the cache or the cycles', async () => {
  const h = await setup()
  try {
    const before = cacheRows(h)
    const version = h.server.poller.version()
    const calls = h.world.runner.calls.length
    assert.deepEqual(await getNew(h), done([], [], []))
    // one call, a read: the new-PR query for ten PRs of the repository
    const made = h.world.runner.calls.slice(calls).filter((call) => call.args[0] === 'api')
    assert.equal(made.length, 1)
    assert.ok(isQuery(made[0]!.args, 'NewPullRequests'))
    assert.deepEqual(newCalls(h.world).map((args) => [args[1], args.includes('-X') || args.includes('--method')]), [['graphql', false]])
    assert.ok(made[0]!.args.includes('first=10') && made[0]!.args.includes('owner=octo-example') && made[0]!.args.includes('name=orbit'))
    assert.equal(h.server.poller.version(), version)
    assert.deepEqual(cacheRows(h), before)
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.id, 1)
    assert.equal(h.server.cache.runningCycle(), null)
  } finally {
    await h.cleanup()
  }
})

test('one new PR of the viewer\'s lands in Mine, in place, as a patch to a paused page, with no cycle', async () => {
  const h = await setup()
  try {
    // a copy of #104, the viewer's PR with a user and a team requested and no review: Waiting for user action
    h.world.opened.push({ pr: await copyOf(104, 121, '2026-10-26T13:00:00Z'), listed: true })
    const paused = await openStream(h.base, 'client=tab-1&visible=true&paused=true')
    const before = cacheRows(h)
    assert.deepEqual(await getNew(h), done([121], [121], []))
    const patch: Patch = await paused.until((next) => next.rows.some((row) => row.number === 121))
    paused.close()
    assert.deepEqual(patch.rows.map((row) => [row.number, row.section, row.group, row.title, row.freshness.state]), [[121, 'mine', 'awaitingReview', 'invented PR 121', 'current']])
    assert.deepEqual(patch.removed, [])
    assert.deepEqual(patch.counts, { mine: { open: 6, drafts: 1 }, others: fixtureCounts.others })
    assert.equal(patch.sync, undefined)
    // every PR cached before is just as it was, and the new one is added beside them
    assert.deepEqual(cacheRows(h).filter((row) => !row.startsWith('[121,')), before)
    const shown = await view(h)
    assert.deepEqual(placeOf(shown, 121), [121, 'mine', 'awaitingReview'])
    assert.deepEqual(shown.counts, { mine: { open: 6, drafts: 1 }, others: fixtureCounts.others })
    assert.equal(h.server.cache.latestCycle(scenario.repo)?.id, 1)
    assert.equal(h.server.cache.runningCycle(), null)
  } finally {
    await h.cleanup()
  }
})

test('one new PR of someone else\'s lands in Others\', by the same rules as any row', async () => {
  const h = await setup()
  try {
    // a copy of #113, sam-tran's PR with no reviews, now asking the viewer for one
    h.world.opened.push({ pr: await copyOf(113, 122, '2026-10-26T12:00:00Z', askingViewer), listed: true })
    assert.deepEqual(await getNew(h), done([122], [], [122]))
    const shown = await view(h)
    assert.deepEqual(placeOf(shown, 122), [122, 'others', 'yourMove'])
    assert.deepEqual(shown.counts, { mine: fixtureCounts.mine, others: { open: 13, drafts: 1 } })
  } finally {
    await h.cleanup()
  }
})

test('several new PRs across both tables are all added, newest first, each to its own table', async () => {
  const h = await setup()
  try {
    h.world.opened.push(
      { pr: await copyOf(113, 123, '2026-10-26T11:00:00Z', { ...askingViewer, author: { __typename: 'User', login: 'lee-park', avatarUrl: 'https://avatars.example.test/lee-park' } }), listed: true },
      { pr: await copyOf(104, 121, '2026-10-26T13:00:00Z'), listed: true },
      { pr: await copyOf(113, 122, '2026-10-26T12:00:00Z', askingViewer), listed: true },
    )
    const stream = await openStream(h.base, 'client=tab-1&visible=false&paused=false')
    assert.deepEqual(await getNew(h), done([121, 122, 123], [121], [122, 123]))
    // one patch carries all three
    const patch = await stream.until((next) => next.rows.some((row) => row.number === 121))
    stream.close()
    assert.deepEqual(patch.rows.map((row) => row.number).sort(), [121, 122, 123])
    const shown = await view(h)
    assert.deepEqual([121, 122, 123].map((number) => placeOf(shown, number)), [[121, 'mine', 'awaitingReview'], [122, 'others', 'yourMove'], [123, 'others', 'yourMove']])
    assert.deepEqual(shown.counts, { mine: { open: 6, drafts: 1 }, others: { open: 14, drafts: 1 } })
  } finally {
    await h.cleanup()
  }
})

test('the walk stops at the first PR the cache holds, which is never refreshed or rewritten, and nothing past it is added', async () => {
  const h = await setup()
  try {
    // #113, the newest cached PR, has been retitled on GitHub since the cycle; #124 was opened before it was created but never cached
    h.world.changed.set(113, { title: 'retitled on GitHub', updatedAt: '2026-10-26T13:30:00Z' })
    h.world.opened.push(
      { pr: await copyOf(104, 121, '2026-10-26T13:00:00Z'), listed: true },
      { pr: await copyOf(113, 124, '2026-10-26T09:00:00Z'), listed: false },
    )
    const before = cacheRows(h)
    const stream = await openStream(h.base, 'client=tab-1&visible=false&paused=false')
    assert.deepEqual(await getNew(h), done([121], [121], []))
    const patch = await stream.until((next) => next.rows.some((row) => row.number === 121))
    stream.close()
    assert.deepEqual(patch.rows.map((row) => row.number), [121])
    assert.deepEqual(cacheRows(h).filter((row) => !row.startsWith('[121,')), before)
    const shown = await view(h)
    assert.equal(rowsOf(shown).find((row) => row.number === 113)?.title, 'fix(ui): keep table header sticky in Safari (orb-433)')
    assert.equal(placeOf(shown, 124), undefined)
    // asking again finds nothing new: #121 is cached now
    assert.deepEqual(await getNew(h), done([], [], []))
  } finally {
    await h.cleanup()
  }
})

test('a new draft lands in Others\' Drafts and a new bot PR in Bots, each counted as its group is', async () => {
  const h = await setup()
  try {
    // a copy of #119, sam-tran's draft, and of #114, a dependabot PR
    h.world.opened.push(
      { pr: await copyOf(119, 125, '2026-10-26T13:00:00Z'), listed: true },
      { pr: await copyOf(114, 126, '2026-10-26T12:00:00Z'), listed: true },
    )
    assert.deepEqual(await getNew(h), done([125, 126], [], [125, 126]))
    const shown = await view(h)
    assert.deepEqual(placeOf(shown, 125), [125, 'others', 'drafts'])
    assert.deepEqual(placeOf(shown, 126), [126, 'others', 'bots'])
    // the draft adds to the drafts count only; the bot PR is open
    assert.deepEqual(shown.counts, { mine: fixtureCounts.mine, others: { open: 13, drafts: 2 } })
  } finally {
    await h.cleanup()
  }
})

test('a failed query answers failed with GitHub\'s reason and leaves the cache, the cycles, and the board as they were', async () => {
  const h = await setup()
  try {
    h.world.opened.push({ pr: await copyOf(104, 121, '2026-10-26T13:00:00Z'), listed: true })
    h.world.failNew = 'error connecting to api.github.com'
    const before = cacheRows(h)
    const version = h.server.poller.version()
    const result = await getNew(h)
    assert.deepEqual({ ...result, error: null }, { ...done([], [], []), outcome: 'failed', errorKind: 'network' })
    assert.match(result.error ?? '', /error connecting to api\.github\.com/)
    assert.equal(h.server.poller.version(), version)
    assert.deepEqual(cacheRows(h), before)
    const shown = await view(h)
    assert.equal(placeOf(shown, 121), undefined)
    // the board never reads offline over it: the cycle and the sections are as the last cycle left them
    assert.deepEqual([shown.sync.cycle?.id, shown.sync.cycle?.state, shown.sync.cycle?.error, shown.sync.sections.open.state], [1, 'finished', null, 'current'])
    // the next ask, once GitHub answers, finds the PR
    h.world.failNew = null
    assert.deepEqual(await getNew(h), done([121], [121], []))
  } finally {
    await h.cleanup()
  }
})

test('more new PRs than one page holds are all added, the query paging on to the first PR the cache holds', async () => {
  const h = await setup()
  try {
    // twelve PRs opened since the cycle, half the viewer's and half sam-tran's asking the viewer, one an hour apart going back from 13:00 on Monday; the cached #113 was created at 09:50, before all of them
    const numbers = [121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132]
    for (const [index, number] of numbers.entries()) {
      const createdAt = new Date(Date.parse('2026-10-26T13:00:00Z') - index * 15 * 60_000).toISOString()
      h.world.opened.push({ pr: number % 2 === 1 ? await copyOf(104, number, createdAt) : await copyOf(113, number, createdAt, askingViewer), listed: true })
    }
    assert.deepEqual(await getNew(h), done(numbers, [121, 123, 125, 127, 129, 131], [122, 124, 126, 128, 130, 132]))
    // two pages of ten: the second goes on from the first's cursor and ends at #113
    assert.deepEqual(newCalls(h.world).map((args) => args.find((arg) => arg.startsWith('after=')) ?? null), [null, 'after=new:10'])
    const shown = await view(h)
    assert.ok(numbers.every((number) => placeOf(shown, number) !== undefined))
    assert.deepEqual(shown.counts, { mine: { open: 11, drafts: 1 }, others: { open: 18, drafts: 1 } })
    // nothing is left for a second press
    assert.deepEqual(await getNew(h), done([], [], []))
  } finally {
    await h.cleanup()
  }
})

test('a newer PR another read writes between pages does not cut the walk short: the PRs past it are still found, and it is added once', async () => {
  const h = await setup()
  try {
    const numbers = [121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132]
    for (const [index, number] of numbers.entries()) {
      h.world.opened.push({ pr: await copyOf(104, number, new Date(Date.parse('2026-10-26T13:00:00Z') - index * 15 * 60_000).toISOString()), listed: true })
    }
    const held = gate()
    h.world.holdNewLater = held
    const asked = getNew(h)
    await within(held.reached)
    // #131, on the second page, is written by its own read while Get new waits for that page
    assert.equal((await h.server.poller.refreshPr(131)).outcome, 'open')
    held.release()
    // #131 was added by the other read, so it is not counted; #132, past it, is still found
    assert.deepEqual((await asked).found, numbers.filter((number) => number !== 131))
    const shown = await view(h)
    assert.ok(numbers.every((number) => rowsOf(shown).filter((row) => row.number === number).length === 1))
    assert.deepEqual(shown.counts.mine, { open: 17, drafts: 1 })
  } finally {
    await h.cleanup()
  }
})

test('a query that fails on a later page adds nothing, so the next press still finds every new PR', async () => {
  const h = await setup()
  try {
    const numbers = [121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132]
    for (const [index, number] of numbers.entries()) {
      h.world.opened.push({ pr: await copyOf(104, number, new Date(Date.parse('2026-10-26T13:00:00Z') - index * 15 * 60_000).toISOString()), listed: true })
    }
    h.world.failNew = 'error connecting to api.github.com'
    h.world.failNewAfterFirst = true
    const before = cacheRows(h)
    const version = h.server.poller.version()
    const failed = await getNew(h)
    assert.deepEqual([failed.outcome, failed.found, failed.errorKind], ['failed', [], 'network'])
    assert.equal(newCalls(h.world).length, 2)
    assert.deepEqual(cacheRows(h), before)
    assert.equal(h.server.poller.version(), version)
    h.world.failNew = null
    assert.deepEqual((await getNew(h)).found, numbers)
  } finally {
    await h.cleanup()
  }
})

test('a cycle that writes the PR while Get new waits for GitHub wins: the PR is added once and Get new reports nothing new', async () => {
  const h = await setup()
  try {
    h.world.opened.push({ pr: await copyOf(104, 121, '2026-10-26T13:00:00Z'), listed: true })
    const held = gate()
    h.world.holdNew = held
    const asked = getNew(h)
    await within(held.reached)
    // Get new holds no cycle: one starts at once and finishes while Get new still waits
    h.time.advance(60_000)
    assert.deepEqual(h.server.poller.refresh('manual'), { started: true, cycle: 2 })
    await h.server.poller.idle()
    assert.deepEqual(placeOf(await view(h), 121), [121, 'mine', 'awaitingReview'])
    held.release()
    assert.deepEqual(await asked, done([], [], []))
    const shown = await view(h)
    assert.equal(rowsOf(shown).filter((row) => row.number === 121).length, 1)
    assert.equal(h.server.cache.readView(scenario.repo).open.filter((row) => row.number === 121).length, 1)
    assert.equal(h.server.cache.readPr(scenario.repo, 121)?.cycle, 2)
  } finally {
    await h.cleanup()
  }
})

test('Get new does not wait for a cycle in flight, and the cycle that lists the same PR later neither adds it again nor removes it', async () => {
  const h = await setup()
  try {
    h.world.opened.push({ pr: await copyOf(104, 121, '2026-10-26T13:00:00Z'), listed: true })
    const held = gate()
    h.world.holdOpen = held
    h.time.advance(60_000)
    assert.equal(h.server.poller.refresh('manual').cycle, 2)
    await within(held.reached)
    const stream = await openStream(h.base, 'client=tab-1&visible=false&paused=false')
    // answered while the cycle is still held at its first page
    assert.deepEqual(await getNew(h), done([121], [121], []))
    assert.equal(h.server.cache.runningCycle()?.id, 2)
    held.release()
    await h.server.poller.idle()
    // the end of the cycle sends the row again, since Get new's patch carried it while the cycle ran
    const end = await stream.until((next) => next.sync?.cycle?.id === 2 && next.sync.cycle.state === 'finished')
    stream.close()
    assert.deepEqual(end.removed, [])
    assert.ok(end.rows.some((row) => row.number === 121))
    const shown = await view(h)
    assert.equal(rowsOf(shown).filter((row) => row.number === 121).length, 1)
    assert.deepEqual(shown.counts, { mine: { open: 6, drafts: 1 }, others: fixtureCounts.others })
    // a later ask finds nothing new
    assert.deepEqual(await getNew(h), done([], [], []))
  } finally {
    await h.cleanup()
  }
})

test('a PR that a cycle begun after the click listed every open PR without is not added: that cycle\'s read is the newer', async () => {
  const h = await setup()
  try {
    // GitHub's newest-created answer still holds #121, which was closed before the cycle listed the open PRs
    h.world.opened.push({ pr: await copyOf(104, 121, '2026-10-26T13:00:00Z'), listed: false })
    const held = gate()
    h.world.holdNew = held
    const asked = getNew(h)
    await within(held.reached)
    h.time.advance(60_000)
    h.server.poller.refresh('manual')
    await h.server.poller.idle()
    held.release()
    assert.deepEqual(await asked, done([], [], []))
    assert.equal(placeOf(await view(h), 121), undefined)
    assert.equal(h.server.cache.readPr(scenario.repo, 121), null)
  } finally {
    await h.cleanup()
  }
})

test('presses in flight together share one query, and the next press asks again', async () => {
  const h = await setup()
  try {
    h.world.opened.push({ pr: await copyOf(104, 121, '2026-10-26T13:00:00Z'), listed: true })
    const held = gate()
    h.world.holdNew = held
    const first = getNew(h)
    await within(held.reached)
    // the first request is in flight at GitHub, so its job is registered: a second ask made now joins it, with no timing involved
    const second = h.server.poller.fetchNew()
    held.release()
    const answers = await Promise.all([first, second])
    assert.deepEqual(answers.map((answer) => answer.joined), [false, true])
    assert.deepEqual(answers.map((answer) => answer.found), [[121], [121]])
    assert.equal(newCalls(h.world).length, 1)
    assert.equal((await getNew(h)).joined, false)
    assert.equal(newCalls(h.world).length, 2)
  } finally {
    await h.cleanup()
  }
})

// a raw request, for a Host header fetch will not let a test set
const rawPost = (port: number, headers: Record<string, string>): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/prs/new', method: 'POST', headers }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('error', reject)
    req.end()
  })

test('the route is checked like every write: Host and Origin, no body or an empty JSON one, and POST only', async () => {
  const h = await setup()
  try {
    const before = newCalls(h.world).length
    assert.equal((await post(h.base, undefined, { Origin: 'http://attacker.test' })).status, 403)
    assert.equal(await rawPost(h.server.port, { Host: 'pit-view.attacker.test' }), 403)
    assert.equal((await post(h.base, 'please', { 'Content-Type': 'text/plain' })).status, 415)
    assert.equal((await post(h.base, '{"repo":"octo-example/other"}', { 'Content-Type': 'application/json' })).status, 400)
    assert.equal((await post(h.base, '[]', { 'Content-Type': 'application/json' })).status, 400)
    assert.equal((await post(h.base, 'not json', { 'Content-Type': 'application/json' })).status, 400)
    assert.equal((await fetch(`${h.base}/api/prs/new`)).status, 405)
    assert.equal(newCalls(h.world).length, before)
    // the page's own origin, with no body or an empty JSON object
    assert.equal((await post(h.base, undefined, { Origin: h.base })).status, 200)
    assert.equal((await post(h.base, '{}', { 'Content-Type': 'application/json' })).status, 200)
    assert.equal(newCalls(h.world).length, before + 2)
  } finally {
    await h.cleanup()
  }
})

test('a self-review import that a newer read of the same PR overtakes leaves the newer read\'s report on the row', async () => {
  const time = fakeTime()
  const world = createWorld()
  const cache = openCache({ path: ':memory:', clock: time.clock })
  // the stored reports, faked: an import while #121 is cached on feat/moved stores its report reviewed at that branch's head; the import Get new starts while it is on the branch Get new saw waits for the test, then stores an older report
  const stored: StoredReview[] = []
  const review = (id: number, sha: string, at: string): StoredReview => ({ id, number: 121, kind: 'self', reviewedOid: sha, at, writtenAt: at, tandem: false, file: 'PR-121.md' })
  const held = gate()
  let holding = true
  const reports = {
    importFiles: async (): Promise<void> => {
      const branch = cache.readPr(scenario.repo, 121)?.pr.headRefName
      if (branch === 'feat/invented-121' && holding) {
        holding = false
        await held.hold()
        stored.push(review(1, 'bbbbbbb', '2026-10-26T13:00:00.000Z'))
      } else if (branch === 'feat/moved' && !stored.some((entry) => entry.id === 2)) {
        stored.push(review(2, 'ccccccc', '2026-10-26T13:30:00.000Z'))
      }
    },
    reviews: (): Map<number, StoredReview[]> => new Map(stored.length === 0 ? [] : [[121, [...stored].sort((a, b) => b.at.localeCompare(a.at))]]),
  }
  const poller = createPoller({
    cache,
    gh: createGh(world.runner.runner),
    clock: time.clock,
    timers: time.timers,
    config: () => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer }),
    home: '/nonexistent/pit-view-test-home',
    timeZone: scenario.timeZone,
    emit: () => undefined,
    pageSize: scenario.pageSize,
    reports,
  })
  try {
    poller.refresh('manual')
    await poller.idle()
    // the viewer opens #121 on feat/invented-121, and Get new adds it, then waits on its report import
    const opened = { pr: await copyOf(104, 121, '2026-10-26T13:00:00Z', { headRefOid: 'b'.repeat(40) }), listed: false }
    world.opened.push(opened)
    const asked = poller.fetchNew()
    await within(held.reached)
    // meanwhile the branch moves and the row's own Refresh reads it, with its own import
    opened.pr = { ...opened.pr, headRefName: 'feat/moved', headRefOid: 'c'.repeat(40) }
    assert.equal((await poller.refreshPr(121)).outcome, 'open')
    held.release()
    assert.deepEqual((await asked).found, [121])
    const row = poller.openRows().find((entry) => entry.number === 121) as MineRow | undefined
    assert.deepEqual([row?.headRef, row?.selfReview.state, row?.selfReview.reviewedOid], ['feat/moved', 'current', 'ccccccc'])
  } finally {
    poller.stop()
  }
})
