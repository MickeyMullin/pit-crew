Machine-readable output: a review invoked with `--emit-json=<run-dir>` records its progress and its outcome as JSON files in `<run-dir>`, for the program that started the run and is watching it. This file is loaded by `review-pr.md`, `review-stack.md`, `review-dependabot.md`, and `review-dependabot-sweep.md`, by `prompts/fix/fix-pr.md` and `prompts/fix/fix-ci.md`, and by `prompts/update/update-pr.md`, when the invocation carries the flag. It is loaded by `prompts/relevancy/relevancy-pr.md` too, when its invocation carries the flag. It adds two files and changes nothing else: everything in the calling prompt applies as written, and the human-readable report is written, printed, and posted, or not posted, exactly as it would be without the flag (for `fix-pr` and `fix-ci`, the fixes are pushed, or not pushed, exactly as they would be, and for `update-pr`, which writes no report, the update is pushed, or not pushed, exactly as it would be).

The flag:

- `--emit-json=<run-dir>`, where `<run-dir>` is the absolute path of a directory that already exists. The caller creates it. You never create it, and you write nothing in it except `events.jsonl` and `result.json`, `findings.json` for `review-pr` where "Check the list with Pit View" below asks for it, and, for `fix-pr` and `update-pr`, the handoff document `HANDOFF-<number>.md`.
- **Check it before anything else, then remove it from the invocation before resolving the target.** `805 --emit-json=/path/to/run` names PR 805. If the value is missing or empty, is not an absolute path, or does not name an existing directory (`test -d <run-dir>`), that is bad usage: say what is wrong with it and stop, before resolving the target, writing nothing anywhere. Never substitute a directory of your own choosing, and never create the one named.
- **It is never passed on to a tandem secondary**, whether launched or started by hand, and a secondary writes no JSON: its one file is its draft, as `tandem.md` says. Leave the flag out of every secondary invocation you launch or give the user to start. An invocation that carries both `--emit-json` and `--tandem-secondary` is bad usage: say so and stop. Under tandem mode the primary alone writes to `<run-dir>`, and the consolidation is the primary's `consolidate` step.
- **A repeated invocation does not carry it.** When the calling prompt's "Re-reviews" section repeats the prior invocation on a terse request to go again, leave `--emit-json` out: that run directory belongs to the earlier run, whose result the caller has already read. Say in chat that it was not carried, as the calling prompt requires for any dropped flag. A run directory comes only from an invocation that names one.
- **Continuing the same run is not a repeat.** When a run stopped to ask (see "Stopping to ask") and the user answers that question in the same session, the session continues the same invocation. Keep the same `<run-dir>`, append further events to the same `events.jsonl`, and write `result.json` again at the run's new end, replacing the earlier one.

Files:

- Both files are UTF-8 JSON and nothing else: no comments, no Markdown fences, no text before or after the JSON.
- Write them with whatever means of writing files you have. Never edit an existing line of `events.jsonl` by hand (see "Progress").

Progress, `<run-dir>/events.jsonl`:

- Append one line each time a step starts, finishes, or is skipped. Each line is one JSON object on a single line, ending in a newline, with exactly these four fields, and, only on a reviewer's own `review` line under tandem mode (below), a fifth, `part`:

```
{ "at": "<ISO 8601 UTC>", "step": "resolveBase" | "review" | "consolidate" | "writeReport" | "post", "state": "started" | "done" | "skipped", "note": "<text>" | null }
```

```
{"at":"2026-10-28T14:03:12Z","step":"consolidate","state":"skipped","note":"no tandem review"}
```

- `at` is the UTC time at which you append the line, to the second, as `date -u +%Y-%m-%dT%H:%M:%SZ` prints it.
- The steps, always in this order:
  - `resolveBase`: resolving the target and the base it is compared against, through the merge base. The calling prompt marks where it starts and ends.
  - `review`: the review itself, from the prior-report read through the final findings. Under tandem mode it ends when your own draft is written.
  - `consolidate`: tandem mode's consolidation, from waiting for the secondaries through the consolidated findings. Without tandem mode, and in a prompt that has no tandem mode, record it once as `skipped` with the note `no tandem review`.
  - `writeReport`: writing the report file, unsuffixed under tandem mode.
  - `post`: deciding the post and making it, under the calling prompt's posting rules. The calling prompt marks where it starts.
- Each step records `started` and then `done`, or a single `skipped` whose `note` gives the reason, such as `no tandem review`, `the PR is yours: nothing is posted on it`, `no PR exists for this branch`, `run with --no-post`, or `the head moved since the review: nothing is posted`. The last is the calling prompt's: a post skipped because the PR's head, re-read before the post, was no longer the commit reviewed. A run skipped for it still ends `"done"`, with its report written and `notPostedReason` `"headMoved"`. Append `started` when you begin the step and `done` when it is complete; never append both together after the fact.
- **Under tandem mode, each reviewer also has `review` lines of its own**, which carry `part` as a fifth field: `"primary"` for you, `"secondary"` for the secondary. They are extra lines beside the step's own, which are recorded as above and never carry `part`, and they say where that reviewer is, never where the step is:

```
{"at":"2026-10-28T14:03:12Z","step":"review","state":"started","note":null,"part":"secondary"}
```

  - `started` when that reviewer begins: yours with the step's own `started`, the secondary's when you launch it or give the user its invocation to start.
  - `done` when its draft is ready: yours with the step's own `done`, the secondary's once its draft has passed the checks in `tandem.md`, which may fall after the step's own `done` and during `consolidate`.
  - `skipped`, with the reason in `note`, when it ends with no draft you can use: here it may follow `started`. Append it before you stop to ask about that secondary. One that is run again records `started` again.
  - With more than one secondary, they share the one `secondary` part: `started` once at the first launch, and `done` once every one of them is done. Until every one has ended, the part stays `started`, and one's end is at most another `started` line with a `note`; when every one has ended and any of them left no draft you can use, it is `skipped`, not `done`. Before you stop to ask about one while another is still running, append that `started` line, its `note` saying that a secondary left no usable draft and why, in place of `skipped`.
  - The note rule below holds here in full: a line names a reviewer by its `part` alone, never by a model, provider, agent, or launcher entry id.
  - No other step's line carries `part`, and neither does any line of a run without tandem mode: the single-agent re-review after a fix, and a part of a review that `conductor.md` describes, whose reviewers' lines Pit View writes itself.
