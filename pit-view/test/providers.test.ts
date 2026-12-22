// test/providers.test.ts
// a Fix session, Update branch, and Resolve conflicts on either provider (section 14 of DESIGN.md, The context rule): a Codex session that knows the PR is resumed or forked on Codex, work never crosses to the other provider but through a handoff, and which provider a new session starts on. Every repository, session, and message is invented
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { Run } from '../src/cache.ts'
import { codexOpeningProblem } from '../src/codexopening.ts'
import type { Delivered } from '../src/context.ts'
import { codexNote, LaunchError } from '../src/launcher.ts'
import { noneMissing } from '../src/commands.ts'
import { providerForNew, providerProblems, providerSkip, sessionKeyOf } from '../src/providers.ts'
import { contextWorld, git, head101 } from './context-world.ts'
import type { ContextWorld } from './context-world.ts'

const world = async (t: TestContext, options: Parameters<typeof contextWorld>[0] = {}): Promise<ContextWorld> => {
  const w = await contextWorld(options)
  t.after(w.cleanup)
  return w
}
const runOf = (delivered: Delivered): Run => {
  assert.ok('run' in delivered, 'it started')
  return delivered.run
}
const onlyChild = (w: ContextWorld) => {
  assert.equal(w.launch.children.length, 1)
  return w.launch.children[0]!
}
const model = (w: ContextWorld): string[] => w.settings.current.agent.codexModel === undefined ? [] : ['-m', w.settings.current.agent.codexModel]
// the folders the sandbox may write, past the git ones
const folders = (w: ContextWorld): string[] => [onlyChild(w).runDir, join(w.home, 'agents', 'output'), join(w.home, 'agents', 'worktrees')]
const sandbox = (w: ContextWorld, roots: string[]): string[] => ['-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true', ...[...roots, ...folders(w)].flatMap((root) => ['--add-dir', root])]
const note = (w: ContextWorld): string => codexNote(join(w.home, 'agents', 'output'))
const codexConfig = { agent: { runner: 'codex' as const, claudeModel: 'opus' } }

test('a Codex-owned PR is fixed by resuming its Codex session, though Claude is the configured runner: codex exec resume with its own id, on the row from the start', async (t) => {
  const w = await world(t)
  const { run: earlier, view } = await w.ranSession({}, { runner: 'codex' })
  const run = runOf(await w.deliverer.deliver(w.fix()))
  const { command, args, cwd } = onlyChild(w).request
  const roots = [join(w.clone, '.git'), ...folders(w)]
  assert.deepEqual([command, ...args.slice(0, -1)], ['codex', 'exec', 'resume', '--json', ...model(w),
    '-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=true', '-c', `sandbox_workspace_write.writable_roots=[${roots.map((root) => JSON.stringify(root)).join(',')}]`, view.sessionId])
  assert.match(args.at(-1)!, new RegExp(`head is now ${head101}`))
  assert.ok(args.at(-1)!.endsWith(`\nRun this invocation:\n\n$fix-pr 101 --source=local --emit-json=${onlyChild(w).runDir}\n\n${note(w)}`))
  assert.equal(cwd, w.clone)
  assert.deepEqual([run.runner, run.sessionId], ['codex', view.sessionId])
  const row = w.store.ofRun(run.id)!
  assert.deepEqual([row.runner, row.mode, row.sessionKey, row.parentKey], ['codex', 'resume', view.key, null])
  assert.equal(row.words, `Resumed the session of run ${earlier.id} (Fix session), started Oct 14 by Pit View on Codex.`)
})

test('a Codex session started elsewhere is forked with codex exec fork; the fork takes the id Codex gives it, and is linked to its parent by its run', async (t) => {
  const w = await world(t)
  const parent = await w.codexSession('desktop-codex')
  const started = runOf(await w.deliverer.deliver(w.resolve()))
  const child = onlyChild(w)
  assert.deepEqual([child.request.command, ...child.request.args.slice(0, -1)], ['codex', 'exec', '--json', ...model(w), '-C', w.clone, ...sandbox(w, [join(w.clone, '.git')]), 'fork', 'desktop-codex'])
  assert.match(child.request.args.at(-1)!, new RegExp(`\\n\\$update-pr 101 --head=${head101} --emit-json=`))
  assert.equal(started.sessionId, null, 'its id is not known before it runs')
  const row = w.store.ofRun(started.id)!
  assert.deepEqual([row.mode, row.runner, row.parentKey, row.forkKey], ['fork', 'codex', parent.key, null])
  assert.match(row.words!, /^Resumed the session that opened this PR, .*, as a fork, on Codex\.$/)
  await child.stream({ type: 'thread.started', thread_id: 'invented-fork' })
  child.exit(0)
  const run = await w.launcher.settled(started.id)
  assert.equal(run.sessionId, 'invented-fork')
  const keyOf = (id: number): string | null => sessionKeyOf(w.cache.getRun(id)!)
  assert.deepEqual([...w.store.parents(keyOf)], [['codex:invented-fork', parent.key]])
})

