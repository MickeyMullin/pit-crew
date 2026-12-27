// public/startpanel.ts
// the Start panel of a work item (section 13 of DESIGN.md, Builds, The Start panel), opened by the one Start button of a Board card or of the item's page: the provider and any of its models, with the one the rules or the item's estimate choose already picked; Estimate, which asks a low-cost model for the size only when pressed; Copy prompt, which copies and does nothing else; Start, which hands the choice to the page; and, apart from those choices, a trial build of each registry model that is not offered because no build on it has finished. It hangs on the document's body, so a redraw of the page leaves it as it is, and focus goes back to the Start button by its focus key. Every string an agent or the task wrote is set as text
import type { StartProvider, StartView } from '../src/startpanel.ts'
import { copyText } from './agentcell.ts'
import { startFocusKey } from './buildview.ts'
import type { BuildRunner } from './buildview.ts'
import { h } from './dom.ts'
import { formatDayClock } from './format.ts'
import type { Answer } from './runapi.ts'
import { focusedKey, refocus } from './sessionline.ts'
import { estimateItem, failText, readStart } from './workapi.ts'

export type StartPanelOptions = {
  token: string
  // Start was pressed, or with trial a model's Trial build: the panel has closed. A null model leaves it to the rules
  start: (id: number, runner: BuildRunner, model: string | null, trial: boolean) => void
  // the page's live region
  say: (text: string) => void
}
export type StartPanel = {
  // opens the item's panel under its Start button, or closes it when that is the one open
  toggle: (anchor: HTMLElement, id: number) => void
  close: () => void
  isOpen: () => boolean
}

// what the owner has chosen in the open panel over what it offered: a provider, and a model of each
type Picks = { runner: BuildRunner | null, models: Partial<Record<BuildRunner, string | null>> }
type Open = {
  id: number
  root: HTMLElement
  view: StartView | null
  problem: string
  picks: Picks
  estimating: boolean
  // an estimate has answered, which is newer than the read the panel opened with
  estimated: boolean
  status: string
  tone: 'red' | null
}

const article = (word: string): string => /^[aeiou]/i.test(word) ? 'an' : 'a'

// why the model that is picked is the one picked
const pickWords = (view: StartView, provider: StartProvider, own: boolean): string => {
  if (own) return 'Your choice, for this build only.'
  const { source } = provider.pick
  if (source === 'estimate') return `Picked from the estimate: ${view.estimate?.size ?? ''}.`
  if (source === 'size') return `Picked from the size Dispatch suggests: ${view.size ?? ''}.`
  if (source === 'registry') return `The first ${provider.label} model of the model registry.`
  return source === 'slot' ? 'Picked from the build slot of the model settings.' : 'Picked from the agent settings.'
}

