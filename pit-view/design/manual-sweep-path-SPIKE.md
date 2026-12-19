# Spike #1171: should a manual sweep run on the scheduled sweep's path?

**Recommendation: leave as is.** If the owner wants a manual sweep that reviews without posting, the narrower option below adds that without moving manual sweeps onto the scheduler. This spike changes no code.

"The Pit View runner" here means the path a scheduled sweep takes: `queueItems` and `startSweep` in `src/autoreview.ts`, through `sweepLauncher.queueScheduled` and `startScheduled`. A sweep started by hand comes from Run sweep through `POST /api/sweeps` (`startSweep` in `src/server.ts`) to `sweepLauncher.start`. Both share one engine (`createSweepLauncher`) and one review cap. What differs is everything decided before the engine runs.

## What differs today

| | Started by hand (Run sweep) | Scheduled |
| --- | --- | --- |
| Origin | `manual` | `auto` |
| Folder | `cloneDir` | its own worktree, `sweep-<id>`, from `origin/<default branch>`, which the worktree sweep removes once the sweep has settled |
| Runner and model | the `sweep` slot, a per-run override, or the fallback in `agent` (`chooseStartModel`), shown on the confirmation | no slot: `agent.runner` and the models `agent` names |
| `--no-post` | never (`sweepArgs`, DESIGN.md section 8, Sweeps, Command line) | added unless `post.dependabot` is on, and that switch is off by default |
| Who posts | each reviewer posts itself, as the viewer | by default nobody does: the owner posts each row with the post button |
| Row reports (`row_reports`) | none: `recordsRowReports` (`src/launcher.ts`, now near line 3587) requires `origin` `auto` | recorded when the sweep settles, for each unposted row whose digest is sound, on any runner but hermes |
| Post button in the sweep drawer | none: `rowOffer` (`src/sweeps.ts`) requires `auto` and `--no-post` | one per unposted row, posted on the owner's click |
| Models recorded | `request.json`, with `choice` and `notice` | `request.json`, plus each recorded row report, which the post's scan reads |
| Posted-text scan | never runs: the reviewers post the text themselves, outside Pit View, as every posting run's worker does | runs on every post-button click |
| Queue, limits, log | waits in the one review queue in arrival order; fails as `serverRestarted` if a restart finds it still queued; never counts toward `concurrency` or `dailyLimit`; writes no auto-review log line | waits in the scheduler's own table and stays queued across a restart; counts toward `concurrency` and `dailyLimit`; logged |
| Waiting for input (`needsInput`) | blocks nothing | blocks the next scheduled sweep until it is settled |

## What the #1128 gap actually is

A manual sweep's rows have no post button because there is nothing left to post: its reviewers have already posted. The scan never sees those posts for the same reason it never sees any worker's own post (DESIGN.md, Recording the models, then Posted reports carry no names). The review prompt's no-attribution rule governs those posts, and the scan never sees them. The gap only becomes reachable if a sweep started by hand stops posting.

## What standardizing would change for the owner

Sending a start by hand through the scheduler's path gives it the scheduler's arguments, so the post switch decides `--no-post`:

1. With `post.dependabot` off (the default), Run sweep stops approving clean bumps. Each approval becomes one click and one confirmation per PR. That reverses a recorded decision: DESIGN.md section 8 (Sweeps, Command line) says a sweep started by hand never carries `--no-post`, and the section 10 switch confirmation tells the owner that a sweep started by hand already posts.
2. With `post.dependabot` on, the rows still post themselves, so there is still no post button. The only change is the folder and the model.
3. The `sweep` slot and the per-run model pick are lost, unless the scheduler's path learns to read them.
4. A start by hand would count toward `dailyLimit` and `concurrency`, write auto-review log lines, stay queued across a restart, and block scheduled sweeps while it waits for input. Avoiding that means teaching `sweepHeld`, `sweepFailures`, `startedToday`, `worktreeKept`, and the log to tell an owner's start from the scheduler's, and the `origin` column already records exactly that.

Rows that gain a post button do not widen who can post: only the owner's click posts, as now. What widens is which reports can reach that click. Every existing guard would still apply, unchanged:

