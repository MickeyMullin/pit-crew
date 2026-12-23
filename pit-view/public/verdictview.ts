// public/verdictview.ts
// a register line's evidence as the Inbox's lines and a work item's Sources show it: what its source states and, apart, its research verdict with the evidence it rests on (section 16 of DESIGN.md, Two writers of a verdict and Research on register lines); and the Inbox's Research panel, made from GET /api/research, with Run research now. Pure but for the elements and the one request: every string a run or a batch wrote is set as text, never as HTML
import type { ResearchRun, ResearchView } from '../src/research.ts'
import { tokenHeader } from './agent.ts'
import { h } from './dom.ts'
import { formatAge, formatDayClock, formatWallClock, plural } from './format.ts'
import { call } from './runapi.ts'
import type { Answer } from './runapi.ts'

export const researchRoute = '/api/research'

// the verdicts research-items gives, each with the tone its chip is drawn in; any other text is drawn gray
const tones: Readonly<Record<string, string>> = { 'Done': 'green', 'In progress': 'blue', 'Not started': 'gray', 'Can\'t verify': 'amber', 'Not code': 'purple' }
export const verdictTone = (verdict: string): string => tones[verdict] ?? 'gray'

// what the source says of the line, headed as the Plans tab heads it, or nothing when it says nothing. Its verdict is its own words, never drawn as a research verdict's chip
export const statedBlock = (line: { sourceKind: string, statedVerdict: string | null, statedEvidence: string | null }): HTMLElement | null => {
  if (line.statedVerdict === null && line.statedEvidence === null) return null
  return h('div', { class: 'verdict', 'data-stated': '' },
    h('div', { class: 'verdict-head' },
      h('span', { class: 'muted' }, line.sourceKind === 'sow' ? 'Stated in the sheet' : 'Stated in the source'),
      line.statedVerdict === null ? null : h('span', { 'data-stated-verdict': '' }, line.statedVerdict)),
    line.statedEvidence === null ? null : h('p', { class: 'verdict-evidence', 'data-stated-evidence': '' }, line.statedEvidence))
}

// what research found: the verdict as a chip and the evidence it rests on under it, or nothing for a line no research has reached
export const verdictBlock = (line: { verdict: string | null, evidence: string | null }): HTMLElement | null => {
  if (line.verdict === null && line.evidence === null) return null
  return h('div', { class: 'verdict', 'data-verdict': line.verdict ?? '' },
    h('div', { class: 'verdict-head' },
      h('span', { class: 'muted' }, 'Found by research'),
      line.verdict === null ? null : h('span', { class: `chip chip-small tone-${verdictTone(line.verdict)}`, 'data-verdict-chip': '' }, line.verdict)),
    line.evidence === null ? null : h('p', { class: 'verdict-evidence', 'data-evidence': '' }, line.evidence))
}

export const startResearch = (token: string): Promise<Answer<ResearchRun>> =>
  call<ResearchRun>('/api/research/runs', { method: 'POST', cache: 'no-store', headers: { [tokenHeader]: token } })

export type ResearchPanelState = { busy: boolean, error: string | null }

const days = (names: readonly string[]): string => names.map((name) => name.charAt(0).toUpperCase() + name.slice(1)).join(', ')

// what the schedule is: off with how to turn it on, or its days and hours and when it next starts
const scheduleText = (view: ResearchView, nowMs: number): string => {
  const settings = view.settings
  if (settings === null) return 'Not scheduled: research in config.json sets its days and hours.'
  const hours = `${days(settings.hours.days)}, ${formatWallClock(settings.hours.from)} to ${formatWallClock(settings.hours.to)}`
  if (!settings.enabled) return `The schedule is off (${hours}).`
  return `Runs once a day on ${hours}${view.next === null ? '.' : `; next ${Date.parse(view.next) <= nowMs ? 'now' : formatDayClock(view.next, nowMs)}.`}`
}

// the latest run in words: running, or how it ended and what it posted
export const runText = (run: ResearchRun, nowMs: number): string => {
  const who = run.origin === 'auto' ? 'scheduled' : `started by ${run.actor ?? 'hand'}`
  if (run.status === 'running') return `Run ${run.id} (${who}) is looking into ${plural(run.lines ?? 0, 'open line', 'open lines')}, started ${formatAge(run.startedAt, nowMs)} ago.`
  const when = formatAge(run.finishedAt ?? run.startedAt, nowMs)
  if (run.status === 'failed') return `Run ${run.id} (${who}) failed ${when} ago: ${run.note ?? 'no reason was recorded'}.`
  if (run.batch === null) return `Run ${run.id} (${who}) ended ${when} ago: ${run.summary ?? 'nothing to research'}`
  const left = run.left !== null && run.left > 0 ? `, ${run.left} left for the next run` : ''
  return `Run ${run.id} (${who}) ended ${when} ago: ${plural(run.verdicts ?? 0, 'verdict', 'verdicts')} posted as batch ${run.batch}${left}.`
}

// the Inbox's Research panel: the schedule, the latest run, why a start would be refused, and Run research now
export const researchPanel = (view: ResearchView | null, state: ResearchPanelState, nowMs: number): HTMLElement => {
  const latest = view?.runs[0] ?? null
  const blocked = view?.blocked ?? null
  return h('section', { class: 'research-panel card', 'aria-label': 'Research', 'data-research': '' },
    h('div', { class: 'research-head' },
      h('h2', { class: 'work-heading' }, 'Research'),
      h('button', { type: 'button', class: 'button button-small', 'data-research-start': '', disabled: view === null || state.busy || blocked !== null, title: blocked }, state.busy ? 'Starting…' : 'Run research now')),
    view === null ? h('p', { class: 'muted' }, 'The research run could not be read.') : [
      h('p', { class: 'muted', 'data-research-schedule': '' }, scheduleText(view, nowMs)),
      latest === null ? h('p', { class: 'muted' }, 'No research run yet.') : h('p', { 'data-research-run': String(latest.id) }, runText(latest, nowMs)),
      blocked === null || view.running !== null ? null : h('p', { class: 'muted', 'data-research-blocked': '' }, `A run cannot start now: ${blocked}.`),
    ],
    state.error === null ? null : h('p', { class: 'field-error', role: 'alert', 'data-research-error': '' }, state.error))
}
