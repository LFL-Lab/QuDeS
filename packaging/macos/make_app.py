"""Builds the macOS app, dist/macos/QuDeS.app, and a zip of it
(dist/QuDeS-macOS-<version>.zip) with the executable bits set,
so it can be built on any OS. On a Mac, build_dmg.sh turns it into a .dmg.

    uv run python packaging/macos/make_app.py [--release]

The app bundles the source (Resources/app) with the macOS DRC service
scripts (packaging/macos/drc-*.sh). On start it copies that to
~/Library/Application Support/QuDeS/app (it needs a writable folder for
its Python environment and node_modules), sets them up the first time (uv
sync, npm ci - progress in the launcher's window) and runs the launcher.
A new version replaces only the code folders there; .venv, node_modules,
Julia, user_data, config/site.json and your own components stay.

Apple silicon only (Intel Macs lack Python 3.13 wheels the app needs). The
app is not signed or notarized: the first start needs right click > Open
(or System Settings > Privacy & Security > Open Anyway). To sign and
notarize, see build_dmg.sh (SIGN_ID).
"""
from __future__ import annotations

import os
import shutil
import stat
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from build_payload import DIST, build  # noqa: E402

APP = 'QuDeS.app'
EXE = 'QuDeS'
ICONS = Path(__file__).resolve().parents[2] / 'launcher' / 'icons'

INFO_PLIST = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>QuDeS</string>
  <key>CFBundleDisplayName</key><string>QuDeS</string>
  <key>CFBundleIdentifier</key><string>app.qudes</string>
  <key>CFBundleVersion</key><string>{version}</string>
  <key>CFBundleShortVersionString</key><string>{short}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>{exe}</string>
  <key>CFBundleIconFile</key><string>app.icns</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
"""

LAUNCH = r"""#!/bin/bash
# QuDeS (macOS): copy the bundled app to a writable folder,
# check uv and Node.js, then run the launcher (it sets up the Python
# environment and node_modules the first time, with progress in its window).
set -u
RES="$(cd "$(dirname "$0")/../Resources" && pwd)"
DEST="$HOME/Library/Application Support/QuDeS/app"
LOGS="$HOME/Library/Logs/QuDeS"
mkdir -p "$LOGS"
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

alert() {
  osascript -e "display alert \"QuDeS\" message \"$1\" as critical" >/dev/null 2>&1
}
ask() {  # ask "question" "button" -> 0 if that button was pressed
  osascript -e "button returned of (display dialog \"$1\" buttons {\"Cancel\", \"$2\"} default button \"$2\" with title \"QuDeS\")" 2>/dev/null | grep -q "$2"
}

if [ "$(uname -m)" != "arm64" ]; then
  alert "QuDeS needs a Mac with Apple silicon (M1 or newer): some of the Python packages it uses have no Intel build."
  exit 1
fi

# A new version: the code folders are replaced (files a release removed go), everything else is only added to, so
# .venv, node_modules, Julia, user_data, config/site.json and your own components stay.
if [ ! -f "$DEST/VERSION" ] || ! cmp -s "$RES/app/VERSION" "$DEST/VERSION"; then
  mkdir -p "$DEST"
  ok=1
  for d in backend launcher packaging assistant frontend/src frontend/public; do
    if [ -d "$RES/app/$d" ]; then
      mkdir -p "$DEST/$d"
      rsync -a --delete --exclude __pycache__ "$RES/app/$d/" "$DEST/$d/" >>"$LOGS/setup.log" 2>&1 || ok=0
    fi
  done
  rsync -a --exclude '.venv' --exclude 'node_modules' "$RES/app/" "$DEST/" >>"$LOGS/setup.log" 2>&1 || ok=0
  if [ $ok -ne 1 ]; then
    alert "Could not copy the app to $DEST (see $LOGS/setup.log)."
    exit 1
  fi
fi

UV="$(command -v uv || true)"
if [ -z "$UV" ]; then
  if ask "QuDeS needs uv (a Python package manager) to set up its Python environment. Install the pinned release from GitHub (checked against its SHA-256) into ~/.local/bin now?" "Install uv"; then
    UV="$(sh "$RES/app/packaging/uv-bootstrap.sh" 2>>"$LOGS/setup.log" || true)"
  fi
  if [ ! -x "$UV" ]; then
    alert "uv is not installed - see https://docs.astral.sh/uv/ and open the app again."
    exit 1
  fi
