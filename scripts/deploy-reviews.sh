#!/usr/bin/env bash
#
# deploy-reviews.sh — render the sanitized sources into a runnable local copy.
#
# Everything committed to this repo uses the literal placeholder {{HOME}} instead of
# a real home directory path, so no machine-specific path ever enters git history.
# Nothing reading those files expands {{HOME}} on its own: Claude Code does not
# expand placeholders, shell variables, or ~ inside command files, and an agent
# reading a prompt treats the path as literal text. Substitution therefore has to
# happen ahead of time, which is what this script does.
#
# Sources (committed)          ->  Output (local only, gitignored)
#   prompts/review/*.md        ->  deploy/prompts/review/*.md
#   commands/claude/*.md       ->  deploy/commands/claude/*.md
#   commands/skills/*/SKILL.md ->  deploy/commands/skills/*/SKILL.md
#   bin/*                      ->  deploy/bin/*   (executables keep their mode)
#
# Usage:
#   scripts/deploy-reviews.sh                  # render into ./deploy
#   scripts/deploy-reviews.sh --install        # also install for every agent found
#   scripts/deploy-reviews.sh --install=codex  # install for named agents only
#   scripts/deploy-reviews.sh --force          # render even if deploy/ has unsanitized edits
#   DEPLOY_DIR=/tmp/x scripts/deploy-reviews.sh
#   HOME_SUBSTITUTE=/Users/other scripts/deploy-reviews.sh
#
# Agents and where each one's commands are installed:
#
#   claude  ~/.claude/commands/<name>.md          CLAUDE_COMMANDS_TARGET
#   hermes  ~/.hermes/skills/pit-crew/<name>/     HERMES_SKILLS_TARGET
#   codex   ~/.codex/skills/<name>/               CODEX_SKILLS_TARGET
#   agy     ~/.gemini/config/skills/<name>/       AGY_SKILLS_TARGET
#
# Claude Code reads a directory of flat markdown slash commands; Hermes, Codex,
# and agy (the Antigravity CLI) all read SKILL.md skill directories, so those
# three share one source tree. A bare
# --install installs for every agent whose directory exists on this machine and
# says which ones it skipped; --install=<agent>[,<agent>] is explicit and fails if
# a named agent is not there.
#
# Anything about to be overwritten is copied into backups/ first -- both the
# outgoing deploy/ tree and, with --install, the commands already installed.
# backups/ is untracked and local; see "Undo" at the end of the run output.
#
# The installed commands find their prompts through ~/agents/prompts, and the
# prompts find their executables through ~/agents/bin; both must be symlinks into
# this render. --install creates either one when it is missing. It never replaces
# anything already there: a symlink pointing elsewhere, or a real file or
# directory in the way, is reported with the command that fixes it, and the run
# exits 1 once everything else is done. Without --install it only reports.
#
# The client's names are placeholders too, {{CLIENT_NAME}} and the rest, filled from
# ~/.config/pit-crew/.env (PIT_CREW_ENV names another file); see .env.example. When
# a prompt needs one that is missing, or still the example's, the prompt is rendered
# as a notice that stops the agent and names what is missing. That is a warning, not
# a failure: everything else renders and the run exits 0.
#
# Exit codes: 0 success; 1 error, including an install left incomplete by a link
# it would not replace; 2 bad usage.
#
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
deploy_dir="${DEPLOY_DIR:-$repo_root/deploy}"

install=0
install_agents=""   # empty with install=1 means "every agent found on this machine"
force=0
for arg in "$@"; do
  case "$arg" in
    --install) install=1 ;;
    --install=*) install=1; install_agents="${arg#--install=}" ;;
    --force)   force=1 ;;
    -h|--help) sed -n '2,58p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "error: unknown argument: $arg" >&2; exit 2 ;;
  esac
done

# shellcheck source=scripts/client-env.sh
. "$repo_root/scripts/client-env.sh"
client_load
client_render_args

# What {{HOME}} becomes. Override to render for a different account or checkout.
home_substitute="${HOME_SUBSTITUTE:-$HOME}"

if [[ -z "$home_substitute" ]]; then
  echo "error: HOME is empty and HOME_SUBSTITUTE was not set; nothing to substitute." >&2
  exit 1
