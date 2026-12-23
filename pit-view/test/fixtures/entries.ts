// test/fixtures/entries.ts
// one entry of the reports list as the server answers it, with only what a test cares about given; every value is invented
import type { EntryReviewer, ReportEntry } from '../../src/reportlist.ts'

export const entryOf = (patch: Partial<ReportEntry> = {}): ReportEntry => ({
  key: 'database:12', source: 'database', prNumber: 101, title: 'Retry webhook deliveries', prState: 'open', prClosedAt: null, kind: 'review', id: 12, name: 'PR-101.md', runId: 7, at: '2026-10-28T14:00:00.000Z',
  reviewedCommit: null, isCurrentHead: null, verdict: null, posted: null, notPostedReason: null, importedFrom: null, supersededAt: null, tandem: false, degraded: false,
  model: null, access: null, fallback: false, outcome: 'done', reviewers: [], ...patch,
})

export const reviewerOf = (patch: Partial<EntryReviewer> = {}): EntryReviewer => ({
  id: 13, name: 'reviewers/1-1/draft.md', slot: 1, attempt: 1, at: '2026-10-28T13:50:00.000Z', verdict: null, model: null, access: null, fallback: false, outcome: 'done', ...patch,
})
