"""e2e fixture: builds a valid design, then raises AFTER it (the app keeps the design and warns)."""
from qiskit_metal import MetalGUI, designs
from qiskit_metal.qlibrary.qubits.transmon_pocket import TransmonPocket

design = designs.DesignPlanar()
design.overwrite_enabled = True
design.chips.main.size.size_x = '2mm'
design.chips.main.size.size_y = '2mm'
TransmonPocket(design, 'Q1', options=dict(pos_x='0mm', pos_y='0mm', connection_pads=dict()))
gui = MetalGUI(design)
gui.rebuild()

raise RuntimeError('late boom')
