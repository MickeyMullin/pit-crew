// test/api.test.ts
// the API suite on a started server: the route table and its rules, the catalog against an independent reading of the server's code and DESIGN.md, the front door, a read token's view, a write token refused on every route that writes to GitHub, and a fake bearer-writable route that carries its token's name as the actor
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { catalogOf, patternOf, routeTable as realTable, tableProblems } from '../src/api.ts'
import type { ExtraRoute, RouteEntry } from '../src/api.ts'
import { mintSession, sessionCookieName } from '../src/signin.ts'
import { hashToken } from '../src/tokens.ts'
import { ask, proxyHost, startPlain } from './api-world.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeTime } from './helpers.ts'

const appDir = fileURLToPath(new URL('..', import.meta.url))
// the real table, read as plain entries
const routeTable: readonly RouteEntry[] = realTable
const readToken = 'pv_invented-read-token-for-the-api-tests-00001'
const writeToken = 'pv_invented-write-token-for-the-api-tests-0002'
const tokensFile = `${JSON.stringify([
  { name: 'reader', scope: 'read', sha256: hashToken(readToken), createdAt: '2026-12-01T09:00:00.000Z' },
  { name: 'builder', scope: 'write', sha256: hashToken(writeToken), createdAt: '2026-12-01T09:00:00.000Z' },
], null, 2)}\n`
const unknownToken = 'pv_invented-unknown-token-for-the-api-tests-003'
const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` })

// a sample path for an entry: each parameter filled with a value its handler accepts the shape of
const sampleOf = (entry: RouteEntry): string => {
  if (entry.match === 'fallback') return '/'
  const values: Record<string, string> = { number: '101', id: '1', name: 'PR-101.md', login: 'someone' }
  const path = entry.path.replace(/\{([a-z]+)\}/gi, (_all, name: string) => values[name] ?? 'x')
  return entry.id === 'events' ? `${path}?client=probe` : path
}

const githubWrites = ['prAction', 'runStart', 'runPost', 'sweepStart', 'sweepPost', 'runNow', 'configSave', 'deliver', 'routerSwitch', 'routerStart', 'routerReply', 'workStart', 'buildAnswer', 'queueSwitch', 'queueRun']

test('the route table is sound, and its rules refuse a GitHub write that takes a token, a write a read token may call, and a read that is not a GET', () => {
  assert.deepEqual(tableProblems(routeTable), [])
  const base: RouteEntry = { id: 'x', method: 'POST', path: '/api/x', match: 'exact', description: 'x', scope: 'write', writesGithub: true, bearer: 'none', page: 'token' }
  assert.deepEqual(tableProblems([{ ...base, bearer: 'write' }]), ['POST /api/x: writes to GitHub, so it must not accept a bearer token'])
  assert.deepEqual(tableProblems([{ ...base, bearer: 'read' }]), ['POST /api/x: writes to GitHub, so it must not accept a bearer token', 'POST /api/x: a write that a read token may call'])
  assert.deepEqual(tableProblems([{ ...base, writesGithub: false, scope: 'read' }]), ['POST /api/x: a read that is not a GET'])
  assert.deepEqual(tableProblems([base, { ...base, id: 'y' }]), ['POST /api/x: listed twice'])
  assert.deepEqual(tableProblems([{ ...base, path: '/api/x/{id}' }]), ['POST /api/x/{id}: match exact does not fit its path'])
})

// the audit, line by line: every route that is not a GET, and whether it writes to GitHub, or may under some setting
const audit: Record<string, boolean> = {
  clientState: false,
  refresh: false,
  getNew: false,
  prRefresh: false,
  prAction: true,
  runStart: true,
  runStop: false,
  runReread: false,
  runPost: true,
  runClearMark: false,
  sweepStart: true,
  sweepStop: false,
  sweepPost: true,
  runNow: true,
  configSave: true,
  signOut: false,
  workCreate: false,
  workLinkAdd: false,
  workLinkRemove: false,
  workChecklist: false,
  workVerify: false,
  workEstimate: false,
  workStart: true,
  buildAnswer: true,
  buildStop: false,
  intakePost: false,
  ticketsImport: false,
  ticketsViewer: false,
  researchStart: false,
  registerPatch: false,
  registerPromote: false,
  registerMerge: false,
  decisionAsk: false,
  handoffWrite: false,
  deliver: true,
  deliverStop: false,
  routerSwitch: true,
  routerStart: true,
  routerReply: true,
  routerDismiss: false,
  queueSwitch: true,
  queueRun: true,
}

// the writes a write token may call: work items and their estimates, the intake's, the CSV import's, and the decision model's ask, which write to the work store (and Dispatch) and never to GitHub
const bearerWrites = ['workCreate', 'workLinkAdd', 'workLinkRemove', 'workChecklist', 'workVerify', 'workEstimate', 'intakePost', 'registerPatch', 'registerPromote', 'registerMerge', 'ticketsImport', 'ticketsViewer', 'decisionAsk']

test('the audit: every POST, PUT, PATCH, and DELETE route is classified, and exactly these write to GitHub and take no token', () => {
  const writes = routeTable.filter((entry) => entry.method !== 'GET')
  assert.deepEqual(writes.map((entry) => entry.id).sort(), Object.keys(audit).sort())
  for (const entry of writes) {
    assert.ok(['POST', 'PUT', 'PATCH', 'DELETE'].includes(entry.method), `${entry.method} ${entry.path}`)
    assert.equal(entry.scope, 'write', `${entry.method} ${entry.path}`)
    assert.equal(entry.writesGithub, audit[entry.id], `${entry.method} ${entry.path}`)
  }
  assert.deepEqual(routeTable.filter((entry) => entry.writesGithub).map((entry) => entry.id).sort(), [...githubWrites].sort())
  for (const entry of routeTable) {
    if (entry.writesGithub) assert.equal(entry.bearer, 'none', `${entry.method} ${entry.path}`)
    // only local/Dispatch writes in bearerWrites take a write token, and never a read token
    if (entry.scope === 'write') assert.equal(entry.bearer, bearerWrites.includes(entry.id) ? 'write' : 'none', `${entry.method} ${entry.path}`)
  }
})

test('the catalog path is the dispatcher\'s pattern: each parameter is one path segment and nothing else is a pattern', () => {
  for (const entry of routeTable) {
    const pattern = patternOf(entry)
    if (entry.match === 'fallback') {
      assert.ok(pattern.test('/') && pattern.test('/app.ts') && pattern.test('/auth/other') && !pattern.test('/api') && !pattern.test('/api/view'))
      continue
    }
    assert.ok(pattern.test(sampleOf(entry).split('?')[0] ?? ''), entry.path)
    assert.ok(!pattern.test(`${entry.path.replace(/\{[a-z]+\}/gi, '1')}/more`), entry.path)
    if (entry.match === 'parameters') assert.ok(!pattern.test(entry.path.replace(/\{[a-z]+\}/gi, 'a/b')), entry.path)
  }
})

// every place the server's code names a path or compares a URL against a pattern, read from the source rather than the table
const pathLiterals = (source: string): string[] => [...source.matchAll(/['"`](\/(?:api|auth)(?:\/[^'"`$\s?]*)?)['"`?]/g)].map((match) => match[1] ?? '')
const anchoredRegexes = (source: string): string[] => [...source.matchAll(/\/\^\\\/[^\n]*?[^\\]\/[a-z]*(?=[,)\s])/g)].map((match) => match[0])

test('the catalog lists every route the server answers: read independently from src/server.ts, src/api.ts, and DESIGN.md', async () => {
  const server = await readFile(join(appDir, 'src', 'server.ts'), 'utf8')
  const api = await readFile(join(appDir, 'src', 'api.ts'), 'utf8')
  const design = await readFile(join(appDir, 'DESIGN.md'), 'utf8')
  const tablePaths = new Set(routeTable.map((entry) => entry.path))
  const normalize = (path: string): string => path.replace(/\{[a-z]+\}|<[^>]+>/gi, '{}')
  const tableShapes = new Set(routeTable.map((entry) => `${entry.method} ${normalize(entry.path)}`))
  // no path regex outside the table: the server matches URLs only through it
  assert.deepEqual(anchoredRegexes(server), [], 'src/server.ts compares a URL against a pattern of its own')
  // api.ts holds exactly one pattern of its own, the static fallback's, and it is that entry's
  const ownPatterns = anchoredRegexes(api)
  assert.deepEqual(ownPatterns, ['/^\\/(?!api(?:\\/|$))/'])
  assert.equal(patternOf(routeTable.find((entry) => entry.match === 'fallback') as RouteEntry).source, '^\\/(?!api(?:\\/|$))')
  // every path the server's code names is a table path, or the one non-route use named here
  const notRoutes = new Map([
    ['/api/', 'the signed-out page test: whether a path is outside /api'],
  ])
  for (const literal of pathLiterals(server)) {
    assert.ok(tablePaths.has(literal) || notRoutes.has(literal), `src/server.ts names ${literal}, which is no route in the table`)
  }
  // the server dispatches nowhere but through the table: one http server, one route list, no second map of paths
  assert.equal([...server.matchAll(/createServer\(/g)].length, 1)
  assert.doesNotMatch(server, /authRoutes|const routes: Route\[\]/)
  // every route DESIGN.md names is in the table, its parameters aside
  const named = [...design.matchAll(/`(GET|POST|PUT|PATCH|DELETE) (\/[^`\s?[]*)/g)].map((match) => `${match[1]} ${normalize(match[2] ?? '')}`)
  assert.ok(named.length > 30)
  for (const route of new Set(named)) {
    const path = route.slice(route.indexOf(' ') + 1)
    const servedStatic = route.startsWith('GET ') && !path.startsWith('/api') && !path.startsWith('/auth/')
    assert.ok(tableShapes.has(route) || servedStatic, `DESIGN.md names ${route}, which is no route in the table`)
  }
})

test('every table entry is answered on a started server: none gets the dispatcher\'s 404, and a path outside the table does', async () => {
  const { server, cleanup } = await startPlain({ allowedHosts: [proxyHost] })
  try {
    for (const entry of routeTable) {
      const headers: Record<string, string> = entry.proxyOnly === true
        ? { Host: proxyHost, 'X-Forwarded-Proto': 'https', Origin: `https://${proxyHost}` }
        : { 'X-Pit-View-Token': server.token, Origin: server.url }
      const answer = await ask(server.port, entry.method, sampleOf(entry), headers)
      assert.ok(!(answer.status === 404 && answer.body === '{"error":"not found"}'), `${entry.method} ${entry.path} answered as no route`)
      assert.notEqual(answer.status, 405, `${entry.method} ${entry.path}`)
    }
    assert.deepEqual(await ask(server.port, 'GET', '/api/nope').then((answer) => [answer.status, answer.body]), [404, '{"error":"not found"}'])
  } finally {
    await cleanup()
  }
})

test('GET /api is the front door and GET /api/routes the catalog, made from the table the server dispatches from; with no credentials both answer as any read does', async () => {
  const { server, cleanup } = await startPlain()
  try {
    const pkg = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8')) as { version: string }
    const door = await ask(server.port, 'GET', '/api')
    assert.equal(door.status, 200)
    assert.equal(door.type, 'application/json; charset=utf-8')
    const front = JSON.parse(door.body) as Record<string, unknown>
    assert.equal(front.name, 'Pit View')
    assert.equal(front.version, pkg.version)
    assert.equal(front.catalog, '/api/routes')
    assert.match(JSON.stringify(front.authentication), /Authorization: Bearer <token>/)
    assert.match(JSON.stringify(front.authentication), /pnpm token:new <name> <scope>/)
    const listed = await ask(server.port, 'GET', '/api/routes')
    assert.equal(listed.status, 200)
    const catalog = JSON.parse(listed.body) as { routes: Record<string, unknown>[] }
    assert.deepEqual(catalog, catalogOf(routeTable))
    assert.equal(catalog.routes.length, routeTable.length)
    for (const route of catalog.routes) {
      assert.deepEqual(Object.keys(route).filter((key) => key !== 'proxyOnly').sort(), ['bearer', 'description', 'match', 'method', 'page', 'path', 'scope', 'writesGithub'])
    }
    const byPath = new Map(catalog.routes.map((route) => [`${String(route.method)} ${String(route.path)}`, route]))
    assert.equal(byPath.get('GET /*')?.match, 'fallback')
    assert.equal(byPath.get('GET /api/events')?.match, 'stream')
    assert.equal(byPath.get('POST /api/prs/{number}/runs')?.match, 'parameters')
    assert.equal(byPath.get('POST /api/prs/{number}/actions')?.writesGithub, true)
    assert.equal(byPath.get('GET /auth/sign-in')?.proxyOnly, true)
  } finally {
    await cleanup()
  }
})

test('a read token can fetch the view: the same body a page request gets, while no token and no page session answer exactly as before', async () => {
  const { server, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile } })
  try {
    const page = await ask(server.port, 'GET', '/api/view', { 'X-Pit-View-Token': server.token, Origin: server.url })
    const plain = await ask(server.port, 'GET', '/api/view')
    const token = await ask(server.port, 'GET', '/api/view', bearer(readToken))
    assert.equal(token.status, 200)
    assert.equal(token.type, page.type)
    assert.deepEqual(JSON.parse(token.body), JSON.parse(page.body))
    assert.deepEqual(JSON.parse(plain.body), JSON.parse(page.body))
    // the token was checked, not ignored: one the server does not know gets no view
    assert.equal((await ask(server.port, 'GET', '/api/view', bearer('pv_not-a-token-anyone-made'))).status, 401)
    // a write token reads too
    assert.deepEqual(JSON.parse((await ask(server.port, 'GET', '/api/view', bearer(writeToken))).body), JSON.parse(page.body))
    // every read a bearer may call answers a read token, never with the gate's refusal
    for (const entry of routeTable.filter((candidate) => candidate.bearer === 'read')) {
      const answer = await ask(server.port, entry.method, sampleOf(entry), bearer(readToken))
      assert.ok(answer.status !== 401 && answer.status !== 403, `${entry.method} ${entry.path}: ${answer.status} ${answer.body}`)
    }
  } finally {
    await cleanup()
  }
})

