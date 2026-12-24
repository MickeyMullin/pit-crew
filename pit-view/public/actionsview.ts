// public/actionsview.ts
// the drawer's direct actions (section 9 of DESIGN.md) as pure functions of the open row and the people the config lists: which actions a row offers, the confirmation each one asks, the request it sends, and the words for a refusal. drawer.ts makes the elements. Nothing here reads the DOM or the clock
import type { MineRow, OpenRow } from '../src/derive.ts'
import { runnerLabels, sentence, showsMerge, tokenHeader } from './agent.ts'
import { mergeAuthorOfRow } from './mergeoffer.ts'
import type { RunRequest } from './agent.ts'

// the actions this page offers; merge is always a squash into the PR's base branch, update starts an agent session that brings the PR's branch up to date with it, resolveConflicts starts that same session on a conflicting PR, close closes a PR a relevancy check found irrelevant, without merging it, and resolveP3 starts a session that resolves an approval's P3 findings on a new branch and opens a PR from it to the primary branch (section 8 of DESIGN.md, Resolve P3s)
export type ActionKind = 'merge' | 'markReady' | 'convertToDraft' | 'requestReview' | 'update' | 'resolveConflicts' | 'close' | 'resolveP3'

export const actionKinds: readonly ActionKind[] = ['merge', 'markReady', 'convertToDraft', 'requestReview', 'update', 'resolveConflicts', 'close', 'resolveP3']

// the actions that start the Update session, and so are bound to the viewer, the head, and the base their confirmation showed
const startsUpdate = (action: ActionKind): boolean => action === 'update' || action === 'resolveConflicts'

// a person the config lists, as far as a reviewer choice needs
export type PersonChoice = { login: string, alias: string }

// repo and viewer are the repository and the login the page showed when the action was asked; every request carries the repository back, and an update, a resolveConflicts, or a close the viewer too, since its session pushes, or the close posts, as the viewer. headSha and baseRef are what the row showed when the action was asked, in full, and a merge, an update, or a resolveConflicts request carries them, a close the head alone; the other actions have nothing more of the row to be bound to. runId and comment are a close's alone: the relevancy check the confirmation showed, and what its comment box holds, which starts as the check's reason. draft is a review request's alone: whether the PR was a draft when the action was asked, which its text and its request follow, since a draft is marked ready before the review is requested
// branch and findings are a resolveP3's alone: the new branch and the P3 findings the confirmation showed, with baseRef the primary branch its PR targets
export type ActionConfirm = { type: 'action', action: ActionKind, repo: string, viewer: string, reviewer: string, headSha: string, baseRef: string, runId?: number, comment?: string, draft?: boolean, branch?: string, findings?: string[], freshSession?: boolean, provider?: 'claude' | 'codex' }

// reason is set only on an offer that cannot be taken now, whose button is shown disabled with it: Update branch and Resolve conflicts while neither Claude nor Codex can run update-pr
export type ActionOffer = { action: ActionKind, text: string, reason?: string }

// the provider and model a new session starts on now, as the server read it for the row
const newSession = ({ agent }: { agent?: OpenRow['agent'] }): { runner: string, model: string } | null => {
  if (agent == null) return null
  const runner = agent.sessionRunner ?? 'claude'
  return { runner: runnerLabels[runner], model: agent.models[runner] }
}

// why the Update session cannot start, as the server read it for the row: neither Claude nor Codex can run it; null otherwise
const updateRefusal = (row: { agent?: OpenRow['agent'] }): string | null => {
  const refused = row.agent?.updateRefusal
  return refused === undefined ? null : sentence(refused)
}

// the row fields an offer reads; agent is absent on a row that has no Agent cell, and p3 on any row but a Mine one
type OfferRow = Pick<OpenRow, 'section' | 'merge' | 'primaryBase' | 'issues' | 'group'> & { agent?: OpenRow['agent'], p3?: MineRow['p3'] }

// why Resolve P3s cannot start now, shown under its disabled button: a run of the PR is in flight, and one run per PR runs at a time
export const p3BusyReason = 'A run of this PR is in flight. Resolve P3s can start once it ends, since one run per PR runs at a time.'

