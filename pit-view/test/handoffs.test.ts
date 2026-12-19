// test/handoffs.test.ts
// handoffs (section 14 of DESIGN.md, Handoffs), piece by piece: the handoff a fix or update result names, its storage at the head it was written at, whether a handoff is at the PR's head now, the generated pack's contents, which way Write handoff goes, and the fork it starts. Every repository, task, session, and line here is invented
import assert from 'node:assert/strict'
import { access, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Run } from '../src/cache.ts'
import { currencyOf, documentHead, handoffView, openHandoffStore, packMarkdown, runHandoffHead } from '../src/handoffs.ts'
import type { PackInput } from '../src/handoffs.ts'
import { chooseWrite, createWriter, forkInvocation, WriteBusyError, WriteRefusedError, writeBusyMs, writeMaxSessionAgeMs } from '../src/handoffwrite.ts'
import { fixMismatch, parseResult, updateMismatch } from '../src/launcher.ts'
import type { Exit, FixResult, SpawnRequest, UpdateResult } from '../src/launcher.ts'
import type { SessionView } from '../src/sessions.ts'
import { openWorkStore } from '../src/workstore.ts'
import { handoffRows, writeModel } from '../public/handoffview.ts'
import type { HandoffList } from '../public/handoffview.ts'
import { fixHead, fixPushedHead, fixResult, tempDir, updateHead, updateResult } from './helpers.ts'

const repo = 'octo-example/orbit'
const startedAt = '2026-10-26T14:00:00.000Z'
const clock = { now: () => Date.parse('2026-10-26T14:30:00.000Z') }

const parsed = (value: Record<string, unknown>) => {
  const result = parseResult(JSON.stringify(value))
  assert.ok(result.ok, result.ok ? '' : result.error)
  return result.value
}

test('a fix or update result may name its handoff, as a path or null, and one written before the field existed is still read', () => {
  for (const make of [fixResult, updateResult]) {
    assert.equal((parsed(make({ handoff: '~/agents/output/HANDOFF-101.md' })) as FixResult).handoff, '~/agents/output/HANDOFF-101.md')
    assert.equal((parsed(make({ handoff: null })) as FixResult).handoff, null)
    assert.equal('handoff' in parsed(make()), false)
    for (const wrong of [3, '', ['~/agents/output/HANDOFF-101.md']]) {
      const result = parseResult(JSON.stringify(make({ handoff: wrong })))
      assert.deepEqual(result, { ok: false, error: 'result.json: handoff must be a path or null' })
    }
  }
})

test('a handoff named for another PR, or not a handoff at all, contradicts the result', () => {
  assert.equal(fixMismatch(parsed(fixResult({ handoff: '~/agents/output/HANDOFF-101.md' })) as FixResult), null)
  assert.match(fixMismatch(parsed(fixResult({ handoff: '~/agents/output/HANDOFF-102.md' })) as FixResult) ?? '', /handoff ~\/agents\/output\/HANDOFF-102\.md is not HANDOFF-101\.md/)
  assert.match(fixMismatch(parsed(fixResult({ handoff: '~/agents/output/FIX-101.md' })) as FixResult) ?? '', /is not HANDOFF-101\.md/)
  assert.equal(updateMismatch(parsed(updateResult({ handoff: '~/agents/output/HANDOFF-101.md' })) as UpdateResult), null)
  assert.match(updateMismatch(parsed(updateResult({ handoff: '~/agents/output/PR-101.md' })) as UpdateResult) ?? '', /is not HANDOFF-101\.md/)
  // a run that stopped before resolving its target cannot name one
  assert.match(updateMismatch(parsed(updateResult({ target: null, pushed: null, notPushedReason: null, status: 'failed', error: 'no PR', handoff: '~/agents/output/HANDOFF-101.md' })) as UpdateResult) ?? '', /is not HANDOFF-<n>\.md/)
})

