// public/workform.ts
// Create work item and Attach for one PR (section 13 of DESIGN.md, The pages): a small panel opened from a PR row on the PR page or from the Work tab's Unlinked PRs, with the two forms behind a switch. Create makes the Dispatch task with the title and ticket shown, both editable, then attaches the PR; Attach links the PR to a work item chosen from the list. Nothing is sent before its button is pressed
import type { WorkItemView } from '../src/work.ts'
import { h } from './dom.ts'
import { editedFrom } from './slideout.ts'
import { attachPr, createFromPr, failText } from './workapi.ts'

export type PrChoice = { number: number, title: string, tickets: readonly string[] }
export type FormMode = 'create' | 'attach'

// the ticket a new work item is offered: the PR's one key, when it has exactly one and no work item carries it already (that item would have the PR, or two would, which is why it is unlinked)
export const offeredTicket = (pr: PrChoice, items: readonly Pick<WorkItemView, 'ticketKey'>[]): string => {
  const keys = pr.tickets.map((key) => key.toUpperCase()).filter((key) => key !== 'NO-TICKET')
  if (keys.length !== 1) return ''
  const [key] = keys as [string]
  return items.some((item) => item.ticketKey === key) ? '' : key
}

// the items a PR may be attached to: every one that is not done, in the list's order
export const attachChoices = <T extends Pick<WorkItemView, 'status'>>(items: readonly T[]): T[] => items.filter((item) => item.status !== 'done')

export type WorkFormOptions = {
  token: string
  pr: PrChoice
  items: readonly WorkItemView[]
  mode: FormMode
  // the PR is on a work item now: the panel closes and the page reads the list again
  done: (id: number, what: string) => void
  cancel: () => void
  // the item an earlier Create made for this PR whose attach failed, so the form opens on retrying that attach
  made?: number | null
  // a Create made the item and the attach failed: the caller keeps the id for the next time the panel opens
  onMade?: (id: number) => void
  // a request is on its way (true) or has ended (false)
  onBusy?: (on: boolean) => void
}

let formCount = 0

// the panel's contents: the switch, the form of the mode chosen, and a status line for a refusal
export const workForm = (options: WorkFormOptions): HTMLElement => {
  const { pr, items, token } = options
  formCount += 1
  const idOf = (name: string): string => `work-form-${formCount}-${name}`
  const root = h('div', { class: 'work-form', 'data-pr': pr.number })
  const status = h('p', { class: 'work-form-status', role: 'status' })
  let mode = options.mode
  let busy = false
  // the work item Create made when attaching the PR to it then failed: a retry attaches to this one rather than making a second Dispatch task
  let made: number | null = options.made ?? null

  const fail = (text: string): void => {
    status.textContent = text
    status.dataset.tone = 'red'
  }

  const setBusy = (on: boolean): void => {
    busy = on
    options.onBusy?.(on)
    for (const control of root.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>('button, input, select')) control.disabled = on
  }

  const switcher = (): HTMLElement => h('div', { class: 'segmented work-form-switch', role: 'group', 'aria-label': 'Create or attach' },
    ...(['create', 'attach'] as const).map((key) => {
      const button = h('button', { type: 'button', class: 'segment', 'aria-pressed': key === mode ? 'true' : 'false', 'data-mode': key }, key === 'create' ? 'Create work item' : 'Attach to one')
      button.addEventListener('click', () => {
        if (busy || mode === key) return
        mode = key
        draw()
      })
      return button
    }))

  const actions = (label: string): HTMLElement => {
    const cancel = h('button', { type: 'button', class: 'button button-small', 'data-work-cancel': '' }, 'Cancel')
    cancel.addEventListener('click', () => options.cancel())
    return h('div', { class: 'work-form-actions' }, h('button', { type: 'submit', class: 'button button-small button-primary' }, label), cancel)
  }

  // after a create whose attach failed: the item stands, and the button only attaches the PR to it
  const retryForm = (id: number): HTMLFormElement => {
    const form = h('form', { class: 'work-form-body', 'data-form': 'retry', novalidate: true },
      h('p', { class: 'hint' }, `Work item #${id} was made, but #${pr.number} is not attached to it yet.`),
      actions(`Attach to #${id}`))
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      if (busy) return
      setBusy(true)
      status.textContent = 'Attaching…'
      delete status.dataset.tone
      void attachPr(token, id, pr.number).then((answer) => {
        setBusy(false)
        if (answer.ok) options.done(id, `Created work item #${id} with #${pr.number}`)
        else fail(`#${pr.number} could not be attached to work item #${id}: ${failText(answer)}`)
      })
    })
    return form
  }

  const createForm = (): HTMLFormElement => {
    if (made !== null) return retryForm(made)
    const title = h('input', { id: idOf('title'), class: 'input', type: 'text', maxlength: 300, autocomplete: 'off', required: true })
    title.value = pr.title
    title.dataset.prefill = title.value
    const ticket = h('input', { id: idOf('ticket'), class: 'input mono', type: 'text', maxlength: 40, autocomplete: 'off', placeholder: 'none', spellcheck: 'false' })
    ticket.value = offeredTicket(pr, items)
    ticket.dataset.prefill = ticket.value
    const form = h('form', { class: 'work-form-body', 'data-form': 'create', novalidate: true },
      h('label', { class: 'work-form-label', for: idOf('title') }, 'Title'), title,
      h('label', { class: 'work-form-label', for: idOf('ticket') }, 'Ticket key'), ticket,
      h('p', { class: 'hint' }, `Makes a task in the Dispatch project and attaches #${pr.number} to it.`),
      actions('Create work item'))
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      if (busy) return
      if (title.value.trim() === '') return fail('A work item needs a title.')
      setBusy(true)
      status.textContent = 'Creating…'
      delete status.dataset.tone
      void createFromPr(token, pr.number, { title: title.value, ticketKey: ticket.value }).then((answer) => {
        setBusy(false)
        if (answer.ok) return options.done(answer.id, `Created work item #${answer.id} with #${pr.number}`)
        if (answer.made !== null) {
          made = answer.made
          options.onMade?.(answer.made)
          draw()
        }
        fail(answer.error)
      })
    })
    return form
  }

  const attachForm = (): HTMLFormElement => {
    const choices = attachChoices(items)
    if (choices.length === 0) {
      const form = h('form', { class: 'work-form-body', 'data-form': 'attach' }, h('p', { class: 'hint' }, 'No open work item to attach to: create one instead.'), actions('Attach'))
      form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled = true
      form.addEventListener('submit', (event) => event.preventDefault())
      return form
    }
    const select = h('select', { id: idOf('item'), class: 'input' },
      ...choices.map((item) => h('option', { value: item.id }, `#${item.id} ${item.title}${item.ticketKey === null ? '' : ` (${item.ticketKey})`}`)))
    select.value = String(choices[0]!.id)
    const form = h('form', { class: 'work-form-body', 'data-form': 'attach', novalidate: true },
      h('label', { class: 'work-form-label', for: idOf('item') }, 'Work item'), select,
      actions('Attach'))
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      if (busy) return
      const id = Number(select.value)
      if (!Number.isSafeInteger(id) || id < 1) return fail('Choose a work item.')
      setBusy(true)
      status.textContent = 'Attaching…'
      delete status.dataset.tone
      void attachPr(token, id, pr.number).then((answer) => {
        setBusy(false)
        if (answer.ok) options.done(id, `Attached #${pr.number} to work item #${id}`)
        else fail(failText(answer))
      })
    })
    return form
  }

  const draw = (): void => {
    status.textContent = ''
    delete status.dataset.tone
    root.replaceChildren(
      h('p', { class: 'work-form-pr' }, h('span', { class: 'mono' }, `#${pr.number}`), ' ', pr.title),
      switcher(),
      mode === 'create' ? createForm() : attachForm(),
      status)
  }
  draw()
  return root
}

