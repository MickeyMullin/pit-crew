// test/p3.test.ts
// Resolve P3s (section 8 of DESIGN.md, Resolve P3s): reading the P3 findings from a post's body, the offer an approved PR of the viewer's makes, the prompt and the requests built from it, a Resolve P3s session's result, and the drawer's section, dialog, and confirmation. Every login, title, SHA, and URL below is invented
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { actionConfirmModel, actionHolds, actionOffers, actionRequest, p3Ask, p3BusyReason, p3Model } from '../public/actionsview.ts'
import { createDrawer } from '../public/drawer.ts'
import { fixModel, summaryOf } from '../public/drawerview.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { deriveOpenRows } from '../src/derive.ts'
import type { MineRow, OpenRow } from '../src/derive.ts'
import { readComments } from '../src/github.ts'
import type { RawOpenPr, RawReview, SentOpenPr } from '../src/github.ts'
import { fixMismatch, newPrBranchOf, resolveP3Request } from '../src/launcher.ts'
import type { FixResult } from '../src/launcher.ts'
import { maxP3s, maxP3Title, p3OfferOf, p3Prompt, p3Requests, p3sOf, reviewP3s } from '../src/p3.ts'
import { scenario } from './fixtures/scenario.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'
import { openPage1 } from './helpers.ts'

const head = '59182cb810178c584908c630852a3b9a4005f422'

const report = [
  'Reviewed commit: `docs/local-setup` @ `59182cb`',
  '',
  '## Summary',
  '',
  '- **P2**',
  '  - A medium thing (src/a.ts)',
  '- **P3**',
  '  - Index title one (docs/setup.md)',
  '',
  '## Findings',
  '',
  '**[P2] A medium invented finding**',
  '',
  '**[P3] The setup guide names the seed flag twice**',
  '',
  'Explanation.',
  '',
  '**[P3] The invented port check misses the empty case**',
].join('\n')

// reading the findings

test('a body\'s P3s are its [P3] finding headings, in order, each once, and never its P2s or the summary index when headings are there', () => {
  assert.deepEqual(p3sOf(report), ['The setup guide names the seed flag twice', 'The invented port check misses the empty case'])
  assert.deepEqual(p3sOf('**[P3] Same title**\n\n**[P3] same title**'), ['Same title'])
  // the looser forms a person types
  assert.deepEqual(p3sOf('- [P3] Typed as a list item\n[P3]: With a colon\n**[P3]** Bold tag only'), ['Typed as a list item', 'With a colon', 'Bold tag only'])
})

test('without headings, the summary index\'s P3 items are the findings, and nothing else in it', () => {
  const index = ['## Summary', '', '- **P1**', '  - Not this one', '- **P3**', '  - First index title (a.ts)', '  - Second index title', '- **P2**', '  - Nor this one'].join('\n')
  assert.deepEqual(p3sOf(index), ['First index title (a.ts)', 'Second index title'])
  assert.deepEqual(p3sOf('Looks good to me.'), [])
  assert.deepEqual(p3sOf('This mentions [P3] in the middle of a sentence.'), [])
})

test('quoted and fenced text names no finding of the post', () => {
  assert.deepEqual(p3sOf('> **[P3] Quoted from someone else**\n\n```\n**[P3] In a code block**\n```\n\n**[P3] The post\'s own**'), ['The post\'s own'])
})

test('a title is cleaned and cut, and a post keeps at most maxP3s findings', () => {
  assert.deepEqual(p3sOf('**[P3]   Spaced\tout   title  **'), ['Spaced out title'])
  const long = p3sOf(`**[P3] ${'x'.repeat(maxP3Title + 50)}**`)[0] ?? ''
  assert.equal([...long].length, maxP3Title)
  assert.ok(long.endsWith('…'))
  const many = Array.from({ length: maxP3s + 5 }, (_, index) => `**[P3] Finding ${index + 1}**`).join('\n')
  assert.equal(p3sOf(many).length, maxP3s)
  // a review with an empty body is no comment at all; one with a body and no P3 names none
  assert.equal(reviewP3s('  \n'), null)
  assert.deepEqual(reviewP3s('LGTM'), [])
})

