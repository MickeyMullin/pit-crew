// scripts/client-names.mts
// fails when a file git tracks anywhere in this public repository holds one of the client's names, which are the values of ~/.config/pit-crew/.env, however it is spelled. It prints the file and the key, never the value. A clean checkout has no .env, so with none it says the check was skipped and passes. scripts/check.sh runs it; it needs Node 26 or later and nothing installed
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// each key of the .env with its made-up value, the same as the repository's .env.example, which a test keeps in step. Compared against these rather than that file, so real values typed into the example by mistake are still found
export const exampleValues: Readonly<Record<string, string>> = {
  CLIENT_NAME: 'Example Freight',
  CLIENT_CODE: 'EF',
  CLIENT_COMPANY: 'ExampleFreight Holdings',
  CLIENT_REPO: 'Example-Freight/example-app',
  CLIENT_PROJECT: 'Example Dispatch Board',
  CLIENT_TICKET_PREFIX: 'EXF',
  CLIENT_OTHER_NAMES: 'Example Contracting',
}

// the keys a prompt uses, so the ones a filled .env has; scripts/client-env.sh keeps the same list
export const clientKeys: readonly string[] = Object.keys(exampleValues).filter((key) => key !== 'CLIENT_OTHER_NAMES')

// one place for every checkout, clone, and worktree; PIT_CREW_ENV names another, as for scripts/client-env.sh
export const clientEnvFile = (home: string, env: Record<string, string | undefined>): string => {
  const given = env.PIT_CREW_ENV ?? ''
  return given === '' ? join(home, '.config', 'pit-crew', '.env') : given
}

// NAME=value lines, read as scripts/client-env.sh reads them: the last one wins, quotes around a whole value are dropped, and a comment has a line of its own
export const parseEnv = (text: string): Map<string, string> => {
  const values = new Map<string, string>()
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line.replace(/\r$/, ''))
    if (match === null) continue
    const value = match[2]!.trim()
    const quoted = /^(["'])(.*)\1$/.exec(value)
    values.set(match[1]!, quoted === null ? value : quoted[2]!)
  }
  return values
}

// a name to keep out: the key it came from, how it is matched, and the made-up text that replaces it
export type ClientName = { key: string, length: number, pattern: RegExp, standIn: string }

// names found and the keys that gave none, either absent, empty, or still the example's
export type ClientNames = { names: ClientName[], unset: string[] }

const boundary = '[\\p{L}\\p{N}]'
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

// a name of four letters or more is found in any case, inside a longer word, and with its words joined, spaced, or hyphenated, since one company is written all three ways. A shorter one, such as a client code, is found in any case too, but only with its own punctuation and as a word of its own, or it would match half the files. A short ticket prefix alone is found only as written, since its letters in lowercase can be an ordinary variable name; ticketPattern finds it in any case where it names a ticket
const patternOf = (key: string, value: string): RegExp => {
  const words = value.split(/[^\p{L}\p{N}]+|(?<=[\p{Ll}\p{N}])(?=\p{Lu})/u).filter((word) => word !== '')
  return words.join('').length < 4
    ? new RegExp(`(?<!${boundary})${escape(value)}(?!${boundary})`, key === 'CLIENT_TICKET_PREFIX' ? 'gu' : 'giu')
    : new RegExp(words.map(escape).join('[^\\p{L}\\p{N}]{0,3}'), 'giu')
}

// the letters of a ticket key in any case where a number follows, or the \d of a pattern that matches one, right after a pattern's \b included
const ticketPattern = (prefix: string): RegExp =>
  new RegExp(`(?:(?<!${boundary})|(?<=\\\\b))${escape(prefix)}(?=-(?:\\d|\\\\+d))`, 'giu')

const otherNames = (value: string): string[] => value.split(',').map((name) => name.trim()).filter((name) => name !== '')

