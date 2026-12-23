// src/jira.ts
// the direct Jira reader (section 16 of DESIGN.md, The Jira reader): the owner's own Atlassian API token in jira.json beside config.json, read through the guarded open oauth.json uses, and Jira's REST API read with it at every refresh cycle: who the token belongs to, then the tickets assigned to them, written into the work store's tickets table beside the intake's snapshot. It only ever reads: every request it can make is a GET, and nothing here returns the token, logs it, or puts it in a message
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Clock } from './config.ts'
import { readGuarded } from './signin.ts'
import type { GuardedOpen } from './signin.ts'
import { jiraSource, rowStandsAgainstJira } from './tickettime.ts'

export const jiraFileName = 'jira.json'

export const jiraFilePath = (configDir: string): string => join(configDir, jiraFileName)

// what jira.json holds: the site's address (https://<name>.atlassian.net), the account's email, and its API token
export type JiraCredentials = { site: string, email: string, token: string }

// what a read of jira.json finds: credentials, no file (the tab runs on the intake snapshot), or a problem naming the file and never its contents
export type JiraFileRead = { credentials: JiraCredentials } | { missing: true } | { problem: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const controlOrSpace = /[\s\u0000-\u001f\u007f]/

// the site's origin when the address is an https URL with no user, password, path, query, or fragment, else null
export const siteOf = (value: string): string | null => {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || (url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') return null
  return url.origin
}

export const parseJiraFile = (text: string, shown: string): JiraFileRead => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { problem: `${shown} is not valid JSON` }
  }
  const usage = `${shown} must be { "site": "https://<name>.atlassian.net", "email": "...", "token": "..." } and nothing else`
  if (!isRecord(value)) return { problem: usage }
  const { site, email, token, ...rest } = value
  if (Object.keys(rest).length > 0 || typeof site !== 'string' || typeof email !== 'string' || typeof token !== 'string') return { problem: usage }
  const origin = siteOf(site)
  if (origin === null) return { problem: `${shown}: site must be an https address with nothing after the host, such as https://example.atlassian.net` }
  const trimmedEmail = email.trim()
  if (trimmedEmail === '' || trimmedEmail.length > 254 || controlOrSpace.test(trimmedEmail)) return { problem: `${shown}: email must be the Atlassian account's email address` }
  const trimmedToken = token.trim()
  if (trimmedToken === '' || trimmedToken.length > 1000 || controlOrSpace.test(trimmedToken)) return { problem: `${shown}: token must be the account's API token, with no spaces` }
  return { credentials: { site: origin, email: trimmedEmail, token: trimmedToken } }
}

// reads jira.json only when it is the owner's own plain file of mode 0600 or stricter (src/signin.ts, readGuarded); never throws
export const readJiraFile = async (path: string, shown: string, opener?: GuardedOpen): Promise<JiraFileRead> => {
  const read = await readGuarded(path, shown, opener)
  if ('missing' in read || 'problem' in read) return read
  return parseJiraFile(read.text, shown)
}

// the one kind of request the reader makes: its method is GET, always, so no request that writes to Jira can be made through it
export type JiraRequest = { method: 'GET', headers: Record<string, string>, signal: AbortSignal }
export type JiraFetch = (url: string, init: JiraRequest) => Promise<{ status: number, ok: boolean, text: () => Promise<string> }>

export const jiraTimeoutMs = 15_000
// the tickets one read takes at most: pages of 100, ten of them
export const jiraPageSize = 100
export const jiraMaxPages = 10
// the viewer's tickets: every one assigned to them that is not done, and the done ones changed in the last 30 days, so a ticket done while its PR is still open is seen
export const jiraQuery = 'assignee = currentUser() AND (statusCategory != Done OR updated >= -30d) ORDER BY updated DESC'
export const jiraFields = 'summary,status,assignee,parent,updated'

// who the token belongs to, as Jira's /myself answers
export type JiraAccount = { accountId: string | null, displayName: string | null, email: string | null }

// a ticket as the reader writes it to the tickets table
export type JiraTicket = { key: string, summary: string | null, status: string | null, statusCategory: string | null, assignee: string | null, parent: string | null, url: string, updated: string | null }

// what the reader last did: off (no jira.json, so the tab runs on the intake snapshot), unread (jira.json is there and has not been read with yet), ok, or failed (the file could not be used, or Jira could not be read)
export type JiraState = {
  state: 'off' | 'unread' | 'ok' | 'failed'
  site: string | null
  error: string | null
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  // the tickets the last read that worked returned, and whether it returned all of them (false when the page cap was reached)
  count: number | null
  complete: boolean | null
}

// the reader's last read that worked, kept in the work store so the viewer is known and the read's age is shown after a restart
export type JiraReadRecord = JiraAccount & { site: string, readAt: string, complete: boolean, count: number }

export class JiraError extends Error {
  override name = 'JiraError'
}

