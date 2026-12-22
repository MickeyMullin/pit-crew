// test/sheetread.test.ts
// the number each reading of a sheet takes (section 16 of DESIGN.md, Idempotency): higher than every one before it and never shared, in one millisecond, with the clock set back, and between runs at once; and a sheet read again when another run read it meanwhile. Every value is invented
import assert from 'node:assert/strict'
import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { readNumbered, sheetReadsDir, takeRead } from '../src/sheetread.ts'
import { tempDir } from './helpers.ts'

const withDir = async (run: (dir: string) => Promise<void>): Promise<void> => {
  const { dir, cleanup } = await tempDir()
  try {
    await run(sheetReadsDir(dir))
  } finally {
    await cleanup()
  }
}

test('each reading takes a higher number than the last, in one millisecond and with the clock set back, and only the last is kept', () => withDir(async (dir) => {
  assert.deepEqual([await takeRead(dir, () => 5000.7), await takeRead(dir, () => 5000), await takeRead(dir, () => 5000), await takeRead(dir, () => 100), await takeRead(dir, () => 6000)], [5000, 5001, 5002, 5003, 6000])
  // a file that is no number is left alone and counts for nothing
  await writeFile(join(dir, '.DS_Store'), '')
  assert.equal(await takeRead(dir, () => 6000), 6001)
  assert.deepEqual((await readdir(dir)).sort(), ['.DS_Store', '6001'])
}))

test('runs at once in one millisecond never share a number, and one that starts after another ended has a higher one', () => withDir(async (dir) => {
  const spans: { from: number, to: number, number: number }[] = []
  let step = 0
  const worker = async (): Promise<void> => {
    for (let turn = 0; turn < 8; turn += 1) {
      const from = step += 1
      const number = await takeRead(dir, () => 5000)
      spans.push({ from, to: step += 1, number })
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker))
  assert.equal(new Set(spans.map((span) => span.number)).size, 48)
  for (const a of spans) for (const b of spans) if (a.to < b.from) assert.ok(a.number < b.number, `${a.number} then ${b.number}`)
}))

test('a sheet another run read meanwhile is read again, so the copy with the higher number is never the older content', () => withDir(async (dir) => {
  let sheet = 'first'
  let reads = 0
  const slow = await readNumbered(dir, () => 5000, async () => {
    reads += 1
    // the other run begins and ends inside this one's first reading, and the sheet is changed after it
    if (reads === 1) {
      assert.deepEqual(await readNumbered(dir, () => 5000, async () => sheet), { readAt: 5001, value: 'first' })
      sheet = 'second'
    }
    return sheet
  })
  assert.deepEqual([slow, reads], [{ readAt: 5002, value: 'second' }, 2])
}))
