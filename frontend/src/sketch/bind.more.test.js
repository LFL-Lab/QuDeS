import { describe, expect, it } from 'vitest'
import { evaluateDetailed, withDefaults } from './model.js'
import * as ops from './ops.js'
import { featureOf, groupDim, measureDims, multiSelectionDims, pairGapDims, paramTargets, selectionDims, sideOf, unlinkParam } from './bind.js'

// More of how parameters are tied to the drawing (sketch/bind.js; the main rules are in bind.test.js).
//
// - selectionDims offers the sizes of every kind of shape: a connection's arc radius (arc style) or spline angles (spline
//   style), a repeat's count and step, an attachment side's turn and move, a path's width; a corner's free x / y. Tying a size
//   that a constraint already measures changes that constraint (its sign kept); a side whose ends are both driven elsewhere
//   cannot be tied and says why.
// - multiSelectionDims groups what several shapes have in common: radii, path widths, the rounding of every corner, repeat
//   counts. A group tied to a parameter sets every member, and names the member that refused.
// - sideOf / featureOf turn a picked corner or side into its corners (null when it is not one); measureDims between them.
// - pairGapDims: two polygons standing apart along x or y offer the gap between their facing sides, and tying it moves the
//   other shape whole (its far side keeps the size it has); overlapping ones offer how far their ends are apart.
// - paramTargets lists everything a parameter drives, and each target's `edit` rewrites that one formula - so unlinkParam
//   puts the value in its place for circles, connections, booleans' rounded corners, attachment sides, repeats, paths,
//   constraints and pins alike.

const base = () => withDefaults({ name: 'Demo' })
const rect = (d = base(), box = [-40, -20, 40, 20]) => ops.addRect(d, ...box).defn
const ev = (d) => {
  const r = evaluateDetailed(d)
  return { ...r.result, corner: r.corners }
}
const pick = (shapes, points = [], edge = null) => ({ shapes: new Set(shapes), points: new Set(points), edge, pin: null })
const labels = (d, sel) => selectionDims(d, ev(d), sel).map((x) => [x.label, x.value])
const dimOf = (d, sel, label) => selectionDims(d, ev(d), sel).find((x) => x.label === label)

describe('the sizes of each kind of shape', () => {
  const circles = () => ops.addCircle(ops.addCircle(base(), 0, 0, 10).defn, 60, 0, 10).defn

  it('a connection: the arc radius when it is arcs, the two angles when it is a spline, nothing when straight', () => {
    let d = ops.addBridge(circles(), 's1', 's2', ev(circles())).defn
    expect(labels(d, pick(['s3']))).toEqual([])
    d = ops.setShape(d, 's3', { style: 'arc', radius: '40' })
    expect(labels(d, pick(['s3']))).toEqual([['connection1 arc radius', 40]])
    d = ops.setShape(d, 's3', { style: 'spline', angle: '50', angle_b: '70' })
    expect(labels(d, pick(['s3']))).toEqual([['connection1 angle at the first circle', 50], ['connection1 angle at the second circle', 70]])
    const r = dimOf(d, pick(['s3']), 'connection1 angle at the second circle').apply(d, 'tilt')
    expect(r.defn.shapes[2].angle_b).toBe('tilt')
  })

  it('a repeat: its count and its step', () => {
    let d = ops.addRepeat(rect(), 's1', { count: '4', dx: '100', dy: '5' }).defn
    expect(labels(d, pick(['s2']))).toEqual([['shape1_copies1 number in all', 4], ['shape1_copies1 step x', 100], ['shape1_copies1 step y', 5]])
    d = dimOf(d, pick(['s2']), 'shape1_copies1 step x').apply(d, 'pitch').defn
    d = dimOf(d, pick(['s2']), 'shape1_copies1 step y').apply(d, 'rise').defn
    expect(d.shapes[1]).toMatchObject({ dx: 'pitch', dy: 'rise' })
    expect(dimOf(d, pick(['s2']), 'shape1_copies1 step x').suggest).toBe('shape1_copies1_pitch')
  })

  it("an attachment: each side's turn and move (the first side is the drawing itself)", () => {
    let d = rect(rect(), [60, -10, 80, 10])
    d = ops.addAttach(d, ['s2'], ev(d), 'claw').defn
    d = ops.addSite(d, 's3')
    expect(labels(d, pick(['s3']))).toEqual([['claw north turn', 90], ['claw north move x', 0], ['claw north move y', 0]])
    d = dimOf(d, pick(['s3']), 'claw north move y').apply(d, 'shift').defn
    expect(d.shapes[2].sites[1].dy).toBe('shift')
  })

  it('a path: its width, its sides, and a corner its free coordinates (no rounding at its ends)', () => {
    const d = ops.addPath(base(), [[0, 0], [10, 0], [10, 10]], 4).defn
    expect(labels(d, pick(['s1']))).toEqual([['path1 width', 4], ['Side p1–p2 length', 10], ['Side p2–p3 length', 10]])
    expect(labels(d, pick(['s1'], ['p1'])).map(([l]) => l)).toEqual(['path1 width', 'p1 x', 'p1 y'])
    const moved = dimOf(d, pick(['s1'], ['p1']), 'p1 y').apply(d, 'y0').defn
    expect(moved.shapes[0].points[0].y).toBe('y0')
  })

  it('a boolean has no sizes of its own; nor does a selection of several shapes', () => {
    let d = rect(rect(), [-10, -5, 10, 5])
    expect(selectionDims(d, ev(d), pick(['s1', 's2']))).toEqual([])
    d = ops.addBoolean(d, ['s1'], ['s2'], 'subtract').defn
    expect(selectionDims(d, ev(d), pick(['s3']))).toEqual([])
    expect(selectionDims(d, ev(d), pick(['s9']))).toEqual([])
  })
})

