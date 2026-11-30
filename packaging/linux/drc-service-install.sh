#!/usr/bin/env bash
# Sets up the QuDeS DRC service: sudo asks for your password, then you choose the passphrase that encrypts the rule
# decks in user_data/drc_vault (they move into the service's vault). The Design tab's Start DRC service runs this for
# you in a terminal. Options: --dry-run (print what it would do), --port N.
set -euo pipefail
. "$(dirname "$0")/drc-common.sh"
exec sudo "$ROOT_PY" "$INSTALLER" install --app-dir "$APP" --data-dir "$DATA" --owner "$(id -un)" --uv "$UV" "$@"
