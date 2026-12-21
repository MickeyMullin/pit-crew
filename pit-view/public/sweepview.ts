// public/sweepview.ts
// the Dependabot sweep's words and shapes, as pure functions of the sweeps the view carries: the bot group header's control, the confirmation, the group-level sweep drawer, the broom link on a PR's row, the link in that PR's own drawer, and the post button on a PR's card with its confirmation. Sweeps are their own concept (section 8 of DESIGN.md, Sweeps), so nothing here reads a row's Agent cell, and the post button's offers come with the sweeps (section 10, Posting); sweepdrawer.ts turns the models into elements. Nothing here reads the DOM or the clock: every time is passed in
import type { SweepRow, SweepStart, SweepView, SweepsView } from '../src/sweeps.ts'
import { runnerLabels, sentence, tokenHeader } from './agent.ts'
import type { DoneTone, PostAllow, PostForm, RunRequest, SweepOffer } from './agent.ts'
import type { RunRunner } from '../src/config.ts'
import { ciWords, keyWarningLines, noteText, formatCost, newestNote, pickChoices, pickModel, postedWords, reportName, stepModels, stepsName, storedButtonText } from './drawerview.ts'
import type { PickChoice, StepModel } from './drawerview.ts'
import { formatClock, formatDay, formatDuration, formatSince, shortSha } from './format.ts'

export type { SweepRow, SweepStart, SweepView, SweepsView }

export type Tone = DoneTone | 'blue'

// the requests carry the per-start token, like a run's. A start also names the repository and the viewer the confirmation showed, so the server refuses it when either is no longer the one in effect
// a model is named only when the confirmation's picker names one
export const sweepStartRequest = (runner: RunRunner, repo: string, viewer: string, token: string, model?: string): RunRequest => ({
  url: '/api/sweeps',
  init: {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [tokenHeader]: token },
    body: JSON.stringify({ runner, ...(model === undefined ? {} : { model }), repo, viewer }),
  },
})

export const sweepStopRequest = (id: number, token: string): RunRequest => ({
  url: `/api/sweeps/${id}/stop`,
  init: { method: 'POST', headers: { [tokenHeader]: token } },
})

// the color of a sweep's outcome follows what the owner does next; the words carry the meaning. A sweep with nothing to sweep is done, never a failure, so it is gray rather than red
export const sweepTone = (sweep: Pick<SweepView, 'status' | 'result'>): Tone => {
  if (sweep.status === 'running' || sweep.status === 'queued') return 'blue'
  if (sweep.status === 'failed') return 'red'
  if (sweep.status === 'needsInput') return 'amber'
  if (sweep.status === 'stopped') return 'gray'
  const counts = sweep.result?.counts
  if (counts === undefined || counts === null || counts.swept === 0) return 'gray'
  return counts.failed > 0 ? 'amber' : 'green'
}

// when a sweep happened, for names and tooltips: "Mon Oct 26 5:53 PM"
export const sweepWhen = (sweep: Pick<SweepView, 'startedAt' | 'finishedAt'>, timeZone?: string): string => {
  const at = sweep.finishedAt ?? sweep.startedAt
  return `${formatDay(at, timeZone)} ${formatClock(at, false, timeZone)}`
}

// the bot group header's two controls: Run sweep and the current or latest sweep's state, which opens the drawer. The group's own collapse button is not part of this. The status keeps what moves with the clock (the running timer and the finish age) out of its label, so the button is not rebuilt under the pointer while the sweep's state holds: the page sets those in place
export type SweepHeaderModel = {
  start: { label: string, name: string, disabled: boolean, reason: string | null }
  status: null | {
    sweepId: number
    // "Sweep: Done · 2 swept", "Sweep" while it runs
    label: string
    tone: Tone
    running: boolean
    // waiting in the review queue: it reads "queued 4m", with no step or finish age
    queued: boolean
    startedAt: string
    lastStepAt: string | null
    finishedAt: string | null
    // label with the moving part, as the sweep reads right now
    text: string
    name: string
    tip: string | null
  }
}

