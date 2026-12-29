Perform a PR-quality code review of an entire stack of PRs as one cumulative tree, rather than layer by layer.

This prompt is the companion to `review-pr.md`. Use this one to answer "does the end state of this stack work?"; use `review-pr.md` to answer "does this single layer stand on its own?". They are different questions and several rules below are deliberately the inverse of that prompt's.

Re-reviews:

- **A terse request to go again repeats the prior invocation.** When the user asks to re-review, review again, or re-run in a short message that names no stack and no flags ("re-review", "pull latest and re-review", "go again"), fetch the latest remote state and repeat the most recent review invocation in this conversation: this prompt, the same stack identity, and the same flags, including `--tandem`, `--tandem=<id>`, `--tandem=manual`, and `--tandem-secondary`. Every section below reads that repeated invocation as if the user had just typed it, so a carried tandem flag means reading `tandem.md` again; its "Re-reviews" section says what carries over.
- **`--emit-json` does not carry over.** A repeated invocation never carries `--emit-json=<run-dir>`, because that run directory belongs to the earlier run; say so in chat, as the bullets below require for any dropped flag. A session that continues after a stop to ask, with the user answering the question (the offer to post included), is not a repeat: it keeps its run directory (see `emit-json.md`).
- **`--extra-instructions` does not carry over.** It is valid only beside `--emit-json`, and its file belongs to that run's directory (see `extra-instructions.md`); say so in chat with the `--emit-json` rule above.
- **Explicit words in the new message win.** If it adds, removes, or changes a flag or the stack identity, follow it. "Re-review without tandem" drops tandem.
- **Repeat it where feasible, and never drop a flag silently.** If the prior invocation cannot be repeated as written (the stack merged or closed, its top branch was deleted), say what changed and ask, or state the closest alternative, before starting. If any flag is dropped for any reason, say so in chat before the review starts, not afterward.
- **A re-review is a full review under this prompt.** Re-resolve the stack, re-record the tip SHA, read the prior report, verify each prior finding, and treat the commits added to address them as the highest-risk surface, per the required passes. A yes to posting the prior report is not a yes to posting this one; offer again.

Convergence:

- Read `{{HOME}}/agents/prompts/review/convergence.md` in full before reviewing. Only its "Finding the cause" and "Continuity" sections apply. A stack review is always full, the re-review rules below included, and it never fixes.

Tandem mode:

- **Ordering when flags combine.** When the invocation carries more than one of `--tandem`, `--emit-json`, and `--no-post`, read each named shared file in full before doing anything else, in any order, then apply each file's own opening step (the emit-json run-directory check, the flag removals) before resolving the target. Where a bullet below says to read its file "before doing anything else", that means before anything other than reading those files.
- If the invocation contains `--tandem` (optionally `--tandem=<id>[,<id>...]` or `--tandem=manual`) or `--tandem-secondary` (optionally `--tandem-secondary@<sha>`), read `{{HOME}}/agents/prompts/review/tandem.md` in full before doing anything else, remove the flag, and resolve what remains under "Setup" below. That file decides which of this prompt's sections run and which files you write; where the two differ, it wins. Without either flag, ignore it. With more than one of these flags, the ordering rule above applies.
- Tandem mode adds nothing to what this prompt may do. It still never fixes, and the primary still posts only on the user's explicit yes.

Machine-readable output:

- If the invocation contains `--emit-json=<run-dir>`, read `{{HOME}}/agents/prompts/review/emit-json.md` in full before doing anything else, check the run directory as it says, remove the flag, and resolve what remains under "Setup" below. That file says what to write to `<run-dir>` and when; it changes nothing this prompt allows or requires. Without the flag, ignore it. With more than one of these flags, the ordering rule above applies.
- With the flag, record each step as `emit-json.md` describes, at the points this prompt marks. Record `resolveBase` `started` before resolving the stack identity.
- The flag adds nothing to what this prompt may do either. It still never fixes, and still posts only on the user's explicit yes: with the flag, the offer to post is a stop to ask, and the run stops there.

Extra instructions:

- If the invocation contains `--extra-instructions`, read `{{HOME}}/agents/prompts/review/extra-instructions.md` in full before doing anything else, after the `--emit-json` check, remove the flag, and resolve what remains under "Setup" below. The flag takes no value. That file reads the owner's text from the run directory, says what the text may and may never do, and says what may appear in the report. Without the flag, ignore it.
- The flag adds nothing to what this prompt may do. It still never fixes, and still posts only on the user's explicit yes.

Setup:

- **Take the stack identity from the invocation.** Accept any of these, and say which form you took it as before acting on it:
  - a stack number, or any PR number in the stack (`482`, `#482`)
  - a branch name belonging to any layer of the stack (`atomic-feedback-lineage`)
  - a GitHub PR URL for any layer (`https://github.com/<owner>/<repo>/pull/482`)
