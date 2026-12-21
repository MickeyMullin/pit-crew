// test/tickets-server.test.ts
// the Tickets tab on a started server (section 16 of DESIGN.md, The Tickets tab and The Jira reader): with no jira.json, GET /api/tickets runs on the intake snapshot and says how old it is, and nothing is sent to Jira; with jira.json, a refresh cycle reads Jira through GETs only and each of the three mismatches is flagged against an invented Dispatch and the fixture's PRs; a jira.json of the wrong mode is refused without its token showing anywhere; and /tickets is served as every page is. Every site, key, name, and token is invented
import assert from 'node:assert/strict'
import { chmod, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { JiraFetch } from '../src/jira.ts'
import type { TicketsAnswer } from '../src/tickets.ts'
import { ask, startPlain } from './api-world.ts'
import type { Answer } from './api-world.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject } from './dispatch-world.ts'
import { failed, fakeRunner } from './helpers.ts'

const work = { dispatchUrl: fakeDispatchUrl, project: fakeProject }
const site = 'https://invented-site.atlassian.example'
const token = 'invented-jira-token-for-the-server-tests'
const jiraFile = JSON.stringify({ site, email: 'vera@example.test', token })
const body = <T>(answer: Answer): T => JSON.parse(answer.body) as T
const page = (server: { token: string, url: string }): Record<string, string> => ({ 'X-Pit-View-Token': server.token, Origin: server.url })

// the fixture's merged #99 carries ORB-280 and its open #101 carries ORB-251; ORB-900 is on no PR and no work item
const batch = JSON.stringify({
  schema: 'pit-view/intake@1',
  source: { kind: 'jira', id: 'jira-2026-12-16' },
  tickets: [
    { key: 'ORB-280', summary: 'Invented weekly summary', status: 'In Progress', statusCategory: 'indeterminate', assignee: 'viewer', parent: null, updated: '2026-12-15T10:00:00Z' },
    { key: 'ORB-251', summary: 'Invented webhook retries', status: 'Done', statusCategory: 'done', assignee: 'viewer', parent: null, updated: '2026-12-15T10:00:00Z' },
    { key: 'ORB-900', summary: 'Invented report export', status: 'To Do', statusCategory: 'new', assignee: 'viewer', parent: null, updated: '2026-12-15T10:00:00Z' },
    { key: 'ORB-901', summary: 'Invented colleague ticket', status: 'To Do', statusCategory: 'new', assignee: 'Pat Example', parent: null, updated: '2026-12-15T10:00:00Z' },
  ],
})

const issue = (key: string, status: string, category: string): Record<string, unknown> => ({ key, fields: { summary: `Invented ${key}`, status: { name: status, statusCategory: { key: category } }, assignee: { displayName: 'Vera Quill', accountId: 'acct-invented-1' }, parent: null, updated: '2026-12-16T10:00:00.000+0000' } })

const fakeJira = (): { fetch: JiraFetch, calls: { url: string, method: string }[] } => {
  const calls: { url: string, method: string }[] = []
  const fetch: JiraFetch = async (url, init) => {
    calls.push({ url, method: init.method })
    const path = new URL(url).pathname
    if (path === '/rest/api/3/myself') return { status: 200, ok: true, text: async () => JSON.stringify({ accountId: 'acct-invented-1', displayName: 'Vera Quill', emailAddress: 'vera@example.test' }) }
    if (path === '/rest/api/3/search/jql') return { status: 200, ok: true, text: async () => JSON.stringify({ isLast: true, issues: [issue('ORB-280', 'In Review', 'indeterminate'), issue('ORB-251', 'Released', 'done'), issue('ORB-900', 'To Do', 'new')] }) }
    return { status: 404, ok: false, text: async () => '{}' }
  }
  return { fetch, calls }
}

const flags = (answer: TicketsAnswer): Record<string, string[]> => Object.fromEntries(answer.tickets.map((ticket) => [ticket.key, ticket.flags.map((flag) => flag.kind)]))

test('with no jira.json the tab runs on the intake snapshot and says how old it is; nothing is sent to Jira at a refresh cycle', async () => {
  const jira = fakeJira()
  const { server, cleanup } = await startPlain({ extra: { jira: { fetch: jira.fetch } } })
  try {
    const empty = body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    assert.deepEqual([empty.tickets, empty.snapshotAt, empty.jiraReadAt, empty.workItems], [[], null, null, 'unknown'])
    const posted = await ask(server.port, 'POST', '/api/intake/batches', page(server), batch)
    assert.equal(posted.status, 201, posted.body)
    await server.poller.idle()
    await ask(server.port, 'POST', '/api/refresh')
    await server.poller.idle()
    await server.jira?.refresh()
    const answer = body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    assert.equal(answer.jira.state, 'off')
    assert.equal(jira.calls.length, 0)
    // the snapshot's age: the batch's receipt time, which every ticket carries
    assert.equal(typeof answer.snapshotAt, 'string')
    assert.deepEqual(answer.tickets.map((ticket) => [ticket.key, ticket.fetchedAt === answer.snapshotAt, ticket.source, ticket.mine]), [['ORB-251', true, 'jira', true], ['ORB-280', true, 'jira', true], ['ORB-900', true, 'jira', true], ['ORB-901', true, 'jira', false]])
    // the PRs' own keys flag two mismatches with no work items at all; the third waits until the work items are known
    assert.deepEqual(flags(answer), { 'ORB-251': ['doneButOpen'], 'ORB-280': ['mergedNotDone'], 'ORB-900': [], 'ORB-901': [] })
    assert.equal(answer.workItems, 'unknown')
  } finally {
    await cleanup()
  }
})

test('with jira.json a refresh cycle reads Jira through GETs only, and each of the three mismatches is flagged against the work items and the PRs', async () => {
  const world = fakeDispatch()
  world.add({ title: 'Invented weekly summary', externalTicket: { system: 'jira', key: 'ORB-280', url: null } })
  world.add({ title: 'Invented webhook retries', externalTicket: { system: 'jira', key: 'ORB-251', url: null } })
  const jira = fakeJira()
  const { server, logs, cleanup } = await startPlain({ config: { work }, files: { 'jira.json': jiraFile }, extra: { dispatch: { fetch: world.fetch, socket: null }, jira: { fetch: jira.fetch } } })
  try {
    await server.poller.idle()
    await ask(server.port, 'POST', '/api/refresh')
    await server.poller.idle()
    await server.work?.refresh()
    // the cycle itself starts the read: nothing here asks the reader
    for (let tries = 0; tries < 400 && server.jira?.state().state !== 'ok'; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.ok(jira.calls.length >= 2)
    assert.ok(jira.calls.every((call) => call.method === 'GET' && call.url.startsWith(`${site}/rest/api/3/`)))
    const answer = body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    assert.equal(answer.jira.state, 'ok')
    assert.equal(answer.jira.site, site)
    assert.equal(typeof answer.jiraReadAt, 'string')
    assert.equal(answer.workItems, 'known')
    assert.deepEqual(answer.tickets.map((ticket) => [ticket.key, ticket.status, ticket.source, ticket.mine, ticket.url]), [
      ['ORB-251', 'Released', 'jira-api', true, `${site}/browse/ORB-251`],
      ['ORB-280', 'In Review', 'jira-api', true, `${site}/browse/ORB-280`],
      ['ORB-900', 'To Do', 'jira-api', true, `${site}/browse/ORB-900`],
    ])
    assert.deepEqual(flags(answer), { 'ORB-251': ['doneButOpen'], 'ORB-280': ['mergedNotDone'], 'ORB-900': ['noWorkItem'] })
    const byKey = new Map(answer.tickets.map((ticket) => [ticket.key, ticket]))
    assert.deepEqual(byKey.get('ORB-280')?.prs.map((pr) => [pr.number, pr.state]), [[99, 'merged']])
    assert.equal(byKey.get('ORB-280')?.workItems[0]?.title, 'Invented weekly summary')
    assert.equal(byKey.get('ORB-280')?.flags[0]?.text, '#99 is merged, but the ticket is still In Review.')
    // the token never reaches an answer or the log
    assert.doesNotMatch(JSON.stringify(answer), new RegExp(token))
    for (const line of logs) assert.doesNotMatch(line, new RegExp(token))
  } finally {
    await cleanup()
  }
})

test('a jira.json the guard refuses is a reason on the tab, with the snapshot still shown and the token nowhere', async () => {
  const jira = fakeJira()
  const { server, configDir, logs, cleanup } = await startPlain({ files: { 'jira.json': jiraFile }, extra: { jira: { fetch: jira.fetch } } })
  try {
    await chmod(join(configDir, 'jira.json'), 0o644)
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', page(server), batch)).status, 201)
    await server.jira?.refresh()
    const answer = body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    assert.equal(answer.jira.state, 'failed')
    assert.match(answer.jira.error ?? '', /jira\.json has mode 0644; it must be 0600/)
    assert.equal(answer.tickets.length, 4)
    assert.equal(jira.calls.length, 0)
    assert.ok(logs.some((line) => /^jira: .*mode 0644/.test(line)))
    for (const line of logs) assert.doesNotMatch(line, new RegExp(token))
    assert.doesNotMatch(JSON.stringify(answer), new RegExp(token))
  } finally {
    await cleanup()
  }
})

test('/tickets is served as every page is, with this start\'s page token, and a bearer token is never served it', async () => {
  const { server, cleanup } = await startPlain()
  try {
    const answer = await ask(server.port, 'GET', '/tickets')
    assert.equal(answer.status, 200)
    assert.match(answer.body, /<title>tickets fixture<\/title>/)
    assert.match(answer.body, new RegExp(`<meta name="pit-view-token" content="${server.token}">`))
    assert.equal((await ask(server.port, 'GET', '/tickets', { Authorization: 'Bearer pv_invented-not-a-token' })).status, 403)
  } finally {
    await cleanup()
  }
})

const waitForJira = async (server: { jira: { state: () => { state: string } } | null }): Promise<void> => {
  for (let tries = 0; tries < 400 && server.jira?.state().state !== 'ok'; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5))
}

test('a refresh cycle reads Jira even when its GitHub reads fail', async () => {
  const jira = fakeJira()
  const runner = fakeRunner(() => failed('invented: gh is not signed in'))
  const { server, cleanup } = await startPlain({ runner, files: { 'jira.json': jiraFile }, extra: { jira: { fetch: jira.fetch } } })
  try {
    await server.poller.idle()
    await ask(server.port, 'POST', '/api/refresh')
    await server.poller.idle()
    // the cycle itself starts the read, and nothing here asks the reader
    await waitForJira(server)
    assert.ok(runner.calls.length > 0)
    assert.equal(server.jira?.state().state, 'ok')
    assert.ok(jira.calls.some((call) => new URL(call.url).pathname === '/rest/api/3/search/jql'))
  } finally {
    await cleanup()
  }
})

test('a ticket that came with no url links to Jira through the configured link template, and the snapshot keeps its age after Jira writes over every snapshot ticket', async () => {
  const jira = fakeJira()
  const tickets = [{ enabled: true, kind: 'jira', name: 'Jira', source: 'title-then-branch', pattern: '\\b[a-z]+-\\d+\\b', baseUrl: 'https://tickets.example.test/', linkTemplate: '{baseUrl}/browse/{key}' }]
  const { server, configDir, cleanup } = await startPlain({ config: { tickets }, extra: { jira: { fetch: jira.fetch } } })
  try {
    // the snapshot alone, with the three tickets Jira will return: they carry no url, so the template addresses them
    const three = JSON.parse(batch) as { tickets: { key: string }[] }
    three.tickets = three.tickets.filter((ticket) => ticket.key !== 'ORB-901')
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', page(server), JSON.stringify(three))).status, 201)
    const fromSnapshot = body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    const snapshotAt = fromSnapshot.snapshotAt
    assert.equal(typeof snapshotAt, 'string')
    assert.deepEqual(fromSnapshot.tickets.map((ticket) => [ticket.key, ticket.url, ticket.link]), [
      ['ORB-251', null, 'https://tickets.example.test/browse/ORB-251'],
      ['ORB-280', null, 'https://tickets.example.test/browse/ORB-280'],
      ['ORB-900', null, 'https://tickets.example.test/browse/ORB-900'],
    ])
    // Jira writes over the three snapshot tickets it returns; the snapshot's age stays as received
    await writeFile(join(configDir, 'jira.json'), jiraFile, { mode: 0o600 })
    await server.jira?.refresh()
    const afterJira = body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    assert.equal(afterJira.jira.state, 'ok')
    assert.ok(afterJira.tickets.every((ticket) => ticket.source === 'jira-api'))
    assert.equal(afterJira.snapshotAt, snapshotAt)
    // jira.json removed: back to the snapshot, still with its age and Jira's last read
    await rm(join(configDir, 'jira.json'))
    await server.jira?.refresh()
    const removed = body<TicketsAnswer>(await ask(server.port, 'GET', '/api/tickets'))
    assert.equal(removed.jira.state, 'off')
    assert.equal(removed.snapshotAt, snapshotAt)
    assert.equal(typeof removed.jiraReadAt, 'string')
  } finally {
    await cleanup()
  }
})
