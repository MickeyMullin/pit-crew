// test/intake-server.test.ts
// the intake's routes on a started server: a write token posts a batch and its name is the actor, a repeat answers 200 with the same numbers, a read token and a page without its token are refused, the reads answer JSON, a line is dismissed, the inbox folder is imported at the next refresh cycle, and a work store that cannot be opened leaves the PR page working. Every name, key, and link is invented
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { hashToken } from '../src/tokens.ts'
import { ask, startPlain } from './api-world.ts'
import { tempDir } from './helpers.ts'

const readToken = 'pv_invented-read-token-for-the-intake-tests-01'
const writeToken = 'pv_invented-write-token-for-the-intake-test-02'
const tokensFile = `${JSON.stringify([
  { name: 'reader', scope: 'read', sha256: hashToken(readToken), createdAt: '2026-12-01T09:00:00.000Z' },
  { name: 'cowork', scope: 'write', sha256: hashToken(writeToken), createdAt: '2026-12-01T09:00:00.000Z' },
])}\n`
const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` })

const batch = JSON.stringify({
  schema: 'pit-view/intake@1',
  source: { kind: 'meeting', id: 'standup-2026-12-16', title: 'Invented standup', url: 'https://notes.example.test/standup', date: '2026-12-16' },
  items: [
    { key: 'standup/1', number: null, text: '<b>Invented</b> line one', owner: 'viewer', askedBy: 'Pat Example', due: '2026-12-17', tickets: ['ABC-12'], prs: [] },
    { key: 'standup/2', number: null, text: 'Invented line two', group: 'Invented track', detail: 'Invented acceptance', weeks: '2' },
  ],
  today: [{ key: 'standup/2', why: 'invented: newest' }],
  tickets: [{ key: 'ABC-12', summary: 'Invented ticket', status: 'In Progress', statusCategory: 'indeterminate', assignee: 'viewer', parent: null, updated: '2026-12-16T10:00:00Z' }],
})

const jsonOf = (answer: { body: string }): Record<string, unknown> => JSON.parse(answer.body) as Record<string, unknown>

test('a write token posts a batch under its own name, a repeat answers 200 with the same numbers, and the reads answer what was stored', async () => {
  const { server, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile } })
  try {
    const first = await ask(server.port, 'POST', '/api/intake/batches', bearer(writeToken), batch)
    assert.equal(first.status, 201, first.body)
    assert.deepEqual(jsonOf(first), { batch: 1, repeat: false, numbers: { 'standup/1': 1, 'standup/2': 2 }, added: [1, 2], updated: [], tickets: 1 })
    const again = await ask(server.port, 'POST', '/api/intake/batches', bearer(writeToken), batch)
    assert.equal(again.status, 200)
    assert.deepEqual(jsonOf(again), { ...jsonOf(first), repeat: true })

    const batches = await ask(server.port, 'GET', '/api/intake/batches', bearer(readToken))
    assert.equal(batches.status, 200)
    const [summary] = (jsonOf(batches).batches as Record<string, unknown>[])
    assert.equal(summary?.actor, 'cowork')
    assert.equal(summary?.items, 2)
    assert.equal((jsonOf(batches).batches as unknown[]).length, 1)

    const register = await ask(server.port, 'GET', '/api/register')
    assert.equal(register.type, 'application/json; charset=utf-8')
    const lines = jsonOf(register).lines as Record<string, unknown>[]
    assert.deepEqual(lines.map((line) => [line.number, line.key, line.text]), [[1, 'standup/1', '<b>Invented</b> line one'], [2, 'standup/2', 'Invented line two']])
    assert.deepEqual([lines[1]?.group, lines[1]?.detail, lines[1]?.weeks], ['Invented track', 'Invented acceptance', '2'])
    assert.deepEqual(jsonOf(register).today, { batch: 1, items: [{ rank: 1, number: 2, why: 'invented: newest' }] })
    assert.equal((await ask(server.port, 'GET', '/api/register?source=email')).status, 400)
    assert.deepEqual((jsonOf(await ask(server.port, 'GET', '/api/register?dismissed=true')).lines as unknown[]), [])

    const tickets = jsonOf(await ask(server.port, 'GET', '/api/tickets')).tickets as Record<string, unknown>[]
    assert.deepEqual(tickets.map((ticket) => [ticket.key, ticket.status, ticket.source]), [['ABC-12', 'In Progress', 'meeting']])

    const dismissed = await ask(server.port, 'PATCH', '/api/register/2', bearer(writeToken), JSON.stringify({ dismissed: true, why: 'invented: not ours' }))
    assert.equal(dismissed.status, 200, dismissed.body)
    assert.deepEqual([jsonOf(dismissed).dismissedWhy, jsonOf(dismissed).dismissedBy], ['invented: not ours', 'cowork'])
    assert.equal((await ask(server.port, 'PATCH', '/api/register/9', bearer(writeToken), JSON.stringify({ dismissed: true }))).status, 404)
    assert.equal((await ask(server.port, 'PATCH', '/api/register/0', bearer(writeToken), JSON.stringify({ dismissed: true }))).status, 400)
  } finally {
    await cleanup()
  }
})

test('the intake\'s writes refuse a read token and a page without its token and Origin; the page with both is recorded as page', async () => {
  const { server, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile } })
  try {
    const read = await ask(server.port, 'POST', '/api/intake/batches', bearer(readToken), batch)
    assert.equal(read.status, 403)
    assert.deepEqual(jsonOf(read), { error: 'token reader has scope read; POST /api/intake/batches needs a write token' })
    assert.equal((await ask(server.port, 'PATCH', '/api/register/1', bearer(readToken), '{"dismissed":true}')).status, 403)
    assert.deepEqual(jsonOf(await ask(server.port, 'POST', '/api/intake/batches', {}, batch)), { error: 'missing Origin header; use the Pit View page' })
    assert.deepEqual(jsonOf(await ask(server.port, 'POST', '/api/intake/batches', { Origin: server.url }, batch)), { error: 'missing or wrong Pit View token; reload the page' })
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', { Origin: 'http://evil.example.test', 'X-Pit-View-Token': server.token }, batch)).status, 403)
    const page = await ask(server.port, 'POST', '/api/intake/batches', { Origin: server.url, 'X-Pit-View-Token': server.token }, batch)
    assert.equal(page.status, 201, page.body)
    const [summary] = jsonOf(await ask(server.port, 'GET', '/api/intake/batches')).batches as Record<string, unknown>[]
    assert.equal(summary?.actor, 'page')
    const bad = await ask(server.port, 'POST', '/api/intake/batches', bearer(writeToken), JSON.stringify({ schema: 'pit-view/intake@1', source: { kind: 'meeting', id: 'x' }, items: [{ key: 'a', askedby: 'Pat' }] }))
    assert.equal(bad.status, 400)
    // a time the sheet was read that is no time refuses the batch, rather than counting as now
    for (const readAt of ['yesterday', '2026-12-16', '2026-13-40T09:00:00.000Z']) {
      const untimed = await ask(server.port, 'POST', '/api/intake/batches', { ...bearer(writeToken), 'X-Pit-View-Sheet-Read-At': readAt }, batch)
      assert.equal(untimed.status, 400, readAt)
      assert.match(untimed.body, /x-pit-view-sheet-read-at must be a UTC time/)
    }
    assert.deepEqual(jsonOf(bad), { error: 'items[0] has a field this schema does not know: "askedby"' })
  } finally {
    await cleanup()
  }
})

test('a file dropped in the inbox folder is imported at the next refresh cycle and moved to done/', async () => {
  const { server, home, logs, cleanup } = await startPlain()
  try {
    await server.poller.idle()
    const inbox = join(home, '.local', 'state', 'pit-view', 'inbox')
    assert.ok(existsSync(inbox), 'the server makes the folder at start')
    await writeFile(join(inbox, 'standup.json'), batch)
    assert.deepEqual(jsonOf(await ask(server.port, 'GET', '/api/register')).lines, [])
    await ask(server.port, 'POST', '/api/refresh')
    await server.poller.idle()
    assert.deepEqual(readdirSync(inbox).sort(), ['done', 'processing'])
    assert.deepEqual(readdirSync(join(inbox, 'processing')), [])
    assert.deepEqual(readdirSync(join(inbox, 'done')), ['standup.json'])
    const lines = jsonOf(await ask(server.port, 'GET', '/api/register')).lines as Record<string, unknown>[]
    assert.deepEqual(lines.map((line) => line.number), [1, 2])
    assert.equal((jsonOf(await ask(server.port, 'GET', '/api/intake/batches')).batches as Record<string, unknown>[])[0]?.actor, 'inbox')
    assert.ok(logs.includes('inbox: imported standup.json as batch 1, moved to done/standup.json'), logs.join('\n'))
  } finally {
    await cleanup()
  }
})

test('a work store that cannot be opened is logged and left as it is; the intake answers 503 and the PR page still works', async () => {
  // a state folder whose work store is from a later version
  const { dir: stateDir, cleanup: removeState } = await tempDir()
  const db = new DatabaseSync(join(stateDir, 'work.sqlite'))
  db.exec('CREATE TABLE invented (id INTEGER); PRAGMA user_version = 99')
  db.close()
  const logs: string[] = []
  const { server, cleanup } = await startPlain({ extra: { stateDir, log: (line) => logs.push(line) } })
  try {
    assert.ok(logs.some((line) => line.startsWith('work store: cannot open it: ') && line.includes('version 99')), logs.join('\n'))
    for (const path of ['/api/register', '/api/tickets', '/api/intake/batches']) {
      const answer = await ask(server.port, 'GET', path)
      assert.equal(answer.status, 503, path)
      assert.deepEqual(jsonOf(answer), { error: "the work store is not open; the server's log says why" })
    }
    assert.equal(server.intake, null)
    assert.equal((await ask(server.port, 'GET', '/api/view')).status, 200)
    const left = new DatabaseSync(join(stateDir, 'work.sqlite'), { readOnly: true })
    assert.equal(left.prepare('PRAGMA user_version').get()?.user_version, 99, 'the store is left as it was')
    left.close()
  } finally {
    await cleanup()
    await removeState()
  }
})

test('an inbox folder that cannot be read is logged and stops nothing', async () => {
  const { server, home, logs, cleanup } = await startPlain()
  try {
    await server.poller.idle()
    const inbox = join(home, '.local', 'state', 'pit-view', 'inbox')
    await mkdir(inbox, { recursive: true })
    // a file where the done/ folder must go makes the move fail; the batch is kept in processing/ for the next pass
    await writeFile(join(inbox, 'done'), 'invented: in the way')
    await writeFile(join(inbox, 'standup.json'), batch)
    await ask(server.port, 'POST', '/api/refresh')
    await server.poller.idle()
    assert.ok(logs.some((line) => line.startsWith('inbox: standup.json is kept in processing/ for the next pass: ')), logs.join('\n'))
    assert.deepEqual(readdirSync(join(inbox, 'processing')), ['standup.json'])
    assert.equal((await ask(server.port, 'GET', '/api/view')).status, 200)
  } finally {
    await cleanup()
  }
})

test('PATCH takes every line number a batch may create, up to the largest safe integer, and nothing beyond it', async () => {
  const { server, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile } })
  try {
    for (const number of [10_000_000_000, Number.MAX_SAFE_INTEGER]) {
      const posted = await ask(server.port, 'POST', '/api/intake/batches', bearer(writeToken), JSON.stringify({ schema: 'pit-view/intake@1', source: { kind: 'meeting', id: `big-${number}` }, items: [{ key: `big/${number}`, number }] }))
      assert.equal(posted.status, 201, posted.body)
      const patched = await ask(server.port, 'PATCH', `/api/register/${number}`, bearer(writeToken), JSON.stringify({ dismissed: true, why: 'invented' }))
      assert.equal(patched.status, 200, patched.body)
      assert.equal(jsonOf(patched).number, number)
    }
    for (const raw of ['9007199254740992', '12345678901234567', '01', '1.5']) {
      const answer = await ask(server.port, 'PATCH', `/api/register/${raw}`, bearer(writeToken), JSON.stringify({ dismissed: true }))
      assert.equal(answer.status, 400, raw)
      assert.deepEqual(jsonOf(answer), { error: 'the line number must be a positive integer' })
    }
  } finally {
    await cleanup()
  }
})
