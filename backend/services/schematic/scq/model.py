"""The scqubits objects of a document.

A model holds the subsystems (blocks and circuits), their couplings combined in a ``HilbertSpace``, and the parameters
that can be changed (swept) on them. It is built per request; nothing is cached between requests.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import blocks, catalog, circuits, runtime, sheet, values


@dataclass
class Sub:
    """One subsystem of the model.

    Attributes
    ----------
    id : str
        The block's id, or the circuit's (island's) name.
    kind : str
        ``'block'`` or ``'circuit'``.
    type : str
        The block type, or ``'circuit'``.
    obj : Any
        The scqubits object.
    dim : int
        The truncated dimension: the levels it contributes to a composite system.
    parts : list of str
        The sheet parts it is made of.
    params : dict
        A block's parameter values.
    info : dict
        ``cls`` and ``wave``, and for a circuit its options (see ``circuits.build``).
    operators : list of dict
        The operators that a coupling can use, ``{'name', 'label'}``.
    """

    id: str
    kind: str
    type: str
    obj: Any
    dim: int
    parts: list[str]
    params: dict = field(default_factory=dict)
    info: dict = field(default_factory=dict)
    operators: list[dict] = field(default_factory=list)


@dataclass
class Param:
    """A parameter of the model that can be changed or swept.

    Attributes
    ----------
    id, label, unit : str
        Its id (``'<owner>.<key>'``), the label the page shows and its unit.
    owner : str
        The subsystem or coupling it belongs to.
    base : float
        Its value as built.
    apply : callable
        Sets a new value on the scqubits objects.
    touches : list
        The scqubits objects whose spectrum changes with it; empty for a coupling strength.
    attr : str, optional
        The attribute of ``touches[0]`` by which scqubits' own sweep methods address it.
    """

    id: str
    label: str
    unit: str
    owner: str
    base: float
    apply: Callable[[float], None]
    touches: list
    attr: str | None = None


@dataclass
class Link:
    """A coupling between two subsystems.

    Attributes
    ----------
    id : str
        The coupling component's id.
    a, b : int
        Indices of the two subsystems in ``Model.subs``.
    term : Any
        The scqubits interaction term. None for a coupling that is not complete yet, which happens only when the sheet
        is described, never when it is analyzed.
    mode : str
        ``'product'`` or ``'expression'``.
    text : str
        The term as the page shows it.
    """

    id: str
    a: int
    b: int
    term: Any
    mode: str
    text: str


@dataclass
class Model:
    """The scqubits objects of a document: subsystems, couplings, the HilbertSpace and the parameters."""

    doc: dict
    subs: list[Sub]
    links: list[Link]
    hs: Any
    params: dict[str, Param]
    index: dict[str, int]
    warnings: list[dict] = field(default_factory=list)

    def sub(self, name: str) -> Sub:
        """Return the subsystem called `name`; raises SchematicError if there is none."""
        if name not in self.index:
            raise SchematicError(f'There is no subsystem called {name}')
        return self.subs[self.index[name]]

    def param(self, pid: str) -> Param:
        """Return the parameter with id `pid`; raises SchematicError if there is none."""
        if pid not in self.params:
            raise SchematicError(f'{pid} is not a parameter of this schematic; choose one from the list')
        return self.params[pid]

    def apply(self, values_by_id: dict[str, float]) -> None:
        """Set parameters by id."""
        for pid, value in values_by_id.items():
            self.param(pid).apply(float(value))

    @property
    def dim(self) -> int:
        """The dimension of the composite Hilbert space: the product of the subsystems' dimensions."""
        total = 1
        for sub in self.subs:
            total *= sub.dim
        return total


def _term(coupling: dict, subs: list[Sub], pair: tuple[int, int]):
    """The interaction term of a coupling between subsystems `pair` (indices into `subs`), and its text.

    The ``'product'`` form gives an InteractionTerm ``g A B``; the ``'expression'`` form gives an InteractionTermStr.
    """
    from scqubits.core.hilbert_space import InteractionTerm, InteractionTermStr  # pylint: disable=import-outside-toplevel

    cid = coupling['id']
    params = coupling['params']
    spec = {p['key']: p for p in catalog.COMPONENTS['coupling']['params']}
    g = values.read(spec['g'], params.get('g', spec['g']['default']), cid)
    add_hc = params.get('add_hc', 'no') == 'yes'
    mode = params.get('mode', 'product')
    ops = []
    for side, key in enumerate(('op1', 'op2')):
        sub = subs[pair[side]]
        ops.append((sub, params.get(key, '').strip()))
    if mode == 'product':
        callables = []
        for sub, name in ops:
            if not name:
                raise SchematicError(f'{cid}: choose the operator on {sub.id}', cid)
            callables.append(_operator(sub, name, cid))
        term = InteractionTerm(g, [(pair[0], callables[0]), (pair[1], callables[1])], add_hc=add_hc)
        return term, f'{g:g} {ops[0][1]}({subs[pair[0]].id}) {ops[1][1]}({subs[pair[1]].id})'
    if mode != 'expression':
        raise SchematicError(f"{cid}: the form is 'g · A · B' or 'Expression'", cid)

    operator_list = []
    names = {'g'}
    for side, key in enumerate(('ops1', 'ops2')):
        sub = subs[pair[side]]
        aliases = values.assignments(params.get(key, ''), f'{cid} names for {sub.id}', cid)
        for alias, operator_name in aliases.items():
            if alias in names:
                raise SchematicError(f'{cid}: the name {alias} is used twice (g is the coupling strength)', cid)
            names.add(alias)
            operator_list.append((pair[side], alias, _operator(sub, operator_name, cid)))
    expr = params.get('expr', '').strip()
    if not expr:
        raise SchematicError(f'{cid}: the expression is empty', cid)
    values.check_expression(expr, names, cid)
    sides_named = {entry[0] for entry in operator_list}
    if len(operator_list) < 2 or sides_named != set(pair):
        raise SchematicError(f'{cid}: name at least one operator on each of the two subsystems', cid)
    return InteractionTermStr(expr, operator_list, const={'g': g}, add_hc=add_hc), f'{expr} (g = {g:g})'


def _operator(sub: Sub, name: str, owner: str) -> Callable:
    """The callable of operator `name` of a subsystem, in the form HilbertSpace wants."""
    known = [o['name'] for o in sub.operators]
    if name not in known:
        raise SchematicError(
            f"{owner}: {name or 'an operator'} is not an operator of {sub.id} (choose from {', '.join(known)})", owner)
    if sub.kind == 'block':
        return blocks.operator_fn(sub.obj, name)
    circuit = sub.obj
    return blocks.eigenbasis_callable(lambda: circuit.get_operator_by_name(name))


def _registry(subs: list[Sub], links: list[Link], layout: sheet.Layout) -> dict[str, Param]:
    """Every parameter of the model by id: block parameters, circuit energies, fluxes and charges, coupling strengths."""
    registry: dict[str, Param] = {}
    for sub in subs:
        if sub.kind == 'block':
            _register_block(registry, sub)
        else:
            _register_circuit(registry, sub, layout)
    for link in links:
        term = link.term
        if term is None:
            continue
        pid = f'{link.id}.g'
        label = f'{link.id} coupling g'
        if hasattr(term, 'g_strength'):
            registry[pid] = Param(pid, label, 'GHz', link.id, float(term.g_strength.real),
                                  _setter(term, 'g_strength'), [])
        else:
            registry[pid] = Param(pid, label, 'GHz', link.id, float(term.const['g']), _const_setter(term), [])
    return registry


def _register_block(registry: dict[str, Param], sub: Sub) -> None:
    """Add the sweepable parameters of a block; a blank optional one starts at 1."""
    spec = catalog.SUBSYSTEMS[sub.type]
    for param in spec['params']:
        key = param['key']
        if key not in spec['sweepable']:
            continue
        value = sub.params[key]
        base = float(value if value is not None else 1.0)
        registry[f'{sub.id}.{key}'] = Param(f'{sub.id}.{key}', f"{sub.id} {param['label']}", param['unit'], sub.id,
                                            base, _setter(sub.obj, key), [sub.obj], key)


def _register_circuit(registry: dict[str, Param], sub: Sub, layout: sheet.Layout) -> None:
    """Add a circuit's branch energies, external fluxes and offset charges."""
    circuit = sub.obj
    island = next(i for i in layout.islands if i.name == sub.id)
    for part in island.parts + island.mutuals:
        for key in _keys(part):
            symbol = circuits.symbol(part, key)
            if not hasattr(circuit, symbol):
                continue
            spec = circuits.spec_of(part['type'], key)
            pid = f"{part['id']}.{key}"
            registry[pid] = Param(pid, f"{part['id']} {spec['label']}", 'GHz', sub.id, float(getattr(circuit, symbol)),
                                  _setter(circuit, symbol), [circuit], symbol)
    names = circuits.exogenous(circuit)
    for kind, unit, what in (('flux', 'Φ0', 'external flux'), ('offset', '2e', 'offset charge')):
        for name in names[kind]:
            pid = f'{sub.id}.{name}'
            registry[pid] = Param(pid, f'{sub.id} {what} {name}', unit, sub.id, float(getattr(circuit, name)),
                                  _setter(circuit, name), [circuit], name)


def _keys(part: dict) -> tuple[str, ...]:
    """The energies of a part that are parameters of the circuit (a junction of n harmonics has n of them)."""
    if part['type'] == 'ml':
        return ('eml',)
    return circuits.branch_of(part)[1]


def _setter(obj, name: str) -> Callable[[float], None]:
    """A function that sets attribute `name` of `obj`."""
    return lambda v: setattr(obj, name, v)


def _const_setter(term) -> Callable[[float], None]:
    """A function that sets the constant ``g`` of an InteractionTermStr."""
    def apply(v):
        term.const['g'] = v
    return apply


def build(doc: dict, *, noise: bool = False, lenient: bool = False) -> Model:
    """Build the Model of a normalized document.

    The caller holds ``runtime.locked()``.

    Parameters
    ----------
    doc : dict
        The normalized document.
    noise : bool
        Let scqubits generate the noise methods of circuits.
    lenient : bool
        Leave out a coupling whose operators or expression are not complete, and report it in ``warnings``. Used when
        describing the sheet for the page, which has to offer the operators of a new coupling. An analysis never
        builds leniently.

    Raises
    ------
    SchematicError
        If a subsystem, coupling or the composite space cannot be built.
    """
    lib = runtime.scq()
    layout = sheet.analyze(doc)
    diag = doc.get('settings', {}).get('diag', 'default')
    subs: list[Sub] = []
    comps = {c['id']: c for c in doc['components']}
    for kind, name in layout.order:
        if kind == 'block':
            subs.append(_block_sub(comps[name], name, diag))
        else:
            subs.append(_circuit_sub(layout, name, diag, noise))
    index = {sub.id: i for i, sub in enumerate(subs)}
    where = {}
    for i, sub in enumerate(subs):
        if sub.kind == 'block':
            where[('block', sub.id)] = i
    for i, sub in enumerate(subs):
        if sub.kind == 'circuit':
            where[('island', sub.id)] = i

    links: list[Link] = []
    warnings: list[dict] = []
    for coupling in layout.couplings:
        side_a, side_b = sheet.sides(layout, coupling)
        try:
            term, text = _term(coupling, subs, (where[side_a], where[side_b]))
        except SchematicError as exc:
            if not lenient:
                raise
            warnings.append({'component': coupling['id'], 'message': str(exc)})
            term, text = None, f'not complete: {exc}'
        links.append(Link(coupling['id'], where[side_a], where[side_b], term,
                          coupling['params'].get('mode', 'product'), text))

    hilbert_space = None
    if len(subs) > 1:
        runtime.check_dim(Model(doc, subs, links, None, {}, index).dim, 'The composite Hilbert space')
        extra = catalog.diag_options(diag)
        interactions = [link.term for link in links if link.term is not None] or None
        try:
            hilbert_space = lib.HilbertSpace([sub.obj for sub in subs], interaction_list=interactions, **extra)
        except Exception as exc:
            raise SchematicError(f'scqubits could not combine the subsystems: {exc}') from None
    registry = _registry(subs, links, layout)
    return Model(doc, subs, links, hilbert_space, registry, index, warnings)


def _block_sub(comp: dict, name: str, diag: str) -> Sub:
    """The subsystem of a predefined block."""
    obj, vals = blocks.make_block(comp, diag)
    runtime.check_dim(int(obj.hilbertdim()), name)
    spec = catalog.SUBSYSTEMS[comp['type']]
    dim = int(getattr(obj, 'truncated_dim', None) or obj.hilbertdim())
    return Sub(name, 'block', comp['type'], obj, dim, [name], vals, {'cls': spec['cls'], 'wave': spec['wave']},
               spec['operators'])


def _circuit_sub(layout: sheet.Layout, name: str, diag: str, noise: bool) -> Sub:
    """The subsystem of an island of netlist parts."""
    island = next(i for i in layout.islands if i.name == name)
    circuit, info = circuits.build(island, layout.nets, diag, noise)
    ops = [{'name': n, 'label': n} for n in circuits.operator_names(circuit)]
    return Sub(name, 'circuit', 'circuit', circuit, int(circuit.truncated_dim), [p['id'] for p in island.parts],
               {}, {**info, 'cls': 'Circuit', 'wave': 'circuit'}, ops)


def describe(model: Model) -> dict[str, Any]:
    """Return what the analysis panels need to fill their lists: subsystems, operators, parameters, variables."""
    subs = []
    for sub in model.subs:
        entry: dict[str, Any] = {'id': sub.id, 'kind': sub.kind, 'type': sub.type, 'cls': sub.info.get('cls'),
                                 'dim': sub.dim, 'parts': sub.parts, 'operators': sub.operators,
                                 'wave': sub.info.get('wave')}
        if sub.kind == 'block':
            spec = catalog.SUBSYSTEMS[sub.type]
            entry |= {'hilbert_dim': int(sub.obj.hilbertdim()), 'channels': spec['noise'],
                      'dispersion': spec['dispersion']}
        else:
            entry |= _describe_circuit(sub.obj)
        subs.append(entry)
    couplings = [{'id': link.id, 'a': model.subs[link.a].id, 'b': model.subs[link.b].id, 'mode': link.mode,
                  'text': link.text} for link in model.links]
    parameters = [{'id': p.id, 'label': p.label, 'unit': p.unit, 'owner': p.owner, 'value': p.base}
                  for p in model.params.values()]
    return {
        'subsystems': subs,
        'couplings': couplings,
        'parameters': parameters,
        'dim': model.dim,
        'composite': model.hs is not None,
        'warnings': model.warnings,
    }


def _describe_circuit(circuit) -> dict[str, Any]:
    """The circuit-only fields of a subsystem's description."""
    exogenous = circuits.exogenous(circuit)
    return {
        'hilbert_dim': int(circuit.hilbertdim()), 'channels': list(catalog.CIRCUIT_CHANNELS),
        'dispersion': [*exogenous['flux'], *exogenous['offset']],
        'var_categories': {k: [int(i) for i in v] for k, v in circuit.var_categories.items()},
        'cutoffs': {n: int(getattr(circuit, n)) for n in circuit.cutoff_names},
        'grounded': bool(circuit.is_grounded), 'hierarchical': bool(circuit.hierarchical_diagonalization),
        'ext_basis': circuit.ext_basis, **circuits.exogenous(circuit),
    }
