#!/usr/bin/env bash
#
# sanitize.sh — the reverse of deploy-reviews.sh.
#
# deploy-reviews.sh renders committed sources into deploy/ with {{HOME}} replaced
# by a real path. This script takes the other direction: it reads the files in
# deploy/, swaps the real home path back to the {{HOME}} placeholder, and writes
# the result over the committed sources, ready for review and commit.
#
#   sources (committed)             deploy/ (gitignored, real paths)
#   prompts/review/*.md       --->  deploy/prompts/review/*.md      deploy-reviews.sh
#   commands/claude/*.md      <---  deploy/commands/claude/*.md     sanitize.sh
#   commands/skills/*/SKILL.md <--> deploy/commands/skills/*/SKILL.md
#   bin/*                     <-->  deploy/bin/*
#
# The point is that deploy/ is what actually runs. Edit a prompt there, run a real
# review against it, and once it works, bring the tested version back here without
# hand-editing paths and without risking a real home path reaching git history.
#
# The client's names go back to their {{CLIENT_...}} placeholders the same way, in
# prompts only, from the values the render recorded in deploy/, else from
# ~/.config/pit-crew/.env. A prompt rendered as a stop notice, because its values
# were missing, has nothing to bring back and is skipped.
#
# Usage:
#   scripts/sanitize.sh              # sanitize deploy/ back over the sources
#   scripts/sanitize.sh --dry-run    # report what would change, write nothing
#   scripts/sanitize.sh --force      # proceed even if the sources are dirty
#   HOME_SUBSTITUTE=/Users/other scripts/sanitize.sh
#
# Exit codes: 0 nothing pending or changes applied; 1 error; 2 bad usage;
# 3 --dry-run found pending changes.
#
# This does not run `git add`. Read the diff first: the substitution is textual,
# and a wrong replacement here is exactly the leak this repo exists to prevent.
#
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
deploy_dir="${DEPLOY_DIR:-$repo_root/deploy}"

dry_run=0
force=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    --force)   force=1 ;;
    -h|--help) sed -n '2,34p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "error: unknown argument: $arg" >&2; exit 2 ;;
  esac
done

# The path being replaced. Must match whatever deploy-reviews.sh substituted in.
home_substitute="${HOME_SUBSTITUTE:-$HOME}"
case "$home_substitute" in
  */) home_substitute="${home_substitute%/}" ;;
esac

# This script replaces every occurrence of $home_substitute with a placeholder.
# A short or empty value would rewrite huge amounts of unrelated text -- HOME=/
# would turn every path separator in every file into {{HOME}}. Refuse outright
# rather than corrupt the sources.
if [[ -z "$home_substitute" ]]; then
  echo "error: HOME is empty and HOME_SUBSTITUTE was not set; nothing to replace." >&2
  exit 1
