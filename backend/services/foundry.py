"""Foundry profiles: everything a foundry fixes about a design, kept out of the code.

The app ships one profile, QPDK (``backend/builtin_foundries/qpdk.json``), which only names QPDK's public rule set. Any
other profile is a JSON file the user adds, one per foundry, in the foundry folder (``app_paths.foundries_dir()``,
which is ``user_data/foundries`` or ``$QUDES_FOUNDRIES``). A file there with the id of the built-in profile replaces
it. ``docs/foundry/README.md`` describes the format, and ``docs/foundry/example.json`` is a profile with made-up
numbers to start from.

A design names its foundry in ``doc["foundry"]``. The default ``"none"``, or a foundry with no profile, means no
foundry: any chip, any stack, the 1 nm GDS grid and no bump rules. Every field is optional::

    {
      "id": "example",                      # the file name without .json when left out
      "label": "Example foundry",
      "chip": {"size_x": 6, "size_y": 6},   # mm, the standard chip of an empty design (else the free 5 x 3)
      "presets": {                          # the stacks a design starts from, bottom chip first
        "single": [{"size_x": 6, "size_y": 6, "thickness": 0.5}],
        "flip": [{"size_x": 6, "size_y": 6, "thickness": 0.5}, {"size_x": 6, "size_y": 4, "thickness": 0.5}]
      },
      "bump_rules": {"min_gap_um": 25, "corner_zone_um": 250},  # chip-stack bump rules
      "drc_ruleset": "example2_1"           # the rule set (deck version) Run DRC uses for this foundry
    }

The DRC rule decks are separate (``services/drc.py`` and the DRC vault). A profile holds no DRC rules, only the name of
the deck it uses. A rule set's id is its deck's file name. Without ``drc_ruleset`` a foundry uses the rule set of its
own id, or else its newest versioned deck. A versioned deck is the foundry's id followed by a digit or ``_``, and the
numbers compare as numbers: ``example3_1`` comes before ``example3``, which comes before ``example2_9`` (see
``rulesetFor`` in the frontend's ``utils/foundry.js``). A design made for such a versioned id keeps its foundry's
profile (see ``get`` and ``base_id``).
"""
from __future__ import annotations

import json
import re
from pathlib import Path

from backend.services import app_paths

NONE = 'none'
BUILTIN_DIR = Path(__file__).resolve().parents[1] / 'builtin_foundries'  # the profiles that ship with the app
PRESET_IDS = ('single', 'flip')
_ID = re.compile(r'[a-z][a-z0-9_]{0,31}')
_BUMP_RULE_KEYS = ('min_gap_um', 'corner_zone_um')
_UM_PER_MM = 1000.0

# The profiles read from the folder, keyed by the folder's (path, mtime, size) list so a changed file is read again.
_cache: dict = {'key': None, 'profiles': {}, 'errors': []}


class FoundryError(ValueError):
    """A foundry profile that cannot be used, with the reason."""


def _num(v, what: str, positive: bool = True) -> float:
    """Return `v` as a float, or raise FoundryError naming the field `what`."""
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise FoundryError(f'{what} must be a number')
    if positive and not v > 0:
        raise FoundryError(f'{what} must be greater than 0')
    return float(v)


def _chip(raw, what: str, thickness: bool = False) -> dict:
    """Return a checked chip size in mm, with its thickness when `thickness` is set."""
    if not isinstance(raw, dict):
        raise FoundryError(f'{what} must be an object with size_x and size_y (mm)')
    chip = {'size_x': _num(raw.get('size_x'), f'{what}.size_x'), 'size_y': _num(raw.get('size_y'), f'{what}.size_y')}
    if thickness:
        chip['thickness'] = _num(raw.get('thickness'), f'{what}.thickness')
    return chip


def _presets(raw) -> dict:
    """Return the checked stack presets: one chip for ``single``, two for ``flip``, bottom chip first."""
    presets = raw or {}
    if not isinstance(presets, dict):
        raise FoundryError('presets must be an object')
    checked = {}
    for name, chips in presets.items():
        if name not in PRESET_IDS:
            raise FoundryError(f'presets.{name}: only {", ".join(PRESET_IDS)} are known')
        chip_count = 1 if name == 'single' else 2
        if not isinstance(chips, list) or len(chips) != chip_count:
            raise FoundryError(f'presets.{name} must list {chip_count} chip(s), bottom first')
        checked[name] = [_chip(chip, f'presets.{name}[{i}]', thickness=True) for i, chip in enumerate(chips)]
    return checked


