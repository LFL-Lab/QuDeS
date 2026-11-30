import { describe, expect, it } from 'vitest'
import golden from '../../../backend/tests/fixtures/sketch_golden.json'
import { paramCue } from './cue.js'
import { evaluateDetailed, withDefaults } from './model.js'
import * as ops from './ops.js'

// What a parameter stands for, shown on the canvas while it is pointed at or picked in the Parameters tab (sketch/cue.js):
// one arrow where the drawing measures it, a mark on every corner it rounds; the shapes it moves outlined.

const cueOf = (defn, name) => {
  const d = withDefaults(defn)
  const { result, corners } = evaluateDetailed(d)
  return paramCue(d, { ...result, corner: corners }, name)
}
const rounded = (dim) => ({ ...dim, a: dim.a.map((v) => Math.round(v * 1e6) / 1e6), b: dim.b.map((v) => Math.round(v * 1e6) / 1e6) })

describe('paramCue', () => {
  it('a width set as -w/2 and w/2 is one arrow across the shape', () => {
    const cue = cueOf(golden.rounded_rect.definition, 'w')
    expect(cue.label).toBe('w = 100')
    expect(cue.dims.map(rounded)).toEqual([{ a: [-50, -30], b: [50, -30], axis: 'x', label: 'w = 100' }])
    expect(cue.shapes).toEqual(['s1'])
  })

  it('a gap held by a distance constraint is an arrow between the two sides it keeps apart', () => {
    const cue = cueOf(golden.island.definition, 'gap_right')
    expect(cue.dims.map(rounded)).toEqual([{ a: [40, 20], b: [60, 25], axis: 'x', label: 'gap_right = 20' }])
    expect(cue.shapes).toEqual(['s2']) // the etch is what it moves
  })

  it('a length used in many places is one arrow: from the center out to one arm, not to all of them', () => {
    let d = withDefaults({ name: 'X' })
    d = ops.addParam(d, 'L', 100).defn
    d = ops.addRect(d, 10, -5, 90, 5).defn // right arm
    d = ops.setPointField(d, 'p2', 'x', 'L')
    d = ops.addRect(d, -90, -5, -10, 5).defn // left arm
    d = ops.setPointField(d, 'p5', 'x', '-L')
    d = ops.addRect(d, -5, 10, 5, 90).defn // top arm
    d = ops.setPointField(d, 'p11', 'y', 'L')
    const cue = cueOf(d, 'L')
    expect(cue.dims.map(rounded)).toEqual([{ a: [0, -5], b: [100, -5], axis: 'x', label: 'L = 100' }])
    expect(cue.points).toEqual([]) // no marks on the corners it moves
    expect(cue.shapes).toEqual(['s1', 's2', 's3'])
  })

  it('a length measured from a corner it does not move: the arrow runs from that corner', () => {
    let d = withDefaults({ name: 'X' })
    d = ops.addParam(d, 'claw', 30).defn
    d = ops.addRect(d, 0, 0, 10, 10).defn
    d = ops.setPointField(d, 'p2', 'x', 'claw + 0')
    d = ops.setPointField(d, 'p3', 'x', '10 + claw - 10')
    const cue = cueOf(d, 'claw')
    expect(cue.dims.map(rounded)).toEqual([{ a: [0, 0], b: [30, 0], axis: 'x', label: 'claw = 30' }])
  })

  it('a corner placed that far from the origin gets an arrow from the axis; a size it only enters into, a mark', () => {
    let d = withDefaults({ name: 'X' })
    d = ops.addParam(d, 'L', 120).defn
    d = ops.addRect(d, 0, 0, 100, 20).defn
    d = ops.setPointField(d, 'p2', 'x', 'L')
    d = ops.addCircle(d, 0, 50, 10).defn
    d = ops.setShape(d, 's2', { r: 'L/4' })
    const cue = cueOf(d, 'L')
    expect(cue.dims.map(rounded)).toContainEqual({ a: [0, 0], b: [120, 0], axis: 'x', label: 'L = 120' })
    // L/4 is not L: the radius gets a mark, not an arrow that claims to be L
    expect(cue.dims).toHaveLength(1)
    expect(cue.shapes).toEqual(expect.arrayContaining(['s1', 's2']))
  })

  it('a fillet is a mark on its corner, a path width an arrow across it, and a parameter used by another shows that one too', () => {
    let d = withDefaults({ name: 'X' })
    d = ops.addParam(d, 'r', 5).defn
    d = ops.addParam(d, 'w', '2*r').defn
    d = ops.addRect(d, 0, 0, 100, 20).defn
    d = ops.setCorner(d, 'p3', 'fillet', 'r')
    d = ops.addPath(d, [[0, 50], [100, 50]], 10).defn
    d = ops.setShape(d, 's2', { width: 'w' })
    const cue = cueOf(d, 'r')
    expect(cue.points).toEqual([[100, 20]]) // the fillet it is the radius of, not the path it is half the width of
    // every corner it rounds is marked, fillets and chamfers alike
    const more = ops.setCorner(ops.setCorner(d, 'p1', 'fillet', 'r'), 'p2', 'chamfer', 'r')
    expect(cueOf(more, 'r').points).toEqual(expect.arrayContaining([[0, 0], [100, 0], [100, 20]]))
    expect(cueOf(more, 'r').points).toHaveLength(3)
    expect(cue.dims).toEqual([])
    // only used through w: w's arrow
    d = ops.setCorner(d, 'p3', 'fillet', '0')
    expect(cueOf(d, 'r').dims.map(rounded)).toEqual([{ a: [50, 45], b: [50, 55], axis: null, label: 'w = 10' }])
  })

  it('a parameter that drives nothing, or has no value, shows nothing', () => {
    let d = withDefaults({ name: 'X' })
    d = ops.addParam(d, 'unused', 3).defn
    expect(cueOf(d, 'unused')).toMatchObject({ dims: [], points: [], shapes: [] })
    expect(cueOf(d, 'nope').dims).toEqual([])
  })
})
