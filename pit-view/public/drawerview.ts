// public/drawerview.ts
// the Agent drawer's words and shapes, as pure functions of the open row, the runs and reports
// fetched for it, and the drawer's own confirmation state; drawer.ts turns the model into
// elements. Nothing here reads the DOM or the clock: every time is passed in
import type { ClosedRow, IssueKind, LastReadings, MineRow, OpenRow, OtherRow, ReviewerState } from '../src/derive.ts'
import type { RecordedRole, RunModels } from '../src/models.ts'
import type { ConsolidationRecord, Disposition, RecordFinding } from '../src/tandem.ts'
import type { SessionStart } from '../src/cache.ts'
import type { ReportEntry } from '../src/reportlist.ts'
import { actionConfirmModel, actionOffers, p3Model } from './actionsview.ts'
import type { ActionConfirm, ActionConfirmModel, ActionKind, ActionOffer, P3Model, PersonChoice } from './actionsview.ts'
import { commandLine, doneTone, postedForms, roleOutcomeWords, runnerLabels, sentence, stepTitle, unpostedWords } from './agent.ts'
import type { AgentCell, AgentResult, ClearMarkOffer, DoneTone, FixPromptAsk, PostForm, SecondaryAsk, RunnerModels, RunnerName, ReviewPart, RunView, StartKind, StartOption, StepSlot, StoredOffer } from './agent.ts'
import type { RunRunner } from '../src/config.ts'
import type { ModelPick, StartChoices } from '../src/launcher.ts'
import { formatCached, shortSha } from './format.ts'
import { entryRow } from './reportentries.ts'
import type { EntryRow } from './reportentries.ts'
import { safeHref } from './safeurl.ts'

export type Loadable<T> = { state: 'loading' } | { state: 'error', message: string } | { state: 'ready', items: T[] }

// what the drawer is asking about: a start waiting for its Start, a stop waiting for its Stop, or a direct action on the PR waiting for its confirmation
export type Confirm =
  // model is the registry id the confirmation's model picker names for this run alone, undefined while none is picked. checkComments is the Self-review's box, omitStanding the checkbox that leaves the standing instructions out of this start (unchecked until clicked), extraOn the checkbox of a review's Special instructions box (unchecked until clicked), and extraText what was typed in that box, undefined until then; freshSession is the Start in a fresh session box of a start that would resume an earlier session (unchecked until clicked): all five live here, so they last as long as this confirmation and no longer, and none is ever stored. fixPrompt is set only on a Fix session asked for from the relevancy check's prompt, which it hands over. secondary is the runner and registry id a review in tandem's Secondary reviewer picker names for this run alone, undefined while it shows the review pair's own secondary
  | { type: 'start', kind: StartKind, runner: RunRunner, model?: string, checkComments?: boolean, omitStanding?: boolean, extraOn?: boolean, extraText?: string, fixPrompt?: FixPromptAsk, freshSession?: boolean, secondary?: SecondaryAsk, provider?: RunnerName }
  | { type: 'stop', andOpen: boolean, runId: number }
  // a re-read of the latest run's result, with everything its confirmation showed
  | { type: 'reread', runId: number, repo: string, viewer: string, headSha: string, baseRef: string }
  // Post it's confirmation, with everything it showed
  | { type: 'post', runId: number, repo: string, viewer: string, headSha: string, form: PostForm }
  // the post button's confirmation for a stored report: the form asked for, the commit the report reviewed, the head now, and the CI state it showed
  | { type: 'storedPost', runId: number, repo: string, viewer: string, headSha: string, reviewedSha: string, form: PostForm, ci: StoredOffer['ci'] }
  // Clear mark's confirmation: the run whose post ended with an unknown outcome, the form it was begun as (null when not recorded), and when that attempt began
  | { type: 'clearMark', runId: number, repo: string, viewer: string, form: PostForm | null, attemptedAt: string }
  | ActionConfirm

// the control that opened the drawer, named by its data-focus-key, so focus can go back to it
export type Opener = { key: string, number: number }

export type Tone = DoneTone | 'blue'

// the header: the PR as the row carries it
export type HeaderModel = {
  number: number
  url: string
  heading: string
  author: string
  title: string
  // head → base · head 755b78b
  refs: string
}

// a Closed row alone knows its head branch and neither its base nor its head
const refsText = (row: Pick<OpenRow, 'headRef' | 'baseRef' | 'headOid'>): string => {
  if (row.headRef === '' || row.baseRef === '') return row.headRef
  return `${row.headRef} → ${row.baseRef} · head ${shortSha(row.headOid)}`
}

export const headerModel = (row: OpenRow): HeaderModel => ({
  number: row.number,
  url: row.url,
  heading: `Agent for #${row.number}`,
  // a PR the auto-review log opened after it closed has neither an author nor refs to show
  author: row.author.login === '' ? '' : `${row.author.alias} · @${row.author.login}`,
  title: row.title,
  refs: refsText(row),
})

// the row of a PR that is no longer open, for a run the auto-review log names: the title the log kept and the PR's address, and an idle cell with no start to offer, so the drawer has the run's own card, its previous runs, and its reports, and nothing it could start or change
export const goneRow = (number: number, title: string | null, url: string): OpenRow => ({
  number,
  url,
  title: title ?? '',
  author: { login: '', alias: '' },
  headRef: '', baseRef: '', headOid: '', headSha: '',
  section: 'others',
  agent: {
    state: 'idle', label: 'Review', action: { kind: 'review', label: 'Review', command: 'review-pr', args: [String(number)], runner: 'claude' }, starts: [],
    models: { claude: '', codex: '' }, lastReviewAt: null,
    runId: null, runner: null, command: null, args: null, status: null, startedAt: null, lastStepAt: null, step: null,
    steps: [], tandem: false, commit: null, finishedAt: null, text: null, result: null, question: null, note: null, jumped: false, resolvedByHand: false, firstNote: null, resume: null, costUsd: null,
    extraInstructions: null, recorded: null, sessionStart: null, origin: null, queuedAt: null, posted: null, postOffer: null, storedOffer: null, stackRun: null,
  },
} as unknown as OpenRow)

// the row the read-only drawer draws a Closed PR from: what the closed search says of it and, when the cache still holds them, the base and head it last had, with goneRow's idle cell, which offers no start
export const closedDrawerRow = (row: ClosedRow, last: LastReadings | null): OpenRow => ({
  ...goneRow(row.number, row.title, row.url),
  author: row.author,
  headRef: row.headRef,
  ...last === null ? {} : { baseRef: last.baseRef, headOid: shortSha(last.headSha), headSha: last.headSha },
})

export const goneText = (number: number): string => `#${number} is no longer open`

// the Start section: one button per offered start, in the order the server offers them (the tandem review first where one is offered, then the plain review). A start that cannot run says why in the drawer's own text; when every button gives the same reason it is said once. A Fix session offered only for the relevancy check's prompt has no button here: it is started from the prompt, since without it there is nothing to fix
export type StartButton = { kind: StartKind, text: string, disabled: boolean, reason: string | null }
export type StartsModel = { buttons: StartButton[], shared: string | null }

export const startsModel = (cell: AgentCell, open: boolean, number: number): StartsModel => {
  const closed = open ? null : `Starting is off: ${goneText(number)}.`
  const buttons = cell.starts.filter((option) => !promptOnly(option)).map((option): StartButton => {
    const reason = closed ?? (option.unavailable === null ? null : sentence(option.unavailable))
    return { kind: option.kind, text: option.button, disabled: reason !== null, reason }
  })
  const first = buttons[0]?.reason ?? null
  if (first !== null && buttons.every((button) => button.reason === first)) {
    return { buttons: buttons.map((button) => ({ ...button, reason: null })), shared: first }
  }
  return { buttons, shared: null }
}

// a Fix session the PR offers for the relevancy check's prompt alone: GitHub shows no request and no self-review of its head has findings
const promptOnly = (option: StartOption): boolean =>
  option.kind === 'fix' && option.fix !== undefined && !option.fix.remote && option.fix.selfReview === null && option.fix.relevancy !== null

// the relevancy check's prompt a Fix session can take now: the latest run's, while it is a done check of the current head that found updates needed and the PR offers a Fix session for it; null otherwise
export const cellPrompt = (cell: AgentCell): FixPromptAsk | null => {
  const result = cell.result
  if (cell.state !== 'done' || cell.status !== 'done' || cell.runId === null || result?.kind !== 'relevancy' || result.needsUpdates !== true || result.fixPrompt === null) return null
  const offered = optionOf(cell, 'fix')?.fix?.relevancy?.runId
  return offered === cell.runId ? { runId: cell.runId, text: result.fixPrompt } : null
}

export const optionOf = (cell: AgentCell, kind: StartKind): StartOption | undefined =>
  cell.starts.find((option) => option.kind === kind)

// the model picker of a slot start's confirmation (StartChoices): what a pick of value means, the registry id picked and the runner it runs on. A model that is not offered, or is disabled, is no pick, and the first entry (empty) is the chosen runner's own model, or the slot's runner when the chosen one has none of its own, as Hermes has none unless its slot names it
export const pickModel = (option: Pick<StartOption, 'choice'>, runner: RunRunner, value: string): { runner: RunRunner, model?: string } => {
  const choice = option.choice
  const pick = choice?.picks.find((candidate) => candidate.id === value && candidate.disabled === null)
  if (pick !== undefined) return { runner: pick.runner, model: pick.id }
  return { runner: choice === undefined || choice.byRunner[runner]?.text != null ? runner : choice.runner }
}

// what a start's confirmation shows and what its Start sends, settled against the start's options as they are now: a model picked for this run while it is still offered and enabled, with its runner. A pick no longer offered, or now disabled (its entry left the registry, or Hermes became unavailable, while the confirmation was open), is dropped, and so is a runner that only that pick gave and that has no model of its own; a runner the start does not offer gives way to the start's default. The confirmation and the request are both built from this, so what is shown is what runs
export const settledStart = (option: Pick<StartOption, 'kind' | 'runners' | 'choice'>, configured: RunRunner, runner: RunRunner, model?: string): { runner: RunRunner, model?: string } => {
  const pick = model === undefined ? undefined : option.choice?.picks.find((candidate) => candidate.id === model && candidate.disabled === null)
  if (pick !== undefined) return { runner: pick.runner, model: pick.id }
  const kept = model === undefined ? runner : pickModel(option, runner, '').runner
  return { runner: option.runners.includes(kept) ? kept : defaultRunner(option, configured) }
}

// the picker's entries: the chosen runner's own model first, then every registry model, one this start cannot run disabled with its reason
export type PickChoice = { value: string, label: string, disabled: boolean }
export const pickChoices = (choice: StartChoices, runner: RunRunner): PickChoice[] => [
  { value: '', label: choice.byRunner[runner]?.text ?? 'Choose a model', disabled: false },
  ...choice.picks.map((pick): PickChoice => ({ value: pick.id, label: pick.disabled === null ? pick.label : `${pick.label}: ${pick.disabled}`, disabled: pick.disabled !== null })),
]

// the runner a start opens with: for a start that reads a slot, the runner its slot resolves to (the server's choice); otherwise the configured one, but Claude for tandem, and never one the start does not work with
export const defaultRunner = (option: Pick<StartOption, 'kind' | 'runners' | 'choice'>, configured: RunRunner): RunRunner => {
  if (option.choice !== undefined && option.runners.includes(option.choice.runner)) return option.choice.runner
  if (option.kind === 'tandem') return 'claude'
  return option.runners.includes(configured) ? configured : option.runners[0] ?? 'claude'
}

// a review in tandem's two reviewer pickers (section 8 of DESIGN.md, Drawer, Start): each a runner and a model, from every runner the registry has. A runner is offered when the registry lists a model of it, or, for the primary, when the start runs on it with a model of its own (Claude and Codex from the agent settings); one whose every model this start cannot run is disabled with that reason
export type ReviewerRunner = { name: RunRunner, label: string, disabled: string | null }
export type ReviewerPicker = { runners: ReviewerRunner[], runner: RunRunner, models: PickChoice[], pick: string }

const runnerOrder: readonly RunRunner[] = ['claude', 'codex', 'hermes', 'agy']

// a runner that cannot run now (not installed or not signed in, choice.unavailable) is disabled with that reason, whatever models it has
const reviewerRunners = (picks: readonly ModelPick[], own: readonly RunRunner[], unavailable: StartChoices['unavailable']): ReviewerRunner[] =>
  runnerOrder.filter((name) => own.includes(name) || picks.some((pick) => pick.runner === name)).map((name): ReviewerRunner => {
    const models = picks.filter((pick) => pick.runner === name)
    const blocked = unavailable?.[name] ?? (own.includes(name) || models.some((pick) => pick.disabled === null) ? null : models[0]?.disabled ?? null)
    return { name, label: runnerLabels[name], disabled: blocked }
  })

const modelChoice = (pick: ModelPick): PickChoice => ({ value: pick.id, label: pick.disabled === null ? pick.label : `${pick.label}: ${pick.disabled}`, disabled: pick.disabled !== null })

// the first reviewer's picker: its runner, and each registry model of that runner, opened on the review pair's primary while nothing else is picked
export const primaryPicker = (choice: StartChoices, _runners: readonly RunRunner[], runner: RunRunner, model: string | undefined): ReviewerPicker => {
  const models = choice.picks.filter((pick) => pick.runner === runner).map(modelChoice)
  const slotPick = choice.picks.find((pick) => pick.source === 'slot')
  const ownSlot = choice.byRunner[runner]?.source === 'slot' ? choice.byRunner[runner]!.text : null
  const slotMissing = model === undefined && ownSlot != null && !models.some((entry) => entry.value === slotPick?.id)
  return {
    runners: reviewerRunners(choice.picks, [], choice.unavailable),
    runner,
    models: slotMissing ? [{ value: '', label: ownSlot, disabled: false }, ...models] : models,
    pick: model ?? (slotPick?.runner === runner && models.some((entry) => entry.value === slotPick.id) ? slotPick.id : slotMissing ? '' : models[0]?.value ?? ''),
  }
}

// what choosing a runner in the first reviewer's picker asks for: the review pair's primary when that runner holds it, otherwise its first registry model this start can run; a runner with none changes nothing
export const primaryRunnerPick = (option: Pick<StartOption, 'choice'>, current: { runner: RunRunner, model?: string }, runner: RunRunner): { runner: RunRunner, model?: string } => {
  const choice = option.choice
  if (choice === undefined) return current
  if (choice.byRunner[runner]?.source === 'slot' && choice.unavailable?.[runner] === undefined) return { runner }
  const first = choice.picks.find((pick) => pick.runner === runner && pick.disabled === null)
  return first === undefined ? current : { runner, model: first.id }
}

// the second reviewer a start sends, settled against the start's options as they are now: a pick still offered and enabled, on the runner it names; anything else (no pick, or one the start stopped offering) is the review pair's own secondary, which sends nothing
export const settledSecondary = (option: Pick<StartOption, 'choice'>, secondary: SecondaryAsk | undefined): SecondaryAsk | undefined => {
  if (secondary === undefined) return undefined
  const pick = option.choice?.secondary?.picks.find((candidate) => candidate.id === secondary.model && candidate.runner === secondary.runner && candidate.disabled === null)
  return pick === undefined ? undefined : { runner: pick.runner, model: pick.id }
}

// the second reviewer's picker: its runner, and each registry model of that runner, the review pair's secondary selected while nothing else is picked
export const secondaryPicker = (choice: StartChoices, secondary: SecondaryAsk | undefined): ReviewerPicker | null => {
  const offer = choice.secondary
  if (offer === undefined) return null
  const runner = secondary?.runner ?? offer.runner
  const models = offer.picks.filter((pick) => pick.runner === runner).map(modelChoice)
  // the slot's secondary is always selectable as itself, even when the registry no longer lists it by that id
  const slotMissing = secondary === undefined && !models.some((entry) => entry.value === offer.id)
  return {
    // a runner whose every model this start cannot run is disabled, the review pair's own included, so a secondary Hermes slot while Hermes is unavailable reads as such
    runners: reviewerRunners(offer.picks, [], choice.unavailable),
    runner,
    models: slotMissing ? [{ value: '', label: offer.text.split(' · Consolidator: ')[0] ?? offer.text, disabled: false }, ...models] : models,
    pick: secondary?.model ?? (slotMissing ? '' : offer.id ?? ''),
  }
}

