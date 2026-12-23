// public/accountmenu.ts
// the portrait in the left panel's foot and its menu (section 6 of DESIGN.md, The left panel): the viewer's avatar, opening the handle, links to Reports and Settings, and the Sign out form, which instance.ts shows only on a signed-in page served through the proxy. Escape and a press outside close it, and Escape returns focus to the portrait
import type { PersonView } from '../src/derive.ts'
import { avatar } from './cells.ts'
import { setText } from './dom.ts'

// the portrait's accessible name and tooltip
export const accountLabel = (login: string): string => `Account menu for @${login}`

export type AccountMenu = {
  // after each draw: the portrait, its name, and the handle, rebuilt only when the viewer changes
  update: () => void
  isOpen: () => boolean
  close: (returnFocus?: boolean) => void
}

type Deps = {
  root: HTMLElement
  button: HTMLButtonElement
  portrait: HTMLElement
  menu: HTMLElement
  handle: HTMLElement
  viewer: () => PersonView | null
}

export const createAccountMenu = ({ root, button, portrait, menu, handle, viewer }: Deps): AccountMenu => {
  let open = false
  let drawn = ''

  const close = (returnFocus = false): void => {
    if (!open) return
    open = false
    menu.hidden = true
    button.setAttribute('aria-expanded', 'false')
    if (returnFocus) button.focus()
  }

  const update = (): void => {
    const person = viewer()
    if (person === null) return
    const sig = JSON.stringify(person)
    if (sig === drawn) return
    drawn = sig
    portrait.replaceChildren(avatar(person, 'header'))
    const label = accountLabel(person.login)
    button.setAttribute('aria-label', label)
    button.title = label
    setText(handle, `@${person.login}`)
  }

  button.addEventListener('click', () => {
    if (open) {
      close()
      return
    }
    open = true
    menu.hidden = false
    button.setAttribute('aria-expanded', 'true')
  })

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && open && !event.defaultPrevented) {
      event.preventDefault()
      close(true)
    }
  })
  document.addEventListener('pointerdown', (event) => {
    if (open && event.target instanceof Element && !root.contains(event.target)) close()
  })

  return { update, isOpen: () => open, close }
}
