// public/promptdialog.ts
// the P3 prompt dialog (section 8 of DESIGN.md, Resolve P3s): a modal that shows the ready-to-copy prompt for resolving an approved PR's P3 findings, with Copy prompt and Close. Opening it starts nothing and sends nothing; the prompt comes from the row the server derived. It lives inside the drawer's element, so a press in it is the drawer's own, and it takes its own Escape before the page's handler sees it
import { copyPromptButton } from './copyreport.ts'
import { h } from './dom.ts'

export type P3Dialog = {
  // shows the prompt for #number; focus returns to the element that had it when the dialog closes
  open: (number: number, prompt: string) => void
  close: () => void
  isOpen: () => boolean
}

export const createP3Dialog = (host: HTMLElement, say: (text: string) => void): P3Dialog => {
  let dialog: HTMLDialogElement | null = null
  let returnTo: HTMLElement | null = null

  const close = (): void => {
    const shown = dialog
    if (shown === null) return
    dialog = null
    if (typeof shown.close === 'function' && shown.open) shown.close()
    shown.remove()
    const target = returnTo
    returnTo = null
    if (target !== null && target.isConnected) target.focus({ preventScroll: true })
  }

  const open = (number: number, prompt: string): void => {
    close()
    returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const text = h('textarea', { id: 'p3-prompt-text', class: 'p3-prompt-text mono', readonly: true, rows: '16', spellcheck: 'false', 'aria-labelledby': 'p3-prompt-heading', 'aria-describedby': 'p3-prompt-note', 'data-focus-key': 'p3-prompt-text' })
    text.value = prompt
    const done = h('button', { type: 'button', class: 'button', 'data-focus-key': 'p3-prompt-close' }, 'Close')
    done.addEventListener('click', close)
    const shown = h('dialog', { class: 'p3-dialog', 'aria-labelledby': 'p3-prompt-heading', 'aria-describedby': 'p3-prompt-note' },
      h('h2', { id: 'p3-prompt-heading', class: 'p3-dialog-title' }, `Prompt to resolve #${number}'s P3s`),
      h('p', { id: 'p3-prompt-note', class: 'drawer-reason' }, 'Copy this into any agent session. Opening this dialog starts nothing and changes nothing on GitHub.'),
      text,
      h('div', { class: 'p3-dialog-actions' }, copyPromptButton(prompt, 'p3-prompt-copy', say), done))
    // Escape closes the dialog alone: the page's handler, which would close the drawer under it, sees the key already handled
    shown.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
    })
    shown.addEventListener('cancel', (event) => {
      event.preventDefault()
      close()
    })
    host.append(shown)
    dialog = shown
    if (typeof shown.showModal === 'function') shown.showModal()
    else shown.setAttribute('open', '')
    text.focus({ preventScroll: true })
    text.select()
  }

  return { open, close, isOpen: () => dialog !== null }
}
