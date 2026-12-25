// test/tickets.test.ts
// the Tickets tab's rules (section 16 of DESIGN.md, The Tickets tab), pure: each of the three mismatches flagged from invented tickets, work items, and PRs, and not flagged when the facts do not call for it; whose ticket is the viewer's; when a ticket is done; and the snapshot's age. Every key, title, and name is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { StoredTicket } from '../src/intake.ts'
import type { JiraReadRecord } from '../src/jira.ts'
import { defaultConfig } from '../src/config.ts'
import { assigneesOf, chosenNameOf, isDone, isMine, mismatchesOf, snapshotAtOf, ticketLinkOf, ticketRows, viewerNames } from '../src/tickets.ts'
import type { TicketWorkInput } from '../src/tickets.ts'
import type { PrFact } from '../src/work.ts'

const ticket = (key: string, over: Partial<StoredTicket> = {}): StoredTicket => ({
  key, summary: `Invented ${key}`, status: 'In Progress', statusCategory: 'indeterminate', assignee: 'viewer', parent: null, url: `https://tickets.example.test/browse/${key}`, updated: '2026-12-15T10:00:00.000Z',
  fetchedAt: '2026-12-16T09:00:00.000Z', source: 'meeting', ...over,
})

const pr = (number: number, state: PrFact['state'], tickets: string[]): PrFact => ({ number, title: `Invented PR ${number}`, url: `https://github.com/octo-example/orbit/pull/${number}`, headRef: `feature/invented-${number}`, tickets, state, approvedMergeable: false })

const item = (id: number, ticketKey: string | null, over: Partial<TicketWorkInput> = {}): TicketWorkInput => ({ id, title: `Invented item ${id}`, ticketKey, stage: 'waitingOnReview', stageLabel: 'Waiting on review', links: [], prs: [], ...over })

const flagsOf = (rows: ReturnType<typeof ticketRows>, key: string): string[] => rows.find((row) => row.key === key)?.flags.map((flag) => flag.kind) ?? []

// one invented world with each mismatch once, and a ticket beside each that is fine
const world = {
  tickets: [
    // every PR merged, the ticket still In Progress
    ticket('ORB-1'),
    // the ticket Done, a PR still open
    ticket('ORB-2', { status: 'Done', statusCategory: 'done' }),
    // assigned to the viewer, not done, no work item
    ticket('ORB-3', { status: 'To Do', statusCategory: 'new' }),
    // fine: a PR open and the ticket in progress, on a work item
    ticket('ORB-4'),
    // fine: done, every PR merged
    ticket('ORB-5', { status: 'Released', statusCategory: 'done' }),
    // someone else's, no work item: not flagged for that
    ticket('ORB-6', { assignee: 'Pat Example' }),
  ],
  items: [
    item(11, 'ORB-1', { prs: [{ number: 101, title: 'Invented PR 101', url: null, state: 'merged' }] }),
    item(12, 'ORB-2'),
    item(14, 'ORB-4'),
    item(15, null, { links: [{ kind: 'ticket', ref: 'orb-5' }] }),
  ],
  prs: [pr(102, 'merged', ['ORB-1']), pr(103, 'open', ['ORB-2']), pr(104, 'draft', ['ORB-4']), pr(105, 'merged', ['ORB-5']), pr(106, 'closed', ['ORB-3'])],
  viewer: viewerNames(null),
  jira: null,
}

