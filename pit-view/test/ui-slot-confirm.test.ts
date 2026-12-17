// test/ui-slot-confirm.test.ts
// a slot start's confirmation and the run's record in the drawer (section 8 of DESIGN.md, Drawer): the confirmation opens on the runner the slot resolves to and names the model, the runner, and where the choice comes from, another runner chosen there is a per-run override, a slot that names nothing usable says so, and the Models line of a run says where its model came from, while a run recorded before that says nothing of it. The cells are built by the server's own agentCell, so the starts and their words are the real ones
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import { agentCell } from '../src/launcher.ts'
import type { RawOpenPr } from '../src/github.ts'
import type { RunModels } from '../src/models.ts'
import type { HermesState } from '../src/openrouter.ts'
import { sweepStartOf } from '../src/sweeps.ts'
import { startRequest } from '../public/agent.ts'
import type { AgentCell } from '../public/agent.ts'
import { defaultRunner, drawerModel, modelsLine, pickModel, settledStart } from '../public/drawerview.ts'
import { settledSweepStart, sweepConfirmModel, sweepConfirmSignature, sweepStartRequest } from '../public/sweepview.ts'
import type { DrawerInput } from '../public/drawerview.ts'
import { scenario } from './fixtures/scenario.ts'
import { openPage1, openPage2 } from './helpers.ts'

const publicFile = (name: string): Promise<string> => readFile(join(import.meta.dirname, '..', 'public', name), 'utf8')

const ready: HermesState = { available: true, reason: null }
const missing: HermesState = { available: false, reason: 'the Hermes profile\'s .env, ~/.hermes/profiles/pitview/.env, does not set the OpenRouter credential' }

const config = (patch: Partial<Config>): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', agent: { runner: 'claude', claudeModel: 'haiku' }, ...patch })

const prOf = async (number: number): Promise<RawOpenPr> => {
  const nodes = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  return nodes.find((node) => node.number === number) as RawOpenPr
}

// PR #113 is someone else's, so its default start is a single-runner review
const cellOf = async (settings: Config, hermes: HermesState = missing): Promise<AgentCell> => agentCell(await prOf(113), settings, undefined, undefined, null, null, undefined, [], undefined, hermes) as AgentCell

const rowOf = (agent: AgentCell): OpenRow => ({
  number: 113, section: 'others', url: 'https://example.test/owner/name/pull/113', title: 'feat: an invented change', author: { login: 'sam-tran', alias: 'Sam' },
  headRef: 'feat/x', baseRef: 'main', primaryBase: true, headOid: '755b78b', headSha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', merge: { state: 'needsReview', label: 'Needs review' }, issues: [], agent,
} as unknown as OpenRow)

const confirmOf = (cell: AgentCell, kind: 'default' | 'tandem', runner: 'claude' | 'codex' | 'hermes' | 'agy', model?: string) =>
  drawerModel({ row: rowOf(cell), open: true, runs: { state: 'loading' }, reports: { state: 'loading' }, confirm: { type: 'start', kind, runner, ...(model === undefined ? {} : { model }) }, people: [] } as DrawerInput).confirm

test('a review start\'s confirmation opens on the review slot\'s runner and names its model, its runner, and that it comes from the slot; another runner chosen there is named as a per-run override', async () => {
  const cell = await cellOf(config({ models: { slots: { review: ['gpt-6.1-sol', 'opus'] } } }))
  const option = cell.starts.find((start) => start.kind === 'default')!
  assert.equal(defaultRunner(option, cell.action.runner), 'codex')
  const opened = confirmOf(cell, 'default', defaultRunner(option, cell.action.runner))
  assert.equal(opened?.model, 'gpt-6.1-sol (Codex), from the review slot')
  assert.equal(opened?.command, '$review-pr 113')
  assert.equal(opened?.modelNotice, null)
  const other = confirmOf(cell, 'default', 'claude')
  assert.equal(other?.model, 'Haiku (Claude Code), a per-run override')
  assert.equal(other?.command, '/review-pr 113')
  // what the start sends is the runner shown, which the server reads as the slot's or as an override
  assert.equal(JSON.parse(startRequest(113, 'default', 'codex', scenario.repo, scenario.viewer, 't').init.body ?? '{}').runner, 'codex')
})