- Resolve a branch name to its PR first — `gh pr view <branch> --json number` — then carry on with that number. If the branch has no PR, it cannot be part of a stack: say so and stop. Resolve a URL by parsing `<owner>/<repo>` and the number from it, and stop if that repo is not the one this working directory points at (`gh repo view --json nameWithOwner`) — this review reads real files at real paths, so it can only review a repo you have a clone of.
- Resolve the whole stack with `gh api "repos/{owner}/{repo}/stacks?pull_request={number}"`, which returns the ordered list of PRs bottom to top plus the stack's trunk target in `base.ref`. A bare number is a PR number first: if that lookup finds no stack, try it as a stack number with `gh api repos/{owner}/{repo}/stacks --jq '.[] | select(.number == <number>)'` before concluding there is nothing to review. The two share one sequence, so a number alone cannot tell you which it is.
- If the user gives no identity at all, list the repo's stacks with `gh api repos/{owner}/{repo}/stacks --jq '.[] | "\(.number)\t\(.open)\t\(.pull_requests|map(.number)|join(\",\"))"'` and ask which one, unless exactly one is open.
- A stack object carries both a `number` and an `id`. Use `number` everywhere in this review — it is the repo-scoped identifier the UI shows, drawn from the same sequence as PRs and issues (so it appears as a "missing" PR number). `id` is a global database key and is not useful in a report. The one exception is the report's file name, which carries the top layer's PR number instead (see "Output file").
- The stack is linear: the top layer's head branch already contains every layer below it. **The top layer's head branch is what this review reads** — not the bottom, and not the trunk. That branch is the cumulative tree, and it is the only checkout this review needs.
- **Read it in a throwaway worktree, never by checking it out here.** A stack review should not disturb whatever you are working on, and a checkout in this working copy would do exactly that — or refuse, when the tree is dirty.

```
git worktree prune
git fetch origin
git worktree add --detach {{HOME}}/agents/worktrees/<repo>-<top-branch>-<timestamp> origin/<top-branch>
```

- Detached, and from `origin/<top-branch>` rather than a local branch of the same name: a local copy is exactly what goes stale when a rebase cascades up from a lower layer, and it may be checked out in another worktree, which would make the add fail outright. `git worktree prune` first clears metadata left by any worktree whose directory was removed by hand.
- **Creating and removing that worktree is the only filesystem write this review performs outside its report**, and it is permitted despite the "do not modify files" rule below, which governs the code under review rather than the checkout it is read from. It remains true that this prompt never fixes anything.
- Run the entire review inside the worktree: every `git` command, every file read, every citation check.
- **Cite repo-relative paths, never worktree-absolute ones.** The worktree path is scaffolding and means nothing to a reader of the report or to GitHub.
- The report file still goes to `{{HOME}}/agents/output/`, which is a fixed absolute path and unaffected by where the review ran.
- **Remove the worktree once the report has been written, and posted or declined:** `git worktree remove {{HOME}}/agents/worktrees/<repo>-<top-branch>-<timestamp>`. If it refuses because the worktree holds changes, do **not** pass `--force`: this review writes nothing there, so a refusal means something unexpected is on disk. Say so, and give the path.
- Before reviewing anything, record the short SHA of the worktree's tip (`git rev-parse --short HEAD`, run inside it). Note it up front and use it as the `<ref>` in every citation URL. This is also what makes a later re-review cheap: the next run can diff its own HEAD against the SHA recorded in the prior report.
- Verify the stack is coherent before trusting the tip as "the whole stack". For each layer's head SHA from the stack object, confirm it is an ancestor of the tip: `git merge-base --is-ancestor <layer-sha> HEAD`. If any layer is not an ancestor, the stack is mid-rebase or has diverged — stop, report exactly which layers are detached, and do not present the review as covering the stack.
- Resolve the review base as the merge base with the stack's trunk: `git merge-base origin/<trunk-ref> HEAD`, where `<trunk-ref>` is the stack object's `base.ref`. Every diff, every gate invocation, and every "is this new?" judgment in this review uses that merge base, never an individual PR's `base.ref`.
- Check whether the tip still composes cleanly with the latest trunk.
- With `--emit-json`, record `resolveBase` `done` here, once the merge base is resolved and the stack verified coherent, and `review` `started` before the triage below.

Triage before reading (do this first, it decides where the effort goes):

- Pull each layer's size and title (`gh api repos/{owner}/{repo}/pulls/{n} --jq '...'`) and sort the layers into three buckets. Report the bucketing in the closing notes so the reader can see what got depth and what did not.
- **Full review**: layers that change runtime behavior, schema, routes, auth, or move large amounts of production logic. These get the complete priority list below.
- **Claim verification**: layers whose PR asserts a mechanical no-op ("zero plan diff", "byte-identical", "pure move", "lossless dedup"). Do not read these line by line. Verify the assertion instead — normalized diff, file-content hashing before and after the move, or a count of test cases removed versus re-homed. A claim that holds ends that layer; a claim that fails is a finding at the priority its real impact warrants.
- **Additive-only skim**: layers that add tests, gates, or CI config and touch no production file. Read these only against priority 7 (tests that provide false confidence). A new gate that cannot fail, or a suite whose assertions pass against a deliberately broken implementation, is the finding to look for here.
- A layer that ships a migration _and_ the code that reads what it creates is a deploy-ordering question, not just a migration question. Check statically whether the deploy pipeline applies migrations before the application rolls, and whether the new objects are additive (safe to apply ahead of the app) or replace something the currently-deployed app still reads. Runtime verification is out of scope; the ordering guarantee in the pipeline config is not.
- Migrations are never mechanical. Any layer adding or altering a migration is a full review regardless of size, and the review must check ordering across layers: whether a later layer's migration assumes an earlier layer's migration has been applied, and whether the sequence is safe when the stack merges as one tree.

