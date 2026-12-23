// test/intake-sheet.test.ts
// pnpm intake:sheet's own rules (section 16 of DESIGN.md, The statement of work): its usage, a config with no sheet key or a bad one, --dry-run printing the batch and sending nothing, a refusal shown in the server's words, a server out of reach, a work store that cannot be read, the post's address and token, and the sheet key checked on a read and carried over by a Settings save. Every path, key, and token is invented, and no server is started: the post is a fake
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { ConfigError, defaultConfig, validateConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { intakeSheet } from '../src/intake-sheet.ts'
import type { SheetPost } from '../src/intake-sheet.ts'
import { toConfig, toForm } from '../public/settings-form.ts'
import { tempDir } from './helpers.ts'
import { sheetCsv } from './sheet-world.ts'

const sheet = { sourceId: 'invented-sow', columns: { text: 'Deliverable', group: 'Track', evidence: 'Evidence', refs: 'Evidence' }, ownGroup: 'A' }

// a home with a dev instance's config.json, holding the sheet key when given, and the invented sheet beside it
const homeWith = async (extra: Record<string, unknown>): Promise<{ home: string, file: string, cleanup: () => Promise<void> }> => {
  const { dir: home, cleanup } = await tempDir()
  await mkdir(join(home, '.config', 'pit-view-dev'), { recursive: true })
  await writeFile(join(home, '.config', 'pit-view-dev', 'config.json'), JSON.stringify({ repo: 'octo-example/orbit', viewer: 'vera-quill', ...extra }))
  const file = join(home, 'invented.csv')
  await writeFile(file, sheetCsv)
  return { home, file, cleanup }
}

const run = async (home: string, argv: string[], env: Record<string, string>, post: SheetPost): Promise<{ code: number, out: string, err: string }> => {
  let out = ''
  let err = ''
  const code = await intakeSheet({ argv, home, env: { PIT_VIEW_INSTANCE: 'dev', ...env }, out: (text) => { out += text }, err: (text) => { err += text }, post })
  return { code, out, err }
}

const noPost: SheetPost = () => Promise.reject(new Error('no request was expected'))

test('bad usage and a config with no sheet key exit 2 and send nothing', async () => {
  const { home, file, cleanup } = await homeWith({})
  try {
    assert.deepEqual(await run(home, [], {}, noPost), { code: 2, out: '', err: 'usage: pnpm intake:sheet <file.csv> [--plan <plan.csv>] [--dry-run]\n' })
    assert.equal((await run(home, [file, '--force'], {}, noPost)).code, 2)
    assert.equal((await run(home, [file, '--plan'], {}, noPost)).code, 2)
    assert.equal((await run(home, [file, '--plan', '--dry-run'], {}, noPost)).code, 2)
    const missing = await run(home, [file], {}, noPost)
    assert.equal(missing.code, 2)
    assert.match(missing.err, /^intake-sheet: ~\/\.config\/pit-view-dev\/config\.json has no sheet key, which says which column holds what; add one such as\n {2}"sheet": \{ "sourceId"/)
    assert.equal((await run(home, [join(home, 'absent.csv')], {}, noPost)).code, 2)
  } finally {
    await cleanup()
  }
})

test('--dry-run prints the batch and what was found, and sends nothing; a column the sheet lacks is named', async () => {
  const { home, file, cleanup } = await homeWith({ sheet })
  try {
    const dry = await run(home, [file, '--dry-run'], { PIT_VIEW_TOKEN: 'pv_invented' }, noPost)
    assert.equal(dry.code, 0, dry.err)
    const batch = JSON.parse(dry.out) as { source: unknown, items: { key: string, tickets: string[], prs: number[] }[] }
    assert.deepEqual(batch.source, { kind: 'sow', id: 'invented-sow' })
    assert.deepEqual(batch.items.map((item) => [item.key, item.tickets, item.prs]), [['invented-sow/invented-route-planner', ['PLN-11', 'PLN-12'], [45]], ['invented-sow/invented-depot-labels-phase-2', ['PLN-21'], [46]], ['invented-sow/invented-driver-handoff', [], []], ['invented-sow/invented-route-planner~2', [], []]])
    assert.equal(dry.err, 'intake-sheet: 4 rows read, 1 row with no text left out (row 6 of the file); 3 ticket keys found, 2 rows naming none; nothing was sent (--dry-run)\n')
    // it takes no number either, so it writes nothing at all
    assert.equal(existsSync(join(home, '.local')), false)
    await writeFile(file, 'Name,Track\nx,A\n')
    const lacking = await run(home, [file], { PIT_VIEW_TOKEN: 'pv_invented' }, noPost)
    assert.equal(lacking.code, 1)
    assert.match(lacking.err, /sheet\.columns\.text names the column "Deliverable", which the header does not have; it has "Name", "Track"/)
  } finally {
    await cleanup()
  }
})

test('the batch is posted to the instance\'s own port with the token, and a refusal or a server out of reach exits 1 with why', async () => {
  const { home, file, cleanup } = await homeWith({ sheet })
  try {
    const calls: { url: string, headers: Record<string, string>, body: string }[] = []
    const refuse: SheetPost = async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body })
      return { status: 400, text: async () => JSON.stringify({ error: 'items[0] has a field this schema does not know: "x"' }) }
    }
    const started = Date.now()
    const refused = await run(home, [file], { PIT_VIEW_TOKEN: 'pv_invented-token' }, refuse)
    assert.equal(refused.code, 1)
    assert.equal(refused.err, 'intake-sheet: Pit View refused the batch (400): items[0] has a field this schema does not know: "x"\n')
    // the dev instance's port, the write token as a bearer, JSON, and when the sheet was read
    const { 'x-pit-view-sheet-read-at': readAt = '', ...headers } = calls[0]?.headers ?? {}
    assert.deepEqual([calls[0]?.url, headers], ['http://127.0.0.1:4792/api/intake/batches', { 'content-type': 'application/json', authorization: 'Bearer pv_invented-token' }])
    assert.ok(Date.parse(readAt) >= started && Date.parse(readAt) <= Date.now(), readAt)
    assert.equal((JSON.parse(calls[0]?.body ?? '{}') as { items: unknown[] }).items.length, 4)
    const down: SheetPost = () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))
    const away = await run(home, [file], { PIT_VIEW_TOKEN: 'pv_invented-token', PIT_VIEW_PORT: '4999' }, down)
    assert.equal(away.code, 1)
    assert.equal(away.err, 'intake-sheet: cannot reach Pit View at http://127.0.0.1:4999/api/intake/batches (ECONNREFUSED); start it, or unset PIT_VIEW_TOKEN to write the batch into its inbox folder\n')
  } finally {
    await cleanup()
  }
})

