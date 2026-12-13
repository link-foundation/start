"""Hold Docker's initial resize response while the caller resizes its PTY."""
import os
import re
import select
import socket
import socketserver
import subprocess
import threading
import time


def daemon_socket():
    host = os.environ.get('DOCKER_HOST', '')
    if not host or os.environ.get('DOCKER_CONTEXT'):
        result = subprocess.run(
            ['docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
            capture_output=True, text=True, check=True,
        )
        host = result.stdout.strip()
    return host.removeprefix('unix://') if host.startswith('unix://') else None


class DockerConnection(socketserver.BaseRequestHandler):
    def handle(self):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as daemon:
            daemon.connect(self.server.daemon)
            peers = {self.request: daemon, daemon: self.request}
            hold_response = False
            while ready := select.select(list(peers), [], [], 30)[0]:
                for source in ready:
                    try:
                        data = source.recv(65536)
                        if not data:
                            return
                        if source is self.request:
                            resize = re.match(rb'POST \S*/containers/([a-f0-9]+)/resize\?', data)
                            if resize:
                                hold_response = self.server.hold_first_resize(resize[1].decode())
                        elif hold_response:
                            self.server.viewport_changed.wait(2)
                            time.sleep(0.25)
                            hold_response = False
                        peers[source].sendall(data)
                    except (BrokenPipeError, ConnectionResetError):
                        return


class DockerResizeRace(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def __init__(self, path, daemon):
        super().__init__(path, DockerConnection)
        self.daemon = daemon
        self.initial_resize = threading.Event()
        self.viewport_changed = threading.Event()
        self.lock = threading.Lock()
        self.container = None

    def hold_first_resize(self, container):
        with self.lock:
            if self.container is not None:
                return False
            self.container = container
            self.initial_resize.set()
            return True

    def remove_test_container(self):
        if self.container:
            subprocess.run(
                ['docker', '--host', f'unix://{self.daemon}', 'rm', '-f', self.container],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
            )