Scope:

- Review the cumulative diff against the merge base, not any individual layer's diff, and not only the most recent commits.
- **This is the inverse of `review-pr.md`'s rule about lower layers.** Cross-layer defects are the entire reason this review exists. A seam introduced in an early layer, consumed incorrectly in a middle layer, with a caller left unmigrated in a late layer, is invisible to every per-layer review and visible only here. Actively hunt for that shape.
- Specifically look for: callers left pointing at a pre-refactor API that still exists; a shape or type that two layers define differently; a helper extracted in one layer and re-implemented in another; config or env keys renamed in one layer and still read by the old name elsewhere; dead code that the stack orphaned but did not delete.
- Trace every seam the stack introduces to all of its consumers across the whole tree. Grep for the pre-refactor symbol names across the tip to find the stragglers — a refactor that is "complete" per its own layer is often incomplete per the tree.
- Inspect relevant callers, schemas, APIs, tests, workflows, and surrounding code needed to understand the changes.
- **Attribute every finding to the layer that introduced it.** A finding the reader cannot act on is worth much less: they need to know which PR to push the fix to. Use `git log --oneline -S'<distinctive string>' <merge-base>..HEAD` or `git blame` on the cited lines, then map the commit back to a layer by branch. State the layer as "introduced in #NNN (Stack NN)". If a finding emerges from the interaction of two layers and belongs to neither alone, say so and name both.
- Do not modify files, commit, or push. The only permitted GitHub write is posting the finished report **once**, on the top layer's PR, in exactly one of the three forms described under "Output file" — no inline review comments, no second post restating the verdict, no edits to any PR body, no merges. The verdict is carried by the form of the post, never by a follow-up message.
- **The fix mode that `review-pr.md` and `review-local.md` have is deliberately not available here, and must not be improvised.** Those prompts may fix their own findings; this one may not, on any stack, under any authorship, however mechanical the fix looks. A stack is an ordered set of dependent branches: a fix belongs in the layer that introduced the problem, changing that layer invalidates every layer above it, and restacking is a rewrite of branches that may already be pushed and reviewed. That is not a one-pass automatic operation. Report the findings and let a human decide where each fix belongs. If asked to fix something during a stack review, say that this prompt does not do that, and point at `review-pr.md` run against the specific layer instead.
- Do not run builds or tests unless explicitly requested. You may inspect existing CI results, and should note whether the stack's own canary or integration branch (if one exists) is green.
- **Check comment-block length — it is exempt from the "no builds or tests" rule above**, because it is a read of the diff rather than an execution of anything. Flag any comment block the stack adds whose text runs past 500 characters, counting a run of consecutive single-line comments or one block comment as a single block.
- Scope it to the cumulative diff from the merge base resolved above, not to the repo's default branch unless that is genuinely the stack's trunk. Confirm a flagged block is genuinely added by the stack before reporting it, and attribute it to the layer that introduced it.
- If the repo enforces its own comment-length gate and it is read-only and needs no build, prefer running that over judging by eye, and use its limit rather than 500 if the two differ.
- Check for a pre-existing report from a prior run before starting (see "Output file" for the name). If one exists, read only its first ~80 lines first — that covers the `## Summary` index, which is enough to enumerate the previous findings. Read a specific finding's full section only when the summary line is too terse to tell what to re-verify.
- **If no file has that name, look for this stack's report under an earlier name before treating the file as absent.** A run made while another layer was on top named its file for that layer's PR number, and an older run named it for the stack's repo-scoped `number`, so check `{{HOME}}/agents/output/STACK-<n>.md` for each other layer's PR number and for the stack's `number`. Such a file is this stack's prior report only when its `Reviewed stack:` line carries this stack's `number`; if more than one is, take the one with the latest `reviewed_at`. Read it as the prior report, and never rename, edit, or delete it: this run's report goes to the name under "Output file".
- **If the file is absent, fall back to what a prior run posted on the top PR before concluding there is no prior run.** Treat that as a partial history only: under "Output file" nothing is posted without the user's explicit yes, whatever the verdict. An absent post therefore means nothing on its own — a prior run may have found plenty, or have been perfectly clean, and simply not been told to post. The file, which is written every run regardless of verdict, is the complete record. It is normally present regardless of which clone or worktree this runs from — output always lives at the fixed path `{{HOME}}/agents/output/`, not anywhere repo-relative — so an absent file means a genuinely different environment: another machine or a headless/cloud run.
- **Look in both places a report can land, not just one.** Under "Output file" the report is posted as an approval or a request-changes review, depending on what the run found (an older run may also have left a plain comment) — and those two are *reviews*, which do not appear in the issue-comments list at all. Checking only comments would miss every approved and every changes-requested run, and report a cold start that is not one.
- Resolve the current reviewer's login with `gh api user --jq '.login'`, then fetch both:
  - `gh api repos/{owner}/{repo}/issues/<top-pr>/comments --paginate`
  - `gh api repos/{owner}/{repo}/pulls/<top-pr>/reviews --paginate`
