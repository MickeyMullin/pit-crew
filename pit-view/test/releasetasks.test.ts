// test/releasetasks.test.ts
// what a release entry lists (src/releasetasks.ts): the summary's first sentence, the closing note
// that gives it, the home folder written as ~, the finished tasks listed unasked, the board's
// address, and the board's two reads, all against invented tasks
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boardReader, boardUrl, closingSummary, firstSentence, gatherTasks, releaseTask, summaryLimit, toBoardTask, unlistedDone, withTilde } from '../src/releasetasks.ts'
import type { BoardRow, BoardTask, Fetch } from '../src/releasetasks.ts'

const home = '/home/tester'

const row = (id: number, over: Partial<BoardRow> = {}): BoardRow =>
  ({ id, title: `Invented task ${id}`, kind: 'work', status: 'done', project: 'Pit View', completedAt: '2026-12-16T15:00:00Z', ...over })

const task = (id: number, notes: BoardTask['notes'] = [], over: Partial<BoardTask> = {}): BoardTask =>
  ({ ...row(id), notes, doneAt: ['2026-12-16T15:00:00Z'], ...over })

test('a summary is the first sentence of the first paragraph, on one line, without a heading or list mark, cut at a word', () => {
  assert.equal(firstSentence('Adds the panel. Then more.', home), 'Adds the panel.')
  assert.equal(firstSentence('## Closing\n\n- Adds the\n  panel! And more', home), 'Adds the panel!')
  assert.equal(firstSentence('No full stop here\n\nSecond paragraph.', home), 'No full stop here')
  // a stop inside a word, as in a version number or a file name, does not end the sentence
  assert.equal(firstSentence('Bumps v1.2 to read config.json first. Rest.', home), 'Bumps v1.2 to read config.json first.')
  assert.equal(firstSentence('  \n\n ', home), null)
  assert.equal(firstSentence('# Only a heading', home), null)
  const long = firstSentence(`${'word '.repeat(80)}end.`, home) ?? ''
  assert.ok(long.length <= summaryLimit, String(long.length))
  assert.match(long, /^word( word)*…$/)
})

test('the home folder is written as ~, and only where it is the whole folder', () => {
  assert.equal(withTilde(`see ${home}/notes and ${home}.`, home), 'see ~/notes and ~.')
  assert.equal(withTilde(`${home}2/x and ${home}-old`, home), `${home}2/x and ${home}-old`)
  assert.equal(withTilde('/ stays', '/'), '/ stays')
  assert.equal(releaseTask(task(1, [], { title: `Fix  ${home}/x\nnow` }), { date: '2026-12-17', home }).title, 'Fix ~/x now')
})

test('the closing note is the last note at or before the task was last marked done, and Night Crew\'s report is no summary', () => {
  const note = (text: string, at: string, actor = 'luci') => ({ actor, text, at })
  assert.equal(closingSummary(task(1, [note('Filed.', '2026-12-01T00:00:00Z'), note('Closes it. More.', '2026-12-16T15:00:00Z')]), home), 'Closes it.')
  // a note after it was done is not the closing note
  assert.equal(closingSummary(task(1, [note('Closes it.', '2026-12-16T14:00:00Z'), note('Later thought.', '2026-12-16T16:00:00Z')]), home), 'Closes it.')
  // Night Crew's report, by its actor or its first line, leaves no summary, and an earlier note is not taken instead
  assert.equal(closingSummary(task(1, [note('Filed.', '2026-12-01T00:00:00Z'), note('Shipped.', '2026-12-16T14:59:00Z', 'night-crew')]), home), null)
  assert.equal(closingSummary(task(1, [note('[night-crew nc-1 shipped]\n\nShipped.', '2026-12-16T14:59:00Z', 'someone')]), home), null)
  // reopened and done again: the last time it was marked done counts
  assert.equal(closingSummary(task(1, [note('First close.', '2026-12-10T00:00:00Z'), note('Second close.', '2026-12-16T14:00:00Z')], { doneAt: ['2026-12-10T00:00:01Z', '2026-12-16T15:00:00Z'] }), home), 'Second close.')
  // with no status event, its completion time stands in; with neither, there is no closing note
  assert.equal(closingSummary(task(1, [note('Closes it.', '2026-12-16T14:00:00Z')], { doneAt: [] }), home), 'Closes it.')
  assert.equal(closingSummary(task(1, [note('Closes it.', '2026-12-16T14:00:00Z')], { doneAt: [], completedAt: null }), home), null)
  assert.equal(closingSummary(task(1), home), null)
  // a sentence crediting a model, a provider, or an agent is no summary either, in any letter case
  for (const credit of ['Reviewed by Codex, verdict clean.', 'The work was built by claude-sonnet-5-5.', 'Handed to Grok 4.7 review (grok-4.7, xai).', 'Picked up by Luci in the session.', 'Landed by the night crew morning pass.', 'Hermes card t_1 completed.', 'Judged against the work\'s (anthropic) family.']) {
    assert.equal(closingSummary(task(1, [note(credit, '2026-12-16T14:00:00Z')]), home), null, credit)
  }
  // a word that only contains a name is not one
  assert.equal(closingSummary(task(1, [note('Opusculum and claudication stay.', '2026-12-16T14:00:00Z')]), home), 'Opusculum and claudication stay.')
})