export const sweepHeaderModel = (sweeps: SweepsView, nowMs: number, timeZone?: string): SweepHeaderModel => {
  const { start } = sweeps
  const latest = sweeps.items[0]
  let status: SweepHeaderModel['status'] = null
  if (latest !== undefined) {
    const running = latest.status === 'running'
    const queued = latest.status === 'queued'
    const label = running || queued ? 'Sweep' : `Sweep: ${latest.text ?? 'Done'}`
    status = {
      sweepId: latest.id,
      label,
      tone: sweepTone(latest),
      running,
      queued,
      startedAt: latest.startedAt,
      lastStepAt: latest.lastStepAt,
      finishedAt: latest.finishedAt,
      text: queued ? `${label} queued ${formatDuration(latest.startedAt, nowMs)}` : running ? `${label} ${runningText(latest, nowMs)}` : `${label}${latest.finishedAt === null ? '' : ` · ${formatSince(latest.finishedAt, nowMs)}`}`,
      name: queued ? 'Open the queued Dependabot sweep' : running ? 'Open the running Dependabot sweep' : `Open the Dependabot sweep of ${sweepWhen(latest, timeZone)}: ${latest.text ?? 'done'}`,
      tip: latest.status === 'needsInput' ? latest.question : latest.status === 'failed' ? noteText(latest.note) : null,
    }
  }
  return {
    // the words come from the server, which reads the launcher's one answer; the page re-derives no part of the rule
    start: { label: start.button, name: start.name, disabled: start.unavailable !== null, reason: start.unavailable },
    status,
  }
}

// "running 3m · last step 20s ago" or "running 12s · starting" before the first step
const runningText = (sweep: Pick<SweepView, 'startedAt' | 'lastStepAt'>, nowMs: number): string => {
  const running = `running ${formatDuration(sweep.startedAt, nowMs)}`
  return sweep.lastStepAt === null ? `${running} · starting` : `${running} · last step ${formatSince(sweep.lastStepAt, nowMs)}`
}

export const sweepRunningText = runningText

// the confirmation before a sweep starts: that it covers the repository, that it runs serially, and that the reviewers post
export type SweepConfirmModel = {
  heading: string
  repo: string
  viewer: string
  command: string
  serial: string
  effect: string
  runners: { name: RunRunner, label: string }[]
  runner: RunRunner
  runnerLabel: string
  // the model the chosen runner will start with, where it comes from, and why the sweep slot is not used when it names nothing usable
  model: string
  modelNotice: string | null
  // the model picker, as a review start's, and the value it shows (empty for no pick)
  picks: PickChoice[]
  pick: string
  // why Start is off for the runner chosen: Claude's sweep command is not installed (src/commands.ts); null otherwise
  refusal: string | null
  confirm: string
  busy: string
}

export const defaultSweepRunner = (start: Pick<SweepStart, 'runners'>, configured: RunRunner): RunRunner =>
  start.runners.includes(configured) ? configured : start.runners[0] ?? 'claude'

// the command as the runner receives it (Pit View adds --emit-json): a slash for Claude, Hermes, and agy, a dollar sign for Codex. A model picked for this sweep sets its runner, and its command and post line are the server's for that runner
// what a sweep's confirmation shows and its Start sends, settled as a review's start is (settledStart): a pick no longer offered, or now disabled, is dropped, with a runner only it gave that has no model of its own
export const settledSweepStart = (start: Pick<SweepStart, 'choice'>, runner: RunRunner, model?: string): { runner: RunRunner, model?: string } => {
  const pick = model === undefined ? undefined : start.choice.picks.find((candidate) => candidate.id === model && candidate.disabled === null)
  if (pick !== undefined) return { runner: pick.runner, model: pick.id }
  return { runner: model === undefined ? runner : pickModel(start, runner, '').runner }
}

export const sweepConfirmModel = (start: SweepStart, runner: RunRunner, model?: string): SweepConfirmModel => {
  const settled = settledSweepStart(start, runner, model)
  const pick = settled.model === undefined ? undefined : start.choice.picks.find((candidate) => candidate.id === settled.model)
  const chosen = settled.runner
  const run = start.choice.byRunner[chosen]
  const runners = start.runners.includes(chosen) ? start.runners : [...start.runners, chosen]
  return {
    heading: start.heading,
    repo: start.repo,
    viewer: start.viewer,
    command: `${chosen === 'codex' ? '$' : '/'}${[start.command.split(' ')[0], ...(run?.args ?? start.command.split(' ').slice(1))].join(' ')}`,
    serial: start.serial,
    effect: start.posts,
    runners: runners.map((name) => ({ name, label: runnerLabels[name] })),
    runner: chosen,
    runnerLabel: runnerLabels[chosen],
    model: pick?.text ?? run?.text ?? (chosen === 'hermes' || chosen === 'agy' ? runnerLabels[chosen] : start.models[chosen]),
    modelNotice: start.choice.notice,
    picks: pickChoices(start.choice, chosen),
    pick: pick?.id ?? '',
    refusal: chosen === 'claude' && start.commandMissing !== undefined ? sentence(start.commandMissing) : null,
    confirm: 'Start sweep',
    busy: 'Starting sweep…',
  }
}

