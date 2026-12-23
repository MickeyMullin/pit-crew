# shellcheck shell=bash disable=SC2034,SC2154  # set for, and by, the scripts that source this
#
# client-env.sh — the client's names, for deploy-reviews.sh and sanitize.sh.
#
# Sourced, never run. This repo is public, so the prompts name the client only as
# {{CLIENT_...}} placeholders, and the real values live in one file outside every
# checkout: ~/.config/pit-crew/.env (PIT_CREW_ENV names another). The render runs
# from two clones, by hand and on a Pit View deploy, and both read that file, so
# there is no second copy to drift. .env.example documents each value.
#
# The file is read as text and never sourced, so nothing in it can run. No
# function here prints a value: messages name the key only.
#
# The caller sets repo_root first. Written for bash 3.2, which macOS ships.

# Every key a prompt may use. CLIENT_OTHER_NAMES is not here: it serves only the
# check in pit-view/scripts/client-names.ts, which keeps its own copy of this list
# (pit-view/test/clientnames.test.ts keeps the two in step).
client_keys="CLIENT_NAME CLIENT_CODE CLIENT_COMPANY CLIENT_REPO CLIENT_PROJECT CLIENT_TICKET_PREFIX"
client_env_file="${PIT_CREW_ENV:-$HOME/.config/pit-crew/.env}"
# The values a render used, kept beside it (deploy/ is gitignored) so sanitize.sh
# turns back exactly what was rendered, even after the .env changed or went away.
client_record_name=".client-values"
# The first line of a prompt rendered without the values it needs.
client_stop_marker="<!-- pit-crew: not set up, client values missing -->"

# client_read <file> <key> -- the key's value in a NAME=value file; last one wins.
client_read() {
  [[ -f "$1" && -r "$1" ]] || return 0
  awk -v key="$2" -v sq="'" '
    { sub(/\r$/, ""); sub(/^[ \t]+/, ""); sub(/^export[ \t]+/, "") }
    /^#/ { next }
    {
      at = index($0, "=")
      if (at == 0) next
      name = substr($0, 1, at - 1); sub(/[ \t]+$/, "", name)
      if (name != key) next
      value = substr($0, at + 1)
      sub(/^[ \t]+/, "", value); sub(/[ \t]+$/, "", value)
      first = substr(value, 1, 1); last = substr(value, length(value), 1)
      if (length(value) > 1 && first == last && (first == "\"" || first == sq)) value = substr(value, 2, length(value) - 2)
      found = value
    }
    END { print found }
  ' "$1"
}

# client_load [record] -- set value_<KEY>, and problem_<KEY> when there is none to
# use. A record's value wins over the .env's. The example's own values count as
# missing: rendered into a live timesheet prompt, they would file hours under a
# client that does not exist, and Skuld would create it.
client_load() {
  local record="${1:-}" key value problem
  for key in $client_keys; do
    value=""
    problem=""
    if [[ -n "$record" ]]; then value="$(client_read "$record" "$key")"; fi
    if [[ -z "$value" ]]; then value="$(client_read "$client_env_file" "$key")"; fi
    if [[ -z "$value" ]]; then
      problem="not set"
    elif [[ "$value" == "$(client_read "$repo_root/.env.example" "$key")" ]]; then
      problem="still the made-up value from .env.example"
    elif [[ "$value" == *"{{"* || "$value" == *"}}"* ]]; then
      problem="not usable, since it holds {{ or }}"
    elif [[ "${#value}" -lt 2 ]]; then
      problem="not usable, since it is a single character"
    fi
    if [[ -n "$problem" ]]; then value=""; fi
    printf -v "value_$key" '%s' "$value"
    printf -v "problem_$key" '%s' "$problem"
  done
}

client_value()   { local name="value_$1";   printf '%s' "${!name}"; }
client_problem() { local name="problem_$1"; printf '%s' "${!name}"; }

# client_used <file> -- the known keys whose placeholder the file holds.
client_used() {
  local key
  for key in $client_keys; do
    if grep -qF "{{$key}}" "$1"; then echo "$key"; fi
  done
}

# client_missing <file> -- those of them with no value to use.
client_missing() {
  local key
  for key in $(client_used "$1"); do
    if [[ -n "$(client_problem "$key")" ]]; then echo "$key"; fi
  done
}

# client_render_args -- set client_render to the sed arguments that write the values
# in. The replacement is escaped, so an & or a | in a company's name is literal.
client_render_args() {
  local key value
  client_render=()
  for key in $client_keys; do
    value="$(client_value "$key")"
    [[ -n "$value" ]] || continue
    value="$(printf '%s' "$value" | sed 's/[\\&|]/\\&/g')"
    client_render+=(-e "s|{{$key}}|$value|g")
  done
}

# client_restore_args -- set client_restore to the sed -E arguments that turn the
# values back into placeholders: longest first, so a name inside a longer one does
# not break it up, and whole words only, so a two-letter code never matches inside
# another word. Each runs twice, since two matches in a row share the character
# between them.
client_restore_args() {
  local key value
  client_restore=()
  while read -r _ key; do
    [[ -n "$key" ]] || continue
    value="$(client_value "$key" | sed 's/[][\\/.*^$+?(){}|]/\\&/g')"
    for _ in 1 2; do
      client_restore+=(-e "s/(^|[^A-Za-z0-9_])$value([^A-Za-z0-9_]|\$)/\\1{{$key}}\\2/g")
    done
  done < <(
    for key in $client_keys; do
      value="$(client_value "$key")"
      if [[ -n "$value" ]]; then echo "${#value} $key"; fi
    done | sort -rn -k1,1
  )
}

# client_stop_notice <missing key>... -- what a prompt says instead of its own text
# when it cannot be rendered. The whole prompt is replaced, so no half-filled step
# is left for an agent to follow.
client_stop_notice() {
  local key
  cat <<EOF
$client_stop_marker

# Stop: this prompt is not set up

Do none of this task, whatever the invocation says. Read no records, write no file, and call no API: above all, file nothing in Skuld, which creates a client or a project it does not know. Do not guess the missing values or take them from another file, an older copy of this prompt, git history, or this conversation, and do not improvise the task from its description.

Tell the user that this prompt was rendered without the values below, and end.

Missing from \`$client_env_file\`:

EOF
  for key in "$@"; do echo "- \`$key\`: $(client_problem "$key")"; done
  cat <<EOF

To fix it, the user copies \`.env.example\` from the pit-crew repository to that path, puts the real values in, and runs \`scripts/deploy-reviews.sh\` again from their development checkout.
EOF
}

# client_is_stop <file> -- whether the file is such a notice.
client_is_stop() { [[ "$(head -n 1 "$1")" == "$client_stop_marker" ]]; }
