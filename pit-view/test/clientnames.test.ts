// test/clientnames.test.ts
// the client's names (src/clientnames.ts): the .env's shape, what counts as a value, every spelling a name is found in, and its stand-ins; the copies kept in step (.env.example, the root scripts, the default repo); and the check itself (scripts/client-names.ts) against real git in a scratch repository. Every name here is invented, and the real .env is never read
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readFile, realpath, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { clientEnvFile, clientKeys, clientNames, exampleValues, keysIn, parseEnv, readClientNames, withoutNames } from '../src/clientnames.ts'
import { defaultConfig } from '../src/config.ts'
import { runClientNames } from '../scripts/client-names.ts'
import { tempDir } from './helpers.ts'

const root = join(import.meta.dirname, '..', '..')

// an invented client, unlike the example's
const filled = `# invented
CLIENT_NAME=Quill Harbor
CLIENT_CODE=QH
CLIENT_COMPANY="QuillHarbor & Sons"
CLIENT_REPO=Quill-Harbor/lantern
CLIENT_PROJECT='Tidal Planner III'
export CLIENT_TICKET_PREFIX = QHX
CLIENT_OTHER_NAMES=Brasswick, Example Contracting , Ferrow Group
`
const { names } = clientNames(parseEnv(filled))

test('the .env is read as NAME=value lines: comments, quotes, spaces, export, and the last value', () => {
  assert.deepEqual([...parseEnv(`${filled}CLIENT_CODE=QH2\r\nnot a line\n`)], [
    ['CLIENT_NAME', 'Quill Harbor'],
    ['CLIENT_CODE', 'QH2'],
    ['CLIENT_COMPANY', 'QuillHarbor & Sons'],
    ['CLIENT_REPO', 'Quill-Harbor/lantern'],
    ['CLIENT_PROJECT', 'Tidal Planner III'],
    ['CLIENT_TICKET_PREFIX', 'QHX'],
    ['CLIENT_OTHER_NAMES', 'Brasswick, Example Contracting , Ferrow Group'],
  ])
})

test('the file is one place under home, or the one PIT_CREW_ENV names', () => {
  assert.equal(clientEnvFile('/h', {}), '/h/.config/pit-crew/.env')
  assert.equal(clientEnvFile('/h', { PIT_CREW_ENV: '' }), '/h/.config/pit-crew/.env')
  assert.equal(clientEnvFile('/h', { PIT_CREW_ENV: '/x/.env' }), '/x/.env')
})

test('a missing, empty, or example value gives no name to look for', () => {
  assert.deepEqual(clientNames(new Map(Object.entries(exampleValues))), { names: [], unset: [...clientKeys] })
  const partly = clientNames(new Map([['CLIENT_NAME', 'Quill Harbor'], ['CLIENT_CODE', '']]))
  assert.deepEqual(partly.names.map(({ key }) => key), ['CLIENT_NAME'])
  assert.deepEqual(partly.unset, clientKeys.filter((key) => key !== 'CLIENT_NAME'))
})

test('a name is found joined, spaced, hyphenated, in any case, and inside a longer word', () => {
  for (const text of ['Quill Harbor', 'quill-harbor', 'QUILLHARBOR', 'quill_harbor', 'QuillHarborFleet', 'Quill\nHarbor']) assert.ok(keysIn(`x ${text} y`, names).includes('CLIENT_NAME'), text)
  assert.deepEqual(keysIn('see lantern#12', names), ['CLIENT_REPO'])
  assert.deepEqual(keysIn('the tidal planner iii sheet', names), ['CLIENT_PROJECT'])
  assert.deepEqual(keysIn('Brasswick and ferrow-group', names), ['CLIENT_OTHER_NAMES'])
  assert.deepEqual(keysIn('a quill, a harbor, and an Example Contracting invoice', names), [])
})

test('a code of two or three letters is found in any case but only on its own, and a ticket prefix in any case before a number and otherwise as written', () => {
  for (const text of ['client `QH`', 'for qh', 'Qh-2', 'the_qh_sheet']) assert.deepEqual(keysIn(text, names), ['CLIENT_CODE'], text)
  assert.equal(withoutNames('Fix qh and Qh rows', names), 'Fix EF and EF rows')
  assert.deepEqual(keysIn('AQH, qh2, qhs', names), [])
  for (const text of ['QHX', 'QHX-101', 'fix/qhx-101-lamp', '\\bqhx-\\d+', "'\\\\bqhx-\\\\d+'"]) assert.deepEqual(keysIn(text, names), ['CLIENT_TICKET_PREFIX'], text)
  assert.deepEqual(keysIn('aqhx-1 qhxray const qhx = 1', names), [])
})

test('every name is replaced by its made-up stand-in, the longest first', () => {
  assert.equal(withoutNames('(Quill-Harbor/lantern#1296) lantern, quillharbor & sons, QH, QHX-7, Brasswick', names),
    '(Example-Freight/example-app#1296) example-app, ExampleFreight Holdings, EF, EXF-7, Example Contracting')
  assert.deepEqual(keysIn(withoutNames(filled, names), names), [])
})

