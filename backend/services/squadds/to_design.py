"""A SQuADDS design (``library.design_of``'s shape) as Design-tab components, added to a document or applied to one.

SQuADDS geometries are Qiskit Metal options, so this works on a document of the ``metal`` tool. What gets placed is
what SQuADDS simulated (squadds/simulations/utils_component_factory.py): a TransmonCross and a CoupledLineTee, both
turned by -90 degrees (rotation 270), the qubit 1.5 mm to the left of the coupler (1 mm for a resonator of at most 2.5 mm),
and a meandered route from the coupler's ``second_end`` to the qubit's ``readout`` claw. The route has 50 um straight
leads, 100 um meander spacing and the database's CPW width, gap and fillet.

The lengths are booked differently. SQuADDS's ``total_length`` is the meander alone (a Metal RouteMeander's own length),
while the Design tab's route length also counts the coupled line tee's secondary trace
(engine_metal._secondary_length). The route therefore gets ``total_length`` plus that trace, which is the same
resonator.

This is pure Python on dicts, with no Metal and no SQuADDS, so the API calls it in its own process.
"""
from __future__ import annotations

import copy
import math
import re
from typing import Any

from backend.services.layout import document as docmod

QUBIT = 'TransmonCross'
COUPLER = 'CoupledLineTee'
CLT_FILLET_UM = 25.0  # CoupledLineTee's default fillet: SQuADDS leaves it as it is
LEAD = '50um'

_DEFAULT_MEANDER_SPACING = '200um'  # Qiskit Metal's RouteMeander default, used when SQuADDS stores none
_DEFAULT_CPW_WIDTH = '10um'
_NOT_LENGTHS = ('connector_type', 'connector_location')  # claw options that are not lengths
_GROUP_SPACING_MM = 1.5  # SQuADDS's qubit-to-coupler spacing (create_claw), and the gap below existing components
_SHORT_GROUP_SPACING_MM = 1.0  # SQuADDS's spacing for a resonator of at most 2.5 mm
_SHORT_RESONATOR_MM = 2.5


class ToDesignError(ValueError):
    """A design that cannot be placed or applied as asked."""


_UNIT_UM = {'nm': 1e-3, 'um': 1.0, 'mm': 1e3, 'm': 1e6}
_LENGTH = re.compile(r'^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*(nm|um|mm|m)?\s*$')


def um(value: Any, what: str = 'length') -> float:
    """A length in um from '220um', '0.22mm' or a bare number (taken as um).

    Raises
    ------
    ToDesignError
        If the value is not a length.
    """
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    match = _LENGTH.match(str(value)) if value is not None else None
    if not match:
        raise ToDesignError(f'{what}: {value!r} is not a length')
    return float(match.group(1)) * _UNIT_UM[match.group(2) or 'um']


def _length(value: Any) -> Any:
    """A length option as Metal takes it, rounded to the nanometer ('211.62914097746085um' -> '211.629um').

    Booleans, None and values that are not lengths come back unchanged.
    """
    if isinstance(value, bool) or value is None:
        return value
    try:
        return f'{um(value):.3f}'.rstrip('0').rstrip('.') + 'um'
    except ToDesignError:
        return value


def _clean(options: dict) -> dict:
    """Component options with None values dropped and every length rounded as Metal takes it."""
    cleaned = {}
    for key, value in (options or {}).items():
        if value is None:
            continue
        if isinstance(value, bool) or key in _NOT_LENGTHS:
            cleaned[key] = value
        else:
            cleaned[key] = _length(value)
    return cleaned


def secondary_um(coupler_options: dict) -> float:
    """The coupled line tee's secondary trace in um, as engine_metal._secondary_length measures it.

    The trace runs along the line for coupling_length and down for down_length, less what the rounded corner between
    them cuts off.
    """
    coupling = um(coupler_options.get('coupling_length', '100um'), 'coupling_length')
    down = um(coupler_options.get('down_length', '100um'), 'down_length')
    fillet = um(coupler_options.get('fillet', f'{CLT_FILLET_UM}um'), 'fillet')
    return max(coupling + down - (2.0 - math.pi / 2.0) * min(fillet, coupling, down), 0.0)


def route_length_mm(design: dict) -> float:
    """The Design tab's total length of the resonator in mm: SQuADDS's meander plus the coupler's secondary trace.

    Raises
    ------
    ToDesignError
        If the design has no resonator length.
    """
    resonator = design.get('resonator') or {}
    if resonator.get('total_length') is None:
        raise ToDesignError('The design has no resonator length')
    secondary = secondary_um((design.get('coupler') or {}).get('options') or {})
    return (um(resonator['total_length'], 'total_length') + secondary) / 1000.0


def _new_id(taken: set[str], prefix: str) -> str:
    """The first free ``<prefix><n>`` instance id, which is then marked as taken."""
    n = 1
    while f'{prefix}{n}' in taken or f'{prefix}{n}' in docmod.RESERVED:
        n += 1
    taken.add(f'{prefix}{n}')
    return f'{prefix}{n}'


