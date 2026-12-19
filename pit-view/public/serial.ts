// public/serial.ts
// one request at a time, in the order asked: each run starts once the one before it has ended, whether that one worked or not, so answers arrive in the order the changes were made (the work item page's checklist, section 13 of DESIGN.md, The pages)
export type Serial = <T>(run: () => Promise<T>) => Promise<T>

export const createSerial = (): Serial => {
  let last: Promise<unknown> = Promise.resolve()
  return <T>(run: () => Promise<T>): Promise<T> => {
    const next = last.then(run, run)
    last = next.catch(() => undefined)
    return next
  }
}

// the checklist changes of one page: sent one at a time through a Serial, each item busy until its own answer; the answer shown replaces the task only once no change is on its way, and is the newest that worked, so an earlier answer never shows a later change undone
export type ChecklistChanges = { busy: ReadonlySet<number>, change: (itemId: number, checked: boolean) => Promise<void> }

export const createChecklistChanges = <T>({ send, show, fail, drawn }: {
  send: (itemId: number, checked: boolean) => Promise<{ ok: true, value: T } | { ok: false, error: string }>
  // every change has ended and at least one worked: the newest answer that did
  show: (value: T) => void
  fail: (error: string) => void
  // after each start and each end, so the busy items redraw
  drawn: () => void
}): ChecklistChanges => {
  const queue = createSerial()
  const busy = new Set<number>()
  let newest: T | null = null
  const change = async (itemId: number, checked: boolean): Promise<void> => {
    busy.add(itemId)
    drawn()
    const answer = await queue(() => send(itemId, checked))
    busy.delete(itemId)
    if (answer.ok) newest = answer.value
    else fail(answer.error)
    if (busy.size === 0 && newest !== null) {
      show(newest)
      newest = null
    }
    drawn()
  }
  return { busy, change }
}
