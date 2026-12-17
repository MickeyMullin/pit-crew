// test/ui-models-slots.test.ts
// the Models card's slot pickers as manual starts read them (section 6 of DESIGN.md, Settings page): a Hermes model can be picked only while Hermes can run, and the card says why not; the review pair's primary says it is what a single-runner start uses, and an unset review primary or stack slot says a start uses the fallbacks; beside each sits what a start would use, from the server; and the fallbacks in the agent settings are shown, labeled as such. The pure parts are checked here and the page's wiring is pinned in its source
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { addCustomRow, asReadLine, choicesNeedRedraw, editRow, fallbackChoices, fallbackLines, hermesLine, modelsSetting, removeRow, setFallback, setSlot, slotChoices, slotControls, slotNotes, slotOf, toModelsForm, unsetLabel } from '../public/models-form.ts'
import type { ModelsRead } from '../public/models-form.ts'
import { choiceField, slotNoteElements } from '../public/modelsview.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const publicFile = (name: string): Promise<string> => readFile(join(import.meta.dirname, '..', 'public', name), 'utf8')

const ids = (): (() => string) => {
  let count = 0
  return () => `r${++count}`
}
const control = (field: string) => slotControls.find((candidate) => candidate.field === field) as (typeof slotControls)[number]
const unavailable = { available: false, reason: 'the Hermes profile\'s .env, ~/.hermes/profiles/pitview/.env, does not set the OpenRouter credential' }
const available = { available: true, reason: null }
const primaryNote = 'What a review, re-review, or self-review uses, on one runner, or as the two reviewers of a review in tandem you start, the primary as the first and the secondary below as the second, on any runner.'

test('while Hermes is unavailable a slot cannot be set to a Hermes model: each is offered disabled and marked, except one the slot already holds, which stays chosen so a save keeps it', () => {
  const form = toModelsForm(undefined, ids())
  const closed = slotChoices(form, '', 'sonnet', unavailable)
  const hermes = closed.filter((choice) => ['deepseek-flash', 'kimi-code', 'qwen-coder-flash'].includes(choice.value))
  assert.deepEqual(hermes.map((choice) => [choice.value, choice.label, choice.disabled]), [
    ['deepseek-flash', 'deepseek-flash (Hermes unavailable)', true], ['kimi-code', 'kimi-code (Hermes unavailable)', true], ['qwen-coder-flash', 'qwen-coder-flash (Hermes unavailable)', true],
  ])
  assert.ok(closed.filter((choice) => !hermes.includes(choice)).every((choice) => choice.disabled !== true))
  const held = slotChoices(form, 'kimi-code', 'sonnet', unavailable).find((choice) => choice.value === 'kimi-code')
  assert.deepEqual([held?.label, held?.disabled], ['kimi-code (Hermes unavailable)', undefined])
  // an owner's own Hermes entry is a Hermes model too
  const own = (['entryId', 'runner', 'provider', 'model'] as const).reduce((current, key) => editRow(current, 'c1', key, { entryId: 'mine', runner: 'hermes', provider: 'openrouter', model: 'vendor/model-x' }[key]), addCustomRow(form, 'c1'))
  assert.equal(slotChoices(own, '', 'sonnet', unavailable).find((choice) => choice.value === 'mine')?.disabled, true)
  // available, or not yet read, every model is offered as before
  assert.ok(slotChoices(form, '', 'sonnet', available).every((choice) => choice.disabled !== true))
  assert.ok(slotChoices(form, '', 'sonnet').every((choice) => choice.disabled !== true))
  // the pinned fallback is no slot a start reads, so it keeps every model
  assert.ok(fallbackChoices(form, '').every((choice) => choice.disabled !== true))
})

