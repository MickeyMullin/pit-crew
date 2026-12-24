// test/config.test.ts
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  autoConcurrencyProblem, cacheFile, ConfigError, configFile, defaultConfig, expandHome, isDailyLimit, isReviewCap, loadConfig, readConfig, saveConfig, validateConfig,
} from '../src/config.ts'
import { defaultAutoReview } from '../src/autoreview.ts'
import { tempDir } from './helpers.ts'

const home = '/home/tester'
const noViewer = () => Promise.reject(new Error('viewer lookup should not run'))

test('config.example.json matches the built-in defaults', async () => {
  const example = JSON.parse(await readFile(join(import.meta.dirname, '..', 'config.example.json'), 'utf8'))
  assert.deepEqual(example, defaultConfig())
  assert.deepEqual(validateConfig(example), example)
})

test('expandHome resolves ~ and ~/ against home only', () => {
  assert.equal(expandHome('~', home), home)
  assert.equal(expandHome('~/agents/output', home), '/home/tester/agents/output')
  assert.equal(expandHome('/srv/reports', home), '/srv/reports')
  assert.equal(expandHome('~other/x', home), '~other/x')
})

test('config and cache files live under the given home', () => {
  assert.equal(configFile(home), '/home/tester/.config/pit-view/config.json')
  assert.equal(cacheFile(home), '/home/tester/.local/state/pit-view/cache.sqlite')
})

test('allowedHosts holds bare host names only, lowercased and without repeats', () => {
  const base = defaultConfig()
  assert.deepEqual(base.allowedHosts, [])
  assert.deepEqual(validateConfig({ ...base, allowedHosts: [' Pit.Example.Test ', 'pit.example.test', 'dash.example.test', '192.168.10.5'] }).allowedHosts,
    ['pit.example.test', 'dash.example.test', '192.168.10.5'])
  for (const bad of ['https://pit.example.test', 'pit.example.test:443', 'pit.example.test/', 'pit.example.test/x', '*.example.test', '', 'pit_view.example.test', '-pit.example.test', 'pit..example.test', 'user@pit.example.test', '[::1]', `${'a'.repeat(64)}.example.test`]) {
    assert.throws(() => validateConfig({ ...base, allowedHosts: [bad] }), (error: unknown) => error instanceof ConfigError && /config\.allowedHosts/.test(error.message), bad)
  }
  assert.throws(() => validateConfig({ ...base, allowedHosts: 'pit.example.test' }), /config\.allowedHosts must be a list/)
  assert.throws(() => validateConfig({ ...base, allowedHosts: [42] }), /config\.allowedHosts must hold strings/)
  const { allowedHosts: _hosts, ...missing } = base
  assert.throws(() => validateConfig(missing), /config\.allowedHosts must be a list/)
})

test('cloneDir is optional: an absolute path or one under ~, trimmed, and left out when empty', () => {
  const base = defaultConfig()
  assert.equal('cloneDir' in validateConfig(base), false)
  assert.equal(validateConfig({ ...base, cloneDir: ' ~/dev/orbit ' }).cloneDir, '~/dev/orbit')
  assert.equal(validateConfig({ ...base, cloneDir: '/srv/clones/orbit' }).cloneDir, '/srv/clones/orbit')
  assert.equal('cloneDir' in validateConfig({ ...base, cloneDir: '  ' }), false)
  // whether it is a clone of repo is checked when a run starts, not here
  assert.equal(validateConfig({ ...base, cloneDir: '~/no/such/folder' }).cloneDir, '~/no/such/folder')
  assert.throws(() => validateConfig({ ...base, cloneDir: 'dev/orbit' }), /config\.cloneDir must be an absolute path or a path under ~/)
  assert.throws(() => validateConfig({ ...base, cloneDir: 42 }), /config\.cloneDir must be a string path/)
  // the saved file keeps the keys in the documented order
  assert.deepEqual(Object.keys(validateConfig({ ...base, cloneDir: '~/dev/orbit' })).slice(-3), ['allowedHosts', 'cloneDir', 'agent'])
})