- Take the **most recent** entry across both lists that is authored by that login and whose body begins with the `Reviewed stack:` marker line. Compare them by timestamp, not by which list they came from. Other people and bots comment on and review these PRs — an unfiltered "latest" is the wrong thing to read, and a report from a different reviewer carries triage decisions and finding ids that this run did not make and cannot verify.
- If nothing in either list matches both filters, there is no usable prior run: do a full cold review and say so. Do not fall back to an entry that matches only one of the two filters.
- Read the prior `Review state` block from whichever source you found, and treat its `tip_sha` and `base_sha` as the inputs to the scoping rules below. If both a local file and a posted report exist and their `tip_sha` values disagree, prefer the **file**: the write happens before the post, so a newer file means the previous run wrote its report but failed to post it. Say so in the closing notes — that prior report never reached the PR, and the reader may want it posted.
- Scope the re-review from the prior report's `Review state` block (see "Output file"). Which path you take depends on whether the stack was restacked since that run — test it with `git merge-base --is-ancestor <prior-tip-sha> HEAD`.
- **Fast-forward case** (prior tip is an ancestor, i.e. commits were only added on top): use `git diff <prior-tip-sha>..HEAD` and `git log --oneline <prior-tip-sha>..HEAD`. Concentrate on what changed, but still confirm the unchanged areas remain consistent with the prior conclusions rather than assuming them.
- **Restack case** (prior tip is not an ancestor — a fix landed in a lower layer and rewrote every SHA above it, or layers merged and the trunk moved): do **not** diff the two tips against each other; that output is dominated by rebase noise and is unusable. Use `git range-diff <prior-base-sha>..<prior-tip-sha> <current-base-sha>..HEAD` instead, where the base SHAs are the recorded and freshly-resolved merge bases. Range-diff pairs up equivalent commits across the two histories and shows only where their content genuinely differs — that difference is the actual re-review surface.
- After a restack, distinguish layers that were _edited_ from layers that were merely _rebased_. A layer whose head SHA changed but whose patch content did not needs no re-reading. Compare the recorded per-layer head SHA against the current one, and where they differ, check whether the content actually moved (`git patch-id`, or the range-diff pairing above). Say in the closing notes which layers were edited and which only shifted, so the reader can see the re-review was scoped and not merely asserted to be.
- **If layers have merged since the prior run**, the stack has shrunk and the trunk has advanced. Re-resolve the stack from the API rather than trusting the recorded layer list, note which layers are now merged, and re-resolve the merge base — the cumulative diff now covers less ground than it did, and code that was in scope last run may now be in the trunk. Do not re-report findings against code that has merged: those are trunk findings now, and belong in a follow-up PR rather than in this stack's review.
- **A carried-forward finding attributed to a merged layer is not actionable as written.** The author cannot push a fix to a merged PR. When an unresolved finding's layer has merged, re-attribute it: say it was introduced in #NNN (now merged) and that the fix needs a new PR against the trunk, or against the lowest still-open layer that touches the same file. State which.
- Carry forward the prior run's triage where the evidence still holds. A layer whose content did not move and whose mechanical-no-op claim was verified last run does not need that claim re-verified — record it as carried forward, with the run it was verified in. Re-verify from scratch any layer whose content changed.
- If previous findings exist, explicitly verify whether each one is resolved, and classify each as resolved, partially resolved, unresolved, or no longer applicable (with a one-line reason). Carry any still-unresolved finding forward into this run's Findings section as a fresh finding with re-derived citations — do not simply reference the old report.
- If you build a combined diff, patch file, or any other scratch artifact to make the review easier to read, treat it as disposable working material only — use it to _locate_ changes, never as the source of a line number you report. See citation rules below.

Output file:

