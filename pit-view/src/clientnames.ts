// src/clientnames.ts
// the client's names, which this public repository never holds: the values of ~/.config/pit-crew/.env, how each is found in a text however it is spelled, and what stands in for it. Read by pnpm check (scripts/client-names.ts) and pnpm release:entry, never by the server or the page. Pure apart from the one reader, and nothing here puts a value in a message: callers name the key
import { readFileSync } from 'node:fs'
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

// one place for every checkout, clone, and worktree; PIT_CREW_ENV names another, as for the root scripts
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