test('agent names the default runner, claude unless set, the Claude model, and an optional Codex model', () => {
  const base = defaultConfig()
  assert.deepEqual(base.agent, { runner: 'claude', claudeModel: 'sonnet' })
  assert.deepEqual(validateConfig({ ...base, agent: { runner: 'codex', claudeModel: 'sonnet' } }).agent, { runner: 'codex', claudeModel: 'sonnet' })
  assert.deepEqual(validateConfig({ ...base, agent: { runner: 'codex', codexModel: ' gpt-6.1-terra ' } }).agent, { runner: 'codex', claudeModel: 'sonnet', codexModel: 'gpt-6.1-terra' })
  assert.deepEqual(validateConfig({ ...base, agent: { runner: 'claude', codexModel: '' } }).agent, { runner: 'claude', claudeModel: 'sonnet' })
  // a config written before phase 2 has none
  const { agent: _agent, ...older } = base
  assert.deepEqual(validateConfig(older).agent, { runner: 'claude', claudeModel: 'sonnet' })
  assert.throws(() => validateConfig({ ...base, agent: { runner: 'hermes' } }), /agent\.runner must be one of claude, codex/)
  assert.throws(() => validateConfig({ ...base, agent: 'claude' }), /config\.agent must be an object/)
  assert.throws(() => validateConfig({ ...base, agent: { runner: 'codex', codexModel: '--dangerously-bypass' } }), /agent\.codexModel must be a model name/)
  assert.throws(() => validateConfig({ ...base, agent: { runner: 'codex', codexModel: 'gpt 6' } }), /agent\.codexModel/)
  assert.throws(() => validateConfig({ ...base, agent: { runner: 'codex', tandem: true } }), /agent\.tandem is not a known setting/)
})

test('agent.claudeModel reads as sonnet when missing or empty, takes an explicit model, and refuses a flag or a space', () => {
  const base = defaultConfig()
  assert.equal(validateConfig({ ...base, agent: { runner: 'claude', claudeModel: 'sonnet' } }).agent.claudeModel, 'sonnet')
  assert.equal(validateConfig({ ...base, agent: { runner: 'claude', claudeModel: '' } }).agent.claudeModel, 'sonnet')
  assert.equal(validateConfig({ ...base, agent: { runner: 'claude', claudeModel: '   ' } }).agent.claudeModel, 'sonnet')
  assert.equal(validateConfig({ ...base, agent: { runner: 'claude', claudeModel: ' opus ' } }).agent.claudeModel, 'opus')
  assert.equal(validateConfig({ ...base, agent: { runner: 'codex', claudeModel: 'claude-sonnet-5-5' } }).agent.claudeModel, 'claude-sonnet-5-5')
  assert.throws(() => validateConfig({ ...base, agent: { runner: 'claude', claudeModel: '--dangerously-skip-permissions' } }), /agent\.claudeModel must be a model name/)
  assert.throws(() => validateConfig({ ...base, agent: { runner: 'claude', claudeModel: 'opus 5' } }), /agent\.claudeModel must be a model name/)
  assert.throws(() => validateConfig({ ...base, agent: { runner: 'claude', claudeModel: 7 } }), /agent\.claudeModel/)
})

test('a stored cloneDir and agent survive a save and a read', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    const config = { ...defaultConfig(), cloneDir: '~/dev/orbit', agent: { runner: 'codex' as const, claudeModel: 'opus', codexModel: 'gpt-6.1-terra' } }
    await saveConfig(file, config)
    assert.deepEqual(await readConfig(file), config)
  } finally {
    await cleanup()
  }
})

test('idleMinutes is 0 for never or a whole number of minutes from 5 to 1440, 90 by default', () => {
  const base = defaultConfig()
  assert.equal(base.idleMinutes, 90)
  for (const good of [0, 5, 60, 90, 120, 1440]) assert.equal(validateConfig({ ...base, idleMinutes: good }).idleMinutes, good)
  for (const bad of [-1, 1, 4, 1441, 90.5, '90', null, true, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => validateConfig({ ...base, idleMinutes: bad }), /config\.idleMinutes must be 0 \(never idle\) or a whole number of minutes from 5 to 1440/, String(bad))
  }
  const { idleMinutes: _idle, ...missing } = base
  assert.throws(() => validateConfig(missing), /config\.idleMinutes/)
})

