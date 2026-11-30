"""CPW traces cut free from the ground and from pads (services/gds_import/cpw_split.py), on synthetic layouts.

split(metal, outline) finds the CPW center conductors from their gaps (metal between two facing narrow gaps), tells a
trace from a thin strip of ground by what faces it across its gaps, and cuts a trace where its gaps end: against the
ground (a short) or where they widen into a pad's pocket (a pad end). The bodies it returns are the metal, exactly,
without overlap; the cut lines are recorded with the two bodies each separates.

The layouts are drawn here as a chip of ground metal with gaps taken out (a positive-metal file: metal on one layer), or
as the gaps alone (a negative file).
"""
import math

import klayout.db as db
import pytest

from backend.services.gds_import import cpw_split
from backend.services.gds_import.cpw_split import Settings, split

UM = 1000  # nm per micrometer: the importer's grid is 1 nm
CHIP = db.Box(-1000 * UM, -1000 * UM, 2000 * UM, 1500 * UM)


def pts(*xy):
    return [db.Point(int(round(x * UM)), int(round(y * UM))) for x, y in xy]


def cpw_gaps(points, w=10.0, g=6.0, open_end=True):
    """The two gaps of a CPW along `points` (sharp corners): flush at the first point (where the trace runs into metal)
    and closed around the last point when `open_end` (an open end)."""
    outer = db.Path(points, int(round((w + 2 * g) * UM)), 0, int(round(g * UM)) if open_end else 0)
    inner = db.Path(points, int(round(w * UM)), 0, 0)
    return (db.Region(outer.polygon()) - db.Region(inner.polygon())).merged()


def arc(cx, cy, r, a0, a1, n=24):
    """Points on an arc (degrees), for bends drawn as polygons."""
    return [(cx + r * math.cos(math.radians(a0 + (a1 - a0) * i / n)), cy + r * math.sin(math.radians(a0 + (a1 - a0) * i / n)))
            for i in range(n + 1)]


def positive(gaps, chip=CHIP):
    return (db.Region(chip) - gaps).merged()


def um(p):
    return (round(p[0] / UM, 3), round(p[1] / UM, 3))


def assert_partition(res):
    """The bodies are the metal: nothing added, nothing lost, nothing counted twice. Where a cut meets a slanted edge,
    the grid rounds the meeting point, so the bodies may differ from the metal there by slivers under 2 nm wide."""
    union = db.Region()
    total = 0
    for b in res.bodies:
        union.insert(b.region)
        total += b.region.area()
    diff = union.merged() ^ res.metal
    assert diff.sized(-1).is_empty() and diff.area() < 10_000
    assert abs(total - res.metal.area()) < 10_000


def kinds(res):
    return sorted(b.kind for b in res.bodies)


# --- a single line ----------------------------------------------------------------------------------------------------

def test_a_shorted_line_is_cut_where_its_gaps_end():
    res = split(positive(cpw_gaps(pts((0, 0), (1000, 0))), CHIP), CHIP)
    assert len(res.cuts) == 1
    cut = res.cuts[0]
    assert cut.kind == 'short' and cut.width_nm == 10 * UM
    assert sorted(um(p) for p in cut.points) == [(0.0, -5.0), (0.0, 5.0)]  # across the trace, where its gaps begin
    trace = res.body(cut.trace)
    assert trace.kind == 'trace' and res.body(cut.other).kind == 'ground'
    assert trace.region.bbox() == db.Box(0, -5 * UM, 1000 * UM, 5 * UM) and trace.region.area() == 1000 * 10 * UM * UM
    assert kinds(res) == ['ground', 'trace']
    assert_partition(res)


def test_the_open_end_is_not_cut_and_the_segment_is_measured():
    res = split(positive(cpw_gaps(pts((0, 0), (1000, 0)))), CHIP)
    assert [c.kind for c in res.cuts] == ['short']  # one cut: an open end has no metal beyond it
    (seg,) = res.segments
    assert seg.width_nm == pytest.approx(10 * UM) and seg.gap_nm == pytest.approx(6 * UM)
    assert seg.length_nm == pytest.approx(1000 * UM, rel=1e-3)
    (line,) = seg.centerline
    assert sorted([um(line[0]), um(line[-1])]) == [(0.0, 0.0), (1000.0, 0.0)]


def test_a_line_whose_gaps_end_unevenly_is_cut_at_the_first_end():
    """The cut goes where the first of the two gaps ends: beyond it the strip is no longer between two gaps."""
    gaps = cpw_gaps(pts((0, 0), (1000, 0))) - db.Region(db.Box(0, -12 * UM, 20 * UM, 0))  # the lower gap starts at x=20
    res = split(positive(gaps), CHIP)
    (cut,) = res.cuts
    assert sorted(um(p) for p in cut.points) == [(20.0, -5.0), (20.0, 5.0)]
    assert_partition(res)


