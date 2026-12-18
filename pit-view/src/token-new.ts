// src/token-new.ts
// pnpm token:new <name> <scope>: makes a bearer token, keeps only its hash in the instance's tokens.json, and prints the token once on stdout, alone (section 17 of DESIGN.md). The instance follows PIT_VIEW_INSTANCE as the server's does
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { configFile, tildePath } from './config.ts'
import { instancePattern } from './server.ts'
import { addToken, TokenError, tokensFileName } from './tokens.ts'

const usage = 'usage: pnpm token:new <name> <scope>, where the name is 1 to 64 letters, digits, ., _, and -, and the scope is read or write'

// exit codes: 0 made, 1 refused (a name in use, a tokens.json that cannot be used, a write that failed), 2 bad usage
export const tokenNew = async ({ argv, home, env, now, out, err, random }: {
  argv: readonly string[]
  home: string
  env: Readonly<Record<string, string | undefined>>
  now: number
  out: (text: string) => void
  err: (text: string) => void
  random?: (size: number) => Buffer
}): Promise<number> => {
  if (argv.length !== 2) {
    err(`${usage}\n`)
    return 2
  }
  const [name = '', scope = ''] = argv
  const instance = env.PIT_VIEW_INSTANCE ?? ''
  if (instance !== '' && !instancePattern.test(instance)) {
    err(`token-new: PIT_VIEW_INSTANCE must be lowercase letters, digits, and -, starting with a letter, got ${instance}\n`)
    return 2
  }
  const dir = dirname(configFile(home, instance))
  const path = join(dir, tokensFileName)
  const shown = tildePath(path, home)
  try {
    const { token, entry } = await addToken({ dir, path, shown, name, scope, now, ...(random === undefined ? {} : { random }) })
    out(`${token}\n`)
    err(`token-new: stored the SHA-256 of token ${entry.name} (scope ${entry.scope}) in ${shown}; the token above is shown this once and never again\n`)
    return 0
  } catch (error) {
    if (error instanceof TokenError) {
      err(`token-new: ${error.message}\n${error.code === 'usage' ? `${usage}\n` : ''}`)
      return error.code === 'usage' ? 2 : 1
    }
    err(`token-new: cannot write ${shown}: ${(error as NodeJS.ErrnoException).code ?? 'error'}; nothing was stored\n`)
    return 1
  }
}

export const main = async (): Promise<void> => {
  process.exitCode = await tokenNew({
    argv: process.argv.slice(2),
    home: homedir(),
    env: process.env,
    now: Date.now(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  })
}

if (import.meta.main) await main()