// everything the confirmation displays, as one string: the confirmation is rebuilt whenever it changes, so a change of repository, viewer, effect text, command, availability, or the models offered never leaves the old text on screen. The runner, the picker's entries, and the model picked are in it, so a runner chosen or a pick rebuilds the confirmation, and the picker's first entry always names the runner's own model
export const sweepConfirmSignature = (start: SweepStart, runner: RunRunner, model?: string): string => {
  const shown = sweepConfirmModel(start, runner, model)
  return JSON.stringify([shown.heading, shown.repo, shown.viewer, shown.command, shown.serial, shown.effect, shown.runners.map((choice) => choice.name), shown.runner, start.models, start.choice, shown.picks, shown.pick, start.unavailable, shown.refusal])
}

export const sweepStopModel = (sweep: Pick<SweepView, 'repo' | 'runner' | 'status'>) => sweep.status === 'queued'
  ? {
      heading: `Remove the sweep of ${sweep.repo} from the queue?`,
      detail: `Dependabot sweep in ${runnerLabels[sweep.runner]}`,
      effect: 'It has not started, so nothing ran and nothing was posted. It stays in the list of sweeps as stopped.',
      confirm: 'Remove from queue',
      busy: 'Removing…',
    }
  : {
      heading: `Stop the sweep of ${sweep.repo}?`,
      detail: `Dependabot sweep in ${runnerLabels[sweep.runner]}`,
      effect: 'Stops the session and everything it started. Reviews it already posted stay on GitHub, and a throwaway worktree under ~/agents/worktrees may remain.',
      confirm: 'Stop sweep',
      busy: 'Stopping…',
    }

// ---- the drawer ----

export type CountModel = { key: 'swept' | 'fresh' | 'reused' | 'failed', label: string, value: number }

const countLabels: readonly [CountModel['key'], string][] = [['swept', 'Swept'], ['fresh', 'Fresh'], ['reused', 'Reused'], ['failed', 'Failed']]

const recommendations: Readonly<Record<string, { text: string, tone: Tone }>> = {
  approve: { text: 'Approve', tone: 'green' },
  fixBeforeMerge: { text: 'Fix before merge', tone: 'amber' },
  hold: { text: 'Hold', tone: 'amber' },
  doNotMerge: { text: 'Do not merge', tone: 'red' },
}

const ciStates: Readonly<Record<string, { text: string, tone: Tone }>> = {
  green: { text: 'CI green', tone: 'green' },
  failed: { text: 'CI failed', tone: 'red' },
  pending: { text: 'CI pending', tone: 'amber' },
  none: { text: 'No CI', tone: 'gray' },
}

const postForms: Readonly<Record<string, string>> = { approve: 'Approved', requestChanges: 'Requested changes', comment: 'Commented' }

const findingTones: Readonly<Record<string, Tone>> = { P0: 'red', P1: 'red', P2: 'amber', P3: 'gray' }

export type SweepRowModel = {
  number: number
  url: string
  title: string
  head: string
  bump: string
  recommendation: { text: string, tone: Tone } | null
  ci: { text: string, tone: Tone } | null
  // what the reviewer posted on GitHub, with the post's link; "Not posted" when it posted nothing
  posted: { text: string, url: string | null }
  reused: boolean
  escalation: string | null
  findings: { priority: string, summary: string, tone: Tone }[]
  // the report's file name when the report panel can open it and its path as written
  report: { name: string | null, path: string } | null
  notes: string
}

