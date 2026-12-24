// test/ui-board.test.ts
// the Board on the fake document (section 13 of DESIGN.md, The Board): a lane for each group of stages in the plan's order, each invented item's card in its lane with the reason it is there, its ticket and PR chips, and one primary action; Done drawn collapsed; Verify opening a note form; and the unlinked PRs below with Create work item and Attach
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WorkItemView, WorkList } from '../src/work.ts'
import { boardPage, itemsByLane } from '../public/boardview.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const dispatchOk = { state: 'ok', url: 'http://dispatch.example.test:4200', project: 'Invented Client', error: null, lastAttemptAt: null, lastSuccessAt: null } as const

const itemOf = (over: Partial<WorkItemView> & Pick<WorkItemView, 'id' | 'stage' | 'stageLabel' | 'lane' | 'reason' | 'action'>): WorkItemView => ({
  title: `Invented item ${over.id}`, ticketKey: null, ticketStatus: null, status: 'open', kind: 'work', parentId: null, ready: true, blockers: [], prs: [], links: [], updatedAt: null, fetchedAt: null, ...over,
})

const pr = (number: number, state: 'open' | 'draft' | 'merged') => ({ linkId: number, number, title: null, url: null, state, origin: 'auto' })

// one invented item per stage, each with the lane and reason the server gives it
const items: WorkItemView[] = [
  itemOf({ id: 1401, stage: 'needsYou', stageLabel: 'Needs you', lane: 'needsYou', reason: '#106 is approved and ready to merge.', action: { kind: 'merge', pr: 106 }, ticketKey: 'ORB-401', ticketStatus: 'In Progress', prs: [pr(106, 'open')] }),
  itemOf({ id: 1402, stage: 'needsYou', stageLabel: 'Needs you', lane: 'needsYou', reason: 'A Pit View run on #104 is waiting for your answer.', action: { kind: 'reply', pr: 104 }, prs: [pr(104, 'open')] }),
  itemOf({ id: 1403, stage: 'agentsWorking', stageLabel: 'Agents working', lane: 'agentsWorking', reason: 'A Pit View run on #107 is running.', action: { kind: 'open' }, prs: [pr(107, 'open')] }),
  itemOf({ id: 1404, stage: 'building', stageLabel: 'Building', lane: 'agentsWorking', reason: 'Building: #109 is still a draft.', action: { kind: 'open' }, prs: [pr(109, 'draft')] }),
  itemOf({ id: 1405, stage: 'waitingOnReview', stageLabel: 'Waiting on review', lane: 'waitingOnReview', reason: '#108 is open and waiting for review.', action: { kind: 'open' }, prs: [pr(108, 'open')] }),
  itemOf({ id: 1406, stage: 'ready', stageLabel: 'Ready', lane: 'readyToStart', reason: 'Dispatch marks it ready, and nothing is linked or started yet.', action: { kind: 'open' } }),
  itemOf({ id: 1407, stage: 'planned', stageLabel: 'Planned', lane: 'readyToStart', reason: 'Planned: Dispatch does not mark it ready, so it waits for you to look first.', action: { kind: 'open' }, ready: false }),
  itemOf({ id: 1408, stage: 'blocked', stageLabel: 'Blocked', lane: 'blocked', reason: 'Blocked: waits on #1.', action: { kind: 'open' }, ready: false }),
  itemOf({ id: 1409, stage: 'verify', stageLabel: 'Verify', lane: 'verify', reason: 'Every linked PR is merged (#99); check the result, then close the task.', action: { kind: 'verify' }, prs: [pr(99, 'merged')] }),
  itemOf({ id: 1410, stage: 'done', stageLabel: 'Done', lane: 'done', reason: 'The Dispatch task is done.', action: { kind: 'open' }, status: 'done' }),
]

const list: WorkList = { dispatch: dispatchOk, note: null, items, unlinked: [{ number: 113, title: 'Invented unlinked change', url: 'https://github.com/example/orbit/pull/113', tickets: [], reason: null }] }

const drawn = (state = { verify: null, doneOpen: false } as Parameters<typeof boardPage>[1]) => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  const root = browser.document.createElement('main')
  root.append(...boardPage(list, state) as unknown as FakeElement[])
  return { root, restore: browser.restore }
}