fi
if [[ "$home_substitute" != /* || ${#home_substitute} -lt 4 ]]; then
  echo "error: refusing to treat '$home_substitute' as a home directory --" >&2
  echo "       it must be absolute and more than a few characters." >&2
  exit 1
fi
case "$home_substitute" in
  *[\|\\]*)
    echo "error: path contains | or \\, which sed cannot use here: $home_substitute" >&2
    exit 1
    ;;
esac

if [[ ! -d "$deploy_dir" ]]; then
  echo "error: no deploy directory at $deploy_dir" >&2
  echo "       run scripts/deploy-reviews.sh first, then edit the files there." >&2
  exit 1
fi

# shellcheck source=scripts/client-env.sh
. "$repo_root/scripts/client-env.sh"
client_load "$deploy_dir/$client_record_name"
client_render_args
client_restore_args

hash_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

# Two prompts cannot be brought back, and both are found before anything is written.
# One was edited as a stop notice: writing it over the source would replace the
# prompt with the notice, and skipping it would lose the edit. The other holds the
# client's real names with no value known to turn back, so its names would go
# straight into the sources.
while IFS= read -r f; do
  rel="${f#"$deploy_dir"/}"
  if client_is_stop "$f"; then
    if [[ -f "$deploy_dir/.manifest" ]] && ! grep -qxF "$(hash_file "$f") $rel" "$deploy_dir/.manifest"; then
      echo "error: $rel was rendered as a stop notice and then edited." >&2
      echo "       A notice cannot be brought back. Make the change in the source instead," >&2
      echo "       then render over the notice. Nothing has been written." >&2
      exit 1
    fi
  elif [[ -f "$repo_root/$rel" && -n "$(client_missing "$repo_root/$rel")" ]]; then
    echo "error: $rel holds client values that cannot be turned back into placeholders." >&2
    echo "       Missing from $client_env_file:" >&2
    for key in $(client_missing "$repo_root/$rel"); do
      echo "         $key: $(client_problem "$key")" >&2
    done
    echo "       Nothing has been written." >&2
    exit 1
  fi
done < <(find "$deploy_dir/prompts" -type f -name '*.md' 2>/dev/null | sort)

# Applying would overwrite the sources. That is recoverable through git only if
# the sources are committed, so uncommitted work in them blocks the run -- but
# only when there is actually something to write. Checking up front would refuse
# runs that would not overwrite anything at all, including the common case where
# the trees already agree and this script is just refreshing the manifest.
sources_checked=0
ensure_sources_clean() {
  [[ "$sources_checked" -eq 0 ]] || return 0
  sources_checked=1
  [[ "$dry_run" -eq 0 && "$force" -eq 0 ]] || return 0
  if ! git -C "$repo_root" diff --quiet -- prompts commands bin 2>/dev/null; then
    echo "error: prompts/, commands/, or bin/ has uncommitted changes." >&2
    echo "       Sanitizing would overwrite them with the deploy/ versions." >&2
    echo "       Commit or stash them first, or re-run with --force." >&2
    exit 1
  fi
}

echo "repo:       $repo_root"
echo "deploy dir: $deploy_dir"
echo "$home_substitute -> {{HOME}}"
if [[ "${#client_restore[@]}" -gt 0 ]]; then
  echo "client values -> {{CLIENT_*}}"
else
  echo "client values: none known, so none are turned back"
fi
[[ "$dry_run" -eq 1 ]] && echo "mode:       dry run (nothing will be written)"
echo

# deploy/ and the sources agree once this script finishes -- whether it wrote
# anything or found nothing to bring back. Either way a render would reproduce
# what is already there, so refresh deploy-reviews.sh's manifest to say so.
# Without this it keeps seeing pre-sanitize hashes and refuses to run, blocking
# on edits that have in fact already been preserved.
refresh_manifest() {
  [[ -f "$deploy_dir/.manifest" ]] || return 0
  local f
  : > "$deploy_dir/.manifest"
  while IFS= read -r f; do
    echo "$(hash_file "$f") ${f#"$deploy_dir"/}" >> "$deploy_dir/.manifest"
  done < <(find "$deploy_dir" -type f ! -name .manifest | sort)
  echo "Render manifest refreshed; deploy/ and the sources are in sync."
}

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

changed=0
unchanged=0
added=0

# Walks whatever is in deploy/, at any depth, so a new prompt family added to
# the live copy comes back to the sources without this script being taught about
# it. Mirrors deploy-reviews.sh, which renders the same way.
sanitize_tree() {
  local root="$1" pattern="${2:-*.md}" f rel staged render
  render=(-e "s|{{HOME}}|$home_substitute|g")
  if [[ "$root" == "prompts" && "${#client_restore[@]}" -gt 0 ]]; then
    render+=("${client_render[@]}")
  fi
  [[ -d "$deploy_dir/$root" ]] || return 0
  while IFS= read -r f; do
    rel="${f#"$deploy_dir"/}"
    if [[ "$root" == "prompts" ]] && client_is_stop "$f"; then
      echo "  - $rel (stop notice, nothing to bring back)"
      continue
    fi
    # A source that renders to exactly this file has nothing to take from it. Asked
    # before sanitizing, because two placeholders can share one value, and turning
    # that value back could then name the other one.
    if [[ -f "$repo_root/$rel" ]] && sed "${render[@]}" "$repo_root/$rel" | cmp -s - "$f"; then
      unchanged=$((unchanged + 1))
      continue
    fi
    # Stage under the full relative path, not the basename: the skill trees are
    # <name>/SKILL.md, so a dozen files share one basename and staging by it
    # would have them overwrite each other.
    staged="$tmp_dir/$rel"
    mkdir -p "$(dirname "$staged")"

    sed "s|$home_substitute|{{HOME}}|g" "$f" > "$staged"
    if [[ "$root" == "prompts" && "${#client_restore[@]}" -gt 0 ]]; then
      sed -E "${client_restore[@]}" "$staged" > "$staged.client"
      mv "$staged.client" "$staged"
    fi

    # Prove the round trip before trusting it: re-rendering what we just produced
    # must reproduce the deploy file byte for byte. If it does not, the file held
    # something this simple substitution cannot represent -- a literal {{HOME}},
    # say -- and writing it over the source would silently change meaning.
    if ! sed "${render[@]}" "$staged" | cmp -s - "$f"; then
      echo "error: round trip failed for $rel" >&2
      echo "       sanitizing then re-rendering does not reproduce the original." >&2
      echo "       Inspect that file by hand; nothing has been written." >&2
      exit 1
    fi

    if [[ ! -e "$repo_root/$rel" ]]; then
      echo "  + $rel (new)"
      added=$((added + 1))
    elif cmp -s "$staged" "$repo_root/$rel"; then
      unchanged=$((unchanged + 1))
      continue
    else
      echo "  M $rel"
      changed=$((changed + 1))
    fi

    if [[ "$dry_run" -eq 0 ]]; then
      ensure_sources_clean
      mkdir -p "$repo_root/$(dirname "$rel")"
      cp "$staged" "$repo_root/$rel"
      # Keep an executable executable, for the same reason deploy-reviews.sh does.
      [[ -x "$f" ]] && chmod 755 "$repo_root/$rel"
    fi
  done < <(find "$deploy_dir/$root" -type f -name "$pattern" | sort)
}

sanitize_tree "prompts"
sanitize_tree "commands"
sanitize_tree "bin" "*"

if [[ $((changed + added)) -eq 0 ]]; then
  echo "  (nothing to bring back -- sources already match deploy/)"
  echo
  echo "$unchanged file(s) checked, 0 changed."
  # Not on a dry run: a dry run must leave every trace of state alone.
  [[ "$dry_run" -eq 1 ]] || refresh_manifest
  exit 0
fi

echo
echo "$((changed + added)) file(s) to update, $unchanged unchanged."

if [[ "$dry_run" -eq 1 ]]; then
  echo
  echo "Dry run: nothing written. Re-run without --dry-run to apply."
  # Exit 3, not 0: a dry run that found pending changes is a distinct outcome,
  # and deploy-reviews.sh checks for exactly this before overwriting deploy/.
  exit 3
fi

# Last line of defence. If a real path survived into the sources, it is one
# commit away from being permanent.
if grep -rl "$home_substitute" "$repo_root/prompts" "$repo_root/commands" "$repo_root/bin" >/dev/null 2>&1; then
  echo >&2
  echo "error: a real home path remains in the sources after sanitizing:" >&2
  grep -rl "$home_substitute" "$repo_root/prompts" "$repo_root/commands" "$repo_root/bin" >&2
  echo "       DO NOT COMMIT. Fix these before going further." >&2
  exit 1
fi

echo "No real home path remains in the sources."

# The same for the client's names, as they are written in the .env or the record. A
# two- or three-letter value is matched as a whole word, and a ticket prefix that short
# only as written, since in lowercase it can be an ordinary variable name. pnpm check, in pit-view/,
# reads every tracked file and also catches the names spelled another way.
for key in $client_keys; do
  value="$(client_value "$key")"
  [[ -n "$value" ]] || continue
  match=(-rlFi)
  if [[ "${#value}" -lt 4 ]]; then match=(-rlFwi); fi
  if [[ "${#value}" -lt 4 && "$key" == CLIENT_TICKET_PREFIX ]]; then match=(-rlFw); fi
  if grep "${match[@]}" -e "$value" "$repo_root/prompts" "$repo_root/commands" "$repo_root/bin" >/dev/null 2>&1; then
    echo >&2
    echo "error: the value of $key remains in the sources after sanitizing:" >&2
    grep "${match[@]}" -e "$value" "$repo_root/prompts" "$repo_root/commands" "$repo_root/bin" >&2
    echo "       DO NOT COMMIT. Fix these before going further." >&2
    exit 1
  fi
done
if [[ "${#client_restore[@]}" -gt 0 ]]; then
  echo "No client value remains in the sources."
else
  echo "No client values are known, so the sources were NOT checked for them."
fi

refresh_manifest

echo
echo "Next:"
echo "  git -C $repo_root diff -- prompts commands bin   # review before committing"
echo "  git -C $repo_root add -A && git commit"
echo
echo "deploy/ and the sources now match, so there is no need to re-run"
echo "deploy-reviews.sh unless you change the sources directly."
