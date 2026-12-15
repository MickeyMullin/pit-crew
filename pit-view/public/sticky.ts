// public/sticky.ts
// the sticky bars: the header on both pages, the Settings page's save bar, and the action row of a
// drawer's start confirmation. Each bar's height is kept in a custom property, on the root element
// for the page's bars and on the confirmation for its row, which styles.css turns into scroll
// margins, and the header gets data-scrolled once content has scrolled under it, which styles.css
// draws as its bottom border and shadow. Observers do all of it, so nothing listens to scroll
import { h } from './dom.ts'

// a bar wraps onto more lines at narrow widths, so its height is measured, not assumed
export const trackHeight = (bar: HTMLElement, property: string): void => {
  new ResizeObserver(() => {
    document.documentElement.style.setProperty(property, `${Math.ceil(bar.getBoundingClientRect().height)}px`)
  }).observe(bar)
}

// a bar that comes and goes with a rebuilt confirmation: its height is kept on the element that holds it, so the property reaches only what is under that bar, and the observer lets go once the bar has left the page. Without ResizeObserver the stylesheet's fallback height stands
export const trackBarHeight = (bar: HTMLElement, holder: HTMLElement, property: string): void => {
  if (typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(() => {
    if (!bar.isConnected) {
      observer.disconnect()
      return
    }
    holder.style.setProperty(property, `${Math.ceil(bar.getBoundingClientRect().height)}px`)
  })
  observer.observe(bar)
}

// a pinned bar never covers the control that takes focus under it. A scroll margin is not enough: the browser applies it only when it scrolls, and it does not scroll to a control it counts as in view, even one under the bar. So on focus inside the holder, and again on the next frame, after any scroll of the browser's own to the focused control, a control the bar overlaps is scrolled down to the gap below the bar. Only an overlap moves anything: a control clear of the bar, or one in the bar, stays where it is, and focus itself is never moved
export const keepFocusClear = (bar: HTMLElement, holder: HTMLElement, scroller: HTMLElement, gap = 8): void => {
  const clear = (control: HTMLElement): void => {
    if (!control.isConnected || !bar.isConnected) return
    const overlap = bar.getBoundingClientRect().bottom - control.getBoundingClientRect().top
    if (overlap > 0) scroller.scrollTop -= overlap + gap
  }
  holder.addEventListener('focusin', (event) => {
    const control = event.target
    if (!(control instanceof HTMLElement) || bar.contains(control)) return
    clear(control)
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => clear(control))
  })
}

export const mountStickyHeader = (header: HTMLElement): void => {
  trackHeight(header, '--header-height')
  // a 1px marker at the very top of the page: once it leaves the viewport, the page has scrolled
  const sentinel = h('div', { class: 'header-sentinel', 'aria-hidden': 'true' })
  document.body.prepend(sentinel)
  new IntersectionObserver((entries) => {
    const entry = entries.at(-1)
    if (entry !== undefined) header.dataset.scrolled = String(!entry.isIntersecting)
  }).observe(sentinel)
}
