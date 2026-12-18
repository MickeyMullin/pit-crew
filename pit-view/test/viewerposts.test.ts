// test/viewerposts.test.ts
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { test } from 'node:test'
import { githubTablesVersion, openCache, schemaVersion } from '../src/cache.ts'
import {
  commentHeadLines, commentReviewedCommit, commentsPageSize, createGh, reviewsPageSize, fetchNewPrs, fetchOpenPrs, fetchPr, newPrsQuery, openPrsQuery, singlePrQuery, viewerPosts,
} from '../src/github.ts'
import type { OpenPage, RawComment, RawOpenPr, RawReview, RawSentComment, SentOpenPr } from '../src/github.ts'
import { scenario } from './fixtures/scenario.ts'
import { fakeRunner, fakeTime, field, ok, openPage1, tempDir } from './helpers.ts'

// every SHA, login, and URL below is invented
const head = 'c0ffee1234567890abcdef1234567890abcdef12'
const older = 'feed0000aaaabbbbccccddddeeeeffff11112222'
const viewer = scenario.viewer
const prUrl = 'https://github.com/octo-example/orbit/pull/118'

const reportBody = (sha: string): string => `Reviewed commit: \`feature/orbit-tune\` @ \`${sha}\`\n\n## Summary\n\n- **P2**\n  - Something invented (src/orbit.ts)\n`

const sent = (over: Partial<RawSentComment> & { body: string }): RawSentComment => ({
  databaseId: 9001,
  author: { login: viewer },
  createdAt: '2026-10-26T12:00:00Z',
  url: `${prUrl}#issuecomment-9001`,
  ...over,
})

const kept = (over: Partial<RawComment> = {}): RawComment => ({
  databaseId: 9001,
  author: { login: viewer },
  createdAt: '2026-10-26T12:00:00Z',
  url: `${prUrl}#issuecomment-9001`,
  reviewedCommit: null,
  ...over,
})

const review = (over: Partial<RawReview> = {}): RawReview => ({
  databaseId: 7001,
  author: { login: viewer },
  state: 'APPROVED',
  submittedAt: '2026-10-26T11:00:00Z',
  commit: { oid: head },
  ...over,
})