test('maxConcurrentReviews is a whole number of 1 or more, 2 by default, and selfReviewOverCap is true or false, off by default', () => {
  const base = defaultConfig()
  assert.equal(base.maxConcurrentReviews, 2)
  assert.equal(base.selfReviewOverCap, false)
  for (const good of [1, 2, 3, 10, 50, 10_000, 100_000, Number.MAX_SAFE_INTEGER]) assert.equal(validateConfig({ ...base, maxConcurrentReviews: good }).maxConcurrentReviews, good)
  // a whole number too large for a JSON number to hold exactly is refused too, so the Settings page, which shows it in digits, can save every value the server keeps
  for (const bad of [0, -1, -2, 1.5, 2.25, '2', null, true, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 1e21]) {
    assert.throws(() => validateConfig({ ...base, maxConcurrentReviews: bad }), /config\.maxConcurrentReviews must be a whole number of 1 or more/, String(bad))
  }
  assert.equal(validateConfig({ ...base, selfReviewOverCap: true }).selfReviewOverCap, true)
  for (const bad of ['true', 1, null]) {
    assert.throws(() => validateConfig({ ...base, selfReviewOverCap: bad }), /config\.selfReviewOverCap must be true or false/, String(bad))
  }
  const { maxConcurrentReviews: _cap, ...noCap } = base
  assert.throws(() => validateConfig(noCap), /config\.maxConcurrentReviews/)
  const { selfReviewOverCap: _over, ...noOver } = base
  assert.throws(() => validateConfig(noOver), /config\.selfReviewOverCap/)
})

test('a stored file without the review cap settings takes their defaults, and saved ones survive a read', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    await writeFile(file, JSON.stringify({ repo: 'example-org/app', viewer: 'someone' }))
    const read = await readConfig(file)
    assert.deepEqual([read.maxConcurrentReviews, read.selfReviewOverCap], [2, false])
    await saveConfig(file, { ...defaultConfig(), maxConcurrentReviews: 4, selfReviewOverCap: true })
    const saved = await readConfig(file)
    assert.deepEqual([saved.maxConcurrentReviews, saved.selfReviewOverCap], [4, true])
    // an invalid value on disk is refused, as every other setting is
    await writeFile(file, JSON.stringify({ repo: 'example-org/app', viewer: 'someone', maxConcurrentReviews: 0 }))
    await assert.rejects(readConfig(file), /config\.maxConcurrentReviews/)
  } finally {
    await cleanup()
  }
})

test('a stored file without idleMinutes takes the default', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    await writeFile(file, JSON.stringify({ repo: 'example-org/app', viewer: 'someone' }))
    assert.equal((await readConfig(file)).idleMinutes, 90)
    await writeFile(file, JSON.stringify({ repo: 'example-org/app', viewer: 'someone', idleMinutes: 0 }))
    assert.equal((await readConfig(file)).idleMinutes, 0)
  } finally {
    await cleanup()
  }
})

test('a missing file loads the defaults plus the gh login', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    let asked = 0
    const config = await loadConfig({
      file: join(dir, 'absent.json'),
      viewerLogin: async () => {
        asked += 1
        return 'octo-viewer\n'
      },
    })
    assert.equal(asked, 1)
    assert.deepEqual(config, { ...defaultConfig(), viewer: 'octo-viewer' })
  } finally {
    await cleanup()
  }
})

test('a stored file is merged over the defaults and its viewer wins', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    await writeFile(file, JSON.stringify({ repo: 'example-org/app', viewer: 'someone', refreshSeconds: 60 }))
    const config = await loadConfig({ file, viewerLogin: noViewer })
    assert.equal(config.repo, 'example-org/app')
    assert.equal(config.viewer, 'someone')
    assert.equal(config.refreshSeconds, 60)
    assert.deepEqual(config.bots, ['dependabot', 'renovate'])
    assert.equal(config.reportsDir, '~/agents/output')
  } finally {
    await cleanup()
  }
})

