// public/workroute.ts
// what the work page shows and reads, kept apart from public/workpage.ts so it can be tested without the page: the route its address names, and what each reload reads (section 13 of DESIGN.md, The pages)

// what the address names: the list, one item, or nothing this page shows
export type WorkRoute = { kind: 'list' } | { kind: 'item', id: number } | { kind: 'unknown' }

export const routeOf = (pathname: string): WorkRoute => {
  const path = pathname.replace(/\/+$/, '')
  if (path === '/work' || path === '/work.html') return { kind: 'list' }
  const match = /^\/work\/(\d{1,9})$/.exec(path)
  return match === null || Number(match[1]) < 1 ? { kind: 'unknown' } : { kind: 'item', id: Number(match[1]) }
}

// what a reload reads: the list always, and on an item's page the item; the timer's reload reads the item's Dispatch task too, so a change made in Dispatch shows and a failed read recovers, except while a checklist change is on its way, whose own answer brings the task
export const refreshReads = (route: WorkRoute, { periodic, checking }: { periodic: boolean, checking: number }): ('list' | 'item' | 'task')[] => {
  if (route.kind !== 'item') return ['list']
  return periodic && checking === 0 ? ['list', 'item', 'task'] : ['list', 'item']
}