// the panel itself: one at a time, placed under the control that opened it, closed by Cancel, Escape, a press outside it, or a success. Text typed in it and not sent keeps it open against Escape, a press outside, and another PR's button, and it says so; Cancel discards the text. While a request is on its way nothing closes it, so what the request ends with is always seen; and an item a Create made whose attach failed is kept by PR, so the panel opened again for that PR offers only the attach to it, never a second task
export type WorkPopover = { open: (anchor: HTMLElement, options: Omit<WorkFormOptions, 'cancel' | 'made' | 'onMade' | 'onBusy'>) => void, close: () => void, isOpen: () => boolean, busy: () => boolean }

export const createWorkPopover = (doc: Document): WorkPopover => {
  let panel: HTMLElement | null = null
  let opener: HTMLElement | null = null
  let busy = false
  const madeFor = new Map<number, number>()
  const close = (force = false): void => {
    if (panel === null || (busy && !force)) return
    busy = false
    panel.remove()
    panel = null
    opener?.focus()
    opener = null
  }
  // true when the panel holds an edit of what its fields were offered with (editedFrom), which it then says
  const held = (): boolean => {
    if (panel === null || busy) return false
    if (![...panel.querySelectorAll<HTMLInputElement>('input[data-prefill]')].some((field) => editedFrom(field.dataset.prefill ?? '', field.value))) return false
    const status = panel.querySelector<HTMLElement>('.work-form-status')
    if (status !== null) {
      status.textContent = 'Not closed: the text you typed has not been sent. Cancel discards it.'
      status.dataset.tone = 'red'
    }
    return true
  }
  doc.addEventListener('keydown', (event) => {
    if (panel !== null && event.key === 'Escape') {
      event.preventDefault()
      if (!held()) close()
    }
  })
  doc.addEventListener('pointerdown', (event) => {
    if (panel === null) return
    const target = event.target as Node | null
    if (target !== null && (panel.contains(target) || opener?.contains(target) === true)) return
    if (!held()) close()
  })
  return {
    open: (anchor, options) => {
      if (busy || held()) return
      close()
      opener = anchor
      const number = options.pr.number
      panel = h('div', { class: 'work-popover', role: 'dialog', 'aria-label': `Work item for #${number}` },
        workForm({
          ...options,
          made: madeFor.get(number) ?? null,
          onMade: (id) => madeFor.set(number, id),
          onBusy: (on) => {
            busy = on
          },
          cancel: () => close(),
          done: (id, what) => {
            madeFor.delete(number)
            close(true)
            options.done(id, what)
          },
        }))
      const rect = anchor.getBoundingClientRect()
      const top = (rect.bottom ?? rect.top ?? 0) + (doc.defaultView?.scrollY ?? 0) + 4
      const left = Math.max(8, Math.min(rect.left + (doc.defaultView?.scrollX ?? 0), (doc.defaultView?.innerWidth ?? 1024) - 380))
      panel.style.setProperty('top', `${top}px`)
      panel.style.setProperty('left', `${left}px`)
      doc.body.append(panel)
      panel.querySelector<HTMLElement>('input, select')?.focus()
    },
    close: () => close(),
    isOpen: () => panel !== null,
    busy: () => busy,
  }
}
