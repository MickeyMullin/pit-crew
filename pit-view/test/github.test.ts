// test/github.test.ts
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  closedPrsQuery, closedRangeSearchQuery, closedSearchLimited, closedSearchQuery, closedWithin, commandRunner, createGh, fetchClosedPrs, fetchOpenPrs, fetchViewerLogin,
  GhError, GhTimeoutError, openPrsQuery, searchTime, singlePrQuery, WriteIdentityError,
} from '../src/github.ts'
import type { OpenPage, RawClosedPr, RawClosedResponse, RawOpenPr, RawOpenResponse } from '../src/github.ts'
import { closedCases, openCases, scenario } from './fixtures/scenario.ts'
import type { Call } from './helpers.ts'
import { closedSearch, failed, fakeRunner, field, fixtureRunner, ok, openPage1, openPage2 } from './helpers.ts'

const graphqlCalls = (calls: { args: string[] }[]) => calls.filter((call) => call.args[1] === 'graphql')

test('open PRs arrive page by page, most recently updated first', async () => {
  const { runner, calls } = fixtureRunner()
  const pages: OpenPage[] = []
  const result = await fetchOpenPrs(createGh(runner), scenario.repo, (page) => {
    pages.push(page)
  }, { pageSize: scenario.pageSize })

  assert.deepEqual(result, { pages: 2, totalCount: scenario.openTotal })
  assert.deepEqual(pages.map((page) => [page.page, page.prs.length, page.hasNextPage]), [[1, 9, true], [2, 9, false]])
  assert.equal(pages[0]?.defaultBranch, 'main')
  assert.equal(pages[0]?.rateLimit.cost, 2)
  assert.deepEqual(pages[1]?.raw, await openPage2())

  const [first, second] = graphqlCalls(calls)
  assert.ok(first && second)
  assert.equal(field(first.args, 'owner'), 'octo-example')
  assert.equal(field(first.args, 'name'), 'orbit')
  assert.equal(field(first.args, 'first'), '9')
  assert.equal(field(first.args, 'after'), undefined)
  assert.equal(field(second.args, 'after'), scenario.page2After)
  // numbers go through -F so GitHub receives an Int
  assert.equal(first.args[first.args.indexOf('first=9') - 1], '-F')
})

test('the next page is not requested until the callback for this one settles', async () => {
  const { runner, calls } = fixtureRunner()
  const seen: number[] = []
  await fetchOpenPrs(createGh(runner), scenario.repo, async (page) => {
    seen.push(graphqlCalls(calls).length)
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(graphqlCalls(calls).length, page.page)
  }, { pageSize: scenario.pageSize })
  assert.deepEqual(seen, [1, 2])
})

test('the token is read once and passed to every gh api call', async () => {
  const { runner, calls } = fixtureRunner()
  const gh = createGh(runner)
  await fetchOpenPrs(gh, scenario.repo, () => {}, { pageSize: scenario.pageSize })
  assert.equal(await fetchViewerLogin(gh), scenario.viewer)
  const tokenCalls = calls.filter((call) => call.args.join(' ') === 'auth token')
  assert.equal(tokenCalls.length, 1)
  assert.equal(tokenCalls[0]?.options, undefined)
  for (const call of calls.filter((call) => call.args[0] === 'api')) {
    assert.deepEqual(call.options, { env: { GH_TOKEN: 'gho_fixture_token' } })
  }
})

test('concurrent first calls share one gh auth token, and a failed read is retried later', async () => {
  const { runner, calls } = fixtureRunner()
  const gh = createGh(runner)
  await Promise.all([
    fetchOpenPrs(gh, scenario.repo, () => {}, { pageSize: scenario.pageSize }),
    fetchClosedPrs(gh, scenario.repo, '2026-10-26T04:00:00Z', scenario.now),
  ])
  assert.equal(calls.filter((call) => call.args.join(' ') === 'auth token').length, 1)
  let reads = 0
  const flaky = fakeRunner((args) => {
    if (args[0] === 'auth') return (reads += 1) === 1 ? failed('gh: keychain locked') : ok('token-2')
    return ok(`${scenario.viewer}\n`)
  })
  const retrying = createGh(flaky.runner)
  await assert.rejects(fetchViewerLogin(retrying), (error) => error instanceof GhError && error.kind === 'auth')
  assert.equal(await fetchViewerLogin(retrying), scenario.viewer)
  assert.equal(reads, 2)
})