test('a write token is refused on every route that writes to GitHub, with the page token and Origin beside it or not, and nothing reaches gh or a runner', async () => {
  const { server, runner, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile } })
  try {
    const before = runner.calls.length
    const walked: string[] = []
    for (const entry of routeTable.filter((candidate) => candidate.writesGithub)) {
      for (const headers of [bearer(writeToken), { ...bearer(writeToken), 'X-Pit-View-Token': server.token, Origin: server.url }, { ...bearer(writeToken), Origin: 'http://evil.example.test' }]) {
        const answer = await ask(server.port, entry.method, sampleOf(entry), headers, '{}')
        assert.equal(answer.status, 403, `${entry.method} ${entry.path}`)
        assert.deepEqual(JSON.parse(answer.body), { error: `${entry.method} ${entry.path} writes to GitHub, and no bearer token is accepted there; it is the Pit View page's confirmed click` })
      }
      walked.push(entry.id)
    }
    assert.deepEqual(walked.sort(), [...githubWrites].sort())
    assert.equal(runner.calls.length, before, 'no gh call was made')
    assert.equal(server.launcher.queueing().review, false)
    assert.deepEqual(server.cache.runsFor(scenario.repo, 101), [], 'no run was started')
  } finally {
    await cleanup()
  }
})

