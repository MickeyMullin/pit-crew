// public/queuelog.ts
// the queue log (section 20 of DESIGN.md, The log): the auto-review log's panel over every build the work queue started and everything it left and why, opened with Log in the header's Work queue menu; queueview.ts says what each line reads
import type { QueueView } from '../src/queue.ts'
import type { QueueLogEntry } from '../src/queuestore.ts'
import { createLogPanel } from './autoreviewlog.ts'
import type { AutoReviewLogPanel, LogPanelDeps } from './autoreviewlog.ts'
import { queueAnchor, queueLogModel } from './queueview.ts'

type Deps = Pick<LogPanelDeps, 'root' | 'nowMs' | 'returnTo'> & {
  // the queue as the page has it: a change in it reads the log again
  queue: () => QueueView | null
}

export const createQueueLogPanel = ({ root, nowMs, returnTo, queue }: Deps): AutoReviewLogPanel => createLogPanel<QueueLogEntry>(
  { id: 'queue-log', heading: 'Queue log', name: 'queue log', subject: 'About', url: '/api/queue/log', model: queueLogModel, anchor: queueAnchor, state: queue },
  // its lines lead to an item's page, never to a drawer
  { root, nowMs, returnTo, view: () => null, isOpen: () => false, openRun: () => {} })
