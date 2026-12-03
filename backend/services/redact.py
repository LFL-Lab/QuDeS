"""Remove credentials from text that leaves the computer: bug reports, their logs and their captures.

What is replaced by ``[REDACTED]``:

- well-known token shapes (GitHub, Anthropic, OpenAI, AWS access key ids, Google API keys, Slack, Hugging Face),
- ``Authorization: Bearer ...`` and ``Basic ...`` values,
- private key blocks (``-----BEGIN ... PRIVATE KEY-----`` to its END line),
- the value in ``NAME = value``, ``NAME: value`` and ``"NAME": "value"`` when the name says it holds a secret
  (``child_env.is_secret``: TOKEN, SECRET, PASSWORD, API_KEY, ... as a whole part of the name),
- the exact values of the secrets this process knows: secret-named environment variables and the values the app
  stores for the assistant's accounts and for reports (at least 8 characters, so a short common word is never hit).

It is a safety net, not a guarantee: a credential of an unknown shape under an innocent name passes. The report's
preview shows the text as it will be sent.
"""
from __future__ import annotations

import os
import re
from collections.abc import Iterable
from pathlib import Path

from backend.services import child_env

MARK = '[REDACTED]'
# Files whose text is cleaned in a staged report copy, and the largest one read (bytes).
TEXT_SUFFIXES = frozenset({'.log', '.txt', '.out', '.err', '.json', '.md', '.py', '.yaml', '.yml', '.toml', '.ini',
                           '.cfg', '.conf', '.csv', '.sh', '.bat', '.ps1', '.xml', '.html', '.env', '.jl', '.tcl'})
MAX_TEXT_BYTES = 20 * 1024 * 1024
_MIN_KNOWN_CHARS = 8

_SHAPES = [
    re.compile(r'\bgh[pousr]_[A-Za-z0-9]{30,}'),
    re.compile(r'\bgithub_pat_[A-Za-z0-9_]{40,}'),
    re.compile(r'\bsk-ant-[A-Za-z0-9_-]{20,}'),
    re.compile(r'\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}'),
    re.compile(r'\b(?:AKIA|ASIA)[0-9A-Z]{16}\b'),
    re.compile(r'\bAIza[0-9A-Za-z_-]{35}\b'),
    re.compile(r'\bxox[abprs]-[A-Za-z0-9-]{10,}'),
    re.compile(r'\bhf_[A-Za-z0-9]{30,}'),
]
_AUTH = re.compile(r'(?i)(\bauthorization\s*[:=]\s*["\']?(?:bearer|basic|token)\s+)([^\s"\']+)')
_PRIVATE_KEY = re.compile(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\Z)')
# NAME = value, NAME: value, "NAME": "value", --name value is not covered (no separator to anchor on).
_ASSIGNMENT = re.compile(r'(?P<name>[A-Za-z_][A-Za-z0-9_.-]*)(?P<sep>["\']?\s*[:=]\s*)(?P<quote>["\']?)'
                         r'(?P<value>[^\s"\',;}\]]{4,})')


def known_secrets(extra: Iterable[str | None] = (), environ: dict | None = None) -> list[str]:
    """The secret values this process knows: secret-named environment variables, the assistant's stored account
    values, and `extra` (the reports' own token, say)."""
    values = {value for name, value in (os.environ if environ is None else environ).items()
              if child_env.is_secret(name)}
    values.update(v for v in extra if v)
    try:
        from backend.services.assistant import secrets_store
        values.update(v for v in (secrets_store.get(k) for k in secrets_store.keys()) if v)
    except Exception:  # the store cannot be read: the patterns still apply
        pass
    # The longest first, so a value inside another goes with it.
    return sorted((v for v in values if len(v) >= _MIN_KNOWN_CHARS), key=len, reverse=True)


def text(value: str, known: Iterable[str] = ()) -> tuple[str, int]:
    """Return `value` with credentials replaced by ``[REDACTED]``, and how many were replaced."""
    count = 0

    def sub(pattern, repl, s):
        nonlocal count
        out, n = pattern.subn(repl, s)
        count += n
        return out

    for secret in known:
        if secret and secret in value:
            count += value.count(secret)
            value = value.replace(secret, MARK)
    value = sub(_PRIVATE_KEY, MARK, value)
    value = sub(_AUTH, lambda m: m.group(1) + MARK, value)
    for shape in _SHAPES:
        value = sub(shape, MARK, value)

    def assignment(m):
        nonlocal count
        if m.group('value') == MARK or not child_env.is_secret(m.group('name').rsplit('.', 1)[-1]):
            return m.group(0)
        count += 1
        return f"{m.group('name')}{m.group('sep')}{m.group('quote')}{MARK}"

    value = _ASSIGNMENT.sub(assignment, value)
    return value, count


def file(path: Path, known: Iterable[str] = ()) -> int:
    """Clean a text file in place and return how many credentials were replaced.

    Only files with a text suffix (``TEXT_SUFFIXES``) of at most ``MAX_TEXT_BYTES`` that read as UTF-8 are touched;
    anything else is left as it is and gives 0.
    """
    if path.suffix.lower() not in TEXT_SUFFIXES and not path.name.startswith('slurm-'):
        return 0
    try:
        if path.stat().st_size > MAX_TEXT_BYTES:
            return 0
        original = path.read_text(encoding='utf-8')
    except (OSError, UnicodeDecodeError):
        return 0
    cleaned, count = text(original, known)
    if count:
        path.write_text(cleaned, encoding='utf-8')
    return count