describe('tying a side', () => {
  it('a side a distance already measures changes that distance, with its sign', () => {
    let d = rect()
    d = ops.addConstraint(d, ev(d), { type: 'distance', a: 'p2', b: 'p1', axis: 'x' }).defn // measured right to left: -80
    expect(d.constraints.at(-1).value).toBe('-80')
    const width = dimOf(d, pick(['s1']), 'shape1 width')
    expect(width.text).toBe('-80')
    const r = width.apply(ops.addParam(d, 'w', 80).defn, 'w')
    expect(r.defn.constraints.at(-1)).toMatchObject({ id: 'k5', value: '-w' })
    expect(ev(r.defn).points.p2[0] - ev(r.defn).points.p1[0]).toBe(80)
  })

  it('a slanted side whose two ends are both driven by other constraints cannot be tied, and says why', () => {
    let d = ops.addPolygon(base(), [[0, 0], [30, 40], [0, 40]]).defn
    d = ops.addPolygon(d, [[100, 0], [130, 40], [100, 40]]).defn
    d = ops.addConstraint(d, ev(d), { type: 'coincident', a: 'p4', b: 'p1' }).defn
    d = ops.addConstraint(d, ev(d), { type: 'coincident', a: 'p5', b: 'p2' }).defn
    const side = dimOf(d, pick(['s1'], [], { sid: 's1', index: 0 }), 'Side p1–p2 length')
    expect(side.value).toBe(50)
    expect(side.apply(d, '60')).toEqual({ error: "This side's length cannot be set: p2.x is already driven by another constraint (coincident k2 from p5)" })
  })
})

