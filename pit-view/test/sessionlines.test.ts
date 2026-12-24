// test/sessionlines.test.ts
// what the Sessions tab and the session lines add to a session (section 14 of DESIGN.md, The Sessions tab and session lines): the last lines of invented Claude, Codex, and Hermes sessions, read from the end of each file and kept while it is unchanged; where a session started; its resume command; its work item and a work item's owning session; and, on a started server with an invented Dispatch, GET /api/sessions's filters and GET /api/work's session lines
import assert from 'node:assert/strict'
import { appendFile, mkdir, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { startServer } from '../src/server.ts'
import { claudeProjectName } from '../src/sessionfiles.ts'
import { createSessionLines, createSessionLists, filterSessions, heldQueryOf, lastLineOf, lineLimit, owningSessionOf, pageOfSessions, readLastLine, resumeOf, searchSessions, sessionFiltersOf, startedInOf, systemLineIo, workItemOf } from '../src/sessionlines.ts'
import type { ItemLinks, LineIo, SessionListing, SessionListPage } from '../src/sessionlines.ts'
import type { SessionView } from '../src/sessions.ts'
import type { WorkItemDetail, WorkList } from '../src/work.ts'
import { ask } from './api-world.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject } from './dispatch-world.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeLaunch, fakeTime, fixtureRunner, tempDir } from './helpers.ts'

const jsonl = (...records: unknown[]): string => records.map((record) => `${JSON.stringify(record)}\n`).join('')

// the real file system with every byte read counted
const counting = (): { io: LineIo, bytes: () => number, reset: () => void } => {
  let bytes = 0
  return {
    io: {
      ...systemLineIo,
      read: async (path, position, length) => {
        const read = await systemLineIo.read(path, position, length)
        bytes += read.length
        return read
      },
    },
    bytes: () => bytes,
    reset: () => {
      bytes = 0
    },
  }
}

const view = (over: Partial<SessionView> & Pick<SessionView, 'key' | 'provider' | 'sessionId'>): SessionView => ({
  origin: 'discovered', entrypoint: null, cwd: null, branch: null, title: null, prNumbers: [], prVia: null, parentKey: null, runId: null, firstAt: null, lastAt: null, file: null, ...over,
})

test('a message\'s line is its last line with words, as plain words, cut to the limit', () => {
  assert.equal(lastLineOf('Invented first line.\n\n## Done\n- **Pushed** the `retry` fix\n\n'), 'Pushed the retry fix')
  assert.equal(lastLineOf('Summary:\n```\ninvented code\n```\n'), 'invented code')
  assert.equal(lastLineOf('\n  \n```\n'), null)
  const long = lastLineOf('x'.repeat(lineLimit + 50)) ?? ''
  assert.equal([...long].length, lineLimit)
  assert.ok(long.endsWith('…'))
})

test('a Claude file\'s last line is its last assistant text, a side chain\'s and a half-written line skipped, read from its end only', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'claude.jsonl')
    // a long head, so a read of the whole file would be seen
    const padding = Array.from({ length: 400 }, (_, index) => ({ type: 'user', message: { role: 'user', content: `invented padding ${index} ${'p'.repeat(1000)}` } }))
    await writeFile(path, jsonl(
      ...padding,
      { type: 'assistant', timestamp: '2026-11-02T09:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Invented early answer' }] } },
      { type: 'assistant', timestamp: '2026-11-02T09:10:00.000Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'invented' }, { type: 'text', text: 'Invented plan\nPushed the invented fix.' }] } },
      { type: 'assistant', timestamp: '2026-11-02T09:11:00.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }] } },
      { type: 'assistant', isSidechain: true, timestamp: '2026-11-02T09:12:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Invented side chain' }] } },
      { type: 'user', timestamp: '2026-11-02T09:13:00.000Z', message: { role: 'user', content: 'Invented reply' } },
    ) + '{"type":"assistant","message":{"content":[{"type":"text","text":"half wri')
    const size = (await stat(path)).size
    const reads = counting()
    const line = await readLastLine(reads.io, 'claude', path, size)
    assert.deepEqual(line, { text: 'Pushed the invented fix.', at: '2026-11-02T09:10:00.000Z' })
    assert.ok(reads.bytes() <= 256 << 10, `read ${reads.bytes()} bytes, no more than the first window`)
    assert.ok(reads.bytes() < size)
  } finally {
    await cleanup()
  }
})

