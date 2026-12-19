// test/ui-checkbox-top.test.ts
// a checkbox beside its label text is top-aligned with the text's first line (section 6 of DESIGN.md, Responsiveness and accessibility), through the rule it shares with the drawer's other checkboxes and radios, `.confirm-runner`, never one that names a single box. The stylesheet's rules are read as written, since the fake document in test/fake-dom.ts has no layout and no browser was exercised; the box the owner flagged, "Add special instructions for this review", is found in the start confirmation the real public/drawer.ts builds, unchecked and checked, inside that shared label. Every expected value here is a literal written out, not taken from the code under test
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig } from '../src/config.ts'
import type { OpenRow } from '../src/derive.ts'
import type { RawOpenPr } from '../src/github.ts'
import { agentCell } from '../src/launcher.ts'
import type { AgentCell } from '../public/agent.ts'
import { createDrawer } from '../public/drawer.ts'
import { scenario } from './fixtures/scenario.ts'
import { installFakeBrowser, tick } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { openPage1, openPage2 } from './helpers.ts'

// the stylesheet with its comments left out, and the declarations of every rule whose selector list names this selector exactly, later ones over earlier ones
const css = readFile(join(import.meta.dirname, '..', 'public', 'styles.css'), 'utf8').then((text) => text.replace(/\/\*[\s\S]*?\*\//g, ''))
const rules = (text: string): { selectors: string[], body: string }[] =>
  [...text.matchAll(/(?<=^|[{}])\s*([^;{}@]+?)\s*\{([^{}]*)\}/g)].map(([, selectors = '', body = '']) => ({ selectors: selectors.split(',').map((entry) => entry.trim()), body }))
const declarationsOf = (text: string, selector: string): Map<string, string> => {
  const found = new Map<string, string>()
  for (const rule of rules(text)) {
    if (!rule.selectors.includes(selector)) continue
    for (const declaration of rule.body.split(';')) {
      const [name = '', ...value] = declaration.split(':')
      if (name.trim() !== '') found.set(name.trim(), value.join(':').trim())
    }
  }
  return found
}

test('the shared checkbox-and-label rule top-aligns the box with the first line of its text', async () => {
  const label = declarationsOf(await css, '.confirm-runner')
  assert.equal(label.get('display'), 'inline-flex')
  assert.equal(label.get('align-items'), 'flex-start', 'the box sits beside the first line, not the middle of the wrapped text')
  // the 13px box is lowered onto the 18px first line of 13px text, so it sits on the text and not above it, and it never shrinks beside long text
  const box = declarationsOf(await css, '.confirm-runner > input')
  assert.equal(box.get('margin-top'), '3px')
  assert.equal(box.get('margin-bottom'), '0')
  assert.equal(box.get('flex'), 'none')
})

test('no rule aligns the flagged box alone: the alignment lives only in the shared rule', async () => {
  const text = await css
  for (const rule of rules(text)) {
    for (const selector of rule.selectors) {
      assert.ok(!/extra-on|drawer-extra-on|confirm-extra-on/.test(selector), `no rule names the Special instructions checkbox: ${selector}`)
    }
  }
  // the one rule for the checkbox inside the label is the shared one, and nothing narrower overrides its alignment
  const aligning = rules(text).filter((rule) => rule.selectors.some((selector) => selector.includes('confirm-runner')) && /align-items|align-self|margin-top/.test(rule.body))
  assert.deepEqual(aligning.map((rule) => rule.selectors), [['.confirm-runner'], ['.confirm-runner > input']])
})

const config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer, cloneDir: '~/dev/orbit' }

const prOf = async (number: number): Promise<RawOpenPr> => {
  const nodes = [...(await openPage1()).data.repository!.pullRequests.nodes, ...(await openPage2()).data.repository!.pullRequests.nodes]
  const pr = nodes.find((entry) => entry.number === number)
  assert.ok(pr !== undefined, `fixture PR #${number}`)
  return pr
}

const rowOf = (number: number, agent: AgentCell): OpenRow => ({
  number, section: 'mine', url: `https://example.test/octo-example/orbit/pull/${number}`, title: 'feat(pager): page the audit list',
  author: { login: scenario.viewer, alias: 'Me' }, headRef: 'feat/pager', baseRef: 'main', primaryBase: true, headOid: '755b78b',
  headSha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7', merge: { state: 'needsReview', label: 'Needs review' }, issues: [], reviewers: [], selfReview: { state: 'none' }, agent,
} as unknown as OpenRow)

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

// the label a control sits in: its parent, holding the box first and the label text after it
const labelOf = (box: FakeElement | null): FakeElement => {
  assert.ok(box !== null, 'the checkbox is in the confirmation')
  const label = box.parentElement
  assert.ok(label !== null)
  assert.equal(label.tag, 'label')
  assert.equal(label.className, 'confirm-runner', 'the box sits in the shared checkbox-and-label rule')
  assert.equal(label.children[0], box, 'the box is the label\'s first child, so `.confirm-runner > input` reaches it')
  return label
}

test('the Special instructions checkbox the page builds sits in the shared rule, unchecked and checked, as the confirmation\'s other checkboxes and radios do', async () => {
  // a self-review of the viewer's own PR, the confirmation that holds the runner radios, the Comments box, and the Special instructions box
  const number = 104
  const cell = agentCell(await prOf(number), config, undefined, undefined, null) as unknown as AgentCell
  const fake = installFakeBrowser((async () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch)
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement,
      token: 'token-1',
      nowMs: () => Date.parse('2026-10-28T15:00:00Z'),
      rowOf: (at) => at === number ? rowOf(number, cell) : undefined,
      repo: () => scenario.repo,
      viewer: () => scenario.viewer,
      say: () => undefined,
      reports: { open: () => undefined, openHandoff: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined },
      sweepLink: () => null,
      openSweep: () => undefined,
    })
    drawer.open(number, { key: `agent:${number}`, number }, 'default')
    await settle()
    const byKey = (key: string): FakeElement | null => root.querySelector(`[data-focus-key="${key}"]`)

    const unchecked = byKey('confirm-extra-on')
    assert.equal(unchecked?.checked, false, 'the box opens unchecked')
    assert.equal(labelOf(unchecked).textContent, 'Add special instructions for this review')

    tick(unchecked!)
    const checked = byKey('confirm-extra-on')
    assert.equal(checked?.checked, true, 'the box is checked and the confirmation rebuilt')
    assert.equal(labelOf(checked).textContent, 'Add special instructions for this review')

    // the confirmation's other boxes and radios share the same rule, so the alignment reaches them too
    labelOf(byKey('confirm-comments'))
    labelOf(byKey('confirm-runner:claude'))
    labelOf(byKey('confirm-runner:codex'))
  } finally {
    fake.restore()
  }
})
