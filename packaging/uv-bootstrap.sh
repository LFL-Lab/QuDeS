#!/bin/sh
# Installs the pinned uv for this user (into ~/.local/bin) on Linux and macOS: downloads the release archive named in
# packaging/uv-pin.txt from GitHub, checks its SHA-256 against the pin, and only then unpacks uv and uvx. Nothing is
# piped into a shell. Used by packaging/linux/install.sh and the macOS app's first start.
#
#   sh packaging/uv-bootstrap.sh            -> prints the path of uv; exit 0 installed, 1 failed
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
PIN="$HERE/uv-pin.txt"
DEST="$HOME/.local/bin"

[ -f "$PIN" ] || { echo "uv-bootstrap: $PIN is missing" >&2; exit 1; }
VERSION="$(awk '$1 == "version" { print $2 }' "$PIN")"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)          TARGET=x86_64-unknown-linux-gnu ;;
  Linux-aarch64|Linux-arm64) TARGET=aarch64-unknown-linux-gnu ;;
  Darwin-arm64)          TARGET=aarch64-apple-darwin ;;
  Darwin-x86_64)         TARGET=x86_64-apple-darwin ;;
  *) echo "uv-bootstrap: no pinned uv for $(uname -s) $(uname -m); install uv yourself (https://docs.astral.sh/uv/)" >&2
     exit 1 ;;
esac
ARCHIVE="uv-$TARGET.tar.gz"
WANT="$(awk -v a="$ARCHIVE" '$2 == a { print $1 }' "$PIN")"
[ -n "$VERSION" ] && [ -n "$WANT" ] || { echo "uv-bootstrap: $PIN names no hash for $ARCHIVE" >&2; exit 1; }

if command -v sha256sum >/dev/null 2>&1; then
  sha() { sha256sum "$1" | awk '{ print $1 }'; }
elif command -v shasum >/dev/null 2>&1; then
  sha() { shasum -a 256 "$1" | awk '{ print $1 }'; }
else
  echo 'uv-bootstrap: neither sha256sum nor shasum is installed, so the download cannot be checked' >&2
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
URL="https://github.com/astral-sh/uv/releases/download/$VERSION/$ARCHIVE"
echo "Downloading uv $VERSION ($URL) ..." >&2
curl --proto '=https' --tlsv1.2 -fsSL -o "$WORK/$ARCHIVE" "$URL" || { echo "uv-bootstrap: download failed" >&2; exit 1; }
GOT="$(sha "$WORK/$ARCHIVE")"
if [ "$GOT" != "$WANT" ]; then
  echo "uv-bootstrap: $ARCHIVE has SHA-256 $GOT, not the pinned $WANT; nothing was installed" >&2
  exit 1
fi
tar -xzf "$WORK/$ARCHIVE" -C "$WORK"
mkdir -p "$DEST"
for exe in uv uvx; do
  install -m 0755 "$WORK/uv-$TARGET/$exe" "$DEST/$exe"
done
echo "$DEST/uv"
