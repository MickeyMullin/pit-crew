// test/ui-stackdrawer.test.ts
// the drawer of a layer another PR's stack review covers (section 8 of DESIGN.md, Drawer, A stack review from another PR): the real public/drawer.ts on the fake document, over rows from the real agentCell and stackRunCover, and the pure builders it draws from. A small stand-in for the server holds the runs of each PR and answers the drawer's reads and its Stop
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { AgentCell } from '../public/agent.ts'
import { createDrawer } from '../public/drawer.ts'
import { cellFromRun, cellOfRun, confirmHolds, drawerModel, followedCell, followedOf, nextActions, rereadElsewhere, rereadOffer, retryOffer } from '../public/drawerview.ts'
import type { Loadable } from '../public/drawerview.ts'
import { createReportPanel } from '../public/reportpanel.ts'
import { mountSlideOuts } from '../public/slideout.ts'
import type { Run } from '../src/cache.ts'
import { defaultConfig } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell, runView, stackRunCover, stackRunHead } from '../src/launcher.ts'
import type { RunResultJson, RunView } from '../src/launcher.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { scenario } from './fixtures/scenario.ts'
import { openPage1, openPage2, reviewResult } from './helpers.ts'

const config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }
const stack = [110, 111, 112]

const resumeOf = (id: number): string => `cd ~/dev/orbit && claude --resume sess-${id}`

const runRow = (id: number, number: number, command: string, patch: Partial<Run> = {}): Run => ({
  extraInstructions: null, models: null, sessionStart: null, jumped: false, postForm: null, postHead: null, markCleared: null,
  id, repo: scenario.repo, number, command, args: [String(number)], label: command === 'review-stack' ? 'Review stack' : 'Review', runner: 'claude',
  cwd: '~/dev/orbit', dir: `~/runs/${id}`, sessionId: `sess-${id}`, pid: 4001, pidStartedAt: 'start-4001',
  startedAt: '2026-10-26T14:00:00Z', lastStepAt: null, step: null, stepState: null, steps: null, finishedAt: null, status: 'running',
  result: null, note: null, costUsd: null, resume: resumeOf(id), resolvedByHand: false, firstNote: null, reportHash: null, postAttemptedAt: null, origin: 'manual', tick: null, reason: null, queuedAt: null, posting: false, worktree: null, headOid: null, ...patch,
})

const waiting = (): Partial<Run> => ({
  status: 'needsInput', finishedAt: '2026-10-26T14:20:00Z',
  result: reviewResult({
    command: 'review-stack', status: 'needsInput', target: { repo: scenario.repo, stack, top: 112 }, reviewed: { kind: 'commit', sha: 'ec2fcbc878788359a31d8a16f3976e20f0f729cb' }, verdict: 'clean', findings: [], posted: null,
    notPostedReason: 'awaitingAnswer', report: '~/agents/output/STACK-112.md', question: 'Post this report on the top layer?',
  }) as unknown as RunResultJson,
})
const stopped: Partial<Run> = { status: 'stopped', finishedAt: '2026-10-26T14:21:00Z' }
const ownDone = (): Partial<Run> => ({ status: 'done', finishedAt: '2026-10-26T13:00:00Z', sessionStart: { mode: 'fresh', reason: 'an invented reason', fromRun: null } })

type World = {
  runs: Run[]
  // PRs that left the open tables
  gone: Set<number>
  set: (id: number, patch: Partial<Run>) => void
  add: (run: Run) => void
  row: (number: number) => OpenRow | undefined
  cell: (number: number) => AgentCell
  list: (number: number) => Loadable<RunView>
}