test('a message further back than the first window is found by reading further back', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'claude.jsonl')
    const tail = Array.from({ length: 300 }, (_, index) => ({ type: 'user', message: { role: 'user', content: `invented tool output ${index} ${'t'.repeat(1000)}` } }))
    const text = jsonl({ type: 'assistant', timestamp: '2026-11-02T08:00:00.000Z', message: { content: [{ type: 'text', text: 'Invented answer far back' }] } }, ...tail)
    await writeFile(path, text)
    assert.deepEqual(await readLastLine(systemLineIo, 'claude', path, Buffer.byteLength(text)), { text: 'Invented answer far back', at: '2026-11-02T08:00:00.000Z' })
    // a file with no message at all gives none
    const empty = join(dir, 'empty.jsonl')
    const none = jsonl(...tail)
    await writeFile(empty, none)
    assert.equal(await readLastLine(systemLineIo, 'claude', empty, Buffer.byteLength(none)), null)
  } finally {
    await cleanup()
  }
})

test('a Codex rollout\'s last line is its last assistant message\'s output text', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'rollout.jsonl')
    const text = jsonl(
      { timestamp: '2026-11-02T09:00:00.000Z', type: 'session_meta', payload: { id: 'invented', cwd: '/invented' } },
      { timestamp: '2026-11-02T09:01:00.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Invented commentary' }] } },
      { timestamp: '2026-11-02T09:02:00.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Invented final answer\nAll invented tests pass.' }] } },
      { timestamp: '2026-11-02T09:03:00.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Invented user words' }] } },
      { timestamp: '2026-11-02T09:04:00.000Z', type: 'event_msg', payload: { type: 'token_count' } },
    )
    await writeFile(path, text)
    assert.deepEqual(await readLastLine(systemLineIo, 'codex', path, Buffer.byteLength(text)), { text: 'All invented tests pass.', at: '2026-11-02T09:02:00.000Z' })
  } finally {
    await cleanup()
  }
})

const hermesDb = async (path: string): Promise<void> => {
  await mkdir(join(path, '..'), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL)')
  const insert = db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)')
  insert.run('h_one', 'assistant', 'Invented hermes answer', 1793610000)
  insert.run('h_one', 'assistant', '```\n```', 1793610100)
  insert.run('h_one', 'user', 'Invented hermes question', 1793610200)
  insert.run('h_two', 'assistant', 'Invented other session', 1793610300)
  db.close()
}

test('lines are kept while a session is unchanged: a second ask reads nothing, a grown file is read again, and a Hermes session reads its database', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, '.claude', 'projects', 'invented', 'c1.jsonl')
    await mkdir(join(path, '..'), { recursive: true })
    const first = jsonl({ type: 'assistant', timestamp: '2026-11-02T09:00:00.000Z', message: { content: [{ type: 'text', text: 'Invented first' }] } })
    await writeFile(path, first)
    const reads = counting()
    let hermesReads = 0
    const io: LineIo = { ...reads.io, hermes: (file, id, limit) => {
      hermesReads++
      return systemLineIo.hermes(file, id, limit)
    } }
    const lines = createSessionLines({ home: dir, io })
    const session = view({ key: 'claude:c1', provider: 'claude', sessionId: 'c1', lastAt: '2026-11-02T09:00:00.000Z', file: { path: '~/.claude/projects/invented/c1.jsonl', size: Buffer.byteLength(first) } })
    assert.equal((await lines.lineOf(session))?.text, 'Invented first')
    reads.reset()
    assert.equal((await lines.lineOf(session))?.text, 'Invented first')
    assert.equal(reads.bytes(), 0, 'an unchanged session is not read again')
    const grown = first + jsonl({ type: 'assistant', timestamp: '2026-11-02T09:05:00.000Z', message: { content: [{ type: 'text', text: 'Invented second' }] } })
    await writeFile(path, grown)
    assert.equal((await lines.lineOf({ ...session, lastAt: '2026-11-02T09:05:00.000Z', file: { path: session.file!.path, size: Buffer.byteLength(grown) } }))?.text, 'Invented second')
    assert.ok(reads.bytes() > 0)
    // Hermes: the newest assistant message with a line, from the profile's database
    await hermesDb(join(dir, '.hermes', 'profiles', 'invented', 'state.db'))
    const hermes = view({ key: 'hermes:h_one', provider: 'hermes', sessionId: 'h_one', lastAt: '2026-11-02T09:00:00.000Z', file: { path: '~/.hermes/profiles/invented/state.db', size: 1 } })
    assert.deepEqual(await lines.lineOf(hermes), { text: 'Invented hermes answer', at: new Date(1793610000 * 1000).toISOString() })
    await lines.lineOf(hermes)
    assert.equal(hermesReads, 1)
    // no file, and a file that cannot be read, give none
    assert.equal(await lines.lineOf(view({ key: 'claude:none', provider: 'claude', sessionId: 'none' })), null)
    const gone = view({ key: 'claude:gone', provider: 'claude', sessionId: 'gone', lastAt: '2026-11-02T09:00:00.000Z', file: { path: '~/later.jsonl', size: Buffer.byteLength(first) } })
    assert.equal(await lines.lineOf(gone), null)
    // a read that failed is not kept: once the file can be read, the same unchanged session is read again
    await writeFile(join(dir, 'later.jsonl'), first)
    assert.equal((await lines.lineOf(gone))?.text, 'Invented first')
    // so is a Hermes database that could not be read
    const late = view({ key: 'hermes:h_late', provider: 'hermes', sessionId: 'h_one', lastAt: '2026-11-02T09:00:00.000Z', file: { path: '~/.hermes/profiles/late/state.db', size: 1 } })
    assert.equal(await lines.lineOf(late), null)
    await hermesDb(join(dir, '.hermes', 'profiles', 'late', 'state.db'))
    assert.equal((await lines.lineOf(late))?.text, 'Invented hermes answer')
  } finally {
    await cleanup()
  }
})

