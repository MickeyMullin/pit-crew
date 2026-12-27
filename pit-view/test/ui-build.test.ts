// test/ui-build.test.ts
// builds on the pages (section 13 of DESIGN.md, Builds), on the fake document: the Start button on a card and on an item's page, the Build panel in each of a build's states, and the requests they send. Everything named is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BuildView } from '../src/buildstore.ts'
import { buildLabels, buildRunners as serverRunners } from '../src/providers.ts'
import type { WorkItemDetail, WorkItemView, WorkList } from '../src/work.ts'
import { boardPage } from '../public/boardview.ts'
import type { BoardState } from '../public/boardview.ts'
import { buildPanel, buildRunners, emptyBuildPanel } from '../public/buildview.ts'
import type { BuildPanel } from '../public/buildview.ts'
import { answerBuild, readBuilds, startBuild, stopBuild } from '../public/workapi.ts'
import { workItemPage } from '../public/workview.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const nowMs = Date.parse('2026-10-26T14:00:00.000Z')
const noRequest = (() => Promise.reject(new Error('no request'))) as typeof fetch

const itemOf = (over: Partial<WorkItemView> = {}): WorkItemView => ({
  id: 1501, title: 'Invented search', ticketKey: null, ticketStatus: null, status: 'open', kind: 'work', parentId: null, ready: true, blockers: [], prs: [], links: [], updatedAt: null, fetchedAt: null,
  stage: 'ready', stageLabel: 'Ready', lane: 'readyToStart', reason: 'Dispatch marks it ready, and nothing is linked or started yet.', action: { kind: 'start' }, ...over,
})
const buildOf = (over: Partial<BuildView> = {}): BuildView => ({
  id: 5, repo: 'octo-example/orbit', dispatchId: 1501, actor: 'owner', kind: 'start', continues: null, runner: 'claude', model: 'sonnet', provider: null, modelSource: 'slot', modelNotice: null, size: null, status: 'running', branch: 'feat/invented-search', base: 'main', baseSha: 'a'.repeat(40), worktree: '~/agents/worktrees/orbit-feat-invented-search', dir: '~/runs/5',
  sessionId: 's-1', startedAt: '2026-10-26T13:00:00.000Z', finishedAt: null, pr: null, summary: null, question: null, answer: null, note: null, costUsd: null, reviewWanted: false, reviewRun: null, reviewNote: null, untold: 0, resume: null, ...over,
})

const drawn = <T>(draw: () => (HTMLElement | null)[], look: (root: FakeElement) => T): T => {
  const browser = installFakeBrowser(noRequest)
  try {
    const root = browser.document.createElement('main')
    root.append(...draw().filter((part) => part !== null) as unknown as FakeElement[])
    return look(root)
  } finally {
    browser.restore()
  }
}
const panelOf = <T>(item: Partial<WorkItemView>, state: Partial<BuildPanel>, look: (root: FakeElement) => T): T =>
  drawn(() => [buildPanel(itemOf(item), { ...emptyBuildPanel(), ...state }, nowMs)], look)
const starts = (root: FakeElement): (string | null | boolean)[][] => root.querySelectorAll('[data-build-start]').map((button) => [button.textContent, button.getAttribute('data-build-start'), button.getAttribute('disabled') !== null])

test('the page\'s provider names are the server\'s, in the plan\'s order', () => {
  assert.deepEqual(buildRunners.map((each) => each.runner), [...serverRunners])
  for (const { runner, label } of buildRunners) assert.equal(label, buildLabels[runner])
})

test('a card that can start offers one Start, and no other card does; while one is on its way every Start waits, and a refusal stays on its own card', () => {
  const list: WorkList = { dispatch: { state: 'ok', url: null, project: null, error: null, lastAttemptAt: null, lastSuccessAt: null }, note: null, unlinked: [], items: [itemOf(), itemOf({ id: 1502 }), itemOf({ id: 1503, action: { kind: 'open' }, ready: false })] }
  const board = <T>(start: BoardState['start'], look: (root: FakeElement) => T): T => drawn(() => boardPage(list, { verify: null, doneOpen: false, start: start ?? null }, nowMs), look)
  board(null, (root) => {
    assert.deepEqual(starts(root), [['Start…', '1501', false], ['Start…', '1502', false]])
    assert.equal(root.querySelector('article[data-work="1503"] .board-actions')!.textContent, 'Open')
  })
  board({ id: 1501, runner: 'codex', error: '' }, (root) => {
    assert.deepEqual(starts(root), [['Starting in Codex…', '1501', true], ['Start…', '1502', true]])
  })
  board({ id: 1501, runner: null, error: 'Codex is signed out' }, (root) => {
    assert.match(root.querySelector('article[data-work="1501"]')!.textContent, /Codex is signed out/)
    assert.doesNotMatch(root.querySelector('article[data-work="1502"]')!.textContent, /signed out/)
    assert.ok(starts(root).every(([, , disabled]) => disabled === false))
  })
})