// the relevancy check a row's Close PR acts on: the cell's latest run, still standing for the current head, a done check that found the PR irrelevant; null otherwise
const irrelevantCheck = (row: OfferRow): { runId: number, reason: string } | null => {
  const cell = row.agent
  const result = cell?.result
  if (cell == null || cell.state !== 'done' || cell.status !== 'done' || cell.runId === null || result?.kind !== 'relevancy' || result.verdict !== 'irrelevant') return null
  return { runId: cell.runId, reason: result.reason ?? '' }
}

// the actions this page offers: the viewer's own PRs (Mine rows) have them all, a bot's PR (an Others' row in the bots group) has Squash and merge alone while showsMerge holds, any other PR has none, and a PR that has left the open tables has none. Merge is offered only while showsMerge holds (the one rule in ./mergeoffer.ts, which the server's guard applies too: the merge state is ready, or checking on a row in the Ready to merge group, no issue chip withholds it, and the base is the cached primary branch). Update is offered on any of them whose base is the primary branch, drafts included, except while a run of the PR is in flight, since one run per PR runs at a time. Resolve conflicts is offered after it on the same terms, and only while the row carries the Conflicts chip. Close PR comes last, offered only while the latest run is a done relevancy check of the current head that found the PR irrelevant. The server decides again whatever this says
export const actionOffers = (row: OfferRow, open: boolean): ActionOffer[] => {
  if (!open) return []
  // a bot's PR takes Merge and nothing else, and only while the shared rule offers it; every other action stays on the viewer's own PRs
  if (mergeAuthorOfRow(row) === 'bot') return showsMerge(row) ? [{ action: 'merge', text: 'Squash and merge' }] : []
  if (row.section !== 'mine') return []
  const draft = row.merge.state === 'draft'
  // a stack run started from another PR shows in the cell but is not a run of this PR, so what counts then is the PR's own
  const covered = row.agent?.stackRun
  const status = covered == null ? row.agent?.state : covered.ownStatus
  const updates = row.primaryBase && status !== 'running' && status !== 'queued'
  // an Update session that cannot start keeps its buttons, disabled with the reason, so a missing install is seen rather than silent
  const refused = updateRefusal(row)
  const why = refused === null ? {} : { reason: refused }
  return [
    ...showsMerge(row) ? [{ action: 'merge', text: 'Squash and merge' } as const] : [],
    draft ? { action: 'markReady', text: 'Mark ready' } : { action: 'convertToDraft', text: 'Convert to draft' },
    { action: 'requestReview', text: 'Request review' },
    ...updates ? [{ action: 'update', text: 'Update branch', ...why } as const] : [],
    ...updates && row.issues.some((issue) => issue.kind === 'conflicts') ? [{ action: 'resolveConflicts', text: 'Resolve conflicts', ...why } as const] : [],
    ...irrelevantCheck(row) === null ? [] : [{ action: 'close', text: 'Close PR' } as const],
    ...row.p3 == null ? [] : [{ action: 'resolveP3', text: 'Resolve P3s in a new PR', ...(status === 'running' || status === 'queued' ? { reason: p3BusyReason } : {}) } as const],
  ]
}

// the confirmation Resolve P3s asks, bound to the head, the primary branch, the new branch, and the findings the row shows; null when the row does not offer it
export const p3Ask = (row: OfferRow & Pick<OpenRow, 'headSha'>, repo: string, viewer: string): ActionConfirm | null => {
  const offer = row.p3
  if (offer == null || row.section !== 'mine') return null
  return { type: 'action', action: 'resolveP3', repo, viewer, reviewer: '', headSha: row.headSha, baseRef: offer.base, branch: offer.branch, findings: [...offer.findings] }
}

// the drawer's P3 findings section (section 8 of DESIGN.md, Resolve P3s): whose post names them, a link to it, the findings, the prompt the dialog shows, and Resolve P3s as the row offers it; null for a row that makes no offer or a PR that left the open tables
// omitted says how many findings the post names beyond those listed, which neither the prompt nor the session addresses; null when it names no more
export type P3Model = { line: string, postUrl: string | null, linkText: string, findings: string[], omitted: string | null, prompt: string, resolve: ActionOffer | null }

// the words for the findings a post names beyond those listed, or null when it names no more
export const p3OmittedText = (offer: { findings: readonly string[], omitted: number }): string | null =>
  offer.omitted === 0 ? null : `The post names ${offer.omitted} more P3 ${offer.omitted === 1 ? 'finding' : 'findings'} than the ${offer.findings.length} listed here. Neither the prompt nor Resolve P3s addresses ${offer.omitted === 1 ? 'it' : 'them'}; open the post to see ${offer.omitted === 1 ? 'it' : 'them'}.`

