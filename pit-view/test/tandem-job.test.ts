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
import type { ChildLaunch, TandemPlan } from '../src/tandem.ts'
import type { Child, ChildExit } from '../src/conductor.ts'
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

const world = async (behave: (launch: ChildLaunch) => Behavior, reviewers = 2, patch: Partial<TandemPlan> = {}) => {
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
  const fs = systemTandemFs
  const plan = planFor(runDir, reportFile, reviewers, patch)
  const deps = {
    clock: time.clock,
    timers: time.timers,
    fs,
    // the pinned commit holds these two files, each of 60 lines that say which line they are
    textAt: async (path: string): Promise<string | null> => ['src/retry.ts', 'src/config.ts'].includes(path) ? Array.from({ length: 60 }, (_, index) => `const line${index + 1} = ${index + 1}`).join('\n') : null,
    log: (line: string) => {
      logged.push(line)
    },
    cpuTime: async (pid: number): Promise<number | null> => {
      const group = groups.get(pid)
      if (group === undefined) return null
      group.reads += 1
      if (group.behavior.cpu === 'rising') group.seconds += 1
      return group.seconds
    },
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
  // moves the clock in wake-sized steps until the job ends, each step after a short real wait so the job's file reads and writes have finished; a job still running after an hour of the fake clock fails the test
  const settle = async <T>(done: Promise<T>): Promise<T> => {
    let settled = false
    const watched = done.finally(() => {
      settled = true
    })
    for (let gone = 0; gone <= 60 * minute && !settled; gone += 30_000) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 2))
      if (!settled) time.advance(30_000)
    }
    if (!settled) throw new Error('the job was still running after an hour')
    return watched
  }
  const json = async (name: string): Promise<Record<string, unknown>> => JSON.parse(await readFile(join(runDir, name), 'utf8')) as Record<string, unknown>
  const events = async (): Promise<{ step: string, state: string, note: string | null }[]> => (await readFile(join(runDir, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  return { plan, deps, spawned, logged, groups, settle, json, events, runDir, reportFile, cleanup }
}

const finalReport = '## Summary\n\n- **P2**\n  - Timeout is not configurable (src/config.ts)\n\n## Findings\n\n**[P2] Timeout is not configurable**\n'

const record = (findings: unknown[]): string => JSON.stringify({ schema: 'pit-view/consolidation@1', findings })

// a healthy run: each reviewer writes a draft in four minutes, and the consolidator writes the report, its record, and its result
const healthy = (overrides: Partial<Record<string, Behavior>> = {}, consolidation = record([]), consolidated = reviewResult({})) => (child: ChildLaunch): Behavior => {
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

test('a report that repeats the record in other words, or uses the word degraded, is refused before the post phase and ends reportRefused, a run told not to post included', async () => {
  const paraphrased = `${finalReport}\nThe backoff at src/retry.ts:42 waits first, so the retry finding was dropped.\n`
  for (const [report, posting] of [[paraphrased, true], [`${finalReport}\nThis review is degraded.\n`, true], [paraphrased, false]] as const) {
    const w = await world((child) => child.role === 'consolidator' ? { exitAfterMs: minute, grows: true, files: { '@report': report, 'result.json': reviewResult({}), 'consolidation.json': twoDropped(true) } } : healthy({ 'Reviewer 2': reviewer2Raises })(child), 2, { posting })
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
