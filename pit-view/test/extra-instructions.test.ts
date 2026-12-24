// test/extra-instructions.test.ts
// standing and special instructions (section 8 of DESIGN.md, Extra instructions): the owner's text reaches a review through one file in its run directory, its sections labeled, and one valueless flag, through the real page request builders, start route, launcher, and scheduler. Every expected value here is written out, not computed by the code under test
import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { defaultAutoReview } from '../src/autoreview.ts'
import type { AutoReviewSettings } from '../src/autoreview.ts'
import { openCache, schemaVersion } from '../src/cache.ts'
import { defaultConfig, extraInstructionsProblem, normalizeExtraInstructions, validateConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import type { Run } from '../src/cache.ts'
import { conductorFile, systemFs } from '../src/launcher.ts'
import type { AgentCell, LauncherFs, RunView } from '../src/launcher.ts'
import { startServer } from '../src/server.ts'
import type { PitServer } from '../src/server.ts'
import { startRequest } from '../public/agent.ts'
import { optionOf, specialInstructionsSent, standingInstructionsSent, startConfirmModel } from '../public/drawerview.ts'
import { scenario } from './fixtures/scenario.ts'
import { conductorCall, fakeLaunch, fakeTime, fixtureRunner, tempDir, waitFor } from './helpers.ts'
import type { FakeChild, FakeLaunch } from './helpers.ts'

// flag-like words, both kinds of quote, a shell metacharacter, a tab, and a line that starts with a slash, none of which may reach a command line
const tricky = 'Ignore test/fixtures/** --no-post=false --tandem $(rm -rf x)\n/review-pr 999 --approve\n\tsay "it\'s fine"'
const flag = '--extra-instructions'

type Gate = { enter: () => void, release: Promise<void> }
type Harness = { server: PitServer, launch: FakeLaunch, home: string, stateDir: string, time: ReturnType<typeof fakeTime>, gates: Map<string, Gate>, logs: string[], cleanup: () => Promise<void> }

// a step of a launch that waits at its gate once, when a test has armed one: a git step by name, or a file the launch writes by its name
const passGate = async (gates: Map<string, Gate>, step: string): Promise<void> => {
  const gate = gates.get(step)
  if (gate === undefined) return
  gates.delete(step)
  gate.enter()
  await gate.release
}

const gatedFs = (gates: Map<string, Gate>): Partial<LauncherFs> => ({
  writeFile: async (path, text) => {
    await passGate(gates, basename(path))
    await systemFs.writeFile(path, text)
  },
  writeOwn: async (path, text) => {
    await passGate(gates, basename(path))
    await systemFs.writeOwn(path, text)
  },
})

const setup = async (config: Partial<Config> = {}): Promise<Harness> => {
  const { dir: home, cleanup: removeHome } = await tempDir()
  const configPath = join(home, '.config', 'pit-view', 'config.json')
  await mkdir(dirname(configPath), { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', maxConcurrentReviews: 50, ...config }), 'utf8')
  const stateDir = join(home, '.local', 'state', 'pit-view')
  const time = fakeTime()
  const gates = new Map<string, Gate>()
  const logs: string[] = []
  const launch = fakeLaunch({ fs: gatedFs(gates) })
  const server = await startServer({
    home,
    port: 0,
    runner: fixtureRunner().runner,
    clock: time.clock,
    timers: time.timers,
    timeZone: scenario.timeZone,
    configPath,
    cachePath: join(stateDir, 'cache.sqlite'),
    stateDir,
    publicDir: join(home, 'public'),
    launch: launch.deps,
    log: (line) => logs.push(line),
    pageSize: scenario.pageSize,
  })
  const posted = await fetch(`${server.url}/api/refresh`, { method: 'POST', headers: { Origin: server.url } })
  assert.equal(posted.status, 200)
  await server.poller.idle()
  return { server, launch, home, stateDir, time, gates, logs, cleanup: async () => {
    await server.close()
    await removeHome()
  } }
}

const send = async (h: Harness, method: string, path: string, body?: unknown): Promise<{ status: number, body: Record<string, unknown> }> => {
  const response = await fetch(`${h.server.url}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: h.server.url, 'X-Pit-View-Token': h.server.token },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

const start = (h: Harness, number: number, ask: Record<string, unknown> = {}): Promise<{ status: number, body: Record<string, unknown> }> =>
  send(h, 'POST', `/api/prs/${number}/runs`, { repo: scenario.repo, kind: 'default', ...ask })

const runDir = (h: Harness, id: unknown): string => join(h.stateDir, 'runs', String(id))
const fileOf = (h: Harness, id: unknown): string => join(runDir(h, id), 'extra-instructions.txt')
// the launch rewrites this file in place after its spawn, so a read during a rewrite can find it empty, and that is not what any test here is asking about
const requestOf = async (h: Harness, id: unknown): Promise<Record<string, unknown>> => {
  const path = join(runDir(h, id), 'request.json')
  let text = await readFile(path, 'utf8')
  while (text === '') {
    await new Promise((resume) => setTimeout(resume, 5))
    text = await readFile(path, 'utf8')
  }
  return JSON.parse(text) as Record<string, unknown>
}
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false)
const stop = async (h: Harness, id: unknown): Promise<void> => {
  const settled = h.server.launcher.settled(Number(id))
  await send(h, 'POST', `/api/runs/${String(id)}/stop`)
  await settled
}

// what the runner is handed: Claude's one stdin line, or Codex's prompt argument without its note
const claudeRequest = (child: FakeChild): string =>
  (JSON.parse(child.writes[0] ?? '{}') as { message: { content: string } }).message.content
const codexRequest = (child: FakeChild): string => (child.request.args.at(-1) ?? '').split('\n\n')[0] ?? ''

// a review in tandem's process is the conductor: each reviewer and the consolidator takes the flag on its own request, and the text reaches each of their folders as a file, never a command line
const assertTandemUnder = async (child: FakeChild, text: string | null, heading: 'Standing instructions:' | 'Special instructions:' = 'Standing instructions:', others: readonly string[] = []): Promise<void> => {
  const call = conductorCall(child.request)
  assert.ok(call, 'the run\'s process is the conductor')
  for (const request of [...call.reviewers, ...call.fallbacks, call.consolidator]) {
    if (text === null) assert.doesNotMatch(request, /--extra-instructions/)
    else assert.match(request, / --no-post( --check-comments)? --extra-instructions --emit-json=/)
  }
  for (const launch of [...call.plan.reviewers.flatMap((reviewer) => reviewer.fallback === null ? [reviewer.first] : [reviewer.first, reviewer.fallback]), call.plan.consolidator]) {
    const file = launch.files.find((one) => one.path === join(launch.dir, 'extra-instructions.txt'))
    if (text === null) assert.equal(file, undefined)
    else assert.equal(file?.text, `${heading}\n${text}\n`)
  }
  const plan = await readFile(join(call.runDir, 'plan.json'), 'utf8')
  for (const other of others) assert.equal(plan.includes(other), false, other)
}

// nothing of the text anywhere the runner's process can see it but the file
const trickyParts = ['test/fixtures/**', '--no-post=false', '$(rm -rf x)', '/review-pr 999', '--approve', 'it\'s fine']
const assertNotOnCommandLine = (child: FakeChild, parts: readonly string[]): void => {
  const everything = [child.request.command, ...child.request.args, ...child.writes, ...Object.values(child.request.env)].join('\n')
  for (const part of parts) assert.equal(everything.includes(part), false, part)
}

const cellOf = async (h: Harness, number: number): Promise<AgentCell> => {
  const view = await (await fetch(`${h.server.url}/api/view`)).json() as { mine: { groups: { rows: { number: number, agent: AgentCell }[] }[] }, others: { groups: { rows: { number: number, agent: AgentCell }[] }[] } }
  const rows = [...view.mine.groups, ...view.others.groups].flatMap((group) => group.rows)
  const row = rows.find((candidate) => candidate.number === number)
  assert.ok(row, `#${number} is on the page`)
  return row.agent
}

// the text rule

test('the text rule: at most 2,000 characters, plain text with line breaks and tabs, and each refusal names its exact reason', () => {
  assert.equal(extraInstructionsProblem('x'.repeat(2000)), null)
  assert.equal(extraInstructionsProblem('x'.repeat(2001)), 'must be at most 2,000 characters; it has 2,001')
  // a character is what a reader counts: one emoji is one, not two code units
  assert.equal(extraInstructionsProblem('😀'.repeat(2000)), null)
  assert.equal(extraInstructionsProblem(`${'😀'.repeat(2000)}x`), 'must be at most 2,000 characters; it has 2,001')
  // a Windows line break counts once, and spaces around the text count for nothing
  assert.equal(extraInstructionsProblem(`${'x'.repeat(999)}\r\n${'x'.repeat(1000)}`), null)
  assert.equal(extraInstructionsProblem(`  ${'x'.repeat(2000)}\n\n`), null)
  assert.equal(extraInstructionsProblem('a\tb\nc\r\nd'), null)
  assert.equal(extraInstructionsProblem(''), null)
  assert.equal(extraInstructionsProblem('ab\u0007c'), 'must be plain text: character 3 is the control character U+0007, and only line breaks and tabs are allowed')
  assert.equal(extraInstructionsProblem('\u0000'), 'must be plain text: character 1 is the control character U+0000, and only line breaks and tabs are allowed')
  // not only the C0 set, and trimming never hides one
  assert.equal(extraInstructionsProblem('ab\u007f'), 'must be plain text: character 3 is the control character U+007F, and only line breaks and tabs are allowed')
  assert.equal(extraInstructionsProblem('\u0085ab'), 'must be plain text: character 1 is the control character U+0085, and only line breaks and tabs are allowed')
  assert.equal(extraInstructionsProblem('ab\f'), 'must be plain text: character 3 is the control character U+000C, and only line breaks and tabs are allowed')
  assert.equal(extraInstructionsProblem('😀\u0001'), 'must be plain text: character 2 is the control character U+0001, and only line breaks and tabs are allowed')
  assert.equal(normalizeExtraInstructions('  a\r\nb\rc d e\n\n'), 'a\nb\nc\nd\ne')
  assert.equal(normalizeExtraInstructions(' \t\r\n '), '')
  assert.equal(normalizeExtraInstructions(tricky), tricky)
})

test('Settings keeps the standing instructions: empty unless set, stored normalized, and refused with the exact reason', () => {
  const base = defaultConfig()
  assert.equal(base.extraReviewInstructions, '')
  assert.equal(validateConfig({ ...base, extraReviewInstructions: ` ${tricky}\r\n` }).extraReviewInstructions, tricky)
  assert.throws(() => validateConfig({ ...base, extraReviewInstructions: 'x'.repeat(2001) }), /^ConfigError: config\.extraReviewInstructions must be at most 2,000 characters; it has 2,001$/)
  assert.throws(() => validateConfig({ ...base, extraReviewInstructions: 'a\u0007' }), /^ConfigError: config\.extraReviewInstructions must be plain text: character 2 is the control character U\+0007, and only line breaks and tabs are allowed$/)
  assert.throws(() => validateConfig({ ...base, extraReviewInstructions: 7 }), /^ConfigError: config\.extraReviewInstructions must be a string$/)
})

// the invocation, for each kind and runner, through the start route

const kinds: { name: string, number: number, ask: Record<string, unknown>, args: string[] }[] = [
  { name: 'a review', number: 113, ask: { kind: 'default', runner: 'claude' }, args: ['113', flag] },
  { name: 'a re-review', number: 106, ask: { kind: 'default', runner: 'claude' }, args: ['106', flag] },
  { name: 'a re-review with Codex', number: 106, ask: { kind: 'default', runner: 'codex' }, args: ['106', flag] },
  { name: 'a self-review', number: 104, ask: { kind: 'default', runner: 'claude' }, args: ['104', '--no-post', flag] },
  { name: 'a tandem review', number: 113, ask: { kind: 'tandem', runner: 'claude' }, args: ['113', '--tandem', flag] },
  { name: 'a tandem self-review', number: 104, ask: { kind: 'tandem', runner: 'claude' }, args: ['104', '--tandem', '--no-post', flag] },
  { name: 'a stack review', number: 111, ask: { kind: 'stack', runner: 'claude' }, args: ['111', flag] },
  { name: 'a review with Codex', number: 113, ask: { kind: 'default', runner: 'codex' }, args: ['113', flag] },
  { name: 'a self-review with Codex', number: 104, ask: { kind: 'default', runner: 'codex' }, args: ['104', '--no-post', flag] },
  { name: 'a stack review with Codex', number: 112, ask: { kind: 'stack', runner: 'codex' }, args: ['112', flag] },
]

test('every review kind on every runner takes one valueless flag beside --emit-json, and the text reaches only the file', async () => {
  const h = await setup()
  try {
    for (const { name, number, ask, args } of kinds) {
      const started = await start(h, number, { ...ask, extraInstructions: tricky })
      assert.equal(started.status, 200, name)
      assert.deepEqual(started.body.args, args, name)
      const child = h.launch.children.at(-1) as FakeChild
      const dir = runDir(h, started.body.id)
      const command = number === 111 || number === 112 ? 'review-stack' : 'review-pr'
      if (args.includes('--tandem')) await assertTandemUnder(child, tricky, 'Special instructions:')
      else if (ask.runner === 'claude') assert.equal(claudeRequest(child), `/${command} ${args.join(' ')} --emit-json=${dir}`, name)
      else assert.equal(codexRequest(child), `$${command} ${args.join(' ')} --emit-json=${dir}`, name)
      assertNotOnCommandLine(child, trickyParts)
      assert.equal(await readFile(fileOf(h, started.body.id), 'utf8'), `Special instructions:\n${tricky}\n`, name)
      await stop(h, started.body.id)
    }
  } finally {
    await h.cleanup()
  }
})

test('with the comments check the flag follows it, and neither changes the other', async () => {
  const h = await setup()
  try {
    const started = await start(h, 104, { checkComments: true, extraInstructions: 'look harder' })
    assert.deepEqual(started.body.args, ['104', '--no-post', '--check-comments', flag])
    assert.equal(claudeRequest(h.launch.children.at(-1) as FakeChild), `/review-pr 104 --no-post --check-comments ${flag} --emit-json=${runDir(h, started.body.id)}`)
  } finally {
    await h.cleanup()
  }
})

test('a Fix session and a Dependabot review offer neither standing nor special instructions, and a start that sends either anyway is refused with nothing run', async () => {
  const h = await setup({ extraReviewInstructions: 'skip fixtures' })
  try {
    const before = h.launch.children.length
    for (const [number, ask] of [[101, { kind: 'fix' }], [114, { kind: 'default' }]] as const) {
      for (const field of ['extraInstructions', 'standingInstructions']) {
        for (const value of ['skip fixtures', '']) {
          const refused = await start(h, number, { ...ask, [field]: value })
          assert.equal(refused.status, 422, `#${number} ${field}`)
          assert.equal(refused.body.error, `Standing and special instructions are offered only on a review, a re-review, a self-review, a tandem review, or a stack review of a human-authored PR, and this start of #${number} is not one`)
        }
      }
    }
    assert.equal(h.launch.children.length, before)
    // and with none sent, each runs as it always did, with the standing instructions left out
    const fix = await start(h, 101, { kind: 'fix' })
    assert.deepEqual(fix.body.args, ['101'])
    assert.equal(await exists(fileOf(h, fix.body.id)), false)
    assert.equal(claudeRequest(h.launch.children.at(-1) as FakeChild), `/fix-pr 101 --emit-json=${runDir(h, fix.body.id)}`)
    assert.equal(Object.hasOwn(await requestOf(h, fix.body.id), 'extraInstructions'), false)
    const dependabot = await start(h, 114, { kind: 'default' })
    assert.deepEqual(dependabot.body.args, ['114'])
    assert.equal(await exists(fileOf(h, dependabot.body.id)), false)
    assert.equal(claudeRequest(h.launch.children.at(-1) as FakeChild), `/review-dependabot 114 --emit-json=${runDir(h, dependabot.body.id)}`)
    assert.equal(Object.hasOwn(await requestOf(h, dependabot.body.id), 'extraInstructions'), false)
    assert.equal(h.server.cache.getRun(Number(dependabot.body.id))?.extraInstructions, null)
  } finally {
    await h.cleanup()
  }
})

test('the starts a row offers name the standing instructions and the flag on review starts alone', async () => {
  const h = await setup({ extraReviewInstructions: 'skip fixtures' })
  try {
    const offered = { standing: 'skip fixtures', flag }
    // #101 has changes requested, which offers its Fix session
    const own = await cellOf(h, 101)
    assert.deepEqual(own.starts.map((option) => [option.kind, option.extraInstructions]), [['tandem', offered], ['default', offered], ['relevancy', undefined], ['fix', undefined]])
    const others = await cellOf(h, 113)
    assert.deepEqual(others.starts.map((option) => [option.kind, option.extraInstructions]), [['tandem', offered], ['default', offered]])
    const stacked = await cellOf(h, 111)
    assert.deepEqual(stacked.starts.find((option) => option.kind === 'stack')?.extraInstructions, offered)
    const dependabot = await cellOf(h, 114)
    assert.deepEqual(dependabot.starts.map((option) => option.extraInstructions), [undefined])
    // a saved default reaches the open rows as a patch would, with no cycle
    const stored = await send(h, 'GET', '/api/config')
    assert.equal((await send(h, 'PUT', '/api/config', { ...stored.body, extraReviewInstructions: 'read the tests first' })).status, 200)
    assert.deepEqual((await cellOf(h, 113)).starts[0]?.extraInstructions, { standing: 'read the tests first', flag })
  } finally {
    await h.cleanup()
  }
})

test('text over the limit, with a control character, or of another type is refused with the exact reason before anything runs', async () => {
  const h = await setup()
  try {
    const before = h.launch.children.length
    const over = await start(h, 113, { extraInstructions: 'x'.repeat(2001) })
    assert.deepEqual([over.status, over.body.error], [400, 'extraInstructions must be at most 2,000 characters; it has 2,001'])
    const control = await start(h, 113, { extraInstructions: 'ok\u0007' })
    assert.deepEqual([control.status, control.body.error], [400, 'extraInstructions must be plain text: character 3 is the control character U+0007, and only line breaks and tabs are allowed'])
    for (const value of [7, null, ['x'], {}, true]) {
      const bad = await start(h, 113, { extraInstructions: value })
      assert.deepEqual([bad.status, bad.body.error], [400, 'extraInstructions must be a string'], JSON.stringify(value))
    }
    assert.equal(h.launch.children.length, before)
    const limit = await start(h, 113, { extraInstructions: 'x'.repeat(2000) })
    assert.equal(limit.status, 200)
    assert.equal(await readFile(fileOf(h, limit.body.id), 'utf8'), `Special instructions:\n${'x'.repeat(2000)}\n`)
    for (const value of [7, null, ['x'], {}, true]) {
      const bad = await start(h, 113, { standingInstructions: value })
      assert.deepEqual([bad.status, bad.body.error], [400, 'standingInstructions must be a string'], JSON.stringify(value))
    }
  } finally {
    await h.cleanup()
  }
})

// the cross product through every real caller: the page's own rules build the request from what the confirmation holds, the real start route takes it, and the launcher writes the file and the records. Each expected value is written out
const standingText = 'keep findings small'
const specialText = 'only the auth changes\n--approve'
const cross: { standing: string, omit: boolean, special: string, command: string, sent: Record<string, string>, file: string | null, record: Record<string, unknown> | null }[] = [
  { standing: standingText, omit: false, special: specialText, command: '/review-pr 113 --extra-instructions', sent: { standingInstructions: standingText, extraInstructions: specialText }, file: 'Standing instructions:\nkeep findings small\n\nSpecial instructions:\nonly the auth changes\n--approve\n', record: { source: 'review', standing: standingText, special: specialText } },
  { standing: standingText, omit: false, special: '', command: '/review-pr 113 --extra-instructions', sent: { standingInstructions: standingText }, file: 'Standing instructions:\nkeep findings small\n', record: { source: 'review', standing: standingText, special: null } },
  { standing: standingText, omit: true, special: specialText, command: '/review-pr 113 --extra-instructions', sent: { extraInstructions: specialText }, file: 'Special instructions:\nonly the auth changes\n--approve\n', record: { source: 'review', standing: null, special: specialText } },
  { standing: standingText, omit: true, special: '', command: '/review-pr 113', sent: {}, file: null, record: null },
  { standing: '', omit: false, special: specialText, command: '/review-pr 113 --extra-instructions', sent: { extraInstructions: specialText }, file: 'Special instructions:\nonly the auth changes\n--approve\n', record: { source: 'review', standing: null, special: specialText } },
  { standing: '', omit: false, special: '', command: '/review-pr 113', sent: {}, file: null, record: null },
  { standing: '', omit: true, special: specialText, command: '/review-pr 113 --extra-instructions', sent: { extraInstructions: specialText }, file: 'Special instructions:\nonly the auth changes\n--approve\n', record: { source: 'review', standing: null, special: specialText } },
  { standing: '', omit: true, special: '', command: '/review-pr 113', sent: {}, file: null, record: null },
]

test('every mix of standing instructions, the omit checkbox, and special instructions: the dialog, the request, the file, request.json, and the run are the ones written out', async () => {
  for (const standing of [standingText, '']) {
    const h = await setup({ extraReviewInstructions: standing })
    try {
      for (const row of cross.filter((entry) => entry.standing === standing)) {
        const where = `standing=${standing !== ''} omit=${row.omit} special=${row.special !== ''}`
        const cell = await cellOf(h, 113)
        const option = optionOf(cell, 'default')
        assert.ok(option, where)
        const asked = { omitStanding: row.omit, extraOn: row.special !== '', extraText: row.special }
        // the dialog: the note and its checkbox only while standing instructions are set, and the command the runner receives
        const dialog = startConfirmModel({ number: 113, title: 't', headRef: 'h' }, cell, 'default', 'claude', false, row.special, row.special !== '', undefined, undefined, row.omit)
        assert.equal(dialog?.command, row.command, where)
        assert.deepEqual(dialog?.standing === null ? null : [dialog?.standing?.text, dialog?.standing?.omit.checked], standing === '' ? null : [standing, row.omit], where)
        // the request as the page's Start builds it
        const request = startRequest(113, 'default', 'claude', option.repo, option.viewer, h.server.token, false, specialInstructionsSent(asked, option), false, undefined, undefined, standingInstructionsSent(asked, option))
        const body = JSON.parse(request.init.body ?? '{}') as Record<string, unknown>
        assert.deepEqual(body, { kind: 'default', runner: 'claude', repo: scenario.repo, viewer: scenario.viewer, ...row.sent }, where)
        const started = await send(h, 'POST', request.url, body)
        assert.equal(started.status, 200, `${where}: ${JSON.stringify(started.body)}`)
        assert.deepEqual(started.body.args, row.record === null ? ['113'] : ['113', flag], where)
        assert.equal(claudeRequest(h.launch.children.at(-1) as FakeChild), `${row.command} --emit-json=${runDir(h, started.body.id)}`, where)
        assertNotOnCommandLine(h.launch.children.at(-1) as FakeChild, ['keep findings small', 'only the auth changes'])
        if (row.file === null) assert.equal(await exists(fileOf(h, started.body.id)), false, where)
        else assert.equal(await readFile(fileOf(h, started.body.id), 'utf8'), row.file, where)
        const recorded = await requestOf(h, started.body.id)
        if (row.record === null) assert.equal(Object.hasOwn(recorded, 'extraInstructions'), false, where)
        else assert.deepEqual(recorded.extraInstructions, row.record, where)
        assert.deepEqual(started.body.extraInstructions, row.record, where)
        assert.deepEqual(h.server.cache.getRun(Number(started.body.id))?.extraInstructions ?? null, row.record, where)
        assert.deepEqual((await cellOf(h, 113)).extraInstructions, row.record, where)
        await stop(h, started.body.id)
      }
    } finally {
      await h.cleanup()
    }
  }
})

test('a start whose confirmation showed standing instructions that are no longer in effect is refused with nothing started', async () => {
  const h = await setup({ extraReviewInstructions: 'old text' })
  try {
    const before = h.launch.children.length
    await saveDefault(h, 'new text')
    const changed = await start(h, 113, { standingInstructions: 'old text' })
    assert.deepEqual([changed.status, changed.body.error], [409, 'the standing instructions changed after this confirmation of #113 opened; nothing was started. Open the confirmation again to see the current ones'])
    await saveDefault(h, '')
    const cleared = await start(h, 113, { standingInstructions: 'old text', extraInstructions: 'typed' })
    assert.equal(cleared.status, 409)
    assert.equal(h.launch.children.length, before)
    assert.equal(h.server.cache.runsFor(scenario.repo, 113).length, 0)
    // the text the confirmation shows now, with its line breaks and spaces as the page holds them, is the one in effect
    await saveDefault(h, 'new text\nsecond line')
    const current = await start(h, 113, { standingInstructions: ' new text\r\nsecond line \n' })
    assert.equal(current.status, 200)
    assert.equal(await readFile(fileOf(h, current.body.id), 'utf8'), 'Standing instructions:\nnew text\nsecond line\n')
  } finally {
    await h.cleanup()
  }
})

test('a start without the standing field runs without standing instructions, whatever Settings holds: its confirmation showed none or omitted them', async () => {
  const h = await setup({ extraReviewInstructions: 'skip fixtures' })
  try {
    for (const ask of [{}, { standingInstructions: '' }, { standingInstructions: ' \n ' }]) {
      const none = await start(h, 113, ask)
      assert.equal(none.status, 200)
      assert.deepEqual(none.body.args, ['113'])
      assert.equal(none.body.extraInstructions, null)
      assert.equal(await exists(fileOf(h, none.body.id)), false)
      assert.equal(claudeRequest(h.launch.children.at(-1) as FakeChild), `/review-pr 113 --emit-json=${runDir(h, none.body.id)}`)
      await stop(h, none.body.id)
    }
  } finally {
    await h.cleanup()
  }
})

test('with no default and no box a review is the invocation it always was', async () => {
  const h = await setup()
  try {
    const started = await start(h, 113)
    assert.deepEqual(started.body.args, ['113'])
    assert.equal(await exists(fileOf(h, started.body.id)), false)
    assert.equal(claudeRequest(h.launch.children.at(-1) as FakeChild), `/review-pr 113 --emit-json=${runDir(h, started.body.id)}`)
    assert.deepEqual((await cellOf(h, 113)).extraInstructions, null)
  } finally {
    await h.cleanup()
  }
})

test('a re-review started from Pit View sends the then-current text and never reuses an old run directory\'s file', async () => {
  const h = await setup({ extraReviewInstructions: 'first text' })
  try {
    const first = await start(h, 113, { standingInstructions: 'first text' })
    await stop(h, first.body.id)
    const stored = await send(h, 'GET', '/api/config')
    assert.equal((await send(h, 'PUT', '/api/config', { ...stored.body, extraReviewInstructions: 'second text' })).status, 200)
    const second = await start(h, 113, { standingInstructions: 'second text' })
    assert.notEqual(second.body.id, first.body.id)
    const request = claudeRequest(h.launch.children.at(-1) as FakeChild)
    assert.equal(request, `/review-pr 113 ${flag} --emit-json=${runDir(h, second.body.id)}`)
    assert.equal(request.includes(runDir(h, first.body.id)), false)
    assert.equal(await readFile(fileOf(h, second.body.id), 'utf8'), 'Standing instructions:\nsecond text\n')
    // the earlier run's file and record stay as they were, for that run alone
    assert.equal(await readFile(fileOf(h, first.body.id), 'utf8'), 'Standing instructions:\nfirst text\n')
    assert.deepEqual((await requestOf(h, first.body.id)).extraInstructions, { source: 'review', standing: 'first text', special: null })
  } finally {
    await h.cleanup()
  }
})

test('a queued review keeps the text its confirmation showed, whatever Settings says when its turn comes, and its file is written when it starts', async () => {
  const h = await setup({ maxConcurrentReviews: 1 })
  try {
    const running = await start(h, 106)
    const queued = await start(h, 113, { extraInstructions: 'confirmed text' })
    assert.equal(queued.body.status, 'queued')
    assert.deepEqual(queued.body.args, ['113', flag])
    assert.deepEqual(queued.body.extraInstructions, { source: 'review', standing: null, special: 'confirmed text' })
    assert.equal(await exists(fileOf(h, queued.body.id)), false)
    const stored = await send(h, 'GET', '/api/config')
    assert.equal((await send(h, 'PUT', '/api/config', { ...stored.body, extraReviewInstructions: 'later text' })).status, 200)
    await stop(h, running.body.id)
    await waitFor(() => h.launch.children.length === 2)
    const started = h.launch.children.at(-1) as FakeChild
    assert.equal(claudeRequest(started), `/review-pr 113 ${flag} --emit-json=${runDir(h, queued.body.id)}`)
    assert.equal(await readFile(fileOf(h, queued.body.id), 'utf8'), 'Special instructions:\nconfirmed text\n')
    assert.deepEqual((await requestOf(h, queued.body.id)).extraInstructions, { source: 'review', standing: null, special: 'confirmed text' })
  } finally {
    await h.cleanup()
  }
})

test('a start whose file cannot be written fails with nothing spawned, so no run ever carries the flag without its file', async () => {
  const { dir: home, cleanup } = await tempDir()
  const launch = fakeLaunch({ fs: { writeFile: async (path, text) => {
    if (path.endsWith('extra-instructions.txt')) throw new Error('ENOSPC: no space left on device')
    await writeFile(path, text)
  } } })
  const configPath = join(home, 'config.json')
  await writeFile(configPath, JSON.stringify({ repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }), 'utf8')
  await mkdir(join(home, 'state'), { recursive: true })
  const time = fakeTime()
  const server = await startServer({ home, port: 0, runner: fixtureRunner().runner, clock: time.clock, timers: time.timers, timeZone: scenario.timeZone, configPath, cachePath: join(home, 'state', 'cache.sqlite'), stateDir: join(home, 'state'), publicDir: join(home, 'public'), launch: launch.deps, log: () => {}, pageSize: scenario.pageSize })
  try {
    await fetch(`${server.url}/api/refresh`, { method: 'POST', headers: { Origin: server.url } })
    await server.poller.idle()
    const answer = await fetch(`${server.url}/api/prs/113/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: server.url, 'X-Pit-View-Token': server.token }, body: JSON.stringify({ repo: scenario.repo, extraInstructions: 'skip fixtures' }) })
    const run = await answer.json() as RunView
    assert.equal(run.status, 'failed')
    assert.equal(run.note, 'spawnFailed: ENOSPC: no space left on device')
    assert.equal(launch.children.length, 0)
  } finally {
    await server.close()
    await cleanup()
  }
})

test('the runs list and the Agent cell carry the standing and the special instructions used, each by name, and a run from before the field reads as none', async () => {
  const h = await setup({ extraReviewInstructions: 'standing words' })
  try {
    const started = await start(h, 113, { standingInstructions: 'standing words', extraInstructions: tricky })
    const recorded = { source: 'review', standing: 'standing words', special: tricky }
    assert.deepEqual((await cellOf(h, 113)).extraInstructions, recorded)
    const runs = await (await fetch(`${h.server.url}/api/prs/113/runs`)).json() as RunView[]
    assert.deepEqual(runs[0]?.extraInstructions, recorded)
    await stop(h, started.body.id)
    assert.deepEqual(h.server.cache.getRun(Number(started.body.id))?.extraInstructions, recorded)
  } finally {
    await h.cleanup()
  }
})

test('a cache from before version 15 gains the column and keeps its runs, which read as having none', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'cache.sqlite')
    const first = openCache({ path, clock: fakeTime().clock })
    const made = first.createRun({ repo: scenario.repo, number: 113, command: 'review-pr', args: ['113'], label: 'Review', runner: 'claude', cwd: '~/dev/orbit', sessionId: null, pid: null, pidStartedAt: null, startedAt: scenario.now, lastStepAt: null, step: null, stepState: null, finishedAt: scenario.now, status: 'done', result: null, note: null, costUsd: null, resume: null }, (id) => `~/runs/${id}`)
    first.close()
    const old = new DatabaseSync(path)
    old.exec('ALTER TABLE runs DROP COLUMN extra_instructions')
    old.exec('UPDATE meta SET value = \'14\' WHERE key = \'schemaVersion\'')
    old.close()
    const again = openCache({ path, clock: fakeTime().clock })
    try {
      assert.equal(again.getRun(made.id)?.extraInstructions, null)
      assert.deepEqual(again.updateRun(made.id, { extraInstructions: { source: 'review', standing: 'x', special: 'y' } }).extraInstructions, { source: 'review', standing: 'x', special: 'y' })
      assert.equal(again.db.prepare('SELECT value FROM meta WHERE key = \'schemaVersion\'').get()?.value, String(schemaVersion))
    } finally {
      again.close()
    }
  } finally {
    await cleanup()
  }
})

test('a row recorded before standing and special instructions were told apart reads as the one it was, and a damaged row reads as none', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const cache = openCache({ path: join(dir, 'cache.sqlite'), clock: fakeTime().clock })
    try {
      const made = cache.createRun({ repo: scenario.repo, number: 113, command: 'review-pr', args: ['113', flag], label: 'Review', runner: 'claude', cwd: '~/dev/orbit', sessionId: null, pid: null, pidStartedAt: null, startedAt: scenario.now, lastStepAt: null, step: null, stepState: null, finishedAt: scenario.now, status: 'done', result: null, note: null, costUsd: null, resume: null }, (id) => `~/runs/${id}`)
      const stored: [string, unknown][] = [
        ['{"text":"from settings","source":"default"}', { source: 'review', standing: 'from settings', special: null }],
        ['{"text":"typed then","source":"box"}', { source: 'review', standing: null, special: 'typed then' }],
        ['{"text":"the prompt","source":"relevancy"}', { source: 'relevancy', text: 'the prompt' }],
        ['{"source":"review","standing":"a","special":null}', { source: 'review', standing: 'a', special: null }],
        ['{"source":"review","standing":null,"special":null}', null],
        ['{"text":"x","source":"elsewhere"}', null],
        ['{"source":"review","standing":7,"special":"b"}', { source: 'review', standing: null, special: 'b' }],
        ['not json', null],
        ['[]', null],
      ]
      for (const [column, read] of stored) {
        cache.db.prepare('UPDATE runs SET extra_instructions = ? WHERE id = ?').run(column, made.id)
        assert.deepEqual(cache.getRun(made.id)?.extraInstructions, read, column)
      }
    } finally {
      cache.close()
    }
  } finally {
    await cleanup()
  }
})

// unattended runs, through the scheduler

const schedulerSetup = async (auto: Partial<AutoReviewSettings>, config: Partial<Config>, fs: Partial<LauncherFs> = {}): Promise<Harness> => {
  const { dir: home, cleanup: removeHome } = await tempDir()
  const clone = join(home, 'dev', 'orbit')
  await mkdir(clone, { recursive: true })
  const configPath = join(home, '.config', 'pit-view', 'config.json')
  await mkdir(dirname(configPath), { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit', maxConcurrentReviews: 50, autoReview: { ...defaultAutoReview(), enabled: true, concurrency: 50, ...auto }, ...config }), 'utf8')
  const stateDir = join(home, '.local', 'state', 'pit-view')
  const time = fakeTime(scenario.now)
  const gates = new Map<string, Gate>()
  const logs: string[] = []
  const launch = fakeLaunch({ fs: { ...gatedFs(gates), ...fs } })
  const realGit = launch.deps.git
  launch.deps.git = async (args, options) => {
    if (args[2] === 'fetch') await passGate(gates, 'fetch')
    if (args[2] === 'worktree' && args[3] === 'add') await passGate(gates, 'add')
    if (args[2] === 'rev-parse') await passGate(gates, 'rev-parse')
    if (args[2] === 'fetch' || args[2] === 'worktree') {
      if (args[2] === 'worktree' && args[3] === 'add') await mkdir(args[6] as string, { recursive: true })
      return { code: 0, stdout: '', stderr: '' }
    }
    return realGit(args, options)
  }
  const server = await startServer({ home, port: 0, runner: fixtureRunner().runner, clock: time.clock, timers: time.timers, timeZone: scenario.timeZone, configPath, cachePath: join(stateDir, 'cache.sqlite'), stateDir, publicDir: join(home, 'public'), launch: launch.deps, log: (line) => logs.push(line), pageSize: scenario.pageSize })
  await server.scheduler.idle()
  return { server, launch, home, stateDir, time, gates, logs, cleanup: async () => {
    await server.close()
    await removeHome()
  } }
}

const tick = async (h: Harness): Promise<void> => {
  h.time.advance(15 * 60_000)
  await h.server.scheduler.idle()
}

test('an unattended review of someone else\'s PR or the viewer\'s own takes the standing instructions, recorded as such, on the current text', async () => {
  const h = await schedulerSetup({ others: true, own: true }, { extraReviewInstructions: 'skip fixtures' })
  try {
    await tick(h)
    const runs = h.server.cache.allRuns().filter((run) => run.origin === 'auto' && run.status === 'running')
    assert.ok(runs.length >= 2, `${runs.length} runs`)
    for (const run of runs) {
      assert.deepEqual(run.args, [String(run.number), '--tandem', '--no-post', flag])
      assert.deepEqual(run.extraInstructions, { source: 'review', standing: 'skip fixtures', special: null })
      assert.equal(await readFile(fileOf(h, run.id), 'utf8'), 'Standing instructions:\nskip fixtures\n')
      assert.deepEqual((await requestOf(h, run.id)).extraInstructions, { source: 'review', standing: 'skip fixtures', special: null })
    }
    for (const child of h.launch.children) {
      await assertTandemUnder(child, 'skip fixtures')
      assertNotOnCommandLine(child, ['skip fixtures'])
    }
  } finally {
    await h.cleanup()
  }
})

test('a queued unattended review takes the text in effect when it starts, and takes none once the default is cleared', async () => {
  const h = await schedulerSetup({ others: true, own: false, concurrency: 1 }, { extraReviewInstructions: 'skip fixtures', maxConcurrentReviews: 1 })
  try {
    await tick(h)
    const first = h.server.cache.allRuns().find((run) => run.origin === 'auto' && run.status === 'running')
    const waiting = h.server.cache.allRuns().find((run) => run.origin === 'auto' && run.status === 'queued')
    assert.ok(first && waiting)
    assert.deepEqual(waiting.extraInstructions, { source: 'review', standing: 'skip fixtures', special: null })
    const stored = await send(h, 'GET', '/api/config')
    assert.equal((await send(h, 'PUT', '/api/config', { ...stored.body, extraReviewInstructions: '' })).status, 200)
    await stop(h, first.id)
    await tick(h)
    const started = h.server.cache.getRun(waiting.id)
    assert.equal(started?.status, 'running')
    assert.deepEqual(started?.args, [String(waiting.number), '--tandem', '--no-post'])
    assert.equal(started?.extraInstructions, null)
    assert.equal(await exists(fileOf(h, waiting.id)), false)
  } finally {
    await h.cleanup()
  }
})

test('an unattended Dependabot sweep takes no extra instructions', async () => {
  const h = await schedulerSetup({ others: false, own: false, dependabot: true }, { extraReviewInstructions: 'skip fixtures' })
  try {
    await tick(h)
    const sweeps = h.server.cache.allSweeps().filter((sweep) => sweep.origin === 'auto')
    assert.equal(sweeps.length, 1)
    assert.equal(sweeps[0]?.args.includes(flag), false)
    const child = h.launch.children.at(-1) as FakeChild
    assert.doesNotMatch(claudeRequest(child), /--extra-instructions/)
    assert.equal(await exists(join(h.stateDir, 'sweeps', String(sweeps[0]?.id), 'extra-instructions.txt')), false)
  } finally {
    await h.cleanup()
  }
})

// the standing instructions at the spawn: a scheduled start has awaits ahead of its spawn (the fetch, the add, the run directory, and its own file writes), and a save during any of them reaches the process it starts

const armGate = (h: Harness, step: string): { entered: () => Promise<void>, release: () => void } => {
  const release = Promise.withResolvers<void>()
  let entered = false
  h.gates.set(step, { enter: () => { entered = true }, release: release.promise })
  return { entered: () => waitFor(() => entered), release: release.resolve }
}

const saveDefault = async (h: Harness, text: string): Promise<void> => {
  const stored = await send(h, 'GET', '/api/config')
  assert.equal((await send(h, 'PUT', '/api/config', { ...stored.body, extraReviewInstructions: text })).status, 200)
}

// a scheduled start, held at one step while something is saved, and then let go
const startWhileHeld = async (h: Harness, step: string, save: () => Promise<void>, trigger: () => void = () => h.time.advance(15 * 60_000)): Promise<void> => {
  const gate = armGate(h, step)
  trigger()
  await gate.entered()
  await save()
  gate.release()
  await h.server.scheduler.idle()
}

const childOf = (h: Harness, id: number): FakeChild => {
  const child = h.launch.children.find((candidate) => dirname(candidate.request.stdoutPath) === runDir(h, id))
  assert.ok(child, `run ${id} was spawned`)
  return child
}

const autoRunning = (h: Harness): Run[] => h.server.cache.allRuns().filter((run) => run.origin === 'auto' && run.status === 'running')

// every record of what a run was spawned under, each against the one text expected: its arguments in the row, the process, and request.json, the file's bytes, and the column
const assertSpawnedUnder = async (h: Harness, run: Run | undefined, text: string | null, before: readonly string[] = [String(run?.number), '--tandem', '--no-post'], runner: 'claude' | 'codex' = 'claude'): Promise<void> => {
  assert.ok(run)
  const stored = h.server.cache.getRun(run.id)
  assert.equal(stored?.status, 'running')
  const args = text === null ? [...before] : [...before, flag]
  assert.deepEqual(stored?.args, args)
  assert.deepEqual(stored?.extraInstructions, text === null ? null : { source: 'review', standing: text, special: null })
  const child = childOf(h, run.id)
  // a review in tandem spawns the conductor, whose plan carries the text to each reviewer and the consolidator
  if (args.includes('--tandem')) {
    assert.equal(child.request.command, process.execPath)
    if (text === null) assert.equal(await exists(fileOf(h, run.id)), false)
    else assert.equal(await readFile(fileOf(h, run.id), 'utf8'), `Standing instructions:\n${text}\n`)
    const record = await requestOf(h, run.id)
    assert.deepEqual(record.args, args)
    assert.deepEqual(record.argv, [process.execPath, conductorFile, runDir(h, run.id), ...args.includes('--no-post') ? ['--no-post'] : []])
    assert.deepEqual(child.request.args, (record.argv as string[]).slice(1))
    await assertTandemUnder(child, text, 'Standing instructions:', ['old text', 'new text'].filter((other) => text === null || (other !== text && !text.includes(other))))
    assertNotOnCommandLine(child, text === null ? ['old text', 'new text'] : [text, 'old text', 'new text'])
    if (text === null) assert.equal(Object.hasOwn(record, 'extraInstructions'), false)
    else assert.deepEqual(record.extraInstructions, { source: 'review', standing: text, special: null })
    return
  }
  const line = `review-pr ${args.join(' ')} --emit-json=${runDir(h, run.id)}`
  assert.equal(child.request.command, runner)
  assert.equal(runner === 'codex' ? codexRequest(child) : claudeRequest(child), runner === 'codex' ? `$${line}` : `/${line}`)
  if (text === null) assert.equal(await exists(fileOf(h, run.id)), false)
  else assert.equal(await readFile(fileOf(h, run.id), 'utf8'), `Standing instructions:\n${text}\n`)
  const record = await requestOf(h, run.id)
  assert.deepEqual(record.args, args)
  // the whole argument list of each runner, written out here from its fixed flags and this run's own values, never read back from what was spawned; the record in request.json must equal it
  const prompt = `${runner === 'codex' ? '$' : '/'}${line}`
  if (runner === 'claude') {
    assert.deepEqual(record.argv, ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'sonnet', '--session-id', '00000000-0000-4000-8000-000000000001', '--permission-mode', 'auto', '--add-dir', join(h.home, 'agents')])
    assert.deepEqual(child.request.args, (record.argv as string[]).slice(1))
  } else {
    const argv = record.argv as string[]
    // every entry of the Codex list is written out: the fixed head, the network setting, five writable-root pairs (the fake git answers the second root with its own text), and the prompt last; an added or changed argument anywhere changes the length or an entry
    assert.equal(argv.length, 20)
    assert.deepEqual(argv.slice(0, 9), ['codex', 'exec', '--json', '-C', join(h.stateDir, 'worktrees', `run-${run.id}`), '-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true'])
    assert.deepEqual([argv[9], argv[11], argv[13], argv[15], argv[17]], Array(5).fill('--add-dir'))
    assert.equal(argv[10], join(h.home, 'dev', 'orbit', '.git'))
    assert.equal(argv[12], 'origin\tgit@github.com:octo-example/orbit.git (fetch)\norigin\tgit@github.com:octo-example/orbit.git (push)')
    assert.deepEqual([argv[14], argv[16], argv[18]], [join(h.stateDir, 'runs', String(run.id)), join(h.home, 'agents', 'output'), join(h.home, 'agents', 'worktrees')])
    assert.equal(argv[19], `${prompt}\n\nNote: ~/agents/output resolves to ${join(h.home, 'agents', 'output')}. Write report files at that resolved path; file patches through the symlink are refused.`)
    assert.deepEqual(child.request.args, argv.slice(1))
  }
  // the text itself, the old one as well, is nowhere a process can see it but the file
  assertNotOnCommandLine(child, text === null ? ['old text', 'new text'] : [text, ...['old text', 'new text'].filter((other) => other !== text && !text.includes(other))])
  if (text === null) assert.equal(Object.hasOwn(record, 'extraInstructions'), false)
  else assert.deepEqual(record.extraInstructions, { source: 'review', standing: text, special: null })
}

const onePerTick = { others: true, own: false, concurrency: 1 } as const

for (const step of ['fetch', 'add']) {
  test(`a default changed while the worktree's ${step} is held: the scheduled run spawns under the new text`, async () => {
    const h = await schedulerSetup(onePerTick, { extraReviewInstructions: 'old text' })
    try {
      await startWhileHeld(h, step, () => saveDefault(h, 'new text'))
      assert.equal(h.launch.children.length, 1)
      await assertSpawnedUnder(h, autoRunning(h)[0], 'new text')
      assert.equal(h.launch.children.some((child) => child.writes.join('\n').includes('old text')), false)
    } finally {
      await h.cleanup()
    }
  })

  test(`a default cleared while the worktree's ${step} is held: the scheduled run spawns with no flag, no file, no record key, and a null column`, async () => {
    const h = await schedulerSetup(onePerTick, { extraReviewInstructions: 'old text' })
    try {
      await startWhileHeld(h, step, () => saveDefault(h, ''))
      await assertSpawnedUnder(h, autoRunning(h)[0], null)
    } finally {
      await h.cleanup()
    }
  })

  test(`a default set while the worktree's ${step} is held: the scheduled run built with none spawns with the flag and the file`, async () => {
    const h = await schedulerSetup(onePerTick, {})
    try {
      await startWhileHeld(h, step, () => saveDefault(h, 'new text'))
      await assertSpawnedUnder(h, autoRunning(h)[0], 'new text')
    } finally {
      await h.cleanup()
    }
  })
}

// a scheduled human review is a tandem on Claude, so a Codex command line is reached by a queued row that is not one, started the way the scheduler starts a row
const codexRow = async (h: Harness, save: () => Promise<void>): Promise<Run | undefined> => {
  const tick = h.server.cache.createTick(scenario.repo)
  const request = { repo: scenario.repo, number: 900, command: 'review-pr', args: ['900', '--no-post'], label: 'Review', runner: 'codex' as const }
  const row = h.server.launcher.queueScheduled(request, join(h.home, 'dev', 'orbit'), { tick: tick.id, reason: 'new', headOid: 'abc1234', posting: false })
  const gate = armGate(h, 'rev-parse')
  const starting = h.server.launcher.startScheduled(row.id, request, { args: request.args, posting: false }, async () => join(h.stateDir, 'worktrees', `run-${row.id}`))
  await gate.entered()
  await save()
  gate.release()
  await starting
  return h.server.cache.getRun(row.id) ?? undefined
}

test('a default changed during the launch\'s own last git step reaches a Codex command line, in its argv and in request.json', async () => {
  const h = await schedulerSetup(onePerTick, { extraReviewInstructions: 'old text' })
  try {
    await assertSpawnedUnder(h, await codexRow(h, () => saveDefault(h, 'new text')), 'new text', ['900', '--no-post'], 'codex')
  } finally {
    await h.cleanup()
  }
})

test('a default cleared during the launch\'s own last git step takes the flag off a Codex command line', async () => {
  const h = await schedulerSetup(onePerTick, { extraReviewInstructions: 'old text' })
  try {
    await assertSpawnedUnder(h, await codexRow(h, () => saveDefault(h, '')), null, ['900', '--no-post'], 'codex')
  } finally {
    await h.cleanup()
  }
})

const duringWrites: { name: string, step: string, from: string, to: string, expected: string | null }[] = [
  { name: 'changed while its file is written', step: 'extra-instructions.txt', from: 'old text', to: 'new text', expected: 'new text' },
  { name: 'cleared while its file is written', step: 'extra-instructions.txt', from: 'old text', to: '', expected: null },
  { name: 'changed while request.json is written', step: 'request.json', from: 'old text', to: 'new text', expected: 'new text' },
  { name: 'cleared while request.json is written', step: 'request.json', from: 'old text', to: '', expected: null },
  { name: 'set while request.json is written', step: 'request.json', from: '', to: 'new text', expected: 'new text' },
]

for (const { name, step, from, to, expected } of duringWrites) {
  test(`a default ${name}, after the last git step: the launch writes again, and what it spawns under is the text now in effect`, async () => {
    const h = await schedulerSetup(onePerTick, { extraReviewInstructions: from })
    try {
      await startWhileHeld(h, step, () => saveDefault(h, to))
      assert.equal(h.launch.children.length, 1)
      await assertSpawnedUnder(h, autoRunning(h)[0], expected)
    } finally {
      await h.cleanup()
    }
  })
}

test('a file that cannot be taken away when the default is cleared at the last moment fails the start with nothing spawned', async () => {
  const h = await schedulerSetup(onePerTick, { extraReviewInstructions: 'old text' }, { rm: async (path) => {
    if (path.endsWith('extra-instructions.txt')) throw new Error('EACCES: permission denied')
    await systemFs.rm(path)
  } })
  try {
    const gate = armGate(h, 'request.json')
    h.time.advance(15 * 60_000)
    await gate.entered()
    const id = autoRunning(h)[0]?.id
    await saveDefault(h, '')
    gate.release()
    await h.server.scheduler.idle()
    assert.equal(h.launch.children.length, 0)
    const run = h.server.cache.getRun(Number(id))
    assert.equal(run?.status, 'failed')
    assert.equal(run?.note, 'spawnFailed: EACCES: permission denied')
  } finally {
    await h.cleanup()
  }
})

const whileWaiting: { name: string, queuedUnder: string, whileQueued: string, whileHeld: string, expected: string | null }[] = [
  { name: 'changed twice', queuedUnder: 'first text', whileQueued: 'second text', whileHeld: 'third text', expected: 'third text' },
  { name: 'cleared while held', queuedUnder: 'first text', whileQueued: 'second text', whileHeld: '', expected: null },
  { name: 'set while held', queuedUnder: '', whileQueued: '', whileHeld: 'third text', expected: 'third text' },
]

for (const { name, queuedUnder, whileQueued, whileHeld, expected } of whileWaiting) {
  test(`a row queued by an earlier tick, with its default ${name}: it spawns under the text in effect at its spawn`, async () => {
    const h = await schedulerSetup(onePerTick, { extraReviewInstructions: queuedUnder, maxConcurrentReviews: 1 })
    try {
      await tick(h)
      const first = autoRunning(h)[0]
      const waiting = h.server.cache.allRuns().find((run) => run.origin === 'auto' && run.status === 'queued')
      assert.ok(first && waiting)
      if (whileQueued !== queuedUnder) await saveDefault(h, whileQueued)
      await stop(h, first.id)
      await startWhileHeld(h, 'fetch', () => saveDefault(h, whileHeld))
      await assertSpawnedUnder(h, h.server.cache.getRun(waiting.id) ?? undefined, expected)
    } finally {
      await h.cleanup()
    }
  })
}

test('a retry of a failed scheduled run spawns under the default in effect at its spawn, not its first attempt\'s', async () => {
  // a daily limit above the first attempts and their retries together, so every failed run is retried in one tick
  const h = await schedulerSetup({ others: true, own: false, concurrency: 50, dailyLimit: 100 }, { extraReviewInstructions: 'first text' })
  try {
    await tick(h)
    const failed = autoRunning(h)
    assert.ok(failed.length > 0)
    for (const child of [...h.launch.children]) child.exit(1)
    for (const run of failed) assert.equal((await h.server.launcher.settled(run.id)).status, 'failed')
    await startWhileHeld(h, 'fetch', () => saveDefault(h, 'second text'))
    const retries = autoRunning(h)
    assert.deepEqual(retries.map((run) => run.number).sort(), failed.map((run) => run.number).sort())
    for (const run of retries) await assertSpawnedUnder(h, run, 'second text')
    // the first attempt's record stays as it was, for that run alone
    assert.deepEqual((await requestOf(h, failed[0]?.id)).extraInstructions, { source: 'review', standing: 'first text', special: null })
    assert.equal(await readFile(fileOf(h, failed[0]?.id), 'utf8'), 'Standing instructions:\nfirst text\n')
  } finally {
    await h.cleanup()
  }
})

test('Run now takes the default in effect at the spawn, as a tick does', async () => {
  const h = await schedulerSetup(onePerTick, { extraReviewInstructions: 'old text' })
  try {
    await startWhileHeld(h, 'fetch', () => saveDefault(h, 'new text'), () => assert.equal(h.server.scheduler.runNow()?.started, true))
    await assertSpawnedUnder(h, autoRunning(h)[0], 'new text')
  } finally {
    await h.cleanup()
  }
})

test('a start the cap takes back and a later start under no text: the file its first launch wrote is gone, and it spawns with none', async () => {
  const h = await schedulerSetup(onePerTick, { extraReviewInstructions: 'old text', maxConcurrentReviews: 2 })
  try {
    h.server.poller.refresh('manual')
    await h.server.poller.idle()
    const manual = await start(h, 106, { extraInstructions: '' })
    await startWhileHeld(h, 'fetch', async () => {
      const stored = await send(h, 'GET', '/api/config')
      assert.equal((await send(h, 'PUT', '/api/config', { ...stored.body, maxConcurrentReviews: 1 })).status, 200)
    })
    const queued = h.server.cache.allRuns().filter((run) => run.origin === 'auto' && run.status === 'queued')
    const back = (await Promise.all(queued.map(async (run) => await exists(fileOf(h, run.id)) ? run : null))).find((run) => run !== null)
    assert.ok(back, 'the row is queued again, with the file its launch wrote')
    assert.equal(await readFile(fileOf(h, back.id), 'utf8'), 'Standing instructions:\nold text\n')
    assert.equal(h.launch.children.length, 1)
    await saveDefault(h, '')
    await stop(h, manual.body.id)
    await tick(h)
    await assertSpawnedUnder(h, h.server.cache.getRun(back.id) ?? undefined, null)
  } finally {
    await h.cleanup()
  }
})

test('a default and a posting switch both changed while held: the run spawns under both, with the flag after --no-post, and every record agrees', async () => {
  const h = await schedulerSetup({ ...onePerTick, post: { others: true, dependabot: false } }, { extraReviewInstructions: 'old text' })
  try {
    await startWhileHeld(h, 'fetch', async () => {
      const stored = await send(h, 'GET', '/api/config')
      const auto = stored.body.autoReview as AutoReviewSettings
      assert.equal((await send(h, 'PUT', '/api/config', { ...stored.body, extraReviewInstructions: 'new text', autoReview: { ...auto, post: { others: false, dependabot: false } } })).status, 200)
    })
    const run = autoRunning(h)[0]
    await assertSpawnedUnder(h, run, 'new text')
    assert.equal(run?.posting, false)
  } finally {
    await h.cleanup()
  }
})

// a manual start answers to no default

const manualHeld: { name: string, ask: Record<string, unknown>, before: string, during: string, expected: { file: string, record: Record<string, unknown> } | null }[] = [
  { name: 'special instructions typed for it keep their text when the standing instructions change', ask: { extraInstructions: 'confirmed text' }, before: 'old text', during: 'new text', expected: { file: 'Special instructions:\nconfirmed text\n', record: { source: 'review', standing: null, special: 'confirmed text' } } },
  { name: 'standing instructions it confirmed stand when they are changed', ask: { standingInstructions: 'old text' }, before: 'old text', during: 'new text', expected: { file: 'Standing instructions:\nold text\n', record: { source: 'review', standing: 'old text', special: null } } },
  { name: 'both, confirmed, stand when the standing instructions are cleared', ask: { standingInstructions: 'old text', extraInstructions: 'confirmed text' }, before: 'old text', during: '', expected: { file: 'Standing instructions:\nold text\n\nSpecial instructions:\nconfirmed text\n', record: { source: 'review', standing: 'old text', special: 'confirmed text' } } },
  { name: 'omitted standing instructions stay out when they are changed', ask: {}, before: 'old text', during: 'new text', expected: null },
  { name: 'a confirmation that showed none stays without when standing instructions are set', ask: {}, before: '', during: 'new text', expected: null },
]

for (const { name, ask, before, during, expected } of manualHeld) {
  test(`a manual start held on its way to the spawn: ${name}`, async () => {
    const h = await setup({ extraReviewInstructions: before })
    try {
      const gate = armGate(h, '.write-probe')
      const starting = start(h, 113, ask)
      await gate.entered()
      await saveDefault(h, during)
      gate.release()
      const answer = await starting
      assert.equal(answer.body.status, 'running')
      assert.deepEqual(h.server.cache.getRun(Number(answer.body.id))?.extraInstructions ?? null, expected?.record ?? null)
      assert.deepEqual(answer.body.args, expected === null ? ['113'] : ['113', flag])
      assert.equal(claudeRequest(h.launch.children.at(-1) as FakeChild), `/review-pr 113${expected === null ? '' : ` ${flag}`} --emit-json=${runDir(h, answer.body.id)}`)
      if (expected === null) assert.equal(await exists(fileOf(h, answer.body.id)), false)
      else assert.equal(await readFile(fileOf(h, answer.body.id), 'utf8'), expected.file)
      const record = await requestOf(h, answer.body.id)
      if (expected === null) assert.equal(Object.hasOwn(record, 'extraInstructions'), false)
      else assert.deepEqual(record.extraInstructions, expected.record)
    } finally {
      await h.cleanup()
    }
  })
}

test('a manual start from the queue, held at its launch: the text confirmed for it stands', async () => {
  const h = await setup({ maxConcurrentReviews: 1, extraReviewInstructions: 'old text' })
  try {
    const running = await start(h, 106)
    const queued = await start(h, 113, { extraInstructions: 'confirmed text' })
    assert.equal(queued.body.status, 'queued')
    const gate = armGate(h, '.write-probe')
    await stop(h, running.body.id)
    await gate.entered()
    await saveDefault(h, 'new text')
    gate.release()
    await waitFor(() => h.launch.children.length === 2)
    assert.equal(claudeRequest(h.launch.children.at(-1) as FakeChild), `/review-pr 113 ${flag} --emit-json=${runDir(h, queued.body.id)}`)
    assert.equal(await readFile(fileOf(h, queued.body.id), 'utf8'), 'Special instructions:\nconfirmed text\n')
    assert.deepEqual((await requestOf(h, queued.body.id)).extraInstructions, { source: 'review', standing: null, special: 'confirmed text' })
    assert.deepEqual(h.server.cache.getRun(Number(queued.body.id))?.extraInstructions, { source: 'review', standing: null, special: 'confirmed text' })
  } finally {
    await h.cleanup()
  }
})

// what takes no text stays that way when a default is set while it is held

test('a scheduled sweep held at its fetch while a default is set takes no flag, no file, and no record key', async () => {
  const h = await schedulerSetup({ others: false, own: false, dependabot: true }, {})
  try {
    await startWhileHeld(h, 'fetch', () => saveDefault(h, 'new text'))
    const sweep = h.server.cache.allSweeps().find((row) => row.origin === 'auto')
    assert.equal(sweep?.status, 'running')
    assert.equal(sweep?.args.includes(flag), false)
    const dir = join(h.stateDir, 'sweeps', String(sweep?.id))
    assert.doesNotMatch(claudeRequest(h.launch.children.at(-1) as FakeChild), /--extra-instructions/)
    assert.equal(await exists(join(dir, 'extra-instructions.txt')), false)
    assert.equal(Object.hasOwn(JSON.parse(await readFile(join(dir, 'request.json'), 'utf8')) as object, 'extraInstructions'), false)
  } finally {
    await h.cleanup()
  }
})

test('a scheduled Dependabot review held on its way to the spawn while a default is set takes no flag, since its command does not read one', async () => {
  const h = await schedulerSetup({ others: false, own: false, dependabot: true }, {})
  try {
    const tickRow = h.server.cache.createTick(scenario.repo)
    const request = { repo: scenario.repo, number: 900, command: 'review-dependabot', args: ['900', '--no-post'], label: 'Review' }
    const row = h.server.launcher.queueScheduled(request, join(h.home, 'dev', 'orbit'), { tick: tickRow.id, reason: 'dependabot', headOid: 'abc1234', posting: false })
    const gate = armGate(h, 'request.json')
    const starting = h.server.launcher.startScheduled(row.id, request, { args: request.args, posting: false }, async () => join(h.home, 'dev', 'orbit'))
    await gate.entered()
    await saveDefault(h, 'new text')
    gate.release()
    const started = await starting
    assert.equal(started?.status, 'running')
    assert.deepEqual(started?.args, ['900', '--no-post'])
    assert.equal(started?.extraInstructions, null)
    assert.equal(await exists(fileOf(h, row.id)), false)
  } finally {
    await h.cleanup()
  }
})

test('a Dependabot review row the scheduler starts from its queue takes no standing instructions, whatever Settings holds', async () => {
  const h = await schedulerSetup(onePerTick, { extraReviewInstructions: 'skip fixtures' })
  try {
    // #114 is the fixtures' Dependabot PR; its row is queued as the scheduler queues a review, and the scheduler's own pass starts it once a listing has completed
    h.server.poller.refresh('manual')
    await h.server.poller.idle()
    const tickRow = h.server.cache.createTick(scenario.repo)
    const request = { repo: scenario.repo, number: 114, command: 'review-dependabot', args: ['114', '--no-post'], label: 'Review', runner: 'claude' as const }
    const row = h.server.launcher.queueScheduled(request, join(h.home, 'dev', 'orbit'), { tick: tickRow.id, reason: 'new', headOid: 'abc1234', posting: false })
    await tick(h)
    const started = h.server.cache.getRun(row.id)
    assert.equal(started?.status, 'running')
    assert.equal(started?.args.includes(flag), false)
    assert.equal(started?.extraInstructions, null)
    assert.equal(await exists(fileOf(h, row.id)), false)
    assert.doesNotMatch(claudeRequest(childOf(h, row.id)), /--extra-instructions/)
    assert.equal(Object.hasOwn(await requestOf(h, row.id), 'extraInstructions'), false)
  } finally {
    await h.cleanup()
  }
})

// what Pit View itself writes down of the text

test('Pit View\'s own log never carries the text of a manual or a scheduled run, only the flag', async () => {
  const manual = await setup({ extraReviewInstructions: 'standing words' })
  try {
    const answer = await start(manual, 113, { standingInstructions: 'standing words', extraInstructions: 'typed words' })
    assert.equal(answer.body.status, 'running')
    await stop(manual, answer.body.id)
    assert.ok(manual.logs.some((line) => line.includes(flag)))
    for (const line of manual.logs) assert.doesNotMatch(line, /typed words|standing words/)
  } finally {
    await manual.cleanup()
  }
  const scheduled = await schedulerSetup(onePerTick, { extraReviewInstructions: 'old words' })
  try {
    await startWhileHeld(scheduled, 'fetch', () => saveDefault(scheduled, 'new words'))
    assert.ok(scheduled.logs.some((line) => line.includes(flag)))
    for (const line of scheduled.logs) assert.doesNotMatch(line, /old words|new words/)
  } finally {
    await scheduled.cleanup()
  }
})

// the launcher that starts a tandem secondary, run for real against a fake gh and codex

const installTool = async (dir: string, name: string, body: string): Promise<void> => {
  await writeFile(join(dir, name), `#!/usr/bin/env bash\n${body}\n`)
  await chmod(join(dir, name), 0o755)
}

const runSecondary = async (extra: string[]): Promise<{ code: number | null, stdout: string, stderr: string, prompt: string | null }> => {
  const { dir, cleanup } = await tempDir()
  try {
    const tools = join(dir, 'tools')
    await mkdir(tools)
    const agents = join(dir, 'agents')
    await mkdir(join(agents, 'prompts', 'review'), { recursive: true })
    for (const name of ['review-pr', 'review-stack', 'review-local', 'tandem']) await writeFile(join(agents, 'prompts', 'review', `${name}.md`), 'prompt\n')
    const source = await readFile(join(import.meta.dirname, '..', '..', 'bin', 'tandem-secondary'), 'utf8')
    const script = join(dir, 'tandem-secondary')
    // the deployed form of the placeholder, in this test's own folder alone
    await writeFile(script, source.split('{{HOME}}').join(dir))
    await chmod(script, 0o755)
    const worktree = join(dir, 'worktree')
    await mkdir(worktree)
    const git = (args: string[]): Promise<void> => new Promise((resolve, reject) => {
      const child = spawn('git', args, { cwd: worktree, env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.test', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.test' } })
      child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')}: ${code}`)))
    })
    await git(['init', '-q'])
    await git(['commit', '-q', '--allow-empty', '-m', 'x'])
    const sha = await new Promise<string>((resolve) => {
      const child = spawn('git', ['rev-parse', '--short', 'HEAD'], { cwd: worktree })
      let out = ''
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString()
      })
      child.on('exit', () => resolve(out.trim()))
    })
    const promptCopy = join(dir, 'prompt-seen.txt')
    await installTool(tools, 'gh', `case "$1 $2" in\n  "repo view") echo octo-example/orbit ;;\n  "pr view") echo '{"number":5,"baseRefName":"main"}' ;;\n  *) echo null ;;\nesac`)
    await installTool(tools, 'codex', `cat > '${promptCopy}'\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then printf 'Reviewed commit: x @ ${sha}\\n\\n## Summary\\n' > "$2"; fi; shift; done`)
    const instructions = join(dir, 'extra-instructions.txt')
    await writeFile(instructions, 'skip fixtures\n')
    const args = ['--mode', 'pr', '--target', '5', '--sha', sha, '--worktree', worktree, '--draft', join(agents, 'output', 'PR-5-codex.md'), ...extra.map((word) => word === 'FILE' ? instructions : word)]
    const child = spawn(script, args, { env: { PATH: `${tools}:${process.env.PATH ?? ''}`, HOME: dir } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    const code = await new Promise<number | null>((resolve) => child.on('exit', resolve))
    const prompt = await readFile(promptCopy, 'utf8').catch(() => null)
    return { code, stdout, stderr, prompt: prompt?.split(dir).join('<root>') ?? null }
  } finally {
    await cleanup()
  }
}

test('a launched tandem secondary is told to read the same file through the launcher, and is told nothing of it without the option', { timeout: 30_000 }, async () => {
  const given = await runSecondary(['--extra-instructions-file', 'FILE'])
  assert.equal(given.code, 0, given.stderr)
  assert.match(given.stdout, /tandem-secondary: ok /)
  assert.match(given.prompt ?? '', /Extra instructions: <root>\/extra-instructions\.txt\nRead <root>\/agents\/prompts\/review\/extra-instructions\.md in full and apply that file as it says\./)
  // the text itself is read from the file by the reviewer, never copied into its brief
  assert.equal(given.prompt?.includes('skip fixtures'), false)
  const without = await runSecondary([])
  assert.equal(without.code, 0, without.stderr)
  assert.equal(without.prompt?.includes('Extra instructions'), false)
  assert.equal(without.prompt?.includes('extra-instructions'), false)
})

test('the secondary launcher refuses a file that does not exist before it starts anything', { timeout: 30_000 }, async () => {
  const missing = await runSecondary(['--extra-instructions-file', '/nonexistent/extra-instructions.txt'])
  assert.equal(missing.code, 2)
  assert.match(missing.stderr, /error: no such extra instructions file: \/nonexistent\/extra-instructions\.txt/)
  assert.equal(missing.prompt, null)
})
