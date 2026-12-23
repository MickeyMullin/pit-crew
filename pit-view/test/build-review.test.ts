// test/build-review.test.ts
// what ends the wait for the review a finished build is owed (section 13 of DESIGN.md, Builds): one it starts, one the PR has had since, or the PR's closing. Everything named is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { owedReview } from '../src/buildreview.ts'
import type { OwedReview } from '../src/buildreview.ts'
import type { Run } from '../src/cache.ts'
import type { RawOpenPr } from '../src/github.ts'
import { minute } from '../src/time.ts'

const since = '2026-10-26T14:00:00.000Z'
const pr = { number: 103 } as RawOpenPr
const minutes = (count: number): string => new Date(Date.parse(since) + count * minute).toISOString()
const runOf = (over: Partial<Run>): Run => ({ id: 7, command: 'review-pr', status: 'running', pid: 4001, startedAt: minutes(1), finishedAt: null, note: null, ...over }) as Run
// a run that ended with no process
const unstarted = (over: Partial<Run> = {}): Run => runOf({ status: 'failed', pid: null, finishedAt: minutes(2), note: 'spawnFailed: invented', ...over })

const owed = (over: Partial<OwedReview> = {}): { ask: () => ReturnType<typeof owedReview>, started: number[], runs: Run[] } => {
  const started: number[] = []
  const runs: Run[] = []
  return {
    started,
    runs,
    ask: () => owedReview({
      repo: 'octo-example/orbit', number: 103, since, now: () => Date.parse(minutes(3)), runs: () => runs, open: () => pr, refresh: () => Promise.reject(new Error('not to be read')),
      start: async ({ number }) => {
        started.push(number)
        runs.unshift(runOf({ id: 44 }))
        return 44
      },
      ...over,
    }),
  }
}

test('a review that has started since the build finished is the one owed, whatever became of it', async () => {
  for (const status of ['running', 'done', 'needsInput', 'stopped', 'failed'] as const) {
    const { ask, started, runs } = owed()
    runs.push(runOf({ status }))
    assert.deepEqual([await ask(), started], [{ run: 7 }, []], status)
  }
})

test('a review that is queued or still being launched is waited for, not taken for one that started, and nothing else is started beside it', async () => {
  for (const [status, words] of [['queued', 'run 7 waits in the review queue'], ['running', 'run 7 is being started']] as const) {
    const { ask, started, runs } = owed()
    runs.push(runOf({ status, pid: null }))
    assert.deepEqual([await ask(), started], [{ waits: words }, []])
    // it starts
    runs[0] = runOf({})
    assert.deepEqual([await ask(), started], [{ run: 7 }, []])
  }
})

test('a review that failed or was skipped before it started is replaced, and one that is no review or is from before the build finished does not count', async () => {
  for (const run of [unstarted(), unstarted({ note: 'serverRestarted: invented' }), unstarted({ status: 'skipped', note: 'superseded' }), runOf({ command: 'fix-pr' }), runOf({ startedAt: minutes(-1) })]) {
    const { ask, started, runs } = owed()
    runs.push(run)
    assert.deepEqual([await ask(), started], [{ run: 44 }, [103]], JSON.stringify(run))
  }
})

test('a review the owner stopped before it started is not started again', async () => {
  const { ask, started, runs } = owed()
  runs.push(unstarted({ status: 'stopped', note: null }), unstarted({ id: 6 }))
  assert.deepEqual([await ask(), started], [{ ended: 'you stopped run 7 before it started' }, []])
})

test('starts that keep coming to nothing are made ever further apart, up to an hour', async () => {
  for (const [failures, wait] of [[1, 0], [2, 5], [3, 10], [5, 40], [6, 60], [12, 60]] as const) {
    let at = 2 + wait
    const { ask, started, runs } = owed({ now: () => Date.parse(minutes(at)) })
    runs.push(...Array.from({ length: failures }, (_, index) => unstarted({ id: 20 - index })))
    if (wait > 0) {
      at -= 1
      assert.deepEqual([await ask(), started], [{ waits: 'run 20 did not start: spawnFailed: invented' }, []], String(failures))
      at += 1
    }
    assert.deepEqual([await ask(), started], [{ run: 44 }, [103]], String(failures))
  }
})

test('a start that is only queued, or that fails before its process, leaves the review owed', async () => {
  for (const [run, words] of [[runOf({ id: 44, status: 'queued', pid: null }), 'run 44 waits in the review queue'], [unstarted({ id: 44, finishedAt: minutes(3) }), 'run 44 did not start: spawnFailed: invented']] as const) {
    const made = owed({ start: async () => {
      made.runs.unshift(run)
      return 44
    } })
    assert.deepEqual(await made.ask(), { waits: words })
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
