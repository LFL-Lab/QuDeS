"""A tiny SQuADDS database for the tests: the published files' record shape (sim_results / sim_options / design /
contributor), a handful of rows instead of thousands - no network, no download."""
from __future__ import annotations

import json
from pathlib import Path

from backend.services.squadds.library import CAVITY_FILE, QUBIT_FILE


def qubit_record(cross_length: int, claw_length: int, c_ground: float, c_claw: float) -> dict:
    return {
        'sim_results': {'cross_to_ground': c_ground, 'claw_to_ground': 90.0, 'cross_to_claw': c_claw, 'cross_to_cross': c_ground,
                        'claw_to_claw': 95.0, 'ground_to_ground': 300.0, 'units': 'fF'},
        'sim_options': {'setup': {'name': 'sweep_setup', 'max_passes': 30}, 'renderer_options': {'Lj': '10nH'},
                        'simulator': 'Ansys HFSS'},
        'design': {'design_options': {
            'pos_x': '-1500um', 'pos_y': '1200um', 'orientation': '-90', 'chip': 'main', 'layer': '1',
            'connection_pads': {'readout': {'connector_type': '0', 'claw_length': f'{claw_length}um', 'ground_spacing': '10um',
                                            'claw_width': '15um', 'claw_gap': '5.1um', 'claw_cpw_length': '40um',
                                            'claw_cpw_width': '10um', 'connector_location': '90'}},
            'cross_width': '30um', 'cross_length': f'{cross_length}um', 'cross_gap': '30um', 'hfss_inductance': 9.686e-09},
            'design_tool': 'qiskit-metal'},
        'contributor': {'group': 'Group', 'PI': 'PI', 'institution': 'University', 'uploader': 'test', 'date_created': '2024-01-01'},
    }


def cavity_record(freq_ghz: float, kappa_khz: float, claw_length: int, total_length: int, coupling_length: int,
                  coupler_type: str = 'CLT', resonator_type: str = 'quarter') -> dict:
    return {
        'sim_options': {'setup': {'name': 'Setup', 'max_passes': 50}, 'simulator': 'Ansys HFSS'},
        'sim_results': {'cavity_frequency': freq_ghz * 1e9, 'kappa': kappa_khz * 1e3, 'units': 'Hz'},
        'design': {'design_options': {
            'claw_opts': {'connection_pads': {'readout': {'connector_location': '90', 'connector_type': '0',
                                                          'claw_length': f'{claw_length}um', 'ground_spacing': '4.1um',
                                                          'claw_gap': '5.1um', 'claw_width': '15um', 'claw_cpw_width': '11.7um',
                                                          'claw_cpw_length': '0um'}},
                          'orientation': '-90', 'pos_x': '-1500um', 'cross_length': '0um', 'cross_width': '0um', 'cross_gap': '0um'},
            'cpw_opts': {'fillet': '49.9um', 'total_length': f'{total_length}um', 'trace_width': '11.7um', 'trace_gap': '5.1um',
                         'lead': {'start_straight': '50um'},
                         'pin_inputs': {'start_pin': {'component': 'cplr', 'pin': 'second_end'},
                                        'end_pin': {'component': 'claw', 'pin': 'readout'}},
                         'meander': {'spacing': '100um', 'asymmetry': '-175.0um'}},
            'cplr_opts': {'prime_width': '11.7um', 'prime_gap': '5.1um', 'second_width': '11.7um', 'second_gap': '5.1um',
                          'coupling_space': '7.9um', 'coupling_length': f'{coupling_length}um', 'open_termination': False,
                          'down_length': '50um', 'orientation': '-90'}},
            'coupler_type': coupler_type, 'resonator_type': resonator_type, 'design_tool': 'qiskit-metal'},
        'notes': {},
        'contributor': {'group': 'Group', 'PI': 'PI', 'institution': 'University', 'uploader': 'test', 'date_created': '2024-01-01'},
    }


QUBITS = [qubit_record(180, 150, 100.0, 3.0), qubit_record(200, 150, 120.0, 4.0), qubit_record(220, 200, 140.0, 5.0),
          qubit_record(240, 200, 160.0, 6.0)]
CAVITIES = [cavity_record(5.5, 100.0, 150, 4800, 200), cavity_record(6.2, 150.0, 150, 4200, 300),
            cavity_record(7.0, 250.0, 200, 3700, 400), cavity_record(6.0, 50.0, 200, 4000, 300, 'NCap', 'half')]


def write(folder: Path) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / QUBIT_FILE).write_text(json.dumps(QUBITS), encoding='utf-8')
    (folder / CAVITY_FILE).write_text(json.dumps(CAVITIES), encoding='utf-8')
    return folder


def import_squadds_quietly(tmp_dir) -> None:
    """Imports SQuADDS with the temp folder in `tmp_dir`: it brings pyaedt, which leaves a log in the temp folder
    (the system one by default) when imported. The worker gets the same through its environment (store.child_env)."""
    import tempfile

    old, tempfile.tempdir = tempfile.tempdir, str(tmp_dir)
    try:
        import squadds.core.analysis  # noqa: F401
    finally:
        tempfile.tempdir = old