export const p3Model = (row: OfferRow, open: boolean): P3Model | null => {
  const offer = row.p3
  if (!open || offer == null || row.section !== 'mine') return null
  const count = offer.findings.length + offer.omitted
  const post = offer.approving ? 'approving review' : offer.source === 'review' ? 'latest review' : 'latest comment'
  return {
    line: `Approved on GitHub. ${offer.reviewer}'s ${post} names ${count} P3 ${count === 1 ? 'finding' : 'findings'}:`,
    postUrl: offer.url,
    linkText: offer.source === 'review' ? 'Open the review on GitHub' : 'Open the comment on GitHub',
    findings: [...offer.findings],
    omitted: p3OmittedText(offer),
    prompt: offer.prompt,
    resolve: actionOffers(row, open).find((candidate) => candidate.action === 'resolveP3') ?? null,
  }
}

// the confirmation Close PR asks, bound to the check and the head the row shows, its box prefilled with the check's reason; null when the row does not offer it
export const closeAsk = (row: OfferRow & Pick<OpenRow, 'headSha' | 'baseRef'>, repo: string, viewer: string): ActionConfirm | null => {
  const check = irrelevantCheck(row)
  if (check === null || row.section !== 'mine') return null
  return { type: 'action', action: 'close', repo, viewer, reviewer: '', headSha: row.headSha, baseRef: row.baseRef, runId: check.runId, comment: check.reason }
}

// the closing comment's bound, which the server holds it to as well
export const maxCloseComment = 2000

// who a review can be requested from: the people the config lists, except the PR's author
export const reviewerChoices = (row: Pick<OpenRow, 'author'>, people: readonly PersonChoice[]): PersonChoice[] =>
  people.filter((person) => person.login.toLowerCase() !== row.author.login.toLowerCase())

export type ActionConfirmModel = {
  action: ActionKind
  // names the PR and the action
  heading: string
  title: string
  // what happens on GitHub, in words
  effect: string
  // the choice of reviewer for a review request; null for the others
  reviewers: { login: string, label: string }[] | null
  reviewer: string
  // the runner and model of the agent session an action starts (Update branch, Resolve conflicts, and Resolve P3s); for the first two withProvider in contextview.ts puts the runner in the model's words, "Claude · Sonnet". null for an action that starts no agent, and for a row without an Agent cell, which has no model to name
  session: { runner: string, model: string } | null
  // false when no eligible reviewer exists, or an Update session cannot start because Claude's update-pr command is not installed, so the confirmation control must be disabled
  canConfirm: boolean
  // why an Update session cannot start on the runner its confirmation holds it to, shown as a warning line (withProvider in contextview.ts sets it); null for every other
  refusal: string | null
  // a plain line for an action that rewrites the branch, which gives the confirmation its caution treatment; null for the others
  caution: string | null
  // Close PR's comment box: its label, what it holds now, and the line under it; null for every other action
  comment: { label: string, text: string, detail: string } | null
  // Resolve P3s's new branch, the base its PR targets, and the findings it addresses; null for every other action
  p3: { branch: string, base: string, findings: string[] } | null
  confirm: string
  busy: string
}

const aliasOf = (people: readonly PersonChoice[], login: string): string =>
  people.find((person) => person.login === login)?.alias ?? login

type ConfirmRow = Pick<OpenRow, 'number' | 'title' | 'author' | 'section' | 'merge' | 'group' | 'issues' | 'headRef' | 'baseRef' | 'primaryBase' | 'headOid' | 'headSha'> & { agent?: OpenRow['agent'], p3?: MineRow['p3'] }