test('the copies agree: .env.example, the root scripts\' key list, the default repo, and no .env in git', async () => {
  assert.deepEqual(Object.fromEntries(parseEnv(await readFile(join(root, '.env.example'), 'utf8'))), exampleValues)
  const lib = await readFile(join(root, 'scripts', 'client-env.sh'), 'utf8')
  assert.deepEqual(/^client_keys="(.+)"$/m.exec(lib)?.[1]?.split(' '), clientKeys)
  assert.equal(defaultConfig().repo, exampleValues.CLIENT_REPO)
  const ignored = (await readFile(join(root, '.gitignore'), 'utf8')).split('\n')
  assert.ok(ignored.includes('.env') && ignored.includes('!.env.example'))
  const { scripts } = JSON.parse(await readFile(join(root, 'pit-view', 'package.json'), 'utf8')) as { scripts: Record<string, string> }
  assert.equal(scripts.check, 'tsc --noEmit && node scripts/client-names.ts')
})

// a scratch repository with one clean file, and a home of its own
const scratch = async () => {
  const temp = await tempDir()
  const dir = await realpath(temp.dir)
  const repo = join(dir, 'repo')
  const envFile = join(dir, '.config', 'pit-crew', '.env')
  await mkdir(join(repo, 'pit-view'), { recursive: true })
  await mkdir(join(dir, '.config', 'pit-crew'), { recursive: true })
  const env = { HOME: dir, PATH: process.env.PATH ?? '/usr/bin:/bin' }
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, env: { ...env, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' })
  git('init', '--quiet')
  await writeFile(join(repo, 'clean.md'), 'Example Freight\n')
  git('add', '.')
  const lines: string[] = []
  const run = (cwd = join(repo, 'pit-view')): number => {
    lines.length = 0
    return runClientNames({ out: (line) => lines.push(line), err: (line) => lines.push(`ERR ${line}`) }, { cwd, env, home: dir })
  }
  return { dir, repo, envFile, git, lines, run, cleanup: temp.cleanup }
}

test('the check passes over a skipped .env and says so plainly', async () => {
  const s = await scratch()
  try {
    assert.equal(s.run(), 0)
    assert.match(s.lines.join('\n'), /^ERR client names check SKIPPED: ~\/\.config\/pit-crew\/\.env: the file is not there\. No tracked file was checked/)
    await writeFile(s.envFile, await readFile(join(root, '.env.example'), 'utf8'))
    assert.equal(s.run(), 0)
    assert.match(s.lines.join('\n'), /SKIPPED: .*it holds no real value/)
    if (process.getuid?.() !== 0) {
      await chmod(s.envFile, 0)
      assert.equal(s.run(), 0)
      assert.match(s.lines.join('\n'), /SKIPPED: .*could not be read \(EACCES\)/)
    }
  } finally {
    await s.cleanup()
  }
})

test('the check fails on a tracked file anywhere in the repository, naming the file and the key and never the value', async () => {
  const s = await scratch()
  try {
    await writeFile(s.envFile, filled)
    assert.equal(s.run(), 0)
    assert.deepEqual(s.lines, ['client names check passed: 1 tracked files hold none of the values set in ~/.config/pit-crew/.env'])
    // an untracked file is not git's yet
    await writeFile(join(s.repo, 'notes.md'), 'for quill-harbor\n')
    assert.equal(s.run(), 0)
    // a path, a link's target, and a file deleted but still tracked; a binary file is not read
    await writeFile(join(s.repo, 'lantern.txt'), 'x\n')
    await symlink('../Brasswick/x', join(s.repo, 'link'))
    await writeFile(join(s.repo, 'gone.md'), 'QH\n')
    await writeFile(join(s.repo, 'art.bin'), 'QH\0')
    s.git('add', '.')
    await unlink(join(s.repo, 'gone.md'))
    assert.equal(s.run(), 1)
    assert.deepEqual(s.lines, [
      'ERR client names check failed: 3 tracked files hold a value set in ~/.config/pit-crew/.env:',
      'ERR   example-app.txt (CLIENT_REPO)',
      'ERR   link (CLIENT_OTHER_NAMES)',
      'ERR   notes.md (CLIENT_NAME, CLIENT_REPO)',
      'ERR use a {{CLIENT_...}} placeholder in a prompt, and an invented name anywhere else',
    ])
    assert.deepEqual(keysIn(s.lines.join('\n'), names), [])
  } finally {
    await s.cleanup()
  }
})

test('a partly filled .env checks what is set and names what is not, and a folder outside git fails', async () => {
  const s = await scratch()
  try {
    await writeFile(s.envFile, 'CLIENT_NAME=Quill Harbor\nCLIENT_CODE=EF\n')
    assert.equal(s.run(), 0)
    assert.equal(s.lines[1], 'ERR client names check: not set there, so NOT checked: CLIENT_CODE, CLIENT_COMPANY, CLIENT_REPO, CLIENT_PROJECT, CLIENT_TICKET_PREFIX')
    assert.equal(s.run(s.dir), 1)
    assert.match(s.lines.join('\n'), /git could not list the tracked files/)
    assert.equal(readClientNames(s.envFile).problem, null)
  } finally {
    await s.cleanup()
  }
})
