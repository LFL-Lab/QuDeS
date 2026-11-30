import { describe, expect, it } from 'vitest'
import { evaluate, evaluateDetailed, withDefaults } from '../sketch/model.js'
import * as ops from '../sketch/ops.js'
import { edgeCursor, hitTest, niceGrid, snapPoint, withoutRepeatedLast } from './hit.js'
import { insideShape, roundPatch } from './roundPatch.js'

// More of picking on the builder canvas (builder/hit.js; the priorities are in hit.test.js) and of the rounded corners of a
// combined shape (builder/roundPatch.js; see roundPatch.test.js):
// - a copy of a repeated shape picks the repeat; a copy of an attachment on another side picks the attachment (the point is
//   taken back through that side's turn / flip / move); a connection lying over its circles is picked only where no circle
//   is; a path whose corners are not placed cannot be picked;
// - a side's resize cursor is the diagonal nearest its normal; a side that cannot be found gets 'move';
// - insideShape answers "is this point in the shape" for repeats, paths and nested booleans as the canvas draws them, and a
//   rounded corner of a boolean made of a repeat or a path is found from those outlines; a zero radius rounds nothing.

const empty = () => withDefaults({ name: 'D' })
const setup = (defn) => {
  const { result, corners } = evaluateDetailed(defn)
  return { defn, ev: { ...result, corner: corners } }
}
const SCALE = 2
const hit = ({ defn, ev }, p, selected) => hitTest(defn, ev, p, SCALE, selected)

describe('picking copies', () => {
  it('a copy of a repeated shape picks the repeat', () => {
    let d = ops.addRect(empty(), 0, 0, 10, 10).defn
    d = ops.addRepeat(d, 's1', { count: '3', dx: '50', dy: '0' }).defn
    const s = setup(d)
    expect(hit(s, [105, 5])).toEqual({ type: 'shape', sid: 's2' }) // the third copy
    expect(hit(s, [30, 5])).toBeNull() // between copies
    expect(hit(s, [5, 5])).toEqual({ type: 'shape', sid: 's1' }) // the shape itself (the first) is the shape, not the repeat
  })

  it('a copy of an attachment on another side picks the attachment', () => {
    let d = ops.addRect(empty(), 60, -10, 80, 10).defn
    d = ops.addAttach(d, ['s1'], evaluate(d), 'claw').defn
    d = ops.addSite(d, 's2') // north: turned a quarter about the origin, so at x -10..10, y 60..80
    const s = setup(d)
    expect(hit(s, [0, 70])).toEqual({ type: 'shape', sid: 's2' })
    expect(hit(s, [70, 0])).toEqual({ type: 'shape', sid: 's1' }) // the drawing itself
    expect(hit(s, [-70, 0])).toBeNull()
  })

  it('a side whose turn cannot be undone (squashed to nothing) picks nothing there', () => {
    let d = ops.addRect(empty(), 60, -10, 80, 10).defn
    d = ops.addAttach(d, ['s1'], evaluate(d), 'claw').defn
    d = ops.addSite(d, 's2')
    const s = setup(d)
    const att = s.ev.shapes.find((x) => x.id === 's2')
    att.sites[1].matrix = [0, 0, 0, 0, 0, 70]
    expect(hit(s, [0, 70])).toBeNull()
  })

  it('a connection is picked where no circle is; over a circle the circle wins', () => {
    let d = ops.addCircle(empty(), 0, 0, 10).defn
    d = ops.addCircle(d, 60, 0, 10).defn
    d = ops.addBridge(d, 's1', 's2', evaluate(d)).defn
    const s = setup(d)
    expect(hit(s, [30, 0])).toEqual({ type: 'shape', sid: 's3' })
    expect(hit(s, [3, 3])).toEqual({ type: 'shape', sid: 's1' })
  })

  it('a path whose corners are not all placed cannot be picked', () => {
    let d = ops.addPath(empty(), [[0, 0], [100, 0]], 10).defn
    d = ops.setPointField(d, 'p2', 'x', 'nope')
    expect(hit(setup(d), [50, 0])).toBeNull()
  })

  it('a grip is only offered at a real corner (not at the end of a path)', () => {
    const s = setup(ops.addPath(empty(), [[0, 0], [100, 0], [100, 100]], 10).defn)
    // the end p1 is selected: no grip, so the click finds the vertex itself
    expect(hit(s, [0, 0], { points: new Set(['p1']), shapes: new Set(['s1']) })).toEqual({ type: 'vertex', pid: 'p1', sid: 's1' })
  })
})

