// public/queuemenu.ts
// the header's Work queue button and its popover (queueview.ts says what each reads), the same on the PR page and the Board: the on/off switch with how long it stays on, what it would start next and what it leaves to the owner, Run queue, which starts the list once and says what it did, and Log and Settings. Hidden while work items are off
import type { QueueRun, QueueSpan, QueueView } from '../src/queue.ts'
import { popoverFocus } from './autoreviewbar.ts'
import { append, h } from './dom.ts'
import { queueIndicator, queuePopoverOf, queueRunLines, queueRunRequest, queueSwitchRequest, spanWords } from './queueview.ts'
import type { QueueLine } from './queueview.ts'
import { refusedText } from './routerview.ts'
import { sendRun } from './runapi.ts'

export type QueueMenu = {
  // after each draw or read: the button, and the popover when it is open
  update: () => void
  isOpen: () => boolean
  close: (returnFocus?: boolean) => void
}

type Deps = {
  root: HTMLElement
  button: HTMLButtonElement
  popover: HTMLElement
  token: string
  nowMs: () => number
  queue: () => QueueView | null
  // the switch was turned or the list was run: a page nothing is pushed to reads the queue again
  changed: () => Promise<void> | void
  // Log was pressed: the popover has closed
  onLog: () => void
  // announces what a press did, which may be long after it, with the popover closed
  say: (text: string) => void
}

