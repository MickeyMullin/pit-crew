// scripts/client-names.ts
// the second half of pnpm check: fails when a file git tracks anywhere in the repository, prompts and root scripts included, holds one of the client's names set in ~/.config/pit-crew/.env. It prints the file and the key, never the value. A clean checkout has no .env, so with none it says the check was skipped and passes
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { clientEnvFile, keysIn, readClientNames, withoutNames } from '../src/clientnames.ts'
import { tildePath } from '../src/config.ts'

export type Io = { out: (line: string) => void, err: (line: string) => void }
export type ClientNamesDeps = { cwd: string, env: Record<string, string | undefined>, home: string }

// what a tracked path holds as text: a file's contents, a link's target, or nothing for a file deleted in the working tree, a submodule's folder, or a binary file (one with a NUL byte)
const textOf = (file: string): string => {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat === undefined || stat.isDirectory()) return ''
  if (stat.isSymbolicLink()) return readlinkSync(file)
  const bytes = readFileSync(file)
  return bytes.includes(0) ? '' : bytes.toString('utf8')
}

export const runClientNames = (io: Io, { cwd, env, home }: ClientNamesDeps): number => {
  const file = clientEnvFile(home, env)
  const shown = tildePath(file, home)
  const { names, unset, problem } = readClientNames(file)
  if (problem !== null) {
    io.err(`client names check SKIPPED: ${shown}: ${problem}. No tracked file was checked for the client's names (.env.example says what to set)`)
    return 0
  }
  // git variables a hook exports would point git at another repository
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')))
  const git = (args: string[], at: string) => spawnSync('git', args, { cwd: at, env: clean, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const top = git(['rev-parse', '--show-toplevel'], cwd)
  const root = (top.stdout ?? '').trim()
  const listed = top.status === 0 ? git(['ls-files', '-z'], root) : top
  if (listed.status !== 0) {
    io.err(`client names check failed: git could not list the tracked files: ${(listed.stderr ?? '').trim()}`)
    return 1
  }
  const paths = [...new Set(listed.stdout.split('\0').filter((path) => path !== ''))]
  const found = paths.flatMap((path) => {
    const keys = keysIn(`${path}\n${textOf(join(root, path))}`, names)
    // a path can hold a name itself, so it is printed with its stand-in
    return keys.length === 0 ? [] : [`  ${withoutNames(path, names)} (${keys.join(', ')})`]
  })
  if (found.length > 0) {
    io.err(`client names check failed: ${found.length === 1 ? 'a tracked file holds' : `${found.length} tracked files hold`} a value set in ${shown}:`)
    for (const line of found) io.err(line)
    io.err('use a {{CLIENT_...}} placeholder in a prompt, and an invented name anywhere else')
    return 1
  }
  io.out(`client names check passed: ${paths.length} tracked files hold none of the values set in ${shown}`)
  if (unset.length > 0) io.err(`client names check: not set there, so NOT checked: ${unset.join(', ')}`)
  return 0
}

if (import.meta.main) {
  process.exitCode = runClientNames({ out: (line) => console.log(line), err: (line) => console.error(line) }, { cwd: process.cwd(), env: process.env, home: homedir() })
}
