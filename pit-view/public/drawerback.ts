// public/drawerback.ts
// the back button the Agent drawer and the sweep drawer show in their heads, left of the heading, when they were opened from a line of the auto-review log (DESIGN.md section 8, Drawer, Opened from the auto-review log): a real link to the line's anchor, drawn as a `<` glyph at the close button's size, whose name says where it goes
import { h, svg } from './dom.ts'

export const backToLogLabel = 'Back to the auto-review log'

// the button is made once; show puts it first in the head with the anchor given, or takes it out when there is none, so a drawer with no way back has no button and no gap. Following it calls follow, which closes the drawer and shows the log at the line
export const drawerBackButton = (head: HTMLElement, follow: () => void): { show: (anchor: string | null) => void } => {
  const link = h('a', { class: 'icon-button drawer-back', href: '#', 'aria-label': backToLogLabel, title: backToLogLabel, 'data-focus-key': 'back-to-log' },
    svg([['path', { d: 'M15 6l-6 6 6 6' }]], { size: 14, stroke: '2.4' }))
  link.addEventListener('click', (event) => {
    event.preventDefault()
    follow()
  })
  return {
    show: (anchor) => {
      if (anchor === null) {
        link.remove()
        return
      }
      const href = `#${anchor}`
      if (link.getAttribute('href') !== href) link.setAttribute('href', href)
      if (!head.contains(link)) head.prepend(link)
    },
  }
}
