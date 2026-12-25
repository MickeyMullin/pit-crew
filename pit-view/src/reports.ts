// src/reports.ts
import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

const headLines = 20

export const prReportName = (number: number): string => `PR-${number}.md`

// what ties a report's text to the run that finished with it
export const reportHash = (text: string): string => createHash('sha256').update(text).digest('hex')

// fix-pr's report, one per PR and never a self-review
export const fixReportName = (number: number): string => `FIX-${number}.md`
export const fixReportPattern = /^FIX-\d+\.md$/

// fix-ci's report, one per PR: FIX-CI-<n>.md, which FIX-<n>.md's pattern never matches
export const fixCiReportName = (number: number): string => `FIX-CI-${number}.md`
export const fixCiReportPattern = /^FIX-CI-\d+\.md$/

// review-stack's report, one per stack, named for the PR number of the stack's top layer
export const stackReportPattern = /^STACK-\d+\.md$/
// the top layer a stack report's file name stands for, or null for any other name
export const stackTopOf = (name: string | null): number | null => {
  const top = /^STACK-([1-9]\d*)\.md$/.exec(name ?? '')?.[1]
  return top === undefined ? null : Number(top)
}

// the review commands' branch rule: anything not alphanumeric, - or _ becomes -, runs collapsed
export const branchReportName = (branch: string): string => `${branch.replace(/[^A-Za-z0-9_-]/g, '-').replace(/-{2,}/g, '-')}.md`

