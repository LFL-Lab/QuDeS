#!/usr/bin/env bash
# Installs QuDeS inside a GitHub Codespace, once, when the Codespace is created. It uses the commands of the README's
# "From source" section: `uv sync` (Python 3.13 environment), `npm ci` (web app) and launcher/layout_setup.py (the design
# tools: gdswell, gdsfactory, Meshwell / Gmsh, Julia + DeviceLayout.jl). The design tools are optional: a failed step is
# reported and the app still starts.
set -uo pipefail
cd "$(dirname "$0")/.."

# The OpenGL, X11, keyboard and font libraries that Qt (PySide6), VTK and Gmsh load, in case the image lacks them.
# Qiskit Metal imports Gmsh, which links GLU, libOpenGL and X11 libraries, so without them no Qiskit Metal design builds.
sudo apt-get update -qq && sudo apt-get install -y -qq --no-install-recommends \
  libgl1 libglu1-mesa libopengl0 libegl1 libxft2 libxcursor1 libxinerama1 libxrender1 libxkbcommon0 libfontconfig1 \
  || echo "The OpenGL libraries could not be installed: Qiskit Metal designs and the 3D views will not load." >&2

# uv is the Python package manager of the README's install commands.
command -v uv >/dev/null || pip install --user uv
export PATH="$HOME/.local/bin:$PATH"

uv sync || { echo "uv sync failed: the app cannot start." >&2; exit 1; }
(cd frontend && npm ci) || { echo "npm ci failed: the app cannot start." >&2; exit 1; }
uv run python launcher/layout_setup.py \
  || echo "Some design tools could not be set up (see above). The app still starts; Design tools that need them are off."
