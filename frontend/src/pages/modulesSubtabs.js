// The Modules subtabs, in a file of their own so the command palette can list them without loading the Modules page.

/** The modules in the order of the list on the left; `help` is each entry's tooltip. */
export const SUBTABS = [
  { id: 'lom', to: '/modules/lom', label: 'LOM',
    help: 'Qubit parameters from a capacitance simulation (Q3D, Palace electrostatic): lumped-oscillator model' },
  { id: 'epr', to: '/modules/epr', label: 'EPR',
    help: 'Qubit parameters from an eigenmode simulation (HFSS, Palace): energy-participation quantization' },
  { id: 'blackbox', to: '/modules/blackbox', label: 'Black-box quantization',
    help: 'Modes, κ, χ / ZZ and Purcell T1 from a driven simulation with the junctions as ports (HFSS, Palace)' },
  { id: 'transmon', to: '/modules/transmon', label: 'Transmon design',
    help: 'Target f01, α / EJ, EC, SQUID asymmetry, couplings -> the junction, CΣ, couplers and flux line to draw' },
  { id: 'coherence', to: '/modules/coherence', label: 'Coherence',
    help: 'Fast T1 / T2 budget of a transmon circuit: Purcell, lines, flux line, surface loss, quasiparticles, 1/f and photon noise' },
  { id: 'surface-loss', to: '/modules/surface-loss', label: 'Surface loss',
    help: 'TLS participation of a CPW or pad pair' },
  { id: 'meander', to: '/modules/meander', label: 'Meander resonator',
    help: "Resonances of a meandered CPW resonator as N coupled lines (L. Chen's thesis, §3.4-3.5): from a resonator of the loaded design, whose meander and connecting lines are found from its geometry, or by hand from typed L and C matrices" },
  { id: 'qcap', to: '/modules/qcap', label: 'QCap capacitance',
    help: "Capacitance matrix of picked components of the Design tab's design, from SQuADDS's QCap network" },
  { id: 'capacitance-db', to: '/modules/capacitance-db', label: 'Capacitance database',
    help: "SQuADDS's Q3D capacitance dataset (QCap's training data): browse it, and compare QCap with Q3D on a design" },
]