test('unreadable or invalid files raise ConfigError', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    await writeFile(file, '{ not json')
    await assert.rejects(loadConfig({ file, viewerLogin: noViewer }), ConfigError)
    await writeFile(file, '[]')
    await assert.rejects(loadConfig({ file, viewerLogin: noViewer }), /must hold a JSON object/)
    await writeFile(file, JSON.stringify({ density: 'roomy' }))
    await assert.rejects(loadConfig({ file, viewerLogin: noViewer }), /config\.density must be one of comfortable, compact/)
  } finally {
    await cleanup()
  }
})

test('an empty gh login is an error, not a silent blank viewer', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    await assert.rejects(
      loadConfig({ file: join(dir, 'absent.json'), viewerLogin: async () => '  ' }),
      /no viewer configured/,
    )
  } finally {
    await cleanup()
  }
})

test('validateConfig names the offending setting', () => {
  const base = defaultConfig()
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ ...base, colour: 'blue' }, /config\.colour is not a known setting/],
    [{ ...base, repo: 'just-a-name' }, /owner\/name/],
    [{ ...base, refreshSeconds: 30 }, /refreshSeconds must be one of 60, 120, 300, 900$/],
    [{ ...base, todayStartsAt: 'noon' }, /todayStartsAt/],
    [{ ...base, bots: ['dependabot', 7] }, /bots must hold strings/],
    [{ ...base, showAgentColumn: 'yes' }, /showAgentColumn must be true or false/],
    [{ ...base, people: [{ login: 'a', alias: 'A', initials: 'A', color: '#000000', avatar: '/tmp/a.png' }] }, /people\[0\]\.avatar/],
    [{ ...base, people: [{ login: 'a', alias: 'A', initials: 'A', color: '#000000' }] }, /people\[0\]\.avatar must be a string/],
    [{ ...base, tickets: [{ ...base.tickets[0], pattern: '(' }] }, /tickets\[0\]\.pattern is not a valid regular expression/],
    [{ ...base, tickets: [{ ...base.tickets[0], kind: 'trello' }] }, /tickets\[0\]\.kind/],
    [{ ...base, notifications: { enabled: true } }, /notifications\.kinds must be a list/],
  ]
  for (const [input, message] of cases) assert.throws(() => validateConfig(input), message)
})

test('validateConfig accepts people, a local avatar and notifications', () => {
  const input = {
    ...defaultConfig(),
    viewer: ' octo-viewer ',
    people: [{ login: 'octo-friend', alias: 'Friend', initials: 'OF', color: '#0F766E', avatar: '~/avatars/friend.png' }],
    notifications: { enabled: false, kinds: ['changesRequested'] },
  }
  const config = validateConfig(input)
  assert.equal(config.viewer, 'octo-viewer')
  assert.equal(config.people[0]?.avatar, '~/avatars/friend.png')
  assert.deepEqual(config.notifications, { enabled: false, kinds: ['changesRequested'] })
})

test('a person may hold the Jira display names they appear under: trimmed, once each in any case, and left out when there is none', () => {
  const person = { login: 'octo-friend', alias: 'Friend', initials: 'OF', color: '#0F766E', avatar: 'initials' }
  const people = (...entries: object[]): unknown => validateConfig({ ...defaultConfig(), people: entries }).people
  assert.deepEqual(people({ ...person, jiraNames: [' Pat Example ', 'Example, Pat', 'PAT EXAMPLE'] }), [{ ...person, jiraNames: ['Pat Example', 'Example, Pat'] }])
  // a config from before the setting, and one that names nobody, read the same
  assert.deepEqual(people(person), [person])
  assert.deepEqual(people({ ...person, jiraNames: [] }), [person])
  const refused: [unknown, RegExp][] = [
    ['Pat Example', /^ConfigError: people\[0\]\.jiraNames must be a list of names$/],
    [[7], /^ConfigError: people\[0\]\.jiraNames must be a string/],
    [[' '], /^ConfigError: people\[0\]\.jiraNames must not be empty/],
    [['x'.repeat(201)], /^ConfigError: people\[0\]\.jiraNames must be at most 200 characters/],
    [['Pat\nExample'], /^ConfigError: people\[0\]\.jiraNames must be plain text/],
  ]
  for (const [jiraNames, message] of refused) assert.throws(() => people({ ...person, jiraNames }), message)
  // one row for each login, in any case
  assert.throws(() => people(person, { ...person, login: 'Octo-Friend' }), /^ConfigError: people\[1\]\.login repeats people\[0\]$/)
  // one name stands for one person
  assert.throws(() => people({ ...person, jiraNames: ['Pat Example'] }, { ...person, login: 'octo-other', jiraNames: ['pat example'] }), /^ConfigError: people\[1\]\.jiraNames must not hold pat example, which people\[0\] has$/)
})

