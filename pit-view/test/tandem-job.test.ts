// test/tandem-job.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { builtInRegistry, namesInText } from '../src/models.ts'
import { runTandem, systemTandemFs } from '../src/tandem.ts'
import * as tandemModule from '../src/tandem.ts'
import type { ChildLaunch, TandemFs, TandemPlan } from '../src/tandem.ts'
import type { Child, ChildExit } from '../src/conductor.ts'
import { makeDecider, stallQuestion } from '../src/decisions.ts'
import type { AskResult, DecisionRecord, DecisionSettings } from '../src/decisions.ts'
import { fakeTime, tempDir } from './helpers.ts'

const minute = 60_000
const pin = 'abc1234def5678abc1234def5678abc1234def56'
const short = pin.slice(0, 7)

const draftText = (findings: string[]): string => [
  `Reviewed commit: \`feature/retry\` @ \`${short}\``, '', '## Summary', '',
  findings.length === 0 ? 'No actionable findings.' : findings.map((finding) => `- ${finding}`).join('\n'), '', '## Findings', '',
  ...findings.map((finding) => `**[${finding.slice(0, 2)}] ${finding.slice(3)}**\n\nExplanation.\n`),
].join('\n')

const reviewResult = (patch: Record<string, unknown>): string => JSON.stringify({
  schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: { repo: 'octo-example/orbit', pr: 101 }, reviewed: { kind: 'commit', sha: pin },
  verdict: 'clean', recommendation: null, findings: [], ci: null, fixAttempts: 0, posted: null, notPostedReason: 'noPost', report: '~/agents/output/PR-101.md', question: null, error: null, ...patch,
})

const launch = (runDir: string, label: string, role: ChildLaunch['role'], dir: string, id: string, runner: ChildLaunch['runner'] = 'claude'): ChildLaunch => ({
  label, role, id, runner, provider: runner === 'codex' ? 'openai' : runner === 'hermes' ? 'openrouter' : 'anthropic', model: id,
  dir: join(runDir, dir), command: runner, args: [label], cwd: '/clone', env: {}, stdin: null, files: [],
})

const planFor = (runDir: string, reportFile: string, reviewers: number, patch: Partial<TandemPlan> = {}): TandemPlan => ({
  schema: 'pit-view/tandem-plan@1',
  repo: 'octo-example/orbit',
  number: 101,
  commit: pin,
  runDir,
  report: '~/agents/output/PR-101.md',
  reportFile,
  posting: false,
  reviewers: Array.from({ length: reviewers }, (_, index) => ({
    slot: index + 1,
    first: launch(runDir, `Reviewer ${index + 1}`, 'reviewer', `reviewers/${index + 1}-1`, index === 1 ? 'gpt-6.1-terra' : 'sonnet', index === 1 ? 'codex' : 'claude'),
    unavailable: null,
    fallback: launch(runDir, `Reviewer ${index + 1} fallback`, 'reviewer', `reviewers/${index + 1}-2`, 'kimi-code', 'hermes'),
    fallbackUnavailable: null,
  })),
  consolidator: launch(runDir, 'Consolidator', 'consolidator', 'consolidator', 'sonnet'),
  poster: launch(runDir, 'Poster', 'poster', 'post', 'sonnet'),
  statusCheck: launch(runDir, 'Status check', 'statusCheck', 'status', 'haiku'),
  settings: { wakeMs: 30_000, timeoutMs: 30 * minute, stallMs: 5 * minute, killGraceMs: 10_000 },
  names: [...builtInRegistry],
  ...patch,
})

// what one fake child does: when it exits, what it writes then, whether its output grows meanwhile, how it exits (code 0 unless said), and whether its process group's CPU time rises while it runs
type Behavior = { exitAfterMs: number | null, files: Record<string, string>, grows: boolean, exit?: Partial<ChildExit>, cpu?: 'rising' | 'flat' }