export const createStartPanel = (doc: Document, { token, start, say }: StartPanelOptions): StartPanel => {
  let open: Open | null = null
  // the estimates on their way, by item, so a panel closed and opened again waits for the same one
  const estimates = new Map<number, Promise<Answer<StartView>>>()

  const providerOf = (at: Open, view: StartView): StartProvider => {
    const runner = at.picks.runner ?? view.runner
    return view.providers.find((each) => each.runner === runner) ?? view.providers[0]!
  }
  // the owner's pick while the panel still offers it, else the one it came with
  const modelOf = (at: Open, provider: StartProvider): { value: string | null, own: boolean } => {
    const picked = at.picks.models[provider.runner]
    return picked !== undefined && provider.models.some((model) => model.value === picked) ? { value: picked, own: true } : { value: provider.pick.value, own: false }
  }

  const close = (returnFocus = true): void => {
    if (open === null) return
    const { id, root } = open
    open = null
    root.remove()
    if (returnFocus) refocus(doc.body, startFocusKey(id))
  }

  const tell = (at: Open, text: string, tone: Open['tone'] = null): void => {
    at.status = text
    at.tone = tone
    draw(at)
  }

  // the answer of the item's estimate, whichever panel asked for it
  const follow = (at: Open, asked: Promise<Answer<StartView>>): void => {
    at.estimating = true
    void asked.then((answer) => {
      if (open !== at) return
      at.estimating = false
      if (!answer.ok) return tell(at, `The estimate failed: ${failText(answer)}`, 'red')
      at.view = answer.value
      at.problem = ''
      at.estimated = true
      tell(at, answer.value.estimate === null ? '' : `Estimated: ${article(answer.value.estimate.size)} ${answer.value.estimate.size} model`)
    })
  }

  const estimate = (at: Open): void => {
    if (at.estimating || at.view === null) return
    // the answer picks the model, over what was chosen before it was asked for; a choice made while it runs stands
    at.picks.models = {}
    const asked = estimates.get(at.id) ?? estimateItem(token, at.id).finally(() => estimates.delete(at.id))
    estimates.set(at.id, asked)
    follow(at, asked)
    tell(at, 'Estimating the model size…')
  }

  const copy = (at: Open): void => {
    if (at.view === null) return
    void copyText(at.view.prompt).then((copied) => {
      const words = copied ? 'Prompt copied. Pit View has claimed and started nothing: the agent you give it to claims the task.' : 'Could not copy the prompt: the browser refused the clipboard.'
      if (open === at) tell(at, words, copied ? null : 'red')
      else say(words)
    })
  }

  const button = (label: string, key: string, press: () => void, attrs: Record<string, string | boolean> = {}): HTMLButtonElement => {
    const made = h('button', { type: 'button', class: 'button button-small', 'data-start-panel': key, 'data-focus-key': `start-panel:${key}`, ...attrs }, label)
    made.addEventListener('click', press)
    return made
  }

  const choices = (at: Open, view: StartView): (HTMLElement | null)[] => {
    const provider = providerOf(at, view)
    const { value, own } = modelOf(at, provider)
    const select = h('select', { id: 'start-panel-model', class: 'input', 'data-focus-key': 'start-panel:model' },
      ...provider.models.map((model) => h('option', { value: model.value ?? '' }, model.label)))
    select.value = value ?? ''
    select.addEventListener('change', () => {
      at.picks.models[provider.runner] = select.value === '' ? null : select.value
      draw(at)
    })
    return [
      h('div', { class: 'segmented start-panel-providers', role: 'group', 'aria-label': 'Provider' },
        ...view.providers.map(({ runner, label }) => {
          const segment = h('button', { type: 'button', class: 'segment', 'data-start-runner': runner, 'data-focus-key': `start-panel:runner:${runner}`, 'aria-pressed': runner === provider.runner ? 'true' : 'false' }, label)
          segment.addEventListener('click', () => {
            at.picks.runner = runner
            draw(at)
          })
          return segment
        })),
      provider.problem === null ? null : h('p', { class: 'work-problem', 'data-start-problem': '' }, `${provider.label} could not run when last checked: ${provider.problem}. Start checks again.`),
      h('label', { class: 'work-form-label', for: 'start-panel-model' }, 'Model'),
      select,
      h('p', { class: 'hint', 'data-start-why': '' }, pickWords(view, provider, own)),
      own || provider.pick.notice === null ? null : h('p', { class: 'hint', 'data-start-notice': '' }, provider.pick.notice),
    ]
  }

  const estimateRow = (at: Open, view: StartView): HTMLElement => {
    const kept = view.estimate
    return h('div', { class: 'start-panel-estimate' },
      kept === null ? h('p', { class: 'hint' }, 'No estimate of the model size yet.') : h('div', { 'data-estimate': kept.size },
        h('p', {}, h('b', {}, `Estimate: ${kept.size}`), h('span', { class: 'muted' }, ` · ${formatDayClock(kept.at, Date.now())} · ${kept.model}`)),
        kept.reason === null ? null : h('p', { class: 'start-panel-reason' }, kept.reason),
        kept.changed ? h('p', { class: 'work-problem', 'data-estimate-changed': '' }, 'The task has changed since this estimate.') : null),
      button(at.estimating ? 'Estimating…' : kept === null ? 'Estimate' : 'Estimate again', 'estimate', () => estimate(at), { title: 'Asks a low-cost model once how large a model this task needs, and keeps its answer', disabled: at.estimating }))
  }

  // the models the choices above leave out, each with the one way to have it offered; null with none
  const trialRows = (at: Open, { trials }: StartView): HTMLElement | null => trials.length === 0 ? null : h('div', { class: 'start-panel-trials', 'data-start-trials': '' },
    h('p', { class: 'hint' }, 'Not offered yet, since no build on them has finished. A trial build does this work item as Start does, and once it finishes with its PR on GitHub the model is offered.'),
    ...trials.map(({ runner, label, problem, value, model }) => h('div', { class: 'start-panel-trial' },
      button('Trial build', `trial:${value}`, () => {
        close()
        start(at.id, runner, value, true)
      }, { 'aria-label': `Trial build on ${model}` }),
      h('span', {}, `${label}: ${model}`),
      problem === null ? null : h('span', { class: 'work-problem' }, `could not run when last checked: ${problem}`))))

  const draw = (at: Open): void => {
    const focused = focusedKey(at.root, doc.activeElement)
    const { view } = at
    const provider = view === null ? null : providerOf(at, view)
    at.root.replaceChildren(
      h('p', { class: 'work-form-pr' }, h('span', { class: 'mono' }, `#${at.id}`), view === null ? '' : ` ${view.title}`),
      ...(view === null || provider === null
        ? [h('p', { class: at.problem === '' ? 'muted' : 'work-problem' }, at.problem === '' ? 'Reading the task…' : `The task could not be read: ${at.problem}`)]
        : [...choices(at, view), estimateRow(at, view), trialRows(at, view)].filter((part) => part !== null)),
      h('div', { class: 'work-form-actions' },
        ...(view === null || provider === null ? [] : [
          button('Start', 'start', () => {
            const { value } = modelOf(at, provider)
            close()
            start(at.id, provider.runner, value, false)
          }, { class: 'button button-small button-primary', title: 'Claims the Dispatch task, makes a worktree and a branch, and starts a session that builds it, pushes the branch, and opens a draft PR' }),
          button('Copy prompt', 'copy', () => copy(at), { title: 'Copies the task as a prompt for another tool, whose agent claims it; Pit View changes nothing' }),
        ]),
        button('Close', 'close', () => close())),
      h('p', { class: 'work-form-status', role: 'status', 'data-tone': at.tone }, at.status))
    // a control that was disabled or drawn away while it had focus leaves it on the panel
    refocus(at.root, focused)
    if (focused !== null && !at.root.contains(doc.activeElement)) at.root.focus({ preventScroll: true })
    // it grows as answers arrive, and its status line is the last of it
    if (at.root.isConnected) at.root.scrollIntoView({ block: 'nearest' })
  }

  const show = (anchor: HTMLElement, id: number): void => {
    const root = h('div', { class: 'work-popover start-panel', role: 'dialog', 'aria-label': `Start work item #${id}`, tabindex: '-1' })
    const rect = anchor.getBoundingClientRect()
    root.style.setProperty('top', `${(rect.bottom ?? rect.top ?? 0) + (doc.defaultView?.scrollY ?? 0) + 4}px`)
    root.style.setProperty('left', `${Math.max(8, Math.min(rect.left + (doc.defaultView?.scrollX ?? 0), (doc.defaultView?.innerWidth ?? 1024) - 380))}px`)
    const at: Open = { id, root, view: null, problem: '', picks: { runner: null, models: {} }, estimating: false, estimated: false, status: '', tone: null }
    open = at
    const running = estimates.get(id)
    if (running !== undefined) {
      follow(at, running)
      at.status = 'Estimating the model size…'
    }
    draw(at)
    doc.body.append(root)
    root.focus({ preventScroll: true })
    void readStart(id).then((answer) => {
      // an estimate that has answered since is newer than this read
      if (open !== at || at.estimated) return
      if (answer.ok) at.view = answer.value
      else at.problem = failText(answer)
      draw(at)
    })
  }

  doc.addEventListener('keydown', (event) => {
    if (open === null || event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    close()
  })
  doc.addEventListener('pointerdown', (event) => {
    if (open === null) return
    const target = event.target instanceof Element ? event.target : null
    // a press on its own Start button is that button's, which closes it rather than closing and opening it again
    if (target !== null && (open.root.contains(target) || target.closest(`[data-build-start="${open.id}"]`) !== null)) return
    close(false)
  })
  return {
    toggle: (anchor, id) => {
      const same = open?.id === id
      close()
      if (!same) show(anchor, id)
    },
    close: () => close(),
    isOpen: () => open !== null,
  }
}