fi

case "$home_substitute" in
  */) home_substitute="${home_substitute%/}" ;;
esac

# The substitution is applied with sed using | as the delimiter, so a replacement
# containing | or a backslash would corrupt the output rather than fail loudly.
case "$home_substitute" in
  *[\|\\]*)
    echo "error: substitution path contains | or \\, which sed cannot use here: $home_substitute" >&2
    exit 1
    ;;
esac

# The agent registry: one line per agent, "name|source|target|form|env".
#
# Installing under $home_substitute rather than $HOME is deliberate. The rendered
# command files contain $home_substitute/agents/prompts/... , so installing them
# into a different account's directory would hand that account commands pointing
# at paths it does not have. The two always match unless an env var overrides one.
#
# form=flat   a directory of *.md slash commands (Claude Code)
# form=skills a directory of <name>/SKILL.md skill directories (Hermes, Codex, agy)
#
# Hermes is namespaced under a pit-crew/ directory because it discovers SKILL.md
# at any depth and treats the directory above a skill as its category -- so the
# extra level both groups these skills and keeps uninstalling them to one `rm -r`.
# Codex takes its skills at the top level, beside its own, so it gets no wrapper,
# and so does agy, which expands /<name> to the global skill of that name.
agents="\
claude|commands/claude|${CLAUDE_COMMANDS_TARGET:-${COMMANDS_TARGET:-$home_substitute/.claude/commands}}|flat|CLAUDE_COMMANDS_TARGET
hermes|commands/skills|${HERMES_SKILLS_TARGET:-$home_substitute/.hermes/skills/pit-crew}|skills|HERMES_SKILLS_TARGET
codex|commands/skills|${CODEX_SKILLS_TARGET:-$home_substitute/.codex/skills}|skills|CODEX_SKILLS_TARGET
agy|commands/skills|${AGY_SKILLS_TARGET:-$home_substitute/.gemini/config/skills}|skills|AGY_SKILLS_TARGET"

agent_field() {
  # agent_field <name> <1-based field>; prints nothing if the agent is unknown.
  printf '%s\n' "$agents" | awk -F'|' -v n="$1" -v f="$2" '$1 == n { print $f }'
}

# An agent counts as present when the PARENT of its target exists: ~/.claude for
# Claude, ~/.hermes/skills for Hermes, ~/.codex for Codex, ~/.gemini/config for agy. The target itself may
# legitimately not exist yet -- it is ours to create -- but its parent is the
# agent's own directory, and creating that would be inventing an install.
agent_present() {
  [[ -d "$(dirname "$(agent_field "$1" 3)")" ]]
}