describe('several shapes: sizes in common', () => {
  it('one shape is not several', () => {
    const d = rect()
    expect(multiSelectionDims(d, ev(d), pick(['s1']))).toEqual([])
  })

  it('the width of several paths and the count of several repeats', () => {
    let d = ops.addPath(base(), [[0, 0], [10, 0]], 4).defn
    d = ops.addPath(d, [[0, 20], [10, 20]], 6).defn
    let groups = multiSelectionDims(d, ev(d), pick(['s1', 's2']))
    expect(groups.map((g) => [g.label, g.mixed])).toEqual([['Width of path1, path2', true]])
    d = groups[0].apply(d, 'tw').defn
    expect(d.shapes.map((s) => s.width)).toEqual(['tw', 'tw'])
    let r = rect()
    r = rect(r, [60, -10, 80, 10])
    r = ops.addRepeat(r, 's1', { count: '3', dx: '200' }).defn
    r = ops.addRepeat(r, 's2', { count: '3', dx: '200' }).defn
    groups = multiSelectionDims(r, ev(r), pick(['s3', 's4']))
    expect(groups.map((g) => [g.label, g.value, g.mixed])).toEqual([['Number of copies of shape1_copies1, shape2_copies1', 3, false]])
  })

  it('a group names the member that refused', () => {
    const member = (label, fail) => ({ label, text: '1', value: 1, apply: (dd) => (fail ? { error: 'no room' } : { defn: dd }) })
    const g = groupDim('k', 'Both', [member('first', false), member('second', true)], 'x')
    expect(g.apply(base(), 'q')).toEqual({ error: 'second: no room' })
    expect(groupDim('k', 'None', [], 'x').value).toBeUndefined()
  })

  it('a gap measured one way and the other way is the same parameter', () => {
    const g = groupDim('k', 'Gaps', [{ text: 'gap' }, { text: '-gap' }], 'gap')
    expect([g.text, g.mixed]).toEqual(['gap', false])
  })
})

describe('picked parts and measurements', () => {
  it('sideOf: which way a side runs; null for a side that does not exist or is not placed', () => {
    let d = ops.addPolygon(base(), [[0, 0], [10, 0], [10, 10], [5, 20]]).defn
    expect(sideOf(d, ev(d), 's1', 0).run).toBe('h')
    expect(sideOf(d, ev(d), 's1', 1).run).toBe('v')
    expect(sideOf(d, ev(d), 's1', 2).run).toBeNull()
    expect(sideOf(d, ev(d), 's1', 3).ids).toEqual(['p4', 'p1']) // a polygon closes
    expect(sideOf(d, ev(d), 's1', 4)).toBeNull()
    expect(sideOf(d, ev(d), 's1', -1)).toBeNull()
    expect(sideOf(d, ev(d), 's9', 0)).toBeNull()
    d = ops.setPointField(d, 'p2', 'x', 'nope')
    expect(sideOf(d, ev(d), 's1', 0)).toBeNull()
    const path = ops.addPath(base(), [[0, 0], [10, 0]], 2).defn
    expect(sideOf(path, ev(path), 's1', 1)).toBeNull() // a path does not close
    const circle = ops.addCircle(base(), 0, 0, 5).defn
    expect(sideOf(circle, ev(circle), 's1', 0)).toBeNull()
  })

  it('featureOf: a corner or a side named for the user; anything else is null', () => {
    const d = rect()
    expect(featureOf(d, ev(d), { kind: 'vertex', pid: 'p3' })).toMatchObject({ kind: 'vertex', ids: ['p3'], label: 'shape1 corner p3' })
    expect(featureOf(d, ev(d), { kind: 'edge', sid: 's1', index: 1 })).toMatchObject({ kind: 'edge', ids: ['p2', 'p3'], run: 'v', label: 'shape1 side p2–p3' })
    expect(featureOf(d, ev(d), { kind: 'edge', sid: 's1', index: 9 })).toBeNull()
    expect(featureOf(d, ev(d), { kind: 'vertex', pid: 'p9' })).toBeNull()
    expect(featureOf(d, ev(d), { kind: 'pin', name: 'a' })).toBeNull()
    expect(featureOf(d, ev(d), null)).toBeNull()
  })

  it('measureDims: nothing between a part and itself, or from something that is not a part; a slanted side is refused', () => {
    let d = rect()
    expect(measureDims(d, ev(d), { kind: 'vertex', pid: 'p1' }, { kind: 'vertex', pid: 'p1' }).reason).toBe('Both ends are the same part.')
    expect(measureDims(d, ev(d), { kind: 'pin', name: 'a' }, { kind: 'vertex', pid: 'p1' }).reason).toMatch(/^To make a distance a parameter, measure from a corner or a side/)
    d = ops.addPolygon(d, [[100, 0], [130, 40], [100, 40]]).defn
    expect(measureDims(d, ev(d), { kind: 'vertex', pid: 'p1' }, { kind: 'edge', sid: 's2', index: 0 }).reason).toBe('Only the distance to a horizontal or vertical side can be a parameter; this side is slanted.')
  })

  it('a corner to a level side: the distance square to it; once tied, measuring again shows the formula', () => {
    let d = rect(rect(), [60, 40, 80, 60])
    const { dims } = measureDims(d, ev(d), { kind: 'vertex', pid: 'p5' }, { kind: 'edge', sid: 's1', index: 2 })
    expect(dims.map((x) => [x.label, x.value])).toEqual([['Distance (y): shape2 corner p5 → shape1 side p3–p4', 20]])
    d = dims[0].apply(d, '25').defn
    expect(ev(d).points.p5[1] - ev(d).points.p3[1]).toBe(25) // the corner moved to 25 above the side
    const again = measureDims(d, ev(d), { kind: 'vertex', pid: 'p5' }, { kind: 'edge', sid: 's1', index: 2 }).dims[0]
    expect(Math.abs(Number(again.text))).toBe(25)
    // the rectangle the corner belongs to moved whole: it keeps its 20 x 20
    const p = ev(d).points
    expect([p.p7[0] - p.p5[0], p.p7[1] - p.p5[1]]).toEqual([20, 20])
  })

  it('a straight distance between two corners is a length, tied from either end', () => {
    let d = { ...rect(rect(), [60, 40, 80, 60]), constraints: [] }
    const straight = measureDims(d, ev(d), { kind: 'vertex', pid: 'p3' }, { kind: 'vertex', pid: 'p5' }).dims[2]
    expect(straight.value).toBeCloseTo(Math.hypot(20, 20))
    d = straight.apply(d, '50').defn
    expect(d.constraints).toEqual([expect.objectContaining({ type: 'length', a: 'p3', b: 'p5', value: '50' })])
    const again = measureDims(d, ev(d), { kind: 'vertex', pid: 'p3' }, { kind: 'vertex', pid: 'p5' }).dims[2]
    expect(again.text).toBe('50')
    expect(again.apply(d, '60').defn.constraints[0].value).toBe('60')
  })
})

