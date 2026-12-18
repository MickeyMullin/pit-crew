// src/tokens.ts
// bearer tokens (section 17 of DESIGN.md): tokens.json in the config folder, read through the same guarded open as oauth.json, holding each token's name, scope, SHA-256, and creation time and never a token; the check a request's token passes; and the making of a new one
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { readGuarded } from './signin.ts'
import type { GuardedOpen } from './signin.ts'

export const tokensFileName = 'tokens.json'
export const tokenScopes = ['read', 'write'] as const
export type TokenScope = typeof tokenScopes[number]
export type TokenEntry = { name: string, scope: TokenScope, sha256: string, createdAt: string }
// every token starts with this, so one found in a log or a paste is recognizable
export const tokenPrefix = 'pv_'
export const tokenNamePattern = /^[A-Za-z0-9._-]{1,64}$/
const hashPattern = /^[0-9a-f]{64}$/
// an ISO 8601 time as toISOString writes it, or with an offset in place of Z, with or without milliseconds; Date.parse alone also reads forms such as an HTTP date, so the form is checked first and the value second
const isoTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/
const isIsoTime = (value: unknown): value is string => typeof value === 'string' && isoTimePattern.test(value) && Number.isFinite(Date.parse(value))
const tokenBytes = 32
// a minted token's body: 32 bytes as base64url are 43 characters
const tokenBodyPattern = /^[A-Za-z0-9_-]{43}$/

// a name that could be a token pasted in the wrong place: it starts with the prefix in any case, or it is a minted token's length and alphabet with or without the prefix. Such a name is refused and never echoed, so a token is never stored as a name or written to a log
export const looksLikeToken = (name: string): boolean => name.toLowerCase().startsWith(tokenPrefix) || tokenBodyPattern.test(name) || (name.length === tokenPrefix.length + 43 && /^[A-Za-z0-9_-]+$/.test(name))
const tokenShapedName = `a name never starts with ${tokenPrefix} and is never a token's length`

export class TokenError extends Error {
  override name = 'TokenError'
  // usage: the request itself is wrong; refused: the file or the name in use stands in the way
  code: 'usage' | 'refused'
  constructor (code: 'usage' | 'refused', message: string) {
    super(message)
    this.code = code
  }
}

export const hashToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex')

// 32 random bytes as base64url, after the prefix
export const mintToken = (random: (size: number) => Buffer = randomBytes): string => `${tokenPrefix}${random(tokenBytes).toString('base64url')}`

const isScope = (value: unknown): value is TokenScope => tokenScopes.includes(value as TokenScope)

// the file's entries, or why the whole file is refused; the reason names the file as shown and an entry by its place, never a name or a hash, since a file that fails may hold a token where a name belongs
export const parseTokens = (text: string, shown: string): { entries: TokenEntry[] } | { problem: string } => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { problem: `${shown} is not valid JSON` }
  }
  if (!Array.isArray(value)) return { problem: `${shown} must be a list of { "name", "scope", "sha256", "createdAt" }` }
  const entries: TokenEntry[] = []
  const names = new Set<string>()
  const hashes = new Set<string>()
  for (const [index, item] of value.entries()) {
    const place = `${shown} entry ${index + 1}`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return { problem: `${place} is not an object` }
    const { name, scope, sha256, createdAt, ...rest } = item as Record<string, unknown>
    const unknown = Object.keys(rest)[0]
    if (unknown !== undefined) return { problem: `${place} has an unknown key` }
    if (typeof name === 'string' && looksLikeToken(name)) return { problem: `${place} has a name that looks like a token; ${tokenShapedName}` }
    if (typeof name !== 'string' || !tokenNamePattern.test(name)) return { problem: `${place} has a bad name; a name is 1 to 64 letters, digits, ., _, and -` }
    if (!isScope(scope)) return { problem: `${place} has an unknown scope; a scope is read or write` }
    if (typeof sha256 !== 'string' || !hashPattern.test(sha256)) return { problem: `${place} has a bad sha256; it is 64 lowercase hex characters` }
    if (!isIsoTime(createdAt)) return { problem: `${place} has a bad createdAt; it is an ISO 8601 time` }
    if (names.has(name.toLowerCase())) return { problem: `${place} repeats the name of an earlier entry` }
    if (hashes.has(sha256)) return { problem: `${place} repeats another entry's token` }
    names.add(name.toLowerCase())
    hashes.add(sha256)
    entries.push({ name, scope, sha256, createdAt })
  }
  return { entries }
}

