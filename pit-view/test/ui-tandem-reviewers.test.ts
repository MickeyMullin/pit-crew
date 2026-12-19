// test/ui-tandem-reviewers.test.ts
// a review in tandem's start confirmation offers a Primary reviewer and a Secondary reviewer picker (section 8 of DESIGN.md, Drawer, Start): each a runner and a registry model, from every runner the registry has, opened on the review pair in effect. The cells are built by the server's own agentCell, so the starts, their picks, and their words are the real ones; the last test drives the real drawer on the fake document in test/fake-dom.ts and reads the request Start sends. Every expected value is a literal written out
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell } from '../src/launcher.ts'
import type { HermesState } from '../src/openrouter.ts'
import type { RunnerAvailability } from '../src/runners.ts'
import { startRequest } from '../public/agent.ts'
import type { AgentCell, SecondaryAsk } from '../public/agent.ts'
import { createDrawer } from '../public/drawer.ts'
import { drawerModel, primaryRunnerPick, runnerBlocked, secondaryBlocked, secondaryPick, settledSecondary } from '../public/drawerview.ts'
import type { DrawerInput } from '../public/drawerview.ts'
import { scenario } from './fixtures/scenario.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { openPage1, openPage2 } from './helpers.ts'

const ready: HermesState = { available: true, reason: null }
const missing: HermesState = { available: false, reason: 'the Hermes profile\'s .env does not set the OpenRouter credential' }

const config = (patch: Partial<Config>): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', agent: { runner: 'claude', claudeModel: 'haiku' }, ...patch })
const pair = (primary: string, secondary: string): Config => config({ models: { slots: { review: [primary, secondary] } } })

const prOf = async (number: number): Promise<RawOpenPr> => {
  const nodes = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  return nodes.find((node) => node.number === number) as RawOpenPr
}

// PR #113 is someone else's, and offers a review in tandem
const cellOf = async (settings: Config, hermes: HermesState = missing, available: RunnerAvailability = {}): Promise<AgentCell> => agentCell(await prOf(113), settings, undefined, undefined, null, null, undefined, [], undefined, hermes, undefined, available) as AgentCell

const rowOf = (agent: AgentCell): OpenRow => ({
  number: 113, section: 'others', url: 'https://example.test/owner/name/pull/113', title: 'feat: an invented change', author: { login: 'sam-tran', alias: 'Sam' },
  headRef: 'feat/x', baseRef: 'main', primaryBase: true, headOid: '755b78b', headSha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', merge: { state: 'needsReview', label: 'Needs review' }, issues: [], agent,
} as unknown as OpenRow)

type Ask = { kind?: 'default' | 'tandem', runner?: 'claude' | 'codex' | 'hermes' | 'agy', model?: string, secondary?: SecondaryAsk }
const confirmOf = (cell: AgentCell, ask: Ask = {}) =>
  drawerModel({ row: rowOf(cell), open: true, runs: { state: 'loading' }, reports: { state: 'loading' }, confirm: { type: 'start', kind: ask.kind ?? 'tandem', runner: ask.runner ?? 'claude', ...(ask.model === undefined ? {} : { model: ask.model }), ...(ask.secondary === undefined ? {} : { secondary: ask.secondary }) }, people: [] } as DrawerInput).confirm

const tandemOf = (cell: AgentCell) => cell.starts.find((option) => option.kind === 'tandem')!

