// test/router-config.test.ts
// the router setting (section 15 of DESIGN.md, Settings): what the config takes, its defaults, and the Settings pane's form of it
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConfigError, defaultConfig, routedKinds, routerPolicies, routerRanges, validateConfig } from '../src/config.ts'
import type { Config, RouterConfig } from '../src/config.ts'
import { routerDefaults, routerSettingsOf } from '../src/router.ts'
import { paneOfField, dirtyPanes } from '../public/settings-nav.ts'
import { resetPane, routerFormDefaults, routerLimits, routerPolicyChoices, routerPolicyFields, serverError, toConfig, toForm, validateForm } from '../public/settings-form.ts'

const base = (router?: RouterConfig): Config => ({ ...defaultConfig(), repo: 'octo-example/orbit', viewer: 'vera-quill', ...(router === undefined ? {} : { router }) })
const refusal = (router: unknown): string => {
  try {
    validateConfig({ ...base(), router })
  } catch (error) {
    if (error instanceof ConfigError) return error.message
    throw error
  }
  return ''
}
const form = (config: Config) => toForm(config, () => 'id')

test('the router key is optional, keeps only what was written, and refuses anything it does not know, by its path', () => {
  assert.equal('router' in validateConfig(base()), false)
  const full: RouterConfig = { enabled: false, policies: { ci: 'ask', conflict: 'off' }, markReady: false, maxRounds: 3, maxRunning: 1, timeoutMinutes: 45 }
  assert.deepEqual(validateConfig(base(full)).router, full)
  assert.deepEqual(validateConfig(base({})).router, {})
  assert.match(refusal('on'), /^config\.router must be an object/)
  assert.match(refusal({ enabled: 'yes' }), /^config\.router\.enabled /)
  assert.match(refusal({ policies: { ci: 'later' } }), /^config\.router\.policies\.ci /)
  assert.match(refusal({ policies: { question: 'auto' } }), /^config\.router\.policies\.question /)
  assert.match(refusal({ rounds: 3 }), /^config\.router\.rounds /)
  for (const key of ['maxRounds', 'maxRunning', 'timeoutMinutes'] as const) {
    for (const bad of [routerRanges[key].min - 1, routerRanges[key].max + 1, 2.5, '3']) assert.match(refusal({ [key]: bad }), new RegExp(`^config\\.router\\.${key} must be a whole number`), `${key} ${bad}`)
  }
})

test('left out, each kind is fixed by itself with five rounds a PR, and whether the router runs is the instance\'s to say', () => {
  const settings = routerSettingsOf(base(), true)
  assert.deepEqual(settings, { enabled: true, policies: { conflict: 'auto', selfReview: 'auto', changesRequested: 'auto', ci: 'auto' }, markReady: true, maxRounds: 5, maxRunning: 2, timeoutMinutes: 30 })
  assert.equal(routerSettingsOf(base(), false).enabled, false)
  assert.equal(routerSettingsOf(base({ enabled: false }), true).enabled, false)
  assert.equal(routerSettingsOf(base({ enabled: true }), false).enabled, true)
})

test('the Settings form carries the key both ways: untouched it is saved as it was, and each field changes its own part', () => {
  for (const router of [undefined, {}, { enabled: true }, { policies: { ci: 'auto' } }, { enabled: false, policies: { ci: 'ask' }, markReady: true, maxRounds: 5, maxRunning: 3, timeoutMinutes: 60 }] as (RouterConfig | undefined)[]) {
    const saved = base(router)
    assert.deepEqual(toConfig(form(saved), saved).router, router, JSON.stringify(router))
    assert.deepEqual(dirtyPanes(form(saved), saved), [])
  }
  const saved = base()
  const changed = { ...form(saved), routerEnabled: 'off' as const, routerCi: 'ask' as const, routerMarkReady: false, routerMaxRounds: '3' }
  assert.deepEqual(toConfig(changed, saved).router, { enabled: false, policies: { ci: 'ask' }, markReady: false, maxRounds: 3 })
  assert.deepEqual(validateConfig(toConfig(changed, saved)).router, toConfig(changed, saved).router)
  assert.deepEqual(dirtyPanes(changed, saved), ['fix-router'])
  // back to the default takes the switch out again
  const on = base({ enabled: true })
  assert.deepEqual(toConfig({ ...form(on), routerEnabled: 'unset' }, on).router, {})
})

test('the form\'s defaults, ranges, kinds, and policies are the server\'s', () => {
  assert.deepEqual(routerFormDefaults, routerDefaults)
  assert.deepEqual(routerLimits, routerRanges)
  assert.deepEqual(Object.keys(routerPolicyFields), [...routedKinds])
  assert.deepEqual(routerPolicyChoices.map((choice) => choice.value), [...routerPolicies])
})

test('a number out of range is refused beside its field, and so is the server\'s refusal', () => {
  const bad = { ...form(base()), routerMaxRounds: '0', routerMaxRunning: '11', routerTimeoutMinutes: 'soon' }
  assert.deepEqual(validateForm(bad).filter((error) => error.field?.startsWith('router')).map((error) => [error.field, error.message]), [
    ['routerMaxRounds', 'Use a whole number from 1 to 20.'], ['routerMaxRunning', 'Use a whole number from 1 to 10.'], ['routerTimeoutMinutes', 'Use a whole number from 5 to 240.'],
  ])
  const at = (router: unknown): string | null => serverError(refusal(router), form(base())).field
  assert.deepEqual([at({ enabled: 1 }), at({ policies: { ci: 'x' } }), at({ policies: { selfReview: 'x' } }), at({ timeoutMinutes: 1 })], ['routerEnabled', 'routerCi', 'routerSelfReview', 'routerTimeoutMinutes'])
  assert.equal(paneOfField('routerCi'), 'fix-router')
})

test('Reset to defaults leaves the switch as it is', () => {
  const away = { ...form(base({ enabled: true, policies: { ci: 'off' }, maxRounds: 9 })) }
  const reset = resetPane(away, 'fix-router', () => 'id')
  assert.deepEqual([reset.routerEnabled, reset.routerCi, reset.routerMaxRounds], ['on', 'auto', '5'])
})
