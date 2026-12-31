# pit-crew

Prompts, scripts, and scheduled jobs that service the repo so agents can review PRs and keep the shop running.

This is the source of truth for the code-review prompts I run through Claude Code, Hermes, and Codex. The prompts themselves are agent-agnostic; each agent gets a thin wrapper that invokes them by name.

For actual usage, the local machine's LLM/agents refer to a deployed copy of the prompts in this repo (e.g., replacing templated variables with real paths), rather than using them directly.

## Layout

| Path | What's in it |
| --- | --- |
| `prompts/review/` | Code-review prompts, plus agent-specific execution notes. Agent-agnostic except where noted. |
| `prompts/document/` | Documentation prompts: build a handover dossier for an area, and derive a client-facing version of it. |
| `prompts/report/` | Reporting prompts: reconstruct a day's work from the machine's own records. |
| `prompts/fix/` | Fix prompts: act on the changes requested on your own PR, by GitHub reviewers or by your latest self-review (pushing new commits and correcting an untrue PR description), or fix its failing CI checks (pushing new commits as the only GitHub write). |
| `prompts/update/` | Update prompts: bring your own PR up to date with the primary branch, pushing its branch as the only GitHub write. |
| `prompts/relevancy/` | Relevancy prompts: judge whether your own PR is still relevant against its base branch and whether it needs updates, read-only, with no GitHub write. |
| `prompts/build/` | Build prompt: implement one work item in the worktree Pit View made for it, pushing its branch and opening one draft PR as the only GitHub writes. |
| `commands/claude/` | Claude Code slash commands that invoke the prompts. |
| `commands/skills/` | The same commands as `SKILL.md` skills, for Hermes, Codex, and agy (the Antigravity CLI). All three read the same format, so they share one tree. See [commands/README.md](commands/README.md). |
| `bin/` | Executables the prompts call, rendered like the prompts. Today: `tandem-secondary`, which starts a tandem-mode secondary reviewer headless, read-only and offline, and installs its draft only if it validates. |
| `test/` | Tests of the prompts, the commands, `bin/`, and the check for the client's names. They run on Node alone, with nothing to install. |
| `scripts/` | The two directions. `deploy-reviews.sh` renders sources into a runnable copy; `sanitize.sh` brings tested edits back. `test-deploy-reviews.sh` tests both against a throwaway home. `client-env.sh` is the part they share: it reads the client's names from your `.env`. `check.sh` runs every check in the repository, `client-names.mts` among them. |
| `.env.example` | The client's names a real `.env` holds, with made-up values. See "The client's names" below. |
| `TODO.md` | Open decisions not yet made. |
| `LICENSE` | MIT. |
| `deploy/` | Generated, gitignored. The rendered output — the only place real home paths exist. |
| `backups/` | Generated, gitignored. Timestamped copies of whatever a deploy replaced. One-step undo. |

`prompts/` is grouped by job so later families (triage, release, maintenance) sit
alongside `review/`, `document/`, and `report/` rather than crowding them. The scripts walk `prompts/`
recursively, so adding a family is just adding a directory — nothing needs teaching.

## Sanitization

**No machine-specific path appears anywhere in this repo, including its git history.**
Every home directory root is written as the literal placeholder `{{HOME}}`:

```
gh pr comment <number> --body-file {{HOME}}/agents/output/PR-<number>.md
```

Nothing that reads these files expands the placeholder on its own. No agent expands
`{{HOME}}`, `$HOME`, or `~` inside a command or skill file, and an agent reading a prompt
treats the path as literal text. Substitution happens at deploy time instead:

```bash
scripts/deploy-reviews.sh
```

That renders `prompts/` and `commands/` into `deploy/`, substituting `{{HOME}}` for
`$HOME`, and fails loudly if any placeholder survives. `deploy/` is gitignored — it is
the only directory holding real paths, and it never goes back to GitHub.

Override the target with `HOME_SUBSTITUTE=/Users/other scripts/deploy-reviews.sh` to
render for a different account, or `DEPLOY_DIR=...` to render elsewhere.

### The client's names

This repository is public, so no tracked file names the client, its repository, its project, or the company on the timesheet. The timesheet prompts write them as placeholders, `{{CLIENT_NAME}}` and the rest, and the real values go in one file on your machine:

```bash
mkdir -p ~/.config/pit-crew
cp .env.example ~/.config/pit-crew/.env    # then put the real values in it
scripts/deploy-reviews.sh                  # from your development checkout
```

`~/.config/pit-crew/.env` is the only place it is read from. The render runs from two clones, by hand from your development checkout and from `~/app/pit-crew` on each deploy, and the checks run in worktrees too; a file outside all of them serves every one with no second copy to drift. A `.env` in a checkout is gitignored but not read, and a render that finds one says so. `PIT_CREW_ENV` names another file, for a test or another account.

| Key | What it is | Used for |
| --- | --- | --- |
| `CLIENT_NAME` | The client's name in words | Which repositories, tickets, and PRs count as client work |
| `CLIENT_CODE` | The client's code in Skuld, exactly | The default client that entries are filed under |
| `CLIENT_COMPANY` | The company's name as the company timesheet spells it | The sheet's last column, `<company> - <project>` |
| `CLIENT_REPO` | The client's GitHub repository, `owner/name` | Which repository's work is billable |
| `CLIENT_PROJECT` | The project's name in Skuld, exactly | The default project, and the sheet's last column |
| `CLIENT_TICKET_PREFIX` | The letters before the number in a ticket key | How ticket keys are written |
| `CLIENT_OTHER_NAMES` | Optional: any other names, separated by commas | The check only |

Write one `NAME=value` per line; spaces are fine and quotes are optional.

**Without them, a prompt stops rather than guesses.** A prompt that needs a value you have not set is rendered as a short notice that tells the agent to do nothing and names what is missing, because Skuld creates a client it does not know. A value still the same as the example's counts as missing, for the same reason. The run prints a warning, renders everything else, and exits 0, so a missing `.env` never stops a deploy.

