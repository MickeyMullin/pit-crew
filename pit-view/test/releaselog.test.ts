// test/releaselog.test.ts
// the release log (src/releaselog.ts): the version's words, the Eastern day, the file's checks, the
// label's reader, the writer's keys and day numbers, the committed file itself, and pnpm
// release:entry against real git in a scratch repository with invented branches
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { currentVersion, easternDate, formatVersion, parseReleaseLog, readReleaseVersion, releaseLogHeader, ReleaseLogError, serializeReleaseLog, writeBranchEntry } from '../src/releaselog.ts'
import type { ReleaseEntry, ReleaseLog } from '../src/releaselog.ts'
import { conflictSide, runReleaseEntry } from '../scripts/release-entry.ts'
import { tempDir } from './helpers.ts'

const entry = (key: number, date: string, number: number, branch: string, tasks: Record<string, unknown>[] = []): ReleaseEntry =>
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
    [{ entries: [{ ...entry(1, '2026-12-15', 1, 'b'), tasks: [1] }] }, /no task list/],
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
  const first = writeBranchEntry({ base: empty, current: null, date: '2026-12-15', branch: 'night-crew/a' })
  assert.deepEqual(first.entry, { key: 1, version: 'v 2026 Dec 15', date: '2026-12-15', branch: 'night-crew/a', tasks: [] })
  assert.equal(first.replaced, null)
  // a second the same day is (2); the next day starts over
  const second = writeBranchEntry({ base: first.log, current: first.log, date: '2026-12-15', branch: 'night-crew/b' })
  assert.deepEqual(second.log.entries.map((e) => [e.key, e.version]), [[2, 'v 2026 Dec 15 (2)'], [1, 'v 2026 Dec 15']])
  const third = writeBranchEntry({ base: second.log, current: second.log, date: '2026-12-16', branch: 'night-crew/c' })
  assert.deepEqual(third.entry, { key: 3, version: 'v 2026 Dec 16', date: '2026-12-16', branch: 'night-crew/c', tasks: [] })
  // a re-run against the same master keeps the entry's key and carries its task list
  const withTasks: ReleaseLog = { entries: [{ ...second.entry, tasks: [{ id: 7 }] }, ...first.log.entries] }
  const again = writeBranchEntry({ base: first.log, current: withTasks, date: '2026-12-15', branch: 'night-crew/b' })
  assert.deepEqual(again.entry, { ...second.entry, tasks: [{ id: 7 }] })
  assert.deepEqual(again.replaced, withTasks.entries[0])
  // c left master at a's entry and wrote key 2 too; once b landed, c's entry is renumbered above b's, with its tasks
  const cOwn: ReleaseLog = { entries: [{ ...entry(2, '2026-12-15', 2, 'night-crew/c'), tasks: [{ id: 9 }] }, ...first.log.entries] }
  const moved = writeBranchEntry({ base: second.log, current: cOwn, ancestor: first.log, date: '2026-12-15', branch: 'night-crew/c' })
  assert.deepEqual(moved.log.entries.map((e) => [e.key, e.version, e.branch]), [[3, 'v 2026 Dec 15 (3)', 'night-crew/c'], [2, 'v 2026 Dec 15 (2)', 'night-crew/b'], [1, 'v 2026 Dec 15', 'night-crew/a']])
  assert.deepEqual(moved.entry.tasks, [{ id: 9 }])
  assert.equal(moved.replaced?.key, 2)
})

test('the writer refuses to rewrite a released entry, a second unlanded entry, or another branch\'s', () => {
  const master: ReleaseLog = { entries: [entry(2, '2026-12-15', 2, 'night-crew/b'), entry(1, '2026-12-15', 1, 'night-crew/a')] }
  const edited: ReleaseLog = { entries: [{ ...master.entries[0]!, tasks: [{ id: 1 }] }, master.entries[1]!] }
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

// a scratch repository with master, its own origin/master ref, and the release log's folder; nothing from the real repository is read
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
  const lines: string[] = []
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(`ERR ${line}`) }
  // the CLI's own environment strips GIT_ variables, which is why GIT_CONFIG_NOSYSTEM is the only one here
  const run = (argv: string[], nowMs = Date.parse('2026-12-15T15:00:00Z')): number => runReleaseEntry(argv, io, { cwd: join(repo, 'pit-view'), nowMs, env })
  const logFile = join(repo, 'pit-view', 'release-log.json')
  const read = async (): Promise<ReleaseLog> => parseReleaseLog(JSON.parse(await readFile(logFile, 'utf8')))
  return { repo, git, run, lines, read, logFile, cleanup: temp.cleanup }
}

