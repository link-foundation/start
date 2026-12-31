"""Run either start CLI against a disposable, offline Docker client."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

DOCKER = r"""#!/bin/sh
echo "$1" >> "$HOME/calls"
case "$1" in
  --version|version) echo 'Docker version 27.0.0' ;;
  info)
    echo 'tcp://private-probe:secret@internal.invalid' >&2
    case "$FAULT" in
      denied) echo 'permission denied connecting to Docker socket' >&2 ;;
      invalid) echo 'context "private-probe" does not exist' >&2 ;;
      killed) kill -KILL $$ ;;
      deadline)
        if ! test -f "$HOME/tried"; then
          touch "$HOME/tried"
          exec sleep 8
        fi
        echo 'context deadline exceeded' >&2 ;;
      refused) echo 'Cannot connect to the Docker daemon at unix:///private-probe.sock' >&2 ;;
      recover)
        if test -f "$HOME/tried"; then exit 0; fi
        touch "$HOME/tried"
        echo 'dial tcp: connection reset by peer' >&2 ;;
    esac
    exit 1 ;;
  image) exit 0 ;;
  run) echo 'connection refused' >&2; exit 1 ;;
  *) exit 2 ;;
esac
"""


def probe(fault, reason, attempts, *options):
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        docker = home / "docker"
        docker.write_text(DOCKER)
        docker.chmod(0o755)
        env = dict(os.environ, HOME=tmp, START_APP_FOLDER=tmp, START_LOG_DIR=tmp,
                   START_TEMP_ROOT=tmp, START_DEBUG="1", START_NL_MODE="0",
                   START_DISABLE_AUTO_ISSUE="1", START_DISABLE_LOG_UPLOAD="1",
                   PATH=tmp + os.pathsep + os.environ["PATH"], FAULT=fault)
        env.pop("START_DOCKER_BIN", None)
        args = [*sys.argv[1:], "--isolated", "docker", "--image", "alpine:3.23",
                "--shell", "sh", "--detached", "--keep-container", *options, "--", "true"]
        result = subprocess.run(args, env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, timeout=20)
        calls = (home / "calls").read_text().splitlines()
        output = result.stdout
        assert result.returncode == 1, (fault, output)
        assert "private-probe" not in output and "installed but not running" not in output, output
        logs = "".join(p.read_text() for p in home.rglob("*.log"))
        assert "private-probe" not in logs, logs
        assert calls.count("info") == attempts, (fault, calls)
        if fault == "recover":
            assert calls[:2] == ["info", "info"] and calls.count("run") == 1, calls
            assert "Execution did not start" not in output, output
            return
        assert calls == ["info"] * attempts, calls
        assert f"[{reason}]" in output and "Execution did not start" in output, output
        assert f"docker info attempt {attempts}: {reason}" in output, output
        if not options:
            assert f"[{reason}]" in logs, logs


probe("denied", "access-denied", 1)
probe("denied", "access-denied", 1, "--memory", "50%")
probe("invalid", "unknown", 1)
probe("killed", "unknown", 1)
probe("refused", "connection-failed", 2)
probe("deadline", "timeout", 2)
probe("recover", None, 2)