- a confirmation for each PR that names the form, the report, the login, and the CI state
- the `token+origin` route rules
- a 409 for a stale repository or viewer
- `sweepOfferOf` re-derived at click time, which only offers a row when:
  - its sweep is the newest settled sweep with a row for the PR
  - the sweep is `done` and reported `noPost`
  - it did not run on hermes
  - the PR is not the owner's own
  - the report is exactly `PR-<n>.md`
  - the report's hash still matches the recorded digest
  - the viewer has no approval or change request at the head
  - Pit View has run no later review of the PR
- one post per PR and head (post marks and posted heads)
- the attribution scan, which reads the row's recorded models, with its second-click override

## What it costs

The schema stays at 30. The task said 25, but the cache is at 30 now, and the `sweeps` table already has `origin`, `row_reports`, and `post_attempts`.

**Full standardization**:

- Code:
  - `src/server.ts` (`startSweep`)
  - `src/autoreview.ts`: an entry point for an owner's start, or `origin` exceptions in `sweepHeld`, `sweepFailures`, `startedToday`, `worktreeKept`, `lastSweepRowsOf`, and the log
  - `src/launcher.ts` (`recordsRowReports` and recovery)
  - `src/sweeps.ts` (`sweepStartOf` text and `rowOffer`)
  - `public/sweepview.ts` (the confirmation's text and model picker)
- Tests: `server`, `scheduler`, `launcher`, `sweeppost`, and the sweep UI tests.
- DESIGN.md sections:
  - 1, the posting rule
  - 3, `POST /api/sweeps`
  - 8, Sweeps (Command line, Start, Settling) and Launching runs (Review cap, Model, Recording the models)
  - 10: Scheduler, One review cap, Worktrees, What qualifies, Posting, The log, and the decisions table

**Narrower option**: an opt-in "Review only, don't post" choice on the manual sweep's confirmation, off by default. Everything else about a sweep started by hand stays as it is: `cloneDir`, the slot, the review queue, and `origin` `manual`. Turning the choice on adds `--no-post`, and the sweep's rows then get the same recording and post button a scheduled `--no-post` sweep's rows get.

- Code:
  - `src/sweeps.ts`: `sweepRequest` takes the choice; `sweepStartOf`'s posting text and command follow it; `rowOffer` drops its `origin` test and keeps every other one
  - `src/launcher.ts`: `recordsRowReports` drops its `origin` test, which also covers recovery's model read-back
  - `src/server.ts`: `POST /api/sweeps` accepts a boolean `noPost` and refuses anything else, and its usage text says so
  - `public/sweepview.ts`: the checkbox, settled with the rest of the confirmation
  - the comments in `src/actions.ts` and `src/api.ts` that say "scheduled"
- Tests:
  - `server`: the new field and its refusal
  - `launcher`: a manual `--no-post` sweep records row reports, live and in recovery
  - `sweeppost`: a manual `--no-post` row is offered, and a manual posting row is not
  - the sweep confirmation's UI test
- DESIGN.md sections:
  - 1, the posting rule
  - 3, the `POST /api/sweeps` body
  - 8, Sweeps (Record, Command line, Start, Settling) and the last sentence of Recording the models
  - 10, Posting, In the sweep drawer, and the decisions table
- Interactions that hold as they are:
  - Reports land in `reportsDir` whatever the folder, so the digest proof is unaffected by `cloneDir`.
  - `lastSweepRowsOf` reads only scheduled sweeps, so a review-only manual sweep does not stop the next scheduled sweep at the same heads, which is also true of a manual sweep today.
  - A manual sweep that ends `done` still clears the failure count and settles a waiting scheduled sweep, as it does today.

## Recommendation

Leave it as it is. A sweep started by hand is the owner's way to post now. A scheduled sweep is the review-only path, and the post button exists to cover it. Standardizing would either take away the one-stroke approval or add a second set of exceptions keyed on the `origin` that already separates the two. Take the narrower option only if the owner wants to review Dependabot bumps by hand without posting them. It is small (one boolean on the start body, no schema change), and it reuses every guard the scheduled post button already has.