test('a 401 rereads the token and retries once', async () => {
  let tokens = 0
  let graphql = 0
  const { runner } = fakeRunner(async (args) => {
    if (args[0] === 'auth') return ok(`token-${(tokens += 1)}`)
    graphql += 1
    if (graphql === 1) return failed('HTTP 401: Bad credentials (https://api.github.com/graphql)')
    return ok(JSON.stringify(await openPage2()))
  })
  const pages: OpenPage[] = []
  await fetchOpenPrs(createGh(runner), scenario.repo, (page) => {
    pages.push(page)
  })
  assert.equal(tokens, 2)
  assert.equal(graphql, 2)
  assert.equal(pages.length, 1)
})

test('a second 401 gives up with an auth error', async () => {
  const { runner, calls } = fakeRunner((args) =>
    args[0] === 'auth' ? ok('stale-token') : failed('gh: Bad credentials (HTTP 401)'))
  await assert.rejects(
    fetchOpenPrs(createGh(runner), scenario.repo, () => {}),
    (error) => error instanceof GhError && error.kind === 'auth',
  )
  assert.equal(calls.length, 4)
})

test('a gh that cannot start is a command error', async () => {
  const { runner } = fakeRunner(() => Promise.reject(new Error('spawn gh ENOENT')))
  await assert.rejects(
    fetchViewerLogin(createGh(runner)),
    (error) => error instanceof GhError && error.kind === 'command' && /cannot run gh: spawn gh ENOENT/.test(error.message),
  )
})

test('a failing gh auth token is an auth error', async () => {
  const { runner } = fakeRunner(() => failed('You are not logged into any GitHub hosts. To log in, run: gh auth login'))
  await assert.rejects(
    fetchViewerLogin(createGh(runner)),
    (error) => error instanceof GhError && error.kind === 'auth' && /not logged into/.test(error.message),
  )
})

test('GraphQL errors are reported with GitHub\'s message', async () => {
  // gh prints the body to stdout, a summary to stderr, and exits 1
  const body = JSON.stringify({
    data: { repository: null },
    errors: [{ type: 'NOT_FOUND', path: ['repository'], message: 'Could not resolve to a Repository with the name \'octo-example/missing\'.' }],
  })
  const { runner } = fakeRunner((args) => args[0] === 'auth' ? ok('t') : failed('gh: Could not resolve to a Repository', body))
  await assert.rejects(
    fetchOpenPrs(createGh(runner), 'octo-example/missing', () => {}),
    (error) => error instanceof GhError && error.kind === 'graphql' && /Could not resolve/.test(error.message),
  )
})

test('a RATE_LIMITED GraphQL error is a rate limit error', async () => {
  const body = JSON.stringify({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded for user ID 1.' }] })
  const { runner } = fakeRunner((args) => args[0] === 'auth' ? ok('t') : failed('gh: API rate limit exceeded', body))
  await assert.rejects(
    fetchOpenPrs(createGh(runner), scenario.repo, () => {}),
    (error) => error instanceof GhError && error.kind === 'rateLimit',
  )
})

test('a network failure on page 2 throws after page 1 was delivered', async () => {
  const { runner } = fakeRunner(async (args) => {
    if (args[0] === 'auth') return ok('t')
    if (field(args, 'after') === undefined) return ok(JSON.stringify(await openPage1()))
    return failed('error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com')
  })
  const delivered: number[] = []
  await assert.rejects(
    fetchOpenPrs(createGh(runner), scenario.repo, (page) => {
      delivered.push(page.page)
    }, { pageSize: scenario.pageSize }),
    (error) => error instanceof GhError && error.kind === 'network' && error.stderr.includes('internet connection'),
  )
  assert.deepEqual(delivered, [1])
})

test('a missing repository without GraphQL errors still fails clearly', async () => {
  const { runner } = fakeRunner((args) => args[0] === 'auth'
    ? ok('t')
    : ok(JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 1, resetAt: scenario.now }, repository: null } })))
  await assert.rejects(fetchOpenPrs(createGh(runner), scenario.repo, () => {}), /repository octo-example\/orbit not found/)
})

test('output that is not JSON is a parse error', async () => {
  const { runner } = fakeRunner((args) => args[0] === 'auth' ? ok('t') : ok('<html>proxy error</html>'))
  await assert.rejects(
    fetchOpenPrs(createGh(runner), scenario.repo, () => {}),
    (error) => error instanceof GhError && error.kind === 'parse',
  )
})

