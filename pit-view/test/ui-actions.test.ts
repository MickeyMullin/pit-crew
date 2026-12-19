// test/ui-actions.test.ts
// the drawer's direct actions (public/actionsview.ts, public/drawerview.ts, and public/drawer.ts): what each row offers, the confirmation that must come before any request, the request that follows it, and the words for a refusal
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { OpenRow } from '../src/derive.ts'
import { defaultConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { deriveOpenRows } from '../src/derive.ts'
import type { RawCheckContext, RawOpenPr } from '../src/github.ts'
import { scenario } from './fixtures/scenario.ts'
import { openPage1 } from './helpers.ts'
import {
  actionBound, actionConfirmModel, actionDoneText, actionHolds, actionOffers, actionRefusalText, actionRequest, reviewerChoices,
} from '../public/actionsview.ts'
import type { ActionConfirm, PersonChoice } from '../public/actionsview.ts'
import { confirmHolds, drawerModel, escapeTarget } from '../public/drawerview.ts'
import { cellModel, showsMerge } from '../public/agent.ts'
import type { AgentCell } from '../public/agent.ts'
import type { DrawerInput } from '../public/drawerview.ts'

const people: PersonChoice[] = [
  { login: 'alex-mendez', alias: 'Alex' },
  { login: 'sam-tran', alias: 'Sam' },
  { login: 'vera-quill', alias: 'You' },
]

const mine = (mergeState: string, patch: Record<string, unknown> = {}): OpenRow => ({
  number: 101,
  section: 'mine',
  url: 'https://example.test/owner/name/pull/101',
  title: 'fix(retry): back off between attempts',
  author: { login: 'vera-quill', alias: 'You' },
  headRef: 'fix/retry', baseRef: 'main', primaryBase: true, headOid: '755b78b', headSha: '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7',
  merge: { state: mergeState, label: mergeState },
  issues: [],
  reviewers: [],
  selfReview: { state: 'none' },
  agent: null,
  ...patch,
} as unknown as OpenRow)

// the repository the page showed when the confirmation opened
const shown = 'octo-example/orbit'

const fullSha = '755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7'

// a merge confirmation as the drawer opens it: bound to the head and base the row showed
// rows derived from a real fixture PR (#102, the viewer's own, approved), not hand-built, so the merge state, the group, and the issue chips come from the derivation: GitHub's HAS_HOOKS status through the same callers as any other
const derivedRow = async (patch: Partial<RawOpenPr>, contexts?: RawCheckContext[]): Promise<OpenRow> => {
  const base = (await openPage1()).data.repository?.pullRequests.nodes.find((pr) => pr.number === 102)
  assert.ok(base)
  const pr: RawOpenPr = { ...structuredClone(base), ...patch }
  if (contexts !== undefined) pr.headCommit.nodes[0]!.commit.statusCheckRollup = { contexts: { totalCount: contexts.length, nodes: contexts } }
  const config: Config = { ...defaultConfig(), repo: scenario.repo, viewer: scenario.viewer }
  const found = deriveOpenRows([pr], scenario.defaultBranch, { config, clock: { now: () => Date.parse(scenario.now) }, timeZone: scenario.timeZone })[0]
  assert.ok(found)
  return found
}
const failingRun = [{ __typename: 'CheckRun', name: 'Unit tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://example.test/job', checkSuite: null }] as unknown as RawCheckContext[]
const pendingRun = [{ __typename: 'CheckRun', name: 'Unit tests', status: 'IN_PROGRESS', conclusion: null, detailsUrl: 'https://example.test/job', checkSuite: null }] as unknown as RawCheckContext[]
const hasHooksCases: [string, Partial<RawOpenPr>, RawCheckContext[] | undefined, boolean][] = [
  ['approved', {}, undefined, true],
  ['changes requested', { reviewDecision: 'CHANGES_REQUESTED' }, undefined, false],
  ['failing check', {}, failingRun, false],
  ['pending check', {}, pendingRun, false],
  ['draft', { isDraft: true }, undefined, false],
  ['conflicting', { mergeable: 'CONFLICTING' }, undefined, false],
  ['release target', { baseRefName: 'release/2' }, undefined, false],
]

const mergeAsk = (headSha = fullSha, baseRef = 'main'): ActionConfirm => ({ type: 'action', action: 'merge', repo: shown, viewer: 'vera-quill', reviewer: '', headSha, baseRef })

const others = (): OpenRow => mine('ready', { section: 'others', author: { login: 'alex-mendez', alias: 'Alex' } })

const input = (row: OpenRow, patch: Partial<DrawerInput> = {}): DrawerInput => ({
  row, open: true, runs: { state: 'loading' }, reports: { state: 'loading' }, confirm: null, people, ...patch,
})

test('only the viewer\'s own open PRs offer actions: Merge when ready, Mark ready on a draft, Convert to draft otherwise, Request review, and Update branch', () => {
  assert.deepEqual(actionOffers(mine('draft'), true).map((offer) => [offer.action, offer.text]), [
    ['markReady', 'Mark ready'], ['requestReview', 'Request review'], ['update', 'Update branch'],
  ])
  for (const state of ['needsReview', 'needsApproval', 'checking', 'blocked']) {
    assert.deepEqual(actionOffers(mine(state), true).map((offer) => offer.action), ['convertToDraft', 'requestReview', 'update'], state)
  }
  // merge is offered in the ready state only, and never on a draft
  assert.deepEqual(actionOffers(mine('ready'), true).map((offer) => [offer.action, offer.text]), [
    ['merge', 'Squash and merge'], ['convertToDraft', 'Convert to draft'], ['requestReview', 'Request review'], ['update', 'Update branch'],
  ])
  assert.ok(!actionOffers(mine('draft'), true).some((offer) => offer.action === 'merge'))
  // nothing is offered on someone else's PR, even a ready one, or one that left the open tables
  assert.deepEqual(actionOffers(others(), true), [])
  assert.deepEqual(actionOffers(mine('ready'), false), [])
  assert.deepEqual(actionOffers(mine('draft'), false), [])
})

test('Squash and merge is offered for an approved row GitHub is still checking (the ready group), and for no other checking row', () => {
  const offers = (row: OpenRow): string[] => actionOffers(row, true).map((offer) => offer.action)
  assert.ok(offers(mine('checking', { group: 'readyToMerge' })).includes('merge'))
  assert.ok(!offers(mine('checking', { group: 'awaitingReview' })).includes('merge'))
  assert.ok(!offers(mine('checking', { group: 'readyToMerge', primaryBase: false, baseRef: 'release/2' })).includes('merge'))
  assert.ok(!offers(mine('blocked', { group: 'readyToMerge' })).includes('merge'))
  assert.ok(!offers(mine('draft', { group: 'drafts' })).includes('merge'))
  // the confirmation opens for it exactly as for a ready row
  assert.ok(actionConfirmModel(mine('checking', { group: 'readyToMerge' }), mergeAsk(), people) !== null)
})

test('nothing is asked or sent until a click opens the confirmation: the drawer starts with offers and no ask', () => {
  const model = drawerModel(input(mine('draft')))
  assert.equal(model.actions.length, 3)
  assert.equal(model.actionAsk, null)
  assert.equal(model.confirm, null)
  assert.equal(model.stop, null)
  // an Others' row has no Actions section at all
  assert.deepEqual(drawerModel(input(others())).actions, [])
})

test('the confirmation names the PR and the action, and says what happens on GitHub', () => {
  const draft = mine('draft')
  const markReady = drawerModel(input(draft, { confirm: { type: 'action', action: 'markReady', repo: shown, viewer: 'vera-quill', reviewer: '', headSha: '', baseRef: '' } })).actionAsk
  assert.ok(markReady !== null)
  assert.equal(markReady.heading, 'Mark #101 ready for review?')
  assert.equal(markReady.title, 'fix(retry): back off between attempts')
  assert.match(markReady.effect, /out of draft under your account/)
  assert.equal(markReady.confirm, 'Mark ready')
  assert.equal(markReady.reviewers, null)

  const merge = actionConfirmModel(mine('ready', { baseRef: 'release', primaryBase: false }), mergeAsk(), people)
  assert.equal(merge, null)
  assert.deepEqual(actionOffers(mine('ready', { baseRef: 'release', primaryBase: false }), true).map((offer) => offer.action), ['convertToDraft', 'requestReview'])
  // a state other than ready has no merge confirmation
  for (const state of ['draft', 'blocked', 'needsReview', 'needsApproval', 'checking']) {
    assert.equal(actionConfirmModel(mine(state), mergeAsk(), people), null, state)
  }

  const convert = actionConfirmModel(mine('ready'), { type: 'action', action: 'convertToDraft', repo: shown, viewer: 'vera-quill', reviewer: '', headSha: '', baseRef: '' }, people)
  assert.equal(convert?.heading, 'Convert #101 to a draft?')
  assert.match(convert?.effect ?? '', /cannot be merged until it is marked ready again/)
  assert.equal(convert?.confirm, 'Convert to draft')

  const review = actionConfirmModel(mine('ready'), { type: 'action', action: 'requestReview', repo: shown, viewer: 'vera-quill', reviewer: 'sam-tran', headSha: '', baseRef: '' }, people)
  assert.equal(review?.heading, 'Request a review on #101?')
  assert.equal(review?.reviewer, 'sam-tran')
  assert.match(review?.effect ?? '', /Sam \(@sam-tran\)/)
  assert.equal(review?.confirm, 'Request review')
})

test('a review request chooses from people, never the PR\'s author; a stale choice falls back to the first listed', () => {
  assert.deepEqual(reviewerChoices(mine('ready'), people).map((person) => person.login), ['alex-mendez', 'sam-tran'])
  const ask: ActionConfirm = { type: 'action', action: 'requestReview', repo: shown, viewer: 'vera-quill', reviewer: 'gone-from-people', headSha: '', baseRef: '' }
  const model = actionConfirmModel(mine('ready'), ask, people)
  assert.equal(model?.reviewer, 'alex-mendez')
  assert.deepEqual(model?.reviewers?.map((choice) => choice.label), ['Alex (@alex-mendez)', 'Sam (@sam-tran)'])
  // with no one else listed, there is nothing to send and the model says so
  const empty = actionConfirmModel(mine('ready'), ask, [{ login: 'vera-quill', alias: 'You' }])
  assert.equal(empty?.reviewer, '')
  assert.equal(empty?.canConfirm, false)
  assert.equal(model?.canConfirm, true)
})

test('an action the row no longer offers has no confirmation, and the open one is dropped when it stops holding', () => {
  const markReady: ActionConfirm = { type: 'action', action: 'markReady', repo: shown, viewer: 'vera-quill', reviewer: '', headSha: '', baseRef: '' }
  assert.equal(actionConfirmModel(mine('ready'), markReady, people), null)
  assert.equal(actionConfirmModel(others(), { type: 'action', action: 'requestReview', repo: shown, viewer: 'vera-quill', reviewer: 'sam-tran', headSha: '', baseRef: '' }, people), null)
  const merge: ActionConfirm = mergeAsk()
  assert.equal(actionHolds(merge, mine('ready'), true), true)
  // a patch moved the PR out of ready, or it left the open tables: the merge confirmation is dropped
  assert.equal(actionHolds(merge, mine('blocked'), true), false)
  assert.equal(actionHolds(merge, mine('ready'), false), false)
  // a patch moved the head or the base the confirmation named: what it showed is no longer true, so it is dropped
  assert.equal(actionHolds(merge, mine('ready', { headSha: 'c'.repeat(40) }), true), false)
  assert.equal(actionHolds(merge, mine('ready', { baseRef: 'trunk' }), true), false)
  assert.equal(actionHolds(markReady, mine('draft'), true), true)
  // a patch took the draft out of draft, the PR left the open tables, or it is no longer the viewer's
  assert.equal(actionHolds(markReady, mine('ready'), true), false)
  assert.equal(actionHolds(markReady, mine('draft'), false), false)
  assert.equal(actionHolds(markReady, others(), true), false)
  // the run-based check does not judge an action: actionHolds does
  assert.equal(confirmHolds(markReady, null, true), true)
})

test('a request is built only from a confirmation, with the token header and exactly the fields the server takes', () => {
  const ready = actionRequest(101, { type: 'action', action: 'markReady', repo: shown, viewer: 'vera-quill', reviewer: 'ignored', headSha: '', baseRef: '' }, 'tok')
  assert.equal(ready.url, '/api/prs/101/actions')
  assert.equal(ready.init.method, 'POST')
  assert.deepEqual(ready.init.headers, { 'Content-Type': 'application/json', 'X-Pit-View-Token': 'tok' })
  assert.deepEqual(JSON.parse(ready.init.body ?? ''), { action: 'markReady', repo: shown })
  // a merge sends the action alone: the method is the server's, never the page's
  assert.deepEqual(JSON.parse(actionRequest(102, mergeAsk(), 'tok').init.body ?? ''), { action: 'merge', repo: shown, headSha: fullSha, base: 'main' })
  assert.deepEqual(JSON.parse(actionRequest(101, { type: 'action', action: 'convertToDraft', repo: shown, viewer: 'vera-quill', reviewer: '', headSha: '', baseRef: '' }, 'tok').init.body ?? ''), { action: 'convertToDraft', repo: shown })
  // a review request also says whether the confirmation showed a draft: false unless it did
  assert.deepEqual(JSON.parse(actionRequest(7, { type: 'action', action: 'requestReview', repo: shown, viewer: 'vera-quill', reviewer: 'sam-tran', headSha: '', baseRef: '' }, 'tok').init.body ?? ''), { action: 'requestReview', repo: shown, reviewer: 'sam-tran', draft: false })
  assert.deepEqual(JSON.parse(actionRequest(7, { type: 'action', action: 'requestReview', repo: shown, viewer: 'vera-quill', reviewer: 'sam-tran', headSha: '', baseRef: '', draft: false }, 'tok').init.body ?? ''), { action: 'requestReview', repo: shown, reviewer: 'sam-tran', draft: false })
  assert.deepEqual(JSON.parse(actionRequest(7, { type: 'action', action: 'requestReview', repo: shown, viewer: 'vera-quill', reviewer: 'sam-tran', headSha: '', baseRef: '', draft: true }, 'tok').init.body ?? ''), { action: 'requestReview', repo: shown, reviewer: 'sam-tran', draft: true })
  // no other action carries it, even from a confirmation that holds one
  assert.deepEqual(JSON.parse(actionRequest(7, { type: 'action', action: 'markReady', repo: shown, viewer: 'vera-quill', reviewer: '', headSha: '', baseRef: '', draft: true }, 'tok').init.body ?? ''), { action: 'markReady', repo: shown })
})

test('a refusal is the server\'s message as a sentence, a reload for the token, and a plain line when Pit View is down', () => {
  assert.equal(actionRefusalText(403, 'missing or wrong Pit View token; reload the page'), 'Reload the page to act on PRs: Pit View has restarted since this page loaded.')
  assert.equal(actionRefusalText(0, null), 'Pit View did not answer. Check that it is running, then try again.')
  assert.equal(actionRefusalText(422, '#101 is not a draft'), '#101 is not a draft.')
  assert.equal(actionRefusalText(502, 'gh pr failed: GraphQL: not allowed'), 'gh pr failed: GraphQL: not allowed.')
  assert.equal(actionRefusalText(500, null), 'Pit View refused with status 500.')
})

test('the done line names the PR and says the row is refreshing', () => {
  assert.equal(actionDoneText(101, mergeAsk(), people), '#101: merge requested (squash). The row is refreshing.')
  assert.equal(actionDoneText(101, { type: 'action', action: 'markReady', repo: shown, viewer: 'vera-quill', reviewer: '', headSha: '', baseRef: '' }, people), '#101: marked ready for review. The row is refreshing.')
  assert.equal(actionDoneText(101, { type: 'action', action: 'convertToDraft', repo: shown, viewer: 'vera-quill', reviewer: '', headSha: '', baseRef: '' }, people), '#101: converted to a draft. The row is refreshing.')
  assert.equal(actionDoneText(101, { type: 'action', action: 'requestReview', repo: shown, viewer: 'vera-quill', reviewer: 'sam-tran', headSha: '', baseRef: '' }, people), '#101: review requested from Sam. The row is refreshing.')
})

test('Escape cancels an action\'s confirmation before closing the drawer, and not while its request is on its way', () => {
  assert.equal(escapeTarget({ report: false, confirm: true, busy: false, drawer: true }), 'confirm')
  assert.equal(escapeTarget({ report: false, confirm: true, busy: true, drawer: true }), null)
})

// the page cannot be run here, so the wiring is checked in the source: a button click only asks, and the one place that sends is the confirmation's own Confirm button
test('in drawer.ts an action button only asks, and the request is sent from one place, behind the confirmation', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'public', 'drawer.ts'), 'utf8')
  assert.match(source, /button\.addEventListener\('click', \(\) => void askAction\(offer\.action\)\)/)
  assert.equal(source.split('actionRequest(').length - 1, 1, 'one call builds the action request')
  const send = source.indexOf('actionRequest(')
  assert.ok(source.lastIndexOf('const doAction', send) > source.lastIndexOf('const askAction', send), 'it is inside doAction')
  assert.match(source, /confirmActions\(ask\.confirm, caution \? 'caution' : 'primary', \(\) => void doAction\(\)\)/)
  // doAction sends only an open action confirmation
  assert.match(source, /if \(busy \|\| confirm\?\.type !== 'action' \|\| number === null\) return/)
  assert.match(source, /if \(action === 'requestReview'\)/)
  assert.match(source, /getJson<\{ people\?: PersonChoice\[\] \}>\('\/api\/config'\)/)
  assert.match(source, /model\?\.actionAsk\?\.canConfirm === false/)
})

