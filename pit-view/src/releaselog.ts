// src/releaselog.ts
// the one helper behind the committed release log (pit-view/release-log.json): the reader the
// header's version label and the release notes page use, and the writer `pnpm release:entry` uses
// to add or replace a branch's entry before its last commit. All live here so the label, the
// writer and the page agree on one shape. Pure apart from the readers, which take the file's path:
// no git, no network and no clock of its own, so the tests drive it with plain values
import { readFile } from 'node:fs/promises'

// where the log lives, relative to the repository root, and its name inside pit-view/
export const releaseLogName = 'release-log.json'
export const releaseLogPath = `pit-view/${releaseLogName}`

// the file's own header, rewritten on every write so it never drifts from what the writer does
export const releaseLogHeader = "Pit View's release log, newest entry first; the header's version label reads the top entry, and the release notes page (/release-notes.html) shows every entry. Do not edit it by hand: before a branch's last commit, run `pnpm release:entry --task <id>` in pit-view/, naming each Dispatch task the branch lands, which adds one entry for the branch at the top (or replaces the branch's entry on a re-run, keeping its key). An entry lists the tasks it brings: those named with --task, and every finished work or bug task of the Dispatch project Pit View that no entry lists yet and that was finished on or after the oldest entry's day, each with its day and a one-sentence summary; a branch that brings none adds no entry and takes no version number. An entry's key is an autonumber surrogate, one more than the largest key on master; its version is the date the entry was written, in Eastern time, with (2), (3) and so on for a second or later entry that day; its branch names the branch that wrote it, so no two branches ever write the same entry. Two branches in flight on the same day both take the same key and day number from master's copy, and since their branches differ, the second to merge conflicts at the top of this file: merge master into that branch and run `pnpm release:entry` again, which rebuilds the file from master's copy and renumbers the branch's entry above it, carrying its task list over from the branch's last commit and dropping any task master now lists. `pnpm release:entry --check` fails whenever this file is not what the writer would write from the tasks it already lists, so a stale entry is caught before landing; it never reads the board, so it cannot tell that a task is missing."

// one task a release brings, as the release notes page shows it: the Dispatch task's id and title,
// the Eastern day it was finished (or, for a task the branch lands, the day the entry was written),
// and, when one could be read, a one-sentence summary of what changed
export type ReleaseTask = {
  id: number
  title: string
  date: string
  summary?: string
}

export type ReleaseEntry = {
  // autonumber surrogate: never shown, never reused, one more than the largest key before it
  key: number
  // the label's text, `v 2026 Dec 15` or `v 2026 Dec 15 (2)`
  version: string
  // the Eastern calendar day the entry was written, YYYY-MM-DD; the same-day count reads it
  date: string
  // the branch that wrote the entry. It keeps two branches written from the same master on the
  // same day from writing identical entries, which git would merge silently into one; with it
  // their entries differ, so the second to land conflicts and is renumbered
  branch: string
  tasks: ReleaseTask[]
}

export type ReleaseLog = { entries: ReleaseEntry[] }

export class ReleaseLogError extends Error {
  override name = 'ReleaseLogError'
}

// English three-letter months on purpose, not a locale's: the version is one string everywhere it is read
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const datePattern = /^(\d{4})-(\d{2})-(\d{2})$/

const dateParts = (date: string): { year: number, month: number, day: number } => {
  const match = datePattern.exec(date)
  const year = Number(match?.[1])
  const month = Number(match?.[2])
  const day = Number(match?.[3])
  // a round trip through the calendar refuses a day a month does not have, such as Feb 31
  const real = new Date(Date.UTC(year, month - 1, day))
  if (match === null || real.getUTCFullYear() !== year || real.getUTCMonth() !== month - 1 || real.getUTCDate() !== day) {
    throw new ReleaseLogError(`not a calendar date: ${JSON.stringify(date)}`)
  }
  return { year, month, day }
}

// `v 2026 Dec 15` for the first entry of a day, `v 2026 Dec 15 (2)` for the second, and so on
export const formatVersion = (date: string, number: number): string => {
  const { year, month, day } = dateParts(date)
  return `v ${year} ${months[month - 1]} ${day}${number > 1 ? ` (${number})` : ''}`
}

// the day in Eastern time at an instant, whatever zone the machine running the writer is set to
export const easternDate = (nowMs: number): string => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(nowMs)
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const parseTask = (value: unknown, where: string): ReleaseTask => {
  if (!isRecord(value)) throw new ReleaseLogError(`${where} is not an object`)
  const { id, title, date, summary } = value
  const extra = Object.keys(value).find((key) => !['id', 'title', 'date', 'summary'].includes(key))
  if (extra !== undefined) throw new ReleaseLogError(`${where} has an unknown field ${JSON.stringify(extra)}`)
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) throw new ReleaseLogError(`${where} has no whole-number id`)
  if (typeof title !== 'string' || title.trim() === '') throw new ReleaseLogError(`${where} has no title`)
  if (typeof date !== 'string') throw new ReleaseLogError(`${where} has no date`)
  dateParts(date)
  if (summary !== undefined && (typeof summary !== 'string' || summary.trim() === '')) throw new ReleaseLogError(`${where} has an empty summary`)
  return { id, title, date, ...(summary === undefined ? {} : { summary }) }
}