test('the home folder in a line is written as ~, and a longer name that starts with it is left alone', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const text = jsonl({ type: 'assistant', timestamp: '2026-11-02T09:00:00.000Z', message: { content: [{ type: 'text', text: `Wrote ${dir}/notes.md, not ${dir}-other/x, in ${dir}.` }] } })
    await writeFile(join(dir, 'c.jsonl'), text)
    const lines = createSessionLines({ home: dir })
    const line = await lines.lineOf(view({ key: 'claude:c', provider: 'claude', sessionId: 'c', file: { path: '~/c.jsonl', size: Buffer.byteLength(text) } }))
    assert.equal(line?.text, `Wrote ~/notes.md, not ${dir}-other/x, in ~.`)
  } finally {
    await cleanup()
  }
})

test('the home folder is written as ~ before a line is cut, so a long home folder never shows whole or cut inside it', () => {
  const home = `/invented/${'h'.repeat(190)}`
  assert.equal(lastLineOf(`Saved ${home}/report.md and ${home}.`, home), 'Saved ~/report.md and ~.')
  const cut = lastLineOf(`${'w'.repeat(lineLimit)} ${home}/x`, home) ?? ''
  assert.equal([...cut].length, lineLimit)
  assert.ok(!cut.includes('/invented/'), 'no part of the home folder is left in a cut line')
})

test('where a session started, in words', () => {
  const at = (provider: 'claude' | 'codex' | 'hermes', entrypoint: string | null, origin: 'discovered' | 'pitview' = 'discovered') => startedInOf({ provider, entrypoint, origin })
  assert.deepEqual(
    [at('claude', 'claude-desktop'), at('claude', 'cli'), at('claude', 'claude-vscode'), at('claude', 'sdk-cli'), at('claude', null), at('claude', 'invented'), at('claude', 'sdk-cli', 'pitview'), at('codex', 'codex_exec'), at('codex', 'codex_cli_rs'), at('codex', null), at('hermes', 'desktop'), at('hermes', 'gui'), at('hermes', 'cli'), at('hermes', 'cron'), at('hermes', null)],
    ['Desktop app', 'Claude Code', 'VS Code', 'Claude SDK', 'Claude', 'Claude (invented)', 'Pit View', 'Codex exec', 'Codex CLI', 'Codex', 'Hermes desktop', 'Hermes desktop', 'Hermes CLI', 'Hermes (cron)', 'Hermes'],
  )
})

test('the resume command forks a session Pit View did not start, resumes its own runs by their recorded command, and names a Hermes profile', () => {
  const base = { cwd: '~/dev/orbit', file: null }
  assert.equal(resumeOf({ ...base, provider: 'claude', sessionId: 'c1', origin: 'discovered' }, null), 'cd ~/dev/orbit && claude --resume c1 --fork-session')
  assert.equal(resumeOf({ ...base, provider: 'claude', sessionId: 'c1', origin: 'pitview' }, 'cd ~/agents/worktrees/run-7 && claude --resume c1'), 'cd ~/agents/worktrees/run-7 && claude --resume c1')
  assert.equal(resumeOf({ ...base, provider: 'claude', sessionId: 'c1', origin: 'pitview' }, null), 'cd ~/dev/orbit && claude --resume c1')
  // a recorded command is used only for Pit View's own runs
  assert.equal(resumeOf({ ...base, provider: 'codex', sessionId: 'x1', origin: 'discovered' }, 'invented recorded'), 'cd ~/dev/orbit && codex fork x1')
  assert.equal(resumeOf({ ...base, provider: 'codex', sessionId: 'x1', origin: 'pitview' }, null), 'cd ~/dev/orbit && codex resume x1')
  assert.equal(resumeOf({ ...base, provider: 'hermes', sessionId: 'h1', origin: 'discovered', file: { path: '~/.hermes/profiles/invented/state.db', size: 1 } }, null), 'cd ~/dev/orbit && hermes -p invented chat --resume h1')
  assert.equal(resumeOf({ ...base, provider: 'hermes', sessionId: 'h1', origin: 'discovered', file: { path: '~/.hermes/state.db', size: 1 } }, null), 'cd ~/dev/orbit && hermes chat --resume h1')
  assert.equal(resumeOf({ cwd: null, file: null, provider: 'claude', sessionId: 'c1', origin: 'discovered' }, null), 'claude --resume c1 --fork-session')
  assert.equal(resumeOf({ cwd: '~/dev/an invented dir', file: null, provider: 'claude', sessionId: 'c1', origin: 'discovered' }, null), "cd ~/'dev/an invented dir' && claude --resume c1 --fork-session")
})

