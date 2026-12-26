#!/usr/bin/env bash
# Run in a checkout of f37ac84. No credentials or external calls required.
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export GITHUB_OUTPUT="$tmp/output" GITHUB_REPOSITORY=owner/repo GITHUB_EVENT_NAME=pull_request
probe=$(bun -e 'console.log(Bun.YAML.parse(await Bun.file(".github/workflows/security.yml").text()).jobs["dependency-review"].steps.find(s=>s.id==="graph").run)')
gh() { printf 'HTTP/2.0 403\n\n{"message":"API rate limit exceeded"}\n'; return 1; }
export -f gh
bash -e -c "$probe"
cat "$GITHUB_OUTPUT"
NEEDS_JSON='{"link-checker":{"result":"skipped"}}' bash scripts/check-pipeline-status.sh
bun js/test/fixtures/bun-global-package.mjs "$tmp"