test('the Board draws the seven lanes in the plan\'s order, each card in its lane with the reason it is there', () => {
  const { root, restore } = drawn()
  try {
    assert.deepEqual(root.querySelectorAll('section.board-lane').map((lane) => lane.getAttribute('data-lane')), ['needsYou', 'agentsWorking', 'waitingOnReview', 'readyToStart', 'blocked', 'verify', 'done'])
    for (const item of items) {
      const lane = root.querySelector(`section.board-lane[data-lane="${item.lane}"]`)!
      const card = lane.querySelector(`article[data-work="${item.id}"]`)
      assert.ok(card !== null, `#${item.id} is in ${item.lane}`)
      assert.equal(card.querySelector('[data-reason]')!.textContent, item.reason, `#${item.id}`)
      assert.equal(card.querySelector('h3 a')!.getAttribute('href'), `/work/${item.id}`)
      // in no other lane
      assert.equal(root.querySelectorAll(`article[data-work="${item.id}"]`).length, 1)
    }
    // each lane's count is its cards
    assert.deepEqual(root.querySelectorAll('section.board-lane .section-count').map((count) => count.textContent), ['2', '2', '1', '2', '1', '1', '1'])
    assert.deepEqual([...itemsByLane(items).get('agentsWorking')!].map((item) => item.id), [1403, 1404])
  } finally {
    restore()
  }
})

test('a card shows its ticket with the Jira status, its PRs with their state, and one primary action: Merge and Reply open the PR, Verify verifies, and the rest open the item', () => {
  const { root, restore } = drawn()
  try {
    const card = (id: number): FakeElement => root.querySelector(`article[data-work="${id}"]`)!
    assert.equal(card(1401).querySelector('[data-ticket]')!.textContent, 'ORB-401 · In Progress')
    assert.match(card(1401).querySelector('[data-pr="106"]')!.textContent, /#106 open/)
    assert.match(card(1404).querySelector('[data-pr="109"]')!.textContent, /#109 draft/)
    const actions = (id: number): FakeElement[] => card(id).querySelector('.board-actions')!.children
    assert.deepEqual(items.map((item) => actions(item.id).length), items.map(() => 1))
    assert.deepEqual([actions(1401)[0]!.textContent, actions(1401)[0]!.getAttribute('data-open-pr')], ['Merge #106', '106'])
    assert.deepEqual([actions(1402)[0]!.textContent, actions(1402)[0]!.getAttribute('data-open-pr')], ['Reply on #104', '104'])
    assert.deepEqual([actions(1409)[0]!.textContent, actions(1409)[0]!.getAttribute('data-board-verify')], ['Verify', '1409'])
    assert.deepEqual([actions(1406)[0]!.textContent, actions(1406)[0]!.getAttribute('href')], ['Open', '/work/1406'])
  } finally {
    restore()
  }
})

test('Done is drawn collapsed until opened; an open Verify shows the note form in place of the action; the unlinked PRs take Create work item and Attach', () => {
  const closed = drawn()
  try {
    const done = closed.root.querySelector('section[data-lane="done"] details')!
    assert.equal(done.getAttribute('open'), null)
    assert.ok(done.querySelector('article[data-work="1410"]'))
    const unlinked = closed.root.querySelector('tr[data-unlinked="113"]')!
    assert.ok(unlinked.querySelector('[data-work-create="113"]') && unlinked.querySelector('[data-work-attach="113"]'))
  } finally {
    closed.restore()
  }
  const open = drawn({ verify: { id: 1409, note: 'Checked in QA', busy: false, error: 'Dispatch said no' }, doneOpen: true })
  try {
    assert.equal(open.root.querySelector('section[data-lane="done"] details')!.getAttribute('open'), '')
    const card = open.root.querySelector('article[data-work="1409"]')!
    assert.equal(card.querySelector('.board-actions'), null)
    const form = card.querySelector('form[data-verify-form="1409"]')!
    assert.equal((form.querySelector('textarea') as unknown as { value: string }).value, 'Checked in QA')
    assert.equal(form.querySelector('[role="status"]')!.textContent, 'Dispatch said no')
    assert.ok(form.querySelector('[data-verify-cancel="1409"]'))
    // only the item it was opened on shows it
    assert.ok(open.root.querySelector('article[data-work="1401"] .board-actions'))
  } finally {
    open.restore()
  }
})

test('with work items off, the Board says so above empty lanes', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    root.append(...boardPage({ ...list, dispatch: { ...dispatchOk, state: 'off' }, note: 'Work items are off: set the Dispatch URL and project under Settings, Dashboard, Work items.', items: [], unlinked: [] }, { verify: null, doneOpen: false }) as unknown as FakeElement[])
    assert.match(root.querySelector('.work-note')!.textContent, /Work items are off/)
    assert.equal(root.querySelectorAll('article.board-card').length, 0)
    assert.equal(root.querySelectorAll('section.board-lane').length, 7)
  } finally {
    browser.restore()
  }
})

