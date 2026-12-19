// test/handoff-server.test.ts
// handoffs through a started server (section 14 of DESIGN.md, Handoffs): a Fix and an Update session's end store the handoff their results name at the head each was written at, the PR's list and one handoff's view say when one was written at an older head than the PR's now, and Write handoff on a PR with no session assembles a generated pack from the invented Dispatch task, the PR's description, and its commits. Every repository, task, and line is invented
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { HandoffView } from '../src/handoffs.ts'
import { ask, startPlain } from './api-world.ts'
import { fakeDispatch, fakeDispatchUrl, fakeProject } from './dispatch-world.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeLaunch, fakeRunner, field, fixResult, fixtureRunner, ok, updateResult, waitFor } from './helpers.ts'

const repo = scenario.repo
// PR 101's head in the open-list fixture, and an older commit of it
const head101 = 'e37eacd2ed3b5053796e287306e816198192777d'
const older101 = '0123456789abcdef0123456789abcdef01234567'

// GitHub's answer to the pack's one read: the PR's description and its commits
const packAnswer = {
  data: {
    repository: {
      pullRequest: {
        title: 'fix(sync): ORB-251 retry webhook delivery with backoff',
        url: 'https://github.com/octo-example/orbit/pull/101',
        body: 'Invented description: webhook delivery retries with backoff.',
        headRefName: 'fix/webhook-retry',
        baseRefName: 'main',
        headRefOid: head101,
        author: { login: scenario.viewer },
        commits: { totalCount: 2, nodes: [
          { commit: { oid: older101, messageHeadline: 'Invented: add the retry loop', committedDate: '2026-10-24T09:00:00Z' } },
          { commit: { oid: head101, messageHeadline: 'Invented: back off between retries', committedDate: '2026-10-25T09:00:00Z' } },
        ] },
      },
    },
  },
}

const start = async () => {
  const world = fakeDispatch()
  const task = world.add({
    title: 'Invented webhook retries',
    body: 'Invented task body: deliveries must back off and give up after five tries.',
    externalTicket: { system: 'jira', key: 'orb-251', url: null },
    checklist: [{ id: 1, text: 'Invented: retries back off', position: 1, checked: false, checkedAt: null, checkedBy: null }],
  })
  const base = fixtureRunner()
  const graphql: string[] = []
  const runner = fakeRunner(async (args) => {
    const query = args[0] === 'api' && args[1] === 'graphql' ? field(args, 'query') ?? '' : ''
    if (query.includes('query HandoffPack')) {
      graphql.push(`HandoffPack ${field(args, 'number') ?? ''}`)
      return ok(JSON.stringify(packAnswer))
    }
    return base.runner(args)
  })
  const launch = fakeLaunch()
  const plain = await startPlain({ runner, config: { cloneDir: '~/dev/orbit', work: { dispatchUrl: fakeDispatchUrl, project: fakeProject } }, extra: { launch: launch.deps, dispatch: { fetch: world.fetch, socket: null } } })
  const reportsDir = join(plain.home, 'agents', 'output')
  await mkdir(reportsDir, { recursive: true })
  return { ...plain, world, task, launch, reportsDir, graphql }
}

type Rig = Awaited<ReturnType<typeof start>>

const cycle = async (r: Rig): Promise<void> => {
  await r.server.poller.idle()
  await ask(r.server.port, 'POST', '/api/refresh')
  await r.server.poller.idle()
  await r.server.work?.refresh()
}

const page = (r: Rig): Record<string, string> => ({ 'X-Pit-View-Token': r.server.token, Origin: r.server.url })
type ListAnswer = { head: string | null, handoffs: HandoffView[], offer: { mode: string, text: string } }
const list = async (r: Rig): Promise<ListAnswer> => JSON.parse((await ask(r.server.port, 'GET', '/api/prs/101/handoffs')).body) as ListAnswer

// one run of the command through the real launcher, ending with the handoff and result given
const runOnce = async (r: Rig, command: 'fix-pr' | 'update-pr', result: Record<string, unknown>, handoffText: string): Promise<void> => {
  const run = await r.server.launcher.start({ repo, number: 101, command, args: ['101'], label: command === 'fix-pr' ? 'Fix session' : 'Update branch' })
  const child = r.launch.children.at(-1)!
  if (command === 'fix-pr') await writeFile(join(r.reportsDir, 'FIX-101.md'), `PR: #101 \`fix/webhook-retry\` @ \`${head101.slice(0, 7)}\`\n`)
  // the run writes its handoff in its own run folder, while another session of the PR writes the shared file, which is never taken for the run's
  await writeFile(join(child.runDir, 'HANDOFF-101.md'), handoffText)
  await writeFile(join(r.reportsDir, 'HANDOFF-101.md'), '# Handoff: PR #101 another session\n')
  await child.result({ ...result, handoff: join(child.runDir, 'HANDOFF-101.md') })
  child.exit(0)
  const settled = await r.server.launcher.settled(run.id)
  assert.equal(settled.status, result.status, settled.note ?? '')
}

