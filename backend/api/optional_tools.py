"""Optional tool routes: what is set up, and setting one up where it is first needed
(backend/services/optional_tools.py)."""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from backend.api.hpc import local_only
from backend.services import optional_tools

router = APIRouter(prefix='/api/optional-tools', tags=['optional-tools'], dependencies=[Depends(local_only)])


@router.get('')
def tools_status() -> dict:
    return optional_tools.status()


@router.post('/{tool}/setup')
def tool_setup(tool: str) -> dict:
    try:
        return optional_tools.start(tool)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=f'There is no optional tool {tool!r}.') from exc
    except optional_tools.ToolBusy as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
