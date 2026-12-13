#!/usr/bin/env bash
# Run inside a disposable Linux container with Screen, sudo and either CLI.
set -eu

if (($# == 0)) || [[ $(id -u) != 0 ]]; then
  echo 'Run as root inside a disposable container and pass the Start command.' >&2
  exit 1
fi

fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
account="start-screen-$$"
export START_APP_FOLDER="$fixture/store"
export START_LOG_DIR="$fixture/logs"
export START_DISABLE_AUTO_ISSUE=1 START_DISABLE_LOG_UPLOAD=1
export START_SHADOW_MODE=0 START_DISABLE_SUBSTITUTIONS=1

if getent passwd "$account"; then
  echo 'The fixture account already exists.' >&2
  exit 1
fi

status=0
"$@" --isolated screen --session "$account" --isolated-user "$account" -- \
  'test -t 1 && test "$(id -u)" -ne 0 || exit 13; printf "screen-user:%s\n" "$(id -un)"; exit 7' \
  > "$fixture/stdout" 2> "$fixture/stderr" || status=$?
cat "$fixture/stdout" "$fixture/stderr"
[[ $status == 7 ]]
grep -q "^screen-user:$account" "$fixture/stdout"
grep -R -q "^screen-user:$account" "$START_LOG_DIR"
if getent passwd "$account"; then
  echo 'Start left the isolated account in place.' >&2
  exit 1
fi
printf 'Verified Screen terminal, isolated user, exit 7, saved output, and account cleanup.\n'
