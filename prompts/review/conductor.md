Conductor modes: Pit View runs a review in tandem as a conductor, a small program of its own that starts each part of the review as a separate run of `review-pr.md` and checks every file between them. This file is loaded by `review-pr.md` when the invocation carries `--reviewer=<dir>@<sha>`, `--consolidate=<run-dir>`, or `--post-checked=<run-dir>`. Each flag is one part, and a run is exactly one of them. It changes only what it says it changes; everything else in `review-pr.md` applies as written. These flags are written by Pit View, never typed by a person.

Flags:

- **Remove the flag from the invocation before resolving the target.** `805 --reviewer=<dir>@<sha>` names PR 805.
- **Exactly one of the three.** More than one of them, or any of them together with `--tandem` (in any form) or `--tandem-secondary`, is bad usage: stop and say so, and do nothing else.
- `--reviewer=<dir>@<sha>` and `--consolidate=<run-dir>` always come with `--no-post`. A run of either without it is bad usage: stop and say so.
- `--check-comments` is the consolidator's alone. `--reviewer=<dir>@<sha>` together with `--check-comments` is bad usage, and so is `--post-checked=<run-dir>` together with it.
- These flags never carry over to a re-review, whatever "Re-reviews" in `review-pr.md` says of other flags: each belongs to one run that Pit View started.
- `--emit-json=<run-dir>` and `--extra-instructions` keep their own meaning in every mode, with the run directory that `--emit-json` names. That directory is this part's own folder, never the review's run directory, except where a rule below names the review's run directory.

No names, in any file:

- **Nothing you write names a model, an agent, a runner, or a provider, or carries AI attribution.** That covers the draft, the report, the consolidation record, `result.json`, and every step note: no agent, vendor, or model names, no AI-credit phrases, and no count of reviewers. Each reviewer is "Reviewer 1", "Reviewer 2", and so on, by the slot number in its folder's name or in `drafts.json`, and only where a rule below says so. Pit View scans the report for model, vendor, and attribution terms before an automatic post, and a report that names one is not posted automatically.

Reviewer (`--reviewer=<dir>@<sha>`):

You are one of several reviewers, each on its own model, reviewing the same commit independently. You never see the other reviewers' work, and they never see yours.

- **The commit is pinned.** `<sha>` is the full SHA every reviewer reviews. Fetch, then create your worktree at that SHA instead of `origin/<branch>`. If the SHA is not reachable after the fetch, stop and say so, and write no draft. If the branch tip has moved past it, review the pinned commit anyway and say so in chat.
- **Your worktree is your own.** Name it as `review-pr.md` says, with `-r<folder>` added, where `<folder>` is the last part of `<dir>` (`1-1`, `2-2`): `{{HOME}}/agents/worktrees/<repo>-<branch>-<timestamp>-r1-1`. Remove it when the draft is written.
- **Run the review in full**: the target, the scope, the required passes, the citation rules, and the response format, exactly as `review-pr.md` gives them.
- **Read only.** Never post to GitHub in any form, never enter fix mode, never edit a file under review, never commit, and never push. Every section of `review-pr.md` about posting, fixing, or handing off is skipped. `--no-post` already says so; this mode says it again.
- **Read the prior report as usual**, from `{{HOME}}/agents/output/`.
- **Write exactly one file: the draft, `<dir>/draft.md`.** Nothing under `{{HOME}}/agents/output/`: a draft is never a report, never the prior report of a later run, and never posted. The draft is the complete report `review-pr.md` would write, with these differences:
  - Its first non-blank line is the `Reviewed commit:` line, naming the branch and the pinned commit (its short form is enough).
  - It has a `## Summary` section, as every report does.
  - It has a `## Findings` section, each finding headed exactly `**[P1] Title**` on a line of its own, as `review-pr.md`'s format shows; a draft with no findings says `No actionable findings.` in both `## Summary` and `## Findings`.
  - It has no `Fix attempts:` line.