test("a review in tandem's start and its Retry are the run start's entry, and its post the run post's: a GitHub write each, refused to a bearer token and to a request without the page's token, with nothing started", async () => {
  const { server, runner, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile } })
  try {
    const entryOf = (id: string): RouteEntry => routeTable.find((entry) => entry.id === id) as RouteEntry
    assert.deepEqual([entryOf('runStart'), entryOf('runPost')].map(({ writesGithub, bearer, page }) => ({ writesGithub, bearer, page })), [{ writesGithub: true, bearer: 'none', page: 'token' }, { writesGithub: true, bearer: 'none', page: 'token+origin' }])
    assert.match(entryOf('runStart').description, /Retry/)
    assert.match(entryOf('runList').description, /consolidation record/)
    assert.match(entryOf('runPost').description, /check before any post/)
    const before = runner.calls.length
    const retry = JSON.stringify({ kind: 'tandem', repo: scenario.repo, viewer: scenario.viewer, retryOf: 1 })
    const start = await ask(server.port, 'POST', '/api/prs/101/runs', { Origin: server.url }, retry)
    assert.equal(start.status, 403)
    assert.deepEqual(JSON.parse(start.body), { error: 'missing or wrong Pit View token; reload the page' })
    for (const token of [readToken, writeToken]) {
      const asBearer = await ask(server.port, 'POST', '/api/prs/101/runs', { ...bearer(token), 'X-Pit-View-Token': server.token, Origin: server.url }, retry)
      assert.equal(asBearer.status, 403)
      assert.deepEqual(JSON.parse(asBearer.body), { error: "POST /api/prs/{number}/runs writes to GitHub, and no bearer token is accepted there; it is the Pit View page's confirmed click" })
    }
    const post = await ask(server.port, 'POST', '/api/runs/1/post', { 'X-Pit-View-Token': server.token }, '{}')
    assert.equal(post.status, 403)
    assert.deepEqual(JSON.parse(post.body), { error: 'missing Origin header; use the Pit View page' })
    assert.equal(runner.calls.length, before, 'no gh call was made')
    assert.deepEqual(server.cache.runsFor(scenario.repo, 101), [], 'no run was started')
  } finally {
    await cleanup()
  }
})