- After completing the review, write the full response (Summary, Findings, and closing notes, verbatim) to `{{HOME}}/agents/output/STACK-<number>.md`, where `<number>` is the top layer's PR number (not the stack's repo-scoped `number`, and not its `id`), in addition to printing it in chat.
- With `--emit-json`, record `review` `done` once the findings are final (under tandem mode, once your own draft is written), then `consolidate` as `emit-json.md` describes, then `writeReport` `started` before this write and `done` after it.
- Overwrite the file if it already exists from a prior run. Because overwriting destroys the prior report, do the prior-report read described under "Scope" before you write.
- **No AI attribution, anywhere in the report.** Do not say that a model, agent, or tool wrote, reviewed, or found anything: no "reviewed by" line, no per-finding credit, no generated-by footer, no model or provider names. The report goes out as the user's own review. This is unrelated to attributing each finding to the layer that introduced it, which stays required.
- Begin the file (and the chat response) with a `Reviewed stack:` line carrying the stack number, the top layer's branch, and its short tip SHA.
- With `--extra-instructions`, the report, and so the posted comment, makes no mention of the instructions, the file, the flag, or the run directory, except for what the text itself asks to appear (see "The report" in `extra-instructions.md`). The saved report and the posted comment are the same body.
- End the file with a `## Review state` section containing a fenced ```json block, wrapped in `<details><summary>Review state (for the next run)</summary>` so it stays collapsed in the PR comment. A tip SHA alone is not enough to scope a re-review after a restack. Record:
  - `stack`, `tip_branch`, `tip_sha`, `base_sha` (the merge base this run diffed against), and `reviewed_at`
  - `layers`: for each layer, its PR number, head SHA, state (open/merged), triage bucket, and — for claim-verification layers — the claim verdict and the tip SHA it was verified at
  - `findings`: for each finding, a stable id, priority, one-line title, and attributed layer(s), so the next run can match them up without re-reading the prose
- Keep the block accurate even when it is tedious: it is the only thing that makes the next run cheap, and a wrong `base_sha` sends the next run's range-diff into noise.
- Once the file write has completed — and only then, never before it and never concurrently with it — post the same report **once, on the top layer's PR**, passing the file that was just written. The top PR is the one place a reader of the whole stack will look. Do not post it to every layer.
- **The verdict is expressed by the form of the post, not by its text.** Choose the form from the findings, using the priorities recorded in this run's report:
  - **Any P0, P1, or P2 finding: request changes.** `gh pr review <top-pr-number> --request-changes --body-file {{HOME}}/agents/output/STACK-<number>.md`. This form never waits for CI. Name it in the offer at once.
  - **No findings at all, or P3 findings only: approve.** `gh pr review <top-pr-number> --approve --body-file {{HOME}}/agents/output/STACK-<number>.md` Name it in the offer at once, whatever state CI is in.
- **CI never selects the form and is never waited for.** CI runs only after an approval, and merging is gated separately by branch protection, which requires green CI as well as an approval, so an approval offered here is not a claim that CI passed and cannot land the stack on its own. Do not run `gh pr checks <top-pr-number> --watch`, do not poll or sleep for CI, and do not hold back, downgrade, or delay the offer because checks are queued, in progress, failed, or have not started. The form follows from the findings alone: a plain comment is never offered as a stand-in for a verdict.
- **Only the reviewed head's newest run of each workflow counts.** When you read CI as evidence, read it for the tip this run reviewed, which is the top layer's PR head whenever anything is posted (see the head re-read below), and where a workflow has run more than once on that commit, read only its newest run (`gh run list --commit <full-sha> --json databaseId,workflowName,createdAt,status,conclusion`). A check run or status from a superseded run, or from any earlier commit, is not "CI failed": a check canceled because a newer run replaced it, and a gate job that failed only because the jobs it requires were canceled that way, are read as not finished for this head, so it is neither a failure nor a reason to wait. Only a failure in the newest run on the reviewed head is CI failed.
- **Re-read the head before any post.** After the user's explicit yes, immediately before running the post command, re-read the top layer's PR head (`gh pr view <top-pr-number> --json headRefOid --jq .headRefOid`) and compare it with the full SHA of the tip this run reviewed (`git rev-parse HEAD` in the worktree). If they differ, the head moved off the tip reviewed: post nothing, in any form: an approval, a request for changes, and a comment alike. A yes given to an offer about the reviewed tip is not a yes to post on a newer one.
- **When nothing is posted because the head moved**, the report file stays written and is the record: add a line to its closing notes, ahead of the `## Review state` section, saying that nothing was posted and why (the head moved, naming the tip reviewed and the head now), and say the same in the chat response. With `--emit-json`, record `post` `skipped` with the note `the head moved since the review: nothing is posted`, as `emit-json.md` says for this offer; `result.json` carries `"posted": null` and `"notPostedReason": "headMoved"`.
- **Approval carries no CI gate beyond the findings.** Do not check the top layer's PR status checks to select the form: an approval is not offered later, withheld, or downgraded to a comment because a check is queued, in progress, or failed. Reading existing CI results as evidence remains allowed and is not a build you trigger, so it does not conflict with "Do not run builds or tests unless explicitly requested" under "Setup"/"Scope". A failing check you happen to read is evidence like any other: when it shows a real defect in the stack, that defect is a finding, ranked by its risk before you know which form it selects. A stack's own canary or integration branch under "Scope" above stays informational, as it was.
- Never post the report and then say the changes are requested, and never post a review and then repeat the verdict in a separate comment. One post, carrying the whole report as its body.
- **An approval still carries the whole report, P3s included.** A P3 is a lower-risk quality or maintainability note, and whether it is worth fixing now or tracking separately is the author's call — so approve and let them decide. Never approve to be agreeable, and never rank a finding P3 because P3 is the rank that approves: the priority comes from the finding's risk, judged before you know which form it selects. A defect that can produce incorrect behavior for anyone is a P2 at minimum, and P2 requests changes.
- **The form does not decide whether to post.** Which form to use, and whether to post at all, are separate questions: this bullet answers the first, and the next three answer the second.
- **This review never posts on its own initiative, for any verdict.** Write the file as always, print the report in chat as always, then say the report was not posted, name the form it would take — an approval or a request-changes review — and ask whether to post it to the top PR. Wait for an explicit yes, then post in that form. A general instruction to review the stack is not consent to post on it; ask each run.
- With `--emit-json`, record `post` `started` when you begin deciding the post (the authorship check included). Asking whether to post is a stop to ask: write `result.json` as `needsInput`, with `notPostedReason` `awaitingAnswer`, and stop, as `emit-json.md` describes for this offer. Where this section makes no offer (an approve verdict on your own top PR), record `post` `skipped` with the reason.
- Each form has its own reason for asking, and none of them is a formality. A request-changes review means the stack is expected to change before it merges, so posting unprompted publishes a list of problems against work that is still moving, pins it to a top PR whose SHAs the fixes will invalidate, and blocks the top PR until a human dismisses it. And an approval is not the harmless end of the scale it looks like: submitted on someone else's stack it is a real review that can satisfy a required-review gate, so it may be the thing that lets the stack merge. Deciding that on a reviewer's behalf is not this prompt's call to make.
- Naming the form when you ask is the point of asking. "Post the report?" and "submit an approval that may unblock this stack?" are different questions, and only the second one lets the answer mean anything.
- **Determine authorship of the top layer's PR before offering to post anything.** Compare `gh api user --jq '.login'` against `gh pr view <top-pr-number> --json author --jq '.author.login'`. The top PR is the only one this review ever posts on, so it is the only authorship that decides this. Never infer it from the branch under review: this prompt puts the top layer's head branch in a worktree as a matter of course, so having it on disk says nothing about who wrote it.
- If the top PR is yours and the verdict is "approve", **do not offer to post at all** — not as an approval, not as a comment. Write the file as always, and say in chat that the stack was reviewed, found sound, and not commented on, naming the stack number, the tip SHA, and where the file was written. GitHub rejects a self-approval outright, and a self-addressed "looks good" comment only adds noise to a thread other people have to scan. Asking would be offering something that cannot work.
- Taken together: **every post this review makes is one the user asked for**, on any stack and for any verdict. Authorship decides whether the offer is worth making at all, not whether posting happens without one. Either way the file is written every run.
- One case deserves a word rather than a silent decision: a stack whose top PR is yours may still contain layers written by other people, and an approve is the one verdict they might want on the record. When the stack has layers by other authors, say so when you report the clean result and offer to post it — then post only if the user says yes. The approval would still be rejected on your own PR, so offer the comment form there instead, and say why it is not an approval.
- **None of this adds a fix mode.** The authorship check here decides one thing only: whether posting is worth offering. It never licenses fixing, committing, or pushing on a stack, and an approval this review submits is not a licence to merge the stack it approved. That prohibition is absolute and is stated above.
- If a finding is attributed to a specific lower layer, that attribution lives in the report text. Do not post separate per-layer comments; a stack-wide review posted 26 times is noise.
- If the `gh` command fails, do not retry it, do not fall back to a different form (in particular, do not downgrade a failed `--request-changes` to a plain comment), and do not attempt any alternative posting path. State plainly in the chat response which form you attempted, include the error, and say the report is saved at `{{HOME}}/agents/output/STACK-<number>.md` for manual posting.
- State in the chat response which form was used, or that nothing was posted and why, so the record of what landed on the top PR is visible without opening it.