export const createQueueMenu = ({ root, button, popover, token, nowMs, queue, changed, onLog, say }: Deps): QueueMenu => {
  let open = false
  let sending: 'switch' | 'run' | null = null
  // why a request was refused, and what the last press of Run queue did: shown until the popover closes after they came
  let message = ''
  let did: ReturnType<typeof queueRunLines> = []
  let drawn = ''

  const close = (returnFocus = false): void => {
    if (!open) return
    open = false
    message = ''
    did = []
    popover.hidden = true
    button.setAttribute('aria-expanded', 'false')
    if (returnFocus) button.focus()
  }

  const section = (title: string, lines: readonly QueueLine[], more: string | null): HTMLElement | null => lines.length === 0 ? null : h('section', { class: 'auto-section' },
    h('h3', { class: 'auto-heading' }, title),
    h('ul', { class: 'auto-list router-lines' }, lines.map((line) => h('li', {},
      h('a', { href: `/work/${line.id}`, 'data-queue-item': line.id, 'data-focus-key': line.key }, line.text),
      line.detail === null ? null : h('span', { class: 'router-line-detail' }, line.detail)))),
    more === null ? null : h('p', { class: 'auto-note' }, more))

  const spanButton = (span: QueueSpan): HTMLElement =>
    h('button', { type: 'button', class: 'button button-small', 'data-queue-span': span, 'data-focus-key': `queue-span:${span}`, disabled: sending !== null }, spanWords[span])

  const draw = (): void => {
    const current = queue()
    if (current === null || !open) return
    const model = queuePopoverOf(current, nowMs())
    // rebuilt only when what it says changes, so a control is never replaced under the keyboard
    const sig = JSON.stringify([model, sending, message, did])
    if (sig === drawn) return
    drawn = sig
    const active = document.activeElement
    const focusedKey = active instanceof HTMLElement && popover.contains(active) ? active.dataset.focusKey ?? '' : null
    const running = sending === 'run' || model.busy
    popover.replaceChildren()
    append(popover, [
      h('div', { class: 'router-head' },
        h('h2', { class: 'auto-title' }, 'Work queue'),
        model.on ? h('button', { type: 'button', class: 'button button-small', 'data-queue-off': '', 'data-focus-key': 'queue-off', disabled: sending !== null }, sending === 'switch' ? 'Saving…' : 'Turn off') : null),
      h('p', { class: 'auto-state' }, model.now),
      h('p', { class: 'auto-today' }, model.today),
      h('div', { class: 'queue-spans', role: 'group', 'aria-label': model.on ? 'Change when the work queue turns off' : 'Turn the work queue on' }, spanButton('window'), spanButton('twoHours'), spanButton('off')),
      section('Next', model.next, model.nextMore),
      model.empty === null ? null : h('p', { class: 'auto-note' }, model.empty),
      section('Left to you', model.held, model.heldMore),
      h('div', { class: 'auto-footer' },
        h('button', { type: 'button', class: 'button button-primary', 'data-queue-run': '', 'data-focus-key': 'queue-run', disabled: sending !== null || model.busy, title: 'Start the list once now, whatever the switch and the active hours say. The limits still hold' }, running ? 'Running…' : 'Run queue'),
        h('button', { type: 'button', class: 'button', 'data-queue-log': '', 'data-focus-key': 'queue-log', title: 'Every build the queue started, and everything it left and why' }, 'Log'),
        h('a', { class: 'auto-settings', 'data-focus-key': 'queue-settings', href: '/settings.html#work-queue' }, 'Settings')),
      did.length === 0 ? null : h('ul', { class: 'auto-list router-lines', 'data-queue-did': '' }, did.map((line) => h('li', { class: line.tone === 'warn' ? 'auto-warn' : '' }, line.text))),
      h('p', { class: message === '' ? 'auto-note' : 'auto-note auto-warn', role: 'status' }, message),
    ])
    const enabledKeys = [...popover.querySelectorAll<HTMLElement>('[data-focus-key]')].filter((el) => el.getAttribute('disabled') === null).map((el) => el.dataset.focusKey ?? '')
    const focus = popoverFocus(focusedKey, enabledKeys)
    if (focus.target === 'toggle') button.focus({ preventScroll: true })
    else if (focus.target === 'key') popover.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focus.key)}"]`)?.focus({ preventScroll: true })
  }

  const update = (): void => {
    const current = queue()
    root.hidden = current === null
    if (current === null) {
      close()
      return
    }
    const shown = queueIndicator(current)
    if (button.getAttribute('aria-label') !== shown.text) {
      button.setAttribute('aria-label', shown.text)
      button.title = shown.text
    }
    if (button.dataset.queue !== shown.state) button.dataset.queue = shown.state
    draw()
  }

  // the pressed control is disabled while its request is out, which moves focus to the header's button; it goes back to the control that stands in its place
  const refocus = (selector: string): void => {
    if (open && document.activeElement === button) popover.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true })
  }

  const turn = async (span: QueueSpan | null): Promise<void> => {
    if (queue() === null || sending !== null) return
    sending = 'switch'
    message = ''
    draw()
    const answer = await sendRun(queueSwitchRequest(span, token))
    message = answer.ok ? '' : refusedText(answer.status, answer.error)
    await changed()
    sending = null
    update()
    refocus(span === null ? '[data-queue-span]' : '[data-queue-off]')
  }

  // the answer comes when the pass is over, a fetch and a worktree for each build it starts
  const run = async (): Promise<void> => {
    if (queue() === null || sending !== null) return
    sending = 'run'
    message = ''
    did = []
    draw()
    const answer = await sendRun(queueRunRequest(token))
    if (answer.ok) did = queueRunLines(answer.value as QueueRun)
    else message = refusedText(answer.status, answer.error)
    say(answer.ok ? did.map((line) => line.text).join(' ') : message)
    await changed()
    sending = null
    update()
    refocus('[data-queue-run]')
  }

  button.addEventListener('click', () => {
    if (open) return close()
    open = true
    drawn = ''
    popover.hidden = false
    button.setAttribute('aria-expanded', 'true')
    draw()
  })

  popover.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (target === null) return
    if (target.closest('button[data-queue-off]') !== null) return void turn(null)
    const span = target.closest<HTMLElement>('button[data-queue-span]')
    if (span !== null) return void turn(span.dataset.queueSpan as QueueSpan)
    if (target.closest('button[data-queue-run]') !== null) return void run()
    if (target.closest('button[data-queue-log]') === null) return
    close()
    onLog()
  })

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && open && !event.defaultPrevented) {
      event.preventDefault()
      close(true)
    }
  })
  document.addEventListener('pointerdown', (event) => {
    if (open && event.target instanceof Node && !root.contains(event.target)) close()
  })

  return { update, isOpen: () => open, close }
}