test('the sheet key is checked on a read: text is required, refs may be one column or several, the source id has a default, and a bad pattern or address is refused', () => {
  const base = { ...defaultConfig(), repo: 'octo-example/orbit', viewer: 'vera-quill' }
  assert.deepEqual(validateConfig({ ...base, sheet: { columns: { text: ' Deliverable ', refs: 'Evidence' } } }).sheet, { sourceId: 'statement-of-work', columns: { text: 'Deliverable', refs: ['Evidence'] } })
  assert.deepEqual(validateConfig({ ...base, sheet: { ...sheet, columns: { ...sheet.columns, refs: ['Evidence', 'Status'] }, ticketPattern: 'PLN-\\d+', url: 'https://sheets.example.test/d/invented' } }).sheet?.columns.refs, ['Evidence', 'Status'])
  const refused = (value: unknown, pattern: RegExp): void => assert.throws(() => validateConfig({ ...base, sheet: value }), (error: unknown) => error instanceof ConfigError && pattern.test(error.message))
  refused({ columns: {} }, /config\.sheet\.columns\.text must be a string/)
  refused({ columns: { text: 'Deliverable', owner: 'Owner' } }, /config\.sheet\.columns\.owner is not a known setting/)
  refused({ columns: { text: 'Deliverable' }, ticketPattern: '([A-Z' }, /config\.sheet\.ticketPattern is not a regular expression/)
  refused({ columns: { text: 'Deliverable' }, ticketPattern: 'x*' }, /must not match empty text/)
  refused({ columns: { text: 'Deliverable' }, url: 'javascript:alert(1)' }, /config\.sheet\.url must be an http or https address/)
  refused({ columns: { text: 'Deliverable' }, ownGroup: '' }, /config\.sheet\.ownGroup must not be empty/)
})

