// test/ui-autoreview-card.test.ts
// the Auto-review pane on the Settings page, driven through the real public/settings.ts against test/fake-dom.ts: posting confirmations, Reset to defaults, the cap rule (Concurrent auto-reviews lives in Reviews), the check interval, a daily limit of 0, the clone folder, and the derived words. Expected values are literals written here
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { installFakeBrowser, press, tick, typeInto } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const settingsHtml = readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8')

type Auto = Record<string, unknown>

const auto = (patch: Auto = {}): Auto => ({
  enabled: true, intervalMinutes: 15, activeHours: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '09:00', to: '18:00' },
  others: true, own: false, dependabot: false, concurrency: 1, dailyLimit: 10, post: { others: false, dependabot: false }, ...patch,
})

// an invented, complete config as the server stores it
const config = (patch: Auto = {}, autoReview: Auto | null = auto()): Record<string, unknown> => ({
  repo: 'octo-example/orbit', viewer: 'vera-quill', people: [], tickets: [], refreshSeconds: 300, idleMinutes: 120, todayStartsAt: 'local', bots: ['dependabot'],
  reportsDir: '~/agents/output', density: 'comfortable', timeFormat: '12h', showAgentColumn: true, maxConcurrentReviews: 2, selfReviewOverCap: false,
  extraReviewInstructions: '', notifications: { enabled: false, kinds: [] }, allowedHosts: ['pit.example.test'], cloneDir: '~/dev/orbit',
  agent: { runner: 'claude', claudeModel: 'sonnet' }, ...(autoReview === null ? {} : { autoReview }), ...patch,
})

const emptyView = (autoReview: Auto | null): Record<string, unknown> => ({ mine: { groups: [] }, others: { groups: [] }, autoReview })

const running = (patch: Auto = {}): Auto => ({
  enabled: true, state: 'idle', nextTickAt: new Date(Date.now() + 600_000).toISOString(), running: 0, queued: 0, startedToday: 3, lastTick: null,
  posting: { others: false, dependabot: false }, sweepHold: null, worktrees: { kept: [], unlisted: [] }, ...patch,
})

type Page = {
  by: (id: string) => FakeElement
  puts: Record<string, unknown>[]
  document: ReturnType<typeof installFakeBrowser>['document']
  save: () => Promise<void>
  focused: () => string
}

let imports = 0
const withCard = async (stored: Record<string, unknown>, check: (page: Page) => Promise<void>, options: { put?: { status: number, body: unknown }, view?: Record<string, unknown> | null } = {}): Promise<void> => {
  const puts: Record<string, unknown>[] = []
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/config' && init?.method === 'PUT') {
      puts.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      const put = options.put ?? { status: 200, body: JSON.parse(String(init.body)) }
      return answer(put.status, put.body)
    }
    if (url === '/api/config') return answer(200, stored)
    if (url === '/api/view' && options.view !== undefined && options.view !== null) return answer(200, options.view)
    return answer(404, {})
  }) as typeof fetch)
  try {
    fake.document.loadPage(settingsHtml)
    imports += 1
    const target = new URL('../public/settings.ts', import.meta.url)
    target.search = `?card=${imports}`
    await import(target.href)
    await settle()
    const by = (id: string): FakeElement => fake.document.getElementById(id) as FakeElement
    await check({
      by,
      puts,
      document: fake.document,
      save: async () => {
        by('settings-form').dispatch('submit')
        await settle()
      },
      focused: () => fake.document.activeElement?.id ?? '',
    })
  } finally {
    fake.restore()
  }
}

const buttonsIn = (slot: FakeElement): FakeElement[] => slot.querySelectorAll('button')

// the posting confirmations and the rule that the same box again dismisses one

// each posting box sits in the Review and Post table with a label of its own, for it, so a click on the label is a click on the box
const labelledBox = (id: string, text: string): RegExp => new RegExp(`<label class="sr-only" for="${id}">${text}</label><input id="${id}" type="checkbox"`)

