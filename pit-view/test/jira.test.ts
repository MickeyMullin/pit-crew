// test/jira.test.ts
// the direct Jira reader (section 16 of DESIGN.md, The Jira reader): jira.json read through the guarded open and refused unless it is the owner's 0600 file of the right shape; every request a GET with the token as Basic auth, paged; the tickets and the account written to the work store; a failure recorded and logged once, never with the token; and no request that writes to Jira anywhere in the code. Every site, account, key, and token is invented, and no request leaves the machine
import assert from 'node:assert/strict'
import { chmod, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createJiraReader, jiraQuery, jiraRecord, parseJiraFile, readJira, readJiraFile, siteOf } from '../src/jira.ts'
import type { JiraFetch, JiraRequest } from '../src/jira.ts'
import { openIntake } from '../src/intake.ts'
import { openWorkStore } from '../src/workstore.ts'
import { tempDir } from './helpers.ts'

const site = 'https://invented-site.atlassian.example'
const token = 'invented-jira-token-0123456789'
const email = 'vera@example.test'
const credentials = { site, email, token }
const fileText = JSON.stringify({ site, email, token })

type Call = { url: string, init: JiraRequest }

const issue = (key: string, status: string, category: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  key, fields: { summary: `Invented ${key}`, status: { name: status, statusCategory: { key: category } }, assignee: { displayName: 'Vera Quill', accountId: 'acct-invented-1' }, parent: null, updated: '2026-12-16T10:00:00.000+0000', ...over },
})

// a Jira that answers /myself and the search, in pages when asked
const fakeJira = (pages: Record<string, unknown>[][], { status = 200, body = '' }: { status?: number, body?: string } = {}): { fetch: JiraFetch, calls: Call[] } => {
  const calls: Call[] = []
  const fetch: JiraFetch = async (url, init) => {
    calls.push({ url, init })
    if (status !== 200) return { status, ok: false, text: async () => body }
    const parsed = new URL(url)
    if (parsed.pathname === '/rest/api/3/myself') return { status: 200, ok: true, text: async () => JSON.stringify({ accountId: 'acct-invented-1', displayName: 'Vera Quill', emailAddress: email }) }
    if (parsed.pathname === '/rest/api/3/search/jql') {
      const index = Number(parsed.searchParams.get('nextPageToken') ?? '0')
      const next = index + 1 < pages.length ? String(index + 1) : undefined
      return { status: 200, ok: true, text: async () => JSON.stringify({ issues: pages[index] ?? [], ...(next === undefined ? { isLast: true } : { nextPageToken: next }) }) }
    }
    return { status: 404, ok: false, text: async () => '{}' }
  }
  return { fetch, calls }
}

test('jira.json must be { site, email, token } and nothing else, the site an https address with nothing after the host; no message names the token', () => {
  assert.deepEqual(parseJiraFile(fileText, '~/.config/pit-view/jira.json'), { credentials })
  assert.deepEqual(parseJiraFile(JSON.stringify({ site: `${site}/`, email: ` ${email} `, token: ` ${token} ` }), 'j'), { credentials })
  const problems = [
    'not json',
    JSON.stringify([]),
    JSON.stringify({ site, email }),
    JSON.stringify({ site, email, token, extra: 1 }),
    JSON.stringify({ site: 'http://invented-site.atlassian.example', email, token }),
    JSON.stringify({ site: `${site}/browse`, email, token }),
    JSON.stringify({ site: `https://user:${token}@invented-site.atlassian.example`, email, token }),
    JSON.stringify({ site, email: '', token }),
    JSON.stringify({ site, email, token: 'two words' }),
  ].map((text) => parseJiraFile(text, 'jira.json'))
  for (const read of problems) {
    assert.ok('problem' in read, JSON.stringify(read))
    assert.doesNotMatch(read.problem, new RegExp(token))
  }
  assert.equal(siteOf('https://x.example/?q=1'), null)
  assert.equal(siteOf('https://x.example'), 'https://x.example')
})

test('jira.json is read only as the owner\'s plain file of mode 0600: a missing file is missing, a wider mode is refused naming the file', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'jira.json')
    assert.deepEqual(await readJiraFile(path, '~/jira.json'), { missing: true })
    await writeFile(path, fileText, { mode: 0o644 })
    await chmod(path, 0o644)
    const wide = await readJiraFile(path, '~/jira.json')
    assert.ok('problem' in wide && /mode 0644; it must be 0600/.test(wide.problem), JSON.stringify(wide))
    await chmod(path, 0o600)
    assert.deepEqual(await readJiraFile(path, '~/jira.json'), { credentials })
  } finally {
    await cleanup()
  }
})