export const clientNames = (values: ReadonlyMap<string, string>): ClientNames => {
  const names: ClientName[] = []
  const unset: string[] = []
  const add = (key: string, value: string, standIn: string): void => {
    if (/[\p{L}\p{N}]/u.test(value)) names.push({ key, length: value.length, pattern: patternOf(key, value), standIn })
  }
  for (const key of clientKeys) {
    const value = values.get(key) ?? ''
    const example = exampleValues[key]!
    if (value === '' || value === example) {
      unset.push(key)
      continue
    }
    add(key, value, example)
    if (key === 'CLIENT_TICKET_PREFIX') names.push({ key, length: value.length, pattern: ticketPattern(value), standIn: example })
    if (key !== 'CLIENT_REPO') continue
    // the owner and the repository's name are each a name of the client's too; one under four letters is too common a word to look for
    const examples = example.split('/')
    value.split('/').forEach((part, at) => {
      if (part.length >= 4 && part !== value) add(key, part, examples[at] ?? example)
    })
  }
  const made = otherNames(exampleValues.CLIENT_OTHER_NAMES!)
  for (const name of otherNames(values.get('CLIENT_OTHER_NAMES') ?? '')) {
    if (!made.includes(name)) add('CLIENT_OTHER_NAMES', name, made[0]!)
  }
  // longest first, so a name inside a longer one is not replaced on its own
  return { names: names.sort((a, b) => b.length - a.length), unset }
}

// the keys whose name a text holds, each once
export const keysIn = (text: string, names: readonly ClientName[]): string[] =>
  [...new Set(names.filter(({ pattern }) => text.search(pattern) !== -1).map(({ key }) => key))]

// the text with every name replaced by its made-up stand-in
export const withoutNames = (text: string, names: readonly ClientName[]): string =>
  names.reduce((result, { pattern, standIn }) => result.replace(pattern, () => standIn), text)

// the .env's names, or none with the reason when the file is not there or cannot be read
export const readClientNames = (file: string): ClientNames & { problem: string | null } => {
  try {
    const found = clientNames(parseEnv(readFileSync(file, 'utf8')))
    return { ...found, problem: found.names.length === 0 ? 'it holds no real value' : null }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown error'
    return { names: [], unset: [...clientKeys], problem: code === 'ENOENT' ? 'the file is not there' : `it could not be read (${code})` }
  }
}

export type Io = { out: (line: string) => void, err: (line: string) => void }
export type ClientNamesDeps = { cwd: string, env: Record<string, string | undefined>, home: string }

// a path under home written with ~, so no message holds a real home path
const tildePath = (path: string, home: string): string => path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path

// what a tracked path holds as text: a file's contents, a link's target, or nothing for a file deleted in the working tree, a submodule's folder, or a binary file (one with a NUL byte)
const textOf = (file: string): string => {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat === undefined || stat.isDirectory()) return ''
  if (stat.isSymbolicLink()) return readlinkSync(file)
  const bytes = readFileSync(file)
  return bytes.includes(0) ? '' : bytes.toString('utf8')
}

export const runClientNames = (io: Io, { cwd, env, home }: ClientNamesDeps): number => {
  const file = clientEnvFile(home, env)
  const shown = tildePath(file, home)
  const { names, unset, problem } = readClientNames(file)
  if (problem !== null) {
    io.err(`client names check SKIPPED: ${shown}: ${problem}. No tracked file was checked for the client's names (.env.example says what to set)`)
    return 0
  }
  // git variables a hook exports would point git at another repository
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')))
  const git = (args: string[], at: string) => spawnSync('git', args, { cwd: at, env: clean, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const top = git(['rev-parse', '--show-toplevel'], cwd)
  const root = (top.stdout ?? '').trim()
  const listed = top.status === 0 ? git(['ls-files', '-z'], root) : top
  if (listed.status !== 0) {
    io.err(`client names check failed: git could not list the tracked files: ${(listed.stderr ?? '').trim()}`)
    return 1
  }
  const paths = [...new Set(listed.stdout.split('\0').filter((path) => path !== ''))]
  const found = paths.flatMap((path) => {
    const keys = keysIn(`${path}\n${textOf(join(root, path))}`, names)
    // a path can hold a name itself, so it is printed with its stand-in
    return keys.length === 0 ? [] : [`  ${withoutNames(path, names)} (${keys.join(', ')})`]
  })
  if (found.length > 0) {
    io.err(`client names check failed: ${found.length === 1 ? 'a tracked file holds' : `${found.length} tracked files hold`} a value set in ${shown}:`)
    for (const line of found) io.err(line)
    io.err('use a {{CLIENT_...}} placeholder in a prompt, and an invented name anywhere else')
    return 1
  }
  io.out(`client names check passed: ${paths.length} tracked files hold none of the values set in ${shown}`)
  if (unset.length > 0) io.err(`client names check: not set there, so NOT checked: ${unset.join(', ')}`)
  return 0
}

if (import.meta.main) {
  process.exitCode = runClientNames({ out: (line) => console.log(line), err: (line) => console.error(line) }, { cwd: process.cwd(), env: process.env, home: homedir() })
}
