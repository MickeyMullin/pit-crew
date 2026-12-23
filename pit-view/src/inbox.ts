// src/inbox.ts
// the intake's second door (section 16 of DESIGN.md): a pit-view/intake@1 batch written as a .json file into the instance's inbox folder is claimed into inbox/processing/, imported at the next refresh cycle as the API would import it, and moved to inbox/done/; one that is not a batch is moved to inbox/failed/ with the reason beside it
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IntakeError, OlderSheetError } from './intake.ts'
import type { BatchResult, Intake } from './intake.ts'

// the same limit as a request's body
export const maxInboxFile = 1024 * 1024
// the actor a batch from the folder is recorded under
export const inboxActor = 'inbox'

export const inboxDir = (stateDir: string): string => join(stateDir, 'inbox')

export type InboxOutcome = { name: string, outcome: 'imported', result: BatchResult } | { name: string, outcome: 'failed', reason: string } | { name: string, outcome: 'older', reason: string } | { name: string, outcome: 'kept', reason: string }

const exists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// a name in the folder that no earlier file took: name.json, then name-2.json, and so on
const freeName = async (dir: string, name: string): Promise<string> => {
  const stem = name.replace(/\.json$/, '')
  for (let attempt = 1; ; attempt += 1) {
    const candidate = attempt === 1 ? name : `${stem}-${attempt}.json`
    if (!await exists(join(dir, candidate))) return candidate
  }
}

const moveInto = async (dir: string, from: string, name: string): Promise<string> => {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const target = await freeName(dir, name)
  await rename(from, join(dir, target))
  return target
}

// the reason is written first and the file moved after it, so a failure at either step leaves the file in the inbox for the next pass, never in failed/ without its reason
const moveToFailed = async (dir: string, from: string, name: string, reason: string): Promise<string> => {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const target = await freeName(dir, name)
  const record = join(dir, `${target}.error.txt`)
  await writeFile(record, `${reason}\n`, { mode: 0o600 })
  try {
    await rename(from, join(dir, target))
  } catch (error) {
    await unlink(record).catch(() => {})
    throw error
  }
  return target
}

// the file's text, read through the descriptor that was checked: never through a symbolic link, never blocking on a FIFO, only a plain file of the owner's no larger than a request's body
const readPlain = async (path: string): Promise<{ text: string, writtenAt: number } | { refused: string }> => {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP') return { refused: 'it is a symbolic link; write the file itself' }
    throw error
  }
  try {
    const info = await handle.stat()
    const uid = process.getuid?.()
    if (!info.isFile()) return { refused: 'it is not a plain file' }
    if (uid !== undefined && info.uid !== uid) return { refused: 'it belongs to another user' }
    if (info.size > maxInboxFile) return { refused: `it is larger than ${maxInboxFile} bytes` }
    return { text: await handle.readFile('utf8'), writtenAt: info.mtimeMs }
  } finally {
    await handle.close()
  }
}

// how far ahead of the clock another writer's file may be dated, in milliseconds
const datedAhead = 60_000

// when the sheet in a file was read: the file's time. A file pnpm intake:sheet wrote carries that same time in its name, and is taken at its word even when the clock has since been set back; the time of any other file dated well ahead of the clock is doubted, so a wrong date holds up no later file
const readTime = (name: string, writtenAt: number): { at: number, doubted: boolean } => {
  const at = Math.round(writtenAt)
  const own = /^sheet-.+-(\d+)-[0-9a-f]{12}(?:-\d+)?\.json$/.exec(name)?.[1]
  return { at, doubted: Number(own) !== at && at > Date.now() + datedAhead }
}

// what one claimed file comes to: imported and moved to done/, or refused and moved to failed/ with its reason; a copy of a sheet older than the one last taken is moved to done/ unimported, the file's time being when its sheet was read. It is read and moved from its claimed path, which no writer uses, so the file moved is the file read. A failure of the store's or the disk's leaves it in processing/, where the next pass takes it up first
const settle = async (dir: string, path: string, name: string, intake: Intake, log: (line: string) => void): Promise<InboxOutcome> => {
  try {
    const read = await readPlain(path)
    let failure: string | null = null
    let result: BatchResult | null = null
    let older: string | null = null
    if ('refused' in read) {
      failure = read.refused
    } else {
      let body: unknown
      try {
        body = JSON.parse(read.text)
      } catch {
        failure = 'it is not valid JSON'
      }
      if (failure === null) {
        try {
          const { at, doubted } = readTime(name, read.writtenAt)
          result = intake.importBatch(body, inboxActor, at, doubted)
        } catch (error) {
          if (!(error instanceof IntakeError)) throw error
          if (error instanceof OlderSheetError) older = error.message
          else failure = error.message
        }
      }
    }
    if (result !== null) {
      const moved = await moveInto(join(dir, 'done'), path, name)
      log(`inbox: imported ${name} as batch ${result.batch}${result.repeat ? ' (a repeat; nothing changed)' : ''}, moved to done/${moved}`)
      return { name, outcome: 'imported', result }
    }
    if (older !== null) {
      const moved = await moveInto(join(dir, 'done'), path, name)
      log(`inbox: ${name} changed nothing, moved to done/${moved}: ${older}`)
      return { name, outcome: 'older', reason: older }
    }
    const reason = failure ?? 'unknown'
    const moved = await moveToFailed(join(dir, 'failed'), path, name, reason)
    log(`inbox: ${name} is not imported, moved to failed/${moved}: ${reason}`)
    return { name, outcome: 'failed', reason }
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error))
    log(`inbox: ${name} is kept in processing/ for the next pass: ${reason}`)
    return { name, outcome: 'kept', reason }
  }
}

const batchNames = async (dir: string): Promise<string[]> => (await readdir(dir)).filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort()

// one pass over the folder: every file whose name ends in .json and does not start with a dot, in name order. Each is first claimed, renamed into processing/, and only then read, so a writer that renames a newer batch to the same name meanwhile leaves that one in the inbox for the next pass. A writer that writes elsewhere first and renames into the folder is never read half-written. Files an earlier pass claimed and could not finish are taken first
export const importInbox = async ({ dir, intake, log }: { dir: string, intake: Intake, log: (line: string) => void }): Promise<InboxOutcome[]> => {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const processing = join(dir, 'processing')
  await mkdir(processing, { recursive: true, mode: 0o700 })
  const outcomes: InboxOutcome[] = []
  for (const name of await batchNames(processing)) outcomes.push(await settle(dir, join(processing, name), name, intake, log))
  for (const name of await batchNames(dir)) {
    let claimed: string
    try {
      claimed = await freeName(processing, name)
      await rename(join(dir, name), join(processing, claimed))
    } catch (error) {
      // gone before it could be claimed: nothing to do
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      const reason = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error))
      log(`inbox: ${name} is kept for the next pass: ${reason}`)
      outcomes.push({ name, outcome: 'kept', reason })
      continue
    }
    outcomes.push(await settle(dir, join(processing, claimed), claimed, intake, log))
  }
  return outcomes
}