const world = async (runs: Run[]): Promise<World> => {
  const prs: RawOpenPr[] = [await openPage1(), await openPage2()].flatMap((page) => page.data.repository?.pullRequests.nodes ?? [])
  const of = (number: number): Run[] => w.runs.filter((run) => run.number === number).sort((a, b) => b.id - a.id)
  const w: World = {
    runs,
    gone: new Set(),
    set: (id, patch) => { w.runs = w.runs.map((run) => run.id === id ? { ...run, ...patch } : run) },
    add: (run) => { w.runs = [...w.runs, run] },
    row: (number) => {
      const open = prs.filter((pr) => !w.gone.has(pr.number))
      const pr = open.find((entry) => entry.number === number)
      if (pr === undefined) return undefined
      const latest = [...new Set(w.runs.map((run) => run.number))].map((entry) => of(entry)[0]!)
      const cover = stackRunCover(latest, open).get(number)
      const agent = agentCell(pr, config, of(number)[0], undefined, null, null, cover, of(number), undefined, undefined, undefined, undefined, cover === undefined ? null : stackRunHead(cover, open))
      return { number, url: `https://github.com/${scenario.repo}/pull/${number}`, title: pr.title, author: { login: 'alex-mendez', alias: 'Alex' }, headRef: pr.headRefName, baseRef: pr.baseRefName, headOid: pr.headRefOid, headSha: pr.headRefOid, section: 'others', issues: [], merge: { state: 'draft' }, agent } as unknown as OpenRow
    },
    cell: (number) => w.row(number)!.agent!,
    list: (number) => ({ state: 'ready', items: of(number).map(runView) }),
  }
  return w
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

type Stage = {
  w: World
  drawer: ReturnType<typeof createDrawer>
  said: string[]
  // the reads and writes the drawer sent, in order
  calls: string[]
  // answers a request in place of the world, or null to let the world answer
  answer: { by: (method: string, url: string) => Promise<Response> | Response | null }
  key: (name: string) => FakeElement | null
  text: () => string
  // the page's own patch: the drawer reads the rows as they are now
  patch: () => Promise<void>
  // the drawer's own timers, 3 seconds on
  tick: () => Promise<void>
  open: (number: number) => Promise<void>
}

const withDrawer = async (t: TestContext, runs: Run[], check: (stage: Stage) => Promise<void>): Promise<void> => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const w = await world(runs)
  const calls: string[] = []
  const answer: Stage['answer'] = { by: () => null }
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    calls.push(`${method} ${url}`)
    const given = answer.by(method, url)
    if (given !== null) return given
    const listed = /^\/api\/prs\/(\d+)\/runs$/.exec(url)
    if (method === 'GET' && listed !== null) {
      const list = w.list(Number(listed[1]))
      return json(200, list.state === 'ready' ? list.items : [])
    }
    return json(200, method === 'POST' ? {} : [])
  }) as typeof fetch)
  const saved = ['MutationObserver', 'getComputedStyle'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  try {
    Object.defineProperty(globalThis, 'MutationObserver', { value: class { observe(): void {} }, configurable: true })
    Object.defineProperty(globalThis, 'getComputedStyle', { value: () => ({ colorScheme: 'light', color: 'ink', getPropertyValue: () => 'x' }), configurable: true })
    const doc = fake.document
    const root = (id: string): HTMLElement => {
      const element = doc.createElement('aside')
      element.setAttribute('id', id)
      element.hidden = true
      doc.body.append(element)
      return element as unknown as HTMLElement
    }
    const said: string[] = []
    const say = (text: string): void => void said.push(text)
    const nowMs = (): number => Date.parse('2026-10-26T14:30:00Z')
    const reports = createReportPanel({ root: root('report-panel'), nowMs, say })
    const drawer = createDrawer({ root: root('drawer'), token: 't', nowMs, rowOf: w.row, repo: () => scenario.repo, viewer: () => scenario.viewer, say, reports, sweepLink: () => null, openSweep: () => undefined })
    mountSlideOuts(doc as unknown as Document)
    const element = doc.getElementById('drawer') as FakeElement
    await check({
      w, drawer, said, calls, answer,
      key: (name) => element.querySelector(`[data-focus-key="${name}"]`),
      text: () => element.textContent,
      patch: async () => { drawer.update(); await settle() },
      tick: async () => { t.mock.timers.tick(3_000); await settle() },
      open: async (number) => { drawer.open(number, { key: `agent-open:${number}`, number }); await settle() },
    })
    drawer.close()
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[name]
      else Object.defineProperty(globalThis, name, descriptor)
    }
    fake.restore()
    t.mock.timers.reset()
  }
}

const command = (stage: Stage): string | null => stage.key('copy-resume')?.parentNode?.querySelector('code')?.textContent ?? null
const stopAndOpen = async (stage: Stage): Promise<void> => {
  press(stage.key('stop-open')!)
  press(stage.key('confirm-go')!)
  await settle()
}
const reviewReads = (stage: Stage): number => stage.calls.filter((call) => call === 'GET /api/prs/110/runs').length