test('clicking the checkbox again while its posting question is open dismisses it exactly as Cancel does, for both switches, and never confirms', async () => {
  assert.match(settingsHtml, labelledBox('f-autoPostOthers', 'Post reviews of other people\'s PRs'))
  assert.match(settingsHtml, labelledBox('f-autoPostDependabot', 'Post scheduled Dependabot sweeps'))
  for (const [kind, id] of [['others', 'f-autoPostOthers'], ['dependabot', 'f-autoPostDependabot']] as const) {
    await withCard(config(), async (page) => {
      const box = page.by(id)
      const slot = page.by(`auto-post-ask-${kind}`)
      tick(box)
      assert.equal(slot.hidden, false, `${kind}: the question opens`)
      assert.equal(box.checked, false, 'the switch stays off until confirmed')
      assert.equal(page.document.activeElement?.textContent, 'Post as @vera-quill', 'the confirm button takes focus only when opened')
      // the second click on the same box (or its label)
      tick(box)
      assert.equal(slot.hidden, true, `${kind}: the question closes`)
      assert.equal(slot.querySelectorAll('button').length, 0)
      assert.equal(box.checked, false, 'it ends where Cancel leaves it: off')
      assert.equal(page.focused(), id, 'focus returns to the switch, as Cancel does')
      assert.equal(page.by('save-status').textContent, '', 'nothing changed in the form')
      await page.save()
      assert.deepEqual(page.puts, [], 'nothing was confirmed or saved')
      // the question can be opened again afterwards, and a third click closes it again
      tick(box)
      assert.equal(slot.hidden, false)
      tick(box)
      assert.equal(slot.hidden, true)
    })
  }
})

// a click on a label, as far as the fake document can tell it: it loads each element of settings.html flat, so it has no label to click and no activation behavior. The markup is proved from the HTML text (the label is for the box, so a click on the label is a click on the box), and what a browser then does (a click fires on the control, which toggles it and fires change) is written out here; only the page's own handlers are the real code under test
const clickLabelOf = (box: FakeElement): void => {
  box.dispatch('click')
  tick(box)
}

test('clicking the LABEL of an open posting question\'s checkbox dismisses it exactly as Cancel does, for both switches, and never confirms', async () => {
  assert.match(settingsHtml, labelledBox('f-autoPostOthers', 'Post reviews of other people\'s PRs'))
  assert.match(settingsHtml, labelledBox('f-autoPostDependabot', 'Post scheduled Dependabot sweeps'))
  for (const [kind, id] of [['others', 'f-autoPostOthers'], ['dependabot', 'f-autoPostDependabot']] as const) {
    // the reference: what Cancel leaves behind
    let afterCancel: unknown = null
    await withCard(config(), async (page) => {
      tick(page.by(id))
      press(buttonsIn(page.by(`auto-post-ask-${kind}`))[1] as FakeElement)
      await page.save()
      afterCancel = { hidden: page.by(`auto-post-ask-${kind}`).hidden, checked: page.by(id).checked, focused: page.focused(), status: page.by('save-status').textContent, puts: page.puts.length }
    })
    await withCard(config(), async (page) => {
      const box = page.by(id)
      const slot = page.by(`auto-post-ask-${kind}`)
      clickLabelOf(box)
      assert.equal(slot.hidden, false, `${kind}: the first label click opens the question`)
      clickLabelOf(box)
      await page.save()
      assert.notEqual(afterCancel, null)
      assert.deepEqual({ hidden: slot.hidden, checked: box.checked, focused: page.focused(), status: page.by('save-status').textContent, puts: page.puts.length }, afterCancel)
      assert.equal(slot.querySelectorAll('button').length, 0)
      assert.equal(page.puts.length, 0, 'nothing was confirmed or saved')
    })
  }
})

test('Cancel and the confirm button behave as before, and a click on the box after confirming turns the switch off without a question', async () => {
  await withCard(config(), async (page) => {
    const box = page.by('f-autoPostOthers')
    const slot = page.by('auto-post-ask-others')
    tick(box)
    const [confirm, cancel] = buttonsIn(slot)
    assert.equal(confirm?.textContent, 'Post as @vera-quill')
    assert.equal(cancel?.textContent, 'Cancel')
    press(cancel as FakeElement)
    assert.equal(slot.hidden, true)
    assert.equal(box.checked, false)
    assert.equal(page.focused(), 'f-autoPostOthers')
    assert.equal(page.by('save-status').textContent, '')
    // confirming turns it on, and the form is unsaved
    tick(box)
    press(buttonsIn(slot)[0] as FakeElement)
    assert.equal(slot.hidden, true)
    assert.equal(box.checked, true)
    assert.equal(page.by('save-status').textContent, 'Unsaved changes in Auto-review.')
    // turning it off asks nothing
    tick(box)
    assert.equal(slot.hidden, true)
    assert.equal(box.checked, false)
    assert.equal(page.by('save-status').textContent, '')
  })
})

