#!/usr/bin/env bash
# Edits an encrypted DRC rule deck (sudo: the vault is the service's): your passphrase, then the deck opens in an editor
# window that decrypts it in memory only; Save encrypts it again and gives the service the new rules.
#   packaging/<os>/drc-edit.sh [--ruleset foundry]
set -euo pipefail
. "$(dirname "$0")/drc-common.sh"
exec sudo "$ROOT_PY" "$INSTALLER" edit --app-dir "$APP" --data-dir "$DATA" --display "${DISPLAY:-}" \
  --xauthority "${XAUTHORITY:-$HOME/.Xauthority}" --wayland-display "${WAYLAND_DISPLAY:-}" \
  --xdg-runtime-dir "${XDG_RUNTIME_DIR:-}" "$@"
