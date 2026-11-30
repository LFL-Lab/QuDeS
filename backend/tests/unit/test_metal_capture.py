"""MetalGUI stand-in (services/metal_capture.py).

Design scripts end with `gui = MetalGUI(design)` (+ gui.rebuild(), ...).
install_gui_stub() routes every way to the Qt GUI to CaptureGUI, which just
records the design; find_design() then picks the design the web app draws:
the one most recently handed to a GUI, else the last QDesign variable.

The stub is installed into the real qiskit_metal modules here, so the
`gui_sandbox` fixture restores their attributes afterwards (touching the
lazy qiskit_metal.MetalGUI attribute directly would import Qt).
"""
import sys

import pytest

from backend.services import metal_capture as mc

GUI_NAMES = ('MetalGUI', 'MetalGUIHeadless', 'gui')


@pytest.fixture
def gui_sandbox(monkeypatch):
    """Undo install_gui_stub() after the test and start with no GUIs."""
    import qiskit_metal
    import qiskit_metal.viewer as viewer

    for mod, names in ((qiskit_metal, GUI_NAMES), (viewer, ('MetalGUIHeadless', 'gui'))):
        for n in names:
            monkeypatch.setitem(mod.__dict__, n, mod.__dict__.get(n, mc.CaptureGUI))
    key = 'qiskit_metal._gui.main_window'
    monkeypatch.setitem(sys.modules, key, sys.modules.get(key))
    monkeypatch.setattr(mc.CaptureGUI, 'instances', [])
    return qiskit_metal


def test_anything_absorbs_calls_and_attributes():
    """_Anything makes incidental GUI calls (gui.main_window.show(),
    gui.ui.dockLog.hide()) harmless no-ops, but still refuses dunder lookups
    so copy/pickle/introspection behave."""
    a = mc._Anything()
    assert a.foo.bar(1, x=2) is a and a() is a
    with pytest.raises(AttributeError):
        a.__deepcopy__
    assert 'stubbed' in repr(a)


def test_capture_gui_records_and_rebuilds():
    """CaptureGUI remembers its design, forwards rebuild()/refresh() to
    design.rebuild() (scripts rely on that after changing options), supports
    set_design/change_design and absorbs everything else."""
    class Design:
        n = 0

        def rebuild(self):
            self.n += 1

    before = list(mc.CaptureGUI.instances)
    try:
        d = Design()
        g = mc.CaptureGUI(d, 'extra', flag=True)
        assert g.design is d and mc.CaptureGUI.instances[-1] is g
        g.rebuild()
        g.refresh()
        assert d.n == 2
        g.autoscale()
        g.main_window.show()
        other = Design()
        g.change_design(other)
        assert g.design is other
        g.set_design(None)
        g.rebuild()  # no design: nothing to rebuild
        with pytest.raises(AttributeError):
            g.__len__
        assert 'CaptureGUI' in repr(g)
        assert isinstance(mc._gui_factory(d), mc.CaptureGUI)
    finally:
        mc.CaptureGUI.instances[:] = before


def test_install_gui_stub_routes_every_entry_point(gui_sandbox):
    """After install_gui_stub(): `from qiskit_metal import MetalGUI`, the
    headless GUI, qm.gui(design), qiskit_metal.viewer.* and the
    qiskit_metal._gui.main_window module all give CaptureGUI."""
    mc.install_gui_stub()
    qm = gui_sandbox
    from qiskit_metal import MetalGUI  # noqa: E402
    import qiskit_metal.viewer as viewer

    assert MetalGUI is mc.CaptureGUI and qm.MetalGUIHeadless is mc.CaptureGUI
    assert isinstance(qm.gui('d'), mc.CaptureGUI) and isinstance(viewer.gui('d'), mc.CaptureGUI)
    assert viewer.MetalGUIHeadless is mc.CaptureGUI
    assert sys.modules['qiskit_metal._gui.main_window'].MetalGUI is mc.CaptureGUI


def test_find_design_prefers_the_last_gui_then_the_last_qdesign(gui_sandbox):
    """find_design(): the design most recently handed to a GUI wins; GUIs
    without a design are skipped; otherwise the last QDesign bound in the
    script's namespace; None when there is none."""
    from qiskit_metal import designs

    a, b = designs.DesignPlanar(), designs.DesignPlanar()
    assert mc.find_design({'x': 1}) is None
    assert mc.find_design({'first': a, 'second': b, 'n': 3}) is b
    mc.CaptureGUI(a)
    mc.CaptureGUI(None)
    assert mc.find_design({'second': b}) is a
