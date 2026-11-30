"""The initial mesh's automatic element sizes (services/mesh/mesher.py: wavelength_limits, sizing, grading_distance,
local_widths, edge_classes) - the corners of the rules that test_mesh_spec.py does not pin. Pure helpers: no Meshwell.

How the sizing works (the mesher's docstring, in short):
- the wavelength limit: an element is at most lambda0 / per_wavelength in the vacuum and lambda0 / (per_wavelength x
  sqrt(eps_r)) in the substrate, lambda0 = c / freq; no frequency or no count (or a non-positive one) means no limit;
  a permittivity below 1 counts as 1 (the substrate is never coarser than the vacuum)
- the far size (away from the metal) is the mesh tab's max size (the substrate half of it); without one the wavelength
  alone; without either an eighth of the chip's larger side (at least 4 x the floor), the substrate half of that.
  The wavelength always caps both, and the floor never exceeds them
- the floor (smallest element) is the tab's min size, 0.2 um when blank or 0
- elements across the gap / trace at an edge (`edge_cells`) is at least 0.5 (blank or 0: 4); the growth per um away
  from an edge is held between 0.01 and 2 (blank or 0: 0.3)
- each metal edge piece is sized by its local width / edge_cells, between the floor and the smallest of the far size,
  the substrate size and EDGE_MAX_UM (50 um); sizes are rounded DOWN to steps of 2^(1/4) above the floor, one class
  (one Gmsh grading field) per step
"""
import math

import numpy as np
import pytest
from shapely.geometry import MultiLineString, box
from shapely.ops import unary_union

from backend.services.mesh import mesher

LAMBDA0_10GHZ_UM = 29979.2458


def _spec(span=1000.0, eps=11.45, **mesh):
    return {'domain': {'metal_bounds_um': [0.0, 0.0, span, span / 2]}, 'substrate': {'permittivity': eps},
            'mesh': {'min_um': None, 'max_um': None, 'freq_ghz': None, 'per_wavelength': None, **mesh}}


# ---------------------------------------------------------------- the wavelength limit

def test_a_negative_frequency_or_count_means_no_wavelength_limit():
    assert mesher.wavelength_limits(_spec(freq_ghz=-1, per_wavelength=3)) is None
    assert mesher.wavelength_limits(_spec(freq_ghz=10, per_wavelength=-3)) is None
    assert mesher.wavelength_limits({'domain': {}}) is None  # a spec without a mesh section


def test_a_permittivity_below_one_or_missing_counts_as_vacuum():
    low = mesher.wavelength_limits(_spec(eps=0.5, freq_ghz=10, per_wavelength=3))
    assert low['substrate_um'] == pytest.approx(low['vacuum_um']) == pytest.approx(LAMBDA0_10GHZ_UM / 3)
    missing = mesher.wavelength_limits({'mesh': {'freq_ghz': 10, 'per_wavelength': 3}})
    assert missing['substrate_um'] == pytest.approx(missing['vacuum_um'])


# ---------------------------------------------------------------- far size, floor and the clamps

def test_without_a_max_size_or_a_wavelength_the_far_size_is_an_eighth_of_the_chip():
    s = mesher.sizing(_spec(span=1000.0))  # 1000 x 500 um of metal: the larger side counts
    assert s['far_um'] == pytest.approx(125.0) and s['substrate_um'] == pytest.approx(62.5)
    assert s['span_um'] == 1000.0 and s['wavelength'] is None and s['min_um'] == mesher.FLOOR_UM


def test_a_tiny_chip_still_gets_a_far_size_of_four_floors():
    s = mesher.sizing(_spec(span=10.0, min_um=1.0))  # 10 / 8 = 1.25 < 4 x 1 um
    assert s['far_um'] == 4.0 and s['substrate_um'] == 2.0 and s['min_um'] == 1.0


def test_the_floor_is_cut_down_to_the_substrate_size():
    s = mesher.sizing(_spec(min_um=3.0, max_um=4.0))  # substrate = 4 / 2 = 2 um: below the 3 um floor
    assert (s['far_um'], s['substrate_um'], s['min_um']) == (4.0, 2.0, 2.0)


