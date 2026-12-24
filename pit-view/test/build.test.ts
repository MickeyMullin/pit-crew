// test/build.test.ts
// the pure half of a build (section 13 of DESIGN.md, Builds): the strict reading of result.json, the branch the template makes, the model a start runs on, the brief and what a session that goes on is handed, its command line, and what the notes say. Everything named is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerWords, branchNameOf, briefText, buildArgs, buildInvocation, chooseBuildModel, doneNote, endedNote, instructionsText, parseBuildResult, questionNote, sizeFamilies, slugOf, startNote } from '../src/build.ts'
import type { BriefInput, BuildPlace } from '../src/build.ts'
import { defaultBranchTemplate, defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { suggestedModels } from '../src/dispatch.ts'
import type { LaunchSpec } from '../src/launcher.ts'

const branch = 'feat/invented-search-0302'
const result = { schema: 'pit-crew/build-result@1', command: 'build-item', status: 'done', branch, pr: 12, handoff: '/runs/7/HANDOFF.md', summary: 'Built it.', question: null, error: null }
const read = (patch: Record<string, unknown> = {}) => parseBuildResult(JSON.stringify({ ...result, ...patch }), branch)

test('a result is taken only whole and only as this build\'s: every field checked, the branch its own, a question exactly with needsInput and an error exactly with failed', () => {
  assert.deepEqual(read(), { ok: true, value: result })
  assert.equal(read({ status: 'needsInput', pr: null, handoff: null, question: 'Which?' }).ok, true)
  // a question may come once the PR is open
  assert.equal(read({ status: 'needsInput', question: 'Which?' }).ok, true)
  assert.equal(read({ status: 'failed', pr: null, handoff: null, error: 'It broke.' }).ok, true)
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ schema: 'pit-crew/fix-result@1' }, /schema/], [{ command: 'fix-pr' }, /command/], [{ status: 'ok' }, /status/],
    [{ branch: 'main' }, /branch must be feat\/invented-search-0302/], [{ pr: '12' }, /pr must/], [{ pr: 0 }, /pr must/], [{ pr: 1.5 }, /pr must/],
    [{ pr: null }, /must name the PR/], [{ handoff: null }, /must name its handoff/], [{ handoff: 4 }, /handoff must/],
    [{ summary: ' ' }, /summary/], [{ summary: 'x'.repeat(4_001) }, /summary/], [{ summary: null }, /summary/],
    [{ question: 'Which?' }, /question must be set exactly/], [{ status: 'needsInput' }, /question must be set exactly/], [{ status: 'needsInput', question: ' ' }, /question must be text/],
    [{ error: 'No.' }, /error must be set exactly/], [{ status: 'failed' }, /error must be set exactly/],
    [{ extra: 1 }, /extra is not a field/],
  ]
  for (const [patch, words] of refused) {
    const answer = read(patch)
    assert.ok(!answer.ok, JSON.stringify(patch))
    assert.match(answer.error, words)
  }
  for (const text of ['', '{', '[]', 'null', '"done"']) assert.equal(parseBuildResult(text, branch).ok, false, text)
  // a field left out is not the same as null
  const { error: _error, ...partial } = result
  assert.equal(parseBuildResult(JSON.stringify(partial), branch).ok, false)
})

test('the branch comes from the template: fix for a bug and feat for anything else, a slug cut at a word, and no separator left behind by a field with nothing to say', () => {
  assert.equal(slugOf('  Café menu: don\'t drop (2nd) lines!  '), 'cafe-menu-dont-drop-2nd-lines')
  assert.equal(slugOf('one two three four five six seven eight nine ten eleven'), 'one-two-three-four-five-six-seven-eight')
  assert.equal(slugOf('x'.repeat(60)), 'x'.repeat(40))
  assert.equal(slugOf('¿¡…'), '')
  const facts = { id: 41, title: 'Invented search', kind: 'work', ticketKey: null, mmdd: '0302' }
  assert.equal(branchNameOf(defaultBranchTemplate, facts), 'feat/invented-search-0302')
  assert.equal(branchNameOf(defaultBranchTemplate, { ...facts, kind: 'bug' }), 'fix/invented-search-0302')
  assert.equal(branchNameOf(defaultBranchTemplate, { ...facts, kind: null, title: '…' }), 'feat/item-41-0302')
  const template = '{type}/{ticket}-{slug}'
  assert.equal(branchNameOf(template, { ...facts, ticketKey: 'INV-9' }), 'feat/INV-9-invented-search')
  assert.equal(branchNameOf(template, facts), 'feat/invented-search')
  assert.equal(branchNameOf('{ticket}/{id}_{ticket}', facts), '41')
  assert.equal(branchNameOf('me/{slug}-{ticket}-{mmdd}', facts), 'me/invented-search-0302')
})

