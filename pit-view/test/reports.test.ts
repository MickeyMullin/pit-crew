// test/reports.test.ts
import assert from 'node:assert/strict'
import { appendFile, mkdir, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { branchReportName, isReportName, listReports, openReportFolder, parseFixHead, parseReviewedCommit, parseReviewedStack, parseVerdict, readHead, readReport, reportHash, reportReadAttempts, ReportReadError } from '../src/reports.ts'
import { tempDir } from './helpers.ts'

// invented report bodies in the review commands' format
const report = (branch: string, sha: string, extra = ''): string =>
  `Reviewed commit: \`${branch}\` @ \`${sha}\`\nFix attempts: 0\n\n## Summary\n\nNothing to see.\n${extra}`

const fixedTime = new Date('2026-10-26T12:00:00Z')

const write = async (dir: string, name: string, body: string): Promise<void> => {
  await writeFile(join(dir, name), body, 'utf8')
  await utimes(join(dir, name), fixedTime, fixedTime)
}

test('branch-named reports replace odd characters with - and collapse runs', () => {
  assert.equal(branchReportName('feat/sync-status-endpoint'), 'feat-sync-status-endpoint.md')
  assert.equal(branchReportName('fix//weird..name_ok'), 'fix-weird-name_ok.md')
  assert.equal(branchReportName('chore/a b+c'), 'chore-a-b-c.md')
})

test('the reviewed SHA is the code span after @ on the first Reviewed commit line', () => {
  assert.equal(parseReviewedCommit(['Reviewed commit: `fix/webhook-retry` @ `E37EACD`']), 'e37eacd')
  assert.equal(parseReviewedCommit(['# Review', '**Reviewed commit:** `feat/x` @ `b5d43a3`', 'Reviewed commit: `feat/x` @ `0000000`']), 'b5d43a3')
  // without the @ form, the last code span that looks like a SHA
  assert.equal(parseReviewedCommit(['Reviewed commit: `deadbee` on `main`']), 'deadbee')
  assert.equal(parseReviewedCommit(['Reviewed commit: `feat/x`']), null)
  assert.equal(parseReviewedCommit(['Reviewed stack: `a` @ `1234567`']), null)
  assert.equal(parseReviewedCommit([]), null)
})

test('only the first 20 lines of a report are read', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`)
    await write(dir, 'long.md', lines.join('\n'))
    const head = await readHead(join(dir, 'long.md'))
    assert.equal(head.length, 20)
    assert.equal(head.at(-1), 'line 20')
  } finally {
    await cleanup()
  }
})

test('a missing reports folder means no reports', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    assert.equal((await listReports(join(dir, 'absent'))).size, 0)
  } finally {
    await cleanup()
  }
})

// reports on disk for the drawer

// one PR's files as the viewer lists them, a fresh folder reader each time
const listed = (dir: string, number: number) => openReportFolder().list(dir, number)

const findings = (priorities: string[]): string =>
  `Reviewed commit: \`feat/x\` @ \`abc1234\`\n\n## Summary\n\n${priorities.map((priority) => `- **${priority}**\n  - Something (a.ts)`).join('\n')}\n\n## Findings\n\n${priorities.map((priority) => `**[${priority}] Something**\n\nWhy.\n`).join('\n')}`

test('the verdict is changes requested for any P0, P1 or P2, clean for P3 only or no findings, and nothing otherwise', () => {
  assert.equal(parseVerdict(findings(['P1', 'P3'])), 'changesRequested')
  assert.equal(parseVerdict(findings(['P2'])), 'changesRequested')
  assert.equal(parseVerdict(findings(['P0'])), 'changesRequested')
  assert.equal(parseVerdict(findings(['P3'])), 'clean')
  assert.equal(parseVerdict('Reviewed commit: `x` @ `abc1234`\n\n## Summary\n\nNo actionable findings.\n\n## Findings\n\nNo actionable findings.\n'), 'clean')
  assert.equal(parseVerdict(report('feat/x', 'abc1234')), null)
  assert.equal(parseVerdict(''), null)
  // a P1 only mentioned in prose is not a finding
  assert.equal(parseVerdict('Earlier I called this a [P1] but it is fine.\n\nNo actionable findings.\n'), 'clean')
})

test('a PR\'s reports are listed newest first with sha, verdict, and draft suffix, and only that PR\'s files', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    await write(dir, 'PR-101.md', findings(['P1']))
    await utimes(join(dir, 'PR-101.md'), new Date('2026-10-26T12:00:00Z'), new Date('2026-10-26T12:00:00Z'))
    await write(dir, 'PR-101-codex.md', findings(['P3']))
    await utimes(join(dir, 'PR-101-codex.md'), new Date('2026-10-26T13:00:00Z'), new Date('2026-10-26T13:00:00Z'))
    await write(dir, 'PR-1010.md', findings(['P1']))
    await write(dir, 'PR-102.md', findings(['P1']))
    await write(dir, 'STACK-101.md', findings(['P1']))
    await write(dir, 'PR-101.txt', 'nope')
    await write(dir, 'PR-101-.md', 'nope')
    await mkdir(join(dir, 'PR-101-dir.md'))
    assert.deepEqual(await listed(dir, 101), [
      { name: 'PR-101-codex.md', number: 101, kind: 'review', draft: 'codex', modifiedAt: '2026-10-26T13:00:00.000Z', sha: 'abc1234', verdict: 'clean', hash: reportHash(findings(['P3'])) },
      { name: 'PR-101.md', number: 101, kind: 'review', draft: null, modifiedAt: '2026-10-26T12:00:00.000Z', sha: 'abc1234', verdict: 'changesRequested', hash: reportHash(findings(['P1'])) },
    ])
    assert.deepEqual((await listed(dir, 102)).map((entry) => [entry.name, entry.draft]), [['PR-102.md', null]])
    assert.deepEqual(await listed(dir, 103), [])
    assert.deepEqual(await listed(join(dir, 'missing'), 101), [])
  } finally {
    await cleanup()
  }
})