// the file through the guarded open: missing is no tokens, and anything the guard or the parser refuses is a problem
export const readTokens = async (path: string, shown: string, opener?: GuardedOpen): Promise<{ entries: TokenEntry[] } | { missing: true } | { problem: string }> => {
  const read = await readGuarded(path, shown, opener)
  if ('text' in read) return parseTokens(read.text, shown)
  return read
}

// the entry whose hash is the presented token's, compared in constant time against every entry, matched or not, so a near miss takes as long as any other guess
export const matchToken = (entries: readonly TokenEntry[], presented: string): TokenEntry | null => {
  const sent = Buffer.from(hashToken(presented), 'hex')
  let found: TokenEntry | null = null
  for (const entry of entries) {
    if (timingSafeEqual(sent, Buffer.from(entry.sha256, 'hex')) && found === null) found = entry
  }
  return found
}

export type TokenCheck = { ok: true, name: string, scope: TokenScope } | { ok: false, reason: 'unknown' | 'unavailable' }

export type TokenStore = { verify: (presented: string) => Promise<TokenCheck> }

type Seen = { key: string, state: { entries: TokenEntry[] } | { problem: string } }

// the tokens as the file holds them now: one lstat per check, and a read only when the file changed, so a new token works without a restart. The key covers ctime as well as mtime, since a chmod changes only the first
export const createTokenStore = ({ path, shown, log, opener }: { path: string, shown: string, log: (line: string) => void, opener?: GuardedOpen }): TokenStore => {
  let seen: Seen | null = null
  // the problem last logged, so a broken file is logged once when it breaks and once when it is fixed, not at every request
  let logged: string | null = null
  const note = (problem: string | null): void => {
    if (problem === logged) return
    if (problem !== null) log(`tokens: every bearer token is refused: ${problem}`)
    else log(`tokens: ${shown} can be used again`)
    logged = problem
  }
  const current = async (): Promise<{ entries: TokenEntry[] } | { problem: string }> => {
    let key: string
    try {
      const info = await lstat(path)
      key = [info.dev, info.ino, info.size, info.mode, info.mtimeMs, info.ctimeMs].join(':')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      seen = null
      if (code === 'ENOENT') return { entries: [] }
      return { problem: `${shown} cannot be examined (${code ?? 'error'})` }
    }
    if (seen !== null && seen.key === key) return seen.state
    const read = await readTokens(path, shown, opener)
    const state = 'missing' in read ? { entries: [] } : read
    seen = { key, state }
    return state
  }
  return {
    verify: async (presented) => {
      const state = await current()
      note('problem' in state ? state.problem : null)
      if ('problem' in state) return { ok: false, reason: 'unavailable' }
      const entry = matchToken(state.entries, presented)
      return entry === null ? { ok: false, reason: 'unknown' } : { ok: true, name: entry.name, scope: entry.scope }
    },
  }
}

// a new token: refused for a bad name or scope, a name shaped like a token, a name in use in any case, or a file the guarded read refuses; a name that fails validation is never echoed, since it may be a token pasted in the wrong place (a valid name that is already in use is named, since it cannot be a token); the file is replaced whole through a temp file of mode 0600 in the same folder, synced and renamed, and only the hash is kept. The token itself is returned once, for the caller to show
export const addToken = async ({ dir, path, shown, name, scope, now, random }: { dir: string, path: string, shown: string, name: string, scope: string, now: number, random?: (size: number) => Buffer }): Promise<{ token: string, entry: TokenEntry }> => {
  if (looksLikeToken(name)) throw new TokenError('usage', `the name looks like a token, so it was not stored; ${tokenShapedName}`)
  if (!tokenNamePattern.test(name)) throw new TokenError('usage', 'the name is not allowed; a name is 1 to 64 letters, digits, ., _, and -')
  if (!isScope(scope)) throw new TokenError('usage', 'the scope is not one of read or write; the value is not shown, since it may be a token pasted in the wrong place')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const read = await readTokens(path, shown)
  if ('problem' in read) throw new TokenError('refused', `${read.problem}; nothing was written`)
  const entries = 'missing' in read ? [] : read.entries
  if (entries.some((entry) => entry.name.toLowerCase() === name.toLowerCase())) throw new TokenError('refused', `a token named ${name} is already in ${shown}; pick another name, or remove that entry first`)
  const token = mintToken(random)
  const entry: TokenEntry = { name, scope, sha256: hashToken(token), createdAt: new Date(now).toISOString() }
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    try {
      await handle.writeFile(`${JSON.stringify([...entries, entry], null, 2)}\n`)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
  return { token, entry }
}
