"""Design tab routes: build a layout and save it as a script the Simulate tab loads.

A layout is made of placed components and pin-to-pin connections, built with the chosen tool (Qiskit Metal, gdswell,
gdsfactory or DeviceLayout.jl).
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel

from backend.services.layout import files, manager, thumbnails
from backend.services.layout.document import LayoutDocError
from backend.services.layout.manager import LayoutError
from backend.api.hpc import from_this_computer
from backend.services.tracker import saw_doc

router = APIRouter(prefix='/api/layout', tags=['layout'])

# A palette picture asked for with the key the library gave never changes, so the browser may keep it for a year.
_CACHE_FOREVER = 'private, max-age=31536000, immutable'

# The largest ground fillet radius the Design tab offers, in mm.
_MAX_CORNER_RADIUS_MM = 0.1


def local_only(request: Request) -> None:
    """Running a script happens on this computer: only from this computer."""
    if not from_this_computer(request):
        raise HTTPException(status_code=403, detail='This can only be done from this computer.')


def _guard(fn, *args):
    """Call a layout function and turn its errors into HTTP errors."""
    try:
        return fn(*args)
    except LayoutDocError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except manager.EngineUnavailable as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except manager.LayoutError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get('/tools')
def tools(refresh: bool = False) -> dict[str, Any]:
    """Report which layout tools are installed and ready."""
    return manager.status(refresh)


@router.get('/stack-parts')
def stack_parts() -> dict[str, Any]:
    """The shapes of a chip stack's bumps and hardstops, from their Component Builder files (IndiumBump, HardStop).

    The answer gives sizes in mm, round or square, the UBM side, the GDS layers and the hardstop clearance, with
    ``notes`` when a file cannot be used.
    """
    from backend.services.layout import fixture_parts

    return fixture_parts.spec()


@router.get('/library/{tool}')
def library(tool: str) -> dict[str, Any]:
    """The component library of a tool, with each component's palette picture key and the route parameters."""
    components = _guard(manager.library, tool)
    keys = thumbnails.keys(tool, components)
    # Each component gets the key of its palette picture. Where its file is defined stays on the backend.
    listed = []
    for component in components:
        public = {key: value for key, value in component.items() if key != 'source'}
        listed.append({**public, 'thumb': keys.get(component.get('name'))})
    return {'tool': tool, 'components': listed, 'route_params': _guard(manager.route_params, tool),
            'warnings': manager.library_warnings(tool)}


@router.get('/thumbnail/{tool}/{name}')
def thumbnail(tool: str, name: str, response: Response, key: str | None = None) -> dict[str, Any]:
    """The palette picture of a library component.

    The answer is {ok, key, view, metal, gap} (SVG paths), or {ok: false, error} when the component does not build with
    its defaults. Asked for with the key the library gave, the answer is kept by the browser.
    """
    try:
        picture = _guard(thumbnails.thumbnail, tool, name)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc.args[0])) from exc
    if key and key == picture.get('key'):
        response.headers['Cache-Control'] = _CACHE_FOREVER
    else:
        response.headers['Cache-Control'] = 'no-cache'
    return picture


class DocRequest(BaseModel):
    doc: dict[str, Any]


@router.post('/build')
def build(req: DocRequest) -> dict[str, Any]:
    """Build a Design-tab document with its tool."""
    # The Simulation Tracker files runs that name no design under the one built last.
    saw_doc(req.doc)
    return _guard(manager.build, req.doc)


class CornersRequest(BaseModel):
    doc: dict[str, Any]
    chip: str | None = None  # None: a single chip
    radius: float  # mm
    within: list[float] | None = None  # [x0, y0, x1, y1] mm, the chip's frame: only the corners there (what is in view)
    keep_um: float | None = None  # junction keep-out (um); None: the one the chip's fillets ask for


@router.post('/ground_corners')
def ground_corners(req: CornersRequest) -> dict[str, Any]:
    """The corners of a chip's ground that a fillet of that radius would round, as its build would.

    The corners come from the last build of the same design, or from a build made now, for the Design tab to pick from.
    The answer is {corners: [{at, kind, wedge}]} in mm, in the chip's frame.
    """
    if not 0 < req.radius <= _MAX_CORNER_RADIUS_MM:
        raise HTTPException(status_code=400, detail='The radius must be above 0 and at most 0.1 mm')
    return {'corners': _guard(manager.ground_corners, req.doc, req.chip, req.radius, req.within, req.keep_um)}


class SaveRequest(BaseModel):
    doc: dict[str, Any]
    directory: str | None = None


@router.post('/save')
def save(req: SaveRequest) -> dict[str, Any]:
    """Writes <name>.py (for Simulate) and <name>.design.json (to reopen) and returns their paths."""
    # A chip stack writes one script per chip.
    if (req.doc or {}).get('stack'):
        make_script = manager.chip_scripts
    else:
        make_script = manager.script
    try:
        text = _guard(make_script, req.doc)
        return files.save(req.doc, text, req.directory)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f'Could not write the files: {exc}') from exc


class PickSaveRequest(BaseModel):
    initial_dir: str | None = None
    name: str | None = None


