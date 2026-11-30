"""Read the designs and setups of an .aedt project from the file itself, without AEDT.

An .aedt file is text made of nested ``$begin 'Name'`` ... ``$end 'Name'`` blocks with ``key=value`` lines. The
designs are the project's top-level ``*Model`` blocks (HFSSModel, Q3DModel, Maxwell3DModel and so on) that carry a
``Name=``. Each design's ``SolveSetups`` block holds its setups, with their ``Sweeps`` inside, and its
``OptimetricsSetups`` block holds the parametric and optimization setups.

Only these few blocks are looked at. The geometry and binary sections are skipped over.
"""
from __future__ import annotations

import re
from pathlib import Path

BEGIN = re.compile(r"^\s*\$begin '([^']*)'")
END = re.compile(r"^\s*\$end '([^']*)'")
KEY = re.compile(r"^\s*([A-Za-z][\w ]*)=(.*)$")


class AedtFileError(ValueError):
    """The path is not an .aedt project file."""


def _val(raw: str) -> str:
    """Strip whitespace and one pair of surrounding single quotes from a raw value."""
    raw = raw.strip()
    if len(raw) >= 2 and raw[0] == raw[-1] == "'":
        return raw[1:-1]
    return raw


def list_setups(path: str | Path) -> dict:
    """List the designs of an .aedt project with their setups, sweeps and Optimetrics setups.

    Parameters
    ----------
    path : str or Path
        The .aedt project file.

    Returns
    -------
    dict
        ``{'designs': [...]}``. Each design is ``{'name', 'type', 'solution_type', 'setups', 'optimetrics'}``, where
        ``type`` is the model kind ('HFSS', 'Q3D', ...), each setup is ``{'name', 'type', 'enabled', 'sweeps'}`` with
        ``sweeps`` a list of names, and ``optimetrics`` is a list of names.

    Raises
    ------
    AedtFileError
        If `path` is not an existing file with the .aedt suffix.
    """
    project_path = Path(path)
    if not project_path.is_file() or project_path.suffix.lower() != '.aedt':
        raise AedtFileError(f'Not an .aedt project: {project_path}')
    designs: list[dict] = []
    stack: list[str] = []
    design = None        # the design block being read
    design_depth = None  # stack depth of that design block
    setup = None         # the setup block being read
    with open(project_path, 'r', encoding='utf-8', errors='replace') as fh:
        for line in fh:
            match = BEGIN.match(line)
            if match:
                name = match.group(1)
                stack.append(name)
                if design_depth is None and len(stack) == 2 and name.endswith('Model'):
                    design = {'name': None, 'type': name[:-len('Model')], 'solution_type': None,
                              'setups': [], 'optimetrics': []}
                    design_depth = len(stack)
                elif design is not None:
                    parent = stack[-2]
                    grandparent = stack[-3] if len(stack) >= 3 else None
                    if parent == 'SolveSetups':
                        setup = {'name': name, 'type': None, 'enabled': True, 'sweeps': []}
                        design['setups'].append(setup)
                    elif parent == 'Sweeps' and setup is not None and grandparent == setup['name']:
                        setup['sweeps'].append(name)
                    elif parent == 'OptimetricsSetups':
                        design['optimetrics'].append(name)
                continue

            match = END.match(line)
            if match:
                if stack:
                    closed = stack.pop()
                    if setup is not None and closed == setup['name'] and stack and stack[-1] == 'SolveSetups':
                        setup = None
                if design_depth is not None and len(stack) < design_depth:
                    if design and design['name']:
                        designs.append(design)
                    design, design_depth, setup = None, None, None
                continue

            if design is None:
                continue
            match = KEY.match(line)
            if not match:
                continue
            key, value = match.group(1), _val(match.group(2))
            if len(stack) == design_depth:
                if key == 'Name' and design['name'] is None:
                    design['name'] = value
                elif key == 'SolutionType' and design['solution_type'] is None:
                    design['solution_type'] = value
            elif setup is not None and stack[-1] == setup['name']:
                if key == 'SetupType':
                    setup['type'] = value
                elif key in ('IsEnabled', 'Enabled'):
                    setup['enabled'] = value.lower() != 'false'
    return {'designs': designs}


def solve_targets(info: dict) -> list[dict]:
    """List the ``-batchsolve`` targets of a project for a picker.

    Parameters
    ----------
    info : dict
        The result of :func:`list_setups`.

    Returns
    -------
    list of dict
        ``{'value', 'label', 'design'}`` entries. For each design there is one entry for the design as a whole
        (``'Design'``), one per setup (``'Design:Nominal:Setup'``) and one per Optimetrics setup
        (``'Design:Optimetrics:Name'``).
    """
    targets = []
    for design in info['designs']:
        name = design['name']
        label = name
        if design.get('solution_type'):
            label += f" ({design['solution_type']})"
        targets.append({'value': name, 'label': f'{label} - all setups', 'design': name})
        for setup in design['setups']:
            sweeps = f" + sweeps {', '.join(setup['sweeps'])}" if setup['sweeps'] else ''
            disabled = '' if setup['enabled'] else ' (disabled)'
            targets.append({'value': f"{name}:Nominal:{setup['name']}", 'design': name,
                            'label': f"{name} / {setup['name']}{sweeps}" + disabled})
        for optimetrics in design['optimetrics']:
            targets.append({'value': f'{name}:Optimetrics:{optimetrics}', 'design': name,
                            'label': f'{name} / {optimetrics} (Optimetrics)'})
    return targets
