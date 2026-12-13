"""Drop the first tmux client connection before it can create a session."""

import os
import shlex
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def run(command, root, expect_log):
    socket_dir = root / f'tmux-{os.getuid()}'
    socket_dir.mkdir(mode=0o700)
    endpoint = socket_dir / 'default'
    env = {
        **os.environ,
        'TMUX_TMPDIR': str(root),
        'SHELL': '/bin/sh',
        'START_APP_FOLDER': str(root / 'app'),
        'START_LOG_DIR': str(root / 'logs'),
        'START_DISABLE_AUTO_ISSUE': '1',
        'START_DISABLE_LOG_UPLOAD': '1',
    }
    env.pop('TMUX', None)
    marker = root / 'runs'
    test_command = f"echo launched >> {shlex.quote(str(marker))}; echo probe-output"
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(str(endpoint))
        server.listen(1)
        server.settimeout(8)
        launcher = subprocess.Popen([*command, test_command], env=env, stdin=subprocess.DEVNULL)
        try:
            connection, _ = server.accept()
            with connection:
                connection.settimeout(2)
                assert connection.recv(64), 'tmux disconnected before sending its request'
                endpoint.unlink()
            print('Dropped the first tmux connection before session creation', flush=True)
            assert launcher.wait(timeout=8) == 0, 'detached tmux launch failed'
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                if marker.exists() and not expect_log:
                    break
                logs = list((root / 'logs' / 'isolation' / 'tmux').glob('*.log'))
                if logs and 'Exit Code: 0' in logs[0].read_text():
                    break
                time.sleep(0.05)
            assert marker.read_text() == 'launched\n', 'command must run exactly once'
            if expect_log:
                log = logs[0].read_text()
                assert 'probe-output' in log.splitlines() and 'Exit Code: 0' in log, log
            subprocess.run(['tmux', 'has-session', '-t', '=startup-probe'], env=env, check=True, timeout=3)
        finally:
            if launcher.poll() is None:
                launcher.kill()
                launcher.wait()
            subprocess.run(['tmux', 'kill-server'], env=env, capture_output=True, timeout=3)


def exercise_stock(root):
    endpoint = str(root / 'stock.sock')
    tmux = ['tmux', '-S', endpoint, '-f', '/dev/null']
    try:
        for index in range(80):
            result = subprocess.run(
                [*tmux, 'new-session', '-d', '-s', f'fast-{index}', 'true'],
                capture_output=True, text=True, timeout=3,
            )
            if result.returncode:
                print(f'Launch {index}: {result.stderr}', end='')
                return result.returncode
        print('All 80 stock tmux launches succeeded')
        return 0
    finally:
        subprocess.run([*tmux, 'kill-server'], capture_output=True, timeout=3)


if __name__ == '__main__':
    expect_log = sys.argv[1] == '--expect-log'
    command = sys.argv[2:] if expect_log else sys.argv[1:]
    with tempfile.TemporaryDirectory(prefix='start-tmux-race-', dir='/tmp') as directory:
        if command == ['--exercise-stock']:
            sys.exit(exercise_stock(Path(directory)))
        run(command, Path(directory), expect_log)
