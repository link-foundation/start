#!/usr/bin/env python3
"""Finite cross-language Docker fixture: external limits and monitor death."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

mode, log = sys.argv[1:3]
state_file = Path(log + '.cpu-penalty.json')
lock_file = Path(str(state_file) + '.lock')
with tempfile.TemporaryDirectory(prefix='docker-207-') as root:
    root = Path(root)
    (root / 'limit').write_text('4')
    (root / 'busy').write_text('1')
    docker = root / 'docker'
    # Four commands run per sample. Keep the hot path in shell builtins
    # so interpreter startup does not dominate the 400 ms observation window.
    docker.write_text(r'''#!/bin/sh
set -eu
cd "$START_CPU_FIXTURE"
case "$1" in
    inspect)
        case "$3" in
            *.HostConfig*)
                read -r n < limit || test -n "$n"
                if [ "$START_CPU_MODE" = quota ]; then
                    printf '{"CpuPeriod":200000,"CpuQuota":%s}\n' "$((n * 200000))"
                else
                    printf '{"NanoCpus":%s}\n' "$((n * 1000000000))"
                fi ;;
            *) if [ -f stop ]; then echo false; else echo true; fi ;;
        esac ;;
    info) echo '{"NCPU":6,"MemTotal":1073741824}' ;;
    stats)
        test "$#" -eq 4
        read -r busy < busy || test -n "$busy"
        if [ "$busy" = 1 ]; then cpu=400; else cpu=20; fi
        printf '{"Name":"cpu-task","CPUPerc":"%s.00%%"}\n' "$cpu" ;;
    update)
        # This fixture only uses whole CPU counts. Reject fractional updates.
        if [ "$2" = --cpus ]; then
            n=${3%.0}
        else
            n=${3#--cpu-quota=}
            test "$((n % 100000))" -eq 0
            n=$((n / 100000))
        fi
        test "$n" -gt 0
        printf '%s' "$n" > limit
        echo "$n" >> updates ;;
    *) exit 1 ;;
esac
''')
    docker.chmod(0o755)
    env = dict(os.environ, START_DOCKER_BIN=str(docker), START_CPU_FIXTURE=str(root), START_CPU_MODE=mode, START_DISABLE_TRACKING='true', START_DEBUG='1')
    child = None
    zombie = None
    reused = None
    def wait_for(predicate, description):
        end = time.monotonic() + 7
        while time.monotonic() < end:
            if predicate(): return
            if child is not None and child.poll() is not None:
                raise AssertionError('monitor exited: ' + description)
            time.sleep(.05)
        tail = Path(log).read_text()[-1500:] if Path(log).is_file() else ''
        raise AssertionError(f'no progress: {description}, state={state()}\n{tail}')
    def replace_with_directory(path):
        # The monitor republishes its state by renaming a temp file over it on
        # every tick, so it can recreate the file between unlink() and mkdir().
        # Retry until the directory wins (issue #234). START_FIXTURE_UNLINK_DELAY
        # widens that window to reproduce the race; it is 0 (off) by default.
        delay = float(os.environ.get('START_FIXTURE_UNLINK_DELAY') or 0)
        end = time.monotonic() + 7
        while True:
            try: path.unlink()
            except FileNotFoundError: pass
            time.sleep(delay)
            try: return path.mkdir()
            except FileExistsError:
                if time.monotonic() > end: raise
                delay = 0
    def state():
        try: return json.loads(state_file.read_text())
        except (OSError, ValueError): return {}
    try:
        if mode in ('restart', 'zombie', 'reused'):
            (root / 'limit').write_text('2')
            (root / 'busy').write_text('0')
            state_file.write_text(json.dumps(dict(phase='penalized', since=int(time.time()*1000)-1000, limitCpus=2, baseCpus=4, penaltyCount=1, penalizedMs=1000, updatedAt=int(time.time()*1000), containerName='cpu-task', attemptNumber=1)))
            if mode == 'zombie':
                if not Path('/proc/self/stat').exists(): sys.exit(0)
                zombie = os.fork()
                if zombie == 0: os._exit(0)
                time.sleep(.1)
            if mode in ('zombie', 'reused'):
                if mode == 'reused': reused = subprocess.Popen(['sleep', '10'])
                lock_file.write_text(json.dumps(dict(pid=zombie or reused.pid, timestamp=int(time.time()*1000), hostname=os.uname().nodename)))
        child = subprocess.Popen(sys.argv[3:], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        if mode not in ('restart', 'zombie', 'reused'):
            wait_for(lambda: state().get('phase') == 'penalized' and (root / 'limit').read_text() in ('2', '2.0'), 'apply at 95% of external 4-CPU base')
            assert float((root / 'limit').read_text()) == 2
            if mode == 'supervise':
                owner = json.loads(lock_file.read_text())['pid']
                os.kill(owner, signal.SIGKILL)
            if mode == 'graceful': child.send_signal(signal.SIGTERM)
            if mode == 'override': (root / 'limit').write_text('3')
            if mode == 'publish-fault':
                saved = state_file.read_text()
                replace_with_directory(state_file)
                wait_for(lambda: '[DEBUG] CPU monitor: tick failed:' in Path(log).read_text(), 'publication failure is logged and retried')
                state_file.rmdir()
                state_file.write_text(saved)
            (root / 'busy').write_text('0')
        expected = 3 if mode == 'override' else 4
        wait_for(lambda: state().get('phase') == 'observing' and state().get('limitCpus') == expected, 'return to observed base ' + str(expected))
        assert state()['baseCpus'] == expected
        assert float((root / 'limit').read_text()) == expected
        (root / 'stop').touch()
        if mode == 'supervise': child.stdin.close()
        child.wait(timeout=4)
        sys.stderr.write(child.stderr.read().decode())
        assert child.returncode == 0
    finally:
        (root / 'stop').touch()
        if child is not None and child.poll() is None:
            if mode == 'supervise' and not child.stdin.closed: child.stdin.close()
            child.terminate()
            try: child.wait(timeout=4)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        if zombie: os.waitpid(zombie, 0)
        if reused:
            reused.terminate()
            reused.wait()