const itemOf = (id: number, over: Partial<ItemLinks> = {}): ItemLinks => ({ id, title: `Invented item ${id}`, ticketKey: null, stage: 'waitingOnReview', stageLabel: 'Waiting on review', prs: [], links: [], ...over })
const prLink = (number: number) => ({ linkId: number, number, title: null, url: null, state: 'open' as const, origin: 'auto' })
const sessionLink = (id: number, ref: string) => ({ id, kind: 'session', ref, origin: 'manual', actor: 'pit-view', createdAt: null, removedAt: null })

test('a session\'s work item is the one it is linked to as a session, else the first with one of its PRs; a work item\'s owning session is the one active last', async () => {
  const items = [itemOf(1, { prs: [prLink(101)] }), itemOf(2, { prs: [prLink(102)], links: [sessionLink(9, 'claude:s2')] })]
  assert.equal(workItemOf({ key: 'claude:s1', prNumbers: [101] }, items)?.id, 1)
  // linked by hand to item 2 wins over its PR on item 1
  assert.equal(workItemOf({ key: 'claude:s2', prNumbers: [101] }, items)?.id, 2)
  assert.equal(workItemOf({ key: 'claude:s3', prNumbers: [] }, items), null)
  const lines = { lineOf: async (session: SessionView) => ({ text: `line of ${session.key}`, at: null }) }
  const sessions = [
    view({ key: 'claude:old', provider: 'claude', sessionId: 'old', prNumbers: [101], lastAt: '2026-11-01T09:00:00.000Z' }),
    view({ key: 'codex:new', provider: 'codex', sessionId: 'new', prNumbers: [101], lastAt: '2026-11-02T09:00:00.000Z', entrypoint: 'codex_exec' }),
    view({ key: 'claude:none', provider: 'claude', sessionId: 'none', prNumbers: [101], lastAt: null }),
  ]
  assert.deepEqual(await owningSessionOf(sessions, items[0]!, lines), { key: 'codex:new', provider: 'codex', title: null, startedIn: 'Codex exec', lastAt: '2026-11-02T09:00:00.000Z', lastLine: { text: 'line of codex:new', at: null } })
  assert.equal(await owningSessionOf(sessions, itemOf(3), lines), null)
})

test('the filters: days, a PR, a work item, and unlinked, each narrowing; anything else is refused', () => {
  const now = Date.parse('2026-11-15T12:00:00.000Z')
  const listing = (key: string, over: Partial<SessionListing>): SessionListing => ({ ...view({ key, provider: 'claude', sessionId: key }), startedIn: 'Claude', resume: null, workItem: null, lastLine: null, heldPrs: [], ...over })
  const item = itemOf(5, { prs: [prLink(101)] })
  const workItem = { id: 5, title: item.title, ticketKey: null, stage: item.stage, stageLabel: item.stageLabel }
  const all = [
    listing('recent-pr', { lastAt: '2026-11-14T12:00:00.000Z', prNumbers: [101], workItem }),
    listing('recent-free', { lastAt: '2026-11-10T12:00:00.000Z' }),
    listing('old-free', { lastAt: '2026-10-01T12:00:00.000Z' }),
    listing('never', { lastAt: null }),
    listing('pr-no-item', { lastAt: '2026-11-14T12:00:00.000Z', prNumbers: [104] }),
  ]
  const keys = (filters: Parameters<typeof filterSessions>[1]) => filterSessions(all, filters, [item], now).map((session) => session.key)
  assert.deepEqual(keys({ days: 14 }), ['recent-pr', 'recent-free', 'pr-no-item'])
  assert.deepEqual(keys({ pr: 101 }), ['recent-pr'])
  assert.deepEqual(keys({ work: 5 }), ['recent-pr'])
  assert.deepEqual(keys({ work: 6 }), [])
  assert.deepEqual(keys({ unlinked: true }), ['recent-free', 'old-free', 'never'])
  assert.deepEqual(keys({ unlinked: false }), ['recent-pr', 'pr-no-item'])
  assert.deepEqual(keys({ days: 14, unlinked: true }), ['recent-free'])
  assert.deepEqual(sessionFiltersOf(new URLSearchParams('days=14&pr=%23101&work=5&unlinked=true')), { days: 14, pr: 101, work: 5, unlinked: true })
  // a bad value, an unknown name (a misspelled filter never answers the whole list), and a repeated name are refused
  for (const bad of ['days=0', 'days=366', 'days=x', 'pr=0', 'pr=abc', 'work=-1', 'unlinked=yes', 'works=5', 'day=14', 'pr=1&pr=2']) assert.ok('error' in sessionFiltersOf(new URLSearchParams(bad)), bad)
})

