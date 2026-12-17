// test/tokens.test.ts
// bearer tokens: tokens.json's shape and its guarded read, the check a request's token passes, the reread when the file changes, the log, and pnpm token:new against a temp config folder
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tokenNew } from '../src/token-new.ts'
import { createTokenStore, hashToken, matchToken, mintToken, parseTokens, readTokens, tokenPrefix } from '../src/tokens.ts'
import type { TokenEntry } from '../src/tokens.ts'
import { tempDir } from './helpers.ts'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const shown = '~/.config/pit-view/tokens.json'
const readToken = 'pv_invented-read-token-for-the-tests-only-00001'
const writeToken = 'pv_invented-write-token-for-the-tests-only-0002'
const entry = (name: string, scope: string, token: string): Record<string, unknown> => ({ name, scope, sha256: hashToken(token), createdAt: '2026-12-01T09:00:00.000Z' })
const fileOf = (...entries: Record<string, unknown>[]): string => `${JSON.stringify(entries, null, 2)}\n`
// invented values shaped like a minted token: the prefix and 43 base64url characters, the 43 characters alone, and a short one that only has the prefix
const tokenShaped = 'pv_Q2xhdWRlUmVhZFRva2VuRm9yVGVzdHNPbmx5MDAwMDE'
const tokenBody = 'Zm9yLXRoZS10ZXN0cy1vbmx5LWludmVudGVkLXZhbHVlcw'
const shortShaped = 'pv_abcdef'
// no run of five characters of the value, past its prefix, appears in the text
const leaksPartOf = (text: string, value: string): string | null => {
  const tail = value.startsWith(tokenPrefix) ? value.slice(tokenPrefix.length) : value
  for (let index = 0; index + 5 <= tail.length; index += 1) {
    if (text.includes(tail.slice(index, index + 5))) return tail.slice(index, index + 5)
  }
  return null
}

test('parseTokens: a list of name, scope, sha256, and createdAt is read whole', () => {
  const parsed = parseTokens(fileOf(entry('reader', 'read', readToken), entry('builder', 'write', writeToken)), shown)
  assert.deepEqual(parsed, { entries: [entry('reader', 'read', readToken), entry('builder', 'write', writeToken)] as TokenEntry[] })
  assert.deepEqual(parseTokens('[]', shown), { entries: [] })
})

test('parseTokens: any bad entry refuses the whole file, naming the file and the entry and never a hash', () => {
  const good = entry('reader', 'read', readToken)
  const cases: [string, string][] = [
    ['{ not json', `${shown} is not valid JSON`],
    ['{}', `${shown} must be a list of { "name", "scope", "sha256", "createdAt" }`],
    [fileOf(good, 'reader' as unknown as Record<string, unknown>), `${shown} entry 2 is not an object`],
    [fileOf({ ...good, token: readToken }), `${shown} entry 1 has an unknown key`],
    [fileOf({ ...good, name: 'has space' }), `${shown} entry 1 has a bad name; a name is 1 to 64 letters, digits, ., _, and -`],
    [fileOf({ ...good, name: '' }), `${shown} entry 1 has a bad name; a name is 1 to 64 letters, digits, ., _, and -`],
    [fileOf({ ...good, scope: 'admin' }), `${shown} entry 1 has an unknown scope; a scope is read or write`],
    [fileOf({ ...good, scope: undefined }), `${shown} entry 1 has an unknown scope; a scope is read or write`],
    [fileOf({ ...good, sha256: hashToken(readToken).toUpperCase() }), `${shown} entry 1 has a bad sha256; it is 64 lowercase hex characters`],
    [fileOf({ ...good, createdAt: 'yesterday' }), `${shown} entry 1 has a bad createdAt; it is an ISO 8601 time`],
    // Date.parse reads each of these, and none is the ISO 8601 form the file holds
    [fileOf({ ...good, createdAt: 'Tue, 01 Dec 2026 09:00:00 GMT' }), `${shown} entry 1 has a bad createdAt; it is an ISO 8601 time`],
    [fileOf({ ...good, createdAt: '2026-12-01' }), `${shown} entry 1 has a bad createdAt; it is an ISO 8601 time`],
    [fileOf({ ...good, createdAt: '2026-12-01 09:00:00Z' }), `${shown} entry 1 has a bad createdAt; it is an ISO 8601 time`],
    [fileOf({ ...good, createdAt: 'December 1, 2026 09:00' }), `${shown} entry 1 has a bad createdAt; it is an ISO 8601 time`],
    [fileOf({ ...good, createdAt: '2026-13-01T09:00:00Z' }), `${shown} entry 1 has a bad createdAt; it is an ISO 8601 time`],
    [fileOf({ ...good, name: tokenShaped }), `${shown} entry 1 has a name that looks like a token; a name never starts with ${tokenPrefix} and is never a token's length`],
    [fileOf(good, entry('READER', 'write', writeToken)), `${shown} entry 2 repeats the name of an earlier entry`],
    [fileOf(good, entry('other', 'write', readToken)), `${shown} entry 2 repeats another entry's token`],
  ]
  for (const [text, problem] of cases) {
    const parsed = parseTokens(text, shown)
    assert.deepEqual(parsed, { problem }, text)
    assert.ok(!problem.includes(hashToken(readToken)) && !problem.includes(readToken))
  }
})

