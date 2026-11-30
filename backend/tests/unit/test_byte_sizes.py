"""The byte sizes the HPC download message (services/hpc.py _fmt_bytes) shows: B, KB, MB, then GB for anything
larger."""
import math

from backend.services import hpc


SIZES = [0, 1, 512, 1023, 1023.6, 1024, 1536, 1024 ** 2 - 1, 1024 ** 2, 5 * 1024 ** 2, 1024 ** 3 - 1, 1024 ** 3,
         3 * 1024 ** 3, 3 * 1024 ** 4, 7.25 * 1024 ** 5, -5, math.inf, math.nan] + [int(1.7 ** k) for k in range(80)]


def test_the_sizes_are_written_in_b_kb_mb_and_gb():
    literal = [(0, '0 B'), (1023, '1023 B'), (1024, '1.0 KB'), (1536, '1.5 KB'), (1024 ** 2, '1.0 MB'),
               (5 * 1024 ** 2, '5.0 MB'), (1024 ** 3, '1.0 GB')]
    assert [hpc._fmt_bytes(n) for n, _ in literal] == [text for _, text in literal]
    for n in SIZES:
        assert hpc._fmt_bytes(n).split()[-1] in ('B', 'KB', 'MB', 'GB')
    assert hpc._fmt_bytes(3 * 1024 ** 4) == '3072.0 GB'
