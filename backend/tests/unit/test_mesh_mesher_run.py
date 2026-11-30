"""The mesher as the Mesh page and the Palace job run it: `python mesher.py spec.json [threads]` in the mesh sidecar
environment (tools/mesh_env: Meshwell + Gmsh + meshio, numpy 2). It imports nothing of the webapp, so it is run here
exactly the way local.py runs it - a separate process of the sidecar's Python, in the spec's folder. Skipped when the
sidecar is not set up (`uv sync --project tools/mesh_env`). The chip is tiny and the sizes coarse: a few seconds.

What a run does (mesher.run / build_mesh):
- prints its steps for the progress bar, in order: 'stage: reading the GDS', 'stage: sizing the metal edges',
  'stage: building the geometry', 'stage: writing the mesh' (each line starts with '[qudes-mesh] ')
- logs the sizes it uses (elements across an edge, growth, smallest / far / substrate size, padding), the wavelength
  limit when there is one, the fine-mesh rules it applies, a note per layer with an elevation or thickness (conductors
  are zero-thickness surfaces on the substrate top; thickness is not modeled) and the metal edges' size classes
- writes mesh.msh (Gmsh MSH 2.2, ASCII, first-order tetrahedra) and mesh_tags.json ({group name: [tag, dimension]}) next
  to the spec: the volumes 'substrate' and 'vacuum', a surface group per conductor ('conductor_<net>',
  'conductor_ground'), a rule's body piece 'conductor_<net>@refine_<kind>_<layer>_<k>', a gap 'refine_gap_<layer>_<k>'.
  The helper edges ('metal_edges_<k>') and a surface's interfaces with a volume are dropped from both
- a GDS that does not match the spec ends with '[qudes-mesh] ERROR: ...' and exit code 2 (no traceback)
"""
import json
import subprocess

import gdstk
import pytest

from backend.services.mesh import local as mesh_local

PY = mesh_local.mesh_python()
pytestmark = pytest.mark.skipif(PY is None, reason='the mesh environment is not set up')


def _write(folder, signals=None, mesh=None, layer_row=None):
    """A 100 um ground square with a 40 um hole and a 10 um pad in it (layer 1), and its spec."""
    lib = gdstk.Library()
    cell = lib.new_cell('TOP')
    for p in gdstk.boolean(gdstk.rectangle((0, 0), (100, 100)), gdstk.rectangle((30, 30), (70, 70)), 'not', layer=1):
        cell.add(p)
    cell.add(gdstk.rectangle((45, 45), (55, 55), layer=1))
    lib.write_gds(str(folder / 'design.gds'))
    spec = {
        'version': 1, 'name': 'tiny', 'gds': 'design.gds', 'top_cell': 'TOP', 'units': 'um',
        'layers': [layer_row or {'layer': 1, 'name': 'metal', 'elevation_um': 0.0, 'thickness_um': 0.0, 'sheet': True,
                                 'material': 'pec'}],
        'substrate': {'material': 'silicon', 'thickness_um': 50.0, 'permittivity': 11.45, 'loss_tangent': 0.0},
        'domain': {'metal_bounds_um': [0, 0, 100, 100], 'chip_bounds_um': [0, 0, 100, 100], 'z_range_um': [-50.0, 0.0],
                   'margin_um': [30.0, 30.0], 'vacuum_above_um': 50.0, 'vacuum_below_um': 50.0},
        'nets': {'signals': signals if signals is not None else [{'name': 'pad', 'layer': 1, 'bbox_um': [45, 45, 55, 55]}],
                 'ground': [{'layer': 1, 'bbox_um': [0, 0, 100, 100]}]},
        'mesh': {'min_um': 2.0, 'max_um': 40.0, 'edge_cells': 2.0, 'growth': 0.5, 'freq_ghz': 10.0, 'per_wavelength': 3.0,
                 'rules': [], **(mesh or {})},
    }
    (folder / 'spec.json').write_text(json.dumps(spec))
    return folder / 'spec.json'


def _run(spec_path):
    return subprocess.run([str(PY), str(mesh_local.MESHER_SCRIPT), str(spec_path)], cwd=str(spec_path.parent),
                          capture_output=True, text=True, timeout=300)


def _lines(out):
    return [ln for ln in out.splitlines() if ln.startswith('[qudes-mesh] ')]


