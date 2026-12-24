// test/tandem-job.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { builtInRegistry, namesInText } from '../src/models.ts'
import { withRenderedFindings } from '../src/findings.ts'
import { handedNote, readCheckedCopy, runTandem, systemTandemFs } from '../src/tandem.ts'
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

// findings as result.json lists them, each written 'P1 Title': its priority, its title, no file, and a body
const listed = (findings: string[]): Record<string, unknown>[] => findings.map((finding) => ({ priority: finding.slice(0, 2), summary: finding.slice(3), files: [], file: null, line: null, body: 'Explanation.' }))

// what advice the record says became of a finding: adopted, or set aside on a ground with a reason
const adopted = { disposition: 'adopted', basis: null, reason: null }
const setAside = (disposition: 'dismissed' | 'superseded', basis: string, reason: string) => ({ disposition, basis, reason })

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
  const events = async (): Promise<{ step: string, state: string, note: string | null, part?: string }[]> => (await readFile(join(runDir, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  return { plan, deps, spawned, logged, groups, settle, runUntil, json, events, runDir, reportFile, cleanup, time, drift }
}

// the consolidated report as Pit View renders its findings list into it, so rendering it again changes nothing
const finalReport = '## Summary\n\n- **P2**\n  - Timeout is not configurable (src/config.ts)\n\n## Findings\n\n**[P2] Timeout is not configurable**\n\nThe timeout is fixed at 30 seconds.\n\n---\n'
// the consolidator's result.json for finalReport: the same one finding at the same priority
const finalResult = reviewResult({ verdict: 'changesRequested', findings: [{ priority: 'P2', summary: 'Timeout is not configurable', files: ['src/config.ts'], file: 'src/config.ts', line: 7, body: 'The timeout is fixed at 30 seconds.' }] })

// whether the job handed a checked report on to Pit View's own post: post-check.json is written only then
const handed = async (w: { runDir: string }): Promise<boolean> => readFile(join(w.runDir, 'post-check.json'), 'utf8').then(() => true, () => false)

const record = (findings: unknown[]): string => JSON.stringify({ schema: 'pit-view/consolidation@1', findings })

// a healthy run: each reviewer writes a draft in four minutes, and the consolidator writes the report, its record, and its result
const healthy = (overrides: Partial<Record<string, Behavior>> = {}, consolidation = record([]), consolidated = finalResult) => (child: ChildLaunch): Behavior => {
  const own = overrides[child.label]
  if (own !== undefined) return own
  if (child.role === 'reviewer') return { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) } }
  if (child.role === 'consolidator') return { exitAfterMs: 2 * minute, grows: true, files: { '@report': finalReport, 'result.json': consolidated, 'consolidation.json': consolidation } }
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
    const lanes = (await w.events()).filter((event) => event.part !== undefined)
    assert.deepEqual(lanes.filter((event) => event.part === 'primary').map((event) => [event.step, event.state, event.note]), [['review', 'started', null], ['review', 'done', 'Reviewer 1: draft written']])
    assert.deepEqual(lanes.filter((event) => event.part === 'secondary').map((event) => [event.step, event.state, event.note]), [['review', 'started', null], ['review', 'done', 'Reviewer 2: draft written']])
    const steps = (await w.events()).filter((event) => event.part === undefined).map((event) => `${event.step}:${event.state}`)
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
    // no reviewer's end is written as the step's
    assert.deepEqual((await w.events()).filter((event) => event.step === 'review' && event.part === undefined).map((event) => [event.state, event.note]), [['started', '3 reviewers'], ['done', '3 of 3 drafts']])
    // the second and third share the secondary lane, which starts once and is done only with the last of them
    const secondary = (await w.events()).filter((event) => event.part === 'secondary').map((event) => [event.state, event.note])
    assert.equal(secondary.length, 3)
    assert.deepEqual([secondary[0], secondary[1]?.[0], secondary[2]], [['started', null], 'started', ['done', 'Reviewer 2 and Reviewer 3: drafts written']])
  } finally {
    await w.cleanup()
  }
})