test('a handoff is stored against the head it was written at: the pushed head, else the head the run read', () => {
  assert.equal(runHandoffHead(parsed(fixResult()) as FixResult), fixPushedHead)
  assert.equal(runHandoffHead(parsed(fixResult({ pushed: null, notPushedReason: 'nothingToFix' })) as FixResult), fixHead)
  assert.equal(runHandoffHead(parsed(updateResult({ pushed: null, notPushedReason: 'upToDate', method: null, methodReason: null })) as UpdateResult), updateHead)
  assert.equal(runHandoffHead(parsed(updateResult({ head: null, upstream: null, pushed: null, notPushedReason: null, method: null, methodReason: null, status: 'failed', error: 'x' })) as UpdateResult), null)
})

test('a handoff at the PR\'s head is current; one at an older head says so, naming both', () => {
  assert.deepEqual(currencyOf(fixPushedHead, fixPushedHead.toUpperCase()), { current: true, note: null })
  assert.deepEqual(currencyOf(fixPushedHead, null), { current: null, note: null })
  const older = currencyOf(fixHead, fixPushedHead)
  assert.equal(older.current, false)
  assert.equal(older.note, `Written at an older head, ${fixHead.slice(0, 7)}; the PR's head is now ${fixPushedHead.slice(0, 7)}, so what came after it is not in this handoff.`)
  assert.match(currencyOf(null, fixPushedHead).note ?? '', /not on record/)
})

// a store over a fresh work store, with an invented fix run of #101 whose handoff is in its own run folder
const runHandoff = '~/.local/state/pit-view/runs/7/HANDOFF-101.md'
const storeRig = async () => {
  const { dir: home, cleanup } = await tempDir()
  const stateDir = join(home, '.local', 'state', 'pit-view')
  const reportsDir = join(home, 'agents', 'output')
  await mkdir(reportsDir, { recursive: true })
  const runDir = join(stateDir, 'runs', '7')
  await mkdir(runDir, { recursive: true })
  const work = openWorkStore({ stateDir })
  const logs: string[] = []
  const store = openHandoffStore({ db: work.db, stateDir, home, clock, log: (line) => logs.push(line) })
  const run = (patch: Partial<Run> = {}): Run => ({
    id: 7, repo, number: 101, command: 'fix-pr', args: ['101'], label: 'Fix session', runner: 'claude', cwd: '~/dev/orbit', dir: '~/.local/state/pit-view/runs/7',
    sessionId: 'aaaa-1111', pid: null, pidStartedAt: null, startedAt, lastStepAt: null, step: null, stepState: null, steps: null, finishedAt: null, status: 'done',
    result: parsed(fixResult({ handoff: runHandoff })), note: null, costUsd: null, resume: null, origin: 'manual', tick: null, reason: null,
    queuedAt: null, posting: false, worktree: null, jumped: false, resolvedByHand: false, firstNote: null, reportHash: null, postAttemptedAt: null, headOid: null,
    extraInstructions: null, models: null, sessionStart: null, postForm: null, postHead: null, markCleared: null, ...patch,
  })
  return { home, stateDir, reportsDir, runDir, work, store, run, logs, cleanup: async () => { work.close(); await cleanup() } }
}

const document = '# Handoff: PR #101 Invented retries\n\nPR: #101 `fix/webhook-retry` @ `bbbbbbb` into `main`\n\n## What was asked\n\nBack off between retries.\n'

test('a fix run\'s end copies its handoff into Pit View\'s folder once, at the pushed head, linked to the PR\'s work item', async () => {
  const r = await storeRig()
  try {
    r.work.db.prepare('INSERT INTO links (dispatch_id, kind, ref, origin, created_at) VALUES (1001, \'pr\', ?, \'auto\', ?)').run(`${repo}#101`, startedAt)
    await writeFile(join(r.runDir, 'HANDOFF-101.md'), document)
    const stored = await r.store.ingestRun(r.run())
    assert.ok(stored !== null)
    assert.deepEqual([stored.prNumber, stored.headSha, stored.kind, stored.sessionKey, stored.runId, stored.command, stored.dispatchId, stored.sourcePath], [101, fixPushedHead, 'session', 'claude:aaaa-1111', 7, 'fix-pr', 1001, runHandoff])
    assert.equal(stored.path, join(r.stateDir, 'handoffs', `${stored.sha256}.md`))
    assert.equal(await readFile(stored.path, 'utf8'), document)
    assert.equal((await stat(stored.path)).mode & 0o777, 0o600)
    assert.deepEqual(r.work.db.prepare('SELECT dispatch_id, kind, ref, origin FROM links WHERE kind = \'handoff\'').all().map((row) => ({ ...row })), [{ dispatch_id: 1001, kind: 'handoff', ref: String(stored.id), origin: 'launch' }])
    // a later run overwrites the file; the stored copy is the one the run wrote
    await writeFile(join(r.runDir, 'HANDOFF-101.md'), 'later\n')
    const read = await r.store.read(stored.id)
    assert.ok(read !== null && 'text' in read)
    assert.equal(read.text, document)
    // the same run's end again (recovery) stores nothing more
    assert.equal(await r.store.ingestRun(r.run()), null)
    assert.equal(r.store.list(repo, 101).length, 1)
  } finally {
    await r.cleanup()
  }
})

