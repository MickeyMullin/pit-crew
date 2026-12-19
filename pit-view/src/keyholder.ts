// src/keyholder.ts
// the keys a hermes run or sweep was launched with, held across a restart of the server (section 8 of DESIGN.md, Launching runs, The OpenRouter key): at the launch the server hands them, on a pipe, to a small process of their own, which keeps them in memory only and answers on a Unix socket in a folder only the owner can open, so the server that finds the run again after a restart clears its files with the keys it was launched with. Neither side writes a key to a file, a row, an argument, the environment, or a log. Run directly, this file is that holder process: node src/keyholder.ts <socket> <pid> <grace ms>
import { spawn as spawnChild } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// the two copies of the key one launch read, each null when its file held none: openrouter.json and the Hermes profile's .env
export type HeldKeys = { file: string | null, env: string | null }

export type KeyHolder = {
  // hands one run's launch keys to a holder process of their own, which keeps them while the run's process lives and for the grace after it; never throws, and resolves once the holder answers or has failed
  hold: (name: string, keys: HeldKeys, pid: number | null) => Promise<void>
  // the launch keys the holder of this name keeps, or null when none answers: it was never made, or it has gone (the machine restarted, or its grace ran out)
  fetch: (name: string) => Promise<HeldKeys | null>
  // tells the holder of this name to forget its keys and exit; a holder that does not answer is left to its grace
  release: (name: string) => Promise<void>
}

export const holderFile = fileURLToPath(import.meta.url)

// a holder outlives its run's process by this much, so a server stopped for a while still finds it; a holder never lives longer than the cap, whatever its process does
export const defaultGraceMs = 24 * 60 * 60 * 1000
const lifetimeCapMs = 7 * 24 * 60 * 60 * 1000
const answerMs = 3000

// the folder the sockets live in: one per user, outside the state folder so a socket's path stays within the system's limit on its length, made by the owner with mode 0700 and refused when it is anything else
export const holderFolder = (): string => join('/tmp', `pit-view-keys-${process.getuid?.() ?? 0}`)

// a holder's socket: a hash of the instance's state folder and the run's name, so two instances and two runs never share one, and the name of a run never appears in the path
export const holderSocket = (stateDir: string, name: string): string =>
  join(holderFolder(), `${createHash('sha256').update(`${resolve(stateDir)}\0${name}`).digest('hex').slice(0, 24)}.sock`)

// the folder, made when missing, only while it is a real folder the owner owns that no one else can open
const ownFolder = async (folder: string): Promise<boolean> => {
  await mkdir(folder, { mode: 0o700 }).catch(() => undefined)
  const info = await lstat(folder).catch(() => null)
  return info !== null && info.isDirectory() && !info.isSymbolicLink() && info.uid === (process.getuid?.() ?? info.uid) && (info.mode & 0o077) === 0
}

const readKeys = (value: unknown): HeldKeys | null => {
  if (typeof value !== 'object' || value === null) return null
  const { file, env } = value as Record<string, unknown>
  const one = (key: unknown): string | null => typeof key === 'string' && key !== '' ? key : null
  return { file: one(file), env: one(env) }
}

// one request to a holder and its one-line answer, or null when nothing answers in time
const ask = (socket: string, request: string): Promise<string | null> => new Promise((done) => {
  let answer = ''
  let settled = false
  const finish = (value: string | null): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    connection.destroy()
    done(value)
  }
  const timer = setTimeout(() => finish(null), answerMs)
  const connection = createConnection({ path: socket })
  connection.setEncoding('utf8')
  connection.on('connect', () => connection.write(`${request}\n`))
  connection.on('data', (chunk: string) => {
    answer += chunk
    const end = answer.indexOf('\n')
    if (end >= 0) finish(answer.slice(0, end))
  })
  connection.on('error', () => finish(null))
  connection.on('close', () => finish(null))
})

export type HolderOptions = {
  stateDir: string
  // how long a holder outlives its run's process
  graceMs?: number
  log?: (line: string) => void
}

