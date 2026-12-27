// public/workapi.ts
// the work item requests the pages make (section 13 of DESIGN.md, The pages): the reads of the list, one item, and its Dispatch task, and the writes, each with the page's token; a refusal comes back as the server's words, and status 0 means Pit View did not answer
import type { BuildView } from '../src/buildstore.ts'
import type { StartView } from '../src/startpanel.ts'
import type { LinkView, WorkItemDetail, WorkList, WorkTask } from '../src/work.ts'
import { tokenHeader } from './agent.ts'
import { call, getJson } from './runapi.ts'
import type { Answer } from './runapi.ts'

export const workRoute = '/api/work'
export const workItemRoute = (id: number): string => `/api/work/${id}`
export const workTaskRoute = (id: number): string => `/api/work/${id}/task`

// the words a failed answer is shown with
export const failText = (answer: { status: number, error: string | null }): string =>
  answer.error ?? (answer.status === 0 ? 'Pit View did not answer' : `HTTP ${answer.status}`)

const send = <T>(token: string, method: string, url: string, body?: unknown): Promise<Answer<T>> => call<T>(url, {
  method,
  cache: 'no-store',
  headers: { [tokenHeader]: token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

export const readWorkList = (): Promise<Answer<WorkList>> => getJson<WorkList>(workRoute)
export const readWorkItem = (id: number): Promise<Answer<WorkItemDetail>> => getJson<WorkItemDetail>(workItemRoute(id))
export const readWorkTask = (id: number): Promise<Answer<WorkTask>> => getJson<WorkTask>(workTaskRoute(id))

export const attachPr = (token: string, id: number, number: number): Promise<Answer<LinkView>> =>
  send<LinkView>(token, 'POST', `${workItemRoute(id)}/links`, { kind: 'pr', ref: String(number) })

export const detachLink = (token: string, id: number, linkId: number): Promise<Answer<LinkView>> =>
  send<LinkView>(token, 'DELETE', `${workItemRoute(id)}/links/${linkId}`)

export const checkItem = (token: string, id: number, itemId: number, checked: boolean): Promise<Answer<WorkTask>> =>
  send<WorkTask>(token, 'PATCH', `${workItemRoute(id)}/checklist/${itemId}`, { checked })

// Verify on the Board: closes the item's Dispatch task with a note, the owner's words added when given
export const verifyItem = (token: string, id: number, note: string): Promise<Answer<WorkItemDetail>> =>
  send<WorkItemDetail>(token, 'POST', `${workItemRoute(id)}/verify`, note.trim() === '' ? {} : { note: note.trim() })

// builds of an item (section 13 of DESIGN.md, Builds): what the Start panel shows and its Estimate, the start on the provider and model chosen there (null leaves the model to the rules; trial is for a model no build has finished on yet), the item's builds, the answer to a build's question, and Stop
export const readStart = (id: number): Promise<Answer<StartView>> => getJson<StartView>(`${workItemRoute(id)}/start`)
export const estimateItem = (token: string, id: number): Promise<Answer<StartView>> => send<StartView>(token, 'POST', `${workItemRoute(id)}/estimate`)
export const startBuild = (token: string, id: number, runner: BuildView['runner'], model: string | null = null, trial = false): Promise<Answer<BuildView>> =>
  send<BuildView>(token, 'POST', `${workItemRoute(id)}/start`, { runner, ...(model === null ? {} : { model }), ...(trial ? { trial } : {}) })
export const readBuilds = (id: number): Promise<Answer<{ builds: BuildView[] }>> => getJson<{ builds: BuildView[] }>(`${workItemRoute(id)}/builds`)
export const answerBuild = (token: string, build: number, answer: string): Promise<Answer<BuildView>> =>
  send<BuildView>(token, 'POST', `/api/builds/${build}/answer`, { answer: answer.trim() })
export const stopBuild = (token: string, build: number): Promise<Answer<BuildView>> => send<BuildView>(token, 'POST', `/api/builds/${build}/stop`)

export type NewItemFields = { title: string, ticketKey: string }

// Create work item from a PR: the Dispatch task is made with the title and ticket given, and the PR is then attached by hand unless the new item's ticket already linked it. Answers the new item's id, or why it failed; a task made whose attach failed says both and answers the new item's id as made, so a retry attaches to it rather than making a second task
export const createFromPr = async (token: string, number: number, fields: NewItemFields): Promise<{ ok: true, id: number } | { ok: false, error: string, made: number | null }> => {
  const ticketKey = fields.ticketKey.trim()
  const made = await send<WorkItemDetail>(token, 'POST', workRoute, { title: fields.title.trim(), ...(ticketKey === '' ? {} : { ticketKey }) })
  if (!made.ok) return { ok: false, error: failText(made), made: null }
  const item = made.value
  if (item.prs.some((pr) => pr.number === number)) return { ok: true, id: item.id }
  const linked = await attachPr(token, item.id, number)
  return linked.ok ? { ok: true, id: item.id } : { ok: false, error: `Work item #${item.id} was made, but #${number} could not be attached to it: ${failText(linked)}`, made: item.id }
}
