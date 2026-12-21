// test/keyclear.test.ts
// the escape-aware key clearing (section 8 of DESIGN.md, The hermes runner): a known key is found whole however a JSON text escapes its characters, a text cut short loses any run at its end that begins a key, however short, and the last stream event a failure note shows holds no piece of a key at any cut
import assert from 'node:assert/strict'
import test from 'node:test'
import { heldEventMargin, holdsKey, replaceKeys, shownEvent, shownEventLength, withoutKeyStart, withoutKeys, withoutKeysDeep } from '../src/keyclear.ts'

// invented keys of the OpenRouter shape, of different lengths, one with characters JSON escapes short
const key = 'sk-or-v1-INVENTEDabcdefabcdefabcdef0123456789'
const other = 'sk-or-v1-INVENTEDzyxw/vuts"rqpo\\nml9876'
const keys = [key, other]

// every way a JSON text may write one character: itself, \uXXXX in lower- or upper-case hex, and its short escape when it has one
const short: Record<string, string> = { '"': '\\"', '\\': '\\\\', '/': '\\/' }
const forms = (char: string): string[] => {
  const hex = char.charCodeAt(0).toString(16).padStart(4, '0')
  return [...new Set([char, `\\u${hex}`, `\\u${hex.toUpperCase()}`, ...(short[char] === undefined ? [] : [short[char]])])]
}
const writtenWith = (text: string, pick: (at: number, options: string[]) => string): string => [...text].map((char, at) => pick(at, forms(char))).join('')

test('a key is found whole and replaced by [key] as itself, with every character escaped in lower- or upper-case hex, with every other one escaped, and with its short escapes', () => {
  for (const secret of keys) {
    const ways = [
      writtenWith(secret, (_, options) => options[0]!),
      writtenWith(secret, (_, options) => options[1]!),
      writtenWith(secret, (_, options) => options[2] ?? options[1]!),
      writtenWith(secret, (at, options) => at % 2 === 0 ? options[options.length - 1]! : options[0]!),
      writtenWith(secret, (at, options) => options[at % options.length]!),
    ]
    for (const written of ways) {
      const text = `{"text":"before ${written} after"}`
      assert.ok(holdsKey(text, keys), written)
      assert.equal(replaceKeys(text, keys), '{"text":"before [key] after"}')
      assert.ok(!holdsKey(replaceKeys(text, keys), keys))
    }
  }
})

test('the escapes a parsed JSON text gives back name the same key: what JSON.parse reads from an escaped key is the key itself', () => {
  const written = writtenWith(key, (_, options) => options[1]!)
  assert.equal(JSON.parse(`"${written}"`), key)
  assert.equal(JSON.parse(`"${writtenWith(other, (_, options) => options[options.length - 1]!)}"`), other)
})

test('a text that holds only part of a key, or a key with one character changed, holds no key, and an empty key is never one', () => {
  assert.ok(!holdsKey(key.slice(0, -1), keys))
  assert.ok(!holdsKey(`${key.slice(0, 20)}X${key.slice(21)}`, keys))
  assert.equal(replaceKeys('nothing here', ['']), 'nothing here')
  assert.ok(!holdsKey('anything', ['']))
})

test('a text cut short after every length of a key, written as itself or escaped, and cut inside an escape, loses the whole run that begins the key and nothing before it', () => {
  for (const secret of keys) {
    for (const pick of [(_: number, options: string[]) => options[0]!, (_: number, options: string[]) => options[1]!, (at: number, options: string[]) => options[at % options.length]!]) {
      const written = writtenWith(secret, pick)
      // each prefix of the written key, at every character boundary, an escape cut in the middle included
      for (let cut = 1; cut < written.length; cut++) {
        const text = `kept text ${written.slice(0, cut)}`
        assert.equal(withoutKeyStart(text, keys), 'kept text ', `cut after ${cut} characters of ${written}`)
        assert.equal(withoutKeys(text, keys), 'kept text ')
        assert.equal(withoutKeys(text, keys, false), text, 'with atEnd false only whole keys are replaced')
      }
    }
  }
})