test('the provider and started by filters narrow with the others, and the query reads them, the search, and the page', () => {
  const now = Date.parse('2026-11-15T12:00:00.000Z')
  const row = (key: string, provider: SessionView['provider'], origin: SessionView['origin'], lastAt = '2026-11-14T12:00:00.000Z') => ({ ...view({ key, provider, sessionId: key, origin, lastAt }), workItem: null })
  const all = [row('c-found', 'claude', 'discovered'), row('c-own', 'claude', 'pitview'), row('x-own', 'codex', 'pitview'), row('h-found', 'hermes', 'discovered'), row('c-old', 'claude', 'pitview', '2026-10-01T12:00:00.000Z')]
  const keys = (query: string): string[] => {
    const filters = sessionFiltersOf(new URLSearchParams(query))
    assert.ok(!('error' in filters), query)
    return filterSessions(all, filters, [], now).map((session) => session.key)
  }
  assert.deepEqual(keys('provider=claude'), ['c-found', 'c-own', 'c-old'])
  assert.deepEqual(keys('provider=codex'), ['x-own'])
  assert.deepEqual(keys('provider=hermes'), ['h-found'])
  assert.deepEqual(keys('origin=pitview&days=14'), ['c-own', 'x-own'])
  assert.deepEqual(keys('origin=discovered'), ['c-found', 'h-found'])
  assert.deepEqual(keys('origin=pitview&provider=claude&days=14'), ['c-own'])
  assert.deepEqual(sessionFiltersOf(new URLSearchParams('q=+Invented++RETRY+&provider=codex&origin=pitview&page=3')), { words: ['invented', 'retry'], provider: 'codex', origin: 'pitview', page: 3, size: 50 })
  assert.deepEqual(sessionFiltersOf(new URLSearchParams('page=1&size=200')), { page: 1, size: 200 })
  assert.deepEqual(sessionFiltersOf(new URLSearchParams('page=2&list=0123456789abcdef')), { page: 2, size: 50, list: '0123456789abcdef' })
  // an empty search is none, and no page asked for is none answered
  assert.deepEqual(sessionFiltersOf(new URLSearchParams('q=+')), {})
  for (const bad of ['provider=agy', 'provider=', 'origin=disk', 'page=0', 'page=x', 'page=1.5', 'page=1&size=0', 'page=1&size=201', 'size=20', 'q=a&q=b', 'list=0123456789abcdef', 'page=1&list=', 'page=1&list=x']) assert.ok('error' in sessionFiltersOf(new URLSearchParams(bad)), bad)
})

test('the search keeps a session with every word in its title, last line, or branch, in any case, and in nothing else of it', async () => {
  const said = new Map([['a', 'Pushed the invented retry fix.'], ['b', 'Invented summary sent.']])
  const read: string[] = []
  const lines = { lineOf: async (session: SessionView) => { read.push(session.key); const text = said.get(session.key); return text === undefined ? null : { text, at: null } } }
  const all = [
    view({ key: 'a', provider: 'claude', sessionId: 'id-a', title: 'Invented crane', branch: 'fix/hoist', cwd: '~/dev/elsewhere' }),
    view({ key: 'b', provider: 'claude', sessionId: 'id-b', title: null, branch: 'main' }),
    view({ key: 'c', provider: 'codex', sessionId: 'id-c', title: 'Crane notes', branch: null }),
  ]
  const keys = async (...words: string[]): Promise<string[]> => (await searchSessions(all, words, lines)).map((session) => session.key)
  assert.deepEqual(await keys('crane'), ['a', 'c'])
  assert.deepEqual(await keys('retry'), ['a'])
  assert.deepEqual(await keys('hoist'), ['a'])
  // the words may be found in different parts, but each must be found
  assert.deepEqual(await keys('crane', 'pushed', 'fix/'), ['a'])
  assert.deepEqual(await keys('crane', 'summary'), [])
  assert.deepEqual(await keys('elsewhere'), [])
  // with no search, no line is read
  read.length = 0
  assert.deepEqual(await keys(), ['a', 'b', 'c'])
  assert.deepEqual(read, [])
})

