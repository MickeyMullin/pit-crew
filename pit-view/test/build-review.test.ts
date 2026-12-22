// test/build-review.test.ts
// what ends the wait for the review a finished build is owed (section 13 of DESIGN.md, Builds): one it starts, one the PR has had since, or the PR's closing. Everything named is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { owedReview } from '../src/buildreview.ts'
import type { OwedReview } from '../src/buildreview.ts'
import type { Run } from '../src/cache.ts'
import type { RawOpenPr } from '../src/github.ts'

const since = '2026-10-26T14:00:00.000Z'
const pr = { number: 103 } as RawOpenPr
const runOf = (over: Partial<Run>): Run => ({ id: 7, command: 'review-pr', status: 'running', startedAt: '2026-10-26T14:01:00.000Z', ...over }) as Run

const owed = (over: Partial<OwedReview> = {}): { ask: () => ReturnType<typeof owedReview>, started: number[] } => {
  const started: number[] = []
  return {
    started,
    ask: () => owedReview({
      repo: 'octo-example/orbit', number: 103, since, runs: () => [], open: () => pr, refresh: () => Promise.reject(new Error('not to be read')),
      start: async ({ number }) => {
        started.push(number)
        return 44
      },
      ...over,
    }),
  }
}

test('a review the PR has had since the build finished stands for the one owed, whatever became of it but a failure', async () => {
  for (const status of ['queued', 'running', 'done', 'needsInput', 'stopped'] as const) {
    const { ask, started } = owed({ runs: () => [runOf({ status })] })
    assert.deepEqual([await ask(), started], [{ run: 7 }, []], status)
  }
})

test('a run that failed, was skipped, is no review, or is from before the build finished does not stand for it', async () => {
  for (const over of [{ status: 'failed' }, { status: 'skipped' }, { command: 'fix-pr' }, { startedAt: '2026-10-26T13:59:59.000Z' }] as Partial<Run>[]) {
    const { ask, started } = owed({ runs: () => [runOf(over)] })
    assert.deepEqual([await ask(), started], [{ run: 44 }, [103]], JSON.stringify(over))
  }
})

test('a PR the cache does not have open is read again: closed ends the wait, open starts the review, and one that cannot be read or found goes on waiting', async () => {
  const closed = owed({ open: () => null, refresh: async () => ({ outcome: 'closed', error: null }) })
  assert.deepEqual([await closed.ask(), closed.started], [{ ended: '#103 is closed' }, []])
  let fetched = false
  const late = owed({ open: () => fetched ? pr : null, refresh: async () => {
    fetched = true
    return { outcome: 'open', error: null }
  } })
  assert.deepEqual([await late.ask(), late.started], [{ run: 44 }, [103]])
  const unread = owed({ open: () => null, refresh: async () => ({ outcome: 'failed', error: 'invented trouble' }) })
  await assert.rejects(unread.ask(), /#103 could not be read from GitHub: invented trouble/)
  const unfound = owed({ open: () => null, refresh: async () => ({ outcome: 'open', error: null }) })
  await assert.rejects(unfound.ask(), /is not among the open PRs/)
  assert.deepEqual([unread.started, unfound.started], [[], []])
})