// why Start is off for the second reviewer, or null: with no pick of its own, the review pair's secondary is what would run, and while this start cannot run it (a Hermes model while Hermes is unavailable) the confirmation does not start until another is picked. A pick is always one the start can run, since settledSecondary drops any other
export const secondaryBlocked = (option: Pick<StartOption, 'choice'>, secondary: SecondaryAsk | undefined): string | null => {
  const offer = option.choice?.secondary
  if (offer === undefined || settledSecondary(option, secondary) !== undefined) return null
  const own = offer.picks.find((pick) => pick.id === offer.id)
  return own === undefined || own.disabled === null ? null : `The secondary reviewer, ${own.id}, cannot run (${own.disabled}). Pick another secondary reviewer to start.`
}

// why Start is off for the runner a slot start runs on, or null: a runner that cannot run now (not installed or not signed in, src/runners.ts) is never started, and a review in tandem names it as its primary reviewer. A start that resumes an earlier session runs on that session's runner, not the one chosen here
export const runnerBlocked = (option: Pick<StartOption, 'choice' | 'kind'>, runner: RunRunner, resuming = false): string | null => {
  const reason = resuming ? undefined : option.choice?.unavailable?.[runner]
  if (reason === undefined) return null
  return option.kind === 'tandem' ? `The primary reviewer cannot run: ${reason}. Pick another primary reviewer to start.` : `${reason}. Choose another runner to start.`
}

// what a choice in the second reviewer's picker asks for: the review pair's own secondary sends nothing, so picking it (or its runner) drops the pick; another runner takes its first model this start can run; a model is that model on its runner
export const secondaryPick = (option: Pick<StartOption, 'choice'>, current: SecondaryAsk | undefined, change: { runner: RunRunner } | { model: string }): SecondaryAsk | undefined => {
  const offer = option.choice?.secondary
  if (offer === undefined) return undefined
  if ('runner' in change) {
    if (change.runner === offer.runner) return undefined
    const first = offer.picks.find((pick) => pick.runner === change.runner && pick.disabled === null)
    return first === undefined ? current : { runner: first.runner, model: first.id }
  }
  if (change.model === '' || change.model === offer.id) return undefined
  const pick = offer.picks.find((candidate) => candidate.id === change.model && candidate.disabled === null)
  return pick === undefined ? current : { runner: pick.runner, model: pick.id }
}

// whether a start asks for the comments check: the box is checked and this start offers it
export const commentsCheckOn = (asked: { checkComments?: boolean }, option: Pick<StartOption, 'checkCommentsArgs'>): boolean =>
  asked.checkComments === true && option.checkCommentsArgs !== undefined

// the standing instructions a start sends: the text its confirmation shows, only when this start offers them, they are not empty once space is trimmed, and the omit checkbox is unchecked; otherwise undefined, which sends no field and starts without them. The server takes them only while they are still the standing instructions in effect
export const standingInstructionsSent = (asked: { omitStanding?: boolean }, option: Pick<StartOption, 'extraInstructions'>): string | undefined => {
  if (option.extraInstructions === undefined || asked.omitStanding === true) return undefined
  const text = option.extraInstructions.standing
  return text.trim() === '' ? undefined : text
}

// the special instructions a start sends: the box's text, only when this start offers the box, its checkbox is checked, and the text is not empty once space is trimmed; otherwise undefined, which sends no field
export const specialInstructionsSent = (asked: { extraOn?: boolean, extraText?: string }, option: Pick<StartOption, 'extraInstructions'>): string | undefined => {
  if (option.extraInstructions === undefined || asked.extraOn !== true) return undefined
  const text = asked.extraText ?? ''
  return text.trim() === '' ? undefined : text
}
export type StartConfirmModel = {
  kind: StartKind
  heading: string
  title: string
  // the command as the runner receives it
  command: string
  // the runners to choose between; one means no choice is shown
  runners: { name: RunRunner, label: string }[]
  runner: RunRunner
  runnerLabel: string
  // the model the chosen runner will start with, and every runner's, which the launcher named from the configuration the command is built from. A start that reads a slot names the runner and where the model comes from too (the server's choice), as in "Opus (Claude Code), from the review slot"
  model: string
  models: RunnerModels
  // a start that reads a slot whose model cannot be used says why, whichever runner is chosen; null otherwise
  modelNotice: string | null
  // a slot start's model picker and the value it shows (empty for no pick); null for a start that reads no slot
  picks: PickChoice[] | null
  pick: string
  // a review in tandem names its second reviewer and its consolidator, each from its slot, with a notice when one of them cannot run; both null for every other start
  secondary: string | null
  secondaryNotice: string | null
  // a review in tandem's Primary reviewer and Secondary reviewer pickers, which take the place of the runner choice and the model picker; null for every other start
  reviewers: { primary: ReviewerPicker, secondary: ReviewerPicker } | null
  // a review in tandem whose two reviewers run the same model says the review is then less independent, and still starts; null otherwise
  sameModel: string | null
  // the Self-review's box; null for a start that does not offer it
  commentsCheck: { label: string, detail: string, checked: boolean } | null
  // a review's standing instructions from Settings, shown whole with the checkbox that omits them from this start alone; null for a start that does not offer them and while none are set
  standing: { label: string, note: string, text: string, omit: { label: string, detail: string, checked: boolean } } | null
  // a review's Special instructions box, behind a checkbox; null for a start that does not offer it. The text is kept while the box is unchecked and hidden
  extraBox: { label: string, toggle: string, detail: string, checked: boolean, text: string } | null
  // a start that would resume the PR's latest review session (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session): the box that starts it fresh instead, unchecked until clicked, and the line that names the session and the run it resumes, or says it starts fresh; both null for every other start
  freshBox: { label: string, detail: string, checked: boolean } | null
  session: string | null
  effect: string
  effectKind: StartOption['posts']['kind']
  // a Fix session's line about what it acts on; null for every other start, and for an entry from before the field
  sources: string | null
  // the relevancy check's prompt a Fix session hands over, shown whole under the command; null for every other start
  prompt: string | null
  // a start that pushes to the PR's branch is confirmed with a caution treatment and this plain
  // line about the push; null for a review
  caution: string | null
  confirm: string
  busy: string
  // a review start that would wait also offers Start immediately (jump queue): the button and the line that says what it does; null otherwise
  jump: { button: string, text: string } | null
  // a start on a PR whose auto-review run is only queued says the start replaces that run; null otherwise
  replaces: string | null
  // why Start is off for the runner chosen: Claude's command for this start is not installed (src/commands.ts); null otherwise, and whenever another runner is chosen
  refusal: string | null
}

// null when the PR no longer offers that start. A Fix session pushes commits, so its confirmation
// names the branch in its heading, says plainly what the push does, and has a Start of its own
// what a Fix session says it addresses: the command's default, the more recent of GitHub's requested changes and the latest self-review report, which it names at its short SHA when the PR has one for its current head
// a Fix session started from the relevancy check's prompt addresses that prompt, and the default sources besides when the PR has any
export const fixPromptSourcesLine = (fix: StartOption['fix']): string => {
  if (fix === undefined || (!fix.remote && fix.selfReview === null)) return 'It addresses the relevancy check\'s prompt below; GitHub shows no request and this PR has no self-review report for its current head.'
  return (fixSourcesLine(fix) ?? '').replace(/^It addresses /, 'It addresses the relevancy check\'s prompt below, as well as ')
}

export const fixSourcesLine = (fix: StartOption['fix']): string | null => {
  if (fix === undefined) return null
  const base = 'It addresses the more recent of GitHub\'s requested changes and your self-review report'
  if (fix.selfReview === null) return `${base}; this PR has no self-review report for its current head, so it addresses GitHub's requests.`
  const named = `${base} at ${fix.selfReview.sha}`
  return fix.remote ? `${named}.` : `${named}; GitHub shows no request, so it addresses that report.`
}

// what a Fix CI start says it reads and does: the checks failing on the head its confirmation names, required or not, and what it leaves alone
export const fixCiSourcesLine = (offer: StartOption['fixCi']): string | null => {
  if (offer === undefined) return null
  const read = offer.failing === 1 ? 'the 1 check failing on head ' + offer.head + ' and the log of its failed run' : `the ${offer.failing} checks failing on head ${offer.head} and the logs of their failed runs`
  return `It reads ${read}, fixes only the failures this PR clearly causes, and reports flaky or infrastructure failures and tooling fixes without making them. It re-runs no check.`
}

export const startConfirmModel = (row: Pick<OpenRow, 'number' | 'title' | 'headRef'>, cell: AgentCell, kind: StartKind, runner: RunRunner, checkComments = false, extraText?: string, extraOn = false, fixPrompt?: FixPromptAsk, model?: string, omitStanding = false, freshSession = false, secondaryAsked?: SecondaryAsk): StartConfirmModel | null => {
  const option = optionOf(cell, kind)
  if (option === undefined) return null
  // the prompt rides on a Fix session alone, as the file the flag names; the command shows the flag, never the text
  const handed = kind === 'fix' ? fixPrompt ?? null : null
  // a model picked for this run sets the runner, which may be one the slot offers no runner choice for, as Hermes; a pick the start no longer offers is dropped, as Start drops it
  const settled = settledStart(option, cell.action.runner, runner, model)
  const pick = settled.model === undefined ? undefined : option.choice?.picks.find((candidate) => candidate.id === settled.model)
  const chosen = settled.runner
  const runners = option.runners.includes(chosen) ? option.runners : [...option.runners, chosen]
  // what the chosen runner starts with, from the server's choice for a start that reads a slot: the model and its source, and for Hermes its own command and post line
  const picked = option.choice?.byRunner[chosen]
  const secondary = option.choice?.secondary
  // a review in tandem's second reviewer as picked for this run, settled as Start settles it, and the entry it names
  const second = settledSecondary(option, secondaryAsked)
  const secondPick = second === undefined ? undefined : secondary?.picks.find((candidate) => candidate.id === second.model)
  // the model ids of the two reviewers, to say when they are the same: the first's pick, or the slot's own entry while its runner is the slot's; the second's pick, or the review pair's secondary
  const firstId = pick?.id ?? (picked?.source === 'slot' ? option.choice?.picks.find((candidate) => candidate.source === 'slot')?.id : undefined)
  const secondId = second?.model ?? secondary?.id ?? undefined
  const posts = picked?.posts ?? option.posts
  const push = posts.kind === 'push'
  const checked = commentsCheckOn({ checkComments }, option)
  // a start that resumes runs on the earlier session's runner and model, so its arguments are the start's own, never a fresh pick's; the runner and model chosen here are what it starts with only if it starts fresh
  const resumable = option.resumable
  const resuming = resumable !== undefined && !freshSession
  const args = checked ? option.checkCommentsArgs ?? option.args : resuming ? option.args : picked?.args ?? option.args
  const sent = specialInstructionsSent({ extraOn, ...(extraText === undefined ? {} : { extraText }) }, option)
  const kept = standingInstructionsSent({ omitStanding }, option)
  // the command shows the flag, and never the text, when standing or special instructions are sent
  const flagged = handed !== null
    ? [...args, '--extra-instructions']
    : option.extraInstructions !== undefined && (sent !== undefined || kept !== undefined) ? [...args, option.extraInstructions.flag] : args
  // what the resumed run starts with, built as the server builds it: the flags of the earlier run it carries, on any runner
  const shown = resuming ? resumedArgsShown(flagged, resumable.carried, resumable.runner) : flagged
  const effects = resuming ? resumable.posts : posts
  return {
    kind,
    heading: kind === 'fixCi' ? `Push CI fixes to ${row.headRef}?` : push ? `Push fixes to ${row.headRef}?` : `${option.label} #${row.number}?`,
    title: row.title,
    command: commandLine({ command: option.command, args: shown }, resuming ? resumable.runner : chosen),
    runners: runners.map((name) => ({ name, label: runnerLabels[name] })),
    runner: chosen,
    runnerLabel: runnerLabels[chosen],
    // a review in tandem names the primary, which is the model its own runner starts with
    model: `${secondary === undefined ? '' : 'Primary: '}${resuming ? `${resumable.text}, the model of the session it resumes` : pick?.text ?? picked?.text ?? (chosen === 'hermes' || chosen === 'agy' ? runnerLabels[chosen] : cell.models[chosen])}`,
    models: cell.models,
    modelNotice: option.choice?.notice ?? null,
    picks: option.choice === undefined ? null : pickChoices(option.choice, chosen),
    pick: pick?.id ?? '',
    secondary: secondary === undefined ? null : secondPick === undefined ? `Secondary: ${secondary.text}` : `Secondary: ${secondPick.text} · Consolidator: ${secondary.consolidator}`,
    secondaryNotice: secondary?.notice ?? null,
    reviewers: option.choice === undefined || secondary === undefined ? null : {
      primary: primaryPicker(option.choice, runners, chosen, pick?.id),
      secondary: secondaryPicker(option.choice, second) as ReviewerPicker,
    },
    sameModel: secondary !== undefined && firstId !== undefined && firstId === secondId ? `Both reviewers run ${firstId}, so the two reviews are less independent than with two different models.` : null,
    commentsCheck: option.checkCommentsArgs === undefined ? null : {
      label: 'Also check the latest comments',
      detail: 'Reads the PR\'s latest comments from anyone and reports which points the branch has not addressed. It changes nothing.',
      checked,
    },
    standing: option.extraInstructions === undefined || option.extraInstructions.standing.trim() === '' ? null : {
      label: 'Standing instructions',
      note: 'Standing instructions are set in Settings, and this review works under them unless you omit them:',
      text: option.extraInstructions.standing,
      omit: {
        label: 'Omit standing instructions',
        detail: 'Leaves them out of this review alone, and changes nothing else. Settings keeps them for every other review.',
        checked: omitStanding,
      },
    },
    extraBox: option.extraInstructions === undefined ? null : {
      label: 'Special instructions',
      toggle: 'Add special instructions for this review',
      detail: 'For this review only, applied after any standing instructions, and they win where the two disagree. The reviewer reads them from a file, and the report does not show them unless they ask for that. Nothing is sent unless this is checked and the box has text. Unchecking hides the box and keeps what it holds. At most 2,000 characters.',
      checked: extraOn,
      text: extraText ?? '',
    },
    freshBox: resumable === undefined ? null : {
      label: 'Start in a fresh session',
      detail: `Starts this review as a first review does, on the runner and model chosen here, instead of resuming the session of run ${resumable.runId}. For this start only; it is never remembered.`,
      checked: freshSession,
    },
    session: resumable === undefined ? null : resuming
      ? `Resumes session ${resumable.sessionId.slice(0, 8)} of run ${resumable.runId} on ${resumable.text}, as a re-review of the current head. The runner and model below apply only if it starts fresh.`
      : `Starts in a fresh session; the session of run ${resumable.runId} is not resumed.`,
    effect: effects.text,
    effectKind: effects.kind,
    sources: option.kind === 'fixCi' ? fixCiSourcesLine(option.fixCi) : option.kind !== 'fix' ? null : handed === null ? fixSourcesLine(option.fix) : fixPromptSourcesLine(option.fix),
    prompt: handed?.text ?? null,
    caution: push ? `It pushes new commits to ${row.headRef} on GitHub under your account, and never force-pushes.` : null,
    confirm: kind === 'fixCi' ? 'Start Fix CI' : push ? 'Start fix session' : 'Start',
    busy: kind === 'fixCi' ? 'Starting Fix CI…' : push ? 'Starting fix session…' : 'Starting…',
    jump: option.jump ?? null,
    replaces: option.replaces ?? null,
    refusal: chosen === 'claude' && option.commandMissing !== undefined ? sentence(option.commandMissing) : runnerBlocked(option, chosen, resuming) ?? secondaryBlocked(option, secondaryAsked),
  }
}

// the page's copy of resumedArgs in src/launcher.ts, which a test keeps in step with it: a resumed run's arguments are the start's own with the earlier run's carried flags after the PR number, whatever runner it resumes on, so a resume on Hermes or agy posts as one on Claude would
export const resumedArgsShown = (args: readonly string[], carried: readonly string[], _runner: RunRunner): string[] =>
  carried.length === 0 ? [...args] : [args[0] ?? '', ...carried, ...args.slice(1)]

