// test/actions.test.ts
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { reportHash } from '../src/reports.ts'
import { ghArgs, orList, parseAction, postFileDeadlineMs, postReadDeadlineMs, postWriteDeadlineMs, realPostFiles } from '../src/actions.ts'
import type { PostDeadlines, PostFiles } from '../src/actions.ts'
import { isPrimaryBase } from '../src/derive.ts'
import { awaitsCheckedPost, LaunchError, unknownMarkSettleMs } from '../src/launcher.ts'
import { builtInRegistry, namesInText } from '../src/models.ts'
import * as tandem from '../src/tandem.ts'
import type { ConsolidationRecord } from '../src/tandem.ts'
import { doneTone } from '../public/agent.ts'
import type { RunView } from '../public/agent.ts'
import { autoRunRows, clearMarkAskModel, drawerModel } from '../public/drawerview.ts'
import { defaultAutoReview } from '../src/autoreview.ts'
import type { Config } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenResponse } from '../src/github.ts'
import type { Patch, View } from '../src/poller.ts'
import { startServer } from '../src/server.ts'
import type { PitServer } from '../src/server.ts'
import { scenario } from './fixtures/scenario.ts'
import { failed, fakeLaunch, fakeRunner, fakeTime, field, fixtureRunner, ok, singlePr, tempDir, updateResult } from './helpers.ts'
import type { Call, FakeLaunch, FakeRunner, FakeTime } from './helpers.ts'

// every GitHub write below goes to a fake gh; nothing here can reach a real PR

type Harness = { server: PitServer, runner: FakeRunner, launch: FakeLaunch, base: string, home: string, logs: string[], time: FakeTime, removeHome: () => Promise<void>, cleanup: () => Promise<void> }

const people = [
  { login: 'alex-mendez', alias: 'Alex', initials: 'AM', color: '#0F766E', avatar: 'github' },
  { login: 'sam-tran', alias: 'Sam', initials: 'ST', color: '#B45309', avatar: 'github' },
]

// a gh that answers the fixture world, records the writes it was asked for, and lets a test change what the one-PR query and the account lookup say
type Behavior = {
  // the account `gh api user` reports
  account?: string
  // a write that fails with this stderr
  writeError?: string
  // the stderr of a write that fails, chosen by its command line; undefined lets it succeed
  writeErrorOf?: (args: string[]) => string | undefined
  // holds every write until the returned function is called
  gate?: Promise<void>
  single?: (number: number) => Promise<unknown>
  // the base branch each listed PR has, by number, instead of the fixture's
  bases?: Record<number, string>
  // the mergeable value each listed PR has, by number, instead of the fixture's
  mergeable?: Record<number, string>
  // the mergeStateStatus each listed PR has, by number, instead of the fixture's
  mergeStates?: Record<number, string>
  // the reviewDecision each listed PR has, by number, instead of the fixture's
  decisions?: Record<number, string>
  // the listed PRs that are drafts, whatever the fixture says
  drafts?: readonly number[]
  // the listed PRs whose first check run failed
  failing?: readonly number[]
  // the listed PRs whose second check is still running, whatever the first concluded
  checking?: readonly number[]
  // what the live read of a commit's running checks prints, one name a line, whatever the cache shows: none by default
  liveRunning?: string
  // called when a write has been accepted
  onWrite?: () => void
  // changes each node of the open list as GitHub would send it, after the fields above
  edit?: (node: Record<string, unknown> & { number: number }) => void
  // what the live read of one PR (just before a merge) says, over the fixture's own state
  live?: (number: number) => Record<string, unknown>
  // the lines the live read of a PR's reviews prints: login, commit, and state, tab separated
  reviews?: string
  // what a post prints on stdout
  postOutput?: string
  // what each post's --body-file held when gh opened it
  bodies?: { path: string, text: string, mode: number }[]
  // runs when the reviews are read live: after the report is checked and before gh writes
  onReviews?: () => Promise<void>
  // runs first on every gh call, before it is answered, so a test can hold the post at any step or do something in between
  onCall?: (args: string[]) => Promise<void>
}

const isWrite = (args: string[]): boolean =>
  (args[0] === 'pr' && ['ready', 'merge', 'review', 'comment'].includes(args[1] ?? '')) || (args[0] === 'api' && args.includes('--method'))

const writesOf = (runner: FakeRunner): Call[] => runner.calls.filter((call) => isWrite(call.args))
const singleCallsOf = (runner: FakeRunner): Call[] =>
  runner.calls.filter((call) => call.args[0] === 'api' && (field(call.args, 'query') ?? '').includes('query SinglePullRequest'))

const isLiveRead = (args: string[]): boolean => args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(args[1] ?? '') && !args.includes('--method')
const liveReadsOf = (runner: FakeRunner): Call[] => runner.calls.filter((call) => isLiveRead(call.args))
const isLiveCiRead = (args: string[]): boolean => args[0] === 'api' && args.some((arg) => /^repos\/[^/]+\/[^/]+\/commits\/[0-9a-f]{40}\/(check-runs|status)\?per_page=100$/.test(arg))
const liveCiReadsOf = (runner: FakeRunner): Call[] => runner.calls.filter((call) => isLiveCiRead(call.args))
const isReviewsRead = (args: string[]): boolean => args[0] === 'api' && args.some((arg) => /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/reviews$/.test(arg))

// the head SHA and base the fixture world gives each listed PR
const listed = async (number: number): Promise<{ sha: string, base: string }> => {
  const node = (await singlePr(number)).data.repository!.pullRequest!
  return { sha: node.headRefOid, base: node.baseRefName }
}

// a merge request as the page sends it: the full head SHA and base branch the confirmation showed
const mergeBody = async (number: number): Promise<{ action: 'merge', headSha: string, base: string }> => {
  const { sha, base } = await listed(number)
  return { action: 'merge', headSha: sha, base }
}

// a well-formed merge body for refusals that come before the binding is compared
const placeholderMerge = { action: 'merge', headSha: 'a'.repeat(40), base: 'main' }

const ghWorld = (behavior: Behavior = {}): FakeRunner => {
  const base = fixtureRunner()
  return fakeRunner(async (args) => {
    await behavior.onCall?.(args)
    if (isLiveRead(args)) {
      const number = Number(args[1]!.split('/').pop())
      const { sha, base: ref } = await listed(number)
      return ok(JSON.stringify({ state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'clean', base: { ref }, head: { sha }, ...behavior.live?.(number) }))
    }
    if (isLiveCiRead(args)) return ok(args.some((arg) => arg.includes('/check-runs?')) ? behavior.liveRunning ?? '' : '')
    if (isReviewsRead(args)) {
      await behavior.onReviews?.()
      return ok(behavior.reviews ?? '')
    }
    if (isWrite(args)) {
      await behavior.gate
      const bodyFile = args.includes('--body-file') ? args[args.indexOf('--body-file') + 1] : undefined
      if (bodyFile !== undefined && behavior.bodies !== undefined) {
        behavior.bodies.push({ path: bodyFile, text: await readFile(bodyFile, 'utf8'), mode: (await stat(bodyFile)).mode & 0o777 })
      }
      if (behavior.writeError !== undefined) return failed(behavior.writeError)
      const refused = behavior.writeErrorOf?.(args)
      if (refused !== undefined) return failed(refused)
      behavior.onWrite?.()
      return ok(args[1] === 'review' || args[1] === 'comment' ? behavior.postOutput ?? '' : '')
    }
    if (args[0] === 'api' && args[1] === 'user') return ok(`${behavior.account ?? scenario.viewer}\n`)
    if (args[0] === 'api' && args[1] === 'graphql' && (field(args, 'query') ?? '').includes('query SinglePullRequest') && behavior.single !== undefined) {
      return ok(JSON.stringify(await behavior.single(Number(field(args, 'number')))))
    }
    const answer = await base.runner(args)
    // the one-PR refresh a refusal starts reads the PR with the same changes, as GitHub would answer it
    if (behavior.edit !== undefined && args[0] === 'api' && args[1] === 'graphql' && (field(args, 'query') ?? '').includes('query SinglePullRequest')) {
      const parsed = JSON.parse(answer.stdout) as { data: { repository: { pullRequest: (Record<string, unknown> & { number: number }) | null } | null } }
      const node = parsed.data.repository?.pullRequest
      if (node != null) behavior.edit(node)
      return ok(JSON.stringify(parsed))
    }
    if ((behavior.bases !== undefined || behavior.mergeable !== undefined || behavior.mergeStates !== undefined || behavior.decisions !== undefined || behavior.drafts !== undefined || behavior.failing !== undefined || behavior.checking !== undefined || behavior.edit !== undefined) && args[0] === 'api' && args[1] === 'graphql' && (field(args, 'query') ?? '').includes('query OpenPullRequests')) {
      const parsed = JSON.parse(answer.stdout) as RawOpenResponse
      for (const node of parsed.data.repository?.pullRequests.nodes ?? []) {
        node.baseRefName = behavior.bases?.[node.number] ?? node.baseRefName
        node.mergeable = (behavior.mergeable?.[node.number] ?? node.mergeable) as typeof node.mergeable
        node.mergeStateStatus = (behavior.mergeStates?.[node.number] ?? node.mergeStateStatus) as typeof node.mergeStateStatus
        node.reviewDecision = (behavior.decisions?.[node.number] ?? node.reviewDecision) as typeof node.reviewDecision
        if (behavior.drafts?.includes(node.number) === true) node.isDraft = true
        const first = node.headCommit.nodes[0]?.commit.statusCheckRollup?.contexts.nodes[0] as { conclusion?: string } | undefined
        if (behavior.failing?.includes(node.number) === true && first !== undefined) first.conclusion = 'FAILURE'
        behavior.edit?.(node as unknown as Record<string, unknown> & { number: number })
        const contexts = node.headCommit.nodes[0]?.commit.statusCheckRollup?.contexts.nodes
        if (behavior.checking?.includes(node.number) === true && contexts !== undefined) contexts.push({ __typename: 'CheckRun', name: 'slow-suite', status: 'IN_PROGRESS', conclusion: null } as unknown as (typeof contexts)[number])
      }
      return ok(JSON.stringify(parsed))
    }
    return answer
  })
}

const setup = async ({ config = {}, runner = ghWorld(), restarting, deadlines, files }: { config?: Partial<Config>, runner?: FakeRunner, restarting?: Harness, deadlines?: PostDeadlines, files?: PostFiles } = {}): Promise<Harness> => {
  const logs: string[] = []
  const { dir: home, cleanup: removeHome } = restarting === undefined ? await tempDir() : { dir: restarting.home, cleanup: restarting.removeHome }
  const configPath = join(home, '.config', 'pit-view', 'config.json')
  await mkdir(join(configPath, '..'), { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo: scenario.repo, viewer: scenario.viewer, people, ...config }), 'utf8')
  const time = fakeTime()
  const launch = fakeLaunch()
  const server = await startServer({
    home,
    port: 0,
    runner: runner.runner,
    clock: time.clock,
    timers: time.timers,
    timeZone: scenario.timeZone,
    configPath,
    cachePath: join(home, '.local', 'state', 'pit-view', 'cache.sqlite'),
    stateDir: join(home, '.local', 'state', 'pit-view'),
    publicDir: join(home, 'public'),
    launch: launch.deps,
    log: (line) => { logs.push(line) },
    pageSize: scenario.pageSize,
    ...(deadlines === undefined ? {} : { postDeadlines: deadlines }),
    ...(files === undefined ? {} : { postFiles: files }),
  })
  const cleanup = async (): Promise<void> => {
    await server.close()
    await removeHome()
  }
  return { server, runner, launch, base: server.url, home, logs, time, removeHome, cleanup }
}

const filled = async (h: Harness): Promise<void> => {
  const response = await fetch(`${h.base}/api/refresh`, { method: 'POST' })
  assert.equal(response.status, 200)
  await h.server.poller.idle()
}

// a request body as the page sends it: the repository the confirmation displayed is always in it, so a test that does not mean to vary it gets the configured one
const withRepo = (body: unknown): unknown =>
  typeof body === 'object' && body !== null && !Array.isArray(body) && !('repo' in body) ? { repo: scenario.repo, ...body } : body

const act = async (h: Harness, number: number | string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number, body: Record<string, unknown> }> => {
  const response = await fetch(`${h.base}/api/prs/${number}/actions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: h.base, 'X-Pit-View-Token': h.server.token, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(withRepo(body)),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

const rowOf = async (h: Harness, number: number): Promise<OpenRow | undefined> => {
  const view = await (await fetch(`${h.base}/api/view`)).json() as View
  return [...view.mine.groups, ...view.others.groups].flatMap((group) => group.rows as OpenRow[]).find((row) => row.number === number)
}

const until = async (check: () => boolean): Promise<void> => {
  for (let tries = 0; tries < 400 && !check(); tries += 1) await delay(5)
  assert.ok(check(), 'condition reached')
}

// the patches the event stream carries, collected from the moment it is opened
const collectPatches = async (base: string): Promise<{ patches: Patch[], close: () => void }> => {
  const controller = new AbortController()
  const response = await fetch(`${base}/api/events?client=tab-1&visible=true&paused=true`, { signal: controller.signal })
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const patches: Patch[] = []
  let buffer = ''
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const frame = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          if (frame.startsWith('event: patch\n')) patches.push(JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as Patch)
        }
      }
    } catch {
      // aborted at the end of the test
    }
  })()
  return { patches, close: () => controller.abort() }
}

// the scenario's PRs: 101 is the viewer's and open for review, 103 the viewer's draft, 106 and 113 are other people's
// a review request as the page sends it for a PR that was not a draft when the confirmation opened
const requestReview = { action: 'requestReview', reviewer: 'sam-tran', draft: false }

test('an action needs a same-origin Origin header and this start\'s token, and a refusal reaches neither gh nor GitHub', async () => {
  const h = await setup()
  try {
    await filled(h)
    const before = h.runner.calls.length
    assert.equal((await act(h, 103, { action: 'markReady' }, { Origin: '' })).status, 403)
    const noOrigin = await fetch(`${h.base}/api/prs/103/actions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pit-View-Token': h.server.token },
      body: JSON.stringify({ action: 'markReady' }),
    })
    assert.equal(noOrigin.status, 403)
    assert.match(String((await noOrigin.json() as { error: string }).error), /Origin/)
    assert.equal((await act(h, 103, { action: 'markReady' }, { Origin: 'http://attacker.test' })).status, 403)
    assert.equal((await act(h, 103, { action: 'markReady' }, { Origin: 'https://127.0.0.1' })).status, 403)
    const noToken = await fetch(`${h.base}/api/prs/103/actions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: h.base },
      body: JSON.stringify({ action: 'markReady' }),
    })
    assert.equal(noToken.status, 403)
    assert.match(String((await noToken.json() as { error: string }).error), /token/)
    const wrong = await act(h, 103, { action: 'markReady' }, { 'X-Pit-View-Token': 'not-the-token' })
    assert.equal(wrong.status, 403)
    assert.match(String(wrong.body.error), /token/)
    // nothing was asked of gh at all: not even the account lookup
    assert.equal(h.runner.calls.length, before)
  } finally {
    await h.cleanup()
  }
})

test('the Host check applies, and the body must be JSON', async () => {
  const h = await setup()
  try {
    await filled(h)
    // fetch will not set Host, so this one goes out as a raw request
    const foreignHost = await new Promise<number>((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port: h.server.port,
        path: '/api/prs/103/actions',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Pit-View-Token': h.server.token, Origin: h.base, Host: 'pit-view.attacker.test' },
      }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.end(JSON.stringify({ action: 'markReady' }))
    })
    assert.equal(foreignHost, 403)
    assert.equal((await act(h, 103, 'action=markReady', { 'Content-Type': 'text/plain' })).status, 415)
    assert.equal((await act(h, 103, '{not json')).status, 400)
    assert.equal(writesOf(h.runner).length, 0)
  } finally {
    await h.cleanup()
  }
})

test('the server refuses what the page should never send: a bad number, body, action, or field', async () => {
  const h = await setup()
  try {
    await filled(h)
    assert.equal((await act(h, 'abc', { action: 'markReady' })).status, 400)
    assert.equal((await act(h, 0, { action: 'markReady' })).status, 400)
    assert.equal((await act(h, 103, [])).status, 400)
    assert.equal((await act(h, 103, {})).status, 400)
    assert.equal((await act(h, 103, { action: 'approve' })).status, 400)
    assert.equal((await act(h, 103, { action: 'comment' })).status, 400)
    assert.equal((await act(h, 103, { action: 'markReady', batch: [101, 102] })).status, 400)
    assert.equal((await act(h, 103, { action: 'markReady', reviewer: 'sam-tran' })).status, 400)
    assert.equal((await act(h, 101, { action: 'requestReview' })).status, 400)
    assert.equal((await act(h, 101, { action: 'requestReview', reviewer: '' })).status, 400)
    assert.equal((await act(h, 101, { action: 'requestReview', reviewer: ['sam-tran'] })).status, 400)
    // the draft state the confirmation showed is required on a review request, as a boolean, and refused on any other action
    assert.equal((await act(h, 101, { action: 'requestReview', reviewer: 'sam-tran' })).status, 400)
    assert.equal((await act(h, 101, { action: 'requestReview', reviewer: 'sam-tran', draft: 'false' })).status, 400)
    assert.equal((await act(h, 103, { action: 'markReady', draft: true })).status, 400)
    assert.equal(writesOf(h.runner).length, 0)
  } finally {
    await h.cleanup()
  }
})

test('an action is refused for other people\'s PRs and for PRs that are not open, whatever the page says', async () => {
  const h = await setup()
  try {
    await filled(h)
    for (const [number, action] of [[106, { action: 'markReady' }], [106, { action: 'convertToDraft' }], [113, requestReview], [119, { action: 'markReady' }]] as const) {
      const refused = await act(h, number, action)
      assert.equal(refused.status, 422, `#${number} ${action.action}`)
      assert.match(String(refused.body.error), /not your PR/)
    }
    const unknown = await act(h, 999, { action: 'markReady' })
    assert.equal(unknown.status, 422)
    assert.match(String(unknown.body.error), /not an open PR/)
    assert.equal(writesOf(h.runner).length, 0)
  } finally {
    await h.cleanup()
  }
})

test('the viewer must be known: with no viewer configured and none from gh, every PR is someone else\'s', async () => {
  const h = await setup({ config: { viewer: '' }, runner: fakeRunner((args) => (args[0] === 'config' ? failed('') : args[0] === 'api' && args[1] === 'user' ? failed('no account') : ok(''))) })
  try {
    const refused = await act(h, 103, { action: 'markReady' })
    assert.equal(refused.status, 422)
    assert.equal(writesOf(h.runner).length, 0)
  } finally {
    await h.cleanup()
  }
})

// the scenario's merge states for the viewer's own PRs: 102 is ready (approved, CLEAN), 101 and 120 are blocked, 104 needs review, 103 is a draft; 110 is ready but someone else's, and 100 was merged
const refusedWithoutGh = async (h: Harness, number: number | string, body: unknown, status: number, error: RegExp): Promise<void> => {
  const before = h.runner.calls.length
  const refused = await act(h, number, body)
  assert.equal(refused.status, status, `#${number}`)
  assert.match(String(refused.body.error), error, `#${number}`)
  // not even the account lookup: the refusal came before gh was asked anything
  assert.equal(h.runner.calls.length, before, `#${number} asked gh nothing`)
  assert.equal(writesOf(h.runner).length, 0)
}

test('merge squashes a ready PR of the viewer\'s own into its primary base through the REST endpoint, with the viewer\'s token', async () => {
  const h = await setup()
  try {
    await filled(h)
    const row = (await rowOf(h, 102))!
    assert.equal(row.merge.state, 'ready')
    assert.equal(row.section, 'mine')
    const done = await act(h, 102, await mergeBody(102))
    assert.equal(done.status, 200)
    assert.deepEqual(done.body, { number: 102, action: 'merge', done: true })
    assert.deepEqual(writesOf(h.runner).map((call) => call.args), [['api', '--method', 'PUT', `repos/${scenario.repo}/pulls/102/merge`, '-f', 'merge_method=squash', '-f', `sha=${(await listed(102)).sha}`]])
    assert.equal(writesOf(h.runner)[0]?.options?.env?.GH_TOKEN, 'gho_fixture_token')
    // the account was confirmed before the write
    const lookup = h.runner.calls.findIndex((call) => call.args[0] === 'api' && call.args[1] === 'user')
    assert.ok(lookup >= 0 && lookup < h.runner.calls.indexOf(writesOf(h.runner)[0]!))
    await until(() => singleCallsOf(h.runner).length === 1)
    assert.equal(field(singleCallsOf(h.runner)[0]!.args, 'number'), '102')
  } finally {
    await h.cleanup()
  }
})

test('merge is refused unless the cached merge state is ready, and gh is not asked anything', async () => {
  const h = await setup()
  try {
    await filled(h)
    for (const [number, state] of [[101, 'blocked'], [104, 'needsReview'], [120, 'blocked']] as const) {
      assert.equal((await rowOf(h, number))?.merge.state, state)
      await refusedWithoutGh(h, number, await mergeBody(102), 422, /not ready to merge/)
    }
  } finally {
    await h.cleanup()
  }
})

// an approved, conflict-free PR of the viewer's own (102) under each merge status GitHub can report: the server derives the same offer as the page, and the live read before the write agrees
test('merge is accepted for an approved PR GitHub reports as has_hooks or still checking, and the binding and live read are unchanged', async () => {
  for (const [status, liveState] of [['HAS_HOOKS', 'has_hooks'], ['UNKNOWN', 'clean']] as const) {
    const h = await setup({ runner: ghWorld({ mergeStates: { 102: status }, mergeable: status === 'UNKNOWN' ? { 102: 'UNKNOWN' } : {}, live: () => ({ mergeable_state: liveState }) }) })
    try {
      await filled(h)
      assert.equal((await rowOf(h, 102))?.merge.state, status === 'UNKNOWN' ? 'checking' : 'ready', status)
      const done = await act(h, 102, await mergeBody(102))
      assert.equal(done.status, 200, status)
      assert.deepEqual(writesOf(h.runner).map((call) => call.args), [['api', '--method', 'PUT', `repos/${scenario.repo}/pulls/102/merge`, '-f', 'merge_method=squash', '-f', `sha=${(await listed(102)).sha}`]], status)
      assert.equal(liveReadsOf(h.runner).length, 1, status)
    } finally {
      await h.cleanup()
    }
  }
})

test('merge is refused for an approved PR whose status GitHub reports as unstable, behind, or blocked, and gh is not asked anything', async () => {
  for (const status of ['UNSTABLE', 'BEHIND', 'BLOCKED']) {
    const h = await setup({ runner: ghWorld({ mergeStates: { 102: status } }) })
    try {
      await filled(h)
      await refusedWithoutGh(h, 102, await mergeBody(102), 422, /not ready to merge/)
    } finally {
      await h.cleanup()
    }
  }
})

test('merge for a PR still checking is refused with no write when the live read cannot confirm it', async () => {
  const h = await setup({ runner: ghWorld({ mergeStates: { 102: 'UNKNOWN' }, mergeable: { 102: 'UNKNOWN' }, live: () => ({ mergeable: null, mergeable_state: 'unknown' }) }) })
  try {
    await filled(h)
    const refused = await act(h, 102, await mergeBody(102))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /not mergeable right now/)
    assert.equal(writesOf(h.runner).length, 0)
  } finally {
    await h.cleanup()
  }
})

test('merge is refused for a draft, and gh is not asked anything', async () => {
  const h = await setup()
  try {
    await filled(h)
    assert.equal((await rowOf(h, 103))?.merge.state, 'draft')
    await refusedWithoutGh(h, 103, placeholderMerge, 422, /is a draft/)
  } finally {
    await h.cleanup()
  }
})

test('merge is refused for other people\'s PRs, even a ready one, and gh is not asked anything', async () => {
  const h = await setup()
  try {
    await filled(h)
    assert.equal((await rowOf(h, 110))?.merge.state, 'ready')
    await refusedWithoutGh(h, 110, placeholderMerge, 422, /not your PR/)
    await refusedWithoutGh(h, 106, placeholderMerge, 422, /not your PR/)
  } finally {
    await h.cleanup()
  }
})

test('merge is refused for a PR that is not open, and gh is not asked anything', async () => {
  const h = await setup()
  try {
    await filled(h)
    // 100 is the viewer's own PR, already merged; 999 was never fetched
    await refusedWithoutGh(h, 100, placeholderMerge, 422, /not an open PR/)
    await refusedWithoutGh(h, 999, placeholderMerge, 422, /not an open PR/)
  } finally {
    await h.cleanup()
  }
})

test('merge is refused unless the PR targets the primary branch: a stacked PR or a release branch is refused with no gh call', async () => {
  const h = await setup({ runner: ghWorld({ bases: { 102: 'feat/parent-branch' } }) })
  try {
    await filled(h)
    const row = (await rowOf(h, 102))!
    assert.equal(row.merge.state, 'ready')
    assert.equal(row.baseRef, 'feat/parent-branch')
    await refusedWithoutGh(h, 102, placeholderMerge, 422, /feat\/parent-branch.*main|primary branch/)
  } finally {
    await h.cleanup()
  }
  const release = await setup({ runner: ghWorld({ bases: { 102: 'release/2.4' } }) })
  try {
    await filled(release)
    await refusedWithoutGh(release, 102, placeholderMerge, 422, /release\/2\.4/)
    assert.equal(writesOf(release.runner).length, 0)
  } finally {
    await release.cleanup()
  }
})

test('merge goes by the default branch the cache holds: master is refused where the repository\'s default is main', async () => {
  const h = await setup({ runner: ghWorld({ bases: { 102: 'master' } }) })
  try {
    await filled(h)
    await refusedWithoutGh(h, 102, placeholderMerge, 422, /master/)
  } finally {
    await h.cleanup()
  }
})

// #114 is Dependabot's PR into main, with its checks passing: approved and CLEAN, it reads Ready in the bots group
const botReady = { decisions: { 114: 'APPROVED' }, mergeStates: { 114: 'CLEAN' } }

test('merge squashes a bot\'s PR that reads Ready into its primary base, bound to its head, with the viewer\'s token, the account confirmed and the PR read live first', async () => {
  const h = await setup({ runner: ghWorld(botReady) })
  try {
    await filled(h)
    const row = (await rowOf(h, 114))!
    assert.deepEqual([row.section, row.group, row.merge.state, row.primaryBase], ['others', 'bots', 'ready', true])
    const done = await act(h, 114, await mergeBody(114))
    assert.equal(done.status, 200)
    assert.deepEqual(done.body, { number: 114, action: 'merge', done: true })
    assert.deepEqual(writesOf(h.runner).map((call) => call.args), [['api', '--method', 'PUT', `repos/${scenario.repo}/pulls/114/merge`, '-f', 'merge_method=squash', '-f', `sha=${(await listed(114)).sha}`]])
    assert.equal(writesOf(h.runner)[0]?.options?.env?.GH_TOKEN, 'gho_fixture_token')
    const write = h.runner.calls.indexOf(writesOf(h.runner)[0]!)
    const lookup = h.runner.calls.findIndex((call) => call.args[0] === 'api' && call.args[1] === 'user')
    assert.ok(lookup >= 0 && lookup < write, 'the account was confirmed before the write')
    assert.equal(liveReadsOf(h.runner).length, 1)
    assert.ok(h.runner.calls.indexOf(liveReadsOf(h.runner)[0]!) < write, 'the PR was read live before the write')
  } finally {
    await h.cleanup()
  }
})

