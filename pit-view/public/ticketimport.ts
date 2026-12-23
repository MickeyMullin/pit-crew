// public/ticketimport.ts
// Import CSV on the Tickets tab (section 16 of DESIGN.md, The CSV import): the button, the file picker behind it, a file dropped anywhere on the page, and the viewer's name as an export has it. A file is sent as it is and read by the server alone; what the import did, or why it did not happen, is shown beside the button and said in the live region
import type { ImportResult } from '../src/ticketimport.ts'
import { tokenHeader } from './agent.ts'
import { h } from './dom.ts'
import { call } from './runapi.ts'
import { failText } from './workapi.ts'

export const importRoute = '/api/tickets/import'
export const viewerRoute = '/api/tickets/viewer'
// the server's own limit (src/ticketimport.ts), told here before a file is sent
export const maxImportBytes = 16 * 1024 * 1024

// one outcome is shown at a time, until the next import or choice: note for what was done, error for why it was not
export type ImportState = { busy: boolean, note: string, error: string }
export const idleImport = (): ImportState => ({ busy: false, note: '', error: '' })

const count = (number: number, one: string, many: string): string => `${number} ${number === 1 ? one : many}`

export const importedText = (result: ImportResult): string => {
  const parts = [
    ...result.added > 0 ? [`${result.added} new`] : [],
    ...result.updated > 0 ? [`${result.updated} updated`] : [],
    ...result.kept > 0 ? [`${result.kept} kept because nothing shows the export to be newer`] : [],
  ]
  const did = parts.length < 3 ? parts.join(' and ') : `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1) ?? ''}`
  return [
    `Imported ${count(result.tickets, 'ticket', 'tickets')}: ${did}.`,
    ...result.missing > 0 ? [`${count(result.missing, 'ticket of an earlier import is', 'tickets of earlier imports are')} not in this one, and ${result.missing === 1 ? 'is' : 'are'} marked.`] : [],
    ...result.undated > 0 ? [`${count(result.undated, 'ticket has', 'tickets have')} an Updated time that could not be read.`] : [],
  ].join(' ')
}

// the button, and beside it what the last import did or why it did not happen
export const importBar = (state: ImportState): HTMLElement => h('div', { class: 'tickets-import' },
  h('button', { type: 'button', class: 'button button-small', 'data-tickets-import': '', 'data-focus-key': 'tickets-import', disabled: state.busy, title: 'Import a CSV exported from Jira, or drop the file anywhere on this page' }, state.busy ? 'Importing…' : 'Import CSV'),
  state.note === '' ? null : h('p', { class: 'muted', 'data-import-note': '' }, state.note),
  state.error === '' ? null : h('p', { class: 'field-error', role: 'alert', 'data-import-error': '' }, state.error))

// why these files cannot be sent, or null when they are one CSV within the limit
const refusalOf = (files: readonly File[]): string | null => {
  const [file] = files
  if (file === undefined || files.length > 1) return 'Import one file at a time.'
  if (!/\.csv$/i.test(file.name)) return `${file.name} is not a CSV file. Export the tickets from Jira as CSV.`
  if (file.size > maxImportBytes) return `${file.name} is larger than ${maxImportBytes / 1024 / 1024} MB, the most an import takes.`
  return null
}

export type TicketImportDeps = { state: ImportState, token: string, input: HTMLInputElement, draw: () => void, reload: () => Promise<void>, say: (text: string) => void }
export type TicketImport = { open: () => void, chooseViewer: (name: string) => Promise<void> }

// wires the file picker and the drop to the page, and answers what the button and the name's list do
export const mountTicketImport = ({ state, token, input, draw, reload, say }: TicketImportDeps): TicketImport => {
  const end = async (outcome: { note: string } | { error: string }): Promise<void> => {
    state.busy = false
    state.note = 'note' in outcome ? outcome.note : ''
    state.error = 'error' in outcome ? outcome.error : ''
    say(`${state.note}${state.error}`)
    draw()
    await reload()
  }
  const take = async (files: readonly File[]): Promise<void> => {
    if (state.busy || files.length === 0) return
    const refusal = refusalOf(files)
    if (refusal !== null) {
      state.note = ''
      state.error = refusal
      say(refusal)
      return draw()
    }
    Object.assign(state, { busy: true, note: '', error: '' })
    draw()
    const answer = await call<ImportResult>(importRoute, { method: 'POST', cache: 'no-store', headers: { [tokenHeader]: token, 'content-type': 'text/csv' }, body: files[0] as File })
    if (answer.ok) return end({ note: importedText(answer.value) })
    // with no answer nothing says whether the import was made, and the line above says when the last one was
    return end({ error: answer.status === 0 ? 'Pit View did not answer, so the import may or may not have been made. Check when the last one was before trying again.' : `Nothing was imported: ${failText(answer)}` })
  }
  input.addEventListener('change', () => {
    const files = [...input.files ?? []]
    // cleared, so choosing the same file again is a change
    input.value = ''
    void take(files)
  })
  const { body } = document
  const mark = (on: boolean): void => {
    if (on) body.setAttribute('data-drop', '')
    else body.removeAttribute('data-drop')
  }
  // a drag that carries files, and not text or a link, which stay the browser's
  const carriesFiles = (event: DragEvent): boolean => event.dataTransfer !== null && [...event.dataTransfer.types].includes('Files')
  document.addEventListener('dragover', (event) => {
    if (!carriesFiles(event)) return
    // without this the browser opens a dropped file in place of the page
    event.preventDefault()
    mark(true)
  })
  document.addEventListener('dragleave', (event) => {
    // leaving one element for another inside the page names the other; leaving the window names none
    if (event.relatedTarget === null) mark(false)
  })
  document.addEventListener('drop', (event) => {
    mark(false)
    if (!carriesFiles(event)) return
    event.preventDefault()
    void take([...event.dataTransfer?.files ?? []])
  })
  return {
    open: () => input.click(),
    chooseViewer: async (name) => {
      const answer = await call<{ name: string | null }>(viewerRoute, { method: 'POST', cache: 'no-store', headers: { [tokenHeader]: token, 'content-type': 'application/json' }, body: JSON.stringify({ name: name === '' ? null : name }) })
      state.note = ''
      state.error = answer.ok ? '' : `Your name was not saved: ${failText(answer)}`
      say(answer.ok ? (name === '' ? 'No name is chosen.' : `Tickets assigned to ${name} are yours.`) : state.error)
      await reload()
    },
  }
}
