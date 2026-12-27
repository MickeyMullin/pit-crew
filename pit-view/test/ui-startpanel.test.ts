// test/ui-startpanel.test.ts
// the Start panel on the page (section 13 of DESIGN.md, Builds, The Start panel), on the fake document: the provider and model picked and sent, the estimate that picks one, Copy prompt, and what happens when answers cross or the panel closes. Everything named is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { StartView } from '../src/startpanel.ts'
import { createStartPanel } from '../public/startpanel.ts'
import type { StartPanel } from '../public/startpanel.ts'
import { installClipboard } from './fake-clipboard.ts'
import type { Clipboard } from './fake-clipboard.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeBrowser, FakeElement } from './fake-dom.ts'

const view = (over: Partial<StartView> = {}): StartView => ({
  id: 1501, title: 'Invented <b>search</b>', size: null, runner: 'claude', trials: [], estimate: null, prompt: 'Invented prompt', ...over,
  providers: over.providers ?? [
    { runner: 'claude', label: 'Claude', problem: null, models: [{ value: 'sonnet', label: 'sonnet' }, { value: 'opus', label: 'opus' }], pick: { value: 'sonnet', source: 'slot', notice: null } },
    { runner: 'codex', label: 'Codex', problem: 'codex is signed out', models: [{ value: 'sol', label: 'sol (gpt-6.1-sol)' }, { value: null, label: 'Codex\'s own default' }], pick: { value: null, source: 'agent', notice: 'An invented notice.' } },
  ],
})
const estimated = (over: Partial<NonNullable<StartView['estimate']>> = {}): StartView => {
  const made = view({ estimate: { size: 'large', reason: 'It touches <i>every</i> part', runner: 'claude', model: 'haiku', at: '2026-10-26T13:00:00.000Z', changed: false, ...over } })
  made.providers[0]!.pick = { value: 'opus', source: 'estimate', notice: null }
  return made
}

type Asked = { method: string, url: string, token: string | null, answer: (status: number, body: unknown) => Promise<void> }
type World = {
  fake: FakeBrowser
  asked: Asked[]
  started: unknown[][]
  said: string[]
  clipboard: Clipboard
  panel: StartPanel
  opener: FakeElement
  open: () => FakeElement
  one: (selector: string) => FakeElement
  select: () => FakeElement
}
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const withWorld = async (run: (world: World) => Promise<void>): Promise<void> => {
  const asked: Asked[] = []
  const fake = installFakeBrowser(((url: string, init?: RequestInit) => new Promise((resolve) => {
    asked.push({ method: init?.method ?? 'GET', url, token: new Headers(init?.headers).get('X-Pit-View-Token'), answer: async (status, body) => {
      resolve({ ok: status < 400, status, json: async () => structuredClone(body) } as Response)
      await settle()
    } })
  })) as unknown as typeof fetch)
  const clipboard: Clipboard = { written: [], refuse: false }
  const restore = installClipboard(clipboard, fake.document as unknown as { execCommand?: (command: string) => boolean })
  try {
    const started: unknown[][] = []
    const said: string[] = []
    const opener = fake.document.createElement('button')
    opener.setAttribute('data-build-start', '1501')
    opener.setAttribute('data-focus-key', 'build-start:1501')
    fake.document.body.append(opener)
    const panel = createStartPanel(fake.document as unknown as Document, { token: 'page-token', start: (...args) => started.push(args), say: (text) => said.push(text) })
    const one = (selector: string): FakeElement => {
      const found = fake.document.querySelector(`.start-panel ${selector}`)
      assert.ok(found !== null, `${selector} is not in the panel`)
      return found
    }
    await run({
      fake, asked, started, said, clipboard, panel, opener, one,
      select: () => one('select'),
      open: () => {
        panel.toggle(opener as unknown as HTMLElement, 1501)
        return fake.document.querySelector('.start-panel')!
      },
    })
  } finally {
    restore()
    fake.restore()
  }
}
const pick = (select: FakeElement, value: string): void => {
  select.value = value
  select.dispatch('change')
}

