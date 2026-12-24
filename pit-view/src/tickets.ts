// src/tickets.ts
// the Tickets tab's data (section 16 of DESIGN.md, The Tickets tab): the stored tickets, whether each is the viewer's, the person in Settings its assignee is, the PRs and work items each has, and the three mismatches flagged on it. Pure: the stored tickets, the work items, the PRs, and who the viewer is are all arguments, and nothing here writes anywhere, Jira least of all
import type { Config } from './config.ts'
import { keyInUrl, personView } from './derive.ts'
import type { PersonView } from './derive.ts'
import type { StoredTicket } from './intake.ts'
import type { JiraReadRecord, JiraState } from './jira.ts'
import { csvSource } from './ticketimport.ts'
import type { CsvState } from './ticketimport.ts'
import { jiraSource } from './tickettime.ts'
import type { PrFact, PrState, Stage } from './work.ts'

export const mismatchKinds = ['mergedNotDone', 'doneButOpen', 'noWorkItem'] as const
export type MismatchKind = typeof mismatchKinds[number]
export type Mismatch = { kind: MismatchKind, text: string }

// a PR as a ticket shows it: open, a draft, merged, or of unknown outcome (a PR closed without merging was given up, and is left out)
export type TicketPr = { number: number, title: string | null, url: string | null, state: PrState }
export type TicketWorkItem = { id: number, title: string, stage: Stage, stageLabel: string }

export type TicketRow = StoredTicket & {
  // the ticket's address in Jira: its stored url, else the Jira reader's site, else the configured Jira link template; null when none gives one
  link: string | null
  // assigned to the viewer: the stored assignee is the viewer by one of their names, and the Jira reader has not seen it leave their tickets
  mine: boolean
  // the ticket's status category is done
  done: boolean
  prs: TicketPr[]
  workItems: TicketWorkItem[]
  flags: Mismatch[]
  // it came in an earlier CSV import and the latest one does not hold it, so it is shown as last known
  notInLatestImport: boolean
  // the person in Settings whose Jira names hold the assignee, as the dashboard shows them, or null when nobody's do
  person: PersonView | null
}

// what the work items say about tickets: each item's ticket key, the tickets linked to it by hand, and its PRs with their states
export type TicketWorkInput = { id: number, title: string, ticketKey: string | null, stage: Stage, stageLabel: string, links: readonly { kind: string, ref: string }[], prs: readonly TicketPr[] }

// the Jira names in Settings (section 16, Names mapped in Settings): the viewer's own, and the person each assignee is
// ownNames: those of the names that Settings does not give another person
export type Assignees = { viewer: string[], ownNames: (names: readonly string[]) => string[], personOf: (assignee: string | null) => PersonView | null }

export const assigneesOf = (config: Config): Assignees => {
  const viewer = config.viewer.toLowerCase()
  const people = new Map(config.people.flatMap((person) => (person.jiraNames ?? []).map((name) => [name.trim().toLowerCase(), person.login] as const)))
  return {
    viewer: config.people.filter((person) => person.login.toLowerCase() === viewer).flatMap((person) => person.jiraNames ?? []),
    ownNames: (names) => names.filter((name) => {
      const login = people.get(name.trim().toLowerCase())
      return login === undefined || login.toLowerCase() === viewer
    }),
    personOf: (assignee) => {
      const login = people.get(assignee?.trim().toLowerCase() ?? '')
      return login === undefined ? null : personView(login, null, config)
    },
  }
}

// the name chosen from a CSV export, while it counts: it is the fallback for a viewer with no Jira names in Settings, and never a name Settings gives another person
export const chosenNameOf = (chosen: string | null, { viewer, personOf }: Assignees): string | null => viewer.length > 0 || personOf(chosen) !== null ? null : chosen

export type TicketInputs = {
  tickets: readonly StoredTicket[]
  // null while work items are off or not yet read from Dispatch, so no ticket is said to have no work item when that is not known
  items: readonly TicketWorkInput[] | null
  // the PRs of the repository as the cache holds them now, with the ticket keys derived from each
  prs: readonly PrFact[]
  // who the viewer is: the intake's word for them, viewer, the names the Jira reader last read for the token's account, and their Jira names in Settings or, with none there, the name chosen for them from a CSV export
  viewer: readonly string[]
  // the Jira reader's last read that worked, or null
  jira: JiraReadRecord | null
  // the tickets of earlier CSV imports that the latest one does not hold
  missing?: ReadonlySet<string>
  // the enabled Jira ticket systems of the config, whose link template gives a ticket an address when it came with none (section 5, Tickets), and the repository their {repo} names
  linkSystems?: readonly { baseUrl: string, linkTemplate: string }[]
  repo?: string
  // the person in Settings an assignee is, or null
  personOf?: Assignees['personOf']
}