// how a run's session started, for its card and its line in the previous runs (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session); null for a run that is neither a review-pr nor an answer to a run that asked (section 15, Answers), and for one from before it was recorded
export const sessionLine = (start: SessionStart | null | undefined): string | null => {
  if (start == null) return null
  return start.mode === 'resumed' ? `Resumed the session of run ${start.fromRun}` : `Fresh session: ${start.reason}`
}

// what the run details say of a run the owner started ahead of the queue; null for every other run, and for a run from before it was recorded
export const jumpedLine = (jumped: boolean | undefined): string | null => jumped === true ? 'Started ahead of the queue with Start immediately (jump queue).' : null

// the instructions a run used, for its card and its line in the previous runs: one line each for its standing and its special instructions, in the order its file has them, and nothing for a run without any
export type ExtraLine = { kind: 'standing' | 'special' | 'relevancy' | 'p3', term: string, text: string }

// a Fix session started from the relevancy check's prompt ran under that prompt, and a Resolve P3s session under the P3 findings it was handed, which its line names
export const extraLines = (extra: AgentCell['extraInstructions']): ExtraLine[] => {
  if (extra === null) return []
  if (extra.source === 'relevancy') return [{ kind: 'relevancy', term: 'Fix prompt, from the relevancy check', text: extra.text }]
  if (extra.source === 'p3') return [{ kind: 'p3', term: 'P3 findings, from the approval', text: extra.text }]
  return [
    ...(extra.standing === null ? [] : [{ kind: 'standing' as const, term: 'Standing instructions', text: extra.standing }]),
    ...(extra.special === null ? [] : [{ kind: 'special' as const, term: 'Special instructions', text: extra.special }]),
  ]
}

// the roles and models a run recorded (section 8 of DESIGN.md, Launching runs, Recording the models): one line, with a flag for a role the pinned fallback replaced and for a review that ended degraded; a run from before they were recorded reads as not recorded
export type ModelsLine = { term: string, text: string, flags: string[] }

const modelRunnerLabels: Readonly<Record<string, string>> = { ...runnerLabels, hermes: 'Hermes' }

const capitalized = (word: string): string => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`

// where a role's model came from, for a run whose start read a slot; a run recorded before the source was, and a start that reads no slot, has none
const choiceWords: Readonly<Record<string, string>> = { slot: 'from its slot', override: 'a per-run override', fallback: 'the fallback in the agent settings', launcher: 'the tandem launcher\'s default', resumed: 'the session it resumed' }

// a role the conductor recorded carries its attempt; a role recorded before the conductor does not
const conducted = (models: RunModels): boolean => models.roles.some((role) => role.attempt !== undefined)

const roleName = (role: RecordedRole): string => role.id ?? role.model ?? 'Codex default'

// a conductor role's label: Reviewer 1, Reviewer 2 fallback, or Consolidator
const roleLabel = (role: RecordedRole): string => role.role === 'reviewer' && typeof role.slot === 'number' ? `Reviewer ${role.slot}${role.fallback ? ' fallback' : ''}` : capitalized(role.role)

// why a degraded review's missing reviewer is missing: each of its attempts and how it ended
const missingWhy = (attempts: readonly RecordedRole[]): string =>
  attempts.map((role) => `${role.fallback ? 'the fallback ' : ''}${roleName(role)} ${roleOutcomeWords[role.outcome ?? ''] ?? role.outcome ?? 'did not finish'}`).join(', then ')

// a response from before the field existed lacks it entirely, which reads the same as null
export const modelsLine = (models: RunModels | null | undefined): ModelsLine => {
  if (models == null) return { term: 'Models', text: 'not recorded', flags: [] }
  const notices = models.roles.flatMap((role) => typeof role.notice === 'string' && role.notice !== '' ? [role.notice] : [])
  if (conducted(models)) {
    const text = models.roles.map((role) => {
      const from = role.choice === undefined ? undefined : choiceWords[role.choice]
      const ended = role.outcome === null || role.outcome === 'done' ? '' : `, ${roleOutcomeWords[role.outcome] ?? role.outcome}`
      return `${roleLabel(role)}: ${roleName(role)} (${modelRunnerLabels[role.runner] ?? role.runner}${from === undefined ? '' : `, ${from}`})${ended}`
    }).join(' · ')
    const reviewers = models.roles.filter((role) => role.role === 'reviewer' && typeof role.slot === 'number')
    const slots = [...new Set(reviewers.map((role) => role.slot as number))]
    const missing = slots.filter((slot) => !reviewers.some((role) => role.slot === slot && role.outcome === 'done'))
    const flags = [
      ...notices,
      ...reviewers.filter((role) => role.fallback).map((role) => `The pinned fallback, ${roleName(role)}, ${role.outcome === 'done' ? 'stood in' : 'was tried'} for Reviewer ${role.slot}.`),
      ...(models.degraded ? [`Degraded: a single-model review. ${missing.map((slot) => `Reviewer ${slot} is missing: ${missingWhy(reviewers.filter((role) => role.slot === slot))}.`).join(' ')} A degraded review is never posted.`] : []),
    ]
    return { term: 'Models', text, flags }
  }
  const text = models.roles.map((role) => {
    const from = role.choice === undefined ? undefined : choiceWords[role.choice]
    return `${capitalized(role.role)}: ${roleName(role)} (${modelRunnerLabels[role.runner] ?? role.runner}${from === undefined ? '' : `, ${from}`})${role.outcome === null ? '' : `, ${role.outcome}`}`
  }).join(' · ')
  const flags = [
    ...notices,
    ...models.roles.filter((role) => role.fallback).map((role) => `The pinned fallback replaced the ${role.role}.`),
    ...(models.degraded ? ['Degraded: the review ended on one surviving draft, so it was not posted.'] : []),
  ]
  return { term: 'Models', text, flags }
}

// the consolidation record of a review in tandem (section 8 of DESIGN.md, Drawer): a line per reviewer slot saying how many findings it raised and what became of them, and a line for each finding dropped, given another priority, or merged into a finding of lower priority (which lowers it to that finding's), with the code that refutes it or why Pit View put its priority back. Null when the run has no record, so nothing is shown
export type RecordView = { summary: string[], details: string[] }

const dispositionOrder: readonly Disposition[] = ['kept', 'merged', 'dropped', 'reranked']

export const recordView = (record: ConsolidationRecord | null | undefined): RecordView | null => {
  if (record == null) return null
  const slots = [...new Set(record.findings.map((finding) => finding.slot))].sort((a, b) => a - b)
  const summary = slots.map((slot) => {
    const raised = record.findings.filter((finding) => finding.slot === slot)
    const counts = dispositionOrder.map((disposition) => [disposition, raised.filter((finding) => finding.disposition === disposition).length] as const).filter(([, count]) => count > 0)
    const only = counts.length === 1 ? counts[0]![0] : null
    const fate = only === null ? `: ${counts.map(([disposition, count]) => `${count} ${disposition}`).join(', ')}` : raised.length === 1 ? `, ${only}` : raised.length === 2 ? `, both ${only}` : `, all ${only}`
    return `Reviewer ${slot} raised ${raised.length}${fate}`
  })
  const titleKey = (summary: string): string => summary.replace(/\s+/g, ' ').trim().toLowerCase()
  // the one finding still in the report that a merged one went into, as the record check finds it
  const targetOf = (merged: RecordFinding): RecordFinding | null => {
    const targets = record.findings.filter((candidate) => candidate !== merged && (candidate.disposition === 'kept' || candidate.disposition === 'reranked') && merged.mergedInto !== null && titleKey(candidate.summary) === titleKey(merged.mergedInto))
    return targets.length === 1 ? targets[0]! : null
  }
  const lowerThan = (final: RecordFinding['final'], original: RecordFinding['original']): boolean => final !== null && Number(final.slice(1)) > Number(original.slice(1))
  const details = record.findings.flatMap((finding) => {
    const target = finding.disposition === 'merged' ? targetOf(finding) : null
    const lowered = target !== null && lowerThan(target.final, finding.original)
    if (finding.disposition !== 'dropped' && finding.disposition !== 'reranked' && !lowered) return []
    const moved = finding.disposition === 'dropped' ? `${finding.original} dropped` : `${finding.original} to ${lowered ? target!.final : finding.final}`
    const what = lowered ? `"${finding.summary}" merged into "${target!.summary}"` : `"${finding.summary}"`
    const why = finding.restored === true ? 'its priority was put back, since the consolidator lowered it with no refutation.' : finding.refutation === null ? 'no refutation given.' : `${finding.refutation.file}:${finding.refutation.line}, ${finding.refutation.reason}`
    return [`Reviewer ${finding.slot}, ${moved}, ${what}: ${why}`]
  })
  return { summary, details }
}

// the five-step bar
const stepOrder = ['resolveBase', 'review', 'consolidate', 'writeReport', 'post'] as const

export type StepModel = {
  step: string
  label: string
  state: StepSlot['state']
  // a mark for each state, so the four read apart without color
  glyph: string
  // the state in words, shown under the label and read by screen readers
  text: string
  at: string | null
}

const glyphs: Readonly<Record<StepSlot['state'], string>> = { pending: '○', started: '◐', done: '✓', skipped: '–' }

const stateWords: Readonly<Record<StepSlot['state'], string>> = { pending: 'pending', started: 'started', done: 'done', skipped: 'skipped' }

// always the five steps in order, whatever the cell carries, named for the run's command
export const stepModels = (steps: readonly StepSlot[], command: string | null = null): StepModel[] =>
  stepOrder.map((name) => {
    const slot = steps.find((candidate) => candidate.step === name)
    const state = slot?.state ?? 'pending'
    return { step: name, label: stepTitle(command, name), state, glyph: glyphs[state], text: stateWords[state], at: slot?.at ?? null }
  })

// one reviewer's lane under the bar while a review in tandem runs
export type LaneModel = { part: ReviewPart, label: string, state: StepSlot['state'], glyph: string, text: string, note: string | null }

const laneLabels: Readonly<Record<ReviewPart, string>> = { primary: 'Primary reviewer', secondary: 'Secondary reviewer' }
// a reviewer's states in its own words: skipped is a reviewer that ended with no draft
const laneWords: Readonly<Record<StepSlot['state'], string>> = { pending: 'pending', started: 'reviewing', done: 'done', skipped: 'missing' }

// both lanes, primary first, once any line of the run has named a part, so one whose reviewer has said nothing yet reads as pending; none for a run whose lines name no part
export const laneModels = (steps: readonly StepSlot[]): LaneModel[] => {
  const lanes = steps.find((slot) => slot.step === 'review')?.lanes ?? []
  if (lanes.length === 0) return []
  return (['primary', 'secondary'] as const).map((part) => {
    const lane = lanes.find((candidate) => candidate.part === part)
    const state = lane?.state ?? 'pending'
    return { part, label: laneLabels[part], state, glyph: glyphs[state], text: laneWords[state], note: lane?.note ?? null }
  })
}

// "Resolve base: done. Review: started. ..." for the list's accessible name
export const stepsName = (models: readonly StepModel[]): string =>
  `Progress. ${models.map((model) => `${model.label}: ${model.text}`).join('. ')}`

// the newest step's note, with the step it belongs to; a step with no note has nothing to say
export const newestNote = (steps: readonly StepSlot[], command: string | null = null): { label: string, note: string } | null => {
  let newest: StepSlot | null = null
  for (const slot of steps) {
    if (slot.at === null) continue
    if (newest === null || Date.parse(slot.at) >= Date.parse(newest.at ?? '')) newest = slot
  }
  if (newest === null || newest.note === null || newest.note === '') return null
  return { label: stepTitle(command, newest.step), note: newest.note }
}

// the stack review from another PR a cell's run is, null when the run is the PR's own: a card built from one of the PR's own runs keeps the row's stackRun, which is then about another run
export const stackReviewOf = (cell: AgentCell): NonNullable<AgentCell['stackRun']> | null =>
  cell.stackRun != null && cell.stackRun.runId === cell.runId ? cell.stackRun : null

export type RunningModel = {
  extra: ExtraLine[]
  models: ModelsLine
  // whether the run was started ahead of the queue, in words; null when it was not
  jumped: string | null
  // how its session started, in words; null when nothing was recorded
  session: string | null
  label: string
  tandem: boolean
  runnerLabel: string
  sha: string
  steps: StepModel[]
  stepsName: string
  // the two reviewers of a review in tandem whose lines name them; empty for any other run
  lanes: LaneModel[]
  note: { label: string, note: string } | null
  // the run's warnings about Pit View's OpenRouter key, each a sentence; none for a run that has none
  keyWarnings: string[]
}

// a warning about the OpenRouter key as the drawer words it: the recorded text as a sentence, without its "warning: " prefix, which the drawer's own label says
export const keyWarningText = (text: string): string => sentence(text.replace(/^warning:\s*/i, ''))

export const keyWarningLines = (warnings: readonly { text: string }[] | undefined): string[] => (warnings ?? []).map((warning) => keyWarningText(warning.text))

export const runningModel = (row: Pick<OpenRow, 'headOid'>, cell: AgentCell): RunningModel => {
  const steps = stepModels(cell.steps, cell.command)
  // a stack review from another PR reads its top layer, so it is that layer's head, and none at all when the top is not known, never this PR's
  const review = stackReviewOf(cell)
  const sha = shortSha(review === null ? row.headOid : review.headSha ?? '')
  return {
    label: cell.label,
    tandem: cell.tandem,
    runnerLabel: cell.runner === null ? 'its runner' : runnerLabels[cell.runner],
    sha,
    steps,
    stepsName: stepsName(steps),
    lanes: laneModels(cell.steps),
    note: newestNote(cell.steps, cell.command),
    keyWarnings: keyWarningLines(cell.keyWarnings),
    extra: extraLines(cell.extraInstructions),
    models: modelsLine(cell.recorded),
    jumped: jumpedLine(cell.jumped),
    session: sessionLine(cell.sessionStart),
  }
}

// a review waiting for a slot under the cap on concurrent reviews: what waits and why, with no steps or timer, since nothing runs yet
export type QueuedModel = { label: string, tandem: boolean, runnerLabel: string, note: string, extra: ExtraLine[] }

export const queuedModel = (cell: AgentCell): QueuedModel => ({
  label: cell.label,
  tandem: cell.tandem,
  runnerLabel: cell.runner === null ? 'its runner' : runnerLabels[cell.runner],
  note: 'Waiting for a review slot: it starts by itself when an earlier review or sweep ends, in the order it was queued.',
  extra: extraLines(cell.extraInstructions),
})

// the stop confirmation: what stops and what stays behind
export type StopModel = {
  heading: string
  detail: string
  effect: string
  after: string | null
  confirm: string
  busy: string
}

export const stopModel = (number: number, cell: Pick<AgentCell, 'label' | 'runner'>, andOpen: boolean): StopModel => ({
  heading: `Stop the run on #${number}?`,
  detail: `${cell.label} in ${cell.runner === null ? 'its runner' : runnerLabels[cell.runner]}`,
  effect: 'Stops the session and everything it started. Anything it already posted stays on GitHub, and a throwaway worktree under ~/agents/worktrees may remain.',
  after: andOpen ? 'Then the command to resume the session appears here.' : null,
  confirm: andOpen ? 'Stop and open' : 'Stop run',
  busy: 'Stopping…',
})

// the same confirmation for a queued review, which leaves the queue: nothing has run, so nothing stays behind
export const queuedStopModel = (number: number, cell: Pick<AgentCell, 'label' | 'runner'>): StopModel => ({
  heading: `Remove #${number} from the queue?`,
  detail: `${cell.label} in ${cell.runner === null ? 'its runner' : runnerLabels[cell.runner]}`,
  effect: 'It has not started, so nothing ran and nothing was posted. It stays in the list of runs as stopped.',
  after: null,
  confirm: 'Remove from queue',
  busy: 'Removing…',
})

// the Re-read result action on the latest-run card: for a failed run or one waiting for an answer that has a session to resume, since only a session someone resumed can have changed its result.json
export type RereadOffer = { button: string, disabled: boolean, reason: string | null, runId: number }

// whether the run on the card is one whose result a resumed session can have changed, whichever PR it is a run of
const rereadable = (cell: AgentCell): boolean =>
  cell.runId !== null && cell.resume !== null && (cell.status === 'failed' || cell.status === 'needsInput')

