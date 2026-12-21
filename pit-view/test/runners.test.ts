// test/runners.test.ts
// whether Claude Code, Codex, and agy can run (src/runners.ts): installed means a command of that name on the runs' PATH, and Claude Code and Codex must also be signed in as their own status commands say; an answer that cannot be read is not taken as signed out. The probe is faked, except for the last test, which runs small fake executables from a temp folder
import assert from 'node:assert/strict'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { claudeSignIn, codexSignIn, readRunnerAvailability, systemRunnerProbe } from '../src/runners.ts'
import type { RunnerProbe, StatusAnswer } from '../src/runners.ts'
import { tempDir } from './helpers.ts'

const probe = (installed: readonly string[], answers: Record<string, StatusAnswer | null>): RunnerProbe => ({
  onPath: async (name) => installed.includes(name),
  run: async (name) => answers[name] ?? null,
})

const signedIn = { claude: { code: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai"}' }, codex: { code: 0, stdout: 'Logged in using ChatGPT\n' } }

test('every runner installed and signed in can run, and none is named', async () => {
  assert.deepEqual(await readRunnerAvailability(probe(['claude', 'codex', 'agy'], signedIn)), {})
})

test('a runner not on the PATH is not installed, whatever else it would say', async () => {
  assert.deepEqual(await readRunnerAvailability(probe([], {})), {
    claude: 'Claude Code is not installed: there is no claude command on the PATH Pit View starts runs with',
    codex: 'Codex is not installed: there is no codex command on the PATH Pit View starts runs with',
    agy: 'Antigravity is not installed: there is no agy command on the PATH Pit View starts runs with',
  })
})

test('Claude Code and Codex signed out say so, and agy is read for its install alone', async () => {
  const out = probe(['claude', 'codex', 'agy'], { claude: { code: 0, stdout: '{"loggedIn":false}' }, codex: { code: 1, stdout: 'Not logged in\n' } })
  assert.deepEqual(await readRunnerAvailability(out), {
    claude: 'Claude Code is not signed in: claude auth status reports no login',
    codex: 'Codex is not signed in: codex login status says "Not logged in"',
  })
})

test('a status command that cannot be run, times out, or answers in a form not known is not taken as signed out', () => {
  assert.equal(claudeSignIn(null), null)
  assert.equal(claudeSignIn({ code: 1, stdout: 'error: unknown command auth' }), null)
  assert.equal(claudeSignIn({ code: 0, stdout: '{}' }), null)
  assert.equal(codexSignIn(null), null)
  assert.equal(codexSignIn({ code: null, stdout: '' }), null)
  assert.equal(codexSignIn({ code: 2, stdout: '' }), 'Codex is not signed in: codex login status exited 2')
})

test('the system probe finds an executable on the PATH it is given and reads a status command\'s exit code and output', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const bin = join(dir, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'codex'), '#!/bin/sh\necho "Not logged in"\nexit 1\n')
    await chmod(join(bin, 'codex'), 0o755)
    // a file that is not executable is not installed
    await writeFile(join(bin, 'agy'), 'not a program\n')
    const system = systemRunnerProbe({ PATH: `${bin}:/usr/bin:/bin`, HOME: dir })
    assert.equal(await system.onPath('codex'), true)
    assert.equal(await system.onPath('agy'), false)
    assert.equal(await system.onPath('claude-not-here'), false)
    assert.deepEqual(await system.run('codex', ['login', 'status']), { code: 1, stdout: 'Not logged in\n' })
    assert.equal(await system.run('claude-not-here', ['auth', 'status']), null)
  } finally {
    await cleanup()
  }
})