describe('cursors, snapping and the grid', () => {
  it('a side that cannot be found gets the move cursor; a slanted side gets the diagonal along its normal', () => {
    const s = setup(ops.addPolygon(empty(), [[0, 0], [10, -10], [20, 0]]).defn)
    expect(edgeCursor(s.defn, s.ev, 's9', 0)).toBe('move')
    expect(edgeCursor(s.defn, s.ev, 's1', 5)).toBe('move')
    expect(edgeCursor(s.defn, s.ev, 's1', 0)).toBe('nesw-resize') // runs down-right: dragged up-right / down-left
    expect(edgeCursor(s.defn, s.ev, 's1', 1)).toBe('nwse-resize') // runs up-right
  })

  it('snapping can skip the corners', () => {
    const s = setup(ops.addRect(empty(), 0, 0, 10, 10).defn)
    expect(snapPoint([0.5, 0.5], s.ev, 1, { grid: 5, vertices: false })).toEqual({ point: [0, 0], to: 'grid' })
    expect(snapPoint([0.5, 0.5], s.ev, 1, { grid: 5 })).toEqual({ point: [0, 0], to: 'vertex', pid: 'p1' })
  })

  it('a grid needing more than five times a power of ten takes the next power', () => {
    expect(niceGrid(14 / 6)).toBe(10) // raw 6: 10, not 5
    expect(niceGrid(14 / 0.9)).toBe(1)
  })
})

describe('inside a combined shape, and its rounded corners', () => {
  it('inside a repeat, a path and nested booleans as the canvas draws them', () => {
    let d = ops.addRect(empty(), 0, 0, 10, 10).defn // s1
    d = ops.addRepeat(d, 's1', { count: '2', dx: '20', dy: '0' }).defn // s2: copies at x 20..30
    d = ops.addPath(d, [[0, 50], [40, 50]], 4).defn // s3
    const ev = evaluate(d)
    const byId = new Map(ev.shapes.map((s) => [s.id, s]))
    const rep = byId.get('s2')
    expect(insideShape(ev, byId, rep, [25, 5])).toBe(true)
    expect(insideShape(ev, byId, rep, [5, 5])).toBe(false) // a repeat's own entry is its copies; the shape is drawn by itself
    expect(insideShape(ev, byId, { ...rep, of: 'gone' }, [25, 5])).toBe(false)
    expect(insideShape(ev, byId, byId.get('s3'), [20, 51.5])).toBe(true)
    expect(insideShape(ev, byId, byId.get('s3'), [20, 53])).toBe(false)
    const inner = { id: 'b1', kind: 'boolean', op: 'union', a: ['s1'], b: ['s3'] }
    const outer = { id: 'b2', kind: 'boolean', op: 'intersect', a: ['b1'], b: ['missing'] }
    byId.set('b1', inner)
    byId.set('b2', outer)
    expect(insideShape(ev, byId, inner, [20, 50])).toBe(true)
    expect(insideShape(ev, byId, outer, [20, 50])).toBe(false) // B is not there: nothing overlaps
    expect(insideShape(ev, byId, { kind: 'boolean', op: 'xor', a: ['s1'], b: ['b1'] }, [5, 5])).toBe(false) // in both
    expect(insideShape(ev, byId, { kind: 'polygon' }, [5, 5])).toBe(false) // nothing drawn
  })

  it('a zero radius rounds nothing', () => {
    let d = ops.addRect(empty(), 0, -50, 100, 50).defn
    d = ops.addRect(d, -100, -10, 0, 10).defn
    const r = ops.addBoolean(d, ['s1', 's2'], [], 'union')
    const ev = evaluate(r.defn)
    const b = ev.shapes.find((s) => s.id === r.shapeId)
    expect(roundPatch(ev, b, { x: 0, y: 10, r: 0 })).toBeNull()
  })

  it('the junction of a path with a pad is filled in, found from the path outline', () => {
    let d = ops.addRect(empty(), 0, -50, 100, 50).defn
    d = ops.addPath(d, [[-100, 0], [0, 0]], 20).defn // a lead 20 wide meeting the pad's left side
    const r = ops.addBoolean(d, ['s1', 's2'], [], 'union')
    const ev = evaluate(r.defn)
    const b = ev.shapes.find((s) => s.id === r.shapeId)
    const patch = roundPatch(ev, b, { x: 0, y: 10, r: 5 })
    expect(patch.add).toBe(true)
    expect(patch.points[0]).toEqual([0, 10])
  })

  it('a corner of a repeated copy in a boolean is found too', () => {
    let d = ops.addRect(empty(), 0, 0, 10, 10).defn
    d = ops.addRepeat(d, 's1', { count: '2', dx: '20', dy: '0' }).defn
    d = ops.addRect(d, -50, -50, 50, 50).defn // s3, around them
    const r = ops.addBoolean(d, ['s3'], ['s1'], 'subtract') // a repeat comes with the shape it repeats
    const ev = evaluate(r.defn)
    const b = ev.shapes.find((s) => s.id === r.shapeId)
    expect(b.b).toEqual(['s1', 's2'])
    const patch = roundPatch(ev, b, { x: 30, y: 10, r: 2 }) // a corner of the second hole
    expect(patch).not.toBeNull()
    expect(patch.add).toBe(true) // the inside corner of a hole is filled in
  })
})

describe('withoutRepeatedLast', () => {
  it('drops a last point equal in value (not only in identity) to the one before it', () => {
    expect(withoutRepeatedLast([[0, 0], [4, 0], [4, 3], [4, 3]])).toEqual([[0, 0], [4, 0], [4, 3]])
  })

  it('keeps distinct points and short lists', () => {
    const pts = [[0, 0], [4, 0], [4, 3]]
    expect(withoutRepeatedLast(pts)).toBe(pts)
    expect(withoutRepeatedLast([[1, 1]])).toEqual([[1, 1]])
  })
})