test('every slot and the fallback offer the three Gemini models, enabled whether or not Hermes can run, and none is the default of a slot or the fallback', () => {
  const form = toModelsForm(undefined, ids())
  const gemini = ['gemini-4-neon-medium', 'gemini-4-carbon-medium', 'gemini-4-hydrogen-medium']
  for (const hermes of [unavailable, available, null]) {
    const offered = slotChoices(form, '', 'sonnet', hermes).filter((choice) => gemini.includes(choice.value))
    assert.deepEqual(offered.map((choice) => [choice.value, choice.disabled === true]), gemini.map((id) => [id, false]))
  }
  assert.deepEqual(fallbackChoices(form, '').filter((choice) => gemini.includes(choice.value)).map((choice) => choice.value), gemini)
  for (const slot of slotControls) assert.ok(!gemini.includes(slot.defaultId), slot.field)
  // the stored setting stays empty: offering them changes no slot and no fallback
  assert.equal(modelsSetting(form), undefined)
})

test('the card says why Hermes models cannot be chosen, and says nothing while they can', () => {
  assert.equal(hermesLine({ hermes: unavailable } as ModelsRead), 'Hermes models cannot be chosen for a slot now: the Hermes profile\'s .env, ~/.hermes/profiles/pitview/.env, does not set the OpenRouter credential.')
  assert.equal(hermesLine({ hermes: available } as ModelsRead), null)
  assert.equal(hermesLine(null), null)
})

test('a disabled choice is drawn as a disabled option, so the picker refuses it', () => {
  const fake = installFakeBrowser((async () => new Response('{}')) as typeof fetch)
  try {
    const form = toModelsForm(undefined, ids())
    const field = choiceField({ field: 'models.slots.stack', label: 'Stack review', value: '', choices: slotChoices(form, '', 'sonnet', unavailable), onChange: () => {}, asRead: 'sonnet', warnings: [] }) as unknown as FakeElement
    const options = field.querySelectorAll('option')
    assert.equal(options.find((option) => option.getAttribute('value') === 'kimi-code')?.getAttribute('disabled') !== null, true)
    assert.equal(options.find((option) => option.getAttribute('value') === 'opus')?.getAttribute('disabled') ?? null, null)
  } finally {
    fake.restore()
  }
})

test('the review pair\'s primary says it is what a single-runner start uses, the stack slot says what reads it, and an unset one of them says a start uses the fallbacks', () => {
  const form = toModelsForm(undefined, ids())
  const primary = control('models.slots.review.0')
  const stack = control('models.slots.stack')
  assert.equal(unsetLabel(form, primary), 'Not set: a start uses the fallbacks')
  assert.equal(unsetLabel(form, stack), 'Not set: a start uses the fallbacks')
  assert.equal(unsetLabel(form, control('models.slots.sweep')), 'Not set: a start uses the fallbacks')
  assert.equal(slotChoices(form, '', 'sonnet', null, unsetLabel(form, stack))[0]?.label, 'Not set: a start uses the fallbacks')
  // the secondary and the auto-review slots keep the built-in default they stand for
  for (const field of ['models.slots.review.1', 'models.slots.autoReviewHuman.0', 'models.slots.autoReviewBot']) assert.equal(unsetLabel(form, control(field)), `Built-in default (${control(field).defaultId})`, field)
  // a pair is saved as two ids, so with the secondary set an unset primary is saved as its built-in default and is labeled so
  const withSecondary = setSlot(form, control('models.slots.review.1'), 'opus')
  assert.equal(unsetLabel(withSecondary, primary), 'Built-in default (sonnet)')
  assert.deepEqual(modelsSetting(withSecondary), { slots: { review: ['sonnet', 'opus'] } })
  assert.equal(slotOf(withSecondary, primary), '')
  const notes = slotNotes(primary, null)
  assert.equal(notes.note, primaryNote)
  assert.equal(slotNotes(stack, null).note, 'What a stack review uses.')
  assert.equal(slotNotes(control('models.slots.sweep'), null).note, 'What a Dependabot sweep you start uses. A sweep the scheduler starts does not read this slot.')
  assert.deepEqual(slotNotes(control('models.slots.review.1'), null), { note: null, uses: null, tandem: null, notice: null })
})

