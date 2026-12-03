"""Tutorial pack routes: whether the optional tutorial pack is needed and installed, its download, and its install
from a file the browser sends (backend/services/tutorial_pack.py)."""
from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException, Request

from backend.api.hpc import local_only
from backend.services import tutorial_pack

router = APIRouter(prefix='/api/tutorials', tags=['tutorials'], dependencies=[Depends(local_only)])


def _refused(exc: tutorial_pack.PackError) -> HTTPException:
    return HTTPException(status_code=400, detail=str(exc))


@router.get('/pack')
def pack_status() -> dict:
    return tutorial_pack.status()


@router.post('/pack/download')
def pack_download() -> dict:
    try:
        return tutorial_pack.start_download()
    except tutorial_pack.PackError as exc:
        raise _refused(exc) from exc


@router.put('/pack')
async def pack_upload(request: Request) -> dict:
    """Install the pack whose bytes are the request body (a browser sends a file's bytes, never its path)."""
    try:
        part, most = tutorial_pack.upload_target()
    except tutorial_pack.PackError as exc:
        raise _refused(exc) from exc
    try:
        size = 0
        with part.open('wb') as f:
            async for chunk in request.stream():
                size += len(chunk)
                if size > most:
                    raise _refused(tutorial_pack.PackError('This file is larger than the tutorial pack.'))
                await asyncio.to_thread(f.write, chunk)
        try:
            return await asyncio.to_thread(tutorial_pack.install_file, part)
        except tutorial_pack.PackError as exc:
            raise _refused(exc) from exc
    finally:
        part.unlink(missing_ok=True)


@router.delete('/pack')
def pack_remove() -> dict:
    return tutorial_pack.remove()
