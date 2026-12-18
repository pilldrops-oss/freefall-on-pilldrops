"""Local speech for the panel: Whisper turns speech into text, Kokoro speaks replies.

Runs in its own Python environment (/opt/voice, made by voice-setup.sh) because it
needs numpy and onnxruntime, which Freefall's bundled Python does not have. It
listens on 127.0.0.1 only; the panel relays to it.
"""

import io
import json
import os
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import soundfile as sf
from faster_whisper import WhisperModel
from kokoro_onnx import Kokoro

MODELS = "/opt/voice/models"
PORT = 8770
STT_MODEL = os.environ.get("VOICE_STT_MODEL", "base.en")
VOICES = ("af_heart", "af_bella", "am_michael", "bf_emma", "bm_george")
MAX_TEXT = 600
# What Whisper tends to "hear" in silence or noise.
PHANTOMS = {"you", "thank you", "thanks", "thank you for watching", "thanks for watching", "bye", "okay", "so"}

whisper = WhisperModel(STT_MODEL, device="cpu", compute_type="int8", download_root=f"{MODELS}/whisper")
kokoro = Kokoro(f"{MODELS}/kokoro.onnx", f"{MODELS}/voices.bin")
stt_lock = threading.Lock()
tts_lock = threading.Lock()


def transcribe(audio: bytes) -> str:
    with stt_lock:
        segments, _ = whisper.transcribe(
            io.BytesIO(audio), beam_size=1, vad_filter=True,
            language="en" if STT_MODEL.endswith(".en") else None,
            condition_on_previous_text=False,
        )
        text = " ".join(s.text.strip() for s in segments).strip()
    return "" if re.sub(r"[^a-z ]", "", text.lower()).strip() in PHANTOMS else text


def speak(text: str, voice: str) -> bytes:
    """A WAV file of `text` read aloud. Markdown and links are not read out."""
    text = re.sub(r"https?://\S+", "a link", text)
    text = re.sub(r"[*_`#>|]", "", text).strip()[:MAX_TEXT]
    with tts_lock:
        samples, rate = kokoro.create(text or ".", voice=voice if voice in VOICES else VOICES[0], speed=1.1, lang="en-us")
    out = io.BytesIO()
    sf.write(out, samples, rate, format="WAV", subtype="PCM_16")
    return out.getvalue()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, body, ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/status":
            self.reply(200, json.dumps({"ready": True, "voices": VOICES, "stt": STT_MODEL}).encode())
        else:
            self.reply(404, b"{}")

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        try:
            if self.path == "/stt":
                self.reply(200, json.dumps({"text": transcribe(body)}).encode())
            elif self.path == "/tts":
                req = json.loads(body or b"{}")
                self.reply(200, speak(str(req.get("text", "")), str(req.get("voice", ""))), "audio/wav")
            else:
                self.reply(404, b"{}")
        except Exception as exc:  # a bad clip must not take the service down
            self.reply(500, json.dumps({"error": f"{type(exc).__name__}: {exc}"[:300]}).encode())


if __name__ == "__main__":
    # Load both models before the first request.
    speak("Ready.", VOICES[0])
    silence = io.BytesIO()
    sf.write(silence, [0.0] * 16000, 16000, format="WAV")
    transcribe(silence.getvalue())
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