test('timeFormat defaults to 12h, also for a config file that lacks it, and takes only 12h or 24h', async () => {
  assert.equal(defaultConfig().timeFormat, '12h')
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    await writeFile(file, JSON.stringify({ repo: 'example-org/app', viewer: 'someone' }))
    assert.equal((await loadConfig({ file, viewerLogin: noViewer })).timeFormat, '12h')
    await writeFile(file, JSON.stringify({ viewer: 'someone', timeFormat: '24h' }))
    assert.equal((await loadConfig({ file, viewerLogin: noViewer })).timeFormat, '24h')
    await writeFile(file, JSON.stringify({ viewer: 'someone', timeFormat: '13h' }))
    await assert.rejects(loadConfig({ file, viewerLogin: noViewer }), /config\.timeFormat must be one of 12h, 24h/)
  } finally {
    await cleanup()
  }
  assert.throws(() => validateConfig({ ...defaultConfig(), timeFormat: 24 }), /config\.timeFormat must be one of 12h, 24h/)
})

test('saveConfig creates the folder, writes formatted JSON and round-trips', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'nested', 'pit-view', 'config.json')
    const config = { ...defaultConfig(), viewer: 'octo-viewer', density: 'compact' as const }
    assert.deepEqual(await saveConfig(file, config), config)
    const text = await readFile(file, 'utf8')
    assert.ok(text.endsWith('}\n'))
    assert.ok(text.includes('\n  "repo": "Example-Freight/example-app",\n'))
    assert.deepEqual(await loadConfig({ file, viewerLogin: noViewer }), config)
  } finally {
    await cleanup()
  }
})

test('refreshSeconds accepts 60, 120, 300, and 900, and nothing else', () => {
  for (const seconds of [60, 120, 300, 900]) assert.equal(validateConfig({ ...defaultConfig(), refreshSeconds: seconds }).refreshSeconds, seconds)
  for (const seconds of [0, 30, 90, 180, 600, 899, 901, 1800, 3600, -900, 900.5, '900', null]) {
    assert.throws(() => validateConfig({ ...defaultConfig(), refreshSeconds: seconds }), (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.equal(error.message, 'config.refreshSeconds must be one of 60, 120, 300, 900')
      return true
    }, String(seconds))
  }
})

test('a refreshSeconds of 900 saves to the file and loads back as 900', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    await saveConfig(file, { ...defaultConfig(), viewer: 'someone', refreshSeconds: 900 })
    assert.equal(JSON.parse(await readFile(file, 'utf8')).refreshSeconds, 900)
    assert.equal((await readConfig(file)).refreshSeconds, 900)
    assert.equal((await loadConfig({ file, viewerLogin: noViewer })).refreshSeconds, 900)
  } finally {
    await cleanup()
  }
})

test('saveConfig refuses an invalid config and leaves the file alone', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    await writeFile(file, '{}')
    const bad = { ...defaultConfig(), refreshSeconds: 5 } as unknown as ReturnType<typeof defaultConfig>
    await assert.rejects(saveConfig(file, bad), ConfigError)
    assert.equal(await readFile(file, 'utf8'), '{}')
  } finally {
    await cleanup()
  }
})

test('readConfig keeps an empty viewer, as the file stores it', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    assert.equal((await readConfig(file)).viewer, '')
    await writeFile(file, JSON.stringify({ repo: 'octo-example/orbit', viewer: '' }), 'utf8')
    const stored = await readConfig(file)
    assert.equal(stored.repo, 'octo-example/orbit')
    assert.equal(stored.viewer, '')
  } finally {
    await cleanup()
  }
})

