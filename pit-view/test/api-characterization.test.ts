// test/api-characterization.test.ts
// what every route answers a request that carries no bearer token, pinned before the route table replaced the server's own list: with no credentials, with the page's token and Origin, with a foreign Origin, and through the proxy with no session. A request without a bearer must get exactly these answers whatever the table changes
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { test } from 'node:test'
import { ask, proxyHost, startPlain } from './api-world.ts'
import type { Answer } from './api-world.ts'
import { scenario } from './fixtures/scenario.ts'

const jsonType = 'application/json; charset=utf-8'
const htmlType = 'text/html; charset=utf-8'
const streamType = 'text/event-stream; charset=utf-8'

// what one request is expected to answer: its status and type, and for a refusal its exact body
type Expect = { status: number, type?: string, error?: string, allow?: string }

const tokenRefusal: Expect = { status: 403, error: 'missing or wrong Pit View token; reload the page' }
const originRefusal: Expect = { status: 403, error: 'missing Origin header; use the Pit View page' }
const crossOrigin: Expect = { status: 403, error: 'cross-origin request refused' }
const ok: Expect = { status: 200, type: jsonType }
const noBodyJson: Expect = { status: 415, error: 'send the body as application/json' }
const notFound: Expect = { status: 404, error: 'not found' }
const loopbackAuth: Expect = { status: 404, error: 'not found: loopback needs no sign-in' }

// every route the server answered before the table, and the paths it refused, by credentials
const cases: { method: string, path: string, none: Expect, page: Expect, foreign: Expect }[] = [
  { method: 'GET', path: '/api/view', none: ok, page: ok, foreign: ok },
  { method: 'GET', path: '/api/events?client=abc', none: { status: 200, type: streamType }, page: { status: 200, type: streamType }, foreign: { status: 200, type: streamType } },
  { method: 'POST', path: '/api/clients/abc', none: noBodyJson, page: noBodyJson, foreign: crossOrigin },
  { method: 'POST', path: '/api/refresh', none: ok, page: ok, foreign: crossOrigin },
  { method: 'POST', path: '/api/prs/new', none: ok, page: ok, foreign: crossOrigin },
  { method: 'POST', path: '/api/prs/101/refresh', none: ok, page: ok, foreign: crossOrigin },
  { method: 'POST', path: '/api/prs/101/actions', none: originRefusal, page: noBodyJson, foreign: crossOrigin },
  { method: 'POST', path: '/api/prs/101/runs', none: tokenRefusal, page: { status: 400 }, foreign: crossOrigin },
  { method: 'GET', path: '/api/prs/101/runs', none: ok, page: ok, foreign: ok },
  { method: 'GET', path: '/api/prs/101/reports', none: ok, page: ok, foreign: ok },
  { method: 'GET', path: '/api/prs/101/last', none: ok, page: ok, foreign: ok },
  { method: 'GET', path: '/api/closed?from=2026-10-26&to=2026-10-27', none: ok, page: ok, foreign: ok },
  { method: 'GET', path: '/api/reports/PR-101.md', none: { status: 404, error: 'no report named PR-101.md' }, page: { status: 404, error: 'no report named PR-101.md' }, foreign: { status: 404, error: 'no report named PR-101.md' } },
  { method: 'POST', path: '/api/runs/1/stop', none: tokenRefusal, page: { status: 404, error: 'run 1 does not exist' }, foreign: crossOrigin },
  { method: 'POST', path: '/api/runs/1/reread', none: tokenRefusal, page: noBodyJson, foreign: crossOrigin },
  { method: 'POST', path: '/api/runs/1/post', none: originRefusal, page: noBodyJson, foreign: crossOrigin },
  { method: 'POST', path: '/api/sweeps', none: tokenRefusal, page: { status: 422, error: `set cloneDir in the config to your local clone of ${scenario.repo} before starting a run` }, foreign: crossOrigin },
  { method: 'GET', path: '/api/sweeps', none: ok, page: ok, foreign: ok },
  { method: 'POST', path: '/api/sweeps/1/stop', none: tokenRefusal, page: { status: 404, error: 'sweep 1 does not exist' }, foreign: crossOrigin },
  { method: 'POST', path: '/api/sweeps/1/post', none: originRefusal, page: noBodyJson, foreign: crossOrigin },
  { method: 'GET', path: '/api/auto-review/ticks', none: ok, page: ok, foreign: ok },
  { method: 'GET', path: '/api/auto-review/log', none: ok, page: ok, foreign: ok },
  { method: 'GET', path: '/api/notifications', none: ok, page: ok, foreign: ok },
  { method: 'POST', path: '/api/auto-review/run', none: originRefusal, page: { status: 409, error: 'auto-review is off; turn it on in Settings first' }, foreign: crossOrigin },
  { method: 'GET', path: '/api/models', none: ok, page: ok, foreign: ok },
  { method: 'GET', path: '/api/instance', none: ok, page: ok, foreign: ok },
  { method: 'GET', path: '/api/openrouter-key', none: ok, page: ok, foreign: ok },
  { method: 'GET', path: '/api/config', none: ok, page: ok, foreign: ok },
  { method: 'PUT', path: '/api/config', none: originRefusal, page: noBodyJson, foreign: crossOrigin },
  { method: 'GET', path: '/api/people/suggestions', none: ok, page: ok, foreign: ok },
  { method: 'GET', path: '/api/avatar/someone', none: { status: 404, error: 'no local avatar for this login' }, page: { status: 404, error: 'no local avatar for this login' }, foreign: { status: 404, error: 'no local avatar for this login' } },
  { method: 'GET', path: '/', none: { status: 200, type: htmlType }, page: { status: 200, type: htmlType }, foreign: { status: 200, type: htmlType } },
  { method: 'GET', path: '/index.html', none: { status: 200, type: htmlType }, page: { status: 200, type: htmlType }, foreign: { status: 200, type: htmlType } },
  { method: 'GET', path: '/missing.css', none: notFound, page: notFound, foreign: notFound },
  { method: 'GET', path: '/auth/sign-in', none: loopbackAuth, page: loopbackAuth, foreign: loopbackAuth },
  { method: 'GET', path: '/auth/callback', none: loopbackAuth, page: loopbackAuth, foreign: loopbackAuth },
  { method: 'POST', path: '/auth/sign-out', none: loopbackAuth, page: loopbackAuth, foreign: crossOrigin },
  { method: 'GET', path: '/api/nope', none: notFound, page: notFound, foreign: notFound },
  { method: 'POST', path: '/api/view', none: { status: 405, error: 'method not allowed', allow: 'GET' }, page: { status: 405, error: 'method not allowed', allow: 'GET' }, foreign: crossOrigin },
  { method: 'DELETE', path: '/api/config', none: { status: 405, error: 'method not allowed', allow: 'GET, PUT' }, page: { status: 405, error: 'method not allowed', allow: 'GET, PUT' }, foreign: crossOrigin },
  { method: 'DELETE', path: '/api/sweeps', none: { status: 405, error: 'method not allowed', allow: 'POST, GET' }, page: { status: 405, error: 'method not allowed', allow: 'POST, GET' }, foreign: crossOrigin },
  { method: 'PUT', path: '/api/prs/101/runs', none: { status: 405, error: 'method not allowed', allow: 'POST, GET' }, page: { status: 405, error: 'method not allowed', allow: 'POST, GET' }, foreign: crossOrigin },
  { method: 'HEAD', path: '/api/view', none: { status: 405, allow: 'GET' }, page: { status: 405, allow: 'GET' }, foreign: { status: 403 } },
]