@router.post('/pick-save')
def pick_save(req: PickSaveRequest) -> dict[str, Any]:
    """The native "save as" dialog on the machine running the backend: where to keep the design and under what name.

    Returns {path, directory, name}, with the name made a valid design name, or {path: None} when the dialog is
    canceled.
    """
    from backend.services import file_dialog

    folder = Path(req.initial_dir).expanduser() if req.initial_dir else files.layouts_dir()
    if not folder.is_dir():
        try:
            folder.mkdir(parents=True, exist_ok=True)
        except OSError:
            folder = Path.home()
    base_name = files.design_name_of(req.name) if req.name else 'design'
    suggested = f'{base_name}{files.DOC_SUFFIX}'
    try:
        path = file_dialog.pick_save_file('Save the design as', [('Design', '*.design.json')], str(folder), suggested)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f'Could not open a file dialog: {exc}') from exc
    if not path:
        return {'path': None}
    return {'path': path, 'directory': str(Path(path).parent), 'name': files.design_name_of(path)}


@router.get('/documents')
def documents(directory: str | None = None) -> dict[str, Any]:
    """List the saved designs in a folder, by default the layouts folder."""
    try:
        found = files.list_documents(directory)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {'directory': directory or str(files.layouts_dir()), 'documents': found}


class OpenRequest(BaseModel):
    path: str


@router.post('/documents/open')
def open_document(req: OpenRequest) -> dict[str, Any]:
    """Read a saved design document."""
    try:
        return files.load_document(req.path)
    except (ValueError, OSError, LayoutDocError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class DeleteRequest(BaseModel):
    name: str
    directory: str | None = None


@router.post('/documents/delete')
def delete_document(req: DeleteRequest) -> dict[str, Any]:
    """Deletes a saved design: its .design.json and its scripts (GDS, AEDT and results files stay). {deleted: [path]}"""
    try:
        return {'deleted': files.delete_document(req.name, req.directory)}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# Templates: designs to start from, kept with the code (app_paths.templates_dir).

@router.get('/templates')
def templates() -> dict[str, Any]:
    """List the design templates and the folder they live in."""
    return {'directory': str(files.app_paths.templates_dir()), 'templates': files.list_templates()}


class TemplateSaveRequest(BaseModel):
    doc: dict[str, Any]
    name: str
    overwrite: bool = False


@router.post('/templates/save')
def save_template(req: TemplateSaveRequest) -> dict[str, Any]:
    """The design saved as template `name`: 409 when there is one by that name and `overwrite` is not set."""
    try:
        return {'path': files.save_template(req.doc, req.name, req.overwrite)}
    except files.TemplateExists as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except (ValueError, OSError, LayoutDocError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class TemplateRequest(BaseModel):
    name: str


@router.post('/templates/open')
def open_template(req: TemplateRequest) -> dict[str, Any]:
    """Read a design template."""
    try:
        return files.load_template(req.name)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except (ValueError, OSError, LayoutDocError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/templates/delete')
def delete_template(req: TemplateRequest) -> dict[str, Any]:
    """Delete a design template."""
    try:
        return {'deleted': files.delete_template(req.name)}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class SensitivityRequest(BaseModel):
    doc: dict[str, Any]
    instance: str
    # where the component really is (x, y in mm, rotation, mirror), e.g. after a snap moved it
    pose: dict[str, Any] | None = None


@router.post('/sensitivity')
def sensitivity(req: SensitivityRequest) -> dict[str, Any]:
    """Drag handles for one component's parameters: which edge each numeric parameter moves, and how far per unit."""
    return _guard(manager.sensitivity, req.doc, req.instance, req.pose)


class RulerParamsRequest(BaseModel):
    doc: dict[str, Any]
    instance: str
    points: list[list[float]]  # the two ends of the ruler (mm)
    pose: dict[str, Any] | None = None
    axis: str | None = None  # 'x' / 'y': only that part of the ruler (Cross measure)
    poses: dict[str, dict[str, Any]] | None = None  # where the build put each component (an end on a route: its far end)


@router.post('/ruler_params')
def ruler_params(req: RulerParamsRequest) -> dict[str, Any]:
    """Which parameters of one component change the distance between two points, and how fast (Smart measure)."""
    if len(req.points) != 2 or any(len(point) != 2 for point in req.points):
        raise HTTPException(status_code=400, detail='points must be two [x, y] pairs')
    return _guard(manager.ruler_params, req.doc, req.instance, req.points, req.pose, req.axis, req.poses)


class SplitBodyRequest(BaseModel):
    doc: dict[str, Any]
    points: list[list[float]]  # the polyline drawn across the body (mm, the chip's frame)
    chip: str | None = None  # a stack: only that chip's instances
    gap: float = 0.0  # um: a strip this wide is taken out along the line (0: the geometry stays exactly as it was)


@router.post('/split_body')
def split_body(req: SplitBodyRequest) -> dict[str, Any]:
    """Split the imported bodies (imported_polygons) that the polyline separates.

    Each body becomes one component per piece of metal, at the same pose. The answer is
    {doc, split: [ids split], new: [ids added], message}. A line that separates nothing changes nothing.
    """
    from backend.services.layout import split_body as split_mod

    if any(len(point) != 2 for point in req.points):
        raise HTTPException(status_code=400, detail='points must be [x, y] pairs')
    return _guard(split_mod.split_body, req.doc, req.points, req.chip, req.gap)


class ImportScriptRequest(BaseModel):
    path: str


@router.post('/import-script', dependencies=[Depends(local_only)])
def import_script(req: ImportScriptRequest) -> dict[str, Any]:
    """A design script as a document to edit: {doc, report}.

    The script may be Qiskit Metal, gdswell or gdsfactory, as read from the code. Importing runs the script, so it is
    allowed only from this computer.
    """
    from backend.services.layout import script_import

    try:
        return script_import.import_script(req.path)
    except (script_import.ScriptImportError, LayoutDocError, LayoutError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