test('beside the review primary and the stack slot is what a start would use now and where it comes from, with the reason a slot is not used', () => {
  const view = {
    starts: {
      review: { text: 'Haiku (Claude Code), the fallback in the agent settings', source: 'fallback', notice: 'The review slot names ghost, which is not in the model registry, so a start does not use it.' },
      stack: { text: 'Opus (Claude Code), from the stack review slot', source: 'slot', notice: null },
      sweep: { text: 'gpt-6.1-sol (Codex), from the Dependabot sweep slot', source: 'slot', notice: null },
      tandem: { text: 'Primary: Haiku (Claude Code), the fallback in the agent settings · Secondary: gpt-6.1-terra (Codex), from the review slot · Consolidator: Sonnet (Claude Code), from the consolidator slot', source: 'fallback', notice: 'The review slot names ghost, which is not in the model registry, so a start does not use it.' },
    },
  } as unknown as ModelsRead
  assert.deepEqual(slotNotes(control('models.slots.review.0'), view), {
    note: primaryNote,
    uses: 'A start uses: Haiku (Claude Code), the fallback in the agent settings',
    tandem: 'A tandem start uses: Primary: Haiku (Claude Code), the fallback in the agent settings · Secondary: gpt-6.1-terra (Codex), from the review slot · Consolidator: Sonnet (Claude Code), from the consolidator slot',
    notice: 'The review slot names ghost, which is not in the model registry, so a start does not use it.',
  })
  assert.deepEqual(slotNotes(control('models.slots.stack'), view), { note: 'What a stack review uses.', uses: 'A start uses: Opus (Claude Code), from the stack review slot', tandem: null, notice: null })
  assert.deepEqual(slotNotes(control('models.slots.sweep'), view), { note: 'What a Dependabot sweep you start uses. A sweep the scheduler starts does not read this slot.', uses: 'A start uses: gpt-6.1-sol (Codex), from the Dependabot sweep slot', tandem: null, notice: null })
})

test('the fallbacks in the agent settings are shown, labeled as fallbacks, as the config holds them', () => {
  assert.deepEqual(fallbackLines({ runner: 'claude', claudeModel: 'sonnet' }), ['Runner: Claude Code', 'Claude Code model: sonnet', 'Codex model: Codex default'])
  assert.deepEqual(fallbackLines({ runner: 'codex', claudeModel: 'opus', codexModel: 'gpt-6.1-terra' }), ['Runner: Codex', 'Claude Code model: opus', 'Codex model: gpt-6.1-terra'])
  // a config served without them shows no line rather than a guess
  assert.deepEqual(fallbackLines(undefined), [])
})

