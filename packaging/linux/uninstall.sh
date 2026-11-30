#!/usr/bin/env bash
# Removes QuDeS installed by install.sh: the menu entry, the icon, the ~/.local/bin/qudes link and (after asking)
# the app folder. Your data is in <app>/user_data and your own components in <app>/custom_components: both are removed
# with the folder unless --keep-data moves them next to the folder first (<app>-user_data, <app>-custom_components). If the DRC service was set up, it is removed first (sudo), and the rule decks
# go back to user_data/drc_vault (encrypted ones stay encrypted).
#
#   ./uninstall.sh [--prefix DIR] [--keep-data] [--yes]
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PREFIX=''
KEEP=0
YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --keep-data) KEEP=1; shift ;;
    --yes|-y) YES=1; shift ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done
if [ -z "$PREFIX" ]; then
  if [ -f "$HERE/../../launcher/launcher.py" ] && [ -f "$HERE/../../VERSION" ]; then PREFIX="$(cd "$HERE/../.." && pwd)"
  else PREFIX="$HOME/.local/share/QuDeS"; fi
fi
[ -f "$PREFIX/launcher/launcher.py" ] || { echo "No QuDeS installation in $PREFIX."; exit 1; }
if [ -d "$PREFIX/.git" ]; then echo "$PREFIX is a source checkout: not removing it."; exit 1; fi

echo "This removes QuDeS from $PREFIX."
[ $KEEP -eq 1 ] && echo "Your data (user_data) and components (custom_components) are moved to $PREFIX-user_data and $PREFIX-custom_components first." || echo "Its user_data and custom_components folders (your designs, settings and components) are removed with it; --keep-data keeps them."
if [ $YES -ne 1 ]; then
  read -r -p 'Continue? [y/N] ' a
  case "$a" in y|Y|yes|YES) ;; *) echo 'Nothing was removed.'; exit 1 ;; esac
fi

if [ -f "$PREFIX/user_data/state/qudes_drc/service.json" ] && grep -q '"home"' "$PREFIX/user_data/state/qudes_drc/service.json"; then
  echo 'Removing the DRC service first (sudo asks for your password) ...'
  "$PREFIX/packaging/linux/drc-service-uninstall.sh" --unlock-vault || { echo 'The DRC service was not removed, so nothing was removed. Run packaging/linux/drc-service-uninstall.sh --unlock-vault, then run this script again.'; exit 1; }
fi
rm -f "$HOME/.local/share/applications/qudes.desktop" "$HOME/.local/bin/qudes"
rm -f "$HOME/.local/share/icons/hicolor/256x256/apps/qudes.png" "$HOME/.local/share/icons/hicolor/1024x1024/apps/qudes.png"
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1
if [ $KEEP -eq 1 ]; then
  for kept in user_data custom_components; do
    [ -d "$PREFIX/$kept" ] || continue
    mv "$PREFIX/$kept" "$PREFIX-$kept" || { echo "Could not keep $kept, so nothing more was removed."; exit 1; }
    echo "Your $kept folder is in $PREFIX-$kept"
  done
fi
rm -rf "$PREFIX"
echo 'QuDeS was removed.'