@pytest.mark.parametrize('blank', [None, 0])
def test_a_blank_or_zero_field_takes_the_default(blank):
    s = mesher.sizing(_spec(min_um=blank, edge_cells=blank, growth=blank))
    assert s['min_um'] == mesher.FLOOR_UM and s['edge_cells'] == mesher.EDGE_CELLS and s['growth'] == mesher.GROWTH


def test_elements_across_and_growth_are_held_to_sane_ranges():
    low = mesher.sizing(_spec(edge_cells=0.1, growth=0.001))
    assert low['edge_cells'] == 0.5 and low['growth'] == 0.01
    high = mesher.sizing(_spec(edge_cells=20, growth=5))
    assert high['edge_cells'] == 20.0 and high['growth'] == 2.0


def test_the_sizes_are_floats_even_from_integer_settings():
    s = mesher.sizing(_spec(max_um=100))
    assert isinstance(s['far_um'], float) and isinstance(s['substrate_um'], float) and s['substrate_um'] == 50.0


def test_the_grading_reaches_the_far_size_over_at_least_ten_edge_sizes():
    # far 10, h 9: (10 - 9) / 0.3 = 3.3 um would be too abrupt -> 10 x 9 um
    assert mesher.grading_distance({'far_um': 10.0, 'growth': 0.3}, 9.0) == pytest.approx(90.0)
    # an edge as coarse as the far size: still graded over ten of its elements
    assert mesher.grading_distance({'far_um': 5.0, 'growth': 0.3}, 5.0) == pytest.approx(50.0)


# ---------------------------------------------------------------- local widths and edge classes

def test_no_pieces_have_no_widths():
    assert mesher.local_widths(np.zeros((0, 4)), box(0, 0, 1, 1).boundary, reach=10.0).shape == (0,)


def test_a_piece_with_no_outline_around_it_is_as_wide_as_the_reach():
    piece = np.array([[0.0, 0.0, 10.0, 0.0]])
    assert mesher.local_widths(piece, MultiLineString(), reach=7.0)[0] == 7.0


def test_no_edges_give_no_size_classes():
    size = {'min_um': 0.2, 'far_um': 100.0, 'substrate_um': 50.0, 'edge_cells': 4.0, 'growth': 0.3}
    assert mesher.edge_classes([], MultiLineString(), size) == []


def test_an_edge_facing_nothing_is_capped_at_the_edge_maximum():
    """A big pad alone: straight across its edges nothing is nearer than the reach (edge_cells x 50 um), so the middle
    pieces get the coarsest step at or below EDGE_MAX_UM; pieces next to a corner see the other side of the corner and
    are finer. Every class is a step of 2^(1/4) above the floor."""
    pad = box(0, 0, 1000, 1000)
    size = {'min_um': 0.2, 'far_um': 1000.0, 'substrate_um': 300.0, 'edge_cells': 4.0, 'growth': 0.3}
    classes = mesher.edge_classes([pad.exterior], unary_union([pad]).boundary, size)
    sizes = [h for h, _ in classes]
    assert sizes == sorted(sizes) and len(sizes) > 1
    assert sizes[-1] == pytest.approx(0.2 * 2 ** (31 / 4))  # 50 um rounded down: 0.2 x 2^7.75 = 43.05 um
    assert all(h <= mesher.EDGE_MAX_UM for h in sizes)
    for h in sizes:
        step = math.log(h / 0.2) / math.log(mesher.SIZE_STEP)
        assert step == pytest.approx(round(step), abs=1e-6)
    assert sum(len(lines) for _, lines in classes) == 4 * 50  # 4 x 1000 um in 20 um pieces, each in one class


def test_the_substrate_size_caps_the_edges_too():
    pad = box(0, 0, 1000, 1000)
    size = {'min_um': 0.2, 'far_um': 1000.0, 'substrate_um': 3.0, 'edge_cells': 4.0, 'growth': 0.3}
    classes = mesher.edge_classes([pad.exterior], pad.boundary, size)
    assert classes[-1][0] == pytest.approx(0.2 * 2 ** (15 / 4))  # 3 um rounded down to its step: 2.69 um
