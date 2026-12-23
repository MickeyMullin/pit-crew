// public/inboxpage.ts
// the Inbox tab (inbox.html, served at /inbox; section 16 of DESIGN.md, The Inbox and promotion). GET /api/inbox and GET /api/work are read at load, after every change made here, and every 30 seconds while the page is in view, no form is open, and no request is on its way. One form is open at a time; nothing is sent before its button is pressed, and while a request is on its way that line's buttons are disabled. A refusal stays on the line in the server's words; a success is said in the live region
import type { ResearchView } from '../src/research.ts'
import type { InboxAnswer } from '../src/triage.ts'
import type { WorkList } from '../src/work.ts'
import { byId, h } from './dom.ts'
import { emptyInboxState, inboxPage, inboxRoute, mergeFrom, submitFrom } from './inboxview.ts'
import type { FormMode, Outcome } from './inboxview.ts'
import { loadInstance, showInstance, showSignOut, showVersion } from './instance.ts'
import { drawNav } from './nav.ts'
import { getJson, readToken } from './runapi.ts'
import { latestReads } from './sessionline.ts'
import { mountStickyHeader } from './sticky.ts'
import { mountThemeToggle } from './theme.ts'
import { researchPanel, researchRoute, startResearch } from './verdictview.ts'
import type { ResearchPanelState } from './verdictview.ts'
import { failText, readWorkList } from './workapi.ts'

const pollMs = 30_000

const token = readToken(document)
const main = byId('main')
const nav = byId('site-nav')
const live = byId('agent-live')

const say = (text: string): void => {
  live.textContent = live.textContent === text ? `${text} ` : text
}

let answer: InboxAnswer | null = null
let answerError = ''
let work: WorkList | null = null
// the research run, read with the inbox (section 16 of DESIGN.md, Research on register lines)
let research: ResearchView | null = null
const researchState: ResearchPanelState = { busy: false, error: null }
const state = emptyInboxState()
const reads = latestReads()

const draw = (): void => {
  drawNav(nav, 'inbox', work, true)
  if (answer === null) {
    main.replaceChildren(h('h1', { class: 'work-page-title' }, 'Inbox'), h('p', { class: 'load-state', role: 'status' }, answerError === '' ? 'Loading the inbox…' : `The inbox could not be read: ${answerError}`))
    return
  }
  main.replaceChildren(...inboxPage(answer, work?.items ?? [], state, researchPanel(research, researchState, Date.now())))
}

const reload = async (): Promise<void> => {
  const latest = reads.begin()
  const [inbox, list, runs] = await Promise.all([getJson<InboxAnswer>(inboxRoute), readWorkList(), getJson<ResearchView>(researchRoute)])
  if (!latest()) return
  research = runs.ok && Array.isArray(runs.value?.runs) ? runs.value : null
  if (inbox.ok && Array.isArray(inbox.value?.batches)) {
    answer = inbox.value
    answerError = ''
    // a form open on a line that has left the inbox is closed
    const waiting = new Set([...(answer.today?.lines ?? []), ...answer.batches.flatMap((batch) => batch.lines)].map((line) => line.number))
    if (state.open !== null && !waiting.has(state.open.number)) state.open = null
  } else {
    answerError = inbox.ok ? 'the answer was not an inbox' : failText(inbox)
  }
  work = list.ok ? list.value : null
  draw()
}

const settle = async (outcome: Outcome | null): Promise<void> => {
  state.busy = null
  if (outcome === null) return draw()
  if (outcome.ok) {
    state.open = null
    state.error = null
    state.drafts = {}
    say(outcome.said)
    await reload()
    return
  }
  state.error = { number: outcome.number, text: outcome.error }
  say(outcome.error)
  draw()
}

main.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null
  if (target === null || state.busy !== null) return
  // Run research now: one request, the button disabled while it is on its way, and the panel read again after it
  if (target.closest('[data-research-start]') !== null) {
    if (researchState.busy) return
    researchState.busy = true
    researchState.error = null
    draw()
    void startResearch(token).then(async (started) => {
      researchState.busy = false
      if (started.ok) say(`Research run ${started.value.id} started.`)
      else {
        researchState.error = failText(started)
        say(researchState.error)
      }
      await reload()
    })
    return
  }
  const opener = target.closest('[data-open]')
  if (opener !== null) {
    const number = Number(opener.getAttribute('data-line'))
    const mode = opener.getAttribute('data-open') as FormMode
    state.open = state.open?.number === number && state.open.mode === mode ? null : { number, mode }
    state.error = null
    state.drafts = {}
    draw()
    main.querySelector<HTMLElement>(`[data-line="${number}"] [data-field]`)?.focus()
    return
  }
  if (target.closest('[data-cancel]') !== null) {
    state.open = null
    state.error = null
    state.drafts = {}
    draw()
    return
  }
  const submit = target.closest('[data-submit]')
  if (submit !== null) {
    const card = submit.closest('[data-line]')
    if (card === null) return
    // the fields are read before the redraw that disables the buttons, so what was typed is what is sent
    const pending = submitFrom(submit, card, token)
    state.busy = Number(submit.getAttribute('data-line'))
    state.error = null
    draw()
    void pending.then(settle)
    return
  }
  const merge = target.closest('[data-merge]')
  if (merge !== null) {
    state.busy = Number(merge.getAttribute('data-merge'))
    state.error = null
    draw()
    void mergeFrom(merge, token).then(settle)
  }
})

// what is typed or chosen is kept, so a redraw never loses it
const keepDraft = (event: Event): void => {
  const field = event.target instanceof Element ? event.target.closest('[data-field]') as HTMLInputElement | HTMLSelectElement | null : null
  const name = field?.getAttribute('data-field')
  if (field === null || field === undefined || name === null || name === undefined) return
  state.drafts[name] = field.value
}
main.addEventListener('input', keepDraft)
main.addEventListener('change', keepDraft)

// Enter in a form's field presses its button
main.addEventListener('keydown', (event) => {
  if (!(event instanceof KeyboardEvent) || event.key !== 'Enter') return
  const field = event.target instanceof Element ? event.target.closest('[data-field]') : null
  if (field === null || field.tagName === 'SELECT') return
  event.preventDefault()
  ;(field.closest('[data-line]')?.querySelector('[data-submit]') as HTMLButtonElement | null)?.click()
})

void loadInstance().then((info) => {
  if (info !== null) showInstance(info)
})
mountStickyHeader(byId('site-header'))
mountThemeToggle(byId<HTMLButtonElement>('theme'))
showSignOut(document)
showVersion(document)
draw()
void reload()

setInterval(() => {
  if (document.visibilityState !== 'hidden' && state.open === null && state.busy === null && !researchState.busy) void reload()
}, pollMs)