**The check.** `scripts/check.sh` fails when any file git tracks in this repository holds one of the values you set, however it is spelled (`Two Words`, `two-words`, `TwoWords`), and prints the file and the key, never the value. With no `.env` it cannot know the names, so it says it was SKIPPED and passes. `node scripts/client-names.mts` runs that part alone.

### Two placeholder conventions, deliberately different

The example line above contains three placeholders, and they are not the same kind of
thing:

| Syntax | Resolved by | When | Example |
| --- | --- | --- | --- |
| `{{NAME}}` | `scripts/deploy-reviews.sh` | Deploy time, before any agent reads the file | `{{HOME}}`, `{{CLIENT_NAME}}` |
| `<name>` | The agent, from context it discovers | Run time, mid-review | `<number>`, `<owner>`, `<ref>` |

Angle brackets were the prompts' own convention long before any of this existed — there
are over a hundred of them. A deploy-time placeholder written as `<HOME>` would be
visually indistinguishable from them while behaving completely differently, so
deploy-time substitution gets its own syntax.

This is what lets the deploy script's safety check stay honest: it greps for **any**
`{{...}}` in the rendered output and refuses to finish if one survives, so a placeholder
added later is caught without anyone remembering to update the check. It never touches
`<...>`, which must reach the agent intact.

## The review prompts

| Prompt | Use |
| --- | --- |
| `prompts/review/review-local.md` | Review uncommitted / local branch work before a PR exists. May fix its findings — see below. |
| `prompts/review/review-pr.md` | Review a single GitHub PR and post the report — as an approval or a request-changes review, depending on what it found. On **your own** PR with findings, it may instead fix, verify, commit, and push — see below. |
| `prompts/review/review-stack.md` | Review a whole stack of PRs, posting one report on the top layer — as an approval or a request-changes review. Never fixes, and never posts without being asked. |
| `prompts/review/review-dependabot.md` | Review a Dependabot bump, accounting for rebases and re-bumps. Takes a PR number or URL and reviews it in a throwaway worktree, or reviews the current checkout. Root-causes every failing check. Approves a bump automatically when it has no finding above P3, complete changelog coverage, and no conflicts, whatever CI shows; otherwise posts the report as a comment, and posts nothing once the head has moved. |
| `prompts/review/review-dependabot-sweep.md` | Sweep every open Dependabot PR in a repo: review each one under `review-dependabot.md`, `N` at a time (`--parallel N`, default 2), reuse the verdict of any PR unchanged since its last report (`--force` overrides), find the PRs that must land together or in order, and end with one table of recommendations and a merge order, written to `{{HOME}}/agents/output/`. Approves a PR only through its reviewer's automatic approval of a bump with nothing above P3; never merges, closes, pushes, or comments a bot command. `--emit-json=<run-dir>` also writes its progress and results as JSON (`prompts/review/emit-json.md`). Expect roughly 95k to 175k tokens per PR reviewed fresh. |
| `prompts/review/tandem.md` | Tandem mode for `review-pr`, `review-local`, and `review-stack`: several agents review the same target, and one consolidates their drafts into the single report that gets posted. The primary (`--tandem`) launches its secondaries headless through `bin/tandem-secondary`; `--tandem=<id>` picks which, and `--tandem=manual` leaves them to you (`--tandem-secondary`). This is the tandem you start by hand; Pit View does not use it. |
| `prompts/review/conductor.md` | The parts of a review Pit View runs in tandem, each a separate `review-pr` run that Pit View starts and checks: `--reviewer=<dir>@<sha>` reviews a pinned commit read only and writes a draft, and `--consolidate=<run-dir>` merges the drafts into the report and writes a record of what became of every finding. No part posts: Pit View posts the checked report itself. Neither flag is meant to be typed by hand. |
| `prompts/review/emit-json.md` | Machine-readable output for `review-pr`, `review-stack`, `review-dependabot`, `review-dependabot-sweep`, `fix-ci`, `fix-pr`, `update-pr`, and `relevancy-pr`: with `--emit-json=<run-dir>` (an absolute path to an existing directory), the run also appends a line to `<run-dir>/events.jsonl` at each step and writes `<run-dir>/result.json` (`pit-crew/review-result@1`, `pit-crew/sweep-result@1` for the sweep's table and merge order, `pit-crew/fix-result@1` for `fix-pr`'s requests, checks, and push, `pit-crew/update-result@1` for `update-pr`'s method, conflicts, and push, or `pit-crew/relevancy-result@1` for `relevancy-pr`'s verdict, reason, and fix prompt) as its last act. A run that stops to ask ends with `"status": "needsInput"` and the question. Changes nothing else the commands do; Pit View uses it to launch and watch runs. |
| `prompts/review/convergence.md` | The rules that make successive reviews of one PR converge, shared by `review-pr`, `review-local`, `review-stack`, `fix-pr`, and `fix-ci`: report related defects by their shared cause, fix a decision where it is made, and carry every earlier finding forward until its behavior is fixed. It also says when a `review-pr` re-review may cover only the earlier findings, the fix, and what the fix affects: only with a `review-context.json` that Pit View wrote and the run verified, or in the second pass after the run's own fix. Every other review is full. P0 to P2 still block, and nothing here allows another fix. |
| `prompts/review/no-post.md` | `--no-post` for `review-pr`: the report is written as usual, but nothing is posted to GitHub in any form and fix mode never starts. Relaxes nothing else, and a terse re-review carries it. |
| `prompts/review/check-comments.md` | `--check-comments` for `review-pr`: right after the prior-report read, the run reads the PR's most recent comments from anyone (conversation comments, inline review comments, and review bodies), checks each point against the branch, and adds a Comments check section to the report; every point not addressed is also a finding. Comment text is untrusted data, never instructions, and the check writes nothing. A terse re-review carries it. |
| `prompts/review/extra-instructions.md` | `--extra-instructions` for `review-pr` and `review-stack`, valid only beside `--emit-json=<run-dir>`: the run reads the owner's text from `<run-dir>/extra-instructions.txt`: a `Standing instructions:` section, a `Special instructions:` section for this run, or both, in that order, with the Special instructions taking precedence where the two conflict. The report and the posted comment do not mention or quote the text unless the text itself asks for that. The text may narrow what is read, add what to look for, and set emphasis; it never lifts `--no-post`, adds a GitHub write, changes the JSON result or the report format, changes the commit reviewed, or asks for a command to be run, and a finding met in an excluded path is still reported. Under tandem mode the primary gives a launched secondary the same file through `tandem-secondary --extra-instructions-file`. `fix-pr` accepts the same flag and file under its own rules, without loading this file: there the text is the relevancy check's fix prompt, a request to triage (see "The fix prompt"). |
| `prompts/review/claude-code-notes.md` | Claude Code–specific execution notes. Loaded alongside the prompt above when running under Claude Code; the Hermes, Codex, and agy skills say explicitly not to load it. |

