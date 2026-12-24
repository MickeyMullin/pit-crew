// test/keyfiles.test.ts
// taking the OpenRouter keys out of what a build's Hermes session left (section 13 of DESIGN.md, Builds, OpenRouter's key): which keys are looked for, which files are cleared, and what happens to a file that cannot be read safely or written. Every key here is invented
import assert from 'node:assert/strict'
import { link, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBuildKeys } from '../src/keyfiles.ts'
import type { BuildKeysDeps } from '../src/keyfiles.ts'
import type { HeldKeys, KeyHolder } from '../src/keyholder.ts'
import { systemFs } from '../src/launcher.ts'
import { systemTimers } from '../src/poller.ts'
import { tempDir } from './helpers.ts'

const [fileKey, profileKey, laterKey] = ['sk-or-v1-PLANTEDfilefilefilefile0a1b', 'sk-or-v1-PLANTEDprofileprofile2c3d', 'sk-or-v1-PLANTEDlaterlaterlater4e5f']

type World = { deps: BuildKeysDeps, dir: string, home: string, logs: string[], profile: (key: string) => Promise<void>, read: (name: string) => Promise<string> }
const withKeys = async (run: (world: World) => Promise<void>, over: Partial<BuildKeysDeps> = {}): Promise<void> => {
  const { dir: home, cleanup } = await tempDir()
  try {
    const [dir, keyFile, profileDir] = [join(home, 'builds', '7'), join(home, 'openrouter.json'), join(home, '.hermes', 'profiles', 'pitview')]
    await mkdir(dir, { recursive: true })
    await mkdir(profileDir, { recursive: true })
    await writeFile(keyFile, JSON.stringify({ apiKey: fileKey }), { mode: 0o600 })
    const profile = (key: string): Promise<void> => writeFile(join(profileDir, '.env'), `OPENROUTER_API_KEY=${key}\n`, { mode: 0o600 })
    await profile(profileKey)
    const logs: string[] = []
    await run({ home, dir, logs, profile, read: (name) => readFile(join(dir, name), 'utf8'), deps: { fs: systemFs, log: (line) => logs.push(line), home, keyFile, profile: () => undefined, timers: systemTimers, closed: () => false, ...over } })
  } finally {
    await cleanup()
  }
}

test('every file a session writes loses the keys it was started with and those the files hold now; a stream cut inside a key loses the piece, and a whole file keeps its end', () => withKeys(async ({ deps, dir, profile, read }) => {
  const keys = createBuildKeys(deps)
  await keys.read(7)
  await profile(laterKey)
  const text = `${fileKey} ${profileKey} ${laterKey}`
  for (const name of ['stream.jsonl', 'stderr.log']) await writeFile(join(dir, name), `${text} end ${profileKey.slice(0, 15)}`)
  for (const name of ['result.json', 'result.json.tmp', 'HANDOFF.md']) await writeFile(join(dir, name), `${text} ends`)
  assert.deepEqual([...(await keys.clear(7, dir))!].sort(), [fileKey, laterKey, profileKey].sort())
  for (const name of ['stream.jsonl', 'stderr.log']) assert.equal(await read(name), '[key] [key] [key] end ')
  for (const name of ['result.json', 'result.json.tmp', 'HANDOFF.md']) assert.equal(await read(name), '[key] [key] [key] ends')
  assert.deepEqual([await keys.holds(7, `x${profileKey}`), await keys.holds(7, 'x')], [true, false])
  assert.equal(await keys.tail(7, `${'a'.repeat(50)}${profileKey}bc`, 7), '[key]bc')
}))

test('a file that is a link or has another link is replaced without the other being touched, and one that cannot be rewritten is replaced by a notice', () => withKeys(async ({ deps, dir, home, logs, read }) => {
  const outside = join(home, 'outside.txt')
  await writeFile(outside, profileKey)
  await symlink(outside, join(dir, 'result.json'))
  await link(outside, join(dir, 'HANDOFF.md'))
  await writeFile(join(dir, 'stderr.log'), profileKey)
  const keys = createBuildKeys({ ...deps, fs: { ...systemFs, replaceFile: async () => { throw new Error(`no space for ${profileKey}`) } } })
  await keys.read(7)
  await keys.clear(7, dir)
  for (const name of ['result.json', 'HANDOFF.md', 'stderr.log']) assert.match(await read(name), /^Pit View removed the contents of this file/)
  assert.equal(await readFile(outside, 'utf8'), profileKey)
  assert.deepEqual((await readdir(dir)).sort(), ['HANDOFF.md', 'result.json', 'stderr.log'])
  assert.ok(logs.every((line) => line.startsWith('builds: build 7: ') && !line.includes(profileKey)) && logs.length === 3, logs.join('\n'))
}))

test('a server that finds the build again asks the holder until it answers, and one that closes meanwhile clears nothing', () => withKeys(async ({ deps, dir, profile, read }) => {
  await profile(laterKey)
  await writeFile(join(dir, 'stderr.log'), profileKey)
  let asked = 0
  const released: string[] = []
  const holder: KeyHolder = {
    hold: async () => {},
    fetch: async (name): Promise<HeldKeys | null> => {
      assert.equal(name, 'builds-7')
      asked += 1
      return asked < 3 ? null : { file: null, env: profileKey }
    },
    release: async (name) => void released.push(name),
  }
  const timers = { set: (run: () => void) => setImmediate(run), clear: () => {} } as unknown as BuildKeysDeps['timers']
  assert.equal(await createBuildKeys({ ...deps, holder, timers, closed: () => true }).clear(7, dir), null)
  assert.equal(await read('stderr.log'), profileKey)
  const keys = createBuildKeys({ ...deps, holder, timers })
  assert.ok((await keys.clear(7, dir))!.includes(profileKey))
  assert.equal(await read('stderr.log'), '[key]')
  keys.forget(7)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(released, ['builds-7'])
}))