test('every action but Merge is refused on a bot\'s PR, even one that reads Ready, and gh is not asked anything', async () => {
  const h = await setup({ runner: ghWorld(botReady) })
  try {
    await filled(h)
    assert.equal((await rowOf(h, 114))?.merge.state, 'ready')
    const { sha, base } = await listed(114)
    const bodies = [
      { action: 'markReady' },
      { action: 'convertToDraft' },
      requestReview,
      { action: 'update', viewer: scenario.viewer, headSha: sha, base },
      { action: 'resolveConflicts', viewer: scenario.viewer, headSha: sha, base },
      { action: 'close', viewer: scenario.viewer, headSha: sha, runId: 1, comment: '' },
    ]
    for (const body of bodies) await refusedWithoutGh(h, 114, body, 422, /bot's PR, not yours; of the direct actions only Merge applies to it/)
  } finally {
    await h.cleanup()
  }
})

test('merge is refused on a bot\'s PR that is a draft, conflicts, is unstable, has a failing check, is still checking, or targets another branch, and gh is not asked anything', async () => {
  for (const [name, behavior, error] of [
    ['draft', { ...botReady, drafts: [114] }, /draft; Pit View merges a bot's PR only once it is not a draft/],
    ['conflicts', { ...botReady, mergeable: { 114: 'CONFLICTING' } }, /not ready to merge.*Conflicts/],
    ['unstable', { ...botReady, mergeStates: { 114: 'UNSTABLE' } }, /not ready to merge: its merge state is Blocked/],
    ['failing check', { ...botReady, failing: [114] }, /not ready to merge.*CI failing/],
    // the viewer's own PR is offered Merge while GitHub is still checking it, and the live read decides; a bot's PR is not, so the live read is never reached even when it would say clean
    ['checking', { ...botReady, mergeStates: { 114: 'UNKNOWN' } }, /still checking; Pit View merges a bot's PR only once its merge state is Ready/],
    ['release target', { ...botReady, bases: { 114: 'release/2.4' } }, /targets release\/2\.4, not the primary branch/],
    ['not approved', { mergeStates: { 114: 'CLEAN' } }, /not ready to merge/],
  ] as const) {
    const h = await setup({ runner: ghWorld(behavior) })
    try {
      await filled(h)
      const row = (await rowOf(h, 114))!
      assert.equal(row.group, 'bots', name)
      await refusedWithoutGh(h, 114, await mergeBody(114), 422, error)
    } finally {
      await h.cleanup()
    }
  }
})

test('a bot\'s PR merge is bound to the head and base the confirmation showed: a stale head or base is 409 and a moved live head is 422, with no write', async () => {
  // each in a world of its own, since the refusal reads the row again and the fixture's own #114 is not approved
  for (const stale of [{ headSha: 'b'.repeat(40) }, { base: 'release/2.4' }]) {
    const h = await setup({ runner: ghWorld(botReady) })
    try {
      await filled(h)
      const refused = await act(h, 114, { ...await mergeBody(114), ...stale })
      assert.equal(refused.status, 409, JSON.stringify(stale))
      assert.match(String(refused.body.error), /changed since you saw it.*nothing was merged/)
      assert.equal(liveReadsOf(h.runner).length, 0, 'refused before the live read')
      assert.equal(writesOf(h.runner).length, 0)
    } finally {
      await h.cleanup()
    }
  }
  const moved = await setup({ runner: ghWorld({ ...botReady, live: (number) => number === 114 ? { head: { sha: 'c'.repeat(40) } } : {} }) })
  try {
    await filled(moved)
    const refused = await act(moved, 114, await mergeBody(114))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /new commits since you saw it; nothing was merged/)
    assert.equal(writesOf(moved.runner).length, 0)
  } finally {
    await moved.cleanup()
  }
})

test('whose PR it is comes from the cached author and the bots list, never the request: an author field is 400, and a bot left off the list is not merged', async () => {
  const h = await setup({ runner: ghWorld(botReady) })
  try {
    await filled(h)
    await refusedWithoutGh(h, 114, { ...await mergeBody(114), author: 'dependabot' }, 400, /unknown field author/)
    // a human's PR that reads Ready is still refused, whatever the request says
    assert.equal((await rowOf(h, 110))?.merge.state, 'ready')
    await refusedWithoutGh(h, 110, placeholderMerge, 422, /not your PR/)
  } finally {
    await h.cleanup()
  }
  const unlisted = await setup({ config: { bots: ['renovate'] }, runner: ghWorld(botReady) })
  try {
    await filled(unlisted)
    assert.notEqual((await rowOf(unlisted, 114))?.group, 'bots')
    await refusedWithoutGh(unlisted, 114, await mergeBody(114), 422, /not your PR/)
  } finally {
    await unlisted.cleanup()
  }
})

test('the primary branch is the default branch when it is known, and exactly master or main when it is not', () => {
  assert.equal(isPrimaryBase('main', 'main'), true)
  assert.equal(isPrimaryBase('master', 'main'), false)
  assert.equal(isPrimaryBase('develop', 'develop'), true)
  assert.equal(isPrimaryBase('release/2.4', 'main'), false)
  for (const name of ['master', 'main']) assert.equal(isPrimaryBase(name, null), true)
  for (const name of ['Main', 'main2', 'release', 'feat/x', '', 'origin/main', 'main ']) assert.equal(isPrimaryBase(name, null), false, name)
})

test('merge takes no other field: a method, a branch deletion, admin or auto flag, or a message is refused before gh is asked', async () => {
  const h = await setup()
  try {
    await filled(h)
    for (const extra of [{ method: 'merge' }, { deleteBranch: true }, { admin: true }, { auto: true }, { subject: 'x' }, { body: 'x' }, { reviewer: 'sam-tran' }]) {
      await refusedWithoutGh(h, 102, { ...(await mergeBody(102)), ...extra }, 400, /unknown field|takes no reviewer/)
    }
  } finally {
    await h.cleanup()
  }
})

test('merge needs the same Origin and token as every action, and a refusal reaches neither gh nor GitHub', async () => {
  const h = await setup()
  try {
    await filled(h)
    const before = h.runner.calls.length
    assert.equal((await act(h, 102, await mergeBody(102), { Origin: 'http://attacker.test' })).status, 403)
    assert.equal((await act(h, 102, await mergeBody(102), { Origin: '' })).status, 403)
    assert.equal((await act(h, 102, await mergeBody(102), { 'X-Pit-View-Token': 'not-the-token' })).status, 403)
    const noToken = await fetch(`${h.base}/api/prs/102/actions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: h.base },
      body: JSON.stringify(await mergeBody(102)),
    })
    assert.equal(noToken.status, 403)
    assert.equal(h.runner.calls.length, before)
  } finally {
    await h.cleanup()
  }
})

test('merge is refused while gh is signed in as another account than the viewer, before any write', async () => {
  const h = await setup({ runner: ghWorld({ account: 'someone-else' }) })
  try {
    await filled(h)
    const refused = await act(h, 102, await mergeBody(102))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /someone-else/)
    assert.equal(writesOf(h.runner).length, 0)
  } finally {
    await h.cleanup()
  }
})

test('a merge GitHub refuses is a 502 with the reason and claims nothing: no done, no state change, and the row is read again', async () => {
  const h = await setup({ runner: ghWorld({ writeError: 'X Pull request is not mergeable: the base branch policy prohibits the merge' }) })
  try {
    await filled(h)
    const refused = await act(h, 102, await mergeBody(102))
    assert.equal(refused.status, 502)
    assert.match(String(refused.body.error), /base branch policy/)
    assert.equal(refused.body.errorKind, 'command')
    assert.equal(refused.body.done, undefined)
    assert.equal(writesOf(h.runner).length, 1)
    // the cache was not touched by the refusal: the PR is still an open, ready row
    await until(() => singleCallsOf(h.runner).length === 1)
    assert.equal((await rowOf(h, 102))?.merge.state, 'ready')
  } finally {
    await h.cleanup()
  }
})

test('after a merge the PR is refreshed on its own and its row leaves the open tables as a patch', async () => {
  const h = await setup({
    runner: ghWorld({
      // GitHub now says the PR is merged
      single: async (number) => singlePr(number, { state: 'MERGED' }),
    }),
  })
  try {
    await filled(h)
    const stream = await collectPatches(h.base)
    const cyclesBefore = (await (await fetch(`${h.base}/api/view`)).json() as View).sync.cycle?.id
    const done = await act(h, 102, await mergeBody(102))
    assert.equal(done.status, 200)
    await until(() => stream.patches.some((patch) => patch.removed.includes(102)))
    const mine = stream.patches.filter((patch) => patch.rows.some((row) => row.number === 102) || patch.removed.includes(102))
    assert.equal(mine[0]?.rows.find((row) => row.number === 102)?.refresh?.state, 'running')
    assert.equal(await rowOf(h, 102), undefined)
    // no cycle ran
    assert.equal((await (await fetch(`${h.base}/api/view`)).json() as View).sync.cycle?.id, cyclesBefore)
    assert.ok(stream.patches.every((patch) => patch.sync === undefined))
    stream.close()
  } finally {
    await h.cleanup()
  }
})

test('a second click while a merge is in flight writes once', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const h = await setup({ runner: ghWorld({ gate }) })
  try {
    await filled(h)
    const first = act(h, 102, await mergeBody(102))
    await until(() => writesOf(h.runner).length === 1)
    const second = await act(h, 102, await mergeBody(102))
    assert.equal(second.status, 409)
    release()
    assert.equal((await first).status, 200)
    assert.equal(writesOf(h.runner).length, 1)
  } finally {
    release()
    await h.cleanup()
  }
})

test('mark ready runs gh pr ready on a draft of the viewer\'s own and nothing else', async () => {
  const h = await setup()
  try {
    await filled(h)
    assert.equal((await rowOf(h, 103))?.merge.state, 'draft')
    const done = await act(h, 103, { action: 'markReady' })
    assert.equal(done.status, 200)
    assert.deepEqual(done.body, { number: 103, action: 'markReady', done: true })
    assert.deepEqual(writesOf(h.runner).map((call) => call.args), [['pr', 'ready', '103', '--repo', scenario.repo]])
    // the write ran with the viewer's own token, read from gh and passed as GH_TOKEN
    assert.equal(writesOf(h.runner)[0]?.options?.env?.GH_TOKEN, 'gho_fixture_token')
    await until(() => singleCallsOf(h.runner).length === 1)
    assert.equal(field(singleCallsOf(h.runner)[0]!.args, 'number'), '103')
  } finally {
    await h.cleanup()
  }
})

test('mark ready is refused for a PR that is not a draft, and convert to draft for one that is', async () => {
  const h = await setup()
  try {
    await filled(h)
    const ready = await act(h, 101, { action: 'markReady' })
    assert.equal(ready.status, 422)
    assert.match(String(ready.body.error), /not a draft/)
    const draft = await act(h, 103, { action: 'convertToDraft' })
    assert.equal(draft.status, 422)
    assert.match(String(draft.body.error), /already a draft/)
    assert.equal(writesOf(h.runner).length, 0)
  } finally {
    await h.cleanup()
  }
})

test('convert to draft runs gh pr ready --undo on an open PR of the viewer\'s own', async () => {
  const h = await setup()
  try {
    await filled(h)
    const done = await act(h, 101, { action: 'convertToDraft' })
    assert.equal(done.status, 200)
    assert.deepEqual(done.body, { number: 101, action: 'convertToDraft', done: true })
    assert.deepEqual(writesOf(h.runner).map((call) => call.args), [['pr', 'ready', '101', '--undo', '--repo', scenario.repo]])
    await until(() => singleCallsOf(h.runner).length === 1)
  } finally {
    await h.cleanup()
  }
})

test('request review asks GitHub for one reviewer chosen from people, and refuses anyone else', async () => {
  const h = await setup()
  try {
    await filled(h)
    const done = await act(h, 101, { action: 'requestReview', reviewer: 'Sam-Tran', draft: false })
    assert.equal(done.status, 200)
    assert.deepEqual(done.body, { number: 101, action: 'requestReview', done: true, reviewer: 'sam-tran' })
    assert.deepEqual(writesOf(h.runner).map((call) => call.args), [
      ['api', '--method', 'POST', `repos/${scenario.repo}/pulls/101/requested_reviewers`, '-f', 'reviewers[]=sam-tran'],
    ])
    await until(() => singleCallsOf(h.runner).length === 1)

    // someone who is not in people, the viewer themself, and a flag-shaped name
    for (const reviewer of ['priya-k', scenario.viewer, '--add-reviewer=x']) {
      const refused = await act(h, 101, { action: 'requestReview', reviewer, draft: false })
      assert.equal(refused.status, 422, reviewer)
    }
    assert.equal(writesOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

const isReadyCall = (args: string[]): boolean => args[0] === 'pr' && args[1] === 'ready'
const requestedReviewers = (number: number): string[] => ['api', '--method', 'POST', `repos/${scenario.repo}/pulls/${number}/requested_reviewers`, '-f', 'reviewers[]=sam-tran']
const markedReady = (number: number): string[] => ['pr', 'ready', String(number), '--repo', scenario.repo]

test('request review on a draft marks it ready and then requests the review, in that order, as one action with the viewer\'s token', async () => {
  const h = await setup()
  try {
    await filled(h)
    assert.equal((await rowOf(h, 103))?.merge.state, 'draft')
    const done = await act(h, 103, { ...requestReview, draft: true })
    assert.equal(done.status, 200)
    assert.deepEqual(done.body, { number: 103, action: 'requestReview', done: true, reviewer: 'sam-tran', markedReady: true })
    // exactly two writes, mark ready first, so the reviewer is notified of a PR that is ready
    assert.deepEqual(writesOf(h.runner).map((call) => call.args), [markedReady(103), requestedReviewers(103)])
    for (const call of writesOf(h.runner)) assert.equal(call.options?.env?.GH_TOKEN, 'gho_fixture_token')
    assert.ok(h.logs.some((line) => line.includes('PR #103: markReady before requestReview')))
    await until(() => singleCallsOf(h.runner).length === 1)
  } finally {
    await h.cleanup()
  }
})

test('request review on a PR that is not a draft sends the one request and never marks it ready', async () => {
  const h = await setup()
  try {
    await filled(h)
    assert.notEqual((await rowOf(h, 101))?.merge.state, 'draft')
    const done = await act(h, 101, requestReview)
    assert.equal(done.status, 200)
    assert.deepEqual(done.body, { number: 101, action: 'requestReview', done: true, reviewer: 'sam-tran' })
    assert.deepEqual(writesOf(h.runner).map((call) => call.args), [requestedReviewers(101)])
    assert.equal(h.runner.calls.filter((call) => isReadyCall(call.args)).length, 0, 'no gh pr ready at all')
  } finally {
    await h.cleanup()
  }
})

test('a review request whose draft state differs from the PR\'s is refused as stale in either direction, with nothing written and the row read again', async () => {
  const h = await setup()
  try {
    await filled(h)
    // the confirmation showed a draft, and the cache now has it ready
    const ready = await act(h, 101, { ...requestReview, draft: true })
    assert.equal(ready.status, 409)
    assert.match(String(ready.body.error), /#101 changed since you saw it \(it is no longer a draft\); it was not marked ready and no review was requested/)
    // the confirmation showed a PR out of draft, and the cache now has a draft
    const draft = await act(h, 103, { ...requestReview, draft: false })
    assert.equal(draft.status, 409)
    assert.match(String(draft.body.error), /#103 changed since you saw it \(it is a draft now\); it was not marked ready and no review was requested/)
    assert.equal(writesOf(h.runner).length, 0)
    await until(() => singleCallsOf(h.runner).length === 2)
  } finally {
    await h.cleanup()
  }
})

test('when the review request fails after mark ready, the PR stays ready, the refusal says both, and the row is read again', async () => {
  const h = await setup({ runner: ghWorld({ writeErrorOf: (args) => args.some((arg) => arg.endsWith('/requested_reviewers')) ? 'HTTP 422: Reviews may only be requested from collaborators' : undefined }) })
  try {
    await filled(h)
    const refused = await act(h, 103, { ...requestReview, draft: true })
    assert.equal(refused.status, 502)
    assert.match(String(refused.body.error), /^#103 was marked ready for review, but the review from sam-tran was not requested: .*collaborators/)
    // nothing is undone: no convert back to draft
    assert.deepEqual(writesOf(h.runner).map((call) => call.args), [markedReady(103), requestedReviewers(103)])
    assert.equal(h.runner.calls.filter((call) => call.args.includes('--undo')).length, 0)
    await until(() => singleCallsOf(h.runner).length === 1)
    // the slot is free again
    assert.equal((await act(h, 103, { action: 'markReady' })).status, 200)
  } finally {
    await h.cleanup()
  }
})

test('when mark ready fails, no review is requested, the refusal says so, and the row is read again', async () => {
  const h = await setup({ runner: ghWorld({ writeErrorOf: (args) => isReadyCall(args) ? 'GraphQL: Resource not accessible by integration' : undefined }) })
  try {
    await filled(h)
    const refused = await act(h, 103, { ...requestReview, draft: true })
    assert.equal(refused.status, 502)
    assert.match(String(refused.body.error), /^#103 could not be marked ready, so no review was requested: .*not accessible/)
    assert.deepEqual(writesOf(h.runner).map((call) => call.args), [markedReady(103)])
    await until(() => singleCallsOf(h.runner).length === 1)
  } finally {
    await h.cleanup()
  }
})

test('the two writes of a draft\'s review request share the one in-flight slot, so no other action on the PR starts between them', async () => {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const h = await setup({ runner: ghWorld({ onCall: async (args) => { if (args.some((arg) => arg.endsWith('/requested_reviewers'))) await held } }) })
  try {
    await filled(h)
    const first = act(h, 103, { ...requestReview, draft: true })
    // mark ready has run and the request is held
    await until(() => h.runner.calls.some((call) => call.args.some((arg) => arg.endsWith('/requested_reviewers'))))
    // the cache still holds the draft, so Mark ready passes every check but the slot
    const second = await act(h, 103, { action: 'markReady' })
    assert.equal(second.status, 409)
    assert.match(String(second.body.error), /already in progress/)
    release()
    assert.equal((await first).status, 200)
    assert.deepEqual(writesOf(h.runner).map((call) => call.args), [markedReady(103), requestedReviewers(103)])
  } finally {
    release()
    await h.cleanup()
  }
})

test('after an action the PR is refreshed on its own and the updated row arrives as a patch', async () => {
  const h = await setup({
    runner: ghWorld({
      single: async (number) => {
        // GitHub now says the draft is ready for review
        return singlePr(number, { patch: { isDraft: false } })
      },
    }),
  })
  try {
    await filled(h)
    const stream = await collectPatches(h.base)
    const cyclesBefore = (await (await fetch(`${h.base}/api/view`)).json() as View).sync.cycle?.id
    const done = await act(h, 103, { action: 'markReady' })
    assert.equal(done.status, 200)
    await until(() => stream.patches.some((patch) => patch.rows.some((row) => row.number === 103 && row.refresh === null && row.merge.state !== 'draft')))
    // two patches, as for any one-PR refresh: the row refreshing, then the row as GitHub now has it
    const mine = stream.patches.filter((patch) => patch.rows.some((row) => row.number === 103))
    assert.equal(mine[0]?.rows.find((row) => row.number === 103)?.refresh?.state, 'running')
    const row = (await rowOf(h, 103))!
    assert.notEqual(row.merge.state, 'draft')
    assert.equal(row.refresh, null)
    // no cycle ran
    assert.equal((await (await fetch(`${h.base}/api/view`)).json() as View).sync.cycle?.id, cyclesBefore)
    assert.ok(stream.patches.every((patch) => patch.sync === undefined))
    stream.close()
  } finally {
    await h.cleanup()
  }
})

test('a write that fails is not retried, even with a 401, and the write used the viewer\'s token', async () => {
  const h = await setup({ runner: ghWorld({ writeError: 'HTTP 401: Bad credentials' }) })
  try {
    await filled(h)
    const refused = await act(h, 103, { action: 'markReady' })
    assert.equal(refused.status, 502)
    assert.equal(refused.body.errorKind, 'auth')
    assert.equal(writesOf(h.runner).length, 1)
    assert.equal(writesOf(h.runner)[0]?.options?.env?.GH_TOKEN, 'gho_fixture_token')
    await until(() => singleCallsOf(h.runner).length === 1)
    await h.server.poller.idle()
    assert.equal(writesOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('a refresh already in flight when an action finishes cannot be the post-action answer: one more refresh runs after it, and its row is the one that arrives last', async () => {
  let written = false
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let asked = 0
  const h = await setup({
    runner: ghWorld({
      onWrite: () => {
        written = true
      },
      single: async (number) => {
        asked += 1
        // what GitHub says at the moment this read starts; the first one is then held open
        const stale = !written
        if (asked === 1) await held
        return singlePr(number, { patch: { isDraft: stale } })
      },
    }),
  })
  try {
    await filled(h)
    const stream = await collectPatches(h.base)
    // an earlier refresh of #103 (a page asking) reads the draft, and is still waiting on GitHub
    const earlier = fetch(`${h.base}/api/prs/103/refresh`, { method: 'POST' })
    await until(() => singleCallsOf(h.runner).length === 1)
    const done = await act(h, 103, { action: 'markReady' })
    assert.equal(done.status, 200)
    // the held answer arrives only now, after the write, and it still says draft
    release()
    await earlier
    await until(() => singleCallsOf(h.runner).length === 2)
    await h.server.poller.idle()
    await until(() => stream.patches.some((patch) => patch.rows.some((row) => row.number === 103 && row.refresh === null && row.merge.state !== 'draft')))
    const last = [...stream.patches].reverse().find((patch) => patch.rows.some((row) => row.number === 103))
    assert.notEqual(last?.rows.find((row) => row.number === 103)?.merge.state, 'draft')
    assert.notEqual((await rowOf(h, 103))?.merge.state, 'draft')
    assert.equal(singleCallsOf(h.runner).length, 2)
    stream.close()
  } finally {
    release()
    await h.cleanup()
  }
})

test('several post-write refreshes asked while one is in flight coalesce into one more', async () => {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let asked = 0
  const h = await setup({
    runner: ghWorld({
      single: async (number) => {
        asked += 1
        if (asked === 1) await held
        return singlePr(number)
      },
    }),
  })
  try {
    await filled(h)
    const first = h.server.poller.refreshPr(103)
    await until(() => singleCallsOf(h.runner).length === 1)
    const after = [h.server.poller.refreshPrAfterWrite(scenario.repo, 103), h.server.poller.refreshPrAfterWrite(scenario.repo, 103), h.server.poller.refreshPrAfterWrite(scenario.repo, 103)]
    release()
    await first
    await Promise.all(after)
    assert.equal(singleCallsOf(h.runner).length, 2)
    // with nothing in flight it is simply one refresh
    await h.server.poller.refreshPrAfterWrite(scenario.repo, 103)
    assert.equal(singleCallsOf(h.runner).length, 3)
  } finally {
    release()
    await h.cleanup()
  }
})

test('a write GitHub refuses is a 502 with the reason, and the row is read again since the cache may be what is wrong', async () => {
  const h = await setup({ runner: ghWorld({ writeError: 'GraphQL: Pull request is not a draft (markPullRequestReadyForReview)' }) })
  try {
    await filled(h)
    const refused = await act(h, 103, { action: 'markReady' })
    assert.equal(refused.status, 502)
    assert.match(String(refused.body.error), /not a draft/)
    assert.equal(refused.body.errorKind, 'command')
    assert.equal(writesOf(h.runner).length, 1)
    await until(() => singleCallsOf(h.runner).length === 1)
  } finally {
    await h.cleanup()
  }
})

test('an action is refused while gh is signed in as another account than the viewer, before any write', async () => {
  const h = await setup({ runner: ghWorld({ account: 'someone-else' }) })
  try {
    await filled(h)
    const refused = await act(h, 103, { action: 'markReady' })
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /someone-else/)
    assert.match(String(refused.body.error), new RegExp(scenario.viewer))
    assert.equal(writesOf(h.runner).length, 0)
  } finally {
    await h.cleanup()
  }
})

test('a second click while an action on the same PR is in flight writes once', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const h = await setup({ runner: ghWorld({ gate }) })
  try {
    await filled(h)
    const first = act(h, 103, { action: 'markReady' })
    await until(() => writesOf(h.runner).length === 1)
    const second = await act(h, 103, { action: 'markReady' })
    assert.equal(second.status, 409)
    release()
    assert.equal((await first).status, 200)
    assert.equal(writesOf(h.runner).length, 1)
  } finally {
    release()
    await h.cleanup()
  }
})

test('the pure parts: parseAction names what it refuses, and ghArgs is exactly what gh is asked', () => {
  assert.deepEqual(parseAction({ action: 'markReady', repo: 'o/r' }), { action: 'markReady', repo: 'o/r' })
  assert.deepEqual(parseAction({ action: 'requestReview', repo: 'o/r', reviewer: 'sam-tran', draft: false }), { action: 'requestReview', repo: 'o/r', reviewer: 'sam-tran', draft: false })
  assert.deepEqual(parseAction({ action: 'requestReview', repo: 'o/r', reviewer: 'sam-tran', draft: true }), { action: 'requestReview', repo: 'o/r', reviewer: 'sam-tran', draft: true })
  // whether the confirmation showed a draft is required on a review request, as a boolean, and no other action takes it
  assert.throws(() => parseAction({ action: 'requestReview', repo: 'o/r', reviewer: 'sam-tran' }), /requestReview needs draft/)
  assert.throws(() => parseAction({ action: 'requestReview', repo: 'o/r', reviewer: 'sam-tran', draft: 1 }), /requestReview needs draft/)
  for (const action of ['markReady', 'convertToDraft']) assert.throws(() => parseAction({ action, repo: 'o/r', draft: true }), /takes no draft/)
  assert.throws(() => parseAction({ action: 'merge', repo: 'o/r', headSha: 'a'.repeat(40), base: 'main', draft: false }), /takes no draft/)
  assert.throws(() => parseAction(null), /send \{/)
  const sha = 'a'.repeat(40)
  assert.deepEqual(parseAction({ action: 'merge', repo: 'o/r', headSha: sha, base: 'main' }), { action: 'merge', repo: 'o/r', headSha: sha, base: 'main' })
  assert.deepEqual(parseAction({ action: 'merge', repo: 'o/r', headSha: sha.toUpperCase(), base: 'main' }), { action: 'merge', repo: 'o/r', headSha: sha, base: 'main' })
  // the repository the confirmation displayed is required on all four, as a non-empty string
  for (const body of [{ action: 'merge', headSha: sha, base: 'main' }, { action: 'markReady' }, { action: 'convertToDraft' }, { action: 'requestReview', reviewer: 'sam-tran', draft: false }]) {
    assert.throws(() => parseAction(body), /needs repo/, JSON.stringify(body))
    assert.throws(() => parseAction({ ...body, repo: '' }), /needs repo/)
    assert.throws(() => parseAction({ ...body, repo: ['o/r'] }), /needs repo/)
  }
  assert.throws(() => parseAction({ action: 'merge', repo: 'o/r', headSha: sha, base: 'main', method: 'rebase' }), /unknown field method/)
  assert.throws(() => parseAction({ action: 'merge', repo: 'o/r', headSha: sha, base: 'main', reviewer: 'sam-tran' }), /takes no reviewer/)
  // the confirmation's head and base are required, and the head must be a full SHA
  assert.throws(() => parseAction({ action: 'merge', repo: 'o/r' }), /merge needs headSha/)
  assert.throws(() => parseAction({ action: 'merge', repo: 'o/r', base: 'main' }), /merge needs headSha/)
  assert.throws(() => parseAction({ action: 'merge', repo: 'o/r', headSha: sha }), /merge needs .*base/)
  assert.throws(() => parseAction({ action: 'merge', repo: 'o/r', headSha: sha, base: '' }), /merge needs .*base/)
  assert.throws(() => parseAction({ action: 'merge', repo: 'o/r', headSha: 'a'.repeat(7), base: 'main' }), /full 40-character/)
  assert.throws(() => parseAction({ action: 'merge', repo: 'o/r', headSha: 'z'.repeat(40), base: 'main' }), /full 40-character/)
  for (const action of ['markReady', 'convertToDraft']) {
    assert.throws(() => parseAction({ action, repo: 'o/r', headSha: sha }), /takes no headSha/)
    assert.throws(() => parseAction({ action, repo: 'o/r', base: 'main' }), /takes no base/)
  }
  assert.throws(() => parseAction({ action: 'requestReview', repo: 'o/r', reviewer: 'sam-tran', draft: false, headSha: sha }), /takes no headSha/)
  assert.deepEqual(ghArgs('o/r', 7, { action: 'merge', repo: 'o/r', headSha: 'a'.repeat(40), base: 'main' }, 'a'.repeat(40)), ['api', '--method', 'PUT', 'repos/o/r/pulls/7/merge', '-f', 'merge_method=squash', '-f', `sha=${'a'.repeat(40)}`])
  assert.deepEqual(ghArgs('o/r', 7, { action: 'markReady', repo: 'o/r' }), ['pr', 'ready', '7', '--repo', 'o/r'])
  assert.deepEqual(ghArgs('o/r', 7, { action: 'convertToDraft', repo: 'o/r' }), ['pr', 'ready', '7', '--undo', '--repo', 'o/r'])
  // a review request's own command line is the same whether or not it marks a draft ready first; that is a separate gh pr ready
  for (const draft of [true, false]) assert.deepEqual(ghArgs('o/r', 7, { action: 'requestReview', repo: 'o/r', reviewer: 'sam-tran', draft }), ['api', '--method', 'POST', 'repos/o/r/pulls/7/requested_reviewers', '-f', 'reviewers[]=sam-tran'])
})

test('the merge names the cached full head SHA, and the live PR is read once, with the verified token, before the write', async () => {
  const h = await setup()
  try {
    await filled(h)
    assert.equal((await act(h, 102, await mergeBody(102))).status, 200)
    const write = writesOf(h.runner)[0]!
    const { sha } = await listed(102)
    assert.equal(sha.length, 40)
    assert.ok(write.args.includes(`sha=${sha}`))
    assert.deepEqual(write.args.filter((arg) => arg.includes('=')), ['merge_method=squash', `sha=${sha}`])
    const reads = liveReadsOf(h.runner)
    assert.equal(reads.length, 1)
    assert.equal(reads[0]!.options?.env?.GH_TOKEN, 'gho_fixture_token')
    assert.ok(h.runner.calls.indexOf(reads[0]!) < h.runner.calls.indexOf(write))
  } finally {
    await h.cleanup()
  }
})

test('a merge is refused with no write when the live head differs from the cached one, and the row is read again', async () => {
  const h = await setup({ runner: ghWorld({ live: () => ({ head: { sha: 'b'.repeat(40) } }) }) })
  try {
    await filled(h)
    const refused = await act(h, 102, await mergeBody(102))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /new commits/)
    assert.match(String(refused.body.error), /nothing was merged/)
    assert.equal(writesOf(h.runner).length, 0)
    await until(() => singleCallsOf(h.runner).length === 1)
  } finally {
    await h.cleanup()
  }
})

test('a merge is refused with no write when the base was retargeted, or the PR is no longer open and mergeable', async () => {
  for (const [live, error] of [
    [{ base: { ref: 'release/2' } }, /now targets release\/2/],
    [{ state: 'closed' }, /no longer open/],
    [{ merged: true, state: 'closed' }, /no longer open/],
    [{ draft: true }, /draft/],
    [{ mergeable: null }, /not mergeable/],
    [{ mergeable_state: 'dirty', mergeable: false }, /not mergeable/],
    // GitHub says mergeable, but the state is not one Merge is offered for: the live read holds to the rule, too
    [{ mergeable_state: 'unstable' }, /not mergeable/],
    [{ mergeable_state: 'behind' }, /not mergeable/],
    [{ mergeable_state: 'blocked' }, /not mergeable/],
  ] as const) {
    const h = await setup({ runner: ghWorld({ live: () => live }) })
    try {
      await filled(h)
      const refused = await act(h, 102, await mergeBody(102))
      assert.equal(refused.status, 422, JSON.stringify(live))
      assert.match(String(refused.body.error), error)
      assert.equal(writesOf(h.runner).length, 0, JSON.stringify(live))
    } finally {
      await h.cleanup()
    }
  }
})

test('GitHub answering 409 to the merge is a refusal that claims nothing was merged, and the row is read again', async () => {
  const h = await setup({ runner: ghWorld({ writeError: 'gh: Head branch was modified. Review and try the merge again. (HTTP 409)' }) })
  try {
    await filled(h)
    const refused = await act(h, 102, await mergeBody(102))
    assert.equal(refused.status, 502)
    assert.match(String(refused.body.error), /changed since you saw it/)
    assert.match(String(refused.body.error), /nothing was merged/)
    assert.equal(writesOf(h.runner).length, 1)
    await until(() => singleCallsOf(h.runner).length === 1)
  } finally {
    await h.cleanup()
  }
})

test('a refresh after an action targets the repository the write used, even when Settings changes it mid-flight, and never patches the other repository\'s table', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const other = 'other-org/other-repo'
  const h = await setup({ runner: ghWorld({ gate }) })
  try {
    await filled(h)
    const stream = await collectPatches(h.base)
    const pending = act(h, 103, { action: 'markReady' })
    await until(() => writesOf(h.runner).length === 1)
    const stored = await (await fetch(`${h.base}/api/config`)).json() as Config
    const changed = await fetch(`${h.base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: h.server.url, 'x-pit-view-token': h.server.token },
      body: JSON.stringify({ ...stored, repo: other }),
    })
    assert.equal(changed.status, 200)
    const before = singleCallsOf(h.runner).length
    release()
    assert.equal((await pending).status, 200)
    await until(() => singleCallsOf(h.runner).length > before)
    const asked = singleCallsOf(h.runner).slice(before)
    assert.ok(asked.every((call) => field(call.args, 'owner') === scenario.repo.split('/')[0] && field(call.args, 'name') === scenario.repo.split('/')[1]))
    await h.server.poller.idle()
    assert.ok(stream.patches.every((patch) => !patch.rows.some((row) => row.number === 103 && row.refresh === null && row.merge.state !== 'draft')))
    stream.close()
  } finally {
    release()
    await h.cleanup()
  }
})

// the confirmation named a head and a base; the cache can move before the page learns of it, so the request carries them and the server refuses, writing nothing, when its row differs
const staleRefusal = async (h: Harness, body: unknown, error: RegExp): Promise<void> => {
  const refused = await act(h, 102, body)
  assert.equal(refused.status, 409)
  assert.match(String(refused.body.error), error)
  assert.equal(refused.body.done, undefined)
  assert.equal(writesOf(h.runner).length, 0, 'nothing was written')
  assert.equal(liveReadsOf(h.runner).length, 0, 'refused before the live read')
  assert.equal(h.runner.calls.some((call) => call.args[0] === 'api' && call.args[1] === 'user'), false, 'refused before the account lookup')
}

test('a merge request carrying a head SHA other than the cached row\'s is refused with 409 and no write, and the row is read again', async () => {
  const h = await setup()
  try {
    await filled(h)
    const body = await mergeBody(102)
    // the viewer saw an older head; the cache has moved on
    await staleRefusal(h, { ...body, headSha: 'b'.repeat(40) }, /new commits|changed since you saw it/)
    await until(() => singleCallsOf(h.runner).length === 1)
  } finally {
    await h.cleanup()
  }
})

test('a merge request carrying a base other than the cached row\'s is refused with 409 and no write', async () => {
  const h = await setup()
  try {
    await filled(h)
    const body = await mergeBody(102)
    await staleRefusal(h, { ...body, base: 'release/2.4' }, /targets|changed since you saw it/)
  } finally {
    await h.cleanup()
  }
})

test('a cache that moved after the confirmation was shown makes it stale: the newer head is never merged', async () => {
  // a base that moved to a non-primary branch is refused earlier (422, not the primary branch); the head is what can move unseen
  for (const patch of [{ headRefOid: 'c'.repeat(40) }]) {
    const h = await setup({ runner: ghWorld({ single: async (number) => singlePr(number, { patch }) }) })
    try {
      await filled(h)
      // what the viewer's page showed when the confirmation opened
      const shown = await mergeBody(102)
      // the poller then caches the PR's new state, and the page has not been patched with it yet
      const refresh = await fetch(`${h.base}/api/prs/102/refresh`, { method: 'POST', headers: { Origin: h.base, 'X-Pit-View-Token': h.server.token } })
      assert.equal(refresh.status, 200)
      await until(() => singleCallsOf(h.runner).length === 1)
      for (let tries = 0; tries < 400; tries += 1) {
        const row = await rowOf(h, 102)
        if (row !== undefined && (row.baseRef !== shown.base || row.headSha !== shown.headSha)) break
        await delay(5)
      }
      const moved = await rowOf(h, 102)
      assert.ok(moved !== undefined && (moved.baseRef !== shown.base || moved.headSha !== shown.headSha), 'the cache moved')
      const before = h.runner.calls.length
      const refused = await act(h, 102, shown)
      assert.equal(refused.status, 409, JSON.stringify(patch))
      assert.equal(writesOf(h.runner).length, 0)
      assert.equal(liveReadsOf(h.runner).length, 0)
      assert.equal(h.runner.calls.slice(before).filter((call) => call.args[0] === 'api' && call.args[1] === 'user').length, 0)
    } finally {
      await h.cleanup()
    }
  }
})

test('a merge request carrying the cached head and base succeeds, and the write uses the confirmed SHA as its precondition', async () => {
  const h = await setup()
  try {
    await filled(h)
    const body = await mergeBody(102)
    const done = await act(h, 102, { ...body, headSha: body.headSha.toUpperCase() })
    assert.equal(done.status, 200)
    const write = writesOf(h.runner)[0]!
    assert.ok(write.args.includes(`sha=${body.headSha}`))
    assert.equal(writesOf(h.runner).length, 1)
    assert.equal(liveReadsOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('the other actions carry nothing to bind: a head SHA or base on them is refused, and their state is the action\'s own precondition', async () => {
  const h = await setup()
  try {
    await filled(h)
    const sha = (await listed(103)).sha
    await refusedWithoutGh(h, 103, { action: 'markReady', headSha: sha }, 400, /takes no headSha/)
    await refusedWithoutGh(h, 101, { action: 'convertToDraft', base: 'main' }, 400, /takes no base/)
    await refusedWithoutGh(h, 101, { action: 'requestReview', reviewer: 'sam-tran', draft: false, headSha: sha }, 400, /takes no headSha/)
    // the state each confirmation shows is checked against the cache already: a draft shown as ready-to-convert, or a ready PR shown as a draft, is refused
    await refusedWithoutGh(h, 102, { action: 'markReady' }, 422, /not a draft/)
    await refusedWithoutGh(h, 103, { action: 'convertToDraft' }, 422, /already a draft/)
  } finally {
    await h.cleanup()
  }
})

// the confirmation displayed a repository; Settings can change it before the page's feed patch arrives, and #<n> in the new repository is another PR, so every action names the repository and the server refuses one that is not in effect
const other = 'other-org/other-repo'

const stranger = async (h: Harness, repo: string): Promise<void> => {
  const stored = await (await fetch(`${h.base}/api/config`)).json() as Config
  const changed = await fetch(`${h.base}/api/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: h.server.url, 'x-pit-view-token': h.server.token },
    body: JSON.stringify({ ...stored, repo }),
  })
  assert.equal(changed.status, 200)
}

const actionBodies = async (): Promise<[number, Record<string, unknown>][]> => [
  [102, { ...await mergeBody(102) }],
  [103, { action: 'markReady' }],
  [101, { action: 'convertToDraft' }],
  [101, { action: 'requestReview', reviewer: 'sam-tran', draft: false }],
]

test('every action carrying a repository other than the one in effect is refused with 409, no gh call at all, and leaves nothing in flight', async () => {
  const h = await setup()
  try {
    await filled(h)
    for (const [number, body] of await actionBodies()) {
      const before = h.runner.calls.length
      const refused = await act(h, number, { ...body, repo: other })
      assert.equal(refused.status, 409, String(body.action))
      assert.match(String(refused.body.error), new RegExp(`the repository is now ${scenario.repo}, not ${other}.*nothing was done`))
      assert.equal(refused.body.done, undefined)
      assert.equal(h.runner.calls.length, before, 'refused before any account lookup, live read, refresh, or write')
      // nothing is left in flight: the same action for the right repository goes through at once
      const done = await act(h, number, body)
      assert.equal(done.status, 200, `${String(body.action)}: ${JSON.stringify(done.body)}`)
    }
    assert.equal(writesOf(h.runner).length, 4, 'only the four matching requests wrote')
  } finally {
    await h.cleanup()
  }
})

test('a repository switched in Settings after the confirmation opened refuses its action, and switching back lets the same request through', async () => {
  const h = await setup()
  try {
    await filled(h)
    for (const [number, body] of await actionBodies()) {
      await stranger(h, other)
      const before = writesOf(h.runner).length
      const refused = await act(h, number, body)
      assert.equal(refused.status, 409, String(body.action))
      assert.match(String(refused.body.error), new RegExp(`the repository is now ${other}, not ${scenario.repo}`))
      assert.equal(writesOf(h.runner).length, before, 'nothing was written')
      await stranger(h, scenario.repo)
      assert.equal((await act(h, number, body)).status, 200, String(body.action))
    }
  } finally {
    await h.cleanup()
  }
})

test('an action without a repository is 400, with no gh call, and the matching repository is compared exactly', async () => {
  const h = await setup()
  try {
    await filled(h)
    const before = h.runner.calls.length
    for (const [number, body] of await actionBodies()) {
      const missing = await fetch(`${h.base}/api/prs/${number}/actions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: h.base, 'X-Pit-View-Token': h.server.token },
        body: JSON.stringify(body),
      })
      assert.equal(missing.status, 400, String(body.action))
      assert.match(String((await missing.json() as Record<string, unknown>).error), /needs repo/)
      assert.equal((await act(h, number, { ...body, repo: 7 })).status, 400)
      assert.equal((await act(h, number, { ...body, repo: '' })).status, 400)
    }
    assert.equal(h.runner.calls.length, before)
  } finally {
    await h.cleanup()
  }
})

test('orList joins one, two, and three or more items as plain English', () => {
  assert.equal(orList(['a']), 'a')
  assert.equal(orList(['a', 'b']), 'a or b')
  assert.equal(orList(['a', 'b', 'c']), 'a, b, or c')
  assert.equal(orList(['a', 'b', 'c', 'd']), 'a, b, c, or d')
})

