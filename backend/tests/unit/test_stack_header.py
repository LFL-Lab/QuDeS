"""A chip's script carries its stack (layout/stack.py stack_header): written when a stacked design is saved (files.save),
read back when Simulate loads the chip (design_loader._attach_stack) - each chip with its level, place, height, which way
it faces and its own script's path - so a Q2D cross-section can cut every chip of the stack."""
from pathlib import Path

import pytest

from backend.services import design_loader
from backend.services.layout import files, stack


def _doc():
    return {'tool': 'metal', 'name': 'pair', 'chip': {'size_x': 5, 'size_y': 5}, 'instances': [], 'connections': [],
            'stack': [{'id': 'chip1', 'name': '', 'size_x': 5, 'size_y': 5, 'thickness': 0.5, 'material': 'silicon',
                       'flipped': False, 'dx': 0, 'dy': 0, 'gap': 0},
                      {'id': 'chip2', 'name': 'readout', 'size_x': 4, 'size_y': 4, 'thickness': 0.5, 'material': 'sapphire',
                       'flipped': True, 'dx': 0.2, 'dy': 0, 'gap': 0.01}]}


def test_the_header_says_every_chip_of_the_stack_and_reads_back():
    from backend.services.layout import document as docmod
    doc = docmod.normalize(_doc())
    line = stack.stack_header(doc, 'pair', 'chip2')
    assert line.startswith('# qudes-stack: ')
    info = stack.read_stack_header(f'import x\n\n{line}\n')
    assert info['active'] == 'chip2'
    one, two = info['chips']
    assert (one['label'], one['z_bottom'], one['z_top'], one['z_face'], one['script']) == ('Level 1', -0.5, 0.0, 0.0, 'pair_chip1.py')
    assert (two['label'], two['flipped'], two['material'], two['dx']) == ('Level 2 · readout', True, 'sapphire', 0.2)
    assert (two['z_bottom'], two['z_face']) == (pytest.approx(0.01), pytest.approx(0.01))
    assert stack.read_stack_header('import x\n') is None


def test_a_saved_stack_puts_the_header_in_each_chips_script_and_simulate_finds_the_others(tmp_path):
    out = files.save(_doc(), {'chip1': '# qudes: metal\nprint(1)\n', 'chip2': '# qudes: metal\nprint(2)\n'}, str(tmp_path))
    for chip in ('chip1', 'chip2'):
        text = Path(out['chip_scripts'][chip]).read_text(encoding='utf-8')
        assert text.startswith('# qudes: metal') and stack.read_stack_header(text)['active'] == chip
    result = {'ok': True, 'design': {'shapes': []}}
    design_loader._attach_stack(Path(out['chip_scripts']['chip1']), result)
    s = result['design']['stack']
    assert s['active'] == 'chip1'
    assert [Path(c['script']) for c in s['chips']] == [tmp_path / 'pair_chip1.py', tmp_path / 'pair_chip2.py']
