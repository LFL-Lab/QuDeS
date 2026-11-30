"""A stand-in for Qiskit Metal's MetalGUI, so a design script runs unmodified without ever opening the Qt window.

Design scripts end with something like ``gui = MetalGUI(design)``, with the odd ``gui.rebuild()`` or
``gui.autoscale()``. :func:`install_gui_stub` swaps every public route to the real GUI for :class:`CaptureGUI`, which
just remembers the design it was handed. The web app then draws that design itself.
"""
from __future__ import annotations

import sys
import types


class _Anything:
    """Absorb any attribute access or call, such as ``gui.main_window.show()`` or ``gui.ui.dockLog.hide()``.

    Incidental GUI calls in a script then become harmless no-ops instead of AttributeErrors.
    """

    def __call__(self, *args, **kwargs):
        return self

    def __getattr__(self, name):
        if name.startswith('__'):
            raise AttributeError(name)
        return self

    def __repr__(self) -> str:
        return '<stubbed MetalGUI attribute>'


class CaptureGUI:
    """A drop-in for MetalGUI and MetalGUIHeadless that records the design it is given.

    Every instance is kept in the class attribute ``instances`` so :func:`find_design` can pick the latest design.
    """

    instances: list['CaptureGUI'] = []

    def __init__(self, design=None, *args, **kwargs):
        self.design = design
        self.main_window = _Anything()
        CaptureGUI.instances.append(self)

    def rebuild(self, *args, **kwargs):
        """Rebuild the design, as the real GUI does.

        The real GUI's rebuild() re-runs every component's make(), and scripts that tweak options and then call
        ``gui.rebuild()`` rely on that.
        """
        if self.design is not None:
            self.design.rebuild()

    def refresh(self, *args, **kwargs):
        """Same as :meth:`rebuild`."""
        self.rebuild()

    def set_design(self, design):
        """Record a new design, as the real GUI's set_design does."""
        self.design = design

    change_design = set_design

    def __getattr__(self, name):
        if name.startswith('__'):
            raise AttributeError(name)
        return _Anything()

    def __repr__(self) -> str:
        return '<CaptureGUI (MetalGUI stubbed by QuDeS)>'


def _gui_factory(design, *args, **kwargs):
    """Stand-in for ``qiskit_metal.gui(design)``."""
    return CaptureGUI(design)


def install_gui_stub() -> None:
    """Route every way a script can reach the Metal GUI to :class:`CaptureGUI`.

    It must run before the user script executes.

    Notes
    -----
    It covers ``from qiskit_metal import MetalGUI`` and ``qiskit_metal.MetalGUI``, which is a lazy module attribute
    that a real attribute set here wins over. It also covers ``from qiskit_metal._gui.main_window import MetalGUI``,
    ``qm.gui(design)`` and ``MetalGUIHeadless(design)``.
    """
    import qiskit_metal
    import qiskit_metal.viewer as viewer

    fake_main_window = types.ModuleType('qiskit_metal._gui.main_window')
    fake_main_window.MetalGUI = CaptureGUI
    sys.modules['qiskit_metal._gui.main_window'] = fake_main_window

    qiskit_metal.MetalGUI = CaptureGUI
    qiskit_metal.MetalGUIHeadless = CaptureGUI
    qiskit_metal.gui = _gui_factory
    viewer.MetalGUIHeadless = CaptureGUI
    viewer.gui = _gui_factory


def find_design(namespace: dict):
    """Return the design to display, or None.

    That is the design most recently handed to a GUI, else the last QDesign bound to a top-level name in the script's
    `namespace`.
    """
    for gui in reversed(CaptureGUI.instances):
        if gui.design is not None:
            return gui.design

    from qiskit_metal.designs import QDesign

    found = [v for v in namespace.values() if isinstance(v, QDesign)]
    return found[-1] if found else None
