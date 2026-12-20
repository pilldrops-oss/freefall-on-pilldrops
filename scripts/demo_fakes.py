"""Local stand-ins for everything Drop talks to, for scripts/demo-local.sh. Development only.

127.0.0.1 only, no real network calls, no real keys:
  8765  the app (docs/), served without the web-font link
  8791  the account server: sign-in (OAuth with PKCE), keys, vault, sandboxes, billing and plan caps
  8792  one agent's panel: event stream, chat that listens, works and answers, a drawn desktop screenshot
  8793  Drop's service: free AI credit, usage events, and an Anthropic stand-in for testing keys
Demo controls post to /__demo on 8791 (see DEMO in docs/app.js).
"""
import base64
import hashlib
import json
import queue
import secrets
import sys
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlencode, urlparse

DOCS, APP_PORT = sys.argv[1], int(sys.argv[2])
GB = 1024
# Caps and rates as the server reports them in GET /v1/billing (Pay as you go with the raised caps).
PLANS = {
    "payg": {"id": "free", "name": "Pay as you go", "max_vcpu": 2, "max_mem_mb": 8 * GB, "max_storage_mb": 20 * GB},
    "pro": {"id": "pro", "name": "Pro", "max_vcpu": 4, "max_mem_mb": 8 * GB, "max_storage_mb": 25 * GB},
    "max": {"id": "max", "name": "Max", "max_vcpu": 8, "max_mem_mb": 16 * GB, "max_storage_mb": 60 * GB},
}
PRICING = {"vcpu_sec": 0.000014, "gb_sec": 0.0000045, "storage_gb_month": 0.15}
LOCK = threading.Lock()
# The event names Drop's service accepts; anything else is refused, as the real service does.
EVENT_NAMES = {
    "landing_view", "signin_started", "signin_done", "signin_failed", "ai_choice", "trial_granted", "trial_refused",
    "agent_create", "agent_ready", "task_started", "task_finished", "task_failed", "ai_credit_80", "ai_credit_used_up",
    "own_key_added", "plan_limit_hit", "upgrade_clicked", "connector_connected", "privacy_text_optin", "request_text_shared",
    "capacity_wait_started", "capacity_wait_ended", "agent_paused", "agent_resumed",
}
EVENT_ENUMS = {
    "capacity_wait_started": {"plan": ["free", "paid"]},
    "capacity_wait_ended": {"outcome": ["started", "cancelled", "failed"]},
    "agent_paused": {"reason": ["free_limit", "user"]},
}


def fresh():
    return {"clients": {}, "codes": {}, "keys": [], "secrets": {}, "sandboxes": {}, "plan": "payg", "out": False,
            "trial": {"state": "none", "percent_left": 100.0}, "refuse": "", "full": False, "events": [], "chat": [], "own_key": False, "busy": False, "scene": "idle"}


S = fresh()
SUBS = []  # event-stream queues of open agent pages


def emit(event):
    event["at"] = time.time()
    if event["type"].startswith("chat_") and event["type"] not in ("chat_state", "chat_delta"):
        S["chat"].append(event)
    for q in list(SUBS):
        q.put(event)


class Base(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key, X-Freefall-Panel, anthropic-version, x-api-key, anthropic-dangerous-direct-browser-access, X-Drop-Device")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Expose-Headers", "X-Frame")

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.end_headers()

    def out(self, code, body=None, ctype="application/json", headers=None):
        data = body if isinstance(body, bytes) else (json.dumps(body).encode() if body is not None else b"")
        self.send_response(code)
        self.cors()
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def key_ok(self):
        k = (self.headers.get("Authorization") or "").removeprefix("Bearer ")
        return any(x["key"] == k for x in S["keys"])


