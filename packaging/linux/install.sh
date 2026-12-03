#!/usr/bin/env bash
# Installs QuDeS on Linux (the twin of packaging/windows/setup-env.ps1 plus the Windows setup's copy step): checks
# that uv and git are there (offering to install uv) and looks for Node.js, copies the app into its folder, then sets
# up the environments - `uv sync` (Python), the design tools (gdswell, gdsfactory, Meshwell / Gmsh, Julia +
# DeviceLayout.jl) and, with Node.js, Claude Code for the Assistant - and adds a menu entry and a `qudes` command.
# A release brings the built web app and needs Node.js only for the Assistant (Node.js 22 or newer). A source
# checkout runs the Vite dev server, so there Node.js 20.19+ or 22.12+ is required and `npm ci` installs the web app.
#
#   ./install.sh [--prefix DIR] [--yes] [--no-desktop] [--check-only]
#
# Run it from the unpacked release (QuDeS-linux-<version>/, next to its app/ folder) or from a source checkout
# (packaging/linux/install.sh: the checkout itself is the app). Default folder: ~/.local/share/QuDeS. Running it again
# repairs or upgrades an installation: environments, Julia, user_data and your components are kept.
# Everything the app downloads stays inside its folder (uv's Python and caches too), nothing goes to the home folder
# but the menu entry, the icon and the ~/.local/bin/qudes link.
# Exit code 0 = ready, 1 = something is missing or failed.
set -uo pipefail
APP_NAME='QuDeS'
HERE="$(cd "$(dirname "$0")" && pwd)"
PREFIX="${QUDES_PREFIX:-}"
YES=0
DESKTOP=1
CHECK_ONLY=0
MIN_FREE_GB=10
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --yes|-y) YES=1; shift ;;
    --no-desktop) DESKTOP=0; shift ;;
    --check-only) CHECK_ONLY=1; shift ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

say() { printf '\033[36m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }
fail() { printf '\n\033[31mERROR: %s\033[0m\n' "$*"; cleanup; exit 1; }
WORK=''
cleanup() { [ -n "$WORK" ] && rm -rf "$WORK"; }
ask() {  # ask "question" -> 0 for yes
  [ $YES -eq 1 ] && return 0
  [ -t 0 ] || return 1
  read -r -p "$1 [y/N] " a
  case "$a" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}
short_hash() { sha256sum "$1" | cut -c1-16; }
# node_ok node [vite]: Claude Code (the Assistant) needs Node.js 22 or newer; the web app's build tool (Vite 8), which
# only a source checkout runs, needs 20.19+ or 22.12+ (23 and later included).
node_ok() {
  local v major minor
  v="$("$1" --version 2>/dev/null | head -1)"
  [[ "$v" =~ ^v([0-9]+)\.([0-9]+) ]] || return 1
  major=${BASH_REMATCH[1]}; minor=${BASH_REMATCH[2]}
  if [ "${2:-}" = vite ]; then
    [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 12 ]; } || { [ "$major" -eq 20 ] && [ "$minor" -ge 19 ]; }
  else
    [ "$major" -ge 22 ]
  fi
}
find_tool() {  # find_tool name -> its path (the PATH, then the usual user install places)
  local c
  c="$(command -v "$1" 2>/dev/null)" && { echo "$c"; return 0; }
  for c in "$HOME/.local/bin/$1" "$HOME/.cargo/bin/$1" "$HOME/.volta/bin/$1"; do [ -x "$c" ] && { echo "$c"; return 0; }; done
  if [ "$1" = node ] || [ "$1" = npm ]; then
    for c in $(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -rV); do [ -x "$c/$1" ] && { echo "$c/$1"; return 0; }; done
  fi
  return 1
}

# --- where the app comes from -----------------------------------------------
if [ -f "$HERE/app/pyproject.toml" ]; then
  SRC="$HERE/app"                       # an unpacked release
  PREFIX="${PREFIX:-$HOME/.local/share/QuDeS}"
