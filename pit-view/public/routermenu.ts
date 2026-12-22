// public/routermenu.ts
// the header's fix router button and its popover (routerview.ts says what each reads): a wrench beside Auto-review, gray while the router is off, with the count of PRs that need the owner; the popover has the on/off switch, what needs the owner, what is being fixed, and what else is seen, each opening its PR's drawer, and Log and Settings. Hidden when the server has no router
import type { RouterView } from '../src/router.ts'
import { popoverFocus } from './autoreviewbar.ts'
import { append, h, setText } from './dom.ts'
import { popoverOf, refusedText, routerIndicator, switchRequest } from './routerview.ts'
import type { RouterLine } from './routerview.ts'
import { sendRun } from './runapi.ts'

export type RouterMenu = {
  // after each draw: the button, and the popover when it is open
  update: () => void
  isOpen: () => boolean
  close: (returnFocus?: boolean) => void
}

type Deps = {
  root: HTMLElement
  button: HTMLButtonElement
  count: HTMLElement
  popover: HTMLElement
  token: string
  router: () => RouterView | null
  // Log was pressed, or a PR's line: the popover has closed
  onLog: () => void
  openPr: (number: number) => void
}

export const createRouterMenu = ({ root, button, count, popover, token, router, onLog, openPr }: Deps): RouterMenu => {
  let open = false
  let sending = false
  // why the switch was refused, shown until the popover closes
  let message = ''
  let drawn = ''

  const close = (returnFocus = false): void => {
    if (!open) return
    open = false
    message = ''
    popover.hidden = true
    button.setAttribute('aria-expanded', 'false')
    if (returnFocus) button.focus()
  }

  const section = (title: string, lines: readonly RouterLine[]): HTMLElement | null => lines.length === 0 ? null : h('section', { class: 'auto-section' },
    h('h3', { class: 'auto-heading' }, title),
    h('ul', { class: 'auto-list router-lines' }, lines.map((line) => h('li', {},
      h('button', { type: 'button', class: 'link-button', 'data-router-pr': line.number, 'data-focus-key': line.key, title: line.title }, line.text),
      h('span', { class: 'router-line-detail' }, line.detail)))))

  const draw = (): void => {
    const current = router()
    if (current === null || !open) return
    const model = popoverOf(current)
    // rebuilt only when what it says changes, so a control is never replaced under the keyboard
    const sig = JSON.stringify([model, sending, message])
    if (sig === drawn) return
    drawn = sig
    const active = document.activeElement
    const focusedKey = active instanceof HTMLElement && popover.contains(active) ? active.dataset.focusKey ?? '' : null
    popover.replaceChildren()
    append(popover, [
      h('div', { class: 'router-head' },
        h('h2', { class: 'auto-title' }, 'Fix router'),
        h('button', { type: 'button', role: 'switch', class: 'button button-small', 'aria-checked': String(model.enabled), 'aria-label': 'Fix router', 'data-router-switch': '', 'data-focus-key': 'router-switch', disabled: sending }, sending ? 'Saving…' : model.enabled ? 'Turn off' : 'Turn on')),
      h('p', { class: 'auto-state' }, model.now),
      section('Needs you', model.needsYou),
      section('Being fixed', model.fixing),
      section(model.enabled ? 'Also seen' : 'Seen', model.seen),
      model.needsYou.length + model.fixing.length + model.seen.length === 0 ? h('p', { class: 'auto-note' }, 'Nothing on your open PRs needs a fix.') : null,
      h('div', { class: 'auto-footer' },
        h('button', { type: 'button', class: 'button', 'data-router-log': '', 'data-focus-key': 'router-log', title: 'What the router saw, what it did, and why' }, 'Log'),
        h('a', { class: 'auto-settings', 'data-focus-key': 'router-settings', href: '/settings.html#fix-router' }, 'Settings')),
      h('p', { class: message === '' ? 'auto-note' : 'auto-note auto-warn', role: 'status' }, message),
    ])
    const enabledKeys = [...popover.querySelectorAll<HTMLElement>('[data-focus-key]')].filter((el) => el.getAttribute('disabled') === null).map((el) => el.dataset.focusKey ?? '')
    const focus = popoverFocus(focusedKey, enabledKeys)
    if (focus.target === 'toggle') button.focus({ preventScroll: true })
    else if (focus.target === 'key') popover.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focus.key)}"]`)?.focus({ preventScroll: true })
  }

  const update = (): void => {
    const current = router()
    root.hidden = current === null
    if (current === null) {
      close()
      return
    }
    const shown = routerIndicator(current)
    if (button.getAttribute('aria-label') !== shown.text) {
      button.setAttribute('aria-label', shown.text)
      button.title = shown.text
    }
    if (button.dataset.router !== shown.state) button.dataset.router = shown.state
    count.hidden = shown.count === 0
    setText(count, String(shown.count))
    draw()
  }

  const flip = async (): Promise<void> => {
    const current = router()
    if (current === null || sending) return
    sending = true
    message = ''
    draw()
    const answer = await sendRun(switchRequest(!current.enabled, token))
    sending = false
    message = answer.ok ? '' : refusedText(answer.status, answer.error)
    draw()
    // the switch was disabled while it was sent, which moved focus to the header's button; it goes back to the switch
    if (open && document.activeElement === button) popover.querySelector<HTMLElement>('[data-router-switch]')?.focus({ preventScroll: true })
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
    if (target.closest('button[data-router-switch]') !== null) return void flip()
    if (target.closest('button[data-router-log]') !== null) {
      close()
      return onLog()
    }
    const line = target.closest<HTMLElement>('button[data-router-pr]')
    if (line === null) return
    close()
    openPr(Number(line.dataset.routerPr))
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
