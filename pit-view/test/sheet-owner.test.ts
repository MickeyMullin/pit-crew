// test/sheet-owner.test.ts
// which sheet a line stored under an earlier key belongs to (section 16 of DESIGN.md, The statement of work), end to end on a started server: the first keyed sheet that takes such a line keeps it, so a second sheet with the same row text makes its own line, whichever door its batch comes through and whatever was imported, researched, or merged between. Every deliverable, key, and token is invented
import assert from 'node:assert/strict'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { RegisterLine } from '../src/intake.ts'
import { intakeSheet } from '../src/intake-sheet.ts'
import type { PlansAnswer } from '../src/plans.ts'
import type { SheetBatch } from '../src/sheet.ts'
import { hashToken } from '../src/tokens.ts'
import { ask, startPlain } from './api-world.ts'

const token = 'pv_invented-write-token-for-the-owner-tests-01'
const tokensFile = `${JSON.stringify([{ name: 'sheet', scope: 'write', sha256: hashToken(token), createdAt: '2026-12-01T09:00:00.000Z' }])}\n`
const parsed = <T>(answer: { body: string }): T => JSON.parse(answer.body) as T
type Posted = { status: number, numbers: Record<string, number>, added: number[], updated: number[] }

const world = async (run: (w: {
  post: (batch: unknown) => Promise<Posted>
  // a sheet's rows, each a deliverable and its status, through pnpm intake:sheet: the numbers a dry run would send, and what the import then said
  sheet: (id: string, rows: string[]) => Promise<{ sent: (number | null)[], batch: SheetBatch, out: string }>
  dry: (id: string, rows: string[]) => Promise<SheetBatch>
  drop: (id: string, rows: string[]) => Promise<void>
  // the batches waiting in the inbox folder
  waiting: () => Promise<string[]>
  cycle: () => Promise<void>
  lines: () => Promise<(string | number | null)[][]>
  documents: () => Promise<[string, number[]][]>
  merge: (copy: number, into: number) => Promise<void>
}) => Promise<void>): Promise<void> => {
  const { server, home, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile } })
  const configFile = join(home, '.config', 'pit-view', 'config.json')
  const script = async (id: string, rows: string[], argv: string[], env: Record<string, string>): Promise<string> => {
    const config = JSON.parse(await readFile(configFile, 'utf8')) as Record<string, unknown>
    await writeFile(configFile, JSON.stringify({ ...config, sheet: { sourceId: id, columns: { text: 'Deliverable', status: 'Status' } } }))
    const file = join(home, `${id}.csv`)
    await writeFile(file, `Deliverable,Status\n${rows.join('\n')}\n`)
    let out = ''
    let err = ''
    const code = await intakeSheet({ argv: [file, ...argv], home, env: { PIT_VIEW_PORT: String(server.port), ...env }, out: (text) => { out += text }, err: (text) => { err += text }, post: (url, init) => fetch(url, init) })
    assert.equal(code, 0, err)
    return out
  }
  const dry = async (id: string, rows: string[]): Promise<SheetBatch> => JSON.parse(await script(id, rows, ['--dry-run'], { PIT_VIEW_TOKEN: token })) as SheetBatch
  try {
    await server.poller.idle()
    await run({
      post: async (batch) => {
        const answer = await ask(server.port, 'POST', '/api/intake/batches', { Authorization: `Bearer ${token}` }, JSON.stringify(batch))
        assert.ok(answer.status === 200 || answer.status === 201, answer.body)
        return { ...parsed<Omit<Posted, 'status'>>(answer), status: answer.status }
      },
      dry,
      sheet: async (id, rows) => {
        const batch = await dry(id, rows)
        return { sent: batch.items.map((item) => item.number ?? null), batch, out: await script(id, rows, [], { PIT_VIEW_TOKEN: token }) }
      },
      drop: async (id, rows) => { await script(id, rows, [], {}) },
      waiting: async () => (await readdir(join(home, '.local', 'state', 'pit-view', 'inbox'))).filter((name) => name.endsWith('.json')),
      cycle: async () => {
        await ask(server.port, 'POST', '/api/refresh')
        await server.poller.idle()
      },
      lines: async () => parsed<{ lines: RegisterLine[] }>(await ask(server.port, 'GET', '/api/register?source=sow')).lines.map((line) => [line.number, line.text, line.status]),
      documents: async () => parsed<PlansAnswer>(await ask(server.port, 'GET', '/api/plans')).documents.map((doc) => [doc.sourceId, doc.rows.map((row) => row.number)]),
      merge: async (copy, into) => {
        const answer = await ask(server.port, 'POST', `/api/register/${copy}/merge`, { 'X-Pit-View-Token': server.token, Origin: server.url }, JSON.stringify({ into }))
        assert.equal(answer.status, 200, answer.body)
      },
    })
  } finally {
    await cleanup()
  }
}