test('the toasts list is optional, holds any kind, drops repeats, and leaves the banner list to the kinds a banner has', () => {
  const base = defaultConfig()
  const old = { enabled: true, kinds: ['readyToMerge'] }
  assert.deepEqual(validateConfig({ ...base, notifications: old }).notifications, old, 'an old config loads as it was, with no toasts key')
  const toasting = { ...old, toasts: ['newForReview', 'postBlocked', 'postFailed', 'commandDenied', 'readyToMerge'] }
  assert.deepEqual(validateConfig({ ...base, notifications: { ...toasting, toasts: [...toasting.toasts, 'postBlocked'] } }).notifications, toasting)
  assert.deepEqual(validateConfig({ ...base, notifications: { ...old, toasts: [] } }).notifications, { ...old, toasts: [] })
  assert.throws(() => validateConfig({ ...base, notifications: { ...old, toasts: ['mineReady'] } }), /notifications\.toasts must hold only changesRequested.*commandDenied; got mineReady/)
  assert.throws(() => validateConfig({ ...base, notifications: { ...old, toasts: true } }), /notifications\.toasts must be a list/)
  for (const kind of ['newForReview', 'postBlocked', 'postFailed', 'commandDenied']) {
    assert.throws(() => validateConfig({ ...base, notifications: { enabled: true, kinds: [kind] } }), new RegExp(`notifications\\.kinds must hold only .*; got ${kind}`))
  }
})

test('notifications validate their kinds, drop repeats, and are optional', () => {
  const base = defaultConfig()
  assert.equal('notifications' in validateConfig(base), false)
  const all = ['changesRequested', 'readyToMerge', 'reviewRequested', 'ciFailing', 'runFinished', 'runNeedsInput']
  assert.deepEqual(validateConfig({ ...base, notifications: { enabled: true, kinds: [...all, 'ciFailing'] } }).notifications, { enabled: true, kinds: all })
  assert.deepEqual(validateConfig({ ...base, notifications: { enabled: true, kinds: [] } }).notifications, { enabled: true, kinds: [] })
  assert.throws(() => validateConfig({ ...base, notifications: { enabled: true, kinds: ['mineReady'] } }), /notifications\.kinds must hold only changesRequested.*got mineReady/)
  assert.throws(() => validateConfig({ ...base, notifications: { enabled: true, kinds: [3] } }), /got number/)
  assert.throws(() => validateConfig({ ...base, notifications: { enabled: 'yes', kinds: [] } }), /notifications\.enabled must be true or false/)
  assert.throws(() => validateConfig({ ...base, notifications: { kinds: [] } }), /notifications\.enabled/)
  assert.throws(() => validateConfig({ ...base, notifications: { enabled: true, kinds: [], sound: true } }), /notifications\.sound is not a known setting/)
  assert.throws(() => validateConfig({ ...base, notifications: true }), /config\.notifications must be an object/)
})

