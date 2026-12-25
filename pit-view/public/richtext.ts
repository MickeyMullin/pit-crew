// public/richtext.ts
// text an agent wrote, shown in the page itself as it was meant to read: paragraphs, lists, headings, quotes, code, emphasis, and links (section 8 of DESIGN.md, Text an agent wrote). A run's question carries a review's findings and the choices they leave, often all on one line, so a run of markers inside a paragraph, 1. 2. 3. or (a) (b) (c), is set as a list too.
// The text can quote anyone's PR, so it is hostile input: it is parsed into the plain data below, and the elements are built from that data with h(), whose text is always a text node. No HTML string is ever made, raw HTML shows as the characters it is, and a link is only ever an address safeHref passes
import { h, newTab } from './dom.ts'
import type { Child } from './dom.ts'
import { safeHref } from './safeurl.ts'

export type Inline = string
  | { kind: 'code', text: string }
  | { kind: 'strong', of: Inline[] }
  | { kind: 'em', of: Inline[] }
  | { kind: 'link', url: string, of: Inline[] }
  | { kind: 'break' }

// how a list is marked: bullets, numbers, or letters of either case
export type Marks = 'bullet' | '1' | 'a' | 'A'

export type Block =
  | { kind: 'paragraph', of: Inline[] }
  | { kind: 'heading', of: Inline[] }
  | { kind: 'code', text: string }
  | { kind: 'quote', of: Block[] }
  | { kind: 'list', marks: Marks, start: number, items: Block[][] }
  | { kind: 'rule' }

// blocks and emphasis nested deeper than this read as plain text, so no text can exhaust the stack
const maxDepth = 8
// a text longer than this is shown as written, its line breaks kept: nothing a person is asked runs to this length
const maxLength = 10_000

// ---- inline

const isWord = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}_]/u.test(char)
const isSpace = (char: string | undefined): boolean => char === undefined || /\s/.test(char)

// the code span that opens at an index, or null: a run of backticks, closed by a run as long
const codeSpanAt = (text: string, at: number): { text: string, end: number } | null => {
  let open = at
  while (text[open] === '`') open += 1
  const marks = text.slice(at, open)
  let close = text.indexOf(marks, open)
  while (close >= 0) {
    let end = close + marks.length
    if (text[end] !== '`') {
      const inside = text.slice(open, close).replace(/\n/g, ' ')
      return { text: /^ .*[^ ].* $/.test(inside) ? inside.slice(1, -1) : inside, end }
    }
    while (text[end] === '`') end += 1
    close = text.indexOf(marks, end)
  }
  return null
}

// where an emphasis mark opened before from closes, or -1. A closing mark follows a character that is no space, and an underscore's is not followed by a word's character, so snake_case stays as written
const closeOf = (text: string, from: number, mark: string): number => {
  for (let at = from; at < text.length; at += 1) {
    if (text[at] === '\\') {
      at += 1
      continue
    }
    if (text[at] === '`') {
      const span = codeSpanAt(text, at)
      if (span !== null) {
        at = span.end - 1
        continue
      }
      while (text[at + 1] === '`') at += 1
      continue
    }
    if (!text.startsWith(mark, at)) continue
    const double = mark.length === 1 && text[at + 1] === mark
    if (!double && at > from && !isSpace(text[at - 1]) && !(mark[0] === '_' && isWord(text[at + mark.length]))) return at
    if (double) at += 1
  }
  return -1
}