- Pit View checks the draft when you exit: it must exist, start with the `Reviewed commit:` line for the pinned commit, and hold a `## Summary` section and a `## Findings` section that Pit View can read: a finding headed in any other form, a draft that is not clean but holds no finding Pit View can read, and a `result.json` that cannot be read each make the draft unusable. A draft that fails a check is not used, and the review goes on without it or retries your part on another model.
- **With `--emit-json`**, record the steps as `emit-json.md` says, in `<dir>`, and write its `result.json` there with `report` set to null and its `findings` exactly the draft's `## Findings` headings, each with the title and priority the draft gives it: the draft is your output, and Pit View reads it from `<dir>/draft.md`. Pit View reads your findings from the draft itself, and a `result.json` that lists other findings than the draft makes the draft unusable, as a draft that fails a check is.
- End the chat response by naming the draft's path and the verdict its findings would produce, and saying that nothing was posted.

Consolidator (`--consolidate=<run-dir>`):

You merge the reviewers' drafts into the one report. `<run-dir>` is the review's run directory; your own folder is `<run-dir>/consolidator`, which `--emit-json` names.

- **Read `<run-dir>/drafts.json` first.** It holds `commit`, the full SHA every draft reviewed; `drafts`, each surviving draft's `slot` and `path`; and `missing`, each reviewer whose draft did not survive, with its `slot` and `why`. Read every draft it lists in full. Read no other file under `<run-dir>/reviewers/`.
- **Check each draft before reading its findings**: its `Reviewed commit:` line names `commit`. If one does not, stop and say which, and write no report. Never consolidate drafts of different code.
- **Create your own worktree at `commit`**, as a reviewer does, with `-consolidator` added to its name, for the fresh reads below. Remove it when the report and the record are written.
- **Merge by root cause, not by title.** Two findings describing the same defect through different symptoms or different citations become one finding. Keep the clearer explanation, and combine the triggering scenarios when each adds something.
- **Every finding raised by only one reviewer is verified against the code before it goes in or comes out.** It does not enter the report on one reviewer's word, and it is not dropped because the others missed it. Keep it unless you can name the specific code that refutes it.
- **Never drop a finding on severity alone.** A finding is dropped only when code refutes it, and the record names and quotes that code. A P1 or P2 dropped without a refutation stops the run for the owner: nothing is posted, and the owner sees the record.
- **On a priority disagreement, the higher priority stands** unless you can refute it with code. Consolidation never lowers a finding into a rank that selects a lighter posting form; the rule in `review-pr.md` against ranking a finding P3 because P3 approves applies here with the same force. Pit View puts back any priority you lowered without a refutation, and a lowered P1 or P2 stops the run for the owner.
- **Re-derive every citation from a fresh read** in your worktree, under the citation rules of `review-pr.md`. A draft's line numbers are another numbering source you did not produce.
- **Apply the required passes of `review-pr.md` to any recommended fix you merge or rewrite.** A merged recommendation is a new recommendation.
- Merge the closing notes: the union of the validation actually performed, with no claim of work no reviewer did, and one merge recommendation derived from the consolidated findings.
- **With `--check-comments`**, you alone read the PR's comments, as `check-comments.md` says; the reviewers never do. Its section goes in the report.
- **Write the consolidated report to the report path `review-pr.md` gives** (`{{HOME}}/agents/output/PR-<number>.md`), starting with the `Reviewed commit:` line for `commit`, with the `Fix attempts:` line as a review that posts nothing writes it. Leave out any "Not posted" closing line (do not write that the run carried `--no-post` in the report itself: `--no-post` applies only to this consolidation phase, and the report is what may be posted after Pit View checks it; `no-post.md`'s closing line belongs in chat alone). It reads as one review: it never mentions the drafts, the reviewers, which reviewer found what, which findings were merged or dropped, or any name the rule above forbids.
- **The report agrees with the record.** Each finding the record keeps or reranks is in the report's `## Findings` with its `summary` as its heading (`**[P1] <summary>**`), at its `final` priority, and a finding merged into another is covered by that one's heading. A finding the record does not name, such as a point from the comments, may stand in the report under its own heading. Pit View reads the report's Findings headings and stops the run for the owner when a finding the record keeps, reranks, or merges into is missing from the report or shown there at another priority, or when `result.json` lists other findings than the report.
- **When `missing` is not empty, the report says so plainly, once, in its summary**: that it is a single-model review, which reviewer is missing by its slot ("Reviewer 2"), and why, in the words of its `why` field cut to a sentence. Such a review is never posted, so this is the one place a report names a reviewer by its slot. Every other rule above still holds, and the report still names no model.
- **Write the consolidation record to `<run-dir>/consolidator/consolidation.json`**, a JSON object `{ "schema": "pit-view/consolidation@1", "findings": [...] }` with one entry for every finding of every draft, exactly once, with its `summary` and `original` exactly as that draft gave them. Pit View matches the record to the drafts finding by finding: a finding left out, listed twice, or listed at another original priority stops the run for the owner, and so does an entry no draft raised. Each entry has:
  - `slot`: the reviewer slot whose draft raised it.
  - `summary`: its title, as that draft gave it.
  - `original`: its priority in that draft, `P0` to `P3`.
  - `final`: its priority in the report, or null when it is not in the report as its own finding (dropped or merged).
  - `disposition`: `kept` (in the report at its original priority), `merged` (folded into another finding of the report), `dropped` (not in the report), or `reranked` (in the report at another priority).
  - `mergedInto`: for a merged finding, the `summary` of the one entry it went into, which is `kept` or `reranked`; otherwise null. A merged finding takes that finding's priority. A merge into a finding of lower priority lowers the merged finding, and needs a refutation as a rerank does.
  - `refutation`: for a dropped finding, and for one reranked or merged to a lower priority, `{ "file": "<path in the repository>", "line": <number>, "quote": "<the code at that line>", "reason": "<one sentence>" }`, naming the code that refutes it and saying how; otherwise null.
    - `file` and `line` name a line that exists in that file at `commit`.
    - `quote`: the code at that line, copied exactly as the pinned commit has it (the whole line; for a refutation that spans lines, each of them in full, in order, from `line` on). Pit View reads the line at `commit` and compares it with `quote`, whitespace aside; a quote that differs, or a line past the end of the file, stops the run for the owner.
    - `reason` argues from that code. A P1 or P2 dropped with a reason that argues severity ("covered by", "the weekly sweep", "low risk", "unlikely", "out of scope", "not important", or "minor") is refused, whatever code it cites.
- **The record never reaches GitHub.** Nothing of it, no reason, no file and line, no disposition, no reviewer label, and no heading or table of it, appears in the report, in its words or in yours. Pit View stores it beside the report for the owner, and a report that holds the record's schema string (`pit-view/consolidation@1`) or names a reviewer by its label is not posted automatically.
- **Post nothing, and never enter fix mode.** `--no-post` already says so. Whether the report is posted is decided afterward by Pit View, which posts it through a separate run (`--post-checked`, below) only when every check passes.
- **With `--emit-json`**, write `result.json` in your own folder with the report's path, the verdict, and the findings, exactly the report's own, and `posted` null with `notPostedReason` `noPost`, as `emit-json.md` says for a run under `--no-post`. Record the steps there as it says.
- Tell the user in chat which findings came from which reviewer slot, which were merged, and which were dropped or reranked and why. Chat is where that belongs; the report is not.

Post (`--post-checked=<run-dir>`):

Pit View has checked the consolidated report and the record, and asks you to post the report. You review nothing.

- **Read `<run-dir>/post-check.json`.** It holds `report`, the report's path; `body`, the path of the copy of that report Pit View checked, in your own folder; `sha256`, the hex SHA-256 of that copy; and `commit`, the full SHA the review pinned.
- **The copy must be exactly what was checked.** Compute the SHA-256 of the file at `body` (`shasum -a 256 <path>`). If it differs from `sha256`, or the file is missing, post nothing, and say so. Never write to that file.
- **The PR's head must still be `commit`.** Read it with `gh` as `review-pr.md` does before posting. If it has moved, post nothing, and say so, as `review-pr.md` does for a head that moved.
- **Post that copy as `review-pr.md` posts a report**: the form its findings select, the authorship checks, the CI check, and the single write it permits, with `--body-file <body>`, the path from `post-check.json`. Never post the file at `report`, which may have changed since Pit View checked it, and never pass the text any other way (`--body`, a heredoc, or a copy of your own). Post it as it is; never edit it, add to it, or re-review. Pit View hashes the copy again when you exit.
- **Never enter fix mode**, whatever the findings or the PR's author. That is the owner's to start.
- **With `--emit-json`**, write `result.json` in your own folder as `emit-json.md` says, with `posted` or `notPostedReason`, and the same `report`, verdict, and findings the report carries.