test('readTokens: missing is no tokens; a file wider than 0600, a symbolic link, or a folder is refused through the guarded open', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'tokens.json')
    assert.deepEqual(await readTokens(path, shown), { missing: true })
    await writeFile(path, fileOf(entry('reader', 'read', readToken)), { mode: 0o600 })
    assert.deepEqual(await readTokens(path, shown), { entries: [entry('reader', 'read', readToken)] })
    await chmod(path, 0o400)
    assert.ok('entries' in await readTokens(path, shown))
    for (const mode of [0o640, 0o644, 0o604, 0o700]) {
      await chmod(path, mode)
      assert.deepEqual(await readTokens(path, shown), { problem: `${shown} has mode ${mode.toString(8).padStart(4, '0')}; it must be 0600 (chmod 600 ${shown})` })
    }
    const linked = join(dir, 'linked.json')
    await chmod(path, 0o600)
    await symlink(path, linked)
    assert.deepEqual(await readTokens(linked, shown), { problem: `${shown} is a symbolic link; it must be the file itself` })
    const folder = join(dir, 'folder.json')
    await mkdir(folder, { mode: 0o700 })
    const answer = await readTokens(folder, shown)
    assert.ok('problem' in answer && answer.problem.startsWith(shown), JSON.stringify(answer))
  } finally {
    await cleanup()
  }
})

test('matchToken: the entry whose hash is the token\'s, and no other; a near miss matches nothing', () => {
  const entries = [entry('reader', 'read', readToken), entry('builder', 'write', writeToken)] as TokenEntry[]
  assert.equal(matchToken(entries, readToken)?.name, 'reader')
  assert.equal(matchToken(entries, writeToken)?.name, 'builder')
  assert.equal(matchToken(entries, `${readToken}x`), null)
  assert.equal(matchToken(entries, readToken.slice(0, -1)), null)
  assert.equal(matchToken(entries, hashToken(readToken)), null)
  assert.equal(matchToken(entries, ''), null)
  assert.equal(matchToken([], readToken), null)
})

test('mintToken: the prefix and 32 random bytes as base64url, different every time', () => {
  const fixed = mintToken(() => Buffer.alloc(32, 7))
  assert.equal(fixed, `${tokenPrefix}${Buffer.alloc(32, 7).toString('base64url')}`)
  assert.match(mintToken(), /^pv_[A-Za-z0-9_-]{43}$/)
  assert.notEqual(mintToken(), mintToken())
})

