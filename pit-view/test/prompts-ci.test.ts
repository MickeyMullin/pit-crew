// test/prompts-ci.test.ts
// the review prompts' rules for CI and the head before a post, read from the prompt sources at the repository's root: a run never waits for CI or lets it choose the form (CI runs only after an approval, and branch protection gates the merge), reads only the reviewed head's newest run of each workflow when it reads CI as evidence, and re-reads the head before any post. A rewording that drops one of these changes what an unattended review posts
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { doneText, parseResult } from '../src/launcher.ts'

const root = join(import.meta.dirname, '..', '..')
const read = (path: string): Promise<string> => readFile(join(root, path), 'utf8')

const newestRule = '- **Only the reviewed head\'s newest run of each workflow counts.**'
const headRule = '- **Re-read the head before any post.**'
const ciNote = 'CI had not finished: nothing is posted'
const headNote = 'the head moved since the review: nothing is posted'

// the bullet that starts with this marker, up to the next bullet at its level, so a pin reads the rule and not the whole file
const bullet = (prompt: string, marker: string): string => {
  const at = prompt.indexOf(marker)
  assert.ok(at >= 0, `${marker} is present`)
  assert.equal(prompt.indexOf(marker, at + 1), -1, `${marker} appears once`)
  const end = prompt.indexOf('\n- ', at + marker.length)
  return prompt.slice(at, end < 0 ? undefined : end)
}

const choosers = [
  { name: 'review-pr', path: 'prompts/review/review-pr.md', ciRule: '- **CI never selects the form and is never waited for.**' },
  { name: 'review-stack', path: 'prompts/review/review-stack.md', ciRule: '- **CI never selects the form and is never waited for.**' },
  { name: 'review-dependabot', path: 'prompts/review/review-dependabot.md', ciRule: '- **CI is not an approval condition and is never waited for.**' },
]

