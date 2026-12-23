#!/usr/bin/env bash
#
# test-deploy-reviews.sh — exercise deploy-reviews.sh, and sanitize.sh's client
# names, against a throwaway home.
#
# Every run points HOME, HOME_SUBSTITUTE, DEPLOY_DIR and BACKUP_DIR into a fresh
# temporary directory, so nothing real is read or written: not ~/agents, not any
# agent's commands, not this checkout's deploy/ or backups/. Only the sources are
# read from the repo. The temporary directories are removed on exit.
#
# Covers the four states of ~/agents/prompts and ~/agents/bin (missing, linked
# here, linked elsewhere or dangling, a real file or directory), each with and
# without --install, plus idempotence and the behavior that predates linking. Then
# the client's names, all invented: filled, missing, partly filled, and left as the
# example has them, and the way back through sanitize.sh, which writes to its own
# checkout's sources and so runs in a copy of this one.
#
# Usage:
#   scripts/test-deploy-reviews.sh
#
# Exit codes: 0 every check passed; 1 at least one failed.
#
# shellcheck disable=SC2016  # the prompts' backticks, matched literally
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
script="$repo_root/scripts/deploy-reviews.sh"

# Overrides from the caller's environment would send installs somewhere real.
unset HOME_SUBSTITUTE DEPLOY_DIR BACKUP_DIR COMMANDS_TARGET PIT_CREW_ENV \
  CLAUDE_COMMANDS_TARGET HERMES_SKILLS_TARGET CODEX_SKILLS_TARGET AGY_SKILLS_TARGET

tmp="${TMPDIR:-/tmp}"
scratch="$(mktemp -d "${tmp%/}/test-deploy-reviews.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT

failures=0
checks=0
case_name=""
root="" home="" out="" err="" status=0

# client_env <line>... -- write the current case's .env.
client_env() {
  mkdir -p "$home/.config/pit-crew"
  printf '%s\n' "$@" > "$home/.config/pit-crew/.env"
}

# An invented client, with characters sed would misread: & | . / and quotes.
fill_client_env() {
  client_env "# invented" "CLIENT_NAME=Quill Harbor" "CLIENT_CODE=QH" "CLIENT_COMPANY=\"Quill & Sons | Co.\"" \
    "CLIENT_REPO=Quill-Harbor/lantern" "CLIENT_PROJECT='Tidal Planner III'" "CLIENT_TICKET_PREFIX=QHX"
}

# fresh_case <name> -- a new empty root with a home that has Claude Code only, and
# a filled .env.
fresh_case() {
  case_name="$1"
  root="$scratch/$(printf '%s' "$1" | tr -c 'A-Za-z0-9' '-')"
  home="$root/home"
  mkdir -p "$home/.claude"
  fill_client_env
  echo "case: $case_name"
}

# run [args...] -- run the script in the current case's root.
run() {
  status=0
  HOME="$home" HOME_SUBSTITUTE="$home" DEPLOY_DIR="$root/deploy" BACKUP_DIR="$root/backups" \
    "$script" "$@" > "$root/out" 2> "$root/err" || status=$?
  out="$(cat "$root/out")"
  err="$(cat "$root/err")"
}

pass() { checks=$((checks + 1)); }
fail() {
  checks=$((checks + 1))
  failures=$((failures + 1))
  echo "  FAIL: $*"
  echo "    --- stdout ---"; sed 's/^/    /' "$root/out"
  echo "    --- stderr ---"; sed 's/^/    /' "$root/err"
}

expect_status() {
  if [[ "$status" -eq "$1" ]]; then pass; else fail "exit $status, expected $1"; fi
}
expect_out()     { if grep -qF -- "$1" <<< "$out"; then pass; else fail "stdout lacks: $1"; fi; }
expect_err()     { if grep -qF -- "$1" <<< "$err"; then pass; else fail "stderr lacks: $1"; fi; }
expect_no_out()  { if grep -qF -- "$1" <<< "$out"; then fail "stdout has: $1"; else pass; fi; }
expect_err_empty() { if [[ -z "$err" ]]; then pass; else fail "stderr not empty"; fi; }