elif [ -f "$HERE/../../pyproject.toml" ]; then
  SRC="$(cd "$HERE/../.." && pwd)"      # a source checkout: it is the app, unless --prefix copies it elsewhere
  PREFIX="${PREFIX:-$SRC}"
else
  fail "No app found next to $0 (expected app/pyproject.toml)."
fi
echo
printf '  %s: installing into %s\n' "$APP_NAME" "$PREFIX"
echo '  The first time this takes several minutes and needs internet access.'
echo

# --- prerequisites ------------------------------------------------------------
UV="$(find_tool uv)"
if [ -z "$UV" ]; then
  echo 'uv (the Python package manager the app uses) is not installed.'
  if ask 'Install uv now (the pinned release from GitHub, checked against its SHA-256, into ~/.local/bin)?'; then
    sh "$SRC/packaging/uv-bootstrap.sh" >/dev/null || warn 'Installing uv failed (see above).'
    UV="$(find_tool uv)"
  fi
  [ -n "$UV" ] || fail 'uv is required: see https://docs.astral.sh/uv/getting-started/installation/ and run this again.'
fi
GIT="$(find_tool git)" || fail 'git is needed to fetch Qiskit Metal, pyEPR and SQuADDS: install it (e.g. sudo apt install git) and run this again.'
# A release carries the built web app (frontend/dist); a source checkout runs the Vite dev server.
BUILT=0; [ -f "$SRC/VERSION" ] && BUILT=1
NODE="$(find_tool node)"
found=none
[ -n "$NODE" ] && found="$("$NODE" --version)"
if [ $BUILT -eq 0 ]; then
  if [ -z "$NODE" ] || ! node_ok "$NODE" vite; then
    fail "Node.js 20.19+ or 22.12+ (21 and 22.0 to 22.11 are too old) is required to run the web app from a source checkout (found: $found). Install the LTS (https://nodejs.org, or your distribution's nodejs package if it is new enough, or nvm) and run this again."
  fi
elif [ -z "$NODE" ] || ! node_ok "$NODE"; then
  warn "Node.js 22 or newer was not found (found: $found). The app works without it; only the Assistant panel (Claude Code) needs it. Install the LTS (https://nodejs.org, or nvm) and run this again to add the Assistant."
  NODE=''
fi
NPM=''
if [ -n "$NODE" ]; then
  NPM="$(dirname "$NODE")/npm"
  [ -x "$NPM" ] || NPM="$(find_tool npm)" || NPM=''
  if [ -z "$NPM" ]; then
    [ $BUILT -eq 1 ] || fail 'npm was not found next to node.'
    warn 'npm was not found next to node: going on without the Assistant panel.'
  fi
fi
for t in rsync curl; do command -v "$t" >/dev/null 2>&1 || warn "$t is not installed: copying the app (rsync) or the uv download (curl) needs it."; done
# The OpenGL, X11, keyboard and font libraries that Qt (PySide6), VTK and Gmsh load. Qiskit Metal imports Gmsh, which
# links GLU, libOpenGL and the X11 libraries of its window, so without them no Qiskit Metal design builds. Most desktops
# have them; servers and containers often do not.
LDCONFIG="$(command -v ldconfig || echo /sbin/ldconfig)"
if [ -x "$LDCONFIG" ]; then
  libs="$("$LDCONFIG" -p 2>/dev/null)"
  missing=''
  for l in libGL.so.1 libGLU.so.1 libOpenGL.so.0 libEGL.so.1 libXft.so.2 libXcursor.so.1 libXinerama.so.1 \
           libXrender.so.1 libxkbcommon.so.0 libfontconfig.so.1; do
    printf '%s' "$libs" | grep -qF "$l" || missing="$missing $l"
  done
  [ -z "$missing" ] || warn "Missing system libraries:$missing. Install them (Debian/Ubuntu: sudo apt install libgl1 libglu1-mesa libopengl0 libegl1 libxft2 libxcursor1 libxinerama1 libxrender1 libxkbcommon0 libfontconfig1; Fedora/RHEL: sudo dnf install mesa-libGL mesa-libGLU libglvnd-opengl mesa-libEGL libXft libXcursor libXinerama libXrender libxkbcommon fontconfig), or Qiskit Metal designs and the 3D views will not load."