test('an unknown action names the allowed actions with a final "or"', () => {
  assert.throws(() => parseAction({ action: 'comment', repo: 'o/r' }), /action must be one of merge, markReady, convertToDraft, requestReview, update, resolveConflicts, close, or resolveP3;/)
})

// Update (section 9 of DESIGN.md, Direct actions): an agent session through the launcher, never a gh write of its own. The runner is the fake launch, so no git command runs and no branch is rebased or pushed

const updateBody = async (number: number): Promise<{ action: 'update', viewer: string, headSha: string, base: string }> => {
  const { sha, base } = await listed(number)
  return { action: 'update', viewer: scenario.viewer, headSha: sha, base }
}

const withClone: Partial<Config> = { cloneDir: '~/dev/orbit' }

const userCalls = (runner: FakeRunner): number => runner.calls.filter((call) => call.args[0] === 'api' && call.args[1] === 'user').length

test('an update starts update-pr on the configured runner in an agent session, bound to the head it showed, and its settled run reads the PR again as a patch', async () => {
  // the configured runner is Codex, and no session knows the PR, so a new Codex session it is
  const h = await setup({ config: { ...withClone, agent: { runner: 'codex', claudeModel: 'sonnet' } } })
  const stream = await collectPatches(h.base)
  try {
    await filled(h)
    const body = await updateBody(101)
    const started = await act(h, 101, body)
    assert.equal(started.status, 200, JSON.stringify(started.body))
    const run = started.body.run as { id: number, command: string, args: string[], runner: string, label: string, status: string }
    assert.deepEqual([started.body.number, started.body.action, started.body.started], [101, 'update', true])
    assert.deepEqual([run.command, run.args, run.runner, run.label, run.status], ['update-pr', ['101', `--head=${body.headSha}`], 'codex', 'Update branch', 'running'])
    const child = h.launch.children[0]!
    assert.equal(child.request.command, 'codex')
    assert.match(child.request.args.at(-1)!, new RegExp(`\\$update-pr 101 --head=${body.headSha} --emit-json=\\S+\n\nNote: `))
    // an Update session keeps the repository's git hooks, so its push runs a pre-push check
    assert.equal(child.request.env.GIT_CONFIG_COUNT, '2')
    assert.equal(child.request.env.GIT_CONFIG_KEY_2, undefined)
    // the account is checked once, by the launcher; Pit View itself writes nothing to GitHub
    assert.equal(userCalls(h.runner), 1)
    assert.equal(writesOf(h.runner).length, 0)
    // never two at once: the action is still settling, and then the PR's run is in flight
    const again = await act(h, 101, body)
    assert.equal(again.status, 409)
    assert.equal(h.launch.children.length, 1)
    assert.equal((await rowOf(h, 101))?.agent?.state, 'running')

    const reads = singleCallsOf(h.runner).length
    await child.result(updateResult({ head: { sha: body.headSha } }))
    child.exit(0)
    await until(() => singleCallsOf(h.runner).length === reads + 1)
    await until(() => stream.patches.some((patch) => patch.rows.some((row) => row.number === 101 && row.refresh?.state === 'running')))
    await until(() => stream.patches.some((patch) => patch.rows.some((row) => row.number === 101 && row.refresh === null && row.agent?.status === 'done')))
    await h.server.poller.idle()
    const row = await rowOf(h, 101)
    assert.deepEqual([row?.agent?.state, row?.agent?.text, row?.agent?.result?.kind], ['done', 'Rebased onto main', 'update'])
    // exactly one read after the session; a merge is still a gh write of its own, which nothing here made
    assert.equal(singleCallsOf(h.runner).length, reads + 1)
    assert.equal(writesOf(h.runner).length, 0)
  } finally {
    stream.close()
    await h.cleanup()
  }
})

test('an update needs the full binding the confirmation showed, and a request that differs from what is in effect now starts nothing', async () => {
  const h = await setup({ config: withClone })
  try {
    await filled(h)
    const body = await updateBody(101)
    const { viewer: _viewer, ...noViewer } = body
    const { headSha: _headSha, ...noHead } = body
    const { base: _base, ...noBase } = body
    for (const bad of [noViewer, noHead, noBase, { ...body, headSha: body.headSha.slice(0, 7) }, { ...body, viewer: '' }, { ...body, reviewer: 'sam-tran' }, { ...body, runner: 'hermes' }, { ...body, runner: 'agy' }]) {
      assert.equal((await act(h, 101, bad)).status, 400, JSON.stringify(bad))
    }
    // the other actions take no viewer
    assert.equal((await act(h, 103, { action: 'markReady', viewer: scenario.viewer })).status, 400)
    // Origin and token, as for every action
    assert.equal((await act(h, 101, body, { Origin: '' })).status, 403)
    assert.equal((await act(h, 101, body, { 'X-Pit-View-Token': 'not-the-token' })).status, 403)

    // the repository or the viewer changed while the confirmation was open: nothing is looked up or started
    const otherRepo = await act(h, 101, { ...body, repo: 'octo-example/other' })
    assert.equal(otherRepo.status, 409)
    assert.match(String(otherRepo.body.error), /the repository is now octo-example\/orbit, not octo-example\/other/)
    const otherViewer = await act(h, 101, { ...body, viewer: 'someone-else' })
    assert.equal(otherViewer.status, 409)
    assert.match(String(otherViewer.body.error), /the viewer is now vera-quill, not someone-else; .*nothing was started/)
    // the viewer is compared as the identity check compares it
    assert.equal(userCalls(h.runner), 0)

    // the head or base moved in the cache since the confirmation was shown: refused, and the row is read again
    const reads = singleCallsOf(h.runner).length
    const moved = await act(h, 101, { ...body, headSha: 'a'.repeat(40) })
    assert.equal(moved.status, 409)
    assert.match(String(moved.body.error), /#101 changed since you saw it \(it has new commits\); nothing was started/)
    const retargeted = await act(h, 101, { ...body, base: 'master' })
    assert.equal(retargeted.status, 409)
    assert.match(String(retargeted.body.error), /it now targets main, not master/)
    await until(() => singleCallsOf(h.runner).length >= reads + 1)

    // someone else's PR, and one that is not open
    const others = await act(h, 113, await updateBody(113))
    assert.equal(others.status, 422)
    assert.match(String(others.body.error), /not your PR/)
    assert.equal((await act(h, 999, { ...body })).status, 422)
    assert.equal(h.launch.children.length, 0)
    assert.equal(userCalls(h.runner), 0)
  } finally {
    await h.cleanup()
  }
})

test('an update is refused on a PR that does not target the primary branch, without cloneDir, and when gh is signed in as someone else', async () => {
  const retargeted = await setup({ config: withClone, runner: ghWorld({ bases: { 104: 'release/2026-10' } }) })
  try {
    await filled(retargeted)
    const refused = await act(retargeted, 104, { ...(await updateBody(104)), base: 'release/2026-10' })
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /#104 targets release\/2026-10, not the primary branch \(main\); Pit View updates only PRs that target the primary branch/)
    assert.equal(retargeted.launch.children.length, 0)
    // a confirmation that showed the primary base while the cache has since moved to another branch is stale, not merely refused
    const stale = await act(retargeted, 104, { ...(await updateBody(104)), base: 'main' })
    assert.equal(stale.status, 409)
    assert.match(String(stale.body.error), /it now targets release\/2026-10, not main/)
    assert.equal(retargeted.launch.children.length, 0)
  } finally {
    await retargeted.cleanup()
  }
  const noClone = await setup()
  try {
    await filled(noClone)
    const refused = await act(noClone, 101, await updateBody(101))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /set cloneDir/)
    assert.equal(noClone.launch.children.length, 0)
  } finally {
    await noClone.cleanup()
  }
  const otherAccount = await setup({ config: withClone, runner: ghWorld({ account: 'someone-else' }) })
  try {
    await filled(otherAccount)
    const refused = await act(otherAccount, 101, await updateBody(101))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /gh is signed in as someone-else, but the viewer is vera-quill/)
    assert.equal(otherAccount.launch.children.length, 0)
    assert.equal(writesOf(otherAccount.runner).length, 0)
  } finally {
    await otherAccount.cleanup()
  }
})

// Resolve conflicts (section 9 of DESIGN.md, Direct actions): the Update session itself, started only on a PR the cache holds as conflicting. The runner is the fake launch, so no git command runs and no branch is rebased or pushed

const resolveBody = async (number: number): Promise<{ action: 'resolveConflicts', viewer: string, headSha: string, base: string }> => ({ ...(await updateBody(number)), action: 'resolveConflicts' })

test('Resolve conflicts starts the Update session, update-pr on the provider the owner picked, bound to the head it showed, labeled Resolve conflicts, and its settled run reads the PR again as a patch', async () => {
  const h = await setup({ config: { ...withClone, agent: { runner: 'codex', claudeModel: 'sonnet' } }, runner: ghWorld({ mergeable: { 101: 'CONFLICTING' } }) })
  const stream = await collectPatches(h.base)
  try {
    await filled(h)
    assert.ok((await rowOf(h, 101))?.issues.some((issue) => issue.kind === 'conflicts'))
    const body = { ...await resolveBody(101), runner: 'claude' }
    const started = await act(h, 101, body)
    assert.equal(started.status, 200, JSON.stringify(started.body))
    const run = started.body.run as { id: number, command: string, args: string[], runner: string, label: string, status: string }
    assert.deepEqual([started.body.number, started.body.action, started.body.started], [101, 'resolveConflicts', true])
    // the same command and arguments as Update, so the same lease, push rules, and result
    assert.deepEqual([run.command, run.args, run.runner, run.label, run.status], ['update-pr', ['101', `--head=${body.headSha}`], 'claude', 'Resolve conflicts', 'running'])
    const child = h.launch.children[0]!
    assert.equal(child.request.command, 'claude')
    assert.match(JSON.parse(child.writes[0]!).message.content as string, new RegExp(`^/update-pr 101 --head=${body.headSha} --emit-json=\\S+$`))
    // it is the Update session, so it keeps the repository's git hooks too
    assert.equal(child.request.env.GIT_CONFIG_COUNT, '2')
    assert.equal(child.request.env.GIT_CONFIG_KEY_2, undefined)
    assert.equal(userCalls(h.runner), 1)
    assert.equal(writesOf(h.runner).length, 0)
    // one run per PR, across Update and Resolve conflicts
    assert.equal((await act(h, 101, await updateBody(101))).status, 409)
    assert.equal((await act(h, 101, body)).status, 409)
    assert.equal(h.launch.children.length, 1)
    assert.deepEqual([(await rowOf(h, 101))?.agent?.state, (await rowOf(h, 101))?.agent?.label], ['running', 'Resolve conflicts'])

    const reads = singleCallsOf(h.runner).length
    await child.result(updateResult({ head: { sha: body.headSha }, conflicts: [{ path: 'src/retry.ts', resolution: 'kept both the new backoff and the renamed option' }] }))
    child.exit(0)
    await until(() => singleCallsOf(h.runner).length === reads + 1)
    await until(() => stream.patches.some((patch) => patch.rows.some((row) => row.number === 101 && row.refresh === null && row.agent?.status === 'done')))
    await h.server.poller.idle()
    const row = await rowOf(h, 101)
    assert.deepEqual([row?.agent?.state, row?.agent?.text, row?.agent?.result?.kind], ['done', 'Rebased onto main', 'update'])
    assert.equal(writesOf(h.runner).length, 0)
  } finally {
    stream.close()
    await h.cleanup()
  }
})

test('Resolve conflicts starts on an approved PR GitHub reports as DIRTY while mergeable still reads MERGEABLE, the case where the Conflicts chip comes from the merge status', async () => {
  const h = await setup({ config: withClone, runner: ghWorld({ mergeable: { 120: 'MERGEABLE' }, mergeStates: { 120: 'DIRTY' } }) })
  try {
    await filled(h)
    assert.deepEqual((await rowOf(h, 120))?.issues.map((issue) => issue.kind), ['conflicts'])
    const started = await act(h, 120, await resolveBody(120))
    assert.equal(started.status, 200, JSON.stringify(started.body))
    assert.equal(h.launch.children.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('Resolve conflicts is refused, starting nothing, on a PR the cache does not hold as conflicting, and takes the Update session\'s binding and refusals', async () => {
  const h = await setup({ config: withClone, runner: ghWorld({ mergeable: { 101: 'MERGEABLE', 120: 'UNKNOWN', 104: 'CONFLICTING' }, bases: { 104: 'release/2026-10' } }) })
  try {
    await filled(h)
    // no conflict that GitHub reports, or mergeability not computed yet: refused before the account is looked up
    for (const number of [101, 120]) {
      const refused = await act(h, number, await resolveBody(number))
      assert.equal(refused.status, 422, `#${number}`)
      assert.match(String(refused.body.error), new RegExp(`#${number} has no conflicts that GitHub reports; nothing was started`))
    }
    assert.equal(h.launch.children.length, 0)
    assert.equal(userCalls(h.runner), 0)

    // the binding is the Update session's
    const body = await resolveBody(101)
    const { viewer: _viewer, ...noViewer } = body
    const { headSha: _headSha, ...noHead } = body
    for (const bad of [noViewer, noHead, { ...body, headSha: body.headSha.slice(0, 7) }, { ...body, reviewer: 'sam-tran' }, { ...body, runner: 'hermes' }, { ...body, method: 'merge' }, { ...body, force: true }]) {
      assert.equal((await act(h, 101, bad)).status, 400, JSON.stringify(bad))
    }
    assert.equal((await act(h, 101, body, { Origin: '' })).status, 403)
    assert.equal((await act(h, 101, body, { 'X-Pit-View-Token': 'not-the-token' })).status, 403)
    assert.equal((await act(h, 101, { ...body, repo: 'octo-example/other' })).status, 409)
    const otherViewer = await act(h, 101, { ...body, viewer: 'someone-else' })
    assert.equal(otherViewer.status, 409)
    assert.match(String(otherViewer.body.error), /nothing was started/)
    // a moved head is stale before it is judged not conflicting
    const moved = await act(h, 101, { ...body, headSha: 'a'.repeat(40) })
    assert.equal(moved.status, 409)
    assert.match(String(moved.body.error), /#101 changed since you saw it \(it has new commits\); nothing was started/)
    // a conflicting PR that does not target the primary branch has no Update session
    const release = await act(h, 104, { ...(await resolveBody(104)), base: 'release/2026-10' })
    assert.equal(release.status, 422)
    assert.match(String(release.body.error), /#104 targets release\/2026-10, not the primary branch/)
    // someone else's conflicting PR
    const others = await act(h, 108, await resolveBody(108))
    assert.equal(others.status, 422)
    assert.match(String(others.body.error), /not your PR/)
    assert.equal(h.launch.children.length, 0)
    assert.equal(userCalls(h.runner), 0)
  } finally {
    await h.cleanup()
  }
})

test('parseAction reads resolveConflicts with exactly the Update session\'s fields', () => {
  const headSha = 'B'.repeat(40)
  assert.deepEqual(parseAction({ action: 'resolveConflicts', repo: 'o/r', viewer: 'vera-quill', headSha, base: 'main' }), { action: 'resolveConflicts', repo: 'o/r', viewer: 'vera-quill', headSha: headSha.toLowerCase(), base: 'main' })
  assert.throws(() => parseAction({ action: 'resolveConflicts', repo: 'o/r', headSha, base: 'main' }), /resolveConflicts needs viewer/)
  assert.throws(() => parseAction({ action: 'resolveConflicts', repo: 'o/r', viewer: 'vera-quill', base: 'main' }), /resolveConflicts needs headSha and base/)
  assert.throws(() => parseAction({ action: 'resolveConflicts', repo: 'o/r', viewer: 'vera-quill', headSha, base: 'main', reviewer: 'sam-tran' }), /resolveConflicts takes no reviewer/)
})

// Post it (section 8, Drawer, and section 9, Direct actions): the saved report of a run whose post was refused, posted through a fake gh; nothing here can reach a real PR

const deniedPostEvent = (number: number): Record<string, unknown> => ({
  type: 'result',
  total_cost_usd: 0.5,
  permission_denials: [{ tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: `gh pr review ${number} --approve --body-file /home/tester/agents/output/PR-${number}.md` } }],
})

// a run of #106 that finished its review and could not post, its report on disk
const blockedRun = async (h: Harness, result: Record<string, unknown> = {}, report?: string | null): Promise<{ id: number, sha: string }> => {
  const number = 106
  await filled(h)
  const { sha } = await listed(number)
  const reports = join(h.home, 'agents', 'output')
  await mkdir(reports, { recursive: true })
  if (report !== null) await writeFile(join(reports, `PR-${number}.md`), report ?? `# Review\n\nReviewed commit: \`fix/x\` @ \`${sha.slice(0, 7)}\`\n\nNo actionable findings.\n`)
  const start = await fetch(`${h.base}/api/prs/${number}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: h.base, 'X-Pit-View-Token': h.server.token },
    body: JSON.stringify({ kind: 'default', runner: 'claude', repo: scenario.repo, viewer: scenario.viewer }),
  })
  assert.equal(start.status, 200)
  const id = (await start.json() as { id: number }).id
  const child = h.launch.children.at(-1)!
  await child.stream(deniedPostEvent(number))
  await child.result({
    schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'needsInput', target: { repo: scenario.repo, pr: number }, reviewed: { kind: 'commit', sha },
    verdict: 'clean', recommendation: null, findings: [], ci: 'green', fixAttempts: 0, posted: null, notPostedReason: 'awaitingAnswer', report: `~/agents/output/PR-${number}.md`,
    question: 'The post was blocked. Allow it?', error: null, ...result,
  })
  child.exit(0)
  await untilAsync(async () => (await rowOf(h, number))?.agent?.status !== 'running')
  // the run's end stores its report, which is what a post sends
  if (report !== null) await untilAsync(async () => h.server.reports.list(scenario.repo, number).some((row) => row.runId === id))
  return { id, sha }
}

// a review in tandem of #106 that its conductor ran and ended done: the conductor.json it left (clean and accepted unless patched, or none at all), its result, and its report. A start by hand, or a scheduled one that ran with --no-post
const tandemConductor = (sha: string, patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'pit-view/conductor@1', commit: sha, degraded: false, roles: [], statusChecks: [], record: null,
  checked: { schema: 'pit-view/consolidation@1', findings: [{ slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'dropped', mergedInto: null, refutation: { file: 'src/retry.ts', line: 42, quote: 'await sleep(backoff(attempt))', reason: 'The loop sleeps for backoff(attempt) before each retry.' } }] },
  problems: [], ...patch,
})

const tandemRun = async (h: Harness, { result = {}, report, conductor, scheduled = false }: { result?: Record<string, unknown>, report?: string, conductor?: Record<string, unknown> | null, scheduled?: boolean } = {}): Promise<{ id: number, sha: string }> => {
  const number = 106
  await filled(h)
  const { sha } = await listed(number)
  const reports = join(h.home, 'agents', 'output')
  await mkdir(reports, { recursive: true })
  await writeFile(join(reports, `PR-${number}.md`), report ?? reportAt(sha, 'No actionable findings.'))
  let id: number
  let settled: () => Promise<unknown>
  if (scheduled) {
    const tick = h.server.cache.createTick(scenario.repo)
    const cwd = join(h.home, 'dev', 'orbit')
    const request = { repo: scenario.repo, number, command: 'review-pr', args: [String(number), '--tandem', '--no-post'], label: 'Tandem review' }
    const queued = h.server.launcher.queueScheduled(request, cwd, { tick: tick.id, reason: 'requested', headOid: sha, posting: false })
    await h.server.launcher.startScheduled(queued.id, request, { args: request.args, posting: false }, async () => cwd)
    id = queued.id
    settled = () => h.server.launcher.settled(queued.id)
  } else {
    const start = await fetch(`${h.base}/api/prs/${number}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: h.base, 'X-Pit-View-Token': h.server.token },
      body: JSON.stringify({ kind: 'tandem', runner: 'claude', repo: scenario.repo, viewer: scenario.viewer }),
    })
    assert.equal(start.status, 200)
    id = (await start.json() as { id: number }).id
    settled = () => untilAsync(async () => (await rowOf(h, number))?.agent?.status !== 'running')
  }
  const child = h.launch.children.at(-1)!
  assert.ok(child.request.args[0]?.endsWith('conductmain.ts'))
  if (conductor !== null) await writeFile(join(child.runDir, 'conductor.json'), JSON.stringify(conductor ?? tandemConductor(sha)))
  await child.result({
    schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: { repo: scenario.repo, pr: number }, reviewed: { kind: 'commit', sha },
    verdict: 'clean', recommendation: null, findings: [], ci: 'green', fixAttempts: 0, posted: null, notPostedReason: scheduled ? 'noPost' : 'postBlocked', report: `~/agents/output/PR-${number}.md`,
    question: null, error: null, ...result,
  })
  child.exit(0)
  await settled()
  return { id, sha }
}

// a PR's reports taken out of the database, as though the text its run finished with had never been stored
const unstore = (h: Harness, number = 106): void => {
  h.server.cache.db.prepare('DELETE FROM reports WHERE pr_number = $number').run({ number })
}

const untilAsync = async (check: () => Promise<boolean>): Promise<void> => {
  for (let tries = 0; tries < 400; tries += 1) {
    if (await check()) return
    await delay(5)
  }
  assert.fail('condition reached')
}

const postBody = (sha: string, form = 'approve'): Record<string, unknown> => ({ repo: scenario.repo, viewer: scenario.viewer, number: 106, headSha: sha, form })

const postIt = async (h: Harness, id: number | string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number, body: Record<string, unknown> }> => {
  const response = await fetch(`${h.base}/api/runs/${id}/post`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: h.base, 'X-Pit-View-Token': h.server.token, ...headers },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

const postsOf = (runner: FakeRunner): Call[] => runner.calls.filter((call) => call.args[0] === 'pr' && (call.args[1] === 'review' || call.args[1] === 'comment'))

const blockedHarness = async (behavior: Behavior = {}): Promise<Harness> => setup({ config: withClone, runner: ghWorld(behavior) })

test('a blocked post reads as review done, post not made, and the row offers Post it', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await blockedRun(h)
    const agent = (await rowOf(h, 106))?.agent
    assert.equal(agent?.status, 'done')
    assert.equal(agent?.text, 'Clean · post not made')
    assert.equal(agent?.question, null)
    assert.equal(agent?.note, null)
    assert.equal(agent?.postOffer?.runId, id)
    assert.equal(agent?.postOffer?.form, 'approve')
    assert.equal(agent?.postOffer?.headSha, sha)
    // finishing the review posted nothing by itself
    assert.deepEqual(postsOf(h.runner), [])
    // its report stays readable through the report endpoint
    const report = await fetch(`${h.base}/api/reports/PR-106.md`)
    assert.equal(report.status, 200)
    assert.match((await report.json() as { raw: string }).raw, /No actionable findings/)
  } finally {
    await h.cleanup()
  }
})

test('Post it posts the saved report once with the worker\'s gh command, after the identity check and a live read', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await blockedRun(h)
    const answer = await postIt(h, id, postBody(sha))
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.posted, { form: 'approve', url: `https://github.com/${scenario.repo}/pull/106`, head: sha })
    const posts = postsOf(h.runner)
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0]?.args.slice(0, -1), ['pr', 'review', '106', '--repo', scenario.repo, '--approve', '--body-file'])
    const order = h.runner.calls.map((call) => call.args)
    const writeAt = order.findIndex((args) => args[0] === 'pr' && args[1] === 'review')
    assert.ok(order.slice(0, writeAt).some((args) => args[0] === 'api' && args[1] === 'user'), 'the account was confirmed first')
    assert.ok(order.slice(0, writeAt).some(isLiveRead), 'the PR was read live first')
    assert.ok(order.slice(0, writeAt).some(isReviewsRead), 'the reviews were read live first')
    // the row follows: the review now reads as posted, with nothing left to offer
    const agent = (await rowOf(h, 106))?.agent
    assert.equal(agent?.text, 'Approved')
    assert.equal(agent?.postOffer, null)
    assert.equal(agent?.result?.kind === 'review' && agent.result.notPostedReason, null)
    assert.deepEqual(agent?.result?.kind === 'review' && agent.result.posted, { form: 'approve', url: `https://github.com/${scenario.repo}/pull/106`, head: sha })
    assert.equal(agent?.steps.find((slot) => slot.step === 'post')?.state, 'done')
    // a second click writes nothing
    const again = await postIt(h, id, postBody(sha))
    assert.equal(again.status, 422)
    assert.equal(postsOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

// a manually started hermes review (section 8 of DESIGN.md, Launching runs, The hermes runner): its report is cleared of every known key when it settles, and Post it then offers and posts that same file at that same path, judged by the hash of the cleared text
const hermesKey = 'sk-or-v1-PLANTEDpostitpostitpostitpostit5c3d1e'
const plantHermesKeys = async (h: Harness): Promise<void> => {
  for (const [path, text] of [[join(h.home, '.config', 'pit-view', 'openrouter.json'), `${JSON.stringify({ apiKey: hermesKey })}\n`], [join(h.home, '.hermes', 'profiles', 'pitview', '.env'), `OPENROUTER_API_KEY=${hermesKey}\n`]] as const) {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, text, { mode: 0o600 })
  }
}

// a hermes review of a PR started by hand, which wrote the report and the result given; the fake child's run folder is the one its query file is in
const hermesRun = async (h: Harness, number: number, result: Record<string, unknown>, report: string, folder = 'agents/output'): Promise<{ id: number, sha: string, args: string[] }> => {
  await filled(h)
  const { sha } = await listed(number)
  await mkdir(join(h.home, folder), { recursive: true })
  const start = await fetch(`${h.base}/api/prs/${number}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: h.base, 'X-Pit-View-Token': h.server.token },
    body: JSON.stringify({ kind: 'default', runner: 'hermes', model: 'kimi-code', repo: scenario.repo, viewer: scenario.viewer }),
  })
  assert.equal(start.status, 200, JSON.stringify(await start.clone().json()))
  const id = (await start.json() as { id: number }).id
  const child = h.launch.children.at(-1)!
  assert.equal(child.request.command, 'hermes')
  const queryFile = child.request.args[child.request.args.indexOf('--query-file') + 1] ?? ''
  child.runDir = join(queryFile, '..')
  await writeFile(join(h.home, folder, `PR-${number}.md`), report)
  await child.result({
    schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: { repo: scenario.repo, pr: number }, reviewed: { kind: 'commit', sha },
    verdict: 'clean', recommendation: null, findings: [], ci: 'green', fixAttempts: 0, posted: null, report: `~/${folder}/PR-${number}.md`, question: null, error: null, ...result,
  })
  child.exit(0)
  await untilAsync(async () => (await rowOf(h, number))?.agent?.status !== 'running')
  const run = h.server.cache.getRun(id)
  return { id, sha, args: run?.args ?? [] }
}

for (const folder of ['agents/output', 'reviews/saved']) {
test(`a manually started hermes review whose own post was blocked is posted through Post it: the report it names is cleared of the key, its hash is that of the cleared file at the one path Post it offers, and the cleared text is what is posted (reports in ~/${folder})`, async () => {
  const behavior: Behavior = { bodies: [] }
  const h = await setup({ config: { ...withClone, reportsDir: `~/${folder}` }, runner: ghWorld(behavior) })
  try {
    await plantHermesKeys(h)
    const { sha: head } = await listed(106)
    const { id, sha, args } = await hermesRun(h, 106, { notPostedReason: 'postBlocked' }, reportAt(head, `No actionable findings. The token was ${hermesKey}.`), folder)
    // asked to post, so started without --no-post, as a Claude or Codex start would be
    assert.ok(!args.includes('--no-post'), args.join(' '))
    const run = h.server.cache.getRun(id)!
    assert.equal(run.runner, 'hermes')
    assert.equal(run.status, 'done', run.note ?? '')
    const file = join(h.home, folder, 'PR-106.md')
    const cleared = await readFile(file, 'utf8')
    assert.ok(!cleared.includes(hermesKey), 'the report holds no key')
    assert.match(cleared, /The token was \[key\]\./)
    assert.equal(run.reportHash, reportHash(cleared), 'the hash is that of the cleared report')
    const agent = (await rowOf(h, 106))?.agent
    assert.equal(agent?.text, 'Clean · post not made')
    assert.equal(agent?.postOffer?.runId, id)
    assert.equal(agent?.postOffer?.reportPath, `~/${folder}/PR-106.md`)
    assert.equal(run.result?.schema === 'pit-crew/review-result@1' && run.result.report, agent?.postOffer?.reportPath, 'the stored report path is the one Post it offers')
    const answer = await postIt(h, id, postBody(sha))
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    assert.equal(postsOf(h.runner).length, 1)
    assert.equal(behavior.bodies?.[0]?.text, cleared, 'the cleared report is what was posted')
    assert.ok(!JSON.stringify([behavior.bodies, h.logs, await rowOf(h, 106)]).includes(hermesKey))
    assert.equal((await rowOf(h, 106))?.agent?.text, 'Approved')
  } finally {
    await h.cleanup()
  }
})
}

test('a hermes review started with --no-post (the viewer\'s own PR) is cleared and hashed the same way but offers no Post it, as a Claude or Codex review with --no-post offers none', async () => {
  const h = await setup({ config: withClone, runner: ghWorld() })
  try {
    await plantHermesKeys(h)
    const { sha: head } = await listed(104)
    const { id, args } = await hermesRun(h, 104, { notPostedReason: 'noPost' }, reportAt(head, `No actionable findings. The token was ${hermesKey}.`))
    assert.ok(args.includes('--no-post'), args.join(' '))
    const run = h.server.cache.getRun(id)!
    assert.equal(run.status, 'done', run.note ?? '')
    const cleared = await readFile(join(h.home, 'agents', 'output', 'PR-104.md'), 'utf8')
    assert.ok(!cleared.includes(hermesKey))
    assert.equal(run.reportHash, reportHash(cleared))
    const agent = (await rowOf(h, 104))?.agent
    assert.equal(agent?.postOffer, null)
    assert.equal(agent?.storedOffer, null)
    assert.deepEqual(postsOf(h.runner), [])
  } finally {
    await h.cleanup()
  }
})

test('the form follows the findings and CI, and a comment keeps the URL gh printed', async () => {
  const requestChanges = await blockedHarness()
  try {
    const { id, sha } = await blockedRun(requestChanges, { verdict: 'changesRequested', findings: [{ priority: 'P1', summary: 'Retry loop never backs off', files: ['src/retry.ts'], file: 'src/retry.ts', line: 12, body: 'The retry loop sleeps a fixed second.' }] })
    assert.equal((await rowOf(requestChanges, 106))?.agent?.text, 'Changes requested · post not made')
    const answer = await postIt(requestChanges, id, postBody(sha, 'requestChanges'))
    assert.equal(answer.status, 200)
    assert.deepEqual(postsOf(requestChanges.runner)[0]?.args.slice(0, -1), ['pr', 'review', '106', '--repo', scenario.repo, '--request-changes', '--body-file'])
    assert.equal((await rowOf(requestChanges, 106))?.agent?.text, 'Changes requested')
  } finally {
    await requestChanges.cleanup()
  }
  const url = `https://github.com/${scenario.repo}/pull/106#issuecomment-1`
  const comment = await blockedHarness({ postOutput: `${url}\n` })
  try {
    const { id, sha } = await blockedRun(comment, { ci: 'failed' })
    const answer = await postIt(comment, id, postBody(sha, 'comment'))
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.posted, { form: 'comment', url, head: sha })
    assert.deepEqual(postsOf(comment.runner)[0]?.args.slice(0, -1), ['pr', 'comment', '106', '--repo', scenario.repo, '--body-file'])
  } finally {
    await comment.cleanup()
  }
})

// before any post, the text is scanned for every mention of AI involvement (section 8 of DESIGN.md, Launching runs, Posted reports carry no names)
const reportAt = (sha: string, body: string): string => `# Review\n\nReviewed commit: \`fix/x\` @ \`${sha.slice(0, 7)}\`\n\n${body}\n`

const refusedPost = async (body: string, term: string): Promise<void> => {
  const h = await blockedHarness()
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(h, {}, reportAt(sha, body))
    const answer = await postIt(h, id, postBody(sha))
    assert.equal(answer.status, 422, term)
    const reason = String(answer.body.error)
    assert.ok(reason.includes(`"${term}"`), `${term}: ${reason}`)
    assert.match(reason, /nothing was posted/)
    // the quoted text around the match is there, and the whole report is not
    assert.ok(reason.length < 600, term)
    assert.deepEqual(postsOf(h.runner), [], term)
    // refused before gh was asked anything about the PR, so no mark was taken and the report stays postable once the text is fixed
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null)
    assert.notEqual((await rowOf(h, 106))?.agent?.postOffer, null)
  } finally {
    await h.cleanup()
  }
}

test('a report that names a registry id, a full slug, or a plain model word is refused with the term in the reason, posts nothing, and leaves no mark', async () => {
  await refusedPost('No actionable findings. Reviewed with gpt-6.1-terra.', 'gpt-6.1-terra')
  await refusedPost('No actionable findings. Second opinion from MoonshotAI/Kimi-K2.7-Code.', 'moonshotai/kimi-k2.7-code')
  await refusedPost('No actionable findings.\n\n- qwen-coder-flash agreed', 'qwen-coder-flash')
  await refusedPost('No actionable findings. A careful opus pass.', 'opus')
  await refusedPost('No actionable findings. Sonnet found nothing.', 'sonnet')
})

test('a report that names a vendor, model family, runner, or provider is refused', async () => {
  await refusedPost('No actionable findings. Checked by Claude.', 'claude')
  await refusedPost('No actionable findings. Sent through OpenRouter.', 'openrouter')
  await refusedPost('No actionable findings. Hermes ran it.', 'hermes')
  await refusedPost('No actionable findings. GPT-5 agrees.', 'gpt')
})

test('a report that uses the terms for AI is refused', async () => {
  await refusedPost('No actionable findings. An LLM read it.', 'llm')
  await refusedPost('No actionable findings. This is an A.I. review.', 'a.i.')
  await refusedPost('No actionable findings. A language model read it.', 'language model')
  await refusedPost('No actionable findings. Artificial intelligence was used.', 'artificial intelligence')
})

test('a report with a phrase that credits a tool or model is refused', async () => {
  await refusedPost('No actionable findings. This text was AI-generated.', 'ai-generated')
  await refusedPost('No actionable findings. Bot-written notes.', 'bot-written')
  await refusedPost('No actionable findings. Co-authored by a model.', 'co-authored')
  await refusedPost('No actionable findings. Authored by an automated pass.', 'authored by an')
})

