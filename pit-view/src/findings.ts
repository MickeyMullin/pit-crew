// src/findings.ts
import type { Finding, Priority } from './launcher.ts'

// a review's findings as data (section 8 of DESIGN.md, Machine-readable call and response, Structured findings): every review-pr run, a single run and each part of a review in tandem alike, lists its findings in result.json, and Pit View renders the report's or the draft's ## Findings section from that list. The prose is never read for findings; it is only scanned for lines that look like a finding the list leaves out, which Pit View flags for the owner and acts on in no other way

// a finding with the fields only a structured one carries: the file it is chiefly about (null for one about the PR as a whole), the first line it cites there (null when it cites none), and its explanation in Markdown, as it stands under its heading
export type StructuredFinding = Finding & { file: string | null, line: number | null, body: string }

const priorities: readonly Priority[] = ['P0', 'P1', 'P2', 'P3']

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// why one entry of a findings list is not a structured finding, or null when it is: a priority, a title, its files, a file that is a path or null, a line that is a whole number from 1 or null (and null when the file is), and a body with text in it
const findingProblem = (value: unknown, index: number): string | null => {
  const at = `findings[${index}]`
  if (!isObject(value)) return `${at} is not an object`
  if (!priorities.includes(value.priority as Priority)) return `${at}.priority must be P0, P1, P2, or P3`
  if (typeof value.summary !== 'string' || value.summary.trim() === '') return `${at}.summary must be its title`
  if (!Array.isArray(value.files) || !value.files.every((file) => typeof file === 'string')) return `${at}.files must be a list of paths`
  if (!('file' in value) || (value.file !== null && (typeof value.file !== 'string' || value.file.trim() === ''))) return `${at}.file must be a path, or null for a finding about the PR as a whole`
  if (!('line' in value) || (value.line !== null && (!Number.isInteger(value.line) || (value.line as number) < 1))) return `${at}.line must be a line number from 1, or null`
  if (value.file === null && value.line !== null) return `${at}.line must be null when its file is`
  if (typeof value.body !== 'string' || value.body.trim() === '') return `${at}.body must hold the finding's explanation`
  return null
}

// why a result's findings are not a list of structured findings, or null when they are: a review-pr run's result.json must list its findings, [] when it found none, each with its file, line, and body. A result with no findings key at all is no list, never a review with no findings
export const structuredFindingsProblem = (findings: unknown): string | null => {
  if (findings === undefined) return 'it has no findings list: a review lists its findings in result.json, [] when it found none'
  if (!Array.isArray(findings)) return 'its findings are not a list'
  for (const [index, finding] of findings.entries()) {
    const problem = findingProblem(finding, index)
    if (problem !== null) return `${problem}; each finding is { priority, summary, files, file, line, body }`
  }
  return null
}

// the verdict a findings list gives, whatever a result or a report says: changesRequested with any P0, P1, or P2, clean otherwise. A review-pr run's verdict and the form it posts in follow from it (section 8 of DESIGN.md, Structured findings)
export const listVerdict = (findings: readonly Pick<Finding, 'priority'>[]): 'changesRequested' | 'clean' => findings.some((found) => found.priority !== 'P3') ? 'changesRequested' : 'clean'

export const isStructured = (findings: unknown): findings is StructuredFinding[] => structuredFindingsProblem(findings) === null

// rendering

// a title as a heading carries it: on one line, its whitespace collapsed, and its asterisks escaped, so no title can close the heading's bold early
const headingTitle = (summary: string): string => summary.replace(/\s+/g, ' ').trim().replace(/\*/g, '\\*')

