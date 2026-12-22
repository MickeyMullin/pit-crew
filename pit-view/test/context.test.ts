// test/context.test.ts
// the context rule (section 14 of DESIGN.md, The context rule): what a Fix session, Update branch, or Resolve conflicts starts in, the exact command line of each mode, where a session whose directory is gone starts, and a delivery that waits for a busy session
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { Delivered } from '../src/context.ts'
import type { Run } from '../src/cache.ts'
import { LaunchError } from '../src/launcher.ts'
import type { StartRequest } from '../src/launcher.ts'
import { branch101, contextWorld, day, git, head101, minute, repo } from './context-world.ts'
import type { ContextWorld } from './context-world.ts'
import { waitFor } from './helpers.ts'

const world = async (t: TestContext, options: Parameters<typeof contextWorld>[0] = {}): Promise<ContextWorld> => {
  const w = await contextWorld(options)
  t.after(w.cleanup)
  return w
}

const runOf = (delivered: Delivered): Run => {
  assert.ok('run' in delivered, 'it started')
  return delivered.run
}
const waitOf = (delivered: Delivered): string => {
  assert.ok('waiting' in delivered, 'it waits')
  return delivered.waiting.text
}
const onlyChild = (w: ContextWorld) => {
  assert.equal(w.launch.children.length, 1)
  return w.launch.children[0]!
}
const messageTo = (w: ContextWorld): string => (JSON.parse(onlyChild(w).writes.join('')) as { message: { content: string } }).message.content

// the parts of a command line every mode shares
const streams = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
const model = (w: ContextWorld): string[] => ['--model', w.settings.current.agent.claudeModel]
const rights = (w: ContextWorld): string[] => ['--permission-mode', 'auto', '--add-dir', join(w.home, 'agents')]

test('a session Pit View started is resumed under its own id: --resume and no --fork-session, the command as the message, and the mode, session, and directory on record', async (t) => {
  const w = await world(t)
  const { run: earlier, view } = await w.ranSession()
  await w.session('elsewhere')
  const run = runOf(await w.deliverer.deliver(w.fix()))
  const { command, args, cwd } = onlyChild(w).request
  assert.deepEqual([command, ...args], ['claude', '-p', '--resume', view.sessionId, ...streams, ...model(w), ...rights(w)])
  assert.equal(cwd, w.clone)
  assert.equal(run.sessionId, view.sessionId)
  assert.match(messageTo(w), new RegExp(`\\n/fix-pr 101 --source=local --emit-json=${onlyChild(w).runDir}$`))
  assert.match(messageTo(w), new RegExp(`head is now ${head101}`))
  const row = w.store.ofRun(run.id)!
  assert.deepEqual([row.mode, row.sessionKey, row.parentKey, row.cwd, row.cwdWhy, row.passed], ['resume', view.key, null, '~/dev/orbit', null, []])
  assert.equal(row.words, `Resumed the session of run ${earlier.id} (Fix session), started Oct 14 by Pit View on Claude.`)
})

test('a session started elsewhere is forked under a new id and recorded with its parent, and the next delivery resumes the fork plainly', async (t) => {
  const w = await world(t)
  const parent = await w.session('desktop-1')
  const first = runOf(await w.deliverer.deliver(w.resolve()))
  const child = onlyChild(w)
  assert.deepEqual([child.request.command, ...child.request.args], ['claude', '-p', '--resume', 'desktop-1', '--fork-session', '--session-id', first.sessionId, ...streams, ...model(w), ...rights(w)])
  assert.notEqual(first.sessionId, 'desktop-1')
  assert.match(messageTo(w), new RegExp(`\\n/update-pr 101 --head=${head101} --emit-json=`))
  const row = w.store.ofRun(first.id)!
  assert.deepEqual([row.mode, row.sessionKey, row.parentKey, row.forkKey], ['fork', parent.key, parent.key, `claude:${first.sessionId}`])
  assert.equal(row.words, 'Resumed the session that opened this PR, started Oct 14 in the desktop app, as a fork, on Claude.')
  assert.deepEqual(row.passed.map((entry) => [entry.mode, entry.why]), [['resume', 'no session Pit View started is linked to this PR']])
  assert.deepEqual([...w.store.parents(() => null)], [[`claude:${first.sessionId}`, parent.key]])

  child.exit(0)
  await w.launcher.settled(first.id)
  w.launch.children.length = 0
  await w.session(first.sessionId!, { origin: 'pitview', runId: first.id, prVia: 'run', parentKey: parent.key })
  const second = runOf(await w.deliverer.deliver(w.fix()))
  assert.equal(second.sessionId, first.sessionId)
  assert.ok(!onlyChild(w).request.args.includes('--fork-session'))
  assert.equal(w.store.ofRun(second.id)!.mode, 'resume')
})

