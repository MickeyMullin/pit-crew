// test/tickets-import-server.test.ts
// the CSV import on a started server (section 16 of DESIGN.md, The CSV import): an export posted as the page and as a write token, the Tickets tab's answer after it, the viewer's name, a large export, and every refusal, each of which changes nothing. Every key, name, and token is invented
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { request } from 'node:http'
import { test } from 'node:test'
import type { ImportResult } from '../src/ticketimport.ts'
import type { TicketsAnswer } from '../src/tickets.ts'
import { ask, proxyHost, startPlain } from './api-world.ts'
import type { Answer } from './api-world.ts'
import { exportHeader, jiraExport } from './jira-export.ts'

const body = <T>(answer: Answer): T => JSON.parse(answer.body) as T
const importPath = '/api/tickets/import'
const viewerPath = '/api/tickets/viewer'
const csv = { 'Content-Type': 'text/csv' }
const page = (server: { token: string, url: string }): Record<string, string> => ({ 'X-Pit-View-Token': server.token, Origin: server.url })
const readToken = `pv_${'r'.repeat(43)}`
const writeToken = `pv_${'w'.repeat(43)}`
const entry = (name: string, scope: string, token: string): object => ({ name, scope, sha256: createHash('sha256').update(token).digest('hex'), createdAt: '2026-12-16T10:00:00.000Z' })
const tokens = { 'tokens.json': JSON.stringify([entry('reader', 'read', readToken), entry('importer', 'write', writeToken)]) }
const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` })
const tickets = [{ enabled: true, kind: 'jira', name: 'Jira', source: 'title-then-branch', pattern: '\\b[a-z]+-\\d+\\b', baseUrl: 'https://tickets.example.test', linkTemplate: '{baseUrl}/browse/{key}' }]
const two = jiraExport([{ key: 'ABC-12', assignee: 'Alex Example', updated: '22/Dec/26 3:45 PM' }, { key: 'ABC-13', assignee: 'Pat Example', updated: '2026-12-21T09:30:00Z' }])

test('an export imports as the page and as a write token; the answer links each ticket by the configured setting, names the last import, and marks what the latest one lacks', async () => {
  const { server, cleanup } = await startPlain({ config: { tickets }, files: tokens })
  try {
    const before = body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    assert.deepEqual([before.csv, before.viewerName, before.viewerKnown], [null, null, false])
    const posted = await ask(server.port, 'POST', importPath, { ...page(server), 'Content-Type': 'text/csv; charset=utf-8' }, two)
    assert.equal(posted.status, 201, posted.body)
    const result = body<ImportResult>(posted)
    assert.deepEqual([result.tickets, result.added, result.missing], [2, 2, 0])
    const answer = body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    assert.deepEqual(answer.csv, { importedAt: result.importedAt, tickets: 2 })
    // an import is not the intake's snapshot
    assert.equal(answer.snapshotAt, null)
    assert.deepEqual(answer.tickets.map((ticket) => [ticket.key, ticket.link, ticket.mine, ticket.notInLatestImport]), [['ABC-12', 'https://tickets.example.test/browse/ABC-12', false, false], ['ABC-13', 'https://tickets.example.test/browse/ABC-13', false, false]])
    // the viewer's name, chosen on the page, then an import by a token, with no Origin
    const named = await ask(server.port, 'POST', viewerPath, page(server), JSON.stringify({ name: 'Alex Example' }))
    assert.deepEqual([named.status, named.body], [200, '{"name":"Alex Example"}'])
    assert.equal((await ask(server.port, 'POST', importPath, { ...bearer(writeToken), ...csv }, jiraExport([{ key: 'ABC-13', assignee: 'Pat Example' }]))).status, 201)
    const after = body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    assert.equal(after.viewerName, 'Alex Example')
    assert.deepEqual(after.tickets.map((ticket) => [ticket.key, ticket.mine, ticket.notInLatestImport]), [['ABC-12', true, true], ['ABC-13', false, false]])
  } finally {
    await cleanup()
  }
})

test('an export older than what is stored leaves it as it is, and its assignees are still answered for the viewer to choose from; an older batch then changes nothing', async () => {
  const { server, cleanup } = await startPlain()
  try {
    const batch = (id: string, status: string, updated: string): string => JSON.stringify({ schema: 'pit-view/intake@1', source: { kind: 'jira', id }, tickets: [{ key: 'ABC-12', status, assignee: 'viewer', updated }] })
    const read = async (): Promise<TicketsAnswer> => body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    const send = async (path: string, headers: Record<string, string>, text: string): Promise<void> => assert.equal((await ask(server.port, 'POST', path, { ...page(server), ...headers }, text)).status, 201)
    await send('/api/intake/batches', {}, batch('invented-1', 'In Review', '2026-12-22T09:00:00Z'))
    await send(importPath, csv, jiraExport([{ key: 'ABC-12', assignee: 'Alex Example', updated: '2026-12-21T09:00:00Z' }]))
    const kept = await read()
    assert.deepEqual([kept.tickets.map((ticket) => [ticket.status, ticket.source]), kept.csvAssignees], [[['In Review', 'jira']], ['Alex Example']])
    await send(importPath, csv, jiraExport([{ key: 'ABC-12', status: 'Done', assignee: 'Alex Example', updated: '2026-12-23T09:00:00Z' }]))
    await send('/api/intake/batches', {}, batch('invented-2', 'To Do', '2026-12-22T10:00:00Z'))
    assert.deepEqual((await read()).tickets.map((ticket) => [ticket.status, ticket.source]), [['Done', 'jira-csv']])
  } finally {
    await cleanup()
  }
})

test('a batch\'s Updated that names no offset is read in the zone the server was started with', async () => {
  const { server, cleanup } = await startPlain({ extra: { timeZone: 'Pacific/Kiritimati' } })
  try {
    assert.equal((await ask(server.port, 'POST', importPath, { ...page(server), ...csv }, jiraExport([{ key: 'ABC-12', status: 'Done', updated: '2026-12-21T23:00:00Z' }]))).status, 201)
    // noon there is 22:00 UTC the day before, so the batch is the older; read in UTC or in any zone behind it, it would be the newer
    const batch = { schema: 'pit-view/intake@1', source: { kind: 'jira', id: 'invented' }, tickets: [{ key: 'ABC-12', status: 'To Do', updated: '2026-12-22T12:00' }] }
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', page(server), JSON.stringify(batch))).status, 201)
    assert.deepEqual(body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets')).tickets.map((ticket) => ticket.status), ['Done'])
  } finally {
    await cleanup()
  }
})

test('an export of several megabytes, 500 rows of long descriptions, imports', async () => {
  const { server, cleanup } = await startPlain()
  try {
    const large = jiraExport(Array.from({ length: 500 }, (_, index) => ({ key: `ABC-${index + 1}` })), { description: 'Invented, "long" text\n'.repeat(700) })
    assert.ok(Buffer.byteLength(large) > 7 * 1024 * 1024)
    const posted = await ask(server.port, 'POST', importPath, { ...page(server), ...csv }, large)
    assert.equal(posted.status, 201, posted.body)
    assert.equal(body<ImportResult>(posted).added, 500)
  } finally {
    await cleanup()
  }
})

// a body sent in pieces with no Content-Length
const chunked = (port: number, headers: Record<string, string>, bytes: number): Promise<{ status: number, body: string }> => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path: importPath, method: 'POST', headers }, (res) => {
    let text = ''
    res.setEncoding('utf8').on('data', (part: string) => { text += part }).on('end', () => resolve({ status: res.statusCode ?? 0, body: text }))
  })
  req.on('error', reject)
  const piece = Buffer.alloc(1024 * 1024, 'x')
  for (let sent = 0; sent < bytes; sent += piece.length) req.write(piece)
  req.end()
})

test('every refusal of an import has its status and reason, and changes nothing', async () => {
  const { server, cleanup } = await startPlain({ allowedHosts: [proxyHost], files: tokens })
  try {
    assert.equal((await ask(server.port, 'POST', importPath, { ...page(server), ...csv }, jiraExport([{ key: 'ABC-90' }]))).status, 201)
    const own = page(server)
    const before = (await ask(server.port, 'GET', '/api/tickets')).body
    const tooLarge = 'x'.repeat(16 * 1024 * 1024 + 1)
    const refused: [string, Record<string, string>, string, number, RegExp][] = [
      ['no token', { Origin: server.url, ...csv }, two, 403, /token/],
      ['a wrong token', { ...own, 'X-Pit-View-Token': 'invented', ...csv }, two, 403, /token/],
      // refused before its body is read, and still answered
      ['a large file from a page of an earlier start', { ...own, 'X-Pit-View-Token': 'invented', ...csv }, 'x'.repeat(8 * 1024 * 1024), 403, /reload the page/],
      ['no Origin', { 'X-Pit-View-Token': server.token, ...csv }, two, 403, /Origin/],
      ['another site\'s Origin', { ...own, Origin: 'https://elsewhere.example.test', ...csv }, two, 403, /cross-origin/],
      ['another host', { ...own, Host: 'elsewhere.example.test', ...csv }, two, 403, /unknown host/],
      ['the proxy with no session', { ...own, Host: proxyHost, Origin: `https://${proxyHost}`, 'X-Forwarded-Proto': 'https', ...csv }, two, 401, /sign/],
      ['a read token', { ...bearer(readToken), ...csv }, two, 403, /reader/],
      ['an unknown token', { ...bearer(`pv_${'u'.repeat(43)}`), ...csv }, two, 401, /token/],
      ['a JSON body', { ...own, 'Content-Type': 'application/json' }, two, 415, /text\/csv/],
      ['a form, which needs no preflight', { ...own, 'Content-Type': 'multipart/form-data; boundary=x' }, two, 415, /text\/csv/],
      ['plain text, which needs none either', { ...own, 'Content-Type': 'text/plain' }, two, 415, /text\/csv/],
      ['a file over the limit', { ...own, ...csv, 'Content-Length': String(tooLarge.length) }, tooLarge, 413, /16 MB/],
      ['a file with no Status', { ...own, ...csv }, jiraExport([{ key: 'ABC-12' }], { header: exportHeader.filter((name) => name !== 'Status') }), 400, /no Status column/],
      ['an empty file', { ...own, ...csv }, '', 400, /empty/],
      ['a file cut short', { ...own, ...csv }, 'Issue key,Summary,Status\nABC-12,"Invented', 400, /never closed/],
    ]
    for (const [name, headers, text, status, reason] of refused) {
      const answer = await ask(server.port, 'POST', importPath, headers, text)
      assert.equal(answer.status, status, `${name}: ${answer.body}`)
      assert.match(body<{ error: string }>(answer).error, reason, name)
    }
    const pieces = await chunked(server.port, { ...own, ...csv }, 20 * 1024 * 1024)
    assert.deepEqual([pieces.status, /16 MB/.test(pieces.body)], [413, true])
    assert.equal((await ask(server.port, 'PUT', importPath, { ...own, ...csv }, two)).status, 405)
    assert.equal((await ask(server.port, 'GET', '/api/tickets')).body, before)
  } finally {
    await cleanup()
  }
})

