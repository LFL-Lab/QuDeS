"""Transmon design and coherence estimates (the Modules page's Transmon design and Coherence subtabs).

- hamiltonian.py: the charge-basis transmon (one junction or an asymmetric SQUID), its levels, matrix elements,
  charge dispersion and flux derivatives, and conversions between EJ / EC and Lj / Ic / Rn / junction area / C.
- targets.py: from target qubit parameters to the circuit to draw. The targets are any two of f01, α, EJ, EC and
  EJ/EC, the SQUID asymmetry and operating flux, g or χ to a resonator, and the flux line's M or current per Φ0. The
  circuit is CΣ, the junction(s), the coupling capacitance and M.
- coherence.py: a T1 / T2 budget - Purcell, drive and flux lines, dielectric (TLS) surface loss, quasiparticles, 1/f
  flux, charge and critical-current noise, thermal photons in the resonators.
"""