test('a merge confirmation names the head it is bound to, and sends the displayed head and base in full', () => {
  const model = actionConfirmModel(mine('ready'), mergeAsk(), people)
  assert.match(model?.heading ?? '', /into main\?$/)
  assert.match(model?.effect ?? '', /head 755b78b\b/)
  const request = actionRequest(101, mergeAsk(), 'tok')
  assert.deepEqual(JSON.parse(request.init.body ?? ''), { action: 'merge', repo: shown, headSha: fullSha, base: 'main' })
  // the other actions send the repository and neither head nor base, whatever the confirmation holds
  for (const action of ['markReady', 'convertToDraft'] as const) {
    assert.deepEqual(JSON.parse(actionRequest(101, { type: 'action', action, repo: shown, viewer: 'vera-quill', reviewer: '', headSha: fullSha, baseRef: 'main' }, 'tok').init.body ?? ''), { action, repo: shown })
  }
})

test('in drawer.ts the confirmation captures the head and base from the row when it is asked', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'public', 'drawer.ts'), 'utf8')
  assert.match(source, /confirm = \{ type: 'action', action, repo: options\.repo\(\), viewer: options\.viewer\(\), reviewer: '', headSha: row\.headSha, baseRef: row\.baseRef, \.\.\.\(action === 'requestReview' \? \{ draft: row\.merge\.state === 'draft' \} : \{\}\) \}/)
})