test('ordinary review prose including degraded, tandem, consolidator, assistant, autonomous, written by, and generated by posts cleanly', async () => {
  const h = await blockedHarness()
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(h, {}, reportAt(sha, 'No actionable findings. Several degraded paths were traced to their readers. The tandem queue and consolidator worker were generated by the migration script, written by hand for the autonomous assistant.'))
    const answer = await postIt(h, id, postBody(sha))
    assert.equal(answer.status, 200)
    assert.equal(postsOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('a report that hides a name in an entity, a Markdown marker, an invisible character, a link, or a width form is refused, and posts nothing', async () => {
  await refusedPost('No actionable findings. Checked by Cla&#117;de.', 'claude')
  await refusedPost('No actionable findings. Checked by Clau**de**.', 'claude')
  await refusedPost('No actionable findings. Checked by Clau\u200bde.', 'claude')
  await refusedPost('No actionable findings. Checked by `claude`.', 'claude')
  await refusedPost('No actionable findings. Checked by [claude](http://x.example).', 'claude')
  await refusedPost('No actionable findings. Checked by \uff23\uff4c\uff41\uff55\uff44\uff45.', 'claude')
})

test('a clean report and a report with only near misses posts, and so does a bare Copilot or agent', async () => {
  const h = await blockedHarness()
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(h, {}, reportAt(sha, 'No actionable findings. Claudette said it was paid again; the agent retries, the opusculum is short, and a GitHub Copilot review of the other PR raised the same naming point.'))
    const answer = await postIt(h, id, postBody(sha))
    assert.equal(answer.status, 200)
    assert.equal(postsOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})


// the override: the refusal names every hit with the report's hash, and a second request that carries exactly those back posts. The page is told what to send; a report or a hit set that differs is refused again
const overrideOf = (refusal: Record<string, unknown>): { terms: string[], reportHash: string } => ({
  terms: (refusal.hits as { term: string }[]).map((hit) => hit.term),
  reportHash: String(refusal.reportHash),
})

test('the refusal reads as American English: terms past the third are joined with an Oxford comma, and one or two with and', async () => {
  const h = await blockedHarness()
  try {
    const { sha } = await listed(106)
    const six = 'No actionable findings. Claude agreed, Codex ran, an LLM helped, ChatGPT checked, Gemini reviewed, and OpenAI verified.'
    const { id } = await blockedRun(h, {}, reportAt(sha, six))
    const first = await postIt(h, id, postBody(sha))
    assert.equal(first.status, 422)
    assert.equal((first.body.hits as unknown[]).length, 6)
    assert.match(String(first.body.error), / and also "[^"]+", "[^"]+", and "[^"]+", and a posted report/)
    assert.doesNotMatch(String(first.body.error), /"[^"]+", "[^"]+", "[^"]+", and a posted report/)
    const five = await blockedRun(h, {}, reportAt(sha, 'No actionable findings. Claude agreed, Codex ran, an LLM helped, ChatGPT checked, and Gemini reviewed.'))
    const second = await postIt(h, five.id, postBody(sha))
    assert.equal((second.body.hits as unknown[]).length, 5)
    assert.match(String(second.body.error), / and also "[^"]+" and "[^"]+", and a posted report/)
  } finally {
    await h.cleanup()
  }
})

test('a refused post carries the hit set and the report hash, and a second request that sends them back posts the report as it is', async () => {
  const h = await blockedHarness()
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(h, {}, reportAt(sha, 'No actionable findings. Claude checked, Codex agreed, and an LLM too.'))
    const first = await postIt(h, id, postBody(sha))
    assert.equal(first.status, 422)
    assert.deepEqual((first.body.hits as { term: string }[]).map((hit) => hit.term), ['claude', 'codex', 'llm'])
    for (const hit of first.body.hits as { term: string, context: string }[]) assert.ok(hit.context.length <= 62 && hit.context.toLowerCase().includes(hit.term.toLowerCase()), hit.term)
    assert.equal(first.body.reportHash, h.server.cache.getRun(id)?.reportHash)
    assert.match(String(first.body.error), /Post again/)
    assert.deepEqual(postsOf(h.runner), [])
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null)
    const second = await postIt(h, id, { ...postBody(sha), allow: overrideOf(first.body) })
    assert.equal(second.status, 200)
    const posts = postsOf(h.runner)
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0]?.args.slice(0, -1), ['pr', 'review', '106', '--repo', scenario.repo, '--approve', '--body-file'])
  } finally {
    await h.cleanup()
  }
})

test('a hard-coded vendor term is overridable too, through the stored report\'s post button as well', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await storedRun(h, { report: reportAt((await listed(106)).sha, 'No actionable findings. Compared against the Claude Code docs.') })
    const first = await postIt(h, id, storedBody(106, sha, sha, 'comment'))
    assert.equal(first.status, 422)
    assert.deepEqual((first.body.hits as { term: string }[]).map((hit) => hit.term), ['claude'])
    assert.deepEqual(postsOf(h.runner), [])
    assert.equal((await postIt(h, id, { ...storedBody(106, sha, sha, 'comment'), allow: overrideOf(first.body) })).status, 200)
    assert.equal(postsOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('an override is refused unless it names exactly the hit set the scan finds now, in the same report', async () => {
  const h = await blockedHarness()
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(h, {}, reportAt(sha, 'No actionable findings. Codex agreed, and an LLM too.'))
    const shown = overrideOf((await postIt(h, id, postBody(sha))).body)
    assert.deepEqual(shown.terms, ['codex', 'llm'])
    const refused = async (allow: unknown, label: string): Promise<void> => {
      const answer = await postIt(h, id, { ...postBody(sha), allow })
      assert.equal(answer.status, 422, label)
      assert.ok(Array.isArray(answer.body.hits), label)
      assert.deepEqual(postsOf(h.runner), [], label)
      assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null, label)
    }
    await refused({ ...shown, terms: ['codex'] }, 'a subset of the hits')
    await refused({ ...shown, terms: ['codex', 'llm', 'claude'] }, 'a superset of the hits')
    await refused({ ...shown, terms: ['claude'] }, 'another term')
    await refused({ ...shown, terms: [] }, 'no terms')
    await refused({ ...shown, reportHash: 'f'.repeat(64) }, 'another report hash')
    // the order does not matter, and a repeated term is the same hit set
    assert.equal((await postIt(h, id, { ...postBody(sha), allow: { ...shown, terms: ['llm', 'codex', 'llm'] } })).status, 200)
  } finally {
    await h.cleanup()
  }
})

test('a report edited after the refusal is refused again, whatever the override says, and posts nothing', async () => {
  const h = await blockedHarness()
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(h, {}, reportAt(sha, 'No actionable findings. Codex agreed.'))
    const shown = overrideOf((await postIt(h, id, postBody(sha))).body)
    const edited = reportAt(sha, 'No actionable findings. Codex agreed, twice.')
    await writeFile(join(h.home, 'agents', 'output', 'PR-106.md'), edited)
    // the run's own hash check already refuses an edited file, so this test first lets that check pass (the run is made to own the edited text) to prove the override's own hash comparison refuses a stale hash when the hit set has not changed
    h.server.cache.updateRun(id, { reportHash: reportHash(edited) })
    const answer = await postIt(h, id, { ...postBody(sha), allow: shown })
    assert.equal(answer.status, 422)
    assert.deepEqual((answer.body.hits as { term: string }[]).map((hit) => hit.term).sort(), ['codex'])
    assert.equal(answer.body.reportHash, reportHash(edited))
    assert.deepEqual(postsOf(h.runner), [])
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null)
  } finally {
    await h.cleanup()
  }
})

test('an override gets a report no further than the scan: the reviewed-commit check, the report-hash check, and the live checks still refuse', async () => {
  const h = await blockedHarness()
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(h, {}, `# Review\n\nReviewed commit: \`fix/x\` @ \`${otherSha.slice(0, 7)}\`\n\nCodex agreed.\n`)
    const shown = overrideOf((await postIt(h, id, postBody(sha))).body)
    const answer = await postIt(h, id, { ...postBody(sha), allow: shown })
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /is about another commit/)
    assert.deepEqual(postsOf(h.runner), [])
  } finally {
    await h.cleanup()
  }
  const reviewed = await blockedHarness({ reviews: `${scenario.viewer}\t${(await listed(106)).sha}\tAPPROVED` })
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(reviewed, {}, reportAt(sha, 'Codex agreed.'))
    const shown = overrideOf((await postIt(reviewed, id, postBody(sha))).body)
    const answer = await postIt(reviewed, id, { ...postBody(sha), allow: shown })
    assert.equal(answer.status, 422)
    assert.deepEqual(postsOf(reviewed.runner), [])
  } finally {
    await reviewed.cleanup()
  }
})

test('the refusal names every term the override covers, with context for the first three only and the text bounded, and the override that sends them all posts', async () => {
  const h = await blockedHarness()
  try {
    const { sha } = await listed(106)
    const body = 'No actionable findings. Claude agreed, Codex ran, an LLM helped, ChatGPT checked, Gemini reviewed, OpenAI verified, Anthropic logged, and AI generated notes.'
    const { id } = await blockedRun(h, {}, reportAt(sha, body))
    const first = await postIt(h, id, postBody(sha))
    assert.equal(first.status, 422)
    const terms = (first.body.hits as { term: string }[]).map((hit) => hit.term)
    assert.ok(terms.length >= 8, terms.join(','))
    const reason = String(first.body.error)
    // every term the override will cover is named in the words the owner reads
    for (const term of terms) assert.ok(reason.includes(`"${term}"`), `${term}: ${reason}`)
    // the context is shown for the first three, and the whole refusal stays short
    assert.equal(reason.split(' (').length - 1, 3, reason)
    assert.ok(reason.length < 1200, String(reason.length))
    assert.equal((await postIt(h, id, { ...postBody(sha), allow: { terms, reportHash: String(first.body.reportHash) } })).status, 200)
  } finally {
    await h.cleanup()
  }
})

test('an override is not capped at a fixed count: a valid registry that yields 501 hits is refused once and then posts', async () => {
  const registry = Array.from({ length: 501 }, (_, index) => ({ id: `zq${index}`, runner: 'hermes', provider: 'openrouter', model: `zq${index}` }))
  const h = await setup({ config: { ...withClone, models: { registry } }, runner: ghWorld() })
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(h, {}, reportAt(sha, `No actionable findings. ${registry.map((entry) => entry.id).join(' ')}`))
    const first = await postIt(h, id, postBody(sha))
    assert.equal(first.status, 422)
    assert.equal((first.body.hits as unknown[]).length, 501)
    assert.deepEqual(postsOf(h.runner), [])
    const second = await postIt(h, id, { ...postBody(sha), allow: overrideOf(first.body) })
    assert.equal(second.status, 200)
    assert.equal(postsOf(h.runner).length, 1)
    // the exact-set comparison is the guard: one term short is refused, whatever the size
    const short = overrideOf(first.body)
    short.terms.pop()
    assert.equal((await postIt(h, id, { ...postBody(sha), allow: short })).status, 422)
  } finally {
    await h.cleanup()
  }
})

test('an unattended post is not overridden: a request without an override refuses a hit, the scan runs on every post, and nothing but the page\'s request body carries one', async () => {
  const h = await blockedHarness()
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(h, {}, reportAt(sha, 'No actionable findings. Checked by Claude.'))
    assert.equal((await postIt(h, id, postBody(sha))).status, 422)
    assert.equal((await postIt(h, id, { ...postBody(sha), allow: null })).status, 400)
    assert.deepEqual(postsOf(h.runner), [])
    // a malformed override is a bad request and posts nothing
    for (const allow of ['x', { terms: 'claude', reportHash: 'a'.repeat(64) }, { terms: ['claude'] }, { terms: ['claude'], reportHash: 'nope' }, { terms: [1], reportHash: 'a'.repeat(64) }, { terms: ['claude'], reportHash: 'a'.repeat(64), extra: 1 }]) {
      assert.equal((await postIt(h, id, { ...postBody(sha), allow })).status, 400, JSON.stringify(allow))
    }
    assert.deepEqual(postsOf(h.runner), [])
  } finally {
    await h.cleanup()
  }
  // the scheduler, the auto-review loop, and the launcher never build a post request, so no unattended path can carry the override
  for (const file of ['autoreview.ts', 'scheduler.ts', 'launcher.ts', 'sweeps.ts']) {
    const source = await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8').catch(() => '')
    assert.doesNotMatch(source, /parsePost|actions\.post|\ballow\s*:\s*\{\s*terms/, file)
  }
})

test('the scan reads the owner\'s registry too, and a model the owner removed from it still stops the first click', async () => {
  const models = { registry: [{ id: 'house-model', runner: 'hermes', provider: 'openrouter', model: 'vendor/house-x1' }] }
  const custom = await setup({ config: { ...withClone, models }, runner: ghWorld() })
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(custom, {}, reportAt(sha, 'Second pass by vendor/house-x1.'))
    const answer = await postIt(custom, id, postBody(sha))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /"vendor\/house-x1"/)
    assert.deepEqual(postsOf(custom.runner), [])
  } finally {
    await custom.cleanup()
  }
  const removed = await setup({ config: { ...withClone, models }, runner: ghWorld() })
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(removed, {}, reportAt(sha, 'Checked by kimi-code.'))
    assert.equal((await postIt(removed, id, postBody(sha))).status, 422)
    assert.deepEqual(postsOf(removed.runner), [])
  } finally {
    await removed.cleanup()
  }
})

test('the scan covers the model a run started with through its slot after the registry no longer lists it, and the fallback models in the agent settings', async () => {
  const models = { registry: [{ id: 'house-model', runner: 'claude', provider: 'anthropic', model: 'house-x1' }], slots: { review: ['house-model', 'gpt-6.1-terra'] } }
  const slotted = await setup({ config: { ...withClone, models }, runner: ghWorld() })
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(slotted, {}, reportAt(sha, 'Second pass by house-x1.'))
    assert.equal(slotted.server.cache.getRun(id)?.models?.roles[0]?.model, 'house-x1')
    // the owner then takes the entry out of the registry; the run still started on it
    const stored = await (await fetch(`${slotted.base}/api/config`)).json() as Config
    const { models: _, ...without } = stored
    const saved = await fetch(`${slotted.base}/api/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: slotted.base, 'X-Pit-View-Token': slotted.server.token }, body: JSON.stringify(without) })
    assert.equal(saved.status, 200)
    const answer = await postIt(slotted, id, postBody(sha))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /"house-x1"/)
    assert.deepEqual(postsOf(slotted.runner), [])
  } finally {
    await slotted.cleanup()
  }
  const fallback = await setup({ config: { ...withClone, agent: { runner: 'claude', claudeModel: 'haiku', codexModel: 'gpt-zz-fable' } }, runner: ghWorld() })
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(fallback, {}, reportAt(sha, 'A quick haiku pass found nothing.'))
    const answer = await postIt(fallback, id, postBody(sha))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /"haiku"/)
    assert.deepEqual(postsOf(fallback.runner), [])
  } finally {
    await fallback.cleanup()
  }
})

test('Post it takes the same token and Origin as a direct action and what its confirmation showed', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await blockedRun(h)
    const cases: [string, unknown, Record<string, string>, number][] = [
      ['no token', postBody(sha), { 'X-Pit-View-Token': 'wrong' }, 403],
      ['a foreign Origin', postBody(sha), { Origin: 'https://example.test' }, 403],
      ['an unknown field', { ...postBody(sha), body: 'anything' }, {}, 400],
      ['a report path from the page', { ...postBody(sha), report: '~/.ssh/id_rsa' }, {}, 400],
      ['no form', { repo: scenario.repo, viewer: scenario.viewer, number: 106, headSha: sha }, {}, 400],
      ['a form the page made up', postBody(sha, 'dismiss'), {}, 400],
      ['a short head', postBody(sha.slice(0, 7)), {}, 400],
      ['another repository', { ...postBody(sha), repo: 'other-org/other-repo' }, {}, 409],
      ['another viewer', { ...postBody(sha), viewer: 'sam-tran' }, {}, 409],
      ['another PR', { ...postBody(sha), number: 113 }, {}, 409],
      ['another head', postBody('0'.repeat(40)), {}, 409],
      ['another form than the one in effect', postBody(sha, 'requestChanges'), {}, 409],
    ]
    for (const [name, body, headers, status] of cases) {
      const answer = await postIt(h, id, body, headers)
      assert.equal(answer.status, status, name)
      assert.equal(typeof answer.body.error, 'string', name)
    }
    assert.equal((await postIt(h, 99999, postBody(sha))).status, 404)
    assert.equal((await postIt(h, 'nope', postBody(sha))).status, 400)
    assert.deepEqual(postsOf(h.runner), [])
    // none of those changed anything: the offer still stands
    assert.equal((await rowOf(h, 106))?.agent?.postOffer?.runId, id)
    // a request with no Origin header at all is refused too
    const response = await fetch(`${h.base}/api/runs/${id}/post`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pit-View-Token': h.server.token }, body: JSON.stringify(postBody(sha)) })
    assert.equal(response.status, 403)
    assert.deepEqual(postsOf(h.runner), [])
  } finally {
    await h.cleanup()
  }
})

test('a run whose own flags forbid a post is never posted, whatever its result says', async () => {
  const h = await blockedHarness()
  try {
    await filled(h)
    const { sha } = await listed(106)
    await mkdir(join(h.home, 'agents', 'output'), { recursive: true })
    await writeFile(join(h.home, 'agents', 'output', 'PR-106.md'), `Reviewed commit: \`x\` @ \`${sha.slice(0, 7)}\`\n`)
    const run = await h.server.launcher.start({ repo: scenario.repo, number: 106, command: 'review-pr', args: ['106', '--no-post'], label: 'Review' })
    const child = h.launch.children.at(-1)!
    await child.result({
      schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: { repo: scenario.repo, pr: 106 }, reviewed: { kind: 'commit', sha }, verdict: 'clean',
      recommendation: null, findings: [], ci: 'green', fixAttempts: 0, posted: null, notPostedReason: 'postBlocked', report: '~/agents/output/PR-106.md', question: null, error: null,
    })
    child.exit(0)
    await h.server.launcher.settled(run.id)
    assert.equal((await rowOf(h, 106))?.agent?.postOffer, null)
    const answer = await postIt(h, run.id, postBody(sha))
    assert.equal(answer.status, 422)
    assert.deepEqual(postsOf(h.runner), [])
  } finally {
    await h.cleanup()
  }
})

test('the report must be the one this run wrote: a report the database does not hold, or another commit\'s report, posts nothing, while a file gone from disk still posts its stored text', async () => {
  const removed = await blockedHarness()
  try {
    // the review finished with its report on disk, and it was stored then; the file is gone by the time of the click
    const { id, sha } = await blockedRun(removed)
    await rm(join(removed.home, 'agents', 'output', 'PR-106.md'))
    assert.equal((await postIt(removed, id, postBody(sha))).status, 200)
    assert.equal(postsOf(removed.runner).length, 1)
  } finally {
    await removed.cleanup()
  }
  const missing = await blockedHarness()
  try {
    // neither in the database nor on disk
    const { id, sha } = await blockedRun(missing)
    unstore(missing)
    await rm(join(missing.home, 'agents', 'output', 'PR-106.md'))
    const answer = await postIt(missing, id, postBody(sha))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /nothing was posted/)
    assert.deepEqual(postsOf(missing.runner), [])
  } finally {
    await missing.cleanup()
  }
  const replaced = await blockedHarness()
  try {
    const { id, sha } = await blockedRun(replaced, {}, 'Reviewed commit: `fix/x` @ `0123456`\n\nNo actionable findings.\n')
    const answer = await postIt(replaced, id, postBody(sha))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /another commit/)
    assert.deepEqual(postsOf(replaced.runner), [])
  } finally {
    await replaced.cleanup()
  }
  const unmarked = await blockedHarness()
  try {
    const { id, sha } = await blockedRun(unmarked, {}, 'No actionable findings.\n')
    assert.equal((await postIt(unmarked, id, postBody(sha))).status, 422)
    assert.deepEqual(postsOf(unmarked.runner), [])
  } finally {
    await unmarked.cleanup()
  }
})

test('what GitHub says just before the post decides: a moved head, a closed PR, or a review already there posts nothing', async () => {
  const live: [string, Behavior, RegExp][] = [
    ['a head moved since the cache', { live: () => ({ head: { sha: '0'.repeat(40) } }) }, /new commits/],
    ['a closed PR', { live: () => ({ state: 'closed' }) }, /no longer open/],
    ['a merged PR', { live: () => ({ merged: true }) }, /no longer open/],
  ]
  for (const [name, behavior, error] of live) {
    const h = await blockedHarness(behavior)
    try {
      const { id, sha } = await blockedRun(h)
      const answer = await postIt(h, id, postBody(sha))
      assert.equal(answer.status, 422, name)
      assert.match(String(answer.body.error), error, name)
      assert.deepEqual(postsOf(h.runner), [], name)
    } finally {
      await h.cleanup()
    }
  }
  const { sha } = await listed(106)
  const reviewed = await blockedHarness({ reviews: `sam-tran\t${sha}\tAPPROVED\n${scenario.viewer.toUpperCase()}\t${sha}\tAPPROVED\n` })
  try {
    const { id } = await blockedRun(reviewed)
    const answer = await postIt(reviewed, id, postBody(sha))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /already reviewed/)
    assert.deepEqual(postsOf(reviewed.runner), [])
  } finally {
    await reviewed.cleanup()
  }
  // someone else's review, or the viewer's own on an earlier commit or a plain comment, is no reason to refuse
  const earlier = await blockedHarness({ reviews: `sam-tran\t${sha}\tAPPROVED\n${scenario.viewer}\t${'0'.repeat(40)}\tAPPROVED\n${scenario.viewer}\t${sha}\tCOMMENTED\n` })
  try {
    const { id } = await blockedRun(earlier)
    assert.equal((await postIt(earlier, id, postBody(sha))).status, 200)
    assert.equal(postsOf(earlier.runner).length, 1)
  } finally {
    await earlier.cleanup()
  }
})

test('a gh signed in as someone else posts nothing, and a post GitHub refuses leaves the offer standing', async () => {
  const behavior: Behavior = {}
  const other = await blockedHarness(behavior)
  try {
    const { id, sha } = await blockedRun(other)
    // the launcher checked the account at the start; the post checks it again with its own token
    behavior.account = 'sam-tran'
    const answer = await postIt(other, id, postBody(sha))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /signed in as sam-tran/)
    assert.deepEqual(postsOf(other.runner), [])
  } finally {
    await other.cleanup()
  }
  const refused = await blockedHarness({ writeError: 'HTTP 422: Can not approve your own pull request' })
  try {
    const { id, sha } = await blockedRun(refused)
    const answer = await postIt(refused, id, postBody(sha))
    assert.equal(answer.status, 502)
    assert.match(String(answer.body.error), /HTTP 422/)
    const agent = (await rowOf(refused, 106))?.agent
    assert.equal(agent?.text, 'Clean · post not made')
    assert.equal(agent?.postOffer?.runId, id)
  } finally {
    await refused.cleanup()
  }
})

test('two quick clicks write once', async () => {
  let open: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  const h = await blockedHarness({ gate })
  try {
    const { id, sha } = await blockedRun(h)
    const first = postIt(h, id, postBody(sha))
    await until(() => h.runner.calls.some((call) => call.args[0] === 'pr' && call.args[1] === 'review'))
    const second = await postIt(h, id, postBody(sha))
    assert.equal(second.status, 409)
    open()
    assert.equal((await first).status, 200)
    assert.equal(postsOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('Post it writes through gh and starts no run', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await blockedRun(h)
    const before = h.launch.children.length
    assert.equal((await postIt(h, id, postBody(sha))).status, 200)
    assert.equal(h.launch.children.length, before)
  } finally {
    await h.cleanup()
  }
})

// a run posts the report it finished with, from a private copy of what was checked

const reportOf = (h: Harness): string => join(h.home, 'agents', 'output', 'PR-106.md')
const reportText = (sha: string, findings: string): string => `# Review\n\nReviewed commit: \`fix/x\` @ \`${sha.slice(0, 7)}\`\n\n${findings}\n`

test('a report rewritten on disk after its run posts the text the run finished with, read from the database, and the folder is never written', async () => {
  const behavior: Behavior = { bodies: [] }
  const h = await blockedHarness(behavior)
  try {
    const { sha } = await listed(106)
    const later = reportText(sha, '- **P1**\n\n**[P1] A review run by hand found this**')
    const { id } = await blockedRun(h, {}, reportText(sha, 'No actionable findings.'))
    // the run finished with its report as Pit View rendered its findings into it
    const own = await readFile(reportOf(h), 'utf8')
    assert.match(own, /^## Findings\n\nNo actionable findings\.$/m)
    await writeFile(reportOf(h), later)
    const folder = join(h.home, 'agents', 'output')
    const before = await readdir(folder)
    assert.equal((await postIt(h, id, postBody(sha))).status, 200)
    assert.equal(behavior.bodies?.[0]?.text, own)
    // the file is as the hand-run review left it, and nothing was added beside it
    assert.equal(await readFile(reportOf(h), 'utf8'), later)
    assert.deepEqual(await readdir(folder), before)
  } finally {
    await h.cleanup()
  }
})

test('a run whose report is not stored as it finished posts nothing, and posts once the file is back as the run wrote it, since the click imports it', async () => {
  const behavior: Behavior = { bodies: [] }
  const h = await blockedHarness(behavior)
  try {
    const { sha } = await listed(106)
    const { id } = await blockedRun(h, {}, reportText(sha, 'No actionable findings.'))
    const own = await readFile(reportOf(h), 'utf8')
    unstore(h)
    await writeFile(reportOf(h), reportText(sha, '- **P1**\n\n**[P1] A later review found this**'))
    const refused = await postIt(h, id, postBody(sha))
    assert.equal(refused.status, 422)
    assert.match(String(refused.body.error), /the report run \d+ finished with \(~\/agents\/output\/PR-106\.md\) is not stored in Pit View's database/)
    assert.match(String(refused.body.error), /nothing was posted/)
    assert.deepEqual(postsOf(h.runner), [])
    // a refusal made before gh ran leaves the offer standing; the file put back as the run wrote it is imported again on the next click, and that text posts
    assert.equal((await rowOf(h, 106))?.agent?.postOffer?.runId, id)
    await writeFile(reportOf(h), own)
    assert.equal((await postIt(h, id, postBody(sha))).status, 200)
    assert.equal(behavior.bodies?.[0]?.text, own)
  } finally {
    await h.cleanup()
  }
})

test('a replacement after the report was checked never reaches GitHub: gh reads a private copy of the checked text, and the copy goes away', async () => {
  const behavior: Behavior = { bodies: [] }
  const h = await blockedHarness(behavior)
  try {
    const { sha } = await listed(106)
    const later = reportText(sha, '- **P1**\n\n**[P1] A later run found this**')
    const { id } = await blockedRun(h, {}, reportText(sha, 'No actionable findings.'))
    const own = await readFile(reportOf(h), 'utf8')
    behavior.onReviews = () => writeFile(reportOf(h), later)
    assert.equal((await postIt(h, id, postBody(sha))).status, 200)
    assert.equal(await readFile(reportOf(h), 'utf8'), later)
    const body = behavior.bodies?.[0]
    assert.equal(body?.text, own)
    assert.notEqual(body?.path, reportOf(h))
    assert.equal(body?.mode, 0o600)
    await assert.rejects(stat(body?.path ?? ''), /ENOENT/)
  } finally {
    await h.cleanup()
  }
})

test('the copy goes away after a refused post too', async () => {
  const behavior: Behavior = { bodies: [], writeError: 'HTTP 422: Can not approve your own pull request' }
  const h = await blockedHarness(behavior)
  try {
    const { id, sha } = await blockedRun(h)
    assert.equal((await postIt(h, id, postBody(sha))).status, 502)
    assert.equal(behavior.bodies?.length, 1)
    assert.notEqual(behavior.bodies?.[0]?.path, reportOf(h))
    await assert.rejects(stat(behavior.bodies?.[0]?.path ?? ''), /ENOENT/)
  } finally {
    await h.cleanup()
  }
})

test('a run with no report of its own on record is offered nothing and posts nothing', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await blockedRun(h)
    h.server.cache.updateRun(id, { reportHash: null })
    assert.equal((await rowOf(h, 106))?.agent?.postOffer, null)
    assert.equal((await postIt(h, id, postBody(sha))).status, 422)
    assert.deepEqual(postsOf(h.runner), [])
  } finally {
    await h.cleanup()
  }
})

// one post per run, across a restart: the mark goes on the record before gh writes

const restart = async (h: Harness, runner: FakeRunner): Promise<Harness> => {
  await h.server.close()
  return setup({ config: withClone, runner, restarting: h })
}

test('the mark is on the record before gh writes, and a post stopped before that leaves none', async () => {
  const behavior: Behavior = {}
  const h = await blockedHarness(behavior)
  try {
    const { id, sha } = await blockedRun(h)
    behavior.account = 'sam-tran'
    assert.equal((await postIt(h, id, postBody(sha))).status, 422)
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null)
    behavior.account = undefined
    behavior.live = () => ({ state: 'closed' })
    assert.equal((await postIt(h, id, postBody(sha))).status, 422)
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null)
    behavior.live = undefined
    let marked: string | null | undefined
    behavior.onWrite = () => {
      marked = h.server.cache.getRun(id)?.postAttemptedAt
    }
    assert.equal((await postIt(h, id, postBody(sha))).status, 200)
    assert.equal(typeof marked, 'string')
  } finally {
    await h.cleanup()
  }
})

test('a mark that cannot be written posts nothing', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await blockedRun(h)
    h.server.cache.db.exec('CREATE TEMP TRIGGER refuse_mark BEFORE UPDATE OF post_attempted_at ON runs BEGIN SELECT RAISE(ABORT, \'disk is full\'); END')
    const answer = await postIt(h, id, postBody(sha))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /nothing was posted/)
    assert.deepEqual(postsOf(h.runner), [])
  } finally {
    await h.cleanup()
  }
})

