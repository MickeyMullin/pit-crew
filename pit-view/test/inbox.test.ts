// test/inbox.test.ts
// the inbox folder: a batch file imported once and moved to done/, a repeat moved without a change, a file that is no batch moved to failed/ with its reason, other names left alone, and a file kept when the store itself fails. Every batch is invented
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { importInbox, inboxDir } from '../src/inbox.ts'
import { openIntake } from '../src/intake.ts'
import type { Intake } from '../src/intake.ts'
import { openWorkStore } from '../src/workstore.ts'
import type { WorkStore } from '../src/workstore.ts'
import { tempDir } from './helpers.ts'

const batch = (id: string, keys: string[]): string => `${JSON.stringify({
  schema: 'pit-view/intake@1',
  source: { kind: 'meeting', id, title: 'Invented meeting' },
  items: keys.map((key) => ({ key, number: null, text: `Invented line ${key}` })),
}, null, 2)}\n`

const withInbox = async (run: (world: { dir: string, intake: Intake, store: WorkStore, logs: string[] }) => Promise<void>): Promise<void> => {
  const { dir: stateDir, cleanup } = await tempDir()
  const store = openWorkStore({ stateDir })
  const logs: string[] = []
  try {
    await run({ dir: inboxDir(stateDir), intake: openIntake({ db: store.db, clock: { now: () => Date.parse('2026-12-16T15:12:00.000Z') }, timeZone: 'America/New_York' }), store, logs })
  } finally {
    store.close()
    await cleanup()
  }
}

const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir).sort() : []

test('a file in the inbox folder is imported once and moved to done/; the next pass finds nothing', () => withInbox(async ({ dir, intake, logs }) => {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'standup.json'), batch('standup-1', ['a', 'b']))
  const first = await importInbox({ dir, intake, log: (line) => logs.push(line) })
  assert.deepEqual(first.map(({ name, outcome }) => [name, outcome]), [['standup.json', 'imported']])
  assert.deepEqual(files(dir), ['done', 'processing'])
  assert.deepEqual(files(join(dir, 'processing')), [])
  assert.deepEqual(files(join(dir, 'done')), ['standup.json'])
  assert.equal(readFileSync(join(dir, 'done', 'standup.json'), 'utf8'), batch('standup-1', ['a', 'b']))
  assert.deepEqual(intake.register({}).lines.map((line) => [line.number, line.key]), [[1, 'a'], [2, 'b']])
  assert.deepEqual(intake.listBatches(5).map((summary) => summary.actor), ['inbox'])
  assert.deepEqual(await importInbox({ dir, intake, log: (line) => logs.push(line) }), [])
  assert.equal(intake.listBatches(5).length, 1)
  assert.deepEqual(logs, ['inbox: imported standup.json as batch 1, moved to done/standup.json'])
}))

test('the same batch dropped again is a repeat: moved to done/ under a new name, with nothing changed', () => withInbox(async ({ dir, intake, store }) => {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'standup.json'), batch('standup-1', ['a']))
  await importInbox({ dir, intake, log: () => {} })
  const before = JSON.stringify(store.db.prepare('SELECT * FROM register').all())
  await writeFile(join(dir, 'standup.json'), batch('standup-1', ['a']))
  const [again] = await importInbox({ dir, intake, log: () => {} })
  assert.equal(again?.outcome, 'imported')
  assert.equal(again?.outcome === 'imported' && again.result.repeat, true)
  assert.deepEqual(files(join(dir, 'done')), ['standup-2.json', 'standup.json'])
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM register').all()), before)
  assert.equal(intake.listBatches(5).length, 1)
}))

test('files are taken in name order; names not ending in .json and dot files are left alone, and a folder named .json is no batch', () => withInbox(async ({ dir, intake }) => {
  await mkdir(join(dir, 'later.json'), { recursive: true })
  await writeFile(join(dir, '2-second.json'), batch('m-2', ['second']))
  await writeFile(join(dir, '1-first.json'), batch('m-1', ['first']))
  await writeFile(join(dir, 'half.json.tmp'), '{"schema"')
  await writeFile(join(dir, '.hidden.json'), batch('m-3', ['hidden']))
  await writeFile(join(dir, 'notes.txt'), 'invented')
  const outcomes = await importInbox({ dir, intake, log: () => {} })
  assert.deepEqual(outcomes.map(({ name, outcome }) => [name, outcome]), [['1-first.json', 'imported'], ['2-second.json', 'imported'], ['later.json', 'failed']])
  assert.deepEqual(intake.register({}).lines.map((line) => [line.number, line.key]), [[1, 'first'], [2, 'second']])
  assert.deepEqual(files(dir), ['.hidden.json', 'done', 'failed', 'half.json.tmp', 'notes.txt', 'processing'])
}))

