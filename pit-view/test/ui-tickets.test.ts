// test/ui-tickets.test.ts
// the Tickets tab on the fake document (section 16 of DESIGN.md, The Tickets tab): the line that says where the tickets came from and how old they are, with no jira.json and with it; the Needs attention group above the rest, each flag under its ticket; a link out to Jira only through the URL check; the viewer's tickets or everyone's; and no control that writes but Import CSV, whose own tests are in ui-ticketimport.test.ts. Every key, name, and link is invented, and this is the fake document, not a browser
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { JiraState } from '../src/jira.ts'
import type { TicketRow, TicketsAnswer } from '../src/tickets.ts'
import { navTabs } from '../public/nav.ts'
import { shownTickets, sourceLine, ticketsPage, ticketsRoute } from '../public/ticketsview.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const now = Date.parse('2026-12-16T12:00:00.000Z')
const off: JiraState = { state: 'off', site: null, error: null, lastAttemptAt: '2026-12-16T11:59:00.000Z', lastSuccessAt: null, count: null, complete: null }

// the link is the stored url unless a test gives its own, as the server's ticketLinkOf does for a ticket with a url
const row = (key: string, over: Partial<TicketRow> = {}): TicketRow => {
  const base = {
    key, summary: `Invented ${key}`, status: 'In Progress', statusCategory: 'indeterminate', assignee: 'viewer', parent: null, url: `https://tickets.example.test/browse/${key}`, updated: '2026-12-16T09:00:00.000Z',
    fetchedAt: '2026-12-16T09:00:00.000Z', source: 'meeting', mine: true, done: false, prs: [], workItems: [], flags: [], notInLatestImport: false, person: null, ...over,
  }
  return { ...base, link: over.link !== undefined ? over.link : base.url }
}

const answer: TicketsAnswer = {
  jira: off,
  snapshotAt: '2026-12-16T09:00:00.000Z',
  jiraReadAt: null,
  csv: null,
  viewerName: null,
  viewerKnown: false,
  viewerMapped: false,
  csvAssignees: [],
  workItems: 'known',
  tickets: [
    row('ORB-1', { prs: [{ number: 101, title: 'Invented PR', url: 'https://github.com/octo-example/orbit/pull/101', state: 'merged' }], workItems: [{ id: 11, title: 'Invented item', stage: 'verify', stageLabel: 'Verify' }], flags: [{ kind: 'mergedNotDone', text: '#101 is merged, but the ticket is still In Progress.' }] }),
    row('ORB-2', { url: 'javascript:alert(1)', summary: '<b>Invented</b> markup' }),
    row('ORB-4', { url: null, link: 'https://tickets.example.test/browse/ORB-4', flags: [{ kind: 'noWorkItem', text: 'Assigned to you, and no work item carries it.' }] }),
    row('ORB-3', { assignee: 'Pat Example', mine: false, status: 'Done', statusCategory: 'done', done: true, flags: [{ kind: 'doneButOpen', text: 'The ticket is Done, but #102 is still open.' }] }),
  ],
}

test('the tab names where the tickets came from and how old they are: the snapshot with no jira.json, Jira when read, the reason when it could not be', () => {
  assert.equal(ticketsRoute, '/api/tickets')
  assert.equal(sourceLine(answer, now).text, 'From the intake snapshot, received 3h ago. Jira is not read directly until jira.json is made beside config.json.')
  assert.equal(sourceLine({ ...answer, snapshotAt: null }, now).text, 'No ticket has arrived yet: none came in an intake batch or a CSV import, and Jira is not read directly until jira.json is made beside config.json.')
  const ok: JiraState = { ...off, state: 'ok', site: 'https://tickets.example.test', lastSuccessAt: '2026-12-16T11:58:00.000Z', count: 3, complete: true }
  assert.deepEqual(sourceLine({ ...answer, jira: ok, jiraReadAt: '2026-12-16T11:58:00.000Z' }, now), { text: 'Read from Jira at https://tickets.example.test 2m ago, at each refresh.', problem: false })
  const failed: JiraState = { ...off, state: 'failed', site: 'https://tickets.example.test', error: 'Jira refused GET /rest/api/3/myself (401); check the email and token in jira.json' }
  assert.deepEqual(sourceLine({ ...answer, jira: failed, jiraReadAt: '2026-12-16T10:00:00.000Z' }, now), { text: 'Jira could not be read: Jira refused GET /rest/api/3/myself (401); check the email and token in jira.json. Shown as last read from Jira, read 2h ago and the intake snapshot, received 3h ago.', problem: true })
})

