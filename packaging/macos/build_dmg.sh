#!/bin/bash
# On a Mac: builds dist/QuDeS-<version>.dmg (the app plus an
# Applications link to drag it onto). The app is unsigned by default (users
# open it the first time with right click > Open). Optionally signs it with a
# Developer ID certificate and has Apple notarize the .dmg:
#   SIGN_ID="Developer ID Application: ..." ./packaging/macos/build_dmg.sh
#   SIGN_ID=... NOTARY_PROFILE=<xcrun notarytool store-credentials profile> ./packaging/macos/build_dmg.sh
# QUDES_RELEASE=1 builds from committed files only, with the committed icons and signed DRC code
# (packaging/build_payload.py --release), and needs only uv, not the app's environment.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
if [ "${QUDES_RELEASE:-}" = 1 ]; then
  uv run --no-project --with 'cryptography==50.0.1' python packaging/macos/make_app.py --release
else
  uv run python launcher/make_icons.py
  uv run python packaging/macos/make_app.py
fi
APP="dist/macos/QuDeS.app"
VERSION="$(tr -d '\n' < "$APP/Contents/Resources/app/VERSION" | tr '+' '.')"
if [ -n "${SIGN_ID:-}" ]; then
  codesign --force --deep --options runtime --timestamp --sign "$SIGN_ID" "$APP"
  codesign --verify --deep --strict "$APP"
fi
STAGE="$(mktemp -d)"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
DMG="dist/QuDeS-$VERSION.dmg"
rm -f "$DMG"
hdiutil create -volname "QuDeS" -srcfolder "$STAGE" -ov -format UDZO "$DMG"
rm -rf "$STAGE"
if [ -n "${SIGN_ID:-}" ] && [ -n "${NOTARY_PROFILE:-}" ]; then
  codesign --sign "$SIGN_ID" --timestamp "$DMG"
  xcrun notarytool submit "$DMG" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$DMG"
fi
echo "Built $DMG"