test('pnpm release:entry adds the branch\'s entry, keeps it on a re-run, and --check passes only on what it would write', async () => {
  const s = await scratch()
  try {
    s.git('switch', '--quiet', '-c', 'night-crew/a')
    assert.equal(s.run(['--check']), 1)
    assert.match(s.lines.at(-1)!, /^ERR pit-view\/release-log\.json is missing/)
    assert.equal(s.run([]), 0)
    assert.equal(s.lines.at(-1), 'added v 2026 Dec 15 (key 1)')
    assert.deepEqual((await s.read()).entries, [{ key: 1, version: 'v 2026 Dec 15', date: '2026-12-15', branch: 'night-crew/a', tasks: [] }])
    // the next day, a re-run keeps the key but takes the new date; --check keeps the entry's own date
    assert.equal(s.run(['--check'], Date.parse('2026-12-16T15:00:00Z')), 0)
    assert.equal(s.run([]), 0)
    assert.equal(s.lines.at(-1), 'kept this branch\'s entry v 2026 Dec 15 (key 1)')
    // a hand edit fails the check
    const text = await readFile(s.logFile, 'utf8')
    await writeFile(s.logFile, text.replace('"key": 1', '"key": 5'))
    assert.equal(s.run(['--check']), 1)
    assert.match(s.lines.at(-1)!, /not what the writer would write/)
    await writeFile(s.logFile, text)
    // usage, and an unknown argument
    assert.equal(s.run(['--help']), 0)
    assert.equal(s.run(['--bogus']), 2)
    assert.equal(s.run(['--base', 'no-such-ref']), 1)
    assert.match(s.lines.at(-1)!, /no commit named no-such-ref/)
  } finally {
    await s.cleanup()
  }
})

