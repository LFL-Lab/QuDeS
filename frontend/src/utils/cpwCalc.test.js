import { describe, expect, it } from 'vitest'
import { cpwLine, ellipK, resonatorLength } from './cpwCalc.js'

describe('the elliptic integral', () => {
  it('matches known values', () => {
    expect(ellipK(0)).toBeCloseTo(Math.PI / 2, 12)
    expect(ellipK(Math.sqrt(0.5))).toBeCloseTo(1.8540746773013719, 10)
  })
})

describe('a coplanar waveguide', () => {
  it('on a thick substrate has the mean of the two permittivities and about 50 ohm for a 10 / 6 um line on silicon', () => {
    const line = cpwLine({ width: 10, gap: 6, epsR: 11.45 })
    expect(line.epsEff).toBeCloseTo(6.225, 9)
    expect(line.z0).toBeGreaterThan(48)
    expect(line.z0).toBeLessThan(54)
    expect(line.filling).toBeCloseTo(0.5, 9)
    expect(line.vph).toBeCloseTo(299792458 / Math.sqrt(6.225), 3)
  })

  it('on a finite substrate is slightly different, and tends to the thick one as the substrate grows', () => {
    const thick = cpwLine({ width: 10, gap: 6, epsR: 11.45 }).epsEff
    expect(cpwLine({ width: 10, gap: 6, epsR: 11.45, thickness: 750 }).epsEff).toBeCloseTo(thick, 1)
    expect(cpwLine({ width: 10, gap: 6, epsR: 11.45, thickness: 50 }).epsEff).toBeLessThan(thick - 0.02)
    expect(cpwLine({ width: 10, gap: 6, epsR: 11.45, thickness: 1e6 }).epsEff).toBeCloseTo(thick, 6)
  })

  it('a wider gap raises the impedance', () => {
    expect(cpwLine({ width: 10, gap: 12, epsR: 11.45 }).z0).toBeGreaterThan(cpwLine({ width: 10, gap: 6, epsR: 11.45 }).z0)
  })
})

describe('the length of a resonator', () => {
  it('is a quarter wave: 6 GHz on 10 / 6 um silicon CPW is about 5 mm', () => {
    const r = resonatorLength({ freqGHz: 6, width: 10, gap: 6, epsR: 11.45 })
    expect(r.lengthMm).toBeCloseTo(299792458 / Math.sqrt(6.225) / 6e9 / 4 * 1e3, 6)
    expect(r.lengthMm).toBeGreaterThan(4.9)
    expect(r.lengthMm).toBeLessThan(5.1)
  })

  it('is twice as long for a half wave, and shorter for a higher frequency', () => {
    const q = resonatorLength({ freqGHz: 6, width: 10, gap: 6 })
    expect(resonatorLength({ freqGHz: 6, width: 10, gap: 6, mode: 'half' }).lengthMm).toBeCloseTo(2 * q.lengthMm, 9)
    expect(resonatorLength({ freqGHz: 12, width: 10, gap: 6 }).lengthMm).toBeCloseTo(q.lengthMm / 2, 9)
  })

  it('gives the quality factor the dielectric loss allows: 1 / (filling x loss tangent)', () => {
    expect(resonatorLength({ freqGHz: 6, width: 10, gap: 6, tanDelta: 1e-7 }).qDielectric).toBeCloseTo(2e7, 0)
    expect(resonatorLength({ freqGHz: 6, width: 10, gap: 6, tanDelta: 0 }).qDielectric).toBeNull()
  })

  it('is nothing when an input is missing or nonsense', () => {
    expect(resonatorLength({ freqGHz: 0, width: 10, gap: 6 })).toBeNull()
    expect(resonatorLength({ freqGHz: 6, width: NaN, gap: 6 })).toBeNull()
    expect(resonatorLength({ freqGHz: 6, width: 10, gap: -1 })).toBeNull()
    expect(resonatorLength({ freqGHz: 6, width: 10, gap: 6, epsR: 0.5 })).toBeNull()
  })
})
