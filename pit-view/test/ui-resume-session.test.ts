// test/ui-resume-session.test.ts
// what the drawer shows of a re-review's session (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session): the start options that would resume, the confirmation's Start in a fresh session box and command line, the request it sends, and the line each run card shows. Invented data only
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openCache } from '../src/cache.ts'
import type { NewRun, Run } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config, RunRunner } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell, resumedArgs, runView, startOptions, withCarried } from '../src/launcher.ts'
import type { HermesState } from '../src/openrouter.ts'
import { startRequest } from '../public/agent.ts'
import type { AgentCell } from '../public/agent.ts'
import { createDrawer } from '../public/drawer.ts'
import { autoRunRows, modelsLine, resumedArgsShown, runRows, sessionLine, startConfirmModel } from '../public/drawerview.ts'
import { installFakeBrowser, press, tick } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { openPage1, openPage2, reviewResult } from './helpers.ts'
import { scenario } from './fixtures/scenario.ts'

const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }
const nodes: readonly RawOpenPr[] = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
const prOf = (number: number): RawOpenPr => {
  const pr = nodes.find((candidate) => candidate.number === number)
  assert.ok(pr !== undefined, `fixture PR #${number}`)
  return pr
}

const earlierSession = '11111111-2222-4333-8444-555555555555'

