// test/sheet-owner.test.ts
// which sheet a line stored under an earlier key belongs to (section 16 of DESIGN.md, The statement of work), end to end on a started server: the first keyed sheet that takes such a line keeps it, so a second sheet with the same row text makes its own line, whichever door its batch comes through and whatever was imported, researched, or merged between. Every deliverable, key, and token is invented
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises'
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
  // a sheet sent through the port, with something done after its request is made and before it is answered
  during: (id: string, rows: string[], meanwhile: () => Promise<void>) => Promise<string>
  // the script's clock stops, so every run from here on reads in one millisecond
  stopClock: () => void
  // the script's clock stands at a time, as before the machine's clock was set back
  setClock: (at: number) => void
  // a batch put in the inbox folder, or in a folder under it, by name, as written at a time
  put: (name: string, batch: unknown, at: number) => Promise<void>
  // the batches in the inbox folder, or in a folder under it
  waiting: (folder?: string) => Promise<string[]>
  cycle: () => Promise<void>
  lines: () => Promise<(string | number | null)[][]>
  documents: () => Promise<[string, number[]][]>
  merge: (copy: number, into: number) => Promise<void>
}) => Promise<void>): Promise<void> => {
  // the real clock, since which copy of a sheet is newer is told by file times and the script's own
  const { server, home, cleanup } = await startPlain({ files: { 'tokens.json': tokensFile }, extra: { clock: { now: () => Date.now() } } })
  const configFile = join(home, '.config', 'pit-view', 'config.json')
  let stopped: number | null = null
  const inbox = join(home, '.local', 'state', 'pit-view', 'inbox')
  const script = async (id: string, rows: string[], argv: string[], env: Record<string, string>, meanwhile?: () => Promise<void>): Promise<string> => {
    const config = JSON.parse(await readFile(configFile, 'utf8')) as Record<string, unknown>
    await writeFile(configFile, JSON.stringify({ ...config, sheet: { sourceId: id, columns: { text: 'Deliverable', status: 'Status' } } }))
    const file = join(home, `${id}.csv`)
    await writeFile(file, `Deliverable,Status\n${rows.join('\n')}\n`)
    let out = ''
    let err = ''
    const code = await intakeSheet({ argv: [file, ...argv], home, env: { PIT_VIEW_PORT: String(server.port), ...env }, now: () => stopped ?? Date.now(), out: (text) => { out += text }, err: (text) => { err += text }, post: async (url, init) => {
      await meanwhile?.()
      const response = await fetch(url, init)
      const answer = await response.text()
      return { status: response.status, text: async () => answer }
    } })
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
      during: (id, rows, meanwhile) => script(id, rows, [], { PIT_VIEW_TOKEN: token }, meanwhile),
      stopClock: () => { stopped = Date.now() },
      setClock: (at) => { stopped = at },
      put: async (name, batch, at) => {
        await mkdir(join(inbox, 'processing'), { recursive: true })
        await writeFile(join(inbox, name), JSON.stringify(batch))
        await utimes(join(inbox, name), new Date(at), new Date(at))
      },
      waiting: async (folder = '.') => (await readdir(join(inbox, folder))).filter((name) => name.endsWith('.json')),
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

test('a sheet changed back to an earlier version is shown as it is now, through the port and the inbox folder, where the copy written last is the one that stands', async () => {
  await world(async ({ sheet, drop, cycle, lines, waiting, documents }) => {
    await sheet('sheet-a', ['Foo,a1', 'Bar,b1'])
    await sheet('sheet-a', ['Foo,a2'])
    assert.equal((await sheet('sheet-a', ['Foo,a1', 'Bar,b1'])).out, 'posted as batch 3: no new line, 2 lines updated\n')
    assert.deepEqual(await lines(), [[1, 'Foo', 'a1'], [2, 'Bar', 'b1']])
    assert.deepEqual(await documents(), [['sheet-a', [1, 2]]])
    assert.equal((await sheet('sheet-a', ['Foo,a1', 'Bar,b1'])).out, 'unchanged: the sheet is the same as batch 3, so nothing was changed\n')
    for (const status of ['a4', 'a5', 'a6', 'a2']) await drop('sheet-a', [`Foo,${status}`])
    await drop('sheet-b', ['Foo,b1'])
    await cycle()
    assert.deepEqual(await waiting(), [])
    assert.deepEqual(await lines(), [[1, 'Foo', 'a2'], [2, 'Bar', 'b1'], [3, 'Foo', 'b1']])
  })
})

test('an older copy of a sheet never undoes a posted one, whether it waits in the inbox folder under this name or a former one, or was claimed before the post', async () => {
  await world(async ({ sheet, drop, put, cycle, lines, waiting }) => {
    await sheet('sheet-a', ['Foo,a1'])
    const item = (status: string): Record<string, unknown> => ({ key: 'sheet-a/foo', text: 'Foo', status })
    const before = Date.now()
    await drop('sheet-a', ['Foo,waiting'])
    // the name an earlier build gave a waiting sheet, and one a pass has already claimed
    await put('sheet-sheet-a-0123456789ab.json', sow('sheet-a', [item('former name')]), before)
    await put('processing/sheet-sheet-a-ba9876543210.json', sow('sheet-a', [item('claimed')]), before)
    await sheet('sheet-a', ['Foo,posted'])
    await cycle()
    assert.deepEqual(await lines(), [[1, 'Foo', 'posted']])
    // each is put away, not refused as a bad file and not tried again
    assert.deepEqual([(await waiting()).length, (await waiting('processing')).length, (await waiting('done')).length], [0, 0, 3])
  })
})

test('a newer copy written into the inbox folder while an older one is being posted is kept and imported, and one posted meanwhile is not undone', async () => {
  await world(async ({ sheet, during, drop, cycle, lines }) => {
    await sheet('sheet-a', ['Foo,a1'])
    assert.match(await during('sheet-a', ['Foo,older'], () => drop('sheet-a', ['Foo,newer'])), /^posted as batch 2/)
    await cycle()
    assert.deepEqual(await lines(), [[1, 'Foo', 'newer']])
    // the newer copy is imported before the older one's request arrives
    await assert.rejects(during('sheet-a', ['Foo,older still'], async () => {
      await drop('sheet-a', ['Foo,newest'])
      await cycle()
    }), /Pit View refused the batch \(409\): this copy of the sheet "sheet-a" was read at .*, not after the one last taken/)
    assert.deepEqual(await lines(), [[1, 'Foo', 'newest']])
  })
})

test('copies of a sheet read in one millisecond keep the order they were read in, waiting, claimed, or posted', async () => {
  await world(async ({ sheet, during, drop, put, cycle, lines, waiting, stopClock }) => {
    stopClock()
    await sheet('sheet-a', ['Foo,a1'])
    for (const status of ['a2', 'a3', 'a4', 'a5', 'a6']) await drop('sheet-a', [`Foo,${status}`])
    await sheet('sheet-a', ['Foo,posted'])
    await cycle()
    assert.deepEqual(await lines(), [[1, 'Foo', 'posted']])
    // the newer copy waits while the older one is posted
    await during('sheet-a', ['Foo,older'], () => drop('sheet-a', ['Foo,newer']))
    await cycle()
    assert.deepEqual(await lines(), [[1, 'Foo', 'newer']])
    await assert.rejects(during('sheet-a', ['Foo,older still'], async () => {
      await drop('sheet-a', ['Foo,newest'])
      await cycle()
    }), /\(409\)/)
    assert.deepEqual(await lines(), [[1, 'Foo', 'newest']])
    // a file with the very time of the one last taken, from another writer, does not take its place
    const last = Math.max(...(await waiting('done')).map((name) => Number(/-(\d{13})-/.exec(name)?.[1] ?? 0)))
    await put('processing/by-hand.json', sow('sheet-a', [{ key: 'sheet-a/foo', text: 'Foo', status: 'same time' }]), last)
    await cycle()
    assert.deepEqual(await lines(), [[1, 'Foo', 'newest']])
  })
})

test('after the clock is set back by hours, copies of a sheet keep the order they were read in through either door, and the next reading is newer than all of them', async () => {
  await world(async ({ post, sheet, during, drop, put, cycle, lines, setClock }) => {
    const item = (status: string): Record<string, unknown> => ({ key: 'sheet-a/foo', text: 'Foo', status })
    const ahead = Date.now() + 3 * 3_600_000
    setClock(ahead)
    await sheet('sheet-a', ['Foo,a1'])
    setClock(Date.now())
    // the newer copy is imported before the older one's request arrives
    await assert.rejects(during('sheet-a', ['Foo,older'], async () => {
      await drop('sheet-a', ['Foo,newer'])
      await cycle()
    }), /\(409\)/)
    assert.deepEqual(await lines(), [[1, 'Foo', 'newer']])
    // the newer copy is posted while the older one waits in the folder
    await drop('sheet-a', ['Foo,waiting'])
    await sheet('sheet-a', ['Foo,posted'])
    await cycle()
    assert.deepEqual(await lines(), [[1, 'Foo', 'posted']])
    // a batch that says no time comes after them all, and the script's next reading after it
    await post(sow('sheet-a', [item('no time said')]))
    assert.deepEqual(await lines(), [[1, 'Foo', 'no time said']])
    await sheet('sheet-a', ['Foo,read again'])
    assert.deepEqual(await lines(), [[1, 'Foo', 'read again']])
    // another writer's file written before the clock was set back, and before the copy last taken was read, does not undo it
    await put('by-hand-older.json', sow('sheet-a', [item('older by hand')]), ahead - 1)
    await cycle()
    assert.deepEqual(await lines(), [[1, 'Foo', 'read again']])
    // another writer's file dated far ahead is taken as it arrives, and holds up nothing after it
    await put('by-hand.json', sow('sheet-a', [item('dated ahead')]), ahead + 9 * 3_600_000)
    await cycle()
    assert.deepEqual(await lines(), [[1, 'Foo', 'dated ahead']])
    await drop('sheet-a', ['Foo,last'])
    await cycle()
    assert.deepEqual(await lines(), [[1, 'Foo', 'last']])
  })
})