test('the Settings page\'s Home page choice: PRs by default and left out of the file, Board saved as board, and a file that names prs keeps it', async () => {
  const { defaultConfig, validateConfig } = await import('../src/config.ts')
  const { homePageChoices, toConfig, toForm } = await import('../public/settings-form.ts')
  const { paneOfField } = await import('../public/settings-nav.ts')
  const makeId = (): string => 'id'
  assert.deepEqual(homePageChoices.map((choice) => choice.value), ['prs', 'board'])
  const base = defaultConfig()
  const form = toForm(base, makeId)
  assert.equal(form.homePage, 'prs')
  assert.equal(Object.hasOwn(toConfig(form, base), 'homePage'), false)
  const board = toConfig({ ...form, homePage: 'board' }, base)
  assert.equal(board.homePage, 'board')
  assert.equal(validateConfig(board).homePage, 'board')
  assert.equal(toForm(board, makeId).homePage, 'board')
  const named = validateConfig({ ...base, homePage: 'prs' })
  assert.equal(toConfig(toForm(named, makeId), named).homePage, 'prs')
  assert.throws(() => validateConfig({ ...base, homePage: 'work' }), /config\.homePage must be one of prs, board/)
  assert.equal(paneOfField('homePage'), 'dashboard')
})

test('a card\'s ticket key is a link to it in Jira in a new tab, and plain text with no address or one the page refuses; every card has a Plan lines button, its own by focus key', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const card = (ticketUrl: string | null) => {
      const root = browser.document.createElement('main')
      root.append(...boardPage({ ...list, items: [{ ...items[0]!, ticketUrl }] }, { verify: null, doneOpen: false }) as unknown as FakeElement[])
      return root.querySelector('article[data-work="1401"]')!
    }
    const linked = card('https://example.atlassian.net/browse/ORB-401')
    const chip = linked.querySelector('a[data-ticket="ORB-401"]')!
    assert.deepEqual([chip.getAttribute('href'), chip.getAttribute('target'), chip.getAttribute('rel'), chip.textContent, chip.getAttribute('data-focus-key')], ['https://example.atlassian.net/browse/ORB-401', '_blank', 'noopener', 'ORB-401 · In Progress', 'board-ticket:1401'])
    for (const url of [null, 'javascript:alert(1)']) {
      const plain = card(url)
      assert.equal(plain.querySelector('a[data-ticket]'), null)
      assert.equal(plain.querySelector('[data-ticket]')!.textContent, 'ORB-401 · In Progress')
    }
    const button = linked.querySelector('button[data-open-plan="1401"]')!
    assert.deepEqual([button.textContent, button.getAttribute('data-focus-key')], ['Plan lines', 'board-plan:1401'])
  } finally {
    browser.restore()
  }
})

// every element of a drawn Board that the keyboard can reach
const focusable = 'a, button, input, select, textarea, summary, [tabindex], [contenteditable]'

test('every focusable control a drawn Board has carries a focus key of its own, so a redraw can give it focus back', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const linkedUrl = 'https://example.atlassian.net/browse/ORB-401'
    // every card action, a ticket link, both Start buttons, an open Verify, the Done disclosure, and two unlinked PRs
    const every: WorkList = {
      ...list,
      items: [
        ...items.map((item) => ({ ...item, ticketKey: 'ORB-401', ticketUrl: linkedUrl })),
        itemOf({ id: 1411, stage: 'ready', stageLabel: 'Ready', lane: 'readyToStart', reason: 'Ready.', action: { kind: 'start' } }),
        itemOf({ id: 1412, stage: 'needsYou', stageLabel: 'Needs you', lane: 'needsYou', reason: 'A question.', action: { kind: 'reply', pr: null } }),
        itemOf({ id: 1413, stage: 'verify', stageLabel: 'Verify', lane: 'verify', reason: 'Merged.', action: { kind: 'verify' } }),
      ],
      unlinked: [...list.unlinked, { number: 114, title: 'Invented second change', url: 'https://github.com/example/orbit/pull/114', tickets: [], reason: null }],
    }
    const root = browser.document.createElement('main')
    root.append(...boardPage(every, { verify: { id: 1409, note: '', busy: false, error: '' }, doneOpen: true }) as unknown as FakeElement[])
    const controls = root.querySelectorAll(focusable)
    const said = (element: FakeElement): string => `${element.tag} "${element.textContent}" in #${element.closest('article')?.getAttribute('data-work') ?? 'no card'}`
    assert.ok(controls.length > 40, `${controls.length} controls`)
    assert.deepEqual(controls.filter((element) => (element.getAttribute('data-focus-key') ?? '') === '').map(said), [])
    const keys = controls.map((element) => element.getAttribute('data-focus-key'))
    assert.deepEqual(keys.filter((key, index) => keys.indexOf(key) !== index), [])
  } finally {
    browser.restore()
  }
})