// the names a stored assignee may give the viewer: viewer (the intake's word for the owner, section 16, The batch), the Jira account's display name, email, and account id as the reader last read them, the name chosen from a CSV export (section 16, The CSV import), and their Jira names in Settings
export const viewerNames = (record: JiraReadRecord | null, chosen: string | null = null, mapped: readonly string[] = []): string[] => [
  'viewer',
  ...[record?.displayName, record?.email, record?.accountId, chosen, ...mapped].filter((name): name is string => typeof name === 'string' && name.trim() !== ''),
].map((name) => name.trim().toLowerCase())

// Jira's three status categories are new, indeterminate, and done; a ticket that came with no category is done when its status is one of the usual done words
const doneWords = new Set(['done', 'closed', 'resolved'])
export const isDone = (ticket: Pick<StoredTicket, 'status' | 'statusCategory'>): boolean => {
  const category = ticket.statusCategory?.trim().toLowerCase() ?? ''
  if (category !== '') return category === 'done'
  return doneWords.has(ticket.status?.trim().toLowerCase() ?? '')
}

export const isMine = (ticket: StoredTicket, viewer: readonly string[], jira: JiraReadRecord | null): boolean => {
  const assignee = ticket.assignee?.trim().toLowerCase() ?? ''
  if (assignee === '' || !viewer.includes(assignee)) return false
  // a ticket the reader wrote, which its last complete read did not return, has left the viewer's tickets (reassigned, or done more than 30 days ago)
  if (ticket.source === jiraSource && jira !== null && jira.complete && (ticket.fetchedAt ?? '') < jira.readAt) return false
  return true
}