const reviewAsk = (draft: boolean): ActionConfirm => ({ type: 'action', action: 'requestReview', repo: shown, viewer: 'vera-quill', reviewer: 'sam-tran', headSha: '', baseRef: '', draft })

test('Request review on a draft says it also takes the PR out of draft and who is notified; on a PR that is not a draft its words are as before', () => {
  const draft = actionConfirmModel(mine('draft'), reviewAsk(true), people)
  assert.equal(draft?.heading, 'Request a review on #101?')
  assert.equal(draft?.effect, 'Takes the PR out of draft under your account, then asks GitHub to request a review from Sam (@sam-tran). Its requested reviewers and watchers are notified that it is ready, and Sam is notified of the request. If the review request fails, the PR stays ready.')
  assert.equal(draft?.confirm, 'Request review')
  assert.equal(draft?.canConfirm, true)
  for (const ask of [reviewAsk(false), { ...reviewAsk(false), draft: undefined }]) {
    assert.equal(actionConfirmModel(mine('ready'), ask, people)?.effect, 'Asks GitHub to request a review from Sam (@sam-tran) under your account. They are notified.')
  }
  // with no one to choose, the draft's words are the same plain line
  assert.equal(actionConfirmModel(mine('draft'), reviewAsk(true), [{ login: 'vera-quill', alias: 'You' }])?.effect, 'No one else is listed in people. Add reviewers in Settings first.')
})

