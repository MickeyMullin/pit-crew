// src/sessionlines.ts
// what the Sessions tab and the session lines show of a session beyond its row (section 14 of DESIGN.md, The Sessions tab and session lines): its last line, read from the end of its own file or Hermes's database when asked and kept while the file is unchanged; where it started, in words; the command that resumes it; and the work item it belongs to. Nothing here writes to an agent's files, and nothing asks GitHub
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { shellPath, shellWord } from './launcher.ts'
import { systemScanIo } from './sessions.ts'
import type { Provider, SessionOrigin, SessionView } from './sessions.ts'
import type { Stage, WorkItemView } from './work.ts'

// the last thing a session's agent said, as one line, and when it said it (null when its record carries no time)
export type LastLine = { text: string, at: string | null }

// the work item a session belongs to, as the Sessions tab shows it
export type SessionWorkItem = { id: number, title: string, ticketKey: string | null, stage: Stage, stageLabel: string }

// a session as GET /api/sessions answers it: its row, and what this module adds
export type SessionListing = SessionView & { startedIn: string, resume: string | null, workItem: SessionWorkItem | null, lastLine: LastLine | null, heldPrs: HeldPr[] }

// one of a session's PRs that Pit View holds details of, so a drawer can open on it
export type HeldPr = { number: number, title: string }

// the owning session of a work item or a PR, as its card, page, and drawer show it
export type OwningSession = { key: string, provider: Provider, title: string | null, startedIn: string, lastAt: string | null, lastLine: LastLine | null }

// the longest line shown; a longer one is cut and ends with an ellipsis
export const lineLimit = 200
// how far from the end of a session file the first look reaches, and how far any look may reach
const firstWindow = 256 << 10
const maxWindow = 4 << 20
// how many of a Hermes session's newest assistant messages are looked through for one with a line
const hermesLookback = 20

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value : null

