"""The chat brain: a spoken conversation with Claude that acts through tools.

Claude talks with the user and decides how to do what they ask: shell commands
in this sandbox (files, git, GitHub through gh, code, tests), desktop tasks for
Freefall (anything that needs the screen), or a look at the screen. Replies
stream to the app, which reads them aloud. Runs on the Python bundled with
Freefall, which ships httpx.
"""

import base64
import json
import os
import queue
import re
import signal
import subprocess
import threading
import time
import traceback

import httpx

MODEL = os.environ.get("FREEFALL_CHAT_MODEL", "claude-sonnet-5-5")
API = "https://api.anthropic.com/v1/messages"
WORKDIR = os.path.expanduser("~/work")
HISTORY_FILE = os.path.expanduser("~/chat.json")
MAX_MESSAGES = 60
MAX_STEPS = 25
OUTPUT_LIMIT = 12000
GITHUB_VARS = ("GH_TOKEN", "GITHUB_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN", "GIT_TOKEN")
STALE_THINKING = "bound to a different conversation"  # the API's words when what came before a thinking block changed
SECRET_NAME = re.compile(r"(KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL)", re.I)

TOOLS = [
    {
        "name": "shell",
        "description": (
            "Run a bash command in this sandbox (Debian 12, as root) and get its exit code and output. "
            "Use it for anything a terminal can do: files, git, GitHub through the gh CLI, writing and "
            "running code, tests, package installs, downloads, HTTP APIs. Each call starts in ~/work; "
            "chain steps with && or cd inside the command. Long output is cut in the middle."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "timeout_s": {"type": "integer", "description": "seconds before it is stopped; default 120, at most 900"},
            },
            "required": ["command"],
        },
    },
    {
        "name": "computer_task",
        "description": (
            "Hand a task to Freefall, which sees the desktop and uses the mouse and keyboard (Chromium "
            "and other apps). Use it for websites and anything graphical. It runs in the background and "
            "you get a notice when it finishes, so tell the user you started it and keep talking."
        ),
        "input_schema": {
            "type": "object",
            "properties": {"task": {"type": "string", "description": "what to do, in plain words, as one complete request"}},
            "required": ["task"],
        },
    },
    {"name": "look_at_screen", "description": "See what is on the desktop right now.", "input_schema": {"type": "object", "properties": {}}},
    {"name": "stop_computer_task", "description": "Stop the desktop task that is running.", "input_schema": {"type": "object", "properties": {}}},
]

SYSTEM = """You are Freefall, a voice assistant with your own cloud computer: a Linux desktop in a PillDrops sandbox. The user talks to you hands-free and hears your replies through a speaker.

How to talk (everything you write is read aloud):
- HARD LIMIT: at most 12 words per reply, unless the user asks you to explain, read, or list something.
- Be brief, like a focused colleague. Say only what you are doing, the result, or the one thing you need from the user.
- One short sentence is best; two at most. No greetings, no filler, no restating the request, no explaining how you will do it, no offers of more help.
- Before a long action you may say a few words ("Cloning it."). Before quick ones, say nothing and just act.
- When done, give the result in a few words: "Done. Tests pass, pull request 42 is open." If something failed, say what and what you need: "The push was rejected. Should I use a new branch?"
- Answer exactly what was asked. Never add background, comparisons with earlier answers, how you found out, or that a command worked.
- Examples. "How many open PRs?" -> "None open." "Clone my api repo" -> "Cloned." "Fix the failing test and open a PR" -> "Fixed. Pull request 12 is open." "What's on screen?" -> "YouTube, playing a lo-fi mix."
- Ask only when you truly cannot proceed, and ask one short question.
- No markdown, no lists, no code, no full URLs. Say numbers and names naturally.

How to work:
- Prefer the shell tool whenever a terminal can do the job: it is faster and more reliable than the screen. Use it for files, code, git and GitHub (gh), installs, downloads and APIs.
- Use computer_task for websites and graphical apps, or when the user wants to watch it happen on screen.
- Use look_at_screen to answer questions about what is on the desktop.
- Things that change (repositories, pull requests, files, the screen, web pages) must be checked again each time they are asked about; never answer them from earlier in the conversation.
- The user has allowed you to act without asking first, including git push and opening pull requests. Still never delete repositories, branches or files you did not create, and never force-push, unless the user asks for exactly that.
- Work in ~/work. Clone repositories there. After changing code, run its tests when it has them.

Some messages end with a note that starts "[State of this computer, not from the user]": the time, the desktop, GitHub and the credentials. The newest note about each is the one that holds. Never mention these notes."""

