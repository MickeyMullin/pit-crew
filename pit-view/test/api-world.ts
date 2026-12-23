// test/api-world.ts
// a started server for the API tests: an ephemeral port, a temp home and config folder, a page to serve, a fake gh and fake runners, and a raw request that sets any header
import { mkdir, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import type { IncomingHttpHeaders } from 'node:http'
import { join } from 'node:path'
import { startServer } from '../src/server.ts'
import type { PitServer } from '../src/server.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeLaunch, fakeTime, fixtureRunner, tempDir } from './helpers.ts'
import type { FakeRunner } from './helpers.ts'

export const proxyHost = 'pit.example.test'

// a server on an ephemeral port with a temp home, a page to serve, and, when asked, a proxied host and files in its config folder
export const startPlain = async ({ allowedHosts = [], runner = fixtureRunner(), files = {}, extra = {}, config = {} }: { allowedHosts?: string[], runner?: FakeRunner, files?: Record<string, string>, extra?: Partial<Parameters<typeof startServer>[0]>, config?: Record<string, unknown> } = {}): Promise<{ server: PitServer, runner: FakeRunner, home: string, configDir: string, logs: string[], cleanup: () => Promise<void> }> => {
  const { dir: home, cleanup: removeHome } = await tempDir()
  const configDir = join(home, '.config', 'pit-view')
  const configPath = join(configDir, 'config.json')
  await mkdir(configDir, { recursive: true })
  await writeFile(configPath, JSON.stringify({ repo: scenario.repo, viewer: scenario.viewer, allowedHosts, ...config }))
  await mkdir(join(home, 'public'), { recursive: true })
  await writeFile(join(home, 'public', 'index.html'), '<!doctype html>\n<html><head><title>fixture</title></head><body></body></html>\n')
  await writeFile(join(home, 'public', 'work.html'), '<!doctype html>\n<html><head><title>work fixture</title></head><body></body></html>\n')
  await writeFile(join(home, 'public', 'board.html'), '<!doctype html>\n<html><head><title>board fixture</title></head><body></body></html>\n')
  await writeFile(join(home, 'public', 'sessions.html'), '<!doctype html>\n<html><head><title>sessions fixture</title></head><body></body></html>\n')
  await writeFile(join(home, 'public', 'inbox.html'), '<!doctype html>\n<html><head><title>inbox fixture</title></head><body></body></html>\n')
  await writeFile(join(home, 'public', 'tickets.html'), '<!doctype html>\n<html><head><title>tickets fixture</title></head><body></body></html>\n')
  await writeFile(join(home, 'public', 'reports.html'), '<!doctype html>\n<html><head><title>reports fixture</title></head><body></body></html>\n')
  await writeFile(join(home, 'public', 'plans.html'), '<!doctype html>\n<html><head><title>plans fixture</title></head><body></body></html>\n')
  // files in the config folder, such as tokens.json, written before the server starts, with mode 0600
  for (const [name, text] of Object.entries(files)) await writeFile(join(configDir, name), text, { mode: 0o600 })
  const time = fakeTime()
  const logs: string[] = []
  let server: PitServer
  try {
    server = await startServer({
      home,
      port: 0,
      runner: runner.runner,
      clock: time.clock,
      timers: time.timers,
      timeZone: scenario.timeZone,
      configPath,
      cachePath: join(home, '.local', 'state', 'pit-view', 'cache.sqlite'),
      stateDir: join(home, '.local', 'state', 'pit-view'),
      publicDir: join(home, 'public'),
      launch: fakeLaunch().deps,
      log: (line) => logs.push(line),
      pageSize: scenario.pageSize,
      ...extra,
    })
  } catch (error) {
    // a server that refused to start leaves no temp home behind
    await removeHome()
    throw error
  }
  return { server, runner, home, configDir, logs, cleanup: async () => { await server.close(); await removeHome() } }
}

export type Answer = { status: number, type: string, allow: string | undefined, wwwAuthenticate: string | undefined, body: string, headers: IncomingHttpHeaders }

// a raw request, so a test sets any Host, Origin, or Authorization it likes; an event stream is answered as soon as its headers arrive
export const ask = (port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers } }, (res) => {
      const type = String(res.headers['content-type'] ?? '')
      const head = { status: res.statusCode ?? 0, type, allow: res.headers.allow, wwwAuthenticate: res.headers['www-authenticate'], headers: res.headers }
      if (type.startsWith('text/event-stream')) {
        resolve({ ...head, body: '' })
        req.destroy()
        return
      }
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ ...head, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
