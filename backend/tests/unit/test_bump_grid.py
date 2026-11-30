"""bump_grid: a stack design's predetermined bump positions (a square lattice), kept with the design."""
import pytest

from backend.services.layout import document as docmod
from backend.tests.unit.stack_sizes import BUMP, UBM


def _stack(**over):
    chip = {'size_x': 5, 'size_y': 5, 'thickness': 0.5}
    return {'tool': 'metal', 'name': 'd', 'chip': {'size_x': 5, 'size_y': 5}, 'instances': [], 'connections': [],
            'stack': [{'id': 'chip1', **chip}, {'id': 'chip2', **chip, 'flipped': True, 'gap': 0.003}], **over}


def test_a_stack_keeps_its_grid():
    out = docmod.normalize(_stack(bump_grid={'pitch': 0.12, 'x': 0.03, 'y': 0.03}))
    assert out['bump_grid'] == {'pitch': 0.12, 'x': 0.03, 'y': 0.03}
    assert docmod.normalize(_stack(bump_grid={'pitch': '0.12'}))['bump_grid'] == {'pitch': 0.12, 'x': 0.0, 'y': 0.0}


def test_without_one_nothing_is_written():
    assert 'bump_grid' not in docmod.normalize(_stack())


@pytest.mark.parametrize('grid', [{'pitch': 0}, {'pitch': -1}, {'x': 1}, 'grid'])
def test_a_bad_grid_is_refused(grid):
    with pytest.raises(docmod.LayoutDocError, match='bump_grid'):
        docmod.normalize(_stack(bump_grid=grid))


def test_a_stack_keeps_its_grid_beside_its_bumps_and_their_groups():
    """Illustrative sizes: a 200 um grid offset by 100 um, two groups of three bumps 40 um apart, the first of each on a
    grid point - the grid, the bumps and the groups all come back as they were."""
    grid = {'pitch': 0.2, 'x': 0.1, 'y': 0.1}
    starts = [(-0.3, 0.5), (0.5, -0.3)]
    bumps = [{'id': f'B{3 * g + k + 1}', 'kind': 'bump', 'shape': 'round', 'x': x, 'y': round(y - 0.04 * k, 6), 'size': BUMP, 'chip': 'chip1'}
             for g, (x, y) in enumerate(starts) for k in range(3)]
    groups = [{'id': f'G{g + 1}', 'members': [f'B{3 * g + k + 1}' for k in range(3)]} for g in range(len(starts))]
    doc = docmod.normalize(_stack(bump_grid=grid, fixtures=bumps, bump_groups=groups, bump_pads={'middle': UBM}))
    assert doc['bump_grid'] == grid
    on = [f for f in doc['fixtures'] if f['kind'] == 'bump'
          and all(abs((f[k] - grid[k]) / grid['pitch'] - round((f[k] - grid[k]) / grid['pitch'])) * grid['pitch'] < 0.0005 for k in ('x', 'y'))]
    on_ids = {f['id'] for f in on}
    assert [g['members'] for g in doc['bump_groups']] == [g['members'] for g in groups]
    assert all(sum(m in on_ids for m in g['members']) == 1 for g in doc['bump_groups'])
    assert len(on) == len(doc['bump_groups'])


def test_a_stack_keeps_its_predetermined_hardstop_positions():
    lines = [1.5, -1.5, -0.5, 0.5, 1.5]  # any order, a repeat: kept sorted, once
    out = docmod.normalize(_stack(hardstop_grid={'x': lines, 'y': ['-1', 1]}))
    assert out['hardstop_grid'] == {'x': [-1.5, -0.5, 0.5, 1.5], 'y': [-1.0, 1.0]}
    assert 'hardstop_grid' not in docmod.normalize(_stack())
    for bad in ({'x': [1]}, {'x': [], 'y': [1]}, {'x': ['a'], 'y': [1]}, [1, 2]):
        with pytest.raises(docmod.LayoutDocError, match='hardstop_grid'):
            docmod.normalize(_stack(hardstop_grid=bad))
