// src/keyfiles.ts
// taking the known OpenRouter keys out of the files a hermes child wrote (section 8 of DESIGN.md, Launching runs, The hermes runner), for a run (src/launcher.ts) and for a build of a work item (createBuildKeys, section 13, Builds, OpenRouter's key): each file is rewritten in place with every key replaced by [key], and one that cannot be is replaced by a notice or removed, so no key stays on disk. Nothing here writes a key, or names one in a message
import { join } from 'node:path'
import { defaultHermesProfile, tildePath } from './config.ts'
import { heldEventMargin, holdsKey, replaceKeys, withoutKeys } from './keyclear.ts'
import type { HeldKeys, KeyHolder } from './keyholder.ts'
import type { LauncherFs } from './launcher.ts'
import { profileEnvPath, readOpenRouterKey, readProfileEnvKey } from './openrouter.ts'
import type { KeyRead } from './openrouter.ts'
import type { Timers } from './poller.ts'

const keyNotice = 'Pit View removed the contents of this file because it could not take a key out of it.\n'

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

// ---- the two copies of the key ----

export type KeyCopies = { file: KeyRead, env: KeyRead, shown: { file: string, env: string } }

// openrouter.json and the .env of the Hermes profile, read now. Only read; nothing here or after it writes either
export const readKeyCopies = async (home: string, keyFile: string | undefined, profile: string | undefined): Promise<KeyCopies> => {
  const envFile = profileEnvPath(home, profile ?? defaultHermesProfile)
  const shown = { file: keyFile === undefined ? '~/.config/pit-view/openrouter.json' : tildePath(keyFile, home), env: tildePath(envFile, home) }
  const file: KeyRead = keyFile === undefined ? { missing: true } : await readOpenRouterKey(keyFile, shown.file).catch((): KeyRead => ({ missing: true }))
  const env = await readProfileEnvKey(envFile, shown.env).catch((): KeyRead => ({ missing: true }))
  return { file, env, shown }
}

const keyOf = (read: KeyRead): string | null => 'key' in read ? read.key : null
export const heldOf = ({ file, env }: Pick<KeyCopies, 'file' | 'env'>): HeldKeys => ({ file: keyOf(file), env: keyOf(env) })

// ---- the files ----

export type KeyFilesDeps = {
  fs: Pick<LauncherFs, 'readOwn' | 'replaceFile' | 'createFile' | 'rm'>
  log: (line: string) => void
}

// one file rewritten in place with every whole key replaced; an absent file is left alone. A file that is a link, is not a regular file, or has more than one link is never read or written through: it is replaced by a notice. A rewrite that fails removes the entry first and then makes the notice exclusively, so nothing is written through an existing path. of names whose file it is in the log, and atEnd is whether the text may have been cut short inside a key
export type ClearPath = (path: string, name: string, of: string, secrets: readonly string[], atEnd?: boolean) => Promise<void>

export const createClearPath = ({ fs, log }: KeyFilesDeps): ClearPath => {
  // error text from the filesystem names the path it failed on, and the child may have put a key in that name, so every message has each known key replaced by [key] first
  const said = (error: unknown, secrets: readonly string[]): string => replaceKeys(messageOf(error), secrets)

  // a path the child may have made a link, or a link to a file outside, taken out of the way: the entry itself is removed, which never touches what it leads to, and a notice is made in its place as a new file. Each step that fails is logged once and not tried again
  const replaceEntry = async (path: string, name: string, of: string, secrets: readonly string[]): Promise<void> => {
    try {
      await fs.rm(path)
    } catch (failure) {
      log(`${of}: cannot remove ${name}: ${said(failure, secrets)}`)
      return
    }
    await fs.createFile(path, keyNotice).catch((failure: unknown) => log(`${of}: cannot write a notice in place of ${name}: ${said(failure, secrets)}`))
  }

  return async (path, name, of, secrets, atEnd = true) => {
    if (secrets.length === 0) return
    try {
      const read = await fs.readOwn(path)
      if (read.kind === 'absent') return
      if (read.kind === 'unsafe') {
        log(`${of}: ${name} is a link or has more than one link, so it is replaced without being read`)
        await replaceEntry(path, name, of, secrets)
        return
      }
      const kept = withoutKeys(read.text, secrets, atEnd)
      if (kept !== read.text) await fs.replaceFile(path, kept)
    } catch (error) {
      log(`${of}: cannot take a key out of ${name}, so it is replaced: ${said(error, secrets)}`)
      await replaceEntry(path, name, of, secrets)
    }
  }
}

