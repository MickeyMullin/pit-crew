# Pit View

A local dashboard for the pull requests in one GitHub repository: which PRs need your attention, which of your own are blocked or ready, and what closed today. The design and the rules it follows are in [DESIGN.md](DESIGN.md).

## Requirements

- Node 26 or later. Node runs the TypeScript sources directly and there is no build step. It uses Node's built-ins plus one runtime dependency, `marked`, which renders review reports on the server (DESIGN.md, section 3).
- pnpm, only to run the scripts and install the dependencies: the dev-only type checker and `marked`.
- The GitHub CLI, `gh`, logged in to an account that can read the repository. Pit View asks `gh auth token` for a token at startup and never stores it.

## Running

From this folder:

```sh
pnpm install   # once, for the type checker
pnpm test      # node:test, against invented fixtures only
pnpm check     # tsc --noEmit, then the client's names (below)
pnpm dev       # the development instance on http://127.0.0.1:4792; Settings at /settings.html
pnpm start     # the default instance on http://127.0.0.1:4791, as the deployed app runs it
```

There are two instances, and they share nothing. The default instance is the deployed app: port 4791, config in `~/.config/pit-view/` and cache in `~/.local/state/pit-view/`. `pnpm dev` sets `PIT_VIEW_INSTANCE=dev`, which moves the port to 4792 and the folders to `~/.config/pit-view-dev/` and `~/.local/state/pit-view-dev/`, so a development checkout runs beside the app; a named instance shows its name in the page title and header. `PIT_VIEW_PORT` overrides the port of either; any other instance name needs `PIT_VIEW_PORT` too.

The deployed app is a clone of `master` at `~/app/pit-crew`, kept running from login by the `com.mickey.pit-view` launch agent (`pnpm service:install`, `service:status`, `service:restart`, `service:uninstall`). [deploy/README.md](deploy/README.md) covers the first deployment and updates.

## Starting a review

The tandem review is the first Start for a review, a re-review, and a self-review, with the plain review as the next entry. Auto-review of a human's PR or of your own draft starts a tandem on Claude, and fails the run, with a notification, when the configured pair cannot run a tandem or the tandem stops to ask. The stack review and the Dependabot sweep stay single reviews. DESIGN.md, section 8, has the rules.

A re-review, by hand or by auto-review, resumes the PR's latest review session on that session's runner and model, and tells it to treat its earlier verdict as unverified and review the whole diff fresh. It starts fresh instead, and the drawer says why, when the session file is gone or larger than `resumeSessionLimitMb` (a whole number of megabytes from 1 to 1024, 6 by default, set in the config file), when that runner or model cannot run now, or when you check "Start in a fresh session" on the confirmation. DESIGN.md, section 8, Launching runs, Resuming a re-review's session, has the rules.

Fix session, Update branch, and Resolve conflicts go to the session that knows the PR: a session of Pit View's own that did work on the branch is resumed, a Claude session you started in the desktop app or a terminal is forked, and when neither can be continued a new session is given the PR's handoff or a pack Pit View assembles. The confirmation says which, and "Start in a fresh session" there resumes and forks nothing. When that session is busy, the work waits for it, across a restart too, and the drawer shows Stop waiting. A session whose file was last written more than `maxSessionAgeDays` ago (in `context` in the config file, a whole number from 1 to 365, 14 by default) is passed over. DESIGN.md, section 14, The context rule, has the rules.

## Posting a review

Pit View grants a review run no permission to post. A run's post goes through or is refused under your own Claude Code settings and auto mode's classifier. When the classifier refuses it, the run reads "review done, post not made," and you post the saved report with the drawer's confirmed Post it button. DESIGN.md, section 8, has the rules.

## Configuration

Settings live in `~/.config/pit-view/config.json` (`~/.config/pit-view-dev/config.json` for `pnpm dev`). Without that file Pit View uses the defaults in [config.example.json](config.example.json) and your `gh` login as the viewer; an empty `viewer` also means the `gh` login. Copy the example to start your own, and keep your real Jira site URL and key pattern there rather than in this repository. Every key is described in section 1 of DESIGN.md. The Settings page edits the same file and checks it before saving. The bell in the header lists the last 14 days of notifications, with what is read, dismissed, or cleared kept in each browser, and the Notifications card in Settings says which kinds also pop a toast in the page. Desktop banners are off until the Notifications card in Settings (the `notifications` key) turns them on; they work on macOS only, and clicking one does not open Pit View or the PR, and its Show button only opens an empty Open dialog in Script Editor (section 9 of DESIGN.md).

A person entry looks like this; `avatar` is `initials`, `github`, or an image path under `~`:

```json
{ "login": "octo-friend", "alias": "Friend", "initials": "OF", "color": "#0F766E", "avatar": "github" }
```

The cache is kept in `~/.local/state/pit-view/cache.sqlite` (`pit-view-dev` for `pnpm dev`). Review reports are read from `reportsDir` (default `~/agents/output`) and never written. Durable data lives beside the cache in `work.sqlite`, which a cache rebuild never touches and which is backed up before each change of its schema (section 13 of DESIGN.md, Storage).