def _new_conn_id(doc: dict) -> str:
    """The first free ``c<n>`` connection id, counting from the number of connections."""
    taken = {c.get('id') for c in doc.get('connections') or []}
    n = len(doc.get('connections') or []) + 1
    while f'c{n}' in taken:
        n += 1
    return f'c{n}'


def _origin(doc: dict) -> tuple[float, float]:
    """Where a new group goes (mm): the middle of an empty chip, otherwise 1.5 mm below the lowest component."""
    ys = [float(i['y']) for i in doc.get('instances') or [] if isinstance(i.get('y'), (int, float))]
    if ys:
        return (0.0, round(min(ys) - _GROUP_SPACING_MM, 6))
    return (0.0, 0.0)


def _qubit_params(design: dict) -> dict:
    """TransmonCross options: the cross sizes and the claw as its 'readout' pad."""
    qubit = design.get('qubit') or {}
    claw = qubit.get('claw') or design.get('claw') or {}
    params = _clean({k: qubit[k] for k in ('cross_width', 'cross_length', 'cross_gap') if k in qubit})
    pad = _clean(claw)
    # SQuADDS's device options set the claw's CPW to 0 x 0 because the resonator starts at the claw, but Metal cannot
    # make a pin 0 wide. The claw's pin gets the width of the CPW that meets it.
    try:
        zero_width = um(pad.get('claw_cpw_width', _DEFAULT_CPW_WIDTH)) <= 0
    except ToDesignError:
        zero_width = False
    if zero_width:
        pad['claw_cpw_width'] = _length((design.get('resonator') or {}).get('trace_width') or _DEFAULT_CPW_WIDTH)
    params['connection_pads'] = {'readout': pad}
    return params


def _route_params(design: dict) -> dict:
    """The meandered route's options for the resonator."""
    resonator = design.get('resonator') or {}
    lead = _length(resonator.get('lead') or LEAD)
    params = {'style': 'meander', 'meander_mode': 'length', 'total_length': f'{route_length_mm(design):.6g}mm',
              'meander_spacing': _length(resonator.get('meander_spacing') or _DEFAULT_MEANDER_SPACING),
              'start_lead': lead, 'end_lead': lead}
    for key in ('fillet', 'trace_width', 'trace_gap'):
        if resonator.get(key):
            params[key] = _length(resonator[key])
    return params


def _notes(design: dict, system: str | None) -> list[str]:
    """What the user should know after placing or applying the design."""
    notes = []
    if design.get('Lj_nH'):
        notes.append(f"The junction this design needs: L_j = {design['Lj_nH']:.3f} nH. Metal's TransmonCross has no "
                     "option for it: set it on the junction in the Simulate tab.")
    if design.get('resonator') and design.get('coupler'):
        secondary = secondary_um(design['coupler'].get('options') or {})
        notes.append(f"The route's total length, {route_length_mm(design):.4f} mm, is SQuADDS's "
                     f"{design['resonator']['total_length']} "
                     f"meander plus the coupled line tee's {secondary:.1f} um secondary trace (the Design tab counts "
                     "both).")
    if system == 'cavity' or (design.get('resonator') and not design.get('qubit')):
        notes.append('The resonator was simulated ending on a claw: the TransmonCross placed with it carries that '
                     "claw, its cross is Metal's default - set the qubit's own sizes.")
    return notes


def add(doc: dict, design: dict, system: str | None = None, origin: tuple[float, float] | None = None,
        chip: str | None = None) -> dict:
    """Add the design's components, and the route between them, to a Design-tab document.

    Parameters
    ----------
    doc : dict
        A Design-tab document of the ``metal`` tool. It is not modified.
    design : dict
        A design in ``library.design_of``'s shape.
    system : str, optional
        The SQuADDS system the design came from, for the notes.
    origin : tuple of float, optional
        Where the group goes (mm). Below the existing components by default.
    chip : str, optional
        The chip of a multi-chip document to place the components on.

    Returns
    -------
    dict
        ``doc`` (the new document), ``added`` (instance ids), ``connection`` (the route's id or None) and ``notes``.

    Raises
    ------
    ToDesignError
        For a document that is not a Metal one, or a design with nothing to place.
    """
    if not isinstance(doc, dict):
        raise ToDesignError('The design must be an object')
    if (doc.get('tool') or 'gdsfactory') != 'metal':
        raise ToDesignError('SQuADDS designs are Qiskit Metal components: switch the Design tab to Qiskit Metal '
                            '(or start a new Qiskit Metal design) to place them.')
    if not isinstance(design, dict) or not (design.get('qubit') or design.get('coupler')):
        raise ToDesignError('Nothing to place: the design has neither a qubit nor a resonator')
    result = copy.deepcopy(doc)
    result.setdefault('instances', [])
    result.setdefault('connections', [])
    taken = {i.get('id') for i in result['instances']}
    ox, oy = origin if origin is not None else _origin(result)
    extra = {'chip': chip} if chip and result.get('stack') else {}
    added, conn_id = [], None
    has_resonator = bool(design.get('coupler') and design.get('resonator'))
    if not has_resonator or route_length_mm(design) > _SHORT_RESONATOR_MM:
        gap = _GROUP_SPACING_MM
    else:
        gap = _SHORT_GROUP_SPACING_MM

    qubit_id = _new_id(taken, 'Q')
    qubit_x = ox - gap / 2 if has_resonator else ox
    result['instances'].append({'id': qubit_id, 'component': QUBIT, 'params': _qubit_params(design),
                                'x': round(qubit_x, 6), 'y': oy, 'rotation': 270, 'mirror': False, **extra})
    added.append(qubit_id)
    if has_resonator:
        coupler_id = _new_id(taken, 'CLT')
        result['instances'].append({'id': coupler_id, 'component': COUPLER,
                                    'params': _clean(design['coupler'].get('options') or {}),
                                    'x': round(ox + gap / 2, 6), 'y': oy, 'rotation': 270, 'mirror': False, **extra})
        added.append(coupler_id)
        conn_id = _new_conn_id(result)
        result['connections'].append({'id': conn_id, 'a': {'instance': coupler_id, 'port': 'second_end'},
                                      'b': {'instance': qubit_id, 'port': 'readout'}, 'kind': 'route',
                                      'params': _route_params(design)})
    docmod.normalize(result)  # what the engine will accept (raises LayoutDocError otherwise)
    return {'doc': result, 'added': added, 'connection': conn_id, 'notes': _notes(design, system)}


