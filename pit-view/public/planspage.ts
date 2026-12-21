// public/planspage.ts
// the Plans tab (plans.html, served at /plans; section 16 of DESIGN.md, The Plans tab). GET /api/plans is read at load and every 30 seconds while the page is in view; GET /api/work is read with it for the nav row's Work count. The grouping and each document's group are chosen in the page alone, and the statement of work opens on the owner's group. The page only reads: its controls choose what is shown, and nothing on it writes
import type { WorkList } from '../src/work.ts'
import type { PlansAnswer } from '../src/plans.ts'
import { byId, h } from './dom.ts'
import { parseTimeFormat, setTimeFormat } from './format.ts'
import { loadInstance, showInstance, showSignOut, showVersion } from './instance.ts'
import { drawNav } from './nav.ts'
import { plansPage, plansRoute } from './plansview.ts'
import type { PlansFilter } from './plansview.ts'
import { getJson } from './runapi.ts'
import { focusedKey, latestReads, refocus } from './sessionline.ts'
import { mountStickyHeader } from './sticky.ts'
import { mountThemeToggle } from './theme.ts'
import { failText, readWorkList } from './workapi.ts'

const pollMs = 30_000

const main = byId('main')
const nav = byId('site-nav')

let answer: PlansAnswer | null = null
let answerError = ''
let work: WorkList | null = null
// a read is shown only while no newer one has begun, so a slow answer never replaces a newer one
const reads = latestReads()
const filter: PlansFilter = { view: 'sources', groups: {} }

const draw = (): void => {
  drawNav(nav, 'plans', work, true)
  if (answer === null) {
    main.replaceChildren(h('h1', { class: 'work-page-title' }, 'Plans'), h('p', { class: 'load-state', role: 'status' }, answerError === '' ? 'Loading the plans…' : `The plans could not be read: ${answerError}`))
    return
  }
  // a redraw gives focus back to the control that had it, by its focus key
  const focused = focusedKey(main, document.activeElement)
  main.replaceChildren(...plansPage(answer, filter, Date.now()))
  refocus(main, focused)
}

const reload = async (): Promise<void> => {
  const latest = reads.begin()
  const [plans, list] = await Promise.all([getJson<PlansAnswer>(plansRoute), readWorkList()])
  if (!latest()) return
  if (plans.ok && Array.isArray(plans.value?.documents)) {
    answer = plans.value
    answerError = ''
  } else {
    answerError = plans.ok ? 'the answer was not the plans' : failText(plans)
  }
  work = list.ok ? list.value : null
  draw()
}

const loadTimeFormat = async (): Promise<void> => {
  const config = await getJson<{ timeFormat?: unknown }>('/api/config')
  if (config.ok) setTimeFormat(parseTimeFormat(config.value.timeFormat))
}

main.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target.closest('button') : null
  if (target === null) return
  const view = target.getAttribute('data-plans-view')
  if (view === 'sources' || view === 'milestones') {
    filter.view = view
    draw()
    return
  }
  const group = target.getAttribute('data-plans-group')
  const doc = target.getAttribute('data-plans-doc')
  if (group !== null && doc !== null) {
    filter.groups[doc] = group
    draw()
  }
})

void loadInstance().then((info) => {
  if (info !== null) showInstance(info)
})
mountStickyHeader(byId('site-header'))
mountThemeToggle(byId<HTMLButtonElement>('theme'))
showSignOut(document)
showVersion(document)
draw()
void loadTimeFormat()
void reload()

setInterval(() => {
  if (document.visibilityState !== 'hidden') void reload()
}, pollMs)
