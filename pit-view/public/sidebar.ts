// public/sidebar.ts
// the left panel every page shows (section 6 of DESIGN.md, The left panel): the brand, the repository, the page links, the version, the theme toggle, and the account, built once here into the empty #sidebar each page holds. On a wide window it is a full panel or an icon rail, whichever was last chosen in this browser. On a narrow one it is always a rail in the layout, and expanding it opens the full panel as a drawer over the page, which is never remembered. The inline script at the top of each page sets data-nav from the same key before first paint, so the page does not move when this runs (test/ui-sidebar.test.ts runs it against readNav)
import type { PersonView } from '../src/derive.ts'
import { createAccountMenu } from './accountmenu.ts'
import { byId, h, setText, svg } from './dom.ts'
import { loadInstance, showInstance, showSignOut, showVersion } from './instance.ts'
import type { InstanceInfo } from './instance.ts'
import { drawWorkCount, navLinks } from './nav.ts'
import type { TabKey } from './nav.ts'
import { mountThemeToggle } from './theme.ts'
import type { ThemeStorage } from './theme.ts'
import { readWorkList } from './workapi.ts'

export type NavChoice = 'expanded' | 'collapsed'

export const navKey = 'pit-view.nav'
// the width at and below which the panel is a rail; styles.css uses the same one
export const narrowQuery = '(max-width: 900px)'

// storage is passed as a getter, since even reading window.localStorage can throw when blocked; anything but a stored collapsed means expanded
export const readNav = (storage: () => ThemeStorage): NavChoice => {
  try {
    return storage().getItem(navKey) === 'collapsed' ? 'collapsed' : 'expanded'
  } catch {
    return 'expanded'
  }
}

// false when storage refused, which leaves the choice to this page alone
export const writeNav = (storage: () => ThemeStorage, choice: NavChoice): boolean => {
  try {
    storage().setItem(navKey, choice)
    return true
  } catch {
    return false
  }
}

const browserStorage = (): ThemeStorage => window.localStorage

type Shown = { repo: string, viewer: PersonView | null }

export type Sidebar = {
  // the page's one read of GET /api/instance, for a page that shows more of it
  instance: Promise<InstanceInfo | null>
  // the repository and the viewer as the page's own view has them
  show: (shown: Shown) => void
  // reads both again, after a save that may have changed them
  refresh: () => Promise<void>
}

const repoTitle = 'Change the repository in Settings'