test('a read is GETs only: who the token belongs to, then the viewer\'s tickets page by page, with the token as Basic auth', async () => {
  const jira = fakeJira([[issue('ORB-1', 'In Progress', 'indeterminate'), issue('ORB-2', 'Done', 'done', { parent: { key: 'ORB-9' } })], [issue('ORB-3', 'To Do', 'new'), { key: 'not a key' }]])
  const read = await readJira({ credentials, fetch: jira.fetch })
  assert.deepEqual(read.account, { accountId: 'acct-invented-1', displayName: 'Vera Quill', email })
  assert.equal(read.complete, true)
  assert.deepEqual(read.tickets.map((ticket) => [ticket.key, ticket.status, ticket.statusCategory, ticket.assignee, ticket.parent, ticket.url]), [
    ['ORB-1', 'In Progress', 'indeterminate', 'Vera Quill', null, `${site}/browse/ORB-1`],
    ['ORB-2', 'Done', 'done', 'Vera Quill', 'ORB-9', `${site}/browse/ORB-2`],
    ['ORB-3', 'To Do', 'new', 'Vera Quill', null, `${site}/browse/ORB-3`],
  ])
  assert.deepEqual(jira.calls.map((call) => [call.init.method, new URL(call.url).pathname]), [['GET', '/rest/api/3/myself'], ['GET', '/rest/api/3/search/jql'], ['GET', '/rest/api/3/search/jql']])
  for (const call of jira.calls) {
    assert.equal(call.init.method, 'GET')
    assert.equal('body' in call.init, false)
    assert.equal(call.init.headers.authorization, `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`)
    assert.ok(call.url.startsWith(`${site}/`))
    assert.doesNotMatch(call.url, new RegExp(token))
  }
  const search = new URL(jira.calls[1]!.url)
  assert.equal(search.searchParams.get('jql'), jiraQuery)
  assert.equal(new URL(jira.calls[2]!.url).searchParams.get('nextPageToken'), '1')
})

test('a refusal is a reason with Jira\'s own words and a hint, and never the token', async () => {
  const refused = fakeJira([], { status: 401, body: JSON.stringify({ errorMessages: ['Invented: not allowed'] }) })
  await assert.rejects(readJira({ credentials, fetch: refused.fetch }), (error: Error) => {
    assert.equal(error.message, 'Jira refused GET /rest/api/3/myself (401): Invented: not allowed; check the email and token in jira.json')
    assert.doesNotMatch(error.message, new RegExp(token))
    return true
  })
  const down: JiraFetch = () => Promise.reject(new Error('fetch failed', { cause: new Error('connect ECONNREFUSED') }))
  await assert.rejects(readJira({ credentials, fetch: down }), /cannot be reached: fetch failed \(connect ECONNREFUSED\)/)
})

test('the reader: no jira.json is off; a read writes the tickets under jira-api with the account; a failure keeps them and is logged once; a bad file is logged without the token', async () => {
  const { dir, cleanup } = await tempDir()
  const store = openWorkStore({ stateDir: dir })
  try {
    let now = Date.parse('2026-12-16T12:00:00.000Z')
    const logs: string[] = []
    let file: Awaited<ReturnType<typeof readJiraFile>> = { missing: true }
    const jira = fakeJira([[issue('ORB-1', 'In Progress', 'indeterminate')]])
    let down = false
    const reader = createJiraReader({ db: store.db, file: async () => file, fetch: (url, init) => down ? Promise.reject(new Error('fetch failed')) : jira.fetch(url, init), clock: { now: () => now }, timeZone: 'America/New_York', log: (line) => logs.push(line) })
    assert.equal(reader.state().state, 'unread')
    await reader.refresh()
    assert.equal(reader.state().state, 'off')
    assert.equal(jira.calls.length, 0)

    file = { credentials }
    await reader.refresh()
    assert.deepEqual([reader.state().state, reader.state().count, reader.state().complete, reader.state().site], ['ok', 1, true, site])
    const intake = openIntake({ db: store.db, clock: { now: () => now }, timeZone: 'America/New_York' })
    assert.deepEqual(intake.tickets().map((ticket) => [ticket.key, ticket.source, ticket.fetchedAt, ticket.assignee]), [['ORB-1', 'jira-api', '2026-12-16T12:00:00.000Z', 'Vera Quill']])
    assert.deepEqual(jiraRecord(store.db), { site, accountId: 'acct-invented-1', displayName: 'Vera Quill', email, readAt: '2026-12-16T12:00:00.000Z', complete: true, count: 1 })

    now += 60_000
    down = true
    await reader.refresh()
    await reader.refresh()
    assert.equal(reader.state().state, 'failed')
    assert.equal(reader.state().lastSuccessAt, '2026-12-16T12:00:00.000Z')
    assert.equal(intake.tickets().length, 1)
    assert.equal(logs.filter((line) => line.startsWith('jira: Jira at')).length, 1)
    down = false
    await reader.refresh()
    assert.ok(logs.includes(`jira: Jira can be read again at ${site}`))

    file = { problem: '~/.config/pit-view/jira.json has mode 0644; it must be 0600 (chmod 600 ~/.config/pit-view/jira.json)' }
    await reader.refresh()
    assert.equal(reader.state().state, 'failed')
    assert.match(reader.state().error ?? '', /mode 0644/)
    for (const line of logs) assert.doesNotMatch(line, new RegExp(token))
    assert.doesNotMatch(JSON.stringify(reader.state()), new RegExp(token))

    // two refreshes at once are one read
    file = { credentials }
    const before = jira.calls.length
    await Promise.all([reader.refresh(), reader.refresh()])
    assert.equal(jira.calls.length - before, 2)
    await reader.close()
  } finally {
    store.close()
    await cleanup()
  }
})

