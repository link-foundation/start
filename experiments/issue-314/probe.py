"""Separate supervisor invocations share one verified completion shell."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
helpers = runpy.run_path(str(HERE.parent / "issue-308/probe.py"))
helpers["adopt_watchers"]()
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    uid = str(uuid.uuid4())
    env = dict(os.environ, START_APP_FOLDER=tmp, START_LOG_DIR=tmp,
               START_DISABLE_AUTO_ISSUE="1", START_DISABLE_LOG_UPLOAD="1",
               START_DOCKER_BIN=str(HERE / "docker"), PATH=str(HERE) + os.pathsep + os.environ["PATH"])
    cli = sys.argv[1:]
    receipt = root / "watchers" / (hashlib.sha256(uid.encode()).hexdigest() + ".pid")

    def resume(state, expected):
        (root / "state").write_text(state)
        report = subprocess.check_output([*cli, "--resume-all", "--output-format", "json"], env=env)
        entry, = json.loads(report)["executions"]
        assert entry["action"] == expected, entry
        return entry

    def followers(count):
        for _ in range(200):
            if (root / "followers").exists():
                pids = (root / "followers").read_text().splitlines()
                if len(pids) >= count:
                    assert len(pids) == count, pids
                    return pids
            time.sleep(0.01)
        raise AssertionError("missing docker logs follower")

    try:
        subprocess.run([*cli, "--isolated", "docker", "--detached", "--session-id", uid,
                        "--session", "worker", "--image", "alpine:3.23", "--shell", "sh",
                        "--", "true"], env=env, check=True, stdout=subprocess.DEVNULL)
        client, = followers(1)
        shell = int(receipt.read_text())
        log = os.readlink(f"/proc/{client}/fd/1")
        identity = json.dumps([uid, 1, "1".zfill(64), log], separators=(",", ":"))
        marker = "start-command-watcher-" + hashlib.sha256(identity.encode()).hexdigest()
        assert Path(f"/proc/{shell}/cmdline").read_bytes().split(b"\0")[3] == marker.encode()
        (root / "replaced").touch()
        resume("running", "unknown")
        (root / "replaced").unlink()
        for state in ("running", "running", "paused"):
            resume(state, "paused" if state == "paused" else "running")
            assert int(receipt.read_text()) == shell
        # Simulate a stale PID now pointing at an ordinary logs client.
        os.kill(shell, signal.SIGKILL)
        os.waitpid(shell, 0)
        receipt.write_text(client)
        resume("running", "reattached")
        followers(2)
        resume("running", "running")
        assert resume("exited", "reconciled")["exitCode"] == 137
        followers(2)
    finally:
        (root / "finish").touch()
        helpers["drain_watchers"]("resume-all")
