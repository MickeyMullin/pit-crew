// test/ui-context.test.ts
// what the drawer shows of the context rule (section 14 of DESIGN.md, The context rule): the Session line and the Start in a fresh session box of a Fix session's, Update branch's, and Resolve conflicts' confirmations, what each sends, the notice of a delivery that waits with its Stop waiting, and what each run started in. Invented data only
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ContextPreview, ContextPreviews } from '../src/context.ts'
import type { ContextAnswer } from '../src/contextroutes.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { openCache } from '../src/cache.ts'
import type { Run } from '../src/cache.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell, runView } from '../src/launcher.ts'
import { actionDoneText, actionRequest } from '../public/actionsview.ts'
import type { ActionConfirm } from '../public/actionsview.ts'
import { startRequest } from '../public/agent.ts'
import type { AgentCell } from '../public/agent.ts'
import { contextLine, waitNotice } from '../public/contextview.ts'
import { createDrawer } from '../public/drawer.ts'
import { noteText } from '../public/drawerview.ts'
import { installFakeBrowser, press, tick } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { openPage1, openPage2 } from './helpers.ts'

const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }
const nodes: readonly RawOpenPr[] = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
const pr101 = nodes.find((node) => node.number === 101)!
const forkText = 'Resumes the session that opened this PR, started Dec 14 in the desktop app, as a fork, on Claude.'
const packText = 'Starts in a new session on Claude with no prior context, only a pack Pit View assembles from the PR, its task, and its stored reports.'

const shown: ContextPreviews = {
  choice: { runner: 'claude', mode: 'fork', text: forkText, sessionKey: 'claude:a', cwd: '~/dev/orbit', cwdWhy: null, passed: [{ mode: 'resume', sessionKey: null, why: 'no session Pit View started is linked to this PR' }, { mode: 'fork', sessionKey: 'claude:b', why: 'its session file is gone' }] },
  fresh: { runner: 'claude', mode: 'fresh', text: packText, sessionKey: null, cwd: null, cwdWhy: null, passed: [] },
}
const handoffText = 'Starts in a new session on Codex with the handoff run 3 wrote at e37eacd.'
const onCodex: ContextPreview = { runner: 'codex', mode: 'handoff', text: handoffText, sessionKey: null, cwd: null, cwdWhy: null, passed: [{ mode: 'fork', sessionKey: 'claude:a', why: 'it is a Claude session and this start runs on Codex' }] }

const answerWith = (patch: Partial<ContextAnswer> = {}): ContextAnswer => ({
  number: 101, ...shown, on: { claude: shown, codex: { choice: onCodex, fresh: onCodex } },
  waiting: null, ended: null, starts: [], ...patch,
})
const waiting = { id: 3, label: 'Update branch', since: '2026-12-20T10:00:00.000Z', sessionKey: 'claude:a', text: 'Update branch waits for claude:a: it wrote to its file in the last 2 minutes. It starts once that session is quiet.' }

const fixRun = (): Run => {
  const cache = openCache({ path: ':memory:', clock: { now: () => Date.parse(scenario.now) } })
  const run = cache.createRun({
    repo: scenario.repo, number: 101, command: 'fix-pr', args: ['101'], label: 'Fix session', runner: 'claude', cwd: '~/dev/orbit', sessionId: 's-1', pid: 7, pidStartedAt: null,
    startedAt: scenario.now, lastStepAt: null, step: null, stepState: null, finishedAt: null, status: 'running', result: null, note: null, costUsd: null, resume: 'cd ~/dev/orbit && claude --resume s-1', posting: false,
  }, (id) => `~/runs/${id}`)
  cache.close()
  return run
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 6; turn++) await new Promise<void>((resolve) => setImmediate(resolve))
}

type Sent = { method: string, url: string, body: Record<string, unknown> | null }