class Account(Base):
    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.path == "/oauth/authorize":
            c = S["clients"].get(q.get("client_id"))
            if not c or q.get("redirect_uri") not in c["redirect_uris"] or q.get("code_challenge_method") != "S256":
                return self.out(400, b"<h1>Connection request is invalid</h1>", "text/html")
            code = "mcpc_" + secrets.token_hex(8)
            S["codes"][code] = {"client": q["client_id"], "redirect": q["redirect_uri"], "challenge": q["code_challenge"]}
            allow = q["redirect_uri"] + "?" + urlencode({"code": code, "state": q.get("state", "")})
            deny = q["redirect_uri"] + "?" + urlencode({"error": "access_denied", "state": q.get("state", "")})
            page = f"""<!doctype html><meta name=viewport content="width=device-width"><title>Demo sign-in</title>
<body style="font:16px system-ui;max-width:420px;margin:60px auto;padding:0 20px">
<p style="color:#888">Demo account server (stand-in for pilldrops.com)</p>
<h2>Allow {c["name"]} to use your account?</h2><p>Signed in as you@example.com · Personal</p>
<p><a id="allow" href="{allow}" style="padding:10px 18px;background:#222;color:#fff;border-radius:8px;text-decoration:none">Allow</a>
&nbsp; <a id="deny" href="{deny}">Cancel</a></p></body>"""
            return self.out(200, page.encode(), "text/html")
        if u.path == "/__state":
            return self.out(200, {k: S[k] for k in ("keys", "secrets", "sandboxes", "plan", "out")})
        if not self.key_ok():
            return self.out(401, {"error": "unauthorized"})
        if u.path == "/v1/sandboxes":
            return self.out(200, list(S["sandboxes"].values()))
        if u.path.endswith("/preview-token"):
            return self.out(200, {"token": "pt_demo"})
        if u.path.startswith("/v1/sandboxes/"):
            sb = S["sandboxes"].get(u.path.split("/")[3])
            return self.out(200, sb) if sb else self.out(404, {"error": "not found"})
        if u.path == "/v1/secrets":
            return self.out(200, [{"name": n} for n in S["secrets"]])
        if u.path.startswith("/v1/secrets/") and u.path.endswith("/check"):
            ok = S["secrets"].get(u.path.split("/")[3], "").startswith("sk-ant-")
            return self.out(200, {"checked": True, "connected": ok, "models": 14 if ok else 0, "error": None if ok else "invalid x-api-key (HTTP 401)"})
        if u.path == "/v1/keys":
            return self.out(200, [{"id": x["id"], "name": x["name"], "masked_key": x["key"][:8] + "..." + x["key"][-4:]} for x in S["keys"]])
        if u.path == "/v1/billing":
            plan = PLANS[S["plan"]]
            return self.out(200, {"enabled": True, "plan": {"id": plan["id"], "name": plan["name"]}, "balance": 0.0 if S["out"] else 4.2,
                                  "out_of_credits": S["out"], "pricing": PRICING, "plans": list(PLANS.values())})
        self.out(404, {"error": "not found"})

    def do_POST(self):
        u = urlparse(self.path)
        raw = self.body()
        if u.path == "/__demo":
            return self.out(200, demo(json.loads(raw or b"{}")))
        if u.path == "/oauth/register":
            b = json.loads(raw)
            cid = "mcp_" + secrets.token_hex(6)
            S["clients"][cid] = {"name": b.get("client_name", ""), "redirect_uris": b["redirect_uris"]}
            return self.out(201, {"client_id": cid})
        if u.path == "/oauth/token":
            f = {k: v[0] for k, v in parse_qs(raw.decode()).items()}
            c = S["codes"].pop(f.get("code"), None)
            if not c or f.get("client_id") != c["client"]:
                return self.out(400, {"error": "invalid_grant"})
            calc = base64.urlsafe_b64encode(hashlib.sha256(f.get("code_verifier", "").encode()).digest()).rstrip(b"=").decode()
            if calc != c["challenge"]:
                return self.out(400, {"error": "invalid_grant", "error_description": "PKCE verification failed"})
            key = "sf_demo" + secrets.token_hex(20)
            S["keys"].append({"id": secrets.token_hex(4), "key": key, "name": "MCP " + S["clients"][c["client"]]["name"]})
            return self.out(200, {"access_token": key, "token_type": "Bearer", "expires_in": 31536000})
        if not self.key_ok():
            return self.out(401, {"error": "unauthorized"})
        if u.path == "/v1/secrets":
            b = json.loads(raw)
            S["secrets"][b["name"]] = b["value"]
            return self.out(200, {"name": b["name"]})
        if u.path.endswith("/pause") or u.path.endswith("/resume"):
            sb = S["sandboxes"].get(u.path.split("/")[3])
            if not sb:
                return self.out(404, {"error": "not found"})
            if u.path.endswith("/resume") and S["full"]:
                return self.out(503, {"error": "no node has capacity for this sandbox", "code": "capacity_full"}, headers={"Retry-After": "5"})
            sb["state"] = "paused" if u.path.endswith("/pause") else "running"
            return self.out(200, sb)
        if u.path == "/v1/sandboxes":
            b = json.loads(raw)
            if S["full"]:
                return self.out(503, {"error": "no node has capacity for this sandbox", "code": "capacity_full"}, headers={"Retry-After": "5"})
            if S["out"]:
                return self.out(402, {"error": "out of credits (balance $0.00): new sandboxes are refused until you add credit in Billing; nothing was deleted"})
            plan = PLANS[S["plan"]]
            for want, cap, what in ((b.get("vcpu", 0), plan["max_vcpu"], "vCPU"), (b.get("memory_mb", 0), plan["max_mem_mb"], "MB of memory"), (b.get("storage_mb", 0), plan["max_storage_mb"], "MB of storage")):
                if want > cap:
                    return self.out(400, {"error": f"requested {want} {what}, but your {plan['name']} plan allows at most {cap}", "code": "plan_limit"})
            sid = "sb-demo" + secrets.token_hex(3) + "-" + secrets.token_hex(4)
            S["sandboxes"][sid] = {"id": sid, "template": "desktop", "name": "drop", "public_port": 8080, "url": "http://127.0.0.1:8792/",
                                   "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "secret_refs": b.get("secret_refs"), "state": "running",
                                   "vcpu": b.get("vcpu"), "memory_mb": b.get("memory_mb"), "storage_mb": b.get("storage_mb")}
            S["own_key"] = "ANTHROPIC_API_KEY" in (b.get("secret_refs") or [])
            return self.out(201, S["sandboxes"][sid])
        self.out(404, {"error": "not found"})

    def do_DELETE(self):
        if not self.key_ok():
            return self.out(401, {"error": "unauthorized"})
        kid = self.path.split("/")[-1]
        before = len(S["keys"])
        S["keys"] = [x for x in S["keys"] if x["id"] != kid]
        self.out(204 if len(S["keys"]) < before else 404)