test('a page holds its share of the matches in order, and one past the last answers the last', () => {
  const all = Array.from({ length: 120 }, (_, index) => index)
  const first = pageOfSessions(all, 1, 50)
  assert.deepEqual([first.total, first.page, first.pages, first.size, first.sessions.length, first.sessions[0]], [120, 1, 3, 50, 50, 0])
  assert.deepEqual([pageOfSessions(all, 2, 50).sessions[0], pageOfSessions(all, 3, 50).sessions], [50, all.slice(100)])
  assert.deepEqual([pageOfSessions(all, 9, 50).page, pageOfSessions(all, 9, 50).sessions.length], [3, 20])
  assert.deepEqual(pageOfSessions([], 4, 50), { total: 0, page: 1, pages: 1, size: 50, sessions: [] })
})

test('a held list keeps its sessions and their order under one name, answers only the query it was made for, and the one least recently asked for is dropped first', () => {
  const lists = createSessionLists(2)
  const query = heldQueryOf('example/orbit', { days: 14, page: 1, size: 25 })
  // the page, its size, and the list asked by are no part of what the list was made for; the repository and a filter are
  assert.equal(heldQueryOf('example/orbit', { days: 14, page: 3, size: 10, list: '0123456789abcdef' }), query)
  assert.notEqual(heldQueryOf('example/crane', { days: 14 }), query)
  const other = heldQueryOf('example/orbit', { days: 14, provider: 'codex' })
  assert.notEqual(other, query)
  const first = lists.hold(query, ['a', 'b', 'c'])
  assert.match(first, /^[0-9a-f]{16}$/)
  assert.equal(lists.hold(query, ['a', 'b', 'c']), first)
  const second = lists.hold(query, ['c', 'a', 'b'])
  assert.notEqual(second, first)
  assert.deepEqual([lists.find(first, query), lists.find(first, other), lists.find('0123456789abcdef', query)], [['a', 'b', 'c'], null, null])
  // the first was asked for since, so the second goes
  const third = lists.hold(other, ['a'])
  assert.deepEqual([lists.find(second, query), lists.find(first, query), lists.find(third, other)], [null, ['a', 'b', 'c'], ['a']])
})

// a throwaway home with a clone of the scenario's repository and three invented Claude sessions in it: one on PR #101's branch, one on the primary branch, and one older than 14 days
const buildHome = async (home: string): Promise<{ clone: string, ids: { onPr: string, free: string, old: string } }> => {
  const clone = join(home, 'dev', 'orbit')
  await mkdir(join(clone, '.git'), { recursive: true })
  await writeFile(join(clone, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(clone, '.git', 'config'), `[remote "origin"]\n\turl = git@github.com:${scenario.repo}.git\n`)
  const ids = { onPr: 'd0000000-0000-4000-8000-000000000001', free: 'd0000000-0000-4000-8000-000000000002', old: 'd0000000-0000-4000-8000-000000000003' }
  const put = async (id: string, at: string, branch: string, entrypoint: string, said: string): Promise<void> => {
    const path = join(home, '.claude', 'projects', claudeProjectName(clone), `${id}.jsonl`)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, jsonl(
      { type: 'user', cwd: clone, gitBranch: branch, entrypoint, sessionId: id, timestamp: at, message: { role: 'user', content: 'Invented request' } },
      { type: 'assistant', cwd: clone, gitBranch: branch, sessionId: id, timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: said }] } },
    ))
    await utimes(path, new Date(at), new Date(at))
  }
  await put(ids.onPr, '2026-10-26T13:00:00.000Z', 'fix/webhook-retry', 'claude-desktop', 'Invented retry work\nPushed the invented retry fix.')
  await put(ids.free, '2026-10-25T09:00:00.000Z', 'main', 'cli', 'Invented standup summary.')
  await put(ids.old, '2026-10-01T09:00:00.000Z', 'main', 'cli', 'Invented old answer.')
  return { clone, ids }
}