test('with no slot set, the confirmation names the fallback in the agent settings, and a slot that names nothing usable adds a line that says why', async () => {
  const plain = confirmOf(await cellOf(config({})), 'default', 'claude')
  assert.equal(plain?.model, 'Haiku (Claude Code), the fallback in the agent settings')
  assert.equal(plain?.modelNotice, null)
  const ghost = confirmOf(await cellOf(config({ models: { slots: { review: ['ghost', 'opus'] } } })), 'default', 'claude')
  assert.equal(ghost?.model, 'Haiku (Claude Code), the fallback in the agent settings')
  assert.equal(ghost?.modelNotice, 'The review slot names ghost, which is not in the model registry, so a start does not use it.')
  const hermesGone = confirmOf(await cellOf(config({ models: { slots: { review: ['kimi-code', 'opus'] } } }), missing), 'default', 'claude')
  assert.match(hermesGone?.modelNotice ?? '', /^The review slot names kimi-code, a Hermes model, while Hermes is unavailable \(the Hermes profile's \.env/)
  assert.deepEqual(hermesGone?.runners.map((runner) => runner.name), ['claude', 'codex'])
})

test('a Hermes slot that can run opens the confirmation on Hermes, review only: its command carries --no-post and its post line says it posts nothing', async () => {
  const cell = await cellOf(config({ models: { slots: { review: ['kimi-code', 'opus'] } } }), ready)
  const option = cell.starts.find((start) => start.kind === 'default')!
  assert.equal(defaultRunner(option, cell.action.runner), 'hermes')
  const ask = confirmOf(cell, 'default', 'hermes')
  assert.deepEqual(ask?.runners.map((runner) => [runner.name, runner.label]), [['claude', 'Claude Code'], ['codex', 'Codex'], ['hermes', 'Hermes']])
  assert.equal(ask?.model, 'kimi-code (Hermes), from the review slot')
  assert.equal(ask?.command, '/review-pr 113 --no-post')
  assert.equal(ask?.effectKind, 'nothing')
  assert.match(ask?.effect ?? '', /^Posts nothing/)
  // switching to Claude restores the review's own post line and command
  const claude = confirmOf(cell, 'default', 'claude')
  assert.equal(claude?.command, '/review-pr 113')
  assert.equal(claude?.effectKind, 'review')
})

test('the Models line of a run names where its model came from, and says why its slot was not used; a run recorded before that names no source', () => {
  const role = { role: 'reviewer', id: 'opus', runner: 'claude' as const, provider: 'anthropic', model: 'opus', fallback: false, outcome: null }
  const line = (models: RunModels) => modelsLine(models)
  assert.equal(line({ roles: [{ ...role, choice: 'slot', notice: null }], degraded: false }).text, 'Reviewer: opus (Claude Code, from its slot)')
  assert.equal(line({ roles: [{ ...role, choice: 'override', notice: null }], degraded: false }).text, 'Reviewer: opus (Claude Code, a per-run override)')
  const fell = line({ roles: [{ ...role, id: 'haiku', model: 'haiku', choice: 'fallback', notice: 'The review slot names ghost, which is not in the model registry, so a start does not use it.' }], degraded: false })
  assert.equal(fell.text, 'Reviewer: haiku (Claude Code, the fallback in the agent settings)')
  assert.deepEqual(fell.flags, ['The review slot names ghost, which is not in the model registry, so a start does not use it.'])
  // a row from before the source was recorded, and a start that reads no slot
  assert.deepEqual(line({ roles: [role], degraded: false }), { term: 'Models', text: 'Reviewer: opus (Claude Code)', flags: [] })
})

test('drawer.ts draws the slot\'s notice under the facts and repaints the post line with the runner, so a switch to Hermes never leaves the review\'s post line showing', async () => {
  const source = await publicFile('drawer.ts')
  assert.match(source, /\['On GitHub', h\('span', \{ 'data-confirm': 'start-effect' \}, ask\.effect\)\]/)
  assert.match(source, /setText\(startEffect, model\.confirm\.effect\)/)
  assert.match(source, /ask\.modelNotice === null \? null : h\('p', \{ class: 'confirm-sources warn-text', 'data-confirm': 'model-notice' \}, ask\.modelNotice\)/)
})

test('the confirmation\'s model picker lists every registry model, each disabled with the reason when the start cannot run it; picking one sets its runner, and the line, the command, and the post line follow', async () => {
  const cell = await cellOf(config({ models: { slots: { review: ['opus', 'gpt-6.1-terra'] } } }))
  const option = cell.starts.find((start) => start.kind === 'default')!
  const opened = confirmOf(cell, 'default', 'claude')
  assert.deepEqual(opened?.picks?.map((pick) => [pick.value, pick.label, pick.disabled]), [
    ['', 'Opus (Claude Code), from the review slot', false],
    ['sonnet', 'sonnet (Claude Code, sonnet)', false],
    ['opus', 'opus (Claude Code, opus)', false],
    ['gpt-6.1-terra', 'gpt-6.1-terra (Codex, gpt-6.1-terra)', false],
    ['gpt-6.1-sol', 'gpt-6.1-sol (Codex, gpt-6.1-sol)', false],
    ['deepseek-flash', 'deepseek-flash (Hermes, ~deepseek/deepseek-flash-latest): Hermes is unavailable', true],
    ['kimi-code', 'kimi-code (Hermes, moonshotai/kimi-k2.7-code): Hermes is unavailable', true],
    ['qwen-coder-flash', 'qwen-coder-flash (Hermes, qwen/qwen3-coder-flash): Hermes is unavailable', true],
    ['gemini-4-neon-medium', 'gemini-4-neon-medium (Antigravity, gemini-4-neon-medium)', false],
    ['gemini-4-carbon-medium', 'gemini-4-carbon-medium (Antigravity, gemini-4-carbon-medium)', false],
    ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-medium (Antigravity, gemini-4-hydrogen-medium)', false],
  ])
  assert.equal(opened?.pick, '')
  // picking a model sets its runner; picking the first entry again goes back to the runner's own model; a disabled model is no pick
  assert.deepEqual(pickModel(option, 'claude', 'gpt-6.1-sol'), { runner: 'codex', model: 'gpt-6.1-sol' })
  assert.deepEqual(pickModel(option, 'codex', ''), { runner: 'codex' })
  assert.deepEqual(pickModel(option, 'claude', 'kimi-code'), { runner: 'claude' })
  const picked = confirmOf(cell, 'default', 'codex', 'gpt-6.1-sol')
  assert.deepEqual([picked?.runner, picked?.pick, picked?.model, picked?.command], ['codex', 'gpt-6.1-sol', 'gpt-6.1-sol (Codex), a per-run override', '$review-pr 113'])
  // a picked model the server no longer offers, or one disabled, is shown as no pick
  assert.deepEqual([confirmOf(cell, 'default', 'claude', 'kimi-code')?.pick, confirmOf(cell, 'default', 'claude', 'gone')?.model], ['', 'Opus (Claude Code), from the review slot'])
  // what Start sends: the model only when one is picked
  const body = (model?: string) => JSON.parse(startRequest(113, 'default', 'codex', scenario.repo, scenario.viewer, 't', false, undefined, false, undefined, model).init.body ?? '{}') as Record<string, unknown>
  assert.equal(body('gpt-6.1-sol').model, 'gpt-6.1-sol')
  assert.equal('model' in body(), false)
})

test('a picked agy model runs review only: the confirmation shows Antigravity, its --no-post command, and its post line, and Start sends the model', async () => {
  const cell = await cellOf(config({ models: { slots: { review: ['opus', 'gpt-6.1-terra'] } } }))
  const option = cell.starts.find((start) => start.kind === 'default')!
  assert.deepEqual(pickModel(option, 'claude', 'gemini-4-neon-medium'), { runner: 'agy', model: 'gemini-4-neon-medium' })
  const ask = confirmOf(cell, 'default', 'agy', 'gemini-4-neon-medium')
  assert.deepEqual([ask?.runner, ask?.runnerLabel, ask?.model, ask?.command, ask?.effectKind], ['agy', 'Antigravity', 'gemini-4-neon-medium (Antigravity), a per-run override', '/review-pr 113 --no-post', 'nothing'])
  const body = JSON.parse(startRequest(113, 'default', 'agy', scenario.repo, scenario.viewer, 't', false, undefined, false, undefined, 'gemini-4-neon-medium').init.body ?? '{}') as Record<string, unknown>
  assert.deepEqual([body.runner, body.model], ['agy', 'gemini-4-neon-medium'])
})

test('with Hermes available a picked Hermes model runs review only: the confirmation shows Hermes, its --no-post command, and its post line', async () => {
  const cell = await cellOf(config({ models: { slots: { review: ['opus', 'gpt-6.1-terra'] } } }), ready)
  const ask = confirmOf(cell, 'default', 'hermes', 'kimi-code')
  assert.deepEqual([ask?.runner, ask?.model, ask?.command, ask?.effectKind], ['hermes', 'kimi-code (Hermes), a per-run override', '/review-pr 113 --no-post', 'nothing'])
  assert.deepEqual(ask?.runners.map((runner) => runner.name), ['claude', 'codex', 'hermes'])
  // with no pick, Hermes is no runner of its own for this slot
  assert.deepEqual(confirmOf(cell, 'default', 'claude')?.runners.map((runner) => runner.name), ['claude', 'codex'])
})

test('a review in tandem names its primary, read from the review pair, and its secondary as the tandem launcher runs it, with a notice when the pair names another secondary; its picker offers Claude models alone', async () => {
  const cell = await cellOf(config({ models: { slots: { review: ['opus', 'gpt-6.1-sol'] } } }))
  const ask = confirmOf(cell, 'tandem', 'claude')
  assert.equal(ask?.model, 'Primary: Opus (Claude Code), from the review slot')
  assert.equal(ask?.secondary, 'Secondary: gpt-6.1-terra (Codex), the tandem launcher\'s default')
  assert.equal(ask?.secondaryNotice, 'The review slot\'s secondary, gpt-6.1-sol, is not what the secondary runs on: the primary starts it through the tandem launcher, which runs its own default, gpt-6.1-terra on Codex.')
  assert.equal(ask?.modelNotice, null)
  assert.deepEqual(ask?.picks?.filter((pick) => !pick.disabled).map((pick) => pick.value), ['', 'sonnet', 'opus'])
  assert.equal(ask?.picks?.find((pick) => pick.value === 'gpt-6.1-sol')?.label, 'gpt-6.1-sol (Codex, gpt-6.1-sol): a review in tandem runs its primary on Claude only')
  assert.equal(confirmOf(cell, 'tandem', 'claude', 'sonnet')?.model, 'Primary: Sonnet (Claude Code), a per-run override')
  // a primary on another runner cannot lead a tandem, so it falls back one step and says why
  const fell = confirmOf(await cellOf(config({ models: { slots: { review: ['gpt-6.1-sol', 'gpt-6.1-terra'] } } })), 'tandem', 'claude')
  assert.equal(fell?.model, 'Primary: Haiku (Claude Code), the fallback in the agent settings')
  assert.equal(fell?.modelNotice, 'The review slot\'s primary, gpt-6.1-sol, runs on Codex, and a review in tandem runs its primary on Claude only, so a tandem start does not use it.')
  assert.equal(fell?.secondaryNotice, null)
  // a single-runner start has no secondary
  assert.equal(confirmOf(cell, 'default', 'claude')?.secondary, null)
})

test('the Models line of a tandem names the primary and the secondary, each with where its model came from, and the secondary\'s notice', () => {
  const line = modelsLine({
    roles: [
      { role: 'primary', id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus', fallback: false, choice: 'slot', notice: null, outcome: null },
      { role: 'secondary', id: 'gpt-6.1-terra', runner: 'codex', provider: 'openai', model: 'gpt-6.1-terra', fallback: false, choice: 'launcher', notice: 'The review slot\'s secondary, gpt-6.1-sol, is not what the secondary runs on.', outcome: null },
    ],
    degraded: false,
  })
  assert.equal(line.text, 'Primary: opus (Claude Code, from its slot) · Secondary: gpt-6.1-terra (Codex, the tandem launcher\'s default)')
  assert.deepEqual(line.flags, ['The review slot\'s secondary, gpt-6.1-sol, is not what the secondary runs on.'])
})

test('a sweep\'s confirmation reads the sweep slot, offers the same picker, and sends the picked model', () => {
  const start = sweepStartOf(config({ models: { slots: { sweep: 'opus' } } }), false)
  assert.equal(start.runner, 'claude')
  assert.equal(sweepConfirmModel(start, 'claude').model, 'Opus (Claude Code), from the Dependabot sweep slot')
  assert.equal(sweepConfirmModel(start, 'codex').model, 'Codex default (Codex), a per-run override')
  const picked = sweepConfirmModel(start, 'claude', 'gpt-6.1-sol')
  assert.deepEqual([picked.runner, picked.pick, picked.model, picked.command], ['codex', 'gpt-6.1-sol', 'gpt-6.1-sol (Codex), a per-run override', `$review-dependabot-sweep ${scenario.repo} --parallel 1`])
  assert.deepEqual(picked.picks?.slice(0, 2).map((pick) => pick.value), ['', 'sonnet'])
  const unset = sweepStartOf(config({}), false)
  assert.equal(sweepConfirmModel(unset, 'claude').model, 'Haiku (Claude Code), the fallback in the agent settings')
  assert.equal(sweepConfirmModel(sweepStartOf(config({ models: { slots: { sweep: 'ghost' } } }), false), 'claude').modelNotice, 'The Dependabot sweep slot names ghost, which is not in the model registry, so a start does not use it.')
  assert.equal(JSON.parse(sweepStartRequest('codex', scenario.repo, scenario.viewer, 't', 'gpt-6.1-sol').init.body ?? '{}').model, 'gpt-6.1-sol')
  assert.equal('model' in JSON.parse(sweepStartRequest('claude', scenario.repo, scenario.viewer, 't').init.body ?? '{}'), false)
})

test('drawer.ts and sweepdrawer.ts draw the model picker as a select that keeps its focus across the rebuild a pick makes, and send the picked model', async () => {
  const drawer = await publicFile('drawer.ts')
  assert.match(drawer, /h\('select', \{ id: 'drawer-model', class: 'confirm-select', 'data-focus-key': 'confirm-model'/)
  assert.match(drawer, /confirm = \{ \.\.\.rest, \.\.\.pickModel\(option, confirm\.runner, picker\.value\) \}/)
  assert.match(drawer, /asked\.fixPrompt, sent\.model, standingInstructionsSent\(asked, option\), asked\.freshSession === true && option\.resumable !== undefined\)/)
  assert.match(drawer, /ask\.secondaryNotice === null \? null : h\('p', \{ class: 'confirm-sources warn-text', 'data-confirm': 'secondary-notice' \}, ask\.secondaryNotice\)/)
  const sweep = await publicFile('sweepdrawer.ts')
  assert.match(sweep, /h\('select', \{ id: 'sweep-model', class: 'confirm-select', 'data-focus-key': 'sweep-model'/)
  assert.match(sweep, /confirm = \{ type: 'start', \.\.\.pickModel\(view\.start, confirm\.runner, picker\.value\) \}/)
  assert.match(sweep, /sweepStartRequest\(sent\.runner, confirmedRepo, confirmedViewer, options\.token, sent\.model\)/)
})

test('a runner chosen with no model picked draws the picker again, so its first entry names the new runner\'s own model and where it comes from', async () => {
  const cell = await cellOf(config({ agent: { runner: 'claude', claudeModel: 'haiku', codexModel: 'gpt-6.1-sol' }, models: { slots: { review: ['opus', 'gpt-6.1-terra'] } } }))
  const claude = confirmOf(cell, 'default', 'claude')
  const codex = confirmOf(cell, 'default', 'codex')
  assert.deepEqual([claude?.picks?.[0]?.label, claude?.pick], ['Opus (Claude Code), from the review slot', ''])
  assert.deepEqual([codex?.picks?.[0]?.label, codex?.pick], ['gpt-6.1-sol (Codex), a per-run override', ''])
  // the drawer draws the confirmation again on a runner change, picked model or not, so the select never keeps the old runner's first entry
  const drawer = await publicFile('drawer.ts')
  const handler = /input\.addEventListener\('change', \(\) => \{\n\s+if \(!input\.checked \|\| confirm\?\.type !== 'start'\) return\n([\s\S]*?)\n\s+\}\)/.exec(drawer)?.[1] ?? ''
  assert.match(handler, /render\(\)/)
  assert.doesNotMatch(handler, /paintConfirm\(\)/)
  // the sweep's confirmation is drawn again whenever its signature changes, and the signature changes with the runner and with the picker's entries, even where the command and the post line are the same
  const start = sweepStartOf(config({ models: { slots: { sweep: 'opus' } } }), false)
  const claudeRun = start.choice.byRunner.claude!
  const alike = { ...start, choice: { ...start.choice, byRunner: { ...start.choice.byRunner, hermes: { ...claudeRun, text: 'kimi-code (Hermes), a per-run override', source: 'override' as const, posts: { ...claudeRun.posts, text: start.posts } } } } }
  assert.equal(sweepConfirmModel(alike, 'claude').command, sweepConfirmModel(alike, 'hermes').command)
  assert.equal(sweepConfirmModel(alike, 'claude').effect, sweepConfirmModel(alike, 'hermes').effect)
  assert.notEqual(sweepConfirmModel(alike, 'claude').picks[0]?.label, sweepConfirmModel(alike, 'hermes').picks[0]?.label)
  assert.notEqual(sweepConfirmSignature(alike, 'claude'), sweepConfirmSignature(alike, 'hermes'))
})

test('a model picked for this run that is no longer offered, or is now disabled, is dropped before Start sends it, and the confirmation shows what will run instead', async () => {
  const loon = { id: 'loon', runner: 'codex', provider: 'openai', model: 'loon-x' }
  const base = [{ id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus' }, { id: 'gpt-6.1-terra', runner: 'codex', provider: 'openai', model: 'gpt-6.1-terra' }, { id: 'kimi-code', runner: 'hermes', provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code' }]
  const slots = { review: ['opus', 'gpt-6.1-terra'] as [string, string], sweep: 'opus' }
  const before = await cellOf(config({ agent: { runner: 'claude', claudeModel: 'haiku', codexModel: 'gpt-6.1-sol' }, models: { registry: [...base, loon], slots } }), ready)
  const option = (cell: AgentCell) => cell.starts.find((start) => start.kind === 'default')!
  // the owner picked loon, then kimi-code, while each could run
  assert.deepEqual(pickModel(option(before), 'claude', 'loon'), { runner: 'codex', model: 'loon' })
  assert.deepEqual(pickModel(option(before), 'claude', 'kimi-code'), { runner: 'hermes', model: 'kimi-code' })
  assert.deepEqual(settledStart(option(before), 'claude', 'codex', 'loon'), { runner: 'codex', model: 'loon' })
  // then loon left the registry, and Hermes became unavailable, while the confirmation was open
  const after = await cellOf(config({ agent: { runner: 'claude', claudeModel: 'haiku', codexModel: 'gpt-6.1-sol' }, models: { registry: base, slots } }), missing)
  const gone = settledStart(option(after), 'claude', 'codex', 'loon')
  assert.deepEqual(gone, { runner: 'codex' })
  const goneAsk = confirmOf(after, 'default', 'codex', 'loon')
  assert.deepEqual([goneAsk?.runner, goneAsk?.pick, goneAsk?.model, goneAsk?.command], ['codex', '', 'gpt-6.1-sol (Codex), a per-run override', '$review-pr 113'])
  // a runner that only the dropped pick gave, with no model of its own, gives way to the slot's
  const disabled = settledStart(option(after), 'claude', 'hermes', 'kimi-code')
  assert.deepEqual(disabled, { runner: 'claude' })
  const disabledAsk = confirmOf(after, 'default', 'hermes', 'kimi-code')
  assert.deepEqual([disabledAsk?.runner, disabledAsk?.pick, disabledAsk?.model, disabledAsk?.effectKind], ['claude', '', 'Opus (Claude Code), from the review slot', 'review'])
  // what the confirmation shows is what Start sends, for every runner and pick
  for (const [runner, model] of [['claude', undefined], ['codex', undefined], ['codex', 'loon'], ['hermes', 'kimi-code'], ['claude', 'gpt-6.1-terra'], ['hermes', undefined]] as const) {
    const sent = settledStart(option(after), 'claude', runner, model)
    const shown = confirmOf(after, 'default', runner, model)
    assert.deepEqual([shown?.runner, shown?.pick], [sent.runner, sent.model ?? ''], `${runner} ${model}`)
  }
  // the drawer sends the settled start, never the pick as it was kept
  const drawer = await publicFile('drawer.ts')
  assert.match(drawer, /const sent = settledStart\(option, cell\.action\.runner, asked\.runner, asked\.model\)/)
  assert.match(drawer, /startRequest\(n, asked\.kind, sent\.runner, [^\n]*, asked\.fixPrompt, sent\.model, standingInstructionsSent\(asked, option\), asked\.freshSession === true && option\.resumable !== undefined\)/)
  // the sweep's start does the same
  const sweepBefore = sweepStartOf(config({ models: { registry: [...base, loon], slots } }), false, false, ready)
  assert.deepEqual(settledSweepStart(sweepBefore, 'codex', 'loon'), { runner: 'codex', model: 'loon' })
  const sweepAfter = sweepStartOf(config({ models: { registry: base, slots } }), false)
  assert.deepEqual(settledSweepStart(sweepAfter, 'codex', 'loon'), { runner: 'codex' })
  assert.deepEqual(settledSweepStart(sweepAfter, 'hermes', 'kimi-code'), { runner: 'claude' })
  const sweepAsk = sweepConfirmModel(sweepAfter, 'hermes', 'kimi-code')
  assert.deepEqual([sweepAsk.runner, sweepAsk.pick, sweepAsk.model], ['claude', '', 'Opus (Claude Code), from the Dependabot sweep slot'])
  const sweep = await publicFile('sweepdrawer.ts')
  assert.match(sweep, /const sent = settledSweepStart\(view\.start, asked\.runner, asked\.model\)/)
  assert.match(sweep, /sweepStartRequest\(sent\.runner, confirmedRepo, confirmedViewer, options\.token, sent\.model\)/)
})
