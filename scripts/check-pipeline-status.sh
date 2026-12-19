#!/usr/bin/env bash
# Links and Workflows have no optional jobs. Never turn a cancelled job
# (including a timeout on a PR) or an empty result into a passing check.
set -euo pipefail
: "${NEEDS_JSON:?NEEDS_JSON is required (pass toJSON(needs))}"
python3 - "$@" <<'PY'
import json
import os
import sys

needs = json.loads(os.environ["NEEDS_JSON"])
required = set(sys.argv[1:]) | set(needs)
if not required:
    sys.exit("::error::No pipeline results received")
failed = False
for name in sorted(required):
    result = needs.get(name, {}).get("result", "missing")
    if result != "success":
        print(f"::error::{name}: {result}")
        failed = True
sys.exit(failed)
PY