test('pagination that does not advance stops instead of looping', async () => {
  const page = await openPage1()
  const { runner } = fakeRunner((args) => args[0] === 'auth' ? ok('t') : ok(JSON.stringify(page)))
  let delivered = 0
  await assert.rejects(
    fetchOpenPrs(createGh(runner), scenario.repo, () => {
      delivered += 1
    }),
    /did not advance/,
  )
  assert.equal(delivered, 2)
})

test('a malformed repo is rejected before any gh call', async () => {
  const { runner, calls } = fixtureRunner()
  await assert.rejects(fetchOpenPrs(createGh(runner), 'orbit', () => {}), /owner\/name/)
  await assert.rejects(fetchClosedPrs(createGh(runner), 'a/b/c', scenario.yesterdayFrom, scenario.now), /owner\/name/)
  assert.equal(calls.length, 0)
})

test('search times use second precision and an explicit offset', () => {
  assert.equal(searchTime('2026-10-23T04:00:00Z'), '2026-10-23T04:00:00+00:00')
  assert.equal(searchTime('2026-10-26T14:05:38.123Z'), '2026-10-26T14:05:38+00:00')
  assert.equal(
    closedSearchQuery(scenario.repo, scenario.yesterdayFrom),
    'repo:octo-example/orbit is:pr is:closed updated:>=2026-10-23T04:00:00+00:00',
  )
})

// a fake of GitHub's search over closed PRs: each PR has its own closedAt and updatedAt, and indexed says whether the search index gives it a date for the closed: qualifier, which a PR GitHub left out of that index lacks. It reads the query's one range qualifier, closed: or updated:, as low..high or >=low, with inclusive whole-second bounds, and pages by offset
type IndexedPr = { number: number, closedAt: string, updatedAt: string, indexed: boolean }

const fakeSearch = async (prs: readonly IndexedPr[], { cap = Infinity }: { cap?: number } = {}) => {
  const template = (await closedSearch()).data.search.nodes[0]
  assert.ok(template)
  const queries: string[] = []
  const fake = fakeRunner((args) => {
    if (args[0] === 'auth') return ok('t')
    const q = field(args, 'q') ?? ''
    queries.push(q)
    const range = /\b(closed|updated):(?:>=(\S+)|(\S+)\.\.(\S+))/.exec(q)
    assert.ok(range, `no range in ${q}`)
    const [, qualifier, since, low, high] = range
    const start = Date.parse(since ?? low ?? '')
    // the upper bound holds its whole second
    const end = high === undefined ? Infinity : Date.parse(high) + 999
    const matches = prs.filter((pr) => {
      if (qualifier === 'closed' && !pr.indexed) return false
      const at = Date.parse(qualifier === 'closed' ? pr.closedAt : pr.updatedAt)
      return at >= start && at <= end
    })
    const reachable = matches.slice(0, cap)
    const first = Number(field(args, 'first'))
    const offset = Number(field(args, 'after') ?? '0')
    const page = reachable.slice(offset, offset + first)
    const next = offset + first < reachable.length
    const response: RawClosedResponse = {
      data: {
        rateLimit: { cost: 1, remaining: 4999, resetAt: scenario.now },
        search: {
          issueCount: matches.length,
          pageInfo: { hasNextPage: next, endCursor: next ? String(offset + first) : null },
          nodes: page.map((pr) => ({ ...template, number: pr.number, url: `https://github.com/${scenario.repo}/pull/${pr.number}`, closedAt: pr.closedAt })),
        },
      },
    }
    return ok(JSON.stringify(response))
  })
  return { ...fake, queries }
}

// Monday 14:05:38Z, Yesterday* from Friday 04:00Z: two PRs closed unmerged today that the closed: index omits, one updated in the range but closed the Thursday before, and ordinary ones
const indexed: IndexedPr[] = [
  { number: 210, closedAt: '2026-10-26T12:41:43Z', updatedAt: '2026-10-26T12:41:43Z', indexed: false },
  { number: 209, closedAt: '2026-10-26T12:41:41Z', updatedAt: '2026-10-26T12:41:42Z', indexed: false },
  { number: 205, closedAt: '2026-10-26T09:00:00Z', updatedAt: '2026-10-26T09:00:00Z', indexed: true },
  { number: 150, closedAt: '2026-10-22T18:00:00Z', updatedAt: '2026-10-26T08:00:00Z', indexed: true },
  { number: 204, closedAt: '2026-10-24T10:00:00Z', updatedAt: '2026-10-25T10:00:00Z', indexed: true },
  // closed in the very second the range starts, and in the second holding now
  { number: 201, closedAt: '2026-10-23T04:00:00Z', updatedAt: '2026-10-23T04:00:00Z', indexed: true },
  { number: 211, closedAt: '2026-10-26T14:05:38Z', updatedAt: '2026-10-26T14:05:38Z', indexed: true },
  // closed and updated before the range
  { number: 140, closedAt: '2026-10-20T10:00:00Z', updatedAt: '2026-10-21T10:00:00Z', indexed: true },
  // closed in the range and commented on after its end, before GitHub ran the search
  { number: 207, closedAt: '2026-10-26T11:00:00Z', updatedAt: '2026-10-26T14:05:41Z', indexed: true },
  // closed after the range's end, before GitHub ran the search
  { number: 212, closedAt: '2026-10-26T14:05:40Z', updatedAt: '2026-10-26T14:05:40Z', indexed: true },
]

