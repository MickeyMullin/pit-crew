// test/commands.test.ts
// a start whose Claude command is not installed (section 8 of DESIGN.md, Launching runs, Installed commands): the read of the command files, the offers that follow it in both states, and the page's confirmations and action buttons built from those offers. The server's refusal, and an install taking effect with no restart, are in test/server.test.ts
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { actionConfirmModel, actionOffers } from '../public/actionsview.ts'
import { createDrawer } from '../public/drawer.ts'
import type { ActionConfirm } from '../public/actionsview.ts'
import { startConfirmModel, startsModel } from '../public/drawerview.ts'
import { sweepConfirmModel } from '../public/sweepview.ts'
import { claudeCommandFile, claudeCommands, commandRefusal, missingCommandText, noneMissing, readMissingCommands } from '../src/commands.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell, startOptions } from '../src/launcher.ts'
import { isRegularFile } from '../src/server.ts'
import { sweepStartOf } from '../src/sweeps.ts'
import { scenario } from './fixtures/scenario.ts'
import { installFakeBrowser, press, tick } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { openPage1, openPage2, tempDir } from './helpers.ts'

const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }
const nodes: readonly RawOpenPr[] = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
const prOf = (number: number): RawOpenPr => {
  const pr = nodes.find((candidate) => candidate.number === number)
  assert.ok(pr !== undefined, `fixture PR #${number}`)
  return pr
}

const missing = (...commands: string[]): ReadonlySet<string> => new Set(commands)

test('the check reads only whether a regular file is at ~/.claude/commands/<command>.md, for each command Pit View starts on Claude', async () => {
  const temp = await tempDir()
  try {
    const home = temp.dir
    assert.deepEqual(claudeCommands, ['review-pr', 'review-stack', 'review-dependabot', 'review-dependabot-sweep', 'relevancy-pr', 'fix-pr', 'fix-ci', 'update-pr', 'research-items', 'build-item'])
    assert.equal(claudeCommandFile('/home/tester', 'update-pr'), '/home/tester/.claude/commands/update-pr.md')
    // nothing installed: every command is missing
    assert.deepEqual([...readMissingCommands(home, isRegularFile)], claudeCommands)
    const folder = join(home, '.claude', 'commands')
    await mkdir(folder, { recursive: true })
    // a file installed is found, its contents never matter, a link to a file counts as Claude follows it, and a folder at the name is not a command
    await writeFile(join(folder, 'review-pr.md'), '')
    await writeFile(join(home, 'elsewhere.md'), 'x')
    await symlink(join(home, 'elsewhere.md'), join(folder, 'fix-pr.md'))
    await mkdir(join(folder, 'update-pr.md'))
    await symlink(join(home, 'gone.md'), join(folder, 'review-stack.md'))
    assert.deepEqual([...readMissingCommands(home, isRegularFile)], ['review-stack', 'review-dependabot', 'review-dependabot-sweep', 'relevancy-pr', 'fix-ci', 'update-pr', 'research-items', 'build-item'])
    // installing the rest, the dangling link's target included, leaves the folder at update-pr.md, which is still no command
    for (const command of claudeCommands.filter((name) => name !== 'update-pr')) await writeFile(join(folder, `${command}.md`), '')
    assert.deepEqual([...readMissingCommands(home, isRegularFile)], ['update-pr'])
  } finally {
    await temp.cleanup()
  }
})

test('the refusal names the command and its file with ~, applies to Claude alone, and never to a command nobody listed', () => {
  const text = missingCommandText('update-pr')
  assert.equal(text, 'the Claude command /update-pr is not installed: ~/.claude/commands/update-pr.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew')
  assert.equal(commandRefusal(missing('update-pr'), 'update-pr', 'claude'), text)
  for (const runner of ['codex', 'hermes', 'agy']) assert.equal(commandRefusal(missing('update-pr'), 'update-pr', runner), null, runner)
  assert.equal(commandRefusal(missing('update-pr'), 'review-pr', 'claude'), null)
  assert.equal(commandRefusal(noneMissing, 'update-pr', 'claude'), null)
})