fi

# --- keep everything in the app folder ------------------------------------------
mkdir -p "$PREFIX" || fail "Cannot create $PREFIX."
PREFIX="$(cd "$PREFIX" && pwd)"
HAVE_ENV=0; [ -x "$PREFIX/.venv/bin/python" ] && HAVE_ENV=1
NEED=$MIN_FREE_GB; [ $HAVE_ENV -eq 1 ] && NEED=4
FREE=$(df -Pk "$PREFIX" | awk 'NR==2 {printf "%d", $4 / 1048576}')
echo "  Free disk space at $PREFIX: $FREE GB (everything is kept there)"
[ "$FREE" -ge "$NEED" ] || fail "Not enough free disk space: $FREE GB free, about $NEED GB are needed."
if [ $CHECK_ONLY -eq 1 ]; then
  printf '\033[32mChecks passed.\033[0m (uv %s, git, node %s)\n' "$("$UV" --version | cut -d' ' -f2)" "$([ -n "$NODE" ] && "$NODE" --version || echo none)"
  exit 0
fi

# --- copy the app ------------------------------------------------------------------
if [ "$SRC" != "$PREFIX" ]; then
  say "Copying the app into $PREFIX ..."
  command -v rsync >/dev/null 2>&1 || fail 'rsync is needed to copy the app: install it (e.g. sudo apt install rsync).'
  # the code folders are replaced (files a release removed go); the rest is only added to, never deleted
  for d in backend launcher packaging assistant frontend/src frontend/public frontend/dist; do
    if [ -d "$SRC/$d" ]; then mkdir -p "$PREFIX/$d"; rsync -a --delete --exclude __pycache__ "$SRC/$d/" "$PREFIX/$d/" || fail "Copying $d failed."; fi
  done
  rsync -a --exclude .venv --exclude node_modules "$SRC/" "$PREFIX/" || fail 'Copying the app failed.'
fi

