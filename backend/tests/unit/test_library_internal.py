"""The GDS import's own component (imported_polygons for gdsfactory / gdswell, ImportedPolygons for Qiskit Metal) is
internal: it holds the shapes of an imported GDS that no library component reproduces, and the flux holes. The Design
tab's library lists it with ``internal: True`` - the page needs its entry for the properties of such an instance - and
does not offer it to place by hand; other entries carry no such flag."""
from backend.services.layout import imported_polygons, sketch_cells


def cell(size: float = 1.0):
    """A test cell."""
    return size


def test_imported_polygons_is_flagged_internal_and_other_cells_are_not():
    entries = sketch_cells.library_entries('gdsfactory', {imported_polygons.NAME: cell, 'straight_pad': cell}, {})
    by_name = {e['name']: e for e in entries}
    assert by_name[imported_polygons.NAME]['internal'] is True
    assert 'internal' not in by_name['straight_pad']


def test_the_metal_library_flags_importedpolygons_only():
    import pytest

    metal = pytest.importorskip('backend.services.layout.engine_metal')
    lib = metal.library()
    assert [e['name'] for e in lib if e.get('internal')] == [imported_polygons.METAL_NAME]