test('the newest session that knows the PR wins, whichever provider wrote it', async (t) => {
  const w = await world(t)
  await w.ranSession({ lastAt: '2026-10-14T10:00:00.000Z' })
  const codex = await w.ranSession({ lastAt: '2026-10-14T11:00:00.000Z' }, { runner: 'codex' })
  const run = runOf(await w.deliverer.deliver(w.fix()))
  assert.deepEqual([run.runner, run.sessionId], ['codex', codex.view.sessionId])
})

test('a Codex session opened with a review, or by Codex for a sub-agent, is passed over; one that worked on the PR is forked', async (t) => {
  const w = await world(t)
  await w.codexSession('worker', { lastAt: '2026-10-14T01:00:00.000Z' })
  await w.codexSession('reviewer', {}, { opening: '$review-pr 101 --no-post' })
  await w.codexSession('helper', {}, { source: { subagent: { other: 'invented' } } })
  const run = runOf(await w.deliverer.deliver(w.fix()))
  const row = w.store.ofRun(run.id)!
  assert.deepEqual([row.mode, row.sessionKey], ['fork', 'codex:worker'])
  const whys = new Map(row.passed.map((entry) => [entry.sessionKey, entry.why]))
  assert.equal(whys.get('codex:reviewer'), 'it was opened with review-pr, which did no work on the branch')
  assert.equal(whys.get('codex:helper'), 'Codex opened it for a sub-agent of another session')
})

test('the opening is read past Codex\'s own instructions and any line that is not a record', () => {
  const user = (text: string): string => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
  assert.match(codexOpeningProblem(['{"type":"session_meta","payload":{"source":"exec"}}', 'invented: not JSON', user('# AGENTS.md invented'), user('\n$relevancy-pr 101')].join('\n'))!, /relevancy-pr/)
  assert.equal(codexOpeningProblem(user('Please look at the $review-pr skill')), null)
  assert.equal(codexOpeningProblem(user('$fix-pr 101')), null)
  assert.equal(codexOpeningProblem(''), null)
})

test('a start held to the other provider never continues the session: it goes through a handoff, and says why', async (t) => {
  for (const [held, other] of [['claude', 'codex'], ['codex', 'claude']] as const) {
    const w = await world(t)
    const { view } = await w.ranSession({}, { runner: other })
    w.handoff(5)
    const asked = w.fix()
    const run = runOf(await w.deliverer.deliver({ ...asked, request: { ...asked.request, runner: held } }))
    assert.deepEqual([run.runner, onlyChild(w).request.command], [held, held])
    assert.ok(!onlyChild(w).request.args.some((arg) => arg === view.sessionId || arg === 'resume' || arg === '--resume'))
    const row = w.store.ofRun(run.id)!
    assert.deepEqual([row.mode, row.runner], ['handoff', held])
    assert.match(row.passed.find((entry) => entry.sessionKey === view.key)!.why, /work moves between the two only through a handoff/)
  }
})