test('a card whose build asks sends Reply to the item\'s page, where the answer box is', () => {
  const list: WorkList = { dispatch: { state: 'ok', url: null, project: null, error: null, lastAttemptAt: null, lastSuccessAt: null }, note: null, unlinked: [], items: [itemOf({ stage: 'needsYou', stageLabel: 'Needs you', lane: 'needsYou', reason: 'The build on Claude stopped with a question: Which?', action: { kind: 'reply', pr: null } })] }
  drawn(() => boardPage(list, { verify: null, doneOpen: false }, nowMs), (root) => {
    const action = root.querySelector('[data-lane="needsYou"] .board-actions')!.children[0]!
    assert.equal(action.getAttribute('href'), '/work/1501')
  })
})

test('the item\'s page has the Build panel only when there is a build or one can start, and offers Start there', () => {
  assert.equal(panelOf({ action: { kind: 'open' } }, { builds: [] }, (root) => root.children.length), 0)
  panelOf({}, { builds: [] }, (root) => {
    assert.deepEqual(starts(root).map(([text]) => text), ['Start…'])
    assert.match(root.textContent, /No build has run on this item\./)
  })
  panelOf({}, { problem: 'Pit View did not answer' }, (root) => assert.match(root.textContent, /The builds could not be read: Pit View did not answer/))
  // on the page itself, with the item's other panels
  const item: WorkItemDetail = { ...itemOf(), removedLinks: [] }
  drawn(() => workItemPage({ item, task: { state: 'failed', error: 'down' }, repo: 'octo-example/orbit', nowMs, attachError: '', busyItems: new Set(), build: { ...emptyBuildPanel(), builds: [] } }), (root) => {
    assert.equal(root.querySelectorAll('[data-panel="build"] [data-build-start]').length, 1)
  })
})

test('a running build shows its provider, model, branch, and Stop; a finished one its summary and the review it went to; a failed one why, with Start beside it', () => {
  const open = { action: { kind: 'open' } as const }
  panelOf(open, { builds: [buildOf({ modelNotice: 'Dispatch suggests a small model.', untold: 2 })] }, (root) => {
    assert.equal(root.querySelector('[data-build-status]')!.getAttribute('data-build-status'), 'running')
    for (const words of [/Claude · sonnet/, /feat\/invented-search/, /~\/agents\/worktrees\/orbit-feat-invented-search/, /Dispatch suggests a small model\./, /Dispatch has not been told of all of this yet/]) assert.match(root.textContent, words)
    assert.equal(root.querySelector('[data-build-stop]')!.getAttribute('data-build-stop'), '5')
    assert.equal(root.querySelector('[data-build-answer-form]'), null)
    assert.equal(starts(root).length, 0)
  })
  panelOf(open, { builds: [buildOf({ status: 'done', pr: 103, summary: 'Adds the invented search.', reviewRun: 44 })] }, (root) => {
    assert.match(root.textContent, /Adds the invented search\./)
    assert.match(root.textContent, /Its PR went to a review, run 44\./)
    assert.equal(root.querySelector('[data-build-stop]'), null)
  })
  panelOf(open, { builds: [buildOf({ status: 'done', pr: 103, reviewNote: 'claude is signed out' })] }, (root) => assert.match(root.textContent, /No review was started on its PR: claude is signed out/))
  panelOf(open, { builds: [buildOf({ status: 'done', pr: 103, reviewWanted: true, reviewNote: 'claude is signed out' })] }, (root) => assert.match(root.textContent, /The review of its PR has not started yet, and is looked at again at each refresh: claude is signed out/))
  panelOf({}, { builds: [buildOf({ id: 6, kind: 'retry', runner: 'codex', model: null, status: 'failed', note: 'timedOut: it ran past 240 minutes' }), buildOf({ status: 'failed', note: 'Its work went on in a Codex session' })] }, (root) => {
    assert.equal(starts(root).length, 1)
    assert.equal(root.querySelector('[data-build-note]')!.textContent, 'timedOut: it ran past 240 minutes')
    assert.match(root.textContent, /Codex · took over from the other provider/)
    const earlier = root.querySelector('details.build-earlier')!
    assert.match(earlier.textContent, /Earlier sessions \(1\)/)
    assert.deepEqual(earlier.querySelectorAll('[data-build]').map((row) => row.getAttribute('data-build')), ['5'])
  })
})