test('a dismissed question leaves no confirmed login behind: the login changing later turns nothing off, and a second box opens only its own question', async () => {
  await withCard(config(), async (page) => {
    const others = page.by('f-autoPostOthers')
    tick(others)
    tick(others)
    typeInto(page.by('f-viewer'), 'ines-hale')
    assert.equal(page.by('f-autoPostOthers-notice').hidden, true, 'no login-changed notice for a switch never confirmed')
    // one question is open at a time: opening the other switch's question replaces the first, as before
    tick(others)
    tick(page.by('f-autoPostDependabot'))
    assert.equal(page.by('auto-post-ask-others').hidden, true)
    assert.equal(page.by('auto-post-ask-dependabot').hidden, false)
  })
})

test('an empty viewer opens no question: the switch stays off, the notice gains a Go to Viewing as link, and nothing takes focus until the link is used', async () => {
  await withCard(config({ viewer: '' }), async (page) => {
    const box = page.by('f-autoPostOthers')
    const before = page.document.activeElement
    tick(box)
    assert.equal(page.by('auto-post-ask-others').hidden, true)
    assert.equal(box.checked, false)
    const notice = page.by('f-autoPostOthers-notice')
    assert.equal(notice.hidden, false)
    assert.equal(notice.textContent, 'Enter a viewer first: the confirmation has to name the account that will post, and an empty viewer does not name one. Go to Viewing as')
    assert.equal(page.document.activeElement, before, 'the notice takes no focus')
    notice.querySelector('a')?.dispatch('click')
    assert.equal(page.focused(), 'f-viewer')
  })
})

// Reset to defaults

test('Reset to defaults in Auto-review sets the schedule, what to review, posting, and the daily limit, saves nothing, is disabled at the defaults, moves focus to the first day, and Discard undoes it', async () => {
  const away = auto({
    enabled: true, intervalMinutes: 30, activeHours: { days: ['sat', 'sun'], from: '07:30', to: '20:00' }, others: false, own: true, dependabot: true,
    concurrency: 2, dailyLimit: 25, post: { others: false, dependabot: false },
  })
  await withCard(config({}, away), async (page) => {
    const reset = page.by('reset-auto-review')
    assert.equal(reset.disabled, false)
    press(reset)
    assert.equal(page.by('f-autoInterval').value, '15')
    assert.equal(page.by('f-autoFrom').value, '09:00')
    assert.equal(page.by('f-autoTo').value, '18:00')
    assert.deepEqual(page.by('auto-days').children.map((chip) => chip.querySelector('input')?.checked), [false, true, true, true, true, true, false])
    assert.deepEqual([page.by('f-autoOthers').checked, page.by('f-autoOwn').checked, page.by('f-autoDependabot').checked], [true, false, false])
    assert.equal(page.by('f-autoDailyLimit').value, '10')
    assert.equal(reset.disabled, true)
    assert.equal(page.focused(), 'f-autoDay-sun')
    assert.equal(page.by('save-status').textContent, 'Unsaved changes in Auto-review.')
    // Concurrent auto-reviews is in Reviews, so this pane's reset leaves it, and the master switch has no default to go back to
    assert.equal(page.by('f-autoConcurrency').value, '2')
    assert.equal(page.by('f-autoEnabled').checked, true, 'the master switch is never reset')
    assert.equal(page.by('f-cloneDir').value, '~/dev/orbit')
    assert.deepEqual(page.puts, [], 'nothing is saved until Save')
    // Discard returns every field to what is saved
    press(page.by('revert'))
    assert.equal(page.by('f-autoInterval').value, '30')
    assert.equal(page.by('f-autoOwn').checked, true)
    assert.equal(page.by('f-autoDailyLimit').value, '25')
    assert.equal(page.by('save-status').textContent, 'Changes discarded.')
  })
})

test('Reset to defaults in Reviews sets Concurrent auto-reviews with the other review settings, and never the clone folder', async () => {
  await withCard(config({ maxConcurrentReviews: 4, showAgentColumn: true, extraReviewInstructions: 'Skip generated files.' }, auto({ concurrency: 3 })), async (page) => {
    press(page.by('reset-reviews'))
    assert.deepEqual([page.by('f-maxConcurrentReviews').value, page.by('f-autoConcurrency').value, page.by('f-showAgentColumn').checked, page.by('f-extraReviewInstructions').value], ['2', '1', false, ''])
    assert.equal(page.by('f-cloneDir').value, '~/dev/orbit')
    assert.equal(page.by('reset-reviews').disabled, true)
    assert.equal(page.focused(), 'f-showAgentColumn')
    assert.equal(page.by('f-autoInterval').value, '15', 'the Auto-review pane is untouched')
    assert.equal(page.by('save-status').textContent, 'Unsaved changes in Reviews.')
  })
})