test('a comment that landed and could not be recorded is not offered or posted again after a restart', async () => {
  const url = `https://github.com/${scenario.repo}/pull/106#issuecomment-1`
  const runner = ghWorld({ postOutput: `${url}\n` })
  let h = await setup({ config: withClone, runner })
  try {
    const { id, sha } = await blockedRun(h, { ci: 'failed' })
    assert.equal((await rowOf(h, 106))?.agent?.postOffer?.form, 'comment')
    // only this connection's writes to the result are refused, so the restart below finds the database well
    h.server.cache.db.exec('CREATE TEMP TRIGGER refuse_record BEFORE UPDATE OF result ON runs BEGIN SELECT RAISE(ABORT, \'disk is full\'); END')
    const answer = await postIt(h, id, postBody(sha, 'comment'))
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.posted, { form: 'comment', url, head: sha })
    assert.equal(answer.body.run, null)
    assert.equal(postsOf(runner).length, 1)
    h = await restart(h, runner)
    const agent = (await rowOf(h, 106))?.agent
    assert.equal(agent?.postOffer, null)
    assert.equal(agent?.text, 'Clean · post failed')
    assert.equal(agent?.result?.kind === 'review' && agent.result.notPostedReason, 'ghFailed')
    const again = await postIt(h, id, postBody(sha, 'comment'))
    assert.equal(again.status, 422)
    assert.match(String(again.body.error), /nothing was posted/)
    assert.equal(postsOf(runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('a server that stopped between the mark and gh\'s answer offers nothing after its restart', async () => {
  const runner = ghWorld()
  let h = await setup({ config: withClone, runner })
  try {
    const { id, sha } = await blockedRun(h)
    h.server.cache.updateRun(id, { postAttemptedAt: '2026-10-26T14:04:00Z' })
    h = await restart(h, runner)
    assert.equal((await rowOf(h, 106))?.agent?.postOffer, null)
    assert.equal((await postIt(h, id, postBody(sha))).status, 422)
    assert.deepEqual(postsOf(runner), [])
  } finally {
    await h.cleanup()
  }
})

test('a post whose fate gh cannot tell keeps its mark and is not offered again; one GitHub refused leaves the offer standing', async () => {
  const unknown = ['dial tcp 192.0.2.1:443: connection reset by peer', 'HTTP 502: Bad Gateway', 'HTTP 500: Internal Server Error', 'something gh has never said before']
  for (const writeError of unknown) {
    const h = await blockedHarness({ writeError })
    try {
      const { id, sha } = await blockedRun(h)
      const answer = await postIt(h, id, postBody(sha))
      assert.equal(answer.status, 502, writeError)
      assert.match(String(answer.body.error), /may have landed/, writeError)
      const agent = (await rowOf(h, 106))?.agent
      assert.equal(agent?.postOffer, null, writeError)
      assert.equal(agent?.text, 'Clean · post failed', writeError)
      assert.equal((await postIt(h, id, postBody(sha))).status, 422, writeError)
      assert.equal(postsOf(h.runner).length, 1, writeError)
    } finally {
      await h.cleanup()
    }
  }
  const refused = ['HTTP 422: Can not approve your own pull request', 'GraphQL: Could not resolve to a PullRequest (repository.pullRequest)', 'HTTP 401: Bad credentials', 'API rate limit exceeded (HTTP 403)']
  for (const writeError of refused) {
    const h = await blockedHarness({ writeError })
    try {
      const { id, sha } = await blockedRun(h)
      const answer = await postIt(h, id, postBody(sha))
      assert.equal(answer.status, 502, writeError)
      assert.doesNotMatch(String(answer.body.error), /may have landed/, writeError)
      assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null, writeError)
      const agent = (await rowOf(h, 106))?.agent
      assert.equal(agent?.postOffer?.runId, id, writeError)
      assert.equal(agent?.text, 'Clean · post not made', writeError)
    } finally {
      await h.cleanup()
    }
  }
})

// the post button (section 10, Posting): the stored report of an auto-review run that ran with --no-post, posted by the same server path as Post it

const otherSha = '0123456789abcdef0123456789abcdef01234567'

// an auto-review run of a PR that finished with its report on disk and posted nothing, as a run with --no-post does; reviewed names the commit the review read, which is the PR's head unless a test moves it
const storedRun = async (h: Harness, { number = 106, reviewed, result = {}, report, command = 'review-pr', status = 'done', posting = false }: { number?: number, reviewed?: string, result?: Record<string, unknown>, report?: string | null, command?: string, status?: 'done' | 'failed', posting?: boolean } = {}): Promise<{ id: number, sha: string, reviewed: string }> => {
  await filled(h)
  const { sha } = await listed(number)
  const read = reviewed ?? sha
  const reports = join(h.home, 'agents', 'output')
  await mkdir(reports, { recursive: true })
  if (report !== null) await writeFile(join(reports, `PR-${number}.md`), report ?? `# Review\n\nReviewed commit: \`fix/x\` @ \`${read.slice(0, 7)}\`\n\nNo actionable findings.\n`)
  const tick = h.server.cache.createTick(scenario.repo)
  const cwd = join(h.home, 'dev', 'orbit')
  // a run allowed to post carries no --no-post
  const request = { repo: scenario.repo, number, command, args: posting ? [String(number)] : [String(number), '--no-post'], label: 'Review' }
  const queued = h.server.launcher.queueScheduled(request, cwd, { tick: tick.id, reason: 'requested', headOid: read.slice(0, 7), posting })
  await h.server.launcher.startScheduled(queued.id, request, { args: request.args, posting }, async () => cwd)
  const child = h.launch.children.at(-1)!
  if (status === 'failed') {
    child.exit(1)
  } else {
    await child.result({
      schema: 'pit-crew/review-result@1', command, status: 'done', target: { repo: scenario.repo, pr: number }, reviewed: { kind: 'commit', sha: read }, verdict: 'clean', recommendation: command === 'review-dependabot' ? 'approve' : null,
      findings: [], ci: 'green', fixAttempts: 0, posted: null, notPostedReason: 'noPost', report: `~/agents/output/PR-${number}.md`, question: null, error: null, ...result,
    })
    child.exit(0)
  }
  await h.server.launcher.settled(queued.id)
  if (report !== null && status === 'done') await untilAsync(async () => h.server.reports.list(scenario.repo, number).some((row) => row.runId === queued.id))
  return { id: queued.id, sha, reviewed: read }
}

const storedBody = (number: number, sha: string, reviewed: string, form: string): Record<string, unknown> => ({ repo: scenario.repo, viewer: scenario.viewer, number, headSha: sha, reviewedSha: reviewed, form })

test('a --no-post auto-review run offers the post button on its row: the recommended form and Comment, the report, the login, and the CI state; finishing posts nothing', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await storedRun(h)
    const agent = (await rowOf(h, 106))?.agent
    assert.equal(agent?.status, 'done')
    assert.equal(agent?.postOffer, null)
    assert.equal(agent?.storedOffer?.runId, id)
    assert.deepEqual(agent?.storedOffer?.forms, ['approve', 'comment'])
    assert.equal(agent?.storedOffer?.reviewedSha, sha)
    assert.equal(agent?.storedOffer?.headSha, sha)
    assert.equal(agent?.storedOffer?.viewer, scenario.viewer)
    assert.equal(agent?.storedOffer?.ci, 'green')
    assert.equal(agent?.storedOffer?.reportPath, '~/agents/output/PR-106.md')
    assert.deepEqual(postsOf(h.runner), [])
  } finally {
    await h.cleanup()
  }
})

test('the post button posts the stored report once as the form clicked, with the worker\'s gh command on a private copy, and starts no review', async () => {
  const behavior: Behavior = { bodies: [] }
  const h = await blockedHarness(behavior)
  try {
    const { id, sha } = await storedRun(h)
    const runs = h.launch.children.length
    const answer = await postIt(h, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.posted, { form: 'approve', url: `https://github.com/${scenario.repo}/pull/106`, head: sha })
    const posts = postsOf(h.runner)
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0]?.args.slice(0, -1), ['pr', 'review', '106', '--repo', scenario.repo, '--approve', '--body-file'])
    assert.match(behavior.bodies?.[0]?.text ?? '', /No actionable findings/)
    assert.equal(behavior.bodies?.[0]?.mode, 0o600)
    const order = h.runner.calls.map((call) => call.args)
    const writeAt = order.findIndex((args) => args[0] === 'pr' && args[1] === 'review')
    assert.ok(order.slice(0, writeAt).some((args) => args[0] === 'api' && args[1] === 'user'), 'the account was confirmed first')
    assert.ok(order.slice(0, writeAt).some(isLiveRead) && order.slice(0, writeAt).some(isReviewsRead), 'the PR and its reviews were read live first')
    // no new review started, and the row now reads as any posted review does
    assert.equal(h.launch.children.length, runs)
    const agent = (await rowOf(h, 106))?.agent
    assert.equal(agent?.text, 'Approved')
    assert.equal(agent?.storedOffer, null)
    assert.deepEqual(agent?.result?.kind === 'review' && agent.result.posted, { form: 'approve', url: `https://github.com/${scenario.repo}/pull/106`, head: sha })
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt !== null, true)
    // the offer is gone and a second click posts nothing
    assert.equal((await postIt(h, id, storedBody(106, sha, sha, 'approve'))).status, 422)
    assert.equal(postsOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('Comment posts through gh pr comment, and Request Changes posts for a report that recommends it', async () => {
  const comment = await blockedHarness()
  try {
    const { id, sha } = await storedRun(comment)
    const answer = await postIt(comment, id, storedBody(106, sha, sha, 'comment'))
    assert.equal(answer.status, 200)
    assert.deepEqual(postsOf(comment.runner)[0]?.args.slice(0, -1), ['pr', 'comment', '106', '--repo', scenario.repo, '--body-file'])
  } finally {
    await comment.cleanup()
  }
  const changes = await blockedHarness()
  try {
    const { id, sha } = await storedRun(changes, { result: { verdict: 'changesRequested', findings: [{ priority: 'P1', summary: 'Retry loop never backs off', files: ['src/retry.ts'], file: 'src/retry.ts', line: 12, body: 'The retry loop sleeps a fixed second.' }] } })
    assert.deepEqual((await rowOf(changes, 106))?.agent?.storedOffer?.forms, ['requestChanges', 'comment'])
    assert.equal((await postIt(changes, id, storedBody(106, sha, sha, 'requestChanges'))).status, 200)
    assert.deepEqual(postsOf(changes.runner)[0]?.args.slice(0, -1), ['pr', 'review', '106', '--repo', scenario.repo, '--request-changes', '--body-file'])
  } finally {
    await changes.cleanup()
  }
})

test('a form the stored report does not offer posts nothing: Approve for a change request, and anything but Comment for a Dependabot hold', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await storedRun(h, { result: { verdict: 'changesRequested', findings: [{ priority: 'P1', summary: 'Retry loop never backs off', files: ['src/retry.ts'], file: 'src/retry.ts', line: 12, body: 'The retry loop sleeps a fixed second.' }] } })
    const refused = await postIt(h, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(refused.status, 409)
    assert.deepEqual(postsOf(h.runner), [])
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer?.runId, id)
  } finally {
    await h.cleanup()
  }
  const hold = await blockedHarness()
  try {
    const { id, sha } = await storedRun(hold, { number: 115, command: 'review-dependabot', result: { recommendation: 'hold' } })
    assert.deepEqual((await rowOf(hold, 115))?.agent?.storedOffer?.forms, ['comment'])
    assert.equal((await postIt(hold, id, { ...storedBody(115, sha, sha, 'approve') })).status, 409)
    assert.deepEqual(postsOf(hold.runner), [])
  } finally {
    await hold.cleanup()
  }
})

test('CI is shown and never a block: Approve posts with CI failed, and the offer says which', async () => {
  const h = await blockedHarness()
  try {
    // 115 has only canceled checks in the fixture, which the cache reads as failed
    const { id, sha } = await storedRun(h, { number: 115, command: 'review-dependabot' })
    const offer = (await rowOf(h, 115))?.agent?.storedOffer
    assert.equal(offer?.ci, 'failed')
    assert.deepEqual(offer?.forms, ['approve', 'comment'])
    assert.equal((await postIt(h, id, storedBody(115, sha, sha, 'approve'))).status, 200)
    assert.deepEqual(postsOf(h.runner)[0]?.args.slice(0, 7), ['pr', 'review', '115', '--repo', scenario.repo, '--approve', '--body-file'])
  } finally {
    await h.cleanup()
  }
  const pending = await blockedHarness()
  try {
    const { id, sha } = await storedRun(pending, { number: 112 })
    assert.equal((await rowOf(pending, 112))?.agent?.storedOffer?.ci, 'pending')
    assert.equal((await postIt(pending, id, storedBody(112, sha, sha, 'approve'))).status, 200)
  } finally {
    await pending.cleanup()
  }
})

test('a head that moved since the review: the offer carries both heads, and the post is bound to the current head the confirmation named and the reviewed one', async () => {
  const behavior: Behavior = { bodies: [] }
  const h = await blockedHarness(behavior)
  try {
    const { id, sha } = await storedRun(h, { reviewed: otherSha })
    const offer = (await rowOf(h, 106))?.agent?.storedOffer
    assert.equal(offer?.reviewedSha, otherSha)
    assert.equal(offer?.headSha, sha)
    // the head the confirmation named is not the cached head: nothing posts
    assert.equal((await postIt(h, id, storedBody(106, otherSha, otherSha, 'approve'))).status, 409)
    // the reviewed head it named is not the report's: nothing posts
    assert.equal((await postIt(h, id, storedBody(106, sha, sha, 'approve'))).status, 409)
    assert.deepEqual(postsOf(h.runner), [])
    const answer = await postIt(h, id, storedBody(106, sha, otherSha, 'approve'))
    assert.equal(answer.status, 200)
    assert.equal(postsOf(h.runner).length, 1)
    assert.match(behavior.bodies?.[0]?.text ?? '', /No actionable findings/)
  } finally {
    await h.cleanup()
  }
})

test('a head that moves after the confirmation, a report no longer stored as its run finished it, or a viewer who already reviewed the head posts nothing', async () => {
  const moved = await blockedHarness({ live: () => ({ head: { sha: otherSha } }) })
  try {
    const { id, sha } = await storedRun(moved)
    const answer = await postIt(moved, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /new commits/)
    assert.deepEqual(postsOf(moved.runner), [])
  } finally {
    await moved.cleanup()
  }
  const rewritten = await blockedHarness()
  try {
    const { id, sha } = await storedRun(rewritten)
    unstore(rewritten)
    await writeFile(join(rewritten.home, 'agents', 'output', 'PR-106.md'), reportText(sha, '- **P1**\n\n**[P1] A later run found this**'))
    const answer = await postIt(rewritten, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /the report run \d+ finished with .* is not stored in Pit View's database/)
    assert.deepEqual(postsOf(rewritten.runner), [])
  } finally {
    await rewritten.cleanup()
  }
  const behavior: Behavior = {}
  const reviewed = await blockedHarness(behavior)
  try {
    const { id, sha } = await storedRun(reviewed)
    // an owner who approved this head by hand since the cache was read
    behavior.reviews = `${scenario.viewer}\t${sha}\tAPPROVED\n`
    const answer = await postIt(reviewed, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /already reviewed/)
    assert.deepEqual(postsOf(reviewed.runner), [])
  } finally {
    await reviewed.cleanup()
  }
})

test('a post GitHub refuses leaves the report unposted and the button standing, and a post that may have landed takes it away', async () => {
  const refused = await blockedHarness({ writeError: 'HTTP 403: Resource not accessible' })
  try {
    const { id, sha } = await storedRun(refused)
    const answer = await postIt(refused, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 502)
    assert.equal(refused.server.cache.getRun(id)?.postAttemptedAt, null)
    const agent = (await rowOf(refused, 106))?.agent
    assert.equal(agent?.storedOffer?.runId, id)
    assert.equal(agent?.result?.kind === 'review' && agent.result.posted, null)
    assert.equal(agent?.result?.kind === 'review' && agent.result.notPostedReason, 'noPost')
  } finally {
    await refused.cleanup()
  }
  const unknown = await blockedHarness({ writeError: 'connection reset by peer' })
  try {
    const { id, sha } = await storedRun(unknown)
    assert.equal((await postIt(unknown, id, storedBody(106, sha, sha, 'approve'))).status, 502)
    assert.equal((await rowOf(unknown, 106))?.agent?.storedOffer, null)
  } finally {
    await unknown.cleanup()
  }
})

test('a wrong login posts nothing: the account check refuses before the write', async () => {
  const behavior: Behavior = {}
  const h = await blockedHarness(behavior)
  try {
    const { id, sha } = await storedRun(h)
    behavior.account = 'sam-tran'
    const answer = await postIt(h, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 422)
    assert.deepEqual(postsOf(h.runner), [])
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer?.runId, id)
  } finally {
    await h.cleanup()
  }
})

test('no stored report is offered, and none posts, for a posted run, a run that failed before writing a report, your own PR, a manual run, or an allowed-to-post run', async () => {
  const failedFirst = await blockedHarness()
  try {
    const { id, sha } = await storedRun(failedFirst, { status: 'failed' })
    assert.equal((await rowOf(failedFirst, 106))?.agent?.storedOffer, null)
    assert.equal((await postIt(failedFirst, id, storedBody(106, sha, sha, 'comment'))).status, 422)
    assert.deepEqual(postsOf(failedFirst.runner), [])
  } finally {
    await failedFirst.cleanup()
  }
  const own = await blockedHarness()
  try {
    const { id, sha } = await storedRun(own, { number: 104, result: { notPostedReason: 'ownPr' } })
    assert.equal((await rowOf(own, 104))?.agent?.storedOffer, null)
    assert.equal((await postIt(own, id, { ...storedBody(104, sha, sha, 'comment') })).status, 422)
    assert.deepEqual(postsOf(own.runner), [])
  } finally {
    await own.cleanup()
  }
  const posted = await blockedHarness()
  try {
    const { id, sha } = await storedRun(posted)
    assert.equal((await postIt(posted, id, storedBody(106, sha, sha, 'comment'))).status, 200)
    assert.equal((await postIt(posted, id, storedBody(106, sha, sha, 'comment'))).status, 422)
    assert.equal(postsOf(posted.runner).length, 1)
  } finally {
    await posted.cleanup()
  }
  // a blocked Post it run takes no reviewedSha, and a stored run takes no body without one
  const blocked = await blockedHarness()
  try {
    const { id, sha } = await blockedRun(blocked)
    assert.equal((await postIt(blocked, id, storedBody(106, sha, sha, 'approve'))).status, 422)
    assert.deepEqual(postsOf(blocked.runner), [])
  } finally {
    await blocked.cleanup()
  }
  const stored = await blockedHarness()
  try {
    const { id, sha } = await storedRun(stored)
    assert.equal((await postIt(stored, id, postBody(sha, 'approve'))).status, 422)
    assert.deepEqual(postsOf(stored.runner), [])
  } finally {
    await stored.cleanup()
  }
})

// a run allowed to post that posted nothing because CI had not finished or the head moved: its stored report reaches the same server path, with the same checks

// posting on for others' PRs, so a scheduled run of #106 starts with no --no-post
const postingHarness = async (behavior: Behavior = {}): Promise<Harness> => setup({ config: { ...withClone, autoReview: { ...defaultAutoReview(), post: { others: true, dependabot: false } } }, runner: ghWorld(behavior) })

test('a run allowed to post whose CI had not finished offers its stored report, and the click posts it once through the same path', async () => {
  const behavior: Behavior = { bodies: [] }
  const h = await postingHarness(behavior)
  try {
    const { id, sha } = await storedRun(h, { posting: true, result: { ci: 'pending', notPostedReason: 'ciPending' } })
    assert.deepEqual(h.server.cache.getRun(id)?.args, ['106'])
    const agent = (await rowOf(h, 106))?.agent
    assert.equal(agent?.text, 'Clean · not posted')
    assert.equal(agent?.postOffer, null)
    assert.equal(agent?.storedOffer?.runId, id)
    assert.deepEqual(agent?.storedOffer?.forms, ['approve', 'comment'])
    // finishing posted nothing; only the click does
    assert.deepEqual(postsOf(h.runner), [])
    const answer = await postIt(h, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 200)
    assert.equal(postsOf(h.runner).length, 1)
    assert.equal((await rowOf(h, 106))?.agent?.text, 'Approved')
    assert.equal((await postIt(h, id, storedBody(106, sha, sha, 'approve'))).status, 422)
    assert.equal(postsOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('a CI-pending or moved-head report posts the text its run finished with from the database, whatever the file says now, and nothing when that text is not stored', async () => {
  for (const reason of ['ciPending', 'headMoved']) {
    const behavior: Behavior = { bodies: [] }
    const h = await postingHarness(behavior)
    try {
      const { id, sha } = await storedRun(h, { posting: true, result: { notPostedReason: reason } })
      const own = await readFile(join(h.home, 'agents', 'output', 'PR-106.md'), 'utf8')
      await writeFile(join(h.home, 'agents', 'output', 'PR-106.md'), reportText(sha, '- **P1**\n\n**[P1] Text the run never wrote**'))
      assert.equal((await postIt(h, id, storedBody(106, sha, sha, 'approve'))).status, 200, reason)
      assert.equal(behavior.bodies?.[0]?.text, own, reason)
    } finally {
      await h.cleanup()
    }
    const gone = await postingHarness()
    try {
      const { id, sha } = await storedRun(gone, { posting: true, result: { notPostedReason: reason } })
      unstore(gone)
      await writeFile(join(gone.home, 'agents', 'output', 'PR-106.md'), reportText(sha, '- **P1**\n\n**[P1] Text the run never wrote**'))
      const answer = await postIt(gone, id, storedBody(106, sha, sha, 'approve'))
      assert.equal(answer.status, 422, reason)
      assert.match(String(answer.body.error), /is not stored in Pit View's database/, reason)
      assert.deepEqual(postsOf(gone.runner), [], reason)
    } finally {
      await gone.cleanup()
    }
  }
})

test('a report whose head moved posts only as the review of the commit it read, once the owner confirms the moved head; a click that names the head now as reviewed posts nothing', async () => {
  const h = await postingHarness()
  try {
    const { id, sha } = await storedRun(h, { posting: true, reviewed: otherSha, result: { notPostedReason: 'headMoved' } })
    const offer = (await rowOf(h, 106))?.agent?.storedOffer
    assert.equal(offer?.reviewedSha, otherSha)
    assert.equal(offer?.headSha, sha)
    // claiming the report reviewed the head now is refused, with no gh call
    const claimed = await postIt(h, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(claimed.status, 409)
    assert.match(String(claimed.body.error), /this report reviewed 0123456, not/)
    assert.deepEqual(postsOf(h.runner), [])
    const answer = await postIt(h, id, storedBody(106, sha, otherSha, 'approve'))
    assert.equal(answer.status, 200)
    assert.equal(postsOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('a CI-pending report on your own PR, or behind a refused post, is offered nothing and posts nothing', async () => {
  const own = await postingHarness()
  try {
    const { id, sha } = await storedRun(own, { number: 104, posting: true, result: { notPostedReason: 'ciPending' } })
    assert.equal((await rowOf(own, 104))?.agent?.storedOffer, null)
    assert.equal((await postIt(own, id, storedBody(104, sha, sha, 'comment'))).status, 422)
    assert.deepEqual(postsOf(own.runner), [])
  } finally {
    await own.cleanup()
  }
  const blocked = await postingHarness()
  try {
    const { id, sha } = await storedRun(blocked, { posting: true, result: { notPostedReason: 'postBlocked' } })
    assert.equal((await rowOf(blocked, 106))?.agent?.storedOffer, null)
    assert.equal((await postIt(blocked, id, storedBody(106, sha, sha, 'comment'))).status, 422)
    assert.deepEqual(postsOf(blocked.runner), [])
  } finally {
    await blocked.cleanup()
  }
})

test('the post button\'s request holds the same origin and token rules as Post it, and a malformed reviewedSha is a 400', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await storedRun(h)
    const body = storedBody(106, sha, sha, 'approve')
    const noToken = await fetch(`${h.base}/api/runs/${id}/post`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: h.base }, body: JSON.stringify(body) })
    assert.equal(noToken.status, 403)
    const wrongToken = await postIt(h, id, body, { 'X-Pit-View-Token': 'nope' })
    assert.equal(wrongToken.status, 403)
    const noOrigin = await fetch(`${h.base}/api/runs/${id}/post`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pit-View-Token': h.server.token }, body: JSON.stringify(body) })
    assert.equal(noOrigin.status, 403)
    const foreign = await postIt(h, id, body, { Origin: 'http://evil.example' })
    assert.equal(foreign.status, 403)
    for (const bad of ['abc', 7, '', null, otherSha.toUpperCase().slice(0, 39)]) {
      assert.equal((await postIt(h, id, { ...body, reviewedSha: bad })).status, 400, String(bad))
    }
    assert.equal((await postIt(h, id, { ...body, extra: 1 })).status, 400)
    assert.deepEqual(postsOf(h.runner), [])
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer?.runId, id)
  } finally {
    await h.cleanup()
  }
})

// a stale confirmation (section 10, Posting, Which buttons show): the server derives the offer again from the PR's runs (its latest run, and for a stored report the earlier run it falls back to), and a run that is not it posts nothing and makes no gh call

const notLatest = /no longer the latest for this PR; nothing was posted/

// a newer run of the PR, started and left running with no result and no report written yet
const newerRun = async (h: Harness, { number = 106, command = 'review-pr' }: { number?: number, command?: string } = {}): Promise<{ id: number, finish: (text: string, patch?: Record<string, unknown>) => Promise<void> }> => {
  const tick = h.server.cache.createTick(scenario.repo)
  const cwd = join(h.home, 'dev', 'orbit')
  const request = { repo: scenario.repo, number, command, args: [String(number), '--no-post'], label: 'Review' }
  const queued = h.server.launcher.queueScheduled(request, cwd, { tick: tick.id, reason: 'requested', headOid: 'abcdef0', posting: false })
  await h.server.launcher.startScheduled(queued.id, request, { args: request.args, posting: false }, async () => cwd)
  const child = h.launch.children.at(-1)!
  return {
    id: queued.id,
    finish: async (text, patch = {}) => {
      await writeFile(join(h.home, 'agents', 'output', `PR-${number}.md`), text)
      const { sha } = await listed(number)
      await child.result({
        schema: 'pit-crew/review-result@1', command, status: 'done', target: { repo: scenario.repo, pr: number }, reviewed: { kind: 'commit', sha }, verdict: 'clean', recommendation: null,
        findings: [], ci: 'green', fixAttempts: 0, posted: null, notPostedReason: 'noPost', report: `~/agents/output/PR-${number}.md`, question: null, error: null, ...patch,
      })
      child.exit(0)
      await h.server.launcher.settled(queued.id)
    },
  }
}

test('a newer run that has started leaves the older run\'s stored report unposted, with no gh call, while its report is still on disk', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await storedRun(h)
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer?.runId, id)
    const newer = await newerRun(h)
    // the drawer's offer is gone, and the server agrees
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer, null)
    const before = h.runner.calls.length
    const answer = await postIt(h, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 409)
    assert.match(String(answer.body.error), notLatest)
    assert.equal(h.runner.calls.length, before, 'no gh call of any kind')
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null)
    // the newer run has no report to post either
    assert.equal((await postIt(h, newer.id, storedBody(106, sha, sha, 'approve'))).status, 422)
    assert.deepEqual(postsOf(h.runner), [])
  } finally {
    await h.cleanup()
  }
})

test('a newer run that finished with a different report: only the newer run posts, and the older one is refused before any gh call', async () => {
  const behavior: Behavior = { bodies: [] }
  const h = await blockedHarness(behavior)
  try {
    const { id, sha } = await storedRun(h)
    const newer = await newerRun(h)
    await newer.finish(`# Review\n\nReviewed commit: \`fix/x\` @ \`${sha.slice(0, 7)}\`\n\nA different report.\n`)
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer?.runId, newer.id)
    const before = h.runner.calls.length
    const old = await postIt(h, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(old.status, 409)
    assert.match(String(old.body.error), notLatest)
    assert.equal(h.runner.calls.length, before)
    const answer = await postIt(h, newer.id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 200)
    assert.equal(postsOf(h.runner).length, 1)
    assert.match(behavior.bodies?.[0]?.text ?? '', /A different report/)
  } finally {
    await h.cleanup()
  }
})

test('a run already posted by another tab or click is refused the second time with no second gh call', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await storedRun(h)
    assert.equal((await postIt(h, id, storedBody(106, sha, sha, 'comment'))).status, 200)
    const before = h.runner.calls.length
    const again = await postIt(h, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(again.status, 422)
    assert.equal(h.runner.calls.length, before)
    assert.equal(postsOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('stack coverage that began after the confirmation was shown refuses the layer\'s stored report with no gh call', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await storedRun(h, { number: 111 })
    assert.equal((await rowOf(h, 111))?.agent?.storedOffer?.runId, id)
    // a stack review started from the top layer covers 111
    await newerRun(h, { number: 112, command: 'review-stack' })
    const agent = (await rowOf(h, 111))?.agent
    assert.equal(agent?.stackRun?.from, 112)
    assert.equal(agent?.storedOffer, null)
    const before = h.runner.calls.length
    const answer = await postIt(h, id, { repo: scenario.repo, viewer: scenario.viewer, number: 111, headSha: sha, reviewedSha: sha, form: 'approve' })
    assert.equal(answer.status, 409)
    assert.match(String(answer.body.error), notLatest)
    assert.equal(h.runner.calls.length, before)
  } finally {
    await h.cleanup()
  }
})

test('a blocked post is judged the same way: a newer run of the PR takes Post it away from the older run', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await blockedRun(h)
    assert.equal((await rowOf(h, 106))?.agent?.postOffer?.runId, id)
    await newerRun(h)
    assert.equal((await rowOf(h, 106))?.agent?.postOffer, null)
    const before = h.runner.calls.length
    const answer = await postIt(h, id, postBody(sha, 'approve'))
    assert.equal(answer.status, 409)
    assert.match(String(answer.body.error), notLatest)
    assert.equal(h.runner.calls.length, before)
  } finally {
    await h.cleanup()
  }
})

test('a viewer changed since the confirmation, or a head that moved again after it, posts nothing; the server needs the confirmed head to be the head, and the offer then names the new one', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await storedRun(h, { reviewed: otherSha })
    const before = h.runner.calls.length
    const viewer = await postIt(h, id, { ...storedBody(106, sha, otherSha, 'approve'), viewer: 'someone-else' })
    assert.equal(viewer.status, 409)
    assert.match(String(viewer.body.error), /the viewer is now/)
    assert.equal(h.runner.calls.length, before)
    // the confirmation named a head that is no longer the PR's: nothing is written, and the message says the button asks again
    const moved = await postIt(h, id, storedBody(106, otherSha, otherSha, 'approve'))
    assert.equal(moved.status, 409)
    assert.match(String(moved.body.error), /has new commits since the confirmation was shown; nothing was posted\. The post button will ask again/)
    assert.deepEqual(postsOf(h.runner), [])
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer?.headSha, sha)
  } finally {
    await h.cleanup()
  }
})

test('a PR that closed or merged since the confirmation posts nothing', async () => {
  for (const live of [{ state: 'closed' }, { state: 'closed', merged: true }]) {
    const h = await blockedHarness({ live: () => live })
    try {
      const { id, sha } = await storedRun(h)
      const answer = await postIt(h, id, storedBody(106, sha, sha, 'approve'))
      assert.equal(answer.status, 422)
      assert.match(String(answer.body.error), /no longer open/)
      assert.deepEqual(postsOf(h.runner), [])
    } finally {
      await h.cleanup()
    }
  }
})

// a post in flight and run admission (section 8, Launching runs, A post in flight): from before the post's first asynchronous step until its write has settled and been recorded, the launcher admits no run of that PR and no stack run covering it, and the post derives its offer once more with nothing awaited between that check and the mark that precedes the write

const inFlightRefusal = /A post for this PR is in flight/

type PostKind = { name: string, prepare: (h: Harness) => Promise<{ id: number, sha: string, body: Record<string, unknown> }> }

const postKinds: PostKind[] = [
  { name: 'the post button', prepare: async (h) => { const run = await storedRun(h); return { id: run.id, sha: run.sha, body: storedBody(106, run.sha, run.sha, 'approve') } } },
  { name: 'Post it', prepare: async (h) => { const run = await blockedRun(h); return { id: run.id, sha: run.sha, body: postBody(run.sha) } } },
]

// the steps of a post that a fake gh can hold open; the report read and the private copy come before the first of them and are covered by the same hold, which is taken in the synchronous block ahead of both
const postSteps: { name: string, matches: (args: string[]) => boolean }[] = [
  { name: 'the first gh call, after the report was read and copied', matches: () => true },
  { name: 'the account verification', matches: (args) => args[0] === 'api' && args[1] === 'user' },
  { name: 'the live read of the PR', matches: isLiveRead },
  { name: 'the live read of the reviews', matches: isReviewsRead },
  { name: 'the write itself', matches: isWrite },
]

