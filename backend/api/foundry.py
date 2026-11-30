"""Foundry profiles route (``services/foundry.py``): the Design tab lists them next to Run DRC."""
from __future__ import annotations

from fastapi import APIRouter

from backend.services import foundry

router = APIRouter(prefix='/api/foundries', tags=['foundry'])


@router.get('')
def foundries() -> dict:
    """Return every profile in the foundry folder, read again when a file changes.

    Returns
    -------
    dict
        ``{foundries: [{id, label, chip?, presets?, bump_rules?}], errors: [text], folder}``,
        with "none" first in ``foundries``.
    """
    return foundry.listing()
