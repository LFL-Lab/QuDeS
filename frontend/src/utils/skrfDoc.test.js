import { describe, expect, it } from 'vitest'
import { emptyDoc, isOwnDoc, normalizeDoc, sweepDerived, windowAt } from './skrfDoc.js'

// The scikit-rf engine's document: the sheet plus a sweep and a substrate, and no harmonic-balance setup.

describe('a new scikit-rf document', () => {
  it('has the default sweep and substrate, its engine and nothing drawn', () => {
    const d = emptyDoc('q')
    expect(d).toMatchObject({ engine: 'skrf', name: 'q', components: [], wires: [], sweep: { start: '1', stop: '10', points: '10001', scale: 'linear', solver: 'hybrid' } })
    expect(d.substrate.eps_r).toBe('11.45')
    expect(d).not.toHaveProperty('hb')
  })

  it('normalizes anything read from storage or a file', () => {
    expect(normalizeDoc(null)).toEqual(emptyDoc())
    const d = normalizeDoc({
      name: 'x',
      components: [{ id: 'R1', type: 'resistor' }],
      wires: [{ id: 'w1', a: { component: 'R1', terminal: '1' }, b: { component: 'R1', terminal: '2' } }],
      sweep: { stop: '20' },
    })
    expect(d.components[0]).toMatchObject({ rotation: 0, mirror: false, x: 0, y: 0, params: {} })
    expect(d.wires[0].route).toBe('hv')
    expect(d.sweep).toMatchObject({ start: '1', stop: '20' })
    expect(normalizeDoc({ components: 'nope', wires: 3 }).components).toEqual([])
  })

  it('drops a harmonic-balance section, which belongs to another engine', () => {
    const noEngine = { name: 'plain', hb: { pumps: [], mixing: 'both' }, components: [{ id: 'R1', type: 'resistor' }], wires: [] }
    const d = normalizeDoc(noEngine)
    expect(d).not.toHaveProperty('hb')
    expect(d.engine).toBe('skrf')
    expect(d.components).toHaveLength(1)
  })

  it('opens its own documents and ones without an engine field, never the other engine\'s', () => {
    expect(isOwnDoc({ engine: 'skrf' })).toBe(true)
    expect(isOwnDoc({ name: 'plain' })).toBe(true)
    expect(isOwnDoc({ engine: 'jc' })).toBe(false)
    expect(isOwnDoc(null)).toBe(false)
  })
})

describe('the sweep worked out the other way (sweepDerived)', () => {
  const base = { start: '6.2', stop: '7.6', scale: 'linear' }
  it('set by points: their spacing in MHz', () => {
    expect(sweepDerived({ ...base, by: 'points', points: '14001' }).step).toBeCloseTo(0.1, 9)
  })
  it('set by spacing: as many points as fit, and where the last is', () => {
    expect(sweepDerived({ ...base, by: 'step', step: '0.1' })).toMatchObject({ points: 14001 })
    const d = sweepDerived({ ...base, by: 'step', step: '0.3' })
    expect(d.points).toBe(4667)
    expect(d.last).toBeCloseTo(6.2 + 4666 * 0.0003, 9)
  })
  it('nothing when the fields do not read', () => {
    expect(sweepDerived({ ...base, by: 'step', step: '0' })).toEqual({ points: null, step: null, last: null })
    expect(sweepDerived({ ...base, by: 'points', points: 'x' }).step).toBeNull()
  })
})

describe('a refinement window round a picked frequency (windowAt)', () => {
  const res = { freq_ghz: [6.9, 6.901, 6.902, 6.903, 6.904], resonances: [{ f_ghz: 6.9021234, kappa_mhz: 0.4, resolved: true }, { f_ghz: 6.9035, kappa_mhz: 2, resolved: false }] }
  it('near a resolved resonance: +-10 kappa round it, 1001 points', () => {
    expect(windowAt(res, 6.902)).toEqual({ center: '6.9021234', span: '8', points: '1001', shape: 'lorentzian', kappa: '0.4', kappaFound: 0.4 })
    // with a spacing at the line: as many points as the Lorentzian spacing needs (refine.lorentzian_count)
    expect(windowAt(res, 6.902, { stepHz: 200 }).points).toBe('3043')
  })
  it('near one not resolved: four spacings round it, evenly', () => {
    expect(windowAt(res, 6.9036)).toMatchObject({ center: '6.9035', span: '4' })
  })
  it('with no resonance near: 50 spacings round the picked frequency', () => {
    expect(windowAt({ ...res, resonances: [] }, 6.9005)).toEqual({ center: '6.9005', span: '50', points: '1001' })
  })
})

it('a stored sweep always has its windows as a list of text fields', () => {
  expect(normalizeDoc({ engine: 'skrf', sweep: { windows: 'x' } }).sweep.windows).toEqual([])
  expect(normalizeDoc({ engine: 'skrf', sweep: { windows: [{ center: 7, span: 1, points: 11 }, null] } }).sweep.windows).toEqual([{ center: '7', span: '1', points: '11' }])
})