const startDefault = async (h: Harness, number = 106): Promise<{ status: number, body: Record<string, unknown> }> => {
  const response = await fetch(`${h.base}/api/prs/${number}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: h.base, 'X-Pit-View-Token': h.server.token },
    body: JSON.stringify({ kind: 'default', runner: 'claude', repo: scenario.repo, viewer: scenario.viewer }),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

const attempt = async (work: () => Promise<unknown> | unknown): Promise<{ error: unknown }> => {
  try {
    await work()
    return { error: null }
  } catch (error) {
    return { error }
  }
}

const scheduledRequest = (number: number, command = 'review-pr') => ({ repo: scenario.repo, number, command, args: [String(number), '--no-post'], label: 'Review' })

for (const kind of postKinds) {
  for (const step of postSteps) {
    test(`${kind.name}: a newer run asked for at ${step.name} is refused, never both starting and posting the old report`, async () => {
      const behavior: Behavior = { bodies: [] }
      const h = await blockedHarness(behavior)
      try {
        const { id, body } = await kind.prepare(h)
        const intruders: { start?: { status: number, body: Record<string, unknown> }, scheduled?: { error: unknown } } = {}
        let armed = true
        behavior.onCall = async (args) => {
          if (!armed || !step.matches(args)) return
          armed = false
          intruders.start = await startDefault(h)
          intruders.scheduled = await attempt(() => h.server.launcher.queueScheduled(scheduledRequest(106), join(h.home, 'dev', 'orbit'), { tick: h.server.cache.createTick(scenario.repo).id, reason: 'requested', headOid: 'abcdef0', posting: false }))
        }
        const answer = await postIt(h, id, body)
        assert.equal(armed, false, 'the step was reached')
        assert.equal(intruders.start?.status, 409)
        assert.match(String(intruders.start?.body.error), inFlightRefusal)
        assert.ok(intruders.scheduled?.error instanceof LaunchError && intruders.scheduled.error.code === 'busy', 'a queued row is refused too')
        assert.equal(answer.status, 200)
        assert.equal(postsOf(h.runner).length, 1)
        assert.match(behavior.bodies?.[0]?.text ?? '', /No actionable findings/)
        // nothing newer was admitted while the post was in flight
        assert.equal(h.server.cache.latestRuns(scenario.repo).get(106)?.id, id)
        assert.equal(h.server.posts.holds(scenario.repo, 106), false)
      } finally {
        await h.cleanup()
      }
    })
  }

  test(`${kind.name}: a start already past its checks when the post begins is refused where it would make its row, and the post goes on`, async () => {
    const behavior: Behavior = { bodies: [] }
    const h = await blockedHarness(behavior)
    let releaseWrite: () => void = () => {}
    let posting: Promise<unknown> | undefined
    try {
      const { id, body } = await kind.prepare(h)
      // the start's own identity check is held; it has passed the launcher's first test and has no row yet
      let releaseStart: () => void = () => {}
      const startHeld = new Promise<void>((resolve) => { releaseStart = resolve })
      let startReached: () => void = () => {}
      const reached = new Promise<void>((resolve) => { startReached = resolve })
      const writeHeld = new Promise<void>((resolve) => { releaseWrite = resolve })
      let writeReached: () => void = () => {}
      const writing = new Promise<void>((resolve) => { writeReached = resolve })
      let startsHeld = true
      behavior.onCall = async (args) => {
        if (startsHeld && args[0] === 'api' && args[1] === 'user') {
          startsHeld = false
          startReached()
          await startHeld
        } else if (isWrite(args)) {
          writeReached()
          await writeHeld
        }
      }
      const starting = startDefault(h)
      await reached
      posting = postIt(h, id, body)
      await writing
      releaseStart()
      const start = await starting
      assert.equal(start.status, 409)
      assert.match(String(start.body.error), inFlightRefusal)
      assert.equal(h.server.cache.latestRuns(scenario.repo).get(106)?.id, id)
      releaseWrite()
      assert.equal(((await posting) as { status: number }).status, 200)
      assert.equal(postsOf(h.runner).length, 1)
      // the hold is gone, and the same start now goes through
      assert.equal((await startDefault(h)).status, 200)
    } finally {
      releaseWrite()
      await posting?.catch(() => {})
      await h.cleanup()
    }
  })

  test(`${kind.name}: a newer run that got in by a path that bypassed the hold is caught by the last check, which makes no write and no mark`, async () => {
    const behavior: Behavior = {}
    const h = await blockedHarness(behavior)
    try {
      const { id, body } = await kind.prepare(h)
      let armed = true
      behavior.onCall = async (args) => {
        if (!armed || !isReviewsRead(args)) return
        armed = false
        // straight into the cache, as no launcher path does
        const { id: _id, dir: _dir, steps: _steps, resolvedByHand: _resolved, firstNote: _first, reportHash: _hash, postAttemptedAt: _attempted, ...rest } = h.server.cache.getRun(id)!
        h.server.cache.createRun({ ...rest, status: 'running', result: null, finishedAt: null, note: null }, (n) => `~/runs/${n}`)
      }
      const answer = await postIt(h, id, body)
      assert.equal(armed, false)
      assert.equal(answer.status, 409)
      assert.match(String(answer.body.error), notLatest)
      assert.deepEqual(postsOf(h.runner), [])
      assert.equal(writesOf(h.runner).length, 0)
      assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null)
      assert.equal(h.server.posts.holds(scenario.repo, 106), false)
    } finally {
      await h.cleanup()
    }
  })

  test(`${kind.name}: the hold clears after a success, a refusal, and a failure, so a start goes through each time`, async () => {
    // a success
    const done = await blockedHarness()
    try {
      const { id, body } = await kind.prepare(done)
      assert.equal((await postIt(done, id, body)).status, 200)
      assert.equal(done.server.posts.holds(scenario.repo, 106), false)
      assert.equal((await startDefault(done)).status, 200)
    } finally {
      await done.cleanup()
    }
    // a refusal after the hold was taken: the report is not stored as its run finished it
    const refused = await blockedHarness()
    try {
      const { id, body } = await kind.prepare(refused)
      unstore(refused)
      await writeFile(reportOf(refused), '# Review\n\nChanged on disk.\n')
      assert.equal((await postIt(refused, id, body)).status, 422)
      assert.equal(refused.server.posts.holds(scenario.repo, 106), false)
      assert.equal((await startDefault(refused)).status, 200)
    } finally {
      await refused.cleanup()
    }
    // a failure of the write itself
    const failing = await blockedHarness({ writeError: 'HTTP 502: bad gateway' })
    try {
      const { id, body } = await kind.prepare(failing)
      assert.equal((await postIt(failing, id, body)).status, 502)
      assert.equal(failing.server.posts.holds(scenario.repo, 106), false)
      assert.equal((await startDefault(failing)).status, 200)
    } finally {
      await failing.cleanup()
    }
  })

  test(`${kind.name}: two posts for one PR at once make one gh write, and the second is refused without a gh call`, async () => {
    const behavior: Behavior = {}
    const h = await blockedHarness(behavior)
    let releaseWrite: () => void = () => {}
    let first: Promise<unknown> | undefined
    try {
      const { id, body } = await kind.prepare(h)
      const writeHeld = new Promise<void>((resolve) => { releaseWrite = resolve })
      let writeReached: () => void = () => {}
      const writing = new Promise<void>((resolve) => { writeReached = resolve })
      behavior.onCall = async (args) => {
        if (!isWrite(args)) return
        writeReached()
        await writeHeld
      }
      first = postIt(h, id, body)
      await writing
      const before = h.runner.calls.length
      const second = await postIt(h, id, body)
      assert.equal(second.status, 409)
      assert.equal(h.runner.calls.length, before, 'no gh call for the second')
      releaseWrite()
      assert.equal(((await first) as { status: number }).status, 200)
      assert.equal(postsOf(h.runner).length, 1)
    } finally {
      releaseWrite()
      await first?.catch(() => {})
      await h.cleanup()
    }
  })
}

test('a post in flight for a layer refuses a stack run covering it and a stack run started from another layer of the stack, and not a start for an unrelated PR', async () => {
  const h = await blockedHarness()
  try {
    await storedRun(h, { number: 111 })
    const release = h.server.posts.hold(scenario.repo, 111)
    assert.notEqual(release, null)
    const stack = await attempt(() => h.server.launcher.start(scheduledRequest(112, 'review-stack')))
    assert.ok(stack.error instanceof LaunchError && stack.error.code === 'busy')
    assert.match((stack.error as Error).message, /A post for a PR in this stack is in flight/)
    const other = await startDefault(h, 106)
    assert.equal(other.status, 200, 'an unrelated PR is not held')
    release!()
    const after = await attempt(() => h.server.launcher.start(scheduledRequest(112, 'review-stack')))
    assert.equal(after.error, null)
  } finally {
    await h.cleanup()
  }
})

test('a second hold on a PR is refused while the first stands, and a release clears it once', async () => {
  const h = await blockedHarness()
  try {
    const first = h.server.posts.hold(scenario.repo, 106)
    assert.notEqual(first, null)
    assert.equal(h.server.posts.hold(scenario.repo, 106), null)
    assert.equal(h.server.posts.holds(scenario.repo, 106), true)
    first!()
    first!()
    assert.equal(h.server.posts.holds(scenario.repo, 106), false)
    const again = h.server.posts.hold(scenario.repo, 106)
    assert.notEqual(again, null)
    // a release from the earlier hold must not clear this one
    first!()
    assert.equal(h.server.posts.holds(scenario.repo, 106), true)
    again!()
  } finally {
    await h.cleanup()
  }
})

test('a queued scheduler row whose start is refused for a post in flight stays queued, spawns nothing, and starts when the post has settled', async () => {
  const h = await blockedHarness()
  try {
    await filled(h)
    const cwd = join(h.home, 'dev', 'orbit')
    const request = scheduledRequest(106)
    const tick = h.server.cache.createTick(scenario.repo)
    const queued = h.server.launcher.queueScheduled(request, cwd, { tick: tick.id, reason: 'requested', headOid: 'abcdef0', posting: false })
    const children = h.launch.children.length
    let prepared = 0
    const prepare = async (): Promise<string> => {
      prepared += 1
      return cwd
    }
    const release = h.server.posts.hold(scenario.repo, 106)!
    const refused = await h.server.launcher.startScheduled(queued.id, request, { args: request.args, posting: false }, prepare)
    assert.equal(refused?.status, 'queued')
    assert.equal(prepared, 0, 'no worktree was made')
    assert.equal(h.launch.children.length, children, 'nothing was spawned')
    // asked again while the post stands, it waits again; nothing loops by itself
    assert.equal((await h.server.launcher.startScheduled(queued.id, request, { args: request.args, posting: false }, prepare))?.status, 'queued')
    assert.equal(prepared, 0)
    release()
    const started = await h.server.launcher.startScheduled(queued.id, request, { args: request.args, posting: false }, prepare)
    assert.equal(started?.status, 'running')
    assert.equal(prepared, 1)
    assert.equal(h.launch.children.length, children + 1)
  } finally {
    await h.cleanup()
  }
})

// the post's deadlines (section 8, Launching runs, A post in flight): a gh that does not answer cannot hold a PR for good. A step before the write that times out is a plain failure and the report stays postable; the write that times out has an unknown outcome and is treated as one

const quickDeadlines = { readMs: 150, writeMs: 300 }
const readTimedOut = /GitHub did not answer in time; nothing was posted/
const writeTimedOut = /The post to GitHub timed out and may or may not have gone through\. Check the pull request before posting again\./
const never = (): Promise<never> => new Promise<never>(() => {})

// the post as the page sends it, but a server that never answers fails the test instead of hanging it
const postBounded = async (h: Harness, id: number, body: unknown): Promise<{ status: number, body: Record<string, unknown> }> => {
  const response = await fetch(`${h.base}/api/runs/${id}/post`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: h.base, 'X-Pit-View-Token': h.server.token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

const deadlineHarness = async (behavior: Behavior): Promise<Harness> => setup({ config: withClone, runner: ghWorld(behavior), deadlines: quickDeadlines })

const readHangs = postSteps.filter((step) => ['the account verification', 'the live read of the PR', 'the live read of the reviews'].includes(step.name))
const writeHang = postSteps.find((step) => step.name === 'the write itself')!

// holds the first gh call that matches for good, or until late is released
const hangAt = (h: Harness, behavior: Behavior, matches: (args: string[]) => boolean, late?: Promise<void>): { hung: () => Call | undefined } => {
  let armed = true
  let call: Call | undefined
  behavior.onCall = async (args) => {
    if (!armed || !matches(args)) return
    armed = false
    call = h.runner.calls.findLast((entry) => entry.args === args)
    await (late ?? never())
  }
  return { hung: () => call }
}

test('the deadlines are named, the read shorter than the write, at the values the design gives', () => {
  assert.equal(postReadDeadlineMs, 30_000)
  assert.equal(postWriteDeadlineMs, 60_000)
  assert.ok(postReadDeadlineMs < postWriteDeadlineMs)
})

for (const kind of postKinds) {
  for (const step of readHangs) {
    test(`${kind.name}: gh not answering ${step.name} is a plain failure after the deadline: the child is told to stop, nothing is written, the hold is released, and the report posts on the next try`, async () => {
      const behavior: Behavior = { bodies: [] }
      const h = await deadlineHarness(behavior)
      try {
        const { id, body } = await kind.prepare(h)
        const hang = hangAt(h, behavior, step.matches)
        const started = Date.now()
        const answer = await postBounded(h, id, body)
        assert.equal(answer.status, 502)
        assert.match(String(answer.body.error), readTimedOut)
        assert.doesNotMatch(String(answer.body.error), /may have/)
        assert.ok(Date.now() - started < 3000)
        assert.equal(hang.hung()?.options?.signal?.aborted, true, 'the runner was told to stop the child')
        assert.equal(postsOf(h.runner).length, 0)
        assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null, 'no mark: the failure is a definite one')
        assert.equal(h.server.posts.holds(scenario.repo, 106), false)
        if (kind.name === 'Post it') assert.equal((await rowOf(h, 106))?.agent?.postOffer?.runId, id)
        // the same report posts on the next try, once
        const again = await postBounded(h, id, body)
        assert.equal(again.status, 200)
        assert.equal(postsOf(h.runner).length, 1)
        assert.match(behavior.bodies?.[0]?.text ?? '', /No actionable findings/)
        // and the hold is clear: a review of the PR can start
        assert.equal((await startDefault(h)).status, 200)
      } finally {
        await h.cleanup()
      }
    })

    test(`${kind.name}: ${step.name} answering after its timeout calls nothing, records nothing, and says nothing more`, async () => {
      const behavior: Behavior = { bodies: [] }
      const h = await deadlineHarness(behavior)
      try {
        const { id, body } = await kind.prepare(h)
        let release: () => void = () => {}
        const late = new Promise<void>((resolve) => { release = resolve })
        hangAt(h, behavior, step.matches, late)
        const answer = await postBounded(h, id, body)
        assert.equal(answer.status, 502)
        const before = { calls: h.runner.calls.length, logs: [...h.logs], run: JSON.stringify(h.server.cache.getRun(id)) }
        release()
        await delay(400)
        assert.equal(h.runner.calls.length, before.calls, 'no gh call after the late answer')
        assert.deepEqual(h.logs, before.logs, 'no second message')
        assert.equal(JSON.stringify(h.server.cache.getRun(id)), before.run, 'no late write of state')
        assert.equal(postsOf(h.runner).length, 0)
        assert.equal(h.server.posts.holds(scenario.repo, 106), false)
      } finally {
        await h.cleanup()
      }
    })
  }

  test(`${kind.name}: the write not answering is an unknown outcome: the child is told to stop, the guard is released, the offer is withdrawn, and a click again is refused with no gh call`, async () => {
    const behavior: Behavior = { bodies: [] }
    const h = await deadlineHarness(behavior)
    try {
      const { id, body } = await kind.prepare(h)
      const hang = hangAt(h, behavior, writeHang.matches)
      const answer = await postBounded(h, id, body)
      assert.equal(answer.status, 502)
      assert.match(String(answer.body.error), writeTimedOut)
      assert.equal(hang.hung()?.options?.signal?.aborted, true, 'the runner was told to stop the child')
      assert.equal(postsOf(h.runner).length, 1, 'the write was spawned once')
      assert.notEqual(h.server.cache.getRun(id)?.postAttemptedAt, null, 'the mark stays: a blind retry could post twice')
      assert.equal(h.server.posts.holds(scenario.repo, 106), false)
      const agent = (await rowOf(h, 106))?.agent
      assert.equal(agent?.postOffer, null)
      assert.equal(agent?.text, kind.name === 'Post it' ? 'Clean · post failed' : agent?.text)
      const calls = h.runner.calls.length
      const retry = await postBounded(h, id, body)
      assert.equal(retry.status, 422)
      assert.match(String(retry.body.error), /already begun its post/)
      assert.equal(h.runner.calls.length, calls, 'the retry made no gh call')
      // the guard is clear, so a review of the PR is not held
      assert.equal((await startDefault(h)).status, 200)
    } finally {
      await h.cleanup()
    }
  })

  test(`${kind.name}: a write answering after its timeout records nothing and says nothing more, even when it posted`, async () => {
    const behavior: Behavior = { bodies: [], postOutput: 'https://example.invalid/comment/1' }
    const h = await deadlineHarness(behavior)
    try {
      const { id, body } = await kind.prepare(h)
      let release: () => void = () => {}
      const late = new Promise<void>((resolve) => { release = resolve })
      hangAt(h, behavior, writeHang.matches, late)
      const answer = await postBounded(h, id, body)
      assert.equal(answer.status, 502)
      const before = { calls: h.runner.calls.length, logs: [...h.logs], run: JSON.stringify(h.server.cache.getRun(id)) }
      release()
      await delay(400)
      assert.equal(h.runner.calls.length, before.calls)
      assert.deepEqual(h.logs, before.logs, 'no "posted" line and no second failure')
      assert.equal(JSON.stringify(h.server.cache.getRun(id)), before.run, 'recordPost was not called')
      assert.equal(h.server.posts.holds(scenario.repo, 106), false)
    } finally {
      await h.cleanup()
    }
  })
}

// the post's local file steps under their deadline (section 8, Launching runs, The post's deadlines): the report read, the private copy, and its removal each get fileMs, so a file system that never answers cannot hold the PR. The seam holds one step open on its next call, for good or until the test lets it go on, and otherwise does what the real file system does; nothing here sleeps

type FileStep = keyof PostFiles

// lets the steps' callbacks and any timers already due run, without waiting on the clock
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

const fileSeam = (): { files: PostFiles, hold: (step: FileStep, late?: Promise<void>) => void, done: () => Promise<void>, removed: string[] } => {
  let held: { step: FileStep, late: Promise<void> | undefined } | null = null
  // every step the seam was asked for that can still finish, so a test can wait for the late work and whatever it led to
  const pending = new Set<Promise<unknown>>()
  const removed: string[] = []
  const take = <T>(step: FileStep, real: () => Promise<T>): Promise<T> => {
    const work = held?.step !== step ? real() : held.late === undefined ? never() : held.late.then(real)
    if (held?.step === step) {
      const forever = held.late === undefined
      held = null
      if (forever) return work
    }
    const tracked = work.catch(() => {})
    pending.add(tracked)
    void tracked.then(() => pending.delete(tracked))
    return work
  }
  // waits until no step is left in flight, including a step that late work started
  const done = async (): Promise<void> => {
    while (pending.size > 0) {
      await Promise.all(pending)
      await settle()
    }
  }
  return {
    files: {
      readReport: (read) => take('readReport', () => realPostFiles.readReport(read)),
      makeCopy: (temp, text) => take('makeCopy', () => realPostFiles.makeCopy(temp, text)),
      removeCopy: (folder) => take('removeCopy', async () => {
        await realPostFiles.removeCopy(folder)
        removed.push(folder)
      }),
    },
    hold: (step, late) => { held = { step, late } },
    done,
    removed,
  }
}

const quickFileDeadlines: PostDeadlines = { ...quickDeadlines, fileMs: 100 }
const fileHarness = async (behavior: Behavior, files: PostFiles): Promise<Harness> => setup({ config: withClone, runner: ghWorld(behavior), deadlines: quickFileDeadlines, files })

// what a post leaves of the PR's mark and its record, to compare before and after late work
const markOf = (h: Harness, id: number): string => JSON.stringify({ pr: h.server.cache.unresolvedPostMark(scenario.repo, 106), run: h.server.cache.getRun(id)?.postAttemptedAt ?? null, record: [...(h.server.cache.postRecords(scenario.repo).get(106)?.heads ?? [])] })

const beforeGh: { step: FileStep, name: string, refused: RegExp }[] = [
  { step: 'readReport', name: 'the report read', refused: /the saved report ~\/agents\/output\/PR-106\.md could not be read within 0 seconds; nothing was posted/ },
  { step: 'makeCopy', name: 'the private copy', refused: /cannot make a private copy of ~\/agents\/output\/PR-106\.md within 0 seconds; nothing was posted/ },
]

test('the file steps\' deadline is named, at the value the design gives', () => {
  assert.equal(postFileDeadlineMs, 30_000)
})

for (const kind of postKinds) {
  for (const step of beforeGh) {
    test(`${kind.name}: ${step.name} never finishing ends the post plainly after the deadline: no gh call, no mark, the hold released, and the report posts on the next try`, async () => {
      const behavior: Behavior = { bodies: [] }
      const seam = fileSeam()
      const h = await fileHarness(behavior, seam.files)
      try {
        const { id, body } = await kind.prepare(h)
        const calls = h.runner.calls.length
        const marks = markOf(h, id)
        seam.hold(step.step)
        const answer = await postBounded(h, id, body)
        assert.equal(answer.status, 422)
        assert.match(String(answer.body.error), step.refused)
        assert.doesNotMatch(String(answer.body.error), /may have/)
        assert.equal(h.runner.calls.length, calls, 'gh was asked nothing')
        assert.equal(markOf(h, id), marks, 'no mark: nothing was posted')
        assert.equal(h.server.posts.holds(scenario.repo, 106), false)
        if (kind.name === 'Post it') assert.equal((await rowOf(h, 106))?.agent?.postOffer?.runId, id)
        // the same report posts on the next try, once
        const again = await postBounded(h, id, body)
        assert.equal(again.status, 200)
        assert.equal(postsOf(h.runner).length, 1)
        assert.match(behavior.bodies?.[0]?.text ?? '', /No actionable findings/)
        // and the hold is clear: a review of the PR can start
        assert.equal((await startDefault(h)).status, 200)
      } finally {
        await h.cleanup()
      }
    })

    test(`${kind.name}: ${step.name} finishing after its deadline leads to no gh call, sets no mark, and says nothing more`, async () => {
      const behavior: Behavior = { bodies: [] }
      const seam = fileSeam()
      const h = await fileHarness(behavior, seam.files)
      try {
        const { id, body } = await kind.prepare(h)
        const calls = h.runner.calls.length
        const marks = markOf(h, id)
        let release: () => void = () => {}
        seam.hold(step.step, new Promise<void>((resolve) => { release = resolve }))
        const answer = await postBounded(h, id, body)
        assert.equal(answer.status, 422)
        const logs = [...h.logs]
        release()
        await seam.done()
        assert.equal(h.runner.calls.length, calls, 'no gh call after the late step')
        assert.equal(postsOf(h.runner).length, 0)
        assert.equal(markOf(h, id), marks, 'the late step set no mark')
        assert.deepEqual(h.logs, logs, 'no second message')
        assert.equal(h.server.posts.holds(scenario.repo, 106), false)
        // a private copy made late is removed once it exists, so nothing of it is left behind
        if (step.step === 'makeCopy') assert.equal(seam.removed.length, 1)
      } finally {
        await h.cleanup()
      }
    })
  }

  test(`${kind.name}: the removal of the private copy never finishing releases the hold anyway, the post stands as posted, and the log names the copy left behind`, async () => {
    const behavior: Behavior = { bodies: [] }
    const seam = fileSeam()
    const h = await fileHarness(behavior, seam.files)
    try {
      const { id, body } = await kind.prepare(h)
      seam.hold('removeCopy')
      const answer = await postBounded(h, id, body)
      assert.equal(answer.status, 200)
      assert.equal(postsOf(h.runner).length, 1)
      const copy = behavior.bodies?.[0]?.path ?? ''
      const left = h.logs.find((line) => line.includes('was not removed within 0 seconds'))
      assert.ok(left?.includes(join(copy, '..')), 'the log names the folder left behind')
      assert.equal(h.server.posts.holds(scenario.repo, 106), false)
      assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), null, 'the post is on record, not of unknown outcome')
      assert.ok(h.server.cache.postRecords(scenario.repo).get(106)?.heads.size)
      assert.equal((await startDefault(h)).status, 200)
      await rm(join(copy, '..'), { recursive: true, force: true })
    } finally {
      await h.cleanup()
    }
  })

  test(`${kind.name}: the removal of the private copy timing out after GitHub refused the write still releases the hold and takes off only the post's own mark`, async () => {
    const behavior: Behavior = { bodies: [], writeError: 'HTTP 422: Unprocessable Entity' }
    const seam = fileSeam()
    const h = await fileHarness(behavior, seam.files)
    try {
      const { id, body } = await kind.prepare(h)
      seam.hold('removeCopy')
      const answer = await postBounded(h, id, body)
      assert.equal(answer.status, 502)
      assert.equal(postsOf(h.runner).length, 1)
      assert.equal(h.server.posts.holds(scenario.repo, 106), false)
      assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), null, 'GitHub refused, so the mark is off')
      assert.equal(h.server.cache.getRun(id)?.postAttemptedAt ?? null, null)
      assert.ok(h.logs.some((line) => line.includes('was not removed within 0 seconds')))
      await rm(join(behavior.bodies?.[0]?.path ?? '', '..'), { recursive: true, force: true })
    } finally {
      await h.cleanup()
    }
  })

  test(`${kind.name}: the removal finishing after its deadline neither sets nor clears the mark, records nothing, and says nothing more`, async () => {
    const behavior: Behavior = { bodies: [] }
    const seam = fileSeam()
    const h = await fileHarness(behavior, seam.files)
    try {
      const { id, body } = await kind.prepare(h)
      let release: () => void = () => {}
      seam.hold('removeCopy', new Promise<void>((resolve) => { release = resolve }))
      assert.equal((await postBounded(h, id, body)).status, 200)
      const before = { calls: h.runner.calls.length, logs: [...h.logs], run: JSON.stringify(h.server.cache.getRun(id)), marks: markOf(h, id) }
      release()
      await seam.done()
      assert.equal(seam.removed.length, 1, 'the late removal did remove the copy')
      assert.equal(h.runner.calls.length, before.calls)
      assert.deepEqual(h.logs, before.logs)
      assert.equal(JSON.stringify(h.server.cache.getRun(id)), before.run)
      assert.equal(markOf(h, id), before.marks)
      assert.equal(h.server.posts.holds(scenario.repo, 106), false)
    } finally {
      await h.cleanup()
    }
  })
}

// the fate of a post whose outcome is unknown (section 8, Launching runs, The post's deadlines): every view of the run says the post failed and may have landed, whichever reason the result carried, and a run with no mark still reads as not posted

const runsOf = async (h: Harness): Promise<RunView[]> => await (await fetch(`${h.base}/api/prs/106/runs`)).json() as RunView[]

for (const kind of postKinds) {
  test(`${kind.name}: after a write that timed out, the cell, the run view, and the drawer all say the post failed and none says not posted`, async () => {
    const behavior: Behavior = { bodies: [] }
    const h = await deadlineHarness(behavior)
    try {
      const { id, body } = await kind.prepare(h)
      hangAt(h, behavior, writeHang.matches)
      assert.equal((await postBounded(h, id, body)).status, 502)
      const row = (await rowOf(h, 106))!
      const agent = row.agent!
      assert.equal(agent.text, 'Clean · post failed')
      assert.equal(doneTone(agent as never), 'amber')
      assert.equal(agent.result?.kind === 'review' && agent.result.notPostedReason, 'ghFailed')
      assert.equal(agent.posted, false)
      const runs = await runsOf(h)
      const run = runs.find((entry) => entry.id === id)!
      assert.equal(run.result?.schema === 'pit-crew/review-result@1' && run.result.notPostedReason, 'ghFailed')
      if (kind.name === 'the post button') assert.equal(autoRunRows(runs).find((entry) => entry.id === id)?.posted, 'Post failed')
      const model = JSON.stringify(drawerModel({ row, open: true, runs: { state: 'ready', items: runs }, reports: { state: 'ready', items: [] }, confirm: null }))
      assert.match(model, /unknown: the post failed and may have landed/)
      assert.doesNotMatch(model, /not posted|Not posted|told not to post|set to not post/)
      assert.doesNotMatch(JSON.stringify(agent), /not posted/)
    } finally {
      await h.cleanup()
    }
  })
}

test('a stored report with no mark still reads as not posted and keeps its post buttons', async () => {
  const h = await deadlineHarness({ bodies: [] })
  try {
    const { id } = await storedRun(h)
    const agent = (await rowOf(h, 106))!.agent!
    assert.equal(agent.text, 'Clean · not posted')
    assert.equal(agent.result?.kind === 'review' && agent.result.notPostedReason, 'noPost')
    assert.equal(agent.storedOffer?.runId, id)
    assert.equal(autoRunRows(await runsOf(h)).find((entry) => entry.id === id)?.posted, 'Not posted: set to not post')
  } finally {
    await h.cleanup()
  }
})

test('a stored report whose mark is set is not offered again and reads as a post that failed', async () => {
  const h = await deadlineHarness({ bodies: [] })
  try {
    const { id } = await storedRun(h)
    h.server.cache.updateRun(id, { postAttemptedAt: '2026-10-26T14:04:00Z' })
    const agent = (await rowOf(h, 106))!.agent!
    assert.equal(agent.storedOffer, null)
    assert.equal(agent.text, 'Clean · post failed')
  } finally {
    await h.cleanup()
  }
})

// an auto-review whose own post GitHub refused (section 10, Posting, Which buttons show): ghFailed with no mark from Pit View, so its stored report gets the post button through the same path; with the mark on, the post's fate is unknown and nothing is offered

const refusedResult = { verdict: 'changesRequested', findings: [{ priority: 'P1', summary: 'Retry loop never backs off', files: ['src/retry.ts'], file: 'src/retry.ts', line: 12, body: 'The retry loop sleeps a fixed second.' }], notPostedReason: 'ghFailed', error: 'gh pr review --request-changes failed: GraphQL: Something went wrong while executing your query' }

test('an auto-review whose own post GitHub refused offers its stored report, and the click posts it once: a second click and a restart post nothing', async () => {
  const runner = ghWorld({ bodies: [] })
  let h = await setup({ config: { ...withClone, autoReview: { ...defaultAutoReview(), post: { others: true, dependabot: false } } }, runner })
  try {
    const { id, sha } = await storedRun(h, { posting: true, result: refusedResult })
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null)
    const row = (await rowOf(h, 106))!
    const agent = row.agent!
    assert.equal(agent.text, 'Changes requested · post failed')
    assert.equal(agent.postOffer, null)
    assert.equal(agent.storedOffer?.runId, id)
    assert.deepEqual(agent.storedOffer?.forms, ['requestChanges', 'comment'])
    // the drawer says the post failed and the report was not posted, never that it may have landed or that posting is off
    const runs = await runsOf(h)
    assert.equal(autoRunRows(runs).find((entry) => entry.id === id)?.posted, 'Post failed: the report was not posted')
    const model = JSON.stringify(drawerModel({ row, open: true, runs: { state: 'ready', items: runs }, reports: { state: 'ready', items: [] }, confirm: null }))
    assert.match(model, /nothing: the post failed and the report was not posted/)
    assert.doesNotMatch(model, /may have landed|set to not post|told not to post/)
    // finishing posted nothing; only the click does
    assert.deepEqual(postsOf(runner), [])
    const answer = await postIt(h, id, storedBody(106, sha, sha, 'requestChanges'))
    assert.equal(answer.status, 200)
    assert.equal(postsOf(runner).length, 1)
    const after = (await rowOf(h, 106))!.agent!
    assert.equal(after.text, 'Changes requested')
    assert.equal(after.storedOffer, null)
    assert.equal((await postIt(h, id, storedBody(106, sha, sha, 'requestChanges'))).status, 422)
    assert.equal((await postIt(h, id, storedBody(106, sha, sha, 'comment'))).status, 422)
    h = await restart(h, runner)
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer, null)
    assert.equal((await postIt(h, id, storedBody(106, sha, sha, 'comment'))).status, 422)
    assert.equal(postsOf(runner).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('two clicks on a refused post\'s report at once post it once', async () => {
  let open: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  const h = await setup({ config: { ...withClone, autoReview: { ...defaultAutoReview(), post: { others: true, dependabot: false } } }, runner: ghWorld({ gate }) })
  try {
    const { id, sha } = await storedRun(h, { posting: true, result: refusedResult })
    const first = postIt(h, id, storedBody(106, sha, sha, 'requestChanges'))
    await until(() => h.runner.calls.some((call) => call.args[0] === 'pr' && call.args[1] === 'review'))
    // a second tab's click while the first waits on GitHub
    const second = await postIt(h, id, storedBody(106, sha, sha, 'requestChanges'))
    assert.equal(second.status, 409)
    open()
    assert.equal((await first).status, 200)
    assert.equal(postsOf(h.runner).length, 1)
  } finally {
    open()
    await h.cleanup()
  }
})

test('a refused post\'s report whose mark is on offers nothing, refuses the click with no gh call, and reads as a post that may have landed', async () => {
  const h = await setup({ config: { ...withClone, autoReview: { ...defaultAutoReview(), post: { others: true, dependabot: false } } }, runner: ghWorld({ bodies: [] }) })
  try {
    const { id, sha } = await storedRun(h, { posting: true, result: refusedResult })
    h.server.cache.updateRun(id, { postAttemptedAt: '2026-10-26T14:04:00Z' })
    const row = (await rowOf(h, 106))!
    const agent = row.agent!
    assert.equal(agent.storedOffer, null)
    assert.equal(agent.postOffer, null)
    assert.equal(agent.text, 'Changes requested · post failed')
    assert.equal(agent.result?.kind === 'review' && agent.result.postRefused, undefined)
    const answer = await postIt(h, id, storedBody(106, sha, sha, 'requestChanges'))
    assert.equal(answer.status, 422)
    assert.deepEqual(postsOf(h.runner), [])
    const runs = await runsOf(h)
    assert.equal(autoRunRows(runs).find((entry) => entry.id === id)?.posted, 'Post failed')
    const model = JSON.stringify(drawerModel({ row, open: true, runs: { state: 'ready', items: runs }, reports: { state: 'ready', items: [] }, confirm: null }))
    assert.match(model, /unknown: the post failed and may have landed/)
    assert.doesNotMatch(model, /the report was not posted/)
  } finally {
    await h.cleanup()
  }
})

test('an auto-review whose own post failed with an unknown outcome (timeout, network error, 5xx, or no error) offers nothing, refuses the click with no gh call, and reads as a post that may have landed', async () => {
  for (const error of [
    'gh pr comment 106 failed: context deadline exceeded',
    'gh pr review 106 --request-changes failed: request timed out',
    'gh pr review failed: HTTP 502: Bad Gateway',
    'gh pr review failed: GraphQL: HTTP 500: Internal Server Error',
    'gh pr review failed: GraphQL: unexpected EOF',
    'gh pr review failed: rate limit check failed: request timed out',
    'the post did not go through',
    null,
  ]) {
    const h = await setup({ config: { ...withClone, autoReview: { ...defaultAutoReview(), post: { others: true, dependabot: false } } }, runner: ghWorld({ bodies: [] }) })
    try {
      const { id, sha } = await storedRun(h, { posting: true, result: { ...refusedResult, error } })
      assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null, String(error))
      const row = (await rowOf(h, 106))!
      const agent = row.agent!
      assert.equal(agent.storedOffer, null, String(error))
      assert.equal(agent.postOffer, null, String(error))
      assert.equal(agent.text, 'Changes requested · post failed', String(error))
      assert.equal(agent.result?.kind === 'review' && agent.result.postRefused, undefined, String(error))
      const answer = await postIt(h, id, storedBody(106, sha, sha, 'requestChanges'))
      assert.equal(answer.status, 422, String(error))
      assert.deepEqual(postsOf(h.runner), [], String(error))
      const runs = await runsOf(h)
      assert.equal(runs.find((entry) => entry.id === id)?.postRefused, undefined, String(error))
      assert.equal(autoRunRows(runs).find((entry) => entry.id === id)?.posted, 'Post failed', String(error))
      const model = JSON.stringify(drawerModel({ row, open: true, runs: { state: 'ready', items: runs }, reports: { state: 'ready', items: [] }, confirm: null }))
      assert.match(model, /unknown: the post failed and may have landed/, String(error))
      assert.doesNotMatch(model, /the report was not posted/, String(error))
    } finally {
      await h.cleanup()
    }
  }
})

test('a refused post\'s report posted from Pit View keeps its button when GitHub refuses again, and loses it when the post may have landed', async () => {
  const refused = await setup({ config: withClone, runner: ghWorld({ writeError: 'HTTP 403: Resource not accessible' }) })
  try {
    const { id, sha } = await storedRun(refused, { posting: true, result: refusedResult })
    assert.equal((await postIt(refused, id, storedBody(106, sha, sha, 'requestChanges'))).status, 502)
    assert.equal(refused.server.cache.getRun(id)?.postAttemptedAt, null)
    assert.equal((await rowOf(refused, 106))?.agent?.storedOffer?.runId, id)
  } finally {
    await refused.cleanup()
  }
  const unknown = await setup({ config: withClone, runner: ghWorld({ writeError: 'connection reset by peer' }) })
  try {
    const { id, sha } = await storedRun(unknown, { posting: true, result: refusedResult })
    assert.equal((await postIt(unknown, id, storedBody(106, sha, sha, 'requestChanges'))).status, 502)
    assert.notEqual(unknown.server.cache.getRun(id)?.postAttemptedAt, null)
    const agent = (await rowOf(unknown, 106))?.agent
    assert.equal(agent?.storedOffer, null)
    assert.equal(agent?.text, 'Changes requested · post failed')
    assert.equal((await postIt(unknown, id, storedBody(106, sha, sha, 'requestChanges'))).status, 422)
    assert.equal(postsOf(unknown.runner).length, 1)
  } finally {
    await unknown.cleanup()
  }
})

// a stopped run over a stored report (section 10, Posting, Which buttons show): the offer falls back to the newest earlier run that finished with a result, and the server judges a click by the same derivation

// a manual review of the PR started over the stored report and stopped before it wrote anything
const stoppedOver = async (h: Harness, number = 106): Promise<number> => {
  const newer = await newerRun(h, { number })
  h.server.launcher.stop(newer.id)
  await h.server.launcher.settled(newer.id)
  assert.equal(h.server.cache.getRun(newer.id)?.status, 'stopped')
  return newer.id
}

test('a manual review stopped over an auto-review\'s stored report leaves the post buttons on that report, and a click on the shown button posts it', async () => {
  const behavior: Behavior = { bodies: [] }
  const h = await blockedHarness(behavior)
  try {
    const { id, sha } = await storedRun(h)
    const stopped = await stoppedOver(h)
    const agent = (await rowOf(h, 106))?.agent
    assert.equal(agent?.runId, stopped)
    assert.equal(agent?.status, 'stopped')
    assert.equal(agent?.storedOffer?.runId, id)
    assert.deepEqual(agent?.storedOffer?.forms, ['approve', 'comment'])
    assert.equal(agent?.storedOffer?.reviewedSha, sha)
    const answer = await postIt(h, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 200)
    assert.equal(postsOf(h.runner).length, 1)
    assert.match(behavior.bodies?.[0]?.text ?? '', /No actionable findings/)
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt === null, false)
  } finally {
    await h.cleanup()
  }
})

test('with the report fallen back to, a click bound to the stopped run, to an old head, or to another commit is refused and posts nothing', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await storedRun(h)
    const stopped = await stoppedOver(h)
    // the stopped run has nothing to post, and the stored report on offer is the earlier run's, so a click naming the stopped run is stale
    assert.equal((await postIt(h, stopped, storedBody(106, sha, sha, 'approve'))).status, 409)
    // a confirmation shown for a head the PR no longer has
    const old = await postIt(h, id, storedBody(106, otherSha, sha, 'approve'))
    assert.equal(old.status, 409)
    // a button for a commit the report did not review
    const wrong = await postIt(h, id, storedBody(106, sha, otherSha, 'approve'))
    assert.equal(wrong.status, 409)
    // the stale head asks for a refresh of the PR, which reads and writes nothing on it
    assert.deepEqual(postsOf(h.runner), [])
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null)
  } finally {
    await h.cleanup()
  }
})

test('a newer run that is running offers nothing and refuses the earlier report; once it stops the offer and the post come back', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await storedRun(h)
    const newer = await newerRun(h)
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer, null)
    const refused = await postIt(h, id, storedBody(106, sha, sha, 'comment'))
    assert.equal(refused.status, 409)
    assert.match(String(refused.body.error), notLatest)
    assert.deepEqual(postsOf(h.runner), [])
    h.server.launcher.stop(newer.id)
    await h.server.launcher.settled(newer.id)
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer?.runId, id)
    assert.equal((await postIt(h, id, storedBody(106, sha, sha, 'comment'))).status, 200)
  } finally {
    await h.cleanup()
  }
})

