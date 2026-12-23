// public/inboxview.ts
// the Inbox tab's lines and forms, as elements made from GET /api/inbox and GET /api/work (section 16 of DESIGN.md, The Inbox and promotion), and the requests its buttons send. Pure but for the elements and the requests: every control carries a data attribute that public/inboxpage.ts acts on, every string from a batch is set as text, never as HTML, and a link is drawn only through the page's URL check
import type { InboxAnswer, InboxLine, MergeResult, PromoteResult } from '../src/triage.ts'
import type { RegisterLine } from '../src/intake.ts'
import type { LinkView, WorkItemView } from '../src/work.ts'
import { tokenHeader } from './agent.ts'
import { h, newTab } from './dom.ts'
import { call } from './runapi.ts'
import type { Answer } from './runapi.ts'
import { safeHref } from './safeurl.ts'
import { statedBlock, verdictBlock } from './verdictview.ts'

export const inboxRoute = '/api/inbox'

export type FormMode = 'promote' | 'attach' | 'dismiss'

// what the page holds between draws: the one form open, the line whose request is on its way, and the last refusal, shown in that line's form
// drafts: what was typed in the open form's fields, by field name, so a redraw (a request going out, a refusal coming back) keeps it
export type InboxState = { open: { number: number, mode: FormMode } | null, busy: number | null, error: { number: number, text: string } | null, drafts: Record<string, string> }

export const emptyInboxState = (): InboxState => ({ open: null, busy: null, error: null, drafts: {} })

// Promote and Attach need work items; Dismiss and Merge do not
export const canLink = (answer: Pick<InboxAnswer, 'work'>): boolean => answer.work !== 'off'

