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
import termios
import time
from pathlib import Path


def run(command, transcript):
    owner, terminal = pty.openpty()
    initial_attributes = termios.tcgetattr(terminal)

    def resize(rows, columns):
        fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack('HHHH', rows, columns, 0, 0))

    resize(34, 116)
    pid = os.fork()
    if pid == 0:
        os.close(owner)
        os.setsid()
        fcntl.ioctl(terminal, termios.TIOCSCTTY, 0)
        for stream in range(3):
            os.dup2(terminal, stream)
        os.close(terminal)
        resource.setrlimit(resource.RLIMIT_STACK, (8 * 1024**2, 8 * 1024**2))
        os.environ['TERM'] = 'xterm-256color'
        os.execvp(command[0], command)

    output = bytearray()
    deadline = time.monotonic() + 30
    resized, responded, status = False, False, None
    try:
        while time.monotonic() < deadline and len(output) < 1024**2:
            if select.select([owner], [], [], 0.1)[0]:
                try:
                    output.extend(os.read(owner, 65536))
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    break
            if not resized and b'Initial ' in output:
                resize(42, 137)
                os.write(owner, b'size\n')
                resized = True
            if resized and not responded and (b'Resized 42 137' in output or b'Observed 42 137' in output):
                os.write(owner, b'quit\n')
                responded = True
            ended, code = os.waitpid(pid, os.WNOHANG)
            if ended:
                status = os.waitstatus_to_exitcode(code)
                break
        while select.select([owner], [], [], 0)[0] and len(output) < 1024**2:
            output.extend(os.read(owner, 65536))
        assert status == 7, f'expected command exit 7, got {status}'
        assert b'Initial 34 116' in output, 'initial viewport did not match'
        assert responded, 'resize did not reach command'
        last_screen = output.rindex(b'\x1b[?1049l')
        scrollback = re.sub(rb'\x1b\[[0-9;]*m', b'', output[last_screen:])
        assert b'Final frame' in scrollback, 'final frame missing from scrollback'
        assert scrollback.index(b'Final frame') < scrollback.lower().index(b'finish '), 'frame should precede the finish block'
        assert initial_attributes == termios.tcgetattr(terminal), 'terminal settings changed after exit'
    finally:
        if status is None:
            try:
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)
        Path(transcript).write_bytes(output)
        os.close(terminal)
        os.close(owner)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--transcript', required=True)
    parser.add_argument('command', nargs=argparse.REMAINDER)
    arguments = parser.parse_args()
    command = arguments.command[1:] if arguments.command[0] == '--' else arguments.command
    print(shlex.join(command), flush=True)
    run(command, arguments.transcript)
