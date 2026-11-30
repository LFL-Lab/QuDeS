import { describe, expect, it } from 'vitest'
import { isReflection, meshEdges, niceTicks, project, objectKind, readableOn, sparamPorts, sparamValue, unionBox } from './results.js'

// Helpers of the Results page: S-parameter transforms, plot ticks, mesh edges and the 3D projection.
describe('sparamValue', () => {
  it('converts a complex sample to dB, magnitude, phase, real and imaginary', () => {
    expect(sparamValue(0.5, 0, 'db')).toBeCloseTo(-6.0206, 3)
    expect(sparamValue(3, 4, 'mag')).toBe(5)
    expect(sparamValue(0, 1, 'phase')).toBeCloseTo(90)
    expect(sparamValue(0.25, -0.5, 'real')).toBe(0.25)
    expect(sparamValue(0.25, -0.5, 'imag')).toBe(-0.5)
  })

  it('gives null for missing data and for dB of zero', () => {
    expect(sparamValue(null, 1, 'db')).toBeNull()
    expect(sparamValue(0, 0, 'db')).toBeNull()
  })
})

describe('S-parameter names', () => {
  it('splits ports and tells reflection from transmission', () => {
    expect(sparamPorts('S(Q1_port,feed)')).toEqual(['Q1_port', 'feed'])
    expect(isReflection('S(1,1)')).toBe(true)
    expect(isReflection('S(1,2)')).toBe(false)
    expect(sparamPorts('nonsense')).toBeNull()
  })
})

describe('niceTicks', () => {
  it('rounds the step and covers the range', () => {
    expect(niceTicks(0, 10, 5)).toEqual([0, 2, 4, 6, 8, 10])
    expect(niceTicks(-0.3, 0.3, 6)).toEqual([-0.3, -0.2, -0.1, 0, 0.1, 0.2, 0.3])
    expect(niceTicks(5, 5)).toEqual([5])
  })

  it('a range below the floating-point resolution of its values gives one tick instead of looping', () => {
    // S11 = S21 = -6.0206 dB of a 100 ohm series resistor between 50 ohm ports, equal up to rounding: a step of
    // ~1e-16 needs tick numbers k ~ 6e16, beyond 2^53 where k++ no longer moves on.
    const lo = 20 * Math.log10(0.5) // S11 = S21 = R / (2 Z0 + R) = 2 Z0 / (2 Z0 + R) = 0.5
    expect(niceTicks(lo, lo + 1e-15, 6)).toEqual([Number(lo.toPrecision(12))])
    expect(niceTicks(1e20, 1e20 + 1e5, 6)).toHaveLength(1)
  })
})

describe('meshEdges', () => {
  it('lists each shared edge once', () => {
    // Two triangles sharing the edge 0-2.
    const e = meshEdges([0, 1, 2, 0, 2, 3])
    expect(e.length / 2).toBe(5)
  })

  it('keeps edges between very large vertex indices apart', () => {
    // Indices near 2^32: a packed double key could not tell these edges apart.
    const big = 4294967290
    const e = meshEdges([big, big + 1, big + 2, big, big + 1, big + 3])
    expect(Array.from(e)).toEqual([big, big + 1, big + 1, big + 2, big, big + 2, big + 1, big + 3, big, big + 3])
  })
})

describe('project', () => {
  const view = (yaw, pitch) => ({ yaw, pitch, center: [0, 0, 0], zScale: 1 })

  it('top view (pitch 90°) maps x, y to the screen and z to depth', () => {
    const [sx, sy, d] = project(1, 2, 3, view(0, Math.PI / 2))
    expect([sx, sy, d].map((v) => Math.round(v * 1e9) / 1e9)).toEqual([1, 2, 3])
  })

  it('front view (pitch 0) maps z to screen up', () => {
    const [sx, sy] = project(1, 2, 3, view(0, 0))
    expect([sx, sy]).toEqual([1, 3])
  })

  it('stretches z about the center', () => {
    const [, sy] = project(0, 0, 2, { ...view(0, 0), center: [0, 0, 1], zScale: 10 })
    expect(sy).toBe(10)
  })
})

describe('unionBox', () => {
  it('joins boxes and ignores missing ones', () => {
    expect(unionBox([[0, 0, 0, 1, 1, 1], null, [-1, 0, 0, 0, 2, 3]])).toEqual([-1, 0, 0, 1, 2, 3])
    expect(unionBox([null])).toBeNull()
  })
})

describe('readableOn (mesh colors against the view background)', () => {
  it('keeps the hue and saturation, holds the lightness to 22-42 % on light and 62-85 % on dark', () => {
    expect(readableOn('rgb(255, 255, 255)', false)).toBe('hsl(0, 0%, 42%)') // AEDT's white port sheet, light view
    expect(readableOn('rgb(255, 255, 255)', true)).toBe('hsl(0, 0%, 85%)')
    expect(readableOn('#2f6fed', true)).toBe('hsl(220, 84%, 62%)')
    expect(readableOn('rgb(0, 128, 128)', false)).toBe('hsl(180, 100%, 25%)') // already readable: unchanged lightness
  })

  it('a color it cannot read is returned as it is', () => {
    expect(readableOn('teal', true)).toBe('teal')
  })
})

describe('objectKind (what an exported AEDT object is)', () => {
  it('vacuum, port sheet, metal (any other sheet or a conductor material) or volume', () => {
    expect(objectKind({ name: 'vacuum_box', material: 'vacuum' })).toBe('vacuum')
    expect(objectKind({ name: 'box', material: 'Air' })).toBe('vacuum')
    expect(objectKind({ name: 'Port1_sheet', material: '', sheet: true })).toBe('port')
    expect(objectKind({ name: 'metal_L1_1', material: '', sheet: true })).toBe('metal')
    expect(objectKind({ name: 'bump', material: 'pec' })).toBe('metal')
    expect(objectKind({ name: 'trace', material: 'Aluminum' })).toBe('metal')
    expect(objectKind({ name: 'substrate', material: 'cryo_silicon' })).toBe('volume')
    expect(objectKind({ name: 'port_block', material: 'silicon' })).toBe('volume') // a solid named port is not a port sheet
  })
})