// `Reviewed commit: \`<branch>\` @ \`<short-sha>\``; the SHA is the code span after @,
// or failing that the last code span that looks like one
export const parseReviewedCommit = (lines: readonly string[]): string | null => {
  const line = lines.find((text) => /^\s*(?:[*_>#-]+\s*)?Reviewed commit:/.test(text))
  if (line === undefined) return null
  const rest = line.slice(line.indexOf('Reviewed commit:') + 'Reviewed commit:'.length)
  const afterAt = /@\s*`([0-9a-f]{4,40})`/i.exec(rest)
  if (afterAt?.[1] !== undefined) return afterAt[1].toLowerCase()
  const spans = [...rest.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '')
  const sha = spans.reverse().find((span) => /^[0-9a-f]{4,40}$/i.test(span))
  return sha === undefined ? null : sha.toLowerCase()
}

// the branch a report's `Reviewed commit:` line names: the code span right before its @, or null when the line has none
export const parseReviewedBranch = (lines: readonly string[]): string | null => {
  const line = lines.find((text) => /^\s*(?:[*_>#-]+\s*)?Reviewed commit:/.test(text))
  if (line === undefined) return null
  const rest = line.slice(line.indexOf('Reviewed commit:') + 'Reviewed commit:'.length)
  return /`([^`]+)`\s*@/.exec(rest)?.[1] ?? null
}

// review-stack's first line: Reviewed stack: `<stack number>` — `<top branch>` @ `<short tip SHA>` (<N> layers, ...)
export const parseReviewedStack = (lines: readonly string[]): string | null => {
  const line = lines.find((text) => /^\s*(?:[*_>#-]+\s*)?Reviewed stack:/.test(text))
  return line === undefined ? null : /@\s*`([0-9a-f]{4,40})`/i.exec(line)?.[1]?.toLowerCase() ?? null
}

// reads at most the first 20 lines and closes the file
export const readHead = async (file: string, count = headLines): Promise<string[]> => {
  const stream = createReadStream(file, { encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  const head: string[] = []
  try {
    for await (const line of lines) {
      head.push(line)
      if (head.length >= count) break
    }
  } finally {
    lines.close()
    stream.destroy()
  }
  return head
}

// the file names in reportsDir; a missing folder means no reports
export const listReports = async (dir: string): Promise<Set<string>> => {
  try {
    return new Set((await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return new Set()
    throw error
  }
}

// the report files a PR's Reports and the Reports page list (section 8 of DESIGN.md, Drawer, and section 10, Report storage)

export type ReportVerdict = 'changesRequested' | 'clean'

export type ReportListing = {
  name: string
  // the PR it is listed for: the one its name gives, which for a stack's report is the top layer, or the layer it was asked for
  number: number
  // a review's report (PR-<n>.md and its drafts, and a stack's STACK-<top>.md), or fix-pr's (FIX-<n>.md) or fix-ci's (FIX-CI-<n>.md), both of which are a fix's
  kind: 'review' | 'fix'
  // a tandem draft's suffix, the reviewer's id: codex in PR-101-codex.md; null for a final report
  draft: string | null
  // with its milliseconds, cut as the stored reports' times are, so the two compare as text
  modifiedAt: string
  // as the report writes it (short): a review's `Reviewed commit:` SHA, a stack review's tip from its `Reviewed stack:` line, a fix's head from its `PR:`
  // line; null when it has none
  sha: string | null
  // null for a fix report
  verdict: ReportVerdict | null
  // reportHash of the whole text, which says whether the text is stored already; null for a file over hashedReportBytes or one that could not be read
  hash: string | null
}

// fix-pr's and fix-ci's first line: PR: #<number> `<branch>` @ `<short head SHA>`
export const parseFixHead = (lines: readonly string[]): string | null => {
  const line = lines.find((text) => /^\s*PR:\s*#\d+/.test(text))
  if (line === undefined) return null
  const sha = /@\s*`([0-9a-f]{4,40})`/i.exec(line)?.[1]
  return sha === undefined ? null : sha.toLowerCase()
}

// how much of a report is read to tell its verdict: the summary index is at the top
const verdictBytes = 256 * 1024
// a file over this is read only as far as its verdict; a stored report is never larger (maxStoredReportBytes in src/reportstore.ts)
const hashedReportBytes = 2 * 1024 * 1024

// the review prompts' own format: the summary index lists `- **P1**` bullets and each finding
// opens with `**[P1] title**`; any P0, P1 or P2 means changes requested, P3 only or
// "No actionable findings." means clean, and a file in neither form says nothing
export const parseVerdict = (text: string): ReportVerdict | null => {
  const found = new Set<string>()
  for (const line of text.split('\n')) {
    const priority = /^\s*\*\*\[(P[0-3])\]/.exec(line)?.[1] ?? /^\s*[-*]\s+\*\*(P[0-3])\*\*\s*$/.exec(line)?.[1]
    if (priority !== undefined) found.add(priority)
  }
  if (['P0', 'P1', 'P2'].some((priority) => found.has(priority))) return 'changesRequested'
  if (found.has('P3') || /^\s*No actionable findings\./m.test(text)) return 'clean'
  return null
}

// the PR and the draft's suffix a report's file name stands for: PR-<n>.md, PR-<n>-<suffix>.md, FIX-<n>.md, FIX-CI-<n>.md, and STACK-<top>.md; PR-1010.md is not PR 101's. Only a name the report endpoint would accept, so every listed report can be opened
const partsOf = (name: string): Pick<ReportListing, 'number' | 'kind' | 'draft'> | null => {
  if (!isReportName(name)) return null
  const fix = /^FIX-(?:CI-)?([1-9]\d*)\.md$/.exec(name)
  if (fix !== null) return { number: Number(fix[1]), kind: 'fix', draft: null }
  const top = stackTopOf(name)
  if (top !== null) return { number: top, kind: 'review', draft: null }
  const review = /^PR-([1-9]\d*)(?:-(.+))?\.md$/.exec(name)
  return review === null ? null : { number: Number(review[1]), kind: 'review', draft: review[2] ?? null }
}

type FileFacts = Pick<ReportListing, 'sha' | 'verdict' | 'hash'>

// how many files are read at once, so a folder of hundreds never runs out of file descriptors
const readsAtOnce = 24

// a file's first bytes, whole when it is no larger; a multi-byte character cut at the end shows as a replacement
const readFacts = async (path: string, name: string, kind: ReportListing['kind'], size: number): Promise<FileFacts> => {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const whole = size <= hashedReportBytes
    const buffer = Buffer.alloc(whole ? size : verdictBytes)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    const head = text.split('\n').slice(0, headLines)
    return {
      sha: kind === 'fix' ? parseFixHead(head) : stackTopOf(name) === null ? parseReviewedCommit(head) : parseReviewedStack(head),
      verdict: kind === 'fix' ? null : parseVerdict(text.slice(0, verdictBytes)),
      hash: whole ? reportHash(text) : null,
    }
  } finally {
    await handle.close()
  }
}

// the reports folder as the viewer lists it. A file's facts are kept while its size and modified time are unchanged, so a page that asks again every half minute reads only what changed
export type ReportFolder = {
  // the report files directly in dir, newest first, every PR's or one's. A stack's report is one PR's only when stackTop, the top layer of that PR's stack, names it, and it is then listed for that PR, whichever layer it is; a missing folder has none, and one that cannot be listed throws. Only regular files are listed, so a symlink never leads out of it. A file that cannot be read is listed with no commit, verdict, or hash, so it is never silently left out
  list: (dir: string, number?: number, stackTop?: number | null) => Promise<ReportListing[]>
}

export const openReportFolder = (): ReportFolder => {
  let folder = ''
  let known = new Map<string, { size: number, mtimeMs: number, facts: FileFacts }>()

  const listOne = async (dir: string, name: string): Promise<ReportListing | null> => {
    const parts = partsOf(name)
    if (parts === null) return null
    const path = join(dir, name)
    try {
      const { size, mtimeMs } = await lstat(path)
      const held = known.get(name)
      let facts = held !== undefined && held.size === size && held.mtimeMs === mtimeMs ? held.facts : null
      if (facts === null) {
        try {
          facts = await readFacts(path, name, parts.kind, size)
          if (folder === dir) known.set(name, { size, mtimeMs, facts })
        } catch (error) {
          if (absent(error)) return null
          facts = { sha: null, verdict: null, hash: null }
        }
      }
      return { name, ...parts, modifiedAt: new Date(mtimeMs).toISOString(), ...facts }
    } catch (error) {
      // removed between the listing and the look
      if (absent(error)) return null
      throw error
    }
  }

  return {
    list: async (dir, number, stackTop = null) => {
      if (folder !== dir) {
        folder = dir
        known = new Map()
      }
      const files = await listReports(dir)
      for (const name of known.keys()) if (folder === dir && !files.has(name)) known.delete(name)
      const wanted = (name: string): boolean => {
        const parts = partsOf(name)
        if (parts === null) return false
        if (number === undefined) return true
        const top = stackTopOf(name)
        return top === null ? parts.number === number : top === stackTop
      }
      const names = [...files].filter(wanted)
      const listed: (ReportListing | null)[] = []
      for (let at = 0; at < names.length; at += readsAtOnce) listed.push(...await Promise.all(names.slice(at, at + readsAtOnce).map((name) => listOne(dir, name))))
      return listed.filter((entry) => entry !== null).map((entry) => number === undefined ? entry : { ...entry, number }).sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.name.localeCompare(b.name))
    },
  }
}

export const reportNamePattern = /^PR-\d+[A-Za-z0-9._-]*\.md$/
export const isReportName = (name: string): boolean => [reportNamePattern, fixReportPattern, fixCiReportPattern, stackReportPattern].some((pattern) => pattern.test(name)) && !name.includes('..')
export const maxReportBytes = 1024 * 1024

export type ReportReadErrorCode = 'badName' | 'notFound' | 'tooLarge' | 'changed'

export class ReportReadError extends Error {
  override name = 'ReportReadError'
  code: ReportReadErrorCode
  constructor (code: ReportReadErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

export type ReportFile = { name: string, modifiedAt: string, raw: string }

// how many times one report is read before a file that will not hold still is refused, the wait after a
// read that saw a change, and how long a file must go unmodified before one unchanged read is trusted
export const reportReadAttempts = 4
const reportRereadPauseMs = 50
export const reportSettledMs = 500

// what readReport waits with between reads, the clock it judges a file's age by, and a hook that runs
// after each read's first look at the file and before its bytes are read; tests rewrite the file there,
// and the server passes none of them
export type ReportReadSeams = {
  pause?: (ms: number) => Promise<unknown>
  now?: () => number
  beforeBytes?: (attempt: number) => Promise<void>
}

const absent = (error: unknown): boolean => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')

// one report's text. The name must be a report's, and the file it resolves to (symlinks followed)
// must be a regular file directly inside the folder reportsDir resolves to; anything else is not found.
// A file rewritten in place (truncated, then written) could come back partial, so a read is kept only
// when the file's size and modified time were the same before and after it, every byte it held came
// back, and either the file had gone reportSettledMs unmodified or an earlier unchanged read found the
// same size and modified time; a writer that has written part of a report and paused is caught by the
// second read. A read that saw a change is retried after a short pause, a fresh one after the file has had
// time to settle, and after reportReadAttempts reads the file is refused as changed
export const readReport = async (dir: string, name: string, limit = maxReportBytes, seams: ReportReadSeams = {}): Promise<ReportFile> => {
  if (!isReportName(name)) throw new ReportReadError('badName', 'a report is named like PR-101.md, FIX-101.md, FIX-CI-101.md, or STACK-101.md')
  let root: string
  let path: string
  try {
    root = await realpath(dir)
    path = await realpath(join(root, name))
  } catch (error) {
    if (absent(error)) throw new ReportReadError('notFound', `no report named ${name}`)
    throw error
  }
  if (dirname(path) !== root) throw new ReportReadError('notFound', `no report named ${name}`)
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, 'r')
  } catch (error) {
    if (absent(error)) throw new ReportReadError('notFound', `no report named ${name}`)
    throw error
  }
  const pause = seams.pause ?? sleep
  const now = seams.now ?? Date.now
  let wait = 0
  let previous: { size: number, mtimeMs: number } | null = null
  try {
    for (let attempt = 0; attempt < reportReadAttempts; attempt += 1) {
      if (attempt > 0) await pause(wait)
      // the size is read from the open file, so what is checked is what is read
      const before = await handle.stat()
      if (!before.isFile()) throw new ReportReadError('notFound', `no report named ${name}`)
      if (before.size > limit) throw new ReportReadError('tooLarge', `${name} is larger than ${Math.floor(limit / 1024)} KB`)
      await seams.beforeBytes?.(attempt)
      const size = before.size
      const buffer = Buffer.alloc(size)
      let filled = 0
      while (filled < size) {
        const { bytesRead } = await handle.read(buffer, filled, size - filled, filled)
        if (bytesRead === 0) break
        filled += bytesRead
      }
      const after = await handle.stat()
      if (filled !== size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        wait = reportRereadPauseMs
        continue
      }
      const quiet = now() - before.mtimeMs
      const confirmed = previous !== null && previous.size === size && previous.mtimeMs === before.mtimeMs
      if (quiet >= reportSettledMs || confirmed) {
        return { name, modifiedAt: before.mtime.toISOString(), raw: buffer.toString('utf8') }
      }
      // fresh: read again once it has gone unmodified for the settled time, and never wait longer than
      // that, so a modified time in the future costs one wait and not an endless one
      wait = Math.min(reportSettledMs, Math.max(reportRereadPauseMs, Math.ceil(reportSettledMs - quiet)))
      previous = { size, mtimeMs: before.mtimeMs }
    }
    throw new ReportReadError('changed', `${name} kept changing while it was being read (${reportReadAttempts} reads); try again once whatever is writing it has finished`)
  } finally {
    await handle.close()
  }
}