test('Reset to defaults saves only through Save, and then writes the pane\'s defaults with everything else as it was', async () => {
  await withCard(config({}, auto({ intervalMinutes: 30, dailyLimit: 25, concurrency: 2 })), async (page) => {
    press(page.by('reset-auto-review'))
    await page.save()
    assert.equal(page.puts.length, 1)
    const sent = page.puts[0]?.autoReview as Auto
    assert.equal(sent.intervalMinutes, 15)
    assert.equal(sent.dailyLimit, 10)
    assert.equal(sent.concurrency, 2)
    assert.equal(sent.enabled, true)
  })
})

test('Reset to defaults in Auto-review turns both posting switches off without a question, closes an open one, clears the notices, and can never turn one on', async () => {
  await withCard(config({}, auto({ post: { others: true, dependabot: true } })), async (page) => {
    assert.equal(page.by('reset-auto-review').disabled, false)
    press(page.by('reset-auto-review'))
    assert.deepEqual([page.by('f-autoPostOthers').checked, page.by('f-autoPostDependabot').checked], [false, false])
    assert.equal(page.by('auto-post-ask-others').hidden, true)
    assert.equal(page.by('auto-post-ask-dependabot').hidden, true)
    assert.equal(page.by('reset-auto-review').disabled, true)
    assert.equal(page.by('save-status').textContent, 'Unsaved changes in Auto-review.')
  })
  // with a question open for one switch and the other saved on, Reset closes the question and leaves both off
  await withCard(config({}, auto({ post: { others: false, dependabot: true } })), async (page) => {
    tick(page.by('f-autoPostOthers'))
    assert.equal(page.by('auto-post-ask-others').hidden, false)
    press(page.by('reset-auto-review'))
    assert.equal(page.by('auto-post-ask-others').hidden, true)
    assert.deepEqual([page.by('f-autoPostOthers').checked, page.by('f-autoPostDependabot').checked], [false, false])
  })
  // a form at the defaults has nothing to reset in any pane that has defaults
  // (the invented config's notifications name no banner kinds, which is not the default, so they are left out here)
  await withCard(config({ idleMinutes: 90, showAgentColumn: false, notifications: undefined }, null), async (page) => {
    for (const id of ['reset-general', 'reset-reviews', 'reset-models', 'reset-auto-review', 'reset-notifications']) assert.equal(page.by(id).disabled, true, id)
  })
})

// the cap rule

test('the cap rule shows on Concurrent auto-reviews as either number is typed, counts on the Reviews pane in the sidebar, waits for Save for everything else, and refuses a Save', async () => {
  await withCard(config(), async (page) => {
    const reviewsCount = (): FakeElement | null => page.document.querySelector('.nav-link[data-pane="reviews"] .nav-count')
    assert.equal(reviewsCount()?.hidden, true)
    typeInto(page.by('f-autoConcurrency'), '3')
    const slot = page.by('f-autoConcurrency-error')
    assert.equal(slot.hidden, false)
    assert.equal(slot.textContent, 'Must be no more than Concurrent reviews, which is now 2.')
    assert.equal(page.by('f-autoConcurrency').getAttribute('aria-invalid'), 'true')
    assert.equal(reviewsCount()?.hidden, false, 'the Reviews pane counts the error')
    assert.equal(reviewsCount()?.textContent, '1 problem')
    assert.equal(page.by('form-errors').hidden, true, 'no summary before a Save')
    // the save bar shows for the error, and links it
    assert.equal(page.by('save-bar').hidden, false)
    assert.match(page.by('save-errors').textContent, /^One problem: /)
    // every other check still waits for the first Save
    typeInto(page.by('f-autoFrom'), 'late')
    assert.equal(page.by('f-autoFrom-error').hidden, true)
    typeInto(page.by('f-autoFrom'), '09:00')
    // raising Concurrent reviews clears it, and lowering it brings it back with the value typed
    typeInto(page.by('f-maxConcurrentReviews'), '3')
    assert.equal(slot.hidden, true)
    assert.equal(page.by('f-autoConcurrency').getAttribute('aria-invalid'), null)
    assert.equal(reviewsCount()?.hidden, true)
    assert.equal(page.by('save-errors').hidden, true)
    typeInto(page.by('f-maxConcurrentReviews'), '2')
    assert.equal(slot.textContent, 'Must be no more than Concurrent reviews, which is now 2.')
    await page.save()
    assert.deepEqual(page.puts, [])
    assert.equal(page.by('form-errors').hidden, false)
    // the fake page holds only elements with an id, so the summary names the field by its key here; the real label is pinned in ui-settings.test.ts
    assert.match(page.by('form-errors').textContent, /: Must be no more than Concurrent reviews, which is now 2\./)
    assert.equal(page.by('save-status').textContent, 'Nothing saved yet: fix the fields marked above.')
    // fixing the number lets the Save through
    typeInto(page.by('f-autoConcurrency'), '2')
    await page.save()
    const sent = page.puts as Record<string, unknown>[]
    assert.equal(sent.length, 1)
    assert.equal((sent[0]?.autoReview as Auto).concurrency, 2)
  })
})