test('the closed search finds PRs the closed: index omits, and keeps only those that closed inside the range', async () => {
  const fake = await fakeSearch(indexed)
  const result = await fetchClosedPrs(createGh(fake.runner), scenario.repo, scenario.yesterdayFrom, '2026-10-26T14:05:38.400Z')
  assert.deepEqual(fake.queries, [`repo:${scenario.repo} is:pr is:closed updated:>=2026-10-23T04:00:00+00:00`])
  // 209 and 210 come back although closed: never matches them, and 207 although it was updated after the range ended; 150 was updated inside the range but closed before it, and 212 closed after it, and both are dropped
  assert.deepEqual(result.prs.map((pr) => pr.number), [210, 209, 205, 204, 201, 211, 207])
  // raw keeps what GitHub sent, the dropped rows included
  assert.deepEqual(result.raw.flatMap((response) => response.data.search.nodes).map((pr) => pr.number), [210, 209, 205, 150, 204, 201, 211, 207, 212])
  // what the search returned is everything GitHub counted, so the dropped row does not read as a cut-short search
  assert.equal(closedSearchLimited(result), false)
})

test('the closed search keeps a PR on a page boundary and drops one past it that closed before the range', async () => {
  // pages of 3: 210 209 205 | 150 204 201 | 211 207 212; 205 ends the first page, 150 starts the second and 201 ends it
  const fake = await fakeSearch(indexed)
  const result = await fetchClosedPrs(createGh(fake.runner), scenario.repo, scenario.yesterdayFrom, scenario.now, { pageSize: 3 })
  assert.equal(result.raw.length, 3)
  assert.deepEqual(result.prs.map((pr) => pr.number), [210, 209, 205, 204, 201, 211, 207])
  assert.equal(closedSearchLimited(result), false)
})

test('a PR closed before the range and updated inside it never reaches anything that reads the result', () => {
  const pr = (number: number, closedAt: string) => ({ number, closedAt }) as RawClosedPr
  const from = '2026-10-23T04:00:00Z'
  const to = '2026-10-26T14:05:38.400Z'
  const kept = closedWithin([pr(1, '2026-10-23T03:59:59Z'), pr(2, from), pr(3, '2026-10-26T14:05:38Z'), pr(4, '2026-10-26T14:05:39Z')], from, to)
  assert.deepEqual(kept.map((row) => row.number), [2, 3])
})

test('a closed search that reached GitHub\'s 1000-result cap says so', async () => {
  // a cap of 4 stands in for GitHub's 1000: it counts all 9 PRs updated since the range began and returns only the first 4
  const fake = await fakeSearch(indexed, { cap: 4 })
  const result = await fetchClosedPrs(createGh(fake.runner), scenario.repo, scenario.yesterdayFrom, scenario.now, { pageSize: 3 })
  assert.deepEqual(result.prs.map((pr) => pr.number), [210, 209, 205])
  assert.equal(closedSearchLimited(result), true)
})

test('a search for the Closed section\'s own dates ends at the second holding the last millisecond before the range\'s end', () => {
  const query = (from: string, to: string): string => closedRangeSearchQuery(scenario.repo, from, to)
  // a range ending at a midnight stops a second before it
  assert.equal(query('2026-10-19T04:00:00Z', '2026-10-26T04:00:00Z'), 'repo:octo-example/orbit is:pr is:closed closed:2026-10-19T04:00:00+00:00..2026-10-26T03:59:59+00:00 sort:updated-desc')
  // a range ending now keeps the current second, part of which is in the range
  assert.equal(query('2026-10-19T04:00:00Z', '2026-10-26T14:05:38.500Z'), 'repo:octo-example/orbit is:pr is:closed closed:2026-10-19T04:00:00+00:00..2026-10-26T14:05:38+00:00 sort:updated-desc')
  assert.equal(query('', '2026-10-26T14:05:38.001Z'), 'repo:octo-example/orbit is:pr is:closed closed:<=2026-10-26T14:05:38+00:00 sort:updated-desc')
  assert.equal(query('', '2026-10-26T14:05:38Z'), 'repo:octo-example/orbit is:pr is:closed closed:<=2026-10-26T14:05:37+00:00 sort:updated-desc')
})

