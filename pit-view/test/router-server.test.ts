// test/router-server.test.ts
// the fix router through a started server (section 15 of DESIGN.md): a refresh finds a conflict and starts its fix in the session that knows the PR, the switch, the log, a question answered back to the session that asked, and the routes' refusals. The runner is a fake process; every session is invented
import assert from 'node:assert/strict'
import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { RouterView } from '../src/router.ts'
import type { RouterLogEntry } from '../src/routerstore.ts'
import { claudeProjectName } from '../src/sessionfiles.ts'
import { ask, startPlain } from './api-world.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeLaunch, fakeRunner, fakeTime, field, fixtureRunner, ok, reviewResult, singlePr, tempDir, updateResult, waitFor } from './helpers.ts'
import type { openPage1 } from './helpers.ts'

const { repo } = scenario
const head101 = 'e37eacd2ed3b5053796e287306e816198192777d'
const sessionId = 'c0000000-0000-4000-8000-000000000101'

// PR 101 conflicts with main, and has a standing change request
const conflicted = () => {
  const base = fixtureRunner()
  return fakeRunner(async (args) => {
    // a read of the one PR, as a run's end makes, says the same
    if ((field(args, 'query') ?? '').includes('query SinglePullRequest')) return ok(JSON.stringify(await singlePr(101, { patch: { mergeable: 'CONFLICTING' } })))
    const answer = await base.runner(args)
    if (!(field(args, 'query') ?? '').includes('query OpenPullRequests')) return answer
    const page = JSON.parse(answer.stdout) as Awaited<ReturnType<typeof openPage1>>
    for (const pr of page.data.repository!.pullRequests.nodes) if (pr.number === 101) pr.mergeable = 'CONFLICTING'
    return ok(JSON.stringify(page))
  })
}

