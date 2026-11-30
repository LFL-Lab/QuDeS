"""A group of netlist parts as one scqubits ``Circuit``: the branch description it reads, and the options set on it."""
from __future__ import annotations

import json
import re
from typing import Any

import numpy as np

from backend.services.schematic import common
from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import catalog, runtime, values
from backend.services.schematic.scq.sheet import Island

# scqubits branch code of each part type and its energies in the order the branch description lists them. 'jjn'
# (JJ3 .. JJ6) is built from its order, see branch_of.
BRANCH = {'capacitor': ('C', ('ec',)), 'inductor': ('L', ('el',)), 'jj': ('JJ', ('ej', 'ecj')),
          'jj2': ('JJ2', ('ej', 'ej2', 'ecj')), 'jjs': ('JJs', ('ej', 'ecj'))}
# scqubits symbol of each part parameter, such as EC_C1, EL_L1, EJ_J1, ECJ_J1, EJ1_J2 and EJ2_J2 (second harmonic),
# EML_M1.
SYMBOL = {('capacitor', 'ec'): 'EC', ('inductor', 'el'): 'EL', ('jj', 'ej'): 'EJ', ('jj', 'ecj'): 'ECJ',
          ('jj2', 'ej'): 'EJ1', ('jj2', 'ej2'): 'EJ2', ('jj2', 'ecj'): 'ECJ', ('jjn', 'ecj'): 'ECJ',
          ('jjs', 'ej'): 'EJ', ('jjs', 'ecj'): 'ECJ', ('ml', 'eml'): 'EML'}
SETTING_DEFAULTS = {p['key']: p['default'] for p in catalog.COMPONENTS['circuit']['params']}

_SUFFIX = '_operator'


def symbol(part: dict, key: str) -> str:
    """Return the scqubits symbol of energy `key` of a part, e.g. ``'EJ_J1'``."""
    if part['type'] == 'jjn':
        if key == 'ej':
            return f"EJ1_{part['id']}"
        if key.startswith('ej'):
            return f"EJ{key[2:]}_{part['id']}"
        return f"{SYMBOL[('jjn', 'ecj')]}_{part['id']}"
    return f"{SYMBOL[(part['type'], key)]}_{part['id']}"


def branch_of(part: dict) -> tuple[str, tuple[str, ...]]:
    """Return the scqubits branch code of a part and its energies in the order the branch description lists them."""
    if part['type'] == 'jjn':
        order = values.read(spec_of('jjn', 'order'), part['params'].get('order', '3'), part['id'])
        return f'JJ{order}', ('ej', *[f'ej{k}' for k in range(2, order + 1)], 'ecj')
    return BRANCH[part['type']]


def spec_of(type_: str, key: str) -> dict:
    """Return the catalog entry of parameter `key` of component type `type_`."""
    return next(p for p in catalog.COMPONENTS[type_]['params'] if p['key'] == key)


def part_value(part: dict, key: str) -> tuple[str, float]:
    """Return a part's energy `key` as text for the branch description and as a value in GHz.

    Only the second-harmonic energy ``ej2`` may be negative.
    """
    spec = spec_of(part['type'], key)
    raw = part['params'].get(key, spec['default'])
    return values.energy_text(spec, raw, part['id'], allow_negative=(key == 'ej2'))


def description(island: Island, nets: dict) -> tuple[str, list[dict]]:
    """Return the YAML branch description of an island and its branches in order.

    Parameters
    ----------
    island : Island
        The connected group of netlist parts.
    nets : dict
        (component, terminal) -> node key, from ``common.net_map``.

    Returns
    -------
    yaml : str
        The description scqubits' ``Circuit`` reads.
    branches : list of dict
        ``{'part': id, 'index': branch index}`` per part.
    """
    ground = nets[common.GND]
    lines = ['branches:']

    def node(part: dict, term: str) -> int:
        key = nets[(part['id'], term)]
        if key == ground:
            return 0
        return island.nodes[key]

    index: dict[str, int] = {}
    for part in island.parts:
        code, keys = branch_of(part)
        entries = []
        for key in keys:
            energy_text, _ = part_value(part, key)
            entries.append(f'{symbol(part, key)}={energy_text}')
        index[part['id']] = len(index)
        lines.append(f"- [{code}, {node(part, '1')}, {node(part, '2')}, {', '.join(entries)}]")
    for mutual in island.mutuals:
        energy_text, _ = part_value(mutual, 'eml')
        first, second = index[mutual['params']['l1']], index[mutual['params']['l2']]
        lines.append(f"- [ML, {first}, {second}, {symbol(mutual, 'eml')}={energy_text}]")
    branches = [{'part': part['id'], 'index': index[part['id']]} for part in island.parts]
    return '\n'.join(lines) + '\n', branches


