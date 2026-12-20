#!/usr/bin/env bash
# Checks which AI ai-env.sh exports to the brain ("-" means unset). Run: bash scripts/test-ai-env.sh
set -u
cd "$(dirname "$0")/.."
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT
pick() { env -i HOME="$home" PATH="$PATH" "$@" bash -c '. ./ai-env.sh; for v in ANTHROPIC_API_KEY FREEFALL_PROVIDER DROP_AI_BASE_URL; do printenv $v || echo -; done | paste -sd"|" -'; }
check() { [ "$1" = "$2" ] && echo "ok   $3" || { echo "FAIL $3: got $1, want $2"; exit 1; }; }

check "$(pick ANTHROPIC_API_KEY=own)" "own|-|-" "own key alone"
check "$(pick ANTHROPIC_API_KEY=own DROP_AI_TOKEN=dtr_x)" "own|-|-" "own key beats free AI credit"
check "$(pick DROP_AI_TOKEN=dtr_x)" "dtr_x|anthropic:claude-haiku-5-5|https://api.drop.pilldrops.com/anthropic/v1" "free AI credit"
check "$(pick DROP_AI_TOKEN=dtr_x DROP_AI_BASE_URL=https://gw.test/v1)" "dtr_x|anthropic:claude-haiku-5-5|https://gw.test/v1" "gateway override"
check "$(pick)" "-|-|-" "nothing set"
echo "export ANTHROPIC_API_KEY=later" > "$home/.drop-ai.env"
check "$(pick DROP_AI_TOKEN=dtr_x)" "later|-|-" "key added later beats free AI credit"
