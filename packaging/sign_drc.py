"""Signs the DRC service's code for a release, so the service takes only that code (packaging/drc_verify.py).

    uv run python packaging/sign_drc.py keygen [--key PATH]   once: makes the release key (asks for a passphrase)
    uv run python packaging/sign_drc.py sign [--key PATH]     each release: writes and signs the manifest
    uv run python packaging/sign_drc.py check                 is this checkout's DRC code signed and unchanged?

The private key is encrypted with your passphrase (scrypt + AES-GCM) and kept OUTSIDE the app folder, so that code running
inside the app folder cannot sign, and anyone who has the key and its passphrase can sign code the DRC service will run. Default place:
$QUDES_DRC_SIGNING_KEY, else <the folder that holds the app>/qudes-signing/drc_signing.key. Keep a copy of the key file
and the passphrase in a password manager: without them a new release cannot be signed, and every installed service
then asks for confirmation before it takes the new code (or is set up again to trust a new key).

keygen writes the public key to packaging/drc_signing_key.pub (commit it). sign writes packaging/drc_manifest.json and
packaging/drc_manifest.sig (commit both, in the release commit, after the last change to the files it lists).
"""
from __future__ import annotations

import argparse
import base64
import getpass
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import drc_verify as dv  # noqa: E402

MIN_PASSPHRASE = 12
SCRYPT = {'n': 2 ** 17, 'r': 8, 'p': 1}


class SignError(RuntimeError):
    pass


def default_key() -> Path:
    return Path(os.environ.get('QUDES_DRC_SIGNING_KEY') or ROOT.parent / 'qudes-signing' / 'drc_signing.key')


def _outside_app(path: Path, root: Path = ROOT) -> Path:
    path, root = path.resolve(), root.resolve()
    if path == root or root in path.parents:
        raise SignError(f'{path} is inside the app folder: keep the release key outside it (code in the app folder must not be able to sign).')
    return path


def _kdf(passphrase: str, salt: bytes, n: int, r: int, p: int) -> bytes:
    from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

    return Scrypt(salt=salt, length=32, n=n, r=r, p=p).derive(passphrase.encode('utf-8'))


def encrypt_key(private: bytes, public: bytes, passphrase: str) -> dict:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    salt, nonce = os.urandom(16), os.urandom(12)
    ct = AESGCM(_kdf(passphrase, salt, **SCRYPT)).encrypt(nonce, private, b'qudes-drc-signing-key')
    b64 = lambda b: base64.b64encode(b).decode('ascii')  # noqa: E731
    return {'format': 1, 'kdf': 'scrypt', **SCRYPT, 'salt': b64(salt), 'nonce': b64(nonce), 'key': b64(ct), 'public': b64(public)}


def decrypt_key(stored: dict, passphrase: str) -> bytes:
    from cryptography.exceptions import InvalidTag
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    d = lambda k: base64.b64decode(stored[k])  # noqa: E731
    try:
        return AESGCM(_kdf(passphrase, d('salt'), stored['n'], stored['r'], stored['p'])).decrypt(
            d('nonce'), d('key'), b'qudes-drc-signing-key')
    except InvalidTag:
        raise SignError('Wrong passphrase for the release key.') from None


def ask(prompt: str) -> str:
    if not sys.stdin.isatty():
        raise SignError('Run this in a terminal: it asks for the release key passphrase.')
    return getpass.getpass(prompt)


def keygen(key_path: Path, ask=ask, root: Path = ROOT) -> bytes:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    key_path = _outside_app(key_path, root)
    if key_path.exists():
        raise SignError(f'{key_path} exists already: a new key would make every installed service distrust the next release.')
    phrase = ask(f'A passphrase for the release key (at least {MIN_PASSPHRASE} characters): ')
    if len(phrase) < MIN_PASSPHRASE:
        raise SignError('Too short.')
    if ask('The same again: ') != phrase:
        raise SignError('They differ.')
    sk = Ed25519PrivateKey.generate()
    private = sk.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption())
    public = sk.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    key_path.parent.mkdir(parents=True, exist_ok=True)
    key_path.write_text(json.dumps(encrypt_key(private, public, phrase), indent=1) + '\n', encoding='utf-8')
    (root / dv.PUBLIC_KEY).write_text(base64.b64encode(public).decode('ascii') + '\n', encoding='utf-8')
    return public


def version(root: Path = ROOT) -> str:
    import tomllib

    return tomllib.loads((root / 'pyproject.toml').read_text(encoding='utf-8'))['project']['version']


def sign(key_path: Path, ask=ask, root: Path = ROOT) -> dict:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    key_path = _outside_app(key_path, root)
    try:
        stored = json.loads(key_path.read_text(encoding='utf-8'))
    except OSError:
        raise SignError(f'No release key at {key_path} (keygen makes one; --key or $QUDES_DRC_SIGNING_KEY name another).') from None
    public = base64.b64decode(stored['public'])
    if dv.read_public_key(root / dv.PUBLIC_KEY) != public:
        raise SignError(f'{dv.PUBLIC_KEY} is not the public half of {key_path}.')
    private = decrypt_key(stored, ask('Release key passphrase: '))
    data = dv.manifest_bytes(root, version(root))
    sig = base64.b64encode(Ed25519PrivateKey.from_private_bytes(private).sign(data)).decode('ascii') + '\n'
    (root / dv.MANIFEST).write_bytes(data)
    (root / dv.SIGNATURE).write_text(sig, encoding='utf-8')
    result = dv.check(root, public)
    if not result['ok']:
        raise SignError(f'The signed manifest does not check out: {result["why"]}')
    return result


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description='Sign the DRC service code for a release.')
    ap.add_argument('cmd', choices=('keygen', 'sign', 'check'))
    ap.add_argument('--key', type=Path, default=None, help='the encrypted release key (default: see the module doc)')
    args = ap.parse_args(argv)
    try:
        if args.cmd == 'keygen':
            public = keygen(args.key or default_key())
            print(f'Release key made: {args.key or default_key()}\nPublic key fingerprint: {dv.fingerprint(public)}\n'
                  f'Commit {dv.PUBLIC_KEY}. Keep the key file and its passphrase in a password manager.')
        elif args.cmd == 'sign':
            result = sign(args.key or default_key())
            print(f'Signed: {result["why"]}. Commit {dv.MANIFEST} and {dv.SIGNATURE}.')
        else:
            result = dv.check(ROOT, dv.read_public_key(ROOT / dv.PUBLIC_KEY))
            print(('Signed and unchanged: ' if result['ok'] else 'Not signed: ') + result['why'])
            if result['key'] is None:
                print('Make the release key once with: uv run python packaging/sign_drc.py keygen (then sign each release).')
            elif not result['ok']:
                for f in result['changed']:
                    print(f'  {f}')
            return 0 if result['ok'] else 3
    except SignError as exc:
        print(exc, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