export const rereadOffer = (cell: AgentCell, open: boolean, number: number): RereadOffer | null => {
  // the server binds a re-read to the PR the run is a run of, so a stack review from another PR is never offered one here: rereadElsewhere says where it is
  if (cell.runId === null || !rereadable(cell) || cell.starts.length === 0 || stackReviewOf(cell) !== null) return null
  return { button: 'Re-read result', disabled: !open, reason: open ? null : `Re-reading is off: ${goneText(number)}.`, runId: cell.runId }
}

// the line in the button's place on a stack review from another PR: where its result can be read again
export const rereadElsewhere = (cell: AgentCell): string | null => {
  const review = stackReviewOf(cell)
  return review === null || !rereadable(cell) ? null : `To read its result again, open #${review.from}, the PR this review was started from.`
}

// the confirmation: what is read, what it can replace, and the commit and base it is bound to
export type RereadAskModel = {
  heading: string
  title: string
  detail: string
  reads: string
  effect: string
  bound: string
  confirm: string
  busy: string
}

export const rereadAskModel = (row: Pick<OpenRow, 'number' | 'title'>, cell: Pick<AgentCell, 'label' | 'runner' | 'text'>, ask: Extract<Confirm, { type: 'reread' }>): RereadAskModel => ({
  heading: `Read the result of #${row.number} again?`,
  title: row.title,
  detail: `${cell.label} in ${cell.runner === null ? 'its runner' : runnerLabels[cell.runner]}, recorded as ${cell.text ?? 'finished'}`,
  reads: 'The run\'s result.json and events.jsonl, as your resumed session left them. Nothing is posted to GitHub.',
  effect: 'Replaces the recorded outcome when the new result passes the same checks (same PR, command, and reviewed commit, and its report exists). The run keeps the note of what first went wrong and is marked finished by hand. If a check fails, the run stays as it is and this says why.',
  bound: `For the head ${shortSha(ask.headSha)} on ${ask.baseRef} in ${ask.repo}, as ${ask.viewer}.`,
  confirm: 'Re-read result',
  busy: 'Reading…',
})

// Post it, on the latest-run card: only what the server offers, since only the server can tell a run allowed to post
export type PostOfferModel = { button: string, disabled: boolean, reason: string | null, runId: number }

export const postItOffer = (cell: AgentCell, open: boolean, number: number): PostOfferModel | null => {
  if (cell.postOffer === null) return null
  return { button: 'Post it', disabled: !open, reason: open ? null : `Posting is off: ${goneText(number)}.`, runId: cell.postOffer.runId }
}

// the confirmation: the PR, the form, the saved report, the command, and whose account it posts under
export type PostAskModel = {
  heading: string
  title: string
  report: string
  command: string
  effect: string
  bound: string
  confirm: string
  busy: string
}

export const postAskModel = (row: Pick<OpenRow, 'number' | 'title'>, offer: NonNullable<AgentCell['postOffer']>): PostAskModel => {
  const words = postedWords[offer.form] ?? offer.form
  return {
    heading: `Post the report on #${row.number} as ${words}?`,
    title: row.title,
    report: offer.report,
    command: offer.command,
    effect: `Posts the saved report ${offer.reportPath} to #${row.number} as ${words}, under your account (@${offer.viewer}), once. Pit View cannot undo it.`,
    bound: `For the head ${shortSha(offer.headSha)} in ${offer.repo}, as ${offer.viewer}.`,
    confirm: 'Post it',
    busy: 'Posting…',
  }
}

// Clear mark, on the latest-run card (section 8 of DESIGN.md, Launching runs, Clearing the mark): offered only for the run the server names, whose post from Pit View ended with an unknown outcome, and never clicked for the owner
export type ClearMarkModel = { button: string, disabled: boolean, reason: string | null, runId: number }

export const clearMarkOffer = (cell: AgentCell, open: boolean, number: number): ClearMarkModel | null => {
  if (cell.clearMark == null) return null
  return { button: 'Clear mark', disabled: !open, reason: open ? null : `Clearing is off: ${goneText(number)}.`, runId: cell.clearMark.runId }
}

// the confirmation: the PR, the run and the form its post was begun as, that the report may already be on GitHub, and what clearing does
export type ClearMarkAskModel = {
  heading: string
  title: string
  post: string
  github: string
  effect: string
  bound: string
  confirm: string
  busy: string
}

export const clearMarkAskModel = (row: Pick<OpenRow, 'number' | 'title'>, offer: ClearMarkOffer): ClearMarkAskModel => {
  const words = offer.form === null ? 'a form Pit View did not record' : postedWords[offer.form] ?? offer.form
  return {
    heading: `Clear the mark on #${row.number}?`,
    title: row.title,
    post: `Run ${offer.runId}'s post to #${row.number} as ${words}, which ended with an unknown outcome.`,
    github: `The report may already be on GitHub: the post did not answer in time, or failed in a way that cannot tell whether it landed. Check #${row.number} on GitHub for ${offer.form === null ? 'a review or comment' : words} from @${offer.viewer} first, and leave the mark on if it is there.`,
    effect: `Takes the mark off run ${offer.runId}, so its report is offered again by the usual rules and can be posted a second time. Nothing is posted now.`,
    bound: `For #${row.number} in ${offer.repo}, as ${offer.viewer}.`,
    confirm: 'Clear mark',
    busy: 'Clearing…',
  }
}

// the one line about a mark that was cleared, by hand or by a refresh that could see the answer on GitHub
const markClearedWords: Readonly<Record<NonNullable<AgentCell['markCleared']>['by'], string>> = {
  found: 'cleared: a refresh found the post on GitHub and recorded it',
  none: 'cleared: a refresh found no post on GitHub',
  hand: 'cleared by hand',
}

// the post button on an auto-review run that did not post (section 10, Posting): one button per form the server offers, in its order, attached to the run in the Auto-review list that the offer is about
export const storedButtonText: Readonly<Record<PostForm, string>> = { approve: 'Approve', requestChanges: 'Request Changes', comment: 'Comment' }

export type StoredButtonsModel = { runId: number, buttons: { form: PostForm, text: string }[], disabled: boolean, reason: string | null }

export const storedButtonsModel = (cell: AgentCell | null, open: boolean, number: number): StoredButtonsModel | null => {
  const offer = cell?.storedOffer
  if (offer == null) return null
  return {
    runId: offer.runId,
    buttons: offer.forms.map((form) => ({ form, text: storedButtonText[form] })),
    disabled: !open,
    reason: open ? null : `Posting is off: ${goneText(number)}.`,
  }
}

export const ciWords: Readonly<Record<StoredOffer['ci'], string>> = {
  green: 'green',
  pending: 'pending. Checks are still running. It does not block the post.',
  failed: 'failed. It does not block the post.',
  none: 'none. No checks have run. It does not block the post.',
}

// the confirmation: the form and the report, the login it posts as, the CI state read when the button was clicked, and, when the head has moved, the plain sentence naming both heads. A moved head offers Post anyway and a third button that starts a review instead
export type StoredAskModel = {
  runId: number
  heading: string
  title: string
  report: string
  command: string
  effect: string
  ci: string
  // null while the head has not moved
  headMoved: string | null
  bound: string
  confirm: string
  busy: string
  // the existing review start the third button opens, null when the head has not moved or nothing can start
  fresh: { kind: StartKind, text: string, disabled: boolean, reason: string | null } | null
}

export const storedAskModel = (row: Pick<OpenRow, 'number' | 'title'>, cell: AgentCell, ask: Extract<Confirm, { type: 'storedPost' }>, open: boolean): StoredAskModel | null => {
  const offer = cell.storedOffer
  if (offer == null || !open || !confirmHolds(ask, cell, open)) return null
  const words = postedWords[ask.form] ?? ask.form
  const moved = offer.reviewedSha !== offer.headSha
  const starts = startsModel(cell, open, row.number)
  const start = starts.buttons[0]
  return {
    runId: offer.runId,
    heading: `Post the stored report on #${row.number} as ${words}?`,
    title: row.title,
    report: offer.report,
    command: offer.commands[ask.form] ?? '',
    effect: `Posts the saved report ${offer.reportPath} to #${row.number} as ${words}, under your account (@${offer.viewer}), once. Pit View cannot undo it.`,
    ci: `CI now: ${ciWords[ask.ci]}`,
    headMoved: moved ? `New commits since this review: reviewed ${shortSha(offer.reviewedSha)}, now ${shortSha(offer.headSha)}. Post this report as @${offer.viewer} anyway?` : null,
    bound: `For the head ${shortSha(offer.headSha)} in ${offer.repo}, as ${offer.viewer}, the report from run ${offer.runId} reviewing ${shortSha(offer.reviewedSha)}.`,
    confirm: moved ? 'Post anyway' : 'Post',
    busy: 'Posting…',
    fresh: !moved || start === undefined ? null : { kind: start.kind, text: 'Start a new review', disabled: start.disabled, reason: start.reason ?? starts.shared },
  }
}

// the question a waiting run asked, as the Waiting card and the Next Action section show it
export const questionText = (cell: Pick<AgentCell, 'question'>): string => cell.question ?? 'The run stopped to ask a question but did not record it. Open its session to see it.'

export type WaitingModel = { question: string, resume: string | null, copyName: string, extra: ExtraLine[], models: ModelsLine, record: RecordView | null, jumped: string | null, session: string | null }

export const waitingModel = (cell: AgentCell, number: number, record: ConsolidationRecord | null = null): WaitingModel => ({
  question: questionText(cell),
  resume: cell.resume,
  copyName: `Copy resume command for #${number}`,
  extra: extraLines(cell.extraInstructions),
  models: modelsLine(cell.recorded),
  record: recordView(record),
  jumped: jumpedLine(cell.jumped),
  session: sessionLine(cell.sessionStart),
})

// why a run failed, in words; the kinds are Pit View's own, and a detail after the colon is kept
const failureWords: Readonly<Record<string, string>> = {
  badResult: 'The run\'s result file contradicts itself or names the wrong report or branch',
  noResult: 'The run ended without a valid result file',
  noReport: 'The run said it was done, but its report file is missing',
  permissionDenied: 'A tool call was denied, so the run was failed rather than left half done',
  serverRestarted: 'Pit View restarted while the run was going and could not tell how it ended',
  spawnFailed: 'The runner could not be started',
  providerLimit: 'The provider stopped the run at a usage limit',
  modelUnavailable: 'The provider said the run\'s model is not available',
  // not a failure: a finished review's note for what the owner must see, each finding the review set aside and why, and prose that appears to state a finding its list leaves out
  advisory: 'For your attention, and it changed no outcome',
}

// a note that carries an advisory after the judgment's own note, as the launcher joins them (withAdvisory in src/launcher.ts): each part reads in its own words
const advisoryJoin = ' · advisory: '

export const noteText = (note: string | null): string | null => {
  if (note === null || note.trim() === '') return null
  const joined = note.indexOf(advisoryJoin)
  if (joined > 0) return `${noteText(note.slice(0, joined)) ?? ''} · ${noteText(`advisory: ${note.slice(joined + advisoryJoin.length)}`) ?? ''}`
  const at = note.indexOf(':')
  const kind = at < 0 ? note : note.slice(0, at)
  const words = failureWords[kind]
  if (words === undefined) return note
  const detail = at < 0 ? '' : note.slice(at + 1).trim()
  return detail === '' ? `${words}.` : `${words}: ${detail}`
}

export const postedWords: Readonly<Record<string, string>> = { approve: 'an approval', requestChanges: 'a request for changes', comment: 'a comment' }

const notPostedWords: Readonly<Record<string, string>> = {
  noPost: 'nothing: the run was told not to post',
  ownPr: 'nothing: it is your own PR',
  awaitingAnswer: 'nothing yet: it waits for your answer',
  ghFailed: 'unknown: the post failed and may have landed',
  postBlocked: 'nothing: a permission check refused the post',
  ciPending: 'nothing: CI had not finished',
  headMoved: 'nothing: the head moved since the review',
  degraded: 'nothing: a reviewer is missing, so the review is degraded',
  reportRefused: 'nothing: Pit View\'s check before any post refused the report',
}

// an auto-review whose own post GitHub refused (postRefused): the post failed and nothing reached GitHub
const refusedWords = { fact: 'nothing: the post failed and the report was not posted', column: 'Post failed: the report was not posted' } as const

// whether an auto-review's own post was refused by GitHub, as the server decided it: the page never reads the error itself
const postRefused = (run: Pick<RunView, 'postRefused'>): boolean => run.postRefused === true

export const notPostedText = (reason: string): string => notPostedWords[reason] ?? 'nothing'

export type Fact = { label: string, value: string, href: string | null }

type UpdateSummary = Extract<AgentResult, { kind: 'update' }>

const checkFact = (checks: UpdateSummary['checks']): string =>
  checks.length === 0 ? 'none run: no conflict needed resolving' : checks.map((check) => `${check.name} ${checkWords[check.result]?.text ?? check.result}`).join(', ')

// a finished Update session: the method and why, the push, the conflicts it resolved, the checks, and a worktree it left behind
const updateFacts = (result: UpdateSummary): Fact[] => {
  const base = result.base ?? 'the primary branch'
  const facts: Fact[] = []
  if (result.method !== null) {
    const what = result.method === 'rebase' ? `rebase onto ${base}` : `merge of ${base}`
    facts.push({ label: 'Method', value: `${what}${result.upstream === null ? '' : ` at ${result.upstream}`}${result.methodReason === null ? '' : `: ${result.methodReason}`}`, href: null })
  }
  if (result.pushed !== null) {
    facts.push({ label: 'Pushed', value: `${result.pushed.branch} at ${shortSha(result.pushed.head)}${result.pushed.forced ? ', with --force-with-lease' : ''}`, href: null })
  }
  if (result.method !== null) {
    const count = result.conflicts.length
    facts.push({ label: 'Conflicts', value: count === 0 ? 'none' : `${count} resolved: ${result.conflicts.map((conflict) => `${conflict.path} (${conflict.resolution})`).join('; ')}`, href: null })
    facts.push({ label: 'Checks', value: checkFact(result.checks), href: null })
  }
  if (result.worktree !== null) facts.push({ label: 'Worktree', value: result.pushed === null ? `The update not pushed is in ${result.worktree}` : `Its worktree was left behind in ${result.worktree}`, href: null })
  return facts
}

const resultFacts = (cell: AgentCell): Fact[] => {
  const result = cell.result
  if (result?.kind === 'update') return updateFacts(result)
  // a relevancy check's verdict has a block of its own; its facts say what it judged against
  if (result?.kind === 'relevancy') return result.base === null ? [] : [{ label: 'Base', value: result.upstream === null ? result.base : `${result.base} at ${result.upstream}`, href: null }]
  // a fix's summary has a block of its own
  if (result === null || result.kind !== 'review') return []
  const facts: Fact[] = []
  if (result.verdict !== null) facts.push({ label: 'Findings', value: `${result.findings} ${result.findings === 1 ? 'finding' : 'findings'}`, href: null })
  if (result.ci !== null) facts.push({ label: 'CI', value: result.ci, href: null })
  if (result.posted !== null) facts.push({ label: 'Posted', value: postedWords[result.posted.form] ?? result.posted.form, href: safeHref(result.posted.url) })
  // an auto-review whose own post GitHub refused posted nothing, and its report waits on the post button; any other ghFailed post may have landed
  else if (result.postRefused === true) facts.push({ label: 'Posted', value: refusedWords.fact, href: null })
  else if (result.notPostedReason !== null) facts.push({ label: 'Posted', value: notPostedWords[result.notPostedReason] ?? 'nothing', href: null })
  if (cell.markCleared != null) facts.push({ label: 'Post mark', value: markClearedWords[cell.markCleared.by], href: null })
  if (result.report !== null) facts.push({ label: 'Report', value: result.report, href: null })
  return facts
}

export const formatCost = (costUsd: number | null): string | null => costUsd === null ? null : `$${costUsd.toFixed(2)}`

// a finished Fix session: what it pushed, how it triaged the requests and how they ended, the
// checks, a worktree it left behind, and its report
type FixSummary = Extract<AgentResult, { kind: 'fix' }>

export type FixCheckModel = { name: string, text: string, tone: Tone }

export type FixModel = {
  pushed: { branch: string, commits: { sha: string, subject: string }[] } | null
  // only a Resolve P3s session's fix has this: its new PR in words (Opened, the PR's number, the new branch, and the base) with the PR's address, or, before it opened one, the branch and base it was for and no address
  newPr?: { text: string, url: string | null }
  // "3 requests: 2 clear, 1 out of scope"
  requests: string
  // "2 fixed, 1 not fixed"; null when there were no requests
  outcomes: string | null
  checks: FixCheckModel[]
  // the worktree the run left behind, in words
  worktree: string | null
  // the report's file name, which the report panel opens
  report: { name: string, openName: string } | null
}

const triageWords: readonly [keyof FixSummary['triage'], string][] = [
  ['clear', 'clear'],
  ['needsJudgment', 'needing judgment'],
  ['noChange', 'needing no change'],
  ['disagree', 'disagreed with'],
  ['outOfScope', 'out of scope'],
]

const outcomeWords: readonly [keyof FixSummary['outcomes'], string][] = [
  ['fixed', 'fixed'],
  ['notFixed', 'not fixed'],
  ['awaitingAnswer', 'awaiting your answer'],
]

const checkWords: Readonly<Record<string, { text: string, tone: Tone }>> = {
  passed: { text: 'passed', tone: 'green' },
  failed: { text: 'failed', tone: 'red' },
  notRun: { text: 'not run', tone: 'amber' },
}

// the counts that are not zero, in words: "2 clear, 1 out of scope"
const counted = <K extends string>(counts: Readonly<Record<K, number>>, words: readonly [K, string][]): string =>
  words.filter(([key]) => counts[key] > 0).map(([key, word]) => `${counts[key]} ${word}`).join(', ')

// a report path's file name, as the report panel asks for it; only a Markdown file name will do
export const reportName = (path: string | null): string | null => {
  const name = path?.split('/').pop() ?? ''
  return /^[A-Za-z0-9._-]+\.md$/.test(name) ? name : null
}

export const fixModel = (result: FixSummary): FixModel => {
  const kinds = counted(result.triage, triageWords)
  const name = reportName(result.report)
  const newPr = result.newPr ?? null
  return {
    pushed: result.pushed === null ? null : { branch: result.pushed.branch, commits: result.pushed.commits.map((commit) => ({ ...commit })) },
    ...newPr === null ? {} : {
      newPr: newPr.opened === null
        ? { text: `No PR opened from ${newPr.branch} into ${newPr.base}`, url: null }
        : { text: `Opened #${newPr.opened.number} from ${newPr.branch} into ${newPr.base}`, url: newPr.opened.url },
    },
    requests: result.requests === 0 ? 'No requests to act on' : `${result.requests} ${result.requests === 1 ? 'request' : 'requests'}${kinds === '' ? '' : `: ${kinds}`}`,
    outcomes: result.requests === 0 ? null : counted(result.outcomes, outcomeWords) || null,
    checks: result.checks.map((check) => ({ name: check.name, ...(checkWords[check.result] ?? { text: check.result, tone: 'gray' }) })),
    worktree: result.worktree === null ? null : result.pushed === null
      ? `Commits not pushed are in ${result.worktree}`
      : `Its worktree was left behind in ${result.worktree}`,
    report: name === null ? null : { name, openName: `Open report ${name}` },
  }
}

// a finished Fix CI run: a Fix session's block, with the failing checks in place of the requests, and the lines only a CI fix has: the checks it fixed, the flaky or infrastructure failures and the tooling fixes it reported without making, and the stale checks it did not address
type FixCiSummary = Extract<AgentResult, { kind: 'fixCi' }>

export type FixCiModel = FixModel & {
  // "Fixed: unit tests, lint"; null when it fixed none
  addressed: string | null
  // one line per flaky or infrastructure failure: "e2e: the runner lost its connection mid-job"
  flaky: string[]
  // one line per tooling fix that would be needed: "build: .github/workflows/ci.yml, the Node version in the workflow is older than the engines field"
  tooling: string[]
  // how many failing checks belonged to an older commit, in words; null for none
  stale: string | null
}

const ciTriageWords: readonly [keyof FixCiSummary['triage'], string][] = [
  ['clear', 'clear'],
  ['flaky', 'flaky or infrastructure'],
  ['needsJudgment', 'needing judgment'],
  ['noChange', 'needing no change'],
]

export const fixCiModel = (result: FixCiSummary): FixCiModel => {
  const kinds = counted(result.triage, ciTriageWords)
  const name = reportName(result.report)
  const required = result.required === 0 ? '' : ` (${result.required} required)`
  return {
    pushed: result.pushed === null ? null : { branch: result.pushed.branch, commits: result.pushed.commits.map((commit) => ({ ...commit })) },
    requests: result.failures === 0 ? 'No check failing on the head' : `${result.failures} failing ${result.failures === 1 ? 'check' : 'checks'}${required}${kinds === '' ? '' : `: ${kinds}`}`,
    outcomes: result.failures === 0 ? null : counted(result.outcomes, outcomeWords) || null,
    checks: result.checks.map((check) => ({ name: check.name, ...(checkWords[check.result] ?? { text: check.result, tone: 'gray' }) })),
    worktree: result.worktree === null ? null : result.pushed === null
      ? `Commits not pushed are in ${result.worktree}`
      : `Its worktree was left behind in ${result.worktree}`,
    report: name === null ? null : { name, openName: `Open report ${name}` },
    addressed: result.addressed.length === 0 ? null : result.addressed.join(', '),
    flaky: result.flaky.map((entry) => `${entry.name}: ${entry.summary}`),
    tooling: result.tooling.map((entry) => `${entry.name}: ${entry.path}, ${entry.why}`),
    stale: result.stale === 0 ? null : `${result.stale} failing ${result.stale === 1 ? 'check belongs' : 'checks belong'} to an older commit than the head, so the run did not address ${result.stale === 1 ? 'it' : 'them'}.`,
  }
}

// the reviewed commit on the latest-run card: its short SHA, a link to it on GitHub (null when the repository is not a plausible owner/name), and whether the PR's head has moved past it
export type CommitModel = { short: string, href: string | null, moved: boolean }

// only 7 to 40 hex characters become a SHA and only owner/name a repository, so nothing else reaches the URL; a stack review reads its top layer, whose commit is not this PR's head, so it never counts as moved
export const commitModel = (commit: string | null, repo: string | undefined, headOid: string, command: string | null): CommitModel | null => {
  if (commit === null || !/^[0-9a-f]{7,40}$/i.test(commit)) return null
  const sha = commit.toLowerCase()
  const head = headOid.toLowerCase()
  const moved = command !== 'review-stack' && head !== '' && !head.startsWith(sha) && !sha.startsWith(head)
  const href = repo !== undefined && /^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.split('/').some((part) => /^\.+$/.test(part)) ? `https://github.com/${repo}/commit/${sha}` : null
  return { short: shortSha(sha), href, moved }
}

export type ResultModel = {
  extra: ExtraLine[]
  models: ModelsLine
  // a review in tandem's consolidation record; null when the run has none
  record: RecordView | null
  // Retry on a degraded review in tandem's failed reviewer; null for any other run, and on a closed PR
  retry: RetryOffer | null
  // whether the run was started ahead of the queue, in words; null when it was not
  jumped: string | null
  // how its session started, in words; null when nothing was recorded
  session: string | null
  text: string
  tone: DoneTone
  runnerLabel: string
  // the finish time; drawer.ts writes "finished 17h ago" and keeps it current
  finishedAt: string | null
  // the commit the run read, from its record; null when the record has none
  commit: CommitModel | null
  note: string | null
  // the run's warnings about Pit View's OpenRouter key, each a sentence; a warning the note already is shows here alone
  keyWarnings: string[]
  cost: string | null
  resume: string | null
  copyName: string
  facts: Fact[]
  // a Fix session's own block; null for a review
  fix: FixModel | null
  // a Fix CI run's own block; null for every other run
  fixCi: FixCiModel | null
  // a relevancy check's own block; null for every other run
  relevancy: RelevancyModel | null
  // set when the PR's head moved past the commit this run reviewed
  stale: string | null
  // set when the owner's re-read replaced this run's recorded outcome, and why it had one
  byHand: string | null
  // set when the run's ask is "Clean · mark ready?" and the drawer offers Mark ready: says where the action is, and does nothing itself
  ready: string | null
  // set when the review finished and its post was refused: says so and says that nothing reached GitHub
  notPosted: string | null
  // that run's saved report, for the report panel
  report: { name: string, openName: string } | null
}

// the quiet line that points the "Clean · mark ready?" ask at the Actions section; null unless the done text is that ask and Mark ready is offered now, which already means the viewer's own open draft
export const readyPointer = (text: string | null, offers: readonly ActionOffer[]): string | null =>
  text !== null && text.startsWith('Clean · mark ready?') && offers.some((offer) => offer.action === 'markReady')
    ? 'Mark it ready from the Actions section above: Mark ready.'
    : null

// how the original failure reads beside a result the owner finished by hand
const byHandText = (note: string | null): string => {
  const was = noteText(note)
  const reread = 'Pit View read the result again at your request.'
  if (note === null || was === null) return `Finished by hand: ${reread}`
  return note.startsWith('permissionDenied') ? `Finished by hand after a denied tool call (${note.slice(note.indexOf(':') + 1).trim() || 'unnamed'}): ${reread}` : `Finished by hand after an earlier failure (${was.replace(/\.$/, '')}): ${reread}`
}

const isBlockedPost = (result: AgentResult | null): result is Extract<AgentResult, { kind: 'review' }> =>
  result?.kind === 'review' && result.notPostedReason === 'postBlocked' && result.posted === null

const blockedReport = (result: AgentResult | null): ResultModel['report'] => {
  const name = isBlockedPost(result) ? reportName(result.report) : null
  return name === null ? null : { name, openName: `Open report ${name}` }
}

// a relevancy check's verdict, its reason, and the next step it points at: Close PR in the Actions section for an irrelevant PR, the prompt with its copy control and its Fix session when updates are needed, and nothing more for a relevant PR with nothing to update, which gets the actions any PR gets
export type RelevancyModel = {
  verdict: 'Relevant' | 'Irrelevant'
  reason: string
  // whether updates are needed, in words; null for an irrelevant PR
  updates: string | null
  // says where Close PR is, and does nothing itself; null unless the Actions section offers it now
  close: string | null
  // the prompt, its copy control's name, and the button that asks the Fix session's confirmation with it; null when the check wrote none
  prompt: { text: string, copyName: string, fix: { text: string, disabled: boolean, reason: string | null } } | null
}

// the base a relevancy check judged, when the PR now targets another one; null otherwise
const judgedBaseIfRetargeted = (cell: AgentCell, baseRef: string): string | null =>
  cell.result?.kind === 'relevancy' && cell.result.base !== null && cell.result.base !== baseRef ? cell.result.base : null

export const relevancyModel = (cell: AgentCell, number: number, offers: readonly ActionOffer[], baseRef: string): RelevancyModel | null => {
  const result = cell.result
  if (result?.kind !== 'relevancy' || cell.status !== 'done' || result.verdict === null) return null
  const irrelevant = result.verdict === 'irrelevant'
  const option = optionOf(cell, 'fix')
  const ready = cellPrompt(cell) !== null && option !== undefined && option.unavailable === null
  const judged = judgedBaseIfRetargeted(cell, baseRef)
  const why = ready
    ? null
    : judged !== null
      ? `The PR now targets ${baseRef}, not ${judged}, the base this check judged, so its prompt was written for another base.`
    : cell.state === 'idle'
      ? 'The head has moved since this check, so its prompt covers an earlier commit.'
      : option?.unavailable != null ? sentence(option.unavailable) : `A Fix session is not offered for #${number} now.`
  return {
    verdict: irrelevant ? 'Irrelevant' : 'Relevant',
    reason: result.reason ?? '',
    updates: irrelevant ? null : result.needsUpdates === true ? 'Updates needed: the check wrote a prompt for a Fix session.' : 'No updates needed.',
    close: irrelevant && offers.some((offer) => offer.action === 'close') ? 'Close it from the Actions section above: Close PR.' : null,
    prompt: irrelevant || result.needsUpdates !== true || result.fixPrompt === null ? null : {
      text: result.fixPrompt,
      copyName: 'Copy prompt',
      fix: { text: 'Start fix session with this prompt', disabled: !ready, reason: why },
    },
  }
}

// why an idle cell's run no longer stands: a relevancy check's PR was retargeted, or the head moved on; null while it stands
const staleText = (cell: AgentCell, baseRef: string): string | null => {
  if (cell.state !== 'idle') return null
  const judged = judgedBaseIfRetargeted(cell, baseRef)
  if (cell.command === 'relevancy-pr' && judged !== null) return `The PR now targets ${baseRef}, not ${judged}, the base this check judged. Check relevancy again for the current one.`
  if (cell.command === 'relevancy-pr') return 'The head has moved since this check, so it covers an earlier commit. Check relevancy again for the current one.'
  if (cell.command === 'fix-pr' || cell.command === 'fix-ci' || cell.command === 'update-pr') return 'The head has moved since this run, so it covers an earlier commit.'
  return 'The head has moved since this run, so it covers an earlier commit. Start a new review for the current one.'
}

export const resultModel = (cell: AgentCell, number: number, headOid: string, offers: readonly ActionOffer[], baseRef: string, record: ConsolidationRecord | null = null): ResultModel => ({
  text: cell.text ?? 'Done',
  tone: doneTone({ status: cell.status, text: cell.text }),
  runnerLabel: cell.runner === null ? 'its runner' : runnerLabels[cell.runner],
  finishedAt: cell.finishedAt,
  commit: commitModel(cell.commit, cell.starts[0]?.repo, headOid, cell.command),
  // a run finished by hand keeps the note of its first failure, which byHand tells instead
  note: cell.resolvedByHand && cell.status !== 'failed' ? null : (cell.keyWarnings ?? []).some((warning) => warning.text === cell.note) ? null : noteText(cell.note),
  keyWarnings: keyWarningLines(cell.keyWarnings),
  cost: formatCost(cell.costUsd),
  resume: cell.resume,
  copyName: `Copy resume command for #${number}`,
  facts: resultFacts(cell),
  fix: cell.result?.kind === 'fix' ? fixModel(cell.result) : null,
  fixCi: cell.result?.kind === 'fixCi' ? fixCiModel(cell.result) : null,
  relevancy: relevancyModel(cell, number, offers, baseRef),
  stale: staleText(cell, baseRef),
  byHand: cell.resolvedByHand && cell.status === 'done' ? byHandText(cell.firstNote ?? cell.note) : null,
  ready: readyPointer(cell.text, offers),
  notPosted: isBlockedPost(cell.result) ? 'Review done, post not made: a permission check refused the post before it ran, so nothing reached GitHub.' : null,
  report: blockedReport(cell.result),
  extra: extraLines(cell.extraInstructions),
  models: modelsLine(cell.recorded),
  record: recordView(record),
  retry: null,
  jumped: jumpedLine(cell.jumped),
  session: sessionLine(cell.sessionStart),
})

// Retry on the failed reviewer of a degraded review in tandem (section 8 of DESIGN.md, Drawer): it runs that reviewer again on the commit the review pinned and reuses the surviving draft, so it is offered only while the PR's head is still that commit, and disabled with the reason once it has moved
export type RetryOffer = { runId: number, text: string, effect: string, disabled: string | null }

export const retryOffer = (cell: AgentCell, headOid: string): RetryOffer | null => {
  const models = cell.recorded
  // a stack review from another PR is retried from that PR, as it is read again there
  if (stackReviewOf(cell) !== null || !cell.tandem || cell.status !== 'done' || cell.runId === null || models?.degraded !== true || !conducted(models)) return null
  const reviewers = models.roles.filter((role) => role.role === 'reviewer' && typeof role.slot === 'number')
  const missing = [...new Set(reviewers.map((role) => role.slot as number))].filter((slot) => !reviewers.some((role) => role.slot === slot && role.outcome === 'done'))
  if (missing.length === 0) return null
  const names = missing.map((slot) => `Reviewer ${slot}`).join(' and ')
  const pinned = cell.commit
  const moved = pinned !== null && !headOid.toLowerCase().startsWith(pinned.toLowerCase()) && !pinned.toLowerCase().startsWith(headOid.toLowerCase())
  return {
    runId: cell.runId,
    text: `Retry ${names}`,
    effect: `Runs ${names} again on ${pinned === null ? 'the pinned commit' : shortSha(pinned)}, reuses the draft that survived, and consolidates again. It counts as one review.`,
    disabled: moved ? `The head has moved since this review, so ${names} cannot be retried on its commit; start a new review in tandem instead.` : null,
  }
}

// which card the latest run gets
export type CardKind = 'none' | 'queued' | 'running' | 'waiting' | 'result'

export const cardKind = (cell: AgentCell): CardKind => {
  if (cell.state === 'queued') return 'queued'
  if (cell.state === 'running') return 'running'
  if (cell.state === 'done' && cell.status === 'needsInput') return 'waiting'
  // an idle cell after a run still carries it, so the drawer can show what it found
  if (cell.runId !== null) return 'result'
  return 'none'
}

// previous runs: a compact line each
export type RunRow = { id: number, label: string, runner: string, text: string, tone: Tone, startedAt: string, cost: string | null, extra: ExtraLine[], models: ModelsLine, record: RecordView | null, jumped: string | null, session: string | null }

const failureShort: Readonly<Record<string, string>> = {
  badResult: 'bad result',
  noResult: 'no result',
  noReport: 'no report',
  permissionDenied: 'permission denied',
  serverRestarted: 'server restarted',
  spawnFailed: 'could not start',
  providerLimit: 'provider limit',
  modelUnavailable: 'model unavailable',
}

// a finished fix's text, a client copy of the server's (section 8, the fix-result@1 table)
const notPushedTexts: Readonly<Record<string, string>> = {
  nothingToFix: 'Nothing to fix',
  awaitingAnswer: 'Not pushed',
  checksFailed: 'Not pushed · checks failed',
  checksNotRun: 'Not pushed · checks not run',
  pushFailed: 'Not pushed · push refused',
}

type FixResultJson = Extract<NonNullable<RunView['result']>, { schema: 'pit-crew/fix-result@1' | 'pit-crew/fix-ci-result@1' }>
type UpdateResultJson = Extract<NonNullable<RunView['result']>, { schema: 'pit-crew/update-result@1' }>

// a finished update's text, a client copy of the server's (section 8, the update-result@1 reading)
const updateDoneText = (result: Pick<UpdateResultJson, 'pushed' | 'notPushedReason' | 'method' | 'target'>): string => {
  const base = result.target?.base ?? 'the primary branch'
  if (result.pushed !== null) return result.method === 'rebase' ? `Rebased onto ${base}` : `Merged ${base} in`
  if (result.notPushedReason === 'upToDate') return 'Already up to date'
  return result.notPushedReason === null ? 'Done' : notPushedTexts[result.notPushedReason] ?? 'Not pushed'
}

const fixDoneText = (result: Pick<FixResultJson, 'pushed' | 'notPushedReason'> & { newPr?: Extract<FixResultJson, { schema: 'pit-crew/fix-result@1' }>['newPr'] }): string => {
  const opened = result.newPr?.opened ?? null
  if (result.pushed !== null && opened !== null) return `Fixed · opened #${opened.number}`
  if (result.pushed !== null) {
    const count = result.pushed.commits.length
    return `Fixed · pushed ${count} ${count === 1 ? 'commit' : 'commits'}`
  }
  return result.notPushedReason === null ? 'Done' : notPushedTexts[result.notPushedReason] ?? 'Not pushed'
}

export const runText = (run: Pick<RunView, 'status' | 'result' | 'note'> & { resolvedByHand?: boolean }): { text: string, tone: Tone } => {
  const outcome = outcomeText(run)
  return run.status === 'done' && run.resolvedByHand === true ? { ...outcome, text: `${outcome.text} · finished by hand` } : outcome
}

const outcomeText = (run: Pick<RunView, 'status' | 'result' | 'note'>): { text: string, tone: Tone } => {
  if (run.status === 'queued') return { text: 'Queued', tone: 'blue' }
  if (run.status === 'running') return { text: 'Running', tone: 'blue' }
  if (run.status === 'needsInput') return { text: 'Needs your answer', tone: 'amber' }
  if (run.status === 'stopped') return { text: 'Stopped', tone: 'gray' }
  if (run.status === 'skipped') return { text: 'Skipped', tone: 'gray' }
  if (run.status === 'failed') {
    const short = failureShort[(run.note ?? '').split(':')[0] ?? '']
    if (short !== undefined) return { text: `Failed · ${short}`, tone: 'red' }
    const pushRefused = (run.result?.schema === 'pit-crew/fix-result@1' || run.result?.schema === 'pit-crew/fix-ci-result@1' || run.result?.schema === 'pit-crew/update-result@1') && run.result.notPushedReason === 'pushFailed'
    return { text: pushRefused ? 'Failed · push refused' : 'Failed', tone: 'red' }
  }
  const result = run.result
  if (result?.schema === 'pit-crew/fix-result@1' || result?.schema === 'pit-crew/fix-ci-result@1' || result?.schema === 'pit-crew/update-result@1') {
    const text = result.schema === 'pit-crew/update-result@1' ? updateDoneText(result) : fixDoneText(result)
    return { text, tone: doneTone({ status: 'done', text }) }
  }
  // a relevancy check reads as its verdict, a client copy of the server's
  if (result?.schema === 'pit-crew/relevancy-result@1') {
    const text = result.verdict === 'irrelevant' ? 'Irrelevant' : result.verdict === 'relevant' ? 'Relevant' : 'Done'
    return { text, tone: text === 'Done' ? 'gray' : doneTone({ status: 'done', text }) }
  }
  if (result === null || result.schema !== 'pit-crew/review-result@1' || result.verdict === null) return { text: 'Done', tone: 'gray' }
  if (result.notPostedReason === 'postBlocked' && result.posted === null) return { text: `${result.verdict === 'changesRequested' ? 'Changes requested' : 'Clean'} · post not made`, tone: 'amber' }
  const failed = result.notPostedReason === 'ghFailed'
  // a review that posted nothing because CI had not finished or the head moved says so, as the cell does
  const unposted = result.notPostedReason === 'ciPending' || result.notPostedReason === 'headMoved'
  const suffix = failed ? ' · post failed' : unposted ? ' · not posted' : ''
  if (result.verdict === 'changesRequested') return { text: `Changes requested${suffix}`, tone: 'red' }
  if (result.posted?.form === 'approve') return { text: `Approved${suffix}`, tone: 'green' }
  if (result.posted?.form === 'comment') return { text: `Clean · CI failed${suffix}`, tone: 'amber' }
  return { text: `Clean${suffix}`, tone: failed ? 'amber' : 'green' }
}

// every run but the one the card above already shows, and the auto-review runs, which have their own list
export const runRows = (runs: readonly RunView[], shownId: number | null): RunRow[] =>
  runs.filter((run) => run.id !== shownId && run.origin !== 'auto').map((run) => ({
    id: run.id,
    label: run.label,
    runner: runnerLabels[run.runner],
    ...runText(run),
    startedAt: run.startedAt,
    cost: formatCost(run.costUsd),
    extra: extraLines(run.extraInstructions),
    models: modelsLine(run.models),
    record: recordView(run.consolidation),
    jumped: jumpedLine(run.jumped),
    session: sessionLine(run.sessionStart),
  }))

// the Auto-review list: each auto run of the PR (section 10, In the UI). startedAt is null until the run really started: a queued run, or one that failed or was skipped before its process, holds only the time it was queued
export type AutoRunRow = {
  id: number
  reason: string
  sha: string | null
  text: string
  tone: Tone
  posted: string
  // the post button, on the run it is about
  stored: StoredButtonsModel | null
  note: string | null
  // why a run that ended without running ended, in plain words; null for any other run
  why: string | null
  // how its session started, in words; null when nothing was recorded
  session: string | null
  queuedAt: string | null
  startedAt: string | null
  finishedAt: string | null
}

// a run that never ran, and the plain reason its note names
const skippedWhy: Readonly<Record<string, string>> = { superseded: 'Replaced by a review you started by hand.' }

const autoReasons: Readonly<Record<string, string>> = {
  requested: 'Review requested',
  new: 'New PR',
  pushed: 'Pushed since the last review',
  selfReview: 'Self-review',
  dependabot: 'Dependabot',
}

export const autoPostedText = (reason: string): string => unpostedWords[reason] ?? 'No'

const autoPostedWords = (run: RunView): string => {
  if (run.status === 'queued' || run.status === 'running' || run.status === 'needsInput') return 'Not yet'
  const result = run.result
  if (result?.schema !== 'pit-crew/review-result@1') return 'No'
  if (result.posted !== null) return postedForms[result.posted.form]
  if (postRefused(run)) return refusedWords.column
  return result.notPostedReason === null ? 'No' : unpostedWords[result.notPostedReason] ?? 'No'
}

export const autoRunRows = (runs: readonly RunView[], stored: StoredButtonsModel | null = null): AutoRunRow[] =>
  runs.filter((run) => run.origin === 'auto').map((run) => ({
    id: run.id,
    stored: stored !== null && stored.runId === run.id ? stored : null,
    reason: autoReasons[run.reason ?? ''] ?? 'Auto-review',
    sha: run.headOid === null ? null : shortSha(run.headOid),
    ...runText(run),
    posted: autoPostedWords(run),
    note: run.note,
    why: run.status === 'skipped' ? skippedWhy[run.note ?? ''] ?? null : null,
    session: sessionLine(run.sessionStart),
    queuedAt: run.queuedAt,
    // started_at holds the queue time until the run really starts (section 10, Recording)
    startedAt: run.status === 'queued' || (run.status !== 'running' && run.pid === null) ? null : run.startedAt,
    finishedAt: run.finishedAt,
  }))

// a failed read in words, for the runs and reports lists
export const loadErrorText = (what: string, status: number, error: string | null): string => {
  if (status === 0) return `Could not load ${what}: Pit View did not answer.`
  const reason = sentence(error ?? '')
  return reason === '' ? `Could not load ${what}: Pit View answered ${status}.` : `Could not load ${what}. ${reason}`
}

// what the cache last held of a closed PR, as the drawer read it; null when it holds nothing of it
export type LastState = { state: 'loading' } | { state: 'error', message: string } | { state: 'ready', value: LastReadings | null }

// the read-only form of the drawer, on a Closed row (section 8 of DESIGN.md, Drawer, Closed PRs)
export type ClosedInput = { row: ClosedRow, last: LastState, nowMs: number }

export type ClosedModel = {
  note: string
  facts: [string, string][]
  last: { state: LastState['state'], message: string | null }
  // in place of the last readings, when the cache holds none
  lastNote: string | null
  // in place of both lists, once both have been read and neither has anything
  empty: string | null
  // in place of the runs list's own empty line, while no run is shown above it either
  noRuns: string | null
}

const reviewWords: Readonly<Record<ReviewerState, string>> = { approved: 'approved', changes: 'changes requested', commented: 'commented', requested: 'review requested' }
const lastCiWords: Readonly<Record<LastReadings['ci'], string>> = { green: 'green', pending: 'pending', failed: 'failed', none: 'no checks had run' }

const lastFacts = (last: LastReadings, nowMs: number): [string, string][] => [
  ['Review', last.reviewers.length === 0 ? 'no reviews' : last.reviewers.map((reviewer) => `${reviewer.alias}: ${reviewWords[reviewer.state]}`).join(', ')],
  ['CI', lastCiWords[last.ci]],
  ['Merge', last.merge.label],
  ['Last read', formatCached(last.asOf, nowMs)],
]

const closedModel = ({ row, last, nowMs }: ClosedInput, runs: Loadable<RunView>, reports: Loadable<ReportEntry>): ClosedModel => {
  const held = last.state === 'ready' ? last.value : null
  const noRuns = runs.state === 'ready' && runs.items.length === 0
  return {
    note: `#${row.number} is closed, so this drawer is read-only.`,
    facts: [
      ['State', row.outcome === 'merged' ? 'Merged' : 'Closed unmerged'],
      ['By', row.closedBy.text],
      ['When', formatCached(row.closedAt, nowMs)],
      ...held === null ? [] : lastFacts(held, nowMs),
    ],
    last: { state: last.state, message: last.state === 'error' ? last.message : null },
    lastNote: last.state === 'ready' && last.value === null ? 'The cache no longer holds this PR\'s last review, CI, and merge readings.' : null,
    empty: noRuns && reports.state === 'ready' && reports.items.length === 0 ? 'This PR has no reports and no run history.' : null,
    noRuns: noRuns ? 'No run history for this PR.' : null,
  }
}

// the Next Action section (section 8 of DESIGN.md, Drawer, Next Action): at most two of the drawer's existing buttons, the likely next step first and an alternate after it, chosen by the first row of the Mine or Others' table whose state holds. Each names the handler of the button it copies, so both open the same confirmation, and its text is that button's own. Nothing here is new: every action is one the drawer already offers elsewhere, and an action the drawer shows disabled, or does not show, is never chosen
export type NextAction =
  | { kind: 'start', start: StartKind, text: string }
  | { kind: 'action', action: ActionKind, text: string }
  // Stop or Stop and open on the Running card, Remove from queue on the Queued card
  | { kind: 'stop', andOpen: boolean, text: string }
  | { kind: 'copyResume', text: string, command: string, name: string }
  | { kind: 'reread', text: string }
  | { kind: 'post', text: string }
  // opens the report panel: on a stored report when storedId is set (name then only titles it), else on the latest run's report in the reports folder, as the Reports list's Open does
  | { kind: 'report', text: string, name: string, openName: string, storedId: number | null }

// rule names the table row that chose the actions (M1 to M16 for Mine; O0a to O0d, a live run's controls and a blocked post, then O1 to O5 for Others'), or null when no row's state holds; actions is empty for a row that offers nothing, and the section is then hidden
// question is set for a run waiting on an answer: the question it asked, which the section shows above its buttons
export type NextChoice = { rule: string | null, actions: NextAction[], question?: string }

const noNext: NextChoice = { rule: null, actions: [] }

// a start the Start section shows enabled now: offered, able to run, and not the Fix session that only the relevancy check's prompt starts
const startNow = (cell: AgentCell | null, kind: StartKind): NextAction | null => {
  const option = cell === null ? undefined : optionOf(cell, kind)
  return option === undefined || option.unavailable !== null || promptOnly(option) ? null : { kind: 'start', start: kind, text: option.button }
}

// the review the Start section leads with: the review in tandem where it is offered, the plain one otherwise
const leadReview = (cell: AgentCell | null): NextAction | null => startNow(cell, 'tandem') ?? startNow(cell, 'default')

// a row's buttons when its state holds: the first action, then an optional alternate; empty when the first is not offered now, so nothing is put in a refused action's place
const pair = (first: NextAction | null, second: NextAction | null = null): NextAction[] =>
  first === null ? [] : second === null ? [first] : [first, second]

const copyResume = (cell: AgentCell, number: number): NextAction | null =>
  cell.resume === null ? null : { kind: 'copyResume', text: 'Copy resume command', command: cell.resume, name: `Copy resume command for #${number}` }

const reportOf = (path: string | null, storedId: number | null = null): NextAction | null => {
  const name = reportName(path)
  return name === null ? null : { kind: 'report', text: 'Open report', name, openName: `Open report ${name}`, storedId }
}

// the rows both tables start with, first match wins: a live run's own controls, then a blocked post, named with the table's prefix (M1 to M4 for Mine, O0a to O0d for Others'); null when none holds
const runNext = (row: OpenRow, open: boolean, names: readonly [string, string, string, string]): NextChoice | null => {
  const cell = row.agent
  if (cell === null) return null
  const card = cardKind(cell)
  if (card === 'queued') return { rule: names[0], actions: [{ kind: 'stop', andOpen: false, text: 'Remove from queue' }] }
  if (card === 'running') return { rule: names[1], actions: [{ kind: 'stop', andOpen: false, text: 'Stop' }, { kind: 'stop', andOpen: true, text: 'Stop and open' }] }
  const reread = rereadOffer(cell, open, row.number)
  // a run waiting on an answer holds the section whatever it can offer: its state rows wait until it ends, and with neither a resume command nor Re-read result the section is hidden
  if (card === 'waiting') {
    const actions = [copyResume(cell, row.number), reread === null || reread.disabled ? null : { kind: 'reread', text: reread.button } as const].filter((action): action is NextAction => action !== null)
    return { rule: names[2], actions, question: questionText(cell) }
  }
  const post = card === 'result' ? postItOffer(cell, open, row.number) : null
  return post === null || post.disabled ? null : { rule: names[3], actions: pair({ kind: 'post', text: post.button }, reportOf(blockedReport(cell.result)?.name ?? null)) }
}