test('each of the three mismatches is flagged from invented data, and the tickets beside them are not', () => {
  const rows = ticketRows(world)
  assert.deepEqual(rows.map((row) => row.key), ['ORB-1', 'ORB-2', 'ORB-3', 'ORB-4', 'ORB-5', 'ORB-6'])
  assert.deepEqual(flagsOf(rows, 'ORB-1'), ['mergedNotDone'])
  assert.deepEqual(flagsOf(rows, 'ORB-2'), ['doneButOpen'])
  assert.deepEqual(flagsOf(rows, 'ORB-3'), ['noWorkItem'])
  assert.deepEqual(flagsOf(rows, 'ORB-4'), [])
  assert.deepEqual(flagsOf(rows, 'ORB-5'), [])
  assert.deepEqual(flagsOf(rows, 'ORB-6'), [])
  const byKey = new Map(rows.map((row) => [row.key, row]))
  assert.equal(byKey.get('ORB-1')?.flags[0]?.text, 'Every PR is merged (#101 and #102), but the ticket is still In Progress.')
  assert.equal(byKey.get('ORB-2')?.flags[0]?.text, 'The ticket is Done, but #103 is still open.')
  assert.equal(byKey.get('ORB-3')?.flags[0]?.text, 'Assigned to you, and no work item carries it.')
  // the PRs of a ticket come from its work items and from the keys the PRs carry; one closed without merging is left out
  assert.deepEqual(byKey.get('ORB-1')?.prs.map((entry) => [entry.number, entry.state]), [[101, 'merged'], [102, 'merged']])
  assert.deepEqual(byKey.get('ORB-3')?.prs, [])
  // a ticket linked to a work item by hand counts as carried
  assert.deepEqual(byKey.get('ORB-5')?.workItems.map((entry) => entry.id), [15])
  assert.deepEqual(rows.map((row) => row.mine), [true, true, true, true, true, false])
})

test('a ticket is not said to have no work item while the work items are not known, and a done one never is', () => {
  const rows = ticketRows({ ...world, items: null })
  assert.deepEqual(flagsOf(rows, 'ORB-3'), [])
  // the other two need no work items: they come from the PRs' own keys
  assert.deepEqual(flagsOf(rows, 'ORB-1'), ['mergedNotDone'])
  assert.deepEqual(flagsOf(rows, 'ORB-2'), ['doneButOpen'])
  assert.deepEqual(mismatchesOf({ ticket: { status: 'Done' }, done: true, mine: true, prs: [], workItems: [] }), [])
})

test('merged but not done waits for every PR: one open, a draft, or one of unknown outcome holds it back; the cache\'s state wins over the work store\'s', () => {
  const base = { ticket: { status: 'In Progress' }, done: false, mine: true, workItems: null }
  assert.deepEqual(mismatchesOf({ ...base, prs: [{ number: 1, title: null, url: null, state: 'merged' }, { number: 2, title: null, url: null, state: 'open' }] }).map((flag) => flag.kind), [])
  assert.deepEqual(mismatchesOf({ ...base, prs: [{ number: 1, title: null, url: null, state: 'merged' }, { number: 2, title: null, url: null, state: 'unknown' }] }).map((flag) => flag.kind), [])
  assert.deepEqual(mismatchesOf({ ...base, prs: [{ number: 1, title: null, url: null, state: 'merged' }] }).map((flag) => flag.text), ['#1 is merged, but the ticket is still In Progress.'])
  assert.deepEqual(mismatchesOf({ ...base, done: true, ticket: { status: 'Done' }, prs: [{ number: 3, title: null, url: null, state: 'draft' }, { number: 4, title: null, url: null, state: 'open' }] }).map((flag) => flag.text), ['The ticket is Done, but #3 and #4 are still open.'])
  // the work store last saw #101 open; the cache has it merged now
  const rows = ticketRows({ ...world, tickets: [ticket('ORB-7')], items: [item(17, 'ORB-7', { prs: [{ number: 107, title: null, url: null, state: 'open' }] })], prs: [pr(107, 'merged', [])] })
  assert.deepEqual(flagsOf(rows, 'ORB-7'), ['mergedNotDone'])
})

