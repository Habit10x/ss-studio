#!/bin/bash
# One-time setup of a render worker on a fresh Ubuntu 24.04 server (Hetzner Cloud or any VM). Run as root:
#   git clone <this project's git url> /opt/speaksharp
#   AGENT_CODE=ssc1.... bash /opt/speaksharp/app/scripts/hetzner-worker-setup.sh
# Installs Docker, builds the worker image and starts it. Run it again after `git pull` to upgrade (the connection is kept).
set -euo pipefail
APP="$(cd "$(dirname "$0")/.." && pwd)"

command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh
cd "$APP"
{ echo "AGENT_CODE=${AGENT_CODE:-}"; echo "AGENT_NAME=${AGENT_NAME:-$(hostname)}"; echo "AGENT_PERFORMANCE=${AGENT_PERFORMANCE:-maximum}"; } > .env
docker compose -f docker-compose.worker.yml up -d --build
sleep 10
docker compose -f docker-compose.worker.yml logs --tail 20 worker
echo "Done. The server should show a green dot in the Studio under Render computers."
