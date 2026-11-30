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
import { startRequest } from '../public/agent.ts'
import type { AgentCell } from '../public/agent.ts'
import { defaultRunner, drawerModel, modelsLine } from '../public/drawerview.ts'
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

const confirmOf = (cell: AgentCell, kind: 'default' | 'tandem', runner: 'claude' | 'codex' | 'hermes') =>
  drawerModel({ row: rowOf(cell), open: true, runs: { state: 'loading' }, reports: { state: 'loading' }, confirm: { type: 'start', kind, runner }, people: [] } as DrawerInput).confirm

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

test('a review in tandem reads no slot: its confirmation keeps the agent settings\' model as before, with no source and no notice', async () => {
  const cell = await cellOf(config({ models: { slots: { review: ['ghost', 'opus'] } } }))
  const ask = confirmOf(cell, 'tandem', 'claude')
  assert.equal(ask?.model, 'Haiku')
  assert.equal(ask?.modelNotice, null)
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
