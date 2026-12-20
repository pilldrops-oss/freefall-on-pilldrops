"""Freefall control panel: one interactive Freefall session, driven from a browser.

Serves the page, streams the client's events (Server-Sent Events), forwards
requests and stops to the client's stdin, serves screenshots of the desktop and
records it to video with the current action as a caption. The Freefall Control
app calls the same endpoints from its own origin, so every response allows any
origin: the sandbox's access token in the URL is what guards them.
Standard library only; it runs on the Python bundled with Freefall.
"""

import json
import os
import queue
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
# The Freefall app (docs/), served on this agent's own preview so it can drive this one agent.
APP = os.path.join(os.path.dirname(HERE), "docs")
APP_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/sw.js": ("sw.js", "text/javascript; charset=utf-8"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"),
    "/version.json": ("version.json", "application/json"),
    "/icon-192.png": ("icon-192.png", "image/png"),
    "/icon-512.png": ("icon-512.png", "image/png"),
    "/icon-maskable-512.png": ("icon-maskable-512.png", "image/png"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
    "/apple-touch-icon.png": ("apple-touch-icon.png", "image/png"),
    **{f"/voices/{v}.mp3": (f"voices/{v}.mp3", "audio/mpeg") for v in ("af_heart", "af_bella", "am_michael", "bf_emma", "bm_george")},
}
sys.path.insert(0, HERE)  # python -I leaves the script's folder off the path

from chat import Chat  # noqa: E402
PORT = int(os.environ.get("PANEL_PORT", "8080"))
SCREEN = "/tmp/panel-screen.jpg"
CAPTION = "/tmp/ff-caption.txt"
RECORDINGS = os.path.expanduser("~/recordings")
RECORDING_NAME = re.compile(r"^freefall-\d{8}-\d{6}\.mp4$")
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
SCREEN_SIZE = os.environ.get("SCREEN_SIZE", "1920x1080")
HISTORY = 400
BRAIN = ("127.0.0.1", 8765)
VOICE = "http://127.0.0.1:8770"  # voice.py: Whisper and Kokoro, once voice-setup.sh has built them
MAX_AUDIO = 20 * 1024 * 1024
STOP_WORDS = re.compile(r"^(stop|stop it|stop that|cancel|be quiet|quiet|shut up|stop everything)[.!]?$", re.I)
ANTHROPIC_KEY = re.compile(r"sk-ant-[A-Za-z0-9_-]{20,300}")
MUTE_WORDS = re.compile(r"^(stop listening|mute|mute yourself|go to sleep)[.!]?$", re.I)
DISPLAY_ENV = {"DISPLAY": ":0", "DBUS_SESSION_BUS_ADDRESS": "unix:path=/tmp/dbus-session"}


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


def write_caption(text):
    """Atomic, so the recorder never reads half a caption."""
    tmp = CAPTION + ".tmp"
    with open(tmp, "w") as f:
        f.write(text)
    os.replace(tmp, CAPTION)


