#!/usr/bin/env bash
# Try the real Drop app locally against stand-ins for every service: no account, no keys, no network.
# Development only. Usage: bash scripts/demo-local.sh, open the URL it prints, Ctrl-C to stop.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=8765
for p in "$PORT" 8791 8792 8793; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
    echo "Port $p is already in use on 127.0.0.1; stop what uses it and try again." >&2
    exit 1
  fi
done

python3 -I scripts/demo_fakes.py docs "$PORT" &
fakes=$!
stop() { kill "$fakes" 2>/dev/null || true; wait "$fakes" 2>/dev/null || true; echo "Demo stopped."; }
trap stop EXIT
trap 'exit 130' INT TERM

for _ in $(seq 50); do
  curl -fs -o /dev/null "http://127.0.0.1:$PORT/" && break
  sleep 0.1
done

cat <<MSG

  Drop demo:  http://127.0.0.1:$PORT/?demo=1

  Everything is a local stand-in (account server, Drop's service, one agent). Try:
    1. Create account: allow on the stand-in page; it signs you in with a key for this browser.
    2. Connect AI: "Start with free AI credit". Open "Change" next to Agent size first to pick vCPU, memory and disk.
    3. In the agent, type "find me a hotel in Dubai": it works on its desktop, then answers.
    4. Demo controls (bottom left): AI credit 80% used, then AI credit used up, then ask again;
       "Add my key" with any key starting sk-ant- switches the agent; "Continue the task".
    5. Machine credit out, then back. Plan: Pay as you go, Pro or Max (the size picker follows).
    6. Machines full, then New agent: you wait in line; "Machines free again" starts it. On Pay as you go,
       a second agent asks to stop the first (it pauses; Resume brings it back).
    7. Settings: AI and Machine rows, Privacy, Sign out (deletes this browser's key).
  Ctrl-C stops everything.

MSG
wait "$fakes"
