// test/fake-clipboard.ts
// the browser's clipboard for the fake document in test/fake-dom.ts: what was written, and a switch that refuses it; and the check mark's two-second timer, held until a test runs it
export type Clipboard = { written: string[], refuse: boolean }

// the clipboard is the browser's: navigator.clipboard.writeText, then the textarea and execCommand where it is refused
export const installClipboard = (clipboard: Clipboard, document: { execCommand?: (command: string) => boolean }): () => void => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: (text: string) => clipboard.refuse ? Promise.reject(new Error('refused')) : Promise.resolve(void clipboard.written.push(text)) } },
  })
  document.execCommand = (command: string) => command === 'copy' && !clipboard.refuse
  return () => {
    if (before === undefined) delete (globalThis as Record<string, unknown>).navigator
    else Object.defineProperty(globalThis, 'navigator', before)
  }
}

// setTimeout is recorded and never fires on its own, so the two-second revert runs only when a test runs it and nothing outlives the fake page
export type Timer = { run: () => void, ms: number, cleared: boolean }

export const recordTimers = (): { timers: Timer[], restore: () => void } => {
  const timers: Timer[] = []
  const before = globalThis.setTimeout
  const beforeClear = globalThis.clearTimeout
  // a cleared timer never fires: running it does nothing, as the real one would not have
  globalThis.setTimeout = ((run: () => void, ms: number) => {
    const timer: Timer = { run: () => { if (!timer.cleared) run() }, ms, cleared: false }
    timers.push(timer)
    return timers.length
  }) as unknown as typeof setTimeout
  globalThis.clearTimeout = ((id: number) => { const timer = timers[id - 1]; if (timer !== undefined) timer.cleared = true }) as unknown as typeof clearTimeout
  return { timers, restore: () => { globalThis.setTimeout = before; globalThis.clearTimeout = beforeClear } }
}