test('every route that takes no bearer token refuses one, even beside the page token; the pages are among them, since each carries the page token', async () => {
  const { server, cleanup } = await startPlain({ allowedHosts: [], files: { 'tokens.json': tokensFile } })
  try {
    for (const entry of routeTable.filter((candidate) => candidate.bearer === 'none' && candidate.proxyOnly !== true)) {
      for (const token of [readToken, writeToken, 'pv_not-a-token-anyone-made']) {
        const answer = await ask(server.port, entry.method, sampleOf(entry), { ...bearer(token), 'X-Pit-View-Token': server.token, Origin: server.url })
        assert.equal(answer.status, 403, `${entry.method} ${entry.path}`)
        assert.match(JSON.parse(answer.body).error as string, /bearer token/)
      }
    }
    const page = await ask(server.port, 'GET', '/', bearer(readToken))
    assert.equal(page.status, 403)
    assert.ok(!page.body.includes(server.token), 'no page token reaches a bearer')
  } finally {
    await cleanup()
  }
})

test('a bearer the server does not know is 401 with a Bearer challenge, an empty one too; another scheme is ignored as it always was', async () => {
  const { server, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile } })
  try {
    for (const header of ['Bearer pv_not-a-token-anyone-made', 'Bearer', 'bearer   ', `Bearer ${hashToken(readToken)}`, `Bearer ${readToken}x`]) {
      const answer = await ask(server.port, 'GET', '/api/view', { Authorization: header })
      assert.equal(answer.status, 401, header)
      assert.equal(answer.wwwAuthenticate, 'Bearer', header)
      assert.deepEqual(JSON.parse(answer.body), { error: 'bearer token refused: Pit View does not know it' })
    }
    assert.equal((await ask(server.port, 'GET', '/api/view', { Authorization: `bearer ${readToken}` })).status, 200, 'the scheme is case-insensitive')
    assert.equal((await ask(server.port, 'GET', '/api/view', { Authorization: 'Basic dXNlcjpwYXNz' })).status, 200)
    assert.deepEqual(JSON.parse((await ask(server.port, 'POST', '/api/runs/1/stop', { Authorization: 'Basic dXNlcjpwYXNz' })).body), { error: 'missing or wrong Pit View token; reload the page' })
  } finally {
    await cleanup()
  }
})

