import { describe, expect, it } from 'vitest'
import { DEFAULT_HB, DEFAULT_PUMP, MAX_PUMPS, modeLabel, modeOptions, modeResult, normalizeHb, peakGain, pumpCurrentUa, sweepGainDb } from './harmonicBalance.js'
import { emptyDoc, normalizeDoc } from './jcDoc.js'

// Harmonic-balance helpers: the setup stored in the document, mode names, the gain figures read off a result and the
// pump current of a power. Results are { freq_ghz, ports, s_re[i][j][k], s_im[i][j][k], conversion: [...] }.

// one port; |S11| = 1 except a gain peak of 4 (12 dB) at the 5th of 9 points, falling to 1 at the ends
const mags = [1, 1.2, 2, 3.2, 4, 3.2, 2, 1.2, 1]
const ONE = {
  freq_ghz: [4.6, 4.65, 4.7, 4.725, 4.75, 4.775, 4.8, 4.85, 4.9],
  ports: [{ id: 'P1', z0: 50 }],
  s_re: [[mags.map((m) => -m)]],
  s_im: [[mags.map(() => 0)]],
  conversion: [{ mode: [-2], s_re: [[mags.map((m) => m * 0.1)]], s_im: [[mags.map(() => 0)]] }],
}

describe('the stored setup', () => {
  it('is part of every new JosephsonCircuits document, with one pump tone at the JPA example', () => {
    const d = emptyDoc()
    expect(d.hb).toEqual(DEFAULT_HB)
    expect(d.hb.pumps).toEqual([DEFAULT_PUMP])
    expect(d.hb.pumps[0]).not.toBe(DEFAULT_HB.pumps[0]) // a copy: editing a document never edits the default
  })

  it('fills in what a document is missing and keeps at most two tones', () => {
    expect(normalizeHb(undefined)).toEqual(DEFAULT_HB)
    expect(normalizeHb({ signal: { stop: '6' } }).signal).toEqual({ start: '4.5', stop: '6', points: '101' })
    expect(normalizeHb({ pumps: [] }).pumps).toEqual([])
    expect(normalizeHb({ pumps: [{ freq: '7' }] }).pumps).toEqual([{ freq: '7', port: '1', power: '-100' }])
    expect(normalizeHb({ pumps: [{}, {}, {}, {}] }).pumps).toHaveLength(MAX_PUMPS)
    expect(normalizeHb(5)).toEqual(DEFAULT_HB)
    expect(normalizeDoc({ components: [], wires: [] }).hb).toEqual(DEFAULT_HB)
    expect(normalizeDoc({ hb: { mixing: 'both' } }).hb.mixing).toBe('both')
  })
})

describe('pump current', () => {
  it('is the Norton current of the available power, I = sqrt(8 P / Z0)', () => {
    expect(pumpCurrentUa(-127.00023087, 50)).toBeCloseTo(0.00565, 7)
    expect(pumpCurrentUa(0, 50)).toBeCloseTo(Math.sqrt(8e-3 / 50) * 1e6, 6)
    expect(pumpCurrentUa(-100, 100)).toBeCloseTo(pumpCurrentUa(-100, 50) / Math.SQRT2, 9)
    expect(pumpCurrentUa('', 50)).toBeNull()
    expect(pumpCurrentUa('loud', 50)).toBeNull()
    expect(pumpCurrentUa(-100, 0)).toBeNull()
  })
})

describe('modes', () => {
  it('are named by what they are made of', () => {
    expect(modeLabel([0])).toBe('signal')
    expect(modeLabel([-2])).toBe('idler (ωs − 2ωp)')
    expect(modeLabel([2])).toBe('(ωs + 2ωp)')
    expect(modeLabel([-1])).toBe('(ωs − ωp)')
    expect(modeLabel([0, 0])).toBe('signal')
    expect(modeLabel([1, -3])).toBe('(ωs + ωp1 − 3ωp2)')
  })

  it('are offered with the signal first, and give a result of the same shape for the plots', () => {
    expect(modeOptions(ONE).map((m) => m.key)).toEqual(['signal', '[-2]'])
    expect(modeResult(ONE, 'signal')).toBe(ONE)
    const idler = modeResult(ONE, '[-2]')
    expect(idler.s_re[0][0][4]).toBeCloseTo(-0.4 * -1)
    expect(idler.freq_ghz).toBe(ONE.freq_ghz)
    expect(modeResult(ONE, '[9]')).toBe(ONE) // an unknown key falls back to the signal
  })
})

describe('peak gain', () => {
  it('finds the largest gain, where it is, and the 3 dB bandwidth around it', () => {
    const g = peakGain(ONE)
    expect(g.pair).toEqual([0, 0])
    expect(g.db).toBeCloseTo(20 * Math.log10(4), 9)
    expect(g.freq_ghz).toBe(4.75)
    // 3 dB below the peak in power is |S| >= 4 / sqrt(2) = 2.83: the points 3.2, 4, 3.2 -> 4.725 .. 4.775
    expect(g.bandwidth_ghz).toBeCloseTo(0.05, 9)
    expect(g.atEdge).toBe(false)
  })

  it('says when the band is cut by the sweep, and has no bandwidth for a single point', () => {
    const wide = { ...ONE, s_re: [[mags.map(() => -4)]] }
    expect(peakGain(wide).atEdge).toBe(true)
    const one = { ...ONE, freq_ghz: [4.75], s_re: [[[-4]]], s_im: [[[0]]] }
    expect(peakGain(one).bandwidth_ghz).toBeNull()
  })

  it('looks at every port pair', () => {
    const two = {
      freq_ghz: [5],
      ports: [{ id: 'P1', z0: 50 }, { id: 'P2', z0: 50 }],
      s_re: [[[0.1], [3]], [[0.2], [0.1]]],
      s_im: [[[0], [0]], [[0], [0]]],
    }
    expect(peakGain(two).pair).toEqual([0, 1])
  })

  it('is null when nothing is above 0 dB (a passive circuit)', () => {
    const passive = { ...ONE, s_re: [[mags.map(() => -1)]] }
    expect(peakGain(passive)).toBeNull()
  })
})

describe('a pump power sweep', () => {
  it('gives the gain in dB at each power', () => {
    const sweep = { power_dbm: [-130, -120], s_re: [[[3, 0.5]]], s_im: [[[4, 0]]] }
    expect(sweepGainDb(sweep, 0, 0)[0]).toBeCloseTo(20 * Math.log10(5), 9)
    expect(sweepGainDb(sweep, 0, 0)[1]).toBeCloseTo(20 * Math.log10(0.5), 9)
  })
})