test('with every command installed the starts are as before: no start carries the reason', () => {
  for (const number of [101, 104, 106, 113, 114]) {
    for (const option of startOptions(prOf(number), config, null, false)) {
      assert.equal(option.commandMissing, undefined, `#${number} ${option.kind}`)
      assert.equal(option.unavailable, null, `#${number} ${option.kind}`)
    }
  }
  assert.equal(agentCell(prOf(101), config, undefined, undefined).updateRefusal, undefined)
  assert.equal(sweepStartOf(config, false).commandMissing, undefined)
})

test('a start that runs on Claude alone is disabled with the reason, and one that Codex can run keeps its button and carries the reason for its confirmation', () => {
  const reason = missingCommandText('review-pr')
  const starts = startOptions(prOf(106), config, null, false, null, [], false, undefined, missing('review-pr'))
  const tandem = starts.find((option) => option.kind === 'tandem')
  const plain = starts.find((option) => option.kind === 'default')
  assert.deepEqual([tandem?.unavailable, tandem?.commandMissing], [reason, reason])
  assert.deepEqual([plain?.unavailable, plain?.commandMissing], [null, reason])
  // a Fix session and a CI fix can run on Codex, so neither is disabled
  const fix = startOptions(prOf(101), config, null, false, null, [], false, undefined, missing('fix-pr')).find((option) => option.kind === 'fix')
  assert.deepEqual([fix?.unavailable, fix?.commandMissing], [null, missingCommandText('fix-pr')])
  // a relevancy check, a stack review, and a Dependabot review are refused only for their own command
  const relevancy = startOptions(prOf(101), config, null, false, null, [], false, undefined, missing('relevancy-pr')).find((option) => option.kind === 'relevancy')
  assert.deepEqual([relevancy?.unavailable, relevancy?.commandMissing], [null, missingCommandText('relevancy-pr')])
  const stack = startOptions(prOf(106), config, { position: 2, size: 3 }, false, null, [], false, undefined, missing('review-stack'))
  assert.deepEqual(stack.map((option) => [option.kind, option.commandMissing ?? null]), [['tandem', null], ['default', null], ['stack', missingCommandText('review-stack')]])
  const bot = startOptions(prOf(114), config, null, false, null, [], false, undefined, missing('review-dependabot'))
  assert.deepEqual(bot.map((option) => [option.kind, option.commandMissing ?? null]), [['default', missingCommandText('review-dependabot')]])
  // a start already stopped for another reason keeps that reason
  const busy = startOptions(prOf(106), config, null, true, null, [], false, undefined, missing('review-pr')).find((option) => option.kind === 'tandem')
  assert.match(busy?.unavailable ?? '', /already in flight/)
})

test('the drawer shows the reason under a disabled button, and the confirmation turns Start off only while Claude is the runner chosen', () => {
  const cell = agentCell(prOf(106), config, undefined, undefined, null, null, undefined, [], undefined, undefined, missing('review-pr'))
  const buttons = startsModel(cell, true, 106).buttons
  assert.deepEqual(buttons.map((button) => [button.kind, button.disabled, button.reason]), [
    ['tandem', true, 'The Claude command /review-pr is not installed: ~/.claude/commands/review-pr.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew.'],
    ['default', false, null],
  ])
  const row = { number: 106, title: 'Invented title', headRef: 'feat/b' }
  assert.equal(startConfirmModel(row, cell, 'default', 'claude')?.refusal, 'The Claude command /review-pr is not installed: ~/.claude/commands/review-pr.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew.')
  assert.equal(startConfirmModel(row, cell, 'default', 'codex')?.refusal, null)
  // installed again: nothing is refused
  const installed = agentCell(prOf(106), config, undefined, undefined)
  assert.deepEqual(startsModel(installed, true, 106).buttons.map((button) => button.disabled), [false, false])
  assert.equal(startConfirmModel(row, installed, 'default', 'claude')?.refusal, null)
})