test('no request that writes to Jira exists in the code: the reader\'s one request type is a GET, and no other source file talks to Jira\'s API', async () => {
  const srcDir = new URL('../src/', import.meta.url)
  const source = await readFile(new URL('jira.ts', srcDir), 'utf8')
  assert.match(source, /export type JiraRequest = \{ method: 'GET',/)
  assert.doesNotMatch(source, /\b(POST|PUT|PATCH|DELETE)\b/)
  assert.doesNotMatch(source, /method:(?!\s*'GET')/)
  for (const name of (await readdir(srcDir)).filter((file) => file.endsWith('.ts') && file !== 'jira.ts')) {
    const text = await readFile(new URL(name, srcDir), 'utf8')
    assert.doesNotMatch(text, /\/rest\/api\/|atlassian\.net\/rest|\/rest\/agile\//, `${name} talks to Jira's API`)
  }
  // the server's real fetch for the reader passes GET and nothing else from the caller
  const server = await readFile(new URL('server.ts', srcDir), 'utf8')
  assert.match(server, /jira: \{ fetch: \(url, init\) => fetch\(url, \{ method: 'GET', headers: init\.headers, signal: init\.signal \}\) \}/)
})

test('a ticket that arrived while a read was under way stands when its Updated is later than the read\'s, and the next read takes it over', async () => {
  const { dir, cleanup } = await tempDir()
  const store = openWorkStore({ stateDir: dir })
  try {
    let now = Date.parse('2026-12-16T12:00:00.000Z')
    const clock = { now: () => now }
    const timeZone = 'America/New_York'
    const intake = openIntake({ db: store.db, clock, timeZone })
    const sourceOf = (key: string): string => intake.tickets().find((ticket) => ticket.key === key)?.source ?? ''
    const send = (id: string, tickets: object[]): unknown => intake.importBatch({ schema: 'pit-view/intake@1', source: { kind: 'jira', id }, tickets }, 'page')
    const jira = fakeJira([['ORB-1', 'ORB-2', 'ORB-3', 'ORB-4'].map((key) => issue(key, 'In Progress', 'indeterminate'))])
    const own = String((await readJira({ credentials, fetch: jira.fetch })).tickets[0]?.updated)
    const later = new Date(Date.parse(own) + 60_000).toISOString()
    const earlier = new Date(Date.parse(own) - 60_000).toISOString()
    // before the read began, so what Jira says now is newer, whatever its time claims
    send('before', [{ key: 'ORB-1', status: 'Done', updated: later }])
    now += 1000
    let during = true
    const reader = createJiraReader({ db: store.db, file: async () => ({ credentials }), clock, timeZone, log: () => undefined, fetch: async (url, init) => {
      const answer = await jira.fetch(url, init)
      if (during && url.includes('/search/')) {
        during = false
        now += 1000
        send('during', [{ key: 'ORB-2', status: 'Done', updated: later }, { key: 'ORB-3', status: 'Done', updated: earlier }, { key: 'ORB-4', status: 'Done' }])
        now += 1000
      }
      return answer
    } })
    await reader.refresh()
    assert.deepEqual(['ORB-1', 'ORB-2', 'ORB-3', 'ORB-4'].map(sourceOf), ['jira-api', 'jira', 'jira-api', 'jira-api'])
    now += 60_000
    await reader.refresh()
    assert.equal(sourceOf('ORB-2'), 'jira-api')
  } finally {
    store.close()
    await cleanup()
  }
})
