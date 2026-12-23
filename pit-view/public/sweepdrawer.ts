// public/sweepdrawer.ts
// the Dependabot sweep drawer: a non-modal panel on the right for the repository's sweeps, not for one PR. It starts a sweep behind an inline confirmation, shows the queued, running, waiting, and finished card of the sweep it is on (the whole sweep-result@1: counts, one card per PR, the merge order, and the summary's path), offers the post button on a PR's card when the offers that come with the sweeps hold one for that PR's stored report, whether or not the PR has a row on the page (section 10 of DESIGN.md, Posting), and lists the earlier sweeps. It reads the sweeps from the page's feed on every draw, so a patch updates it in place. sweepview.ts says what every part reads; this file makes the elements, keeps the confirmation's state, and moves focus
// Opened from a sweep line of the auto-review log it shows a back button to that line left of its heading, the Agent drawer's button (drawerback.ts; DESIGN.md section 8, Drawer and Sweeps)
import { copyText, tickTimers, timerLine } from './agentcell.ts'
import { copyTextButton, listText } from './copyreport.ts'
import { h, newTab, setText, svg, sync } from './dom.ts'
import { drawerBackButton } from './drawerback.ts'
import type { Keyed, Part } from './dom.ts'
import { focusKeySelector, mayMoveFocus, pickModel } from './drawerview.ts'
import { formatDuration, formatSince } from './format.ts'
import type { ReportPanel } from './reportpanel.ts'
import { sendRun } from './runapi.ts'
import { postAllowOf, refusalText } from './agent.ts'
import type { PostAllow, PostForm } from './agent.ts'
import { safeHref } from './safeurl.ts'
import { slideOutsOf } from './slideout.ts'
import { keepFocusClear, trackBarHeight } from './sticky.ts'
import {
  defaultSweepRunner, settledSweepStart, shownSweep, sweepCards, sweepConfirmModel, sweepConfirmSignature, sweepList, sweepListSignature, sweepQueuedModel, sweepRefusal, sweepResultModel, sweepRunningModel, sweepStartRequest,
  sweepPostAskOf, sweepPostButtons, sweepPostHolds, sweepPostModel, sweepPostRequest, sweepStopModel, sweepStopRefusal, sweepStopRequest, sweepWaitingModel,
} from './sweepview.ts'
import type { SweepPostAsk, SweepRowModel, SweepsView, SweepView, Tone } from './sweepview.ts'
import type { RunRunner } from '../src/config.ts'

export type SweepOpener = { key: string }

// the auto-review log line a sweep drawer was opened from: the anchor its back button points at, and what following it does once the drawer is closed
export type SweepBack = { anchor: string, go: () => void }

// what the drawer is asking about: a start waiting for its Start, a stop waiting for its Stop, or a PR's stored report waiting for its Post
// a start's model is the registry id its picker names for this sweep alone, undefined while none is picked
type Confirm = { type: 'start', runner: RunRunner, model?: string } | { type: 'stop', id: number } | SweepPostAsk

export type SweepDrawerOptions = {
  root: HTMLElement
  token: string
  nowMs: () => number
  // the sweeps the page's view carries; null before the first view
  sweeps: () => SweepsView | null
  say: (text: string) => void
  reports: ReportPanel
  // opens a PR's drawer over this one, for a PR the page holds; left out where there is none to open
  openPr?: { holds: (number: number) => boolean, open: (number: number, key: string) => void }
}

export type SweepDrawer = {
  // sweepId picks the sweep to show (the newest by default), pr scrolls to and marks that PR's card, and ask opens the start's confirmation at once. With back (the auto-review log's sweep links), the drawer shows a back button left of its heading, a link to that anchor in the log, which closes the drawer and calls go; a drawer opened any other way has none
  open: (opener: SweepOpener | null, show?: { sweepId?: number, pr?: number, ask?: boolean, back?: SweepBack }) => void
  close: () => void
  update: () => void
  isOpen: () => boolean
  // whether a request of this drawer's is on its way
  busy: () => boolean
  focusKey: (key: string | null, force?: boolean) => void
}

const ageSpan = (iso: string, prefix: string, nowMs: number): HTMLSpanElement =>
  h('span', { class: 'drawer-age', 'data-age': iso, 'data-age-prefix': prefix }, `${prefix}${formatSince(iso, nowMs)}`)

const tag = (text: string, tone: Tone): HTMLSpanElement => h('span', { class: `chip chip-small tone-${tone}` }, text)

const section = (id: string, title: string, ...children: (Node | string | null | false)[]): HTMLElement =>
  h('section', { class: 'drawer-section', 'aria-labelledby': `sweep-${id}` },
    h('h3', { id: `sweep-${id}`, class: 'drawer-section-title' }, title),
    ...children)

const facts = (rows: [string, Node | string][]): HTMLDListElement =>
  h('dl', { class: 'confirm-facts' }, rows.flatMap(([term, value]) => [h('dt', {}, term), h('dd', {}, value)]))

// the bot group's status ages move with the clock and are set in place after each draw
export const updateSweepAges = (root: ParentNode, nowMs: number): void => {
  for (const element of root.querySelectorAll<HTMLElement>('[data-sweep-age]')) {
    setText(element, ` · ${formatSince(element.dataset.sweepAge ?? '', nowMs)}`)
  }
  for (const element of root.querySelectorAll<HTMLElement>('[data-sweep-queued]')) {
    setText(element, ` queued ${formatDuration(element.dataset.sweepQueued ?? '', nowMs)}`)
  }
}

