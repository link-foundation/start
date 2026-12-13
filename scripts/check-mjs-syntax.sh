#!/usr/bin/env bash
# Keep the existing shell entry point available for old contributor commands.
set -euo pipefail
exec bun "$(dirname "$0")/check-js-syntax.mjs"
