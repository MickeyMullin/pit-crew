// test/releaselog.test.ts
// the release log (src/releaselog.ts): the version's words, the Eastern day, the file's checks, the
// label's reader, the writer's keys and day numbers, the committed file itself, and pnpm
// release:entry against real git in a scratch repository with invented branches and an invented client
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { currentVersion, easternDate, formatVersion, parseReleaseLog, readReleaseVersion, releaseLogHeader, ReleaseLogError, serializeReleaseLog, writeBranchEntry } from '../src/releaselog.ts'
import type { ReleaseEntry, ReleaseLog, ReleaseTask } from '../src/releaselog.ts'
import type { Fetch } from '../src/releasetasks.ts'
import { conflictSide, runReleaseEntry } from '../scripts/release-entry.ts'
import { tempDir } from './helpers.ts'

// an invented task as an entry lists it
const t = (id: number, date = '2026-12-15', summary?: string): ReleaseTask => ({ id, title: `Invented task ${id}`, date, ...(summary === undefined ? {} : { summary }) })

const entry = (key: number, date: string, number: number, branch: string, tasks: ReleaseTask[] = [t(key + 100, date)]): ReleaseEntry =>
  ({ key, version: formatVersion(date, number), date, branch, tasks })

test('a version is the day in words, with the day number from the second entry of a day on', () => {
  assert.equal(formatVersion('2026-12-15', 1), 'v 2026 Dec 15')
  assert.equal(formatVersion('2026-12-15', 2), 'v 2026 Dec 15 (2)')
  assert.equal(formatVersion('2026-12-15', 3), 'v 2026 Dec 15 (3)')
  assert.equal(formatVersion('2027-01-05', 1), 'v 2027 Jan 5')
  assert.equal(formatVersion('2028-02-29', 12), 'v 2028 Feb 29 (12)')
  for (const bad of ['2026-02-31', '2027-02-29', '2026-13-01', '2026-12-5', 'Dec 15', '']) assert.throws(() => formatVersion(bad, 1), ReleaseLogError, bad)
})

test('the entry\'s day is the day in Eastern time, whatever the instant\'s UTC day', () => {
  // 11:30 PM Eastern on Dec 15 is already Dec 16 in UTC
  assert.equal(easternDate(Date.parse('2026-12-16T04:30:00Z')), '2026-12-15')
  assert.equal(easternDate(Date.parse('2026-12-16T05:30:00Z')), '2026-12-16')
  // summer time: UTC-4
  assert.equal(easternDate(Date.parse('2026-07-01T03:59:00Z')), '2026-06-30')
  assert.equal(easternDate(Date.parse('2026-07-01T04:00:00Z')), '2026-07-01')
})

test('the log is checked whole, and a log that cannot be read leaves the label without a version', () => {
  const good: ReleaseLog = { entries: [entry(2, '2026-12-15', 2, 'night-crew/b'), entry(1, '2026-12-15', 1, 'night-crew/a')] }
  assert.deepEqual(parseReleaseLog(JSON.parse(serializeReleaseLog(good))), good)
  assert.equal(currentVersion(JSON.parse(serializeReleaseLog(good))), 'v 2026 Dec 15 (2)')
  const refused: [unknown, RegExp][] = [
    [null, /no entries list/],
    [{ entries: {} }, /no entries list/],
    [{ entries: ['x'] }, /entry 1 is not an object/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), key: 0 }] }, /whole-number key/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), key: 1.5 }] }, /whole-number key/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), date: '2026-12-32' }] }, /not a calendar date/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), version: 'v 2026 Dec 16' }] }, /does not match its date/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), version: 'v 2026 Dec 15 (1)' }] }, /does not match its date/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), version: 'v 2026 Dec 15 extra' }] }, /does not match its date/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), branch: ' ' }] }, /no branch/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), tasks: {} }] }, /no task list/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), tasks: [1] }] }, /entry 1, task 1 is not an object/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), tasks: [{ ...t(1), id: '1' }] }] }, /task 1 has no whole-number id/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), tasks: [{ ...t(1), title: ' ' }] }] }, /task 1 has no title/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), tasks: [{ ...t(1), date: '2026-02-30' }] }] }, /not a calendar date/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), tasks: [{ ...t(1), summary: '' }] }] }, /task 1 has an empty summary/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), tasks: [{ ...t(1), html: '<b>' }] }] }, /task 1 has an unknown field "html"/],
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), tasks: [t(1), t(1, '2026-12-14')] }] }, /lists task 1 twice/],
    [{ entries: [entry(1, '2026-12-15', 1, 'a'), entry(2, '2026-12-15', 2, 'b')] }, /keys must fall from the top down/],
    [{ entries: [entry(1, '2026-12-15', 2, 'a'), entry(1, '2026-12-15', 1, 'b')] }, /keys must fall from the top down/],
  ]
  for (const [raw, message] of refused) {
    assert.throws(() => parseReleaseLog(raw), message)
    assert.equal(currentVersion(raw), null)
  }
  assert.equal(currentVersion({ entries: [] }), null)
})

