#!/usr/bin/env bash
# Starts the two servers of QuDeS in the background each time the Codespace starts, with their output in
# .devcontainer/logs/. Stop them with `bash .devcontainer/stop.sh`, or stop the Codespace.
#
# Both servers listen on this container's loopback address. Codespaces forwards their ports to your browser, and
# QUDES_CODESPACES=1 (set in devcontainer.json) tells the app's guard (backend/services/local_guard.py) to accept the
# forwarded host name of this one Codespace.
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$PATH"
mkdir -p .devcontainer/logs

if ! (echo > /dev/tcp/127.0.0.1/8767) 2>/dev/null; then
  ANSYS_SIM_WEB_RELOAD=0 nohup uv run python backend/run.py > .devcontainer/logs/backend.log 2>&1 &
  echo $! > .devcontainer/logs/backend.pid
fi
if ! (echo > /dev/tcp/127.0.0.1/5174) 2>/dev/null; then
  (cd frontend && nohup npm run dev > ../.devcontainer/logs/frontend.log 2>&1 &
   echo $! > ../.devcontainer/logs/frontend.pid)
fi
echo "QuDeS is starting: open the forwarded port 5174 (Ports tab)."