# expect_linked <name> -- home/agents/<name> is a symlink resolving into deploy/.
expect_linked() {
  local l="$home/agents/$1"
  if [[ -L "$l" && "$(cd -P "$l" && pwd -P)" == "$(cd -P "$root/deploy/$1" && pwd -P)" ]]; then
    pass
  else
    fail "$l is not a symlink to $root/deploy/$1"
  fi
}

# expect_points <name> <target> -- the link text is exactly <target> (untouched).
expect_points() {
  local l="$home/agents/$1"
  if [[ -L "$l" && "$(readlink "$l")" == "$2" ]]; then pass; else fail "$l no longer points at $2"; fi
}

expect_installed() {
  if [[ -f "$home/.claude/commands/review-pr.md" ]]; then pass; else fail "commands were not installed"; fi
}

# --- 1. Missing ------------------------------------------------------------

fresh_case "missing, without --install"
run
expect_status 0
expect_out "file(s) rendered, no placeholders remaining."
expect_out "Commands were rendered but NOT installed."
expect_out "Note: $home/agents/prompts does not exist; --install links it to $root/deploy/prompts."
expect_out "Note: $home/agents/bin does not exist; --install links it to $root/deploy/bin."
expect_no_out "ln -sfn"
if [[ ! -e "$home/agents" ]]; then pass; else fail "$home/agents was created without --install"; fi

fresh_case "missing, with --install"
run --install
expect_status 0
expect_err_empty
expect_installed
expect_linked prompts
expect_linked bin
expect_out "linked:     $home/agents/prompts -> $root/deploy/prompts"
expect_out "linked:     $home/agents/bin -> $root/deploy/bin"
expect_out "Undo: remove the link(s) this run created with"
expect_out "  rm $home/agents/prompts"
expect_out "  rm $home/agents/bin"

# --- 2. Already linked here, and idempotence ---------------------------------

echo "case: linked here, second --install run (same root)"
run --install
expect_status 0
expect_err_empty
expect_linked prompts
expect_linked bin
expect_no_out "linked:"
expect_no_out "Note:"
expect_no_out "remove the link"
expect_out "Undo: restore what this run replaced with"
expect_out "cp -R $root/backups/"

echo "case: linked here, without --install (same root)"
run
expect_status 0
expect_err_empty
expect_no_out "Note:"
expect_linked prompts

fresh_case "linked here through another route to the same directory"
run
ln -s "$root" "$root/alias"
mkdir -p "$home/agents"
ln -s "$root/alias/deploy/prompts" "$home/agents/prompts"
ln -s "$root/alias/deploy/bin" "$home/agents/bin"
run --install
expect_status 0
expect_err_empty
expect_points prompts "$root/alias/deploy/prompts"
expect_no_out "linked:"

# --- 3. A symlink elsewhere, or dangling ---------------------------------------

fresh_case "linked elsewhere, without --install"
mkdir -p "$home/agents" "$root/other/prompts"
ln -s "$root/other/prompts" "$home/agents/prompts"
ln -s "$root/gone/bin" "$home/agents/bin"
run
expect_status 0
expect_out "Note: $home/agents/prompts is a symlink to $root/other/prompts, not to this render."
expect_out "Note: $home/agents/bin is a symlink to $root/gone/bin, which does not exist."
expect_out "ln -sfn $root/deploy/prompts $home/agents/prompts"
expect_points prompts "$root/other/prompts"
expect_points bin "$root/gone/bin"

