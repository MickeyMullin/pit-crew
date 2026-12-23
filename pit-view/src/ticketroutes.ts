// src/ticketroutes.ts
// the Tickets tab's routes (section 16 of DESIGN.md, The Tickets tab and The CSV import): GET /api/tickets, the stored tickets with whether each is the viewer's, its PRs and work items, and its mismatch flags, beside where they came from and how old they are; a CSV exported from Jira in; and the name that export gives the viewer. The two writes go to the work store alone: nothing here writes to Jira, Dispatch, or GitHub
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { Handler } from './api.ts'
import type { Clock, Config } from './config.ts'
import type { Intake } from './intake.ts'
import { actorName } from './intakeroutes.ts'
import { jiraRecord } from './jira.ts'
import type { JiraReader, JiraState } from './jira.ts'
import { csvState, importTickets, parseExport, setCsvViewer, TicketImportError, viewerNameOf } from './ticketimport.ts'
import { assigneesOf, chosenNameOf, snapshotAtOf, ticketRows, viewerNames } from './tickets.ts'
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
  // the config in effect, whose people may hold the names Jira gives an assignee
  config: () => Config
  clock: Clock
  // the machine's zone, which a time in an export that names none is read in
  timeZone: string
  // the request's CSV as text, or the refusal of another content type, a file over the limit, or one that is not UTF-8
  readCsv: (req: IncomingMessage) => Promise<string>
  readJson: (req: IncomingMessage) => Promise<unknown>
  json: (res: ServerResponse, status: number, body: unknown) => void
}

// the reader's state when there is no reader (the work store is not open)
const noReader: JiraState = { state: 'off', site: null, error: null, lastAttemptAt: null, lastSuccessAt: null, count: null, complete: null }

// the newest receipt time of an intake batch that carried tickets; its stored answer counts them
export const batchesWithTicketsAt = (db: DatabaseSync): string | null => {
  const row = db.prepare("SELECT MAX(received_at) AS at FROM intake_batches WHERE result IS NOT NULL AND json_valid(result) AND json_extract(result, '$.tickets') > 0").get()
  return row?.at === null || row?.at === undefined ? null : String(row.at)
}

export const ticketsAnswer = ({ intake, db, work, jira, prs, links, config }: Pick<TicketRouteDeps, 'intake' | 'db' | 'work' | 'jira' | 'prs' | 'links' | 'config'>): TicketsAnswer | null => {
  const store = intake()
  const database = db()
  if (store === null || database === null) return null
  const tickets = store.tickets()
  const list = work()?.list() ?? null
  // the work items are known once Dispatch has been read; while they are off or unread, no ticket is said to have none
  const known = list !== null && list.dispatch.state !== 'off' && list.dispatch.state !== 'unread'
  const items: TicketWorkInput[] | null = known ? list.items.map((item) => ({ id: item.id, title: item.title, ticketKey: item.ticketKey, stage: item.stage, stageLabel: item.stageLabel, links: item.links, prs: item.prs })) : null
  const record = jiraRecord(database)
  const csv = csvState(database)
  const assignees = assigneesOf(config())
  const chosen = chosenNameOf(csv.viewer, assignees)
  return {
    jira: jira()?.state() ?? noReader,
    snapshotAt: snapshotAtOf(tickets, batchesWithTicketsAt(database)),
    jiraReadAt: record?.readAt ?? null,
    csv: csv.latest,
    viewerName: chosen,
    viewerKnown: (record?.displayName ?? null) !== null,
    viewerMapped: assignees.viewer.length > 0,
    csvAssignees: csv.assignees.filter((name) => assignees.personOf(name) === null),
    workItems: known ? 'known' : 'unknown',
    tickets: ticketRows({ tickets, items, prs: prs(), viewer: assignees.ownNames(viewerNames(record, chosen, assignees.viewer)), jira: record, missing: csv.missing, linkSystems: links().systems, repo: links().repo, personOf: assignees.personOf }),
  }
}

const noStore = { error: "the work store is not open; the server's log says why" }

export type TicketRouteId = 'tickets' | 'ticketsImport' | 'ticketsViewer'

export const ticketHandlers = (deps: TicketRouteDeps): Record<TicketRouteId, Handler> => {
  // a write to the work store, a refusal of what was sent answered as 400 with its reason
  const writing = (run: (db: DatabaseSync, ...args: Parameters<Handler>) => Promise<void>): Handler => async (...args) => {
    const [, res] = args
    const db = deps.db()
    if (db === null) return deps.json(res, 503, noStore)
    try {
      await run(db, ...args)
    } catch (error) {
      if (!(error instanceof TicketImportError)) throw error
      deps.json(res, 400, { error: error.message })
    }
  }
  return {
    tickets: (_req, res) => {
      const answer = ticketsAnswer(deps)
      if (answer === null) return deps.json(res, 503, noStore)
      deps.json(res, 200, answer)
    },
    ticketsImport: writing(async (db, req, res, _url, _match, { actor }) => {
      const tickets = parseExport(await deps.readCsv(req), deps.timeZone)
      deps.json(res, 201, importTickets({ db, clock: deps.clock, timeZone: deps.timeZone, tickets, actor: actorName(actor) }))
    }),
    ticketsViewer: writing(async (db, req, res) => {
      const name = viewerNameOf(await deps.readJson(req))
      setCsvViewer(db, name)
      deps.json(res, 200, { name })
    }),
  }
}