def _settings(island: Island) -> dict[str, str]:
    """The island's circuit settings, defaults filled in."""
    own = island.settings['params'] if island.settings else {}
    return {**SETTING_DEFAULTS, **own}


def _matrix(raw: str, size: int, owner: str):
    """The variable transformation typed as JSON, as a `size` x `size` float array."""
    data = values.json_list(raw, 'Variable transformation', owner)
    try:
        matrix = np.array(data, dtype=float)
    except (TypeError, ValueError):
        raise SchematicError(f'{owner}: the variable transformation should be a matrix of numbers', owner) from None
    if matrix.shape != (size, size):
        raise SchematicError(f'{owner}: the variable transformation should be {size} x {size} '
                             f'(one row per node variable), not {list(matrix.shape)}', owner)
    return matrix


def build(island: Island, nets: dict, diag: str, noise: bool):
    """Build the configured scqubits Circuit of an island.

    Parameters
    ----------
    island : Island
        The connected group of netlist parts, with its optional settings part.
    nets : dict
        (component, terminal) -> node key.
    diag : str
        The diagonalization setting.
    noise : bool
        Let scqubits generate the noise methods of the circuit.

    Returns
    -------
    circuit, options
        The Circuit, and its options as plain data: ``yaml``, ``branches`` and ``settings``.

    Raises
    ------
    SchematicError
        If scqubits cannot quantize the circuit or rejects an option; it names the island's first part.
    """
    lib = runtime.scq()
    cfg = _settings(island)
    owner = island.name
    first = island.parts[0]['id']
    tdim = values.read(spec_of('circuit', 'truncated_dim'), cfg['truncated_dim'], owner)
    yaml, branches = description(island, nets)
    dynamic = cfg['dynamic_flux'] == 'yes'
    extra = catalog.diag_options(diag)
    try:
        circuit = lib.Circuit(yaml, from_file=False, ext_basis=cfg['ext_basis'],
                              basis_completion=cfg['basis_completion'], use_dynamic_flux_grouping=dynamic,
                              truncated_dim=tdim, generate_noise_methods=noise, **extra)
    except Exception as exc:  # scqubits' parser and graph code raise plain exceptions
        raise SchematicError(f'{owner}: scqubits could not quantize this circuit: {exc}', first) from None
    object.__setattr__(circuit, '_id_str', owner)

    kwargs = _configure_options(circuit, cfg, island, branches, dynamic, owner, first)
    if kwargs:
        try:
            circuit.configure(generate_noise_methods=noise, **kwargs)
        except Exception as exc:
            raise SchematicError(f'{owner}: scqubits rejected the circuit options ({exc}); check the hierarchy, '
                                 'transformation and closure branches', first) from None

    _apply_cutoffs(circuit, cfg, owner, first)
    _apply_values(circuit, cfg, owner, first)
    runtime.check_dim(int(circuit.hilbertdim()), f'{owner}')
    return circuit, {'yaml': yaml, 'branches': branches, 'settings': cfg}


def _configure_options(circuit, cfg: dict, island: Island, branches: list[dict], dynamic: bool, owner: str,
                       first: str) -> dict[str, Any]:
    """The keyword arguments of ``Circuit.configure`` from the settings: closure, transformation, hierarchy."""
    kwargs: dict[str, Any] = {}
    if cfg['closure'].strip():
        if dynamic:
            raise SchematicError(f'{owner}: closure branches cannot be chosen with dynamic flux grouping', first)
        wanted = [s.strip() for s in re.split(r'[,;\s]+', cfg['closure']) if s.strip()]
        positions = {b['part']: b['index'] for b in branches}
        missing = [w for w in wanted if w not in positions]
        if missing:
            raise SchematicError(f"{owner}: closure branch {missing[0]} is not a part of this circuit", first)
        flux_count = len(circuit.external_fluxes)
        if len(wanted) != flux_count:
            raise SchematicError(f'{owner}: this circuit has {flux_count} external flux(es); name one closure '
                                 f'branch for each, not {len(wanted)}', first)
        kwargs['closure_branches'] = [circuit.branches[positions[w]] for w in wanted]  # pylint: disable=no-member
    if cfg['transformation'].strip():
        kwargs['transformation_matrix'] = _matrix(cfg['transformation'], len(island.nodes), owner)
    if cfg['hierarchy'].strip():
        hierarchy = values.json_list(cfg['hierarchy'], 'System hierarchy', owner)
        if not isinstance(hierarchy, list) or not hierarchy:
            raise SchematicError(f'{owner}: the system hierarchy should be a list of lists such as [[1],[2,3]]', first)
        kwargs['system_hierarchy'] = hierarchy
        if cfg['subsystem_dims'].strip():
            kwargs['subsystem_trunc_dims'] = values.json_list(cfg['subsystem_dims'], 'Subsystem truncated dims', owner)
        else:
            from scqubits.core.circuit_utils import truncation_template  # pylint: disable=import-outside-toplevel
            kwargs['subsystem_trunc_dims'] = truncation_template(hierarchy)
    return kwargs