test('Update branch and Resolve conflicts stay on the row, disabled with both reasons, while neither Claude nor Codex can run update-pr, and their confirmation cannot be confirmed', () => {
  const refused = agentCell(prOf(101), config, undefined, undefined, null, null, undefined, [], undefined, undefined, missing('update-pr'), { codex: 'Codex is not signed in' })
  assert.equal(refused.updateRefusal, `${missingCommandText('update-pr')}; Codex is not signed in`)
  // either one is enough
  assert.equal(agentCell(prOf(101), config, undefined, undefined, null, null, undefined, [], undefined, undefined, missing('update-pr')).updateRefusal, undefined)
  assert.equal(agentCell(prOf(101), config, undefined, undefined, null, null, undefined, [], undefined, undefined, undefined, { codex: 'Codex is not signed in' }).updateRefusal, undefined)
  // Claude's file missing alone refuses nothing, and is carried so that the confirmation names Codex's model
  assert.equal(agentCell(prOf(101), config, undefined, undefined, null, null, undefined, [], undefined, undefined, missing('update-pr')).updateCommandMissing, missingCommandText('update-pr'))
  assert.equal('updateCommandMissing' in agentCell(prOf(101), config, undefined, undefined), false)
  // review-pr alone missing leaves the Update session alone
  assert.equal(agentCell(prOf(101), config, undefined, undefined, null, null, undefined, [], undefined, undefined, missing('review-pr')).updateRefusal, undefined)
  const row = (agent: OpenRow['agent']): OpenRow => ({
    number: 101, section: 'mine', url: 'https://example.test/owner/name/pull/101', title: 'Invented title', author: { login: scenario.viewer, alias: 'You' },
    headRef: 'fix/retry', baseRef: 'main', primaryBase: true, headOid: '755b78b', headSha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7',
    merge: { state: 'blocked', label: 'blocked' }, issues: [{ kind: 'conflicts' }], reviewers: [], selfReview: { state: 'none' }, agent,
  } as unknown as OpenRow)
  const reason = 'The Claude command /update-pr is not installed: ~/.claude/commands/update-pr.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew; Codex is not signed in.'
  const offers = actionOffers(row(refused), true).filter((offer) => offer.action === 'update' || offer.action === 'resolveConflicts')
  assert.deepEqual(offers, [{ action: 'update', text: 'Update branch', reason }, { action: 'resolveConflicts', text: 'Resolve conflicts', reason }])
  const ask = (action: 'update' | 'resolveConflicts'): ActionConfirm => ({ type: 'action', action, repo: scenario.repo, viewer: scenario.viewer, reviewer: '', headSha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', baseRef: 'main' })
  assert.equal(actionConfirmModel(row(refused), ask('update'), [])?.canConfirm, false)
  assert.equal(actionConfirmModel(row(refused), ask('resolveConflicts'), [])?.canConfirm, false)
  // installed: the same buttons, enabled, and confirmable
  const installed = agentCell(prOf(101), config, undefined, undefined)
  assert.deepEqual(actionOffers(row(installed), true).filter((offer) => offer.action === 'update' || offer.action === 'resolveConflicts'), [{ action: 'update', text: 'Update branch' }, { action: 'resolveConflicts', text: 'Resolve conflicts' }])
  assert.equal(actionConfirmModel(row(installed), ask('update'), [])?.canConfirm, true)
})

test('a sweep keeps its button, since Codex can run it, and its confirmation turns Start off only for Claude', () => {
  const start = sweepStartOf(config, false, false, undefined, missing('review-dependabot-sweep'))
  assert.equal(start.unavailable, null)
  assert.equal(start.commandMissing, missingCommandText('review-dependabot-sweep'))
  assert.equal(sweepConfirmModel(start, 'claude').refusal, 'The Claude command /review-dependabot-sweep is not installed: ~/.claude/commands/review-dependabot-sweep.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew.')
  assert.equal(sweepConfirmModel(start, 'codex').refusal, null)
  assert.equal(sweepConfirmModel(sweepStartOf(config, false), 'claude').refusal, null)
})

// the real drawer on the fake page, for one row and the cell the server would serve for it; fetch records what the page sends
const throughDrawer = async (row: OpenRow, run: (root: FakeElement, sent: { url: string, body: Record<string, unknown> | null }[]) => Promise<void>): Promise<void> => {
  const sent: { url: string, body: Record<string, unknown> | null }[] = []
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      sent.push({ url: String(input), body: typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null })
      return new Response(JSON.stringify({ id: 9 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch)
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement, token: 't', nowMs: () => Date.now(), rowOf: (n) => n === row.number ? row : undefined, repo: () => scenario.repo, viewer: () => scenario.viewer,
      say: () => undefined, reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined }, sweepLink: () => null, openSweep: () => undefined,
    })
    drawer.open(row.number, { key: `agent:${row.number}`, number: row.number })
    for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    await run(root, sent)
  } finally {
    fake.restore()
  }
}