test('a build with a question shows it as text with an answer box and a way to give up, keeps what is typed, and says a refusal', () => {
  const asked = buildOf({ status: 'needsInput', question: 'Rank <b>near</b> misses lower?' })
  const item = { action: { kind: 'reply', pr: null } as const }
  panelOf(item, { builds: [asked], answer: 'Yes, below.', error: 'the build could not go on' }, (root) => {
    assert.match(root.querySelector('[data-build-question]')!.textContent, /Rank <b>near<\/b> misses lower\?/)
    assert.equal(root.querySelector('[data-build-question] .work-body b'), null)
    const form = root.querySelector('form[data-build-answer-form="5"]')!
    assert.equal((form.querySelector('textarea[data-build-answer="5"]') as unknown as { value: string }).value, 'Yes, below.')
    assert.equal(root.querySelector('label')!.getAttribute('for'), form.querySelector('textarea')!.getAttribute('id'))
    assert.equal(form.querySelector('[data-build-stop="5"]')!.textContent, 'Give up on this build')
    assert.equal(root.querySelector('[role="status"].work-form-status')!.textContent, 'the build could not go on')
    assert.equal(starts(root).length, 0)
  })
  panelOf(item, { builds: [asked], busy: 'answer' }, (root) => {
    assert.ok(root.querySelectorAll('form button').every((button) => button.getAttribute('disabled') !== null))
    assert.match(root.querySelector('form')!.textContent, /Sending…/)
  })
})

test('the page starts, reads, answers, and stops a build with the requests the routes take, each write with the page\'s token', async () => {
  const asked: { url: string, method: string, token: string | null, body: unknown }[] = []
  const browser = installFakeBrowser((async (url: string, init?: RequestInit) => {
    asked.push({ url, method: init?.method ?? 'GET', token: new Headers(init?.headers).get('X-Pit-View-Token'), body: init?.body == null ? null : JSON.parse(String(init.body)) })
    return { ok: true, status: 200, json: async () => ({ builds: [] }) }
  }) as unknown as typeof fetch)
  try {
    await startBuild('page-token', 1501, 'codex')
    await startBuild('page-token', 1501, 'claude', 'opus')
    await startBuild('page-token', 1501, 'hermes', 'router-new', true)
    await readBuilds(1501)
    await answerBuild('page-token', 5, '  Yes, below. ')
    await stopBuild('page-token', 5)
  } finally {
    browser.restore()
  }
  assert.deepEqual(asked.map(({ method, url, token }) => [method, url, token]), [['POST', '/api/work/1501/start', 'page-token'], ['POST', '/api/work/1501/start', 'page-token'], ['POST', '/api/work/1501/start', 'page-token'], ['GET', '/api/work/1501/builds', null], ['POST', '/api/builds/5/answer', 'page-token'], ['POST', '/api/builds/5/stop', 'page-token']])
  assert.deepEqual([asked[0]!.body, asked[1]!.body, asked[2]!.body, asked[4]!.body], [{ runner: 'codex' }, { runner: 'claude', model: 'opus' }, { runner: 'hermes', model: 'router-new', trial: true }, { answer: 'Yes, below.' }])
})

test('a build on Gemini or OpenRouter is named so, and only a session nothing scans carries its resume command here', () => {
  panelOf({ action: { kind: 'open' } }, { builds: [buildOf({ runner: 'agy', model: 'gem-a-high', resume: 'cd ~/w && agy --conversation c-1' })] }, (root) => {
    assert.match(root.textContent, /Gemini · gem-a-high/)
    assert.match(root.querySelector('[data-build-resume]')!.textContent, /agy --conversation c-1/)
  })
  panelOf({ action: { kind: 'open' } }, { builds: [buildOf({ runner: 'hermes', model: 'maker/model-a' })] }, (root) => {
    assert.match(root.textContent, /OpenRouter · maker\/model-a/)
    assert.equal(root.querySelector('[data-build-resume]'), null)
  })
})