test('reading an open row keeps each submitted review\'s and comment\'s P3s and drops every body', () => {
  const sent = {
    number: 102,
    submittedReviews: { totalCount: 2, nodes: [
      { databaseId: 1, author: { login: 'sam-tran' }, state: 'APPROVED', submittedAt: '2026-10-26T08:45:10Z', commit: { oid: head }, body: report },
      { databaseId: 2, author: { login: 'alex-mendez' }, state: 'APPROVED', submittedAt: '2026-10-24T10:00:00Z', commit: { oid: head }, body: '' },
    ] },
    comments: { totalCount: 2, nodes: [
      { databaseId: 3, author: { login: 'sam-tran' }, createdAt: '2026-10-26T08:00:00Z', url: 'https://github.com/octo-example/orbit/pull/102#issuecomment-3', body: '**[P3] From a comment**' },
      { databaseId: 4, author: { login: 'sam-tran' }, createdAt: '2026-10-26T08:01:00Z', url: 'https://github.com/octo-example/orbit/pull/102#issuecomment-4', body: 'No findings here' },
    ] },
  } as unknown as SentOpenPr
  const read = readComments(sent)
  assert.doesNotMatch(JSON.stringify(read), /"body"/)
  assert.deepEqual(read.submittedReviews?.nodes.map((review) => review.p3s), [['The setup guide names the seed flag twice', 'The invented port check misses the empty case'], null])
  assert.deepEqual(read.comments?.nodes.map((comment) => comment.p3s), [['From a comment'], undefined])
})

// the offer

const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer }

const pr102 = async (patch: Partial<RawOpenPr> = {}): Promise<RawOpenPr> => {
  const base = (await openPage1()).data.repository?.pullRequests.nodes.find((pr) => pr.number === 102)
  assert.ok(base)
  return { ...structuredClone(base), ...patch }
}

const approval = (over: Partial<RawReview> = {}): RawReview =>
  ({ databaseId: 7102, author: { login: 'sam-tran' }, state: 'APPROVED', submittedAt: '2026-10-26T08:45:10Z', commit: { oid: head }, p3s: ['First invented P3', 'Second invented P3'], ...over })

const withReviews = (...reviews: RawReview[]): Partial<RawOpenPr> => ({ submittedReviews: { totalCount: reviews.length, nodes: reviews } })

const rowOf = (pr: RawOpenPr, defaultBranch: string | null = scenario.defaultBranch, settings: Config = config): OpenRow => {
  const found = deriveOpenRows([pr], defaultBranch, { config: settings, clock: { now: () => Date.parse(scenario.now) }, timeZone: scenario.timeZone })[0]
  assert.ok(found)
  return found
}

test('an approved PR of the viewer\'s whose approver\'s latest post names P3s offers them, with the new branch, the primary branch, and the post', async () => {
  const offer = (rowOf(await pr102(withReviews(approval()))) as MineRow).p3
  assert.ok(offer !== null)
  assert.deepEqual([offer.reviewer, offer.source, offer.url, offer.findings, offer.head, offer.branch, offer.base], [
    'sam-tran', 'review', 'https://github.com/octo-example/orbit/pull/102#pullrequestreview-7102', ['First invented P3', 'Second invented P3'], head, 'docs/local-setup-p3', 'main',
  ])
})