test('the tandem confirmation offers a Primary and a Secondary reviewer picker, each every runner the registry has, opened on the review pair in effect', async () => {
  const ask = confirmOf(await cellOf(pair('opus', 'gpt-6.1-sol')))
  const primary = ask?.reviewers?.primary
  const secondary = ask?.reviewers?.secondary
  // Hermes is offered and disabled with the reason while it cannot run; agy is offered though nothing names it
  assert.deepEqual(primary?.runners.map((runner) => [runner.name, runner.disabled]), [['claude', null], ['codex', null], ['hermes', 'Hermes is unavailable'], ['agy', null]])
  assert.deepEqual(secondary?.runners.map((runner) => [runner.name, runner.disabled]), [['claude', null], ['codex', null], ['hermes', 'Hermes is unavailable'], ['agy', null]])
  // the primary opens on the review pair's primary, among its runner's registry models
  assert.equal(primary?.runner, 'claude')
  assert.equal(primary?.pick, 'opus')
  assert.deepEqual(primary?.models.map((model) => model.value), ['sonnet', 'opus'])
  // the secondary opens on the slot's secondary, among its runner's registry models
  assert.equal(secondary?.runner, 'codex')
  assert.equal(secondary?.pick, 'gpt-6.1-sol')
  assert.deepEqual(secondary?.models.map((model) => model.value), ['gpt-6.1-terra', 'gpt-6.1-sol'])
  assert.equal(ask?.model, 'Primary: Opus (Claude Code), from the review slot')
  assert.equal(ask?.secondary, 'Secondary: gpt-6.1-sol (Codex), from the review slot · Consolidator: Sonnet (Claude Code), from the consolidator slot')
  assert.equal(ask?.sameModel, null)
  // a start that is not a review in tandem keeps its single runner choice and model picker
  const single = confirmOf(await cellOf(pair('opus', 'gpt-6.1-sol')), { kind: 'default' })
  assert.equal(single?.reviewers, null)
  assert.ok(single?.picks !== null)
})

test('choosing a reviewer\'s runner takes its own model, or its first registry model; a secondary pick is a per-run override named on the confirmation, and the slot\'s own secondary is no pick', async () => {
  const cell = await cellOf(pair('opus', 'gpt-6.1-sol'))
  const option = tandemOf(cell)
  // the primary: switching to another runner picks its first enabled registry model (never a non-registry agent-settings model), returning to the slot's runner drops the override, and a runner whose every model is disabled changes nothing
  assert.deepEqual(primaryRunnerPick(option, { runner: 'claude' }, 'codex'), { runner: 'codex', model: 'gpt-6.1-terra' })
  assert.deepEqual(primaryRunnerPick(option, { runner: 'codex', model: 'gpt-6.1-terra' }, 'claude'), { runner: 'claude' })
  assert.deepEqual(primaryRunnerPick(option, { runner: 'claude' }, 'agy'), { runner: 'agy', model: 'gemini-4-neon-medium' })
  assert.deepEqual(primaryRunnerPick(option, { runner: 'claude' }, 'hermes'), { runner: 'claude' })
  const agy = confirmOf(cell, { runner: 'agy', model: 'gemini-4-carbon-medium' })
  assert.equal(agy?.reviewers?.primary.runner, 'agy')
  assert.equal(agy?.reviewers?.primary.pick, 'gemini-4-carbon-medium')
  assert.equal(agy?.model, 'Primary: gemini-4-carbon-medium (Antigravity), a per-run override')
  // the secondary: another runner takes its first model, a model is that model, and the slot's own runner or model drops the pick
  assert.deepEqual(secondaryPick(option, undefined, { runner: 'agy' }), { runner: 'agy', model: 'gemini-4-neon-medium' })
  assert.deepEqual(secondaryPick(option, undefined, { model: 'gpt-6.1-terra' }), { runner: 'codex', model: 'gpt-6.1-terra' })
  assert.deepEqual(secondaryPick(option, { runner: 'agy', model: 'gemini-4-neon-medium' }, { model: 'gemini-4-hydrogen-medium' }), { runner: 'agy', model: 'gemini-4-hydrogen-medium' })
  assert.equal(secondaryPick(option, { runner: 'agy', model: 'gemini-4-neon-medium' }, { runner: 'codex' }), undefined)
  assert.equal(secondaryPick(option, { runner: 'codex', model: 'gpt-6.1-terra' }, { model: 'gpt-6.1-sol' }), undefined)
  // a disabled model is never picked
  assert.equal(secondaryPick(option, undefined, { model: 'kimi-code' }), undefined)
  assert.equal(secondaryPick(option, undefined, { runner: 'hermes' }), undefined)
  const picked = confirmOf(cell, { secondary: { runner: 'claude', model: 'sonnet' } })
  assert.equal(picked?.reviewers?.secondary.runner, 'claude')
  assert.equal(picked?.reviewers?.secondary.pick, 'sonnet')
  assert.deepEqual(picked?.reviewers?.secondary.models.map((model) => model.value), ['sonnet', 'opus'])
  assert.equal(picked?.secondary, 'Secondary: Sonnet (Claude Code), a per-run override · Consolidator: Sonnet (Claude Code), from the consolidator slot')
})