test('the model: the start\'s own pick, then the size Dispatch suggests, then the build slot, then the agent settings, always of the runner started', () => {
  const config = (patch: Partial<Config> = {}): Config => ({ ...defaultConfig(), ...patch })
  const bare = config()
  // with nothing set the slot is Sonnet
  assert.deepEqual(chooseBuildModel(bare, 'claude', null), { model: 'sonnet', source: 'slot', notice: null })
  // a slot of the other provider names no model for this one
  const codex = chooseBuildModel(bare, 'codex', null)
  assert.ok(!('problem' in codex))
  assert.deepEqual([codex.model, codex.source], [bare.agent.codexModel ?? null, 'agent'])
  assert.match(codex.notice!, /The build slot names a model of Claude, so Codex runs on the agent settings' model\./)
  const slotted = config({ models: { slots: { build: 'gpt-6.1-sol' } } } as Partial<Config>)
  assert.deepEqual(chooseBuildModel(slotted, 'codex', null), { model: 'gpt-6.1-sol', source: 'slot', notice: null })
  // the task's size overrides the slot, on either provider
  assert.deepEqual(chooseBuildModel(bare, 'claude', 'large'), { model: 'opus', source: 'size', notice: null })
  assert.deepEqual(chooseBuildModel(slotted, 'codex', 'medium'), { model: 'gpt-6.1-terra', source: 'size', notice: null })
  // Claude takes a family's name with no entry for it; Codex has no such name, so the slot runs and the notice says why
  assert.deepEqual(chooseBuildModel(bare, 'claude', 'small'), { model: 'haiku', source: 'size', notice: null })
  const small = chooseBuildModel(slotted, 'codex', 'small')
  assert.ok(!('problem' in small))
  assert.deepEqual([small.model, small.source], ['gpt-6.1-sol', 'slot'])
  assert.match(small.notice!, /suggests a small model, and the registry has no Codex model of that size \(luna\)/)
  // the pick wins over both, and must be the registry's and the runner's own
  assert.deepEqual(chooseBuildModel(bare, 'claude', 'large', 'sonnet'), { model: 'sonnet', source: 'picked', notice: null })
  assert.deepEqual(chooseBuildModel(bare, 'claude', null, 'gpt-6.1-sol'), { problem: 'gpt-6.1-sol runs on codex, not claude' })
  assert.deepEqual(chooseBuildModel(bare, 'claude', null, 'nope'), { problem: 'nope is not in the model registry' })
  // Claude also takes a family's name with no entry for it, as a size does; Codex has no such names
  assert.deepEqual(chooseBuildModel(bare, 'claude', null, 'haiku'), { model: 'haiku', source: 'picked', notice: null })
  assert.deepEqual(chooseBuildModel(bare, 'codex', null, 'haiku'), { problem: 'haiku is not in the model registry' })
  assert.deepEqual(chooseBuildModel(bare, 'codex', null, 'luna'), { problem: 'luna is not in the model registry' })
  // every size Dispatch knows has a family on both
  for (const runner of ['claude', 'codex'] as const) assert.deepEqual(Object.keys(sizeFamilies[runner]).sort(), [...suggestedModels].sort())
})

const input: BriefInput = {
  task: { id: 41, title: 'Invented search', kind: 'work', body: 'Find near misses.\n', url: 'https://board.example.test/tasks/41' },
  checklist: [{ text: 'Finds one', checked: false }, { text: 'Reads two', checked: true }],
  register: [{ number: 7, sourceKind: 'meeting', text: 'Search misses names', detail: 'One wrong letter\n\nTwo is too many', sourceUrl: 'https://notes.example.test/1' }, { number: 9, sourceKind: 'sow', text: null, detail: null, sourceUrl: 'javascript:alert(1)' }],
  ticket: { key: 'INV-9', summary: 'Invented ticket', status: 'To Do', url: 'https://tickets.example.test/INV-9' },
  constraints: 'Every PR is a draft.',
}
const place: BuildPlace = { repo: 'octo-example/orbit', branch, base: 'main', baseSha: 'a'.repeat(40), worktree: '~/agents/worktrees/orbit-x' }

test('the brief holds the task, its checklist, its ticket, its register lines with their links, and the constraints, and says so where there is none', () => {
  assert.equal(briefText(input), `# Build brief: work item #41

## The task

Dispatch task #41 (work): Invented search
https://board.example.test/tasks/41

Find near misses.

### Checklist

- [ ] Finds one
- [x] Reads two

## The ticket

INV-9: Invented ticket (To Do)
https://tickets.example.test/INV-9

## Register lines

- Line 7 (meeting, https://notes.example.test/1): Search misses names
  One wrong letter

  Two is too many
- Line 9 (sow, no link): (no text)

## Standing constraints

Every PR is a draft.
`)
  const empty = briefText({ task: { ...input.task, kind: null, body: ' ' }, checklist: [], register: [], ticket: null, constraints: null })
  for (const words of ['Dispatch task #41: Invented search', '(The task has no body.)', '(The task has no checklist.)', '(No ticket.)', '(No register line is linked.)', '(None are set.)']) assert.ok(empty.includes(words), words)
  assert.match(briefText({ ...input, ticket: { key: 'INV-9', summary: null, status: null, url: null } }), /INV-9: \(its summary is not known here\)\nno link/)
})

test('a session is handed its place after the brief, and one that goes on from another also what that one left and the owner\'s answer, fenced so quoted text cannot close the fence', () => {
  const brief = briefText(input)
  const first = instructionsText(brief, place, null, null)
  assert.ok(first.startsWith(brief.trimEnd()))
  assert.ok(first.endsWith(`## This build\n\nRepository: octo-example/orbit\nBranch: ${branch}\nBase: main at ${'a'.repeat(40)}\nWorktree: ~/agents/worktrees/orbit-x\n`))
  assert.doesNotMatch(first, /last session|owner's answer/)
  const handed = instructionsText(brief, place, { why: 'It hit a limit.', handoff: 'Done so far:\n```\ncode\n```', commits: null, changes: null }, { question: 'Which?', answer: 'The first.' })
  assert.ok(handed.includes('## Where the last session left off\n\nIt hit a limit.\n\nIts handoff:\n\n````\nDone so far:\n```\ncode\n```\n````\n'))
  assert.ok(handed.endsWith('## The owner\'s answer\n\nThe last session stopped with this question:\n\n```\nWhich?\n```\n\nThe owner answered:\n\n```\nThe first.\n```\n'))
  const bare = instructionsText(brief, place, { why: 'It hit a limit.', handoff: null, commits: 'abc1234 First step', changes: null }, null)
  assert.match(bare, /It wrote no handoff\. Its commits on the branch, newest first:\n\n```\nabc1234 First step\n```\n\nWhat it left uncommitted in the worktree:\n\n```\n\(could not be read\)\n```/)
})

test('both runners start build-item with the brief flag and the run folder, and an answer resumes the session that asked, never a fork', () => {
  const spec: LaunchSpec = { command: 'build-item', args: buildArgs(41), cwd: '/w', runDir: '/runs/7', home: '/home/invented', sessionId: 's-1', claudeModel: 'sonnet', codexModel: 'gpt-6.1-sol', reportsDir: '/out', worktreesDir: '/trees', gitRoots: ['/clone/.git'] }
  assert.deepEqual(buildArgs(41), ['41', '--extra-instructions'])
  const claude = buildInvocation('claude', spec, null)
  assert.match(claude.stdin!, /\/build-item 41 --extra-instructions --emit-json=\/runs\/7/)
  assert.equal(claude.args[claude.args.indexOf('--session-id') + 1], 's-1')
  const codex = buildInvocation('codex', spec, null)
  assert.match([...codex.args, codex.stdin ?? ''].join('\n'), /build-item 41 --extra-instructions --emit-json=\/runs\/7/)
  assert.ok(codex.args.includes('gpt-6.1-sol'))
  const words = answerWords('The first.')
  for (const runner of ['claude', 'codex'] as const) {
    const resumed = buildInvocation(runner, spec, { sessionId: 's-1', words })
    const all = [...resumed.args, resumed.stdin ?? ''].join('\n')
    assert.match(all, runner === 'claude' ? /--resume\ns-1/ : /resume/)
    assert.ok(all.includes('s-1') && all.includes('The first.') && all.includes('build-item 41 --extra-instructions --emit-json=/runs/7'), runner)
    assert.doesNotMatch(all, /--fork-session/)
  }
})

test('the notes on the task say what happened, in words, with the PR\'s link, the session, and what was kept', () => {
  assert.equal(startNote('codex', null, branch, 'main'), `Pit View started a build on Codex, on branch ${branch} off main.`)
  assert.equal(doneNote('claude', 12, null, 'Built it.', 95 * 60_000, null), 'The build on Claude finished in 1 h 35 min and opened draft PR #12.\n\nBuilt it.')
  assert.equal(doneNote('claude', 12, 'https://github.example.test/12', 'Built it.', 1_000, 'claude:s-1'), 'The build on Claude finished in 1 min and opened draft PR #12 (https://github.example.test/12).\n\nBuilt it.\n\nSession: claude:s-1')
  assert.match(questionNote('codex', 'Which?'), /^The build on Codex stopped with a question\. .*\n\nWhich\?$/)
  assert.equal(endedNote('claude', 'failed: it broke.', branch, true), `The build on Claude failed: it broke. Its branch ${branch} and its worktree are kept. The task is released.`)
  assert.equal(endedNote('claude', 'failed: it broke.', null, false), 'The build on Claude failed: it broke.')
})