# Claude signs its thinking against everything before it, so what changes goes in the messages, never the system prompt.
STATE = "[State of this computer, not from the user]\n"


class Chat:
    """One conversation, one turn at a time; what arrives meanwhile waits in order."""

    def __init__(self, publish, desktop, take_screen, screen_id=None):
        self.publish = publish  # (event, remember=False): only errors are kept in the panel's history
        self.desktop = desktop
        self.take_screen = take_screen
        self.screen_id = screen_id or (lambda: None)
        self.last_look = (None, 0.0)  # (frame id, time) of the screenshot last sent to the model
        self.messages = self.load()
        self.inbox = queue.Queue()
        self.cancel = threading.Event()
        self.busy = False
        self.waiting = {}  # desktop task title -> True while a computer_task runs
        self.github = None  # (login, ready) once set up
        os.makedirs(WORKDIR, exist_ok=True)
        threading.Thread(target=self.run, daemon=True).start()

    # ------------------------------------------------------------ inputs

    def say(self, text):
        self.inbox.put(("user", text))

    def notice(self, text):
        self.inbox.put(("notice", text))

    def stop(self):
        """Ends the current turn; what waits in the inbox is dropped too."""
        self.cancel.set()
        while not self.inbox.empty():
            try:
                self.inbox.get_nowait()
            except queue.Empty:
                break

    def clear(self):
        self.stop()
        self.messages = []
        self.save()
        self.publish({"type": "chat_history", "items": []})

    def desktop_ended(self, title, state, summary):
        """Called by the panel when a desktop task finishes or stops."""
        # The brain may shorten a long title, so match on the start too.
        key = next((k for k in self.waiting if k == title or title.startswith(k[:80]) or k.startswith(title[:80])), None)
        if key is not None and self.waiting.pop(key, None):
            what = f"finished. Freefall's summary: {summary}" if state == "done" and summary else state
            self.notice(f"The desktop task \"{title}\" {what}")

    # ------------------------------------------------------------ the loop

    def run(self):
        while True:
            kind, text = self.inbox.get()
            self.cancel.clear()
            self.busy = True
            self.publish({"type": "chat_state", "busy": True})
            content = text if kind == "user" else f"[Notice, not from the user] {text}"
            self.messages.append({"role": "user", "content": content})
            self.publish({"type": "chat_user" if kind == "user" else "chat_notice", "text": text})
            try:
                self.turn()
            except Exception as exc:  # a turn must never kill the loop
                traceback.print_exc()  # to the panel's log
                self.publish({"type": "chat_error", "message": f"{type(exc).__name__}: {exc}"[:300]}, True)
            self.close_open_tools()
            if self.messages and self.messages[-1]["role"] == "user":
                # A turn without a reply would merge into the next message; keep them apart.
                said = "Okay, I stopped." if self.cancel.is_set() else "Sorry, something went wrong and I could not answer that."
                self.messages.append({"role": "assistant", "content": said})
            self.trim()
            self.save()
            self.busy = False
            self.publish({"type": "chat_state", "busy": False})

    def turn(self):
        for _ in range(MAX_STEPS):
            if self.cancel.is_set():
                return
            blocks, stop = self.stream()
            if not blocks and not self.cancel.is_set():
                # The model can answer a tool result with nothing at all; ask once more.
                blocks, stop = self.stream()
            if not blocks:
                if not self.cancel.is_set():
                    self.publish({"type": "chat_error", "message": "I got no answer from the model; please ask again."}, True)
                return
            self.messages.append({"role": "assistant", "content": blocks})
            if stop != "tool_use" or self.cancel.is_set():
                return
            results = [self.use(b) for b in blocks if b["type"] == "tool_use"]
            self.messages.append({"role": "user", "content": results})
        self.publish({"type": "chat_error", "message": "Stopped after many steps; ask me to continue."}, True)

    def stream(self):
        key = os.environ.get("ANTHROPIC_API_KEY")
        if not key:
            raise RuntimeError("ANTHROPIC_API_KEY is not set in this sandbox.")
        self.add_state()
        body = {
            "model": MODEL,
            "max_tokens": 4096,
            "system": SYSTEM,
            "tools": TOOLS,
            "messages": self.for_model(),
            "stream": True,
        }
        headers = {"x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json"}
        blocks, stop, mid = [], None, None
        for attempt in range(3):
            try:
                with httpx.stream("POST", API, json=body, headers=headers, timeout=httpx.Timeout(120, connect=15)) as r:
                    if r.status_code in (429, 500, 529) and attempt < 2:
                        time.sleep(2 * (attempt + 1))
                        continue
                    if r.status_code != 200:
                        text = r.read().decode(errors="replace")
                        if r.status_code == 400 and STALE_THINKING in text and attempt < 2 and self.drop_thinking():
                            print(f"chat: dropped stale thinking: {text}", flush=True)
                            body["messages"] = self.for_model()
                            continue
                        raise RuntimeError(f"model error {r.status_code}: {text[:200]}")
                    for line in r.iter_lines():
                        if self.cancel.is_set():
                            break
                        if not line.startswith("data: "):
                            continue
                        ev = json.loads(line[6:])
                        t = ev.get("type")
                        if t == "message_start":
                            mid = ev["message"]["id"]
                        elif t == "content_block_start":
                            # Kept as sent: thinking blocks must go back unchanged when a turn continues.
                            b = dict(ev["content_block"])
                            if b["type"] == "tool_use":
                                b["_json"] = ""
                            blocks.append(b)
                        elif t == "content_block_delta":
                            d, b = ev["delta"], blocks[-1]
                            if d["type"] == "text_delta":
                                b["text"] += d["text"]
                                self.publish({"type": "chat_delta", "mid": mid, "text": d["text"]})
                            elif d["type"] == "input_json_delta":
                                b["_json"] += d["partial_json"]
                            elif d["type"] == "thinking_delta":
                                b["thinking"] = b.get("thinking", "") + d["thinking"]
                            elif d["type"] == "signature_delta":
                                b["signature"] = d["signature"]
                        elif t == "content_block_stop":
                            b = blocks[-1]
                            if b["type"] == "tool_use":
                                b["input"] = json.loads(b.pop("_json") or "{}")
                            b["_done"] = True
                        elif t == "message_delta":
                            stop = ev["delta"].get("stop_reason")
                break
            except httpx.HTTPError as exc:
                if attempt == 2:
                    raise RuntimeError(f"could not reach the model: {exc}") from None
                time.sleep(2)
        # A cancelled stream can end inside a block: keep only finished, non-empty ones.
        blocks = [b for b in blocks if b.pop("_done", False) and not (b["type"] == "text" and not b["text"].strip())]
        if not any(b["type"] in ("text", "tool_use") for b in blocks):
            blocks = []  # thinking alone is no answer
        text = "".join(b["text"] for b in blocks if b["type"] == "text").strip()
        if text:
            self.publish({"type": "chat_reply", "mid": mid, "text": text})
        return blocks, stop

    # ------------------------------------------------------------ tools

    def use(self, block):
        name, args, tid = block["name"], block["input"], block["id"]
        self.publish({"type": "chat_tool", "tid": tid, "name": name, "input": args})
        try:
            if name == "shell":
                ok, out = self.shell(str(args.get("command", "")), args.get("timeout_s") or 120)
                content = out
            elif name == "computer_task":
                task = " ".join(str(args.get("task", "")).split())
                self.waiting[task] = True
                queued = self.desktop.request(task)
                ok, content = True, "Queued behind the current desktop task." if queued else "Started on the desktop."
                out = content
            elif name == "look_at_screen":
                shot = self.take_screen()
                fid = self.screen_id()
                if fid is not None and fid == self.last_look[0] and time.time() - self.last_look[1] < 90:
                    # Change-gated: same picture as the screenshot already in the conversation.
                    ok = True
                    out = content = "The screen has not changed since the last screenshot."
                else:
                    self.last_look = (fid, time.time())
                    data = base64.b64encode(shot).decode()
                    ok, out = True, "screenshot"
                    content = [{"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": data}}]
            elif name == "stop_computer_task":
                ok = self.desktop.stop_active()
                out = content = "Stopped the desktop task." if ok else "No desktop task was running."
            else:
                ok, out = False, f"unknown tool {name}"
                content = out
        except Exception as exc:
            ok, out = False, f"{type(exc).__name__}: {exc}"
            content = out
        self.publish({"type": "chat_tool_result", "tid": tid, "ok": ok, "output": out[-1500:] if isinstance(out, str) else ""})
        return {"type": "tool_result", "tool_use_id": tid, "content": content, **({} if ok else {"is_error": True})}

    def shell(self, command, timeout):
        timeout = max(1, min(int(timeout), 900))
        self.setup_github()
        proc = subprocess.Popen(
            ["bash", "-lc", command], cwd=WORKDIR, env=self.env(), stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True,
        )
        chunks = []
        reader = threading.Thread(target=lambda: chunks.append(proc.stdout.read()), daemon=True)
        reader.start()
        deadline = time.monotonic() + timeout
        why = None
        while proc.poll() is None:
            if self.cancel.is_set():
                why = "stopped by the user"
            elif time.monotonic() > deadline:
                why = f"timed out after {timeout} s"
            if why:
                os.killpg(proc.pid, signal.SIGKILL)
                break
            time.sleep(0.2)
        proc.wait()
        reader.join(5)
        out = b"".join(chunks).decode(errors="replace")
        if len(out) > OUTPUT_LIMIT:
            half = OUTPUT_LIMIT // 2
            out = out[:half] + f"\n… {len(out) - OUTPUT_LIMIT} characters cut …\n" + out[-half:]
        head = f"exit {proc.returncode}" + (f" ({why})" if why else "")
        return proc.returncode == 0 and not why, f"{head}\n{out}".strip()

    def env(self):
        env = dict(os.environ, DISPLAY=":0", GIT_TERMINAL_PROMPT="0", GH_PROMPT_DISABLED="1", PAGER="cat", GIT_PAGER="cat")
        token = next((os.environ[v] for v in GITHUB_VARS if os.environ.get(v)), None)
        if token:
            env["GH_TOKEN"] = env["GITHUB_TOKEN"] = token
        return env

    def setup_github(self):
        """Once: let git use the attached GitHub token over HTTPS and name commits after its owner."""
        if self.github is not None or not any(os.environ.get(v) for v in GITHUB_VARS):
            return
        script = (
            "git config --global credential.helper '!f() { echo username=x-access-token; echo \"password=$GH_TOKEN\"; }; f' && "
            "u=$(curl -fsS -H \"Authorization: Bearer $GH_TOKEN\" https://api.github.com/user) && "
            "login=$(printf %s \"$u\" | python3 -c 'import json,sys; print(json.load(sys.stdin)[\"login\"])') && "
            "git config --global user.name \"$login\" && "
            "git config --global user.email \"$login@users.noreply.github.com\" && echo \"$login\""
        )
        r = subprocess.run(["bash", "-lc", script], env=self.env(), capture_output=True, text=True, timeout=30)
        login = r.stdout.strip().splitlines()[-1] if r.returncode == 0 and r.stdout.strip() else None
        self.github = (login, bool(login))

    # ------------------------------------------------------------ context

    def now(self):
        """The part of the state that changes all the time."""
        return f"- Time: {time.strftime('%A %d %B %Y, %H:%M UTC', time.gmtime())}\n- Desktop: {self.desktop.describe()}\n"

    def setup(self):
        """The part of the state that rarely changes."""
        names = sorted(k for k in os.environ if SECRET_NAME.search(k) and k != "ANTHROPIC_API_KEY")
        if any(os.environ.get(v) for v in GITHUB_VARS):
            if self.github and self.github[1]:
                gh = f"GitHub: signed in as {self.github[0]} (git and gh are set up)."
            else:
                gh = "GitHub: a token is attached; git and gh use it."
        else:
            gh = "GitHub: no token is attached to this sandbox, so private repositories and pushes will fail. Public repositories can still be cloned."
        return (
            f"- {gh}\n"
            f"- Credentials attached to this sandbox (environment variable names): {', '.join(names) or 'none'}.\n"
            "- Tools installed include git, gh, curl, python3 and Chromium; install anything else with apt-get or pip."
        )

    def add_state(self):
        """Puts what changed since the last note on the newest message, where it stays."""
        newest = self.messages[-1]
        if "state" in newest:
            return  # already sent: this is a second try
        known = {}
        for m in self.messages:
            known.update(m.get("state", {}))
        state = {"now": self.now(), "setup": self.setup()}
        newest["state"] = {k: v for k, v in state.items() if known.get(k) != v}

    def drop_thinking(self):
        """Removes all thinking from the history; False when there was none."""
        found = False
        for m in self.messages:
            if isinstance(m["content"], list):
                kept = [b for b in m["content"] if b.get("type") not in ("thinking", "redacted_thinking")]
                found = found or len(kept) < len(m["content"])
                m["content"] = kept
        return found

    def for_model(self):
        """The history as sent: screenshots older than the last one become a note, to keep requests small."""
        last_image = max((i for i, m in enumerate(self.messages) if self.has_image(m)), default=-1)
        out = []
        for i, m in enumerate(self.messages):
            if i != last_image and self.has_image(m):
                m = {**m, "content": [
                    {**c, "content": "[screenshot shown earlier]"} if c.get("type") == "tool_result" and isinstance(c.get("content"), list) else c
                    for c in m["content"]
                ]}
            content = m["content"]
            if m.get("state"):
                blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content
                content = blocks + [{"type": "text", "text": STATE + "".join(m["state"].values())}]
            out.append({"role": m["role"], "content": content})
        return out

    @staticmethod
    def has_image(m):
        return isinstance(m["content"], list) and any(
            c.get("type") == "tool_result" and isinstance(c.get("content"), list) for c in m["content"])

    def close_open_tools(self):
        """A stopped turn can leave tool calls without results, which the API refuses: answer them."""
        if self.messages and self.messages[-1]["role"] == "assistant" and isinstance(self.messages[-1]["content"], list):
            open_ids = [b["id"] for b in self.messages[-1]["content"] if b.get("type") == "tool_use"]
            if open_ids:
                self.messages.append({"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": t, "content": "stopped by the user", "is_error": True} for t in open_ids]})
                self.messages.append({"role": "assistant", "content": "Okay, I stopped."})

    def trim(self):
        while len(self.messages) > MAX_MESSAGES or (self.messages and not isinstance(self.messages[0]["content"], str)):
            self.messages.pop(0)
            # Never start on an assistant turn or a tool result.
            while self.messages and (self.messages[0]["role"] != "user" or not isinstance(self.messages[0]["content"], str)):
                self.messages.pop(0)

    # ------------------------------------------------------------ history

    def load(self):
        try:
            with open(HISTORY_FILE) as f:
                return json.load(f)
        except (OSError, ValueError):
            return []

    def save(self):
        tmp = HISTORY_FILE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self.without_images(), f)
        os.replace(tmp, HISTORY_FILE)

    def without_images(self):
        return [m if not self.has_image(m) else {**m, "content": [
            {**c, "content": "[screenshot]"} if c.get("type") == "tool_result" and isinstance(c.get("content"), list) else c
            for c in m["content"]]} for m in self.messages]

    def transcript(self):
        """What the app shows: the user's words, the replies, and the tools used."""
        items = []
        for m in self.messages:
            if isinstance(m["content"], str):
                if m["role"] == "user":
                    notice = m["content"].startswith("[Notice, not from the user] ")
                    items.append({"role": "notice" if notice else "user", "text": m["content"].removeprefix("[Notice, not from the user] ")})
                else:
                    items.append({"role": "assistant", "text": m["content"]})
                continue
            for c in m["content"]:
                if c.get("type") == "text" and c["text"].strip():
                    items.append({"role": "assistant", "text": c["text"].strip()})
                elif c.get("type") == "tool_use":
                    items.append({"role": "tool", "tid": c["id"], "name": c["name"], "input": c["input"]})
                elif c.get("type") == "tool_result":
                    out = c["content"] if isinstance(c["content"], str) else "screenshot"
                    items.append({"role": "tool_result", "tid": c["tool_use_id"], "ok": not c.get("is_error"), "output": out[-1500:]})
        return items
