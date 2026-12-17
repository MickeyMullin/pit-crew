// test/sessionfiles.test.ts
// the session-file lookup a re-review reads before it resumes (section 8 of DESIGN.md, Launching runs, Resuming a re-review's session), against invented session files in a throwaway home
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { claudeProjectName, sessionFiles } from '../src/sessionfiles.ts'
import { tempDir } from './helpers.ts'

const run = (sessionId: string | null, cwd = '~/agents/worktrees/run-41') => ({ id: 41, sessionId, cwd })

test('a Claude session is found in the folder named for its working directory, or in any project folder that holds its id, and its size is the file\'s', async () => {
  const { dir: home, cleanup } = await tempDir()
  try {
    assert.equal(claudeProjectName('/Users/someone/agents/worktrees/run_41.x'), '-Users-someone-agents-worktrees-run-41-x')
    const own = join(home, '.claude', 'projects', claudeProjectName(join(home, 'agents', 'worktrees', 'run-41')))
    await mkdir(own, { recursive: true })
    await writeFile(join(own, 'aaaa-1.jsonl'), 'x'.repeat(1234))
    const lookup = sessionFiles(home, () => 'pitview')
    assert.deepEqual(await lookup('claude', run('aaaa-1')), { path: join(own, 'aaaa-1.jsonl'), bytes: 1234 })
    // a run whose folder resolved through a link is found under the resolved name
    const elsewhere = join(home, '.claude', 'projects', '-private-elsewhere')
    await mkdir(elsewhere, { recursive: true })
    await writeFile(join(elsewhere, 'bbbb-2.jsonl'), 'y'.repeat(10))
    assert.deepEqual(await lookup('claude', run('bbbb-2')), { path: join(elsewhere, 'bbbb-2.jsonl'), bytes: 10 })
    assert.equal(await lookup('claude', run('missing')), null)
    assert.equal(await lookup('claude', run(null)), null)
    assert.equal(await lookup('claude', run('../escape')), null)
  } finally {
    await cleanup()
  }
})

test('a Codex session is found among the dated rollouts by the id its name ends with, and its size counts every rollout of it', async () => {
  const { dir: home, cleanup } = await tempDir()
  try {
    const day = join(home, '.codex', 'sessions', '2026', '10', '20')
    const later = join(home, '.codex', 'sessions', '2026', '10', '21')
    await mkdir(day, { recursive: true })
    await mkdir(later, { recursive: true })
    await writeFile(join(day, 'rollout-2026-10-20T10-00-00-thread-77.jsonl'), 'a'.repeat(300))
    await writeFile(join(later, 'rollout-2026-10-21T09-00-00-thread-77.jsonl'), 'b'.repeat(200))
    await writeFile(join(day, 'rollout-2026-10-20T11-00-00-thread-78.jsonl'), 'c'.repeat(5))
    const lookup = sessionFiles(home, () => 'pitview')
    assert.deepEqual(await lookup('codex', run('thread-77')), { path: join(later, 'rollout-2026-10-21T09-00-00-thread-77.jsonl'), bytes: 500 })
    assert.equal(await lookup('codex', run('thread-7')), null)
    // agy is never looked for
    assert.equal(await lookup('agy', run('thread-77')), null)
  } finally {
    await cleanup()
  }
})

test('a Hermes session is found when its profile\'s state.db lists it, and its size is the bytes its messages hold', async () => {
  const { dir: home, cleanup } = await tempDir()
  try {
    const profile = join(home, '.hermes', 'profiles', 'reviews')
    await mkdir(profile, { recursive: true })
    const db = new DatabaseSync(join(profile, 'state.db'))
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, model TEXT)')
    db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT REFERENCES sessions(id), role TEXT, content TEXT, tool_calls TEXT, reasoning TEXT)')
    db.prepare('INSERT INTO sessions (id) VALUES (?), (?)').run('hermes-1', 'hermes-2')
    db.prepare('INSERT INTO messages (session_id, role, content, tool_calls, reasoning) VALUES (?, ?, ?, ?, ?)').run('hermes-1', 'user', 'abcd', null, 'éé')
    db.prepare('INSERT INTO messages (session_id, role, content, tool_calls, reasoning) VALUES (?, ?, ?, ?, ?)').run('hermes-1', 'assistant', '12345', '[]', null)
    db.prepare('INSERT INTO messages (session_id, role, content) VALUES (?, ?, ?)').run('hermes-2', 'user', 'zz')
    db.close()
    const lookup = sessionFiles(home, () => 'reviews')
    // four bytes, two two-byte characters, five bytes, and two
    assert.deepEqual(await lookup('hermes', run('hermes-1')), { path: join(profile, 'state.db'), bytes: 4 + 4 + 5 + 2 })
    assert.equal(await lookup('hermes', run('hermes-9')), null)
    assert.equal(await sessionFiles(home, () => 'other')('hermes', run('hermes-1')), null)
  } finally {
    await cleanup()
  }
})