test('a report with no Reviewed commit line or no findings lists with nulls', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    await write(dir, 'PR-105.md', '# Notes\n\nfree text\n')
    assert.deepEqual((await listed(dir, 105)).map((entry) => [entry.sha, entry.verdict, entry.draft]), [[null, null, null]])
  } finally {
    await cleanup()
  }
})

test('a symlink in reportsDir is never listed', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    await mkdir(join(dir, 'reports'))
    await mkdir(join(dir, 'outside'))
    await write(join(dir, 'outside'), 'secret.md', 'top secret')
    await symlink(join(dir, 'outside', 'secret.md'), join(dir, 'reports', 'PR-106.md'))
    assert.deepEqual(await listed(join(dir, 'reports'), 106), [])
  } finally {
    await cleanup()
  }
})

test('only files the report endpoint would open are listed, so a listed report always opens', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const names = ['PR-107.md', 'PR-107-secondary.md', 'PR-107-r2.v1.md', 'PR-107-a b.md', 'PR-107-é.md', 'PR-107-a..b.md', 'PR-107-a;b.md', 'PR-107-x.md.bak']
    for (const name of names) await write(dir, name, 'Reviewed commit: `x` @ `abc1234`\n')
    const names107 = (await listed(dir, 107)).map((entry) => entry.name).sort()
    assert.deepEqual(names107, ['PR-107-r2.v1.md', 'PR-107-secondary.md', 'PR-107.md'])
    for (const name of names107) assert.equal((await readReport(dir, name)).name, name)
    // the same rule decides what the endpoint reads
    assert.ok(isReportName('PR-107-r2.v1.md') && !isReportName('PR-107-a..b.md') && !isReportName('PR-107-a b.md'))
  } finally {
    await cleanup()
  }
})

const refused = (code: string) => (error: unknown): boolean => error instanceof ReportReadError && error.code === code