// lagMs makes every operation through the world's seams (the job's and its fake children's file operations, textAt, and cpuTime) wait that long in real time first, as a slow or busy machine does
const world = async (behave: (launch: ChildLaunch) => Behavior, reviewers = 2, patch: Partial<TandemPlan> = {}, { lagMs = 0 }: { lagMs?: number } = {}) => {
  const { dir, cleanup } = await tempDir()
  const runDir = join(dir, 'runs', '42')
  const reportFile = join(dir, 'output', 'PR-101.md')
  await mkdir(runDir, { recursive: true })
  await mkdir(join(dir, 'output'), { recursive: true })
  const time = fakeTime('2026-12-01T10:00:00Z')
  const spawned: ChildLaunch[] = []
  // the conductor's own log lines, which the conductor process writes to its output, the run folder's stream.jsonl
  const logged: string[] = []
  // each fake child's process group, by its fake pid, and how often its CPU time was read
  const groups = new Map<number, { behavior: Behavior, seconds: number, reads: number }>()
  let nextPid = 7000
  // every operation the job or a fake child has started through the world's seams and that has not finished yet, and each one the fake clock moved during, which only real time can do
  const work = new Set<Promise<unknown>>()
  const drift: string[] = []
  const start = time.clock.now()
  const tracked = <A extends unknown[], R>(name: string, operation: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
    const at = time.clock.now()
    const out = (async () => {
      if (lagMs > 0) await new Promise((resolveLag) => setTimeout(resolveLag, lagMs))
      return operation(...args)
    })().finally(() => {
      work.delete(out)
      if (time.clock.now() !== at) drift.push(`${name} ${String(args[0]).replace(dir, '')}: started at +${(at - start) / 1000}s, ended at +${(time.clock.now() - start) / 1000}s`)
    })
    work.add(out)
    return out
  }
  const fs = { read: tracked('read', systemTandemFs.read), write: tracked('write', systemTandemFs.write), append: tracked('append', systemTandemFs.append), mkdir: tracked('mkdir', systemTandemFs.mkdir), size: tracked('size', systemTandemFs.size) }
  const plan = planFor(runDir, reportFile, reviewers, patch)
  const deps = {
    clock: time.clock,
    timers: time.timers,
    fs,
    // the pinned commit holds these two files, each of 60 lines that say which line they are
    textAt: tracked('textAt', async (path: string): Promise<string | null> => ['src/retry.ts', 'src/config.ts'].includes(path) ? Array.from({ length: 60 }, (_, index) => `const line${index + 1} = ${index + 1}`).join('\n') : null),
    log: (line: string) => {
      logged.push(line)
    },
    cpuTime: tracked('cpuTime', async (pid: number): Promise<number | null> => {
      const group = groups.get(pid)
      if (group === undefined) return null
      group.reads += 1
      if (group.behavior.cpu === 'rising') group.seconds += 1
      return group.seconds
    }),
    spawn: (child: ChildLaunch): Child => {
      spawned.push(child)
      const behavior = behave(child)
      const pid = nextPid
      nextPid += 1
      groups.set(pid, { behavior, seconds: 0, reads: 0 })
      let finish: (exit: ChildExit) => void = () => {}
      const exited = new Promise<ChildExit>((resolveExit) => {
        finish = resolveExit
      })
      let grown = 0
      let ended = false
      // the child's output grows every ten seconds of the fake clock while it runs, when it grows at all
      const grow = (): void => {
        if (ended || !behavior.grows) return
        grown += 1
        void fs.append(join(child.dir, 'stream.jsonl'), `{"tick":${grown}}\n`)
        time.timers.set(grow, 10_000)
      }
      grow()
      if (behavior.exitAfterMs !== null) {
        time.timers.set(() => {
          void (async () => {
            ended = true
            for (const [name, text] of Object.entries(behavior.files)) await fs.write(name === '@report' ? reportFile : join(child.dir, name), text)
            finish({ code: 0, signal: null, error: null, ...behavior.exit })
          })()
        }, behavior.exitAfterMs)
      }
      return { exited, pid, kill: (signal) => {
        ended = true
        finish({ code: null, signal, error: null })
      } }
    },
  }
  // answers once no operation is out and a turn of the event loop has passed with none started, so everything the finished ones led to has run up to its next wait on the fake clock or a fake child
  const idle = async (): Promise<void> => {
    do {
      await Promise.allSettled([...work])
      await new Promise((resolveTurn) => setImmediate(resolveTurn))
    } while (work.size > 0)
  }
  // moves the clock to the next timer due, and only then the one after, each once the job is idle, until reached says so: fake time never passes inside the job's file work however long that takes in real time. It answers false when no timer is due within limitMs of the fake clock
  const runUntil = async (reached: () => boolean, limitMs: number): Promise<boolean> => {
    const deadline = time.clock.now() + limitMs
    for (;;) {
      await idle()
      if (reached()) return true
      const next = time.nextAt()
      if (next === null || next > deadline) return false
      time.advance(next - time.clock.now())
    }
  }
  // runs the job until it ends; a job still running after an hour of the fake clock, or waiting on no timer at all, fails the test, and so does any operation the fake clock moved during
  const settle = async <T>(done: Promise<T>): Promise<T> => {
    let settled = false
    const watched = done.finally(() => {
      settled = true
    })
    if (!(await runUntil(() => settled, 60 * minute))) throw new Error('the job was still running after an hour, or waits on no timer')
    assert.deepEqual(drift, [], 'fake time passed inside an operation')
    return watched
  }
  const json = async (name: string): Promise<Record<string, unknown>> => JSON.parse(await readFile(join(runDir, name), 'utf8')) as Record<string, unknown>
  const events = async (): Promise<{ step: string, state: string, note: string | null }[]> => (await readFile(join(runDir, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  return { plan, deps, spawned, logged, groups, settle, runUntil, json, events, runDir, reportFile, cleanup, time, drift }
}

const finalReport = '## Summary\n\n- **P2**\n  - Timeout is not configurable (src/config.ts)\n\n## Findings\n\n**[P2] Timeout is not configurable**\n'
// the consolidator's result.json for finalReport: the same one finding at the same priority
const finalResult = reviewResult({ verdict: 'changesRequested', findings: [{ priority: 'P2', summary: 'Timeout is not configurable', files: ['src/config.ts'] }] })

const record = (findings: unknown[]): string => JSON.stringify({ schema: 'pit-view/consolidation@1', findings })

// a healthy run: each reviewer writes a draft in four minutes, and the consolidator writes the report, its record, and its result
const healthy = (overrides: Partial<Record<string, Behavior>> = {}, consolidation = record([]), consolidated = finalResult) => (child: ChildLaunch): Behavior => {
  const own = overrides[child.label]
  if (own !== undefined) return own
  if (child.role === 'reviewer') return { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) } }
  if (child.role === 'consolidator') return { exitAfterMs: 2 * minute, grows: true, files: { '@report': finalReport, 'result.json': consolidated, 'consolidation.json': consolidation } }
  if (child.role === 'poster') return { exitAfterMs: minute, grows: true, files: { 'result.json': reviewResult({ posted: { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/101' }, notPostedReason: null, ci: 'green' }) } }
  return { exitAfterMs: 10_000, grows: false, files: { 'stream.jsonl': 'working: reading the diff\n' } }
}

test('a review of two reviewers starts both on the pinned commit, consolidates their drafts once, and writes the final result and the conductor record', async () => {
  const w = await world(healthy())
  try {
    const done = runTandem(w.plan, w.deps)
    const end = await w.settle(done)
    assert.equal(end.status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Consolidator'])
    const drafts = await w.json('drafts.json')
    assert.deepEqual(drafts.drafts, [{ slot: 1, path: join(w.runDir, 'reviewers/1-1/draft.md') }, { slot: 2, path: join(w.runDir, 'reviewers/2-1/draft.md') }])
    assert.deepEqual(drafts.missing, [])
    const result = await w.json('result.json')
    assert.equal(result.schema, 'pit-crew/review-result@1')
    assert.deepEqual(result.reviewed, { kind: 'commit', sha: pin })
    assert.equal(result.notPostedReason, 'noPost')
    const conductor = await w.json('conductor.json')
    assert.equal(conductor.degraded, false)
    assert.deepEqual((conductor.roles as { role: string, slot: number | null, attempt: number, id: string, fallback: boolean, outcome: string }[]).map((role) => [role.role, role.slot, role.attempt, role.id, role.fallback, role.outcome]), [
      ['reviewer', 1, 1, 'sonnet', false, 'done'],
      ['reviewer', 2, 1, 'gpt-6.1-terra', false, 'done'],
      ['consolidator', null, 1, 'sonnet', false, 'done'],
    ])
    const steps = (await w.events()).map((event) => `${event.step}:${event.state}`)
    assert.deepEqual(steps.filter((step) => !step.startsWith('review:started')), ['resolveBase:started', 'resolveBase:done', 'review:done', 'consolidate:started', 'consolidate:done', 'writeReport:started', 'writeReport:done', 'post:skipped'])
  } finally {
    await w.cleanup()
  }
})

test('a review of three reviewers starts three, and the consolidator reads three drafts', async () => {
  const w = await world(healthy(), 3)
  try {
    const done = runTandem(w.plan, w.deps)
    assert.equal((await w.settle(done)).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Reviewer 3', 'Consolidator'])
    assert.equal(((await w.json('drafts.json')).drafts as unknown[]).length, 3)
  } finally {
    await w.cleanup()
  }
})

test('a reviewer that fails twice leaves a degraded review on the surviving draft, which never posts even when the run may post', async () => {
  const broken: Behavior = { exitAfterMs: minute, grows: true, files: { 'draft.md': '# not a draft' } }
  const w = await world(healthy({ 'Reviewer 2': broken, 'Reviewer 2 fallback': broken }), 2, { posting: true })
  try {
    const done = runTandem(w.plan, w.deps)
    const end = await w.settle(done)
    assert.equal(end.status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Reviewer 2 fallback', 'Consolidator'])
    const drafts = await w.json('drafts.json')
    assert.deepEqual(drafts.drafts, [{ slot: 1, path: join(w.runDir, 'reviewers/1-1/draft.md') }])
    assert.deepEqual(drafts.missing, [{ slot: 2, why: 'its draft failed its checks (the draft does not start with its Reviewed commit: line), and so did the retry on the pinned fallback (the draft does not start with its Reviewed commit: line)' }])
    const result = await w.json('result.json')
    assert.equal(result.notPostedReason, 'degraded')
    assert.equal(result.posted, null)
    const conductor = await w.json('conductor.json')
    assert.equal(conductor.degraded, true)
    assert.deepEqual((conductor.roles as { slot: number | null, attempt: number, fallback: boolean, outcome: string }[]).map((role) => [role.slot, role.attempt, role.fallback, role.outcome]), [[1, 1, false, 'done'], [2, 1, false, 'invalidDraft'], [2, 2, true, 'invalidDraft'], [null, 1, false, 'done']])
    const review = (await w.events()).filter((event) => event.step === 'review').at(-1)
    assert.equal(review?.note, '1 of 2 drafts: Reviewer 2 is missing')
  } finally {
    await w.cleanup()
  }
})

test('a reviewer retried on the pinned fallback that then succeeds is recorded as replaced by the fallback, and the review is not degraded', async () => {
  const w = await world(healthy({ 'Reviewer 2': { exitAfterMs: minute, grows: true, files: {} } }))
  try {
    const done = runTandem(w.plan, w.deps)
    assert.equal((await w.settle(done)).status, 'done')
    const conductor = await w.json('conductor.json')
    assert.equal(conductor.degraded, false)
    assert.deepEqual((conductor.roles as { slot: number | null, attempt: number, id: string, fallback: boolean, outcome: string }[]).filter((role) => role.slot === 2).map((role) => [role.attempt, role.id, role.fallback, role.outcome]), [[1, 'gpt-6.1-terra', false, 'failed'], [2, 'kimi-code', true, 'done']])
  } finally {
    await w.cleanup()
  }
})

test('every reviewer failing ends the run failed with no consolidation', async () => {
  const broken: Behavior = { exitAfterMs: minute, grows: true, files: {} }
  const w = await world(() => broken)
  try {
    const done = runTandem(w.plan, w.deps)
    const end = await w.settle(done)
    assert.equal(end.status, 'failed')
    assert.equal(w.spawned.some((child) => child.role === 'consolidator'), false)
    const result = await w.json('result.json')
    assert.equal(result.status, 'failed')
    assert.match(String(result.error), /^noDraft: every reviewer failed/)
  } finally {
    await w.cleanup()
  }
})

test('a run that may post, with a clean record and a clean report, posts through the consolidator\'s post phase alone', async () => {
  const w = await world(healthy(), 2, { posting: true })
  try {
    const done = runTandem(w.plan, w.deps)
    assert.equal((await w.settle(done)).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.role), ['reviewer', 'reviewer', 'consolidator', 'poster'])
    const check = await w.json('post-check.json')
    assert.equal(check.commit, pin)
    assert.match(String(check.sha256), /^[0-9a-f]{64}$/)
    const result = await w.json('result.json')
    assert.deepEqual(result.posted, { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/101' })
    assert.equal(result.notPostedReason, null)
    assert.equal(result.ci, 'green')
  } finally {
    await w.cleanup()
  }
})

const twoDropped = (refuted: boolean): string => record([
  { slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'dropped', mergedInto: null, refutation: refuted ? { file: 'src/retry.ts', line: 42, quote: 'const line42 = 42', reason: 'The loop sleeps for backoff(attempt) before each retry.' } : null },
  { slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: null, disposition: 'dropped', mergedInto: null, refutation: refuted ? { file: 'src/config.ts', line: 7, quote: 'const line7 = 7', reason: 'timeoutMs is read from the config file.' } : { file: '', line: 0, reason: 'The weekly sweep covers it.' } },
])

const reviewer2Raises: Behavior = { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': draftText(['P1 Retry loop never backs off', 'P2 Timeout is not configurable']), 'result.json': reviewResult({ verdict: 'changesRequested', findings: [{ priority: 'P1', summary: 'Retry loop never backs off', files: ['src/retry.ts'] }, { priority: 'P2', summary: 'Timeout is not configurable', files: ['src/config.ts'] }] }) } }

test('a two-reviewer run where one draft\'s P1 and P2 are both dropped with refutations writes and keeps the record, and posts', async () => {
  const w = await world(healthy({ 'Reviewer 2': reviewer2Raises }, twoDropped(true)), 2, { posting: true })
  try {
    const done = runTandem(w.plan, w.deps)
    assert.equal((await w.settle(done)).status, 'done')
    const conductor = await w.json('conductor.json')
    assert.deepEqual(conductor.problems, [])
    assert.equal(conductor.record, join(w.runDir, 'consolidator', 'consolidation.json'))
    assert.ok(w.spawned.some((child) => child.role === 'poster'))
  } finally {
    await w.cleanup()
  }
})

test('the same drops without refutations post no approval: the run stops for the owner with the record\'s problems', async () => {
  const w = await world(healthy({ 'Reviewer 2': reviewer2Raises }, twoDropped(false)), 2, { posting: true })
  try {
    const done = runTandem(w.plan, w.deps)
    const end = await w.settle(done)
    assert.equal(end.status, 'needsInput')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
    const result = await w.json('result.json')
    assert.equal(result.status, 'needsInput')
    assert.equal(result.posted, null)
    assert.match(String(result.question), /^Pit View did not post this review: Reviewer 2's P1 "Retry loop never backs off" was dropped with no file:line in the code that refutes it\. Reviewer 2's P2/)
    const conductor = await w.json('conductor.json')
    assert.equal((conductor.problems as string[]).length, 2)
  } finally {
    await w.cleanup()
  }
})

test('a report that names a registry model is not posted: the scan runs before the post phase is started', async () => {
  const named = '## Summary\n\nNo actionable findings, as gpt-6.1-terra agreed.\n'
  const w = await world((child) => child.role === 'consolidator' ? { exitAfterMs: minute, grows: true, files: { '@report': named, 'result.json': reviewResult({}), 'consolidation.json': record([]) } } : healthy()(child), 2, { posting: true })
  try {
    const done = runTandem(w.plan, w.deps)
    assert.equal((await w.settle(done)).status, 'done')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
    assert.equal((await w.json('result.json')).notPostedReason, 'reportRefused')
  } finally {
    await w.cleanup()
  }
})

// the body the fake post phase was handed: post-check.json and the file it names, read the moment the post is spawned
const capturing = (into: { check?: Record<string, unknown>, body?: string }, poster?: Behavior) => (child: ChildLaunch): Behavior | null => {
  if (child.role !== 'poster') return null
  const check = JSON.parse(readFileSync(join(dirname(child.dir), 'post-check.json'), 'utf8')) as Record<string, unknown>
  into.check = check
  into.body = typeof check.body === 'string' ? readFileSync(check.body, 'utf8') : readFileSync(join(dirname(child.dir), String(check.report).replace(/^~\/agents\/output\//, '../../output/')), 'utf8')
  return poster ?? null
}

test('the post phase is handed the very body the check approved, byte for byte: a copy in its own folder whose hash post-check.json carries, holding no name, no review-mode word, and nothing of the record', async () => {
  const seen: { check?: Record<string, unknown>, body?: string } = {}
  const capture = capturing(seen)
  const w = await world((child) => capture(child) ?? healthy({ 'Reviewer 2': reviewer2Raises }, twoDropped(true))(child), 2, { posting: true })
  try {
    const done = runTandem(w.plan, w.deps)
    assert.equal((await w.settle(done)).status, 'done')
    assert.equal(seen.check?.body, join(w.runDir, 'post', 'body.md'))
    assert.equal(seen.body, finalReport)
    assert.equal(seen.check?.sha256, createHash('sha256').update(finalReport).digest('hex'))
    assert.equal(seen.check?.schema, 'pit-view/post-check@2')
    // the body handed over is scanned as the check scans it: no registry id or slug, no review-mode word, and none of the record
    const recorded = JSON.parse(await readFile(join(w.runDir, 'consolidator', 'consolidation.json'), 'utf8')) as { findings: { refutation: { reason: string } | null }[] }
    assert.deepEqual(namesInText({ registry: [...builtInRegistry] }, seen.body!), [])
    for (const word of ['tandem', 'degraded', 'consolidator', 'Reviewer 1', 'Reviewer 2']) assert.ok(!seen.body!.toLowerCase().includes(word.toLowerCase()), word)
    for (const entry of recorded.findings) assert.ok(entry.refutation === null || !seen.body!.includes(entry.refutation.reason))
    const scan = (tandemModule as { recordInText?: (report: string, record: unknown) => string | null }).recordInText
    assert.equal(scan?.(seen.body!, recorded), null)
    assert.equal((await w.json('result.json')).error, null)
  } finally {
    await w.cleanup()
  }
})

test('a copy that changes while the post runs is said plainly in the result: what was posted may not be the checked text', async () => {
  const seen: { check?: Record<string, unknown>, body?: string } = {}
  const tampering: Behavior = { exitAfterMs: minute, grows: true, files: { 'body.md': `${finalReport}\nAn added line.\n`, 'result.json': reviewResult({ posted: { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/101' }, notPostedReason: null, ci: 'green' }) } }
  const capture = capturing(seen, tampering)
  const w = await world((child) => capture(child) ?? healthy()(child), 2, { posting: true })
  try {
    const done = runTandem(w.plan, w.deps)
    assert.equal((await w.settle(done)).status, 'done')
    const result = await w.json('result.json')
    assert.match(String(result.error), /^bodyChanged: the copy of the checked report changed while the post ran, so what was posted may not be the checked text$/)
    assert.ok(w.logged.includes('the copy of the checked report changed while the post ran'))
  } finally {
    await w.cleanup()
  }
})

test('a clean report with ordinary degraded-path prose posts, while a report carrying a structural record leak or vendor name ends reportRefused on a posting run', async () => {
  const degradedProse = `${finalReport}\nSeveral degraded paths were traced to their readers.\n`
  const wClean = await world((child) => child.role === 'consolidator' ? { exitAfterMs: minute, grows: true, files: { '@report': degradedProse, 'result.json': finalResult, 'consolidation.json': twoDropped(true) } } : healthy({ 'Reviewer 2': reviewer2Raises })(child), 2, { posting: true })
  try {
    assert.equal((await wClean.settle(runTandem(wClean.plan, wClean.deps))).status, 'done')
    assert.equal(wClean.spawned.some((child) => child.role === 'poster'), true)
    const cleanResult = await wClean.json('result.json')
    assert.equal(cleanResult.notPostedReason, null)
    assert.notEqual(cleanResult.posted, null)
  } finally {
    await wClean.cleanup()
  }
  const leakedSchema = `${finalReport}\nSchema: pit-view/consolidation@1\n`
  const namedVendor = `${finalReport}\nChecked by Claude.\n`
  for (const report of [leakedSchema, namedVendor]) {
    const w = await world((child) => child.role === 'consolidator' ? { exitAfterMs: minute, grows: true, files: { '@report': report, 'result.json': finalResult, 'consolidation.json': twoDropped(true) } } : healthy({ 'Reviewer 2': reviewer2Raises })(child), 2, { posting: true })
    try {
      const done = runTandem(w.plan, w.deps)
      assert.equal((await w.settle(done)).status, 'done')
      assert.equal(w.spawned.some((child) => child.role === 'poster'), false, report)
      assert.equal((await w.json('result.json')).notPostedReason, 'reportRefused', report)
      // the stored report is the file as written
      assert.equal(await readFile(w.reportFile, 'utf8'), report)
    } finally {
      await w.cleanup()
    }
  }
})

test('a stalled reviewer gets a status check whose one line is the review step\'s newest note and a line of the conductor\'s own log', async () => {
  const quiet: Behavior = { exitAfterMs: 9 * minute, grows: false, files: { 'draft.md': draftText([]) } }
  const w = await world(healthy({ 'Reviewer 2': quiet }))
  try {
    const done = runTandem(w.plan, w.deps)
    await w.settle(done)
    const notes = (await w.events()).filter((event) => event.step === 'review').map((event) => event.note)
    assert.ok(notes.includes('Reviewer 2 stalled; status check: working: reading the diff'), notes.join(' | '))
    assert.ok(w.logged.includes('Reviewer 2 stalled; status check: working: reading the diff'), w.logged.join(' | '))
    const check = w.spawned.find((child) => child.role === 'statusCheck')
    assert.equal(check?.dir, join(w.runDir, 'status/2-1-1'))
    assert.match(check?.stdin ?? '', /working, stuck, or asking/)
  } finally {
    await w.cleanup()
  }
})

test('a retry reuses the surviving draft of the degraded run it retries: that reviewer is not started again, its draft is copied into its own folder and checked, and only the missing reviewer runs', async () => {
  const { dir: earlier, cleanup: removeEarlier } = await tempDir()
  const kept = join(earlier, 'reviewers', '1-1', 'draft.md')
  await mkdir(join(earlier, 'reviewers', '1-1'), { recursive: true })
  await writeFile(kept, draftText([]), 'utf8')
  const w = await world(healthy())
  try {
    const plan = { ...w.plan, reviewers: w.plan.reviewers.map((reviewer) => reviewer.slot === 1 ? { ...reviewer, reuse: { path: kept, attempt: 1, fallback: false, id: 'sonnet', runner: 'claude' as const, provider: 'anthropic', model: 'sonnet' } } : reviewer) }
    const end = await w.settle(runTandem(plan, w.deps))
    assert.equal(end.status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 2', 'Consolidator'])
    assert.equal(await readFile(join(w.runDir, 'reviewers/1-1/draft.md'), 'utf8'), draftText([]))
    const drafts = await w.json('drafts.json')
    assert.deepEqual(drafts.drafts, [{ slot: 1, path: join(w.runDir, 'reviewers/1-1/draft.md') }, { slot: 2, path: join(w.runDir, 'reviewers/2-1/draft.md') }])
    const conductor = await w.json('conductor.json')
    assert.equal(conductor.degraded, false)
    assert.deepEqual((conductor.roles as { slot: number | null, attempt: number, outcome: string, detail: string | null }[]).map((role) => [role.slot, role.attempt, role.outcome, role.detail]), [[1, 1, 'done', 'reused from the run it retries'], [2, 1, 'done', null], [null, 1, 'done', null]])
  } finally {
    await w.cleanup()
    await removeEarlier()
  }
})

test('a reused draft that no longer passes its checks is not trusted: that reviewer runs again as usual', async () => {
  const { dir: earlier, cleanup: removeEarlier } = await tempDir()
  const kept = join(earlier, 'draft.md')
  await writeFile(kept, '# not a draft\n', 'utf8')
  const w = await world(healthy())
  try {
    const plan = { ...w.plan, reviewers: w.plan.reviewers.map((reviewer) => reviewer.slot === 1 ? { ...reviewer, reuse: { path: kept, attempt: 1, fallback: false, id: 'sonnet', runner: 'claude' as const, provider: 'anthropic', model: 'sonnet' } } : reviewer) }
    await w.settle(runTandem(plan, w.deps))
    assert.deepEqual(w.spawned.map((child) => child.label).sort(), ['Consolidator', 'Reviewer 1', 'Reviewer 2'])
  } finally {
    await w.cleanup()
    await removeEarlier()
  }
})

const roleRows = async (w: { json: (name: string) => Promise<Record<string, unknown>> }): Promise<unknown[][]> =>
  ((await w.json('conductor.json')).roles as { role: string, slot: number | null, attempt: number, fallback: boolean, outcome: string, detail: string | null }[]).map((role) => [role.role, role.slot, role.attempt, role.fallback, role.outcome, role.detail])

test('a reviewer that leaves a valid draft but exits nonzero has failed: it is retried on the pinned fallback', async () => {
  const valid = { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) }
  const w = await world(healthy({ 'Reviewer 2': { exitAfterMs: 2 * minute, grows: true, files: valid, exit: { code: 1 } } }))
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Reviewer 2 fallback', 'Consolidator'])
    assert.deepEqual((await roleRows(w)).filter((row) => row[1] === 2), [['reviewer', 2, 1, false, 'failed', 'it exited with code 1'], ['reviewer', 2, 2, true, 'done', null]])
    assert.deepEqual((await w.json('drafts.json')).drafts, [{ slot: 1, path: join(w.runDir, 'reviewers/1-1/draft.md') }, { slot: 2, path: join(w.runDir, 'reviewers/2-2/draft.md') }])
  } finally {
    await w.cleanup()
  }
})

test('a reviewer killed by a signal after writing a valid draft has failed too, and two such attempts leave the review degraded', async () => {
  const valid = { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) }
  const killed: Behavior = { exitAfterMs: 2 * minute, grows: true, files: valid, exit: { code: null, signal: 'SIGKILL' } }
  const w = await world(healthy({ 'Reviewer 2': killed, 'Reviewer 2 fallback': killed }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual((await roleRows(w)).filter((row) => row[1] === 2), [['reviewer', 2, 1, false, 'failed', 'it was killed by SIGKILL'], ['reviewer', 2, 2, true, 'failed', 'it was killed by SIGKILL']])
    assert.equal((await w.json('conductor.json')).degraded, true)
    assert.equal((await w.json('result.json')).notPostedReason, 'degraded')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
  } finally {
    await w.cleanup()
  }
})

test('a consolidator that writes its result and the report but exits nonzero has failed: nothing is posted and the run fails', async () => {
  const w = await world((child) => child.role === 'consolidator'
    ? { exitAfterMs: 2 * minute, grows: true, files: { '@report': finalReport, 'result.json': reviewResult({}), 'consolidation.json': record([]) }, exit: { code: 2 } }
    : healthy()(child), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'failed')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
    assert.match(String((await w.json('result.json')).error), /^consolidationFailed: it failed \(it exited with code 2\)/)
  } finally {
    await w.cleanup()
  }
})

test('a reviewer that writes nothing for five minutes while its process group\'s CPU time keeps rising is working, so no status check is started', async () => {
  const thinking: Behavior = { exitAfterMs: 9 * minute, grows: false, cpu: 'rising', files: { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) } }
  const w = await world(healthy({ 'Reviewer 2': thinking }))
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.equal(w.spawned.some((child) => child.role === 'statusCheck'), false)
    const group = [...w.groups.values()].find((entry) => entry.behavior === thinking)
    assert.ok((group?.reads ?? 0) > 10, 'the group\'s CPU time is read on every wake')
  } finally {
    await w.cleanup()
  }
})

test('a reviewer with no draft growth, no output, and flat CPU time for five minutes is stalled, and the status check starts', async () => {
  const idle: Behavior = { exitAfterMs: 9 * minute, grows: false, cpu: 'flat', files: { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) } }
  const w = await world(healthy({ 'Reviewer 2': idle }))
  try {
    await w.settle(runTandem(w.plan, w.deps))
    assert.equal(w.spawned.filter((child) => child.role === 'statusCheck').length, 1)
  } finally {
    await w.cleanup()
  }
})

test('a reused draft keeps the provenance of the attempt that wrote it: a draft the pinned fallback wrote stays attempt 2, on the fallback, on the fallback\'s model, in its own attempt\'s folder', async () => {
  const { dir: earlier, cleanup: removeEarlier } = await tempDir()
  const kept = join(earlier, 'reviewers', '1-2', 'draft.md')
  await mkdir(join(earlier, 'reviewers', '1-2'), { recursive: true })
  await writeFile(kept, draftText([]), 'utf8')
  const w = await world(healthy())
  try {
    const reuse = { path: kept, attempt: 2, fallback: true, id: 'kimi-code', runner: 'hermes' as const, provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code' }
    const plan = { ...w.plan, reviewers: w.plan.reviewers.map((reviewer) => reviewer.slot === 1 ? { ...reviewer, reuse } : reviewer) }
    assert.equal((await w.settle(runTandem(plan, w.deps))).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 2', 'Consolidator'])
    assert.equal(await readFile(join(w.runDir, 'reviewers/1-2/draft.md'), 'utf8'), draftText([]))
    assert.deepEqual((await w.json('drafts.json')).drafts, [{ slot: 1, path: join(w.runDir, 'reviewers/1-2/draft.md') }, { slot: 2, path: join(w.runDir, 'reviewers/2-1/draft.md') }])
    const roles = (await w.json('conductor.json')).roles as { slot: number | null, attempt: number, fallback: boolean, id: string, runner: string, model: string, outcome: string }[]
    assert.deepEqual(roles.map((role) => [role.slot, role.attempt, role.fallback, role.id, role.runner, role.model, role.outcome]), [
      [1, 2, true, 'kimi-code', 'hermes', 'moonshotai/kimi-k2.7-code', 'done'],
      [2, 1, false, 'gpt-6.1-terra', 'codex', 'gpt-6.1-terra', 'done'],
      [null, 1, false, 'sonnet', 'claude', 'sonnet', 'done'],
    ])
  } finally {
    await w.cleanup()
    await removeEarlier()
  }
})

test('a P1 dropped as "The weekly sweep covers it." stops the run for the owner even with a real line quoted: no approval is posted, and the record is stored with its problem', async () => {
  const sweep = record([
    { slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'dropped', mergedInto: null, refutation: { file: 'src/retry.ts', line: 42, quote: 'const line42 = 42', reason: 'The weekly sweep covers it.' } },
    { slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: 'P2', disposition: 'kept', mergedInto: null, refutation: null },
  ])
  const w = await world(healthy({ 'Reviewer 2': reviewer2Raises }, sweep), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
    const result = await w.json('result.json')
    assert.equal(result.posted, null)
    assert.match(String(result.question), /Reviewer 2's P1 "Retry loop never backs off" was dropped on a severity argument \("the weekly sweep"\), not on the code at src\/retry\.ts:42\./)
    const conductor = await w.json('conductor.json')
    assert.deepEqual(conductor.problems, ['Reviewer 2\'s P1 "Retry loop never backs off" was dropped on a severity argument ("the weekly sweep"), not on the code at src/retry.ts:42.'])
    assert.ok(conductor.checked !== null, 'the record is stored for the owner to read')
  } finally {
    await w.cleanup()
  }
})

// the draft is the source of a reviewer's findings (section 8 of DESIGN.md, Launching runs, Tandem, The record check): a result.json beside it that lists other findings is an invalid output, never a list that hides the draft's
const raisesP1 = draftText(['P1 Retry loop never backs off'])
const hidesP1: Behavior = { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1, 'result.json': reviewResult({ findings: [] }) } }

test('a reviewer whose draft raises a P1 while its result.json lists findings: [] has left an invalid output: it is retried on the pinned fallback, and the empty list is never what the record is matched against', async () => {
  const w = await world(healthy({ 'Reviewer 2': hidesP1 }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Reviewer 2 fallback', 'Consolidator', 'Poster'])
    const rows = (await roleRows(w)).filter((row) => row[1] === 2)
    assert.deepEqual(rows.map((row) => row.slice(0, 5)), [['reviewer', 2, 1, false, 'invalidDraft'], ['reviewer', 2, 2, true, 'done']])
    assert.equal(rows[0]![5], 'its result.json lists other findings than its draft: the draft raises P1 "Retry loop never backs off", and the result.json lists none')
    assert.deepEqual((await w.json('drafts.json')).drafts, [{ slot: 1, path: join(w.runDir, 'reviewers/1-1/draft.md') }, { slot: 2, path: join(w.runDir, 'reviewers/2-2/draft.md') }])
  } finally {
    await w.cleanup()
  }
})

test('a reviewer whose result.json disagrees with its draft on a finding\'s priority or title fails the same way, and two such attempts leave the review degraded, so nothing is posted', async () => {
  const lowered: Behavior = { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1, 'result.json': reviewResult({ findings: [{ priority: 'P3', summary: 'Retry loop never backs off', files: [] }] }) } }
  const renamed: Behavior = { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1, 'result.json': reviewResult({ findings: [{ priority: 'P1', summary: 'Something else entirely', files: [] }] }) } }
  const w = await world(healthy({ 'Reviewer 2': lowered, 'Reviewer 2 fallback': renamed }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual((await roleRows(w)).filter((row) => row[1] === 2).map((row) => row.slice(0, 5)), [['reviewer', 2, 1, false, 'invalidDraft'], ['reviewer', 2, 2, true, 'invalidDraft']])
    assert.equal((await w.json('conductor.json')).degraded, true)
    assert.equal((await w.json('result.json')).notPostedReason, 'degraded')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
  } finally {
    await w.cleanup()
  }
})

test('a result.json that lists the draft\'s findings in another order, or no result.json at all, leaves a usable draft whose findings the record is matched against', async () => {
  const two = draftText(['P1 Retry loop never backs off', 'P2 Timeout is not configurable'])
  const reordered: Behavior = { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': two, 'result.json': reviewResult({ findings: [{ priority: 'P2', summary: 'Timeout  is not configurable', files: [] }, { priority: 'P1', summary: 'retry loop never backs off', files: [] }] }) } }
  const alone: Behavior = { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1 } }
  const w = await world(healthy({ 'Reviewer 1': alone, 'Reviewer 2': reordered }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Consolidator'])
    // the empty record omits all three findings the two drafts raise
    assert.deepEqual((await w.json('conductor.json')).problems, [
      'Reviewer 1\'s P1 "Retry loop never backs off" is not in the record.',
      'Reviewer 2\'s P1 "Retry loop never backs off" is not in the record.',
      'Reviewer 2\'s P2 "Timeout is not configurable" is not in the record.',
    ])
  } finally {
    await w.cleanup()
  }
})

test('a draft reused on Retry is matched by the same parse of draft.md: a P1 it raises and the record omits stops the run, whatever files were copied with it', async () => {
  const { dir: earlier, cleanup: removeEarlier } = await tempDir()
  const kept = join(earlier, 'reviewers', '1-1', 'draft.md')
  await mkdir(join(earlier, 'reviewers', '1-1'), { recursive: true })
  await writeFile(kept, raisesP1, 'utf8')
  // the earlier run's result.json for that draft said it raised nothing; it is never copied, and never read
  await writeFile(join(earlier, 'reviewers', '1-1', 'result.json'), reviewResult({ findings: [] }), 'utf8')
  const w = await world(healthy(), 2, { posting: true })
  try {
    const plan = { ...w.plan, reviewers: w.plan.reviewers.map((reviewer) => reviewer.slot === 1 ? { ...reviewer, reuse: { path: kept, attempt: 1, fallback: false, id: 'sonnet', runner: 'claude' as const, provider: 'anthropic', model: 'sonnet' } } : reviewer) }
    assert.equal((await w.settle(runTandem(plan, w.deps))).status, 'needsInput')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
    assert.deepEqual((await w.json('conductor.json')).problems, ['Reviewer 1\'s P1 "Retry loop never backs off" is not in the record.'])
  } finally {
    await w.cleanup()
    await removeEarlier()
  }
})

// a draft whose findings cannot be read is not a draft with no findings (section 8 of DESIGN.md, Launching runs, Tandem, One retry, then degraded): its findings section must parse under the draft format, or the attempt is invalid, retried on the fallback, and then missing
const otherHeadings = [
  `Reviewed commit: \`feature/retry\` @ \`${short}\``, '', '## Summary', '', '- **P1**', '  - Retry loop never backs off (src/retry.ts)', '', '## Findings', '',
  '### [P1] Retry loop never backs off', '', 'Explanation.', '',
].join('\n')
const boldColon = otherHeadings.replace('### [P1] Retry loop never backs off', '**P1: Retry loop never backs off**')
const summaryOnly = [
  `Reviewed commit: \`feature/retry\` @ \`${short}\``, '', '## Summary', '', '- **P1**', '  - Retry loop never backs off (src/retry.ts)', '', '## Findings', '',
].join('\n')

test('a reviewer whose draft writes its findings under another heading format, with no result.json, leaves an invalid draft: it is retried on the fallback, and two such attempts leave the review degraded with nothing posted', async () => {
  const w = await world(healthy({ 'Reviewer 2': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': otherHeadings } }, 'Reviewer 2 fallback': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': boldColon } } }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Reviewer 2 fallback', 'Consolidator'])
    const rows = (await roleRows(w)).filter((row) => row[1] === 2)
    assert.deepEqual(rows.map((row) => row.slice(0, 5)), [['reviewer', 2, 1, false, 'invalidDraft'], ['reviewer', 2, 2, true, 'invalidDraft']])
    assert.equal(rows[0]![5], 'its ## Findings section has a finding heading Pit View cannot read: "### [P1] Retry loop never backs off"; a finding is written **[P1] Title**')
    assert.equal(rows[1]![5], 'its ## Findings section has a finding heading Pit View cannot read: "**P1: Retry loop never backs off**"; a finding is written **[P1] Title**')
    assert.equal((await w.json('conductor.json')).degraded, true)
    assert.equal((await w.json('result.json')).notPostedReason, 'degraded')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
  } finally {
    await w.cleanup()
  }
})

test('a reviewer whose draft is not clean but yields no finding Pit View can read, here a summary that lists a P1 over an empty findings section and a result.json that requests changes with findings: [], leaves an invalid draft and is retried on the fallback', async () => {
  const w = await world(healthy({ 'Reviewer 2': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': summaryOnly, 'result.json': reviewResult({ verdict: 'changesRequested', findings: [] }) } } }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Reviewer 2 fallback', 'Consolidator', 'Poster'])
    const rows = (await roleRows(w)).filter((row) => row[1] === 2)
    assert.deepEqual(rows.map((row) => row.slice(0, 5)), [['reviewer', 2, 1, false, 'invalidDraft'], ['reviewer', 2, 2, true, 'done']])
    assert.equal(rows[0]![5], 'its ## Findings section holds no finding Pit View can read, but the draft is not clean: its ## Summary does not say No actionable findings.')
    assert.deepEqual((await w.json('drafts.json')).drafts, [{ slot: 1, path: join(w.runDir, 'reviewers/1-1/draft.md') }, { slot: 2, path: join(w.runDir, 'reviewers/2-2/draft.md') }])
  } finally {
    await w.cleanup()
  }
})

test('a reviewer whose result.json is present but cannot be read, as JSON or as a review result, leaves an invalid output even beside a draft that parses: it is retried on the fallback, and two such attempts leave the review degraded', async () => {
  const w = await world(healthy({ 'Reviewer 2': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1, 'result.json': '{"schema": "pit-crew/review-result@1", "findings": [' } }, 'Reviewer 2 fallback': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1, 'result.json': reviewResult({ findings: 'none' }) } } }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Reviewer 2 fallback', 'Consolidator'])
    const rows = (await roleRows(w)).filter((row) => row[1] === 2)
    assert.deepEqual(rows.map((row) => row.slice(0, 5)), [['reviewer', 2, 1, false, 'invalidDraft'], ['reviewer', 2, 2, true, 'invalidDraft']])
    assert.equal(rows[0]![5], 'its result.json cannot be read: result.json is not valid JSON')
    assert.match(String(rows[1]![5]), /^its result\.json cannot be read: .*findings/)
    assert.equal((await w.json('conductor.json')).degraded, true)
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
  } finally {
    await w.cleanup()
  }
})

test('a clean draft with no findings stays valid, whether its findings section is empty or says No actionable findings., with or without a clean result.json', async () => {
  const saysSo = `${draftText([])}No actionable findings.\n\n---\n\n- Merge recommendation: approve\n`
  const w = await world(healthy({ 'Reviewer 1': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': saysSo } }, 'Reviewer 2': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': draftText([]), 'result.json': reviewResult({ verdict: 'clean', findings: [] }) } } }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Consolidator', 'Poster'])
    assert.deepEqual((await roleRows(w)).filter((row) => row[0] === 'reviewer').map((row) => row.slice(0, 5)), [['reviewer', 1, 1, false, 'done'], ['reviewer', 2, 1, false, 'done']])
  } finally {
    await w.cleanup()
  }
})

test('a draft reused on Retry whose findings cannot be read is not reused: that reviewer runs again', async () => {
  const { dir: earlier, cleanup: removeEarlier } = await tempDir()
  const kept = join(earlier, 'reviewers', '1-1', 'draft.md')
  await mkdir(join(earlier, 'reviewers', '1-1'), { recursive: true })
  await writeFile(kept, otherHeadings, 'utf8')
  const w = await world(healthy())
  try {
    const plan = { ...w.plan, reviewers: w.plan.reviewers.map((reviewer) => reviewer.slot === 1 ? { ...reviewer, reuse: { path: kept, attempt: 1, fallback: false, id: 'sonnet', runner: 'claude' as const, provider: 'anthropic', model: 'sonnet' } } : reviewer) }
    await w.settle(runTandem(plan, w.deps))
    assert.deepEqual(w.spawned.map((child) => child.label).sort(), ['Consolidator', 'Reviewer 1', 'Reviewer 2'])
  } finally {
    await w.cleanup()
    await removeEarlier()
  }
})

// the record agrees with the report (section 8 of DESIGN.md, Launching runs, Tandem, The record check): every finding the record keeps, reranks, or merges into is in the report at the record's final priority, and the result.json beside the report lists the report's own findings
const raisesOther = draftText(['P1 Retries never wait between attempts'])
const mergedRecord = record([
  { slot: 1, summary: 'Retry loop never backs off', original: 'P1', final: 'P1', disposition: 'kept', mergedInto: null, refutation: null },
  { slot: 2, summary: 'Retries never wait between attempts', original: 'P1', final: null, disposition: 'merged', mergedInto: 'Retry loop never backs off', refutation: null },
])
const reportOf = (findings: string[]): string => draftText(findings)
const resultOf = (findings: [string, string][], verdict = findings.some(([priority]) => priority !== 'P3') ? 'changesRequested' : 'clean'): string => reviewResult({ verdict, findings: findings.map(([priority, summary]) => ({ priority, summary, files: [] })) })
const consolidating = (report: string, result: string, consolidation = mergedRecord) => (child: ChildLaunch): Behavior => {
  if (child.role === 'consolidator') return { exitAfterMs: 2 * minute, grows: true, files: { '@report': report, 'result.json': result, 'consolidation.json': consolidation } }
  if (child.label === 'Reviewer 1') return { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1 } }
  if (child.label === 'Reviewer 2') return { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesOther } }
  return healthy()(child)
}

test('a P1 merged into a kept P1 that the report holds at P1 posts: the record and the report agree', async () => {
  const w = await world(consolidating(reportOf(['P1 Retry loop never backs off']), resultOf([['P1', 'Retry loop never backs off']])), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual((await w.json('conductor.json')).problems, [])
    assert.ok(w.spawned.some((child) => child.role === 'poster'))
  } finally {
    await w.cleanup()
  }
})

test('a P1 merged into a kept P1 that the report omits stops the run for the owner with the record shown, and no approval posts', async () => {
  const w = await world(consolidating(reportOf([]), resultOf([])), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
    const conductor = await w.json('conductor.json')
    assert.deepEqual(conductor.problems, [
      'Reviewer 1\'s P1 "Retry loop never backs off" is kept in the record, but the report does not hold it.',
      'Reviewer 2\'s P1 "Retries never wait between attempts" was merged into "Retry loop never backs off", which the report does not hold.',
    ])
    assert.ok(conductor.checked !== null, 'the record is stored for the owner to read')
    const result = await w.json('result.json')
    assert.equal(result.posted, null)
    assert.match(String(result.question), /^Pit View did not post this review: Reviewer 1's P1 "Retry loop never backs off" is kept in the record, but the report does not hold it\./)
  } finally {
    await w.cleanup()
  }
})

test('the same merge target shown as P3 in the report stops the run: the report holds a finding at a priority lower than the record says', async () => {
  const w = await world(consolidating(reportOf(['P3 Retry loop never backs off']), resultOf([['P3', 'Retry loop never backs off']])), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
    assert.deepEqual((await w.json('conductor.json')).problems, [
      'Reviewer 1\'s "Retry loop never backs off" is P1 in the record, but the report shows it as P3.',
      'Reviewer 2\'s P1 "Retries never wait between attempts" was merged into "Retry loop never backs off", which the report shows as P3, not P1.',
    ])
  } finally {
    await w.cleanup()
  }
})

test('an approval verdict whose report lists a finding the record calls kept at P1 stops the run: the result.json must list the report\'s own findings', async () => {
  const w = await world(consolidating(reportOf(['P1 Retry loop never backs off']), resultOf([], 'clean')), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
    assert.deepEqual((await w.json('conductor.json')).problems, ['The result.json beside the report lists other findings than the report: the report holds P1 "Retry loop never backs off", and the result.json lists none.'])
    const result = await w.json('result.json')
    assert.equal(result.posted, null)
    assert.equal(result.verdict, 'clean')
  } finally {
    await w.cleanup()
  }
})

test('a run told not to post whose report names a model ends noPost, not reportRefused: --no-post is not an automatic post', async () => {
  const named = '## Summary\n\nNo actionable findings, as gpt-6.1-terra agreed.\n'
  const w = await world((child) => child.role === 'consolidator' ? { exitAfterMs: minute, grows: true, files: { '@report': named, 'result.json': reviewResult({}), 'consolidation.json': record([]) } } : healthy()(child), 2, { posting: false })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
    const result = await w.json('result.json')
    assert.equal(result.notPostedReason, 'noPost')
    const skipped = (await w.events()).filter((event) => event.step === 'post').at(-1)
    assert.match(skipped?.note ?? '', /^this run does not post/)
  } finally {
    await w.cleanup()
  }
})

test('a stuck poster that ignores SIGTERM is gone, by SIGKILL after the grace, before the job writes its result or returns, and a status check\'s group left behind by its process is gone before its answer is acted on', async () => {
  const stuckPoster: Behavior = { exitAfterMs: null, grows: false, files: {} }
  const stuckAnswer: Behavior = { exitAfterMs: 10_000, grows: false, files: { 'stream.jsonl': 'stuck: waiting on a prompt\n' } }
  const w = await world(healthy({ 'Poster': stuckPoster, 'Status check of The post': stuckAnswer }), 2, { posting: true })
  try {
    // what happened, in order, to the poster's group and the status check's group
    const seen: string[] = []
    let posterGroup = false
    let checkGroup = false
    const spawn = w.deps.spawn
    const deps = {
      ...w.deps,
      spawn: (launch: ChildLaunch): Child => {
        const child = spawn(launch)
        if (launch.role === 'poster') {
          posterGroup = true
          // the poster ignores SIGTERM and ends only on SIGKILL
          return { exited: child.exited, pid: child.pid, alive: () => posterGroup, kill: (signal) => {
            seen.push(`poster ${signal}`)
            if (signal === 'SIGKILL') {
              posterGroup = false
              child.kill(signal)
            }
          } } as Child
        }
        if (launch.role === 'statusCheck') {
          // the status check's own process exits with its answer, and a process it started stays in its group until a signal
          checkGroup = true
          return { exited: child.exited, pid: child.pid, alive: () => checkGroup, kill: (signal) => {
            seen.push(`status check ${signal}`)
            checkGroup = false
            child.kill(signal)
          } } as Child
        }
        return child
      },
      fs: { ...w.deps.fs, write: async (path: string, text: string): Promise<void> => {
        if (path === join(w.runDir, 'result.json')) seen.push(`result written, poster ${posterGroup ? 'there' : 'gone'}`)
        return w.deps.fs.write(path, text)
      } },
    }
    let returned = false
    const done = runTandem(w.plan, deps).then((end) => {
      seen.push(`returned, poster ${posterGroup ? 'there' : 'gone'}`)
      returned = true
      return end
    })
    // the clock runs until the poster is sent SIGTERM and is then held with the job idle: a job that did not wait for the poster's group would have written its result by then
    assert.ok(await w.runUntil(() => seen.includes('poster SIGTERM'), 100 * minute), seen.join(' | '))
    assert.deepEqual(seen.filter((line) => line.startsWith('result') || line.startsWith('returned')), [], 'nothing written while the poster\'s group is there')
    assert.ok(await w.runUntil(() => returned, 40_000), seen.join(' | '))
    assert.deepEqual(w.drift, [])
    const end = await done
    assert.equal(end.status, 'done')
    assert.deepEqual(seen, ['status check SIGTERM', 'poster SIGTERM', 'poster SIGKILL', 'result written, poster gone', 'returned, poster gone'])
    const result = await w.json('result.json')
    assert.equal(result.notPostedReason, 'ghFailed')
    assert.match(String(result.error), /^the post did not finish: /)
  } finally {
    await w.cleanup()
  }
})

test('the fake clock moves only while the job waits on it: file work that takes real time never lets fake time pass inside it, so a consolidator that exits is never seen stalled and a stalled reviewer\'s check answers before the reviewer exits', async () => {
  const broken: Behavior = { exitAfterMs: minute, grows: true, files: { 'draft.md': '# not a draft' } }
  const degraded = await world(healthy({ 'Reviewer 2': broken, 'Reviewer 2 fallback': broken }), 2, { posting: true }, { lagMs: 5 })
  try {
    assert.equal((await degraded.settle(runTandem(degraded.plan, degraded.deps))).status, 'done')
    assert.deepEqual(degraded.drift, [])
    assert.deepEqual(degraded.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Reviewer 2 fallback', 'Consolidator'])
  } finally {
    await degraded.cleanup()
  }
  const quiet: Behavior = { exitAfterMs: 9 * minute, grows: false, files: { 'draft.md': draftText([]) } }
  const stalled = await world(healthy({ 'Reviewer 2': quiet }), 2, {}, { lagMs: 5 })
  try {
    await stalled.settle(runTandem(stalled.plan, stalled.deps))
    assert.deepEqual(stalled.drift, [])
    const notes = (await stalled.events()).filter((event) => event.step === 'review').map((event) => event.note)
    assert.ok(notes.includes('Reviewer 2 stalled; status check: working: reading the diff'), notes.join(' | '))
  } finally {
    await stalled.cleanup()
  }
})

// a spawn whose children of one label exit as they behave, while a process each leaves in its group survives every signal
const undying = (spawn: (launch: ChildLaunch) => Child, label: string, signals: string[]) => (launch: ChildLaunch): Child => {
  const child = spawn(launch)
  if (launch.label !== label) return child
  return { exited: child.exited, pid: child.pid, alive: () => true, kill: (signal) => {
    signals.push(signal)
  } } as Child
}

test('a reviewer that exits 0 with a valid draft while its group outlives every SIGKILL has failed: no fallback starts while that group is there, the reviewer is missing, and the review is degraded, so nothing posts', async () => {
  const w = await world(healthy(), 2, { posting: true })
  try {
    const signals: string[] = []
    const end = await w.settle(runTandem(w.plan, { ...w.deps, spawn: undying(w.deps.spawn, 'Reviewer 2', signals) }))
    assert.equal(end.status, 'done')
    assert.ok(signals.includes('SIGTERM') && signals.includes('SIGKILL'), signals.join(' '))
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Consolidator'])
    const conductor = await w.json('conductor.json')
    assert.equal(conductor.degraded, true)
    const roles = conductor.roles as { role: string, slot: number | null, outcome: string, detail: string | null }[]
    assert.deepEqual(roles.filter((role) => role.slot === 2).map((role) => [role.outcome, role.detail]), [['failed', 'its process group was still there 30 seconds after SIGKILL']])
    const result = await w.json('result.json')
    assert.equal(result.posted, null)
    assert.equal(result.notPostedReason, 'degraded')
  } finally {
    await w.cleanup()
  }
})

test('a consolidator that exits 0 with its report, record, and result while its group outlives every SIGKILL has failed: the run fails with its reason, and no post is started', async () => {
  const w = await world(healthy(), 2, { posting: true })
  try {
    const signals: string[] = []
    const end = await w.settle(runTandem(w.plan, { ...w.deps, spawn: undying(w.deps.spawn, 'Consolidator', signals) }))
    assert.equal(end.status, 'failed')
    assert.equal(w.spawned.some((child) => child.role === 'poster'), false)
    const result = await w.json('result.json')
    assert.equal(result.posted, null)
    assert.match(String(result.error), /^consolidationFailed: it failed \(its process group was still there 30 seconds after SIGKILL\)$/)
  } finally {
    await w.cleanup()
  }
})

test('a post that exits 0 with a posted result while its group outlives every SIGKILL is no success: the run says the post did not finish, never that it posted', async () => {
  const w = await world(healthy(), 2, { posting: true })
  try {
    const signals: string[] = []
    const end = await w.settle(runTandem(w.plan, { ...w.deps, spawn: undying(w.deps.spawn, 'Poster', signals) }))
    assert.equal(end.status, 'done')
    const result = await w.json('result.json')
    assert.equal(result.posted, null)
    assert.equal(result.notPostedReason, 'ghFailed')
    assert.match(String(result.error), /^the post did not finish: .*its process group was still there 30 seconds after SIGKILL/)
  } finally {
    await w.cleanup()
  }
})

// holds every mkdir of a status check's folder until release; the held operation is not the job's tracked work, so the fake clock still moves while it waits
const heldStatusDirs = (fs: TandemFs) => {
  let release: () => void = () => {}
  const gate = new Promise<void>((open) => {
    release = open
  })
  const held: string[] = []
  return { held, release: () => release(), fs: { ...fs, mkdir: (path: string): Promise<void> => {
    if (!path.includes('/status/')) return fs.mkdir(path)
    held.push(path)
    return gate.then(() => fs.mkdir(path))
  } } }
}

test('a status check whose folder is still being made when its reviewer exits never spawns, even once the folder is made', async () => {
  const quiet: Behavior = { exitAfterMs: 6 * minute, grows: false, files: { 'draft.md': draftText([]) } }
  const w = await world(healthy({ 'Reviewer 2': quiet }))
  try {
    const gate = heldStatusDirs(w.deps.fs)
    const done = runTandem(w.plan, { ...w.deps, fs: gate.fs })
    assert.ok(await w.runUntil(() => gate.held.length > 0, 10 * minute), 'the status check reached its folder')
    assert.ok(await w.runUntil(() => w.spawned.some((child) => child.role === 'consolidator'), 10 * minute), 'the reviewer exited and the job went on')
    gate.release()
    assert.equal((await w.settle(done)).status, 'done')
    await w.runUntil(() => false, 0)
    assert.deepEqual(w.spawned.filter((child) => child.role === 'statusCheck').map((child) => child.label), [])
  } finally {
    await w.cleanup()
  }
})

test('a status check of the post whose folder is still being made when the post exits never spawns, even once the folder is made', async () => {
  const quietPost: Behavior = { exitAfterMs: 6 * minute, grows: false, files: { 'result.json': reviewResult({ posted: { form: 'approve', url: 'https://github.com/octo-example/orbit/pull/101' }, notPostedReason: null, ci: 'green' }) } }
  const w = await world(healthy({ 'Poster': quietPost }), 2, { posting: true })
  try {
    const gate = heldStatusDirs(w.deps.fs)
    const done = runTandem(w.plan, { ...w.deps, fs: gate.fs })
    assert.ok(await w.runUntil(() => gate.held.length > 0, 30 * minute), 'the status check reached its folder')
    let returned = false
    void done.then(() => {
      returned = true
    })
    assert.ok(await w.runUntil(() => returned, 10 * minute), 'the post exited and the job ended')
    gate.release()
    await w.runUntil(() => false, 0)
    assert.equal((await done).status, 'done')
    assert.equal((await w.json('result.json')).notPostedReason, null)
    assert.deepEqual(w.spawned.filter((child) => child.role === 'statusCheck').map((child) => child.label), [])
  } finally {
    await w.cleanup()
  }
})

test('a status check asks whether the conductor is ending before it spawns, and hands itself to the conductor to be awaited on its way out', async () => {
  const quiet: Behavior = { exitAfterMs: 7 * minute, grows: false, files: { 'draft.md': draftText([]) } }
  const w = await world(healthy({ 'Reviewer 2': quiet }))
  try {
    const gate = heldStatusDirs(w.deps.fs)
    let halted = false
    const tracked: Promise<unknown>[] = []
    const done = runTandem(w.plan, { ...w.deps, fs: gate.fs, halted: () => halted, track: (check: Promise<unknown>) => {
      tracked.push(check)
    } } as typeof w.deps)
    assert.ok(await w.runUntil(() => gate.held.length > 0, 10 * minute), 'the status check reached its folder')
    assert.equal(tracked.length, 1, 'the check was handed to the conductor')
    // the conductor begins its way out while the check is still making its folder
    halted = true
    gate.release()
    await w.runUntil(() => false, 0)
    assert.deepEqual(w.spawned.filter((child) => child.role === 'statusCheck'), [])
    await w.settle(done)
  } finally {
    await w.cleanup()
  }
})

test('a Stop that arrives while a status check is still making its folder spawns no check, and does not exit until that check has settled', async () => {
  const conductmain = await import('../src/conductmain.ts') as Record<string, unknown>
  const stopThenExit = conductmain.stopThenExit as ((...args: unknown[]) => Promise<void>) | undefined
  assert.equal(typeof stopThenExit, 'function', 'src/conductmain.ts has a stopThenExit')
  const checkTracker = conductmain.checkTracker as () => { track: (check: Promise<unknown>) => void, closed: () => boolean }
  const quiet: Behavior = { exitAfterMs: 7 * minute, grows: false, files: { 'draft.md': draftText([]) } }
  const w = await world(healthy({ 'Reviewer 2': quiet }))
  try {
    const gate = heldStatusDirs(w.deps.fs)
    const checks = checkTracker()
    let stopping = false
    const done = runTandem(w.plan, { ...w.deps, fs: gate.fs, halted: () => stopping || checks.closed(), track: checks.track } as typeof w.deps)
    assert.ok(await w.runUntil(() => gate.held.length > 0, 10 * minute), 'the status check reached its folder')
    // Stop arrives while the check's mkdir is held; the bound never passes here
    stopping = true
    const exits: string[] = []
    const stopped = stopThenExit!(checks, new Set<number>(), { signal: () => {}, alive: () => false, sleep: async () => {} }, () => {}, () => exits.push('exit'), () => new Promise<void>(() => {}))
    await w.runUntil(() => false, 0)
    assert.equal(checks.closed(), true)
    assert.deepEqual(exits, [], 'Stop does not exit while the check is still out')
    gate.release()
    await stopped
    assert.deepEqual(exits, ['exit'])
    assert.deepEqual(w.spawned.filter((child) => child.role === 'statusCheck'), [], 'the check spawned nothing')
    await w.settle(done)
  } finally {
    await w.cleanup()
  }
})

// the decision model at the stall check (section 18 of DESIGN.md): a gate whose model answers what it is told, recording every question and every line it logs
const deciding = (settings: Partial<DecisionSettings>, answer: AskResult) => {
  const asked: { model: string, state: string, question: unknown }[] = []
  const records: DecisionRecord[] = []
  const lines: string[] = []
  const decide = makeDecider({
    settings: { model: 'invented/decider', confidence: 0.85, shadow: true, ...settings },
    ask: async (model, state, question) => {
      asked.push({ model, state, question })
      return answer
    },
    record: (entry) => {
      records.push(entry)
    },
    clock: { now: () => Date.parse('2026-12-01T10:00:00Z') },
    log: (line) => lines.push(line),
  })
  return { decide, asked, records, lines }
}
const quietReviewer: Behavior = { exitAfterMs: 9 * minute, grows: false, files: { 'draft.md': draftText([]) } }

test('in shadow mode the stall check still runs, its answer alone is acted on, and the decision model\'s disagreeing answer is recorded and logged', async () => {
  const d = deciding({ shadow: true }, { ok: true, answer: 'stuck', confidence: 0.99 })
  const w = await world(healthy({ 'Reviewer 2': quietReviewer }))
  try {
    const end = await w.settle(runTandem(w.plan, { ...w.deps, decide: d.decide }))
    assert.equal(end.status, 'done')
    // the status check said working, so Reviewer 2 was left to finish and never retried, whatever the decision model said
    assert.equal(w.spawned.filter((child) => child.role === 'statusCheck').length, 1)
    assert.deepEqual(w.spawned.map((child) => child.label).filter((label) => label.startsWith('Reviewer')), ['Reviewer 1', 'Reviewer 2'])
    const notes = (await w.events()).filter((event) => event.step === 'review').map((event) => event.note)
    assert.ok(notes.includes('Reviewer 2 stalled; status check: working: reading the diff'), notes.join(' | '))
    assert.equal(d.asked.length, 1)
    assert.equal(d.asked[0]?.model, 'invented/decider')
    assert.deepEqual(d.asked[0]?.question, stallQuestion)
    assert.equal(d.records.length, 1)
    assert.deepEqual({ ...d.records[0], at: undefined }, { at: undefined, point: 'stallCheck', subject: 'octo-example/orbit#101 Reviewer 2', model: 'invented/decider', mode: 'shadow', modelAnswer: 'stuck', modelConfidence: 0.99, modelError: null, existingAnswer: 'working', used: 'existing', answer: 'working', agreed: false })
    assert.equal(d.lines.length, 1)
    assert.match(d.lines[0] ?? '', /stall check of octo-example\/orbit#101 Reviewer 2: the decision model said stuck \(0\.99\), the existing check said working; the existing answer stands/)
  } finally {
    await w.cleanup()
  }
})

test('with shadow off, a confident decision model answers the stall check and no status check is spawned', async () => {
  const d = deciding({ shadow: false }, { ok: true, answer: 'stuck', confidence: 0.92 })
  const w = await world(healthy({ 'Reviewer 2': quietReviewer }))
  try {
    await w.settle(runTandem(w.plan, { ...w.deps, decide: d.decide }))
    assert.equal(w.spawned.filter((child) => child.role === 'statusCheck').length, 0)
    const notes = (await w.events()).filter((event) => event.step === 'review').map((event) => event.note)
    assert.ok(notes.includes('Reviewer 2 stalled; status check: stuck: the decision model\'s answer, at confidence 0.92'), notes.join(' | '))
    // stuck ends the attempt as stalled, so the reviewer is retried on the pinned fallback
    assert.ok(w.spawned.some((child) => child.label === 'Reviewer 2 fallback'))
    assert.equal(d.records[0]?.used, 'model')
    assert.equal(d.records[0]?.existingAnswer, null)
  } finally {
    await w.cleanup()
  }
})

test('with shadow off, an unconfident decision model answer falls through to the status check, whose answer is used', async () => {
  const d = deciding({ shadow: false, confidence: 0.85 }, { ok: true, answer: 'stuck', confidence: 0.84 })
  const w = await world(healthy({ 'Reviewer 2': quietReviewer }))
  try {
    await w.settle(runTandem(w.plan, { ...w.deps, decide: d.decide }))
    assert.equal(w.spawned.filter((child) => child.role === 'statusCheck').length, 1)
    const notes = (await w.events()).filter((event) => event.step === 'review').map((event) => event.note)
    assert.ok(notes.includes('Reviewer 2 stalled; status check: working: reading the diff'), notes.join(' | '))
    assert.equal(w.spawned.some((child) => child.label === 'Reviewer 2 fallback'), false)
    assert.equal(d.records[0]?.used, 'existing')
    assert.equal(d.records[0]?.agreed, false)
  } finally {
    await w.cleanup()
  }
})

test('with no decision model set, the gate leaves the stall check exactly as it was: the same children, notes, and log, and nothing asked or recorded', async () => {
  const outcome = async (decide: boolean) => {
    const d = deciding({ model: null }, { ok: true, answer: 'stuck', confidence: 1 })
    const w = await world(healthy({ 'Reviewer 2': quietReviewer }))
    try {
      const end = await w.settle(runTandem(w.plan, decide ? { ...w.deps, decide: d.decide } : w.deps))
      return { end, children: w.spawned.map((child) => [child.label, child.dir, child.stdin]), notes: (await w.events()).map((event) => [event.step, event.state, event.note]), logged: w.logged, asked: d.asked.length, records: d.records.length, lines: d.lines.length }
    } finally {
      await w.cleanup()
    }
  }
  const before = await outcome(false)
  const gated = await outcome(true)
  const strip = (value: unknown): string => JSON.stringify(value).replace(/\/[^"]*?\/runs\/42/g, '<run>')
  assert.equal(strip(gated), strip(before))
  assert.equal(gated.asked, 0)
  assert.equal(gated.records, 0)
})
