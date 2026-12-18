#!/usr/bin/env bash
# Builds the local speech service (Whisper for speech to text, Kokoro for the voice)
# in /opt/voice, then runs it. start.sh runs this in the background; about a minute.
set -euo pipefail
cd "$(dirname "$0")"

KOKORO=https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0
export DEBIAN_FRONTEND=noninteractive

if [ ! -f /opt/voice/.ready ]; then
  apt-get install -y -q python3-venv python3-pip
  python3 -m venv /opt/voice
  /opt/voice/bin/pip install -q faster-whisper==1.2.1 kokoro-onnx==0.6.1 soundfile==0.14.0
  mkdir -p /opt/voice/models
  curl -fsSL -o /opt/voice/models/kokoro.onnx "$KOKORO/kokoro-v1.0.int8.onnx"
  curl -fsSL -o /opt/voice/models/voices.bin "$KOKORO/voices-v1.0.bin"
  sha256sum -c --quiet <<SUMS
6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb  /opt/voice/models/kokoro.onnx
bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d  /opt/voice/models/voices.bin
SUMS
  touch /opt/voice/.ready
fi
exec /opt/voice/bin/python voice.py
