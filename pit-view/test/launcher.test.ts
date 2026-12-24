// test/launcher.test.ts
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { confirmHolds, drawerModel, storedAskModel } from '../public/drawerview.ts'
import type { Confirm } from '../public/drawerview.ts'
import { openCache } from '../src/cache.ts'
import type { Run, RunChanges } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { ciStateOf } from '../src/derive.ts'
import type { OpenRow } from '../src/derive.ts'
import { createGh } from '../src/github.ts'
import type { RawOpenPr, Runner } from '../src/github.ts'
import {
  agentCell, childEnv, currentOffers, claudeInvocation, codexInvocation, codexNote, createLauncher, createReviewLine, defaultRun, descendantGroups, doneText, emptyStream, gitConfigEnv,
  emptySteps, fixOfferOf, foldStream, foldSteps, isHttpUrl, isTandemRun, judge, LaunchError, notOffered, parsePs, parseResult, parseStepEvent, procsFrom, remoteNamesRepo,
  modelLabels, noteKind, postRefused, requestText, reviewFits, runners, runView, shellPath, startOptions, stepsOf, systemFs, updateRequest,
  codexSandboxArgs, advisoryNote, splitAdvisory, withAdvisory, unprovedLookups,
} from '../src/launcher.ts'
import type { Launcher, LaunchSpec, ReviewResult, RunResultJson, StartRequest, StepEvent } from '../src/launcher.ts'
import type { KeyHolder } from '../src/keyholder.ts'
import { profileEnvPath } from '../src/openrouter.ts'
import { createPoller } from '../src/poller.ts'
import type { Patch } from '../src/poller.ts'
import { scenario } from './fixtures/scenario.ts'
import { sweepRequest } from '../src/sweeps.ts'
import { autoReviewOn, conductorCall, fakeLaunch, fakeRemotes, fakeRunner, fakeTime, fixCommits, armedGate as gate, gatedGh, githubCalls, quiet, refusableClone, waitFor, within, fixHead, fixPushedHead, fixRequest, fixResult, fixtureRunner, ok, openPage1, openPage2, reviewResult, tempDir, updateHead, updateResult } from './helpers.ts'
import type { FakeLaunch, FakeRunner } from './helpers.ts'

const second = 1000

const baseConfig = (): Config => ({ ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', autoReview: autoReviewOn() })

const fixturePrs = async (): Promise<Map<number, RawOpenPr>> => {
  const nodes = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  return new Map(nodes.map((pr) => [pr.number, pr]))
}

const prOf = async (number: number): Promise<RawOpenPr> => {
  const pr = (await fixturePrs()).get(number)
  assert.ok(pr !== undefined, `fixture PR #${number}`)
  return pr
}

// a run row as the cache would hold it, for the pure cell functions
const runRow = (patch: Partial<Run> = {}): Run => ({
  extraInstructions: null, models: null, sessionStart: null, jumped: false, postForm: null, postHead: null, markCleared: null,
  id: 7, repo: scenario.repo, number: 106, command: 'review-pr', args: ['106'], label: 'Re-review', runner: 'claude',
  cwd: '~/dev/orbit', dir: '~/.local/state/pit-view/runs/7', sessionId: 'sess-1', pid: 4001, pidStartedAt: 'start-4001',
  startedAt: '2026-10-26T14:00:00Z', lastStepAt: null, step: null, stepState: null, steps: null, finishedAt: null, status: 'running',
  result: null, note: null, costUsd: null, resume: 'cd ~/dev/orbit && claude --resume sess-1', resolvedByHand: false, firstNote: null, reportHash: null, postAttemptedAt: null, origin: 'manual', tick: null, reason: null, queuedAt: null, posting: false, worktree: null, headOid: null, ...patch,
})

const spec = (patch: Partial<LaunchSpec> = {}): LaunchSpec => ({
  command: 'review-pr', args: ['106'], cwd: '/home/tester/dev/orbit', runDir: '/home/tester/.local/state/pit-view/runs/3', home: '/home/tester',
  sessionId: '6f1c1f9e-0000-4000-8000-000000000003', claudeModel: 'sonnet', reportsDir: '/Volumes/Data/agents/output', worktreesDir: '/Volumes/Data/agents/worktrees', ...patch,
})

// command lines

test('Claude starts exactly as Launching runs pins it, with the request as one stream-json user message', () => {
  const invocation = claudeInvocation(spec())
  assert.equal(invocation.command, 'claude')
  assert.deepEqual(invocation.args, [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--model', 'sonnet', '--session-id', '6f1c1f9e-0000-4000-8000-000000000003', '--permission-mode', 'auto',
    '--add-dir', '/home/tester/agents',
  ])
  assert.ok(invocation.stdin?.endsWith('\n'))
  assert.deepEqual(JSON.parse(invocation.stdin ?? ''), {
    type: 'user',
    message: { role: 'user', content: '/review-pr 106 --emit-json=/home/tester/.local/state/pit-view/runs/3' },
  })
  // never --bare or --safe-mode, which drop the sign-in or the installed commands
  assert.ok(!invocation.args.some((arg) => arg === '--bare' || arg === '--safe-mode'))
})

test('every Claude run carries --model from the configured claudeModel, and the model is the one that was set', () => {
  const modelOf = (args: readonly string[]): string | undefined => args[args.indexOf('--model') + 1]
  for (const command of ['review-pr', 'review-dependabot', 'review-stack', 'fix-pr']) {
    assert.equal(modelOf(claudeInvocation(spec({ command })).args), 'sonnet', command)
  }
  const opus = claudeInvocation(spec({ claudeModel: 'opus' })).args
  assert.equal(modelOf(opus), 'opus')
  assert.equal(opus.filter((arg) => arg === '--model').length, 1)
  // the model never lands in the request, and Codex is not given it
  assert.ok(!(claudeInvocation(spec()).stdin ?? '').includes('sonnet'))
  assert.ok(!codexInvocation(spec({ claudeModel: 'opus' })).args.includes('opus'))
})

test('Codex starts exactly as Launching runs pins it: a $ skill, the sandbox, the resolved folders and the note', () => {
  const runDir = '/home/tester/.local/state/pit-view/runs/3'
  const base = [
    '-C', '/home/tester/dev/orbit', '-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true',
    '--add-dir', '/home/tester/dev/orbit/.git', '--add-dir', runDir, '--add-dir', '/Volumes/Data/agents/output', '--add-dir', '/Volumes/Data/agents/worktrees',
  ]
  const prompt = `$review-pr 106 --no-post --emit-json=${runDir}\n\n${codexNote('/Volumes/Data/agents/output')}`
  const without = codexInvocation(spec({ args: ['106', '--no-post'], sessionId: null }))
  assert.equal(without.command, 'codex')
  assert.deepEqual(without.args, ['exec', '--json', ...base, prompt])
  assert.equal(without.stdin, null)
  const withModel = codexInvocation(spec({ args: ['106', '--no-post'], sessionId: null, codexModel: 'gpt-6.1-terra' }))
  assert.deepEqual(withModel.args, ['exec', '--json', '-m', 'gpt-6.1-terra', ...base, prompt])
  assert.match(codexNote('/Volumes/Data/agents/output'), /\/Volumes\/Data\/agents\/output/)
})

test('the folder a run is told to write its JSON to is one of the Codex writable roots', () => {
  const invocation = codexInvocation(spec())
  const prompt = invocation.args.at(-1) ?? ''
  const runDir = /--emit-json=(\S+)/.exec(prompt)?.[1]
  assert.equal(runDir, spec().runDir)
  const roots = invocation.args.filter((arg, index) => invocation.args[index - 1] === '--add-dir')
  assert.ok(roots.includes(runDir ?? ''), `expected ${String(runDir)} among ${roots.join(', ')}`)
})

test('a request is the command, its arguments and --emit-json, with / for Claude and $ for Codex', () => {
  assert.equal(requestText('/', 'review-dependabot', ['114'], '/r/1'), '/review-dependabot 114 --emit-json=/r/1')
  assert.equal(requestText('$', 'review-pr', ['101', '--no-post'], '/r/2'), '$review-pr 101 --no-post --emit-json=/r/2')
})

test('the resume command starts in the run\'s folder; Codex\'s carries its model and sandbox again', () => {
  assert.equal(runners.claude.resume('~/dev/orbit', 'sess-1', spec(), '/home/tester'), 'cd ~/dev/orbit && claude --resume sess-1')
  // a resumed Claude session comes back on the model it ran with (checked against Claude Code 2.1.312), so the model is not repeated
  assert.equal(runners.claude.resume('~/dev/orbit', 'sess-1', spec({ claudeModel: 'opus' }), '/home/tester'), 'cd ~/dev/orbit && claude --resume sess-1')
  assert.equal(
    runners.codex.resume('~/dev/orbit', 'th-9', spec({ codexModel: 'gpt-6.1-terra', reportsDir: '/home/tester/agents/output', worktreesDir: '/home/tester/agents/worktrees' }), '/home/tester'),
    'cd ~/dev/orbit && codex resume th-9 -m gpt-6.1-terra -s workspace-write -c sandbox_workspace_write.network_access=true --add-dir ~/dev/orbit/.git --add-dir ~/.local/state/pit-view/runs/3 --add-dir ~/agents/output --add-dir ~/agents/worktrees',
  )
  // a folder with a space is quoted, ~ left bare
  assert.equal(shellPath('~/dev/my orbit'), `~/'dev/my orbit'`)
  assert.equal(shellPath(`/tmp/it's`), `'/tmp/it'\\''s'`)
})

// the git entries a child's environment must carry, written out rather than read from the source: the credential pair every run gets, then the count and the third entry that turn hooks off
const gitCredentials = {
  GIT_CONFIG_KEY_0: 'url.https://github.com/.insteadOf',
  GIT_CONFIG_VALUE_0: 'git@github.com:',
  GIT_CONFIG_KEY_1: 'credential.helper',
  GIT_CONFIG_VALUE_1: '!gh auth git-credential',
}
const gitHooksOff = { ...gitCredentials, GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_2: 'core.hooksPath', GIT_CONFIG_VALUE_2: '/dev/null' }
const gitHooksKept = { ...gitCredentials, GIT_CONFIG_COUNT: '2' }

test('the child environment is built from scratch: home, user, shell, language, temp, PATH, and the launcher\'s git config only', () => {
  const env = childEnv({
    PATH: '/opt/bin:/usr/bin', USER: 'tester', LOGNAME: 'tester', SHELL: '/bin/zsh', LANG: 'en_US.UTF-8', TMPDIR: '/tmp/x/',
    HOME: '/elsewhere', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'desktop', ANTHROPIC_API_KEY: 'sk-fake', GH_TOKEN: 'gho_fake', SSH_AUTH_SOCK: '/var/run/com.apple.launchd.abc/Listeners', GIT_CONFIG_COUNT: '9', GIT_CONFIG_KEY_2: 'core.hooksPath', GIT_CONFIG_VALUE_2: '/tmp/hooks', EMPTY: '',
  }, '/home/tester', 'review-pr')
  assert.deepEqual(env, {
    HOME: '/home/tester', USER: 'tester', LOGNAME: 'tester', SHELL: '/bin/zsh', LANG: 'en_US.UTF-8', TMPDIR: '/tmp/x/', PATH: '/opt/bin:/usr/bin',
    ...gitHooksOff,
  })
  // no token, no agent socket: the run's git asks the helper for credentials instead of holding any
  assert.equal(Object.keys(env).includes('GH_TOKEN'), false)
  assert.equal(Object.keys(env).includes('SSH_AUTH_SOCK'), false)
  assert.deepEqual(childEnv({ LANG: '' }, '/home/tester', 'review-pr'), { HOME: '/home/tester', ...gitHooksOff })
})

test('a server\'s own git config reaches no child, hooks on or off: a session that keeps its hooks does not inherit a third entry', () => {
  const server = { PATH: '/usr/bin', GIT_CONFIG_COUNT: '9', GIT_CONFIG_KEY_2: 'core.hooksPath', GIT_CONFIG_VALUE_2: '/tmp/hooks', GIT_CONFIG_KEY_8: 'a.b', GIT_CONFIG_VALUE_8: 'c' }
  for (const command of ['fix-pr', 'update-pr']) assert.deepEqual(childEnv(server, '/home/tester', command), { HOME: '/home/tester', PATH: '/usr/bin', ...gitHooksKept }, command)
  assert.deepEqual(childEnv(server, '/home/tester', 'review-pr'), { HOME: '/home/tester', PATH: '/usr/bin', ...gitHooksOff })
})

test('git hooks are off unless the command is exactly fix-pr or update-pr, so a command nobody listed never keeps them', () => {
  for (const command of ['fix-pr', 'update-pr']) {
    assert.deepEqual(gitConfigEnv(command), gitHooksKept, command)
    assert.equal('GIT_CONFIG_KEY_2' in gitConfigEnv(command), false, command)
    assert.equal('GIT_CONFIG_VALUE_2' in gitConfigEnv(command), false, command)
  }
  const off = [
    'review-pr', 'review-dependabot', 'review-stack', 'review-dependabot-sweep',
    // never launched today, and a future command nobody thought of
    'review-local', 'some-future-command', '',
    // a near miss is not the command, and an object's own property names are not commands either
    'FIX-PR', 'fix-pr ', ' fix-pr', 'fix-pr 101', 'update-pr --head=abc', 'update', 'fix', '__proto__', 'constructor', 'toString',
  ]
  for (const command of off) assert.deepEqual(gitConfigEnv(command), gitHooksOff, JSON.stringify(command))
})

// default runs

test('a row\'s default run: Tandem review, Tandem re-review, Tandem self-review with --no-post, and a single review-dependabot for Dependabot', async () => {
  const config = baseConfig()
  const prs = await fixturePrs()
  // 113: never reviewed by the viewer; 106: the viewer commented earlier
  assert.deepEqual(defaultRun(prs.get(113)!, config), { kind: 'review', label: 'Tandem review', command: 'review-pr', args: ['113', '--tandem'] })
  assert.deepEqual(defaultRun(prs.get(106)!, config), { kind: 'reReview', label: 'Tandem re-review', command: 'review-pr', args: ['106', '--tandem'] })
  // own PRs never post and never fix: 104 awaiting review, 101 with changes requested still unanswered
  assert.deepEqual(defaultRun(prs.get(104)!, config), { kind: 'selfReview', label: 'Tandem self-review', command: 'review-pr', args: ['104', '--tandem', '--no-post'] })
  assert.deepEqual(defaultRun(prs.get(101)!, config), { kind: 'selfReview', label: 'Tandem self-review', command: 'review-pr', args: ['101', '--tandem', '--no-post'] })
  assert.deepEqual(defaultRun(prs.get(114)!, config), { kind: 'review', label: 'Review', command: 'review-dependabot', args: ['114'] })
  // review-dependabot refuses other bots' branches, so Renovate gets an ordinary review
  assert.deepEqual(defaultRun(prs.get(115)!, config), { kind: 'review', label: 'Tandem review', command: 'review-pr', args: ['115', '--tandem'] })
  for (const pr of prs.values()) assert.notEqual(defaultRun(pr, config).command, 'review-local')
})

// the Agent cell

test('an idle cell offers the tandem run on its consolidator\'s runner, whatever runner is configured, and says when the last review was', async () => {
  const config = { ...baseConfig(), agent: { runner: 'codex' as const, claudeModel: 'sonnet' } }
  const others = agentCell(await prOf(106), config, undefined, undefined)
  assert.equal(others.state, 'idle')
  assert.equal(others.label, 'Tandem re-review')
  // a review in tandem's row runs on the consolidator slot's runner, Claude by default, whatever runner is configured
  assert.deepEqual(others.action, { kind: 'reReview', label: 'Tandem re-review', command: 'review-pr', args: ['106', '--tandem'], runner: 'claude' })
  // and on Codex when the consolidator slot names a Codex model, with Claude configured
  const codexConsolidator = { ...baseConfig(), agent: { runner: 'claude' as const, claudeModel: 'sonnet' }, models: { slots: { consolidator: 'gpt-6.1-terra' } } }
  assert.equal(agentCell(await prOf(106), codexConsolidator, undefined, undefined).action.runner, 'codex')
  // a Dependabot review has no tandem, so it keeps the configured runner
  assert.deepEqual(agentCell(await prOf(114), config, undefined, undefined).action, { kind: 'review', label: 'Review', command: 'review-dependabot', args: ['114'], runner: 'codex' })
  // the viewer's latest review of an others' PR
  const pr106 = await prOf(106)
  const viewerReview = pr106.latestReviews.nodes.find((review) => review.author?.login === scenario.viewer)
  assert.equal(others.lastReviewAt, viewerReview?.submittedAt)
  // the self-review report's time on the viewer's own PR
  const report = { file: 'PR-104.md', reviewedSha: 'abc1234', at: '2026-10-20T10:00:00.000Z', tandem: false }
  assert.equal(agentCell(await prOf(104), config, undefined, report).lastReviewAt, '2026-10-20T10:00:00.000Z')
  assert.equal(agentCell(await prOf(104), config, undefined, undefined).lastReviewAt, null)
  assert.equal(agentCell(await prOf(113), config, undefined, undefined).lastReviewAt, null)
})

// the model each runner will start with, as a readable name (#826)

test('modelLabels names the model each runner starts with: Claude\'s alias readably, Codex\'s own default when none is set', () => {
  const agent = { runner: 'claude' as const, claudeModel: 'sonnet' }
  assert.deepEqual(modelLabels(agent), { claude: 'Sonnet', codex: 'Codex default' })
  assert.equal(modelLabels({ ...agent, claudeModel: 'opus' }).claude, 'Opus')
  assert.equal(modelLabels({ ...agent, claudeModel: 'haiku' }).claude, 'Haiku')
  // a full model name is shown as configured, never guessed at
  assert.equal(modelLabels({ ...agent, claudeModel: 'claude-opus-5-5' }).claude, 'claude-opus-5-5')
  assert.equal(modelLabels({ ...agent, codexModel: 'gpt-6.1-terra' }).codex, 'gpt-6.1-terra')
})

test('every cell and start carries the labels of the configured models, and they change when the configured model changes', async () => {
  const pr = await prOf(104)
  const sonnet = agentCell(pr, baseConfig(), undefined, undefined)
  assert.deepEqual(sonnet.models, { claude: 'Sonnet', codex: 'Codex default' })
  const config = { ...baseConfig(), agent: { runner: 'codex' as const, claudeModel: 'opus', codexModel: 'gpt-6.1-terra' } }
  assert.deepEqual(agentCell(pr, config, undefined, undefined).models, { claude: 'Opus', codex: 'gpt-6.1-terra' })
  // a run in flight keeps the cell's labels too, since the update and conflict dialogs read them from it
  assert.deepEqual(agentCell(pr, config, runRow({ number: 104 }), undefined).models, { claude: 'Opus', codex: 'gpt-6.1-terra' })
})

test('a running cell carries the run, its last step and the resume command', async () => {
  const cell = agentCell(await prOf(106), baseConfig(), runRow({ lastStepAt: '2026-10-26T14:01:00Z', step: 'review', stepState: 'started', costUsd: 0.21 }), undefined)
  assert.equal(cell.state, 'running')
  assert.equal(cell.runId, 7)
  assert.equal(cell.runner, 'claude')
  assert.equal(cell.command, 'review-pr')
  assert.equal(cell.label, 'Re-review')
  assert.deepEqual(cell.step, { name: 'review', state: 'started' })
  assert.equal(cell.lastStepAt, '2026-10-26T14:01:00Z')
  assert.equal(cell.text, null)
  assert.equal(cell.resume, 'cd ~/dev/orbit && claude --resume sess-1')
  assert.equal(cell.costUsd, 0.21)
})

test('the done text follows section 8\'s mapping of verdict and posted', () => {
  const done = (patch: Record<string, unknown>, ownDraft = false): string =>
    doneText({ status: 'done', note: null, result: reviewResult(patch) as unknown as RunResultJson }, ownDraft)
  assert.equal(done({ verdict: 'changesRequested' }), 'Changes requested')
  assert.equal(done({ verdict: 'clean', findings: [], posted: { form: 'approve', url: 'https://example.test/r/1' } }), 'Approved')
  assert.equal(done({ verdict: 'clean', findings: [], posted: { form: 'comment', url: 'https://example.test/r/1' } }), 'Clean · CI failed')
  assert.equal(done({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'noPost' }, true), 'Clean · mark ready?')
  assert.equal(done({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'noPost' }, false), 'Clean')
  assert.equal(done({ verdict: 'changesRequested', posted: null, notPostedReason: 'ghFailed', error: 'gh: HTTP 502' }), 'Changes requested · post failed')
  assert.equal(doneText({ status: 'needsInput', note: null, result: null }, false), 'Needs your answer')
  assert.equal(doneText({ status: 'stopped', note: null, result: null }, false), 'Stopped')
  assert.equal(doneText({ status: 'failed', note: 'noResult: no result.json; exit code 1; last event: none', result: null }, false), 'Failed · no result')
  assert.equal(doneText({ status: 'failed', note: 'noReport: ~/agents/output/PR-1.md does not exist', result: null }, false), 'Failed · no report')
  assert.equal(doneText({ status: 'failed', note: 'permissionDenied: Write', result: null }, false), 'Failed · permission denied')
  assert.equal(doneText({ status: 'failed', note: 'serverRestarted', result: null }, false), 'Failed · server restarted')
  assert.equal(doneText({ status: 'failed', note: 'the branch has no PR', result: null }, false), 'Failed')
})

test('Clean · mark ready? only on the viewer\'s own draft, and a moved head returns a finished cell to idle', async () => {
  const config = baseConfig()
  const draft = await prOf(103)
  const cleanAt = (sha: string): RunResultJson => reviewResult({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'noPost', reviewed: { kind: 'commit', sha } }) as unknown as RunResultJson
  const clean = cleanAt(draft.headRefOid)
  const ownDraft = agentCell(draft, config, runRow({ number: 103, label: 'Self-review', status: 'done', result: clean, finishedAt: '2026-10-26T14:03:00Z' }), undefined)
  assert.equal(ownDraft.state, 'done')
  assert.equal(ownDraft.text, 'Clean · mark ready?')
  assert.equal(ownDraft.label, 'Self-review')
  assert.deepEqual(ownDraft.result, { kind: 'review', verdict: 'clean', recommendation: null, findings: 0, ci: 'green', posted: null, notPostedReason: 'noPost', report: '~/agents/output/PR-106.md' })
  const notDraft = agentCell(await prOf(104), config, runRow({ number: 104, status: 'done', result: cleanAt((await prOf(104)).headRefOid) }), undefined)
  assert.equal(notDraft.text, 'Clean')
  // the head moved past the reviewed commit: the next move is the idle action again
  const moved = agentCell(await prOf(106), config, runRow({ status: 'done', result: reviewResult({ reviewed: { kind: 'commit', sha: '0123456789abcdef0123456789abcdef01234567' } }) as unknown as RunResultJson }), undefined)
  assert.equal(moved.state, 'idle')
  assert.equal(moved.label, 'Tandem re-review')
  assert.equal(moved.runId, 7)
  // the cell carries the commit the run record names, never the PR's current head
  assert.equal(moved.commit, '0123456789abcdef0123456789abcdef01234567')
  assert.equal(agentCell(await prOf(106), config, runRow({ status: 'needsInput', result: reviewResult({ status: 'needsInput', reviewed: null }) as unknown as RunResultJson }), undefined).commit, null)
  assert.equal(agentCell(await prOf(106), config, runRow({ status: 'stopped', result: null }), undefined).commit, null)
  assert.equal(agentCell(await prOf(106), config, undefined, undefined).commit, null)
  // a waiting run shows its question
  const waiting = agentCell(await prOf(106), config, runRow({ status: 'needsInput', result: reviewResult({ status: 'needsInput', reviewed: null, question: 'Fix now, or stop here?' }) as unknown as RunResultJson }), undefined)
  assert.equal(waiting.state, 'done')
  assert.equal(waiting.question, 'Fix now, or stop here?')
  assert.equal(waiting.text, 'Needs your answer')
})

test('an auto-review run\'s cell carries its origin, when it was queued, and whether it posted', async () => {
  const config = baseConfig()
  const pr = await prOf(106)
  const finished = (patch: Record<string, unknown>, run: Partial<Run> = {}): ReturnType<typeof agentCell> =>
    agentCell(pr, config, runRow({ origin: 'auto', reason: 'new', queuedAt: '2026-10-26T13:50:00Z', status: 'done', finishedAt: '2026-10-26T14:03:00Z', result: reviewResult({ reviewed: { kind: 'commit', sha: pr.headRefOid }, ...patch }) as unknown as RunResultJson, ...run }), undefined)
  // a --no-post auto run reads "not posted" after its result, and the cell says it did not post
  const unposted = finished({ verdict: 'changesRequested', posted: null, notPostedReason: 'noPost' })
  assert.equal(unposted.text, 'Changes requested · not posted')
  assert.equal(unposted.origin, 'auto')
  assert.equal(unposted.queuedAt, '2026-10-26T13:50:00Z')
  assert.equal(unposted.posted, false)
  // a clean own draft keeps its own words and gains the suffix
  const own = agentCell(await prOf(103), config, runRow({ number: 103, origin: 'auto', status: 'done', result: reviewResult({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'noPost', reviewed: { kind: 'commit', sha: (await prOf(103)).headRefOid } }) as unknown as RunResultJson }), undefined)
  assert.equal(own.text, 'Clean · mark ready? · not posted')
  // a refused post keeps its words, and is not told twice
  const blocked = finished({ verdict: 'changesRequested', posted: null, notPostedReason: 'postBlocked' })
  assert.equal(blocked.text, 'Changes requested · post not made')
  assert.equal(blocked.posted, false)
  // a post that happened
  const posted = finished({ verdict: 'clean', findings: [], posted: { form: 'approve', url: 'https://example.test/r/1' }, notPostedReason: null })
  assert.equal(posted.text, 'Approved')
  assert.equal(posted.posted, true)
  // failed and skipped runs did not post either
  assert.equal(finished({}, { status: 'failed', result: null, note: 'noResult: no result.json' }).posted, false)
  assert.equal(finished({}, { status: 'skipped', result: null, note: 'closed' }).posted, false)
  // before the run ends there is nothing to say
  const queued = agentCell(pr, config, runRow({ origin: 'auto', status: 'queued', queuedAt: '2026-10-26T13:50:00Z', startedAt: '2026-10-26T13:50:00Z' }), undefined)
  assert.equal(queued.state, 'queued')
  assert.equal(queued.posted, null)
  assert.equal(queued.queuedAt, '2026-10-26T13:50:00Z')
  const running = agentCell(pr, config, runRow({ origin: 'auto', status: 'running', queuedAt: '2026-10-26T13:50:00Z' }), undefined)
  assert.equal(running.posted, null)
  // a manual run says manual, and its --no-post reads as it always did
  const manual = agentCell(pr, config, runRow({ status: 'done', result: reviewResult({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'noPost', reviewed: { kind: 'commit', sha: pr.headRefOid } }) as unknown as RunResultJson }), undefined)
  assert.equal(manual.origin, 'manual')
  assert.equal(manual.text, 'Clean')
  // no run, no origin
  const idle = agentCell(pr, config, undefined, undefined)
  assert.equal(idle.origin, null)
  assert.equal(idle.queuedAt, null)
  assert.equal(idle.posted, null)
})

// the starts the drawer offers

test('a PR offers the tandem review first, the plain review one click after it, and a stack review only when stacked', async () => {
  const config = baseConfig()
  const stacked = { position: 2, size: 3 }
  // #104 has a finished self-review of its head with findings, which is what offers it a fix session
  const reviewed = async (number: number): Promise<Run[]> => number === 104 ? [selfReviewRun(await prOf(104))] : []
  const options = async (number: number, stack: typeof stacked | null = null) => startOptions(await prOf(number), config, stack, false, null, await reviewed(number))
  const summary = (list: Awaited<ReturnType<typeof options>>) => list.map((option) => [option.kind, option.label, option.button, option.command, option.args])

  assert.deepEqual(summary(await options(113)), [
    ['tandem', 'Tandem review', 'Review in tandem', 'review-pr', ['113', '--tandem']],
    ['default', 'Review', 'Review PR', 'review-pr', ['113']],
  ])
  assert.deepEqual(summary(await options(106, stacked)), [
    ['tandem', 'Tandem re-review', 'Re-review in tandem', 'review-pr', ['106', '--tandem']],
    ['default', 'Re-review', 'Re-review PR', 'review-pr', ['106']],
    ['stack', 'Review stack', 'Review stack', 'review-stack', ['106']],
  ])
  // the viewer's own PR never posts a review, tandem or not; its fix session pushes, so it has no --no-post
  assert.deepEqual(summary(await options(104)), [
    ['tandem', 'Tandem self-review', 'Self-review in tandem', 'review-pr', ['104', '--tandem', '--no-post']],
    ['default', 'Self-review', 'Self-review', 'review-pr', ['104', '--no-post']],
    ['relevancy', 'Relevancy check', 'Check relevancy', 'relevancy-pr', ['104']],
    ['fix', 'Fix session', 'Fix requested changes', 'fix-pr', ['104']],
  ])
  // review-dependabot has no tandem mode; Renovate's PRs are ordinary reviews and do
  assert.deepEqual(summary(await options(114)), [['default', 'Review', 'Review PR', 'review-dependabot', ['114']]])
  assert.deepEqual((await options(115)).map((option) => option.kind), ['tandem', 'default'])
  // nothing offered is ever review-local, review-pr's fix mode, or an unflagged review of the viewer's own PR
  for (const number of [101, 103, 104, 120]) {
    for (const option of await options(number, stacked)) {
      assert.notEqual(option.command, 'review-local')
      if (option.command === 'review-pr') assert.ok(option.args.includes('--no-post'), `${option.kind} on #${number}`)
    }
  }
})

test('only a Self-review offers the comments check, which adds --check-comments after --no-post, and every run kind without it is the invocation it always was', async () => {
  const config = baseConfig()
  const stacked = { position: 2, size: 3 }
  const offered = async (number: number) => startOptions(await prOf(number), config, stacked, false, null, number === 104 ? [selfReviewRun(await prOf(104))] : []).map((option) => [option.kind, requestText('/', option.command, option.args, '/r/1'), option.checkCommentsArgs])
  // a Self-review, then the viewer's own PR's other starts
  assert.deepEqual(await offered(104), [
    ['tandem', '/review-pr 104 --tandem --no-post --emit-json=/r/1', undefined],
    ['default', '/review-pr 104 --no-post --emit-json=/r/1', ['104', '--no-post', '--check-comments']],
    ['stack', '/review-stack 104 --emit-json=/r/1', undefined],
    ['relevancy', '/relevancy-pr 104 --emit-json=/r/1', undefined],
    ['fix', '/fix-pr 104 --emit-json=/r/1', undefined],
  ])
  // a review, a re-review, and a bot's review of someone else's PR offer none of it
  assert.deepEqual(await offered(113), [
    ['tandem', '/review-pr 113 --tandem --emit-json=/r/1', undefined],
    ['default', '/review-pr 113 --emit-json=/r/1', undefined],
    ['stack', '/review-stack 113 --emit-json=/r/1', undefined],
  ])
  assert.deepEqual(await offered(106), [
    ['tandem', '/review-pr 106 --tandem --emit-json=/r/1', undefined],
    ['default', '/review-pr 106 --emit-json=/r/1', undefined],
    ['stack', '/review-stack 106 --emit-json=/r/1', undefined],
  ])
  assert.deepEqual(await offered(114), [
    ['default', '/review-dependabot 114 --emit-json=/r/1', undefined],
    ['stack', '/review-stack 114 --emit-json=/r/1', undefined],
  ])
  // the two run kinds the drawer's Start does not build keep their own arguments
  assert.deepEqual(updateRequest(scenario.repo, 104, 'a'.repeat(40), 'update').args, ['104', `--head=${'a'.repeat(40)}`])
  assert.deepEqual(sweepRequest(scenario.repo, 'claude').args, [scenario.repo, '--parallel', '1'])
  // the same start with the option on, as each runner receives it; what it does on GitHub does not change
  const self = startOptions(await prOf(104), config, null, false).find((option) => option.kind === 'default')
  assert.deepEqual(self?.args, ['104', '--no-post'])
  const checked = self?.checkCommentsArgs ?? []
  assert.equal(requestText('/', 'review-pr', checked, '/r/1'), '/review-pr 104 --no-post --check-comments --emit-json=/r/1')
  assert.equal(requestText('$', 'review-pr', checked, '/r/1'), '$review-pr 104 --no-post --check-comments --emit-json=/r/1')
  assert.deepEqual(self?.posts, { kind: 'nothing', text: 'Posts nothing; writes the report only.' })
  assert.equal(isTandemRun(checked), false)
})

test('each start says which runners it works with and what it does on GitHub', async () => {
  const config = baseConfig()
  const stacked = { position: 1, size: 2 }
  const posts = async (number: number) => Object.fromEntries(startOptions(await prOf(number), config, stacked, false, null, number === 104 ? [selfReviewRun(await prOf(104))] : []).map((option) => [option.kind, [option.runners, option.posts]]))
  const review = { kind: 'review', text: 'Posts its report to the PR as @vera-quill: an approval, a request for changes, or a comment, per the findings.' }
  const stack = { kind: 'offer', text: 'Posts nothing; writes the report only. It stops to offer posting it on the top PR, and you answer in the session.' }
  assert.deepEqual(await posts(113), { default: [['claude', 'codex'], review], tandem: [['claude', 'codex'], review], stack: [['claude', 'codex'], stack] })
  const nothing = { kind: 'nothing', text: 'Posts nothing; writes the report only.' }
  const push = { kind: 'push', text: 'Pushes new commits to feat/sync-status-endpoint on GitHub. It posts no replies or reviews, and stops to ask when a request needs judgment.' }
  const reads = { kind: 'nothing', text: 'Posts nothing and changes nothing: it reads the PR and its base branch and says whether the PR is still needed and whether it needs updates.' }
  assert.deepEqual(await posts(104), { default: [['claude', 'codex'], nothing], tandem: [['claude', 'codex'], nothing], stack: [['claude', 'codex'], stack], relevancy: [['claude', 'codex'], reads], fix: [['claude', 'codex'], push] })
  assert.deepEqual((await posts(114)).default, [['claude', 'codex'], { kind: 'autoApprove', text: 'Posts its report to the PR as @vera-quill and may approve the PR automatically.' }])
})

test('a start is marked unavailable with its reason while a run is in flight or cloneDir is unset', async () => {
  const pr = await prOf(113)
  assert.deepEqual(startOptions(pr, baseConfig(), null, false).map((option) => option.unavailable), [null, null])
  assert.deepEqual(startOptions(pr, baseConfig(), null, true).map((option) => option.unavailable), ['a run for #113 is already in flight', 'a run for #113 is already in flight'])
  const { cloneDir: _cloneDir, ...unset } = baseConfig()
  assert.match(startOptions(pr, unset as Config, null, false)[0]?.unavailable ?? '', /set cloneDir in the config to your local clone of octo-example\/orbit/)
  // a run in flight wins the reason, since fixing the clone would not help
  const cell = agentCell(pr, baseConfig(), runRow({ number: 113 }), undefined, null)
  assert.ok(cell.starts.every((option) => option.unavailable?.includes('in flight')))
  assert.ok(agentCell(pr, baseConfig(), runRow({ number: 113, status: 'done' }), undefined, null).starts.every((option) => option.unavailable === null))
})

test('why a kind is not offered is a sentence for the refusal', async () => {
  const config = baseConfig()
  assert.equal(notOffered('default', await prOf(114), config, null), null)
  assert.equal(notOffered('tandem', await prOf(113), config, null), null)
  assert.match(notOffered('tandem', await prOf(114), config, null) ?? '', /#114.*review-dependabot has no tandem mode/)
  assert.match(notOffered('stack', await prOf(113), config, null) ?? '', /#113.*GitHub does not mark it as part of a stack/)
  assert.equal(notOffered('stack', await prOf(111), config, { position: 2, size: 3 }), null)
})

test('the Agent cell of a PR GitHub does not mark offers no Review stack, and a marked layer does, through the cell the row carries', async () => {
  const config = baseConfig()
  const unmarked = agentCell(await prOf(111), config, undefined, undefined, null)
  assert.ok(!unmarked.starts.some((option) => option.kind === 'stack'))
  assert.ok(unmarked.starts.some((option) => option.kind === 'default'))
  const marked = agentCell(await prOf(111), config, undefined, undefined, { position: 2, size: 3 })
  assert.ok(marked.starts.some((option) => option.kind === 'stack' && option.command === 'review-stack'))
})

// step slots

const event = (step: StepEvent['step'], state: StepEvent['state'], at: string, note: string | null = null): StepEvent => ({ step, state, at, note })

test('five slots in fixed order, every one pending until its line arrives, and the latest line per step wins', () => {
  const empty = emptySteps()
  assert.deepEqual(empty.map((slot) => [slot.step, slot.state, slot.at, slot.note]), [
    ['resolveBase', 'pending', null, null], ['review', 'pending', null, null], ['consolidate', 'pending', null, null],
    ['writeReport', 'pending', null, null], ['post', 'pending', null, null],
  ])
  const folded = foldSteps(empty, [
    event('resolveBase', 'started', '2026-10-28T14:00:00Z'),
    event('resolveBase', 'done', '2026-10-28T14:00:05Z'),
    event('review', 'started', '2026-10-28T14:00:06Z', 'primary reviewing'),
    event('consolidate', 'skipped', '2026-10-28T14:00:07Z', 'no tandem review'),
  ])
  assert.deepEqual(folded.map((slot) => [slot.step, slot.state, slot.at, slot.note]), [
    ['resolveBase', 'done', '2026-10-28T14:00:05Z', null],
    ['review', 'started', '2026-10-28T14:00:06Z', 'primary reviewing'],
    ['consolidate', 'skipped', '2026-10-28T14:00:07Z', 'no tandem review'],
    ['writeReport', 'pending', null, null],
    ['post', 'pending', null, null],
  ])
  // a step appended again (a re-run after a fix) replaces its earlier line, and folding never mutates its input
  const again = foldSteps(folded, [event('review', 'started', '2026-10-28T14:09:00Z', 'second pass')])
  assert.deepEqual([again[1]?.state, again[1]?.at, again[1]?.note], ['started', '2026-10-28T14:09:00Z', 'second pass'])
  assert.equal(folded[1]?.note, 'primary reviewing')
  assert.equal(empty[0]?.state, 'pending')
})

test('a review line naming a reviewer moves that reviewer\'s lane and never the step: not its state, its time, or its note', () => {
  const at = (minute: number): string => `2026-10-28T14:0${minute}:00Z`
  const lane = (part: 'primary' | 'secondary', state: StepEvent['state'], minute: number, note: string | null = null): StepEvent => ({ ...event('review', state, at(minute), note), part })
  const started = foldSteps(emptySteps(), [event('review', 'started', at(0), '2 reviewers'), lane('secondary', 'started', 0), lane('primary', 'started', 0)])
  const oneDone = foldSteps(started, [lane('primary', 'done', 2, 'Reviewer 1: draft written')])
  assert.deepEqual(oneDone[1], {
    step: 'review', state: 'started', at: at(0), note: '2 reviewers',
    lanes: [{ part: 'primary', state: 'done', at: at(2), note: 'Reviewer 1: draft written' }, { part: 'secondary', state: 'started', at: at(0), note: null }],
  })
  assert.equal(started[1]?.lanes?.[0]?.state, 'started', 'folding never mutates its input')
  assert.ok(oneDone.every((slot) => slot.step === 'review' || !('lanes' in slot)))
  // a secondary's end may come after the step's own, and a line about the step while it runs keeps the lanes
  const late = foldSteps(oneDone, [event('review', 'started', at(3), 'a flag'), event('review', 'done', at(3)), event('consolidate', 'started', at(3)), lane('secondary', 'done', 4)])
  assert.deepEqual([late[1]?.state, late[1]?.at, late[1]?.lanes?.map((one) => one.state)], ['done', at(3), ['done', 'done']])
  // the re-review after a fix is a new pass by one agent, with no lanes
  assert.equal(foldSteps(late, [event('review', 'started', at(6))])[1]?.lanes, undefined)
})

test('a run that never stepped, or whose folder is gone, has five pending slots rather than an error', () => {
  assert.deepEqual(stepsOf(runRow()), emptySteps())
  const stepped = foldSteps(emptySteps(), [event('post', 'done', '2026-10-28T14:00:00Z')])
  assert.equal(stepsOf(runRow({ steps: stepped })), stepped)
  const view = runView(runRow({ args: ['106', '--tandem'] }))
  assert.deepEqual([view.steps.length, view.tandem, isTandemRun(['106']), isTandemRun(['106', '--tandem', '--no-post'])], [5, true, false, true])
})

test('the cell carries the latest run\'s steps and whether it was a tandem review, also once idle', async () => {
  const config = baseConfig()
  const steps = foldSteps(emptySteps(), [event('resolveBase', 'done', '2026-10-28T14:00:05Z'), event('review', 'started', '2026-10-28T14:00:06Z', 'secondary running')])
  const cell = agentCell(await prOf(106), config, runRow({ args: ['106', '--tandem'], label: 'Tandem re-review', steps }), undefined)
  assert.deepEqual(cell.steps, steps)
  assert.equal(cell.tandem, true)
  assert.deepEqual([agentCell(await prOf(106), config, undefined, undefined).tandem, agentCell(await prOf(106), config, undefined, undefined).steps], [false, emptySteps()])
  // the head moved on: idle again, still carrying the run for the drawer
  const moved = agentCell(await prOf(106), config, runRow({ args: ['106', '--tandem'], steps, status: 'done', result: reviewResult({ reviewed: { kind: 'commit', sha: '0123456789abcdef0123456789abcdef01234567' } }) as unknown as RunResultJson }), undefined)
  assert.deepEqual([moved.state, moved.tandem, moved.steps], ['idle', true, steps])
})

test('a finished stack review stays done: it read the top layer, whose commit is not this PR\'s head', async () => {
  const result = reviewResult({ command: 'review-stack', reviewed: { kind: 'commit', sha: '0123456789abcdef0123456789abcdef01234567' } }) as unknown as RunResultJson
  const cell = agentCell(await prOf(111), baseConfig(), runRow({ number: 111, command: 'review-stack', args: ['111'], label: 'Review stack', status: 'done', result }), undefined, { position: 2, size: 3 })
  assert.equal(cell.state, 'done')
  assert.equal(cell.label, 'Review stack')
})

// the emit-json files

test('result.json is checked against its schema; anything else is no result', () => {
  assert.equal(parseResult(JSON.stringify(reviewResult())).ok, true)
  const sweep = { schema: 'pit-crew/sweep-result@1', command: 'review-dependabot-sweep', status: 'done', repo: scenario.repo, counts: { swept: 0, fresh: 0, reused: 0, failed: 0 }, rows: [], mergeOrder: [], summary: null, question: null, error: null }
  assert.equal(parseResult(JSON.stringify(sweep)).ok, true)
  const refusals: [unknown, RegExp][] = [
    ['{not json', /not valid JSON/],
    [[], /one JSON object/],
    [{ ...reviewResult(), schema: 'pit-crew/review-result@2' }, /unknown schema/],
    [(({ ci: _ci, ...rest }) => rest)(reviewResult()), /ci is missing/],
    [reviewResult({ status: 'needsInput', question: null }), /must carry its question/],
    [reviewResult({ status: 'failed', error: null }), /must carry its error/],
    [reviewResult({ verdict: 'lgtm' }), /verdict/],
    [reviewResult({ posted: { form: 'merge', url: 'x' } }), /posted/],
    [reviewResult({ findings: [{ priority: 'P5', summary: 'x', files: [] }] }), /findings/],
    [{ ...sweep, counts: { swept: 1 } }, /counts/],
  ]
  for (const [value, pattern] of refusals) {
    const parsed = parseResult(typeof value === 'string' ? value : JSON.stringify(value))
    assert.equal(parsed.ok, false)
    assert.match(parsed.ok ? '' : parsed.error, pattern)
  }
})

test('a sweep result carries notPostedReason as null or noPost, and one written before the field reads as null', () => {
  const sweep = { schema: 'pit-crew/sweep-result@1', command: 'review-dependabot-sweep', status: 'done', repo: scenario.repo, counts: { swept: 0, fresh: 0, reused: 0, failed: 0 }, notPostedReason: null, rows: [], mergeOrder: [], summary: null, question: null, error: null }
  const reasonOf = (value: unknown): unknown => {
    const parsed = parseResult(JSON.stringify(value))
    assert.equal(parsed.ok, true)
    return parsed.ok ? (parsed.value as { notPostedReason?: unknown }).notPostedReason : undefined
  }
  assert.equal(reasonOf(sweep), null)
  assert.equal(reasonOf({ ...sweep, notPostedReason: 'noPost' }), 'noPost')
  // written before the field existed: accepted, and read as null
  const { notPostedReason: _reason, ...old } = sweep
  assert.equal(reasonOf(old), null)
  for (const bad of ['ownPr', 'ghFailed', 'awaitingAnswer', '', 7, false]) {
    const parsed = parseResult(JSON.stringify({ ...sweep, notPostedReason: bad }))
    assert.equal(parsed.ok, false)
    assert.match(parsed.ok ? '' : parsed.error, /notPostedReason must be noPost or null/)
  }
  // only the sweep schema may omit it
  const { notPostedReason: _missing, ...review } = reviewResult()
  const parsedReview = parseResult(JSON.stringify(review))
  assert.equal(parsedReview.ok, false)
  assert.match(parsedReview.ok ? '' : parsedReview.error, /notPostedReason is missing/)
})

test('a failed or needsInput sweep may carry a null repo and null counts, and a done one may not', () => {
  const done = { schema: 'pit-crew/sweep-result@1', command: 'review-dependabot-sweep', status: 'done', repo: scenario.repo, counts: { swept: 0, fresh: 0, reused: 0, failed: 0 }, notPostedReason: 'noPost', rows: [], mergeOrder: [], summary: null, question: null, error: null }
  const preflight = { ...done, status: 'failed', repo: null, counts: null, error: 'the repository is not reachable under this identity' }
  const parsed = parseResult(JSON.stringify(preflight))
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    const value = parsed.value as { error?: unknown, notPostedReason?: unknown }
    assert.equal(value.error, preflight.error)
    assert.equal(value.notPostedReason, 'noPost')
  }
  const asking = { ...done, status: 'needsInput', repo: null, counts: null, question: 'Which clone should the sweep use?' }
  assert.equal(parseResult(JSON.stringify(asking)).ok, true)
  for (const [field, message] of [['repo', /repo must be a string/], ['counts', /counts must hold/]] as const) {
    const rejected = parseResult(JSON.stringify({ ...done, [field]: null }))
    assert.equal(rejected.ok, false)
    assert.match(rejected.ok ? '' : rejected.error, message)
  }
  // null is the only other value: a failed result still rejects a wrong type
  assert.equal(parseResult(JSON.stringify({ ...preflight, repo: 7 })).ok, false)
  assert.equal(parseResult(JSON.stringify({ ...preflight, counts: {} })).ok, false)
})

test('an events.jsonl line is read only when it has the four fields of the contract', () => {
  assert.deepEqual(parseStepEvent('{"at":"2026-10-28T14:03:12Z","step":"consolidate","state":"skipped","note":"no tandem review"}'),
    { at: '2026-10-28T14:03:12Z', step: 'consolidate', state: 'skipped', note: 'no tandem review' })
  assert.equal(parseStepEvent('{"at":"2026-10-28T14:03:12Z","step":"lint","state":"started","note":null}'), null)
  assert.equal(parseStepEvent('{"at":"yesterday","step":"review","state":"started","note":null}'), null)
  assert.equal(parseStepEvent('half a line'), null)
})

test('posted.url must be an absolute http or https URL, so a hostile result.json cannot plant a script link; such a run fails as noResult', () => {
  const good = ['https://github.com/octo-example/orbit/pull/101#pullrequestreview-1', 'http://example.test/x']
  for (const url of good) assert.equal(parseResult(JSON.stringify(reviewResult({ posted: { form: 'comment', url } }))).ok, true, url)
  const bad = [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)', 'java\nscript:alert(1)', 'javascript&colon;alert(1)',
    'java&#115;cript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:x', '//example.test/x', '/pull/101', 'pull/101', 'mailto:a@example.test',
    'https://example.test/x y', 'https://example.test/\u0000', '', 'https://', 42, null, { href: 'https://example.test' },
  ]
  for (const url of bad) {
    const parsed = parseResult(JSON.stringify(reviewResult({ posted: { form: 'comment', url } })))
    assert.equal(parsed.ok, false, String(url))
    assert.match(parsed.ok ? '' : parsed.error, /posted must be null or .* http or https url/)
    assert.equal(isHttpUrl(url), false, String(url))
  }
  assert.equal(isHttpUrl('https://example.test/ok'), true)
  // the existing settle path: an invalid result is no result at all
  const settled = judge({
    stopped: false, restarted: false, exit: { code: 0, signal: null, error: null }, reportExists: true, denials: [], lastEvent: null,
    parsed: parseResult(JSON.stringify(reviewResult({ posted: { form: 'comment', url: 'javascript:alert(1)' } }))),
  })
  assert.equal(settled.status, 'failed')
  assert.equal(settled.result, null)
  assert.match(settled.note ?? '', /^noResult: result.json: posted must be/)
})

test('an unproved recovery settles failed without accepting a result written by the still-live process', () => {
  const parsed = parseResult(JSON.stringify(reviewResult({ status: 'done' })))
  const judgement = judge({ stopped: false, restarted: true, unproved: 'the pid lookup failed', exit: null, reportExists: true, denials: [], lastEvent: null, parsed })
  assert.deepEqual(judgement, { status: 'failed', note: 'serverRestarted: the pid lookup failed', result: null })
})

// settling

test('settling reads result.json alone: done, failed, needsInput, noResult, noReport, permissionDenied, stopped, serverRestarted', () => {
  const base = { stopped: false, restarted: false, exit: { code: 0, signal: null, error: null }, reportExists: true, denials: [], lastEvent: '{"type":"result"}' }
  const parsed = (patch: Record<string, unknown> = {}) => parseResult(JSON.stringify(reviewResult(patch)))
  assert.deepEqual(judge({ ...base, parsed: parsed() }).status, 'done')
  assert.deepEqual(judge({ ...base, parsed: parsed({ status: 'failed', error: 'no PR exists for this branch' }) }), {
    status: 'failed', note: 'no PR exists for this branch', result: reviewResult({ status: 'failed', error: 'no PR exists for this branch' }),
  })
  assert.equal(judge({ ...base, parsed: parsed({ status: 'needsInput', question: 'Post it?' }) }).status, 'needsInput')
  // the exit code never decides by itself: a done result with a non-zero exit is done
  assert.equal(judge({ ...base, exit: { code: 1, signal: null, error: null }, parsed: parsed() }).status, 'done')
  assert.deepEqual(judge({ ...base, exit: { code: 1, signal: null, error: null }, parsed: null }), {
    status: 'failed', note: 'noResult: no result.json; exit code 1; last event: {"type":"result"}', result: null,
  })
  assert.match(judge({ ...base, parsed: parseResult('{') }).note ?? '', /^noResult: result.json is not valid JSON; exit code 0/)
  assert.deepEqual(judge({ ...base, reportExists: false, parsed: parsed() }).note, 'noReport: ~/agents/output/PR-106.md does not exist')
  assert.deepEqual(judge({ ...base, reportExists: null, parsed: parsed({ report: null }) }).note, 'noReport: result.json names no report')
  // a denied tool call fails the run even when result.json says done
  assert.deepEqual(judge({ ...base, denials: ['Write', 'Bash', 'Write'], parsed: parsed() }).note, 'permissionDenied: Write, Bash')
  assert.equal(judge({ ...base, stopped: true, denials: ['Write'], parsed: null }).status, 'stopped')
  assert.deepEqual(judge({ ...base, exit: null, restarted: true, parsed: null }), { status: 'failed', note: 'serverRestarted', result: null })
  assert.equal(judge({ ...base, exit: null, restarted: true, parsed: parsed() }).status, 'done')
  assert.equal(judge({ ...base, exit: { code: null, signal: null, error: 'spawn claude ENOENT' }, parsed: null }).note, 'spawnFailed: spawn claude ENOENT')
  // a sweep with nothing to sweep names no summary and is still done
  const idleSweep = parseResult(JSON.stringify({ schema: 'pit-crew/sweep-result@1', command: 'review-dependabot-sweep', status: 'done', repo: scenario.repo, counts: { swept: 0, fresh: 0, reused: 0, failed: 0 }, rows: [], mergeOrder: [], summary: null, question: null, error: null }))
  assert.equal(judge({ ...base, reportExists: null, parsed: idleSweep }).status, 'done')
})

test('stdin closes once a result arrives while no background task is outstanding', () => {
  let state = emptyStream()
  const fold = (event: unknown): boolean => {
    const next = foldStream(state, JSON.stringify(event))
    state = next.state
    return next.closeStdin
  }
  // hook events come before init, and the order of event types is never relied on
  assert.equal(fold({ type: 'system', subtype: 'hook_response' }), false)
  assert.equal(fold({ type: 'system', subtype: 'init', session_id: 'sess-1' }), false)
  assert.equal(fold({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ id: 't1', status: 'running' }] }), false)
  // a tandem primary's turn ends while its secondary runs: stdin stays open
  assert.equal(fold({ type: 'result', subtype: 'success', total_cost_usd: 0.4, permission_denials: [] }), false)
  assert.equal(state.costUsd, 0.4)
  assert.equal(fold({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ id: 't1', status: 'completed' }] }), false)
  // the notification's turn ends with nothing in the background
  assert.equal(fold({ type: 'result', subtype: 'success', total_cost_usd: 0.9, permission_denials: [{ tool_name: 'Write', tool_use_id: 'x' }] }), true)
  assert.deepEqual(state.denials, ['Write'])
  assert.equal(state.costUsd, 0.9)
  assert.equal(foldStream(state, 'not json').closeStdin, false)
  // the shape real reviews in tandem wrote: a task still running is listed with no status, and one that ended is no longer listed
  let real = emptyStream()
  const closes = (event: unknown): boolean => {
    const next = foldStream(real, JSON.stringify(event))
    real = next.state
    return next.closeStdin
  }
  assert.equal(closes({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'Run the second reviewer', start_time: 1797512429918, run_id: null }], uuid: 'u1', session_id: 's1' }), false)
  assert.equal(closes({ type: 'result', subtype: 'success', permission_denials: [] }), false)
  assert.equal(closes({ type: 'system', subtype: 'background_tasks_changed', tasks: [], uuid: 'u2', session_id: 's1' }), false)
  assert.equal(closes({ type: 'result', subtype: 'success', permission_denials: [] }), true)
  // Codex names its session in its first event
  assert.equal(foldStream(emptyStream(), '{"type":"thread.started","thread_id":"th-1"}', 'codex').state.sessionId, 'th-1')
  // the event names a session for Codex alone, whose own rule it is
  for (const runner of ['claude', 'hermes', 'agy', undefined]) assert.equal(foldStream(emptyStream(), '{"type":"thread.started","thread_id":"th-1"}', runner).state.sessionId, null, String(runner))
})

test('ps output parses, and a stop kills every descendant\'s process group with the runner\'s last', () => {
  assert.deepEqual(parsePs('  4001     1  4001\n 4002  4001  4001\nbad line\n 5000  4002  5000\n'), [
    { pid: 4001, ppid: 1, pgid: 4001 }, { pid: 4002, ppid: 4001, pgid: 4001 }, { pid: 5000, ppid: 4002, pgid: 5000 },
  ])
  const tree = [
    { pid: 4001, ppid: 1, pgid: 4001 }, { pid: 4002, ppid: 4001, pgid: 4001 }, { pid: 5000, ppid: 4002, pgid: 5000 },
    { pid: 5001, ppid: 5000, pgid: 5001 }, { pid: 5002, ppid: 5000, pgid: 5000 }, { pid: 6000, ppid: 1, pgid: 6000 },
  ]
  assert.deepEqual(descendantGroups(tree, 4001), [5000, 5001, 4001])
})

test('a clone is recognized by any remote naming the repo, over https or ssh', () => {
  assert.equal(remoteNamesRepo(fakeRemotes('octo-example/orbit'), 'octo-example/orbit'), true)
  assert.equal(remoteNamesRepo('upstream\thttps://github.com/Octo-Example/Orbit (fetch)\n', 'octo-example/orbit'), true)
  assert.equal(remoteNamesRepo('origin\thttps://github.com/octo-example/orbit-docs.git (fetch)\n', 'octo-example/orbit'), false)
  assert.equal(remoteNamesRepo('', 'octo-example/orbit'), false)
})

// the launcher, with fake processes and a real temp folder

// missing holds the Claude commands not installed, which a test may change while the launcher runs; none when left out
type HarnessOptions = { config?: Partial<Config>, launch?: FakeLaunch, gh?: FakeRunner, keepRuns?: number, missing?: { current: ReadonlySet<string> }, keyHolder?: KeyHolder }

const harness = async ({ config = {}, launch = fakeLaunch(), gh = fixtureRunner(), keepRuns, missing, keyHolder }: HarnessOptions = {}) => {
  const temp = await tempDir()
  // resolved, so the reports folder's real path is still under it on macOS
  const home = await realpath(temp.dir)
  await mkdir(join(home, 'agents', 'output'), { recursive: true })
  await mkdir(join(home, 'agents', 'worktrees'), { recursive: true })
  const time = fakeTime()
  const cache = openCache({ path: ':memory:', clock: time.clock, ...(keepRuns === undefined ? {} : { keepRuns }) })
  const changes: Run[] = []
  // the ids the launcher announced as its own to watch, in order
  const watched: number[] = []
  const logged: string[] = []
  const settings = { current: { ...baseConfig(), ...config } }
  const stateDir = join(home, '.local', 'state', 'pit-view')
  // every launcher made, a restart's included, so cleanup waits for what each still has in flight
  const made: Launcher[] = []
  const make = (onChange: (run: Run) => void = (run) => changes.push(run), onQueueing?: () => void): Launcher => {
    const launcher = createLauncher({
      cache,
      gh: createGh(gh.runner),
      git: launch.deps.git,
      spawn: launch.deps.spawn,
      fs: launch.deps.fs,
      kill: launch.deps.kill,
      procs: launch.deps.procs,
      clock: time.clock,
      timers: time.timers,
      config: () => settings.current,
      home,
      stateDir,
      env: launch.deps.env,
      newSessionId: launch.deps.newSessionId,
      ...(missing === undefined ? {} : { missingCommands: () => missing.current }),
      ...(keyHolder === undefined ? {} : { keyHolder }),
      onWatch: (run) => watched.push(run.id),
      onChange,
      log: (line) => logged.push(line),
      line: createReviewLine({ config: () => settings.current, timers: time.timers, ...(onQueueing === undefined ? {} : { onQueueing }) }),
    })
    made.push(launcher)
    return launcher
  }
  const launcher = make()
  const report = (number: number): Promise<void> => writeFile(join(home, 'agents', 'output', `PR-${number}.md`), 'Reviewed commit: `x` @ `f00dfac`\n')
  const cleanup = async (): Promise<void> => {
    await Promise.all(made.map((one) => one.close()))
    cache.close()
    await temp.cleanup()
  }
  return { home, time, cache, launcher, make, changes, watched, logged, settings, stateDir, launch, gh, report, cleanup }
}

// a review in tandem pins the PR's head, which the server's start passes as head
const request = (number = 106, patch: Partial<StartRequest> = {}): StartRequest =>
  ({ repo: scenario.repo, number, command: 'review-pr', args: [String(number)], label: 'Re-review', ...(patch.args?.includes('--tandem') === true ? { head: 'f00dfacecafebeefdeadbeef0123456789abcdef' } : {}), ...patch })

const step = (name: string, state: string, at = '2026-10-26T14:06:00Z', note: string | null = null) => ({ at, step: name, state, note })

test('each run kind the launcher starts is spawned with its own git hooks setting: every review, tandem, Codex, and unlisted one off, a Fix session, an Update session, and Resolve conflicts on', async () => {
  const h = await harness()
  try {
    const head = 'a'.repeat(40)
    const cases: Array<[string, StartRequest, Record<string, string>]> = [
      ['Review', request(113, { label: 'Review' }), gitHooksOff],
      ['Re-review', request(106), gitHooksOff],
      ['Self-review', request(104, { args: ['104', '--no-post'], label: 'Self-review' }), gitHooksOff],
      ['Self-review with the comments check', request(104, { args: ['104', '--no-post', '--check-comments'], label: 'Self-review' }), gitHooksOff],
      ['a tandem review', request(106, { args: ['106', '--tandem'], label: 'Review in tandem', runner: 'claude' }), gitHooksOff],
      ['a stack review', request(106, { command: 'review-stack', args: ['106'], label: 'Review stack' }), gitHooksOff],
      ['a Dependabot review', request(114, { command: 'review-dependabot', args: ['114'], label: 'Review' }), gitHooksOff],
      ['a Codex review', request(113, { label: 'Review', runner: 'codex' }), gitHooksOff],
      ['a Codex stack review', request(106, { command: 'review-stack', args: ['106'], label: 'Review stack', runner: 'codex' }), gitHooksOff],
      ['a command nobody listed', request(113, { command: 'some-future-command', args: ['113'], label: 'Something new' }), gitHooksOff],
      ['Fix session', request(101, { command: 'fix-pr', args: ['101'], label: 'Fix session' }), gitHooksKept],
      ['Update session', updateRequest(scenario.repo, 102, head), gitHooksKept],
      ['Resolve conflicts', updateRequest(scenario.repo, 102, head, 'resolveConflicts'), gitHooksKept],
    ]
    for (const [name, start, entries] of cases) {
      const before = h.launch.children.length
      const run = await h.launcher.start(start)
      const child = h.launch.children[before]!
      assert.deepEqual(child.request.env, { HOME: h.home, USER: 'tester', LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin', ...entries }, name)
      child.exit(0)
      await h.launcher.settled(run.id)
    }
  } finally {
    await h.cleanup()
  }
})

test('every start a row offers gets the same answer through the launcher: hooks kept for its Fix session, off for all the rest', async () => {
  const h = await harness()
  try {
    const seen = new Set<string>()
    for (const number of [106, 104, 114, 113]) {
      for (const option of startOptions(await prOf(number), baseConfig(), null, false, null, number === 104 ? [selfReviewRun(await prOf(104))] : [])) {
        const before = h.launch.children.length
        const run = await h.launcher.start(request(number, { command: option.command, args: option.args, label: option.label, runner: 'claude' }))
        const child = h.launch.children[before]!
        assert.deepEqual(child.request.env, { HOME: h.home, USER: 'tester', LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin', ...(option.kind === 'fix' ? gitHooksKept : gitHooksOff) }, `#${number} ${option.kind}`)
        seen.add(option.kind)
        child.exit(0)
        await h.launcher.settled(run.id)
      }
    }
    // the relevancy check is read-only, so it runs with hooks off as every review does
    assert.deepEqual([...seen].sort(), ['default', 'fix', 'relevancy', 'tandem'])
  } finally {
    await h.cleanup()
  }
})

test('a review that waited in the queue starts with hooks off too, and a Fix session started while it waits keeps its own', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const waiting = await h.launcher.start(request(113, { label: 'Review' }))
    assert.equal(waiting.status, 'queued')
    const fix = await h.launcher.start(request(101, { command: 'fix-pr', args: ['101'], label: 'Fix session' }))
    assert.equal(fix.status, 'running')
    assert.equal(h.launch.children[1]!.request.env.GIT_CONFIG_COUNT, '2')
    h.launch.children[0]!.exit(0)
    await h.launcher.settled(running.id)
    await waitFor(() => h.launch.children.length === 3)
    assert.deepEqual(h.launch.children[2]!.request.env, { HOME: h.home, USER: 'tester', LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin', ...gitHooksOff })
    h.launch.children[1]!.exit(0)
    h.launch.children[2]!.exit(0)
    await h.launcher.settled(waiting.id)
    await h.launcher.settled(fix.id)
  } finally {
    await h.cleanup()
  }
})

test('a start checks gh\'s account, spawns Claude in cloneDir with a clean environment, and records request.json', async () => {
  const h = await harness()
  try {
    const run = await h.launcher.start(request())
    const runDir = join(h.stateDir, 'runs', String(run.id))
    const child = h.launch.children[0]!
    assert.equal(h.launch.children.length, 1)
    assert.equal(child.request.command, 'claude')
    assert.deepEqual(child.request.args, claudeInvocation(spec({ home: h.home, sessionId: '00000000-0000-4000-8000-000000000001' })).args)
    assert.equal(child.request.cwd, join(h.home, 'dev', 'orbit'))
    // the launcher's git config rides along with the clean environment, so the child's own fetch works and it runs no hook
    assert.deepEqual(child.request.env, { HOME: h.home, ...gitHooksOff, USER: 'tester', LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin' })
    assert.equal(child.request.stdoutPath, join(runDir, 'stream.jsonl'))
    assert.equal(child.request.stderrPath, join(runDir, 'stderr.log'))
    assert.equal(child.request.stdin, 'pipe')
    assert.deepEqual(child.writes.map((line) => JSON.parse(line)), [{ type: 'user', message: { role: 'user', content: `/review-pr 106 --emit-json=${runDir}` } }])
    assert.equal(child.stdinEnded, false)
    // one GitHub call per start: the identity check
    assert.deepEqual(h.gh.calls.filter((call) => call.args[0] === 'api').map((call) => call.args), [['api', 'user', '--jq', '.login']])
    assert.deepEqual(h.launch.gitCalls, [['-C', join(h.home, 'dev', 'orbit'), 'remote', '-v']])
    const recorded = JSON.parse(await readFile(join(runDir, 'request.json'), 'utf8'))
    assert.equal(recorded.runner, 'claude')
    assert.equal(recorded.command, 'review-pr')
    assert.deepEqual(recorded.args, ['106'])
    assert.equal(recorded.cwd, '~/dev/orbit')
    assert.equal(recorded.sessionId, '00000000-0000-4000-8000-000000000001')
    assert.equal(recorded.pid, child.pid)
    assert.equal(recorded.pidStartedAt, `start-${child.pid}`)
    assert.equal(run.status, 'running')
    assert.equal(run.cwd, '~/dev/orbit')
    assert.equal(run.dir, `~/.local/state/pit-view/runs/${run.id}`)
    assert.equal(run.pid, child.pid)
    assert.equal(run.resume, 'cd ~/dev/orbit && claude --resume 00000000-0000-4000-8000-000000000001')
    assert.deepEqual(h.changes.map((change) => change.status), ['running'])
  } finally {
    await h.cleanup()
  }
})

test('a tandem start is no longer Claude only: with Codex configured it runs the conductor as its consolidator, its first reviewer goes on Codex through its choice, another runner for the run itself is refused', async () => {
  const h = await harness({ config: { agent: { runner: 'codex', claudeModel: 'sonnet' } } })
  try {
    const tandem = request(106, { args: ['106', '--tandem'], label: 'Tandem review' })
    // the configured default is Codex, and no runner was asked for: the row is the consolidator's, on Claude by its slot's default
    const run = await h.launcher.start(tandem)
    assert.deepEqual([run.status, run.runner], ['running', 'claude'])
    const child = h.launch.children.at(-1)!
    assert.equal(child.request.command, process.execPath)
    assert.ok(conductorCall(child.request))
    child.exit(0)
    await h.launcher.settled(run.id)
    const picked = await h.launcher.start({ ...tandem, runner: 'claude', choice: { source: 'override', notice: null, id: 'gpt-6.1-terra', provider: 'openai', model: 'gpt-6.1-terra', runner: 'codex' } })
    assert.equal(conductorCall(h.launch.children.at(-1)!.request)?.plan.reviewers[0]?.first.runner, 'codex')
    h.launch.children.at(-1)!.exit(0)
    await h.launcher.settled(picked.id)
    await assert.rejects(h.launcher.start({ ...tandem, runner: 'codex' }), (error: unknown) => error instanceof LaunchError && error.code === 'tandemRunner')
  } finally {
    await h.cleanup()
  }
})

test('a start is refused when gh is another account, when cloneDir is unset, and when it is not a clone of the repo', async () => {
  const other = fakeRunner((args) => args[0] === 'api' ? ok('someone-else\n') : ok('gho_fixture_token\n'))
  const mismatch = await harness({ gh: other })
  try {
    await assert.rejects(mismatch.launcher.start(request()), (error: unknown) =>
      error instanceof LaunchError && error.code === 'identityMismatch' && /someone-else/.test(error.message) && error.message.includes(scenario.viewer))
    assert.equal(mismatch.launch.children.length, 0)
    assert.deepEqual(mismatch.cache.runsFor(scenario.repo, 106), [])
  } finally {
    await mismatch.cleanup()
  }
  const unset = await harness({ config: { cloneDir: undefined } })
  try {
    delete unset.settings.current.cloneDir
    await assert.rejects(unset.launcher.start(request()), (error: unknown) => error instanceof LaunchError && error.code === 'noClone' && /cloneDir/.test(error.message))
    assert.equal(unset.launch.children.length, 0)
  } finally {
    await unset.cleanup()
  }
  for (const remotes of [null, fakeRemotes('octo-example/other')]) {
    const wrong = await harness({ launch: fakeLaunch({ remotes }) })
    try {
      await assert.rejects(wrong.launcher.start(request()), (error: unknown) => error instanceof LaunchError && error.code === 'notAClone')
      assert.equal(wrong.launch.children.length, 0)
    } finally {
      await wrong.cleanup()
    }
  }
})

test('one run per PR: a second start is refused while one is in flight, even before the first has its row', async () => {
  const h = await harness()
  try {
    const [first, second] = await Promise.allSettled([h.launcher.start(request()), h.launcher.start(request())])
    assert.equal(first.status, 'fulfilled')
    assert.ok(second.status === 'rejected' && second.reason instanceof LaunchError && second.reason.code === 'busy')
    await assert.rejects(h.launcher.start(request()), (error: unknown) => error instanceof LaunchError && error.code === 'busy')
    // another PR may start meanwhile, within the cap of two reviews at once
    await h.launcher.start(request(113, { label: 'Review' }))
    assert.equal(h.launch.children.length, 2)
    // once settled, the PR may start again
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(1)
    await h.launcher.start(request())
    assert.equal(h.launch.children.length, 3)
  } finally {
    await h.cleanup()
  }
})

test('a part is read on a review line alone, and one that names neither reviewer makes the line unread rather than the step\'s', () => {
  const line = (patch: Record<string, unknown>): StepEvent | null => parseStepEvent(JSON.stringify({ at: '2026-10-28T14:00:00Z', step: 'review', state: 'done', note: null, ...patch }))
  assert.equal(line({ part: 'secondary' })?.part, 'secondary')
  assert.equal(line({ part: 'third' }), null)
  assert.ok(!('part' in line({ part: null })!))
  assert.ok(!('part' in line({ step: 'consolidate', part: 'primary' })!))
})

test('a reviewer\'s line moves the run\'s last step time and its lane, and leaves its step and state alone, whether read alone or beside a later step', async () => {
  const h = await harness()
  try {
    const run = await h.launcher.start(request())
    const child = h.launch.children[0]!
    const lane = (part: string, state: string, at: string): string => JSON.stringify({ at, step: 'review', state, note: null, part })
    await child.events(step('review', 'started', '2026-10-26T14:06:00Z'), lane('primary', 'started', '2026-10-26T14:06:01Z'))
    await h.launcher.check()
    await child.events(lane('primary', 'done', '2026-10-26T14:08:00Z'))
    await h.launcher.check()
    let stored = h.cache.getRun(run.id)!
    assert.deepEqual([stored.lastStepAt, stored.step, stored.stepState], ['2026-10-26T14:08:00Z', 'review', 'started'])
    assert.deepEqual(stored.steps?.[1]?.lanes, [{ part: 'primary', state: 'done', at: '2026-10-26T14:08:00Z', note: null }])
    await child.events(step('review', 'done', '2026-10-26T14:09:00Z'), step('consolidate', 'started', '2026-10-26T14:09:01Z'), lane('secondary', 'done', '2026-10-26T14:10:00Z'))
    await h.launcher.check()
    stored = h.cache.getRun(run.id)!
    assert.deepEqual([stored.lastStepAt, stored.step, stored.stepState], ['2026-10-26T14:10:00Z', 'consolidate', 'started'])
  } finally {
    await h.cleanup()
  }
})

test('steps come from events.jsonl, stdin closes on the right result, and the run settles done from result.json', async () => {
  const h = await harness()
  try {
    const run = await h.launcher.start(request())
    const child = h.launch.children[0]!
    await child.events(step('resolveBase', 'started', '2026-10-26T14:06:00Z'), step('resolveBase', 'done', '2026-10-26T14:06:10Z'), 'half a li')
    await child.stream({ type: 'system', subtype: 'init' }, { type: 'system', subtype: 'background_tasks_changed', tasks: [{ id: 't1', status: 'running' }] }, { type: 'result', total_cost_usd: 0.31, permission_denials: [] })
    await h.launcher.check()
    let stored = h.cache.getRun(run.id)!
    assert.deepEqual([stored.lastStepAt, stored.step, stored.stepState, stored.costUsd], ['2026-10-26T14:06:10Z', 'resolveBase', 'done', 0.31])
    assert.equal(child.stdinEnded, false, 'a background task is outstanding')
    await child.stream({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
    await h.launcher.check()
    assert.equal(child.stdinEnded, false, 'no result since the tasks finished')
    await child.events(step('review', 'started', '2026-10-26T14:07:00Z'))
    await child.stream({ type: 'result', total_cost_usd: 0.74, permission_denials: [] })
    await h.launcher.check()
    assert.equal(child.stdinEnded, true)
    stored = h.cache.getRun(run.id)!
    assert.deepEqual([stored.step, stored.stepState, stored.costUsd], ['review', 'started', 0.74])
    await h.report(106)
    await child.result(reviewResult())
    const settled = h.launcher.settled(run.id)
    h.time.advance(5 * second)
    child.exit(0)
    const final = await settled
    assert.equal(final.status, 'done')
    assert.equal(final.finishedAt, '2026-10-26T14:05:43Z')
    assert.equal(final.note, null)
    assert.equal(final.result?.schema, 'pit-crew/review-result@1')
    assert.equal(final.costUsd, 0.74)
    // started, the two reads that changed the row (the background tasks alone change nothing), settled
    assert.deepEqual(h.changes.map((change) => change.status), ['running', 'running', 'running', 'done'])
  } finally {
    await h.cleanup()
  }
})

test('every events.jsonl line folds into the run\'s five step slots, and a change to only a step\'s note still changes the row', async () => {
  const h = await harness()
  try {
    const run = await h.launcher.start(request(106, { args: ['106', '--tandem'], label: 'Tandem re-review' }))
    assert.equal(run.steps, null)
    const child = h.launch.children[0]!
    await child.events(step('resolveBase', 'started', '2026-10-26T14:06:00Z'), step('resolveBase', 'done', '2026-10-26T14:06:10Z'), step('review', 'started', '2026-10-26T14:06:20Z', 'primary reviewing'))
    await h.launcher.check()
    let stored = h.cache.getRun(run.id)!
    assert.deepEqual(stored.steps?.map((slot) => [slot.step, slot.state, slot.at, slot.note]), [
      ['resolveBase', 'done', '2026-10-26T14:06:10Z', null],
      ['review', 'started', '2026-10-26T14:06:20Z', 'primary reviewing'],
      ['consolidate', 'pending', null, null],
      ['writeReport', 'pending', null, null],
      ['post', 'pending', null, null],
    ])
    const rowChanges = h.changes.length
    // the same step and state with a new note: the row still changes, so the page gets a patch
    await child.events(step('review', 'started', '2026-10-26T14:06:20Z', 'secondary finished'))
    await h.launcher.check()
    assert.equal(h.changes.length, rowChanges + 1)
    stored = h.cache.getRun(run.id)!
    assert.equal(stored.steps?.[1]?.note, 'secondary finished')
    // a step appended again wins, and unknown lines are skipped
    await child.events(step('review', 'done', '2026-10-26T14:07:00Z'), 'not json', step('review', 'started', '2026-10-26T14:08:00Z', 'second pass'), { at: 'x', step: 'merge', state: 'done' })
    await h.launcher.check()
    stored = h.cache.getRun(run.id)!
    assert.deepEqual([stored.steps?.[1]?.state, stored.steps?.[1]?.at, stored.steps?.[1]?.note], ['started', '2026-10-26T14:08:00Z', 'second pass'])
    assert.deepEqual([stored.step, stored.stepState], ['review', 'started'])
    // a read that brings nothing new changes nothing
    const before = h.changes.length
    await h.launcher.check()
    assert.equal(h.changes.length, before)
    // the cell and the API view carry them
    const cell = agentCell(await prOf(106), baseConfig(), stored, undefined)
    assert.deepEqual([cell.tandem, cell.steps[1]?.note], [true, 'second pass'])
    assert.deepEqual([runView(stored).tandem, runView(stored).steps.length], [true, 5])
  } finally {
    await h.cleanup()
  }
})

test('a recovered run rebuilds its steps from the whole of events.jsonl', async () => {
  const h = await harness()
  try {
    const run = await h.launcher.start(request())
    const child = h.launch.children[0]!
    await child.events(step('resolveBase', 'done', '2026-10-26T14:06:10Z'), step('review', 'started', '2026-10-26T14:06:20Z'))
    await h.launcher.check()
    // the server goes away and comes back with the run still alive
    h.launcher.close()
    h.cache.updateRun(run.id, { steps: null })
    const again = h.make()
    await again.recover()
    await again.check()
    assert.deepEqual(h.cache.getRun(run.id)!.steps?.map((slot) => slot.state), ['done', 'started', 'pending', 'pending', 'pending'])
    again.close()
  } finally {
    await h.cleanup()
  }
})

test('an Update session started through the launcher is never a tandem: no --tandem on its row, its request, or the line the process is given', async () => {
  const h = await harness()
  try {
    const update = await h.launcher.start(updateRequest(scenario.repo, 102, 'a'.repeat(40)))
    assert.equal(update.status, 'running')
    assert.equal(isTandemRun(update.args), false)
    assert.match(h.launch.children[0]!.writes.join('\n'), /\/update-pr 102 --head=/)
    assert.doesNotMatch(h.launch.children[0]!.writes.join('\n'), /--tandem/)
    const recorded = JSON.parse(await readFile(join(h.stateDir, 'runs', String(update.id), 'request.json'), 'utf8')) as { command: string, args: string[] }
    assert.equal(recorded.command, 'update-pr')
    assert.equal(isTandemRun(recorded.args), false)
  } finally {
    await h.cleanup()
  }
})

test('a scheduled tandem whose reviewer stops to ask settles as failed with the question as its reason, and the same stop in a manual tandem stays a stop to ask', async () => {
  const h = await harness()
  try {
    const stop = reviewResult({ status: 'needsInput', question: 'The secondary failed: consolidate without it?', reviewed: null, verdict: null, findings: [], posted: null, notPostedReason: 'awaitingAnswer', report: null })
    const scheduled = request(106, { args: ['106', '--tandem', '--no-post'] })
    const queued = h.launcher.queueScheduled(scheduled, join(h.home, 'dev', 'orbit'), { tick: h.cache.createTick(scenario.repo).id, reason: 'new', headOid: 'f00dfacecafebeefdeadbeef0123456789abcdef', posting: false })
    const started = await h.launcher.startScheduled(queued.id, scheduled, { args: scheduled.args, posting: false }, async () => join(h.home, 'agents', 'worktrees', `run-${queued.id}`))
    assert.equal(started?.status, 'running')
    const child = h.launch.children[0]!
    await child.result(stop)
    const settled = h.launcher.settled(queued.id)
    child.exit(0)
    const unattended = await settled
    assert.deepEqual([unattended.status, unattended.note, unattended.result?.question], ['failed', 'unattendedStop: The secondary failed: consolidate without it?', 'The secondary failed: consolidate without it?'])
    // the failed row keeps the worktree the start recorded, for the scheduler's sweep to remove once the session has ended
    assert.equal(unattended.worktree, `~/agents/worktrees/run-${queued.id}`)
    // the same stop, started by hand, waits for the owner
    const manual = await h.launcher.start(request(106, { args: ['106', '--tandem'] }))
    const second = h.launch.children.at(-1)!
    await second.result(stop)
    const waiting = h.launcher.settled(manual.id)
    second.exit(0)
    const asked = await waiting
    assert.deepEqual([asked.status, asked.note], ['needsInput', null])
  } finally {
    await h.cleanup()
  }
})

test('every outcome settles from the files: failed, needsInput, noResult, noReport and permissionDenied', async () => {
  const h = await harness()
  try {
    const outcome = async (write: (child: (typeof h.launch.children)[number]) => Promise<void>, code = 0): Promise<Run> => {
      const run = await h.launcher.start(request())
      const child = h.launch.children.at(-1)!
      await write(child)
      const settled = h.launcher.settled(run.id)
      child.exit(code)
      return settled
    }
    const failed = await outcome((child) => child.result(reviewResult({ status: 'failed', reviewed: null, verdict: null, findings: [], posted: null, report: null, error: 'no PR exists for this branch' })))
    assert.deepEqual([failed.status, failed.note], ['failed', 'no PR exists for this branch'])
    const waiting = await outcome((child) => child.result(reviewResult({ status: 'needsInput', question: 'Fix the P1 now? (yes / no)' })))
    assert.deepEqual([waiting.status, waiting.note, waiting.result?.question], ['needsInput', null, 'Fix the P1 now? (yes / no)'])
    const silent = await outcome((child) => child.stream({ type: 'result', subtype: 'error_during_execution', is_error: true }), 1)
    assert.equal(silent.status, 'failed')
    assert.equal(silent.note, 'noResult: no result.json; exit code 1; last event: {"type":"result","subtype":"error_during_execution","is_error":true}')
    const garbled = await outcome((child) => child.result('{"schema":'))
    assert.match(garbled.note ?? '', /^noResult: result.json is not valid JSON; exit code 0; last event: none$/)
    const unwritten = await outcome((child) => child.result(reviewResult({ report: '~/agents/output/PR-106.md' })))
    assert.deepEqual([unwritten.status, unwritten.note], ['failed', 'noReport: ~/agents/output/PR-106.md does not exist'])
    await h.report(106)
    const denied = await outcome(async (child) => {
      await child.stream({ type: 'result', total_cost_usd: 0.5, permission_denials: [{ tool_name: 'Write', tool_use_id: 'w1' }, { tool_name: 'Bash', tool_use_id: 'b1' }] })
      await child.result(reviewResult())
    })
    assert.deepEqual([denied.status, denied.note], ['failed', 'permissionDenied: Write, Bash'])
    // the result is still kept for the drawer
    assert.equal(denied.result?.status, 'done')
    const clean = await outcome((child) => child.result(reviewResult()), 3)
    assert.equal(clean.status, 'done')
  } finally {
    await h.cleanup()
  }
})

test('a Codex run takes its session from thread.started, has no stdin, and is judged by its files alone', async () => {
  const h = await harness({ config: { agent: { runner: 'codex', claudeModel: 'sonnet', codexModel: 'gpt-6.1-terra' } } })
  try {
    const run = await h.launcher.start(request(104, { args: ['104', '--no-post'], label: 'Self-review' }))
    const runDir = join(h.stateDir, 'runs', String(run.id))
    const child = h.launch.children[0]!
    const cwd = join(h.home, 'dev', 'orbit')
    assert.equal(child.request.command, 'codex')
    assert.deepEqual(child.request.args, codexInvocation({
      command: 'review-pr', args: ['104', '--no-post'], cwd, runDir, home: h.home, sessionId: null, claudeModel: 'sonnet', codexModel: 'gpt-6.1-terra',
      reportsDir: join(h.home, 'agents', 'output'), worktreesDir: join(h.home, 'agents', 'worktrees'),
    }).args)
    assert.equal(child.request.stdin, 'ignore')
    assert.deepEqual(child.writes, [])
    assert.equal(run.sessionId, null)
    assert.equal(run.resume, null)
    await child.stream({ type: 'thread.started', thread_id: 'th-104' }, { type: 'turn.started' })
    await h.launcher.check()
    const stored = h.cache.getRun(run.id)!
    assert.equal(stored.sessionId, 'th-104')
    assert.equal(stored.resume, `cd ~/dev/orbit && codex resume th-104 -m gpt-6.1-terra -s workspace-write -c sandbox_workspace_write.network_access=true --add-dir ~/dev/orbit/.git --add-dir ~/.local/state/pit-view/runs/${run.id} --add-dir ~/agents/output --add-dir ~/agents/worktrees`)
    await h.report(104)
    await child.result(reviewResult({ target: { repo: scenario.repo, pr: 104 }, verdict: 'clean', findings: [], posted: null, notPostedReason: 'noPost', report: '~/agents/output/PR-104.md' }))
    const settled = h.launcher.settled(run.id)
    child.exit(0)
    const final = await settled
    assert.deepEqual([final.status, final.costUsd, final.note], ['done', null, null])
    // the runner override wins over the configured default
    const claude = await h.launcher.start(request(113, { label: 'Review', runner: 'claude' }))
    assert.equal(claude.runner, 'claude')
    assert.equal(h.launch.children[1]!.request.command, 'claude')
  } finally {
    await h.cleanup()
  }
})

test('stop sends SIGTERM to the group, then after 10 seconds SIGKILLs every descendant\'s group, the runner\'s last', async () => {
  const h = await harness()
  try {
    const run = await h.launcher.start(request())
    const pid = h.launch.children[0]!.pid
    h.launch.ignoreTerm.add(pid)
    // a background command in a group of its own, a grandchild in another, and an unrelated process
    h.launch.processes.push({ pid: pid + 100, ppid: pid, pgid: pid }, { pid: 5000, ppid: pid + 100, pgid: 5000 }, { pid: 5001, ppid: 5000, pgid: 5001 }, { pid: 6000, ppid: 1, pgid: 6000 })
    for (const alive of [pid + 100, 5000, 5001, 6000]) h.launch.alive.add(alive)
    const stopping = h.launcher.stop(run.id)
    assert.equal(stopping.status, 'running')
    await waitFor(() => h.launch.kills.length === 1)
    assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }])
    // a second click sends nothing more
    h.launcher.stop(run.id)
    h.time.advance(9_999)
    assert.equal(h.launch.kills.length, 1)
    const settled = h.launcher.settled(run.id)
    h.time.advance(1)
    const final = await settled
    assert.deepEqual(h.launch.kills, [
      { pid: -pid, signal: 'SIGTERM' }, { pid: -5000, signal: 'SIGKILL' }, { pid: -5001, signal: 'SIGKILL' }, { pid: -pid, signal: 'SIGKILL' },
    ])
    assert.equal(final.status, 'stopped')
    assert.ok(h.launch.alive.has(6000), 'an unrelated process is never signaled')
    assert.throws(() => h.launcher.stop(run.id), (error: unknown) => error instanceof LaunchError && error.code === 'notRunning')
    assert.throws(() => h.launcher.stop(999), (error: unknown) => error instanceof LaunchError && error.code === 'unknownRun')
  } finally {
    await h.cleanup()
  }
})

test('a runner that exits on SIGTERM settles as stopped with no SIGKILL', async () => {
  const h = await harness()
  try {
    const run = await h.launcher.start(request())
    const settled = h.launcher.settled(run.id)
    h.launcher.stop(run.id)
    const final = await settled
    assert.equal(final.status, 'stopped')
    h.time.advance(30 * second)
    assert.deepEqual(h.launch.kills.map((kill) => kill.signal), ['SIGTERM'])
  } finally {
    await h.cleanup()
  }
})

test('after a restart, a live run is watched again and the rest settle from result.json or as serverRestarted', async () => {
  // room for all four reviews at once, so none waits in the queue
  const h = await harness({ config: { maxConcurrentReviews: 4 } })
  try {
    const live = await h.launcher.start(request(106))
    const finished = await h.launcher.start(request(113, { label: 'Review' }))
    const lost = await h.launcher.start(request(101, { args: ['101', '--no-post'], label: 'Self-review' }))
    const reused = await h.launcher.start(request(102, { args: ['102', '--no-post'], label: 'Self-review' }))
    const [liveChild, finishedChild, , reusedChild] = h.launch.children
    // the server goes away; the runs do not
    h.launcher.close()
    await h.report(113)
    await finishedChild!.result(reviewResult({ target: { repo: scenario.repo, pr: 113 }, report: '~/agents/output/PR-113.md' }))
    for (const child of h.launch.children.slice(1, 3)) h.launch.alive.delete(child.pid)
    // a pid reused by another process: alive, but its start time is not the run's
    const reusedRequest = join(h.stateDir, 'runs', String(reused.id), 'request.json')
    await writeFile(reusedRequest, JSON.stringify({ ...JSON.parse(await readFile(reusedRequest, 'utf8')), pidStartedAt: 'an earlier start' }))
    assert.ok(h.launch.alive.has(reusedChild!.pid))

    const changes: Run[] = []
    const again = h.make((run) => changes.push(run))
    h.watched.length = 0
    await again.recover()
    // only the run that was still running is adopted; those recovery settled are not watched
    assert.deepEqual(h.watched, [live.id])
    assert.equal(h.cache.getRun(finished.id)?.status, 'done')
    assert.deepEqual([h.cache.getRun(lost.id)?.status, h.cache.getRun(lost.id)?.note], ['failed', 'serverRestarted'])
    assert.deepEqual([h.cache.getRun(reused.id)?.status, h.cache.getRun(reused.id)?.note], ['failed', 'serverRestarted'])
    assert.equal(h.cache.getRun(live.id)?.status, 'running')
    assert.deepEqual(changes.map((run) => [run.id, run.status]).sort(), [[finished.id, 'done'], [lost.id, 'failed'], [reused.id, 'failed']])

    // the live run keeps stepping, then its process ends with nobody holding it
    await liveChild!.events(step('review', 'started', '2026-10-26T14:09:00Z'))
    await again.check()
    assert.equal(h.cache.getRun(live.id)?.step, 'review')
    await h.report(106)
    await liveChild!.result(reviewResult())
    h.launch.alive.delete(liveChild!.pid)
    const settled = again.settled(live.id)
    h.time.advance(10 * second)
    const final = await settled
    assert.equal(final.status, 'done')
    // the old launcher, closed, never settles anything
    assert.equal(h.changes.filter((run) => run.status !== 'running').length, 0)
    again.close()
  } finally {
    await h.cleanup()
  }
})

// a reused pid: the rule that the recorded start time is compared at every decision and before every signal

type Harness = Awaited<ReturnType<typeof harness>>

// a run this server found again after a restart: watched with no child handle, from the pid and the start time on record
const recoveredRun = async (h: Harness) => {
  const run = await h.launcher.start(request())
  const child = h.launch.children.at(-1)!
  h.launcher.close()
  const launcher = h.make()
  await launcher.recover()
  assert.equal(h.cache.getRun(run.id)?.status, 'running')
  return { run, child, pid: child.pid, launcher }
}

// a run this server spawned and holds the child handle of
const launchedRun = async (h: Harness) => {
  const run = await h.launcher.start(request())
  const child = h.launch.children.at(-1)!
  return { run, child, pid: child.pid, launcher: h.launcher }
}

const watchedKinds = [['recovered', recoveredRun], ['launched', launchedRun]] as const

test('a recovered run whose pid now has another start time reads as exited at the next poll: it settles as an observed exit does, unsignaled, and the queue moves', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  const { run, child, pid, launcher } = await recoveredRun(h)
  try {
    const queued = await launcher.start(request(113, { label: 'Review' }))
    assert.equal(queued.status, 'queued')
    await h.report(106)
    await child.result(reviewResult())
    h.launch.startTimes.set(pid, 'a replacement')
    const settled = launcher.settled(run.id)
    h.time.advance(10 * second)
    assert.equal((await within(settled)).status, 'done')
    assert.deepEqual(h.launch.kills, [])
    assert.ok(h.launch.alive.has(pid), 'the replacement is never signaled')
    await waitFor(() => h.cache.getRun(queued.id)?.status === 'running')
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a recovered run whose start time matches, or cannot be read for its live pid, stays watched: a failed lookup is not an exit', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  const { run, pid, launcher } = await recoveredRun(h)
  try {
    const pollOnce = async (): Promise<void> => {
      h.time.advance(10 * second)
      await quiet()
    }
    await pollOnce()
    for (const failure of ['rejects', 'empty'] as const) {
      h.launch.startTimeFailure = failure
      await pollOnce()
      assert.equal(h.cache.getRun(run.id)?.status, 'running', failure)
    }
    h.launch.startTimeFailure = null
    await pollOnce()
    assert.equal(h.cache.getRun(run.id)?.status, 'running')
    assert.deepEqual(h.launch.kills, [])
    // its slot stayed held throughout
    assert.equal((await launcher.start(request(113, { label: 'Review' }))).status, 'queued')
    h.launch.alive.delete(pid)
    const settled = launcher.settled(run.id)
    h.time.advance(10 * second)
    assert.deepEqual([(await within(settled)).status, noteKind(h.cache.getRun(run.id)?.note ?? null)], ['failed', 'noResult'])
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

// a restart whose own lookup of a live pid's start time fails: the run is watched while it is asked again, not settled as if another process held the pid
const unprovedRun = async (h: Harness, failure: 'rejects' | 'empty') => {
  const run = await h.launcher.start(request())
  const child = h.launch.children.at(-1)!
  h.launcher.close()
  h.launch.startTimeFailure = failure
  const launcher = h.make()
  h.watched.length = 0
  await launcher.recover()
  return { run, child, pid: child.pid, launcher }
}

// one poll of a watched folder, run to its end: the next one is armed
const pollOnce = async (h: Harness): Promise<void> => {
  h.time.advance(10 * second)
  await waitFor(() => h.time.nextAt() === h.time.clock.now() + 10 * second)
}

const failureText = (failure: 'rejects' | 'empty'): string => failure === 'rejects' ? 'rejects' : 'gives nothing for its live pid'

for (const failure of ['rejects', 'empty'] as const) {
  test(`a restart whose start time lookup ${failureText(failure)} watches the run again, holding its slot, and proves it once a later poll's lookup answers`, async () => {
    const h = await harness({ config: { maxConcurrentReviews: 1 } })
    const { run, child, pid, launcher } = await unprovedRun(h, failure)
    try {
      assert.equal(h.cache.getRun(run.id)?.status, 'running')
      assert.deepEqual(h.watched, [run.id])
      // its slot is held, so the next review waits
      const queued = await launcher.start(request(113, { label: 'Review' }))
      assert.equal(queued.status, 'queued')
      for (let poll = 0; poll < 3; poll++) {
        await pollOnce(h)
      }
      assert.equal(h.cache.getRun(run.id)?.status, 'running')
      assert.equal(h.cache.getRun(queued.id)?.status, 'queued')
      // the lookup answers again with the recorded start time, and the run, proved, is watched past the bound
      h.launch.startTimeFailure = null
      h.time.advance(10 * second)
      await quiet()
      h.launch.startTimeFailure = failure
      for (let poll = 0; poll < unprovedLookups + 2; poll++) {
        await pollOnce(h)
      }
      assert.equal(h.cache.getRun(run.id)?.status, 'running')
      assert.deepEqual(h.launch.kills, [])
      // its process ends, and it settles from its result.json, freeing its slot
      h.launch.startTimeFailure = null
      await h.report(106)
      await child.result(reviewResult())
      h.launch.alive.delete(pid)
      const settled = launcher.settled(run.id)
      h.time.advance(10 * second)
      assert.equal((await within(settled)).status, 'done')
      await waitFor(() => h.cache.getRun(queued.id)?.status === 'running')
    } finally {
      launcher.close()
      await h.cleanup()
    }
  })

  test(`a restart whose start time lookup ${failureText(failure)} settles the run as gone once a later lookup finds another start time or no process`, async () => {
    for (const ending of ['replaced', 'exited'] as const) {
      const h = await harness()
      const { run, pid, launcher } = await unprovedRun(h, failure)
      try {
        h.time.advance(10 * second)
        await quiet()
        assert.equal(h.cache.getRun(run.id)?.status, 'running', ending)
        h.launch.startTimeFailure = null
        if (ending === 'replaced') h.launch.startTimes.set(pid, 'a replacement')
        else h.launch.alive.delete(pid)
        const settled = launcher.settled(run.id)
        h.time.advance(10 * second)
        assert.deepEqual([(await within(settled)).status, noteKind(h.cache.getRun(run.id)?.note ?? null)], ['failed', 'noResult'], ending)
        assert.deepEqual(h.launch.kills, [], ending)
      } finally {
        launcher.close()
        await h.cleanup()
      }
    }
  })

  test(`a restart whose start time lookup ${failureText(failure)} at every try settles the run as serverRestarted after ${unprovedLookups} tries, unsignaled, and frees its slot`, async () => {
    const h = await harness({ config: { maxConcurrentReviews: 1 } })
    const { run, pid, launcher } = await unprovedRun(h, failure)
    try {
      const queued = await launcher.start(request(113, { label: 'Review' }))
      assert.equal(queued.status, 'queued')
      // the restart's lookup was the first try, so the polls make the rest
      for (let poll = 1; poll < unprovedLookups - 1; poll++) {
        await pollOnce(h)
      }
      assert.equal(h.cache.getRun(run.id)?.status, 'running')
      const settled = launcher.settled(run.id)
      h.time.advance(10 * second)
      const final = await within(settled)
      assert.equal(final.status, 'failed')
      assert.match(final.note ?? '', new RegExp(`^serverRestarted: the start time of live pid ${pid} could not be read in ${unprovedLookups} tries after the restart`))
      assert.deepEqual(h.launch.kills, [])
      assert.ok(h.launch.alive.has(pid), 'the process is never signaled')
      await waitFor(() => h.cache.getRun(queued.id)?.status === 'running')
    } finally {
      launcher.close()
      await h.cleanup()
    }
  })

  test(`a restart whose start time lookup ${failureText(failure)} at every try fails the run as serverRestarted even when it has written a done result.json, which proves no exit`, async () => {
    const h = await harness({ config: { maxConcurrentReviews: 1 } })
    const { run, child, pid, launcher } = await unprovedRun(h, failure)
    try {
      await h.report(106)
      await child.result(reviewResult())
      for (let poll = 1; poll < unprovedLookups - 1; poll++) {
        await pollOnce(h)
      }
      assert.equal(h.cache.getRun(run.id)?.status, 'running', 'a result written by a live process settles nothing')
      const settled = launcher.settled(run.id)
      h.time.advance(10 * second)
      const final = await within(settled)
      assert.deepEqual([final.status, noteKind(final.note), final.result], ['failed', 'serverRestarted', null])
      assert.match(final.note ?? '', /could not be read in \d+ tries after the restart/)
      assert.deepEqual(h.launch.kills, [])
      assert.ok(h.launch.alive.has(pid))
    } finally {
      launcher.close()
      await h.cleanup()
    }
  })

  test(`a hermes run whose restart lookup ${failureText(failure)} at every try leaves its files as written while its process may run, refuses Re-read result, and clears them of keys once the process is gone`, async () => {
    const h = await harness()
    const key = 'sk-or-v1-INVENTEDinventedinventedinvented0c4f1a'
    try {
      const run = await h.launcher.start(request())
      const child = h.launch.children.at(-1)!
      h.launcher.close()
      h.cache.updateRun(run.id, { runner: 'hermes', resume: 'cd ~/dev/orbit && hermes -p pitview chat --resume local-0001' })
      await mkdir(dirname(profileEnvPath(h.home, 'pitview')), { recursive: true })
      await writeFile(profileEnvPath(h.home, 'pitview'), `OPENROUTER_API_KEY=${key}\n`, { mode: 0o600 })
      const stderr = join(h.stateDir, 'runs', String(run.id), 'stderr.log')
      await writeFile(stderr, `auth failed for ${key}\n`)
      h.launch.startTimeFailure = failure
      const launcher = h.make()
      await launcher.recover()
      try {
        for (let poll = 1; poll < unprovedLookups - 1; poll++) {
          await pollOnce(h)
        }
        const settled = launcher.settled(run.id)
        h.time.advance(10 * second)
        assert.equal(noteKind((await within(settled)).note), 'serverRestarted')
        await quiet()
        // the process may still be writing, so nothing it wrote is rewritten, and what it appends stays in the same file
        await appendFile(stderr, `retrying with ${key}\n`)
        assert.equal(await readFile(stderr, 'utf8'), `auth failed for ${key}\nretrying with ${key}\n`)
        await assert.rejects(launcher.reread(run.id), (error: unknown) => error instanceof LaunchError && error.code === 'busy')
        h.time.advance(10 * second)
        await quiet()
        assert.match(await readFile(stderr, 'utf8'), new RegExp(key))
        // its process goes, and the next check clears every key from its files
        h.launch.alive.delete(child.pid)
        h.time.advance(10 * second)
        await waitFor(() => !readFileSync(stderr, 'utf8').includes(key))
        assert.equal(await readFile(stderr, 'utf8'), 'auth failed for [key]\nretrying with [key]\n')
        assert.deepEqual(h.launch.kills, [])
      } finally {
        launcher.close()
      }
    } finally {
      await h.cleanup()
    }
  })

  test(`Stop on a run whose restart lookup ${failureText(failure)} signals nothing, and a run never proved settles as serverRestarted, not stopped`, async () => {
    const h = await harness()
    const { run, pid, launcher } = await unprovedRun(h, failure)
    try {
      const settled = launcher.settled(run.id)
      assert.equal(launcher.stop(run.id).status, 'running')
      for (let poll = 1; poll < unprovedLookups - 1; poll++) {
        h.time.advance(10 * second)
        await quiet()
      }
      assert.deepEqual(h.launch.kills, [])
      assert.equal(h.cache.getRun(run.id)?.status, 'running')
      h.time.advance(10 * second)
      const final = await within(settled)
      assert.deepEqual([final.status, noteKind(final.note)], ['failed', 'serverRestarted'])
      assert.deepEqual(h.launch.kills, [])
      assert.ok(h.launch.alive.has(pid))
    } finally {
      launcher.close()
      await h.cleanup()
    }
  })
}

// a run let go unproved: its restart's lookup and every poll's after it gave no start time for its live pid
const letGo = async (h: Harness, launcher: Launcher, id: number): Promise<Run> => {
  for (let poll = 1; poll < unprovedLookups - 1; poll++) {
    await pollOnce(h)
  }
  const settled = launcher.settled(id)
  h.time.advance(10 * second)
  const final = await within(settled)
  await quiet()
  return final
}

const refusedAsBusy = (error: unknown): boolean => error instanceof LaunchError && error.code === 'busy' && /let go without proof/.test(error.message)

for (const runner of ['claude', 'codex'] as const) {
  test(`a ${runner} run let go unproved cannot be read again, though it writes a done result.json, until its process is known to be gone, across restarts of the server`, async () => {
    const h = await harness()
    try {
      const run = await h.launcher.start(request(106, { runner }))
      const child = h.launch.children.at(-1)!
      h.launcher.close()
      h.cache.updateRun(run.id, { resume: 'cd ~/dev/orbit && resume local-0001' })
      h.launch.startTimeFailure = 'empty'
      const first = h.make()
      await first.recover()
      assert.equal(noteKind((await letGo(h, first, run.id)).note), 'serverRestarted')
      assert.deepEqual(h.cache.getRun(run.id)?.unprovedExit, { pid: child.pid, startedAt: `start-${child.pid}` })
      await h.report(106)
      await child.result(reviewResult())
      await assert.rejects(first.reread(run.id), refusedAsBusy)
      // a lookup that answers with the recorded start time proves the process is still the run's, so the refusal stands
      h.launch.startTimeFailure = null
      h.time.advance(10 * second)
      await quiet()
      await assert.rejects(first.reread(run.id), refusedAsBusy)
      await first.close()
      // the next server refuses before it has recovered and after, for as long as the process lives
      const again = h.make()
      await assert.rejects(again.reread(run.id), refusedAsBusy)
      await again.recover()
      h.time.advance(10 * second)
      await quiet()
      await assert.rejects(again.reread(run.id), refusedAsBusy)
      assert.equal(h.cache.getRun(run.id)?.status, 'failed')
      // another process has the pid, so the run's has gone, and what it wrote is final
      h.launch.startTimes.set(child.pid, 'a replacement')
      h.time.advance(10 * second)
      await waitFor(() => h.cache.getRun(run.id)?.unprovedExit === null)
      assert.equal((await again.reread(run.id)).status, 'done')
      assert.deepEqual(h.launch.kills, [])
    } finally {
      await h.cleanup()
    }
  })
}

test('a hermes run let go unproved, whose server closes before its process is gone, is cleared by the next server with the keys of its launch, the report its result names included, and its key holder is released only then', async () => {
  const launchKey = 'sk-or-v1-INVENTEDinventedinventedinvented0c4f1a'
  const laterKey = 'sk-or-v1-INVENTEDinventedinventedinvented77be20'
  const released: string[] = []
  const h = await harness({ keyHolder: { hold: async () => {}, fetch: async () => ({ file: null, env: launchKey }), release: async (name) => void released.push(name) } })
  try {
    const run = await h.launcher.start(request())
    const child = h.launch.children.at(-1)!
    h.launcher.close()
    h.cache.updateRun(run.id, { runner: 'hermes', resume: 'cd ~/dev/orbit && hermes -p pitview chat --resume local-0001' })
    // the key was replaced while the run went on, so only the holder still has the one it was launched with
    await mkdir(dirname(profileEnvPath(h.home, 'pitview')), { recursive: true })
    await writeFile(profileEnvPath(h.home, 'pitview'), `OPENROUTER_API_KEY=${laterKey}\n`, { mode: 0o600 })
    const stderr = join(child.runDir, 'stderr.log')
    const report = join(h.home, 'agents', 'output', 'PR-106.md')
    const holding = (path: string): boolean => readFileSync(path, 'utf8').includes(launchKey)
    await writeFile(stderr, `auth failed for ${launchKey}\n`)
    h.launch.startTimeFailure = 'rejects'
    const first = h.make()
    await first.recover()
    await letGo(h, first, run.id)
    await first.close()
    // written after the settle, and between the two servers
    await writeFile(report, `Reviewed commit: \`x\` @ \`f00dfac\`\n${launchKey}\n`)
    await child.result(reviewResult())
    await appendFile(join(child.runDir, 'result.json'), ' ')
    const next = h.make()
    await next.recover()
    h.time.advance(10 * second)
    await quiet()
    assert.ok(holding(stderr) && holding(report), 'nothing is rewritten while the process may still write')
    assert.deepEqual(released, [])
    await assert.rejects(next.reread(run.id), refusedAsBusy)
    h.launch.alive.delete(child.pid)
    h.time.advance(10 * second)
    await waitFor(() => h.cache.getRun(run.id)?.unprovedExit === null)
    assert.ok(!holding(stderr) && !holding(report))
    assert.equal(await readFile(stderr, 'utf8'), 'auth failed for [key]\n')
    await waitFor(() => released.length > 0)
    assert.deepEqual(released, [`runs-${run.id}`])
    assert.equal((await next.reread(run.id)).status, 'done')
  } finally {
    await h.cleanup()
  }
})

test('a run let go unproved whose process went while no server ran is cleared as the next server starts, and one whose row refuses the write is cleared again at the next check', async () => {
  const h = await harness()
  const { run, pid, launcher } = await unprovedRun(h, 'empty')
  try {
    await letGo(h, launcher, run.id)
    await launcher.close()
    h.launch.alive.delete(pid)
    h.cache.db.exec('CREATE TRIGGER refuse BEFORE UPDATE OF unproved_exit ON runs BEGIN SELECT RAISE(ABORT, \'refused\'); END')
    const next = h.make()
    await next.recover()
    h.time.advance(0)
    await quiet()
    assert.notEqual(h.cache.getRun(run.id)?.unprovedExit, null)
    h.cache.db.exec('DROP TRIGGER refuse')
    h.time.advance(10 * second)
    await waitFor(() => h.cache.getRun(run.id)?.unprovedExit === null)
  } finally {
    await h.cleanup()
  }
})

test('a run let go unproved whose settle the database refuses still waits on its process, and a Stop that then records its ending records that too', async () => {
  const h = await harness()
  const { run, pid, launcher } = await unprovedRun(h, 'empty')
  try {
    h.cache.db.exec('CREATE TRIGGER refuse BEFORE UPDATE OF status ON runs BEGIN SELECT RAISE(ABORT, \'refused\'); END')
    await letGo(h, launcher, run.id)
    assert.deepEqual([h.cache.getRun(run.id)?.status, h.cache.getRun(run.id)?.unprovedExit], ['running', null])
    h.cache.db.exec('DROP TRIGGER refuse')
    assert.equal(launcher.stop(run.id).status, 'stopped')
    assert.equal(h.cache.getRun(run.id)?.unprovedExit?.pid, pid)
    assert.deepEqual(h.launch.kills, [])
    h.launch.alive.delete(pid)
    h.time.advance(10 * second)
    await waitFor(() => h.cache.getRun(run.id)?.unprovedExit === null)
  } finally {
    await h.cleanup()
  }
})

test('a hermes review in tandem let go unproved has its parts\' files cleared of keys once its process is gone, and records no roles before', async () => {
  const key = 'sk-or-v1-INVENTEDinventedinventedinvented0c4f1a'
  const h = await harness()
  try {
    const run = await h.launcher.start(request())
    const child = h.launch.children.at(-1)!
    h.launcher.close()
    h.cache.updateRun(run.id, { args: ['106', '--tandem'] })
    await mkdir(dirname(profileEnvPath(h.home, 'pitview')), { recursive: true })
    await writeFile(profileEnvPath(h.home, 'pitview'), `OPENROUTER_API_KEY=${key}\n`, { mode: 0o600 })
    const role = { role: 'reviewer', slot: 1, attempt: 1, id: 'kimi-code', runner: 'hermes', provider: 'openrouter', model: 'kimi', fallback: false, outcome: 'done' }
    await writeFile(join(child.runDir, 'conductor.json'), JSON.stringify({ schema: 'pit-view/conductor@1', roles: [role] }))
    const part = join(child.runDir, 'reviewers', '1-1', 'stderr.log')
    await mkdir(dirname(part), { recursive: true })
    await writeFile(part, `auth failed for ${key}\n`)
    h.launch.startTimeFailure = 'empty'
    const launcher = h.make()
    await launcher.recover()
    const final = await letGo(h, launcher, run.id)
    assert.equal(noteKind(final.note), 'serverRestarted')
    assert.equal(final.models?.roles[0]?.id, 'sonnet', 'its row keeps the models it was launched with')
    assert.match(await readFile(part, 'utf8'), new RegExp(key))
    h.launch.alive.delete(child.pid)
    h.time.advance(10 * second)
    await waitFor(() => h.cache.getRun(run.id)?.unprovedExit === null)
    assert.equal(await readFile(part, 'utf8'), 'auth failed for [key]\n')
  } finally {
    await h.cleanup()
  }
})

test('a poll whose lookup finds no process because the process has just gone reads it as exited, not as a failed lookup', async () => {
  const h = await harness()
  const { run, pid, launcher } = await recoveredRun(h)
  try {
    h.launch.deps.procs.startTime = async () => {
      h.launch.alive.delete(pid)
      return null
    }
    const settled = launcher.settled(run.id)
    h.time.advance(10 * second)
    assert.equal((await within(settled)).status, 'failed')
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

for (const [kind, watched] of watchedKinds) {
  test(`Stop on a ${kind} run whose pid now has another start time sends no signal, settles it as stopped, and the queue moves`, async () => {
    const h = await harness({ config: { maxConcurrentReviews: 1 } })
    const { run, pid, launcher } = await watched(h)
    try {
      const queued = await launcher.start(request(113, { label: 'Review' }))
      h.launch.startTimes.set(pid, 'a replacement')
      const settled = launcher.settled(run.id)
      assert.equal(launcher.stop(run.id).status, 'running')
      await quiet()
      assert.deepEqual(h.launch.kills, [])
      assert.ok(h.launch.alive.has(pid), 'the replacement is never signaled')
      assert.equal((await within(settled)).status, 'stopped')
      await waitFor(() => h.cache.getRun(queued.id)?.status === 'running')
    } finally {
      launcher.close()
      await h.cleanup()
    }
  })

  test(`a ${kind} run whose pid gets another start time between Stop's SIGTERM and its escalation gets no SIGKILL, and settles as stopped`, async () => {
    const h = await harness()
    const { run, pid, launcher } = await watched(h)
    try {
      h.launch.ignoreTerm.add(pid)
      const settled = launcher.settled(run.id)
      launcher.stop(run.id)
      await waitFor(() => h.launch.kills.length === 1)
      assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }])
      h.launch.startTimes.set(pid, 'a replacement')
      h.time.advance(10 * second)
      assert.equal((await within(settled)).status, 'stopped')
      assert.deepEqual(h.launch.kills.map((sent) => sent.signal), ['SIGTERM'])
      assert.ok(h.launch.alive.has(pid), 'the replacement is never signaled')
    } finally {
      launcher.close()
      await h.cleanup()
    }
  })

  test(`a ${kind} run whose pid gets another start time while its process tree is listed gets no SIGKILL at all`, async () => {
    const h = await harness()
    const { run, pid, launcher } = await watched(h)
    try {
      h.launch.ignoreTerm.add(pid)
      h.launch.processes.push({ pid: 5000, ppid: pid, pgid: 5000 })
      h.launch.alive.add(5000)
      const list = h.launch.deps.procs.list
      h.launch.deps.procs.list = async () => {
        h.launch.startTimes.set(pid, 'a replacement')
        return list()
      }
      const settled = launcher.settled(run.id)
      launcher.stop(run.id)
      await waitFor(() => h.launch.kills.length === 1)
      h.time.advance(10 * second)
      assert.equal((await within(settled)).status, 'stopped')
      assert.deepEqual(h.launch.kills.map((sent) => sent.signal), ['SIGTERM'])
    } finally {
      launcher.close()
      await h.cleanup()
    }
  })

  test(`a ${kind} run whose start time still matches gets SIGTERM, then SIGKILL on every descendant's group, each after its comparison`, async () => {
    const h = await harness()
    const { run, pid, launcher } = await watched(h)
    try {
      h.launch.ignoreTerm.add(pid)
      const asked: number[] = []
      const startTime = h.launch.deps.procs.startTime
      h.launch.deps.procs.startTime = async (asking) => {
        asked.push(asking)
        return startTime(asking)
      }
      h.launch.processes.push({ pid: 5000, ppid: pid, pgid: 5000 })
      h.launch.alive.add(5000)
      const settled = launcher.settled(run.id)
      launcher.stop(run.id)
      await waitFor(() => h.launch.kills.length === 1)
      assert.deepEqual(asked, [pid])
      h.time.advance(10 * second)
      await waitFor(() => h.launch.kills.length === 3)
      assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }, { pid: -5000, signal: 'SIGKILL' }, { pid: -pid, signal: 'SIGKILL' }])
      assert.ok(asked.length >= 2 && asked.every((asking) => asking === pid))
      await quiet()
      // a recovered run has no exit to observe, so the poll finds its end
      h.time.advance(10 * second)
      assert.equal((await within(settled)).status, 'stopped')
    } finally {
      launcher.close()
      await h.cleanup()
    }
  })
}

for (const failure of ['rejects', 'empty'] as const) {
  test(`Stop on a recovered run whose start time lookup ${failure === 'rejects' ? 'rejects' : 'gives nothing for its live pid'} signals nothing until the comparison can be made, at the SIGTERM and at the SIGKILL`, async () => {
    const h = await harness()
    const { run, pid, launcher } = await recoveredRun(h)
    try {
      h.launch.ignoreTerm.add(pid)
      h.launch.startTimeFailure = failure
      const settled = launcher.settled(run.id)
      assert.equal(launcher.stop(run.id).status, 'running')
      await quiet()
      assert.equal(h.launch.kills.length, 0)
      h.time.advance(10 * second)
      await quiet()
      assert.equal(h.launch.kills.length, 0)
      assert.equal(h.cache.getRun(run.id)?.status, 'running')
      // the lookup answers again, and the SIGTERM goes then, with the whole grace period ahead of it
      h.launch.startTimeFailure = null
      h.time.advance(10 * second)
      await waitFor(() => h.launch.kills.length === 1)
      assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }])
      await quiet()
      h.launch.startTimeFailure = failure
      h.time.advance(10 * second)
      await quiet()
      assert.deepEqual(h.launch.kills.map((sent) => sent.signal), ['SIGTERM'])
      h.launch.startTimeFailure = null
      h.time.advance(10 * second)
      await waitFor(() => h.launch.kills.length === 2)
      assert.deepEqual(h.launch.kills.at(-1), { pid: -pid, signal: 'SIGKILL' })
      await quiet()
      h.time.advance(10 * second)
      assert.equal((await within(settled)).status, 'stopped')
    } finally {
      launcher.close()
      await h.cleanup()
    }
  })

  test(`Stop on a launched run whose start time lookup ${failure === 'rejects' ? 'rejects' : 'gives nothing for its live pid'} still signals it: a child whose exit has not been observed holds its pid`, async () => {
    const h = await harness()
    const { run, pid, launcher } = await launchedRun(h)
    try {
      h.launch.ignoreTerm.add(pid)
      h.launch.startTimeFailure = failure
      const settled = launcher.settled(run.id)
      launcher.stop(run.id)
      await waitFor(() => h.launch.kills.length === 1)
      h.time.advance(10 * second)
      assert.equal((await within(settled)).status, 'stopped')
      assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }, { pid: -pid, signal: 'SIGKILL' }])
    } finally {
      launcher.close()
      await h.cleanup()
    }
  })
}

test('with no start time on record for a launched run, Stop signals it from its child handle, as it always has', async () => {
  const h = await harness()
  h.launch.startTimeFailure = 'empty'
  const { run, pid, launcher } = await launchedRun(h)
  try {
    assert.equal(h.cache.getRun(run.id)?.pidStartedAt, null)
    h.launch.startTimeFailure = null
    h.launch.ignoreTerm.add(pid)
    const settled = launcher.settled(run.id)
    launcher.stop(run.id)
    await waitFor(() => h.launch.kills.length === 1)
    h.time.advance(10 * second)
    assert.equal((await within(settled)).status, 'stopped')
    assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }, { pid: -pid, signal: 'SIGKILL' }])
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('Stop while a run settles after its observed exit sends no signal, even when ps cannot say who holds the pid now', async () => {
  const reads = gate()
  const launch = fakeLaunch({ fs: { readOwn: async (path) => {
    if (path.endsWith('result.json')) await reads.wait()
    return systemFs.readOwn(path)
  } } })
  const h = await harness({ launch })
  const { run, child, pid, launcher } = await launchedRun(h)
  try {
    reads.arm()
    child.exit(1)
    await waitFor(() => reads.held() === 1)
    h.launch.alive.add(pid)
    h.launch.startTimeFailure = 'rejects'
    const settled = launcher.settled(run.id)
    launcher.stop(run.id)
    await quiet()
    reads.open(0)
    assert.equal((await within(settled)).status, 'stopped')
    assert.deepEqual(h.launch.kills, [])
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('Stop whose comparison is overtaken by the child\'s observed exit sends no signal', async () => {
  const h = await harness()
  const { run, child, pid, launcher } = await launchedRun(h)
  const lookups = gate()
  const startTime = h.launch.deps.procs.startTime
  h.launch.deps.procs.startTime = async (asking) => {
    await lookups.wait()
    return startTime(asking)
  }
  try {
    lookups.arm()
    const settled = launcher.settled(run.id)
    launcher.stop(run.id)
    await waitFor(() => lookups.held() === 1)
    child.exit(1)
    // whatever the lookup answers now, the run's process has gone
    h.launch.alive.add(pid)
    await quiet()
    lookups.open(0)
    assert.equal((await within(settled)).status, 'stopped')
    assert.deepEqual(h.launch.kills, [])
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

// holds every start time lookup until the test answers it, with no step between the answer and pidHolder reading it: what the test queues right after an answer runs once pidHolder has returned and before its caller resumes
const heldLookups = (h: Harness): ((text: string | null) => void)[] => {
  const answers: ((text: string | null) => void)[] = []
  h.launch.deps.procs.startTime = () => new Promise((resolveLookup) => {
    answers.push(resolveLookup)
  })
  return answers
}

// a run past its SIGTERM with a descendant in a group of its own, so its escalation would send two SIGKILLs
const pastSigterm = async (h: Harness, launcher: Harness['launcher'], id: number, pid: number): Promise<void> => {
  h.launch.ignoreTerm.add(pid)
  h.launch.processes.push({ pid: 5000, ppid: pid, pgid: 5000 })
  h.launch.alive.add(5000)
  launcher.stop(id)
  await waitFor(() => h.launch.kills.length === 1)
  await quiet()
}

test('Stop whose lookup answers that the pid is the run\'s sends no SIGTERM when the child\'s exit runs before Stop resumes, and arms nothing', async () => {
  const h = await harness()
  const { run, child, pid, launcher } = await launchedRun(h)
  const answers = heldLookups(h)
  try {
    const settled = launcher.settled(run.id)
    launcher.stop(run.id)
    await waitFor(() => answers.length === 1)
    answers[0]!(`start-${pid}`)
    child.exit(1)
    assert.equal((await within(settled)).status, 'stopped')
    await quiet()
    assert.deepEqual(h.launch.kills, [])
    assert.equal(h.time.pending(), 0)
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('an escalation whose lookup answers that the pid is the run\'s sends neither SIGKILL when the child\'s exit runs before it resumes', async () => {
  const h = await harness()
  const { run, child, pid, launcher } = await launchedRun(h)
  try {
    const settled = launcher.settled(run.id)
    await pastSigterm(h, launcher, run.id, pid)
    const answers = heldLookups(h)
    h.time.advance(10 * second)
    await waitFor(() => answers.length === 1)
    answers[0]!(`start-${pid}`)
    child.exit(1)
    assert.equal((await within(settled)).status, 'stopped')
    await quiet()
    assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }])
    assert.equal(h.time.pending(), 0)
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('Stop whose lookup answers that the pid is the run\'s sends no SIGTERM when a poll\'s settle runs before Stop resumes', async () => {
  const h = await harness()
  const { run, pid, launcher } = await recoveredRun(h)
  const answers = heldLookups(h)
  try {
    const settled = launcher.settled(run.id)
    launcher.stop(run.id)
    await waitFor(() => answers.length === 1)
    h.time.advance(10 * second)
    await waitFor(() => answers.length === 2)
    // the poll's newer lookup sees the replacement, and its settle runs between Stop's reading of its own older answer and Stop resuming
    answers[1]!('a replacement')
    answers[0]!(`start-${pid}`)
    assert.equal((await within(settled)).status, 'stopped')
    await quiet()
    assert.deepEqual(h.launch.kills, [])
    assert.equal(h.time.pending(), 0)
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('an escalation whose lookup answers that the pid is the run\'s sends neither SIGKILL when a poll\'s settle runs before it resumes', async () => {
  const h = await harness()
  const { run, pid, launcher } = await recoveredRun(h)
  try {
    const settled = launcher.settled(run.id)
    // the poll falls due before the escalation, so each holds a lookup of its own in a known order
    h.time.advance(5 * second)
    await pastSigterm(h, launcher, run.id, pid)
    const answers = heldLookups(h)
    h.time.advance(5 * second)
    await waitFor(() => answers.length === 1)
    h.time.advance(5 * second)
    await waitFor(() => answers.length === 2)
    answers[0]!('a replacement')
    answers[1]!(`start-${pid}`)
    assert.equal((await within(settled)).status, 'stopped')
    await quiet()
    assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }])
    assert.equal(h.time.pending(), 0)
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

for (const [kind, watched] of watchedKinds) {
  test(`a server that closes while Stop's lookup on a ${kind} run is held sends no SIGTERM and arms nothing, and the next server finds the run still running with the Stop not carried over`, async () => {
    const h = await harness()
    const { run, pid, launcher } = await watched(h)
    const answers = heldLookups(h)
    let again: ReturnType<typeof h.make> | null = null
    try {
      launcher.stop(run.id)
      await waitFor(() => answers.length === 1)
      launcher.close()
      answers[0]!(`start-${pid}`)
      await quiet()
      assert.deepEqual(h.launch.kills, [])
      assert.equal(h.time.pending(), 0)
      assert.equal(h.cache.getRun(run.id)?.status, 'running')
      h.launch.deps.procs.startTime = async () => `start-${pid}`
      again = h.make()
      await again.recover()
      assert.equal(h.watched.at(-1), run.id)
      assert.equal(h.cache.getRun(run.id)?.status, 'running')
      assert.deepEqual(h.launch.kills, [])
    } finally {
      again?.close()
      await h.cleanup()
    }
  })

  test(`a server that closes while the escalation's lookup on a ${kind} run is held sends no SIGKILL and arms nothing`, async () => {
    const h = await harness()
    const { run, pid, launcher } = await watched(h)
    try {
      await pastSigterm(h, launcher, run.id, pid)
      const answers = heldLookups(h)
      h.time.advance(10 * second)
      // a recovered run's poll asks too
      await waitFor(() => answers.length === (kind === 'recovered' ? 2 : 1))
      launcher.close()
      for (const answer of answers) answer(`start-${pid}`)
      await quiet()
      assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }])
      assert.equal(h.time.pending(), 0)
      assert.equal(h.cache.getRun(run.id)?.status, 'running')
    } finally {
      await h.cleanup()
    }
  })

  test(`a server that closes while the escalation's process tree listing on a ${kind} run is held sends no SIGKILL, asks nothing more, and arms nothing`, async () => {
    const h = await harness()
    const { run, pid, launcher } = await watched(h)
    try {
      await pastSigterm(h, launcher, run.id, pid)
      const listing = Promise.withResolvers<typeof h.launch.processes>()
      let listAsked = false
      h.launch.deps.procs.list = () => {
        listAsked = true
        return listing.promise
      }
      h.time.advance(10 * second)
      await waitFor(() => listAsked)
      await quiet()
      launcher.close()
      // answered at once, so only the close keeps the SIGKILLs from following the listing
      let asked = 0
      h.launch.deps.procs.startTime = async () => {
        asked += 1
        return `start-${pid}`
      }
      listing.resolve(h.launch.processes)
      await quiet()
      assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }])
      assert.equal(asked, 0)
      assert.equal(h.time.pending(), 0)
      assert.equal(h.cache.getRun(run.id)?.status, 'running')
    } finally {
      await h.cleanup()
    }
  })
}

// the start time text ps prints, which follows the time zone in the environment it is given or else the machine's, and every environment it was given
const zonedPs = (h: Harness) => {
  const machine = { zone: 'America/Chicago' }
  const environments: (Record<string, string> | undefined)[] = []
  const runner: Runner = async (args, options) => {
    environments.push(options?.env)
    return ok(`the start of pid ${args.at(-1)} in ${options?.env?.TZ ?? machine.zone}\n`)
  }
  return { machine, environments, pin: () => {
    h.launch.deps.procs.startTime = procsFrom(runner).startTime
  } }
}

test('every start time lookup pins the time zone and the locale: the launch\'s, a restart\'s, and Stop\'s', async () => {
  const h = await harness()
  const ps = zonedPs(h)
  ps.pin()
  const { run, pid, launcher } = await recoveredRun(h)
  try {
    assert.equal(h.cache.getRun(run.id)?.pidStartedAt, `the start of pid ${pid} in UTC`)
    launcher.stop(run.id)
    await waitFor(() => h.launch.kills.length === 1)
    assert.equal(ps.environments.length, 3)
    for (const env of ps.environments) assert.deepEqual([env?.TZ, env?.LC_ALL], ['UTC', 'C'])
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a change of the machine\'s time zone during a run is no mismatch: Stop still signals it', async () => {
  const h = await harness()
  const ps = zonedPs(h)
  ps.pin()
  const { run, pid, launcher } = await launchedRun(h)
  try {
    ps.machine.zone = 'Asia/Tokyo'
    launcher.stop(run.id)
    await waitFor(() => h.launch.kills.length === 1)
    assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }])
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a start time recorded before the lookup was pinned reads as a mismatch at the next restart: the run settles, its live process is sent nothing and goes on', async () => {
  const h = await harness()
  const ps = zonedPs(h)
  // what the earlier code recorded: the machine's own time zone
  h.launch.deps.procs.startTime = async (pid) => `the start of pid ${pid} in ${ps.machine.zone}`
  const { run, pid } = await launchedRun(h)
  h.launcher.close()
  ps.pin()
  const again = h.make()
  try {
    h.watched.length = 0
    await again.recover()
    assert.deepEqual(h.watched, [])
    assert.deepEqual([h.cache.getRun(run.id)?.status, noteKind(h.cache.getRun(run.id)?.note ?? null)], ['failed', 'serverRestarted'])
    assert.deepEqual(h.launch.kills, [])
    assert.ok(h.launch.alive.has(pid), 'the process is left running')
  } finally {
    again.close()
    await h.cleanup()
  }
})

test('a start time read while the child\'s exit was observed is discarded, so a restart never takes the process that reused its pid for the run', async () => {
  const h = await harness()
  // the run's ending cannot be written, so its row stays running for the restart to find
  const launcher = failingWrites(h, (_id, changes) => changes.status !== undefined)
  const lookups = gate()
  const startTime = h.launch.deps.procs.startTime
  h.launch.deps.procs.startTime = async (asking) => {
    await lookups.wait()
    return startTime(asking)
  }
  let restarted: ReturnType<typeof h.make> | null = null
  try {
    lookups.arm()
    const starting = launcher.start(request())
    await waitFor(() => lookups.held() === 1)
    const child = h.launch.children[0]!
    const id = h.watched[0]!
    const settled = launcher.settled(id)
    child.exit(1)
    await within(settled)
    // another process takes the pid before ps reads it
    h.launch.alive.add(child.pid)
    h.launch.startTimes.set(child.pid, 'a replacement')
    lookups.open(0)
    await within(starting)
    assert.equal(h.cache.getRun(id)?.status, 'running')
    assert.equal(h.cache.getRun(id)?.pidStartedAt, null)
    assert.equal((await requestFile(h, id)).pidStartedAt, null)
    restarted = await restart(h, launcher)
    assert.deepEqual(h.watched, [])
    assert.deepEqual([h.cache.getRun(id)?.status, noteKind(h.cache.getRun(id)?.note ?? null)], ['failed', 'serverRestarted'])
    assert.deepEqual(h.launch.kills, [])
  } finally {
    launcher.close()
    restarted?.close()
    await h.cleanup()
  }
})

test('a start time read after an exit observed by a server that was closing is discarded too, since that settle changes nothing', async () => {
  const h = await harness()
  const lookups = gate()
  const startTime = h.launch.deps.procs.startTime
  h.launch.deps.procs.startTime = async (asking) => {
    await lookups.wait()
    return startTime(asking)
  }
  try {
    lookups.arm()
    const starting = h.launcher.start(request())
    await waitFor(() => lookups.held() === 1)
    const child = h.launch.children[0]!
    const id = h.watched[0]!
    h.launcher.close()
    child.exit(1)
    await quiet()
    h.launch.alive.add(child.pid)
    h.launch.startTimes.set(child.pid, 'a replacement')
    lookups.open(0)
    await within(starting)
    assert.equal(h.cache.getRun(id)?.pidStartedAt, null)
    assert.equal((await requestFile(h, id)).pidStartedAt, null)
  } finally {
    await h.cleanup()
  }
})

test('only the newest runs are kept, and a pruned run\'s folder is deleted with its row', async () => {
  const h = await harness({ keepRuns: 2 })
  try {
    const first = await h.launcher.start(request(106))
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(first.id)
    const second = await h.launcher.start(request(106))
    h.launch.children[1]!.exit(1)
    await h.launcher.settled(second.id)
    const firstDir = join(h.stateDir, 'runs', String(first.id))
    assert.ok((await stat(firstDir)).isDirectory())
    assert.deepEqual(h.launch.removed, [])
    const third = await h.launcher.start(request(106))
    assert.deepEqual(h.launch.removed, [firstDir])
    await assert.rejects(stat(firstDir), /ENOENT/)
    assert.equal(h.cache.getRun(first.id), null)
    assert.deepEqual(h.cache.runsFor(scenario.repo, 106).map((run) => run.id), [third.id, second.id])
  } finally {
    await h.cleanup()
  }
})

test('a run that cannot spawn fails as spawnFailed and frees its PR', async () => {
  const launch = fakeLaunch()
  launch.spawnError = new Error('spawn claude ENOENT')
  const h = await harness({ launch })
  try {
    const run = await h.launcher.start(request())
    assert.deepEqual([run.status, run.note], ['failed', 'spawnFailed: spawn claude ENOENT'])
    // announced as watched before it settled in the same call
    assert.deepEqual(h.watched, [run.id])
    launch.spawnError = null
    assert.equal((await h.launcher.start(request())).status, 'running')
  } finally {
    await h.cleanup()
  }
})

// the cap on concurrent reviews (section 8, Launching runs, Review cap)

test('a review fits while the reviews in flight, less one self-review when the setting allows it, stay within the cap', () => {
  const others = (count: number): ('review' | 'selfReview')[] => Array.from({ length: count }, () => 'review')
  assert.equal(reviewFits([], 'review', 1, false), true)
  assert.equal(reviewFits(others(1), 'review', 2, false), true)
  assert.equal(reviewFits(others(2), 'review', 2, false), false)
  assert.equal(reviewFits(others(2), 'selfReview', 2, false), false)
  // the setting lets one self-review go over the cap, and never a second
  assert.equal(reviewFits(others(2), 'selfReview', 2, true), true)
  assert.equal(reviewFits([...others(2), 'selfReview'], 'selfReview', 2, true), false)
  assert.equal(reviewFits([...others(2), 'selfReview'], 'review', 2, true), false)
  // the one over the cap is a self-review: with one in flight, the cap's own slots still take any review
  assert.equal(reviewFits(['review', 'selfReview'], 'review', 2, true), true)
  assert.equal(reviewFits(['review', 'selfReview'], 'review', 2, false), false)
})

test('at the cap a review is queued, not started, and the queue starts in arrival order as earlier reviews finish', async () => {
  const h = await harness()
  try {
    const first = await h.launcher.start(request(106))
    const second = await h.launcher.start(request(113, { label: 'Review' }))
    const third = await h.launcher.start(request(118, { label: 'Review' }))
    const fourth = await h.launcher.start(request(109, { label: 'Review' }))
    assert.deepEqual([first.status, second.status, third.status, fourth.status], ['running', 'running', 'queued', 'queued'])
    assert.equal(h.launch.children.length, 2)
    // a queued run has its row and is the PR's run in flight, with nothing behind it yet
    assert.deepEqual([third.pid, third.finishedAt, third.resume], [null, null, null])
    assert.deepEqual(h.watched, [first.id, second.id, third.id, fourth.id])
    await assert.rejects(h.launcher.start(request(118, { label: 'Review' })), (error: unknown) => error instanceof LaunchError && error.code === 'busy')
    // the identity and clone checks ran for every start, the queued ones too
    assert.equal(h.gh.calls.filter((call) => call.args[0] === 'api').length, 4)

    // the first finishes a minute on: the earliest queued review starts, in the clone, with a fresh identity check, and its start time is not the time it was queued
    h.time.advance(60_000)
    await h.report(106)
    await h.launch.children[0]!.result(reviewResult())
    h.launch.children[0]!.exit(0)
    await h.launcher.settled(first.id)
    await waitFor(() => h.changes.some((run) => run.id === third.id && run.status === 'running' && run.pid !== null))
    assert.equal(h.launch.children.length, 3)
    assert.equal(h.cache.getRun(third.id)?.status, 'running')
    assert.equal(h.cache.getRun(fourth.id)?.status, 'queued')
    assert.equal(h.launch.children[2]!.request.cwd, join(h.home, 'dev', 'orbit'))
    assert.match(h.launch.children[2]!.writes[0] ?? '', /\/review-pr 118 --emit-json=/)
    // its start time is when it started, not when it was queued
    assert.equal(h.cache.getRun(third.id)?.startedAt, '2026-10-26T14:06:38Z')
    assert.equal(h.gh.calls.filter((call) => call.args[0] === 'api').length, 5)
    assert.deepEqual(h.changes.filter((run) => run.id === third.id).map((run) => run.status).slice(0, 2), ['queued', 'running'])
  } finally {
    await h.cleanup()
  }
})

test('a slot is released however a review ends: failed, stopped, waiting for an answer, or a spawn that fails', async () => {
  const launch = fakeLaunch()
  // the spawn error below hits one start only
  const spawn = launch.deps.spawn
  launch.deps.spawn = (request) => {
    const error = launch.spawnError
    launch.spawnError = null
    if (error !== null) throw error
    return spawn(request)
  }
  const h = await harness({ launch, config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const queued = [113, 118, 109, 107, 108].map((number) => h.launcher.start(request(number, { label: 'Review' })))
    const rows = await Promise.all(queued)
    assert.deepEqual(rows.map((run) => run.status), ['queued', 'queued', 'queued', 'queued', 'queued'])
    assert.equal(h.launch.children.length, 1)

    // a run that fails (no result.json) frees its slot for the next in line
    h.launch.children[0]!.exit(1)
    assert.equal((await h.launcher.settled(running.id)).status, 'failed')
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(rows[0]!.id)?.status, 'running')

    // a stopped run frees it too
    h.launcher.stop(rows[0]!.id)
    assert.equal((await h.launcher.settled(rows[0]!.id)).status, 'stopped')
    await waitFor(() => h.launch.children.length === 3)
    assert.equal(h.cache.getRun(rows[1]!.id)?.status, 'running')

    // a run that stops to ask is no longer in flight, so it frees its slot as well
    await h.launch.children[2]!.result(reviewResult({ status: 'needsInput', reviewed: null, question: 'Post it?', target: { repo: scenario.repo, pr: 118 } }))
    h.launch.children[2]!.exit(0)
    assert.equal((await h.launcher.settled(rows[1]!.id)).status, 'needsInput')
    await waitFor(() => h.launch.children.length === 4)
    assert.equal(h.cache.getRun(rows[2]!.id)?.status, 'running')

    // a queued review whose runner cannot spawn fails at once and hands the slot on, so the queue never wedges
    launch.spawnError = new Error('spawn claude ENOENT')
    h.launch.children[3]!.exit(1)
    await h.launcher.settled(rows[2]!.id)
    await waitFor(() => h.cache.getRun(rows[3]!.id)?.status === 'failed')
    assert.equal(h.cache.getRun(rows[3]!.id)?.note, 'spawnFailed: spawn claude ENOENT')
    await waitFor(() => h.launch.children.length === 5)
    assert.equal(h.cache.getRun(rows[4]!.id)?.status, 'running')
  } finally {
    await h.cleanup()
  }
})

test('a stop asked while a run is still being launched signals it once it is watched, so no process is left holding a slot', async () => {
  const launch = fakeLaunch()
  // the launch waits on its run folder until the test lets it go
  let release: () => void = () => {}
  const held = new Promise<void>((resolveHeld) => {
    release = resolveHeld
  })
  const mkdirRun = launch.deps.fs.mkdir
  launch.deps.fs = { ...launch.deps.fs, mkdir: async (path) => held.then(() => mkdirRun(path)) }
  const h = await harness({ launch, config: { maxConcurrentReviews: 1 } })
  try {
    const starting = h.launcher.start(request(106))
    await waitFor(() => h.watched.length === 1)
    const id = h.watched[0]!
    const queued = await h.launcher.start(request(113, { label: 'Review' }))
    assert.equal(queued.status, 'queued')
    // the run has its row, but no process yet, so nothing watches it
    assert.equal(h.launch.children.length, 0)
    assert.equal(h.launcher.stop(id).status, 'running')
    const settled = h.launcher.settled(id)
    release()
    await starting
    assert.equal((await settled).status, 'stopped')
    assert.deepEqual(h.launch.kills.map((kill) => kill.signal), ['SIGTERM'])
    // its slot went to the next in line
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(queued.id)?.status, 'running')
  } finally {
    await h.cleanup()
  }
})

for (const [command, args] of [['review-pr', ['106']], ['fix-pr', ['106', '--source=local']]] as const) {
  test(`a stop asked while a ${command} run is still being launched ends it stopped when its setup then fails, with nothing spawned, and frees its PR`, async () => {
    const launch = fakeLaunch()
    let stop: () => void = () => {}
    launch.deps.fs = {
      ...launch.deps.fs,
      mkdir: async () => {
        stop()
        throw new Error('invented: ENOSPC')
      },
    }
    const h = await harness({ launch, config: { maxConcurrentReviews: 1 } })
    try {
      stop = () => void h.launcher.stop(h.watched[0]!)
      const run = await h.launcher.start(request(106, { command, args: [...args] }))
      assert.deepEqual([run.status, run.note], ['stopped', null])
      assert.equal(h.cache.getRun(run.id)?.status, 'stopped')
      assert.equal(h.launch.children.length, 0)
      // the PR and its slot are free: the next start is launched, and fails on the same disk with no stop asked
      stop = () => {}
      const next = await h.launcher.start(request(106, { command, args: [...args] }))
      assert.deepEqual([next.status, next.note], ['failed', 'spawnFailed: invented: ENOSPC'])
    } finally {
      await h.cleanup()
    }
  })
}

test('a tandem review counts as one review, and fix and update sessions neither count nor queue', async () => {
  const h = await harness()
  try {
    h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
    h.cache.writePr(scenario.repo, await prOf(102), scenario.defaultBranch)
    const tandem = await h.launcher.start(request(106, { args: ['106', '--tandem'], label: 'Tandem re-review' }))
    const review = await h.launcher.start(request(113, { label: 'Review' }))
    assert.deepEqual([tandem.status, review.status], ['running', 'running'])
    // the cap of two is full with one tandem and one single review
    assert.equal((await h.launcher.start(request(118, { label: 'Review' }))).status, 'queued')
    // a fix session and an update session start beside them, whatever the cap
    const fix = await h.launcher.start(request(101, { command: 'fix-pr', args: ['101'], label: 'Fix session' }))
    const update = await h.launcher.start(updateRequest(scenario.repo, 102, 'a'.repeat(40)))
    assert.deepEqual([fix.status, update.status], ['running', 'running'])
    assert.equal(h.launch.children.length, 4)
    // and their ends free no review slot
    h.launch.children[2]!.exit(1)
    h.launch.children[3]!.exit(1)
    await h.launcher.settled(fix.id)
    await h.launcher.settled(update.id)
    await h.launcher.check()
    assert.equal(h.launch.children.length, 4)
    assert.equal(h.cache.runsFor(scenario.repo, 118)[0]?.status, 'queued')
  } finally {
    await h.cleanup()
  }
})

test('with the setting on, one self-review may run over the cap and never a second; with it off, a self-review queues like any review', async () => {
  const off = await harness()
  try {
    off.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
    await off.launcher.start(request(106))
    await off.launcher.start(request(113, { label: 'Review' }))
    assert.equal((await off.launcher.start(request(101, { args: ['101', '--no-post'], label: 'Self-review' }))).status, 'queued')
    assert.equal(off.launch.children.length, 2)
  } finally {
    await off.cleanup()
  }
  const on = await harness({ config: { selfReviewOverCap: true } })
  try {
    for (const number of [101, 102]) on.cache.writePr(scenario.repo, await prOf(number), scenario.defaultBranch)
    const first = await on.launcher.start(request(106))
    await on.launcher.start(request(113, { label: 'Review' }))
    const over = await on.launcher.start(request(101, { args: ['101', '--no-post'], label: 'Self-review' }))
    assert.equal(over.status, 'running')
    // never more than one over: a second self-review and any other review wait
    const secondSelf = await on.launcher.start(request(102, { args: ['102', '--no-post'], label: 'Self-review' }))
    const other = await on.launcher.start(request(118, { label: 'Review' }))
    assert.deepEqual([secondSelf.status, other.status], ['queued', 'queued'])
    assert.equal(on.launch.children.length, 3)
    // an earlier review finishes: the next in line takes its slot, and the self-review stays the one over
    on.launch.children[0]!.exit(1)
    await on.launcher.settled(first.id)
    await waitFor(() => on.launch.children.length === 4)
    // the spawn count moves before the row is written, so wait for the row
    await waitFor(() => on.cache.getRun(secondSelf.id)?.status === 'running')
    assert.equal(on.cache.getRun(secondSelf.id)?.status, 'running')
    assert.equal(on.cache.getRun(other.id)?.status, 'queued')
  } finally {
    await on.cleanup()
  }
})

test('a queued review can be stopped: it leaves the queue as stopped, never spawns, and frees its PR', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const queued = await h.launcher.start(request(113, { label: 'Review' }))
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    const stopped = h.launcher.stop(queued.id)
    assert.equal(stopped.status, 'stopped')
    assert.notEqual(stopped.finishedAt, null)
    assert.equal(h.launch.kills.length, 0)
    assert.equal((await h.launcher.settled(queued.id)).status, 'stopped')
    assert.throws(() => h.launcher.stop(queued.id), (error: unknown) => error instanceof LaunchError && error.code === 'notRunning')
    // the next in line moves up; the stopped one never starts
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => h.launch.children.length === 2)
    assert.match(h.launch.children[1]!.writes[0] ?? '', /\/review-pr 118 /)
    assert.equal(h.cache.getRun(later.id)?.status, 'running')
    assert.equal(h.cache.getRun(queued.id)?.status, 'stopped')
    // the stopped PR may be started again: it queues behind the one now running
    assert.equal((await h.launcher.start(request(113, { label: 'Review' }))).status, 'queued')
  } finally {
    await h.cleanup()
  }
})

test('a queued review starts only for the repository and viewer it was confirmed for, and only after its identity check passes again', async () => {
  const gh = fakeRunner((args) => args[0] === 'api' ? ok(`${login.current}\n`) : ok('gho_fixture_token\n'))
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh, config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const otherViewer = await h.launcher.start(request(113, { label: 'Review' }))
    // the viewer changes in Settings while it waits: it fails and never starts
    h.settings.current = { ...h.settings.current, viewer: 'someone-else' }
    login.current = 'someone-else'
    h.launcher.drain()
    await waitFor(() => h.cache.getRun(otherViewer.id)?.status === 'failed')
    assert.match(h.cache.getRun(otherViewer.id)?.note ?? '', /^spawnFailed: not started: the viewer is now someone-else, not vera-quill/)
    h.settings.current = { ...h.settings.current, viewer: scenario.viewer }
    login.current = scenario.viewer
    const otherRepo = await h.launcher.start(request(118, { label: 'Review' }))
    h.settings.current = { ...h.settings.current, repo: 'octo-example/other' }
    h.launcher.drain()
    await waitFor(() => h.cache.getRun(otherRepo.id)?.status === 'failed')
    assert.match(h.cache.getRun(otherRepo.id)?.note ?? '', /^spawnFailed: not started: the repository is now octo-example\/other, not octo-example\/orbit/)
    h.settings.current = { ...h.settings.current, repo: scenario.repo }
    // gh switched accounts while it waited: the start is refused as any start is, and nothing spawns
    const mismatch = await h.launcher.start(request(109, { label: 'Review' }))
    login.current = 'someone-else'
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => h.cache.getRun(mismatch.id)?.status === 'failed')
    assert.match(h.cache.getRun(mismatch.id)?.note ?? '', /^spawnFailed: gh is signed in as someone-else, but the viewer is vera-quill/)
    assert.equal(h.launch.children.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('a Claude start of a command that is not installed is refused before any check or row, a Codex start of it is not, and a review queued meanwhile fails when its turn comes if the file went missing while it waited', async () => {
  const missing = { current: new Set(['review-stack']) as ReadonlySet<string> }
  const h = await harness({ config: { maxConcurrentReviews: 1 }, missing })
  try {
    const refusal = 'the Claude command /review-stack is not installed: ~/.claude/commands/review-stack.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew'
    await assert.rejects(h.launcher.start(request(106, { command: 'review-stack', label: 'Review stack' })), (error: unknown) => error instanceof LaunchError && error.code === 'commandMissing' && error.message === refusal)
    await assert.rejects(h.launcher.start(request(106, { command: 'review-stack', label: 'Review stack', runner: 'claude' })), (error: unknown) => error instanceof LaunchError && error.code === 'commandMissing')
    assert.deepEqual(h.cache.runsFor(scenario.repo, 106), [])
    assert.equal(h.gh.calls.length, 0)
    const codex = await h.launcher.start(request(106, { command: 'review-stack', label: 'Review stack', runner: 'codex' }))
    assert.equal(codex.status, 'running')
    // review-pr is installed when this review queues behind it, and gone when its turn comes
    const queued = await h.launcher.start(request(113, { label: 'Review' }))
    assert.equal(queued.status, 'queued')
    missing.current = new Set(['review-pr'])
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(codex.id)
    await waitFor(() => h.cache.getRun(queued.id)?.status === 'failed')
    assert.equal(h.cache.getRun(queued.id)?.note, 'spawnFailed: the Claude command /review-pr is not installed: ~/.claude/commands/review-pr.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew')
    assert.equal(h.launch.children.length, 1)
    // installed again, with no new launcher: the same review starts
    missing.current = new Set()
    assert.equal((await h.launcher.start(request(113, { label: 'Review' }))).status, 'running')
  } finally {
    await h.cleanup()
  }
})

test('a scheduled run whose Claude command is not installed fails at its start with the reason and spawns nothing', async () => {
  const missing = { current: new Set(['review-pr']) as ReadonlySet<string> }
  const h = await harness({ missing })
  try {
    const scheduled = request(106, { args: ['106', '--tandem', '--no-post'], runner: 'claude' })
    // queueing makes no check, so the row waits as any scheduled row does
    const queued = h.launcher.queueScheduled(scheduled, join(h.home, 'dev', 'orbit'), { tick: h.cache.createTick(scenario.repo).id, reason: 'new', headOid: 'f00dfacecafebeefdeadbeef0123456789abcdef', posting: false })
    const started = await h.launcher.startScheduled(queued.id, scheduled, { args: scheduled.args, posting: false }, async () => join(h.home, 'agents', 'worktrees', `run-${queued.id}`))
    assert.deepEqual([started?.status, started?.note], ['failed', 'spawnFailed: the Claude command /review-pr is not installed: ~/.claude/commands/review-pr.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew'])
    assert.equal(h.launch.children.length, 0)
    missing.current = new Set()
    const again = h.launcher.queueScheduled(scheduled, join(h.home, 'dev', 'orbit'), { tick: h.cache.createTick(scenario.repo).id, reason: 'new', headOid: 'f00dfacecafebeefdeadbeef0123456789abcdef', posting: false })
    assert.equal((await h.launcher.startScheduled(again.id, scheduled, { args: scheduled.args, posting: false }, async () => join(h.home, 'agents', 'worktrees', `run-${again.id}`)))?.status, 'running')
  } finally {
    await h.cleanup()
  }
})

test('a queued review whose viewer changes during its dequeue checks fails and never starts, since it stays in the queue a save reads', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const queued = await h.launcher.start(request(113, { label: 'Review' }))
    // the running review ends, and the queued one's account check is held
    accounts.arm()
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => accounts.held() === 1)
    assert.equal(h.cache.getRun(queued.id)?.status, 'queued')
    // the viewer is saved as someone else while that check runs
    h.settings.current = { ...h.settings.current, viewer: 'someone-else' }
    h.launcher.drain()
    await waitFor(() => h.cache.getRun(queued.id)?.status === 'failed')
    assert.match(h.cache.getRun(queued.id)?.note ?? '', /^spawnFailed: not started: the viewer is now someone-else, not vera-quill/)
    accounts.open(0)
    await quiet()
    assert.equal(h.launch.children.length, 1)
    assert.equal(h.cache.getRun(queued.id)?.status, 'failed')
  } finally {
    await h.cleanup()
  }
})

test('a queued review whose repository changes after its checks, while it is being launched, is refused just before its spawn', async () => {
  const launch = fakeLaunch()
  const folders = gate()
  const mkdir = launch.deps.fs.mkdir
  launch.deps.fs = {
    ...launch.deps.fs,
    mkdir: async (path) => {
      await folders.wait()
      await mkdir(path)
    },
  }
  const h = await harness({ launch, config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const queued = await h.launcher.start(request(113, { label: 'Review' }))
    // its checks pass, and its run folder is held
    folders.arm()
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => folders.held() === 1)
    assert.equal(h.cache.getRun(queued.id)?.status, 'running')
    h.settings.current = { ...h.settings.current, repo: 'octo-example/other' }
    h.launcher.drain()
    folders.open(0)
    await waitFor(() => h.cache.getRun(queued.id)?.status === 'failed')
    assert.match(h.cache.getRun(queued.id)?.note ?? '', /^spawnFailed: not started: the repository is now octo-example\/other, not octo-example\/orbit/)
    assert.equal(h.launch.children.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('a cap lowered while a review is prepared keeps it from spawning, new or from the queue: it waits again at the head of the line', async () => {
  const launch = fakeLaunch()
  const folders = gate()
  const mkdir = launch.deps.fs.mkdir
  launch.deps.fs = {
    ...launch.deps.fs,
    mkdir: async (path) => {
      await folders.wait()
      await mkdir(path)
    },
  }
  const h = await harness({ launch })
  try {
    const running = await h.launcher.start(request(106))
    folders.arm()
    const pending = h.launcher.start(request(113, { label: 'Review' }))
    await waitFor(() => folders.held() === 1)
    const row = h.cache.runsFor(scenario.repo, 113, 1)[0]!
    assert.equal(row.status, 'running')
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 1 }
    h.launcher.drain()
    folders.open(0)
    const sent = await within(pending)
    assert.deepEqual([sent.id, sent.status, sent.startedAt], [row.id, 'queued', row.startedAt])
    assert.equal(h.launch.children.length, 1)
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    assert.equal(later.status, 'queued')

    // a saved cap lets it go, its row running, but the cap is saved lower again while its folder is held
    h.time.advance(60_000)
    folders.arm()
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 2 }
    h.launcher.drain()
    await waitFor(() => folders.held() === 2)
    assert.equal(h.cache.getRun(row.id)?.status, 'running')
    assert.notEqual(h.cache.getRun(row.id)?.startedAt, row.startedAt)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 1 }
    h.launcher.drain()
    folders.open(1)
    await waitFor(() => h.cache.getRun(row.id)?.status === 'queued')
    await quiet()
    assert.equal(h.launch.children.length, 1)
    assert.equal(h.cache.getRun(row.id)?.startedAt, row.startedAt)

    // it is still first: it starts when the running review ends, ahead of the one behind it
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => h.launch.children.length === 2)
    assert.match(h.launch.children[1]!.writes[0] ?? '', /\/review-pr 113 /)
    assert.equal(h.cache.getRun(row.id)?.status, 'running')
    assert.equal(h.cache.getRun(later.id)?.status, 'queued')
  } finally {
    await h.cleanup()
  }
})

// the row's models column says what a process was started with, so it is written once the run is about to spawn and holds none for a run that went back to the queue or failed before its spawn
test('a run sent back to the queue by a lowered cap holds no models on its row, and records them once it spawns', async () => {
  const launch = fakeLaunch()
  const folders = gate()
  const mkdir = launch.deps.fs.mkdir
  launch.deps.fs = {
    ...launch.deps.fs,
    mkdir: async (path) => {
      await folders.wait()
      await mkdir(path)
    },
  }
  const h = await harness({ launch })
  try {
    const running = await h.launcher.start(request(106))
    folders.arm()
    const pending = h.launcher.start(request(113, { label: 'Review' }))
    await waitFor(() => folders.held() === 1)
    const row = h.cache.runsFor(scenario.repo, 113, 1)[0]!
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 1 }
    h.launcher.drain()
    folders.open(0)
    assert.equal((await within(pending)).status, 'queued')
    assert.equal(h.cache.getRun(row.id)?.models, null)
    // it starts when the running review ends, and its row records the models then
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(row.id)?.status, 'running')
    assert.equal(h.cache.getRun(row.id)?.models?.roles.length, 1)
    assert.equal(h.cache.getRun(row.id)?.models?.roles[0]?.role, 'reviewer')
  } finally {
    await h.cleanup()
  }
})

test('a run that fails to spawn holds no models on its row', async () => {
  const launch = fakeLaunch()
  launch.spawnError = new Error('spawn claude ENOENT')
  const h = await harness({ launch })
  try {
    const run = await h.launcher.start(request())
    assert.equal(run.status, 'failed')
    assert.equal(h.cache.getRun(run.id)?.models, null)
    launch.spawnError = null
    const next = await h.launcher.start(request())
    assert.equal(next.status, 'running')
    assert.equal(h.cache.getRun(next.id)?.models?.roles[0]?.model, 'sonnet')
  } finally {
    await h.cleanup()
  }
})

test('a self-review the one place over the cap still fits when a cap is lowered during its launch, so it spawns', async () => {
  const launch = fakeLaunch()
  const folders = gate()
  const mkdir = launch.deps.fs.mkdir
  launch.deps.fs = {
    ...launch.deps.fs,
    mkdir: async (path) => {
      await folders.wait()
      await mkdir(path)
    },
  }
  const h = await harness({ launch, config: { selfReviewOverCap: true } })
  try {
    h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
    await h.launcher.start(request(106))
    folders.arm()
    const pending = h.launcher.start(request(101, { args: ['101', '--no-post'], label: 'Self-review' }))
    await waitFor(() => folders.held() === 1)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 1 }
    folders.open(0)
    assert.equal((await within(pending)).status, 'running')
    assert.equal(h.launch.children.length, 2)
  } finally {
    await h.cleanup()
  }
})

test('admission reads the cap as it is once the checks finish: a cap lowered during them queues a new start and puts back a queued one', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login) })
  try {
    const running = await h.launcher.start(request(106))
    // a new start's checks are held while the cap goes from two to one
    accounts.arm()
    const pending = h.launcher.start(request(113, { label: 'Review' }))
    await waitFor(() => accounts.held() === 1)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 1 }
    h.launcher.drain()
    accounts.open(0)
    const queued = await pending
    assert.equal(queued.status, 'queued')
    assert.equal(h.launch.children.length, 1)

    // the cap goes back up and the queued review is let go, but goes down again while its checks run
    accounts.arm()
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 2 }
    h.launcher.drain()
    await waitFor(() => accounts.held() === 2)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 1 }
    h.launcher.drain()
    accounts.open(1)
    await quiet()
    assert.equal(h.cache.getRun(queued.id)?.status, 'queued')
    assert.equal(h.launch.children.length, 1)
    // it is still first in line, and starts when the running review ends
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(queued.id)?.status, 'running')
  } finally {
    await h.cleanup()
  }
})

test('close waits for a launch the queue let go in the background: its writes to request.json after the spawn land before close resolves, and none after', async () => {
  const launch = fakeLaunch()
  const writes = gate()
  const writeOwn = launch.deps.fs.writeOwn
  launch.deps.fs = {
    ...launch.deps.fs,
    writeOwn: async (path, text) => {
      // the write before the spawn, which holds no pid, is let through
      if ((JSON.parse(text) as { pid: unknown }).pid !== null) await writes.wait()
      await writeOwn(path, text)
    },
  }
  const h = await harness({ launch, config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const queued = await h.launcher.start(request(113, { label: 'Review' }))
    assert.equal(queued.status, 'queued')
    // the running review ends, the queue lets the next go, and its first write of the pid is held just after its spawn
    writes.arm()
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => writes.held() === 1)
    assert.equal(h.launch.children.length, 2)
    let done = false
    const closing = h.launcher.close().then(() => {
      done = true
    })
    await quiet()
    assert.equal(done, false)
    writes.open(0)
    await within(closing)
    // both writes ended before close resolved: request.json holds the pid and its start time, and no temp file is left beside it
    const dir = join(h.stateDir, 'runs', String(queued.id))
    const child = h.launch.children[1]!
    assert.deepEqual((await readdir(dir)).filter((name) => name.startsWith('request.json')), ['request.json'])
    const record = JSON.parse(await readFile(join(dir, 'request.json'), 'utf8')) as Record<string, unknown>
    assert.deepEqual([record.pid, record.pidStartedAt], [child.pid, `start-${child.pid}`])
  } finally {
    await h.cleanup()
  }
})

test('a start whose checks end after close makes no row, no folder, and no process', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login) })
  try {
    accounts.arm()
    const pending = h.launcher.start(request(106))
    await waitFor(() => accounts.held() === 1)
    await within(h.launcher.close())
    accounts.open(0)
    await assert.rejects(within(pending), /not started: the server has closed/)
    assert.equal(h.launch.children.length, 0)
    assert.deepEqual(h.cache.runsFor(scenario.repo, 106), [])
    assert.deepEqual(await readdir(join(h.stateDir, 'runs')).catch(() => []), [])
  } finally {
    await h.cleanup()
  }
})

test('a start whose checks end after close behind an earlier start is refused and queues nothing: no row is written for either', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login) })
  try {
    accounts.arm(2)
    const earlier = h.launcher.start(request(113, { label: 'Review' }))
    const later = h.launcher.start(request(118, { label: 'Review' }))
    await waitFor(() => accounts.held() === 2)
    await within(h.launcher.close())
    const changesAtClose = h.changes.length
    // the later start's checks end first, with the earlier still undecided, so it waited and would go to the queue once its turn came
    accounts.open(1)
    await quiet()
    accounts.open(0)
    await assert.rejects(within(earlier), /not started: the server has closed/)
    await assert.rejects(within(later), /not started: the server has closed/)
    assert.deepEqual(h.cache.runsFor(scenario.repo, 113), [])
    assert.deepEqual(h.cache.runsFor(scenario.repo, 118), [])
    assert.equal(h.launch.children.length, 0)
    assert.equal(h.changes.length, changesAtClose)
  } finally {
    await h.cleanup()
  }
})

test('a start whose checks end after close leaves the PR\'s queued auto-review queued: it is not ended as superseded', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login) })
  try {
    const scheduled = request(106, { args: ['106', '--no-post'] })
    const auto = h.launcher.queueScheduled(scheduled, join(h.home, 'dev', 'orbit'), { tick: h.cache.createTick(scenario.repo).id, reason: 'new', headOid: 'abcdef0', posting: false })
    assert.deepEqual([auto.status, auto.origin], ['queued', 'auto'])
    accounts.arm()
    // a manual start of the same PR would replace the queued auto-review once its checks pass
    const pending = h.launcher.start(request(106))
    await waitFor(() => accounts.held() === 1)
    await within(h.launcher.close())
    const changesAtClose = h.changes.length
    accounts.open(0)
    await assert.rejects(within(pending), /not started: the server has closed/)
    const kept = h.cache.getRun(auto.id)
    assert.deepEqual([kept?.status, kept?.note, kept?.finishedAt], ['queued', null, null])
    assert.deepEqual(h.cache.runsFor(scenario.repo, 106).map((run) => run.id), [auto.id])
    assert.equal(h.launch.children.length, 0)
    assert.equal(h.changes.length, changesAtClose)
  } finally {
    await h.cleanup()
  }
})

// the row a recovered run that never had a process settles as at the next server start
const assertRestarted = async (h: Awaited<ReturnType<typeof harness>>, id: number): Promise<void> => {
  await h.make().recover()
  const recovered = h.cache.getRun(id)
  assert.equal(recovered?.status, 'failed')
  assert.match(recovered?.note ?? '', /^serverRestarted/)
}

test('a scheduled start whose worktree is still being made at the close writes nothing once it is made or fails: its row stays running for recovery, and its launch mark is let go', async () => {
  for (const outcome of ['made', 'failed'] as const) {
    const h = await harness()
    try {
      const scheduled = request(106, { args: ['106', '--no-post'] })
      const queued = h.launcher.queueScheduled(scheduled, join(h.home, 'dev', 'orbit'), { tick: h.cache.createTick(scenario.repo).id, reason: 'new', headOid: 'abcdef0', posting: false })
      const worktree = Promise.withResolvers<string>()
      let asked = 0
      const starting = h.launcher.startScheduled(queued.id, scheduled, { args: scheduled.args, posting: false }, () => {
        asked += 1
        return worktree.promise
      })
      await waitFor(() => asked === 1)
      const marked = h.cache.getRun(queued.id)
      assert.equal(marked?.status, 'running', outcome)
      // close does not wait for a worktree, whose making may be waiting on a fetch
      await within(h.launcher.close())
      const changesAtClose = h.changes.length
      if (outcome === 'made') worktree.resolve(join(h.home, 'agents', 'worktrees', `run-${queued.id}`))
      else worktree.reject(new Error('the server is stopping'))
      assert.equal((await within(starting))?.status, 'running', outcome)
      // neither ended as worktreeFailed nor given its worktree: the row is as the close found it
      assert.deepEqual(h.cache.getRun(queued.id), marked, outcome)
      assert.equal(h.changes.length, changesAtClose, outcome)
      assert.equal(h.launch.children.length, 0, outcome)
      // its launch mark is gone, so whoever asks for the run is answered at once with the row as it stands
      assert.equal((await within(h.launcher.settled(queued.id))).status, 'running', outcome)
      await assertRestarted(h, queued.id)
    } finally {
      await h.cleanup()
    }
  }
})

test('a scheduled start whose clone check ends after the close ends nothing: neither a failed check nor a tandem its pair cannot run writes the row, which stays queued', async () => {
  for (const kind of ['cloneFails', 'tandemRefused'] as const) {
    const launch = fakeLaunch(kind === 'cloneFails' ? { remotes: null } : {})
    const clone = gate()
    const git = launch.deps.git
    launch.deps.git = async (args, options) => {
      await clone.wait()
      return git(args, options)
    }
    const h = await harness({ launch })
    try {
      // a tandem primary on any runner but Claude is refused right after the clone check
      const scheduled = kind === 'cloneFails' ? request(106, { args: ['106', '--no-post'] }) : request(106, { args: ['106', '--tandem', '--no-post'], runner: 'codex' })
      const queued = h.launcher.queueScheduled(scheduled, join(h.home, 'dev', 'orbit'), { tick: h.cache.createTick(scenario.repo).id, reason: 'new', headOid: 'abcdef0', posting: false })
      clone.arm()
      let asked = 0
      const starting = h.launcher.startScheduled(queued.id, scheduled, { args: scheduled.args, posting: false }, async () => {
        asked += 1
        return join(h.home, 'agents', 'worktrees', `run-${queued.id}`)
      })
      await waitFor(() => clone.held() === 1)
      await within(h.launcher.close())
      const atClose = h.cache.getRun(queued.id)
      const changesAtClose = h.changes.length
      clone.open(0)
      assert.equal((await within(starting))?.status, 'queued', kind)
      assert.deepEqual(h.cache.getRun(queued.id), atClose, kind)
      assert.deepEqual([atClose?.status, atClose?.note, atClose?.finishedAt], ['queued', null, null], kind)
      assert.equal(h.changes.length, changesAtClose, kind)
      assert.equal(asked, 0, kind)
      assert.equal(h.launch.children.length, 0, kind)
    } finally {
      await h.cleanup()
    }
  }
})

test('a launch still before its spawn at the close spawns nothing: close waits for its local work, and no process, watch, poll timer, or row write follows; its row stays running with no pid for the next start to settle', async () => {
  const launch = fakeLaunch()
  const writes = gate()
  const writeOwn = launch.deps.fs.writeOwn
  launch.deps.fs = {
    ...launch.deps.fs,
    writeOwn: async (path, text) => {
      if (path.endsWith('request.json')) await writes.wait()
      await writeOwn(path, text)
    },
  }
  const h = await harness({ launch })
  try {
    writes.arm()
    const pending = h.launcher.start(request(106))
    // held at its first write of request.json, before the spawn
    await waitFor(() => writes.held() === 1)
    const row = h.cache.runsFor(scenario.repo, 106)[0]!
    assert.deepEqual([row.status, row.pid], ['running', null])
    let done = false
    const closing = h.launcher.close().then(() => {
      done = true
    })
    await quiet()
    assert.equal(done, false)
    const changesAtClose = h.changes.length
    const watchedAtClose = h.watched.length
    const timersAtClose = h.time.pending()
    writes.open(0)
    await within(closing)
    await assert.rejects(within(pending), /not started: the server has closed/)
    assert.equal(h.launch.children.length, 0)
    assert.equal(h.watched.length, watchedAtClose)
    assert.equal(h.time.pending(), timersAtClose)
    assert.equal(h.changes.length, changesAtClose)
    assert.deepEqual(h.cache.getRun(row.id), row)
    await assertRestarted(h, row.id)
  } finally {
    await h.cleanup()
  }
})

test('a file read under way at the close is waited for and writes nothing, and after the close a change in the folder or a poll tick begins no read', async () => {
  const launch = fakeLaunch()
  const reads = gate()
  let readsBegun = 0
  let folderChanged: () => void = () => {}
  let watchClosed = false
  const readFrom = launch.deps.fs.readFrom
  launch.deps.fs = {
    ...launch.deps.fs,
    readFrom: async (path, offset) => {
      readsBegun += 1
      await reads.wait()
      return readFrom(path, offset)
    },
    watch: (_dir, onChange) => {
      folderChanged = onChange
      return {
        close: () => {
          watchClosed = true
        },
      }
    },
  }
  const h = await harness({ launch })
  try {
    const run = await h.launcher.start(request(106))
    await h.launcher.check()
    const child = h.launch.children[0]!
    await child.events(step('review', 'started'))
    reads.arm()
    const reading = h.launcher.check()
    await waitFor(() => reads.held() === 1)
    let done = false
    const closing = h.launcher.close().then(() => {
      done = true
    })
    await quiet()
    // the watch and the poll timer end with the close; the read under way holds the close until it ends
    assert.equal(done, false)
    assert.equal(watchClosed, true)
    assert.equal(h.time.pending(), 0)
    const atClose = h.cache.getRun(run.id)
    const changesAtClose = h.changes.length
    reads.open(0)
    await within(closing)
    await within(reading)
    // the step it read is not written: the next start reads the files again from their start
    assert.equal(atClose?.step, null)
    assert.deepEqual(h.cache.getRun(run.id), atClose)
    const readsAtClose = readsBegun
    folderChanged()
    h.time.advance(60 * second)
    await h.launcher.check()
    await quiet()
    assert.equal(readsBegun, readsAtClose)
    assert.equal(h.changes.length, changesAtClose)
    assert.equal(h.time.pending(), 0)
  } finally {
    await h.cleanup()
  }
})

test('a settle past its read of the run\'s last output at the close finishes, and close waits for it: the run\'s end is on its row before close resolves, and nothing follows', async () => {
  const reads = gate()
  const launch = fakeLaunch({ fs: { readOwn: async (path) => {
    if (path.endsWith('result.json')) await reads.wait()
    return systemFs.readOwn(path)
  } } })
  const h = await harness({ launch })
  try {
    const run = await h.launcher.start(request(106))
    await h.launcher.check()
    reads.arm()
    // the settle has read the run's last output and is held at its read of result.json
    h.launch.children[0]!.exit(1)
    await waitFor(() => reads.held() === 1)
    let done = false
    const closing = h.launcher.close().then(() => {
      done = true
    })
    await quiet()
    assert.equal(done, false)
    assert.equal(h.cache.getRun(run.id)?.status, 'running')
    reads.open(0)
    await within(closing)
    const ended = h.cache.getRun(run.id)
    assert.equal(ended?.status, 'failed')
    assert.notEqual(ended?.finishedAt, null)
    const changesAtClose = h.changes.length
    await quiet()
    assert.deepEqual(h.cache.getRun(run.id), ended)
    assert.equal(h.changes.length, changesAtClose)
    assert.equal(h.time.pending(), 0)
  } finally {
    await h.cleanup()
  }
})

test('a settle the close finds still reading the run\'s last output records nothing: close waits for the read, the row stays running, and the next start settles it', async () => {
  const launch = fakeLaunch()
  const reads = gate()
  const readFrom = launch.deps.fs.readFrom
  launch.deps.fs = {
    ...launch.deps.fs,
    readFrom: async (path, offset) => {
      await reads.wait()
      return readFrom(path, offset)
    },
  }
  const h = await harness({ launch })
  try {
    const run = await h.launcher.start(request(106))
    await h.launcher.check()
    reads.arm()
    // the settle's read of the run's folder, before any judgment, is held
    h.launch.children[0]!.exit(1)
    await waitFor(() => reads.held() === 1)
    const atClose = h.cache.getRun(run.id)
    assert.equal(atClose?.status, 'running')
    let done = false
    const closing = h.launcher.close().then(() => {
      done = true
    })
    await quiet()
    assert.equal(done, false)
    const changesAtClose = h.changes.length
    reads.open(0)
    await within(closing)
    await quiet()
    // the read took in nothing after the close, so no judgment was made and no ending written
    assert.deepEqual(h.cache.getRun(run.id), atClose)
    assert.equal(h.changes.length, changesAtClose)
    assert.equal(h.time.pending(), 0)
    // an exit seen after the close begins no settle either
    await h.launcher.check()
    assert.deepEqual(h.cache.getRun(run.id), atClose)
    await assertRestarted(h, run.id)
  } finally {
    await h.cleanup()
  }
})

test('a cap lowered while two queued reviews make their checks keeps queue order: the earlier starts first, and the later gives its slot back', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    // the cap goes up and both are let go, each holding a slot while its account check is held
    accounts.arm(2)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
    h.launcher.drain()
    await waitFor(() => accounts.held() === 2)
    // the cap comes down to room for one beside the running review, and the earlier one's checks end first
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 2 }
    h.launcher.drain()
    accounts.open(0)
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(earlier.id)?.status, 'running')
    assert.match(h.launch.children[1]!.writes[0] ?? '', /\/review-pr 113 /)
    // the later one's checks end: it no longer fits, and waits in its place
    accounts.open(1)
    await quiet()
    assert.equal(h.cache.getRun(later.id)?.status, 'queued')
    assert.equal(h.launch.children.length, 2)
    // it starts when a slot is free
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => h.launch.children.length === 3)
    assert.equal(h.cache.getRun(later.id)?.status, 'running')
  } finally {
    await h.cleanup()
  }
})

test('a queued review sent back by a lowered cap keeps its place: a slot freed while a later one still makes its checks goes to it first', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    accounts.arm(2)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
    h.launcher.drain()
    await waitFor(() => accounts.held() === 2)
    // the cap goes back to one: the earlier one's checks end and it waits again, while the later one's are still held
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 1 }
    h.launcher.drain()
    accounts.open(0)
    await quiet()
    assert.deepEqual([earlier, later].map((run) => h.cache.getRun(run.id)?.status), ['queued', 'queued'])
    // the running review ends: the slot is the earlier one's, though the later one still holds an attempt
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(earlier.id)?.status, 'running')
    // the later one's checks end behind it, and it waits
    accounts.open(1)
    await quiet()
    assert.equal(h.cache.getRun(later.id)?.status, 'queued')
    assert.equal(h.launch.children.length, 2)
  } finally {
    await h.cleanup()
  }
})

// the PR each spawned runner was asked to review, in the order they were spawned
const startOrder = (h: Awaited<ReturnType<typeof harness>>): number[] => h.launch.children.map((child) => Number(/\/review-pr (\d+) /.exec(child.writes[0] ?? '')?.[1]))

test('a later queued review whose checks end first waits for the earlier one, so queued reviews start in the order they were queued', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    accounts.arm(2)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
    h.launcher.drain()
    await waitFor(() => accounts.held() === 2)
    // the later one's checks end first: both fit, but it waits while the earlier one still makes its checks
    accounts.open(1)
    await quiet()
    assert.equal(h.cache.getRun(later.id)?.status, 'queued')
    assert.equal(h.launch.children.length, 1)
    // the earlier one's checks end: it starts, then the later one
    accounts.open(0)
    await waitFor(() => h.launch.children.length === 3)
    assert.deepEqual(startOrder(h), [106, 113, 118])
    assert.deepEqual([earlier, later].map((run) => h.cache.getRun(run.id)?.status), ['running', 'running'])
  } finally {
    await h.cleanup()
  }
})

test('a later queued review whose checks end first never starts ahead of an earlier one that a lowered cap then leaves room for alone', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    accounts.arm(2)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
    h.launcher.drain()
    await waitFor(() => accounts.held() === 2)
    // the later one's checks end first, while both still fit
    accounts.open(1)
    await quiet()
    assert.equal(h.launch.children.length, 1)
    // the cap comes down to room for one beside the running review, and the earlier one's checks end
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 2 }
    h.launcher.drain()
    accounts.open(0)
    await waitFor(() => h.launch.children.length === 2)
    await quiet()
    assert.deepEqual(startOrder(h), [106, 113])
    assert.deepEqual([earlier, later].map((run) => h.cache.getRun(run.id)?.status), ['running', 'queued'])
    // the later one starts when a slot is free
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => h.launch.children.length === 3)
    assert.deepEqual(startOrder(h), [106, 113, 118])
  } finally {
    await h.cleanup()
  }
})

// strict arrival order: reviews spawn in the order they arrived (section 8 of DESIGN.md, Review cap, Queueing)

// a fake launch that records the most runners alive at once, counted at each spawn, and whose launches wait at the gate on their run folder when the test arms it
const observedLaunch = () => {
  const launch = fakeLaunch()
  const folders = gate()
  const peak = { alive: 0 }
  const spawn = launch.deps.spawn
  launch.deps.spawn = (request) => {
    const child = spawn(request)
    peak.alive = Math.max(peak.alive, launch.alive.size)
    return child
  }
  const mkdirRun = launch.deps.fs.mkdir
  launch.deps.fs = { ...launch.deps.fs, mkdir: async (path) => folders.wait().then(() => mkdirRun(path)) }
  return { launch, folders, peak }
}

const selfRequest = (number: number): StartRequest => request(number, { args: [String(number), '--no-post'], label: 'Self-review' })

test('a new start with room waits behind a queued review still making its checks, and they spawn in the order they arrived', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const { launch, peak } = observedLaunch()
  const h = await harness({ launch, gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    // the cap goes up and the queued review is given a slot, its account check held
    accounts.arm()
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
    h.launcher.drain()
    await waitFor(() => accounts.held() === 1)
    // a new start has room and its own checks pass, but it arrived second
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    await quiet()
    assert.equal(later.status, 'queued')
    assert.deepEqual(startOrder(h), [106])
    accounts.open(0)
    await waitFor(() => h.launch.children.length === 3)
    assert.deepEqual(startOrder(h), [106, 113, 118])
    assert.deepEqual([earlier, later].map((run) => h.cache.getRun(run.id)?.status), ['running', 'running'])
    assert.ok(peak.alive <= 3, `${peak.alive} alive with a cap of 3`)
  } finally {
    await h.cleanup()
  }
})

test('a new start with room waits behind a queued review already out of the queue and still being launched', async () => {
  const { launch, folders, peak } = observedLaunch()
  const h = await harness({ launch, config: { maxConcurrentReviews: 1 } })
  try {
    await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    // the queued review's checks pass, it leaves the queue, and its launch waits on its folder
    folders.arm()
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
    h.launcher.drain()
    await waitFor(() => folders.held() === 1)
    assert.equal(h.cache.getRun(earlier.id)?.status, 'running')
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    await quiet()
    assert.equal(later.status, 'queued')
    assert.deepEqual(startOrder(h), [106])
    folders.open(0)
    await waitFor(() => h.launch.children.length === 3)
    assert.deepEqual(startOrder(h), [106, 113, 118])
    assert.ok(peak.alive <= 3, `${peak.alive} alive with a cap of 3`)
  } finally {
    await h.cleanup()
  }
})

test('a self-review that the overage would let in waits behind an earlier queued review that does not fit', async () => {
  const { launch, peak } = observedLaunch()
  const h = await harness({ launch, config: { maxConcurrentReviews: 1, selfReviewOverCap: true } })
  try {
    h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
    const running = await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    const self = await h.launcher.start(selfRequest(101))
    await quiet()
    assert.deepEqual([earlier.status, self.status], ['queued', 'queued'])
    assert.deepEqual(startOrder(h), [106])
    // the running review ends: the earlier one takes the cap's slot, and the self-review goes over it, in that order
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => h.launch.children.length === 3)
    assert.deepEqual(startOrder(h), [106, 113, 101])
    assert.ok(peak.alive <= 2, `${peak.alive} alive with a cap of 1 and one self-review over it`)
  } finally {
    await h.cleanup()
  }
})

test('switching the overage on never lets a self-review already queued pass an earlier queued review that does not fit', async () => {
  const { launch, peak } = observedLaunch()
  const h = await harness({ launch, config: { maxConcurrentReviews: 1 } })
  try {
    h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
    const running = await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    const self = await h.launcher.start(selfRequest(101))
    assert.deepEqual([earlier.status, self.status], ['queued', 'queued'])
    h.settings.current = { ...h.settings.current, selfReviewOverCap: true }
    h.launcher.drain()
    await quiet()
    assert.deepEqual(startOrder(h), [106])
    assert.deepEqual([earlier, self].map((run) => h.cache.getRun(run.id)?.status), ['queued', 'queued'])
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => h.launch.children.length === 3)
    assert.deepEqual(startOrder(h), [106, 113, 101])
    assert.ok(peak.alive <= 2, `${peak.alive} alive with a cap of 1 and one self-review over it`)
  } finally {
    await h.cleanup()
  }
})

for (const [order, closing] of [['the earlier one\'s checks ending first', [0, 1]], ['the self-review\'s checks ending first', [1, 0]]] as const) {
  test(`a queued review that gives its slot back holds the line: no later self-review passes it, with ${order}`, async () => {
    const accounts = gate()
    const login = { current: scenario.viewer as string }
    const { launch, peak } = observedLaunch()
    const h = await harness({ launch, gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
    try {
      h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
      const running = await h.launcher.start(request(106))
      const earlier = await h.launcher.start(request(113, { label: 'Review' }))
      const self = await h.launcher.start(selfRequest(101))
      // both are given slots, their checks held
      accounts.arm(2)
      h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
      h.launcher.drain()
      await waitFor(() => accounts.held() === 2)
      // the cap comes back down with the overage on: the earlier one no longer fits, and the self-review alone would
      h.settings.current = { ...h.settings.current, maxConcurrentReviews: 1, selfReviewOverCap: true }
      h.launcher.drain()
      for (const index of closing) {
        accounts.open(index)
        await quiet()
      }
      assert.deepEqual(startOrder(h), [106])
      assert.deepEqual([earlier, self].map((run) => h.cache.getRun(run.id)?.status), ['queued', 'queued'])
      h.launch.children[0]!.exit(1)
      await h.launcher.settled(running.id)
      await waitFor(() => h.launch.children.length === 3)
      assert.deepEqual(startOrder(h), [106, 113, 101])
      assert.ok(peak.alive <= 2, `${peak.alive} alive with a cap of 1 and one self-review over it`)
    } finally {
      await h.cleanup()
    }
  })
}

test('a review held behind one that does not fit makes its checks again when its turn comes, so it never starts on checks passed long ago', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
    const running = await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    const self = await h.launcher.start(selfRequest(101))
    accounts.arm(2)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
    h.launcher.drain()
    await waitFor(() => accounts.held() === 2)
    // the self-review's checks pass, then the cap comes down and the earlier one gives its slot back
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 1, selfReviewOverCap: true }
    h.launcher.drain()
    accounts.open(1)
    await quiet()
    accounts.open(0)
    await quiet()
    // gh is switched to another account while they wait, and the earlier one fails its checks when its turn comes
    login.current = 'someone-else'
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => h.cache.getRun(earlier.id)?.status === 'failed')
    await waitFor(() => h.cache.getRun(self.id)?.status === 'failed')
    assert.equal(noteKind(h.cache.getRun(self.id)?.note ?? null), 'spawnFailed')
    assert.equal(h.launch.children.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('a Stop of the queued review holding the line lets the one behind it go, within the cap', async () => {
  const { launch, peak } = observedLaunch()
  const h = await harness({ launch, config: { maxConcurrentReviews: 1, selfReviewOverCap: true } })
  try {
    h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
    await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    const self = await h.launcher.start(selfRequest(101))
    assert.equal(self.status, 'queued')
    h.launcher.stop(earlier.id)
    await waitFor(() => h.launch.children.length === 2)
    assert.deepEqual(startOrder(h), [106, 101])
    assert.ok(peak.alive <= 2, `${peak.alive} alive with a cap of 1 and one self-review over it`)
  } finally {
    await h.cleanup()
  }
})

test('a new start with room waits behind an earlier new start still being launched', async () => {
  const { launch, folders, peak } = observedLaunch()
  const h = await harness({ launch, config: { maxConcurrentReviews: 3 } })
  try {
    folders.arm()
    const earlier = h.launcher.start(request(106))
    await waitFor(() => folders.held() === 1)
    const later = await h.launcher.start(request(113, { label: 'Review' }))
    await quiet()
    assert.equal(later.status, 'queued')
    assert.equal(h.launch.children.length, 0)
    folders.open(0)
    assert.equal((await earlier).status, 'running')
    await waitFor(() => h.launch.children.length === 2)
    assert.deepEqual(startOrder(h), [106, 113])
    assert.ok(peak.alive <= 3, `${peak.alive} alive with a cap of 3`)
  } finally {
    await h.cleanup()
  }
})

test('a queued review waits behind an earlier new start still being launched, even once a slot is free for it', async () => {
  const { launch, folders, peak } = observedLaunch()
  const h = await harness({ launch })
  try {
    const running = await h.launcher.start(request(106))
    folders.arm()
    const earlier = h.launcher.start(request(113, { label: 'Review' }))
    await waitFor(() => folders.held() === 1)
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    assert.equal(later.status, 'queued')
    // the running review ends: there is a slot for the queued one, but the start ahead of it has not spawned yet
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await quiet()
    assert.deepEqual(startOrder(h), [106])
    folders.open(0)
    await earlier
    await waitFor(() => h.launch.children.length === 3)
    assert.deepEqual(startOrder(h), [106, 113, 118])
    assert.ok(peak.alive <= 2, `${peak.alive} alive with a cap of 2`)
  } finally {
    await h.cleanup()
  }
})

test('a new start whose spawn fails hands on to the one that arrived behind it', async () => {
  const { launch, folders } = observedLaunch()
  // the spawn error hits one start only
  const spawn = launch.deps.spawn
  launch.deps.spawn = (request) => {
    const error = launch.spawnError
    launch.spawnError = null
    if (error !== null) throw error
    return spawn(request)
  }
  const h = await harness({ launch, config: { maxConcurrentReviews: 3 } })
  try {
    folders.arm()
    const earlier = h.launcher.start(request(106))
    await waitFor(() => folders.held() === 1)
    const later = await h.launcher.start(request(113, { label: 'Review' }))
    assert.equal(later.status, 'queued')
    h.launch.spawnError = new Error('no such runner')
    folders.open(0)
    assert.equal((await earlier).status, 'failed')
    await waitFor(() => h.launch.children.length === 1)
    assert.deepEqual(startOrder(h), [113])
  } finally {
    await h.cleanup()
  }
})

test('starts decide in the order they arrived, however their checks race: a later one waits for an earlier one still in its checks', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const { launch, peak } = observedLaunch()
  const h = await harness({ launch, gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 3 } })
  try {
    accounts.arm()
    const earlier = h.launcher.start(request(106))
    await waitFor(() => accounts.held() === 1)
    // the later start's checks end first, and nothing spawns, though it has room
    const later = h.launcher.start(request(113, { label: 'Review' }))
    await quiet()
    assert.equal(h.launch.children.length, 0)
    accounts.open(0)
    assert.equal((await earlier).status, 'running')
    await within(later)
    await waitFor(() => h.launch.children.length === 2)
    assert.deepEqual(startOrder(h), [106, 113])
    assert.ok(peak.alive <= 3, `${peak.alive} alive with a cap of 3`)
  } finally {
    await h.cleanup()
  }
})

test('a start refused in its checks is refused at once, whatever is ahead of it, and one behind a start that is refused then starts once its checks pass again', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const { launch, clone } = refusableClone()
  const h = await harness({ launch, gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 3 } })
  try {
    accounts.arm()
    const earlier = h.launcher.start(request(106))
    await waitFor(() => accounts.held() === 1)
    // the middle start is refused while the earlier one still makes its checks
    login.current = 'someone-else'
    await assert.rejects(within(h.launcher.start(request(118, { label: 'Review' }))), (error: unknown) => error instanceof LaunchError && error.code === 'identityMismatch')
    login.current = scenario.viewer
    // and one behind it still waits for the earlier one, the refusal having moved nothing ahead
    const later = h.launcher.start(request(113, { label: 'Review' }))
    await quiet()
    assert.equal(h.launch.children.length, 0)
    // the earlier one is refused too, on its clone with the account unchanged: the later one waited, so it makes its checks again, and then starts
    clone.refuse = 1
    accounts.open(0)
    await assert.rejects(earlier, (error: unknown) => error instanceof LaunchError && error.code === 'notAClone')
    const answer = await within(later)
    await waitFor(() => h.launch.children.length === 1)
    assert.deepEqual(startOrder(h), [113])
    assert.equal(h.cache.getRun(answer.id)?.status, 'running')
  } finally {
    await h.cleanup()
  }
})

// a check made before a wait is stale after it: a start that waited for its turn is let go only on checks made when nothing is ahead of it (section 8 of DESIGN.md, Review cap, Queueing and Leaving the queue)

test('a later start never spawns on checks made before it waited: gh switches accounts while it waits behind an earlier start, which is then refused', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 3 } })
  try {
    accounts.arm()
    const earlier = h.launcher.start(request(106))
    await waitFor(() => accounts.held() === 1)
    // the later start's own checks pass, and it waits for the earlier one to be decided
    const later = h.launcher.start(request(113, { label: 'Review' }))
    await quiet()
    assert.equal(h.launch.children.length, 0)
    login.current = 'someone-else'
    accounts.open(0)
    await assert.rejects(earlier, (error: unknown) => error instanceof LaunchError && error.code === 'identityMismatch')
    const answer = await within(later)
    await quiet()
    assert.equal(h.launch.children.length, 0, 'the later start spawned under an account nobody confirmed')
    const row = h.cache.getRun(answer.id)
    assert.equal(row?.status, 'failed')
    assert.equal(noteKind(row?.note ?? null), 'spawnFailed')
    assert.match(row?.note ?? '', /someone-else/)
  } finally {
    await h.cleanup()
  }
})

test('the same wait with the account unchanged still starts the later start, on one more account check made after the wait', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const { launch, clone } = refusableClone()
  const h = await harness({ launch, gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 3 } })
  try {
    accounts.arm()
    const earlier = h.launcher.start(request(106))
    await waitFor(() => accounts.held() === 1)
    const later = h.launcher.start(request(113, { label: 'Review' }))
    await quiet()
    assert.equal(githubCalls(h.gh).length, 2)
    clone.refuse = 1
    accounts.open(0)
    await assert.rejects(earlier, (error: unknown) => error instanceof LaunchError && error.code === 'notAClone')
    const answer = await within(later)
    await waitFor(() => h.launch.children.length === 1)
    assert.deepEqual(startOrder(h), [113])
    assert.equal(h.cache.getRun(answer.id)?.status, 'running')
    assert.equal(githubCalls(h.gh).length, 3)
  } finally {
    await h.cleanup()
  }
})

test('a start that never waited makes one account check and goes at once: alone, and when the start ahead of it was refused before its own checks ended', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const { launch, clone } = refusableClone()
  const h = await harness({ launch, gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 3 } })
  try {
    const alone = await h.launcher.start(request(109))
    assert.equal(alone.status, 'running')
    assert.equal(githubCalls(h.gh).length, 1)
    accounts.arm(2)
    const earlier = h.launcher.start(request(106))
    await waitFor(() => accounts.held() === 1)
    const later = h.launcher.start(request(113, { label: 'Review' }))
    await waitFor(() => accounts.held() === 2)
    clone.refuse = 1
    accounts.open(0)
    await assert.rejects(earlier, (error: unknown) => error instanceof LaunchError && error.code === 'notAClone')
    // its own checks end with nothing left ahead of it, so it had nothing to wait for
    accounts.open(1)
    assert.equal((await within(later)).status, 'running')
    assert.equal(githubCalls(h.gh).length, 3)
    assert.ok(!h.changes.some((run) => run.status === 'queued'))
  } finally {
    await h.cleanup()
  }
})

test('a self-review the overage would let in never goes over the cap on checks made before it waited behind an earlier start', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1, selfReviewOverCap: true } })
  try {
    h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
    await h.launcher.start(request(106))
    accounts.arm()
    const earlier = h.launcher.start(request(113, { label: 'Review' }))
    await waitFor(() => accounts.held() === 1)
    const self = h.launcher.start(selfRequest(101))
    await quiet()
    login.current = 'someone-else'
    accounts.open(0)
    await assert.rejects(earlier, (error: unknown) => error instanceof LaunchError && error.code === 'identityMismatch')
    const answer = await within(self)
    await quiet()
    assert.deepEqual(startOrder(h), [106], 'the self-review spawned under an account nobody confirmed')
    assert.equal(h.cache.getRun(answer.id)?.status, 'failed')
  } finally {
    await h.cleanup()
  }
})

test('the same wait with the account unchanged lets the self-review go over the cap, once, on one more account check made after the wait', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const { launch, clone } = refusableClone()
  const h = await harness({ launch, gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1, selfReviewOverCap: true } })
  try {
    h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
    await h.launcher.start(request(106))
    accounts.arm()
    const earlier = h.launcher.start(request(113, { label: 'Review' }))
    await waitFor(() => accounts.held() === 1)
    const self = h.launcher.start(selfRequest(101))
    await quiet()
    const before = githubCalls(h.gh).length
    clone.refuse = 1
    accounts.open(0)
    await assert.rejects(earlier, (error: unknown) => error instanceof LaunchError && error.code === 'notAClone')
    const answer = await within(self)
    await waitFor(() => h.launch.children.length === 2)
    assert.deepEqual(startOrder(h), [106, 101])
    assert.equal(h.cache.getRun(answer.id)?.status, 'running')
    assert.equal(githubCalls(h.gh).length, before + 1)
    // the one place over the cap is taken, so the next review waits
    assert.equal((await h.launcher.start(request(118, { label: 'Review' }))).status, 'queued')
    await quiet()
    assert.equal(h.launch.children.length, 2)
  } finally {
    await h.cleanup()
  }
})

test('a new start behind a queued review still in its checks never spawns on checks made before that review was refused', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    accounts.arm()
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
    h.launcher.drain()
    await waitFor(() => accounts.held() === 1)
    // the new start queues behind it, and every check it has made so far passes
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    assert.equal(later.status, 'queued')
    await quiet()
    login.current = 'someone-else'
    accounts.open(0)
    await waitFor(() => h.cache.getRun(earlier.id)?.status === 'failed')
    await quiet()
    assert.deepEqual(startOrder(h), [106], 'the new start spawned under an account nobody confirmed')
    assert.equal(h.cache.getRun(later.id)?.status, 'failed')
  } finally {
    await h.cleanup()
  }
})

test('a queued review whose checks passed behind an earlier one in its checks makes them again when that one is refused, and fails on the account gh uses by then', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    accounts.arm(2)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
    h.launcher.drain()
    await waitFor(() => accounts.held() === 2)
    accounts.open(1)
    await quiet()
    login.current = 'someone-else'
    accounts.open(0)
    await waitFor(() => h.cache.getRun(earlier.id)?.status === 'failed')
    await quiet()
    assert.deepEqual(startOrder(h), [106], 'the later review spawned under an account nobody confirmed')
    assert.equal(h.cache.getRun(later.id)?.status, 'failed')
    assert.equal(noteKind(h.cache.getRun(later.id)?.note ?? null), 'spawnFailed')
  } finally {
    await h.cleanup()
  }
})

test('the same queued wait with the account unchanged still starts the later review, on one more account check made after the wait', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const { launch, clone } = refusableClone()
  const h = await harness({ launch, gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    await h.launcher.start(request(106))
    const earlier = await h.launcher.start(request(113, { label: 'Review' }))
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    const before = githubCalls(h.gh).length
    accounts.arm(2)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
    h.launcher.drain()
    await waitFor(() => accounts.held() === 2)
    accounts.open(1)
    await quiet()
    clone.refuse = 1
    accounts.open(0)
    await waitFor(() => h.launch.children.length === 2)
    assert.deepEqual(startOrder(h), [106, 118])
    assert.equal(h.cache.getRun(earlier.id)?.status, 'failed')
    assert.equal(h.cache.getRun(later.id)?.status, 'running')
    assert.equal(githubCalls(h.gh).length, before + 3)
  } finally {
    await h.cleanup()
  }
})

test('a queued review whose checks passed behind one still being launched makes them again when that launch returns', async () => {
  const login = { current: scenario.viewer as string }
  const { launch, folders } = observedLaunch()
  const h = await harness({ launch, gh: gatedGh(gate(), login), config: { maxConcurrentReviews: 1 } })
  try {
    await h.launcher.start(request(106))
    await h.launcher.start(request(113, { label: 'Review' }))
    const later = await h.launcher.start(request(118, { label: 'Review' }))
    folders.arm()
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 3 }
    h.launcher.drain()
    await waitFor(() => folders.held() === 1)
    await quiet()
    login.current = 'someone-else'
    folders.open(0)
    await waitFor(() => h.launch.children.length >= 2)
    await quiet()
    assert.deepEqual(startOrder(h), [106, 113], 'the later review spawned under an account nobody confirmed')
    assert.equal(h.cache.getRun(later.id)?.status, 'failed')
  } finally {
    await h.cleanup()
  }
})

test('a sole eligible start goes at once: never queued and no second checks, beside running reviews, over the cap, and once a queue has emptied', async () => {
  const { launch, peak } = observedLaunch()
  const h = await harness({ launch, config: { selfReviewOverCap: true } })
  const accountChecks = (): number => h.gh.calls.filter((call) => call.args[0] === 'api').length
  try {
    h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
    const first = await h.launcher.start(request(106))
    assert.deepEqual([first.status, h.launch.children.length, accountChecks()], ['running', 1, 1])
    const second = await h.launcher.start(request(113, { label: 'Review' }))
    assert.deepEqual([second.status, h.launch.children.length, accountChecks()], ['running', 2, 2])
    // the cap is reached and nothing waits, so a self-review goes over it at once
    const over = await h.launcher.start(selfRequest(101))
    assert.deepEqual([over.status, h.launch.children.length, accountChecks()], ['running', 3, 3])
    assert.equal(peak.alive, 3)
    assert.ok(!h.changes.some((run) => run.status === 'queued'))
    // a review that had to wait starts, and once its launch has returned the emptied queue holds no one back
    const waited = await h.launcher.start(request(118, { label: 'Review' }))
    assert.equal(waited.status, 'queued')
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(first.id)
    await waitFor(() => h.launch.children.length === 4)
    await quiet()
    h.launch.children[1]!.exit(1)
    await h.launcher.settled(second.id)
    await quiet()
    assert.equal((await h.launcher.start(request(109, { label: 'Review' }))).status, 'running')
    assert.equal(h.launch.children.length, 5)
    assert.equal(h.changes.filter((run) => run.number === 109 && run.status === 'queued').length, 0)
  } finally {
    await h.cleanup()
  }
})

test('a fix or update session is held by nothing in the line: not a queue, not a launch, and not an earlier start in its checks', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const { launch, folders } = observedLaunch()
  const h = await harness({ launch, gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
    h.cache.writePr(scenario.repo, await prOf(102), scenario.defaultBranch)
    await h.launcher.start(request(106))
    await h.launcher.start(request(113, { label: 'Review' }))
    accounts.arm()
    const held = h.launcher.start(request(118, { label: 'Review' }))
    await waitFor(() => accounts.held() === 1)
    const fix = await within(h.launcher.start(request(101, { command: 'fix-pr', args: ['101'], label: 'Fix session' })))
    assert.equal(fix.status, 'running')
    // nor does a session's own launch hold a review back: its folder wait is its own, and it counts for nothing in the line
    folders.arm()
    const update = h.launcher.start(updateRequest(scenario.repo, 102, 'a'.repeat(40)))
    await waitFor(() => folders.held() === 1)
    accounts.open(0)
    assert.equal((await within(held)).status, 'queued')
    folders.open(0)
    assert.equal((await within(update)).status, 'running')
  } finally {
    await h.cleanup()
  }
})

test('an unexpected failure after a queued review\'s checks fails that review with the error, so it never stays queued, and the queue moves on', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const h = await harness({ gh: gatedGh(accounts, login), config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const broken = await h.launcher.start(request(113, { label: 'Review' }))
    const next = await h.launcher.start(request(118, { label: 'Review' }))
    // the running review ends and the first queued one's account check is held
    accounts.arm()
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    await waitFor(() => accounts.held() === 1)
    // the cache read that decides its fit throws once, after the checks
    const readView = h.cache.readView
    let failures = 1
    h.cache.readView = (repo) => {
      if (failures > 0) {
        failures -= 1
        throw new Error('database is locked')
      }
      return readView(repo)
    }
    const settled = h.launcher.settled(broken.id)
    accounts.open(0)
    const failed = await within(settled)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.note, 'spawnFailed: database is locked')
    // the next in line takes the slot, and the failed one is never tried again
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(next.id)?.status, 'running')
    h.launcher.drain()
    await quiet()
    assert.equal(h.cache.getRun(broken.id)?.status, 'failed')
    assert.equal(h.launch.children.length, 2)
  } finally {
    await h.cleanup()
  }
})

test('an unexpected failure while the queue is read fails only the review it was reading, and the next in line still starts', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const broken = await h.launcher.start(request(113, { label: 'Review' }))
    const next = await h.launcher.start(request(118, { label: 'Review' }))
    // the cache read that decides the first queued review's fit throws once, as the queue is read
    const readView = h.cache.readView
    let failures = 1
    h.cache.readView = (repo) => {
      if (failures > 0) {
        failures -= 1
        throw new Error('database is locked')
      }
      return readView(repo)
    }
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    const failed = await within(h.launcher.settled(broken.id))
    assert.equal(failed.status, 'failed')
    assert.equal(failed.note, 'spawnFailed: database is locked')
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(next.id)?.status, 'running')
  } finally {
    await h.cleanup()
  }
})

// a launcher over a cache whose writes to the runs the test names throw, as an unwritable database's would; the store reads updateRun when the launcher is made
const failingWrites = (h: Awaited<ReturnType<typeof harness>>, fails: (id: number, changes: RunChanges) => boolean) => {
  const updateRun = h.cache.updateRun
  h.cache.updateRun = (id, changes) => {
    if (fails(id, changes)) throw new Error('attempt to write a readonly database')
    return updateRun(id, changes)
  }
  const launcher = h.make()
  h.cache.updateRun = updateRun
  return launcher
}

test('a queued review whose failure cannot be recorded still leaves the queue failed for whoever awaits it, its row left queued for a restart to fail', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let unwritable = 0
  const launcher = failingWrites(h, (id, changes) => id === unwritable && changes.status === 'failed')
  try {
    const running = await launcher.start(request(106))
    const broken = await launcher.start(request(113, { label: 'Review' }))
    const next = await launcher.start(request(118, { label: 'Review' }))
    unwritable = broken.id
    const settled = launcher.settled(broken.id)
    // the cache read that decides its fit throws as the queue is read, and every write of its failure throws too
    const readView = h.cache.readView
    let failures = 1
    h.cache.readView = (repo) => {
      if (failures > 0) {
        failures -= 1
        throw new Error('database is locked')
      }
      return readView(repo)
    }
    h.launch.children[0]!.exit(1)
    await launcher.settled(running.id)
    const failed = await within(settled)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.note, 'spawnFailed: database is locked')
    assert.equal((await within(launcher.settled(broken.id))).status, 'failed')
    // its row says queued, the next in line takes the slot, and it is never tried again
    assert.equal(h.cache.getRun(broken.id)?.status, 'queued')
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(next.id)?.status, 'running')
    launcher.drain()
    await quiet()
    assert.deepEqual(startOrder(h), [106, 118])
    // the next start of the server fails the row as it fails any review still queued
    launcher.close()
    const restarted = h.make()
    await restarted.recover()
    restarted.close()
    assert.equal(h.cache.getRun(broken.id)?.note, 'serverRestarted: it was still queued, so it never started')
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a queued review whose row cannot be marked running fails with the error and never spawns, and the queue moves on', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let unwritable = 0
  // marking it running throws once, and so does the first record of the failure
  const throwsLeft = { running: 1, failed: 1 }
  const launcher = failingWrites(h, (id, changes) => {
    if (id !== unwritable || (changes.status !== 'running' && changes.status !== 'failed')) return false
    if (throwsLeft[changes.status] === 0) return false
    throwsLeft[changes.status] -= 1
    return true
  })
  try {
    const running = await launcher.start(request(106))
    const broken = await launcher.start(request(113, { label: 'Review' }))
    const next = await launcher.start(request(118, { label: 'Review' }))
    unwritable = broken.id
    const settled = launcher.settled(broken.id)
    h.launch.children[0]!.exit(1)
    await launcher.settled(running.id)
    const failed = await within(settled)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.note, 'spawnFailed: attempt to write a readonly database')
    assert.equal(h.cache.getRun(broken.id)?.status, 'failed')
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(next.id)?.status, 'running')
    launcher.drain()
    await quiet()
    assert.deepEqual(startOrder(h), [106, 118])
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

// the writes a launch makes once its process exists: the pid, its start time, and the resume command
const pidWrite = (changes: RunChanges): boolean => 'pid' in changes || 'pidStartedAt' in changes

// a run's request.json as the launcher wrote it
const requestFile = async (h: Awaited<ReturnType<typeof harness>>, id: number): Promise<{ pid: unknown, pidStartedAt: unknown }> =>
  JSON.parse(await readFile(join(h.stateDir, 'runs', String(id), 'request.json'), 'utf8')) as { pid: unknown, pidStartedAt: unknown }

test('a start whose pid cannot be written after its spawn is still watched, counted under the cap, and stoppable, and its end settles it', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let unwritable = true
  const launcher = failingWrites(h, (_id, changes) => unwritable && pidWrite(changes))
  try {
    const run = await within(launcher.start(request(106)))
    unwritable = false
    assert.equal(run.status, 'running')
    assert.equal(h.launch.children.length, 1)
    const pid = h.launch.children[0]!.pid
    // the row has no pid, while request.json has it for a restart to find
    assert.equal(h.cache.getRun(run.id)?.pid, null)
    assert.equal((await requestFile(h, run.id)).pid, pid)
    // it holds the one slot: the next review queues
    const next = await launcher.start(request(113, { label: 'Review' }))
    assert.equal(next.status, 'queued')
    assert.equal(h.launch.children.length, 1)
    // Stop signals its process group from memory, and its end settles it for whoever awaits it
    const settled = launcher.settled(run.id)
    launcher.stop(run.id)
    await waitFor(() => h.launch.kills.length === 1)
    assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }])
    assert.equal((await within(settled)).status, 'stopped')
    assert.equal(h.cache.getRun(run.id)?.status, 'stopped')
    // and its slot goes to the next in line
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(next.id)?.status, 'running')
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a queued review whose pid cannot be written after its spawn keeps its slot until its process ends, so no later review starts over the cap', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let unwritable = 0
  const launcher = failingWrites(h, (id, changes) => id === unwritable && pidWrite(changes))
  try {
    const running = await launcher.start(request(106))
    const broken = await launcher.start(request(113, { label: 'Review' }))
    const next = await launcher.start(request(118, { label: 'Review' }))
    unwritable = broken.id
    h.launch.children[0]!.exit(1)
    await launcher.settled(running.id)
    await waitFor(() => h.launch.children.length >= 2)
    await quiet()
    // the one spawned is watched and counted, so the next in line waits
    assert.equal(h.cache.getRun(broken.id)?.status, 'running')
    assert.equal(h.cache.getRun(next.id)?.status, 'queued')
    assert.equal(h.launch.children.length, 2)
    // its end settles it from its files, wakes whoever awaits it, and hands the slot on
    const settled = launcher.settled(broken.id)
    h.launch.children[1]!.exit(1)
    const ended = await within(settled)
    assert.equal(ended.status, 'failed')
    assert.equal(noteKind(ended.note), 'noResult')
    await waitFor(() => h.launch.children.length === 3)
    assert.deepEqual(startOrder(h), [106, 113, 118])
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

// a launch whose request.json writes that carry a pid throw, as a full disk's would, while the one made before the spawn, with no pid, succeeds; only the first `left.count` of them throw. Every write of it goes through writeOwn
const refusedPidFile = (left = { count: Number.POSITIVE_INFINITY }): FakeLaunch => {
  const launch = fakeLaunch()
  const writeRunFile = launch.deps.fs.writeOwn
  launch.deps.fs = {
    ...launch.deps.fs,
    writeOwn: async (path, text) => {
      if (path.endsWith('request.json') && typeof (JSON.parse(text) as { pid: unknown }).pid === 'number' && left.count > 0) {
        left.count -= 1
        throw new Error('ENOSPC: no space left on device, write')
      }
      return writeRunFile(path, text)
    },
  }
  return launch
}

test('a start whose request.json is refused before its spawn logs the refusal and fails as spawnFailed with nothing spawned, and its PR is free for the next start', async () => {
  const launch = fakeLaunch()
  const { writeOwn } = launch.deps.fs
  let refuses = true
  launch.deps.fs = {
    ...launch.deps.fs,
    writeOwn: async (path, text) => {
      if (refuses && path.endsWith('request.json')) throw new Error('ENOSPC: no space left on device, write')
      await writeOwn(path, text)
    },
  }
  const h = await harness({ launch })
  try {
    const run = await within(h.launcher.start(request(106)))
    assert.deepEqual([run.status, run.note], ['failed', 'spawnFailed: ENOSPC: no space left on device, write'])
    assert.equal(h.cache.getRun(run.id)?.status, 'failed')
    assert.deepEqual(h.launch.children, [])
    assert.deepEqual(h.logged.filter((line) => line.includes('request.json')), [`run ${run.id}: cannot write request.json: ENOSPC: no space left on device, write`])
    refuses = false
    assert.equal((await within(h.launcher.start(request(106)))).status, 'running')
  } finally {
    await h.cleanup()
  }
})

// the server goes away and a new one starts over the same cache and folders, as a restart would
const restart = async (h: Awaited<ReturnType<typeof harness>>, old: ReturnType<typeof h.make>): Promise<ReturnType<typeof h.make>> => {
  old.close()
  const again = h.make()
  h.watched.length = 0
  await again.recover()
  return again
}

test('a start whose pid neither its row nor request.json will take is watched and counted while this server runs, and a restart, with no pid to find, settles it as serverRestarted', async () => {
  const h = await harness({ launch: refusedPidFile(), config: { maxConcurrentReviews: 1 } })
  const launcher = failingWrites(h, (_id, changes) => pidWrite(changes))
  let restarted: ReturnType<typeof h.make> | null = null
  try {
    const run = await within(launcher.start(request(106)))
    const pid = h.launch.children[0]!.pid
    assert.equal(h.cache.getRun(run.id)?.pid, null)
    assert.equal((await requestFile(h, run.id)).pid, null)
    // it holds the one slot while this server runs: the next review queues
    const next = await launcher.start(request(113, { label: 'Review' }))
    assert.equal(next.status, 'queued')
    assert.equal(h.launch.children.length, 1)
    // with no record of its pid, a restart cannot tell the process is the run's, so it settles the row though the process lives on
    restarted = await restart(h, launcher)
    assert.deepEqual(h.watched, [])
    assert.deepEqual([h.cache.getRun(run.id)?.status, h.cache.getRun(run.id)?.note], ['failed', 'serverRestarted'])
    assert.ok(h.launch.alive.has(pid))
  } finally {
    launcher.close()
    restarted?.close()
    await h.cleanup()
  }
})

test('a start whose row refuses its pid is found by a restart from request.json, holds its slot there, and its end settles it', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  const launcher = failingWrites(h, (_id, changes) => pidWrite(changes))
  let restarted: ReturnType<typeof h.make> | null = null
  try {
    const run = await within(launcher.start(request(106)))
    const child = h.launch.children[0]!
    assert.equal(h.cache.getRun(run.id)?.pid, null)
    assert.equal(h.cache.getRun(run.id)?.pidStartedAt, null)
    const file = await requestFile(h, run.id)
    assert.deepEqual([file.pid, file.pidStartedAt], [child.pid, `start-${child.pid}`])
    restarted = await restart(h, launcher)
    assert.deepEqual(h.watched, [run.id])
    assert.equal(h.cache.getRun(run.id)?.status, 'running')
    // its slot is counted after the restart: a new review queues rather than start over the cap
    const next = await restarted.start(request(113, { label: 'Review' }))
    assert.equal(next.status, 'queued')
    assert.equal(h.launch.children.length, 1)
    // its process ends with no handle on it; the liveness check settles it, and the slot goes to the next in line
    const settled = restarted.settled(run.id)
    child.exit(1)
    h.time.advance(10 * second)
    assert.equal((await within(settled)).status, 'failed')
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(next.id)?.status, 'running')
  } finally {
    launcher.close()
    restarted?.close()
    await h.cleanup()
  }
})

test('a start whose request.json refuses its pid is found by a restart from its row', async () => {
  const h = await harness({ launch: refusedPidFile(), config: { maxConcurrentReviews: 1 } })
  let restarted: ReturnType<typeof h.make> | null = null
  try {
    const run = await within(h.launcher.start(request(106)))
    const pid = h.launch.children[0]!.pid
    assert.equal((await requestFile(h, run.id)).pid, null)
    assert.deepEqual([h.cache.getRun(run.id)?.pid, h.cache.getRun(run.id)?.pidStartedAt], [pid, `start-${pid}`])
    restarted = await restart(h, h.launcher)
    assert.deepEqual(h.watched, [run.id])
    const next = await restarted.start(request(113, { label: 'Review' }))
    assert.equal(next.status, 'queued')
  } finally {
    restarted?.close()
    await h.cleanup()
  }
})

// what a run's request.json may hold that is no record: nothing, a record cut short, and JSON that is no object; null is no file at all
const unusableRequests: [string, string | null][] = [['empty', ''], ['cut short', '{\n  "runner": "claude",\n  "pid": 40'], ['not an object', 'null'], ['missing', null]]

const spoilRequest = async (path: string, text: string | null): Promise<void> => text === null ? rm(path) : writeFile(path, text)

for (const [what, text] of unusableRequests) {
  test(`a restart that finds a live run's request.json ${what} watches the run again from the pid and the start time on its row, holding its slot`, async () => {
    const h = await harness({ config: { maxConcurrentReviews: 1 } })
    let restarted: ReturnType<typeof h.make> | null = null
    try {
      const run = await within(h.launcher.start(request(106)))
      const child = h.launch.children[0]!
      assert.deepEqual([h.cache.getRun(run.id)?.pid, h.cache.getRun(run.id)?.pidStartedAt], [child.pid, `start-${child.pid}`])
      await spoilRequest(join(child.runDir, 'request.json'), text)
      restarted = await restart(h, h.launcher)
      assert.deepEqual(h.watched, [run.id])
      assert.equal(h.cache.getRun(run.id)?.status, 'running')
      assert.equal((await restarted.start(request(113, { label: 'Review' }))).status, 'queued')
      const settled = restarted.settled(run.id)
      child.exit(1)
      h.time.advance(10 * second)
      assert.equal((await within(settled)).status, 'failed')
    } finally {
      restarted?.close()
      await h.cleanup()
    }
  })

  test(`a restart that finds a live run's request.json ${what}, with no pid or start time on its row, settles it as serverRestarted, its process neither watched nor signaled, and watches the next run again`, async () => {
    const h = await harness()
    let unrecorded = true
    const launcher = failingWrites(h, (_id, changes) => unrecorded && pidWrite(changes))
    let restarted: ReturnType<typeof h.make> | null = null
    try {
      const run = await within(launcher.start(request(106)))
      unrecorded = false
      const next = await within(launcher.start(request(113, { label: 'Review' })))
      const child = h.launch.children[0]!
      assert.deepEqual([h.cache.getRun(run.id)?.pid, h.cache.getRun(run.id)?.pidStartedAt], [null, null])
      await spoilRequest(join(child.runDir, 'request.json'), text)
      restarted = await restart(h, launcher)
      assert.deepEqual([h.cache.getRun(run.id)?.status, h.cache.getRun(run.id)?.note], ['failed', 'serverRestarted'])
      assert.deepEqual(h.watched, [next.id])
      assert.ok(h.launch.alive.has(child.pid))
      assert.deepEqual(h.launch.kills, [])
    } finally {
      launcher.close()
      restarted?.close()
      await h.cleanup()
    }
  })

  for (const ending of ['its process ends', 'a restart finds its process gone'] as const) {
    test(`a review in tandem whose request.json is ${what} still settles when ${ending}, each role's outcome on its row, and the file is left as it is`, async () => {
      const h = await harness()
      let restarted: ReturnType<typeof h.make> | null = null
      try {
        const run = await within(h.launcher.start(request(106, { args: ['106', '--tandem'], label: 'Tandem re-review', runner: 'claude' })))
        const next = await within(h.launcher.start(request(113, { label: 'Review' })))
        const child = h.launch.children[0]!
        const path = join(child.runDir, 'request.json')
        const role = { role: 'reviewer', slot: 1, attempt: 1, id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet', fallback: false, outcome: 'timedOut' }
        await writeFile(join(child.runDir, 'conductor.json'), JSON.stringify({ schema: 'pit-view/conductor@1', degraded: true, roles: [role] }))
        await spoilRequest(path, text)
        if (ending === 'its process ends') {
          const settled = h.launcher.settled(run.id)
          child.exit(1)
          await within(settled)
        } else {
          h.launch.alive.delete(child.pid)
          restarted = await restart(h, h.launcher)
          // the runs after it in the same recovery are taken up too
          assert.deepEqual(h.watched, [next.id])
        }
        const row = h.cache.getRun(run.id)
        assert.equal(row?.status, 'failed')
        assert.deepEqual(row?.models, { roles: [role], degraded: true })
        assert.equal(await readFile(path, 'utf8').catch(() => null), text)
      } finally {
        restarted?.close()
        await h.cleanup()
      }
    })
  }
}

test('a restart whose cache read of a live review throws still watches it again and counts it against the cap', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let restarted: ReturnType<typeof h.make> | null = null
  try {
    const run = await within(h.launcher.start(request(106)))
    h.launcher.close()
    const readView = h.cache.readView
    let failures = 1
    h.cache.readView = (repo) => {
      if (failures > 0) {
        failures -= 1
        throw new Error('database is locked')
      }
      return readView(repo)
    }
    restarted = h.make()
    await within(restarted.recover())
    assert.equal(failures, 0)
    const next = await restarted.start(request(113, { label: 'Review' }))
    assert.equal(next.status, 'queued')
    assert.equal(h.launch.children.length, 1)
    // its end settles it after the restart, and the slot goes to the next in line
    const settled = restarted.settled(run.id)
    h.launch.children[0]!.exit(1)
    h.time.advance(10 * second)
    assert.equal((await within(settled)).status, 'failed')
    await waitFor(() => h.launch.children.length === 2)
  } finally {
    restarted?.close()
    await h.cleanup()
  }
})

test('a pid the row refuses once is written again with its start time, so a restart finds it though request.json refused it too', async () => {
  const h = await harness({ launch: refusedPidFile(), config: { maxConcurrentReviews: 1 } })
  let refusals = 1
  const launcher = failingWrites(h, (_id, changes) => {
    if (!('pid' in changes) || refusals === 0) return false
    refusals -= 1
    return true
  })
  let restarted: ReturnType<typeof h.make> | null = null
  try {
    const run = await within(launcher.start(request(106)))
    const pid = h.launch.children[0]!.pid
    // request.json refused it, and the row refused it at once after the spawn
    assert.equal((await requestFile(h, run.id)).pid, null)
    assert.equal(refusals, 0)
    assert.deepEqual([h.cache.getRun(run.id)?.pid, h.cache.getRun(run.id)?.pidStartedAt], [pid, `start-${pid}`])
    assert.match(h.cache.getRun(run.id)?.resume ?? '', /claude --resume /)
    restarted = await restart(h, launcher)
    assert.deepEqual(h.watched, [run.id])
  } finally {
    launcher.close()
    restarted?.close()
    await h.cleanup()
  }
})

test('request.json takes the pid as soon as the process exists, and a write of it refused once is made again with the start time, so a restart finds it though the row refused it', async () => {
  const left = { count: 1 }
  const launch = refusedPidFile(left)
  const written: unknown[] = []
  const writeOwnFile = launch.deps.fs.writeOwn
  launch.deps.fs = {
    ...launch.deps.fs,
    writeOwn: async (path, text) => {
      if (path.endsWith('request.json')) written.push((JSON.parse(text) as { pid: unknown }).pid)
      return writeOwnFile(path, text)
    },
  }
  const h = await harness({ launch, config: { maxConcurrentReviews: 1 } })
  const launcher = failingWrites(h, (_id, changes) => pidWrite(changes))
  let restarted: ReturnType<typeof h.make> | null = null
  try {
    const run = await within(launcher.start(request(106)))
    const pid = h.launch.children[0]!.pid
    // before the spawn with no pid, at once after it with the pid, and again with its start time
    assert.deepEqual(written, [null, pid, pid])
    assert.equal(left.count, 0)
    assert.deepEqual([(await requestFile(h, run.id)).pid, (await requestFile(h, run.id)).pidStartedAt], [pid, `start-${pid}`])
    restarted = await restart(h, launcher)
    assert.deepEqual(h.watched, [run.id])
  } finally {
    launcher.close()
    restarted?.close()
    await h.cleanup()
  }
})

test('a stop asked during a launch is carried out on the watched process even when its row cannot be read then, and the start still records its start time', async () => {
  const launch = fakeLaunch()
  let release: () => void = () => {}
  const held = new Promise<void>((resolveHeld) => {
    release = resolveHeld
  })
  const mkdirRun = launch.deps.fs.mkdir
  launch.deps.fs = { ...launch.deps.fs, mkdir: async (path) => held.then(() => mkdirRun(path)) }
  const h = await harness({ launch, config: { maxConcurrentReviews: 1 } })
  const getRun = h.cache.getRun
  let unreadable = false
  h.cache.getRun = (id) => {
    if (unreadable) {
      unreadable = false
      throw new Error('database is locked')
    }
    return getRun(id)
  }
  const launcher = h.make()
  h.cache.getRun = getRun
  try {
    const starting = launcher.start(request(106))
    await waitFor(() => h.watched.length === 1)
    const id = h.watched[0]!
    assert.equal(launcher.stop(id).status, 'running')
    // the next read of the row throws, once
    unreadable = true
    // the runner outlives its SIGTERM, so its start time can still be read
    h.launch.ignoreTerm.add(4001)
    release()
    const run = await within(starting)
    const pid = h.launch.children[0]!.pid
    assert.equal(pid, 4001)
    assert.deepEqual(h.launch.kills, [{ pid: -pid, signal: 'SIGTERM' }])
    assert.equal(run.id, id)
    assert.equal(h.cache.getRun(id)?.pidStartedAt, `start-${pid}`)
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a review whose row cannot be read as it settles still settles for whoever awaits it and frees its slot', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  const getRun = h.cache.getRun
  let unreadable = 0
  h.cache.getRun = (id) => {
    if (id === unreadable) throw new Error('database disk image is malformed')
    return getRun(id)
  }
  const launcher = h.make()
  h.cache.getRun = getRun
  try {
    const running = await launcher.start(request(106))
    const next = await launcher.start(request(113, { label: 'Review' }))
    const settled = launcher.settled(running.id)
    unreadable = running.id
    h.launch.children[0]!.exit(1)
    const ended = await within(settled)
    assert.equal(ended.status, 'failed')
    assert.equal(noteKind(ended.note), 'noResult')
    assert.equal(ended.command, 'review-pr')
    unreadable = 0
    assert.equal(h.cache.getRun(running.id)?.status, 'failed')
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(next.id)?.status, 'running')
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a review whose ending the page cannot be told of still settles for whoever awaits it and frees its slot', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let failing = 0
  const launcher = h.make((run) => {
    if (run.id === failing && run.status !== 'running') throw new Error('the page went away')
  })
  try {
    const running = await launcher.start(request(106))
    const next = await launcher.start(request(113, { label: 'Review' }))
    failing = running.id
    const settled = launcher.settled(running.id)
    h.launch.children[0]!.exit(1)
    assert.equal((await within(settled)).status, 'failed')
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(next.id)?.status, 'running')
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a start that fails before its spawn and cannot record the failure is still given to whoever awaits it as failed, never as the running row', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let unwritable = true
  const launcher = failingWrites(h, (_id, changes) => unwritable && changes.status === 'failed')
  try {
    h.launch.spawnError = new Error('spawn claude ENOENT')
    const run = await within(launcher.start(request(106)))
    h.launch.spawnError = null
    unwritable = false
    assert.equal(run.status, 'failed')
    assert.equal(run.note, 'spawnFailed: spawn claude ENOENT')
    // the row could not be written, so it still reads running, while every wait for the run is given its failure
    assert.equal(h.cache.getRun(run.id)?.status, 'running')
    const settled = await within(launcher.settled(run.id))
    assert.equal(settled.status, 'failed')
    assert.equal(settled.note, 'spawnFailed: spawn claude ENOENT')
    // it holds no slot: another review starts at once
    assert.equal((await launcher.start(request(113, { label: 'Review' }))).status, 'running')
    // the next server start settles the row, since no process stands behind it
    launcher.close()
    const restarted = h.make()
    await restarted.recover()
    restarted.close()
    assert.equal(noteKind(h.cache.getRun(run.id)?.note ?? null), 'serverRestarted')
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a queued review whose launch fails before its spawn and cannot record the failure still wakes whoever awaits it, and the queue moves on', async () => {
  // the run folder of the review the test names cannot be made
  let blocked = ''
  const launch = fakeLaunch({
    fs: {
      mkdir: async (path) => {
        if (blocked !== '' && path.endsWith(blocked)) throw new Error('EACCES: permission denied')
        await mkdir(path, { recursive: true })
      },
    },
  })
  const h = await harness({ launch, config: { maxConcurrentReviews: 1 } })
  let unwritable = 0
  const launcher = failingWrites(h, (id, changes) => id === unwritable && changes.status === 'failed')
  try {
    const running = await launcher.start(request(106))
    const broken = await launcher.start(request(113, { label: 'Review' }))
    const next = await launcher.start(request(118, { label: 'Review' }))
    unwritable = broken.id
    blocked = join('runs', String(broken.id))
    const settled = launcher.settled(broken.id)
    h.launch.children[0]!.exit(1)
    await launcher.settled(running.id)
    const failed = await within(settled)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.note, 'spawnFailed: EACCES: permission denied')
    assert.equal((await within(launcher.settled(broken.id))).status, 'failed')
    // its row was marked running as it left the queue and stays so; the next in line starts
    assert.equal(h.cache.getRun(broken.id)?.status, 'running')
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(next.id)?.status, 'running')
    assert.deepEqual(startOrder(h), [106, 118])
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a review whose end cannot be recorded still settles for whoever awaits it and frees its slot, its row left running for a restart to settle', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let unwritable = 0
  const launcher = failingWrites(h, (id, changes) => id === unwritable && changes.finishedAt !== undefined)
  try {
    const running = await launcher.start(request(106))
    const next = await launcher.start(request(113, { label: 'Review' }))
    unwritable = running.id
    const settled = launcher.settled(running.id)
    h.launch.children[0]!.exit(1)
    const ended = await within(settled)
    assert.equal(ended.status, 'failed')
    assert.equal(noteKind(ended.note), 'noResult')
    assert.equal((await within(launcher.settled(running.id))).status, 'failed')
    // the row still reads running, and the slot is the next review's
    assert.equal(h.cache.getRun(running.id)?.status, 'running')
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(next.id)?.status, 'running')
    // a Stop records the row once the database takes the write
    unwritable = 0
    assert.equal(launcher.stop(running.id).status, 'stopped')
    assert.equal(h.cache.getRun(running.id)?.status, 'stopped')
    assert.equal((await within(launcher.settled(running.id))).status, 'stopped')
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a Stop of a queued review whose write is refused changes nothing: the review stays queued in its place and starts when a slot is free', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let unwritable = 0
  const launcher = failingWrites(h, (id, changes) => id === unwritable && changes.status === 'stopped')
  try {
    const running = await launcher.start(request(106))
    const queued = await launcher.start(request(113, { label: 'Review' }))
    unwritable = queued.id
    assert.throws(() => launcher.stop(queued.id), /readonly database/)
    assert.equal(h.cache.getRun(queued.id)?.status, 'queued')
    h.launch.children[0]!.exit(1)
    await launcher.settled(running.id)
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(queued.id)?.status, 'running')
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a restart that cannot record a queued review\'s failure still watches every live run again, and gives the queued one as failed to whoever awaits it', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    const queued = await h.launcher.start(request(113, { label: 'Review' }))
    h.launcher.close()
    const restarted = failingWrites(h, (id, changes) => id === queued.id && changes.status === 'failed')
    try {
      await within(restarted.recover())
      const failed = await within(restarted.settled(queued.id))
      assert.equal(failed.status, 'failed')
      assert.equal(noteKind(failed.note), 'serverRestarted')
      assert.equal(h.cache.getRun(queued.id)?.status, 'queued')
      // the live run is watched again, so Stop signals it
      const settled = restarted.settled(running.id)
      restarted.stop(running.id)
      await waitFor(() => h.launch.kills.length === 1)
      assert.deepEqual(h.launch.kills, [{ pid: -h.launch.children[0]!.pid, signal: 'SIGTERM' }])
      // a run watched again has no child handle, so its end is found on the timer
      h.time.advance(10 * second)
      assert.equal((await within(settled)).status, 'stopped')
    } finally {
      restarted.close()
    }
  } finally {
    await h.cleanup()
  }
})

test('a start whose pruning fails afterward still answers with its run', async () => {
  const h = await harness()
  const pruneRuns = h.cache.pruneRuns
  h.cache.pruneRuns = () => {
    throw new Error('attempt to write a readonly database')
  }
  const launcher = h.make()
  h.cache.pruneRuns = pruneRuns
  try {
    const run = await within(launcher.start(request(106)))
    assert.equal(run.status, 'running')
    assert.equal(h.launch.children.length, 1)
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a queued review is classed as a self-review when it starts, from the cache then, not when it was queued', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1, selfReviewOverCap: true } })
  try {
    for (const number of [101, 102]) h.cache.writePr(scenario.repo, await prOf(number), scenario.defaultBranch)
    await h.launcher.start(request(106))
    const over = await h.launcher.start(request(101, { args: ['101', '--no-post'], label: 'Self-review' }))
    const queued = await h.launcher.start(request(102, { args: ['102', '--no-post'], label: 'Self-review' }))
    assert.deepEqual([over.status, queued.status], ['running', 'queued'])
    // while it waits, the cache learns #102 is someone else's
    const theirs = await prOf(102)
    h.cache.writePr(scenario.repo, { ...theirs, author: { ...theirs.author!, login: 'someone-else' } }, scenario.defaultBranch)
    // the self-review over the cap ends: the place over it is a self-review's, and #102 is no longer one
    h.launch.children[1]!.exit(1)
    await h.launcher.settled(over.id)
    await quiet()
    assert.equal(h.cache.getRun(queued.id)?.status, 'queued')
    assert.equal(h.launch.children.length, 2)
    // it takes the cap's own slot once that is free
    h.launch.children[0]!.exit(1)
    await waitFor(() => h.launch.children.length === 3)
    assert.equal(h.cache.getRun(queued.id)?.status, 'running')
  } finally {
    await h.cleanup()
  }
})

test('a stop during a queued review\'s dequeue checks ends that attempt and frees its slot, and its late end never frees a newer run\'s', async () => {
  const accounts = gate()
  const login = { current: scenario.viewer as string }
  const launch = fakeLaunch()
  const starts = gate()
  const mkdirRun = launch.deps.fs.mkdir
  launch.deps.fs = {
    ...launch.deps.fs,
    mkdir: async (path) => {
      await starts.wait()
      await mkdirRun(path)
    },
  }
  const h = await harness({ gh: gatedGh(accounts, login), launch })
  try {
    const first = await h.launcher.start(request(106))
    const alongside = await h.launcher.start(request(107, { label: 'Review' }))
    const queued = await h.launcher.start(request(113, { label: 'Review' }))
    // the first ends and the queued review's account check is held; then the second ends too
    accounts.arm()
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(first.id)
    await waitFor(() => accounts.held() === 1)
    h.launch.children[1]!.exit(1)
    await h.launcher.settled(alongside.id)
    const stopped = h.launcher.stop(queued.id)
    assert.equal(stopped.status, 'stopped')
    assert.equal((await h.launcher.settled(queued.id)).status, 'stopped')
    // a new run of the same PR starts and is held before its spawn
    starts.arm()
    const again = h.launcher.start(request(113, { label: 'Review' }))
    await waitFor(() => starts.held() === 1)
    // the stopped attempt's checks end late: they release nothing of the new run's
    accounts.open(0)
    await quiet()
    assert.equal(h.launch.children.length, 2)
    // two more arrive behind it: the new run's slot still counts, so the first of them is given the last slot and makes its checks again, and the second is given none and makes none
    const accountChecks = (): number => h.gh.calls.filter((call) => call.args[0] === 'api').length
    const checksBefore = accountChecks()
    const other = await h.launcher.start(request(118, { label: 'Review' }))
    const beyond = await h.launcher.start(request(109, { label: 'Review' }))
    await quiet()
    assert.deepEqual([other.status, beyond.status], ['queued', 'queued'])
    assert.equal(accountChecks(), checksBefore + 3)
    assert.equal(h.launch.children.length, 2)
    starts.open(0)
    assert.equal((await again).status, 'running')
    await waitFor(() => h.launch.children.length === 4)
    assert.deepEqual(startOrder(h), [106, 107, 113, 118])
    assert.equal(h.cache.getRun(beyond.id)?.status, 'queued')
  } finally {
    await h.cleanup()
  }
})

test('raising the cap starts queued reviews at once, and a restart fails queued reviews as serverRestarted without starting anything', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  try {
    await h.launcher.start(request(106))
    const a = await h.launcher.start(request(113, { label: 'Review' }))
    const b = await h.launcher.start(request(118, { label: 'Review' }))
    const c = await h.launcher.start(request(109, { label: 'Review' }))
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 2 }
    h.launcher.drain()
    await waitFor(() => h.launch.children.length === 2)
    assert.deepEqual([a, b, c].map((run) => h.cache.getRun(run.id)?.status), ['running', 'queued', 'queued'])
    // the server goes away with two reviews still queued
    h.launcher.close()
    const callsBefore = h.gh.calls.length
    const again = h.make()
    await again.recover()
    assert.deepEqual([b, c].map((run) => [h.cache.getRun(run.id)?.status, noteKind(h.cache.getRun(run.id)?.note ?? null)]), [['failed', 'serverRestarted'], ['failed', 'serverRestarted']])
    // nothing started and nothing asked GitHub
    assert.equal(h.launch.children.length, 2)
    assert.equal(h.gh.calls.length, callsBefore)
    again.close()
  } finally {
    await h.cleanup()
  }
})

test('a queued run\'s cell is queued, carries the run, and offers no other start while it waits', async () => {
  const pr = await prOf(106)
  const cell = agentCell(pr, baseConfig(), runRow({ status: 'queued', pid: null, pidStartedAt: null, resume: null }), undefined)
  assert.equal(cell.state, 'queued')
  assert.equal(cell.label, 'Re-review')
  assert.equal(cell.status, 'queued')
  assert.equal(cell.text, null)
  assert.ok(cell.starts.every((option) => option.unavailable === 'a run for #106 is already in flight'))
})

test('a run directory Pit View cannot write is refused before the runner starts, as permissionDenied', async () => {
  let blocked = true
  const launch = fakeLaunch({
    fs: {
      writeFile: async (path, text) => {
        if (blocked && path.endsWith('.write-probe')) throw new Error('EACCES: permission denied')
        await writeFile(path, text)
      },
    },
  })
  const h = await harness({ launch })
  try {
    const run = await h.launcher.start(request())
    assert.equal(run.status, 'failed')
    assert.equal(run.note, `permissionDenied: ~/.local/state/pit-view/runs/${run.id} cannot be written: EACCES: permission denied`)
    // nothing was spawned, and the PR is free once the folder can be written again
    assert.deepEqual(launch.children, [])
    blocked = false
    assert.equal((await h.launcher.start(request())).status, 'running')
  } finally {
    await h.cleanup()
  }
})

test('a run\'s start, steps and settling each patch its row, with consecutive versions', async () => {
  const h = await harness()
  const patches: Patch[] = []
  const poller = createPoller({
    cache: h.cache,
    gh: createGh(h.gh.runner),
    clock: h.time.clock,
    timers: h.time.timers,
    config: () => h.settings.current,
    home: '/nonexistent/pit-view-test-home',
    timeZone: scenario.timeZone,
    emit: (patch) => patches.push(patch),
    pageSize: scenario.pageSize,
  })
  const launcher = h.make((run) => poller.runChanged(run.repo, run.number), () => poller.queueingChanged())
  try {
    poller.refresh('manual')
    await poller.idle()
    const before = (await poller.view()).others.groups.flatMap((group) => group.rows).find((row) => row.number === 106)!
    assert.equal(before.agent?.state, 'idle')
    assert.equal(before.agent?.label, 'Tandem re-review')
    const from = patches.length
    const run = await launcher.start(request())
    await launcher.flushed()
    const child = h.launch.children[0]!
    await child.events(step('resolveBase', 'started', '2026-10-26T14:06:00Z'))
    await launcher.check()
    await launcher.flushed()
    await h.report(106)
    await child.result(reviewResult({ reviewed: { kind: 'commit', sha: (await prOf(106)).headRefOid } }))
    const settled = launcher.settled(run.id)
    child.exit(0)
    await settled
    await launcher.flushed()
    const runPatches = patches.slice(from)
    // the launcher's announcements coalesce per turn, so the number of patches is not the number of changes; the versions stay consecutive
    assert.deepEqual(runPatches.map((patch) => patch.version), runPatches.map((_, index) => from + 1 + index))
    const cells = runPatches.map((patch) => {
      // every run change sends every open row, since it may move the queue answer
      assert.equal(patch.rows.filter((row: OpenRow) => row.number === 106).length, 1)
      assert.equal(patch.tiles, undefined)
      return patch.rows.find((row: OpenRow) => row.number === 106)!.agent!
    })
    const states = cells.map((cell) => [cell.state, cell.step?.name ?? null, cell.text]).filter((cell, index, all) => index === 0 || JSON.stringify(cell) !== JSON.stringify(all[index - 1]))
    assert.deepEqual(states, [
      ['running', null, null], ['running', 'resolveBase', null], ['done', 'resolveBase', 'Changes requested'],
    ])
    assert.equal(cells[0]!.runId, run.id)
    assert.equal(cells.at(-1)!.finishedAt, '2026-10-26T14:05:38Z')
    // a run in another repo sends no rows of its own: the launcher's one announcement does, since it counts against the one cap
    poller.runChanged('octo-example/other', 106)
    assert.equal(patches.length, from + runPatches.length)
  } finally {
    launcher.close()
    poller.stop()
    await h.cleanup()
  }
})

// the fix session (P2.6)

const fixRun = (result: Record<string, unknown> | null, patch: Partial<Run> = {}): Run => runRow({
  number: 101, command: 'fix-pr', args: ['101'], label: 'Fix session', status: (result?.status as Run['status'] | undefined) ?? 'done',
  finishedAt: '2026-10-28T15:00:00Z', result: result as unknown as RunResultJson | null, ...patch,
})

// a finished self-review of an own PR: review-pr with --no-post, whose result names the commit it read
const selfReviewRun = (pr: RawOpenPr, patch: Partial<Run> = {}, result: Record<string, unknown> = {}): Run => runRow({
  id: 30, number: pr.number, command: 'review-pr', args: [String(pr.number), '--no-post'], label: 'Self-review', status: 'done', finishedAt: '2026-10-28T14:00:00Z',
  result: reviewResult({ target: { repo: scenario.repo, pr: pr.number }, reviewed: { kind: 'commit', sha: pr.headRefOid }, posted: null, notPostedReason: 'noPost', ...result }) as unknown as RunResultJson, ...patch,
})

test('a fix start is offered on the viewer\'s own PR when GitHub has a request to act on or a finished self-review for its head has findings, on Claude or Codex and without --no-post; never on others\' or bots\' PRs, and never the default', async () => {
  const config = baseConfig()
  const fixOf = async (number: number, runs: readonly Run[] = [], viewer = config) => startOptions(await prOf(number), viewer, null, false, null, runs).find((option) => option.kind === 'fix')
  // 101 has changes requested: offered with no run at all, and its sources say GitHub is the one
  const remote = await fixOf(101)
  assert.ok(remote !== undefined)
  assert.deepEqual([remote.label, remote.button, remote.command, remote.args, remote.runners, remote.posts.kind, remote.unavailable], ['Fix session', 'Fix requested changes', 'fix-pr', ['101'], ['claude', 'codex'], 'push', null])
  assert.deepEqual(remote.fix, { remote: true, selfReview: null, relevancy: null })
  assert.ok(!remote.args.includes('--no-post'))
  assert.equal(notOffered('fix', await prOf(101), config, null), null)
  assert.equal(remote.posts.text, 'Pushes new commits to fix/webhook-retry on GitHub. It posts no replies or reviews, and stops to ask when a request needs judgment.')
  // 103 is a draft, 104 awaits review, 120 is approved: no request on GitHub and no self-review, so no start
  for (const number of [103, 104, 120]) {
    assert.equal(await fixOf(number), undefined, `#${number}`)
    assert.match(notOffered('fix', await prOf(number), config, null) ?? '', new RegExp(`GitHub shows no request to act on, no finished self-review of its current head has findings, and no relevancy check of its current head wrote a prompt`), `#${number}`)
  }
  // a finished self-review of the current head with findings offers it, drafts and approved PRs included, and names the short SHA
  for (const number of [103, 104, 120]) {
    const pr = await prOf(number)
    const fix = await fixOf(number, [selfReviewRun(pr)])
    assert.deepEqual(fix?.fix, { remote: false, selfReview: { sha: pr.headRefOid.slice(0, 7), findings: 1 }, relevancy: null }, `#${number}`)
    assert.equal(notOffered('fix', pr, config, null, [selfReviewRun(pr)]), null)
  }
  // both sources: the standing change request and the self-review
  const both = await prOf(101)
  assert.deepEqual((await fixOf(101, [selfReviewRun(both)]))?.fix, { remote: true, selfReview: { sha: both.headRefOid.slice(0, 7), findings: 1 }, relevancy: null })
  // a self-review that is not for the head, one with no findings, one that did not finish, one that posted (a review, not a self-review), and a fix run offer nothing; the newest finished self-review alone counts
  const pr = await prOf(104)
  const stale = selfReviewRun(pr, {}, { reviewed: { kind: 'commit', sha: '0123456789abcdef0123456789abcdef01234567' } })
  const clean = selfReviewRun(pr, {}, { findings: [], verdict: 'clean' })
  for (const [name, run] of [
    ['stale', stale], ['clean', clean], ['stopped', selfReviewRun(pr, { status: 'stopped', result: null })], ['failed', selfReviewRun(pr, { status: 'failed' })],
    ['a posted review', selfReviewRun(pr, { args: ['104'] })], ['a fix run', fixRun(fixResult())],
  ] as const) assert.equal(await fixOf(104, [run]), undefined, name)
  // an older self-review with findings does not stand in for a newer one that has none, or one that went stale
  assert.equal(await fixOf(104, [selfReviewRun(pr, { id: 32 }, { reviewed: { kind: 'commit', sha: 'f'.repeat(40) } }), selfReviewRun(pr, { id: 31 })]), undefined)
  assert.equal(await fixOf(104, [{ ...clean, id: 32 }, selfReviewRun(pr, { id: 31 })]), undefined)
  assert.ok(await fixOf(104, [{ ...stale, id: 29 }, selfReviewRun(pr, { id: 31 })]))
  // a short SHA that is a prefix of the head, in any letter case, is the same commit
  assert.ok(await fixOf(104, [selfReviewRun(pr, {}, { reviewed: { kind: 'commit', sha: pr.headRefOid.slice(0, 9).toUpperCase() } })]))
  // a tandem self-review is a self-review
  assert.ok(await fixOf(104, [selfReviewRun(pr, { args: ['104', '--tandem', '--no-post'] })]))
  // others' PRs, Dependabot's and Renovate's, whatever their runs
  for (const number of [113, 106, 111, 114, 115]) {
    assert.equal(await fixOf(number, [selfReviewRun(await prOf(number))]), undefined, `#${number}`)
    assert.match(notOffered('fix', await prOf(number), config, null) ?? '', new RegExp(`only on your own PRs, and #${number} is not yours`))
  }
  // a bot is never the owner, even when the configured viewer names one
  const botViewer = { ...config, viewer: (await prOf(114)).author!.login }
  assert.equal(await fixOf(114, [], botViewer), undefined)
  assert.notEqual(notOffered('fix', await prOf(114), botViewer, null), null)
  // the default stays Self-review, changes requested or not, and the fix comes last; the cell passes the PR's runs through
  const cell = agentCell(await prOf(101), config, undefined, undefined)
  assert.deepEqual([cell.action.kind, cell.action.command, cell.action.args, cell.label], ['selfReview', 'review-pr', ['101', '--tandem', '--no-post'], 'Tandem self-review'])
  assert.deepEqual(cell.starts.map((option) => option.kind), ['tandem', 'default', 'relevancy', 'fix'])
  const ownRun = selfReviewRun(await prOf(104))
  assert.deepEqual(agentCell(await prOf(104), config, ownRun, undefined, null, null, undefined, [ownRun]).starts.map((option) => option.kind), ['tandem', 'default', 'relevancy', 'fix'])
  // the PR's own latest run counts even when the history handed in lacks it
  assert.deepEqual(agentCell(await prOf(104), config, ownRun, undefined).starts.map((option) => option.kind), ['tandem', 'default', 'relevancy', 'fix'])
  assert.deepEqual(agentCell(await prOf(104), config, selfReviewRun(await prOf(104), {}, { findings: [] }), undefined).starts.map((option) => option.kind), ['tandem', 'default', 'relevancy'])
  // while a run is in flight, the fix is as unavailable as the rest
  assert.ok(agentCell(await prOf(101), config, runRow({ number: 101 }), undefined).starts.every((option) => option.unavailable?.includes('in flight')))
})

test('the fix offer reads the latest finished self-review by finish time, not by run id: ties and a missing or unparsable time fall back to the higher id', async () => {
  const pr = await prOf(104)
  const sha = pr.headRefOid.slice(0, 7).toLowerCase()
  const withFindings = (id: number, finishedAt: string | null) => selfReviewRun(pr, { id, finishedAt })
  const clean = (id: number, finishedAt: string | null) => selfReviewRun(pr, { id, finishedAt }, { findings: [], verdict: 'clean' })
  const stale = (id: number, finishedAt: string | null) => selfReviewRun(pr, { id, finishedAt }, { reviewed: { kind: 'commit', sha: 'f'.repeat(40) } })
  const offerOf = (runs: Run[]) => fixOfferOf(pr, runs).selfReview
  const found = { sha, findings: 1 }
  // the lower id finished later and has findings; the higher id finished earlier and is clean or stale
  assert.deepEqual(offerOf([clean(32, '2026-10-28T14:00:00Z'), withFindings(31, '2026-10-28T14:30:00Z')]), found)
  assert.deepEqual(offerOf([withFindings(31, '2026-10-28T14:30:00Z'), stale(32, '2026-10-28T14:00:00Z')]), found)
  // the mirror: the lower id finished later and is clean or stale; the higher id finished earlier with findings
  assert.equal(offerOf([withFindings(32, '2026-10-28T14:00:00Z'), clean(31, '2026-10-28T14:30:00Z')]), null)
  assert.equal(offerOf([stale(31, '2026-10-28T14:30:00Z'), withFindings(32, '2026-10-28T14:00:00Z')]), null)
  // the times compare as instants, not strings: the same moment in another offset, and a later one written with a different offset
  assert.deepEqual(offerOf([clean(32, '2026-10-28T14:00:00Z'), withFindings(31, '2026-10-28T15:30:00+01:00')]), found)
  assert.equal(offerOf([withFindings(32, '2026-10-28T09:00:00-05:00'), clean(31, '2026-10-28T14:30:00Z')]), null)
  // equal finish times fall back to the higher id
  assert.deepEqual(offerOf([clean(31, '2026-10-28T14:00:00Z'), withFindings(32, '2026-10-28T14:00:00Z')]), found)
  assert.equal(offerOf([withFindings(31, '2026-10-28T14:00:00Z'), clean(32, '2026-10-28T14:00:00Z')]), null)
  // a missing or unparsable time loses to a valid one, whatever the ids, and never throws
  for (const bad of [null, 'not a time', '']) {
    assert.deepEqual(offerOf([clean(32, bad), withFindings(31, '2026-10-28T14:00:00Z')]), found, String(bad))
    assert.equal(offerOf([withFindings(32, bad), clean(31, '2026-10-28T14:00:00Z')]), null, String(bad))
  }
  // two runs with no usable time fall back to the higher id
  assert.deepEqual(offerOf([clean(31, null), withFindings(32, 'nope')]), found)
  assert.equal(offerOf([withFindings(31, null), clean(32, 'nope')]), null)
})

test('GitHub\'s own review decision of changes requested offers the fix start even when no review in the cached list stands', async () => {
  const config = baseConfig()
  const pr = await prOf(104)
  const decided = (reviewDecision: RawOpenPr['reviewDecision']): RawOpenPr => ({ ...pr, reviewDecision, latestReviews: { nodes: [] }, latestOpinionatedReviews: { nodes: [] } })
  assert.deepEqual(fixOfferOf(decided('CHANGES_REQUESTED'), []), { remote: true, selfReview: null, relevancy: null })
  assert.equal(notOffered('fix', decided('CHANGES_REQUESTED'), config, null), null)
  for (const decision of ['APPROVED', 'REVIEW_REQUIRED', null] as const) assert.deepEqual(fixOfferOf(decided(decision), []), { remote: false, selfReview: null, relevancy: null }, String(decision))
})

const fixParsed = (patch: Record<string, unknown> = {}) => parseResult(JSON.stringify(fixResult(patch)))

const nothingToFix = (): Record<string, unknown> => fixResult({
  requests: [fixRequest({ triage: 'noChange', outcome: 'notFixed', commits: [] })], checks: [], pushed: null, notPushedReason: 'nothingToFix',
})

const askedFirst = (): Record<string, unknown> => fixResult({
  status: 'needsInput', requests: [fixRequest({ triage: 'needsJudgment', outcome: 'awaitingAnswer', commits: [] })], checks: [], pushed: null,
  notPushedReason: 'awaitingAnswer', report: null, question: 'Either retry with jitter or cap the attempts: which?',
})

const refusedPush = (): Record<string, unknown> => fixResult({
  status: 'failed', pushed: null, notPushedReason: 'pushFailed', worktree: '~/agents/worktrees/orbit-fix-101-20261028T150000',
  error: '! [rejected] HEAD -> fix/webhook-retry (non-fast-forward)',
})

test('a fix result is checked against pit-crew/fix-result@1: done with pushes, nothing to fix, a stop with no report, a refused push', () => {
  for (const [name, value] of [['pushed', fixResult()], ['nothing to fix', nothingToFix()], ['needsInput', askedFirst()], ['pushFailed', refusedPush()]] as const) {
    const parsed = parseResult(JSON.stringify(value))
    assert.equal(parsed.ok, true, `${name}: ${parsed.ok ? '' : parsed.error}`)
  }
  // a stop after the checks failed keeps its commits unpushed in a worktree; discarding them later ends done with that reason
  const checksFailed = { status: 'needsInput', pushed: null, notPushedReason: 'checksFailed', checks: [{ name: 'pnpm test', result: 'failed' }], worktree: '~/agents/worktrees/orbit-fix-101-x', question: 'Push anyway, hand off, or discard?' }
  assert.equal(fixParsed(checksFailed).ok, true)
  assert.equal(fixParsed({ ...checksFailed, status: 'done', question: null }).ok, true)
  // a run that failed before it read anything
  assert.equal(fixParsed({ status: 'failed', target: null, head: null, requests: [], checks: [], pushed: null, notPushedReason: null, report: null, error: 'this PR is not yours' }).ok, true)
  // uppercase hex is still a full SHA
  assert.equal(fixParsed({ head: { sha: fixHead.toUpperCase() } }).ok, true)
})

test('a fix result that breaks its schema is no result: a missing field, a bad enum, a short SHA, a URL that is not http or https', () => {
  const short = fixHead.slice(0, 7)
  const refusals: [Record<string, unknown>, RegExp][] = [
    [(({ worktree: _worktree, ...rest }) => rest)(fixResult()), /worktree is missing/],
    [(({ requests: _requests, ...rest }) => rest)(fixResult()), /requests is missing/],
    [fixResult({ command: 'review-pr' }), /command must be fix-pr/],
    [fixResult({ status: 'pushed' }), /status must be/],
    [fixResult({ status: 'needsInput', question: null }), /must carry its question/],
    [fixResult({ status: 'failed', error: '' }), /must carry its error/],
    [fixResult({ notPushedReason: 'tooBig', pushed: null }), /notPushedReason must be/],
    [fixResult({ requests: [fixRequest({ triage: 'easy' })] }), /requests\[0\]\.triage/],
    [fixResult({ requests: [fixRequest({ outcome: 'done' })] }), /requests\[0\]\.outcome/],
    [fixResult({ requests: [fixRequest({ kind: 'comment' })] }), /requests\[0\]\.kind/],
    [fixResult({ requests: [fixRequest(), fixRequest({ outdated: 'yes' })] }), /requests\[1\]\.outdated/],
    [fixResult({ requests: [fixRequest({ line: 0 })] }), /requests\[0\]\.line/],
    [fixResult({ checks: [{ name: 'pnpm test', result: 'skipped' }] }), /checks must be/],
    [fixResult({ target: { repo: 'octo-example/orbit', pr: '101', branch: 'fix/webhook-retry' } }), /target must be/],
    [fixResult({ head: { sha: short } }), /head must be null or \{ sha \} with a full 40-character SHA/],
    [fixResult({ head: { sha: `${fixHead}0` } }), /head must be/],
    [fixResult({ head: { sha: fixHead.replace(/a/g, 'g') } }), /head must be/],
    [fixResult({ requests: [fixRequest({ commits: [short] })] }), /requests\[0\]\.commits must be a list of full SHAs/],
    [fixResult({ pushed: { branch: 'fix/webhook-retry', head: short, commits: [{ sha: fixPushedHead, subject: 'x' }] } }), /pushed must be/],
    [fixResult({ pushed: { branch: 'fix/webhook-retry', head: fixPushedHead, commits: [{ sha: short, subject: 'x' }] } }), /pushed must be/],
    [fixResult({ pushed: { branch: 'fix/webhook-retry', head: fixPushedHead, commits: [] } }), /at least one commit/],
    [fixResult({ notPushedReason: 'checksFailed' }), /notPushedReason must be null when pushed/],
  ]
  for (const url of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' https://example.test/x', 'data:text/html,x', '/pull/101#discussion_r1', '', null]) {
    refusals.push([fixResult({ requests: [fixRequest({ url })] }), /requests\[0\]\.url must be an absolute http or https url/])
  }
  for (const [value, pattern] of refusals) {
    const parsed = parseResult(JSON.stringify(value))
    assert.equal(parsed.ok, false, String(pattern))
    assert.match(parsed.ok ? '' : parsed.error, pattern)
  }
  // through the settle path, an invalid fix result fails the run as noResult
  const settled = judge({ stopped: false, restarted: false, exit: { code: 0, signal: null, error: null }, reportExists: true, denials: [], lastEvent: null, parsed: fixParsed({ requests: [fixRequest({ url: 'javascript:alert(1)' })] }) })
  assert.deepEqual([settled.status, settled.result], ['failed', null])
  assert.match(settled.note ?? '', /^noResult: result.json: requests\[0\]\.url/)
})

test('a fix run settles from its result: done needs its report on disk, a stop before touching code needs none, a refused push fails with git\'s error', () => {
  const base = { stopped: false, restarted: false, exit: { code: 0, signal: null, error: null }, denials: [], lastEvent: null }
  assert.equal(judge({ ...base, reportExists: true, parsed: fixParsed() }).status, 'done')
  assert.deepEqual(judge({ ...base, reportExists: false, parsed: fixParsed() }).note, 'noReport: ~/agents/output/FIX-101.md does not exist')
  assert.deepEqual(judge({ ...base, reportExists: false, parsed: parseResult(JSON.stringify(nothingToFix())) }).note, 'noReport: ~/agents/output/FIX-101.md does not exist')
  const waiting = judge({ ...base, reportExists: null, parsed: parseResult(JSON.stringify(askedFirst())) })
  assert.deepEqual([waiting.status, waiting.note, waiting.result?.question], ['needsInput', null, 'Either retry with jitter or cap the attempts: which?'])
  const refused = judge({ ...base, reportExists: null, parsed: parseResult(JSON.stringify(refusedPush())) })
  assert.deepEqual([refused.status, refused.note], ['failed', '! [rejected] HEAD -> fix/webhook-retry (non-fast-forward)'])
})

test('the launcher refuses fix-ci on Hermes and agy itself, whatever the server sent, before anything runs', async () => {
  const h = await harness({ config: { agent: { runner: 'codex', claudeModel: 'sonnet' } } })
  try {
    const fixCi = request(101, { command: 'fix-ci', args: ['101'], label: 'Fix CI' })
    const refused = (error: unknown): boolean => error instanceof LaunchError && error.code === 'fixRunner' && error.message === 'Fix CI runs on Claude or Codex; send runner claude or codex, or leave it out'
    await assert.rejects(h.launcher.start({ ...fixCi, runner: 'hermes' }), refused)
    await assert.rejects(h.launcher.start({ ...fixCi, runner: 'agy' }), refused)
    assert.equal(h.launch.children.length, 0)
    const run = await h.launcher.start({ ...fixCi, runner: 'claude' })
    assert.deepEqual(h.launch.children[0]!.writes.map((line) => JSON.parse(line).message.content), [`/fix-ci 101 --emit-json=${join(h.stateDir, 'runs', String(run.id))}`])
    h.launch.children[0]!.exit(0)
    await h.launcher.settled(run.id)
  } finally {
    await h.cleanup()
  }
})

test('a fix run starts as fix-pr, settles from FIX-<n>.md, and Hermes and agy are refused before anything runs', async () => {
  const h = await harness({ config: { agent: { runner: 'codex', claudeModel: 'sonnet' } } })
  try {
    const fix = request(101, { command: 'fix-pr', args: ['101'], label: 'Fix session' })
    const refused = (error: unknown): boolean => error instanceof LaunchError && error.code === 'fixRunner' && /Fix session runs on Claude or Codex/.test(error.message)
    await assert.rejects(h.launcher.start({ ...fix, runner: 'hermes' }), refused)
    await assert.rejects(h.launcher.start({ ...fix, runner: 'agy' }), refused)
    assert.equal(h.launch.children.length, 0)
    const run = await h.launcher.start({ ...fix, runner: 'claude' })
    const child = h.launch.children[0]!
    const runDir = join(h.stateDir, 'runs', String(run.id))
    assert.deepEqual(child.writes.map((line) => JSON.parse(line).message.content), [`/fix-pr 101 --emit-json=${runDir}`])
    // the identity check still runs before the start
    assert.deepEqual(h.gh.calls.filter((call) => call.args[0] === 'api').map((call) => call.args), [['api', 'user', '--jq', '.login']])
    await child.result(fixResult())
    let settled = h.launcher.settled(run.id)
    child.exit(0)
    assert.deepEqual([(await settled).status, (await settled).note], ['failed', 'noReport: ~/agents/output/FIX-101.md does not exist'])
    await writeFile(join(h.home, 'agents', 'output', 'FIX-101.md'), 'PR: #101 `fix/webhook-retry` @ `aaaaaaa`\n')
    const again = await h.launcher.start({ ...fix, runner: 'claude' })
    const second = h.launch.children[1]!
    await second.result(fixResult())
    settled = h.launcher.settled(again.id)
    second.exit(0)
    const done = await settled
    assert.deepEqual([done.status, done.note, done.result?.schema], ['done', null, 'pit-crew/fix-result@1'])
  } finally {
    await h.cleanup()
  }
})

test('a finished fix stays done while the PR\'s head is the one it pushed, or the one it read when it pushed nothing, then goes idle', async () => {
  const config = baseConfig()
  const pr = await prOf(101)
  const at = (sha: string): RawOpenPr => ({ ...pr, headRefOid: sha })
  const other = '0123456789abcdef0123456789abcdef01234567'
  const pushed = fixRun(fixResult())
  assert.equal(agentCell(at(fixPushedHead), config, pushed, undefined).state, 'done')
  // the cached row still has the head the run read until the PR is next fetched
  assert.equal(agentCell(at(fixHead), config, pushed, undefined).state, 'done')
  const moved = agentCell(at(other), config, pushed, undefined)
  assert.deepEqual([moved.state, moved.label, moved.runId, moved.text], ['idle', 'Tandem self-review', 7, 'Fixed · pushed 2 commits'])
  // nothing pushed: the head it read
  const nothing = fixRun(nothingToFix())
  assert.equal(agentCell(at(fixHead), config, nothing, undefined).state, 'done')
  assert.equal(agentCell(at(other), config, nothing, undefined).state, 'idle')
  assert.equal(agentCell(at(fixHead), config, fixRun(askedFirst()), undefined).state, 'done')
  assert.equal(agentCell(at(other), config, fixRun(askedFirst()), undefined).state, 'idle')
  // a run that stopped before reading the head, or left no result, stays done
  const early = fixRun(fixResult({ status: 'failed', target: null, head: null, requests: [], checks: [], pushed: null, notPushedReason: null, report: null, error: 'not yours' }), { note: 'not yours' })
  assert.equal(agentCell(at(other), config, early, undefined).state, 'done')
  assert.equal(agentCell(at(other), config, fixRun(null, { status: 'failed', note: 'noResult: no result.json; exit code 1; last event: none' }), undefined).state, 'done')
})

test('a fix run\'s done text says what it pushed, or why not, beside the failure texts every run shares', () => {
  const text = (result: Record<string, unknown> | null, patch: Partial<Run> = {}): string => doneText(fixRun(result, patch), false)
  assert.equal(text(fixResult()), 'Fixed · pushed 2 commits')
  const one = fixResult({ pushed: { branch: 'fix/webhook-retry', head: fixPushedHead, commits: [{ sha: fixPushedHead, subject: 'Log the attempt number' }] } })
  assert.equal(text(one), 'Fixed · pushed 1 commit')
  assert.equal(text(nothingToFix()), 'Nothing to fix')
  // the owner discarded the commits at a stop: done, with the stop's reason
  assert.equal(text(fixResult({ pushed: null, notPushedReason: 'checksFailed' })), 'Not pushed · checks failed')
  assert.equal(text(fixResult({ pushed: null, notPushedReason: 'checksNotRun' })), 'Not pushed · checks not run')
  assert.equal(text(fixResult({ pushed: null, notPushedReason: 'awaitingAnswer' })), 'Not pushed')
  assert.equal(text(askedFirst()), 'Needs your answer')
  assert.equal(text(fixResult({ status: 'needsInput', pushed: null, notPushedReason: 'checksFailed', question: 'Push anyway?' })), 'Needs your answer')
  assert.equal(text(refusedPush(), { note: '! [rejected] HEAD -> fix/webhook-retry (non-fast-forward)' }), 'Failed · push refused')
  assert.equal(text(fixResult({ status: 'failed', pushed: null, notPushedReason: null, error: 'this PR is not yours' }), { note: 'this PR is not yours' }), 'Failed')
  // Pit View's own failures win over the command's, as for every run
  assert.equal(text(refusedPush(), { note: 'permissionDenied: Bash' }), 'Failed · permission denied')
  assert.equal(text(null, { status: 'failed', note: 'noResult: no result.json; exit code 1; last event: none' }), 'Failed · no result')
  assert.equal(text(fixResult(), { status: 'failed', note: 'noReport: ~/agents/output/FIX-101.md does not exist' }), 'Failed · no report')
  assert.equal(text(null, { status: 'failed', note: 'serverRestarted' }), 'Failed · server restarted')
  assert.equal(text(null, { status: 'failed', note: 'spawnFailed: spawn claude ENOENT' }), 'Failed · could not start')
  assert.equal(text(null, { status: 'stopped' }), 'Stopped')
})

test('a fix run\'s cell carries the summary the drawer needs: counts by triage and outcome, the push with short SHAs, checks, worktree and report', async () => {
  const pr = { ...(await prOf(101)), headRefOid: fixPushedHead }
  const cell = agentCell(pr, baseConfig(), fixRun(fixResult()), undefined)
  assert.deepEqual([cell.state, cell.label, cell.command, cell.args, cell.tandem, cell.text, cell.question], ['done', 'Fix session', 'fix-pr', ['101'], false, 'Fixed · pushed 2 commits', null])
  assert.deepEqual(cell.result, {
    kind: 'fix',
    requests: 3,
    triage: { needsJudgment: 0, noChange: 0, disagree: 0, outOfScope: 1, clear: 2 },
    outcomes: { fixed: 2, notFixed: 1, awaitingAnswer: 0 },
    pushed: { branch: 'fix/webhook-retry', head: fixPushedHead, count: 2, commits: [{ sha: fixCommits[0]!.slice(0, 7), subject: 'Back off between retries' }, { sha: 'bbbbbbb', subject: 'Log the attempt number' }] },
    notPushedReason: null,
    checks: [{ name: 'pnpm test', result: 'passed' }, { name: 'pnpm check', result: 'passed' }],
    worktree: null,
    report: '~/agents/output/FIX-101.md',
  })
  const waiting = agentCell({ ...pr, headRefOid: fixHead }, baseConfig(), fixRun(askedFirst()), undefined)
  assert.deepEqual([waiting.state, waiting.text, waiting.question], ['done', 'Needs your answer', 'Either retry with jitter or cap the attempts: which?'])
  assert.deepEqual(waiting.result, {
    kind: 'fix', requests: 1, triage: { needsJudgment: 1, noChange: 0, disagree: 0, outOfScope: 0, clear: 0 }, outcomes: { fixed: 0, notFixed: 0, awaitingAnswer: 1 },
    pushed: null, notPushedReason: 'awaitingAnswer', checks: [], worktree: null, report: null,
  })
  // a review's summary says it is one
  assert.equal(agentCell(await prOf(106), baseConfig(), runRow({ status: 'done', result: reviewResult({ reviewed: { kind: 'commit', sha: (await prOf(106)).headRefOid } }) as unknown as RunResultJson }), undefined).result?.kind, 'review')
})

test('a well-formed fix result that contradicts itself fails the run but keeps the result: no report, no push outcome, another report, another branch', async () => {
  const base = { stopped: false, restarted: false, exit: { code: 0, signal: null, error: null }, denials: [], lastEvent: null }
  const settle = (patch: Record<string, unknown>, reportExists: boolean | null = true) => {
    const parsed = fixParsed(patch)
    assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.error)
    return judge({ ...base, reportExists, parsed })
  }
  // each keeps its result, so the drawer still has the commits
  const kept = (judgement: ReturnType<typeof judge>): void => {
    assert.equal(judgement.status, 'failed')
    assert.equal(judgement.result?.schema, 'pit-crew/fix-result@1')
  }
  const unnamed = settle({ report: null }, null)
  kept(unnamed)
  assert.equal(unnamed.note, 'noReport: result.json names no report')
  const neither = settle({ pushed: null, notPushedReason: null })
  kept(neither)
  assert.equal(neither.note, 'badResult: a done fix result carries neither pushed nor notPushedReason')
  const review = settle({ report: '~/agents/output/PR-101.md' })
  kept(review)
  assert.equal(review.note, 'badResult: report ~/agents/output/PR-101.md is not FIX-101.md for the run\'s target')
  for (const report of ['~/agents/output/FIX-1010.md', '~/agents/output/FIX-101.md.bak', 'FIX-102.md']) assert.match(settle({ report }).note ?? '', /^badResult: report /, report)
  kept(settle({ status: 'needsInput', question: 'Push anyway?', report: '~/agents/output/PR-101.md' }))
  assert.match(settle({ target: null, report: '~/agents/output/FIX-101.md' }).note ?? '', /^badResult: report .* is not FIX-<n>\.md/)
  const branch = settle({ pushed: { branch: 'main', head: fixPushedHead, commits: [{ sha: fixPushedHead, subject: 'x' }] } })
  kept(branch)
  assert.equal(branch.note, 'badResult: pushed.branch main is not the target branch fix/webhook-retry')
  // FIX-<n>.md anywhere is the basename the check reads; a stop with no report and a well-formed done pass
  assert.equal(settle({ report: '/elsewhere/FIX-101.md' }).status, 'done')
  assert.equal(settle({ status: 'needsInput', question: 'Which?', pushed: null, notPushedReason: 'awaitingAnswer', report: null }, null).status, 'needsInput')
  assert.equal(settle({}).status, 'done')
  assert.equal(doneText({ status: 'failed', note: neither.note, result: neither.result }, false), 'Failed · bad result')

  // a run that really pushed still reads as pushed in the drawer, and its head rule still works
  const config = baseConfig()
  const pr = { ...(await prOf(101)), headRefOid: fixPushedHead }
  const cell = agentCell(pr, config, fixRun(fixResult({ report: '~/agents/output/PR-101.md' }), { status: 'failed', note: review.note }), undefined)
  assert.deepEqual([cell.state, cell.text], ['done', 'Failed · bad result'])
  assert.deepEqual([cell.result?.kind === 'fix' ? cell.result.pushed?.count : null, cell.result?.kind === 'fix' ? cell.result.report : 'x'], [2, null])
  assert.equal(agentCell({ ...pr, headRefOid: '0123456789abcdef0123456789abcdef01234567' }, config, fixRun(fixResult({ report: null }), { status: 'failed', note: unnamed.note }), undefined).state, 'idle')
})

// reading a finished run again (section 8, Launching runs, Re-reading a result)

const eventsLines = (...lines: Record<string, unknown>[]): string => lines.map((line) => `${JSON.stringify(line)}\n`).join('')

// a review run that settles failed on a denied tool, with a result.json that would have passed
const deniedRun = async (h: Awaited<ReturnType<typeof harness>>, result: Record<string, unknown> = reviewResult({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'ghFailed' })): Promise<Run> => {
  await h.report(106)
  const run = await h.launcher.start(request())
  const child = h.launch.children.at(-1)!
  await child.events(step('review', 'done'), step('post', 'started', '2026-10-26T14:07:00Z'), step('post', 'done', '2026-10-26T14:08:00Z', 'gh pr review was denied'))
  await child.stream({ type: 'result', total_cost_usd: 0.5, permission_denials: [{ tool_name: 'Bash', tool_use_id: 'b1' }] })
  await child.result(result)
  const settled = h.launcher.settled(run.id)
  child.exit(0)
  return settled
}

const approvedByHand = (patch: Record<string, unknown> = {}): Record<string, unknown> =>
  reviewResult({ verdict: 'clean', findings: [], notPostedReason: null, posted: { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/106#pullrequestreview-9' }, ...patch })

test('a run denied a tool and finished by hand reads as Approved after a re-read, keeping the denial note and the later post step', async () => {
  const h = await harness()
  try {
    const denied = await deniedRun(h)
    assert.deepEqual([denied.status, denied.note, denied.resolvedByHand], ['failed', 'permissionDenied: Bash', false])
    const dir = join(h.home, '.local', 'state', 'pit-view', 'runs', String(denied.id))
    // the owner resumed the session, approved by hand, and the session rewrote result.json and appended a post event
    await writeFile(join(dir, 'result.json'), JSON.stringify(approvedByHand()))
    await writeFile(join(dir, 'events.jsonl'), `${await readFile(join(dir, 'events.jsonl'), 'utf8')}${eventsLines(step('post', 'done', '2026-10-26T15:00:00Z', 'approval posted manually'))}`)
    const before = h.changes.length
    const run = await h.launcher.reread(denied.id)
    assert.deepEqual([run.status, run.resolvedByHand, run.note], ['done', true, 'permissionDenied: Bash'])
    assert.equal(run.result?.schema === 'pit-crew/review-result@1' ? run.result.posted?.form : null, 'approve')
    assert.equal(run.finishedAt, denied.finishedAt)
    assert.equal(stepsOf(run).find((slot) => slot.step === 'post')?.note, 'approval posted manually')
    assert.equal(run.lastStepAt, '2026-10-26T15:00:00Z')
    // the row is stored, announced as a change, and the cell reads Approved with the note that it was finished by hand
    assert.equal(h.cache.getRun(denied.id)?.resolvedByHand, true)
    assert.equal(h.changes.length, before + 1)
    const cell = agentCell(await prOf(106), baseConfig(), run, undefined)
    assert.equal(cell.text, 'Approved · finished by hand')
    assert.equal(cell.resolvedByHand, true)
    assert.equal(cell.note, 'permissionDenied: Bash')
    // a settled run that is done cannot be read again
    await assert.rejects(h.launcher.reread(denied.id), (error: unknown) => error instanceof LaunchError && error.code === 'notRereadable')
  } finally {
    await h.cleanup()
  }
})

const failedByHand = (error: string): Record<string, unknown> => reviewResult({ status: 'failed', error, verdict: null, findings: [], posted: null })

test('a denied run that fails again and is then finished by hand keeps the original denial in firstNote, while note follows each new failure', async () => {
  const h = await harness()
  try {
    const denied = await deniedRun(h)
    assert.equal(denied.firstNote, null)
    const file = join(h.home, '.local', 'state', 'pit-view', 'runs', String(denied.id), 'result.json')
    await writeFile(file, JSON.stringify(failedByHand('could not reach GitHub')))
    const again = await h.launcher.reread(denied.id)
    assert.deepEqual([again.status, again.note, again.firstNote], ['failed', 'could not reach GitHub', 'permissionDenied: Bash'])
    const cell = agentCell(await prOf(106), baseConfig(), again, undefined)
    assert.deepEqual([cell.note, cell.firstNote], ['could not reach GitHub', 'permissionDenied: Bash'])
    // a third failure replaces the note again and leaves the original denial where it is
    await writeFile(file, JSON.stringify(failedByHand('gh pr review failed')))
    const third = await h.launcher.reread(denied.id)
    assert.deepEqual([third.note, third.firstNote], ['gh pr review failed', 'permissionDenied: Bash'])
    await writeFile(file, JSON.stringify(approvedByHand()))
    const done = await h.launcher.reread(denied.id)
    assert.deepEqual([done.status, done.resolvedByHand, done.note, done.firstNote], ['done', true, 'gh pr review failed', 'permissionDenied: Bash'])
    assert.equal(h.cache.getRun(denied.id)?.firstNote, 'permissionDenied: Bash')
    assert.equal(agentCell(await prOf(106), baseConfig(), done, undefined).firstNote, 'permissionDenied: Bash')
  } finally {
    await h.cleanup()
  }
})

test('a run that stopped to ask with no note, then failed twice and was finished by hand, does not tell its first failure as the original', async () => {
  const h = await harness()
  try {
    await h.report(106)
    const run = await h.launcher.start(request())
    const child = h.launch.children.at(-1)!
    await child.result(reviewResult({ status: 'needsInput', question: 'Fix the P1 now? (yes / no)' }))
    const asking = h.launcher.settled(run.id)
    child.exit(0)
    const waiting = await asking
    assert.deepEqual([waiting.status, waiting.note, waiting.firstNote], ['needsInput', null, null])
    const file = join(h.home, '.local', 'state', 'pit-view', 'runs', String(run.id), 'result.json')
    await writeFile(file, JSON.stringify(failedByHand('could not reach GitHub')))
    const first = await h.launcher.reread(run.id)
    // the replaced note was null, which firstNote records as an empty string so the next failure cannot take its place
    assert.deepEqual([first.status, first.note, first.firstNote], ['failed', 'could not reach GitHub', ''])
    await writeFile(file, JSON.stringify(failedByHand('gh pr review failed')))
    const second = await h.launcher.reread(run.id)
    assert.deepEqual([second.note, second.firstNote], ['gh pr review failed', ''])
    await writeFile(file, JSON.stringify(approvedByHand()))
    const done = await h.launcher.reread(run.id)
    assert.deepEqual([done.status, done.resolvedByHand, done.note, done.firstNote], ['done', true, 'gh pr review failed', ''])
    assert.equal(h.cache.getRun(run.id)?.firstNote, '')
    assert.equal(agentCell(await prOf(106), baseConfig(), done, undefined).firstNote, '')
  } finally {
    await h.cleanup()
  }
})

test('a re-read that finishes the run at once leaves firstNote empty, since its note is still the original', async () => {
  const h = await harness()
  try {
    const denied = await deniedRun(h)
    await writeFile(join(h.home, '.local', 'state', 'pit-view', 'runs', String(denied.id), 'result.json'), JSON.stringify(approvedByHand()))
    const done = await h.launcher.reread(denied.id)
    assert.deepEqual([done.note, done.firstNote], ['permissionDenied: Bash', null])
  } finally {
    await h.cleanup()
  }
})

test('a re-read whose read of result.json is held across the close is waited for and writes no row; one asked for after the close is refused and reads nothing', async () => {
  const reads = gate()
  let resultReads = 0
  const launch = fakeLaunch({ fs: { readOwn: async (path) => {
    if (path.endsWith('result.json')) {
      resultReads += 1
      await reads.wait()
    }
    return systemFs.readOwn(path)
  } } })
  const h = await harness({ launch })
  try {
    const denied = await deniedRun(h)
    // the owner finished it by hand, so a re-read under an open server would turn it done
    await writeFile(join(h.stateDir, 'runs', String(denied.id), 'result.json'), JSON.stringify(approvedByHand()))
    const before = h.cache.getRun(denied.id)
    const changesBefore = h.changes.length
    reads.arm()
    const rereading = h.launcher.reread(denied.id)
    await waitFor(() => reads.held() === 1)
    let done = false
    const closing = h.launcher.close().then(() => {
      done = true
    })
    await quiet()
    // close holds until the re-read under way has ended
    assert.equal(done, false)
    reads.open(0)
    await within(closing)
    await assert.rejects(within(rereading), (error: unknown) => error instanceof LaunchError && error.code === 'rereadRefused' && /the server has closed; the run is unchanged/.test(error.message))
    assert.deepEqual(h.cache.getRun(denied.id), before)
    assert.equal(h.changes.length, changesBefore)
    // after the close a re-read is refused before it reads anything
    const readsAtClose = resultReads
    await assert.rejects(h.launcher.reread(denied.id), (error: unknown) => error instanceof LaunchError && error.code === 'rereadRefused' && /the server has closed/.test(error.message))
    assert.equal(resultReads, readsAtClose)
    assert.deepEqual(h.cache.getRun(denied.id), before)
  } finally {
    await h.cleanup()
  }
})

test('a run that stopped to ask and was answered in Open session settles done after a re-read', async () => {
  const h = await harness()
  try {
    await h.report(106)
    const run = await h.launcher.start(request())
    const child = h.launch.children.at(-1)!
    await child.result(reviewResult({ status: 'needsInput', question: 'Post the approval? (yes / no)', posted: null, notPostedReason: 'awaitingAnswer' }))
    const settled = h.launcher.settled(run.id)
    child.exit(0)
    const waiting = await settled
    assert.deepEqual([waiting.status, waiting.note], ['needsInput', null])
    // nothing changed on disk: refused, row as it was
    await assert.rejects(h.launcher.reread(run.id), (error: unknown) => error instanceof LaunchError && error.code === 'rereadRefused' && /has not changed/.test(error.message))
    assert.deepEqual(h.cache.getRun(run.id), waiting)
    // the answered session finished and wrote a new result
    await writeFile(join(h.home, '.local', 'state', 'pit-view', 'runs', String(run.id), 'result.json'), JSON.stringify(approvedByHand()))
    const done = await h.launcher.reread(run.id)
    assert.deepEqual([done.status, done.note, done.resolvedByHand], ['done', null, true])
    assert.equal(agentCell(await prOf(106), baseConfig(), done, undefined).text, 'Approved · finished by hand')
    assert.equal(agentCell(await prOf(106), baseConfig(), done, undefined).question, null)
  } finally {
    await h.cleanup()
  }
})

test('a re-read accepts the same target written with its keys in another order', async () => {
  const h = await harness()
  try {
    const denied = await deniedRun(h)
    const file = join(h.home, '.local', 'state', 'pit-view', 'runs', String(denied.id), 'result.json')
    await writeFile(file, JSON.stringify(approvedByHand({ target: { pr: 106, repo: 'octo-example/orbit' } })))
    const run = await h.launcher.reread(denied.id)
    assert.deepEqual([run.status, run.resolvedByHand], ['done', true])
  } finally {
    await h.cleanup()
  }
})

test('a re-read keeps a valid failed result whose own error starts with a reserved failure word', async () => {
  const h = await harness()
  try {
    const denied = await deniedRun(h)
    const file = join(h.home, '.local', 'state', 'pit-view', 'runs', String(denied.id), 'result.json')
    await writeFile(file, JSON.stringify(reviewResult({ status: 'failed', error: 'noReport: the owner could not write the report', verdict: null, findings: [], posted: null })))
    const run = await h.launcher.reread(denied.id)
    assert.deepEqual([run.status, run.note, run.resolvedByHand], ['failed', 'noReport: the owner could not write the report', true])
  } finally {
    await h.cleanup()
  }
})

test('a re-read may name the PR that the original result had not worked out', async () => {
  const h = await harness()
  try {
    const denied = await deniedRun(h, reviewResult({ status: 'failed', error: 'could not find the PR', target: { repo: 'octo-example/orbit', pr: null }, verdict: null, findings: [], posted: null }))
    const file = join(h.home, '.local', 'state', 'pit-view', 'runs', String(denied.id), 'result.json')
    await writeFile(file, JSON.stringify(approvedByHand()))
    const run = await h.launcher.reread(denied.id)
    assert.deepEqual([run.status, run.resolvedByHand], ['done', true])
  } finally {
    await h.cleanup()
  }
})

test('a re-read that breaks a guard leaves the row as it was and says why: changed target, other command, other commit, missing report, bad file', async () => {
  const h = await harness()
  try {
    const denied = await deniedRun(h)
    const file = join(h.home, '.local', 'state', 'pit-view', 'runs', String(denied.id), 'result.json')
    const refused = async (text: string | null, message: RegExp): Promise<void> => {
      if (text === null) await rm(file)
      else await writeFile(file, text)
      await assert.rejects(h.launcher.reread(denied.id), (error: unknown) => error instanceof LaunchError && error.code === 'rereadRefused' && message.test(error.message), String(message))
      assert.deepEqual(h.cache.getRun(denied.id), denied)
    }
    await refused(null, /result\.json is missing/)
    await refused('{"schema":', /not valid JSON/)
    await refused(JSON.stringify(approvedByHand({ target: { repo: 'octo-example/orbit', pr: 107 } })), /targets #107, not #106/)
    await refused(JSON.stringify(approvedByHand({ target: { repo: 'octo-example/other', pr: 106 } })), /targets octo-example\/other/)
    await refused(JSON.stringify(approvedByHand({ target: null })), /no longer names its target/)
    await refused(JSON.stringify(approvedByHand({ target: {} })), /target must be null or an object with a repo/)
    await refused(JSON.stringify(approvedByHand({ target: { repo: 'octo-example/orbit', pr: null } })), /does not name #106/)
    await refused(JSON.stringify(approvedByHand({ target: { repo: 'octo-example/orbit' } })), /does not name #106/)
    await refused(JSON.stringify(approvedByHand({ target: { repo: 'octo-example/orbit', stack: [106], top: 106 } })), /target does not fit review-pr/)
    await refused(JSON.stringify(approvedByHand({ command: 'review-stack', target: { repo: 'octo-example/orbit', stack: null, top: 106 } })), /target must be null or an object with a repo/)
    await refused(JSON.stringify(approvedByHand({ target: { repo: 7, pr: 106 } })), /target must be null or an object with a repo/)
    await refused(JSON.stringify(approvedByHand({ command: 'review-stack', target: { repo: 'octo-example/orbit', stack: [106] } })), /ends with its top/)
    await refused(JSON.stringify(approvedByHand({ command: 'review-stack', target: { repo: 'octo-example/orbit', stack: [106], top: 107 } })), /ends with its top/)
    await refused(JSON.stringify(approvedByHand({ command: 'review-stack', target: { repo: 'octo-example/orbit', stack: [106, 107], top: 106 } })), /ends with its top/)
    await refused(JSON.stringify(approvedByHand({ command: 'review-stack', target: { repo: 'octo-example/orbit', stack: [106], top: 106 } })), /command review-stack, not review-pr/)
    await refused(JSON.stringify(approvedByHand({ reviewed: { kind: 'commit', sha: '0123456789abcdef0123456789abcdef01234567' } })), /reviewed commit/)
    await refused(JSON.stringify(approvedByHand({ reviewed: null })), /reviewed commit/)
    await refused(JSON.stringify({ ...fixResult(), target: { repo: 'octo-example/orbit', pr: 106, branch: 'x' } }), /schema pit-crew\/fix-result@1/)
    await refused(JSON.stringify(approvedByHand({ report: '~/agents/output/PR-999.md' })), /noReport: ~\/agents\/output\/PR-999\.md does not exist/)
    await refused(JSON.stringify(approvedByHand({ report: null })), /names no report/)
  } finally {
    await h.cleanup()
  }
})

test('a fix run is held to fixMismatch on a re-read, and a run that is running, has no session, or does not exist is not read', async () => {
  const h = await harness()
  try {
    const fix = request(101, { command: 'fix-pr', args: ['101'], label: 'Fix session' })
    const run = await h.launcher.start(fix)
    await assert.rejects(h.launcher.reread(run.id), (error: unknown) => error instanceof LaunchError && error.code === 'notRereadable' && /running/.test(error.message))
    const child = h.launch.children.at(-1)!
    await child.result(fixResult({ status: 'failed', error: 'push refused', pushed: null, notPushedReason: 'pushFailed', report: null }))
    const settled = h.launcher.settled(run.id)
    child.exit(0)
    const failed = await settled
    assert.equal(failed.status, 'failed')
    const file = join(h.home, '.local', 'state', 'pit-view', 'runs', String(run.id), 'result.json')
    await writeFile(file, JSON.stringify(fixResult({ report: '~/agents/output/PR-101.md' })))
    await assert.rejects(h.launcher.reread(run.id), (error: unknown) => error instanceof LaunchError && error.code === 'rereadRefused' && /badResult: report .* is not FIX-101\.md/.test(error.message))
    assert.deepEqual(h.cache.getRun(run.id), failed)
    await writeFile(join(h.home, 'agents', 'output', 'FIX-101.md'), 'Fix report\n')
    await writeFile(file, JSON.stringify(fixResult()))
    const resolved = await h.launcher.reread(run.id)
    assert.deepEqual([resolved.status, resolved.resolvedByHand], ['done', true])
    assert.equal(doneText(resolved, false), 'Fixed · pushed 2 commits · finished by hand')
    // a run with no resume command was never a session someone could have finished
    const bare = h.cache.updateRun((await h.launcher.start(request(110))).id, { status: 'failed', resume: null })
    await assert.rejects(h.launcher.reread(bare.id), (error: unknown) => error instanceof LaunchError && error.code === 'notRereadable' && /no session/.test(error.message))
    await assert.rejects(h.launcher.reread(9999), (error: unknown) => error instanceof LaunchError && error.code === 'unknownRun')
  } finally {
    await h.cleanup()
  }
})

test('a run settles only on the result of its own command and its own PR', async () => {
  const h = await harness()
  try {
    const wrongCommand = await h.launcher.start(request(101, { command: 'review-pr', args: ['101'], label: 'Re-review' }))
    const first = h.launch.children.at(-1)!
    await first.result(updateResult())
    const settledFirst = h.launcher.settled(wrongCommand.id)
    first.exit(0)
    const failedFirst = await settledFirst
    assert.equal(failedFirst.status, 'failed')
    assert.match(failedFirst.note ?? '', /result\.json is for command update-pr, not review-pr/)
    const otherPr = await h.launcher.start(request(102, { command: 'update-pr', args: ['102', `--head=${updateHead}`], label: 'Update branch' }))
    const second = h.launch.children.at(-1)!
    await second.result(updateResult())
    const settledSecond = h.launcher.settled(otherPr.id)
    second.exit(0)
    const failedSecond = await settledSecond
    assert.equal(failedSecond.status, 'failed')
    assert.match(failedSecond.note ?? '', /result\.json targets/)
  } finally {
    await h.cleanup()
  }
})

test('a review, fix, or update run does not settle on a sweep result left in its folder', async () => {
  const h = await harness()
  try {
    const run = await h.launcher.start(request(101, { command: 'review-pr', args: ['101'], label: 'Re-review' }))
    const child = h.launch.children.at(-1)!
    await child.result({ schema: 'pit-crew/sweep-result@1', command: 'review-dependabot-sweep', status: 'done', repo: 'octo-example/orbit', counts: { swept: 0, fresh: 0, reused: 0, failed: 0 }, notPostedReason: null, rows: [], mergeOrder: [], summary: null, question: null, error: null })
    const settled = h.launcher.settled(run.id)
    child.exit(0)
    const failed = await settled
    assert.equal(failed.status, 'failed')
    assert.match(failed.note ?? '', /sweep result, not the result of a run/)
  } finally {
    await h.cleanup()
  }
})

test('an update re-read keeps the base the run first named', async () => {
  const h = await harness()
  try {
    const run = await h.launcher.start(request(101, { command: 'update-pr', args: ['101', `--head=${updateHead}`], label: 'Update branch' }))
    const child = h.launch.children.at(-1)!
    await child.result(updateResult({ status: 'needsInput', question: 'Checks failed; push anyway? (yes / no)', pushed: null, notPushedReason: 'awaitingAnswer', worktree: '~/agents/worktrees/orbit-update-101-x' }))
    const settled = h.launcher.settled(run.id)
    child.exit(0)
    const waiting = await settled
    const file = join(h.home, '.local', 'state', 'pit-view', 'runs', String(run.id), 'result.json')
    await writeFile(file, JSON.stringify(updateResult({ target: { repo: 'octo-example/orbit', pr: 101, branch: 'fix/webhook-retry', base: 'develop' } })))
    await assert.rejects(h.launcher.reread(run.id), (error: unknown) => error instanceof LaunchError && error.code === 'rereadRefused')
    assert.deepEqual(h.cache.getRun(run.id), waiting)
  } finally {
    await h.cleanup()
  }
})

test('an Update session that stopped to ask is read again against the update schema and updateMismatch, and reads as its method finished by hand', async () => {
  const h = await harness()
  try {
    const run = await h.launcher.start(request(101, { command: 'update-pr', args: ['101', `--head=${updateHead}`], label: 'Update branch' }))
    const child = h.launch.children.at(-1)!
    await child.result(updateResult({ status: 'needsInput', question: 'Checks failed; push anyway? (yes / no)', pushed: null, notPushedReason: 'awaitingAnswer', worktree: '~/agents/worktrees/orbit-update-101-x' }))
    const settled = h.launcher.settled(run.id)
    child.exit(0)
    const waiting = await settled
    assert.equal(waiting.status, 'needsInput')
    const file = join(h.home, '.local', 'state', 'pit-view', 'runs', String(run.id), 'result.json')
    // a review result is not this run's kind, and an update that contradicts itself fails its guard: the row stays as it was
    await writeFile(file, JSON.stringify(reviewResult({ target: { repo: 'octo-example/orbit', pr: 101 } })))
    await assert.rejects(h.launcher.reread(run.id), (error: unknown) => error instanceof LaunchError && error.code === 'rereadRefused' && /schema pit-crew\/review-result@1, but this run's result has schema pit-crew\/update-result@1/.test(error.message))
    await writeFile(file, JSON.stringify(updateResult({ method: 'merge' })))
    await assert.rejects(h.launcher.reread(run.id), (error: unknown) => error instanceof LaunchError && error.code === 'rereadRefused' && /badResult/.test(error.message))
    assert.deepEqual(h.cache.getRun(run.id), waiting)
    // the owner answered in Open session and the session pushed the rebase
    await writeFile(file, JSON.stringify(updateResult()))
    const done = await h.launcher.reread(run.id)
    assert.deepEqual([done.status, done.resolvedByHand], ['done', true])
    assert.equal(doneText(done, false), 'Rebased onto main · finished by hand')
  } finally {
    await h.cleanup()
  }
})

test('the done text adds the finished-by-hand note only to a done run, and a run that failed again shows its new failure', () => {
  const clean = reviewResult({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'noPost' }) as unknown as RunResultJson
  assert.equal(doneText({ status: 'done', result: clean, note: 'permissionDenied: Bash', resolvedByHand: true }, false), 'Clean · finished by hand')
  assert.equal(doneText({ status: 'done', result: clean, note: null, resolvedByHand: false }, false), 'Clean')
  assert.equal(doneText({ status: 'failed', result: clean, note: 'ghFailed', resolvedByHand: true }, false), 'Failed')
  assert.equal(doneText({ status: 'needsInput', result: clean, note: null, resolvedByHand: true }, false), 'Needs your answer')
})

// the review button says when the review would wait (section 8 of DESIGN.md, Agent cell)

const roomFor = { review: false, selfReview: false }
const noRoom = { review: true, selfReview: true }

test('the default button reads as before with room, and says queue at the cap; a self-review the overage admits keeps the plain label', async () => {
  const config = baseConfig()
  const labels = async (number: number, queueing: { review: boolean, selfReview: boolean } | null) => {
    const cell = agentCell(await prOf(number), config, undefined, undefined, null, queueing)
    return [cell.action.label, cell.label, cell.starts[0]!.button, cell.starts[0]!.label]
  }
  assert.deepEqual(await labels(106, roomFor), ['Tandem re-review', 'Tandem re-review', 'Re-review in tandem', 'Tandem re-review'])
  assert.deepEqual(await labels(106, null), ['Tandem re-review', 'Tandem re-review', 'Re-review in tandem', 'Tandem re-review'])
  // the run's own label does not change, only the text of the buttons that start it
  assert.deepEqual(await labels(106, noRoom), ['Queue tandem re-review', 'Tandem re-review', 'Queue re-review in tandem', 'Tandem re-review'])
  assert.deepEqual(await labels(101, noRoom), ['Queue tandem self-review', 'Tandem self-review', 'Queue self-review in tandem', 'Tandem self-review'])
  // a self-review the setting lets in starts at once, so its plain label stays while a review of another's PR queues
  assert.deepEqual(await labels(101, { review: true, selfReview: false }), ['Tandem self-review', 'Tandem self-review', 'Self-review in tandem', 'Tandem self-review'])
  assert.deepEqual(await labels(106, { review: true, selfReview: false }), ['Queue tandem re-review', 'Tandem re-review', 'Queue re-review in tandem', 'Tandem re-review'])
})

test('the tandem and stack buttons say queue at the cap, and the fix button never does', async () => {
  const config = baseConfig()
  const mine = agentCell(await prOf(101), config, undefined, undefined, null, noRoom)
  const buttons = (cell: ReturnType<typeof agentCell>) => Object.fromEntries(cell.starts.map((option) => [option.kind, option.button]))
  assert.equal(buttons(mine).tandem, 'Queue self-review in tandem')
  assert.equal(buttons(mine).fix, 'Fix requested changes')
  const stacked = agentCell(await prOf(106), config, undefined, undefined, { position: 2, size: 3 }, noRoom)
  assert.equal(buttons(stacked).stack, 'Queue review stack')
  assert.equal(buttons(stacked).tandem, 'Queue re-review in tandem')
})

test('the launcher answers what a new review would do the way a start does, with room, at the cap, and with the overage', async () => {
  for (const over of [false, true]) {
    const h = await harness({ config: { maxConcurrentReviews: 1, selfReviewOverCap: over } })
    try {
      h.cache.writePr(scenario.repo, await prOf(101), scenario.defaultBranch)
      assert.deepEqual(h.launcher.queueing(), roomFor)
      // at the cap: the answer is what the next start does
      const running = await h.launcher.start(request(106))
      assert.equal(running.status, 'running')
      assert.deepEqual(h.launcher.queueing(), { review: true, selfReview: !over })
      const self = await h.launcher.start(selfRequest(101))
      assert.equal(self.status, over ? 'running' : 'queued', `self-review with overage ${over}`)
      const other = await h.launcher.start(request(113, { label: 'Review' }))
      assert.equal(other.status, 'queued')
      // a review waiting in the queue holds everything behind it, whatever the count
      assert.deepEqual(h.launcher.queueing().review, true)
    } finally {
      await h.cleanup()
    }
  }
})

test('the launcher\'s answer follows a review finishing and a saved cap', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  try {
    const running = await h.launcher.start(request(106))
    assert.deepEqual(h.launcher.queueing(), noRoom)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 2 }
    assert.deepEqual(h.launcher.queueing(), roomFor)
    h.settings.current = { ...h.settings.current, maxConcurrentReviews: 1 }
    assert.deepEqual(h.launcher.queueing(), noRoom)
    h.launch.children[0]!.exit(1)
    await h.launcher.settled(running.id)
    assert.deepEqual(h.launcher.queueing(), roomFor)
  } finally {
    await h.cleanup()
  }
})

test('every open row\'s buttons follow the cap as reviews start and finish and as the cap is saved, in the patches', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 2 } })
  const patches: Patch[] = []
  let launcher: ReturnType<typeof h.make> | null = null
  const poller = createPoller({
    cache: h.cache,
    gh: createGh(h.gh.runner),
    clock: h.time.clock,
    timers: h.time.timers,
    config: () => h.settings.current,
    home: '/nonexistent/pit-view-test-home',
    timeZone: scenario.timeZone,
    emit: (patch) => patches.push(patch),
    pageSize: scenario.pageSize,
    queueing: () => launcher!.queueing(),
  })
  launcher = h.make((run) => poller.runChanged(run.repo, run.number), () => poller.queueingChanged())
  const buttonOf = async (number: number): Promise<string | undefined> => {
    const row = (await poller.view()).others.groups.flatMap((group) => group.rows).find((entry) => entry.number === number)
    return row?.agent?.action.label
  }
  const latest = (number: number): string | undefined => {
    for (const patch of [...patches].reverse()) {
      const row = patch.rows.find((entry: OpenRow) => entry.number === number)
      if (row !== undefined) return row.agent?.action.label
    }
    return undefined
  }
  try {
    poller.refresh('manual')
    await poller.idle()
    assert.equal(await buttonOf(113), 'Tandem review')
    const first = await launcher.start(request(106))
    // one of two: room remains, so no other row's patch is needed
    assert.equal(await buttonOf(113), 'Tandem review')
    await launcher.start(request(118, { label: 'Review' }))
    await launcher.flushed()
    // at the cap: the patch that announced the second review carries the other rows with the queue wording
    assert.equal(latest(113), 'Queue tandem review')
    assert.equal(await buttonOf(113), 'Queue tandem review')
    // the cap saved higher: the same rows go back, with no reload
    const before = h.settings.current
    h.settings.current = { ...before, maxConcurrentReviews: 3 }
    await poller.configChanged(before)
    await launcher.flushed()
    assert.equal(latest(113), 'Tandem review')
    const lowered = h.settings.current
    h.settings.current = { ...lowered, maxConcurrentReviews: 2 }
    await poller.configChanged(lowered)
    assert.equal(latest(113), 'Queue tandem review')
    // a review finishing frees a slot
    h.launch.children[0]!.exit(1)
    await launcher.settled(first.id)
    await launcher.flushed()
    assert.equal(latest(113), 'Tandem review')
  } finally {
    launcher.close()
    poller.stop()
    await h.cleanup()
  }
})

test('a page loaded while a config save is importing the reports folder does not stop the open pages getting the rows the saved cap changes', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 2 } })
  const patches: Patch[] = []
  let launcher: ReturnType<typeof h.make> | null = null
  const poller = createPoller({
    cache: h.cache,
    gh: createGh(h.gh.runner),
    clock: h.time.clock,
    timers: h.time.timers,
    config: () => h.settings.current,
    home: '/nonexistent/pit-view-test-home',
    timeZone: scenario.timeZone,
    emit: (patch) => patches.push(patch),
    pageSize: scenario.pageSize,
    queueing: () => launcher!.queueing(),
  })
  launcher = h.make((run) => poller.runChanged(run.repo, run.number), () => poller.queueingChanged())
  const latest = (number: number): string | undefined => {
    for (const patch of [...patches].reverse()) {
      const row = patch.rows.find((entry: OpenRow) => entry.number === number)
      if (row !== undefined) return row.agent?.action.label
    }
    return undefined
  }
  try {
    poller.refresh('manual')
    await poller.idle()
    await poller.view()
    await launcher.start(request(106))
    await launcher.start(request(118, { label: 'Review' }))
    await launcher.flushed()
    // the open pages hold the queue wording
    assert.equal(latest(113), 'Queue tandem review')
    // a save that raises the cap and moves the reports directory yields during the import
    const before = h.settings.current
    h.settings.current = { ...before, maxConcurrentReviews: 3, reportsDir: join(h.home, 'other-reports') }
    const saving = poller.configChanged(before)
    // a fresh page loads in the middle, and reads the new answer
    const loaded = await poller.view()
    assert.equal(loaded.others.groups.flatMap((group) => group.rows).find((entry) => entry.number === 113)?.agent?.action.label, 'Tandem review')
    await saving
    // the pages that were already open still get the row
    assert.equal(latest(113), 'Tandem review')
  } finally {
    launcher.close()
    poller.stop()
    await h.cleanup()
  }
})

// pages as the browser keeps them: the view it loaded, then every later patch applied in order
const pageRig = async (config: Partial<Config>, fails: (id: number, changes: RunChanges) => boolean = () => false) => {
  const h = await harness({ config })
  // while set, every import of the reports folder waits for it, so a test decides when a config save's import finishes
  const gate: { hold: Promise<void> | null } = { hold: null }
  const patches: Patch[] = []
  let launcher: ReturnType<typeof h.make> | null = null
  const poller = createPoller({
    cache: h.cache,
    gh: createGh(h.gh.runner),
    clock: h.time.clock,
    timers: h.time.timers,
    config: () => h.settings.current,
    home: '/nonexistent/pit-view-test-home',
    timeZone: scenario.timeZone,
    emit: (patch) => patches.push(patch),
    pageSize: scenario.pageSize,
    queueing: () => launcher!.queueing(),
    reports: {
      importFiles: async () => {
        if (gate.hold !== null) await gate.hold
      },
      reviews: () => new Map(),
    },
  })
  // writes to the runs the test names throw, as an unwritable database's would; the store reads updateRun when the launcher is made
  const updateRun = h.cache.updateRun
  h.cache.updateRun = (id, changes) => {
    if (fails(id, changes)) throw new Error('attempt to write a readonly database')
    return updateRun(id, changes)
  }
  launcher = h.make((run) => poller.runChanged(run.repo, run.number), () => poller.queueingChanged())
  h.cache.updateRun = updateRun
  const labelsOf = (view: { mine: { groups: { rows: OpenRow[] }[] }, others: { groups: { rows: OpenRow[] }[] } }): Map<number, string | undefined> =>
    new Map([...view.mine.groups, ...view.others.groups].flatMap((group) => group.rows).map((row) => [row.number, row.agent?.action.label]))
  const load = async () => {
    const view = await poller.view()
    const labels = labelsOf(view)
    const from = view.version
    return {
      labels: (): Map<number, string | undefined> => {
        const shown = new Map(labels)
        for (const patch of patches.filter((entry) => entry.version > from)) {
          for (const row of patch.rows) if (shown.has(row.number)) shown.set(row.number, row.agent?.action.label)
          for (const number of patch.removed) shown.delete(number)
        }
        return shown
      },
    }
  }
  return { h, patches, poller, launcher: launcher, load, labelsOf, gate }
}

test('a cap saved with a new reports directory, a page loaded during the import, and a third review before the save resumes leave every page with the queue wording', async () => {
  const r = await pageRig({ maxConcurrentReviews: 2 })
  try {
    r.poller.refresh('manual')
    await r.poller.idle()
    const open = await r.load()
    await r.launcher.start(request(106))
    await r.launcher.start(request(118, { label: 'Review' }))
    await r.launcher.flushed()
    assert.equal(open.labels().get(113), 'Queue tandem review')
    const before = r.h.settings.current
    r.h.settings.current = { ...before, maxConcurrentReviews: 3, reportsDir: join(r.h.home, 'other-reports') }
    // the save's import waits on a promise this test resolves, so the order below is the order that happens
    let release: () => void = () => {}
    r.gate.hold = new Promise<void>((resolve) => {
      release = resolve
    })
    let saved = false
    const saving = r.poller.configChanged(before).then(() => {
      saved = true
    })
    const mid = await r.load()
    assert.equal(mid.labels().get(113), 'Tandem review')
    // a third review fills the raised cap while the save is still waiting on its import
    await r.launcher.start(request(113, { label: 'Review' }))
    assert.equal(saved, false, 'the third review started before the save resumed')
    release()
    await saving
    assert.equal(saved, true)
    await r.launcher.flushed()
    assert.equal(r.launcher.queueing().review, true)
    const fresh = r.labelsOf(await r.poller.view())
    for (const page of [open, mid]) {
      for (const [number, label] of fresh) assert.equal(page.labels().get(number), label, `row ${number}`)
    }
    assert.ok([...mid.labels().values()].some((label) => label?.startsWith('Queue')))
    // the last patch each page received that carries a row says what the launcher says now
    const last = r.patches.at(-1)!
    assert.ok(last.rows.length > 0)
    assert.ok(last.rows.every((row) => row.agent === null || row.agent === undefined || row.agent.action.label === fresh.get(row.number)))
  } finally {
    r.launcher.close()
    r.poller.stop()
    await r.h.cleanup()
  }
})

test('after any sequence of review starts, endings, cap saves that yield, and page loads, every page reads the launcher\'s current answer on every row', async () => {
  const seeds = 24
  for (let seed = 1; seed <= seeds; seed++) {
    let state = seed * 2654435761 % 4294967296
    const next = (n: number): number => {
      state = (state * 1664525 + 1013904223) % 4294967296
      return Math.floor(state / 4294967296 * n)
    }
    const r = await pageRig({ maxConcurrentReviews: 2 })
    try {
      r.poller.refresh('manual')
      await r.poller.idle()
      const pages = [await r.load()]
      const saves: Promise<void>[] = []
      const numbers = [106, 118, 113, 116]
      let reports = 0
      for (let step = 0; step < 10; step++) {
        const op = next(4)
        if (op === 0) {
          await r.launcher.start(request(numbers[next(numbers.length)]!, { label: 'Review' })).catch(() => undefined)
        } else if (op === 1) {
          const child = r.h.launch.children.filter((entry) => entry.pid !== undefined)[next(Math.max(1, r.h.launch.children.length))]
          child?.exit(1)
          await Promise.resolve()
        } else if (op === 2) {
          const before = r.h.settings.current
          reports += 1
          r.h.settings.current = { ...before, maxConcurrentReviews: 1 + next(3), reportsDir: join(r.h.home, `reports-${reports}`) }
          saves.push(r.poller.configChanged(before))
        } else if (pages.length < 3) {
          pages.push(await r.load())
        }
      }
      await Promise.all(saves)
      await r.poller.idle()
      for (let spin = 0; spin < 5; spin++) await new Promise((resolve) => setImmediate(resolve))
      await r.launcher.flushed()
      const fresh = r.labelsOf(await r.poller.view())
      for (const [index, page] of pages.entries()) {
        for (const [number, label] of fresh) assert.equal(page.labels().get(number), label, `seed ${seed} page ${index} row ${number}`)
      }
    } finally {
      r.launcher.close()
      r.poller.stop()
      await r.h.cleanup()
    }
  }
})

test('the buttons settle once a review has finished launching, though the review count is below the cap', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 3 } })
  const patches: Patch[] = []
  let launcher: ReturnType<typeof h.make> | null = null
  const poller = createPoller({
    cache: h.cache,
    gh: createGh(h.gh.runner),
    clock: h.time.clock,
    timers: h.time.timers,
    config: () => h.settings.current,
    home: '/nonexistent/pit-view-test-home',
    timeZone: scenario.timeZone,
    emit: (patch) => patches.push(patch),
    pageSize: scenario.pageSize,
    queueing: () => launcher!.queueing(),
  })
  launcher = h.make((run) => poller.runChanged(run.repo, run.number), () => poller.queueingChanged())
  const latest = (number: number): string | undefined => {
    for (const patch of [...patches].reverse()) {
      const row = patch.rows.find((entry: OpenRow) => entry.number === number)
      if (row !== undefined) return row.agent?.action.label
    }
    return undefined
  }
  try {
    poller.refresh('manual')
    await poller.idle()
    await launcher.start(request(106))
    await launcher.start(request(118, { label: 'Review' }))
    await launcher.flushed()
    // two of three are running and none is being launched: the answer is room, and the pages were told so
    assert.deepEqual(launcher.queueing(), roomFor)
    assert.equal(latest(113), 'Tandem review')
  } finally {
    launcher.close()
    poller.stop()
    await h.cleanup()
  }
})

test('a change of the queue answer, whichever repository the run is in, patches the rows of the repository on show', async () => {
  const h = await harness()
  const patches: Patch[] = []
  let answer = roomFor
  const poller = createPoller({
    cache: h.cache,
    gh: createGh(h.gh.runner),
    clock: h.time.clock,
    timers: h.time.timers,
    config: () => h.settings.current,
    home: '/nonexistent/pit-view-test-home',
    timeZone: scenario.timeZone,
    emit: (patch) => patches.push(patch),
    pageSize: scenario.pageSize,
    queueing: () => answer,
  })
  const latest = (number: number): string | undefined => {
    for (const patch of [...patches].reverse()) {
      const row = patch.rows.find((entry: OpenRow) => entry.number === number)
      if (row !== undefined) return row.agent?.action.label
    }
    return undefined
  }
  try {
    poller.refresh('manual')
    await poller.idle()
    await poller.view()
    answer = noRoom
    poller.queueingChanged()
    assert.equal(latest(113), 'Queue tandem review')
    answer = roomFor
    poller.queueingChanged()
    assert.equal(latest(113), 'Tandem review')
  } finally {
    poller.stop()
    await h.cleanup()
  }
})

test('the launcher announces whenever the answer may have changed, whatever moved it', async () => {
  const announced: unknown[] = []
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let launcher: ReturnType<typeof h.make> | null = null
  launcher = h.make(undefined, () => announced.push(launcher!.queueing()))
  try {
    const first = await launcher.start(request(106))
    await launcher.flushed()
    assert.deepEqual(announced.at(-1), noRoom)
    const before = announced.length
    h.launch.children[0]!.exit(1)
    await launcher.settled(first.id)
    await launcher.flushed()
    assert.deepEqual(announced.at(-1), roomFor)
    assert.ok(announced.length > before)
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('a blocked queue read again and again sends no more patches however long it is, and an ordinary run change sends one', async () => {
  const sent: number[] = []
  for (const queued of [2, 12]) {
    const r = await pageRig({ maxConcurrentReviews: 1 })
    try {
      r.poller.refresh('manual')
      await r.poller.idle()
      await r.load()
      await r.launcher.start(request(106))
      for (let index = 0; index < queued; index++) {
        const waiting = await r.launcher.start(request(200 + index, { label: 'Review' }))
        assert.equal(waiting.status, 'queued')
      }
      await r.launcher.flushed()
      // five readings of a queue that stays blocked, with nothing awaited between them
      const from = r.patches.length
      for (let reading = 0; reading < 5; reading++) r.launcher.drain()
      await r.launcher.flushed()
      const reread = r.patches.length - from
      assert.ok(reread <= 1, `${queued} queued: ${reread} patches for five readings`)
      sent.push(reread)
      // a step of the running review is one run change: one patch, with every open row
      const child = r.h.launch.children[0]!
      await child.events(step('resolveBase', 'started', '2026-10-26T14:06:00Z'))
      const beforeStep = r.patches.length
      await r.launcher.check()
      await r.launcher.flushed()
      assert.equal(r.patches.length - beforeStep, 1, `${queued} queued: patches for one step`)
      assert.ok(r.patches.at(-1)!.rows.length > 0)
    } finally {
      r.launcher.close()
      r.poller.stop()
      await r.h.cleanup()
    }
  }
  assert.equal(sent[0], sent[1], 'the patches do not grow with the length of the queue')
})

test('a burst of changes in one turn is announced once, and a blocked queue marks nothing', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let announced = 0
  const launcher = h.make(undefined, () => {
    announced += 1
  })
  try {
    await launcher.start(request(106))
    for (let index = 0; index < 6; index++) await launcher.start(request(200 + index, { label: 'Review' }))
    await launcher.flushed()
    const before = announced
    for (let reading = 0; reading < 5; reading++) launcher.drain()
    await launcher.flushed()
    assert.equal(announced, before, 'readings that change nothing announce nothing')
    // finishing the review releases the slot, starts the next, and moves the queue: many marks, one announcement per turn
    h.launch.children[0]!.exit(1)
    await launcher.settled(1)
    await launcher.flushed()
    assert.ok(announced > before)
    const after = announced
    await launcher.flushed()
    assert.equal(announced, after)
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

// starts one review, lets its marks flush, then arms the listener and moves the answer once by ending the review
const armed = async (onCall: (launcher: ReturnType<Awaited<ReturnType<typeof harness>>['make']>) => void) => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  let armedNow = false
  const calls = { count: 0 }
  let launcher: ReturnType<typeof h.make> | null = null
  launcher = h.make(undefined, () => {
    if (!armedNow) return
    calls.count += 1
    onCall(launcher!)
  })
  const first = await launcher.start(request(106))
  await launcher.flushed()
  armedNow = true
  const trigger = async (): Promise<void> => {
    h.launch.children[0]!.exit(1)
    await launcher!.settled(first.id)
    await launcher!.flushed()
  }
  return { h, launcher, calls, trigger }
}

test('a failed announcement is retried after a delay, so open pages get the labels with no other event', async () => {
  const received: unknown[] = []
  let failing = 1
  const { h, launcher, calls, trigger } = await armed((l) => {
    if (failing > 0) {
      failing -= 1
      throw new Error('cache read failed')
    }
    received.push(l.queueing())
  })
  try {
    await trigger()
    assert.equal(calls.count, 1)
    assert.equal(received.length, 0, 'the first attempt failed and told no page')
    assert.equal(h.time.pending(), 1, 'one retry is waiting')
    h.time.advance(50)
    await launcher.flushed()
    assert.equal(calls.count, 2)
    assert.deepEqual(received, [roomFor])
    assert.equal(h.time.pending(), 0)
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('an announcement that always fails is tried a bounded number of times, and nothing is left running after close', async () => {
  const { h, launcher, calls, trigger } = await armed(() => {
    throw new Error('cache read failed')
  })
  try {
    await trigger()
    assert.equal(calls.count, 1)
    for (const delay of [50, 200, 800]) {
      h.time.advance(delay)
      await launcher.flushed()
    }
    assert.equal(calls.count, 4, 'the first attempt and three retries')
    assert.equal(h.time.pending(), 0, 'no further retry is scheduled')
    h.time.advance(60_000)
    await launcher.flushed()
    assert.equal(calls.count, 4)
  } finally {
    launcher.close()
    assert.equal(h.time.pending(), 0)
    await h.cleanup()
  }
})

test('a new mark during a pending retry yields one flush, not two', async () => {
  let failing = true
  const { h, launcher, calls, trigger } = await armed(() => {
    if (failing) throw new Error('cache read failed')
  })
  try {
    await trigger()
    assert.equal(calls.count, 1)
    assert.equal(h.time.pending(), 1)
    failing = false
    // a new mark while the retry waits: one start, one flush
    await launcher.start(request(107, { label: 'Review' }))
    await launcher.flushed()
    const during = calls.count
    assert.ok(during >= 2)
    // the new run keeps its own poll timer; the retry's 50 ms must not add a second flush beside the new one
    h.time.advance(50)
    await launcher.flushed()
    assert.equal(calls.count, during, 'the retry was replaced, not kept beside the new flush')
  } finally {
    launcher.close()
    await h.cleanup()
  }
})

test('close cancels a pending retry', async () => {
  const { h, launcher, calls, trigger } = await armed(() => {
    throw new Error('cache read failed')
  })
  try {
    await trigger()
    assert.equal(h.time.pending(), 1)
    launcher.close()
    assert.equal(h.time.pending(), 0)
    h.time.advance(60_000)
    assert.equal(calls.count, 1)
  } finally {
    await h.cleanup()
  }
})

test('a review whose two settlement writes both fail still frees its slot, and the open pages get the plain label with no other event', async () => {
  let broken = false
  const r = await pageRig({ maxConcurrentReviews: 1 }, (_, changes) => broken && changes.status !== undefined && changes.status !== 'running')
  try {
    r.poller.refresh('manual')
    await r.poller.idle()
    const open = await r.load()
    const running = await r.launcher.start(request(106))
    await r.launcher.flushed()
    assert.equal(open.labels().get(113), 'Queue tandem review')
    broken = true
    r.h.launch.children[0]!.exit(1)
    const ended = await within(r.launcher.settled(running.id))
    // its row could not be written, so it still reads running, while the launcher has released its slot
    assert.equal(r.h.cache.getRun(running.id)?.status, 'running')
    assert.deepEqual(r.launcher.queueing(), roomFor)
    await r.launcher.flushed()
    assert.equal(ended.id, running.id)
    assert.equal(open.labels().get(113), 'Tandem review')
  } finally {
    r.launcher.close()
    r.poller.stop()
    await r.h.cleanup()
  }
})

// Pit View grants a worker no post permission (section 8, Launching runs, Permissions): every run starts as one command line, and a post the classifier refuses shows as a review done with its post not made

const claudeArgs = (command: string, args: string[]): string[] => claudeInvocation(spec({ command, args })).args

// the command line of every Claude run, whatever its kind and flags; nothing in it depends on either
const pinnedClaudeArgs = [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--model', 'sonnet', '--session-id', '6f1c1f9e-0000-4000-8000-000000000003', '--permission-mode', 'auto',
  '--add-dir', '/home/tester/agents',
]

// no permission flag at all, and no argument that names a post, so a rule cannot sit under another flag's name either
const assertGrantsNoPost = (args: readonly string[], name: string): void => {
  assert.ok(!args.includes('--allowedTools') && !args.includes('--allowed-tools'), `${name}: an allow flag`)
  assert.ok(!args.includes('--disallowedTools') && !args.includes('--disallowed-tools'), `${name}: a deny flag`)
  assert.deepEqual(args.filter((arg) => /gh pr (review|comment)/.test(arg)), [], `${name}: a rule naming a post`)
}

test('no run kind, posting or not, carries a permission rule for a post, and each starts on the one pinned command line', () => {
  const cases: [string, string[]][] = [
    ['review-pr', ['106']],
    ['review-pr', ['106', '--tandem']],
    ['review-pr', ['104', '--no-post']],
    ['review-pr', ['104', '--tandem', '--no-post']],
    ['review-pr', ['feature/x']],
    ['review-pr', []],
    ['review-dependabot', ['113']],
    ['review-dependabot', ['113', '--no-post']],
    ['review-dependabot-sweep', [scenario.repo, '--parallel', '1']],
    ['review-dependabot-sweep', [scenario.repo, '--parallel', '1', '--no-post']],
    ['review-stack', ['106']],
    ['review-stack', ['104', '--no-post']],
    ['review-local', []],
    ['fix-pr', ['104']],
    ['update-pr', ['104', `--head=${'a'.repeat(40)}`]],
  ]
  for (const [command, args] of cases) {
    const built = claudeArgs(command, args)
    const name = `${command} ${args.join(' ')}`
    assertGrantsNoPost(built, name)
    assert.deepEqual(built, pinnedClaudeArgs, name)
    // auto mode stays, and nothing is bypassed
    assert.equal(built[built.indexOf('--permission-mode') + 1], 'auto', name)
    assert.ok(!built.includes('--dangerously-skip-permissions'), name)
  }
})

test('every start the rows offer, on the Claude and the Codex runner, names no post on its command line', async () => {
  const config = baseConfig()
  for (const number of [106, 104, 114]) {
    for (const option of startOptions(await prOf(number), config, null, false)) {
      const name = `#${number} ${option.kind}`
      assertGrantsNoPost(claudeArgs(option.command, option.args), name)
      assertGrantsNoPost(codexInvocation(spec({ command: option.command, args: option.args })).args, `${name} on Codex`)
    }
  }
  const sweep = sweepRequest(scenario.repo, 'claude')
  assertGrantsNoPost(claudeArgs(sweep.command, sweep.args), 'a sweep')
})

test('the spawned process and the argv request.json records carry no permission rule for a post, on a posting run or a --no-post run', async () => {
  const h = await harness()
  try {
    await h.launcher.start(request())
    const child = h.launch.children[0]!
    assertGrantsNoPost(child.request.args, 'the posting run')
    const recorded = JSON.parse(await readFile(join(child.runDir, 'request.json'), 'utf8')) as { argv: string[] }
    assertGrantsNoPost(recorded.argv, 'the posting run\'s request.json')
    child.exit(0)
    await h.launcher.start(request(104, { args: ['104', '--no-post'], label: 'Self-review' }))
    const own = h.launch.children[1]!
    assertGrantsNoPost(own.request.args, 'the --no-post run')
    own.exit(0)
  } finally {
    await h.cleanup()
  }
})

test('a review result may say postBlocked, and the schema still refuses a reason it does not know', () => {
  assert.equal(parseResult(JSON.stringify(reviewResult({ posted: null, notPostedReason: 'postBlocked' }))).ok, true)
  const bad = parseResult(JSON.stringify(reviewResult({ posted: null, notPostedReason: 'refused' })))
  assert.equal(bad.ok, false)
  assert.match(bad.ok ? '' : bad.error, /notPostedReason must be one of/)
})

test('the done text says the review stands and the post was not made', () => {
  const done = (patch: Record<string, unknown>, resolvedByHand = false): string =>
    doneText({ status: 'done', note: null, resolvedByHand, result: reviewResult({ posted: null, notPostedReason: 'postBlocked', ...patch }) as unknown as RunResultJson }, false)
  assert.equal(done({ verdict: 'clean', findings: [] }), 'Clean · post not made')
  assert.equal(done({ verdict: 'changesRequested' }), 'Changes requested · post not made')
  assert.equal(done({ verdict: 'clean', findings: [] }, true), 'Clean · post not made · finished by hand')
})

const deniedPost = { tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: 'gh pr review 106 --approve --body-file /home/tester/agents/output/PR-106.md' } }
// how the worker that first met this wrote its stop: a question about the refusal, with the review already done
const askedAboutIt = (patch: Record<string, unknown> = {}): Record<string, unknown> => reviewResult({
  status: 'needsInput', verdict: 'clean', findings: [], posted: null, notPostedReason: 'awaitingAnswer',
  question: 'The approval post was blocked by the permission classifier. Allow it, or post the report by hand?', ...patch,
})

const settledWith = async (h: Awaited<ReturnType<typeof harness>>, denials: unknown[], result: Record<string, unknown>, start: Partial<StartRequest> = {}): Promise<Run> => {
  const run = await h.launcher.start(request(106, start))
  const child = h.launch.children.at(-1)!
  await child.stream({ type: 'result', total_cost_usd: 0.5, permission_denials: denials })
  await child.result(result)
  const settled = h.launcher.settled(run.id)
  child.exit(0)
  return settled
}

test('a finished review whose post alone was denied is done with its post not made, not failed and not waiting', async () => {
  const shapes: [string, unknown][] = [
    ['the post alone', deniedPost],
    ['the comment form', { tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: 'gh pr comment 106 --body-file /home/tester/agents/output/PR-106.md' } }],
  ]
  for (const [name, denial] of shapes) {
    const h = await harness()
    try {
      await h.report(106)
      const run = await settledWith(h, [denial], askedAboutIt())
      assert.equal(run.status, 'done', name)
      assert.equal(run.note, null, name)
      assert.equal(doneText(run, false), 'Clean · post not made', name)
      const result = run.result as ReviewResult
      assert.equal(result.notPostedReason, 'postBlocked', name)
      assert.equal(result.posted, null, name)
      // nothing waits on an answer, and the report stays named
      assert.equal(result.question, null, name)
      assert.equal(result.report, '~/agents/output/PR-106.md', name)
      assert.equal(result.verdict, 'clean', name)
    } finally {
      await h.cleanup()
    }
  }
})

test('a worker that says the post was blocked is read the same way, however it ended', async () => {
  const results: [string, Record<string, unknown>, unknown[]][] = [
    ['done, as the contract says', reviewResult({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'postBlocked' }), []],
    ['done with the denial on record', reviewResult({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'postBlocked' }), [deniedPost]],
    ['stopped to ask', askedAboutIt({ notPostedReason: 'postBlocked' }), []],
    ['failed over it', reviewResult({ status: 'failed', error: 'the post was refused', verdict: 'clean', findings: [], posted: null, notPostedReason: null }), [deniedPost]],
  ]
  for (const [name, result, denials] of results) {
    const h = await harness()
    try {
      await h.report(106)
      const run = await settledWith(h, denials, result)
      assert.equal(run.status, 'done', name)
      assert.equal((run.result as ReviewResult).notPostedReason, 'postBlocked', name)
    } finally {
      await h.cleanup()
    }
  }
})

test('any other denial still fails the run as permissionDenied: a guarantee about every denied call but the post', async () => {
  const write = { tool_name: 'Write', tool_use_id: 'w1', tool_input: { file_path: '/home/tester/agents/output/PR-106.md' } }
  const cases: [string, unknown[], Record<string, unknown>, Partial<StartRequest>, boolean][] = [
    ['a denied report write beside the denied post', [deniedPost, write], askedAboutIt(), {}, true],
    ['another command', [{ tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: 'gh pr merge 106 --squash' } }], askedAboutIt(), {}, true],
    ['a command that only mentions the post', [{ tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: 'grep "gh pr review" notes.md' } }], askedAboutIt(), {}, true],
    ['a denial with no command on record', [{ tool_name: 'Bash', tool_use_id: 'b1' }], askedAboutIt(), {}, true],
    ['a subagent\'s brief', [{ tool_name: 'Task', tool_use_id: 't1', tool_input: { prompt: 'gh pr review 106 --approve' } }], askedAboutIt(), {}, true],
    ['a post denied on a --no-post run', [deniedPost], askedAboutIt(), { args: ['106', '--no-post'] }, true],
    ['a post denied on a stack review, which never posts by itself', [deniedPost], askedAboutIt({ command: 'review-stack', target: { repo: scenario.repo, stack: [106], top: 106 } }), { command: 'review-stack' }, true],
    ['a review that wrote no verdict', [deniedPost], askedAboutIt({ verdict: null }), {}, true],
    ['a review that read no commit', [deniedPost], askedAboutIt({ reviewed: null }), {}, true],
    ['a review that names no report', [deniedPost], askedAboutIt({ report: null }), {}, true],
    ['a report that is not on disk', [deniedPost], askedAboutIt(), {}, false],
    ['a result that says it would never post', [deniedPost], askedAboutIt({ notPostedReason: 'noPost' }), {}, true],
    ['a result that says the post landed', [deniedPost], reviewResult({ verdict: 'clean', findings: [], posted: { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/106#pullrequestreview-1' } }), {}, true],
  ]
  for (const [name, denials, result, start, reported] of cases) {
    const h = await harness()
    try {
      if (reported) await h.report(106)
      const run = await settledWith(h, denials, result, start)
      assert.equal(run.status, 'failed', name)
      assert.match(run.note ?? '', /^permissionDenied:/, name)
      assert.equal(doneText(run, false), 'Failed · permission denied', name)
    } finally {
      await h.cleanup()
    }
  }
})

test('a question with no denied post stays a question', async () => {
  const h = await harness()
  try {
    await h.report(106)
    const run = await settledWith(h, [], askedAboutIt({ question: 'Which base should this use?' }))
    assert.equal(run.status, 'needsInput')
    assert.equal(run.result?.question, 'Which base should this use?')
    assert.equal(doneText(run, false), 'Needs your answer')
  } finally {
    await h.cleanup()
  }
})

// the cell's offer of the post, from an invented run that finished at the fixture PR's head

const blockedRow = async (patch: Record<string, unknown> = {}, run: Partial<Run> = {}, number = 106): Promise<{ pr: RawOpenPr, row: Run }> => {
  const pr = await prOf(number)
  const result = reviewResult({
    target: { repo: scenario.repo, pr: number }, reviewed: { kind: 'commit', sha: pr.headRefOid }, verdict: 'clean', findings: [], ci: 'green', posted: null, notPostedReason: 'postBlocked', report: `~/agents/output/PR-${number}.md`, ...patch,
  }) as unknown as RunResultJson
  return { pr, row: runRow({ number, args: [String(number)], status: 'done', finishedAt: '2026-10-26T14:03:00Z', result, reportHash: 'c'.repeat(64), ...run }) }
}

test('the cell offers the post for a blocked run, in the form the findings and CI select', async () => {
  const config = baseConfig()
  const form = async (patch: Record<string, unknown>, run: Partial<Run> = {}): Promise<unknown> => {
    const { pr, row } = await blockedRow(patch, run)
    return agentCell(pr, config, row, undefined).postOffer?.form
  }
  assert.equal(await form({}), 'approve')
  assert.equal(await form({ ci: 'none' }), 'approve')
  assert.equal(await form({ verdict: 'changesRequested' }), 'requestChanges')
  assert.equal(await form({ verdict: 'changesRequested', ci: 'failed' }), 'requestChanges')
  // never an approval that CI did not earn
  assert.equal(await form({ ci: 'failed' }), 'comment')
  assert.equal(await form({ ci: 'pending' }), 'comment')
  assert.equal(await form({ ci: null }), 'comment')
  const dependabot = { command: 'review-dependabot' }
  assert.equal(await form({ command: 'review-dependabot', recommendation: 'approve' }, dependabot), 'approve')
  assert.equal(await form({ command: 'review-dependabot', recommendation: 'approve', ci: 'failed' }, dependabot), 'comment')
  assert.equal(await form({ command: 'review-dependabot', recommendation: 'hold' }, dependabot), 'comment')
  assert.equal(await form({ command: 'review-dependabot', verdict: 'changesRequested', recommendation: 'fixBeforeMerge' }, dependabot), 'requestChanges')
  const { pr, row } = await blockedRow()
  assert.deepEqual(agentCell(pr, config, row, undefined).postOffer, {
    runId: 7, form: 'approve', report: 'PR-106.md', reportPath: '~/agents/output/PR-106.md', headSha: pr.headRefOid, repo: scenario.repo, viewer: scenario.viewer,
    command: `gh pr review 106 --repo ${scenario.repo} --approve --body-file ~/agents/output/PR-106.md`,
  })
})

test('a Dependabot comment would leave an earlier approval standing, so it requests changes as the prompt does', async () => {
  const config = baseConfig()
  const { pr, row } = await blockedRow({ command: 'review-dependabot', recommendation: 'hold' }, { command: 'review-dependabot' })
  const approvedEarlier: RawOpenPr = { ...pr, latestReviews: { nodes: [{ author: { login: scenario.viewer }, state: 'APPROVED', submittedAt: '2026-10-20T10:00:00Z', commit: { oid: '0'.repeat(40) } }] } } as unknown as RawOpenPr
  assert.equal(agentCell(approvedEarlier, config, row, undefined).postOffer?.form, 'requestChanges')
})

test('nothing but a blocked review of this PR, at its head, is offered the post', async () => {
  const config = baseConfig()
  const offer = async (patch: Record<string, unknown>, run: Partial<Run> = {}): Promise<unknown> => {
    const { pr, row } = await blockedRow(patch, run)
    return agentCell(pr, config, row, undefined).postOffer
  }
  assert.ok((await offer({})) !== null)
  const cases: [string, Record<string, unknown>, Partial<Run>][] = [
    ['the run\'s own flags forbid a post, whatever its result says', {}, { args: ['106', '--no-post'] }],
    ['a stack review', { command: 'review-stack' }, { command: 'review-stack' }],
    ['a run still going', {}, { status: 'running' }],
    ['a failed run', {}, { status: 'failed', note: 'permissionDenied: Bash' }],
    ['a post that landed', { posted: { form: 'approve', url: 'https://example.test/r/1' } }, {}],
    ['a post that was never blocked', { notPostedReason: 'noPost' }, {}],
    ['a failed gh', { notPostedReason: 'ghFailed' }, {}],
    ['another PR\'s result', { target: { repo: scenario.repo, pr: 107 } }, {}],
    ['another repository\'s result', { target: { repo: 'other-org/other-repo', pr: 106 } }, {}],
    ['a run of another repository', {}, { repo: 'other-org/other-repo' }],
    ['no target', { target: null }, {}],
    ['a report with another name', { report: '~/agents/output/PR-1060.md' }, {}],
    ['a report out of the folder', { report: '~/.ssh/PR-106.md/../id_rsa' }, {}],
    ['a report outside the reports folder under its own name', { report: '~/.ssh/PR-106.md' }, {}],
    ['a review with no verdict', { verdict: null }, {}],
    ['a short SHA', { reviewed: { kind: 'commit', sha: 'f00dfac' } }, {}],
    ['an empty SHA', { reviewed: { kind: 'commit', sha: '' } }, {}],
    ['a head that has moved', { reviewed: { kind: 'commit', sha: '0123456789abcdef0123456789abcdef01234567' } }, {}],
    ['a run that recorded no report of its own', {}, { reportHash: null }],
    ['a post already begun', {}, { postAttemptedAt: '2026-10-26T14:04:00Z' }],
  ]
  for (const [name, patch, run] of cases) assert.equal(await offer(patch, run), null, name)
  // the viewer's own PR never posts, and a head already reviewed needs no second post
  const own = await blockedRow({}, {}, 104)
  assert.equal(agentCell(own.pr, config, own.row, undefined).postOffer, null)
  const { pr, row } = await blockedRow()
  const reviewed: RawOpenPr = { ...pr, latestReviews: { nodes: [{ author: { login: scenario.viewer }, state: 'APPROVED', submittedAt: '2026-10-20T10:00:00Z', commit: { oid: pr.headRefOid } }] } } as unknown as RawOpenPr
  assert.equal(agentCell(reviewed, config, row, undefined).postOffer, null)
  assert.equal(agentCell(pr, config, undefined, undefined).postOffer, null)
})

// what a denied command runs, read as a shell would read it: only the denied call's own command decides, and only one gh pr review or gh pr comment on this run's PR, with nothing around it, is its post

const deniedBash = (command: string): Record<string, unknown> => ({ tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command } })

test('a denied command that only mentions the post is not a denied post, wherever the mention sits', async () => {
  const mentions: [string, string][] = [
    ['after a separator in double quotes', 'grep "first; gh pr review 106 --approve" notes.md'],
    ['after a separator in single quotes', 'echo \'done && gh pr comment 106 --body-file report.md\''],
    ['on its own line in a quoted message', 'git commit -m "a note\ngh pr review 106 --approve"'],
    ['in a quoted script', 'bash -c \'cd /tmp; gh pr review 106 --approve\''],
    ['after an escaped separator', 'echo first \\; gh pr review 106 --approve'],
    ['in a comment', 'echo first # later; gh pr review 106 --approve'],
    ['in a here-document', 'cat <<EOF\ngh pr review 106 --approve\nEOF'],
    ['in a substitution', 'echo "$(true; gh pr review 106 --approve)"'],
    ['in ANSI-C quotes', 'echo $\'a\\\'; gh pr review 106 #\''],
    ['behind a quote that never closes', 'echo "first; gh pr review 106 --approve'],
    ['as a redirect target', 'echo first >& gh pr review 106'],
  ]
  for (const [name, command] of mentions) {
    const h = await harness()
    try {
      await h.report(106)
      const run = await settledWith(h, [deniedBash(command)], askedAboutIt())
      assert.equal(run.status, 'failed', name)
      assert.match(run.note ?? '', /^permissionDenied:/, name)
      assert.notEqual((run.result as ReviewResult).notPostedReason, 'postBlocked', name)
    } finally {
      await h.cleanup()
    }
  }
})

test('a denied post counts only as the command the prompts write, on this run\'s own PR', async () => {
  const others: [string, string][] = [
    ['another PR', 'gh pr review 999 --approve --body-file report.md'],
    ['no number at all', 'gh pr review --approve --body-file report.md'],
    ['a number that is not the first argument', 'gh pr review --approve 106'],
    ['a longer number that starts with this one', 'gh pr review 1060 --approve'],
  ]
  for (const [name, command] of others) {
    const h = await harness()
    try {
      await h.report(106)
      const run = await settledWith(h, [deniedBash(command)], askedAboutIt())
      assert.equal(run.status, 'failed', name)
      assert.match(run.note ?? '', /^permissionDenied:/, name)
    } finally {
      await h.cleanup()
    }
  }
})

test('a denied command with anything around the post is the generic denial the worker reported, not a denied post', async () => {
  const compounds: [string, string][] = [
    ['a destructive part before it', 'rm important-file && gh pr review 106 --approve'],
    ['a destructive part after it', 'gh pr review 106 --approve && rm important-file'],
    ['a fallback after it', 'gh pr review 106 --approve || rm important-file'],
    ['a semicolon before it', 'rm important-file; gh pr review 106 --approve'],
    ['a semicolon after it', 'gh pr review 106 --approve; rm important-file'],
    ['a semicolon with nothing after it', 'gh pr review 106 --approve;'],
    ['a pipe into it', 'cat notes.md | gh pr review 106 --approve --body-file -'],
    ['a pipe out of it', 'gh pr review 106 --approve | tee /tmp/out'],
    ['a line before it', 'rm important-file\ngh pr review 106 --approve'],
    ['a line after it', 'gh pr review 106 --approve\nrm important-file'],
    ['a note on the line before it', '# the approval\ngh pr review 106 --approve'],
    ['sent to the background', 'gh pr review 106 --approve &'],
    ['a background job before it', 'rm important-file & gh pr review 106 --approve'],
    ['a change of directory', 'cd /home/tester/worktrees/orbit-106 && gh pr review 106 --approve --body-file report.md'],
    ['a read of CI', 'gh pr checks 106 | grep -vc pass; gh pr review 106 --approve --body-file report.md'],
    ['two posts on this PR', 'gh pr review 106 --approve; gh pr comment 106 --body-file report.md'],
    ['this PR and another', 'gh pr review 106 --approve; gh pr comment 999 --body-file report.md'],
    ['a subshell', '(gh pr review 106 --approve)'],
    ['a group', '{ gh pr review 106 --approve; }'],
    ['a substitution in its arguments', 'gh pr review 106 --approve --body "$(rm important-file)"'],
    ['backticks in its arguments', 'gh pr review 106 --approve --body `rm important-file`'],
    ['a process substitution', 'gh pr review 106 --approve --body-file <(rm important-file)'],
    ['a command in front of it', 'env gh pr review 106 --approve'],
    ['a quoted mention before the real post', 'echo "gh pr review 106" && gh pr review 106 --approve --body-file report.md'],
  ]
  for (const [name, command] of compounds) {
    const h = await harness()
    try {
      await h.report(106)
      // even a worker that called the whole call a blocked post, which is its own reading
      for (const result of [askedAboutIt(), reviewResult({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'postBlocked' })]) {
        const run = await settledWith(h, [deniedBash(command)], result)
        assert.equal(run.status, 'failed', name)
        assert.equal(run.note, 'permissionDenied: Bash', name)
        assert.equal(doneText(run, false), 'Failed · permission denied', name)
        assert.equal((run.result as ReviewResult).notPostedReason, (result as { notPostedReason: unknown }).notPostedReason, name)
        assert.equal(agentCell(await prOf(106), baseConfig(), run, undefined).postOffer, null, name)
      }
    } finally {
      await h.cleanup()
    }
  }
})

test('a denied post alone counts, however the shell spells that one command', async () => {
  const posts: [string, string][] = [
    ['alone', 'gh pr review 106 --approve --body-file report.md'],
    ['the comment form', 'gh pr comment 106 --body-file report.md'],
    ['with a variable before it', 'GH_PROMPT_DISABLED=1 gh pr review 106 --approve --body-file report.md'],
    ['with a quoted body file', 'gh pr review 106 --approve --body-file "/home/tester/my reports/PR-106.md"'],
    ['with a quoted number', 'gh pr review "106" --approve --body-file report.md'],
    ['with lines inside a quoted body', 'gh pr comment 106 --body "first line\nsecond line; and more"'],
    ['with the repository named', `gh pr review 106 -R ${scenario.repo} --approve --body-file report.md`],
    ['continued on the next line', 'gh pr review 106 \\\n  --approve --body-file report.md'],
    ['with its errors redirected', 'gh pr review 106 --approve --body-file report.md 2>&1'],
    ['with a note after it', 'gh pr review 106 --approve --body-file report.md # the approval'],
    ['with a line ending after it', 'gh pr review 106 --approve --body-file report.md\n'],
    ['with spaces around it', '  gh pr review 106 --approve --body-file report.md  '],
  ]
  for (const [name, command] of posts) {
    const h = await harness()
    try {
      await h.report(106)
      const run = await settledWith(h, [deniedBash(command)], askedAboutIt())
      assert.equal(run.status, 'done', name)
      assert.equal(run.note, null, name)
      assert.equal((run.result as ReviewResult).notPostedReason, 'postBlocked', name)
    } finally {
      await h.cleanup()
    }
  }
})

test('two denials count only when each is a lone post on this run\'s own PR', async () => {
  const lone = deniedBash('gh pr review 106 --approve --body-file report.md')
  const compound = deniedBash('rm important-file && gh pr review 106 --approve')
  const judged = async (denials: unknown[]): Promise<Run> => {
    const h = await harness()
    try {
      await h.report(106)
      return await settledWith(h, denials, askedAboutIt())
    } finally {
      await h.cleanup()
    }
  }
  assert.equal((await judged([lone, lone])).status, 'done')
  assert.equal((await judged([lone, compound])).status, 'failed')
  assert.equal((await judged([compound, lone])).status, 'failed')
})

test('a result the worker marked ghFailed never reads as a blocked post, whatever was denied after it', async () => {
  const marked = (patch: Record<string, unknown>): Record<string, unknown> => reviewResult({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'ghFailed', error: 'gh pr review: HTTP 502', ...patch })
  const results: [string, Record<string, unknown>][] = [
    ['finished', marked({})],
    ['failed', marked({ status: 'failed' })],
    ['stopped to ask', marked({ status: 'needsInput', question: 'The post failed. Try again?', error: null })],
  ]
  for (const [name, result] of results) {
    const h = await harness()
    try {
      await h.report(106)
      const run = await settledWith(h, [deniedPost], result)
      assert.equal(run.status, 'failed', name)
      assert.match(run.note ?? '', /^permissionDenied:/, name)
      assert.equal((run.result as ReviewResult).notPostedReason, 'ghFailed', name)
      assert.equal(agentCell(await prOf(106), baseConfig(), run, undefined).postOffer, null, name)
    } finally {
      await h.cleanup()
    }
  }
})

// the report a run may post is the one it finished with

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

test('a run records the hash of the report it finished with, and a re-read records the report it then reads', async () => {
  const h = await harness()
  try {
    await h.report(106)
    const reportFile = join(h.home, 'agents', 'output', 'PR-106.md')
    const blocked = await settledWith(h, [deniedPost], askedAboutIt())
    // the report is hashed as it stands once its ## Findings section is rendered from the run's findings list
    const written = await readFile(reportFile, 'utf8')
    assert.equal(written, 'Reviewed commit: `x` @ `f00dfac`\n\n## Findings\n\nNo actionable findings.\n\n---\n')
    assert.equal(blocked.reportHash, sha256(written))
    assert.equal(h.cache.getRun(blocked.id)?.reportHash, sha256(written))
    assert.equal(blocked.postAttemptedAt, null)
  } finally {
    await h.cleanup()
  }
  const again = await harness()
  try {
    await again.report(106)
    const denied = await deniedRun(again)
    const reportFile = join(again.home, 'agents', 'output', 'PR-106.md')
    await writeFile(reportFile, 'Reviewed commit: `x` @ `f00dfac`\n\nThe finished report.\n')
    await writeFile(join(again.launch.children.at(-1)!.runDir, 'result.json'), JSON.stringify(reviewResult({ verdict: 'clean', findings: [], posted: null, notPostedReason: 'postBlocked' })))
    const read = await again.launcher.reread(denied.id)
    assert.equal(read.status, 'done')
    assert.equal(read.reportHash, sha256('Reviewed commit: `x` @ `f00dfac`\n\nThe finished report.\n'))
  } finally {
    await again.cleanup()
  }
})

test('a blocked post whose report cannot be read at the end records no hash and so is offered nothing', async () => {
  const launch = fakeLaunch({ fs: { readFile: async (path) => path.endsWith('PR-106.md') ? null : readFile(path, 'utf8').catch(() => null) } })
  const h = await harness({ launch })
  try {
    await h.report(106)
    const run = await settledWith(h, [deniedPost], askedAboutIt())
    assert.equal((run.result as ReviewResult).notPostedReason, 'postBlocked')
    assert.equal(run.reportHash, null)
  } finally {
    await h.cleanup()
  }
})

// a post begun and never recorded: its fate is unknown, which ghFailed already says

test('a blocked run whose post was begun and never recorded reads as a post that failed and offers nothing', async () => {
  const config = baseConfig()
  const { pr, row } = await blockedRow({}, { postAttemptedAt: '2026-10-26T14:04:00Z' })
  const cell = agentCell(pr, config, row, undefined)
  assert.equal(cell.text, 'Clean · post failed')
  assert.equal(cell.result?.kind === 'review' && cell.result.notPostedReason, 'ghFailed')
  assert.equal(cell.postOffer, null)
  assert.equal((runView(row).result as ReviewResult).notPostedReason, 'ghFailed')
  // the row itself still holds what the worker's result said
  assert.equal((row.result as ReviewResult).notPostedReason, 'postBlocked')
  // once the post is on record the mark changes nothing
  const posted = await blockedRow({ posted: { form: 'approve', url: 'https://example.test/r/1' }, notPostedReason: null }, { postAttemptedAt: '2026-10-26T14:04:00Z' })
  assert.equal(agentCell(posted.pr, config, posted.row, undefined).text, 'Approved')
  assert.equal((runView(posted.row).result as ReviewResult).notPostedReason, null)
  // and with no mark the run reads as before
  const clean = await blockedRow()
  assert.equal(agentCell(clean.pr, config, clean.row, undefined).text, 'Clean · post not made')
  assert.equal((runView(clean.row).result as ReviewResult).notPostedReason, 'postBlocked')
})

test('a failure the scheduler has spoken about keeps its kind, and worktreeFailed has words of its own', () => {
  assert.equal(noteKind('failedTwice: noResult: the runner exited'), 'noResult')
  assert.equal(noteKind('postUnknown: spawnFailed: no such file'), 'spawnFailed')
  assert.equal(noteKind('worktreeFailed: git fetch failed'), 'worktreeFailed')
  assert.equal(doneText({ status: 'failed', result: null, note: 'worktreeFailed: git fetch failed' }, false), 'Failed · no worktree')
  assert.equal(doneText({ status: 'skipped', result: null, note: 'closed' }, false), 'Skipped')
})

test('a Codex sandbox takes the git roots a worktree run names, in place of <cwd>/.git', () => {
  const spec = { cwd: '/w/run-1', runDir: '/r/1', reportsDir: '/o', worktreesDir: '/t' }
  const roots = (args: string[]): string[] => args.flatMap((arg, index) => args[index - 1] === '--add-dir' ? [arg] : [])
  assert.deepEqual(roots(codexSandboxArgs(spec)), ['/w/run-1/.git', '/r/1', '/o', '/t'])
  assert.deepEqual(roots(codexSandboxArgs({ ...spec, gitRoots: ['/c/.git', '/c/.git/worktrees/run-1'] })), ['/c/.git', '/c/.git/worktrees/run-1', '/r/1', '/o', '/t'])
})

// the stored report of an auto-review run that ran with --no-post (section 10, Posting): the post button's offer, from an invented run

const storedRow = async (patch: Record<string, unknown> = {}, run: Partial<Run> = {}, number = 106): Promise<{ pr: RawOpenPr, row: Run }> => {
  const pr = await prOf(number)
  const result = reviewResult({
    target: { repo: scenario.repo, pr: number }, reviewed: { kind: 'commit', sha: pr.headRefOid }, verdict: 'clean', findings: [], ci: 'green', posted: null, notPostedReason: 'noPost', report: `~/agents/output/PR-${number}.md`, ...patch,
  }) as unknown as RunResultJson
  return { pr, row: runRow({ number, args: [String(number), '--no-post'], status: 'done', finishedAt: '2026-10-26T14:03:00Z', result, reportHash: 'c'.repeat(64), origin: 'auto', posting: false, ...run }) }
}

test('the cell offers a stored report\'s buttons by its recommendation: the recommended form then Comment, and Comment alone for a comment, whatever CI says', async () => {
  const config = baseConfig()
  const forms = async (patch: Record<string, unknown>, run: Partial<Run> = {}): Promise<unknown> => {
    const { pr, row } = await storedRow(patch, run)
    return agentCell(pr, config, row, undefined).storedOffer?.forms
  }
  assert.deepEqual(await forms({}), ['approve', 'comment'])
  assert.deepEqual(await forms({ verdict: 'changesRequested' }), ['requestChanges', 'comment'])
  // CI is shown, never a block: a red, pending, or unknown CI still offers the approval the report recommends
  assert.deepEqual(await forms({ ci: 'failed' }), ['approve', 'comment'])
  assert.deepEqual(await forms({ ci: 'pending' }), ['approve', 'comment'])
  assert.deepEqual(await forms({ ci: null }), ['approve', 'comment'])
  assert.deepEqual(await forms({ verdict: 'changesRequested', ci: 'failed' }), ['requestChanges', 'comment'])
  const dependabot = { command: 'review-dependabot' }
  assert.deepEqual(await forms({ command: 'review-dependabot', recommendation: 'approve' }, dependabot), ['approve', 'comment'])
  assert.deepEqual(await forms({ command: 'review-dependabot', recommendation: 'approve', ci: 'failed' }, dependabot), ['approve', 'comment'])
  assert.deepEqual(await forms({ command: 'review-dependabot', recommendation: 'hold' }, dependabot), ['comment'])
  assert.deepEqual(await forms({ command: 'review-dependabot', recommendation: 'doNotMerge' }, dependabot), ['comment'])
  assert.deepEqual(await forms({ command: 'review-dependabot', verdict: 'changesRequested', recommendation: 'fixBeforeMerge' }, dependabot), ['requestChanges', 'comment'])
  const { pr, row } = await storedRow()
  assert.deepEqual(agentCell(pr, config, row, undefined).storedOffer, {
    runId: 7, forms: ['approve', 'comment'], report: 'PR-106.md', reportPath: '~/agents/output/PR-106.md', reviewedSha: pr.headRefOid, headSha: pr.headRefOid, repo: scenario.repo, viewer: scenario.viewer,
    ci: 'green',
    commands: {
      approve: `gh pr review 106 --repo ${scenario.repo} --approve --body-file ~/agents/output/PR-106.md`,
      comment: `gh pr comment 106 --repo ${scenario.repo} --body-file ~/agents/output/PR-106.md`,
    },
  })
  // a stored report is not a blocked post, and a blocked post is not a stored report
  assert.equal(agentCell(pr, config, row, undefined).postOffer, null)
  const blocked = await blockedRow()
  assert.equal(agentCell(blocked.pr, config, blocked.row, undefined).storedOffer, null)
})

test('a Dependabot hold would leave an earlier approval standing, so the stored report recommends requesting changes, as the prompt does', async () => {
  const config = baseConfig()
  const { pr, row } = await storedRow({ command: 'review-dependabot', recommendation: 'hold' }, { command: 'review-dependabot' })
  const approvedEarlier: RawOpenPr = { ...pr, latestReviews: { nodes: [{ author: { login: scenario.viewer }, state: 'APPROVED', submittedAt: '2026-10-20T10:00:00Z', commit: { oid: '0'.repeat(40) } }] } } as unknown as RawOpenPr
  assert.deepEqual(agentCell(approvedEarlier, config, row, undefined).storedOffer?.forms, ['requestChanges', 'comment'])
})

test('the stored offer names the PR\'s current CI state from the cache: green, pending, failed, or none', async () => {
  const config = baseConfig()
  // the same reading the offer uses, on fixture PRs that exercise each state; 115 has only canceled checks, which are not a pass
  assert.equal(ciStateOf(await prOf(112)), 'pending')
  assert.equal(ciStateOf(await prOf(109)), 'failed')
  assert.equal(ciStateOf(await prOf(115)), 'failed')
  assert.equal(ciStateOf(await prOf(108)), 'none')
  assert.equal(ciStateOf(await prOf(106)), 'green')
  for (const [number, ci] of [[112, 'pending'], [106, 'green']] as const) {
    const { pr, row } = await storedRow({}, {}, number)
    assert.equal(agentCell(pr, config, row, undefined).storedOffer?.ci, ci)
  }
})

test('nothing but a finished --no-post auto-review of this PR, with its report on record, is offered the post button', async () => {
  const config = baseConfig()
  const offer = async (patch: Record<string, unknown>, run: Partial<Run> = {}, number = 106): Promise<unknown> => {
    const { pr, row } = await storedRow(patch, run, number)
    return agentCell(pr, config, row, undefined).storedOffer
  }
  assert.ok((await offer({})) !== null)
  // a head that moved is still offered: the page confirms it
  const moved = await offer({ reviewed: { kind: 'commit', sha: '0123456789abcdef0123456789abcdef01234567' } }) as { reviewedSha: string, headSha: string } | null
  assert.equal(moved?.reviewedSha, '0123456789abcdef0123456789abcdef01234567')
  assert.notEqual(moved?.headSha, moved?.reviewedSha)
  const cases: [string, Record<string, unknown>, Partial<Run>][] = [
    ['a manual run', {}, { origin: 'manual' }],
    ['a run that was allowed to post', {}, { args: ['106'] }],
    ['a posted run', { posted: { form: 'approve', url: 'https://example.test/r/1' }, notPostedReason: null }, {}],
    ['a refused post, which Post it owns', { notPostedReason: 'postBlocked' }, {}],
    ['a failed gh whose post from Pit View was begun', { notPostedReason: 'ghFailed' }, { postAttemptedAt: '2026-10-26T14:04:00Z' }],
    ['a run waiting for an answer', { notPostedReason: 'awaitingAnswer' }, { status: 'needsInput' }],
    ['a run still going', {}, { status: 'running' }],
    ['a run that failed before writing a report', { verdict: null, report: null, reviewed: null }, { status: 'failed', note: 'noResult' }],
    ['a failed run that kept a result', {}, { status: 'failed' }],
    ['a stopped run', {}, { status: 'stopped' }],
    ['a stack review', { command: 'review-stack' }, { command: 'review-stack' }],
    ['a sweep', { command: 'review-dependabot-sweep' }, { command: 'review-dependabot-sweep' }],
    ['another PR\'s result', { target: { repo: scenario.repo, pr: 107 } }, {}],
    ['another repository\'s result', { target: { repo: 'other-org/other-repo', pr: 106 } }, {}],
    ['a run of another repository', {}, { repo: 'other-org/other-repo' }],
    ['no target', { target: null }, {}],
    ['a report with another name', { report: '~/agents/output/PR-1060.md' }, {}],
    ['a report out of the folder', { report: '~/.ssh/PR-106.md' }, {}],
    ['a review with no verdict', { verdict: null }, {}],
    ['a short SHA', { reviewed: { kind: 'commit', sha: 'f00dfac' } }, {}],
    ['no reviewed commit', { reviewed: null }, {}],
    ['a run that recorded no report of its own', {}, { reportHash: null }],
    ['a post already begun', {}, { postAttemptedAt: '2026-10-26T14:04:00Z' }],
  ]
  for (const [name, patch, run] of cases) assert.equal(await offer(patch, run), null, name)
  // the viewer's own PR never posts, whatever the result says
  assert.equal(await offer({}, {}, 104), null)
  assert.equal(await offer({ notPostedReason: 'ownPr' }, {}, 104), null)
  const { pr, row } = await storedRow()
  // a head the viewer has already approved or requested changes on needs no second post
  const reviewed: RawOpenPr = { ...pr, latestReviews: { nodes: [{ author: { login: scenario.viewer }, state: 'APPROVED', submittedAt: '2026-10-20T10:00:00Z', commit: { oid: pr.headRefOid } }] } } as unknown as RawOpenPr
  assert.equal(agentCell(reviewed, config, row, undefined).storedOffer, null)
  assert.equal(agentCell(pr, config, undefined, undefined).storedOffer, null)
  // a run that only commented leaves the head open to a post
  const commented: RawOpenPr = { ...pr, latestReviews: { nodes: [{ author: { login: scenario.viewer }, state: 'COMMENTED', submittedAt: '2026-10-20T10:00:00Z', commit: { oid: pr.headRefOid } }] } } as unknown as RawOpenPr
  assert.ok(agentCell(commented, config, row, undefined).storedOffer !== null)
})

test('the offers a PR has now come from one derivation that the cell and the server share: only the run its cell is about is named, so an older run, or one a newer stack run covers, offers nothing', async () => {
  const config = baseConfig()
  const { pr, row } = await storedRow()
  const same = currentOffers(pr, config, row, undefined)
  const cell = agentCell(pr, config, row, undefined)
  assert.equal(same.runId, 7)
  assert.deepEqual(same.storedOffer, cell.storedOffer)
  assert.deepEqual(same.postOffer, cell.postOffer)
  assert.ok(same.storedOffer !== null)
  // a newer run of the same PR with no report yet takes the offer from the older run, which the cell and the derivation agree on
  const newer = runRow({ id: 8, number: 106, args: ['106', '--no-post'], status: 'running', origin: 'auto' })
  const current = currentOffers(pr, config, newer, undefined)
  assert.deepEqual([current.runId, current.storedOffer, current.postOffer], [8, null, null])
  assert.equal(agentCell(pr, config, newer, undefined).storedOffer, null)
  // a stack run that covers the PR and is newer than its own run is the run the cell is about
  const stack = runRow({ id: 9, number: 112, command: 'review-stack', args: ['112'], status: 'running' })
  const covered = currentOffers(pr, config, row, stack)
  assert.deepEqual([covered.runId, covered.storedOffer], [9, null])
  assert.equal(agentCell(pr, config, row, undefined, null, null, stack).storedOffer, null)
  // a stack run older than the PR's own latest run covers nothing
  assert.deepEqual(currentOffers(pr, config, row, runRow({ id: 3, number: 112, command: 'review-stack', args: ['112'], status: 'running' })).storedOffer, same.storedOffer)
  // your own PR is offered nothing, however fresh the run
  const mine = await storedRow({}, {}, 104)
  assert.equal(currentOffers(mine.pr, config, mine.row, undefined).storedOffer, null)
})

// the stored report's fallback (section 10, Posting): a latest run with no usable result gives the offer back to the newest earlier run that finished with one, through the real offers

test('a latest run that stopped, failed, or ended with no result leaves the offer with the newest earlier auto-review run whose stored report is still valid, named by run and reviewed commit', async () => {
  const config = baseConfig()
  const { pr, row: auto } = await storedRow({}, { id: 5 })
  const sha = pr.headRefOid.toLowerCase()
  for (const status of ['stopped', 'failed', 'done'] as const) {
    const latest = runRow({ id: 8, number: 106, args: ['106'], status, finishedAt: '2026-10-26T14:30:00Z', result: null })
    const offers = currentOffers(pr, config, latest, undefined, [latest, auto])
    assert.equal(offers.runId, 8, status)
    assert.equal(offers.storedOffer?.runId, 5, status)
    assert.equal(offers.storedOffer?.reviewedSha, sha, status)
    assert.deepEqual(offers.storedOffer?.forms, ['approve', 'comment'], status)
    const cell = agentCell(pr, config, latest, undefined, null, null, undefined, [latest, auto])
    assert.equal(cell.runId, 8, status)
    assert.deepEqual(cell.storedOffer, offers.storedOffer, status)
  }
  // the earlier run's own offer is unchanged by being offered from behind
  assert.deepEqual(currentOffers(pr, config, auto, undefined, [auto]).storedOffer, currentOffers(pr, config, runRow({ id: 8, status: 'stopped' }), undefined, [runRow({ id: 8, status: 'stopped' }), auto]).storedOffer)
})

test('the latest run keeps priority when it has its own offer, and a newer run that is queued, running, or waiting for an answer offers nothing', async () => {
  const config = baseConfig()
  const { pr, row: auto } = await storedRow({}, { id: 5 })
  const own = (await storedRow({}, { id: 8 })).row
  assert.equal(currentOffers(pr, config, own, undefined, [own, auto]).storedOffer?.runId, 8)
  for (const status of ['queued', 'running', 'needsInput'] as const) {
    const latest = runRow({ id: 8, number: 106, args: ['106'], status })
    assert.equal(currentOffers(pr, config, latest, undefined, [latest, auto]).storedOffer, null, status)
    assert.equal(agentCell(pr, config, latest, undefined, null, null, undefined, [latest, auto]).storedOffer, null, status)
  }
  // a stack run that covers the PR is in flight, so it offers nothing either
  const stopped = runRow({ id: 8, number: 106, args: ['106'], status: 'stopped' })
  const stack = runRow({ id: 9, number: 112, command: 'review-stack', args: ['112'], status: 'running' })
  assert.equal(currentOffers(pr, config, stopped, stack, [stopped, auto]).storedOffer, null)
  // a run that finished with a result of its own, even one that posted, took the report file over: nothing older is offered behind it
  const posted = (await storedRow({ posted: { form: 'approve', url: 'https://example.test/x' }, notPostedReason: null }, { id: 7, origin: 'manual', args: ['106'] })).row
  const lastStopped = runRow({ id: 9, number: 106, args: ['106'], status: 'stopped' })
  assert.equal(currentOffers(pr, config, lastStopped, undefined, [lastStopped, posted, auto]).storedOffer, null)
  assert.equal(currentOffers(pr, config, posted, undefined, [posted, auto]).storedOffer, null)
  // a stopped run between skips to the one behind it
  const between = runRow({ id: 6, number: 106, args: ['106'], status: 'stopped' })
  assert.equal(currentOffers(pr, config, lastStopped, undefined, [lastStopped, between, auto]).storedOffer?.runId, 5)
})

test('an earlier run\'s stored report is not offered when its report is not on record, its post began, the viewer has reviewed this head, or the PR is the viewer\'s; a moved head is still offered, with both commits named', async () => {
  const config = baseConfig()
  const stopped = runRow({ id: 8, number: 106, args: ['106'], status: 'stopped' })
  const offered = async (patch: Record<string, unknown>, run: Partial<Run> = {}): Promise<ReturnType<typeof currentOffers>['storedOffer']> => {
    const { pr, row } = await storedRow(patch, { id: 5, ...run })
    return currentOffers(pr, config, stopped, undefined, [stopped, row]).storedOffer
  }
  assert.ok(await offered({}) !== null)
  // no report hash, a post begun, a report path that is not the PR's own, a reviewed commit that is not a full SHA
  assert.equal(await offered({}, { reportHash: null }), null)
  assert.equal(await offered({}, { postAttemptedAt: '2026-10-26T14:10:00Z' }), null)
  assert.equal(await offered({ report: '~/agents/output/PR-999.md' }), null)
  assert.equal(await offered({ reviewed: { kind: 'commit', sha: 'abc1234' } }), null)
  // the head moved after the review: still offered, as today, with the reviewed and current commits both on the offer so the confirmation warns
  const moved = await offered({ reviewed: { kind: 'commit', sha: '0123456789abcdef0123456789abcdef01234567' } })
  assert.equal(moved?.reviewedSha, '0123456789abcdef0123456789abcdef01234567')
  assert.notEqual(moved?.reviewedSha, moved?.headSha)
  // the viewer already approved this head
  const { pr, row } = await storedRow({}, { id: 5 })
  const approved: RawOpenPr = { ...pr, latestReviews: { nodes: [{ author: { login: scenario.viewer }, state: 'APPROVED', submittedAt: '2026-10-20T10:00:00Z', commit: { oid: pr.headRefOid } }] } } as unknown as RawOpenPr
  assert.equal(currentOffers(approved, config, stopped, undefined, [stopped, row]).storedOffer, null)
  // your own PR is offered nothing
  const mine = await storedRow({}, { id: 5 }, 104)
  const mineStopped = runRow({ id: 8, number: 104, args: ['104'], status: 'stopped' })
  assert.equal(currentOffers(mine.pr, config, mineStopped, undefined, [mineStopped, mine.row]).storedOffer, null)
})

// a review that posted nothing because CI had not finished or the head moved (section 10, Posting, Which buttons show): its result names the reason, and its stored report gets the post button whether or not the run was allowed to post

const unpostedReasons = ['ciPending', 'headMoved'] as const
// a run allowed to post: its command carried no --no-post
const allowedToPost: Partial<Run> = { args: ['106'], posting: true }

test('review-result@1 accepts ciPending and headMoved as notPostedReason beside the five, and still rejects any other value', () => {
  for (const reason of ['noPost', 'ownPr', 'awaitingAnswer', 'ghFailed', 'postBlocked', 'ciPending', 'headMoved', null]) {
    const parsed = parseResult(JSON.stringify(reviewResult({ posted: null, notPostedReason: reason })))
    assert.equal(parsed.ok, true, String(reason))
    assert.equal(parsed.ok && (parsed.value as ReviewResult).notPostedReason, reason)
  }
  for (const bad of ['ciRunning', 'ci_pending', 'CIPending', 'headmoved', 'moved', '', 7, false]) {
    const parsed = parseResult(JSON.stringify(reviewResult({ posted: null, notPostedReason: bad })))
    assert.equal(parsed.ok, false, String(bad))
    assert.match(parsed.ok ? '' : parsed.error, /notPostedReason must be one of the nine or null/)
  }
  // a sweep's own reason is about the whole sweep, never one review's CI or head, so it takes neither
  const sweep = { schema: 'pit-crew/sweep-result@1', command: 'review-dependabot-sweep', status: 'done', repo: scenario.repo, counts: { swept: 0, fresh: 0, reused: 0, failed: 0 }, notPostedReason: null, rows: [], mergeOrder: [], summary: null, question: null, error: null }
  for (const reason of unpostedReasons) assert.equal(parseResult(JSON.stringify({ ...sweep, notPostedReason: reason })).ok, false, reason)
})

test('a review that posted nothing because CI had not finished or the head moved offers its stored report, with or without --no-post', async () => {
  const config = baseConfig()
  for (const reason of unpostedReasons) {
    for (const [name, run] of [['allowed to post', allowedToPost], ['run with --no-post', {}]] as [string, Partial<Run>][]) {
      const { pr, row } = await storedRow({ notPostedReason: reason }, run)
      const offer = agentCell(pr, config, row, undefined).storedOffer
      assert.equal(offer?.runId, 7, `${reason}, ${name}`)
      assert.deepEqual(offer?.forms, ['approve', 'comment'], `${reason}, ${name}`)
      assert.equal(offer?.reviewedSha, pr.headRefOid, `${reason}, ${name}`)
      const changes = await storedRow({ notPostedReason: reason, verdict: 'changesRequested' }, run)
      assert.deepEqual(agentCell(changes.pr, config, changes.row, undefined).storedOffer?.forms, ['requestChanges', 'comment'], `${reason}, ${name}`)
      // a stored report is never Post it's
      assert.equal(agentCell(pr, config, row, undefined).postOffer, null, `${reason}, ${name}`)
    }
  }
  // a Dependabot review allowed to post is offered as review-pr is
  const dependabot = await storedRow({ command: 'review-dependabot', recommendation: 'approve', notPostedReason: 'ciPending' }, { ...allowedToPost, command: 'review-dependabot' })
  assert.deepEqual(agentCell(dependabot.pr, config, dependabot.row, undefined).storedOffer?.forms, ['approve', 'comment'])
  // noPost still needs the run to have carried --no-post, as before
  const told = await storedRow({ notPostedReason: 'noPost' }, allowedToPost)
  assert.equal(agentCell(told.pr, config, told.row, undefined).storedOffer, null)
})

// an auto-review whose own post GitHub refused (section 10, Posting, Which buttons show): the result reads ghFailed and no post from Pit View was begun on it, so its mark is off

const refusedGh = { notPostedReason: 'ghFailed', error: 'gh pr review --request-changes failed: GraphQL: Something went wrong while executing your query' }

test('an auto-review whose own post GitHub refused offers its stored report, as the recommended form and Comment, or Comment alone', async () => {
  const config = baseConfig()
  for (const [name, run] of [['allowed to post', allowedToPost], ['run with --no-post', {}]] as [string, Partial<Run>][]) {
    const { pr, row } = await storedRow(refusedGh, run)
    const cell = agentCell(pr, config, row, undefined)
    assert.equal(cell.storedOffer?.runId, 7, name)
    assert.deepEqual(cell.storedOffer?.forms, ['approve', 'comment'], name)
    assert.equal(cell.storedOffer?.reviewedSha, pr.headRefOid, name)
    // a stored report is never Post it's
    assert.equal(cell.postOffer, null, name)
    assert.equal(cell.text, 'Clean · post failed', name)
    assert.equal(cell.result?.kind === 'review' && cell.result.postRefused, true, name)
    const changes = await storedRow({ ...refusedGh, verdict: 'changesRequested' }, run)
    assert.deepEqual(agentCell(changes.pr, config, changes.row, undefined).storedOffer?.forms, ['requestChanges', 'comment'], name)
  }
  // a Dependabot hold recommends a comment, which is then the only button
  const hold = await storedRow({ ...refusedGh, command: 'review-dependabot', recommendation: 'hold' }, { ...allowedToPost, command: 'review-dependabot' })
  assert.deepEqual(agentCell(hold.pr, config, hold.row, undefined).storedOffer?.forms, ['comment'])
  // the CI line comes from the cache as for any stored report
  assert.equal(agentCell(hold.pr, config, hold.row, undefined).storedOffer?.ci, ciStateOf(hold.pr))
})

test('a ghFailed report is offered only when its error shows GitHub refused the post and its mark is off; unknown worker outcomes offer nothing', async () => {
  const config = baseConfig()
  const refused = [
    'gh pr review --request-changes failed: GraphQL: Something went wrong while executing your query. (request id 0000:0000)',
    'gh pr review 106 --approve failed: HTTP 422: Unprocessable Entity',
    'gh pr comment 106 failed: HTTP 403: Resource not accessible by integration',
    'gh pr review failed: HTTP 401: Bad credentials',
    'gh pr review failed: API rate limit exceeded',
  ]
  for (const error of refused) {
    const { pr, row } = await storedRow({ notPostedReason: 'ghFailed', error }, allowedToPost)
    const cell = agentCell(pr, config, row, undefined)
    assert.equal(cell.storedOffer?.runId, 7, error)
    assert.equal(postRefused(row), true, error)
    assert.equal(cell.result?.kind === 'review' && cell.result.postRefused, true, error)
    // with the mark on, the same refusal words offer nothing
    const marked = await storedRow({ notPostedReason: 'ghFailed', error }, { ...allowedToPost, postAttemptedAt: '2026-10-26T14:04:00Z' })
    assert.equal(agentCell(marked.pr, config, marked.row, undefined).storedOffer, null, error)
    assert.equal(postRefused(marked.row), false, error)
  }
  const unknown = [
    'gh pr comment 106 failed: Post "https://api.github.com/repos/example/repo/issues/106/comments": context deadline exceeded',
    'gh pr review 106 --approve failed: request timed out',
    'gh pr review failed: connection reset by peer',
    'gh pr review failed: HTTP 502: Bad Gateway',
    'gh pr review failed: HTTP 500: Internal Server Error',
    'gh pr review failed: GraphQL: HTTP 500: Internal Server Error',
    'gh pr review failed: GraphQL: Something went wrong (timed out)',
    'gh pr review failed: GraphQL: context deadline exceeded',
    'gh pr review failed: GraphQL: unexpected EOF',
    'gh pr review failed: GraphQL: write tcp 10.0.0.1: broken pipe',
    'gh pr review failed: rate limit check failed: request timed out',
    'gh pr review failed: HTTP 401: connection reset by peer',
    'the post did not go through',
    '',
    null,
  ]
  for (const error of unknown) {
    const { pr, row } = await storedRow({ notPostedReason: 'ghFailed', error }, allowedToPost)
    const cell = agentCell(pr, config, row, undefined)
    assert.equal(cell.storedOffer, null, String(error))
    assert.equal(postRefused(row), false, String(error))
    assert.equal(cell.result?.kind === 'review' && cell.result.postRefused, undefined, String(error))
    assert.equal(cell.text, 'Clean · post failed', String(error))
  }
})

test('a refused post\'s report whose head moved is offered with the confirmation that names both heads, Post anyway, and a fresh review', async () => {
  const config = baseConfig()
  const reviewed = '0123456789abcdef0123456789abcdef01234567'
  const { pr, row } = await storedRow({ ...refusedGh, reviewed: { kind: 'commit', sha: reviewed } }, allowedToPost)
  const cell = agentCell(pr, config, row, undefined)
  const offer = cell.storedOffer!
  assert.equal(offer.reviewedSha, reviewed)
  assert.equal(offer.headSha, pr.headRefOid.toLowerCase())
  const ask = storedAskModel({ number: 106, title: 'An invented PR' }, cell, { type: 'storedPost', runId: 7, repo: scenario.repo, viewer: scenario.viewer, headSha: offer.headSha, reviewedSha: reviewed, form: 'approve', ci: offer.ci }, true)
  assert.equal(ask?.headMoved, `New commits since this review: reviewed 0123456, now ${pr.headRefOid.slice(0, 7)}. Post this report as @${scenario.viewer} anyway?`)
  assert.equal(ask?.confirm, 'Post anyway')
  assert.equal(ask?.fresh?.text, 'Start a new review')
})

test('a refused post\'s report is offered nothing with its mark on, for a manual run, on your own PR, with no report on record, once posted, with a post of unknown outcome or on record, or once the viewer reviewed the head', async () => {
  const config = baseConfig()
  const offer = async (patch: Record<string, unknown>, run: Partial<Run> = {}, number = 106): Promise<unknown> => {
    const { pr, row } = await storedRow({ ...refusedGh, ...patch }, { ...allowedToPost, args: [String(number)], ...run }, number)
    return agentCell(pr, config, row, undefined).storedOffer
  }
  assert.ok(await offer({}) !== null)
  const cases: [string, Record<string, unknown>, Partial<Run>][] = [
    ['a post from Pit View begun, whose fate is unknown', {}, { postAttemptedAt: '2026-10-26T14:04:00Z' }],
    ['a manual run', {}, { origin: 'manual' }],
    ['a run that recorded no report of its own', {}, { reportHash: null }],
    ['a posted run', { posted: { form: 'approve', url: 'https://example.test/r/1' }, notPostedReason: null }, {}],
    ['a stack review', { command: 'review-stack' }, { command: 'review-stack' }],
    ['a review with no verdict', { verdict: null }, {}],
  ]
  for (const [name, patch, run] of cases) assert.equal(await offer(patch, run), null, name)
  assert.equal(await offer({}, {}, 104), null, 'your own PR')
  const { pr, row } = await storedRow(refusedGh, allowedToPost)
  assert.equal(currentOffers(pr, config, row, undefined, [row], { unknown: true, heads: new Set() }).storedOffer, null, 'a post of unknown outcome')
  assert.equal(currentOffers(pr, config, row, undefined, [row], { unknown: false, heads: new Set([pr.headRefOid.toLowerCase()]) }).storedOffer, null, 'a post on record at the head')
  const reviewedHead: RawOpenPr = { ...pr, latestReviews: { nodes: [{ author: { login: scenario.viewer }, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-20T10:00:00Z', commit: { oid: pr.headRefOid } }] } } as unknown as RawOpenPr
  assert.equal(agentCell(reviewedHead, config, row, undefined).storedOffer, null, 'the viewer reviewed the head')
  // with its mark on, the run reads as it did: post failed, and nothing says the report was not posted
  const marked = await storedRow(refusedGh, { ...allowedToPost, postAttemptedAt: '2026-10-26T14:04:00Z' })
  const cell = agentCell(marked.pr, config, marked.row, undefined)
  assert.equal(cell.text, 'Clean · post failed')
  assert.equal(cell.result?.kind === 'review' && cell.result.postRefused, undefined)
  assert.equal(postRefused(marked.row), false)
  // a manual run's failed post keeps the reading it had too
  const manual = await storedRow(refusedGh, { ...allowedToPost, origin: 'manual' })
  const manualCell = agentCell(manual.pr, config, manual.row, undefined)
  assert.equal(manualCell.result?.kind === 'review' && manualCell.result.postRefused, undefined)
  assert.equal(postRefused(manual.row), false)
  assert.equal(postRefused((await storedRow(refusedGh, allowedToPost)).row), true)
})

test('a report whose head moved is offered for the commit it reviewed, never as a review of the head now: the offer names both, as a moved head\'s confirmation does', async () => {
  const config = baseConfig()
  const reviewed = '0123456789abcdef0123456789abcdef01234567'
  const { pr, row } = await storedRow({ notPostedReason: 'headMoved', reviewed: { kind: 'commit', sha: reviewed } }, allowedToPost)
  const offer = agentCell(pr, config, row, undefined).storedOffer
  assert.equal(offer?.reviewedSha, reviewed)
  assert.equal(offer?.headSha, pr.headRefOid.toLowerCase())
  assert.notEqual(offer?.reviewedSha, offer?.headSha)
  // and the confirmation the drawer builds from it says the head moved, with Post anyway
  const cell = agentCell(pr, config, row, undefined)
  const ask = storedAskModel({ number: 106, title: 'An invented PR' }, cell, { type: 'storedPost', runId: 7, repo: scenario.repo, viewer: scenario.viewer, headSha: offer!.headSha, reviewedSha: reviewed, form: 'approve', ci: offer!.ci }, true)
  assert.equal(ask?.headMoved, `New commits since this review: reviewed 0123456, now ${pr.headRefOid.slice(0, 7)}. Post this report as @${scenario.viewer} anyway?`)
  assert.equal(ask?.confirm, 'Post anyway')
})

test('a CI-pending or moved-head report is offered nothing when its post is Post it\'s, on your own PR, with no report on record, with a post begun, with a post of unknown outcome, with a post on record at either head, once the viewer reviewed the head, or for a manual run or a stack review', async () => {
  const config = baseConfig()
  for (const reason of unpostedReasons) {
    const offer = async (patch: Record<string, unknown>, run: Partial<Run> = {}, number = 106): Promise<unknown> => {
      const { pr, row } = await storedRow({ notPostedReason: reason, ...patch }, { ...allowedToPost, args: [String(number)], ...run }, number)
      return agentCell(pr, config, row, undefined).storedOffer
    }
    assert.ok(await offer({}) !== null, reason)
    const cases: [string, Record<string, unknown>, Partial<Run>][] = [
      ['a refused post, which Post it owns', { notPostedReason: 'postBlocked' }, {}],
      ['a posted run', { posted: { form: 'approve', url: 'https://example.test/r/1' } }, {}],
      ['a run that recorded no report of its own', {}, { reportHash: null }],
      ['a post already begun', {}, { postAttemptedAt: '2026-10-26T14:04:00Z' }],
      ['a manual run', {}, { origin: 'manual' }],
      ['a stack review', { command: 'review-stack' }, { command: 'review-stack' }],
      ['a review with no verdict', { verdict: null }, {}],
      ['a report with another name', { report: '~/agents/output/PR-1060.md' }, {}],
    ]
    for (const [name, patch, run] of cases) assert.equal(await offer(patch, run), null, `${reason}: ${name}`)
    assert.equal(await offer({}, {}, 104), null, `${reason}: your own PR`)
    const { pr, row } = await storedRow({ notPostedReason: reason, reviewed: { kind: 'commit', sha: '0123456789abcdef0123456789abcdef01234567' } }, allowedToPost)
    assert.ok(currentOffers(pr, config, row, undefined, [row]).storedOffer !== null, reason)
    // one post per PR and head: a post on record at the commit reviewed or at the head now, and a post whose outcome is not known
    assert.equal(currentOffers(pr, config, row, undefined, [row], { unknown: false, heads: new Set(['0123456789abcdef0123456789abcdef01234567']) }).storedOffer, null, `${reason}: on record at the reviewed commit`)
    assert.equal(currentOffers(pr, config, row, undefined, [row], { unknown: false, heads: new Set([pr.headRefOid.toLowerCase()]) }).storedOffer, null, `${reason}: on record at the head now`)
    assert.equal(currentOffers(pr, config, row, undefined, [row], { unknown: true, heads: new Set() }).storedOffer, null, `${reason}: a post of unknown outcome`)
    const reviewedHead: RawOpenPr = { ...pr, latestReviews: { nodes: [{ author: { login: scenario.viewer }, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-20T10:00:00Z', commit: { oid: pr.headRefOid } }] } } as unknown as RawOpenPr
    assert.equal(agentCell(reviewedHead, config, row, undefined).storedOffer, null, `${reason}: the viewer reviewed the head`)
  }
})

test('the cell says not posted for a review that posted nothing because CI had not finished or the head moved, whatever started it, and post failed once a post was begun and not recorded', async () => {
  const config = baseConfig()
  const pr = await prOf(106)
  for (const reason of unpostedReasons) {
    for (const origin of ['auto', 'manual'] as const) {
      const cell = (patch: Record<string, unknown>, run: Partial<Run> = {}): ReturnType<typeof agentCell> =>
        agentCell(pr, config, runRow({ origin, status: 'done', finishedAt: '2026-10-26T14:03:00Z', result: reviewResult({ reviewed: { kind: 'commit', sha: pr.headRefOid }, posted: null, notPostedReason: reason, ...patch }) as unknown as RunResultJson, ...run }), undefined)
      assert.equal(cell({ verdict: 'clean', findings: [] }).text, 'Clean · not posted', `${reason}, ${origin}`)
      assert.equal(cell({}).text, 'Changes requested · not posted', `${reason}, ${origin}`)
      assert.equal(cell({}).posted, false, `${reason}, ${origin}`)
      assert.equal(cell({}, { postAttemptedAt: '2026-10-26T14:04:00Z' }).text, 'Changes requested · post failed', `${reason}, ${origin}`)
    }
  }
  // the reasons before them read as they did: a manual --no-post run and a null reason add nothing, and an auto --no-post run says not posted
  const text = (patch: Record<string, unknown>, origin: 'auto' | 'manual'): string => doneText({ status: 'done', note: null, origin, result: reviewResult({ posted: null, ...patch }) as unknown as RunResultJson }, false)
  assert.equal(text({ notPostedReason: null }, 'auto'), 'Changes requested')
  assert.equal(text({ notPostedReason: 'noPost' }, 'manual'), 'Changes requested')
  assert.equal(text({ notPostedReason: 'noPost' }, 'auto'), 'Changes requested · not posted')
  assert.equal(text({ notPostedReason: 'ownPr' }, 'auto'), 'Changes requested')
  assert.equal(text({ notPostedReason: 'awaitingAnswer' }, 'auto'), 'Changes requested')
  assert.equal(text({ notPostedReason: 'postBlocked' }, 'auto'), 'Changes requested · post not made')
  assert.equal(text({ notPostedReason: 'ghFailed' }, 'auto'), 'Changes requested · post failed')
})

// the cell the real derivation builds, read by the drawer's real reader (the buttons and the confirmation are the page's own, not a hand-built offer)

test('a stopped manual run over an auto-review\'s stored report: the cell agentCell derives, handed to the drawer\'s reader, shows Approve and Comment on the earlier run and a confirmation naming that run and the short reviewed commit', async () => {
  const config = baseConfig()
  const { pr, row: auto } = await storedRow({}, { id: 5 })
  const sha = pr.headRefOid.toLowerCase()
  const stopped = runRow({ id: 8, number: 106, args: ['106'], status: 'stopped', origin: 'manual', finishedAt: '2026-10-26T14:30:00Z', result: null, reportHash: null })
  const cell = agentCell(pr, config, stopped, undefined, null, null, undefined, [stopped, auto])
  assert.equal(cell.runId, 8)
  const row = { number: 106, url: 'https://example.test/octo-example/orbit/pull/106', title: 'Invented change', author: { login: 'someone', alias: 'Someone' }, headRef: 'fix/x', baseRef: 'main', headOid: sha, headSha: sha, agent: cell } as unknown as OpenRow
  const input = (confirm: Confirm | null): Parameters<typeof drawerModel>[0] => ({ row, cell, runs: { state: 'ready', items: [stopped, auto] }, reports: { state: 'ready', items: [] }, open: true, confirm } as unknown as Parameters<typeof drawerModel>[0])
  const model = drawerModel(input(null))
  assert.deepEqual(model.autoRuns.map((run) => [run.id, run.stored?.runId ?? null]), [[5, 5]])
  assert.deepEqual(model.autoRuns[0]?.stored?.buttons.map((button) => button.text), ['Approve', 'Comment'])
  const offer = cell.storedOffer!
  const ask = { type: 'storedPost', runId: offer.runId, repo: offer.repo, viewer: offer.viewer, headSha: offer.headSha, reviewedSha: offer.reviewedSha, form: 'approve', ci: offer.ci } as Extract<Confirm, { type: 'storedPost' }>
  assert.equal(confirmHolds(ask, cell as never, true), true)
  const shown = drawerModel(input(ask)).storedAsk
  assert.match(shown?.bound ?? '', new RegExp(`the report from run 5 reviewing ${sha.slice(0, 7)}`))
})

test('an earlier run that has no result of its own (waiting for an answer, queued, or running) is skipped like a stopped one, so the newest earlier run that finished with a result keeps the offer, through the real derivation and the drawer\'s reader', async () => {
  const config = baseConfig()
  const { pr, row: auto } = await storedRow({}, { id: 5 })
  const sha = pr.headRefOid.toLowerCase()
  const stopped = runRow({ id: 8, number: 106, args: ['106'], status: 'stopped', origin: 'manual', finishedAt: '2026-10-26T14:30:00Z', result: null, reportHash: null })
  for (const status of ['needsInput', 'queued', 'running'] as const) {
    const between = runRow({ id: 6, number: 106, args: ['106'], status, origin: 'manual', result: null, reportHash: null })
    const history = [stopped, between, auto]
    const offers = currentOffers(pr, config, stopped, undefined, history)
    assert.equal(offers.runId, 8, status)
    assert.equal(offers.storedOffer?.runId, 5, status)
    const cell = agentCell(pr, config, stopped, undefined, null, null, undefined, history)
    assert.deepEqual(cell.storedOffer, offers.storedOffer, status)
    const row = { number: 106, url: 'https://example.test/octo-example/orbit/pull/106', title: 'Invented change', author: { login: 'someone', alias: 'Someone' }, headRef: 'fix/x', baseRef: 'main', headOid: sha, headSha: sha, agent: cell } as unknown as OpenRow
    const model = drawerModel({ row, cell, runs: { state: 'ready', items: history }, reports: { state: 'ready', items: [] }, open: true, confirm: null } as unknown as Parameters<typeof drawerModel>[0])
    assert.equal(model.autoRuns.find((run) => run.id === 5)?.stored?.runId, 5, status)
    assert.deepEqual(model.autoRuns.find((run) => run.id === 5)?.stored?.buttons.map((button) => button.text), ['Approve', 'Comment'], status)
  }
})

test('a review in tandem\'s consolidation record, served with its run, shows in the result card and in the previous runs list, through the real derivation and the drawer\'s reader, and a run without one shows none', async () => {
  const config = baseConfig()
  const { pr } = await storedRow({}, { id: 5 })
  const sha = pr.headRefOid.toLowerCase()
  const record = { schema: 'pit-view/consolidation@1' as const, findings: [
    { slot: 1, summary: 'Invented kept finding', original: 'P2' as const, final: 'P2' as const, disposition: 'kept' as const, mergedInto: null, refutation: null },
    { slot: 2, summary: 'Invented dropped finding', original: 'P3' as const, final: null, disposition: 'dropped' as const, mergedInto: null, refutation: { file: 'src/invented.ts', line: 9, reason: 'The invented guard covers it.' } },
  ] }
  const done = (id: number, at: string) => runRow({ id, number: 106, args: ['106', '--tandem'], label: 'Tandem re-review', status: 'done', origin: 'manual', finishedAt: at, result: reviewResult({ reviewed: { kind: 'commit', sha } }) as never })
  const latest = { ...done(9, '2026-10-26T15:00:00Z'), consolidation: record }
  const earlier = { ...done(8, '2026-10-26T14:30:00Z'), consolidation: record }
  const plain = done(7, '2026-10-26T14:00:00Z')
  const history = [latest, earlier, plain]
  const cell = agentCell(pr, config, latest, undefined, null, null, undefined, history)
  const row = { number: 106, url: 'https://example.test/octo-example/orbit/pull/106', title: 'Invented change', author: { login: 'someone', alias: 'Someone' }, headRef: 'fix/x', baseRef: 'main', headOid: sha, headSha: sha, agent: cell } as unknown as OpenRow
  const model = drawerModel({ row, cell, runs: { state: 'ready', items: history }, reports: { state: 'ready', items: [] }, open: true, confirm: null } as unknown as Parameters<typeof drawerModel>[0])
  assert.deepEqual(model.result?.record?.summary, ['Reviewer 1 raised 1, kept', 'Reviewer 2 raised 1, dropped'])
  assert.deepEqual(model.result?.record?.details, ['Reviewer 2, P3 dropped, "Invented dropped finding": src/invented.ts:9, The invented guard covers it.'])
  assert.deepEqual(model.runs.rows.map((shown) => [shown.id, shown.record?.summary ?? null]), [[8, ['Reviewer 1 raised 1, kept', 'Reviewer 2 raised 1, dropped']], [7, null]])
  // before the runs list loads, the card shows no record
  const loading = drawerModel({ row, cell, runs: { state: 'loading' }, reports: { state: 'ready', items: [] }, open: true, confirm: null } as unknown as Parameters<typeof drawerModel>[0])
  assert.equal(loading.result?.record, null)
})

// a review in tandem is review-pr's alone (section 8 of DESIGN.md, Launching runs, Tandem): every other command the launcher starts is refused with --tandem, before anything is spawned, and a manual tandem takes one review slot however many parts its conductor runs
test('--tandem is refused on a Dependabot review, a stack review, a Fix session, and an Update session, and nothing is spawned', async () => {
  const h = await harness()
  try {
    const cases: [string, StartRequest][] = [
      ['review-dependabot', request(114, { command: 'review-dependabot', args: ['114', '--tandem'], label: 'Review', runner: 'claude' })],
      ['review-stack', request(111, { command: 'review-stack', args: ['111', '--tandem'], label: 'Review stack', runner: 'claude' })],
      ['fix-pr', request(104, { command: 'fix-pr', args: ['104', '--tandem'], label: 'Fix session', runner: 'claude' })],
      ['update-pr', request(104, { command: 'update-pr', args: ['104', '--tandem'], label: 'Update', runner: 'claude' })],
    ]
    for (const [command, asked] of cases) {
      await assert.rejects(h.launcher.start(asked), (error: unknown) => error instanceof LaunchError && error.code === 'tandemRunner' && error.message.includes(command), command)
    }
    assert.equal(h.launch.children.length, 0)
    assert.equal(h.cache.allRuns().length, 0)
  } finally {
    await h.cleanup()
  }
})

test('a tandem in any other form (--tandem=<id>, --tandem=manual, or --tandem-secondary) is refused on every command, review-pr included, and nothing is spawned', async () => {
  const h = await harness()
  try {
    const cases: [string, StartRequest][] = [
      ['review-dependabot', request(114, { command: 'review-dependabot', args: ['114', '--tandem=codex'], label: 'Review', runner: 'claude' })],
      ['review-stack', request(111, { command: 'review-stack', args: ['111', '--tandem=manual'], label: 'Review stack', runner: 'claude' })],
      ['review-pr', request(106, { args: ['106', '--tandem=codex'], label: 'Review', runner: 'claude' })],
      ['review-pr', request(106, { args: ['106', '--tandem-secondary'], label: 'Review', runner: 'claude' })],
      ['fix-pr', request(104, { command: 'fix-pr', args: ['104', '--tandem-secondary=codex'], label: 'Fix session', runner: 'claude' })],
    ]
    for (const [command, asked] of cases) {
      await assert.rejects(h.launcher.start(asked), (error: unknown) => error instanceof LaunchError && error.code === 'tandemRunner' && error.message.includes(command), asked.args.join(' '))
    }
    assert.equal(h.launch.children.length, 0)
    assert.equal(h.cache.allRuns().length, 0)
  } finally {
    await h.cleanup()
  }
})

test('a manual review in tandem takes exactly one review slot: at a cap of one the next review waits, and the slot opens when the conductor ends', async () => {
  const h = await harness({ config: { maxConcurrentReviews: 1 } })
  try {
    const tandem = await h.launcher.start(request(106, { args: ['106', '--tandem'], label: 'Tandem re-review', runner: 'claude' }))
    assert.equal(tandem.status, 'running')
    assert.equal(h.launch.children.length, 1)
    assert.ok(conductorCall(h.launch.children[0]!.request))
    assert.equal(h.launcher.queueing().review, true)
    const waiting = await h.launcher.start(request(113, { label: 'Review' }))
    assert.equal(waiting.status, 'queued')
    // one row and one process however many parts it runs; a run started by hand counts none against the daily limit
    assert.deepEqual(h.cache.allRuns().filter((run) => run.args.includes('--tandem')).map((run) => [run.id, run.origin]), [[tandem.id, 'manual']])
    h.launch.children[0]!.exit(0)
    await h.launcher.settled(tandem.id)
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(h.cache.getRun(waiting.id)?.status, 'running')
    h.launch.children[1]!.exit(0)
    await h.launcher.settled(waiting.id)
  } finally {
    await h.cleanup()
  }
})

test('a child that ended with no listener to hear it is never signaled, its pid then perhaps another\'s, and its run settles at the next poll', async () => {
  const h = await harness()
  try {
    const stopped = await h.launcher.start(request(106))
    const reaped = h.launch.children[0]!
    // reaped unheard, and its pid taken by another process at once
    reaped.endUnheard(0)
    const settled = h.launcher.settled(stopped.id)
    h.launcher.stop(stopped.id)
    assert.equal((await settled).status, 'stopped')
    assert.deepEqual(h.launch.kills.filter((kill) => kill.signal !== 0), [], 'the process that took the pid is never signaled')
    const polled = await h.launcher.start(request(113))
    const unheard = h.launch.children[1]!
    unheard.endUnheard(0)
    const ending = h.launcher.settled(polled.id)
    h.time.advance(10_000)
    assert.notEqual((await ending).status, 'running')
    assert.deepEqual(h.launch.kills.filter((kill) => kill.signal !== 0), [])
  } finally {
    await h.cleanup()
  }
})

test('a start time read while a child was reaped with nothing to hear it is discarded, since the pid may already be another\'s', async () => {
  const launch = fakeLaunch()
  const lookup = launch.deps.procs.startTime
  // the child ends unheard while ps runs, and another process takes its pid and answers
  launch.deps.procs.startTime = async (pid) => {
    launch.children.at(-1)?.endUnheard(0)
    return await lookup(pid)
  }
  const h = await harness({ launch })
  try {
    const run = await h.launcher.start(request(106))
    assert.equal(h.cache.getRun(run.id)?.pidStartedAt, null)
    const request_ = JSON.parse(await readFile(join(h.launch.children[0]!.runDir, 'request.json'), 'utf8')) as { pidStartedAt: unknown }
    assert.equal(request_.pidStartedAt, null)
  } finally {
    await h.cleanup()
  }
})

test('the Agent cell names Codex as the provider of a new session only while it is the one that would run', async () => {
  const pr = await prOf(101)
  const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }
  const on = (runner: 'claude' | 'codex', available: Record<string, string> = {}) => agentCell(pr, { ...config, agent: { ...config.agent, runner } }, undefined, undefined, null, null, undefined, [], undefined, undefined, undefined, available).sessionRunner
  assert.deepEqual([on('claude'), on('codex'), on('claude', { claude: 'Claude is not signed in' }), on('codex', { codex: 'Codex is not signed in' })], [undefined, 'codex', 'codex', undefined])
})

// a single review's findings are the list in its result.json (section 8 of DESIGN.md, Structured findings)

test('a single review\'s stored report has its Findings section rendered from its list, and prose stating a finding the list leaves out is flagged on the run\'s note as an advisory, changing nothing else', async () => {
  const h = await harness()
  try {
    await h.report(106)
    const reportFile = join(h.home, 'agents', 'output', 'PR-106.md')
    await writeFile(reportFile, 'Reviewed commit: `x` @ `f00dfac`\n\n## Summary\n\n- **P1**\n  - Retry loop never backs off (src/retry.ts)\n\n## Findings\n\n**[P1] Retry loop never backs off**\n\nAs the review wrote it.\n\n## Notes\n\n**[P2] Data loss on retry**\n\n---\n\n- Merge recommendation: fix before merge\n')
    const run = await settledWith(h, [], reviewResult())
    assert.equal(run.status, 'done')
    assert.equal(run.note, 'advisory: The report\'s prose appears to state a finding its findings list does not hold, which Pit View ignored: "**[P2] Data loss on retry**"')
    assert.equal((run.result as ReviewResult).verdict, 'changesRequested')
    const written = await readFile(reportFile, 'utf8')
    assert.ok(written.includes('## Findings\n\n**[P1] Retry loop never backs off**\n\nThe retry loop sleeps a fixed second, so a failing call is retried at full rate.\n\n## Notes'), written)
    assert.ok(written.endsWith('---\n\n- Merge recommendation: fix before merge\n'), written)
    assert.equal(run.reportHash, sha256(written))
  } finally {
    await h.cleanup()
  }
})

test('a single review with no findings and a do not merge recommendation is a finished review, with no advisory', async () => {
  const h = await harness()
  try {
    await h.report(106)
    const reportFile = join(h.home, 'agents', 'output', 'PR-106.md')
    await writeFile(reportFile, 'Reviewed commit: `x` @ `f00dfac`\n\n## Summary\n\nNo actionable findings.\n\n## Findings\n\nNo actionable findings.\n\n---\n\n- Merge recommendation: do not merge\n')
    const run = await settledWith(h, [], reviewResult({ verdict: 'clean', findings: [], posted: { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/106#pullrequestreview-1' } }))
    assert.equal(run.status, 'done')
    assert.equal(run.note, null)
  } finally {
    await h.cleanup()
  }
})

test('a review-pr result with no findings key fails as noResult, and one whose findings are not data fails as badResult, each for the owner to see', async () => {
  const h = await harness()
  try {
    await h.report(106)
    const missing = reviewResult()
    delete missing.findings
    const run = await settledWith(h, [], missing)
    assert.equal(run.status, 'failed')
    assert.match(run.note ?? '', /^noResult: result\.json: findings is missing: a review lists its findings in result\.json, \[\] when it found none/)
  } finally {
    await h.cleanup()
  }
  const again = await harness()
  try {
    await again.report(106)
    const run = await settledWith(again, [], reviewResult({ findings: [{ priority: 'P1', summary: 'Retry loop never backs off', files: ['src/retry.ts'] }] }))
    assert.equal(run.status, 'failed')
    assert.match(run.note ?? '', /^badResult: its findings are not listed as data: findings\[0\]/)
  } finally {
    await again.cleanup()
  }
})

test('a denied post never lets a findings list that is not data settle as a finished review: the list is judged first', () => {
  const base = { stopped: false, restarted: false, exit: { code: 0, signal: null, error: null }, reportExists: true, lastEvent: null, postDenied: true, mayPost: true, denials: ['Bash'] }
  const legacy = [{ priority: 'P1', summary: 'Retry loop never backs off', files: ['src/retry.ts'] }]
  const blocked = (findings: unknown) => judge({ ...base, parsed: parseResult(JSON.stringify(reviewResult({ findings, posted: null, notPostedReason: null }))) })
  const settled = blocked(legacy)
  assert.equal(settled.status, 'failed')
  assert.match(settled.note ?? '', /^badResult: its findings are not listed as data: findings\[0\]/)
  // the same denied post with the list as data stands as a finished review whose post Post it may make
  const standing = blocked(reviewResult().findings)
  assert.equal(standing.status, 'done')
  assert.equal((standing.result as ReviewResult).notPostedReason, 'postBlocked')
  // and a worker that recorded the refusal itself and stopped to ask is judged the same way
  const asked = judge({ ...base, denials: [], parsed: parseResult(JSON.stringify(reviewResult({ status: 'needsInput', question: 'Allow the post?', findings: legacy, posted: null, notPostedReason: 'postBlocked' }))) })
  assert.match(asked.note ?? '', /^badResult: its findings are not listed as data/)
})

test('a single review gets the findings check script in its folder, and a post it made is judged against what the check passed', async () => {
  const report = 'Reviewed commit: `x` @ `f00dfac`\n\n## Summary\n\n- **P1**\n  - Retry loop never backs off (src/retry.ts)\n\n## Findings\n\nAs first written.\n'
  const posted = async (after: (child: ReturnType<typeof fakeLaunch>['children'][number], reportFile: string) => Promise<void>): Promise<Run> => {
    const h = await harness()
    try {
      await h.report(106)
      const reportFile = join(h.home, 'agents', 'output', 'PR-106.md')
      await writeFile(reportFile, report)
      const run = await h.launcher.start(request(106))
      const child = h.launch.children.at(-1)!
      const script = await readFile(join(child.runDir, 'check-findings.sh'), 'utf8')
      assert.ok(script.startsWith('#!/bin/sh\n'), script)
      assert.ok(script.includes('/src/findingscheck.ts\''), script)
      assert.ok(script.includes(`'${child.runDir}' "$@"`), script)
      await child.result(reviewResult())
      await after(child, reportFile)
      const settled = h.launcher.settled(run.id)
      child.exit(0)
      return await settled
    } finally {
      await h.cleanup()
    }
  }
  // the check ran before the post, as the prompt has it, and covers the report and the list the run finished with
  const checked = await posted(async () => {})
  assert.equal(checked.status, 'done')
  assert.equal(checked.note, null)
  const why = (words: string): string => `badResult: it posted a report its findings check did not cover: ${words}, so what was posted may not be the checked findings`
  // no check at all
  const unchecked = await posted(async (child) => rm(join(child.runDir, 'findings-check.json')))
  assert.deepEqual([unchecked.status, unchecked.note], ['failed', why('it ran no passing findings check')])
  // the report edited after the check passed
  const edited = await posted(async (_child, reportFile) => writeFile(reportFile, `${await readFile(reportFile, 'utf8')}\nAn edit after the check.\n`))
  assert.deepEqual([edited.status, edited.note], ['failed', why('the report changed after the check passed')])
  // a result that lists other findings than the check passed
  const other = await posted(async (child) => writeFile(join(child.runDir, 'result.json'), JSON.stringify(reviewResult({ findings: [{ ...(reviewResult().findings as object[])[0], priority: 'P2' }] }))))
  assert.equal(other.status, 'failed')
  assert.ok(other.note?.startsWith(why('the check passed other findings than its result.json lists')), other.note ?? '')
})

test('a review in tandem gets no findings check script, since its parts never post their own text', async () => {
  const h = await harness()
  try {
    await h.launcher.start(request(106, { args: ['106', '--tandem'] }))
    const child = h.launch.children.at(-1)!
    await assert.rejects(readFile(join(child.runDir, 'check-findings.sh'), 'utf8'))
  } finally {
    await h.cleanup()
  }
})

test('a review-pr verdict and the form of its post follow from its findings list: a clean verdict beside a listed P1, an approval with a P1, and a request for changes with none each fail as badResult', () => {
  const base = { stopped: false, restarted: false, exit: { code: 0, signal: null, error: null }, reportExists: true, denials: [], lastEvent: null }
  const judged = (patch: Record<string, unknown>) => judge({ ...base, parsed: parseResult(JSON.stringify(reviewResult(patch))) })
  const url = 'https://github.com/octo-example/orbit/pull/106#pullrequestreview-1'
  assert.deepEqual([judged({ verdict: 'clean', posted: null, notPostedReason: 'noPost' }).status, judged({ verdict: 'clean', posted: null, notPostedReason: 'noPost' }).note], ['failed', 'badResult: its verdict is clean, but its findings list (P1) gives changesRequested'])
  assert.equal(judged({ verdict: 'changesRequested', posted: { form: 'approve', url } }).note, 'badResult: it posted an approval, but its findings list (P1) requests changes')
  assert.equal(judged({ verdict: 'clean', findings: [], posted: { form: 'requestChanges', url } }).note, 'badResult: it posted a request for changes, but its findings list (no findings) has no P0, P1, or P2')
  // a P3 alone is clean, and a comment is a form either verdict may take
  const p3 = [{ ...(reviewResult().findings as object[])[0], priority: 'P3' }]
  assert.equal(judged({ verdict: 'clean', findings: p3, posted: { form: 'approve', url } }).status, 'done')
  assert.equal(judged({ verdict: 'changesRequested', posted: { form: 'comment', url } }).status, 'done')
  // a run that wrote no report has no verdict to compare
  assert.equal(judged({ status: 'failed', verdict: null, findings: [], posted: null, notPostedReason: null, report: null, error: 'no PR' }).note, 'no PR')
})

test('the prose a single review\'s findings check flagged before the post reaches the run\'s note, though rendering removed it from the report', async () => {
  const h = await harness()
  try {
    await h.report(106)
    const reportFile = join(h.home, 'agents', 'output', 'PR-106.md')
    // a finding stated only in the ## Findings section the run wrote, which the check's rendering replaces
    await writeFile(reportFile, 'Reviewed commit: `x` @ `f00dfac`\n\n## Summary\n\n- **P1**\n  - Retry loop never backs off (src/retry.ts)\n\n## Findings\n\n**[P1] Retry loop never backs off**\n\nAs first written.\n\n**[P2] Data loss on retry**\n\nStated only here.\n')
    const run = await settledWith(h, [], reviewResult())
    assert.ok(!(await readFile(reportFile, 'utf8')).includes('Data loss on retry'))
    assert.equal(run.status, 'done')
    assert.equal(run.note, 'advisory: The report\'s prose appears to state a finding its findings list does not hold, which Pit View ignored: "**[P2] Data loss on retry**"')
  } finally {
    await h.cleanup()
  }
})

test('every finding set aside reaches the note, however many there are and however long their reasons', () => {
  const lines = Array.from({ length: 30 }, (_, at) => `Set aside: Reviewer 1's P2 "Finding ${at + 1}", dismissed as incorrect: ${'reason '.repeat(40)}end ${at + 1}`)
  const { advisory } = splitAdvisory(withAdvisory('unattendedStop: x', advisoryNote(lines)))
  assert.equal(advisory, lines.join(' · '))
  assert.equal(advisoryNote([]), null)
})

test('a judgment\'s own note and the advisory are kept together, and each reader takes them apart again', () => {
  const advisory = advisoryNote(['Set aside: Reviewer 2\'s P1 "Data loss", dismissed as out of date: the sync was rewritten'])
  const joined = withAdvisory('unattendedStop: The record check found a problem', advisory)
  assert.equal(joined, 'unattendedStop: The record check found a problem · advisory: Set aside: Reviewer 2\'s P1 "Data loss", dismissed as out of date: the sync was rewritten')
  assert.deepEqual(splitAdvisory(joined), { note: 'unattendedStop: The record check found a problem', advisory: 'Set aside: Reviewer 2\'s P1 "Data loss", dismissed as out of date: the sync was rewritten' })
  assert.deepEqual(splitAdvisory(advisory), { note: null, advisory: 'Set aside: Reviewer 2\'s P1 "Data loss", dismissed as out of date: the sync was rewritten' })
  assert.deepEqual(splitAdvisory('noResult: no result.json'), { note: 'noResult: no result.json', advisory: null })
  assert.equal(withAdvisory(null, advisory), advisory)
  assert.equal(withAdvisory('noResult: x', null), 'noResult: x')
})