An agent or a script on this machine calls the API with a bearer token. `pnpm token:new <name> <scope>` (scope `read` or `write`; `PIT_VIEW_INSTANCE=dev` in front for the dev instance) prints a new token once and keeps only its hash in `tokens.json` in the config folder; send it as `Authorization: Bearer <token>`. `GET /api` says how, and `GET /api/routes` lists every route with the tokens it accepts. No token is accepted on a route that writes to GitHub, and through the proxy a token does not replace sign-in (section 17 of DESIGN.md).

The worktree of a failed auto-review run stays until the run is settled: a newer run of its PR starts, the PR closes or gets a new head, or its session finishes. To also remove one no one has used for some days, set `autoReviewUnusedWorktrees` in the config file, for example `{ "days": 7, "whenOff": true }`; `whenOff` says whether that runs while auto-review is off too. It has no default, so until it is set no worktree is removed for its age (section 10 of DESIGN.md, Worktrees).

The auto-review log, a list of what the scheduler decided and why, lives in the same cache file and keeps 14 days by default. To change that, set `autoReviewLogDays` (a whole number from 1 to 365) in the config file; Settings names the days but has no field for them. Each line of a run the scheduler started, finished, failed, or stopped names the model that ran the review, as in "sonnet (Claude Code)", keeps it in the cache file with the line, and shows it on the line in the panel; a tandem run names the roles its record holds, and the pair only when the record holds both, which no run the scheduler starts does today. A queued or skipped line, a drop, and every line of a sweep name none. A run link in the log opens that run's Agent drawer on that run, even when the PR has newer runs or has closed; if the run is no longer listed or its list could not be read, the drawer says so. An Agent drawer or a sweep drawer opened from the log has a back button, a `<` left of its heading at the close button's size, named "Back to the auto-review log": a link to that line's anchor, which brings the log back scrolled to the line you came from, with your filters still set; opened any other way, neither has it. Open the log with Log in the header's Auto-review menu (section 10 of DESIGN.md, The log).

The fix router watches your own open PRs. When one conflicts, fails CI, has requested changes, or has a self-review of its current head with findings, it starts the fix in the session that knows the PR, and the fix pushes. It is on in the deployed app and off in any other instance until Settings, Fix router, or the wrench in the header says otherwise. A PR gets five automatic fixes before it waits for you, and a session's question waits in the PR's drawer with a box for your answer (section 15 of DESIGN.md).

The work queue starts your Ready work items as builds, in the Today order and then by Dispatch priority. It is off until you turn it on: the Work queue button in the header, on the PR page and the Board, turns it on until its window closes, for 2 hours, or until you turn it off, and Run queue starts the list once whatever the switch says. It takes only tasks that are `automatic` in Dispatch, at most 2 builds at once and 4 a day, on weekdays from 8:00 to 18:00, and skips a provider that is ahead of its weekly pace; Settings, Work queue, changes each of these. Its log, also under the button, says what it started and what it left and why (section 20 of DESIGN.md).

## Release log

The header shows a version label just right of the repository's name, such as `v 2026 Dec 15`, or `v 2026 Dec 15 (2)` for a day's second release. It is the top entry of the committed [release-log.json](release-log.json), read once a start, and a link to that release's own entry on the release notes page (`/release-notes.html`), which lists every release newest first with the tasks it brought, each with its day and a one-sentence summary. Before a branch's last commit, run `git fetch`, then `pnpm release:entry --task <id>` with one `--task` for each Dispatch task the branch lands, to write the branch's entry at the top; it also lists the finished Pit View tasks no entry lists yet, read from the Dispatch board (`--board <url>`, `DISPATCH_URL`, or `dispatchUrl` in the config, with `DISPATCH_TOKEN` as its token when set). Read the tasks it prints before committing. A branch that brings no task gets no entry. `pnpm release:entry --check` confirms the file is current without reading the board. When two branches written the same day conflict in that file, merge master into the second and run `pnpm release:entry` again, which renumbers its entry. Set `dispatchUrl` in the config to link each task on the release notes page to its Dispatch page. DESIGN.md, section 3, Release log and version, has the rules.

The repository is public and the board's titles are not, so the writer replaces the client's names in a title or a summary with made-up ones, reading them from `~/.config/pit-crew/.env` (the root README, The client's names), and refuses a branch named after the client. `pnpm check` fails when any tracked file in the repository holds one of them. Without every value set there the writer names what is missing and writes nothing; the check says what it could not look for and passes.

## Tests

Tests use `node:test` with injected dependencies: a fake `gh` runner that replays the JSON under `test/fixtures/`, and temporary directories. They never run the real `gh` or touch the real config, cache or reports folder. The fixtures are invented; `test/fixtures/scenario.ts` describes the world they share and what each PR in them exercises.
