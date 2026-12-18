---
description: "Review one GitHub PR against its real base branch and post the report as an approval, a request-changes review, or a comment, depending on the findings. Add --tandem to launch a second reviewer and post one consolidated report (--tandem=<id> picks it, --tandem=manual means you start it yourself), or --tandem-secondary to be that second reviewer. Add --no-post to write the report without posting anything or entering fix mode, --check-comments to start by checking the PR's most recent comments against the branch and report what is not addressed, and --emit-json=<run-dir> to also write machine-readable progress and results to that directory. Add --extra-instructions beside --emit-json to also apply the text in that directory's extra-instructions.txt."
argument-hint: "[PR number | branch | PR URL] [--tandem[=<id>,... | =manual] | --tandem-secondary[@sha]] [--reviewer=<dir>@<sha> | --consolidate=<run-dir> | --post-checked=<run-dir>] [--no-post] [--check-comments] [--extra-instructions] [--emit-json=<run-dir>]"
---

Follow the instructions in `{{HOME}}/agents/prompts/review/review-pr.md` in full. You are
running as Claude Code — also read and apply `{{HOME}}/agents/prompts/review/claude-code-notes.md`.

TARGET: $ARGUMENTS

Treat that as the PR to review, per the prompt's Target section: a PR number, a branch
name, or a PR URL. If it is empty, review the currently checked-out branch, which is the
prompt's default and needs no worktree.

A `--tandem[=<id>,...]`, `--tandem=manual`, or `--tandem-secondary[@<sha>]` flag in the arguments is not part of the target: follow the prompt's Tandem mode section, remove the flag, and resolve the rest.

A `--no-post`, `--check-comments`, or `--emit-json=<run-dir>` flag in the arguments is not part of the target either: follow the prompt's No-post mode, Comments check, or Machine-readable output section, remove the flag, and resolve the rest.

An `--extra-instructions` flag in the arguments is not part of the target either: follow the prompt's Extra instructions section, remove the flag, and resolve the rest.

A `--reviewer=<dir>@<sha>`, `--consolidate=<run-dir>`, or `--post-checked=<run-dir>` flag in the arguments is not part of the target either: follow the prompt's Conductor modes section, remove the flag, and resolve the rest.