test('a report is read by name from directly inside reportsDir, and anything else is refused', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const reports = join(dir, 'reports')
    await mkdir(join(reports, 'nested'), { recursive: true })
    await mkdir(join(dir, 'outside'))
    await write(reports, 'PR-101.md', 'Reviewed commit: `x` @ `abc1234`\n')
    await write(reports, 'PR-101-r2.v1.md', 'draft')
    await write(reports, 'notes.md', 'not a report name')
    await write(join(reports, 'nested'), 'PR-103.md', 'nested')
    await write(join(dir, 'outside'), 'PR-104.md', 'outside')
    await write(dir, 'PR-105.md', 'parent')
    await symlink(join(dir, 'outside', 'PR-104.md'), join(reports, 'PR-104.md'))
    await symlink(join(dir, 'PR-105.md'), join(reports, 'PR-105.md'))
    await symlink(join(reports, 'nested', 'PR-103.md'), join(reports, 'PR-103.md'))
    await symlink(join(reports, 'PR-101.md'), join(reports, 'PR-106.md'))
    await symlink(join(dir, 'outside'), join(reports, 'PR-107.md'))
    await mkdir(join(reports, 'PR-108.md'))

    assert.deepEqual(await readReport(reports, 'PR-101.md'), { name: 'PR-101.md', modifiedAt: '2026-10-26T12:00:00.000Z', raw: 'Reviewed commit: `x` @ `abc1234`\n' })
    assert.equal((await readReport(reports, 'PR-101-r2.v1.md')).raw, 'draft')
    // a symlink to another file directly inside the folder resolves inside it
    assert.equal((await readReport(reports, 'PR-106.md')).raw, 'Reviewed commit: `x` @ `abc1234`\n')

    for (const name of ['../PR-105.md', '..%2FPR-105.md', 'PR-1/../PR-101.md', 'sub/PR-103.md', '/etc/passwd', 'PR-101.md/', 'PR-101.md\0.md', 'PR-..md', 'PR-1..md', '', 'PR-.md', 'PR-x.md', 'notes.md', 'PR-101.txt', 'pr-101.md', 'PR-101.md\n']) {
      await assert.rejects(readReport(reports, name), refused('badName'), JSON.stringify(name))
    }
    // outside the folder, below it, a directory, or absent
    for (const name of ['PR-104.md', 'PR-105.md', 'PR-103.md', 'PR-107.md', 'PR-108.md', 'PR-999.md']) {
      await assert.rejects(readReport(reports, name), refused('notFound'), name)
    }
    await assert.rejects(readReport(join(dir, 'missing'), 'PR-101.md'), refused('notFound'))
  } finally {
    await cleanup()
  }
})

test('a report over the size limit is refused, and one at the limit is read', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    await write(dir, 'PR-101.md', 'x'.repeat(100))
    await write(dir, 'PR-102.md', 'x'.repeat(101))
    assert.equal((await readReport(dir, 'PR-101.md', 100)).raw.length, 100)
    await assert.rejects(readReport(dir, 'PR-102.md', 100), refused('tooLarge'))
  } finally {
    await cleanup()
  }
})

// readReport's seams on a clock that reads `clock`: every pause and every look before the bytes are read is
// recorded, nothing sleeps, `rewrite` runs before each read's bytes and `wait` during each pause
const readSeams = (clock: number, rewrite: (attempt: number) => Promise<void> = async () => {}, wait: (pause: number) => Promise<void> = async () => {}) => {
  const pauses: number[] = []
  const looks: number[] = []
  return {
    pauses,
    looks,
    seams: {
      now: () => clock,
      pause: async (ms: number) => {
        pauses.push(ms)
        await wait(pauses.length)
      },
      beforeBytes: async (attempt: number) => {
        looks.push(attempt)
        if (looks.length > 10) throw new Error('readReport did not stop reading')
        await rewrite(attempt)
      },
    },
  }
}

