// public/routerlog.ts
// the router log (section 15 of DESIGN.md, The log): the auto-review log's panel over what the fix router saw and did, opened with Log in the header's Fix router menu; routerview.ts says what each line reads
import type { RouterLogEntry } from '../src/routerstore.ts'
import { createLogPanel } from './autoreviewlog.ts'
import type { AutoReviewLogPanel, LogPanelDeps, LogSource } from './autoreviewlog.ts'
import { routerAnchor, routerLogModel } from './routerview.ts'

const source: LogSource<RouterLogEntry> = { id: 'router-log', heading: 'Router log', name: 'router log', url: '/api/router/log', model: routerLogModel, anchor: routerAnchor, state: (view) => view?.router ?? null }

export const createRouterLogPanel = (deps: LogPanelDeps): AutoReviewLogPanel => createLogPanel(source, deps)