WORK="$PREFIX/.setup"
mkdir -p "$WORK/uv-cache" "$WORK/npm-cache" "$WORK/tmp"
export UV_CACHE_DIR="$WORK/uv-cache"
export npm_config_cache="$WORK/npm-cache"
export TMPDIR="$WORK/tmp" TMP="$WORK/tmp" TEMP="$WORK/tmp"
export UV_PYTHON_INSTALL_DIR="$PREFIX/python"
export UV_PYTHON_PREFERENCE=only-managed      # never build the environment on the system's Python
export GIT_TERMINAL_PROMPT=0                  # a download that wants a login fails with a message instead of waiting
export JULIA_DEPOT_PATH="$PREFIX/tools/julia-depot"
unset VIRTUAL_ENV
# an environment built on some other Python is rebuilt on the one in <app>/python
if [ -f "$PREFIX/.venv/pyvenv.cfg" ]; then
  home="$(sed -n 's/^home *= *//p' "$PREFIX/.venv/pyvenv.cfg" | head -1)"
  case "$home" in "$PREFIX"/*) ;; *) say 'The Python environment was built on another Python: rebuilding it ...'; rm -rf "$PREFIX/.venv" ;; esac
fi

# --- environments --------------------------------------------------------------------
cd "$PREFIX" || fail "Cannot enter $PREFIX."
say 'Setting up the Python environment (uv sync) - the first time takes a few minutes ...'
# A release leaves out the default dependency groups (tests, pre-commit, the trame viewer), which the app does not
# use; a source checkout is for development and keeps them.
GROUPS=''; [ $BUILT -eq 1 ] && GROUPS='--no-default-groups'
"$UV" sync --frozen $GROUPS || fail 'uv sync failed - see the messages above.'
short_hash uv.lock | tr -d '\n' > .venv/.lock-hash

say 'Setting up the design and mesh tools (gdswell, gdsfactory, Meshwell / Gmsh, Julia + DeviceLayout.jl) - several minutes, ~3 GB ...'
if ! .venv/bin/python launcher/layout_setup.py --root "$PREFIX" --uv "$UV"; then
  warn 'Some design tools could not be set up (see above). The app still works; run launcher/layout_setup.py later to retry.'
fi

if [ $BUILT -eq 1 ]; then
  # the web app's packages and public folder that versions before the built web app installed
  rm -rf "$PREFIX/frontend/node_modules" "$PREFIX/frontend/public"
else
  cd "$PREFIX/frontend" || fail 'The frontend folder is missing.'
  H="$(short_hash package-lock.json)"
  if [ -f node_modules/.lock-hash ] && [ "$(cat node_modules/.lock-hash)" = "$H" ]; then
    say 'The web app packages are unchanged - keeping them.'
  else
    say 'Installing the web app (npm ci) ...'
    "$NPM" ci --no-audit --no-fund || fail 'npm ci failed - see the messages above.'
    printf '%s' "$H" > node_modules/.lock-hash
  fi
fi
if [ -n "$NPM" ] && [ -f "$PREFIX/tools/claude_code/package-lock.json" ]; then
  cd "$PREFIX/tools/claude_code" || true
  H="$(short_hash package-lock.json)"
  if [ -f node_modules/.lock-hash ] && [ "$(cat node_modules/.lock-hash)" = "$H" ]; then
    say 'Claude Code (the Assistant panel) is unchanged - keeping it.'
  else
    say 'Installing Claude Code for the Assistant panel (npm ci, ~300 MB) ...'
    if "$NPM" ci --no-audit --no-fund; then printf '%s' "$H" > node_modules/.lock-hash
    else warn 'Claude Code could not be installed. The app works without the Assistant; run this again to retry.'; fi
  fi
fi
cleanup
WORK=''

# --- start command and menu entry ------------------------------------------------------
cd "$PREFIX" || exit 1
mkdir -p "$PREFIX/bin"
cat > "$PREFIX/bin/qudes" <<EOF
#!/usr/bin/env bash
# Starts QuDeS (installed by packaging/linux/install.sh): the launcher window, or --console in a terminal.
export PATH="${NODE:+$(dirname "$NODE"):}$(dirname "$UV"):\$PATH"
cd "$PREFIX" && exec "$PREFIX/.venv/bin/python" "$PREFIX/launcher/launcher.py" --setup "\$@"
EOF
chmod +x "$PREFIX/bin/qudes"
mkdir -p "$HOME/.local/bin"
ln -sf "$PREFIX/bin/qudes" "$HOME/.local/bin/qudes"
if [ $DESKTOP -eq 1 ]; then
  ICONS="$HOME/.local/share/icons/hicolor"
  mkdir -p "$ICONS/256x256/apps" "$ICONS/1024x1024/apps"
  cp "$PREFIX/launcher/icons/app-256.png" "$ICONS/256x256/apps/qudes.png" 2>/dev/null
  cp "$PREFIX/launcher/icons/app.png" "$ICONS/1024x1024/apps/qudes.png" 2>/dev/null
  mkdir -p "$HOME/.local/share/applications"
  sed -e "s#@PREFIX@#$PREFIX#g" "$PREFIX/packaging/linux/qudes.desktop" > "$HOME/.local/share/applications/qudes.desktop"
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1
  command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q "$ICONS" >/dev/null 2>&1
fi

echo
printf '\033[32m%s is ready.\033[0m Start it from the app menu, or run: qudes   (qudes --console: in this terminal)\n' "$APP_NAME"
echo 'Ansys AEDT (for building and solving) is found by the app itself - install it separately. Palace: see'
echo "docs/install-linux-macos.md. The DRC service is set up from the Design tab (Start DRC service)."
exit 0
