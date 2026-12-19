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

// the checklist changes of one page: sent one at a time through a Serial, each item busy until its own answer; the answer shown replaces the task only once no change is on its way, and is the newest that worked, so an earlier answer never shows a later change undone. Task reads go through read(), sharing a generation with change(), so a read started before or during a checklist change, or superseded by a newer read, never replaces a newer task when its stale answer arrives
export type ChecklistChanges = {
  busy: ReadonlySet<number>
  change: (itemId: number, checked: boolean) => Promise<void>
  read: <R>(load: () => Promise<R>, apply: (answer: R) => void) => Promise<boolean>
}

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
  let generation = 0
  const change = async (itemId: number, checked: boolean): Promise<void> => {
    generation += 1
    busy.add(itemId)
    drawn()
    const answer = await queue(() => send(itemId, checked))
    busy.delete(itemId)
    if (answer.ok) newest = answer.value
    else fail(answer.error)
    if (busy.size === 0 && newest !== null) {
      generation += 1
      show(newest)
      newest = null
    }
    drawn()
  }
  const read = async <R>(load: () => Promise<R>, apply: (answer: R) => void): Promise<boolean> => {
    if (busy.size > 0) return false
    generation += 1
    const started = generation
    const answer = await load()
    if (started !== generation || busy.size > 0) return false
    apply(answer)
    return true
  }
  return { busy, change, read }
}
