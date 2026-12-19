// public/handoffview.ts
// the drawer's Handoffs section, its pure part (section 14 of DESIGN.md, Handoffs): the PR's stored handoffs as rows, each saying when it was written at an older head than the PR's now, what Write handoff would do, and a write in flight or the last one that failed
import type { HandoffView } from '../src/handoffs.ts'
import type { WriteOffer } from '../src/handoffroutes.ts'
import type { WriteState } from '../src/handoffwrite.ts'
import { tokenHeader } from './agent.ts'
import type { RunRequest } from './agent.ts'

// GET /api/prs/<n>/handoffs, as the page reads it
export type HandoffList = { number: number, head: string | null, handoffs: HandoffView[], write: WriteState | null, offer: WriteOffer, sessionsProblem: string | null }

export type HandoffRow = {
  id: number
  name: string
  createdAt: string
  // Generated or Session, and Older head when it was written at a head the PR has moved past
  kind: { text: string, tone: string }
  older: { text: string, tone: string, title: string } | null
  openName: string
  facts: string
}

export const handoffRows = (list: HandoffList): HandoffRow[] => list.handoffs.map((handoff) => ({
  id: handoff.id,
  name: handoff.name,
  createdAt: handoff.createdAt,
  kind: handoff.kind === 'generated' ? { text: 'Generated', tone: 'gray' } : { text: 'Session', tone: 'blue' },
  older: handoff.current === false ? { text: 'Older head', tone: 'amber', title: handoff.note ?? 'Written at an older head than the PR\'s now.' } : null,
  openName: `Open ${handoff.name}`,
  facts: [
    handoff.shortHead === null ? 'head not on record' : `at ${handoff.shortHead}`,
    handoff.command === 'fix-pr' ? 'Fix session' : handoff.command === 'update-pr' ? 'Update session' : handoff.command === 'write-handoff' ? 'Write handoff' : handoff.command === 'generate' ? 'assembled by Pit View' : null,
    handoff.runId === null ? null : `run ${handoff.runId}`,
  ].filter((fact) => fact !== null).join(' · '),
}))

export type WriteModel = {
  // the Write handoff button: disabled while a fork writes, or while the session it would fork is busy
  disabled: boolean
  label: string
  // what a click does, or what is happening
  text: string
  // the last write's failure, said once under the button
  failure: string | null
}

export const writeModel = (list: HandoffList | null): WriteModel => {
  if (list === null) return { disabled: true, label: 'Write handoff', text: '', failure: null }
  if (list.write?.state === 'writing') return { disabled: true, label: 'Writing…', text: `A fork of ${list.write.sessionKey} is writing the handoff.`, failure: null }
  return {
    disabled: list.offer.mode === 'busy',
    label: 'Write handoff',
    text: list.offer.text,
    failure: list.write?.state === 'failed' ? `The last Write handoff failed: ${list.write.error}` : null,
  }
}

// the Write handoff click: an empty body does what the offer says
export const writeHandoffRequest = (number: number, token: string): RunRequest => ({
  url: `/api/prs/${number}/handoffs`,
  init: { method: 'POST', headers: { 'Content-Type': 'application/json', [tokenHeader]: token }, body: '{}' },
})

// what the drawer says after the click
export const writeAnswerText = (status: number, error: string | null): string => {
  if (status === 201) return 'A generated pack was stored; it is listed below.'
  if (status === 202) return 'The session is writing the handoff; it is listed below once it has.'
  if (status === 0) return 'Write handoff did not start: Pit View did not answer.'
  const reason = (error ?? '').trim()
  return reason === '' ? `Write handoff did not start: Pit View answered ${status}.` : `Write handoff did not start: ${reason}`
}
