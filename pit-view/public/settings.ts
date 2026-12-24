// public/settings.ts
// the Settings page: loads the config, edits it in a form, checks it, and saves it through
// PUT /api/config, which patches open dashboards and starts the refresh a change needs
import type { AutoReviewView } from '../src/autoreview.ts'
import type { Config } from '../src/config.ts'
import type { View } from '../src/poller.ts'
import type { WorkList } from '../src/work.ts'
import { defaultLogDays, logRetentionLine } from './autoreviewlogview.ts'
import { avatar } from './cells.ts'
import { addCustomRow, asReadLine, choicesNeedRedraw, editRow, fallbackChoices, fallbackLines, hermesLine, readOnlyChanged, readOnlyRows, removeRow, routeWarnings, runsOn, setFallback, setSlot, slotChoices, slotControls, slotNotes, slotOf, unsetLabel } from './models-form.ts'
import type { SlotControl } from './models-form.ts'
import type { ModelsRead, RowField } from './models-form.ts'
import { choiceField, registryRow, slotNoteElements } from './modelsview.ts'
import type { RegistryHandlers } from './modelsview.ts'
import { tokenHeader } from './agent.ts'
import { byId, h, setText, svg } from './dom.ts'
import type { Shape } from './dom.ts'
import { browserTimeZone, formatClock, parseTimeFormat, setTimeFormat } from './format.ts'
import { loginAgentText } from './instance.ts'
import {
  atPaneDefaults, autoCapError, avatarChoices, changeKind, configChannel, configPathText, dayNames, densityChoices, errorId, fieldId, inertPostKinds, inertPostNote, instructionsLine, intervalLegacyNote, intervalOptions, isDirty, keepQueueSwitch,
  kindChoices, needsRefresh, nowLine, nowUnsavedNote, postingAsLine, resetPane, scheduleSummary,
  newPerson, newTicket, notifyChoices, openSuggestions, previewPerson, queueRunnerChoices, queueSummary, queueUntilText, refreshChoices, sampleTextsFrom, serverError, sourceChoices, ticketSample, timeFormatChoices, homePageChoices, routerPolicyChoices, routerPolicyFields, routerSwitchChoices,
  postAskIsStale, postSwitchesToTurnOff, postViewerNeededText, postingAsk, postingLoginOf, postingNeedsViewer, resumeLimitText, reviewerTimeoutText, conductorWakeText, toConfig, todayChoices, toForm, validateForm, wantsPostConfirm, weekdayChoices, workStatusText,
} from './settings-form.ts'
import type { AvatarMode, Choice, FieldError, FieldKey, Form, PersonForm, PostConfirmed, PostKind, ResetPane, SampleText, Suggestion, TicketForm, TicketKind } from './settings-form.ts'
import { defaultPane, dirtyPanes, errorCounts, findSettings, opensFind, paneOfField, paneTitle, panes, parseRoute, routeHash, settingEntries } from './settings-nav.ts'
import type { PaneName, Route, SettingEntry } from './settings-nav.ts'
import { keyLines, keyRoute } from './openrouterkey.ts'
import type { KeyView } from './openrouterkey.ts'
import { readToken } from './runapi.ts'
import { mountSidebar } from './sidebar.ts'
import { mountStickyHeader, trackHeight } from './sticky.ts'

const removeIcon: Shape[] = [['path', { d: 'M6 6l12 12' }], ['path', { d: 'M18 6L6 18' }]]

let idCount = 0
const makeId = (): string => {
  idCount += 1
  return `r${idCount}`
}

const sidebar = mountSidebar(document, 'settings')

type Tone = 'normal' | 'ok' | 'error'

type PageState = {
  saved: Config
  form: Form
  texts: SampleText[]
  suggestions: Suggestion[]
  errors: FieldError[]
  // after a refused save the checks follow every edit; before one they wait for Save
  checking: boolean
  saving: boolean
  status: { text: string, tone: Tone } | null
  // the posting switch whose confirmation is open; the switch stays off until it is confirmed
  postAsk: PostKind | null
  // the login that question named when it was drawn
  postAskLogin: string
  // the login each posting switch was confirmed for, until the form is saved or reloaded; a switch already saved on has none
  postConfirmed: PostConfirmed
  // the scheduler's view for the Now line; null when it could not be read
  autoView: AutoReviewView | null
  // what the server reads from the saved models setting; null until it is read, and when it could not be
  modelsView: ModelsRead | null
}

let page: PageState | null = null

const getJson = async <T>(url: string): Promise<T> => {
  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) throw new Error(`GET ${url} answered ${response.status}`)
  return await response.json() as T
}

const options = <T extends string | number>(select: HTMLSelectElement, choices: readonly Choice<T>[], value: T): void => {
  select.replaceChildren(...choices.map((choice) => h('option', { value: String(choice.value) }, choice.label)))
  select.value = String(value)
}

// a row cell: its label, the control, and a slot for the control's error
const cell = (key: FieldKey, name: string, label: string, control: HTMLElement, extra: HTMLElement[] = []): HTMLDivElement =>
  h('div', { class: `cell cell-${name}` },
    h('label', { for: fieldId(key), class: 'row-label' }, label),
    control,
    ...extra,
    h('p', { id: errorId(key), class: 'field-error', hidden: true }))

const textInput = (key: FieldKey, value: string, onInput: (value: string) => void, attrs: Record<string, string> = {}): HTMLInputElement => {
  const input = h('input', { id: fieldId(key), class: 'input', type: 'text', autocomplete: 'off', spellcheck: 'false', ...attrs })
  input.value = value
  input.addEventListener('input', () => onInput(input.value))
  return input
}

const selectInput = <T extends string>(key: FieldKey, choices: readonly Choice<T>[], value: T, onChange: (value: T) => void): HTMLSelectElement => {
  const select = h('select', { id: fieldId(key), class: 'input' })
  options(select, choices, value)
  // the options come from the choices, so the value is one of them
  select.addEventListener('change', () => onChange(select.value as T))
  return select
}

const removeButton = (label: string, onClick: () => void): HTMLButtonElement => {
  const button = h('button', { type: 'button', class: 'icon-button remove', 'aria-label': label, title: label }, svg(removeIcon, { size: 14 }))
  button.addEventListener('click', onClick)
  return button
}

// panes: one shows at a time, and the others stay in the form, hidden, so a field in any of them keeps its value, its error, and its aria-describedby, and Save sends them all

// the hash this page last wrote itself, so the hashchange it causes does not move focus a second time
let writtenHash: string | null = null

const isPaneName = (name: string | undefined): name is PaneName => panes.some((pane) => pane.name === name)

// the element a target names, and the control in it that takes focus: a fieldset (the active days, the notification kinds) takes focus on its first box, and a group or a line is only scrolled to
const focusTarget = (element: HTMLElement): HTMLElement | null => {
  if (element instanceof HTMLFieldSetElement) return element.querySelector<HTMLElement>('input')
  return ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'A'].includes(element.tagName.toUpperCase()) ? element : null
}