// the holder the server uses: each hold starts a process of the server's own Node, detached from the server, with the keys on its stdin and nothing of them anywhere else
export const createKeyHolder = (options: HolderOptions): KeyHolder => {
  const log = options.log ?? (() => {})
  const grace = options.graceMs ?? defaultGraceMs
  return {
    hold: async (name, keys, pid) => {
      if (keys.file === null && keys.env === null) return
      if (!await ownFolder(holderFolder())) {
        log(`keys: ${holderFolder()} is not a folder only this user can open, so no launch key is held for a restart`)
        return
      }
      await new Promise<void>((done) => {
        let finished = false
        const finish = (): void => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          child.stdout?.destroy()
          child.unref()
          done()
        }
        const child = spawnChild(process.execPath, [holderFile, holderSocket(options.stateDir, name), String(pid ?? 0), String(grace)], { detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: {} })
        const timer = setTimeout(() => {
          log(`keys: the holder for ${name} did not answer, so its launch keys may not outlive a restart`)
          finish()
        }, answerMs)
        child.on('error', (error) => {
          log(`keys: cannot start the holder for ${name}: ${error.message}`)
          finish()
        })
        child.stdout?.setEncoding('utf8')
        child.stdout?.on('data', (chunk: string) => {
          if (chunk.includes('ready')) finish()
        })
        child.stdin?.on('error', () => undefined)
        child.stdin?.end(`${JSON.stringify(keys)}\n`)
      })
    },
    fetch: async (name) => {
      const answer = await ask(holderSocket(options.stateDir, name), 'keys')
      if (answer === null) return null
      try {
        return readKeys(JSON.parse(answer))
      } catch {
        return null
      }
    },
    release: async (name) => {
      await ask(holderSocket(options.stateDir, name), 'release')
    },
  }
}

// the holder process itself: it reads the keys from stdin, answers on its socket, and exits when told to, when its run's process has been gone for the grace, or at the cap
const holderMain = async (socket: string, pid: number, graceMs: number): Promise<void> => {
  let input = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) input += chunk as string
  let keys: HeldKeys | null = null
  try {
    keys = readKeys(JSON.parse(input))
  } catch {
    keys = null
  }
  input = ''
  if (keys === null || (keys.file === null && keys.env === null)) process.exit(0)
  const held = keys
  // a socket left by an earlier holder of the same name is the owner's own and answers no one, so it is taken away; anything else at that path is left and this holder ends
  const found = await lstat(socket).catch(() => null)
  if (found !== null) {
    if (!found.isSocket() || found.uid !== process.getuid?.()) process.exit(1)
    await rm(socket, { force: true })
  }
  const stop = (): never => {
    server.close()
    void rm(socket, { force: true }).finally(() => process.exit(0))
    return undefined as never
  }
  const server = createServer((connection) => {
    let asked = ''
    connection.setEncoding('utf8')
    connection.on('error', () => undefined)
    connection.on('data', (chunk: string) => {
      asked += chunk
      const end = asked.indexOf('\n')
      if (end < 0) {
        if (asked.length > 64) connection.destroy()
        return
      }
      const request = asked.slice(0, end)
      if (request === 'keys') connection.end(`${JSON.stringify(held)}\n`)
      else if (request === 'release') {
        connection.end('released\n')
        stop()
      } else connection.destroy()
    })
  })
  server.on('error', () => process.exit(1))
  const umask = process.umask(0o177)
  server.listen(socket, () => {
    process.umask(umask)
    process.stdout.write('ready\n')
  })
  const started = Date.now()
  let goneSince: number | null = null
  setInterval(() => {
    const now = Date.now()
    let alive = false
    if (pid > 0) {
      try {
        process.kill(pid, 0)
        alive = true
      } catch (error) {
        alive = (error as NodeJS.ErrnoException).code === 'EPERM'
      }
    }
    if (alive) goneSince = null
    else goneSince ??= now
    if (now - started > lifetimeCapMs || (goneSince !== null && now - goneSince >= graceMs)) stop()
  }, Math.min(5000, Math.max(100, Math.floor(graceMs / 4))))
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === holderFile) {
  const [socket, pid, grace] = process.argv.slice(2)
  if (socket === undefined) process.exit(2)
  void holderMain(socket, Number(pid ?? 0), Number(grace ?? defaultGraceMs) || defaultGraceMs)
}