test('the panel reads the item, opens on the picked provider and model with why, and Start sends them once it has closed', () => withWorld(async (world) => {
  const root = world.open()
  assert.equal(root.getAttribute('role'), 'dialog')
  assert.match(root.textContent, /Reading the task…/)
  assert.deepEqual(world.asked.map((each) => [each.method, each.url]), [['GET', '/api/work/1501/start']])
  await world.asked[0]!.answer(200, view())
  // the title is text, never markup
  assert.match(root.textContent, /Invented <b>search<\/b>/)
  assert.deepEqual([world.one('[data-start-runner="claude"]').getAttribute('aria-pressed'), world.select().value, world.one('[data-start-why]').textContent], ['true', 'sonnet', 'Picked from the build slot of the model settings.'])
  pick(world.select(), 'opus')
  assert.equal(world.one('[data-start-why]').textContent, 'Your choice, for this build only.')
  press(world.one('[data-start-panel="start"]'))
  assert.deepEqual([world.started, world.panel.isOpen(), world.asked.length], [[[1501, 'claude', 'opus', false]], false, 1])
}))

test('the other provider has its own models, says why it could not run and any notice, and a model with no name of its own leaves the choice to the rules', () => withWorld(async (world) => {
  world.open()
  await world.asked[0]!.answer(200, view())
  press(world.one('[data-start-runner="codex"]'))
  assert.deepEqual(world.select().children.map((option) => option.textContent), ['sol (gpt-6.1-sol)', 'Codex\'s own default'])
  assert.match(world.one('[data-start-problem]').textContent, /codex is signed out/)
  assert.equal(world.one('[data-start-notice]').textContent, 'An invented notice.')
  press(world.one('[data-start-panel="start"]'))
  assert.deepEqual(world.started, [[1501, 'codex', null, false]])
}))

test('Gemini and OpenRouter are offered beside the two, with why their model is the one picked, and Start sends the runner', () => withWorld(async (world) => {
  world.open()
  await world.asked[0]!.answer(200, view({ providers: [
    ...view().providers,
    { runner: 'agy', label: 'Gemini', problem: null, models: [{ value: 'gem-a', label: 'gem-a' }], pick: { value: 'gem-a', source: 'registry', notice: null } },
    { runner: 'hermes', label: 'OpenRouter', problem: null, models: [{ value: 'router-a', label: 'router-a (maker/model-a)' }, { value: 'router-b', label: 'router-b (maker/model-b)' }], pick: { value: 'router-b', source: 'slot', notice: null } },
  ] }))
  press(world.one('[data-start-runner="agy"]'))
  assert.equal(world.one('[data-start-why]').textContent, 'The first Gemini model of the model registry.')
  press(world.one('[data-start-runner="hermes"]'))
  assert.deepEqual([world.select().value, world.one('[data-start-why]').textContent], ['router-b', 'Picked from the build slot of the model settings.'])
  press(world.one('[data-start-panel="start"]'))
  assert.deepEqual(world.started, [[1501, 'hermes', 'router-b', false]])
}))

test('a model no build has finished on is among no provider\'s models, and only its own Trial build starts it, as a trial', () => withWorld(async (world) => {
  world.open()
  await world.asked[0]!.answer(200, view())
  assert.equal(world.fake.document.querySelector('.start-panel [data-start-trials]'), null)
  world.panel.close()
  world.open()
  await world.asked[1]!.answer(200, view({ trials: [
    { runner: 'agy', label: 'Gemini', problem: 'agy is signed out', value: 'gem-new', model: 'gem-new (gem-new-high)' },
    { runner: 'hermes', label: 'OpenRouter', problem: null, value: 'router-new', model: 'router-new' },
  ] }))
  assert.deepEqual(world.select().children.map((option) => option.textContent), ['sonnet', 'opus'])
  assert.match(world.one('[data-start-trials]').textContent, /Not offered yet, since no build on them has finished\..*Gemini: gem-new \(gem-new-high\)could not run when last checked: agy is signed out.*OpenRouter: router-new/)
  press(world.one('[data-start-panel="trial:router-new"]'))
  assert.deepEqual([world.started, world.panel.isOpen()], [[[1501, 'hermes', 'router-new', true]], false])
}))