def validate(raw: dict, fid: str) -> dict:
    """Check a profile read from a file and return it as the app uses it.

    Parameters
    ----------
    raw : dict
        The profile's JSON.
    fid : str
        The id to use when the profile names none (its file name without ``.json``).

    Returns
    -------
    dict
        ``{id, label, presets, chip?, drc_ruleset?, bump_rules?}`` with every number a float. `_load` adds ``builtin``.

    Raises
    ------
    FoundryError
        When a field is missing, of the wrong type or out of range. The message names the field.
    """
    if not isinstance(raw, dict):
        raise FoundryError('a profile must be a JSON object')
    fid = str(raw.get('id') or fid)
    if not _ID.fullmatch(fid) or fid == NONE:
        raise FoundryError(f'"{fid}" is not a usable id (lower-case letters, digits and _, not "none")')
    profile = {'id': fid, 'label': str(raw.get('label') or fid)}
    if raw.get('chip') is not None:
        profile['chip'] = _chip(raw.get('chip'), 'chip')

    ruleset = raw.get('drc_ruleset')
    if ruleset is not None:
        if not isinstance(ruleset, str) or not _ID.fullmatch(ruleset):
            raise FoundryError('drc_ruleset must be a rule set id (a deck file name: lower-case letters, digits and _)')
        profile['drc_ruleset'] = ruleset

    profile['presets'] = _presets(raw.get('presets'))

    rules = raw.get('bump_rules')
    if rules is not None:
        if not isinstance(rules, dict):
            raise FoundryError('bump_rules must be an object')
        profile['bump_rules'] = {key: _num(rules.get(key, 0), f'bump_rules.{key}', positive=False)
                                 for key in _BUMP_RULE_KEYS}
        for key, value in profile['bump_rules'].items():
            if value < 0:
                raise FoundryError(f'bump_rules.{key} must be 0 (not checked) or greater')
    return profile


def _load() -> dict:
    """Return the cache, reading the foundry folders again when a file in them was added, removed or changed.

    The built-in profiles come first, so a file of the same id in the foundry folder replaces one.
    """
    folder = app_paths.foundries_dir()
    shipped = sorted(BUILTIN_DIR.glob('*.json')) if BUILTIN_DIR.is_dir() else []
    files = sorted(folder.glob('*.json')) if folder.is_dir() else []
    # The size too: a file saved again within the clock tick of the file system keeps its modification time.
    key = tuple((str(path), (st := path.stat()).st_mtime_ns, st.st_size) for path in (*shipped, *files))
    if key == _cache['key']:
        return _cache
    found, problems = {}, []
    for path in (*shipped, *files):
        try:
            profile = validate(json.loads(path.read_text(encoding='utf-8-sig')), path.stem)
            profile['builtin'] = path.parent == BUILTIN_DIR
            found[profile['id']] = profile
        except (OSError, ValueError) as exc:
            problems.append(f'{path.name}: {exc}')
    _cache.update(key=key, profiles=found, errors=problems)
    return _cache


def profiles() -> list[dict]:
    """Return every readable profile, sorted by label."""
    return sorted(_load()['profiles'].values(), key=lambda profile: profile['label'].lower())


def errors() -> list[str]:
    """Return the profiles that could not be read, each with the reason."""
    return list(_load()['errors'])


def deck_of(rid: str, fid: str) -> bool:
    """Return whether rule set `rid` is a deck of foundry `fid`: its own id, or the id and a version ("acme3_1")."""
    if rid == fid:
        return True
    if not rid.startswith(fid) or len(rid) <= len(fid):
        return False
    next_char = rid[len(fid)]
    return next_char.isdigit() or next_char == '_'


def base_id(fid: str | None) -> str | None:
    """Return the foundry a design's foundry id belongs to.

    That is the profile of that id, or else the profile whose versioned deck it names ("acme3_1" -> "acme"), or else
    the id itself. When several profiles match, the longest id wins.
    """
    found = _load()['profiles']
    if not fid or fid in found:
        return fid
    bases = [profile_id for profile_id in found if deck_of(fid, profile_id)]
    if not bases:
        return fid
    return max(bases, key=len)


def get(fid: str | None) -> dict | None:
    """Return the profile of foundry `fid`, or of the foundry whose versioned deck it names.

    Returns None for no foundry, or when there is no profile of that id.
    """
    if not fid or fid == NONE:
        return None
    return _load()['profiles'].get(base_id(fid))


def bump_rules(fid: str | None) -> dict:
    """Return the bump rules of foundry `fid` in mm as ``{'min_gap', 'corner_zone'}``. A 0 is not checked."""
    rules = (get(fid) or {}).get('bump_rules') or {}
    return {'min_gap': rules.get('min_gap_um', 0.0) / _UM_PER_MM,
            'corner_zone': rules.get('corner_zone_um', 0.0) / _UM_PER_MM}


def listing() -> dict:
    """Return what the Design tab offers: no foundry first, then each profile, and the files that could not be read."""
    return {'foundries': [{'id': NONE, 'label': 'No foundry'}, *profiles()], 'errors': errors(),
            'folder': str(app_paths.foundries_dir())}


def folder() -> Path:
    """Return the folder the profiles are read from."""
    return app_paths.foundries_dir()