test('an update run that pushed nothing stores its handoff at the head it read', async () => {
  const r = await storeRig()
  try {
    await writeFile(join(r.runDir, 'HANDOFF-101.md'), document)
    const result = parsed(updateResult({ pushed: null, notPushedReason: 'upToDate', method: null, methodReason: null, conflicts: [], checks: [], handoff: runHandoff }))
    const stored = await r.store.ingestRun(r.run({ command: 'update-pr', result }))
    assert.deepEqual([stored?.headSha, stored?.command, stored?.dispatchId], [updateHead, 'update-pr', null])
  } finally {
    await r.cleanup()
  }
})

test('a handoff is not stored when the run named none, the file is older than the run, is outside the reports folder, or is not there', async () => {
  const r = await storeRig()
  try {
    assert.equal(await r.store.ingestRun(r.run({ result: parsed(fixResult()) })), null)
    assert.equal(await r.store.ingestRun(r.run({ id: 8 })), null)
    assert.match(r.logs.at(-1) ?? '', /cannot be read/)
    const path = join(r.runDir, 'HANDOFF-101.md')
    await writeFile(path, document)
    await utimes(path, new Date('2026-10-01T00:00:00Z'), new Date('2026-10-01T00:00:00Z'))
    assert.equal(await r.store.ingestRun(r.run({ id: 9 })), null)
    assert.match(r.logs.at(-1) ?? '', /before the run started/)
    await mkdir(join(r.home, 'elsewhere'), { recursive: true })
    await writeFile(join(r.home, 'elsewhere', 'HANDOFF-101.md'), document)
    assert.equal(await r.store.ingestRun(r.run({ id: 10, result: parsed(fixResult({ handoff: '~/elsewhere/HANDOFF-101.md' })) })), null)
    assert.match(r.logs.at(-1) ?? '', /not HANDOFF-101\.md in its run folder ~\/\.local\/state\/pit-view\/runs\/7/)
    assert.deepEqual(r.store.list(repo, 101), [])
  } finally {
    await r.cleanup()
  }
})

test('a run\'s handoff is taken only from its own run folder: another session\'s HANDOFF-<n>.md of the same PR, written while the run was going, is never stored as the run\'s', async () => {
  const r = await storeRig()
  try {
    await writeFile(join(r.runDir, 'HANDOFF-101.md'), document)
    // a Fix session started outside Pit View writes its own handoff of #101 after this run started
    await writeFile(join(r.reportsDir, 'HANDOFF-101.md'), '# Handoff: PR #101 another session\n')
    const stored = await r.store.ingestRun(r.run())
    assert.ok(stored !== null)
    assert.equal(stored.sourcePath, runHandoff)
    assert.equal(await readFile(stored.path, 'utf8'), document)
    // a result naming the shared file is not stored, however fresh that file is
    assert.equal(await r.store.ingestRun(r.run({ id: 11, result: parsed(fixResult({ handoff: '~/agents/output/HANDOFF-101.md' })) })), null)
    assert.equal(r.store.list(repo, 101).length, 1)
  } finally {
    await r.cleanup()
  }
})

