"""The Simulation Tracker.

Every simulation run is recorded as an unsaved run and kept 30 days (``store.py``, ``track.py``). That covers schematic
analyses, fast estimates, full EM solves (AEDT or Palace, here or on the HPC), meshing and post-processing (LOM, EPR,
Black-box). The runs the user saves with "Save simulation results" are kept for good under their design, whole or as
their key results only (``saved.py``, ``keys.py``).
"""
from . import jobs  # noqa: F401 - registers how each background job is followed
from .designs import UNASSIGNED, pin, pinned
from .store import RETENTION_DAYS, RecordError
from .track import CATEGORIES, Job, saw_doc, tracked
from . import saved, store, track

__all__ = ['CATEGORIES', 'Job', 'RETENTION_DAYS', 'RecordError', 'UNASSIGNED', 'jobs', 'pin', 'pinned', 'records',
           'saved', 'saw_doc', 'store', 'tracked']


def records() -> list[dict]:
    """Return every unsaved run, newest first, with the runs left running reconciled (``track.reconcile``)."""
    found = store.all_records()
    track.reconcile(found)
    return found
