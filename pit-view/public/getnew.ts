// public/getnew.ts
// Get new on the Mine and Others' headings: what each button shows while its own request runs and after it answers. Both buttons send the same request, POST /api/prs/new, since one query finds new PRs for both tables; each reports only the PRs of its own table. No DOM here, and the request is the only side effect
import type { NewPrsResult } from '../src/poller.ts'
import { call } from './runapi.ts'
import type { Answer } from './runapi.ts'
import { rowRefreshCause } from './status.ts'

export type GetNewTable = 'mine' | 'others'

// one button: whether its own request runs, and the result it shows; a success clears after a moment, an error stays until the next press
export type GetNewShown = { running: boolean, result: { text: string, failed: boolean } | null }

export type GetNewState = Record<GetNewTable, GetNewShown>

export const idleGetNew = (): GetNewState => ({ mine: { running: false, result: null }, others: { running: false, result: null } })

// the one request both buttons send: no body, so nothing about the page goes with it
export const requestNew = (): Promise<Answer<NewPrsResult>> => call<NewPrsResult>('/api/prs/new', { method: 'POST' })

// how long a success stays beside its button
export const getNewResultMs = 5_000

// the short result for one table's button: its own table's new PRs, or the failure in plain words
export const getNewText = (table: GetNewTable, answer: Answer<NewPrsResult>): { text: string, failed: boolean } => {
  if (!answer.ok) {
    const why = answer.status === 0 ? 'Pit View did not answer' : answer.error ?? `Pit View answered HTTP ${answer.status}`
    return { text: `Could not get new PRs: ${why}`, failed: true }
  }
  const result = answer.value
  if (result.outcome === 'failed') {
    const cause = rowRefreshCause({ state: 'failed', at: '', error: result.error ?? '', errorKind: result.errorKind ?? 'internal' })
    return { text: `Could not get new PRs: ${cause}`, failed: true }
  }
  const count = result[table].length
  return { text: count === 0 ? 'No new PRs' : `${count} new`, failed: false }
}