// a modified time `ms` after fixedTime, set on a file in seconds as utimes takes it
const touch = async (path: string, ms: number): Promise<void> => {
  const at = (fixedTime.getTime() + ms) / 1000
  await utimes(path, at, at)
}

// long after fixedTime, so a file written at fixedTime has settled
const later = fixedTime.getTime() + 60_000

test('a settled report is read once, with no pause, exactly as it is on disk, an empty one included', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    await write(dir, 'PR-101.md', 'Reviewed commit: `x` @ `abc1234`\né\t\n')
    // 0.7 ms past the second: the modified time is rounded to the millisecond, as the reader always has
    await touch(join(dir, 'PR-101.md'), 0.7)
    const stable = readSeams(later)
    assert.deepEqual(await readReport(dir, 'PR-101.md', undefined, stable.seams), { name: 'PR-101.md', modifiedAt: '2026-10-26T12:00:00.001Z', raw: 'Reviewed commit: `x` @ `abc1234`\né\t\n' })
    assert.deepEqual(stable.looks, [0])
    assert.deepEqual(stable.pauses, [])
    await write(dir, 'PR-102.md', '')
    const empty = readSeams(later)
    assert.deepEqual(await readReport(dir, 'PR-102.md', undefined, empty.seams), { name: 'PR-102.md', modifiedAt: '2026-10-26T12:00:00.000Z', raw: '' })
    assert.deepEqual(empty.looks, [0])
    assert.deepEqual(empty.pauses, [])
  } finally {
    await cleanup()
  }
})

test('a report rewritten in place while it is read is read again, and only a whole one comes back', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'PR-101.md')
    await write(dir, 'PR-101.md', 'A'.repeat(100))
    // the writer truncates the file and has written half the new report when the first read starts,
    // and finishes it while the second is under way
    const { pauses, looks, seams } = readSeams(later, async (attempt) => {
      if (attempt === 0) {
        await writeFile(path, 'B'.repeat(40))
        await touch(path, 1000)
      }
      if (attempt === 1) {
        await appendFile(path, 'C'.repeat(40))
        await touch(path, 2000)
      }
    })
    const read = await readReport(dir, 'PR-101.md', undefined, seams)
    assert.equal(read.raw, `${'B'.repeat(40)}${'C'.repeat(40)}`)
    assert.equal(read.modifiedAt, '2026-10-26T12:00:02.000Z')
    assert.deepEqual(looks, [0, 1, 2])
    assert.deepEqual(pauses, [50, 50])
  } finally {
    await cleanup()
  }
})

test('a report rewritten at the same size is read again, so its text and its modified time agree', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'PR-101.md')
    await write(dir, 'PR-101.md', 'A'.repeat(100))
    const { looks, seams } = readSeams(later, async (attempt) => {
      if (attempt === 0) {
        await writeFile(path, 'D'.repeat(100))
        await touch(path, 1000)
      }
    })
    assert.deepEqual(await readReport(dir, 'PR-101.md', undefined, seams), { name: 'PR-101.md', modifiedAt: '2026-10-26T12:00:01.000Z', raw: 'D'.repeat(100) })
    assert.deepEqual(looks, [0, 1])
  } finally {
    await cleanup()
  }
})

test('a fresh report that a paused writer has written only part of is not given back: a second read finds it finished', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    // the writer has truncated the file and written nothing, or its first chunk, then paused; nothing
    // changes during the first read, and the writer finishes during the wait that follows it
    for (const [name, start] of [['PR-101.md', ''], ['PR-102.md', 'B'.repeat(40)]] as const) {
      const path = join(dir, name)
      await write(dir, name, start)
      const { pauses, looks, seams } = readSeams(fixedTime.getTime() + 100, undefined, async (pause) => {
        if (pause === 1) {
          await writeFile(path, `${'B'.repeat(40)}${'C'.repeat(40)}`)
          await touch(path, 200)
        }
      })
      assert.equal((await readReport(dir, name, undefined, seams)).raw, `${'B'.repeat(40)}${'C'.repeat(40)}`, name)
      // it waits until the file has gone 500 ms unmodified, then reads the finished one twice
      assert.deepEqual(looks, [0, 1, 2], name)
      assert.deepEqual(pauses, [400, 500], name)
    }
  } finally {
    await cleanup()
  }
})