test('in the real drawer, a Claude-only start is a disabled button with its reason under it, and a review confirmation has Start off on Claude and on again for Codex, which is what it sends', async () => {
  const cell = agentCell(prOf(106), config, undefined, undefined, null, null, undefined, [], undefined, undefined, missing('review-pr'))
  const row = { number: 106, url: 'https://example.test/pull/106', title: 'Invented title', author: { login: 'casey-rowe', alias: 'Casey' }, section: 'others', headRef: 'feat/a', baseRef: 'main', headOid: 'a'.repeat(40), headSha: 'a'.repeat(40), agent: cell } as unknown as OpenRow
  const reason = 'The Claude command /review-pr is not installed: ~/.claude/commands/review-pr.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew.'
  await throughDrawer(row, async (root, sent) => {
    const byKey = (key: string): FakeElement | null => root.querySelector(`[data-focus-key="${key}"]`)
    const tandem = byKey('start:tandem')
    assert.equal(tandem?.disabled, true)
    assert.equal(root.querySelector(`#${tandem?.getAttribute('aria-describedby') ?? ''}`)?.textContent, reason)
    assert.equal(byKey('start:default')?.disabled, false)
    press(byKey('start:default')!)
    assert.equal(byKey('confirm-go')?.disabled, true)
    assert.equal(root.querySelector('[data-confirm="refusal"]')?.textContent, reason)
    assert.match(byKey('confirm-go')?.getAttribute('aria-describedby') ?? '', /drawer-confirm-refusal/)
    // even a click that reaches it sends nothing
    press(byKey('confirm-go')!)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(sent.length, 0)
    // Codex finds its own copy of the command, so choosing it turns Start on and the line goes
    tick(byKey('confirm-runner:codex')!)
    assert.equal(byKey('confirm-go')?.disabled, false)
    assert.equal(root.querySelector('[data-confirm="refusal"]'), null)
    press(byKey('confirm-go')!)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(sent.map((request) => [request.url, request.body?.kind, request.body?.runner]), [['/api/prs/106/runs', 'default', 'codex']])
  })
})

test('in the real drawer, Update branch and Resolve conflicts are disabled with the reason while neither provider can run update-pr, and enabled once one can', async () => {
  const rowWith = (agent: OpenRow['agent']): OpenRow => ({
    number: 101, url: 'https://example.test/pull/101', title: 'Invented title', author: { login: scenario.viewer, alias: 'You' }, section: 'mine', group: 'changes',
    headRef: 'fix/retry', baseRef: 'main', primaryBase: true, headOid: '755b78b', headSha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7',
    merge: { state: 'blocked', label: 'blocked' }, issues: [{ kind: 'conflicts' }], reviewers: [], selfReview: { state: 'none' }, agent,
  } as unknown as OpenRow)
  const reason = 'The Claude command /update-pr is not installed: ~/.claude/commands/update-pr.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew; Codex is not signed in.'
  await throughDrawer(rowWith(agentCell(prOf(101), config, undefined, undefined, null, null, undefined, [], undefined, undefined, missing('update-pr'), { codex: 'Codex is not signed in' })), async (root) => {
    for (const action of ['update', 'resolveConflicts']) {
      const button = root.querySelector(`[data-focus-key="action:${action}"]`)
      assert.equal(button?.disabled, true, action)
      assert.equal(root.querySelector(`#${button?.getAttribute('aria-describedby') ?? ''}`)?.textContent, reason, action)
    }
  })
  await throughDrawer(rowWith(agentCell(prOf(101), config, undefined, undefined)), async (root) => {
    for (const action of ['update', 'resolveConflicts']) {
      const button = root.querySelector(`[data-focus-key="action:${action}"]`)
      assert.equal(button?.disabled, false, action)
      assert.equal(button?.getAttribute('aria-describedby'), null, action)
    }
  })
})