test('the token store: missing knows no token, a new token works without a restart, and a broken file refuses every token and is logged once each way', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'tokens.json')
    const logs: string[] = []
    const store = createTokenStore({ path, shown, log: (line) => logs.push(line) })
    assert.deepEqual(await store.verify(readToken), { ok: false, reason: 'unknown' })
    assert.deepEqual(logs, [], 'a missing file is no tokens, not a problem')
    await writeFile(path, fileOf(entry('reader', 'read', readToken)), { mode: 0o600 })
    assert.deepEqual(await store.verify(readToken), { ok: true, name: 'reader', scope: 'read' })
    assert.deepEqual(await store.verify(writeToken), { ok: false, reason: 'unknown' })
    // a token added while the store runs is seen at the next check
    await writeFile(path, fileOf(entry('reader', 'read', readToken), entry('builder', 'write', writeToken)), { mode: 0o600 })
    assert.deepEqual(await store.verify(writeToken), { ok: true, name: 'builder', scope: 'write' })
    // a chmod changes no content and no mtime, and is still seen
    await chmod(path, 0o644)
    assert.deepEqual(await store.verify(readToken), { ok: false, reason: 'unavailable' })
    assert.deepEqual(await store.verify(writeToken), { ok: false, reason: 'unavailable' })
    assert.deepEqual(logs, [`tokens: every bearer token is refused: ${shown} has mode 0644; it must be 0600 (chmod 600 ${shown})`])
    await chmod(path, 0o600)
    assert.deepEqual(await store.verify(readToken), { ok: true, name: 'reader', scope: 'read' })
    assert.deepEqual(logs.slice(1), [`tokens: ${shown} can be used again`])
    await writeFile(path, '[{"name": "reader",', { mode: 0o600 })
    assert.deepEqual(await store.verify(readToken), { ok: false, reason: 'unavailable' })
    assert.deepEqual(logs.slice(2), [`tokens: every bearer token is refused: ${shown} is not valid JSON`])
    for (const line of logs as string[]) assert.ok(!line.includes(readToken) && !line.includes(hashToken(readToken)) && !line.includes('reader'), line)
  } finally {
    await cleanup()
  }
})

test('the token store reads the file only when it changed: one lstat per check otherwise', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'tokens.json')
    await writeFile(path, fileOf(entry('reader', 'read', readToken)), { mode: 0o600 })
    let opens = 0
    const { open } = await import('node:fs/promises')
    const store = createTokenStore({ path, shown, log: () => {}, opener: async (file, flags) => { opens += 1; return open(file, flags) } })
    for (let index = 0; index < 5; index += 1) assert.equal((await store.verify(readToken)).ok, true)
    assert.equal(opens, 1)
    await writeFile(path, fileOf(entry('reader', 'read', readToken), entry('builder', 'write', writeToken)), { mode: 0o600 })
    assert.equal((await store.verify(writeToken)).ok, true)
    assert.equal(opens, 2)
  } finally {
    await cleanup()
  }
})

test('parseTokens: createdAt is read in the ISO 8601 form, with Z or an offset and with or without milliseconds', () => {
  for (const createdAt of ['2026-12-01T09:00:00Z', '2026-12-01T09:00:00.000Z', '2026-12-01T09:00:00.5Z', '2026-12-01T09:00:00+05:30', '2026-12-01T09:00:00.123-08:00']) {
    const parsed = parseTokens(fileOf({ ...entry('reader', 'read', readToken), createdAt }), shown)
    assert.ok('entries' in parsed, `${createdAt}: ${JSON.stringify(parsed)}`)
  }
})

test('parseTokens: a name shaped like a token refuses the whole file, and a repeated name is told by place; no problem string holds any part of a name', () => {
  const good = entry('reader', 'read', readToken)
  for (const name of [tokenShaped, tokenBody, shortShaped, 'PV_upper', `${tokenBody.slice(0, 40)}abc`]) {
    const parsed = parseTokens(fileOf(good, { ...entry(name, 'write', writeToken) }), shown)
    assert.ok('problem' in parsed, name)
    assert.equal(parsed.problem, `${shown} entry 2 has a name that looks like a token; a name never starts with ${tokenPrefix} and is never a token's length`)
    assert.equal(leaksPartOf(parsed.problem, name), null, name)
  }
  // the same token-shaped name twice is refused for its shape at the first, never echoed as a repeat
  const twice = parseTokens(fileOf({ ...entry(tokenShaped, 'read', readToken) }, { ...entry(tokenShaped, 'write', writeToken) }), shown)
  assert.ok('problem' in twice && leaksPartOf(twice.problem, tokenShaped) === null && twice.problem.includes('entry 1'))
  const repeated = parseTokens(fileOf(entry('builder-agent', 'read', readToken), entry('Builder-Agent', 'write', writeToken)), shown)
  assert.ok('problem' in repeated && !repeated.problem.toLowerCase().includes('builder'), JSON.stringify(repeated))
})

