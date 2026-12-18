#!/usr/bin/env bash
# Builds the patched freefall-linux client this repo's release ships. Run on
# Debian 12 (the desktop template's base) so the binary needs glibc 2.36 only.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
work=${1:-$HOME/freefall-build}

apt-get update -q
apt-get install -y -q build-essential pkg-config git curl ca-certificates
[ -x ~/.cargo/bin/cargo ] || curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.92.0

git clone -q --depth 1 --branch v0.3.0 https://github.com/walidboulanouar/freefall.git "$work"
git -C "$work" apply "$here/patches/unattended.patch"
cd "$work/clients"
~/.cargo/bin/cargo test --locked -p freefall-client-core
~/.cargo/bin/cargo build --release --locked -p freefall-linux
sha256sum target/release/freefall-linux