test('a secondary pick the start no longer offers, or that is now disabled, is dropped: the confirmation shows the review pair\'s secondary and Start sends none', async () => {
  const kimi: SecondaryAsk = { runner: 'hermes', model: 'kimi-code' }
  const can = tandemOf(await cellOf(pair('opus', 'gpt-6.1-sol'), ready))
  assert.deepEqual(settledSecondary(can, kimi), kimi)
  const gone = await cellOf(pair('opus', 'gpt-6.1-sol'), missing)
  assert.equal(settledSecondary(tandemOf(gone), kimi), undefined)
  assert.equal(settledSecondary(tandemOf(gone), { runner: 'codex', model: 'ghost' }), undefined)
  // a pick whose runner does not match its model is no pick either
  assert.equal(settledSecondary(tandemOf(gone), { runner: 'claude', model: 'gpt-6.1-terra' }), undefined)
  const shown = confirmOf(gone, { secondary: kimi })
  assert.equal(shown?.reviewers?.secondary.runner, 'codex')
  assert.equal(shown?.reviewers?.secondary.pick, 'gpt-6.1-sol')
  assert.equal(shown?.secondary, 'Secondary: gpt-6.1-sol (Codex), from the review slot · Consolidator: Sonnet (Claude Code), from the consolidator slot')
})

test('a review pair whose secondary cannot run (a Hermes model while Hermes is unavailable) shows it disabled and keeps Start off until another secondary is picked', async () => {
  const cell = await cellOf(pair('opus', 'kimi-code'), missing)
  const option = tandemOf(cell)
  const blocked = 'The secondary reviewer, kimi-code, cannot run (Hermes is unavailable). Pick another secondary reviewer to start.'
  const ask = confirmOf(cell)
  assert.equal(ask?.reviewers?.secondary.runner, 'hermes')
  assert.deepEqual(ask?.reviewers?.secondary.runners.find((runner) => runner.name === 'hermes')?.disabled, 'Hermes is unavailable')
  assert.equal(ask?.reviewers?.secondary.models.find((model) => model.value === 'kimi-code')?.disabled, true)
  assert.equal(ask?.refusal, blocked)
  assert.equal(secondaryBlocked(option, undefined), blocked)
  // a pick the start can run clears it, and one it cannot run is dropped and leaves it
  assert.equal(confirmOf(cell, { secondary: { runner: 'codex', model: 'gpt-6.1-terra' } })?.refusal, null)
  assert.equal(secondaryBlocked(option, { runner: 'hermes', model: 'deepseek-flash' }), blocked)
  // with Hermes available the same pair starts
  assert.equal(confirmOf(await cellOf(pair('opus', 'kimi-code'), ready))?.refusal, null)
})

test('a runner that is not installed or not signed in is disabled with its reason in both reviewer pickers and in every model pick, and Start is off while either reviewer is on it', async () => {
  const codexOut = 'Codex is not signed in: codex login status says "Not logged in"'
  const agyGone = 'Antigravity is not installed: there is no agy command on the PATH Pit View starts runs with'
  const cell = await cellOf(pair('opus', 'gpt-6.1-sol'), missing, { codex: codexOut, agy: agyGone })
  const option = tandemOf(cell)
  // every model of those runners is disabled with the reason, in the first reviewer's picks and the second's
  for (const picks of [option.choice?.picks ?? [], option.choice?.secondary?.picks ?? []]) {
    assert.deepEqual(picks.filter((pick) => pick.runner === 'codex').map((pick) => pick.disabled), [codexOut, codexOut])
    assert.deepEqual(picks.filter((pick) => pick.runner === 'agy').map((pick) => pick.disabled), [agyGone, agyGone, agyGone])
    assert.deepEqual(picks.filter((pick) => pick.runner === 'claude').map((pick) => pick.disabled), [null, null])
  }
  const ask = confirmOf(cell)
  // the runner selects disable them too, Codex included though it has a model of its own in the agent settings
  for (const role of ['primary', 'secondary'] as const) {
    assert.deepEqual(ask?.reviewers?.[role].runners.map((runner) => [runner.name, runner.disabled]), [['claude', null], ['codex', codexOut], ['hermes', 'Hermes is unavailable'], ['agy', agyGone]], role)
  }
  // the pair's secondary is on Codex, so Start is off until another secondary is picked
  assert.equal(ask?.refusal, `The secondary reviewer, gpt-6.1-sol, cannot run (${codexOut}). Pick another secondary reviewer to start.`)
  const moved = confirmOf(cell, { secondary: { runner: 'claude', model: 'sonnet' } })
  assert.equal(moved?.refusal, null)
  // a primary on a runner that cannot run is refused the same way, and a pick of one is never taken
  assert.equal(confirmOf(cell, { runner: 'codex', secondary: { runner: 'claude', model: 'sonnet' } })?.refusal, `The primary reviewer cannot run: ${codexOut}. Pick another primary reviewer to start.`)
  assert.equal(runnerBlocked(option, 'claude'), null)
  assert.equal(secondaryPick(option, undefined, { runner: 'agy' }), undefined)
  assert.deepEqual(primaryRunnerPick(option, { runner: 'claude' }, 'agy'), { runner: 'claude' })
  // a single-runner start names the reason in its own words
  const single = cell.starts.find((start) => start.kind === 'default')!
  assert.equal(runnerBlocked(single, 'codex'), `${codexOut}. Choose another runner to start.`)
  // with every runner able to run, the choice names none, and nothing is refused
  const fine = tandemOf(await cellOf(pair('opus', 'gpt-6.1-sol')))
  assert.equal(fine.choice?.unavailable, undefined)
  assert.equal(runnerBlocked(fine, 'codex'), null)
})

