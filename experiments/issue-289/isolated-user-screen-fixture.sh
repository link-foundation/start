#!/usr/bin/env bash
# Run inside a disposable Linux container with Screen, tmux, sudo and either CLI.
set -eu

if (($# == 0)) || [[ $(id -u) != 0 ]]; then
  echo 'Run as root inside a disposable container and pass the Start command.' >&2
  exit 1
fi

fixture=$(mktemp -d)
kept_user=
cleanup() {
  if [[ -n $kept_user ]]; then
    userdel -r "$kept_user" 2>/dev/null || true
  fi
  rm -rf "$fixture"
}
trap cleanup EXIT
account="start-screen-$$"
export START_APP_FOLDER="$fixture/store"
export START_LOG_DIR="$fixture/logs"
export START_TEMP_ROOT="$fixture/temp"
export START_DISABLE_AUTO_ISSUE=1 START_DISABLE_LOG_UPLOAD=1
export START_SHADOW_MODE=0 START_DISABLE_SUBSTITUTIONS=1 START_DISABLE_TRACKING=0
export SCREENDIR="$fixture/screen" TMUX_TMPDIR="$fixture"
mkdir -m 700 "$SCREENDIR"

if getent passwd myrunner; then
  echo 'The documented example account already exists.' >&2
  exit 1
fi

for option in --isolated-user -u; do
  "$@" "$option" myrunner -- whoami > "$fixture/stdout"
  grep -qx myrunner "$fixture/stdout"
  if getent passwd myrunner; then
    echo "Start left myrunner after $option." >&2
    exit 1
  fi
  printf 'Verified %s myrunner and automatic cleanup.\n' "$option"
done

for backend in direct screen tmux; do
  environment=()
  if [[ $backend != direct ]]; then
    environment=(--isolated "$backend")
  fi
  "$@" "${environment[@]}" --isolated-user -- whoami > "$fixture/stdout"
  username=$(sed -n 's/^\(start-[a-z0-9]\+\)\r\?$/\1/p' "$fixture/stdout")
  [[ $username =~ ^start-[a-z0-9]+$ ]]
  if getent passwd "$username"; then
    echo "Start left the generated account after $backend." >&2
    exit 1
  fi
  printf 'Verified generated username and automatic cleanup in %s mode.\n' "$backend"
done

"$@" --isolated-user --keep-user -- whoami > "$fixture/stdout"
username=$(sed -n 's/^\(start-[a-z0-9]\+\)\r\?$/\1/p' "$fixture/stdout")
[[ $username =~ ^start-[a-z0-9]+$ ]]
kept_user=$username
getent passwd "$kept_user" > /dev/null
printf 'Verified --keep-user retains the generated account.\n'

"$@" --isolated-user "$kept_user" -- whoami > "$fixture/stdout"
grep -qx "$kept_user" "$fixture/stdout"
getent passwd "$kept_user" > /dev/null
printf 'Verified a subsequent run preserves the existing account.\n'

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
[[ $(grep -cx "│ user      $account" "$fixture/stdout") == 2 ]]
grep -R -q "^screen-user:$account" "$START_LOG_DIR"
if getent passwd "$account"; then
  echo 'Start left the isolated account in place.' >&2
  exit 1
fi
printf 'Verified Screen terminal, full username in both timeline blocks, exit 7, saved output, and account cleanup.\n'

# The detached CLI must return while the account is still running the workload.
# Bound both sides of the rendezvous in case a launcher fails.
chmod 755 "$fixture"
for backend in screen tmux; do
  detached_user="start-$backend-$$"
  marker="$fixture/finish-$backend"
  child='printf "detached-user:%s\n" "$(whoami)"'
  child+='; for wait in $(seq 1 50); do [ ! -e "$1" ] || exit 7; sleep 0.1; done; exit 97'
  deadline=()
  if [[ $backend == tmux ]]; then
    deadline=(--timeout 10s)
  fi
  "$@" -i "$backend" -d --session "$detached_user" "${deadline[@]}" --isolated-user "$detached_user" -- sh -c "$child" start-fixture "$marker" > "$fixture/stdout"
  cat "$fixture/stdout"
  for ((poll = 0; poll < 50; poll++)); do
    detached_log=$(grep -rlF "detached-user:$detached_user" "$START_LOG_DIR" | head -n 1)
    [[ -z $detached_log ]] || break
    sleep 0.1
  done
  if [[ -z $detached_log ]]; then
    echo "The detached $backend workload did not start as $detached_user." >&2
    exit 1
  fi
  getent passwd "$detached_user" > /dev/null
  grep -q '^│ mode      detached$' "$fixture/stdout"
  touch "$marker"
  for ((poll = 0; poll < 50; poll++)); do
    if ! getent passwd "$detached_user" >/dev/null && grep -q '^Exit Code: 7' "$detached_log"; then
      break
    fi
    sleep 0.1
  done
  if getent passwd "$detached_user"; then
    echo "Start left $detached_user after its detached workload completed." >&2
    exit 1
  fi
  grep -q '^Exit Code: 7' "$detached_log"
  for ((poll = 0; poll < 50; poll++)); do
    "$@" --status "$detached_user" --output-format json > "$fixture/status"
    grep -Eq '"exitCode":[[:space:]]*7[,[:space:]]' "$fixture/status" && break
    sleep 0.1
  done
  grep -Eq '"exitCode":[[:space:]]*7[,[:space:]]' "$fixture/status"
  printf 'Verified detached %s keeps the account through execution and removes it afterward.\n' "$backend"
done