const sow = (id: string, items: Record<string, unknown>[]): Record<string, unknown> => ({ schema: 'pit-view/intake@1', source: { kind: 'sow', id }, items })
const earlier = sow('invented-hand', [{ key: 'foo', text: 'Foo', status: 'by hand' }, { key: 'sow/bar', text: 'Bar', status: 'by hand' }])
const research = (id: string, numbers: number[]): Record<string, unknown> => ({ schema: 'pit-view/intake@1', source: { kind: 'research', id }, items: numbers.map((number) => ({ key: `research/${number}`, number, verdict: 'Done', evidence: 'Invented finding' })) })

test('once a sheet has taken the lines stored under an earlier key, a second sheet with the same rows makes its own, and the first still updates its own before and after, with research runs between', async () => {
  await world(async ({ post, sheet, lines, documents }) => {
    await post(earlier)
    assert.deepEqual((await sheet('sheet-a', ['Foo,a1', 'Bar,a1'])).sent, [1, 2])
    const again = await sheet('sheet-a', ['Foo,a2', 'Bar,a2'])
    assert.deepEqual([again.sent, again.out], [[1, 2], 'posted as batch 3: no new line, 2 lines updated\n'])
    await post(research('invented-research-1', [1, 2]))

    // the dry run says no number, and the import does as it said
    const second = await sheet('sheet-b', ['Foo,b1', 'Bar,b1'])
    assert.deepEqual([second.sent, second.out], [[null, null], 'posted as batch 5: 2 new lines (#3, #4), 0 lines updated\n'])
    assert.deepEqual(await lines(), [[1, 'Foo', 'a2'], [2, 'Bar', 'a2'], [3, 'Foo', 'b1'], [4, 'Bar', 'b1']])
    await post(research('invented-research-2', [1, 2, 3, 4]))

    // each sheet goes on updating its own lines, and an unchanged one is a repeat
    assert.equal((await sheet('sheet-a', ['Foo,a2', 'Bar,a2'])).out, 'unchanged: the sheet is the same as batch 3, so nothing was changed\n')
    assert.equal((await sheet('sheet-b', ['Foo,b1', 'Bar,b1'])).out, 'unchanged: the sheet is the same as batch 5, so nothing was changed\n')
    assert.deepEqual((await sheet('sheet-a', ['Foo,a3', 'Bar,a3'])).sent, [1, 2])
    assert.equal((await sheet('sheet-b', ['Foo,b2', 'Bar,b2'])).out, 'posted as batch 8: no new line, 2 lines updated\n')
    assert.deepEqual(await lines(), [[1, 'Foo', 'a3'], [2, 'Bar', 'a3'], [3, 'Foo', 'b2'], [4, 'Bar', 'b2']])
    assert.deepEqual(await documents(), [['sheet-b', [3, 4]], ['sheet-a', [1, 2]]])
  })
})

test('a line no sheet has taken yet goes to the first sheet that names it, though another sheet took its neighbor', async () => {
  await world(async ({ post, sheet }) => {
    await post(earlier)
    assert.deepEqual((await sheet('sheet-a', ['Foo,a1'])).sent, [1])
    assert.deepEqual((await sheet('sheet-b', ['Foo,b1', 'Bar,b1'])).sent, [null, 2])
    assert.deepEqual((await sheet('sheet-a', ['Foo,a2', 'Bar,a2'])).sent, [1, null])
  })
})

test('a renamed copy merged into a taken line leaves it with its sheet: the sheet\'s old name and new name both update it, and another sheet\'s make lines of their own', async () => {
  await world(async ({ post, sheet, lines, merge }) => {
    await post(sow('invented-hand', [{ key: 'foo', text: 'Foo', status: 'by hand' }]))
    assert.deepEqual((await sheet('sheet-a', ['Foo,a1'])).sent, [1])
    assert.equal((await sheet('sheet-a', ['Foo renamed,a2'])).out, 'posted as batch 3: 1 new line (#2), 0 lines updated\n')
    await merge(2, 1)
    const other = await sheet('sheet-b', ['Foo,b1', 'Foo renamed,b1'])
    assert.deepEqual([other.sent, other.out], [[null, null], 'posted as batch 4: 2 new lines (#3, #4), 0 lines updated\n'])
    assert.equal((await sheet('sheet-a', ['Foo renamed,a3'])).out, 'posted as batch 5: no new line, 1 line updated\n')
    // the row renamed back is still the line the sheet took under that name
    assert.deepEqual((await sheet('sheet-a', ['Foo,a4'])).sent, [1])
    assert.deepEqual((await lines()).filter((line) => line[0] !== 2), [[1, 'Foo', 'a4'], [3, 'Foo', 'b1'], [4, 'Foo renamed', 'b1']])
    // with both names in the sheet they are two rows, so the old name gets a line of its own
    assert.deepEqual((await sheet('sheet-a', ['Foo,a5', 'Foo renamed,a5'])).sent, [null, null])
  })
})

