"""The API's side of the QCap worker (worker.py): started when first needed, kept alive, restarted if it dies.

It is the same host as the SQuADDS database worker's (services/squadds/host.py), with serialized calls, a state the
panel shows and a restart on a timeout. It has its own process and log, so a QCap estimate and a database query do not
wait on each other.
"""
from __future__ import annotations

import os
import sys

from backend.services.qcap import store
from backend.services.squadds import host as squadds_host

# The first prediction compiles the solver (about 90 s, once), and a large layout takes tens of seconds more.
CALL_TIMEOUT_S = float(os.environ.get('QUDES_QCAP_CALL_TIMEOUT_S', '900'))
QcapError = squadds_host.SquaddsError
QcapInputError = squadds_host.SquaddsInputError


class _QcapWorker(squadds_host._Worker):
    """The QCap worker process, run on the downloaded model folder."""

    LABEL = 'QCap'
    LOG_NAME = 'qcap_worker.log'

    def _command(self) -> list[str]:
        return [sys.executable, '-m', 'backend.services.qcap.worker', str(store.model_dir())]


worker = _QcapWorker()


def predict(gds: str, model: str = 'qcap', eps_r: float = 11.45, thickness_um: float = 350.0) -> dict:
    """QCap's prediction for one GDS, as ``worker.Models.predict`` returns it.

    Raises
    ------
    QcapInputError
        If the model is not downloaded, or the worker rejects the request.
    QcapError
        If the worker fails or times out.
    """
    if not store.model_present(model):
        raise QcapInputError(f'The {store.DISPLAY.get(model, model)} model is not downloaded yet')
    return worker.call('predict', {'gds': str(gds), 'model': model, 'eps_r': eps_r, 'thickness_um': thickness_um},
                       timeout=CALL_TIMEOUT_S)