test('no offer without GitHub\'s Approved, without P3s in the approver\'s latest post, on someone else\'s PR, or on a bot\'s', async () => {
  assert.equal((rowOf(await pr102({ ...withReviews(approval()), reviewDecision: 'REVIEW_REQUIRED' })) as MineRow).p3, null)
  assert.equal((rowOf(await pr102(withReviews(approval({ p3s: [] })))) as MineRow).p3, null)
  // a later review of the approver's with a body and no P3 is their latest word
  assert.equal((rowOf(await pr102(withReviews(approval(), approval({ databaseId: 7103, state: 'COMMENTED', submittedAt: '2026-10-26T09:00:00Z', p3s: [] })))) as MineRow).p3, null)
  // a later bare approval says nothing, so the earlier post still stands
  assert.deepEqual((rowOf(await pr102(withReviews(approval(), approval({ databaseId: 7104, submittedAt: '2026-10-26T09:00:00Z', p3s: null })))) as MineRow).p3?.findings, ['First invented P3', 'Second invented P3'])
  // another reviewer's later post does not speak for the approver
  const other = { databaseId: 9, author: { login: 'review-helper' }, createdAt: '2026-10-26T10:00:00Z', url: 'https://github.com/octo-example/orbit/pull/102#issuecomment-9', reviewedCommit: null }
  assert.ok((rowOf(await pr102({ ...withReviews(approval()), comments: { totalCount: 1, nodes: [other] } })) as MineRow).p3 !== null)
  // someone else's PR, and the viewer's PR read as a bot's
  assert.equal('p3' in rowOf(await pr102(withReviews(approval())), scenario.defaultBranch, { ...config, viewer: 'alex-mendez' }), false)
  assert.equal((rowOf(await pr102(withReviews(approval())), scenario.defaultBranch, { ...config, bots: ['vera'] }) as MineRow).p3, null)
  // an approval by the author never counts, and an unknown primary branch other than main or master makes no offer
  assert.equal(p3OfferOf(scenario.repo, await pr102({ ...withReviews(approval({ author: { login: scenario.viewer } })), latestReviews: { nodes: [] }, latestOpinionatedReviews: { nodes: [] } }), 'main'), null)
  assert.equal(p3OfferOf(scenario.repo, await pr102({ ...withReviews(approval()), baseRefName: 'release/2' }), null), null)
})

test('the prompt is self-contained and names the PR, the head, the findings, the new branch, its base, the diff note, and the rules, with no @ mention', async () => {
  const pr = await pr102(withReviews(approval()))
  const offer = p3OfferOf(scenario.repo, pr, 'main')
  assert.ok(offer !== null)
  const prompt = offer.prompt
  for (const part of [`#102 in ${scenario.repo}`, head, '1. First invented P3', '2. Second invented P3', 'create the branch docs/local-setup-p3', 'targets main, not docs/local-setup', 'the new PR\'s diff also shows #102\'s commits', 'only files in #102\'s diff, plus a test file', 'stop if it is not', '`git push --force-with-lease=refs/heads/docs/local-setup-p3: origin HEAD:refs/heads/docs/local-setup-p3`', 'Post no replies, resolve no review threads', 'https://github.com/octo-example/orbit/pull/102#pullrequestreview-7102']) {
    assert.ok(prompt.includes(part), part)
  }
  assert.doesNotMatch(prompt, /@\w/)
  assert.equal(prompt, p3Prompt(scenario.repo, pr, { ...offer }))
  assert.equal(p3Requests(pr, offer), 'The P3 findings from sam-tran\'s approving review of #102, https://github.com/octo-example/orbit/pull/102#pullrequestreview-7102:\n\n1. First invented P3\n2. Second invented P3')
})

// the session and its result

test('a Resolve P3s session is fix-pr pinned to the confirmed head, with --new-pr and the findings as its extra instructions, on Claude', () => {
  const request = resolveP3Request(scenario.repo, 102, head, 'docs/local-setup-p3', 'The P3 findings...')
  assert.deepEqual([request.command, request.args, request.label, request.runner, request.extraInstructions], ['fix-pr', ['102', `--head=${head}`, '--new-pr=docs/local-setup-p3', '--extra-instructions'], 'Resolve P3s', 'claude', { source: 'p3', text: 'The P3 findings...' }])
  assert.equal(newPrBranchOf(request.args), 'docs/local-setup-p3')
  assert.equal(newPrBranchOf(['102']), null)
})

const fixResult = (over: Partial<FixResult> = {}): FixResult => ({
  schema: 'pit-crew/fix-result@1', command: 'fix-pr', status: 'done', target: { repo: scenario.repo, pr: 102, branch: 'docs/local-setup' }, head: { sha: head }, requests: [], checks: [],
  pushed: { branch: 'docs/local-setup-p3', head: 'c'.repeat(40), commits: [{ sha: 'c'.repeat(40), subject: 'Name the seed flag once' }] }, notPushedReason: null,
  newPr: { branch: 'docs/local-setup-p3', base: 'main', opened: { number: 130, url: 'https://github.com/octo-example/orbit/pull/130' } },
  worktree: null, report: '~/agents/output/FIX-102.md', question: null, error: null, ...over,
})