echo "case: linked elsewhere, with --install (same root)"
run --install
expect_status 1
expect_installed
expect_err "error: $home/agents/prompts is a symlink to $root/other/prompts, not to this render."
expect_err "error: $home/agents/bin is a symlink to $root/gone/bin, which does not exist."
expect_err "  ln -sfn $root/deploy/prompts $home/agents/prompts"
expect_err "  ln -sfn $root/deploy/bin $home/agents/bin"
expect_err "error: 2 link(s) under $home/agents need fixing by hand"
expect_err "the install is NOT"
expect_points prompts "$root/other/prompts"
expect_points bin "$root/gone/bin"
expect_no_out "remove the link"

# --- 4. A real file or directory ------------------------------------------------

fresh_case "real directory and file, without --install"
mkdir -p "$home/agents/prompts"
echo keep > "$home/agents/prompts/mine.md"
echo keep > "$home/agents/bin"
run
expect_status 0
expect_out "Note: $home/agents/prompts is a real directory, not a symlink to this render."
expect_out "Note: $home/agents/bin is a real file, not a symlink to this render."

echo "case: real directory and file, with --install (same root)"
run --install
expect_status 1
expect_installed
expect_err "error: $home/agents/prompts is a real directory, not a symlink to this render."
expect_err "error: $home/agents/bin is a real file, not a symlink to this render."
expect_err "  mv $home/agents/prompts $home/agents/prompts.bak-"
expect_err "  ln -s $root/deploy/prompts $home/agents/prompts"
expect_err "the install is NOT"
if [[ -d "$home/agents/prompts" && ! -L "$home/agents/prompts" && -f "$home/agents/prompts/mine.md" ]]; then pass; else fail "real prompts directory was changed"; fi
if [[ ! -e "$home/agents/prompts/prompts" ]]; then pass; else fail "a link was created inside the real directory"; fi
if [[ -f "$home/agents/bin" && ! -L "$home/agents/bin" && "$(cat "$home/agents/bin")" == keep ]]; then pass; else fail "real bin file was changed"; fi

echo "case: one fixed by hand, rerun links the other (same root)"
rm "$home/agents/bin"
run --install
expect_status 1
expect_linked bin
expect_err "error: 1 link(s) under $home/agents need fixing by hand"

fresh_case "agents itself is a file, with --install"
echo keep > "$home/agents"
run --install
expect_status 1
expect_installed
expect_err "error: $home/agents exists but is not a directory"
if [[ -f "$home/agents" && "$(cat "$home/agents")" == keep ]]; then pass; else fail "$home/agents was changed"; fi

# --- Behavior that predates linking ---------------------------------------------

fresh_case "unknown argument"
run --bogus
expect_status 2
expect_err "error: unknown argument: --bogus"

fresh_case "explicit agent that is absent"
run --install=codex
expect_status 1
expect_err "error: codex was named explicitly"
if [[ ! -e "$root/deploy" && ! -e "$home/agents" ]]; then pass; else fail "files were written before the refusal"; fi

fresh_case "agy installs the shared skills beside its own, and only when it is there"
mkdir -p "$home/.gemini/config/skills/owner-skill"
echo own > "$home/.gemini/config/skills/owner-skill/SKILL.md"
run --install=agy
expect_status 0
if [[ -f "$home/.gemini/config/skills/review-pr/SKILL.md" ]]; then pass; else fail "agy's review-pr skill was not installed"; fi
if grep -qF "$home/agents/prompts/review/review-pr.md" "$home/.gemini/config/skills/review-pr/SKILL.md"; then pass; else fail "agy's skill does not name the rendered prompt"; fi
if [[ "$(cat "$home/.gemini/config/skills/owner-skill/SKILL.md")" == own ]]; then pass; else fail "agy's own skill was touched"; fi
if [[ ! -e "$home/.claude/commands/review-pr.md" ]]; then pass; else fail "--install=agy installed for Claude too"; fi

fresh_case "explicit agy that is absent"
run --install=agy
expect_status 1
expect_err "error: agy was named explicitly"

