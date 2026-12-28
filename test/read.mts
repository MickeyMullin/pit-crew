// test/read.mts
// the sources the tests judge, read from this checkout. They run on Node alone, with nothing to install: scripts/check.sh runs them all
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const root = join(import.meta.dirname, '..')

export const read = (path: string): Promise<string> => readFile(join(root, path), 'utf8')
