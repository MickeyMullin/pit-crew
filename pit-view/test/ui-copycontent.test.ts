// test/ui-copycontent.test.ts
// the copy control beside each piece of the Agent drawer's own content (section 8 of DESIGN.md, Copying what the drawer shows), driven through the real public/drawer.ts on the fake document in test/fake-dom.ts: every control in each state of the drawer is pressed, and what reached the clipboard is compared with literals. Every PR, run, and text is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { OpenRow } from '../src/derive.ts'
import type { RouterView } from '../src/router.ts'
import type { AgentCell } from '../public/agent.ts'
import { createDrawer } from '../public/drawer.ts'
import { installClipboard, recordTimers } from './fake-clipboard.ts'
import type { Clipboard } from './fake-clipboard.ts'
import { installFakeBrowser, press, tick } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const head = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'
const repo = 'octo-example/orbit'
const standing = 'Read “docs/retry.md” first\n\n\tand keep the café naïve ✓\n'
const special = 'look at the retry loop\nskip <b>generated</b> files'
const prompt = 'Fix #101:\n\n- drop the old helper\n\t- and its test\n'

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const start = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'default', label: 'Re-review', button: 'Re-review PR', command: 'review-pr', args: ['101'], runners: ['claude', 'codex'],
  posts: { kind: 'review', text: 'Posts its report.' }, repo, viewer: 'viewer', unavailable: null, ...patch,
})

const cellOf = (patch: Record<string, unknown> = {}): AgentCell => ({
  state: 'done', label: 'Review', action: { kind: 'reReview', label: 'Re-review', command: 'review-pr', args: ['101'], runner: 'claude' }, starts: [],
  models: { claude: 'Sonnet', codex: 'Codex default' }, lastReviewAt: null, runId: 7, runner: 'claude', command: 'review-pr', args: ['101'], status: 'done',
  startedAt: '2026-10-28T14:00:00Z', lastStepAt: null, step: null, steps: [], tandem: false, commit: null, extraInstructions: null, origin: 'manual', queuedAt: null, posted: false,
  finishedAt: '2026-10-28T14:05:00Z', text: 'Clean', result: null, question: null, note: null, firstNote: null, resolvedByHand: false, resume: null, costUsd: null, postOffer: null, storedOffer: null, stackRun: null,
  ...patch,
} as unknown as AgentCell)

const runOf = (patch: Record<string, unknown>): Record<string, unknown> => ({
  id: 7, repo, number: 101, command: 'review-pr', args: ['101'], label: 'Review', runner: 'claude', status: 'done', result: null, note: null, resolvedByHand: false,
  startedAt: '2026-10-28T14:00:00Z', finishedAt: '2026-10-28T14:05:00Z', costUsd: null, extraInstructions: null, origin: 'manual', models: null, steps: [], tandem: false, ...patch,
})

const consolidation = {
  schema: 'pit-view/consolidation@1',
  findings: [
    { slot: 1, summary: 'Retry loop never backs off', original: 'P2', final: 'P2', disposition: 'kept', mergedInto: null, refutation: null },
    { slot: 1, summary: 'Unused import', original: 'P3', final: null, disposition: 'dropped', mergedInto: null, refutation: { file: 'src/retry.ts', line: 4, quote: 'x', reason: 'The backoff helper uses it.' } },
  ],
}

type Page = {
  root: FakeElement
  byKey: (key: string) => FakeElement
  // every control in the drawer now, pressed in turn: its focus key, its name, and what it put on the clipboard
  copyAll: () => Promise<Record<string, [string, string]>>
  said: string[]
  clipboard: Clipboard
  patch: (cell: AgentCell) => void
}

const withDrawer = async (first: AgentCell, check: (page: Page) => Promise<void>, { runs = [], router = null }: { runs?: unknown[], router?: RouterView | null } = {}): Promise<void> => {
  const said: string[] = []
  const clipboard: Clipboard = { written: [], refuse: false }
  const fake = installFakeBrowser((async (input: string) => json(String(input).endsWith('/runs') ? runs : [])) as typeof fetch)
  const recorded = recordTimers()
  const restore = installClipboard(clipboard, fake.document as unknown as { execCommand?: (command: string) => boolean })
  try {
    let cell = first
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const row = (): OpenRow => ({
      number: 101, section: 'mine', url: `https://example.test/${repo}/pull/101`, title: 'fix(retry): back off', author: { login: 'viewer', alias: 'You' }, headRef: 'fix/retry', baseRef: 'main', primaryBase: true,
      headOid: head, headSha: head, group: 'awaitingReview', stage: 'awaitingReview', merge: { state: 'needsReview', label: 'Needs review' }, issues: [], reviewers: [], changesRequested: null, p3: null, stack: null, basedOn: null,
      selfReview: { state: 'none', reviewedOid: null, headOid: head, tandem: false, file: null, at: null }, agent: cell,
    } as unknown as OpenRow)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement, token: 'token-1', nowMs: () => Date.parse('2026-10-28T15:00:00Z'), rowOf: (number) => number === 101 ? row() : undefined, repo: () => repo, viewer: () => 'viewer', say: (text) => said.push(text),
      reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined }, sweepLink: () => null, openSweep: () => undefined, router: () => router,
    })
    drawer.open(101, { key: 'agent:101', number: 101 })
    await settle()
    await check({
      root, said, clipboard,
      byKey: (key) => {
        const found = root.querySelector(`[data-focus-key="${key}"]`)
        assert.ok(found !== null, `no ${key} in the drawer`)
        return found
      },
      copyAll: async () => {
        const copied: Record<string, [string, string]> = {}
        for (const button of root.querySelectorAll('.copy-report')) {
          clipboard.written.length = 0
          press(button)
          await settle()
          const key = button.getAttribute('data-focus-key') ?? ''
          assert.ok(!(key in copied), `${key} is used once`)
          assert.equal(clipboard.written.length, 1, key)
          copied[key] = [button.getAttribute('aria-label') ?? '', clipboard.written[0]!]
        }
        return copied
      },
      patch: (next) => {
        cell = next
        drawer.update()
      },
    })
  } finally {
    recorded.restore()
    restore()
    fake.restore()
  }
}

