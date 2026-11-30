// public/rowclick.ts
// a click on a PR's row opens its drawer, a Closed row's read-only, and closes the drawer that already shows that PR (section 6 of DESIGN.md, Columns, Row click). Enter and Space on a focused Closed row, which has no Agent button, open and close it as a click does, once for each press: the repeats of a held key are ignored. The links and controls in a row keep their own clicks and keys, and a drag that selects text in the row opens and closes nothing. One listener on the document serves every row, so a redraw never loses it
import type { Drawer } from './drawer.ts'
import { plainRowOf } from './drawerview.ts'
import type { SweepDrawer } from './sweepdrawer.ts'

export type RowClickOptions = {
  drawer: Pick<Drawer, 'open' | 'close' | 'number' | 'form' | 'busy'>
  sweepDrawer: Pick<SweepDrawer, 'close' | 'busy'>
  logPanel: { close: () => void }
  // notes the runs the page already shows, so opening the drawer announces none of them
  seedRuns: () => void
}

const selectsTextIn = (row: Node): boolean => {
  const selection = document.getSelection()
  return selection !== null && !selection.isCollapsed && selection.containsNode(row, true)
}

export const mountRowClicks = ({ drawer, sweepDrawer, logPanel, seedRuns }: RowClickOptions): void => {
  // whether the drawer already shows what this row opens. A drawer in its no-longer-open form does not yet show what that PR's Closed row opens, the read-only form
  const shows = (row: HTMLElement): boolean => drawer.number() === Number(row.dataset.pr) && !(row.dataset.table === 'closed' && drawer.form() === 'gone')

  const openRow = (row: HTMLElement): void => {
    const number = Number(row.dataset.pr)
    seedRuns()
    // the PR drawer and the sweep drawer never show together, nor either with the log
    sweepDrawer.close()
    logPanel.close()
    drawer.open(number, { key: row.dataset.table === 'closed' ? `closed-row:${number}` : `agent-open:${number}`, number })
  }

  // what a click on a row does, and Enter or Space on a Closed one
  const toggleRow = (row: HTMLElement): void => {
    // a drawer whose request is on its way keeps its place, as it does against a press outside
    if (drawer.busy() || sweepDrawer.busy()) return
    if (shows(row)) drawer.close()
    else openRow(row)
  }

  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || (event.button ?? 0) !== 0) return
    const row = event.target instanceof Element ? plainRowOf<HTMLElement>(event.target) : null
    if (row !== null && !selectsTextIn(row)) toggleRow(row)
  })

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || (event.key !== 'Enter' && event.key !== ' ') || event.ctrlKey || event.metaKey || event.altKey) return
    const row = event.target instanceof Element ? plainRowOf<HTMLElement>(event.target) : null
    // only the row itself: a key on a link in it is the link's
    if (row === null || row !== event.target || row.dataset.table !== 'closed') return
    // Space would scroll the page
    event.preventDefault()
    // a held key acts once, on its first keydown
    if (event.repeat) return
    toggleRow(row)
  })
}
