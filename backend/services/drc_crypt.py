"""Rule decks encrypted with the user's passphrase: <ruleset id>.qdeck in the DRC vault.

The key is the user's. It is derived from a passphrase only they know (scrypt) and never stored anywhere. The DRC
service gets the passphrase once after each start of the service (packaging/windows/drc-unlock.ps1 calls its
/unlock) and keeps the decrypted decks in its own memory, while the files stay encrypted. A copy of a .qdeck (a
backup, git, a USB stick) is useless without the passphrase.

A .qdeck is JSON: {"format": "qudes-drc-deck/1", "label", "kdf": {"name": "scrypt", "n", "r", "p", "salt"}, "nonce",
"ciphertext"}. The ciphertext is AES-256-GCM over the deck's JSON bytes, with the label authenticated alongside it.
The label is the rule set's name; it is not secret and is shown while the deck is locked. Bytes are stored as Base64.

The recovery copy lets an administrator recover the decks when the passphrase is forgotten. The service's setup makes
a recovery key pair (X25519) in a folder next to the service's home, <home>-recovery, that only administrators (root)
can open; the DRC service itself never reads it. Every deck written while the public key is there also carries
"recovery": {"scheme", "key_id", "public", "ephemeral", "nonce", "ciphertext"}, the same deck encrypted for that key
(an ephemeral X25519 key agreement, HKDF-SHA256, AES-256-GCM, the label authenticated). Opening it needs the private
key, so it is no way in for anything that runs as the user. `recover` uses it to give the decks a new passphrase. A
deck without a recovery copy has none until it is written again (Edit rules, Change
passphrase, or add-recovery).

    python -m backend.services.drc_crypt encrypt <deck.json> <out.qdeck>    passphrase on stdin (first line)
    python -m backend.services.drc_crypt decrypt <in.qdeck> <deck.json>     passphrase on stdin
    python -m backend.services.drc_crypt rekey <a.qdeck> [<b.qdeck> ...]   old, then new passphrase on stdin
    python -m backend.services.drc_crypt recovery-keygen <folder>           the recovery key pair (kept if there)
    python -m backend.services.drc_crypt recover <recovery.key> <a.qdeck> [...]   new passphrase on stdin
    python -m backend.services.drc_crypt add-recovery <a.qdeck> [...]      passphrase on stdin
    python -m backend.services.drc_crypt recovery-status <a.qdeck> [...]   JSON: which decks have the recovery copy

rekey changes the passphrase of every deck given (the vault has one passphrase): all are opened first, so a wrong old
passphrase changes nothing, and each file is replaced only once its new version is written. recover does the same with
the recovery key instead of the old passphrase, and add-recovery encrypts decks without a recovery copy again with
the same passphrase, now with the recovery copy. Exit code 0 done, 1 an error (wrong passphrase, a damaged file, a new
passphrase too short, a deck without the recovery copy), 2 an unknown command (a copy of this file that lacks the command).
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import sys
from pathlib import Path

FORMAT = 'qudes-drc-deck/1'
SUFFIX = '.qdeck'
SCRYPT = {'n': 2 ** 17, 'r': 8, 'p': 1}  # 128 MB of memory per try: slow to guess
MIN_PASSPHRASE = 12
RECOVERY_SCHEME = 'x25519-hkdf-sha256-aes256gcm'
RECOVERY_PRIVATE, RECOVERY_PUBLIC = 'recovery.key', 'recovery.pub'


class CryptError(ValueError):
    """A wrong passphrase or a damaged file (one and the same to AES-GCM)."""


def _key(passphrase: str, salt: bytes, n: int, r: int, p: int) -> bytes:
    """Derive the 32-byte AES key from a passphrase with scrypt."""
    return hashlib.scrypt(passphrase.encode('utf-8'), salt=salt, n=n, r=r, p=p, maxmem=256 * 1024 * 1024, dklen=32)


def _b64(b: bytes) -> str:
    """Return bytes as a Base64 string."""
    return base64.b64encode(b).decode('ascii')


def recovery_dir() -> Path:
    """Return the recovery key folder, <home>-recovery.

    It sits next to the folder this file runs from as the service's copy (<home>/backend/services), where only
    administrators (root) can open it. Run from the app folder (tests, a development copy) it names a folder that is
    not there, so nothing gets a recovery copy.
    """
    home = Path(__file__).resolve().parents[2]
    return home.with_name(home.name + '-recovery')


def installed_recovery_public() -> bytes | None:
    """Return the installed recovery key's public half (32 bytes), or None when there is none."""
    try:
        raw = base64.b64decode((recovery_dir() / RECOVERY_PUBLIC).read_text(encoding='ascii').strip(), validate=True)
    except (OSError, ValueError):
        return None
    return raw if len(raw) == 32 else None