test('the token store: a file holding a token-shaped name refuses every bearer, and its log line holds no part of the name', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'tokens.json')
    await writeFile(path, fileOf(entry('reader', 'read', readToken), entry(tokenShaped, 'write', writeToken)), { mode: 0o600 })
    const logs: string[] = []
    const store = createTokenStore({ path, shown, log: (line) => logs.push(line) })
    assert.deepEqual(await store.verify(readToken), { ok: false, reason: 'unavailable' }, 'the good entry beside it is refused too: the file is refused whole')
    assert.deepEqual(await store.verify(writeToken), { ok: false, reason: 'unavailable' })
    assert.deepEqual(logs, [`tokens: every bearer token is refused: ${shown} entry 2 has a name that looks like a token; a name never starts with ${tokenPrefix} and is never a token's length`])
    assert.equal(leaksPartOf(logs.join('\n'), tokenShaped), null)
    // a repeated name is logged by place, never by name
    await writeFile(path, fileOf(entry('builder-agent', 'read', readToken), entry('BUILDER-AGENT', 'write', writeToken)), { mode: 0o600 })
    assert.equal((await store.verify(readToken)).ok, false)
    assert.equal(logs.length, 2)
    const repeatLine = logs[1] ?? ''
    assert.ok(!repeatLine.toLowerCase().includes('builder'), repeatLine)
  } finally {
    await cleanup()
  }
})

const runTokenNew = async (home: string, argv: string[], env: Record<string, string> = {}): Promise<{ code: number, out: string, err: string }> => {
  let out = ''
  let err = ''
  const code = await tokenNew({ argv, home, env, now: Date.parse('2026-12-16T10:00:00Z'), out: (text) => { out += text }, err: (text) => { err += text } })
  return { code, out, err }
}

test('token:new prints the token once, alone on stdout, and keeps only its hash in tokens.json, mode 0600, made through a temp file', async () => {
  const { dir: home, cleanup } = await tempDir()
  try {
    const made = await runTokenNew(home, ['co-work', 'write'])
    assert.equal(made.code, 0, made.err)
    assert.match(made.out, /^pv_[A-Za-z0-9_-]{43}\n$/)
    const token = made.out.trim()
    assert.ok(!made.err.includes(token))
    assert.equal(made.err, 'token-new: stored the SHA-256 of token co-work (scope write) in ~/.config/pit-view/tokens.json; the token above is shown this once and never again\n')
    const configDir = join(home, '.config', 'pit-view')
    const path = join(configDir, 'tokens.json')
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal((await stat(configDir)).mode & 0o777, 0o700)
    const text = await readFile(path, 'utf8')
    assert.ok(!text.includes(token), 'the token itself is never stored')
    assert.deepEqual(JSON.parse(text), [{ name: 'co-work', scope: 'write', sha256: hashToken(token), createdAt: '2026-12-16T10:00:00.000Z' }])
    assert.deepEqual(await readdir(configDir), ['tokens.json'], 'no temp file is left behind')
    // a second token is added beside the first, and the store knows both
    const second = await runTokenNew(home, ['reader', 'read'])
    assert.equal(second.code, 0)
    const store = createTokenStore({ path, shown, log: () => {} })
    assert.deepEqual(await store.verify(token), { ok: true, name: 'co-work', scope: 'write' })
    assert.deepEqual(await store.verify(second.out.trim()), { ok: true, name: 'reader', scope: 'read' })
  } finally {
    await cleanup()
  }
})

test('token:new refuses a name in use in any case, an unknown scope, a bad name, the wrong argument count, and a tokens.json it cannot trust, writing nothing', async () => {
  const { dir: home, cleanup } = await tempDir()
  try {
    assert.equal((await runTokenNew(home, ['agent', 'read'])).code, 0)
    const path = join(home, '.config', 'pit-view', 'tokens.json')
    const before = await readFile(path, 'utf8')
    const taken = await runTokenNew(home, ['AGENT', 'write'])
    assert.equal(taken.code, 1)
    assert.equal(taken.out, '')
    assert.match(taken.err, /a token named AGENT is already in ~\/\.config\/pit-view\/tokens\.json/)
    for (const argv of [['other', 'admin'], ['other', 'READ'], ['has space', 'read'], ['', 'read'], ['x'.repeat(65), 'read'], ['other'], ['other', 'read', 'extra'], []]) {
      const refused = await runTokenNew(home, argv)
      assert.equal(refused.code, 2, argv.join(' '))
      assert.equal(refused.out, '', argv.join(' '))
      assert.match(refused.err, /usage: pnpm token:new <name> <scope>/)
    }
    assert.equal(await readFile(path, 'utf8'), before)
    await chmod(path, 0o644)
    const loose = await runTokenNew(home, ['other', 'read'])
    assert.equal(loose.code, 1)
    assert.equal(loose.out, '')
    assert.equal(loose.err, 'token-new: ~/.config/pit-view/tokens.json has mode 0644; it must be 0600 (chmod 600 ~/.config/pit-view/tokens.json); nothing was written\n')
    assert.equal(await readFile(path, 'utf8'), before)
  } finally {
    await cleanup()
  }
})