const check = (label: string, answer: Answer, expect: Expect): void => {
  assert.equal(answer.status, expect.status, `${label}: status (${answer.body.slice(0, 200)})`)
  if (expect.type !== undefined) assert.equal(answer.type, expect.type, `${label}: type`)
  if (expect.error !== undefined) assert.deepEqual(JSON.parse(answer.body), { error: expect.error }, `${label}: body`)
  if (expect.error !== undefined) assert.equal(answer.type, jsonType, `${label}: an error is JSON`)
  if (expect.allow !== undefined) assert.equal(answer.allow, expect.allow, `${label}: Allow`)
  assert.equal(answer.wwwAuthenticate, undefined, `${label}: no request without a bearer is asked for one`)
}

// The whole answer of every case, stored in test/fixtures/api-characterization.json: the status, every header the server sets, and the body, JSON parsed or text exact. It was recorded against the server without the route table (master as this branch last merged it) and is the pre-change answer; never record it again to make a change pass. Recording is PIT_VIEW_RECORD_CHARACTERIZATION=1, for a new route's case only.
const storedPath = new URL('./fixtures/api-characterization.json', import.meta.url)
const recording = process.env.PIT_VIEW_RECORD_CHARACTERIZATION === '1'
type Whole = { status: number, headers: Record<string, string | string[]>, body: unknown }
// headers that belong to the connection or the moment, not to the route: the date, the connection's own, and Content-Length, which follows from the body compared whole
const transient = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding', 'content-length'])

// the three things that differ from one start to the next, and only these, are written as placeholders: the ephemeral port, the per-start page token, and the temp home's path
const normalize = (text: string, server: { port: number, token: string }, home: string): string =>
  text.split(home).join('{home}').split(server.token).join('{page-token}').split(`:${server.port}`).join(':{port}')

const wholeOf = (answer: Answer, server: { port: number, token: string }, home: string): Whole => {
  const headers: Record<string, string | string[]> = {}
  for (const name of Object.keys(answer.headers).sort()) {
    const value = answer.headers[name]
    if (transient.has(name) || value === undefined) continue
    headers[name] = Array.isArray(value) ? value.map((item) => normalize(item, server, home)) : normalize(value, server, home)
  }
  const text = normalize(answer.body, server, home)
  // an event stream is answered as soon as its headers arrive, so its body is not compared; every other body is, JSON as parsed and anything else as exact text
  const body = answer.type.startsWith('application/json') && text !== '' ? JSON.parse(text) as unknown : text
  // one field carries the process: GET /api/instance's pid, the test runner's own, written as a placeholder when it is that
  if (typeof body === 'object' && body !== null && (body as { pid?: unknown }).pid === process.pid) (body as { pid: unknown }).pid = '{pid}'
  return { status: answer.status, headers, body }
}