def key_id(public: bytes) -> str:
    """Return a short id of a recovery public key: the first 16 hex digits of its SHA-256."""
    return hashlib.sha256(public).hexdigest()[:16]


def _recovery_aead_key(shared: bytes, ephemeral: bytes, public: bytes) -> bytes:
    """Derive the recovery copy's AES key from the X25519 shared secret with HKDF-SHA256."""
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF

    return HKDF(algorithm=hashes.SHA256(), length=32, salt=ephemeral + public,
                info=RECOVERY_SCHEME.encode('ascii')).derive(shared)


def _recovery_block(plain: bytes, label: str, public: bytes) -> dict:
    """Encrypt a deck for a recovery public key, with a fresh ephemeral key pair, and return the "recovery" entry."""
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    eph = X25519PrivateKey.generate()
    eph_pub = eph.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    key = _recovery_aead_key(eph.exchange(X25519PublicKey.from_public_bytes(public)), eph_pub, public)
    nonce = os.urandom(12)
    return {'scheme': RECOVERY_SCHEME, 'key_id': key_id(public), 'public': _b64(public), 'ephemeral': _b64(eph_pub),
            'nonce': _b64(nonce), 'ciphertext': _b64(AESGCM(key).encrypt(nonce, plain, label.encode('utf-8')))}


def encrypt(plain: bytes, passphrase: str, label: str, recovery: bytes | bool | None = True) -> bytes:
    """Encrypt a deck with a passphrase and return the .qdeck file's bytes.

    Parameters
    ----------
    plain : bytes
        The deck's JSON bytes.
    passphrase : str
        At least MIN_PASSPHRASE characters.
    label : str
        The rule set's name, stored in clear and authenticated.
    recovery : bytes, bool or None
        True adds a recovery copy for the installed recovery key's public half, when there is one
        (installed_recovery_public). Bytes add one for that public key. None or False add none.

    Raises
    ------
    CryptError
        When the passphrase is too short.
    """
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    if len(passphrase) < MIN_PASSPHRASE:
        raise CryptError(f'The passphrase must be at least {MIN_PASSPHRASE} characters.')
    salt, nonce = os.urandom(16), os.urandom(12)
    key = _key(passphrase, salt, **SCRYPT)
    ct = AESGCM(key).encrypt(nonce, plain, label.encode('utf-8'))
    env = {'format': FORMAT, 'label': label, 'kdf': {'name': 'scrypt', **SCRYPT, 'salt': _b64(salt)}, 'nonce': _b64(nonce),
           'ciphertext': _b64(ct)}
    public = installed_recovery_public() if recovery is True else (recovery or None)
    if public:
        env['recovery'] = _recovery_block(plain, label, public)
    return (json.dumps(env, indent=2) + '\n').encode('utf-8')


def envelope(data: bytes) -> dict:
    """Return a .qdeck file's JSON, or raise CryptError when it is not an encrypted rule deck."""
    try:
        env = json.loads(data.decode('utf-8'))
    except (UnicodeDecodeError, ValueError) as exc:
        raise CryptError('Not an encrypted rule deck') from exc
    if not isinstance(env, dict) or env.get('format') != FORMAT:
        raise CryptError('Not an encrypted rule deck')
    return env


def label_of(data: bytes) -> str:
    """Return the label (the rule set's name) of a .qdeck file, readable without the passphrase."""
    return str(envelope(data).get('label') or '')


def decrypt(data: bytes, passphrase: str) -> bytes:
    """Return the deck's JSON bytes from a .qdeck file.

    Raises
    ------
    CryptError
        For a wrong passphrase, a changed file or a damaged one.
    """
    from cryptography.exceptions import InvalidTag
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    env = envelope(data)
    try:
        kdf = env['kdf']
        key = _key(passphrase, base64.b64decode(kdf['salt']), int(kdf['n']), int(kdf['r']), int(kdf['p']))
        return AESGCM(key).decrypt(base64.b64decode(env['nonce']), base64.b64decode(env['ciphertext']),
                                   str(env.get('label') or '').encode('utf-8'))
    except InvalidTag as exc:
        raise CryptError('Wrong passphrase (or the file was changed)') from exc
    except (KeyError, TypeError, ValueError) as exc:
        raise CryptError(f'A damaged encrypted rule deck: {exc}') from exc