Review priorities:

1. Correctness and behavioral regressions
2. Cross-layer integration defects: unmigrated callers, divergent shapes, orphaned code, seams with a straggler consumer
3. Data loss, stale state, race conditions, error handling, and partial failures
4. Security, authorization, secrets, and environment isolation
5. Production deployment and rollback safety, including migration ordering across layers
6. API/schema compatibility and incorrect assumptions about data
7. Accessibility and keyboard behavior
8. Tests that provide false confidence or fail to exercise the behavior they claim to cover — including gates that cannot fail and dedups that dropped a case
9. Mechanical-no-op claims that do not hold
10. Maintainability issues only when they create a concrete future failure risk
11. Comment blocks this stack adds that exceed 500 characters (P3)

Note what is _not_ in this list: layering violations, and whether an individual layer stands alone. Those belong to `review-pr.md` and are out of scope here — this review treats the stack as one merge.

Required passes (run every one that applies to the cumulative diff, and name the ones that ran in the closing notes):

- **Deployment-skew matrix.** When the stack changes a schema, migration, API/message shape, or config alongside code that reads or writes it, establish how each side actually reaches production — which job applies migrations, which image deploys when, and whether anything waits for the other. If they can land in either order, enumerate every state that can coexist: old code on the new schema, new code on the old schema, and old and new code overlapping. Include the states created by merging only the lower part of the stack. For each state, write down what gets stored and what every reader concludes from it. A migration's `DEFAULT` or backfill is a claim about rows nobody measured; if the value it fills in is indistinguishable from a real measurement (a `0` that could mean "none" or "not recorded"), that is a data-integrity finding.
- **Degraded paths are traced to their readers.** Follow every compatibility shim, fallback, filter, or "skip what we can't store" branch into whatever consumes its output. A fallback that succeeds with less data is worse than one that fails whenever a reader treats the latest write as the complete current truth (a "current" view keyed on the newest receipt, a cache, a snapshot), because the reader silently hides what was dropped. Name the reader and what it shows during the degraded window.
- **Lossy and divergent value transformations.** When the stack's cumulative diff rounds, clamps, truncates, quantizes, offsets, parses, or re-encodes a value that something else then consumes, find the edges of its domain and test the transformation there: the smallest and largest valid inputs, and the values on either side of every rounding step or clamp threshold. Establish whether distinct valid inputs can collapse into one (a range whose two ends round to the same number), whether a valid input can come out invalid to its consumer, and whether the same quantity is derived in two places under different rules (one clamped, one raw) so the two disagree at the edge. A clamp or default that makes a test pass is a suspect, not evidence: it can hide the very mismatch the test was written to expose.
- **Producer and consumer ranges are compared directly.** When code builds a request, key, URL, or message that something else validates, work out the full range of what the producer can emit, including values a framework or library contributes (offsets, defaults, encodings), and compare it with what the consumer accepts. Read the consumer's validation and the installed library's actual behavior instead of assuming either. A value the consumer rejects is a finding when a user can reach it; name what that user then sees, and apply the degraded-path pass if the failure is silent.
- **Async interleavings are enumerated at every suspension point.** For each `await`, callback, timer, or event handler that writes to UI or shared state, say what may have changed by the time it resumes: a newer request for the same or a different key, a retry of the same key after a failure, teardown or unmount. Check that the staleness or disposal guard sits after the last suspension point and immediately before the write, not before an earlier `await`; that every non-success exit, including an error status that does not throw, undoes any "already requested" or in-flight memo set before the call, so a retry is possible; and that an out-of-order reply cannot overwrite a newer one. Report the defect itself, not only the missing test for it.
- **Each layer's stated contract is checked against behavior, not against its tests.** Extract the explicit claims from each layer's PR title and description and any comment that states an invariant ("one tab stop per row", "idempotent", "never publishes a partial batch"). For each, derive what a user or downstream system would observe, verify the tip produces that end to end, then check whether the tests assert the observable or only a proxy for it. A test counting elements with `tabIndex=0` does not test tab order when those elements contain their own focusable children. A claim the code does not meet is a correctness finding at the claim's severity, not a testing P3.
- **A recommended fix gets the same review as the code.** Before writing a correction into a finding, run it through the passes above. A fallback recommended without naming what its readers will see is how this review's own suggestion becomes the next reviewer's blocking finding.
- **On a re-review, commits added to address prior findings are the highest-risk surface.** Confirming the prior finding is resolved is not the review. Fixes usually add exactly the shims and fallbacks the passes above target, so apply every pass to the code the fix introduced.