test('the viewer is the intake\'s word viewer or the Jira account\'s names, in any case; a ticket the Jira reader saw leave their tickets is not theirs', () => {
  const record: JiraReadRecord = { site: 'https://tickets.example.test', accountId: 'acct-invented-1', displayName: 'Vera Quill', email: 'vera@example.test', readAt: '2026-12-16T12:00:00.000Z', complete: true, count: 3 }
  const names = viewerNames(record)
  assert.deepEqual(names, ['viewer', 'vera quill', 'vera@example.test', 'acct-invented-1'])
  assert.equal(isMine(ticket('ORB-1', { assignee: 'VIEWER' }), names, record), true)
  assert.equal(isMine(ticket('ORB-1', { assignee: 'Vera Quill' }), names, record), true)
  assert.equal(isMine(ticket('ORB-1', { assignee: null }), names, record), false)
  assert.equal(isMine(ticket('ORB-1', { assignee: 'Pat Example' }), names, record), false)
  // written by the reader at its read: still theirs; written by an earlier read the complete read did not repeat: not theirs
  assert.equal(isMine(ticket('ORB-1', { assignee: 'Vera Quill', source: 'jira-api', fetchedAt: '2026-12-16T12:00:00.000Z' }), names, record), true)
  assert.equal(isMine(ticket('ORB-1', { assignee: 'Vera Quill', source: 'jira-api', fetchedAt: '2026-12-16T11:00:00.000Z' }), names, record), false)
  // after a read that stopped at its page limit, nothing is taken away
  assert.equal(isMine(ticket('ORB-1', { assignee: 'Vera Quill', source: 'jira-api', fetchedAt: '2026-12-16T11:00:00.000Z' }), names, { ...record, complete: false }), true)
})

test('done is the done status category, or with no category one of the usual done words; the snapshot\'s age is its newest intake ticket', () => {
  assert.equal(isDone({ status: 'Released', statusCategory: 'done' }), true)
  assert.equal(isDone({ status: 'Done', statusCategory: 'indeterminate' }), false)
  assert.equal(isDone({ status: 'Closed', statusCategory: null }), true)
  assert.equal(isDone({ status: 'In Review', statusCategory: null }), false)
  assert.equal(snapshotAtOf([ticket('A-1', { fetchedAt: '2026-12-15T09:00:00.000Z' }), ticket('A-2', { fetchedAt: '2026-12-16T09:00:00.000Z' }), ticket('A-3', { fetchedAt: '2026-12-17T09:00:00.000Z', source: 'jira-api' })]), '2026-12-16T09:00:00.000Z')
  assert.equal(snapshotAtOf([]), null)
})

test('a ticket links to its own url, else to the Jira reader\'s site, else through the first configured Jira template that fills; never to anything but http or https', () => {
  const systems = [{ baseUrl: '', linkTemplate: '{baseUrl}/browse/{key}' }, { baseUrl: 'https://tickets.example.test/', linkTemplate: '{baseUrl}/browse/{key}' }]
  assert.equal(ticketLinkOf('ORB-1', 'https://own.example.test/ORB-1', 'https://site.example.test', systems), 'https://own.example.test/ORB-1')
  assert.equal(ticketLinkOf('ORB-1', null, 'https://site.example.test', systems), 'https://site.example.test/browse/ORB-1')
  assert.equal(ticketLinkOf('ORB-1', null, null, systems), 'https://tickets.example.test/browse/ORB-1')
  assert.equal(ticketLinkOf('ORB-1', 'javascript:alert(1)', null, systems), 'https://tickets.example.test/browse/ORB-1')
  assert.equal(ticketLinkOf('ORB-1', null, null, [systems[0]!]), null)
  assert.equal(ticketLinkOf('ORB-12', null, null, [{ baseUrl: '', linkTemplate: 'https://github.com/{repo}/issues/{n}' }], 'octo-example/orbit'), 'https://github.com/octo-example/orbit/issues/12')
  // a key is one part of the address, whatever it holds
  assert.equal(ticketLinkOf('ABC-12#part', null, null, systems), 'https://tickets.example.test/browse/ABC-12%23part')
  assert.equal(ticketLinkOf('ABC-12/3?A&B', null, 'https://site.example.test', systems), 'https://site.example.test/browse/ABC-12%2F3%3FA%26B')
  assert.equal(ticketLinkOf('\ud800-1', null, null, systems), 'https://tickets.example.test/browse/%EF%BF%BD-1')
  // ticketRows gives each row its link
  const rows = ticketRows({ ...world, tickets: [ticket('ORB-1', { url: null })], linkSystems: systems })
  assert.equal(rows[0]?.link, 'https://tickets.example.test/browse/ORB-1')
})