test('a fresh report that holds still is given back after a second read, and a future modified time costs one wait', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    await write(dir, 'PR-101.md', 'fresh')
    const fresh = readSeams(fixedTime.getTime() + 100)
    assert.deepEqual(await readReport(dir, 'PR-101.md', undefined, fresh.seams), { name: 'PR-101.md', modifiedAt: '2026-10-26T12:00:00.000Z', raw: 'fresh' })
    assert.deepEqual(fresh.looks, [0, 1])
    assert.deepEqual(fresh.pauses, [400])
    await write(dir, 'PR-102.md', 'ahead')
    const ahead = readSeams(fixedTime.getTime() - 60_000)
    assert.equal((await readReport(dir, 'PR-102.md', undefined, ahead.seams)).raw, 'ahead')
    assert.deepEqual(ahead.looks, [0, 1])
    assert.deepEqual(ahead.pauses, [500])
  } finally {
    await cleanup()
  }
})

test('a report that keeps changing while it is read is refused as changed after a bounded number of reads', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'PR-101.md')
    await write(dir, 'PR-101.md', 'A'.repeat(100))
    const { pauses, looks, seams } = readSeams(later, async (attempt) => {
      await writeFile(path, 'E'.repeat(10 + attempt))
    })
    await assert.rejects(readReport(dir, 'PR-101.md', undefined, seams), (error: unknown) =>
      refused('changed')(error) && /PR-101\.md kept changing while it was being read \(4 reads\)/.test((error as Error).message))
    assert.equal(reportReadAttempts, 4)
    assert.deepEqual(looks, [0, 1, 2, 3])
    assert.deepEqual(pauses, [50, 50, 50])
  } finally {
    await cleanup()
  }
})

test('a fresh report rewritten between reads at the same size is refused, though no single read saw a change', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'PR-101.md')
    await write(dir, 'PR-101.md', 'F'.repeat(40))
    // each read finds the file unchanged and fresh, but a writer rewrote it, at the same size, between them
    const { looks, seams } = readSeams(fixedTime.getTime() + 100, undefined, async (pause) => {
      await writeFile(path, 'G'.repeat(40))
      await touch(path, pause * 10)
    })
    await assert.rejects(readReport(dir, 'PR-101.md', undefined, seams), refused('changed'))
    assert.deepEqual(looks, [0, 1, 2, 3])
  } finally {
    await cleanup()
  }
})

test('reportsDir may itself be a symlink: the configured folder is followed, files inside it still must not leave', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    await mkdir(join(dir, 'real'))
    await symlink(join(dir, 'real'), join(dir, 'output'))
    await write(join(dir, 'real'), 'PR-101.md', 'ok')
    assert.equal((await readReport(join(dir, 'output'), 'PR-101.md')).raw, 'ok')
    assert.deepEqual((await listed(join(dir, 'output'), 101)).map((entry) => entry.name), ['PR-101.md'])
  } finally {
    await cleanup()
  }
})

// fix-pr's reports (P2.6)

const fixReport = (number: number, sha: string): string =>
  `PR: #${number} \`fix/webhook-retry\` @ \`${sha}\`\nBase: \`main\`\nPush: pushed \`bbbbbbb\` (2 commits)\n\n## Summary\n\n- **P1** is not a verdict here\n`

const at = async (dir: string, name: string, time: string): Promise<void> => utimes(join(dir, name), new Date(time), new Date(time))