def demo(cmd):
    """The demo controls: AI credit, machine credit, plan, reset."""
    global S
    with LOCK:
        if cmd.get("reset"):
            S = fresh()
            for q in list(SUBS):
                q.put("close")
        if "credit" in cmd:
            S["trial"] = {"state": "used_up", "percent_left": 0.0} if cmd["credit"] == 0 else {"state": "active", "percent_left": float(cmd["credit"])}
        if "out" in cmd:
            S["out"] = bool(cmd["out"])
            if S["out"]:
                for q in list(SUBS):
                    q.put("close")
        if "plan" in cmd:
            S["plan"] = cmd["plan"]
        if "refuse" in cmd:
            S["refuse"] = cmd["refuse"]
        if "full" in cmd:
            S["full"] = bool(cmd["full"])
    return {"plan": S["plan"], "out": S["out"], "trial": S["trial"], "full": S["full"]}


class DropService(Base):
    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/anthropic/v1/models":
            ok = (self.headers.get("x-api-key") or "").startswith("sk-ant-")
            return self.out(200, {"data": [{"id": "claude-sonnet-5-5"}]}) if ok else self.out(401, {"error": {"message": "invalid x-api-key"}})
        if not self.key_ok():
            return self.out(401, {"error": {"code": "unauthorized", "message": "Sign in first."}})
        if u.path == "/v1/trial":
            t = S["trial"]
            return self.out(200, {"state": t["state"], "cap_usd": 1.0, "used_usd": round(1 - t["percent_left"] / 100, 2), "percent_left": t["percent_left"]})
        self.out(404, {})

    def do_POST(self):
        u = urlparse(self.path)
        raw = self.body()
        if not self.key_ok():
            return self.out(401, {"error": {"code": "unauthorized", "message": "Sign in first."}})
        if u.path == "/v1/trial":
            if S["refuse"]:
                return self.out(403, {"error": {"code": S["refuse"], "message": "Free AI credit was refused (" + S["refuse"] + ")."}})
            if S["trial"]["state"] == "none":
                S["trial"] = {"state": "active", "percent_left": 100.0}
            return self.out(200, {"token": "dtr_demo" + secrets.token_hex(8), "base_url": "http://127.0.0.1:8793/anthropic/v1", "model": "claude-haiku-5-5",
                                  "cap_usd": 1.0, "used_usd": 0, "percent_left": S["trial"]["percent_left"]})
        if u.path == "/v1/events":
            events = json.loads(raw).get("events", [])
            unknown = sorted({e.get("name") for e in events} - EVENT_NAMES)
            if unknown:
                return self.out(400, {"error": {"code": "unknown_event", "message": "unknown event: " + ", ".join(map(str, unknown))}})
            for e in events:
                for prop, allowed in EVENT_ENUMS.get(e["name"], {}).items():
                    if (e.get("props") or {}).get(prop) not in allowed:
                        return self.out(400, {"error": {"code": "bad_event", "message": f"{e['name']}.{prop} must be one of {allowed}"}})
            S["events"].extend(events)
            return self.out(200, {"ok": True})
        self.out(404, {})