class Session:
    """Keeps one freefall-linux --interactive running and fans its events out."""

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.history = []
        self.listeners = []
        self.task = ""
        self.active = None  # the desktop task running: (id, title)
        self.summary = ""
        self.on_task_end = None  # (title, state, summary) -> None
        self.pending = []  # requests waiting for the brain: [{"qid", "text"}]
        self.next_qid = 1
        self.busy = False

    def publish(self, event, remember=True):
        """remember=False: live only. The chat sends its history as one snapshot instead."""
        event.setdefault("at", round(time.time(), 3))
        line = json.dumps(event)
        with self.lock:
            if remember:
                self.history = (self.history + [line])[-HISTORY:]
            listeners = list(self.listeners)
        for q in listeners:
            q.put(line)
        self.caption(event)
        self.track(event)

    def track(self, event):
        kind = event.get("type")
        if kind == "task" and event.get("state") == "active":
            self.active, self.summary = (event.get("id"), str(event.get("title", ""))), ""
        elif kind == "command":
            done = re.match(r'^done\s+"(.*)"$', str(event.get("line", "")))
            if done:
                self.summary = done.group(1).replace('\\"', '"')
        elif kind == "task" and event.get("state") in ("done", "stopped"):
            self.active = None
            if self.on_task_end:
                self.on_task_end(str(event.get("title", "")), event["state"], self.summary)

    def describe(self):
        with self.lock:
            queued = len(self.pending)
        now = f"working on \"{self.active[1]}\"" if self.active else "idle"
        return now + (f", {queued} more desktop task(s) queued" if queued else "")

    def stop_active(self):
        active = self.active
        return bool(active) and self.send(f"/stop {active[0]}")

    def caption(self, event):
        """The recording's caption: the task on the first line, its latest step below."""
        kind = event.get("type")
        if kind == "task" and event.get("state") == "active":
            self.task = str(event.get("title", ""))[:90]
            write_caption(f"Task: {self.task}\n")
        elif kind == "command" and not str(event.get("line", "")).startswith("wait "):
            line = str(event.get("line", ""))
            done = re.match(r'^done\s+"(.*)"$', line)
            step = f"Done: {done.group(1)}" if done else line
            write_caption(f"Task: {self.task}\n{step[:110]}")
        elif kind == "task" and event.get("state") == "stopped":
            write_caption(f"Stopped: {self.task}\n")

    def run_forever(self):
        env = dict(os.environ, **DISPLAY_ENV)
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
                event = event if isinstance(event, dict) else {"type": "info", "text": raw}
                self.publish(event)
                if self.ends_turn(event):
                    with self.lock:
                        self.busy = False
                    self.dispatch()
            proc.wait()
            with self.lock:
                self.proc = None
                self.busy = False
            self.publish({"type": "client", "state": "restarting", "code": proc.returncode})
            time.sleep(2)

    @staticmethod
    def ends_turn(event):
        """The brain takes the next request. Sending a little early is safe: the
        client holds a request that reaches it while the brain is still busy."""
        kind = event.get("type")
        return (
            (kind == "label" and event.get("label") in ("Listening", "Paused"))
            or (kind == "task" and event.get("state") in ("done", "stopped"))
            or (kind == "error" and event.get("code") in ("missing_key", "dry_run_only"))
        )

    def request(self, text):
        """Sends now when the brain is free, else queues. Returns whether it queued."""
        with self.lock:
            item = {"qid": self.next_qid, "text": text}
            self.next_qid += 1
            self.pending.append(item)
        self.publish_queue()
        self.dispatch()
        with self.lock:
            return any(p["qid"] == item["qid"] for p in self.pending)

    def dispatch(self):
        with self.lock:
            if self.busy or self.proc is None or not self.pending:
                return
            item = self.pending.pop(0)
            self.busy = True
        self.publish_queue()
        if not self.send(item["text"]):
            with self.lock:
                self.pending.insert(0, item)
                self.busy = False
            self.publish_queue()

    def remove_queued(self, qid):
        with self.lock:
            before = len(self.pending)
            self.pending = [p for p in self.pending if p["qid"] != qid]
            removed = len(self.pending) != before
        self.publish_queue()
        return removed

    def clear_queue(self):
        with self.lock:
            self.pending = []
        self.publish_queue()

    def queue_event(self):
        with self.lock:
            return {"type": "queue", "items": [dict(p) for p in self.pending]}

    def publish_queue(self):
        self.publish(self.queue_event())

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
        self.clear_queue()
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


class Recorder:
    """One ffmpeg recording of the whole desktop at a time, captioned live."""

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.name = None

    def start(self):
        with self.lock:
            if self.proc is not None and self.proc.poll() is None:
                return self.name
            if not shutil.which("ffmpeg"):
                raise RuntimeError("the recorder is still installing; try again in a minute")
            os.makedirs(RECORDINGS, exist_ok=True)
            if not os.path.exists(CAPTION):
                write_caption("Freefall\n")
            name = time.strftime("freefall-%Y%m%d-%H%M%S.mp4")
            vf = []
            if os.path.exists(FONT):
                vf = ["-vf", (
                    f"drawtext=fontfile={FONT}:textfile={CAPTION}:reload=1:expansion=none"
                    ":fontsize=26:fontcolor=white:line_spacing=6:box=1:boxcolor=black@0.65:boxborderw=14"
                    ":x=24:y=h-th-24"
                )]
            self.proc = subprocess.Popen(
                ["ffmpeg", "-y", "-loglevel", "error", "-f", "x11grab", "-framerate", "10",
                 "-video_size", SCREEN_SIZE, "-i", ":0.0", *vf, "-c:v", "libx264", "-preset", "ultrafast",
                 "-crf", "28", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                 os.path.join(RECORDINGS, name)],
                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                env=dict(os.environ, **DISPLAY_ENV),
            )
            self.name = name
            return name

    def stop(self):
        with self.lock:
            proc, name, self.proc = self.proc, self.name, None
        if proc is None or proc.poll() is not None:
            return None
        try:
            proc.stdin.write(b"q")  # ffmpeg finishes the file properly on q
            proc.stdin.flush()
            proc.wait(timeout=20)
        except (OSError, subprocess.TimeoutExpired):
            proc.terminate()
        return name

    def recording(self):
        with self.lock:
            return self.name if self.proc is not None and self.proc.poll() is None else None


def list_recordings():
    if not os.path.isdir(RECORDINGS):
        return []
    names = sorted((n for n in os.listdir(RECORDINGS) if RECORDING_NAME.match(n)), reverse=True)
    return [{"name": n, "bytes": os.path.getsize(os.path.join(RECORDINGS, n))} for n in names]