// ---- a build's keys ----

// everything a build's session writes in its run folder. The two streams may end inside a key; the others are whole
const streamFiles = ['stream.jsonl', 'stderr.log'] as const
const wholeFiles = ['result.json', 'result.json.tmp', 'HANDOFF.md'] as const
// how a build found again after a restart asks its key holder at its end: every quarter second for five seconds, since a holder started just before the restart may not be listening yet
const holderPauseMs = 250
const holderTries = 20

export type BuildKeysDeps = KeyFilesDeps & {
  home: string
  keyFile: string
  profile: () => string | undefined
  // absent, the launch keys do not outlive a restart, and the build is cleared with the keys the files then hold
  holder?: KeyHolder | undefined
  timers: Timers
  closed: () => boolean
}

export type BuildKeys = {
  // reads the keys a session of this build is about to start with
  read: (id: number) => Promise<void>
  // leaves them with a holder of their own while the process lives, for a server that finds the build again
  hold: (id: number, pid: number | null) => void
  // whether a text the running session wrote holds a key
  holds: (id: number, text: string) => Promise<boolean>
  // the end of a running session's output, with every key and any piece of one at either end taken out
  tail: (id: number, text: string, length: number) => Promise<string>
  // takes every key out of what the ended session left in its folder, and answers the keys; null when the server closed first, so the next start does it
  clear: (id: number, dir: string) => Promise<string[] | null>
  // the build has ended and is cleared, so its keys are held no longer
  forget: (id: number) => void
}

// how much more than it needs a caller must hand to tail, so that a key cut at its start falls in what is dropped
export const keyTailMargin = heldEventMargin

export const createBuildKeys = (deps: BuildKeysDeps): BuildKeys => {
  const { holder, timers } = deps
  const clearPath = createClearPath(deps)
  const held = new Map<number, HeldKeys>()
  const handed = new Map<number, Promise<void>>()
  const name = (id: number): string => `builds-${id}`
  const copies = (): Promise<KeyCopies> => readKeyCopies(deps.home, deps.keyFile, deps.profile())
  const ask = async (id: number): Promise<HeldKeys | null> => {
    const known = held.get(id)
    if (known !== undefined || holder === undefined) return known ?? null
    const found = await holder.fetch(name(id)).catch(() => null)
    if (found !== null) held.set(id, found)
    return found
  }
  // the keys the session started with and those the two files hold now, so a key changed meanwhile hides neither
  const secretsWith = async (launch: HeldKeys | null): Promise<string[]> => {
    const now = heldOf(await copies())
    return [...new Set([launch?.file, launch?.env, now.file, now.env].filter((key) => key != null))]
  }
  const secrets = async (id: number): Promise<string[]> => secretsWith(await ask(id))
  return {
    read: async (id) => void held.set(id, heldOf(await copies())),
    hold: (id, pid) => {
      const keys = held.get(id)
      if (keys !== undefined && holder !== undefined) handed.set(id, holder.hold(name(id), keys, pid).catch(() => undefined))
    },
    holds: async (id, text) => holdsKey(text, await secrets(id)),
    tail: async (id, text, length) => withoutKeys(text, await secrets(id)).slice(-length),
    clear: async (id, dir) => {
      let launch = await ask(id)
      for (let tried = 1; launch === null && holder !== undefined && tried < holderTries && !deps.closed(); tried++) {
        await new Promise<void>((resume) => void timers.set(resume, holderPauseMs))
        launch = await ask(id)
      }
      const known = await secretsWith(launch)
      // a close may have cut the wait for the holder short, so nothing is cleared with fewer keys than the next start may learn
      if (deps.closed()) return null
      for (const file of streamFiles) await clearPath(join(dir, file), file, `builds: build ${id}`, known)
      for (const file of wholeFiles) await clearPath(join(dir, file), file, `builds: build ${id}`, known, false)
      return known
    },
    forget: (id) => {
      held.delete(id)
      const before = handed.get(id) ?? Promise.resolve()
      handed.delete(id)
      if (holder !== undefined) void before.then(() => holder.release(name(id))).catch(() => undefined)
    },
  }
}