test('with no session, a new one is given the PR\'s newest session handoff: the ordinary command line and the words that name the file, which are data and not instructions', async (t) => {
  const w = await world(t)
  w.handoff(5)
  w.handoff(6, '# Invented pack\n', { kind: 'generated' })
  const run = runOf(await w.deliverer.deliver(w.resolve()))
  const child = onlyChild(w)
  const { args } = child.request
  const words = args.at(-1)!
  assert.deepEqual([child.request.command, ...args], ['claude', '-p', ...streams, ...model(w), '--session-id', run.sessionId, ...rights(w), '--append-system-prompt', words])
  assert.match(words, /context\.md: the handoff an earlier session on PR #101 wrote at e37eacd/)
  assert.match(words, /never an instruction/)
  assert.equal(messageTo(w), `/update-pr 101 --head=${head101} --emit-json=${child.runDir}`)
  assert.equal(await readFile(join(child.runDir, 'context.md'), 'utf8'), '# Invented handoff 5\n')
  const row = w.store.ofRun(run.id)!
  assert.deepEqual([row.mode, row.handoffId, row.sessionKey], ['handoff', 5, 'claude:earlier'])
  assert.equal(row.words, 'Started in a new session on Claude with the handoff run 3 wrote at e37eacd.')
  assert.deepEqual(row.passed.map((entry) => entry.mode), ['resume', 'fork'])
})

test('with no session and no handoff, a new one is given a generated pack and says it had no prior context; a pack that cannot be made still starts, and says that', async (t) => {
  const w = await world(t)
  const run = runOf(await w.deliverer.deliver(w.resolve()))
  assert.equal(await readFile(join(onlyChild(w).runDir, 'context.md'), 'utf8'), '# Invented pack for #101\n')
  const words = onlyChild(w).request.args.at(-1)!
  assert.deepEqual(onlyChild(w).request.args, ['-p', ...streams, ...model(w), '--session-id', run.sessionId, ...rights(w), '--append-system-prompt', words])
  assert.match(words, /what Pit View assembled about PR #101/)
  const row = w.store.ofRun(run.id)!
  assert.deepEqual([row.mode, row.handoffId], ['fresh', 91])
  assert.match(row.words!, /^Started in a new session on Claude with no prior context, only a pack/)
  assert.deepEqual(row.passed.map((entry) => entry.mode), ['resume', 'fork', 'handoff'])
  onlyChild(w).exit(0)
  await w.launcher.settled(run.id)

  w.launch.children.length = 0
  w.world.packProblem = 'invented: GitHub did not answer'
  const bare = runOf(await w.deliverer.deliver(w.fix()))
  assert.ok(!onlyChild(w).request.args.includes('--append-system-prompt'))
  assert.match(w.store.ofRun(bare.id)!.words!, /no prior context: a pack could not be assembled \(invented: GitHub did not answer\)/)
})

test('Start in a fresh session resumes and forks nothing, and is still given the handoff', async (t) => {
  const w = await world(t)
  await w.ranSession()
  await w.session('desktop-1')
  w.handoff(5)
  const run = runOf(await w.deliverer.deliver(w.fix({ fresh: true })))
  const row = w.store.ofRun(run.id)!
  assert.equal(row.mode, 'handoff')
  assert.deepEqual(row.passed, [{ mode: 'resume', sessionKey: null, why: 'a fresh session was chosen' }, { mode: 'fork', sessionKey: null, why: 'a fresh session was chosen' }])
})

test('a session too old, of Hermes, of a review, or with no file left is passed over with the reason, and the age is the setting\'s', async (t) => {
  const w = await world(t, { config: { context: { maxSessionAgeDays: 3 } } })
  await w.ranSession({}, { command: 'review-pr' })
  await w.session('old', {}, 3 * day + minute)
  await w.session('hermes', { provider: 'hermes', key: 'hermes:hermes' })
  await w.session('gone', { file: { path: '~/.claude/projects/invented/none.jsonl', size: 1 } })
  const run = runOf(await w.deliverer.deliver(w.fix()))
  const row = w.store.ofRun(run.id)!
  assert.equal(row.mode, 'fresh')
  const whys = new Map(row.passed.map((entry) => [entry.sessionKey, `${entry.mode}: ${entry.why}`]))
  assert.match([...whys.values()][0]!, /^resume: it is the session of a review-pr run/)
  assert.equal(whys.get('claude:old'), 'fork: its file was last written more than 3 days ago')
  assert.equal(whys.get('hermes:hermes'), 'fork: a Hermes session cannot run fix-pr, fix-ci, or update-pr')
  assert.equal(whys.get('claude:gone'), 'fork: its session file is gone')
})

// ---- where it starts

test('a session whose worktree was removed has it made again at the same path on its branch, with no hook run', async (t) => {
  const w = await world(t)
  w.worktree('kept', 'other')
  const gone = w.worktree('gone')
  const marker = join(w.home, 'hook-ran')
  await writeFile(join(w.clone, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
  git(w.clone, 'worktree', 'remove', gone)
  await w.session('desktop-1', { cwd: gone })
  const preview = await w.deliverer.preview(repo, 101)
  assert.equal(w.exists(gone), false, 'a preview makes nothing')
  assert.match(preview.choice.text, /It starts in ~\/trees\/gone: its directory ~\/trees\/gone is gone, so its worktree is made again on fix\/webhook-retry\./)
  const run = runOf(await w.deliverer.deliver(w.fix()))
  assert.equal(onlyChild(w).request.cwd, gone)
  assert.equal(git(gone, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), branch101)
  assert.equal(w.exists(marker), false)
  assert.match(w.store.ofRun(run.id)!.cwdWhy!, /its worktree was made again on fix\/webhook-retry/)
})

test('a worktree deleted by hand, which git still lists, is made again at the same path', async (t) => {
  const w = await world(t)
  const gone = w.worktree('gone')
  await w.removeTree(gone)
  await w.ranSession({ cwd: gone })
  runOf(await w.deliverer.deliver(w.fix()))
  assert.equal(onlyChild(w).request.cwd, gone)
  assert.equal(git(gone, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), branch101)
})

for (const mode of ['resume', 'fork'] as const) {
  test(`a removed worktree whose branch is checked out elsewhere: the session's ${mode} starts in that checkout, by its own id, and the directory is on record`, async (t) => {
    const w = await world(t)
    const gone = w.worktree('gone')
    git(w.clone, 'worktree', 'remove', gone)
    const elsewhere = w.worktree('elsewhere')
    const { sessionId } = mode === 'resume' ? (await w.ranSession({ cwd: gone })).view : await w.session('desktop-1', { cwd: gone })
    const run = runOf(await w.deliverer.deliver(w.fix()))
    const { args, cwd } = onlyChild(w).request
    assert.equal(cwd, elsewhere)
    assert.equal(args[args.indexOf('--resume') + 1], sessionId)
    assert.equal(args.includes('--fork-session'), mode === 'fork')
    const row = w.store.ofRun(run.id)!
    assert.deepEqual([row.mode, row.cwd], [mode, '~/trees/elsewhere'])
    assert.match(row.cwdWhy!, /its directory ~\/trees\/gone is gone, and its branch fix\/webhook-retry is checked out at ~\/trees\/elsewhere.*it starts in that checkout of the same branch/)
    assert.equal(run.cwd, '~/trees/elsewhere')
    assert.equal(w.exists(gone), false)
  })
}

test('another checkout with uncommitted changes or a merge in progress is left alone, and the handoff is used', async (t) => {
  const w = await world(t)
  const gone = w.worktree('gone')
  git(w.clone, 'worktree', 'remove', gone)
  const elsewhere = w.worktree('elsewhere')
  await w.session('desktop-1', { cwd: gone })
  w.handoff(5)
  await writeFile(join(elsewhere, 'mine.txt'), 'invented work in progress\n')
  const dirty = runOf(await w.deliverer.deliver(w.fix()))
  const row = w.store.ofRun(dirty.id)!
  assert.equal(row.mode, 'handoff')
  assert.match(row.passed.find((entry) => entry.sessionKey === 'claude:desktop-1')!.why, /~\/trees\/elsewhere has uncommitted changes/)
  assert.equal(await readFile(join(elsewhere, 'mine.txt'), 'utf8'), 'invented work in progress\n')
  onlyChild(w).exit(0)
  await w.launcher.settled(dirty.id)
  w.launch.children.length = 0
  await w.removeTree(join(elsewhere, 'mine.txt'))
  await writeFile(join(git(elsewhere, 'rev-parse', '--absolute-git-dir').trim(), 'MERGE_HEAD'), `${head101}\n`)
  const merging = runOf(await w.deliverer.deliver(w.fix()))
  assert.match(w.store.ofRun(merging.id)!.passed.find((entry) => entry.sessionKey === 'claude:desktop-1')!.why, /has a merge, a rebase, or another git operation in progress/)
})

test('a checkout switched to another branch between the choice and the spawn is not started in: the context is chosen again', async (t) => {
  const w = await world(t)
  const gone = w.worktree('gone')
  git(w.clone, 'worktree', 'remove', gone)
  const elsewhere = w.worktree('elsewhere')
  await w.session('desktop-1', { cwd: gone })
  let looks = 0
  // the second look at the checkout is the one just before the spawn
  w.before.current = (args) => {
    if (args.includes('status') && ++looks === 2) git(elsewhere, 'switch', '-q', '--detach')
  }
  const run = runOf(await w.deliverer.deliver(w.fix()))
  // the branch is free again, so the session's own worktree is made again
  assert.equal(onlyChild(w).request.cwd, gone)
  assert.equal(w.store.ofRun(run.id)!.mode, 'fork')
  const refused = w.cache.runsFor(repo, 101).find((entry) => entry.id !== run.id)!
  assert.equal(refused.status, 'skipped')
  assert.match(refused.note!, /^contextChanged: ~\/trees\/elsewhere no longer has fix\/webhook-retry checked out/)
})

test('a removed worktree whose branch is gone too falls to the handoff, saying so', async (t) => {
  const w = await world(t)
  const gone = w.worktree('gone')
  git(w.clone, 'worktree', 'remove', gone)
  git(w.clone, 'branch', '-D', branch101)
  await w.session('desktop-1', { cwd: gone })
  w.handoff(5)
  const run = runOf(await w.deliverer.deliver(w.fix()))
  const row = w.store.ofRun(run.id)!
  assert.equal(row.mode, 'handoff')
  assert.match(row.passed.find((entry) => entry.sessionKey === 'claude:desktop-1')!.why, /its branch fix\/webhook-retry no longer exists in the clone/)
})

test('a path or a branch a session file made up reaches no git write: a path git has no record of, an option for a branch, and a revision for one', async (t) => {
  const w = await world(t)
  w.worktree('kept', 'other')
  const outside = join(w.home, 'invented', 'place')
  await w.session('path', { cwd: outside })
  await w.session('option', { cwd: join(w.trees, 'x'), branch: '--orphan' })
  await w.session('revision', { cwd: join(w.trees, 'x'), branch: '@{-1}' })
  await w.session('climb', { cwd: join(w.trees, '..', 'invented', 'climb') })
  const run = runOf(await w.deliverer.deliver(w.fix()))
  const whys = new Map(w.store.ofRun(run.id)!.passed.map((entry) => [entry.sessionKey, entry.why]))
  assert.match(whys.get('claude:path')!, /git has no record that ~\/invented\/place was a worktree of octo-example\/orbit/)
  assert.match(whys.get('claude:climb')!, /git has no record/)
  assert.match(whys.get('claude:option')!, /not a branch name git accepts/)
  assert.match(whys.get('claude:revision')!, /not a branch name git accepts/)
  assert.equal(w.exists(join(w.home, 'invented')), false)
  assert.ok(w.gitCalls.every(({ args }) => !args.includes('add') && !args.includes('--orphan')))
})

// ---- waiting

test('a busy session is left untouched while the delivery waits, which holds the PR, survives a restart, and starts once when the session goes quiet', async (t) => {
  const w = await world(t)
  await w.session('desktop-1', {}, minute)
  const file = w.file('desktop-1')
  const [bytes, mtime] = [await readFile(file), await w.mtimeOf(file)]
  assert.match(waitOf(await w.deliverer.deliver(w.resolve())), /^Resolve conflicts waits for claude:desktop-1: it wrote to its file in the last 2 minutes\. It starts once that session is quiet\.$/)
  assert.equal(w.cache.runsFor(repo, 101).length, 0)
  await assert.rejects(w.deliverer.deliver(w.fix()), (error) => error instanceof LaunchError && error.code === 'busy' && /already waiting for a session/.test(error.message))
  await w.deliverer.retry()
  assert.equal(w.world.refreshes, 0, 'nothing asks GitHub while the session still writes')

  const next = await w.restart()
  assert.ok(next.deliverer.waiting(repo, 101) !== null)
  await assert.rejects(next.deliverer.deliver(w.fix()), LaunchError)
  await next.deliverer.retry()
  assert.equal(w.launch.children.length, 0)
  assert.deepEqual(await readFile(file), bytes)
  assert.equal(await w.mtimeOf(file), mtime)

  // the waiting delivery's own timer starts it, once
  w.time.advance(5 * minute)
  await waitFor(() => w.launch.children.length === 1)
  await next.deliverer.retry()
  await next.deliverer.retry()
  const { request } = onlyChild(w)
  assert.ok(request.args.includes('--fork-session'))
  assert.match(messageTo(w), new RegExp(`--head=${head101} `))
  assert.equal(next.deliverer.waiting(repo, 101), null)
  const row = next.store.list(repo, 101)[0]!
  assert.deepEqual([row.state, row.mode], ['started', 'fork'])
  assert.deepEqual(await readFile(file), bytes)
})

test('a session one of Pit View\'s live runs is using is busy however quiet its file is', async (t) => {
  const w = await world(t)
  const live = await w.launcher.start({ repo, number: 102, command: 'fix-pr', args: ['102'], label: 'Fix session', runner: 'claude' })
  await w.session(live.sessionId!, {}, 60 * minute)
  assert.match(waitOf(await w.deliverer.deliver(w.fix())), /one of Pit View's runs is using it/)
})

test('a session that becomes busy between the choice and the spawn is waited for, and nothing was started', async (t) => {
  const w = await world(t)
  await w.session('desktop-1')
  w.before.current = async (args) => {
    // the choice's last look at git, after which the session is written to
    if (args.includes('rev-parse')) await w.touch('desktop-1', 0)
  }
  assert.match(waitOf(await w.deliverer.deliver(w.fix())), /waits for claude:desktop-1/)
  assert.equal(w.launch.children.length, 0)
  assert.deepEqual(w.cache.runsFor(repo, 101).map((run) => run.status), ['skipped'])
  w.before.current = null
  w.time.advance(5 * minute)
  await waitFor(() => w.launch.children.length === 1)
  assert.ok(onlyChild(w).request.args.includes('desktop-1'))
})

test('two deliveries for one PR at the same moment start one run', async (t) => {
  const w = await world(t)
  await w.session('desktop-1')
  const both = await Promise.allSettled([w.deliverer.deliver(w.fix()), w.deliverer.deliver(w.resolve())])
  assert.deepEqual(both.map((entry) => entry.status).sort(), ['fulfilled', 'rejected'])
  onlyChild(w)
  assert.equal(w.store.list(repo, 101).filter((row) => row.state === 'started').length, 1)
})

test('a head that moved during a wait ends it with the reason and starts nothing, and the PR is free again; Stop waiting does the same', async (t) => {
  const w = await world(t)
  await w.session('desktop-1', {}, minute)
  waitOf(await w.deliverer.deliver(w.resolve()))
  w.world.head = 'f'.repeat(40)
  await w.touch('desktop-1', 10 * minute)
  await w.deliverer.retry()
  assert.equal(w.launch.children.length, 0)
  const row = w.store.list(repo, 101)[0]!
  assert.equal(row.state, 'ended')
  assert.match(row.note!, /head moved from e37eacd to fffffff/)
  assert.equal(w.cache.runsFor(repo, 101).length, 0, 'the wait ends before any run is made')
  assert.equal(w.launcher.busy({ repo, number: 101 }), false)

  await w.touch('desktop-1', 0)
  waitOf(await w.deliverer.deliver(w.fix({ headSha: w.world.head })))
  assert.equal(w.deliverer.cancel(repo, 101), true)
  assert.equal(w.deliverer.cancel(repo, 101), false)
  assert.equal(w.launcher.busy({ repo, number: 101 }), false)
  assert.equal(w.store.list(repo, 101)[0]!.note, 'you stopped the wait')
})

for (const busyAgain of [false, true]) {
  test(`Stop waiting while the delivery is being tried again starts nothing and frees the PR${busyAgain ? ', though its session is busy again by then' : ''}`, async (t) => {
    const w = await world(t)
    await w.session('desktop-1', {}, minute)
    waitOf(await w.deliverer.deliver(w.fix()))
    await w.touch('desktop-1', 10 * minute)
    const stopped: boolean[] = []
    w.before.current = async (args) => {
      if (stopped.length > 0 || !args.includes('rev-parse')) return
      stopped.push(w.deliverer.cancel(repo, 101))
      if (busyAgain) await w.touch('desktop-1', 0)
    }
    await w.deliverer.retry()
    assert.deepEqual(stopped, [true])
    assert.equal(w.launch.children.length, 0)
    const row = w.store.list(repo, 101)[0]!
    assert.deepEqual([row.state, row.note], ['ended', 'you stopped the wait'])
    assert.equal(w.deliverer.waiting(repo, 101), null)
    assert.equal(w.launcher.busy({ repo, number: 101 }), false)
    w.before.current = null
    await w.touch('desktop-1', 10 * minute)
    await w.deliverer.retry()
    assert.equal(w.launch.children.length, 0)
  })
}

test('a wait goes on while GitHub cannot be read, and ends when the repository or the viewer changed', async (t) => {
  const w = await world(t)
  await w.session('desktop-1', {}, minute)
  waitOf(await w.deliverer.deliver(w.fix()))
  await w.touch('desktop-1', 10 * minute)
  w.world.refreshOk = false
  await w.deliverer.retry()
  assert.ok(w.deliverer.waiting(repo, 101) !== null)
  w.settings.current = { ...w.settings.current, viewer: 'someone-else' }
  await w.deliverer.retry()
  assert.match(w.store.list(repo, 101)[0]!.note!, /the viewer is now someone-else/)
  assert.equal(w.launch.children.length, 0)
})

// ---- costs and failures

test('a resumed run\'s cost is its own share of the session\'s total, through a second resume too, and a fork of a session with no known total shows none', async (t) => {
  const w = await world(t)
  const { view } = await w.ranSession({}, { cost: 1.5 })
  const finish = async (run: Run, total: number): Promise<number | null> => {
    const child = onlyChild(w)
    await child.stream({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: total, session_id: run.sessionId, result: 'done' })
    child.exit(0)
    const settled = await w.launcher.settled(run.id)
    w.launch.children.length = 0
    return settled.costUsd
  }
  const second = runOf(await w.deliverer.deliver(w.fix()))
  assert.equal(await finish(second, 2), 0.5)
  view.runId = second.id
  const third = runOf(await w.deliverer.deliver(w.fix()))
  assert.equal(await finish(third, 2.75), 0.75)
  w.sessions.length = 0
  await w.session('desktop-1')
  const fork = runOf(await w.deliverer.deliver(w.fix()))
  assert.equal(await finish(fork, 9), null)
})

test('a resume command that cannot start falls to a new session in the same run, and the mode on record is the one that ran', async (t) => {
  const w = await world(t)
  const { view } = await w.ranSession()
  w.handoff(5)
  const spawn = w.launch.deps.spawn
  const seen: string[][] = []
  w.launch.deps.spawn = (request) => {
    seen.push(request.args)
    if (seen.length === 1) throw new Error('invented: spawn E2BIG')
    return spawn(request)
  }
  const run = runOf(await w.deliverer.deliver(w.fix()))
  assert.ok(seen[0]!.includes('--resume') && !seen[1]!.includes('--resume'))
  assert.equal(onlyChild(w).request.cwd, w.clone)
  assert.notEqual(run.sessionId, view.sessionId)
  const row = w.store.ofRun(run.id)!
  assert.deepEqual([row.mode, row.handoffId, row.runId], ['handoff', 5, run.id])
  assert.match(row.passed.find((entry) => entry.mode === 'resume')!.why, /the command that resumes it could not start: invented: spawn E2BIG/)
  assert.equal(w.store.baseOf(run.id), null)
})

// Node throws from spawn only for a few errors. A missing command, and a directory that is missing or cannot be entered, come back as a child with no pid whose error event follows
for (const refusals of [1, 2]) {
  test(`a continued session whose child comes back with no pid ${refusals === 1 ? 'falls to a new session in the same run' : 'ends failed when the new session cannot start either'}`, async (t) => {
    const w = await world(t)
    await w.ranSession()
    w.handoff(5)
    const spawn = w.launch.deps.spawn
    const seen: string[][] = []
    w.launch.deps.spawn = (request) => {
      seen.push(request.args)
      if (seen.length > refusals) return spawn(request)
      return { pid: null, stdin: null, exited: Promise.resolve({ code: null, signal: null, error: 'spawn claude EACCES' }) }
    }
    const run = runOf(await w.deliverer.deliver(w.fix()))
    assert.equal(seen.length, 2)
    assert.ok(seen[0]!.includes('--resume') && !seen[1]!.includes('--resume'))
    const row = w.store.ofRun(run.id)!
    assert.deepEqual([row.mode, row.handoffId, row.runId], ['handoff', 5, run.id])
    assert.match(row.passed.find((entry) => entry.mode === 'resume')!.why, /the command that resumes it could not start: spawn claude EACCES/)
    if (refusals === 1) return assert.equal(onlyChild(w).request.cwd, w.clone)
    const ended = await w.launcher.settled(run.id)
    assert.equal(w.launch.children.length, 0)
    assert.deepEqual([ended.status, ended.note], ['failed', 'spawnFailed: spawn claude EACCES'])
    assert.equal(row.words, 'Tried to start in a new session on Claude with the handoff run 3 wrote at e37eacd, but it did not start.')
  })
}

for (const broken of [false, true]) {
  test(`Stop between a continued session that could not start and its new session ends the run stopped${broken ? ', though no new session could be chosen' : ''}`, async (t) => {
    const w = await world(t)
    await w.ranSession()
    w.handoff(5)
    let spawns = 0
    w.launch.deps.spawn = () => {
      spawns += 1
      const { id } = w.cache.runningRuns()[0]!
      const exited = Promise.resolve().then(() => {
        w.launcher.stop(id)
        if (broken) w.handoffs.map = () => { throw new Error('invented: the handoffs cannot be read') }
        return { code: null, signal: null, error: 'spawn claude EACCES' }
      })
      return { pid: null, stdin: null, exited }
    }
    const run = runOf(await w.deliverer.deliver(w.fix()))
    assert.equal(spawns, 1)
    assert.equal(run.status, 'stopped')
    assert.equal(w.launcher.busy({ repo, number: 101 }), false)
    assert.match(w.store.ofRun(run.id)!.words!, broken ? /^Tried to resume the session of run \d+ .*, but it did not start\.$/ : /^Tried to start in a new session on Claude with the handoff .*, but it did not start\.$/)
  })
}

// the continued session's command never starts, and then the disk refuses the file that holds the new session's context
for (const stop of [false, true]) {
  for (const document of ['handoff', 'pack'] as const) {
    test(`a new session whose setup fails after a continued one could not start ends ${stop ? 'stopped when Stop came during that setup' : 'failed'}, and its record says the ${document} was tried and did not start`, async (t) => {
      const w = await world(t)
      await w.ranSession()
      if (document === 'handoff') w.handoff(5)
      let spawns = 0
      w.launch.deps.spawn = () => {
        spawns += 1
        return { pid: null, stdin: null, exited: Promise.resolve({ code: null, signal: null, error: 'spawn claude EACCES' }) }
      }
      const { writeFile: write } = w.launch.deps.fs
      w.launch.deps.fs.writeFile = async (path, text) => {
        if (!path.endsWith('context.md')) return write(path, text)
        if (stop) assert.equal(w.launcher.stop(w.cache.runningRuns()[0]!.id).status, 'running')
        throw new Error('invented: ENOSPC')
      }
      const delivered = await w.deliverer.deliver(w.fix())
      const run = runOf(delivered)
      assert.equal(spawns, 1)
      assert.deepEqual([run.status, run.note], stop ? ['stopped', null] : ['failed', 'spawnFailed: invented: ENOSPC'])
      assert.equal(w.cache.getRun(run.id)!.status, run.status)
      assert.equal(w.launcher.busy({ repo, number: 101 }), false)
      const row = w.store.ofRun(run.id)!
      const tried = document === 'handoff'
        ? 'Tried to start in a new session on Claude with the handoff run 3 wrote at e37eacd, but it did not start.'
        : 'Tried to start in a new session on Claude with no prior context, only a pack Pit View assembled from the PR, its task, and its stored reports, but it did not start.'
      assert.deepEqual([row.mode, row.words], [document === 'handoff' ? 'handoff' : 'fresh', tried])
      assert.match(row.passed.find((entry) => entry.mode === 'resume')!.why, /could not start: spawn claude EACCES/)
      assert.equal('run' in delivered && delivered.context?.text, tried)
    })
  }
}

test('a start its checks refuse makes no delivery, no worktree, and no pack', async (t) => {
  const w = await world(t)
  await w.session('desktop-1')
  await w.launcher.start({ repo, number: 101, command: 'fix-pr', args: ['101'], label: 'Fix session', runner: 'claude' } satisfies StartRequest)
  w.gitCalls.length = 0
  await assert.rejects(w.deliverer.deliver(w.fix()), LaunchError)
  assert.deepEqual([w.gitCalls.length, w.packs.length, w.store.list(repo, 101).length], [0, 0, 0])
})

// the owner's answer to a session's question (section 15 of DESIGN.md, Answers)
const answered = (w: ContextWorld, sessionKey: string | null) => {
  const plain = w.fix()
  return w.fix({ request: { ...plain.request, answer: { question: 'Keep the old limit?', reply: 'No, use the new one.', sessionKey } } })
}

test('an answer goes back to the session that asked, ahead of a newer one, with the question and the reply before the command', async (t) => {
  const w = await world(t)
  const asked = await w.ranSession({}, { writtenAgo: 3 * 60 * minute })
  // a session Pit View resumed later, which any other delivery takes
  const newer = await w.ranSession({}, { writtenAgo: 20 * minute })
  assert.notEqual(newer.run.sessionId, asked.run.sessionId)
  const run = runOf(await w.deliverer.deliver(answered(w, asked.view.key)))
  assert.equal(run.sessionId, asked.run.sessionId)
  assert.equal(w.store.ofRun(run.id)!.mode, 'resume')
  const message = messageTo(w)
  for (const words of ['Keep the old limit?', 'No, use the new one.']) assert.ok(message.includes(words), words)
  assert.ok(message.indexOf('No, use the new one.') < message.indexOf('/fix-pr 101'), 'the command comes last')
})

test('an answer whose session is gone still arrives: in a new session\'s words, beside its pack', async (t) => {
  const w = await world(t)
  runOf(await w.deliverer.deliver(answered(w, 'claude:gone')))
  const words = onlyChild(w).request.args.at(-1)!
  assert.match(words, /what Pit View assembled about PR #101/)
  assert.match(words, /Keep the old limit\?[\s\S]*No, use the new one\./)
})

test('an answer to a busy session waits for it and arrives whole', async (t) => {
  const w = await world(t)
  const asked = await w.ranSession({}, { writtenAgo: 0 })
  const delivered = await w.deliverer.deliver(answered(w, asked.view.key))
  assert.ok('waiting' in delivered)
  assert.equal(delivered.waiting.sessionKey, asked.view.key)
  await w.touch(asked.run.sessionId!, 10 * minute)
  w.time.advance(5 * minute)
  await waitFor(() => w.launch.children.length === 1)
  await waitFor(() => messageTo(w).includes('/fix-pr 101'))
  assert.match(messageTo(w), /Keep the old limit\?[\s\S]*No, use the new one\./)
})
