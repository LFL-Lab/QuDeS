"""Parsers for what the results export (results_export.py) gets out of AEDT.

Pure Python with no pyaedt, so the web server and the tests can use them:

parse_tables
    The text tables AEDT writes for convergence, mesh statistics and the solver profile.
parse_aedtplt
    The mesh as triangles, from an exported "Mesh" field plot.
sparam_traces
    Raw S-parameter data to JSON-ready traces.

AEDT's text exports have no schema we can rely on across versions, so the table parser is deliberately tolerant: a
header row followed by numeric rows, with cells split on tabs, commas, '|' or runs of spaces. Callers keep the raw
text next to the parsed tables.
"""
from __future__ import annotations

import math
import re

_SPLIT = re.compile(r'\t+|,|\||\s{2,}')  # AEDT 2025 writes convergence as 'Pass Number|Solved Elements|...|'
_RULE = re.compile(r'^\s*[=\-_*]{3,}\s*$')  # a '=====' line between the parts of a report
_NUM = re.compile(r'^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?%?$')
_NONE = {'n/a', 'na', 'nan', '-', '--', ''}

_ELEMENTS_HEADER = 2  # numbers at the start of an aedtplt Elements(...) list
_ELEMENT_HEADER = 5  # numbers before each element's node numbers
_MIN_ELEMENTS_NUMBERS = 8  # an Elements(...) list shorter than this holds no element


def safe_name(name: str) -> str:
    """A design / setup / object name as a file or folder name, never empty, '.', '..' or hidden (leading dot)."""
    cleaned = re.sub(r'[^\w.\-]+', '_', name).strip('_')
    return 'x' if not cleaned or cleaned.startswith('.') else cleaned


def _cells(line: str) -> list[str]:
    """The cells of a table line, without trailing empty cells.

    Empty cells are kept only on tab-separated lines, where they mark a blank column.
    """
    cells = [cell.strip() for cell in _SPLIT.split(line.strip()) if cell.strip() != '' or '\t' in line]
    while cells and not cells[-1]:
        cells.pop()
    return cells


def _number(cell: str):
    """float / int for a numeric cell (units after a space are dropped), None for N/A, else the text."""
    text = cell.strip()
    if text.lower() in _NONE:
        return None
    first = text.split()[0] if text.split() else text
    if not _NUM.match(first):
        return text
    value = float(first.rstrip('%'))
    if re.fullmatch(r'[+-]?\d+', first):
        return int(value)
    return value


def _is_numeric_row(cells: list[str]) -> bool:
    """Whether a line is a table row: its first cell is a number and at most one cell is neither number nor N/A."""
    if len(cells) < 2:
        return False
    if not isinstance(_number(cells[0]), (int, float)):
        return False
    numeric = 0
    for cell in cells:
        value = _number(cell)
        if isinstance(value, (int, float)) or value is None:
            numeric += 1
    return numeric >= max(2, len(cells) - 1)


def parse_tables(text: str) -> list[dict]:
    """Every table in an AEDT text export: ``[{'title', 'columns', 'rows'}]``.

    A table is a run of numeric rows (first cell a number) with the closest preceding non-numeric line as its header.
    The line before that, if it is not another table's row, is the title. Numeric cells become numbers, "N/A" becomes
    None, and anything else stays text.
    """
    tables: list[dict] = []
    current: dict | None = None
    recent_text: list[str] = []  # the last two non-blank, non-table lines
    for line in text.splitlines():
        if not line.strip():
            current = None
            continue
        cells = _cells(line)
        if _is_numeric_row(cells) and (current is not None or recent_text):
            if current is None:
                header = _cells(recent_text[-1])
                if len(header) == len(cells):
                    columns = header
                else:
                    columns = [f'Column {index + 1}' for index in range(len(cells))]
                title = recent_text[-2].strip() if len(recent_text) > 1 else ''
                current = {'title': title, 'columns': columns, 'rows': []}
                tables.append(current)
            current['rows'].append([_number(cell) for cell in cells[:len(current['columns'])]])
        else:
            current = None
            if not _RULE.match(line):  # a ruler line is neither a header nor a title
                recent_text = (recent_text + [line])[-2:]
    return tables