// shows one pane and hides the rest, marks it in the sidebar and the phone's select, writes its route to the address when asked, and then goes to the target: inside a closed disclosure it opens it first, a control takes focus, and anything else scrolls into view. With no target and moveFocus, the pane's heading takes focus, so a keyboard or screen reader lands at the top of what opened
const openPane = (name: PaneName, target: string | null, moveFocus = true, writeHash = true): void => {
  for (const pane of document.querySelectorAll<HTMLElement>('.pane')) pane.hidden = pane.dataset.pane !== name
  for (const link of document.querySelectorAll<HTMLElement>('.nav-link')) {
    if (link.dataset.pane === name) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  byId<HTMLSelectElement>('settings-pane-select').value = name
  if (writeHash) {
    const hash = routeHash(name, target)
    if (window.location.hash.slice(1) !== hash) {
      writtenHash = hash
      window.location.hash = hash
    }
  }
  const element = target === null ? null : document.getElementById(target)
  if (element === null) {
    if (moveFocus) byId(`pane-${name}-heading`).focus()
    return
  }
  element.closest('details')?.setAttribute('open', '')
  const control = focusTarget(element)
  if (control !== null && moveFocus) control.focus()
  else element.scrollIntoView({ block: 'center' })
}

// an address to a pane and target: a pane route, an old card anchor, or a bare element id from before the panes, which opens the pane that holds it
const routeOf = (hash: string): Route => {
  const route = parseRoute(hash)
  const raw = hash.replace(/^#/, '')
  if (route.pane !== defaultPane || route.target !== null || raw === '' || raw === defaultPane) return route
  const holder = document.getElementById(raw)?.closest('.pane')?.getAttribute('data-pane') ?? undefined
  return isPaneName(holder) ? { pane: holder, target: raw } : route
}

const openRoute = (hash: string, moveFocus: boolean): void => {
  const route = routeOf(hash)
  // a target is the place the address asks for, so it takes focus even on the first load; a bare pane opened by the address leaves focus where it is
  openPane(route.pane, route.target, moveFocus || route.target !== null, false)
}

// the sidebar's marks: a dot for a pane with unsaved changes, and a count of the errors shown in it; the phone's select says the same in words
const showNavMarks = (changedPanes: readonly PaneName[]): void => {
  if (page === null) return
  const counts = errorCounts(page.errors)
  for (const pane of panes) {
    const dirty = changedPanes.includes(pane.name)
    const count = counts[pane.name] ?? 0
    const link = document.querySelector<HTMLElement>(`.nav-link[data-pane="${pane.name}"]`)
    if (link !== null) {
      const dot = link.querySelector<HTMLElement>('.nav-dirty')
      const badge = link.querySelector<HTMLElement>('.nav-count')
      if (dot !== null) dot.hidden = !dirty
      if (badge !== null) {
        badge.hidden = count === 0
        badge.replaceChildren(String(count), h('span', { class: 'sr-only' }, count === 1 ? ' problem' : ' problems'))
      }
    }
    const option = document.querySelector<HTMLOptionElement>(`#settings-pane-select option[value="${pane.name}"]`)
    if (option !== null) setText(option, [pane.title, ...(dirty ? ['unsaved'] : []), ...(count === 0 ? [] : [`${count} ${count === 1 ? 'problem' : 'problems'}`])].join(' \u00b7 '))
  }
}

// Find a setting: the words each target shows beside it (its hint, More text included), so what is matched is what the page says
const hintOf = (target: string | null): string => {
  if (target === null) return ''
  const element = document.getElementById(target)
  const label = document.querySelector(`label[for="${target}"]`)?.textContent ?? ''
  return `${label} ${document.getElementById(`${target}-hint`)?.textContent ?? ''} ${element?.closest('.group')?.querySelector('.group-heading')?.textContent ?? ''}`
}

let found: SettingEntry[] = []

const clearFind = (): void => {
  byId<HTMLInputElement>('settings-find').value = ''
  showFound('')
}

const openFound = (entry: SettingEntry): void => {
  clearFind()
  openPane(entry.pane, entry.target)
}

const showFound = (query: string): void => {
  found = findSettings(settingEntries, query, hintOf)
  const searching = query.trim() !== ''
  const results = byId('settings-find-results')
  byId('settings-nav-list').hidden = searching
  results.hidden = !searching || found.length === 0
  byId('settings-find-none').hidden = !searching || found.length > 0
  results.replaceChildren(...found.map((entry) => {
    const anchor = h('a', { href: `#${routeHash(entry.pane, entry.target)}` }, h('span', {}, entry.label), h('small', {}, paneTitle(entry.pane)))
    anchor.addEventListener('click', (event) => {
      event.preventDefault()
      openFound(entry)
    })
    return h('li', {}, anchor)
  }))
}

// the sidebar, the phone's select, the More buttons, Find a setting and its / key, and the address
const mountPanes = (): void => {
  let group: string | null = null
  const items: HTMLElement[] = []
  for (const pane of panes) {
    if (pane.group !== group) {
      items.push(pane.group === null ? h('li', { class: 'nav-sep', 'aria-hidden': 'true' }) : h('li', { class: 'nav-group', 'aria-hidden': 'true' }, pane.group))
      group = pane.group
    }
    const link = h('a', { href: `#${pane.name}`, class: 'nav-link', 'data-pane': pane.name },
      h('span', { class: 'nav-name' }, pane.group === null ? pane.title : h('span', {}, h('span', { class: 'sr-only' }, `${pane.group}: `), pane.title)),
      h('span', { class: 'nav-dirty', title: 'Unsaved changes', hidden: true }, h('span', { class: 'sr-only' }, ', unsaved changes')),
      h('span', { class: 'nav-count', hidden: true }))
    link.addEventListener('click', (event) => {
      event.preventDefault()
      openPane(pane.name, null)
    })
    items.push(h('li', {}, link))
  }
  byId('settings-nav-list').replaceChildren(...items)
  const select = byId<HTMLSelectElement>('settings-pane-select')
  select.replaceChildren(...panes.map((pane) => h('option', { value: pane.name }, pane.title)))
  select.addEventListener('change', () => {
    if (isPaneName(select.value)) openPane(select.value, null, false)
  })
  // every More button shows or hides the rest of its hint
  for (const button of document.querySelectorAll<HTMLElement>('.more-btn')) {
    button.addEventListener('click', () => {
      const more = document.getElementById(button.getAttribute('aria-controls') ?? '')
      if (more === null) return
      const open = button.getAttribute('aria-expanded') !== 'true'
      button.setAttribute('aria-expanded', String(open))
      setText(button, open ? 'Less' : 'More')
      more.hidden = !open
    })
  }
  // Maintenance's cleanup item (section 6 of DESIGN.md, Settings page): Preview only shows or hides what is still to be decided. Clean up has no handler and stays disabled until the owner says what stale means
  const preview = byId('maintenance-clean')
  preview.addEventListener('click', () => {
    const open = preview.getAttribute('aria-expanded') !== 'true'
    preview.setAttribute('aria-expanded', String(open))
    setText(preview, open ? 'Hide' : 'Preview')
    byId('maintenance-clean-preview').hidden = !open
  })
  const find = byId<HTMLInputElement>('settings-find')
  find.addEventListener('input', () => showFound(find.value))
  find.addEventListener('keydown', (event) => {
    // Enter opens the first match, and never submits the form
    if (event.key === 'Enter') {
      event.preventDefault()
      const first = found[0]
      if (first !== undefined) openFound(first)
    } else if (event.key === 'Escape' && find.value !== '') {
      event.preventDefault()
      clearFind()
    }
  })
  document.addEventListener('keydown', (event) => {
    const active = document.activeElement
    const typing = active !== null && (['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName.toUpperCase()) || (active as HTMLElement).isContentEditable === true)
    if (!opensFind(event.key, typing, event.metaKey === true || event.ctrlKey === true || event.altKey === true)) return
    event.preventDefault()
    find.focus()
  })
  window.addEventListener('hashchange', () => {
    const hash = window.location.hash.slice(1)
    if (writtenHash !== null && hash === writtenHash) {
      writtenHash = null
      return
    }
    if (page !== null) openRoute(window.location.hash, true)
  })
}

// people

const personPreview = (person: PersonForm): HTMLElement[] => {
  const view = previewPerson(person, page?.saved.people ?? [])
  return [
    avatar(view, 'row'),
    h('span', { class: 'preview-name' }, view.alias === '' ? 'New person' : view.alias),
    h('span', { class: 'preview-color mono' }, view.color ?? 'no color'),
  ]
}

const personRow = (person: PersonForm, index: number): HTMLFieldSetElement => {
  const at = (name: string): FieldKey => `people.${index}.${name}`
  const preview = h('div', { class: 'preview', 'data-preview': person.id }, ...personPreview(person))
  const legend = h('legend', { class: 'sr-only' })
  const remove = removeButton('', () => removePerson(person.id))
  const named = (): void => {
    const login = person.login.trim()
    setText(legend, `Person ${index + 1}${login === '' ? '' : `: ${login}`}`)
    const label = `Remove ${login === '' ? `person ${index + 1}` : login}`
    remove.setAttribute('aria-label', label)
    remove.title = label
  }
  named()
  const edited = (): void => {
    preview.replaceChildren(...personPreview(person))
    named()
    changed()
  }
  const path = textInput(at('avatarPath'), person.avatarPath, (value) => {
    person.avatarPath = value
    edited()
  }, { class: 'input mono', placeholder: '~/Pictures/face.png' })
  const pathWrap = h('div', { class: 'avatar-path' },
    h('label', { for: fieldId(at('avatarPath')), class: 'sr-only' }, 'Image file under ~'),
    path,
    h('p', { id: errorId(at('avatarPath')), class: 'field-error', hidden: true }))
  pathWrap.hidden = person.avatarMode !== 'image'
  const color = h('input', { id: fieldId(at('color')), class: 'input input-color', type: 'color' })
  // a color the picker cannot show keeps the picker's own default, and the check flags it
  if (/^#[0-9A-Fa-f]{6}$/.test(person.color)) color.value = person.color.toLowerCase()
  color.addEventListener('input', () => {
    // the picker answers in lowercase; colors are kept in uppercase like the defaults
    person.color = color.value.toUpperCase()
    edited()
  })
  const jiraNames = h('textarea', { id: fieldId(at('jiraNames')), class: 'input', rows: '2', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'people-jira-hint' })
  jiraNames.value = person.jiraNames
  jiraNames.addEventListener('input', () => {
    person.jiraNames = jiraNames.value
    edited()
  })
  return h('fieldset', { class: 'row person-grid', 'data-row': person.id },
    legend,
    cell(at('login'), 'login', 'GitHub login', textInput(at('login'), person.login, (value) => {
      person.login = value
      edited()
    }, { class: 'input mono' })),
    cell(at('alias'), 'alias', 'Alias', textInput(at('alias'), person.alias, (value) => {
      person.alias = value
      edited()
    })),
    cell(at('initials'), 'initials', 'Initials', textInput(at('initials'), person.initials, (value) => {
      person.initials = value
      edited()
    }, { maxlength: '3' })),
    cell(at('avatarMode'), 'avatar', 'Avatar', selectInput<AvatarMode>(at('avatarMode'), avatarChoices, person.avatarMode, (value) => {
      person.avatarMode = value
      pathWrap.hidden = value !== 'image'
      edited()
      if (value === 'image') path.focus()
    }), [pathWrap]),
    cell(at('color'), 'color', 'Color', color),
    h('div', { class: 'cell cell-preview' }, h('span', { class: 'row-label', 'aria-hidden': 'true' }, 'Preview'), preview),
    h('div', { class: 'cell cell-remove' }, remove),
    cell(at('jiraNames'), 'jira', 'Jira names (optional)', jiraNames),
  )
}

const renderPeople = (): void => {
  if (page === null) return
  const list = byId('people-list')
  list.replaceChildren(...page.form.people.map(personRow))
  byId('people-empty').hidden = page.form.people.length > 0
  renderSuggestions()
}

// a field in another pane opens that pane first, and one inside a closed disclosure opens it; a group of checkboxes (the active days) takes focus on its first box
const focusField = (key: FieldKey): void => {
  openPane(paneOfField(key), fieldId(key))
}

const addPerson = (login = ''): void => {
  if (page === null) return
  page.form.people.push(newPerson(makeId(), login))
  renderPeople()
  changed()
  focusField(`people.${page.form.people.length - 1}.${login === '' ? 'login' : 'alias'}`)
}

const removePerson = (id: string): void => {
  if (page === null) return
  const index = page.form.people.findIndex((person) => person.id === id)
  if (index < 0) return
  page.form.people.splice(index, 1)
  renderPeople()
  changed()
  // focus moves to the row that took its place, or to Add person when none did
  const next = byId('people-list').querySelectorAll<HTMLButtonElement>('.remove')[Math.min(index, page.form.people.length - 1)]
  ;(next ?? byId('add-person')).focus()
}

const renderSuggestions = (): void => {
  if (page === null) return
  const open = openSuggestions(page.suggestions, page.form)
  byId('suggestions').hidden = open.length === 0
  byId('suggestions-list').replaceChildren(...open.map((suggestion) => {
    const label = `Add ${suggestion.login}, seen ${suggestion.count} ${suggestion.count === 1 ? 'time' : 'times'}`
    const button = h('button', { type: 'button', class: 'button button-small suggestion', 'aria-label': label, title: label },
      avatar({ login: suggestion.login, alias: suggestion.login, initials: '', color: null, avatarUrl: suggestion.avatarUrl }, 'pip'),
      h('span', { class: 'mono' }, suggestion.login),
      h('span', { class: 'muted' }, String(suggestion.count)))
    button.addEventListener('click', () => addPerson(suggestion.login))
    return h('li', {}, button)
  }))
}

// tickets

const sampleChip = (system: TicketForm): HTMLElement => {
  if (page === null) return h('span', {})
  const sample = ticketSample(system, page.form.repo, page.texts)
  if (sample.label === null) return h('span', { class: 'muted small' }, sample.reason)
  const tip = `From ${sample.where}; ${sample.url === null ? 'no link, since the base URL is empty' : `links to ${sample.url}`}`
  return h('span', { class: 'ticket', title: tip }, sample.label, h('span', { class: 'sr-only' }, ` (${tip})`))
}

const ticketRow = (system: TicketForm, index: number): HTMLFieldSetElement => {
  const at = (name: string): FieldKey => `tickets.${index}.${name}`
  const sample = h('div', { class: 'sample' }, sampleChip(system))
  const legend = h('legend', { class: 'sr-only' }, `Ticket system ${index + 1}: ${system.name}`)
  const edited = (): void => {
    sample.replaceChildren(sampleChip(system))
    setText(legend, `Ticket system ${index + 1}: ${system.name.trim()}`)
    changed()
  }
  const pattern = textInput(at('pattern'), system.pattern, (value) => {
    system.pattern = value
    edited()
  }, { class: 'input mono' })
  const linked = (): void => {
    pattern.disabled = system.source === 'linked-issues'
    pattern.placeholder = pattern.disabled ? 'linked, no pattern' : '\\b[a-z]+-\\d+\\b'
  }
  linked()
  const enabled = h('input', { id: fieldId(at('enabled')), type: 'checkbox' })
  enabled.checked = system.enabled
  enabled.addEventListener('change', () => {
    system.enabled = enabled.checked
    edited()
  })
  return h('fieldset', { class: 'row ticket-grid', 'data-row': system.id },
    legend,
    h('div', { class: 'cell cell-on' }, h('label', { class: 'check' }, enabled, 'On')),
    cell(at('kind'), 'kind', 'Kind', selectInput<TicketKind>(at('kind'), kindChoices, system.kind, (value) => {
      const next = changeKind(system, value)
      const list = page?.form.tickets
      if (list === undefined) return
      list[index] = next
      renderTickets()
      changed()
      focusField(at('kind'))
    })),
    cell(at('name'), 'name', 'Name', textInput(at('name'), system.name, (value) => {
      system.name = value
      edited()
    })),
    cell(at('source'), 'source', 'Finds tickets in', selectInput(at('source'), sourceChoices, system.source, (value) => {
      system.source = value
      linked()
      edited()
    })),
    h('div', { class: 'cell cell-sample' }, h('span', { class: 'row-label', 'aria-hidden': 'true' }, 'Shows as'), sample),
    h('div', { class: 'cell cell-remove' }, removeButton(`Remove ${system.name.trim() === '' ? `ticket system ${index + 1}` : system.name.trim()}`, () => removeTicket(system.id))),
    cell(at('pattern'), 'pattern', 'Key pattern', pattern),
    cell(at('baseUrl'), 'base', 'Base URL', textInput(at('baseUrl'), system.baseUrl, (value) => {
      system.baseUrl = value
      edited()
    }, { class: 'input mono', placeholder: 'https://tickets.example.com', inputmode: 'url' })),
    cell(at('linkTemplate'), 'template', 'Link template', textInput(at('linkTemplate'), system.linkTemplate, (value) => {
      system.linkTemplate = value
      edited()
    }, { class: 'input mono' })),
  )
}

const renderTickets = (): void => {
  if (page === null) return
  byId('tickets-list').replaceChildren(...page.form.tickets.map(ticketRow))
  byId('tickets-empty').hidden = page.form.tickets.length > 0
}

const refreshSamples = (): void => {
  if (page === null) return
  for (const system of page.form.tickets) {
    const slot = document.querySelector(`[data-row="${system.id}"] .sample`)
    slot?.replaceChildren(sampleChip(system))
  }
}

const removeTicket = (id: string): void => {
  if (page === null) return
  const index = page.form.tickets.findIndex((system) => system.id === id)
  if (index < 0) return
  page.form.tickets.splice(index, 1)
  renderTickets()
  changed()
  const next = byId('tickets-list').querySelectorAll<HTMLButtonElement>('.remove')[Math.min(index, page.form.tickets.length - 1)]
  ;(next ?? byId('add-ticket')).focus()
}

// the fixed fields

const staticText = ['repo', 'viewer', 'idleMinutes', 'bots', 'reportsDir', 'actionsWorkflows', 'maxConcurrentReviews', 'extraReviewInstructions', 'cloneDir', 'autoFrom', 'autoTo', 'autoConcurrency', 'autoDailyLimit', 'workDispatchUrl', 'workProject', 'workClient', 'workConstraints', 'workBranchTemplate', 'routerMaxRounds', 'routerMaxRunning', 'routerTimeoutMinutes', 'queueFrom', 'queueTo', 'queueDailyLimit', 'queueMaxBuilds', 'queueUsageGuard'] as const

// the auto-review switches that need no question, by form key
const autoSwitches = ['autoEnabled', 'autoOthers', 'autoOwn', 'autoDependabot'] as const

const postSwitches: readonly { kind: PostKind, key: 'autoPostOthers' | 'autoPostDependabot' }[] = [
  { kind: 'others', key: 'autoPostOthers' },
  { kind: 'dependabot', key: 'autoPostDependabot' },
]

// a week of day chips over one of the form's lists of days
const fillDays = (id: string, name: string, key: 'autoDays' | 'queueDays'): void => {
  if (page === null) return
  const { form } = page
  byId(id).replaceChildren(...weekdayChoices.map((day) => {
    const box = h('input', { id: fieldId(`${name}.${day.value}`), type: 'checkbox' })
    box.checked = form[key].includes(day.value)
    box.addEventListener('change', () => {
      if (page === null) return
      const without = page.form[key].filter((chosen) => chosen !== day.value)
      page.form[key] = box.checked ? [...without, day.value] : without
      changed()
    })
    box.setAttribute('aria-label', dayNames[day.value])
    return h('label', { class: 'day-chip' }, box, day.label)
  }))
}

const fillStatic = (): void => {
  if (page === null) return
  const { form } = page
  for (const key of staticText) byId<HTMLInputElement>(fieldId(key)).value = form[key]
  // the saved interval is offered even when it is not one of the four, until another value is saved
  options(byId<HTMLSelectElement>(fieldId('autoInterval')), intervalOptions(String(page.saved.autoReview?.intervalMinutes ?? form.autoInterval)), Number(form.autoInterval.trim()))
  options(byId<HTMLSelectElement>(fieldId('refreshSeconds')), refreshChoices, form.refreshSeconds)
  options(byId<HTMLSelectElement>(fieldId('todayStartsAt')), todayChoices(browserTimeZone()), form.todayStartsAt)
  options(byId<HTMLSelectElement>(fieldId('density')), densityChoices, form.density)
  options(byId<HTMLSelectElement>(fieldId('timeFormat')), timeFormatChoices, form.timeFormat)
  options(byId<HTMLSelectElement>(fieldId('homePage')), homePageChoices, form.homePage)
  options(byId<HTMLSelectElement>(fieldId('routerEnabled')), routerSwitchChoices, form.routerEnabled)
  for (const key of Object.values(routerPolicyFields)) options(byId<HTMLSelectElement>(fieldId(key)), routerPolicyChoices, form[key])
  byId<HTMLInputElement>(fieldId('routerMarkReady')).checked = form.routerMarkReady
  byId<HTMLInputElement>(fieldId('queueEnabled')).checked = form.queueEnabled
  options(byId<HTMLSelectElement>(fieldId('queueRunners')), queueRunnerChoices, form.queueRunners)
  byId<HTMLInputElement>(fieldId('showAgentColumn')).checked = form.showAgentColumn
  byId<HTMLInputElement>(fieldId('selfReviewOverCap')).checked = form.selfReviewOverCap
  byId<HTMLInputElement>(fieldId('notifyEnabled')).checked = form.notifyEnabled
  for (const key of autoSwitches) byId<HTMLInputElement>(fieldId(key)).checked = form[key]
  for (const { key } of postSwitches) byId<HTMLInputElement>(fieldId(key)).checked = form[key]
  fillDays('auto-days', 'autoDay', 'autoDays')
  fillDays('queue-days', 'queueDay', 'queueDays')
  showPostAsk()
  byId('notify-kinds').replaceChildren(...notifyChoices.map((choice) => {
    const id = fieldId(`notifyKind.${choice.kind}`)
    const box = (boxId: string, name: string, checked: boolean, set: (on: boolean) => void): HTMLElement => {
      const input = h('input', { id: boxId, type: 'checkbox', 'aria-label': `${name}: ${choice.label}`, 'aria-describedby': `${id}-hint` })
      input.checked = checked
      input.addEventListener('change', () => {
        if (page === null) return
        set(input.checked)
        changed()
      })
      return h('label', { class: 'check' }, input, name)
    }
    const { kind } = choice
    return h('div', { class: 'kind' },
      h('span', { class: 'kind-name' }, choice.label),
      h('div', { class: 'kind-boxes' },
        box(fieldId(`notifyToast.${kind}`), 'Toast', form.notifyToasts.includes(kind), (on) => {
          if (page !== null) page.form.notifyToasts = [...page.form.notifyToasts.filter((other) => other !== kind), ...(on ? [kind] : [])]
        }),
        choice.banner
          ? box(id, 'Desktop banner', form.notifyKinds.includes(choice.kind), (on) => {
            if (page !== null) page.form.notifyKinds = [...page.form.notifyKinds.filter((other) => other !== choice.kind), ...(on ? [choice.kind] : [])]
          })
          : null),
      h('p', { id: `${id}-hint`, class: 'hint' }, choice.hint))
  }))
}

// the login a posting question names: the viewer typed in the form and nothing else
const postingLogin = (): string => page === null ? '' : postingLoginOf(page.form.viewer)

// an open question closes, with its switch still off, when the login it names is no longer the one typed in the viewer field, or the field is cleared; it does not move focus, since the viewer field is usually being typed in
const closeStalePostAsk = (): void => {
  if (page === null || page.postAsk === null || !postAskIsStale(page.postAskLogin, page.form.viewer)) return
  page.postAsk = null
  showPostAsk()
}

const postNoticeText = 'Turned off because the login changed. Turn it on again to be asked again.'

// a switch confirmed for a login the viewer field no longer holds goes back off, with a short notice beside it and no move of focus, and its record is cleared so it stays off until turned on again
const turnOffUnconfirmed = (): void => {
  if (page === null) return
  const kinds = postSwitchesToTurnOff(page.postConfirmed, page.form, postingLogin())
  if (kinds.length === 0) return
  for (const kind of kinds) {
    const key = postSwitches.find((entry) => entry.kind === kind)?.key
    if (key === undefined) continue
    page.form[key] = false
    byId<HTMLInputElement>(fieldId(key)).checked = false
    delete page.postConfirmed[kind]
    const notice = byId(`${fieldId(key)}-notice`)
    setText(notice, postNoticeText)
    notice.hidden = false
  }
  changed()
}

// the open confirmation under its switch, and none under the other; Cancel and the confirm button are real buttons inside the group, and focus returns to the switch; the confirm button takes focus only when the user has just opened the question, never on a redraw
const showPostAsk = (opened = false): void => {
  if (page === null) return
  for (const { kind, key } of postSwitches) {
    const slot = byId(`auto-post-ask-${kind}`)
    if (page.postAsk !== kind) {
      slot.hidden = true
      slot.replaceChildren()
      continue
    }
    const ask = postingAsk(kind, postingLogin())
    const confirm = h('button', { type: 'button', class: 'button button-primary', 'data-focus-key': `post-ask-confirm:${kind}` }, ask.confirm)
    const cancel = h('button', { type: 'button', class: 'button' }, ask.cancel)
    const close = (): void => {
      if (page === null) return
      page.postAsk = null
      showPostAsk()
      byId<HTMLInputElement>(fieldId(key)).focus()
    }
    confirm.addEventListener('click', () => {
      if (page === null) return
      page.form[key] = true
      page.postConfirmed[kind] = page.postAskLogin
      byId<HTMLInputElement>(fieldId(key)).checked = true
      changed()
      close()
    })
    cancel.addEventListener('click', () => {
      if (page !== null) delete page.postConfirmed[kind]
      close()
    })
    slot.setAttribute('aria-labelledby', `post-ask-title-${kind}`)
    slot.replaceChildren(
      h('p', { id: `post-ask-title-${kind}`, class: 'post-ask-title' }, ask.title),
      ...ask.lines.map((line) => h('p', {}, line)),
      h('div', { class: 'post-ask-buttons' }, confirm, cancel))
    slot.hidden = false
    if (opened) confirm.focus()
  }
}

const bindStatic = (): void => {
  for (const key of autoSwitches) {
    const box = byId<HTMLInputElement>(fieldId(key))
    box.addEventListener('change', () => {
      if (page === null) return
      page.form[key] = box.checked
      changed()
    })
  }
  // turning a posting switch on asks first and stays off until confirmed; turning one off is immediate
  for (const { kind, key } of postSwitches) {
    const box = byId<HTMLInputElement>(fieldId(key))
    box.addEventListener('change', () => {
      if (page === null) return
      // the same box again while its question is open is Cancel: the question closes, the switch stays off, and nothing is confirmed
      if (page.postAsk === kind) {
        dismissPostAsk(kind, key)
        return
      }
      if (wantsPostConfirm(page.form, kind, box.checked)) {
        box.checked = false
        const notice = byId(`${fieldId(key)}-notice`)
        // the confirmation has to name an account, so an empty viewer field opens no question and the switch stays off; the notice does not take focus
        if (postingNeedsViewer(page.form.viewer)) {
          showViewerNotice(notice, postViewerNeededText)
          return
        }
        notice.hidden = true
        page.postAsk = kind
        page.postAskLogin = postingLogin()
        showPostAsk(true)
        return
      }
      page.postAsk = null
      page.form[key] = box.checked
      delete page.postConfirmed[kind]
      byId(`${fieldId(key)}-notice`).hidden = true
      showPostAsk()
      changed()
    })
  }
  for (const key of staticText) {
    const input = byId<HTMLInputElement>(fieldId(key))
    input.addEventListener('input', () => {
      if (page === null) return
      page.form[key] = input.value
      // the repo fills {repo} in the samples
      if (key === 'repo') refreshSamples()
      if (key === 'viewer') {
        closeStalePostAsk()
        turnOffUnconfirmed()
      }
      changed()
    })
  }
  const interval = byId<HTMLSelectElement>(fieldId('autoInterval'))
  interval.addEventListener('change', () => {
    if (page === null) return
    page.form.autoInterval = interval.value
    changed()
  })
  const refresh = byId<HTMLSelectElement>(fieldId('refreshSeconds'))
  refresh.addEventListener('change', () => {
    if (page === null) return
    page.form.refreshSeconds = refreshChoices.find((choice) => String(choice.value) === refresh.value)?.value ?? 300
    changed()
  })
  const today = byId<HTMLSelectElement>(fieldId('todayStartsAt'))
  today.addEventListener('change', () => {
    if (page === null) return
    page.form.todayStartsAt = today.value === 'utc' ? 'utc' : 'local'
    changed()
  })
  const density = byId<HTMLSelectElement>(fieldId('density'))
  density.addEventListener('change', () => {
    if (page === null) return
    page.form.density = density.value === 'compact' ? 'compact' : 'comfortable'
    changed()
  })
  const timeFormat = byId<HTMLSelectElement>(fieldId('timeFormat'))
  timeFormat.addEventListener('change', () => {
    if (page === null) return
    page.form.timeFormat = parseTimeFormat(timeFormat.value)
    changed()
  })
  const home = byId<HTMLSelectElement>(fieldId('homePage'))
  home.addEventListener('change', () => {
    if (page === null) return
    page.form.homePage = home.value === 'board' ? 'board' : 'prs'
    changed()
  })
  const router = byId<HTMLSelectElement>(fieldId('routerEnabled'))
  router.addEventListener('change', () => {
    if (page === null) return
    page.form.routerEnabled = routerSwitchChoices.find((choice) => choice.value === router.value)?.value ?? 'unset'
    changed()
  })
  for (const key of Object.values(routerPolicyFields)) {
    const policy = byId<HTMLSelectElement>(fieldId(key))
    policy.addEventListener('change', () => {
      if (page === null) return
      page.form[key] = routerPolicyChoices.find((choice) => choice.value === policy.value)?.value ?? 'auto'
      changed()
    })
  }
  const ready = byId<HTMLInputElement>(fieldId('routerMarkReady'))
  ready.addEventListener('change', () => {
    if (page === null) return
    page.form.routerMarkReady = ready.checked
    changed()
  })
  const queue = byId<HTMLInputElement>(fieldId('queueEnabled'))
  queue.addEventListener('change', () => {
    if (page === null) return
    page.form.queueEnabled = queue.checked
    changed()
  })
  const runners = byId<HTMLSelectElement>(fieldId('queueRunners'))
  runners.addEventListener('change', () => {
    if (page === null) return
    page.form.queueRunners = queueRunnerChoices.find((choice) => choice.value === runners.value)?.value ?? 'claude,codex'
    changed()
  })
  const notify = byId<HTMLInputElement>(fieldId('notifyEnabled'))
  notify.addEventListener('change', () => {
    if (page === null) return
    page.form.notifyEnabled = notify.checked
    changed()
  })
  const agent = byId<HTMLInputElement>(fieldId('showAgentColumn'))
  agent.addEventListener('change', () => {
    if (page === null) return
    page.form.showAgentColumn = agent.checked
    changed()
  })
  const over = byId<HTMLInputElement>(fieldId('selfReviewOverCap'))
  over.addEventListener('change', () => {
    if (page === null) return
    page.form.selfReviewOverCap = over.checked
    changed()
  })
}

// clicking the box of an open question again is Cancel: it closes the question, forgets any confirmation, leaves the switch off, and returns focus to the switch as Cancel does
const dismissPostAsk = (kind: PostKind, key: 'autoPostOthers' | 'autoPostDependabot'): void => {
  if (page === null) return
  delete page.postConfirmed[kind]
  page.postAsk = null
  showPostAsk()
  const box = byId<HTMLInputElement>(fieldId(key))
  box.checked = false
  box.focus()
}

// a link to the Viewing as field that moves focus only when it is used
const viewerLink = (text: string): HTMLAnchorElement => fieldLink(text, 'viewer')

// the empty-viewer notice: its sentence, then a link to the field; the notice itself takes no focus
const showViewerNotice = (notice: HTMLElement, text: string): void => {
  notice.replaceChildren(text, ' ', viewerLink('Go to Viewing as'))
  notice.hidden = false
}

// Reset to defaults: each pane that has defaults, and the field focus moves to, since the button turns disabled once the pane is at its defaults
const resetFocus: Readonly<Record<ResetPane, () => string>> = {
  general: () => fieldId('density'),
  reviews: () => fieldId('showAgentColumn'),
  models: () => fieldId('models.slots.review.0'),
  'auto-review': () => fieldId('autoDay.sun'),
  'fix-router': () => fieldId('routerConflict'),
  'work-queue': () => fieldId('queueDay.sun'),
  notifications: () => fieldId('notifyEnabled'),
}

const resetPanes = Object.keys(resetFocus) as ResetPane[]

// sets the pane's fields in the form and saves nothing; in Auto-review it turns both posting switches off without asking, closes an open question, and clears the notices
const resetToDefaults = (pane: ResetPane): void => {
  if (page === null) return
  page.form = resetPane(page.form, pane, makeId)
  if (pane === 'auto-review') {
    page.postAsk = null
    page.postConfirmed = {}
    for (const { key } of postSwitches) byId(`${fieldId(key)}-notice`).hidden = true
  }
  fillStatic()
  if (pane === 'models') renderModels()
  changed()
  byId(resetFocus[pane]()).focus()
}

// a link to a field, which opens its pane and focuses it; its href is the field's pane route, so it also works opened in a new tab
const fieldLink = (text: string, key: FieldKey): HTMLAnchorElement => {
  const anchor = h('a', { href: `#${routeHash(paneOfField(key), fieldId(key))}` }, text)
  anchor.addEventListener('click', (event) => {
    event.preventDefault()
    focusField(key)
  })
  return anchor
}

// everything the card derives from the form and the saved settings: the Now line, the summaries, the notes, and the reference lines; text only, so it never moves focus
const showAuto = (): void => {
  if (page === null) return
  const { form } = page
  const now = nowLine({ saved: page.saved.autoReview, view: page.autoView, viewer: page.saved.viewer, reading: { nowMs: Date.now() } })
  byId('auto-now').dataset.tone = now.tone
  setText(byId('auto-now-text'), now.text)
  setText(byId('auto-now-meta'), now.meta)
  const fix = byId('auto-now-fix')
  setText(fix, now.fix ?? '')
  fix.hidden = now.fix === null
  const unsaved = byId('auto-now-unsaved')
  setText(unsaved, nowUnsavedNote)
  unsaved.hidden = !isDirty(form, page.saved)
  setText(byId('schedule-summary'), scheduleSummary(form, browserTimeZone()))
  setText(byId('queue-summary'), queueSummary(form, browserTimeZone()))
  const until = queueUntilText(form, page.saved, Date.now())
  setText(byId('queue-until'), until ?? '')
  byId('queue-until').hidden = until === null
  const select = byId<HTMLSelectElement>(fieldId('autoInterval'))
  const legacy = byId('f-autoInterval-legacy')
  const note = intervalLegacyNote(form.autoInterval)
  setText(legacy, note ?? '')
  legacy.hidden = note === null
  if (select.getAttribute('aria-invalid') !== 'true') {
    if (note === null) select.removeAttribute('aria-describedby')
    else select.setAttribute('aria-describedby', 'f-autoInterval-legacy')
  }
  const cap = Number(form.maxConcurrentReviews.trim())
  const concurrency = byId<HTMLInputElement>(fieldId('autoConcurrency'))
  if (Number.isSafeInteger(cap) && cap >= 1 && form.maxConcurrentReviews.trim() !== '') concurrency.setAttribute('max', String(cap))
  else concurrency.removeAttribute('max')
  for (const pane of resetPanes) byId<HTMLButtonElement>(`reset-${pane}`).disabled = atPaneDefaults(form, pane)
  const as = postingAsLine(form.viewer)
  const posting = byId('posting-as')
  posting.replaceChildren(as.before, ...(as.login === '' ? [] : [h('strong', {}, as.login), as.after]), viewerLink(as.link))
  const inert = inertPostKinds(form)
  for (const { kind, key } of postSwitches) {
    const slot = byId(`${fieldId(key)}-inert`)
    setText(slot, inert.includes(kind) ? inertPostNote(kind) : '')
    slot.hidden = !inert.includes(kind)
  }
  byId('instructions-ref').replaceChildren(instructionsLine(form.extraReviewInstructions), fieldLink('Edit in Reviews', 'extraReviewInstructions'))
  const clone = form.cloneDir.trim()
  byId('clone-ref').replaceChildren(...(clone === ''
    ? [h('span', { class: 'warn-text' }, 'No clone folder is set, so no auto-review run can start.'), ' ', fieldLink('Set it in Reviews', 'cloneDir')]
    : ['Each run works in its own worktree of ', h('span', { class: 'mono' }, clone), ', never in the checkout itself. ', fieldLink('Change in Reviews', 'cloneDir')]))
  // Concurrent auto-reviews is edited in Reviews, beside the cap it may not exceed; this pane says what it is
  const runs = form.autoConcurrency.trim()
  const total = form.maxConcurrentReviews.trim()
  byId('auto-concurrency-ref').replaceChildren(`Up to ${runs === '' ? '?' : runs} at once, out of ${total === '' ? '?' : total} concurrent reviews in all. `, fieldLink('Change in Reviews', 'autoConcurrency'))
  // the days come from the config file alone: the page has no field for them
  setText(byId('log-ref'), logRetentionLine(page.saved.autoReviewLogDays ?? defaultLogDays))
  // the proxy hosts come from the config file alone, as saved
  setText(byId('status-hosts'), page.saved.allowedHosts.length === 0 ? 'None: loopback only' : page.saved.allowedHosts.join(', '))
  // the resume size limit comes from the config file alone, as saved
  setText(byId('status-resume-limit'), resumeLimitText(page.saved.resumeSessionLimitMb))
  setText(byId('status-reviewer-timeout'), reviewerTimeoutText(page.saved.reviewerTimeoutMinutes))
  setText(byId('status-conductor-wake'), conductorWakeText(page.saved.conductorWakeSeconds))
}

// the errors the form shows without a Save: only the cap rule, which follows either number as it is typed; every other check waits for the first Save
const liveErrors = (form: Form): FieldError[] => {
  const over = autoCapError(form)
  return over === null ? [] : [over]
}

// errors: each on its field, through aria-invalid and aria-describedby, and listed above the form

// a field's name in the summary: its label, with the row it sits in
const fieldName = (key: FieldKey): string => {
  const label = document.querySelector(`label[for="${fieldId(key)}"]`)?.textContent?.trim() ?? document.getElementById(fieldId(key))?.querySelector('legend')?.textContent?.trim() ?? key
  const row = /^(people|tickets|models\.registry)\.(\d+)\./.exec(key)
  if (row === null) return label
  return `${row[1] === 'people' ? 'Person' : row[1] === 'tickets' ? 'Ticket system' : 'Model'} ${Number(row[2]) + 1}, ${label.toLowerCase()}`
}

const showErrors = (): void => {
  if (page === null) return
  for (const element of document.querySelectorAll<HTMLElement>('[aria-invalid="true"]')) {
    element.removeAttribute('aria-invalid')
    const hint = element.dataset.hint
    if (hint === undefined) element.removeAttribute('aria-describedby')
    else element.setAttribute('aria-describedby', hint)
  }
  for (const slot of document.querySelectorAll<HTMLElement>('.field-error')) {
    slot.hidden = true
    slot.textContent = ''
  }
  for (const error of page.errors) {
    if (error.field === null) continue
    const control = document.getElementById(fieldId(error.field))
    const slot = document.getElementById(errorId(error.field))
    if (control === null || slot === null) continue
    slot.textContent = error.message
    slot.hidden = false
    if (control.getAttribute('aria-invalid') !== 'true') {
      const hint = control.getAttribute('aria-describedby')
      if (hint !== null) control.dataset.hint = hint
      else delete control.dataset.hint
      control.setAttribute('aria-invalid', 'true')
      control.setAttribute('aria-describedby', [hint, errorId(error.field)].filter((id) => id !== null).join(' '))
    }
  }
  // a field with an error is never left inside a closed disclosure
  for (const error of page.errors) {
    if (error.field !== null) document.getElementById(fieldId(error.field))?.closest('details')?.setAttribute('open', '')
  }
  // the cap rule shows on its field as the numbers change; the summary waits for a Save
  const summary = byId('form-errors')
  summary.hidden = !page.checking || page.errors.length === 0
  if (summary.hidden) {
    summary.replaceChildren()
    return
  }
  const count = page.errors.length
  summary.replaceChildren(
    h('h2', { class: 'form-errors-title' }, `${count === 1 ? 'One problem' : `${count} problems`} to fix before saving`),
    h('ul', {}, ...page.errors.map((error) => {
      if (error.field === null) return h('li', {}, error.message)
      const key = error.field
      return h('li', {}, fieldLink(`${fieldName(key)}: ${error.message}`, key))
    })),
  )
}

// the save bar's line, and Discard only while there is something to discard

const setStatus = (text: string, tone: Tone = 'normal'): void => {
  if (page === null) return
  page.status = { text, tone }
  showStatus()
}

// a link that opens a pane at its top
const paneLink = (pane: PaneName): HTMLAnchorElement => {
  const anchor = h('a', { href: `#${pane}` }, paneTitle(pane))
  anchor.addEventListener('click', (event) => {
    event.preventDefault()
    openPane(pane, null, true)
  })
  return anchor
}

// the most errors the save bar links one by one; the summary above the panes lists them all
const barErrors = 3

// the save bar shows only while there is something to say: unsaved changes, errors, or a message about the last save. It names the panes with changes and links each error to its field, and the sidebar marks each pane the same way
const showStatus = (): void => {
  if (page === null) return
  const dirty = isDirty(page.form, page.saved)
  const changedPanes = dirty ? dirtyPanes(page.form, page.saved) : []
  const line = byId('save-status')
  if (page.status !== null) setText(line, page.status.text)
  else if (!dirty) setText(line, '')
  else if (changedPanes.length === 0) setText(line, 'Unsaved changes.')
  else {
    const links = changedPanes.flatMap((pane, at) => [...(at === 0 ? [] : [at === changedPanes.length - 1 ? (changedPanes.length > 2 ? ', and ' : ' and ') : ', ']), paneLink(pane)])
    line.replaceChildren('Unsaved changes in ', ...links, '.')
  }
  line.dataset.tone = page.status?.tone ?? 'normal'
  const errors = byId('save-errors')
  const placed = page.errors.filter((error) => error.field !== null)
  errors.hidden = page.errors.length === 0
  if (errors.hidden) errors.replaceChildren()
  else {
    const count = page.errors.length
    const shown = placed.slice(0, barErrors)
    const rest = count - shown.length
    errors.replaceChildren(`${count === 1 ? 'One problem' : `${count} problems`}${shown.length === 0 ? '.' : ': '}`,
      ...shown.flatMap((error, at) => [...(at === 0 ? [] : [', ']), fieldLink(fieldName(error.field as FieldKey), error.field as FieldKey)]),
      ...(shown.length > 0 ? [rest > 0 ? `, and ${rest} more.` : '.'] : []))
  }
  byId('save-bar').hidden = !(dirty || page.errors.length > 0 || page.status !== null || page.saving)
  byId<HTMLButtonElement>('revert').disabled = !dirty || page.saving
  byId<HTMLButtonElement>('save').disabled = page.saving
  showNavMarks(changedPanes)
}

// every edit: errors follow along once a save was refused, and the status line catches up
const changed = (): void => {
  if (page === null) return
  page.errors = page.checking ? validateForm(page.form) : liveErrors(page.form)
  // a message about the last save no longer describes the form
  page.status = null
  showErrors()
  showAuto()
  renderSuggestions()
  showStatus()
}

const renderAll = (): void => {
  for (const { key } of postSwitches) byId(`${fieldId(key)}-notice`).hidden = true
  fillStatic()
  renderPeople()
  renderTickets()
  renderModels()
  if (page !== null) page.errors = page.checking ? page.errors : liveErrors(page.form)
  showErrors()
  showAuto()
  showStatus()
}

const save = async (): Promise<void> => {
  if (page === null || page.saving) return
  const current = page
  current.errors = validateForm(current.form)
  current.checking = true
  showErrors()
  if (current.errors.length > 0) {
    setStatus('Nothing saved yet: fix the fields marked above.', 'error')
    byId('form-errors').focus()
    return
  }
  if (!isDirty(current.form, current.saved)) {
    setStatus('No changes to save.')
    return
  }
  current.saving = true
  setStatus('Saving…')
  try {
    const config = keepQueueSwitch(toConfig(current.form, current.saved), current.form, current.saved, await getJson<Config>('/api/config'))
    const response = await fetch('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', [tokenHeader]: readToken(document) },
      body: JSON.stringify(config),
    })
    const body = await response.json() as Config | { error?: string }
    if (response.status === 400) {
      current.errors = [serverError('error' in body ? body.error ?? 'the settings were refused' : 'the settings were refused', current.form)]
      showErrors()
      setStatus('Nothing saved: Pit View refused the settings.', 'error')
      byId('form-errors').focus()
      return
    }
    if (!response.ok) throw new Error(`PUT /api/config answered ${response.status}`)
    const before = current.saved
    current.saved = body as Config
    // the repository and the viewer may be new
    void sidebar.refresh()
    setTimeFormat(parseTimeFormat(current.saved.timeFormat))
    current.form = toForm(current.saved, makeId)
    current.errors = []
    current.checking = false
    current.postAsk = null
    current.postConfirmed = {}
    // what the server read is read again below, so the old reading is not shown beside the new controls
    current.modelsView = null
    renderAll()
    const at = formatClock(Date.now())
    setStatus(needsRefresh(before, current.saved) ? `Saved at ${at}. The dashboard is refreshing from GitHub with these settings.` : `Saved at ${at}.`, 'ok')
    try {
      const channel = new BroadcastChannel(configChannel)
      channel.postMessage('saved')
      channel.close()
    } catch {
      // an open dashboard still gets the server's patch; only density and the agent column wait
    }
    // a new repo or new people change what the suggestions and samples come from, and new work settings what Dispatch says
    void loadExtras()
  } catch {
    setStatus('Could not reach Pit View; nothing was saved.', 'error')
  } finally {
    current.saving = false
    showStatus()
  }
}

const revert = (): void => {
  if (page === null) return
  page.form = toForm(page.saved, makeId)
  page.errors = []
  page.checking = false
  page.status = null
  page.postAsk = null
  page.postConfirmed = {}
  renderAll()
  setStatus('Changes discarded.')
}

// models: the registry table, then the pinned fallback and each slot as one choice among the registry's ids

const modelsHandlers: RegistryHandlers = {
  edit: (rowId: string, field: RowField, value: string): void => {
    if (page === null) return
    const before = page.form.models
    page.form.models = editRow(before, rowId, field, value)
    // an edit can take an id from a later row, or give one back, which changes which row is read-only; only those rows are drawn again, so the field being typed in keeps its focus and text
    redrawRows(readOnlyChanged(before, page.form.models))
    // the choices offer the ids of the rows the server keeps, which any field of a row can change, and gate a Hermes model by its row's runner
    if (choicesNeedRedraw(before, page.form.models, page.modelsView?.hermes ?? null)) renderModelChoices()
    // the line beside each choice names the entry as the row now reads, so any field of it changes the line
    refreshAsRead()
    changed()
  },
  remove: (rowId: string): void => {
    if (page === null) return
    const index = page.form.models.registry.findIndex((row) => row.rowId === rowId)
    if (index < 0) return
    // the Remove buttons are the custom rows' alone, so focus finds its place among those
    const readOnlyBefore = readOnlyRows(page.form.models)
    const position = readOnlyBefore.slice(0, index).filter((readOnly) => !readOnly).length
    const before = page.form.models
    page.form.models = removeRow(before, rowId)
    renderRegistry()
    if (choicesNeedRedraw(before, page.form.models, page.modelsView?.hermes ?? null)) renderModelChoices()
    refreshAsRead()
    changed()
    // focus moves to the row that took its place, or to Add model when none did
    const removes = byId('models-registry').querySelectorAll<HTMLButtonElement>('.remove')
    ;(removes[Math.min(position, removes.length - 1)] ?? byId('add-model')).focus()
  },
}

const renderRegistry = (): void => {
  if (page === null) return
  const readOnly = readOnlyRows(page.form.models)
  byId('models-registry').replaceChildren(...page.form.models.registry.map((row, index) => registryRow(row, index, readOnly[index] === true, modelsHandlers)))
}

// draws again only the rows at these positions, leaving the others, and the field being typed in, as they are
const redrawRows = (positions: readonly number[]): void => {
  if (page === null || positions.length === 0) return
  const readOnly = readOnlyRows(page.form.models)
  const rows = page.form.models.registry
  const table = byId('models-registry')
  for (const at of positions) {
    const row = rows[at]
    const old = table.children[at]
    if (row !== undefined && old !== undefined) old.replaceWith(registryRow(row, at, readOnly[at] === true, modelsHandlers))
  }
}

// the fallback and the slots, each with the entry it names as the form now reads it and the server's warnings about it beside it
const renderModelChoices = (): void => {
  if (page === null) return
  const { form, modelsView, saved } = page
  const warnings = routeWarnings(modelsView?.warnings ?? [])
  byId('models-fallback').replaceChildren(choiceField({
    field: 'models.fallback',
    label: 'Pinned fallback',
    value: form.models.fallback,
    choices: fallbackChoices(form.models, form.models.fallback),
    onChange: (value) => {
      if (page === null) return
      const before = page.form.models
      page.form.models = setFallback(before, value)
      if (choicesNeedRedraw(before, page.form.models, page.modelsView?.hermes ?? null)) {
        renderModelChoices()
        focusField('models.fallback')
      }
      refreshAsRead()
      changed()
    },
    asRead: asReadLine(form.models, 'models.fallback', saved.agent),
    warnings: warnings.fallback,
  }))
  const slotField = (control: SlotControl): HTMLElement => choiceField({
    field: control.field,
    label: control.label,
    value: slotOf(form.models, control),
    choices: slotChoices(form.models, slotOf(form.models, control), control.defaultId, modelsView?.hermes ?? null, unsetLabel(form.models, control)),
    onChange: (value) => {
      if (page === null) return
      const before = page.form.models
      page.form.models = setSlot(before, control, value)
      // a slot that moves off a Hermes model it held while Hermes is unavailable disables it again, and a pair's secondary changes what its unset primary means, so the choices are drawn again when what they offer changed, with focus kept on this control
      if (choicesNeedRedraw(before, page.form.models, page.modelsView?.hermes ?? null)) {
        renderModelChoices()
        focusField(control.field)
      }
      refreshAsRead()
      changed()
    },
    asRead: asReadLine(form.models, control.field, saved.agent),
    warnings: warnings.slots[control.slot],
    extra: slotNoteElements(slotNotes(control, modelsView)),
  })
  // one row a slot, in the order the runs that read them are usually thought of; a pair slot holds its primary and secondary side by side, and Runs on names the runner each one ends on
  byId('models-slots').replaceChildren(...slotRows.map((row) => {
    const controls = slotControls.filter((control) => control.slot === row.slot)
    const [primary, secondary] = controls
    return h('tr', { 'data-slot': row.slot },
      h('th', { scope: 'row', class: 'slot-name' }, h('span', { class: 'slot-title' }, row.name), h('span', { class: 'hint' }, row.usedBy)),
      h('td', { class: 'slot-cell' }, primary === undefined ? '' : slotField(primary)),
      h('td', { class: 'slot-cell' }, secondary === undefined ? h('span', { class: 'muted', 'aria-label': 'No secondary' }, '\u2014') : slotField(secondary)),
      h('td', { id: `models-runs-${row.slot}`, class: 'slot-runs mono' }, runsOnText(row.slot)))
  }))
  const hermes = byId('models-hermes')
  const why = hermesLine(modelsView)
  setText(hermes, why ?? '')
  hermes.hidden = why === null
  byId('models-agent-fallbacks').replaceChildren(...fallbackLines(page.saved.agent).map((line) => h('li', {}, line)))
  const list = (id: string, items: readonly string[]): void => byId(id).replaceChildren(...items.map((warning) => h('li', { class: 'warn-text' }, warning)))
  list('models-warnings', warnings.general)
  list('models-registry-warnings', warnings.registry)
}

// the slots table's rows: each slot's name and the runs that read it
const slotRows: readonly { slot: SlotControl['slot'], name: string, usedBy: string }[] = [
  { slot: 'review', name: 'Review', usedBy: 'A review, re-review, or self-review, on one runner or in tandem.' },
  { slot: 'consolidator', name: 'Tandem consolidator', usedBy: 'Merges a review in tandem\'s drafts into the one report it posts.' },
  { slot: 'stack', name: 'Stack', usedBy: 'A stack review.' },
  { slot: 'sweep', name: 'Sweep', usedBy: 'A Dependabot sweep you start.' },
  { slot: 'autoReviewHuman', name: 'Auto-review, people', usedBy: 'Scheduled reviews of people\'s PRs. Needs two different models, or the run is refused.' },
  { slot: 'autoReviewBot', name: 'Auto-review, bots', usedBy: 'Scheduled Dependabot sweeps.' },
  { slot: 'build', name: 'Build', usedBy: 'A build of a work item, unless its Dispatch task suggests a model size. A start on Claude or Codex, when the slot names neither\'s model, runs on its agent model, and one on Gemini or OpenRouter on the first model of its own in the registry.' },
]

// the Runs on cell: the runner each of the slot's controls ends on, as the form now reads it
const runsOnText = (slot: SlotControl['slot']): string => {
  if (page === null) return ''
  const { form, saved } = page
  // one runner a line, primary first, so a pair's two never run off the table's edge
  return slotControls.filter((control) => control.slot === slot).map((control) => runsOn(form.models, control.field, saved.agent)).join('\n')
}

// the registry disclosure's summary: how many entries, and how many of them are custom
const registrySummary = (): string => {
  if (page === null) return ''
  const readOnly = readOnlyRows(page.form.models)
  const custom = readOnly.filter((built) => !built).length
  const total = readOnly.length
  return `${total} ${total === 1 ? 'model' : 'models'}, ${custom === 0 ? 'none' : custom} custom`
}

// the As read line beside the fallback and each slot, and each slot's Runs on, from the form as it is now: drawn again after every choice and every edit, add, or remove of a registry row, without rebuilding a control
const refreshAsRead = (): void => {
  if (page === null) return
  for (const field of ['models.fallback', ...slotControls.map((control) => control.field)]) {
    const line = document.getElementById(`${fieldId(field)}-read`)
    if (line !== null) setText(line, `As read: ${asReadLine(page.form.models, field, page.saved.agent)}`)
  }
  for (const row of slotRows) {
    const cell = document.getElementById(`models-runs-${row.slot}`)
    if (cell !== null) setText(cell, runsOnText(row.slot))
  }
  setText(byId('models-registry-summary'), registrySummary())
}

const renderModels = (): void => {
  renderRegistry()
  renderModelChoices()
  refreshAsRead()
}

// whether Dispatch could be read, under the Work items fields: what GET /api/work says, or nothing when it cannot be asked
const showWorkStatus = async (): Promise<void> => {
  const list = await getJson<WorkList>('/api/work').catch(() => null)
  setText(byId('work-status'), list === null ? '' : workStatusText(list))
}

// the view (for sample keys) and the suggestions are extras: the form works without them
const loadExtras = async (): Promise<void> => {
  const [view, suggestions, models] = await Promise.all([
    getJson<View>('/api/view').catch(() => null),
    getJson<Suggestion[]>('/api/people/suggestions').catch(() => []),
    getJson<ModelsRead>('/api/models').catch(() => null),
    showWorkStatus(),
  ])
  if (page === null) return
  page.modelsView = models
  renderModelChoices()
  showErrors()
  page.texts = sampleTextsFrom(view)
  page.suggestions = suggestions
  page.autoView = view?.autoReview ?? null
  refreshSamples()
  renderSuggestions()
  showAuto()
}

const load = async (): Promise<void> => {
  const state = byId('load-state')
  let saved: Config
  try {
    saved = await getJson<Config>('/api/config')
  } catch {
    const retry = h('button', { type: 'button', class: 'button button-small' }, 'Try again')
    retry.addEventListener('click', () => {
      setText(state, 'Loading the settings…')
      void load()
    })
    state.replaceChildren('Could not load the settings from Pit View. ', retry)
    return
  }
  // before anything is drawn, so this page's own times (the Now line, the schedule summary) read in the saved format from the first paint
  setTimeFormat(parseTimeFormat(saved.timeFormat))
  page = {
    saved,
    form: toForm(saved, makeId),
    texts: [],
    suggestions: [],
    errors: [],
    checking: false,
    saving: false,
    status: null,
    postAsk: null,
    postAskLogin: '',
    postConfirmed: {},
    autoView: null,
    modelsView: null,
  }
  renderAll()
  state.hidden = true
  byId('settings-form').hidden = false
  // the address opens its pane, and its field when it names one: the left panel's repo button links to #general/f-repo, and an old card anchor such as #repository still lands where that card's settings now are
  openRoute(window.location.hash, false)
  await loadExtras()
}

setText(byId('config-path'), configPathText)
setText(byId('status-config-path'), configPathText)
void sidebar.instance.then((info) => {
  if (info === null) return
  setText(byId('config-path'), info.configPath)
  setText(byId('status-config-path'), info.configPath)
  setText(byId('login-agent-status'), loginAgentText(info.loginAgent))
})
mountStickyHeader(byId('site-header'))
trackHeight(byId('save-bar'), '--save-bar-height')
bindStatic()

byId('settings-form').addEventListener('submit', (event) => {
  event.preventDefault()
  void save()
})
byId('revert').addEventListener('click', revert)
for (const pane of resetPanes) byId(`reset-${pane}`).addEventListener('click', () => resetToDefaults(pane))
mountPanes()
byId('add-person').addEventListener('click', () => addPerson())
byId('add-model').addEventListener('click', () => {
  if (page === null) return
  const rowId = makeId()
  const before = page.form.models
  page.form.models = addCustomRow(before, rowId)
  renderRegistry()
  if (choicesNeedRedraw(before, page.form.models, page.modelsView?.hermes ?? null)) renderModelChoices()
  refreshAsRead()
  changed()
  focusField(`models.registry.${page.form.models.registry.length - 1}.id`)
})
byId('add-ticket').addEventListener('click', () => {
  if (page === null) return
  page.form.tickets.push(newTicket(makeId(), page.form.tickets.length === 0 ? 'jira' : 'template'))
  renderTickets()
  changed()
  focusField(`tickets.${page.form.tickets.length - 1}.kind`)
})

// leaving with unsaved changes asks first
window.addEventListener('beforeunload', (event) => {
  if (page !== null && isDirty(page.form, page.saved)) event.preventDefault()
})

// the OpenRouter key card: three status lines, read once when the page opens; there is nothing on it to change
const showKey = (view: KeyView | null): void => {
  for (const line of keyLines(view)) {
    const element = byId(`openrouter-${line.id}`)
    element.textContent = line.text
    element.setAttribute('data-tone', line.tone)
  }
}
const readKey = async (): Promise<void> => {
  try {
    showKey(await getJson<KeyView>(keyRoute))
  } catch {
    showKey(null)
  }
}
void readKey()

void load()