test('two reviewers on the same model are allowed, and the confirmation says the review is then less independent', async () => {
  const cell = await cellOf(pair('opus', 'gpt-6.1-sol'))
  const same = 'Both reviewers run gpt-6.1-sol, so the two reviews are less independent than with two different models.'
  assert.equal(confirmOf(cell, { runner: 'codex', model: 'gpt-6.1-sol' })?.sameModel, same)
  assert.equal(confirmOf(cell, { secondary: { runner: 'claude', model: 'opus' } })?.sameModel, 'Both reviewers run opus, so the two reviews are less independent than with two different models.')
  // a review pair that names one model twice says so from the start
  assert.equal(confirmOf(await cellOf(pair('opus', 'opus')))?.sameModel, 'Both reviewers run opus, so the two reviews are less independent than with two different models.')
  assert.equal(confirmOf(cell, { secondary: { runner: 'claude', model: 'sonnet' } })?.sameModel, null)
})

test('the start request carries the secondary reviewer only on a review in tandem with a pick; with none the body is as it was', () => {
  const body = (kind: 'tandem' | 'default', secondary?: SecondaryAsk): Record<string, unknown> =>
    JSON.parse(startRequest(113, kind, 'codex', scenario.repo, scenario.viewer, 't', false, undefined, false, undefined, 'gpt-6.1-terra', undefined, false, secondary).init.body ?? '{}') as Record<string, unknown>
  assert.deepEqual(body('tandem', { runner: 'agy', model: 'gemini-4-neon-medium' }), { kind: 'tandem', runner: 'codex', repo: scenario.repo, viewer: scenario.viewer, model: 'gpt-6.1-terra', secondary: { runner: 'agy', model: 'gemini-4-neon-medium' } })
  assert.deepEqual(body('tandem'), { kind: 'tandem', runner: 'codex', repo: scenario.repo, viewer: scenario.viewer, model: 'gpt-6.1-terra' })
  assert.deepEqual(body('default', { runner: 'agy', model: 'gemini-4-neon-medium' }), { kind: 'default', runner: 'codex', repo: scenario.repo, viewer: scenario.viewer, model: 'gpt-6.1-terra' })
})

