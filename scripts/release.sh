#!/usr/bin/env bash
# Usage: scripts/release.sh 1.1.0   -> stamps the version everywhere, commits and tags app-v1.1.0.
# Pushing the tag publishes the release (see .github/workflows/release.yml).
set -euo pipefail
v=${1:?usage: release.sh X.Y.Z}
[[ $v =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version must look like 1.2.3"; exit 1; }
cd "$(dirname "$0")/.."
sed -i "s/^const VERSION = '.*'/const VERSION = '$v'/" docs/sw.js
sed -i "s/^const APP_VERSION = '.*'/const APP_VERSION = '$v'/" docs/app.js
echo "{\"version\":\"$v\"}" > docs/version.json
git add docs && git commit -m "release: Freefall Control $v" && git tag "app-v$v"

# Publish the zip + checksum as a GitHub release (needs gh signed in).
if [ "${PUBLISH:-1}" = 1 ]; then
  git push origin HEAD "app-v$v"
  tmp=$(mktemp -d)
  (cd docs && zip -qr "$tmp/freefall-control-$v.zip" .)
  (cd "$tmp" && sha256sum "freefall-control-$v.zip" > SHA256SUMS)
  gh release create "app-v$v" --title "Freefall Control $v" --generate-notes "$tmp/freefall-control-$v.zip" "$tmp/SHA256SUMS"
fi
