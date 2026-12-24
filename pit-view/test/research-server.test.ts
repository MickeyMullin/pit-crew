// test/research-server.test.ts
// research on register lines on a started server, with a fake runner and an invented Dispatch (section 16 of DESIGN.md, Research on register lines): Run research now spawns research-items in the clone with the API's address and its run folder; the run reads the open lines from GET /api/register, and when it ends Pit View posts its batch once, under the actor research-items, so every line it researched carries its verdict and evidence in the register, on the Inbox, and on its work item. A second start while one runs, a missing clone, and a command not installed are refused; a batch that would add a line or give another verdict is refused whole; the schedule starts one run a day inside its hours; and a run the last server left running is settled once its result is there. Every name, line, and link is invented
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { RegisterLine } from '../src/intake.ts'
import { openIntake } from '../src/intake.ts'
import { createResearch } from '../src/research.ts'
import type { ResearchRun, ResearchView } from '../src/research.ts'
import type { InboxAnswer } from '../src/triage.ts'
import type { PromoteResult } from '../src/triage.ts'
import type { WorkItemDetail } from '../src/work.ts'
import { openWorkStore } from '../src/workstore.ts'
import { systemFs } from '../src/launcher.ts'
import { minute } from '../src/time.ts'
import { ask, startPlain } from './api-world.ts'
import type { Answer } from './api-world.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject } from './dispatch-world.ts'
import { fakeLaunch, fakeTime, tempDir } from './helpers.ts'
import type { FakeLaunch } from './helpers.ts'
import { scenario } from './fixtures/scenario.ts'

const work = { dispatchUrl: fakeDispatchUrl, project: fakeProject }
// the scenario's clock is Monday 10:05 in New York, inside these hours
const hours = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '10:00', to: '12:00' }

const start = async ({ config = {}, launch = fakeLaunch() }: { config?: Record<string, unknown>, launch?: FakeLaunch } = {}) => {
  const world = fakeDispatch()
  const started = await startPlain({ config: { work, cloneDir: '~/clone', ...config }, extra: { dispatch: { fetch: world.fetch, socket: null }, launch: launch.deps } })
  await mkdir(join(started.home, 'clone'), { recursive: true })
  return { ...started, launch, world }
}

type Server = Awaited<ReturnType<typeof start>>['server']
const page = (server: Server): Record<string, string> => ({ 'X-Pit-View-Token': server.token, Origin: server.url })
const body = <T>(answer: Answer): T => JSON.parse(answer.body) as T

const meeting = {
  schema: 'pit-view/intake@1',
  source: { kind: 'meeting', id: 'invented-standup-1', title: 'Invented standup', url: 'https://notes.example.test/standup-1' },
  items: [
    { key: 'invented-standup-1/1', text: 'Add the invented export button', tickets: ['INV-12'] },
    { key: 'invented-standup-1/2', text: 'Explain why the invented report shows two totals' },
    { key: 'invented-standup-1/3', text: 'Rename the invented settings tab' },
    { key: 'invented-standup-1/4', text: 'A line dismissed before the run' },
  ],
}

const verdicts: Record<number, [string, string]> = {
  1: ['Done', 'Merged in invented PR #31; src/invented/export.ts:40 adds the button'],
  2: ['Not code', 'The totals differ because one counts invented drafts; src/invented/report.ts:12. A draft reply: the second total includes drafts.'],
  3: ['Not started', 'No branch, PR, or commit on origin/main names the settings tab'],
}

const researchBatch = (numbers: readonly number[], over: (number: number) => Record<string, unknown> = () => ({})): Record<string, unknown> => ({
  schema: 'pit-view/intake@1',
  source: { kind: 'research', id: 'research-2026-10-26-1005', title: 'Research 2026-10-26', date: '2026-10-26' },
  items: numbers.map((number) => ({ key: `research/${number}`, number, verdict: verdicts[number]![0], evidence: verdicts[number]![1], ...over(number) })),
})

const resultOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ schema: 'pit-crew/research-result@1', command: 'research-items', status: 'done', batch: 'batch.json', researched: 3, left: 0, summary: 'Three invented lines researched.', error: null, ...over })

const register = async (server: Server): Promise<RegisterLine[]> => body<{ lines: RegisterLine[] }>(await ask(server.port, 'GET', '/api/register')).lines