// null when the row no longer offers that action. The chosen reviewer is kept when still listed, otherwise the first choice. Close PR alone has a comment box, which shows what the confirmation holds
export const actionConfirmModel = (row: ConfirmRow, ask: ActionConfirm, people: readonly PersonChoice[]): ActionConfirmModel | null => {
  if (!actionHolds(ask, row, true)) return null
  if (ask.action === 'close') {
    return {
      action: ask.action,
      heading: `Close #${row.number} without merging?`,
      title: row.title,
      effect: 'Closes the PR on GitHub under your account without merging it, and posts what the box below holds as its closing comment. An empty box closes it with no comment. The branch is kept, and the PR can be reopened on GitHub.',
      reviewers: null,
      reviewer: '',
      session: null,
      canConfirm: true,
      refusal: null,
      caution: null,
      comment: { label: 'Closing comment', text: ask.comment ?? '', detail: `Prefilled with the relevancy check's reason. What the box holds when you confirm is posted, at most ${maxCloseComment.toLocaleString('en-US')} characters.` },
      p3: null,
      confirm: 'Close PR',
      busy: 'Closing…',
    }
  }
  if (ask.action === 'resolveP3') {
    const n = row.number
    const branch = ask.branch ?? ''
    const base = ask.baseRef
    return {
      action: ask.action,
      heading: `Resolve #${n}'s P3s in a new PR from ${branch} into ${base}?`,
      title: row.title,
      effect: `Starts an agent session that creates ${branch} from #${n}'s head ${row.headOid} in a throwaway worktree, addresses the P3 findings listed here with new commits, runs the repository's checks, pushes ${branch} once without force under your account, and opens a draft PR from ${branch} into ${base}, not into ${row.headRef}. It changes only files in #${n}'s diff plus a test covering them, posts no replies, resolves no review threads, leaves #${n} and ${row.headRef} as they are, and stops to ask when a finding needs your judgment.`,
      reviewers: null,
      reviewer: '',
      session: newSession(row),
      canConfirm: true,
      refusal: null,
      caution: [`${branch} starts at #${n}'s head, so until #${n} merges, the new PR's diff also includes #${n}'s commits.`, ...(row.p3 == null ? [] : [p3OmittedText(row.p3)].filter((text) => text !== null))].join(' '),
      comment: null,
      p3: { branch, base, findings: [...ask.findings ?? []] },
      confirm: 'Start Resolve P3s',
      busy: 'Starting session…',
    }
  }
  const model = otherConfirmModel(row, ask, people)
  return { ...model, refusal: null, comment: null, p3: null }
}

