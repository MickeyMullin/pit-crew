// test/ui-richtext.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inlineOf, richBlocks, richLine, richText } from '../public/richtext.ts'
import type { Block, Inline } from '../public/richtext.ts'
import { h } from '../public/dom.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const words = (nodes: readonly Inline[]): string => nodes.map((node) => typeof node === 'string' ? node : node.kind === 'break' ? '\n' : node.kind === 'code' ? node.text : words(node.of)).join('')

// blocks as a short outline: a paragraph as its words, a list as its marks and its items
type Outline = string | (string | Outline[])[] | { [kind: string]: string | Outline[] }
const outline = (blocks: readonly Block[]): Outline[] => blocks.map((block): Outline => {
  if (block.kind === 'paragraph') return words(block.of)
  if (block.kind === 'heading') return { heading: words(block.of) }
  if (block.kind === 'code') return { code: block.text }
  if (block.kind === 'quote') return { quote: outline(block.of) }
  if (block.kind === 'rule') return { rule: '' }
  return [block.start === 1 ? block.marks : `${block.marks} from ${block.start}`, ...block.items.map(outline)]
})
const read = (text: string): Outline[] => outline(richBlocks(text))

const inPage = (check: () => void): void => {
  const fake = installFakeBrowser((async () => new Response('[]')) as typeof fetch)
  try {
    check()
  } finally {
    fake.restore()
  }
}
const drawn = (text: string): FakeElement => richText(text) as unknown as FakeElement

test('Markdown blocks: paragraphs, headings, nested lists, quotes, rules, and code', () => {
  assert.deepEqual(read('First line\nsecond line\n\nNext paragraph'), ['First line\nsecond line', 'Next paragraph'])
  assert.deepEqual(read('## Findings\n\nTwo of them:\n- one\n- two\n  - nested\n\n  its second paragraph\n\nAfter'), [
    { heading: 'Findings' }, 'Two of them:', ['bullet', ['one'], ['two', ['bullet', ['nested']], 'its second paragraph']], 'After',
  ])
  assert.deepEqual(read('1. one\n   goes on\n2. two\n\n3. three\n\n4) four'), [['1', ['one\ngoes on'], ['two'], ['three'], ['four']]])
  assert.deepEqual(read('3. three\n4. four'), [['1 from 3', ['three'], ['four']]])
  assert.deepEqual(read('- a bullet\n1. a number'), [['bullet', ['a bullet']], ['1', ['a number']]])
  assert.deepEqual(read('> quoted\n> - item\n\n---\n\n```ts\nconst x = 1\n\n  (a) x (b) y\n```\nafter'), [
    { quote: ['quoted', ['bullet', ['item']]] }, { rule: '' }, { code: 'const x = 1\n\n  (a) x (b) y' }, 'after',
  ])
  assert.deepEqual(read('- item:\n  ```\n  code\n  ```'), [['bullet', ['item:', { code: 'code' }]]])
  assert.deepEqual(read('```\nnever closed'), [{ code: 'never closed' }])
  assert.deepEqual(read('one\r\ntwo'), ['one\ntwo'])
  assert.deepEqual(read(' \n '), [])
})

test('inline marks: code, bold, italic, links, and escapes, and names with underscores or globs left as they are', () => {
  assert.deepEqual(inlineOf('a `b * c` **bold `x`** *it* _too_'), ['a ', { kind: 'code', text: 'b * c' }, ' ', { kind: 'strong', of: ['bold ', { kind: 'code', text: 'x' }] }, ' ', { kind: 'em', of: ['it'] }, ' ', { kind: 'em', of: ['too'] }])
  for (const plain of ['retry_limit_error and _x', 'src/*.ts and test/*.ts', '2 * 3 * 4', 'a ` alone', '** open', '**open', 'schema/0065_*.sql']) assert.deepEqual(inlineOf(plain), [plain])
  assert.deepEqual(inlineOf('\\*\\*not bold\\*\\*'), ['**not bold**'])
  assert.deepEqual(inlineOf('see https://example.test/a_b (or [the docs](https://example.test/d)).'), [
    'see ', { kind: 'link', url: 'https://example.test/a_b', of: ['https://example.test/a_b'] }, ' (or ', { kind: 'link', url: 'https://example.test/d', of: ['the docs'] }, ').',
  ])
})

test('a question written on one line: its numbered decisions and lettered choices are lists, and the closing remark is not the last item\'s', () => {
  assert.deepEqual(read('The change request needs these decisions. 1. Retry limit: (a) keep it, or (b) raise it to 5. 2. The invented_flag column: (a) drop it, or (b) keep it. 3. May the description be edited?'), [
    'The change request needs these decisions.',
    ['1', ['Retry limit:', ['a', ['keep it, or'], ['raise it to 5.']]], ['The invented_flag column:', ['a', ['drop it, or'], ['keep it.']]], ['May the description be edited?']],
  ])
  assert.deepEqual(read('Which one? A (recommended): save the name. B: save the key. C: save both. The other finding is clear.'), [
    'Which one?', ['A', ['(recommended): save the name.'], ['save the key.'], ['save both.']], 'The other finding is clear.',
  ])
  for (const [text, marks] of [['Pick: a) one, b) two', 'a'], ['Pick: (1) one; (2) two', '1'], ['Pick. A. one. B. two.', 'A'], ['Pick:\n(a) one\n(b) two', 'a']] as const) {
    const list = richBlocks(text)[1]
    assert.ok(list?.kind === 'list', text)
    assert.equal(list.marks, marks, text)
    assert.equal(list.items.length, 2, text)
  }
})

