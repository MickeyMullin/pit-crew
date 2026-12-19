// src/keyclear.ts
// taking the known OpenRouter keys out of what a hermes child wrote (section 8 of DESIGN.md, Launching runs, The hermes runner): a key is found whole in any text, written as itself or with any of its characters as a JSON escape (\u0073 for s, \/ for a slash, and the other short escapes), and replaced by [key]; a text cut short loses any run of characters at its very end, however short, that could begin a key. Pure: nothing here reads a file, holds a key past the call, or names one in a message

// the most characters one character of a key can take in a JSON text: \uXXXX
const escapedWidth = 6

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const shortEscapes: Readonly<Record<string, string>> = { '"': '\\\\"', '\\': '\\\\\\\\', '/': '\\\\/', '\b': '\\\\b', '\f': '\\\\f', '\n': '\\\\n', '\r': '\\\\r', '\t': '\\\\t' }

// one UTF-16 code unit of a key, as itself or as any JSON escape of it, in hex of either case
const unitPattern = (unit: number): string => {
  const char = String.fromCharCode(unit)
  const literal = char.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')
  const hex = [...unit.toString(16).padStart(4, '0')].map((digit) => /[a-f]/.test(digit) ? `[${digit}${digit.toUpperCase()}]` : digit).join('')
  const short = shortEscapes[char]
  return `(?:${literal}|\\\\u${hex}${short === undefined ? '' : `|${short}`})`
}

const textPattern = (text: string): string => Array.from({ length: text.length }, (_, at) => unitPattern(text.charCodeAt(at))).join('')

// compiled once per key, and per length of a key's start, for as long as the process runs; a pattern is a key's shape, never written anywhere
const wholeCache = new Map<string, RegExp>()
const startCache = new Map<string, RegExp[]>()

const wholePattern = (secret: string): RegExp => {
  let found = wholeCache.get(secret)
  if (found === undefined) {
    found = new RegExp(textPattern(secret), 'g')
    wholeCache.set(secret, found)
  }
  found.lastIndex = 0
  return found
}

// the start of an escape of one code unit, cut before it was whole: the backslash, then u and the first of its hex digits, in either case
const partialUnit = (unit: number): string => {
  const digits = [...unit.toString(16).padStart(4, '0')].slice(0, 3).map((digit) => /[a-f]/.test(digit) ? `[${digit}${digit.toUpperCase()}]` : digit)
  return `\\\\(?:u${digits.reduceRight((rest, digit) => `(?:${digit}${rest})?`, '')})?`
}

// the first length characters of a key at the very end of a text, possibly followed by an escape of its next character that was cut before it was whole; with length 0, that cut escape alone
const startPattern = (secret: string, length: number): RegExp => {
  let list = startCache.get(secret)
  if (list === undefined) {
    list = []
    startCache.set(secret, list)
  }
  let found = list[length]
  if (found === undefined) {
    const cut = partialUnit(secret.charCodeAt(length))
    found = new RegExp(length === 0 ? `${cut}$` : `${textPattern(secret.slice(0, length))}(?:${cut})?$`)
    list[length] = found
  }
  return found
}

const usable = (secrets: readonly string[]): string[] => [...new Set(secrets.filter((secret) => secret !== ''))]

// whether a text holds any known key whole, written as itself or with JSON escapes
export const holdsKey = (text: string, secrets: readonly string[]): boolean => usable(secrets).some((secret) => wholePattern(secret).test(text))

// a text with every whole key replaced by [key], wherever it is and however its characters are escaped
export const replaceKeys = (text: string, secrets: readonly string[]): string =>
  usable(secrets).reduce((kept, secret) => kept.replace(wholePattern(secret), '[key]'), text)

// a text cut short with any run at its very end, of one character or more, that begins a key taken off, and so is an escape cut inside a key's first character: the earliest such start over every key, so the longest run goes
export const withoutKeyStart = (text: string, secrets: readonly string[]): string => {
  const keys = usable(secrets)
  if (keys.length === 0) return text
  const longest = Math.max(...keys.map((secret) => secret.length))
  const from = Math.max(0, text.length - longest * escapedWidth - escapedWidth)
  const window = text.slice(from)
  let cut = text.length
  for (const secret of keys) {
    for (let length = secret.length - 1; length >= 0; length--) {
      const found = startPattern(secret, length).exec(window)
      if (found !== null) {
        cut = Math.min(cut, from + found.index)
        break
      }
    }
  }
  return text.slice(0, cut)
}

// a text with every whole key replaced by [key], and, when atEnd (a file that may have been cut short in the middle of a key), any run at its very end that begins a key dropped; with atEnd false only the whole keys are replaced, for text that is whole lines or a whole document
export const withoutKeys = (text: string, secrets: readonly string[], atEnd = true): string => {
  const kept = replaceKeys(text, secrets)
  return atEnd ? withoutKeyStart(kept, secrets) : kept
}

// every string in a parsed value, and every object name, with each whole key replaced by [key]; a key is matched whole within one string, so a key cut across two fields is not one
export const withoutKeysDeep = (value: unknown, secrets: readonly string[]): unknown => {
  if (typeof value === 'string') return replaceKeys(value, secrets)
  if (Array.isArray(value)) return value.map((item) => withoutKeysDeep(item, secrets))
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [replaceKeys(name, secrets), withoutKeysDeep(item, secrets)]))
  return value
}

// how many characters of the last stream event a run's failure note shows
export const shownEventLength = 300

// how much of the last stream event is held, beyond what is shown, so that a key that begins before the cut is held whole and is replaced before the cut is made; a key longer than this is not one Pit View holds
export const heldEventMargin = 4096

// the last stream event as a failure note shows it: every whole key replaced first, then, when the event was held cut short, any run at its end that begins a key dropped, and only then cut to its first 300 characters, so a cut never falls inside a key and leaves none of it, not even one character
export const shownEvent = (event: string | null, secrets: readonly string[]): string | null => {
  if (event === null) return null
  const held = event.endsWith('…')
  let text = replaceKeys(held ? event.slice(0, -1) : event, secrets)
  if (held) text = withoutKeyStart(text, secrets)
  return held || text.length > shownEventLength ? `${text.slice(0, shownEventLength)}…` : text
}
