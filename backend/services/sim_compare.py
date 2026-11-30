"""Tell whether a file the user is about to save over differs from what would be written.

GDS
    The file is compared, record by record, with the GDS the same export writes now. The dates GDSII stores are left
    out, since they change on every write.
AEDT
    AEDT builds the project itself, so its bytes cannot be reproduced. Instead a small sidecar next to the project
    (``<name>.aedt.qudes.json``) records what the project was built from (the geometry as GDS, the ports, mesh rules and
    junctions of the design, and the shared model settings) and the file's size and time. Which simulation is built, which
    simulator runs it and where it runs are not part of that: a build adds or replaces only its own simulation's design
    inside the project. The project counts as unchanged only while it is still
    the file that build left and the inputs are the same. A project without the sidecar, or one touched since (solved,
    or edited in AEDT), counts as changed.
"""
from __future__ import annotations

import hashlib
import json
import struct
import tempfile
from pathlib import Path

_DATE_RECORDS = (0x01, 0x05)  # BGNLIB and BGNSTR, which hold the modification and access dates
# Where the files go and which simulation is built or where it runs, not what is in the built geometry and model.
_NOT_INPUTS = ('project_name', 'project_dir', 'gds_file', 'build_sim', 'palace_sim', 'simulator', 'run_on',
               'non_graphical', 'aedt_version')
# What a build reads from the design besides the GDS, which holds only the shapes and the region.
_DESIGN_INPUTS = ('ports', 'mesh_rules', 'open_ends', 'jj_wires', 'jj_points', 'jj_circuits')
_GDS_HEADER_BYTES = 4  # a GDSII record header: 2-byte length, record type byte, data type byte


def gds_digest(path: str | Path) -> str:
    """Return a SHA-256 hex digest of a GDS file's content, leaving out its dates."""
    data = Path(path).read_bytes()
    digest = hashlib.sha256()
    offset = 0
    while offset + _GDS_HEADER_BYTES <= len(data):
        record_len, record_type = struct.unpack_from('>HB', data, offset)
        if record_len < _GDS_HEADER_BYTES:
            break
        if record_type in _DATE_RECORDS:
            digest.update(data[offset:offset + _GDS_HEADER_BYTES])
        else:
            digest.update(data[offset:offset + record_len])
        offset += record_len
    return digest.hexdigest()


def gds_would_change(design: dict, model: dict, path: str | Path) -> bool:
    """Return True when the GDS at `path` differs from the one Export GDS would write now."""
    from backend.services import gds_export

    with tempfile.TemporaryDirectory(prefix='qudes_gds_cmp_') as tmp:
        fresh = Path(tmp) / 'fresh.gds'
        gds_export.write_gds(design, model, fresh, gds_layers=True)  # as Export GDS writes it
        return gds_digest(fresh) != gds_digest(path)


def build_fingerprint(design: dict, settings: dict) -> str | None:
    """Return a hash of everything an AEDT build is made from, or None when it cannot be worked out.

    The inputs are the geometry as GDS, what the build also reads from the design (ports, mesh rules, open ends and
    junctions) and the model settings without the output locations, the chosen simulation and where it runs. Adding or
    changing a simulation, or switching the simulator or the run place, leaves the fingerprint as it was.
    """
    from backend.services import gds_export

    try:
        model = {k: v for k, v in (settings.get('model') or {}).items() if k not in _NOT_INPUTS}
        extra = {k: design.get(k) for k in _DESIGN_INPUTS}
        with tempfile.TemporaryDirectory(prefix='qudes_fp_') as tmp:
            gds = Path(tmp) / 'fp.gds'
            gds_export.write_gds(design, settings.get('model') or {}, gds)
            geometry = gds_digest(gds)
        blob = json.dumps({'geometry': geometry, 'design': extra, 'model': model}, sort_keys=True, default=str)
        return hashlib.sha256(blob.encode('utf-8')).hexdigest()
    except Exception:  # noqa: BLE001 - an unknown fingerprint just means "treat as changed"
        return None


def _sidecar(aedt: str | Path) -> Path:
    """Return the sidecar file of an AEDT project."""
    return Path(f'{aedt}.qudes.json')


def stamp(aedt: str | Path, fingerprint: str | None) -> None:
    """Record in the sidecar what the project at `aedt` was just built from, with its size and time."""
    aedt = Path(aedt)
    if not fingerprint or not aedt.is_file():
        return
    st = aedt.stat()
    record = {'fingerprint': fingerprint, 'size': st.st_size, 'mtime_ns': st.st_mtime_ns}
    try:
        _sidecar(aedt).write_text(json.dumps(record), encoding='utf-8')
    except OSError:
        pass


def aedt_would_change(aedt: str | Path, fingerprint: str | None) -> bool:
    """Return True unless the project at `aedt` is the file the last build left, built from the same inputs."""
    aedt = Path(aedt)
    try:
        record = json.loads(_sidecar(aedt).read_text(encoding='utf-8'))
        st = aedt.stat()
    except (OSError, ValueError):
        return True
    unchanged = (fingerprint and record.get('fingerprint') == fingerprint and record.get('size') == st.st_size
                 and record.get('mtime_ns') == st.st_mtime_ns)
    return not unchanged
