// src/sheetread.ts
// when a sheet was read, as a number no other run of pnpm intake:sheet has (section 16 of DESIGN.md, Idempotency): the time in milliseconds, moved past every number taken before it, so of two runs the one that read the sheet later always has the higher number, even when both read it in one millisecond or the clock was set back. A number is taken by making a file of its name in the instance's sheet-reads folder, which only one run can do
import { mkdir, open, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

export const sheetReadsDir = (stateDir: string): string => join(stateDir, 'sheet-reads')

const taken = async (dir: string): Promise<number[]> => (await readdir(dir)).filter((name) => /^\d{1,16}$/.test(name)).map(Number)

const highest = async (dir: string): Promise<number> => (await taken(dir)).reduce((most, number) => Math.max(most, number), 0)

// a number higher than every one taken before the call. The folder is read again once the file is made: a higher number there means another run went by meanwhile, and may have cleared the numbers between, so this one is given up for a later one. Once a number is known to be the highest, the ones below it have no more use and are cleared
export const takeRead = async (dir: string, now: () => number): Promise<number> => {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  for (;;) {
    const number = Math.max(Math.floor(now()), await highest(dir) + 1)
    const path = join(dir, String(number))
    try {
      await (await open(path, 'wx', 0o600)).close()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    const others = await taken(dir)
    if (others.some((other) => other > number)) {
      await rm(path, { force: true })
      continue
    }
    for (const other of others) if (other < number) await rm(join(dir, String(other)), { force: true })
    return number
  }
}

// what read answers, with the number of that reading. A number is taken before the reading and must still be the highest after it, else the sheet is read again under a new one: so a run with a higher number began its reading after this one ended, and can only have read the sheet as it was then or later
export const readNumbered = async <T>(dir: string, now: () => number, read: () => Promise<T>): Promise<{ readAt: number, value: T }> => {
  for (;;) {
    const readAt = await takeRead(dir, now)
    const value = await read()
    if (await highest(dir) === readAt) return { readAt, value }
  }
}
