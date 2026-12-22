// src/providerfailure.ts
// whether a runner stopped because of its provider rather than its work (section 14 of DESIGN.md, A provider that cannot go on): a usage or rate limit, or a model that is not available to it. Read from the runner's own closing events alone, never from anything the agent or a tool wrote. Pure
import type { RunnerName } from './config.ts'

// limit: the account's usage, rate, or credit limit. model: the model the run asked for cannot be used now
export type ProviderFailure = { kind: 'limit' | 'model', message: string }

// the failure kind a run's note starts with, for each
export const providerFailureKinds = { limit: 'providerLimit', model: 'modelUnavailable' } as const

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const limitWords = /\b(?:hit your (?:\S+ ){0,3}limit|usage limit|rate limit|limit reached|out of credits|credit balance is too low|quota exceeded|exceeded your current quota)\b/i
const modelWords = /\bmodel\b.*(?:not supported|does not exist|not found|at capacity|not available|unavailable|not have access)|issue with the selected model/i

const saidIn = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 300 ? `${line.slice(0, 300)}…` : line
}

const byWords = (message: string): ProviderFailure | null =>
  limitWords.test(message) ? { kind: 'limit', message: saidIn(message) } : modelWords.test(message) ? { kind: 'model', message: saidIn(message) } : null

// Claude's last event is its result: one that is an error carries the API's own status, and its text is the error's. A result that is no error clears what an earlier turn met
const claudeFailure = (event: Record<string, unknown>): ProviderFailure | null => {
  if (event.is_error !== true) return null
  const message = typeof event.result === 'string' ? event.result : ''
  if (event.api_error_status === 429 || event.api_error_type === 'rate_limit_error' || event.api_error_type === 'billing_error') return { kind: 'limit', message: saidIn(message) || 'the API answered 429' }
  if (event.api_error_status === 404) return { kind: 'model', message: saidIn(message) || 'the API answered 404' }
  // a refused request may be either, by its words; any other status is the API's own trouble (overloaded, a lost sign-in), which moving the work is no answer to
  return event.api_error_status == null || [400, 402, 403].includes(event.api_error_status as number) ? byWords(message) : null
}

// what one stream event says of the provider: a failure, null when the event shows the provider answering, and undefined when it says nothing of it
export const providerFailureOf = (event: Record<string, unknown>, runner: RunnerName): ProviderFailure | null | undefined => {
  if (runner === 'claude') return event.type === 'result' ? claudeFailure(event) : undefined
  // Codex ends a turn it cannot finish with turn.failed, whose error is the API's; an error event before it may be a retry that then went through
  if (event.type === 'turn.started' || event.type === 'turn.completed') return null
  if (event.type !== 'turn.failed') return undefined
  return byWords(isObject(event.error) && typeof event.error.message === 'string' ? event.error.message : '')
}

// the same, read back from a failed run's note; null for any other note
export const providerFailureIn = (note: string | null): ProviderFailure | null => {
  for (const kind of ['limit', 'model'] as const) {
    const start = `${providerFailureKinds[kind]}: `
    if (note?.startsWith(start) === true) return { kind, message: note.slice(start.length) }
  }
  return null
}
