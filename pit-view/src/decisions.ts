// src/decisions.ts
// the decision model (section 18 of DESIGN.md): a client for OpenRouter's Decisions API, the typed question each decision point asks, and the gate every decision point goes through. With no decision model set the gate is the existing check and nothing else: no request, no record. With one set it asks the model first; in shadow mode (the default) the existing check's answer is always the one used and the two are recorded side by side, and otherwise a confident answer is used and an unconfident one falls through to the existing check. Pit View's OpenRouter key goes in the Authorization header alone: a request whose body would carry it is never sent
import type { Clock } from './config.ts'

// the four places the conductor classifies something no rule can read (plan section 6a)
export const decisionPoints = ['stallCheck', 'endOfRun', 'buildSize', 'prLink'] as const
export type DecisionPoint = typeof decisionPoints[number]

// one typed question as the Decisions API takes it: noul is yes or no, choice picks one key of its criteria, score picks a place on an ordered scale
export type DecisionQuestion =
  | { type: 'noul', instructions: string, criteria: { true: string, false: string } }
  | { type: 'choice', instructions: string, criteria: Record<string, string> }
  | { type: 'score', instructions: string, criteria: string[] }

// a decision point's question and the words its raw answers are compared in: a noul's true and false, a choice's keys, a score's places by index
export type PointQuestion = { question: DecisionQuestion, labels: Record<string, string> }

// what one request answered: the raw answer turned into its label and the model's confidence in it, or why there is none. error never holds the key
export type AskResult = { ok: true, answer: string, confidence: number } | { ok: false, error: string }
export type Ask = (model: string, state: string, asked: PointQuestion) => Promise<AskResult>

// the settings in effect: the model (null for none), the confidence an answer must reach to be used, and whether the model only shadows the existing check
export type DecisionSettings = { model: string | null, confidence: number, shadow: boolean }
export const defaultDecisionConfidence = 0.85
export const noDecisionModel: DecisionSettings = { model: null, confidence: defaultDecisionConfidence, shadow: true }

// one asked question as the log keeps it: in shadow mode both answers; in live mode the model's, and the existing check's when the model's was not used
export type DecisionRecord = {
  at: string
  point: DecisionPoint
  // what was being decided, in Pit View's own words (a PR and a part of a run); never output a run wrote
  subject: string
  model: string
  mode: 'shadow' | 'live'
  modelAnswer: string | null
  modelConfidence: number | null
  modelError: string | null
  existingAnswer: string | null
  used: 'model' | 'existing'
  answer: string | null
  // whether the two answers were the same; null when only one of them answered
  agreed: boolean | null
}

export const decisionsEndpoint = 'https://openrouter.ai/api/v1/decisions'
const askTimeoutMs = 20_000

// the typed question of each decision point. Their state is whatever the caller hands the gate: the end of a run's output, a session's last message, a task's text, a PR and its candidates
export const stallQuestion: PointQuestion = {
  question: {
    type: 'choice',
    instructions: 'The state is the end of the output of an agent run that has written nothing new for several minutes. Is the run still working, stuck, or asking a person for something?',
    criteria: {
      working: 'It is still doing something that takes time, such as running a long command or thinking.',
      stuck: 'It has stopped making progress, or it is waiting on something that will not come.',
      asking: 'It is waiting for an answer or a decision from a person.',
    },
  },
  labels: { working: 'working', stuck: 'stuck', asking: 'asking' },
}

export const endOfRunQuestion: PointQuestion = {
  question: {
    type: 'noul',
    instructions: 'The state is the last message of an agent session that has ended. Is that message a question for the owner?',
    criteria: { true: 'The last message asks the owner a question, or waits for their answer or decision before it can go on.', false: 'The session finished its work, and its last message asks the owner nothing.' },
  },
  labels: { true: 'asking', false: 'finished' },
}

export const buildSizeQuestion: PointQuestion = {
  question: {
    type: 'choice',
    instructions: 'The state is a task an agent is about to build. How large a model does building it need?',
    criteria: {
      small: 'A small, mechanical change in one place, with nothing to design.',
      medium: 'An ordinary feature or fix across a few files, with some judgment.',
      large: 'A change across many parts, or one with real design or risk in it.',
    },
  },
  labels: { small: 'small', medium: 'medium', large: 'large' },
}