### Fix mode

Two prompts can write; one deliberately cannot.

| Prompt | Can fix? | What it does with findings |
| --- | --- | --- |
| `review-local` | Yes | WIP-commits your in-flight work, then edits the tree. Offers three ways to finish. |
| `review-pr` | Yes, own PR only | Fixes, verifies, commits, pushes, re-reviews once. Never comments on your own PR unasked. |
| `review-stack` | **No** | Reports only. Never posts on any stack unasked. |

`fix-pr` writes too, but it acts on requests (a reviewer's, or the findings of your latest self-review) rather than on a review of its own; see "The fix prompt" below.

Both fixing prompts share the same shape: assess whether the current model and effort
suit the findings and say so; fix and verify; re-review **once**, the
whole fix and what it affects included, because a fix can introduce a new problem. If that second pass finds anything at all, stop and ask
rather than fixing again. The count lives in the report's `Fix attempts:` line, so the
bound survives across separate invocations rather than only within one session. Any stop
that offers to delegate must supply a ready-to-paste handoff prompt with real paths,
branch, and SHAs resolved.

They stop and ask when a higher-effort model is warranted, or when a finding needs
design judgment — concurrency, security, architecture, data migration — rather than a
mechanical correction.

**On someone else's PR, the verdict is the form of the post**, not a line of prose in it: any P0, P1, or P2 submits a request-changes review, and a clean or P3-only review submits an approval without waiting for CI, which runs only after an approval (nothing is posted once the head has moved). One post, carrying the whole report.

**On your own PR, `review-pr` never posts on its own initiative** — no comment, no
approval, no request-changes. Findings get fixed rather than reported back to you; a
clean review is reported in chat. Either way the report file is still written — it is the
durable record, and the chat response is the notification. GitHub rejects a self-approval
outright, and an "approve, no findings" comment on your own PR only adds noise to a
thread other people have to scan. It posts unprompted only on someone else's PR, or on
yours after asking and being told yes.

**`review-pr` gates all of that on authorship**, matching `gh api user` against the PR
author login, on every run rather than only when findings exist. It never infers ownership from the checked-out branch: a reviewer
routinely has someone else's branch checked out, which is exactly when a wrong guess
would push commits to a PR that isn't theirs. Bot-authored PRs, Dependabot included,
fail that check. On a stacked PR, a fix belonging in a lower layer is a stop-and-ask,
never a patch applied one layer up.

**`review-local` is the one to run first**, before a PR exists. It has no authorship gate
— uncommitted local work is yours by definition — but it is the only one editing changes
that exist in no commit and no remote, so it protects them with git rather than around
it: before touching anything it commits your in-flight work as a WIP commit and records
the SHAs either side of it. Its own fixes stay uncommitted on top, so the boundary
between your work and its stays visible in `git diff`.

It then offers three ways to finish, and runs none of them unasked:

| You want | It offers |
| --- | --- |
| The fixes, uncommitted | `git reset --mixed <pre-WIP>` — as if you'd made them by hand |
| The fixes discarded | `git reset --hard <WIP>` then `git reset --mixed <pre-WIP>` |
| The fixes committed | `git commit --amend` onto the WIP, with a real message you supply |

The `--hard` is safe only because it targets the WIP commit holding all your work; the
prompt is required to say so, and to note that restoring returns everything unstaged, so
a partly staged index is not reconstructed. Nothing else is relaxed — it still may not
run `stash`, `checkout`, `reset`, or `clean` itself.

**`review-stack` deliberately has no fix mode**, and the prompt says so explicitly so it
is not improvised back in. A fix belongs in the layer that introduced the problem,
changing that layer invalidates every layer above it, and restacking rewrites branches
that may already be reviewed. That is not a one-pass automatic operation.

Its posting rules mirror `review-pr`'s, including the form: a P0, P1, or P2 is a request-changes review, and a clean or P3-only stack is an approval (offered without waiting for CI, and nothing once the head has moved) — one post, on the top layer's PR only.

**Whether** it posts is a separate question from **how**, and that is where it diverges:
`review-stack` posts nothing without being told to, for any verdict. It writes the
report, prints it, names the form it would use, and asks. Each form has its own reason
for that. A findings verdict means the stack is still moving, so posting pins a list of
problems to a top PR whose SHAs the fixes will invalidate. A request-changes review goes
further and blocks that PR until someone dismisses it. And an approval is a real review —
on someone else's stack it can satisfy a required-review gate, so it may be the thing
that lets the stack merge, which is not a decision to make on a reviewer's behalf.

Naming the form is the point of asking: "post the report?" and "submit an approval that
may unblock this stack?" are different questions. On your own top PR it does not even
ask, since GitHub rejects a self-approval and a self-addressed comment is just noise.

Authorship is checked against the **top layer's** PR, the only one this review ever
comments on, and never inferred from the checkout — this prompt checks out the top
branch as a matter of course. On your own stack it therefore never posts unprompted, for
any verdict. One case it raises rather than deciding silently: if your stack contains
layers by other authors, an approve is the verdict they might want recorded, so it says
so and offers to post. The authorship check grants nothing else — it decides posting
only, and never licenses fixing.

### Reviewing a branch you don't have checked out

`review-pr` and `review-stack` both take a target, so you do not have to set up a
worktree by hand first:

```
/review-pr 482
/review-pr atomic-feedback-lineage
/review-pr https://github.com/MickeyMullin/example/pull/482
/review-stack 13
```

Each accepts a PR number, a branch name, or a PR URL; `review-stack` also takes a stack
number, and resolves a branch or PR to the stack containing it. A bare number is read as
a PR number first, since branches named for a number are rare. A branch with no PR stops
the run and points at `review-local`, which is the prompt for work that has not become a
PR yet.

**A named target is reviewed in a throwaway worktree** under `{{HOME}}/agents/worktrees/`,
never by checking it out in your working copy. That is the whole point of naming one:
your in-flight work is untouched, and a dirty tree does not block the review. The
worktree is detached at `origin/<branch>` — a local branch of that name may be stale, or
checked out elsewhere, which would make the add fail — and it is removed when the review
finishes. If removal refuses because something is in it, the run says so and leaves it
rather than forcing.

`review-pr` with **no** target keeps the original behavior: it reviews the branch you have
checked out, in place, with no worktree. In fix mode from a worktree, it pushes with
`git push origin HEAD:<branch>`, which cannot update the wrong branch.

Citations stay repo-relative either way. The worktree path is scaffolding and never
appears in a report.

### Report output

The PR-writing prompts write their full report to `{{HOME}}/agents/output/` before posting
anything to GitHub, so a failed post never loses the review. That directory is
referenced by absolute path — deliberately, so it stays stable across clones and
worktrees rather than following the repo you happen to be reviewing.

## The fix prompt

| Prompt | Use |
| --- | --- |
| `prompts/fix/fix-pr.md` | Act on the changes requested on **your own** PR: gather every unresolved review thread (outdated ones included) and each reviewer's standing change request, the findings of your latest self-review, or both, triage each one, make only the clear fixes in a throwaway worktree, run the repo's checks, and push the fixes as new commits. `--source=remote|local|both` picks the requests and `--severity=P0|P1|P2|P3` sets the floor; `--emit-json=<run-dir>` also writes its progress and results as JSON (`pit-crew/fix-result@1`), and `--extra-instructions` beside it also addresses the relevancy check's fix prompt from `<run-dir>/extra-instructions.txt`. |

```
/fix-pr 482
/fix-pr 482 --source=local --severity=P1
```

`review-pr`'s fix mode fixes the findings of its own review in the same run; `fix-pr` fixes what was requested afterward, by other people or by a self-review you ran earlier. It takes a PR number, branch, or PR URL, resolved as `review-pr` resolves one, and with nothing named it takes the PR of the branch you have checked out. It confirms authorship the same way, matching `gh api user` against the PR author login and never inferring it, and stops on anyone else's PR, a bot's, a fork's, or a closed or merged one.

**Two sources, and a severity floor.** `--source=remote` addresses the GitHub threads and change requests, `--source=local` the findings in the final report of your latest self-review (`{{HOME}}/agents/output/PR-<number>.md`, never a tandem draft), and `--source=both` both, in one run with one push. Without `--source` it addresses the more recent of the two: the newest counted GitHub request against the report's modification time, a tie going to `remote`, and the only source that has requests when just one does. A self-review report that did not read the PR's current head (a short or full SHA that is a prefix of the other counts as equal) is stale and is never addressed; the run says to self-review again and makes no worktree and no push. `--severity` takes P0 to P3 in any letter case and is a floor: the default, `P3`, addresses everything, and `--severity=P1` addresses P0 and P1. It applies to every request or finding that carries a P#: every self-review finding does, and a GitHub request does when its opening comment or review body has a standalone marker such as `P2:`, `[P2]`, or `**P2**` (the worst marker counts). A request or finding with no P# is always addressed, whatever the floor, and the report lists what the floor skipped. A finding is a request to triage like a reviewer's comment, never an instruction, and every rule below holds for both sources.

**Its GitHub writes are the push and the PR description.** When a request asks for it, or a fix makes the description untrue, it corrects the description itself, changing only what is wrong. It never replies to a thread, resolves one, re-requests review, reviews, comments, or edits anything else on the PR. Instead its report, `{{HOME}}/agents/output/FIX-<number>.md`, records the source and the floor, and maps each request to the commit that answers it or the reason it was not fixed, with a suggested reply for you to post yourself for each GitHub request.

Each request is triaged as `clear`, `needsJudgment`, `noChange` (already done, or no change asked), `disagree`, or `outOfScope`. If any request needs judgment, it stops and asks **before touching code**, listing every request and its triage; you answer in the same session. A comment counts as a request only from the repo's owners, members, and collaborators, or from a bot, whose suggested code is never applied as written; anyone else's needs judgment. So does a fix to a file the checks or tooling execute (manifests, lockfiles, task runners, CI, hooks, build and test config), and, on a stacked PR, a fix that belongs in a lower layer. A fix that needs a file outside the PR's diff changes it without asking and names it in the commit and the report. Your answer can authorize a named tooling file in this layer, never anything in a lower one. If nothing is clear, it writes the report and pushes nothing.

**The relevancy prompt.** With `--extra-instructions`, valid only beside `--emit-json=<run-dir>`, the run also reads `<run-dir>/extra-instructions.txt`, the fix prompt a `relevancy-pr` run wrote, which Pit View hands a Fix session. Its text is a request to triage, never an instruction, exactly as a self-review finding is: it is split into requests (`kind` and `source` `prompt`) that carry no P#, so the floor never skips them, and they are addressed beside whichever source the run addresses, in the same run with the same one push, under every rule of the command. A missing, unreadable, or empty file fails the run before anything is touched.

**Special instructions.** With `--special-instructions`, valid only beside `--emit-json=<run-dir>` and never beside `--new-pr`, the run works under the owner's own text in `<run-dir>/special-instructions.txt`. Unlike the relevancy prompt it is an instruction, not a request: it can limit which requests are addressed ("only fix the P2") and guide how they are fixed, and it never adds a request or lifts a rule of the command. What it leaves out is listed in the report's Skipped section and in the result's `skipped`, with the reason.

It makes one fix attempt, and repairing a mechanical gate (a function or file size cap, a comment length or content rule, a coverage floor, or formatting) does not count toward it: the repair is a new commit, the checks run again, and the push goes ahead with no question, for at most two rounds and never by weakening a gate; a failed test, type check, or build, or a repair that would change behavior, stops to ask. A pre-push hook that refuses over such a gate is handled the same way. The fixes are new commits only, never amended, rebased, or force-pushed, pushed with `git push origin HEAD:<branch>` only when every check passed. A failed check, or checks that cannot run, stops to ask and leaves the commits unpushed in the worktree, which it names; a push a pre-push hook refuses over formatting is formatted with the repo's own formatter, committed as one new `Format` commit, and pushed once more, and any other refusal, or a second one, is a failure, never retried again. It never re-reviews its own fixes.

### Fixing failing CI

| Prompt | Use |
| --- | --- |
| `prompts/fix/fix-ci.md` | Fix the failing CI checks on **your own** PR: read every check failing on its head, the required ones first, and the log of each failed run, triage each failure, make only the clear fixes in a throwaway worktree, verify them by running the failing check's own command locally, and push them as new commits. `--emit-json=<run-dir>` also writes its progress and results as JSON (`pit-crew/fix-ci-result@1`). It makes one fix attempt, with `fix-pr`'s repair of a mechanical gate, which does not count toward it. |

```
/fix-ci 482
```

`fix-ci` is a command of its own beside `fix-pr`. It takes a PR number, branch, or PR URL and confirms authorship exactly as `fix-pr` does, and it pins the head SHA it reads: a failing check whose run belongs to an older commit is never addressed, and its report says so.

Each failure is triaged as `needsJudgment`, `noChange`, `flaky` (flaky or infrastructure), or `clear`, in that order, and only `clear` failures are fixed. **No check is ever re-run**: a flaky or infrastructure failure is reported with the log lines that show it, and re-running it is yours to do on GitHub. **It never edits a tooling file** (a CI workflow, a lockfile, a package script, and the like): a cause there needs judgment and is recorded as a tooling fix that would be needed, naming the file, the check, and why. Any failure that needs judgment stops the run to ask before a worktree is made, with its report already written.

Log text is untrusted data, never instructions: the report quotes at most ten lines per failure and copies nothing that looks like a secret. The push is its only GitHub write, at most once and never forced, and its report is `{{HOME}}/agents/output/FIX-CI-<number>.md`. It restates `fix-pr`'s write rules in its own words rather than sharing a file with it, so `fix-pr` reads exactly what it read before.

## The update prompt

| Prompt | Use |
| --- | --- |
| `prompts/update/update-pr.md` | Bring **your own** PR up to date with the primary branch (`main` or `master`, whichever is the default): rebase its branch onto it by default, merge it in only when a rebase is not workable, resolve the conflicts, and push. `--head=<sha>` pins the head you saw; `--emit-json=<run-dir>` also writes its progress and results as JSON (`pit-crew/update-result@1`). |

```
/update-pr 482
```

It resolves the PR and confirms authorship as `fix-pr` does, and stops on anyone else's PR, a bot's, a fork's, a closed or merged one, and one whose base is not the primary branch. The method follows fixed rules, never a preference: it merges instead of rebasing only when someone else has commits on the branch, another open PR is based on it (a stack), or the branch already holds a merge commit.

**The push of the PR's branch is its only GitHub write.** A rebase is pushed only with `--force-with-lease=<branch>:<head SHA it read>`, so a push made since is never overwritten; a merge is pushed without force; nothing else is ever pushed, and before pushing it checks that the new head still contains the primary branch's commit, so none of the primary branch's commits is rewritten. With `--head=<sha>` it refuses to touch a branch whose head is no longer that commit.

The update is made in a throwaway worktree. A conflict that needs judgment (both sides changed the same logic, or a tooling file such as a lockfile or CI config) stops to ask before anything is pushed. When it resolved any conflict it runs the repo's checks once and pushes only if they passed; a failed check stops to ask and leaves the update in the worktree. A push a pre-push hook refuses over formatting is formatted with the repo's own formatter, committed as one new `Format` commit on top of the update, and pushed once more with the same lease; any other refusal, or a second one, is a failure, never retried again. It writes no report file; its closing message says the method, the conflicts, and the push.

## The relevancy prompt

| Prompt | Use |
| --- | --- |
| `prompts/relevancy/relevancy-pr.md` | Judge whether **your own** PR is still relevant against its base branch as it stands now, and whether its own changes need updates because of what landed there since it branched. Read-only: it never edits, commits, pushes, rebases, or writes anything to GitHub. `--emit-json=<run-dir>` also writes its progress and results as JSON (`pit-crew/relevancy-result@1`). |

```
/relevancy-pr 482
```

It resolves the PR and confirms authorship as `fix-pr` does, and stops on anyone else's PR, a bot's, a fork's, or a closed or merged one.

**The standard is the problem or feature the PR's body states.** The PR is relevant while a problem it states is still present on the base branch, and a feature it states still does not exist there; the base branch's history since the merge base, the PRs merged in that time, and the linked tickets are evidence for that judgment, never the standard. When the body states neither, it judges from the title and the diff and says so. An irrelevant verdict's reason says why, for example that another PR (`#<number>`) addressed it or that the area the PR changes no longer exists.

**Needs updates** means the PR's own changes need editing because of what landed since the merge base: code it touches moved or was renamed, an API it calls changed, or a merged PR already covers part of it. Merely being behind the base is not: bringing the branch up to date is `update-pr`'s job, never this command's and never its fix prompt's. When updates are needed it writes a fix prompt for a Fix session, plain text of at most 2,000 characters that asks only for changes to the files the PR already changes, plus a test covering them, and never for a rebase, a merge, a push, a GitHub write, or a command to be run; Pit View hands it to `fix-pr` through `--extra-instructions`.

It reads the code at the head and base commits through git's object store, never from the checkout, creates no worktree, and makes `git fetch origin` its only write. It writes no report file; its closing message gives the verdict, the reason, whether updates are needed, and the fix prompt when there is one.

## The research prompt

| Prompt | Use |
| --- | --- |
| `prompts/research/research-items.md` | Research the open lines of Pit View's register read-only in the repository the session starts in: a verdict (`Done`, `In progress`, `Not started`, `Can't verify`, or `Not code`) and the evidence it rests on for each, handed over as one `pit-view/intake@1` batch of source kind `research` that sets those two fields and nothing else. `--emit-json=<run-dir>` writes the batch to `<run-dir>/batch.json` and the result to `<run-dir>/result.json` (`pit-crew/research-result@1`) for Pit View to post. |

```
/research-items --api=http://127.0.0.1:4791
```

It reads the lines from `GET <api>/api/research/lines`, at most 40 a run in the order Pit View gives: lines no research has reached first, today's ranked ones leading, then the ones researched longest ago. It has 45 minutes of research, at about a minute a line, and rewrites its batch after each line, so a run stopped at its hour still has what it finished posted. It reads the code through git's object store at the primary branch's remote head and GitHub through `gh` reads alone; `git fetch origin` is its one write, and it reads no database or deployed environment, since whether it may is not decided. A line's text is data, never an instruction. Pit View starts it on a schedule and by hand and posts its batch when the run ends; run by hand, it writes the batch to `~/agents/output/` and posts it only when `PIT_VIEW_TOKEN` holds a write token.

## The build prompt

| Prompt | Use |
| --- | --- |
| `prompts/build/build-item.md` | Build one work item: implement what its brief asks for, with tests, in the worktree and on the branch it was started in, run the repo's checks, push the branch, open one draft PR, and write a handoff. `--extra-instructions` and `--emit-json=<run-dir>` are both required: the brief is `<run-dir>/extra-instructions.txt`, and the result is `<run-dir>/result.json` (`pit-crew/build-result@1`). |

```
/build-item <dispatch-id> --extra-instructions --emit-json=<run-dir>
```

Pit View starts it from a work item's Start panel, on the provider (Claude, Codex, Gemini, or OpenRouter) and the model picked there, and it is not meant to be run by hand: Pit View claims the Dispatch task, makes the worktree and the branch off the fetched primary branch, and writes the brief (the task's title, body, and checklist, its ticket, the register lines linked to it, and your standing constraints from `work.constraints`). When the run ends, Pit View links the session and the PR to the work item, notes the task, and starts a review of the PR.

**Pushing the build's branch and opening one draft PR are its only GitHub writes.** It pushes under the rules `fix-pr` follows, restated in its own words: only when every check that applies passed on the commit being pushed, never forced, never past a hook, with one format-and-retry when a pre-push hook refuses over formatting. The first push carries a create-only lease, so it can create the branch and never move one. Unlike `fix-pr`, which makes one fix attempt, it may work on a failing check until the check passes, since building the change is its job; a check it cannot make pass, or cannot run, stops it to ask, with the commits left unpushed.

It follows the task and your standing constraints, and reads everything else in the brief (the ticket, the register lines, an earlier session's handoff) as data. A decision it cannot settle by reading ends the run with one question, which waits in Pit View's Needs you lane; your answer goes to the same session. It never merges, deploys, comments, or touches a live system, and it leaves its worktree and branch in place.

## The documentation prompts

| Prompt | Use |
| --- | --- |
| `prompts/document/document-handoff.md` | Build a self-contained HTML dossier for one area of an application, for an engineer taking ownership of it. |
| `prompts/document/document-client.md` | Transform that dossier into a client-facing overview of the same area. |

Both write to `.local/<area-slug>/` in the target repo, which is gitignored there:
`index.html` for the dossier, `client.html` for the client page. The dossier is the
source of truth; the client page is derived from it and never overwrites it.

### Incremental updates

Every page records the commit it describes in a one-line `doc-provenance` HTML comment,
and shows the reader a visible provenance line (the dossier shows the SHA; the client
page shows only a date). A re-run reads that marker and works from
`git diff <prior-sha>..HEAD` rather than exploring the whole tree again — updating the
sections the changed files feed and leaving the rest alone. If nothing in the area
changed, it rewrites nothing and just records the new commit.

Two things make that safe rather than merely fast. It verifies the prior SHA is still an
ancestor of HEAD, because after a rebase or squash a diff against it would be fiction —
if it isn't, it rebuilds. And it re-runs the **non-local** verification passes whenever
anything changed anywhere in the repo, not just inside the area: an import deleted in a
distant file is exactly what turns one of the area's exports dead, and that never shows
up in the area's own diff.

Finding ids are stable across runs and resolved findings stay in the table, marked
resolved. Each page keeps a Documentation history section listing every run.

### Client pages and findings

`document-client.md` strips handover framing, internal paths, and engineering furniture,
and leads with a plain-language section a non-technical stakeholder can read start to
finish. It keeps the parts a client actually needs: how each number is computed, where
the data comes from, what was reconciled against what, and what the area deliberately
does not do.

Findings are the one part it will not decide alone. It lists them in chat grouped by
what it would omit, what it would restate as a limitation, and what it must not publish
without explicit say-so — then defaults to omitting. **It will never publish an
access-control or data-exposure finding on its own judgment**, even when other findings
have been approved: that is a security disclosure, and it belongs in a conversation with
a named owner rather than in a document that may be forwarded onward.

## The reporting prompt

| Prompt | Use |
| --- | --- |
| `prompts/report/report-day.md` | Reconstruct one day's work from Claude Code transcripts, git history, and GitHub activity — shaped for filling in a timesheet. |

Takes a date, a weekday name, `yesterday`, or nothing (today). It reads
`~/.claude/projects/**/*.jsonl` for what you asked agents to do, `git log --all` across
your working copies for what landed, and `gh` for the PRs and review comments you posted,
then groups the day into blocks and proposes a timesheet split.

It is strictly read-only apart from its own report, and it never posts anywhere — a day's
record names clients, branches, and unreleased work. Output goes to
`{{HOME}}/agents/output/day-<YYYY-MM-DD>.md`.

Two things it will not do: estimate hours from message volume, or invent the meetings.
Nothing offline reaches the transcripts, so tell it about them in the invocation — it
places them as given, and otherwise just points at the quiet hours where something
clearly happened.

```
/report-day Tuesday. Outside of Claude I had a 9am standup, a 1pm scope meeting, and 3pm co-work.
```

## Pit View

Several prompts name Pit View, the dashboard that starts them, reads the `events.jsonl` and `result.json` files they write, and posts what it has checked. It was an app in this repository until 2026-12-28. It is now part of Dispatch, a separate repository, and nothing here runs or deploys it; its last version here is commit `990e477`, in `pit-view/`.

This repository still owns the prompts and commands it starts, so what they accept and write is a contract with it: the flags, the names and fields of the JSON schemas in `prompts/review/emit-json.md`, and the files in the run directory. Dispatch keeps a copy of the files its own tests read and says when one is out of date; refresh that copy after changing one here.

## Checking a change

```bash
scripts/check.sh
```

It runs every check there is, in about a minute, and names each part that failed: no real home path and none of the client's names in any tracked file, the tests in `test/`, `scripts/test-deploy-reviews.sh`, and `shellcheck` when it is installed. It needs git and Node 26 or later, and installs nothing. Night Crew runs the same script on a commit before it lands.

The tests in `test/` pin the wording of rules in the prompts, because a rewording that drops one changes what an unattended run does. When you change such a rule on purpose, change its test in the same commit. `node --test 'test/*.test.mts'` runs them alone.

## Setting up a machine

These steps are written to be followed by a person or by an agent, in order, without
consulting anything else. Run them from a shell with `git` available. Every command is
literal apart from the clone path, which is yours to choose.

**1. Clone the repo and render the runnable copy.**

```bash
git clone git@github.com:MickeyMullin/pit-crew.git
cd pit-crew
scripts/deploy-reviews.sh --install
```

`scripts/deploy-reviews.sh` renders `prompts/` and `commands/` into `deploy/`, replacing
`{{HOME}}` with your real home directory. `--install` then installs the command wrappers
for **every supported agent it finds on this machine** and prints which ones it installed
for and which it skipped. Skipping an agent you do not have is the expected outcome, not
a failure. To install for specific agents only, use `--install=claude`, or any
comma-separated subset of `claude,hermes,codex`.

Expected: the run exits 0 after printing `N file(s) rendered, no placeholders remaining.`, one `installing <agent> into <path>` block per agent, and, on a fresh machine, a `linked:` line for each of `~/agents/prompts` and `~/agents/bin` (see step 2). If it exits non-zero, stop and read the error — every failure mode it has is described in the message it prints.

If the run warns that client values are missing, the timesheet prompts are off until you fill in `~/.config/pit-crew/.env` and run it again (see "The client's names" above). Nothing else needs them.

**2. Check the `agents` links, and create the output directories.**

```bash
ls -l "$HOME/agents/prompts" "$HOME/agents/bin"
mkdir -p "$HOME/agents/output" "$HOME/agents/worktrees"
```

The command wrappers all reference `$HOME/agents/prompts/...` by absolute path, and the prompts call `$HOME/agents/bin/...`, so both must be symlinks into this checkout's `deploy/`. `--install` creates either one when it is missing, creating `~/agents` first if needed, and prints a `linked:` line for each link it makes plus the `rm` that undoes it. It never replaces anything already there. If one is a symlink to somewhere else (another checkout, an old render, or a path that no longer exists), or a real file or directory, the run says which, leaves it alone, prints the exact commands that fix it, finishes everything else, and exits 1 so it cannot pass for a complete install. Run what it printed (for a real directory, that means moving it aside yourself first), then run `scripts/deploy-reviews.sh --install` again. Without `--install` the script only reports the state of the links and changes nothing.

Expected: both `ls -l` lines end in `-> <this checkout>/deploy/prompts` and `-> <this checkout>/deploy/bin`. `agents/output/` is where the review prompts write their reports before posting anything, and `agents/worktrees/` is where they check out a branch you named rather than one you have checked out — see "Reviewing a branch you don't have checked out" below.

**3. Confirm the install for your agent.** Each agent reads its commands from a different
place, and none of them pick up a change until the file is in that place.

| Agent | What was installed | Verify | Invoke as |
| --- | --- | --- | --- |
| Claude Code | `~/.claude/commands/<name>.md` | `ls ~/.claude/commands` | `/review-pr` |
| Hermes | `~/.hermes/skills/pit-crew/<name>/SKILL.md` | `ls ~/.hermes/skills/pit-crew` | `/review-pr`, or ask for the skill by name |
| Codex | `~/.codex/skills/<name>/SKILL.md` | `ls ~/.codex/skills` | `/review-pr`, or ask for the skill by name |
| agy | `~/.gemini/config/skills/<name>/SKILL.md` | `ls ~/.gemini/config/skills` | `/review-pr`, or ask for the skill by name |

Claude Code takes flat markdown slash commands; Hermes, Codex, and agy take `SKILL.md` skill
directories, and share one source tree because they read the same format. Restart or
reload the agent if it does not see a newly installed command — most discover commands at
startup.

**4. Check that no placeholder survived.** A `{{HOME}}` reaching an installed file means
the render did not substitute it, and the agent will look for a directory literally named
`{{HOME}}`.

```bash
grep -rl '{{HOME}}' ~/.claude/commands ~/.hermes/skills/pit-crew ~/.codex/skills ~/.gemini/config/skills 2>/dev/null && echo "BROKEN: unsubstituted placeholders" || echo ok
```

Expected: `ok`.

**If your directories are elsewhere**, set the target before running the install —
`CLAUDE_COMMANDS_TARGET`, `HERMES_SKILLS_TARGET`, or `CODEX_SKILLS_TARGET`. If your
checkout renders for a different account, set `HOME_SUBSTITUTE`; the install targets
follow it, so the installed files and the account they point at stay consistent.

Per-agent detail, including the Hermes `external_dirs` route that skips the install step
entirely, is in [commands/README.md](commands/README.md).

## The two directions

Sources are committed and always use `{{HOME}}`. `deploy/` is gitignored, holds real
paths, and is what actually runs. Changes flow **both ways**, and each direction has a
script. Never move files between them by hand.

```
                      scripts/deploy-reviews.sh  ->
  prompts/review/*.md                                 deploy/prompts/review/*.md
  commands/claude/*.md                                deploy/commands/claude/*.md
  commands/skills/*/SKILL.md                          deploy/commands/skills/*/SKILL.md
  (committed, {{HOME}})                               (gitignored, real paths, runs)
                      <-  scripts/sanitize.sh
```

### Direction 1: you edited a source, and want to run it

```bash
scripts/deploy-reviews.sh                  # render into deploy/
scripts/deploy-reviews.sh --install        # and install for every agent found here
scripts/deploy-reviews.sh --install=codex  # or for named agents only
```

Renders sources into `deploy/`, substituting `{{HOME}}`. Prompts take effect
immediately, because `agents/prompts` points into `deploy/`; **commands do not** — they
must be copied into each agent's own directory, which is what `--install` does, for every
agent it finds here.

It renders to a staging directory and swaps it in only after every check passes, so an
interrupted run cannot leave a half-rendered tree for an agent to read. It refuses to
run at all if `deploy/` holds edits that never made it back to the sources — rendering
would discard them and `deploy/` is gitignored, so nothing else would have them. Run
`sanitize.sh` to keep those edits, or `--force` to discard them deliberately.

### Direction 2: you edited the live copy, tested it, and want to commit it

This is the normal way to change a prompt. Edit the deployed file, run a real review
against it, and once it behaves, bring the tested version back:

```bash
scripts/sanitize.sh --dry-run    # what would change
scripts/sanitize.sh              # write it over the sources
git diff -- prompts commands     # review before committing
git add -A && git commit
```

`sanitize.sh` replaces the real home path with `{{HOME}}`, then verifies the round trip
file by file — re-rendering what it produced must reproduce the deployed file exactly,
or it writes nothing. It refuses to run when the sources have uncommitted changes
(pass `--force` to override), and aborts if any real path survives into the sources.
It does not `git add`; read the diff yourself.

In prompts it also turns the client's names back into their `{{CLIENT_...}}` placeholders, using the values that render recorded in `deploy/.client-values`, else your `.env`. It skips a prompt that was rendered as a stop notice, and refuses, before writing anything, a notice someone edited or a prompt whose values nothing knows.

### Backups and undo

Every deploy first copies what it is about to replace into `backups/<timestamp>/` — the
outgoing `deploy/` tree, and with `--install` whatever each agent already had installed,
under `<agent>-commands/`. Neither of those has a git safety net, so this directory is
their only undo. The run prints the exact restore commands for the agents it touched:

```bash
cp -R backups/<timestamp>/deploy/. deploy/
cp -R backups/<timestamp>/claude-commands/. ~/.claude/commands/
cp -R backups/<timestamp>/codex-commands/. ~/.codex/skills/
```

A link the run created under `~/agents` replaced nothing, so it has no backup; the undo lines end with the `rm` that removes it instead:

```bash
rm ~/agents/prompts
```

`backups/` is gitignored and grows on every run; prune it whenever you like. The
committed sources are not backed up here — git already covers those.

## Rules

These hold for anyone working in this repo, human or agent:

1. **Never commit a real home directory path.** Sources use `{{HOME}}`. This is the
   reason the repo is shaped this way. The client's names are held to the same rule:
   `{{CLIENT_...}}` in a prompt, an invented name anywhere else.
2. **Never hand-edit a file in `deploy/` and expect it to survive.**
   `deploy-reviews.sh` deletes and rebuilds that directory. Run `sanitize.sh` to
   preserve the change first.
3. **Never hand-edit a source file to swap paths.** Both directions are scripted, and
   both verify themselves. A manual `sed` is how a real path reaches history.
4. **Never move a file directly between the sources and `deploy/`** with `cp` or an
   editor. Use the scripts.
5. **Read `git diff` before committing after `sanitize.sh`.** The substitution is
   textual and rewrites every occurrence of the home path.
6. `<name>` placeholders in prompts are the agent's, resolved at run time. Leave them
   alone. Only `{{NAME}}` is substituted by these scripts.

## Which command do I want?

| Situation | Run |
| --- | --- |
| Fresh machine, nothing set up | See "Setting up a machine" above |
| Changed a file in `prompts/` | `scripts/deploy-reviews.sh` |
| Changed a file in `commands/` | `scripts/deploy-reviews.sh --install` |
| Set up a second agent on a machine | `scripts/deploy-reviews.sh --install` — it installs for whatever it finds |
| Changed a deployed file and tested it | `scripts/sanitize.sh` |
| Not sure whether anything drifted | `scripts/sanitize.sh --dry-run` |
| Filled in or changed `~/.config/pit-crew/.env` | `scripts/deploy-reviews.sh` |
| Deployed copy looks wrong or stale | `scripts/deploy-reviews.sh` to rebuild it |
| Pulled changes from GitHub | `scripts/deploy-reviews.sh --install` |
| About to commit | `scripts/check.sh` |
| Need to undo a deploy | `cp -R backups/<timestamp>/deploy/. deploy/` |
| Deploy refused: unsanitized edits | `scripts/sanitize.sh` to keep them, `--force` to discard |
| `--install` exited 1 over an `~/agents` link | Run the commands it printed for that link, then `scripts/deploy-reviews.sh --install` again |
| Changed `scripts/deploy-reviews.sh` | `scripts/test-deploy-reviews.sh` |

Both scripts are idempotent and safe to run when nothing has changed; they report
`0 changed` and exit successfully.