export const createSweepDrawer = (options: SweepDrawerOptions): SweepDrawer => {
  const { root } = options

  // the sweep shown: null follows the newest
  let shownId: number | null = null
  // the PR whose card is marked and whether it is still to be scrolled to
  let marked: number | null = null
  let scrollPending = false
  let confirm: Confirm | null = null
  let confirmFrom: string | null = null
  // the repository and viewer the start confirmation on screen names, which the start request carries
  let confirmedRepo: string | null = null
  let confirmedViewer: string | null = null
  let busy = false
  let error = ''
  // a stop was accepted and the sweep has not settled yet
  let stopping: number | null = null
  let seenStatus = ''
  // the log line this drawer was opened from, when it was: where its back button leads and what it does
  let back: SweepBack | null = null
  // the hit set and report hash the last refusal over the scan showed, bound to the confirmation that was refused, as in the Agent drawer: only a click on that same confirmation sends it back
  let postAllow: { confirmation: Confirm, allow: PostAllow } | null = null

  // the post button's offer for a PR comes with the sweeps, whether or not the PR has a row on the page; null when there is none
  const offerOf = (number: number) => options.sweeps()?.offers?.find((offer) => offer.number === number) ?? null

  const heading = h('h2', { id: 'sweep-drawer-heading', class: 'drawer-heading', tabindex: '-1' }, 'Dependabot sweep')
  const subLine = h('p', { class: 'drawer-pr-sub' })
  const closeButton = h('button', { type: 'button', class: 'icon-button drawer-close', 'aria-label': 'Close sweep drawer', title: 'Close sweep drawer' },
    svg([['path', { d: 'M6 6l12 12' }], ['path', { d: 'M18 6L6 18' }]], { size: 14, stroke: '2.4' }))
  const body = h('div', { class: 'drawer-body' })
  const head = h('div', { class: 'drawer-head' }, h('div', { class: 'drawer-titles' }, heading, subLine), closeButton)
  root.replaceChildren(head, body)
  // the back button left of the heading, the Agent drawer's, shown only while the drawer was opened from a sweep line of the log: it closes the drawer and shows the log there
  const backButton = drawerBackButton(head, () => {
    const target = back
    if (target === null) return
    close()
    target.go()
  })

  const byKey = (key: string): HTMLElement | null => root.querySelector<HTMLElement>(focusKeySelector(key))

  const focusIsFree = (): boolean => {
    const active = document.activeElement
    return mayMoveFocus({ insideDrawer: active !== null && root.contains(active), onBody: active === null || active === document.body })
  }

  const focusKey = (key: string | null, force = false): void => {
    if (!force && !focusIsFree()) return
    const target = key === null ? null : document.querySelector<HTMLElement>(focusKeySelector(key))
    ;(target ?? heading).focus({ preventScroll: true })
  }

  const sweeps = (): SweepsView | null => options.sweeps()
  const shown = (): SweepView | null => {
    const view = sweeps()
    return view === null ? null : shownSweep(view.items, shownId)
  }

  // ---- the confirmation ----

  const errorLine = (): HTMLParagraphElement => h('p', { id: 'sweep-error', class: 'confirm-error', role: 'alert' })

  // place 'top' is the start confirmation's row, first in it and left-aligned; the other confirmations keep their row last
  const confirmActions = (goText: string, tone: 'primary' | 'danger', onGo: () => void, place: 'top' | 'bottom' = 'bottom'): HTMLDivElement => {
    const cancel = h('button', { type: 'button', class: 'button', 'data-focus-key': 'confirm-cancel' }, 'Cancel')
    const go = h('button', { type: 'button', class: `button button-${tone}`, 'data-focus-key': 'confirm-go', 'aria-describedby': 'sweep-error' }, goText)
    cancel.addEventListener('click', () => {
      if (!busy) cancelConfirm()
    })
    go.addEventListener('click', () => {
      if (!busy) onGo()
    })
    return h('div', { class: place === 'top' ? 'confirm-actions confirm-actions-top' : 'confirm-actions' }, cancel, go)
  }

  const startConfirmBlock = (view: SweepsView, asked: Extract<Confirm, { type: 'start' }>): HTMLElement => {
    const model = sweepConfirmModel(view.start, asked.runner, asked.model)
    const command = h('code', { class: 'confirm-command mono', 'data-confirm': 'command' }, model.command)
    confirmedRepo = model.repo
    confirmedViewer = model.viewer
    const runner: Node | string = model.runners.length === 1
      ? model.runnerLabel
      : h('span', { class: 'confirm-runners', role: 'radiogroup', 'aria-labelledby': 'sweep-runner-term' },
        model.runners.map((choice) => {
          const input = h('input', { type: 'radio', name: 'sweep-runner', value: choice.name, checked: choice.name === model.runner, 'data-focus-key': `sweep-runner:${choice.name}` })
          input.addEventListener('change', () => {
            if (!input.checked || confirm?.type !== 'start') return
            // another runner drops the picked model, and the confirmation is drawn again for that runner
            confirm = { type: 'start', runner: choice.name }
            render()
          })
          return h('label', { class: 'confirm-runner' }, input, choice.label)
        }))
    // a pick sets its runner and draws the confirmation again for it, and the picker keeps its focus through that by its focus key
    const picker = h('select', { id: 'sweep-model', class: 'confirm-select', 'data-focus-key': 'sweep-model', 'aria-label': 'Model for this sweep' },
      model.picks.map((choice) => h('option', { value: choice.value, disabled: choice.disabled, selected: choice.value === model.pick }, choice.label)))
    picker.addEventListener('change', () => {
      if (confirm?.type !== 'start') return
      confirm = { type: 'start', ...pickModel(view.start, confirm.runner, picker.value) }
      render()
    })
    const list = facts([
      ['Repository', model.repo],
      ['Command', h('span', {}, command, copyTextButton('command', () => command.textContent ?? '', 'copy-command', options.say))],
      ['Runner', runner], ['Model', h('span', { 'data-confirm': 'model' }, model.model)],
      ['Pick a model', picker],
      ['Runs', model.serial],
      ['On GitHub', model.effect],
    ])
    list.querySelector('dt:nth-of-type(3)')?.setAttribute('id', 'sweep-runner-term')
    // Cancel and Start come first, with the refusal line under them, and the row stays pinned while the rest scrolls under it, as in the PR drawer's start confirmation
    const actions = confirmActions(model.confirm, 'primary', () => void doStart(), 'top')
    const block = h('div', { class: 'confirm', role: 'group', 'aria-labelledby': 'sweep-confirm-heading' },
      actions,
      errorLine(),
      h('h4', { id: 'sweep-confirm-heading', class: 'confirm-heading' }, model.heading),
      list,
      model.modelNotice === null ? null : h('p', { class: 'confirm-sources warn-text', 'data-confirm': 'model-notice' }, model.modelNotice),
      model.refusal === null ? null : h('p', { id: 'sweep-refusal', class: 'confirm-sources warn-text', 'data-confirm': 'refusal' }, model.refusal))
    if (model.refusal !== null) actions.querySelector(focusKeySelector('confirm-go'))?.setAttribute('aria-describedby', 'sweep-error sweep-refusal')
    // the pinned row's height is the scroll margin of everything under it, so a control that takes focus is never scrolled in behind the row
    trackBarHeight(actions, block, '--confirm-actions-height')
    // and a control that takes focus under the row while the row covers it is scrolled out from under it
    keepFocusClear(actions, block, body)
    return block
  }

  const stopConfirmBlock = (sweep: SweepView): HTMLElement => {
    const stop = sweepStopModel(sweep)
    const queued = sweep.status === 'queued'
    // a queued sweep has no timer yet: it says how long it has waited instead
    const when = queued ? ageSpan(sweep.startedAt, 'queued ', options.nowMs()) : timerLine(sweep, options.nowMs())
    return h('div', { class: 'confirm', role: 'group', 'aria-labelledby': 'sweep-confirm-heading' },
      h('h4', { id: 'sweep-confirm-heading', class: 'confirm-heading' }, stop.heading),
      facts([['Sweep', h('span', {}, `${stop.detail}, `, when)], [queued ? 'Removing' : 'Stopping', stop.effect]]),
      errorLine(),
      confirmActions(stop.confirm, 'danger', () => void doStop()))
  }

  // the parts that change without a rebuild: the command for the chosen runner, the error line, and the buttons while a request is on its way
  // the start's confirmation keeps the start settled against the sweep's start as it is now (settledSweepStart): a pick it stopped offering, and a runner only that pick gave, are dropped from what it holds, so the radios, the model select, and a later pick or runner change all start from what Start sends, and a pick offered again later is not taken back silently. It is replaced only when the settled start differs, while no request is on its way
  const settleConfirm = (view: SweepsView | null): void => {
    if (confirm?.type !== 'start' || busy || view === null) return
    const settled = settledSweepStart(view.start, confirm.runner, confirm.model)
    if (settled.runner !== confirm.runner || settled.model !== confirm.model) confirm = { type: 'start', ...settled }
  }

  const paintConfirm = (): void => {
    const view = sweeps()
    settleConfirm(view)
    const shownStart = view !== null && confirm?.type === 'start' ? sweepConfirmModel(view.start, confirm.runner, confirm.model) : null
    const command = root.querySelector<HTMLElement>('[data-confirm="command"]')
    if (command !== null && shownStart !== null) setText(command, shownStart.command)
    const modelLine = root.querySelector<HTMLElement>('[data-confirm="model"]')
    if (modelLine !== null && shownStart !== null) setText(modelLine, shownStart.model)
    // the radios and the model select follow the settled start, the one Start sends, never a pick the start stopped offering
    for (const input of root.querySelectorAll<HTMLInputElement>('input[name="sweep-runner"]')) {
      const wanted = shownStart !== null && shownStart.runner === input.value
      if (input.checked !== wanted) input.checked = wanted
    }
    const modelPicker = root.querySelector<HTMLSelectElement>('#sweep-model')
    if (modelPicker !== null && shownStart !== null && modelPicker.value !== shownStart.pick) modelPicker.value = shownStart.pick
    const line = root.querySelector<HTMLElement>('#sweep-error')
    if (line !== null) setText(line, error)
    const cancel = byKey('confirm-cancel') as HTMLButtonElement | null
    const go = byKey('confirm-go') as HTMLButtonElement | null
    if (cancel !== null) cancel.disabled = busy
    if (go !== null) {
      // a sweep on Claude whose command is not installed cannot start, and its confirmation says why
      go.disabled = busy || (shownStart?.refusal ?? null) !== null
      const stop = confirm?.type === 'stop'
      const asked = confirm
      const removing = asked?.type === 'stop' && sweeps()?.items.find((sweep) => sweep.id === asked.id)?.status === 'queued'
      const posting = asked?.type === 'post' ? postModelOf(asked) : null
      const idle = posting !== null ? posting.confirm : removing ? 'Remove from queue' : stop ? 'Stop sweep' : 'Start sweep'
      const working = posting !== null ? posting.busy : removing ? 'Removing…' : stop ? 'Stopping…' : 'Starting sweep…'
      setText(go, busy ? working : idle)
    }
  }

  const askStart = (): void => {
    const view = sweeps()
    if (view === null || view.start.unavailable !== null) return
    confirm = { type: 'start', runner: defaultSweepRunner(view.start, view.start.runner) }
    confirmFrom = 'sweep-run'
    error = ''
    render()
    byKey('confirm-cancel')?.focus({ preventScroll: true })
    // the row of Cancel and Start is the first thing shown of a confirmation taller than the drawer
    root.querySelector<HTMLElement>('.confirm-actions-top')?.scrollIntoView({ block: 'nearest' })
  }

  const postModelOf = (ask: SweepPostAsk) => {
    const offer = offerOf(ask.number)
    // the title is the one the sweep's own row gives, since the PR may have no row on the page
    const title = options.sweeps()?.items.find((sweep) => sweep.id === ask.sweepId)?.result?.rows.find((row) => row.number === ask.number)?.title ?? ''
    return offer === null ? null : sweepPostModel(title, offer, ask)
  }

  // one click opens the confirmation on the PR's card, which names the form, the report, the login, the CI state read now, and, when the head has moved, both heads. Nothing is sent until its own button is clicked, and what it shows now is what the request is bound to
  const askPost = (number: number, form: PostForm): void => {
    const offer = offerOf(number)
    if (offer === null || !offer.forms.includes(form)) return
    confirm = sweepPostAskOf(offer, form)
    confirmFrom = `sweep-post:${number}:${form}`
    error = ''
    render()
    byKey('confirm-cancel')?.focus({ preventScroll: true })
  }

  const doPost = async (): Promise<void> => {
    if (busy || confirm?.type !== 'post') return
    const asked = confirm
    busy = true
    error = ''
    paintConfirm()
    const allow = postAllow !== null && postAllow.confirmation === asked ? postAllow.allow : null
    const answer = await sendRun(sweepPostRequest(asked, options.token, allow))
    // a confirmation that is no longer the one this request was sent from (the drawer was closed and reopened, or another confirmation opened) is not touched by its answer
    if (confirm !== asked) return
    busy = false
    if (answer.ok) {
      confirm = null
      confirmFrom = null
      error = ''
      postAllow = null
      options.say(`#${asked.number}: report posted. The row is refreshing.`)
      render()
      // the card and the row arrive as a patch; the heading holds focus meanwhile
      focusKey(null)
      return
    }
    error = refusalText('post', answer.status, answer.error)
    const kept = answer.status === 422 ? postAllowOf(answer.body, answer.error) : null
    postAllow = kept === null ? null : { confirmation: asked, allow: kept }
    paintConfirm()
    byKey('confirm-go')?.focus({ preventScroll: true })
  }

  const askStop = (id: number): void => {
    confirm = { type: 'stop', id }
    confirmFrom = 'sweep-stop'
    error = ''
    render()
    byKey('confirm-cancel')?.focus({ preventScroll: true })
  }

  const cancelConfirm = (): void => {
    const back = confirmFrom
    confirm = null
    confirmFrom = null
    error = ''
    postAllow = null
    render()
    focusKey(back)
  }

  const doStart = async (): Promise<void> => {
    if (busy || confirm?.type !== 'start') return
    const asked = confirm
    const view = sweeps()
    if (confirmedRepo === null || confirmedViewer === null || view === null) return
    // a pick the sweep's start no longer offers is dropped here as the confirmation drops it, so what is sent is what was shown
    const sent = settledSweepStart(view.start, asked.runner, asked.model)
    // a sweep on Claude whose command is not installed is never sent, whatever reached Start
    if (sent.runner === 'claude' && view.start.commandMissing !== undefined) return
    busy = true
    error = ''
    paintConfirm()
    const answer = await sendRun(sweepStartRequest(sent.runner, confirmedRepo, confirmedViewer, options.token, sent.model))
    busy = false
    if (answer.ok) {
      confirm = null
      confirmFrom = null
      error = ''
      // the new sweep arrives in the feed; follow the newest
      shownId = null
      render()
      focusKey(null)
      return
    }
    error = sweepRefusal(answer.status, answer.error)
    paintConfirm()
    byKey('confirm-go')?.focus({ preventScroll: true })
  }

  const doStop = async (): Promise<void> => {
    if (busy || confirm?.type !== 'stop') return
    const id = confirm.id
    busy = true
    error = ''
    paintConfirm()
    const answer = await sendRun(sweepStopRequest(id, options.token))
    busy = false
    if (answer.ok) {
      confirm = null
      confirmFrom = null
      error = ''
      stopping = id
      render()
      focusKey(null)
      return
    }
    error = sweepStopRefusal(answer.status, answer.error)
    paintConfirm()
    byKey('confirm-go')?.focus({ preventScroll: true })
  }

  // ---- the parts ----

  const copyButton = (label: string, text: string, said: string, focusKeyName: string): HTMLButtonElement => {
    const button = h('button', { type: 'button', class: 'button button-small', 'aria-label': label, title: label, 'data-focus-key': focusKeyName }, 'Copy')
    button.addEventListener('click', () => {
      void copyText(text).then((copied) => {
        if (copied) {
          options.say(said)
          button.textContent = 'Copied'
          setTimeout(() => {
            if (button.isConnected) button.textContent = 'Copy'
          }, 2_000)
        } else {
          button.title = text
          options.say(`Could not copy. It is: ${text}`)
        }
      })
    })
    return button
  }

  const inFlight = (sweep: SweepView | null): boolean => sweep?.status === 'running' || sweep?.status === 'queued'

  const startPart = (view: SweepsView, latest: SweepView | null): Part => ({
    key: 'start',
    // a start confirmation is rebuilt whenever anything it displays changes, so it never shows a repository, viewer, or command that is not the one a start would use
    // the button's text only while the button shows, so a change of the queue answer never rebuilds a confirmation under the keyboard: a confirmation reads the same whether the sweep would wait or not
    sig: JSON.stringify([view.start.unavailable, confirm === null ? view.start.button : confirm.type, confirm?.type === 'start' ? sweepConfirmSignature(view.start, confirm.runner, confirm.model) : null, inFlight(latest)]),
    build: () => {
      if (confirm?.type === 'start') return section('start', 'Start', startConfirmBlock(view, confirm))
      if (inFlight(latest)) return h('section', { hidden: true })
      const run = h('button', {
        type: 'button',
        class: 'button button-primary',
        'aria-disabled': view.start.unavailable === null ? null : 'true',
        'aria-describedby': view.start.unavailable === null ? null : 'sweep-reason',
        'data-focus-key': 'sweep-run',
      }, view.start.button)
      run.addEventListener('click', () => askStart())
      return section('start', 'Start',
        h('div', { class: 'drawer-start' }, run, view.start.unavailable === null ? null : h('p', { id: 'sweep-reason', class: 'drawer-reason' }, view.start.unavailable)))
    },
  })

  // a queued sweep's card: what waits and since when, and one button that takes it out of the queue after asking
  const queuedCard = (sweep: SweepView): Keyed => ({
    key: 'queued',
    create: () => h('section', { class: 'drawer-section drawer-card drawer-queued', 'aria-labelledby': 'sweep-queued-title' }),
    update: (card) => {
      const model = sweepQueuedModel(sweep)
      const asking = confirm?.type === 'stop'
      sync(card, [
        {
          key: 'head',
          sig: JSON.stringify([sweep.id, model.runnerLabel, sweep.startedAt]),
          build: () => h('div', { class: 'drawer-run-head' },
            h('h3', { id: 'sweep-queued-title', class: 'drawer-section-title drawer-run-title' },
              h('span', { class: 'agent-dot agent-dot-queued', 'aria-hidden': 'true' }),
              'Dependabot sweep',
              tag('Queued', 'blue')),
            h('p', { class: 'drawer-run-line' }, ageSpan(sweep.startedAt, 'queued ', options.nowMs()), ` · ${model.runnerLabel}`)),
        },
        { key: 'note', sig: JSON.stringify(model.note), build: () => h('p', { class: 'drawer-run-note' }, model.note) },
        {
          key: 'actions',
          sig: JSON.stringify([asking ? 'confirm' : 'button', sweep.id]),
          build: () => {
            if (asking) return stopConfirmBlock(sweep)
            const remove = h('button', { type: 'button', class: 'button button-danger-outline', 'data-focus-key': 'sweep-stop' }, 'Remove from queue')
            remove.addEventListener('click', () => askStop(sweep.id))
            return h('div', { class: 'drawer-run-actions' }, remove)
          },
        },
      ])
    },
  })

  const runningCard = (sweep: SweepView): Keyed => ({
    key: 'running',
    create: () => h('section', { class: 'drawer-section drawer-card drawer-running', 'aria-labelledby': 'sweep-running-title' }),
    update: (card) => {
      const model = sweepRunningModel(sweep)
      const settling = stopping === sweep.id
      const parts: Part[] = [
        {
          key: 'head',
          sig: JSON.stringify([sweep.id, model.runnerLabel]),
          build: () => h('div', { class: 'drawer-run-head' },
            h('h3', { id: 'sweep-running-title', class: 'drawer-section-title drawer-run-title' }, h('span', { class: 'agent-dot', 'aria-hidden': 'true' }), 'Sweep running'),
            h('p', { class: 'drawer-run-line' }, timerLine(sweep, options.nowMs()), ` · ${model.runnerLabel}`)),
        },
        {
          key: 'steps',
          sig: JSON.stringify([model.steps.map((step) => [step.step, step.state]), model.stepsName]),
          build: () => h('ol', { class: 'drawer-steps', 'aria-label': model.stepsName },
            model.steps.map((step) => h('li', { class: 'drawer-step', 'data-state': step.state },
              h('span', { class: 'drawer-step-mark', 'aria-hidden': 'true' }, step.glyph),
              h('span', { class: 'drawer-step-label' }, step.label),
              h('span', { class: 'drawer-step-state' }, step.text)))),
        },
      ]
      if (model.note !== null) {
        const note = model.note
        parts.push({
          key: 'note',
          sig: JSON.stringify(note),
          build: () => h('p', { class: 'drawer-run-note' }, h('span', { class: 'drawer-label' }, `${note.label}: `), note.note, copyTextButton('note', note.note, 'copy-run-note', options.say)),
        })
      }
      model.keyWarnings.forEach((warning, index) => parts.push({
        key: `key-warning-${index}`,
        sig: warning,
        build: () => h('p', { class: 'drawer-notice', 'data-key-warning': '' }, h('span', { class: 'drawer-label' }, 'Key warning: '), warning),
      }))
      parts.push({
        key: 'actions',
        sig: JSON.stringify([confirm?.type === 'stop' ? 'confirm' : settling ? 'settling' : 'button', sweep.id]),
        build: () => {
          if (confirm?.type === 'stop') return stopConfirmBlock(sweep)
          if (settling) return h('p', { class: 'drawer-settling', role: 'status' }, 'Stopping the sweep…')
          const stop = h('button', { type: 'button', class: 'button button-danger-outline', 'data-focus-key': 'sweep-stop' }, 'Stop')
          stop.addEventListener('click', () => askStop(sweep.id))
          return h('div', { class: 'drawer-run-actions' }, stop)
        },
      })
      sync(card, parts)
      for (const timer of card.querySelectorAll<HTMLElement>('[data-agent-timer]')) {
        timer.dataset.started = sweep.startedAt
        if (sweep.lastStepAt === null) delete timer.dataset.stepAt
        else timer.dataset.stepAt = sweep.lastStepAt
      }
      tickTimers(card, options.nowMs())
    },
  })

  const resumeBlock = (resume: string | null): HTMLElement | null => resume === null ? null : h('div', { class: 'drawer-resume' },
    h('p', { class: 'drawer-label' }, 'Resume the session'),
    h('code', { class: 'confirm-command mono drawer-command', tabindex: '0' }, resume),
    copyButton('Copy resume command for the sweep', resume, 'Resume command for the sweep copied', 'copy-resume'))

  const waitingCard = (sweep: SweepView): Part => ({
    key: 'waiting',
    sig: JSON.stringify([sweep.id, sweep.question, sweep.resume]),
    build: () => {
      const waiting = sweepWaitingModel(sweep)
      return h('section', { class: 'drawer-section drawer-card drawer-waiting', 'aria-labelledby': 'sweep-waiting-title' },
        h('h3', { id: 'sweep-waiting-title', class: 'drawer-section-title' }, 'Waiting for your answer'),
        h('p', { class: 'drawer-question' }, waiting.question, copyTextButton('question', waiting.question, 'copy-question', options.say)),
        resumeBlock(waiting.resume))
    },
  })

  const reportButton = (name: string, label: string): HTMLButtonElement => {
    const key = `sweep-report:${name}`
    const button = h('button', { type: 'button', class: 'button button-small', 'aria-label': label, title: label, 'data-focus-key': key }, 'Open report')
    button.addEventListener('click', () => options.reports.open(name, key))
    return button
  }

  // what the reviewer posted, linked to the post when GitHub gave one
  const postChip = (row: SweepRowModel): HTMLElement => {
    const href = safeHref(row.posted.url)
    if (href === null) return tag(row.posted.text, row.posted.url === null ? 'gray' : 'blue')
    return h('a', { ...newTab, class: 'chip chip-small chip-link tone-blue', href, title: 'Open the post on GitHub' }, row.posted.text)
  }

  // the post button's confirmation, on the card of the PR it is about
  const postBlock = (ask: SweepPostAsk): HTMLElement | null => {
    const model = postModelOf(ask)
    if (model === null) return null
    return h('div', { class: 'confirm', role: 'group', 'aria-labelledby': 'sweep-confirm-heading' },
      h('h4', { id: 'sweep-confirm-heading', class: 'confirm-heading' }, model.heading),
      h('p', { class: 'confirm-title' }, model.title),
      model.headMoved === null ? null : h('p', { class: 'confirm-moved', 'data-sweep-moved': '' }, model.headMoved),
      facts([['Report', model.report], ['Command', h('span', {}, model.command, copyTextButton('command', model.command, 'copy-command', options.say))], ['On GitHub', model.effect], ['CI', model.ci], ['Bound to', model.bound]]),
      errorLine(),
      confirmActions(model.confirm, 'primary', () => void doPost()))
  }

  // the buttons for the forms the server offers, or the confirmation of the one clicked
  const postPart = (sweep: SweepView, number: number): HTMLElement | null => {
    if (confirm?.type === 'post' && confirm.sweepId === sweep.id && confirm.number === number) return postBlock(confirm)
    const buttons = sweepPostButtons(offerOf(number), sweep.id, number)
    if (buttons.length === 0) return null
    return h('p', { class: 'sweep-row-post' }, buttons.map((button) => {
      const element = h('button', { type: 'button', class: 'button button-small', 'data-sweep-post-form': button.form, 'data-focus-key': `sweep-post:${number}:${button.form}`, 'aria-label': `${button.text}: post the stored report on #${number}` }, button.text)
      element.addEventListener('click', () => askPost(number, button.form))
      return element
    }))
  }

  // the way to the PR's own drawer, over this one; the number beside it stays a link to GitHub
  const prButton = (number: number): HTMLElement | null => {
    const openPr = options.openPr
    if (openPr === undefined || !openPr.holds(number)) return null
    const key = `sweep-pr:${number}`
    const button = h('button', { type: 'button', class: 'button button-small', 'aria-label': `Open the drawer of #${number}`, title: `Open the drawer of #${number}`, 'data-focus-key': key }, 'Open PR')
    button.addEventListener('click', () => openPr.open(number, key))
    return button
  }

  const rowCard = (row: SweepRowModel, sweep: SweepView): HTMLElement => {
    const href = safeHref(row.url)
    const target = marked === row.number
    return h('li', { class: target ? 'sweep-row sweep-row-target' : 'sweep-row', id: `sweep-row-${row.number}`, 'data-sweep-row': row.number, 'aria-current': target ? 'true' : null },
      h('div', { class: 'sweep-row-head' },
        href === null ? h('span', { class: 'mono' }, `#${row.number}`) : h('a', { ...newTab, class: 'pr-link mono', href }, `#${row.number}`),
        h('span', { class: 'sweep-row-title' }, row.title),
        h('code', { class: 'mono sweep-row-head-sha', title: 'Head the sweep read' }, row.head),
        prButton(row.number)),
      row.bump === '' ? null : h('p', { class: 'sweep-row-bump' }, row.bump),
      h('p', { class: 'sweep-row-chips' },
        row.recommendation === null ? null : tag(row.recommendation.text, row.recommendation.tone),
        row.ci === null ? null : tag(row.ci.text, row.ci.tone),
        postChip(row),
        row.reused ? tag('Reused', 'gray') : null,
        row.escalation === null ? null : tag('Escalated', 'amber')),
      row.escalation === null ? null : h('p', { class: 'sweep-row-note' }, h('span', { class: 'drawer-label' }, 'Escalation: '), row.escalation, copyTextButton(`escalation for #${row.number}`, row.escalation, `copy-escalation:${row.number}`, options.say)),
      row.findings.length === 0 ? null : h('ul', { class: 'sweep-findings' },
        row.findings.map((finding) => h('li', {}, tag(finding.priority, finding.tone), ' ', finding.summary))),
      row.findings.length === 0 ? null : h('p', { class: 'sweep-row-note copy-line' }, copyTextButton(`findings for #${row.number}`, listText(row.findings.map((finding) => `${finding.priority} ${finding.summary}`)), `copy-findings:${row.number}`, options.say)),
      row.notes === '' ? null : h('p', { class: 'sweep-row-note' }, row.notes, copyTextButton(`notes for #${row.number}`, row.notes, `copy-notes:${row.number}`, options.say)),
      row.report === null ? null : h('p', { class: 'sweep-row-report' },
        row.report.name === null
          ? h('code', { class: 'mono' }, row.report.path)
          : reportButton(row.report.name, `Open the report for #${row.number}`),
        row.report.name === null ? null : h('code', { class: 'mono sweep-report-path' }, row.report.path),
        copyButton(`Copy the report path for #${row.number}`, row.report.path, `Report path for #${row.number} copied`, `copy-report-${row.number}`)),
      postPart(sweep, row.number))
  }

  const resultCard = (sweep: SweepView): Part => ({
    key: 'result',
    // the scroll to a marked card is not in the signature: it must not rebuild the card, which would drop focus. The rows' offers and a post's confirmation are, so a changed offer redraws its buttons; a confirmation it no longer matches has already been dropped
    sig: JSON.stringify([sweep, marked, (sweep.result?.rows ?? []).map((row) => [offerOf(row.number), options.openPr?.holds(row.number) === true]), confirm?.type === 'post' ? confirm : null]),
    build: () => {
      const model = sweepResultModel(sweep)
      const order = model.order.length === 0 ? null : h('ol', { class: 'sweep-order' },
        model.order.map((step) => h('li', {},
          step.action,
          step.prs.length === 0 ? null : h('span', { class: 'sweep-order-prs' }, ' ', step.prs.map((number, index) => {
            const goto = h('button', { type: 'button', class: 'link-button mono', 'data-goto': number, 'aria-label': `Go to #${number} in this sweep` }, `#${number}`)
            goto.addEventListener('click', () => gotoRow(number))
            return h('span', {}, index === 0 ? '' : ', ', goto)
          })))))
      return h('section', { class: 'drawer-section drawer-card drawer-result', 'aria-labelledby': 'sweep-result-title' },
        h('h3', { id: 'sweep-result-title', class: 'drawer-section-title' }, 'Sweep of ', sweep.repo),
        h('p', { class: 'drawer-result-text' },
          h('span', { class: `agent-text tone-text-${model.tone}` }, model.text),
          model.finishedAt === null ? null : h('span', { class: 'drawer-meta' }, ' · ', ageSpan(model.finishedAt, 'finished ', options.nowMs())),
          h('span', { class: 'drawer-meta' }, ` · ${model.runnerLabel}`),
          model.cost === null ? null : h('span', { class: 'drawer-meta' }, ` · ${model.cost}`)),
        model.note === null ? null : h('p', { class: 'drawer-note' }, model.note, copyTextButton('note', model.note, 'copy-result-note', options.say)),
        model.keyWarnings.map((warning) => h('p', { class: 'drawer-notice', 'data-key-warning': '' }, h('span', { class: 'drawer-label' }, 'Key warning: '), warning)),
        model.empty ? h('p', { class: 'muted', role: 'status' }, 'Nothing to sweep: no open Dependabot PRs were found, so nothing was reviewed or posted.') : null,
        model.counts === null ? null : h('dl', { class: 'sweep-counts' },
          model.counts.map((count) => h('div', { class: 'sweep-count', 'data-count': count.key },
            h('dt', {}, count.label),
            h('dd', { class: 'mono' }, String(count.value))))),
        model.summaryPath === null ? null : h('div', { class: 'sweep-summary' },
          h('p', { class: 'drawer-label' }, 'Summary'),
          h('code', { class: 'confirm-command mono drawer-command', tabindex: '0', 'data-summary-path': '' }, model.summaryPath),
          copyButton('Copy the summary path', model.summaryPath, 'Summary path copied', 'copy-summary')),
        order === null ? null : h('div', { class: 'sweep-merge' }, h('p', { class: 'drawer-label' }, 'Merge order and actions', copyTextButton('merge order', listText(model.order.map((step) => [step.action, step.prs.map((number) => `#${number}`).join(', ')].filter((part) => part !== '').join(' ')), true), 'copy-merge-order', options.say)), order),
        model.rows.length === 0 ? null : h('div', { class: 'sweep-rows' },
          h('p', { class: 'drawer-label' }, `Pull requests · ${model.rows.length}`),
          h('ul', { class: 'drawer-list sweep-row-list' }, model.rows.map((row) => rowCard(row, sweep)))),
        // a waiting sweep's own card carries its resume command
        sweep.status === 'needsInput' ? null : resumeBlock(sweep.resume))
    },
  })

  const listPart = (view: SweepsView, current: SweepView | null): Part => ({
    key: 'list',
    sig: sweepListSignature(view.items, current?.id ?? null),
    build: () => {
      const rows = sweepList(view.items, current?.id ?? null)
      return section('list', 'Earlier sweeps',
        rows.length === 0 ? h('p', { class: 'muted' }, 'No sweeps yet.') : h('ul', { class: 'drawer-list' },
          rows.map((row) => {
            const open = h('button', { type: 'button', class: 'button button-small', 'aria-pressed': String(row.selected), 'data-focus-key': `sweep-pick:${row.id}`, 'aria-label': `Show the ${row.label.toLowerCase()}` }, row.selected ? 'Shown' : 'Show')
            open.addEventListener('click', () => {
              shownId = row.id
              marked = null
              render()
            })
            return h('li', { class: 'drawer-item' },
              h('span', { class: 'drawer-item-main' }, h('span', { class: 'drawer-item-name' }, row.label), tag(row.text, row.tone), open),
              h('span', { class: 'drawer-item-meta' }, ageSpan(row.startedAt, 'started ', options.nowMs()), row.cost === null ? '' : ` · ${row.cost}`))
          })))
    },
  })

  // ---- drawing ----

  const gotoRow = (number: number): void => {
    marked = number
    scrollPending = true
    render()
  }

  const render = (): void => {
    const view = sweeps()
    if (view === null) return
    const current = shown()
    const active = document.activeElement
    const focusedKey = active instanceof HTMLElement && root.contains(active) ? active.dataset.focusKey ?? 'heading' : null
    const scroll = body.scrollTop
    setText(subLine, view.start.repo)
    // after focus is noted, so focus on a back button that goes moves to the heading, as for any part that goes
    backButton.show(back?.anchor ?? null)

    const items: (Part | Keyed)[] = []
    items.push(startPart(view, view.items[0] ?? null))
    if (current !== null) {
      for (const card of sweepCards(current)) {
        if (card === 'queued') items.push(queuedCard(current))
        else if (card === 'running') items.push(runningCard(current))
        else if (card === 'waiting') items.push(waitingCard(current))
        else items.push(resultCard(current))
      }
    }
    items.push(listPart(view, current))
    sync(body, items)

    for (const element of root.querySelectorAll<HTMLElement>('[data-age]')) {
      setText(element, `${element.dataset.agePrefix ?? ''}${formatSince(element.dataset.age ?? '', options.nowMs())}`)
    }
    paintConfirm()
    if (scrollPending && marked !== null) {
      const row = root.querySelector<HTMLElement>(`#sweep-row-${marked}`)
      if (row !== null) {
        scrollPending = false
        row.scrollIntoView({ block: 'center' })
        // a row marked from outside takes keyboard focus, so a screen reader lands on it
        row.setAttribute('tabindex', '-1')
        row.focus({ preventScroll: true })
      }
    } else if (body.scrollTop !== scroll) {
      body.scrollTop = scroll
    }
    if (focusedKey !== null && (document.activeElement === null || document.activeElement === document.body)) {
      focusKey(focusedKey === 'heading' ? null : focusedKey)
    }
  }

  // a confirmation outlives nothing: a start's confirmation needs the start to still be available; a stop's confirmation needs its sweep to still be in flight, since removing a queued sweep still holds once it has started (the stop is for the same sweep); and a post's confirmation needs the server's offer to be exactly what it showed, the CI state included, on the sweep on show
  const dropStaleConfirm = (view: SweepsView): void => {
    if (confirm === null || busy) return
    const asked = confirm
    const stillAsked = asked.type === 'start'
      ? view.start.unavailable === null
      : asked.type === 'stop'
        ? view.items.some((sweep) => sweep.id === asked.id && inFlight(sweep))
        : shown()?.id === asked.sweepId && sweepPostHolds(asked, offerOf(asked.number))
    if (stillAsked) return
    confirm = null
    confirmFrom = null
    error = ''
    postAllow = null
  }

  const slideOut = slideOutsOf(document).create({
    root,
    heading,
    closed: () => {
      back = null
      backButton.show(null)
      confirm = null
      postAllow = null
      busy = false
      stopping = null
      marked = null
      scrollPending = false
    },
    // a confirmation closes before the drawer, on Escape and on a press outside alike
    escape: () => {
      if (confirm === null || busy) return false
      cancelConfirm()
      return true
    },
    asking: () => confirm !== null,
    busy: () => busy,
  })
  const close = (): void => slideOut.close()

  const update = (): void => {
    if (!slideOut.isOpen()) return
    const view = sweeps()
    if (view === null) return
    // a sweep that was stopping has settled
    const current = shown()
    if (stopping !== null && !view.items.some((sweep) => sweep.id === stopping && sweep.status === 'running')) stopping = null
    // a new sweep appears: follow it when the drawer was following the newest
    const status = `${current?.id}:${current?.status}`
    if (status !== seenStatus) {
      seenStatus = status
      if (inFlight(current) && confirm?.type === 'start') confirm = null
    }
    dropStaleConfirm(view)
    render()
  }

  const open = (from: SweepOpener | null, show: { sweepId?: number, pr?: number, ask?: boolean, back?: SweepBack } = {}): void => {
    back = show.back ?? null
    if (!slideOut.isOpen()) {
      confirm = null
      confirmFrom = null
      postAllow = null
      busy = false
      error = ''
      stopping = null
      seenStatus = ''
    }
    shownId = show.sweepId ?? null
    marked = show.pr ?? null
    scrollPending = show.pr !== undefined
    slideOut.open((scope) => from === null ? null : scope.querySelector<HTMLElement>(focusKeySelector(from.key)), update)
    if (show.ask === true && !busy) askStart()
    if (scrollPending) render()
  }

  closeButton.addEventListener('click', close)

  return {
    open,
    close,
    update,
    isOpen: slideOut.isOpen,
    busy: () => slideOut.isOpen() && busy,
    focusKey,
  }
}
