// test/ui-work-settings.test.ts
// the Settings page's Work items group (public/settings-form.ts and public/settings.html): the two fields to the work key and back, the checks before saving kept in step with the server's, a refusal placed on its field, and the status line under them
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { ConfigError, defaultConfig, dispatchUrlProblem, validateConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { dispatchUrlError, isDirty, serverError, toConfig, toForm, validateForm, workStatusText } from '../public/settings-form.ts'
import { paneOfField, settingEntries } from '../public/settings-nav.ts'
import type { WorkList } from '../src/work.ts'

const makeId = (): string => 'x'
const base = (): Config => ({ ...defaultConfig(), repo: 'octo-example/orbit', viewer: 'vera-quill' })
const work = { dispatchUrl: 'http://dispatch.example.test:4200', project: 'Invented Client' }

test('the work key becomes the two fields and back; both empty leaves the key out, and a save of an untouched form changes nothing', () => {
  const saved = { ...base(), work }
  const form = toForm(saved, makeId)
  assert.equal(form.workDispatchUrl, work.dispatchUrl)
  assert.equal(form.workProject, work.project)
  assert.deepEqual(toConfig(form, saved).work, work)
  assert.equal(isDirty(form, saved), false)
  const cleared = { ...form, workDispatchUrl: ' ', workProject: '' }
  assert.equal('work' in toConfig(cleared, saved), false)
  assert.equal(isDirty(cleared, saved), true)
  const off = toForm(base(), makeId)
  assert.deepEqual([off.workDispatchUrl, off.workProject], ['', ''])
  assert.equal('work' in toConfig(off, base()), false)
  // typed with spaces and a trailing slash, saved as the server keeps it
  assert.deepEqual(toConfig({ ...off, workDispatchUrl: ' http://dispatch.example.test:4200/ ', workProject: ' Invented Client ' }, base()).work, work)
  assert.deepEqual(validateConfig(toConfig({ ...off, workDispatchUrl: 'http://dispatch.example.test:4200/', workProject: 'Invented Client' }, base())).work, work)
})

test('both fields or neither, and the address checked before saving', () => {
  const off = toForm(base(), makeId)
  const problems = (patch: Partial<typeof off>): [string | null, string][] => validateForm({ ...off, ...patch }).map((error) => [error.field, error.message])
  assert.deepEqual(problems({}), [])
  assert.deepEqual(problems({ workDispatchUrl: work.dispatchUrl, workProject: work.project }), [])
  assert.deepEqual(problems({ workProject: work.project }).map(([field]) => field), ['workDispatchUrl'])
  assert.deepEqual(problems({ workDispatchUrl: work.dispatchUrl }).map(([field]) => field), ['workProject'])
  assert.deepEqual(problems({ workDispatchUrl: 'dispatch.example.test', workProject: 'x' }), [['workDispatchUrl', 'Give the full address, such as http://127.0.0.1:4200.']])
  assert.deepEqual(problems({ workDispatchUrl: 'http://dispatch.example.test', workProject: 'x'.repeat(201) }).map(([field]) => field), ['workProject'])
})

test('the page\'s address check gives the server\'s verdict on every sample', () => {
  for (const value of ['http://127.0.0.1:4200', 'https://dispatch.example.test', 'http://dispatch.example.test/base', 'ftp://dispatch.example.test', 'dispatch.example.test', 'http://user:pw@dispatch.example.test', 'http://dispatch.example.test/?q=1', 'http://dispatch.example.test/#top', 'http://dispatch.example.test?', 'not a url', '']) {
    assert.equal(dispatchUrlError(value) === null, dispatchUrlProblem(value.trim().replace(/\/+$/, '')) === null, value)
  }
})

test('a refusal of the work key lands on its field', () => {
  const form = toForm(base(), makeId)
  const refusal = (value: unknown): string => {
    try {
      validateConfig({ ...base(), work: value })
    } catch (error) {
      assert.ok(error instanceof ConfigError)
      return error.message
    }
    throw new Error('not refused')
  }
  assert.equal(serverError(refusal({ dispatchUrl: 'ftp://x', project: 'x' }), form).field, 'workDispatchUrl')
  assert.equal(serverError(refusal({ dispatchUrl: work.dispatchUrl, project: ' ' }), form).field, 'workProject')
  assert.equal(serverError(refusal({ dispatchUrl: work.dispatchUrl, project: 'x', extra: 1 }), form).field, null)
})

test('the fields sit in the Dashboard pane, in a Work items group, and Find a setting reaches them', async () => {
  const html = await readFile(new URL('../public/settings.html', import.meta.url), 'utf8')
  const start = html.indexOf('<section id="work-group"')
  assert.notEqual(start, -1)
  assert.ok(start > html.indexOf('<section id="pane-dashboard"') && start < html.indexOf('<section id="pane-reviews"'))
  const group = html.slice(start, html.indexOf('</section>', start))
  for (const id of ['f-workDispatchUrl', 'f-workDispatchUrl-error', 'f-workDispatchUrl-hint', 'f-workProject', 'f-workProject-error', 'f-workProject-hint', 'work-status']) assert.match(group, new RegExp(`id="${id}"`), id)
  assert.equal(paneOfField('workDispatchUrl'), 'dashboard')
  assert.equal(paneOfField('workProject'), 'dashboard')
  assert.deepEqual(settingEntries.filter((entry) => entry.target?.startsWith('f-work')).map((entry) => entry.pane), ['dashboard', 'dashboard'])
})

test('the status line says whether Dispatch was read, and why not', () => {
  const dispatch = (patch: Partial<WorkList['dispatch']>): WorkList['dispatch'] => ({ state: 'ok', url: work.dispatchUrl, project: work.project, error: null, lastAttemptAt: null, lastSuccessAt: null, ...patch })
  assert.equal(workStatusText({ dispatch: dispatch({ state: 'off' }), items: [] }), 'Work items are off.')
  assert.equal(workStatusText({ dispatch: dispatch({ state: 'unread' }), items: [] }), 'Not read from Dispatch yet; it is read at each refresh.')
  assert.equal(workStatusText({ dispatch: dispatch({ state: 'failed', error: 'Dispatch at x cannot be reached: refused' }), items: [] }), 'Dispatch could not be read: Dispatch at x cannot be reached: refused')
  assert.equal(workStatusText({ dispatch: dispatch({}), items: [] }), 'Read from Dispatch: 0 work items in Invented Client.')
})

test('the client code is optional: kept in the work key when typed, left out when empty, checked as the server checks it, and its refusal lands on its field', async () => {
  const off = toForm(base(), makeId)
  assert.equal(off.workClient, '')
  const withClient = { ...work, client: 'INV' }
  assert.deepEqual(toConfig({ ...off, workDispatchUrl: work.dispatchUrl, workProject: work.project, workClient: ' INV ' }, base()).work, withClient)
  assert.deepEqual(toConfig({ ...off, workDispatchUrl: work.dispatchUrl, workProject: work.project, workClient: ' ' }, base()).work, work)
  assert.equal(toForm({ ...base(), work: withClient }, makeId).workClient, 'INV')
  assert.equal(isDirty(toForm({ ...base(), work: withClient }, makeId), { ...base(), work: withClient }), false)
  assert.deepEqual(validateConfig({ ...base(), work: withClient }).work, withClient)
  assert.deepEqual(validateConfig({ ...base(), work: { ...work, client: '  ' } }).work, work)
  assert.throws(() => validateConfig({ ...base(), work: { ...work, client: 'x'.repeat(201) } }), /work\.client must be at most 200 characters/)
  assert.throws(() => validateConfig({ ...base(), work: { ...work, client: 'a\u0001b' } }), /work\.client must be plain text/)
  assert.throws(() => validateConfig({ ...base(), work: { ...work, client: 7 } }), /work\.client must be a string/)
  const problems = (patch: Partial<typeof off>): (string | null)[] => validateForm({ ...off, ...patch }).map((error) => error.field)
  assert.deepEqual(problems({ workClient: 'INV' }), ['workClient'])
  assert.deepEqual(problems({ workDispatchUrl: work.dispatchUrl, workProject: work.project, workClient: 'x'.repeat(201) }), ['workClient'])
  assert.equal(serverError('work.client must be at most 200 characters', off).field, 'workClient')
  const html = await readFile(new URL('../public/settings.html', import.meta.url), 'utf8')
  assert.match(html, /<input id="f-workClient"[^>]*aria-describedby="f-workClient-hint"/)
  assert.match(html, /<p id="f-workClient-error" class="field-error" hidden><\/p>/)
})
