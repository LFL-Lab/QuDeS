"""Builders shared by the scqubits-engine tests: components, wires, documents and the model of a document."""
from __future__ import annotations

import sys

from backend.services.schematic.scq import document, model, runtime


def comp(cid, type_, **params):
    return {'id': cid, 'type': type_, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False, 'params': {k: str(v) for k, v in params.items()}}


def wire(a, b):
    a, b = a.split('.'), b.split('.')
    return {'id': f'{a[0]}{a[1]}_{b[0]}{b[1]}', 'a': {'component': a[0], 'terminal': a[1]}, 'b': {'component': b[0], 'terminal': b[1]}}


def doc(components, wires=(), **settings):
    return document.normalize({'engine': 'scq', 'name': 't', 'components': list(components), 'wires': list(wires), 'settings': settings})


def raw_doc(components, wires=()):
    """The document as the page sends it: not normalized."""
    return {'engine': 'scq', 'name': 't', 'components': list(components), 'wires': list(wires)}


def built(d, **kw):
    """Context manager: the Model of `d` with the scqubits lock held."""
    return _Built(d, kw)


class _Built:
    def __init__(self, d, kw):
        self.d, self.kw = d, kw
        self.lock = runtime.locked()

    def __enter__(self):
        self.lock.__enter__()
        try:
            return model.build(self.d, **self.kw)
        except BaseException:           # a build that fails must not keep the scqubits lock: other threads (the API tests) wait for it
            self.lock.__exit__(*sys.exc_info())
            raise

    def __exit__(self, *exc):
        return self.lock.__exit__(*exc)


# ------------------------------------------------------------------ circuits of the sheet

def transmon_circuit(ej='15', ec='0.3', ecj='1e6', name='CIR1', **settings):
    """C and JJ to ground: a transmon quantized by scqubits' Circuit (the junction's own capacitance ECJ is negligible)."""
    parts = [comp('J1', 'jj', ej=ej, ecj=ecj), comp('C1', 'capacitor', ec=ec), comp('G', 'ground')]
    if settings:
        parts.append(comp(name, 'circuit', part='J1', **settings))
    return parts, [wire('J1.1', 'G.g'), wire('J1.2', 'C1.1'), wire('C1.2', 'G.g')]


def fluxonium_circuit(ej='8.9', ec='2.5', el='0.5', **settings):
    """C, JJ and L in parallel between a node and the ground."""
    parts = [comp('J1', 'jj', ej=ej, ecj='1e6'), comp('C1', 'capacitor', ec=ec), comp('L1', 'inductor', el=el), comp('G', 'ground')]
    if settings:
        parts.append(comp('CIR1', 'circuit', part='J1', **settings))
    wires = [wire('J1.1', 'G.g'), wire('C1.1', 'G.g'), wire('L1.1', 'G.g'), wire('J1.2', 'C1.2'), wire('J1.2', 'L1.2')]
    return parts, wires


def zeropi_circuit(**settings):
    """The 0-π circuit as four nodes, two junctions, two inductors and two capacitors (no ground)."""
    parts = [comp('J1', 'jj', ej=10, ecj=20), comp('J2', 'jj', ej=10, ecj=20), comp('L1', 'inductor', el=0.04), comp('L2', 'inductor', el=0.04),
             comp('C1', 'capacitor', ec=0.04), comp('C2', 'capacitor', ec=0.04)]
    for n in ('n1', 'n2', 'n3', 'n4'):
        parts.append(comp(n, 'node'))
    wires = [wire('J1.1', 'n1.n'), wire('J1.2', 'n3.n'), wire('J2.1', 'n2.n'), wire('J2.2', 'n4.n'), wire('L1.1', 'n1.n'), wire('L1.2', 'n2.n'),
             wire('L2.1', 'n3.n'), wire('L2.2', 'n4.n'), wire('C1.1', 'n1.n'), wire('C1.2', 'n4.n'), wire('C2.1', 'n2.n'), wire('C2.2', 'n3.n')]
    if settings:
        parts.append(comp('CIR1', 'circuit', part='J1', **settings))
    return parts, wires