# Resolve which agents this run installs for, before anything is written -- the
# backup step needs the target list, and an unknown agent name should fail before
# deploy/ is touched rather than after.
selected_agents=""
skipped_agents=""
if [[ "$install" -eq 1 ]]; then
  if [[ -n "$install_agents" ]]; then
    for a in ${install_agents//,/ }; do
      if [[ -z "$(agent_field "$a" 1)" ]]; then
        echo "error: unknown agent '$a'." >&2
        echo "       Known agents: $(printf '%s\n' "$agents" | cut -d'|' -f1 | tr '\n' ' ')" >&2
        exit 2
      fi
      if ! agent_present "$a"; then
        echo "error: $a was named explicitly but $(dirname "$(agent_field "$a" 3)") does not exist." >&2
        echo "       Install $a first, or point $(agent_field "$a" 5) somewhere that exists." >&2
        exit 1
      fi
      selected_agents="$selected_agents $a"
    done
  else
    while IFS='|' read -r name _ _ _ _; do
      [[ -n "$name" ]] || continue
      if agent_present "$name"; then
        selected_agents="$selected_agents $name"
      else
        skipped_agents="$skipped_agents $name"
      fi
    done <<< "$agents"
    if [[ -z "$selected_agents" ]]; then
      echo "error: --install was given but no supported agent was found." >&2
      printf '%s\n' "$agents" | while IFS='|' read -r name _ target _ env; do
        echo "       $name: expected $(dirname "$target")  (override with $env)" >&2
      done
      echo "       Install one, or set its target env var; see --help." >&2
      exit 1
    fi
  fi
fi

echo "repo:       $repo_root"
echo "deploy dir: $deploy_dir"
echo "{{HOME}}   -> $home_substitute"
echo "{{CLIENT_*}} -> values from $client_env_file"
[[ -n "$selected_agents" ]] && echo "installing:$selected_agents"
echo

# Back up whatever is about to be destroyed, before destroying it. deploy/ is
# gitignored and the installed commands live outside the repo, so neither has a
# git safety net -- this directory is the only undo either one gets.
backup_root="${BACKUP_DIR:-$repo_root/backups}"
stamp="$(date +%Y%m%d-%H%M%S)"
backup_dir="$backup_root/$stamp"
backed_up=0

back_up() {
  local src="$1" label="$2"
  [[ -e "$src" ]] || return 0
  mkdir -p "$backup_dir/$label"
  cp -R "$src/." "$backup_dir/$label/" 2>/dev/null || true
  backed_up=$((backed_up + 1))
}

hash_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

# Rendering destroys deploy/. If it holds edits that never made it back to the
# sources, this run would discard them -- and deploy/ is gitignored, so git would
# not have them either.
#
# Comparing deploy/ against the sources is NOT enough to detect that: the trees
# also differ in the ordinary case where a source was edited and deploy/ is
# simply stale, which is exactly what this script is for. A difference alone
# cannot tell which side moved. So each render records the hash of every file it
# wrote, and this check asks a narrower question -- has anything in deploy/
# changed since the render that produced it? Only a hand-edit answers yes.
if [[ -d "$deploy_dir" && "$force" -eq 0 && -f "$deploy_dir/.manifest" ]]; then
  drifted=""
  while read -r recorded rel; do
    [[ -n "$rel" ]] || continue
    if [[ ! -f "$deploy_dir/$rel" ]]; then
      drifted="$drifted  D $rel"$'\n'
    elif [[ "$(hash_file "$deploy_dir/$rel")" != "$recorded" ]]; then
      drifted="$drifted  M $rel"$'\n'
    fi
  done < "$deploy_dir/.manifest"

  if [[ -n "$drifted" ]]; then
    echo "error: deploy/ has been edited since it was last rendered." >&2
    echo "       Rendering would discard those edits." >&2
    echo >&2
    printf '%s' "$drifted" >&2
    echo >&2
    echo "       Keep them:    scripts/sanitize.sh" >&2
    echo "       Discard them: scripts/deploy-reviews.sh --force" >&2
    exit 1
  fi
fi

back_up "$deploy_dir" "deploy"
for a in $selected_agents; do
  back_up "$(agent_field "$a" 3)" "$a-commands"
done

if [[ "$backed_up" -gt 0 ]]; then
  echo "backed up:  $backup_dir"
  echo
fi

# Render into a staging directory and swap it in only once everything has been
# written and checked. deploy/ is what actually runs, so a run interrupted
# halfway -- a SIGPIPE, a full disk, a failed check -- must not be able to leave
# a half-rendered tree behind for an agent to read.
# Staged as a sibling of deploy/, not in TMPDIR: the final mv is then a rename
# within one filesystem, which is atomic. A cross-device mv degrades to a
# copy-then-delete and reintroduces the half-written window this exists to close.
stage_dir="$(mktemp -d "$(dirname "$deploy_dir")/.deploy-stage.XXXXXX")"
trap 'rm -rf "$stage_dir"' EXIT
mkdir -p "$stage_dir"

rendered=0
stopped=""        # prompts rendered as stop notices, one per line
stopped_keys=""   # the values they lack, one per line, repeats included

# Walk the tree rather than naming known directories. New prompt families --
# prompts/document, prompts/release, whatever comes next -- are then picked up
# automatically. Hardcoding the set means a directory nobody remembered to add
# here is silently dropped from deploy/, which is where the live copy lives.
# The text trees hold only Markdown; bin/ holds scripts of any name, so it walks
# every file. An executable source stays executable: sed writes a fresh file with
# the default mode, and a launcher that lost its x bit would fail only when an
# agent tried to run it, mid-review.
render_tree() {
  local root="$1" pattern="${2:-*.md}" f rel missing render
  [[ -d "$repo_root/$root" ]] || return 0
  while IFS= read -r f; do
    rel="${f#"$repo_root"/}"
    mkdir -p "$stage_dir/$(dirname "$rel")"
    # Client values go into prompts only. A command file or an executable holding
    # one keeps its placeholder and fails the check below: neither could carry the
    # stop notice, so neither could be left safe when the value is missing.
    missing=""
    if [[ "$root" == "prompts" ]]; then missing="$(client_missing "$f")"; fi
    if [[ -n "$missing" ]]; then
      # shellcheck disable=SC2086  # a list of keys, one word each
      client_stop_notice $missing > "$stage_dir/$rel"
      stopped="$stopped$rel"$'\n'
      stopped_keys="$stopped_keys$missing"$'\n'
      echo "  $rel (stop notice: client values missing)"
    else
      render=(-e "s|{{HOME}}|$home_substitute|g")
      if [[ "$root" == "prompts" && "${#client_render[@]}" -gt 0 ]]; then render+=("${client_render[@]}"); fi
      sed "${render[@]}" "$f" > "$stage_dir/$rel"
      echo "  $rel"
    fi
    [[ -x "$f" ]] && chmod 755 "$stage_dir/$rel"
    rendered=$((rendered + 1))
  done < <(find "$repo_root/$root" -type f -name "$pattern" | sort)
}

echo "rendered:"
render_tree "prompts"
render_tree "commands"
render_tree "bin" "*"

if [[ "$rendered" -eq 0 ]]; then
  echo "error: no source files found; refusing to report success." >&2
  echo "       deploy/ was left untouched." >&2
  exit 1
fi

# The whole point is that no unsubstituted placeholder survives into something
# that gets run. This check is deliberately generic rather than looking for
# {{HOME}} specifically: a placeholder added later is caught without anyone
# remembering to extend this. Angle brackets are NOT matched here, because the
# prompts use <number>, <owner>, <ref> and friends as their own runtime
# convention -- those are resolved by the agent while it works, and must survive
# deployment untouched. Only {{...}} means "substitute me before this runs".
if grep -rlE '\{\{[A-Za-z0-9_]+\}\}' "$stage_dir" >/dev/null 2>&1; then
  echo >&2
  echo "error: unsubstituted placeholder(s) remain in:" >&2
  grep -rlE '\{\{[A-Za-z0-9_]+\}\}' "$stage_dir" >&2
  echo "       deploy/ was left untouched." >&2
  exit 1
fi

# Keep the client values this render used, for sanitize.sh to turn back.
for key in $client_keys; do
  if [[ -n "$(client_value "$key")" ]]; then echo "$key=$(client_value "$key")"; fi
done > "$stage_dir/$client_record_name"
chmod 600 "$stage_dir/$client_record_name"

# Record what this render produced, so the next run can tell a hand-edited
# deploy/ from one that is merely stale. Paths are relative to deploy/.
manifest="$stage_dir/.manifest"
: > "$manifest"
while IFS= read -r f; do
  rel="${f#"$stage_dir"/}"
  echo "$(hash_file "$f") $rel" >> "$manifest"
done < <(find "$stage_dir" -type f ! -name .manifest | sort)

# Everything rendered and checked. Swap the staged tree in. Rebuilding from
# scratch also drops any file deleted upstream, which a copy-over would keep.
rm -rf "$deploy_dir"
mkdir -p "$(dirname "$deploy_dir")"
mv "$stage_dir" "$deploy_dir"

echo
echo "$rendered file(s) rendered, no placeholders remaining."

if [[ -n "$stopped" ]]; then
  {
    echo
    echo "warning: client values are missing, so these prompts were rendered as notices that"
    echo "         stop the agent. Everything else was rendered as usual."
    printf '%s' "$stopped" | sed 's/^/           /'
    echo "         Missing from $client_env_file:"
    for key in $(printf '%s' "$stopped_keys" | sort -u); do
      echo "           $key: $(client_problem "$key")"
    done
    echo "         Fill them in (.env.example says what each one is), then rerun this script."
  } >&2
fi

# A .env in a checkout is the natural place to put it and the wrong one: the other
# clone would never see it. Say so rather than ignore it in silence.
for stray in "$repo_root/.env" "$(dirname "$deploy_dir")/.env"; do
  if [[ -e "$stray" && ! "$stray" -ef "$client_env_file" ]]; then
    echo >&2
    echo "warning: $stray is not read. The client values come from" >&2
    echo "         $client_env_file; move it there." >&2
    break
  fi
done

# Both installers report through the global $installed rather than by printing a
# count, so the names they list can go straight to the screen as they work.
installed=0

# Install a flat directory of *.md slash commands (Claude Code's form).
install_flat() {
  local src="$1" target="$2" f n
  for f in "$src"/*.md; do
    [[ -e "$f" ]] || continue
    # README.md documents the commands; it is not one of them.
    n="$(basename "$f")"
    [[ "$n" == "README.md" ]] && continue
    cp "$f" "$target/$n"
    echo "  $n"
    installed=$((installed + 1))
  done
}

# Install <name>/SKILL.md skill directories (Hermes's, Codex's, and agy's form). The whole
# directory is copied, not just SKILL.md, so a skill that later grows scripts/ or
# references/ beside it installs without this needing to be taught about them.
install_skills() {
  local src="$1" target="$2" d n
  for d in "$src"/*/; do
    [[ -f "$d/SKILL.md" ]] || continue
    n="$(basename "$d")"
    # Replace rather than merge: a file dropped from a skill upstream must not
    # survive in the installed copy, where nothing would ever remove it.
    rm -rf "${target:?}/$n"
    cp -R "$d" "$target/$n"
    echo "  $n/"
    installed=$((installed + 1))
  done
}

if [[ "$install" -eq 1 ]]; then
  for a in $selected_agents; do
    src="$deploy_dir/$(agent_field "$a" 2)"
    target="$(agent_field "$a" 3)"
    form="$(agent_field "$a" 4)"

    if [[ ! -d "$src" ]]; then
      echo "error: nothing rendered at $src for agent $a." >&2
      exit 1
    fi
    mkdir -p "$target"

    echo
    echo "installing $a into $target"
    installed=0
    if [[ "$form" == "flat" ]]; then
      install_flat "$src" "$target"
    else
      install_skills "$src" "$target"
    fi

    if [[ "$installed" -eq 0 ]]; then
      echo "error: nothing was installed for $a; expected command files in $src." >&2
      exit 1
    fi
    echo "$installed installed for $a."
  done
  if [[ -n "$skipped_agents" ]]; then
    echo
    echo "Not installed (no directory for them on this machine):$skipped_agents"
  fi
else
  echo
  echo "Commands were rendered but NOT installed. Re-run with --install to install"
  echo "them for every agent found here, or --install=<agent> for one:"
  printf '%s\n' "$agents" | while IFS='|' read -r name src target form env; do
    if agent_present "$name"; then
      echo "  $name -> $target"
    else
      echo "  $name -> $target (not found here)"
    fi
  done
fi

# ~/agents/prompts and ~/agents/bin are how anything finds this render: the
# installed commands name $home_substitute/agents/prompts/... by absolute path,
# and the prompts call $home_substitute/agents/bin/... . Each must be a symlink
# into deploy/. With --install a missing one is created, since without it the
# commands just installed cannot find their prompts. Nothing already there is
# ever replaced: a symlink elsewhere may be another checkout's render, and a real
# directory may hold the only copy of someone's work. Those are reported with the
# command that fixes each, and fail the run once everything else is done.
# Without --install the same states are reported and nothing is changed.
agents_dir="$home_substitute/agents"
link_problems=0
links_created=""

# The physical path of a directory, or nothing if it does not resolve to one.
# Comparing these rather than link text means a link written through another
# route to the same directory -- /var vs /private/var, say -- still counts.
resolve_dir() {
  (CDPATH='' cd -P "$1" 2>/dev/null && pwd -P) || true
}

# report <prefix> <line>... -- first line after the prefix, the rest aligned
# under it, so a Note and an error carry identical wording in either mode.
report() {
  local prefix="$1" pad line
  pad="$(printf '%*s' "${#prefix}" '')"
  shift
  echo "$prefix $1"
  shift
  for line in "$@"; do echo "$pad $line"; done
}

# Problems are errors on stderr with --install, where they fail the run, and
# Notes on stdout without it, where nothing was expected to be linked yet.
if [[ "$install" -eq 1 ]]; then
  prefix="error:" fd=2
else
  prefix="Note:" fd=1
fi

for d in prompts bin; do
  link="$agents_dir/$d"
  want="$deploy_dir/$d"
  [[ -d "$want" ]] || continue   # nothing rendered for it, so nothing to link

  if [[ -L "$link" ]]; then
    # Already this render's: nothing to do, and nothing worth saying.
    if [[ "$(resolve_dir "$link")" == "$(resolve_dir "$want")" ]]; then
      continue
    fi
    points_at="$(readlink "$link")"
    if [[ -e "$link" ]]; then
      what="$link is a symlink to $points_at, not to this render."
    else
      what="$link is a symlink to $points_at, which does not exist."
    fi
    echo >&"$fd"
    report "$prefix" "$what" \
      "It may belong to another checkout or render, so it was left alone." \
      "To point it at this render instead:" \
      "  ln -sfn $(printf '%q' "$want") $(printf '%q' "$link")" >&"$fd"
    link_problems=$((link_problems + 1))
  elif [[ -e "$link" ]]; then
    # ln -sfn here would not replace it: onto a real directory it creates a link
    # inside it. And moving or deleting it could lose work, so that is the user's.
    kind="file"
    if [[ -d "$link" ]]; then kind="directory"; fi
    echo >&"$fd"
    report "$prefix" "$link is a real $kind, not a symlink to this render." \
      "It was left untouched. Move it aside yourself, keeping it until you are" \
      "sure nothing in it is needed, then link it:" \
      "  mv $(printf '%q' "$link") $(printf '%q' "$link.bak-$stamp")" \
      "  ln -s $(printf '%q' "$want") $(printf '%q' "$link")" >&"$fd"
    link_problems=$((link_problems + 1))
  elif [[ "$install" -eq 0 ]]; then
    echo
    report "Note:" "$link does not exist; --install links it to $want."
  elif [[ ! -d "$agents_dir" ]] && { [[ -e "$agents_dir" ]] || [[ -L "$agents_dir" ]]; }; then
    echo >&2
    report "error:" "$agents_dir exists but is not a directory, so $d cannot be linked there." \
      "It was left untouched. Move it aside yourself, then rerun with --install." >&2
    link_problems=$((link_problems + 1))
  elif mkdir -p "$agents_dir" && ln -s "$want" "$link"; then
    [[ -n "$links_created" ]] || echo
    echo "linked:     $link -> $want"
    links_created="$links_created$link"$'\n'
  else
    echo >&2
    report "error:" "could not create $link -> $want (see above)." >&2
    link_problems=$((link_problems + 1))
  fi
done

if [[ "$backed_up" -gt 0 ]]; then
  echo
  echo "Undo: restore what this run replaced with"
  echo "  cp -R $backup_dir/deploy/. $deploy_dir/"
  for a in $selected_agents; do
    [[ -d "$backup_dir/$a-commands" ]] || continue
    echo "  cp -R $backup_dir/$a-commands/. $(agent_field "$a" 3)/"
  done
fi
if [[ -n "$links_created" ]]; then
  if [[ "$backed_up" -gt 0 ]]; then
    echo "and remove the link(s) this run created with"
  else
    echo
    echo "Undo: remove the link(s) this run created with"
  fi
  while IFS= read -r l; do
    if [[ -n "$l" ]]; then echo "  rm $(printf '%q' "$l")"; fi
  done <<< "$links_created"
fi

# Without --install a problem is only a Note: nothing was asked to be linked.
if [[ "$install" -eq 1 && "$link_problems" -gt 0 ]]; then
  echo >&2
  echo "error: $link_problems link(s) under $agents_dir need fixing by hand (see above)." >&2
  echo "       Everything else was rendered and installed, but the install is NOT" >&2
  echo "       complete: the commands cannot find what they need until these point" >&2
  echo "       into this render. Fix them, then rerun with --install." >&2
  exit 1
fi
