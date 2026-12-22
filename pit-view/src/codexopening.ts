// src/codexopening.ts
// what a Codex session was opened for, read from the start of its rollout (section 14 of DESIGN.md, The context rule): the context rule continues a session that worked on the PR, never one Codex opened for a sub-agent of its own, nor one opened with a review, which did no work on the branch
import { open } from 'node:fs/promises'

// a rollout's first user message follows Codex's own instructions, some 125 KB in at most as measured, so this holds it with room
const openingBytes = 1 << 20

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.map((part) => isObject(part) && typeof part.text === 'string' ? part.text : '').join('\n') : ''

// why the session that opens with these lines is not one to continue, or null
export const codexOpeningProblem = (lines: string): string | null => {
  for (const line of lines.split('\n')) {
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObject(record) || !isObject(record.payload)) continue
    const { payload } = record
    if (record.type === 'session_meta' && isObject(payload.source) && 'subagent' in payload.source) return 'Codex opened it for a sub-agent of another session'
    if (record.type !== 'response_item' || payload.type !== 'message' || payload.role !== 'user') continue
    const command = /^\s*[$/]((?:review|relevancy)-[a-z-]+)/.exec(textOf(payload.content))?.[1]
    if (command !== undefined) return `it was opened with ${command}, which did no work on the branch`
  }
  return null
}

// the same, of the rollout at a path; a file that cannot be read is no reason, since the checks of the file itself come first
export const readCodexOpening = async (path: string): Promise<string | null> => {
  const file = await open(path, 'r').catch(() => null)
  if (file === null) return null
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(openingBytes), 0, openingBytes, 0)
    return codexOpeningProblem(buffer.subarray(0, bytesRead).toString('utf8'))
  } catch {
    return null
  } finally {
    await file.close().catch(() => {})
  }
}