def rekey(paths: list[Path], old: str, new: str) -> None:
    """Encrypt each deck again with the passphrase `new`, with a fresh salt and nonce each.

    The plain decks stay in memory only. Every file is opened before any is written, so a wrong old passphrase changes
    nothing, and each is replaced by a finished new file next to it (os.replace).
    """
    if len(new) < MIN_PASSPHRASE:
        raise CryptError(f'The new passphrase must be at least {MIN_PASSPHRASE} characters.')
    if new == old:
        raise CryptError('The new passphrase is the old one.')
    opened = []
    for p in paths:
        data = p.read_bytes()
        try:
            opened.append((p, decrypt(data, old), data))
        except CryptError as exc:
            raise CryptError(f'{p.name}: {exc}') from exc
    _write_all(opened, new)


def recovery_public_of(data: bytes) -> bytes | None:
    """Return the public key a deck's recovery copy was made for, or None when it has none."""
    rec = envelope(data).get('recovery')
    try:
        raw = base64.b64decode(rec['public'], validate=True) if isinstance(rec, dict) else None
    except (KeyError, TypeError, ValueError):
        return None
    return raw if raw and len(raw) == 32 else None


def has_recovery(data: bytes) -> bool:
    """Whether a .qdeck file carries a recovery copy."""
    return recovery_public_of(data) is not None


def _write_all(opened: list, passphrase: str, public: bytes | None = None) -> None:
    """Write each (path, plain deck, old file's bytes) anew with `passphrase`.

    The recovery copy is made for `public`, else for the installed recovery key, else for the key the old file's copy
    was made for, so writing a deck again never drops its recovery copy.
    """
    installed = public or installed_recovery_public()
    for p, plain, data in opened:
        tmp = p.with_name(p.name + '.new')
        tmp.write_bytes(encrypt(plain, passphrase, label_of(data), installed or recovery_public_of(data)))
        os.replace(tmp, p)


def recovery_keygen(folder: Path) -> str:
    """Make the recovery key pair in `folder` and return its key id.

    The private and the public half are each stored as Base64 of the raw 32 bytes. A pair that is there already is
    kept (its public half is rewritten if it does not match).
    """
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat

    priv_file, pub_file = folder / RECOVERY_PRIVATE, folder / RECOVERY_PUBLIC
    if priv_file.is_file():
        public = _public_from_private(_read_private(priv_file))
        if not pub_file.is_file() or pub_file.read_text(encoding='ascii').strip() != _b64(public):
            pub_file.write_text(_b64(public) + '\n', encoding='ascii')
        return key_id(public)
    folder.mkdir(parents=True, exist_ok=True)
    key = X25519PrivateKey.generate()
    priv_file.write_text(_b64(key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())) + '\n', encoding='ascii')
    public = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    pub_file.write_text(_b64(public) + '\n', encoding='ascii')
    return key_id(public)


def _read_private(path: Path) -> bytes:
    """Read a recovery private key file (32 raw bytes), or raise CryptError."""
    try:
        raw = base64.b64decode(path.read_text(encoding='ascii').strip(), validate=True)
    except (OSError, ValueError) as exc:
        raise CryptError(f'Cannot read the recovery key {path}: {exc}') from exc
    if len(raw) != 32:
        raise CryptError(f'{path} is not a recovery key')
    return raw


def _public_from_private(private: bytes) -> bytes:
    """Return the public half of an X25519 private key, as raw bytes."""
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    return X25519PrivateKey.from_private_bytes(private).public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


def decrypt_recovery(data: bytes, private: bytes) -> bytes:
    """Return the deck's JSON bytes from its recovery copy, opened with the recovery key's private half."""
    from cryptography.exceptions import InvalidTag
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    env = envelope(data)
    rec = env.get('recovery')
    if not isinstance(rec, dict):
        raise CryptError('It has no recovery copy (it was encrypted without a recovery key)')
    public = _public_from_private(private)
    if rec.get('key_id') != key_id(public):
        raise CryptError(f'Its recovery copy is for another recovery key ({rec.get("key_id")}; this one is {key_id(public)})')
    try:
        if rec.get('scheme') != RECOVERY_SCHEME:
            raise ValueError(f'unknown scheme {rec.get("scheme")}')
        eph = base64.b64decode(rec['ephemeral'])
        shared = X25519PrivateKey.from_private_bytes(private).exchange(X25519PublicKey.from_public_bytes(eph))
        return AESGCM(_recovery_aead_key(shared, eph, public)).decrypt(
            base64.b64decode(rec['nonce']), base64.b64decode(rec['ciphertext']), str(env.get('label') or '').encode('utf-8'))
    except InvalidTag as exc:
        raise CryptError('Its recovery copy was changed or damaged') from exc
    except (KeyError, TypeError, ValueError) as exc:
        raise CryptError(f'A damaged recovery copy: {exc}') from exc


