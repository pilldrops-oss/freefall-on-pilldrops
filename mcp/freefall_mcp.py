#!/usr/bin/env python3
"""Freefall MCP server: lets Claude Code, Claude Desktop or any MCP client drive a Freefall agent.

Speaks MCP over stdio (newline-delimited JSON-RPC). Standard library only.

  FREEFALL_URL    the agent's panel address, e.g. https://<sandbox>.pilldrops.app  (or http://127.0.0.1:8080 inside the sandbox)
  FREEFALL_TOKEN  the sandbox access token (the ?token= value), if the address needs one

Tools: freefall_run_task, freefall_status, freefall_wait, freefall_stop, freefall_screenshot
(change-gated: says so instead of resending an unchanged picture), freefall_ask, freefall_record.
"""
import base64
import json
import os
import queue
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ.get("FREEFALL_URL", "http://127.0.0.1:8080").rstrip("/")
TOKEN = os.environ.get("FREEFALL_TOKEN", "")
PROTOCOL = "2025-06-18"
VERSION = "1.0.0"
last_frame = None  # frame id of the screenshot last returned


def url(path, **query):
    if TOKEN:
        query["token"] = TOKEN
    return BASE + path + ("?" + urllib.parse.urlencode(query) if query else "")


def post(path, body=None):
    req = urllib.request.Request(url(path), json.dumps(body or {}).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "X-Freefall-Panel": "1"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read() or b"{}")


def events(wait=0.0, stop=None):
    """Replay the agent's event stream: the backlog and snapshot first, then live events for up to
    `wait` seconds. Ends when stop(event) is true, when the time is up, or (wait=0) after the snapshot."""
    lines = queue.Queue()

    def reader():
        try:
            with urllib.request.urlopen(url("/events"), timeout=30 + wait) as r:
                for raw in r:
                    if raw.startswith(b"data: "):
                        lines.put(json.loads(raw[6:]))
        except Exception:
            pass
        lines.put(None)

    threading.Thread(target=reader, daemon=True).start()
    deadline = time.time() + wait
    snapshot_done = False
    while True:
        try:
            ev = lines.get(timeout=max(0.1, deadline - time.time()) if wait else 10)
        except queue.Empty:
            return
        if ev is None:
            return
        yield ev
        # The snapshot ends with a chat_state event that carries no timestamp.
        if ev.get("type") == "chat_state" and "at" not in ev and not snapshot_done:
            snapshot_done = True
            if not wait:
                return
        if stop and stop(ev):
            return
        if wait and time.time() >= deadline:
            return


def summarize():
    """Current state, built from the replayed events."""
    tasks, queue, label, chat_busy, say = {}, [], None, False, None
    for ev in events(wait=0):
        t = ev.get("type")
        if t == "task":
            tasks.setdefault(ev["id"], {"steps": []}).update(title=ev.get("title"), state=ev.get("state"))
        elif t == "command":
            line = ev.get("line", "")
            active = [k for k, v in tasks.items() if v.get("state") == "active"]
            if active and not line.startswith("wait"):
                tasks[active[-1]]["steps"].append(line)
            if line.startswith("done "):
                for k in active:
                    tasks[k]["summary"] = line[5:].strip('"')
        elif t == "queue":
            queue = ev.get("items", [])
        elif t == "label":
            label = ev.get("label")
        elif t == "chat_state":
            chat_busy = ev.get("busy")
        elif t == "say":
            say = ev.get("text")
    active = next(((k, v) for k, v in tasks.items() if v.get("state") == "active"), None)
    lines = []
    if active:
        lines.append(f"Working on: {active[1]['title']}")
        if active[1]["steps"]:
            lines.append("Last step: " + active[1]["steps"][-1])
    else:
        lines.append("Idle.")
        done = [v for v in tasks.values() if v.get("state") in ("done", "stopped")]
        if done:
            d = done[-1]
            lines.append(f"Last task ({d['state']}): {d.get('title')}" + (f" - {d['summary']}" if d.get("summary") else ""))
    if label:
        lines.append(f"Status: {label}")
    if queue:
        lines.append("Queued: " + "; ".join(str(q.get("text", q)) for q in queue))
    if chat_busy:
        lines.append("The assistant is replying.")
    if say and not active:
        lines.append(f"Freefall said: {say}")
    return "\n".join(lines), active is not None


def tool_run_task(a):
    text = " ".join(str(a.get("task", "")).split())
    if not text:
        raise ValueError("task is empty")
    r = post("/request", {"text": text})
    return "Queued behind the current task." if r.get("queued") else "Started."


def tool_status(a):
    return summarize()[0]


