"""Custom Qiskit Metal components for the Design tab: your own ``QComponent`` subclasses, picked up from folders.

Every ``*.py`` file not starting with ``_`` in these folders is imported, and each ``QComponent`` subclass it defines
(routes excluded) shows up in the Metal library under "Custom":

0. ``metal_internal/`` next to this file: the app's own parts that its tools place (ImportedPolygons, PinPoint,
   JunctionCircuit).
1. ``<app>/custom_components/metal``: your own components and the classes the Component Builder generates. None ship
   with the app.
2. The folders in ``QUDES_METAL_COMPONENTS``, separated like PATH.
3. ``$QUDES_SKETCH_DIR/metal``, when QUDES_SKETCH_DIR moves the Component Builder's folder elsewhere.

Files are re-read when they change, so edit a file and then reopen the library (reload the page). A file that fails to
import is reported in the Design tab instead of silently missing. The saved script puts the folder on ``sys.path`` and
imports the class by its module name, so it runs like any hand-written Metal script.
"""
from __future__ import annotations

import importlib
import inspect
import os
import sys
from pathlib import Path

from backend.services.sketch import store

ROOT = Path(__file__).resolve().parents[3]
CATEGORY = 'Custom'

# Module name -> the file's mtime when it was imported, so an edited file is reloaded.
_loaded: dict[str, float] = {}


# The app's own parts that its tools place. They are not designs and have no sizes of their own. ImportedPolygons holds
# the GDS import's and the flux holes' polygons, PinPoint is a pin with no metal (on the facing chip of a stack, say),
# and JunctionCircuit is the junction circuit the Design tab's circuit editor draws, with every size the user's.
INTERNAL_DIR = Path(__file__).resolve().parent / 'metal_internal'


def custom_dirs() -> list[Path]:
    """Return the existing custom-component folders, in search order and without duplicates."""
    candidates = [INTERNAL_DIR, ROOT / 'custom_components' / 'metal']
    candidates += [Path(p) for p in os.environ.get('QUDES_METAL_COMPONENTS', '').split(os.pathsep) if p]
    # The Component Builder's output. It is the first custom folder again unless QUDES_SKETCH_DIR moves it.
    candidates.append(store.metal_dir())
    seen = set()
    folders = []
    for folder in candidates:
        key = str(folder.resolve()) if folder.exists() else str(folder)
        if key not in seen and folder.is_dir():
            seen.add(key)
            folders.append(folder)
    return folders


def _import_fresh(name: str, path: Path):
    """Import module `name` from `path`, reloading it when the file changed since it was last imported."""
    mtime = path.stat().st_mtime
    if name in sys.modules and _loaded.get(name) != mtime:
        module = importlib.reload(sys.modules[name])
    else:
        module = importlib.import_module(name)
    _loaded[name] = mtime
    return module


def _components_in(module, module_name: str, component_base: type, route_base: type) -> list[type]:
    """Return the public component classes defined in `module` itself, routes excluded."""
    found = []
    for class_name, obj in inspect.getmembers(module, inspect.isclass):
        if (issubclass(obj, component_base) and obj is not component_base and not issubclass(obj, route_base)
                and obj.__module__ == module_name and not class_name.startswith('_')):
            found.append(obj)
    return found


def load() -> tuple[dict[str, type], dict[str, Path], list[str]]:
    """Import the custom components.

    Returns
    -------
    classes : dict[str, type]
        The component classes by class name.
    folders : dict[str, Path]
        The folder each class's file is in, by class name.
    warnings : list[str]
        One message per file that could not be loaded or defines no component.
    """
    from qiskit_metal.qlibrary.core import QComponent, QRoute

    classes: dict[str, type] = {}
    folders: dict[str, Path] = {}
    # A .sketch.json edited outside the app has its code generated again first.
    warnings: list[str] = store.sync_generated('metal')
    for folder in custom_dirs():
        if str(folder) not in sys.path:
            sys.path.insert(0, str(folder))
        for path in sorted(folder.glob('*.py')):
            if path.name.startswith('_'):
                continue
            name = path.stem
            try:
                module = _import_fresh(name, path)
            except BaseException as exc:  # noqa: BLE001 - a broken user file must not break the library
                sys.modules.pop(name, None)
                _loaded.pop(name, None)
                warnings.append(f'{path.name}: {type(exc).__name__}: {exc}')
                continue
            found = _components_in(module, name, QComponent, QRoute)
            if not found:
                warnings.append(f'{path.name}: defines no QComponent subclass')
            for obj in found:
                classes[obj.__name__] = obj
                folders[obj.__name__] = folder
    return classes, folders, warnings
