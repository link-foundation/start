#!/usr/bin/env bash
# Run as root inside a disposable Linux container with sudo, npm and Screen.
set -euo pipefail

if (($# == 0)) || [[ $(id -u) != 0 ]]; then
  echo 'Run as root inside a disposable container and pass the Start command.' >&2
  exit 1
fi

for tool in node npm; do
  if ! PATH=/usr/local/bin:/usr/bin:/bin command -v "$tool" >/dev/null 2>&1; then
    ln -s "$(command -v "$tool")" "/usr/local/bin/$tool"
  fi
done

fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
mkdir -m 755 "$fixture/project"
chmod 755 "$fixture"
cd "$fixture/project"

export START_APP_FOLDER="$fixture/store"
export START_LOG_DIR="$fixture/logs"
export START_DISABLE_AUTO_ISSUE=1 START_DISABLE_LOG_UPLOAD=1
export START_SHADOW_MODE=0 START_DISABLE_SUBSTITUTIONS=1

cat > package.json <<'JSON'
{
  "name": "start-doc-isolated-user",
  "private": true,
  "scripts": {
    "test": "sh ./who-ran.sh",
    "start": "sh ./who-ran.sh"
  }
}
JSON
printf 'progress=false\ncolor=false\n' > .npmrc
cat > who-ran.sh <<'SH'
set -eu
test "$(id -u)" -ne 0
printf 'doc-user:%s\ndoc-groups:%s\n' "$(id -un)" "$(id -Gn)"
SH

getent passwd myrunner >/dev/null && exit 1
caller_groups=$(id -Gn)
verify() {
  local expected=$1 persistence=$2 output account groups group
  shift 2
  if ! output=$("$@" 2>&1); then
    printf '%s\n' "$output"
    return 1
  fi
  output=${output//$'\r'/}
  printf '%s\n' "$output"
  account=$(sed -n 's/^doc-user:\([[:alnum:]_-]\+\)$/\1/p' <<<"$output")
  groups=$(sed -n 's/^doc-groups:\(.*\)$/\1/p' <<<"$output")
  case $account in
    $expected) ;;
    *) return 1 ;;
  esac
  for group in $caller_groups; do
    [[ " $groups " == *" $group "* ]]
  done
  if [[ $persistence == keep ]]; then
    getent passwd "$account" >/dev/null
    userdel -r "$account"
  else
    ! getent passwd "$account" >/dev/null
  fi
}

verify 'start-*' remove "$@" --isolated-user -- npm test
verify myrunner remove "$@" --isolated-user myrunner -- npm start
verify myrunner remove "$@" -u myrunner -- npm start
verify 'start-*' remove "$@" --isolated screen --isolated-user -- npm test
verify 'start-*' keep "$@" --isolated-user --keep-user -- npm start

printf 'Verified documented user isolation, group inheritance, Screen, cleanup and retention.\n'