// the real drawer on the fake page over PR 101, the viewer's own, with the context answer the server would give, which a test may change
const withDrawer = async (context: { current: ContextAnswer | null }, reply: { status: number, body: unknown }, run: (at: { root: FakeElement, sent: Sent[], said: string[], key: (key: string) => FakeElement | undefined, text: (name: string) => string }) => Promise<void>, history: Run[] = [], cell: Partial<AgentCell> = {}, held: Promise<void> | null = null): Promise<void> => {
  const sent: Sent[] = []
  const said: string[] = []
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    if (init?.method === 'POST' || init?.method === 'DELETE') {
      sent.push({ method: init.method, url: input, body: init.body === undefined ? null : JSON.parse(String(init.body)) as Record<string, unknown> })
      return json(reply.body, reply.status)
    }
    if (input.endsWith('/context')) await held
    if (input.endsWith('/context')) return context.current === null ? json({ error: 'invented' }, 500) : json(context.current)
    return input.endsWith('/runs') ? json(history.map(runView)) : json([])
  }) as typeof fetch)
  let close = (): void => {}
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const agent = { ...agentCell(pr101, config, history[0], undefined, null, null, undefined, history), ...cell } as AgentCell
    const row = {
      number: 101, section: 'mine', url: 'https://example.test/pull/101', title: 'Invented title', author: { login: scenario.viewer, alias: 'Vera' }, headRef: 'fix/webhook-retry', baseRef: 'main', primaryBase: true, headOid: 'a'.repeat(40), headSha: 'a'.repeat(40),
      merge: { state: 'conflicts', label: 'Conflicts' }, issues: [{ kind: 'conflicts', label: 'Conflicts' }], group: 'changesRequested', agent,
    } as unknown as OpenRow
    const drawer = createDrawer({
      root: root as unknown as HTMLElement, token: 't', nowMs: () => Date.parse(scenario.now), rowOf: (n) => n === 101 ? row : undefined, repo: () => scenario.repo, viewer: () => scenario.viewer,
      say: (text) => said.push(text), reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined }, sweepLink: () => null, openSweep: () => undefined,
    })
    close = () => drawer.close()
    drawer.open(101, { key: 'agent:101', number: 101 })
    await settle()
    await run({
      root, sent, said,
      key: (key) => root.querySelectorAll('button').filter((button) => button.getAttribute('data-focus-key') === key)[0],
      text: (name) => root.querySelector(`[data-confirm="${name}"]`)?.textContent ?? '',
    })
  } finally {
    close()
    fake.restore()
  }
}

for (const [name, open, expected] of [
  ['Fix session', 'start:fix', { kind: 'fix' }],
  ['Update branch', 'action:update', { action: 'update' }],
  ['Resolve conflicts', 'action:resolveConflicts', { action: 'resolveConflicts' }],
] as const) {
  test(`${name}'s confirmation says which session it would start in and why another is passed over; the fresh box changes the line and is what is sent`, () => withDrawer({ current: answerWith() }, { status: 200, body: { id: 9, context: { mode: 'fresh', text: 'Started in a new session with the handoff.' } } }, async ({ root, sent, said, key, text }) => {
    press(key(open)!)
    await settle()
    assert.equal(text('context'), forkText)
    assert.equal(text('context-passed'), 'Not forked: claude:b, since its session file is gone.')
    tick(root.querySelector('input[name="drawer-context-fresh"]') as FakeElement)
    assert.equal(text('context'), packText)
    assert.equal(text('context-passed'), '')
    press(key('confirm-go')!)
    await settle()
    const body = sent[0]!.body!
    assert.equal(body.freshSession, true)
    for (const [field, value] of Object.entries(expected)) assert.equal(body[field], value)
    // the words are the server's, of the mode the start really used
    assert.match(said.at(-1) ?? '', /Started in a new session with the handoff\./)
  }))
}

test('a start with the box left alone sends no freshSession, and a preview that cannot be read says so and still lets it start', () => withDrawer({ current: null }, { status: 200, body: { id: 9 } }, async ({ sent, key, text }) => {
  press(key('start:fix')!)
  await settle()
  assert.match(text('context'), /cannot be read now\. The start chooses/)
  press(key('confirm-go')!)
  await settle()
  assert.equal('freshSession' in sent[0]!.body!, false)
}))

test('a delivery that waits is shown with Stop waiting, which ends it, and one that ended says why', async () => {
  const context = { current: answerWith({ waiting }) }
  await withDrawer(context, { status: 200, body: { number: 101, stopped: true } }, async ({ root, sent, key }) => {
    const notice = () => root.querySelector('[data-context-wait]')?.textContent ?? ''
    assert.match(notice(), /Update branch waits for claude:a/)
    context.current = answerWith({ ended: { label: 'Update branch', at: scenario.now, why: 'you stopped the wait' } })
    press(key('context-stop')!)
    await settle()
    assert.deepEqual(sent, [{ method: 'DELETE', url: '/api/deliver/101', body: null }])
    assert.equal(notice(), 'Update branch did not start: you stopped the wait.')
    assert.equal(key('context-stop'), undefined)
  })
})