test('the snapshot\'s age is the newest batch that carried tickets even when no snapshot row is left', () => {
  assert.equal(snapshotAtOf([ticket('A-1', { source: 'jira-api', fetchedAt: '2026-12-17T09:00:00.000Z' })], '2026-12-15T09:00:00.000Z'), '2026-12-15T09:00:00.000Z')
  assert.equal(snapshotAtOf([ticket('A-1', { fetchedAt: '2026-12-16T09:00:00.000Z' })], '2026-12-15T09:00:00.000Z'), '2026-12-16T09:00:00.000Z')
})

test('an assignee mapped in Settings is that person, in any case; the viewer\'s own names make their tickets theirs, and an unmapped assignee is nobody listed', () => {
  const person = (login: string, alias: string, jiraNames?: string[]) => ({ login, alias, initials: alias.slice(0, 2).toUpperCase(), color: '#0F766E', avatar: 'initials', ...jiraNames === undefined ? {} : { jiraNames } })
  const config = { ...defaultConfig(), viewer: 'Vera-Quill', people: [person('vera-quill', 'Vera', ['Vera Example', 'Example, Vera']), person('pat-example', 'Patty', ['Pat Example']), person('lee-example', 'Lee')] }
  const assignees = assigneesOf(config)
  assert.deepEqual(assignees.viewer, ['Vera Example', 'Example, Vera'])
  const tickets = [ticket('ORB-1', { assignee: ' vera example ' }), ticket('ORB-2', { assignee: 'PAT EXAMPLE' }), ticket('ORB-3', { assignee: 'Sam Example' }), ticket('ORB-4', { assignee: null }), ticket('ORB-5', { assignee: 'Example, Vera' }), ticket('ORB-6', { assignee: 'Lee' })]
  const rows = ticketRows({ tickets, items: null, prs: [], viewer: viewerNames(null, null, assignees.viewer), jira: null, personOf: assignees.personOf })
  assert.deepEqual(rows.map((row) => [row.key, row.mine, row.person?.login ?? null, row.person?.alias ?? null]), [['ORB-1', true, 'vera-quill', 'You'], ['ORB-2', false, 'pat-example', 'Patty'], ['ORB-3', false, null, null], ['ORB-4', false, null, null], ['ORB-5', true, 'vera-quill', 'You'], ['ORB-6', false, null, null]])
  // the row keeps the name Jira gave
  assert.equal(rows[1]!.assignee, 'PAT EXAMPLE')
})

test('the name chosen from an export counts only while the viewer has no names in Settings and it is not another person\'s', () => {
  const people = [{ login: 'pat-example', alias: 'Patty', initials: 'PE', color: '#0F766E', avatar: 'initials', jiraNames: ['Pat Example'] }]
  const unmapped = assigneesOf({ ...defaultConfig(), viewer: 'vera-quill', people })
  assert.deepEqual([chosenNameOf('Vera Example', unmapped), chosenNameOf('pat example', unmapped), chosenNameOf(null, unmapped)], ['Vera Example', null, null])
  const mapped = assigneesOf({ ...defaultConfig(), viewer: 'pat-example', people })
  assert.equal(chosenNameOf('Vera Example', mapped), null)
})

test('a name Settings gives another person is never one of the viewer\'s own, whatever says it is', () => {
  const people = [{ login: 'pat-example', alias: 'Patty', initials: 'PE', color: '#0F766E', avatar: 'initials', jiraNames: ['Pat Example'] }, { login: 'vera-quill', alias: 'Vera', initials: 'VQ', color: '#0F766E', avatar: 'initials', jiraNames: ['Vera Example'] }]
  const assignees = assigneesOf({ ...defaultConfig(), viewer: 'vera-quill', people })
  assert.deepEqual(assignees.ownNames(['viewer', 'pat example', 'vera example', 'sam example']), ['viewer', 'vera example', 'sam example'])
})