def _apply_to_qubit(params: dict, design: dict) -> list[str]:
    """Set the design's cross and claw on a TransmonCross's params; returns what changed.

    The claw goes into the 'readout' pad, or the first pad when there is no 'readout'. That pad keeps its name and its
    connector location, so the pins stay where they are.
    """
    if not design.get('qubit') and not design.get('claw'):
        raise ToDesignError('This design has no qubit to apply to a TransmonCross')
    new = _qubit_params(design)
    pads = copy.deepcopy(params.get('connection_pads') or {})
    if 'readout' in pads or not pads:
        name = 'readout'
    else:
        name = next(iter(pads))
    claw = new['connection_pads']['readout']
    if pads.get(name, {}).get('connector_location') is not None:
        claw['connector_location'] = pads[name]['connector_location']
    pads[name] = {**pads.get(name, {}), **claw}
    params.update({k: v for k, v in new.items() if k != 'connection_pads'})
    params['connection_pads'] = pads
    return [k for k in new if k != 'connection_pads'] + [f'connection_pads.{name}']


def _apply_to_coupler(params: dict, design: dict, doc: dict, target: str) -> list[str]:
    """Set the design's coupler on a CoupledLineTee's params and its resonator length on the meander leaving it.

    Returns what changed. The meandered route from the coupler's ``second_end`` is updated in ``doc``.
    """
    if not design.get('coupler'):
        raise ToDesignError('This design has no resonator coupler to apply to a CoupledLineTee')
    options = _clean(design['coupler'].get('options') or {})
    params.update(options)
    changed = list(options)
    if not design.get('resonator'):
        return changed
    for connection in doc.get('connections') or []:
        ends = [(connection['a']['instance'], connection['a']['port']),
                (connection['b']['instance'], connection['b']['port'])]
        is_meander = (connection.get('params') or {}).get('style') == 'meander'
        if connection.get('kind') == 'route' and (target, 'second_end') in ends and is_meander:
            connection['params'] = {**connection['params'], 'total_length': f'{route_length_mm(design):.6g}mm',
                                    'meander_mode': 'length'}
            changed.append(f'{connection["id"]}.total_length')
    return changed


def apply(doc: dict, design: dict, target: str) -> dict:
    """Set the design's sizes on one instance of a Design-tab document.

    A TransmonCross gets the cross and its claw. A CoupledLineTee gets the coupler and, when a meandered route leaves
    its ``second_end``, the resonator's length.

    Returns
    -------
    dict
        ``doc`` (the new document), ``changed`` (what was set) and ``notes``.

    Raises
    ------
    ToDesignError
        For a missing target, a target of another component, or a design without the part to apply.
    """
    result = copy.deepcopy(doc)
    instance = next((i for i in result.get('instances') or [] if i.get('id') == target), None)
    if instance is None:
        raise ToDesignError(f'There is no component {target!r} in the design')
    params = dict(instance.get('params') or {})
    if instance.get('component') == QUBIT:
        changed = _apply_to_qubit(params, design)
    elif instance.get('component') == COUPLER:
        changed = _apply_to_coupler(params, design, result, target)
    else:
        raise ToDesignError(f'{target} is a {instance.get("component")}: SQuADDS sizes a {QUBIT} (the qubit) or a '
                            f'{COUPLER} (the resonator\'s coupler)')
    instance['params'] = params
    docmod.normalize(result)
    return {'doc': result, 'changed': changed, 'notes': _notes(design, None)}