export const sweepRowModel = (row: SweepRow): SweepRowModel => ({
  number: row.number,
  url: row.url,
  title: row.title,
  head: row.headShort,
  bump: row.bump,
  recommendation: row.recommendation === null ? null : recommendations[row.recommendation] ?? null,
  ci: row.ci === null ? null : ciStates[row.ci] ?? null,
  posted: row.posted === null ? { text: row.postUnknown === true ? 'Post may have landed' : 'Not posted', url: null } : { text: postForms[row.posted.form] ?? row.posted.form, url: row.posted.url === '' ? null : row.posted.url },
  reused: row.reused,
  escalation: row.escalation,
  findings: row.findings.map((finding) => ({ priority: finding.priority, summary: finding.summary, tone: findingTones[finding.priority] ?? 'gray' })),
  // only a PR report's Markdown file name opens in the report panel (GET /api/reports/<name>)
  report: row.report === null ? null : { name: openableReport(row.report), path: row.report },
  notes: row.notes,
})

// the server serves PR-<n>*.md, FIX-<n>.md, and no other file, so anything else is shown as a path
const openableReport = (path: string): string | null => {
  const name = reportName(path)
  return name !== null && /^(PR-\d+[A-Za-z0-9._-]*|FIX-\d+)\.md$/.test(name) ? name : null
}

export type MergeStepModel = { index: number, action: string, prs: number[] }

export type SweepResultModel = {
  text: string
  tone: Tone
  finishedAt: string | null
  runnerLabel: string
  cost: string | null
  note: string | null
  // the sweep's warnings about Pit View's OpenRouter key, each a sentence; a warning the note already is shows here alone
  keyWarnings: string[]
  // a sweep with nothing to sweep: done, every count zero, no rows, and no summary
  empty: boolean
  // null when the result has none (no result or a failed or waiting sweep that stopped before it had them): no counts are shown, never zeros
  counts: CountModel[] | null
  // the question of a waiting sweep, which its own card shows
  question: string | null
  rows: SweepRowModel[]
  order: MergeStepModel[]
  // the Markdown summary's path as written, for the owner to copy; null when there is none
  summaryPath: string | null
}

export const sweepResultModel = (sweep: SweepView): SweepResultModel => {
  const result = sweep.result
  const counts = result?.counts ?? null
  return {
    text: sweep.text ?? 'Done',
    tone: sweepTone(sweep),
    finishedAt: sweep.finishedAt,
    runnerLabel: runnerLabels[sweep.runner],
    cost: formatCost(sweep.costUsd),
    note: (sweep.keyWarnings ?? []).some((warning) => warning.text === sweep.note) ? null : noteText(sweep.note),
    keyWarnings: keyWarningLines(sweep.keyWarnings),
    empty: sweep.status === 'done' && (counts?.swept ?? 0) === 0 && (result?.rows.length ?? 0) === 0,
    counts: counts === null ? null : countLabels.map(([key, label]) => ({ key, label, value: counts[key] })),
    question: sweep.question,
    rows: (result?.rows ?? []).map(sweepRowModel),
    order: (result?.mergeOrder ?? []).map((step, index) => ({ index: index + 1, action: step.action, prs: step.prs })),
    summaryPath: result?.summary ?? null,
  }
}

export type SweepRunningModel = { runnerLabel: string, steps: StepModel[], stepsName: string, note: { label: string, note: string } | null, keyWarnings: string[] }

export const sweepRunningModel = (sweep: SweepView): SweepRunningModel => {
  const steps = stepModels(sweep.steps, sweep.command)
  return { runnerLabel: runnerLabels[sweep.runner], steps, stepsName: stepsName(steps), note: newestNote(sweep.steps, sweep.command), keyWarnings: keyWarningLines(sweep.keyWarnings) }
}

// a sweep waiting for a slot under the cap: what waits and why, with no steps or timer, since nothing runs yet
export const sweepQueuedModel = (sweep: Pick<SweepView, 'runner'>): { runnerLabel: string, note: string } => ({
  runnerLabel: runnerLabels[sweep.runner],
  note: 'Waiting for a review slot: it starts by itself when an earlier review or sweep ends, in the order it was queued.',
})

export const sweepWaitingModel = (sweep: SweepView): { question: string, resume: string | null } => ({
  question: sweep.question ?? 'The sweep stopped to ask a question but did not record it. Open its session to see it.',
  resume: sweep.resume,
})

export type SweepCard = 'queued' | 'running' | 'waiting' | 'result'

// a settled sweep shows the whole result it carries, whatever its status: counts, rows, merge order, and summary. A waiting sweep shows its question first and the result it has so far below it
export const sweepHasResult = (sweep: Pick<SweepView, 'result'>): boolean => {
  const result = sweep.result
  return result !== null && (result.counts !== null || result.rows.length > 0 || result.mergeOrder.length > 0 || result.summary !== null)
}