fresh_case "hand-edited deploy/ is refused"
run --install
echo edit >> "$root/deploy/prompts/review/review-pr.md"
run --install
expect_status 1
expect_err "error: deploy/ has been edited since it was last rendered."
if grep -q '^edit$' "$root/deploy/prompts/review/review-pr.md"; then pass; else fail "the hand edit was discarded"; fi

# --- The client's names ----------------------------------------------------------

day="prompts/report/timesheet-day.md"
week="prompts/report/timesheet-week.md"
# has_text <file> <text> / lacks_text <file> <text>, under the case's root.
has_text()   { if grep -qF -- "$2" "$root/$1"; then pass; else fail "$1 lacks: $2"; fi; }
lacks_text() { if grep -qF -- "$2" "$root/$1"; then fail "$1 has: $2"; else pass; fi; }

fresh_case "a filled .env reaches the timesheet prompts"
run
expect_status 0
expect_err_empty
has_text "deploy/$day" 'The default client is `QH` (Quill Harbor) and the default project is `Tidal Planner III`.'
has_text "deploy/$day" '`Quill-Harbor/lantern` and its local clones'
has_text "deploy/$day" '`Quill & Sons | Co. - Tidal Planner III` for the default project'
has_text "deploy/$day" '(`QHX-'
has_text "deploy/$week" '`Quill & Sons | Co. - Tidal Planner III`'
expect_no_out "Quill"

fresh_case "no .env: the timesheet prompts stop, everything else renders"
rm "$home/.config/pit-crew/.env"
run --install
expect_status 0
expect_installed
expect_linked prompts
expect_err "warning: client values are missing"
expect_err "$day"
expect_err "$week"
expect_err "CLIENT_CODE: not set"
for f in "$day" "$week"; do
  has_text "deploy/$f" "# Stop: this prompt is not set up"
  has_text "deploy/$f" '- `CLIENT_PROJECT`: not set'
  has_text "deploy/$f" "$home/.config/pit-crew/.env"
  lacks_text "deploy/$f" "Example Freight"
  lacks_text "deploy/$f" "{{"
done
has_text "deploy/$day" '- `CLIENT_CODE`: not set'
lacks_text "deploy/$week" "CLIENT_CODE"
has_text "deploy/prompts/report/report-day.md" "$home/agents"

echo "case: the .env filled in afterward (same root)"
fill_client_env
run --install
expect_status 0
expect_err_empty
lacks_text "deploy/$day" "# Stop"
has_text "deploy/$day" "Quill Harbor"

fresh_case "a partly filled .env stops only the prompts that need more"
client_env "CLIENT_COMPANY=Quill & Sons" "CLIENT_PROJECT=Tidal Planner III" "CLIENT_NAME="
run
expect_status 0
has_text "deploy/$week" "Quill & Sons - Tidal Planner III"
has_text "deploy/$day" "# Stop"
lacks_text "deploy/$day" "Quill"
expect_err "CLIENT_NAME: not set"

fresh_case "the example copied as it is never reaches a prompt"
cp "$repo_root/.env.example" "$home/.config/pit-crew/.env"
run
expect_status 0
has_text "deploy/$day" '- `CLIENT_CODE`: still the made-up value from .env.example'
has_text "deploy/$week" "# Stop"
if grep -rqiE 'example[ -]?freight' "$root/deploy"; then fail "the made-up client was rendered"; else pass; fi

fresh_case "a .env beside deploy/ is reported, not read"
rm "$home/.config/pit-crew/.env"
echo "CLIENT_NAME=Quill Harbor" > "$root/.env"
run
expect_status 0
expect_err "warning: $root/.env is not read."
has_text "deploy/$day" '- `CLIENT_NAME`: not set'

# --- And back, through sanitize.sh -------------------------------------------------

