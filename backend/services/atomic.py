"""Atomic file writes.

A reader (another request, or the other server process) sees either the old content or the new, never half of it, and
a crash mid-write leaves the old file in place. The new content goes to a temporary file beside the target, which is
then renamed over it with ``os.replace``. That rename is atomic on one volume.
"""
from __future__ import annotations

import os
import tempfile
import time
from pathlib import Path

# Windows refuses the rename for a moment while another process has the old file open, so it is retried briefly.
_REPLACE_ATTEMPTS = 20
_REPLACE_RETRY_S = 0.05


def write_text(path: str | os.PathLike, text: str, encoding: str = 'utf-8') -> None:
    """Replace the content of `path` with `text` in one step.

    Parameters
    ----------
    path : str or os.PathLike
        The file to write. Missing parent folders are created.
    text : str
        The new content, written without newline translation.
    encoding : str
        Text encoding of the file.

    Raises
    ------
    PermissionError
        When the file stays locked by another process through every retry.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f'.{path.name}.', suffix='.tmp', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding=encoding, newline='') as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        for attempt in range(_REPLACE_ATTEMPTS):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:
                if attempt == _REPLACE_ATTEMPTS - 1:
                    raise
                time.sleep(_REPLACE_RETRY_S)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass
