// public/buildview.ts
// builds of a work item on the Board and on the item's page (section 13 of DESIGN.md, Builds): the Start button, which opens the Start panel (public/startpanel.ts), and the Build panel with the newest build, the question it stopped with and its answer box, Stop, and the earlier sessions. Pure but for the elements: every control carries a data attribute the pages act on, and every string an agent wrote is set as text
import type { BuildView } from '../src/buildstore.ts'
import type { WorkItemView } from '../src/work.ts'
import type { Tone } from './cells.ts'
import { h } from './dom.ts'
import { formatDayClock } from './format.ts'

export type BuildRunner = BuildView['runner']
// every provider a build can run on and its name, the same as buildRunners and buildLabels in src/providers.ts, which a test keeps in step (the page cannot import that module's code)
export const buildRunners: readonly { runner: BuildRunner, label: string }[] = [{ runner: 'claude', label: 'Claude' }, { runner: 'codex', label: 'Codex' }, { runner: 'agy', label: 'Gemini' }, { runner: 'hermes', label: 'OpenRouter' }]
export const labelOf = (runner: BuildRunner): string => buildRunners.find((each) => each.runner === runner)?.label ?? runner

// the Start button's focus key, which the Start panel finds it by when it closes
export const startFocusKey = (id: number): string => `build-start:${id}`
// a start the owner pressed in the Start panel of one item: which provider while it is on its way, and the refusal when there was one
export type StartState = { id: number, runner: BuildRunner | null, error: string }

const startTitle = 'Choose the provider and model of a build, copy its prompt for another tool, or estimate the model size it needs'

// the one Start button of an item, which opens its Start panel; while any start is on its way every one waits
export const startButton = (id: number, start: StartState | null): HTMLElement => {
  const own = start?.id === id ? start : null
  return h('div', { class: 'build-start' },
    h('button', { type: 'button', class: 'button button-small button-primary', 'data-build-start': id, 'data-focus-key': startFocusKey(id), 'aria-haspopup': 'dialog', title: startTitle, disabled: start?.runner != null }, own?.runner != null ? `Starting in ${labelOf(own.runner)}…` : 'Start…'),
    h('span', { class: 'work-form-status', role: 'status', 'data-tone': own === null || own.error === '' ? null : 'red' }, own?.error ?? ''))
}

const statusLabels: Readonly<Record<BuildView['status'], string>> = { running: 'running', needsInput: 'has a question', answered: 'answered', done: 'done', failed: 'failed', stopped: 'stopped' }
const statusTones: Readonly<Record<BuildView['status'], Tone>> = { running: 'blue', needsInput: 'amber', answered: 'gray', done: 'green', failed: 'red', stopped: 'gray' }

// what the page keeps of the panel between draws: the builds as last read, the answer as typed, what is on its way, and the last refusal
export type BuildPanel = { builds: readonly BuildView[] | null, problem: string, answer: string, busy: 'answer' | 'stop' | null, error: string, start: StartState | null }
export const emptyBuildPanel = (): BuildPanel => ({ builds: null, problem: '', answer: '', busy: null, error: '', start: null })

const head = (build: BuildView, nowMs: number): HTMLElement =>
  h('div', {},
    h('span', { class: `chip chip-small tone-${statusTones[build.status]}`, 'data-build-status': build.status }, statusLabels[build.status]), ' ',
    h('b', {}, labelOf(build.runner)),
    h('span', { class: 'muted' }, `${build.model === null ? '' : ` · ${build.model}`}${build.kind === 'retry' ? ' · took over from the other provider' : build.kind === 'answer' ? ' · went on with your answer' : ''} · ${formatDayClock(build.startedAt, nowMs)}`))

const reviewWords = (build: BuildView): string | null =>
  build.reviewRun !== null ? `Its PR went to a review, run ${build.reviewRun}.` : build.reviewNote === null ? null : build.reviewWanted ? `The review of its PR has not started yet, and is looked at again at each refresh: ${build.reviewNote}` : `No review was started on its PR: ${build.reviewNote}`

const line = (name: string, text: string | null, attrs: Record<string, string> = {}): HTMLElement | null =>
  text === null ? null : h('div', { class: 'build-line', ...attrs }, h('span', { class: 'muted' }, `${name} `), h('span', { class: 'mono' }, text))

const answerForm = (build: BuildView, state: BuildPanel): HTMLElement => {
  const box = h('textarea', { id: 'build-answer', class: 'input', rows: 4, maxlength: 20_000, 'data-build-answer': build.id, disabled: state.busy !== null })
  box.value = state.answer
  return h('form', { class: 'build-answer', 'data-build-answer-form': build.id, novalidate: true },
    h('label', { class: 'work-form-label', for: 'build-answer' }, 'Your answer'), box,
    h('div', { class: 'board-verify-row' },
      h('button', { type: 'submit', class: 'button button-small button-primary', disabled: state.busy !== null }, state.busy === 'answer' ? 'Sending…' : 'Answer and go on'),
      h('button', { type: 'button', class: 'button button-small', 'data-build-stop': build.id, title: 'Sets the question aside: the task is released unless a PR is open, and the branch is kept', disabled: state.busy !== null }, 'Give up on this build')))
}

const newest = (build: BuildView, state: BuildPanel, nowMs: number): (HTMLElement | null)[] => [
  head(build, nowMs),
  build.modelNotice === null ? null : h('p', { class: 'hint' }, build.modelNotice),
  line('Branch', build.branch, { 'data-build-branch': '' }),
  line('Worktree', build.worktree),
  line('Resume', build.resume, { 'data-build-resume': '' }),
  build.summary === null ? null : h('div', { class: 'work-body' }, build.summary),
  build.note === null ? null : h('p', { class: build.status === 'failed' ? 'work-problem' : 'hint', 'data-build-note': '' }, build.note),
  build.status !== 'done' || reviewWords(build) === null ? null : h('p', { class: 'hint' }, reviewWords(build)),
  build.untold === 0 ? null : h('p', { class: 'hint' }, 'Dispatch has not been told of all of this yet; it is tried again at each refresh.'),
  build.status === 'needsInput' ? h('div', { class: 'build-question', 'data-build-question': '' }, h('b', {}, 'It asks'), h('div', { class: 'work-body' }, build.question ?? '')) : null,
  build.status === 'needsInput' ? answerForm(build, state) : null,
  build.status === 'running' ? h('div', { class: 'board-verify-row' }, h('button', { type: 'button', class: 'button button-small', 'data-build-stop': build.id, title: 'Ends the session; the task is released unless a PR is open, and the branch is kept', disabled: state.busy !== null }, state.busy === 'stop' ? 'Stopping…' : 'Stop')) : null,
  h('span', { class: 'work-form-status', role: 'status', 'data-tone': state.error === '' ? null : 'red' }, state.error),
]

// the Build panel of an item's page; null for an item that has had no build and cannot start one
export const buildPanel = (item: Pick<WorkItemView, 'id' | 'action' | 'build'>, state: BuildPanel, nowMs: number): HTMLElement | null => {
  const canStart = item.action.kind === 'start'
  if (!canStart && item.build === undefined && (state.builds ?? []).length === 0) return null
  const [latest, ...earlier] = state.builds ?? []
  return h('section', { class: 'work-panel', 'data-panel': 'build', 'aria-labelledby': 'work-panel-build' },
    h('h3', { id: 'work-panel-build', class: 'work-panel-title' }, 'Build'),
    canStart ? startButton(item.id, state.start) : null,
    state.problem === '' ? null : h('p', { class: 'work-problem' }, `The builds could not be read: ${state.problem}`),
    ...(latest === undefined ? [state.builds === null && state.problem === '' ? h('p', { class: 'muted' }, 'Reading the builds…') : canStart ? h('p', { class: 'muted' }, 'No build has run on this item.') : null] : newest(latest, state, nowMs)),
    earlier.length === 0 ? null : h('details', { class: 'build-earlier' }, h('summary', {}, `Earlier sessions (${earlier.length})`),
      h('ul', { class: 'work-links' }, earlier.map((build) => h('li', { 'data-build': build.id }, head(build, nowMs), build.question === null ? null : h('div', { class: 'work-body' }, build.question), build.note === null ? null : h('div', { class: 'muted' }, build.note))))))
}