test('a tokens.json that cannot be trusted refuses every bearer and is logged once, naming the file and never its contents; fixed, it works without a restart', async () => {
  const { server, configDir, logs, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile } })
  try {
    const path = join(configDir, 'tokens.json')
    assert.equal((await ask(server.port, 'GET', '/api/view', bearer(readToken))).status, 200)
    await chmod(path, 0o644)
    for (let index = 0; index < 3; index += 1) {
      const answer = await ask(server.port, 'GET', '/api/view', bearer(readToken))
      assert.equal(answer.status, 401)
      assert.deepEqual(JSON.parse(answer.body), { error: "bearer token refused: tokens.json cannot be used now; the server's log says why" })
    }
    const lines = logs.filter((line) => line.startsWith('tokens: '))
    assert.deepEqual(lines, ['tokens: every bearer token is refused: ~/.config/pit-view/tokens.json has mode 0644; it must be 0600 (chmod 600 ~/.config/pit-view/tokens.json)'])
    // a page without a bearer is not affected
    assert.equal((await ask(server.port, 'GET', '/api/view')).status, 200)
    await chmod(path, 0o600)
    assert.equal((await ask(server.port, 'GET', '/api/view', bearer(readToken))).status, 200)
    // a token added now works at once
    const later = 'pv_invented-later-token-for-the-api-tests-0003'
    await writeFile(path, `${JSON.stringify([...JSON.parse(tokensFile) as unknown[], { name: 'later', scope: 'read', sha256: hashToken(later), createdAt: '2026-12-02T09:00:00.000Z' }])}\n`, { mode: 0o600 })
    assert.equal((await ask(server.port, 'GET', '/api/view', bearer(later))).status, 200)
    for (const line of logs) assert.ok(!line.includes(readToken) && !line.includes(hashToken(readToken)), line)
  } finally {
    await cleanup()
  }
})

