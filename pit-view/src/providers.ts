// src/providers.ts
// which provider a Fix session, Update branch, Resolve conflicts, or Fix CI runs on (section 14 of DESIGN.md, The context rule): a session is only ever continued on the provider that wrote it, and a new one starts on the provider asked for, else on the one it is preferred on, else on the other when that one cannot run. Pure
import type { RunnerName, RunRunner } from './config.ts'
import type { MissingCommands } from './commands.ts'
import { commandRefusal } from './commands.ts'
import type { RunnerAvailability } from './runners.ts'
import type { Provider } from './sessions.ts'

export const providers: readonly RunnerName[] = ['claude', 'codex']
export const providerLabels: Readonly<Record<RunnerName, string>> = { claude: 'Claude', codex: 'Codex' }
// every runner a build of a work item can be started on (section 13, Builds), each once a real build on it has been seen to finish, and the name the pages and Dispatch's notes give it. The owner had the Start panel begin with Claude and Codex (#1310) and asked for a task of its own to add other providers; #1311 is that task, and it added Gemini, which runs through agy, and OpenRouter's models, which run through Hermes. Every other tool gets the copied prompt. Which models of the last two are offered is provenBy's in src/build.ts
export const buildRunners: readonly RunRunner[] = ['claude', 'codex', 'agy', 'hermes']
export const buildLabels: Readonly<Record<RunRunner, string>> = { ...providerLabels, agy: 'Gemini', hermes: 'OpenRouter' }
export const otherProvider = (runner: RunnerName): RunnerName => runner === 'claude' ? 'codex' : 'claude'

// why a provider cannot run the command now; one that is not named can
export type ProviderProblems = Readonly<Partial<Record<RunnerName, string>>>

// the same for every runner a build can be started on
export type BuildProblems = Readonly<Partial<Record<RunRunner, string>>>

// from what the status commands and Claude's command folder say; command is null while it is not known which one would run
export const providerProblems = (available: RunnerAvailability, missing: MissingCommands, command: string | null): ProviderProblems => {
  const claude = available.claude ?? (command === null ? null : commandRefusal(missing, command, 'claude'))
  return { ...(claude === null ? {} : { claude }), ...(available.codex === undefined ? {} : { codex: available.codex }) }
}

// a session's key, as the session scanners write it
export const sessionKeyOf = (run: { runner: string, sessionId: string | null }): string | null => run.sessionId === null ? null : `${run.runner}:${run.sessionId}`
export const providerOfKey = (key: string | null): RunnerName | null => providers.find((runner) => key?.startsWith(`${runner}:`) === true) ?? null

// why a session cannot be continued by this start, for its provider alone, or null
export const providerSkip = (provider: Provider, asked: RunnerName | null, problems: ProviderProblems): string | null => {
  if (provider !== 'claude' && provider !== 'codex') return 'a Hermes session cannot run fix-pr, fix-ci, or update-pr'
  if (asked !== null && asked !== provider) return `it is a ${providerLabels[provider]} session and this start runs on ${providerLabels[asked]}; work moves between the two only through a handoff`
  const problem = problems[provider]
  return problem === undefined ? null : `${providerLabels[provider]} cannot run now: ${problem}`
}

// the provider a new session starts on, or why there is none
export const providerForNew = (asked: RunnerName | null, preferred: RunnerName, problems: ProviderProblems): RunnerName | { problem: string } => {
  if (asked !== null) return problems[asked] === undefined ? asked : { problem: problems[asked] }
  const found = [preferred, otherProvider(preferred)].find((runner) => problems[runner] === undefined)
  return found ?? { problem: `${problems[preferred]}; ${problems[otherProvider(preferred)]}` }
}