test('a run\'s card and its line say what the run really started in', () => {
  const run = fixRun()
  const text = 'Resumed the session that opened this PR, started Dec 14 in the desktop app, as a fork, on Claude.'
  const starts: ContextAnswer['starts'] = [{ runner: 'claude', retryOf: null, runId: run.id, mode: 'fork', text, sessionKey: 'claude:a', parentKey: 'claude:a', cwd: '~/dev/orbit', cwdWhy: null, passed: [] }]
  return withDrawer({ current: answerWith({ starts }) }, { status: 200, body: {} }, async ({ root }) => {
    assert.ok((root.textContent ?? '').includes(text))
  }, [run])
})

test('the pure words: the requests, a wait\'s answer, and a state not read yet', () => {
  const ask: ActionConfirm = { type: 'action', action: 'update', repo: scenario.repo, viewer: scenario.viewer, reviewer: '', headSha: 'a'.repeat(40), baseRef: 'main' }
  const body = (request: { init: { body?: string } }) => JSON.parse(request.init.body ?? '{}') as Record<string, unknown>
  assert.equal('freshSession' in body(actionRequest(101, ask, 't')), false)
  assert.equal(body(actionRequest(101, { ...ask, freshSession: true }, 't')).freshSession, true)
  assert.equal('freshSession' in body(startRequest(101, 'fix', 'claude', scenario.repo, scenario.viewer, 't')), false)
  assert.equal(actionDoneText(101, ask, [], { text: waiting.text, waits: true }), `#101: ${waiting.text}`)
  assert.equal(contextLine({ state: 'loading' }, false).text, 'Reading which session it would start in…')
  assert.equal(waitNotice({ state: 'ready', answer: answerWith() }), null)
})

test('the Runner choice holds a Fix session to a provider: the command, the model, and the Session line follow it, and the request names it', () => withDrawer({ current: answerWith() }, { status: 200, body: { id: 9 } }, async ({ root, sent, key, text }) => {
  press(key('start:fix')!)
  await settle()
  const picks = () => root.querySelectorAll('input[name="drawer-provider"]') as unknown as FakeElement[]
  assert.deepEqual(picks().map((input) => [input.getAttribute('value'), input.checked]), [['', true], ['claude', false], ['codex', false]])
  assert.match(text('command'), /^\/fix-pr 101/)
  tick(picks()[2]!)
  assert.match(text('command'), /^\$fix-pr 101/)
  assert.equal(text('context'), handoffText)
  assert.equal(text('context-passed'), 'Not forked: claude:a, since it is a Claude session and this start runs on Codex.')
  press(key('confirm-go')!)
  await settle()
  assert.deepEqual([sent[0]!.body!.kind, sent[0]!.body!.runner], ['fix', 'codex'])
}))

test('left to the context rule, the confirmation shows the provider the preview names, and the request names none', () => withDrawer({ current: answerWith({ choice: onCodex }) }, { status: 200, body: { id: 9 } }, async ({ sent, key, text }) => {
  press(key('action:update')!)
  await settle()
  assert.equal(text('action-model'), 'Codex · Codex default')
  assert.equal(text('context'), handoffText)
  press(key('confirm-go')!)
  await settle()
  assert.equal('runner' in sent[0]!.body!, false)
}))

for (const [name, open, line, models] of [
  ['Fix session', 'start:fix', 'model', { claude: 'Opus', codex: 'gpt-6.1-terra' }],
  ['Update branch', 'action:update', 'action-model', { claude: 'Opus', codex: 'gpt-6.1-terra' }],
  ['Resolve conflicts', 'action:resolveConflicts', 'action-model', { claude: 'Opus', codex: 'gpt-6.1-terra' }],
] as const) {
  test(`${name}'s Model line names the runner and the model before Start is pressed, and follows the Runner choice`, () => withDrawer({ current: answerWith() }, { status: 200, body: { id: 9 } }, async ({ root, key, text }) => {
    press(key(open)!)
    await settle()
    const pick = (at: number): void => tick((root.querySelectorAll('input[name="drawer-provider"]') as unknown as FakeElement[])[at]!)
    assert.equal(text(line), 'Claude · Opus')
    pick(2)
    assert.equal(text(line), 'Codex · gpt-6.1-terra')
    pick(1)
    assert.equal(text(line), 'Claude · Opus')
  }, [], { models }))

  test(`${name}'s Model line names both runners' models while the preview is read, and when it cannot be`, async () => {
    const both = 'Claude · Opus or Codex · gpt-6.1-terra, whichever knows the PR'
    let answer = (): void => {}
    const held = new Promise<void>((resolve) => { answer = resolve })
    await withDrawer({ current: answerWith() }, { status: 200, body: { id: 9 } }, async ({ key, text }) => {
      press(key(open)!)
      await settle()
      assert.equal(text(line), both)
      assert.equal(key('confirm-go')!.disabled, false)
      answer()
      await settle()
      assert.equal(text(line), 'Claude · Opus')
    }, [], { models }, held)
    await withDrawer({ current: null }, { status: 200, body: { id: 9 } }, async ({ key, text }) => {
      press(key(open)!)
      await settle()
      assert.equal(text(line), both)
      assert.equal(key('confirm-go')!.disabled, false)
    }, [], { models })
  })
}

