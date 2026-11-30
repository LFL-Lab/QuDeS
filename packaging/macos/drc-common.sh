# Sourced by the drc-*.sh scripts next to it (Linux and macOS): where the app is and which Python runs
# packaging/drc_service_install.py (stdlib only).
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$(cd "$HERE/../.." && pwd)"
DATA="${QUDES_DATA_DIR:-$APP/user_data}"
INSTALLER="$APP/packaging/drc_service_install.py"
# Once the service is installed, root runs ITS copy of the installer (root's, in the service home): that copy checks
# the app's new DRC code against the pinned release key before using it (packaging/drc_verify.py). The copy in the app
# folder is used only for the first install.
if [ "$(uname -s)" = "Linux" ]; then SVC_HOME=/opt/qudes-drc; else SVC_HOME="/Library/Application Support/QuDeS-DRC"; fi
TRUSTED="$SVC_HOME/trust/packaging/drc_service_install.py"
if [ -f "$TRUSTED" ] && [ "$(stat -c %u "$TRUSTED" 2>/dev/null || stat -f %u "$TRUSTED")" = 0 ]; then
  INSTALLER="$TRUSTED"
fi
# What root runs: the system's Python on Linux; on macOS /usr/bin/python3 may only be a stub that wants the Command
# Line Tools, so the service's own Python there once it is installed, else the app's.
if [ "$(uname -s)" = "Linux" ] && [ -x /usr/bin/python3 ]; then
  ROOT_PY=/usr/bin/python3
elif [ -x "$SVC_HOME/venv/bin/python" ]; then
  ROOT_PY="$SVC_HOME/venv/bin/python"  # the service's own (root's), once installed
elif [ -x "$APP/.venv/bin/python" ]; then
  ROOT_PY="$APP/.venv/bin/python"
else
  ROOT_PY="$(command -v python3)"
fi
# What runs as you (the passphrase window needs Tk, which uv's Python has)
if [ -x "$APP/.venv/bin/python" ]; then USER_PY="$APP/.venv/bin/python"; else USER_PY="$(command -v python3)"; fi
UV="$(command -v uv || true)"
[ -n "$UV" ] || UV="$HOME/.local/bin/uv"