test('the secondary lane of three reviewers stays started while either secondary runs, and ends missing when one left no draft, whichever ended first', async () => {
  const broken: Behavior = { exitAfterMs: minute, grows: true, files: {} }
  const slow: Behavior = { exitAfterMs: 9 * minute, grows: true, files: { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) } }
  const slowBroken: Behavior = { ...broken, exitAfterMs: 9 * minute }
  const missing = (slot: number): string => `Reviewer ${slot}: no draft, failed, then the pinned fallback failed`
  const secondaryOf = async (behaviors: Record<string, Behavior>): Promise<(string | null)[][]> => {
    const w = await world(healthy(behaviors), 3)
    try {
      await w.settle(runTandem(w.plan, w.deps))
      return (await w.events()).filter((event) => event.part === 'secondary').map((event) => [event.state, event.note])
    } finally {
      await w.cleanup()
    }
  }
  const [missingFirst, missingLast] = await Promise.all([
    secondaryOf({ 'Reviewer 2': broken, 'Reviewer 2 fallback': broken, 'Reviewer 3': slow }),
    secondaryOf({ 'Reviewer 3': slowBroken, 'Reviewer 3 fallback': slowBroken }),
  ])
  for (const [lines, ended, slot] of [[missingFirst, missing(2), 2], [missingLast, 'Reviewer 2: draft written', 3]] as const) {
    assert.ok(lines.slice(0, -1).every(([state]) => state === 'started'), JSON.stringify(lines))
    assert.ok(lines.slice(0, -1).some(([, note]) => note === ended), JSON.stringify(lines))
    assert.deepEqual(lines.at(-1), ['skipped', missing(slot)])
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
    assert.deepEqual((await w.events()).filter((event) => event.part === 'secondary').map((event) => [event.state, event.note]), [
      ['started', null],
      ['started', 'Reviewer 2: its draft failed its checks'],
      ['started', 'Reviewer 2: retrying on the pinned fallback'],
      ['started', 'Reviewer 2: its draft failed its checks'],
      ['skipped', 'Reviewer 2: no draft, wrote a draft that failed its checks, then the pinned fallback wrote a draft that failed its checks'],
    ])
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

test('a run that may post, with a clean record and a clean report, starts no post of its own: it hands the checked report to Pit View\'s own post, whatever runner the consolidator is on', async () => {
  for (const runner of ['claude', 'codex', 'hermes', 'agy'] as const) {
    const w = await world(healthy(), 2, { posting: true })
    w.plan.consolidator = { ...w.plan.consolidator, runner, command: runner }
    try {
      const done = runTandem(w.plan, w.deps)
      assert.equal((await w.settle(done)).status, 'done', runner)
      assert.deepEqual(w.spawned.map((child) => child.role), ['reviewer', 'reviewer', 'consolidator'], runner)
      const check = await w.json('post-check.json')
      assert.equal(check.commit, pin)
      assert.equal(check.sha256, createHash('sha256').update(finalReport).digest('hex'))
      const result = await w.json('result.json')
      assert.equal(result.status, 'done')
      assert.equal(result.posted, null)
      assert.equal(result.notPostedReason, null, runner)
      assert.equal(result.verdict, 'changesRequested')
      assert.equal(result.error, null)
      const post = (await w.events()).filter((event) => event.step === 'post').at(-1)
      assert.equal(post?.state, 'started')
      assert.equal(post?.note, handedNote)
      assert.deepEqual(await readCheckedCopy(systemTandemFs, w.runDir), { text: finalReport, sha256: check.sha256, commit: pin })
    } finally {
      await w.cleanup()
    }
  }
})

const twoDropped = (refuted: boolean): string => record([
  { slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'dropped', mergedInto: null, refutation: refuted ? { file: 'src/retry.ts', line: 42, quote: 'const line42 = 42', reason: 'The loop sleeps for backoff(attempt) before each retry.' } : null, advice: setAside('dismissed', 'refuted', 'The code refutes it.') },
  { slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: null, disposition: 'dropped', mergedInto: null, refutation: refuted ? { file: 'src/config.ts', line: 7, quote: 'const line7 = 7', reason: 'timeoutMs is read from the config file.' } : { file: '', line: 0, reason: 'The weekly sweep covers it.' }, advice: setAside('dismissed', 'refuted', 'The code refutes it.') },
])

const reviewer2Raises: Behavior = { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': draftText(['P1 Retry loop never backs off', 'P2 Timeout is not configurable']), 'result.json': reviewResult({ verdict: 'changesRequested', findings: listed(['P1 Retry loop never backs off', 'P2 Timeout is not configurable']) }) } }

test('a two-reviewer run where one draft\'s P1 and P2 are both dropped with refutations writes and keeps the record, and posts', async () => {
  const w = await world(healthy({ 'Reviewer 2': reviewer2Raises }, twoDropped(true)), 2, { posting: true })
  try {
    const done = runTandem(w.plan, w.deps)
    assert.equal((await w.settle(done)).status, 'done')
    const conductor = await w.json('conductor.json')
    assert.deepEqual(conductor.problems, [])
    assert.equal(conductor.record, join(w.runDir, 'consolidator', 'consolidation.json'))
    assert.ok(await handed(w))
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
    assert.equal(await handed(w), false)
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

test('a report that names a registry model is not posted: the scan runs before the report is handed on to Pit View\'s post', async () => {
  const named = '## Summary\n\nNo actionable findings, as gpt-6.1-terra agreed.\n'
  const w = await world((child) => child.role === 'consolidator' ? { exitAfterMs: minute, grows: true, files: { '@report': named, 'result.json': reviewResult({}), 'consolidation.json': record([]) } } : healthy()(child), 2, { posting: true })
  try {
    const done = runTandem(w.plan, w.deps)
    assert.equal((await w.settle(done)).status, 'done')
    assert.equal(await handed(w), false)
    assert.equal((await w.json('result.json')).notPostedReason, 'reportRefused')
  } finally {
    await w.cleanup()
  }
})

test('Pit View\'s post is handed the very body the check approved, byte for byte: a copy in the run\'s post folder whose hash post-check.json carries, holding no name, no review-mode word, and nothing of the record', async () => {
  const w = await world(healthy({ 'Reviewer 2': reviewer2Raises }, twoDropped(true)), 2, { posting: true })
  try {
    const done = runTandem(w.plan, w.deps)
    assert.equal((await w.settle(done)).status, 'done')
    const check = await w.json('post-check.json')
    const body = await readFile(join(w.runDir, 'post', 'body.md'), 'utf8')
    assert.equal(check.body, join(w.runDir, 'post', 'body.md'))
    assert.equal(body, finalReport)
    assert.equal(check.sha256, createHash('sha256').update(finalReport).digest('hex'))
    assert.equal(check.schema, 'pit-view/post-check@2')
    // the body handed over is scanned as the check scans it: no registry id or slug, no review-mode word, and none of the record
    const recorded = JSON.parse(await readFile(join(w.runDir, 'consolidator', 'consolidation.json'), 'utf8')) as { findings: { refutation: { reason: string } | null }[] }
    assert.deepEqual(namesInText({ registry: [...builtInRegistry] }, body), [])
    for (const word of ['tandem', 'degraded', 'consolidator', 'Reviewer 1', 'Reviewer 2']) assert.ok(!body.toLowerCase().includes(word.toLowerCase()), word)
    for (const entry of recorded.findings) assert.ok(entry.refutation === null || !body.includes(entry.refutation.reason))
    const scan = (tandemModule as { recordInText?: (report: string, record: unknown) => string | null }).recordInText
    assert.equal(scan?.(body, recorded), null)
    assert.equal((await w.json('result.json')).error, null)
  } finally {
    await w.cleanup()
  }
})

test('a checked copy that changed after the check, or whose post-check.json is missing or unreadable, is no copy Pit View posts', async () => {
  const w = await world(healthy(), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.notEqual(await readCheckedCopy(systemTandemFs, w.runDir), null)
    await writeFile(join(w.runDir, 'post', 'body.md'), `${finalReport}\nAn added line.\n`)
    assert.equal(await readCheckedCopy(systemTandemFs, w.runDir), null)
    await writeFile(join(w.runDir, 'post', 'body.md'), finalReport)
    assert.notEqual(await readCheckedCopy(systemTandemFs, w.runDir), null)
    await writeFile(join(w.runDir, 'post-check.json'), '{"schema": "pit-view/post-check@2", "sha256": ')
    assert.equal(await readCheckedCopy(systemTandemFs, w.runDir), null)
  } finally {
    await w.cleanup()
  }
})

test('a clean report with ordinary degraded-path prose is handed on to Pit View\'s post, while a report carrying a structural record leak or vendor name ends reportRefused on a posting run', async () => {
  const degradedProse = `${finalReport}\nSeveral degraded paths were traced to their readers.\n`
  const wClean = await world((child) => child.role === 'consolidator' ? { exitAfterMs: minute, grows: true, files: { '@report': degradedProse, 'result.json': finalResult, 'consolidation.json': twoDropped(true) } } : healthy({ 'Reviewer 2': reviewer2Raises })(child), 2, { posting: true })
  try {
    assert.equal((await wClean.settle(runTandem(wClean.plan, wClean.deps))).status, 'done')
    assert.equal(await handed(wClean), true)
    const cleanResult = await wClean.json('result.json')
    assert.equal(cleanResult.notPostedReason, null)
    assert.equal(cleanResult.posted, null)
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
      assert.equal(await handed(w), false, report)
      assert.equal((await w.json('result.json')).notPostedReason, 'reportRefused', report)
      // the stored report is the file as written
      assert.equal(await readFile(w.reportFile, 'utf8'), report)
    } finally {
      await w.cleanup()
    }
  }
})

test('a stalled reviewer gets a status check whose one line is its own lane\'s note and a line of the conductor\'s own log', async () => {
  const quiet: Behavior = { exitAfterMs: 9 * minute, grows: false, files: { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) } }
  const w = await world(healthy({ 'Reviewer 2': quiet }))
  try {
    const done = runTandem(w.plan, w.deps)
    await w.settle(done)
    const notes = (await w.events()).filter((event) => event.step === 'review').map((event) => event.note)
    assert.ok(notes.includes('Reviewer 2 stalled; status check: working: reading the diff'), notes.join(' | '))
    assert.equal((await w.events()).find((event) => event.note === 'Reviewer 2 stalled; status check: working: reading the diff')?.part, 'secondary')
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
  await writeFile(join(earlier, 'reviewers', '1-1', 'result.json'), reviewResult({ findings: [] }), 'utf8')
  const w = await world(healthy())
  try {
    const plan = { ...w.plan, reviewers: w.plan.reviewers.map((reviewer) => reviewer.slot === 1 ? { ...reviewer, reuse: { path: kept, attempt: 1, fallback: false, id: 'sonnet', runner: 'claude' as const, provider: 'anthropic', model: 'sonnet' } } : reviewer) }
    const end = await w.settle(runTandem(plan, w.deps))
    assert.equal(end.status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 2', 'Consolidator'])
    assert.deepEqual((await w.events()).filter((event) => event.part === 'primary').map((event) => [event.state, event.note]), [['done', 'Reviewer 1: draft reused from the run it retries']])
    // the reused draft is copied with its result.json, and its Findings section rendered from that list
    assert.equal(await readFile(join(w.runDir, 'reviewers/1-1/draft.md'), 'utf8'), withRenderedFindings(draftText([]), []))
    assert.equal(await readFile(join(w.runDir, 'reviewers/1-1/result.json'), 'utf8'), reviewResult({ findings: [] }))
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
    assert.equal(await handed(w), false)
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
    assert.equal(await handed(w), false)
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
  await writeFile(join(earlier, 'reviewers', '1-2', 'result.json'), reviewResult({ findings: [] }), 'utf8')
  const w = await world(healthy())
  try {
    const reuse = { path: kept, attempt: 2, fallback: true, id: 'kimi-code', runner: 'hermes' as const, provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code' }
    const plan = { ...w.plan, reviewers: w.plan.reviewers.map((reviewer) => reviewer.slot === 1 ? { ...reviewer, reuse } : reviewer) }
    assert.equal((await w.settle(runTandem(plan, w.deps))).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 2', 'Consolidator'])
    assert.equal(await readFile(join(w.runDir, 'reviewers/1-2/draft.md'), 'utf8'), withRenderedFindings(draftText([]), []))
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
    { slot: 2, summary: 'Retry loop never backs off', original: 'P1', final: null, disposition: 'dropped', mergedInto: null, refutation: { file: 'src/retry.ts', line: 42, quote: 'const line42 = 42', reason: 'The weekly sweep covers it.' }, advice: setAside('dismissed', 'refuted', 'The code refutes it.') },
    { slot: 2, summary: 'Timeout is not configurable', original: 'P2', final: 'P2', disposition: 'kept', mergedInto: null, refutation: null, advice: adopted },
  ])
  const w = await world(healthy({ 'Reviewer 2': reviewer2Raises }, sweep), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.equal(await handed(w), false)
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

// the findings list is the source of a reviewer's findings (section 8 of DESIGN.md, Structured findings): the record is matched against the list its result.json holds, its draft's ## Findings section is rendered from that list, and prose that appears to state a finding the list leaves out is flagged and changes nothing
const raisesP1 = draftText(['P1 Retry loop never backs off'])
const hidesP1: Behavior = { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1, 'result.json': reviewResult({ findings: [] }) } }

test('a reviewer whose prose raises a P1 its result.json does not list is not retried: the list is its findings, the prose is flagged in the log, the step notes, and conductor.json, and its draft is rendered from the list', async () => {
  const w = await world(healthy({ 'Reviewer 2': hidesP1 }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Consolidator'])
    const flag = 'Reviewer 2\'s prose appears to state 2 findings its findings list does not hold, which Pit View ignored: "- P1 Retry loop never backs off", "**[P1] Retry loop never backs off**"'
    assert.ok(w.logged.includes(flag), w.logged.join(' | '))
    assert.ok((await w.events()).some((event) => event.step === 'review' && event.note === 'Reviewer 2\'s prose appears to state 2 findings its list does not hold, ignored: see the run\'s note'))
    const conductor = await w.json('conductor.json')
    assert.deepEqual(conductor.advisories, [flag])
    assert.deepEqual(conductor.problems, [])
    // the consolidator reads the draft as rendered from the list, with no finding in it
    const draft = await readFile(join(w.runDir, 'reviewers/2-1/draft.md'), 'utf8')
    assert.match(draft, /^## Findings\n\nNo actionable findings\.\n\n---\n$/m)
    assert.ok(!draft.includes('[P1]'))
  } finally {
    await w.cleanup()
  }
})

test('a reviewer whose list gives a finding another priority than its prose is matched by its list: the record must hold the listed P3, and the prose P1 is flagged', async () => {
  const lowered: Behavior = { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1, 'result.json': reviewResult({ findings: listed(['P3 Retry loop never backs off']) }) } }
  const w = await world(healthy({ 'Reviewer 2': lowered }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.deepEqual((await w.json('conductor.json')).problems, ['Reviewer 2\'s P3 "Retry loop never backs off" is not in the record.'])
    assert.deepEqual((await w.json('conductor.json')).advisories, ['Reviewer 2\'s prose appears to state 2 findings its findings list does not hold, which Pit View ignored: "- P1 Retry loop never backs off", "**[P1] Retry loop never backs off**"'])
  } finally {
    await w.cleanup()
  }
})

test('a reviewer with no result.json, or one with no findings key, has left an invalid output, never a review with no findings: it is retried on the fallback, and two such attempts leave the review degraded', async () => {
  const keyless = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(reviewResult({ findings: [] })) as Record<string, unknown>).filter(([key]) => key !== 'findings')))
  const unbodied = reviewResult({ findings: [{ priority: 'P1', summary: 'Retry loop never backs off', files: ['src/retry.ts'] }] })
  const w = await world(healthy({ 'Reviewer 1': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1, 'result.json': unbodied } }, 'Reviewer 2': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1 } }, 'Reviewer 2 fallback': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1, 'result.json': keyless } } }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    const rows = await roleRows(w)
    assert.deepEqual(rows.filter((row) => row[1] === 2).map((row) => row.slice(0, 6)), [
      ['reviewer', 2, 1, false, 'invalidDraft', 'it wrote no result.json, which lists its findings'],
      ['reviewer', 2, 2, true, 'invalidDraft', 'its result.json does not list its findings: it has no findings list: a review lists its findings in result.json, [] when it found none'],
    ])
    assert.match(String(rows.find((row) => row[1] === 1 && row[2] === 1)?.[5]), /^its result\.json does not list its findings as data: findings\[0\]\.file must be a path/)
    assert.equal((await w.json('conductor.json')).degraded, true)
    assert.equal((await w.json('result.json')).notPostedReason, 'degraded')
  } finally {
    await w.cleanup()
  }
})

test('a reviewer whose list is in another order than its prose, or titled with other spacing, is matched by its list', async () => {
  const two = draftText(['P1 Retry loop never backs off', 'P2 Timeout is not configurable'])
  const reordered: Behavior = { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': two, 'result.json': reviewResult({ findings: listed(['P2 Timeout  is not configurable', 'P1 retry loop never backs off']) }) } }
  const w = await world(healthy({ 'Reviewer 2': reordered }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Consolidator'])
    // the empty record omits both findings the list holds, by the list's own titles; the prose names the same two, so nothing is flagged
    const conductor = await w.json('conductor.json')
    assert.deepEqual(conductor.problems, [
      'Reviewer 2\'s P2 "Timeout  is not configurable" is not in the record.',
      'Reviewer 2\'s P1 "retry loop never backs off" is not in the record.',
    ])
    assert.deepEqual(conductor.advisories, [])
  } finally {
    await w.cleanup()
  }
})

test('a draft reused on Retry is matched by the result.json copied with it: a P1 it lists and the record omits stops the run, and a draft with no result.json beside it is not reused', async () => {
  const { dir: earlier, cleanup: removeEarlier } = await tempDir()
  const kept = join(earlier, 'reviewers', '1-1', 'draft.md')
  await mkdir(join(earlier, 'reviewers', '1-1'), { recursive: true })
  await writeFile(kept, raisesP1, 'utf8')
  await writeFile(join(earlier, 'reviewers', '1-1', 'result.json'), reviewResult({ findings: listed(['P1 Retry loop never backs off']) }), 'utf8')
  const w = await world(healthy(), 2, { posting: true })
  try {
    const plan = { ...w.plan, reviewers: w.plan.reviewers.map((reviewer) => reviewer.slot === 1 ? { ...reviewer, reuse: { path: kept, attempt: 1, fallback: false, id: 'sonnet', runner: 'claude' as const, provider: 'anthropic', model: 'sonnet' } } : reviewer) }
    assert.equal((await w.settle(runTandem(plan, w.deps))).status, 'needsInput')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 2', 'Consolidator'])
    assert.deepEqual((await w.json('conductor.json')).problems, ['Reviewer 1\'s P1 "Retry loop never backs off" is not in the record.'])
  } finally {
    await w.cleanup()
    await removeEarlier()
  }
})

// the draft format no longer decides anything: a finding is the list's, so a draft whose headings drift from **[P1] Title** is valid when its list holds them, and is rendered in the format
const otherHeadings = [
  `Reviewed commit: \`feature/retry\` @ \`${short}\``, '', '## Summary', '', '- **P1**', '  - Retry loop never backs off (src/retry.ts)', '', '## Findings', '',
  '### [P1] Retry loop never backs off', '', 'Explanation.', '',
].join('\n')
const summaryOnly = [
  `Reviewed commit: \`feature/retry\` @ \`${short}\``, '', '## Summary', '', '- **P1**', '  - Retry loop never backs off (src/retry.ts)', '', '## Findings', '',
].join('\n')

test('a reviewer whose draft writes its findings under another heading format is valid when its list holds them: its draft is rendered in the format, and the record is matched against the list', async () => {
  const w = await world(healthy({ 'Reviewer 2': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': otherHeadings, 'result.json': reviewResult({ findings: listed(['P1 Retry loop never backs off']) }) } } }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Consolidator'])
    assert.deepEqual((await w.json('conductor.json')).problems, ['Reviewer 2\'s P1 "Retry loop never backs off" is not in the record.'])
    assert.deepEqual((await w.json('conductor.json')).advisories, [])
    assert.match(await readFile(join(w.runDir, 'reviewers/2-1/draft.md'), 'utf8'), /^## Findings\n\n\*\*\[P1\] Retry loop never backs off\*\*\n\nExplanation\.\n\n---\n$/m)
  } finally {
    await w.cleanup()
  }
})

test('no findings and a recommendation not to merge is a valid review: a summary that lists a P1 over an empty findings section beside an empty list, the PR-1083 shape (No actionable findings. then prose with no rule), and the PR-1139 shape (do not merge until CI completes) each stand, with nothing retried', async () => {
  const caseOne = `Reviewed commit: \`feature/retry\` @ \`${short}\`\n\n## Summary\n\nNo actionable findings.\n\n## Findings\n\nNo actionable findings.\n\nThe change is small and reads correctly.\n\n- Merge recommendation: approve\n`
  const caseTwo = `${draftText([])}No actionable findings.\n\n---\n\n- Merge recommendation: do not merge until CI completes\n`
  const w = await world(healthy({
    'Reviewer 1': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': caseOne, 'result.json': reviewResult({ verdict: 'clean', findings: [] }) } },
    'Reviewer 2': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': caseTwo, 'result.json': reviewResult({ verdict: 'changesRequested', recommendation: null, findings: [] }) } },
  }), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual(w.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Consolidator'])
    assert.deepEqual((await roleRows(w)).filter((row) => row[0] === 'reviewer').map((row) => row.slice(0, 5)), [['reviewer', 1, 1, false, 'done'], ['reviewer', 2, 1, false, 'done']])
    // the case one prose stays, behind a rule, and its closing notes with it
    assert.equal(await readFile(join(w.runDir, 'reviewers/1-1/draft.md'), 'utf8'), `Reviewed commit: \`feature/retry\` @ \`${short}\`\n\n## Summary\n\nNo actionable findings.\n\n## Findings\n\nNo actionable findings.\n\n---\n\n- Merge recommendation: approve\n`)
    assert.deepEqual((await w.json('conductor.json')).advisories, [])
  } finally {
    await w.cleanup()
  }
  const summary = await world(healthy({ 'Reviewer 2': { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': summaryOnly, 'result.json': reviewResult({ verdict: 'changesRequested', findings: [] }) } } }), 2, { posting: true })
  try {
    assert.equal((await summary.settle(runTandem(summary.plan, summary.deps))).status, 'done')
    assert.deepEqual(summary.spawned.map((child) => child.label), ['Reviewer 1', 'Reviewer 2', 'Consolidator'])
  } finally {
    await summary.cleanup()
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
    assert.equal(await handed(w), false)
  } finally {
    await w.cleanup()
  }
})

test('a draft reused on Retry with no result.json beside it, one written before findings were data, is not reused: that reviewer runs again', async () => {
  const { dir: earlier, cleanup: removeEarlier } = await tempDir()
  const kept = join(earlier, 'reviewers', '1-1', 'draft.md')
  await mkdir(join(earlier, 'reviewers', '1-1'), { recursive: true })
  await writeFile(kept, raisesP1, 'utf8')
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
  { slot: 1, summary: 'Retry loop never backs off', original: 'P1', final: 'P1', disposition: 'kept', mergedInto: null, refutation: null, advice: adopted },
  { slot: 2, summary: 'Retries never wait between attempts', original: 'P1', final: null, disposition: 'merged', mergedInto: 'Retry loop never backs off', refutation: null, advice: adopted },
])
const reportOf = (findings: string[]): string => draftText(findings)
const resultOf = (findings: [string, string][], verdict = findings.some(([priority]) => priority !== 'P3') ? 'changesRequested' : 'clean'): string => reviewResult({ verdict, findings: listed(findings.map(([priority, summary]) => `${priority} ${summary}`)) })
const consolidating = (report: string, result: string, consolidation = mergedRecord) => (child: ChildLaunch): Behavior => {
  if (child.role === 'consolidator') return { exitAfterMs: 2 * minute, grows: true, files: { '@report': report, 'result.json': result, 'consolidation.json': consolidation } }
  if (child.label === 'Reviewer 1') return { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesP1, 'result.json': resultOf([['P1', 'Retry loop never backs off']]) } }
  if (child.label === 'Reviewer 2') return { exitAfterMs: 4 * minute, grows: true, files: { 'draft.md': raisesOther, 'result.json': resultOf([['P1', 'Retries never wait between attempts']]) } }
  return healthy()(child)
}

test('a P1 merged into a kept P1 that the report holds at P1 posts: the record and the report agree', async () => {
  const w = await world(consolidating(reportOf(['P1 Retry loop never backs off']), resultOf([['P1', 'Retry loop never backs off']])), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.deepEqual((await w.json('conductor.json')).problems, [])
    assert.ok(await handed(w))
  } finally {
    await w.cleanup()
  }
})

test('a P1 merged into a kept P1 that the report omits stops the run for the owner with the record shown, and no approval posts', async () => {
  const w = await world(consolidating(reportOf([]), resultOf([])), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.equal(await handed(w), false)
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
    assert.equal(await handed(w), false)
    assert.deepEqual((await w.json('conductor.json')).problems, [
      'Reviewer 1\'s "Retry loop never backs off" is P1 in the record, but the report shows it as P3.',
      'Reviewer 2\'s P1 "Retries never wait between attempts" was merged into "Retry loop never backs off", which the report shows as P3, not P1.',
    ])
  } finally {
    await w.cleanup()
  }
})

test('a report whose prose holds a finding its list does not is rendered from the list: the record keeps a P1 the list omits, so the run stops for the owner, and the prose is flagged', async () => {
  const w = await world(consolidating(reportOf(['P1 Retry loop never backs off']), resultOf([], 'clean')), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.equal(await handed(w), false)
    const conductor = await w.json('conductor.json')
    assert.deepEqual(conductor.problems, [
      'Reviewer 1\'s P1 "Retry loop never backs off" is kept in the record, but the report does not hold it.',
      'Reviewer 2\'s P1 "Retries never wait between attempts" was merged into "Retry loop never backs off", which the report does not hold.',
    ])
    assert.deepEqual(conductor.advisories, ['The report\'s prose appears to state 2 findings its findings list does not hold, which Pit View ignored: "- P1 Retry loop never backs off", "**[P1] Retry loop never backs off**"'])
    assert.ok(!(await readFile(w.reportFile, 'utf8')).includes('**[P1]'), 'the report is rendered from the list')
    const result = await w.json('result.json')
    assert.equal(result.posted, null)
    assert.equal(result.verdict, 'clean')
  } finally {
    await w.cleanup()
  }
})

test('the verdict follows from the list alone: a consolidator that gives the verdict clean beside a listed P1 ends changesRequested', async () => {
  const w = await world(consolidating(reportOf(['P1 Retry loop never backs off']), resultOf([['P1', 'Retry loop never backs off']], 'clean')), 2, { posting: false })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.equal((await w.json('result.json')).verdict, 'changesRequested')
  } finally {
    await w.cleanup()
  }
})

test('a consolidator whose result.json does not list the report\'s findings as data stops the run for the owner: nothing posts, and no finding is read from its report', async () => {
  const w = await world(consolidating(reportOf(['P1 Retry loop never backs off']), reviewResult({ verdict: 'changesRequested', findings: [{ priority: 'P1', summary: 'Retry loop never backs off', files: [] }] })), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput')
    assert.equal(await handed(w), false)
    assert.match(String((await w.json('conductor.json')).problems), /^The consolidator's result\.json does not list the report's findings as data: findings\[0\]\.file must be a path/)
    assert.deepEqual((await w.json('result.json')).findings, [])
  } finally {
    await w.cleanup()
  }
})

test('a consolidator whose result.json has no findings key fails the run and the error names the missing list, never a report with no findings', async () => {
  const missing = JSON.parse(resultOf([])) as Record<string, unknown>
  delete missing.findings
  const w = await world(consolidating(reportOf([]), JSON.stringify(missing)), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'failed')
    assert.match(String((await w.json('result.json')).error), /^consolidationFailed: .*its result cannot be read: .*findings is missing: a review lists its findings in result\.json, \[\] when it found none/)
    assert.equal(await handed(w), false)
  } finally {
    await w.cleanup()
  }
})

// findings are advice (section 8 of DESIGN.md, Launching runs, Tandem, Findings are advice): the consolidator may set one aside as out of date, or as overridden by the owner or a related process, with no line of code, and each one it sets aside is said in the log, the step notes, conductor.json, and the run's note, never silently
const setAsideRecord = (advice: Record<string, unknown>, original = 'P1') => record([
  { slot: 1, summary: 'Retry loop never backs off', original, final: null, disposition: 'dropped', mergedInto: null, refutation: null, advice },
  { slot: 2, summary: 'Retries never wait between attempts', original: 'P1', final: null, disposition: 'dropped', mergedInto: null, refutation: null, advice: setAside('superseded', 'ownerInstruction', 'The owner asked on 2026-12-17 to merge this PR as it stands and track retries in a follow-up.') },
])

test('a finding set aside as out of date or as overridden by the owner needs no refutation, posts, and is said in the log, the step notes, and conductor.json', async () => {
  const outOfDate = setAside('dismissed', 'outOfDate', 'CI has since completed green on this commit, so the advice to wait for CI no longer applies.')
  const w = await world(consolidating(reportOf([]), resultOf([]), setAsideRecord(outOfDate)), 2, { posting: true })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.equal(await handed(w), true)
    const conductor = await w.json('conductor.json')
    assert.deepEqual(conductor.problems, [])
    const lines = [
      'Set aside: Reviewer 1\'s P1 "Retry loop never backs off", dismissed as out of date: CI has since completed green on this commit, so the advice to wait for CI no longer applies.',
      'Set aside: Reviewer 2\'s P1 "Retries never wait between attempts", superseded as overridden by a later instruction from the owner: The owner asked on 2026-12-17 to merge this PR as it stands and track retries in a follow-up.',
    ]
    assert.deepEqual(conductor.advisories, lines)
    for (const line of lines) assert.ok(w.logged.includes(line), line)
    const notes = (await w.events()).filter((event) => event.step === 'writeReport').map((event) => event.note)
    for (const line of lines) assert.ok(notes.includes(line), line)
    assert.ok(notes.includes('2 findings set aside: see the run\'s note'), notes.join(' | '))
  } finally {
    await w.cleanup()
  }
})

test('a finding set aside with no advice, on a ground its way does not take, with no reason, or on a severity argument stops the run for the owner', async () => {
  const cases: [Record<string, unknown> | null, RegExp][] = [
    [null, /^Reviewer 1's P1 "Retry loop never backs off" has no advice disposition: every finding is recorded as adopted, dismissed, or superseded\.$/],
    [setAside('dismissed', 'ownerInstruction', 'The owner said so.'), /^Reviewer 1's P1 "Retry loop never backs off" is dismissed on the ground ownerInstruction: a finding dismissed rests on refuted by the code and out of date\.$/],
    [setAside('superseded', 'relatedProcess', ' '), /^Reviewer 1's P1 "Retry loop never backs off" is superseded as overridden by a related process with no reason saying which\.$/],
    [setAside('dismissed', 'outOfDate', 'It is low risk now.'), /^Reviewer 1's P1 "Retry loop never backs off" is dismissed as out of date on a severity argument \("low risk"\)\.$/],
    [{ disposition: 'adopted', basis: null, reason: null }, /^Reviewer 1's P1 "Retry loop never backs off" is dropped, but its advice is recorded as adopted\./],
  ]
  for (const [advice, problem] of cases) {
    const w = await world(consolidating(reportOf([]), resultOf([]), setAsideRecord(advice as Record<string, unknown>)), 2, { posting: true })
    try {
      assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'needsInput', String(problem))
      assert.equal(await handed(w), false)
      assert.match(String(((await w.json('conductor.json')).problems as string[])[0]), problem)
    } finally {
      await w.cleanup()
    }
  }
})

test('a run told not to post whose report names a model ends noPost, not reportRefused: --no-post is not an automatic post', async () => {
  const named = '## Summary\n\nNo actionable findings, as gpt-6.1-terra agreed.\n'
  const w = await world((child) => child.role === 'consolidator' ? { exitAfterMs: minute, grows: true, files: { '@report': named, 'result.json': reviewResult({}), 'consolidation.json': record([]) } } : healthy()(child), 2, { posting: false })
  try {
    assert.equal((await w.settle(runTandem(w.plan, w.deps))).status, 'done')
    assert.equal(await handed(w), false)
    const result = await w.json('result.json')
    assert.equal(result.notPostedReason, 'noPost')
    const skipped = (await w.events()).filter((event) => event.step === 'post').at(-1)
    assert.match(skipped?.note ?? '', /^this run does not post/)
  } finally {
    await w.cleanup()
  }
})

test('a stuck consolidator that ignores SIGTERM is gone, by SIGKILL after the grace, before the job writes its result or returns, and a status check\'s group left behind by its process is gone before its answer is acted on', async () => {
  const stuckConsolidator: Behavior = { exitAfterMs: null, grows: false, files: {} }
  const stuckAnswer: Behavior = { exitAfterMs: 10_000, grows: false, files: { 'stream.jsonl': 'stuck: waiting on a prompt\n' } }
  const w = await world(healthy({ 'Consolidator': stuckConsolidator, 'Status check of The consolidator': stuckAnswer }), 2, { posting: true })
  try {
    // what happened, in order, to the consolidator's group and the status check's group
    const seen: string[] = []
    let consolidatorGroup = false
    let checkGroup = false
    const spawn = w.deps.spawn
    const deps = {
      ...w.deps,
      spawn: (launch: ChildLaunch): Child => {
        const child = spawn(launch)
        if (launch.role === 'consolidator') {
          consolidatorGroup = true
          // the consolidator ignores SIGTERM and ends only on SIGKILL
          return { exited: child.exited, pid: child.pid, alive: () => consolidatorGroup, kill: (signal) => {
            seen.push(`consolidator ${signal}`)
            if (signal === 'SIGKILL') {
              consolidatorGroup = false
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
        if (path === join(w.runDir, 'result.json')) seen.push(`result written, consolidator ${consolidatorGroup ? 'there' : 'gone'}`)
        return w.deps.fs.write(path, text)
      } },
    }
    let returned = false
    const done = runTandem(w.plan, deps).then((end) => {
      seen.push(`returned, consolidator ${consolidatorGroup ? 'there' : 'gone'}`)
      returned = true
      return end
    })
    // the clock runs until the consolidator is sent SIGTERM and is then held with the job idle: a job that did not wait for the consolidator's group would have written its result by then
    assert.ok(await w.runUntil(() => seen.includes('consolidator SIGTERM'), 100 * minute), seen.join(' | '))
    assert.deepEqual(seen.filter((line) => line.startsWith('result') || line.startsWith('returned')), [], 'nothing written while the consolidator\'s group is there')
    assert.ok(await w.runUntil(() => returned, 40_000), seen.join(' | '))
    assert.deepEqual(w.drift, [])
    const end = await done
    assert.equal(end.status, 'failed')
    assert.deepEqual(seen, ['status check SIGTERM', 'consolidator SIGTERM', 'consolidator SIGKILL', 'result written, consolidator gone', 'returned, consolidator gone'])
    const result = await w.json('result.json')
    assert.equal(result.posted, null)
    assert.match(String(result.error), /^consolidationFailed: /)
    assert.equal(await handed(w), false)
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
  const quiet: Behavior = { exitAfterMs: 9 * minute, grows: false, files: { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) } }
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
    assert.equal(await handed(w), false)
    const result = await w.json('result.json')
    assert.equal(result.posted, null)
    assert.match(String(result.error), /^consolidationFailed: it failed \(its process group was still there 30 seconds after SIGKILL\)$/)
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
  const quiet: Behavior = { exitAfterMs: 6 * minute, grows: false, files: { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) } }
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

test('a status check asks whether the conductor is ending before it spawns, and hands itself to the conductor to be awaited on its way out', async () => {
  const quiet: Behavior = { exitAfterMs: 7 * minute, grows: false, files: { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) } }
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
  const quiet: Behavior = { exitAfterMs: 7 * minute, grows: false, files: { 'draft.md': draftText([]), 'result.json': reviewResult({ findings: [] }) } }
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
const quietReviewer: Behavior = { exitAfterMs: 9 * minute, grows: false, files: { 'draft.md': draftText([]), 'result.json': resultOf([]) } }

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