test('a review request\'s confirmation is dropped when the PR became a draft or stopped being one since it opened', () => {
  assert.equal(actionHolds(reviewAsk(true), mine('draft'), true), true)
  assert.equal(actionHolds(reviewAsk(false), mine('ready'), true), true)
  // a patch took the draft out of draft: the text promised a mark ready that would not happen
  assert.equal(actionHolds(reviewAsk(true), mine('ready'), true), false)
  assert.equal(actionConfirmModel(mine('ready'), reviewAsk(true), people), null)
  // a patch made it a draft: the text did not say it would be marked ready
  assert.equal(actionHolds(reviewAsk(false), mine('draft'), true), false)
  assert.equal(actionConfirmModel(mine('draft'), reviewAsk(false), people), null)
})

test('on a draft Mark ready and Request review are both still offered, and the done line after its review request names both', () => {
  assert.deepEqual(actionOffers(mine('draft'), true).map((offer) => offer.action).filter((action) => action === 'markReady' || action === 'requestReview'), ['markReady', 'requestReview'])
  assert.deepEqual(actionOffers(mine('ready'), true).map((offer) => offer.action).filter((action) => action === 'convertToDraft' || action === 'requestReview'), ['convertToDraft', 'requestReview'])
  assert.equal(actionDoneText(101, reviewAsk(true), people), '#101: marked ready for review and review requested from Sam. The row is refreshing.')
  assert.equal(actionDoneText(101, reviewAsk(false), people), '#101: review requested from Sam. The row is refreshing.')
})

