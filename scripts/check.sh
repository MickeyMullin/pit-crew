#!/bin/sh
#
# check.sh — every check this repository has, in one command.
#
# Run it before committing. Night Crew runs it too, on the exact commit it is
# about to land. Every part runs even when an earlier one failed, and any failure
# fails the check. It reads the sources and writes only to temporary folders, so
# nothing deployed or installed changes.
#
#   home-path     no tracked file holds a real home path
#   client-names  no tracked file holds one of the client's names
#   tests         test/*.test.mts: the prompts, their commands, and bin/
#   deploy        scripts/test-deploy-reviews.sh, about a minute
#   shell         shellcheck on the scripts; skipped, and said so, when it is not
#                 installed
#
# Needs git and Node 26 or later, and nothing installed beyond them.
#
# Usage:
#   scripts/check.sh
#
# Exit codes: 0 every part passed or was skipped; 1 at least one failed.
set -eu
cd "$(dirname "$0")/.."

failed=''
part() {
  name=$1
  shift
  if "$@"; then echo "check: $name passed"; else failed="$failed $name"; echo "check: $name FAILED" >&2; fi
}

# git grep gives 1 when nothing matched and more than 1 when it could not look,
# which is no pass.
home_path() {
  if [ "${HOME:-/}" = / ]; then echo 'HOME is not set, so there is no home path to look for' >&2; return 1; fi
  code=0
  git grep -IlF -e "$HOME" -- . || code=$?
  if [ "$code" -eq 0 ]; then echo 'a real home path is in the files above: write {{HOME}} in a source, ~ in a document' >&2; fi
  [ "$code" -eq 1 ]
}

part home-path home_path
part client-names node scripts/client-names.mts
part tests node --test 'test/*.test.mts'
part deploy scripts/test-deploy-reviews.sh
if command -v shellcheck >/dev/null 2>&1; then
  part shell shellcheck -x scripts/*.sh bin/tandem-secondary
else
  echo 'check: shell SKIPPED: shellcheck is not installed' >&2
fi

if [ -n "$failed" ]; then
  echo "check: failed:$failed" >&2
  exit 1
fi
echo 'check: every part passed'