test('a listed task carries its finished day in Eastern time, or the entry\'s day before it is done, and the summary given, found, or held', () => {
  assert.deepEqual(releaseTask(task(1, [], { completedAt: '2026-12-17T03:00:00Z' }), { date: '2026-12-18', home }), { id: 1, title: 'Invented task 1', date: '2026-12-16' })
  assert.deepEqual(releaseTask(task(1, [], { status: 'open', completedAt: null }), { date: '2026-12-18', home }), { id: 1, title: 'Invented task 1', date: '2026-12-18' })
  const closed = task(1, [{ actor: 'luci', text: 'Found.', at: '2026-12-16T14:00:00Z' }])
  assert.equal(releaseTask(closed, { date: '2026-12-18', home, given: 'Given.' }).summary, 'Given.')
  assert.equal(releaseTask(closed, { date: '2026-12-18', home, held: { id: 1, title: 'x', date: '2026-12-16', summary: 'Held.' } }).summary, 'Found.')
  // a finished task's summary comes from its closing note alone, so one held from an earlier rule never returns
  assert.equal(releaseTask(task(1), { date: '2026-12-18', home, held: { id: 1, title: 'x', date: '2026-12-16', summary: 'Held.' } }).summary, undefined)
  // a task not done yet keeps the summary an earlier --task gave it
  assert.equal(releaseTask(task(1, [], { status: 'open', completedAt: null }), { date: '2026-12-18', home, held: { id: 1, title: 'x', date: '2026-12-18', summary: 'Held.' } }).summary, 'Held.')
})

test('the tasks listed unasked are this project\'s finished tasks of every kind, however long ago they were finished, that no entry lists', () => {
  const rows = [
    row(1),
    row(2, { kind: 'bug' }),
    row(3, { kind: 'milestone' }),
    row(4, { project: 'Elsewhere' }),
    row(5, { status: 'open' }),
    row(6, { completedAt: '2025-01-02T04:59:00Z' }),
    row(7, { completedAt: '2026-12-15T05:00:00Z' }),
    row(8),
    row(9, { completedAt: null }),
  ]
  assert.deepEqual(unlistedDone(rows, { listed: new Set([8]) }).map((r) => r.id), [1, 2, 3, 6, 7])
})

