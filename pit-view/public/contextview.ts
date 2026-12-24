// public/contextview.ts
// what a Fix session, Update branch, or Resolve conflicts starts in (section 14 of DESIGN.md, The context rule), as pure functions of what GET /api/prs/{number}/context answers: the confirmation's Session line and its fresh box, the notice of a delivery that waits, and what each earlier run ran in. drawer.ts makes the elements. Nothing here reads the DOM or the clock
import type { ContextAnswer } from '../src/contextroutes.ts'
import type { AgentCell } from '../src/launcher.ts'
import type { ContextPreview, ContextPreviews } from '../src/context.ts'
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

type ProviderCell = Pick<AgentCell, 'models' | 'starts' | 'updateCommandMissing'>

// why Claude cannot find the command this confirmation starts, or undefined when it can
const claudeMissing = (confirm: Confirm | null, cell: ProviderCell | null): string | undefined => {
  if (cell === null || (confirm?.type !== 'start' && confirm?.type !== 'action')) return undefined
  const what = confirm.type === 'start' ? confirm.kind : confirm.action
  return !followsContext(what) ? undefined : what === 'fix' ? cell.starts.find((option) => option.kind === 'fix')?.commandMissing : cell.updateCommandMissing
}

// the previews are read for the PR, not for one command, so they do not know when Claude lacks the command this confirmation starts. The start then passes Claude over, as one held to Codex does, and the preview shown is that one; a start held to Claude cannot start, and its preview says why
export const contextFor = (state: ContextState, confirm: Confirm | null, cell: ProviderCell | null): ContextState => {
  const missing = claudeMissing(confirm, cell)
  if (state.state !== 'ready' || missing === undefined) return state
  const refused: ContextPreview = { mode: 'none', runner: null, text: `Cannot start now: ${missing}.`, sessionKey: null, cwd: null, cwdWhy: null, passed: [] }
  const { on } = state.answer
  return { state: 'ready', answer: { ...state.answer, ...on.codex, on: { ...on, claude: { choice: refused, fresh: refused } } } }
}

// the runner and the model a start would run on, as the Model line names them: "Claude · Sonnet"
const providerModel = (runner: ProviderPick, models: AgentCell['models']): string => `${runner === 'claude' ? 'Claude' : 'Codex'} · ${models[runner]}`

// the drawer's model with the confirmation of a start that follows the context rule on the provider it would run on: the one picked, else the one the preview names. While the preview is not read, or cannot be, a start held to neither names both, since it may run on either
export const withProvider = (model: DrawerModel, state: ContextState, confirm: Confirm | null, cell: ProviderCell | null): DrawerModel => {
  if (cell === null || (confirm?.type !== 'start' && confirm?.type !== 'action') || !followsContext(confirm.type === 'start' ? confirm.kind : confirm.action)) return model
  const { provider } = confirm
  const claudeGone = claudeMissing(confirm, cell)
  const previews = previewsOf(contextFor(state, confirm, cell), provider)
  const preview = previews === null ? null : confirm.freshSession === true ? previews.fresh : previews.choice
  const runner = provider ?? (preview !== null ? preview.runner : claudeGone === undefined ? null : 'codex')
  const label = runner === null ? 'Chosen when it starts' : runnerLabels[runner]
  const none = preview?.mode === 'none' ? preview.text : null
  // known from the row, so it holds before the preview is read too
  const refusal = provider === 'claude' && claudeGone !== undefined ? sentence(claudeGone) : none
  const text = refusal !== null
    ? 'None, since it cannot start now'
    : runner !== null ? providerModel(runner, cell.models) : `${providerModel('claude', cell.models)} or ${providerModel('codex', cell.models)}, whichever knows the PR`
  return {
    ...model,
    confirm: model.confirm === null ? null : { ...model.confirm, runnerLabel: label, model: text, command: `${runner === 'codex' ? '$' : '/'}${model.confirm.command.slice(1)}`, refusal },
    actionAsk: model.actionAsk === null ? null : { ...model.actionAsk, session: { runner: label, model: text }, canConfirm: model.actionAsk.canConfirm && refusal === null, refusal },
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