@pytest.mark.parametrize('path', [
    [(0, 0), (600, 0), (600, 600)],  # a sharp 90 degree corner
    [(0, 0), (500, 0)] + arc(500, 100, 100, -90, 0)[1:] + [(600, 600)],  # a 90 degree arc, polygonal
    [(0, 0)] + arc(0, 300, 300, -90, 90, n=60)[1:] + [(-200, 600)],  # a half circle
])
def test_bent_lines_stay_one_body(path):
    res = split(positive(cpw_gaps(pts(*path))), CHIP)
    assert [c.kind for c in res.cuts] == ['short']
    trace = res.body(res.cuts[0].trace)
    assert trace.region.count() == 1
    assert kinds(res) == ['ground', 'trace']
    assert_partition(res)


def test_a_meander_is_one_trace_cut_once():
    path = [(0, 0), (400, 0)]
    for i in range(4):  # four turns of a meander, 80 um pitch, with arcs
        y = 80 * i
        if i % 2 == 0:
            path += arc(400, y + 40, 40, -90, 90)[1:] + [(0, y + 80)]
        else:
            path += arc(0, y + 40, 40, 270, 90)[1:] + [(400, y + 80)]
    res = split(positive(cpw_gaps(pts(*path))), CHIP)
    assert [c.kind for c in res.cuts] == ['short']
    assert kinds(res) == ['ground', 'trace']
    length = sum(s.length_nm for s in res.segments) / UM
    drawn = sum(math.dist(a, b) for a, b in zip(path, path[1:]))
    assert length == pytest.approx(drawn, rel=0.02)
    assert_partition(res)


# --- pads ---------------------------------------------------------------------------------------------------------------

def pad_layout():
    """A line shorted at x=0 that runs into a 200 um pad, which sits in a pocket 50 um wider all round."""
    gaps = cpw_gaps(pts((0, 0), (1000, 0)), open_end=False)
    pocket = db.Region(db.Box(950 * UM, -150 * UM, 1250 * UM, 150 * UM))
    pad = db.Region(db.Box(1000 * UM, -100 * UM, 1200 * UM, 100 * UM))
    stub = db.Region(db.Box(950 * UM, -5 * UM, 1000 * UM, 5 * UM))
    return (gaps + pocket - pad - stub).merged()


def test_a_line_is_cut_from_a_pad_where_its_gaps_widen_into_the_pocket():
    res = split(positive(pad_layout()), CHIP)
    by_kind = {c.kind: c for c in res.cuts}
    assert sorted(by_kind) == ['pad', 'short']
    assert sorted(um(p) for p in by_kind['pad'].points) == [(950.0, -5.0), (950.0, 5.0)]
    assert by_kind['pad'].trace == by_kind['short'].trace
    pad = res.body(by_kind['pad'].other)
    assert pad.kind == 'pad'
    assert pad.region.bbox() == db.Box(950 * UM, -100 * UM, 1200 * UM, 100 * UM)  # the stub in the pocket goes with the pad
    assert kinds(res) == ['ground', 'pad', 'trace']
    assert_partition(res)


def test_a_claw_narrower_than_a_pad_stays_with_its_line():
    """A small body at the end of a line (a claw, a tee) is part of the line, not a pad."""
    gaps = cpw_gaps(pts((0, 0), (1000, 0)), open_end=False)
    pocket = db.Region(db.Box(950 * UM, -60 * UM, 1100 * UM, 60 * UM))
    claw = db.Region(db.Box(1000 * UM, -40 * UM, 1020 * UM, 40 * UM)) + db.Region(db.Box(950 * UM, -5 * UM, 1000 * UM, 5 * UM))
    res = split(positive((gaps + pocket - claw).merged()), CHIP)
    assert [c.kind for c in res.cuts] == ['short']
    assert res.body(res.cuts[0].trace).region.bbox().right == 1020 * UM
    assert_partition(res)


# --- telling a trace from ground ---------------------------------------------------------------------------------------

def hanger(w=10.0, g=6.0, strip=7.5):
    """A feedline (an island with open ends) and, above it, a line shorted at x=0 that runs parallel to it for 800 um
    with a thin strip of ground between them, then turns away: the hanger of a readout resonator."""
    feed = cpw_gaps(pts((-500, 0), (1500, 0)), w, g)
    feed += cpw_gaps(pts((1500, 0), (-500, 0)), w, g)  # open at both ends: the feedline is an island
    y = w + 2 * g + strip
    line = cpw_gaps(pts((0, y), (800, y), (800, 700)), w, g)
    return (feed + line).merged(), y


def test_two_lines_sharing_a_thin_ground_strip():
    gaps, y = hanger()
    res = split(positive(gaps), CHIP)
    (cut,) = res.cuts  # the shorted line only: the ground strip and the feedline are not cut
    assert cut.kind == 'short'
    assert sorted(um(p) for p in cut.points) == [(0.0, y - 5), (0.0, y + 5)]
    assert kinds(res) == ['ground', 'other', 'trace']  # the feedline island is left as it is
    ground = next(b for b in res.bodies if b.kind == 'ground')
    assert ground.region.count() == 1  # the 7.5 um strip stays with the ground
    assert_partition(res)