test('a file that is not a batch is moved to failed/ with its reason beside it, and nothing is stored', () => withInbox(async ({ dir, intake, store, logs }) => {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'broken.json'), '{"schema": "pit-view/intake@1",')
  await writeFile(join(dir, 'wrong.json'), JSON.stringify({ schema: 'pit-view/intake@1', source: { kind: 'meeting', id: 'x' }, items: [{ key: 'a', askedby: 'Pat' }] }))
  await writeFile(join(dir, 'target.txt'), batch('linked', ['a']))
  await symlink(join(dir, 'target.txt'), join(dir, 'linked.json'))
  const outcomes = await importInbox({ dir, intake, log: (line) => logs.push(line) })
  assert.deepEqual(outcomes.map(({ name, outcome }) => [name, outcome]), [['broken.json', 'failed'], ['linked.json', 'failed'], ['wrong.json', 'failed']])
  const failed = join(dir, 'failed')
  assert.deepEqual(files(failed), ['broken.json', 'broken.json.error.txt', 'linked.json', 'linked.json.error.txt', 'wrong.json', 'wrong.json.error.txt'])
  assert.equal(readFileSync(join(failed, 'broken.json.error.txt'), 'utf8'), 'it is not valid JSON\n')
  assert.equal(readFileSync(join(failed, 'wrong.json.error.txt'), 'utf8'), 'items[0] has a field this schema does not know: "askedby"\n')
  assert.equal(readFileSync(join(failed, 'linked.json.error.txt'), 'utf8'), 'it is a symbolic link; write the file itself\n')
  assert.equal(statSync(join(failed, 'wrong.json.error.txt')).mode & 0o777, 0o600)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM intake_batches').get()?.n, 0)
  assert.equal(logs.length, 3)
}))

test('a file the store cannot take for a reason of its own is kept in processing/ and taken up first at the next pass', () => withInbox(async ({ dir, intake }) => {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'standup.json'), batch('standup-1', ['a']))
  const failing: Intake = { ...intake, importBatch: () => { throw new Error('invented: database is locked') } }
  const logs: string[] = []
  const [kept] = await importInbox({ dir, intake: failing, log: (line) => logs.push(line) })
  assert.deepEqual(kept, { name: 'standup.json', outcome: 'kept', reason: 'invented: database is locked' })
  assert.deepEqual(files(dir), ['processing'])
  assert.deepEqual(files(join(dir, 'processing')), ['standup.json'])
  assert.deepEqual(logs, ['inbox: standup.json is kept in processing/ for the next pass: invented: database is locked'])
  const [later] = await importInbox({ dir, intake, log: () => {} })
  assert.equal(later?.outcome, 'imported')
}))

test('a refused file whose reason cannot be written is kept in processing/ for the next pass, and is never in failed/ without its reason', () => withInbox(async ({ dir, intake }) => {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'broken.json'), '{"schema"')
  // a folder where the reason must go: the move into failed/ would work, the reason's write does not
  const failed = join(dir, 'failed')
  await mkdir(join(failed, 'broken.json.error.txt'), { recursive: true })
  const [kept] = await importInbox({ dir, intake, log: () => {} })
  assert.equal(kept?.outcome, 'kept')
  assert.deepEqual(files(dir), ['failed', 'processing'])
  assert.deepEqual(files(join(dir, 'processing')), ['broken.json'])
  assert.deepEqual(files(failed), ['broken.json.error.txt'])
  await rm(join(failed, 'broken.json.error.txt'), { recursive: true })
  const [later] = await importInbox({ dir, intake, log: () => {} })
  assert.equal(later?.outcome, 'failed')
  assert.deepEqual(files(dir), ['failed', 'processing'])
  assert.deepEqual(files(join(dir, 'processing')), [])
  assert.deepEqual(files(failed), ['broken.json', 'broken.json.error.txt'])
  assert.equal(readFileSync(join(failed, 'broken.json.error.txt'), 'utf8'), 'it is not valid JSON\n')
}))

test('a newer batch renamed to the same name while a pass reads the older one is left in the inbox, and imported at the next pass', () => withInbox(async ({ dir, intake }) => {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'standup.json'), batch('standup-1', ['older']))
  // the writer's atomic replace lands between the pass's read and its move
  let replaced = false
  const racing: Intake = {
    ...intake,
    importBatch: (body, actor) => {
      if (!replaced) {
        replaced = true
        writeFileSync(join(dir, 'standup.json.tmp'), batch('standup-2', ['newer']))
        renameSync(join(dir, 'standup.json.tmp'), join(dir, 'standup.json'))
      }
      return intake.importBatch(body, actor)
    },
  }
  const first = await importInbox({ dir, intake: racing, log: () => {} })
  assert.deepEqual(first.map(({ name, outcome }) => [name, outcome]), [['standup.json', 'imported']])
  assert.equal(readFileSync(join(dir, 'done', 'standup.json'), 'utf8'), batch('standup-1', ['older']), 'the file moved is the file read')
  assert.equal(readFileSync(join(dir, 'standup.json'), 'utf8'), batch('standup-2', ['newer']), 'the newer batch waits in the inbox')
  assert.deepEqual(intake.register({}).lines.map((line) => line.key), ['older'])
  await importInbox({ dir, intake, log: () => {} })
  assert.deepEqual(intake.register({}).lines.map((line) => line.key), ['older', 'newer'])
  assert.deepEqual(files(join(dir, 'done')), ['standup-2.json', 'standup.json'])
  assert.equal(readFileSync(join(dir, 'done', 'standup-2.json'), 'utf8'), batch('standup-2', ['newer']))
}))
