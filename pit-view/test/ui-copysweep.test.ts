// test/ui-copysweep.test.ts
// the copy control beside each piece of the sweep drawer's content (section 8 of DESIGN.md, Copying what the drawer shows), driven through the real public/sweepdrawer.ts on the fake document in test/fake-dom.ts: every control is pressed, and what reached the clipboard is compared with literals. Every PR, sweep, and text is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSweepDrawer } from '../public/sweepdrawer.ts'
import type { SweepsView, SweepView } from '../public/sweepview.ts'
import { defaultConfig } from '../src/config.ts'
import { sweepStartOf } from '../src/sweeps.ts'
import { installClipboard, recordTimers } from './fake-clipboard.ts'
import type { Clipboard } from './fake-clipboard.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const repo = 'octo-example/orbit'
const head = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const sweepOf = (patch: Record<string, unknown> = {}): SweepView => ({
  id: 3, repo, command: 'review-dependabot-sweep', runner: 'claude', status: 'done', text: 'Done', startedAt: '2026-10-28T13:00:00Z', lastStepAt: null, step: null, steps: [], finishedAt: '2026-10-28T13:20:00Z',
  result: null, note: null, question: null, costUsd: null, resume: null, ...patch,
} as unknown as SweepView)

const rowOf = (patch: Record<string, unknown>): Record<string, unknown> => ({
  number: 214, url: 'https://example.test/octo-example/orbit/pull/214', title: 'bump left-pad', headShort: '755b78b', bump: '1.3.0 to 1.3.1', recommendation: null, ci: null, posted: null, reused: false, escalation: null, findings: [], report: null, notes: '', ...patch,
})

type Page = { root: FakeElement, said: string[], byKey: (key: string) => FakeElement, copyAll: () => Promise<Record<string, [string, string]>> }

const withSweeps = async (items: SweepView[], check: (page: Page) => Promise<void>, offers: SweepsView['offers'] = []): Promise<void> => {
  const said: string[] = []
  const clipboard: Clipboard = { written: [], refuse: false }
  const fake = installFakeBrowser((async () => new Response('[]', { status: 200 })) as typeof fetch)
  const recorded = recordTimers()
  const restore = installClipboard(clipboard, fake.document as unknown as { execCommand?: (command: string) => boolean })
  try {
    const root = fake.document.createElement('aside')
    root.hidden = true
    fake.document.body.appendChild(root)
    const view: SweepsView = { start: sweepStartOf({ ...defaultConfig(), repo, viewer: 'viewer', cloneDir: '~/dev/orbit' }, false), items, offers }
    const drawer = createSweepDrawer({
      root: root as unknown as HTMLElement, token: 'token-1', nowMs: () => Date.parse('2026-10-28T15:00:00Z'), sweeps: () => view, say: (text) => said.push(text),
      reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
    })
    drawer.open({ key: 'sweep-status' })
    await settle()
    await check({
      root, said,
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
    })
  } finally {
    recorded.restore()
    restore()
    fake.restore()
  }
}

test('a running sweep\'s newest note, and a waiting sweep\'s question, each exactly as written', async () => {
  await withSweeps([sweepOf({ status: 'running', finishedAt: null, steps: [{ step: 'review', state: 'started', at: '2026-10-28T13:05:00Z', note: 'reviewing #214 of 3' }] })], async (page) => {
    assert.deepEqual(await page.copyAll(), { 'copy-run-note': ['Copy note', 'reviewing #214 of 3'] })
  })
  await withSweeps([sweepOf({ status: 'needsInput', question: 'Review “left-pad” again?\n\tIt moved.' })], async (page) => {
    assert.deepEqual(await page.copyAll(), { 'copy-question': ['Copy question', 'Review “left-pad” again?\n\tIt moved.'] })
    assert.deepEqual(page.said, ['Question copied'])
  })
})

test('a settled sweep: its note, its merge order, and each PR\'s findings, escalation, and notes, whose controls name the PR', async () => {
  const result = {
    counts: { swept: 2, fresh: 2, reused: 0, failed: 0 }, summary: null,
    rows: [
      rowOf({ escalation: 'a major bump', findings: [{ priority: 'P2', summary: 'Drops Node 24' }, { priority: 'P3', summary: 'Renames a flag' }], notes: 'Merge with #215.' }),
      rowOf({ number: 215, notes: 'Wait for #214.' }),
      rowOf({ number: 216 }),
    ],
    mergeOrder: [{ action: 'Merge together', prs: [214, 215] }, { action: 'Run the invented migration', prs: [] }],
  }
  await withSweeps([sweepOf({ status: 'failed', note: 'the invented tool gave up', result })], async (page) => {
    assert.deepEqual(await page.copyAll(), {
      'copy-result-note': ['Copy note', 'the invented tool gave up'],
      'copy-merge-order': ['Copy merge order', '1. Merge together #214, #215\n2. Run the invented migration'],
      'copy-escalation:214': ['Copy escalation for #214', 'a major bump'],
      'copy-findings:214': ['Copy findings for #214', '- P2 Drops Node 24\n- P3 Renames a flag'],
      'copy-notes:214': ['Copy notes for #214', 'Merge with #215.'],
      'copy-notes:215': ['Copy notes for #215', 'Wait for #214.'],
    })
  })
})

test('a start\'s confirmation copies the command it shows, and a post\'s the command it would run', async () => {
  await withSweeps([], async (page) => {
    press(page.byKey('sweep-run'))
    await settle()
    const shown = page.root.querySelector('[data-confirm="command"]')!.textContent
    assert.match(shown, /^\/review-dependabot-sweep octo-example\/orbit/)
    assert.deepEqual(await page.copyAll(), { 'copy-command': ['Copy command', shown] })
  })
  const comment = `gh pr comment 214 --repo ${repo} --body-file ~/agents/output/PR-214.md`
  const offer = { sweepId: 3, number: 214, forms: ['comment'], report: 'PR-214.md', reportPath: '~/agents/output/PR-214.md', reviewedSha: head, headSha: head, repo, viewer: 'viewer', ci: 'green', commands: { approve: '', requestChanges: '', comment } }
  const result = { counts: { swept: 1, fresh: 1, reused: 0, failed: 0 }, summary: null, rows: [rowOf({})], mergeOrder: [] }
  await withSweeps([sweepOf({ result })], async (page) => {
    assert.deepEqual(await page.copyAll(), {})
    press(page.byKey('sweep-post:214:comment'))
    await settle()
    assert.deepEqual(await page.copyAll(), { 'copy-command': ['Copy command', comment] })
  }, [offer] as unknown as SweepsView['offers'])
})
