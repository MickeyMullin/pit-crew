// public/slideout.ts
// the behavior every slide-out shares (section 6 of DESIGN.md, Slide-outs): the PR drawer, the plan drawer, the sweep drawer, the report panel, and the logs are each made by create, and one stack per document keeps the order they opened in. Escape and a press outside close one layer at a time, what is open inside the topmost (a confirmation) before the slide-out itself; focus goes back to the control that opened it, in the slide-out under it or on the page; and one opened from inside another stacks over it. A slide-out keeps its own contents and state, and says what is on its way or typed in it, which nothing here throws away. A page that has any calls mountSlideOuts once, after everything else that listens for Escape
import { drawerOpenerSelector, escapeApplies, plainCardOf, plainRowOf } from './drawerview.ts'

// finds the control focus goes back to when the slide-out closes: scope is the slide-out under it, or the document when there is none, so a control both hold is found in the right one. It is looked up at that time, since a redraw replaces elements
export type ReturnTo = (scope: ParentNode) => HTMLElement | null

export type SlideOutOptions = {
  // the hidden <aside class="drawer"> or <aside class="report-panel"> the page ships; its id is the slide-out's name for makeWay and free
  root: HTMLElement
  // takes focus when the slide-out opens, and when what closed over it has no opener to go back to; needs tabindex="-1"
  heading: HTMLElement
  // it sits beside the slide-out it was opened from (the report panel) rather than over it, so that one stays in reach
  beside?: boolean
  // the slide-out has closed, by any way: drop what it held. Focus moves after this
  closed: () => void
  // Escape and a press outside are offered to what is open inside first (a confirmation, a dialog): it closes that alone, and is true when it did
  escape?: () => boolean
  // whether something is open inside, which a control of the page closes, as a press outside does, before it may show anything else
  asking?: () => boolean
  // a request is on its way: neither Escape, a press outside, nor a control that would replace it closes it
  busy?: () => boolean
  // it holds text the owner typed and has not sent: the same three leave it open, and keep says so in it
  unsent?: () => boolean
  keep?: () => void
}

export type SlideOut = {
  // shows it on top, paints it, and focuses its heading. One already open stays as it is, and comes to the top when another is over it
  open: (returnTo: ReturnTo, paint?: () => void) => void
  // closes it, whatever it holds, and everything over it; the slide-out's own Close and Cancel controls come here. Without returnFocus no focus is moved
  close: (returnFocus?: boolean) => void
  isOpen: () => boolean
}

export type SlideOuts = {
  create: (options: SlideOutOptions) => SlideOut
  // what the page's Escape does; false when there is nothing for it to do
  escape: () => boolean
  // what a press on the page does, given what it landed on; true when it closed a slide-out or was held by one
  press: (target: Element | null) => boolean
  // a control on the page is about to show a slide-out of its own: closes every other one, all but the one with the id given. False while one has a request on its way or text not sent, which leaves everything open, and when one had a confirmation open, which is then all that closes (or, when others cover it, is shown again); the control then does nothing
  makeWay: (keepId?: string) => boolean
  // whether the slide-out with this id may be given something else to show by a control inside another one, which stays open: false as makeWay's
  free: (id: string) => boolean
  // whether an element is inside an open slide-out
  holds: (target: Element) => boolean
}

// whether a text box holds input that was not there when it was offered: any change of what it was offered with, a blank one included, and for a box offered empty anything but space
export const editedFrom = (offered: string, now: string): boolean => offered.trim() === '' ? now.trim() !== '' : now !== offered