test('a Concurrent auto-reviews value saved above the cap shows the error as the page loads, with the number kept, is not an unsaved change, and refuses a Save until fixed', async () => {
  await withCard(config({}, auto({ concurrency: 3 })), async (page) => {
    assert.equal(page.by('f-autoConcurrency').value, '3')
    assert.equal(page.by('f-autoConcurrency-error').textContent, 'Must be no more than Concurrent reviews, which is now 2.')
    assert.equal(page.by('save-status').textContent, '', 'not an unsaved change')
    assert.equal(page.document.querySelector('.nav-link[data-pane="reviews"] .nav-dirty')?.hidden, true, 'no unsaved dot')
    assert.equal(page.by('revert').disabled, true)
    await page.save()
    assert.deepEqual(page.puts, [], 'Save is refused until the person fixes it')
    assert.equal(page.by('f-autoConcurrency').value, '3', 'never lowered for the person')
    // raising Concurrent reviews fixes it
    typeInto(page.by('f-maxConcurrentReviews'), '3')
    assert.equal(page.by('f-autoConcurrency-error').hidden, true)
    await page.save()
    assert.equal(page.puts.length, 1)
  })
})

test('the server\'s refusal of the cap rule lands on Concurrent auto-reviews, and its link in the summary opens the Reviews pane at the field', async () => {
  const refusal = { status: 400, body: { error: 'autoReview.concurrency must be no more than maxConcurrentReviews (2)' } }
  await withCard(config(), async (page) => {
    typeInto(page.by('f-autoDailyLimit'), '5')
    await page.save()
    assert.equal(page.by('f-autoConcurrency-error').textContent, 'Must be no more than maxConcurrentReviews (2).')
    assert.equal(page.by('save-status').textContent, 'Nothing saved: Pit View refused the settings.')
    assert.equal(page.by('f-autoConcurrency').getAttribute('aria-invalid'), 'true')
    const link = page.by('form-errors').querySelector('a') as FakeElement
    assert.equal(link.getAttribute('href'), '#reviews/f-autoConcurrency')
    link.dispatch('click')
    assert.equal(page.by('pane-reviews').hidden, false)
    assert.equal(page.by('pane-auto-review').hidden, true)
    assert.equal(page.focused(), 'f-autoConcurrency')
  }, { put: refusal })
  await withCard(config(), async (page) => {
    typeInto(page.by('f-autoDailyLimit'), '5')
    await page.save()
    assert.equal(page.by('f-autoDailyLimit-error').textContent, 'Must be a whole number of 0 or more.')
    assert.equal(page.document.querySelector('.nav-link[data-pane="auto-review"] .nav-count')?.textContent, '1 problem')
  }, { put: { status: 400, body: { error: 'autoReview.dailyLimit must be a whole number of 0 or more' } } })
})

// the daily limit

test('a daily limit of 0 is valid, saves as 0, and reads no daily limit in the Now line', async () => {
  await withCard(config({}, auto({ dailyLimit: 0 })), async (page) => {
    assert.equal(page.by('f-autoDailyLimit').value, '0')
    assert.equal(page.by('auto-now-meta').textContent.startsWith('3 runs started today · no daily limit · posting off'), true)
    assert.equal(page.by('save-status').textContent, '')
    typeInto(page.by('f-autoConcurrency'), '2')
    await page.save()
    assert.equal((page.puts[0]?.autoReview as Auto).dailyLimit, 0)
    assert.equal(page.by('f-autoDailyLimit-error').hidden, true)
  }, { view: emptyView(running()) })
  await withCard(config(), async (page) => {
    typeInto(page.by('f-autoDailyLimit'), '0')
    await page.save()
    assert.equal((page.puts[0]?.autoReview as Auto).dailyLimit, 0)
    typeInto(page.by('f-autoDailyLimit'), '-1')
    await page.save()
    assert.equal(page.by('f-autoDailyLimit-error').textContent, 'Use a whole number of 0 or more.')
  })
})

