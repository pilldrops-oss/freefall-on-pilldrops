# Checks that Claude's thinking stays valid while the clock and the setup change, and that a chat whose thinking went
# stale recovers by itself. The fake API runs Claude's own check. Run: python3 scripts/test-chat-thinking.py
import copy, hashlib, http.server, json, os, sys, tempfile, threading, time, types

replies, requests, refused = [], [], []


def sign(body, i):
    """What a thinking block that opens message i is bound to: the system prompt, the tools and every earlier message."""
    before = copy.deepcopy(body["messages"][:i])
    for m in before:
        if isinstance(m["content"], list):
            m["content"] = [b for b in m["content"] if b["type"] != "thinking"]
    return hashlib.sha256(json.dumps([body["system"], body["tools"], before], sort_keys=True).encode()).hexdigest()


class Claude(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        requests.append(body)
        for i, m in enumerate(body["messages"]):
            for b in m["content"] if isinstance(m["content"], list) else []:
                if b["type"] == "thinking" and b["signature"] != sign(body, i):
                    refused.append(i)
                    return self.answer(400, json.dumps({"type": "error", "error": {"type": "invalid_request_error", "message":
                        f"messages.{i}.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation."}}))
        block = replies.pop(0)
        start = {**block, "input": {}} if block["type"] == "tool_use" else {**block, "text": ""}
        delta = ({"type": "input_json_delta", "partial_json": json.dumps(block["input"])} if block["type"] == "tool_use"
                 else {"type": "text_delta", "text": block["text"]})
        events = [
            {"type": "message_start", "message": {"id": "m"}},
            {"type": "content_block_start", "content_block": {"type": "thinking", "thinking": "", "signature": ""}},
            {"type": "content_block_delta", "delta": {"type": "signature_delta", "signature": sign(body, len(body["messages"]))}},
            {"type": "content_block_stop"},
            {"type": "content_block_start", "content_block": start},
            {"type": "content_block_delta", "delta": delta},
            {"type": "content_block_stop"},
            {"type": "message_delta", "delta": {"stop_reason": "tool_use" if block["type"] == "tool_use" else "end_turn"}},
        ]
        self.answer(200, "".join(f"data: {json.dumps(e)}\n\n" for e in events))

    def answer(self, status, text):
        self.send_response(status)
        self.send_header("content-length", str(len(text.encode())))
        self.end_headers()
        self.wfile.write(text.encode())

    def log_message(self, *args):
        pass


class Desktop:
    describe = staticmethod(lambda: "idle")


srv = http.server.HTTPServer(("127.0.0.1", 0), Claude)
threading.Thread(target=srv.serve_forever, daemon=True).start()
os.environ.update(HOME=tempfile.mkdtemp(), ANTHROPIC_API_KEY="test")
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "panel"))
import chat  # noqa: E402

ticks = iter(range(10**6))
chat.API = f"http://127.0.0.1:{srv.server_port}/v1/messages"
chat.time = types.SimpleNamespace(**{**vars(time), "strftime": lambda *_: f"tick {next(ticks)}"})  # a new time on every request


def new_chat():
    events = []
    return chat.Chat(lambda e, *args: events.append(e), Desktop(), lambda: b"jpeg"), events


def ask(c, events, text, *answers):
    replies[:] = answers
    events.clear()
    c.say(text)
    for _ in range(200):
        if any(e["type"] == "chat_state" and not e["busy"] for e in events):
            break
        time.sleep(0.05)
    errors = [e for e in events if e["type"] == "chat_error"]
    assert not errors and not replies, (errors, replies)


def tool(name, tid, **args):
    return {"type": "tool_use", "id": tid, "name": name, "input": args}


def said(text):
    return {"type": "text", "text": text}


def thinking(c):
    return sum(b["type"] == "thinking" for m in c.messages if isinstance(m["content"], list) for b in m["content"])


def sent(i=-1):
    return json.dumps(requests[i]["messages"][-1])


c, events = new_chat()
ask(c, events, "one", tool("nothing", "t1"), said("first"))
ask(c, events, "two", said("second"))
assert not refused and thinking(c) == 3, (refused, thinking(c))
assert len({r["system"] for r in requests}) == 1 and "tick" not in requests[0]["system"]
assert all("- Time: tick" in sent(i) for i in range(3)), "every request has the time"
assert ["credentials" in sent(i).lower() for i in range(3)] == [True, False, False], "the setup goes once"
print("ok   thinking stays valid while the clock changes")

os.environ["NOTION_TOKEN"] = "x"
ask(c, events, "three", said("third"))
assert not refused and "NOTION_TOKEN" in sent(), "a key added later is told in the next message"
assert "State of this computer" not in json.dumps(c.transcript()), "the app never shows the notes"
print("ok   a changed setup reaches the model in a new message")

c, events = new_chat()  # the panel restarted
ask(c, events, "four", said("fourth"))
assert not refused and thinking(c) == 5, (refused, thinking(c))
print("ok   a saved chat goes on after a restart")

ask(c, events, "look", tool("look_at_screen", "s1"), tool("look_at_screen", "s2"), said("seen"))
assert len(refused) == 1, refused
before = len(refused)
ask(c, events, "five", said("fifth"))
assert len(refused) == before, "recovered for good, not on every request"
print("ok   an older screenshot leaving the chat costs one retry, not the answer")

for m in c.messages:  # a chat from before the notes: the system prompt it was signed with is gone
    m.pop("state", None)
ask(c, events, "six", said("sixth"))
assert len(refused) == before + 1 and "credentials" in sent().lower()
print("ok   a chat from an older version recovers and is told the state again")