// the Mine table, first match wins: the live run's own controls, then a blocked post, then the branch's problems before the review's, then the review states
const mineNext = (row: MineRow, open: boolean): NextChoice => {
  const cell = row.agent
  const offers = actionOffers(row, open)
  const action = (kind: ActionKind): NextAction | null => {
    const offer = offers.find((candidate) => candidate.action === kind)
    return offer === undefined || offer.reason !== undefined ? null : { kind: 'action', action: kind, text: offer.text }
  }
  const has = (kind: IssueKind): boolean => row.issues.some((issue) => issue.kind === kind)
  const run = runNext(row, open, ['M1', 'M2', 'M3', 'M4'])
  if (run !== null) return run
  // branch problems precede downstream actions (Fix, Merge, and the rest), so an unavailable Resolve conflicts or Update branch hides the section rather than falling through
  if (has('conflicts')) return { rule: 'M5', actions: pair(action('resolveConflicts')) }
  // Open session: the resume command of the Fix session that ran last, while it has one
  const fixSession = cell !== null && cell.command === 'fix-pr' ? copyResume(cell, row.number) : null
  if (row.stage === 'changesRequested') return { rule: 'M6', actions: pair(startNow(cell, 'fix'), fixSession) }
  if (has('behind') && row.primaryBase) return { rule: 'M7', actions: pair(action('update')) }
  const merge = action('merge')
  if (merge !== null) return { rule: 'M8', actions: [merge] }
  if (row.merge.state === 'draft') {
    const fixOffer = cell === null ? undefined : optionOf(cell, 'fix')?.fix
    const hasSelfReviewFindings = fixOffer?.selfReview != null
    const draftFindings = hasSelfReviewFindings || (cell?.state === 'done' && cell.command === 'review-pr' && cell.result?.kind === 'review' && cell.result.findings > 0)
    const reviewed = row.selfReview.state !== 'none' || cell?.result?.kind === 'review' || draftFindings
    if (!reviewed) return { rule: 'M9', actions: pair(leadReview(cell)) }
    // a self-review that read an earlier head than the PR's has moved past leaves the cell idle with its outcome kept
    const clean = cell?.text?.startsWith('Clean · mark ready?') === true
    if (clean) return { rule: 'M10', actions: pair(action('markReady'), cell?.state === 'idle' ? leadReview(cell) : null) }
    if (draftFindings) {
      // the current self-review is opened from the table by its id, so a file deleted or written over since cannot change what opens; a self-review stored from a run names no file, and is titled with the PR's own report name. Only a run whose report is not stored opens its file
      const own = row.selfReview
      const report = own.state === 'current' && own.id !== null ? reportOf(own.file ?? `PR-${row.number}.md`, own.id) : cell?.result?.kind === 'review' ? reportOf(cell.result.report) : null
      return { rule: 'M11', actions: hasSelfReviewFindings ? pair(startNow(cell, 'fix'), report) : [] }
    }
  } else {
    if (row.reviewers.length === 0) return { rule: 'M12', actions: pair(action('requestReview')) }
    if (row.stage === 'updatedNotRequested') return { rule: 'M13', actions: pair(action('requestReview'), leadReview(cell)) }
    if (row.stage === 'reReviewRequested' || row.stage === 'awaitingReview') return { rule: 'M14', actions: [] }
  }
  if (has('ciFailing')) return { rule: 'M15', actions: pair(startNow(cell, 'fixCi')) }
  if (row.merge.state === 'checking') return { rule: 'M16', actions: [] }
  return noNext
}

// the Others' table, first match wins: a live run's own controls and a blocked post first, as on Mine rows, then the review starts the row already offers, and nothing on a PR that is not the viewer's move. The server's default start is labeled Re-review once the viewer has reviewed the PR, which in Your move means commits since that review or a new request
const othersNext = (row: OtherRow, open: boolean): NextChoice => {
  const run = runNext(row, open, ['O0a', 'O0b', 'O0c', 'O0d'])
  if (run !== null) return run
  const cell = row.agent
  const single = cell === null ? undefined : optionOf(cell, 'default')
  if (row.group === 'yourMove') {
    // the review in tandem leads with the single review after it; when the tandem cannot start, the single review that can is offered alone
    const tandem = startNow(cell, 'tandem')
    if (single?.label === 'Review') return { rule: 'O1', actions: tandem === null ? pair(startNow(cell, 'default')) : pair(tandem, startNow(cell, 'default')) }
    if (single?.label === 'Re-review') return { rule: 'O2', actions: pair(leadReview(cell)) }
  }
  if (row.stack != null) return { rule: 'O3', actions: pair(startNow(cell, 'stack'), startNow(cell, 'default')) }
  if (row.group === 'bots' && single?.command === 'review-dependabot') return { rule: 'O4', actions: pair(startNow(cell, 'default')) }
  return { rule: 'O5', actions: [] }
}

// a Next Action button's focus key after `next:`, the key of the button it copies, so each is unique in the section and stays the same while its action does
export const nextKey = (action: NextAction): string => {
  if (action.kind === 'start') return `start:${action.start}`
  if (action.kind === 'action') return `action:${action.action}`
  if (action.kind === 'stop') return action.andOpen ? 'stop-open' : 'stop'
  if (action.kind === 'copyResume') return 'copy-resume'
  if (action.kind === 'post') return 'post-it'
  if (action.kind === 'report') return `report:${action.name}`
  return 'reread'
}

// what the Next Action section shows for an open PR: a pure function of the row and its latest run, so it changes only when one of them does
export const nextActions = (row: OpenRow, open: boolean): NextChoice => {
  if (!open) return noNext
  if (row.section === 'mine') return mineNext(row, open)
  if (row.section === 'others') return othersNext(row, open)
  return noNext
}

export type DrawerInput = {
  row: OpenRow
  // false once the PR has left the open tables; the last row stays shown
  open: boolean
  runs: Loadable<RunView>
  reports: Loadable<ReportEntry>
  confirm: Confirm | null
  // the people the config lists, for a review request's choice; read when that is asked
  people?: readonly PersonChoice[]
  // the run the log asked for when its card cannot be shown; the card is then none, so no other run's card stands for it
  asked?: AskedRun | null
  // set for the read-only form on a Closed row
  closed?: ClosedInput | null
  // true while the card shows a run the auto-review log asked for that is not the PR's newest, or a stack review that was stopped from here and no longer covers the PR, whose state says nothing of the PR's next step
  olderRun?: boolean
  // whether the runs of the PR a stack review was started from have been read, for a card that follows that review
  reviewRead?: boolean
}

export type DrawerModel = {
  asked: AskedRun | null
  // the read-only form; every action below is then absent
  closed: ClosedModel | null
  header: HeaderModel
  gone: string | null
  // the Next Action section's buttons, the likely next step first; empty when the section is hidden: no table row offers anything, the PR left the open tables, the drawer is read-only, or the card shows a run other than the newest
  next: NextAction[]
  // the question of a run waiting on an answer, shown in the Next Action section above its buttons; null otherwise, and whenever the section is hidden
  nextQuestion: string | null
  starts: StartsModel
  confirm: StartConfirmModel | null
  // direct actions: what the row offers (Squash and merge alone on a bot's PR that reads Ready, none for other Others' rows and PRs that left the open tables), and the confirmation being asked
  actions: ActionOffer[]
  actionAsk: ActionConfirmModel | null
  // the P3 findings section of an approved PR of the viewer's whose latest review or comment names P3s, with its prompt and Resolve P3s; null otherwise (section 8 of DESIGN.md, Resolve P3s)
  p3: P3Model | null
  card: CardKind
  queued: QueuedModel | null
  running: RunningModel | null
  stop: StopModel | null
  // the latest-run card's Re-read result, and its confirmation while asked
  reread: RereadOffer | null
  // where a stack review from another PR can be read again, in the button's place; null for every other card
  rereadElsewhere: string | null
  rereadAsk: RereadAskModel | null
  // the latest-run card's Post it, and its confirmation while asked
  postIt: PostOfferModel | null
  postAsk: PostAskModel | null
  // the post button's confirmation for a stored report, while asked
  storedAsk: StoredAskModel | null
  // the latest-run card's Clear mark, and its confirmation while asked
  clearMark: ClearMarkModel | null
  clearMarkAsk: ClearMarkAskModel | null
  // false for a PR that left the open tables until the run on its card has been read again (its own
  // latest, or the stack review it follows): a running card there may be stale, and Stop must not be offered on a guess
  stopsEnabled: boolean
  waiting: WaitingModel | null
  result: ResultModel | null
  runs: { state: Loadable<RunView>['state'], message: string | null, rows: RunRow[] }
  // the PR's auto-review runs, once the runs are read; empty with none
  autoRuns: AutoRunRow[]
  reports: { state: Loadable<ReportEntry>['state'], message: string | null, rows: EntryRow[] }
}

export const drawerModel = (input: DrawerInput): DrawerModel => {
  const { row, confirm } = input
  const cell = row.agent
  const asked = input.asked ?? null
  const closed = input.closed ?? null
  const kind = cell === null || asked !== null ? 'none' : cardKind(cell)
  // the read-only form has no Stop, so a run still going there is a line of its history
  const card = closed !== null && (kind === 'queued' || kind === 'running') ? 'none' : kind
  const act = closed === null
  const nextChoice = act && asked === null && input.olderRun !== true ? nextActions(row, input.open) : noNext
  const startAsk = confirm?.type === 'start' && cell !== null ? startConfirmModel(row, cell, confirm.kind, confirm.runner, confirm.checkComments, confirm.extraText, confirm.extraOn, confirm.fixPrompt, confirm.model, confirm.omitStanding, confirm.freshSession, confirm.secondary) : null
  const runs = input.runs
  const reports = input.reports
  // the card's run's consolidation record, from the runs list once it has loaded
  const record = runs.state === 'ready' && cell !== null ? runs.items.find((run) => run.id === cell.runId)?.consolidation ?? null : null
  return {
    asked,
    closed: closed === null ? null : closedModel(closed, input.runs, input.reports),
    header: headerModel(row),
    gone: input.open || !act ? null : goneText(row.number),
    next: nextChoice.actions,
    nextQuestion: nextChoice.actions.length === 0 ? null : nextChoice.question ?? null,
    starts: cell === null || !act ? { buttons: [], shared: null } : startsModel(cell, input.open, row.number),
    confirm: startAsk,
    actions: actionOffers(row, input.open),
    actionAsk: confirm?.type === 'action' ? actionConfirmModel(row, confirm, input.people ?? []) : null,
    p3: act ? p3Model(row, input.open) : null,
    card,
    queued: cell !== null && card === 'queued' ? queuedModel(cell) : null,
    running: cell !== null && card === 'running' ? runningModel(row, cell) : null,
    stop: cell === null ? null : card === 'running' ? stopModel(row.number, cell, confirm?.type === 'stop' && confirm.andOpen) : card === 'queued' ? queuedStopModel(row.number, cell) : null,
    reread: act && cell !== null && (card === 'result' || card === 'waiting') ? rereadOffer(cell, input.open, row.number) : null,
    rereadElsewhere: act && cell !== null && (card === 'result' || card === 'waiting') ? rereadElsewhere(cell) : null,
    rereadAsk: act && cell !== null && confirm?.type === 'reread' && (card === 'result' || card === 'waiting') && rereadOffer(cell, input.open, row.number)?.disabled === false ? rereadAskModel(row, cell, confirm) : null,
    postIt: act && cell !== null && card === 'result' ? postItOffer(cell, input.open, row.number) : null,
    postAsk: act && cell !== null && card === 'result' && confirm?.type === 'post' && input.open && cell.postOffer !== null ? postAskModel(row, cell.postOffer) : null,
    storedAsk: act && cell !== null && confirm?.type === 'storedPost' ? storedAskModel(row, cell, confirm, input.open) : null,
    clearMark: act && cell !== null && card === 'result' ? clearMarkOffer(cell, input.open, row.number) : null,
    clearMarkAsk: act && cell !== null && card === 'result' && confirm?.type === 'clearMark' && cell.clearMark != null && confirmHolds(confirm, cell, input.open) ? clearMarkAskModel(row, cell.clearMark) : null,
    stopsEnabled: act && (input.open || (cell === null || stackReviewOf(cell) === null ? input.runs.state === 'ready' : input.reviewRead === true)),
    waiting: cell !== null && card === 'waiting' ? waitingModel(cell, row.number, record) : null,
    result: cell !== null && card === 'result' ? { ...resultModel(cell, row.number, row.headOid, actionOffers(row, input.open), row.baseRef, record), retry: act && input.open ? retryOffer(cell, row.headOid) : null } : null,
    runs: {
      state: runs.state,
      message: runs.state === 'error' ? runs.message : null,
      rows: runs.state === 'ready' ? runRows(runs.items, card === 'none' && !act ? null : cell?.runId ?? null) : [],
    },
    autoRuns: runs.state === 'ready' ? autoRunRows(runs.items, act ? storedButtonsModel(cell, input.open, row.number) : null) : [],
    reports: {
      state: reports.state,
      message: reports.state === 'error' ? reports.message : null,
      rows: reports.state === 'ready' ? reports.items.map(entryRow) : [],
    },
  }
}

// a PR that left the open tables sends no more row patches, so its run is read from the runs list:
// the card follows the newest run's own fields. The cell's words are rebuilt from it with the same
// outcome text the previous-runs list uses
// the cell's summary of a run's result, a client copy of the server's: a review's verdict and
// post, a fix's counts and push (each pushed commit's SHA short, as the server sends it)
const countBy = <K extends string>(keys: readonly K[], values: readonly K[]): Record<K, number> =>
  Object.fromEntries(keys.map((key) => [key, values.filter((value) => value === key).length])) as Record<K, number>

export const summaryOf = (result: RunView['result'], refused = false): AgentResult | null => {
  if (result?.schema === 'pit-crew/fix-result@1') {
    return {
      kind: 'fix',
      requests: result.requests.length,
      triage: countBy(['needsJudgment', 'noChange', 'disagree', 'outOfScope', 'clear'], result.requests.map((request) => request.triage)),
      outcomes: countBy(['fixed', 'notFixed', 'awaitingAnswer'], result.requests.map((request) => request.outcome)),
      pushed: result.pushed === null ? null : {
        branch: result.pushed.branch,
        head: result.pushed.head,
        count: result.pushed.commits.length,
        commits: result.pushed.commits.map((commit) => ({ sha: commit.sha.slice(0, 7), subject: commit.subject })),
      },
      notPushedReason: result.notPushedReason,
      ...result.newPr == null ? {} : { newPr: result.newPr },
      checks: result.checks,
      worktree: result.worktree,
      report: result.report,
    }
  }
  if (result?.schema === 'pit-crew/fix-ci-result@1') {
    return {
      kind: 'fixCi',
      failures: result.failures.length,
      required: result.failures.filter((failure) => failure.required).length,
      triage: countBy(['clear', 'flaky', 'needsJudgment', 'noChange'], result.failures.map((failure) => failure.triage)),
      outcomes: countBy(['fixed', 'notFixed', 'awaitingAnswer'], result.failures.map((failure) => failure.outcome)),
      addressed: result.failures.filter((failure) => failure.outcome === 'fixed').map((failure) => failure.name),
      flaky: result.failures.filter((failure) => failure.triage === 'flaky').map((failure) => ({ name: failure.name, summary: failure.summary })),
      tooling: result.failures.flatMap((failure) => failure.tooling === null ? [] : [{ name: failure.name, path: failure.tooling.path, why: failure.tooling.why }]),
      stale: result.stale.length,
      pushed: result.pushed === null ? null : {
        branch: result.pushed.branch,
        head: result.pushed.head,
        count: result.pushed.commits.length,
        commits: result.pushed.commits.map((commit) => ({ sha: commit.sha.slice(0, 7), subject: commit.subject })),
      },
      notPushedReason: result.notPushedReason,
      checks: result.checks,
      worktree: result.worktree,
      report: result.report,
    }
  }
  if (result?.schema === 'pit-crew/update-result@1') {
    return {
      kind: 'update',
      base: result.target?.base ?? null,
      upstream: result.upstream === null ? null : result.upstream.sha.slice(0, 7),
      method: result.method,
      methodReason: result.methodReason,
      conflicts: result.conflicts,
      checks: result.checks,
      pushed: result.pushed,
      notPushedReason: result.notPushedReason,
      worktree: result.worktree,
    }
  }
  if (result?.schema === 'pit-crew/relevancy-result@1') {
    return {
      kind: 'relevancy',
      verdict: result.verdict,
      reason: result.reason,
      needsUpdates: result.needsUpdates,
      fixPrompt: result.fixPrompt === null ? null : result.fixPrompt.replace(/\r\n?|[\u2028\u2029]/g, '\n').trim(),
      base: result.target?.base ?? null,
      upstream: result.upstream === null ? null : result.upstream.sha.slice(0, 7),
    }
  }
  if (result?.schema !== 'pit-crew/review-result@1') return null
  return {
    kind: 'review', verdict: result.verdict, recommendation: result.recommendation, findings: result.findings.length, ci: result.ci,
    posted: result.posted, notPostedReason: result.notPostedReason, report: result.report,
    ...(refused ? { postRefused: true } : {}),
  }
}