test('on a started server: the Sessions tab\'s read lists the last 14 days with PR, work item, last line, and resume command, the filters narrow it, and a work item carries its owning session\'s line', async () => {
  const { dir: home, cleanup } = await tempDir()
  const { clone, ids } = await buildHome(home)
  const world = fakeDispatch()
  const retry = world.add({ title: 'Invented webhook retries', externalTicket: { system: 'jira', key: 'ORB-251', url: null } }).id
  const configPath = join(home, '.config', 'pit-view', 'config.json')
  await mkdir(join(configPath, '..'), { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo: scenario.repo, viewer: scenario.viewer, cloneDir: clone, work: { dispatchUrl: fakeDispatchUrl, project: fakeProject } }))
  await mkdir(join(home, 'public'), { recursive: true })
  await writeFile(join(home, 'public', 'index.html'), '<!doctype html>\n<html><head><title>fixture</title></head><body></body></html>\n')
  await writeFile(join(home, 'public', 'sessions.html'), '<!doctype html>\n<html><head><title>sessions fixture</title></head><body></body></html>\n')
  const time = fakeTime()
  const server = await startServer({
    home, port: 0, runner: fixtureRunner().runner, clock: time.clock, timers: time.timers, timeZone: scenario.timeZone, configPath,
    cachePath: join(home, '.local', 'state', 'pit-view', 'cache.sqlite'), stateDir: join(home, '.local', 'state', 'pit-view'), publicDir: join(home, 'public'),
    launch: fakeLaunch().deps, log: () => {}, pageSize: scenario.pageSize, dispatch: { fetch: world.fetch, socket: null },
  })
  try {
    // a cycle caches the PRs and reads Dispatch; the next read after the scan goes stale scans again and links the PR by its branch
    await server.poller.idle()
    await ask(server.port, 'POST', '/api/refresh')
    await server.poller.idle()
    await server.work?.refresh()
    time.advance(16_000)
    const answer = await ask(server.port, 'GET', '/api/sessions?days=14')
    assert.equal(answer.status, 200)
    assert.ok(!answer.body.includes(home), 'no path is answered whole')
    const listed = JSON.parse(answer.body) as { sessions: SessionListing[] }
    assert.deepEqual(listed.sessions.map((session) => session.key), [`claude:${ids.onPr}`, `claude:${ids.free}`])
    const onPr = listed.sessions[0]!
    assert.deepEqual(onPr.prNumbers, [101])
    assert.deepEqual([onPr.workItem?.id, onPr.workItem?.ticketKey], [retry, 'ORB-251'])
    assert.equal(onPr.startedIn, 'Desktop app')
    // what the cache holds of each linked PR, which the Sessions tab opens a drawer on
    assert.deepEqual(onPr.heldPrs.map((pr) => pr.number), [101])
    assert.ok((onPr.heldPrs[0]?.title ?? '') !== '')
    assert.deepEqual(listed.sessions[1]!.heldPrs, [])
    assert.equal(onPr.resume, `cd ~/dev/orbit && claude --resume ${ids.onPr} --fork-session`)
    assert.deepEqual(onPr.lastLine, { text: 'Pushed the invented retry fix.', at: '2026-10-26T13:00:00.000Z' })
    const free = listed.sessions[1]!
    assert.deepEqual([free.workItem, free.prNumbers, free.startedIn, free.lastLine?.text], [null, [], 'Claude Code', 'Invented standup summary.'])
    const keys = async (query: string): Promise<string[]> => (JSON.parse((await ask(server.port, 'GET', `/api/sessions?${query}`)).body) as { sessions: SessionListing[] }).sessions.map((session) => session.key)
    assert.deepEqual(await keys('days=14&unlinked=true'), [`claude:${ids.free}`])
    assert.deepEqual(await keys('unlinked=true'), [`claude:${ids.free}`, `claude:${ids.old}`])
    assert.deepEqual(await keys('pr=101'), [`claude:${ids.onPr}`])
    assert.deepEqual(await keys(`work=${retry}`), [`claude:${ids.onPr}`])
    assert.equal((await ask(server.port, 'GET', '/api/sessions?days=0')).status, 400)
    assert.equal((await ask(server.port, 'GET', `/api/sessions?works=${retry}`)).status, 400)
    // the search reads the title, the last line, and the branch of every match, and a page is cut from what every filter keeps
    assert.deepEqual(await keys('days=14&q=pushed+RETRY'), [`claude:${ids.onPr}`])
    assert.deepEqual(await keys('days=14&q=webhook-retry'), [`claude:${ids.onPr}`])
    assert.deepEqual(await keys('q=invented+answer'), [`claude:${ids.old}`])
    assert.deepEqual(await keys('days=14&provider=codex'), [])
    assert.deepEqual(await keys('origin=discovered'), [`claude:${ids.onPr}`, `claude:${ids.free}`, `claude:${ids.old}`])
    const paged = async (query: string): Promise<SessionListPage> => JSON.parse((await ask(server.port, 'GET', `/api/sessions?${query}`)).body) as SessionListPage
    const second = await paged('page=2&size=1')
    assert.deepEqual([second.repo, second.total, second.page, second.pages, second.size, second.sessions.map((session) => session.key)], [scenario.repo, 3, 2, 3, 1, [`claude:${ids.free}`]])
    assert.deepEqual(second.sessions[0], free)
    // the search finds a session that is not on the page asked for, and the page past the last is the last
    const found = await paged('q=answer&page=3&size=1')
    assert.deepEqual([found.total, found.page, found.pages, found.sessions.map((session) => session.key)], [1, 1, 1, [`claude:${ids.old}`]])
    // a session that becomes active between two pages moves no row across them: the pages of the list first read hold every session once, each as it is now, and a read naming no list begins a new one
    const oldFile = join(home, '.claude', 'projects', claudeProjectName(clone), `${ids.old}.jsonl`)
    const opening = await paged('page=1&size=1')
    assert.deepEqual(opening.sessions.map((session) => session.key), [`claude:${ids.onPr}`])
    await appendFile(oldFile, jsonl({ type: 'assistant', cwd: clone, gitBranch: 'main', sessionId: ids.old, timestamp: '2026-10-26T14:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Invented new answer.' }] } }))
    await utimes(oldFile, new Date('2026-10-26T14:00:00.000Z'), new Date('2026-10-26T14:00:00.000Z'))
    time.advance(16_000)
    const next = await paged(`page=2&size=1&list=${opening.list}`)
    const last = await paged(`page=3&size=1&list=${opening.list}`)
    assert.deepEqual([next, last].map((page) => [page.total, page.page, page.list, page.sessions.map((session) => session.key)]), [[3, 2, opening.list, [`claude:${ids.free}`]], [3, 3, opening.list, [`claude:${ids.old}`]]])
    assert.deepEqual([last.sessions[0]?.lastAt, last.sessions[0]?.lastLine?.text], ['2026-10-26T14:00:00.000Z', 'Invented new answer.'])
    const anew = await paged('page=1&size=3')
    assert.deepEqual(anew.sessions.map((session) => session.key), [`claude:${ids.old}`, `claude:${ids.onPr}`, `claude:${ids.free}`])
    assert.notEqual(anew.list, opening.list)
    // a list held for other filters, or no longer held, is not used: the page is cut from the matches as they stand
    assert.deepEqual((await paged(`page=1&size=3&unlinked=true&list=${opening.list}`)).sessions.map((session) => session.key), [`claude:${ids.old}`, `claude:${ids.free}`])
    const forgotten = await paged('page=1&size=3&list=0123456789abcdef')
    assert.deepEqual([forgotten.list, forgotten.sessions], [anew.list, anew.sessions])
    // a caller that asks for no page gets every match, and no page fields
    assert.deepEqual(Object.keys(listed).sort(), ['repo', 'scannedAt', 'sessions'])
    assert.equal((await ask(server.port, 'GET', '/api/sessions?provider=agy')).status, 400)
    // the catalog names every filter a caller may give
    const catalog = (JSON.parse((await ask(server.port, 'GET', '/api/routes')).body) as { routes: { path: string, description: string }[] }).routes.find((route) => route.path === '/api/sessions')
    for (const name of ['days', 'pr', 'work', 'unlinked', 'provider', 'origin', 'q', 'page', 'size', 'list']) assert.match(catalog?.description ?? '', new RegExp(`\\b${name}\\b`))
    // one session by its key answers as the list does
    assert.deepEqual(JSON.parse((await ask(server.port, 'GET', `/api/sessions/claude:${ids.onPr}`)).body), onPr)
    // the work item carries its owning session's line, on the list and on its own
    const list = JSON.parse((await ask(server.port, 'GET', '/api/work')).body) as WorkList
    const item = list.items.find((candidate) => candidate.id === retry)
    assert.deepEqual(item?.session, { key: `claude:${ids.onPr}`, provider: 'claude', title: null, startedIn: 'Desktop app', lastAt: '2026-10-26T13:00:00.000Z', lastLine: { text: 'Pushed the invented retry fix.', at: '2026-10-26T13:00:00.000Z' } })
    const one = JSON.parse((await ask(server.port, 'GET', `/api/work/${retry}`)).body) as WorkItemDetail
    assert.deepEqual(one.session, item?.session)
    // the tab's page is served at its own address
    const page = await ask(server.port, 'GET', '/sessions')
    assert.equal(page.status, 200)
    assert.match(page.body, /sessions fixture/)
    assert.equal((await ask(server.port, 'GET', '/sessions?q=retry&page=2')).status, 200, 'the address the page keeps its filters in is served too')
  } finally {
    await server.close()
    await cleanup()
  }
})