test('every request sends the repository the confirmation displayed, and a confirmation for another repository no longer holds', () => {
  for (const action of ['merge', 'markReady', 'convertToDraft', 'requestReview'] as const) {
    const ask: ActionConfirm = { type: 'action', action, repo: shown, viewer: 'vera-quill', reviewer: 'sam-tran', headSha: fullSha, baseRef: 'main' }
    assert.equal(JSON.parse(actionRequest(101, ask, 'tok').init.body ?? '').repo, shown, action)
    const row = mine(action === 'markReady' ? 'draft' : 'ready')
    // the page switched repositories after the confirmation opened: it is dropped rather than sent
    assert.equal(actionBound(ask, row, true, shown), true, action)
    assert.equal(actionBound(ask, row, true, 'other-org/other-repo'), false, action)
  }
})

test('in drawer.ts the confirmation names the page\'s repository, and app.ts supplies it from the feed', async () => {
  const drawer = await readFile(join(import.meta.dirname, '..', 'public', 'drawer.ts'), 'utf8')
  assert.match(drawer, /repo: options\.repo\(\)/)
  assert.match(drawer, /actionBound\(confirm, last, live !== undefined, options\.repo\(\), options\.viewer\(\)\)/)
  const app = await readFile(join(import.meta.dirname, '..', 'public', 'app.ts'), 'utf8')
  assert.match(app, /repo: \(\) => feed\.view\?\.repo \?\? ''/)
  assert.match(app, /viewer: \(\) => feed\.view\?\.viewer\.login \?\? ''/)
})

// Update (section 9 of DESIGN.md, Direct actions): an agent session that rebases by default, or merges when a rebase is not workable, behind a confirmation that names the PR, the method, and the force push
const updateAsk = (patch: Partial<ActionConfirm> = {}): ActionConfirm => ({ type: 'action', action: 'update', repo: shown, viewer: 'vera-quill', reviewer: '', headSha: fullSha, baseRef: 'main', ...patch })

test('Update is offered on the viewer\'s own PRs that target the primary branch, drafts included, and not while a run of the PR is in flight', () => {
  assert.ok(actionOffers(mine('draft'), true).some((offer) => offer.action === 'update'))
  // a stack's upper layer or a release PR targets another branch
  assert.ok(!actionOffers(mine('blocked', { baseRef: 'feat/import-reader', primaryBase: false }), true).some((offer) => offer.action === 'update'))
  // one run per PR: a review or a fix in flight holds it back, a finished one does not
  assert.ok(!actionOffers(mine('blocked', { agent: { state: 'running' } }), true).some((offer) => offer.action === 'update'))
  // a review waiting in the queue holds its PR as a running one does
  assert.ok(!actionOffers(mine('blocked', { agent: { state: 'queued' } }), true).some((offer) => offer.action === 'update'))
  assert.ok(actionOffers(mine('blocked', { agent: { state: 'done' } }), true).some((offer) => offer.action === 'update'))
  assert.deepEqual(actionOffers(others(), true), [])
})

