"""Hand-applied ground patches (services/layout/ground_patches.py): checked in the document, turned into the chip's cut-outs
and fills in its own frame (a flipped chip's x the other way), and built into a stack chip's second pass and a single chip."""
import pytest

from backend.services.layout import document as docmod
from backend.services.layout import ground_patches as gp
from backend.services.layout import manager

SQ = [[0.1, 0.0], [0.2, 0.0], [0.2, 0.1], [0.1, 0.1]]


def _stack(**over):
    return docmod.normalize({
        'tool': 'gdsfactory', 'name': 'p',
        'stack': [{'id': 'c1', 'size_x': 5, 'size_y': 5, 'thickness': 0.5},
                  {'id': 'c2', 'size_x': 5, 'size_y': 5, 'thickness': 0.5, 'flipped': True, 'gap': 0.012, 'dx': 0.2}],
        'instances': [], 'connections': [], **over})


def test_the_document_keeps_good_patches_and_refuses_bad_ones():
    d = _stack(ground_patches=[{'id': 'GP1', 'chip': 'c2', 'kind': 'cut', 'polygon': SQ, 'rule': 'G1', 'note': 'sliver'}])
    assert d['ground_patches'] == [{'id': 'GP1', 'kind': 'cut', 'polygon': SQ, 'chip': 'c2', 'rule': 'G1', 'note': 'sliver'}]
    for bad, why in [({'kind': 'paint', 'polygon': SQ}, 'kind'), ({'kind': 'cut', 'polygon': SQ[:2]}, 'three points'),
                     ({'kind': 'cut', 'polygon': SQ, 'chip': 'c9'}, 'chip')]:
        with pytest.raises(docmod.LayoutDocError, match=why):
            _stack(ground_patches=[bad])
    assert 'ground_patches' not in _stack()


def test_patches_land_in_their_chips_frame_in_um():
    d = _stack(ground_patches=[{'chip': 'c2', 'kind': 'cut', 'polygon': SQ}, {'chip': 'c1', 'kind': 'fill', 'polygon': SQ}])
    got = gp.polygons(d)
    xs = [p[0] for p in got['c2']['cut'][0][0]]
    assert sorted(set(xs)) == [pytest.approx(0.0), pytest.approx(100.0)]  # x_chip = dx - x: 0.2 - 0.1 / 0.2 - 0.2 mm
    assert got['c1']['fill'][0][0][1] == [200.0, 0.0] and got['c1']['cut'] == []


def test_a_stack_chip_is_built_again_with_its_patches(monkeypatch):
    built = []

    def fake_build(doc):
        built.append(doc)
        return {'ok': True, 'design': {'units': 'mm', 'shapes': [], 'ground': [], 'components': [], 'chips': [{}], 'layers': [1]}}

    monkeypatch.setattr(manager, '_require', lambda tool: None)
    monkeypatch.setattr(manager, '_build_chip', fake_build)
    manager.build(_stack(ground_patches=[{'chip': 'c1', 'kind': 'cut', 'polygon': SQ}, {'chip': 'c1', 'kind': 'fill', 'polygon': SQ}]))
    assert len(built) == 3 and len(built[-1]['cutouts_um']) == 1 and len(built[-1]['fills_um']) == 1


def test_a_single_chip_gets_its_patches_too(monkeypatch):
    built = []
    monkeypatch.setattr(manager, '_require', lambda tool: None)
    monkeypatch.setattr(manager, '_build_chip', lambda doc: built.append(doc) or {'ok': True})
    manager.build(docmod.normalize({'tool': 'gdsfactory', 'name': 's', 'instances': [], 'connections': [],
                                    'ground_patches': [{'kind': 'fill', 'polygon': SQ}]}))
    assert built[0]['fills_um'] == [[[[100.0, 0.0], [200.0, 0.0], [200.0, 100.0], [100.0, 100.0]]]]
