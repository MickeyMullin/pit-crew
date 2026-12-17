// test/guarded-fifo.test.ts
// the guarded open of tokens.json and oauth.json never waits on a FIFO: one with no writer is refused as not a plain file at once, and the request that looked at it is answered promptly instead of tying up the server
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { constants, openSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { readGuarded } from '../src/signin.ts'
import { readTokens } from '../src/tokens.ts'
import { ask, proxyHost, startPlain } from './api-world.ts'
import { tempDir } from './helpers.ts'

const run = promisify(execFile)
const prompt = 3000

// a FIFO at the path, or false when this machine has no mkfifo
const makeFifo = async (path: string): Promise<boolean> => {
  try {
    await run('mkfifo', ['-m', '600', path])
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// a reader stuck opening the FIFO is let go by a writer opening and closing it, so a failing run still ends; with no reader waiting there is nothing to let go
const release = (path: string): void => {
  try {
    closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK))
  } catch {
    // ENXIO: no reader is waiting
  }
}

// the promise's value, or 'timeout' when it has not settled within the bound
const within = async <T>(promise: Promise<T>, ms = prompt): Promise<T | 'timeout'> => {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), ms) })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}

test('readGuarded and readTokens refuse a FIFO with no writer at once, as not a plain file', async (t) => {
  const { dir, cleanup } = await tempDir()
  const fifo = join(dir, 'tokens.json')
  try {
    if (!await makeFifo(fifo)) return t.skip('mkfifo is not available')
    const shown = '~/.config/pit-view/oauth.json'
    assert.deepEqual(await within(readGuarded(fifo, shown)), { problem: `${shown} is not a plain file` })
    assert.deepEqual(await within(readTokens(fifo, '~/.config/pit-view/tokens.json')), { problem: '~/.config/pit-view/tokens.json is not a plain file' })
  } finally {
    release(fifo)
    release(fifo)
    await cleanup()
  }
})

test('a FIFO as tokens.json refuses every bearer token promptly, is logged, and the server goes on answering', async (t) => {
  const { server, configDir, logs, cleanup } = await startPlain()
  const fifo = join(configDir, 'tokens.json')
  try {
    if (!await makeFifo(fifo)) return t.skip('mkfifo is not available')
    for (const token of ['pv_invented-read-token-for-the-fifo-test-00001', 'pv_invented-other-token-for-the-fifo-test-0002']) {
      const answer = await within(ask(server.port, 'GET', '/api/view', { Authorization: `Bearer ${token}` }))
      assert.notEqual(answer, 'timeout', 'the request was answered promptly')
      if (answer === 'timeout') return
      assert.equal(answer.status, 401)
      assert.deepEqual(JSON.parse(answer.body), { error: "bearer token refused: tokens.json cannot be used now; the server's log says why" })
    }
    assert.deepEqual(logs.filter((line) => line.startsWith('tokens:')), ['tokens: every bearer token is refused: ~/.config/pit-view/tokens.json is not a plain file'])
    const page = await within(ask(server.port, 'GET', '/api/view'))
    assert.ok(page !== 'timeout' && page.status === 200, 'a request without a bearer is still answered')
  } finally {
    release(fifo)
    release(fifo)
    await cleanup()
  }
})

test('a FIFO as oauth.json keeps the proxied host closed and answers its requests promptly', async (t) => {
  const { server, configDir, cleanup } = await startPlain({ allowedHosts: [proxyHost] })
  const fifo = join(configDir, 'oauth.json')
  try {
    if (!await makeFifo(fifo)) return t.skip('mkfifo is not available')
    for (const path of ['/api/view', '/api/instance']) {
      const answer = await within(ask(server.port, 'GET', path, { Host: proxyHost, 'X-Forwarded-Proto': 'https' }))
      assert.notEqual(answer, 'timeout', `${path} was answered promptly`)
      if (answer === 'timeout') return
      assert.equal(answer.status, 401, path)
      assert.deepEqual(JSON.parse(answer.body), { error: 'sign-in is not available: ~/.config/pit-view/oauth.json is not a plain file' }, path)
    }
  } finally {
    release(fifo)
    release(fifo)
    await cleanup()
  }
})