test('while Claude lacks update-pr, Update branch and Resolve conflicts name Codex and its session, and a Fix session still names Claude', () => withDrawer({ current: answerWith() }, { status: 200, body: { id: 9 } }, async ({ key, text }) => {
  for (const open of ['action:update', 'action:resolveConflicts']) {
    press(key(open)!)
    await settle()
    assert.equal(text('action-model'), 'Codex · Codex default')
    assert.equal(text('context'), handoffText)
    press(key('confirm-cancel')!)
    await settle()
  }
  press(key('start:fix')!)
  await settle()
  assert.equal(text('model'), 'Claude · Sonnet')
  assert.equal(text('context'), forkText)
}, [], { updateCommandMissing: 'Invented reason' }))

for (const open of ['action:update', 'action:resolveConflicts']) {
  // the refusal comes from the row, so it holds with the preview read and with one that cannot be
  for (const [when, current] of [['read', answerWith()], ['not readable', null]] as const) {
    test(`while Claude lacks update-pr, ${open} held to Claude is refused with the reason and sends nothing, and Codex can be picked instead, with the preview ${when}`, () => withDrawer({ current }, { status: 200, body: { id: 9 } }, async ({ root, sent, key, text }) => {
      press(key(open)!)
      await settle()
      const pick = (at: number): void => tick((root.querySelectorAll('input[name="drawer-provider"]') as unknown as FakeElement[])[at]!)
      assert.equal(key('confirm-go')!.disabled, false)
      pick(1)
      assert.equal(text('refusal'), 'The invented reason.')
      assert.equal(text('action-model'), 'None, since it cannot start now')
      if (current !== null) assert.equal(text('context'), 'Cannot start now: the invented reason.')
      assert.equal(key('confirm-go')!.disabled, true)
      press(key('confirm-go')!)
      await settle()
      assert.equal(sent.length, 0)
      pick(2)
      assert.equal(text('refusal'), '')
      assert.equal(text('action-model'), 'Codex · Codex default')
      assert.equal(key('confirm-go')!.disabled, false)
      press(key('confirm-go')!)
      await settle()
      assert.equal(sent[0]!.body!.runner, 'codex')
    }, [], { updateCommandMissing: 'the invented reason' }))
  }
}

test('Update branch held to a provider sends it, and a preview in which no provider can run refuses the start', async () => {
  await withDrawer({ current: answerWith() }, { status: 200, body: { id: 9 } }, async ({ root, sent, key }) => {
    press(key('action:update')!)
    await settle()
    tick((root.querySelectorAll('input[name="drawer-provider"]') as unknown as FakeElement[])[2]!)
    press(key('confirm-go')!)
    await settle()
    assert.deepEqual([sent[0]!.body!.action, sent[0]!.body!.runner], ['update', 'codex'])
  })
  const none: ContextPreview = { ...onCodex, runner: null, mode: 'none', text: 'Cannot start now: Claude is out; Codex is out.' }
  await withDrawer({ current: answerWith({ choice: none, fresh: none }) }, { status: 200, body: { id: 9 } }, async ({ sent, key, text }) => {
    press(key('start:fix')!)
    await settle()
    assert.equal(text('context'), none.text)
    assert.equal(text('refusal'), none.text)
    assert.equal(key('confirm-go')!.disabled, true)
    press(key('confirm-go')!)
    await settle()
    assert.deepEqual(sent, [])
    press(key('confirm-cancel')!)
    press(key('action:update')!)
    await settle()
    assert.equal(text('action-model'), 'None, since it cannot start now')
    assert.equal(key('confirm-go')!.disabled, true)
  })
})

test('a run its provider stopped says so in the drawer\'s words, with what became of its work', () => {
  assert.equal(noteText('providerLimit: You\'ve hit your weekly limit; run 8 took its work over on Codex'), 'The provider stopped the run at a usage limit: You\'ve hit your weekly limit; run 8 took its work over on Codex')
  assert.match(noteText('modelUnavailable: Invented')!, /model is not available: Invented/)
})