// an earlier review of the PR that ended, as the cache holds it
const earlierRun = (patch: Partial<NewRun> = {}): Run => {
  const cache = openCache({ path: ':memory:', clock: { now: () => Date.parse(scenario.now) } })
  const number = patch.number ?? 106
  const run = cache.createRun({
    repo: scenario.repo, number, command: 'review-pr', args: [String(number), '--no-post'], label: 'Re-review', runner: 'claude', cwd: '~/dev/orbit',
    sessionId: earlierSession, pid: 77, pidStartedAt: null, startedAt: '2026-10-20T10:00:00.000Z', lastStepAt: null, step: null, stepState: null,
    finishedAt: '2026-10-20T10:20:00.000Z', status: 'done', result: reviewResult({ target: { repo: scenario.repo, pr: number } }) as unknown as Run['result'], note: null, costUsd: null,
    resume: `cd ~/dev/orbit && claude --resume ${earlierSession}`, posting: false,
    models: { roles: [{ role: 'reviewer', id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus', fallback: false, outcome: null }], degraded: false },
    ...patch,
  }, (id) => `~/.local/state/pit-view/runs/${id}`)
  cache.close()
  return run
}

const cellWith = (number: number, history: Run[]): AgentCell => agentCell(prOf(number), config, history[0], undefined, null, null, undefined, history) as AgentCell
const rowOf = (number: number): Pick<OpenRow, 'number' | 'title' | 'headRef'> => ({ number, title: 'Invented title', headRef: 'feat/a' })

test('a review-pr start of a PR with an earlier review session says it would resume that session, on its runner and model, with the flags it carries; a start of a PR without one, and every other start, does not', () => {
  const earlier = earlierRun()
  const starts = startOptions(prOf(106), config, { position: 1, size: 2 }, false, null, [earlier])
  const byKind = new Map(starts.map((option) => [option.kind, option]))
  const { posts, ...resumable } = byKind.get('default')?.resumable ?? {}
  assert.deepEqual(resumable, { runId: earlier.id, sessionId: earlierSession, runner: 'claude', model: 'opus', text: 'Opus (Claude Code)', carried: ['--no-post'] })
  // the carried --no-post is what the start runs with, so its post line is the one of a run that posts nothing
  assert.equal(posts?.kind, 'nothing')
  assert.equal(byKind.get('default')?.posts.kind, 'review')
  // a review in tandem never resumes a session, on any runner (Launching runs, Resuming a re-review's session, A review in tandem)
  assert.equal(byKind.get('tandem')?.resumable, undefined)
  assert.equal(byKind.get('stack')?.resumable, undefined)
  assert.equal(startOptions(prOf(113), config, null, false).every((option) => option.resumable === undefined), true)
  // the plain start resumes a session that ran on Codex, and the tandem start does not
  const codex = earlierRun({ runner: 'codex', sessionId: 'codex-thread-1', models: null })
  const codexStarts = new Map(startOptions(prOf(106), config, null, false, null, [codex]).map((option) => [option.kind, option]))
  assert.equal(codexStarts.get('tandem')?.resumable, undefined)
  assert.equal(codexStarts.get('default')?.resumable?.runner, 'codex')
  // and when the PR's latest review session is a review in tandem's, no start offers to resume it
  const tandem = earlierRun({ args: ['106', '--tandem'], label: 'Tandem re-review' })
  assert.equal(startOptions(prOf(106), config, null, false, null, [tandem]).every((option) => option.resumable === undefined), true)
  // agy has no headless resume form, so nothing offers to resume its session
  const agy = earlierRun({ runner: 'agy', sessionId: 'agy-conv', models: { roles: [{ role: 'reviewer', id: 'gemini-4-neon-medium', runner: 'agy', provider: 'google', model: 'gemini-4-neon-medium', fallback: false, outcome: null }], degraded: false } })
  assert.equal(startOptions(prOf(106), config, null, false, null, [agy]).every((option) => option.resumable === undefined), true)
})

test('the confirmation of a start that would resume shows Start in a fresh session, unchecked, and a command line that names the session and the run it resumes; checked, it shows the fresh start instead', () => {
  const earlier = earlierRun()
  const cell = cellWith(106, [earlier])
  const resumed = startConfirmModel(rowOf(106), cell, 'default', 'claude')
  assert.ok(resumed !== null)
  assert.deepEqual(resumed.freshBox, { label: 'Start in a fresh session', detail: resumed.freshBox?.detail, checked: false })
  assert.match(resumed.freshBox?.detail ?? '', /as a first review does/)
  assert.equal(resumed.command, `/review-pr 106 --no-post`)
  assert.equal(resumed.session, `Resumes session 11111111 of run ${earlier.id} on Opus (Claude Code), as a re-review of the current head. The runner and model below apply only if it starts fresh.`)
  const fresh = startConfirmModel(rowOf(106), cell, 'default', 'claude', false, undefined, false, undefined, undefined, false, true)
  assert.ok(fresh !== null)
  assert.equal(fresh.freshBox?.checked, true)
  assert.equal(fresh.command, '/review-pr 106')
  assert.equal(fresh.session, `Starts in a fresh session; the session of run ${earlier.id} is not resumed.`)
  // a PR with no earlier review session has neither the box nor the line
  const first = startConfirmModel(rowOf(113), cellWith(113, []), 'default', 'claude')
  assert.equal(first?.freshBox, null)
  assert.equal(first?.session, null)
})

test('the start request carries freshSession only when the box is checked', () => {
  const body = (fresh: boolean): Record<string, unknown> => JSON.parse(String(startRequest(106, 'default', 'claude', scenario.repo, scenario.viewer, 't', false, undefined, false, undefined, undefined, undefined, fresh).init.body)) as Record<string, unknown>
  assert.equal(body(true).freshSession, true)
  assert.equal('freshSession' in body(false), false)
})

test('a run\'s line names how its session started: resumed from an earlier run, or fresh with the reason; nothing for a run that found no earlier session', () => {
  assert.equal(sessionLine({ mode: 'resumed', fromRun: 12, fromSession: earlierSession, runner: 'claude', model: 'opus', baseCostUsd: 0.5 }), 'Resumed the session of run 12')
  assert.equal(sessionLine({ mode: 'fresh', reason: 'session too large to resume', fromRun: 12 }), 'Fresh session: session too large to resume')
  assert.equal(sessionLine(null), null)
  assert.equal(sessionLine(undefined), null)
  const resumed = { ...earlierRun(), id: 31, sessionStart: { mode: 'resumed' as const, fromRun: 12, fromSession: earlierSession, runner: 'claude' as const, model: 'opus', baseCostUsd: 0.5 } }
  assert.equal(runRows([runView(resumed)], null)[0]?.session, 'Resumed the session of run 12')
  // a scheduled run's row in the drawer's Auto-review list says it too
  assert.equal(autoRunRows([runView({ ...resumed, origin: 'auto' })])[0]?.session, 'Resumed the session of run 12')
  assert.equal(autoRunRows([runView({ ...resumed, origin: 'auto', sessionStart: null })])[0]?.session, null)
  // the models line says where a resumed run's model came from
  assert.equal(modelsLine({ roles: [{ role: 'reviewer', id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus', fallback: false, choice: 'resumed', notice: null, outcome: null }], degraded: false }).text, 'Reviewer: opus (Claude Code, the session it resumed)')
})

// the real drawer on the fake page, for a cell given: the start pressed, the fresh box ticked or not, then Start; fetch records what the page sends
const startThroughDrawer = async (cell: AgentCell, number: number, kind: 'tandem' | 'default', tickFresh: boolean): Promise<{ box: boolean, command: string, session: string, sent: Record<string, unknown>[] }> => {
  const sent: Record<string, unknown>[] = []
  const fake = installFakeBrowser((async (_input: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      sent.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify({ id: 9 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch)
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const row = { number, url: `https://example.test/pull/${number}`, title: 'Invented title', author: { login: 'casey-rowe', alias: 'Casey' }, headRef: 'feat/a', baseRef: 'main', headOid: 'a'.repeat(40), headSha: 'a'.repeat(40), agent: cell } as unknown as OpenRow
    const drawer = createDrawer({
      root: root as unknown as HTMLElement, token: 't', nowMs: () => Date.now(), rowOf: (n) => n === number ? row : undefined, repo: () => scenario.repo, viewer: () => scenario.viewer,
      say: () => undefined, reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined }, sweepLink: () => null, openSweep: () => undefined,
    })
    drawer.open(number, { key: `agent:${number}`, number })
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
    const start = root.querySelectorAll('button').filter((button) => button.getAttribute('data-focus-key') === `start:${kind}`)[0]
    assert.ok(start, `#${number} offers the ${kind} start`)
    press(start)
    const box = root.querySelector('input[name="drawer-fresh-session"]')
    if (tickFresh) {
      assert.ok(box !== null, 'the fresh box is there to tick')
      tick(box)
    }
    const command = root.querySelector('[data-confirm="command"]')?.textContent ?? ''
    const session = root.querySelector('[data-confirm="session"]')?.textContent ?? ''
    press(root.querySelector('[data-focus-key="confirm-go"]') as FakeElement)
    await new Promise<void>((resolve) => setImmediate(resolve))
    return { box: box !== null, command, session, sent }
  } finally {
    fake.restore()
  }
}

test('the real drawer shows Start in a fresh session only on a start that would resume: left unchecked it sends no freshSession, and checked it sends freshSession true', async () => {
  const earlier = earlierRun()
  const cell = cellWith(106, [earlier])
  const kept = await startThroughDrawer(cell, 106, 'default', false)
  assert.equal(kept.box, true)
  assert.equal(kept.command, '/review-pr 106 --no-post')
  assert.match(kept.session, new RegExp(`^Resumes session 11111111 of run ${earlier.id} `))
  assert.equal(kept.sent.length, 1)
  assert.equal('freshSession' in kept.sent[0]!, false)
  const fresh = await startThroughDrawer(cell, 106, 'default', true)
  assert.equal(fresh.command, '/review-pr 106')
  assert.match(fresh.session, /^Starts in a fresh session/)
  assert.equal(fresh.sent[0]?.freshSession, true)
  const none = await startThroughDrawer(cellWith(113, []), 113, 'default', false)
  assert.equal(none.box, false)
  assert.equal(none.session, '')
  assert.equal('freshSession' in none.sent[0]!, false)
})

test('the drawer\'s card for a finished run shows the session line beside its models, and so does a scheduled run\'s row in the Auto-review list', async () => {
  const resumed = { ...earlierRun(), sessionStart: { mode: 'fresh' as const, reason: 'session file not found', fromRun: 3 } }
  const cell = agentCell(prOf(106), config, resumed, undefined, null, null, undefined, [resumed]) as AgentCell
  assert.deepEqual(cell.sessionStart, { mode: 'fresh', reason: 'session file not found', fromRun: 3 })
  // an earlier scheduled run, listed under Auto-review, that resumed a session of its own
  const scheduled = { ...resumed, id: resumed.id - 1, origin: 'auto' as const, sessionStart: { mode: 'resumed' as const, fromRun: 2, fromSession: 'invented-session', runner: 'claude' as const, model: 'opus', baseCostUsd: null } }
  const fake = installFakeBrowser((async (input: string) => new Response(JSON.stringify(String(input).endsWith('/runs') ? [runView(resumed), runView(scheduled)] : []), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch)
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const row = { number: 106, url: 'https://example.test/pull/106', title: 'Invented title', author: { login: 'casey-rowe', alias: 'Casey' }, headRef: 'feat/a', baseRef: 'main', headOid: 'a'.repeat(40), headSha: 'a'.repeat(40), agent: cell } as unknown as OpenRow
    const drawer = createDrawer({
      root: root as unknown as HTMLElement, token: 't', nowMs: () => Date.now(), rowOf: (n) => n === 106 ? row : undefined, repo: () => scenario.repo, viewer: () => scenario.viewer,
      say: () => undefined, reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined }, sweepLink: () => null, openSweep: () => undefined,
    })
    drawer.open(106, { key: 'agent:106', number: 106 })
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
    const lines = root.querySelectorAll('[data-session-start]').map((line) => line.textContent)
    assert.ok(lines.includes('Fresh session: session file not found'), JSON.stringify(lines))
    assert.ok(lines.includes('Resumed the session of run 2'), JSON.stringify(lines))
  } finally {
    fake.restore()
  }
})

test('the confirmation previews what each choice runs: unchecked, the resumed run\'s own command and post line, and checked, the fresh pick\'s, which on Hermes adds no --no-post', () => {
  const hermes: HermesState = { available: true, reason: null }
  const cellOf = (earlier: Run): AgentCell => agentCell(prOf(106), config, earlier, undefined, null, null, undefined, [earlier], undefined, hermes) as AgentCell
  // an earlier Claude run that may post, with Hermes picked for a fresh start
  const posting = earlierRun({ args: ['106'] })
  const resumed = startConfirmModel(rowOf(106), cellOf(posting), 'default', 'hermes', false, undefined, false, undefined, 'kimi-code')
  assert.ok(resumed !== null)
  assert.equal(resumed.command, '/review-pr 106')
  assert.equal(resumed.effectKind, 'review')
  assert.match(resumed.model, /^Opus \(Claude Code\), the model of the session it resumes$/)
  const fresh = startConfirmModel(rowOf(106), cellOf(posting), 'default', 'hermes', false, undefined, false, undefined, 'kimi-code', false, true)
  assert.ok(fresh !== null)
  assert.match(fresh.command, /review-pr 106$/)
  assert.equal(fresh.effectKind, 'review')
  assert.match(fresh.model, /^kimi-code \(Hermes\)/)
  // the reverse: the earlier run's --no-post is carried into the resumed run, and a fresh Claude start has none
  const quiet = earlierRun()
  const carried = startConfirmModel(rowOf(106), cellOf(quiet), 'default', 'claude')
  assert.equal(carried?.command, '/review-pr 106 --no-post')
  assert.equal(carried?.effectKind, 'nothing')
  const freshClaude = startConfirmModel(rowOf(106), cellOf(quiet), 'default', 'claude', false, undefined, false, undefined, undefined, false, true)
  assert.equal(freshClaude?.command, '/review-pr 106')
  assert.equal(freshClaude?.effectKind, 'review')
})

test('the page\'s copy of the resumed arguments rule is the server\'s: the carried flags after the PR number, whatever runner it resumes on, and a resume on Hermes or agy gains no --no-post', () => {
  const cases: { args: string[], earlier: string[], runner: RunRunner }[] = [
    { args: ['106'], earlier: ['106'], runner: 'claude' },
    { args: ['106'], earlier: ['106', '--tandem', '--no-post'], runner: 'claude' },
    { args: ['106', '--extra-instructions'], earlier: ['106', '--no-post'], runner: 'codex' },
    { args: ['106', '--check-comments', '--extra-instructions'], earlier: ['106', '--tandem=codex'], runner: 'claude' },
    { args: ['106', '--extra-instructions'], earlier: ['106'], runner: 'hermes' },
    { args: ['106'], earlier: ['106', '--no-post'], runner: 'hermes' },
    { args: ['106'], earlier: ['106'], runner: 'agy' },
    { args: ['106', '--no-post'], earlier: ['106', '--tandem'], runner: 'claude' },
  ]
  // a resume on Hermes or agy of a run that may post keeps its leave to post, the extra-instructions flag last
  assert.deepEqual(resumedArgs(['106', '--extra-instructions'], ['106'], 'hermes'), ['106', '--extra-instructions'])
  assert.deepEqual(resumedArgs(['106'], ['106'], 'agy'), ['106'])
  for (const entry of cases) {
    const server = resumedArgs(entry.args, entry.earlier, entry.runner)
    const carried = withCarried(entry.args, entry.earlier).filter((arg) => !entry.args.includes(arg))
    assert.deepEqual(resumedArgsShown(entry.args, carried, entry.runner), server, JSON.stringify(entry))
  }
})