test('through the proxy a bearer token does not stand in for the viewer\'s session', async () => {
  const { server, cleanup } = await startPlain({ allowedHosts: [proxyHost], files: { 'tokens.json': tokensFile } })
  try {
    const answer = await ask(server.port, 'GET', '/api/view', { ...bearer(readToken), Host: proxyHost, 'X-Forwarded-Proto': 'https' })
    assert.equal(answer.status, 401)
    assert.match(JSON.parse(answer.body).error as string, /^sign-in is not available/)
  } finally {
    await cleanup()
  }
})

test('through the proxy with a valid session, a bearer token is still judged by its route: a known read token reads, an unknown one is 401, and a route that takes no token refuses it though the session would have passed', async () => {
  const key = randomBytes(32)
  const time = fakeTime()
  const files = { 'tokens.json': tokensFile, 'oauth.json': JSON.stringify({ clientId: 'Ov23liFAKEapitests0001', clientSecret: 'fake-secret-for-the-api-tests-0123456789abcdef' }), 'session.key': `${key.toString('base64url')}\n` }
  const { server, cleanup } = await startPlain({ allowedHosts: [proxyHost], files, extra: { clock: time.clock, timers: time.timers } })
  try {
    const proxied = { Host: proxyHost, 'X-Forwarded-Proto': 'https', Cookie: `${sessionCookieName}=${mintSession(key, scenario.viewer, time.clock.now())}` }
    const page = await ask(server.port, 'GET', '/api/view', proxied)
    assert.equal(page.status, 200, page.body)
    const read = await ask(server.port, 'GET', '/api/view', { ...proxied, ...bearer(readToken) })
    assert.equal(read.status, 200, read.body)
    assert.deepEqual(JSON.parse(read.body), JSON.parse(page.body))
    const unknown = await ask(server.port, 'GET', '/api/view', { ...proxied, ...bearer(unknownToken) })
    assert.equal(unknown.status, 401, 'the session does not rescue a token Pit View does not know')
    assert.equal(unknown.wwwAuthenticate, 'Bearer')
    assert.deepEqual(JSON.parse(unknown.body), { error: 'bearer token refused: Pit View does not know it' })
    const origin = `https://${proxyHost}`
    assert.equal((await ask(server.port, 'POST', '/api/refresh', { ...proxied, Origin: origin })).status, 200, 'the session alone may refresh')
    const refused = await ask(server.port, 'POST', '/api/refresh', { ...proxied, Origin: origin, ...bearer(writeToken) })
    assert.equal(refused.status, 403, 'a route that takes no token refuses one beside a valid session')
    assert.match(JSON.parse(refused.body).error as string, /takes no bearer token/)
  } finally {
    await cleanup()
  }
})

