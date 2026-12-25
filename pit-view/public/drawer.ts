// public/drawer.ts
// the Agent drawer: a non-modal panel on the right for one open PR. It starts runs behind an inline
// confirmation, shows the running, waiting and finished cards, the PR's earlier runs and the
// reports (stored, on disk, and on GitHub), and reads the live row from the page's feed on every draw, so a patch updates
// it in place. drawerview.ts says what every part reads; this file makes the elements, keeps the
// confirmation's state, and moves focus
// Opened from a line of the auto-review log it shows the run that line names, or a note in the card's place while that run is loading, could not be read, or is no longer listed, and a back button to the line left of its heading (DESIGN.md section 8, Drawer; the sweep drawer's is the same button, drawerback.ts)
import type { ClosedRow, LastReadings, OpenRow } from '../src/derive.ts'
import type { ReportEntry } from '../src/reportlist.ts'
import type { RouterView } from '../src/router.ts'
import { actionBound, actionDoneText, actionOffers, actionRefusalText, actionRequest, closeAsk, p3Ask } from './actionsview.ts'
import type { ActionConfirmModel, ActionKind, P3Model, PersonChoice } from './actionsview.ts'
import { clearMarkRequest, postAllowOf, postRequest, refusalText, rereadRequest, retryRequest, sentence, startRequest, stopRequest } from './agent.ts'
import { answeredContext, contextFor, contextFresh, contextLine, followsContext, isWaiting, providerDetail, providerPicks, stopWaitRequest, waitNotice, withContexts, withProvider } from './contextview.ts'
import type { ProviderPick } from './contextview.ts'
import type { ContextAnswer, ContextState } from './contextview.ts'
import type { AgentCell, FixPromptAsk, PostForm, RunView, StartKind } from './agent.ts'
import { copyText, tickTimers, timerLine } from './agentcell.ts'
import { copyPromptButton, copyTextButton, listText } from './copyreport.ts'
import { drawerBackButton } from './drawerback.ts'
import { h, newTab, setText, svg, sync } from './dom.ts'
import type { Keyed, Part } from './dom.ts'
import {
  runnerBlocked, secondaryBlocked, askedRun, cellOfRun, closedDrawerRow, commentsCheckOn, confirmHolds, specialInstructionsSent, standingInstructionsSent, defaultRunner, drawerModel, focusKeySelector, goneRow, goneText, loadErrorText, mayMoveFocus, optionOf, pickModel, primaryRunnerPick, refetchKeys, reportListKey, secondaryPick, settledSecondary, settledStart,
  followedCell, followedOf, followedRun, followSuperseded, nextKey, refetchReviewKey, rereadBound, resumeReadyText, returnSelector, reviewCovers,
} from './drawerview.ts'
import type { PostAllow } from './agent.ts'
import type { RunRunner } from '../src/config.ts'
import type { AskedRun, ClosedModel, Confirm, DrawerModel, ExtraLine, Followed, LastState, Loadable, ModelsLine, NextAction, Opener, RecordView, RelevancyModel, ReviewerPicker, RetryOffer, StartConfirmModel, StopModel, StoredAskModel, StoredButtonsModel } from './drawerview.ts'
import { formatSince } from './format.ts'
import { handoffRows, writeAnswerText, writeHandoffRequest, writeModel } from './handoffview.ts'
import type { HandoffList } from './handoffview.ts'
import { chip, entryAge, entryControl, postedPart, reviewersPart, sourceIcon } from './reportentries.ts'
import type { OpenReport } from './reportentries.ts'
import type { ReportPanel } from './reportpanel.ts'
import { createP3Dialog } from './promptdialog.ts'
import { createRouterCards } from './routercards.ts'
import { richText } from './richtext.ts'
import { getJson, sendRun } from './runapi.ts'
import { safeHref } from './safeurl.ts'
import { owningLine, sessionsOfPrRoute } from './sessionline.ts'
import type { SessionListing } from '../src/sessionlines.ts'
import { keepFocusClear, trackBarHeight } from './sticky.ts'
import { editedFrom, slideOutsOf } from './slideout.ts'
import type { SweepLink } from './sweepview.ts'

export type DrawerOptions = {
  root: HTMLElement
  // the token this page was served with, from <meta name="pit-view-token">
  token: string
  nowMs: () => number
  // the live row by number, from the page's feed; undefined once the PR has left the open tables
  rowOf: (number: number) => OpenRow | undefined
  // the Closed row by number, from either range of the page's feed; undefined when neither has it. Without it nothing opens on a Closed row
  closedOf?: (number: number) => ClosedRow | undefined
  // the repository the page shows now, from the page's feed; empty before the first view
  repo: () => string
  // the viewer's login the page shows now, from the page's feed; empty before the first view
  viewer: () => string
  // the page's polite live region
  say: (text: string) => void
  reports: ReportPanel
  // the Dependabot sweep this PR is in at its current head, read from the sweeps' rows; null for a PR in none, which shows no link
  sweepLink: (number: number) => SweepLink | null
  // opens the sweep drawer on that sweep, at this PR's card, over this drawer
  openSweep: (link: SweepLink) => void
  // the fix router as the page shows it, whose records for this PR are cards in Next Action; without it there are none
  router?: () => RouterView | null
  // a part of the page's own at the top of the drawer for this PR, such as the Sessions tab's switcher between a session's PRs; rebuilt only when sig changes
  switcher?: (number: number) => { sig: string, build: () => HTMLElement } | null
  // the drawer has closed, by any way
  closed?: () => void
}

export type Drawer = {
  // ask, when given, opens that start's confirmation at once (the banner's Fix session), if the
  // PR offers it and it can run now; otherwise the drawer opens as usual and says why. 'merge' (the Agent cell's Merge button) asks the Squash and merge confirmation the same way, when the row offers it
  // show, when given, opens a PR that is no longer open, under the title given, and, with a runId, the card of that run, whether or not it is the PR's newest (the auto-review log's run links). With back, the drawer shows a back button left of its heading, a link to that anchor in the log, which closes the drawer and calls go; a drawer opened any other way has none
  open: (number: number, opener: Opener, ask?: StartKind | 'merge', show?: { runId?: number, title: string | null, back?: { anchor: string, go: () => void } }) => void
  close: () => void
  // after every draw: take the live row, refetch what changed, bring the elements up to date
  update: () => void
  isOpen: () => boolean
  number: () => number | null
  // what it shows: an open PR, a PR that left the open tables while the drawer was on it or that the log named, or the read-only form of a Closed row; null when it is closed
  form: () => 'open' | 'gone' | 'closed' | null
  // whether a request of this drawer's is on its way
  busy: () => boolean
  // whether a confirmation or a dialog is open in it
  asking: () => boolean
  // focus the control with this data-focus-key, or the heading when it is gone; without force
  // only while focus is inside the drawer or on nothing, so a page's field in use keeps it
  focusKey: (key: string | null, force?: boolean) => void
}

// what a box of a confirmation holds: a review's special instructions, or Close PR's comment
type KeptKind = 'special' | 'comment'
// offered is what the box opened with, so an edit is told from it
type Kept = { offered: string, text: string, why: string }
const keptWords: Readonly<Record<KeptKind, { heading: string, label: string, name: string, key: string }>> = {
  special: { heading: 'Special instructions kept', label: 'Special instructions', name: 'special instructions', key: 'confirm-extra' },
  comment: { heading: 'Closing comment kept', label: 'Closing comment', name: 'closing comment', key: 'confirm-close-comment' },
}

// why Escape or a press outside left a confirmation open
const keptText = 'Not closed: the text you typed has not been sent. Cancel discards it.'

const ageSpan = (iso: string, prefix: string, nowMs: number): HTMLSpanElement =>
  h('span', { class: 'drawer-age', 'data-age': iso, 'data-age-prefix': prefix }, `${prefix}${formatSince(iso, nowMs)}`)

const refreshAges = (root: ParentNode, nowMs: number): void => {
  for (const element of root.querySelectorAll<HTMLElement>('[data-age]')) {
    setText(element, `${element.dataset.agePrefix ?? ''}${formatSince(element.dataset.age ?? '', nowMs)}`)
  }
}

// a small tag: a verdict, a run's outcome, Tandem
const tag = (text: string, tone: string): HTMLSpanElement => h('span', { class: `chip chip-small tone-${tone}` }, text)

const section = (id: string, title: string, ...children: (Node | string | null | false)[]): HTMLElement =>
  h('section', { class: 'drawer-section', 'aria-labelledby': `drawer-${id}` },
    h('h3', { id: `drawer-${id}`, class: 'drawer-section-title' }, title),
    ...children)

const facts = (rows: [string, Node | string][]): HTMLDListElement =>
  h('dl', { class: 'confirm-facts' }, rows.flatMap(([term, value]) => [h('dt', {}, term), h('dd', {}, value)]))