// the whole file, checked: a malformed log is refused rather than half read, so the writer never
// builds on a broken copy and a test catches a bad commit before it ships
export const parseReleaseLog = (raw: unknown): ReleaseLog => {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) throw new ReleaseLogError('the release log has no entries list')
  const entries = raw.entries.map((value: unknown, index: number): ReleaseEntry => {
    const where = `release log entry ${index + 1}`
    if (!isRecord(value)) throw new ReleaseLogError(`${where} is not an object`)
    const { key, version, date, branch, tasks } = value
    if (typeof key !== 'number' || !Number.isInteger(key) || key < 1) throw new ReleaseLogError(`${where} has no whole-number key`)
    if (typeof date !== 'string') throw new ReleaseLogError(`${where} has no date`)
    dateParts(date)
    // the day's first version, then nothing or a day number from (2) up
    const first = formatVersion(date, 1)
    const suffix = typeof version === 'string' && version.startsWith(first) ? version.slice(first.length) : null
    if (typeof version !== 'string' || suffix === null || !/^(?: \((?:[2-9]|[1-9]\d+)\))?$/.test(suffix)) {
      throw new ReleaseLogError(`${where} has a version that does not match its date`)
    }
    if (typeof branch !== 'string' || branch.trim() === '') throw new ReleaseLogError(`${where} has no branch`)
    if (!Array.isArray(tasks)) throw new ReleaseLogError(`${where} has no task list`)
    const parsed = tasks.map((task: unknown, at: number) => parseTask(task, `${where}, task ${at + 1}`))
    const twice = parsed.find((task, at) => parsed.findIndex((other) => other.id === task.id) !== at)
    if (twice !== undefined) throw new ReleaseLogError(`${where} lists task ${twice.id} twice`)
    return { key, version, date, branch, tasks: parsed }
  })
  entries.forEach((entry, index) => {
    const below = entries[index + 1]
    if (below !== undefined && below.key >= entry.key) throw new ReleaseLogError(`release log keys must fall from the top down; key ${entry.key} sits above key ${below.key}`)
  })
  return { entries }
}

// the running release: the top entry, or null for an empty log
export const currentRelease = (log: ReleaseLog): ReleaseEntry | null => log.entries[0] ?? null

// the label's reader. It never throws: a log that cannot be read leaves the label off rather than
// taking the page down with it
export const currentVersion = (raw: unknown): string | null => {
  try {
    return currentRelease(parseReleaseLog(raw))?.version ?? null
  } catch {
    return null
  }
}

// the file at a path, whole: the log, or null with the reason it could not be read. The release
// notes page reads it at each request, so it shows the file as it is now
export const readReleaseLog = async (file: string): Promise<{ log: ReleaseLog | null, problem: string | null }> => {
  try {
    return { log: parseReleaseLog(JSON.parse(await readFile(file, 'utf8'))), problem: null }
  } catch (error) {
    return { log: null, problem: error instanceof Error ? error.message : String(error) }
  }
}

// the file at a path, read for the label once a start: the running release (its key and version),
// or null with the reason it could not be read
export const readRunningRelease = async (file: string): Promise<{ release: { key: number, version: string } | null, problem: string | null }> => {
  const { log, problem } = await readReleaseLog(file)
  if (log === null) return { release: null, problem }
  const top = currentRelease(log)
  return top === null ? { release: null, problem: 'the release log has no entries' } : { release: { key: top.key, version: top.version }, problem: null }
}

// the label's text alone, as readRunningRelease reads it
export const readReleaseVersion = async (file: string): Promise<{ version: string | null, problem: string | null }> => {
  const { release, problem } = await readRunningRelease(file)
  return { version: release?.version ?? null, problem }
}

// every task id the log already lists, in any entry
export const listedTaskIds = (log: ReleaseLog): Set<number> => new Set(log.entries.flatMap((entry) => entry.tasks.map((task) => task.id)))

// the day before which a finished task predates the release log and is never listed: the oldest
// entry's day, or, for a log with none yet, the day of the entry being written
export const releaseFloor = (log: ReleaseLog, date: string): string => log.entries.at(-1)?.date ?? date

export const serializeReleaseLog = (log: ReleaseLog): string => `${JSON.stringify({ '//': releaseLogHeader, entries: log.entries }, null, 2)}\n`

const same = (a: ReleaseEntry, b: ReleaseEntry): boolean => JSON.stringify(a) === JSON.stringify(b)