def parse_mesh_stats(text: str) -> dict:
    """``{'tables': [...], 'raw': text}``; ``tables`` is empty when nothing table-like was found."""
    return {'tables': parse_tables(text), 'raw': text}


_FIELD = re.compile(r'^\s*([A-Za-z][\w .%()/-]*?)\s*:\s*(.+?)\s*$')


def _criteria(text: str) -> list[dict]:
    """The stop criteria in the head of an AEDT convergence report, in order.

    They come from blocks such as::

        Criterion : Max Mag. Delta S
        Target    : 0.002
        Current   : 0.00030154
        Converged : Yes

    Returns
    -------
    list of dict
        ``[{'name', 'target', 'current', 'converged'}]``. Target and current are numbers or None. Converged is True
        or False, or None when the report does not say.
    """
    criteria: list[dict] = []
    for line in text.splitlines():
        match = _FIELD.match(line)
        if not match:
            continue
        key, value = match.group(1).strip().lower(), match.group(2)
        if key == 'criterion':
            criteria.append({'name': value, 'target': None, 'current': None, 'converged': None})
        elif criteria and key in ('target', 'current'):
            number = _number(value)
            criteria[-1][key] = number if isinstance(number, (int, float)) else None
        elif criteria and key == 'converged':
            criteria[-1]['converged'] = value.strip().lower() in ('yes', 'true')
    return criteria


def parse_convergence(text: str) -> dict:
    """``{'tables': [...], 'criteria': [...], 'raw': text}``.

    The first table's first column is the pass number. ``criteria`` are the stop criteria the report states (see
    ``_criteria``), empty when it names none.
    """
    return {'tables': parse_tables(text), 'criteria': _criteria(text), 'raw': text}


# ----------------------------------------------------------------- mesh plot

def _numbers(line: str) -> list[float]:
    """The comma-separated numbers between the first '(' and the last ')' of a line."""
    body = line[line.find('(') + 1:line.rfind(')')]
    return [float(x) for x in body.split(',') if x.strip()]


def _corner_triangles(elements: list[list[int]], per_element: int) -> list[tuple[int, int, int]]:
    """Triangles to draw for one mesh element type (node numbers as in the file)."""
    triangles: list[tuple[int, int, int]] = []
    for element in elements:
        if per_element == 3:
            triangles.append((element[0], element[1], element[2]))
        elif per_element == 6:  # second-order triangle: corners 0, 2, 5
            triangles.append((element[0], element[2], element[5]))
        elif per_element == 10:  # second-order tetrahedron: corners 0, 2, 5, 9
            c0, c2, c5, c9 = element[0], element[2], element[5], element[9]
            triangles += [(c0, c2, c5), (c9, c0, c5), (c9, c2, c0), (c9, c2, c5)]
        elif per_element == 4:  # first-order tetrahedron
            triangles += [(element[0], element[1], element[3]), (element[1], element[2], element[3]),
                          (element[0], element[1], element[2]), (element[0], element[2], element[3])]
    return triangles


def _drawing_blocks(text: str) -> list[list[str]]:
    """The lines of each ``$begin Drawing`` ... ``$end Drawing`` block."""
    drawings: list[list[str]] = []
    current: list[str] | None = None
    for line in text.splitlines():
        if '$begin Drawing' in line:
            current = []
        elif '$end Drawing' in line:
            if current is not None:
                drawings.append(current)
            current = None
        elif current is not None:
            current.append(line)
    return drawings


def _nodes_and_elements(block: list[str]) -> tuple[list[float], list[int]]:
    """The Nodes(...) and Elements(...) numbers of a drawing block (the last of each)."""
    nodes: list[float] = []
    elements: list[int] = []
    for line in block:
        stripped = line.strip()
        if stripped.startswith('Nodes('):
            nodes = _numbers(stripped)
        elif stripped.startswith('Elements('):
            elements = [int(v) for v in _numbers(stripped)]
    return nodes, elements


