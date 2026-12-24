// public/noticeopen.ts
// what a notification opens (section 6 of DESIGN.md, Notifications area): the Agent drawer on its run, or on its PR, with focus to come back to the header's bell. False while a drawer's request is on its way or it holds text not sent, which keeps that drawer as it is, and when a confirmation was open, which is then all that closes
import type { Drawer } from './drawer.ts'
import type { NoticeTarget } from './noticesview.ts'

export type OpenNoticeOptions = {
  drawer: Pick<Drawer, 'open'>
  // closes every other slide-out (slideout.ts, makeWay); false while one must stay, or when it closed a confirmation instead
  makeWay: () => boolean
  // notes the runs the page already shows, so opening the drawer announces none of them
  seedRuns: () => void
}

export const openNotice = ({ drawer, makeWay, seedRuns }: OpenNoticeOptions): (target: NoticeTarget) => boolean => (target) => {
  // its control is a link, which goes to GitHub itself
  if (target.kind === 'github') return true
  if (!makeWay()) return false
  seedRuns()
  const opener = { key: 'notifications-button', number: target.number }
  if (target.kind === 'run') drawer.open(target.number, opener, undefined, { runId: target.runId, title: target.title })
  else drawer.open(target.number, opener)
  return true
}