const brandRow = (): HTMLElement => h('div', { class: 'sidebar-head' },
  h('a', { class: 'brand', href: '/', title: 'Pit View' }, h('span', { class: 'brand-logo', 'aria-hidden': 'true' }), h('span', { class: 'brand-name' }, 'Pit View')),
  h('button', { id: 'nav-toggle', type: 'button', class: 'icon-button nav-toggle', 'aria-controls': 'site-nav' },
    svg([['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }], ['path', { d: 'M9 4v16' }]])))

const themeButton = (): HTMLElement => h('button', { id: 'theme', type: 'button', class: 'icon-button theme-toggle' },
  svg([['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M12 3a9 9 0 0 0 0 18z', fill: 'currentColor' }]], { className: 'theme-icon theme-icon-system' }),
  svg([['circle', { cx: '12', cy: '12', r: '4' }], ...['M12 2v2', 'M12 20v2', 'M4.9 4.9l1.4 1.4', 'M17.7 17.7l1.4 1.4', 'M2 12h2', 'M20 12h2', 'M4.9 19.1l1.4-1.4', 'M17.7 6.3l1.4-1.4'].map((d): [string, Record<string, string>] => ['path', { d }])], { className: 'theme-icon theme-icon-light' }),
  svg([['path', { d: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z' }]], { className: 'theme-icon theme-icon-dark' }),
  h('span', { class: 'theme-text', 'aria-hidden': 'true' }))

const accountBlock = (): HTMLElement => h('div', { id: 'account', class: 'account' },
  h('button', { id: 'account-button', type: 'button', class: 'account-button', 'aria-label': 'Account menu', title: 'Account menu', 'aria-expanded': 'false', 'aria-haspopup': 'dialog', 'aria-controls': 'account-menu', 'data-focus-key': 'account-button' },
    // a plain figure until the viewer is known
    h('span', { id: 'account-portrait', class: 'account-portrait' }, svg([['circle', { cx: '12', cy: '8', r: '4' }], ['path', { d: 'M4 20a8 8 0 0 1 16 0' }]], { size: 18 }))),
  h('div', { id: 'account-menu', class: 'account-menu', role: 'dialog', 'aria-label': 'Account', hidden: true },
    h('p', { id: 'account-handle', class: 'account-handle' }),
    h('a', { class: 'account-item', href: '/reports' }, 'Reports'),
    h('a', { class: 'account-item', href: '/settings.html' }, 'Settings'),
    h('form', { id: 'sign-out', class: 'sign-out', method: 'post', action: '/auth/sign-out', hidden: true }, h('button', { type: 'submit', class: 'account-item' }, 'Sign out'))))

// everything but the foot scrolls as one when the window is short; the foot stays outside, since a scrolling box would cut off its account menu
const panel = (current: TabKey): HTMLElement[] => [
  h('div', { class: 'sidebar-scroll' },
    brandRow(),
    h('div', { class: 'sidebar-top' },
      h('a', { class: 'control repo', href: '/settings.html#general/f-repo', title: repoTitle },
        svg([['path', { d: 'M5 4h14v16H7a2 2 0 0 1-2-2z' }], ['path', { d: 'M5 18a2 2 0 0 1 2-2h12' }]]),
        h('span', { id: 'repo-name' }, '…')),
      h('span', { id: 'instance', class: 'instance-badge mono', title: 'A separate instance, with its own port, config, and cache', hidden: true })),
    h('nav', { id: 'site-nav', class: 'site-nav', 'aria-label': 'Pages' }, navLinks(current)),
    h('a', { id: 'version', class: 'version-label', href: '/release-notes.html', hidden: true })),
  h('div', { class: 'sidebar-foot' }, themeButton(), accountBlock()),
]

// a click the browser follows in this tab; one with a modifier or another button opens the link elsewhere and leaves this page as it is
const isPlainClick = (event: MouseEvent): boolean => !event.button && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

// builds the panel and everything in it. A page calls it before it looks up any element of the panel, and before it adds its own Escape listener, so the open drawer, which is on top, takes Escape first
export const mountSidebar = (doc: Document, current: TabKey): Sidebar => {
  const root = doc.documentElement
  const aside = byId('sidebar')
  aside.replaceChildren(...panel(current))
  const backdrop = h('div', { class: 'sidebar-backdrop', 'aria-hidden': 'true', hidden: true })
  doc.body.appendChild(backdrop)
  const toggle = byId<HTMLButtonElement>('nav-toggle')
  const repo = byId('repo-name')
  const repoLink = aside.querySelector<HTMLElement>('.repo')

  const query = typeof window.matchMedia === 'function' ? window.matchMedia(narrowQuery) : null
  let choice = readNav(browserStorage)
  let drawerOpen = false

  const layout = (): void => {
    const narrow = query?.matches ?? false
    // a drawer left open while the window widens would otherwise be open the next time it narrows
    if (!narrow) drawerOpen = false
    const expanded = narrow ? drawerOpen : choice === 'expanded'
    root.dataset.nav = choice
    aside.classList.toggle('sidebar-rail', !expanded)
    aside.classList.toggle('sidebar-overlay', drawerOpen)
    backdrop.hidden = !drawerOpen
    // everything the drawer covers is out of reach while it is open, by Tab, by a press, and by a key typed in a field that had focus; nothing else on these pages uses inert, so closing clears it from them all
    for (const element of doc.body.children) {
      if (element !== aside && element !== backdrop) element.toggleAttribute('inert', drawerOpen)
    }
    const label = expanded ? 'Collapse navigation' : 'Expand navigation'
    toggle.setAttribute('aria-expanded', String(expanded))
    toggle.setAttribute('aria-label', label)
    toggle.title = label
    // on the rail the names are only read aloud, so each control's title says its own
    for (const link of aside.querySelectorAll<HTMLElement>('.site-nav-tab')) {
      if (expanded) link.removeAttribute('title')
      else link.title = link.querySelector('.site-nav-label')?.textContent ?? ''
    }
    if (repoLink !== null) repoLink.title = expanded || repo.textContent === '…' ? repoTitle : `${repo.textContent}. ${repoTitle}`
  }

  const closeDrawer = (): void => {
    drawerOpen = false
    layout()
  }

  let viewer: PersonView | null = null
  const account = createAccountMenu({
    root: byId('account'),
    button: byId<HTMLButtonElement>('account-button'),
    portrait: byId('account-portrait'),
    menu: byId('account-menu'),
    handle: byId('account-handle'),
    viewer: () => viewer,
  })

  toggle.addEventListener('click', () => {
    if (query?.matches === true) {
      drawerOpen = !drawerOpen
      // a pressed button does not take focus in every browser, and the page under the drawer has just lost it
      toggle.focus()
    } else {
      choice = choice === 'expanded' ? 'collapsed' : 'expanded'
      // a refused write still folds this page; only a reload forgets it
      writeNav(browserStorage, choice)
    }
    layout()
  })
  backdrop.addEventListener('click', () => {
    closeDrawer()
    toggle.focus()
  })
  aside.addEventListener('click', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null
    if (drawerOpen && link !== null && isPlainClick(event)) closeDrawer()
  })
  doc.addEventListener('keydown', (event) => {
    // the account menu opens over the drawer, so it takes the first Escape
    if (event.key !== 'Escape' || !drawerOpen || event.defaultPrevented || account.isOpen()) return
    event.preventDefault()
    closeDrawer()
    toggle.focus()
  })
  query?.addEventListener('change', layout)

  // the page's own view is newer than the instance read at load, so once it has shown, that read no longer applies
  let shownByPage = false
  const draw = (shown: Shown): void => {
    setText(repo, shown.repo)
    viewer = shown.viewer
    account.update()
    layout()
  }
  const take = (info: InstanceInfo | null): void => {
    if (info?.repo !== undefined && !shownByPage) draw({ repo: info.repo, viewer: info.viewer ?? null })
  }

  layout()
  mountThemeToggle(byId<HTMLButtonElement>('theme'))
  showSignOut(doc)
  showVersion(doc)
  const instance = loadInstance()
  void instance.then((info) => {
    if (info !== null) showInstance(info)
    take(info)
  })

  // every other page reads the work list for itself and draws the count with it
  if (current === 'settings' || current === 'release-notes') {
    // reads overlap when the page comes back into view during one, so only the newest begun is shown
    let begun = 0
    const count = async (): Promise<void> => {
      const read = ++begun
      const answer = await readWorkList()
      if (read !== begun) return
      if (answer.ok) drawWorkCount(doc, answer.value)
      // no work list to count; any other failed read leaves what the last one showed
      else if (answer.status === 503 || answer.status === 404) drawWorkCount(doc, null)
    }
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState !== 'hidden') void count()
    })
    void count()
  }

  return {
    instance,
    show: (shown) => {
      shownByPage = true
      draw(shown)
    },
    refresh: async () => take(await loadInstance()),
  }
}