def parse_aedtplt(text: str, digits: int = 6) -> dict:
    """Triangles of an exported "Mesh" field plot (.aedtplt).

    Parameters
    ----------
    text : str
        The file's text.
    digits : int
        Decimal places the coordinates are rounded to.

    Returns
    -------
    dict
        ``{'vertices': [x, y, z, ...], 'triangles': [a, b, c, ...] (0-based), 'bbox': [xmin, ymin, zmin, xmax, ymax,
        zmax]}``, with a bbox of None when there are no vertices. Shared faces appear once, and unused nodes are
        dropped.

    Notes
    -----
    Each ``$begin Drawing`` block holds Nodes(x, y, z, ...) and Elements(...). The Elements list has a 2-number
    header, then per element 5 header numbers and its node numbers, 1-based.
    """
    vertices: list[float] = []
    triangles: list[int] = []
    seen: set[frozenset] = set()
    for block in _drawing_blocks(text):
        nodes, numbers = _nodes_and_elements(block)
        if not nodes or len(numbers) < _MIN_ELEMENTS_NUMBERS:
            continue
        body = numbers[_ELEMENTS_HEADER:]
        per_element = body[4]
        stride = per_element + _ELEMENT_HEADER
        elements = [body[i + _ELEMENT_HEADER:i + _ELEMENT_HEADER + per_element]
                    for i in range(0, len(body) - _ELEMENT_HEADER - per_element + 1, stride)]
        base = len(vertices) // 3
        n_nodes = len(nodes) // 3
        remap: dict[int, int] = {}

        def use(node: int) -> int:
            """The output vertex of a 1-based node number, added on first use."""
            if node not in remap:
                remap[node] = base + len(remap)
                vertices.extend(round(nodes[3 * (node - 1) + k], digits) for k in range(3))
            return remap[node]

        for triangle in _corner_triangles(elements, per_element):
            if len(set(triangle)) != 3:
                continue
            key = frozenset(triangle)
            if (base, key) in seen or any(not 1 <= node <= n_nodes for node in triangle):
                continue
            seen.add((base, key))
            triangles.extend(use(node) for node in triangle)
    if not vertices:
        return {'vertices': [], 'triangles': [], 'bbox': None}
    xs, ys, zs = vertices[0::3], vertices[1::3], vertices[2::3]
    return {'vertices': vertices, 'triangles': triangles,
            'bbox': [min(xs), min(ys), min(zs), max(xs), max(ys), max(zs)]}


# ------------------------------------------------------------ S-parameters

_FREQ_TO_GHZ = {'hz': 1e-9, 'khz': 1e-6, 'mhz': 1e-3, 'ghz': 1.0, 'thz': 1e3}


def sparam_traces(freqs, unit: str, data: dict[str, tuple[list, list]]) -> dict:
    """JSON-ready S-parameter traces.

    Parameters
    ----------
    freqs : sequence of float
        The sweep values, in ``unit``.
    unit : str
        The frequency unit ('Hz' to 'THz'; GHz when blank, and unknown units are taken as GHz).
    data : dict
        Trace name to ``(real, imag)``.

    Returns
    -------
    dict
        ``{'freq_ghz': [...], 'traces': [{'name', 're': [...], 'im': [...]}]}``. Non-finite values are None.
    """
    scale = _FREQ_TO_GHZ.get((unit or 'GHz').strip().lower(), 1.0)

    def clean(v):
        v = float(v)
        return v if math.isfinite(v) else None

    freq_ghz = []
    for freq in freqs:
        if math.isfinite(float(freq)):
            freq_ghz.append(clean(freq) * scale)
        else:
            freq_ghz.append(None)
    traces = [{'name': name, 're': [clean(v) for v in real], 'im': [clean(v) for v in imag]}
              for name, (real, imag) in data.items()]
    return {'freq_ghz': freq_ghz, 'traces': traces}
