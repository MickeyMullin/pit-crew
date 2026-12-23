// src/sheetowner.ts
// which sheet a sow line belongs to (section 16 of DESIGN.md, The statement of work), read from the stored batches: a sheet's batch keys each row by its source id and a slash, so the first such batch that named a line took it for its sheet, whatever key the line still holds and whatever batch touched it last. Read by pnpm intake:sheet before it sends and by the intake as it imports, so both hold to one rule. Nothing here writes
import type { DatabaseSync } from 'node:sqlite'

// a stored sow batch as the owners are read from it: its source id and the line each of its item keys named, oldest batch first
export type NamedBatch = { sourceId: string, named: readonly (readonly [string, number])[] }

export type SheetOwners = {
  // the line a sheet's row key last named for the sheet that owns it, followed through merges, or undefined
  lineOf: (key: string) => number | undefined
  // the sheets a line belongs to: none while no sheet has taken it, and more than one only when a merge joined their lines
  ownersOf: (number: number) => ReadonlySet<string>
  // whether a source may update a line by its number: the line is no sheet's yet, or is that source's
  mayUpdate: (sourceId: string, number: number) => boolean
  // the sheet that took the line a bare key first named, from before any merge handed the key on, or undefined
  keyOwner: (key: string, number: number) => string | undefined
}

const none: ReadonlySet<string> = new Set()

export const sheetOwners = (batches: readonly NamedBatch[], mergedInto: ReadonlyMap<number, number>): SheetOwners => {
  // the sheet that first took each line, before merges are followed
  const taken = new Map<number, string>()
  const firstLine = new Map<string, number>()
  const firstKey = new Map<number, string>()
  const rows = new Map<string, number>()
  for (const { sourceId, named } of batches) {
    for (const [key, number] of named) {
      if (!firstLine.has(key)) firstLine.set(key, number)
      if (!firstKey.has(number)) firstKey.set(number, key)
      if (!key.startsWith(`${sourceId}/`)) continue
      // sow/ is also how a batch made by hand keyed its rows, so a source named sow does not take a line by the key it was made under
      if (sourceId === 'sow' && firstKey.get(number) === key) continue
      if (!taken.has(number)) taken.set(number, sourceId)
      // a line two sheets came to share before ownership was kept is its first sheet's alone
      if (taken.get(number) === sourceId) rows.set(key, number)
    }
  }
  const follow = (number: number): number => {
    const seen = new Set<number>()
    let at = number
    for (let next = mergedInto.get(at); next !== undefined && !seen.has(at); next = mergedInto.get(at)) {
      seen.add(at)
      at = next
    }
    return at
  }
  const owners = new Map<number, Set<string>>()
  for (const [number, sourceId] of taken) {
    const line = follow(number)
    owners.set(line, (owners.get(line) ?? new Set()).add(sourceId))
  }
  const ownersOf = (number: number): ReadonlySet<string> => owners.get(number) ?? none
  return {
    lineOf: (key) => {
      const number = rows.get(key)
      return number === undefined ? undefined : follow(number)
    },
    ownersOf,
    mayUpdate: (sourceId, number) => ownersOf(number).size === 0 || ownersOf(number).has(sourceId),
    keyOwner: (key, number) => taken.get(firstLine.get(key) ?? number),
  }
}

// the owners as the work store has them now. A batch being imported has no result yet and is left out
export const readSheetOwners = (db: DatabaseSync): SheetOwners => {
  const batches = db.prepare("SELECT source_id, result FROM intake_batches WHERE source_kind = 'sow' AND result IS NOT NULL ORDER BY id").all().map((row): NamedBatch => {
    const { numbers } = JSON.parse(String(row.result)) as { numbers?: Record<string, number> }
    return { sourceId: String(row.source_id), named: Object.entries(numbers ?? {}) }
  })
  const merged = db.prepare("SELECT number, merged_into FROM register WHERE source_kind = 'sow' AND merged_into IS NOT NULL").all()
  return sheetOwners(batches, new Map(merged.map((row) => [Number(row.number), Number(row.merged_into)])))
}