export const createDrawer = (options: DrawerOptions): Drawer => {
  const { root } = options
  // the P3 prompt dialog, inside the drawer's element so a press in it is the drawer's own
  const p3Dialog = createP3Dialog(root, options.say)

  let number: number | null = null
  let last: OpenRow | null = null
  let runs: Loadable<RunView> = { state: 'loading' }
  // the run the auto-review log asked to see, or null for the PR's newest
  let shown: number | null = null
  // the log line this drawer was opened from, when it was: where its back button leads and what it does
  let back: { anchor: string, go: () => void } | null = null
  let reports: Loadable<ReportEntry> = { state: 'loading' }
  // the PR's handoffs and what Write handoff would do (section 14 of DESIGN.md, Handoffs); read with the reports, and again every 5 seconds while a fork writes one
  let handoffs: { state: 'loading' } | { state: 'error', message: string } | { state: 'ready', list: HandoffList } = { state: 'loading' }
  let handoffsRequest = 0
  let handoffPoll: ReturnType<typeof setTimeout> | undefined
  // what the context rule says of the PR (section 14 of DESIGN.md, The context rule)
  let context: ContextState = { state: 'loading' }
  let contextRequest = 0
  let contextPoll: ReturnType<typeof setTimeout> | undefined
  let stoppingWait = false
  let waitError = ''
  let handoffBusy = false
  let handoffNote = ''
  // the PR's owning session, the newest linked to it (section 14 of DESIGN.md, The Sessions tab and session lines); read with the reports
  let owner: { state: 'loading' } | { state: 'ready', session: SessionListing | null } = { state: 'loading' }
  let ownerRequest = 0
  // the Closed row the read-only form shows, kept after the row leaves the Closed ranges, and what the cache last held of that PR
  let closed: ClosedRow | null = null
  let held: LastState = { state: 'loading' }
  let confirm: Confirm | null = null
  // a start or stop request is on its way
  let busy = false
  // the hit set and report hash the last refusal over the scan showed, bound to the confirmation that was refused: only a click on that same confirmation (the same object, so never one opened later, even for the same PR) sends it back, and a refusal that is not over the scan, or a hit set the refusal's words do not all name, leaves nothing
  let postAllow: { confirmation: Confirm, allow: PostAllow } | null = null
  const allowed = (): { allow?: PostAllow } => postAllow !== null && postAllow.confirmation === confirm ? { allow: postAllow.allow } : {}
  const keepAllow = (asked: Confirm, answer: { status: number, error: string | null, body?: unknown }): void => {
    const allow = answer.status === 422 ? postAllowOf(answer.body, answer.error) : null
    postAllow = allow === null ? null : { confirmation: asked, allow }
  }
  let error = ''
  // the people used for the current confirmation; review requests refresh this list every time they are asked because Settings can change while the drawer is open
  let people: PersonChoice[] | null = null
  // what the last direct action did, shown under the buttons until the next ask or another PR
  let actionNote = ''
  // a direct action that could not even be asked (the people could not be read)
  let actionFail = ''
  // the closing comment as its box opened, so an edit of it is told from the check's own words
  let commentWas = ''
  // text the owner typed in a confirmation that a live update then ended, with why: it stays in the drawer, where nothing can send it, until the same box is asked for again, which takes it, or its Cancel
  const kept = new Map<KeptKind, Kept>()
  // Escape, a press outside, or a control of the page was just held by that text
  let keptSaid = false
  // the block of kept text is still to be brought into view
  let keptScroll = false
  // the control to give focus back to when a confirmation is canceled
  let confirmFrom: string | null = null
  // a stop was accepted and the run has not settled yet; and whether to show the session then
  let stopping: number | null = null
  let openAfterStop = false
  let seen = { runs: '', reports: '', list: '', gone: false }
  // while a PR that left the open tables still has a run going, its runs are read again on this timer
  let poll: ReturnType<typeof setTimeout> | undefined
  let goneRunning = false
  let runsRequest = 0
  let reportsRequest = 0
  // the stack review from another PR this drawer follows by its id, the runs of that PR it is read from, and what of the page's rows they were last read for
  let followed: Followed | null = null
  let review: Loadable<RunView> = { state: 'loading' }
  let reviewSeen = ''
  let reviewRequest = 0
  let reviewPoll: ReturnType<typeof setTimeout> | undefined
  // the followed review was last read still covering its layers, so its end is worth reading the reports for
  let reviewGoing = false
  let lastRequest = 0

  const heading = h('h2', { id: 'drawer-heading', class: 'drawer-heading', tabindex: '-1' })
  const headingLabel = document.createTextNode('Agent for ')
  const headingLink = h('a', { ...newTab, href: '#', class: 'pr-link' })
  heading.append(headingLabel, headingLink)
  const titleLine = h('p', { class: 'drawer-pr-title' })
  const authorLine = h('p', { class: 'drawer-pr-sub' })
  const refsLine = h('p', { class: 'drawer-pr-sub mono' })
  const closeButton = h('button', { type: 'button', class: 'icon-button drawer-close', 'aria-label': 'Close agent drawer', title: 'Close agent drawer' },
    svg([['path', { d: 'M6 6l12 12' }], ['path', { d: 'M18 6L6 18' }]], { size: 14, stroke: '2.4' }))
  const body = h('div', { class: 'drawer-body' })
  const head = h('div', { class: 'drawer-head' },
    h('div', { class: 'drawer-titles' }, heading, titleLine, authorLine, refsLine),
    closeButton)
  root.replaceChildren(head, body)
  // the back button left of the heading, shown only while the drawer was opened from a log line: it closes the drawer and shows the log there
  const backButton = drawerBackButton(head, () => {
    const target = back
    if (target === null) return
    close()
    target.go()
  })

  const byKey = (key: string): HTMLElement | null => root.querySelector<HTMLElement>(focusKeySelector(key))

  // focus is only moved when it cannot pull the owner out of something: inside the drawer, on the
  // body, or already where it is going
  const focusIsFree = (): boolean => {
    const active = document.activeElement
    return mayMoveFocus({ insideDrawer: active !== null && root.contains(active), onBody: active === null || active === document.body })
  }

  const focusKey = (key: string | null, force = false): void => {
    if (!force && !focusIsFree()) return
    const target = key === null ? null : document.querySelector<HTMLElement>(focusKeySelector(key))
    ;(target ?? heading).focus({ preventScroll: true })
  }

  // ---- the confirmation, built once per ask and painted from the state ----

  const errorLine = (): HTMLParagraphElement => h('p', { id: 'drawer-error', class: 'confirm-error', role: 'alert' })

  // place 'top' is a start confirmation's row, first in it and left-aligned; every other confirmation keeps its row last
  const confirmActions = (goText: string, tone: 'primary' | 'danger' | 'caution', onGo: () => void, fresh: { text: string, disabled: boolean, reason: string | null } | null = null, jump: { text: string, onGo: () => void } | null = null, place: 'top' | 'bottom' = 'bottom'): HTMLElement => {
    const cancel = h('button', { type: 'button', class: 'button', 'data-focus-key': 'confirm-cancel' }, 'Cancel')
    const go = h('button', { type: 'button', class: `button button-${tone}`, 'data-focus-key': 'confirm-go', 'aria-describedby': 'drawer-error' }, goText)
    cancel.addEventListener('click', () => {
      if (!busy) cancelConfirm()
    })
    go.addEventListener('click', () => {
      if (!busy) onGo()
    })
    // a moved head's third button, after the two, that starts a review instead of posting
    // a start that cannot run says why, on the button and in a line under the buttons, as the drawer's own start buttons do
    const why = fresh?.disabled === true ? fresh.reason : null
    const third = fresh === null ? null : h('button', { type: 'button', class: 'button', disabled: fresh.disabled, title: why, 'aria-describedby': why === null ? null : 'drawer-fresh-reason', 'data-focus-key': 'confirm-fresh' }, fresh.text)
    third?.addEventListener('click', () => askFreshReview())
    // a start that would wait offers its second start after Start, so Cancel stays first and Start second
    const jumpGo = jump === null ? null : h('button', { type: 'button', class: 'button', 'data-focus-key': 'confirm-jump', 'aria-describedby': 'drawer-confirm-jump drawer-error' }, jump.text)
    jumpGo?.addEventListener('click', () => {
      if (!busy) jump?.onGo()
    })
    const actions = h('div', { class: place === 'top' ? 'confirm-actions confirm-actions-top' : 'confirm-actions' }, cancel, go, third, jumpGo)
    return why === null ? actions : h('div', {}, actions, h('p', { id: 'drawer-fresh-reason', class: 'drawer-reason' }, why))
  }

  // the Self-review's box: a choice for this one start, kept in the confirmation as the runner is
  const commentsBox = (check: NonNullable<StartConfirmModel['commentsCheck']>): HTMLElement => {
    const input = h('input', { type: 'checkbox', name: 'drawer-comments', 'data-focus-key': 'confirm-comments', 'aria-describedby': 'drawer-comments-detail', checked: check.checked })
    input.addEventListener('change', () => {
      if (confirm?.type !== 'start') return
      confirm = { ...confirm, checkComments: input.checked }
      paintConfirm()
    })
    return h('span', {},
      h('label', { class: 'confirm-runner' }, input, check.label),
      h('span', { id: 'drawer-comments-detail', class: 'muted confirm-detail' }, check.detail))
  }

  // a start that would resume an earlier session: the line that names the session and the run, and the box that starts it fresh instead, a choice for this one start that is never remembered. Ticking it only repaints the command, the model, the post line, and this line, as the Comments box does
  const freshBlock = (session: string, box: NonNullable<StartConfirmModel['freshBox']>): HTMLElement => {
    const input = h('input', { type: 'checkbox', name: 'drawer-fresh-session', 'data-focus-key': 'confirm-fresh-session', 'aria-describedby': 'drawer-fresh-session-detail', checked: box.checked })
    input.addEventListener('change', () => {
      if (confirm?.type !== 'start') return
      confirm = { ...confirm, freshSession: input.checked }
      paintConfirm()
    })
    return h('span', {},
      h('span', { class: 'confirm-detail', 'data-confirm': 'session' }, session),
      h('label', { class: 'confirm-runner' }, input, box.label),
      h('span', { id: 'drawer-fresh-session-detail', class: 'muted confirm-detail' }, box.detail))
  }

  // what a Fix session, Update branch, or Resolve conflicts would start in, why the sessions before it are passed over, and the box that starts it fresh for this one start. What it says is read again when the confirmation opens and painted without a rebuild
  const contextBlock = (): HTMLElement => {
    const input = h('input', { type: 'checkbox', name: 'drawer-context-fresh', 'data-focus-key': 'confirm-context-fresh', 'aria-describedby': 'drawer-context-detail', checked: contextIsFresh() })
    input.addEventListener('change', () => {
      if (confirm?.type !== 'start' && confirm?.type !== 'action') return
      confirm = { ...confirm, freshSession: input.checked }
      paintConfirm()
    })
    return h('span', {},
      h('span', { class: 'confirm-detail', 'data-confirm': 'context' }, sessionPreview().text),
      h('span', { class: 'muted confirm-detail', 'data-confirm': 'context-passed' }, sessionPreview().passed.join(' ')),
      h('label', { class: 'confirm-runner' }, input, contextFresh.label),
      h('span', { id: 'drawer-context-detail', class: 'muted confirm-detail' }, contextFresh.detail))
  }
  // which provider it may run on: whichever wrote the session that knows the PR, or one the owner picks for this start alone. A pick draws the confirmation again, whose command, model, Session line, and refusal follow it
  const providerBlock = (): HTMLElement => h('span', {},
    h('span', { class: 'confirm-runners', role: 'radiogroup', 'aria-label': 'Runner', 'aria-describedby': 'drawer-provider-detail' },
      providerPicks.map((pick) => {
        const input = h('input', { type: 'radio', name: 'drawer-provider', value: pick.value, checked: pick.value === (contextProvider() ?? ''), 'data-focus-key': `confirm-provider:${pick.value}` })
        input.addEventListener('change', () => {
          if (!input.checked || (confirm?.type !== 'start' && confirm?.type !== 'action')) return
          const { provider: _, ...rest } = confirm
          confirm = pick.value === '' ? rest : { ...rest, provider: pick.value }
          render()
        })
        return h('label', { class: 'confirm-runner' }, input, pick.label)
      })),
    h('span', { id: 'drawer-provider-detail', class: 'muted confirm-detail' }, providerDetail))
  const contextProvider = (): ProviderPick | undefined => confirm?.type === 'start' || confirm?.type === 'action' ? confirm.provider : undefined
  const sessionPreview = (): ReturnType<typeof contextLine> => contextLine(contextFor(context, confirm, latest()), contextIsFresh(), contextProvider())
  const contextIsFresh = (): boolean => (confirm?.type === 'start' || confirm?.type === 'action') && confirm.freshSession === true

  // a review's standing instructions: the note that they are set, their text as written, and the checkbox that leaves them out of this start alone. Ticking it only repaints the command, as the Comments box does
  const standingBlock = (standing: NonNullable<StartConfirmModel['standing']>): HTMLElement => {
    const omit = h('input', { type: 'checkbox', name: 'drawer-standing-omit', 'data-focus-key': 'confirm-standing-omit', 'aria-describedby': 'drawer-standing-detail', checked: standing.omit.checked })
    omit.addEventListener('change', () => {
      if (confirm?.type !== 'start') return
      confirm = { ...confirm, omitStanding: omit.checked }
      paintConfirm()
    })
    return h('span', { 'data-confirm': 'standing' },
      h('span', { class: 'confirm-detail' }, standing.note, copyTextButton('standing instructions', standing.text, 'copy-standing', options.say)),
      h('pre', { class: 'drawer-prompt mono', 'data-confirm': 'standing-text', tabindex: '0', 'aria-label': standing.label }, standing.text),
      h('label', { class: 'confirm-runner' }, omit, standing.omit.label),
      h('span', { id: 'drawer-standing-detail', class: 'muted confirm-detail' }, standing.omit.detail))
  }

  // a review's Special instructions box: a checkbox that turns the instructions on and shows the box, which is built only while it is checked. What is typed stays in the confirmation, also while the box is hidden, and each keystroke only repaints the command
  const extraBox = (box: NonNullable<StartConfirmModel['extraBox']>): HTMLElement => {
    const toggle = h('input', { type: 'checkbox', name: 'drawer-extra-on', 'data-focus-key': 'confirm-extra-on', 'aria-describedby': 'drawer-extra-detail', checked: box.checked })
    toggle.addEventListener('change', () => {
      if (confirm?.type !== 'start') return
      confirm = { ...confirm, extraOn: toggle.checked }
      render()
    })
    const label = h('label', { class: 'confirm-runner' }, toggle, box.toggle)
    if (!box.checked) return h('span', {}, label)
    const input = h('textarea', { id: 'drawer-extra', name: 'drawer-extra', class: 'input confirm-extra', rows: '3', spellcheck: 'false', 'data-focus-key': 'confirm-extra', 'aria-label': box.label, 'aria-describedby': 'drawer-extra-detail' })
    input.value = box.text
    input.addEventListener('input', () => {
      if (confirm?.type !== 'start') return
      confirm = { ...confirm, extraText: input.value }
      if (error === keptText) error = ''
      paintConfirm()
    })
    return h('span', {}, label, input, h('span', { id: 'drawer-extra-detail', class: 'muted confirm-detail' }, box.detail))
  }

  // the command a post's confirmation names, with its copy control
  const commandFact = (command: string): HTMLElement => h('span', {}, command, copyTextButton('command', command, 'copy-command', options.say))

  const extraNames: Readonly<Record<ExtraLine['kind'], string>> = { standing: 'standing instructions', special: 'special instructions', relevancy: 'prompt', p3: 'P3 findings' }

  // the instructions a run used, a line for each of its standing and its special instructions, kept as written with their line breaks
  // each line's text has its copy control; `at` is where the lines are, for its focus key, and `of` names the run in a list of runs, so no two controls there read the same
  const extraDetail = (extra: ExtraLine[], at: string, of = ''): HTMLElement | null =>
    extra.length === 0 ? null : h('div', { 'data-extra-instructions': '' }, extra.map((line) => h('p', { class: 'drawer-extra', 'data-extra-kind': line.kind }, h('span', { class: 'drawer-label' }, `${line.term}: `), line.text, copyTextButton(`${extraNames[line.kind]}${of}`, line.text, `copy-extra:${at}:${line.kind}`, options.say))))

  // the roles and models a run recorded, with a flag for a fallback or a degraded review
  const modelsDetail = (line: ModelsLine): HTMLElement =>
    h('p', { class: 'drawer-extra', 'data-models': '' }, h('span', { class: 'drawer-label' }, `${line.term}: `), line.text, ...line.flags.map((flag) => h('span', { class: 'warn-text', 'data-models-flag': '' }, ` ${flag}`)))

  // the line that says a run was started ahead of the queue; nothing for a run that was not
  const jumpedDetail = (line: string | null): HTMLElement | null =>
    line === null ? null : h('p', { class: 'drawer-extra', 'data-jumped': '' }, line)

  // the line that says how a run's session started; nothing for a run that recorded none
  const sessionDetail = (line: string | null): HTMLElement | null =>
    line === null ? null : h('p', { class: 'drawer-extra', 'data-session-start': '' }, line)

  const sessionParts = (line: string | null): Part[] =>
    line === null ? [] : [{ key: 'session', sig: line, build: () => sessionDetail(line) as HTMLElement }]

  const jumpedParts = (line: string | null): Part[] =>
    line === null ? [] : [{ key: 'jumped', sig: line, build: () => jumpedDetail(line) as HTMLElement }]

  // a review in tandem's consolidation record: a line per reviewer, then each dropped or lowered finding with its reason; nothing for a run without one
  const recordDetail = (view: RecordView | null, at: string, of = ''): HTMLElement | null =>
    view === null ? null : h('div', { class: 'drawer-extra', 'data-record': '' },
      h('p', {}, h('span', { class: 'drawer-label' }, 'Consolidation: '), view.summary.join(' · '), copyTextButton(`consolidation${of}`, [view.summary.join(' · '), ...view.details.length === 0 ? [] : [listText(view.details)]].join('\n'), `copy-record:${at}`, options.say)),
      view.details.length === 0 ? null : h('ul', { class: 'drawer-record-details' }, view.details.map((line) => h('li', {}, line))))

  const modelsParts = (line: ModelsLine): Part[] =>
    [{ key: 'models', sig: JSON.stringify(line), build: () => modelsDetail(line) }]

  const extraParts = (extra: ExtraLine[], at: string): Part[] =>
    extra.length === 0 ? [] : [{ key: 'extra', sig: JSON.stringify(extra), build: () => extraDetail(extra, at) as HTMLElement }]

  const startConfirmBlock = (ask: StartConfirmModel): HTMLElement => {
    const command = h('code', { class: 'confirm-command mono', 'data-confirm': 'command' }, ask.command)
    const runner: Node | string = confirm?.type === 'start' && followsContext(confirm.kind)
      ? providerBlock()
      : ask.runners.length === 1
      ? ask.runnerLabel
      : h('span', { class: 'confirm-runners', role: 'radiogroup', 'aria-labelledby': 'drawer-runner-term' },
        ask.runners.map((choice) => {
          const input = h('input', { type: 'radio', name: 'drawer-runner', value: choice.name, checked: choice.name === ask.runner, 'data-focus-key': `confirm-runner:${choice.name}` })
          input.addEventListener('change', () => {
            if (!input.checked || confirm?.type !== 'start') return
            // another runner drops a model picked for this run, and the confirmation is drawn again for the runner, picked model or not, since the picker's first entry names that runner's own model
            const { model: _, ...rest } = confirm
            confirm = { ...rest, runner: choice.name }
            render()
          })
          return h('label', { class: 'confirm-runner' }, input, choice.label)
        }))
    // a slot start's model picker: a pick sets its runner and draws the confirmation again for it, and the picker keeps its focus through that by its focus key
    const picker = ask.picks === null ? null : h('select', { id: 'drawer-model', class: 'confirm-select', 'data-focus-key': 'confirm-model', 'aria-label': 'Model for this run' },
      ask.picks.map((choice) => h('option', { value: choice.value, disabled: choice.disabled, selected: choice.value === ask.pick }, choice.label)))
    picker?.addEventListener('change', () => {
      const cell = latest()
      const option = cell === null || confirm?.type !== 'start' ? undefined : optionOf(cell, confirm.kind)
      if (confirm?.type !== 'start' || option === undefined) return
      const { model: _, ...rest } = confirm
      confirm = { ...rest, ...pickModel(option, confirm.runner, picker.value) }
      render()
    })
    // a review in tandem's Primary reviewer and Secondary reviewer pickers, each a runner select and a model select, in place of the runner choice and the model picker; a choice draws the confirmation again, and the select keeps its focus by its focus key
    const reviewerPicker = (role: 'primary' | 'secondary', label: string, picker: ReviewerPicker): HTMLElement => {
      const runnerSelect = h('select', { id: `drawer-${role}-runner`, class: 'confirm-select', 'data-focus-key': `confirm-${role}-runner`, 'aria-label': `${label} runner` },
        picker.runners.map((choice) => h('option', { value: choice.name, disabled: choice.disabled !== null, selected: choice.name === picker.runner }, choice.disabled === null ? choice.label : `${choice.label}: ${choice.disabled}`)))
      const modelSelect = h('select', { id: `drawer-${role}-model`, class: 'confirm-select', 'data-focus-key': `confirm-${role}-model`, 'aria-label': `${label} model` },
        picker.models.map((choice) => h('option', { value: choice.value, disabled: choice.disabled, selected: choice.value === picker.pick }, choice.label)))
      const change = (asked: { runner: RunRunner } | { model: string }): void => {
        const cell = latest()
        const option = cell === null || confirm?.type !== 'start' ? undefined : optionOf(cell, confirm.kind)
        if (confirm?.type !== 'start' || option === undefined) return
        if (role === 'primary') {
          const { model: _, ...rest } = confirm
          confirm = { ...rest, ...'runner' in asked ? primaryRunnerPick(option, confirm, asked.runner) : pickModel(option, confirm.runner, asked.model) }
        } else {
          const { secondary: _, ...rest } = confirm
          const next = secondaryPick(option, confirm.secondary, asked)
          confirm = { ...rest, ...next === undefined ? {} : { secondary: next } }
        }
        render()
      }
      runnerSelect.addEventListener('change', () => change({ runner: runnerSelect.value as RunRunner }))
      modelSelect.addEventListener('change', () => change({ model: modelSelect.value }))
      return h('span', { class: 'confirm-reviewer', 'data-confirm': `${role}-reviewer` }, runnerSelect, modelSelect)
    }
    const reviewerRows: [string, Node][] = ask.reviewers === null ? [] : [
      ['Primary reviewer', reviewerPicker('primary', 'Primary reviewer', ask.reviewers.primary)],
      ['Secondary reviewer', reviewerPicker('secondary', 'Secondary reviewer', ask.reviewers.secondary)],
    ]
    const modelFact: Node = ask.secondary === null ? h('span', { 'data-confirm': 'model' }, ask.model) : h('span', {}, h('span', { 'data-confirm': 'model' }, ask.model), h('br'), h('span', { 'data-confirm': 'secondary' }, ask.secondary))
    const list = facts([['Command', h('span', {}, command, copyTextButton('command', () => command.textContent ?? '', 'copy-command', options.say))], ...(ask.reviewers === null ? [['Runner', runner] as [string, Node]] : []), ['Model', modelFact], ...(ask.reviewers !== null ? reviewerRows : picker === null ? [] : [['Pick a model', picker] as [string, Node]]), ...(ask.freshBox === null || ask.session === null ? [] : [['Session', freshBlock(ask.session, ask.freshBox)] as [string, Node]]), ...(confirm?.type === 'start' && followsContext(confirm.kind) ? [['Session', contextBlock()] as [string, Node]] : []), ...(ask.commentsCheck === null ? [] : [['Comments', commentsBox(ask.commentsCheck)] as [string, Node]]), ...(ask.standing === null ? [] : [[ask.standing.label, standingBlock(ask.standing)] as [string, Node]]), ...(ask.extraBox === null ? [] : [[ask.extraBox.label, extraBox(ask.extraBox)] as [string, Node]]), ['On GitHub', h('span', { 'data-confirm': 'start-effect' }, ask.effect)]])
    if (ask.reviewers === null) list.querySelector('dt:nth-of-type(2)')?.setAttribute('id', 'drawer-runner-term')
    // a start that pushes is told apart from a review's by its caution treatment, a plain line
    // about the push, and a Start that names the session
    const caution = ask.caution !== null
    // Cancel and Start come first, with the refusal line under them, and the row stays pinned to the top of the drawer while the rest of a tall confirmation scrolls under it; the heading still names the group
    const actions = confirmActions(ask.confirm, caution ? 'caution' : 'primary', () => void doStart(), null, ask.jump === null ? null : { text: ask.jump.button, onGo: () => void doStart(true) }, 'top')
    const block = h('div', {
      class: caution ? 'confirm confirm-caution' : 'confirm',
      role: 'group',
      'aria-labelledby': 'drawer-confirm-heading',
      'aria-describedby': caution ? 'drawer-confirm-caution' : null,
    },
      actions,
      errorLine(),
      h('h4', { id: 'drawer-confirm-heading', class: 'confirm-heading' },
        caution ? svg([['path', { d: 'M12 3l10 18H2z' }], ['path', { d: 'M12 10v5' }], ['path', { d: 'M12 18h.01' }]], { size: 16, stroke: '2.2', className: 'confirm-caution-icon' }) : null,
        ask.heading),
      h('p', { class: 'confirm-title' }, ask.title),
      list,
      ask.modelNotice === null ? null : h('p', { class: 'confirm-sources warn-text', 'data-confirm': 'model-notice' }, ask.modelNotice),
      ask.secondaryNotice === null ? null : h('p', { class: 'confirm-sources warn-text', 'data-confirm': 'secondary-notice' }, ask.secondaryNotice),
      ask.sameModel === null ? null : h('p', { class: 'confirm-sources', 'data-confirm': 'same-model' }, ask.sameModel),
      ask.sources === null ? null : h('p', { class: 'confirm-sources' }, ask.sources),
      ask.prompt === null ? null : h('p', { class: 'drawer-label' }, 'Fix prompt', copyPromptButton(ask.prompt, 'copy-confirm-prompt', options.say)),
      ask.prompt === null ? null : h('pre', { class: 'drawer-prompt mono', 'data-confirm': 'prompt' }, ask.prompt),
      caution ? h('p', { id: 'drawer-confirm-caution', class: 'confirm-caution-line' }, ask.caution) : null,
      ask.replaces === null ? null : h('p', { class: 'confirm-sources', 'data-confirm': 'replaces' }, ask.replaces),
      ask.jump === null ? null : h('p', { id: 'drawer-confirm-jump', class: 'confirm-sources', 'data-confirm': 'jump' }, ask.jump.text),
      ask.refusal === null ? null : h('p', { id: 'drawer-confirm-refusal', class: 'confirm-sources warn-text', 'data-confirm': 'refusal' }, ask.refusal))
    // a start whose Claude command is not installed says why Start is off; the refusal is in the part's signature, so choosing another runner draws the confirmation again without it
    if (ask.refusal !== null) {
      for (const key of ['confirm-go', 'confirm-jump']) {
        const button = actions.querySelector(focusKeySelector(key))
        button?.setAttribute('aria-describedby', `${button.getAttribute('aria-describedby') ?? ''} drawer-confirm-refusal`.trim())
      }
    }
    // the pinned row's height, which wraps at narrow widths, is the scroll margin of everything under it, so a control that takes focus is never scrolled in behind the row
    trackBarHeight(actions, block, '--confirm-actions-height')
    // and a control that takes focus under the row while the row covers it is scrolled out from under it
    keepFocusClear(actions, block, body)
    return block
  }

  const stopConfirmBlock = (stop: StopModel, row: OpenRow): HTMLElement => {
    const cell = row.agent
    // a queued run has no timer yet: it says how long it has waited instead
    const when = cell === null ? null : cell.state === 'queued' ? cell.startedAt === null ? 'queued' : ageSpan(cell.startedAt, 'queued ', options.nowMs()) : timerLine(cell, options.nowMs())
    return h('div', { class: 'confirm', role: 'group', 'aria-labelledby': 'drawer-confirm-heading' },
      h('h4', { id: 'drawer-confirm-heading', class: 'confirm-heading' }, stop.heading),
      facts([
        ['Run', h('span', {}, `${stop.detail}, `, when)],
        [cell?.state === 'queued' ? 'Removing' : 'Stopping', stop.effect],
        ...(stop.after === null ? [] : [['Then', stop.after] as [string, string]]),
      ]),
      errorLine(),
      confirmActions(stop.confirm, 'danger', () => void doStop()))
  }

  // Close PR's comment box: it opens with the check's reason, and what it holds when Close PR is clicked is what is sent
  const closeCommentBox = (box: NonNullable<ActionConfirmModel['comment']>): HTMLElement => {
    const input = h('textarea', { id: 'drawer-close-comment', name: 'drawer-close-comment', class: 'input confirm-extra', rows: '3', spellcheck: 'true', 'data-focus-key': 'confirm-close-comment', 'aria-label': box.label, 'aria-describedby': 'drawer-close-comment-detail' })
    input.value = box.text
    input.addEventListener('input', () => {
      if (confirm?.type !== 'action') return
      confirm = { ...confirm, comment: input.value }
      if (error !== keptText) return
      error = ''
      paintConfirm()
    })
    return h('span', {}, input, h('span', { id: 'drawer-close-comment-detail', class: 'muted confirm-detail' }, box.detail))
  }

  const actionConfirmBlock = (ask: ActionConfirmModel): HTMLElement => {
    const picker = ask.reviewers === null ? null : h('select', { id: 'drawer-reviewer', class: 'confirm-select', 'data-focus-key': 'action-reviewer', disabled: ask.reviewers.length === 0 },
      ask.reviewers.map((choice) => h('option', { value: choice.login, selected: choice.login === ask.reviewer }, choice.label)))
    picker?.addEventListener('change', () => {
      if (confirm?.type !== 'action') return
      confirm = { ...confirm, reviewer: picker.value }
      paintConfirm()
    })
    const list = facts([
      ...(picker === null ? [] : [['Reviewer', picker] as [string, Node]]),
      ...(ask.comment === null ? [] : [[ask.comment.label, closeCommentBox(ask.comment)] as [string, Node]]),
      ...(ask.p3 === null ? [] : [
        ['New branch', h('code', { class: 'mono' }, ask.p3.branch)] as [string, Node],
        ['New PR targets', h('code', { class: 'mono' }, ask.p3.base)] as [string, Node],
        ['P3 findings', h('span', {}, h('ol', { class: 'drawer-p3-findings' }, ask.p3.findings.map((finding) => h('li', {}, finding))), copyTextButton('P3 findings', listText(ask.p3.findings, true), 'copy-p3-findings', options.say))] as [string, Node],
      ]),
      ...(ask.session === null ? [] : [['Runner', followsContext(ask.action) ? providerBlock() : ask.session.runner] as [string, Node | string], ['Model', h('span', { 'data-confirm': 'action-model' }, ask.session.model)] as [string, Node]]),
      ...(followsContext(ask.action) ? [['Session', contextBlock()] as [string, Node]] : []),
      ['On GitHub', h('span', { 'data-confirm': 'effect' }, ask.effect)],
    ])
    if (picker !== null) list.querySelector('dt')?.setAttribute('id', 'drawer-reviewer-term')
    picker?.setAttribute('aria-labelledby', 'drawer-reviewer-term')
    // an action that rewrites the branch gets the Fix session's caution treatment and a plain line about it
    const caution = ask.caution !== null
    const actions = confirmActions(ask.confirm, caution ? 'caution' : 'primary', () => void doAction())
    if (ask.refusal !== null) actions.querySelector(focusKeySelector('confirm-go'))?.setAttribute('aria-describedby', 'drawer-error drawer-confirm-refusal')
    return h('div', {
      class: caution ? 'confirm confirm-caution' : 'confirm',
      role: 'group',
      'aria-labelledby': 'drawer-confirm-heading',
      'aria-describedby': caution ? 'drawer-confirm-caution' : null,
    },
      h('h4', { id: 'drawer-confirm-heading', class: 'confirm-heading' },
        caution ? svg([['path', { d: 'M12 3l10 18H2z' }], ['path', { d: 'M12 10v5' }], ['path', { d: 'M12 18h.01' }]], { size: 16, stroke: '2.2', className: 'confirm-caution-icon' }) : null,
        ask.heading),
      h('p', { class: 'confirm-title' }, ask.title),
      list,
      caution ? h('p', { id: 'drawer-confirm-caution', class: 'confirm-caution-line' }, ask.caution) : null,
      ask.refusal === null ? null : h('p', { id: 'drawer-confirm-refusal', class: 'confirm-sources warn-text', 'data-confirm': 'refusal' }, ask.refusal),
      errorLine(),
      actions)
  }

  // a start's confirmation keeps the start settled against the options as they are now (settledStart): a pick the start stopped offering, and a runner only that pick gave, are dropped from what it holds, so the radios, the model select, and a later pick or runner change all start from what Start sends, and a pick offered again later is not taken back silently. It is replaced only when the settled start differs, while no request is on its way
  const settleConfirm = (): void => {
    if (confirm?.type !== 'start' || busy) return
    const cell = latest()
    const option = cell === null ? undefined : optionOf(cell, confirm.kind)
    if (cell === null || option === undefined) return
    const settled = settledStart(option, cell.action.runner, confirm.runner, confirm.model)
    const second = settledSecondary(option, confirm.secondary)
    if (settled.runner === confirm.runner && settled.model === confirm.model && second?.runner === confirm.secondary?.runner && second?.model === confirm.secondary?.model) return
    const { model: _, secondary: _second, ...rest } = confirm
    confirm = { ...rest, ...settled, ...second === undefined ? {} : { secondary: second } }
  }

  // the parts of the confirmation that change without a rebuild: the command for the chosen
  // runner, the error line and the buttons while a request is on its way
  const paintConfirm = (): void => {
    settleConfirm()
    const model = current()
    const command = root.querySelector<HTMLElement>('[data-confirm="command"]')
    if (command !== null && model?.confirm != null) setText(command, model.confirm.command)
    const modelLine = root.querySelector<HTMLElement>('[data-confirm="model"]')
    if (modelLine !== null && model?.confirm != null) setText(modelLine, model.confirm.model)
    // the post line follows the runner without a rebuild, as the command and the model do
    const startEffect = root.querySelector<HTMLElement>('[data-confirm="start-effect"]')
    if (startEffect !== null && model?.confirm != null) setText(startEffect, model.confirm.effect)
    const effect = root.querySelector<HTMLElement>('[data-confirm="effect"]')
    if (effect !== null && model?.actionAsk != null) setText(effect, model.actionAsk.effect)
    const picker = root.querySelector<HTMLSelectElement>('#drawer-reviewer')
    if (picker !== null && model?.actionAsk != null && picker.value !== model.actionAsk.reviewer) picker.value = model.actionAsk.reviewer
    // the radios and the model select follow the settled start, the one Start sends, never a pick the start stopped offering
    for (const input of root.querySelectorAll<HTMLInputElement>('input[name="drawer-runner"]')) {
      const wanted = model?.confirm != null && model.confirm.runner === input.value
      if (input.checked !== wanted) input.checked = wanted
    }
    const modelPicker = root.querySelector<HTMLSelectElement>('#drawer-model')
    if (modelPicker !== null && model?.confirm != null && modelPicker.value !== model.confirm.pick) modelPicker.value = model.confirm.pick
    const secondaryLine = root.querySelector<HTMLElement>('[data-confirm="secondary"]')
    if (secondaryLine !== null && model?.confirm?.secondary != null) setText(secondaryLine, model.confirm.secondary)
    const reviewers = model?.confirm?.reviewers
    for (const role of ['primary', 'secondary'] as const) {
      const picker = reviewers?.[role]
      const runnerSelect = root.querySelector<HTMLSelectElement>(`#drawer-${role}-runner`)
      if (runnerSelect !== null && picker != null && runnerSelect.value !== picker.runner) runnerSelect.value = picker.runner
      const modelSelect = root.querySelector<HTMLSelectElement>(`#drawer-${role}-model`)
      if (modelSelect !== null && picker != null && modelSelect.value !== picker.pick) modelSelect.value = picker.pick
    }
    const session = root.querySelector<HTMLElement>('[data-confirm="session"]')
    if (session !== null && model?.confirm?.session != null) setText(session, model.confirm.session)
    const freshBox = root.querySelector<HTMLInputElement>('input[name="drawer-fresh-session"]')
    if (freshBox !== null) {
      const wanted = model?.confirm?.freshBox?.checked === true
      if (freshBox.checked !== wanted) freshBox.checked = wanted
      freshBox.disabled = busy
    }
    const contextText = root.querySelector<HTMLElement>('[data-confirm="context"]')
    const contextBox = root.querySelector<HTMLInputElement>('input[name="drawer-context-fresh"]')
    if (contextText !== null && contextBox !== null) {
      const fresh = contextIsFresh()
      const line = sessionPreview()
      setText(contextText, line.text)
      const passed = root.querySelector<HTMLElement>('[data-confirm="context-passed"]')
      if (passed !== null) setText(passed, line.passed.join(' '))
      if (contextBox.checked !== fresh) contextBox.checked = fresh
      contextBox.disabled = busy
      const actionModel = root.querySelector<HTMLElement>('[data-confirm="action-model"]')
      if (actionModel !== null && model?.actionAsk?.session != null) setText(actionModel, model.actionAsk.session.model)
      for (const input of root.querySelectorAll<HTMLInputElement>('input[name="drawer-provider"]')) {
        const wanted = input.value === (contextProvider() ?? '')
        if (input.checked !== wanted) input.checked = wanted
        input.disabled = busy
      }
    }
    const comments = root.querySelector<HTMLInputElement>('input[name="drawer-comments"]')
    if (comments !== null) {
      const wanted = model?.confirm?.commentsCheck?.checked === true
      if (comments.checked !== wanted) comments.checked = wanted
      comments.disabled = busy
    }
    const omitStanding = root.querySelector<HTMLInputElement>('input[name="drawer-standing-omit"]')
    if (omitStanding !== null) {
      const wanted = model?.confirm?.standing?.omit.checked === true
      if (omitStanding.checked !== wanted) omitStanding.checked = wanted
      omitStanding.disabled = busy
    }
    const extraOn = root.querySelector<HTMLInputElement>('input[name="drawer-extra-on"]')
    if (extraOn !== null) {
      const wanted = model?.confirm?.extraBox?.checked === true
      if (extraOn.checked !== wanted) extraOn.checked = wanted
      extraOn.disabled = busy
    }
    // the text follows the state only when the two differ, which typing never makes them, so the caret stays where it is
    const extra = root.querySelector<HTMLTextAreaElement>('textarea[name="drawer-extra"]')
    if (extra !== null) {
      const wanted = model?.confirm?.extraBox?.text ?? ''
      if (extra.value !== wanted) extra.value = wanted
      extra.disabled = busy
    }
    const closeComment = root.querySelector<HTMLTextAreaElement>('textarea[name="drawer-close-comment"]')
    if (closeComment !== null) {
      const wanted = model?.actionAsk?.comment?.text ?? ''
      if (closeComment.value !== wanted) closeComment.value = wanted
      closeComment.disabled = busy
    }
    const line = root.querySelector<HTMLElement>('#drawer-error')
    if (line !== null) setText(line, error)
    for (const each of root.querySelectorAll<HTMLElement>('[data-kept-line]')) setText(each, keptSaid ? keptText : '')
    const cancel = byKey('confirm-cancel')
    const go = byKey('confirm-go') as HTMLButtonElement | null
    if (picker !== null) picker.disabled = busy || (model?.actionAsk?.reviewers?.length ?? 0) === 0
    if (cancel !== null) (cancel as HTMLButtonElement).disabled = busy
    const fresh = byKey('confirm-fresh') as HTMLButtonElement | null
    if (fresh !== null) fresh.disabled = busy || model?.storedAsk?.fresh?.disabled !== false
    const jump = byKey('confirm-jump') as HTMLButtonElement | null
    // a start on Claude whose command is not installed cannot start, by either button
    const refused = confirm?.type === 'start' && (model?.confirm?.refusal ?? null) !== null
    if (jump !== null) jump.disabled = busy || refused
    if (go !== null) {
      go.disabled = busy || refused || (confirm?.type === 'action' && model?.actionAsk?.canConfirm === false)
      const idleText = confirm?.type === 'stop' ? (model?.stop?.confirm ?? 'Stop run')
        : confirm?.type === 'action' ? (model?.actionAsk?.confirm ?? 'Confirm')
          : confirm?.type === 'reread' ? (model?.rereadAsk?.confirm ?? 'Re-read result')
            : confirm?.type === 'post' ? (model?.postAsk?.confirm ?? 'Post it')
              : confirm?.type === 'storedPost' ? (model?.storedAsk?.confirm ?? 'Post')
                : confirm?.type === 'clearMark' ? (model?.clearMarkAsk?.confirm ?? 'Clear mark')
                  : (model?.confirm?.confirm ?? 'Start')
      const busyText = confirm?.type === 'stop' ? (model?.stop?.busy ?? 'Stopping…')
        : confirm?.type === 'action' ? (model?.actionAsk?.busy ?? 'Working…')
          : confirm?.type === 'reread' ? (model?.rereadAsk?.busy ?? 'Reading…')
            : confirm?.type === 'post' ? (model?.postAsk?.busy ?? 'Posting…')
              : confirm?.type === 'storedPost' ? (model?.storedAsk?.busy ?? 'Posting…')
                : confirm?.type === 'clearMark' ? (model?.clearMarkAsk?.busy ?? 'Clearing…')
                  : (model?.confirm?.busy ?? 'Starting…')
      setText(go, busy ? busyText : idleText)
    }
  }

  // fixPrompt is the relevancy check's prompt, when its own button asked for the Fix session; focus goes back to that button. from is the focus key of the button that asked when it is not the start's own, as a Next Action button's is, so Cancel returns focus there
  const askStart = (kind: StartKind, fixPrompt?: FixPromptAsk, from?: string): void => {
    const cell = latest()
    if (cell === null) return
    const option = optionOf(cell, kind)
    if (option === undefined || option.unavailable !== null || options.rowOf(number ?? 0) === undefined) return
    // text kept from an earlier confirmation goes into this one's box, where it is seen before it is sent
    const special = option.extraInstructions === undefined ? undefined : kept.get('special')
    confirm = { type: 'start', kind, runner: defaultRunner(option, cell.action.runner), ...(fixPrompt === undefined ? {} : { fixPrompt }) }
    if (special !== undefined) {
      kept.delete('special')
      confirm = { ...confirm, extraOn: true, extraText: special.text }
    }
    confirmFrom = from ?? (fixPrompt === undefined ? `start:${kind}` : 'relevancy-fix')
    if (followsContext(kind)) void loadContext()
    error = ''
    render()
    byKey('confirm-cancel')?.focus({ preventScroll: true })
    // the row of Cancel and Start is the first thing shown of a confirmation taller than the drawer
    root.querySelector<HTMLElement>('.confirm-actions-top')?.scrollIntoView({ block: 'nearest' })
  }

  // a direct action: one click opens the confirmation, naming the PR and the action; nothing is sent until its own button is clicked. A review request first reads the people it chooses from
  const askAction = async (action: ActionKind, from?: string): Promise<void> => {
    const n = number
    if (n === null || options.rowOf(n) === undefined) return
    actionNote = ''
    actionFail = ''
    if (action === 'requestReview') {
      const answer = await getJson<{ people?: PersonChoice[] }>('/api/config')
      if (n !== number) return
      if (!answer.ok || !Array.isArray(answer.value?.people)) {
        actionFail = 'Could not read the people list to choose a reviewer from. Try again.'
        render()
        return
      }
      people = answer.value.people.map((person) => ({ login: person.login, alias: person.alias }))
    }
    // the head and base shown now are the ones a merge or an update is bound to, and whether the PR is a draft now is what a review request's text and request follow; a close is bound to the head and the relevancy check shown now, and opens with the check's reason in its box
    const row = options.rowOf(n)
    if (row === undefined) return
    if (action === 'close') {
      const ask = closeAsk(row, options.repo(), options.viewer())
      if (ask === null) return
      const comment = kept.get('comment')
      kept.delete('comment')
      confirm = comment === undefined ? ask : { ...ask, comment: comment.text }
      commentWas = ask.comment ?? ''
    } else if (action === 'resolveP3') {
      const ask = p3Ask(row, options.repo(), options.viewer())
      if (ask === null) return
      confirm = ask
    } else confirm = { type: 'action', action, repo: options.repo(), viewer: options.viewer(), reviewer: '', headSha: row.headSha, baseRef: row.baseRef, ...(action === 'requestReview' ? { draft: row.merge.state === 'draft' } : {}) }
    confirmFrom = from ?? `action:${action}`
    if (followsContext(action)) void loadContext()
    error = ''
    render()
    byKey('confirm-cancel')?.focus({ preventScroll: true })
  }

  const doAction = async (): Promise<void> => {
    if (busy || confirm?.type !== 'action' || number === null) return
    const asked = confirm
    const n = number
    const from = confirmFrom
    // the reviewer shown is the one sent: a stale choice falls back to the first listed
    const ask = current()?.actionAsk
    // an action its confirmation refuses is never sent, whatever reached its button
    if (ask?.canConfirm === false) return
    const sent = { ...asked, reviewer: asked.action === 'requestReview' ? ask?.reviewer ?? '' : '' }
    if (asked.action === 'requestReview' && sent.reviewer === '') return
    busy = true
    error = ''
    paintConfirm()
    const request = actionRequest(n, sent, options.token)
    const answer = await sendRun(request)
    busy = false
    if (n !== number) return
    if (answer.ok) {
      confirm = null
      confirmFrom = null
      error = ''
      const started = answeredContext(answer.value)
      actionNote = actionDoneText(n, sent, people ?? [], started === null ? null : { text: started, waits: isWaiting(answer.value) })
      options.say(actionNote)
      if (followsContext(asked.action)) void loadContext()
      render()
      focusKey(from ?? `action:${asked.action}`)
      return
    }
    error = actionRefusalText(answer.status, answer.error)
    if (keepsRefused()) return
    paintConfirm()
    byKey('confirm-go')?.focus({ preventScroll: true })
  }

  const askStop = (andOpen: boolean, from?: string): void => {
    const runId = latest()?.runId
    if (runId === null || runId === undefined) return
    confirm = { type: 'stop', andOpen, runId }
    confirmFrom = from ?? (andOpen ? 'stop-open' : 'stop')
    error = ''
    render()
    byKey('confirm-cancel')?.focus({ preventScroll: true })
  }

  const askReread = (from?: string): void => {
    const cell = latest()
    const who = cell?.starts[0]
    if (cell === null || cell.runId === null || who === undefined || last === null) return
    confirm = { type: 'reread', runId: cell.runId, repo: who.repo, viewer: who.viewer, headSha: last.headSha, baseRef: last.baseRef }
    confirmFrom = from ?? 'reread'
    error = ''
    render()
    byKey('confirm-cancel')?.focus({ preventScroll: true })
  }

  // one click opens the confirmation; nothing is sent until its own button is clicked, and what it shows now is what the request is bound to
  const askPost = (from?: string): void => {
    const offer = latest()?.postOffer
    if (offer == null) return
    confirm = { type: 'post', runId: offer.runId, repo: offer.repo, viewer: offer.viewer, headSha: offer.headSha, form: offer.form }
    confirmFrom = from ?? 'post-it'
    error = ''
    render()
    byKey('confirm-cancel')?.focus({ preventScroll: true })
  }

  // Clear mark: one click opens the confirmation, which names the PR and the form and says the report may already be on GitHub; nothing is cleared until its own button is clicked, and what it shows now is what the request is bound to
  const askClearMark = (): void => {
    const offer = latest()?.clearMark
    if (offer == null) return
    confirm = { type: 'clearMark', runId: offer.runId, repo: offer.repo, viewer: offer.viewer, form: offer.form, attemptedAt: offer.attemptedAt }
    confirmFrom = 'clear-mark'
    error = ''
    render()
    byKey('confirm-cancel')?.focus({ preventScroll: true })
  }

  // the post button on an auto-review run that did not post: one click opens the confirmation, which names the form, the report, the login, the CI state read now, and, when the head has moved, both heads. Nothing is sent until its own button is clicked, and what it shows now is what the request is bound to
  const askStoredPost = (form: PostForm): void => {
    const offer = latest()?.storedOffer
    if (offer == null || !offer.forms.includes(form) || options.rowOf(number ?? 0) === undefined) return
    confirm = { type: 'storedPost', runId: offer.runId, repo: offer.repo, viewer: offer.viewer, headSha: offer.headSha, reviewedSha: offer.reviewedSha, form, ci: offer.ci }
    confirmFrom = `stored:${form}`
    error = ''
    render()
    byKey('confirm-cancel')?.focus({ preventScroll: true })
  }

  // the third button of a moved head's confirmation: the post is dropped and the existing start confirmation opens, with its own Start; nothing is posted or started by this click
  const askFreshReview = (): void => {
    if (busy || confirm?.type !== 'storedPost') return
    const start = current()?.storedAsk?.fresh
    if (start == null || start.disabled) return
    askStart(start.kind)
  }

  const cancelConfirm = (): void => {
    const back = confirmFrom
    confirm = null
    confirmFrom = null
    error = ''
    render()
    focusKey(back)
  }

  // jump is the confirmation's Start immediately (jump queue); the launcher reads its queue answer again and starts it as the ordinary start when it would no longer wait
  const doStart = async (jump = false): Promise<void> => {
    if (busy || confirm?.type !== 'start' || number === null) return
    const asked = confirm
    const n = number
    // the repository and viewer of the option the confirmation shows, read before anything is awaited
    const cell = latest()
    const option = cell === null ? undefined : optionOf(cell, asked.kind)
    if (cell === null || option === undefined) return
    // a pick the options no longer offer is dropped here as the confirmation drops it, so what is sent is what was shown
    const sent = settledStart(option, cell.action.runner, asked.runner, asked.model)
    const second = settledSecondary(option, asked.secondary)
    // a start its confirmation refuses (Claude's command not installed, or no provider that can run now) is never sent, whatever reached Start
    if (followsContext(asked.kind) ? (current()?.confirm?.refusal ?? null) !== null : sent.runner === 'claude' && option.commandMissing !== undefined) return
    // nor is a review in tandem whose second reviewer cannot run, as the confirmation says
    if (secondaryBlocked(option, second) !== null) return
    // nor one on a runner that cannot run now, unless it resumes a session, which runs on that session's runner
    if (runnerBlocked(option, sent.runner, option.resumable !== undefined && asked.freshSession !== true) !== null) return
    busy = true
    error = ''
    paintConfirm()
    const answer = await sendRun(startRequest(n, asked.kind, sent.runner, option.repo, option.viewer, options.token, commentsCheckOn(asked, option), specialInstructionsSent(asked, option), jump && option.jump !== undefined, asked.fixPrompt, sent.model, standingInstructionsSent(asked, option), asked.freshSession === true && (option.resumable !== undefined || followsContext(asked.kind)), second, asked.provider))
    busy = false
    if (n !== number) return
    if (answer.ok) {
      confirm = null
      confirmFrom = null
      error = ''
      const started = followsContext(asked.kind) ? answeredContext(answer.value) : null
      if (started !== null) {
        actionNote = `#${n}: ${started}`
        options.say(actionNote)
      }
      render()
      // the confirmation is gone; the heading holds focus until the run's card appears, and the
      // page's live region says the run started
      focusKey(null)
      void loadRuns()
      return
    }
    error = refusalText('start', answer.status, answer.error)
    if (keepsRefused()) return
    paintConfirm()
    byKey('confirm-go')?.focus({ preventScroll: true })
  }

  // Retry on a degraded review in tandem's failed reviewer: one click starts it, as the button's line says what it does
  let retryError = ''
  const doRetry = async (runId: number): Promise<void> => {
    if (busy || number === null) return
    const n = number
    const option = latest()?.starts.find((start) => start.kind === 'tandem')
    if (option === undefined) return
    busy = true
    retryError = ''
    const answer = await sendRun(retryRequest(n, runId, option.repo, option.viewer, options.token))
    busy = false
    if (n !== number) return
    retryError = answer.ok ? '' : refusalText('start', answer.status, answer.error)
    render()
    if (answer.ok) void loadRuns()
  }

  const retryBlock = (offer: RetryOffer): HTMLElement => {
    const button = h('button', { type: 'button', class: 'button', 'data-focus-key': 'retry-reviewer', disabled: offer.disabled !== null }, offer.text)
    button.addEventListener('click', () => void doRetry(offer.runId))
    return h('div', { class: 'drawer-extra', 'data-retry': '' }, button, h('p', { class: 'muted' }, offer.disabled ?? offer.effect), retryError === '' ? null : h('p', { class: 'warn-text', role: 'alert' }, retryError))
  }

  const doReread = async (): Promise<void> => {
    if (busy || confirm?.type !== 'reread' || number === null) return
    const asked = confirm
    const n = number
    busy = true
    error = ''
    paintConfirm()
    const answer = await sendRun(rereadRequest(asked.runId, { repo: asked.repo, viewer: asked.viewer, number: n, headSha: asked.headSha, base: asked.baseRef }, options.token))
    busy = false
    if (n !== number) return
    if (answer.ok) {
      confirm = null
      confirmFrom = null
      error = ''
      render()
      // the row arrives as a patch and the card follows it; the heading holds focus meanwhile, and the page's live region announces the new outcome
      focusKey(null)
      void loadRuns()
      return
    }
    error = refusalText('reread', answer.status, answer.error)
    paintConfirm()
    byKey('confirm-go')?.focus({ preventScroll: true })
  }

  const doPost = async (): Promise<void> => {
    if (busy || confirm?.type !== 'post' || number === null) return
    const asked = confirm
    const n = number
    busy = true
    error = ''
    paintConfirm()
    const answer = await sendRun(postRequest(asked.runId, { repo: asked.repo, viewer: asked.viewer, number: n, headSha: asked.headSha, form: asked.form, ...allowed() }, options.token))
    // a confirmation that is no longer the one this request was sent from (the drawer was closed and reopened, or another confirmation opened) is not touched by its answer
    if (confirm === asked) busy = false
    if (n !== number || confirm !== asked) {
      if (answer.ok && n === number) {
        void loadRuns()
        void loadReportList()
      }
      return
    }
    if (answer.ok) {
      confirm = null
      confirmFrom = null
      error = ''
      options.say(`#${n}: report posted. The row is refreshing.`)
      render()
      // the row arrives as a patch and the card follows it; the heading holds focus meanwhile
      focusKey(null)
      void loadRuns()
      void loadReportList()
      return
    }
    error = refusalText('post', answer.status, answer.error)
    keepAllow(asked, answer)
    paintConfirm()
    byKey('confirm-go')?.focus({ preventScroll: true })
  }

  const doStoredPost = async (): Promise<void> => {
    if (busy || confirm?.type !== 'storedPost' || number === null) return
    const asked = confirm
    const n = number
    busy = true
    error = ''
    paintConfirm()
    const answer = await sendRun(postRequest(asked.runId, { repo: asked.repo, viewer: asked.viewer, number: n, headSha: asked.headSha, reviewedSha: asked.reviewedSha, form: asked.form, ...allowed() }, options.token))
    // a confirmation that is no longer the one this request was sent from (the drawer was closed and reopened, or another confirmation opened) is not touched by its answer
    if (confirm === asked) busy = false
    if (n !== number || confirm !== asked) {
      if (answer.ok && n === number) {
        void loadRuns()
        void loadReportList()
      }
      return
    }
    if (answer.ok) {
      confirm = null
      confirmFrom = null
      error = ''
      options.say(`#${n}: report posted. The row is refreshing.`)
      render()
      // the row arrives as a patch and the list follows it; the heading holds focus meanwhile
      focusKey(null)
      void loadRuns()
      void loadReportList()
      return
    }
    error = refusalText('post', answer.status, answer.error)
    keepAllow(asked, answer)
    paintConfirm()
    byKey('confirm-go')?.focus({ preventScroll: true })
  }

  const doClearMark = async (): Promise<void> => {
    if (busy || confirm?.type !== 'clearMark' || number === null) return
    const asked = confirm
    const n = number
    busy = true
    error = ''
    paintConfirm()
    const answer = await sendRun(clearMarkRequest(asked.runId, { repo: asked.repo, viewer: asked.viewer, number: n, form: asked.form, attemptedAt: asked.attemptedAt }, options.token))
    // a confirmation that is no longer the one this request was sent from is not touched by its answer
    if (confirm === asked) busy = false
    if (n !== number || confirm !== asked) {
      if (answer.ok && n === number) {
        void loadRuns()
        void loadReportList()
      }
      return
    }
    if (answer.ok) {
      confirm = null
      confirmFrom = null
      error = ''
      options.say(`#${n}: mark cleared. The report is offered again if the offer rules allow it.`)
      render()
      // the row arrives as a patch and the card follows it; the heading holds focus meanwhile
      focusKey(null)
      void loadRuns()
      void loadReportList()
      return
    }
    error = refusalText('clearMark', answer.status, answer.error)
    paintConfirm()
    byKey('confirm-go')?.focus({ preventScroll: true })
  }

  const doStop = async (): Promise<void> => {
    if (busy || confirm?.type !== 'stop' || number === null) return
    const asked = confirm
    const n = number
    const runId = asked.runId
    // the card as it is asked to stop: the layers of a stack review drop it as it ends, which may be before the answer
    const card = latest()
    busy = true
    error = ''
    paintConfirm()
    const answer = await sendRun(stopRequest(runId, options.token))
    busy = false
    if (n !== number) return
    if (answer.ok) {
      confirm = null
      confirmFrom = null
      error = ''
      stopping = runId
      openAfterStop = asked.andOpen
      const covering = asked.andOpen && card?.runId === runId ? followedOf(card, true) : null
      if (covering !== null) follow(covering)
      render()
      focusKey(null)
      return
    }
    error = refusalText('stop', answer.status, answer.error)
    paintConfirm()
    byKey('confirm-go')?.focus({ preventScroll: true })
  }

  // ---- the parts ----

  const copyButton = (name: string, command: string, n: number, key = 'copy-resume', className = 'button button-small'): HTMLButtonElement => {
    const button = h('button', { type: 'button', class: className, 'aria-label': name, title: name, 'data-focus-key': key }, 'Copy resume command')
    button.addEventListener('click', () => {
      void copyText(command).then((copied) => {
        if (copied) {
          options.say(`Resume command for #${n} copied`)
          button.textContent = 'Copied'
          setTimeout(() => {
            if (button.isConnected) button.textContent = 'Copy resume command'
          }, 2_000)
        } else {
          button.title = command
          options.say(`Could not copy. The resume command for #${n} is: ${command}`)
        }
      })
    })
    return button
  }

  const resumeBlock = (resume: string | null, copyName: string, n: number): HTMLElement | null => {
    if (resume === null) return null
    return h('div', { class: 'drawer-resume' },
      h('p', { class: 'drawer-label' }, 'Resume the session'),
      h('code', { class: 'confirm-command mono drawer-command', tabindex: '0' }, resume),
      copyButton(copyName, resume, n))
  }

  // the Next Action section (section 8 of DESIGN.md, Drawer, Next Action): copies of buttons the drawer has elsewhere, each calling the same handler as its original, so it opens the same confirmation in the same place, and Cancel brings focus back here. It is rebuilt only when the chosen actions change, so a patch that leaves them as they were never replaces a button under the pointer or the keyboard
  const nextButton = (action: NextAction, lead: boolean, n: number): HTMLButtonElement => {
    const className = action.kind === 'stop' ? 'button button-danger-outline' : lead ? 'button button-primary' : 'button'
    const key = `next:${nextKey(action)}`
    if (action.kind === 'copyResume') return copyButton(action.name, action.command, n, key, className)
    const label = action.kind === 'report' ? { 'aria-label': action.openName, title: action.openName } : {}
    const button = h('button', { type: 'button', class: className, 'data-focus-key': key, ...label }, action.text)
    button.addEventListener('click', () => {
      if (action.kind === 'report') return options.reports.open(action.name, key, action.storedId)
      // a request on its way keeps the confirmation it was sent from
      if (busy) return
      if (action.kind === 'start') askStart(action.start, undefined, key)
      else if (action.kind === 'action') void askAction(action.action, key)
      else if (action.kind === 'stop') askStop(action.andOpen, key)
      else if (action.kind === 'reread') askReread(key)
      else askPost(key)
    })
    return button
  }

  // what the fix router sees on this PR comes first: a card for each, which starts its fix or takes the answer to its question (routercards.ts)
  const routerCards = createRouterCards({ token: options.token, router: () => options.router?.() ?? null, say: options.say, changed: () => render() })

  // the question the Next Action section shows, as the run wrote it: what is copied is this, not the words of the elements it is drawn as
  const askedText = new WeakMap<Element, string>()

  const nextPart = (model: DrawerModel, n: number): Keyed | null => model.next.length === 0 && routerCards.parts(n).length === 0 ? null : {
    key: 'next',
    create: () => h('section', { class: 'drawer-section', 'aria-labelledby': 'drawer-next' }),
    update: (element) => {
      const parts: (Part | Keyed)[] = [
        { key: 'next-heading', sig: 'Next Action', build: () => h('h3', { id: 'drawer-next', class: 'drawer-section-title' }, 'Next Action') },
      ]
      parts.push(...routerCards.parts(n))
      if (model.nextQuestion !== null && !routerCards.questions(n).includes(model.nextQuestion)) {
        const question = model.nextQuestion
        parts.push({
          key: 'next-question',
          // the words change in place, so the control beside them copies what they say at the click
          create: () => {
            const words = h('div', { 'data-next-question': '' })
            return h('div', { class: 'drawer-question' }, words, copyTextButton('question', () => askedText.get(words) ?? '', 'copy-next-question', options.say))
          },
          update: (node) => {
            const words = node.querySelector<HTMLElement>('[data-next-question]')
            if (words === null || askedText.get(words) === question) return
            askedText.set(words, question)
            words.replaceChildren(richText(question))
          },
        })
      }
      if (model.next.length > 0) parts.push({
        key: 'next-buttons',
        sig: JSON.stringify(model.next),
        build: () => h('div', { class: 'drawer-starts' }, model.next.map((action, index) => h('div', { class: 'drawer-start' }, nextButton(action, index === 0, n)))),
      })
      sync(element, parts)
    },
  }

  const startPart = (model: DrawerModel): Part => ({
    key: 'start',
    sig: JSON.stringify([model.starts, model.confirm === null ? null : { ...model.confirm, runner: '', command: '', model: '', commentsCheck: model.confirm.commentsCheck === null ? null : '', standing: model.confirm.standing === null ? null : { ...model.confirm.standing, omit: '' }, extraBox: model.confirm.extraBox === null ? null : model.confirm.extraBox.checked, effect: '', effectKind: '' }]),
    build: () => {
      if (model.confirm !== null) return section('start', 'Start', startConfirmBlock(model.confirm))
      return section('start', 'Start',
        model.starts.buttons.length === 0 ? h('p', { class: 'muted' }, 'Nothing can be started for this PR.') : h('div', { class: 'drawer-starts' },
          model.starts.buttons.map((button, index) => {
            const reasonId = `drawer-reason-${button.kind}`
            const element = h('button', {
              type: 'button',
              class: `button ${index === 0 ? 'button-primary' : ''}`.trim(),
              disabled: button.disabled,
              'data-focus-key': `start:${button.kind}`,
              'aria-describedby': button.reason === null ? null : reasonId,
            }, button.text)
            element.addEventListener('click', () => askStart(button.kind))
            return h('div', { class: 'drawer-start' }, element, button.reason === null ? null : h('p', { id: reasonId, class: 'drawer-reason' }, button.reason))
          })),
        model.starts.shared === null ? null : h('p', { class: 'drawer-reason' }, model.starts.shared))
    },
  })

  // Resolve P3s is offered and confirmed in the P3 findings section, beside the prompt it acts on, so the Actions section leaves it out, and its note after it started shows there too
  const p3Asked = (model: DrawerModel): boolean => model.actionAsk?.action === 'resolveP3'
  const p3Note = (): boolean => actionNote.includes(': Resolve P3s session started')

  // text a live update left without its confirmation: why it can no longer be sent, the text, still editable, a copy control, and Cancel, which discards it. Its box has the focus key the confirmation's had, so typing goes on where it was
  const keptPart = (kind: KeptKind, held: Kept): Part => ({
    key: `kept-${kind}`,
    sig: held.why,
    build: () => {
      const words = keptWords[kind]
      const box = h('textarea', { id: `drawer-kept-${kind}`, class: 'input confirm-extra', rows: '3', 'data-focus-key': words.key, 'aria-label': words.label, 'aria-describedby': `drawer-kept-${kind}-why` })
      box.value = held.text
      box.addEventListener('input', () => {
        const now = kept.get(kind)
        if (now === undefined) return
        kept.set(kind, { ...now, text: box.value })
        if (!keptSaid) return
        keptSaid = false
        paintConfirm()
      })
      const cancel = h('button', { type: 'button', class: 'button', 'data-focus-key': `kept-cancel:${kind}`, 'aria-label': `Cancel: discard the ${words.name}` }, 'Cancel')
      cancel.addEventListener('click', () => {
        kept.delete(kind)
        keptSaid = false
        render()
        focusKey(null)
      })
      return h('section', { class: 'drawer-section', 'aria-labelledby': `drawer-kept-${kind}-heading`, 'data-kept': kind },
        h('h3', { id: `drawer-kept-${kind}-heading`, class: 'drawer-section-title' }, words.heading, copyTextButton(words.name, () => box.value, `copy-kept:${kind}`, options.say)),
        h('p', { id: `drawer-kept-${kind}-why`, class: 'drawer-notice', role: 'alert' }, held.why),
        box,
        h('p', { class: 'confirm-error', role: 'alert', 'data-kept-line': '' }),
        h('div', { class: 'confirm-actions' }, cancel))
    },
  })

  const actionsPart = (model: DrawerModel): Part | null => {
    const offers = model.actions.filter((offer) => offer.action !== 'resolveP3')
    if (offers.length === 0) return null
    const ask = p3Asked(model) ? null : model.actionAsk
    return {
      key: 'actions',
      sig: JSON.stringify([offers, ask === null ? null : { ...ask, reviewer: '', effect: '', comment: ask.comment === null ? null : '' }, p3Note() ? '' : actionNote, actionFail]),
      build: () => {
        if (ask !== null) return section('actions', 'Actions', actionConfirmBlock(ask))
        return section('actions', 'Actions',
          h('div', { class: 'drawer-starts' }, offers.map((offer) => {
            // an action that cannot be taken now is shown disabled, with its reason under it, as a start that cannot run is
            const reasonId = `drawer-action-reason-${offer.action}`
            const button = h('button', { type: 'button', class: 'button', disabled: offer.reason !== undefined, 'aria-describedby': offer.reason === undefined ? null : reasonId, 'data-focus-key': `action:${offer.action}` }, offer.text)
            button.addEventListener('click', () => void askAction(offer.action))
            return h('div', { class: 'drawer-start' }, button, offer.reason === undefined ? null : h('p', { id: reasonId, class: 'drawer-reason' }, offer.reason))
          })),
          h('p', { class: 'drawer-reason' }, 'Each one asks for your confirmation first and acts on GitHub under your account.'),
          actionNote === '' || p3Note() ? null : h('p', { class: 'drawer-reason', role: 'status' }, actionNote),
          actionFail === '' ? null : h('p', { class: 'confirm-error', role: 'alert' }, actionFail))
      },
    }
  }

  // the P3 findings of an approved PR of the viewer's (section 8 of DESIGN.md, Resolve P3s): whose post names them, the findings, and the two buttons, Show P3 prompt, which opens the dialog and starts nothing, and Resolve P3s in a new PR, whose confirmation shows here
  const p3Part = (model: DrawerModel, p3: P3Model): Part => {
    const ask = p3Asked(model) ? model.actionAsk : null
    return {
      key: 'p3',
      sig: JSON.stringify([p3, ask === null ? null : { ...ask, effect: '' }, p3Note() ? actionNote : '']),
      build: () => {
        if (ask !== null) return section('p3', 'P3 findings', actionConfirmBlock(ask))
        const href = safeHref(p3.postUrl)
        const show = h('button', { type: 'button', class: 'button', 'data-focus-key': 'p3-prompt', 'aria-haspopup': 'dialog' }, 'Show P3 prompt')
        show.addEventListener('click', () => {
          if (number !== null) p3Dialog.open(number, p3.prompt)
        })
        const resolve = p3.resolve
        const reasonId = 'drawer-action-reason-resolveP3'
        const start = resolve === null ? null : h('button', { type: 'button', class: 'button', disabled: resolve.reason !== undefined, 'aria-describedby': resolve.reason === undefined ? null : reasonId, 'data-focus-key': 'action:resolveP3' }, resolve.text)
        start?.addEventListener('click', () => void askAction('resolveP3'))
        return section('p3', 'P3 findings',
          h('p', { class: 'drawer-label' }, p3.line, copyTextButton('P3 findings', listText(p3.findings, true), 'copy-p3-findings', options.say)),
          h('ol', { class: 'drawer-p3-findings' }, p3.findings.map((finding) => h('li', {}, finding))),
          p3.omitted === null ? null : h('p', { class: 'drawer-reason', 'data-p3-omitted': '' }, p3.omitted),
          href === null ? null : h('p', { class: 'drawer-reason' }, h('a', { ...newTab, href }, p3.linkText)),
          h('div', { class: 'drawer-starts' },
            h('div', { class: 'drawer-start' }, show),
            start === null ? null : h('div', { class: 'drawer-start' }, start, resolve?.reason === undefined ? null : h('p', { id: reasonId, class: 'drawer-reason' }, resolve.reason))),
          h('p', { class: 'drawer-reason' }, 'Show P3 prompt only shows a prompt to copy. Resolve P3s in a new PR asks for your confirmation first, then pushes a new branch and opens a PR under your account.'),
          p3Note() ? h('p', { class: 'drawer-reason', role: 'status' }, actionNote) : null)
      },
    }
  }

  const goneNote = (text: string): Part => ({
    key: 'gone',
    sig: text,
    build: () => h('p', { class: 'drawer-gone', role: 'status' }, text),
  })

  // the run the log asked for has no card to show: the note says why, and the run's id is in it
  const askedNote = (asked: AskedRun): Part => ({
    key: 'asked',
    sig: JSON.stringify(asked),
    build: () => h('p', { class: 'drawer-gone', role: asked.state === 'error' ? 'alert' : 'status' }, asked.text),
  })

  // the running card is one element for the whole run; its parts rebuild only when what they
  // show changes, so Stop is never replaced under the pointer by a new step or a tick
  const runningCard = (model: DrawerModel, row: OpenRow): Keyed => ({
    key: 'running',
    create: () => h('section', { class: 'drawer-section drawer-card drawer-running', 'aria-labelledby': 'drawer-running-title' }),
    update: (card) => {
      const running = model.running
      const cell = row.agent
      if (running === null || cell === null || model.stop === null) return
      const stopConfirmAsk = confirm?.type === 'stop'
      const settling = stopping !== null && stopping === cell.runId
      const parts: Part[] = [
        {
          key: 'head',
          sig: JSON.stringify([running.label, running.tandem, running.runnerLabel, running.sha]),
          build: () => h('div', { class: 'drawer-run-head' },
            h('h3', { id: 'drawer-running-title', class: 'drawer-section-title drawer-run-title' },
              h('span', { class: 'agent-dot', 'aria-hidden': 'true' }),
              running.label,
              running.tandem ? tag('Tandem', 'blue') : null),
            h('p', { class: 'drawer-run-line' }, timerLine(cell, options.nowMs(), {}, running.sha), ` · ${running.runnerLabel}`)),
        },
        {
          key: 'steps',
          sig: JSON.stringify([running.steps.map((step) => [step.step, step.state]), running.stepsName]),
          build: () => h('ol', { class: 'drawer-steps', 'aria-label': running.stepsName },
            running.steps.map((step) => h('li', { class: 'drawer-step', 'data-state': step.state },
              h('span', { class: 'drawer-step-mark', 'aria-hidden': 'true' }, step.glyph),
              h('span', { class: 'drawer-step-label' }, step.label),
              h('span', { class: 'drawer-step-state' }, step.text)))),
        },
      ]
      if (running.lanes.length > 0) parts.push({
        key: 'lanes',
        sig: JSON.stringify(running.lanes),
        build: () => h('ul', { class: 'drawer-lanes', 'aria-label': 'Reviewers' },
          running.lanes.map((lane) => h('li', { class: 'drawer-lane', 'data-part': lane.part, 'data-state': lane.state },
            h('span', { class: 'drawer-step-mark', 'aria-hidden': 'true' }, lane.glyph),
            h('span', { class: 'drawer-step-label' }, lane.label),
            h('span', { class: 'drawer-step-state' }, lane.text),
            lane.note === null ? null : h('span', { class: 'drawer-lane-note' }, lane.note)))),
      })
      if (running.note !== null) {
        const note = running.note
        parts.push({
          key: 'note',
          sig: JSON.stringify(note),
          build: () => h('p', { class: 'drawer-run-note' }, h('span', { class: 'drawer-label' }, `${note.label}: `), note.note, copyTextButton('note', note.note, 'copy-run-note', options.say)),
        })
      }
      // a hermes run whose two copies of the OpenRouter key differed at its launch says so while it runs
      running.keyWarnings.forEach((warning, index) => parts.push({
        key: `key-warning-${index}`,
        sig: warning,
        build: () => h('p', { class: 'drawer-notice', 'data-key-warning': '' }, h('span', { class: 'drawer-label' }, 'Key warning: '), warning),
      }))
      parts.push(...jumpedParts(running.jumped), ...extraParts(running.extra, 'running'), ...modelsParts(running.models), ...sessionParts(running.session))
      parts.push({
        key: 'actions',
        sig: JSON.stringify([stopConfirmAsk ? ['confirm', model.stop] : settling ? 'settling' : 'buttons', cell.runId, model.stopsEnabled]),
        build: () => {
          if (stopConfirmAsk) return stopConfirmBlock(model.stop as StopModel, row)
          if (settling) {
            return h('p', { class: 'drawer-settling', role: 'status' }, openAfterStop
              ? 'Stopping the run. Its resume command appears here when it has stopped.'
              : 'Stopping the run…')
          }
          const stop = h('button', { type: 'button', class: 'button button-danger-outline', disabled: !model.stopsEnabled, 'data-focus-key': 'stop' }, 'Stop')
          const stopOpen = h('button', { type: 'button', class: 'button', disabled: !model.stopsEnabled, 'data-focus-key': 'stop-open' }, 'Stop and open')
          stop.addEventListener('click', () => askStop(false))
          stopOpen.addEventListener('click', () => askStop(true))
          return h('div', { class: 'drawer-run-actions' }, stop, stopOpen)
        },
      })
      sync(card, parts)
      // the timer's start and newest step travel with the element, which a new step does not rebuild
      for (const timer of card.querySelectorAll<HTMLElement>('[data-agent-timer]')) {
        if (cell.startedAt !== null) timer.dataset.started = cell.startedAt
        if (cell.lastStepAt === null) delete timer.dataset.stepAt
        else timer.dataset.stepAt = cell.lastStepAt
      }
      tickTimers(card, options.nowMs())
    },
  })

  // a queued review's card: what waits and since when, and one button that takes it out of the queue after asking
  const queuedCard = (model: DrawerModel, row: OpenRow): Keyed => ({
    key: 'queued',
    create: () => h('section', { class: 'drawer-section drawer-card drawer-queued', 'aria-labelledby': 'drawer-queued-title' }),
    update: (card) => {
      const queued = model.queued
      const cell = row.agent
      if (queued === null || cell === null || model.stop === null) return
      const asking = confirm?.type === 'stop'
      sync(card, [
        {
          key: 'head',
          sig: JSON.stringify([queued.label, queued.tandem, queued.runnerLabel, cell.startedAt]),
          build: () => h('div', { class: 'drawer-run-head' },
            h('h3', { id: 'drawer-queued-title', class: 'drawer-section-title drawer-run-title' },
              h('span', { class: 'agent-dot agent-dot-queued', 'aria-hidden': 'true' }),
              queued.label,
              queued.tandem ? tag('Tandem', 'blue') : null,
              tag('Queued', 'blue')),
            h('p', { class: 'drawer-run-line' }, cell.startedAt === null ? 'queued' : ageSpan(cell.startedAt, 'queued ', options.nowMs()), ` · ${queued.runnerLabel}`)),
        },
        { key: 'note', sig: JSON.stringify(queued.note), build: () => h('p', { class: 'drawer-run-note' }, queued.note) },
        ...extraParts(queued.extra, 'queued'),
        {
          key: 'actions',
          sig: JSON.stringify([asking ? ['confirm', model.stop] : 'button', cell.runId, model.stopsEnabled]),
          build: () => {
            if (asking) return stopConfirmBlock(model.stop as StopModel, row)
            const remove = h('button', { type: 'button', class: 'button button-danger-outline', disabled: !model.stopsEnabled, 'data-focus-key': 'stop' }, 'Remove from queue')
            remove.addEventListener('click', () => askStop(false))
            return h('div', { class: 'drawer-run-actions' }, remove)
          },
        },
      ])
    },
  })

  // the latest-run card's Re-read result: a button, or its confirmation once asked
  const rereadBlock = (model: DrawerModel): HTMLElement | null => {
    if (model.rereadAsk !== null) {
      const ask = model.rereadAsk
      return h('div', { class: 'confirm', role: 'group', 'aria-labelledby': 'drawer-confirm-heading' },
        h('h4', { id: 'drawer-confirm-heading', class: 'confirm-heading' }, ask.heading),
        h('p', { class: 'confirm-title' }, ask.title),
        facts([['Run', ask.detail], ['Reads', ask.reads], ['Replaces', ask.effect], ['Bound to', ask.bound]]),
        errorLine(),
        confirmActions(ask.confirm, 'primary', () => void doReread()))
    }
    const offer = model.reread
    if (offer === null) return model.rereadElsewhere === null ? null : h('p', { class: 'drawer-note', 'data-reread-elsewhere': '' }, model.rereadElsewhere)
    const button = h('button', { type: 'button', class: 'button', disabled: offer.disabled, 'data-focus-key': 'reread' }, offer.button)
    button.addEventListener('click', () => askReread())
    return h('div', { class: 'drawer-run-actions' }, button, offer.reason === null ? null : h('p', { class: 'drawer-note' }, offer.reason))
  }

  // the latest-run card's Post it: a button, or its confirmation once asked
  const postBlock = (model: DrawerModel): HTMLElement | null => {
    if (model.postAsk !== null) {
      const ask = model.postAsk
      return h('div', { class: 'confirm', role: 'group', 'aria-labelledby': 'drawer-confirm-heading' },
        h('h4', { id: 'drawer-confirm-heading', class: 'confirm-heading' }, ask.heading),
        h('p', { class: 'confirm-title' }, ask.title),
        facts([['Report', ask.report], ['Command', commandFact(ask.command)], ['On GitHub', ask.effect], ['Bound to', ask.bound]]),
        errorLine(),
        confirmActions(ask.confirm, 'primary', () => void doPost()))
    }
    const offer = model.postIt
    if (offer === null) return null
    const button = h('button', { type: 'button', class: 'button button-primary', disabled: offer.disabled, 'data-focus-key': 'post-it' }, offer.button)
    button.addEventListener('click', () => askPost())
    return h('div', { class: 'drawer-run-actions' }, button, offer.reason === null ? null : h('p', { class: 'drawer-note' }, offer.reason))
  }

  // the latest-run card's Clear mark: a button, or its confirmation once asked
  const clearMarkBlock = (model: DrawerModel): HTMLElement | null => {
    if (model.clearMarkAsk !== null) {
      const ask = model.clearMarkAsk
      return h('div', { class: 'confirm', role: 'group', 'aria-labelledby': 'drawer-confirm-heading' },
        h('h4', { id: 'drawer-confirm-heading', class: 'confirm-heading' }, ask.heading),
        h('p', { class: 'confirm-title' }, ask.title),
        facts([['Post', ask.post], ['On GitHub', ask.github], ['Clearing', ask.effect], ['Bound to', ask.bound]]),
        errorLine(),
        confirmActions(ask.confirm, 'caution', () => void doClearMark()))
    }
    const offer = model.clearMark
    if (offer === null) return null
    const button = h('button', { type: 'button', class: 'button', disabled: offer.disabled, 'data-focus-key': 'clear-mark' }, offer.button)
    button.addEventListener('click', () => askClearMark())
    return h('div', { class: 'drawer-run-actions' }, button, offer.reason === null ? null : h('p', { class: 'drawer-note' }, offer.reason))
  }

  const waitingCard = (model: DrawerModel, n: number): Part => ({
    key: 'waiting',
    sig: JSON.stringify([model.waiting, model.reread, model.rereadElsewhere, model.rereadAsk]),
    build: () => {
      const waiting = model.waiting
      return h('section', { class: 'drawer-section drawer-card drawer-waiting', 'aria-labelledby': 'drawer-waiting-title' },
        h('h3', { id: 'drawer-waiting-title', class: 'drawer-section-title' }, 'Waiting for your answer'),
        waiting === null ? null : h('div', { class: 'drawer-question' }, richText(waiting.question), copyTextButton('question', waiting.question, 'copy-question', options.say)),
        waiting === null ? null : jumpedDetail(waiting.jumped),
        waiting === null ? null : extraDetail(waiting.extra, 'waiting'),
        waiting === null ? null : modelsDetail(waiting.models),
        waiting === null ? null : recordDetail(waiting.record, 'waiting'),
        waiting === null ? null : sessionDetail(waiting.session),
        waiting === null ? null : resumeBlock(waiting.resume, waiting.copyName, n),
        rereadBlock(model))
    },
  })

  // the relevancy check's prompt, its copy control, and the button that asks the Fix session's confirmation with it; nothing is started until that confirmation's own Start
  const promptBlock = (relevancy: { prompt: NonNullable<RelevancyModel['prompt']> }, cell: AgentCell | null): HTMLElement => {
    const reasonId = 'drawer-relevancy-fix-reason'
    const fix = h('button', { type: 'button', class: 'button', disabled: relevancy.prompt.fix.disabled, 'data-focus-key': 'relevancy-fix', 'aria-describedby': relevancy.prompt.fix.reason === null ? null : reasonId }, relevancy.prompt.fix.text)
    fix.addEventListener('click', () => {
      if (cell === null || cell.runId === null || busy) return
      askStart('fix', { runId: cell.runId, text: relevancy.prompt.text })
    })
    return h('div', { class: 'drawer-relevancy-prompt' },
      h('p', { class: 'drawer-label' }, 'Fix prompt ', copyPromptButton(relevancy.prompt.text, 'copy-relevancy-prompt', options.say)),
      h('pre', { class: 'drawer-prompt mono', tabindex: '0' }, relevancy.prompt.text),
      h('div', { class: 'drawer-start' }, fix, relevancy.prompt.fix.reason === null ? null : h('p', { id: reasonId, class: 'drawer-reason' }, relevancy.prompt.fix.reason)))
  }

  // a relevancy check's verdict and reason, then the next step it points at
  const relevancyBlock = (relevancy: RelevancyModel, cell: AgentCell | null): HTMLElement =>
    h('div', { class: 'drawer-relevancy', 'data-relevancy': relevancy.verdict.toLowerCase() },
      h('p', { class: 'drawer-relevancy-reason' }, h('span', { class: 'drawer-label' }, `${relevancy.verdict}: `), relevancy.reason, relevancy.reason === '' ? null : copyTextButton('reason', relevancy.reason, 'copy-relevancy-reason', options.say)),
      relevancy.updates === null ? null : h('p', { class: 'drawer-note' }, relevancy.updates),
      relevancy.close === null ? null : h('p', { class: 'drawer-note', 'data-close-pointer': '' }, relevancy.close),
      relevancy.prompt === null ? null : promptBlock({ prompt: relevancy.prompt }, cell))

  const resultCard = (model: DrawerModel, n: number): Part => ({
    key: 'result',
    sig: JSON.stringify([model.result === null ? null : { ...model.result, finishedAt: model.result.finishedAt !== null }, model.reread, model.rereadElsewhere, model.rereadAsk, model.postIt, model.postAsk, model.clearMark, model.clearMarkAsk]),
    build: () => {
      const result = model.result
      if (result === null) return h('section')
      const parts = result.facts.map((fact) => h('div', { class: 'drawer-fact' },
        h('dt', {}, fact.label),
        h('dd', {}, fact.href === null ? fact.value : h('a', { ...newTab, href: fact.href }, fact.value))))
      // a Fix CI run's block is a Fix session's, with its failing checks in place of the requests and the lines only it has
      const ci = result.fixCi
      const fix = result.fix ?? ci
      if (fix !== null) {
        parts.push(h('div', { class: 'drawer-fact' }, h('dt', {}, ci === null ? 'Requests' : 'Failing checks'), h('dd', {}, fix.requests)))
        if (fix.outcomes !== null) parts.push(h('div', { class: 'drawer-fact' }, h('dt', {}, 'Outcome'), h('dd', {}, fix.outcomes)))
        if (ci?.addressed != null) parts.push(h('div', { class: 'drawer-fact' }, h('dt', {}, 'Fixed'), h('dd', {}, ci.addressed)))
        if (ci != null && ci.flaky.length > 0) {
          parts.push(h('div', { class: 'drawer-fact', 'data-fix-ci': 'flaky' }, h('dt', {}, 'Flaky or infrastructure, not re-run', copyTextButton('flaky checks', listText(ci.flaky), 'copy-flaky', options.say)), h('dd', {},
            h('ul', { class: 'drawer-checks' }, ci.flaky.map((line) => h('li', {}, line))))))
        }
        if (ci != null && ci.tooling.length > 0) {
          parts.push(h('div', { class: 'drawer-fact', 'data-fix-ci': 'tooling' }, h('dt', {}, 'Tooling fixes needed', copyTextButton('tooling fixes', listText(ci.tooling), 'copy-tooling', options.say)), h('dd', {},
            h('ul', { class: 'drawer-checks' }, ci.tooling.map((line) => h('li', {}, line))))))
        }
        if (fix.checks.length > 0) {
          parts.push(h('div', { class: 'drawer-fact' }, h('dt', {}, 'Checks'), h('dd', {},
            h('ul', { class: 'drawer-checks' }, fix.checks.map((check) => h('li', {},
              h('code', { class: 'mono' }, check.name), ' ', h('span', { class: `agent-text tone-text-${check.tone}` }, check.text)))))))
        }
      }
      return h('section', { class: 'drawer-section drawer-card drawer-result', 'aria-labelledby': 'drawer-result-title' },
        h('h3', { id: 'drawer-result-title', class: 'drawer-section-title' }, result.stale === null ? 'Latest run' : 'Last run'),
        h('p', { class: 'drawer-result-text' },
          h('span', { class: `agent-text tone-text-${result.tone}` }, result.text),
          result.finishedAt === null ? null : h('span', { class: 'drawer-meta' }, ' · ', ageSpan(result.finishedAt, 'finished ', options.nowMs())),
          result.commit === null ? null : h('span', { class: 'drawer-meta' }, ' · ', safeHref(result.commit.href) === null
            ? h('code', { class: 'mono' }, result.commit.short)
            : h('a', { ...newTab, class: 'mono', href: safeHref(result.commit.href), 'aria-label': `Commit ${result.commit.short} on GitHub` }, result.commit.short),
          result.commit.moved && result.stale === null ? ' (head has moved)' : null),
          h('span', { class: 'drawer-meta' }, ` · ${result.runnerLabel}`),
          result.cost === null ? null : h('span', { class: 'drawer-meta' }, ` · ${result.cost}`)),
        result.note === null ? null : h('p', { class: 'drawer-note' }, result.note, copyTextButton('note', result.note, 'copy-result-note', options.say)),
        result.keyWarnings.map((warning) => h('p', { class: 'drawer-notice', 'data-key-warning': '' }, h('span', { class: 'drawer-label' }, 'Key warning: '), warning)),
        jumpedDetail(result.jumped),
        extraDetail(result.extra, 'result'),
        modelsDetail(result.models),
        recordDetail(result.record, 'result'),
        sessionDetail(result.session),
        result.retry === null ? null : retryBlock(result.retry),
        result.notPosted === null ? null : h('p', { class: 'drawer-notice', 'data-post-not-made': '' }, result.notPosted),
        result.byHand === null ? null : h('p', { class: 'drawer-note', 'data-by-hand': '' }, result.byHand),
        result.stale === null ? null : h('p', { class: 'drawer-note' }, result.stale),
        result.ready === null ? null : h('p', { class: 'drawer-note', 'data-ready-pointer': '' }, result.ready),
        result.relevancy === null ? null : relevancyBlock(result.relevancy, latest()),
        fix?.pushed == null ? null : h('div', { class: 'drawer-pushed' },
          h('p', { class: 'drawer-label' }, 'Pushed to ', h('code', { class: 'mono' }, fix.pushed.branch), fix.pushed.commits.length === 0 ? null : copyTextButton('commits', fix.pushed.commits.map((commit) => `${commit.sha} ${commit.subject}`).join('\n'), 'copy-commits', options.say)),
          h('ul', { class: 'drawer-commits' }, fix.pushed.commits.map((commit) => h('li', {},
            h('code', { class: 'mono drawer-commit-sha' }, commit.sha), ' ', h('span', {}, commit.subject))))),
        fix?.newPr == null ? null : h('p', { class: 'drawer-label', 'data-new-pr': '' }, safeHref(fix.newPr.url) === null
          ? fix.newPr.text
          : h('a', { ...newTab, href: safeHref(fix.newPr.url) }, fix.newPr.text)),
        parts.length === 0 ? null : h('dl', { class: 'drawer-facts' }, parts),
        ci?.stale == null ? null : h('p', { class: 'drawer-note', 'data-fix-ci': 'stale' }, ci.stale),
        fix?.worktree == null ? null : h('p', { class: 'drawer-notice' }, fix.worktree),
        fix?.report == null ? null : resultReportButton(fix.report.name, fix.report.openName),
        result.report === null ? null : resultReportButton(result.report.name, result.report.openName),
        postBlock(model),
        clearMarkBlock(model),
        resumeBlock(result.resume, result.copyName, n),
        rereadBlock(model))
    },
  })

  // the report panel opens a report by its file name; focus comes back to this button
  const resultReportButton = (name: string, label: string): HTMLButtonElement => {
    const key = `result-report:${name}`
    const button = h('button', { type: 'button', class: 'button button-small', 'aria-label': label, title: label, 'data-focus-key': key }, 'Open report')
    button.addEventListener('click', () => options.reports.open(name, key))
    return button
  }

  const listState = (what: string, state: string, message: string | null, retry: () => void): Node | null => {
    if (state === 'loading') return h('p', { class: 'muted', role: 'status' }, `Loading ${what}…`)
    if (state !== 'error') return null
    const again = h('button', { type: 'button', class: 'button button-small' }, 'Try again')
    again.addEventListener('click', retry)
    return h('div', { class: 'drawer-list-error' }, h('p', { class: 'confirm-error', role: 'alert' }, message ?? ''), again)
  }

  // the PR's link to its sweep: the sweep's report is the group-level one, beside this PR's own
  const sweepPart = (link: SweepLink): Part => ({
    key: 'sweep',
    sig: JSON.stringify(link),
    build: () => {
      const open = h('button', { type: 'button', class: 'button button-small', 'aria-label': link.name, title: link.tip, 'data-focus-key': 'sweep-open' },
        svg([['path', { d: 'M19.5 3.5l-7 7' }], ['path', { d: 'M13.5 9.5l1 1' }], ['path', { d: 'M12 10c-3-.5-6 1.5-7 5l-1.5 5.5L9 19c3-1 5-4 4.5-7' }], ['path', { d: 'M7.5 15.5l1.5 3' }]], { size: 14, stroke: '2.2' }),
        ' Open the sweep')
      open.addEventListener('click', () => options.openSweep(link))
      return section('sweep', 'Dependabot sweep',
        h('p', {}, link.text),
        open)
    },
  })

  const runsPart = (model: DrawerModel): Part => ({
    key: 'runs',
    sig: JSON.stringify([model.runs.state, model.runs.message, model.closed?.noRuns ?? null, model.runs.rows.map((row) => ({ ...row, startedAt: '' }))]),
    build: () => section('runs', 'Previous runs',
      listState('runs', model.runs.state, model.runs.message, () => void loadRuns()),
      model.runs.state === 'ready' && model.runs.rows.length === 0 ? h('p', { class: 'muted' }, model.closed?.noRuns ?? 'No earlier runs.') : null,
      model.runs.rows.length === 0 ? null : h('ul', { class: 'drawer-list' },
        model.runs.rows.map((row) => h('li', { class: 'drawer-item' },
          h('span', { class: 'drawer-item-main' },
            h('span', { class: 'drawer-item-name' }, row.label),
            tag(row.text, row.tone)),
          h('span', { class: 'drawer-item-meta' },
            `${row.runner} · `, ageSpan(row.startedAt, 'started ', options.nowMs()), row.cost === null ? '' : ` · ${row.cost}`),
          jumpedDetail(row.jumped),
          extraDetail(row.extra, `run-${row.id}`, ` of run ${row.id}`),
          modelsDetail(row.models),
          recordDetail(row.record, `run-${row.id}`, ` of run ${row.id}`),
          sessionDetail(row.session))))),
  })

  // the PR's auto-review runs (section 10, In the UI), under their own heading and only when there are some; each time is an age that moves in place
  // the post button's confirmation, in the list under the run it is about: the form, the report, the login, the CI state, and, when the head has moved, the sentence naming both heads
  const storedBlock = (ask: StoredAskModel): HTMLElement =>
    h('div', { class: 'confirm', role: 'group', 'aria-labelledby': 'drawer-confirm-heading' },
      h('h4', { id: 'drawer-confirm-heading', class: 'confirm-heading' }, ask.heading),
      h('p', { class: 'confirm-title' }, ask.title),
      ask.headMoved === null ? null : h('p', { class: 'confirm-moved', 'data-stored-moved': '' }, ask.headMoved),
      facts([['Report', ask.report], ['Command', commandFact(ask.command)], ['On GitHub', ask.effect], ['CI', ask.ci], ['Bound to', ask.bound]]),
      errorLine(),
      confirmActions(ask.confirm, 'primary', () => void doStoredPost(), ask.fresh))

  const storedButtons = (stored: StoredButtonsModel): HTMLElement =>
    h('div', { class: 'drawer-run-actions' },
      stored.buttons.map((button, index) => {
        const element = h('button', { type: 'button', class: `button ${index === 0 ? 'button-primary' : ''}`.trim(), disabled: stored.disabled, 'data-stored-form': button.form, 'data-focus-key': `stored:${button.form}` }, button.text)
        element.addEventListener('click', () => askStoredPost(button.form))
        return element
      }),
      stored.reason === null ? null : h('p', { class: 'drawer-note' }, stored.reason))

  const autoRunsPart = (model: DrawerModel): Part => ({
    key: 'auto-runs',
    sig: JSON.stringify([model.autoRuns, model.storedAsk]),
    build: () => section('auto-runs', 'Auto-review',
      h('ul', { class: 'drawer-list' },
        model.autoRuns.map((row) => h('li', { class: 'drawer-item', title: row.note },
          h('span', { class: 'drawer-item-main' },
            h('span', { class: 'drawer-item-name' }, row.reason),
            tag(row.text, row.tone)),
          h('span', { class: 'drawer-item-meta' }, row.sha === null ? '' : `${row.sha} · `, row.posted),
          row.why === null ? null : h('span', { class: 'drawer-item-meta' }, row.why),
          sessionDetail(row.session),
          h('span', { class: 'drawer-item-meta' },
            row.queuedAt === null ? null : ageSpan(row.queuedAt, 'queued ', options.nowMs()),
            row.startedAt === null ? null : ' · ',
            row.startedAt === null ? null : ageSpan(row.startedAt, 'started ', options.nowMs()),
            row.finishedAt === null ? null : ' · ',
            row.finishedAt === null ? null : ageSpan(row.finishedAt, 'finished ', options.nowMs())),
          row.stored === null ? null : model.storedAsk !== null && model.storedAsk.runId === row.stored.runId ? storedBlock(model.storedAsk) : storedButtons(row.stored))))),
  })

  const openReport: OpenReport = (opens, key) => options.reports.open(opens.name, key, opens.storedId)

  // the PR's reports, wherever each is: one row per report or post, a review in tandem's with its reviewers under it (section 8 of DESIGN.md, Drawer, Reports)
  const reportsPart = (model: DrawerModel): Part => ({
    key: 'reports',
    // a report rewritten under the same name (a second Fix session's FIX-<n>.md) has a new time, so it rebuilds
    sig: JSON.stringify([model.reports.state, model.reports.message, model.reports.rows]),
    build: () => section('reports', 'Reports',
      listState('reports', model.reports.state, model.reports.message, () => void loadReports()),
      model.reports.state === 'ready' && model.reports.rows.length === 0 ? h('p', { class: 'muted' }, 'No reports for this PR.') : null,
      model.reports.rows.length === 0 ? null : h('ul', { class: 'drawer-list' },
        model.reports.rows.map((row) => h('li', { class: 'drawer-item', 'data-report': row.key },
          h('span', { class: 'drawer-item-main' },
            sourceIcon(row),
            h('span', { class: 'drawer-item-name' }, row.kind),
            row.verdict === null ? null : chip(row.verdict),
            row.chips.map(chip),
            entryControl(row, openReport)),
          h('span', { class: 'drawer-item-meta' }, entryAge(row.at, options.nowMs()), ` · ${row.commit} · `, postedPart(row)),
          row.file === null ? null : h('span', { class: 'drawer-item-meta mono' }, row.file),
          row.model === null ? null : h('span', { class: 'drawer-item-meta' }, `${row.model.term}: ${row.model.text}`),
          reviewersPart(row, openReport))))),
  })

  // the owning session's last line and age, the newest session linked to the PR
  const ownerPart = (session: SessionListing): Part => {
    const line = owningLine(session, options.nowMs())
    return { key: 'owner', sig: `${session.key}\n${line.getAttribute('title') ?? ''}\n${line.textContent ?? ''}`, build: () => section('owner', 'Session', owningLine(session, options.nowMs())) }
  }

  // a delivery that waits for a busy session, with the button that ends the wait, or the last one that waited and did not start, with why
  const waitPart = (notice: { text: string, stop: boolean }): Part => ({
    key: 'context-wait',
    sig: JSON.stringify([notice, stoppingWait, waitError]),
    build: () => {
      const stop = notice.stop ? h('button', { type: 'button', class: 'button button-small', 'data-focus-key': 'context-stop', disabled: stoppingWait }, 'Stop waiting') : null
      stop?.addEventListener('click', () => void stopWait())
      return h('div', { class: 'drawer-note', role: 'status', 'data-context-wait': '' }, h('p', {}, notice.text), stop, waitError === '' ? null : h('p', { class: 'warn-text', role: 'alert' }, waitError))
    },
  })

  // the PR's handoffs, each opening in the report panel with its note when it was written at an older head, and Write handoff on an open PR
  const handoffsPart = (writable: boolean): Part => {
    const list = handoffs.state === 'ready' ? handoffs.list : null
    const rows = list === null ? [] : handoffRows(list)
    const write = writeModel(list)
    return {
      key: 'handoffs',
      sig: JSON.stringify([handoffs.state, handoffs.state === 'error' ? handoffs.message : null, rows, write, writable, handoffBusy, handoffNote]),
      build: () => {
        const button = h('button', { type: 'button', class: 'button button-small', 'data-focus-key': 'handoff-write', title: write.text }, handoffBusy ? 'Starting…' : write.label)
        button.disabled = write.disabled || handoffBusy
        button.addEventListener('click', () => void writeHandoff())
        return section('handoffs', 'Handoffs',
          listState('handoffs', handoffs.state, handoffs.state === 'error' ? handoffs.message : null, () => void loadHandoffs()),
          writable && list !== null ? h('div', { class: 'drawer-handoff-write' }, button, h('p', { class: 'muted' }, write.text)) : null,
          write.failure === null ? null : h('p', { class: 'drawer-notice', role: 'alert' }, write.failure),
          handoffNote === '' ? null : h('p', { class: 'drawer-note', role: 'status' }, handoffNote),
          list !== null && rows.length === 0 ? h('p', { class: 'muted' }, 'No handoff is stored for this PR.') : null,
          rows.length === 0 ? null : h('ul', { class: 'drawer-list' },
            rows.map((row) => {
              const key = `handoff:${row.id}`
              const open = h('button', { type: 'button', class: 'button button-small', 'aria-label': row.openName, title: row.openName, 'data-focus-key': key }, 'Open')
              open.addEventListener('click', () => options.reports.openHandoff(row.id, row.name, key))
              const older = row.older === null ? null : tag(row.older.text, row.older.tone)
              if (older !== null) older.setAttribute('title', row.older!.title)
              return h('li', { class: 'drawer-item', 'data-handoff': String(row.id) },
                h('span', { class: 'drawer-item-main' },
                  h('span', { class: 'drawer-item-name' }, row.name),
                  tag(row.kind.text, row.kind.tone),
                  older,
                  open),
                h('span', { class: 'drawer-item-meta' }, ageSpan(row.createdAt, '', options.nowMs()), row.facts === '' ? '' : ` · ${row.facts}`))
            })))
      },
    }
  }

  // ---- the read-only form on a Closed row ----

  const closedPart = (shut: ClosedModel): Part => ({
    key: 'closed',
    sig: JSON.stringify([shut.note, shut.facts, shut.last, shut.lastNote]),
    build: () => section('closed', 'Closed',
      h('p', { class: 'muted', role: 'status' }, shut.note),
      h('dl', { class: 'drawer-facts' }, shut.facts.map(([label, value]) => h('div', { class: 'drawer-fact' }, h('dt', {}, label), h('dd', {}, value)))),
      listState('last readings', shut.last.state, shut.last.message, () => void loadLast()),
      shut.lastNote === null ? null : h('p', { class: 'muted' }, shut.lastNote)),
  })

  const emptyPart = (text: string): Part => ({
    key: 'empty',
    sig: text,
    build: () => h('p', { class: 'muted' }, text),
  })

  // ---- drawing ----

  // the row's cell, or for a PR that left the open tables the newest run read from the server; or the stack review the drawer follows, in either
  const shownCell = (): AgentCell | null => {
    if (number === null || last === null) return null
    return followedCell(last.agent, options.rowOf(number) !== undefined, runs, followed, review)
  }

  const latest = (): AgentCell | null => cellOfRun(shownCell(), runs, shown)

  const current = (): DrawerModel | null => {
    if (number === null || last === null) return null
    const cell = latest()
    return withContexts(withProvider(drawerModel({ row: cell === last.agent ? last : { ...last, agent: cell }, open: options.rowOf(number) !== undefined, runs, reports, confirm, people: people ?? [], asked: askedRun(shownCell(), runs, shown, number), closed: closed === null ? null : { row: closed, last: held, nowMs: options.nowMs() }, olderRun: options.rowOf(number) !== undefined && cell !== last.agent, reviewRead: review.state === 'ready' }), context, confirm, cell), context, cell?.runId ?? null)
  }

  const render = (): void => {
    const model = current()
    const cell = latest()
    const row = last === null ? null : cell === last.agent ? last : { ...last, agent: cell }
    if (model === null || row === null || number === null) return
    const active = document.activeElement
    const focusedKey = active instanceof HTMLElement && root.contains(active) ? active.dataset.focusKey ?? 'heading' : null
    const scroll = body.scrollTop
    // a patch may rebuild the confirmation while the box is being typed in, which must not move the caret
    const caret = active instanceof HTMLTextAreaElement && root.contains(active) ? [active.selectionStart, active.selectionEnd] as const : null
    // after focus is noted, so focus on a back button that goes moves to the heading, as for any part that goes
    backButton.show(back?.anchor ?? null)

    setText(headingLink, `#${model.header.number}`)
    const href = safeHref(model.header.url)
    if (href === null) headingLink.removeAttribute('href')
    else if (headingLink.getAttribute('href') !== href) headingLink.setAttribute('href', href)
    setText(titleLine, model.header.title)
    setText(authorLine, model.header.author)
    setText(refsLine, model.header.refs)

    const items: (Part | Keyed)[] = []
    const switcher = options.switcher?.(number) ?? null
    if (switcher !== null) items.push({ key: 'switcher', sig: switcher.sig, build: switcher.build })
    items.push(...[...kept].map(([kind, held]) => keptPart(kind, held)))
    const next = nextPart(model, number)
    if (next !== null) items.push(next)
    if (model.gone !== null) items.push(goneNote(model.gone))
    if (owner.state === 'ready' && owner.session !== null) items.push(ownerPart(owner.session))
    const waits = waitNotice(context)
    if (waits !== null && model.closed === null) items.push(waitPart(waits))
    if (model.closed === null) items.push(startPart(model))
    else items.push(closedPart(model.closed))
    const actions = actionsPart(model)
    if (actions !== null) items.push(actions)
    if (model.p3 !== null) items.push(p3Part(model, model.p3))
    else p3Dialog.close()
    if (model.asked !== null) items.push(askedNote(model.asked))
    if (model.card === 'queued') items.push(queuedCard(model, row))
    else if (model.card === 'running') items.push(runningCard(model, row))
    else if (model.card === 'waiting') items.push(waitingCard(model, number))
    else if (model.card === 'result') items.push(resultCard(model, number))
    const sweepLink = options.sweepLink(number)
    if (sweepLink !== null) items.push(sweepPart(sweepLink))
    if (model.autoRuns.length > 0) items.push(autoRunsPart(model))
    if (model.closed?.empty != null) items.push(emptyPart(model.closed.empty))
    else items.push(...model.closed === null ? [runsPart(model), reportsPart(model), handoffsPart(model.gone === null)] : [reportsPart(model), runsPart(model), handoffsPart(false)])
    sync(body, items)

    refreshAges(root, options.nowMs())
    paintConfirm()
    if (body.scrollTop !== scroll) body.scrollTop = scroll
    // a rebuilt control gets focus back; one that is gone sends it to the heading, so it is
    // never dropped on the page behind
    if (focusedKey !== null && (document.activeElement === null || document.activeElement === document.body)) {
      focusKey(focusedKey === 'heading' ? null : focusedKey)
      if (caret !== null && document.activeElement instanceof HTMLTextAreaElement) document.activeElement.setSelectionRange(caret[0], caret[1])
    }
    if (keptScroll) {
      keptScroll = false
      root.querySelector<HTMLElement>('[data-kept]')?.scrollIntoView({ block: 'nearest' })
    }
  }

  // ---- data ----

  const loadRuns = async (): Promise<void> => {
    const n = number
    if (n === null) return
    void loadContext()
    runsRequest += 1
    const mine = runsRequest
    const answer = await getJson<RunView[]>(`/api/prs/${n}/runs`)
    if (mine !== runsRequest || n !== number) return
    runs = answer.ok && Array.isArray(answer.value)
      ? { state: 'ready', items: answer.value }
      : { state: 'error', message: loadErrorText('runs', answer.status, answer.ok ? null : answer.error) }
    followGone(n)
    settleStop(latest())
    dropStaleConfirm()
    render()
  }

  // a PR that left the open tables sends no more patches: while its newest run is still going the
  // runs are read again, and when it ends the reports are, once
  const followGone = (n: number): void => {
    clearTimeout(poll)
    if (options.rowOf(n) !== undefined) {
      goneRunning = false
      return
    }
    const newest = runs.state === 'ready' ? runs.items[0] : undefined
    if (newest?.status === 'running') {
      goneRunning = true
      poll = setTimeout(() => void loadRuns(), 3_000)
    } else if (goneRunning) {
      goneRunning = false
      void loadReports()
    }
  }

  const unfollow = (): void => {
    followed = null
    review = { state: 'loading' }
    reviewSeen = ''
    reviewRequest += 1
    reviewGoing = false
    clearTimeout(reviewPoll)
  }

  const reviewKey = (of: Followed): string => refetchReviewKey(last?.agent ?? null, options.rowOf(of.from)?.agent ?? null)

  const follow = (next: Followed): void => {
    unfollow()
    followed = next
    reviewSeen = reviewKey(next)
    void loadReview()
  }

  // the followed stack review, read from the runs of the PR it was started from. A read that a later one, another review, or another PR overtook changes nothing
  const loadReview = async (): Promise<void> => {
    if (followed === null) return
    reviewRequest += 1
    const mine = reviewRequest
    const answer = await getJson<RunView[]>(`/api/prs/${followed.from}/runs`)
    if (mine !== reviewRequest || followed === null || number === null) return
    review = answer.ok && Array.isArray(answer.value)
      ? { state: 'ready', items: answer.value }
      : { state: 'error', message: loadErrorText('runs', answer.status, answer.ok ? null : answer.error) }
    clearTimeout(reviewPoll)
    const run = followedRun(followed, review)
    // no patch of this PR's says the review moved, so it is read again while it is going, and after a read that failed. A waiting one is read when the page's row of the PR it was started from changes, and on the timer too once that PR has no row to say so
    const unwatched = run?.status === 'needsInput' && options.rowOf(followed.from) === undefined
    if (review.state === 'error' || run?.status === 'running' || run?.status === 'queued' || unwatched) reviewPoll = setTimeout(() => void loadReview(), 3_000)
    if (run !== undefined && reviewCovers(run)) reviewGoing = true
    else if (review.state === 'ready' && reviewGoing) {
      reviewGoing = false
      void loadReports()
    }
    const cell = shownCell()
    // a later read that fails shows the card as this one left it
    if (run !== undefined && cell?.runId === run.id) followed = { ...followed, held: cell }
    // the review is no longer among them (the page shows another repository, say): there is nothing to show of it
    else if (run === undefined && review.state === 'ready' && followed.stopped) unfollow()
    settleStop(latest())
    dropStaleConfirm()
    render()
  }

  // which stack review to follow, if any: the one a PR's cell held as it left the open tables, or the one Stop and open stopped, until a newer run takes the cell
  const settleFollowed = (gone: boolean): void => {
    if (last === null) return
    if (followed !== null && (followSuperseded(last.agent, followed) || (!gone && !followed.stopped))) unfollow()
    const covering = gone && followed === null ? followedOf(last.agent, false) : null
    if (covering !== null) follow(covering)
    if (followed === null) return
    const key = reviewKey(followed)
    if (key === reviewSeen) return
    reviewSeen = key
    void loadReview()
  }

  const loadOwner = async (): Promise<void> => {
    const n = number
    if (n === null) return
    ownerRequest += 1
    const mine = ownerRequest
    const answer = await getJson<{ sessions?: SessionListing[] }>(sessionsOfPrRoute(n))
    if (mine !== ownerRequest || n !== number) return
    // a failed read shows no line rather than a wrong one, and keeps a line already read
    if (answer.ok && Array.isArray(answer.value?.sessions)) owner = { state: 'ready', session: answer.value.sessions[0] ?? null }
    render()
  }

  // what a Fix session, Update branch, or Resolve conflicts would start in, what waits, and what each run ran in: read for the viewer's own open PRs alone, which are the ones that offer them, and again every few seconds while a delivery waits
  const loadContext = async (): Promise<void> => {
    const n = number
    if (n === null || options.rowOf(n)?.section !== 'mine') return
    contextRequest += 1
    const mine = contextRequest
    clearTimeout(contextPoll)
    const answer = await getJson<ContextAnswer>(`/api/prs/${n}/context`)
    if (mine !== contextRequest || n !== number) return
    context = answer.ok && answer.value !== null && Array.isArray(answer.value.starts) ? { state: 'ready', answer: answer.value } : { state: 'error' }
    if (context.state === 'ready' && context.answer.waiting !== null) contextPoll = setTimeout(() => void loadContext(), 10_000)
    render()
  }

  const stopWait = async (): Promise<void> => {
    const n = number
    if (n === null || stoppingWait) return
    stoppingWait = true
    waitError = ''
    render()
    const answer = await sendRun(stopWaitRequest(n, options.token))
    if (n !== number) return
    stoppingWait = false
    // nothing left to stop is no failure: it started or ended meanwhile, and the read says which
    waitError = answer.ok || answer.status === 404 ? '' : actionRefusalText(answer.status, answer.error)
    await loadContext()
  }

  const loadHandoffs = async (): Promise<void> => {
    const n = number
    if (n === null) return
    handoffsRequest += 1
    const mine = handoffsRequest
    clearTimeout(handoffPoll)
    const answer = await getJson<HandoffList>(`/api/prs/${n}/handoffs`)
    if (mine !== handoffsRequest || n !== number) return
    handoffs = answer.ok && answer.value !== null && Array.isArray(answer.value.handoffs) && typeof answer.value.offer === 'object' && answer.value.offer !== null
      ? { state: 'ready', list: answer.value }
      : { state: 'error', message: loadErrorText('handoffs', answer.status, answer.ok ? null : answer.error) }
    if (handoffs.state === 'ready' && handoffs.list.write?.state === 'writing') handoffPoll = setTimeout(() => void loadHandoffs(), 5_000)
    render()
  }

  const writeHandoff = async (): Promise<void> => {
    const n = number
    if (n === null || handoffBusy) return
    handoffBusy = true
    handoffNote = ''
    render()
    const request = writeHandoffRequest(n, options.token)
    const answer = await sendRun(request)
    handoffBusy = false
    if (n !== number) return
    handoffNote = writeAnswerText(answer.status, answer.ok ? null : answer.error)
    options.say(handoffNote)
    await loadHandoffs()
  }

  const loadReports = async (): Promise<void> => {
    const n = number
    if (n === null) return
    void loadHandoffs()
    void loadOwner()
    await loadReportList()
  }

  // the reports list alone; of reads that overlap, only the newest begun is shown
  const loadReportList = async (): Promise<void> => {
    const n = number
    if (n === null) return
    reportsRequest += 1
    const mine = reportsRequest
    const answer = await getJson<ReportEntry[]>(`/api/prs/${n}/reports`)
    if (mine !== reportsRequest || n !== number) return
    reports = answer.ok && Array.isArray(answer.value)
      ? { state: 'ready', items: answer.value }
      : { state: 'error', message: loadErrorText('reports', answer.status, answer.ok ? null : answer.error) }
    render()
  }

  // what the cache last held of the closed PR: read once when its Closed row opens, since nothing more of it is ever fetched
  const loadLast = async (): Promise<void> => {
    const n = number
    if (n === null || closed === null) return
    lastRequest += 1
    const mine = lastRequest
    held = { state: 'loading' }
    const answer = await getJson<{ last: LastReadings | null }>(`/api/prs/${n}/last`)
    if (mine !== lastRequest || n !== number || closed === null) return
    held = answer.ok
      ? { state: 'ready', value: answer.value.last }
      : { state: 'error', message: loadErrorText('the last readings', answer.status, answer.error) }
    last = closedDrawerRow(closed, held.state === 'ready' ? held.value : null)
    render()
  }

  // the read-only form takes over the drawer, whatever it showed of this PR before
  const showClosed = (row: ClosedRow): void => {
    closed = row
    last = closedDrawerRow(row, null)
    shown = null
    unfollow()
    back = null
    confirm = null
    confirmFrom = null
    error = ''
    actionNote = ''
    actionFail = ''
    void loadLast()
  }

  // a stop the server accepted is over when the row's run is no longer running
  const settleStop = (cell: AgentCell | null): void => {
    if (stopping === null || number === null) return
    if (cell !== null && cell.runId === stopping && cell.status === 'running') return
    const stopped = stopping
    stopping = null
    const wanted = openAfterStop && cell?.runId === stopped
    openAfterStop = false
    // a newer run took the card meanwhile: its resume command is not the stopped run's
    if (!wanted) return
    options.say(resumeReadyText(number, cell?.resume != null))
    render()
    if (byKey('copy-resume') !== null) focusKey('copy-resume')
  }

  // what the owner typed in the open confirmation and has not sent: special instructions, hidden box or not, or an edited closing comment, one cleared included; null when it holds none
  const typedBox = (): { kind: KeptKind, offered: string, text: string } | null => {
    const box = confirm?.type === 'start' ? { kind: 'special' as const, offered: '', text: confirm.extraText ?? '' }
      : confirm?.type === 'action' && confirm.action === 'close' ? { kind: 'comment' as const, offered: commentWas, text: confirm.comment ?? '' } : null
    return box !== null && editedFrom(box.offered, box.text) ? box : null
  }
  const unsent = (): boolean => typedBox() !== null || [...kept.values()].some((held) => editedFrom(held.offered, held.text))

  // the start of the open confirmation as it is offered now
  const askedOption = () => {
    const cell = latest()
    return cell === null || confirm?.type !== 'start' ? undefined : optionOf(cell, confirm.kind)
  }
  // the open confirmation holds instructions for a box its start no longer has, so Start would leave them out without a word
  const boxGone = (): boolean => {
    const option = askedOption()
    return typedBox()?.kind === 'special' && option !== undefined && option.extraInstructions === undefined
  }

  // why a confirmation with typed text ended
  const whyDropped = (asked: Confirm): string => {
    if (number !== null && options.rowOf(number) === undefined) return `${goneText(number)}, so this can no longer be sent.`
    if (asked.type === 'action') return 'Close PR no longer stands as it was asked: the PR or its relevancy check has changed.'
    const option = askedOption()
    if (option === undefined) return 'This start is no longer offered.'
    if (option.unavailable !== null) return `${option.label} cannot be started now. ${sentence(option.unavailable)}`
    return option.extraInstructions === undefined ? `${option.label} no longer takes special instructions.` : `${option.label} no longer stands as it was asked.`
  }

  // a confirmation that can no longer be built (its run ended, its start vanished or no longer takes the instructions typed for it, the PR left)
  // is dropped, so a later Escape is not swallowed and a later run shows nothing nobody asked for. Text typed in it is kept, with why it was not sent
  const dropStaleConfirm = (): void => {
    if (confirm === null || busy) return
    const live = number === null ? undefined : options.rowOf(number)
    if (confirm.type === 'action') {
      if (last !== null && actionBound(confirm, last, live !== undefined, options.repo(), options.viewer())) return
    } else if (!boxGone() && confirmHolds(confirm, latest(), live !== undefined) && (confirm.type !== 'reread' || (last !== null && rereadBound(confirm, last, options.repo())))) {
      return
    }
    const box = typedBox()
    if (box !== null) {
      const refusal = error === '' || error === keptText ? '' : `${error} `
      kept.set(box.kind, { offered: box.offered, text: box.text, why: `${refusal}${whyDropped(confirm)}` })
      keptScroll = true
    }
    confirm = null
    confirmFrom = null
    error = ''
  }

  // a refusal of a confirmation that ended while its request was on its way: with text typed in it, the text is kept with the refusal
  const keepsRefused = (): boolean => {
    if (typedBox() === null) return false
    dropStaleConfirm()
    if (confirm !== null) return false
    render()
    return true
  }


  const asking = (): boolean => p3Dialog.isOpen() || confirm !== null

  const slideOut = slideOutsOf(document).create({
    root,
    heading,
    closed: () => {
      p3Dialog.close()
      clearTimeout(contextPoll)
      clearTimeout(handoffPoll)
      handoffsRequest += 1
      number = null
      last = null
      closed = null
      lastRequest += 1
      shown = null
      back = null
      backButton.show(null)
      confirm = null
      kept.clear()
      keptSaid = false
      busy = false
      actionNote = ''
      actionFail = ''
      stopping = null
      openAfterStop = false
      unfollow()
      clearTimeout(poll)
      goneRunning = false
      runsRequest += 1
      reportsRequest += 1
      options.closed?.()
    },
    // the prompt dialog is topmost while it is open, then a confirmation, which goes only when nothing in it would be lost
    escape: () => {
      if (p3Dialog.isOpen()) p3Dialog.close()
      else if (confirm !== null && !busy && typedBox() === null) cancelConfirm()
      else return false
      return true
    },
    asking,
    busy: () => number !== null && busy,
    unsent,
    keep: () => {
      if (typedBox() !== null) error = keptText
      else keptSaid = true
      paintConfirm()
    },
  })
  const close = (): void => slideOut.close()

  const update = (): void => {
    if (number === null) return
    const live = options.rowOf(number)
    if (live !== undefined) {
      last = live
      // reopened: the open form, which reads its own runs and reports
      closed = null
      lastRequest += 1
    } else if (closed !== null) {
      closed = options.closedOf?.(number) ?? closed
      last = closedDrawerRow(closed, held.state === 'ready' ? held.value : null)
    }
    if (last === null) return
    const gone = live === undefined
    settleFollowed(gone)
    if (gone !== seen.gone) {
      seen = { ...seen, gone }
      // the feed can no longer say what the run did: read the newest run and the reports now
      if (gone) {
        void loadRuns()
        void loadReports()
      } else {
        clearTimeout(poll)
        goneRunning = false
      }
    }
    if (!gone) {
      const keys = refetchKeys(last.agent)
      if (keys.runs !== seen.runs) {
        seen = { ...seen, runs: keys.runs }
        void loadRuns()
      }
      const list = reportListKey(last)
      if (keys.reports !== seen.reports) {
        seen = { ...seen, reports: keys.reports, list }
        void loadReports()
      } else if (list !== seen.list) {
        seen = { ...seen, list }
        void loadReportList()
      }
    }
    settleStop(latest())
    dropStaleConfirm()
    render()
  }

  const open = (n: number, from: Opener, ask?: StartKind | 'merge', show?: { runId?: number, title: string | null, back?: { anchor: string, go: () => void } }): void => {
    // a PR that is no longer open opens for a run the log named, or read-only from its Closed row
    const live = options.rowOf(n)
    const shut = live === undefined && show === undefined ? options.closedOf?.(n) : undefined
    const named = show === undefined ? undefined : goneRow(n, show.title, `https://github.com/${options.repo()}/pull/${n}`)
    const row = live ?? (shut === undefined ? named : closedDrawerRow(shut, null))
    if (row === undefined) return
    p3Dialog.close()
    shown = show?.runId ?? null
    back = show?.back ?? null
    // opened again it shows what the tables show, except while Stop and open is still on its way; a PR that left them picks its review up again in the update below
    if (number !== n || stopping === null) unfollow()
    if (number !== n) {
      number = n
      last = row
      runs = { state: 'loading' }
      reports = { state: 'loading' }
      confirm = null
      confirmFrom = null
      kept.clear()
      keptSaid = false
      busy = false
      error = ''
      actionNote = ''
      actionFail = ''
      people = null
      stopping = null
      openAfterStop = false
      seen = { runs: '', reports: '', list: '', gone: false }
      clearTimeout(poll)
      goneRunning = false
      runsRequest += 1
      reportsRequest += 1
      handoffs = { state: 'loading' }
      handoffsRequest += 1
      owner = { state: 'loading' }
      ownerRequest += 1
      clearTimeout(handoffPoll)
      handoffBusy = false
      handoffNote = ''
      context = { state: 'loading' }
      contextRequest += 1
      clearTimeout(contextPoll)
      stoppingWait = false
      waitError = ''
      closed = null
      lastRequest += 1
      if (shut !== undefined) showClosed(shut)
    } else if (shut !== undefined) {
      if (closed === null) showClosed(shut)
    } else if (closed !== null) {
      // the log's run link on a PR the read-only form shows
      closed = null
      lastRequest += 1
      last = row
    }
    slideOut.open((scope) => {
      const selector = returnSelector(from, n, (candidate) => scope.querySelector(candidate) !== null)
      return selector === null ? null : scope.querySelector<HTMLElement>(selector)
    }, update)
    // a start that cannot run now opens no confirmation: the drawer shows its reason instead
    if (ask === 'merge') {
      if (!busy && actionOffers(row, true).some((offer) => offer.action === 'merge')) void askAction('merge')
    } else if (ask !== undefined && !busy) askStart(ask)
  }

  closeButton.addEventListener('click', close)

  return {
    open,
    close,
    update,
    isOpen: () => number !== null,
    number: () => number,
    form: () => number === null ? null : closed !== null ? 'closed' : options.rowOf(number) === undefined ? 'gone' : 'open',
    busy: () => number !== null && busy,
    asking,
    focusKey,
  }
}
