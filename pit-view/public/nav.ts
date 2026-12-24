// public/nav.ts
// the page links in the left panel (section 6 of DESIGN.md, The left panel): Board, Work, Plans, Tickets, Sessions, Inbox, Reports, and PRs, in that order, then Release notes and Settings. A tab whose page has not been built has no address and is left out, never shown dead. Every page shows them all, whether or not work items are on; only the count beside Work waits for them
import type { WorkList } from '../src/work.ts'
import { h, setText, svg } from './dom.ts'
import type { Shape } from './dom.ts'

export type TabKey = 'board' | 'work' | 'plans' | 'tickets' | 'sessions' | 'inbox' | 'reports' | 'prs' | 'release-notes' | 'settings'
// path null: the tab's page has not landed, so the tab is not drawn; otherwise the page's path after its leading /
export type Tab = { key: TabKey, label: string, path: string | null, icon: readonly Shape[] }

const line = (d: string): Shape => ['path', { d }]

export const navTabs: readonly Tab[] = [
  { key: 'board', label: 'Board', path: 'board', icon: [line('M5 4v14'), line('M12 4v9'), line('M19 4v16')] },
  { key: 'work', label: 'Work', path: 'work', icon: [['rect', { x: '3', y: '7', width: '18', height: '13', rx: '2' }], line('M9 7V4h6v3'), line('M3 13h18')] },
  { key: 'plans', label: 'Plans', path: 'plans', icon: [line('M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2z'), line('M9 4v14'), line('M15 6v14')] },
  { key: 'tickets', label: 'Tickets', path: 'tickets', icon: [line('M3 6h18v4a2 2 0 0 0 0 4v4H3v-4a2 2 0 0 0 0-4z'), line('M14 6v12')] },
  { key: 'sessions', label: 'Sessions', path: 'sessions', icon: [['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }], line('M7 9l3 3-3 3'), line('M13 15h4')] },
  { key: 'inbox', label: 'Inbox', path: 'inbox', icon: [line('M3 13l3-8h12l3 8v6H3z'), line('M3 13h5l2 3h4l2-3h5')] },
  { key: 'reports', label: 'Reports', path: 'reports', icon: [line('M6 3h8l4 4v14H6z'), line('M9 12h6'), line('M9 16h6')] },
  // the PR page's own address, which shows it whatever the home page at / is
  { key: 'prs', label: 'PRs', path: 'prs', icon: [['circle', { cx: '6', cy: '6', r: '2.5' }], ['circle', { cx: '6', cy: '18', r: '2.5' }], ['circle', { cx: '18', cy: '18', r: '2.5' }], line('M6 8.5v7'), line('M12 6h4a2 2 0 0 1 2 2v7.5')] },
  { key: 'release-notes', label: 'Release notes', path: 'release-notes.html', icon: [line('M4 5h13v14H6a2 2 0 0 1-2-2z'), line('M17 9h3v8a2 2 0 0 1-2 2'), line('M8 9h5'), line('M8 13h5')] },
  { key: 'settings', label: 'Settings', path: 'settings.html', icon: [line('M4 7h8'), line('M18 7h2'), ['circle', { cx: '15', cy: '7', r: '2.5' }], line('M4 17h2'), line('M12 17h8'), ['circle', { cx: '9', cy: '17', r: '2.5' }]] },
]

// the links drawn once, when the panel is built; the count beside Work is filled later, in place, so a redraw never takes focus from a link
export const navLinks = (current: TabKey): HTMLAnchorElement[] =>
  navTabs.flatMap((tab) => tab.path === null ? [] : [h('a', {
    class: tab.key === current ? 'site-nav-tab site-nav-current' : 'site-nav-tab',
    href: `/${tab.path}`,
    'aria-current': tab.key === current ? 'page' : null,
    'data-tab': tab.key,
  }, svg(tab.icon, { size: 18, className: 'site-nav-icon' }), h('span', { class: 'site-nav-label' }, tab.label),
  tab.key === 'work' ? [h('span', { class: 'site-nav-said sr-only' }), h('span', { class: 'site-nav-count', 'aria-hidden': 'true', hidden: true })] : [])])

// whether work items are on: Dispatch's state is anything but off, and the work store answered
export const workOn = (list: WorkList | null): list is WorkList => list !== null && list.dispatch.state !== 'off'

// the count beside Work: its items not done, shown only while work items are on
export const drawWorkCount = (doc: Document, list: WorkList | null): void => {
  const link = doc.querySelector<HTMLElement>('#site-nav [data-tab="work"]')
  const count = link?.querySelector<HTMLElement>('.site-nav-count')
  const said = link?.querySelector<HTMLElement>('.site-nav-said')
  if (count == null || said == null) return
  const open = workOn(list) ? String(list.items.filter((item) => item.status !== 'done').length) : ''
  count.hidden = open === ''
  setText(count, open)
  setText(said, open === '' ? '' : `, ${open} open`)
}
