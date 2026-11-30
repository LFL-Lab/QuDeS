#!/usr/bin/env bash
# Installs QuDeS inside a GitHub Codespace, once, when the Codespace is created. It uses the commands of the README's
# "From source" section: `uv sync` (Python 3.13 environment), `npm ci` (web app) and launcher/layout_setup.py (the design
# tools: gdswell, gdsfactory, Meshwell / Gmsh, Julia + DeviceLayout.jl). The design tools are optional: a failed step is
# reported and the app still starts.
set -uo pipefail
cd "$(dirname "$0")/.."

# uv is the Python package manager of the README's install commands.
command -v uv >/dev/null || pip install --user uv
export PATH="$HOME/.local/bin:$PATH"

uv sync || { echo "uv sync failed: the app cannot start." >&2; exit 1; }
(cd frontend && npm ci) || { echo "npm ci failed: the app cannot start." >&2; exit 1; }
uv run python launcher/layout_setup.py \
  || echo "Some design tools could not be set up (see above). The app still starts; Design tools that need them are off."