def recover(paths: list[Path], private_key_file: Path, new: str) -> None:
    """Open every deck given with the recovery key and write it again with the passphrase `new`.

    The new files carry a recovery copy for the same key. All decks are opened first, so one that cannot be recovered
    changes nothing.
    """
    if len(new) < MIN_PASSPHRASE:
        raise CryptError(f'The new passphrase must be at least {MIN_PASSPHRASE} characters.')
    private = _read_private(private_key_file)
    opened = []
    for p in paths:
        data = p.read_bytes()
        try:
            opened.append((p, decrypt_recovery(data, private), data))
        except CryptError as exc:
            raise CryptError(f'{p.name}: {exc}') from exc
    _write_all(opened, new, _public_from_private(private))


def add_recovery(paths: list[Path], passphrase: str) -> list[str]:
    """Write the decks without a recovery copy for the installed key again, with the same passphrase and the copy.

    All are opened first. Returns the names of the files written.
    """
    installed = installed_recovery_public()
    if installed is None:
        raise CryptError(f'There is no recovery key in {recovery_dir()}')
    opened = []
    for p in paths:
        data = p.read_bytes()
        if recovery_public_of(data) == installed:
            continue
        try:
            opened.append((p, decrypt(data, passphrase), data))
        except CryptError as exc:
            raise CryptError(f'{p.name}: {exc}') from exc
    _write_all(opened, passphrase)
    return [p.name for p, _, _ in opened]


def read_passphrase() -> str:
    """Return the first line of stdin as a passphrase.

    Windows PowerShell puts a byte-order mark in front of what it pipes to a program, even as UTF-8 without one, so a
    leading U+FEFF is not part of the passphrase. The service gets the passphrase without it, over HTTP.
    """
    return sys.stdin.readline().lstrip('\ufeff').rstrip('\r\n')


def _main(argv: list[str]) -> int:
    """Run the command line (see the module docstring) and return the exit code."""
    try:
        if argv[:1] == ['rekey'] and len(argv) > 1:
            old, new = read_passphrase(), read_passphrase()
            rekey([Path(a) for a in argv[1:]], old, new)
            return 0
        if argv[:1] == ['recover'] and len(argv) > 2:
            recover([Path(a) for a in argv[2:]], Path(argv[1]), read_passphrase())
            return 0
        if argv[:1] == ['add-recovery'] and len(argv) > 1:
            print(json.dumps({'written': add_recovery([Path(a) for a in argv[1:]], read_passphrase())}))
            return 0
        if argv[:1] == ['recovery-keygen'] and len(argv) == 2:
            print(recovery_keygen(Path(argv[1])))
            return 0
        if argv[:1] == ['recovery-status'] and len(argv) > 1:
            installed = installed_recovery_public()
            decks = []
            for a in argv[1:]:
                public = recovery_public_of(Path(a).read_bytes())
                decks.append({'name': Path(a).name, 'recovery': public is not None, 'current': bool(installed) and public == installed})
            print(json.dumps({'key_id': key_id(installed) if installed else None, 'decks': decks}))
            return 0
    except (CryptError, OSError) as exc:
        print(exc, file=sys.stderr)
        return 1
    if len(argv) != 3 or argv[0] not in ('encrypt', 'decrypt'):
        print('\n\n'.join(__doc__.split('\n\n')[-2:]), file=sys.stderr)  # the commands and what rekey does
        return 2
    passphrase = read_passphrase()
    src, dst = Path(argv[1]), Path(argv[2])
    try:
        if argv[0] == 'encrypt':
            plain = src.read_bytes()
            label = str(json.loads(plain.decode('utf-8')).get('name') or src.stem)
            dst.write_bytes(encrypt(plain, passphrase, label))
        else:
            dst.write_bytes(decrypt(src.read_bytes(), passphrase))
    except (CryptError, OSError, ValueError) as exc:
        print(exc, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(_main(sys.argv[1:]))