@pytest.fixture(scope='module')
def meshed(tmp_path_factory):
    """One mesh with every kind of group: a ground band (rule on the ground body), a gap, a whole-body length on the
    pad, and a layer with a thickness."""
    folder = tmp_path_factory.mktemp('mesher_run')
    band = {'kind': 'band', 'layer': 1, 'mesh_um': 5.0, 'rule': 'b',
            'polygon': {'exterior': [[0, 0], [20, 0], [20, 100], [0, 100]], 'holes': []}}
    gap = {'kind': 'gap', 'layer': 1, 'mesh_um': 4.0, 'rule': 'g',
           'polygon': {'exterior': [[32, 32], [42, 32], [42, 68], [32, 68]], 'holes': []}}
    spec_path = _write(folder, signals=[{'name': 'pad', 'layer': 1, 'bbox_um': [45, 45, 55, 55], 'mesh_um': 3.0}],
                       mesh={'rules': [band, gap]},
                       layer_row={'layer': 1, 'name': 'metal', 'elevation_um': 0.0, 'thickness_um': 0.2, 'sheet': False,
                                  'material': 'pec'})
    res = _run(spec_path)
    assert res.returncode == 0, res.stdout[-3000:] + res.stderr[-3000:]
    return folder, res.stdout


def test_the_steps_are_announced_in_order(meshed):
    _, out = meshed
    stages = [ln.split('stage: ')[1] for ln in _lines(out) if 'stage: ' in ln]
    assert stages == ['reading the GDS', 'sizing the metal edges', 'building the geometry', 'writing the mesh']


def test_the_log_says_which_sizes_and_rules_were_used(meshed):
    _, out = meshed
    log = '\n'.join(_lines(out))
    assert ('mesh sizes: 2 element(s) across the gap or trace at each metal edge, growing 0.5 per um away from it; '
            'smallest 2.00 um, far 40.0 um, substrate 20.0 um; vacuum box 160 x 160 x 150 um (x -30 .. 130, y -30 .. 130, z -100 .. 50 um)') in log
    assert 'wavelength limit at 10 GHz, 3 elements per wavelength: vacuum 9993 um, substrate 2953 um' in log
    assert 'layer 1: elevation/thickness are not modeled yet' in log
    assert 'mesh rules: 1 whole-body length(s), 1 body piece(s) (regions and bands), 1 gap(s)' in log
    assert '2 conductor group(s) read from the GDS' in log and 'wrote mesh.msh, mesh_tags.json' in log
    assert any(ln.startswith('[qudes-mesh] metal edges: ') and 'size class(es)' in ln for ln in _lines(out))


def test_the_groups_are_the_volumes_the_conductors_and_the_rule_pieces(meshed):
    folder, _ = meshed
    tags = json.loads((folder / 'mesh_tags.json').read_text())
    dims = {name: dim for name, (_tag, dim) in tags.items()}
    assert dims['substrate'] == 3 and dims['vacuum'] == 3
    assert dims['conductor_ground'] == 2 and dims['conductor_pad'] == 2
    assert dims['conductor_ground@refine_band_1_0'] == 2 and dims['refine_gap_1_0'] == 2
    assert not any(name.startswith('metal_edges') for name in tags)  # the helper edges are gone
    assert not any(name.split('___')[0].startswith(('conductor_', 'refine_')) and '___' in name for name in tags)


def test_the_mesh_file_is_msh_2_2_with_tetrahedra_and_no_helper_edges(meshed):
    folder, _ = meshed
    text = (folder / 'mesh.msh').read_text()
    lines = text.splitlines()
    assert lines[:2] == ['$MeshFormat', '2.2 0 8']
    assert 'metal_edges' not in text
    els = lines[lines.index('$Elements') + 2:lines.index('$EndElements')]
    assert int(lines[lines.index('$Elements') + 1]) == len(els)
    assert [int(r.split()[0]) for r in els] == list(range(1, len(els) + 1))  # renumbered after the drop
    assert any(r.split()[1] == '4' for r in els)  # first-order tetrahedra (MSH type 4)
    assert not any(r.split()[1] == '11' for r in els)  # no second-order ones


def test_a_gds_that_does_not_match_the_spec_ends_with_an_error_and_code_2(tmp_path):
    spec_path = _write(tmp_path, signals=[{'name': 'pad', 'layer': 1, 'bbox_um': [45, 45, 55, 55]},
                                          {'name': 'Q9', 'layer': 1, 'bbox_um': [500, 500, 510, 510]}])
    res = _run(spec_path)
    assert res.returncode == 2
    assert '[qudes-mesh] stage: reading the GDS' in res.stdout
    assert '[qudes-mesh] ERROR: conductor(s) missing from the GDS: Q9' in res.stdout
    assert 'Traceback' not in res.stderr
    assert not (tmp_path / 'mesh.msh').exists() and not (tmp_path / 'mesh_tags.json').exists()