test('a running run: its newest note and each of the instructions it was given, exactly as written', async () => {
  const steps = [{ step: 'review', state: 'started', at: '2026-10-28T14:02:00Z', note: 'reading src/retry.ts' }]
  await withDrawer(cellOf({ state: 'running', status: 'running', finishedAt: null, text: null, steps, extraInstructions: { standing, special } }), async (page) => {
    assert.deepEqual(await page.copyAll(), {
      'copy-run-note': ['Copy note', 'reading src/retry.ts'],
      'copy-extra:running:standing': ['Copy standing instructions', standing],
      'copy-extra:running:special': ['Copy special instructions', special],
    })
    assert.deepEqual(page.said, ['Note copied', 'Standing instructions copied', 'Special instructions copied'])
  })
})

test('a queued run: the instructions it will use', async () => {
  await withDrawer(cellOf({ state: 'queued', status: 'queued', finishedAt: null, text: null, extraInstructions: { standing: null, special } }), async (page) => {
    assert.deepEqual(await page.copyAll(), { 'copy-extra:queued:special': ['Copy special instructions', special] })
  })
})

test('a waiting run: its question on its card and in Next Action, which copies the words as they are after a patch, and its consolidation record', async () => {
  const waiting = (question: string): AgentCell => cellOf({ status: 'needsInput', question, text: 'Needs you', resume: 'claude --resume invented' })
  await withDrawer(waiting('Keep the old retry limit?'), async (page) => {
    const next = page.byKey('copy-next-question')
    page.patch(waiting('Keep the **old** limit,\nor: (a) `5`, or (b) `10`?'))
    assert.equal(page.byKey('copy-next-question'), next, 'the control is the same element across a question-only patch')
    assert.equal(page.root.querySelector('[data-next-question]')!.querySelectorAll('li').length, 2, 'the question is drawn as a list, and copied as written')
    assert.deepEqual(await page.copyAll(), {
      'copy-next-question': ['Copy question', 'Keep the **old** limit,\nor: (a) `5`, or (b) `10`?'],
      'copy-question': ['Copy question', 'Keep the **old** limit,\nor: (a) `5`, or (b) `10`?'],
      'copy-record:waiting': ['Copy consolidation', 'Reviewer 1 raised 2: 1 kept, 1 dropped\n- Reviewer 1, P3 dropped, "Unused import": src/retry.ts:4, The backoff helper uses it.'],
    })
  }, { runs: [runOf({ status: 'needsInput', consolidation })] })
})

test('a finished run\'s failure note, and an earlier run\'s instructions and record, whose controls name the run', async () => {
  await withDrawer(cellOf({ state: 'failed', status: 'failed', text: 'Failed', note: 'the invented tool gave up' }), async (page) => {
    assert.deepEqual(await page.copyAll(), {
      'copy-result-note': ['Copy note', 'the invented tool gave up'],
      'copy-extra:run-5:standing': ['Copy standing instructions of run 5', standing],
      'copy-extra:run-4:p3': ['Copy P3 findings of run 4', '1. Name the constant'],
      'copy-record:run-4': ['Copy consolidation of run 4', 'Reviewer 1 raised 2: 1 kept, 1 dropped\n- Reviewer 1, P3 dropped, "Unused import": src/retry.ts:4, The backoff helper uses it.'],
    })
  }, { runs: [runOf({ status: 'failed' }), runOf({ id: 5, extraInstructions: { standing, special: null } }), runOf({ id: 4, extraInstructions: { source: 'p3', text: '1. Name the constant' }, consolidation })] })
})

