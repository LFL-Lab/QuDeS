"""Routes of the Schematic tab's scqubits engine, ``/api/schematic/scq/*`` (mounted by ``api/schematic.py``).

Every analysis takes the whole schematic document, builds the scqubits objects from it (``services/schematic/scq/``)
and answers ``{ok: true, ...}``. A problem in the schematic, or a request beyond the limits, is answered as
``{ok: false, error, component}``, like the other engines.

The work runs under one lock, because scqubits has global state, and it is bounded in size and time.
"""
from __future__ import annotations

from typing import Any, Callable

from fastapi import APIRouter
from pydantic import BaseModel, Field

from backend.services.schematic import stopping
from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import catalog, coherence, info, runtime, spectrum, sweep, symbolic, wave
from backend.services.schematic.scq import document as scq_document
from backend.services.schematic.scq import model as scq_model
from backend.services.tracker import tracked

router = APIRouter(prefix='/scq')


class AnalysisRequest(BaseModel):
    doc: dict[str, Any]
    run: str | None = None  # the page's id of this analysis: what its Stop names (stopping.py)
    target: str | None = None
    options: dict[str, Any] = Field(default_factory=dict)


class ConvertRequest(BaseModel):
    kind: str
    value: float | str
    unit: str = 'GHz'


def alone(target: str | None) -> bool:
    """Say whether an analysis is about one subsystem.

    The couplings are then not needed, so one that is not complete yet is left out (the page shows it as a warning)
    instead of stopping the analysis of a qubit that does not use it.
    """
    return bool(target) and target != '__system__'


class StopRequest(BaseModel):
    run: str | None = None  # the analysis to stop (also before it has started); none: every one running now
    runs: list[str] = []


def run(req: AnalysisRequest, work: Callable[[scq_model.Model], dict[str, Any]], *, noise: bool = False,
        lenient: bool = False) -> dict[str, Any]:
    """Normalize the document, build its model under the scqubits lock and run ``work``.

    Problems become ok=false results. The page's Stop ends the work (``stopping.py``), and the answer is then
    {'ok': False, 'stopped': True}.
    """
    return stopping.stoppable('scq', lambda: _run(req.doc, work, noise=noise, lenient=lenient), req.run)


def _run(doc: dict[str, Any], work: Callable[[scq_model.Model], dict[str, Any]], *, noise: bool,
         lenient: bool) -> dict[str, Any]:
    """The body of ``run``, without the Stop handling."""
    try:
        normalized = scq_document.normalize(doc)
        with runtime.locked():
            model = scq_model.build(normalized, noise=noise, lenient=lenient)
            return {'ok': True, **work(model)}
    except SchematicError as exc:
        return {'ok': False, 'error': str(exc), 'component': exc.component}
    except MemoryError:
        return {'ok': False,
                'error': 'This needs more memory than is available; lower the cutoffs or truncated dimensions',
                'component': None}
    # scqubits or SciPy can fail on a physically odd circuit. Say so instead of answering with a 500.
    except Exception as exc:  # pylint: disable=broad-exception-caught
        return {'ok': False, 'error': f'scqubits could not do this: {type(exc).__name__}: {exc}', 'component': None}


@router.post('/stop')
def stop(req: StopRequest | None = None) -> dict[str, Any]:
    """Stop scqubits analyses (the page's Stop).

    The named runs are stopped, even those not started yet. Without a name, every analysis running now is stopped.
    """
    req = req or StopRequest()
    return {'stopped': stopping.stop('scq', req.run, req.runs)}


@router.get('/catalog')
def get_catalog() -> dict[str, Any]:
    """The circuit elements and analyses the engine offers."""
    return catalog.public()


@router.get('/about')
def about() -> dict[str, Any]:
    """Versions and facts about the scqubits installation."""
    with runtime.locked():
        return info.about()


@router.post('/convert')
def convert(req: ConvertRequest) -> dict[str, Any]:
    """Convert a frequency, or a circuit energy, between units."""
    try:
        with runtime.locked():
            if req.kind == 'frequency':
                return {'ok': True, **info.frequency(req.value, req.unit)}
            return {'ok': True, **info.circuit_energy(req.kind, req.value)}
    except SchematicError as exc:
        return {'ok': False, 'error': str(exc), 'component': None}


@router.post('/describe')
def describe(req: AnalysisRequest) -> dict[str, Any]:
    """Describe the model built from the schematic: its subsystems, variables and parameters."""
    return run(req, scq_model.describe, lenient=True)


@router.post('/spectrum')
@tracked('schematic.scq.spectrum', 'Spectrum (scqubits)', 'schematic')
def spectrum_of(req: AnalysisRequest) -> dict[str, Any]:
    """The energy spectrum of the system or of one subsystem."""
    opts = req.options

    def work(model: scq_model.Model) -> dict[str, Any]:
        return spectrum.analyze(model, req.target, opts.get('evals', 8), opts.get('labeling', 'DE'))
    return run(req, work, lenient=alone(req.target))


