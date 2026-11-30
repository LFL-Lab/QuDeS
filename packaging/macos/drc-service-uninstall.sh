#!/usr/bin/env bash
# Removes the QuDeS DRC service (sudo). With --unlock-vault the decks come back to user_data/drc_vault (encrypted ones
# stay encrypted) and the service account is removed; without it the vault stays locked.
set -euo pipefail
. "$(dirname "$0")/drc-common.sh"
exec sudo "$ROOT_PY" "$INSTALLER" uninstall --app-dir "$APP" --data-dir "$DATA" --owner "$(id -un)" "$@"