SCREENS = {
    "idle": ("Desktop ready", ["Browser · New tab"]),
    "working": ("booking.com · Dubai, 9–11 Jan · rated 9+", ["ibis Dubai World Trade Centre · 9.0 · $139", "Rove City Centre, Deira · 9.4 · $172", "Rove Bur Dubai · 9.2 · $165"]),
}


def screen_svg(scene):
    title, rows = SCREENS.get(scene, SCREENS["idle"])
    items = "".join(f'<rect x="80" y="{200 + i * 110}" width="1120" height="90" rx="12" fill="#fff" stroke="#ddd"/>'
                    f'<text x="110" y="{255 + i * 110}" font-size="30" fill="#222">{r}</text>' for i, r in enumerate(rows))
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="#eef1f5"/>'
            f'<rect width="1280" height="56" fill="#dfe3ea"/><rect x="200" y="12" width="880" height="32" rx="16" fill="#fff"/>'
            f'<text x="230" y="36" font-size="18" fill="#555">{title}</text>{items}'
            f'<text x="80" y="680" font-size="20" fill="#999">Demo desktop</text></svg>').encode()


def run_chat(text):
    """Listen, then work on the desktop, then answer, like a real agent turn."""
    emit({"type": "chat_user", "text": text})
    emit({"type": "chat_state", "busy": True})
    time.sleep(1.2)
    if not S["own_key"] and S["trial"]["state"] == "used_up":
        emit({"type": "chat_error", "message": "trial_exhausted: your free AI credit is used up; add your own AI key to keep going."})
        emit({"type": "chat_state", "busy": False})
        return
    emit({"type": "task", "id": 1, "title": "Search Booking.com for Dubai hotels rated 9+", "state": "active"})
    S["scene"] = "working"
    for line in ('open "https://www.booking.com"', 'type "Dubai"', 'click "Rating 9+"', 'click "Sort by price"'):
        time.sleep(0.9)
        emit({"type": "command", "line": line, "cmd_id": secrets.token_hex(3)})
    emit({"type": "command", "line": 'done "Found three hotels rated 9 or higher"', "cmd_id": "d"})
    emit({"type": "task", "id": 1, "title": "Search Booking.com for Dubai hotels rated 9+", "state": "done"})
    reply = "The cheapest rated 9 or higher is the ibis Dubai World Trade Centre, $139 for two nights. Best value: Rove City Centre, rated 9.4, $172."
    mid = secrets.token_hex(4)
    for i in range(0, len(reply), 24):
        emit({"type": "chat_delta", "mid": mid, "text": reply[i:i + 24]})
        time.sleep(0.08)
    emit({"type": "chat_reply", "mid": mid, "text": reply})
    emit({"type": "chat_state", "busy": False})
    if S["trial"]["state"] == "active" and not S["own_key"]:
        S["trial"]["percent_left"] = max(1.0, S["trial"]["percent_left"] - 7)