test('a PR\'s fix report is listed among its reports, newest first, as kind fix with its head and no verdict', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    await write(dir, 'PR-101.md', findings(['P1']))
    await at(dir, 'PR-101.md', '2026-10-26T12:00:00Z')
    await write(dir, 'FIX-101.md', fixReport(101, 'aaaaaaa'))
    await at(dir, 'FIX-101.md', '2026-10-27T09:00:00Z')
    await write(dir, 'PR-101-codex.md', findings(['P3']))
    await at(dir, 'PR-101-codex.md', '2026-10-26T13:00:00Z')
    for (const name of ['FIX-1010.md', 'FIX-10.md', 'FIX-101-old.md', 'FIX-101.md.bak', 'fix-101.md.txt', 'FIX-0101.md']) await write(dir, name, fixReport(101, 'ccccccc'))
    assert.deepEqual(await listed(dir, 101), [
      { name: 'FIX-101.md', number: 101, kind: 'fix', draft: null, modifiedAt: '2026-10-27T09:00:00.000Z', sha: 'aaaaaaa', verdict: null, hash: reportHash(fixReport(101, 'aaaaaaa')) },
      { name: 'PR-101-codex.md', number: 101, kind: 'review', draft: 'codex', modifiedAt: '2026-10-26T13:00:00.000Z', sha: 'abc1234', verdict: 'clean', hash: reportHash(findings(['P3'])) },
      { name: 'PR-101.md', number: 101, kind: 'review', draft: null, modifiedAt: '2026-10-26T12:00:00.000Z', sha: 'abc1234', verdict: 'changesRequested', hash: reportHash(findings(['P1'])) },
    ])
    // a fix report stands beside a review report, and stands alone
    await write(dir, 'PR-102.md', findings([]))
    await write(dir, 'FIX-102.md', '# no first line\n')
    assert.deepEqual((await listed(dir, 102)).map((entry) => [entry.name, entry.kind, entry.sha, entry.draft]), [['FIX-102.md', 'fix', null, null], ['PR-102.md', 'review', 'abc1234', null]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
    await write(dir, 'FIX-103.md', fixReport(103, 'ddddddd'))
    assert.deepEqual((await listed(dir, 103)).map((entry) => entry.name), ['FIX-103.md'])
    assert.deepEqual(await listed(dir, 10), [{ name: 'FIX-10.md', number: 10, kind: 'fix', draft: null, modifiedAt: '2026-10-26T12:00:00.000Z', sha: 'ccccccc', verdict: null, hash: reportHash(fixReport(101, 'ccccccc')) }])
  } finally {
    await cleanup()
  }
})

test('a fix report\'s head is the SHA after @ on its PR: line', () => {
  assert.equal(parseFixHead(['PR: #101 `fix/webhook-retry` @ `AAAAAAA`', 'Base: `main`']), 'aaaaaaa')
  assert.equal(parseFixHead(['Base: `main`', 'PR: #101 `x` @ `not-a-sha`']), null)
  assert.equal(parseFixHead(['Reviewed commit: `x` @ `abc1234`']), null)
})

test('a symlinked fix report is never listed, and FIX-<n>.md is read with the same containment as a review report', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const reports = join(dir, 'reports')
    await mkdir(reports)
    await mkdir(join(dir, 'outside'))
    await write(reports, 'FIX-101.md', fixReport(101, 'aaaaaaa'))
    await write(join(dir, 'outside'), 'FIX-104.md', 'outside')
    await symlink(join(dir, 'outside', 'FIX-104.md'), join(reports, 'FIX-104.md'))
    await mkdir(join(reports, 'FIX-105.md'))
    assert.deepEqual(await listed(reports, 104), [])
    assert.deepEqual(await listed(reports, 105), [])
    assert.equal((await readReport(reports, 'FIX-101.md')).raw, fixReport(101, 'aaaaaaa'))
    for (const name of ['FIX-104.md', 'FIX-105.md', 'FIX-999.md']) await assert.rejects(readReport(reports, name), refused('notFound'), name)
    for (const name of ['FIX-101-old.md', 'FIX-101.md.bak', 'FIX-.md', 'FIX-1a.md', 'fix-101.md', 'FIX-101.MD', '../FIX-101.md', 'FIX-1/../FIX-101.md', 'outside/FIX-104.md', 'FIX-101.md\0', 'XFIX-101.md']) {
      await assert.rejects(readReport(reports, name), refused('badName'), JSON.stringify(name))
    }
    assert.ok(isReportName('FIX-101.md') && !isReportName('FIX-101-x.md') && isReportName('PR-101.md'))
    const big = join(dir, 'big')
    await mkdir(big)
    await write(big, 'FIX-1.md', 'x'.repeat(101))
    await assert.rejects(readReport(big, 'FIX-1.md', 100), refused('tooLarge'))
  } finally {
    await cleanup()
  }
})


