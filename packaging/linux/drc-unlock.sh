#!/usr/bin/env bash
# Unlocks the encrypted DRC rule decks in the running DRC service with your passphrase (no sudo: it goes to 127.0.0.1
# only). In a terminal it asks there; --gui asks in a small window. Type it here only, never into a chat with an agent.
set -euo pipefail
. "$(dirname "$0")/drc-common.sh"
exec "$USER_PY" "$INSTALLER" unlock --app-dir "$APP" --data-dir "$DATA" "$@"
