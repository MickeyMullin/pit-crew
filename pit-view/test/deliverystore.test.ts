// test/deliverystore.test.ts
// the deliveries of work.sqlite (section 14 of DESIGN.md, The context rule): what a start of a Fix session, Update branch, or Resolve conflicts recorded, and the ones that wait for a busy session, which outlive the server
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig, maxSessionAgeDaysOf, validateConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { openDeliveryStore } from '../src/deliverystore.ts'
import type { NewDelivery } from '../src/deliverystore.ts'
import { openWorkStore } from '../src/workstore.ts'
import { toConfig, toForm } from '../public/settings-form.ts'

const repo = 'octo-example/orbit'
const head = 'e37eacd2ed3b5053796e287306e816198192777d'
const clock = { now: () => Date.parse('2026-12-21T10:00:00.000Z') }
const update: NewDelivery = {
  request: { repo, number: 101, command: 'update-pr', args: ['101', `--head=${head}`], label: 'Update branch', runner: 'claude' },
  headSha: head, base: 'main', viewer: 'vera-quill', actor: 'page', fresh: false,
}

const withStore = (run: (dir: string) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'pit-view-deliveries-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a waiting delivery keeps its whole request, lease included, across a close and a reopen of the store', () => withStore((dir) => {
  const first = openWorkStore({ stateDir: dir })
  const store = openDeliveryStore({ db: first.db, clock })
  const made = store.create(update)
  assert.equal(made.state, 'starting')
  store.wait(made.id, { sessionKey: 'claude:aaaa', why: 'it wrote to its file in the last 2 minutes', passed: [] })
  first.close()
  const second = openWorkStore({ stateDir: dir })
  const again = openDeliveryStore({ db: second.db, clock })
  const [waiting] = again.pending()
  assert.deepEqual(waiting?.request, update.request)
  assert.deepEqual([waiting?.state, waiting?.headSha, waiting?.base, waiting?.viewer, waiting?.sessionKey], ['waiting', head, 'main', 'vera-quill', 'claude:aaaa'])
  assert.equal(again.waitingFor(repo, 101)?.id, made.id)
  second.close()
}))

test('one PR holds one delivery that has not started, and a started or ended one makes room for the next', () => withStore((dir) => {
  const work = openWorkStore({ stateDir: dir })
  const store = openDeliveryStore({ db: work.db, clock })
  const made = store.create(update)
  assert.throws(() => store.create(update), /UNIQUE/)
  store.start(made.id, { runId: 7, runner: 'claude', mode: 'fork', sessionKey: 'claude:aaaa', parentKey: 'claude:aaaa', forkKey: 'claude:bbbb', handoffId: null, cwd: '~/dev/orbit', cwdWhy: null, passed: [{ mode: 'resume', sessionKey: null, why: 'none is linked' }], words: 'Forked it', baseCostUsd: null })
  const next = store.create(update)
  store.end(next.id, 'the head moved')
  store.create(update)
  assert.equal(store.pending().length, 1)
  const started = store.ofRun(7)
  assert.deepEqual([started?.mode, started?.parentKey, started?.forkKey, started?.cwd, started?.passed], ['fork', 'claude:aaaa', 'claude:bbbb', '~/dev/orbit', [{ mode: 'resume', sessionKey: null, why: 'none is linked' }]])
  assert.deepEqual([...store.parents(() => null)], [['claude:bbbb', 'claude:aaaa']])
  // the request holds what the owner's click carried, and nothing needs it once the run has it
  assert.equal(started?.request, null)
  work.close()
}))

test('a run whose session was taken up from an earlier one answers the running total it started at, null when that is unknown, and any other run answers nothing', () => withStore((dir) => {
  const work = openWorkStore({ stateDir: dir })
  const store = openDeliveryStore({ db: work.db, clock })
  const started = (runId: number, mode: 'resume' | 'fork' | 'fresh', baseCostUsd: number | null): void => {
    const made = store.create(update)
    store.start(made.id, { runId, runner: 'claude', mode, sessionKey: null, parentKey: null, forkKey: null, handoffId: null, cwd: null, cwdWhy: null, passed: [], words: '', baseCostUsd })
  }
  started(1, 'resume', 1.25)
  started(2, 'fork', null)
  started(3, 'fresh', null)
  assert.deepEqual(store.baseOf(1), { usd: 1.25 })
  assert.deepEqual(store.baseOf(2), { usd: null })
  assert.equal(store.baseOf(3), null)
  assert.equal(store.baseOf(4), null)
  work.close()
}))

test('context.maxSessionAgeDays is 14 days when left out, takes a whole number from 1 to 365, and is carried by a save of the settings page', () => {
  const base = defaultConfig()
  assert.equal(maxSessionAgeDaysOf(base), 14)
  const saved = validateConfig({ ...base, repo, context: { maxSessionAgeDays: 3 } })
  assert.equal(maxSessionAgeDaysOf(saved), 3)
  for (const bad of [0, 366, 1.5, '14']) assert.throws(() => validateConfig({ ...base, repo, context: { maxSessionAgeDays: bad } }), /config\.context\.maxSessionAgeDays must be a whole number of days from 1 to 365/)
  assert.throws(() => validateConfig({ ...base, repo, context: { other: 1 } }), /other/)
  const config = { ...base, context: { maxSessionAgeDays: 3 } } as Config
  assert.deepEqual(toConfig(toForm(config, () => 'id'), config).context, { maxSessionAgeDays: 3 })
  assert.equal('context' in toConfig(toForm(base, () => 'id'), base), false)
})
