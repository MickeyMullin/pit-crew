# Commands

The prompts in [`prompts/`](../prompts/) are agent-agnostic. This directory holds the thin wrappers that let each agent invoke them by name, and there are two shapes of wrapper because the agents do not agree on one.

| Agent | Source here | Form | Installed to |
| --- | --- | --- | --- |
| Claude Code | `claude/<name>.md` | One flat markdown file per slash command | `~/.claude/commands/<name>.md` |
| Hermes | `skills/<name>/SKILL.md` | A skill directory with YAML frontmatter | `~/.hermes/skills/pit-crew/<name>/` |
| Codex (ChatGPT) | `skills/<name>/SKILL.md` | The same | `~/.codex/skills/<name>/` |
| agy (Antigravity CLI and app) | `skills/<name>/SKILL.md` | The same | `~/.gemini/config/skills/<name>/` |

Hermes, Codex, and agy (the Antigravity CLI) all read `SKILL.md` skill directories, so they share one source tree rather than each getting a near-identical copy to keep in sync. Claude Code needs its own, because its command files are flat markdown (with only a small frontmatter block for the picker's `description` and `argument-hint`) and they additionally load `claude-code-notes.md`, which is Claude Code–specific and does not apply to the others.

Every wrapper does the same small job: point the agent at the prompt file and tell it to follow that file rather than improvise. The prompt is where the real content lives; these files change rarely.

## Placeholder

These files are sanitized. The home directory root is written as the literal placeholder `{{HOME}}`:

```
Follow the instructions in `{{HOME}}/agents/prompts/review/review-pr.md` in full.
```

No agent expands `{{HOME}}`, `$HOME`, or `~` inside a command or skill file — the path must already be literal by the time the agent reads it. So substitution happens when the command is deployed, not when it runs.

## Installing

From the repo root:

```bash
scripts/deploy-reviews.sh --install
```

That renders every wrapper with `{{HOME}}` replaced, then installs for **each agent it finds on this machine**, backing up whatever was there first. An agent counts as found when its own directory exists — `~/.claude`, `~/.hermes/skills`, `~/.codex`, `~/.gemini/config`. The run prints which agents it installed for and which it skipped, so a machine with only one of the four is a normal outcome, not an error.

To install for specific agents instead, name them:

```bash
scripts/deploy-reviews.sh --install=claude,codex
```

Naming an agent that is not installed here is an error rather than a skip: you asked for it explicitly, so a silent no-op would be the wrong answer.

`--install` also links `~/agents/prompts` and `~/agents/bin` into `deploy/` when they are missing, since the wrappers find their prompts through them. It never replaces a link or directory already there; it reports it with the commands that fix it and exits 1. The root README's "Setting up a machine" covers that case.

Without `--install` the wrappers are rendered but **not** installed, and the run says so. This is the step people forget. Prompts take effect the moment they are rendered, because `agents/prompts` points into `deploy/`. Commands do not — each agent reads them from its own directory, so a command change stays invisible until it is installed.

If your directories are somewhere else, override the target per agent:

| Agent | Variable | Default |
| --- | --- | --- |
| Claude Code | `CLAUDE_COMMANDS_TARGET` | `$HOME/.claude/commands` |
| Hermes | `HERMES_SKILLS_TARGET` | `$HOME/.hermes/skills/pit-crew` |
| Codex | `CODEX_SKILLS_TARGET` | `$HOME/.codex/skills` |
| agy | `AGY_SKILLS_TARGET` | `$HOME/.gemini/config/skills` |

`COMMANDS_TARGET` still works as an alias for `CLAUDE_COMMANDS_TARGET`.

Verify what landed:

```bash
grep -rl '{{HOME}}' ~/.claude/commands ~/.hermes/skills/pit-crew ~/.codex/skills ~/.gemini/config/skills 2>/dev/null && echo "unsubstituted placeholders remain" || echo ok
```

This assumes the prompts are deployed to `$HOME/agents/prompts/`. If your checkout lives elsewhere, see `HOME_SUBSTITUTE` in the root README.

## Why Hermes gets an extra directory level

Hermes discovers a `SKILL.md` at any depth under its skills directory and treats the directory above a skill as its category, so these install under `pit-crew/` rather than loose among your other skills. That groups them, matches the convention its own bundled skills use, and makes uninstalling them one `rm -r ~/.hermes/skills/pit-crew`. Codex takes its skills at the top level beside its own, so it gets no wrapper directory.

Hermes can also read skills from outside its own directory — set `skills.external_dirs` in `~/.hermes/config.yaml` to point at `deploy/commands/skills`, and skill changes take effect on render, with no install step. That is yours to configure; the scripts do not edit agent config files.

## Updating

Commands and skills are small and change rarely; the prompts they point at are where the real churn is. To change one:

1. Edit the file **here**, keeping `{{HOME}}` as the placeholder — never commit a real home directory path back.
2. `scripts/deploy-reviews.sh --install`
3. Commit and push.

Going the other direction — you edited an installed file directly and it works. **This one is yours to run, not an agent's**: it is the one place a file moves between the trees by hand, and it exists because the edit you are rescuing lives outside the repo entirely. Scope the copy if files from other tools share that directory — it copies whatever matches.

```bash
cp ~/.claude/commands/*.md deploy/commands/claude/
cp -R ~/.codex/skills/review-pr deploy/commands/skills/
scripts/sanitize.sh --dry-run
scripts/sanitize.sh
git diff -- commands
```

`sanitize.sh` re-placeholders the paths and verifies the round trip. Do **not** hand-write a reverse `sed` over these files: it rewrites every occurrence of your home path textually, and a missed one is exactly the leak this setup exists to prevent.

Do this before the next render, not after — rendering rebuilds `deploy/` from the sources. It refuses when `deploy/` holds unsanitized edits, and backs the tree up either way, so a mistake here is recoverable.

See the root README's "The two directions" and "Rules" for the full workflow.

## Arguments

All of these take arguments, and every one is optional except `build-item`'s. `review-pr` takes a PR number, branch, or PR URL, and nothing means the current checkout. `review-stack` takes the stack number, or any PR number, branch, or PR URL in the stack. `review-local` takes no target. All three accept the tandem flags. `review-dependabot` takes a PR number or URL, and nothing means the current checkout; a sweep also passes it the head SHA and a sibling note. `review-pr`, `review-stack`, `review-dependabot`, `review-dependabot-sweep`, `fix-ci`, `fix-pr`, `update-pr`, and `relevancy-pr` also accept `--emit-json=<run-dir>`, which additionally writes step events and a `result.json` to that directory (`prompts/review/emit-json.md`), and `review-pr`, `review-dependabot`, and `review-dependabot-sweep` accept `--no-post`, which writes the report without posting anything or entering fix mode (`prompts/review/no-post.md`); a sweep passes it to every reviewer. `review-pr` also accepts `--check-comments`, which starts the run by checking the PR's most recent comments against the branch and reports what is not addressed, writing nothing (`prompts/review/check-comments.md`). `review-pr` and `review-stack` also accept `--extra-instructions`, valid only beside `--emit-json=<run-dir>`, which applies the owner's text in that directory's `extra-instructions.txt` (`prompts/review/extra-instructions.md`). `review-dependabot-sweep` takes an `owner/repo`, PR numbers to limit the sweep, `--parallel N`, `--force`, and `--emit-json=<run-dir>`, in any order, and nothing means every open Dependabot PR in the current repo. `fix-pr` takes a PR number, branch, or PR URL of your own PR, and nothing means the PR of the current branch; besides `--source`, `--severity`, `--emit-json=<run-dir>`, and `--extra-instructions` (which addresses the relevancy check's fix prompt in that directory's `extra-instructions.txt` as requests to triage, and is valid only beside `--emit-json=<run-dir>`) and `--special-instructions` (which works under the owner's own text in that directory's `special-instructions.txt`, and is valid only beside `--emit-json=<run-dir>`) it accepts no flag, and its only GitHub writes are the push and a correction to an untrue PR description, plus the draft PR `--new-pr` opens (`prompts/fix/fix-pr.md`). `fix-ci` takes the same target, plus `--emit-json=<run-dir>`; it accepts no other flag, re-runs no check, never edits a tooling file, and its push is its only GitHub write (`prompts/fix/fix-ci.md`). `update-pr` takes the same target, plus `--head=<sha>`, the head the update must still find, and `--emit-json=<run-dir>`; it accepts no other flag, and its push of the PR's branch, with `--force-with-lease` after a rebase, is its only GitHub write (`prompts/update/update-pr.md`). `relevancy-pr` takes the same target, plus `--emit-json=<run-dir>`; it accepts no other flag, and it is read-only, with no GitHub write of any kind (`prompts/relevancy/relevancy-pr.md`). `research-items` takes no target: only `--api=<base-url>`, Pit View's address, and `--emit-json=<run-dir>`, which writes its research batch and its own `pit-crew/research-result@1` result to that directory rather than through `emit-json.md`; it is read-only, with no GitHub write of any kind (`prompts/research/research-items.md`). `build-item` takes a work item's task number, `--extra-instructions`, and `--emit-json=<run-dir>`, all three required, since its brief is that directory's `extra-instructions.txt`; Pit View starts it, it writes its own `pit-crew/build-result@1` result there, and pushing its branch and opening one draft PR are its only GitHub writes (`prompts/build/build-item.md`). `report-day` takes the day to report on — a date, a weekday name, `yesterday`, or nothing for today — plus anything else worth telling it, such as the meetings that left no trace on the machine.

Claude Code's command files interpolate them as `$ARGUMENTS`. The skills have no equivalent placeholder — a skill receives the invocation text as written — so each one tells the agent what to look for in the invocation and what to do when it carries nothing.
