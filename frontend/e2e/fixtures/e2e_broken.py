"""e2e fixture: a script with a syntax error (the app must show the failure, not crash)."""
from qiskit_metal import designs

design = designs.DesignPlanar(
print('never reached')