def _apply_cutoffs(circuit, cfg: dict, owner: str, first: str) -> None:
    """Set the typed cutoffs and discretized φ ranges on the circuit."""
    for name, raw in values.assignments(cfg['cutoffs'], 'Cutoffs', owner).items():
        if name not in circuit.cutoff_names:
            known = ', '.join(circuit.cutoff_names) or 'none'
            raise SchematicError(f"{owner}: {name} is not a cutoff of this circuit (they are {known})", first)
        value = values.number(raw, f'{owner} {name}', first)
        if value != int(value) or value < 1:
            raise SchematicError(f'{owner}: {name} must be a whole number of at least 1', first)
        setattr(circuit, name, int(value))
    number = values._NUMBER  # pylint: disable=protected-access
    range_pattern = r'\s*(' + number + r')\s*:\s*(' + number + r')\s*'
    ranges = values.assignments(cfg['phi_range'], 'Discretized φ ranges', owner, re.compile(r'^\d+$'))
    for var, raw in ranges.items():
        match = re.fullmatch(range_pattern, raw)
        if not var.isdigit() or not match:
            raise SchematicError(f'{owner}: write a φ range as 2=-18.8:18.8 (variable number, minimum:maximum)', first)
        if circuit.ext_basis != 'discretized':
            raise SchematicError(f'{owner}: φ ranges only apply to the discretized basis', first)
        low, high = float(match.group(1)), float(match.group(2))
        if int(var) not in circuit.var_categories['extended'] or high <= low:
            raise SchematicError(f'{owner}: variable {var} is not an extended variable of this circuit, '
                                 'or its range is empty', first)
        circuit.set_discretized_phi_range((int(var),), (low, high))


def _apply_values(circuit, cfg: dict, owner: str, first: str) -> None:
    """Set the typed external fluxes and offset charges on the circuit."""
    known = {s.name for s in [*circuit.external_fluxes, *circuit.offset_charges, *circuit.free_charges]}
    for name, raw in values.assignments(cfg['values'], 'Flux and offset charges', owner).items():
        if name not in known:
            listed = ', '.join(sorted(known)) or 'it has none'
            raise SchematicError(f"{owner}: {name} is not an external flux or offset charge of this circuit "
                                 f"({listed})", first)
        setattr(circuit, name, values.number(raw, f'{owner} {name}', first))


def exogenous(circuit) -> dict[str, list[str]]:
    """Return the names of the external fluxes, offset charges and free charges of the circuit."""
    return {'flux': [s.name for s in circuit.external_fluxes], 'offset': [s.name for s in circuit.offset_charges],
            'free': [s.name for s in circuit.free_charges]}


def operator_names(circuit) -> list[str]:
    """Return the circuit's operators by name without the ``_operator`` suffix.

    These are the charge, flux, cos and sin and ladder operators; the identity is left out.
    """
    names = [n[:-len(_SUFFIX)] for n in (circuit.operators_by_name or {}) if n.endswith(_SUFFIX)]
    return [n for n in names if n != 'I']


def _json_default(o: Any) -> Any:
    """JSON fallback: complex and NumPy scalars as numbers, everything else as text."""
    if isinstance(o, (complex, np.generic)):
        return runtime.num(o)
    return str(o)


def json_safe(x: Any) -> Any:
    """Return `x` as plain JSON data, by a round trip through ``json``."""
    return json.loads(json.dumps(x, default=_json_default))
