import { describe, expect, it } from 'vitest'
import { MAX_DIVISIONS, autoFrom, autoMesh, autoSteps, resize, stepsOf, totalWidth, withRanges } from './bandSteps.js'

// The gradient band's divisions: ranges, automatic lengths (half the distance to the far edge), single bands (band_um),
// resizing the count.

describe('autoMesh', () => {
  it('is half the distance to the far edge, at least 0.5 um', () => {
    expect(autoMesh(10)).toBe(5)
    expect(autoMesh(30)).toBe(15)
    expect(autoMesh(0.6)).toBe(0.5)
    expect(autoMesh(0)).toBe(0.5)
  })
})

describe('withRanges', () => {
  it('numbers each division from where the one before ends and gives it the automatic length', () => {
    const out = withRanges([{ width_um: 10 }, { width_um: 20 }, { width_um: 40 }])
    expect(out.map((s) => [s.from_um, s.to_um, s.mesh_um, s.mesh_edited])).toEqual([[0, 10, 5, false], [10, 30, 15, false], [30, 70, 35, false]])
  })

  it('keeps an edited length, and follows the widths otherwise', () => {
    const out = withRanges([{ width_um: 10 }, { width_um: 20, mesh_um: 3, mesh_edited: true }, { width_um: 40 }])
    expect(out.map((s) => s.mesh_um)).toEqual([5, 3, 35])
    expect(withRanges([{ width_um: 20 }, out[1], out[2]]).map((s) => s.mesh_um)).toEqual([10, 3, 40])
  })

  it('an edit flag without a length is not an edit', () => {
    expect(withRanges([{ width_um: 10, mesh_um: null, mesh_edited: true }])[0]).toMatchObject({ mesh_um: 5, mesh_edited: false })
  })
})

describe('stepsOf', () => {
  it('uses the rule\'s divisions', () => {
    const band_steps = [{ width_um: 5, mesh_um: 2, mesh_edited: true, from_um: 0, to_um: 5 }]
    expect(stepsOf({ band_steps })).toBe(band_steps)
  })

  it('reads a rule with only band_um as one division', () => {
    expect(stepsOf({ band_um: 12 })).toEqual([{ width_um: 12, mesh_um: 6, mesh_edited: false, from_um: 0, to_um: 12 }])
    expect(stepsOf({ band_um: 12, band_mesh_um: 1, band_mesh_edited: true })[0]).toMatchObject({ mesh_um: 1, mesh_edited: true })
    expect(stepsOf({})[0].width_um).toBe(10)
  })
})

describe('resize', () => {
  const two = withRanges([{ width_um: 10, mesh_um: 2, mesh_edited: true }, { width_um: 20 }])

  it('adds divisions as wide as the last, with automatic lengths', () => {
    const out = resize(two, 4)
    expect(out.map((s) => s.width_um)).toEqual([10, 20, 20, 20])
    expect(out.map((s) => s.mesh_um)).toEqual([2, 15, 25, 35])
    expect(out.map((s) => s.mesh_edited)).toEqual([true, false, false, false])
  })

  it('drops divisions from the far end, and never goes below 1 or above the maximum', () => {
    expect(resize(two, 1).map((s) => s.width_um)).toEqual([10])
    expect(resize(two, 0)).toHaveLength(1)
    expect(resize(two, 1000)).toHaveLength(MAX_DIVISIONS)
    expect(resize(two, 2.4)).toHaveLength(2)
  })
})

describe('totalWidth', () => {
  it('is the sum of the widths', () => {
    expect(totalWidth([{ width_um: 10 }, { width_um: 20.5 }])).toBe(30.5)
    expect(totalWidth([{ width_um: 'x' }])).toBe(0)
  })
})

describe('automatic band', () => {
  it('strips meshed from min to max, linear or quadratic, each `elements` of its sizes wide (as the backend makes them)', () => {
    const auto = { profile: 'linear', min_um: 1, max_um: 4, divisions: 4, elements: 2 }
    expect(autoSteps(auto).map((s) => [s.from_um, s.to_um, s.mesh_um])).toEqual([[0, 2, 1], [2, 6, 2], [6, 12, 3], [12, 20, 4]])
    expect(autoSteps({ ...auto, profile: 'quadratic' }).map((s) => [s.mesh_um, s.width_um])).toEqual([[1, 2], [1.333, 2.667], [2.333, 4.667], [4, 8]])
    expect(autoSteps({ ...auto, elements: 3 }).map((s) => s.width_um)).toEqual([3, 6, 9, 12])
    expect(autoSteps({ ...auto, divisions: 1 }).map((s) => [s.width_um, s.mesh_um])).toEqual([[2, 1]])
    expect(stepsOf({ band_auto: auto, band_steps: [{ width_um: 3, mesh_um: 9 }] })).toHaveLength(4) // the gradient wins
  })

  it('a band switched to automatic starts from its own width and sizes (one strip: its size the max, 4 x finer the min)', () => {
    expect(autoFrom(withRanges([{ width_um: 8, mesh_um: null }]))).toEqual({ profile: 'linear', min_um: 1, max_um: 4, divisions: 4, elements: 2 })
    expect(autoFrom(withRanges([{ width_um: 10, mesh_um: 2, mesh_edited: true }, { width_um: 20, mesh_um: 8, mesh_edited: true }])))
      .toEqual({ profile: 'linear', min_um: 2, max_um: 8, divisions: 4, elements: 2 })
  })
})