test('with no session, a new one starts on the configured provider, told of its handoff before the command on Codex', async (t) => {
  const w = await world(t, { config: codexConfig })
  w.handoff(5)
  const run = runOf(await w.deliverer.deliver(w.fix()))
  assert.equal(run.runner, 'codex')
  const message = onlyChild(w).request.args.at(-1)!
  assert.match(message, /^.*context\.md: the handoff an earlier session on PR #101 wrote/s)
  assert.ok(message.endsWith(`\n\nRun this invocation:\n\n$fix-pr 101 --source=local --emit-json=${onlyChild(w).runDir}\n\n${note(w)}`))
  assert.equal(w.store.ofRun(run.id)!.words, 'Started in a new session on Codex with the handoff run 3 wrote at e37eacd.')
})

test('a provider that cannot run is passed over for the other; with neither, nothing starts and both reasons are given', async (t) => {
  const w = await world(t)
  const { view } = await w.ranSession({}, { runner: 'codex' })
  w.world.problems = { codex: 'Codex is not signed in' }
  const run = runOf(await w.deliverer.deliver(w.fix()))
  assert.equal(run.runner, 'claude')
  assert.equal(w.store.ofRun(run.id)!.passed.find((entry) => entry.sessionKey === view.key)!.why, 'Codex cannot run now: Codex is not signed in')
  onlyChild(w).exit(0)
  await w.launcher.settled(run.id)
  w.launch.children.length = 0

  w.world.problems = { claude: 'Claude is not signed in', codex: 'Codex is not signed in' }
  const preview = await w.deliverer.preview(w.fix().request.repo, 101)
  assert.deepEqual([preview.choice.mode, preview.choice.runner, preview.choice.text], ['none', null, 'Cannot start now: Claude is not signed in; Codex is not signed in.'])
  await assert.rejects(w.deliverer.deliver(w.fix()), (error: unknown) => error instanceof LaunchError && error.code === 'runnerUnavailable' && /Claude is not signed in; Codex is not signed in\. Nothing was started/.test(error.message))
  assert.equal(w.launch.children.length, 0)
})

test('the preview says what each provider would do, and starts nothing', async (t) => {
  const w = await world(t)
  await w.ranSession({}, { runner: 'codex' })
  const { choice, on } = await w.deliverer.preview(w.fix().request.repo, 101)
  assert.deepEqual([choice.mode, choice.runner], ['resume', 'codex'])
  assert.deepEqual([on.codex.choice.mode, on.codex.fresh.mode, on.codex.fresh.runner], ['resume', 'fresh', 'codex'])
  assert.deepEqual([on.claude.choice.mode, on.claude.choice.runner], ['fresh', 'claude'])
  assert.equal(w.launch.children.length, 0)
})

test('an answer goes back to the Codex session that asked, before a newer Claude one, and stays on Codex when that session cannot be continued', async (t) => {
  const w = await world(t)
  const asker = await w.ranSession({ lastAt: '2026-10-14T01:00:00.000Z' }, { runner: 'codex' })
  await w.ranSession()
  const asked = w.fix()
  const answer = { question: 'Keep which?', reply: 'Keep the first.', sessionKey: asker.view.key }
  const run = runOf(await w.deliverer.deliver({ ...asked, request: { ...asked.request, answer } }))
  assert.deepEqual([run.runner, run.sessionId], ['codex', asker.view.sessionId])
  assert.match(onlyChild(w).request.args.at(-1)!, /Keep the first\./)
  assert.deepEqual(w.store.ofRun(run.id)!.answer, answer)
  onlyChild(w).exit(0)
  await w.launcher.settled(run.id)
  w.launch.children.length = 0

  const again = runOf(await w.deliverer.deliver({ ...asked, fresh: true, request: { ...asked.request, answer } }))
  assert.equal(again.runner, 'codex')
})

test('a Codex session of a linked worktree may write that worktree\'s own git folder and the clone\'s', async (t) => {
  const w = await world(t)
  const tree = w.worktree('kept')
  await w.codexSession('desktop-codex', { cwd: tree })
  runOf(await w.deliverer.deliver(w.fix()))
  const { args, cwd } = onlyChild(w).request
  assert.equal(cwd, tree)
  const gitDir = execFileSync('git', ['-C', tree, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim()
  assert.notEqual(gitDir, join(tree, '.git'))
  assert.deepEqual(args.slice(args.indexOf('-s'), args.indexOf('fork')), sandbox(w, [join(w.clone, '.git'), gitDir]))
  assert.equal(git(tree, 'status', '--porcelain'), '')
})

test('when the command that resumes a Codex session cannot start, a new Codex session is started, with no session id of Pit View\'s making', async (t) => {
  const w = await world(t)
  const { view } = await w.ranSession({}, { runner: 'codex' })
  const { spawn } = w.launch.deps
  w.launch.deps.spawn = (request) => {
    if (request.args.includes('resume')) throw new Error('invented: cannot start')
    return spawn(request)
  }
  const run = runOf(await w.deliverer.deliver(w.fix()))
  assert.deepEqual([run.runner, run.sessionId, w.launch.children.at(-1)!.request.command], ['codex', null, 'codex'])
  const row = w.store.ofRun(run.id)!
  assert.deepEqual([row.mode, row.runner], ['fresh', 'codex'])
  assert.match(row.passed.find((entry) => entry.sessionKey === view.key)!.why, /could not start: .*invented: cannot start/)
})

test('which provider: the one asked for or none, else the preferred one, else the other', () => {
  const [claude, codex] = ['Claude is out', 'Codex is out']
  assert.equal(providerForNew(null, 'claude', {}), 'claude')
  assert.equal(providerForNew(null, 'claude', { claude }), 'codex')
  assert.equal(providerForNew('claude', 'codex', {}), 'claude')
  assert.deepEqual(providerForNew('claude', 'codex', { claude }), { problem: claude })
  assert.deepEqual(providerForNew(null, 'codex', { claude, codex }), { problem: `${codex}; ${claude}` })
  assert.match(providerSkip('hermes', null, {})!, /Hermes/)
  assert.equal(providerSkip('codex', 'codex', {}), null)
  assert.deepEqual(providerProblems({ codex }, noneMissing, 'fix-pr'), { codex })
})