// a body as the rendered section carries it: trimmed, its line endings made \n, a level-one or level-two heading in it made level three and a rule in it dropped, so nothing in a body can end the ## Findings section it stands in or begin the closing notes
const bodyText = (body: string): string => body.replace(/\r\n?/g, '\n').trim().split('\n').flatMap((line) => {
  const read = markerLine(line)
  if (ruleLine.test(read)) return []
  return [/^#{1,2}(?:\s|$)/.test(read) ? `### ${read.replace(/^#{1,2}\s*/, '')}` : line]
}).join('\n')

// one finding as the ## Findings section shows it: its heading, **[P1] Title**, alone on its line, and its body below it
export const renderFinding = (finding: Pick<StructuredFinding, 'priority' | 'summary' | 'body'>): string => `**[${finding.priority}] ${headingTitle(finding.summary)}**\n\n${bodyText(finding.body)}\n`

// the ## Findings section's text, its heading excluded: every finding in the list's order, or the format's sentence for a review with none
export const renderFindings = (findings: readonly Pick<StructuredFinding, 'priority' | 'summary' | 'body'>[]): string => findings.length === 0 ? 'No actionable findings.\n' : findings.map(renderFinding).join('\n')

// where a report's or a draft's closing notes begin when no rule sets them off: their first bullet, the merge recommendation
const closingStart = /^(?:[-*+]\s+)?(?:\*\*)?merge recommendation/i

// a report's or a draft's text with its ## Findings section rendered from the list: the section, from its heading to the rule the closing notes follow or the next ## heading, is replaced by the list's rendering, and anything the reviewer wrote there is not kept, save closing notes it left with no rule before them (from their merge recommendation on), which keep their place behind a rule. A section that runs to the end of the text always ends with a rule, so the rendering never runs into what follows it. A text with no ## Findings section gains one after its ## Summary section, or at its end. Rendering a text that already holds the list's rendering changes nothing
export const withRenderedFindings = (text: string, findings: readonly Pick<StructuredFinding, 'priority' | 'summary' | 'body'>[]): string => {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const read = lines.map(markerLine)
  const section = ['## Findings', '', ...renderFindings(findings).split('\n')]
  // the index of the first line at or after from that is a ## heading or a rule, or the text's length when none is
  const boundary = (from: number): number => {
    let at = from
    while (at < lines.length && !read[at]!.startsWith('## ') && !ruleLine.test(read[at]!)) at += 1
    return at
  }
  const heading = read.findIndex((line) => findingsHeading.test(line))
  if (heading >= 0) {
    const end = boundary(heading + 1)
    // Closing notes can precede a later heading or rule. Preserve them before that boundary, not only when Findings reaches EOF.
    const notes = read.findIndex((line, at) => at > heading && closingStart.test(line) && at < end)
    if (notes >= 0) return [...lines.slice(0, heading), ...section, '---', '', ...lines.slice(notes, end), ...lines.slice(end)].join('\n')
    if (end < lines.length) return [...lines.slice(0, heading), ...section, ...lines.slice(end)].join('\n')
    return [...lines.slice(0, heading), ...section, '---', ''].join('\n')
  }
  const summary = read.findIndex((line) => /^## Summary(?![\p{L}\p{N}_])/u.test(line))
  const after = summary < 0 ? lines.length : boundary(summary + 1)
  if (after < lines.length) return [...lines.slice(0, after), ...section, ...lines.slice(after)].join('\n')
  const kept = lines.at(-1) === '' ? lines : [...lines, '']
  return [...kept, ...section, '---', ''].join('\n')
}

// the prose scan: a heuristic that reads a draft's or a report's own text for lines that look like a finding, never to take a finding from them

// a draft's or a report's line as the scan reads it, the one normalization applied to each line before any reading of it: Unicode NFKC (which folds full-width letters and brackets to ASCII), every format character and every other default-ignorable one (zero-width spaces and joiners, the word joiner, the byte order mark, the soft hyphen, fillers, and the like) removed, every space separator and tab made a plain space, the line trimmed, and any leading blockquote markers removed
export const markerLine = (line: string): string => line.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[\p{Zs}\t]/gu, ' ').trim().replace(/^(?:>\s*)+/, '')

// a rule, as markerLine gives its line, such as the --- the closing notes follow
const ruleLine = /^(?:-{3,}|\*{3,}|_{3,})$/

// a ## Findings heading, as markerLine gives it, in the plural or the singular (## Finding), and the text after it on its line
const findingsHeading = /^## Findings?(?![\p{L}\p{N}_])(.*)$/su

// a ## Findings heading line as the legacy parse and the scan read it: the heading written ## Findings, and any text after it on its line, its leading separators (a colon, a dash, and whitespace) removed, read as the section's first line below it
const findingsHeadingLines = (line: string): string[] => {
  const heading = findingsHeading.exec(line)
  if (heading === null) return [line]
  const rest = heading[1]!.replace(/^[\s:–—-]+/u, '')
  return rest === '' ? ['## Findings'] : ['## Findings', rest]
}

// a raw line's indent, which markerLine trims away: the width of the whitespace before its content once format and default-ignorable characters are removed, counted after its last leading blockquote marker, a tab reaching the next multiple of four
const indentOf = (raw: string): number => {
  const lead = /^[\p{Zs}\t>]*/u.exec(raw.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, ''))![0]
  let width = 0
  for (const char of lead.slice(lead.lastIndexOf('>') + 1)) width = char === '\t' ? width + 4 - (width % 4) : width + 1
  return width
}