const text = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value : null
export const ticketKey = /^[A-Z][A-Z0-9_]*-\d+$/

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

// Jira's own words from an error answer: its errorMessages and errors, cut short; never the request's headers
const saidOf = (raw: string): string => {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return ''
  }
  if (!isRecord(parsed)) return ''
  const messages = Array.isArray(parsed.errorMessages) ? parsed.errorMessages.filter((item): item is string => typeof item === 'string') : []
  const fields = isRecord(parsed.errors) ? Object.values(parsed.errors).filter((item): item is string => typeof item === 'string') : []
  const said = [...messages, ...fields].join('; ').replace(/\s+/g, ' ').trim()
  return said.length > 300 ? `${said.slice(0, 299)}…` : said
}

const hintOf = (status: number): string => {
  if (status === 401) return `; check the email and token in ${jiraFileName}`
  if (status === 403) return '; the account may not use the REST API on this site'
  if (status === 429) return '; Jira is limiting requests, and the next cycle tries again'
  return ''
}

export const parseAccount = (value: unknown): JiraAccount => {
  if (!isRecord(value)) throw new JiraError('Jira answered /myself with something that is not an account')
  return { accountId: text(value.accountId), displayName: text(value.displayName), email: text(value.emailAddress) }
}

// one issue as the reader keeps it, or null for one with no usable key
export const parseIssue = (value: unknown, site: string): JiraTicket | null => {
  if (!isRecord(value) || typeof value.key !== 'string' || !ticketKey.test(value.key)) return null
  const fields = isRecord(value.fields) ? value.fields : {}
  const status = isRecord(fields.status) ? fields.status : {}
  const category = isRecord(status.statusCategory) ? status.statusCategory : {}
  const assignee = isRecord(fields.assignee) ? fields.assignee : {}
  const parent = isRecord(fields.parent) ? fields.parent : {}
  return {
    key: value.key,
    summary: text(fields.summary),
    status: text(status.name),
    statusCategory: text(category.key),
    assignee: text(assignee.displayName) ?? text(assignee.emailAddress) ?? text(assignee.accountId),
    parent: typeof parent.key === 'string' && ticketKey.test(parent.key) ? parent.key : null,
    url: `${site}/browse/${value.key}`,
    updated: text(fields.updated),
  }
}

// reads who the token belongs to and the tickets assigned to them; throws a JiraError with Jira's reason, never the token
export const readJira = async ({ credentials, fetch, timeoutMs = jiraTimeoutMs }: { credentials: JiraCredentials, fetch: JiraFetch, timeoutMs?: number }): Promise<{ account: JiraAccount, tickets: JiraTicket[], complete: boolean }> => {
  const { site } = credentials
  const authorization = `Basic ${Buffer.from(`${credentials.email}:${credentials.token}`).toString('base64')}`
  const get = async (path: string): Promise<unknown> => {
    let answer: Awaited<ReturnType<JiraFetch>>
    let raw: string
    try {
      answer = await fetch(`${site}${path}`, { method: 'GET', headers: { accept: 'application/json', authorization }, signal: AbortSignal.timeout(timeoutMs) })
      raw = await answer.text()
    } catch (error) {
      const cause = (error as { cause?: unknown }).cause
      throw new JiraError(`Jira at ${site} cannot be reached: ${cause === undefined ? messageOf(error) : `${messageOf(error)} (${messageOf(cause)})`}`)
    }
    const where = path.split('?')[0] ?? path
    if (!answer.ok) {
      const said = saidOf(raw)
      throw new JiraError(`Jira refused GET ${where} (${answer.status})${said === '' ? '' : `: ${said}`}${hintOf(answer.status)}`)
    }
    try {
      return JSON.parse(raw) as unknown
    } catch {
      throw new JiraError(`Jira at ${site} answered GET ${where} with something that is not JSON`)
    }
  }
  const account = parseAccount(await get('/rest/api/3/myself'))
  const tickets = new Map<string, JiraTicket>()
  let next: string | null = null
  let complete = false
  for (let page = 0; page < jiraMaxPages; page += 1) {
    const query = new URLSearchParams({ jql: jiraQuery, fields: jiraFields, maxResults: String(jiraPageSize) })
    if (next !== null) query.set('nextPageToken', next)
    const answer = await get(`/rest/api/3/search/jql?${query.toString()}`)
    if (!isRecord(answer) || !Array.isArray(answer.issues)) throw new JiraError('Jira answered the ticket search with something that is not a list of issues')
    for (const issue of answer.issues) {
      const ticket = parseIssue(issue, site)
      if (ticket !== null) tickets.set(ticket.key, ticket)
    }
    next = typeof answer.nextPageToken === 'string' && answer.nextPageToken !== '' ? answer.nextPageToken : null
    if (next === null || answer.isLast === true) {
      complete = true
      break
    }
  }
  return { account, tickets: [...tickets.values()], complete }
}