test('two lists in one paragraph stay two, and an item of several sentences keeps them all', () => {
  assert.deepEqual(read('First: (a) one, or (b) two. Second: (a) three, or (b) four. I recommend (a).'), [
    'First:', ['a', ['one, or'], ['two.']], 'Second:', ['a', ['three, or'], ['four.']], 'I recommend (a).',
  ])
  assert.deepEqual(read('Choose: (a) Fix it. It takes a day. (b) Leave it. Nothing changes.'), ['Choose:', ['a', ['Fix it. It takes a day.'], ['Leave it. Nothing changes.']]])
  assert.deepEqual(read('(a) one\n(b) two\nReply with a letter.'), [['a', ['one'], ['two']], 'Reply with a letter.'])
  // bold that a marker opens goes on over the item's own words
  assert.deepEqual(richBlocks('**(a) Keep** it, **(b)** drop it'), [{ kind: 'list', marks: 'a', start: 1, items: [
    [{ kind: 'paragraph', of: [{ kind: 'strong', of: ['Keep'] }, ' it,'] }], [{ kind: 'paragraph', of: ['drop it'] }],
  ] }])
})

test('words that only look like a list are left as a paragraph', () => {
  for (const text of [
    'Reply with (a) or (b).', 'If (a) is chosen, (b) is not.', 'I recommend (a) for this one.', 'It fails with finding 1. Then finding 2. Then it stops.',
    'Use `(a) x (b) y` here', 'Version 2. It has 3. more', 'Only (b) second (c) third',
  ]) assert.deepEqual(richBlocks(text).map((block) => block.kind), ['paragraph'], text)
})

test('hostile text: raw HTML is text, only an http or https address is a link, and nothing is fetched', () => {
  inPage(() => {
    const text = '<script>alert(1)</script> <img src=x onerror=alert(1)>\n\n- <b onclick="x">b</b>\n\n[a](javascript:alert(1)) [b](data:text/html,x) [c](/local) ![shot](https://example.test/a.png) `<i>`\n\n```\n</code><script>\n```'
    const root = drawn(text)
    for (const tag of ['script', 'img', 'b', 'i', 'iframe']) assert.equal(root.querySelectorAll(tag).length, 0, tag)
    assert.match(root.textContent, /<script>alert\(1\)<\/script> <img src=x onerror=alert\(1\)>/)
    assert.match(root.textContent, /\[a\]\(javascript:alert\(1\)\) \[b\]\(data:text\/html,x\) \[c\]\(\/local\)/)
    const links = root.querySelectorAll('a')
    assert.deepEqual(links.map((link) => [link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel')]), [['https://example.test/a.png', '_blank', 'noopener']])
  })
})

test('indented code is code whatever its lines look like, and an indented item right under a paragraph is still a list', () => {
  assert.deepEqual(read('Run:\n\n    - example\n    1. another\n\n    # third\n\nafter'), ['Run:', { code: '- example\n1. another\n\n# third' }, 'after'])
  assert.deepEqual(read('    - example'), [{ code: '- example' }])
  assert.deepEqual(read('## Example\n    * one'), [{ heading: 'Example' }, { code: '* one' }])
  assert.deepEqual(read('- item\n\n      - code in it\n\n- next'), [['bullet', ['item', { code: '- code in it' }], ['next']]])
  assert.deepEqual(read('- item\n\n    - nested'), [['bullet', ['item', ['bullet', ['nested']]]]])
  assert.deepEqual(read('Pick:\n    - one\n    - two'), ['Pick:', ['bullet', ['one'], ['two']]])
})

test('nesting past the limit is shown as written, with nothing lost', () => {
  assert.match(JSON.stringify(richBlocks(`${'> '.repeat(400)}end`)), /end/)
})

test('a long text is formatted as a short one is', () => {
  const finding = (at: number): string => `## Finding ${at}\n\nThe **retry** limit in \`src/retry.ts\` is wrong: (a) keep it, or (b) raise it. I recommend (b).\n\n- one\n- two`
  const long = Array.from({ length: 300 }, (_, at) => finding(at)).join('\n\n')
  assert.ok(long.length > 30_000)
  assert.deepEqual(richBlocks(long), Array.from({ length: 300 }, (_, at) => richBlocks(finding(at))).flat())
  // all on one line
  const line = Array.from({ length: 1_000 }, (_, at) => `Finding ${at}: (a) keep it, or (b) raise it.`).join(' ')
  assert.deepEqual(read(line), Array.from({ length: 1_000 }, (_, at) => [`Finding ${at}:`, ['a', ['keep it, or'], ['raise it.']]]).flat())
})

test('the elements: a list keeps its numbers or letters, code is monospaced, and a title on one line has no block', () => {
  inPage(() => {
    const root = drawn('Pick:\n\n3. three\n4. four: (a) x, (b) y\n\n- z\n\n`code`')
    assert.deepEqual(root.querySelectorAll('ol').map((list) => [list.getAttribute('type'), list.getAttribute('start')]), [['1', '3'], ['a', null]])
    assert.equal(root.querySelectorAll('ul').length, 1)
    assert.equal(root.querySelector('code')!.className, 'mono')
    const title = h('li', {}, richLine('Name `retryLimit`\n- once')) as unknown as FakeElement
    assert.equal(title.textContent, 'Name retryLimit - once')
    assert.deepEqual(title.children.map((child) => child.tag), ['code'])
  })
})