// the commit a run's record names as the one it read, a client copy of the server's
const recordedCommit = (result: RunView['result']): string | null => {
  if (result?.schema === 'pit-crew/review-result@1') return result.reviewed?.sha ?? null
  if (result?.schema === 'pit-crew/fix-result@1' || result?.schema === 'pit-crew/update-result@1' || result?.schema === 'pit-crew/relevancy-result@1') return result.head?.sha ?? null
  return null
}

export const cellFromRun = (cell: AgentCell, run: RunView): AgentCell => {
  return {
    ...cell,
    state: run.status === 'running' || run.status === 'queued' ? run.status : 'done',
    label: run.label,
    runId: run.id,
    runner: run.runner,
    command: run.command,
    args: run.args,
    status: run.status,
    startedAt: run.startedAt,
    lastStepAt: run.lastStepAt,
    step: run.step === null ? null : { name: run.step, state: run.stepState ?? 'started' },
    steps: run.steps,
    tandem: run.tandem,
    commit: recordedCommit(run.result),
    finishedAt: run.finishedAt,
    text: run.status === 'running' || run.status === 'queued' ? null : runText(run).text,
    result: summaryOf(run.result, postRefused(run)),
    question: run.status === 'needsInput' ? run.result?.question ?? null : null,
    note: run.note,
    resolvedByHand: run.resolvedByHand,
    firstNote: run.firstNote,
    resume: run.resume,
    costUsd: run.costUsd,
    extraInstructions: run.extraInstructions,
    recorded: run.models,
    // the server's offer is about one run, and a newer run on the list is not it
    postOffer: cell.runId === run.id ? cell.postOffer : null,
    storedOffer: cell.runId === run.id ? cell.storedOffer : null,
    clearMark: cell.runId === run.id ? cell.clearMark : null,
    markCleared: run.markCleared,
  }
}

// what stands in place of the card when the log asked for one run and its card cannot be shown: the runs are still loading, they could not be loaded, or the run is no longer among them (finished runs are pruned apart from the log, so an old link can outlive its run). Never another run's card shown as this one's
export type AskedRun = { runId: number, state: 'loading' | 'error' | 'missing', text: string }

export const askedRun = (cell: AgentCell | null, runs: Loadable<RunView>, runId: number | null, number: number): AskedRun | null => {
  if (runId === null || cell?.runId === runId) return null
  if (runs.state === 'loading') return { runId, state: 'loading', text: `Loading run ${runId}…` }
  if (runs.state === 'error') return { runId, state: 'error', text: `Run ${runId} cannot be shown: the runs of #${number} could not be loaded.` }
  return runs.items.some((candidate) => candidate.id === runId) ? null : { runId, state: 'missing', text: `Run ${runId} is no longer listed for #${number}.` }
}

// the cell to show when the log asked for one run: that run's own card, built from the runs read for the PR, unless it is the run the cell already shows (the row's own cell knows more of it). While the runs load, when they could not be read, and when the run is no longer on the list there is no card of that run, and askedRun says so; the cell returned then is not shown as the run's
export const cellOfRun = (cell: AgentCell | null, runs: Loadable<RunView>, runId: number | null): AgentCell | null => {
  if (cell === null || runId === null || cell.runId === runId || runs.state !== 'ready') return cell
  const run = runs.items.find((candidate) => candidate.id === runId)
  return run === undefined ? cell : cellFromRun(cell, run)
}

// the newest run is the first of the list; a row's own run wins when it is newer
export const latestCell = (cell: AgentCell | null, runs: Loadable<RunView>): AgentCell | null => {
  if (cell === null || runs.state !== 'ready') return cell
  const newest = runs.items[0]
  if (newest === undefined || (cell.runId !== null && newest.id < cell.runId)) return cell
  return cellFromRun(cell, newest)
}

// a stack review started from another PR that the drawer follows by its id in that PR's runs, because this PR's own row and runs cannot say what became of it: the PR has left the open tables, or Stop and open asked for this review's resume command (stopped), which its layers' cells drop as it ends. held is the card as it was last known, shown until the review has been read
export type Followed = { runId: number, from: number, stopped: boolean, held: AgentCell }

// the stack review a cell shows, as the drawer would follow it; null for a cell that shows none
export const followedOf = (cell: AgentCell | null, stopped: boolean): Followed | null => {
  const review = cell === null ? null : stackReviewOf(cell)
  return cell === null || review === null ? null : { runId: review.runId, from: review.from, stopped, held: cell }
}

// the followed review among the runs read of the PR it was started from; undefined until they are read, and when it is not among them
export const followedRun = (followed: Followed, review: Loadable<RunView>): RunView | undefined =>
  review.state === 'ready' ? review.items.find((run) => run.id === followed.runId) : undefined

// whether a stack review still shows on the layers it covers, as the server's stackRunCover has it
export const reviewCovers = (run: Pick<RunView, 'status'>): boolean => ['queued', 'running', 'needsInput'].includes(run.status)

// a newer run on the PR's cell than the one followed takes the card, as it takes the cell in the tables
export const followSuperseded = (cell: AgentCell | null, followed: Followed): boolean =>
  cell !== null && cell.runId !== null && cell.runId > followed.runId

// a stack review's card on another layer, from the review's own run: the run's fields are all its own, and what the PR can start stays the PR's. The label and the words are the server's for a covered layer (agentCell)
const cellOfReview = (cell: AgentCell, followed: Followed, run: RunView): AgentCell => {
  const shown = cellFromRun(cell, run)
  const from = `Stack review from #${followed.from}`
  return {
    ...shown,
    label: from,
    text: shown.text === null ? null : `${from} · ${shown.text}`,
    keyWarnings: run.keyWarnings ?? [],
    jumped: run.jumped,
    sessionStart: run.sessionStart,
    origin: run.origin,
    queuedAt: run.queuedAt,
    posted: null,
    stackRun: { from: followed.from, runId: run.id, ownStatus: cell.stackRun == null ? cell.status : cell.stackRun.ownStatus, headSha: followed.held.stackRun?.headSha ?? null },
  }
}

// the cell with no run on it: what the PR can start stays
const withoutRun = (cell: AgentCell): AgentCell => {
  const idle = goneRow(0, null, '').agent as AgentCell
  return { ...idle, label: cell.action.label, action: cell.action, starts: cell.starts, models: cell.models, lastReviewAt: cell.lastReviewAt }
}

// the cell to show while a stack review is followed. cell is the PR's own row's. On a PR still in the tables that row is the authority for as long as it shows the review itself; after that the review's own run is, for a review Stop and open stopped. On a PR that left the tables the review shows while it would cover the PR (queued, running, or waiting), or once Stop and open stopped it, and the PR's own latest run shows after it. A newer run of the PR's own takes the card in every case
export const followedCell = (cell: AgentCell | null, open: boolean, runs: Loadable<RunView>, followed: Followed | null, review: Loadable<RunView>): AgentCell | null => {
  const own = open ? cell : latestCell(cell, runs)
  if (own === null || followed === null || followSuperseded(own, followed)) return own
  if (open && own.runId === followed.runId) return own
  const run = followedRun(followed, review)
  if (run !== undefined && (followed.stopped || reviewCovers(run))) return cellOfReview(own, followed, run)
  // not read yet, or the read failed: the card as last known, beside what the PR can start now
  if (review.state !== 'ready') return { ...followed.held, action: own.action, starts: own.starts, models: own.models, lastReviewAt: own.lastReviewAt }
  return own.runId === followed.runId ? latestCell(withoutRun(own), runs) : own
}

// a confirmation outlives nothing: a stop is about one run that must still be running, a start
// about a start the PR still offers and can run now; otherwise it is dropped
export const confirmHolds = (confirm: Confirm, cell: AgentCell | null, open: boolean): boolean => {
  // an action's confirmation is about the row, not the run: actionHolds judges it
  if (confirm.type === 'action') return true
  if (cell === null) return false
  // a queued run's removal still holds once it has started: the stop is for the same run
  if (confirm.type === 'stop') return (cell.state === 'running' || cell.state === 'queued') && cell.runId === confirm.runId
  // a re-read is about one finished run that still has the status it was asked for, on a PR still open; the head and base it is bound to are judged by rereadBound
  if (confirm.type === 'reread') return open && rereadOffer(cell, open, 0)?.runId === confirm.runId
  // a post is about what the confirmation showed: any change in the server's offer drops it
  if (confirm.type === 'post') {
    const offer = cell.postOffer
    return open && offer !== null && offer.runId === confirm.runId && offer.form === confirm.form && offer.headSha === confirm.headSha && offer.repo === confirm.repo && offer.viewer === confirm.viewer
  }
  // a stored post is about what the confirmation showed: any change in the server's offer drops it, the CI state included
  // a clear is about the run, the form, and the attempt the confirmation showed: any change in the server's offer drops it
  if (confirm.type === 'clearMark') {
    const offer = cell.clearMark
    return open && offer != null && offer.runId === confirm.runId && offer.form === confirm.form && offer.attemptedAt === confirm.attemptedAt && offer.repo === confirm.repo && offer.viewer === confirm.viewer
  }
  if (confirm.type === 'storedPost') {
    const offer = cell.storedOffer
    return open && offer != null && offer.runId === confirm.runId && offer.forms.includes(confirm.form) && offer.headSha === confirm.headSha && offer.reviewedSha === confirm.reviewedSha && offer.repo === confirm.repo && offer.viewer === confirm.viewer && offer.ci === confirm.ci
  }
  if (!open) return false
  const option = optionOf(cell, confirm.kind)
  if (option === undefined || option.unavailable !== null) return false
  // a Fix session asked for with the relevancy check's prompt is about that prompt: a newer run, a push, or another text drops it
  if (confirm.fixPrompt === undefined) return true
  const now = cellPrompt(cell)
  return confirm.kind === 'fix' && now !== null && now.runId === confirm.fixPrompt.runId && now.text === confirm.fixPrompt.text
}

// a re-read's confirmation is dropped when what it showed no longer holds: the head or base of the PR, the repository the page shows, or the viewer
export const rereadBound = (ask: Extract<Confirm, { type: 'reread' }>, row: Pick<OpenRow, 'headSha' | 'baseRef' | 'agent'>, repo: string): boolean =>
  ask.repo === repo && ask.headSha === row.headSha && ask.baseRef === row.baseRef && row.agent?.starts[0]?.viewer === ask.viewer

// when to ask the server again: the runs when the row's run changes in a way the list shows, the
// reports when a run starts or ends. A timer tick or a step's time moving changes neither key
export const refetchKeys = (cell: AgentCell | null): { runs: string, reports: string } => {
  if (cell === null) return { runs: 'none', reports: 'none' }
  return {
    runs: [cell.runId, cell.status, cell.step?.name, cell.step?.state, cell.state].join('|'),
    reports: [cell.runId, cell.status === 'running'].join('|'),
  }
}

// when to read a followed stack review again: this PR's row or the row of the PR it was started from says a run moved. The second says so of a waiting review, which is not read on a timer
export const refetchReviewKey = (cell: AgentCell | null, starter: AgentCell | null): string =>
  `${refetchKeys(cell).runs}/${refetchKeys(starter).runs}`

// when to ask for the reports list alone again: the head moved, which changes whether each report is at it; the latest run's report was posted; the row was read from GitHub again, which imports the reports folder and may bring a post; or another self-review is the latest
export const reportListKey = (row: Pick<OpenRow, 'headSha' | 'agent'> & { freshness?: { fetchedAt: string }, selfReview?: { id: number | null } }): string =>
  [row.headSha, row.freshness?.fetchedAt ?? null, row.agent?.posted ?? null, row.selfReview?.id ?? null].join('|')

// a run's start or end is announced once by the page's live region; this is the drawer's own
// line for a stop that finished while the owner asked to open the session
export const resumeReadyText = (number: number, hasResume: boolean): string =>
  hasResume ? `#${number}: run stopped. The resume command is ready to copy.` : `#${number}: run stopped. It has no session to resume.`

// where focus goes when the drawer closes: the control that opened it, if it is still on the
// page; otherwise the PR's link; otherwise nowhere in particular
export const returnSelector = (opener: Opener | null, number: number, exists: (selector: string) => boolean): string | null => {
  if (opener !== null) {
    const own = focusKeySelector(opener.key)
    if (exists(own)) return own
  }
  const link = `tr[data-pr="${Number(number)}"] [data-focus="pr"]`
  return exists(link) ? link : null
}

// a value inside a quoted attribute selector: the quote and the backslash are the only characters
// that can end it
export const quoteAttr = (value: string): string => value.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\a ')

export const focusKeySelector = (key: string): string => `[data-focus-key="${quoteAttr(key)}"]`

// focus is moved on the page's own account only while it is somewhere the move cannot hurt: inside
// the drawer, on nothing (the body), or already on the drawer's heading. A field the owner is typing
// in elsewhere keeps it
export const mayMoveFocus = (where: { insideDrawer: boolean, onBody: boolean }): boolean => where.insideDrawer || where.onBody

// whether the shared Escape handler (public/slideout.ts) acts on a key event: always inside the panels (a radio in the confirmation is still the drawer's), never in a text field of the page behind, whose Escape clears or reverts it
export const escapeApplies = (target: { tag: string, editable: boolean, inPanel: boolean }): boolean => {
  if (target.inPanel) return true
  const tag = target.tag.toLowerCase()
  return !(target.editable || tag === 'input' || tag === 'textarea' || tag === 'select')
}

// what a press or a click landed on, as far as these ask of it
export type PressTarget = { closest: (selector: string) => unknown }

// a PR's row in one of the tables, and what inside a row keeps its own click
export const prRowSelector = 'tr[data-pr][data-table]'
export const rowControlSelector = 'a[href], button, input, select, textarea, label, summary, [role="button"], [contenteditable]'

// the PR row a press or click landed on, when it landed on the row itself rather than on a link or control in it: such a click opens that PR's drawer or closes it, so the press itself closes none
export const plainRowOf = <E = unknown>(target: PressTarget): E | null =>
  target.closest(rowControlSelector) === null ? target.closest(prRowSelector) as E | null : null

// a Board card off its links, buttons, and Verify form: a click on it opens its plan drawer, as a row's does
export const boardCardSelector = 'article.board-card[data-work]'
export const plainCardOf = <E = unknown>(target: PressTarget): E | null =>
  target.closest(`${rowControlSelector}, form`) === null ? target.closest(boardCardSelector) as E | null : null

// the page's controls whose click opens a slide-out: another row's Agent cell, the changes-requested banner's Open agent and Fix session buttons, a sweep's broom or status, a PR on the Board or a work item's page, a Board card's Plan lines, a report's Open, a notification's button in the panel, and anything in a toast, so dismissing one leaves the drawer open
export const drawerOpenerSelector = 'button[data-agent="open"][data-pr], button[data-open-agent], button[data-fix-session], button[data-sweep], button[data-open-pr], button[data-open-plan], button[data-open-report], button[data-notice-open], #toasts'
