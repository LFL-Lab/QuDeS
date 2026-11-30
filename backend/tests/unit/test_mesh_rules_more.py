"""Fine-mesh rules (services/mesh_rules.py): input validation and the "never
break the viewer" fallbacks that test_mesh_rules_plan.py / test_mesh_features.py
leave out.

Rules pinned down here:
- normalize() rejects, with a numbered message ("Mesh rule 2: ..."), a rule
  without objects, a non-positive mesh length, band width, band mesh length,
  subdivision (width < 0 or length <= 0) or region-override length, two
  subdivisions of one width, and two rules with one name (metal and gap rules
  alike).
- Cuts with fewer than two points are dropped; region overrides are kept as
  {at, length_um}.
- A rule switched to "subdivide" without saved pieces gets the proposed ones;
  when nothing can be proposed it silently stays un-subdivided.
- The previews sent to the viewer (gap region, ground band, subdivision
  pieces) are best-effort: a rule whose shapes vanished from the design, or a
  geometry failure, yields an empty preview instead of an error.
"""
import pytest

from backend.services import mesh_rules as mr
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, s):
    return [[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]]


def _design():
    shapes = [
        {'id': 0, 'component': 'Q1', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': False, 'helper': False, 'polygons': [_sq(-0.05, -0.05, 0.1)], 'lines': []},
        {'id': 1, 'component': 'Q1', 'element': 'cut', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': True, 'helper': False, 'polygons': [_sq(-0.07, -0.07, 0.14)], 'lines': []},
    ]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': [-0.5, -0.5, 0.5, 0.5], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes)}


PAD = [['Q1', 'pad']]


@pytest.mark.parametrize('rule,message', [
    ({'shapes': []}, 'Mesh rule 1 has no objects'),
    ({'shapes': PAD, 'length_um': 0}, 'Mesh rule 1: the mesh length must be positive'),
    ({'shapes': PAD, 'length_um': 2, 'band_um': 0}, 'the band width must be positive'),
    ({'shapes': PAD, 'length_um': 2, 'band_mesh_um': -1}, 'the band mesh length must be positive'),
    ({'shapes': PAD, 'length_um': 2, 'pieces': [{'min_width_um': -1, 'length_um': 3}]}, 'each subdivision needs'),
    ({'shapes': PAD, 'length_um': 2, 'pieces': [{'min_width_um': 5, 'length_um': 0}]}, 'each subdivision needs'),
    ({'shapes': PAD, 'length_um': 2, 'pieces': [{'min_width_um': 5, 'length_um': 3},
                                                 {'min_width_um': 5, 'length_um': 4}]}, 'same width'),
    ({'shapes': PAD, 'length_um': 2, 'overrides': [{'at': [0, 0], 'length_um': 0}]},
     'a region mesh length must be positive'),
    ({'kind': 'gap', 'shapes': [['Q1', 'cut']], 'length_um': 0}, 'the mesh length must be positive'),
])
def test_invalid_rules_are_rejected_with_a_message(rule, message):
    with pytest.raises(mr.MeshRuleError, match=message):
        mr.normalize([rule], _design())


def test_rule_number_in_message_is_its_position():
    good = {'shapes': PAD, 'length_um': 2, 'name': 'a'}
    with pytest.raises(mr.MeshRuleError, match='Mesh rule 2'):
        mr.normalize([good, {'shapes': PAD, 'length_um': -1, 'name': 'b'}], _design())


def test_duplicate_rule_names_rejected_for_metal_and_gap_rules():
    metal = {'shapes': PAD, 'length_um': 2, 'name': 'same'}
    with pytest.raises(mr.MeshRuleError, match='Two mesh rules are named same'):
        mr.normalize([metal, metal], _design())
    gap = {'kind': 'gap', 'shapes': [['Q1', 'cut']], 'length_um': 3, 'name': 'g'}
    with pytest.raises(mr.MeshRuleError, match='Two mesh rules are named g'):
        mr.normalize([gap, gap], _design())


def test_defaults_names_and_band_mesh():
    """Unnamed rules are mesh1, mesh2...; the band mesh is half the band
    width until the user edits it."""
    a, b = mr.normalize([{'shapes': PAD, 'length_um': 2, 'band_um': 20}, {'shapes': PAD, 'length_um': 3}], _design())
    assert (a['name'], b['name']) == ('mesh1', 'mesh2')
    assert a['band_mesh_um'] == 10 and a['band_mesh_edited'] is False
    (c,) = mr.normalize([{'shapes': PAD, 'length_um': 2, 'band_um': 20, 'band_mesh_um': 4}], _design())
    assert c['band_mesh_um'] == 4 and c['band_mesh_edited'] is True  # a typed length counts as the user's
    assert mr.band_mesh_um({'band_mesh_edited': True, 'band_mesh_um': 4, 'band_um': 20}) == 4
    assert mr.band_mesh_um({'band_um': 20}) == 10
    assert mr.band_mesh_um({}) == mr.auto_band_mesh_um(mr.DEFAULT_BAND_UM)


def test_cuts_and_overrides_are_normalized():
    (r,) = mr.normalize([{'shapes': PAD, 'length_um': 2,
                          'cuts': [[[0, 0], [1, 1]], [[5, 5]], []],  # one-point and empty cuts are not cuts
                          'overrides': [{'at': ['0.5', 0], 'length_um': '7'}]}], _design())
    assert r['cuts'] == [[[0.0, 0.0], [1.0, 1.0]]]
    assert r['overrides'] == [{'at': [0.5, 0.0], 'length_um': 7.0}]


def test_gap_rule_has_no_band_or_subdivision():
    (g,) = mr.normalize([{'kind': 'gap', 'shapes': [['Q1', 'cut']], 'length_um': 3, 'band': True,
                          'subdivide': True}], _design())
    assert g['kind'] == 'gap' and g['band'] is False and g['subdivide'] is False and g['pieces'] == []
    assert g['label'] == 'gap: Q1' and g['band_preview'] == [] and g['pieces_preview'] == []
    assert g['gap_preview']  # the empty part of the cutout, for the viewer


def test_subdivide_without_pieces_takes_the_proposed_ones():
    (r,) = mr.normalize([{'shapes': PAD, 'length_um': 2, 'subdivide': True}], _design())
    assert r['pieces'] and r['pieces'][0]['min_width_um'] == 0
    assert r['subdivide'] is True


def test_subdivide_stays_off_when_nothing_can_be_proposed():
    """Shapes that are not in the design have no geometry to subdivide."""
    (r,) = mr.normalize([{'shapes': [['Ghost', 'pad']], 'length_um': 2, 'subdivide': True}], _design())
    assert r['pieces'] == [] and r['subdivide'] is False


def test_auto_pieces_swallows_proposal_errors(monkeypatch):
    def refuse(design, ids):
        raise mr.MeshRuleError('nothing')
    monkeypatch.setattr(mr, 'propose', refuse)
    assert mr._auto_pieces(_design(), PAD) == []


def test_a_narrowest_piece_is_always_added():
    """Subdivisions always start at width 0 (the narrowest metal)."""
    (r,) = mr.normalize([{'shapes': PAD, 'length_um': 2, 'pieces': [{'min_width_um': 30, 'length_um': 6}]}],
                        _design())
    assert [p['min_width_um'] for p in r['pieces']] == [0.0, 30.0]
    assert r['pieces'][0]['length_um'] == 2


# --- previews never raise ----------------------------------------------------

def test_gap_preview_is_empty_for_unknown_or_malformed_rules():
    d = _design()
    assert mr.gap_preview(d, {'shapes': [['Ghost', 'cut']]}) == []
    assert mr.gap_preview(d, {}) == []  # a rule without shapes must not raise


def test_band_preview_is_empty_without_band_or_shapes_or_on_failure(monkeypatch):
    d = _design()
    assert mr.band_preview(d, {'band': False, 'shapes': PAD, 'band_um': 10}) == []
    assert mr.band_preview(d, {'band': True, 'shapes': [['Ghost', 'pad']], 'band_um': 10}) == []
    assert mr.band_preview(d, {'band': True, 'shapes': PAD, 'band_um': 10})  # the normal case
    monkeypatch.setattr(mr, '_band', lambda *a, **k: 1 / 0)
    assert mr.band_preview(d, {'band': True, 'shapes': PAD, 'band_um': 10}) == []


def test_pieces_preview_needs_subdivision_or_cuts_and_a_selection():
    d = _design()
    assert mr.pieces_preview(d, {'shapes': PAD}) == []  # neither subdivide nor cuts
    assert mr.pieces_preview(d, {'shapes': [['Ghost', 'pad']], 'subdivide': True}) == []  # vanished shapes
