// test/create-only-push.test.ts
// the pre-push hook that lets a Hermes build's first push only create its branch (section 13 of DESIGN.md, Builds, On OpenRouter), with real git and the command the build is told to run. Every repository here is made for the test
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { hermesBuildRequest } from '../src/build.ts'
import { gitConfigEnv } from '../src/launcher.ts'
import { git } from './build-world.ts'
import { tempDir } from './helpers.ts'

const branch = 'feat/invented'
const request = hermesBuildRequest({ command: 'build-item', args: ['41'], runDir: '/runs/7', home: '/home/invented' })
const command = /`(test -x [^`]+)`/.exec(request)![1]!.replaceAll('<branch>', branch)

type World = { origin: string, clone: string, base: string, tip: string, own: (script: string, folder?: string) => Promise<void>, push: () => Promise<{ code: number, stderr: string }>, onOrigin: () => Promise<string> }
const withClone = async (run: (world: World) => Promise<void>): Promise<void> => {
  const { dir, cleanup } = await tempDir()
  try {
    const [origin, clone] = [join(dir, 'origin.git'), join(dir, 'clone')]
    await git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', origin)
    await git(dir, 'init', '--quiet', '--initial-branch=main', clone)
    await git(clone, 'remote', 'add', 'origin', origin)
    await git(clone, 'commit', '--quiet', '--allow-empty', '-m', 'Base')
    await git(clone, 'push', '--quiet', 'origin', 'main')
    const base = await git(clone, 'rev-parse', 'HEAD')
    await git(clone, 'commit', '--quiet', '--allow-empty', '-m', 'The build')
    const tip = await git(clone, 'rev-parse', 'HEAD')
    await run({
      origin, clone, base, tip,
      own: async (script, folder = '.git/hooks') => {
        await mkdir(join(clone, folder), { recursive: true })
        await writeFile(join(clone, folder, 'pre-push'), `#!/bin/sh\n${script}\n`)
        await chmod(join(clone, folder, 'pre-push'), 0o755)
      },
      push: () => new Promise((resolve) => {
        const env = { ...process.env, ...gitConfigEnv('build-item'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
        execFile('sh', ['-c', command], { cwd: clone, env }, (error, _stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), stderr }))
      }),
      onOrigin: () => git(origin, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`),
    })
  } finally {
    await cleanup()
  }
}

test('the first push creates the branch, and the repository\'s own hook runs on the same input, wherever the repository keeps it', () => withClone(async ({ clone, tip, own, push, onOrigin }) => {
  await git(clone, 'config', 'core.hooksPath', '.own-hooks')
  await own('echo "$1" > hook-args; cat > hook-input', '.own-hooks')
  const pushed = await push()
  assert.deepEqual([pushed.code, await onOrigin()], [0, tip], pushed.stderr)
  assert.equal(await readFile(join(clone, 'hook-args'), 'utf8'), 'origin\n')
  assert.equal(await readFile(join(clone, 'hook-input'), 'utf8'), `HEAD ${tip} refs/heads/${branch} ${'0'.repeat(40)}\n`)
}))

test('a branch someone else made at the build\'s own base, which a plain push would move, is refused and left where it is', () => withClone(async ({ origin, base, push, onOrigin }) => {
  await git(origin, 'branch', branch, base)
  const pushed = await push()
  assert.notEqual(pushed.code, 0)
  assert.match(pushed.stderr, /feat\/invented is on origin already/)
  assert.equal(await onOrigin(), base)
}))

test('a branch made after the push has read origin and before it writes is not moved either, since origin itself refuses', () => withClone(async ({ origin, base, own, push, onOrigin }) => {
  // the repository's hook runs in just that moment
  await own(`env -u GIT_DIR git -C '${origin}' update-ref refs/heads/${branch} ${base}`)
  const pushed = await push()
  assert.notEqual(pushed.code, 0)
  assert.doesNotMatch(pushed.stderr, /is on origin already/)
  assert.equal(await onOrigin(), base)
}))

test('the repository\'s own hook still refuses a push', () => withClone(async ({ own, push, onOrigin }) => {
  await own('echo "Fix it with: invented format" >&2; exit 1')
  const pushed = await push()
  assert.notEqual(pushed.code, 0)
  assert.match(pushed.stderr, /Fix it with: invented format/)
  assert.equal(await onOrigin(), '')
}))
