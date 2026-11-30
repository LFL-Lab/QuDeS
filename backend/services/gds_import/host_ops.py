"""What the GDS import asks of an engine host process.

engine_host.py serves ``import_match`` from here. Geometry arrives packed as plain lists (see regionio), and the
matchers are kept per tool and tolerance for the life of the host, so a component built for one piece of a file is not
built again for the next.
"""
from __future__ import annotations

from backend.services.gds_import import regionio
from backend.services.gds_import.match import Matcher
from backend.services.gds_import.roles import normalize

_matchers: dict[tuple, Matcher] = {}


def import_match(engine, tool: str, roles: dict, hint: str | None = None, tol_um: float = 0.02,
                 accept_ratio: float | None = None, max_evals: int = 250, deadline_s: float = 15.0,
                 unit_um: float = regionio.DEFAULT_UNIT_UM) -> dict | None:
    """The library component of `engine` that best reproduces `roles`, or None.

    Parameters
    ----------
    engine
        The layout engine of the host; it needs ``library()`` and ``build(doc)``.
    tool : str
        The tool name ('metal', 'gdswell' or 'gdsfactory').
    roles : dict
        The target's roles, packed as in regionio.
    hint : str, optional
        A cell name that may name the component.
    tol_um : float
        Widest XOR piece, in micrometers, that still makes a fit exact.
    accept_ratio : float, optional
        XOR over union area at which an approximate fit is accepted.
    max_evals : int
        Build budget of each fit.
    deadline_s : float
        Time budget of each fit, in seconds.
    unit_um : float
        The grid unit of `roles` in micrometers (1 nm, or the file's database unit when that is finer).

    Returns
    -------
    dict or None
        The match as Matcher.match returns it.
    """
    key = (tool, tol_um, unit_um)
    with regionio.using_unit(unit_um):
        matcher = _matchers.get(key)
        if matcher is None:
            matcher = _matchers[key] = Matcher(engine, tool, tol_um=tol_um)
        matcher.deadline_s = deadline_s
        return matcher.match(normalize(regionio.unpack_roles(roles)), hint, accept_ratio, max_evals)


def reset() -> None:
    """Forget every kept matcher, and with them the components they built."""
    _matchers.clear()
