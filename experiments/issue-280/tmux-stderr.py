"""Verify the caller receives launch diagnostics outside tmux's private PTY."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from probe import run

with tempfile.TemporaryDirectory(dir='/tmp', prefix='start-pty-') as directory:
    root = Path(directory)
    os.environ.update(START_APP_FOLDER=str(root / 'app'), START_LOG_DIR=str(root / 'logs'),
                      START_DISABLE_AUTO_ISSUE='1', START_DISABLE_LOG_UPLOAD='1',
                      START_DEBUG='1', START_USE_COMMAND_STREAM='0', TMUX_TMPDIR=directory)
    for key in ('TMUX', 'STY'):
        os.environ.pop(key, None)
    stderr = root / 'stderr'
    transcript = root / 'transcript'
    try:
        run(['sh', '-c', 'log=$1; shift; exec "$@" 2>"$log"', 'start', str(stderr),
             *sys.argv[1:], '--use-command-stream', '-i', 'tmux', '--', 'env', 'sh',
             str(Path(__file__).with_name('tui.sh'))], transcript)
        marker = b'[command-stream] Launching tmux'
        assert marker in stderr.read_bytes(), 'launch diagnostic missing from caller stderr'
        assert marker not in transcript.read_bytes(), 'launch diagnostic leaked into terminal output'
    finally:
        subprocess.run(['tmux', 'kill-server'], stderr=subprocess.DEVNULL, check=False)