// the reader's own row in the work store (jira_reader, version 8): one row, id 1
export const jiraRecord = (db: DatabaseSync): JiraReadRecord | null => {
  const row = db.prepare('SELECT * FROM jira_reader WHERE id = 1').get()
  if (row === undefined) return null
  return {
    site: String(row.site),
    accountId: row.account_id === null ? null : String(row.account_id),
    displayName: row.display_name === null ? null : String(row.display_name),
    email: row.email === null ? null : String(row.email),
    readAt: String(row.read_at),
    complete: Number(row.complete) === 1,
    count: Number(row.count),
  }
}

// a read's tickets and who it was for, written in one transaction: each ticket's row replaced whole under the source jira-api, the read's end (at) as its fetched_at, unless a newer one arrived since the read began
export const writeJiraRead = (db: DatabaseSync, site: string, read: { account: JiraAccount, tickets: readonly JiraTicket[], complete: boolean }, at: string, began: string, timeZone: string): void => {
  db.exec('BEGIN IMMEDIATE')
  try {
    const ticket = db.prepare('INSERT OR REPLACE INTO tickets (key, summary, status, status_category, assignee, parent_key, url, updated, fetched_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const stored = db.prepare('SELECT source, updated, fetched_at FROM tickets WHERE key = ?')
    for (const entry of read.tickets) {
      const row = stored.get(entry.key)
      if (row !== undefined && rowStandsAgainstJira(row, entry.updated, began, timeZone)) continue
      ticket.run(entry.key, entry.summary, entry.status, entry.statusCategory, entry.assignee, entry.parent, entry.url, entry.updated, at, jiraSource)
    }
    db.prepare('INSERT OR REPLACE INTO jira_reader (id, site, account_id, display_name, email, read_at, complete, count) VALUES (1, ?, ?, ?, ?, ?, ?, ?)')
      .run(site, read.account.accountId, read.account.displayName, read.account.email, at, read.complete ? 1 : 0, read.tickets.length)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export type JiraReader = {
  // one read, at every refresh cycle: jira.json read again, then Jira; one at a time, and a call while one runs joins it. Never throws: a failure is recorded and logged once per reason
  refresh: () => Promise<void>
  state: () => JiraState
  // resolves once a read in flight has ended, so nothing writes to the store after it closes
  close: () => Promise<void>
}

export type JiraReaderDeps = {
  db: DatabaseSync
  // jira.json, read at each refresh, so a file made or changed takes effect at the next cycle
  file: () => Promise<JiraFileRead>
  fetch: JiraFetch
  clock: Clock
  // the machine's zone, which a stored ticket's Updated that names none is read in
  timeZone: string
  log: (line: string) => void
  timeoutMs?: number
}

export const createJiraReader = ({ db, file, fetch, clock, timeZone, log, timeoutMs }: JiraReaderDeps): JiraReader => {
  const iso = (): string => new Date(clock.now()).toISOString()
  const stored = jiraRecord(db)
  let state: JiraState = { state: 'unread', site: stored?.site ?? null, error: null, lastAttemptAt: null, lastSuccessAt: stored?.readAt ?? null, count: stored?.count ?? null, complete: stored?.complete ?? null }
  let logged: string | null = null
  let running: Promise<void> | null = null
  let closed = false
  const fail = (site: string | null, reason: string, at: string): void => {
    state = { ...state, state: 'failed', site, error: reason, lastAttemptAt: at }
    if (logged !== reason) log(`jira: ${reason}`)
    logged = reason
  }
  const once = async (): Promise<void> => {
    const read = await file()
    const at = iso()
    if ('missing' in read) {
      if (state.state !== 'off' && state.state !== 'unread') log('jira: no jira.json, so tickets come from the intake snapshot')
      state = { ...state, state: 'off', error: null, lastAttemptAt: at }
      logged = null
      return
    }
    if ('problem' in read) {
      fail(null, `${read.problem}; tickets come from the intake snapshot`, at)
      return
    }
    const { site } = read.credentials
    try {
      const result = await readJira({ credentials: read.credentials, fetch, ...(timeoutMs === undefined ? {} : { timeoutMs }) })
      if (closed) return
      const done = iso()
      writeJiraRead(db, site, result, done, at, timeZone)
      if (logged !== null) log(`jira: Jira can be read again at ${site}`)
      logged = null
      state = { state: 'ok', site, error: null, lastAttemptAt: at, lastSuccessAt: done, count: result.tickets.length, complete: result.complete }
    } catch (error) {
      fail(site, messageOf(error), at)
    }
  }
  const refresh = (): Promise<void> => {
    if (closed) return Promise.resolve()
    running ??= once().catch((error: unknown) => {
      fail(state.site, messageOf(error), iso())
    }).finally(() => {
      running = null
    })
    return running
  }
  return {
    refresh,
    state: () => state,
    close: async () => {
      closed = true
      await running
    },
  }
}
