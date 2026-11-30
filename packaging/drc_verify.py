"""Checks that the DRC code about to be installed is the code a release signed.

The DRC service keeps the rule decks away from programs running as you (an AI agent among them), so the code it runs
and the scripts that run with administrator rights must not come from a folder your account can change unless a
release signed them. Each release signs a manifest of those files (packaging/sign_drc.py): their SHA-256 (line endings
counted as LF, so a Windows and a Linux checkout give the same hashes), signed with the release key (Ed25519). The
first install of the service pins the public key in the service's own folder (only root / Administrators can change
it); every later install or update checks the files it is about to use against that pinned key.

    python drc_verify.py <folder> [<public key file>]    -> one line of JSON; exit 0 signed and unchanged, 3 not

No key file (or an empty name: Windows PowerShell 5.1 drops empty arguments, so leaving it out is the same): no key is
trusted yet.

<folder> has the app's layout (packaging/drc_manifest.json, packaging/drc_manifest.sig, the files). Run with the
service's own Python (it has the cryptography package); the hashing needs only the standard library.
"""
from __future__ import annotations

import base64
import hashlib
import json
import sys
from pathlib import Path

# What the service runs: the same list as backend/services/drc_service_ctl.py DRC_FILES (a test keeps them equal)
DRC_FILES = ('backend/__init__.py', 'backend/drc_service.py', 'backend/services/__init__.py', 'backend/services/app_paths.py',
             'backend/services/drc.py', 'backend/services/drc_bridge.py', 'backend/services/drc_dolan.py',
             'backend/services/drc_design.py', 'backend/services/drc_client.py', 'backend/services/geometry_export.py', 'backend/services/gds_grid.py',
             'backend/services/drc_crypt.py', 'backend/services/drc_deck_editor.py', 'backend/services/drc_deck_format.py', 'backend/services/drc_deck.py', 'backend/services/local_guard.py')
# What runs with administrator rights (root on Linux / macOS, an elevated window on Windows)
SCRIPT_FILES = ('packaging/drc_service_install.py', 'packaging/drc_verify.py', 'packaging/windows/drc-service-install.ps1',
                'packaging/windows/drc-service-uninstall.ps1', 'packaging/windows/drc-edit.ps1')
SIGNED_FILES = DRC_FILES + SCRIPT_FILES
MANIFEST = 'packaging/drc_manifest.json'
SIGNATURE = 'packaging/drc_manifest.sig'
PUBLIC_KEY = 'packaging/drc_signing_key.pub'


def file_hash(path: Path) -> str:
    """SHA-256 of the file with CRLF read as LF (git gives a Windows checkout CRLF, a Linux one LF)."""
    return hashlib.sha256(Path(path).read_bytes().replace(b'\r\n', b'\n')).hexdigest()


def manifest_bytes(folder: Path, version: str) -> bytes:
    """The manifest of the signed files in `folder`, exactly as it is signed and written."""
    files = {f: file_hash(Path(folder) / f) for f in SIGNED_FILES}
    return (json.dumps({'format': 1, 'version': version, 'files': files}, indent=1, sort_keys=True) + '\n').encode('utf-8')


def read_public_key(path: Path | None) -> bytes | None:
    """The 32 bytes of an Ed25519 public key file (base64 on its first line), or None when there is none."""
    if path is None:
        return None
    try:
        raw = base64.b64decode(Path(path).read_text(encoding='utf-8').strip().split()[0], validate=True)
    except (OSError, ValueError, IndexError):
        return None
    return raw if len(raw) == 32 else None


def fingerprint(public_key: bytes) -> str:
    """A short name of a key to compare by eye: the first 16 hex digits of its SHA-256, in groups of four."""
    h = hashlib.sha256(public_key).hexdigest()[:16].upper()
    return '-'.join(h[i:i + 4] for i in range(0, 16, 4))


def signature_ok(data: bytes, signature_b64: str, public_key: bytes) -> bool:
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    try:
        Ed25519PublicKey.from_public_bytes(public_key).verify(base64.b64decode(signature_b64.strip(), validate=True), data)
        return True
    except (InvalidSignature, ValueError):
        return False


def check(folder: Path, public_key: bytes | None) -> dict:
    """{ok, why, changed, version, key}: ok when the manifest in `folder` is signed by `public_key` and every signed file
    there has the hash it lists. `changed`: the files that differ from the signed manifest (all of them when there is
    none)."""
    folder = Path(folder)
    out = {'ok': False, 'why': '', 'changed': list(SIGNED_FILES), 'version': None,
           'key': fingerprint(public_key) if public_key else None}
    if public_key is None:
        out['why'] = 'no release key is trusted yet (none was pinned and the app has none)'
        return out
    try:
        data = (folder / MANIFEST).read_bytes()
        sig = (folder / SIGNATURE).read_text(encoding='utf-8')
    except OSError:
        out['why'] = 'this copy of the DRC code is not signed (no packaging/drc_manifest.json and .sig)'
        return out
    if not signature_ok(data, sig, public_key):
        out['why'] = f'the manifest is not signed by the trusted release key {fingerprint(public_key)}'
        return out
    try:
        manifest = json.loads(data.decode('utf-8'))
        listed = manifest['files']
    except (ValueError, KeyError, TypeError):
        out['why'] = 'the signed manifest cannot be read'
        return out
    out['version'] = manifest.get('version')
    changed = []
    for f in SIGNED_FILES:
        try:
            if listed.get(f) != file_hash(folder / f):
                changed.append(f)
        except OSError:
            changed.append(f)
    out['changed'] = changed
    if changed:
        out['why'] = f'{len(changed)} file(s) changed since release {out["version"]} was signed'
        return out
    out['ok'] = True
    out['why'] = f'signed by the release key {fingerprint(public_key)} (release {out["version"]})'
    return out


def main(argv: list[str]) -> int:
    if len(argv) not in (1, 2):
        print(__doc__, file=sys.stderr)
        return 2
    key = argv[1] if len(argv) == 2 else ''
    result = check(Path(argv[0]), read_public_key(Path(key)) if key else None)
    print(json.dumps(result))
    return 0 if result['ok'] else 3


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