// the Check every dropdown

test('Check every offers the four choices with 15 minutes (default) selected, and writes the chosen number', async () => {
  await withCard(config(), async (page) => {
    const select = page.by('f-autoInterval')
    assert.deepEqual(select.querySelectorAll('option').map((option) => [option.getAttribute('value'), option.textContent]), [
      ['5', '5 minutes'], ['15', '15 minutes (default)'], ['30', '30 minutes'], ['60', '1 hour'],
    ])
    assert.equal(select.value, '15')
    assert.equal(page.by('f-autoInterval-legacy').hidden, true)
    select.value = '60'
    select.dispatch('change')
    assert.match(page.by('schedule-summary').textContent, /^Checks every hour, Monday to Friday, from 9:00 AM until 6:00 PM, in this computer's time zone \(.+\)\. The last check starts before 6:00 PM\.$/)
    await page.save()
    assert.equal((page.puts[0]?.autoReview as Auto).intervalMinutes, 60)
  })
})

test('a saved check interval that is not a listed choice is shown selected as an extra marked option with an amber note, is no error, is saved back unchanged, and goes once another value is saved', async () => {
  await withCard(config({}, auto({ intervalMinutes: 10 })), async (page) => {
    const select = page.by('f-autoInterval')
    assert.deepEqual(select.querySelectorAll('option').map((option) => option.textContent), ['5 minutes', '10 minutes (saved, not a listed choice)', '15 minutes (default)', '30 minutes', '1 hour'])
    assert.equal(select.value, '10')
    const note = page.by('f-autoInterval-legacy')
    assert.equal(note.hidden, false)
    assert.equal(note.textContent, 'Saved as 10 minutes, which is not one of the choices. It keeps working as saved; pick a choice to change it.')
    assert.equal(select.getAttribute('aria-describedby'), 'f-autoInterval-legacy')
    assert.equal(page.by('f-autoInterval-error').hidden, true)
    assert.equal(page.by('save-status').textContent, '')
    assert.match(page.by('schedule-summary').textContent, /^Checks every 10 minutes,/)
    // changing something else writes the interval back as it was
    typeInto(page.by('f-autoDailyLimit'), '12')
    await page.save()
    assert.equal((page.puts[0]?.autoReview as Auto).intervalMinutes, 10)
    assert.equal(select.querySelectorAll('option').length, 5, 'still the saved value')
  })
  await withCard(config({}, auto({ intervalMinutes: 10 })), async (page) => {
    const select = page.by('f-autoInterval')
    select.value = '30'
    select.dispatch('change')
    assert.equal(page.by('f-autoInterval-legacy').hidden, true)
    assert.equal(select.querySelectorAll('option').length, 5, 'the option stays offered until another value is saved')
    await page.save()
    assert.equal((page.puts[0]?.autoReview as Auto).intervalMinutes, 30)
    assert.deepEqual(select.querySelectorAll('option').map((option) => option.textContent), ['5 minutes', '15 minutes (default)', '30 minutes', '1 hour'])
  })
})

// the days

test('the days are seven chips, Sunday first, each named by its full day, and the saved days are ticked', async () => {
  await withCard(config(), async (page) => {
    const chips = page.by('auto-days').children
    assert.deepEqual(chips.map((chip) => chip.textContent), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'])
    assert.deepEqual(chips.map((chip) => chip.querySelector('input')?.getAttribute('aria-label')), ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'])
    assert.deepEqual(chips.map((chip) => chip.querySelector('input')?.checked), [false, true, true, true, true, true, false])
    // adding Sunday reads Sunday to Friday and is written Sunday first
    tick(page.by('f-autoDay-sun'))
    assert.match(page.by('schedule-summary').textContent, /^Checks every 15 minutes, Sunday to Friday, from/)
    await page.save()
    assert.deepEqual((page.puts[0]?.autoReview as { activeHours: { days: string[] } }).activeHours.days, ['sun', 'mon', 'tue', 'wed', 'thu', 'fri'])
  })
  // a saved Monday-first list is not an unsaved change
  await withCard(config({}, auto({ activeHours: { days: ['mon', 'sun'], from: '09:00', to: '18:00' } })), async (page) => {
    assert.equal(page.by('save-status').textContent, '')
  })
})

// the clone folder in the Reviews pane

test('a clone folder error reaches the field in the Reviews pane, from the page\'s check and from the server, and the Auto-review pane shows the path or an amber warning', async () => {
  await withCard(config(), async (page) => {
    assert.match(page.by('clone-ref').textContent, /^Each run works in its own worktree of ~\/dev\/orbit, never in the checkout itself\. Change in Reviews$/)
    assert.equal(page.by('clone-ref').querySelector('a')?.getAttribute('href'), '#reviews/f-cloneDir')
    typeInto(page.by('f-cloneDir'), 'dev/orbit')
    assert.match(page.by('clone-ref').textContent, /dev\/orbit/)
    await page.save()
    assert.deepEqual(page.puts, [])
    assert.equal(page.by('f-cloneDir-error').textContent, 'Give an absolute path or a path under ~, such as ~/dev/orbit.')
    assert.equal(page.by('f-cloneDir').getAttribute('aria-invalid'), 'true')
    assert.match(page.by('form-errors').textContent, /: Give an absolute path or a path under ~, such as ~\/dev\/orbit\./)
    typeInto(page.by('f-cloneDir'), '')
    assert.equal(page.by('clone-ref').textContent, 'No clone folder is set, so no auto-review run can start. Set it in Reviews')
    page.by('pane-auto-review').hidden = true
    page.by('clone-ref').querySelector('a')?.dispatch('click')
    assert.equal(page.by('pane-reviews').hidden, false, 'the link opens Reviews')
    assert.equal(page.focused(), 'f-cloneDir')
  })
  await withCard(config(), async (page) => {
    typeInto(page.by('f-cloneDir'), '~/dev/other')
    await page.save()
    assert.equal(page.by('f-cloneDir-error').textContent, 'Must be an absolute path or one under ~.')
  }, { put: { status: 400, body: { error: 'config.cloneDir must be an absolute path or one under ~' } } })
})

// the words the card derives

test('Posts as follows the Viewing as field as typed, the link moves focus only when used, and a switch on for an unticked kind is called inert', async () => {
  await withCard(config({}, auto({ others: false, post: { others: true, dependabot: false } })), async (page) => {
    const posting = page.by('posting-as')
    assert.equal(posting.textContent, 'Posts as @vera-quill, the Viewing as login above. Change')
    typeInto(page.by('f-viewer'), 'ines-hale')
    assert.equal(posting.textContent, 'Posts as @ines-hale, the Viewing as login above. Change')
    typeInto(page.by('f-viewer'), '')
    assert.equal(posting.textContent, 'Posts as the Viewing as login, which is empty. Set Viewing as')
    assert.notEqual(page.focused(), 'f-viewer')
    posting.querySelector('a')?.dispatch('click')
    assert.equal(page.focused(), 'f-viewer')
    assert.equal(page.by('pane-general').hidden, false, 'Viewing as is in General')
    assert.equal(page.by('f-autoPostOthers-inert').hidden, false)
    assert.equal(page.by('f-autoPostOthers-inert').textContent, 'Review is not ticked for other people\'s PRs, so nothing posts until it is.')
    assert.equal(page.by('f-autoPostDependabot-inert').hidden, true)
    tick(page.by('f-autoOthers'))
    assert.equal(page.by('f-autoPostOthers-inert').hidden, true)
  })
})

test('the instructions reference line follows the Standing instructions field and links to it', async () => {
  await withCard(config(), async (page) => {
    const line = page.by('instructions-ref')
    assert.equal(line.textContent, 'Reviews of people\'s PRs use your standing instructions: none set. The Dependabot sweep never does. Edit in Reviews')
    typeInto(page.by('f-extraReviewInstructions'), 'Skip generated files.')
    assert.equal(line.textContent, 'Reviews of people\'s PRs use your standing instructions: “Skip generated files.”. The Dependabot sweep never does. Edit in Reviews')
    assert.equal(line.querySelector('a')?.getAttribute('href'), '#reviews/f-extraReviewInstructions')
    line.querySelector('a')?.dispatch('click')
    assert.equal(page.focused(), 'f-extraReviewInstructions')
  })
})

test('the Now line reads the saved settings and the scheduler\'s view, says so while the form has unsaved changes, and says when there is no autoReview key or no view', async () => {
  await withCard(config(), async (page) => {
    assert.match(page.by('auto-now-text').textContent, /^On · next /)
    assert.equal(page.by('auto-now-meta').textContent.startsWith('3 of 10 runs started today · posting off · as of '), true)
    assert.equal(page.by('auto-now').dataset.tone, 'normal')
    assert.equal(page.by('auto-now-unsaved').hidden, true)
    typeInto(page.by('f-autoDailyLimit'), '4')
    assert.equal(page.by('auto-now-unsaved').hidden, false)
    assert.equal(page.by('auto-now-unsaved').textContent, 'This line reads the saved settings. Your changes apply once you save.')
    assert.equal(page.by('auto-now-meta').textContent.startsWith('3 of 10 runs'), true, 'still the saved limit')
  }, { view: emptyView(running()) })
  await withCard(config({}, auto({ enabled: false })), async (page) => {
    assert.equal(page.by('auto-now-text').textContent, 'Off')
  }, { view: emptyView(running({ enabled: false, state: 'off', nextTickAt: null })) })
  await withCard(config({}, auto({ post: { others: true, dependabot: false } })), async (page) => {
    assert.equal(page.by('auto-now').dataset.tone, 'warn')
    assert.equal(page.by('auto-now-text').textContent, 'Skipped: gh login differs from viewer')
    assert.equal(page.by('auto-now-fix').hidden, false)
    assert.equal(page.by('auto-now-fix').textContent, 'Every check skips until gh is signed in as @vera-quill.')
    assert.match(page.by('auto-now-meta').textContent, /posts other people's PRs as @vera-quill/)
  }, { view: emptyView(running({ state: 'blocked', lastTick: { at: new Date().toISOString(), state: 'skipped', skipReason: 'identityMismatch', queued: null } })) })
  await withCard(config({}, null), async (page) => {
    assert.equal(page.by('auto-now-text').textContent, 'Not set up')
    assert.equal(page.by('auto-now-meta').textContent, 'These are the defaults; nothing is saved until you change one and save.')
  }, { view: emptyView(null) })
  await withCard(config(), async (page) => {
    assert.equal(page.by('auto-now-text').textContent, 'Status unavailable')
  })
})

test('a saved 24 hour format is read as the page loads, so the Now line and the schedule summary are 24 hour from the first paint, and saving 12 hour rewrites them at once', async () => {
  await withCard(config({ timeFormat: '24h' }), async (page) => {
    assert.equal(page.by('f-timeFormat').value, '24h')
    assert.match(page.by('auto-now-text').textContent, /^On · next (?:[A-Z][a-z]{2} )?\d{2}:\d{2}$/)
    assert.match(page.by('auto-now-meta').textContent, /^3 of 10 runs started today · posting off · as of \d{2}:\d{2}$/)
    assert.match(page.by('schedule-summary').textContent, /, from 09:00 until 18:00, .* The last check starts before 18:00\.$/)
    const select = page.by('f-timeFormat')
    select.value = '12h'
    select.dispatch('change')
    assert.match(page.by('auto-now-meta').textContent, /as of \d{2}:\d{2}$/, 'the page reads the saved format until the save')
    await page.save()
    assert.equal(page.puts[0]?.timeFormat, '12h')
    assert.match(page.by('save-status').textContent, /^Saved at \d{1,2}:\d{2} [AP]M\./)
    assert.match(page.by('auto-now-text').textContent, /^On · next (?:[A-Z][a-z]{2} )?\d{1,2}:\d{2} [AP]M$/)
    assert.match(page.by('auto-now-meta').textContent, /as of \d{1,2}:\d{2} [AP]M$/)
    assert.match(page.by('schedule-summary').textContent, /, from 9:00 AM until 6:00 PM, .* The last check starts before 6:00 PM\.$/)
  }, { view: emptyView(running()) })
  // the next page to load reads its own saved format, not what an earlier page left behind
  await withCard(config(), async (page) => {
    assert.match(page.by('auto-now-meta').textContent, /as of \d{1,2}:\d{2} [AP]M$/)
  }, { view: emptyView(running()) })
})

test('the Now line is not a live region, and the page stores nothing in the browser, not even which pane is open', () => {
  assert.doesNotMatch(settingsHtml.slice(settingsHtml.indexOf('id="auto-now"'), settingsHtml.indexOf('Review PRs automatically')), /aria-live|role="status"/)
  const source = readFileSync(new URL('../public/settings.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /localStorage|sessionStorage/)
})
