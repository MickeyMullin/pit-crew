// public/routercards.ts
// the fix router's cards in the Agent drawer's Next Action section (section 15 of DESIGN.md; routerview.ts says what each reads): one for each thing the router sees on the PR, with Start, a reply box for a session's question, and Dismiss. A card is kept while its record is there, so a patch never takes an answer being typed, and when the question itself goes the answer stays, with why, until its Cancel
import type { RouterView } from '../src/router.ts'
import { copyTextButton, listText } from './copyreport.ts'
import { h, setText, sync } from './dom.ts'
import type { Keyed, Part } from './dom.ts'
import { richLine, richText } from './richtext.ts'
import { cardRequest, cardsOf, refusedText } from './routerview.ts'
import type { CardAction, RouterCard } from './routerview.ts'
import { sendRun } from './runapi.ts'

export type RouterCards = {
  // the PR's cards, in order; empty when the router sees nothing on it
  parts: (number: number) => Keyed[]
  // the questions the cards show, so the drawer does not say one twice
  questions: (number: number) => string[]
}

type Deps = {
  token: string
  router: () => RouterView | null
  // the page's polite live region
  say: (text: string) => void
  // something the cards show has changed: draw the drawer again
  changed: () => void
}

const doneWords: Readonly<Record<CardAction['kind'], string>> = { start: 'The fix has started.', reply: 'Your answer is on its way to the session.', dismiss: 'Dismissed.' }

