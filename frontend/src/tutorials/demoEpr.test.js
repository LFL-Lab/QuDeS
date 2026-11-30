import { describe, expect, it } from 'vitest'
import { EIGEN_RESULTS } from '../../e2e/tutorials/palace-results-demo.js'

// The Palace Eigenmode demo carries anharmonicities and cross-Kerr values that the tutorials quote. They must
// follow the EPR formulas of the app (backend/services/palace/rf.py, epr_hamiltonian):
//   phi_m^2 = p_m h f_m / (2 E_J),  alpha_m = -E_J phi_m^4 / 2,  chi_mn = -E_J phi_m^2 phi_n^2.
describe('Palace demo EPR numbers', () => {
  const ej = EIGEN_RESULTS.epr.ej_ghz.jj_Q1
  const p = EIGEN_RESULTS.participation.jj_Q1
  const f = EIGEN_RESULTS.modes.map((m) => m.f_ghz)
  const phi2 = f.map((fm, m) => (p[m] * fm) / (2 * ej))

  it('anharmonicity follows from the participation', () => {
    phi2.forEach((x, m) => {
      const alphaMhz = -0.5 * ej * x * x * 1000
      expect(EIGEN_RESULTS.epr.anharmonicity_mhz[m]).toBeCloseTo(alphaMhz, 2 - Math.floor(Math.log10(Math.abs(alphaMhz))))
    })
  })

  it('cross-Kerr follows from the participation and its diagonal is twice the anharmonicity', () => {
    const chi = EIGEN_RESULTS.epr.chi_mhz
    for (let m = 0; m < 2; m++) {
      for (let n = 0; n < 2; n++) {
        const want = -ej * phi2[m] * phi2[n] * 1000
        expect(chi[m][n]).toBeCloseTo(want, 3 - Math.floor(Math.log10(Math.abs(want))))
      }
      expect(chi[m][m]).toBeCloseTo(2 * EIGEN_RESULTS.epr.anharmonicity_mhz[m], 1)
    }
  })
})