test('a research run over invented lines reads them from the API and posts one batch with a verdict and evidence for each, shown on the Inbox and on the work item', async () => {
  const { server, launch, home, cleanup } = await start()
  try {
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', page(server), JSON.stringify(meeting))).status, 201)
    assert.equal((await ask(server.port, 'PATCH', '/api/register/4', page(server), JSON.stringify({ dismissed: true, why: 'invented: not ours' }))).status, 200)
    // line 1 is on a work item, so its verdict shows there rather than in the Inbox
    await server.work?.refresh()
    const promoted = await ask(server.port, 'POST', '/api/register/1/promote', page(server), '{}')
    assert.equal(promoted.status, 201, promoted.body)
    const item = body<PromoteResult>(promoted).item

    const before = body<ResearchView>(await ask(server.port, 'GET', '/api/research'))
    assert.deepEqual([before.settings, before.next, before.blocked, before.runs], [null, null, null, []])

    const answer = await ask(server.port, 'POST', '/api/research/runs', page(server))
    assert.equal(answer.status, 201, answer.body)
    const run = body<ResearchRun>(answer)
    assert.deepEqual([run.status, run.origin, run.actor, run.runner, run.model, run.lines], ['running', 'manual', 'pit-view', 'claude', 'sonnet', 3])
    assert.equal(run.dir, `~/.local/state/pit-view/research/${run.id}`)
    // one at a time
    const second = await ask(server.port, 'POST', '/api/research/runs', page(server))
    assert.deepEqual([second.status, body<{ error: string }>(second).error], [409, `research run ${run.id} is already running`])
    assert.equal(launch.children.length, 1)

    const child = launch.children[0]!
    const runDir = join(home, '.local', 'state', 'pit-view', 'research', String(run.id))
    assert.equal(child.request.command, 'claude')
    assert.equal(child.request.cwd, join(home, 'clone'))
    assert.deepEqual(child.writes, [`/research-items --api=${server.url} --emit-json=${runDir}`])
    assert.equal(child.stdinEnded, true)
    assert.equal(child.runDir, runDir)
    // the child gets the few variables every run's child gets, and no key
    assert.equal(child.request.env.ANTHROPIC_API_KEY, undefined)
    assert.equal(child.request.env.HOME, home)
    assert.equal(child.request.env.GIT_CONFIG_VALUE_2, '/dev/null')

    // what the command reads: the open lines, not the dismissed one
    const open = body<{ lines: RegisterLine[] }>(await ask(server.port, 'GET', '/api/register?status=open&dismissed=false')).lines
    assert.deepEqual(open.map((line) => line.number), [1, 2, 3])
    await writeFile(join(runDir, 'batch.json'), JSON.stringify(researchBatch(open.map((line) => line.number))))
    await child.result(resultOf())
    child.exit(0)
    const ended = await server.research!.settled(run.id)
    assert.equal(ended.status, 'done', ended.note ?? '')
    assert.deepEqual([ended.researched, ended.left, ended.verdicts, ended.summary, ended.note], [3, 0, 3, 'Three invented lines researched.', null])

    // one batch, from research-items, with a verdict and evidence for each line
    const batches = body<{ batches: { id: number, sourceKind: string, actor: string, items: number }[] }>(await ask(server.port, 'GET', '/api/intake/batches')).batches
    assert.deepEqual(batches.filter((batch) => batch.sourceKind === 'research').map((batch) => [batch.id, batch.actor, batch.items]), [[ended.batch, 'research-items', 3]])
    const lines = await register(server)
    for (const number of [1, 2, 3]) {
      const line = lines.find((each) => each.number === number)!
      assert.deepEqual([line.verdict, line.evidence, line.sourceKind, line.key], [...verdicts[number]!, 'meeting', `invented-standup-1/${number}`], `line ${number}`)
    }
    assert.deepEqual([lines.find((each) => each.number === 4)?.verdict], [null])
    // the Inbox shows the waiting lines' verdicts, and the work item its line's
    const inbox = body<InboxAnswer>(await ask(server.port, 'GET', '/api/inbox'))
    assert.deepEqual(inbox.batches.flatMap((batch) => batch.lines).map((line) => [line.number, line.verdict]), [[2, 'Not code'], [3, 'Not started']])
    const detail = body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${item.id}`))
    assert.deepEqual(detail.registerLines?.map((line) => [line.number, line.verdict, line.evidence]), [[1, ...verdicts[1]!]])

    // the source changes what it states after the run: its words show as its own, and the verdicts keep the evidence they rest on
    const changed = { ...meeting, source: { ...meeting.source, id: 'invented-standup-1-changed' }, items: [1, 2].map((number) => ({ key: `invented-standup-1/${number}`, verdict: null, evidence: `Invented source words ${number}` })) }
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', page(server), JSON.stringify(changed))).status, 201)
    const inboxAfter = body<InboxAnswer>(await ask(server.port, 'GET', '/api/inbox')).batches.flatMap((batch) => batch.lines).find((line) => line.number === 2)
    assert.deepEqual([inboxAfter?.verdict, inboxAfter?.evidence, inboxAfter?.statedVerdict, inboxAfter?.statedEvidence], [...verdicts[2]!, null, 'Invented source words 2'])
    const detailAfter = body<WorkItemDetail>(await ask(server.port, 'GET', `/api/work/${item.id}`))
    assert.deepEqual(detailAfter.registerLines?.map((line) => [line.number, line.verdict, line.evidence, line.statedVerdict, line.statedEvidence]), [[1, ...verdicts[1]!, null, 'Invented source words 1']])

    const view = body<ResearchView>(await ask(server.port, 'GET', '/api/research'))
    assert.deepEqual(view.will, { runner: 'claude', model: 'sonnet', openLines: 3, linesPerRun: 40, stopAfterMinutes: 60 })
    assert.deepEqual([view.running, view.runs.map((each) => [each.id, each.status, each.batch])], [null, [[run.id, 'done', ended.batch]]])
  } finally {
    await cleanup()
  }
})

test('a batch that would add a line or give another verdict is refused whole, a run with no result fails, and nothing reaches the register', async () => {
  const { server, launch, cleanup } = await start()
  try {
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', page(server), JSON.stringify(meeting))).status, 201)
    const cases: [Record<string, unknown> | null, Record<string, unknown> | null, RegExp][] = [
      [researchBatch([1, 2], (number) => number === 2 ? { verdict: 'Finished' } : {}), resultOf({ researched: 2 }), /^badBatch: items\[1\]\.verdict must be one of/],
      [{ ...researchBatch([1]), items: [{ key: 'research/new', number: 99, verdict: 'Done', evidence: 'invented' }] }, resultOf({ researched: 1 }), /^badBatch: items\[0\] names line 99, which is not on file/],
      [{ ...researchBatch([1]), items: [{ key: 'research/1', number: 1, verdict: 'Done', evidence: 'invented', text: 'rewritten' }] }, resultOf({ researched: 1 }), /^badBatch: items\[0\] has "text"/],
      [null, null, /^noResult: it ended \(exit 1\) without writing result\.json$/],
      [{ ...researchBatch([1]), items: [{ key: 'research/1', number: 1, verdict: 'Finished', evidence: 'invented' }] }, null, /^noResult: it ended \(exit 1\) without writing result\.json; its batch\.json was not posted: items\[0\]\.verdict must be one of/],
      [null, resultOf(), /^badBatch: result\.json names batch\.json, which is not there/],
      [null, resultOf({ status: 'failed', batch: null, researched: 0, error: 'the API could not be read' }), /^the API could not be read$/],
    ]
    for (const [index, [batch, result, why]] of cases.entries()) {
      const answer = await ask(server.port, 'POST', '/api/research/runs', page(server))
      assert.equal(answer.status, 201, answer.body)
      const run = body<ResearchRun>(answer)
      const child = launch.children[index]!
      if (batch !== null) await writeFile(join(child.runDir, 'batch.json'), JSON.stringify(batch))
      if (result !== null) await child.result(result)
      child.exit(result === null ? 1 : 0)
      const ended = await server.research!.settled(run.id)
      assert.equal(ended.status, 'failed')
      assert.match(ended.note ?? '', why, `case ${index}`)
    }
    assert.ok((await register(server)).every((line) => line.verdict === null && line.evidence === null))
    const batches = body<{ batches: { sourceKind: string }[] }>(await ask(server.port, 'GET', '/api/intake/batches')).batches
    assert.deepEqual(batches.map((batch) => batch.sourceKind), ['meeting'])
  } finally {
    await cleanup()
  }
})

test('the lines a run takes come from GET /api/research/lines, the unresearched first; a run stopped before its result, or while writing it, still has the verdicts its batch.json held posted, and those lines go to the back', async () => {
  const { server, launch, cleanup } = await start()
  try {
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', page(server), JSON.stringify(meeting))).status, 201)
    type Queue = { lines: RegisterLine[], left: number }
    const queue = async (): Promise<number[]> => body<Queue>(await ask(server.port, 'GET', '/api/research/lines')).lines.map((line) => line.number)
    assert.deepEqual(await queue(), [4, 3, 2, 1])
    const answer = await ask(server.port, 'POST', '/api/research/runs', page(server))
    const run = body<ResearchRun>(answer)
    const child = launch.children[0]!
    // the run finished two lines and was stopped on the third, so it wrote no result
    await writeFile(join(child.runDir, 'batch.json'), JSON.stringify(researchBatch([3, 2])))
    child.exit(null, 'SIGTERM')
    const ended = await server.research!.settled(run.id)
    assert.deepEqual([ended.status, ended.verdicts, ended.researched], ['failed', 2, 2])
    assert.ok(ended.batch !== null)
    assert.equal(ended.note, `noResult: it ended (signal SIGTERM) without writing result.json; the 2 verdicts its batch.json held were posted as batch ${String(ended.batch)}`)
    const lines = await register(server)
    assert.deepEqual(lines.filter((line) => line.verdict !== null).map((line) => [line.number, line.verdict]), [[2, verdicts[2]![0]], [3, verdicts[3]![0]]])
    // the lines just researched go to the back
    assert.deepEqual(await queue(), [4, 1, 3, 2])

    // a run stopped while it wrote result.json, which is cut short, still has its batch posted
    const second = body<ResearchRun>(await ask(server.port, 'POST', '/api/research/runs', page(server)))
    const cut = launch.children[1]!
    await writeFile(join(cut.runDir, 'batch.json'), JSON.stringify(researchBatch([1, 3])))
    await cut.result(JSON.stringify(resultOf({ researched: 2 })).slice(0, 40))
    cut.exit(null, 'SIGTERM')
    const stopped = await server.research!.settled(second.id)
    assert.deepEqual([stopped.status, stopped.verdicts], ['failed', 2])
    assert.match(stopped.note ?? '', new RegExp(`^badResult: .*; the 2 verdicts its batch\\.json held were posted as batch ${String(stopped.batch)}$`))
    assert.deepEqual((await register(server)).filter((line) => line.verdict !== null).map((line) => line.number), [1, 2, 3])
  } finally {
    await cleanup()
  }
})

test('with no open line no session starts; a start needs the clone and an installed command, and the page\'s token and Origin', async () => {
  const launch = fakeLaunch()
  let missing = new Set<string>()
  launch.deps.missingCommands = () => missing
  const { server, cleanup } = await start({ launch })
  try {
    const empty = await ask(server.port, 'POST', '/api/research/runs', page(server))
    assert.equal(empty.status, 201)
    assert.deepEqual([body<ResearchRun>(empty).status, body<ResearchRun>(empty).lines, body<ResearchRun>(empty).summary], ['done', 0, 'No open register line to research.'])
    assert.equal(launch.children.length, 0)

    missing = new Set(['research-items'])
    const refused = await ask(server.port, 'POST', '/api/research/runs', page(server))
    assert.equal(refused.status, 409)
    assert.match(body<{ error: string }>(refused).error, /the Claude command \/research-items is not installed: ~\/\.claude\/commands\/research-items\.md is missing/)
    assert.match(body<ResearchView>(await ask(server.port, 'GET', '/api/research')).blocked ?? '', /research-items is not installed/)
    missing = new Set()

    assert.equal((await ask(server.port, 'POST', '/api/research/runs', {})).status, 403)
    assert.equal((await ask(server.port, 'POST', '/api/research/runs', { Origin: server.url })).status, 403)
    assert.equal(launch.children.length, 0)
  } finally {
    await cleanup()
  }
  const unset = await startPlain({ config: { work } })
  try {
    const refused = await ask(unset.server.port, 'POST', '/api/research/runs', page(unset.server))
    assert.deepEqual([refused.status, body<{ error: string }>(refused).error], [409, `set cloneDir in the config to your local clone of ${scenario.repo} before starting a research run`])
  } finally {
    await unset.cleanup()
  }
})

test('the schedule starts one run a day inside its hours, on the runner it names, and none while one runs or once the day has had one', async () => {
  const { server, launch, cleanup } = await start({ config: { research: { enabled: true, hours, runner: 'codex' } } })
  try {
    assert.equal((await ask(server.port, 'POST', '/api/intake/batches', page(server), JSON.stringify(meeting))).status, 201)
    const view = body<ResearchView>(await ask(server.port, 'GET', '/api/research'))
    assert.deepEqual([view.will.runner, view.will.model], ['codex', null])
    assert.deepEqual([view.settings, view.next], [{ enabled: true, hours, runner: 'codex' }, new Date(Date.parse(scenario.now)).toISOString()])
    await server.research!.tick()
    assert.equal(launch.children.length, 1)
    const child = launch.children[0]!
    assert.equal(child.request.command, 'codex')
    assert.match(child.request.args.at(-1) ?? '', /^\$research-items --api=http:\/\/127\.0\.0\.1:\d+ --emit-json=/)
    const [run] = body<ResearchView>(await ask(server.port, 'GET', '/api/research')).runs
    assert.deepEqual([run?.origin, run?.actor, run?.runner, run?.sessionId], ['auto', 'pit-view', 'codex', null])
    await server.research!.tick()
    assert.equal(launch.children.length, 1)
    await child.result(resultOf({ batch: null, researched: 0, summary: 'Nothing found to research.' }))
    child.exit(0)
    await server.research!.settled(run!.id)
    await server.research!.tick()
    assert.equal(launch.children.length, 1)
    // the next start is tomorrow's opening
    assert.equal(body<ResearchView>(await ask(server.port, 'GET', '/api/research')).next, '2026-10-27T14:00:00.000Z')
  } finally {
    await cleanup()
  }
})

test('a run the last server left running is settled from its folder once its result is there, and its batch posted then; the timer is armed only while there is a run to look for or the schedule is on', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const time = fakeTime()
    const launch = fakeLaunch()
    const store = openWorkStore({ stateDir: join(dir, 'state') })
    const intake = openIntake({ db: store.db, clock: time.clock, timeZone: 'America/New_York' })
    intake.importBatch(meeting, 'tester')
    await mkdir(join(dir, 'clone'))
    const config = () => ({ repo: scenario.repo, cloneDir: join(dir, 'clone'), agent: { runner: 'claude' as const, claudeModel: 'sonnet' } }) as unknown as ReturnType<Parameters<typeof createResearch>[0]['config']>
    const deps = { db: store.db, intake, spawn: launch.deps.spawn, kill: launch.deps.kill, procs: launch.deps.procs, readOwn: systemFs.readOwn, isDir: () => true, clock: time.clock, timers: time.timers, timeZone: scenario.timeZone, home: dir, stateDir: join(dir, 'state'), env: {}, config, apiUrl: () => 'http://127.0.0.1:1', log: () => {} }
    const first = createResearch(deps)
    assert.equal(time.pending(), 0, 'with the schedule off and no run left running, no timer is armed')
    const run = await first.start('manual', 'tester')
    await first.close()
    // the child ends after the server that started it is gone, and leaves its files
    const child = launch.children[0]!
    await writeFile(join(child.runDir, 'batch.json'), JSON.stringify(researchBatch([2])))
    await child.result(resultOf({ researched: 1, left: 2 }))
    child.exit(0)
    // the exit clears the run's time limit a turn later
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(intake.register({}).lines.find((line) => line.number === 2)?.verdict, null)

    const second = createResearch(deps)
    assert.equal(time.pending(), 1, 'the timer looks for the run left running')
    assert.match(second.view().blocked ?? '', new RegExp(`research run ${run.id} is already running`))
    await second.tick()
    const ended = await second.settled(run.id)
    assert.deepEqual([ended.status, ended.verdicts, ended.left], ['done', 1, 2])
    assert.equal(intake.register({}).lines.find((line) => line.number === 2)?.verdict, 'Not code')
    await second.close()

    // a save that turns the schedule on arms the timer, once
    let research: unknown = undefined
    const third = createResearch({ ...deps, config: () => ({ ...config(), research }) as ReturnType<typeof config> })
    assert.equal(time.pending(), 0)
    research = { enabled: true, hours }
    third.configChanged()
    third.configChanged()
    assert.equal(time.pending(), 1)
    await third.close()
    assert.equal(time.pending(), 0)
    store.close()
  } finally {
    await cleanup()
  }
})

test('a run the last server left running past its hour is stopped while its pid is still its own, SIGTERM then SIGKILL, and only then settled; a pid another process now holds, or one that cannot be told apart, is never signaled', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const time = fakeTime()
    const launch = fakeLaunch()
    const store = openWorkStore({ stateDir: join(dir, 'state') })
    const intake = openIntake({ db: store.db, clock: time.clock, timeZone: 'America/New_York' })
    intake.importBatch(meeting, 'tester')
    await mkdir(join(dir, 'clone'))
    const config = () => ({ repo: scenario.repo, cloneDir: join(dir, 'clone'), agent: { runner: 'claude' as const, claudeModel: 'sonnet' } }) as unknown as ReturnType<Parameters<typeof createResearch>[0]['config']>
    // the timer never fires on its own here, so each look is the test's
    const deps = { db: store.db, intake, spawn: launch.deps.spawn, kill: launch.deps.kill, procs: launch.deps.procs, readOwn: systemFs.readOwn, isDir: () => true, clock: time.clock, timers: time.timers, timeZone: scenario.timeZone, home: dir, stateDir: join(dir, 'state'), env: {}, config, apiUrl: () => 'http://127.0.0.1:1', log: () => {}, tickMs: 24 * 60 * minute }
    const startLeft = async (): Promise<{ run: ResearchRun, pid: number }> => {
      const first = createResearch(deps)
      const run = await first.start('manual', 'tester')
      await first.close()
      const child = launch.children.at(-1)!
      assert.equal(store.db.prepare('SELECT pid_started_at FROM research_runs WHERE id = ?').get(run.id)?.pid_started_at, `start-${child.pid}`)
      return { run, pid: child.pid }
    }

    // a runner that leaves on SIGTERM
    const one = await startLeft()
    const later = createResearch(deps)
    time.advance(30 * minute)
    await later.tick()
    assert.equal(launch.kills.length, 0, 'inside its hour nothing is signaled')
    time.advance(31 * minute)
    await later.tick()
    assert.deepEqual(launch.kills, [{ pid: -one.pid, signal: 'SIGTERM' }])
    assert.equal(store.db.prepare('SELECT status FROM research_runs WHERE id = ?').get(one.run.id)?.status, 'running', 'the slot is held until the process is gone')
    await later.tick()
    const stopped = await later.settled(one.run.id)
    assert.deepEqual([stopped.status, stopped.note?.split(':')[0]], ['failed', 'timedOut'])
    await later.close()

    // a runner that ignores SIGTERM is sent SIGKILL once the grace is over
    launch.kills.length = 0
    const two = await startLeft()
    launch.ignoreTerm.add(two.pid)
    const again = createResearch(deps)
    time.advance(61 * minute)
    await again.tick()
    await again.tick()
    assert.deepEqual(launch.kills, [{ pid: -two.pid, signal: 'SIGTERM' }])
    time.advance(11_000)
    await again.tick()
    assert.deepEqual(launch.kills, [{ pid: -two.pid, signal: 'SIGTERM' }, { pid: -two.pid, signal: 'SIGKILL' }])
    assert.equal((await again.settled(two.run.id)).status, 'failed')
    await again.close()

    // a pid another process now holds is left alone, and the run is settled at its time
    launch.kills.length = 0
    const three = await startLeft()
    launch.startTimes.set(three.pid, 'another process')
    const third = createResearch(deps)
    time.advance(61 * minute)
    await third.tick()
    assert.deepEqual(launch.kills, [])
    assert.equal((await third.settled(three.run.id)).status, 'failed')
    await third.close()

    // a live pid whose start time cannot be read is never signaled, and holds the run one more hour
    const four = await startLeft()
    launch.startTimeFailure = 'empty'
    const fourth = createResearch(deps)
    time.advance(61 * minute)
    await fourth.tick()
    assert.equal(store.db.prepare('SELECT status FROM research_runs WHERE id = ?').get(four.run.id)?.status, 'running')
    time.advance(60 * minute)
    await fourth.tick()
    assert.deepEqual(launch.kills, [])
    assert.equal((await fourth.settled(four.run.id)).status, 'failed')
    await fourth.close()
    store.close()
  } finally {
    await cleanup()
  }
})
