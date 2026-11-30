import { describe, expect, it } from 'vitest'
import { gridError, gridLabel, gridSteps, gridUnitUm, nm, setGdsGrid } from './gdsGrid.js'

// The design's GDS grid in the document (utils/gdsGrid.js, the twin of backend/services/gds_grid.py): `gds_grid_um`
// is one unit or a coarse and a fine step (um), kept only when it is not the default single 1 nm.

describe('the GDS grid of a document', () => {
  it('is one 1 nm unit by default', () => {
    expect(gridSteps({})).toEqual([0.001])
    expect(gridUnitUm({})).toBe(0.001)
  })

  it('keeps an imported finer unit and a two-step snap', () => {
    expect(gridUnitUm({ gds_grid_um: [0.0005] })).toBe(0.0005)
    expect(gridSteps({ gds_grid_um: [0.005, 0.001] })).toEqual([0.005, 0.001])
    expect(gridUnitUm({ gds_grid_um: [0.005, 0.001] })).toBe(0.001)
    expect(gridLabel([0.005, 0.001])).toBe('5 nm, then 1 nm')
    expect(nm(0.0005)).toBe('0.5')
  })

  it('refuses a grid that is not valid, worded as the backend', () => {
    expect(gridError([0.005, 0.002])).toMatch(/whole multiple/)
    expect(gridError([0.001, 0.005])).toMatch(/whole multiple/)
    expect(gridError([0.001, 0.001])).toMatch(/whole multiple/)
    expect(gridError([0])).toMatch(/above 0/)
    expect(gridError([-1])).toMatch(/above 0/)
    expect(gridError(['x'])).toMatch(/a number/)
    expect(gridError([0.01, 0.005, 0.001])).toMatch(/at most 2/)
    expect(gridError([0.005, 0.001])).toBeNull()
    expect(gridSteps({ gds_grid_um: [0.005, 0.002] })).toEqual([0.001]) // a bad stored grid reads as the default
  })

  it('setGdsGrid stores only what is not the default and round-trips through a saved document', () => {
    const doc = { name: 'd', instances: [] }
    expect(setGdsGrid(doc, [0.001])).toEqual(doc)
    expect(setGdsGrid(doc, null)).toEqual(doc)
    const two = setGdsGrid(doc, [0.005, 0.001])
    expect(two.gds_grid_um).toEqual([0.005, 0.001])
    expect(gridSteps(JSON.parse(JSON.stringify(two)))).toEqual([0.005, 0.001])
    expect(setGdsGrid(two, [0.001])).toEqual(doc)
    expect(() => setGdsGrid(doc, [0.005, 0.002])).toThrow(/whole multiple/)
  })
})
