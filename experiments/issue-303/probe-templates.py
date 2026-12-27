"""Replay three finite Lychee reports against local checkouts. No external links."""
import os
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        print(self.command, self.path)
        self.send_response(404 if self.path == "/a_(b)" else 200)
        self.end_headers()

    do_HEAD = do_GET

    def log_message(self, *args):
        pass


with HTTPServer(("127.0.0.1", 0), Fixture) as server, TemporaryDirectory() as tmp:
    Thread(target=server.serve_forever, daemon=True).start()
    report = Path(tmp, "out.md")
    output = Path(tmp, "out.txt")
    for name in ["js", "rust", "python", "start"]:
        cwd = Path(sys.argv[1], name) if name != "start" else Path.cwd()
        command = (["python3", "-B", "scripts/recheck_broken_links.py"] if name == "python"
                   else ["bun" if name == "start" else "node", "scripts/recheck-broken-links.mjs"])
        for case, errors, paths in [
            ("partial", 2, ["ok"]),
            ("duplicate", 2, ["ok", "ok"]),
            ("parentheses", 1, ["a_(b)"]),
        ]:
            print(name, case)
            report.write_text(f"# Summary\n| Total | 2 |\n| Errors | {errors} |\n## Errors per input\n"
                              + "".join(f"### Input {n}\n- [503] <http://127.0.0.1:{server.server_port}/{path}> | cached\n"
                                        for n, path in enumerate(paths)))
            output.write_text("")
            result = subprocess.run(command, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, env=dict(PATH=os.environ["PATH"], LYCHEE_OUTPUT=str(report),
                                    RECHECK_WAIT_MS="10", RECHECK_BUDGET_SECONDS="1", LYCHEE_EXIT_CODE="2",
                                    GITHUB_OUTPUT=str(output), RECOVERED_OUTPUT=tmp + "/recovered.txt"))
            print(result.stdout, output.read_text() or "no recovery")
            if name == "start":
                assert ("all_recovered=true" in output.read_text()) == (case == "duplicate")
    server.shutdown()