test('a Settings save carries the sheet key over, since the page does not edit it', () => {
  let count = 0
  const saved: Config = validateConfig({ ...defaultConfig(), repo: 'octo-example/orbit', viewer: 'vera-quill', sheet })
  const back = toConfig(toForm(saved, () => `id-${count++}`), saved)
  assert.deepEqual(back.sheet, saved.sheet)
  const plain: Config = validateConfig({ ...defaultConfig(), repo: 'octo-example/orbit', viewer: 'vera-quill' })
  assert.equal('sheet' in toConfig(toForm(plain, () => `id-${count++}`), plain), false)
})

test('--plan reads the plan tab beside the sheet: its detail goes to the rows of the same name, and a plan with no mapping, or one the file cannot meet, is refused', async () => {
  const { home, file, cleanup } = await homeWith({ sheet: { ...sheet, plan: { columns: { text: 'Deliverable', detail: 'Acceptance Criteria' } } } })
  try {
    const planFile = join(home, 'invented-plan.csv')
    await writeFile(planFile, 'Week,Deliverable,Acceptance Criteria\n1,Invented route planner,"Plans load fast;\nevery stop timed"\n2,Invented unmatched work,Something else\n')
    for (const argv of [[file, '--plan', planFile, '--dry-run'], [`--plan=${planFile}`, file, '--dry-run']]) {
      const dry = await run(home, argv, {}, noPost)
      assert.equal(dry.code, 0, dry.err)
      const items = (JSON.parse(dry.out) as { items: { key: string, detail?: string | null }[] }).items
      assert.deepEqual(items.map((item) => [item.key, item.detail]), [['invented-sow/invented-route-planner', 'Plans load fast;\nevery stop timed'], ['invented-sow/invented-depot-labels-phase-2', undefined], ['invented-sow/invented-driver-handoff', undefined], ['invented-sow/invented-route-planner~2', 'Plans load fast;\nevery stop timed']])
      assert.match(dry.err, /; 1 of 2 plan deliverables matched a row by name and became its detail; nothing was sent \(--dry-run\)\n$/)
    }
    await writeFile(planFile, 'Week,Name\n1,x\n')
    const lacking = await run(home, [file, '--plan', planFile, '--dry-run'], {}, noPost)
    assert.equal(lacking.code, 1)
    assert.match(lacking.err, /invented-plan\.csv: sheet\.plan\.columns\.text names the column "Deliverable", which the header of the plan file does not have/)
    assert.equal((await run(home, [file, '--plan', join(home, 'absent.csv'), '--dry-run'], {}, noPost)).code, 1)
  } finally {
    await cleanup()
  }
  const unmapped = await homeWith({ sheet })
  try {
    const refused = await run(unmapped.home, [unmapped.file, '--plan', unmapped.file, '--dry-run'], {}, noPost)
    assert.equal(refused.code, 2)
    assert.match(refused.err, /--plan was given, but the sheet key in ~\/\.config\/pit-view-dev\/config\.json has no plan mapping/)
  } finally {
    await unmapped.cleanup()
  }
})

test('the sheet\'s plan mapping is checked on a read, and the source id is kept short enough for the keys it leads', () => {
  const base = { ...defaultConfig(), repo: 'octo-example/orbit', viewer: 'vera-quill' }
  assert.deepEqual(validateConfig({ ...base, sheet: { columns: { text: 'Deliverable' }, plan: { columns: { text: 'Deliverable', detail: 'Acceptance Criteria' } } } }).sheet?.plan, { columns: { text: 'Deliverable', detail: ['Acceptance Criteria'] } })
  assert.throws(() => validateConfig({ ...base, sheet: { columns: { text: 'Deliverable' }, plan: { columns: { text: 'Deliverable', detail: [] } } } }), /config\.sheet\.plan\.columns\.detail must be a column name or a list of them/)
  assert.throws(() => validateConfig({ ...base, sheet: { columns: { text: 'Deliverable' }, plan: { columns: { text: 'Deliverable', detail: 'x', notes: 'y' } } } }), /config\.sheet\.plan\.columns\.notes is not a known setting/)
  assert.throws(() => validateConfig({ ...base, sheet: { sourceId: 's'.repeat(61), columns: { text: 'Deliverable' } } }), /config\.sheet\.sourceId must be at most 60 characters/)
})

