# Sourced by start.sh before the brain starts: picks the AI the agent thinks with.
# A key the user added later (~/.drop-ai.env, written by the panel) beats what the sandbox started with;
# the user's own Anthropic key beats Drop's free AI credit, which goes through the Drop gateway.
[ -f "$HOME/.drop-ai.env" ] && . "$HOME/.drop-ai.env"
if [ -z "${ANTHROPIC_API_KEY:-}" ] && [ -n "${DROP_AI_TOKEN:-}" ]; then
  export ANTHROPIC_API_KEY="$DROP_AI_TOKEN"
  export DROP_AI_BASE_URL="${DROP_AI_BASE_URL:-https://api.drop.pilldrops.com/anthropic/v1}"
  export FREEFALL_ANTHROPIC_BASE_URL="$DROP_AI_BASE_URL"
  export FREEFALL_PROVIDER=anthropic:claude-haiku-5-5
  export FREEFALL_CHAT_MODEL=claude-haiku-5-5
else
  unset DROP_AI_BASE_URL
fi