// ---- stack reports ----

const stackBody = (sha: string, priorities: string[]): string =>
  `Reviewed stack: \`90\` \u2014 \`feat/top\` @ \`${sha}\` (3 layers, #101\u2013#103)\n${findings(priorities).split('\n').slice(1).join('\n')}`

test('a stack report\'s commit is the tip on its Reviewed stack line', () => {
  assert.equal(parseReviewedStack(stackBody('ABC1234', []).split('\n')), 'abc1234')
  assert.equal(parseReviewedStack(['Reviewed stack: `1234567` \u2014 `feat/top`']), null)
  assert.equal(parseReviewedStack(['Reviewed commit: `feat/top` @ `abc1234`']), null)
})

test('a stack\'s report is listed for the layer asked about only when its top layer is given, and for the top layer when every file is', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const body = stackBody('abc1234', ['P1'])
    await write(dir, 'STACK-103.md', body)
    await write(dir, 'STACK-101.md', body)
    await write(dir, 'STACK-103-codex.md', body)
    await write(dir, 'STACK-0103.md', body)
    const folder = openReportFolder()
    const entry = (number: number) => ({ name: 'STACK-103.md', number, kind: 'review', draft: null, modifiedAt: '2026-10-26T12:00:00.000Z', sha: 'abc1234', verdict: 'changesRequested', hash: reportHash(body) })
    for (const layer of [101, 102, 103]) assert.deepEqual(await folder.list(dir, layer, 103), [entry(layer)])
    // with no top known, not even the PR a file is named for lists one
    for (const layer of [101, 102, 103]) assert.deepEqual(await folder.list(dir, layer), [])
    assert.deepEqual((await folder.list(dir)).map(({ name, number }) => [name, number]), [['STACK-101.md', 101], ['STACK-103.md', 103]])
  } finally {
    await cleanup()
  }
})

test('a stack report is read by name under the same checks as every other report', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const reports = join(dir, 'reports')
    await mkdir(join(reports, 'nested'), { recursive: true })
    await write(reports, 'STACK-103.md', 'the stack')
    await write(dir, 'STACK-104.md', 'outside')
    await write(join(reports, 'nested'), 'STACK-105.md', 'nested')
    await symlink(join(dir, 'STACK-104.md'), join(reports, 'STACK-104.md'))
    await symlink(join(reports, 'nested', 'STACK-105.md'), join(reports, 'STACK-105.md'))
    await mkdir(join(reports, 'STACK-106.md'))
    assert.equal((await readReport(reports, 'STACK-103.md')).raw, 'the stack')
    await assert.rejects(readReport(reports, 'STACK-103.md', 5), refused('tooLarge'))
    for (const name of ['STACK-104.md', 'STACK-105.md', 'STACK-106.md', 'STACK-999.md']) await assert.rejects(readReport(reports, name), refused('notFound'), name)
    for (const name of ['../STACK-104.md', 'nested/STACK-105.md', 'STACK-103-codex.md', 'STACK-103..md', 'STACK-.md', 'STACK-x.md', 'stack-103.md', 'STACK-103.md\n', 'STACK-103.txt']) await assert.rejects(readReport(reports, name), refused('badName'), JSON.stringify(name))
    assert.deepEqual((await openReportFolder().list(reports, 104, 104)), [], 'a symlink is never listed')
  } finally {
    await cleanup()
  }
})