fi
NODE="$(command -v node || true)"
if [ -z "$NODE" ] && [ -d "$HOME/.nvm/versions/node" ]; then
  NODE="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -rV | head -1)"
fi
# The web app's build tool (Vite 8) needs Node.js 20.19+ or 22.12+ (23 and later included).
node_ok() {
  local v major minor
  v="$("$1" --version 2>/dev/null | head -1)"
  [[ "$v" =~ ^v([0-9]+)\.([0-9]+) ]] || return 1
  major=${BASH_REMATCH[1]}; minor=${BASH_REMATCH[2]}
  [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 12 ]; } || { [ "$major" -eq 20 ] && [ "$minor" -ge 19 ]; }
}
if [ -z "$NODE" ]; then
  alert "Node.js is needed to run the web app. Install the LTS from nodejs.org and open the app again."
  open "https://nodejs.org"
  exit 1
fi
if ! node_ok "$NODE"; then
  alert "Node.js $("$NODE" --version) is too old: the web app needs Node.js 20.19+ or 22.12+ (21 and 22.0 to 22.11 are too old). Install the LTS from nodejs.org and open the app again."
  open "https://nodejs.org"
  exit 1
fi
export PATH="$(dirname "$NODE"):$PATH"
if ! command -v git >/dev/null 2>&1 || ! git --version >/dev/null 2>&1; then
  alert "git is needed to fetch Qiskit Metal, pyEPR and SQuADDS. Install the Command Line Tools (a window opens), then open the app again."
  xcode-select --install >/dev/null 2>&1
  exit 1
fi

cd "$DEST" || exit 1
# The launcher is stdlib-only: run it on uv's Python 3.13 (with Tk), outside
# the project environment it may still have to create.
exec "$UV" run --no-project --python 3.13 python launcher/launcher.py --setup >>"$LOGS/launcher.log" 2>&1
"""


def make() -> Path:
    payload, version = build('macos')
    out = DIST / 'macos'
    if out.exists():
        shutil.rmtree(out)
    app = out / APP
    (app / 'Contents' / 'MacOS').mkdir(parents=True)
    res = app / 'Contents' / 'Resources'
    res.mkdir()
    (app / 'Contents' / 'Info.plist').write_text(
        INFO_PLIST.format(version=version, short=version.split('+')[0], exe=EXE), encoding='utf-8')
    exe = app / 'Contents' / 'MacOS' / EXE
    exe.write_bytes(LAUNCH.replace('\r\n', '\n').encode('utf-8'))
    exe.chmod(exe.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    shutil.copy2(ICONS / 'app.icns', res / 'app.icns')
    shutil.copytree(payload, res / 'app')

    safe = version.replace('+', '.')
    zpath = DIST / f'QuDeS-macOS-{safe}.zip'
    with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED) as z:
        for f in sorted(app.rglob('*')):
            arc = f.relative_to(out).as_posix()
            info = zipfile.ZipInfo(arc + ('/' if f.is_dir() else ''))
            info.create_system = 3  # unix: keep the permission bits
            script = f.suffix == '.sh' or f.name == 'drc_service_install.py'  # the DRC service scripts
            mode = 0o755 if (f.is_dir() or f == exe or script) else 0o644
            info.external_attr = ((stat.S_IFDIR if f.is_dir() else stat.S_IFREG) | mode) << 16
            if f.is_dir():
                z.writestr(info, b'')
            else:
                info.compress_type = zipfile.ZIP_DEFLATED
                z.writestr(info, f.read_bytes())
    return zpath


if __name__ == '__main__':
    from build_payload import BuildError

    if '--release' in sys.argv[1:]:  # committed files only, signed DRC code (packaging/build_payload.py)
        os.environ['QUDES_RELEASE'] = '1'
    try:
        p = make()
    except BuildError as exc:
        sys.exit(f'make_app: {exc}')
    print(f'Built {p} ({p.stat().st_size / 1e6:.1f} MB) and {DIST / "macos" / APP}')
