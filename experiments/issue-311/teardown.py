"""Widen the rmtree race in the real setup probe without a Docker daemon.

Run on Linux from the repository root with the CLI argv, e.g.
python3 experiments/issue-311/teardown.py bun js/src/bin/cli.js
"""
import os
from pathlib import Path
import runpy
import tempfile
import time

source = Path("experiments/issue-308").resolve()
module = runpy.run_path(str(source / "probe.py"))
if "adopt_watchers" in module:  # Also runs against the original probe.
    module["adopt_watchers"]()

with tempfile.TemporaryDirectory() as fixture:
    base = Path(fixture)
    fake = base / "docker"
    # Release logs during removal, or after one second if teardown correctly
    # waits for the watcher first. Leave the actual footer write to the CLI.
    fake.write_text("""#!/bin/sh
if [ "$1" = logs ]; then
  n=0
  while [ ! -f "$BARRIER" ] && [ "$n" -lt 100 ]; do
    sleep 0.01
    n=$((n+1))
  done
fi
exec "$ORIGINAL" "$@"
""")
    fake.chmod(0o755)
    os.environ.update(ORIGINAL=str(source / "docker"), BARRIER=str(base / "go"))
    probe = module["probe"]
    probe.__globals__["HERE"] = base
    original = os.rmdir
    previous = tempfile.tempdir
    tempfile.tempdir = fixture

    def at_removal(path, *args, **kwargs):
        if Path(path).name == "docker":
            (base / "go").touch()
            time.sleep(0.5)
            print("new logs before rmdir:", list(base.glob("*/isolation/docker/*.log")), flush=True)
        return original(path, *args, **kwargs)

    os.rmdir = at_removal
    try:
        probe("release")
    finally:
        os.rmdir = original
        tempfile.tempdir = previous
