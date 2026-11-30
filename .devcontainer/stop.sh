#!/usr/bin/env bash
# Stops the QuDeS servers that start.sh started in this Codespace.
cd "$(dirname "$0")/.." || exit 1
for name in backend frontend; do
  pidfile=".devcontainer/logs/$name.pid"
  if [ -f "$pidfile" ]; then
    kill "$(cat "$pidfile")" 2>/dev/null
    rm -f "$pidfile"
  fi
done
# The dev servers start child processes (uvicorn, vite): end whatever still holds the two ports.
pkill -f "backend/run.py" 2>/dev/null
pkill -f "frontend.*vite" 2>/dev/null
echo "QuDeS servers stopped."
