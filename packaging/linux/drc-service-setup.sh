#!/usr/bin/env bash
# What the Design tab's Start / Stop DRC service run when the service must be set up first or the OS asks for
# administrator rights (no sudo here): it explains what happens and opens a terminal that runs the install with sudo.
#   packaging/<os>/drc-service-setup.sh [--start | --stop | --uninstall | --edit | --change-passphrase | --recover | --start-over] [--dry-run]
set -euo pipefail
. "$(dirname "$0")/drc-common.sh"
exec "$USER_PY" "$INSTALLER" setup --app-dir "$APP" --data-dir "$DATA" "$@"
