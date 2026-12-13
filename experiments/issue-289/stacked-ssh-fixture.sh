#!/usr/bin/env bash
# Run inside a disposable Linux container with Bun, Docker, Screen, tmux and OpenSSH.
set -eu

if [[ $(id -u) != 0 ]]; then
  echo 'Run this fixture as root inside a disposable container.' >&2
  exit 1
fi

fixture=$(mktemp -d /root/start-stack.XXXXXX)
trap 'for pid in "$fixture"/sshd-*.pid; do
  if [[ -f $pid ]]; then kill "$(cat "$pid")" 2>/dev/null || true; fi
done
rm -rf "$fixture"' EXIT

mkdir -p "$fixture/bin" "$fixture/workspace" /run/sshd
reproduction=$(realpath "$(dirname "$0")/upstream-reproductions.mjs")
readme=$(realpath "$(dirname "$0")/../../README.md")
if (($#)); then
  printf '#!/bin/bash\nexec %q "$@"\n' "$(realpath "$1")" > "$fixture/bin/\$"
else
  cli=$(realpath "$(dirname "$0")/../../js/src/bin/cli.js")
  printf '#!/bin/bash\nexec bun %q "$@"\n' "$cli" > "$fixture/bin/\$"
fi
chmod +x "$fixture/bin/\$"
cat > "$fixture/bin/workspace-shell" <<EOF
#!/bin/sh
cd "$fixture/workspace" || exit
exec /bin/sh -c "\$SSH_ORIGINAL_COMMAND"
EOF
chmod +x "$fixture/bin/workspace-shell"
cat > "$fixture/workspace/package.json" <<'EOF'
{"scripts":{"test":"node test.mjs"}}
EOF
cat > "$fixture/workspace/test.mjs" <<'EOF'
import assert from 'node:assert/strict';
assert.equal(2 + 2, 4);
console.log('documented SSH npm test passed');
EOF
ssh-keygen -q -t ed25519 -N '' -f "$fixture/host-key"
ssh-keygen -q -t ed25519 -N '' -f "$fixture/client-key"
for port in 15577 15578; do
  cat > "$fixture/sshd-$port" <<EOF
ListenAddress 127.0.0.1
Port $port
PidFile $fixture/sshd-$port.pid
HostKey $fixture/host-key
AuthorizedKeysFile $fixture/client-key.pub
PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM yes
SetEnv PATH=$fixture/bin:/usr/local/bin:/usr/bin:/bin
ForceCommand $fixture/bin/workspace-shell
AcceptEnv START_APP_FOLDER START_LOG_DIR START_TEMP_ROOT START_DISABLE_SUBSTITUTIONS START_DISABLE_LOG_UPLOAD START_DISABLE_AUTO_ISSUE START_SHADOW_MODE START_NESTED_DOCKER_ENV
EOF
  /usr/sbin/sshd -E "$fixture/sshd-$port.log" -f "$fixture/sshd-$port"
  printf '[127.0.0.1]:%s %s\n' "$port" "$(cat "$fixture/host-key.pub")" >> "$fixture/known-hosts"
done
cat > "$fixture/ssh-config" <<EOF
Host start-stack-first
  Port 15577
Host start-stack-second
  Port 15578
Host start-stack-first start-stack-second
  HostName 127.0.0.1
  User root
  BatchMode yes
  IdentitiesOnly yes
  IdentityFile $fixture/client-key
  UserKnownHostsFile $fixture/known-hosts
  StrictHostKeyChecking yes
  SendEnv START_APP_FOLDER START_LOG_DIR START_TEMP_ROOT START_DISABLE_SUBSTITUTIONS START_DISABLE_LOG_UPLOAD START_DISABLE_AUTO_ISSUE START_SHADOW_MODE
EOF
cat > "$fixture/bin/ssh" <<EOF
#!/bin/sh
exec /usr/bin/ssh -F "$fixture/ssh-config" "\$@"
EOF
chmod +x "$fixture/bin/ssh"
export PATH="$fixture/bin:$PATH"
if ! (ssh start-stack-first "command -v '\$'" && ssh start-stack-second "command -v '\$'"); then
  cat "$fixture"/sshd-*.log >&2
  exit 1
fi
bun "$reproduction" stacked-mixed "$@"

grep -Fqx '$ --isolated ssh --endpoint user@remote.server -- npm test' "$readme"
export START_APP_FOLDER="$fixture/app" START_LOG_DIR="$fixture/logs"
export START_DISABLE_AUTO_ISSUE=1 START_DISABLE_LOG_UPLOAD=1 START_SHADOW_MODE=0
for use_command_stream in 0 1; do
  printf 'Documented SSH command with START_USE_COMMAND_STREAM=%s\n' "$use_command_stream"
  START_USE_COMMAND_STREAM=$use_command_stream "$fixture/bin/\$" \
    --isolated ssh --endpoint start-stack-first -- npm test > "$fixture/ssh-npm.log"
  cat "$fixture/ssh-npm.log"
  grep -Fqx 'documented SSH npm test passed' "$fixture/ssh-npm.log"
  execution=$(sed -n 's/^│ session  *//p' "$fixture/ssh-npm.log" | head -n 1)
  "$fixture/bin/\$" --status "$execution" --output-format json > "$fixture/ssh-status.json"
  bun -e 'const record = await Bun.file(process.argv[1]).json(); if (record.status !== "executed" || record.exitCode !== 0) process.exit(1);' "$fixture/ssh-status.json"
done