const otherConfirmModel = (row: ConfirmRow, ask: ActionConfirm, people: readonly PersonChoice[]): Omit<ActionConfirmModel, 'refusal' | 'comment' | 'p3'> => {
  const n = row.number
  const fallback = (branch: string, base: string): string => `If a rebase is not workable (someone else has commits on the branch, another PR is based on it, or it already holds a merge), it merges ${base} into ${branch} instead and pushes without force.`
  const rewrite = (branch: string, base: string): string => `A rebase rewrites the PR's own commits and replaces ${branch} on GitHub. Nothing on ${base} is rewritten.`
  // the Update session asked for on a conflicting PR: the same session, method, and push, in the words of the conflicts
  // the provider of a new one, until the context rule's preview or the owner's pick says otherwise (withProvider in contextview.ts)
  const started = newSession(row)
  if (ask.action === 'resolveConflicts') {
    const branch = row.headRef
    const base = ask.baseRef
    return {
      action: ask.action,
      heading: `Resolve the conflicts between #${n} and ${base}?`,
      title: row.title,
      effect: `Starts an agent session that resolves the conflicts between ${branch} and ${base} by rebasing ${branch} onto ${base}, and force-pushes ${branch} with --force-with-lease under your account, so the push is refused if ${branch} has moved on from head ${row.headOid}. ${fallback(branch, base)} It changes nothing but what the update and its conflicts need, and stops to ask when a conflict needs your judgment.`,
      reviewers: null,
      reviewer: '',
      session: started,
      canConfirm: updateRefusal(row) === null,
      caution: rewrite(branch, base),
      confirm: 'Start resolving conflicts',
      busy: 'Starting session…',
    }
  }
  if (ask.action === 'update') {
    const branch = row.headRef
    const base = ask.baseRef
    return {
      action: ask.action,
      heading: `Update #${n} from ${base}?`,
      title: row.title,
      effect: `Starts an agent session that rebases ${branch} onto ${base}, resolving any conflicts, and force-pushes ${branch} with --force-with-lease under your account, so the push is refused if ${branch} has moved on from head ${row.headOid}. ${fallback(branch, base)} It stops to ask when a conflict needs your judgment.`,
      reviewers: null,
      reviewer: '',
      session: started,
      canConfirm: updateRefusal(row) === null,
      caution: rewrite(branch, base),
      confirm: 'Start update',
      busy: 'Starting update…',
    }
  }
  if (ask.action === 'merge' && mergeAuthorOfRow(row) === 'bot') {
    // a bot's PR is not the viewer's, so the confirmation says whose it is and names the full head and the base the request is bound to
    return {
      action: ask.action,
      heading: `Squash and merge bot PR #${n} into ${ask.baseRef}?`,
      title: row.title,
      effect: `This is a bot's PR, opened by ${row.author.alias} (@${row.author.login}), not yours. Squashes it at head ${ask.headSha} into one commit on ${ask.baseRef} under your account, and only if GitHub still reports that head and base and a clean merge state. The head branch is not deleted. The merge cannot be undone from Pit View.`,
      reviewers: null,
      reviewer: '',
      session: null,
      canConfirm: true,
      caution: null,
      confirm: 'Squash and merge',
      busy: 'Merging…',
    }
  }
  if (ask.action === 'merge') {
    return {
      action: ask.action,
      heading: `Squash and merge #${n} into ${ask.baseRef}?`,
      title: row.title,
      effect: `Squashes the PR at head ${row.headOid} into one commit on ${ask.baseRef} under your account. The head branch is not deleted. The merge cannot be undone from Pit View.`,
      reviewers: null,
      reviewer: '',
      session: null,
      canConfirm: true,
      caution: null,
      confirm: 'Squash and merge',
      busy: 'Merging…',
    }
  }
  if (ask.action === 'markReady') {
    return {
      action: ask.action,
      heading: `Mark #${n} ready for review?`,
      title: row.title,
      effect: 'Takes the PR out of draft under your account. Its requested reviewers and watchers are notified.',
      reviewers: null,
      reviewer: '',
      session: null,
      canConfirm: true,
      caution: null,
      confirm: 'Mark ready',
      busy: 'Marking ready…',
    }
  }
  if (ask.action === 'convertToDraft') {
    return {
      action: ask.action,
      heading: `Convert #${n} to a draft?`,
      title: row.title,
      effect: 'Turns the PR back into a draft under your account. It cannot be merged until it is marked ready again.',
      reviewers: null,
      reviewer: '',
      session: null,
      canConfirm: true,
      caution: null,
      confirm: 'Convert to draft',
      busy: 'Converting…',
    }
  }
  const choices = reviewerChoices(row, people)
  const reviewer = choices.some((person) => person.login === ask.reviewer) ? ask.reviewer : choices[0]?.login ?? ''
  const who = `${aliasOf(people, reviewer)} (@${reviewer})`
  return {
    action: ask.action,
    heading: `Request a review on #${n}?`,
    title: row.title,
    effect: reviewer === ''
      ? 'No one else is listed in people. Add reviewers in Settings first.'
      // a draft is marked ready first, in Mark ready's words, so the click does nothing the text did not say
      : ask.draft === true
        ? `Takes the PR out of draft under your account, then asks GitHub to request a review from ${who}. Its requested reviewers and watchers are notified that it is ready, and ${aliasOf(people, reviewer)} is notified of the request. If the review request fails, the PR stays ready.`
        : `Asks GitHub to request a review from ${who} under your account. They are notified.`,
    session: null,
    reviewers: choices.map((person) => ({ login: person.login, label: `${person.alias} (@${person.login})` })),
    reviewer,
    canConfirm: reviewer !== '',
    caution: null,
    confirm: 'Request review',
    busy: 'Requesting…',
  }
}

// a confirmation outlives nothing: it is dropped when the PR has left the open tables, or no longer offers its action (a draft marked ready by a patch no longer offers Mark ready, a PR whose run has started no longer offers Update, and one whose conflicts are gone no longer offers Resolve conflicts). A merge, update, or resolveConflicts confirmation is also dropped when a patch changed the head or base it showed: the request is bound to them, and the confirmation must not go on describing a PR that is no longer the one cached
type BoundRow = OfferRow & Pick<OpenRow, 'headSha' | 'baseRef'>

// A close confirmation is dropped when the head moves or the check it showed is no longer the latest run, and a review request's when the PR has become a draft or stopped being one, since its text says whether it is marked ready first
export const actionHolds = (ask: ActionConfirm, row: BoundRow, open: boolean): boolean =>
  actionOffers(row, open).some((offer) => offer.action === ask.action) &&
  (ask.action !== 'requestReview' || (row.merge.state === 'draft') === (ask.draft === true)) &&
  (ask.action === 'resolveP3'
    ? row.headSha === ask.headSha && row.p3 != null && row.p3.base === ask.baseRef && row.p3.branch === ask.branch && JSON.stringify(row.p3.findings) === JSON.stringify(ask.findings ?? [])
    : ask.action === 'close'
    ? row.headSha === ask.headSha && irrelevantCheck(row)?.runId === ask.runId
    : (ask.action !== 'merge' && !startsUpdate(ask.action)) || (row.headSha === ask.headSha && row.baseRef === ask.baseRef))