for (const { name, path, ciRule } of choosers) {
  test(`${name} never waits for CI and never lets it choose the form`, async () => {
    const prompt = await read(path)
    const rule = bullet(prompt, ciRule)
    assert.match(rule, /CI runs only after an approval/)
    assert.match(rule, /branch protection, which requires green CI as well as an approval/)
    assert.match(rule, /Do not run `gh pr checks <[a-z-]+> --watch`/)
    assert.match(rule, /do not poll or sleep for CI/)
    assert.match(rule, /do not hold back/)
    // the prohibition is the only place the watch command appears, and nothing is left that waits or posts nothing for CI
    assert.equal(prompt.split('--watch').length - 1, 1, 'one mention of --watch')
    assert.doesNotMatch(prompt, /wait for it, then decide/)
    assert.doesNotMatch(prompt, /Waiting for CI to finish/)
    assert.ok(!prompt.includes(ciNote), 'no CI skip note')
    assert.ok(!prompt.includes('ciPending'), 'no ciPending reason')
  })

  test(`${name} reads CI as evidence for the reviewed head only, and only the newest run of each workflow`, async () => {
    const rule = bullet(await read(path), newestRule)
    assert.match(rule, /When you read CI as evidence/)
    assert.match(rule, /only its newest run/)
    assert.match(rule, /gh run list --commit <full-sha>/)
    assert.match(rule, /is not \"CI failed\"/)
    assert.match(rule, /a check canceled because a newer run replaced it/)
    assert.match(rule, /a gate job that failed only because the jobs it requires were canceled that way/)
    assert.match(rule, /not finished for this head, so it is neither a failure nor a reason to wait/)
    assert.match(rule, /Only a failure in the newest run on the reviewed head is CI failed\./)
  })

  test(`${name} re-reads the head before any post, and posts nothing in any form when it moved`, async () => {
    const rule = bullet(await read(path), headRule)
    assert.match(rule, /`gh pr view <[a-z-]+> --json headRefOid --jq \.headRefOid`/)
    assert.match(rule, /full SHA of the (commit|tip) this run reviewed/)
    assert.match(rule, /post nothing, in any form: an approval, a request for changes, and a comment alike/)
    assert.doesNotMatch(rule, /skip the wait/)
  })

  test(`${name} names the head-moved skip note only, and says nothing was posted and why`, async () => {
    const prompt = await read(path)
    assert.ok(prompt.includes(`\`${headNote}\``), 'the head note')
    assert.match(prompt, /nothing was posted and why/)
  })

  test(`${name} writes notPostedReason headMoved, never null, when nothing is posted because the head moved`, async () => {
    const nothing = bullet(await read(path), '- **When nothing is posted because the head moved**')
    assert.ok(nothing.includes('`\"notPostedReason\": \"headMoved\"`'), 'the head reason')
    assert.ok(!nothing.includes('\"notPostedReason\": null'), 'no null')
  })

  test(`${name} still requests changes on P0, P1, or P2 without waiting for CI`, async () => {
    const prompt = await read(path)
    assert.match(prompt, /\*\*Any P0, P1, or P2 finding: request changes\.?\*\*[^\n]*This form never waits for CI\./)
  })
}

for (const { name, path } of choosers.filter((entry) => entry.name !== 'review-dependabot')) {
  test(`${name} approves on no findings or P3 only whatever CI shows, and no longer has a CI-selected comment`, async () => {
    const prompt = await read(path)
    assert.ok(prompt.includes('**No findings at all, or P3 findings only: approve.**'), 'the approve form')
    assert.ok(!prompt.includes('and CI green: approve'), 'no CI condition on the approve form')
    assert.doesNotMatch(prompt, /This is the only case that posts a plain comment\./)
    assert.doesNotMatch(prompt, /but CI failed on the reviewed head's newest run: plain comment/)
    assert.match(bullet(prompt, '- **Approval carries no CI gate beyond the findings.**'), /Reading existing CI results as evidence remains allowed/)
  })
}

test('no prompt keeps the step that fell through to a plain comment when the wait for CI could not finish', async () => {
  for (const path of [...choosers.map((entry) => entry.path), 'prompts/review/review-dependabot-sweep.md', 'prompts/review/emit-json.md', 'prompts/review/no-post.md']) {
    const prompt = await read(path)
    assert.doesNotMatch(prompt, /fall(s|ing)? through to the plain-comment form/i, path)
    assert.doesNotMatch(prompt, /straight to the plain-comment form/, path)
    assert.doesNotMatch(prompt, /stop waiting, fall through/, path)
  }
  const dependabot = await read('prompts/review/review-dependabot.md')
  assert.ok(!dependabot.includes('anything else means a plain comment'), 'review-dependabot no longer comments on anything but a failed approval condition')
  assert.ok(!dependabot.includes('CI is green on the reviewed SHA'), 'review-dependabot no longer lists green CI as an approval condition')
  assert.match(dependabot, /CI is never that failed condition/)
  const stack = await read('prompts/review/review-stack.md')
  assert.ok(!stack.includes('but CI not green: plain comment'), 'review-stack no longer comments while CI is pending')
})

test('review-pr keeps the decline path, the owner\'s own action in an interactive session, as it was', async () => {
  const prompt = await read('prompts/review/review-pr.md')
  assert.ok(prompt.includes('- If the user declines to continue, post the current report on the PR so the outstanding findings are recorded, and say that you did. Post it as a plain `gh pr comment` whatever its findings\' priorities — this is your own PR, so the request-changes and approve forms under "Posting the report" do not apply to it.'))
})

test('review-stack makes the offer without waiting, and re-reads the head after the yes', async () => {
  const prompt = await read('prompts/review/review-stack.md')
  assert.match(bullet(prompt, headRule), /after the user's explicit yes/i)
  assert.doesNotMatch(prompt, /or CI that had not finished/)
})

test('review-stack names its report for the top layer\'s PR number, which is how Pit View finds it from every layer', async () => {
  const prompt = await read('prompts/review/review-stack.md')
  assert.match(prompt, /agents\/output\/STACK-<number>\.md`, where `<number>` is the top layer's PR number \(not the stack's repo-scoped `number`, and not its `id`\)/)
  assert.match(bullet(prompt, '- **If no file has that name, look for this stack\'s report under an earlier name'), /only when its `Reviewed stack:` line carries this stack's `number`/)
})

test('review-dependabot chooses the form before the report, and its Posted as line says when nothing was posted', async () => {
  const prompt = await read('prompts/review/review-dependabot.md')
  assert.match(prompt, /- Posted as: approval, comment, or request changes, and why, or `not posted` and why/)
  assert.match(bullet(prompt, headRule), /rewrite the report's `Posted as:` line/)
})

test('the sweep states the rules for each reviewer\'s post and reviews a clean bump left unposted fresh', async () => {
  const prompt = await read('prompts/review/review-dependabot-sweep.md')
  const rule = bullet(prompt, '- **Each reviewer\'s post follows `review-dependabot.md`\'s CI and head rules.**')
  assert.match(rule, /only the newest run of each workflow counts/)
  assert.match(rule, /No reviewer waits for CI or holds an approval back for it/)
  assert.match(rule, /re-reads the PR's head before any post/)
  assert.ok(rule.includes('`Posted: not posted: the head moved since the review`'))
  assert.ok(!rule.includes('CI had not finished'))
  assert.match(prompt, /posted nothing while CI had not finished or posted it as a comment while CI was unresolved/)
  assert.doesNotMatch(prompt, /conflict-free, and green CI/)
  // the sweep's own reason is about the sweep: a row left unposted because the head moved says so in its notes, and the reason stays a single review's
  const reason = bullet(prompt, '- `notPostedReason`: `"noPost"` when the invocation carried `--no-post`, otherwise `null`.')
  assert.match(reason, /`headMoved` is a single review's reason in `review-result@1`, which a sweep's result never carries/)
  assert.ok(rule.includes('its row\'s `notes` say `not posted: the head moved since the review`'), 'the row\'s notes')
  assert.match(prompt, /the set failing now in the head's newest run of each workflow/)
})

test('emit-json keeps the head-moved skip note, and notPostedReason no longer has ciPending', async () => {
  const emit = await read('prompts/review/emit-json.md')
  const notes = emit.split('\n').find((line) => line.startsWith('- Each step records `started` and then `done`'))
  assert.ok(notes, 'the skip-note line is present')
  assert.ok(notes.includes(`\`run with --no-post\`, or \`${headNote}\``), 'the head note follows the existing ones')
  assert.ok(!notes.includes(ciNote), 'no CI note')
  assert.match(notes, /A run skipped for it still ends `"done"`, with its report written and `notPostedReason` `"headMoved"`\./)
  const nullLine = emit.split('\n').find((line) => line.startsWith('  - It is null as well when nothing was posted'))
  assert.ok(nullLine, 'the null line is present')
  assert.match(nullLine, /the run failed before the post, no PR exists to post to, or the user declined the offer to post\./)
  assert.doesNotMatch(nullLine, /CI had not finished|the head moved/)
  const section = emit.slice(emit.indexOf('- `notPostedReason`: null when the post landed.'), emit.indexOf('- `report`: the report file\'s path'))
  assert.deepEqual([...section.matchAll(/^ {2}- `"([a-zA-Z]+)"`/gm)].map((match) => match[1]), ['noPost', 'ownPr', 'awaitingAnswer', 'ghFailed', 'postBlocked', 'headMoved'])
  assert.match(section, /- `"headMoved"`: the PR's head, re-read immediately before the post, /)
  assert.doesNotMatch(emit, /on `done` for [^.]*a CI wait that gave up/, 'a CI wait that gave up is a skip, not a done post')
  assert.doesNotMatch(emit, /ciPending/)
  const stack = emit.split('\n').find((line) => line.startsWith('- **`review-stack`\'s offer to post**'))
  assert.ok(stack?.includes(`\`${headNote}\``), 'the stack offer names the head note')
  assert.ok(stack?.includes('with `notPostedReason` `"headMoved"`'), 'the stack offer writes headMoved')
  assert.ok(!stack?.includes('`notPostedReason` null'), 'the stack offer writes null for neither')
  const ci = emit.split('\n').find((line) => line.startsWith('- `ci`:'))
  assert.match(ci ?? '', /as the run last read it, never waited for/)
})

test('no-post is unchanged in effect: with --no-post nothing posts, and no prompt waits for CI either way', async () => {
  const prompt = await read('prompts/review/no-post.md')
  assert.match(prompt, /- \*\*CI is read as the calling prompt reads it, never waited for\.\*\* No review prompt waits for CI to finish, so the flag removes no wait\./)
  assert.doesNotMatch(prompt, /--watch/)
})

test('a run that posted nothing because CI had not finished or the head moved reads as not posted in Pit View, and one written before the reasons existed reads as before', () => {
  const result = {
    schema: 'pit-crew/review-result@1', command: 'review-pr', status: 'done', target: { repo: 'octo-example/orbit', pr: 4123 },
    reviewed: { kind: 'commit', sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' }, verdict: 'clean', recommendation: null, findings: [],
    ci: 'pending', fixAttempts: 0, posted: null, notPostedReason: 'ciPending', report: '~/agents/output/PR-4123.md', question: null, error: null,
  }
  const text = (patch: Record<string, unknown>): string => {
    const parsed = parseResult(JSON.stringify({ ...result, ...patch }))
    assert.equal(parsed.ok, true)
    return parsed.ok ? doneText({ status: 'done', note: null, result: parsed.value, origin: 'auto' }, false) : ''
  }
  assert.equal(text({}), 'Clean · not posted')
  const changes = { verdict: 'changesRequested', ci: 'green', findings: [{ priority: 'P2', summary: 'Retry never backs off', files: ['src/retry.ts'] }] }
  assert.equal(text({ ...changes, notPostedReason: 'headMoved' }), 'Changes requested · not posted')
  // a result an earlier prompt wrote, with null for either case, reads as its verdict alone, as it did
  assert.equal(text({ notPostedReason: null }), 'Clean')
  assert.equal(text({ ...changes, notPostedReason: null }), 'Changes requested')
})

test('the specification states the rules the prompts do', async () => {
  const design = await read('pit-view/DESIGN.md')
  const lines = design.split('\n')
  const reason = lines.find((line) => line.startsWith('| `notPostedReason` | null when posted;'))
  assert.match(reason ?? '', /`ciPending` \(CI had not finished/)
  assert.match(reason ?? '', /`headMoved` \(the PR's head, re-read before the post/)
  assert.match(reason ?? '', /also null when nothing was posted for another reason \(the run failed first, no PR exists, or the owner declined the offer\)/)
  const ci = lines.find((line) => line.startsWith('| `ci` |'))
  assert.match(ci ?? '', /newest run of each workflow/)
  assert.match(design, /in the form the findings and CI select, and none while CI has not finished or once the head has moved off the commit reviewed/)
  assert.doesNotMatch(design, /reads as its verdict alone/)
  assert.match(design, /" · not posted" for `ciPending` or `headMoved`, whatever started the run/)
  assert.doesNotMatch(design, /a manual run, a run allowed to post, a stack review/)
  assert.match(design, /a run allowed to post, unless it reads `ciPending` or `headMoved`/)
})

test('the README says reviews approve without waiting for CI, and post nothing once the head has moved', async () => {
  const readme = await read('README.md')
  assert.ok(!readme.includes('(a plain comment when CI is not green)'))
  assert.ok(!readme.includes('once CI is green'))
  assert.match(readme, /submits an approval without waiting for CI, which runs only after an approval \(nothing is posted once the head has moved\)/)
  assert.match(readme, /offered without waiting for CI, and nothing once the head has moved/)
})