export const sweepCards = (sweep: Pick<SweepView, 'status' | 'result'>): SweepCard[] => {
  if (sweep.status === 'queued') return ['queued']
  if (sweep.status === 'running') return ['running']
  if (sweep.status === 'needsInput') return sweepHasResult(sweep) ? ['waiting', 'result'] : ['waiting']
  return ['result']
}

// the earlier sweeps of the repository, newest first, for choosing which one the drawer shows
export type SweepListRow = { id: number, label: string, text: string, tone: Tone, startedAt: string, cost: string | null, selected: boolean }

export const sweepList = (items: readonly SweepView[], shownId: number | null): SweepListRow[] =>
  items.map((sweep) => ({
    id: sweep.id,
    label: `Sweep of ${sweepWhen(sweep)}`,
    text: sweep.text ?? (sweep.status === 'queued' ? 'Queued' : 'Running'),
    tone: sweepTone(sweep),
    startedAt: sweep.startedAt,
    cost: formatCost(sweep.costUsd),
    selected: sweep.id === shownId,
  }))

// what the drawer's list part is keyed on: every row but its start time (the age beside it is set in place as the clock moves), with the label that holds a formatted clock time, so a change of the time format preference redraws the list
export const sweepListSignature = (items: readonly SweepView[], shownId: number | null): string =>
  JSON.stringify(sweepList(items, shownId).map(({ startedAt: _startedAt, ...row }) => row))

// the sweep the drawer shows: the one asked for, otherwise the newest; null when there are none
export const shownSweep = (items: readonly SweepView[], id: number | null): SweepView | null =>
  (id === null ? undefined : items.find((sweep) => sweep.id === id)) ?? items[0] ?? null

// ---- the links from a PR to its sweep ----

// the sweep a PR belongs to, derived from the sweeps' rows and not stored: the newest settled sweep of the repository (done, failed, stopped, or waiting for an answer) whose rows name this PR at this head, whatever its outcome. A queued or running sweep never links, and a PR that moved on since belongs to none. The row's head is a full SHA and the PR row's a short one (or the same): either may prefix the other. A sweep that did not finish says how it ended in the link's names and in the drawer's sentence
export type SweepLink = { sweepId: number, number: number, when: string, name: string, tip: string, ending: string | null, text: string }

const linkedStatuses: ReadonlySet<SweepView['status']> = new Set(['done', 'failed', 'stopped', 'needsInput'])

// how a settled sweep that did not finish ended, as the end of "the Dependabot sweep of <date>, which ..."; null for a finished one
export const sweepEnding = (status: SweepView['status']): string | null =>
  status === 'failed' ? 'failed before it finished'
    : status === 'stopped' ? 'was stopped before it finished'
      : status === 'needsInput' ? 'is waiting for your answer and has not finished'
        : null

export const sweepLinkFor = (items: readonly SweepView[], number: number, headOid: string, timeZone?: string): SweepLink | null => {
  if (headOid === '') return null
  for (const sweep of [...items].sort((a, b) => b.id - a.id)) {
    if (!linkedStatuses.has(sweep.status) || sweep.result === null) continue
    const row = sweep.result.rows.find((candidate) => candidate.number === number)
    if (row === undefined || row.head === '') continue
    if (!row.head.startsWith(headOid) && !headOid.startsWith(row.head)) continue
    const when = sweepWhen(sweep, timeZone)
    const ending = sweepEnding(sweep.status)
    const which = ending === null ? '' : `, which ${ending}`
    return {
      sweepId: sweep.id,
      number,
      when,
      name: `Open #${number} in the Dependabot sweep of ${when}${which}`,
      tip: `Dependabot sweep of ${when}${which}`,
      ending,
      text: ending === null
        ? `#${number} was reviewed in the Dependabot sweep of ${when}, which has its own report beside this one.`
        : `#${number} was reviewed in the Dependabot sweep of ${when}, which ${ending}. The sweep has its own report beside this one.`,
    }
  }
  return null
}

// one key per change of the newest sweep's status, announced once; never a timer tick
export const sweepAnnounceKey = (items: readonly SweepView[]): string => {
  const latest = items[0]
  return latest === undefined ? 'none' : `${latest.id}:${latest.status}`
}