// actionHolds, and the page's repository and viewer are still the ones the confirmation was opened for: #<n> in another repository is another PR, and an update pushes as the viewer, so a confirmation never outlives a switch of either
export const actionBound = (ask: ActionConfirm, row: BoundRow, open: boolean, repo: string, viewer: string = ask.viewer): boolean =>
  ask.repo === repo && ask.viewer.toLowerCase() === viewer.toLowerCase() && actionHolds(ask, row, open)

// the request the confirmation sends: the token header, the repository the confirmation showed, the head SHA and base it showed for a merge, those and the viewer for an update or a resolveConflicts, the reviewer and whether the PR was a draft for a review request, and for a close the viewer, the head, the check's run, and what the comment box holds
export const actionRequest = (number: number, ask: ActionConfirm, token: string): RunRequest => ({
  url: `/api/prs/${number}/actions`,
  init: {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [tokenHeader]: token },
    body: JSON.stringify(
      ask.action === 'resolveP3'
        ? { action: ask.action, repo: ask.repo, viewer: ask.viewer, headSha: ask.headSha, base: ask.baseRef, branch: ask.branch ?? '', findings: ask.findings ?? [] }
        : ask.action === 'close'
        ? { action: ask.action, repo: ask.repo, viewer: ask.viewer, headSha: ask.headSha, runId: ask.runId, comment: ask.comment ?? '' }
        : ask.action === 'requestReview'
        ? { action: ask.action, repo: ask.repo, reviewer: ask.reviewer, draft: ask.draft === true }
        : ask.action === 'merge'
          ? { action: ask.action, repo: ask.repo, headSha: ask.headSha, base: ask.baseRef }
          : startsUpdate(ask.action)
            ? { action: ask.action, repo: ask.repo, viewer: ask.viewer, headSha: ask.headSha, base: ask.baseRef, ...(ask.freshSession === true ? { freshSession: true } : {}), ...(ask.provider === undefined ? {} : { runner: ask.provider }) }
            : { action: ask.action, repo: ask.repo }),
  },
})

// a refusal in the owner's words: the server's message, except for the token, where the fix is a reload; status 0 means Pit View did not answer at all
export const actionRefusalText = (status: number, error: string | null): string => {
  if (status === 403) return 'Reload the page to act on PRs: Pit View has restarted since this page loaded.'
  if (status === 0) return 'Pit View did not answer. Check that it is running, then try again.'
  return sentence(error ?? '') || `Pit View refused with status ${status}.`
}

// The row refresh decides whether the REST request merged immediately or was refused by branch rules, so this acknowledgment never claims a merge happened before that evidence arrives.
// started is what the server says an Update session started in, or the wait it went into
export const actionDoneText = (number: number, ask: ActionConfirm, people: readonly PersonChoice[], started: { text: string, waits: boolean } | null = null): string => {
  if (started?.waits === true) return `#${number}: ${started.text}`
  const inWhat = started === null ? '' : ` ${started.text}`
  // the session has only started; its outcome arrives on the row, and the PR is read again once it ends
  if (ask.action === 'update') return `#${number}: update session started.${inWhat} The row is refreshed when it ends.`
  if (ask.action === 'resolveConflicts') return `#${number}: session to resolve conflicts started.${inWhat} The row is refreshed when it ends.`
  if (ask.action === 'close') return `#${number}: closed without merging. The row is refreshing.`
  if (ask.action === 'resolveP3') return `#${number}: Resolve P3s session started on ${ask.branch ?? 'a new branch'}. Its new PR shows on the run's card once it is open.`
  const done = ask.action === 'merge'
    ? 'merge requested (squash)'
    : ask.action === 'markReady'
      ? 'marked ready for review'
      : ask.action === 'convertToDraft'
        ? 'converted to a draft'
        : ask.draft === true
          ? `marked ready for review and review requested from ${aliasOf(people, ask.reviewer)}`
          : `review requested from ${aliasOf(people, ask.reviewer)}`
  return `#${number}: ${done}. The row is refreshing.`
}
