#!/usr/bin/env bash
# Installs Freefall on a PillDrops desktop sandbox, then runs its brain. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")"

APPIMAGE_URL=https://github.com/walidboulanouar/freefall/releases/download/v0.3.0/Freefall-linux-x86_64.AppImage
APPIMAGE_SHA256=40750bd353c954faa61611cdf4afc6e819dec972d1028a6199eb9b20e6834327
CLIENT_URL=https://github.com/pilldrops-oss/freefall-on-pilldrops/releases/download/client-v0.3.0-unattended.3/freefall-linux
CLIENT_SHA256=4d25565531cea1d363f92db9c4735383e6c7a6e6c1beef29306ab967be70b8f1
export DISPLAY=:0 DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/dbus-session
# `open <site>` in Freefall goes to the desktop's own Chromium profile, as a new tab.
export BROWSER="chromium --no-sandbox --test-type --user-data-dir=/root/.chrome"

fetch() {
  curl -fsSL -o "$1.part" "$2"
  echo "$3  $1.part" | sha256sum -c --quiet
  mv "$1.part" "$1"
}

# Background installs and the assistant's own apt-get calls wait for each other instead of failing.
echo 'DPkg::Lock::Timeout "300";' > /etc/apt/apt.conf.d/90wait-for-lock

if [ ! -x /usr/local/bin/freefall-linux ]; then
  # The desktop's apps read the screen to Freefall through the accessibility bus.
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -y -q at-spi2-core libatk-adaptor dbus dbus-x11 mousepad python3-pil
  mkdir -p /opt/freefall
  fetch /opt/freefall/Freefall.AppImage "$APPIMAGE_URL" "$APPIMAGE_SHA256"
  chmod +x /opt/freefall/Freefall.AppImage
  (cd /opt/freefall && ./Freefall.AppImage --appimage-extract >/dev/null)
  fetch /opt/freefall/freefall-linux "$CLIENT_URL" "$CLIENT_SHA256"
  install -m 755 /opt/freefall/freefall-linux /usr/local/bin/freefall-linux
  install -m 755 freefall /usr/local/bin/freefall
  install -m 755 ff /usr/local/bin/ff
fi

# Drive mode (real mouse and keyboard) for the headless client; nobody else can reach this brain.
mkdir -p ~/.config/freefall
echo 'drive_allowed = true' > ~/.config/freefall/config.toml

[ -S /tmp/dbus-session ] || dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --fork
pgrep -f at-spi-bus-launcher >/dev/null || /usr/libexec/at-spi-bus-launcher --launch-immediately &

if [ -z "${ANTHROPIC_API_KEY:-}" ] && [ -z "${DROP_AI_TOKEN:-}" ]; then
  echo "ANTHROPIC_API_KEY is not set: tasks will fail until you add it to this sandbox's environment." >&2
fi
# The recorder (ffmpeg) and the GitHub CLI install in the background so the panel is up sooner.
{ command -v ffmpeg && command -v gh; } >/dev/null || setsid -f sh -c 'DEBIAN_FRONTEND=noninteractive apt-get install -y -q ffmpeg fonts-dejavu-core gh >/tmp/tools-install.log 2>&1'
# Local speech (Whisper and a natural voice) builds and starts in the background.
pgrep -f "bin/python voice.py" >/dev/null || setsid -f bash panel/voice-setup.sh >/tmp/voice.log 2>&1
# The control panel on port 8080 (the Preview tab): voice, tasks and status in the browser.
# One panel and one brain per sandbox: a second start.sh stops here.
exec 9>/tmp/freefall-start.lock
flock -n 9 || { echo "start.sh is already running; the panel and the brain are up." >&2; exit 0; }
(. ./ai-env.sh; setsid -f /opt/freefall/squashfs-root/python/bin/python3 -I panel/panel.py >/tmp/panel.log 2>&1)
echo "Freefall is ready. Open the Preview tab for the control panel, or run in the Terminal tab: ff \"search the web for PillDrops\""
# The panel restarts the brain when the user adds their own AI key (SIGTERM to the pid in BRAIN_PID):
# each start reads the AI again. Stopping start.sh stops the brain too.
BRAIN_PID=/tmp/freefall-brain.pid
trap 'kill "$(cat "$BRAIN_PID" 2>/dev/null)" 2>/dev/null; exit 0' INT TERM
while true; do
  (. ./ai-env.sh; exec freefall serve --host 127.0.0.1 --provider "${FREEFALL_PROVIDER:-anthropic:claude-sonnet-5-5}" --decider local) &
  echo $! > "$BRAIN_PID"
  wait $! || true
  sleep 2
done
