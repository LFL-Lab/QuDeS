"""The Mesh page's progress bar (services/mesh/local.py): read from the mesh job's output.

Rules:
- the mesher's steps ('[qudes-mesh] stage: ...') and Gmsh's ('Meshing 1D / 2D / 3D...', 'Optimizing mesh') move the bar
  to where that step starts, with its name
- Gmsh's '[ n%] Meshing curve / surface' lines move it within the edge and surface steps
- it never goes back (Meshwell may mesh twice), and those per-entity lines stay out of the log
"""
import pytest

from backend.services.mesh import local

START = {'fraction': 0.01, 'stage': 'Starting'}


def _run(lines):
    p = START
    for line in lines:
        p = local.progress_of(line, p)
    return p


def test_the_steps_move_the_bar_with_their_names():
    assert _run(['[qudes-mesh] stage: reading the GDS']) == {'fraction': 0.03, 'stage': 'Reading the GDS'}
    assert _run(['[qudes-mesh] stage: sizing the metal edges']) == {'fraction': 0.05, 'stage': 'Sizing the metal edges'}
    assert _run(['[qudes-mesh] stage: building the geometry'])['stage'] == 'Building the geometry'
    assert _run(['Info    : Meshing 2D...'])['stage'] == 'Meshing the surfaces'
    assert _run(['Info    : Meshing 3D...', 'Info    : Optimizing mesh...']) == {'fraction': 0.84, 'stage': 'Optimizing the mesh'}
    assert _run(['exporting the mesh for the viewer'])['fraction'] == 0.95


def test_gmsh_percentages_move_the_bar_within_the_edge_and_surface_steps():
    p = _run(['Info    : Meshing 2D...', 'Info    : [ 50%] Meshing surface 12 (Plane, Frontal-Delaunay)'])
    assert p['stage'] == 'Meshing the surfaces' and p['fraction'] == pytest.approx(0.36 + 0.26 * 0.5)
    edges = _run(['Info    : Meshing 1D...', 'Info    : [100%] Meshing curve 3 (Line)'])
    assert edges['fraction'] == pytest.approx(0.36)
    assert _run(['Info    : [ 50%] Meshing surface 1'])['fraction'] == 0.01  # a percentage outside those steps: no move


def test_the_bar_never_goes_back_and_other_lines_leave_it():
    p = _run(['Info    : Meshing 3D...', 'Info    : Meshing 2D...', 'Info    : [ 10%] Meshing surface 1'])
    assert p == {'fraction': 0.62, 'stage': 'Meshing the volumes'}
    assert _run(['[qudes-mesh] mesh sizes: near 5 um']) == START


def test_per_entity_lines_stay_out_of_the_log():
    assert not local.shown_in_log('Info    : [ 40%] Meshing surface 12 (Plane, Frontal-Delaunay)')
    assert local.shown_in_log('Info    : Meshing 3D...') and local.shown_in_log('[qudes-mesh] wrote mesh.msh, mesh_tags.json')