test('when the newer run finishes with a result its own offer replaces the earlier report, which is then refused', async () => {
  const h = await blockedHarness()
  try {
    const { id, sha } = await storedRun(h)
    // the earlier report is on offer through the stopped run first, so it is the fallback that the newer result then replaces
    await stoppedOver(h)
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer?.runId, id)
    const newer = await newerRun(h)
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer, null)
    await newer.finish(`# Review\n\nReviewed commit: \`fix/x\` @ \`${sha.slice(0, 7)}\`\n\nAnother report.\n`)
    assert.equal((await rowOf(h, 106))?.agent?.storedOffer?.runId, newer.id)
    assert.equal((await postIt(h, id, storedBody(106, sha, sha, 'approve'))).status, 409)
    assert.deepEqual(postsOf(h.runner), [])
  } finally {
    await h.cleanup()
  }
})

test('the report fallen back to is refused when the text its run finished with is not stored, and its offer is gone when the viewer has reviewed the head', async () => {
  const changed = await blockedHarness()
  try {
    const { id, sha } = await storedRun(changed)
    await stoppedOver(changed)
    unstore(changed)
    await writeFile(join(changed.home, 'agents', 'output', 'PR-106.md'), `# Review\n\nReviewed commit: \`fix/x\` @ \`${sha.slice(0, 7)}\`\n\nEdited since.\n`)
    const answer = await postIt(changed, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /is not stored in Pit View's database/)
    assert.deepEqual(postsOf(changed.runner), [])
  } finally {
    await changed.cleanup()
  }
  const behavior: Behavior = {}
  const reviewed = await blockedHarness(behavior)
  try {
    const { id, sha } = await storedRun(reviewed)
    await stoppedOver(reviewed)
    assert.equal((await rowOf(reviewed, 106))?.agent?.storedOffer?.runId, id)
    behavior.reviews = `${scenario.viewer}\t${sha}\tAPPROVED\n`
    const answer = await postIt(reviewed, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 422)
    assert.deepEqual(postsOf(reviewed.runner), [])
  } finally {
    await reviewed.cleanup()
  }
})

// the check before any post of a review in tandem (section 8 of DESIGN.md, Launching runs, Tandem): degraded state and unaccepted records stay non-overridable, while reportRefused is offered by Post it and the post button, and term or structural hits use the second-click override
const recordInText = (tandem as { recordInText?: (report: string, record?: ConsolidationRecord | null) => string | null }).recordInText ?? (() => assert.fail('recordInText is not exported'))
test('a review in tandem whose automatic post ended reportRefused is offered Post it (and storedOffer when scheduled), and a second click overrides a vendor hit and posts', async () => {
  const h = await blockedHarness()
  try {
    const sha = (await listed(106)).sha
    const report = reportAt(sha, 'No actionable findings. Compared against Claude docs.')
    const { id } = await tandemRun(h, { result: { notPostedReason: 'reportRefused' }, report })
    const agent = (await rowOf(h, 106))?.agent
    assert.equal(agent?.status, 'done')
    assert.equal(agent?.postOffer?.runId, id)
    // first click shows the hit and its context
    const first = await postIt(h, id, postBody(sha))
    assert.equal(first.status, 422)
    assert.deepEqual((first.body.hits as { term: string }[]).map((hit) => hit.term), ['claude'])
    assert.equal(first.body.reportHash, reportHash(report))
    assert.deepEqual(postsOf(h.runner), [])
    // second click on the same hit set and hash posts
    const second = await postIt(h, id, { ...postBody(sha), allow: overrideOf(first.body) })
    assert.equal(second.status, 200, JSON.stringify(second.body))
    assert.equal(postsOf(h.runner).length, 1)
  } finally {
    await h.cleanup()
  }
  const scheduled = await blockedHarness()
  try {
    const sha = (await listed(106)).sha
    const report = reportAt(sha, 'No actionable findings. Several degraded paths were traced to their readers.')
    const { id } = await tandemRun(scheduled, { scheduled: true, result: { notPostedReason: 'reportRefused' }, report })
    const offer = (await rowOf(scheduled, 106))?.agent?.storedOffer
    assert.equal(offer?.runId, id)
    const answer = await postIt(scheduled, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    assert.equal(postsOf(scheduled.runner).length, 1)
  } finally {
    await scheduled.cleanup()
  }
})

test('a review in tandem whose checked post a permission check refused gets Post it, and the click posts ordinary degraded-path prose cleanly', async () => {
  const bodies: { path: string, text: string, mode: number }[] = []
  const h = await blockedHarness({ bodies })
  try {
    const sha = (await listed(106)).sha
    const report = reportAt(sha, 'No actionable findings. Several degraded paths were traced to their readers.')
    const { id } = await tandemRun(h, { report })
    assert.equal((await rowOf(h, 106))?.agent?.postOffer?.runId, id)
    const answer = await postIt(h, id, postBody(sha))
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    assert.equal(postsOf(h.runner).length, 1)
    assert.deepEqual(bodies.map((body) => body.text), [report])
    const posted = bodies[0]!.text
    assert.deepEqual(namesInText({ registry: [...builtInRegistry] }, posted), [])
    assert.equal(recordInText(posted, tandemConductor(sha).checked as ConsolidationRecord), null)
  } finally {
    await h.cleanup()
  }
})

test('Post it on a review in tandem keeps degraded state and unaccepted records non-overridable, while term and structural hits are overridable on the second click', async () => {
  const hardCases: { name: string, conductor: (sha: string) => Record<string, unknown> | null, why: RegExp }[] = [
    { name: 'degraded', conductor: (sha) => tandemConductor(sha, { degraded: true }), why: /a reviewer is missing/ },
    { name: 'a record with a problem', conductor: (sha) => tandemConductor(sha, { problems: ['Reviewer 2\'s P1 "Retry loop never backs off" is not in the record.'] }), why: /did not pass Pit View's check/ },
    { name: 'no record', conductor: (sha) => tandemConductor(sha, { checked: null }), why: /no consolidation record Pit View accepted/ },
    { name: 'no conductor.json', conductor: () => null, why: /cannot read what its conductor left/ },
  ]
  for (const each of hardCases) {
    const h = await blockedHarness()
    try {
      const sha = (await listed(106)).sha
      const report = reportAt(sha, 'No actionable findings.')
      const { id } = await tandemRun(h, { report, conductor: each.conductor(sha) })
      const answer = await postIt(h, id, postBody(sha))
      assert.equal(answer.status, 422, each.name)
      assert.match(String(answer.body.error), /is a review in tandem's, and the check before any post refuses it/, each.name)
      assert.match(String(answer.body.error), each.why, each.name)
      assert.match(String(answer.body.error), /a second click does not post it/, each.name)
      const again = await postIt(h, id, { ...postBody(sha), allow: { terms: ['claude'], reportHash: reportHash(report) } })
      assert.equal(again.status, 422, each.name)
      assert.deepEqual(postsOf(h.runner), [], each.name)
      assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null, each.name)
    } finally {
      await h.cleanup()
    }
  }
  // structural record leaks (reviewer label or verbatim schema) trigger the overridable confirmation on tandem Post it
  for (const [label, body, expectedTerm] of [
    ['a reviewer label', 'No actionable findings. Reviewer 2 raised a point that does not hold.', 'reviewer 2'],
    ['the record schema', 'No actionable findings. Schema pit-view/consolidation@1 leaked.', 'pit-view/consolidation@1'],
  ] as const) {
    const h = await blockedHarness()
    try {
      const sha = (await listed(106)).sha
      const report = reportAt(sha, body)
      const { id } = await tandemRun(h, { report })
      const first = await postIt(h, id, postBody(sha))
      assert.equal(first.status, 422, label)
      assert.deepEqual((first.body.hits as { term: string }[]).map((hit) => hit.term), [expectedTerm], label)
      assert.deepEqual(postsOf(h.runner), [], label)
      const second = await postIt(h, id, { ...postBody(sha), allow: overrideOf(first.body) })
      assert.equal(second.status, 200, label)
      assert.equal(postsOf(h.runner).length, 1, label)
    } finally {
      await h.cleanup()
    }
  }
})

test('the post button on a scheduled review in tandem\'s stored report runs the same check: a clean one posts exactly the checked report, and one whose record did not pass is refused', async () => {
  const bodies: { path: string, text: string, mode: number }[] = []
  const h = await blockedHarness({ bodies })
  try {
    const sha = (await listed(106)).sha
    const report = reportAt(sha, 'No actionable findings. The retry loop waits before each attempt.')
    const { id } = await tandemRun(h, { report, scheduled: true })
    const offer = (await rowOf(h, 106))?.agent?.storedOffer
    assert.equal(offer?.runId, id)
    const answer = await postIt(h, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    assert.deepEqual(bodies.map((body) => body.text), [report])
    assert.deepEqual(namesInText({ registry: [...builtInRegistry] }, bodies[0]!.text), [])
    assert.equal(recordInText(bodies[0]!.text, tandemConductor(sha).checked as ConsolidationRecord), null)
  } finally {
    await h.cleanup()
  }
  const refused = await blockedHarness()
  try {
    const sha = (await listed(106)).sha
    const { id } = await tandemRun(refused, { scheduled: true, conductor: tandemConductor(sha, { problems: ['Reviewer 2\'s P1 "Retry loop never backs off" is not in the record.'] }) })
    const answer = await postIt(refused, id, storedBody(106, sha, sha, 'approve'))
    assert.equal(answer.status, 422)
    assert.match(String(answer.body.error), /the check before any post refuses it \(the consolidation record did not pass Pit View's check\)/)
    assert.deepEqual(postsOf(refused.runner), [])
  } finally {
    await refused.cleanup()
  }
})

// Resolve P3s (section 8 of DESIGN.md, Resolve P3s): an agent session through the launcher, never a gh write of its own. #102 is the viewer's and approved in the fixture; the reviews below, with their bodies, are invented

const p3Head = '59182cb810178c584908c630852a3b9a4005f422'
const p3Body = [
  'Reviewed commit: `docs/local-setup` @ `59182cb`',
  '',
  '## Summary',
  '',
  '- **P3**',
  '  - Setup guide names a flag twice (docs/setup.md)',
  '',
  '## Findings',
  '',
  '**[P3] The setup guide names the seed flag twice**',
  '',
  'An invented explanation.',
  '',
  '**[P3] The invented port check misses the empty case**',
  '',
  'Another invented explanation.',
].join('\n')
const p3Findings = ['The setup guide names the seed flag twice', 'The invented port check misses the empty case']
const p3Review = (body: string, over: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ databaseId: 7102, author: { login: 'sam-tran' }, state: 'APPROVED', submittedAt: '2026-10-26T08:45:10Z', commit: { oid: p3Head }, body, ...over })
const p3World = (reviews: Record<string, unknown>[], comments: Record<string, unknown>[] = [], extra: Behavior = {}): FakeRunner => ghWorld({
  ...extra,
  edit: (node) => {
    if (node.number !== 102) return
    node.submittedReviews = { totalCount: reviews.length, nodes: reviews }
    node.comments = { totalCount: comments.length, nodes: comments }
  },
})
const p3Request = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ action: 'resolveP3', viewer: scenario.viewer, headSha: p3Head, base: 'main', branch: 'docs/local-setup-p3', findings: p3Findings, ...over })

test('an approved PR of yours whose latest review names P3s offers them, and Resolve P3s starts fix-pr on a new branch with the configured runner, handing it the findings', async () => {
  const h = await setup({ config: { ...withClone, agent: { runner: 'codex', claudeModel: 'sonnet' } }, runner: p3World([p3Review(p3Body)]) })
  try {
    await filled(h)
    const row = await rowOf(h, 102) as OpenRow & { p3: { findings: string[], branch: string, base: string, reviewer: string, prompt: string } | null }
    assert.deepEqual([row.p3?.findings, row.p3?.branch, row.p3?.base, row.p3?.reviewer], [p3Findings, 'docs/local-setup-p3', 'main', 'sam-tran'])
    // no comment or review body reaches the view: only the findings read from it
    assert.doesNotMatch(JSON.stringify(row), /An invented explanation/)
    const started = await act(h, 102, p3Request())
    assert.equal(started.status, 200, JSON.stringify(started.body))
    const run = started.body.run as { command: string, args: string[], runner: string, label: string, status: string }
    assert.deepEqual([started.body.number, started.body.action, started.body.started], [102, 'resolveP3', true])
    // what the approved PR was when it was asked for is on record, which a retry on the other provider is held to
    const work = new DatabaseSync(join(h.home, '.local', 'state', 'pit-view', 'work.sqlite'), { readOnly: true })
    const recorded = work.prepare('SELECT repo, pr_number, head_sha, base, viewer FROM run_starts').all().map((entry) => ({ ...entry }))
    work.close()
    assert.deepEqual(recorded, [{ repo: scenario.repo, pr_number: 102, head_sha: p3Head, base: 'main', viewer: scenario.viewer }])
    assert.deepEqual([run.command, run.args, run.runner, run.label, run.status], ['fix-pr', ['102', `--head=${p3Head}`, '--new-pr=docs/local-setup-p3', '--new-pr-base=main', '--extra-instructions'], 'codex', 'Resolve P3s', 'running'])
    const child = h.launch.children[0]!
    assert.equal(child.request.command, 'codex')
    assert.match(child.request.args.at(-1)!, new RegExp(`^\\$fix-pr 102 --head=${p3Head} --new-pr=docs/local-setup-p3 --new-pr-base=main --extra-instructions --emit-json=\\S+\n\nNote: `))
    const handed = await readFile(join(child.runDir, 'extra-instructions.txt'), 'utf8')
    assert.match(handed, /^The P3 findings from sam-tran's approving review of #102, https:\/\/github\.com\/octo-example\/orbit\/pull\/102#pullrequestreview-7102:\n\n1\. The setup guide names the seed flag twice\n2\. The invented port check misses the empty case\n$/)
    // Pit View itself writes nothing to GitHub, and a second start while the run is in flight starts nothing
    assert.equal(writesOf(h.runner).length, 0)
    assert.equal((await act(h, 102, p3Request())).status, 409)
    assert.equal(h.launch.children.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('Resolve P3s needs the same-origin Origin header and the token, and starts nothing without either', async () => {
  const h = await setup({ config: withClone, runner: p3World([p3Review(p3Body)]) })
  try {
    await filled(h)
    const noOrigin = await fetch(`${h.base}/api/prs/102/actions`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pit-View-Token': h.server.token }, body: JSON.stringify(withRepo(p3Request())) })
    assert.equal(noOrigin.status, 403)
    assert.equal((await act(h, 102, p3Request(), { 'X-Pit-View-Token': 'wrong' })).status, 403)
    assert.equal((await act(h, 102, p3Request(), { Origin: 'https://elsewhere.example' })).status, 403)
    assert.equal(h.launch.children.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('Resolve P3s is bound to the head, base, branch, and findings the confirmation showed, and is refused on a PR that makes no offer', async () => {
  const h = await setup({ config: withClone, runner: p3World([p3Review(p3Body)]) })
  try {
    await filled(h)
    for (const [over, words] of [
      [{ findings: ['Something else'] }, /the P3 findings its latest review or comment names have changed/],
      [{ headSha: 'b'.repeat(40) }, /it has new commits/],
      [{ branch: 'docs/other-p3' }, /its new branch would now be docs\/local-setup-p3/],
      [{ base: 'release' }, /the primary branch is now main, not release/],
    ] as const) {
      const refused = await act(h, 102, p3Request(over))
      assert.equal(refused.status, 409, JSON.stringify(over))
      assert.match(String(refused.body.error), words)
    }
    // the viewer's PR with changes requested, and someone else's PR, make no offer
    assert.equal((await rowOf(h, 101) as OpenRow & { p3?: unknown }).p3, null)
    const notApproved = await act(h, 101, p3Request())
    assert.equal(notApproved.status, 422)
    assert.match(String(notApproved.body.error), /offers no P3s to resolve/)
    assert.equal((await rowOf(h, 106) as OpenRow & { p3?: unknown }).p3, undefined)
    assert.equal((await act(h, 106, p3Request())).status, 422)
    // the request must carry the whole binding
    assert.equal((await act(h, 102, p3Request({ findings: [] }))).status, 400)
    assert.equal((await act(h, 102, p3Request({ branch: undefined }))).status, 400)
    assert.equal(h.launch.children.length, 0)
  } finally {
    await h.cleanup()
  }
})

// Pit View's own post of a review in tandem's checked report (section 8 of DESIGN.md, Launching runs, Tandem, and section 1's posting rule): a conductor whose check passed on a run that may post hands the report on, as runTandem leaves it (conductor.json, the copy at post/body.md with post-check.json, the post step started with the conductor's note, and a result with no post and no reason), and Pit View posts it once the run settles, whatever runner the consolidator ran on
const handedRun = async (h: Harness, { report, copy, conductor, result = {} }: { report?: string, copy?: string, conductor?: Record<string, unknown> | null, result?: Record<string, unknown> } = {}): Promise<{ id: number, sha: string, text: string, plan: { posting: boolean, consolidator: { runner: string } } }> => {
  const number = 106
  await filled(h)
  const { sha } = await listed(number)
  const text = report ?? reportAt(sha, 'No actionable findings. The retry loop waits before each attempt.')
  const reports = join(h.home, 'agents', 'output')
  await mkdir(reports, { recursive: true })
  await writeFile(join(reports, `PR-${number}.md`), text)
  const start = await fetch(`${h.base}/api/prs/${number}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: h.base, 'X-Pit-View-Token': h.server.token },
    body: JSON.stringify({ kind: 'tandem', runner: 'claude', repo: scenario.repo, viewer: scenario.viewer }),
  })
  assert.equal(start.status, 200, await start.clone().text())
  const id = (await start.json() as { id: number }).id
  const child = h.launch.children.at(-1)!
  assert.ok(child.request.args[0]?.endsWith('conductmain.ts'))
  assert.equal(child.request.args.includes('--no-post'), false, 'a review in tandem of someone else\'s PR may post')
  const plan = JSON.parse(await readFile(join(child.runDir, 'plan.json'), 'utf8')) as { posting: boolean, consolidator: { runner: string } }
  if (conductor !== null) await writeFile(join(child.runDir, 'conductor.json'), JSON.stringify(conductor ?? tandemConductor(sha)))
  await mkdir(join(child.runDir, 'post'), { recursive: true })
  await writeFile(tandem.checkedBodyFile(child.runDir), copy ?? text)
  await writeFile(join(child.runDir, 'post-check.json'), JSON.stringify({ schema: 'pit-view/post-check@2', report: `~/agents/output/PR-${number}.md`, body: tandem.checkedBodyFile(child.runDir), sha256: reportHash(text), commit: sha }))
  const at = '2026-10-26T15:00:00Z'
  await child.events(
    { at, step: 'resolveBase', state: 'done', note: null }, { at, step: 'review', state: 'done', note: null }, { at, step: 'consolidate', state: 'done', note: null },
    { at, step: 'writeReport', state: 'done', note: null }, { at, step: 'post', state: 'started', note: tandem.handedNote },
  )
  await child.result({
    schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: { repo: scenario.repo, pr: number }, reviewed: { kind: 'commit', sha },
    verdict: 'clean', recommendation: null, findings: [], ci: null, fixAttempts: 0, posted: null, notPostedReason: null, report: `~/agents/output/PR-${number}.md`,
    question: null, error: null, ...result,
  })
  child.exit(0)
  // the run settles, and Pit View's post of it, which the settle awaits, has recorded how it went: its post step is done or skipped
  await untilAsync(async () => {
    const run = h.server.cache.getRun(id)
    return run !== null && run.status !== 'running' && run.steps?.find((slot) => slot.step === 'post')?.state !== 'started'
  })
  return { id, sha, text, plan }
}

const postStepOf = (h: Harness, id: number): { state: string, note: string | null } | undefined => h.server.cache.getRun(id)?.steps?.find((slot) => slot.step === 'post')

test('a review in tandem whose consolidator ran on agy or Hermes, or on Claude, is posted by Pit View itself once its conductor hands the checked report on: the checked copy alone, in the form its findings select, recorded on the run', async () => {
  for (const [consolidator, runner] of [['gemini-4-carbon-medium', 'agy'], ['kimi-code', 'hermes'], ['sonnet', 'claude']] as const) {
    const bodies: { path: string, text: string, mode: number }[] = []
    const h = await setup({ config: { ...withClone, models: { slots: { consolidator } } }, runner: ghWorld({ bodies }) })
    try {
      const { id, sha, text, plan } = await handedRun(h)
      // the plan lets the run post whatever runner its consolidator is on
      assert.deepEqual([plan.consolidator.runner, plan.posting], [runner, true], consolidator)
      const posts = postsOf(h.runner)
      assert.equal(posts.length, 1, consolidator)
      assert.deepEqual(posts[0]!.args.slice(0, 6), ['pr', 'review', '106', '--repo', scenario.repo, '--approve'], consolidator)
      // exactly the checked text, from a private copy, never the report file's path
      assert.deepEqual(bodies.map((body) => body.text), [text], consolidator)
      assert.notEqual(bodies[0]!.path, join(h.home, 'agents', 'output', 'PR-106.md'))
      const run = h.server.cache.getRun(id)!
      assert.equal(run.status, 'done')
      const result = run.result as { posted: { form: string, head: string } | null, notPostedReason: string | null }
      assert.deepEqual([result.posted?.form, result.posted?.head, result.notPostedReason], ['approve', sha, null], consolidator)
      assert.deepEqual(postStepOf(h, id), { ...postStepOf(h, id), state: 'done', note: 'posted from Pit View' })
      assert.notEqual(run.postAttemptedAt, null)
      // the post is on record at that head, so nothing offers it again
      const agent = (await rowOf(h, 106))?.agent
      assert.equal(agent?.postOffer, null)
      assert.equal(agent?.storedOffer, null)
      assert.ok(h.logs.some((line) => line.includes(`run ${id}'s checked report was posted (approve)`)), consolidator)
    } finally {
      await h.cleanup()
    }
  }
})

test('Pit View\'s own post waits for nothing and posts only with CI finished and the head unmoved: CI still running posts nothing and reads ciPending, a finished failing CI changes neither the post nor its form, and a head that moved off the commit reviewed posts nothing and reads headMoved', async () => {
  for (const [name, behavior] of [['running', { checking: [106] }], ['failed with a check still running', { checking: [106], failing: [106] }]] as const) {
    const unfinished = await setup({ config: withClone, runner: ghWorld(behavior) })
    try {
      const { id, sha } = await handedRun(unfinished)
      assert.deepEqual(postsOf(unfinished.runner), [], `${name}: nothing is posted while CI has not finished`)
      const run = unfinished.server.cache.getRun(id)!
      assert.equal((run.result as { notPostedReason: string | null }).notPostedReason, 'ciPending', name)
      assert.equal((run.result as { ci: string | null }).ci, 'pending', `${name}: CI is recorded as not finished`)
      assert.equal(postStepOf(unfinished, id)?.state, 'skipped')
      assert.equal(postStepOf(unfinished, id)?.note, `CI on ${sha.slice(0, 7)} has not finished: nothing is posted`)
      assert.equal(run.postAttemptedAt, null)
      await filled(unfinished)
      assert.deepEqual(postsOf(unfinished.runner), [], `${name}: a recorded ciPending is not posted by a later refresh`)
    } finally {
      await unfinished.cleanup()
    }
  }
  // CI that started or was rerun on the same head after the cache was refreshed: the cache shows it finished, the live read just before the write does not
  const rerun = await setup({ config: withClone, runner: ghWorld({ liveRunning: 'slow-suite\n' }) })
  try {
    const { id, sha } = await handedRun(rerun)
    assert.deepEqual(postsOf(rerun.runner), [], 'nothing is posted while the live read finds a check running')
    assert.ok(liveCiReadsOf(rerun.runner).some((call) => call.args.some((arg) => arg.includes(`/commits/${sha}/check-runs?`))), 'the check runs of the commit reviewed are read live')
    assert.ok(liveCiReadsOf(rerun.runner).some((call) => call.args.some((arg) => arg.includes(`/commits/${sha}/status?`))), 'and its commit statuses')
    const run = rerun.server.cache.getRun(id)!
    assert.equal((run.result as { notPostedReason: string | null }).notPostedReason, 'ciPending')
    assert.equal((run.result as { ci: string | null }).ci, 'pending')
    assert.equal(postStepOf(rerun, id)?.note, `CI on ${sha.slice(0, 7)} has not finished: nothing is posted`)
    assert.equal(run.postAttemptedAt, null, 'the CI read comes before the mark, so nothing is marked')
    assert.equal(rerun.server.cache.unresolvedPostMark(scenario.repo, 106), null)
  } finally {
    await rerun.cleanup()
  }
  const red = await setup({ config: withClone, runner: ghWorld({ failing: [106] }) })
  try {
    const { id } = await handedRun(red)
    assert.equal(postsOf(red.runner).length, 1)
    assert.ok(postsOf(red.runner)[0]!.args.includes('--approve'), 'a failing check does not turn an approval into a comment')
    assert.equal((red.server.cache.getRun(id)!.result as { ci: string | null }).ci, 'failed', 'CI is read as evidence and recorded')
  } finally {
    await red.cleanup()
  }
  const moved = await setup({ config: withClone, runner: ghWorld({ live: () => ({ head: { sha: 'f'.repeat(40) } }) }) })
  try {
    const { id } = await handedRun(moved)
    assert.deepEqual(postsOf(moved.runner), [])
    const run = moved.server.cache.getRun(id)!
    assert.equal((run.result as { notPostedReason: string | null }).notPostedReason, 'headMoved')
    assert.equal(postStepOf(moved, id)?.state, 'skipped')
    assert.match(postStepOf(moved, id)?.note ?? '', /new commits since you saw it: nothing is posted$/)
    assert.equal(run.postAttemptedAt, null)
  } finally {
    await moved.cleanup()
  }
  // a push that lands while the live CI requests are in flight is caught by the head re-read after CI, immediately before marking and posting
  let pushedDuringCi = false
  const movedDuringCi = await setup({
    config: withClone,
    runner: ghWorld({
      onCall: async (args) => {
        if (isLiveCiRead(args)) pushedDuringCi = true
      },
      live: () => (pushedDuringCi ? { head: { sha: 'f'.repeat(40) } } : {}),
    }),
  })
  try {
    const { id } = await handedRun(movedDuringCi)
    assert.deepEqual(postsOf(movedDuringCi.runner), [], 'nothing is posted when a push lands while the live CI check is in flight')
    assert.equal(liveReadsOf(movedDuringCi.runner).length, 2, 'the live head is read again after the CI check')
    const run = movedDuringCi.server.cache.getRun(id)!
    assert.equal((run.result as { notPostedReason: string | null }).notPostedReason, 'headMoved')
    assert.equal(postStepOf(movedDuringCi, id)?.state, 'skipped')
    assert.match(postStepOf(movedDuringCi, id)?.note ?? '', /new commits since you saw it: nothing is posted$/)
    assert.equal(run.postAttemptedAt, null, 'nothing is marked when the post-CI head re-read refuses')
    assert.equal(movedDuringCi.server.cache.unresolvedPostMark(scenario.repo, 106), null)
  } finally {
    await movedDuringCi.cleanup()
  }
})

test('Pit View\'s own post runs the one check before any post again on the checked copy: a degraded review, a record that did not pass, a report naming a model, and a copy that is not the checked text post nothing and say why', async () => {
  const cases: { name: string, reason: string, why: RegExp, conductor?: (sha: string) => Record<string, unknown> | null, report?: (sha: string) => string, copy?: (sha: string) => string }[] = [
    { name: 'degraded', reason: 'degraded', why: /a reviewer is missing/, conductor: (sha) => tandemConductor(sha, { degraded: true }) },
    { name: 'a record with a problem', reason: 'reportRefused', why: /did not pass Pit View's check/, conductor: (sha) => tandemConductor(sha, { problems: ['Reviewer 2\'s P1 "Retry loop never backs off" is not in the record.'] }) },
    { name: 'no conductor.json', reason: 'reportRefused', why: /cannot read what its conductor left/, conductor: () => null },
    { name: 'a model named', reason: 'reportRefused', why: /names "gpt-6\.1-terra"/, report: (sha) => reportAt(sha, 'No actionable findings, as gpt-6.1-terra agreed.') },
    { name: 'a changed copy', reason: 'reportRefused', why: /checked copy of the report is missing or is not the text the check passed/, copy: (sha) => reportAt(sha, 'No actionable findings. Edited after the check.') },
  ]
  for (const each of cases) {
    const h = await blockedHarness()
    try {
      const sha = (await listed(106)).sha
      const { id } = await handedRun(h, { ...(each.conductor === undefined ? {} : { conductor: each.conductor(sha) }), ...(each.report === undefined ? {} : { report: each.report(sha) }), ...(each.copy === undefined ? {} : { copy: each.copy(sha) }) })
      assert.deepEqual(postsOf(h.runner), [], each.name)
      const run = h.server.cache.getRun(id)!
      assert.equal((run.result as { notPostedReason: string | null }).notPostedReason, each.reason, each.name)
      assert.equal(postStepOf(h, id)?.state, 'skipped', each.name)
      assert.match(postStepOf(h, id)?.note ?? '', each.why, each.name)
      assert.equal(run.postAttemptedAt, null, each.name)
      // degraded is never offered by Post it or the post button; reportRefused is offered so the owner can inspect the hit and override text hits on a second click
      const agent = (await rowOf(h, 106))?.agent
      if (each.reason === 'degraded') {
        assert.equal(agent?.postOffer, null, each.name)
        assert.equal(agent?.storedOffer, null, each.name)
      } else {
        assert.equal(agent?.postOffer?.runId, id, each.name)
      }
    } finally {
      await h.cleanup()
    }
  }
})

test('Pit View\'s own post that GitHub refuses reads postBlocked, its mark taken off, and Post it offers it; one whose outcome is unknown reads ghFailed and is offered nothing', async () => {
  const refused = await setup({ config: withClone, runner: ghWorld({ writeErrorOf: (args) => args[0] === 'pr' && args[1] === 'review' ? 'HTTP 422: Unprocessable Entity' : undefined }) })
  try {
    const { id } = await handedRun(refused)
    const run = refused.server.cache.getRun(id)!
    assert.equal((run.result as { notPostedReason: string | null }).notPostedReason, 'postBlocked')
    assert.equal(run.postAttemptedAt, null)
    assert.equal((await rowOf(refused, 106))?.agent?.postOffer?.runId, id)
  } finally {
    await refused.cleanup()
  }
  const unknown = await setup({ config: withClone, runner: ghWorld({ writeError: 'connection reset by peer' }) })
  try {
    const { id } = await handedRun(unknown)
    const run = unknown.server.cache.getRun(id)!
    assert.equal((run.result as { notPostedReason: string | null }).notPostedReason, 'ghFailed')
    assert.notEqual(run.postAttemptedAt, null)
    assert.match(postStepOf(unknown, id)?.note ?? '', /^the post failed and may have landed: /)
    const agent = (await rowOf(unknown, 106))?.agent
    assert.equal(agent?.postOffer, null)
    assert.equal(agent?.storedOffer, null)
  } finally {
    await unknown.cleanup()
  }
})

test('a handed-on report whose post never started, as when the server stopped after the run settled, is posted by the next refresh, once', async () => {
  const h = await setup({ config: withClone, runner: ghWorld({ writeErrorOf: (args) => args[0] === 'pr' && args[1] === 'review' ? 'HTTP 422: Unprocessable Entity' : undefined }) })
  try {
    const { id } = await handedRun(h)
    // put the run back as the settle left it before any post began
    const run = h.server.cache.getRun(id)!
    h.server.cache.updateRun(id, { result: { ...run.result!, notPostedReason: null } as typeof run.result, steps: run.steps!.map((slot) => slot.step === 'post' ? { ...slot, state: 'started', note: tandem.handedNote } : slot) })
    assert.equal(awaitsCheckedPost(h.server.cache.getRun(id)!), true)
    const before = postsOf(h.runner).length
    await filled(h)
    await untilAsync(async () => postStepOf(h, id)?.state !== 'started')
    assert.equal(postsOf(h.runner).length, before + 1)
    await filled(h)
    assert.equal(postsOf(h.runner).length, before + 1, 'a recorded outcome is not posted again')
  } finally {
    await h.cleanup()
  }
})

test('the PR\'s latest review or comment decides: a later comment with no P3 takes the offer away, and a bare approval leaves it with the comment that named them', async () => {
  const comment = (body: string, createdAt: string): Record<string, unknown> =>
    ({ databaseId: 9302, author: { login: 'sam-tran' }, createdAt, url: 'https://github.com/octo-example/orbit/pull/102#issuecomment-9302', body })
  const later = await setup({ config: withClone, runner: p3World([p3Review(p3Body)], [comment('Thanks, looks good.', '2026-10-26T09:00:00Z')]) })
  try {
    await filled(later)
    assert.equal((await rowOf(later, 102) as OpenRow & { p3?: unknown }).p3, null)
  } finally {
    await later.cleanup()
  }
  const bare = await setup({ config: withClone, runner: p3World([p3Review('')], [comment(p3Body, '2026-10-26T08:44:00Z')]) })
  try {
    await filled(bare)
    const row = await rowOf(bare, 102) as OpenRow & { p3: { source: string, url: string, findings: string[] } | null }
    assert.deepEqual([row.p3?.source, row.p3?.url, row.p3?.findings], ['comment', 'https://github.com/octo-example/orbit/pull/102#issuecomment-9302', p3Findings])
  } finally {
    await bare.cleanup()
  }
})

test('a handed-on report whose post never started, and whose run a newer run of the PR has since superseded, is recorded as not posted by the next refresh, and posts nothing', async () => {
  const h = await setup({ config: withClone, runner: ghWorld({ writeErrorOf: (args) => args[0] === 'pr' && args[1] === 'review' ? 'HTTP 422: Unprocessable Entity' : undefined }) })
  try {
    const { id } = await handedRun(h)
    const run = h.server.cache.getRun(id)!
    h.server.cache.updateRun(id, { result: { ...run.result!, notPostedReason: null } as typeof run.result, steps: run.steps!.map((slot) => slot.step === 'post' ? { ...slot, state: 'started', note: tandem.handedNote } : slot) })
    // a newer run of the PR, straight into the cache, so the waiting run is no longer the PR's latest
    const { id: _id, dir: _dir, steps: _steps, resolvedByHand: _resolved, firstNote: _first, reportHash: _hash, postAttemptedAt: _attempted, ...rest } = h.server.cache.getRun(id)!
    const newer = h.server.cache.createRun({ ...rest, args: ['106'], status: 'done', result: null, note: null }, (n) => `~/runs/${n}`)
    assert.notEqual(h.server.cache.latestRuns(scenario.repo).get(106)?.id, id)
    const before = postsOf(h.runner).length
    await filled(h)
    await untilAsync(async () => postStepOf(h, id)?.state !== 'started')
    assert.equal(postsOf(h.runner).length, before, 'a superseded run posts nothing')
    assert.equal((h.server.cache.getRun(id)?.result as { notPostedReason?: unknown } | null)?.notPostedReason, 'postBlocked')
    assert.match(postStepOf(h, id)?.note ?? '', /a newer run of #106 has superseded it/)
    assert.equal(h.server.cache.getRun(newer.id)?.result, null)
  } finally {
    await h.cleanup()
  }
})

test('only a review in tandem that may post and that its conductor handed on awaits Pit View\'s post: a run told not to post, one that recorded a reason or a post, one already begun, and a single review never do', () => {
  const sha = 'a'.repeat(40)
  const steps = [{ step: 'post', state: 'started', at: null, note: tandem.handedNote }]
  const base = {
    id: 1, status: 'done', command: 'review-pr', args: ['106', '--tandem'], postAttemptedAt: null, steps,
    result: { schema: 'pit-crew/review-result@1', verdict: 'clean', reviewed: { kind: 'commit', sha }, report: '~/agents/output/PR-106.md', posted: null, notPostedReason: null },
  } as unknown as Parameters<typeof awaitsCheckedPost>[0]
  assert.equal(awaitsCheckedPost(base), true)
  const not = (patch: Record<string, unknown>, why: string): void => assert.equal(awaitsCheckedPost({ ...base, ...patch } as typeof base), false, why)
  not({ args: ['106', '--tandem', '--no-post'] }, 'told not to post')
  not({ args: ['106'] }, 'a single review')
  not({ status: 'needsInput' }, 'not done')
  not({ postAttemptedAt: '2026-10-26T15:00:00Z' }, 'a post already begun')
  not({ result: { ...base.result!, notPostedReason: 'reportRefused' } }, 'a reason on record')
  not({ result: { ...base.result!, posted: { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/106', head: sha } } }, 'a post on record')
  not({ steps: [{ step: 'post', state: 'started', at: null, note: null }] }, 'a post step the conductor did not hand on')
})

// clearing the mark of a post of unknown outcome (section 8, Launching runs, Clearing the mark): the owner's own Clear mark, and a refresh of the PR's line or of the page data that can see the answer on GitHub. Each case starts from a post whose write timed out, through the real post path, and reads the PR through the real refresh path, with a fake gh

const clearBody = (attemptedAt: string, form: string | null = 'approve'): Record<string, unknown> => ({ repo: scenario.repo, viewer: scenario.viewer, number: 106, form, attemptedAt })

const clearIt = async (h: Harness, id: number, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number, body: Record<string, unknown> }> => {
  const response = await fetch(`${h.base}/api/runs/${id}/clear-mark`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: h.base, 'X-Pit-View-Token': h.server.token, ...headers },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

// a refresh of #106's line, as the row's refresh button asks for it
const refreshLine = async (h: Harness): Promise<Record<string, unknown>> => await (await fetch(`${h.base}/api/prs/106/refresh`, { method: 'POST' })).json() as Record<string, unknown>

// a refresh of the page data: one whole cycle
const refreshPage = async (h: Harness): Promise<void> => {
  assert.equal((await fetch(`${h.base}/api/refresh`, { method: 'POST' })).status, 200)
  await h.server.poller.idle()
}

// a post of #106 whose write timed out, so its outcome is unknown, and the refresh that timeout started has finished; attempted is when the post was begun
// offsetMs moves the clock on before the post, so the time it was begun can fall inside a second
const timedOutPost = async (kind: PostKind, behavior: Behavior, offsetMs = 0): Promise<{ h: Harness, id: number, sha: string, attempted: string }> => {
  const h = await deadlineHarness(behavior)
  const { id, sha, body } = await kind.prepare(h)
  h.time.advance(offsetMs)
  hangAt(h, behavior, writeHang.matches)
  assert.equal((await postBounded(h, id, body)).status, 502)
  await h.server.poller.refreshPrAfterWrite(scenario.repo, 106)
  const attempted = h.server.cache.getRun(id)?.postAttemptedAt
  assert.ok(typeof attempted === 'string', 'the post left its mark')
  return { h, id, sha, attempted }
}

const later = (at: string, ms: number): string => new Date(Date.parse(at) + ms).toISOString()

// the viewer's posts GitHub lists on #106, put on the PR in every read of it (the one-PR refresh and the open list alike); total is what GitHub says it has, which is more than it sent when the list was paginated past what was read
type Listed = { reviews?: { state: string, at: string, commit: string, id: number }[], comments?: { at: string, id: number, reviewed?: string }[], reviewTotal?: number, commentTotal?: number }
const listOn106 = (behavior: Behavior, listed: Listed): void => {
  behavior.edit = (node) => {
    if (node.number !== 106) return
    const reviews = listed.reviews ?? []
    const comments = listed.comments ?? []
    node.submittedReviews = { totalCount: listed.reviewTotal ?? reviews.length, nodes: reviews.map((review) => ({ databaseId: review.id, author: { __typename: 'User', login: scenario.viewer }, state: review.state, submittedAt: review.at, commit: { oid: review.commit }, body: 'No actionable findings.' })) }
    node.comments = { totalCount: listed.commentTotal ?? comments.length, nodes: comments.map((comment) => ({ databaseId: comment.id, author: { __typename: 'User', login: scenario.viewer }, createdAt: comment.at, url: `https://github.com/${scenario.repo}/pull/106#issuecomment-${comment.id}`, body: `Reviewed commit: \`fix/x\` @ \`${comment.reviewed ?? 'abc1234'}\`\n\nNo actionable findings.` })) }
  }
}

// nothing about the run's post or the PR's mark has changed since the timeout
const stillMarked = async (h: Harness, id: number, attempted: string, why: string): Promise<void> => {
  const run = h.server.cache.getRun(id)!
  assert.equal(run.postAttemptedAt, attempted, `${why}: the run keeps its mark`)
  assert.equal(run.markCleared, null, `${why}: nothing was cleared`)
  assert.equal(run.result?.schema === 'pit-crew/review-result@1' && run.result.posted, null, `${why}: nothing was recorded as posted`)
  assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), `run ${id}`, `${why}: the PR keeps its mark`)
  const agent = (await rowOf(h, 106))?.agent
  assert.equal(agent?.clearMark?.runId, id, `${why}: Clear mark is still offered`)
  assert.equal(agent?.postOffer, null, why)
  assert.equal(agent?.storedOffer, null, why)
}

// the report is offered again, by the offer rules as they were before the post
const offeredAgain = async (h: Harness, kind: PostKind, id: number): Promise<void> => {
  const agent = (await rowOf(h, 106))?.agent
  if (kind.name === 'Post it') assert.equal(agent?.postOffer?.runId, id)
  else assert.equal(agent?.storedOffer?.runId, id)
  assert.equal(agent?.clearMark, null)
}

test('the settle time is one named constant, and it is longer than the write deadline', () => {
  assert.ok(unknownMarkSettleMs > postWriteDeadlineMs)
})

for (const kind of postKinds) {
  test(`${kind.name}: Clear mark is offered for a post of unknown outcome, names the PR and the form and says the report may be on GitHub, and clears both marks so the report is offered again, with no gh call`, async () => {
    const behavior: Behavior = { bodies: [] }
    const { h, id, attempted } = await timedOutPost(kind, behavior)
    try {
      const row = (await rowOf(h, 106))!
      assert.deepEqual(row.agent?.clearMark, { runId: id, form: 'approve', attemptedAt: attempted, repo: scenario.repo, viewer: scenario.viewer })
      const runs = await runsOf(h)
      const shown = drawerModel({ row, open: true, runs: { state: 'ready', items: runs }, reports: { state: 'ready', items: [] }, confirm: null })
      assert.equal(shown.clearMark?.button, 'Clear mark')
      assert.equal(shown.clearMark?.runId, id)
      const asked = drawerModel({ row, open: true, runs: { state: 'ready', items: runs }, reports: { state: 'ready', items: [] }, confirm: { type: 'clearMark', runId: id, repo: scenario.repo, viewer: scenario.viewer, form: 'approve', attemptedAt: attempted } })
      const ask = asked.clearMarkAsk!
      assert.deepEqual(ask, clearMarkAskModel(row, row.agent!.clearMark!))
      assert.match(ask.heading, /#106/)
      assert.match(ask.post, /#106 as an approval/)
      assert.match(ask.github, /may already be on GitHub/)
      assert.equal(ask.confirm, 'Clear mark')
      // the page's token and Origin are required, as for every direct action
      assert.equal((await clearIt(h, id, clearBody(attempted), { 'X-Pit-View-Token': '' })).status, 403)
      assert.equal((await clearIt(h, id, clearBody(attempted), { Origin: 'http://attacker.test' })).status, 403)
      await stillMarked(h, id, attempted, 'a refused request')
      const calls = h.runner.calls.length
      const answer = await clearIt(h, id, clearBody(attempted))
      assert.equal(answer.status, 200, JSON.stringify(answer.body))
      assert.equal(h.runner.calls.length, calls, 'clearing asks GitHub nothing')
      const run = h.server.cache.getRun(id)!
      assert.equal(run.postAttemptedAt, null)
      assert.equal(run.postForm, null)
      assert.deepEqual(run.markCleared, { by: 'hand', at: run.markCleared?.at })
      assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), null)
      await offeredAgain(h, kind, id)
      const after = (await rowOf(h, 106))!
      assert.match(JSON.stringify(drawerModel({ row: after, open: true, runs: { state: 'ready', items: await runsOf(h) }, reports: { state: 'ready', items: [] }, confirm: null })), /Post mark","value":"cleared by hand"/)
      // a second click finds no mark to clear
      const again = await clearIt(h, id, clearBody(attempted))
      assert.equal(again.status, 422)
      assert.match(String(again.body.error), /has no post of unknown outcome to clear; nothing was changed/)
      assert.equal(postsOf(h.runner).length, 1, 'nothing was posted')
    } finally {
      await h.cleanup()
    }
  })

  test(`${kind.name}: Clear mark is refused, changing nothing, when the run is superseded, when the confirmation showed another form, attempt, or login, and for a run with no mark`, async () => {
    const behavior: Behavior = { bodies: [] }
    const { h, id, attempted } = await timedOutPost(kind, behavior)
    try {
      const form = await clearIt(h, id, clearBody(attempted, 'comment'))
      assert.equal(form.status, 409)
      assert.match(String(form.body.error), /was begun as an approval, not a comment; nothing was changed/)
      const staleAttempt = await clearIt(h, id, clearBody(later(attempted, -5000)))
      assert.equal(staleAttempt.status, 409)
      assert.match(String(staleAttempt.body.error), /different post attempt than the confirmation showed; nothing was changed/)
      const viewer = await clearIt(h, id, { ...clearBody(attempted), viewer: 'someone-else' })
      assert.equal(viewer.status, 409)
      await stillMarked(h, id, attempted, 'another form, attempt, or login')
      // a newer run of the PR supersedes the marked one: Clear mark is not offered for it, and a click is refused
      const newer = await newerRun(h)
      assert.equal((await rowOf(h, 106))?.agent?.clearMark, null)
      const superseded = await clearIt(h, id, clearBody(attempted))
      assert.equal(superseded.status, 422)
      assert.match(String(superseded.body.error), /has been superseded by a newer run of #106, so its mark is not cleared here; nothing was changed/)
      assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, attempted)
      assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), `run ${id}`)
      // the newer run has no mark of its own
      const unmarked = await clearIt(h, newer.id, clearBody(attempted))
      assert.equal(unmarked.status, 422)
      assert.match(String(unmarked.body.error), /has no post of unknown outcome to clear/)
    } finally {
      await h.cleanup()
    }
  })

  test(`${kind.name}: a refresh of the PR's line that finds the post on GitHub, at or after the time it was begun and in the form it was begun as, records it as posted and clears the mark`, async () => {
    const behavior: Behavior = { bodies: [] }
    const { h, id, sha, attempted } = await timedOutPost(kind, behavior)
    try {
      // an approval of the viewer's from before the post was begun is not the post
      listOn106(behavior, { reviews: [{ state: 'APPROVED', at: later(attempted, -1000), commit: sha, id: 9000 }] })
      assert.equal((await refreshLine(h)).outcome, 'open')
      await stillMarked(h, id, attempted, 'an approval from before the post began')
      listOn106(behavior, { reviews: [{ state: 'APPROVED', at: later(attempted, -1000), commit: sha, id: 9000 }, { state: 'APPROVED', at: attempted, commit: sha, id: 9001 }] })
      assert.equal((await refreshLine(h)).outcome, 'open')
      const run = h.server.cache.getRun(id)!
      assert.deepEqual(run.result?.schema === 'pit-crew/review-result@1' && run.result.posted, { form: 'approve', url: `https://github.com/${scenario.repo}/pull/106#pullrequestreview-9001`, head: sha })
      assert.equal(run.markCleared?.by, 'found')
      assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), null)
      assert.equal(h.server.cache.postRecords(scenario.repo).get(106)?.heads.has(sha), true, 'the post is on record at its head')
      const row = (await rowOf(h, 106))!
      assert.equal(row.agent?.posted, true)
      assert.equal(row.agent?.clearMark, null)
      assert.equal(row.agent?.postOffer, null)
      assert.equal(row.agent?.storedOffer, null)
      assert.match(JSON.stringify(drawerModel({ row, open: true, runs: { state: 'ready', items: await runsOf(h) }, reports: { state: 'ready', items: [] }, confirm: null })), /Post mark","value":"cleared: a refresh found the post on GitHub and recorded it/)
      assert.equal(postsOf(h.runner).length, 1, 'nothing was posted again')
    } finally {
      await h.cleanup()
    }
  })

  test(`${kind.name}: a refresh of the PR's line that finds no post clears the mark only once the settle time has passed`, async () => {
    const behavior: Behavior = { bodies: [] }
    const { h, id, attempted } = await timedOutPost(kind, behavior)
    try {
      // GitHub lists no post of the viewer's since the post was begun
      listOn106(behavior, { reviews: [] })
      h.time.advance(unknownMarkSettleMs - 1)
      assert.equal((await refreshLine(h)).outcome, 'open')
      await stillMarked(h, id, attempted, 'the settle time has not passed')
      h.time.advance(1)
      await stillMarked(h, id, attempted, 'no refresh yet')
      assert.equal((await refreshLine(h)).outcome, 'open')
      const run = h.server.cache.getRun(id)!
      assert.equal(run.postAttemptedAt, null)
      assert.equal(run.markCleared?.by, 'none')
      assert.equal(run.result?.schema === 'pit-crew/review-result@1' && run.result.posted, null)
      assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), null)
      await offeredAgain(h, kind, id)
      const row = (await rowOf(h, 106))!
      assert.match(JSON.stringify(drawerModel({ row, open: true, runs: { state: 'ready', items: await runsOf(h) }, reports: { state: 'ready', items: [] }, confirm: null })), /Post mark","value":"cleared: a refresh found no post on GitHub"/)
      assert.equal(postsOf(h.runner).length, 1, 'nothing was posted again')
    } finally {
      await h.cleanup()
    }
  })

  test(`${kind.name}: a refresh whose read fails, or is paginated past what it read, changes nothing, even once the settle time has passed and even when it shows the post`, async () => {
    const behavior: Behavior = { bodies: [] }
    const { h, id, sha, attempted } = await timedOutPost(kind, behavior)
    try {
      h.time.advance(unknownMarkSettleMs)
      // the read of the PR's line fails
      behavior.single = async () => { throw new Error('connection reset by peer') }
      assert.equal((await refreshLine(h)).outcome, 'failed')
      await stillMarked(h, id, attempted, 'a failed read')
      delete behavior.single
      // more reviews than were read, the post among those read and not
      for (const listed of [{ reviews: [], reviewTotal: 51 }, { reviews: [{ state: 'APPROVED', at: attempted, commit: sha, id: 9001 }], reviewTotal: 51 }, { comments: [], commentTotal: 51 }] satisfies Listed[]) {
        listOn106(behavior, listed)
        assert.equal((await refreshLine(h)).outcome, 'open')
        await stillMarked(h, id, attempted, `paginated: ${JSON.stringify(listed)}`)
      }
      // a page data refresh that fails partway, here at the closed search, reads nothing either
      listOn106(behavior, { reviews: [] })
      behavior.onCall = async (args) => {
        if (args[0] === 'api' && args[1] === 'graphql' && (field(args, 'query') ?? '').includes('query ClosedPullRequests')) throw new Error('connection reset by peer')
      }
      await refreshPage(h)
      await stillMarked(h, id, attempted, 'a cycle that failed')
    } finally {
      await h.cleanup()
    }
  })

  test(`${kind.name}: a refresh of the page data settles the mark as a refresh of the line does`, async () => {
    for (const found of [true, false]) {
      const behavior: Behavior = { bodies: [] }
      const { h, id, sha, attempted } = await timedOutPost(kind, behavior)
      try {
        listOn106(behavior, found ? { reviews: [{ state: 'APPROVED', at: later(attempted, 20_000), commit: sha, id: 9002 }] } : { reviews: [] })
        if (!found) {
          await refreshPage(h)
          await stillMarked(h, id, attempted, 'a page refresh before the settle time')
          h.time.advance(unknownMarkSettleMs)
        }
        await refreshPage(h)
        const run = h.server.cache.getRun(id)!
        assert.equal(run.markCleared?.by, found ? 'found' : 'none')
        assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), null)
        if (found) assert.equal(run.result?.schema === 'pit-crew/review-result@1' && run.result.posted?.url, `https://github.com/${scenario.repo}/pull/106#pullrequestreview-9002`)
        else await offeredAgain(h, kind, id)
      } finally {
        await h.cleanup()
      }
    }
  })
}

test('a comment begun from Pit View on a head that moved since its review is found as the viewer\'s plain comment and recorded at the head read before the write, never at the commit its report names, and a review of another form is not it', async () => {
  const behavior: Behavior = { bodies: [] }
  const h = await deadlineHarness(behavior)
  try {
    // the report reviewed otherSha; the PR's head has moved on to sha, which the post goes onto
    const { id, sha } = await storedRun(h, { reviewed: otherSha })
    hangAt(h, behavior, writeHang.matches)
    assert.equal((await postBounded(h, id, storedBody(106, sha, otherSha, 'comment'))).status, 502)
    await h.server.poller.refreshPrAfterWrite(scenario.repo, 106)
    const attempted = h.server.cache.getRun(id)!.postAttemptedAt!
    assert.equal(h.server.cache.getRun(id)?.postForm, 'comment')
    assert.equal(h.server.cache.getRun(id)?.postHead, sha, 'the head read just before the write is kept with the mark')
    assert.equal((await rowOf(h, 106))?.agent?.clearMark?.form, 'comment')
    // before the settle time, an approval is never mistaken for the comment that was begun
    listOn106(behavior, { reviews: [{ state: 'APPROVED', at: later(attempted, 5000), commit: sha, id: 9003 }] })
    await refreshLine(h)
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, attempted, 'an approval is not matched as a comment')
    // the comment names, in full, the commit its report reviewed, which is not where it went
    listOn106(behavior, { comments: [{ at: later(attempted, 5000), id: 77, reviewed: otherSha }] })
    await refreshLine(h)
    const run = h.server.cache.getRun(id)!
    assert.deepEqual(run.result?.schema === 'pit-crew/review-result@1' && run.result.posted, { form: 'comment', url: `https://github.com/${scenario.repo}/pull/106#issuecomment-77`, head: sha })
    assert.equal(run.markCleared?.by, 'found')
    assert.equal(run.postAttemptedAt, attempted)
    // on record at the head it went onto and at the commit its report reviewed, as a post that answered in time is, and the PR's mark is resolved
    assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), null)
    const heads = h.server.cache.postRecords(scenario.repo).get(106)?.heads
    assert.equal(heads?.has(sha), true)
    assert.equal(heads?.has(otherSha), true)
    const agent = (await rowOf(h, 106))?.agent
    assert.equal(agent?.clearMark, null)
    assert.equal(agent?.storedOffer, null)
    assert.equal(agent?.postOffer, null)
    // and a click on the actual head is refused before any gh call
    const calls = h.runner.calls.length
    const again = await postIt(h, id, storedBody(106, sha, otherSha, 'comment'))
    assert.equal(again.status, 422)
    assert.equal(h.runner.calls.length, calls)
  } finally {
    await h.cleanup()
  }
})

// holds the next gh call that matches until the returned release is called, so a test can move the clock while that read of GitHub is in flight
const holdNext = (behavior: Behavior, matches: (args: string[]) => boolean): { reached: () => boolean, release: () => void } => {
  let armed = true
  let reached = false
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  behavior.onCall = async (args) => {
    if (!armed || !matches(args)) return
    armed = false
    reached = true
    await gate
  }
  return { reached: () => reached, release: () => release() }
}
const isQuery = (name: string) => (args: string[]): boolean => args[0] === 'api' && args[1] === 'graphql' && (field(args, 'query') ?? '').includes(`query ${name}`)

for (const kind of postKinds) {
  test(`${kind.name}: a refresh of the PR's line whose read began before the settle time had passed clears nothing, however late its answer is handled`, async () => {
    const behavior: Behavior = { bodies: [] }
    const { h, id, attempted } = await timedOutPost(kind, behavior)
    try {
      listOn106(behavior, { reviews: [] })
      // the read begins a second before the settle time has passed, and answers after it
      h.time.advance(unknownMarkSettleMs - 1000)
      const line = holdNext(behavior, isQuery('SinglePullRequest'))
      const pending = refreshLine(h)
      await until(line.reached)
      h.time.advance(5000)
      line.release()
      assert.equal((await pending).outcome, 'open')
      await stillMarked(h, id, attempted, 'a line read that began before the settle time')
      // the next read of the line begins after it, and clears
      assert.equal((await refreshLine(h)).outcome, 'open')
      assert.equal(h.server.cache.getRun(id)?.markCleared?.by, 'none')
      await offeredAgain(h, kind, id)
    } finally {
      await h.cleanup()
    }
  })

  test(`${kind.name}: a page refresh whose read began before the settle time had passed clears nothing, even when its pages answer after it`, async () => {
    const behavior: Behavior = { bodies: [] }
    const { h, id, attempted } = await timedOutPost(kind, behavior)
    try {
      listOn106(behavior, { reviews: [] })
      h.time.advance(unknownMarkSettleMs - 1000)
      const page = holdNext(behavior, isQuery('OpenPullRequests'))
      assert.equal((await fetch(`${h.base}/api/refresh`, { method: 'POST' })).status, 200)
      await until(page.reached)
      h.time.advance(5000)
      page.release()
      await h.server.poller.idle()
      await stillMarked(h, id, attempted, 'a page read that began before the settle time')
      // the next page refresh begins after it, and clears
      await refreshPage(h)
      assert.equal(h.server.cache.getRun(id)?.markCleared?.by, 'none')
      await offeredAgain(h, kind, id)
    } finally {
      await h.cleanup()
    }
  })

  test(`${kind.name}: a post whose attempt time carries milliseconds is found in a review GitHub timed to the same second, and a review a second earlier is not it`, async () => {
    const behavior: Behavior = { bodies: [] }
    const { h, id, sha, attempted } = await timedOutPost(kind, behavior, 750)
    try {
      assert.match(attempted, /\.750Z$/, 'the attempt time falls inside a second')
      const second = `${attempted.slice(0, 19)}Z`
      listOn106(behavior, { reviews: [{ state: 'APPROVED', at: later(second, -1000), commit: sha, id: 9010 }] })
      await refreshLine(h)
      await stillMarked(h, id, attempted, 'a review the second before')
      listOn106(behavior, { reviews: [{ state: 'APPROVED', at: later(second, -1000), commit: sha, id: 9010 }, { state: 'APPROVED', at: second, commit: sha, id: 9011 }] })
      await refreshLine(h)
      const run = h.server.cache.getRun(id)!
      assert.equal(run.markCleared?.by, 'found')
      assert.equal(run.result?.schema === 'pit-crew/review-result@1' && run.result.posted?.url, `https://github.com/${scenario.repo}/pull/106#pullrequestreview-9011`)
    } finally {
      await h.cleanup()
    }
  })
}

test('a refresh that finds a post on GitHub records it on the run and resolves the PR\'s mark in one transaction, so a failure on post_marks rolls both back and the next refresh settles them', async () => {
  const behavior: Behavior = { bodies: [] }
  const { h, id, sha, attempted } = await timedOutPost(postKinds[0]!, behavior)
  try {
    listOn106(behavior, { reviews: [{ state: 'APPROVED', at: later(attempted, 5000), commit: sha, id: 9020 }] })
    h.server.cache.db.exec('CREATE TEMP TRIGGER block_resolve BEFORE UPDATE ON post_marks BEGIN SELECT RAISE(ABORT, \'disk I/O error\'); END')
    assert.equal((await refreshLine(h)).outcome, 'open')
    await stillMarked(h, id, attempted, 'post_marks update failed')
    h.server.cache.db.exec('DROP TRIGGER block_resolve')
    assert.equal((await refreshLine(h)).outcome, 'open')
    const run = h.server.cache.getRun(id)!
    assert.equal(run.markCleared?.by, 'found')
    assert.equal(run.result?.schema === 'pit-crew/review-result@1' && run.result.posted?.url, `https://github.com/${scenario.repo}/pull/106#pullrequestreview-9020`)
    assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), null)
    assert.equal(h.server.cache.postRecords(scenario.repo).get(106)?.heads.has(sha), true)
  } finally {
    await h.cleanup()
  }
})

test('clearing a mark by hand or on a refresh that found no post clears both marks in one transaction, so a failure on post_marks leaves both marked', async () => {
  const behavior: Behavior = { bodies: [] }
  const { h, id, attempted } = await timedOutPost(postKinds[0]!, behavior)
  try {
    listOn106(behavior, { reviews: [] })
    h.time.advance(unknownMarkSettleMs)
    h.server.cache.db.exec('CREATE TEMP TRIGGER block_clear BEFORE DELETE ON post_marks BEGIN SELECT RAISE(ABORT, \'disk I/O error\'); END')
    assert.equal((await refreshLine(h)).outcome, 'open')
    await stillMarked(h, id, attempted, 'post_marks delete failed on refresh')
    const hand = await clearIt(h, id, clearBody(attempted))
    assert.equal(hand.status, 500)
    await stillMarked(h, id, attempted, 'post_marks delete failed on Clear mark')
    h.server.cache.db.exec('DROP TRIGGER block_clear')
    const ok = await clearIt(h, id, clearBody(attempted))
    assert.equal(ok.status, 200)
    assert.equal(h.server.cache.getRun(id)?.markCleared?.by, 'hand')
    assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), null)
  } finally {
    await h.cleanup()
  }
})