test('the Update confirmation names the PR, the primary branch, the method with its fallback, and the force push with --force-with-lease', () => {
  const model = drawerModel(input(mine('blocked'), { confirm: updateAsk() })).actionAsk
  assert.ok(model !== null)
  assert.equal(model.heading, 'Update #101 from main?')
  assert.equal(model.title, 'fix(retry): back off between attempts')
  assert.match(model.effect, /^Starts an agent session that rebases fix\/retry onto main, resolving any conflicts, and force-pushes fix\/retry with --force-with-lease under your account, so the push is refused if fix\/retry has moved on from head 755b78b\./)
  assert.match(model.effect, /If a rebase is not workable \(someone else has commits on the branch, another PR is based on it, or it already holds a merge\), it merges main into fix\/retry instead and pushes without force\./)
  assert.match(model.effect, /stops to ask when a conflict needs your judgment/)
  assert.equal(model.caution, 'A rebase rewrites the PR\'s own commits and replaces fix/retry on GitHub. Nothing on main is rewritten.')
  assert.deepEqual([model.confirm, model.busy, model.canConfirm, model.reviewers], ['Start update', 'Starting update…', true, null])
  // the other actions carry no caution line
  assert.equal(actionConfirmModel(mine('ready'), mergeAsk(), people)?.caution, null)
})

test('an Update request carries everything its confirmation displayed, and the confirmation is dropped when any of it changes', () => {
  const request = actionRequest(101, updateAsk(), 'tok')
  assert.equal(request.url, '/api/prs/101/actions')
  assert.deepEqual(request.init.headers, { 'Content-Type': 'application/json', 'X-Pit-View-Token': 'tok' })
  assert.deepEqual(JSON.parse(request.init.body ?? ''), { action: 'update', repo: shown, viewer: 'vera-quill', headSha: fullSha, base: 'main' })
  const row = mine('blocked')
  assert.equal(actionBound(updateAsk(), row, true, shown, 'vera-quill'), true)
  // the viewer is compared as the server compares it
  assert.equal(actionBound(updateAsk(), row, true, shown, 'Vera-Quill'), true)
  assert.equal(actionBound(updateAsk(), row, true, shown, 'someone-else'), false)
  assert.equal(actionBound(updateAsk(), row, true, 'other-org/other-repo', 'vera-quill'), false)
  // a new head or base in a patch, a run that started, or a PR that left the open tables
  assert.equal(actionHolds(updateAsk(), mine('blocked', { headSha: 'a'.repeat(40) }), true), false)
  assert.equal(actionHolds(updateAsk(), mine('blocked', { baseRef: 'master' }), true), false)
  assert.equal(actionHolds(updateAsk(), mine('blocked', { agent: { state: 'running' } }), true), false)
  assert.equal(actionHolds(updateAsk(), row, false), false)
  assert.equal(drawerModel(input(mine('blocked', { headSha: 'a'.repeat(40) }), { confirm: updateAsk() })).actionAsk, null)
})

test('the Update done line says the session started and the row is refreshed when it ends', () => {
  assert.equal(actionDoneText(101, updateAsk(), people), '#101: update session started. The row is refreshed when it ends.')
})

// Resolve conflicts (section 9 of DESIGN.md, Direct actions): the Update session itself, offered only while GitHub reports the PR as conflicting, behind a confirmation of its own that names the PR, the method, and the force push
const conflicts = [{ kind: 'conflicts', label: 'Conflicts' }]
const resolveAsk = (patch: Partial<ActionConfirm> = {}): ActionConfirm => ({ type: 'action', action: 'resolveConflicts', repo: shown, viewer: 'vera-quill', reviewer: '', headSha: fullSha, baseRef: 'main', ...patch })
const offersResolve = (row: OpenRow, open = true): boolean => actionOffers(row, open).some((offer) => offer.action === 'resolveConflicts')

test('Resolve conflicts is offered only on the viewer\'s own conflicting PRs that target the primary branch, after Update branch, and not while a run of the PR is in flight', () => {
  assert.deepEqual(actionOffers(mine('blocked', { issues: conflicts }), true).map((offer) => [offer.action, offer.text]), [
    ['convertToDraft', 'Convert to draft'], ['requestReview', 'Request review'], ['update', 'Update branch'], ['resolveConflicts', 'Resolve conflicts'],
  ])
  assert.ok(offersResolve(mine('draft', { issues: conflicts })))
  // no Conflicts chip, whatever else the PR has: a blocked PR with failing CI, or GitHub not having computed mergeability yet
  assert.ok(!offersResolve(mine('blocked')))
  assert.ok(!offersResolve(mine('blocked', { issues: [{ kind: 'ciFailing', label: 'CI failing · 1', count: 1 }] })))
  // a stack's upper layer or a release PR has no Update session, so no Resolve conflicts either
  assert.ok(!offersResolve(mine('blocked', { issues: conflicts, baseRef: 'feat/import-reader', primaryBase: false })))
  // one run per PR
  assert.ok(!offersResolve(mine('blocked', { issues: conflicts, agent: { state: 'running' } })))
  assert.ok(!offersResolve(mine('blocked', { issues: conflicts, agent: { state: 'queued' } })))
  assert.ok(offersResolve(mine('blocked', { issues: conflicts, agent: { state: 'done' } })))
  // someone else's PR, or one that left the open tables
  assert.ok(!offersResolve(mine('blocked', { issues: conflicts, section: 'others', author: { login: 'alex-mendez', alias: 'Alex' } })))
  assert.ok(!offersResolve(mine('blocked', { issues: conflicts }), false))
})