describe('the gap between two shapes', () => {
  it('only two polygons have gaps', () => {
    let d = ops.addCircle(rect(), 100, 0, 5).defn
    expect(pairGapDims(d, ev(d), pick(['s1', 's2']))).toEqual([])
    d = rect(d, [200, 0, 210, 10])
    expect(pairGapDims(d, ev(d), pick(['s1', 's2', 's3']))).toEqual([])
  })

  it('shapes apart left and right: the gap between the facing sides moves the other shape whole', () => {
    let d = rect(base(), [100, -5, 110, 5]) // the small one, on the right
    d = rect(d, [-40, -20, 40, 20]) // the big one, on the left
    const dims = pairGapDims(d, ev(d), pick(['s1', 's2']))
    expect(dims.map((x) => [x.label, x.value])).toEqual([
      ['Gap between them (x)', 60],
      ['Offset of the bottom sides', 15],
      ['Offset of the top sides', 15],
    ])
    d = dims[0].apply(d, '30').defn
    const p = ev(d).points
    expect(p.p6[0]).toBe(70) // the big shape's right side follows the gap
    expect(p.p6[0] - p.p5[0]).toBe(80) // and keeps its width
  })

  it('shapes apart up and down: the gap between them along y', () => {
    let d = rect(base(), [-5, 100, 5, 110])
    d = rect(d, [-40, -20, 40, 20])
    const dims = pairGapDims(d, ev(d), pick(['s1', 's2']))
    expect(dims.find((x) => x.label === 'Gap between them (y)').value).toBe(80)
  })
})