const send = <T>(token: string, method: string, url: string, body: unknown): Promise<Answer<T>> => call<T>(url, {
  method,
  cache: 'no-store',
  headers: { [tokenHeader]: token, 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

export const promoteLine = (token: string, number: number, fields: { title: string, ticketKey: string }): Promise<Answer<PromoteResult>> =>
  send<PromoteResult>(token, 'POST', `/api/register/${number}/promote`, { title: fields.title.trim(), ticketKey: fields.ticketKey.trim() })

export const attachLine = (token: string, number: number, workItem: number): Promise<Answer<LinkView>> =>
  send<LinkView>(token, 'POST', `/api/work/${workItem}/links`, { kind: 'register', ref: number })

export const dismissLine = (token: string, number: number, why: string): Promise<Answer<RegisterLine>> =>
  send<RegisterLine>(token, 'PATCH', `/api/register/${number}`, { dismissed: true, why: why.trim() })

export const mergeLine = (token: string, number: number, into: number): Promise<Answer<MergeResult>> =>
  send<MergeResult>(token, 'POST', `/api/register/${number}/merge`, { into })

const chip = (text: string, tone: string, attrs: Record<string, string> = {}): HTMLSpanElement => h('span', { class: `chip chip-small tone-${tone}`, ...attrs }, text)

const facts = (line: InboxLine): HTMLElement => h('div', { class: 'inbox-facts muted' },
  h('span', { class: 'mono' }, `#${line.number}`),
  chip(line.sourceKind, 'gray', { 'data-source-kind': line.sourceKind }),
  line.rank === null ? null : chip(`Today #${line.rank}`, 'blue', { 'data-rank': String(line.rank) }),
  line.group === null ? null : h('span', {}, line.group),
  line.askedBy === null ? null : h('span', {}, `asked by ${line.askedBy}`),
  line.due === null ? null : h('span', {}, `due ${line.due}`),
  ...line.tickets.map((key) => chip(key, 'purple', { 'data-ticket': key })),
  ...line.prs.map((number) => h('span', { class: 'mono' }, `#${number}`)),
  (() => {
    const href = safeHref(line.sourceUrl)
    return href === null ? (line.sourceUrl === null ? null : h('span', {}, line.sourceUrl)) : h('a', { ...newTab, href, 'data-source-link': '' }, 'Source')
  })())

const input = (attrs: Record<string, string | null>, value: string): HTMLInputElement => {
  const element = h('input', { class: 'input', type: 'text', autocomplete: 'off', spellcheck: 'false', ...attrs })
  element.value = value
  return element
}

const formFor = (line: InboxLine, mode: FormMode, items: readonly WorkItemView[], state: InboxState): HTMLElement => {
  const busy = state.busy === line.number
  const error = state.error?.number === line.number ? h('p', { class: 'field-error', role: 'alert', 'data-inbox-error': '' }, state.error.text) : null
  const cancel = h('button', { type: 'button', class: 'button button-small', 'data-cancel': String(line.number), disabled: busy }, 'Cancel')
  const id = (field: string): string => `inbox-${line.number}-${field}`
  const draft = (field: string, offered: string): string => state.drafts[field] ?? offered
  if (mode === 'promote') {
    return h('div', { class: 'inbox-form', 'data-form': 'promote' },
      h('label', { for: id('title') }, 'Title'),
      input({ id: id('title'), 'data-field': 'title', maxlength: '300' }, draft('title', line.offer.title)),
      h('label', { for: id('ticket') }, 'Ticket key'),
      input({ id: id('ticket'), class: 'input mono', 'data-field': 'ticketKey', placeholder: 'none' }, draft('ticketKey', line.offer.ticketKey ?? '')),
      h('div', { class: 'inbox-form-actions' },
        h('button', { type: 'button', class: 'button button-small button-primary', 'data-submit': 'promote', 'data-line': String(line.number), disabled: busy }, busy ? 'Making the task…' : 'Make the task'),
        cancel),
      error)
  }
  if (mode === 'attach') {
    const open = items.filter((item) => item.status !== 'done')
    if (open.length === 0) return h('div', { class: 'inbox-form', 'data-form': 'attach' }, h('p', { class: 'muted' }, 'No open work item to attach it to.'), h('div', { class: 'inbox-form-actions' }, cancel), error)
    const select = h('select', { id: id('item'), class: 'input', 'data-field': 'item' }, open.map((item) => h('option', { value: String(item.id) }, `#${item.id} ${item.ticketKey === null ? '' : `${item.ticketKey} · `}${item.title}`)))
    const chosen = state.drafts.item
    select.value = chosen !== undefined && open.some((item) => String(item.id) === chosen) ? chosen : String(open[0]!.id)
    return h('div', { class: 'inbox-form', 'data-form': 'attach' },
      h('label', { for: id('item') }, 'Work item'),
      select,
      h('div', { class: 'inbox-form-actions' },
        h('button', { type: 'button', class: 'button button-small button-primary', 'data-submit': 'attach', 'data-line': String(line.number), disabled: busy }, busy ? 'Attaching…' : 'Attach'),
        cancel),
      error)
  }
  return h('div', { class: 'inbox-form', 'data-form': 'dismiss' },
    h('label', { for: id('why') }, 'Why'),
    input({ id: id('why'), 'data-field': 'why', placeholder: 'Not ours, done already, a duplicate…', maxlength: '2000' }, draft('why', '')),
    h('div', { class: 'inbox-form-actions' },
      h('button', { type: 'button', class: 'button button-small', 'data-submit': 'dismiss', 'data-line': String(line.number), disabled: busy }, busy ? 'Dismissing…' : 'Dismiss'),
      cancel),
    error)
}

// one waiting line: what it says and where it came from, the merge it may offer, its three actions, and the form open on it
export const inboxLine = (line: InboxLine, answer: Pick<InboxAnswer, 'work'>, items: readonly WorkItemView[], state: InboxState): HTMLElement => {
  const busy = state.busy === line.number
  const linking = canLink(answer)
  const open = state.open?.number === line.number ? state.open.mode : null
  const action = (mode: FormMode, label: string, enabled: boolean): HTMLButtonElement =>
    h('button', { type: 'button', class: open === mode ? 'button button-small button-primary' : 'button button-small', 'data-open': mode, 'data-line': String(line.number), 'aria-expanded': open === mode ? 'true' : 'false', disabled: busy || !enabled, title: enabled ? null : 'Work items are off' }, label)
  return h('article', { class: 'card inbox-line', 'data-line': String(line.number) },
    facts(line),
    h('p', { class: 'inbox-text' }, line.text ?? h('span', { class: 'muted' }, 'No text.')),
    line.why === null ? null : h('p', { class: 'inbox-why muted' }, `Ranked: ${line.why}`),
    line.detail === null ? null : h('p', { class: 'inbox-detail muted' }, line.detail),
    statedBlock(line),
    verdictBlock(line),
    line.rename === null ? null : h('p', { class: 'inbox-rename', 'data-rename': String(line.rename.number) },
      `Looks like a renamed copy of line #${line.rename.number}: “${line.rename.text ?? ''}”. `,
      h('button', { type: 'button', class: 'button button-small', 'data-merge': String(line.number), 'data-into': String(line.rename.number), disabled: busy }, `Merge into #${line.rename.number}`)),
    h('div', { class: 'inbox-actions' }, action('promote', 'Promote', linking), action('attach', 'Attach', linking), action('dismiss', 'Dismiss', true)),
    open !== null ? formFor(line, open, items, state) : state.error?.number === line.number ? h('p', { class: 'field-error', role: 'alert', 'data-inbox-error': '' }, state.error.text) : null)
}

const batchHeading = (batch: InboxAnswer['batches'][number]): HTMLElement => {
  const href = safeHref(batch.url)
  const title = batch.title ?? batch.sourceId
  return h('h2', { class: 'work-heading', 'data-batch': String(batch.id) },
    href === null ? title : h('a', { ...newTab, href }, title),
    ' ', h('span', { class: 'muted' }, `· ${batch.sourceKind}${batch.receivedAt === null ? '' : ` · received ${batch.receivedAt.slice(0, 16).replace('T', ' ')}`} · ${batch.lines.length}`))
}

// the tab: its heading and counts, the Research panel when the page has one, the note when Promote and Attach cannot work, today's ranked lines, then every other line by batch, newest first
export const inboxPage = (answer: InboxAnswer, items: readonly WorkItemView[], state: InboxState, research: HTMLElement | null = null): HTMLElement[] => {
  const line = (each: InboxLine): HTMLElement => inboxLine(each, answer, items, state)
  const empty = answer.counts.waiting === 0
  return [
    h('h1', { class: 'work-page-title' }, 'Inbox', ' ', h('span', { class: 'muted' }, `· ${answer.counts.waiting} waiting`)),
    h('p', { class: 'muted inbox-counts' }, `${answer.counts.linked} on a work item, ${answer.counts.dismissed} dismissed.`),
    research,
    answer.note === null ? null : h('p', { class: 'work-note', role: 'status' }, answer.note),
    empty ? h('p', { class: 'work-empty muted' }, 'Nothing is waiting: every register line is on a work item or dismissed.') : null,
    answer.today === null || answer.today.lines.length === 0 ? null : h('section', { class: 'inbox-today', 'aria-label': 'Today' },
      h('h2', { class: 'work-heading' }, 'Today', ' ', h('span', { class: 'muted' }, `· ranked by batch ${answer.today.batch}`)),
      answer.today.lines.map(line)),
    ...answer.batches.map((batch) => h('section', { class: 'inbox-batch', 'data-batch-section': String(batch.id) }, batchHeading(batch), batch.lines.map(line))),
  ].filter((element): element is HTMLElement => element !== null)
}

// the words a failed answer is shown with
const failText = (answer: { status: number, error: string | null }): string => answer.error ?? (answer.status === 0 ? 'Pit View did not answer' : `HTTP ${answer.status}`)

export type Outcome = { number: number, ok: true, said: string } | { number: number, ok: false, error: string }

const fieldOf = (card: Element, field: string): string => (card.querySelector(`[data-field="${field}"]`) as HTMLInputElement | HTMLSelectElement | null)?.value ?? ''

// what a press of a form's button sends, read from the line's card: Promote with its title and ticket key, Attach to the work item chosen, or Dismiss with why, which is asked for before anything is sent. Answers what to say, or the refusal in the server's words
export const submitFrom = async (button: Element, card: Element, token: string): Promise<Outcome | null> => {
  const mode = button.getAttribute('data-submit')
  const number = Number(button.getAttribute('data-line'))
  if (!Number.isSafeInteger(number) || number < 1) return null
  if (mode === 'promote') {
    const title = fieldOf(card, 'title').trim()
    if (title === '') return { number, ok: false, error: 'Give the task a title.' }
    const answer = await promoteLine(token, number, { title, ticketKey: fieldOf(card, 'ticketKey') })
    if (!answer.ok) return { number, ok: false, error: failText(answer) }
    const { item, created } = answer.value
    return { number, ok: true, said: created ? `Line #${number} is now work item #${item.id}.` : `Line #${number} was already on work item #${item.id}; no second task was made.` }
  }
  if (mode === 'attach') {
    const id = Number(fieldOf(card, 'item'))
    if (!Number.isSafeInteger(id) || id < 1) return { number, ok: false, error: 'Choose a work item.' }
    const answer = await attachLine(token, number, id)
    return answer.ok ? { number, ok: true, said: `Line #${number} is attached to work item #${id}.` } : { number, ok: false, error: failText(answer) }
  }
  if (mode === 'dismiss') {
    const why = fieldOf(card, 'why').trim()
    if (why === '') return { number, ok: false, error: 'Say why it is dismissed.' }
    const answer = await dismissLine(token, number, why)
    return answer.ok ? { number, ok: true, said: `Line #${number} is dismissed.` } : { number, ok: false, error: failText(answer) }
  }
  return null
}

// a press of Merge into #N: the line merged into the older one it offered
export const mergeFrom = async (button: Element, token: string): Promise<Outcome | null> => {
  const number = Number(button.getAttribute('data-merge'))
  const into = Number(button.getAttribute('data-into'))
  if (!Number.isSafeInteger(number) || !Number.isSafeInteger(into) || number < 1 || into < 1) return null
  const answer = await mergeLine(token, number, into)
  return answer.ok ? { number, ok: true, said: `Line #${number} is merged into line #${into}.` } : { number, ok: false, error: failText(answer) }
}