Review standards:

- Report only actionable findings supported by specific code.
- Trace changed values through their consumers rather than reviewing files in isolation. Across 20+ layers this is the difference between a useful review and a summary of commit messages.
- Consider realistic runtime scenarios and failure paths.
- Do not report speculative style preferences.
- Do not flag an issue merely because the implementation is unusual; verify that it can cause incorrect behavior.
- Avoid repeating issues already fixed by a later layer in the stack. A defect introduced in an early layer and corrected before the tip is not a finding — the tree is what merges. Mention such a sequence only if the intermediate state is itself dangerous (e.g. a migration that would leave the database wrong if the stack lands in parts).
- A comment block over the limit is **not** a style preference, and is not subject to the "concrete future failure risk" filter that applies to maintainability findings: it is an enforced repo standard with a command that exits non-zero. Report every confirmed violation as P3, citing the file and the block's first line.
- Recommend the fix as trimming the comment to what a reader of that code needs, and moving failure narratives, measurement history, and rollout reasoning into the PR description. Never recommend raising `COMMENT_MAX_CHARS`.
- The standard covers `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.sql`, `.py`, and `.sh` only. Do not flag a long comment in `.tf`, `.yml`/`.yaml`, or `.md` — those are outside the standard, and `infra/modules/platform/*.tf` carries 50-line headers by design. Long _pre-existing_ blocks are also out of scope; only blocks the cumulative diff adds count.
- Explain the triggering scenario, user/production impact, and an appropriate correction.
- Break each finding's explanation into a few short paragraphs where it aids clarity — e.g., separate the triggering scenario from the impact from the recommended fix. Don't write a single dense wall-of-text paragraph, and don't fragment into a new paragraph per sentence; aim for a happy medium (roughly 2-4 short paragraphs for a finding with enough content to warrant it, one paragraph is fine for a simple finding).
- Rank findings:
  - P0: immediate catastrophic/security impact
  - P1: serious production correctness, security, data-loss, or deployment blocker
  - A failure or silent data corruption reachable in any deployment order the repo's own tooling permits is a deployment blocker, so P1, even when a careful operator could avoid it.
  - P2: meaningful defect affecting a subset of users or scenarios
  - P3: lower-risk quality, maintainability, or testing weakness

Citation rules (follow exactly — line-number errors here have caused false citations before, and a cumulative diff across many layers makes them far more likely):