test('after the settle time, a viewer post of another definite form clears a mark as none, while a dismissed review or an unrecorded form keeps it', async () => {
  const behavior: Behavior = { bodies: [] }
  const { h, id, sha, attempted } = await timedOutPost(postKinds[0]!, behavior)
  try {
    h.time.advance(unknownMarkSettleMs)
    // a dismissed review's original form is unknown to GitHub, so it stays conservative
    listOn106(behavior, { reviews: [{ state: 'DISMISSED', at: later(attempted, 5000), commit: sha, id: 9030 }] })
    assert.equal((await refreshLine(h)).outcome, 'open')
    await stillMarked(h, id, attempted, 'a dismissed review stays conservative')
    // an unrecorded form cannot tell whether any post since the attempt was the post
    h.server.cache.updateRun(id, { postForm: null })
    listOn106(behavior, { comments: [{ at: later(attempted, 5000), id: 78 }] })
    assert.equal((await refreshLine(h)).outcome, 'open')
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, attempted, 'an unrecorded form with a post since then keeps the mark')
    // once the attempted form is known (approve), a plain comment is definitely not an approval, so the mark clears as none
    h.server.cache.updateRun(id, { postForm: 'approve' })
    assert.equal((await refreshLine(h)).outcome, 'open')
    assert.equal(h.server.cache.getRun(id)?.postAttemptedAt, null)
    assert.equal(h.server.cache.getRun(id)?.markCleared?.by, 'none')
    assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), null)
    await offeredAgain(h, postKinds[0]!, id)
  } finally {
    await h.cleanup()
  }
})

test('a review begun before post_head was recorded is still recorded on GitHub\'s review commit when a refresh finds it', async () => {
  const behavior: Behavior = { bodies: [] }
  const { h, id, sha, attempted } = await timedOutPost(postKinds[0]!, behavior)
  try {
    h.server.cache.updateRun(id, { postHead: null })
    listOn106(behavior, { reviews: [{ state: 'APPROVED', at: later(attempted, 5000), commit: sha, id: 9031 }] })
    assert.equal((await refreshLine(h)).outcome, 'open')
    const run = h.server.cache.getRun(id)!
    assert.equal(run.markCleared?.by, 'found')
    assert.deepEqual(run.result?.schema === 'pit-crew/review-result@1' && run.result.posted, { form: 'approve', url: `https://github.com/${scenario.repo}/pull/106#pullrequestreview-9031`, head: sha })
    assert.equal(h.server.cache.unresolvedPostMark(scenario.repo, 106), null)
    assert.equal(h.server.cache.postRecords(scenario.repo).get(106)?.heads.has(sha), true)
  } finally {
    await h.cleanup()
  }
})

test('a stale single-PR refresh rejected by the cache never clears a mark that a newer cycle kept or recorded', async () => {
  const behavior: Behavior = { bodies: [] }
  const { h, id, sha, attempted } = await timedOutPost(postKinds[0]!, behavior)
  try {
    h.time.advance(unknownMarkSettleMs)
    // a single-PR refresh starts when GitHub does not list the review yet and is held open
    listOn106(behavior, { reviews: [] })
    const held = holdNext(behavior, isQuery('SinglePullRequest'))
    const stale = refreshLine(h)
    await until(held.reached)
    // a newer page refresh begins after the single-PR refresh, finds the review, and wins the cache
    listOn106(behavior, { reviews: [{ state: 'APPROVED', at: later(attempted, 5000), commit: sha, id: 9032 }] })
    await refreshPage(h)
    assert.equal(h.server.cache.getRun(id)?.markCleared?.by, 'found')
    // simulate a second unknown mark whose stale response arrives after a newer write rejected it: reset to marked while keeping cache sequence ahead
    const staleRun = h.server.cache.getRun(id)!
    const resetResult = staleRun.result?.schema === 'pit-crew/review-result@1' ? { ...staleRun.result, posted: null } : staleRun.result
    h.server.cache.updateRun(id, { postAttemptedAt: attempted, postForm: 'approve', postHead: sha, markCleared: null, result: resetResult })
    h.server.cache.beginPostMark(scenario.repo, 106, `run ${id}`)
    // release the stale single-PR read (empty reviews): writePr rejects it because the cycle's floor is newer, so settleMarks must not run on it
    held.release()
    assert.equal((await stale).outcome, 'open')
    await stillMarked(h, id, attempted, 'stale single-PR refresh rejected by cache')
  } finally {
    await h.cleanup()
  }
})

test('a cycle that is superseded mid-flight by a newer single-PR refresh never clears that PR\'s mark with its older page copy', async () => {
  const behavior: Behavior = { bodies: [] }
  const { h, id, sha, attempted } = await timedOutPost(postKinds[0]!, behavior)
  try {
    h.time.advance(unknownMarkSettleMs)
    // the cycle starts when GitHub lists no review yet, writes its open page, then pauses on ClosedPullRequests
    listOn106(behavior, { reviews: [] })
    const closedHold = holdNext(behavior, isQuery('ClosedPullRequests'))
    assert.equal((await fetch(`${h.base}/api/refresh`, { method: 'POST' })).status, 200)
    await until(closedHold.reached)
    // while the cycle is paused, a newer single-PR refresh reads GitHub showing a dismissed review (leaves mark intact) and overwrites #106 in the cache
    listOn106(behavior, { reviews: [{ state: 'DISMISSED', at: later(attempted, 5000), commit: sha, id: 9033 }] })
    assert.equal((await refreshLine(h)).outcome, 'open')
    await stillMarked(h, id, attempted, 'newer single-PR refresh saw dismissed review')
    // now the older cycle finishes: its page copy of #106 had no reviews, but #106 was overwritten by the newer single-PR refresh, so the cycle must not settle #106 from its older copy
    closedHold.release()
    await h.server.poller.idle()
    await stillMarked(h, id, attempted, 'older cycle finishing after newer single-PR refresh')
  } finally {
    await h.cleanup()
  }
})

test('a review in tandem whose conductor set findings aside or flagged prose settles with each one on the run\'s note as an advisory, and one with none has no note', async () => {
  const h = await blockedHarness({ bodies: [] })
  try {
    const sha = (await listed(106)).sha
    const advisories = ['Set aside: Reviewer 2\'s P1 "Retry loop never backs off", dismissed as out of date: the loop was replaced in the commit after the review', 'Reviewer 1\'s prose appears to state a finding its findings list does not hold, which Pit View ignored: "**[P2] Data loss**"']
    const { id } = await tandemRun(h, { conductor: tandemConductor(sha, { advisories }) })
    assert.equal(h.server.cache.getRun(id)?.note, `advisory: ${advisories.join(' · ')}`)
  } finally {
    await h.cleanup()
  }
  const quiet = await blockedHarness({ bodies: [] })
  try {
    const { id } = await tandemRun(quiet)
    assert.equal(quiet.server.cache.getRun(id)?.note ?? null, null)
  } finally {
    await quiet.cleanup()
  }
})

test('a key a Hermes reviewer wrote into prose the conductor quotes is cleared from the conductor\'s own files and from the run\'s note, though the run\'s row is on Claude', async () => {
  const h = await blockedHarness({ bodies: [] })
  try {
    await plantHermesKeys(h)
    const sha = (await listed(106)).sha
    const roles = [{ role: 'reviewer', slot: 1, attempt: 1, id: 'kimi-code', runner: 'hermes', provider: 'openrouter', model: 'invented/model', fallback: false, outcome: 'done', detail: null }]
    const { id } = await tandemRun(h, { conductor: tandemConductor(sha, { roles, advisories: [`Reviewer 1's prose appears to state a finding its findings list does not hold, which Pit View ignored: "[P1] The token is ${hermesKey}"`] }) })
    assert.match(h.server.cache.getRun(id)?.note ?? '', /^advisory: Reviewer 1's prose .*The token is \[key\]/)
    const kept = await readFile(join(h.launch.children.at(-1)!.runDir, 'conductor.json'), 'utf8')
    assert.ok(kept.includes('[key]') && !kept.includes(hermesKey), kept)
  } finally {
    await h.cleanup()
  }
})

test('a scheduled review in tandem that sets findings aside and then stops for the owner fails with the stop and every finding set aside on its note', async () => {
  const h = await blockedHarness({ bodies: [] })
  try {
    const sha = (await listed(106)).sha
    const advisories = ['Set aside: Reviewer 2\'s P1 "Retry loop never backs off", dismissed as out of date: the loop was replaced in the commit after the review']
    const { id } = await tandemRun(h, { scheduled: true, conductor: tandemConductor(sha, { advisories }), result: { status: 'needsInput', question: 'The consolidation record has 1 problem.', notPostedReason: null } })
    assert.equal(h.server.cache.getRun(id)?.status, 'failed')
    assert.equal(h.server.cache.getRun(id)?.note, `unattendedStop: The consolidation record has 1 problem. · advisory: ${advisories[0]}`)
  } finally {
    await h.cleanup()
  }
})
