// test/queue-config.test.ts
// the queue setting (section 20 of DESIGN.md, Settings): what the config takes, its defaults, the Settings pane's form of it, and a save from a page that loaded before the header's switch was turned
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { ConfigError, defaultConfig, defaultQueue, queueRanges, validateConfig } from '../src/config.ts'
import type { Config, QueueSettings } from '../src/config.ts'
import { dirtyPanes, paneOfField } from '../public/settings-nav.ts'
import { keepQueueSwitch, queueFormDefaults, queueLimits, queueRunnerChoices, queueSummary, queueUntilText, resetPane, serverError, toConfig, toForm, validateForm } from '../public/settings-form.ts'
import { setTimeFormat } from '../public/format.ts'
import { installFakeBrowser } from './fake-dom.ts'

const plain = (): Config => ({ ...defaultConfig(), repo: 'octo-example/orbit', viewer: 'vera-quill' })
const base = (queue?: Partial<QueueSettings>): Config => ({ ...plain(), ...(queue === undefined ? {} : { queue: { ...defaultQueue(), ...queue } }) })
const refusal = (queue: unknown): string => {
  try {
    validateConfig({ ...plain(), queue })
  } catch (error) {
    if (error instanceof ConfigError) return error.message
    throw error
  }
  return ''
}
const form = (config: Config) => toForm(config, () => 'id')
const until = '2026-11-02T18:00:00.000Z'

test('the queue key is optional, and each part left out takes its default, off among them', () => {
  assert.equal('queue' in validateConfig(plain()), false)
  assert.deepEqual(validateConfig({ ...plain(), queue: {} }).queue, { enabled: false, activeHours: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '08:00', to: '18:00' }, dailyLimit: 4, maxBuilds: 2, runners: ['claude', 'codex'], usageGuard: 10 })
  assert.deepEqual(validateConfig({ ...plain(), queue: { enabled: true, until: '2026-11-02T19:00:00+01:00', dailyLimit: 0, runners: ['codex'] } }).queue, { ...defaultQueue(), enabled: true, until, dailyLimit: 0, runners: ['codex'] })
  assert.equal('until' in validateConfig({ ...plain(), queue: { enabled: false, until } }).queue!, false, 'a switch that is off has no end')
})

test('it refuses anything it does not know, by its path', () => {
  assert.match(refusal('on'), /^config\.queue must be an object/)
  assert.match(refusal({ enabled: 'yes' }), /^config\.queue\.enabled /)
  assert.match(refusal({ hours: {} }), /^config\.queue\.hours /)
  for (const bad of ['tonight', '2026-11-02', 5]) assert.match(refusal({ enabled: true, until: bad }), /^config\.queue\.until must be an instant/, String(bad))
  for (const bad of [-1, 1.5, '4']) assert.match(refusal({ dailyLimit: bad }), /^config\.queue\.dailyLimit must be a whole number of 0 or more/)
  for (const key of ['maxBuilds', 'usageGuard'] as const) for (const bad of [queueRanges[key].min - 1, queueRanges[key].max + 1, 2.5]) assert.match(refusal({ [key]: bad }), new RegExp(`^config\\.queue\\.${key} must be a whole number`), `${key} ${bad}`)
  for (const bad of [[], ['claude', 'claude'], ['other'], 'claude']) assert.match(refusal({ runners: bad }), /^config\.queue\.runners must list/, JSON.stringify(bad))
  assert.match(refusal({ activeHours: { days: [], from: '08:00', to: '18:00' } }), /^config\.queue\.activeHours\.days /)
  assert.match(refusal({ activeHours: { days: ['mon'], from: '18:00', to: '08:00' } }), /^config\.queue\.activeHours\.from must be before to/)
})

test('the form\'s defaults, ranges, and providers are the server\'s', () => {
  assert.deepEqual(queueFormDefaults, defaultQueue())
  assert.deepEqual(queueLimits, queueRanges)
  for (const choice of queueRunnerChoices) assert.deepEqual(validateConfig(base({ runners: choice.value.split(',') as QueueSettings['runners'] })).queue?.runners.join(','), choice.value)
  const html = readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8')
  assert.match(html, new RegExp(`id="f-queueMaxBuilds"[^>]* min="${queueRanges.maxBuilds.min}" max="${queueRanges.maxBuilds.max}"`))
  assert.match(html, new RegExp(`id="f-queueUsageGuard"[^>]* min="${queueRanges.usageGuard.min}" max="${queueRanges.usageGuard.max}"`))
})

test('the Settings form carries the key both ways: untouched it is saved as it was, end and all, and each field changes its own part', () => {
  for (const saved of [plain(), base({}), base({ enabled: true }), base({ enabled: true, until, runners: ['codex', 'claude'], dailyLimit: 0 })]) {
    assert.deepEqual(toConfig(form(saved), saved).queue, saved.queue)
    assert.deepEqual(dirtyPanes(form(saved), saved), [])
  }
  const saved = plain()
  const changed = { ...form(saved), queueEnabled: true, queueDays: ['sat' as const, 'mon' as const], queueFrom: '07:00', queueTo: '20:00', queueDailyLimit: '0', queueMaxBuilds: '3', queueRunners: 'codex', queueUsageGuard: '25' }
  const queue: QueueSettings = { enabled: true, activeHours: { days: ['mon', 'sat'], from: '07:00', to: '20:00' }, dailyLimit: 0, maxBuilds: 3, runners: ['codex'], usageGuard: 25 }
  assert.deepEqual(toConfig(changed, saved).queue, queue)
  assert.deepEqual(validateConfig(toConfig(changed, saved)).queue, queue)
  assert.deepEqual(dirtyPanes(changed, saved), ['work-queue'])
  // turned off, the end goes with it
  const on = base({ enabled: true, until })
  assert.deepEqual(toConfig({ ...form(on), queueEnabled: false }, on).queue, defaultQueue())
})

