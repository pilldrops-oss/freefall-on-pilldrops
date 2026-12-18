"""Freefall control panel: one interactive Freefall session, driven from a browser.

Serves the page, streams the client's events (Server-Sent Events), forwards
requests and stops to the client's stdin, and serves screenshots of the desktop.
Standard library only; it runs on the Python bundled with Freefall.
"""

import json
import os
import queue
import socket
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("PANEL_PORT", "8080"))
SCREEN = "/tmp/panel-screen.jpg"
HISTORY = 400
BRAIN = ("127.0.0.1", 8765)


def client_command():
    cmd = ["freefall-linux", "--mode", "drive", "--yes", "--unattended", "--interactive"]
    if os.environ.get("FF_APP"):
        cmd += ["--private", os.environ["FF_APP"]]
    return cmd


def wait_for_brain():
    """The brain starts after this panel; connecting earlier only fails."""
    while True:
        try:
            socket.create_connection(BRAIN, timeout=1).close()
            return
        except OSError:
            time.sleep(1)


class Session:
    """Keeps one freefall-linux --interactive running and fans its events out."""

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.history = []
        self.listeners = []

    def publish(self, event):
        line = json.dumps(event)
        with self.lock:
            self.history = (self.history + [line])[-HISTORY:]
            listeners = list(self.listeners)
        for q in listeners:
            q.put(line)

    def run_forever(self):
        env = dict(os.environ, DISPLAY=":0", DBUS_SESSION_BUS_ADDRESS="unix:path=/tmp/dbus-session")
        while True:
            wait_for_brain()
            proc = subprocess.Popen(
                client_command(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT, text=True, bufsize=1, env=env,
            )
            with self.lock:
                self.proc = proc
            self.publish({"type": "client", "state": "connected"})
            for raw in proc.stdout:
                raw = raw.rstrip("\n")
                try:
                    event = json.loads(raw)
                except ValueError:
                    event = {"type": "info", "text": raw}
                self.publish(event if isinstance(event, dict) else {"type": "info", "text": raw})
            proc.wait()
            with self.lock:
                self.proc = None
            self.publish({"type": "client", "state": "restarting", "code": proc.returncode})
            time.sleep(2)

    def send(self, line):
        with self.lock:
            proc = self.proc
        if proc is None:
            return False
        try:
            proc.stdin.write(line + "\n")
            proc.stdin.flush()
        except OSError:
            return False
        return True

    def stop_all(self):
        """Ends the session and drops the queue. Closing stdin lets the client
        release held input and exit on its own; SIGINT would not reach it, since
        a process started in the background ignores it."""
        with self.lock:
            proc = self.proc
        if proc is None:
            return
        try:
            proc.stdin.close()
        except OSError:
            pass
        threading.Timer(3, lambda: proc.poll() is None and proc.terminate()).start()

    def subscribe(self):
        q = queue.Queue()
        with self.lock:
            backlog = list(self.history)
            self.listeners.append(q)
        return q, backlog

    def unsubscribe(self, q):
        with self.lock:
            self.listeners.remove(q)


session = Session()
screen_lock = threading.Lock()
screen_taken = 0.0


def take_screen():
    global screen_taken
    with screen_lock:
        if time.monotonic() - screen_taken > 0.5:
            subprocess.run(["scrot", "-o", "-q", "55", SCREEN], env=dict(os.environ, DISPLAY=":0"), check=False)
            screen_taken = time.monotonic()
        with open(SCREEN, "rb") as f:
            return f.read()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, body=b"", ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/":
            with open(os.path.join(HERE, "index.html"), "rb") as f:
                self.reply(200, f.read(), "text/html; charset=utf-8")
        elif path == "/screen.jpg":
            try:
                self.reply(200, take_screen(), "image/jpeg")
            except OSError:
                self.reply(503, b'{"error":"no screenshot yet"}')
        elif path == "/events":
            self.events()
        else:
            self.reply(404, b'{"error":"not found"}')

    def events(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        q, backlog = session.subscribe()
        try:
            for line in backlog:
                self.wfile.write(f"data: {line}\n\n".encode())
            self.wfile.flush()
            while True:
                try:
                    line = q.get(timeout=15)
                    self.wfile.write(f"data: {line}\n\n".encode())
                except queue.Empty:
                    self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
        except OSError:
            pass
        finally:
            session.unsubscribe(q)

    def do_POST(self):
        # A custom header keeps other sites' forms from posting here: browsers
        # only send it from this page's own scripts.
        if self.headers.get("X-Freefall-Panel") != "1":
            self.reply(403, b'{"error":"missing X-Freefall-Panel header"}')
            return
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        except ValueError:
            self.reply(400, b'{"error":"body must be JSON"}')
            return
        path = self.path.split("?")[0]
        if path == "/request":
            text = " ".join(str(body.get("text", "")).split())
            if not text:
                self.reply(400, b'{"error":"empty request"}')
                return
            ok = session.send(text)
        elif path == "/stop":
            ok = isinstance(body.get("id"), int) and session.send(f"/stop {body['id']}")
        elif path == "/stop-all":
            session.stop_all()
            ok = True
        else:
            self.reply(404, b'{"error":"not found"}')
            return
        self.reply(200 if ok else 503, json.dumps({"ok": ok}).encode())


if __name__ == "__main__":
    threading.Thread(target=session.run_forever, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
