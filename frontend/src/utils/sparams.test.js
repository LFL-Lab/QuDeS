import { describe, expect, it } from 'vitest'
import { inputImpedance, smithPoints, toDb, toTouchstone, touchstoneName, traceName, traceValues, unwrapDegrees } from './sparams.js'

// S-parameter read-outs for the Schematic tab: dB / phase / impedance / VSWR from the backend's
// { freq_ghz, ports, s_re[i][j][k], s_im[i][j][k] }, and Touchstone text.

// one port, three frequencies: S11 = 0, 0.5 and -1
const ONE = { freq_ghz: [1, 2, 3], ports: [{ id: 'P1', z0: 50 }], s_re: [[[0, 0.5, -1]]], s_im: [[[0, 0, 0]]] }
// two ports at one frequency: S11 = 0.1, S21 = S12 = 0.9j, S22 = -0.1
const TWO = {
  freq_ghz: [5],
  ports: [{ id: 'P1', z0: 50 }, { id: 'P2', z0: 50 }],
  s_re: [[[0.1], [0]], [[0], [-0.1]]],
  s_im: [[[0], [0.9]], [[0.9], [0]]],
}
const dataLines = (text) => text.trim().split('\n').filter((l) => !l.startsWith('!') && !l.startsWith('#'))

describe('trace values', () => {
  it('gives magnitude in dB, floored for a perfect zero', () => {
    expect(traceValues(TWO, 1, 0, 'db')[0]).toBeCloseTo(20 * Math.log10(0.9))
    expect(traceValues(ONE, 0, 0, 'db')[0]).toBe(-200)
    expect(toDb(1)).toBe(0)
    expect(toDb(1 - 1e-14)).toBe(0) // rounding noise of a lossless network is 0 dB, not -1e-13 dB
    expect(toDb(0.999)).toBeLessThan(-0.008)
    expect(toDb(0.1)).toBeCloseTo(-20)
  })

  it('gives phase in degrees, linear magnitude and the parts', () => {
    expect(traceValues(TWO, 1, 0, 'phase')[0]).toBeCloseTo(90)
    expect(traceValues(ONE, 0, 0, 'phase')[2]).toBeCloseTo(180)
    expect(traceValues(TWO, 1, 0, 'mag')[0]).toBeCloseTo(0.9)
    expect(traceValues(TWO, 0, 0, 'real')[0]).toBeCloseTo(0.1)
    expect(traceValues(TWO, 1, 0, 'imag')[0]).toBeCloseTo(0.9)
  })

  it('unwraps the phase so it does not jump by 360', () => {
    expect(unwrapDegrees([10, 100, 190 - 360, 280 - 360, 370 - 360])).toEqual([10, 100, 190, 280, 370])
    expect(unwrapDegrees([-170, 170])).toEqual([-170, -190])
    expect(unwrapDegrees([170, -170, -150])).toEqual([170, 190, 210])
    expect(unwrapDegrees([])).toEqual([])
  })

  it('computes input impedance from a reflection', () => {
    expect(inputImpedance(ONE, 0, 0)).toEqual({ re: 50, im: 0 }) // matched
    expect(inputImpedance(ONE, 0, 1).re).toBeCloseTo(150) // S = 0.5: 50 * 1.5 / 0.5
    expect(inputImpedance(ONE, 0, 2).re).toBeCloseTo(0) // short
    // S = j: Z = 50 (1 + j) / (1 - j) = 50j
    const reactive = { freq_ghz: [1], ports: [{ id: 'P1', z0: 50 }], s_re: [[[0]]], s_im: [[[1]]] }
    expect(inputImpedance(reactive, 0, 0).re).toBeCloseTo(0)
    expect(inputImpedance(reactive, 0, 0).im).toBeCloseTo(50)
    const open = { freq_ghz: [1], ports: [{ id: 'P1', z0: 50 }], s_re: [[[1]]], s_im: [[[0]]] }
    expect(inputImpedance(open, 0, 0)).toEqual({ re: null, im: null })
    expect(traceValues(open, 0, 0, 'zre')).toEqual([null])
  })

  it("uses each port's own reference impedance", () => {
    const r = { freq_ghz: [1], ports: [{ id: 'P1', z0: 75 }], s_re: [[[0.2]]], s_im: [[[0]]] }
    expect(inputImpedance(r, 0, 0).re).toBeCloseTo((75 * 1.2) / 0.8)
  })

  it('gives VSWR for a reflection and nothing for |S| >= 1 or for the Smith view', () => {
    expect(traceValues(ONE, 0, 0, 'vswr')).toEqual([1, 3, null])
    expect(traceValues(ONE, 0, 0, 'smith')).toEqual([null, null, null])
  })

  it('names traces S<out><in>, one-based, and has the points for the Smith chart', () => {
    expect(traceName(TWO, 1, 0)).toBe('S21')
    expect(smithPoints(TWO, 1)).toEqual([{ re: -0.1, im: 0 }])
  })
})

describe('Touchstone export', () => {
  it('writes a one-port file in GHz real/imaginary', () => {
    const lines = toTouchstone(ONE, 'rc').trim().split('\n')
    expect(lines[0]).toMatch(/^! rc:/)
    expect(lines).toContain('# GHz S RI R 50')
    const data = dataLines(toTouchstone(ONE, 'rc'))
    expect(data).toHaveLength(3)
    expect(data[1].split(' ').map(Number)).toEqual([2, 0.5, 0])
  })

  it('orders a two-port as S11 S21 S12 S22', () => {
    const data = dataLines(toTouchstone(TWO))
    expect(data).toHaveLength(1)
    expect(data[0].split(' ').map(Number)).toEqual([5, 0.1, 0, 0, 0.9, 0, 0.9, -0.1, 0])
  })

  it('writes a matrix row per line for three ports', () => {
    const n = 3
    const res = {
      freq_ghz: [1],
      ports: Array.from({ length: n }, (_, i) => ({ id: `P${i + 1}`, z0: 50 })),
      s_re: Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => [i * 10 + j])),
      s_im: Array.from({ length: n }, () => Array.from({ length: n }, () => [0])),
    }
    const data = dataLines(toTouchstone(res))
    expect(data).toHaveLength(3)
    expect(data[0].split(' ').map(Number).slice(0, 3)).toEqual([1, 0, 0])
    expect(Number(data[2].trim().split(' ')[0])).toBe(20)
  })

  it('continues long rows (more than four ports) on following lines', () => {
    const n = 5
    const res = {
      freq_ghz: [1],
      ports: Array.from({ length: n }, (_, i) => ({ id: `P${i + 1}`, z0: 50 })),
      s_re: Array.from({ length: n }, () => Array.from({ length: n }, () => [0])),
      s_im: Array.from({ length: n }, () => Array.from({ length: n }, () => [0])),
    }
    expect(dataLines(toTouchstone(res))).toHaveLength(10) // 5 rows in 2 lines each
  })

  it('notes port impedances that differ, and names the file by port count', () => {
    const res = { ...TWO, ports: [{ id: 'P1', z0: 50 }, { id: 'P2', z0: 75 }] }
    const text = toTouchstone(res)
    expect(text).toMatch(/Port impedances: P1=50, P2=75/)
    expect(text).toMatch(/# GHz S RI R 50/)
    expect(touchstoneName('chip', 3)).toBe('chip.s3p')
    expect(touchstoneName('', 1)).toBe('schematic.s1p')
  })
})