session = Session()
recorder = Recorder()
chat = None  # made below, once take_screen exists
screen_lock = threading.Lock()
screen_taken = 0.0
screen_id = 0      # bumps only when the picture really changed
screen_sig = None  # tiny grayscale thumbnail of the last accepted frame
SIG_SIZE = (64, 36)
MEAN_DELTA = 1.2   # average brightness change (0-255) that counts as a change
SPOT_DELTA = 48    # or one thumbnail cell changing this much (a dialog, a button)


def screen_signature(path):
    """Thumbnail of the screenshot, or None when Pillow is missing (then every capture counts as changed)."""
    try:
        from PIL import Image
        with Image.open(path) as im:
            return list(im.convert("L").resize(SIG_SIZE).getdata())
    except Exception:
        return None


def screen_changed(old, new):
    if old is None or new is None or len(old) != len(new):
        return True
    diffs = [abs(a - b) for a, b in zip(old, new)]
    return sum(diffs) / len(diffs) > MEAN_DELTA or max(diffs) > SPOT_DELTA


def take_screen():
    """The current screenshot. Change-gated: a capture that looks the same as the last one
    (a blinking cursor, a clock) keeps the old frame and its id, so viewers can skip it."""
    return grab_screen()[1]


def grab_screen():
    """(frame id, jpeg bytes)."""
    global screen_taken, screen_id, screen_sig
    with screen_lock:
        if time.monotonic() - screen_taken > 0.5:
            fresh = SCREEN.replace(".jpg", "-new.jpg")  # scrot picks the format from the extension
            subprocess.run(["scrot", "-o", "-q", "55", fresh], env=dict(os.environ, **DISPLAY_ENV), check=False)
            screen_taken = time.monotonic()
            if os.path.exists(fresh):
                sig = screen_signature(fresh)
                if screen_id == 0 or screen_changed(screen_sig, sig):
                    os.replace(fresh, SCREEN)
                    screen_sig = sig
                    screen_id += 1
        with open(SCREEN, "rb") as f:
            return screen_id, f.read()


chat = Chat(lambda event, remember=False: session.publish(event, remember), session, take_screen, lambda: screen_id)


def voice_call(path, body=None, ctype="application/json", timeout=60):
    """(status, bytes, content type) from the voice service; 503 while it is not running."""
    req = urllib.request.Request(VOICE + path, data=body, method="POST" if body is not None else "GET",
                                 headers={"Content-Type": ctype})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read(), r.headers.get("Content-Type", "application/octet-stream")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(), "application/json"
    except OSError:
        return 503, b'{"ready": false, "error": "voice is still getting ready"}', "application/json"
