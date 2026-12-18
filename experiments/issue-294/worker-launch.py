"""Reproduce Linux ETXTBSY when a concurrent fork retains a writable script."""
import errno
import os
from pathlib import Path
import subprocess
import tempfile

worker = Path(__file__).resolve().parents[2] / "rust/tests/support/sanitizer-worker.sh"
with tempfile.TemporaryDirectory() as directory:
    script = Path(directory) / "worker"
    reader, writer = os.pipe()
    with script.open("wb") as stream:
        stream.write(worker.read_bytes())
        stream.flush()
        script.chmod(0o755)
        pid = os.fork()
        if pid == 0:
            os.close(writer)
            os.read(reader, 1)
            os._exit(0)
    os.close(reader)
    try:
        # The parent's writer is closed, but the child has not exec'd yet.
        try:
            subprocess.run([script], check=True)
        except OSError as error:
            assert error.errno == errno.ETXTBSY
            print(error.strerror)
        else:
            raise AssertionError("expected ETXTBSY on Linux")
        for empty in ("0", "1"):
            result = subprocess.run(
                [worker, "redact", "-"], env={"MOCK_EMPTY_OUTPUT": empty},
                capture_output=True, check=False,
            )
            assert result.returncode == (0 if empty == "1" else 2)
            assert (b"ERR_WORKER" in result.stderr) == (empty == "0")
            print("checked stable worker exit", result.returncode)
    finally:
        os.close(writer)
        os.waitpid(pid, 0)