describe('what a parameter drives, and letting go of it', () => {
  const unlinkAll = (d, name, value) => paramTargets(d, name).reduce((dd, t) => unlinkParam(dd, name, t, value), d)

  it('circles and connections', () => {
    let d = ops.addParam(base(), 'r', 10).defn
    d = ops.addCircle(d, 0, 0, 10).defn
    d = ops.addCircle(d, 60, 0, 10).defn
    d = ops.setShape(d, 's1', { r: 'r', cx: '-r', cy: 'r/2' })
    d = ops.addBridge(d, 's1', 's2', ev(d)).defn
    d = ops.setShape(d, 's3', { radius: '3*r', angle: 'r', angle_b: 'r', tension: 'r/10' })
    expect(paramTargets(d, 'r').map((t) => t.label)).toEqual([
      'circle1 radius', 'circle1 center x', 'circle1 center y',
      'connection1 arc radius', 'connection1 angle at the first circle', 'connection1 angle at the second circle', 'connection1 tension',
    ])
    const out = unlinkAll(d, 'r', 10)
    expect(out.shapes[0]).toMatchObject({ r: '10', cx: '-10', cy: '10/2' })
    expect(out.shapes[2]).toMatchObject({ radius: '3*10', angle: '10', angle_b: '10', tension: '10/10' })
  })

  it("a boolean's rounded corner, an attachment side, a repeat and a path", () => {
    let d = ops.addParam(rect(rect(), [-10, -5, 10, 5]), 'k', 4).defn
    d = ops.addBoolean(d, ['s1'], ['s2'], 'subtract').defn
    d = ops.roundBooleanCorners(d, ['p5'], 'k').defn
    d = ops.addRepeat(d, 's3', { count: 'k', dx: '200', dy: 'k' }).defn
    d = ops.addPath(d, [[0, 100], [10, 100]], 4).defn
    d = ops.setShape(d, 's5', { width: 'k' })
    d = rect(d, [300, 0, 320, 10])
    d = ops.addAttach(d, ['s6'], ev(d), 'claw').defn
    d = ops.addSite(d, 's7')
    d = ops.setSite(d, 's7', 1, { dx: 'k', angle: 'k*10' }).defn
    expect(paramTargets(d, 'k').map((t) => t.label)).toEqual([
      'cut1 rounded at p5',
      'cut1_copies1 number of copies', 'cut1_copies1 step y',
      'path1 width',
      'claw north turn', 'claw north dx',
    ])
    const out = unlinkAll(d, 'k', 4)
    expect(out.shapes.find((s) => s.id === 's3').rounds).toEqual([{ at: 'p5', r: '4' }])
    expect(out.shapes.find((s) => s.id === 's4')).toMatchObject({ count: '4', dy: '4' })
    expect(out.shapes.find((s) => s.id === 's5').width).toBe('4')
    expect(out.shapes.find((s) => s.id === 's7').sites[1]).toMatchObject({ angle: '4*10', dx: '4' })
  })

  it('constraints (a side, or two corners apart) and pins', () => {
    let d = ops.addParam(rect(), 'L', 80).defn
    d = { ...d, constraints: [] }
    d = ops.addConstraint(d, ev(d), { type: 'distance', a: 'p2', b: 'p1', axis: 'x', value: '-L' }).defn // the bottom side, backwards
    d = ops.addConstraint(d, ev(d), { type: 'length', a: 'p4', b: 'p2', value: 'L' }).defn // across the rectangle
    d = ops.addPin(d, { name: 'a', x: 'L', y: 0, angle: 0, width: 'L/8' }).defn
    const targets = paramTargets(d, 'L')
    expect(targets.map((t) => t.label)).toEqual(['shape1 p2–p1 width', 'shape1 p4–p2 length', 'pin a x', 'pin a width'])
    expect(targets[0].selection.edge).toEqual({ sid: 's1', index: 0 }) // a side of the shape, found from either end
    expect(targets[0].constraint).toBe('k1')
    expect([...targets[1].selection.points]).toEqual(['p4', 'p2']) // not neighbors: the two corners
    expect(targets[1].constraint).toBeNull()
    expect(targets[2].selection.pin).toBe('a')
    const out = unlinkAll(d, 'L', 80)
    expect(out.constraints.map((c) => c.value)).toEqual(['-80', '80'])
    expect(out.pins[0]).toMatchObject({ x: '80', width: '80/8' })
  })

  it('a negative value goes in brackets so the formula keeps its meaning', () => {
    let d = ops.addParam(rect(), 'off', -5).defn
    d = ops.setPointField(d, 'p1', 'x', '-40 - off')
    const out = unlinkAll(d, 'off', -5)
    expect(out.shapes[0].points[0].x).toBe('-40 - (-5)')
    expect(ev(out).points.p1[0]).toBe(-35)
  })
})