test('the file at a path gives the version, or none with the reason', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'release-log.json')
    assert.match((await readReleaseVersion(file)).problem ?? '', /ENOENT/)
    await writeFile(file, '{ not json')
    assert.equal((await readReleaseVersion(file)).version, null)
    await writeFile(file, serializeReleaseLog({ entries: [] }))
    assert.deepEqual(await readReleaseVersion(file), { version: null, problem: 'the release log has no entries' })
    await writeFile(file, JSON.stringify({ entries: [{ key: 1 }] }))
    assert.match((await readReleaseVersion(file)).problem ?? '', /no date/)
    await writeFile(file, serializeReleaseLog({ entries: [entry(1, '2026-12-15', 1, 'night-crew/a')] }))
    assert.deepEqual(await readReleaseVersion(file), { version: 'v 2026 Dec 15', problem: null })
  } finally {
    await cleanup()
  }
})

test('the writer puts one entry for the branch on top of master\'s, keyed one past master\'s largest key and numbered within its day', () => {
  const empty: ReleaseLog = { entries: [] }
  const first = writeBranchEntry({ base: empty, current: null, date: '2026-12-15', branch: 'night-crew/a', tasks: [t(1)] })
  assert.deepEqual(first.entry, { key: 1, version: 'v 2026 Dec 15', date: '2026-12-15', branch: 'night-crew/a', tasks: [t(1)] })
  assert.equal(first.replaced, null)
  // a second the same day is (2); the next day starts over
  const second = writeBranchEntry({ base: first.log, current: first.log, date: '2026-12-15', branch: 'night-crew/b', tasks: [t(2)] })
  assert.deepEqual(second.log.entries.map((e) => [e.key, e.version]), [[2, 'v 2026 Dec 15 (2)'], [1, 'v 2026 Dec 15']])
  const third = writeBranchEntry({ base: second.log, current: second.log, date: '2026-12-16', branch: 'night-crew/c', tasks: [t(3, '2026-12-16')] })
  assert.deepEqual(third.entry, { key: 3, version: 'v 2026 Dec 16', date: '2026-12-16', branch: 'night-crew/c', tasks: [t(3, '2026-12-16')] })
  // a re-run against the same master keeps the entry's key and, given no list, carries its own
  const again = writeBranchEntry({ base: first.log, current: second.log, date: '2026-12-15', branch: 'night-crew/b' })
  assert.deepEqual(again.entry, second.entry)
  assert.deepEqual(again.replaced, second.entry)
  // c left master at a's entry and wrote key 2 too; once b landed, c's entry is renumbered above b's, with its tasks
  const cOwn: ReleaseLog = { entries: [entry(2, '2026-12-15', 2, 'night-crew/c', [t(9)]), ...first.log.entries] }
  const moved = writeBranchEntry({ base: second.log, current: cOwn, ancestor: first.log, date: '2026-12-15', branch: 'night-crew/c' })
  assert.deepEqual(moved.log.entries.map((e) => [e.key, e.version, e.branch]), [[3, 'v 2026 Dec 15 (3)', 'night-crew/c'], [2, 'v 2026 Dec 15 (2)', 'night-crew/b'], [1, 'v 2026 Dec 15', 'night-crew/a']])
  assert.deepEqual(moved.entry?.tasks, [t(9)])
  assert.equal(moved.replaced?.key, 2)
})

test('a branch that brings no task adds no entry and takes no number, and a task master already lists is dropped', () => {
  const master: ReleaseLog = { entries: [entry(1, '2026-12-15', 1, 'night-crew/a', [t(1)])] }
  const none = writeBranchEntry({ base: master, current: master, date: '2026-12-15', branch: 'night-crew/b', tasks: [] })
  assert.equal(none.entry, null)
  assert.deepEqual(none.log, master)
  // a task a landed branch listed is not listed twice; with nothing else, the entry goes
  const ownOld: ReleaseLog = { entries: [entry(2, '2026-12-15', 2, 'night-crew/b', [t(1)]), ...master.entries] }
  const dropped = writeBranchEntry({ base: master, current: ownOld, date: '2026-12-15', branch: 'night-crew/b' })
  assert.equal(dropped.entry, null)
  assert.equal(dropped.replaced?.key, 2)
  assert.deepEqual(dropped.log, master)
  // the rest stay, newest day first, then the higher id
  const kept = writeBranchEntry({ base: master, current: master, date: '2026-12-16', branch: 'night-crew/b', tasks: [t(1), t(4, '2026-12-14'), t(5, '2026-12-16'), t(6, '2026-12-16')] })
  assert.deepEqual(kept.entry?.tasks.map((task) => task.id), [6, 5, 4])
})