session.on_task_end = chat.desktop_ended


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Expose-Headers", "X-Frame")
        super().end_headers()

    def reply(self, code, body=b"", ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def reply_json(self, code, value):
        self.reply(code, json.dumps(value).encode())

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Freefall-Panel")
        self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path in APP_FILES:
            with open(os.path.join(APP, APP_FILES[path][0]), "rb") as f:
                self.reply(200, f.read(), APP_FILES[path][1])
        elif path == "/screen.jpg":
            try:
                frame, jpeg = grab_screen()
                if self.path.partition("have=")[2].split("&")[0] == str(frame):
                    # Same picture the viewer already has: nothing to send.
                    self.send_response(204)
                    self.send_header("X-Frame", str(frame))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                else:
                    self.send_response(200)
                    self.send_header("Content-Type", "image/jpeg")
                    self.send_header("Content-Length", str(len(jpeg)))
                    self.send_header("X-Frame", str(frame))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(jpeg)
            except OSError:
                self.reply_json(503, {"error": "no screenshot yet"})
        elif path == "/voice/status":
            code, body, ctype = voice_call("/status", timeout=3)
            self.reply(200, body if code == 200 else b'{"ready": false}', "application/json")
        elif path == "/events":
            self.events()
        elif path == "/recordings":
            self.reply_json(200, {"recording": recorder.recording(), "files": list_recordings()})
        elif path.startswith("/recordings/"):
            self.send_recording(path.removeprefix("/recordings/"))
        else:
            self.reply_json(404, {"error": "not found"})

    def send_recording(self, name):
        path = os.path.join(RECORDINGS, name)
        if not RECORDING_NAME.match(name) or not os.path.isfile(path):
            self.reply_json(404, {"error": "no such recording"})
            return
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(os.path.getsize(path)))
        self.send_header("Content-Disposition", f'attachment; filename="{name}"')
        self.end_headers()
        with open(path, "rb") as f:
            shutil.copyfileobj(f, self.wfile)

    def voice_turn(self, audio):
        """One spoken message: Whisper writes it down, then it goes to the chat, or stops it."""
        code, out, _ = voice_call("/stt", audio, "application/octet-stream", timeout=90)
        if code != 200:
            self.reply(code, out)
            return
        text = " ".join(json.loads(out).get("text", "").split())
        if not text:
            self.reply_json(200, {"text": "", "action": "none"})
            return
        if MUTE_WORDS.match(text):
            self.reply_json(200, {"text": text, "action": "mute"})
            return
        if STOP_WORDS.match(text):
            chat.stop()
            session.stop_active()
            self.reply_json(200, {"text": text, "action": "stop"})
            return
        chat.say(text)
        self.reply_json(200, {"text": text, "action": "chat"})

    def events(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        q, backlog = session.subscribe()
        try:
            for line in backlog:
                self.wfile.write(f"data: {line}\n\n".encode())
            snapshot = (
                {"type": "recording", "file": recorder.recording()},
                session.queue_event(),
                {"type": "chat_history", "items": chat.transcript()},
                {"type": "chat_state", "busy": chat.busy},
            )
            for current in snapshot:
                self.wfile.write(f"data: {json.dumps(current)}\n\n".encode())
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
        # A custom header keeps other sites' plain forms from posting here.
        if self.headers.get("X-Freefall-Panel") != "1":
            self.reply_json(403, {"error": "missing X-Freefall-Panel header"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_AUDIO:
            self.reply_json(413, {"error": "too large"})
            return
        raw = self.rfile.read(length)
        path = self.path.split("?")[0]
        if path == "/voice/turn":
            self.voice_turn(raw)
            return
        try:
            body = json.loads(raw or b"{}")
        except ValueError:
            self.reply_json(400, {"error": "body must be JSON"})
            return
        if path == "/voice/tts":
            code, audio, ctype = voice_call("/tts", json.dumps(body).encode())
            self.reply(code, audio, ctype)
            return
        if path == "/request":
            text = " ".join(str(body.get("text", "")).split())
            if not text:
                self.reply_json(400, {"error": "empty request"})
                return
            self.reply_json(200, {"ok": True, "queued": session.request(text)})
            return
        elif path == "/chat":
            text = " ".join(str(body.get("text", "")).split())
            if not text:
                self.reply_json(400, {"error": "empty message"})
                return
            chat.say(text)
            ok = True
        elif path == "/chat/stop":
            # "Stop" means everything it is doing: the reply, a command, the desktop task.
            chat.stop()
            session.stop_active()
            ok = True
        elif path == "/chat/clear":
            chat.clear()
            ok = True
        elif path == "/queue/remove":
            ok = isinstance(body.get("qid"), int) and session.remove_queued(body["qid"])
        elif path == "/queue/clear":
            session.clear_queue()
            ok = True
        elif path == "/stop":
            ok = isinstance(body.get("id"), int) and session.send(f"/stop {body['id']}")
        elif path == "/stop-all":
            session.stop_all()
            ok = True
        elif path == "/ai/key":
            # The user's own Anthropic key, after Drop's free AI credit ran out: the chat uses it at once,
            # and the brain restarts with it (start.sh runs it in a loop, records its pid and reads ~/.drop-ai.env).
            key = str(body.get("anthropic_key", ""))
            if not ANTHROPIC_KEY.fullmatch(key):
                self.reply_json(400, {"error": "that is not an Anthropic API key"})
                return
            path_env = os.path.expanduser("~/.drop-ai.env")
            fd = os.open(path_env, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                f.write(f"export ANTHROPIC_API_KEY={key}\n")
            os.environ["ANTHROPIC_API_KEY"] = key
            for name in ("DROP_AI_BASE_URL", "FREEFALL_CHAT_MODEL", "FREEFALL_ANTHROPIC_BASE_URL", "FREEFALL_PROVIDER"):
                os.environ.pop(name, None)
            try:
                with open("/tmp/freefall-brain.pid") as f:
                    os.kill(int(f.read().strip()), signal.SIGTERM)
            except (OSError, ValueError):
                pass  # no brain running: the loop in start.sh starts the next one with the key
            ok = True
        elif path == "/record/start":
            try:
                name = recorder.start()
            except RuntimeError as exc:
                self.reply_json(503, {"error": str(exc)})
                return
            session.publish({"type": "recording", "file": name})
            self.reply_json(200, {"ok": True, "file": name})
            return
        elif path == "/record/stop":
            name = recorder.stop()
            session.publish({"type": "recording", "file": None, "saved": name})
            self.reply_json(200, {"ok": True, "saved": name})
            return
        else:
            self.reply_json(404, {"error": "not found"})
            return
        self.reply_json(200 if ok else 503, {"ok": ok})


if __name__ == "__main__":
    threading.Thread(target=session.run_forever, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