test('Stop and open on a covered layer ends on the stack review\'s resume command, never the layer\'s own older run\'s', async (t) => {
  await withDrawer(t, [runRow(5, 111, 'review-pr', ownDone()), runRow(9, 110, 'review-stack')], async (stage) => {
    await stage.open(111)
    await stopAndOpen(stage)
    assert.ok(stage.calls.includes('POST /api/runs/9/stop'))
    assert.match(stage.text(), /Stopping the run\. Its resume command appears here when it has stopped\./)
    // the review ends: the layer's cell goes back to its own finished run, and the drawer stays on the review
    stage.w.set(9, stopped)
    assert.equal(stage.w.cell(111).runId, 5)
    await stage.patch()
    assert.equal(command(stage), resumeOf(9))
    assert.match(stage.text(), /Stack review from #110 · Stopped/)
    assert.doesNotMatch(stage.text(), /an invented reason.*Previous runs/, 'the layer\'s own session line is not on the review\'s card')
    assert.deepEqual(stage.said, ['#111: run stopped. The resume command is ready to copy.'])
    assert.equal((globalThis.document.activeElement as unknown as FakeElement).getAttribute('data-focus-key'), 'copy-resume')
    assert.ok(!stage.text().includes(resumeOf(5)))
    // the start buttons stay the layer's own, and it is read no more
    assert.ok(stage.key('start:default') !== null)
    const reads = reviewReads(stage)
    await stage.tick()
    assert.equal(reviewReads(stage), reads)
    // opened again, the drawer shows what the table shows
    await stage.open(111)
    assert.equal(command(stage), resumeOf(5))
  })
})

test('Stop and open holds in every order the answer, the patch, and the read can land, and through a read that fails', async (t) => {
  await t.test('the patch before the answer', async (t) => {
    await withDrawer(t, [runRow(5, 111, 'review-pr', ownDone()), runRow(9, 110, 'review-stack')], async (stage) => {
      let release = (): void => undefined
      stage.answer.by = (method) => method === 'POST' ? new Promise((resolve) => { release = () => resolve(json(200, {})) }) : null
      await stage.open(111)
      await stopAndOpen(stage)
      stage.w.set(9, stopped)
      await stage.patch()
      release()
      await settle()
      assert.equal(command(stage), resumeOf(9))
      assert.equal(stage.said.length, 1)
    })
  })
  await t.test('a read made before the end, answered after the patch', async (t) => {
    await withDrawer(t, [runRow(5, 111, 'review-pr', ownDone()), runRow(9, 110, 'review-stack')], async (stage) => {
      await stage.open(111)
      const old = stage.w.list(110)
      const held: ((response: Response) => void)[] = []
      stage.answer.by = (_method, url) => url === '/api/prs/110/runs' && held.length === 0 ? new Promise((resolve) => held.push(resolve)) : null
      await stopAndOpen(stage)
      stage.w.set(9, stopped)
      await stage.patch()
      assert.equal(command(stage), resumeOf(9))
      held[0]!(json(200, old.state === 'ready' ? old.items : []))
      await settle()
      assert.equal(command(stage), resumeOf(9), 'the older read changes nothing')
      assert.equal(stage.said.length, 1)
    })
  })
  await t.test('a read that fails is made again', async (t) => {
    await withDrawer(t, [runRow(5, 111, 'review-pr', ownDone()), runRow(9, 110, 'review-stack')], async (stage) => {
      await stage.open(111)
      stage.answer.by = (_method, url) => url === '/api/prs/110/runs' ? json(500, { error: 'invented' }) : null
      await stopAndOpen(stage)
      stage.w.set(9, stopped)
      await stage.patch()
      assert.match(stage.text(), /Stopping the run\./)
      assert.equal(command(stage), null, 'not the layer\'s own command meanwhile')
      stage.answer.by = () => null
      await stage.tick()
      assert.equal(command(stage), resumeOf(9))
    })
  })
})

test('a layer\'s own newer run takes the card from a stopped stack review, and its command is not announced as the review\'s', async (t) => {
  await withDrawer(t, [runRow(9, 110, 'review-stack')], async (stage) => {
    await stage.open(111)
    await stopAndOpen(stage)
    stage.w.set(9, stopped)
    stage.w.add(runRow(12, 111, 'review-pr'))
    await stage.patch()
    assert.deepEqual(stage.said, [])
    assert.ok(stage.key('stop') !== null, 'the own run\'s Running card')
    assert.doesNotMatch(stage.text(), /Stack review from #110/)
  })
})

test('plain Stop on a covered layer goes back to the layer\'s own run, and reads nothing of the other PR', async (t) => {
  await withDrawer(t, [runRow(5, 111, 'review-pr', ownDone()), runRow(9, 110, 'review-stack')], async (stage) => {
    await stage.open(111)
    press(stage.key('stop')!)
    press(stage.key('confirm-go')!)
    await settle()
    stage.w.set(9, stopped)
    await stage.patch()
    assert.equal(command(stage), resumeOf(5))
    assert.equal(reviewReads(stage), 0)
  })
})

test('a covered layer that leaves the open tables follows the stack review to its end, then shows its own latest run', async (t) => {
  await withDrawer(t, [runRow(5, 111, 'review-pr', ownDone()), runRow(9, 110, 'review-stack')], async (stage) => {
    await stage.open(111)
    stage.w.gone.add(111)
    // until the review is read again, Stop is not offered on a guess
    let release = (): void => undefined
    stage.answer.by = (_method, url) => url === '/api/prs/110/runs' ? new Promise((resolve) => { release = () => resolve(json(200, (stage.w.list(110) as { items: RunView[] }).items)) }) : null
    await stage.patch()
    assert.equal(stage.key('stop')?.disabled, true)
    stage.answer.by = () => null
    release()
    await settle()
    assert.equal(stage.key('stop')?.disabled, false)
    assert.match(stage.text(), /Stack review from #110/)
    // a step reaches the card with no patch of this PR's
    stage.w.set(9, { step: 'review', stepState: 'started', steps: [{ step: 'review', state: 'started', at: '2026-10-26T14:10:00Z', note: 'reading the tip' }] as unknown as Run['steps'] })
    await stage.tick()
    assert.match(stage.text(), /reading the tip/)
    // it stops to ask: the Waiting card, read on no timer
    stage.w.set(9, waiting())
    await stage.tick()
    assert.match(stage.text(), /Post this report on the top layer\?/)
    assert.match(stage.text(), /To read its result again, open #110, the PR this review was started from\./)
    assert.equal(stage.key('reread'), null)
    const reads = reviewReads(stage)
    await stage.tick()
    assert.equal(reviewReads(stage), reads)
    // answered and read again from #110: the page's row of #110 says so
    stage.w.set(9, { status: 'done' })
    await stage.patch()
    assert.equal(reviewReads(stage), reads + 1)
    assert.doesNotMatch(stage.text(), /Stack review from #110/)
    assert.equal(command(stage), resumeOf(5))
  })
})

test('a waiting review is read on the timer once the PR it was started from has left the open tables too, whether the two leave one after the other or at once, until it ends', async (t) => {
  for (const together of [false, true]) {
    await withDrawer(t, [runRow(5, 111, 'review-pr', ownDone()), runRow(9, 110, 'review-stack', waiting())], async (stage) => {
      await stage.open(111)
      stage.w.gone.add(111)
      if (!together) await stage.patch()
      stage.w.gone.add(110)
      await stage.patch()
      assert.match(stage.text(), /Post this report on the top layer\?/)
      const reads = reviewReads(stage)
      await stage.tick()
      assert.equal(reviewReads(stage), reads + 1)
      assert.match(stage.text(), /Post this report on the top layer\?/)
      // addressed: nothing but the timer can say so
      stage.w.set(9, { status: 'done' })
      await stage.tick()
      assert.doesNotMatch(stage.text(), /Stack review from #110/)
      assert.equal(command(stage), resumeOf(5))
      const after = reviewReads(stage)
      await stage.tick()
      assert.equal(reviewReads(stage), after)
    })
  }
})

test('Stop and open on a covered layer that left the open tables shows the review\'s command, and with no run of its own a review that ends leaves no card', async (t) => {
  await withDrawer(t, [runRow(9, 110, 'review-stack')], async (stage) => {
    await stage.open(111)
    stage.w.gone.add(111)
    await stage.patch()
    await stopAndOpen(stage)
    stage.w.set(9, stopped)
    await stage.tick()
    assert.equal(command(stage), resumeOf(9))
  })
  await withDrawer(t, [runRow(9, 110, 'review-stack')], async (stage) => {
    await stage.open(111)
    stage.w.gone.add(111)
    await stage.patch()
    stage.w.set(9, { status: 'failed', note: 'noResult' })
    await stage.tick()
    assert.doesNotMatch(stage.text(), /Stack review from #110|Latest run/)
    assert.equal(stage.key('stop'), null)
  })
})

test('a layer that comes back to the open tables is read from its row again, and closing the drawer ends the reads', async (t) => {
  await withDrawer(t, [runRow(9, 110, 'review-stack')], async (stage) => {
    await stage.open(111)
    stage.w.gone.add(111)
    await stage.patch()
    stage.w.gone.delete(111)
    await stage.patch()
    const reads = reviewReads(stage)
    await stage.tick()
    assert.equal(reviewReads(stage), reads)
    stage.w.gone.add(111)
    await stage.patch()
    stage.drawer.close()
    const after = reviewReads(stage)
    await stage.tick()
    assert.equal(reviewReads(stage), after)
  })
})

test('Re-read result is not offered on a stack review from another PR, whose card says where it is; the PR it was started from, and a layer\'s own run, keep it', async () => {
  const w = await world([runRow(5, 111, 'review-pr', { status: 'failed', note: 'noResult', finishedAt: '2026-10-26T13:00:00Z' }), runRow(9, 110, 'review-stack', waiting())])
  const model = (number: number) => drawerModel({ row: w.row(number)!, open: true, runs: { state: 'ready', items: [] }, reports: { state: 'ready', items: [] }, confirm: null })
  const covered = w.cell(111)
  assert.equal(covered.runId, 9)
  assert.deepEqual([model(111).card, model(111).reread, model(111).rereadElsewhere], ['waiting', null, 'To read its result again, open #110, the PR this review was started from.'])
  assert.deepEqual(model(111).next.map((action) => action.kind), ['copyResume'])
  assert.deepEqual(nextActions(w.row(110)!, true).actions.map((action) => action.kind), ['copyResume', 'reread'])
  assert.deepEqual([model(110).reread?.runId, model(110).rereadElsewhere], [9, null])
  // a confirmation open as the review reached the cell goes
  assert.equal(confirmHolds({ type: 'reread', runId: 9, repo: scenario.repo, viewer: scenario.viewer, headSha: 'x', baseRef: 'main' }, covered, true), false)
  // the layer's own failed run, which a log link shows on the covered layer, is its own: it can be read again
  const own = cellOfRun(covered, w.list(111), 5)!
  assert.deepEqual([own.runId, rereadOffer(own, true, 111)?.runId, rereadElsewhere(own)], [5, 5, null])
  // nor is a reviewer of it retried from here
  const degraded = { ...covered, status: 'done', tandem: true, recorded: { degraded: true, roles: [{ role: 'reviewer', slot: 1, outcome: 'done', attempt: 1 }, { role: 'reviewer', slot: 2, outcome: 'failed', attempt: 1 }] } } as unknown as AgentCell
  assert.equal(retryOffer(degraded, ''), null)
  assert.ok(retryOffer({ ...degraded, stackRun: null }, '') !== null)
})

test('the followed card is built from the review\'s own run: its label and words as the server says them, and nothing of the layer\'s own run', async () => {
  const w = await world([runRow(5, 111, 'review-pr', ownDone()), runRow(9, 110, 'review-stack')])
  const held = w.cell(111)
  const followed = followedOf(held, true)!
  assert.deepEqual([followed.runId, followed.from], [9, 110])
  assert.equal(followedOf(w.cell(110), true), null, 'the PR it was started from follows nothing')
  // the same words the server gives a covered layer
  w.set(9, waiting())
  const server = w.cell(111)
  const built = followedCell(cellFromRun(held, runView(w.runs[0]!)), false, w.list(111), followed, w.list(110))!
  for (const field of ['state', 'label', 'text', 'status', 'question', 'resume', 'runId', 'sessionStart', 'commit', 'stackRun'] as const) assert.deepEqual(built[field], server[field], field)
  // the row is the authority while it shows the review itself, and a newer run always wins
  assert.equal(followedCell(server, true, w.list(111), followed, w.list(110)), server)
  w.add(runRow(12, 111, 'review-pr'))
  assert.equal(followedCell(server, false, w.list(111), followed, w.list(110))?.runId, 12)
})

test('drawer.ts reads a followed review from the PR it was started from, and nothing else there names that route', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'public', 'drawer.ts'), 'utf8')
  assert.equal(source.match(/\/api\/prs\/\$\{followed\.from\}\/runs/g)?.length, 1)
  assert.match(source, /return followedCell\(last\.agent, options\.rowOf\(number\) !== undefined, runs, followed, review\)/)
  assert.match(source, /const covering = asked\.andOpen && card\?\.runId === runId \? followedOf\(card, true\) : null/)
  // both cards draw the line in the button's place again when it changes
  assert.equal(source.match(/model\.reread, model\.rereadElsewhere, model\.rereadAsk/g)?.length, 2)
})