// one release is one key written by one branch; two branches that took the same key from the same
// master are two releases, and an entry whose task list changed is still the same release
const sameRelease = (a: ReleaseEntry, b: ReleaseEntry): boolean => a.key === b.key && a.branch === b.branch

// entry is null when the branch brings no task, so it adds no entry and takes no version number
export type BranchEntryResult = { log: ReleaseLog, entry: ReleaseEntry | null, replaced: ReleaseEntry | null }

// newest day first, then the higher id, so the page lists an entry's tasks the way it lists entries
export const sortTasks = (tasks: readonly ReleaseTask[]): ReleaseTask[] =>
  [...tasks].sort((a, b) => a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1)

// the writer. `base` is master's copy of the log and `current` is the branch's copy (its last
// commit's after a conflicted merge, null when there is none). An entry is matched to master's by
// its key and branch, not its contents: one master also holds is a released one, and the branch's
// own entry is the one master does not hold; there is at most one, and it must be this branch's.
// A released entry the branch has changed is refused rather than quietly put back, so an edit is
// never lost and its tasks are never taken for this branch's release. `ancestor` is the log at the
// merge base, which tells the branch's own edits from master's: an entry still as it was there
// was changed on master, if at all, and master's copy is taken. Without one, master's copy stands
// in, which is right only when master has not moved since the branch left it; the command always
// passes one. The result is always master's entries with one entry for `branch` on top, keyed one
// above master's largest key and numbered one above master's count for `date`. A re-run against
// the same master therefore keeps the entry's key, and a re-run after master moved renumbers it.
// `tasks` is the entry's task list as the command read it from the board; without one, the
// branch's entry keeps its own. Either way a task master already lists is dropped, and a branch
// left with no task gets no entry: the result is then master's entries alone
export const writeBranchEntry = ({ base, current, date, branch, ancestor = base, tasks }: { base: ReleaseLog, current: ReleaseLog | null, date: string, branch: string, ancestor?: ReleaseLog, tasks?: readonly ReleaseTask[] }): BranchEntryResult => {
  if (branch.trim() === '') throw new ReleaseLogError('a release entry needs the name of the branch writing it')
  const entries = current?.entries ?? []
  // every entry the branch held at the merge base must still be there, as it was there or as master
  // now has it, and every entry released on master since must be as master has it; anything else
  // is the branch rewriting a release, whether its tasks, its branch or the whole entry, and is
  // refused. A missing file removes every entry the merge base held; with none there, it is a
  // fresh start
  const touched = [
    ...ancestor.entries.filter((before) => {
      const now = entries.find((entry) => sameRelease(entry, before))
      const theirs = base.entries.find((entry) => sameRelease(entry, before))
      return now === undefined || !(same(now, before) || (theirs !== undefined && same(now, theirs)))
    }),
    ...entries.filter((entry) => {
      const theirs = base.entries.find((other) => sameRelease(entry, other))
      return theirs !== undefined && !ancestor.entries.some((before) => sameRelease(entry, before)) && !same(entry, theirs)
    }),
  ]
  if (touched.length > 0) {
    throw new ReleaseLogError(`this branch changed or removed released ${touched.length === 1 ? 'entry' : 'entries'} (key ${touched.map((e) => e.key).join(', ')}); the writer only writes this branch's own entry. Put master's copy back in ${releaseLogPath}, or land that change on its own first`)
  }
  // the branch's own entry: one whose key was not yet released where the branch left master, and
  // not one that landed on master since (merged in, with its own key and branch)
  const released = new Set(ancestor.entries.map((e) => e.key))
  const ours = entries.filter((entry) => !released.has(entry.key) && !base.entries.some((theirs) => sameRelease(entry, theirs)))
  if (ours.length > 1) {
    throw new ReleaseLogError(`this branch's release log has ${ours.length} entries that master's does not (keys ${ours.map((e) => e.key).join(', ')}); a branch adds one. Take master's copy of ${releaseLogPath} and run the writer again`)
  }
  const replaced = ours[0] ?? null
  if (replaced !== null && replaced.branch !== branch) {
    throw new ReleaseLogError(`the release log's unlanded entry (key ${replaced.key}) was written by ${replaced.branch}, not ${branch}; land that branch first, or take master's copy of ${releaseLogPath} and run the writer again`)
  }
  const key = Math.max(0, ...base.entries.map((e) => e.key)) + 1
  const number = base.entries.filter((e) => e.date === date).length + 1
  const listed = listedTaskIds(base)
  const own = sortTasks((tasks ?? replaced?.tasks ?? []).filter((task) => !listed.has(task.id)))
  if (own.length === 0) return { log: { entries: [...base.entries] }, entry: null, replaced }
  const entry: ReleaseEntry = { key, version: formatVersion(date, number), date, branch, tasks: own }
  return { log: { entries: [entry, ...base.entries] }, entry, replaced }
}
