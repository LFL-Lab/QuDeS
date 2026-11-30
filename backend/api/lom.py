"""LOM analysis routes.

They post-process a capacitance matrix (``services/lom.py``) and depend neither on the loaded design nor on any
build job. The matrix itself is read by ``/api/modules/lom/load``.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.services import lom
from backend.services.tracker import tracked

router = APIRouter(prefix='/api/lom', tags=['lom'])


class AnalyzeRequest(BaseModel):
    nets: list[str]
    matrix: list[list[float]]
    unit: str = 'fF'
    grounded: list[str] = []
    junctions: list[dict[str, Any]] = []
    resonators: list[dict[str, Any]] = []
    fock: dict[str, Any] = {}


@router.post('/analyze')
@tracked('post.lom', 'LOM quantization', 'post')
def analyze(req: AnalyzeRequest) -> dict:
    """Quantize the circuit given by a capacitance matrix and its junctions."""
    try:
        return lom.analyze(req.model_dump())
    except lom.LomError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
