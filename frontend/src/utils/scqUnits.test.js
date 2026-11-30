import { describe, expect, it } from 'vitest'
import { energyReadouts, toGhz } from './scqUnits.js'

// A physical value typed into a circuit part is shown as the GHz energy scqubits converts it to: EC = e²/2C, EL = Φ0²/(4π²L),
// EJ = Φ0 Ic/2π, with the constants of the SI.

const H = 6.62607015e-34
const E = 1.602176634e-19
const PHI0 = H / (2 * E)

describe('energies of the scqubits parts', () => {
  it('reads a bare number as GHz', () => {
    expect(toGhz('0.3', 'EC')).toEqual({ ghz: 0.3, typed: false })
    expect(toGhz(' 12.5 ', 'EJ')).toEqual({ ghz: 12.5, typed: false })
    expect(toGhz('1e-2', 'EL').ghz).toBeCloseTo(0.01, 12)
  })

  it('converts a capacitance, an inductance and a critical current with the formulas of scqubits', () => {
    expect(toGhz('80fF', 'EC').ghz).toBeCloseTo((E ** 2 / (2 * 80e-15 * H)) * 1e-9, 9)
    expect(toGhz('0.2pF', 'EC').ghz).toBeCloseTo((E ** 2 / (2 * 0.2e-12 * H)) * 1e-9, 9)
    expect(toGhz('2nH', 'EL').ghz).toBeCloseTo((PHI0 ** 2 / (2e-9 * H * (2 * Math.PI) ** 2)) * 1e-9, 9)
    expect(toGhz('30nA', 'EJ').ghz).toBeCloseTo(((30e-9 * PHI0) / (2 * Math.PI * H)) * 1e-9, 9)
    expect(toGhz('30nA', 'EJ').typed).toBe(true)
    expect(toGhz('80fF', 'EC').ghz).toBeCloseTo(0.2421, 3) // the transmon's EC for 80 fF
    expect(toGhz('30nA', 'EJ').ghz).toBeCloseTo(14.9, 1)
  })

  it('reads frequencies and energies in any unit as GHz', () => {
    expect(toGhz('5GHz', 'EJ').ghz).toBeCloseTo(5, 12)
    expect(toGhz('2000MHz', 'EC').ghz).toBeCloseTo(2, 12)
    expect(toGhz('1e9Hz', 'EL').ghz).toBeCloseTo(1, 12)
    expect(toGhz('1eV', 'EJ').ghz).toBeCloseTo((E / H) * 1e-9, 6)
  })

  it('refuses a unit that does not belong to the energy, or text that is not a number', () => {
    expect(toGhz('5nH', 'EC')).toBeNull()
    expect(toGhz('3fF', 'EL')).toBeNull()
    expect(toGhz('abc', 'EC')).toBeNull()
    expect(toGhz('10xyz', 'EC')).toBeNull()
    expect(toGhz('', 'EC')).toBeNull()
  })

  it('lists the GHz value of each part parameter typed with a unit, and nothing for plain numbers', () => {
    const def = {
      params: [
        { key: 'ej', label: 'Josephson energy EJ', quant: 'EJ' },
        { key: 'ecj', label: 'Junction charging energy ECJ', quant: 'EC' },
        { key: 'flux', label: 'Flux' },
      ],
    }
    const out = energyReadouts(def, { params: { ej: '30nA', ecj: '100', flux: '0.1' } })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ label: 'Josephson energy EJ in GHz', unit: 'GHz' })
    expect(out[0].value).toBeCloseTo(14.9, 1)
    expect(energyReadouts(undefined, { params: {} })).toEqual([])
  })
})
