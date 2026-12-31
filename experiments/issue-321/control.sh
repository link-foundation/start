#!/bin/sh
# Run against a temporary store seeded by either regression suite. The fake
# Docker client disappears after receiving the stop. No daemon is involved.
set -eu
export START_APP_FOLDER="$1"
shift
cd "$START_APP_FOLDER"
export PATH="$START_APP_FOLDER:$PATH"
cat > clink <<'STUB'
#!/bin/sh
echo clink >> calls
STUB
cat > docker <<'STUB'
#!/bin/sh
echo "docker $*" >> calls
kill -TERM "$$"
STUB
chmod +x clink docker
if PATH="$START_APP_FOLDER" "$@" --stop box; then
  echo "Reported success for a lost reply" >&2
  exit 1
fi
cat calls
test "$(cat calls)" = 'docker stop box'
