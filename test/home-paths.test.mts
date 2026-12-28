// test/home-paths.test.mts
// no file that is rendered or installed names a home directory, this machine's or anyone's: the sources write {{HOME}}. scripts/check.sh looks for this machine's own in every tracked file
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { read, root } from './read.mts'

test('no prompt, command, or executable names a home directory', async () => {
  for (const tree of ['prompts', 'commands', 'bin']) {
    const files = (await readdir(join(root, tree), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && entry.name !== '.DS_Store')
    assert.ok(files.length > 0, tree)
    for (const { parentPath, name } of files) {
      const path = join(parentPath, name).slice(root.length + 1)
      assert.doesNotMatch(await read(path), /\/(Users|home)\/[A-Za-z0-9_]/, path)
    }
  }
})