test('token:new refuses a name shaped like a token before anything is written, and never echoes it', async () => {
  const { dir: home, cleanup } = await tempDir()
  try {
    const minted = mintToken()
    for (const name of [minted, tokenShaped, tokenBody, shortShaped, 'PV_upper', minted.slice(tokenPrefix.length)]) {
      const refused = await runTokenNew(home, [name, 'read'])
      assert.equal(refused.code, 2, name)
      assert.equal(refused.out, '', name)
      assert.equal(refused.err, `token-new: the name looks like a token, so it was not stored; a name never starts with ${tokenPrefix} and is never a token's length\nusage: pnpm token:new <name> <scope>, where the name is 1 to 64 letters, digits, ., _, and -, and the scope is read or write\n`, name)
      assert.equal(leaksPartOf(refused.err, name), null, name)
    }
    await assert.rejects(stat(join(home, '.config', 'pit-view', 'tokens.json')), { code: 'ENOENT' }, 'nothing was written')
    // a bad name is refused without echoing it either, since a pasted token with a stray character fails the pattern
    const bad = await runTokenNew(home, [`${tokenShaped} `, 'read'])
    assert.equal(bad.code, 2)
    assert.equal(leaksPartOf(bad.err, tokenShaped), null, bad.err)
  } finally {
    await cleanup()
  }
})

test('token:new follows PIT_VIEW_INSTANCE to the instance\'s own config folder, and refuses a bad instance name', async () => {
  const { dir: home, cleanup } = await tempDir()
  try {
    const made = await runTokenNew(home, ['agent', 'read'], { PIT_VIEW_INSTANCE: 'dev' })
    assert.equal(made.code, 0)
    assert.match(made.err, /~\/\.config\/pit-view-dev\/tokens\.json/)
    assert.ok((await stat(join(home, '.config', 'pit-view-dev', 'tokens.json'))).isFile())
    assert.equal((await runTokenNew(home, ['agent', 'read'], { PIT_VIEW_INSTANCE: 'Bad Name' })).code, 2)
  } finally {
    await cleanup()
  }
})

test('pnpm token:new runs the command line package.json gives it, which prints the token and one newline on stdout and nothing else', async () => {
  const pkg = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
  const script = pkg.scripts['token:new'] ?? ''
  assert.equal(script, 'node src/token-new.ts')
  // the script's own words, run as pnpm runs them from the package folder, with this node for node
  const [command, ...words] = script.split(' ')
  assert.equal(command, 'node')
  const { dir: home, cleanup } = await tempDir()
  try {
    const child = spawn(process.execPath, [...words, 'agent', 'read'], { cwd: appDir, env: { PATH: process.env.PATH ?? '', HOME: home } })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString() })
    const code = await new Promise<number | null>((resolveExit) => child.on('close', resolveExit))
    assert.equal(code, 0, err)
    assert.match(out, /^pv_[A-Za-z0-9_-]{43}\n$/)
    assert.equal(out, `${out.slice(0, tokenPrefix.length + 43)}\n`, 'the token and one newline, and nothing else')
    assert.ok(!err.includes(out.trim()), 'stderr never holds the token')
    const stored = JSON.parse(await readFile(join(home, '.config', 'pit-view', 'tokens.json'), 'utf8')) as TokenEntry[]
    assert.equal(stored[0]?.sha256, hashToken(out.trim()))
  } finally {
    await cleanup()
  }
})

test('token:new refuses a scope that is not read or write without echoing it, even when it is a token pasted in the wrong place', async () => {
  const { dir: home, cleanup } = await tempDir()
  try {
    for (const scope of [tokenShaped, readToken, 'admin']) {
      const refused = await runTokenNew(home, ['builder', scope])
      assert.equal(refused.code, 2)
      assert.equal(refused.out, '')
      assert.ok(!refused.err.includes(scope), scope)
      if (scope === tokenShaped) assert.equal(leaksPartOf(refused.err, scope), null, scope)
      assert.ok(refused.err.includes('the scope is not one of read or write'), refused.err)
    }
  } finally {
    await cleanup()
  }
})
