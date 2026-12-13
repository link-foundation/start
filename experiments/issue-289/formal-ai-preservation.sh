#!/usr/bin/env bash
# Pass the Start command and its arguments as the script arguments.
# Example: bash experiments/issue-289/formal-ai-preservation.sh bun "$PWD/js/src/bin/cli.js"
set -euo pipefail

if [[ $# -eq 0 ]]; then
  printf '%s\n' 'Pass an absolute Start CLI path or a command from PATH.' >&2
  exit 2
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/start-289-formal-preservation.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/fixture"
cat > "$work/before.mjs" <<'EOF'
// keep this comment
const label = "before";

	export const shown = label;
/* "before" stays here */
EOF
sed '2s/"before"/"after"/' "$work/before.mjs" > "$work/expected.mjs"
request='In snippet.mjs, replace «const label = "before";» with «const label = "after";».'

probe() {
  local suffix=$1
  shift
  cp "$work/before.mjs" "$work/fixture/snippet.mjs"
  printf '%s\n' 'unrelated' > "$work/fixture/other.txt"
  local status=0
  (
    cd "$work/fixture"
    START_APP_FOLDER="$work/app" START_LOG_DIR="$work/logs" \
      START_DISABLE_AUTO_ISSUE=1 START_DISABLE_LOG_UPLOAD=1 \
      START_FORMAL_AI_EFFECTS=workspace-write "$@" --use-formal-ai -- "$request$suffix"
  ) || status=$?
  printf 'CLI exit status: %d\n' "$status"
  if cmp -s "$work/expected.mjs" "$work/fixture/snippet.mjs" &&
    printf '%s\n' 'unrelated' | cmp -s - "$work/fixture/other.txt"; then
    printf '%s\n' 'Independent readback matches the one replacement.'
  else
    printf '%s\n' 'Independent readback did not match the requested edit.' >&2
    return 1
  fi
  actual_status=$status
}

probe ' Preserve all other content.' "$@"
reported_status=$actual_status
probe '' "$@"
test "$reported_status" -eq 65 && test "$actual_status" -eq 0
