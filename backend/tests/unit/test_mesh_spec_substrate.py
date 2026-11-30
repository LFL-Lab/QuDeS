"""The substrate the Palace mesh spec takes from the Model & GDS settings (services/mesh/spec.py).

Permittivity and loss tangent come from the material's entry in the one substrate table (stack_sim.SUBSTRATE_DEFAULTS),
unless the settings type a value of their own.
"""
import pytest

from backend.services import stack_sim
from backend.services.mesh import spec


@pytest.mark.parametrize('material, permittivity, loss_tangent', [
    ('silicon', 11.45, 1e-7), ('sapphire', 10.0, 1e-8), ('germanium', 16.0, 0.0), ('gaas', 12.9, 0.0),
    ('quartz', 3.8, 0.0)])
def test_the_substrate_material_gives_its_permittivity_and_loss_tangent(material, permittivity, loss_tangent):
    got = spec.substrate({'substrate_material': material, 'substrate_thickness': 500})
    assert (got['permittivity'], got['loss_tangent']) == (permittivity, loss_tangent)


def test_a_typed_permittivity_wins_over_the_material():
    got = spec.substrate({'substrate_material': 'quartz', 'substrate_thickness': 500, 'substrate_permittivity': 9.9})
    assert got['permittivity'] == 9.9


def test_there_is_one_substrate_table():
    assert not hasattr(spec, 'SUBSTRATE_DEFAULTS')
