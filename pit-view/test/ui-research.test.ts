// test/ui-research.test.ts
// research on register lines on the fake document (section 16 of DESIGN.md, Research on register lines): an Inbox line shows its verdict as a chip and its evidence as text, a line with none shows nothing, and the Research panel says the schedule, the latest run, and why a start is refused, and its button sends one POST with the page's token. Every line and run is invented, and this is the fake document, not a browser
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { ResearchRun, ResearchView } from '../src/research.ts'
import type { InboxAnswer, InboxLine } from '../src/triage.ts'
import { emptyInboxState, inboxPage } from '../public/inboxview.ts'
import { researchPanel, runText, startResearch, verdictTone, willText } from '../public/verdictview.ts'
import { installFakeBrowser } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const lineOf = (number: number, over: Partial<InboxLine> = {}): InboxLine => ({
  number, sourceKind: 'meeting', key: `invented/${number}`, text: `Invented line ${number}`, owner: null, askedBy: null, due: null, status: 'open', verdict: null, evidence: null, statedVerdict: null, statedEvidence: null, sourceUrl: null,
  group: null, detail: null, weeks: null, tickets: [], prs: [], firstBatch: 1, lastBatch: 1, dismissedAt: null, dismissedWhy: null, dismissedBy: null, mergedInto: null,
  rank: null, why: null, offer: { title: `Invented line ${number}`, ticketKey: null }, rename: null, ...over,
})

const answer: InboxAnswer = {
  work: 'ok',
  note: null,
  today: null,
  batches: [{ id: 2, sourceKind: 'meeting', sourceId: 'invented-a', title: 'Invented standup', url: null, receivedAt: null, lines: [
    lineOf(7, { verdict: 'Done', evidence: 'Merged in invented PR #31 (<b>abc1234</b>), src/invented.ts:12' }),
    lineOf(8, { verdict: 'Can\'t verify', evidence: 'Needs the invented QA database, which this run does not read' }),
    lineOf(9),
    lineOf(10, { sourceKind: 'sow', verdict: 'Not started', evidence: 'Invented finding', statedEvidence: 'PLN-10 <b>done</b>' }),
    lineOf(11, { sourceKind: 'sow', statedEvidence: 'PLN-11 open' }),
  ] }],
  counts: { waiting: 5, linked: 0, dismissed: 0 },
}

const runOf = (over: Partial<ResearchRun> = {}): ResearchRun => ({
  id: 3, repo: 'example/orbit', origin: 'auto', actor: 'pit-view', runner: 'claude', model: 'sonnet', status: 'done', startedAt: '2026-12-21T15:35:00.000Z', finishedAt: '2026-12-21T15:50:00.000Z',
  dir: '~/.local/state/pit-view/research/3', cwd: '~/code/orbit', sessionId: null, lines: 3, researched: 3, left: 0, batch: 4, verdicts: 3, summary: 'Invented summary', note: null, ...over,
})

const viewOf = (over: Partial<ResearchView> = {}): ResearchView => ({
  settings: { enabled: true, hours: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '10:35', to: '12:35' } },
  next: '2026-12-22T15:35:00.000Z',
  blocked: null,
  running: null,
  runs: [runOf()],
  will: { runner: 'claude', model: 'sonnet', openLines: 57, linesPerRun: 40, stopAfterMinutes: 60 },
  ...over,
})

const now = Date.parse('2026-12-21T16:00:00.000Z')

test('an Inbox line shows its research verdict as a chip and its evidence as text, a line no research has reached shows neither, and what the source states is headed as its own', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    root.replaceChildren(...inboxPage(answer, [], emptyInboxState()) as unknown as FakeElement[])
    const done = root.querySelector('article[data-line="7"]')!
    assert.equal(done.querySelector('[data-verdict-chip]')!.textContent, 'Done')
    assert.match(done.querySelector('[data-verdict-chip]')!.getAttribute('class') ?? '', /tone-green/)
    assert.equal(done.querySelector('[data-evidence]')!.textContent, 'Merged in invented PR #31 (<b>abc1234</b>), src/invented.ts:12')
    assert.equal(done.querySelector('[data-evidence]')!.querySelectorAll('b').length, 0)
    const unknown = root.querySelector('article[data-line="8"]')!
    assert.equal(unknown.querySelector('[data-verdict-chip]')!.textContent, 'Can\'t verify')
    assert.match(unknown.querySelector('[data-verdict-chip]')!.getAttribute('class') ?? '', /tone-amber/)
    assert.equal(root.querySelector('article[data-line="9"]')!.querySelector('[data-verdict]'), null)
    assert.equal(root.querySelector('article[data-line="9"]')!.querySelector('[data-stated]'), null)
    // the sheet's evidence and research's stand apart, each under its own heading, and the sheet's alone brings no verdict
    const both = root.querySelector('article[data-line="10"]')!
    assert.equal(both.querySelector('[data-stated]')!.textContent, 'Stated in the sheetPLN-10 <b>done</b>')
    assert.equal(both.querySelector('[data-verdict]')!.textContent, 'Found by researchNot startedInvented finding')
    const stated = root.querySelector('article[data-line="11"]')!
    assert.equal(stated.querySelector('[data-stated-evidence]')!.textContent, 'PLN-11 open')
    assert.equal(stated.querySelector('[data-verdict]'), null)
    // a verdict outside research-items' list, which a research batch sent by hand may give, is drawn gray
    assert.equal(verdictTone('Invented other'), 'gray')
  } finally {
    browser.restore()
  }
})