test('a file that is not UTF-8 is refused rather than stored with its letters lost', async () => {
  const { server, cleanup } = await startPlain()
  try {
    const answer = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.port, path: importPath, method: 'POST', headers: { ...page(server), ...csv } }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
      req.on('error', reject)
      req.end(Buffer.from('Issue key,Summary,Status\nABC-12,Invent\u00e9,To Do\n', 'latin1'))
    })
    assert.equal(answer, 400)
    assert.deepEqual(body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets')).tickets, [])
  } finally {
    await cleanup()
  }
})

test('the viewer\'s name takes a name or null as JSON, behind the same checks', async () => {
  const { server, cleanup } = await startPlain({ files: tokens })
  try {
    const own = page(server)
    const refused: [Record<string, string>, string, number][] = [
      [{ Origin: server.url }, '{"name":"Alex Example"}', 403],
      [{ 'X-Pit-View-Token': server.token }, '{"name":"Alex Example"}', 403],
      [{ ...own, Origin: 'https://elsewhere.example.test' }, '{"name":"Alex Example"}', 403],
      [bearer(readToken), '{"name":"Alex Example"}', 403],
      [{ ...own, 'Content-Type': 'text/plain' }, '{"name":"Alex Example"}', 415],
      [own, '{}', 400],
      [own, '{"name":" "}', 400],
      [own, '{"name":7}', 400],
      [own, `{"name":"${'x'.repeat(201)}"}`, 400],
      [own, '{"name":"Alex Example","extra":1}', 400],
      [own, 'null', 400],
      [own, JSON.stringify({ name: 'x'.repeat(1024 * 1024) }), 413],
    ]
    for (const [headers, text, status] of refused) assert.equal((await ask(server.port, 'POST', viewerPath, headers, text)).status, status, text.slice(0, 60))
    assert.equal(body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets')).viewerName, null)
    assert.equal((await ask(server.port, 'POST', viewerPath, bearer(writeToken), '{"name":"Alex Example"}')).status, 200)
    assert.equal((await ask(server.port, 'POST', viewerPath, own, '{"name":null}')).status, 200)
    assert.equal(body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets')).viewerName, null)
  } finally {
    await cleanup()
  }
})

test('names mapped in Settings: the viewer\'s tickets need no picking, a mapped assignee is that person, and a save changes the answer at once', async () => {
  const person = (login: string, alias: string, jiraNames: string[]): object => ({ login, alias, initials: 'EX', color: '#0F766E', avatar: 'initials', jiraNames })
  const { server, cleanup } = await startPlain({ config: { viewer: 'vera-quill', people: [person('pat-example', 'Patty', ['Pat Example'])] } })
  try {
    const read = async (): Promise<TicketsAnswer> => body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    const shown = (answer: TicketsAnswer): unknown[] => answer.tickets.map((ticket) => [ticket.key, ticket.assignee, ticket.mine, ticket.person?.alias ?? null])
    assert.equal((await ask(server.port, 'POST', importPath, { ...page(server), ...csv }, jiraExport([{ key: 'ABC-12', assignee: 'Alex Example' }, { key: 'ABC-13', assignee: 'Pat Example' }, { key: 'ABC-14', assignee: 'Sam Example' }]))).status, 201)
    assert.equal((await ask(server.port, 'POST', viewerPath, page(server), '{"name":"Sam Example"}')).status, 200)
    // no names for the viewer: the name chosen stands, and another person's name is not offered
    const before = await read()
    assert.deepEqual([before.viewerMapped, before.viewerName, before.csvAssignees], [false, 'Sam Example', ['Alex Example', 'Sam Example']])
    assert.deepEqual(shown(before), [['ABC-12', 'Alex Example', false, null], ['ABC-13', 'Pat Example', false, 'Patty'], ['ABC-14', 'Sam Example', true, null]])
    const config = body<{ people: object[] }>(await ask(server.port, 'GET', '/api/config'))
    const saved = await ask(server.port, 'PUT', '/api/config', page(server), JSON.stringify({ ...config, people: [...config.people, person('Vera-Quill', 'Vera', ['Alex Example'])] }))
    assert.equal(saved.status, 200, saved.body)
    // the viewer's names are the word for them now, over the name chosen before
    const after = await read()
    assert.deepEqual([after.viewerMapped, after.viewerName], [true, null])
    assert.deepEqual(shown(after), [['ABC-12', 'Alex Example', true, 'You'], ['ABC-13', 'Pat Example', false, 'Patty'], ['ABC-14', 'Sam Example', false, null]])
  } finally {
    await cleanup()
  }
})
