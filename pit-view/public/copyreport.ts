// public/copyreport.ts
// the report panel's Copy button: a two-square icon that puts the raw Markdown of the document the panel shows on the clipboard, named Copy report, or Copy handoff for a handoff; it lives in the report panel only. The drawer's own content (a question, a prompt, instructions, findings, a command) has the same icon beside it (copyTextButton, below), which copies the text it is given.
// It reads the report from the route Open used (GET /api/reports/<name>, GET /api/stored-reports/<id> for a stored report, or GET /api/handoffs/<id> for a handoff; all read-only) and copies its `raw` field untouched, through the drawer's one clipboard helper (copyText). An unreadable or refused document copies nothing and says why. A fresh read whose text differs from the text the panel loaded copies nothing and says it changed
import { copyText } from './agentcell.ts'
import { h, svg } from './dom.ts'
import { getJson } from './runapi.ts'
import { reportError, reportUrl } from './reportview.ts'
import type { ReportSource } from './reportview.ts'

const squares = (): SVGSVGElement => svg([
  ['rect', { x: '3', y: '3', width: '13', height: '13', rx: '2' }],
  ['rect', { x: '9', y: '9', width: '12', height: '12', rx: '2' }],
], { size: 14 })

const check = (): SVGSVGElement => svg([['path', { d: 'M5 12.5l4.5 4.5L19 7.5' }]], { size: 14, stroke: '2.4' })

// the button's name, its tooltip, and what it says is fixed; `key` is the focus key the drawer's redraws restore focus by
// `loaded` is the text the panel showed when it made the button, so a document opened while a copy is still reading is never compared with it
export const copyReportButton = (name: string, source: ReportSource, key: string, say: (text: string) => void, loaded: string): HTMLButtonElement => {
  const noun = source.kind === 'handoff' ? 'handoff' : 'report'
  const button = h('button', { type: 'button', class: 'button button-small copy-report', 'aria-label': `Copy ${noun}`, title: `Copy ${noun}`, 'data-focus-key': key }, squares())
  let busy = false
  // one revert timer per button: a later success restarts it
  let revert: ReturnType<typeof setTimeout> | undefined
  button.addEventListener('click', () => {
    if (busy) return
    busy = true
    void (async () => {
      try {
        const answer = await getJson<{ raw: string }>(reportUrl(source))
        if (!answer.ok || answer.value === null || typeof answer.value.raw !== 'string') {
          say(`Could not copy: ${reportError(name, answer.status, answer.ok ? null : answer.error, source.kind)}`)
          return
        }
        if (answer.value.raw !== loaded) {
          say(`Could not copy ${name}: it changed since it was shown. Open it again to see the current text.`)
          return
        }
        if (!await copyText(answer.value.raw)) {
          say(`Could not copy ${name}: the browser refused the clipboard.`)
          return
        }
        say(source.kind === 'handoff' ? 'Handoff copied' : 'Report copied')
        button.setAttribute('data-copied', 'true')
        button.replaceChildren(check())
        clearTimeout(revert)
        revert = setTimeout(() => {
          button.removeAttribute('data-copied')
          if (button.isConnected) button.replaceChildren(squares())
        }, 2_000)
      } finally {
        busy = false
      }
    })()
  })
  return button
}

// the copy control beside a piece of the drawer's own content: the same two squares, copying the text it is given exactly, with nothing read from the server. `what` names it ("Copy question", "Question copied"); `value` is a function where the text is repainted in place, so what is copied is what is shown at the click; `key` is the focus key the drawer's redraws restore focus by
export const copyTextButton = (what: string, value: string | (() => string), key: string, say: (text: string) => void): HTMLButtonElement => {
  const button = h('button', { type: 'button', class: 'button button-small copy-report copy-inline', 'aria-label': `Copy ${what}`, title: `Copy ${what}`, 'data-focus-key': key }, squares())
  let revert: ReturnType<typeof setTimeout> | undefined
  button.addEventListener('click', () => {
    const text = typeof value === 'string' ? value : value()
    void (async () => {
      if (!await copyText(text)) {
        say(`Could not copy the ${what}: the browser refused the clipboard.`)
        return
      }
      say(`${what.charAt(0).toUpperCase()}${what.slice(1)} copied`)
      button.setAttribute('data-copied', 'true')
      button.replaceChildren(check())
      clearTimeout(revert)
      revert = setTimeout(() => {
        button.removeAttribute('data-copied')
        if (button.isConnected) button.replaceChildren(squares())
      }, 2_000)
    })()
  })
  return button
}

// a prompt, copied exactly as the drawer or the P3 prompt dialog shows it
export const copyPromptButton = (text: string, key: string, say: (text: string) => void): HTMLButtonElement => copyTextButton('prompt', text, key, say)

// a list as copied: Markdown, one item a line, numbered where the drawer numbers it
export const listText = (items: readonly string[], numbered = false): string => items.map((item, index) => `${numbered ? `${index + 1}.` : '-'} ${item}`).join('\n')