test('the head a document describes is read from its PR line: a short SHA the PR\'s head starts with is that head, an older one is kept as named, and none is null', () => {
  const line = (sha: string): string => `# Handoff: PR #101 Invented retries\n\nPR: #101 \`fix/webhook-retry\` @ \`${sha}\` into \`main\`\n`
  assert.equal(documentHead(line(fixHead), 101, fixPushedHead), fixHead)
  assert.equal(documentHead(line(fixPushedHead.slice(0, 7)), 101, fixPushedHead), fixPushedHead)
  assert.equal(documentHead(line(fixPushedHead.toUpperCase()), 101, fixPushedHead), fixPushedHead)
  assert.equal(documentHead(line(fixHead.slice(0, 7)), 101, fixPushedHead), fixHead.slice(0, 7))
  assert.equal(documentHead(line(fixHead), 102, fixPushedHead), null)
  assert.equal(documentHead('# Handoff: PR #101\n\nNo head line.\n', 101, fixPushedHead), null)
})

test('a stored copy that changed on disk is not shown', async () => {
  const r = await storeRig()
  try {
    const stored = await r.store.add({ repo, number: 101, headSha: fixHead, sessionKey: null, kind: 'generated', body: document, command: 'generate' })
    await writeFile(stored.path, 'tampered\n')
    const read = await r.store.read(stored.id)
    assert.ok(read !== null && 'problem' in read)
    assert.match(read.problem, /changed since it was stored/)
  } finally {
    await r.cleanup()
  }
})

const packInput = (patch: Partial<PackInput> = {}): PackInput => ({
  repo,
  number: 101,
  at: '2026-10-26T14:30:00.000Z',
  pr: { title: 'Invented webhook retries', url: 'https://github.com/octo-example/orbit/pull/101', body: 'Invented description: retries back off now.', headRef: 'fix/webhook-retry', baseRef: 'main', headSha: fixPushedHead, author: 'vera-quill' },
  commits: [{ sha: fixCommits0, subject: 'Back off between retries', date: '2026-10-25T10:00:00Z' }, { sha: fixPushedHead, subject: 'Log the attempt number', date: null }],
  commitsTotal: 2,
  dispatchId: 1001,
  task: { id: 1001, title: 'Invented webhook retries', body: 'Invented task body: retries must back off.', status: 'open', externalTicket: { system: 'jira', key: 'ORB-251', url: null }, checklist: [{ text: 'Invented check one', checked: true }, { text: 'Invented check two', checked: false }] },
  taskProblem: null,
  register: [{ number: 41, text: 'Invented line one', sourceKind: 'meeting', sourceUrl: 'https://example.com/1', owner: 'someone', due: null }],
  reports: [{ kind: 'self', name: 'PR-101.md', sha: fixHead, createdAt: '2026-10-25T12:00:00Z', body: '# Invented self-review\n\nP2: invented finding' }],
  why: 'no session is linked to this PR',
  ...patch,
})
const fixCommits0 = 'cccccccccccccccccccccccccccccccccccccc01'