test('the board\'s address is a plain web address, kept without its trailing slash', () => {
  assert.equal(boardUrl(' https://board.example.test/ '), 'https://board.example.test')
  assert.equal(boardUrl('http://board.example.test:8080/dispatch/'), 'http://board.example.test:8080/dispatch')
  for (const bad of ['board.example.test', 'ftp://board.example.test', 'https://board.example.test/?a=1', 'https://board.example.test/#x', 'https://u:p@board.example.test']) {
    assert.throws(() => boardUrl(bad), /board's address/, bad)
  }
})

test('the board is read with two GETs, the token only in its header, and a task\'s notes and done times from its event log', async () => {
  const asked: { url: string, headers: Record<string, string> }[] = []
  const answers = new Map<string, { status: number, body: unknown }>([
    ['/api/tasks?status=done&project=Pit%20View', { status: 200, body: [{ id: '5', title: 'Five', kind: 'work', status: 'done', project: 'Pit View', completedAt: '2026-12-16T00:00:00Z' }, { title: 'no id' }] }],
    ['/api/tasks/5', { status: 200, body: { id: 5, title: 'Five', kind: 'work', status: 'done', project: 'Pit View', completedAt: '2026-12-16T00:00:00Z', events: [
      { kind: 'note', createdAt: '2026-12-15T00:00:00Z', detail: { text: 'A note.', actor: 'luci' } },
      { kind: 'status', createdAt: '2026-12-16T00:00:00Z', detail: { from: 'open', to: 'done' } },
      { kind: 'status', createdAt: '2026-12-16T01:00:00Z', detail: { from: 'done', to: 'open' } },
      { kind: 'relation_added', createdAt: '2026-12-16T02:00:00Z', detail: {} },
    ] } }],
    ['/api/tasks/6', { status: 404, body: { error: 'Not found' } }],
    ['/api/tasks/7', { status: 500, body: {} }],
  ])
  const fetch: Fetch = async (url, init) => {
    asked.push({ url, headers: init.headers })
    const answer = answers.get(url.slice('https://board.example.test'.length))
    if (answer === undefined) throw new Error('no route')
    return { ok: answer.status === 200, status: answer.status, json: async () => answer.body }
  }
  const board = boardReader({ fetch, url: 'https://board.example.test', token: 'invented' })
  assert.deepEqual((await board.done()).map((r) => r.id), [5])
  assert.deepEqual(await board.task(5), { ...row(5, { title: 'Five', completedAt: '2026-12-16T00:00:00Z' }), notes: [{ actor: 'luci', text: 'A note.', at: '2026-12-15T00:00:00Z' }], doneAt: ['2026-12-16T00:00:00Z'] })
  assert.equal(await board.task(6), null)
  await assert.rejects(board.task(7), /answered 500/)
  await assert.rejects(board.task(8), /did not answer: no route/)
  assert.ok(asked.every((call) => call.headers.authorization === 'Bearer invented' && call.headers.accept === 'application/json'))
  assert.equal(toBoardTask({ id: 1 }), null)
  // without a token, no authorization header at all
  const bare: { headers: Record<string, string> }[] = []
  await boardReader({ fetch: async (_url, init) => {
    bare.push(init)
    return { ok: true, status: 200, json: async () => [] }
  }, url: 'https://board.example.test' }).done()
  assert.equal('authorization' in bare[0]!.headers, false)
})

test('gathering keeps a held task the board no longer answers for, drops one it no longer has, and refuses a named one it lacks', async () => {
  const known = new Map([[11, task(11, [], { status: 'open', completedAt: null, doneAt: [] })], [12, task(12)]])
  const board = (over: Partial<{ done: () => Promise<BoardRow[]>, task: (id: number) => Promise<BoardTask | null> }> = {}) => ({
    done: async () => [...known.values()].filter((t) => t.status === 'done'),
    task: async (id: number) => known.get(id) ?? null,
    ...over,
  })
  const base = { listed: new Set<number>(), date: '2026-12-17', home }
  const all = await gatherTasks({ ...base, board: board(), named: new Map([[11, 'Given.']]), held: [] })
  assert.deepEqual(all, { tasks: [{ id: 11, title: 'Invented task 11', date: '2026-12-17', summary: 'Given.' }, { id: 12, title: 'Invented task 12', date: '2026-12-16' }], warnings: [], complete: true })
  // a held task the board no longer has is dropped and said
  const gone = await gatherTasks({ ...base, board: board(), named: new Map(), held: [{ id: 30, title: 'Gone', date: '2026-12-16' }] })
  assert.deepEqual(gone.warnings, ['the board has no task 30 any more, so it is dropped'])
  assert.ok(!gone.tasks.some((t) => t.id === 30))
  await assert.rejects(gatherTasks({ ...base, board: board(), named: new Map([[30, undefined]]), held: [] }), /the board has no task 30/)
  // one read failing: the held task stays as it was, the list's row stands in without a summary, and it is not complete
  const flaky = await gatherTasks({ ...base, board: board({ task: async () => { throw new Error('timeout') } }), named: new Map(), held: [{ id: 11, title: 'Held 11', date: '2026-12-17', summary: 'Held.' }] })
  assert.equal(flaky.complete, false)
  assert.deepEqual(flaky.tasks, [{ id: 11, title: 'Held 11', date: '2026-12-17', summary: 'Held.' }, { id: 12, title: 'Invented task 12', date: '2026-12-16' }])
  // no board at all lists only what the file held
  const none = await gatherTasks({ ...base, board: null, named: new Map([[11, undefined]]), held: [] })
  assert.deepEqual(none, { tasks: [], warnings: ['task 11 could not be read, so it is not listed; run the writer again when the board answers'], complete: false })
})