// a draft's or a report's lines as markerLine gives them, its ## Findings heading line as findingsHeadingLines gives it, each beside the indent of the raw line it came from
const markerLines = (text: string): Array<{ line: string, indent: number }> => text.split('\n').flatMap((raw) => {
  const indent = indentOf(raw)
  return findingsHeadingLines(markerLine(raw)).map((line) => ({ line, indent }))
})

// the text of a draft's or a report's ## <name> section, up to the next ## heading, or null when it has none
const sectionOf = (text: string, name: string): string | null => {
  const start = text.search(new RegExp(`^## ${name}`, 'm'))
  if (start < 0) return null
  const rest = text.slice(start).replace(new RegExp(`^## ${name}[^\\n]*\\n?`), '')
  const next = rest.search(/^## /m)
  return next < 0 ? rest : rest.slice(0, next)
}

// the format's finding heading, alone on its line: **[P1] Title**
const findingHeading = /^\*\*\[(P[0-3])\]\s+(.+?)\*\*\s*$/

// a line's marker core: the line, as markerLine gives it, with its leading run of everything that is neither a letter nor a digit (Markdown punctuation, list markup, brackets of any script, symbols, and combining marks) and any numbered-list prefix (1. or 1)) removed
const markerCore = (line: string): string => line.replace(/^(?:[^\p{L}\p{N}]|\p{Nd}+[.)])+/u, '')

// a line, as markerLine gives it, up to its last letter or digit, read from the end so a long run of punctuation costs one pass
const upToLastWord = (line: string): string => {
  let end = line.length
  while (end > 0 && !/[\p{L}\p{N}]/u.test(line[end - 1]!)) end -= 1
  return line.slice(0, end)
}

// a priority as a reviewer may write it, in any case: P1, P-1, P 1, Priority 1, or Priority: 1, its digit 0 to 3 captured, and not followed by a letter, a digit, or a hyphen
const priorityToken = 'p(?:riority)?[\\s:-]*([0-3])(?![\\p{L}\\p{N}-])'
const priorityHead = new RegExp(`^${priorityToken}`, 'iu')
// such a priority in square brackets or parentheses, anywhere in a line: [P1], (P1), or [Priority 1]
const bracketedPriority = new RegExp(`[[(]\\s*${priorityToken}\\s*[\\])]`, 'iu')

// the priority a line marks a finding with, and the title the line gives it: a line, as markerLine gives it, whose marker core opens with a priority (priorityToken: P0 to P3, P-1, P 1, Priority 1, or Priority: 1, in any case), whatever the rest of it looks like, or one that ends, once its trailing punctuation is removed, with P0 to P3 set off from the title before it by punctuation (**Title** (P1), Title: P1), or one that holds a bracketed priority anywhere ([P1] or (P1), so Note: **[P1] Title** and <b>[P1]</b> Title are markers, their title the line without it); null for any other line, so a priority named in a sentence without brackets ("this is not a P1", "it rises to P1.") marks nothing
export const markerOf = (line: string): { priority: Priority, title: string } | null => {
  const core = markerCore(line)
  const head = priorityHead.exec(core)
  if (head !== null) return { priority: `P${head[1]}` as Priority, title: core.slice(head[0].length) }
  const tail = upToLastWord(line)
  const end = /p([0-3])$/i.exec(tail.slice(-2))
  const before = tail.slice(0, -2).trimEnd()
  if (end !== null && before !== '' && !/[\p{L}\p{N}]/u.test(before.at(-1)!) && !/[\p{L}\p{N}]/u.test(tail.at(-3) ?? '')) return { priority: `P${end[1]}` as Priority, title: before }
  const bracketed = bracketedPriority.exec(line)
  if (bracketed === null) return null
  return { priority: `P${bracketed[1]}` as Priority, title: `${line.slice(0, bracketed.index)} ${line.slice(bracketed.index + bracketed[0].length)}` }
}

export type HeadingFinding = { priority: Priority, summary: string }