test('the Resolve conflicts confirmation names the PR, the primary branch, the method with its fallback, and the force push with --force-with-lease', () => {
  const model = drawerModel(input(mine('blocked', { issues: conflicts }), { confirm: resolveAsk() })).actionAsk
  assert.ok(model !== null)
  assert.equal(model.heading, 'Resolve the conflicts between #101 and main?')
  assert.equal(model.title, 'fix(retry): back off between attempts')
  assert.match(model.effect, /^Starts an agent session that resolves the conflicts between fix\/retry and main by rebasing fix\/retry onto main, and force-pushes fix\/retry with --force-with-lease under your account, so the push is refused if fix\/retry has moved on from head 755b78b\./)
  assert.match(model.effect, /If a rebase is not workable \(someone else has commits on the branch, another PR is based on it, or it already holds a merge\), it merges main into fix\/retry instead and pushes without force\./)
  assert.match(model.effect, /It changes nothing but what the update and its conflicts need, and stops to ask when a conflict needs your judgment\.$/)
  assert.equal(model.caution, 'A rebase rewrites the PR\'s own commits and replaces fix/retry on GitHub. Nothing on main is rewritten.')
  assert.deepEqual([model.confirm, model.busy, model.canConfirm, model.reviewers], ['Start resolving conflicts', 'Starting session…', true, null])
  // no confirmation on a PR that does not offer it
  assert.equal(actionConfirmModel(mine('blocked'), resolveAsk(), people), null)
})

test('a Resolve conflicts request carries everything its confirmation displayed, and the confirmation is dropped when any of it changes or the conflicts are gone', () => {
  const request = actionRequest(101, resolveAsk(), 'tok')
  assert.equal(request.url, '/api/prs/101/actions')
  assert.deepEqual(request.init.headers, { 'Content-Type': 'application/json', 'X-Pit-View-Token': 'tok' })
  assert.deepEqual(JSON.parse(request.init.body ?? ''), { action: 'resolveConflicts', repo: shown, viewer: 'vera-quill', headSha: fullSha, base: 'main' })
  const row = mine('blocked', { issues: conflicts })
  assert.equal(actionBound(resolveAsk(), row, true, shown, 'Vera-Quill'), true)
  assert.equal(actionBound(resolveAsk(), row, true, shown, 'someone-else'), false)
  assert.equal(actionBound(resolveAsk(), row, true, 'other-org/other-repo', 'vera-quill'), false)
  // a new head or base in a patch, a run that started, conflicts that are gone, or a PR that left the open tables
  assert.equal(actionHolds(resolveAsk(), mine('blocked', { issues: conflicts, headSha: 'a'.repeat(40) }), true), false)
  assert.equal(actionHolds(resolveAsk(), mine('blocked', { issues: conflicts, baseRef: 'master' }), true), false)
  assert.equal(actionHolds(resolveAsk(), mine('blocked', { issues: conflicts, agent: { state: 'running' } }), true), false)
  assert.equal(actionHolds(resolveAsk(), mine('blocked'), true), false)
  assert.equal(actionHolds(resolveAsk(), row, false), false)
  assert.equal(drawerModel(input(mine('blocked'), { confirm: resolveAsk() })).actionAsk, null)
})

test('the Resolve conflicts done line says the session started and the row is refreshed when it ends', () => {
  assert.equal(actionDoneText(101, resolveAsk(), people), '#101: session to resolve conflicts started. The row is refreshed when it ends.')
})

test('the drawer offers Squash and merge on a HAS_HOOKS row only when nothing else withholds it, as it does for CLEAN', async () => {
  for (const [name, patch, contexts, expected] of hasHooksCases) {
    const hooks = await derivedRow({ ...patch, mergeStateStatus: 'HAS_HOOKS' }, contexts)
    const clean = await derivedRow({ ...patch, mergeStateStatus: 'CLEAN' }, contexts)
    const offered = (row: OpenRow): boolean => actionOffers(row, true).some((offer) => offer.action === 'merge')
    assert.equal(offered(hooks), expected, `HAS_HOOKS, ${name}`)
    assert.equal(offered(clean), expected, `CLEAN, ${name}`)
  }
})

// a bot's PR (Dependabot's, say), derived from the same fixture PR with only its author changed, so the merge state, the bots group, and the chips come from the derivation
const botRow = (patch: Partial<RawOpenPr> = {}, contexts?: RawCheckContext[]): Promise<OpenRow> =>
  derivedRow({ author: { login: 'dependabot', avatarUrl: 'https://example.test/bot.png' }, ...patch } as Partial<RawOpenPr>, contexts)

const idleReview = { state: 'idle', label: 'Review', action: { kind: 'review', label: 'Review' }, lastReviewAt: null } as unknown as AgentCell

