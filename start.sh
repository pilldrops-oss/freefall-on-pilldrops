#!/usr/bin/env bash
# Installs Freefall on a PillDrops desktop sandbox, then runs its brain. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")"

APPIMAGE_URL=https://github.com/walidboulanouar/freefall/releases/download/v0.3.0/Freefall-linux-x86_64.AppImage
APPIMAGE_SHA256=40750bd353c954faa61611cdf4afc6e819dec972d1028a6199eb9b20e6834327
CLIENT_URL=https://github.com/pilldrops-oss/freefall-on-pilldrops/releases/download/client-v0.3.0-unattended.1/freefall-linux
CLIENT_SHA256=e475e3875f019585321e3aec551793bf8451e8f95c02a38b2d361eb80ff719ee
PROVIDER=${FREEFALL_PROVIDER:-anthropic:claude-sonnet-5-5}
export DISPLAY=:0 DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/dbus-session

fetch() {
  curl -fsSL -o "$1.part" "$2"
  echo "$3  $1.part" | sha256sum -c --quiet
  mv "$1.part" "$1"
}

if [ ! -x /usr/local/bin/freefall-linux ]; then
  # The desktop's apps read the screen to Freefall through the accessibility bus.
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -y -q at-spi2-core libatk-adaptor dbus dbus-x11 mousepad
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

if [ -z "${ANTHROPIC_API_KEY:-}" ]; then
  echo "ANTHROPIC_API_KEY is not set: tasks will fail until you add it to this sandbox's environment." >&2
fi
echo "Freefall is ready. Open the Terminal tab and run: ff \"search the web for PillDrops\""
exec freefall serve --host 127.0.0.1 --provider "$PROVIDER" --decider local