test('two branches written the same day conflict at the top of the log, and a merge of master and a re-run renumbers the second', async () => {
  const s = await scratch()
  try {
    s.git('switch', '--quiet', '-c', 'night-crew/a')
    assert.equal(s.run([]), 0)
    s.git('add', '.')
    s.git('commit', '--quiet', '-m', 'a log')
    s.git('switch', '--quiet', 'master')
    s.git('switch', '--quiet', '-c', 'night-crew/b')
    assert.equal(s.run([]), 0)
    assert.equal(s.lines.at(-1), 'added v 2026 Dec 15 (key 1)')
    s.git('add', '.')
    s.git('commit', '--quiet', '-m', 'b log')
    // a lands as a squash
    s.git('switch', '--quiet', 'master')
    s.git('merge', '--quiet', '--squash', 'night-crew/a')
    s.git('commit', '--quiet', '-m', 'land a')
    s.git('update-ref', 'refs/remotes/origin/master', 'master')
    // b merges master in and conflicts on the log
    s.git('switch', '--quiet', 'night-crew/b')
    assert.throws(() => s.git('merge', '--quiet', 'master'))
    assert.match(await readFile(s.logFile, 'utf8'), /^<{7} /m)
    assert.equal(s.run(['--check']), 1)
    assert.match(s.lines.at(-1)!, /is conflicted/)
    assert.equal(s.run([]), 0)
    assert.deepEqual(s.lines.slice(-2), [
      'pit-view/release-log.json holds merge conflict markers; rebuilding it from origin/master\'s copy with this branch\'s entry from HEAD',
      'renumbered this branch\'s entry from v 2026 Dec 15 (key 1) to v 2026 Dec 15 (2) (key 2)',
    ])
    assert.deepEqual((await s.read()).entries.map((e) => [e.key, e.version, e.branch]), [[2, 'v 2026 Dec 15 (2)', 'night-crew/b'], [1, 'v 2026 Dec 15', 'night-crew/a']])
    s.git('add', '.')
    s.git('commit', '--quiet', '--no-edit')
    assert.equal(s.run(['--check']), 0)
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
  s.git('switch', '--quiet', '-c', 'night-crew/a')
  assert.equal(s.run([]), 0)
  s.git('add', '.')
  s.git('commit', '--quiet', '-m', 'a log')
  s.git('switch', '--quiet', 'master')
  s.git('switch', '--quiet', '-c', 'night-crew/b')
  assert.equal(s.run([]), 0)
  s.git('add', '.')
  s.git('commit', '--quiet', '-m', 'b log')
  s.git('switch', '--quiet', 'master')
  s.git('merge', '--quiet', '--squash', 'night-crew/a')
  s.git('commit', '--quiet', '-m', 'land a')
  s.git('update-ref', 'refs/remotes/origin/master', 'master')
  s.git('switch', '--quiet', 'night-crew/b')
  assert.throws(() => s.git('merge', '--quiet', 'master'))
}

test('a conflicted log holding an edit or a resolution in part is refused and left as it is, and the conflict git wrote is rebuilt', async () => {
  const s = await scratch()
  try {
    await conflicted(s)
    const pristine = await readFile(s.logFile, 'utf8')
    // add/add: git merged every line but the branch's, so the conflict holds only that line
    assert.match(pristine, /<{7} HEAD\n\s*"branch": "night-crew\/b",\n={7}\n\s*"branch": "night-crew\/a",\n>{7} master\n/)
    const edits = [
      // a task list filled in, outside the conflict
      pristine.replace('"tasks": []', '"tasks": [{ "id": 7 }]'),
      // an edit on this branch's side of the conflict, and on master's
      pristine.replace('"branch": "night-crew/b"', '"branch": "night-crew/b2"'),
      pristine.replace('"branch": "night-crew/a"', '"branch": "night-crew/a2"'),
      // a resolution under way: master's side already rewritten to this branch's, the markers still in
      pristine.replace(/(={7}\n\s*)"branch": "night-crew\/a",/, '$1"branch": "night-crew/b",'),
    ]
    for (const edited of edits) {
      await writeFile(s.logFile, edited)
      assert.equal(s.run([]), 1, edited)
      assert.match(s.lines.at(-1)!, /^ERR pit-view\/release-log\.json is conflicted and also holds edits beyond the conflict git wrote/)
      assert.equal(await readFile(s.logFile, 'utf8'), edited, 'nothing was written')
    }
    // staged with its markers, the index no longer holds the conflict, so the file is not rebuilt either
    await writeFile(s.logFile, pristine)
    s.git('add', 'pit-view/release-log.json')
    assert.equal(s.run([]), 1)
    assert.equal(await readFile(s.logFile, 'utf8'), pristine)
    // the conflict as git wrote it, back in the index, is rebuilt
    s.git('checkout', '--merge', '--', 'pit-view/release-log.json')
    // with its own marker labels, which the comparison of each side ignores
    assert.match(await readFile(s.logFile, 'utf8'), /^<{7} ours$/m)
    assert.equal(s.run([]), 0)
    assert.equal(s.lines.at(-1), 'renumbered this branch\'s entry from v 2026 Dec 15 (key 1) to v 2026 Dec 15 (2) (key 2)')
  } finally {
    await s.cleanup()
  }
})

test('a conflict whose other lines git merged on its own is still rebuilt, in the diff3 style too, and master\'s change to a released entry is kept', async () => {
  const s = await scratch()
  try {
    s.git('config', 'merge.conflictStyle', 'diff3')
    // x's entry is released first, so the log is on master before a and b leave it
    s.git('switch', '--quiet', '-c', 'night-crew/x')
    assert.equal(s.run([]), 0)
    s.git('add', '.')
    s.git('commit', '--quiet', '-m', 'x log')
    s.git('switch', '--quiet', 'master')
    s.git('merge', '--quiet', '--squash', 'night-crew/x')
    s.git('commit', '--quiet', '-m', 'land x')
    s.git('update-ref', 'refs/remotes/origin/master', 'master')
    for (const branch of ['night-crew/a', 'night-crew/b']) {
      s.git('switch', '--quiet', '-c', branch, 'master')
      assert.equal(s.run([]), 0)
      s.git('add', '.')
      s.git('commit', '--quiet', '-m', `${branch} log`)
    }
    // a lands, and master then fills in x's task list, far from the top
    s.git('switch', '--quiet', 'master')
    s.git('merge', '--quiet', '--squash', 'night-crew/a')
    s.git('commit', '--quiet', '-m', 'land a')
    const landed = await readFile(s.logFile, 'utf8')
    const at = landed.lastIndexOf('"tasks": []')
    await writeFile(s.logFile, `${landed.slice(0, at)}"tasks": [\n        {\n          "id": 3\n        }\n      ]${landed.slice(at + '"tasks": []'.length)}`)
    s.git('commit', '--quiet', '-am', 'x tasks')
    s.git('update-ref', 'refs/remotes/origin/master', 'master')
    s.git('switch', '--quiet', 'night-crew/b')
    assert.throws(() => s.git('merge', '--quiet', 'master'))
    const text = await readFile(s.logFile, 'utf8')
    assert.match(text, /^\|{7} /m)
    // master's task list was merged outside the conflict, so this branch's side is not HEAD's copy
    assert.notEqual(conflictSide(text, 'ours'), s.git('show', 'HEAD:pit-view/release-log.json') + '\n')
    assert.equal(s.run([]), 0)
    assert.equal(s.lines.at(-1), 'renumbered this branch\'s entry from v 2026 Dec 15 (2) (key 2) to v 2026 Dec 15 (3) (key 3)')
    assert.deepEqual((await s.read()).entries.map((e) => [e.key, e.branch, e.tasks]), [[3, 'night-crew/b', []], [2, 'night-crew/a', []], [1, 'night-crew/x', [{ id: 3 }]]])
  } finally {
    await s.cleanup()
  }
})