- `note` is a short plain-text remark, or null. Use it for a skip's reason, and on `done` for what the caller should see without opening the report, such as the form a post took. It never names a model, provider, or agent.
- **Append only.** Never rewrite, reorder, or delete a line, including one that turned out to be wrong; append a new one instead. A shell append (`>>`) is the simplest means. If your only means of writing a file rewrites it whole, keep every earlier line byte for byte and add the new line at the end.
- **A step run again is appended again.** When the calling prompt runs its steps a second time within the same run (the re-review after fix mode's fix re-runs the whole prompt, from `resolveBase`), or a continued session resumes a step, append the new lines after the earlier ones. The newest line for a step is its current state. Fix mode's own work (fixing, verifying, committing, pushing) is not a step: it falls between the first pass's `post` and the second pass's `resolveBase`.
- **Stop appending where the run stops.** A run that fails or stops to ask appends nothing after the point where it stopped: a step that had started stays started, and the steps after it get no line at all. Do not mark them skipped.

Response, `<run-dir>/result.json`:

- **Write it as the run's last act**: after the report is written, after any post, and after anything else the run does to files or to GitHub, including removing the worktree when the calling prompt removes it before the run ends. Your closing chat message may follow it; nothing else may. Write it whole, one JSON object. It is written once per end of the run: only a continued session (see "The flag") writes it again, replacing the earlier one.
- A single review writes `pit-crew/review-result@1`. Every field is always present, with null where it does not apply, except the optional `continuity`:

```json
{
  "schema": "pit-crew/review-result@1",
  "command": "review-pr",
  "status": "done",
  "target": { "repo": "owner/name", "pr": 101 },
  "reviewed": { "kind": "commit", "sha": "755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7" },
  "verdict": "changesRequested",
  "recommendation": null,
  "findings": [ { "priority": "P1", "summary": "Retry loop never backs off", "files": ["src/retry.ts"], "file": "src/retry.ts", "line": 41, "body": "When the upstream returns 503 the loop retries at once, so a short outage becomes a burst of requests. Sleep for `backoff(attempt)` before each retry.\n\n- [/src/retry.ts#L41-L52](https://github.com/owner/name/blob/755b78b/src/retry.ts#L41-L52)" } ],
  "ci": "green",
  "fixAttempts": 0,
  "posted": { "form": "requestChanges", "url": "https://github.com/owner/name/pull/101#pullrequestreview-1" },
  "notPostedReason": null,
  "report": "~/agents/output/PR-101.md",
  "question": null,
  "error": null
}
```

- `schema`: `"pit-crew/review-result@1"`.
- `command`: `"review-pr"`, `"review-stack"`, or `"review-dependabot"`, the calling prompt's name without `.md`.
- `status`: `"done"` when the run reached its end under the calling prompt, including when its post failed; `"needsInput"` when it stopped to ask (see "Stopping to ask"); `"failed"` when it cannot complete (see "Failing").
- `target`: for `review-pr` and `review-dependabot`, `{ "repo": "<owner>/<name>", "pr": <number> }`, with `pr` null when the reviewed branch has no PR. For `review-stack`, `{ "repo": "<owner>/<name>", "stack": [<PR numbers, bottom to top>], "top": <top PR number> }`. Null when the run stopped before resolving its target.
- `reviewed`: `{ "kind": "commit", "sha": "<full SHA>" }`, the full 40-character SHA of the commit the review read: the tip whose short form begins the report (`git rev-parse HEAD` in the worktree, or in the checkout when reviewing in place). Under fix mode, the commit the last review pass read. Null when the run stopped before reading anything.
- `verdict`: `"changesRequested"` when the report has any P0, P1, or P2 finding; `"clean"` when it has no findings, or P3 only. It follows from the findings alone, whatever form was or would have been posted. Null when no report was written.
- `recommendation`: `review-dependabot` only, the report's merge recommendation: `approve` as `"approve"`, `fix before merge` as `"fixBeforeMerge"`, `hold` as `"hold"`, `do not merge` as `"doNotMerge"`. Null for the other commands, and when no report was written.
- `findings`: always present, never omitted: `[]` when the run found nothing actionable, and when no report was written. One object per finding in the report's Summary index, in the same order and the same count: `{ "priority": "P0" | "P1" | "P2" | "P3", "summary": "<the finding's title>", "files": ["<path>", ...] }`. `files` holds the file paths the summary line names, as it names them and in its order, or `[]` when it names none. Anything else in the line's parenthetical, such as a package name in `review-dependabot`, stays in `summary`, in parentheses after the title; `review-stack`'s layer attribution is left out.
- **For `review-pr`, the findings list is the review's findings, as data, and every entry also has `file`, `line`, and `body`.** Pit View reads a `review-pr` run's findings from this list and nowhere else, and renders the report's `## Findings` section from it. Each entry is `{ "priority", "summary", "files", "file", "line", "body" }`:
  - `file`: the one path in the repository the finding is chiefly about, or null when it is about the PR as a whole.
  - `line`: the first line it cites in `file`, a whole number from 1, or null when it cites none; always null when `file` is.
  - `body`: the finding's explanation exactly as it stands under its heading in the report, in Markdown: the triggering scenario, the impact, the recommended correction, and its citation bullets. Never empty. It holds no `#` or `##` heading and no `---` rule, either of which would end the section.
  - **Decide the list first, then write the report's `## Findings` section from it**: each entry, in list order, as its heading `**[<priority>] <summary>**` on a line of its own, a blank line, and its `body`, with a blank line between entries; `No actionable findings.` when the list is empty. The Summary index mirrors the list. Pit View renders the stored report's `## Findings` section from the list in exactly that form, so a section written any other way is replaced in the stored copy.
  - **Check the list with Pit View before any post.** When `<run-dir>/check-findings.sh` exists, Pit View requires its check before the run posts anything in any form: once the report is written, write the findings list, exactly the list `result.json` will carry, to `<run-dir>/findings.json`, then run `sh <run-dir>/check-findings.sh <report path>`. It refuses a list that is not structured, renders the report's `## Findings` section from the list in place, prints any line it ignored as prose, names the verdict the list gives and so the form of any post, and records what it checked. Exit 0: post the report file as it now stands, unedited, in the form it names: request changes (or a comment where `review-pr.md` says so) when the list has a P0, P1, or P2, and approve (or a comment) when it has none. Any other exit: post nothing; fix the list as its message says and run it again. If it cannot pass, post nothing, record `post` `skipped` with the note `findings check failed: <its message>`, and end with `status` `"failed"` and that message in `error`. Run it again after any later change to the report or the list, and before any later post. Pit View fails a run that posted anything but the report and the list a passing check recorded. When the file does not exist, as in a part of a review `conductor.md` describes, skip this step, unless `<run-dir>/review-context.json` exists and the run would post: then post nothing, and end as for a check that cannot pass, with the message `no findings check`.
  - **With a review context, `findings.json` carries the continuity too.** When `<run-dir>/review-context.json` exists, write `{ "findings": [...], "continuity": {...} }` there, both exactly as `result.json` will carry them, in place of the bare list. Without that file, write the bare list. A remediation review whose `continuity` leaves out a supplied prior finding or a current one is not finished: complete it before the check, and post nothing until it is. The check covers both: a later change to `continuity` alone needs it run again, and nothing is posted on a check of an earlier version of either.
  - **The verdict and the form follow from the list.** For `review-pr`, `verdict` is the one the list gives, and a post is an approval only when the list has no P0, P1, or P2, and a request for changes only when it has one. Pit View fails a run whose verdict, or whose landed post's form, is not the one its list gives.
  - **Prose is never read for findings.** A finding stated anywhere in the report, under any heading or in the closing notes, that is not in the list is not one of the review's findings: Pit View ignores it and flags it to the owner in the run's log and its notification. Put every finding you mean in the list.
  - An empty list is a valid review whatever the merge recommendation says: a review that found nothing actionable in the code may still recommend `do not merge`, for a reason it states in the closing notes. A `result.json` with no `findings` key is not: Pit View treats it as a failed run and tells the owner.
- `continuity`: `review-pr` only, and the one optional field: written when `<run-dir>/review-context.json` exists and a review pass was completed, and left out otherwise, as when the run stopped or failed before finishing one. It records the scope completed and what became of each prior finding, as "Review scope" and "Continuity" in `convergence.md` decide them:

```json
{
  "mode": "remediation",
  "reason": "verifiedFix",
  "base": { "ref": "main", "sha": "1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d" },
  "assessments": [
    { "ref": { "reportId": 41, "index": 1 }, "state": "partial", "findings": [1], "evidence": "A named export is fixed; an unfiltered one still writes the raw value" },
    { "ref": { "reportId": 41, "index": 2 }, "state": "resolved", "findings": [], "evidence": "An empty day keeps its saved row, read back through the day list" },
    { "ref": null, "state": "introduced", "findings": [2], "evidence": "The new filter drops rows saved before the marker existed" }
  ]
}
```

  - `mode`: `"full"` or `"remediation"`, the scope the run completed, not the one it was asked for.
  - `reason`: `"verifiedFix"` for a remediation review. For a full one, `"initial"`, `"explicit"`, `"superseded"`, `"missingFindings"`, `"incomplete"`, `"baseChanged"`, `"unavailableCommit"`, `"restack"`, `"rebase"`, `"unverifiedDelta"`, or `"blocker"`.
  - `base`: the remote base's `{ "ref", "sha" }` as the run resolved it, the SHA in full, or null when it was unavailable. A remediation review gives the context's own `base`, also when the remote base has moved on since and passed "When the base moved" in `convergence.md`.
  - `baseCheck`: optional, `{ "from", "to", "evidence" }`. A remediation review whose context has a `baseMove` must have it, or Pit View refuses the review: `from` and `to` copied from `baseMove`, and `evidence` one short sentence on what those commits change and why that does not affect the PR. Write it only after checking them as "When the base moved" in `convergence.md` says; when they affect the PR, or you cannot tell, the review is full instead, with the reason `baseChanged`. Leave it out when the context has no `baseMove`.
  - `assessments`, each `{ "ref", "state", "findings", "evidence" }`:
    - `ref`: `{ "reportId", "index" }`, the prior finding's place, from 1, in that report's own list, or null for a current finding no prior one matches. `reportId` is copied from the context, never made up.
    - `state`: with a `ref`, `"resolved"`, `"partial"`, `"unresolved"`, `"notApplicable"`, or `"regressed"`; with a null `ref`, `"introduced"`, `"preExisting"`, or `"unknown"`.
    - `findings`: the places, from 1, of the entries in this result's `findings` it covers: `[]` for `resolved` and `notApplicable`, and at least one for every other state.
    - `evidence`: one short sentence on the behavior checked.
  - Every finding of the context's `prior` has exactly one assessment. An entry of `history` has one only when it is `regressed`. Every current finding is covered by at least one assessment; a split lists several places under one `ref`, and a merge lists one place under several.
  - It never decides the verdict or the form: `findings` alone does.
- `ci`: the status of CI as the run last read it, never waited for, for the reviewed head and the newest run of each workflow only, as the calling prompt says: `"green"` (every check concluded and passed), `"failed"`, `"pending"` (not all concluded when last read), or `"none"` (no checks configured). Null when the run read no CI status, which is expected when posting did not need it, as on your own PR, where no post is considered, or when it stopped first.
- `fixAttempts`: the number on the `Fix attempts:` line of the report this run wrote; 0 when the line is absent or no report was written.
- `posted`: `{ "form": "approve" | "requestChanges" | "comment", "url": "<URL>" }` when the post landed, otherwise null. The URL is the review's or comment's own, as `gh` printed it. If `gh` printed none, read it back once: the `html_url` of the newest entry authored by the active login (`gh api user --jq .login`) in `gh api repos/{owner}/{repo}/pulls/<number>/reviews` for a review, or in `gh api repos/{owner}/{repo}/issues/<number>/comments` for a comment. That read is not a write. If neither gives a URL, use the PR's URL.
- `notPostedReason`: null when the post landed. Otherwise exactly one of:
  - `"noPost"`: the run carried `--no-post` (see `no-post.md`). This reason wins over every other.
  - `"ownPr"`: the PR, or for `review-stack` the top PR, is the active login's own, so the calling prompt does not post on it.
  - `"awaitingAnswer"`: the run stopped to ask before posting, whether at `review-stack`'s offer to post or at any earlier stop to ask.
  - `"ghFailed"`: the post was attempted and `gh` failed. The error goes in `error`, and `status` is still `"done"`.
  - `"postBlocked"`: a permission check refused the post before it ran, so nothing reached GitHub. `status` is still `"done"`, `question` and `error` are null, and the run does not stop to ask about it: the program watching offers the saved report to the user for posting.
  - `"headMoved"`: the PR's head, re-read immediately before the post, was no longer the commit reviewed, so nothing was posted in any form. `status` is still `"done"`, and the `post` step's note is `the head moved since the review: nothing is posted`.
  - It is null as well when nothing was posted for a reason not in this list: the run failed before the post, no PR exists to post to, or the user declined the offer to post. The `post` step's note, or `error`, says which.
- `report`: the report file's path, with the home directory written as `~` (`~/agents/output/PR-482.md`). Under tandem mode, the consolidated report at the unsuffixed path, never a draft. Null when no report was written.
- `question`: when `status` is `"needsInput"`, the question exactly as you asked it in chat, with the choices you offered; otherwise null.
- `error`: when `status` is `"failed"`, what failed and where; when the post failed, `gh`'s error; otherwise null.

The sweep's response, `pit-crew/sweep-result@1`:

- This schema applies only to `review-dependabot-sweep.md`, which loads this file when its invocation carries the flag. That prompt says what each of the five steps above covers in a sweep, and how each field below is filled; its step meanings replace the single-review ones above, so a sweep records `consolidate` for its synthesis across PRs rather than skipping it. The sweep never passes `--emit-json` to its reviewers: the sweep alone writes to `<run-dir>`.
- With the flag, the sweep still writes its Markdown summary and prints it, and additionally writes the same content to `<run-dir>/result.json`, as its last act, under the rules above. Every field is always present, with null where it does not apply:
  - `schema`: `"pit-crew/sweep-result@1"`.
  - `command`: `"review-dependabot-sweep"`.
  - `status`: `"done"`, `"failed"` (with `error`), or `"needsInput"` (with `question`). A sweep that finishes with some reviews failed is `"done"`, its failures counted and noted per row.
  - `repo`: `"<owner>/<name>"`, or null when the sweep stopped as `"failed"` or `"needsInput"` before it resolved the repository.
  - `notPostedReason`: `null` when the sweep may post, or `"noPost"` when it ran with `--no-post` (see `no-post.md`). The name and the values mirror `review-result@1`; no other reason applies to a sweep. A sweep run with `--no-post` sets it whether or not any row was reviewed.
  - `counts`: `{ "swept", "fresh", "reused", "failed" }`, the numbers on the summary's first line, or null when the sweep stopped as `"failed"` or `"needsInput"` before it had them.
  - `rows`: one object per PR, sorted by number: `{ "number", "url", "title", "head" (the full SHA), "bump" (the return structure's `Bump` text), "recommendation" (as in `review-result@1`), "ci" (as in `review-result@1`), "findings" ([`{ "priority", "summary" }`], at most four), "escalation" (the trigger, or null), "posted" (as in `review-result@1`; under `--no-post` null for every row that is not `reused`), "reused" (true when the row reused an unchanged report), "report" (the path, with `~`), "reportDigest" (the SHA-256 of the report as the row's reviewer returned it, tied to that report and the commit it reviewed: `{ "algorithm": "sha256", "hash": "<64 lowercase hex digits>", "report": "<the row's report, exactly>", "head": "<the row's head, exactly>" }`, or null when the row has no report or no hash was taken), "notes" (the table's Notes text) }`. A program reading `reportDigest` takes its `hash` as the proof that the file now at `report` is the one the reviewer returned: it is written from each reviewer's return as the sweep receives it, never computed later by reading the shared report files again.
  - `mergeOrder`: `[ { "action", "prs": [<numbers>] } ]`, the summary's Merge order and actions, in order.
  - `summary`: the Markdown summary's path, with the home directory written as `~`.
  - `question`, `error`: as in `review-result@1`.

The fix's response, `pit-crew/fix-result@1`:

- This schema applies only to `prompts/fix/fix-pr.md`, which loads this file when its invocation carries the flag. That prompt says what each of the five steps above covers in a fix, and where each is recorded; its step meanings replace the single-review ones above, so a fix records `consolidate` for making the fixes and running the checks rather than skipping it as `no tandem review`, and `post` for the push.
- `fix-pr`'s stops to ask (a request that needs judgment, a local branch holding unpushed commits, a failed check, checks that cannot run, a fix or a formatter that needs a file outside its rules) are stops to ask under "Stopping to ask" below. Its instructions to stop and say so are failures under "Failing" below, and so is a refused push other than the first refusal by a pre-push hook that names a formatting fix, which `fix-pr` formats and pushes once more (see its "Pushing"): for `fix-pr`, the rule that a failed post is not a failure of the run does not apply.
- `result.json` is written as the run's last act, under the rules above: after the report is written and updated, after any push, after the worktree is removed, and after the handoff document is written. Every field is always present, with null where it does not apply, except the optional `refs`, `preCommitChecks`, and `work` described below:

```json
{
  "schema": "pit-crew/fix-result@1",
  "command": "fix-pr",
  "status": "done",
  "target": { "repo": "owner/name", "pr": 101, "branch": "fix/example" },
  "head": { "sha": "755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7" },
  "source": "remote",
  "severity": "P3",
  "requests": [ { "id": "PRRT_kwDOexample", "kind": "thread", "source": "remote", "priority": null, "author": "reviewer-login", "path": "src/retry.ts", "line": 12, "outdated": false, "url": "https://github.com/owner/name/pull/101#discussion_r1", "summary": "Back off between retries", "triage": "clear", "outcome": "fixed", "commits": ["9f8e7d6c5b4a39281706f5e4d3c2b1a098765432"] } ],
  "skipped": [],
  "checks": [ { "name": "pnpm test", "result": "passed" } ],
  "pushed": { "branch": "fix/example", "head": "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", "commits": [ { "sha": "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", "subject": "Back off between retries" } ] },
  "notPushedReason": null,
  "newPr": null,
  "worktree": null,
  "report": "~/agents/output/FIX-101.md",
  "handoff": "/path/to/run/HANDOFF-101.md",
  "question": null,
  "error": null
}
```

- `schema`: `"pit-crew/fix-result@1"`.
- `command`: `"fix-pr"`.
- `status`: `"done"` when the run reached its end: the fixes were pushed, there was nothing to fix or only the PR's description to correct (whether or not that edit landed), or the owner, answering a stop, told it to discard its commits. `"needsInput"` when it stopped to ask; `"failed"` when it cannot complete, a push still refused after the one format-and-retry included.
- `target`: `{ "repo": "<owner>/<name>", "pr": <number>, "branch": "<the PR's head branch>" }`. Null when the run stopped before resolving its target.
- `head`: `{ "sha": "<full SHA>" }`, the full 40-character SHA of the PR head the run read and triaged against, and at which any worktree was created. When the run started again because the head moved, the head of the pass that ended the run. Null when the run stopped before reading it.
- `source`: `"remote"`, `"local"`, or `"both"`, the source the run addressed, as `fix-pr.md` resolves it (the source asked for, or under the default the more recent of the two). Null when the run stopped before it resolved one. Null too in a run that addressed only the relevancy prompt's requests because neither source held any: no remote or local source was chosen, as `fix-pr.md`'s "Sources and severity" says.
- `severity`: the floor as `"P0"`, `"P1"`, `"P2"`, or `"P3"`, in capitals whatever the letter case it was asked in (`"P3"` when none was asked). Null when the run stopped before it read its arguments.
- `skipped`: one object per request or finding the floor skipped or the owner's special instructions left out, in the report's order: `{ "reason": "severity" | "instructions", "source": "remote" | "local" | "prompt", "id": "<as in requests>", "priority": "P0" | "P1" | "P2" | "P3" | null, "path": "<repo-relative path>" | null, "line": <number> | null, "summary": "<one line>" }`. `reason` is `"severity"` for the floor, whose items always carry a P# and are never prompt requests, and `"instructions"` for the special instructions, whose `priority` is null for a prompt request, a P# for a finding, and either for a GitHub request; an item both would skip is `"severity"`. `[]` when nothing was skipped. A skipped item is in `skipped` and not in `requests`.
- `requests`: one object per request addressed or triaged, in the report's order (threads in file order, then review bodies, then findings, then prompt requests), the same requests as the report's Requests section, or the stop's list when no report was written:
  - `id`: the review thread's GraphQL node id, or the review's; for a finding, `local-<n>`, `<n>` being its place in the report's Findings section from 1; for a prompt request, `prompt-<n>`, `<n>` being its place in the relevancy prompt's order from 1.
  - `kind`: `"thread"`, `"review"` (the body of a reviewer's standing change request), or `"finding"` (a finding in the self-review report); with `--extra-instructions`, also `"prompt"` (a request from the relevancy prompt, or with `--new-pr` one of the approval's P3 findings, as `fix-pr.md`'s "Relevancy prompt" says).
  - `source`: `"remote"` for a thread or a review, `"local"` for a finding, and `"prompt"` for a prompt request.
  - `priority`: the P# it carries, `"P0"` to `"P3"`, or null when a GitHub request carries none; a finding always has one; a prompt request carries none, so it is null.
  - `author`: the login of the reviewer whose ask it is: for a thread, the first comment's author other than the owner. Null when GitHub gives no login, and for a finding or a prompt request.
  - `path`: the thread's repo-relative path; for a finding or a prompt request, the first file it cites; null for a review, or a finding or a prompt request that cites no file.
  - `line`: the thread's `line`, or its `originalLine` when the thread is outdated; for a finding or a prompt request, the first line it cites; null for a review, a thread on a whole file, or a finding or a prompt request that cites no line.
  - `outdated`: true when the thread is outdated; false for a current thread, for a review, and for a finding or a prompt request.
  - `url`: the URL of the thread's first comment, or of the review. Null for a finding or a prompt request, which has no page of its own.
  - `summary`: the request in one line.
  - `triage`: `"needsJudgment"`, `"noChange"`, `"disagree"`, `"outOfScope"`, or `"clear"`, as `fix-pr.md` defines them; for a request the owner settled at a stop, still the triage the run gave it.
  - `outcome`: `"fixed"` when a commit answers it, pushed or not (`pushed` says which), or when `fix-pr`'s correction of the PR's description does, with `commits` `[]`; `"notFixed"` when the run settled it without a fix (`noChange`, `disagree`, `outOfScope`, or the owner's answer); `"awaitingAnswer"` when the run stopped to ask before it was settled.
  - `commits`: the full SHAs of the commits that answer it, or `[]`.
  - `refs`: optional, `[ { "reportId", "index" } ]`, the findings of the review context's `prior` or `history` this request is about, matched as "Continuity" in `convergence.md` says. Leave it out when there is no context or no match.
  - `[]` when the PR had no request, and when the run stopped before gathering.
- `preCommitChecks`: optional, the cheap checks run before the fix commits, in the shape of `checks`, each once with its last result. Write it whenever a fix was made, with `notRun` for one that applied and did not run; `checks` is still the verifying run's alone.
- `work`: optional, the run's work in the order done, `[ { "kind", "commits", "evidence" } ]`, by the kinds "Fixing the cause" in `convergence.md` names: `"substantive"`, `"mechanical"`, `"infrastructure"`, `"verificationRetry"`, or `"unknown"`. `commits` holds full SHAs, or `[]`; `evidence` is one short sentence. The run's one pass at correcting behavior is one `substantive` entry, whether or not its checks passed, and a run that only repaired gates or formatting has none; a session continued after a stop keeps that entry and adds another only when the owner asked for a further attempt. Write it whenever a fix was attempted.
- `checks`: one object per check in the verifying run, in the order run (after a gate repair, each check once, with its last result): `{ "name": "<the command as run>", "result": "passed" | "failed" | "notRun" }`, with `notRun` for a check that applied but could not run. `[]` when no fix was made.
- `pushed`: `{ "branch": "<branch>", "head": "<full SHA of the new head>", "commits": [ { "sha": "<full SHA>", "subject": "<subject line>" } ] }`, the commits in the order made, when the push landed; otherwise null. With `--new-pr`, `branch` is the new branch, never the PR's own.
- `notPushedReason`: null when the push landed. Otherwise exactly one of:
  - `"nothingToFix"`: triage left no request that needs a commit (a description correction needs none), and the run finished `"done"`.
  - `"awaitingAnswer"`: the run stopped to ask before touching code, or because a fix needs a file outside its rules, or because a formatter changed a file outside the files its rules allow (everything it did is discarded and nothing is pushed).
  - `"checksFailed"`: a check failed, including a commit hook that refused a commit.
  - `"checksNotRun"`: the checks could not run, so the fix is unverified, including a dependency install that failed before any fix was made.
  - `"pushFailed"`: the push was refused and is not made again: the format-and-retry could not be made or did not help (a formatter the repository does not define, a failed install, or a hook whose message names no formatting fix), the push is still refused after it, or the refusal is another kind (a moved branch or a denied permission). `status` is `"failed"`, and git's error goes in `error`.
  - When a check failed or could not run, that reason is used over `"awaitingAnswer"`, as the report's `Push:` line does. A run the owner told to discard its commits keeps the reason of the stop it answered.
  - It is null as well when the run failed before deciding the push, as at any stop to say so; `error` says why.
- `newPr`: null without `--new-pr`. With it, `{ "branch": "<the new branch>", "base": "<the default branch its PR targets>", "opened": null | { "number": <the new PR's number>, "url": "<its URL>" } }`, from the moment the target is resolved: `opened` is set once `gh pr create` has opened the PR after the push landed (see `fix-pr.md`'s "New PR"), and null otherwise. A `"done"` run that pushed has opened it; a PR that could not be opened makes the run `"failed"`, with the push still in `pushed` and gh's error in `error`.
- `worktree`: the throwaway worktree's path, with the home directory written as `~`, when the run left one behind: commits not pushed, or a removal that refused. Otherwise null.
- `report`: `~/agents/output/FIX-<number>.md`, with the home directory written as `~`. Null when no report was written, as at a stop to ask before touching code.
- `handoff`: `<run-dir>/HANDOFF-<number>.md`, the absolute path of the handoff document the run wrote in its own run directory before `result.json` (see the prompt's "Handoff document" and `{{HOME}}/agents/prompts/handoff/handoff-document.md`); it is written at a stop to ask too. Null when none was written, as when the run stopped before reading the PR's head. Pit View stores the file against the head it was written at, `pushed.head` when the push landed, else `head.sha`, and takes it only from this run's own `<run-dir>`, so another session's handoff of the same PR is never stored as this run's.
- `question`, `error`: as in `review-result@1`; `error` also carries git's error for a refused push.

The CI fix's response, `pit-crew/fix-ci-result@1`:

- This schema applies only to `prompts/fix/fix-ci.md`, which loads this file when its invocation carries the flag. That prompt says what each of the five steps above covers in a CI fix, and where each is recorded; its step meanings replace the single-review ones above, so a CI fix records `review` for reading the failing checks and their logs and triaging them, `consolidate` for making the fixes and running the checks rather than skipping it as `no tandem review`, and `post` for the push.
- `fix-ci`'s stops to ask (a failure that needs judgment, a tooling fix that would be needed among them, a local branch holding unpushed commits, a failed check, checks that cannot run, a fix or a formatter that needs a file outside its rules) are stops to ask under "Stopping to ask" below. Its instructions to stop and say so are failures under "Failing" below, and so is a refused push other than the first refusal by a pre-push hook that names a formatting fix, which `fix-ci` formats and pushes once more (see its "Pushing"): for `fix-ci`, the rule that a failed post is not a failure of the run does not apply.
- `result.json` is written as the run's last act, under the rules above: after the report is written and updated, after any push, and after the worktree is removed. Every field is always present, with null where it does not apply:

```json
{
  "schema": "pit-crew/fix-ci-result@1",
  "command": "fix-ci",
  "status": "done",
  "target": { "repo": "owner/name", "pr": 101, "branch": "fix/example" },
  "head": { "sha": "755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7" },
  "failures": [
    { "name": "unit tests", "workflow": "CI", "required": true, "url": "https://github.com/owner/name/actions/runs/1/job/2", "summary": "retry.test.ts expects three attempts; the PR's loop makes two", "triage": "clear", "tooling": null, "outcome": "fixed", "commits": ["9f8e7d6c5b4a39281706f5e4d3c2b1a098765432"] },
    { "name": "e2e", "workflow": "CI", "required": true, "url": "https://github.com/owner/name/actions/runs/1/job/3", "summary": "the runner lost its connection mid-job; no test failed", "triage": "flaky", "tooling": null, "outcome": "notFixed", "commits": [] }
  ],
  "stale": [],
  "checks": [ { "name": "pnpm test", "result": "passed" } ],
  "pushed": { "branch": "fix/example", "head": "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", "commits": [ { "sha": "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", "subject": "Make the retry loop try three times" } ] },
  "notPushedReason": null,
  "worktree": null,
  "report": "~/agents/output/FIX-CI-101.md",
  "question": null,
  "error": null
}
```

- `schema`: `"pit-crew/fix-ci-result@1"`.
- `command`: `"fix-ci"`.
- `status`: `"done"` when the run reached its end: the fixes were pushed, there was nothing to fix, or the owner, answering a stop, told it to discard its commits. `"needsInput"` when it stopped to ask; `"failed"` when it cannot complete, a push still refused after the one format-and-retry included.
- `target`: `{ "repo": "<owner>/<name>", "pr": <number>, "branch": "<the PR's head branch>" }`. Null when the run stopped before resolving its target.
- `head`: `{ "sha": "<full SHA>" }`, the full 40-character SHA of the PR head the run read and pinned every check to, and at which any worktree was created. When the run started again because the head moved, the head of the pass that ended the run. Null when the run stopped before reading it.
- `failures`: one object per failing check on the head, in the report's order (required ones first), the same failures as the report's Failing checks section:
  - `name`: the check's name, as `gh pr checks` gives it.
  - `workflow`: the GitHub Actions workflow's name, or null for a check GitHub Actions did not run.
  - `required`: true when the check is required, false otherwise.
  - `url`: the check's link, an absolute https URL, or null when it has none.
  - `summary`: the cause in one line, with no log text beyond a short error and never anything that looks like a secret.
  - `triage`: `"clear"`, `"flaky"` (flaky or infrastructure), `"needsJudgment"`, or `"noChange"`, as `fix-ci.md` defines them; for a failure the owner settled at a stop, still the triage the run gave it.
  - `tooling`: `{ "path": "<repo-relative path>", "why": "<one line>" }` when the failure's cause or fix is in a tooling file, the tooling fix that would be needed, which the command never makes; otherwise null. A failure with `tooling` is always `"needsJudgment"`.
  - `outcome`: `"fixed"` when a commit answers it, pushed or not (`pushed` says which); `"notFixed"` when the run settled it without a fix (`flaky`, `noChange`, a tooling fix that would be needed, or the owner's answer); `"awaitingAnswer"` when the run stopped to ask before it was settled.
  - `commits`: the full SHAs of the commits that fix it, or `[]`.
  - `[]` when no check was failing on the head, and when the run stopped before reading the checks.
- `stale`: one object per failing check whose run belongs to an older commit than the head, never addressed: `{ "name": "<the check's name>", "sha": "<the full SHA it ran on>", "url": "<its link>" | null }`. `[]` when there is none.
- `checks`, `pushed`, `notPushedReason`, `worktree`: as in `fix-result@1`, with `"nothingToFix"` also covering a head whose only failing checks are flaky, need no change, or are stale, and `"awaitingAnswer"` covering a stop on a failure that needs judgment, a tooling fix that would be needed included.
- `report`: `~/agents/output/FIX-CI-<number>.md`, with the home directory written as `~`. A run that stops to ask on a failure that needs judgment writes its report before asking, so `report` is set there too. Null when no report was written.
- `question`, `error`: as in `review-result@1`; `error` also carries git's error for a refused push.

The update's response, `pit-crew/update-result@1`:

- This schema applies only to `prompts/update/update-pr.md`, which loads this file when its invocation carries the flag. That prompt says what each of the five steps above covers in an update, and where each is recorded; its step meanings replace the single-review ones above, so an update records `review` for choosing the method, `consolidate` for the rebase or merge with its conflicts and checks, `writeReport` always as `skipped` (it writes no report file), and `post` for the push.
- `update-pr`'s stops to ask (a conflict that needs judgment, a formatter that changes a file outside the PR's files, a failed check, or checks that cannot run) are stops to ask under "Stopping to ask" below. Its instructions to stop and say so are failures under "Failing" below, and so is a refused push other than the first refusal by a pre-push hook that names a formatting fix, which `update-pr` formats and pushes once more (see its "Pushing"): for `update-pr`, the rule that a failed post is not a failure of the run does not apply.
- `result.json` is written as the run's last act, under the rules above: after any push, after the worktree is removed, and after the handoff document is written. Every field is always present, with null where it does not apply:

```json
{
  "schema": "pit-crew/update-result@1",
  "command": "update-pr",
  "status": "done",
  "target": { "repo": "owner/name", "pr": 101, "branch": "fix/example", "base": "main" },
  "head": { "sha": "755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7" },
  "upstream": { "sha": "1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d" },
  "method": "rebase",
  "methodReason": "only your commits are on the branch, and no open PR is based on it",
  "conflicts": [ { "path": "src/retry.ts", "resolution": "kept the backoff from the PR and the renamed logger from main" } ],
  "checks": [ { "name": "pnpm test", "result": "passed" } ],
  "pushed": { "branch": "fix/example", "head": "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", "forced": true },
  "notPushedReason": null,
  "worktree": null,
  "handoff": "/path/to/run/HANDOFF-101.md",
  "question": null,
  "error": null
}
```

- `schema`: `"pit-crew/update-result@1"`.
- `command`: `"update-pr"`.
- `status`: `"done"` when the run reached its end: the update was pushed, the branch was already up to date, or the owner, answering a stop, told it to discard the update. `"needsInput"` when it stopped to ask; `"failed"` when it cannot complete, a push still refused after the one format-and-retry included.
- `target`: `{ "repo": "<owner>/<name>", "pr": <number>, "branch": "<the PR's head branch>", "base": "<the primary branch>" }`. Null when the run stopped before resolving it.
- `head`: `{ "sha": "<full SHA>" }`, the PR head the run read, which a rebase's lease names. Null when the run stopped before reading it.
- `upstream`: `{ "sha": "<full SHA>" }`, the primary branch's commit the run updated onto. Null when the run stopped before reading it.
- `method`: `"rebase"` or `"merge"`, as `update-pr.md` chooses it; null when the branch was already up to date, or the run stopped before choosing.
- `methodReason`: the reason for the method in one line: for a merge, the rule that made it one. Null when `method` is.
- `conflicts`: one object per file whose conflict the run resolved, in the order resolved: `{ "path": "<repo-relative path>", "resolution": "<one line on how>" }`. `[]` when there was none, and at a stop to ask, where nothing was resolved.
- `checks`: as in `fix-result@1`. `[]` when no conflict was resolved, since no check is run then.
- `pushed`: `{ "branch": "<branch>", "head": "<full SHA of the new head>", "forced": <true for a rebase, pushed with --force-with-lease; false for a merge> }` when the push landed; otherwise null.
- `notPushedReason`: null when the push landed. Otherwise exactly one of:
  - `"upToDate"`: the head already contained the upstream SHA, and the run finished `"done"`.
  - `"awaitingAnswer"`: the run stopped to ask about a conflict, or because a formatter changed a file outside the files the PR changes against the upstream SHA (everything it did is discarded and nothing is pushed).
  - `"checksFailed"`: a check failed after conflicts were resolved.
  - `"checksNotRun"`: the checks could not run.
  - `"pushFailed"`: the push was refused and is not made again: the format-and-retry could not be made or did not help (a formatter the repository does not define, a failed install, or a hook whose message names no formatting fix), the push is still refused after it, or the refusal is another kind (a moved branch or a denied permission). `status` is `"failed"`, and git's error goes in `error`.
  - A run the owner told to discard the update keeps the reason of the stop it answered. It is null as well when the run failed before deciding the push; `error` says why.
- `worktree`: the throwaway worktree's path, with the home directory written as `~`, when the run left one behind: an update not pushed, or a removal that refused. Otherwise null.
- `handoff`: as in `fix-result@1`.
- `question`, `error`: as in `review-result@1`; `error` also carries git's error for a refused push.

The relevancy check's response, `pit-crew/relevancy-result@1`:

- This schema applies only to `prompts/relevancy/relevancy-pr.md`, which loads this file when its invocation carries the flag. That prompt says what each of the five steps above covers in a relevancy check, and where each is recorded; its step meanings replace the single-review ones above, so a relevancy check records `review` for reading the PR's body and the evidence and judging, `consolidate` for writing the fix prompt, or once as `skipped` with the note `no updates needed` (or `irrelevant` for an `irrelevant` verdict), `writeReport` always as `skipped` with the note `no report file` (it writes no report file), and `post` always as `skipped` with the note `read-only: nothing to post` (it makes no GitHub write).
- `relevancy-pr`'s instructions to stop and say so are failures under "Failing" below. It has no stop to ask of its own: a `"needsInput"` result comes only from a stop to ask that this file itself names.
- `result.json` is written as the run's last act, under the rules above. Every field is always present, with null where it does not apply:

```json
{
  "schema": "pit-crew/relevancy-result@1",
  "command": "relevancy-pr",
  "status": "done",
  "target": { "repo": "owner/name", "pr": 101, "base": "main" },
  "head": { "sha": "755b78b2c4e1f0a9d3b6e8c7a5f4d2e1b0c9a8f7" },
  "upstream": { "sha": "1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d" },
  "verdict": "relevant",
  "reason": "The retry loop this PR fixes still never backs off on main, but #120 renamed the logger it calls.",
  "needsUpdates": true,
  "fixPrompt": "1. In src/retry.ts, call createLogger instead of makeLogger, which #120 renamed on main.\n2. In test/retry.test.ts, update the logger stub to createLogger to match.",
  "question": null,
  "error": null
}
```

- `schema`: `"pit-crew/relevancy-result@1"`.
- `command`: `"relevancy-pr"`.
- `status`: `"done"` when the run reached its verdict; `"failed"` when it cannot complete, at any instruction to stop and say so included, with `error`; `"needsInput"` when it stopped to ask under "Stopping to ask" below, with `question`. A `"done"` result always carries a `verdict`, a `reason`, and `needsUpdates`. It carries its `target`, `head`, and `upstream` too: a verdict is about that PR at that head, judged against that base commit.
- `target`: `{ "repo": "<owner>/<name>", "pr": <number>, "base": "<the PR's base branch>" }`, the PR and its base branch. Null when the run stopped before resolving it.
- `head`: `{ "sha": "<full SHA>" }`, the full 40-character SHA of the PR head the run read. Null when the run stopped before reading it.
- `upstream`: `{ "sha": "<full SHA>" }`, the full 40-character SHA of the base branch's commit the run judged against. Null when the run stopped before reading it.
- `verdict`: `"relevant"` or `"irrelevant"`, as `relevancy-pr.md` judges it against the problem or feature the PR's body states. Null when the run stopped before judging.
- `reason`: one concise sentence, at most 500 characters, plain text with no line breaks or other control characters; for `"irrelevant"` it names why. It never names a model, provider, or agent. Null exactly when `verdict` is.
- `needsUpdates`: `true` or `false`, whether the PR's own changes need editing because of what landed on the base branch since its merge base; being behind the base branch alone is `false`. Always `false` for `"irrelevant"`. Null exactly when `verdict` is.
- `fixPrompt`: the fix prompt, as `relevancy-pr.md` writes it (plain text, at most 2,000 characters, line breaks and tabs allowed and no other control characters), when `needsUpdates` is `true`; null otherwise. A run that fails or stops after judging and before writing it leaves it null.
- `question`, `error`: as in `review-result@1`.

Stopping to ask:

- **Wherever the calling prompt, or `tandem.md`, says to stop and ask, a run with the flag stops there too.** That includes a closed or merged PR under `review-pr.md`; a missing stack identity with more than one stack open; whether to fix, and at which model or effort; the one-attempt bound when the re-review after a fix finds anything; a tandem secondary that failed, or a draft that fails its checks; an unreachable pinned SHA; a prior invocation that cannot be repeated as written; and `review-stack`'s closing offer to post, which waits for an explicit yes.
- At such a point, ask in chat exactly as the calling prompt says, append no further events, and write `result.json` with `"status": "needsInput"` and the question in `question`. Fill every other field with what the run has reached: a report already written keeps its `verdict`, `findings`, `fixAttempts`, and `report`. Then stop.
- `fix-pr` and `update-pr` write their handoff document immediately before that `result.json`, once the PR's head has been read, as their "Handoff document" section says, and name it in `handoff`.
- **Write a question that offers choices so it can be read and answered by letter.** Name each choice with a capital letter in brackets, in order from (A), and mark the one you would recommend inside its brackets: `(A, recommended) keep it; (B) raise it; or (C) leave it unfixed?`. Mark one for each decision, or none when nothing favors one. When there are several decisions, begin each with its own label and colon (`Finding 1:` for a finding, `Decision 1:` otherwise) and letter its choices from (A) again. Put each label and each choice on its own line. This is the form of the question in chat and in `question` alike, wherever the calling prompt words its choices another way. It changes no choice on offer, and marking one does not choose it.
- **Never answer your own question and never pick a default.** Do not choose the option listed first or the one you would recommend, and do not read silence, a missing user, or a program watching as consent. The flag means a program is watching, not that nobody will answer: the answer comes from the user, in this session or in a new run.
- **`review-stack`'s offer to post**: the `post` step was started when you began deciding the post, as that prompt marks, and it stays started. Ask, naming the form as that prompt requires, and write `result.json` as `"needsInput"`, with `posted` null, `notPostedReason` `"awaitingAnswer"`, and the offer, form included, in `question`. If the user answers in the same session, append `post` `done` with the form, or `skipped` with the note `declined`, and write `result.json` again. When the user says yes and the head, re-read before the post, has moved off the tip reviewed, append `post` `skipped` with the note `the head moved since the review: nothing is posted` and write `result.json` again as `"done"`, with `notPostedReason` `"headMoved"`. Where that prompt does not offer at all, append `post` `skipped` with the reason and finish as `"done"`: for an approve verdict on your own top PR, with `notPostedReason` `"ownPr"`.
- A prompt's instruction to stop and say so, with no question, is not a stop to ask. It is a failure.

Failing:

- A run that cannot complete has failed: the calling prompt says to stop and say so (a repository with no clone here, a branch with no PR, a branch that is not Dependabot's or a Dependabot PR that is closed or merged, a stack whose layers are not ancestors of its tip), a command it depends on fails in a way the prompt gives no rule for, or the report file cannot be written. A failed post is not a failure of the run; the calling prompt's rule for it applies, and `notPostedReason` is `"ghFailed"`.
- Say so in chat as the calling prompt directs, append no further events, and write `result.json` with `"status": "failed"` and what failed in `error`, every other field filled as far as the run reached. `fix-pr` and `update-pr` write their handoff document first, as at a stop to ask, when the run got as far as reading the PR's head.
- **A missing credential is named, not pasted.** When a step fails because the credentials for the clone's remote are not available — a `git fetch`, a `git worktree add`, or a push refused with `Permission denied (publickey)` or `could not read Username` — `error` names the credential that is missing and how to supply it, and no key material, a token, or a passphrase goes anywhere in `result.json` or `events.jsonl`. Say whether the remote is SSH or HTTPS, whether `SSH_AUTH_SOCK` was set in this run's environment, and what to do about it: sign `gh` in as the account that can read the repository, so the credential helper this run inherits answers, or give the clone a remote the run can read. Then quote git's own line as the trailing detail, with any credential removed from it first: no token, no password, no private host path, and no userinfo in a URL.
- **A refused host key is not a missing credential.** `Host key verification failed` means the run does not trust the server it reached, which is a different failure from an identity the remote rejected: say that the host key could not be verified and which host it was, name it as its own failure, and do not tell the user to supply a credential for it. Never accept a host key on the run's behalf, and never write the key into `known_hosts`.
- If `result.json` itself cannot be written, say so in chat. The caller treats a run with no valid `result.json` as failed.

What the flag never changes:

- The single permitted GitHub write per review, and the sweep's list of things it must never do.
- Writing the report to disk before posting it: only then, never before it and never concurrently with it.
- The one-attempt bound on fix mode, and the `Fix attempts:` line that carries it.
- `review-pr` fixing only the viewer's own PR, confirmed by matching `gh api user` against the PR author login, never inferred from a checked-out branch.
- `review-stack` never fixing, on any stack, under any authorship.
- `fix-pr` acting only on the viewer's own PR, confirmed the same way; its push and its correction of the PR's description as its only GitHub writes (with `--new-pr`, its push and the one draft PR); its one fix attempt, which a gate repair does not count toward; and its report written before the push.
- `fix-ci` acting only on the viewer's own PR, confirmed the same way; its push as its only GitHub write, with no check ever re-run; its never editing a tooling file; its one fix attempt, which a gate repair does not count toward; and its report written before the push.
- `update-pr` acting only on the viewer's own PR, confirmed the same way; its push of the PR's branch as its only GitHub write, a rebase only with `--force-with-lease` on the head it read; and its never rewriting a commit of the primary branch.
- `relevancy-pr` acting only on the viewer's own PR, confirmed the same way; and its making no GitHub write and no change to any file, branch, or worktree, with `git fetch origin` its only write.
- Where the report goes, what it says, and when it is written. The JSON describes the run; it never replaces the report or the chat response.
- The no-attribution rules, which apply to both files exactly as to the report: no model, provider, or agent names anywhere in them, and escalation is reported by its trigger, never by which model ran.