def test_an_etch_biased_drawing_is_found_and_measured_as_drawn():
    """An etch-biased drawing has a 12/5 um CPW as 12.4/4.6 um (+0.2 um per edge). The rule needs no target width, so it
    finds the biased line and reports what is drawn; the geometry is not changed."""
    gaps, y = hanger(w=12.4, g=4.6, strip=7.5 - 0.4)
    metal = positive(gaps)
    res = split(metal, CHIP)
    (cut,) = res.cuts
    assert cut.width_nm == pytest.approx(12.4 * UM, abs=2)
    traces = [s for s in res.segments if s.body == cut.trace]
    assert traces and all(s.width_nm == pytest.approx(12.4 * UM, abs=2) for s in traces)
    assert max(s.length_nm for s in traces) > 500 * UM
    longest = max(traces, key=lambda s: s.length_nm)
    assert longest.gap_nm == pytest.approx(4.6 * UM, abs=2)
    assert_partition(res)


def test_tight_tolerances_find_nothing_and_cut_nothing():
    gaps, _ = hanger()
    res = split(positive(gaps), CHIP, Settings(max_width_um=8.0))
    assert res.cuts == [] and res.segments == []
    assert_partition(res)


# --- what is not a CPW is not cut ---------------------------------------------------------------------------------------

def test_the_plain_ground_and_wide_pads_are_not_cut():
    pocket = db.Region(db.Box(0, 0, 400 * UM, 400 * UM)) - db.Region(db.Box(50 * UM, 50 * UM, 350 * UM, 350 * UM))
    tongue = db.Region(db.Box(600 * UM, 0, 606 * UM, 300 * UM)) + db.Region(db.Box(706 * UM, 0, 712 * UM, 300 * UM))
    tongue += db.Region(db.Box(600 * UM, 300 * UM, 712 * UM, 306 * UM))  # a 100 um wide tongue of ground in a narrow slot
    res = split(positive((pocket + tongue).merged()), CHIP)
    assert res.cuts == []
    assert kinds(res) == ['ground', 'pad']  # the island pad, as it was
    assert_partition(res)


def test_a_strip_between_two_slots_stays_ground():
    """Metal between two parallel slots looks like a trace, but it reaches the ground at both ends: it is ground."""
    slots = db.Region(db.Box(0, 0, 300 * UM, 6 * UM)) + db.Region(db.Box(0, 16 * UM, 300 * UM, 22 * UM))
    res = split(positive(slots), CHIP)
    assert res.cuts == []
    assert kinds(res) == ['ground']
    assert_partition(res)


def test_a_short_finger_is_not_cut():
    """A shorted stub shorter than min_trace_um (a finger of a capacitor) is a feature of the ground, not a line."""
    res = split(positive(cpw_gaps(pts((0, 0), (30, 0)))), CHIP)
    assert res.cuts == []
    res = split(positive(cpw_gaps(pts((0, 0), (30, 0)))), CHIP, Settings(min_trace_um=20))
    assert len(res.cuts) == 1


# --- negative files and applying the cuts ------------------------------------------------------------------------------

def test_cut_outs_give_the_same_cuts():
    gaps = pad_layout()
    pos = split(positive(gaps), CHIP)
    neg = split(gaps, CHIP, negative=True)
    assert sorted((c.kind, tuple(sorted(c.points))) for c in neg.cuts) == sorted((c.kind, tuple(sorted(c.points))) for c in pos.cuts)
    assert_partition(neg)


def test_a_pad_cut_extended_across_the_gaps_separates_the_cut_outs():
    gaps = pad_layout()
    res = split(gaps, CHIP, negative=True)
    pad_cut = next(c for c in res.cuts if c.kind == 'pad')
    line = cpw_split.across_gaps(res, pad_cut)
    assert sorted(um(p) for p in line) == [(950.0, -11.5), (950.0, 11.5)]  # the trace, its 6 um gaps and 0.5 um beyond
    parts = cpw_split.cut_region(gaps, [line])
    assert len(parts) == 3  # the two gaps of the line (flush at the short, so not joined) and the pocket
    union = db.Region()
    for p in parts:
        union.insert(p)
    assert (union.merged() ^ gaps).is_empty()
    pocket = max(parts, key=lambda p: p.bbox().right)
    assert pocket.bbox().left == 950 * UM
    assert all(p.bbox().right == 950 * UM for p in parts if p is not pocket)


def test_the_summary_is_in_micrometers_and_follows_the_recentering():
    res = split(positive(cpw_gaps(pts((0, 0), (1000, 0)))), CHIP)
    out = res.to_dict(offset_nm=(-500 * UM, 0))
    assert out['traces_cut'] == 1
    (cut,) = out['cuts']
    assert sorted(cut['points']) == [[-500.0, -5.0], [-500.0, 5.0]] and cut['width_um'] == 10.0 and cut['kind'] == 'short'
    (seg,) = out['segments']
    assert seg['width_um'] == 10.0 and seg['gap_um'] == 6.0 and seg['length_um'] == pytest.approx(1000, rel=1e-3)
    assert {b['kind'] for b in out['bodies']} == {'ground', 'trace'}


def test_empty_metal_gives_nothing():
    res = split(db.Region(), CHIP)
    assert res.bodies == [] and res.cuts == []
