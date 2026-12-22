// public/autoreviewlogopen.ts
// what a run link in the auto-review log opens (section 10 of DESIGN.md, The log): a sweep opens the sweep drawer at that sweep, and a run opens the Agent drawer of its PR on that run, whether or not the PR has newer runs and whether or not it is still open, each with a back button to the line it was opened from. Focus goes back to the header's Auto-review button when the drawer closes
import type { LogRunLink } from './autoreviewlogview.ts'
import type { Drawer } from './drawer.ts'
import type { SweepDrawer } from './sweepdrawer.ts'

// opener is the header button the log was opened from
export const openLoggedRun = ({ drawer, sweepDrawer, seedRuns, backToLog, opener = 'auto-review-button' }: { opener?: string, drawer: Pick<Drawer, 'open'>, sweepDrawer: Pick<SweepDrawer, 'open'>, seedRuns: () => void, backToLog: (entryId: number) => void }): (link: LogRunLink) => void => (link) => {
  seedRuns()
  if (link.kind === 'sweep') sweepDrawer.open({ key: opener }, { sweepId: link.id, back: { anchor: link.anchor, go: () => backToLog(link.entryId) } })
  else if (link.number !== null) drawer.open(link.number, { key: opener, number: link.number }, undefined, { runId: link.id, title: link.title, back: { anchor: link.anchor, go: () => backToLog(link.entryId) } })
}