test('the page draws the Hermes line, the fallbacks, and each slot\'s notes, and the hint says which starts read which slot', async () => {
  const html = await publicFile('settings.html')
  const card = html.slice(html.indexOf('<section id="pane-models"'), html.indexOf('<section id="pane-auto-review"'))
  assert.match(card, /<p id="models-hermes" class="hint warn-text" hidden><\/p>/)
  assert.match(card, /<span class="field-label">Fallbacks <span class="readonly-tag">read-only<\/span><\/span>/)
  assert.match(card, /<ul id="models-agent-fallbacks" class="status-box mono"><\/ul>/)
  // the pane's lede says a start's pick wins, and the hint which starts read which slot
  assert.match(card, /<p class="pane-lede">Which model each kind of run uses\. A pick on a start's confirmation overrides it for that run\.<\/p>/)
  const hint = html.slice(html.indexOf('id="models-hint"'), html.indexOf('</p>', html.indexOf('id="models-hint"'))).replace(/<[^>]+>/g, '')
  assert.match(hint, /A review, re-review, or self-review takes the review pair's primary, or in tandem both, with the consolidator slot merging; a stack review takes the stack slot, and a sweep you start the sweep slot\./)
  assert.match(hint, /An unset or unusable slot leaves a start on the fallbacks, under How a model is chosen/)
  const source = await publicFile('settings.ts')
  assert.match(source, /choices: slotChoices\(form\.models, slotOf\(form\.models, control\), control\.defaultId, modelsView\?\.hermes \?\? null, unsetLabel\(form\.models, control\)\)/)
  assert.match(source, /extra: slotNoteElements\(slotNotes\(control, modelsView\)\)/)
  assert.match(source, /hermesLine\(modelsView\)/)
  assert.match(source, /fallbackLines\(page\.saved\.agent\)/)
})

test('the As read line follows the form as it is edited: the picked registry entry\'s runner, provider, and model, each side of a pair alone, and for an unset control what it falls back on', () => {
  const agent = { runner: 'claude' as const, claudeModel: 'haiku' }
  const form = toModelsForm(undefined, ids())
  // unset: a slot a start reads uses the fallbacks; any other control its built-in default
  assert.equal(asReadLine(form, 'models.slots.review.0', agent), 'not set, so a start uses the fallbacks (Claude Code, model haiku)')
  assert.equal(asReadLine(form, 'models.slots.sweep', { runner: 'codex', claudeModel: 'haiku' }), 'not set, so a start uses the fallbacks (Codex, model Codex default)')
  assert.equal(asReadLine(form, 'models.slots.review.1', agent), 'not set, so the built-in default is used: gpt-6.1-terra (runner codex, provider openai, model gpt-6.1-terra)')
  assert.equal(asReadLine(form, 'models.fallback', agent), 'not set, so the built-in default is used: kimi-code (runner hermes, provider openrouter, model moonshotai/kimi-k2.7-code)')
  // a choice changed before saving shows the entry it now names, at once, and each side of a pair is its own
  const picked = setSlot(setSlot(form, control('models.slots.review.0'), 'opus'), control('models.slots.review.1'), 'gpt-6.1-sol')
  assert.equal(asReadLine(picked, 'models.slots.review.0', agent), 'opus (runner claude, provider anthropic, model opus)')
  assert.equal(asReadLine(picked, 'models.slots.review.1', agent), 'gpt-6.1-sol (runner codex, provider openai, model gpt-6.1-sol)')
  assert.equal(asReadLine(setFallback(form, 'deepseek-flash'), 'models.fallback', agent), 'deepseek-flash (runner hermes, provider openrouter, model ~deepseek/deepseek-flash-latest)')
  // with the secondary set, an unset primary is saved as its built-in default, and says so
  assert.equal(asReadLine(setSlot(form, control('models.slots.review.1'), 'opus'), 'models.slots.review.0', agent), 'not set, so the built-in default is used: sonnet (runner claude, provider anthropic, model sonnet)')
  // a row the owner is editing: its new model shows as it is typed, and once its id no longer matches the id a slot names, that slot says so
  const own = addCustomRow(form, 'mine-row')
  const typed = editRow(editRow(editRow(editRow(own, 'mine-row', 'entryId', 'mine'), 'mine-row', 'runner', 'codex'), 'mine-row', 'provider', 'openai'), 'mine-row', 'model', 'gpt-6.1-sol')
  const chosen = setSlot(typed, control('models.slots.stack'), 'mine')
  assert.equal(asReadLine(chosen, 'models.slots.stack', agent), 'mine (runner codex, provider openai, model gpt-6.1-sol)')
  assert.equal(asReadLine(editRow(chosen, 'mine-row', 'model', 'gpt-6.1-terra'), 'models.slots.stack', agent), 'mine (runner codex, provider openai, model gpt-6.1-terra)')
  assert.equal(asReadLine(editRow(chosen, 'mine-row', 'entryId', 'mine2'), 'models.slots.stack', agent), 'mine is not in the registry as edited, so a start uses the fallbacks (Claude Code, model haiku)')
  assert.equal(asReadLine(editRow(chosen, 'mine-row', 'model', ''), 'models.slots.stack', agent), 'mine is not in the registry as edited, so a start uses the fallbacks (Claude Code, model haiku)')
  assert.equal(asReadLine(removeRow(setSlot(chosen, control('models.slots.autoReviewBot'), 'mine'), 'mine-row'), 'models.slots.autoReviewBot', agent), 'mine is not in the registry as edited, so the built-in default is used: sonnet (runner claude, provider anthropic, model sonnet)')
  // with no agent settings served, an unset start slot names no fallback model rather than a guess
  assert.equal(asReadLine(form, 'models.slots.stack', undefined), 'not set, so a start uses the fallbacks')
})

test('the page draws the As read line from the form, and draws it again after every choice and every edit of a registry row', async () => {
  const source = await publicFile('settings.ts')
  assert.match(source, /asRead: asReadLine\(form\.models, control\.field, saved\.agent\)/)
  assert.match(source, /asRead: asReadLine\(form\.models, 'models\.fallback', saved\.agent\)/)
  assert.match(source, /page\.form\.models = setSlot\(before, control, value\)\n[\s\S]{0,900}?\n\s+refreshAsRead\(\)/)
  assert.match(source, /page\.form\.models = setFallback\(before, value\)\n[\s\S]{0,300}?\n\s+refreshAsRead\(\)/)
  assert.match(source, /page\.form\.models = editRow\(before, rowId, field, value\)[\s\S]{0,900}refreshAsRead\(\)/)
})

test('the Models pane says beside the registry what a Built-in row is', async () => {
  const html = await publicFile('settings.html')
  const card = html.slice(html.indexOf('<section id="pane-models"'), html.indexOf('<section id="pane-auto-review"'))
  const note = /<p id="models-builtin-note" class="hint">([^<]+)<\/p>/.exec(card)?.[1] ?? ''
  assert.equal(note, 'Built-in: ships with Pit View and cannot be edited or removed, because the pinned fallback and the slot defaults depend on it; a custom row may restate it exactly.')
  assert.ok(card.indexOf('id="models-builtin-note"') < card.indexOf('id="models-registry"'))
})

test('the review primary\'s notes put what a tandem start would use on a line of its own, between what a start would use and the amber notice', () => {
  const fake = installFakeBrowser((async () => new Response('{}')) as typeof fetch)
  try {
    const notes = { note: 'What it reads.', uses: 'A start uses: Opus (Claude Code), from the review slot', tandem: 'A tandem start uses: Primary: Opus (Claude Code), from the review slot · Secondary: gpt-6.1-terra (Codex), from the review slot · Consolidator: Sonnet (Claude Code), from the consolidator slot', notice: 'Why not.' }
    const lines = slotNoteElements(notes) as unknown as FakeElement[]
    assert.deepEqual(lines.map((line) => [line.className, line.textContent]), [
      ['hint', 'What it reads.'], ['hint mono', notes.uses], ['hint mono', notes.tandem], ['hint warn-text', 'Why not.'],
    ])
    assert.equal(slotNoteElements({ ...notes, tandem: null }).length, 3)
  } finally {
    fake.restore()
  }
})

test('the slot choices are drawn again when a row\'s runner changes, when a slot moves off a Hermes model it held while Hermes is unavailable, and when a pair\'s secondary changes the primary\'s unset label', async () => {
  const loon = { id: 'loon', runner: 'codex', provider: 'acme', model: 'loon-x' }
  const custom = toModelsForm({ registry: [{ id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus' }, loon] }, ids())
  const loonRow = custom.registry.find((row) => row.entryId === 'loon')?.rowId as string
  // a runner changed on a valid row keeps its id, but a Hermes model is disabled while Hermes is unavailable, so the gating changes with the runner
  const hermesRow = editRow(custom, loonRow, 'runner', 'hermes')
  assert.equal(choicesNeedRedraw(custom, hermesRow), true)
  assert.equal(choicesNeedRedraw(custom, hermesRow, unavailable), true)
  assert.equal(slotChoices(hermesRow, '', 'sonnet', unavailable).find((choice) => choice.value === 'loon')?.disabled, true)
  // a slot that held kimi-code while Hermes is unavailable keeps it offered; once it moves away, kimi-code is disabled again
  const stack = control('models.slots.stack')
  const held = toModelsForm({ slots: { stack: 'kimi-code' } }, ids())
  assert.equal(slotChoices(held, 'kimi-code', 'sonnet', unavailable).find((choice) => choice.value === 'kimi-code')?.disabled, undefined)
  const moved = setSlot(held, stack, 'opus')
  assert.equal(choicesNeedRedraw(held, moved, unavailable), true)
  assert.equal(slotChoices(moved, 'opus', 'sonnet', unavailable).find((choice) => choice.value === 'kimi-code')?.disabled, true)
  // with Hermes available nothing is gated, and a move between two models redraws nothing
  assert.equal(choicesNeedRedraw(held, moved, available), false)
  assert.equal(choicesNeedRedraw(moved, setSlot(moved, stack, 'sonnet'), unavailable), false)
  // a secondary set beside an unset primary saves the primary as its built-in default, so the primary's unset choice is drawn again with that label
  const primary = control('models.slots.review.0')
  const secondary = control('models.slots.review.1')
  const fresh = toModelsForm(undefined, ids())
  const paired = setSlot(fresh, secondary, 'opus')
  assert.equal(choicesNeedRedraw(fresh, paired), true)
  assert.equal(slotChoices(paired, '', 'sonnet', null, unsetLabel(paired, primary))[0]?.label, 'Built-in default (sonnet)')
  assert.equal(choicesNeedRedraw(paired, setSlot(paired, secondary, ''), null), true)
  // the page draws the choices again from a slot or the fallback when they changed, and keeps focus on the control
  const page = await publicFile('settings.ts')
  assert.match(page, /page\.form\.models = setSlot\(before, control, value\)\n\s+[^\n]*\n\s+if \(choicesNeedRedraw\(before, page\.form\.models, page\.modelsView\?\.hermes \?\? null\)\) \{\n\s+renderModelChoices\(\)\n\s+focusField\(control\.field\)/)
  assert.match(page, /page\.form\.models = setFallback\(before, value\)\n\s+if \(choicesNeedRedraw\(before, page\.form\.models, page\.modelsView\?\.hermes \?\? null\)\) \{\n\s+renderModelChoices\(\)\n\s+focusField\('models\.fallback'\)/)
})

test('an untouched stored pair with an empty primary and a set secondary reads the primary as a start does, the fallbacks in the agent settings, and saves it back unchanged; once the pair is changed, an unset primary is its built-in default', () => {
  const agent = { runner: 'claude' as const, claudeModel: 'haiku' }
  const primary = control('models.slots.review.0')
  const stored = toModelsForm({ slots: { review: ['', 'gpt-6.1-sol'] } }, ids())
  assert.equal(slotOf(stored, primary), '')
  assert.equal(unsetLabel(stored, primary), 'Not set: a start uses the fallbacks')
  assert.equal(asReadLine(stored, 'models.slots.review.0', agent), 'not set, so a start uses the fallbacks (Claude Code, model haiku)')
  assert.deepEqual(modelsSetting(stored), { slots: { review: ['', 'gpt-6.1-sol'] } })
  const changed = setSlot(stored, control('models.slots.review.1'), 'opus')
  assert.equal(unsetLabel(changed, primary), 'Built-in default (sonnet)')
  assert.equal(asReadLine(changed, 'models.slots.review.0', agent), 'not set, so the built-in default is used: sonnet (runner claude, provider anthropic, model sonnet)')
  assert.deepEqual(modelsSetting(changed), { slots: { review: ['sonnet', 'opus'] } })
  assert.equal(choicesNeedRedraw(stored, changed), true)
  // a stored pair with a set primary is unchanged by this: choosing unset for it, beside a set secondary, is the built-in default
  const set = toModelsForm({ slots: { review: ['opus', 'gpt-6.1-sol'] } }, ids())
  assert.equal(unsetLabel(set, primary), 'Built-in default (sonnet)')
})
