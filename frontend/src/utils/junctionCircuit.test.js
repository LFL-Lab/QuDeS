import { describe, expect, it } from 'vitest'
import {
  addPad, addWire, cutoutText, itemAt, missingSettings, padOnEdge, padSizesOf, parseCutout, placeJunction, removeItem, toLocalAngle,
  toLocalUm, toWorldAngle, toWorldMm,
} from './junctionCircuit.js'

// The junction circuit editor's spec edits (um, in the JunctionCircuit's own frame) and its frame on the design (mm).

describe('the circuit frame', () => {
  it('goes there and back, turned and mirrored as the instance is', () => {
    for (const pose of [{ x: 1, y: 2, rotation: 0 }, { x: 1, y: 2, rotation: 90 }, { x: -0.5, y: 0.3, rotation: 30, mirror: true }]) {
      const local = [12.5, -40]
      const back = toLocalUm(pose, toWorldMm(pose, local))
      expect(back[0]).toBeCloseTo(local[0], 3)
      expect(back[1]).toBeCloseTo(local[1], 3)
      expect(toLocalAngle(pose, toWorldAngle(pose, 75))).toBeCloseTo(75, 6)
    }
    expect(toWorldMm({ x: 1, y: 2, rotation: 90 }, [1000, 0])).toEqual([expect.closeTo(1, 9), expect.closeTo(3, 9)]) // its x runs up
    expect(toWorldAngle({ x: 0, y: 0, rotation: 90, mirror: true }, 90)).toBe(0) // mirrored: +y is -y, then turned
  })
})

describe('spec edits', () => {
  it('a pad on an edge points out of a metal polygon, and into a cut-out (a gap in the ground)', () => {
    const edge = { p: [1, 0], q: [1, 1], n: [1, 0] }
    expect(padOnEdge({ ...edge, shape: { subtract: false } }, [1.01, 0.52], 0.05)).toEqual({ at: [1, 0.5], dir: 0 })
    expect(padOnEdge({ ...edge, shape: { subtract: true } }, [1.01, 0.8], 0.05)).toEqual({ at: [1, 0.8], dir: 180 })
  })

  it('names new parts after the ones there, snaps a junction onto the nearest wire and removes a wire with its junctions', () => {
    let { spec } = addPad({ pads: [{ id: 'pad1', at: [0, 0], dir: 0 }] }, [5, 0], 180, { inset: 1, back: 3, side: 3, shift: 0, cutout: null, triangle: null })
    expect(spec.pads.map((p) => p.id)).toEqual(['pad1', 'pad2'])
    expect(spec.pads[1]).toMatchObject({ inset: 1, back: 3, side: 3, shift: 0, cutout: null })
    spec = { ...spec, wires: [{ id: 'w', points: [[0, 0], [0, 10]], width: 1.5 }] }
    const sizes = { width: 0.3, finger_length: 1, taper_length: 0.5, gap: 0.2 }
    const made = placeJunction(spec, [0.4, 3], 1, sizes)
    expect(made.spec.junctions[0]).toEqual({ id: 'jj1', name: 'jj1', wire: 'w', at: [0, 3], angle: 90, ...sizes })
    expect(placeJunction(spec, [0.4, 3], 1, { width: 0.3 })).toBeNull() // the other sizes not set: nothing is filled in
    expect(placeJunction(spec, [5, 3], 1, sizes)).toBeNull() // no wire near
    expect(addWire(spec, [[0, 0], [1, 0]], undefined)).toBeNull() // a wire needs the user's width
    expect(addWire(spec, [[0, 0], [1, 0]], 1.5).spec.wires.at(-1).width).toBe(1.5)
    expect(itemAt(made.spec, [0.1, 3.1], 0.5)).toEqual({ type: 'junction', id: 'jj1' })
    expect(itemAt(made.spec, [0.1, 8], 0.5)).toEqual({ type: 'wire', id: 'w' })
    expect(removeItem(made.spec, { type: 'wire', id: 'w' })).toMatchObject({ wires: [], junctions: [] })
  })
})

describe("the user's sizes", () => {
  it('reads a cut-out as none or its points, and writes it back', () => {
    expect(parseCutout('')).toEqual({ value: null, error: null }) // not set yet
    expect(parseCutout('None').value).toBe('none')
    const ring = parseCutout('0,-0.8 -1.5,-0.8; -1.5,-2.5 -4,-2.5 -4,2.5 -1.5,2.5 -1.5,0.8 0,0.8').value
    expect(ring).toHaveLength(8)
    expect(ring[3]).toEqual([-4, -2.5])
    expect(cutoutText(ring)).toBe('0,-0.8 -1.5,-0.8 -1.5,-2.5 -4,-2.5 -4,2.5 -1.5,2.5 -1.5,0.8 0,0.8')
    expect(parseCutout('0,0 1').error).toMatch(/pairs/)
    expect(parseCutout('0,0 1,1').error).toMatch(/three points/)
  })

  it("lists a template's settings still empty (the triangle's sizes only with a triangle; the measured gap left out)", () => {
    const empty = { metal_gap: null, junction_gap: null, cutout: null, triangle_sides: null, triangle_base: null }
    expect(missingSettings(empty, ['metal_gap'])).toEqual(['junction_gap', 'cutout', 'triangle_sides'])
    expect(missingSettings(empty)).toEqual(['metal_gap', 'junction_gap', 'cutout', 'triangle_sides'])
    const set = { metal_gap: 30, junction_gap: 0.2, cutout: 'none', triangle_sides: 'both', triangle_base: '' }
    expect(missingSettings(set)).toEqual(['triangle_base'])
    expect(missingSettings({ ...set, triangle_sides: 'none' })).toEqual([])
    expect(missingSettings({ ...set, cutout: [[0, 0], [-1, 0], [-1, 1]], triangle_base: 6 })).toEqual([])
  })

  it("makes a new pad's sizes from the panel and says what is missing", () => {
    expect(padSizesOf({}).missing).toEqual(['inset', 'back', 'side', 'shift', 'cutout'])
    const ok = padSizesOf({ inset: '1', back: 3, side: 3, shift: 0, cutout: 'none' })
    expect(ok).toEqual({ sizes: { inset: 1, back: 3, side: 3, shift: 0, cutout: null, triangle: null }, missing: [] })
    const tri = padSizesOf({ inset: 1, back: 3, side: 3, shift: 0, cutout: '0,-1 -2,-1 -2,1 0,1', triangle: { base: 6, height: 4 } })
    expect(tri.missing).toEqual(['triangle overlap', 'triangle shift'])
    expect(tri.sizes.cutout).toEqual([[0, -1], [-2, -1], [-2, 1], [0, 1]])
  })
})