test('Needs attention stands above the rest with each flag under its ticket; a ticket links out to Jira only through the URL check, and nothing on the tab writes to Jira', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    assert.ok(navTabs.some((tab) => tab.key === 'tickets' && tab.path === 'tickets'))
    const root = browser.document.createElement('main')
    root.append(...ticketsPage(answer, { everyone: false }, now) as unknown as FakeElement[])
    assert.equal(root.querySelector('h1')!.textContent, 'Tickets')
    assert.equal(root.querySelector('[data-tickets-source]')!.textContent, sourceLine(answer, now).text)
    const groups = root.querySelectorAll('section[data-group]')
    assert.deepEqual(groups.map((group) => group.getAttribute('data-group')), ['tickets-attention', 'tickets-rest'])
    const keys = (group: FakeElement): (string | null)[] => group.querySelectorAll('tr[data-ticket]').map((tr) => tr.getAttribute('data-ticket'))
    // the viewer's tickets: ORB-3 is someone else's
    assert.deepEqual(keys(groups[0]!), ['ORB-1', 'ORB-4'])
    // a ticket that came with no url still links out, by the address the server gave it
    assert.equal(groups[0]!.querySelectorAll('tr[data-ticket]')[1]!.querySelector('a')!.getAttribute('href'), 'https://tickets.example.test/browse/ORB-4')
    assert.deepEqual(keys(groups[1]!), ['ORB-2'])
    const flagged = groups[0]!.querySelector('tr[data-ticket]')!
    assert.deepEqual(flagged.querySelectorAll('[data-flag]').map((flag) => [flag.getAttribute('data-flag'), flag.textContent]), [['mergedNotDone', '#101 is merged, but the ticket is still In Progress.']])
    const link = flagged.querySelector('a')!
    assert.deepEqual([link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel'), link.textContent], ['https://tickets.example.test/browse/ORB-1', '_blank', 'noopener', 'ORB-1'])
    assert.ok(flagged.querySelectorAll('a').some((anchor) => anchor.getAttribute('href') === '/work/11'))
    // a javascript: address is shown as text, and markup in a summary is text
    const unsafe = groups[1]!.querySelector('tr[data-ticket]')!
    assert.equal(unsafe.querySelectorAll('a').length, 0)
    assert.match(unsafe.textContent, /<b>Invented<\/b> markup/)
    // the only controls are the filter and Import CSV: no other button, form, or input
    assert.deepEqual(root.querySelectorAll('button').map((button) => button.textContent), ['Import CSV'])
    assert.equal(root.querySelectorAll('form').length, 0)
    assert.deepEqual(root.querySelectorAll('input').map((input) => input.getAttribute('data-tickets-everyone')), [''])
  } finally {
    browser.restore()
  }
})

test('Everyone\'s tickets shows the others\' too, and an empty tab says so', () => {
  assert.deepEqual(shownTickets(answer.tickets, { everyone: true }).map((ticket) => ticket.key), ['ORB-1', 'ORB-2', 'ORB-4', 'ORB-3'])
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    root.append(...ticketsPage(answer, { everyone: true }, now) as unknown as FakeElement[])
    const groups = root.querySelectorAll('section[data-group]')
    assert.deepEqual(groups[0]!.querySelectorAll('tr[data-ticket]').map((tr) => tr.getAttribute('data-ticket')), ['ORB-1', 'ORB-4', 'ORB-3'])
    const empty = browser.document.createElement('main')
    empty.append(...ticketsPage({ ...answer, tickets: [], workItems: 'unknown' }, { everyone: false }, now) as unknown as FakeElement[])
    assert.match(empty.textContent, /No ticket needs attention\./)
    assert.match(empty.textContent, /No ticket is assigned to you\./)
    assert.match(empty.textContent, /Work items are off or not read from Dispatch yet/)
  } finally {
    browser.restore()
  }
})

test('an assignee mapped to a person in Settings shows their avatar and alias, with Jira\'s name as the tooltip; an unmapped one shows as Jira names them', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const person = { login: 'pat-example', alias: 'Patty', initials: 'PE', color: '#0F766E', avatarUrl: '/api/avatar/pat-example' }
    const root = browser.document.createElement('main')
    root.append(...ticketsPage({ ...answer, tickets: [row('ORB-1', { assignee: 'Pat Example', person }), row('ORB-2', { assignee: 'Sam Example' }), row('ORB-3', { assignee: null })] }, { everyone: true }, now) as unknown as FakeElement[])
    const cells = root.querySelectorAll('[data-assignee]')
    assert.deepEqual(cells.map((cell) => cell.querySelector('.person-name')?.textContent ?? cell.textContent), ['Patty', 'Sam Example', 'unassigned'])
    assert.deepEqual(cells.map((cell) => cell.querySelectorAll('.avatar').length), [1, 0, 0])
    assert.equal(cells[0]!.querySelector('.person-name')!.getAttribute('title'), 'Pat Example')
    assert.equal(cells[0]!.querySelector('img')!.getAttribute('src'), '/api/avatar/pat-example')
  } finally {
    browser.restore()
  }
})