- Every file:line reference must come from a fresh, direct read of the real file at its real path (Read tool, or `grep -n` / `sed -n` against the actual path on disk) taken immediately before you write the citation down. Never reuse line numbers you saw earlier from a concatenated diff, a `git diff` / `git show` patch, a Read of a scratch/tmp file, or from memory of an earlier tool call in the conversation — those numbering schemes do not match the source file. When the review is running in a worktree, that path is inside the worktree — read it there, and strip the worktree prefix when you write the citation down, which must be repo-relative.
- Treat any number that came from a diff hunk, a patch file, or a combined review artifact as untrustworthy for citation purposes even if it looks plausible, even if the surrounding content matches. Re-derive it from the real file before it goes in the report.
- Immediately before finalizing the report, re-open (or re-grep) every cited file at its cited range and confirm the quoted line(s) actually contain the content you're describing. If a file is shorter than the cited line number, or the content doesn't match, fix the citation — do not soften or hedge it, correct it.
- Format every citation as a Markdown link whose visible text is the repo-relative path + line range, and whose target is the full clickable GitHub blob URL: `[/<path>#L<start>-L<end>](https://github.com/<owner>/<repo>/blob/<ref>/<path>#L<start>-L<end>)`. The link text must NOT repeat the `https://github.com/<owner>/<repo>/blob/<ref>/` prefix — that noise belongs only in the URL, not the visible label. Use the short tip SHA recorded at the start of the review as `<ref>` by default — only use a branch name or a PR-relative diff link if the user asks for that form specifically.
- Never place a citation link inline in a sentence or run two citation links back-to-back in the same line — Markdown collapses adjacent links into an unreadable run-on with no visual separation, especially with long GitHub URLs. Every citation stands on its own bullet line, even when a finding cites only one file. A one-line parenthetical after a link (e.g. quoting the exact code, or naming which side of a comparison it is) is fine on that same bullet line — just never two links sharing a line.
- When a finding cites more than one file/range, list them as a Markdown bullet list (`- [...]`) directly under the explanation prose, not woven into the paragraph. Do not end the lead-in sentence with a bare trailing colon and a wall of un-bulleted links.
- Prefer the built-in Read tool (with `offset`/`limit`) and the Grep tool for citation verification — they are not permission-gated and are the fastest path. Use Bash only when neither fits.
- When you do use Bash for verification, issue plain single commands (e.g. `sed -n '541,546p' path/to/file.py`) or a straight `;`-separated list of them. Avoid shell constructs (functions, `for`/`while` loops) that bundle multiple commands into one — some agent execution environments cannot evaluate or pre-approve commands bundled this way. See `claude-code-notes.md` if you are running as Claude Code.

Use this response format:

Reviewed stack: `<stack-number>` — `<top-branch>` @ `<short-sha>` (<N> layers, #<lowest>–#<highest>)

## Summary

A terse, bulleted list of every finding, grouped by priority (P1s first, then P2, P3...) and ordered by severity within each group. One line per finding: the concise title/claim, the affected file(s), and the layer it is attributed to — no explanation, no citation link. This must mirror the Findings section exactly (same findings, same order, same count) — it is a scannable index, not a separate pass.

- **P1**
  - Terse finding title (file.ts, other-file.py) — #NNN
- **P2**
  - Terse finding title (file.ts) — #NNN, #MMM

If there are no findings, say "No actionable findings." and omit the rest of this section.

## Findings

**[P1] Concise finding title** — introduced in #NNN (Stack NN)

Explanation with the triggering scenario, impact, and recommended correction, per the citation formatting rules above.

- [/path/to/file.py#L241-L252](https://github.com/<owner>/<repo>/blob/<ref>/path/to/file.py#L241-L252)
- [/path/to/other-file.ts#L535-L536](https://github.com/<owner>/<repo>/blob/<ref>/path/to/other-file.ts#L535-L536) (short parenthetical is fine here, on the same line as this one link)

**[P2] Concise finding title** — emerges between #NNN and #MMM

Explanation...

- [/path/to/file.ts#L75-L77](https://github.com/<owner>/<repo>/blob/<ref>/path/to/file.ts#L75-L77)

If there are no findings, say:

## Summary

No actionable findings.

## Findings

No actionable findings.

Finish with:

---

- Merge recommendation for the stack as a whole: approve, fix before merge, or do not merge
- State CI status on the top layer's PR, and whether the tip is conflict-free with the latest trunk, only when either materially affected the findings — a failure that points at a defect in the stack, or a merge conflict — otherwise omit both. CI that is pending or green is not worth stating: the form never rests on it.
- Layer triage: which layers got a full review, which got claim verification (and whether each claim held), which got an additive-only skim, and which were carried forward unchanged from a prior run
- Previous findings, only if a prior report was found: state the short SHA it reviewed, whether this run took the fast-forward or restack path, which layers were edited versus merely rebased, and the per-finding resolved/partially resolved/unresolved/no-longer-applicable verdicts. Don't name the report file or its directory, and don't mention incidental/OS-specific files (e.g. `.DS_Store`) found while checking — none of that is useful to the developer or a future re-review. Omit this bullet entirely when no prior report exists.
- Stack coherence: whether every layer's head was an ancestor of the reviewed tip
- What validation was performed, clearly distinguishing inspected CI (including any canary branch) from locally run tests/builds, and which of the required passes ran
