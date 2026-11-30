"""The code the Component Builder writes (services/sketch/codegen_metal.py, codegen_cells.py) is the same text every
time the same component is saved: the names an element test or an attachment's pins are checked against are written
as a sorted set literal, not as Python's set repr, whose order follows string hashing (PYTHONHASHSEED)."""
import json
import os
import subprocess
import sys
from pathlib import Path

from backend.services.sketch import codegen_cells, codegen_metal, model
from backend.tests import sketch_cases as cases

ROOT = Path(__file__).resolve().parents[3]

# every case of the golden file, plus a claw with two pins (a set of two pin names), for each tool
_SCRIPT = """
import json, sys
from backend.services.sketch import codegen_cells, codegen_metal, model
from backend.tests import sketch_cases as cases
defs = [f() for name, f in cases.CASES.items() if name != 'unknown_names']  # that case is an error by design
two = cases.claw_cross()
two['name'] = 'TwoPinClaw'
two['pins'].append({'name': 'b', 'x': 'arm + gap', 'y': '0', 'angle': '180', 'width': '6'})
two['shapes'][3]['pins'] = ['a', 'b']
defs.append(two)
out = []
for d in defs:
    d = model.normalize(d)
    out += [codegen_metal.generate(d), codegen_cells.generate(d, 'gdsfactory'), codegen_cells.generate(d, 'gdswell')]
json.dump(out, sys.stdout)
"""


def _generated(seed: str) -> list[str]:
    env = {**os.environ, 'PYTHONHASHSEED': seed}
    run = subprocess.run([sys.executable, '-c', _SCRIPT], cwd=ROOT, env=env, capture_output=True, text=True, check=True)
    return json.loads(run.stdout)


def test_the_generated_code_does_not_depend_on_string_hashing():
    first = _generated('0')
    for seed in ('1', '2', '3', '4', '5', '6', '7'):
        assert _generated(seed) == first, f'PYTHONHASHSEED={seed}'


def test_names_are_written_as_a_sorted_set():
    d = model.normalize(cases.booleans())
    for src in (codegen_metal.generate(d), codegen_cells.generate(d, 'gdsfactory'), codegen_cells.generate(d, 'gdswell')):
        assert "{'knob', 'trace'}" in src and "{'teeth', 'tooth'}" in src
    two = cases.claw_cross()
    two['name'] = 'TwoPinClaw'
    two['pins'].append({'name': 'b', 'x': 'arm + gap', 'y': '0', 'angle': '180', 'width': '6'})
    two['shapes'][3]['pins'] = ['a', 'b']
    src = codegen_metal.generate(model.normalize(two))
    assert "if q[0] in {'a_east', 'b_east'}]" in src and "if q[0] not in {'a_east', 'b_east'}]" in src


def test_set_code_is_a_set_literal_of_the_same_names():
    assert codegen_metal.set_code(['b', 'a', 'b']) == "{'a', 'b'}"
    assert codegen_metal.set_code({'x': 1}) == "{'x'}"
    assert codegen_metal.set_code([]) == 'set()'
    for names in (['tooth', 'teeth', "it's"], ['one'], []):
        assert eval(codegen_metal.set_code(names)) == set(names)