test('the closed search covers both ranges in one query', async () => {
  const { runner, calls } = fixtureRunner()
  const result = await fetchClosedPrs(createGh(runner), scenario.repo, scenario.yesterdayFrom, scenario.now)
  const [call] = graphqlCalls(calls)
  assert.ok(call)
  assert.equal(field(call.args, 'q'), result.query)
  assert.equal(field(call.args, 'first'), '100')
  assert.equal(result.from, scenario.yesterdayFrom)
  assert.equal(result.to, scenario.now)
  assert.deepEqual(result.prs.map((pr) => pr.number), [100, 93, 99, 97, 96, 98, 95, 94])
  assert.deepEqual(result.raw, [await closedSearch()])
})

test('the closed search follows pages and skips non-PR results', async () => {
  const full = await closedSearch()
  const nodes = full.data.search.nodes
  const pageOf = (slice: unknown[], hasNextPage: boolean, endCursor: string): RawClosedResponse => ({
    data: { rateLimit: full.data.rateLimit, search: { issueCount: nodes.length, pageInfo: { hasNextPage, endCursor }, nodes: slice as RawClosedResponse['data']['search']['nodes'] } },
  })
  const { runner, calls } = fakeRunner((args) => {
    if (args[0] === 'auth') return ok('t')
    return field(args, 'after') === undefined
      ? ok(JSON.stringify(pageOf([...nodes.slice(0, 3), {}], true, 'c1')))
      : ok(JSON.stringify(pageOf(nodes.slice(3), false, 'c2')))
  })
  const result = await fetchClosedPrs(createGh(runner), scenario.repo, scenario.yesterdayFrom, scenario.now, { pageSize: 3 })
  assert.equal(result.prs.length, nodes.length)
  assert.equal(result.raw.length, 2)
  assert.equal(field(graphqlCalls(calls)[1]?.args ?? [], 'after'), 'c1')
})