const wholes: Record<string, Whole> = {}

for (const variant of ['none', 'page', 'foreign'] as const) {
  test(`characterization on loopback, ${variant === 'none' ? 'no credentials' : variant === 'page' ? 'the page token and Origin' : 'a foreign Origin'}: every route answers as it did before the table, status, headers, and body`, async () => {
    const stored = recording ? {} : JSON.parse(await readFile(storedPath, 'utf8')) as Record<string, Whole>
    const { server, home, cleanup } = await startPlain()
    try {
      const headers: Record<string, string> = variant === 'page' ? { 'X-Pit-View-Token': server.token, Origin: server.url } : variant === 'foreign' ? { Origin: 'http://evil.example.test' } : {}
      // the refresh cycle a start begins, and any a case begins, settles before the next request, so a body never depends on how far a cycle got (POST /api/refresh answers the cycle it started or joined)
      await server.poller.idle()
      for (const entry of cases) {
        const label = `${variant} ${entry.method} ${entry.path}`
        const answer = await ask(server.port, entry.method, entry.path, headers)
        await server.poller.idle()
        check(label, answer, entry[variant])
        const whole = wholeOf(answer, server, home)
        if (recording) wholes[label] = whole
        else assert.deepEqual(whole, stored[label], `${label}: the whole answer`)
      }
      if (!recording) assert.equal(Object.keys(stored).filter((label) => label.startsWith(`${variant} `)).length, cases.length, 'every stored answer has its case')
    } finally {
      await cleanup()
    }
  })
}

test('characterization: the stored answers are written when recording', { skip: !recording }, async () => {
  await writeFile(storedPath, `${JSON.stringify(wholes, null, 2)}\n`)
})

test('characterization on loopback: a page served carries the page token, and a refresh answers its cycle', async () => {
  const { server, cleanup } = await startPlain()
  try {
    const page = await ask(server.port, 'GET', '/')
    assert.match(page.body, new RegExp(`<meta name="pit-view-token" content="${server.token}">`))
    const refreshed = JSON.parse((await ask(server.port, 'POST', '/api/refresh')).body) as Record<string, unknown>
    assert.deepEqual(Object.keys(refreshed).sort(), ['cycle', 'started'])
  } finally {
    await cleanup()
  }
})

test('characterization through the proxy with no session: every API route is 401, a page is 503 while sign-in is not set up, and sign-out needs its Origin', async () => {
  const { server, cleanup } = await startPlain({ allowedHosts: [proxyHost] })
  try {
    const unavailable = 'sign-in is not available: ~/.config/pit-view/oauth.json does not exist; sign-in is not set up'
    for (const entry of cases) {
      if (entry.path === '/' || entry.path === '/index.html' || entry.path.startsWith('/auth/')) continue
      const answer = await ask(server.port, entry.method, entry.path, { Host: proxyHost, 'X-Forwarded-Proto': 'https' })
      assert.equal(answer.status, 401, `${entry.method} ${entry.path}`)
      if (entry.method !== 'HEAD') assert.deepEqual(JSON.parse(answer.body), { error: unavailable }, `${entry.method} ${entry.path}`)
    }
    for (const path of ['/', '/index.html', '/auth/sign-in', '/auth/callback']) {
      const answer = await ask(server.port, 'GET', path, { Host: proxyHost, 'X-Forwarded-Proto': 'https' })
      assert.equal(answer.status, 503, path)
      assert.equal(answer.type, htmlType, path)
    }
    check('sign-out without Origin', await ask(server.port, 'POST', '/auth/sign-out', { Host: proxyHost, 'X-Forwarded-Proto': 'https' }), originRefusal)
    const out = await ask(server.port, 'POST', '/auth/sign-out', { Host: proxyHost, 'X-Forwarded-Proto': 'https', Origin: `https://${proxyHost}` })
    assert.equal(out.status, 200)
    assert.equal(out.type, htmlType)
    check('sign-out by GET', await ask(server.port, 'GET', '/auth/sign-out', { Host: proxyHost, 'X-Forwarded-Proto': 'https' }), { status: 405, error: 'method not allowed', allow: 'POST' })
    check('a foreign Origin on sign-out', await ask(server.port, 'POST', '/auth/sign-out', { Host: proxyHost, 'X-Forwarded-Proto': 'https', Origin: 'https://evil.example.test' }), crossOrigin)
    check('an unknown host', await ask(server.port, 'GET', '/api/view', { Host: 'elsewhere.example.test' }), { status: 403, error: 'unknown host; open Pit View at its loopback address or a host in allowedHosts' })
  } finally {
    await cleanup()
  }
})