// an ambiguous link: which of the candidate work items a PR belongs to, or neither. Each candidate is a choice keyed by its Dispatch id
export const prLinkQuestion = (candidates: readonly { id: number, title: string }[]): PointQuestion => {
  const criteria: Record<string, string> = {}
  const labels: Record<string, string> = {}
  for (const candidate of candidates) {
    criteria[`item${candidate.id}`] = `The PR is work on item ${candidate.id}: ${candidate.title}`
    labels[`item${candidate.id}`] = String(candidate.id)
  }
  criteria.neither = 'The PR belongs to none of these items.'
  labels.neither = 'neither'
  return { question: { type: 'choice', instructions: 'The state is a pull request. Which of the work items in the choices is it work on?', criteria }, labels }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isProbability = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1

// the key of the largest probability, or null for none
const argmax = (probabilities: unknown): [string, number] | null => {
  if (!isObject(probabilities)) return null
  let best: [string, number] | null = null
  for (const [key, value] of Object.entries(probabilities)) if (isProbability(value) && (best === null || value > best[1])) best = [key, value]
  return best
}

// one answer read into its label and confidence. A noul answer carries the probability that its statement is true, and may carry no confidence of its own, so its confidence is that of the side it falls on. A choice or score answer that names no confidence takes its chosen option's probability
export const readAnswer = (asked: PointQuestion, answer: unknown): AskResult => {
  if (!isObject(answer)) return { ok: false, error: 'the answer is missing' }
  if (answer.type === 'refusal') return { ok: false, error: 'the model refused the question' }
  const { question, labels } = asked
  if (answer.type !== question.type) return { ok: false, error: `the answer is of type ${String(answer.type)}, not ${question.type}` }
  const given = isProbability(answer.confidence) ? answer.confidence : null
  const labeled = (raw: string, confidence: number | null): AskResult => {
    const label = Object.hasOwn(labels, raw) ? labels[raw] : undefined
    if (label === undefined) return { ok: false, error: 'the answer is not one of the choices' }
    return confidence === null ? { ok: false, error: 'the answer carries no confidence' } : { ok: true, answer: label, confidence }
  }
  if (question.type === 'noul') {
    if (!isProbability(answer.noul)) return { ok: false, error: 'the answer carries no probability' }
    const yes = answer.noul >= 0.5
    return labeled(yes ? 'true' : 'false', given ?? (yes ? answer.noul : 1 - answer.noul))
  }
  if (question.type === 'choice') {
    if (typeof answer.choice !== 'string') return { ok: false, error: 'the answer names no choice' }
    const probability = isObject(answer.probabilities) ? answer.probabilities[answer.choice] : undefined
    return labeled(answer.choice, given ?? (isProbability(probability) ? probability : null))
  }
  const best = argmax(answer.probabilities)
  if (best === null) return { ok: false, error: 'the answer carries no probabilities' }
  return labeled(best[0], given ?? best[1])
}

// the error text an answer gives, clipped, with the key cut out should it ever appear there
const scrubbed = (text: string, key: string): string => {
  const plain = key === '' ? text : text.split(key).join('[key]')
  return plain.length > 200 ? `${plain.slice(0, 200)}…` : plain
}

export type ClientDeps = {
  fetch: typeof fetch
  // Pit View's OpenRouter key, read afresh for each request, or null when there is none
  readKey: () => Promise<string | null>
  endpoint?: string
  timeoutMs?: number
}

// asks one question of the model. Never throws: a missing key, a refused request, a failure to reach the endpoint, and an answer that cannot be read are each an error that names neither the key nor the state
export const decisionClient = ({ fetch: fetchFn, readKey, endpoint = decisionsEndpoint, timeoutMs = askTimeoutMs }: ClientDeps): Ask => async (model, state, asked) => {
  let key: string | null
  try {
    key = await readKey()
  } catch {
    key = null
  }
  if (key === null || key.trim() === '') return { ok: false, error: "Pit View's OpenRouter key is not set" }
  const body = JSON.stringify({ model, state, questions: { q: asked.question } })
  // the key goes in the header alone: a state that holds it, however it got there, is never sent
  if (state.includes(key) || body.includes(key)) return { ok: false, error: 'the state holds the OpenRouter key, so it was not sent' }
  let response: Response
  try {
    response = await fetchFn(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    return { ok: false, error: `cannot reach the Decisions API: ${scrubbed(error instanceof Error ? error.message : String(error), key)}` }
  }
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    return { ok: false, error: `the Decisions API answered ${response.status} with no JSON` }
  }
  if (!response.ok) {
    const message = isObject(parsed) && isObject(parsed.error) && typeof parsed.error.message === 'string' ? parsed.error.message : 'no message'
    return { ok: false, error: `the Decisions API answered ${response.status}: ${scrubbed(message, key)}` }
  }
  const answer = readAnswer(asked, isObject(parsed) && isObject(parsed.answers) ? parsed.answers.q : undefined)
  return answer.ok ? answer : { ok: false, error: scrubbed(answer.error, key) }
}

// what a decision point hands the gate: its question and state, the check that exists today, how to read that check's answer as a label (null when it said nothing that can be compared), and how to make its own answer from the model's
export type DecideInput<T> = {
  point: DecisionPoint
  subject: string
  state: string
  asked: PointQuestion
  existing: () => Promise<T>
  labelOf: (value: T) => string | null
  fromModel: (label: string, confidence: number) => T
}
export type Decider = <T>(input: DecideInput<T>) => Promise<T>

export type DeciderDeps = {
  settings: DecisionSettings
  ask: Ask
  // stores one record; a failure is logged and changes no answer
  record: (entry: DecisionRecord) => Promise<void> | void
  clock: Clock
  log?: (line: string) => void
}

const pointWords: Record<DecisionPoint, string> = { stallCheck: 'stall check', endOfRun: 'end of run', buildSize: 'build sizing', prLink: 'PR link' }

// the gate. No model: the existing check alone, exactly as before. Shadow: both at once, the existing check's answer used whatever the model said, each disagreement logged. Live: the model first, its answer used at or above the confidence setting, and the existing check otherwise, an error included
export const makeDecider = ({ settings, ask, record, clock, log = () => {} }: DeciderDeps): Decider => {
  const model = settings.model
  if (model === null) return (input) => input.existing()
  const asking = (input: DecideInput<unknown>): Promise<AskResult> => ask(model, input.state, input.asked).catch((error: unknown): AskResult => ({ ok: false, error: `the request failed: ${error instanceof Error ? error.message : String(error)}` }))
  const keep = async (entry: DecisionRecord): Promise<void> => {
    if (entry.agreed === false) log(`decision: ${pointWords[entry.point]} of ${entry.subject}: the decision model said ${entry.modelAnswer} (${entry.modelConfidence?.toFixed(2)}), the existing check said ${entry.existingAnswer}${entry.mode === 'shadow' ? '; the existing answer stands' : ''}`)
    try {
      await record(entry)
    } catch (error) {
      log(`decision: cannot record it: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const entryOf = (input: DecideInput<unknown>, asked: AskResult, existing: string | null, used: 'model' | 'existing'): DecisionRecord => ({
    at: new Date(clock.now()).toISOString(),
    point: input.point,
    subject: input.subject,
    model,
    mode: settings.shadow ? 'shadow' : 'live',
    modelAnswer: asked.ok ? asked.answer : null,
    modelConfidence: asked.ok ? asked.confidence : null,
    modelError: asked.ok ? null : asked.error,
    existingAnswer: existing,
    used,
    answer: used === 'model' && asked.ok ? asked.answer : existing,
    agreed: asked.ok && existing !== null && used === 'existing' ? asked.answer === existing : null,
  })
  return async <T>(input: DecideInput<T>): Promise<T> => {
    const loose = input as DecideInput<unknown>
    if (settings.shadow) {
      const [asked, value] = await Promise.all([asking(loose), input.existing()])
      await keep(entryOf(loose, asked, input.labelOf(value), 'existing'))
      return value
    }
    const asked = await asking(loose)
    if (asked.ok && asked.confidence >= settings.confidence) {
      await keep(entryOf(loose, asked, null, 'model'))
      return input.fromModel(asked.answer, asked.confidence)
    }
    const value = await input.existing()
    await keep(entryOf(loose, asked, input.labelOf(value), 'existing'))
    return value
  }
}