test('the writer refuses to rewrite a released entry, a second unlanded entry, or another branch\'s', () => {
  const master: ReleaseLog = { entries: [entry(2, '2026-12-15', 2, 'night-crew/b'), entry(1, '2026-12-15', 1, 'night-crew/a')] }
  const edited: ReleaseLog = { entries: [{ ...master.entries[0]!, tasks: [t(1)] }, master.entries[1]!] }
  assert.throws(() => writeBranchEntry({ base: master, current: edited, date: '2026-12-16', branch: 'night-crew/c' }), /changed or removed released entry \(key 2\)/)
  assert.throws(() => writeBranchEntry({ base: master, current: { entries: [master.entries[0]!] }, date: '2026-12-16', branch: 'night-crew/c' }), /changed or removed released entry \(key 1\)/)
  const two: ReleaseLog = { entries: [entry(4, '2026-12-16', 2, 'night-crew/c'), entry(3, '2026-12-16', 1, 'night-crew/c'), ...master.entries] }
  assert.throws(() => writeBranchEntry({ base: master, current: two, date: '2026-12-16', branch: 'night-crew/c' }), /2 entries that master's does not/)
  const theirs: ReleaseLog = { entries: [entry(3, '2026-12-16', 1, 'night-crew/d'), ...master.entries] }
  assert.throws(() => writeBranchEntry({ base: master, current: theirs, date: '2026-12-16', branch: 'night-crew/c' }), /written by night-crew\/d, not night-crew\/c/)
  assert.throws(() => writeBranchEntry({ base: master, current: null, date: '2026-12-16', branch: ' ' }), /name of the branch/)
})

test('the committed release log reads, says what its header says, and gives the label its version', async () => {
  const text = await readFile(join(import.meta.dirname, '..', 'release-log.json'), 'utf8')
  const log = parseReleaseLog(JSON.parse(text))
  assert.ok(log.entries.length > 0)
  assert.equal(serializeReleaseLog(log), text)
  assert.equal((JSON.parse(text) as { '//': string })['//'], releaseLogHeader)
  assert.match(currentVersion(JSON.parse(text)) ?? '', /^v \d{4} [A-Z][a-z]{2} [1-9]\d?( \(\d+\))?$/)
  // the writer and its check are a pnpm script of their own
  const scripts = (JSON.parse(await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
  assert.equal(scripts['release:entry'], 'node scripts/release-entry.ts')
})

// an invented Dispatch board: tasks 11 to 19 of the project, open until a test finishes one, and
// down when a test says so. It answers the two reads the writer makes and nothing else
type FakeTask = { id: number, title: string, kind: string, status: string, project: string, completedAt: string | null, events: Record<string, unknown>[] }
const fakeBoard = () => {
  const tasks = new Map<number, FakeTask>()
  for (let id = 11; id <= 19; id++) tasks.set(id, { id, title: `Invented task ${id}`, kind: 'work', status: 'open', project: 'Pit View', completedAt: null, events: [] })
  const state = { down: false, asked: [] as string[], headers: [] as Record<string, string>[] }
  const answer = (status: number, body: unknown) => ({ ok: status === 200, status, json: async () => body })
  const fetch: Fetch = async (url, init) => {
    state.asked.push(url)
    state.headers.push(init.headers)
    if (state.down) throw new Error('connect ECONNREFUSED')
    const { pathname, searchParams } = new URL(url)
    if (pathname === '/api/tasks') return answer(200, [...tasks.values()].filter((task) => task.status === searchParams.get('status') && task.project === searchParams.get('project')))
    const task = tasks.get(Number(/^\/api\/tasks\/(\d+)$/.exec(pathname)?.[1]))
    return task === undefined ? answer(404, { error: 'Not found' }) : answer(200, task)
  }
  // finishes a task at an instant, with notes written before it and Night Crew's report last if asked
  const finish = (id: number, at: string, notes: { actor: string, text: string, at: string }[] = []): void => {
    const task = tasks.get(id)!
    task.status = 'done'
    task.completedAt = at
    task.events = [
      ...notes.map((note) => ({ kind: 'note', createdAt: note.at, detail: { text: note.text, actor: note.actor } })),
      { kind: 'status', createdAt: at, detail: { from: 'open', to: 'done', actor: 'night-crew' } },
    ]
  }
  return { tasks, state, fetch, finish }
}

const boardAddress = 'https://board.example.test'

// a scratch repository with master, its own origin/master ref, the release log's folder, and an
// invented board at DISPATCH_URL; nothing from the real repository or the real board is read
const scratch = async () => {
  const temp = await tempDir()
  const dir = await realpath(temp.dir)
  const env = { HOME: dir, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' }
  await writeFile(join(dir, '.gitconfig'), '[user]\n\tname = Orbit Tester\n\temail = tester@example.invalid\n')
  const repo = join(dir, 'orbit')
  await mkdir(join(repo, 'pit-view'), { recursive: true })
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '--quiet', '--initial-branch=master')
  await writeFile(join(repo, 'pit-view', 'README.md'), 'orbit\n')
  git('add', '.')
  git('commit', '--quiet', '-m', 'start')
  git('update-ref', 'refs/remotes/origin/master', 'master')
  // the writer needs every client value, so the scratch home has an invented client's
  const clientEnv = join(dir, '.config', 'pit-crew', '.env')
  await mkdir(join(dir, '.config', 'pit-crew'), { recursive: true })
  await writeFile(clientEnv, 'CLIENT_NAME=Quill Harbor\nCLIENT_CODE=QH\nCLIENT_COMPANY=QuillHarbor Holdings\nCLIENT_REPO=Quill-Harbor/lantern\nCLIENT_PROJECT=Tidal Planner III\nCLIENT_TICKET_PREFIX=QHX\n')
  const lines: string[] = []
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(`ERR ${line}`) }
  const board = fakeBoard()
  const runEnv: Record<string, string | undefined> = { ...env, DISPATCH_URL: boardAddress }
  // the CLI's own environment strips GIT_ variables, which is why GIT_CONFIG_NOSYSTEM is the only one here
  const run = (argv: string[], nowMs = Date.parse('2026-12-15T15:00:00Z')): Promise<number> => runReleaseEntry(argv, io, { cwd: join(repo, 'pit-view'), nowMs, env: runEnv, home: dir, fetch: board.fetch })
  const logFile = join(repo, 'pit-view', 'release-log.json')
  const read = async (): Promise<ReleaseLog> => parseReleaseLog(JSON.parse(await readFile(logFile, 'utf8')))
  // a branch off master that writes its entry for one task and commits it
  const branchWith = async (branch: string, task: number, from = 'master'): Promise<void> => {
    git('switch', '--quiet', '-c', branch, from)
    assert.equal(await run(['--task', String(task)]), 0, lines.join('\n'))
    git('add', '.')
    git('commit', '--quiet', '-m', `${branch} log`)
  }
  // a squash landing of a branch on master, which then becomes origin/master
  const land = (branch: string): void => {
    git('switch', '--quiet', 'master')
    git('merge', '--quiet', '--squash', branch)
    git('commit', '--quiet', '-m', `land ${branch}`)
    git('update-ref', 'refs/remotes/origin/master', 'master')
  }
  return { dir, clientEnv, repo, git, run, lines, read, logFile, board, runEnv, branchWith, land, cleanup: temp.cleanup }
}

test('pnpm release:entry adds the branch\'s entry for the tasks it lands, keeps it on a re-run, and --check passes only on what it would write', async () => {
  const s = await scratch()
  try {
    s.git('switch', '--quiet', '-c', 'night-crew/a')
    assert.equal(await s.run(['--check']), 1)
    assert.match(s.lines.at(-1)!, /^ERR pit-view\/release-log\.json is missing/)
    assert.equal(await s.run(['--task', '11']), 0)
    assert.deepEqual(s.lines.slice(-2), ['added v 2026 Dec 15 (key 1)', '  #11 2026-12-15 Invented task 11'])
    assert.deepEqual((await s.read()).entries, [{ key: 1, version: 'v 2026 Dec 15', date: '2026-12-15', branch: 'night-crew/a', tasks: [t(11)] }])
    // the next day, a re-run keeps the key but takes the new date; --check keeps the entry's own date
    assert.equal(await s.run(['--check'], Date.parse('2026-12-16T15:00:00Z')), 0)
    assert.equal(s.lines.at(-1), 'pit-view/release-log.json is current: v 2026 Dec 15 (key 1) for night-crew/a')
    // a re-run with no --task keeps the task it listed, and a summary given with --task is kept
    assert.equal(await s.run([]), 0)
    assert.deepEqual(s.lines.slice(-2), ['kept this branch\'s entry v 2026 Dec 15 (key 1)', '  #11 2026-12-15 Invented task 11'])
    assert.equal(await s.run(['--task', '11=Adds the invented thing. Then more words.']), 0)
    assert.deepEqual((await s.read()).entries[0]?.tasks, [t(11, '2026-12-15', 'Adds the invented thing.')])
    assert.equal(await s.run([]), 0)
    assert.deepEqual((await s.read()).entries[0]?.tasks, [t(11, '2026-12-15', 'Adds the invented thing.')])
    // a hand edit fails the check
    const text = await readFile(s.logFile, 'utf8')
    await writeFile(s.logFile, text.replace('"key": 1', '"key": 5'))
    assert.equal(await s.run(['--check']), 1)
    assert.match(s.lines.at(-1)!, /not what the writer would write/)
    await writeFile(s.logFile, text)
    // usage, and an unknown or bad argument
    assert.equal(await s.run(['--help']), 0)
    assert.equal(await s.run(['--bogus']), 2)
    assert.equal(await s.run(['--task', 'x']), 2)
    assert.equal(await s.run(['--task', '0']), 2)
    assert.equal(await s.run(['--check', '--task', '11']), 2)
    assert.equal(await s.run(['--base', 'no-such-ref']), 1)
    assert.match(s.lines.at(-1)!, /no commit named no-such-ref/)
    // only GETs went to the invented board, and no token was sent without one set
    assert.ok(s.board.state.asked.every((url) => url.startsWith(`${boardAddress}/api/tasks`)))
    assert.ok(s.board.state.headers.every((headers) => !('authorization' in headers)))
  } finally {
    await s.cleanup()
  }
})

test('the writer lists every finished task no entry lists, of any kind and from before the log too, with its own day and its closing note\'s first sentence', async () => {
  const s = await scratch()
  try {
    // 12 lands first on master, with the log's first entry, on Dec 15
    await s.branchWith('night-crew/a', 12)
    s.land('night-crew/a')
    s.board.finish(12, '2026-12-15T16:00:00Z')
    // also finished: 13 with a closing note, 14 with Night Crew's report last, 15 a milestone,
    // 16 another project's, 17 long before the log's first day, 18 with a note naming a home path
    s.board.finish(13, '2026-12-16T02:30:00Z', [
      { actor: 'luci', text: 'Filed from a session.', at: '2026-12-10T10:00:00Z' },
      { actor: 'luci', text: '## Done\nThe invented panel now shows its count. It also scrolls.\n\nMore detail.', at: '2026-12-16T02:29:00Z' },
    ])
    s.board.finish(14, '2026-12-16T12:00:00Z', [
      { actor: 'luci', text: 'An early note that is not the closing one.', at: '2026-12-14T10:00:00Z' },
      { actor: 'night-crew', text: '[night-crew nc-14 shipped]\n\nShipped: checked.', at: '2026-12-16T11:59:59Z' },
    ])
    s.board.finish(15, '2026-12-16T12:00:00Z')
    s.board.tasks.get(15)!.kind = 'milestone'
    s.board.finish(16, '2026-12-16T12:00:00Z')
    s.board.tasks.get(16)!.project = 'Elsewhere'
    s.board.finish(17, '2025-03-14T12:00:00Z')
    s.board.finish(18, '2026-12-16T13:00:00Z', [{ actor: 'luci', text: `Moved the file to ${s.dir}/notes/x.md for good.`, at: '2026-12-16T12:59:00Z' }])
    s.git('switch', '--quiet', '-c', 'night-crew/b', 'master')
    assert.equal(await s.run(['--task', '19'], Date.parse('2026-12-16T15:00:00Z')), 0, s.lines.join('\n'))
    const top = (await s.read()).entries[0]!
    assert.deepEqual([top.key, top.version, top.branch], [2, 'v 2026 Dec 16', 'night-crew/b'])
    assert.deepEqual(top.tasks, [
      t(19, '2026-12-16'),
      t(18, '2026-12-16', 'Moved the file to ~/notes/x.md for good.'),
      t(15, '2026-12-16'),
      t(14, '2026-12-16'),
      // finished at 02:30 UTC, which is still Dec 15 in Eastern time
      t(13, '2026-12-15', 'The invented panel now shows its count.'),
      t(17, '2025-03-14'),
    ])
    assert.ok(!(await readFile(s.logFile, 'utf8')).includes(s.dir), 'no home path reaches the log')
    // naming a task already listed lists it once, and says so
    assert.equal(await s.run(['--task', '12'], Date.parse('2026-12-16T15:00:00Z')), 0)
    assert.ok(s.lines.includes('ERR task 12 is already listed in an earlier entry, so it is not listed again'))
    // a named task the board lacks, or of another project, is refused and nothing is written
    const before = await readFile(s.logFile, 'utf8')
    assert.equal(await s.run(['--task', '99']), 1)
    assert.match(s.lines.at(-1)!, /the board has no task 99/)
    assert.equal(await s.run(['--task', '16']), 1)
    assert.match(s.lines.at(-1)!, /task 16 belongs to the project Elsewhere, not Pit View/)
    assert.equal(await readFile(s.logFile, 'utf8'), before)
  } finally {
    await s.cleanup()
  }
})

test('a branch that brings no task writes no entry and passes the check, and one whose tasks master listed meanwhile loses its entry', async () => {
  const s = await scratch()
  try {
    await s.branchWith('night-crew/a', 11)
    s.land('night-crew/a')
    s.board.finish(11, '2026-12-15T16:00:00Z')
    s.git('switch', '--quiet', '-c', 'night-crew/b', 'master')
    assert.equal(await s.run([]), 0)
    assert.equal(s.lines.at(-1), 'no tasks to list, so no entry was added and no version number taken')
    assert.equal(s.git('status', '--porcelain'), '')
    assert.equal(await s.run(['--check']), 0)
    assert.equal(s.lines.at(-1), 'pit-view/release-log.json is current: night-crew/b lists no tasks, so it has no entry')
    // c lists 12 and so does d; d lands first, and c's re-run finds nothing left of its own
    s.board.finish(12, '2026-12-15T17:00:00Z')
    s.git('switch', '--quiet', '-c', 'night-crew/c', 'master')
    assert.equal(await s.run([]), 0)
    assert.deepEqual((await s.read()).entries[0]?.tasks.map((task) => task.id), [12])
    s.git('commit', '--quiet', '-am', 'c log')
    await s.branchWith('night-crew/d', 13, 'master')
    assert.deepEqual((await s.read()).entries[0]?.tasks.map((task) => task.id), [13, 12])
    s.land('night-crew/d')
    s.git('switch', '--quiet', 'night-crew/c')
    assert.equal(await s.run(['--check']), 1)
    assert.throws(() => s.git('merge', '--quiet', 'master'))
    assert.equal(await s.run([]), 0)
    assert.equal(s.lines.at(-1), 'removed this branch\'s entry v 2026 Dec 15 (2) (key 2): it lists no tasks')
    assert.deepEqual((await s.read()).entries.map((e) => e.branch), ['night-crew/d', 'night-crew/a'])
  } finally {
    await s.cleanup()
  }
})

test('with the board down or unset the writer says so, keeps the tasks it already listed, and invents none', async () => {
  const s = await scratch()
  try {
    s.git('switch', '--quiet', '-c', 'night-crew/a')
    assert.equal(await s.run(['--task', '11=Adds the invented thing.']), 0)
    s.board.state.down = true
    assert.equal(await s.run(['--task', '12']), 0)
    assert.ok(s.lines.some((line) => /^ERR could not list the board's finished tasks: .*did not answer: connect ECONNREFUSED/.test(line)), s.lines.join('\n'))
    assert.ok(s.lines.includes('ERR task 12 could not be read, so it is not listed; run the writer again when the board answers'))
    assert.equal(s.lines.at(-1), 'ERR the board was not read in full, so this entry may miss tasks; run pnpm release:entry again when it answers')
    assert.deepEqual((await s.read()).entries[0]?.tasks, [t(11, '2026-12-15', 'Adds the invented thing.')])
    // unset: no --board, no DISPATCH_URL, and no dispatchUrl in the instance's config
    delete s.runEnv.DISPATCH_URL
    assert.equal(await s.run([]), 0)
    assert.ok(s.lines.some((line) => line.startsWith('ERR no board is set: pass --board, set DISPATCH_URL, or set dispatchUrl in ~/.config/pit-view/config.json')), s.lines.join('\n'))
    assert.deepEqual((await s.read()).entries[0]?.tasks, [t(11, '2026-12-15', 'Adds the invented thing.')])
    // the instance's config names it, and a token set in the environment goes in the header
    s.board.state.down = false
    await mkdir(join(s.dir, '.config', 'pit-view'), { recursive: true })
    await writeFile(join(s.dir, '.config', 'pit-view', 'config.json'), JSON.stringify({ dispatchUrl: `${boardAddress}/` }))
    s.runEnv.DISPATCH_TOKEN = 'invented-token'
    assert.equal(await s.run(['--task', '12']), 0)
    assert.deepEqual((await s.read()).entries[0]?.tasks.map((task) => task.id), [12, 11])
    assert.equal(s.board.state.headers.at(-1)?.authorization, 'Bearer invented-token')
    assert.ok(!s.lines.some((line) => line.includes('invented-token')))
    // a board address that is not a plain web address is refused
    assert.equal(await s.run(['--board', 'ftp://board.example.test']), 1)
    assert.match(s.lines.at(-1)!, /must be a plain http or https URL/)
  } finally {
    await s.cleanup()
  }
})

test('two branches written the same day conflict at the top of the log, and a merge of master and a re-run renumbers the second', async () => {
  const s = await scratch()
  try {
    await s.branchWith('night-crew/a', 11)
    s.git('switch', '--quiet', 'master')
    await s.branchWith('night-crew/b', 12)
    assert.equal(s.lines.at(-2), 'added v 2026 Dec 15 (key 1)')
    s.land('night-crew/a')
    // b merges master in and conflicts on the log
    s.git('switch', '--quiet', 'night-crew/b')
    assert.throws(() => s.git('merge', '--quiet', 'master'))
    assert.match(await readFile(s.logFile, 'utf8'), /^<{7} /m)
    assert.equal(await s.run(['--check']), 1)
    assert.match(s.lines.at(-1)!, /is conflicted/)
    assert.equal(await s.run([]), 0)
    assert.deepEqual(s.lines.slice(-3), [
      'pit-view/release-log.json holds merge conflict markers; rebuilding it from origin/master\'s copy with this branch\'s entry from HEAD',
      'renumbered this branch\'s entry from v 2026 Dec 15 (key 1) to v 2026 Dec 15 (2) (key 2)',
      '  #12 2026-12-15 Invented task 12',
    ])
    assert.deepEqual((await s.read()).entries.map((e) => [e.key, e.version, e.branch, e.tasks.map((task) => task.id)]), [[2, 'v 2026 Dec 15 (2)', 'night-crew/b', [12]], [1, 'v 2026 Dec 15', 'night-crew/a', [11]]])
    s.git('add', '.')
    s.git('commit', '--quiet', '--no-edit')
    assert.equal(await s.run(['--check']), 0)
    assert.equal(s.lines.at(-1), 'pit-view/release-log.json is current: v 2026 Dec 15 (2) (key 2) for night-crew/b')
  } finally {
    await s.cleanup()
  }
})

test('a conflicted file reads as either side, in the merge and diff3 styles, and markers git would not write read as neither', () => {
  const merge = 'top\n<<<<<<< HEAD\nmine\n=======\nyours\n>>>>>>> master\nmiddle\n<<<<<<< HEAD\n=======\nadded\n>>>>>>> master\nend\n'
  assert.equal(conflictSide(merge, 'ours'), 'top\nmine\nmiddle\nend\n')
  assert.equal(conflictSide(merge, 'theirs'), 'top\nyours\nmiddle\nadded\nend\n')
  const diff3 = 'top\n<<<<<<< HEAD\nmine\n||||||| base\nold\n=======\nyours\n>>>>>>> master\nend\n'
  assert.equal(conflictSide(diff3, 'ours'), 'top\nmine\nend\n')
  assert.equal(conflictSide(diff3, 'theirs'), 'top\nyours\nend\n')
  for (const bad of ['a\n<<<<<<< HEAD\nmine\n', 'a\n=======\nb\n', 'a\n>>>>>>> master\n', '<<<<<<< HEAD\n<<<<<<< HEAD\n=======\n>>>>>>> m\n', '<<<<<<< HEAD\n=======\n||||||| base\n>>>>>>> m\n']) {
    assert.equal(conflictSide(bad, 'ours'), null, bad)
    assert.equal(conflictSide(bad, 'theirs'), null, bad)
  }
})

// a and b each write their entry from a master with no log, a lands, and b merges master in and conflicts
const conflicted = async (s: Awaited<ReturnType<typeof scratch>>): Promise<void> => {
  await s.branchWith('night-crew/a', 11)
  s.git('switch', '--quiet', 'master')
  await s.branchWith('night-crew/b', 12)
  s.land('night-crew/a')
  s.git('switch', '--quiet', 'night-crew/b')
  assert.throws(() => s.git('merge', '--quiet', 'master'))
}

test('a conflicted log holding an edit or a resolution in part is refused and left as it is, and the conflict git wrote is rebuilt', async () => {
  const s = await scratch()
  try {
    await conflicted(s)
    const pristine = await readFile(s.logFile, 'utf8')
    // add/add: git merged every line the two entries share, so the conflict holds only where they differ
    assert.match(conflictSide(pristine, 'ours') ?? '', /"branch": "night-crew\/b",/)
    assert.match(conflictSide(pristine, 'theirs') ?? '', /"branch": "night-crew\/a",/)
    assert.match(pristine, /<{7} HEAD\n\s*"branch": "night-crew\/b",\n/)
    const edits = [
      // the header changed, outside the conflict
      pristine.replace('Do not edit it by hand', 'Edit it by hand'),
      // an edit on this branch's side of the conflict, and on master's
      pristine.replace('"branch": "night-crew/b"', '"branch": "night-crew/b2"'),
      pristine.replace('"branch": "night-crew/a"', '"branch": "night-crew/a2"'),
      // a resolution under way: master's side already rewritten to this branch's, the markers still in
      pristine.replace(/(={7}\n\s*)"branch": "night-crew\/a",/, '$1"branch": "night-crew/b",'),
    ]
    for (const edited of edits) {
      assert.notEqual(edited, pristine)
      await writeFile(s.logFile, edited)
      assert.equal(await s.run([]), 1, edited)
      assert.match(s.lines.at(-1)!, /^ERR pit-view\/release-log\.json is conflicted and also holds edits beyond the conflict git wrote/)
      assert.equal(await readFile(s.logFile, 'utf8'), edited, 'nothing was written')
    }
    // staged with its markers, the index no longer holds the conflict, so the file is not rebuilt either
    await writeFile(s.logFile, pristine)
    s.git('add', 'pit-view/release-log.json')
    assert.equal(await s.run([]), 1)
    assert.equal(await readFile(s.logFile, 'utf8'), pristine)
    // the conflict as git wrote it, back in the index, is rebuilt
    s.git('checkout', '--merge', '--', 'pit-view/release-log.json')
    // with its own marker labels, which the comparison of each side ignores
    assert.match(await readFile(s.logFile, 'utf8'), /^<{7} ours$/m)
    assert.equal(await s.run([]), 0)
    assert.equal(s.lines.at(-2), 'renumbered this branch\'s entry from v 2026 Dec 15 (key 1) to v 2026 Dec 15 (2) (key 2)')
  } finally {
    await s.cleanup()
  }
})

test('a conflict whose other lines git merged on its own is still rebuilt, in the diff3 style too, and master\'s change to a released entry is kept', async () => {
  const s = await scratch()
  try {
    s.git('config', 'merge.conflictStyle', 'diff3')
    // x's entry is released first, so the log is on master before a and b leave it
    await s.branchWith('night-crew/x', 13)
    s.land('night-crew/x')
    await s.branchWith('night-crew/a', 11)
    await s.branchWith('night-crew/b', 12, 'master')
    // a lands, and master then corrects x's task title, far from the top
    s.land('night-crew/a')
    const landed = await readFile(s.logFile, 'utf8')
    await writeFile(s.logFile, landed.replace('"title": "Invented task 13"', '"title": "Invented task 13, renamed"'))
    s.git('commit', '--quiet', '-am', 'x title')
    s.git('update-ref', 'refs/remotes/origin/master', 'master')
    s.git('switch', '--quiet', 'night-crew/b')
    assert.throws(() => s.git('merge', '--quiet', 'master'))
    const text = await readFile(s.logFile, 'utf8')
    assert.match(text, /^\|{7} /m)
    // master's title was merged outside the conflict, so this branch's side is not HEAD's copy
    assert.notEqual(conflictSide(text, 'ours'), s.git('show', 'HEAD:pit-view/release-log.json') + '\n')
    assert.equal(await s.run([]), 0)
    assert.equal(s.lines.at(-2), 'renumbered this branch\'s entry from v 2026 Dec 15 (2) (key 2) to v 2026 Dec 15 (3) (key 3)')
    assert.deepEqual((await s.read()).entries.map((e) => [e.key, e.branch, e.tasks.map((task) => task.title)]), [[3, 'night-crew/b', ['Invented task 12']], [2, 'night-crew/a', ['Invented task 11']], [1, 'night-crew/x', ['Invented task 13, renamed']]])
  } finally {
    await s.cleanup()
  }
})

test('a client name in a task\'s title or summary never reaches the log, one master already holds is replaced too, and one in the branch\'s name is refused', async () => {
  const s = await scratch()
  try {
    // master's log got a name in before the writer looked for them
    const old = { ...entry(1, '2026-12-15', 1, 'night-crew/a'), tasks: [{ ...t(11), title: 'Fix the invented lamp (Quill-Harbor/lantern#1296)' }] }
    await writeFile(s.logFile, serializeReleaseLog({ entries: [old] }))
    s.git('add', '.')
    s.git('commit', '--quiet', '-m', 'old log')
    s.git('update-ref', 'refs/remotes/origin/master', 'master')
    // the next branch's entry has stand-ins, and so has the released one, which is not refused as a rewrite
    s.board.tasks.get(12)!.title = 'Show QHX-12 for quillharbor, qh code'
    s.git('switch', '--quiet', '-c', 'night-crew/b', 'master')
    assert.equal(await s.run(['--check']), 1)
    assert.equal(await s.run(['--task', '12=Reads the Lantern page.']), 0, s.lines.join('\n'))
    assert.deepEqual((await s.read()).entries.map((e) => e.tasks), [
      [{ id: 12, title: 'Show EXF-12 for Example Freight, EF code', date: '2026-12-15', summary: 'Reads the example-app page.' }],
      [{ id: 11, title: 'Fix the invented lamp (Example-Freight/example-app#1296)', date: '2026-12-15' }],
    ])
    assert.equal(await s.run(['--check']), 0, s.lines.join('\n'))
    assert.equal(await s.run([]), 0)
    s.git('add', '.')
    s.git('commit', '--quiet', '-m', 'b log')
    // a branch named after the client is refused without printing the name, and nothing is written
    s.git('switch', '--quiet', '-c', 'fix/quill-harbor', 'master')
    const before = await readFile(s.logFile, 'utf8')
    assert.equal(await s.run(['--task', '13']), 1)
    assert.match(s.lines.at(-1)!, /^ERR release log not written: the entry with key 2 would hold one of the client's names \(CLIENT_NAME, CLIENT_REPO in ~\/\.config\/pit-crew\/\.env\)/)
    assert.ok(!/quill/i.test(s.lines.at(-1)!))
    assert.equal(await readFile(s.logFile, 'utf8'), before)
  } finally {
    await s.cleanup()
  }
})

test('with a client value missing the writer reads no board and writes nothing, while --check goes on and says so', async () => {
  const s = await scratch()
  try {
    await s.branchWith('night-crew/a', 11)
    const before = await readFile(s.logFile, 'utf8')
    const asked = s.board.state.asked.length
    const example = await readFile(join(import.meta.dirname, '..', '..', '.env.example'), 'utf8')
    const cases: [string | null, RegExp][] = [
      [null, /~\/\.config\/pit-crew\/\.env: the file is not there/],
      ['', /it holds no real value/],
      [example, /it holds no real value/],
      ['CLIENT_NAME=Quill Harbor\nCLIENT_CODE=EF\n', /not set: CLIENT_CODE, CLIENT_COMPANY, CLIENT_REPO, CLIENT_PROJECT, CLIENT_TICKET_PREFIX/],
    ]
    for (const [text, reason] of cases) {
      if (text === null) await rm(s.clientEnv)
      else await writeFile(s.clientEnv, text)
      assert.equal(await s.run(['--task', '12']), 1)
      assert.match(s.lines.at(-1)!, /^ERR release log not written: the client's names cannot all be kept out of it: /)
      assert.match(s.lines.at(-1)!, reason)
      assert.equal(await readFile(s.logFile, 'utf8'), before)
      assert.equal(await s.run(['--check']), 0)
      assert.match(s.lines.at(-2)!, /^ERR the client's names were NOT all looked for in the release log: /)
    }
    assert.equal(s.board.state.asked.length, asked)
  } finally {
    await s.cleanup()
  }
})