test('autoReview is optional: absent means off, and a present one carries every key and no other', () => {
  const base = defaultConfig()
  assert.equal('autoReview' in validateConfig(base), false)
  const auto = defaultAutoReview()
  assert.deepEqual(validateConfig({ ...base, autoReview: auto }).autoReview, auto)
  // the saved file keeps the older keys in their documented order, with this one after them
  assert.deepEqual(Object.keys(validateConfig({ ...base, cloneDir: '~/dev/orbit', autoReview: auto })).slice(-4), ['allowedHosts', 'cloneDir', 'agent', 'autoReview'])
  const refused = (patch: Record<string, unknown>, message: RegExp): void => {
    assert.throws(() => validateConfig({ ...base, autoReview: { ...auto, ...patch } }), message)
  }
  assert.throws(() => validateConfig({ ...base, autoReview: 'on' }), /config\.autoReview must be an object/)
  refused({ extra: 1 }, /autoReview\.extra is not a known setting/)
  for (const key of ['enabled', 'others', 'own', 'dependabot'] as const) {
    refused({ [key]: 'yes' }, new RegExp(`autoReview\\.${key} must be true or false`))
    const { [key]: _gone, ...missing } = auto
    assert.throws(() => validateConfig({ ...base, autoReview: missing }), new RegExp(`autoReview\\.${key} must be true or false`))
  }
  for (const value of [4, 5.5, '15', undefined]) refused({ intervalMinutes: value }, /autoReview\.intervalMinutes must be a whole number of 5 or more/)
  assert.equal(validateConfig({ ...base, autoReview: { ...auto, intervalMinutes: 5 } }).autoReview?.intervalMinutes, 5)
  // concurrency keeps 1 or more; dailyLimit alone takes 0, which means no daily limit
  for (const value of [0, 1.5, '1', 9007199254740992]) refused({ concurrency: value }, /autoReview\.concurrency must be a whole number of 1 or more/)
  assert.equal(validateConfig({ ...base, autoReview: { ...auto, concurrency: 9007199254740991 } }).autoReview?.concurrency, 9007199254740991)
  for (const value of [-1, 1.5, '1', '0', null, 9007199254740992]) refused({ dailyLimit: value }, /autoReview\.dailyLimit must be a whole number of 0 or more/)
  assert.equal(validateConfig({ ...base, autoReview: { ...auto, dailyLimit: 0 } }).autoReview?.dailyLimit, 0)
  assert.equal(validateConfig({ ...base, autoReview: { ...auto, dailyLimit: 9007199254740991 } }).autoReview?.dailyLimit, 9007199254740991)
  const hours = auto.activeHours
  refused({ activeHours: 'always' }, /autoReview\.activeHours must be an object/)
  refused({ activeHours: { ...hours, extra: 1 } }, /autoReview\.activeHours\.extra is not a known setting/)
  refused({ activeHours: { ...hours, days: [] } }, /autoReview\.activeHours\.days must list at least one day/)
  refused({ activeHours: { ...hours, days: ['mon', 'mon'] } }, /autoReview\.activeHours\.days must not repeat a day/)
  refused({ activeHours: { ...hours, days: ['monday'] } }, /autoReview\.activeHours\.days must hold only sun, mon, tue, wed, thu, fri, sat/)
  refused({ activeHours: { ...hours, from: '9:00' } }, /autoReview\.activeHours\.from must be a 24-hour time such as 09:00/)
  refused({ activeHours: { ...hours, to: '24:00' } }, /autoReview\.activeHours\.to must be a 24-hour time such as 09:00/)
  refused({ activeHours: { ...hours, from: '18:00', to: '09:00' } }, /autoReview\.activeHours\.from must be before to/)
  refused({ activeHours: { ...hours, from: '09:00', to: '09:00' } }, /autoReview\.activeHours\.from must be before to/)
  refused({ post: true }, /autoReview\.post must be an object/)
  refused({ post: { others: false } }, /autoReview\.post\.dependabot must be true or false/)
  refused({ post: { others: false, dependabot: false, own: true } }, /autoReview\.post\.own is not a known setting/)
})

test('readConfig keeps a stored autoReview key through a save', async () => {
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    await saveConfig(file, { ...defaultConfig(), autoReview: { ...defaultAutoReview(), enabled: true } })
    assert.equal((await readConfig(file)).autoReview?.enabled, true)
  } finally {
    await cleanup()
  }
})

test('a daily limit is a whole number of 0 or more, where every other cap stays at 1 or more', () => {
  assert.equal(isDailyLimit(0), true)
  assert.equal(isDailyLimit(10), true)
  assert.equal(isDailyLimit(9007199254740991), true)
  for (const value of [-1, 0.5, '0', null, undefined, Number.NaN, 9007199254740992]) assert.equal(isDailyLimit(value), false, String(value))
  assert.equal(isReviewCap(0), false)
  assert.equal(isReviewCap(1), true)
})

