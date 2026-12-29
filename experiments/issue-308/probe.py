"""Exercise both CLIs' detached setup on Linux, with a fake or real daemon."""
import ctypes
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
CONTRACT = json.loads((HERE / "../../parity/fixtures/contracts.json").read_text())["docker-setup"]
DEBUG = os.environ.get("START_SETUP_PROBE_DEBUG") == "1"


def adopt_watchers():
    # Both launchers intentionally leave descendants behind. The JS watcher
    # even starts a new session, so waiting on a process group misses it.
    pr_set_child_subreaper = 36
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(pr_set_child_subreaper, 1, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def drain_watchers(action):
    # This standalone probe runs one case at a time. All direct Popen handles
    # have been waited on before we reap adopted children, including orphans
    # of launchers deliberately killed during setup.
    deadline = time.monotonic() + 5
    while True:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid:
            if DEBUG:
                print(f"setup {action}: reaped pid={pid} status={status}", file=sys.stderr)
        elif time.monotonic() >= deadline:
            raise TimeoutError(f"setup {action}: descendants still running before cleanup")
        else:
            time.sleep(0.01)


def probe(action, real=False):
    with tempfile.TemporaryDirectory() as tmp:
        if DEBUG:
            print(f"setup {action}: real={real} root={tmp}", file=sys.stderr)
        root = Path(tmp)
        uid = str(uuid.uuid4())
        name = "setup-" + uid
        env = dict(os.environ, START_APP_FOLDER=tmp, START_LOG_DIR=tmp,
                   START_DISABLE_AUTO_ISSUE="1", START_DISABLE_LOG_UPLOAD="1")
        env.pop("START_DOCKER_BIN", None)
        if not real:
            env.update(PATH=str(HERE) + os.pathsep + env["PATH"], START_DOCKER_BIN=str(HERE / "docker"))
        cli = sys.argv[1:]

        def query(mode, target=uid, reject=False):
            result = subprocess.run([*cli, "--setup-" + mode, target], env=env,
                                    capture_output=True, text=True, check=False)
            assert (result.returncode != 0) == reject, (mode, result)
            if not reject:
                return json.loads(result.stdout)

        seconds = 1 if action == "expire" else 2 if action == "crash" else 20
        hold_watcher = action == "release" and not real
        if hold_watcher:
            (root / "hold-watcher").touch()
        if action in ("fail", "early", "post"):
            (root / action).touch()
        workload = "exit 124" if real else 'echo ran >> "$START_APP_FOLDER/result"; exit 124'
        process = subprocess.Popen([*cli, *CONTRACT["args"], str(seconds), "--session-id", uid,
                                    "--session", name, "--image", "alpine:3.23", "--shell", "sh",
                                    "--", "sh", "-c", workload], env=env, stdout=subprocess.DEVNULL)
        lock = root / "executions.lock"
        try:
            if action == "fail":
                assert process.wait() != 0
                state = query("status")
                assert state["launcherError"] == "launch-failed" and not state["commandStarted"], state
                return
            for _ in range(300):
                if (root / "uuid").exists() or process.poll() is not None or real:
                    break
                time.sleep(0.01)
            if not real:
                assert process.poll() is None, process.returncode
                lock.write_text(json.dumps({"pid": os.getpid(), "timestamp": int(time.time()*1000)}))
            if action == "early":
                launching = query("status")
                assert launching["stage"] == "launching", launching
                query("release", launching["handle"], reject=True)
                query("abort", launching["handle"])
                lock.unlink(missing_ok=True)
                assert process.wait() == 0
                aborted = query("abort", launching["handle"])
                assert aborted["setupError"] == "aborted" and not aborted["commandStarted"], aborted
                assert not (root / "result").exists()
                return
            ready = query("wait")
            assert ready["stage"] == CONTRACT["ready"] and ready["verified"], ready
            assert ready["uuid"] == uid and ready["attempt"] == 1
            assert not ready["commandStarted"] and not (root / "result").exists()
            assert ready["setupDeadlineUnixMs"] > 0 and ready["timingsMs"]["ready"] == 0
            handle = ready["handle"]
            assert query("status")["handle"] == handle
            if action == "post":
                # The gate has committed release, but Docker has yet to reply.
                query("release", handle)
                lock.unlink(missing_ok=True)
                process.terminate()
                process.wait()
                (root / "ack").touch()
                for _ in range(400):
                    if (root / "code").exists():
                        break
                    time.sleep(0.01)
                state = query("status")
                assert state["commandStarted"] and state["workloadExitCode"] == 124, state
                assert state["launcherError"] == "launcher-lost", state
                assert query("release", handle)["decision"] == "release"
                query("abort", handle, reject=True)
                status = subprocess.check_output([*cli, "--status", uid, "--output-format", "json"], env=env)
                assert json.loads(status)["exitCode"] == 124, status
                assert (root / "result").read_text() == "ran\n"
                return
            if action in ("crash", "signal"):
                if action == "signal":
                    lock.unlink(missing_ok=True)
                    process.terminate()
                else:
                    process.kill()
                process.wait()
                assert query("status")["launcherError"] == "launcher-lost"
                query("release", handle, reject=True)
                for _ in range(400):
                    if (root / "code").exists():
                        break
                    time.sleep(0.01)
                state = query("status")
                assert state["setupError"] == ("expired" if action == "crash" else "aborted"), state
                assert not state["commandStarted"], state
                assert not (root / "result").exists()
                lock.unlink(missing_ok=True)
                # The launcher died before it could copy the CID into the store.
                # A replacement with both labels is still a different container.
                (root / "replaced").touch()
                for query_args in (["--list"], ["--status", uid]):
                    data = json.loads(subprocess.check_output(
                        [*cli, *query_args, "--output-format", "json"], env=env))
                    record = data["executions"][0] if "--list" in query_args else data
                    assert record["status"] == "executing" and record["exitCode"] is None, record
                (root / "replaced").unlink()
                status = subprocess.check_output([*cli, "--status", uid, "--output-format", "json"], env=env)
                assert json.loads(status)["exitCode"] == 125, status
                return
            if action != "expire":
                query("release", handle.replace(":1:", ":2:"), reject=True)
                if not real:
                    (root / "replaced").touch()
                    query("release", handle, reject=True)
                    query("abort", handle, reject=True)
                    (root / "replaced").unlink()
                # Discard the first acknowledgement and reconnect from another process.
                query(action, handle)
                assert query(action, handle)["decision"] == action
                query("abort" if action == "release" else "release", handle, reject=True)
            lock.unlink(missing_ok=True)
            assert process.wait() == 0
            if real:
                subprocess.run(["docker", "wait", ready["containerId"]], check=True)
            state = query("status")
            assert state["launcherElapsedMs"] >= 0, state
            if action == "release":
                assert state["commandStarted"] and state["workloadExitCode"] == 124, state
                assert state["setupError"] is None and state["launcherError"] is None, state
                assert state["timingsMs"]["started"] >= state["timingsMs"]["released"] >= 0
                if not real:
                    assert (root / "result").read_text() == "ran\n"
            else:
                assert state["setupError"] == ("expired" if action == "expire" else "aborted"), state
                assert state["workloadExitCode"] is None and not state["commandStarted"], state
                assert not (root / "result").exists()
                query("release", handle, reject=True)
        finally:
            lock.unlink(missing_ok=True)
            if process.poll() is None:
                process.terminate()
                process.wait()
            if real:
                subprocess.run(["docker", "rm", "-f", name], check=False)
            if hold_watcher:
                (root / "draining").touch()
            drain_watchers(action)
            if hold_watcher and sys.exc_info()[0] is None:
                assert (root / "watcher-released").is_file(), "watcher still writing at teardown"


def cancellation():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "events").mkdir()
        args = ["sh", HERE / "../../js/docker-setup.sh", root, root / "events",
                "4", "touch", root / "ran"]
        child = subprocess.Popen(args)
        try:
            for _ in range(200):
                if list((root / "events").glob("ready-*")):
                    break
                time.sleep(0.01)
            child.terminate()
            assert child.wait() == 143
            assert list((root / "events").glob("cancelled-*"))
            (root / "decision").write_text("release\n")
            restart = subprocess.run(args, capture_output=True, check=False)
            assert restart.returncode == 125, restart
            assert not (root / "ran").exists()
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()


if __name__ == "__main__":
    adopt_watchers()
    for args in (["--docker-setup", "1"], [*CONTRACT["args"], "0"],
                 [*CONTRACT["args"], "86401"], ["--setup-status", "x", "--setup-abort", "y"]):
        invalid = subprocess.run([*sys.argv[1:], *args, "--", "true"], capture_output=True)
        assert invalid.returncode != 0, args
    cancellation()
    for case in ("release", "abort", "expire", "fail", "early", "crash", "signal", "post"):
        probe(case)
    if shutil.which("docker") and subprocess.run(
            ["docker", "image", "inspect", "alpine:3.23"], capture_output=True).returncode == 0:
        probe("release", real=True)