const numbers = (prs: readonly TicketPr[]): string => {
  const names = prs.map((pr) => `#${pr.number}`)
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`
}

// the three mismatches, in this order: every PR merged but the ticket not done; the ticket done but a PR still open; a ticket of the viewer's, not done, that no work item carries (only when the work items are known)
export const mismatchesOf = ({ ticket, done, mine, prs, workItems }: { ticket: Pick<StoredTicket, 'status'>, done: boolean, mine: boolean, prs: readonly TicketPr[], workItems: readonly TicketWorkItem[] | null }): Mismatch[] => {
  const flags: Mismatch[] = []
  const merged = prs.filter((pr) => pr.state === 'merged')
  const open = prs.filter((pr) => pr.state === 'open' || pr.state === 'draft')
  const unknown = prs.filter((pr) => pr.state === 'unknown')
  if (!done && merged.length > 0 && open.length === 0 && unknown.length === 0) {
    flags.push({ kind: 'mergedNotDone', text: `${merged.length === 1 ? `${numbers(merged)} is merged` : `Every PR is merged (${numbers(merged)})`}, but the ticket is still ${ticket.status ?? 'not done'}.` })
  }
  if (done && open.length > 0) {
    flags.push({ kind: 'doneButOpen', text: `The ticket is ${ticket.status ?? 'done'}, but ${numbers(open)} ${open.length === 1 ? 'is' : 'are'} still open.` })
  }
  if (mine && !done && workItems !== null && workItems.length === 0) {
    flags.push({ kind: 'noWorkItem', text: 'Assigned to you, and no work item carries it.' })
  }
  return flags
}

const prOrder = (a: TicketPr, b: TicketPr): number => a.number - b.number

// every stored ticket with its PRs, work items, and flags, by key
// an absolute http or https address, else null
export const webUrl = (value: string | null): string | null => {
  if (value === null) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

// a ticket's address: the url it came with, else <site>/browse/<key> on the Jira reader's site, else the first configured Jira link template that fills (an empty baseUrl on a template that uses it fills none, as section 5 has it)
export const ticketLinkOf = (key: string, stored: string | null, site: string | null, systems: readonly { baseUrl: string, linkTemplate: string }[], repo = ''): string | null => {
  const own = webUrl(stored)
  if (own !== null) return own
  if (site !== null) return webUrl(`${site}/browse/${keyInUrl(key)}`)
  for (const system of systems) {
    const baseUrl = system.baseUrl.replace(/\/+$/, '')
    if (system.linkTemplate === '' || (system.linkTemplate.includes('{baseUrl}') && baseUrl === '')) continue
    const filled = system.linkTemplate.replace(/\{(baseUrl|key|repo|n)\}/g, (_, name: string) => name === 'baseUrl' ? baseUrl : name === 'key' ? keyInUrl(key) : name === 'repo' ? repo : /(\d+)$/.exec(key)?.[1] ?? '')
    const url = webUrl(filled)
    if (url !== null) return url
  }
  return null
}

export const ticketRows = ({ tickets, items, prs, viewer, jira, missing = new Set(), linkSystems = [], repo = '', personOf = () => null }: TicketInputs): TicketRow[] => {
  const cache = new Map(prs.map((pr) => [pr.number, pr]))
  return tickets.map((ticket) => {
    const key = ticket.key.toUpperCase()
    const carriers = items === null ? null : items.filter((item) => item.ticketKey?.toUpperCase() === key || item.links.some((link) => link.kind === 'ticket' && link.ref.toUpperCase() === key))
    // the PRs on the ticket's work items, then the PRs that carry its key in their title or branch; the cache's state is the newer, so it wins for a PR in both
    const byNumber = new Map<number, TicketPr>()
    for (const item of carriers ?? []) {
      for (const pr of item.prs) {
        const cached = cache.get(pr.number)
        byNumber.set(pr.number, cached === undefined ? { number: pr.number, title: pr.title, url: pr.url, state: pr.state } : { number: pr.number, title: cached.title, url: cached.url, state: cached.state })
      }
    }
    for (const pr of prs) if (pr.tickets.includes(key)) byNumber.set(pr.number, { number: pr.number, title: pr.title, url: pr.url, state: pr.state })
    const ticketPrs = [...byNumber.values()].filter((pr) => pr.state !== 'closed').sort(prOrder)
    const workItems = carriers === null ? null : carriers.map((item) => ({ id: item.id, title: item.title, stage: item.stage, stageLabel: item.stageLabel }))
    const done = isDone(ticket)
    const mine = isMine(ticket, viewer, jira)
    return { ...ticket, link: ticketLinkOf(ticket.key, ticket.url, jira?.site ?? null, linkSystems, repo), mine, done, prs: ticketPrs, workItems: workItems ?? [], flags: mismatchesOf({ ticket, done, mine, prs: ticketPrs, workItems }), notInLatestImport: missing.has(ticket.key), person: personOf(ticket.assignee) }
  })
}

// where the tickets came from and how old they are: the Jira reader's state and last read, the newest intake snapshot, and the latest CSV import
export type TicketSource = {
  jira: JiraState
  // the newest time a ticket arrived in an intake batch, or null when none has
  snapshotAt: string | null
  // the Jira reader's last read that worked, or null
  jiraReadAt: string | null
  // the latest CSV import and how many tickets it held, or null when none was made
  csv: CsvState['latest']
  // off while work items are off or not yet read, so the no-work-item flag is not given
  workItems: 'known' | 'unknown'
}

// viewerName is the name chosen for the viewer from a CSV export, while it counts (chosenNameOf), viewerKnown whether the Jira reader has read their name and viewerMapped whether Settings holds their Jira names, so with either none need be chosen, and csvAssignees the names to choose from: the assignees the imports named, whether or not the stored tickets still do, less those Settings gives to a person
export type TicketsAnswer = TicketSource & { viewerName: string | null, viewerKnown: boolean, viewerMapped: boolean, csvAssignees: string[], tickets: TicketRow[] }

// when the intake snapshot last arrived: the newest receipt time of a batch that carried tickets (batchesAt, from intake_batches), which a Jira read or a CSV import writing over a ticket's row does not change, or the newest fetched_at among the rows an intake batch still holds, whichever is later
export const snapshotAtOf = (tickets: readonly StoredTicket[], batchesAt: string | null = null): string | null => tickets.reduce<string | null>((newest, ticket) => {
  if (ticket.source === jiraSource || ticket.source === csvSource || ticket.fetchedAt === null) return newest
  return newest === null || ticket.fetchedAt > newest ? ticket.fetchedAt : newest
}, batchesAt)