test('a bot\'s PR that reads Ready offers Squash and merge and no other action, and its idle Agent button reads Merge', async () => {
  const row = await botRow()
  assert.deepEqual([row.section, row.group, row.merge.state, row.primaryBase], ['others', 'bots', 'ready', true])
  assert.deepEqual(actionOffers(row, true).map((offer) => [offer.action, offer.text]), [['merge', 'Squash and merge']])
  assert.deepEqual(drawerModel(input(row)).actions.map((offer) => offer.action), ['merge'])
  assert.equal(showsMerge(row), true)
  const idle = cellModel(idleReview, row.number, Date.parse(scenario.now), showsMerge(row))
  assert.deepEqual(idle.state === 'idle' ? [idle.button, idle.ask] : null, ['Merge', 'merge'])
  // nothing is asked until a click opens the confirmation, and a PR that left the open tables offers nothing
  assert.equal(drawerModel(input(row)).actionAsk, null)
  assert.deepEqual(actionOffers(row, false), [])
})

test('a bot\'s PR that is a draft, conflicts, is unstable, has a failing or running check, is still checking, is not approved, or targets another branch offers neither Merge nor Squash and merge', async () => {
  const cases: [string, Partial<RawOpenPr>, RawCheckContext[] | undefined][] = [
    ['draft', { isDraft: true }, undefined],
    ['conflicting', { mergeable: 'CONFLICTING' }, undefined],
    ['dirty', { mergeStateStatus: 'DIRTY' }, undefined],
    ['unstable', { mergeStateStatus: 'UNSTABLE' }, undefined],
    ['failing check', {}, failingRun],
    ['running check', {}, pendingRun],
    // the viewer's own PR is offered Merge while GitHub is still checking; a bot's is not
    ['checking', { mergeStateStatus: 'UNKNOWN', mergeable: 'UNKNOWN' }, undefined],
    ['not approved', { reviewDecision: 'REVIEW_REQUIRED' }, undefined],
    ['changes requested', { reviewDecision: 'CHANGES_REQUESTED' }, undefined],
    ['release target', { baseRefName: 'release/2' }, undefined],
    ['master where main is primary', { baseRefName: 'master' }, undefined],
  ]
  for (const [name, patch, contexts] of cases) {
    const row = await botRow(patch, contexts)
    assert.equal(row.group, 'bots', name)
    assert.deepEqual(actionOffers(row, true), [], name)
    assert.equal(showsMerge(row), false, name)
    const idle = cellModel(idleReview, row.number, Date.parse(scenario.now), showsMerge(row))
    assert.deepEqual(idle.state === 'idle' ? [idle.button, idle.ask] : null, ['Review', undefined], name)
    // and a merge confirmation asked while it still offered Merge is dropped now
    assert.equal(actionHolds(mergeAsk(row.headSha, row.baseRef), row, true), false, name)
  }
  // the checking case is the one where the viewer's own PR and a bot's PR differ
  assert.equal(showsMerge(await derivedRow({ mergeStateStatus: 'UNKNOWN', mergeable: 'UNKNOWN' })), true)
})

test('a bot\'s PR merge confirmation says it is a bot\'s PR, names whose it is, the full head, and the base, and sends only those once confirmed', async () => {
  const row = await botRow()
  const ask = mergeAsk(row.headSha, row.baseRef)
  const model = drawerModel(input(row, { confirm: ask })).actionAsk
  assert.ok(model !== null)
  assert.equal(model.heading, `Squash and merge bot PR #${row.number} into main?`)
  assert.match(model.effect, /^This is a bot's PR, opened by dependabot \(@dependabot\), not yours\./)
  assert.ok(model.effect.includes(`at head ${row.headSha} into one commit on main under your account`), model.effect)
  assert.match(model.effect, /The head branch is not deleted\. The merge cannot be undone from Pit View\.$/)
  assert.deepEqual([model.confirm, model.busy, model.caution, model.session, model.reviewers], ['Squash and merge', 'Merging…', null, null, null])
  assert.deepEqual(JSON.parse(actionRequest(row.number, ask, 'tok').init.body ?? ''), { action: 'merge', repo: shown, headSha: row.headSha, base: 'main' })
  // a patch that moves the head or the base drops it before anything is sent
  assert.equal(actionHolds(ask, row, true), true)
  assert.equal(actionHolds(ask, { ...row, headSha: 'c'.repeat(40) }, true), false)
  assert.equal(actionHolds(ask, { ...row, baseRef: 'release/2' }, true), false)
  // the viewer's own PR keeps its own words
  assert.match(actionConfirmModel(await derivedRow({}), mergeAsk((await derivedRow({})).headSha), people)?.heading ?? '', /^Squash and merge #102 into main\?$/)
})

test('any other confirmation on a bot\'s PR, or a merge confirmation on a human\'s PR in Others\', is never built', async () => {
  const row = await botRow()
  for (const action of ['markReady', 'convertToDraft', 'requestReview', 'update', 'resolveConflicts'] as const) {
    assert.equal(actionConfirmModel(row, { ...mergeAsk(row.headSha), action }, people), null, action)
  }
  const human = await derivedRow({ author: { login: 'lee-park', avatarUrl: 'https://example.test/lee.png' } } as Partial<RawOpenPr>)
  assert.deepEqual([human.section, human.group], ['others', 'readyToMerge'])
  assert.deepEqual(actionOffers(human, true), [])
  assert.equal(actionConfirmModel(human, mergeAsk(human.headSha), people), null)
})
