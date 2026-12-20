// src/ticketroutes.ts
// GET /api/tickets (section 16 of DESIGN.md, The Tickets tab): the stored tickets with whether each is the viewer's, its PRs and work items, and its mismatch flags, beside where they came from and how old they are. A read only: nothing here writes to Jira, Dispatch, or GitHub
import type { ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { Handler } from './api.ts'
import type { Intake } from './intake.ts'
import { jiraRecord } from './jira.ts'
import type { JiraReader, JiraState } from './jira.ts'
import { snapshotAtOf, ticketRows, viewerNames } from './tickets.ts'
import type { TicketsAnswer, TicketWorkInput } from './tickets.ts'
import type { PrFact, Work } from './work.ts'

export type TicketRouteDeps = {
  // the intake and the work store's database, or null when the store could not be opened
  intake: () => Intake | null
  db: () => DatabaseSync | null
  work: () => Work | null
  jira: () => JiraReader | null
  // the PRs of the repository in effect as the cache holds them now
  prs: () => readonly PrFact[]
  // the enabled Jira ticket systems of the config in effect, whose link template addresses a ticket that came with no url, and its repository
  links: () => { systems: readonly { baseUrl: string, linkTemplate: string }[], repo: string }
  json: (res: ServerResponse, status: number, body: unknown) => void
}

// the reader's state when there is no reader (the work store is not open)
const noReader: JiraState = { state: 'off', site: null, error: null, lastAttemptAt: null, lastSuccessAt: null, count: null, complete: null }

// the newest receipt time of an intake batch that carried tickets; its stored answer counts them
export const batchesWithTicketsAt = (db: DatabaseSync): string | null => {
  const row = db.prepare("SELECT MAX(received_at) AS at FROM intake_batches WHERE result IS NOT NULL AND json_valid(result) AND json_extract(result, '$.tickets') > 0").get()
  return row?.at === null || row?.at === undefined ? null : String(row.at)
}

export const ticketsAnswer = ({ intake, db, work, jira, prs, links }: Omit<TicketRouteDeps, 'json'>): TicketsAnswer | null => {
  const store = intake()
  const database = db()
  if (store === null || database === null) return null
  const tickets = store.tickets()
  const list = work()?.list() ?? null
  // the work items are known once Dispatch has been read; while they are off or unread, no ticket is said to have none
  const known = list !== null && list.dispatch.state !== 'off' && list.dispatch.state !== 'unread'
  const items: TicketWorkInput[] | null = known ? list.items.map((item) => ({ id: item.id, title: item.title, ticketKey: item.ticketKey, stage: item.stage, stageLabel: item.stageLabel, links: item.links, prs: item.prs })) : null
  const record = jiraRecord(database)
  return {
    jira: jira()?.state() ?? noReader,
    snapshotAt: snapshotAtOf(tickets, batchesWithTicketsAt(database)),
    jiraReadAt: record?.readAt ?? null,
    workItems: known ? 'known' : 'unknown',
    tickets: ticketRows({ tickets, items, prs: prs(), viewer: viewerNames(record), jira: record, linkSystems: links().systems, repo: links().repo }),
  }
}

export const ticketHandlers = (deps: TicketRouteDeps): { tickets: Handler } => ({
  tickets: (_req, res) => {
    const answer = ticketsAnswer(deps)
    if (answer === null) return deps.json(res, 503, { error: "the work store is not open; the server's log says why" })
    deps.json(res, 200, answer)
  },
})