// a route no real entry is yet: a write a write token may call, which says who asked
const echo: ExtraRoute = {
  entry: { id: 'echoActor', method: 'POST', path: '/api/test/actor', match: 'exact', description: 'A test route that answers who asked.', scope: 'write', writesGithub: false, bearer: 'write', page: 'token+origin' },
  handle: (_req, res, _url, _match, context) => {
    const text = JSON.stringify({ actor: context.actor })
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
    res.end(text)
  },
}

test('a bearer-writable route: a write token reaches it with its name as the actor and stands in for the page token and Origin; a read token cannot; a page still needs both', async () => {
  const { server, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile }, extra: { extraRoutes: [echo] } })
  try {
    const asWriter = await ask(server.port, 'POST', '/api/test/actor', bearer(writeToken))
    assert.equal(asWriter.status, 200, asWriter.body)
    assert.deepEqual(JSON.parse(asWriter.body), { actor: { kind: 'token', name: 'builder', scope: 'write' } })
    const foreign = await ask(server.port, 'POST', '/api/test/actor', { ...bearer(writeToken), Origin: 'http://evil.example.test' })
    assert.equal(foreign.status, 200, 'a bearer satisfies the Origin check')
    const asReader = await ask(server.port, 'POST', '/api/test/actor', bearer(readToken))
    assert.equal(asReader.status, 403)
    assert.deepEqual(JSON.parse(asReader.body), { error: 'token reader has scope read; POST /api/test/actor needs a write token' })
    const unknown = await ask(server.port, 'POST', '/api/test/actor', bearer('pv_not-a-token-anyone-made'))
    assert.equal(unknown.status, 401)
    assert.deepEqual(JSON.parse((await ask(server.port, 'POST', '/api/test/actor')).body), { error: 'missing Origin header; use the Pit View page' })
    assert.deepEqual(JSON.parse((await ask(server.port, 'POST', '/api/test/actor', { Origin: server.url })).body), { error: 'missing or wrong Pit View token; reload the page' })
    assert.deepEqual(JSON.parse((await ask(server.port, 'POST', '/api/test/actor', { Origin: 'http://evil.example.test', 'X-Pit-View-Token': server.token })).body), { error: 'cross-origin request refused' })
    const asPage = await ask(server.port, 'POST', '/api/test/actor', { Origin: server.url, 'X-Pit-View-Token': server.token })
    assert.deepEqual(JSON.parse(asPage.body), { actor: { kind: 'page' } })
    // the catalog is the table the server dispatches from, its extra route included
    const catalog = JSON.parse((await ask(server.port, 'GET', '/api/routes')).body) as { routes: { path: string, bearer: string }[] }
    assert.deepEqual(catalog.routes.find((route) => route.path === '/api/test/actor')?.bearer, 'write')
  } finally {
    await cleanup()
  }
})

test('a server refuses to start with a route that writes to GitHub and takes a token', async () => {
  const unsound: ExtraRoute = { ...echo, entry: { ...echo.entry, writesGithub: true } }
  await assert.rejects(startPlain({ extra: { extraRoutes: [unsound] } }), /writes to GitHub, so it must not accept a bearer token/)
})
