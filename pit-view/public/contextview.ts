// public/contextview.ts
// what a Fix session, Update branch, or Resolve conflicts starts in (section 14 of DESIGN.md, The context rule), as pure functions of what GET /api/prs/{number}/context answers: the confirmation's Session line and its fresh box, the notice of a delivery that waits, and what each earlier run ran in. drawer.ts makes the elements. Nothing here reads the DOM or the clock
import type { ContextAnswer } from '../src/contextroutes.ts'
import type { AgentCell } from '../src/launcher.ts'
import type { ContextPreviews } from '../src/context.ts'
import { runnerLabels, sentence, tokenHeader } from './agent.ts'
import type { RunRequest } from './agent.ts'
import type { Confirm, DrawerModel } from './drawerview.ts'

export type { ContextAnswer }
export type ContextState = { state: 'loading' } | { state: 'error' } | { state: 'ready', answer: ContextAnswer }

// the actions and the start kind that follow the context rule
export const followsContext = (what: string): boolean => what === 'fix' || what === 'update' || what === 'resolveConflicts'

export const contextFresh = {
  label: 'Start in a fresh session',
  detail: 'Resumes and forks nothing. The new session is still given the PR\'s handoff, or a generated pack when there is none.',
} as const

// the provider a start may be held to; the first, which holds it to neither, is the default
export type ProviderPick = 'claude' | 'codex'
export const providerPicks: readonly { value: ProviderPick | '', label: string }[] = [{ value: '', label: 'Whichever knows the PR' }, { value: 'claude', label: 'Claude' }, { value: 'codex', label: 'Codex' }]
export const providerDetail = 'A session goes on only with the provider that wrote it. Picking one passes over the other\'s sessions, and hands their work over in the PR\'s handoff.'

const previewsOf = (state: ContextState, provider: ProviderPick | undefined): ContextPreviews | null =>
  state.state !== 'ready' ? null : provider === undefined ? state.answer : state.answer.on[provider]

// the drawer's model with the confirmation of a start that follows the context rule on the provider it would run on: the one picked, else the one the preview names. Until the preview is read, a start held to neither says so
export const withProvider = (model: DrawerModel, state: ContextState, confirm: Confirm | null, cell: Pick<AgentCell, 'models' | 'starts'> | null): DrawerModel => {
  if (cell === null || (confirm?.type !== 'start' && confirm?.type !== 'action') || !followsContext(confirm.type === 'start' ? confirm.kind : confirm.action)) return model
  const { provider } = confirm
  const previews = previewsOf(state, provider)
  const preview = previews === null ? null : confirm.freshSession === true ? previews.fresh : previews.choice
  const runner = provider ?? preview?.runner ?? null
  const label = runner === null ? 'Chosen when it starts' : runnerLabels[runner]
  const text = runner === null ? 'The model of the provider it runs on' : cell.models[runner]
  const none = preview?.mode === 'none' ? preview.text : null
  const missing = provider === 'claude' ? cell.starts.find((option) => option.kind === 'fix')?.commandMissing : undefined
  return {
    ...model,
    confirm: model.confirm === null ? null : { ...model.confirm, runnerLabel: label, model: text, command: `${runner === 'codex' ? '$' : '/'}${model.confirm.command.slice(1)}`, refusal: confirm.type === 'start' && missing !== undefined ? sentence(missing) : none },
    actionAsk: model.actionAsk === null ? null : { ...model.actionAsk, session: { runner: label, model: text }, canConfirm: model.actionAsk.canConfirm && none === null },
  }
}

// the confirmation's Session line, and why each better way is passed over. It is a preview: the start chooses again and says what it used
export const contextLine = (state: ContextState, fresh: boolean, provider?: ProviderPick): { text: string, passed: string[] } => {
  if (state.state === 'loading') return { text: 'Reading which session it would start in…', passed: [] }
  if (state.state === 'error') return { text: 'Which session it would start in cannot be read now. The start chooses, and its run says what it used.', passed: [] }
  const previews = previewsOf(state, provider)!
  const choice = fresh ? previews.fresh : previews.choice
  return { text: choice.text, passed: fresh ? [] : choice.passed.filter((entry) => entry.sessionKey !== null).map((entry) => `Not ${entry.mode === 'resume' ? 'resumed' : entry.mode === 'fork' ? 'forked' : 'handed over'}: ${entry.sessionKey}, since ${entry.why}.`) }
}

// the delivery that waits, or the one that waited and ended without a run; null when there is neither
export const waitNotice = (state: ContextState): { text: string, stop: boolean } | null => {
  if (state.state !== 'ready') return null
  const { waiting, ended } = state.answer
  if (waiting !== null) return { text: waiting.text, stop: true }
  return ended === null ? null : { text: `${ended.label} did not start: ${ended.why}.`, stop: false }
}

export const stopWaitRequest = (number: number, token: string): RunRequest => ({ url: `/api/deliver/${number}`, init: { method: 'DELETE', headers: { [tokenHeader]: token } } })

// what a start's answer says of the session it used, or of the wait it went into; null when it says neither
export const answeredContext = (value: unknown): string | null => {
  const { context, waiting } = (typeof value === 'object' && value !== null ? value : {}) as { context?: { text?: unknown } | null, waiting?: { text?: unknown } }
  const text = waiting?.text ?? context?.text
  return typeof text === 'string' && text !== '' ? text : null
}

export const isWaiting = (value: unknown): boolean => typeof value === 'object' && value !== null && 'waiting' in value

// the drawer's model with each run's line saying what the run really started in, for the runs the context rule started
export const withContexts = (model: DrawerModel, state: ContextState, cardRun: number | null): DrawerModel => {
  if (state.state !== 'ready' || state.answer.starts.length === 0) return model
  const texts = new Map(state.answer.starts.map((start) => [start.runId, start.text]))
  const over = <T extends { session: string | null }>(part: T, runId: number | null): T => {
    const text = runId === null ? undefined : texts.get(runId)
    return text === undefined || text === '' ? part : { ...part, session: text }
  }
  return {
    ...model,
    running: model.running === null ? null : over(model.running, cardRun),
    waiting: model.waiting === null ? null : over(model.waiting, cardRun),
    result: model.result === null ? null : over(model.result, cardRun),
    runs: { ...model.runs, rows: model.runs.rows.map((row) => over(row, row.id)) },
  }
}