test('a value out of range is refused beside its field, and so is the server\'s refusal', () => {
  const bad = { ...form(plain()), queueDays: [], queueFrom: '9', queueTo: '25:00', queueDailyLimit: '-1', queueMaxBuilds: '0', queueUsageGuard: '101' }
  assert.deepEqual(validateForm(bad).map((error) => error.field), ['queueDays', 'queueFrom', 'queueTo', 'queueDailyLimit', 'queueMaxBuilds', 'queueUsageGuard'])
  assert.deepEqual(validateForm({ ...form(plain()), queueFrom: '18:00', queueTo: '18:00' }), [{ field: 'queueTo', message: 'Must be after the start time.' }])
  const at = (queue: unknown): string | null => serverError(refusal(queue), form(plain())).field
  assert.deepEqual([at({ enabled: 1 }), at({ activeHours: { days: [], from: '08:00', to: '18:00' } }), at({ activeHours: { days: ['mon'], from: '18:00', to: '08:00' } }), at({ dailyLimit: -1 }), at({ maxBuilds: 0 }), at({ runners: [] }), at({ usageGuard: -1 })],
    ['queueEnabled', 'queueDays', 'queueFrom', 'queueDailyLimit', 'queueMaxBuilds', 'queueRunners', 'queueUsageGuard'])
  assert.equal(paneOfField('queueDays'), 'work-queue')
})

test('Reset to defaults leaves the switch as it is', () => {
  const reset = resetPane(form(base({ enabled: true, until, dailyLimit: 9, runners: ['codex'] })), 'work-queue', () => 'id')
  assert.deepEqual([reset.queueEnabled, reset.queueDailyLimit, reset.queueRunners], [true, '4', 'claude,codex'])
})

test('the pane says when the switch turns itself off, and when builds start', () => {
  setTimeFormat('12h')
  const [on, now] = [base({ enabled: true, until }), Date.parse('2026-11-02T15:00:00Z')]
  assert.match(queueUntilText(form(on), on, now) ?? '', /^On until .+, as chosen in the header\. It turns itself off then\.$/)
  assert.equal(queueUntilText(form(on), on, Date.parse(until)), 'The time it was on until has come, so it is off.')
  assert.equal(queueUntilText({ queueEnabled: false }, on, now), null)
  assert.equal(queueUntilText(form(base({ enabled: true })), base({ enabled: true }), now), null)
  assert.equal(queueSummary(form(plain()), 'UTC'), 'Starts builds Monday to Friday, from 8:00 AM until 6:00 PM, in this computer\'s time zone (UTC). A build that is running then finishes.')
  assert.match(queueSummary({ ...form(plain()), queueDays: [] }, 'UTC'), /^Fix the hours above/)
})

test('a save that leaves the switch alone keeps it as the server has it now, and one that turns it says so', () => {
  const [off, on] = [base({}), base({ enabled: true, until })]
  const keep = (saved: Config, now: Config, patch: { queueEnabled?: boolean, queueDailyLimit?: string } = {}): QueueSettings | undefined => {
    const edited = { ...form(saved), ...patch }
    return keepQueueSwitch(toConfig(edited, saved), edited, saved, now).queue
  }
  assert.deepEqual(keep(plain(), on), on.queue, 'turned on in the header since')
  assert.deepEqual(keep(on, off, { queueDailyLimit: '7' }), { ...defaultQueue(), dailyLimit: 7 }, 'its end came since')
  assert.deepEqual(keep(off, on, { queueDailyLimit: '7' }), { ...defaultQueue(), dailyLimit: 7, enabled: true, until })
  assert.equal(keep(plain(), plain()), undefined)
  assert.deepEqual(keep(on, on, { queueEnabled: false }), defaultQueue())
  assert.deepEqual(keep(off, on, { queueEnabled: true }), { ...defaultQueue(), enabled: true }, 'turned on here it has no end')
})

test('the page reads the switch again as it saves, so an older page never undoes the header', async () => {
  const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  let stored: Config = plain()
  const puts: Config[] = []
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    if (String(input) !== '/api/config') return answer(404, {})
    if (init?.method !== 'PUT') return answer(200, stored)
    puts.push(JSON.parse(String(init.body)) as Config)
    return answer(200, puts.at(-1))
  }) as typeof fetch)
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  try {
    fake.document.loadPage(readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8'))
    const target = new URL('../public/settings.ts', import.meta.url)
    target.search = '?queue=1'
    await import(target.href)
    await settle()
    const by = (id: string) => fake.document.getElementById(id)!
    assert.equal(by('queue-days').querySelectorAll('input').length, 7)
    assert.equal(by('f-queueRunners').value, 'claude,codex')
    // the header turns it on after this page loaded, and the page saves something else
    stored = base({ enabled: true, until })
    by('f-queueDailyLimit').value = '7'
    by('f-queueDailyLimit').dispatch('input')
    by('settings-form').dispatch('submit')
    await settle()
    assert.deepEqual(puts.map((put) => put.queue), [{ ...defaultQueue(), dailyLimit: 7, enabled: true, until }])
    assert.equal(by('f-queueEnabled').checked, true)
    assert.equal(by('queue-until').hidden, false)
    // turned off here, it goes off
    by('f-queueEnabled').checked = false
    by('f-queueEnabled').dispatch('change')
    by('settings-form').dispatch('submit')
    await settle()
    assert.deepEqual(puts.at(-1)?.queue, { ...defaultQueue(), dailyLimit: 7 })
  } finally {
    fake.restore()
  }
})