test('a work store that cannot be read stops the import before anything is sent or written, since its lines under an earlier key could not be matched', async () => {
  const { home, file, cleanup } = await homeWith({ sheet })
  try {
    const state = join(home, '.local', 'state', 'pit-view-dev')
    await mkdir(state, { recursive: true })
    await writeFile(join(state, 'work.sqlite'), 'not a database, only invented text that is long enough to be read as a broken header\n'.repeat(8))
    const broken = await run(home, [file], { PIT_VIEW_TOKEN: 'pv_invented' }, noPost)
    assert.equal(broken.code, 1)
    assert.equal(broken.out, '')
    assert.match(broken.err, /^intake-sheet: cannot read ~\/\.local\/state\/pit-view-dev\/work\.sqlite to match lines stored under an earlier key: .+; nothing was sent\n$/)
    assert.equal((await run(home, [file], {}, noPost)).code, 1)
    assert.ok(!existsSync(join(state, 'inbox')))
  } finally {
    await cleanup()
  }
})

test('a batch the intake would refuse is neither posted nor written into the inbox folder, and the script says why: too many bytes once quoted, encoded, or joined with the plan, or a field over its limit', async () => {
  const columns = { text: 'Deliverable', detail: 'Detail', weeks: 'Weeks', refs: 'Refs' }
  const { home, file, cleanup } = await homeWith({ sheet: { sourceId: 'invented-sow', columns, plan: { columns: { text: 'Deliverable', detail: 'Text' } } } })
  try {
    const inbox = join(home, '.local', 'state', 'pit-view-dev', 'inbox')
    const waiting = async (): Promise<string[]> => existsSync(inbox) ? readdir(inbox) : []
    const plan = join(home, 'invented-plan.csv')
    const cells = (count: number, cell: string, from = 0): string => Array.from({ length: count }, (_, n) => `Row ${n + from},"${cell}",,\n`).join('')
    const refused = async (rows: string, why: RegExp, args: string[] = []): Promise<void> => {
      const csv = `Deliverable,Detail,Weeks,Refs\n${rows}`
      assert.ok(csv.length < 1024 * 1024)
      await writeFile(file, csv)
      for (const [argv, env] of [[[], {}], [[], { PIT_VIEW_TOKEN: 'pv_invented' }], [['--dry-run'], {}]] as [string[], Record<string, string>][]) {
        const { code, out, err } = await run(home, [file, ...args, ...argv], env, noPost)
        assert.deepEqual([code, out], [1, ''], err)
        assert.match(err, why)
        assert.match(err, /; nothing was sent\n$/)
      }
      assert.deepEqual(await waiting(), [])
    }
    const tooLarge = /the batch it makes is \d+ bytes, more than the 1048576 the intake takes/
    // three bytes a letter
    await refused(cells(40, '\u4e00'.repeat(10_000)), tooLarge)
    // a line break is two characters in JSON
    await refused(cells(60, 'a\n'.repeat(8_000)), tooLarge)
    // each file fits, and the two together do not
    await writeFile(plan, `Deliverable,Text\n${Array.from({ length: 40 }, (_, n) => `Row ${n},${'p'.repeat(15_000)}\n`).join('')}`)
    await refused(cells(40, 'short') + cells(40, 's'.repeat(15_000), 40), tooLarge, ['--plan', plan])
    await refused(`Fine,,,\nLong cell,${'d'.repeat(20_001)},,\n`, /items\[1\]\.detail is longer than 20000 characters \(the row "Long cell"\)/)
    await refused(`Long weeks,,${'w'.repeat(201)},\n`, /items\[0\]\.weeks is longer than 200 characters \(the row "Long weeks"\)/)
    await refused(`Many keys,,,${Array.from({ length: 101 }, (_, n) => `PLN-${n + 1}`).join(' ')}\n`, /items\[0\]\.tickets has more than 100 entries \(the row "Many keys"\)/)
    await refused(Array.from({ length: 5_001 }, (_, n) => `R${n},,,\n`).join(''), /items has more than 5000 entries/)
    // one at its limits is written
    await writeFile(file, `Deliverable,Detail,Weeks,Refs\nFits,${'d'.repeat(20_000)},${'w'.repeat(200)},PLN-1\n`)
    assert.equal((await run(home, [file], {}, noPost)).code, 0)
    assert.equal((await waiting()).length, 1)
  } finally {
    await cleanup()
  }
})