@router.post('/matrix')
@tracked('schematic.scq.matrix', 'Matrix elements (scqubits)', 'schematic')
def matrix(req: AnalysisRequest) -> dict[str, Any]:
    """The matrix elements of an operator between the lowest eigenstates."""
    opts = req.options

    def work(model: scq_model.Model) -> dict[str, Any]:
        return spectrum.matrix_elements(model, req.target, str(opts.get('operator', '')), opts.get('evals', 6),
                                        opts.get('labeling', 'DE'))
    # An operator named 'subsystem:operator' reaches across subsystems, so it needs the couplings.
    return run(req, work, lenient=alone(req.target) and ':' not in str(opts.get('operator', '')))


@router.post('/wavefunction')
def wavefunction(req: AnalysisRequest) -> dict[str, Any]:
    """The wavefunctions of the chosen eigenstates."""
    opts = req.options

    def work(model: scq_model.Model) -> dict[str, Any]:
        return wave.wavefunctions(model, req.target, opts.get('which', [0]), opts.get('mode', 'abs-sqr'),
                                  basis=opts.get('basis', 'phi'), grid=opts.get('grid'),
                                  variables=opts.get('variables'))
    return run(req, work, lenient=True)


@router.post('/potential')
def potential(req: AnalysisRequest) -> dict[str, Any]:
    """The potential of a subsystem on a grid."""
    return run(req, lambda model: wave.potential(model, req.target, req.options.get('grid')), lenient=True)


@router.post('/sweep')
@tracked('schematic.scq.sweep', 'Parameter sweep (scqubits)', 'schematic')
def sweep_of(req: AnalysisRequest) -> dict[str, Any]:
    """Sweep parameters and compute a spectrum, a map, matrix elements, a dispersion or transitions."""
    opts = req.options
    kind = opts.get('kind', 'spectrum')
    params = opts.get('params') or []
    if not params:
        return {'ok': False, 'error': 'Choose the parameter to sweep', 'component': None}

    def work(model: scq_model.Model) -> dict[str, Any]:
        if kind == 'spectrum':
            return sweep.spectrum_sweep(model, req.target, params, opts.get('evals', 8),
                                        subtract_ground=bool(opts.get('subtract_ground', False)),
                                        labeling=opts.get('labeling', 'DE'))
        if kind == 'map':
            return sweep.map_sweep(model, req.target, params, opts.get('quantity') or {}, opts.get('labeling', 'DE'))
        if kind == 'matelem':
            return sweep.matelem_sweep(model, req.target, params, str(opts.get('operator', '')),
                                       opts.get('evals', 6))
        if kind == 'dispersion':
            return sweep.dispersion_sweep(model, req.target, params, str(opts.get('dispersion', '')),
                                          opts.get('transition', (0, 1)), opts.get('point_count', 40))
        if kind == 'transitions':
            return sweep.transitions_sweep(model, params, opts.get('evals', 12), initial=opts.get('initial'),
                                           final=opts.get('final'), subsystems=opts.get('subsystems'),
                                           sidebands=bool(opts.get('sidebands', False)),
                                           photon_number=opts.get('photon_number', 1),
                                           make_positive=bool(opts.get('make_positive', False)),
                                           labeling=opts.get('labeling', 'DE'))
        raise SchematicError("The sweep is 'spectrum', 'map', 'matelem', 'dispersion' or 'transitions'")
    # Transitions are between states of the whole system, so they always need the couplings.
    return run(req, work, lenient=alone(req.target) and kind != 'transitions')


@router.post('/coherence')
@tracked('schematic.scq.coherence', 'Coherence (scqubits)', 'schematic',
         skip=lambda kw: bool(kw['req'].options.get('list')))  # the list of noise channels is not a run
def coherence_of(req: AnalysisRequest) -> dict[str, Any]:
    """The coherence times from the chosen noise channels, the list of channels, or a sweep of them."""
    opts = req.options
    channels = opts.get('channels') or []
    levels = opts.get('levels', (0, 1))
    total = bool(opts.get('total', True))
    if opts.get('list'):
        return run(req, lambda model: coherence.available(model, req.target), noise=True, lenient=True)
    if opts.get('params'):
        def sweep_work(model: scq_model.Model) -> dict[str, Any]:
            return coherence.coherence_sweep(model, req.target, channels, opts['params'], levels, total)
        return run(req, sweep_work, noise=True, lenient=True)
    return run(req, lambda model: coherence.coherence(model, req.target, channels, levels, total), noise=True,
               lenient=True)


@router.post('/hamiltonian')
def hamiltonian(req: AnalysisRequest) -> dict[str, Any]:
    """The symbolic Hamiltonian of the system or of one subsystem."""
    return run(req, lambda model: symbolic.hamiltonian(model, req.target), lenient=alone(req.target))