test('a taken line merged into an older one takes its sheet\'s claim along', async () => {
  await world(async ({ post, sheet, merge }) => {
    await post(sow('invented-hand', [{ key: 'older', text: 'Older name' }, { key: 'foo', text: 'Foo' }]))
    assert.deepEqual((await sheet('sheet-a', ['Foo,a1'])).sent, [2])
    // the older line now holds the bare key foo and the text Foo
    await merge(2, 1)
    assert.deepEqual((await sheet('sheet-b', ['Foo,b1'])).sent, [null])
    assert.deepEqual((await sheet('sheet-a', ['Foo,a2'])).sent, [1])
  })
})

test('two sheets waiting in the inbox folder that both chose one untaken line before either was imported do not share it', async () => {
  await world(async ({ post, dry, drop, cycle, lines, sheet }) => {
    await post(sow('invented-hand', [{ key: 'foo', text: 'Foo' }]))
    await drop('sheet-a', ['Foo,a1'])
    await drop('sheet-b', ['Foo,b1'])
    assert.equal((await dry('sheet-b', ['Foo,b1'])).items[0]?.number, 1)
    await cycle()
    const after = await lines()
    assert.equal(after.length, 2)
    assert.deepEqual(after.map((line) => line[2]).sort(), ['a1', 'b1'])
    // and each goes on with its own
    await sheet('sheet-a', ['Foo,a2'])
    await sheet('sheet-b', ['Foo,b2'])
    assert.deepEqual((await lines()).map((line) => line[2]).sort(), ['a2', 'b2'])
  })
})

test('a batch from another source that sends a taken line\'s bare key, with or without its number, makes a line of its own once, ranked as its own', async () => {
  await world(async ({ post, sheet, lines }) => {
    await post(earlier)
    await sheet('sheet-a', ['Foo,a1', 'Bar,a1'])
    const other = await post({ ...sow('invented-other', [{ key: 'foo', text: 'Foo', status: 'o1' }, { key: 'sow/bar', number: 2, text: 'Bar', status: 'o1' }]), today: [{ key: 'foo', why: 'invented' }] })
    assert.deepEqual([other.numbers, other.updated], [{ foo: 3, 'sow/bar': 4 }, []])
    const next = await post(sow('invented-other', [{ key: 'foo', text: 'Foo', status: 'o2' }, { key: 'sow/bar', text: 'Bar', status: 'o2' }]))
    assert.deepEqual([next.numbers, next.added], [{ foo: 3, 'sow/bar': 4 }, []])
    assert.deepEqual(await lines(), [[1, 'Foo', 'a1'], [2, 'Bar', 'a1'], [3, 'Foo', 'o2'], [4, 'Bar', 'o2']])
    // the sheet that took them may still send the bare key, as its earlier builds did
    assert.deepEqual((await post(sow('sheet-a', [{ key: 'foo', text: 'Foo', status: 'a2' }]))).updated, [1])
  })
})

test('a bare key that a person\'s merge handed to a taken line still updates that line', async () => {
  await world(async ({ post, sheet, merge }) => {
    await post(earlier)
    await sheet('sheet-a', ['Foo,a1'])
    await post(sow('invented-other', [{ key: 'foo-in-words', text: 'Foo in words' }]))
    await merge(3, 1)
    assert.deepEqual((await post(sow('invented-other', [{ key: 'foo-in-words', text: 'Foo in words', status: 'o2' }]))).updated, [1])
  })
})

test('a sheet changed back to an earlier version is shown as it is now, through the port and the inbox folder, where a newer copy takes the place of one still waiting', async () => {
  await world(async ({ sheet, drop, cycle, lines, waiting, documents }) => {
    await sheet('sheet-a', ['Foo,a1', 'Bar,b1'])
    await sheet('sheet-a', ['Foo,a2'])
    assert.equal((await sheet('sheet-a', ['Foo,a1', 'Bar,b1'])).out, 'posted as batch 3: no new line, 2 lines updated\n')
    assert.deepEqual(await lines(), [[1, 'Foo', 'a1'], [2, 'Bar', 'b1']])
    assert.deepEqual(await documents(), [['sheet-a', [1, 2]]])
    assert.equal((await sheet('sheet-a', ['Foo,a1', 'Bar,b1'])).out, 'unchanged: the sheet is the same as batch 3, so nothing was changed\n')
    // several versions written before the server looks: the last one written is the one imported, whatever their hashes
    for (const status of ['a4', 'a5', 'a6', 'a2']) await drop('sheet-a', [`Foo,${status}`])
    await drop('sheet-b', ['Foo,b1'])
    assert.equal((await waiting()).length, 2)
    await cycle()
    assert.deepEqual(await lines(), [[1, 'Foo', 'a2'], [2, 'Bar', 'b1'], [3, 'Foo', 'b1']])
    // a version posted now is newer than one still waiting, which is taken away; another sheet's is left
    await drop('sheet-a', ['Foo,a7'])
    await drop('sheet-b', ['Foo,b2'])
    await sheet('sheet-a', ['Foo,a8'])
    assert.equal((await waiting()).length, 1)
    await cycle()
    assert.deepEqual(await lines(), [[1, 'Foo', 'a8'], [2, 'Bar', 'b1'], [3, 'Foo', 'b2']])
  })
})