test('a relevancy check: its reason and its prompt, and the prompt and the command again in the Fix session\'s confirmation it opens', async () => {
  const result = { kind: 'relevancy', verdict: 'relevant', reason: 'The base moved its helper.', needsUpdates: true, fixPrompt: prompt, base: 'main', upstream: '9999999' }
  const fix = start({ kind: 'fix', label: 'Fix', button: 'Fix requested changes', command: 'fix-pr', fix: { remote: false, selfReview: null, relevancy: { runId: 7 } } })
  await withDrawer(cellOf({ label: 'Relevancy check', command: 'relevancy-pr', text: 'Relevant', result, starts: [fix] }), async (page) => {
    assert.deepEqual(await page.copyAll(), {
      'copy-relevancy-reason': ['Copy reason', 'The base moved its helper.'],
      'copy-relevancy-prompt': ['Copy prompt', prompt],
    })
    press(page.byKey('relevancy-fix'))
    await settle()
    const asked = await page.copyAll()
    assert.deepEqual(asked['copy-confirm-prompt'], ['Copy prompt', prompt])
    assert.match(asked['copy-command']?.[1] ?? '', /^\/fix-pr 101/)
  })
})

test('a Fix CI run: the commits it pushed, and its flaky and tooling lists, one item a line', async () => {
  const result = {
    kind: 'fixCi', failures: 3, required: 1, triage: {}, outcomes: {}, checks: [{ name: 'pnpm test', result: 'passed' }], worktree: null, report: null, notPushedReason: null, addressed: [], stale: 0,
    pushed: { branch: 'fix/retry', commits: [{ sha: '1a2b3c4', subject: 'Back off' }, { sha: '5d6e7f8', subject: 'Test it' }] },
    flaky: [{ name: 'e2e', summary: 'timed out' }, { name: 'lint', summary: 'no runner' }], tooling: [{ name: 'build', path: 'ci.yml', why: 'an old image' }],
  }
  await withDrawer(cellOf({ command: 'fix-ci', result }), async (page) => {
    assert.deepEqual(await page.copyAll(), {
      'copy-commits': ['Copy commits', '1a2b3c4 Back off\n5d6e7f8 Test it'],
      'copy-flaky': ['Copy flaky checks', '- e2e: timed out\n- lint: no runner'],
      'copy-tooling': ['Copy tooling fixes', '- build: ci.yml, an old image'],
    })
  })
})

test('a start\'s confirmation: the standing instructions, and the command as it reads at the click, after a box changed it in place', async () => {
  await withDrawer(cellOf({ starts: [start({ extraInstructions: { standing, flag: '--extra-instructions' } })] }), async (page) => {
    press(page.byKey('start:default'))
    await settle()
    assert.deepEqual(await page.copyAll(), {
      'copy-command': ['Copy command', '/review-pr 101 --extra-instructions'],
      'copy-standing': ['Copy standing instructions', standing],
    })
    const control = page.byKey('copy-command')
    tick(page.byKey('confirm-standing-omit'))
    assert.equal(page.byKey('copy-command'), control)
    assert.deepEqual((await page.copyAll())['copy-command'], ['Copy command', '/review-pr 101'])
  })
})

test('Post it\'s confirmation: the command it would run', async () => {
  const command = `gh pr review 101 --repo ${repo} --approve --body-file ~/agents/output/PR-101.md`
  const postOffer = { runId: 7, form: 'approve', report: 'PR-101.md', reportPath: '~/agents/output/PR-101.md', headSha: head, repo, viewer: 'viewer', command }
  await withDrawer(cellOf({ postOffer }), async (page) => {
    press(page.root.querySelectorAll('button').find((button) => button.textContent === 'Post it')!)
    await settle()
    assert.deepEqual(await page.copyAll(), { 'copy-command': ['Copy command', command] })
  })
})

test('the fix router\'s cards: a question and the findings a new PR would address', async () => {
  const item = { number: 101, title: 'an invented change', head: '1111111', seen: null, note: null, question: null, round: null, runId: null, waiting: false, approved: false, canStart: false, canReply: false, newPr: null, updatedAt: '2026-10-28T14:30:00Z' }
  const router = { enabled: true, policies: {}, markReady: true, maxRounds: 5, maxRunning: 2, timeoutMinutes: 30, running: 0, needsYou: 1, items: [
    { ...item, id: 4, kind: 'conflict', state: 'needsYou', reason: 'question', question: 'Keep the old retry limit?', canReply: true, runId: 12 },
    { ...item, id: 6, kind: 'selfReview', state: 'skipped', reason: 'approvedP3', approved: true, canStart: true, newPr: { branch: 'fix/retry-p3', base: 'main', findings: ['Name the constant', 'Drop the import'], omitted: 0 } },
  ] } as unknown as RouterView
  await withDrawer(cellOf(), async (page) => {
    assert.deepEqual(await page.copyAll(), {
      'copy-router-question:4': ['Copy question', 'Keep the old retry limit?'],
      'copy-router-findings:6': ['Copy findings', '- Name the constant\n- Drop the import'],
    })
  }, { router })
})

test('a drawer with nothing written in it has no control, and a refused clipboard claims nothing', async () => {
  await withDrawer(cellOf(), async (page) => {
    assert.deepEqual(await page.copyAll(), {})
    page.patch(cellOf({ note: 'the invented tool gave up' }))
    await settle()
    page.clipboard.refuse = true
    const button = page.byKey('copy-result-note')
    press(button)
    await settle()
    assert.deepEqual(page.said, ['Could not copy the note: the browser refused the clipboard.'])
    assert.equal(button.getAttribute('data-copied'), null)
  })
})