type PostsInput = Parameters<typeof viewerPosts>[0]
const pr = (over: Partial<PostsInput> = {}): PostsInput => ({
  url: prUrl,
  latestReviews: { nodes: [] },
  latestOpinionatedReviews: { nodes: [] },
  submittedReviews: { totalCount: 0, nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  ...over,
})

// the query

test('the open list, the one-PR refresh, and Get new all ask for the newest 50 plain comments with what a post needs, its author\'s type included, and nothing more', () => {
  assert.equal(commentsPageSize, 50)
  for (const query of [openPrsQuery, singlePrQuery, newPrsQuery]) {
    assert.match(query, /\bcomments\(last: 50\) \{ totalCount nodes \{ databaseId author \{ __typename login \} createdAt url body \} \}/)
  }
})

test('the open list, the one-PR refresh, and Get new all ask for the newest 50 submitted reviews with their bodies, which keep what a re-request or a newer review drops from latestReviews and are read for their P3 findings', () => {
  assert.equal(reviewsPageSize, 50)
  for (const query of [openPrsQuery, singlePrQuery, newPrsQuery]) {
    assert.match(query, /\bsubmittedReviews: reviews\(last: 50, states: \[APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED\]\) \{ totalCount nodes \{ databaseId author \{ __typename login \} state submittedAt commit \{ oid \} body \} \}/)
  }
})

// reading a comment's body

test('a comment\'s commit is the SHA on its first Reviewed commit line, and a comment without one has none', () => {
  assert.equal(commentReviewedCommit(reportBody('c0ffee1')), 'c0ffee1')
  assert.equal(commentReviewedCommit(reportBody('C0FFEE1')), 'c0ffee1')
  assert.equal(commentReviewedCommit(`**Reviewed commit:** \`main\` @ \`${head}\``), head)
  assert.equal(commentReviewedCommit('\r\nReviewed commit: `main` @ `abc1234`\r\nmore'), 'abc1234')
  assert.equal(commentReviewedCommit('Thanks, looks good to me.'), null)
  assert.equal(commentReviewedCommit(''), null)
})

test('a Reviewed commit line inside a quoted block or a fenced code block is not the comment\'s own', () => {
  assert.equal(commentReviewedCommit(`> ${reportBody('c0ffee1')}\nAgreed with the above.`), null)
  assert.equal(commentReviewedCommit(`  > Reviewed commit: \`main\` @ \`c0ffee1\`\n\nReplying to this.`), null)
  assert.equal(commentReviewedCommit('```\nReviewed commit: `main` @ `c0ffee1`\n```\nThe format is above.'), null)
  assert.equal(commentReviewedCommit('~~~md\nReviewed commit: `main` @ `c0ffee1`\n~~~'), null)
  // a quoted paragraph's unmarked lines are still the quote, up to the blank line that ends it
  assert.equal(commentReviewedCommit('> Previous report:\nReviewed commit: `main` @ `c0ffee1`'), null)
  assert.equal(commentReviewedCommit('> Previous report:\nReviewed commit: `main` @ `c0ffee1`\n\nReviewed commit: `main` @ `feed000`'), 'feed000')
  // an empty quoted line or a block that interrupts the paragraph ends it, so the comment's own line after it counts
  assert.equal(commentReviewedCommit('> Earlier review\n>\nReviewed commit: `main` @ `feed000`'), 'feed000')
  assert.equal(commentReviewedCommit('> Earlier review\n## Reviewed commit: `main` @ `feed000`'), 'feed000')
  assert.equal(commentReviewedCommit('> Earlier review\n- Reviewed commit: `main` @ `feed000`'), 'feed000')
  // emphasis does not interrupt, so a bold line right after a quote is still the quote
  assert.equal(commentReviewedCommit('> Earlier review\n**Reviewed commit:** `main` @ `c0ffee1`'), null)
  // nested quote markers are a quote too
  assert.equal(commentReviewedCommit('> > Reviewed commit: `main` @ `c0ffee1`'), null)
  // a fence closes only on a fence of its own character at least as long: a tilde fence or a shorter one inside does not close it
  assert.equal(commentReviewedCommit('```\n~~~\nReviewed commit: `main` @ `c0ffee1`\n```'), null)
  assert.equal(commentReviewedCommit('````\n```\nReviewed commit: `main` @ `c0ffee1`\n````'), null)
  assert.equal(commentReviewedCommit('```\nReviewed commit: `main` @ `c0ffee1`\n``` not a close\nReviewed commit: `main` @ `feed000`'), null)
  // inline code that starts with three backticks opens no fence, so the line after it is the comment's own
  assert.equal(commentReviewedCommit('```x``` is inline\nReviewed commit: `main` @ `feed000`'), 'feed000')
  // after a fence closes, the comment's own line counts
  assert.equal(commentReviewedCommit('~~~~\ncode\n~~~~~\nReviewed commit: `main` @ `feed000`'), 'feed000')
  // a quote does not hide the comment's own line after it
  assert.equal(commentReviewedCommit(`> Reviewed commit: \`main\` @ \`c0ffee1\`\n\nReviewed commit: \`main\` @ \`feed000\``), 'feed000')
})

test('only the first Reviewed commit line counts: a later one never stands in for it, even when the first names no SHA', () => {
  assert.equal(commentReviewedCommit(`${reportBody('c0ffee1')}\nReviewed commit: \`main\` @ \`feed000\``), 'c0ffee1')
  assert.equal(commentReviewedCommit('Reviewed commit: pending\nReviewed commit: `main` @ `feed000`'), null)
  // a first line with no SHA after @ names no commit, even when its branch name looks like one
  assert.equal(commentReviewedCommit('Reviewed commit: `deadbeef` @ pending'), null)
  assert.equal(commentReviewedCommit('Reviewed commit: `deadbeef`'), null)
  assert.equal(commentReviewedCommit('Reviewed commit: `deadbeef` @ `main`\nReviewed commit: `main` @ `feed000`'), null)
})

test('only the first lines of a body are read', () => {
  const filler = Array.from({ length: commentHeadLines - 1 }, (_, index) => `line ${index + 1}`).join('\n')
  assert.equal(commentHeadLines, 20)
  assert.equal(commentReviewedCommit(`${filler}\nReviewed commit: \`main\` @ \`c0ffee1\``), 'c0ffee1')
  assert.equal(commentReviewedCommit(`${filler}\nline 20\nReviewed commit: \`main\` @ \`c0ffee1\``), null)
})

// the viewer's posts

test('the viewer\'s posts: a review at its commit with its form, and a comment at the commit its Reviewed commit line names, oldest first', () => {
  const result = viewerPosts(pr({
    latestReviews: { nodes: [review({ databaseId: 7002, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-26T13:00:00Z', commit: { oid: head.toUpperCase() } })] },
    comments: { totalCount: 1, nodes: [kept({ reviewedCommit: 'feed000', createdAt: '2026-10-26T12:00:00Z' })] },
  }), viewer)
  assert.deepEqual(result, {
    posts: [
      { kind: 'comment', form: 'comment', commit: 'feed000', at: '2026-10-26T12:00:00Z', url: `${prUrl}#issuecomment-9001` },
      { kind: 'review', form: 'requestChanges', commit: head, at: '2026-10-26T13:00:00Z', url: `${prUrl}#pullrequestreview-7002` },
    ],
    reviewsComplete: true,
    commentsComplete: true,
  })
})

test('a review a re-request dropped from latestReviews, and an earlier one a newer review replaced, are still the viewer\'s posts, each once', () => {
  // the viewer commented at an older commit, then approved at the head; a re-request then dropped the viewer from latestReviews, and latestOpinionatedReviews keeps only the approval
  const commented = review({ databaseId: 7020, state: 'COMMENTED', submittedAt: '2026-10-26T10:00:00Z', commit: { oid: older } })
  const approved = review({ databaseId: 7021, state: 'APPROVED', submittedAt: '2026-10-26T12:00:00Z', commit: { oid: head } })
  const theirs = review({ databaseId: 7022, author: { login: 'alex-mendez' }, state: 'COMMENTED', submittedAt: '2026-10-26T11:00:00Z' })
  const result = viewerPosts(pr({
    latestReviews: { nodes: [] },
    latestOpinionatedReviews: { nodes: [approved] },
    submittedReviews: { totalCount: 3, nodes: [commented, theirs, approved] },
  }), viewer)
  assert.deepEqual(result.posts.map((post) => [post.form, post.commit, post.url]), [
    ['comment', older, `${prUrl}#pullrequestreview-7020`],
    ['approve', head, `${prUrl}#pullrequestreview-7021`],
  ])
  assert.equal(result.reviewsComplete, true)
  // a comment review alone, after a re-request, is in neither latest list and still a post
  const only = viewerPosts(pr({ submittedReviews: { totalCount: 1, nodes: [commented] } }), viewer)
  assert.deepEqual(only.posts.map((post) => post.form), ['comment'])
})

test('a PR with more submitted reviews than were read says its list may be missing an older review, and the latest lists still add the viewer\'s newest past them', () => {
  const nodes = Array.from({ length: reviewsPageSize }, (_, index) => review({ databaseId: 7100 + index, author: { login: 'sam-tran' } }))
  assert.equal(viewerPosts(pr({ submittedReviews: { totalCount: reviewsPageSize, nodes } }), viewer).reviewsComplete, true)
  const beyond = viewerPosts(pr({ submittedReviews: { totalCount: reviewsPageSize + 2, nodes }, latestOpinionatedReviews: { nodes: [review({ databaseId: 7001 })] } }), viewer)
  assert.equal(beyond.reviewsComplete, false)
  assert.deepEqual(beyond.posts.map((post) => post.url), [`${prUrl}#pullrequestreview-7001`])
})

test('each review form is read, a pending review is no post, and a review in both latest lists counts once', () => {
  const forms = (state: RawReview['state']) => viewerPosts(pr({ latestReviews: { nodes: [review({ state, submittedAt: state === 'PENDING' ? null : '2026-10-26T11:00:00Z' })] } }), viewer).posts.map((post) => post.form)
  assert.deepEqual(forms('APPROVED'), ['approve'])
  assert.deepEqual(forms('CHANGES_REQUESTED'), ['requestChanges'])
  assert.deepEqual(forms('COMMENTED'), ['comment'])
  assert.deepEqual(forms('DISMISSED'), ['dismissed'])
  assert.deepEqual(forms('PENDING'), [])
  const approval = review({ databaseId: 7003 })
  const comment = review({ databaseId: 7004, state: 'COMMENTED', submittedAt: '2026-10-26T12:30:00Z', commit: { oid: older } })
  const both = viewerPosts(pr({ latestReviews: { nodes: [comment] }, latestOpinionatedReviews: { nodes: [approval, comment] } }), viewer).posts
  assert.deepEqual(both.map((post) => [post.form, post.commit]), [['approve', head], ['comment', older]])
  // a review read before its id was fetched has no link, and is still told apart from the same one by its state, time, and commit
  const unnumbered = review({ databaseId: undefined })
  assert.deepEqual(viewerPosts(pr({ latestReviews: { nodes: [unnumbered] }, latestOpinionatedReviews: { nodes: [unnumbered] } }), viewer).posts.map((post) => post.url), [null])
})

test('a review or a comment by someone other than the viewer is not the viewer\'s post, even one at the head', () => {
  const result = viewerPosts(pr({
    latestReviews: { nodes: [review({ author: { login: 'alex-mendez' } }), review({ author: null, databaseId: 7010 })] },
    comments: { totalCount: 2, nodes: [kept({ author: { login: 'alex-mendez' }, reviewedCommit: head.slice(0, 7) }), kept({ author: null, databaseId: 9002, reviewedCommit: head.slice(0, 7) })] },
  }), viewer)
  assert.deepEqual(result.posts, [])
  // the login is compared without regard to case
  assert.equal(viewerPosts(pr({ comments: { totalCount: 1, nodes: [kept({ author: { login: viewer.toUpperCase() } })] } }), viewer).posts.length, 1)
  // with no viewer resolved yet, nothing is anyone's
  assert.deepEqual(viewerPosts(pr({ latestReviews: { nodes: [review()] } }), '').posts, [])
})

test('a viewer\'s comment without a Reviewed commit line is a post at an unknown commit, never one at the head', () => {
  const result = viewerPosts(pr({ comments: { totalCount: 1, nodes: [kept({ reviewedCommit: null })] } }), viewer)
  assert.equal(result.posts.length, 1)
  assert.equal(result.posts[0]?.commit, null)
})

test('a PR with more comments than were read says its list may be missing an older post; a row cached before version 27 reads as having no comments and no submitted reviews', () => {
  const nodes = Array.from({ length: commentsPageSize }, (_, index) => kept({ databaseId: 9100 + index, author: { login: 'sam-tran' } }))
  const full = viewerPosts(pr({ comments: { totalCount: commentsPageSize, nodes } }), viewer)
  assert.equal(full.commentsComplete, true)
  const beyond = viewerPosts(pr({ comments: { totalCount: commentsPageSize + 3, nodes } }), viewer)
  assert.deepEqual(beyond, { posts: [], reviewsComplete: true, commentsComplete: false })
  const { comments: _, submittedReviews: __, ...cachedBefore } = pr({ latestReviews: { nodes: [review()] } })
  assert.deepEqual(viewerPosts(cachedBefore, viewer), { posts: [{ kind: 'review', form: 'approve', commit: head, at: '2026-10-26T11:00:00Z', url: `${prUrl}#pullrequestreview-7001` }], reviewsComplete: true, commentsComplete: true })
})

// no body is kept

const withComments = (base: RawOpenPr, nodes: RawSentComment[]): SentOpenPr => ({ ...base, comments: { totalCount: nodes.length, nodes } })

const secretLine = 'invented body text that must not be kept'

test('every read of the open-PR query drops each comment\'s body and keeps the commit read from it, so neither a page, its snapshot, nor a cached row holds a body', async () => {
  const page = await openPage1()
  const nodes = page.data.repository!.pullRequests.nodes
  const first = nodes[0]!
  const comments = [
    sent({ body: `${reportBody('c0ffee1')}\n${secretLine}` }),
    sent({ databaseId: 9002, author: { login: 'alex-mendez' }, url: `${prUrl}#issuecomment-9002`, body: `> ${reportBody('c0ffee1')}\n${secretLine}` }),
  ]
  const sentPage = { ...page, data: { ...page.data, repository: { ...page.data.repository!, pullRequests: { ...page.data.repository!.pullRequests, nodes: [withComments(first, comments), ...nodes.slice(1)] } } } }
  const { runner } = fakeRunner(async (args) => {
    if (args[0] === 'auth') return ok('gho_fixture_token\n')
    const query = field(args, 'query') ?? ''
    if (query.includes('query OpenPullRequests')) return ok(JSON.stringify({ ...sentPage, data: { ...sentPage.data, repository: { ...sentPage.data.repository, pullRequests: { ...sentPage.data.repository.pullRequests, pageInfo: { hasNextPage: false, endCursor: null } } } } }))
    if (query.includes('query SinglePullRequest')) return ok(JSON.stringify({ data: { rateLimit: page.data.rateLimit, repository: { defaultBranchRef: { name: 'main' }, pullRequest: { ...withComments(first, comments), state: 'OPEN' } } } }))
    if (query.includes('query NewPullRequests')) return ok(JSON.stringify({ data: { rateLimit: page.data.rateLimit, repository: { defaultBranchRef: { name: 'main' }, pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [withComments(first, comments)] } } } }))
    return ok('')
  })
  const gh = createGh(runner)
  const pages: OpenPage[] = []
  await fetchOpenPrs(gh, scenario.repo, (delivered) => {
    pages.push(delivered)
  })
  const delivered = pages[0]!
  const expected = { totalCount: 2, nodes: [
    { databaseId: 9001, author: { login: viewer }, createdAt: '2026-10-26T12:00:00Z', url: `${prUrl}#issuecomment-9001`, reviewedCommit: 'c0ffee1' },
    { databaseId: 9002, author: { login: 'alex-mendez' }, createdAt: '2026-10-26T12:00:00Z', url: `${prUrl}#issuecomment-9002`, reviewedCommit: null },
  ] }
  assert.deepEqual(delivered.prs[0]?.comments, expected)
  assert.doesNotMatch(JSON.stringify(delivered.raw), new RegExp(secretLine))
  // a PR the answer gives without the field stays without it
  assert.equal(delivered.prs[1]?.comments, undefined)
  const single = await fetchPr(gh, scenario.repo, first.number)
  assert.deepEqual(single.pr.comments, expected)
  assert.doesNotMatch(JSON.stringify(single), new RegExp(secretLine))
  const found = await fetchNewPrs(gh, scenario.repo, () => false)
  assert.deepEqual(found.prs[0]?.comments, expected)
  assert.doesNotMatch(JSON.stringify(found), new RegExp(secretLine))

  const cache = openCache({ path: ':memory:', clock: fakeTime().clock })
  const cycle = cache.startCycle(scenario.repo, 'manual')
  cache.writeOpenPage(cycle.id, delivered)
  cache.finishCycle(cycle.id)
  assert.deepEqual(cache.readPr(scenario.repo, first.number)?.pr.comments, expected)
  for (const row of cache.db.prepare('SELECT data AS text FROM prs UNION ALL SELECT payload FROM snapshots').all()) {
    assert.doesNotMatch(String(row.text), new RegExp(secretLine))
  }
  // the cached row gives the viewer's post at the commit its report names
  assert.deepEqual(viewerPosts(cache.readPr(scenario.repo, first.number)!.pr, viewer).posts.filter((post) => post.kind === 'comment'), [
    { kind: 'comment', form: 'comment', commit: 'c0ffee1', at: '2026-10-26T12:00:00Z', url: `${prUrl}#issuecomment-9001` },
  ])
  cache.close()
})

// the cache schema

test('version 27 added the submitted reviews and the comments to the open-PR query, so a cache from version 26 has its cached PRs refetched and keeps its runs', async () => {
  assert.equal(schemaVersion, 30)
  assert.equal(githubTablesVersion, 30)
  const { dir, cleanup } = await tempDir()
  try {
    const path = join(dir, 'cache.sqlite')
    openCache({ path, clock: fakeTime().clock }).close()
    const old = new DatabaseSync(path)
    old.exec('INSERT INTO prs (repo, number, state, updated_at, head_oid, fetched_at, cycle, last_seen_at, data) VALUES (\'octo-example/orbit\', 106, \'open\', \'2026-10-26T12:00:00Z\', \'abc\', \'2026-10-26T12:00:00Z\', 1, \'2026-10-26T12:00:00Z\', \'{"number":106}\')')
    old.exec('INSERT INTO runs (repo, number, command, args, label, runner, cwd, dir, started_at, finished_at, status) VALUES (\'octo-example/orbit\', 106, \'review-pr\', \'["106"]\', \'Review\', \'claude\', \'~/dev/orbit\', \'~/runs/1\', \'2026-10-26T12:00:00Z\', \'2026-10-26T12:10:00Z\', \'done\')')
    old.exec('UPDATE meta SET value = \'26\' WHERE key = \'schemaVersion\'')
    old.close()
    const cache = openCache({ path, clock: fakeTime().clock })
    assert.equal(Number(cache.db.prepare('SELECT count(*) AS n FROM prs').get()?.n), 0)
    assert.equal(Number(cache.db.prepare('SELECT count(*) AS n FROM runs').get()?.n), 1)
    assert.equal(cache.db.prepare('SELECT value FROM meta WHERE key = \'schemaVersion\'').get()?.value, String(schemaVersion))
    cache.close()
  } finally {
    await cleanup()
  }
})