const start = async (t: TestContext, { onByDefault = false, router, broken = false }: { onByDefault?: boolean, router?: Record<string, unknown>, broken?: boolean } = {}) => {
  const launch = fakeLaunch()
  let ids = 0
  launch.deps.newSessionId = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`
  // every session has a small file, as the runners leave them
  launch.deps.sessionFiles = () => async (_runner, run) => ({ path: `/invented/${run.sessionId}.jsonl`, bytes: 100 })
  const time = fakeTime()
  const spare = await tempDir()
  if (broken) await writeFile(join(spare.dir, 'work.sqlite'), 'invented: not a database, and longer than its header '.repeat(20))
  const plain = await startPlain({
    runner: conflicted(), config: { cloneDir: '~/dev/orbit', ...(router === undefined ? {} : { router }) },
    extra: { clock: time.clock, timers: time.timers, launch: launch.deps, routerOnByDefault: onByDefault, ...(broken ? { stateDir: spare.dir } : {}) },
  })
  t.after(async () => {
    await plain.cleanup()
    await spare.cleanup()
  })
  const { server, home } = plain
  const clone = join(home, 'dev', 'orbit')
  await mkdir(join(home, 'agents', 'output'), { recursive: true })
  await mkdir(join(clone, '.git'), { recursive: true })
  await writeFile(join(clone, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(clone, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:octo-example/orbit.git\n')
  // a desktop session that opened PR 101, quiet for ten minutes
  const file = join(home, '.claude', 'projects', claudeProjectName(clone), `${sessionId}.jsonl`)
  const at = new Date(time.clock.now() - 10 * 60_000)
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, [
    { type: 'user', cwd: clone, gitBranch: 'fix/webhook-retry', entrypoint: 'claude-desktop', sessionId, timestamp: '2026-10-14T15:00:00.000Z', message: { role: 'user', content: 'Invented request' } },
    { type: 'pr-link', sessionId, prNumber: 101, prUrl: 'https://github.com/octo-example/orbit/pull/101', prRepository: repo, timestamp: '2026-10-14T16:00:00.000Z' },
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(''))
  await utimes(file, at, at)
  // past the scan's freshness, so the next read sees it
  time.advance(20_000)
  const page = { 'X-Pit-View-Token': server.token, Origin: server.url }
  const send = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown, headers: Record<string, string> = page): Promise<{ status: number, body: T }> => {
    const answer = await ask(server.port, method, path, headers, body === undefined ? undefined : JSON.stringify(body))
    return { status: answer.status, body: JSON.parse(answer.body) as T }
  }
  const refresh = async (): Promise<void> => {
    await server.poller.idle()
    await ask(server.port, 'POST', '/api/refresh')
    await server.poller.idle()
    await server.router?.idle()
  }
  const view = async (): Promise<RouterView> => (await send<RouterView>('GET', '/api/router')).body
  const log = async (): Promise<unknown[][]> => (await send<{ entries: RouterLogEntry[] }>('GET', '/api/router/log')).body.entries.reverse().map((entry) => [entry.number, entry.kind, entry.decision, entry.reason, entry.mode, entry.runId])
  const of = async (kind: string) => (await view()).items.find((item) => item.kind === kind)
  const messageTo = (index: number): string => {
    const { request, writes } = launch.children[index]!
    return `${request.args.join('\n')}\n${writes.join('')}`
  }
  return { ...plain, launch, time, page, send, refresh, view, log, of, messageTo }
}

test('a refresh finds a conflict and starts its fix in the session that opened the PR, one fix at a time, and the log says so with the run and its context mode', async (t) => {
  const r = await start(t, { onByDefault: true })
  await r.refresh()
  assert.equal(r.launch.children.length, 1)
  const { args } = r.launch.children[0]!.request
  assert.equal(args[args.indexOf('--resume') + 1], sessionId)
  assert.match(r.messageTo(0), new RegExp(`/update-pr 101 --head=${head101} `))
  const [run] = r.server.cache.runsFor(repo, 101)
  assert.deepEqual((await r.view()).items.map((item) => [item.kind, item.state, item.runId, item.round]), [['conflict', 'routed', run!.id, 1], ['changesRequested', 'open', null, null]])
  assert.deepEqual(await r.log(), [
    [101, 'conflict', 'detected', null, null, null], [101, 'changesRequested', 'detected', null, null, null],
    [101, 'conflict', 'routed', null, 'fork', run!.id], [101, 'changesRequested', 'skipped', 'inFlight', null, null],
  ])
  const view = (await r.send<{ router: RouterView }>('GET', '/api/view')).body
  assert.equal(view.router.running, 1)
})

test('with the switch off nothing starts and what is seen still shows; the header\'s switch is saved in the config, starts the fix, and stops the next', async (t) => {
  const r = await start(t)
  await r.refresh()
  assert.equal(r.launch.children.length, 0)
  const off = await r.view()
  assert.deepEqual([off.enabled, off.items.map((item) => [item.kind, item.state])], [false, [['conflict', 'open'], ['changesRequested', 'open']]])
  assert.deepEqual((await r.log()).filter((line) => line[2] === 'skipped'), [[101, 'conflict', 'skipped', 'switchOff', null, null], [101, 'changesRequested', 'skipped', 'switchOff', null, null]])

  const on = await r.send<RouterView>('POST', '/api/router/switch', { enabled: true })
  assert.deepEqual([on.status, on.body.enabled], [200, true])
  await r.server.router!.idle()
  assert.equal(r.launch.children.length, 1)
  assert.deepEqual(JSON.parse(await readFile(join(r.configDir, 'config.json'), 'utf8')).router, { enabled: true })

  assert.equal((await r.send<RouterView>('POST', '/api/router/switch', { enabled: false })).body.enabled, false)
  await waitFor(() => r.server.cache.runsFor(repo, 101)[0]?.pid !== null)
  r.launch.children[0]!.exit(0)
  await r.server.launcher.settled(r.server.cache.runsFor(repo, 101)[0]!.id)
  await r.server.router!.idle()
  assert.equal(r.launch.children.length, 1, 'the change request is not taken while the switch is off')
})

test('a session\'s question needs the owner; the reply goes back to the session that asked, with the question, as its command again, and the log follows it', async (t) => {
  const r = await start(t, { router: { enabled: true, policies: { changesRequested: 'off' } } })
  await r.refresh()
  const [first] = r.server.cache.runsFor(repo, 101)
  const child = r.launch.children[0]!
  // the session's own file, as its runner writes it, so it can be continued
  const clone = join(r.home, 'dev', 'orbit')
  const own = join(r.home, '.claude', 'projects', claudeProjectName(clone), `${first!.sessionId}.jsonl`)
  await writeFile(own, `${JSON.stringify({ type: 'user', cwd: clone, gitBranch: 'fix/webhook-retry', entrypoint: 'sdk-cli', sessionId: first!.sessionId, timestamp: '2026-10-26T13:00:00.000Z', message: { role: 'user', content: 'Invented' } })}\n`)
  const quiet = new Date(r.time.clock.now() - 10 * 60_000)
  await utimes(own, quiet, quiet)
  await child.result(updateResult({ status: 'needsInput', pr: { number: 101, url: 'https://github.com/octo-example/orbit/pull/101' }, head: { sha: head101 }, pushed: null, notPushedReason: 'awaitingAnswer', question: 'Keep the old retry limit, or the new one?' }))
  child.exit(0)
  const settled = await r.server.launcher.settled(first!.id)
  assert.equal(settled.status, 'needsInput', settled.note ?? '')
  // past the scan's freshness, so the next read of the sessions sees the file
  r.time.advance(20_000)
  await waitFor(() => r.server.router!.view().needsYou === 1)
  await r.server.router!.idle()
  const asked = (await r.of('conflict'))!
  assert.deepEqual([asked.state, asked.reason, asked.question, asked.canReply], ['needsYou', 'question', 'Keep the old retry limit, or the new one?', true])
  assert.equal((await r.view()).needsYou, 1)

  const answer = await r.send('POST', `/api/router/attention/${asked.id}/reply`, { text: 'Keep the new one.' })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal(r.launch.children.length, 2)
  const { args } = r.launch.children[1]!.request
  assert.equal(args[args.indexOf('--resume') + 1], first!.sessionId)
  for (const words of [/Keep the old retry limit, or the new one\?/, /Keep the new one\./, new RegExp(`/update-pr 101 --head=${head101} `)]) assert.match(r.messageTo(1), words)
  const second = r.server.cache.runsFor(repo, 101).find((run) => run.id !== first!.id)!
  assert.deepEqual((await r.log()).filter((line) => line[1] === 'conflict').slice(-3), [
    [101, 'conflict', 'needsYou', 'question', 'fork', first!.id], [101, 'conflict', 'replied', null, null, first!.id], [101, 'conflict', 'started', null, 'resume', second.id],
  ])
})

test('a self-review\'s question needs the owner too, and the reply resumes the review\'s own session', async (t) => {
  const r = await start(t, { router: { enabled: false } })
  await r.refresh()
  const first = await r.server.launcher.start({ repo, number: 101, command: 'review-pr', args: ['101', '--no-post'], label: 'Self-review', runner: 'claude' })
  await r.launch.children[0]!.result(reviewResult({ status: 'needsInput', target: { repo, pr: 101 }, reviewed: { kind: 'commit', sha: head101 }, verdict: null, findings: [], posted: null, notPostedReason: 'noPost', report: null, question: 'Is the invented flag meant to stay?' }))
  r.launch.children[0]!.exit(0)
  const settled = await r.server.launcher.settled(first.id)
  assert.equal(settled.status, 'needsInput', settled.note ?? '')
  await waitFor(() => r.server.router!.view().needsYou === 1)
  await r.server.router!.idle()
  const asked = (await r.of('question'))!
  assert.deepEqual([asked.question, asked.canReply, asked.runId], ['Is the invented flag meant to stay?', true, first.id])
  const answer = await r.send('POST', `/api/router/attention/${asked.id}/reply`, { text: 'Yes, it stays.' })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  const { args } = r.launch.children[1]!.request
  assert.equal(args[args.indexOf('--resume') + 1], first.sessionId)
  for (const words of [/Is the invented flag meant to stay\?/, /Yes, it stays\./, /\/review-pr 101 --no-post /]) assert.match(r.messageTo(1), words)

  // that run dies with no result: the question is back, and a second answer goes to the same session
  const second = r.server.cache.runsFor(repo, 101).find((run) => run.id !== first.id)!
  r.launch.children[1]!.exit(1)
  assert.equal((await r.server.launcher.settled(second.id)).status, 'failed')
  await waitFor(() => r.server.router!.view().needsYou === 1)
  await r.server.router!.idle()
  const back = (await r.of('question'))!
  assert.deepEqual([back.id, back.question, back.canReply, back.runId], [asked.id, 'Is the invented flag meant to stay?', true, first.id])
  const retry = await r.send('POST', `/api/router/attention/${asked.id}/reply`, { text: 'Yes, keep it.' })
  assert.equal(retry.status, 200, JSON.stringify(retry.body))
  const again = r.launch.children[2]!.request.args
  assert.equal(again[again.indexOf('--resume') + 1], first.sessionId)
  assert.match(r.messageTo(2), /Yes, keep it\./)
})

test('the routes are held to the page, say what they want, and answer for a record that is not there', async (t) => {
  const r = await start(t)
  await r.refresh()
  const { id } = (await r.of('conflict'))!
  for (const [path, body] of [['/api/router/switch', { enabled: true }], [`/api/router/attention/${id}/start`, undefined], [`/api/router/attention/${id}/reply`, { text: 'x' }], [`/api/router/attention/${id}/dismiss`, undefined]] as const) {
    assert.equal((await r.send('POST', path, body, {})).status, 403, path)
    assert.equal((await r.send('POST', path, body, { ...r.page, Origin: 'https://elsewhere.example.test' })).status, 403, path)
  }
  assert.equal((await r.send('POST', '/api/router/switch', { enabled: 'yes' })).status, 400)
  assert.equal((await r.send('POST', '/api/router/switch', { enabled: true, extra: 1 })).status, 400)
  assert.equal((await r.send('POST', '/api/router/attention/999/start')).status, 404)
  assert.equal((await r.send('POST', `/api/router/attention/${id}/reply`, { text: 'x' })).status, 409)
  assert.equal((await r.send('POST', `/api/router/attention/${id}/reply`, { text: ' ' })).status, 400)
  assert.equal(r.launch.children.length, 0)

  assert.equal((await r.send('POST', `/api/router/attention/${id}/dismiss`)).status, 200)
  assert.equal(await r.of('conflict'), undefined)
  // the owner's Start works while the switch is off
  const change = (await r.of('changesRequested'))!
  assert.equal((await r.send('POST', `/api/router/attention/${change.id}/start`)).status, 200)
  assert.match(r.messageTo(0), /\/fix-pr 101 --source=remote /)
})

test('with a work store that cannot be opened there is no router: the page has none, and its routes say why', async (t) => {
  const r = await start(t, { onByDefault: true, broken: true })
  await r.refresh()
  assert.equal(r.server.router, null)
  assert.equal((await r.send<{ router: RouterView | null }>('GET', '/api/view')).body.router, null)
  for (const [method, path] of [['GET', '/api/router'], ['GET', '/api/router/log'], ['POST', '/api/router/switch']] as const) {
    const { status, body } = await r.send(method, path, method === 'POST' ? { enabled: true } : undefined)
    assert.deepEqual([status, /work store is not open/.test(String(body.error))], [503, true], path)
  }
  assert.equal(r.launch.children.length, 0)
})
