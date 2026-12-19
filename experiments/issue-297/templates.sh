#!/usr/bin/env bash
# Run with the JS, Rust and Python template checkout paths, in that order.
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
printf '%s\n' '#!/bin/sh' 'echo "[{}]"' > "$tmp/gh"
chmod +x "$tmp/gh"
export PATH="$tmp:$PATH" REPO=owner/repo GITHUB_REPOSITORY=owner/repo GITHUB_SHA=head GITHUB_EVENT_NAME=pull_request
export DEPENDENCY_GRAPH_ATTEMPTS=1 DEPENDENCY_GRAPH_RETRY_SECONDS=0 GITHUB_OUTPUT="$tmp/output"
for template in "$@"; do
  git -C "$template" rev-parse HEAD
  : > "$GITHUB_OUTPUT"
  status=0
  bash "$template/scripts/check-dependency-graph.sh" base head || status=$?
  echo "exit $status"
  cat "$GITHUB_OUTPUT"
done
