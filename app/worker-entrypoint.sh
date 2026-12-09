#!/bin/sh
# Cloud render worker: pair with the Studio on first start (connection code, one use), then run the agent.
# The connection is kept in the /worker volume, so restarts and upgrades stay connected.
set -e
CONFIG="${AGENT_CONFIG:-/worker/config.json}"
if [ "$(id -u)" = "0" ]; then
  mkdir -p /worker "$(dirname "$CONFIG")" "${AGENT_CACHE:-/worker/cache}"
  chown -R pwuser:pwuser /worker 2>/dev/null || true
  exec setpriv --reuid=pwuser --regid=pwuser --init-groups "$0" "$@"
fi
if [ ! -s "$CONFIG" ]; then
  if [ -z "$AGENT_CODE" ]; then
    echo "First start: set AGENT_CODE to a connection code from the Studio (Render locally -> Connect this computer)." >&2
    exit 2
  fi
  node agent/setup.mjs --code "$AGENT_CODE" --config "$CONFIG"
fi
exec "$@"