test('a text whose end does not begin a key keeps every character, and a whole key at its end is replaced, not dropped', () => {
  assert.equal(withoutKeyStart('ends with x', keys), 'ends with x')
  assert.equal(withoutKeys(`ends with ${key}`, keys), 'ends with [key]')
  assert.equal(withoutKeyStart('no keys', []), 'no keys')
})

test('every string and every object name in a parsed value has each whole key replaced, and other values stay', () => {
  const value = { [key]: [`a ${other} b`, 3, null, { note: key }], kept: true }
  assert.deepEqual(withoutKeysDeep(value, keys), { '[key]': ['a [key] b', 3, null, { note: '[key]' }], kept: true })
})

// the event as the launcher holds it: cut to the shown length plus the held margin, with an ellipsis when cut
const held = (line: string): string => line.length > shownEventLength + heldEventMargin ? `${line.slice(0, shownEventLength + heldEventMargin)}…` : line

test('the shown last event holds no piece of a key at any offset: a key that begins at every offset around the 300-character cut, written as itself or escaped, leaves none of its characters', () => {
  for (const secret of keys) {
    for (const pick of [(_: number, options: string[]) => options[0]!, (_: number, options: string[]) => options[1]!]) {
      const written = writtenWith(secret, pick)
      for (let start = shownEventLength - written.length - 1; start <= shownEventLength + 1; start++) {
        const line = `${'x'.repeat(start)}${written}${'y'.repeat(50)}`
        const shown = shownEvent(held(line), keys)!
        const whole = replaceKeys(line, keys)
        assert.equal(shown, whole.length > shownEventLength ? `${whole.slice(0, shownEventLength)}…` : whole)
        const body = shown.replace(/…$/, '').replace('[key]', '').replace(/\[(?:k(?:ey?)?)?$/, '')
        assert.match(body, /^x*y*$/, `a key starting at ${start}: ${shown}`)
      }
    }
  }
})

test('a held event cut inside a key, at every offset of that key, shows none of the key: the run at its end that begins a key is dropped before the cut to 300', () => {
  for (const secret of keys) {
    for (let kept = 1; kept < secret.length; kept++) {
      const event = `${'x'.repeat(shownEventLength + heldEventMargin - kept)}${secret}tail`
      const shown = shownEvent(held(event), keys)!
      assert.equal(shown, `${'x'.repeat(shownEventLength)}…`)
      const short = `${'x'.repeat(10)}${secret.slice(0, kept)}…`
      assert.equal(shownEvent(short, keys), `${'x'.repeat(10)}…`, `held cut after ${kept} characters of the key`)
    }
  }
})

test('an event shorter than the shown length is shown whole with its keys replaced, a longer one is cut with an ellipsis, and no event is none', () => {
  assert.equal(shownEvent(`{"a":"${key}"}`, keys), '{"a":"[key]"}')
  assert.equal(shownEvent('z'.repeat(shownEventLength + 5), keys), `${'z'.repeat(shownEventLength)}…`)
  assert.equal(shownEvent(null, keys), null)
})

test('a key that begins with another known key is replaced whole, whichever order the keys come in and however either is written, so none of the longer key is left', () => {
  const short = 'sk-or-v1-INVENTEDprefix0123'
  const long = `${short}456789abcdefTAIL`
  for (const order of [[short, long], [long, short]]) {
    for (const pick of [(_: number, options: string[]) => options[0]!, (_: number, options: string[]) => options[1]!, (at: number, options: string[]) => options[at % options.length]!]) {
      const text = `a ${writtenWith(long, pick)} and ${writtenWith(short, pick)} b`
      assert.equal(replaceKeys(text, order), 'a [key] and [key] b', `order ${order.map((one) => one.length).join(',')}`)
      assert.equal(withoutKeys(text, order), 'a [key] and [key] b')
      assert.deepEqual(withoutKeysDeep({ [text]: text }, order), { 'a [key] and [key] b': 'a [key] and [key] b' })
      assert.equal(shownEvent(text, order), 'a [key] and [key] b')
      assert.ok(!replaceKeys(text, order).includes('TAIL'))
    }
    // cut inside the longer key past the end of the shorter one: the whole run that begins the longer key goes
    assert.equal(withoutKeyStart(`kept ${long.slice(0, short.length + 4)}`, order), 'kept ')
  }
})