// the legacy parse, for a report written before findings were data and for nothing written since: the **[P1] Title** headings of its ## Findings section, each line read as markerLine gives it, in order, up to the next ## heading
export const legacyFindings = (text: string): HeadingFinding[] => {
  const section = sectionOf(markerLines(text).map(({ line }) => line).join('\n'), 'Findings')
  if (section === null) return []
  return section.split('\n').flatMap((line) => {
    const match = findingHeading.exec(line)
    return match === null ? [] : [{ priority: match[1] as Priority, summary: match[2]!.trim().replace(/\\\*/g, '*') }]
  })
}

// a line, as markerLine gives it, that only labels a priority, as the Summary's groups do (- **P1**, or - **Priority 1**): not a Markdown heading, and nothing but punctuation after its priority, no title of a finding
const priorityLabel = (line: string): boolean => !line.startsWith('#') && /^p(?:riority)?[\s:-]*[0-3][^\p{L}\p{N}]*$/iu.test(markerCore(line))

// a title as the scan compares it: escapes and Markdown punctuation dropped, the separators at either end dropped, and its whitespace collapsed, in any case
const markerKey = (text: string): string => text.replace(/\\(?=[*_`])/g, '').replace(/[*_#`[\]()<>~|]/g, ' ').replace(/^[\s:.–—-]+|[\s:.–—-]+$/g, '').replace(/\s+/g, ' ').trim().toLowerCase()

// the indexes of a section's lines, its heading excluded, up to the next ## heading: the first section of that name
const sectionLines = (lines: readonly string[], name: string): Set<number> => {
  const start = lines.findIndex((line) => line.startsWith(`## ${name}`))
  const inside = new Set<number>()
  if (start < 0) return inside
  for (let at = start + 1; at < lines.length && !lines[at]!.startsWith('## '); at += 1) inside.add(at)
  return inside
}

// the indexes of the closing notes' Previous findings bullet and of every line nested under it, which cite an earlier review's findings, not this one's: a list item (-, *, +, or 1. or 1)), as markerLine gives it, whose marker core begins with Previous findings, in any case, and each line after it indented deeper than it, blank lines included, up to the first other line that begins with # (a heading), is a rule, or is no deeper than the bullet
const citedLines = (lines: ReadonlyArray<{ line: string, indent: number }>): Set<number> => {
  const cited = new Set<number>()
  for (let at = 0; at < lines.length; at += 1) {
    const bullet = lines[at]!
    if (!/^(?:[-*+]|\p{Nd}+[.)])(?:\s|$)/u.test(bullet.line) || !/^previous findings(?![\p{L}\p{N}])/iu.test(markerCore(bullet.line))) continue
    cited.add(at)
    while (at + 1 < lines.length) {
      const { line, indent } = lines[at + 1]!
      if (line !== '' && (line.startsWith('#') || ruleLine.test(line) || indent <= bullet.indent)) break
      at += 1
      cited.add(at)
    }
  }
  return cited
}

const clip = (text: string, length = 120): string => text.length > length ? `${text.slice(0, length)}…` : text

// the lines of a reviewer's own text that appear to state a finding the list does not hold (section 8 of DESIGN.md, Structured findings, Prose that states a finding): every line, in any section and in a fenced block alike, that marks a finding (markerOf), other than a Summary's priority label and the closing notes' Previous findings bullet and the lines nested under it, whose title, once its priority is removed, is not the title of a listed finding at that priority. Each comes once, clipped, in the text's order. A heuristic: it may miss a finding stated in a sentence and may flag a line that is none, so it decides nothing and only informs the owner
export const unlistedFindings = (text: string, findings: readonly Pick<Finding, 'priority' | 'summary'>[]): string[] => {
  const entries = markerLines(text)
  const lines = entries.map(({ line }) => line)
  const cited = citedLines(entries)
  const summary = sectionLines(lines, 'Summary')
  const listed = new Set(findings.map((found) => `${found.priority} ${markerKey(found.summary)}`))
  const flagged: string[] = []
  for (const [at, line] of lines.entries()) {
    if (cited.has(at) || (summary.has(at) && priorityLabel(line))) continue
    const marker = markerOf(line)
    if (marker === null || listed.has(`${marker.priority} ${markerKey(marker.title)}`)) continue
    const shown = clip(line)
    if (!flagged.includes(shown)) flagged.push(shown)
  }
  return flagged
}

// the words a flag carries into the log and a notification
export const unlistedWords = (who: string, lines: readonly string[]): string => `${who}'s prose appears to state ${lines.length === 1 ? 'a finding' : `${lines.length} findings`} its findings list does not hold, which Pit View ignored: ${lines.map((line) => `"${line}"`).join(', ')}`