test('a Fix session\'s result names its handoff and it is stored at the head the session pushed; an Update session\'s that pushed nothing, at the head it read, and the list and the view say that one is at an older head', async () => {
  const r = await start()
  try {
    await cycle(r)
    const fixText = '# Handoff: PR #101 Invented\n\nPR: #101 `fix/webhook-retry` @ `e37eacd` into `main`\n\n## What was asked\n\nInvented: back off.\n'
    await runOnce(r, 'fix-pr', fixResult({ pushed: { branch: 'fix/webhook-retry', head: head101, commits: [{ sha: head101, subject: 'Invented: back off between retries' }] } }), fixText)
    await waitFor(() => r.server.handoffs?.list(repo, 101).length === 1)
    const updateText = '# Handoff: PR #101 Invented\n\nPR: #101 `fix/webhook-retry` @ `0123456` into `main`\n\n## Open questions\n\nInvented: which side of the conflict wins?\n'
    await runOnce(r, 'update-pr', updateResult({ status: 'needsInput', question: 'Invented: which side wins?', head: { sha: older101 }, pushed: null, notPushedReason: 'awaitingAnswer', method: 'rebase', conflicts: [], checks: [] }), updateText)
    await waitFor(() => r.server.handoffs?.list(repo, 101).length === 2)

    const answer = await list(r)
    assert.equal(answer.head, head101)
    assert.deepEqual(answer.handoffs.map((handoff) => [handoff.kind, handoff.command, handoff.headSha, handoff.current, handoff.sessionKey !== null]), [
      ['session', 'update-pr', older101, false, true],
      ['session', 'fix-pr', head101, true, true],
    ])
    // the Update session's handoff is linked to the PR's work item, as the Fix session's is
    assert.deepEqual(answer.handoffs.map((handoff) => handoff.dispatchId), [r.task.id, r.task.id])
    const [olderOne, currentOne] = answer.handoffs as [HandoffView, HandoffView]
    assert.match(olderOne.note ?? '', /^Written at an older head, 0123456; the PR's head is now e37eacd/)
    assert.equal(currentOne.note, null)

    // the view renders it as a report is rendered, and carries the note
    const view = await ask(r.server.port, 'GET', `/api/handoffs/${olderOne.id}`)
    assert.equal(view.status, 200)
    const shown = JSON.parse(view.body) as { name: string, raw: string, html: string, note: string | null, current: boolean }
    assert.equal(shown.raw, updateText)
    assert.match(shown.html, /<h2[^>]*>Open questions<\/h2>/)
    assert.equal(shown.current, false)
    assert.match(shown.note ?? '', /older head, 0123456/)
    assert.equal(shown.name, 'Handoff for #101 at 0123456')
    assert.equal(JSON.parse((await ask(r.server.port, 'GET', `/api/handoffs/${currentOne.id}`)).body).note, null)
    assert.equal((await ask(r.server.port, 'GET', '/api/handoffs/999')).status, 404)
  } finally {
    await r.cleanup()
  }
})

test('Write handoff on a PR with no session assembles a generated pack holding the task body, the PR description, and the commit list', async () => {
  const r = await start()
  try {
    await cycle(r)
    const before = await list(r)
    assert.deepEqual(before.offer, { mode: 'generated', text: 'Assembles a generated pack, since no session is linked to this PR.', sessionKey: null })
    // only the page writes one: no token, no answer
    assert.equal((await ask(r.server.port, 'POST', '/api/prs/101/handoffs', {}, '{}')).status, 403)
    assert.equal((await ask(r.server.port, 'POST', '/api/prs/101/handoffs', page(r), '{"why":1}')).status, 400)
    const written = await ask(r.server.port, 'POST', '/api/prs/101/handoffs', page(r), '{}')
    assert.equal(written.status, 201, written.body)
    const made = JSON.parse(written.body) as { mode: string, handoff: HandoffView }
    assert.deepEqual([made.mode, made.handoff.kind, made.handoff.headSha, made.handoff.current, made.handoff.dispatchId], ['generated', 'generated', head101, true, r.task.id])
    assert.deepEqual(r.graphql, ['HandoffPack 101'])
    const raw = (JSON.parse((await ask(r.server.port, 'GET', `/api/handoffs/${made.handoff.id}`)).body) as { raw: string }).raw
    assert.match(raw, new RegExp(`Dispatch task #${r.task.id}: Invented webhook retries \\(open, ticket orb-251\\)\\n\\nInvented task body: deliveries must back off and give up after five tries\\.`))
    assert.match(raw, /- \[ \] Invented: retries back off/)
    assert.match(raw, /## The PR description\n\nhttps:\/\/github\.com\/octo-example\/orbit\/pull\/101, opened by vera-quill\n\nInvented description: webhook delivery retries with backoff\./)
    assert.match(raw, /## Commits\n\n- `0123456` Invented: add the retry loop \(2026-10-24T09:00:00Z\)\n- `e37eacd` Invented: back off between retries \(2026-10-25T09:00:00Z\)/)
    assert.match(raw, /no session's context is in it \(no session is linked to this PR\)/)
    // Dispatch was asked for the one task
    assert.ok(r.world.calls.some((call) => call.method === 'GET' && call.path === `/api/tasks/${r.task.id}`))
    assert.equal((await list(r)).handoffs.length, 1)
  } finally {
    await r.cleanup()
  }
})