// one line of Markdown as plain words: a heading's, a list item's, or a quote's marker dropped, emphasis and code marks dropped, and runs of space made one
const plainLine = (line: string): string => line
  .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/, '')
  .replace(/\*\*|__|`/g, '')
  .replace(/\s+/g, ' ')
  .trim()

// the home folder in a line written as ~, as every path Pit View answers is
export const tildeText = (text: string, home: string): string => {
  if (home === '') return text
  let out = ''
  let rest = text
  for (;;) {
    const at = rest.indexOf(home)
    if (at < 0) return out + rest
    // the home folder itself or a path in it, never a longer name that starts with it; a period that ends a sentence ends the name
    const next = rest[at + home.length] ?? ''
    const longer = /[\w-]/.test(next) || (next === '.' && /\w/.test(rest[at + home.length + 1] ?? ''))
    out += rest.slice(0, at) + (longer ? home : '~')
    rest = rest.slice(at + home.length)
  }
}

// the last line of a message that has any words, as plain words with the home folder written as ~, then cut to lineLimit characters, so a long path never keeps the home folder whole by being cut inside it; null when no line has any
export const lastLineOf = (message: string, home = ''): string | null => {
  const lines = message.split(/\r?\n/).map(plainLine).filter((line) => line !== '')
  const last = lines.at(-1)
  if (last === undefined) return null
  const chars = [...tildeText(last, home)]
  return chars.length > lineLimit ? `${chars.slice(0, lineLimit - 1).join('')}…` : chars.join('')
}

// the words of a content list: each text part of the given kind, in order
const contentText = (content: unknown, kind: string): string | null => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts = content.filter((part) => isRecord(part) && part.type === kind && typeof part.text === 'string').map((part) => (part as { text: string }).text)
  return parts.length === 0 ? null : parts.join('\n')
}

// what the agent said in one record of its session file, or null for any other record: a Claude assistant message's text parts (never a side chain's), or a Codex response item that is an assistant message's output text
export const messageOfRecord = (provider: Provider, record: Record<string, unknown>): { text: string, at: string | null } | null => {
  if (provider === 'claude') {
    if (record.type !== 'assistant' || record.isSidechain === true || !isRecord(record.message)) return null
    const said = contentText(record.message.content, 'text')
    return said === null ? null : { text: said, at: text(record.timestamp) }
  }
  if (provider === 'codex') {
    const payload = record.payload
    if (record.type !== 'response_item' || !isRecord(payload) || payload.type !== 'message' || payload.role !== 'assistant') return null
    const said = contentText(payload.content, 'output_text')
    return said === null ? null : { text: said, at: text(record.timestamp) }
  }
  return null
}

const parse = (line: string): Record<string, unknown> | null => {
  try {
    const value = JSON.parse(line) as unknown
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

// the file system and Hermes's databases as the lines read them; tests count the bytes read through it
export type LineIo = {
  // up to length bytes of a session file from position
  read: (path: string, position: number, length: number) => Promise<Buffer>
  // a Hermes session's newest assistant messages, newest first, from its state.db opened read only; null when it cannot be read
  hermes: (path: string, sessionId: string, limit: number) => { content: string, at: string | null }[] | null
}

const readHermesMessages = (path: string, sessionId: string, limit: number): { content: string, at: string | null }[] | null => {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const present = new Set(db.prepare('PRAGMA table_info(messages)').all().map((column) => String(column.name)))
    if (!present.has('session_id') || !present.has('role') || !present.has('content')) return null
    const at = present.has('timestamp') ? 'timestamp' : 'NULL'
    return db.prepare(`SELECT content, ${at} AS at FROM messages WHERE session_id = ? AND role = 'assistant' AND content IS NOT NULL AND trim(content) != '' ORDER BY rowid DESC LIMIT ?`).all(sessionId, limit).map((row) => ({
      content: String(row.content),
      // Hermes keeps seconds since the epoch, as REAL
      at: typeof row.at === 'number' && Number.isFinite(row.at) ? new Date(row.at * 1000).toISOString() : null,
    }))
  } catch {
    return null
  } finally {
    db?.close()
  }
}

export const systemLineIo: LineIo = { read: systemScanIo.read, hermes: readHermesMessages }

// the last line of a Claude or Codex session file, read backward from its end: the last 256 KB first, then four times as far each time no message with a line is found, to at most 4 MB. A line cut by the start of a window, and a line still being written, are not read
export const readLastLine = async (io: LineIo, provider: Provider, path: string, size: number, home = ''): Promise<LastLine | null> => {
  let window = firstWindow
  for (;;) {
    const start = Math.max(0, size - window)
    const lines = (await io.read(path, start, size - start)).toString('utf8').split('\n')
    if (start > 0) lines.shift()
    for (let index = lines.length - 1; index >= 0; index--) {
      const record = parse(lines[index] ?? '')
      const said = record === null ? null : messageOfRecord(provider, record)
      const line = said === null ? null : lastLineOf(said.text, home)
      if (line !== null && said !== null) return { text: line, at: said.at }
    }
    if (start === 0 || window >= maxWindow) return null
    window = Math.min(maxWindow, window * 4)
  }
}

// a path the session view writes with ~, whole again
const homePath = (path: string, home: string): string => path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path

export type SessionLines = {
  // the session's last line, read when its file changed since the last read, else as last read
  lineOf: (session: SessionView) => Promise<LastLine | null>
}

// a read that failed, as opposed to one that found no message: it is not kept, so the next ask reads again
class LineReadError extends Error {
  override name = 'LineReadError'
}


// the last lines, each kept with what its file was when read (path, size, and the session's last activity), so an unchanged session is never read again and a session asked for twice at once is read once. A read that failed is dropped once it ends, so a passing failure does not stick
export const createSessionLines = ({ home, io = systemLineIo }: { home: string, io?: LineIo }): SessionLines => {
  const kept = new Map<string, { signature: string, line: Promise<LastLine | null> }>()
  const read = async (session: SessionView, path: string): Promise<LastLine | null> => {
    if (session.provider === 'hermes') {
      const messages = io.hermes(path, session.sessionId, hermesLookback)
      if (messages === null) throw new LineReadError(`${path} cannot be read`)
      for (const message of messages) {
        const line = lastLineOf(message.content, home)
        if (line !== null) return { text: line, at: message.at }
      }
      return null
    }
    return readLastLine(io, session.provider, path, session.file?.size ?? 0, home)
  }
  return {
    lineOf: (session) => {
      if (session.file === null) return Promise.resolve(null)
      const path = homePath(session.file.path, home)
      const signature = `${path}\n${session.file.size ?? ''}\n${session.lastAt ?? ''}`
      const found = kept.get(session.key)
      if (found !== undefined && found.signature === signature) return found.line
      const entry = { signature, line: Promise.resolve<LastLine | null>(null) }
      entry.line = read(session, path).catch(() => {
        if (kept.get(session.key) === entry) kept.delete(session.key)
        return null
      })
      kept.set(session.key, entry)
      return entry.line
    },
  }
}

// where a session started, in words: Pit View for its own runs, else the agent's own word for what started it
export const startedInOf = (session: Pick<SessionView, 'provider' | 'origin' | 'entrypoint'>): string => {
  if (session.origin === 'pitview') return 'Pit View'
  const entry = session.entrypoint
  if (session.provider === 'claude') {
    if (entry === 'claude-desktop') return 'Desktop app'
    if (entry === 'cli') return 'Claude Code'
    if (entry === 'claude-vscode') return 'VS Code'
    if (entry !== null && entry.startsWith('sdk')) return 'Claude SDK'
    return entry === null ? 'Claude' : `Claude (${entry})`
  }
  if (session.provider === 'codex') {
    if (entry === 'codex_exec') return 'Codex exec'
    if (entry === 'codex_cli_rs') return 'Codex CLI'
    return entry === null ? 'Codex' : `Codex (${entry})`
  }
  if (entry === 'desktop' || entry === 'gui') return 'Hermes desktop'
  if (entry === 'cli') return 'Hermes CLI'
  return entry === null ? 'Hermes' : `Hermes (${entry})`
}

// the Hermes profile whose state.db holds the session: a database under ~/.hermes/profiles/<name>/ is that profile's, and ~/.hermes/state.db the default profile's (null)
export const hermesProfileOf = (path: string | null): string | null => /\/\.hermes\/profiles\/([^/]+)\/state\.db$/.exec(path ?? '')?.[1] ?? null

// the command that takes a session up again from where it worked, written with ~. One of Pit View's runs is resumed under its own id, by the command its run recorded when there is one. A session Pit View did not start is forked, never resumed under its own id (the plan's D3), so the original's file is left as it is and two writers never share it: Claude's --fork-session and codex fork. Hermes has no fork, so its sessions are resumed, in the profile their database belongs to
export const resumeOf = (session: Pick<SessionView, 'provider' | 'sessionId' | 'origin' | 'cwd' | 'file'>, runResume: string | null): string => {
  if (session.origin === 'pitview' && runResume !== null && runResume !== '') return runResume
  const cd = session.cwd === null ? '' : `cd ${shellPath(session.cwd)} && `
  const id = shellWord(session.sessionId)
  const fork = session.origin !== 'pitview'
  if (session.provider === 'claude') return `${cd}claude --resume ${id}${fork ? ' --fork-session' : ''}`
  if (session.provider === 'codex') return `${cd}codex ${fork ? 'fork' : 'resume'} ${id}`
  const profile = hermesProfileOf(session.file?.path ?? null)
  return `${cd}hermes ${profile === null ? '' : `-p ${shellWord(profile)} `}chat --resume ${id}`
}

// what a session is linked to a work item by
export type ItemLinks = Pick<WorkItemView, 'id' | 'title' | 'ticketKey' | 'stage' | 'stageLabel' | 'prs' | 'links'>

// whether the session belongs to the work item: linked to it as a session, or linked to one of its PRs (the plan's section 3, Auto-linking)
export const sessionOnItem = (session: Pick<SessionView, 'key' | 'prNumbers'>, item: ItemLinks): boolean =>
  item.links.some((link) => link.kind === 'session' && link.ref === session.key) || item.prs.some((pr) => session.prNumbers.includes(pr.number))

// the work item a session belongs to: the one it is linked to as a session first, else the first whose PR it is linked to, else none
export const workItemOf = (session: Pick<SessionView, 'key' | 'prNumbers'>, items: readonly ItemLinks[]): SessionWorkItem | null => {
  const found = items.find((item) => item.links.some((link) => link.kind === 'session' && link.ref === session.key))
    ?? items.find((item) => item.prs.some((pr) => session.prNumbers.includes(pr.number)))
  return found === undefined ? null : { id: found.id, title: found.title, ticketKey: found.ticketKey, stage: found.stage, stageLabel: found.stageLabel }
}

const lastMs = (session: Pick<SessionView, 'lastAt'>): number => session.lastAt === null ? -Infinity : Date.parse(session.lastAt)

// the session that owns the work: of those that match, the one that was active last
export const newestOf = <T extends Pick<SessionView, 'lastAt'>>(sessions: readonly T[]): T | null =>
  sessions.reduce<T | null>((best, session) => best === null || lastMs(session) > lastMs(best) ? session : best, null)

// how many sessions a page holds unless size says otherwise, and the most it may hold
export const sessionPageSize = 50
export const maxSessionPageSize = 200

// the filters of GET /api/sessions; each one given narrows the list. words are the search's, each in the title, the last line, or the branch. With a page, only that page of the matches is answered, cut from the held list named by list when there is one; without a page, every match
export type SessionFilters = { days?: number, pr?: number, work?: number, unlinked?: boolean, provider?: Provider, origin?: SessionOrigin, words?: string[], page?: number, size?: number, list?: string }

const filterNames: readonly string[] = ['days', 'pr', 'work', 'unlinked', 'provider', 'origin', 'q', 'page', 'size', 'list']
const providers: readonly Provider[] = ['claude', 'codex', 'hermes']
const origins: readonly SessionOrigin[] = ['pitview', 'discovered']

// the query's filters, or why one is not sound: an unknown name or a repeated one is refused, so a misspelled filter never answers the whole list
export const sessionFiltersOf = (query: URLSearchParams): SessionFilters | { error: string } => {
  const names = [...query.keys()]
  const unknown = names.find((name) => !filterNames.includes(name))
  if (unknown !== undefined) return { error: `${unknown} is not a filter; the filters are days, pr, work, unlinked, provider, origin, and q, with page, size, and list` }
  const repeated = names.find((name, index) => names.indexOf(name) !== index)
  if (repeated !== undefined) return { error: `${repeated} is given more than once` }
  const filters: SessionFilters = {}
  const days = query.get('days')
  if (days !== null) {
    if (!/^\d{1,3}$/.test(days) || Number(days) < 1 || Number(days) > 365) return { error: 'days must be a whole number from 1 to 365' }
    filters.days = Number(days)
  }
  const pr = query.get('pr')
  if (pr !== null) {
    if (!/^#?\d{1,9}$/.test(pr) || Number(pr.replace('#', '')) < 1) return { error: 'pr must be a PR number' }
    filters.pr = Number(pr.replace('#', ''))
  }
  const work = query.get('work')
  if (work !== null) {
    if (!/^\d{1,9}$/.test(work) || Number(work) < 1) return { error: 'work must be a work item id' }
    filters.work = Number(work)
  }
  const unlinked = query.get('unlinked')
  if (unlinked !== null) {
    if (unlinked !== 'true' && unlinked !== 'false') return { error: 'unlinked must be true or false' }
    filters.unlinked = unlinked === 'true'
  }
  const provider = providers.find((value) => value === query.get('provider'))
  if (provider !== undefined) filters.provider = provider
  else if (query.has('provider')) return { error: 'provider must be claude, codex, or hermes' }
  const origin = origins.find((value) => value === query.get('origin'))
  if (origin !== undefined) filters.origin = origin
  else if (query.has('origin')) return { error: 'origin must be pitview or discovered' }
  const words = (query.get('q') ?? '').toLowerCase().split(/\s+/).filter((word) => word !== '')
  if (words.length > 0) filters.words = words
  const page = query.get('page')
  const size = query.get('size')
  const list = query.get('list')
  if (page === null) return size !== null ? { error: 'size is given only with page' } : list !== null ? { error: 'list is given only with page' } : filters
  if (!/^[1-9]\d{0,5}$/.test(page)) return { error: 'page must be a whole number from 1 to 999999' }
  if (size !== null && (!/^[1-9]\d{0,2}$/.test(size) || Number(size) > maxSessionPageSize)) return { error: `size must be a whole number from 1 to ${maxSessionPageSize}` }
  if (list !== null && !/^[0-9a-f]{16}$/.test(list)) return { error: 'list must be the list an earlier page answered' }
  if (list !== null) filters.list = list
  filters.page = Number(page)
  filters.size = size === null ? sessionPageSize : Number(size)
  return filters
}

const dayMs = 24 * 60 * 60_000

// a session is unlinked when it has no PR and no work item
export const isUnlinked = (session: Pick<SessionListing, 'prNumbers' | 'workItem'>): boolean => session.prNumbers.length === 0 && session.workItem === null

// the sessions the filters keep, in the order given: active within the last days (a session with no activity recorded is never within them), linked to the PR, on the work item, unlinked or not, of the provider, and started by Pit View or found on disk. The search is searchSessions's, since it reads last lines
export const filterSessions = <T extends SessionView & Pick<SessionListing, 'workItem'>>(sessions: readonly T[], filters: SessionFilters, items: readonly ItemLinks[], nowMs: number): T[] => sessions.filter((session) => {
  if (filters.days !== undefined && !(nowMs - lastMs(session) <= filters.days * dayMs)) return false
  if (filters.pr !== undefined && !session.prNumbers.includes(filters.pr)) return false
  if (filters.work !== undefined) {
    const item = items.find((candidate) => candidate.id === filters.work)
    if (item === undefined || !sessionOnItem(session, item)) return false
  }
  if (filters.unlinked !== undefined && isUnlinked(session) !== filters.unlinked) return false
  if (filters.provider !== undefined && session.provider !== filters.provider) return false
  if (filters.origin !== undefined && session.origin !== filters.origin) return false
  return true
})

// the sessions with every word, already in lowercase, somewhere in their title, last line, or branch, in the order given. It reads the last line of each session given, so the other filters come first
export const searchSessions = async <T extends SessionView>(sessions: readonly T[], words: readonly string[], lines: SessionLines): Promise<T[]> => {
  if (words.length === 0) return [...sessions]
  const matches = await Promise.all(sessions.map(async (session) => {
    const texts = [session.title, session.branch, (await lines.lineOf(session))?.text].map((part) => (part ?? '').toLowerCase())
    return words.every((word) => texts.some((part) => part.includes(word)))
  }))
  return sessions.filter((_, index) => matches[index])
}

// one page of the matches: page is the one answered, the last when the one asked for is past it
export type PageOfSessions<T> = { total: number, page: number, pages: number, size: number, sessions: T[] }

// what GET /api/sessions answers when it is asked for a page; list names the held list the page was cut from
export type SessionListPage = { repo: string, scannedAt: string | null, list: string } & PageOfSessions<SessionListing>

export const pageOfSessions = <T>(sessions: readonly T[], asked: number, size: number): PageOfSessions<T> => {
  const pages = Math.max(1, Math.ceil(sessions.length / size))
  const page = Math.min(asked, pages)
  return { total: sessions.length, page, pages, size, sessions: sessions.slice((page - 1) * size, page * size) }
}

// how many held lists are kept, the one least recently asked for dropped first
export const maxHeldLists = 100

// the matches of a paged read as they stood when it was made: which sessions, in what order. The sessions table keeps only each session's latest activity, so an earlier order cannot be read again from it, and pages cut from a list made anew each time would repeat or skip a row whenever a session became active between them
export type SessionLists = {
  // holds the keys and answers the name to ask for them by, which is the same for the same matches of the same query
  hold: (query: string, keys: readonly string[]) => string
  // the keys held under the name, or null when they are not held, or were held for another query
  find: (name: string, query: string) => readonly string[] | null
}

// the held lists, in memory only: a restart forgets them, and a page asked of a forgotten one is cut from the list as it stands
export const createSessionLists = (limit = maxHeldLists): SessionLists => {
  const held = new Map<string, { query: string, keys: readonly string[] }>()
  // the map's order is the order last asked for
  const keep = (name: string, list: { query: string, keys: readonly string[] }): void => {
    held.delete(name)
    held.set(name, list)
    const oldest = held.keys().next().value
    if (held.size > limit && oldest !== undefined) held.delete(oldest)
  }
  return {
    hold: (query, keys) => {
      const name = createHash('sha256').update(JSON.stringify([query, keys])).digest('hex').slice(0, 16)
      keep(name, { query, keys })
      return name
    },
    find: (name, query) => {
      const list = held.get(name)
      if (list === undefined || list.query !== query) return null
      keep(name, list)
      return list.keys
    },
  }
}

// what a held list was made for: the repository and every filter, but not which page of it was asked for
export const heldQueryOf = (repo: string, { page: _page, size: _size, list: _list, ...filters }: SessionFilters): string => JSON.stringify([repo, filters])

// one session's listing: its row with where it started, its resume command, its work item, its last line, and those of its PRs heldTitle knows
export const listingOf = async (session: SessionView, { items, lines, runResume, heldTitle }: { items: readonly ItemLinks[], lines: SessionLines, runResume: (runId: number) => string | null, heldTitle: (number: number) => string | null }): Promise<SessionListing> => ({
  ...session,
  startedIn: startedInOf(session),
  resume: resumeOf(session, session.runId === null ? null : runResume(session.runId)),
  workItem: workItemOf(session, items),
  lastLine: await lines.lineOf(session),
  heldPrs: session.prNumbers.flatMap((number) => {
    const title = heldTitle(number)
    return title === null ? [] : [{ number, title }]
  }),
})

// a work item's owning session as its card and page show it: the newest of the sessions on it
export const owningSessionOf = async (sessions: readonly SessionView[], item: ItemLinks, lines: SessionLines): Promise<OwningSession | null> => {
  const owner = newestOf(sessions.filter((session) => sessionOnItem(session, item)))
  if (owner === null) return null
  return { key: owner.key, provider: owner.provider, title: owner.title, startedIn: startedInOf(owner), lastAt: owner.lastAt, lastLine: await lines.lineOf(owner) }
}