test('Estimate asks only when pressed, picks the model over an earlier choice, and shows the size, the reason as text, and when', () => withWorld(async (world) => {
  const root = world.open()
  await world.asked[0]!.answer(200, view())
  assert.match(root.textContent, /No estimate of the model size yet\./)
  pick(world.select(), 'sonnet')
  press(world.one('[data-start-panel="estimate"]'))
  assert.deepEqual([world.asked.length, world.asked[1]!.method, world.asked[1]!.url, world.asked[1]!.token], [2, 'POST', '/api/work/1501/estimate', 'page-token'])
  assert.ok(world.one('[data-start-panel="estimate"]').getAttribute('disabled') !== null)
  await world.asked[1]!.answer(200, estimated())
  assert.equal(world.select().value, 'opus')
  assert.equal(world.one('[data-start-why]').textContent, 'Picked from the estimate: large.')
  assert.match(world.one('[data-estimate="large"]').textContent, /Estimate: large · Oct 26.* · haikuIt touches <i>every<\/i> part/)
  // opened again it is read from the server, and shown again
  world.panel.close()
  world.open()
  await world.asked[2]!.answer(200, estimated({ changed: true }))
  assert.equal(world.select().value, 'opus')
  assert.equal(world.one('[data-estimate-changed]').textContent, 'The task has changed since this estimate.')
}))

test('a model chosen while the estimate runs stands, and an estimate that fails says why and leaves the choice', () => withWorld(async (world) => {
  world.open()
  await world.asked[0]!.answer(200, view())
  press(world.one('[data-start-panel="estimate"]'))
  pick(world.select(), 'sonnet')
  await world.asked[1]!.answer(200, estimated())
  assert.deepEqual([world.select().value, world.one('[data-start-why]').textContent], ['sonnet', 'Your choice, for this build only.'])
  press(world.one('[data-start-panel="estimate"]'))
  await world.asked[2]!.answer(502, { error: 'Claude (haiku) did not answer in time. Nothing was estimated' })
  assert.match(world.one('[role="status"]').textContent, /The estimate failed: Claude \(haiku\) did not answer in time/)
  assert.ok(world.one('[data-estimate="large"]'))
}))

test('a panel closed and opened again waits for the same estimate, and a read that began before it answered never puts the older one back', () => withWorld(async (world) => {
  world.open()
  await world.asked[0]!.answer(200, view())
  press(world.one('[data-start-panel="estimate"]'))
  world.panel.close()
  world.open()
  assert.deepEqual(world.asked.map((each) => each.method), ['GET', 'POST', 'GET'])
  await world.asked[1]!.answer(200, estimated())
  assert.equal(world.select().value, 'opus')
  await world.asked[2]!.answer(200, view())
  assert.equal(world.select().value, 'opus')
  assert.ok(world.one('[data-estimate="large"]'))
}))

test('Copy prompt copies the prompt and asks nothing of the server, and says so when the browser refuses', () => withWorld(async (world) => {
  world.open()
  await world.asked[0]!.answer(200, view())
  press(world.one('[data-start-panel="copy"]'))
  await settle()
  assert.deepEqual([world.clipboard.written, world.asked.length, world.started], [['Invented prompt'], 1, []])
  assert.match(world.one('[role="status"]').textContent, /^Prompt copied\. Pit View has claimed and started nothing/)
  world.clipboard.refuse = true
  press(world.one('[data-start-panel="copy"]'))
  await settle()
  assert.match(world.one('[role="status"]').textContent, /the browser refused the clipboard/)
}))

test('Escape, a press outside, and the Start button again close the panel; focus goes back to the button as the page has it now, and an answer that comes late opens nothing', () => withWorld(async (world) => {
  const { document } = world.fake
  world.open()
  // the page is drawn again under the open panel
  world.opener.remove()
  const redrawn = document.createElement('button')
  redrawn.setAttribute('data-build-start', '1501')
  redrawn.setAttribute('data-focus-key', 'build-start:1501')
  document.body.append(redrawn)
  document.body.dispatch('keydown', { key: 'Escape' })
  assert.equal(world.panel.isOpen(), false)
  assert.ok(document.activeElement === redrawn)
  await world.asked[0]!.answer(200, view())
  assert.equal(document.querySelector('.start-panel'), null)
  const root = world.open()
  root.dispatch('pointerdown')
  redrawn.dispatch('pointerdown')
  assert.equal(world.panel.isOpen(), true)
  world.open()
  assert.equal(world.panel.isOpen(), false)
  world.open()
  document.body.dispatch('pointerdown')
  assert.equal(world.panel.isOpen(), false)
}))

test('a task that cannot be read says why and offers neither Start nor Copy prompt', () => withWorld(async (world) => {
  const root = world.open()
  await world.asked[0]!.answer(502, { error: 'Dispatch did not answer' })
  assert.match(root.textContent, /The task could not be read: Dispatch did not answer/)
  assert.deepEqual(root.querySelectorAll('button').map((button) => button.textContent), ['Close'])
}))