test('Concurrent auto-reviews may not exceed maxConcurrentReviews when a config is saved, and a file already over the cap still reads', async () => {
  const base = { ...defaultConfig(), maxConcurrentReviews: 2 }
  const over = { ...base, autoReview: { ...defaultAutoReview(), concurrency: 3 } }
  assert.equal(autoConcurrencyProblem(over), 'autoReview.concurrency must be no more than maxConcurrentReviews (2)')
  assert.equal(autoConcurrencyProblem({ ...base, autoReview: { ...defaultAutoReview(), concurrency: 2 } }), null)
  assert.equal(autoConcurrencyProblem({ ...base, autoReview: { ...defaultAutoReview(), concurrency: 1 } }), null)
  assert.equal(autoConcurrencyProblem(base), null)
  // validateConfig, which runs on every read, does not apply the rule
  assert.equal(validateConfig(over).autoReview?.concurrency, 3)
  const { dir, cleanup } = await tempDir()
  try {
    const file = join(dir, 'config.json')
    await writeFile(file, JSON.stringify(over))
    assert.equal((await readConfig(file)).autoReview?.concurrency, 3)
  } finally {
    await cleanup()
  }
})

test('a review in tandem\'s reviewer timeout and conductor wake are whole numbers in range, absent meaning 30 minutes and 30 seconds', async () => {
  const { conductorSettingsOf } = await import('../src/tandem.ts')
  const base = defaultConfig()
  assert.equal('reviewerTimeoutMinutes' in validateConfig(base), false)
  assert.equal(validateConfig({ ...base, reviewerTimeoutMinutes: 45 }).reviewerTimeoutMinutes, 45)
  assert.equal(validateConfig({ ...base, conductorWakeSeconds: 10 }).conductorWakeSeconds, 10)
  for (const bad of [0, 241, 1.5, '30']) assert.throws(() => validateConfig({ ...base, reviewerTimeoutMinutes: bad }), /config\.reviewerTimeoutMinutes must be a whole number of minutes from 1 to 240/)
  for (const bad of [4, 601, 2.5, null]) assert.throws(() => validateConfig({ ...base, conductorWakeSeconds: bad }), /config\.conductorWakeSeconds must be a whole number of seconds from 5 to 600/)
  // the stall window and the kill grace are fixed; only the timeout and the wake come from the config
  assert.deepEqual(conductorSettingsOf(base), { wakeMs: 30_000, timeoutMs: 30 * 60_000, stallMs: 5 * 60_000, killGraceMs: 10_000 })
  assert.deepEqual(conductorSettingsOf({ ...base, reviewerTimeoutMinutes: 45, conductorWakeSeconds: 10 }), { wakeMs: 10_000, timeoutMs: 45 * 60_000, stallMs: 5 * 60_000, killGraceMs: 10_000 })
})

test('dispatchUrl, the board the release notes link to, is a plain web address kept without its trailing slash, absent when empty, and carried over by the Settings page', async () => {
  const base = { ...defaultConfig(), viewer: 'tester' }
  assert.equal(validateConfig(base).dispatchUrl, undefined)
  assert.equal('dispatchUrl' in validateConfig({ ...base, dispatchUrl: '  ' }), false)
  assert.equal(validateConfig({ ...base, dispatchUrl: ' https://board.example.test/ ' }).dispatchUrl, 'https://board.example.test')
  assert.equal(validateConfig({ ...base, dispatchUrl: 'http://board.example.test:8080/dispatch' }).dispatchUrl, 'http://board.example.test:8080/dispatch')
  for (const bad of [7, 'board.example.test', 'javascript:alert(1)', 'https://board.example.test/?q=1', 'https://board.example.test/#x', 'https://u:p@board.example.test']) {
    assert.throws(() => validateConfig({ ...base, dispatchUrl: bad }), /config\.dispatchUrl must be an http or https address/, String(bad))
  }
  // the Settings page does not edit it, so a save carries over what the file holds
  const { toConfig, toForm } = await import('../public/settings-form.ts')
  const saved = validateConfig({ ...base, dispatchUrl: 'https://board.example.test' })
  assert.equal(toConfig(toForm(saved, () => 'id'), saved).dispatchUrl, 'https://board.example.test')
  assert.equal('dispatchUrl' in toConfig(toForm(base, () => 'id'), base), false)
})