test('the queries name the operations the fixtures are keyed by', () => {
  assert.match(openPrsQuery, /^query OpenPullRequests\(/)
  assert.match(openPrsQuery, /orderBy: \{ field: UPDATED_AT, direction: DESC \}/)
  assert.match(closedPrsQuery, /^query ClosedPullRequests\(/)
})

test('the open list and the one-PR refresh both ask for the reviews a re-request leaves out of latestReviews', () => {
  for (const query of [openPrsQuery, singlePrQuery]) {
    assert.match(query, /latestReviews\(first: 50\) \{ nodes \{ databaseId author \{ login \} state submittedAt commit \{ oid \} \} \}/)
    assert.match(query, /latestOpinionatedReviews\(first: 50\) \{ nodes \{ databaseId author \{ login \} state submittedAt commit \{ oid \} \} \}/)
  }
})

test('the open list and the one-PR refresh ask for the ids the Last activity links are built from', () => {
  for (const query of [openPrsQuery, singlePrQuery]) {
    assert.match(query, /\.\.\. on PullRequestReview \{ databaseId /)
    assert.match(query, /\.\.\. on IssueComment \{ databaseId /)
  }
})

test('the open list and the one-PR refresh both ask for GitHub\'s stack marker, and nothing that grows the node count', () => {
  for (const query of [openPrsQuery, singlePrQuery]) {
    assert.match(query, /\bstack \{ size \}/)
    assert.match(query, /\bstackEntry \{ position \}/)
    // no connection under the marker: the entries list is never asked for
    assert.doesNotMatch(query, /entries/)
  }
})

test('commandRunner reports exit code, stdout, stderr and extra env', async () => {
  const run = commandRunner(process.execPath)
  const script = 'process.stdout.write(process.env.GH_TOKEN + " " + process.env.GH_PROMPT_DISABLED); process.stderr.write("oops"); process.exit(3)'
  assert.deepEqual(await run(['-e', script], { env: { GH_TOKEN: 'abc' } }), { code: 3, stdout: 'abc 1', stderr: 'oops' })
  await assert.rejects(commandRunner('pit-view-no-such-command')([]), /ENOENT/)
})

// the fixtures are a contract for the cache and derivation tests; keep them coherent

const allOpen = async (): Promise<RawOpenPr[]> => [
  ...(await openPage1()).data.repository?.pullRequests.nodes ?? [],
  ...(await openPage2()).data.repository?.pullRequests.nodes ?? [],
]

test('fixture pages are ordered by updatedAt and cover every documented case', async () => {
  const page1: RawOpenResponse = await openPage1()
  const prs = await allOpen()
  assert.equal(page1.data.repository?.pullRequests.totalCount, prs.length)
  const updated = prs.map((pr) => Date.parse(pr.updatedAt))
  assert.deepEqual(updated, [...updated].sort((a, b) => b - a))
  assert.deepEqual(prs.map((pr) => pr.number).sort(), Object.keys(openCases).map(Number).sort())
  const closed = (await closedSearch()).data.search.nodes
  assert.deepEqual(closed.map((pr) => pr.number).sort(), Object.keys(closedCases).map(Number).sort())
  for (const pr of closed) {
    const at = Date.parse(pr.closedAt)
    assert.ok(at >= Date.parse(scenario.yesterdayFrom) && at <= Date.parse(scenario.now), `#${pr.number} closed in range`)
    assert.equal(pr.merged, pr.state === 'MERGED')
  }
})

test('fixture commits agree with each PR\'s head', async () => {
  for (const pr of await allOpen()) {
    const head = pr.headCommit.nodes[0]?.commit
    const recent = pr.recentCommits.nodes
    assert.equal(head?.oid, pr.headRefOid, `#${pr.number} headCommit`)
    assert.equal(recent.at(-1)?.commit.oid, pr.headRefOid, `#${pr.number} recentCommits`)
    assert.equal(pr.url, `https://github.com/${scenario.repo}/pull/${pr.number}`)
    assert.match(pr.headRefOid, /^[0-9a-f]{40}$/)
  }
})

// the write path: the identity check and the write share one token, and a write runs once
const writeWorld = (options: { account?: string, writeStderr?: string, userStderr?: string } = {}) => {
  let tokens = 0
  return fakeRunner((args) => {
    if (args[0] === 'auth' && args[1] === 'token') {
      tokens += 1
      return ok(`gho_token_${tokens}\n`)
    }
    if (args[0] === 'api' && args[1] === 'user') {
      return options.userStderr === undefined ? ok(`${options.account ?? 'vera-quill'}\n`) : failed(options.userStderr)
    }
    if (args[0] === 'api' && args[1] === '--method' && args[2] === 'PUT') return options.writeStderr === undefined ? ok('') : failed(options.writeStderr)
    return failed('unexpected')
  })
}

const writesOf = (calls: Call[]) => calls.filter((call) => call.args[0] === 'api' && call.args[1] === '--method')

test('a write confirms the account and writes with the very token that confirmed it', async () => {
  const { runner, calls } = writeWorld()
  const gh = createGh(runner)
  // another call has already read a token, which is the one the write must use
  await gh.run(['api', 'user', '--jq', '.login'])
  await gh.write(['api', '--method', 'PUT', 'repos/o/r/pulls/7/merge', '-f', 'merge_method=squash'], 'Vera-Quill')
  const lookup = calls.filter((call) => call.args[0] === 'api' && call.args[1] === 'user')
  const writes = writesOf(calls)
  assert.equal(writes.length, 1)
  assert.equal(lookup.at(-1)?.options?.env?.GH_TOKEN, 'gho_token_1')
  assert.equal(writes[0]?.options?.env?.GH_TOKEN, 'gho_token_1')
  assert.equal(calls.filter((call) => call.args[0] === 'auth').length, 1)
})

test('a write refused with a 401 is not retried, and a token read again is never substituted for it', async () => {
  const { runner, calls } = writeWorld({ writeStderr: 'HTTP 401: Bad credentials' })
  const gh = createGh(runner)
  await assert.rejects(gh.write(['api', '--method', 'PUT', 'repos/o/r/pulls/7/merge', '-f', 'merge_method=squash'], 'vera-quill'), (error: unknown) => error instanceof GhError && error.kind === 'auth')
  assert.equal(writesOf(calls).length, 1)
  assert.equal(calls.filter((call) => call.args[0] === 'auth').length, 1)
  // reads recover: the next read asks gh for a new token
  await gh.run(['api', 'user', '--jq', '.login'])
  assert.equal(calls.filter((call) => call.args[0] === 'auth').length, 2)
})

test('an account lookup refused with a 401 ends the write: no retry, no write', async () => {
  const { runner, calls } = writeWorld({ userStderr: 'HTTP 401: Bad credentials' })
  const gh = createGh(runner)
  await assert.rejects(gh.write(['api', '--method', 'PUT', 'repos/o/r/pulls/7/merge', '-f', 'merge_method=squash'], 'vera-quill'), WriteIdentityError)
  assert.equal(calls.filter((call) => call.args[0] === 'api' && call.args[1] === 'user').length, 1)
  assert.equal(writesOf(calls).length, 0)
})

test('a write for another account than the one signed in never reaches gh, and names both', async () => {
  const { runner, calls } = writeWorld({ account: 'someone-else' })
  const gh = createGh(runner)
  await assert.rejects(gh.write(['api', '--method', 'PUT', 'repos/o/r/pulls/7/merge', '-f', 'merge_method=squash'], 'vera-quill'), (error: unknown) =>
    error instanceof WriteIdentityError && error.login === 'someone-else')
  assert.equal(writesOf(calls).length, 0)
})

test('a write does not retry when gh fails to start, either', async () => {
  let writes = 0
  const gh = createGh(async (args) => {
    if (args[0] === 'auth') return ok('gho_t\n')
    if (args[0] === 'api') return ok('vera-quill\n')
    writes += 1
    throw new Error('spawn gh ENOENT')
  })
  await assert.rejects(gh.write(['pr', 'merge', '7'], 'vera-quill'), /cannot run gh/)
  assert.equal(writes, 1)
})

// the post path's deadlines (section 8, Launching runs, A post in flight): a write run with limits stops waiting for a gh that does not answer, kills it, and never goes on from a late answer

const limits = { readMs: 100, writeMs: 200 }
const forever = (): Promise<never> => new Promise<never>(() => {})
const tokenFor = (args: string[]): boolean => args[0] === 'auth' && args[1] === 'token'

type Hang = { name: string, matches: (args: string[]) => boolean, phase: 'read' | 'write' }
const hangs: Hang[] = [
  { name: 'the token read', matches: tokenFor, phase: 'read' },
  { name: 'the account lookup', matches: (args) => args[0] === 'api' && args[1] === 'user', phase: 'read' },
  { name: 'a read before the write', matches: (args) => args[0] === 'api' && args[1] === 'repos/o/r/pulls/1', phase: 'read' },
  { name: 'the write', matches: (args) => args[0] === 'pr', phase: 'write' },
]

const hangingWorld = (hang: Hang, late?: Promise<void>) => {
  const seen: { args: string[], signal: AbortSignal | undefined }[] = []
  const events: string[] = []
  const gh = createGh(async (args, options) => {
    seen.push({ args, signal: options?.signal })
    if (hang.matches(args)) {
      if (late === undefined) await forever()
      await late
    }
    if (tokenFor(args)) return ok('tok\n')
    if (args[0] === 'api' && args[1] === 'user') return ok('me\n')
    return ok('done\n')
  })
  const write = (): Promise<string> => gh.write(['pr', 'comment', '1'], 'me', async (read) => {
    events.push('check')
    await read(['api', 'repos/o/r/pulls/1'])
    events.push('checked')
  }, limits)
  return { gh, seen, events, write }
}

for (const hang of hangs) {
  test(`a write with limits stops waiting for ${hang.name}: a ${hang.phase} timeout, the child told to stop, and nothing after it runs`, async () => {
    const world = hangingWorld(hang)
    const started = Date.now()
    const error = await world.write().then(() => null, (failure: unknown) => failure)
    assert.ok(error instanceof GhTimeoutError, String(error))
    assert.equal(error.kind, 'timeout')
    assert.equal(error.phase, hang.phase)
    assert.ok(Date.now() - started < 2000)
    const hung = world.seen.filter((call) => hang.matches(call.args))
    assert.equal(hung.length, 1)
    assert.equal(hung[0]?.signal?.aborted, true, 'the runner was told to stop the child')
    // nothing went on from the hung step
    if (hang.phase === 'read') assert.equal(world.seen.some((call) => call.args[0] === 'pr'), false, 'no write was made')
    const names = world.seen.map((call) => call.args[0])
    assert.equal(names.at(-1), hang.phase === 'write' ? 'pr' : hung[0]?.args[0])
  })

  test(`${hang.name} that finishes after its timeout changes nothing: no check, no write, and no second failure`, async () => {
    let release: () => void = () => {}
    const late = new Promise<void>((resolve) => { release = resolve })
    const world = hangingWorld(hang, late)
    const error = await world.write().then(() => null, (failure: unknown) => failure)
    assert.ok(error instanceof GhTimeoutError)
    const before = { calls: world.seen.length, events: [...world.events] }
    release()
    await delay(300)
    assert.equal(world.seen.length, before.calls, 'no further gh call after the late answer')
    assert.deepEqual(world.events, before.events)
  })
}

test('a token read that timed out is not kept: the next write asks gh for the token again', async () => {
  let reads = 0
  const gh = createGh(async (args) => {
    if (tokenFor(args)) {
      reads += 1
      if (reads === 1) await forever()
      return ok('tok\n')
    }
    if (args[0] === 'api' && args[1] === 'user') return ok('me\n')
    return ok('done\n')
  })
  await assert.rejects(() => gh.write(['pr', 'comment', '1'], 'me', undefined, limits), GhTimeoutError)
  assert.equal(await gh.write(['pr', 'comment', '1'], 'me', undefined, limits), 'done\n')
  assert.equal(reads, 2)
})

test('a write without limits is unchanged: it waits for gh and passes no signal', async () => {
  const seen: (AbortSignal | undefined)[] = []
  const gh = createGh(async (args, options) => {
    seen.push(options?.signal)
    if (tokenFor(args)) return ok('tok\n')
    if (args[0] === 'api' && args[1] === 'user') return ok('me\n')
    await delay(120)
    return ok('done\n')
  })
  assert.equal(await gh.write(['pr', 'comment', '1'], 'me'), 'done\n')
  assert.deepEqual(seen, [undefined, undefined, undefined])
})

// a stand-in gh that ignores SIGTERM, to see that the real runner kills it anyway

const stubborn = async (): Promise<{ script: string, pidFile: string, cleanup: () => Promise<void> }> => {
  const dir = await mkdtemp(join(tmpdir(), 'pit-view-stubborn-'))
  const script = join(dir, 'gh')
  const pidFile = join(dir, 'pid')
  await writeFile(script, `#!/bin/sh\ntrap '' TERM\necho $$ > "${pidFile}"\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 })
  return { script, pidFile, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('the real runner stops a child that ignores SIGTERM: told to stop, it gets SIGKILL after the grace and its result arrives', async () => {
  const fake = await stubborn()
  try {
    const controller = new AbortController()
    const running = commandRunner(fake.script, 1500)(['pr', 'comment'], { signal: controller.signal })
    for (let turn = 0; turn < 100; turn += 1) {
      if ((await readFile(fake.pidFile, 'utf8').catch(() => '')).trim() !== '') break
      await delay(20)
    }
    const pid = Number((await readFile(fake.pidFile, 'utf8')).trim())
    assert.ok(alive(pid))
    controller.abort()
    await delay(200)
    assert.ok(alive(pid), 'SIGTERM alone does not stop it')
    const result = await running
    assert.notEqual(result.code, 0)
    assert.equal(alive(pid), false, 'SIGKILL did')
  } finally {
    await fake.cleanup()
  }
})

test('a signal already aborted starts no child', async () => {
  const fake = await stubborn()
  try {
    const controller = new AbortController()
    controller.abort()
    const result = await commandRunner(fake.script, 150)(['pr'], { signal: controller.signal })
    assert.notEqual(result.code, 0)
    assert.equal((await readFile(fake.pidFile, 'utf8').catch(() => '')).trim(), '')
  } finally {
    await fake.cleanup()
  }
})

test('with the real runner, a write whose child ignores SIGTERM times out at its deadline, without waiting for the kill', async () => {
  const fake = await stubborn()
  try {
    const real = commandRunner(fake.script, 3000)
    const gh = createGh(async (args, options) => (tokenFor(args) ? ok('tok\n') : real(args, options)))
    const started = Date.now()
    const error = await gh.write(['pr', 'comment', '1'], 'me', undefined, { readMs: 300, writeMs: 300 }).then(() => null, (failure: unknown) => failure)
    assert.ok(error instanceof GhTimeoutError)
    assert.ok(Date.now() - started < 2500, 'settled at the deadline, not after the grace')
    // on a busy machine the deadline can pass before the child has written its pid; it is killed all the same, so a file that
    // never appears past the 3-second kill grace means the child ended before it got that far
    let written = ''
    for (let turn = 0; turn < 200 && written === ''; turn += 1) {
      written = (await readFile(fake.pidFile, 'utf8').catch(() => '')).trim()
      if (written === '') await delay(20)
    }
    if (written === '') return
    const pid = Number(written)
    for (let turn = 0; turn < 400 && alive(pid); turn += 1) await delay(20)
    assert.equal(alive(pid), false)
  } finally {
    await fake.cleanup()
  }
})