const emphasisMark = /\*\*|__|\*|_/y
const namedLink = /\[([^[\]\n]+)\]\((https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)(?:\s+"[^"\n]*")?\)/y
const bareLink = /https?:\/\/[^\s<>`"]+/y

export const inlineOf = (text: string, depth = 0): Inline[] => {
  const out: Inline[] = []
  let plain = ''
  // the marks nothing closes from here on, so that a long text of open ones is not read to its end for each
  const unclosed = new Set<string>()
  const flush = (): void => {
    if (plain !== '') out.push(plain)
    plain = ''
  }
  const put = (node: Inline): void => {
    flush()
    out.push(node)
  }
  let at = 0
  while (at < text.length) {
    const char = text[at]!
    if (char === '\n') {
      put({ kind: 'break' })
      at += 1
      continue
    }
    if (char === '\\' && /[!-/:-@[-`{-~]/.test(text[at + 1] ?? '')) {
      plain += text[at + 1]
      at += 2
      continue
    }
    if (char === '`') {
      const span = codeSpanAt(text, at)
      if (span !== null) {
        put({ kind: 'code', text: span.text })
        at = span.end
        continue
      }
      while (text[at] === '`') {
        plain += '`'
        at += 1
      }
      continue
    }
    if (char === '[') {
      namedLink.lastIndex = at
      const link = namedLink.exec(text)
      const href = link === null ? null : safeHref(link[2])
      if (link !== null && href !== null) {
        put({ kind: 'link', url: href, of: depth < maxDepth ? inlineOf(link[1]!, depth + 1) : [link[1]!] })
        at += link[0].length
        continue
      }
    }
    if (char === 'h' && !isWord(text[at - 1])) {
      bareLink.lastIndex = at
      // punctuation that ends the sentence, and a bracket that closes one around the address, are not the address's
      const shown = bareLink.exec(text)?.[0].replace(/[.,;:!?'*_\]]+$/, '')
      const address = shown === undefined ? undefined : shown.includes('(') ? shown : shown.replace(/\).*$/, '')
      const href = safeHref(address)
      if (address !== undefined && href !== null) {
        put({ kind: 'link', url: href, of: [address] })
        at += address.length
        continue
      }
    }
    emphasisMark.lastIndex = at
    const mark = emphasisMark.exec(text)?.[0]
    if (mark !== undefined) {
      const before = text[at - 1]
      // an opening mark begins a word, so src/*.ts and 2 * 3 are left as they are
      const opens = depth < maxDepth && !unclosed.has(mark) && !isSpace(text[at + mark.length]) && (isSpace(before) || /[("'[{*_—–-]/.test(before!))
      const close = opens ? closeOf(text, at + mark.length, mark) : -1
      if (close >= 0) {
        put({ kind: mark.length === 2 ? 'strong' : 'em', of: inlineOf(text.slice(at + mark.length, close), depth + 1) })
        at = close + mark.length
        continue
      }
      if (opens) unclosed.add(mark)
      plain += mark
      at += mark.length
      continue
    }
    plain += char
    at += 1
  }
  flush()
  return out
}

// ---- a list written inside a paragraph

type Marker = { at: number, end: number, kind: string, marks: Marks, ordinal: number, lineStart: boolean, bold: boolean }

// 1. or 1), a. or a), (1) or (a), and a capital as A: or, its words after it, A (recommended):
const markerWords = /(?<=^|\s)(\*\*)?(?:\(([a-zA-Z]|\d{1,2})\)|([a-zA-Z]|\d{1,2})([.)])|([A-Z])(?::|(?= \([^()\n]{1,40}\):\s)))(\*\*)?[^\S\n]+(?=\S)/g
// where a sentence ends and another begins, leaving out the usual abbreviations
const sentenceEnd = /(?<!\b(?:e\.g|i\.e|etc|vs|cf|No|approx))[.?!][)"'”’*_]*\s+(?=["'“‘(*_`[]*\p{Lu}|`)/gu
const lineEnd = /\n/g

// the parts of a text that are code, where no marker or sentence end is looked for
const codeRanges = (text: string): [number, number][] => {
  const ranges: [number, number][] = []
  for (let at = text.indexOf('`'); at >= 0; at = text.indexOf('`', at)) {
    const span = codeSpanAt(text, at)
    if (span !== null) ranges.push([at, span.end])
    if (span !== null) at = span.end
    else while (text[at] === '`') at += 1
  }
  return ranges
}

const markersIn = (text: string, code: readonly [number, number][]): Marker[] => [...text.matchAll(markerWords)].flatMap((found): Marker[] => {
  const [whole, open, inBrackets, bare, after, capital, close] = found
  const at = found.index
  if (code.some(([from, to]) => at >= from && at < to)) return []
  const lineStart = at === 0 || text[at - 1] === '\n'
  // 1., a), and A: begin an item only where one can begin: on a new line, or after punctuation, or, or and; (a) is a marker anywhere
  if (inBrackets === undefined && !lineStart && !/(?:[.:;,?!)”"—–*]|\b(?:or|and))\s+$/i.test(text.slice(Math.max(0, at - 12), at))) return []
  const word = (inBrackets ?? bare ?? capital)!
  const marks: Marks = /\d/.test(word) ? '1' : word === word.toLowerCase() ? 'a' : 'A'
  return [{
    // a mark that opens the bold and does not close it leaves the item's own words bold
    at, end: at + whole.length, bold: open !== undefined && close === undefined,
    kind: `${marks}${after ?? (capital === undefined ? '()' : ':')}`, marks, ordinal: marks === '1' ? Number(word) : word.toLowerCase().charCodeAt(0) - 96, lineStart,
  }]
})

// the first run of markers that counts up from its first, one of a kind, with words of its own after each: a mention of the choices, such as (a) or (b), is no list
const runIn = (text: string, markers: readonly Marker[]): Marker[] | null => {
  for (const [index, first] of markers.entries()) {
    if (first.ordinal !== 1) continue
    const run = [first]
    for (const next of markers.slice(index + 1)) {
      if (next.kind !== first.kind) continue
      if (next.ordinal === 1) break
      if (next.ordinal === run.length + 1) run.push(next)
    }
    if (run.length < 2) continue
    const words = run.map((marker, at) => text.slice(marker.end, run[at + 1]?.at ?? text.length))
    if (words.every((item) => /[\p{L}\p{N}]/u.test(item) && !/^(?:or|and|is|are|was|were)\b/i.test(item))) return run
  }
  return null
}

const paragraph = (text: string): Block[] => text.trim() === '' ? [] : [{ kind: 'paragraph', of: inlineOf(text.trim()) }]

// a paragraph's text as blocks: the words before its list, the list, and the words after it, which are read again for another
const unrolled = (source: string, depth: number): Block[] => {
  const blocks: Block[] = []
  let text = source.trim()
  while (text !== '') {
    const code = codeRanges(text)
    const markers = depth < maxDepth ? markersIn(text, code) : []
    const run = runIn(text, markers)
    if (run === null) return [...blocks, ...paragraph(text)]
    const first = run[0]!
    const last = run.at(-1)!
    // the last item ends with its line, or its sentence when the list runs on inside a line, unless the items before it are longer than that themselves; the same markers beginning again say that it has ended
    const ends = (from: number, to: number): number[] => (run.every((marker) => marker.lineStart) ? [lineEnd] : [sentenceEnd, lineEnd])
      .flatMap((pattern) => [...text.slice(from, to).trimEnd().matchAll(pattern)].map((found) => from + found.index + found[0].length))
      .filter((at) => !code.some(([start, end]) => at > start && at < end))
    const long = run.slice(0, -1).some((marker, at) => ends(marker.end, run[at + 1]!.at).length > 0)
    const again = markers.some((marker) => marker.at > last.at && marker.kind === last.kind && marker.ordinal === 1)
    const after = !long || again ? ends(last.end, text.length) : []
    const end = after.length === 0 ? text.length : Math.min(...after)
    blocks.push(...paragraph(text.slice(0, first.at)), {
      kind: 'list', marks: first.marks, start: 1,
      items: run.map((marker, at) => unrolled(`${marker.bold ? '**' : ''}${text.slice(marker.end, run[at + 1]?.at ?? end)}`, depth + 1)),
    })
    text = text.slice(end).trim()
  }
  return blocks
}

// ---- blocks

const fenceLine = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/
const headingLine = /^ {0,3}#{1,6} +(.*)$/
const quoteLine = /^ {0,3}> ?/
const ruleLine = /^ {0,3}(?:(?:- *){3,}|(?:\* *){3,}|(?:_ *){3,})$/
const itemLine = /^( *)([-*+•]|(\d{1,9})[.)])( +)(?=\S)/

const indentOf = (line: string): number => line.length - line.trimStart().length
const beginsBlock = (line: string): boolean => fenceLine.test(line) || headingLine.test(line) || quoteLine.test(line) || ruleLine.test(line) || itemLine.test(line)
const outdent = (line: string, by: number): string => line.slice(Math.min(by, indentOf(line)))

const blocksOf = (lines: readonly string[], depth: number): Block[] => {
  if (depth >= maxDepth) return paragraph(lines.join('\n'))
  const blocks: Block[] = []
  let at = 0
  while (at < lines.length) {
    const line = lines[at]!
    if (line.trim() === '') {
      at += 1
      continue
    }
    const fence = fenceLine.exec(line)?.[1]
    if (fence !== undefined) {
      const from = at + 1
      at = from
      const closes = (text: string): boolean => indentOf(text) < 4 && text.trim().length >= fence.length && text.trim() === fence[0]!.repeat(text.trim().length)
      while (at < lines.length && !closes(lines[at]!)) at += 1
      blocks.push({ kind: 'code', text: lines.slice(from, at).map((text) => outdent(text, indentOf(line))).join('\n') })
      at += 1
      continue
    }
    const heading = headingLine.exec(line)
    if (heading !== null) {
      if (heading[1]!.trim() !== '') blocks.push({ kind: 'heading', of: inlineOf(heading[1]!.trim()) })
      at += 1
      continue
    }
    if (ruleLine.test(line)) {
      blocks.push({ kind: 'rule' })
      at += 1
      continue
    }
    if (quoteLine.test(line)) {
      const from = at
      while (at < lines.length && quoteLine.test(lines[at]!)) at += 1
      blocks.push({ kind: 'quote', of: blocksOf(lines.slice(from, at).map((text) => text.replace(quoteLine, '')), depth + 1) })
      continue
    }
    const first = itemLine.exec(line)
    if (first !== null) {
      const ordered = first[3] !== undefined
      const items: string[][] = []
      // how far in the item's own text starts, past which a line belongs to it
      let inside = 0
      while (at < lines.length) {
        const next = lines[at]!
        if (next.trim() === '') {
          // a blank line stays in the list while what follows it does
          const after = lines.slice(at).find((text) => text.trim() !== '')
          const goesOn = after !== undefined && (indentOf(after) >= inside || (itemLine.test(after) && !ruleLine.test(after) && (itemLine.exec(after)![3] !== undefined) === ordered))
          if (!goesOn) break
          items.at(-1)!.push('')
          at += 1
          continue
        }
        const item = ruleLine.test(next) ? null : itemLine.exec(next)
        if (item !== null && (items.length === 0 || indentOf(next) < inside)) {
          if ((item[3] !== undefined) !== ordered) break
          inside = item[1]!.length + item[2]!.length + (item[4]!.length > 4 ? 1 : item[4]!.length)
          items.push([next.slice(inside)])
        } else if (indentOf(next) >= inside) items.at(-1)!.push(outdent(next, inside))
        // a line that is not indented goes on with the item's last paragraph, unless a blank line or a block of its own ends it
        else if (items.at(-1)!.at(-1) !== '' && !beginsBlock(next)) items.at(-1)!.push(next.trimStart())
        else break
        at += 1
      }
      blocks.push({ kind: 'list', marks: ordered ? '1' : 'bullet', start: ordered ? Number(first[3]) : 1, items: items.map((item) => blocksOf(item, depth + 1)) })
      continue
    }
    if (indentOf(line) >= 4) {
      const from = at
      while (at < lines.length && (indentOf(lines[at]!) >= 4 || lines[at]!.trim() === '')) at += 1
      blocks.push({ kind: 'code', text: lines.slice(from, at).map((text) => outdent(text, 4)).join('\n').trimEnd() })
      continue
    }
    const from = at
    at += 1
    while (at < lines.length && lines[at]!.trim() !== '' && !beginsBlock(lines[at]!)) at += 1
    blocks.push(...unrolled(lines.slice(from, at).map((text) => text.trim()).join('\n'), depth))
  }
  return blocks
}

// a text as blocks; a line break inside a paragraph is kept, as a comment on GitHub keeps it
export const richBlocks = (text: string): Block[] => {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n')
  if (text.length <= maxLength) return blocksOf(lines, 0)
  return [{ kind: 'paragraph', of: lines.flatMap((line, at): Inline[] => at === 0 ? [line] : [{ kind: 'break' }, line]) }]
}

// ---- elements

const inlineNodes = (nodes: readonly Inline[]): Child[] => nodes.map((node) => {
  if (typeof node === 'string') return node
  if (node.kind === 'break') return h('br')
  if (node.kind === 'code') return h('code', { class: 'mono' }, node.text)
  if (node.kind === 'strong' || node.kind === 'em') return h(node.kind, {}, inlineNodes(node.of))
  const href = safeHref(node.url)
  return href === null ? h('span', {}, inlineNodes(node.of)) : h('a', { ...newTab, href }, inlineNodes(node.of))
})

const blockNode = (block: Block): Element => {
  if (block.kind === 'paragraph') return h('p', {}, inlineNodes(block.of))
  if (block.kind === 'heading') return h('h5', {}, inlineNodes(block.of))
  if (block.kind === 'code') return h('pre', { class: 'mono' }, h('code', {}, block.text))
  if (block.kind === 'quote') return h('blockquote', {}, block.of.map(blockNode))
  if (block.kind === 'rule') return h('hr')
  const items = block.items.map((item) => h('li', {}, item.map(blockNode)))
  return block.marks === 'bullet' ? h('ul', {}, items) : h('ol', { type: block.marks, start: block.start === 1 ? null : block.start }, items)
}

// a text an agent wrote, as elements
export const richText = (text: string): HTMLElement => h('div', { class: 'rich-text' }, richBlocks(text).map(blockNode))

// one line of such a text, a finding's title for one: its code, emphasis, and links, with no block of its own
export const richLine = (text: string): Child[] => inlineNodes(inlineOf(text.replace(/\s+/g, ' ').trim()))