test('a new-PR fix result pushes its new branch, never the PR\'s own, and a done one that pushed has opened its PR', () => {
  assert.equal(fixMismatch(fixResult()), null)
  assert.match(fixMismatch(fixResult({ pushed: { branch: 'docs/local-setup', head: 'c'.repeat(40), commits: [{ sha: 'c'.repeat(40), subject: 's' }] } })) ?? '', /is not the new branch docs\/local-setup-p3/)
  assert.match(fixMismatch(fixResult({ newPr: { branch: 'docs/local-setup', base: 'main', opened: null } })) ?? '', /is the PR's own branch/)
  assert.match(fixMismatch(fixResult({ newPr: { branch: 'docs/local-setup-p3', base: 'main', opened: null } })) ?? '', /opened no PR/)
  assert.match(fixMismatch(fixResult({ pushed: null, notPushedReason: 'checksFailed' })) ?? '', /newPr.opened is set but nothing was pushed/)
  assert.equal(fixMismatch(fixResult({ status: 'failed', error: 'gh pr create failed', newPr: { branch: 'docs/local-setup-p3', base: 'main', opened: null } })), null)
  // a fix without --new-pr still pushes the PR's own branch
  assert.match(fixMismatch(fixResult({ newPr: null })) ?? '', /is not the target branch/)
})

test('the drawer reads a Resolve P3s result as Fixed · opened, with the new PR linked, and a plain fix as before', () => {
  const summary = summaryOf(fixResult() as never)
  assert.ok(summary?.kind === 'fix')
  assert.deepEqual(fixModel(summary).newPr, { text: 'Opened #130 from docs/local-setup-p3 into main', url: 'https://github.com/octo-example/orbit/pull/130' })
  const unopened = summaryOf(fixResult({ status: 'failed', error: 'x', newPr: { branch: 'docs/local-setup-p3', base: 'main', opened: null } }) as never)
  assert.ok(unopened?.kind === 'fix')
  assert.deepEqual(fixModel(unopened).newPr, { text: 'No PR opened from docs/local-setup-p3 into main', url: null })
  const plain = summaryOf(fixResult({ newPr: null, pushed: { branch: 'docs/local-setup', head: 'c'.repeat(40), commits: [{ sha: 'c'.repeat(40), subject: 's' }] } }) as never)
  assert.ok(plain?.kind === 'fix')
  assert.equal('newPr' in fixModel(plain), false)
})

// the drawer's views

const offerRow = async (patch: Record<string, unknown> = {}): Promise<OpenRow> => ({ ...rowOf(await pr102(withReviews(approval()))), ...patch } as OpenRow)

test('Resolve P3s is an offer of the open row that carries the findings, disabled with a reason while a run is in flight, and the section shows the findings and the prompt', async () => {
  const row = await offerRow()
  assert.deepEqual(actionOffers(row, true).find((offer) => offer.action === 'resolveP3'), { action: 'resolveP3', text: 'Resolve P3s in a new PR' })
  assert.equal(actionOffers(row, false).length, 0)
  assert.equal(p3Model(row, false), null)
  const model = p3Model(row, true)
  assert.deepEqual([model?.line, model?.findings, model?.postUrl], ['Approved on GitHub. sam-tran\'s approving review names 2 P3 findings:', ['First invented P3', 'Second invented P3'], 'https://github.com/octo-example/orbit/pull/102#pullrequestreview-7102'])
  assert.ok(model?.prompt.includes('Resolve the P3 findings'))
  const busy = await offerRow({ agent: { ...row.agent, state: 'running' } })
  assert.deepEqual(actionOffers(busy, true).find((offer) => offer.action === 'resolveP3'), { action: 'resolveP3', text: 'Resolve P3s in a new PR', reason: p3BusyReason })
  // a row without an offer has no section and no action
  const none = await offerRow({ p3: null })
  assert.equal(p3Model(none, true), null)
  assert.equal(actionOffers(none, true).some((offer) => offer.action === 'resolveP3'), false)
})

test('the confirmation names the new branch, its base, the findings, and the diff note, and holds only while all of them and the head are still the row\'s', async () => {
  const row = await offerRow()
  const ask = p3Ask(row, scenario.repo, scenario.viewer)
  assert.ok(ask !== null)
  const model = actionConfirmModel(row, ask, [])
  assert.ok(model !== null)
  assert.equal(model.heading, 'Resolve #102\'s P3s in a new PR from docs/local-setup-p3 into main?')
  assert.deepEqual(model.p3, { branch: 'docs/local-setup-p3', base: 'main', findings: ['First invented P3', 'Second invented P3'] })
  assert.match(model.effect, /opens a draft PR from docs\/local-setup-p3 into main, not into docs\/local-setup/)
  assert.match(model.effect, /posts no replies, resolves no review threads/)
  assert.equal(model.caution, 'docs/local-setup-p3 starts at #102\'s head, so until #102 merges, the new PR\'s diff also includes #102\'s commits.')
  assert.equal(actionHolds(ask, row, true), true)
  const moved = { ...row, headSha: 'd'.repeat(40) } as OpenRow
  assert.equal(actionHolds(ask, moved, true), false)
  const changed = { ...row, p3: { ...(row as MineRow).p3!, findings: ['Another'] } } as OpenRow
  assert.equal(actionHolds(ask, changed, true), false)
  const request = actionRequest(102, ask, 'token-1')
  assert.equal(request.url, '/api/prs/102/actions')
  assert.deepEqual(JSON.parse(String(request.init.body)), { action: 'resolveP3', repo: scenario.repo, viewer: scenario.viewer, headSha: head, base: 'main', branch: 'docs/local-setup-p3', findings: ['First invented P3', 'Second invented P3'] })
})

// the real drawer on the fake page

test('in the real drawer, Show P3 prompt opens the dialog with the prompt and sends nothing, Escape closes it alone, and Resolve P3s asks before it sends', async () => {
  const row = await offerRow()
  const sent: { url: string, body: Record<string, unknown> | null }[] = []
  const fake = installFakeBrowser((async (input: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      sent.push({ url: String(input), body: typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null })
      return new Response(JSON.stringify({ number: 102, action: 'resolveP3', started: true, run: { id: 9 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch)
  try {
    const root = fake.document.createElement('aside')
    fake.document.body.appendChild(root)
    const drawer = createDrawer({
      root: root as unknown as HTMLElement, token: 't', nowMs: () => Date.now(), rowOf: (n: number) => n === 102 ? row : undefined, repo: () => scenario.repo, viewer: () => scenario.viewer,
      say: () => undefined, reports: { open: () => undefined, close: () => undefined, isOpen: () => false, refresh: () => undefined }, sweepLink: () => null, openSweep: () => undefined,
    } as unknown as Parameters<typeof createDrawer>[0])
    drawer.open(102, { key: 'agent:102', number: 102 })
    for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    const byKey = (key: string): FakeElement | null => root.querySelector(`[data-focus-key="${key}"]`)
    assert.equal(root.querySelector('#drawer-p3')?.textContent, 'P3 findings')
    assert.deepEqual(root.querySelectorAll('.drawer-p3-findings li').map((item) => item.textContent), ['First invented P3', 'Second invented P3'])
    // Resolve P3s sits in this section, not among the other actions
    assert.equal(root.querySelectorAll('[data-focus-key="action:resolveP3"]').length, 1)
    press(byKey('p3-prompt')!)
    const text = byKey('p3-prompt-text')
    assert.ok(text !== null)
    assert.equal(text.value, (row as MineRow).p3?.prompt)
    assert.equal(sent.length, 0)
    // Escape closes the dialog and leaves the drawer open
    assert.equal(text.dispatch('keydown', { key: 'Escape' }), true)
    assert.equal(byKey('p3-prompt-text'), null)
    assert.equal(drawer.isOpen(), true)
    // Resolve P3s opens its confirmation here, with the findings; only its own button sends
    press(byKey('action:resolveP3')!)
    assert.match(root.querySelector('#drawer-confirm-heading')?.textContent ?? '', /in a new PR from docs\/local-setup-p3 into main\?/)
    assert.equal(root.querySelector('#drawer-p3')?.closest('section')?.querySelectorAll('.drawer-p3-findings li').length, 2)
    assert.equal(sent.length, 0)
    press(byKey('confirm-go')!)
    for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(sent.map((request) => [request.url, request.body?.action, request.body?.branch]), [['/api/prs/102/actions', 'resolveP3', 'docs/local-setup-p3']])
  } finally {
    fake.restore()
  }
})