test('the Research panel says the schedule, the latest run and what it posted, and why a start is refused, under the Inbox\'s counts', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('main')
    root.replaceChildren(...inboxPage(answer, [], emptyInboxState(), researchPanel(viewOf(), { busy: false, error: null }, now)) as unknown as FakeElement[])
    const panel = root.querySelector('[data-research]')!
    assert.equal(root.children.indexOf(panel), 1)
    assert.match(panel.querySelector('[data-research-schedule]')!.textContent, /^Runs once a day on Mon, Tue, Wed, Thu, Fri, 10:35 AM to 12:35 PM; next /)
    assert.equal(panel.querySelector('[data-research-run]')!.textContent, 'Run 3 (scheduled) ended 10m ago: 3 verdicts posted as batch 4.')
    assert.equal(panel.querySelector('[data-research-start]')!.getAttribute('disabled'), null)

    root.replaceChildren(researchPanel(viewOf({ settings: null, next: null, runs: [], blocked: 'set cloneDir in the config to your local clone of example/orbit before starting a research run' }), { busy: false, error: null }, now) as unknown as FakeElement)
    assert.match(root.textContent, /Not scheduled: research in config\.json sets its days and hours\./)
    assert.match(root.textContent, /No research run yet\./)
    assert.match(root.querySelector('[data-research-blocked]')!.textContent, /A run cannot start now: set cloneDir/)
    assert.notEqual(root.querySelector('[data-research-start]')!.getAttribute('disabled'), null)

    const running = runOf({ status: 'running', finishedAt: null, origin: 'manual', actor: 'pit-view', batch: null, verdicts: null })
    root.replaceChildren(researchPanel(viewOf({ running, runs: [running], blocked: 'research run 3 is already running' }), { busy: false, error: 'invented refusal' }, now) as unknown as FakeElement)
    assert.equal(root.querySelector('[data-research-run]')!.textContent, 'Run 3 (started by pit-view) is looking into 3 open lines, started 25m ago.')
    // a run in flight is said once, not again as the reason a start is refused
    assert.equal(root.querySelector('[data-research-blocked]'), null)
    assert.equal(root.querySelector('[data-research-error]')!.textContent, 'invented refusal')

    assert.equal(runText(runOf({ status: 'failed', batch: null, verdicts: null, note: 'badBatch: items[0].verdict must be one of Done, In progress, Not started, Can\'t verify, Not code' }), now), 'Run 3 (scheduled) failed 10m ago: badBatch: items[0].verdict must be one of Done, In progress, Not started, Can\'t verify, Not code.')
    assert.equal(runText(runOf({ batch: 5, verdicts: 1, left: 4 }), now), 'Run 3 (scheduled) ended 10m ago: 1 verdict posted as batch 5, 4 left for the next run.')
  } finally {
    browser.restore()
  }
})

test('Run research now sends one POST to /api/research/runs with the page\'s token and no body', async () => {
  const sent: { url: string, method: string, headers: Record<string, string>, body: unknown }[] = []
  const browser = installFakeBrowser((async (url: string, init: RequestInit) => {
    sent.push({ url, method: String(init.method), headers: init.headers as Record<string, string>, body: init.body })
    return new Response(JSON.stringify(runOf({ id: 4, status: 'running' })), { status: 201, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch)
  try {
    const started = await startResearch('page-token')
    assert.ok(started.ok)
    assert.equal(started.value.id, 4)
    assert.deepEqual(sent, [{ url: '/api/research/runs', method: 'POST', headers: { 'X-Pit-View-Token': 'page-token' }, body: undefined }])
  } finally {
    browser.restore()
  }
})

test('the panel says beside Run research now what the click will do, and the button names that text as its description', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const root = browser.document.createElement('div')
    root.replaceChildren(researchPanel(viewOf(), { busy: false, error: null }, now) as unknown as FakeElement)
    const help = root.querySelector('[data-research-will]')!
    assert.equal(help.textContent, willText(viewOf().will))
    assert.equal(root.querySelector('[data-research-start]')!.getAttribute('aria-describedby'), help.getAttribute('id'))
    assert.equal(willText(viewOf().will), 'Run research now starts one Claude Code session (model sonnet) in your clone at once. It takes up to 40 of the 57 open register lines: first those never researched (today\'s ranked ones in rank order, then the highest numbers), then those researched longest ago. It is told to only read the repository and GitHub (a git fetch is its one write to the clone), and no database, environment, or cloud account. When the run ends, Pit View checks the batch of verdicts the session wrote. If it passes, each line in it gets its verdict and evidence, replacing any from an earlier run, and register lines are linked to work items by ticket key. A batch that is missing or fails the check posts nothing, and neither does a session that reports that it failed. A session that ends or is stopped without a readable result still has the verdicts it finished posted, if they pass the same check. A line that gets no verdict keeps what it had and waits for a later run. The session is told to start no new line after 45 minutes; the limit Pit View enforces is a stop at 60.')
    const codex = willText({ ...viewOf().will, runner: 'codex', model: null, openLines: 1 })
    assert.match(codex, /^Run research now starts one Codex session \(its default model\) in your clone at once\. It takes the 1 open register line\./)
    assert.match(willText({ ...viewOf().will, openLines: 3 }), /It takes all 3 open register lines, /)
    assert.equal(willText({ ...viewOf().will, openLines: 0 }), 'No register line is open, so Run research now records a finished run and starts no session.')
    // with the read failed there is nothing to say about the click
    root.replaceChildren(researchPanel(null, { busy: false, error: null }, now) as unknown as FakeElement)
    assert.equal(root.querySelector('[data-research-will]'), null)
  } finally {
    browser.restore()
  }
})

test('the 45 minutes the helper text gives is the research command\'s own limit', () => {
  const prompt = readFileSync(new URL('../../prompts/research/research-items.md', import.meta.url), 'utf8')
  assert.match(prompt, /once 45 minutes have passed, start no more lines/)
})
