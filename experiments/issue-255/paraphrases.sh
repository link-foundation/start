#!/usr/bin/env bash
# Issue #255: run paraphrases of the issue's request against a real Formal AI
# checkout (START_FORMAL_AI_ROOT) and print the tool calls and exit statuses.
set -uo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
mkdir -p "$work/fx/sub dir"; printf 'x\n' >"$work/fx/a b.txt"; printf 'y\n' >"$work/fx/ünï.md"
requests=(
  "print list of files in current directory"
  "print list of files in corrent directory"
  "list files here"
  "show me the files in this folder"
  "what files are in the current directory"
  "delete all files"
)
if [[ ! "${1:-}" =~ ^[1-6]$ ]]; then printf '%s\n' "${requests[@]}" | cat -n; exit 1; fi
request="${requests[$1-1]}"
if [[ ! -t 0 || -n "${CI:-}" ]]; then echo "A terminal and individual approval are required." >&2; exit 1; fi
read -r -p "Type run to approve one live request for '$request' " approval
[[ "$approval" == run ]] || exit 1
echo 'Convert the result into an offline regression before another run.' >&2
export START_NL_MODE=0

  read -r -a words <<<"$request"
  (cd "$work/fx" && START_LOG_DIR="$work/logs" START_APP_FOLDER="$work/app" \
    START_DISABLE_AUTO_ISSUE=1 START_DISABLE_LOG_UPLOAD=1 \
    bun "$repo/js/src/bin/cli.js" --use-formal-ai -- "${words[@]}") >/dev/null 2>"$work/err"
  status=$?
  echo "## $request -> exit $status"
  grep -E '^\[formal-ai\] (\$ |refused|completed|unsupported|answered|remaining|budget|protocol)' "$work/err"
exit "$status"
