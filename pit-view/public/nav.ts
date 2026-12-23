// public/nav.ts
// the nav row in the header (section 13 of DESIGN.md, The pages): Board, Work, Plans, Tickets, Sessions, Inbox, Reports, and PRs, in that order. A tab whose page has not been built has no address and is left out, never shown dead. The row appears only while work items are on, so an instance without them keeps the header it always had
import type { WorkList } from '../src/work.ts'
import { h } from './dom.ts'

export type TabKey = 'board' | 'work' | 'plans' | 'tickets' | 'sessions' | 'inbox' | 'reports' | 'prs'
// path null: the tab's page has not landed, so the tab is not drawn; otherwise the page's path after its leading /
export type Tab = { key: TabKey, label: string, path: string | null }

export const navTabs: readonly Tab[] = [
  { key: 'board', label: 'Board', path: 'board' },
  { key: 'work', label: 'Work', path: 'work' },
  { key: 'plans', label: 'Plans', path: 'plans' },
  { key: 'tickets', label: 'Tickets', path: 'tickets' },
  { key: 'sessions', label: 'Sessions', path: 'sessions' },
  { key: 'inbox', label: 'Inbox', path: 'inbox' },
  { key: 'reports', label: 'Reports', path: 'reports' },
  // the PR page's own address, which shows it whatever the home page at / is
  { key: 'prs', label: 'PRs', path: 'prs' },
]

// the tabs drawn, with the count beside Work: its open items (not done)
export const navLinks = (current: TabKey, counts: Partial<Record<TabKey, number>> = {}): HTMLAnchorElement[] =>
  navTabs.flatMap((tab) => tab.path === null ? [] : [h('a', {
    class: tab.key === current ? 'site-nav-tab site-nav-current' : 'site-nav-tab',
    href: `/${tab.path}`,
    'aria-current': tab.key === current ? 'page' : null,
    'data-tab': tab.key,
  }, tab.label, counts[tab.key] === undefined ? null : h('span', { class: 'site-nav-count' }, String(counts[tab.key])))])

// whether the row shows: work items are on (Dispatch's state is anything but off) and the work store answered
export const navShown = (list: WorkList | null): boolean => list !== null && list.dispatch.state !== 'off'

export const drawNav = (nav: HTMLElement, current: TabKey, list: WorkList | null, always = false): void => {
  const shown = always || navShown(list)
  nav.hidden = !shown
  if (!shown) {
    nav.replaceChildren()
    return
  }
  const open = navShown(list) ? list?.items.filter((item) => item.status !== 'done').length : undefined
  nav.replaceChildren(...navLinks(current, open === undefined ? {} : { work: open }))
}
