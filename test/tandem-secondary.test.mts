// test/tandem-secondary.test.mts
// bin/tandem-secondary, the launcher that starts a tandem secondary, run for real in a throwaway folder against a fake gh and codex: how it hands on the extra-instructions file, and what it refuses
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { read } from './read.mts'

const installTool = async (dir: string, name: string, body: string): Promise<void> => {
  await writeFile(join(dir, name), `#!/usr/bin/env bash\n${body}\n`)
  await chmod(join(dir, name), 0o755)
}

const runSecondary = async (extra: string[]): Promise<{ code: number | null, stdout: string, stderr: string, prompt: string | null }> => {
  const dir = await mkdtemp(join(tmpdir(), 'pit-crew-test-'))
  try {
    const tools = join(dir, 'tools')
    await mkdir(tools)
    const agents = join(dir, 'agents')
    await mkdir(join(agents, 'prompts', 'review'), { recursive: true })
    for (const name of ['review-pr', 'review-stack', 'review-local', 'tandem']) await writeFile(join(agents, 'prompts', 'review', `${name}.md`), 'prompt\n')
    const source = await read('bin/tandem-secondary')
    const script = join(dir, 'tandem-secondary')
    // the deployed form of the placeholder, in this test's own folder alone
    await writeFile(script, source.split('{{HOME}}').join(dir))
    await chmod(script, 0o755)
    const worktree = join(dir, 'worktree')
    await mkdir(worktree)
    const git = (args: string[]): Promise<void> => new Promise((resolve, reject) => {
      const child = spawn('git', args, { cwd: worktree, env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.test', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.test' } })
      child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')}: ${code}`)))
    })
    await git(['init', '-q'])
    await git(['commit', '-q', '--allow-empty', '-m', 'x'])
    const sha = await new Promise<string>((resolve) => {
      const child = spawn('git', ['rev-parse', '--short', 'HEAD'], { cwd: worktree })
      let out = ''
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString()
      })
      child.on('exit', () => resolve(out.trim()))
    })
    const promptCopy = join(dir, 'prompt-seen.txt')
    await installTool(tools, 'gh', `case "$1 $2" in\n  "repo view") echo octo-example/orbit ;;\n  "pr view") echo '{"number":5,"baseRefName":"main"}' ;;\n  *) echo null ;;\nesac`)
    await installTool(tools, 'codex', `cat > '${promptCopy}'\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then printf 'Reviewed commit: x @ ${sha}\\n\\n## Summary\\n' > "$2"; fi; shift; done`)
    const instructions = join(dir, 'extra-instructions.txt')
    await writeFile(instructions, 'skip fixtures\n')
    const args = ['--mode', 'pr', '--target', '5', '--sha', sha, '--worktree', worktree, '--draft', join(agents, 'output', 'PR-5-codex.md'), ...extra.map((word) => word === 'FILE' ? instructions : word)]
    const child = spawn(script, args, { env: { PATH: `${tools}:${process.env.PATH ?? ''}`, HOME: dir } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    const code = await new Promise<number | null>((resolve) => child.on('exit', resolve))
    const prompt = await readFile(promptCopy, 'utf8').catch(() => null)
    return { code, stdout, stderr, prompt: prompt?.split(dir).join('<root>') ?? null }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('a launched tandem secondary is told to read the same file through the launcher, and is told nothing of it without the option', { timeout: 30_000 }, async () => {
  const given = await runSecondary(['--extra-instructions-file', 'FILE'])
  assert.equal(given.code, 0, given.stderr)
  assert.match(given.stdout, /tandem-secondary: ok /)
  assert.match(given.prompt ?? '', /Extra instructions: <root>\/extra-instructions\.txt\nRead <root>\/agents\/prompts\/review\/extra-instructions\.md in full and apply that file as it says\./)
  // the text itself is read from the file by the reviewer, never copied into its brief
  assert.equal(given.prompt?.includes('skip fixtures'), false)
  const without = await runSecondary([])
  assert.equal(without.code, 0, without.stderr)
  assert.equal(without.prompt?.includes('Extra instructions'), false)
  assert.equal(without.prompt?.includes('extra-instructions'), false)
})

test('the secondary launcher refuses a file that does not exist before it starts anything', { timeout: 30_000 }, async () => {
  const missing = await runSecondary(['--extra-instructions-file', '/nonexistent/extra-instructions.txt'])
  assert.equal(missing.code, 2)
  assert.match(missing.stderr, /error: no such extra instructions file: \/nonexistent\/extra-instructions\.txt/)
  assert.equal(missing.prompt, null)
})