test('in the real drawer, Start stays off and sends nothing while the secondary reviewer cannot run, and comes on once another is picked', async () => {
  const cell = await cellOf(pair('opus', 'kimi-code'), missing)
  const sent: Record<string, unknown>[] = []
  const fake = installFakeBrowser((async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') sent.push(JSON.parse(String(init.body)) as Record<string, unknown>)
    return new Response(JSON.stringify(init?.method === 'POST' ? { id: 1 } : []), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch)
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement, token: 'token-1', nowMs: () => Date.parse('2026-10-28T15:00:00Z'),
      rowOf: (number) => number === 113 ? rowOf(cell) : undefined, repo: () => scenario.repo, viewer: () => scenario.viewer, say: () => undefined,
      reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined }, sweepLink: () => null, openSweep: () => undefined,
    })
    drawer.open(113, { key: 'agent:113', number: 113 }, 'tandem')
    await settle()
    const byKey = (key: string): FakeElement => root.querySelector(`[data-focus-key="${key}"]`) as FakeElement
    assert.equal(root.querySelector('[data-confirm="refusal"]')?.textContent, 'The secondary reviewer, kimi-code, cannot run (Hermes is unavailable). Pick another secondary reviewer to start.')
    assert.equal(byKey('confirm-go').disabled, true)
    press(byKey('confirm-go'))
    await settle()
    assert.deepEqual(sent, [])
    const runner = byKey('confirm-secondary-runner')
    runner.value = 'codex'
    runner.dispatch('change')
    assert.equal(root.querySelector('[data-confirm="refusal"]'), null)
    assert.equal(byKey('confirm-go').disabled, false)
    press(byKey('confirm-go'))
    await settle()
    assert.deepEqual(sent, [{ kind: 'tandem', runner: 'claude', repo: scenario.repo, viewer: scenario.viewer, secondary: { runner: 'codex', model: 'gpt-6.1-terra' } }])
  } finally {
    fake.restore()
  }
})

test('in the real drawer, the reviewer pickers replace the runner choice, and Start sends both picks as chosen', async () => {
  const cell = await cellOf(pair('opus', 'gpt-6.1-sol'))
  const sent: Record<string, unknown>[] = []
  const fake = installFakeBrowser((async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') sent.push(JSON.parse(String(init.body)) as Record<string, unknown>)
    return new Response(JSON.stringify(init?.method === 'POST' ? { id: 1 } : []), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch)
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement,
      token: 'token-1',
      nowMs: () => Date.parse('2026-10-28T15:00:00Z'),
      rowOf: (number) => number === 113 ? rowOf(cell) : undefined,
      repo: () => scenario.repo,
      viewer: () => scenario.viewer,
      say: () => undefined,
      reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
      sweepLink: () => null,
      openSweep: () => undefined,
    })
    drawer.open(113, { key: 'agent:113', number: 113 }, 'tandem')
    await settle()
    const confirm = root.querySelector('.confirm') as FakeElement
    assert.deepEqual(confirm.querySelectorAll('dt').map((term) => term.textContent), ['Command', 'Model', 'Primary reviewer', 'Secondary reviewer', 'Special instructions', 'On GitHub'])
    assert.equal(root.querySelector('input[name="drawer-runner"]'), null)
    assert.equal(root.querySelector('#drawer-model'), null)
    const byKey = (key: string): FakeElement => root.querySelector(`[data-focus-key="${key}"]`) as FakeElement
    const choose = (key: string, value: string): void => {
      const select = byKey(key)
      select.value = value
      select.dispatch('change')
    }
    assert.equal(byKey('confirm-secondary-runner').getAttribute('aria-label'), 'Secondary reviewer runner')
    // the primary on agy, then its second model; the secondary on Claude, then Opus
    choose('confirm-primary-runner', 'agy')
    choose('confirm-primary-model', 'gemini-4-carbon-medium')
    choose('confirm-secondary-runner', 'claude')
    choose('confirm-secondary-model', 'opus')
    assert.equal(root.querySelector('[data-confirm="secondary"]')?.textContent, 'Secondary: Opus (Claude Code), a per-run override · Consolidator: Sonnet (Claude Code), from the consolidator slot')
    press(byKey('confirm-go'))
    await settle()
    assert.deepEqual(sent, [{ kind: 'tandem', runner: 'agy', repo: scenario.repo, viewer: scenario.viewer, model: 'gemini-4-carbon-medium', secondary: { runner: 'claude', model: 'opus' } }])
    // a start with no pick sends the body it always did
    sent.length = 0
    drawer.open(113, { key: 'agent:113', number: 113 }, 'tandem')
    await settle()
    press(byKey('confirm-go'))
    await settle()
    assert.deepEqual(sent, [{ kind: 'tandem', runner: 'claude', repo: scenario.repo, viewer: scenario.viewer }])
  } finally {
    fake.restore()
  }
})
