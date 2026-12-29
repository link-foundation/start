#!/bin/sh
# Requires start with --docker-setup, Linux, local Docker and jq.
set -eu
id=$(cat /proc/sys/kernel/random/uuid)
printf 'Execution %s\n' "$id"
start --isolated docker --detached --docker-setup 90 --session-id "$id" \
  --session "prepare-$id" --image alpine:3.23 --shell sh -- cat /tmp/prepared &
launcher=$!
ready=$(start --setup-wait "$id")
handle=$(printf '%s' "$ready" | jq -er 'select(.verified and .stage == "ready-for-setup" and .attempt == 1) | .handle')
trap 'start --setup-abort "$handle" >/dev/null || true' EXIT
container=$(printf '%s' "$ready" | jq -er '.containerId')
# Project a small, non-sensitive file before the requested command runs.
docker exec "$container" sh -ec 'test -w /tmp && echo ready > /tmp/prepared'
start --setup-release "$handle" || start --setup-status "$id"
trap - EXIT
wait "$launcher"
docker wait "$container"
start --setup-status "$id"
docker logs "$container"
docker rm "$container"