class Panel(Base):
    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/events":
            if S["out"]:
                return self.out(402, b"out of credits", "text/plain")
            self.send_response(200)
            self.cors()
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            q = queue.Queue()
            SUBS.append(q)
            now = time.time()
            for e in ({"type": "client", "state": "connected", "at": now}, {"type": "chat_history", "at": now,
                      "items": [{"role": "user" if e["type"] == "chat_user" else "assistant" if e["type"] == "chat_reply" else "error", "text": e.get("text") or e.get("message")}
                                for e in S["chat"] if e["type"] in ("chat_user", "chat_reply", "chat_error")]}, {"type": "chat_state", "busy": False, "at": now}):
                self.wfile.write(f"data: {json.dumps(e)}\n\n".encode())
            self.wfile.flush()
            try:
                while True:
                    try:
                        e = q.get(timeout=5)
                    except queue.Empty:
                        self.wfile.write(b": ping\n\n")
                        self.wfile.flush()
                        continue
                    if e == "close":
                        break
                    self.wfile.write(f"data: {json.dumps(e)}\n\n".encode())
                    self.wfile.flush()
            except OSError:
                pass
            finally:
                if q in SUBS:
                    SUBS.remove(q)
            return
        if u.path == "/screen.jpg":
            return self.out(200, screen_svg(S["scene"]), "image/svg+xml", {"X-Frame": S["scene"]})
        if u.path == "/voice/status":
            return self.out(200, {"ready": False})  # the browser's own voice stands in
        if u.path == "/recordings":
            return self.out(200, {"files": []})
        self.out(404, {})

    def do_POST(self):
        u = urlparse(self.path)
        raw = self.body()
        if self.headers.get("X-Freefall-Panel") != "1":
            return self.out(403, {"error": "missing header"})
        if S["out"]:
            return self.out(402, {"error": "out of credits"})
        b = json.loads(raw or b"{}")
        if u.path == "/chat":
            threading.Thread(target=run_chat, args=(" ".join(str(b.get("text", "")).split()),), daemon=True).start()
        elif u.path == "/ai/key":
            S["own_key"] = True
        elif u.path in ("/chat/stop", "/stop-all"):
            emit({"type": "chat_state", "busy": False})
        self.out(200, {"ok": True})


class App(SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        if urlparse(self.path).path in ("/", "/index.html"):
            with open(DOCS + "/index.html", "rb") as f:
                page = b"\n".join(line for line in f.read().split(b"\n") if b"fonts.g" not in line)  # no web fonts: nothing leaves this machine
            return self._send(page)
        super().do_GET()

    def _send(self, page):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(page)))
        self.end_headers()
        self.wfile.write(page)


def serve(port, handler):
    srv = ThreadingHTTPServer(("127.0.0.1", port), handler)
    srv.daemon_threads = True
    srv.serve_forever()


if __name__ == "__main__":
    for port, handler in ((8791, Account), (8792, Panel), (8793, DropService), (APP_PORT, partial(App, directory=DOCS))):
        threading.Thread(target=serve, args=(port, handler), daemon=True).start()
    print("ready", flush=True)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        pass