test('a generated pack holds the task body and checklist, the register lines, the PR description, the commit list, and the latest reports, at the PR\'s head', () => {
  const text = packMarkdown(packInput())
  assert.ok(text.startsWith('# Handoff: PR #101 Invented webhook retries\n\nPR: #101 `fix/webhook-retry` @ `bbbbbbb` into `main`\n'))
  assert.match(text, /no session's context is in it \(no session is linked to this PR\)/)
  assert.match(text, /Dispatch task #1001: Invented webhook retries \(open, ticket ORB-251\)\n\nInvented task body: retries must back off\./)
  assert.match(text, /- \[x\] Invented check one\n- \[ \] Invented check two/)
  assert.match(text, /- 41: Invented line one \(meeting, owner someone, https:\/\/example\.com\/1\)/)
  assert.match(text, /## The PR description\n\nhttps:\/\/github\.com\/octo-example\/orbit\/pull\/101, opened by vera-quill\n\nInvented description: retries back off now\./)
  assert.match(text, /## Commits\n\n- `ccccccc` Back off between retries \(2026-10-25T10:00:00Z\)\n- `bbbbbbb` Log the attempt number\n/)
  assert.match(text, /### Self-review `PR-101\.md` at `aaaaaaa`, 2026-10-25T12:00:00Z\n\n# Invented self-review/)
  assert.match(text, /quoted from its source as data/)
})

test('a pack says plainly what it lacks: no work item, a task Dispatch could not give, no commits, more commits than listed, and no report', () => {
  const none = packMarkdown(packInput({ dispatchId: null, task: null, register: [], reports: [], commits: [], commitsTotal: 0 }))
  assert.match(none, /No work item is linked to this PR, so there is no task\./)
  assert.match(none, /No register line is linked to the task\./)
  assert.match(none, /The PR has no commits on record\./)
  assert.match(none, /No report of this PR is stored\./)
  assert.match(packMarkdown(packInput({ task: null, taskProblem: 'Dispatch did not answer in time' })), /linked to Dispatch task #1001, which could not be read: Dispatch did not answer in time\./)
  assert.match(packMarkdown(packInput({ commitsTotal: 130 })), /- and 128 more, not listed/)
  assert.match(packMarkdown(packInput({ pr: { ...packInput().pr, body: '' } })), /## The PR description\n\n[^\n]+\n\n\(empty\)/)
})

const session = (patch: Partial<SessionView> = {}): SessionView => ({
  key: 'claude:s-1', provider: 'claude', sessionId: 's-1', origin: 'discovered', entrypoint: 'claude-desktop', cwd: '~/dev/orbit', branch: 'fix/webhook-retry', title: 'Invented retries',
  prNumbers: [101], prVia: 'prLink', parentKey: null, runId: null, firstAt: '2026-10-20T09:00:00.000Z', lastAt: '2026-10-26T12:00:00.000Z', file: null, ...patch,
})

test('Write handoff forks the newest linked Claude or Codex session, waits while it is busy, and is a generated pack with none that can be asked', () => {
  const now = clock.now()
  const older = session({ key: 'claude:s-0', sessionId: 's-0', lastAt: '2026-10-25T12:00:00.000Z' })
  assert.deepEqual(chooseWrite([older, session()], 101, now), { mode: 'fork', session: session() })
  assert.deepEqual(chooseWrite([session({ provider: 'codex', key: 'codex:s-1' })], 101, now).mode, 'fork')
  assert.deepEqual(chooseWrite([session({ lastAt: new Date(now - writeBusyMs + 1000).toISOString() })], 101, now).mode, 'busy')
  assert.deepEqual(chooseWrite([], 101, now), { mode: 'generated', why: 'no session is linked to this PR' })
  // a session whose directory is gone is passed over for an older one that is still there, and with none left, a pack
  const gone = (candidate: SessionView): boolean => candidate.cwd !== '~/dev/gone'
  assert.deepEqual(chooseWrite([session({ cwd: '~/dev/gone' }), older], 101, now, gone), { mode: 'fork', session: older })
  assert.deepEqual(chooseWrite([session({ cwd: '~/dev/gone' })], 101, now, gone), { mode: 'generated', why: 'the directory each linked session ran in is gone' })
  assert.deepEqual(chooseWrite([session({ prNumbers: [102] })], 101, now), { mode: 'generated', why: 'no session is linked to this PR' })
  assert.deepEqual(chooseWrite([session({ provider: 'hermes', key: 'hermes:s-1' })], 101, now), { mode: 'generated', why: 'no linked session can be continued headless here' })
  assert.deepEqual(chooseWrite([session({ lastAt: new Date(now - writeMaxSessionAgeMs - 1000).toISOString() })], 101, now), { mode: 'generated', why: 'every linked session is more than 14 days old' })
})

test('the fork\'s command line: Claude under a new session id with the message on stdin, Codex with its root and sandbox before fork', () => {
  const claude = forkInvocation({ session: session(), cwd: '/home/invented/dev/orbit', home: '/home/invented', message: 'Write it.', claudeModel: 'sonnet', outputDir: '/home/invented/agents/output', newSessionId: 'new-1' })
  assert.deepEqual(claude, {
    command: 'claude',
    args: ['-p', '--resume', 's-1', '--fork-session', '--session-id', 'new-1', '--output-format', 'json', '--model', 'sonnet', '--permission-mode', 'auto', '--add-dir', '/home/invented/agents'],
    stdin: 'Write it.', cwd: '/home/invented/dev/orbit', forkKey: 'claude:new-1',
  })
  const codex = forkInvocation({ session: session({ provider: 'codex', key: 'codex:s-1' }), cwd: '/home/invented/dev/orbit', home: '/home/invented', message: 'Write it.', claudeModel: 'sonnet', codexModel: 'gpt-invented', outputDir: '/home/invented/agents/output', newSessionId: 'new-1' })
  assert.deepEqual(codex.args, ['exec', '--json', '-m', 'gpt-invented', '-C', '/home/invented/dev/orbit', '-s', 'workspace-write', '--add-dir', '/home/invented/agents/output', 'fork', 's-1', 'Write it.'])
  assert.equal(codex.stdin, null)
})

test('a fork writes a file of its own, never a run\'s HANDOFF-<n>.md, and has it stored at the head it describes; one that ends without writing it is a failure the drawer can show', async () => {
  const { dir: home, cleanup } = await tempDir()
  try {
    await mkdir(join(home, 'dev', 'orbit'), { recursive: true })
    const reportsDir = join(home, 'agents', 'output')
    await mkdir(reportsDir, { recursive: true })
    const spawned: SpawnRequest[] = []
    const stdin: string[] = []
    const ends: ((exit: Exit) => void)[] = []
    const stored: unknown[] = []
    const timers = { set: () => 1, clear: () => {} }
    const writer = createWriter({
      spawn: (request) => {
        spawned.push(request)
        return { pid: 9001, stdin: { write: (text) => stdin.push(text), end: () => {} }, exited: new Promise<Exit>((resolve) => ends.push(resolve)) }
      },
      kill: () => {},
      timers,
      clock,
      home,
      stateDir: join(home, 'state'),
      env: { HOME: home },
      log: () => {},
      newSessionId: () => 'fork-1',
      readDocument: async (path) => {
        try {
          return { text: await readFile(path, 'utf8'), mtimeMs: (await stat(path)).mtimeMs }
        } catch {
          return null
        }
      },
      store: async (input) => {
        stored.push(input)
      },
    })
    const request = { repo, number: 101, headSha: fixPushedHead, session: session(), claudeModel: 'sonnet' }
    const forkFile = join(reportsDir, `HANDOFF-101-write-${clock.now()}.md`)
    const started = await writer.fork(request)
    assert.deepEqual(started, { startedAt: '2026-10-26T14:30:00.000Z', sessionKey: 'claude:s-1', forkKey: 'claude:fork-1' })
    assert.deepEqual(writer.state(repo, 101), { state: 'writing', startedAt: started.startedAt, sessionKey: 'claude:s-1' })
    await assert.rejects(writer.fork(request), /already being written/)
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0]?.cwd, join(home, 'dev', 'orbit'))
    assert.match(stdin.join(''), new RegExp(`Write it to ${forkFile.replace(/[/.]/g, '\\$&')}, the file this request names, and not to HANDOFF-101\\.md`))
    assert.match(stdin.join(''), /name the full SHA of the last head of the PR's branch this session saw/)
    assert.match(stdin.join(''), new RegExp(`The PR's head is now ${fixPushedHead}`))
    assert.match(stdin.join(''), /make no GitHub write of any kind/)
    // a Fix session of the same PR writes its own document meanwhile; the fork's session last saw an older head than the one it was given
    const runDocument = '# Handoff: PR #101 Invented retries\n\nWritten by: fix-pr\n'
    await writeFile(join(reportsDir, 'HANDOFF-101.md'), runDocument)
    const forkDocument = document.replace('`bbbbbbb`', `\`${fixHead}\``)
    await writeFile(forkFile, forkDocument)
    ends[0]?.({ code: 0, signal: null, error: null })
    await writer.idle()
    assert.deepEqual(stored, [{ repo, number: 101, headSha: fixHead, sessionKey: 'claude:s-1', body: forkDocument, sourcePath: forkFile }])
    assert.equal(writer.state(repo, 101), null)
    assert.equal(await readFile(join(reportsDir, 'HANDOFF-101.md'), 'utf8'), runDocument)
    await assert.rejects(access(forkFile))
    // a second fork whose session ends without writing anything: nothing is stored, and the run's file is not taken for it
    await writer.fork(request)
    ends[1]?.({ code: 1, signal: null, error: null })
    await writer.idle()
    assert.equal(stored.length, 1)
    assert.deepEqual(writer.state(repo, 101), { state: 'failed', startedAt: started.startedAt, sessionKey: 'claude:s-1', error: `the fork ended (exit 1) without writing HANDOFF-101-write-${clock.now()}.md` })
  } finally {
    await cleanup()
  }
})

test('createWriter refuses to fork when its per-PR hold is refused, and releases the hold when a fork ends, refuses a missing directory, or fails to spawn', async () => {
  const { dir: home, cleanup } = await tempDir()
  try {
    await mkdir(join(home, 'dev', 'orbit'), { recursive: true })
    let held = false
    let refuseReason: string | null = 'a run for #101 is already in flight'
    let failSpawn = false
    const ends: ((exit: Exit) => void)[] = []
    let spawns = 0
    const writer = createWriter({
      spawn: () => {
        if (failSpawn) throw new Error('spawn boom')
        spawns += 1
        return { pid: 9002, stdin: { write: () => {}, end: () => {} }, exited: new Promise<Exit>((resolve) => { ends.push(resolve) }) }
      },
      kill: () => {},
      timers: { set: () => 1, clear: () => {} },
      clock,
      home,
      stateDir: join(home, 'state'),
      env: { HOME: home },
      log: () => {},
      newSessionId: () => 'fork-hold-1',
      hold: (_repo, _number, _reason) => {
        if (refuseReason !== null) return { ok: false, reason: refuseReason }
        if (held) return { ok: false, reason: 'already held' }
        held = true
        return { ok: true, release: () => { held = false } }
      },
      readDocument: async () => null,
      store: async () => {},
    })
    const request = { repo, number: 101, headSha: fixPushedHead, session: session(), claudeModel: 'sonnet' }
    await assert.rejects(writer.fork(request), (error: unknown) => error instanceof WriteBusyError && /a run for #101 is already in flight/.test(error.message))
    assert.equal(spawns, 0)
    assert.equal(held, false)

    // a missing session directory releases the hold it just took
    refuseReason = null
    await assert.rejects(writer.fork({ ...request, session: session({ cwd: '~/dev/missing' }) }), WriteRefusedError)
    assert.equal(held, false)

    // a spawn failure releases the hold
    failSpawn = true
    await assert.rejects(writer.fork(request), /spawn boom/)
    assert.equal(held, false)

    // a started fork holds the PR until it settles
    failSpawn = false
    await writer.fork(request)
    assert.equal(held, true)
    assert.equal(spawns, 1)
    ends[0]?.({ code: 1, signal: null, error: null })
    await writer.idle()
    assert.equal(held, false)
  } finally {
    await cleanup()
  }
})

test('a fork stopped by the timeout signals its process group, escalates to SIGKILL after grace, fails without storing partial output, removes the file, and releases its hold only once stopped', async () => {
  const { dir: home, cleanup } = await tempDir()
  try {
    await mkdir(join(home, 'dev', 'orbit'), { recursive: true })
    const reportsDir = join(home, 'agents', 'output')
    await mkdir(reportsDir, { recursive: true })
    let held = false
    const kills: [number, NodeJS.Signals | 0][] = []
    const stored: unknown[] = []
    const ends: ((exit: Exit) => void)[] = []
    const scheduled: { fn: () => void, ms: number, cleared: boolean }[] = []
    const writer = createWriter({
      spawn: () => ({ pid: 9003, stdin: { write: () => {}, end: () => {} }, exited: new Promise<Exit>((resolve) => { ends.push(resolve) }) }),
      kill: (pid, signal) => kills.push([pid, signal]),
      timers: {
        set: (fn, ms) => {
          const entry = { fn, ms, cleared: false }
          scheduled.push(entry)
          return entry
        },
        clear: (handle) => {
          (handle as { cleared: boolean }).cleared = true
        },
      },
      clock,
      home,
      stateDir: join(home, 'state'),
      env: { HOME: home },
      log: () => {},
      newSessionId: () => 'fork-timeout-1',
      hold: () => {
        held = true
        return { ok: true, release: () => { held = false } }
      },
      readDocument: async (path) => ({ text: await readFile(path, 'utf8'), mtimeMs: (await stat(path)).mtimeMs }),
      store: async (input) => { stored.push(input) },
    })
    const request = { repo, number: 101, headSha: fixPushedHead, session: session(), claudeModel: 'sonnet' }
    const forkFile = join(reportsDir, `HANDOFF-101-write-${clock.now()}.md`)
    await writer.fork(request)
    assert.equal(held, true)
    // partial document written before the timeout kills the fork
    await writeFile(forkFile, '# Handoff: PR #101 partial\n')
    scheduled[0]?.fn()
    assert.deepEqual(kills, [[-9003, 'SIGTERM']])
    // while the child ignores SIGTERM, the hold remains and a grace timer is armed for SIGKILL
    assert.equal(held, true)
    assert.equal(scheduled.length, 2)
    scheduled[1]?.fn()
    assert.deepEqual(kills, [[-9003, 'SIGTERM'], [-9003, 'SIGKILL']])
    ends[0]?.({ code: null, signal: 'SIGKILL', error: null })
    await writer.idle()
    assert.equal(held, false)
    assert.deepEqual(stored, [])
    assert.equal(writer.state(repo, 101)?.state, 'failed')
    assert.match((writer.state(repo, 101) as { error?: string } | null)?.error ?? '', /timed out after 10 minutes/)
    await assert.rejects(access(forkFile))
  } finally {
    await cleanup()
  }
})

test('the drawer marks a handoff written at an older head, and Write handoff says what it would do', () => {
  const list: HandoffList = {
    number: 101,
    head: fixPushedHead,
    handoffs: [
      handoffView({ id: 2, repo, prNumber: 101, dispatchId: null, headSha: fixPushedHead, sessionKey: null, kind: 'generated', path: '/x', sha256: 'a', createdAt: startedAt, runId: null, command: 'generate', sourcePath: null, actor: 'page' }, fixPushedHead),
      handoffView({ id: 1, repo, prNumber: 101, dispatchId: null, headSha: fixHead, sessionKey: 'claude:s-1', kind: 'session', path: '/y', sha256: 'b', createdAt: startedAt, runId: 7, command: 'fix-pr', sourcePath: null, actor: 'page' }, fixPushedHead),
    ],
    write: null,
    offer: { mode: 'fork', text: 'Forks "Invented retries" (the desktop app, started 2026-10-20) once and asks it only for the document.', sessionKey: 'claude:s-1' },
    sessionsProblem: null,
  }
  const rows = handoffRows(list)
  assert.deepEqual(rows.map((row) => [row.name, row.kind.text, row.older?.text ?? null, row.facts]), [
    ['Generated pack for #101 at bbbbbbb', 'Generated', null, 'at bbbbbbb · assembled by Pit View'],
    ['Handoff for #101 at aaaaaaa', 'Session', 'Older head', 'at aaaaaaa · Fix session · run 7'],
  ])
  assert.match(rows[1]?.older?.title ?? '', /Written at an older head, aaaaaaa; the PR's head is now bbbbbbb/)
  assert.deepEqual(writeModel(list), { disabled: false, label: 'Write handoff', text: list.offer.text, failure: null })
  assert.deepEqual(writeModel({ ...list, write: { state: 'writing', startedAt, sessionKey: 'claude:s-1' } }).disabled, true)
  assert.equal(writeModel({ ...list, offer: { mode: 'busy', text: 'Waits.', sessionKey: 'claude:s-1' } }).disabled, true)
  assert.match(writeModel({ ...list, write: { state: 'failed', startedAt, sessionKey: 'claude:s-1', error: 'invented' } }).failure ?? '', /The last Write handoff failed: invented/)
})
