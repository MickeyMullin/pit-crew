// src/runners.ts
// whether Claude Code, Codex, and agy can run a start now (section 8 of DESIGN.md, Launching runs, Runner availability): each must be installed, a command of that name on the PATH Pit View starts runs with, and Claude Code and Codex must be signed in, as their own status commands report it. agy has no local status command, so only its install is read. Hermes is read apart, from its profile's key (src/openrouter.ts). Nothing here reads a credential: only whether a file is there and what the status commands say
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import type { RunRunner } from './config.ts'

// a runner's reason it cannot run now; a runner not named can run, or could not be told apart from one that can
export type RunnerAvailability = Readonly<Partial<Record<RunRunner, string>>>

// before the first read, and wherever no probe is given (the tests' servers), every runner can run, as before the check existed
export const runnersUnread: RunnerAvailability = {}

export type StatusAnswer = { code: number | null, stdout: string }

export type RunnerProbe = {
  // whether an executable file of this name is on the PATH runs are started with
  onPath: (name: string) => Promise<boolean>
  // the command's exit code and output, or null when it could not be run or did not answer in time
  run: (name: string, args: readonly string[]) => Promise<StatusAnswer | null>
}

const notInstalled = (label: string, name: string): string => `${label} is not installed: there is no ${name} command on the PATH Pit View starts runs with`

const firstLine = (text: string): string => {
  const line = text.trim().split('\n')[0]?.trim() ?? ''
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

// claude auth status --json answers { "loggedIn": true | false, ... }; anything else, or no answer, is not told apart from signed in, so an older Claude Code without the command is never refused
export const claudeSignIn = (answer: StatusAnswer | null): string | null => {
  if (answer === null) return null
  try {
    const parsed = JSON.parse(answer.stdout) as { loggedIn?: unknown }
    return parsed.loggedIn === false ? 'Claude Code is not signed in: claude auth status reports no login' : null
  } catch {
    return null
  }
}

// codex login status exits 0 when signed in and non-zero when not; no answer is not told apart from signed in
export const codexSignIn = (answer: StatusAnswer | null): string | null => {
  if (answer === null || answer.code === null || answer.code === 0) return null
  const said = firstLine(answer.stdout)
  return `Codex is not signed in: codex login status ${said === '' ? `exited ${answer.code}` : `says "${said}"`}`
}

export const readRunnerAvailability = async (probe: RunnerProbe): Promise<RunnerAvailability> => {
  const [claude, codex, agy] = await Promise.all([
    (async () => await probe.onPath('claude') ? claudeSignIn(await probe.run('claude', ['auth', 'status', '--json'])) : notInstalled('Claude Code', 'claude'))(),
    (async () => await probe.onPath('codex') ? codexSignIn(await probe.run('codex', ['login', 'status'])) : notInstalled('Codex', 'codex'))(),
    (async () => await probe.onPath('agy') ? null : notInstalled('Antigravity', 'agy'))(),
  ])
  return { ...claude === null ? {} : { claude }, ...codex === null ? {} : { codex }, ...agy === null ? {} : { agy } }
}

// the probe the server uses: the PATH and HOME runs are started with, and each status command given five seconds
export const systemRunnerProbe = (env: Readonly<Record<string, string>>): RunnerProbe => ({
  onPath: async (name) => {
    for (const dir of (env.PATH ?? '').split(delimiter).filter((entry) => entry !== '')) {
      const path = join(dir, name)
      try {
        await access(path, constants.X_OK)
        if ((await stat(path)).isFile()) return true
      } catch {
        // not here
      }
    }
    return false
  },
  run: (name, args) => new Promise((resolve) => {
    execFile(name, [...args], { env: { ...env }, timeout: 5000, maxBuffer: 256 * 1024 }, (error, stdout) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null
      resolve(code === null && error !== null ? null : { code, stdout: String(stdout) })
    })
  }),
})