export const sweepAnnouncement = (items: readonly SweepView[]): string | null => {
  const latest = items[0]
  if (latest === undefined) return null
  if (latest.status === 'queued') return `Dependabot sweep of ${latest.repo} queued`
  if (latest.status === 'running') return `Dependabot sweep of ${latest.repo} started`
  return `Dependabot sweep of ${latest.repo} finished: ${latest.text ?? 'Done'}`
}

export const sweepRefusal = (status: number, error: string | null): string =>
  status === 403 ? 'Reload the page to start a sweep: Pit View has restarted since this page loaded.'
    : status === 0 ? 'Pit View did not answer. Check that it is running, then try again.'
      : sentence(error ?? '') || `Pit View refused with status ${status}.`

export const sweepStopRefusal = (status: number, error: string | null): string =>
  status === 403 ? 'Reload the page to stop a sweep: Pit View has restarted since this page loaded.'
    : status === 0 ? 'Pit View did not answer. Check that it is running, then try again.'
      : sentence(error ?? '') || `Pit View refused with status ${status}.`

// ---- the post button on a PR's card (section 10 of DESIGN.md, Posting) ----

// what the confirmation showed, which the request carries back whole and the drawer drops when the server's offer no longer matches it, the CI state included
export type SweepPostAsk = { type: 'post', sweepId: number, number: number, repo: string, viewer: string, headSha: string, reviewedSha: string, form: PostForm, ci: SweepOffer['ci'] }

// one button per form the server offers, in its order, on the card of the PR the offer is for, and only while the sweep on show is the one the offer is from
export const sweepPostButtons = (offer: SweepOffer | null | undefined, sweepId: number, number: number): { form: PostForm, text: string }[] =>
  offer == null || offer.sweepId !== sweepId || offer.number !== number ? [] : offer.forms.map((form) => ({ form, text: storedButtonText[form] }))

export const sweepPostAskOf = (offer: SweepOffer, form: PostForm): SweepPostAsk =>
  ({ type: 'post', sweepId: offer.sweepId, number: offer.number, repo: offer.repo, viewer: offer.viewer, headSha: offer.headSha, reviewedSha: offer.reviewedSha, form, ci: offer.ci })

export const sweepPostHolds = (ask: SweepPostAsk, offer: SweepOffer | null | undefined): boolean =>
  offer != null && offer.sweepId === ask.sweepId && offer.number === ask.number && offer.forms.includes(ask.form) && offer.headSha === ask.headSha && offer.reviewedSha === ask.reviewedSha &&
  offer.repo === ask.repo && offer.viewer === ask.viewer && offer.ci === ask.ci

// the confirmation: the form and the report, the login it posts as, the CI state read when the button was clicked, and, when the head has moved, the plain sentence naming both heads. A moved head offers Post anyway; the sweep drawer starts no review, so there is no third button
export type SweepPostModel = {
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
}

export const sweepPostModel = (title: string, offer: SweepOffer, ask: SweepPostAsk): SweepPostModel | null => {
  if (!sweepPostHolds(ask, offer)) return null
  const words = postedWords[ask.form] ?? ask.form
  const moved = offer.reviewedSha !== offer.headSha
  return {
    heading: `Post the stored report on #${offer.number} as ${words}?`,
    title,
    report: offer.report,
    command: offer.commands[ask.form] ?? '',
    effect: `Posts the saved report ${offer.reportPath} to #${offer.number} as ${words}, under your account (@${offer.viewer}), once. Pit View cannot undo it.`,
    ci: `CI now: ${ciWords[ask.ci]}`,
    headMoved: moved ? `New commits since this review: reviewed ${shortSha(offer.reviewedSha)}, now ${shortSha(offer.headSha)}. Post this report as @${offer.viewer} anyway?` : null,
    bound: `For the head ${shortSha(offer.headSha)} in ${offer.repo}, as ${offer.viewer}, the report from sweep ${offer.sweepId} reviewing ${shortSha(offer.reviewedSha)}.`,
    confirm: moved ? 'Post anyway' : 'Post',
    busy: 'Posting…',
  }
}

export const sweepPostRequest = (ask: SweepPostAsk, token: string, allow: PostAllow | null): RunRequest => ({
  url: `/api/sweeps/${ask.sweepId}/post`,
  init: {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [tokenHeader]: token },
    body: JSON.stringify({ repo: ask.repo, viewer: ask.viewer, number: ask.number, headSha: ask.headSha, reviewedSha: ask.reviewedSha, form: ask.form, ...(allow === null ? {} : { allow }) }),
  },
})