export const createRouterCards = ({ token, router, say, changed }: Deps): RouterCards => {
  // a request on its way, or why the last one was refused, by record
  const sending = new Map<number, CardAction['kind']>()
  const refused = new Map<number, string>()
  // an answer being typed outlives the drawer's closing
  const drafts = new Map<number, { number: number, text: string }>()

  const act = async (id: number, action: CardAction): Promise<void> => {
    if (sending.has(id)) return
    refused.delete(id)
    if (action.kind === 'reply' && action.text.trim() === '') {
      refused.set(id, 'Write an answer first.')
      return changed()
    }
    sending.set(id, action.kind)
    changed()
    const answer = await sendRun(cardRequest(id, action, token))
    sending.delete(id)
    if (answer.ok) {
      say(doneWords[action.kind])
      // an answer changed while it was on its way was not the one sent
      if (action.kind !== 'reply' || drafts.get(id)?.text === action.text) drafts.delete(id)
    }
    else refused.set(id, refusedText(answer.status, answer.error))
    changed()
  }

  const replyBox = (card: RouterCard, number: number): Element => {
    const input = h('textarea', { id: `router-reply-${card.id}`, class: 'input confirm-extra', rows: '3', 'data-focus-key': `router-reply:${card.id}`, 'aria-describedby': `router-error-${card.id}` })
    input.value = drafts.get(card.id)?.text ?? ''
    input.addEventListener('input', () => drafts.set(card.id, { number, text: input.value }))
    const send = h('button', { type: 'button', class: 'button button-primary', 'data-focus-key': `router-send:${card.id}` }, 'Send answer')
    send.addEventListener('click', () => void act(card.id, { kind: 'reply', text: input.value }))
    return h('div', { class: 'router-reply' }, h('label', { class: 'drawer-label', for: input.id }, 'Your answer'), input, send)
  }

  // whether an answer was typed and not sent. While it is on its way it is neither
  const unsentDraft = (id: number): boolean => sending.get(id) !== 'reply' && (drafts.get(id)?.text ?? '').trim() !== ''

  // an answer whose question no longer takes one: why, the text, still editable, a copy control, and Cancel, which discards it; nothing here sends it. Its box has the reply box's focus key, so typing goes on where it was
  const keptBox = (id: number, number: number): Element => {
    const input = h('textarea', { id: `router-reply-${id}`, class: 'input confirm-extra', rows: '3', 'data-focus-key': `router-reply:${id}`, 'aria-describedby': `router-kept-${id}` })
    input.value = drafts.get(id)?.text ?? ''
    input.addEventListener('input', () => drafts.set(id, { number, text: input.value }))
    const cancel = h('button', { type: 'button', class: 'button', 'data-focus-key': `router-kept-cancel:${id}`, 'aria-label': 'Cancel: discard your answer' }, 'Cancel')
    cancel.addEventListener('click', () => {
      drafts.delete(id)
      changed()
    })
    return h('div', { class: 'router-reply', 'data-router-kept': '' },
      h('p', { id: `router-kept-${id}`, class: 'warn-text', role: 'alert' }, 'The question is no longer waiting for an answer, so this can no longer be sent.'),
      h('label', { class: 'drawer-label', for: input.id }, 'Your answer'), copyTextButton('answer', () => input.value, `copy-router-kept:${id}`, say), input, cancel)
  }
  const keptPart = (id: number, number: number): Keyed => ({ key: 'kept', create: () => keptBox(id, number), update: () => undefined })

  const buttons = (card: RouterCard, busy: CardAction['kind'] | undefined): Element => {
    const start = card.start === null ? null : h('button', { type: 'button', class: 'button', disabled: busy !== undefined, 'data-focus-key': `router-start:${card.id}` }, busy === 'start' ? 'Starting…' : card.start)
    start?.addEventListener('click', () => void act(card.id, { kind: 'start' }))
    const dismiss = !card.canDismiss ? null : h('button', { type: 'button', class: 'button', disabled: busy !== undefined, 'data-focus-key': `router-dismiss:${card.id}`, 'aria-label': `Dismiss: ${card.heading}` }, 'Dismiss')
    dismiss?.addEventListener('click', () => void act(card.id, { kind: 'dismiss' }))
    return h('div', { class: 'router-buttons' }, start, dismiss)
  }

  const cardParts = (card: RouterCard, number: number): (Part | Keyed)[] => {
    const busy = sending.get(card.id)
    const words = [card.seen, card.stands, card.question, card.findings, card.newPr, card.approval]
    const parts: (Part | Keyed)[] = [
      { key: 'heading', sig: card.heading, build: () => h('h4', { id: `router-card-${card.id}`, class: 'router-card-title' }, card.heading) },
      {
        key: 'words',
        sig: JSON.stringify([words, card.tone]),
        build: () => h('div', { class: 'router-words' },
          card.seen === null ? null : h('p', {}, card.seen),
          h('p', { class: card.tone === 'warn' ? 'warn-text' : 'muted' }, card.stands),
          card.question === null ? null : h('div', { class: 'drawer-question', 'data-router-question': '' }, richText(card.question), copyTextButton('question', card.question, `copy-router-question:${card.id}`, say)),
          card.findings.length === 0 ? null : h('ul', { class: 'auto-list' }, card.findings.map((finding) => h('li', {}, richLine(finding)))),
          card.findings.length === 0 ? null : copyTextButton('findings', listText(card.findings), `copy-router-findings:${card.id}`, say),
          card.newPr === null ? null : h('p', { class: 'muted' }, card.newPr),
          card.approval === null ? null : h('p', { class: 'warn-text' }, card.approval)),
      },
    ]
    if (card.canReply) {
      parts.push({
        key: 'reply',
        create: () => replyBox(card, number),
        update: (element) => {
          const send = element.querySelector('button')
          if (send === null) return
          send.toggleAttribute('disabled', busy !== undefined)
          setText(send, busy === 'reply' ? 'Sending…' : 'Send answer')
        },
      })
    } else if (unsentDraft(card.id)) parts.push(keptPart(card.id, number))
    if (card.start !== null || card.canDismiss) parts.push({ key: 'buttons', sig: JSON.stringify([card.start, card.canDismiss, busy ?? null]), build: () => buttons(card, busy) })
    parts.push({
      key: 'error',
      create: () => h('p', { id: `router-error-${card.id}`, class: 'confirm-error', role: 'alert' }),
      update: (element) => setText(element, refused.get(card.id) ?? ''),
    })
    return parts
  }

  // the answers typed for this PR's records that are gone, each in a card of its own
  const goneCards = (number: number, cards: readonly RouterCard[]): Keyed[] => [...drafts]
    .filter(([id, draft]) => draft.number === number && unsentDraft(id) && !cards.some((card) => card.id === id))
    .map(([id]): Keyed => ({
      key: `router-card-${id}`,
      create: () => h('section', { class: 'router-card', 'data-router-card': id, 'aria-labelledby': `router-card-${id}` }),
      update: (element) => sync(element, [
        { key: 'heading', sig: 'gone', build: () => h('h4', { id: `router-card-${id}`, class: 'router-card-title' }, 'Answer kept') },
        keptPart(id, number),
      ]),
    }))

  const shownCards = (number: number, cards: readonly RouterCard[]): Keyed[] => cards.map((card): Keyed => ({
    key: `router-card-${card.id}`,
    create: () => h('section', { class: 'router-card', 'data-router-card': card.id, 'aria-labelledby': `router-card-${card.id}` }),
    update: (element) => sync(element, cardParts(card, number)),
  }))

  return {
    parts: (number) => {
      const cards = cardsOf(router(), number)
      return [...shownCards(number, cards), ...goneCards(number, cards)]
    },
    questions: (number) => cardsOf(router(), number).flatMap((card) => card.question === null ? [] : [card.question]),
  }
}