# copy_case <name> -- a fresh case holding a committed copy of the scripts and
# sources, whose own deploy/ is rendered.
copy_case() {
  fresh_case "$1"
  mkdir -p "$root/repo"
  cp -R "$repo_root/prompts" "$repo_root/commands" "$repo_root/bin" "$repo_root/scripts" "$repo_root/.env.example" "$root/repo/"
  git -C "$root/repo" init --quiet
  git -C "$root/repo" add prompts commands bin scripts .env.example
  git -C "$root/repo" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit --quiet -m start
}
# in_copy <script> [args...] -- run one of the copy's scripts in its home.
in_copy() {
  local name="$1"
  shift
  status=0
  HOME="$home" "$root/repo/scripts/$name" "$@" > "$root/out" 2> "$root/err" || status=$?
  out="$(cat "$root/out")"
  err="$(cat "$root/err")"
}
expect_sources_clean() {
  if git -C "$root/repo" diff --quiet; then pass; else fail "the sources changed"; fi
}

copy_case "an edit made in deploy/ comes back with its placeholders"
in_copy deploy-reviews.sh
expect_status 0
in_copy sanitize.sh --dry-run
expect_status 0
expect_out "0 changed."
printf '%s\n' 'New: Quill Harbor, `Quill-Harbor/lantern`, QH QH, QHX-7, Quill & Sons | Co. - Tidal Planner III, AQHB.' >> "$root/repo/deploy/$day"
in_copy sanitize.sh
expect_status 0
expect_out "No client value remains in the sources."
has_text "repo/$day" 'New: {{CLIENT_NAME}}, `{{CLIENT_REPO}}`, {{CLIENT_CODE}} {{CLIENT_CODE}}, {{CLIENT_TICKET_PREFIX}}-7, {{CLIENT_COMPANY}} - {{CLIENT_PROJECT}}, AQHB.'
if [[ "$(git -C "$root/repo" diff --numstat)" == "1"$'\t'"0"$'\t'"$day" ]]; then pass; else fail "more than the one line changed"; fi

copy_case "the values rendered are turned back even after the .env is gone"
in_copy deploy-reviews.sh
rm "$home/.config/pit-crew/.env"
echo "Again: Quill Harbor." >> "$root/repo/deploy/$day"
in_copy sanitize.sh
expect_status 0
has_text "repo/$day" 'Again: {{CLIENT_NAME}}.'

copy_case "values nothing knows are refused before anything is written"
in_copy deploy-reviews.sh
rm "$home/.config/pit-crew/.env" "$root/repo/deploy/.client-values"
echo "An edit." >> "$root/repo/deploy/$day"
in_copy sanitize.sh
expect_status 1
expect_err "error: $day holds client values that cannot be turned back"
expect_sources_clean

copy_case "a stop notice is never brought back over its prompt"
rm "$home/.config/pit-crew/.env"
in_copy deploy-reviews.sh
echo "An edit." >> "$root/repo/deploy/prompts/report/report-day.md"
in_copy sanitize.sh
expect_status 0
expect_out "  - $day (stop notice, nothing to bring back)"
if git -C "$root/repo" diff --quiet -- "$day" "$week"; then pass; else fail "a stop notice replaced a prompt"; fi
has_text "repo/prompts/report/report-day.md" "An edit."
in_copy deploy-reviews.sh
expect_status 0
echo "An edit." >> "$root/repo/deploy/$day"
git -C "$root/repo" checkout --quiet -- .
in_copy sanitize.sh
expect_status 1
expect_err "error: $day was rendered as a stop notice and then edited."
expect_sources_clean

copy_case "two placeholders with one value leave an unedited prompt alone"
client_env "CLIENT_NAME=Quill Harbor" "CLIENT_CODE=QHX" "CLIENT_COMPANY=Quill Harbor" "CLIENT_REPO=Quill-Harbor/lantern" "CLIENT_PROJECT=Tidal Planner III" "CLIENT_TICKET_PREFIX=QHX"
in_copy deploy-reviews.sh
in_copy sanitize.sh --dry-run
expect_status 0

echo
if [[ "$failures" -eq 0 ]]; then
  echo "$checks check(s) passed."
else
  echo "$failures of $checks check(s) FAILED."
  exit 1
fi