const makeSlideOuts = (doc: Document): SlideOuts => {
  type Layer = SlideOutOptions & { returnTo: ReturnTo }
  // the open slide-outs, the topmost last
  let stack: Layer[] = []

  // each one's place in the order, which the stylesheet adds to its layer, and whether another covers it, which takes it out of sight and out of reach of Tab
  const arrange = (): void => {
    stack.forEach((layer, index) => {
      layer.root.style.setProperty('--layer', String(index))
      layer.root.toggleAttribute('data-covered', stack.slice(index + 1).some((over) => over.beside !== true))
    })
  }

  const drop = (layer: Layer): void => {
    stack = stack.filter((each) => each !== layer)
    layer.root.hidden = true
    layer.root.removeAttribute('data-covered')
    layer.closed()
  }

  const closeOver = (layer: Layer): void => {
    for (const over of stack.slice(stack.indexOf(layer) + 1).reverse()) drop(over)
    arrange()
  }

  const close = (layer: Layer, returnFocus: boolean): void => {
    if (!stack.includes(layer)) return
    closeOver(layer)
    drop(layer)
    arrange()
    if (!returnFocus) return
    const under = stack.at(-1)
    // a panel beside a slide-out leaves that one in reach, so what was opened while it showed may have been opened from either
    const target = under === undefined ? layer.returnTo(doc) : layer.returnTo(under.root) ?? (under.beside === true && stack.length > 1 ? layer.returnTo((stack.at(-2) as Layer).root) : null) ?? under.heading
    target?.focus({ preventScroll: true })
  }

  // whether a slide-out must stay as it is; one with text not sent is brought into view to say so
  const held = (layer: Layer): boolean => {
    if (layer.busy?.() === true) return true
    if (layer.unsent?.() !== true) return false
    closeOver(layer)
    layer.keep?.()
    return true
  }

  // while the left panel is open over the page, everything under it is inert and it takes the key or the press itself
  const topmost = (): Layer | null => {
    const top = stack.at(-1)
    return top === undefined || top.root.closest('[inert]') !== null ? null : top
  }

  const holds = (target: Element): boolean => stack.some((layer) => layer.root.contains(target))

  return {
    create: (options) => {
      const layer: Layer = { ...options, returnTo: () => null }
      return {
        open: (returnTo, paint) => {
          const at = stack.indexOf(layer)
          // the panel beside one that comes to the top was showing something of what it showed before
          if (at >= 0 && at < stack.length - 1 && stack[at + 1]?.beside === true) drop(stack[at + 1] as Layer)
          // what was opened from inside it is now under it, where that control cannot be reached once it closes, so it goes back to where this one came from
          const inside = at >= 0 && layer.beside !== true ? stack[at + 1] : undefined
          if (inside !== undefined) inside.returnTo = layer.returnTo
          layer.returnTo = returnTo
          stack = [...stack.filter((each) => each !== layer), layer]
          layer.root.hidden = false
          arrange()
          paint?.()
          layer.heading.focus({ preventScroll: true })
        },
        close: (returnFocus = true) => close(layer, returnFocus),
        isOpen: () => stack.includes(layer),
      }
    },
    escape: () => {
      const top = topmost()
      if (top === null) return false
      if (top.escape?.() === true) return true
      if (top.busy?.() === true) return false
      if (!held(top)) close(top, true)
      return true
    },
    press: (target) => {
      const top = topmost()
      if (top === null) return false
      // a press inside one is its own; one on a control that opens a slide-out is that control's, which switches it rather than closing and reopening it under the pointer; and the work item panel, which opens over them all, closes before them
      if (target !== null && (holds(target) || target.closest(drawerOpenerSelector) !== null || plainRowOf(target) !== null || plainCardOf(target) !== null)) return false
      if (doc.querySelector('.work-popover') !== null || top.busy?.() === true) return false
      if (top.escape?.() === true) return true
      if (!held(top)) close(top, true)
      return true
    },
    makeWay: (keepId) => {
      // the first that must stay decides; a request on its way comes before typed text, so nothing is closed to show the text
      if (stack.some((layer) => layer.busy?.() === true) || stack.some(held)) return false
      const asking = stack.findLast((layer) => layer.asking?.() === true)
      if (asking !== undefined) {
        if (asking === stack.at(-1)) asking.escape?.()
        else closeOver(asking)
        return false
      }
      for (const layer of [...stack].reverse()) if (layer.root.id !== keepId) drop(layer)
      arrange()
      return true
    },
    free: (id) => {
      const layer = stack.find((each) => each.root.id === id)
      return layer === undefined || !held(layer)
    },
    holds,
  }
}

const made = new WeakMap<Document, SlideOuts>()

// the document's one stack
export const slideOutsOf = (doc: Document): SlideOuts => {
  const known = made.get(doc)
  if (known !== undefined) return known
  const fresh = makeSlideOuts(doc)
  made.set(doc, fresh)
  return fresh
}

const takesFocus = 'a[href], button, input, select, textarea, [tabindex], [contenteditable=""]'

// the page's Escape and press, for every slide-out on it. Called last, so whatever opens over a slide-out (a header menu, the notifications, the account menu, the work item panel, or the left panel) takes Escape first and leaves a handled key
export const mountSlideOuts = (doc: Document): SlideOuts => {
  const outs = slideOutsOf(doc)
  doc.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    const target = event.target instanceof Element ? event.target : null
    // a text field of the page behind keeps its own Escape (a search box clears itself)
    const applies = escapeApplies({ tag: target?.tagName ?? '', editable: target instanceof HTMLElement && target.isContentEditable, inPanel: target !== null && outs.holds(target) })
    if (applies && outs.escape()) event.preventDefault()
  })
  doc.addEventListener('pointerdown', (event) => {
    const target = event.target instanceof Element ? event.target : null
    // focus went back to the control that opened it; a press on a control that takes focus outside is left to move it there, and a press on plain page area would only drop it on the body
    if (outs.press(target) && (target === null || target.closest(takesFocus) === null)) event.preventDefault()
  }, { capture: true })
  return outs
}
