#!/usr/bin/env python3
"""Exercise a real application PTY, with finite output and a process deadline."""
import argparse
import errno
import fcntl
import os
import pty
import resource
import re
import select
import shlex
import signal
import struct
import sys
import tempfile
import termios
import threading
import time
from pathlib import Path


def terminal_settings(terminal):
    settings = termios.tcgetattr(terminal)
    if sys.platform == 'darwin':
        # Darwin sets PENDIN when returning to canonical mode and clears it
        # on the next read. This is kernel input state, not a terminal setting.
        settings[3] &= ~termios.PENDIN
    return settings


def run_command(command, owner, terminal):
    os.close(owner)
    os.setsid()
    fcntl.ioctl(terminal, termios.TIOCSCTTY, 0)
    initial_attributes = terminal_settings(terminal)

    # macOS revokes the controlling terminal when its session leader exits.
    # Keep the session alive until the command exits and we can read its settings.
    child = os.fork()
    if child == 0:
        for stream in range(3):
            os.dup2(terminal, stream)
        os.close(terminal)
        resource.setrlimit(resource.RLIMIT_STACK, (8 * 1024**2, 8 * 1024**2))
        os.environ['TERM'] = 'xterm-256color'
        os.execvp(command[0], command)

    _, code = os.waitpid(child, 0)
    final_attributes = terminal_settings(terminal)
    if initial_attributes != final_attributes:
        os.write(2, (f'Terminal settings changed after exit\n'
                     f'Before: {initial_attributes!r}\nAfter: {final_attributes!r}\n').encode())
        os._exit(125)
    status = os.waitstatus_to_exitcode(code)
    os._exit(status if status >= 0 else 128 - status)


def run(command, transcript, docker_race=None):
    owner, terminal = pty.openpty()
    os.set_blocking(owner, False)

    def resize(rows, columns):
        fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack('HHHH', rows, columns, 0, 0))

    resize(34, 116)
    pid = os.fork()
    if pid == 0:
        if docker_race:
            os.environ.pop('DOCKER_CONTEXT', None)
            os.environ['DOCKER_HOST'] = f'unix://{docker_race.server_address}'
        run_command(command, owner, terminal)
    if docker_race:
        # Start worker threads only after creating the controlling session.
        proxy_thread = threading.Thread(target=docker_race.serve_forever, args=(0.1,), daemon=True)
        proxy_thread.start()

    output = bytearray()
    limit = 1024**2
    deadline = time.monotonic() + 30
    resized, responded, status = False, False, None

    def read_output(log):
        while len(output) < limit:
            try:
                chunk = os.read(owner, min(65536, limit - len(output)))
            except BlockingIOError:
                return
            except OSError as error:
                # Some kernels report EIO when the slave closes.
                if error.errno != errno.EIO:
                    raise
                return
            if not chunk:
                return
            output.extend(chunk)
            log.write(chunk)

    try:
        with Path(transcript).open('wb', buffering=0) as log:
            while time.monotonic() < deadline and len(output) < limit:
                if select.select([owner], [], [], 0.1)[0]:
                    read_output(log)
                docker_ready = not docker_race or docker_race.initial_resize.is_set()
                if not resized and docker_ready and b'Initial ' in output:
                    resize(42, 137)
                    if docker_race:
                        docker_race.viewport_changed.set()
                        print('Resized the caller while Docker was handling its initial resize', flush=True)
                    os.write(owner, b'size\n')
                    resized = True
                if resized and not responded and (b'Resized 42 137' in output or b'Observed 42 137' in output):
                    os.write(owner, b'quit\n')
                    responded = True
                ended, code = os.waitpid(pid, os.WNOHANG)
                if ended:
                    status = os.waitstatus_to_exitcode(code)
                    read_output(log)
                    break
        assert status == 7, f'expected command exit 7, got {status}'
        assert b'Initial 34 116' in output, 'initial viewport did not match'
        assert responded, 'resize did not reach command'
        last_screen = output.rindex(b'\x1b[?1049l')
        scrollback = re.sub(rb'\x1b\[[0-9;]*m', b'', output[last_screen:])
        assert b'Final frame' in scrollback, 'final frame missing from scrollback'
        assert scrollback.index(b'Final frame') < scrollback.lower().index(b'finish '), 'frame should precede the finish block'
    finally:
        if status is None:
            try:
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
                # The child may have failed before creating its process group.
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            os.waitpid(pid, 0)
        os.close(terminal)
        os.close(owner)
        if docker_race:
            docker_race.shutdown()
            proxy_thread.join()
            if status != 7:
                docker_race.remove_test_container()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--transcript', required=True)
    parser.add_argument('--delay-docker-resize', action='store_true')
    parser.add_argument('command', nargs=argparse.REMAINDER)
    arguments = parser.parse_args()
    command = arguments.command[1:] if arguments.command[0] == '--' else arguments.command
    print(shlex.join(command), flush=True)
    daemon = None
    if arguments.delay_docker_resize:
        from docker_resize_race import DockerResizeRace, daemon_socket

        daemon = daemon_socket()
    if daemon:
        with tempfile.TemporaryDirectory(prefix='start-docker-pty-', dir='/tmp') as root:
            with DockerResizeRace(str(Path(root) / 'docker.sock'), daemon) as proxy:
                run(command, arguments.transcript, proxy)
    else:
        run(command, arguments.transcript)
