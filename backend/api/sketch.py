"""Component Builder routes: evaluate, generate and save components made visually (``services/sketch/``).

A component is a definition made of shapes, parameters, constraints and pins. Saving it writes the definition and
generates the code of the tool it is made for (its ``target``): a Qiskit Metal class by default, or a gdsfactory or
gdswell cell. The component then shows up under Custom in that tool's library in the Design tab.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.services.layout import document as docmod
from backend.services.layout import manager
from backend.services.sketch import from_library, model, store

router = APIRouter(prefix='/api/sketch', tags=['sketch'])


class DefinitionRequest(BaseModel):
    definition: dict[str, Any]
    # evaluate only: parameter values that replace the definition's (an instance's own)
    params: dict[str, float] | None = None


@router.post('/evaluate')
def evaluate(req: DefinitionRequest) -> dict[str, Any]:
    """The geometry (micrometers) of a definition, with the problems found in its formulas listed in ``errors``."""
    try:
        return model.evaluate(model.normalize(req.definition), req.params)
    except model.SketchError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/codegen')
def codegen(req: DefinitionRequest) -> dict[str, str]:
    """Generate the code of a definition without saving it."""
    try:
        return {'source': store.generate(req.definition)}
    except model.SketchError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class SaveRequest(BaseModel):
    definition: dict[str, Any]
    # the name the component was opened under, when it is being renamed
    previous_name: str | None = None


@router.post('/save')
def save(req: SaveRequest) -> dict[str, Any]:
    """Save a definition and its generated code, renaming it when ``previous_name`` differs."""
    try:
        return store.save(req.definition, req.previous_name)
    except model.SketchError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f'Could not write the component: {exc}') from exc


class FromLibraryRequest(BaseModel):
    tool: str  # the Design tab engine whose library the component is in
    component: str
    params: dict[str, Any] | None = None


@router.post('/from-library')
def start_from_library(req: FromLibraryRequest) -> dict[str, Any]:
    """A new definition drawn like a library component (built alone with these parameters): {definition, warnings}."""
    try:
        return from_library.from_library(req.tool, req.component, req.params)
    except (model.SketchError, docmod.LayoutDocError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except manager.EngineUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except manager.LayoutError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get('/list')
def list_components() -> dict[str, Any]:
    """List the saved components and the folder they live in."""
    return {'directory': str(store.designs_dir()), 'components': store.list_sketches()}


# The /{name} routes come after /list so that 'list' is never read as a component name.
@router.get('/{name}')
def get(name: str) -> dict[str, Any]:
    """Load the definition of a saved component."""
    try:
        return store.load(name)
    except model.SketchError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get('/{name}/code')
def get_code(name: str, target: str = 'metal') -> dict[str, Any]:
    """The saved code of a component: {source, path, exists, edited (changed by hand in the Code tab)}."""
    try:
        return store.code(name, target)
    except model.SketchError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class CodeRequest(BaseModel):
    target: str = 'metal'
    # the code edited by hand; None writes the generated code again
    source: str | None = None


@router.put('/{name}/code')
def put_code(name: str, req: CodeRequest) -> dict[str, Any]:
    """Write a component's code for one target, or regenerate it when ``source`` is None."""
    try:
        return store.write_code(name, req.target, req.source)
    except model.SketchError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f'Could not write the code: {exc}') from exc


@router.delete('/{name}')
def delete(name: str) -> dict[str, bool]:
    """Delete a saved component."""
    try:
        return {'deleted': store.delete(name)}
    except model.SketchError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