def tool_wait(a):
    timeout = min(float(a.get("timeout_s") or 120), 600)
    deadline = time.time() + timeout
    while time.time() < deadline:
        text, busy = summarize()
        if not busy and "Queued:" not in text:
            return text
        time.sleep(2)
    return "Still working after %d seconds.\n%s" % (timeout, summarize()[0])


def tool_stop(a):
    post("/stop-all" if a.get("everything", True) else "/chat/stop")
    return "Stopped."


def tool_screenshot(a):
    global last_frame
    q = {"t": int(time.time() * 1000)}
    if last_frame and not a.get("force"):
        q["have"] = last_frame
    try:
        with urllib.request.urlopen(url("/screen.jpg", **q), timeout=30) as r:
            if r.status == 204:
                return [{"type": "text", "text": "The screen has not changed since the last screenshot."}]
            last_frame = r.headers.get("X-Frame")
            data = r.read()
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"no screenshot yet ({exc.code})")
    return [{"type": "image", "data": base64.b64encode(data).decode(), "mimeType": "image/jpeg"}]


def tool_ask(a):
    text = " ".join(str(a.get("message", "")).split())
    if not text:
        raise ValueError("message is empty")
    timeout = min(float(a.get("timeout_s") or 180), 600)
    start = time.time()
    post("/chat", {"text": text})
    reply = None
    for ev in events(wait=timeout, stop=lambda e: e.get("type") == "chat_state" and not e.get("busy") and e.get("at", 0) > start):
        if ev.get("type") == "chat_reply" and ev.get("at", 0) >= start:
            reply = ev.get("text")
    return reply or "No reply yet; check freefall_status."


def tool_record(a):
    if a.get("action") == "stop":
        return "Saved " + str(post("/record/stop").get("saved"))
    return "Recording to " + str(post("/record/start").get("file"))


S = lambda props, req=(): {"type": "object", "properties": props, "required": list(req)}
TOOLS = {
    "freefall_run_task": (tool_run_task, "Give the Freefall desktop agent a task (it sees the screen and uses mouse and keyboard). Returns at once; use freefall_wait or freefall_status for the outcome.",
                          S({"task": {"type": "string", "description": "What to do, in plain words."}}, ["task"])),
    "freefall_status": (tool_status, "What the agent is doing now: current task, last step, queue, last result.", S({})),
    "freefall_wait": (tool_wait, "Block until the agent has finished all its tasks, then return the result.",
                      S({"timeout_s": {"type": "number", "description": "Max seconds, default 120."}})),
    "freefall_stop": (tool_stop, "Stop the current desktop task and clear the queue.", S({"everything": {"type": "boolean"}})),
    "freefall_screenshot": (tool_screenshot, "Screenshot of the agent's desktop. Change-gated: if nothing changed since the last one, says so instead of resending.",
                            S({"force": {"type": "boolean", "description": "Send the picture even if unchanged."}})),
    "freefall_ask": (tool_ask, "Talk to the agent's assistant, which runs shell commands, git and GitHub in the sandbox and hands desktop work to Freefall. Returns its reply.",
                     S({"message": {"type": "string"}, "timeout_s": {"type": "number"}}, ["message"])),
    "freefall_record": (tool_record, "Start or stop a video recording of the desktop.", S({"action": {"type": "string", "enum": ["start", "stop"]}}, ["action"])),
}


def call(name, args):
    if name not in TOOLS:
        return {"content": [{"type": "text", "text": f"unknown tool {name}"}], "isError": True}
    try:
        out = TOOLS[name][0](args or {})
        return {"content": [{"type": "text", "text": out}] if isinstance(out, str) else out}
    except Exception as exc:  # report to the model, don't crash the server
        return {"content": [{"type": "text", "text": f"{type(exc).__name__}: {exc}"}], "isError": True}


def handle(msg):
    method, mid = msg.get("method"), msg.get("id")
    if mid is None:  # notification
        return None
    if method == "initialize":
        res = {"protocolVersion": msg.get("params", {}).get("protocolVersion", PROTOCOL), "capabilities": {"tools": {}},
               "serverInfo": {"name": "freefall", "version": VERSION}}
    elif method == "tools/list":
        res = {"tools": [{"name": n, "description": d, "inputSchema": s} for n, (_, d, s) in TOOLS.items()]}
    elif method == "tools/call":
        p = msg.get("params", {})
        res = call(p.get("name"), p.get("arguments"))
    elif method == "ping":
        res = {}
    else:
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "method not found"}}
    return {"jsonrpc": "2.0", "id": mid, "result": res}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            out = handle(json.loads(line))
        except Exception as exc:
            out = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": str(exc)}}
        if out:
            sys.stdout.write(json.dumps(out) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
