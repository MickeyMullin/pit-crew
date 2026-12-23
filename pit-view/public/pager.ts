// public/pager.ts
// the pager under a paged table (section 6 of DESIGN.md, Pager): a page size picker, and Previous and Next with "Page 2 of 3" between them past one page. The size is kept per browser and per table in localStorage. The elements are made once and only updated, so a redraw of the table never closes an open picker or takes focus from it. The page asks for what turn and resize name and hands the answer to show

import { h, setText } from './dom.ts'

export const pageSizes: readonly number[] = [10, 25, 50, 100]
export const defaultPageSize = 25

export const pageSizeKey = (name: string): string => `pit-view.page-size.${name}`

export type PagerStorage = Pick<Storage, 'getItem' | 'setItem'>

// storage is passed as a getter, since even reading window.localStorage can throw when blocked; anything but one of the sizes offered means the default
export const readPageSize = (storage: () => PagerStorage, name: string): number => {
  try {
    const stored = storage().getItem(pageSizeKey(name))
    return pageSizes.find((size) => String(size) === stored) ?? defaultPageSize
  } catch {
    return defaultPageSize
  }
}

// false when storage refused
export const writePageSize = (storage: () => PagerStorage, name: string, size: number): boolean => {
  try {
    storage().setItem(pageSizeKey(name), String(size))
    return true
  } catch {
    return false
  }
}

// the page that holds, at the new size, the first row of the page on screen at the old one; for the same rows it is never past the last
export const pageAfterResize = (page: number, from: number, to: number): number => Math.floor((page - 1) * from / to) + 1

// what the last answer said it shows
export type PagerState = { page: number, pages: number, total: number, size: number }

export type PagerOptions = {
  // names the remembered size and the controls' focus keys (<name>-previous, <name>-next, and <name>-size)
  name: string
  // the accessible name of the whole
  label: string
  // Previous or Next was pressed
  turn: (page: number) => void
  // a size was picked, and is already what size() answers; page is the one that keeps the rows on screen
  resize: (page: number) => void
  storage?: () => PagerStorage
}

export type Pager = {
  element: HTMLElement
  // the size to ask for
  size: () => number
  // null before the first answer, which hides the whole, as no rows does
  show: (state: PagerState | null) => void
}

export const createPager = ({ name, label, turn, resize, storage = () => window.localStorage }: PagerOptions): Pager => {
  let size = readPageSize(storage, name)
  let shown: PagerState | null = null

  const button = (text: string, key: string, step: number): HTMLButtonElement => {
    const made = h('button', { type: 'button', class: 'button button-small', 'data-focus-key': `${name}-${key}` }, text)
    made.addEventListener('click', () => {
      if (shown !== null && !made.disabled) turn(shown.page + step)
    })
    return made
  }
  const previous = button('Previous', 'previous', -1)
  const next = button('Next', 'next', 1)
  const where = h('span', { class: 'muted' })
  const turns = h('div', { class: 'pager-turns' }, previous, where, next)

  const select = h('select', { class: 'input pager-size', 'data-focus-key': `${name}-size` }, pageSizes.map((each) => h('option', { value: each }, String(each))))
  select.value = String(size)
  select.addEventListener('change', () => {
    const picked = pageSizes.find((each) => String(each) === select.value)
    if (picked === undefined || picked === size) return
    size = picked
    // a refused write still holds for this page; only a reload forgets it
    writePageSize(storage, name, size)
    resize(shown === null ? 1 : pageAfterResize(shown.page, shown.size, size))
  })

  const element = h('nav', { class: 'pager', 'aria-label': label }, turns, h('label', { class: 'pager-per' }, 'Per page ', select))
  element.hidden = true

  return {
    element,
    size: () => size,
    show: (state) => {
      shown = state
      element.hidden = state === null || state.total === 0
      if (state === null) return
      turns.hidden = state.pages <= 1
      setText(where, `Page ${state.page} of ${state.pages}`)
      const focused = document.activeElement
      previous.disabled = state.page <= 1
      next.disabled = state.page >= state.pages
      // focus on a button that is now off goes to the other
      if (focused === previous && previous.disabled) next.focus()
      if (focused === next && next.disabled) previous.focus()
    },
  }
}
