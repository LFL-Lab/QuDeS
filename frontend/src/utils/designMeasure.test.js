import { describe, expect, it } from 'vitest'
import { axisDelta, axisOf, buildTargets, dimensionAxis, conflictingDimension, dimensionValue, filletCorners, roundedCorners, moveDelta, moveOptions, ownerAt, parseLength, snapPoint, underbumpOptions } from './designMeasure.js'

const sq = (x) => [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]]
const design = {
  shapes: [
    { component: 'A', helper: false, polygons: [sq(0)] },
    { component: 'B', helper: false, polygons: [sq(3)] },
    { component: 'A', helper: true, polygons: [sq(10)] },
  ],
}
const instances = { A: { ports: [{ x: 1, y: 0.5 }] }, B: { ports: [] } }
const targets = buildTargets(design, instances, [-3, -2, 3, 2])

describe('snapPoint', () => {
  it('snaps like the Simulate ruler: corner, then edge midpoint, then edge', () => {
    expect(snapPoint([0.01, 0.01], targets, { radius: 0.05 })).toMatchObject({ x: 0, y: 0, snapped: 'corner' })
    expect(snapPoint([0.5, 0.01], targets, { radius: 0.05 })).toMatchObject({ x: 0.5, y: 0, snapped: 'midpoint' })
    expect(snapPoint([0.2, 0.01], targets, { radius: 0.05 })).toMatchObject({ x: 0.2, y: 0, snapped: 'edge' })
    expect(snapPoint([2, 1.5], targets, { radius: 0.05 })).toMatchObject({ x: 2, y: 1.5, snapped: null })
  })

  it('pins and the chip corners are snap points; helper shapes are not', () => {
    expect(snapPoint([1, 0.5], targets, { radius: 0.05 }).snapped).toBe('corner') // the pin
    expect(snapPoint([3, 2], targets, { radius: 0.05 })).toMatchObject({ x: 3, y: 2, snapped: 'corner' })
    expect(snapPoint([10, 0], targets, { radius: 0.05 }).snapped).toBeNull()
  })

  it('Shift keeps the point on the horizontal or vertical line through the start', () => {
    expect(snapPoint([3, 0.4], targets, { radius: 0.05, start: { x: 0, y: 0 }, ortho: true })).toMatchObject({ x: 3, y: 0 })
  })
})

describe('ownerAt', () => {
  it('names the component whose outline or pin is nearest', () => {
    expect(ownerAt(targets, { x: 0, y: 0 }, 0.1)).toBe('A')
    expect(ownerAt(targets, { x: 4, y: 0.5 }, 0.1)).toBe('B')
    expect(ownerAt(targets, { x: 1, y: 0.5 }, 0.1)).toBe('A')
  })

  it('names the component a point lies inside, and none for empty space or the chip', () => {
    expect(ownerAt(targets, { x: 3.5, y: 0.5 }, 0.01)).toBe('B')
    expect(ownerAt(targets, { x: 2, y: 1.5 }, 0.1)).toBeNull()
    expect(ownerAt(targets, { x: 3, y: 2 }, 0.1)).toBeNull()
  })

  it('a point on another chip\'s edge (X-ray) belongs to no component, though it lies in one\'s pocket here', () => {
    const pocket = [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]] // a component's gap round its pad
    const otherGround = [[[4, -5], [20, -5], [20, 20], [4, 20], [4, -5]]] // the other chip's ground, its edge at x = 4
    const t = buildTargets({ shapes: [{ component: 'FCS1', subtract: true, polygons: [pocket] }] }, {}, null, [], [{ metal: [], ground: [[otherGround]], outline: [] }])
    expect(ownerAt(t, { x: 4, y: 5 }, 0.1)).toBeNull() // on the other chip's edge: measured to it, moving nothing there
    expect(ownerAt(t, { x: 2, y: 5 }, 0.1)).toBe('FCS1') // elsewhere in the pocket it is still the component's
  })

  it('a point on an edge of another chip\'s component (its metal or its gap, seen in X-ray) is on that component', () => {
    const pocket = [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]]
    const xmonGap = [[[4, -5], [20, -5], [20, 20], [4, 20], [4, -5]]] // the other chip's qubit's gap, its edge at x = 4
    const others = [{ chip: 'chip2', metal: [], ground: [], outline: [], parts: [{ component: 'TCCS1', polygons: [xmonGap] }] }]
    const t = buildTargets({ shapes: [{ component: 'FCS1', subtract: true, polygons: [pocket] }] }, {}, null, [], others)
    expect(ownerAt(t, { x: 4, y: 5 }, 0.1)).toBe('TCCS1')
  })

  it('on the edge of a junction cut-out, the hole it left in a qubit belongs to the junction', () => {
    const slot = [[[1, 1], [2, 1], [2, 3], [1, 3], [1, 1]]]
    const arm = [[[0, 0], [5, 0], [5, 4], [0, 4], [0, 0]], [[1, 1], [1, 3], [2, 3], [2, 1], [1, 1]]] // the slot cut out of it
    const t = buildTargets({ shapes: [
      { component: 'Q1', polygons: [arm] },
      { component: 'JC1', subtract: true, cuts_metal: true, polygons: [slot] },
    ] }, {}, null)
    expect(ownerAt(t, { x: 2, y: 2 }, 0.1)).toBe('JC1')
    expect(ownerAt(t, { x: 5, y: 2 }, 0.1)).toBe('Q1') // the qubit's own edge
  })
})

describe('moveDelta', () => {
  it('moves the second end along the ruler to the new length', () => {
    expect(moveDelta([1, 0], [3, 0], 'b', 1.5)).toEqual([-0.5, 0])
    expect(moveDelta([1, 0], [3, 0], 'b', 2.5)).toEqual([0.5, 0])
  })

  it('moves the first end the other way for the same result', () => {
    expect(moveDelta([1, 0], [3, 0], 'a', 1.5)).toEqual([0.5, 0])
    expect(moveDelta([1, 0], [3, 0], 'a', 2.5)).toEqual([-0.5, 0])
  })

  it('follows a slanted ruler, and a zero-length one has a direction too', () => {
    const [dx, dy] = moveDelta([0, 0], [3, 4], 'b', 10)
    expect([dx, dy]).toEqual([3, 4])
    expect(moveDelta([1, 1], [1, 1], 'b', 2)).toEqual([2, 0])
  })
})

describe('moveOptions', () => {
  const ruler = (a, b) => ({ a: { owner: a }, b: { owner: b } })
  const ctx = { ids: new Set(['A', 'B']), locked: new Set(), placed: new Set() }

  it('offers both components when nothing is in the way', () => {
    expect(moveOptions(ruler('A', 'B'), ctx)).toEqual([
      { side: 'a', id: 'A', reason: null },
      { side: 'b', id: 'B', reason: null },
    ])
  })

  it('says why a component cannot move', () => {
    expect(moveOptions(ruler('A', 'B'), { ...ctx, locked: new Set(['B']) })[1].reason).toBe('locked')
    expect(moveOptions(ruler('A', 'B'), { ...ctx, placed: new Set(['A']) })[0].reason).toBe('positioned by its connection')
    expect(moveOptions(ruler('A', null), ctx)[1].reason).toBe('not on a component')
    expect(moveOptions(ruler('A', 'route_1'), ctx)[1].reason).toBe('not a placed component')
    expect(moveOptions(ruler('A', 'A'), ctx).every((o) => o.reason)).toBe(true)
  })
})

describe('parseLength', () => {
  it('reads micrometers by default and understands units', () => {
    expect(parseLength('1500')).toBeCloseTo(1.5)
    expect(parseLength(' 12.5 um ')).toBeCloseTo(0.0125)
    expect(parseLength('2.5 mm')).toBe(2.5)
    expect(parseLength('80µm')).toBeCloseTo(0.08)
  })

  it('refuses text and negative lengths', () => {
    expect(parseLength('')).toBeNull()
    expect(parseLength('abc')).toBeNull()
    expect(parseLength('-5')).toBeNull()
  })
})

describe('dimensions that stay', () => {
  it('knows horizontal, vertical and slanted rulers', () => {
    expect(axisOf([2, 0])).toBe('x')
    expect(axisOf([0, -2])).toBe('y')
    expect(axisOf([2, 1])).toBeNull()
  })

  it('an axis dimension is the x or y distance, a slanted one the length', () => {
    expect(dimensionValue([3, -4], 'x')).toBe(3)
    expect(dimensionValue([3, -4], 'y')).toBe(4)
    expect(dimensionValue([3, -4], null)).toBe(5)
  })

  const dim = (axis, a = [1, 0], b = [3, 0]) => ({ a, b, ownerA: 'A', ownerB: 'B', axis })

  it('a move along an x dimension would change it; one at right angles would not', () => {
    expect(conflictingDimension([dim('x')], 'B', [-0.5, 0])).toMatchObject({ value: 2 })
    expect(conflictingDimension([dim('x')], 'B', [0, 0.5])).toBeNull()
    expect(conflictingDimension([dim('x')], 'A', [0.5, 0])).not.toBeNull()
    expect(conflictingDimension([dim('x')], 'A', [0, -3])).toBeNull()
  })

  it('a slanted dimension fixes the length: any move that changes it conflicts, one that keeps it does not', () => {
    const d = dim(null, [0, 0], [3, 4])
    expect(conflictingDimension([d], 'B', [1, 0])).not.toBeNull()
    expect(conflictingDimension([d], 'B', [0, 0])).toBeNull()
  })

  it('only dimensions on the moved component count, and one inside it never does', () => {
    expect(conflictingDimension([dim('x')], 'C', [5, 5])).toBeNull()
    expect(conflictingDimension([{ ...dim('x'), ownerB: 'A' }], 'A', [5, 0])).toBeNull()
  })
})

describe('axisDelta (setting only the x or the y part of a distance)', () => {
  it('moves only along the axis, so that part becomes the length and the other stays', () => {
    // a = (0, 0), b = (2, -1): x distance 2, y distance 1 (b is below a)
    expect(axisDelta([0, 0], [2, -1], 'b', 1.5, 'x')).toEqual([-0.5, 0])
    expect(axisDelta([0, 0], [2, -1], 'a', 1.5, 'x')).toEqual([0.5, 0]) // moving a instead: the other way round
    expect(axisDelta([0, 0], [2, -1], 'b', 2, 'y')).toEqual([0, -1]) // b is below a: further down
    expect(axisDelta([0, 0], [2, -1], 'a', 2, 'y')).toEqual([0, 1])
  })

  it('keeps the direction of the distance, also to the left and below', () => {
    expect(axisDelta([5, 5], [3, 2], 'b', 4, 'x')).toEqual([-2, 0]) // b is left of a: 2 away, now 4 away
    expect(axisDelta([5, 5], [3, 2], 'b', 1, 'y')).toEqual([0, 2]) // 3 below, now 1 below
  })

  it('flip puts the second point on the other side of the first', () => {
    // b is 1 below a; 0.01 above is a change of 1.01
    expect(axisDelta([0, 0], [2, -1], 'b', 0.01, 'y', true)).toEqual([0, 1.01])
    expect(axisDelta([0, 0], [2, -1], 'a', 0.01, 'y', true)).toEqual([0, -1.01])
    expect(axisDelta([5, 5], [3, 2], 'b', 4, 'x', true)).toEqual([6, 0]) // left by 2 -> right by 4
  })

  it('a distance of nothing grows to the right and upwards', () => {
    expect(axisDelta([1, 1], [1, 3], 'b', 2, 'x')).toEqual([2, 0])
  })
})

describe('underbumpOptions: Smart / Cross measure across an underbump', () => {
  const pads = { middle: 0.03, outer: 0.03 } // padsOf: the UBM square only, `outer` the same square
  // B1 alone at (0, 0); B2 and B3 merged in G1 (their UBM rectangle 0.985 .. 1.115 x -0.015 .. 0.015)
  const bumps = [
    { id: 'B1', x: 0, y: 0, size: 0.015, shape: 'round', pads },
    { id: 'B2', x: 1, y: 0, size: 0.015, shape: 'round', pads },
    { id: 'B3', x: 1.1, y: 0, size: 0.015, shape: 'round', pads },
  ]
  const underbumps = [
    { owner: 'G1', members: ['B2', 'B3'], middle: [0.985, -0.015, 1.115, 0.015], outer: [0.985, -0.015, 1.115, 0.015] },
    { owner: 'B1', members: ['B1'], middle: [-0.015, -0.015, 0.015, 0.015], outer: [-0.015, -0.015, 0.015, 0.015] },
  ]
  const ctx = { underbumps, bumps }
  const opts = (a, b, length, axis = null) => underbumpOptions(a, b, length, axis, ctx)

  it('across a bump\'s square, edge to edge or along a side, the length is that square\'s size for every bump', () => {
    const all = opts([-0.015, 0.005], [0.015, 0.005], 0.05)
    expect(all).toHaveLength(1) // the UBM square only: no outer square
    const [o] = all
    expect(o).toMatchObject({ id: 'B1', pad: { kind: 'pads', key: 'middle', value: 0.05 }, reason: null, hint: '30 → 50 µm' })
    expect(o.label).toBe('UBM square of every bump')
    expect(opts([-0.015, -0.015], [-0.015, 0.015], 0.025)[0].pad).toEqual({ kind: 'pads', key: 'middle', value: 0.025 }) // a side
    expect(opts([-0.015, -0.015], [0.015, 0.01], 0.05, 'x')[0].pad.key).toBe('middle') // Cross measure: the x part
    expect(opts([-0.015, 0], [0.015, 0], 0)[0].reason).toMatch(/larger than nothing/)
    expect(opts([-0.015, 0], [0.015, 0], null)[0]).toMatchObject({ pad: { value: null }, hint: null }) // nothing typed yet
  })

  it('across a merged rectangle the length sets the group\'s margin that way, both sides alike, never below its squares', () => {
    const [w] = opts([0.985, 0.01], [1.115, 0.01], 0.15)
    expect(w).toMatchObject({ id: 'G1', pad: { kind: 'margin', group: 'G1', key: 'margin_x', value: 0.01 }, reason: null })
    expect(w.label).toBe('G1: merged UBM rectangle, width (its x margin)')
    const [h] = opts([1.05, -0.015], [1.05, 0.015], 0.05)
    expect(h.pad).toEqual({ kind: 'margin', group: 'G1', key: 'margin_y', value: 0.01 }) // 30 -> 50 µm
    const small = opts([0.985, 0], [1.115, 0], 0.1)[0]
    expect(small.reason).toMatch(/smaller than the squares of its bumps \(at least 130 µm\)/)
    // a rectangle with a margin already: measured as it is, set from its squares
    const r = [0.975, -0.015, 1.125, 0.015]
    const grownCtx = { bumps, underbumps: [{ ...underbumps[0], middle: r, outer: r }] }
    const [again] = underbumpOptions([0.975, 0], [1.125, 0], 0.13, null, grownCtx)
    expect(again.pad.value).toBe(0)
    expect(again.hint).toBe('margin 10 → 0 µm each side')
  })

  it('the bump itself is fixed: refused, with why', () => {
    const [o] = opts([-0.0075, 0], [0.0075, 0], 0.02)
    expect(o).toMatchObject({ id: 'B1' })
    expect(o.pad).toBeUndefined()
    expect(o.reason).toMatch(/fixed 15 µm circle/)
  })

  it('offers nothing for a ruler that is not across an underbump', () => {
    expect(opts([-0.015, 0], [0.5, 0], 0.1)).toEqual([]) // from a square to nowhere
    expect(opts([-0.015, -0.015], [0.015, 0.015], 0.1)).toEqual([]) // the diagonal: neither x nor y
    expect(opts([-0.015, 0], [0.985, 0], 0.1)).toEqual([]) // from one square to another bump's rectangle
  })
})

describe('buildTargets: the other chips of a stack', () => {
  it('their metal corners and outline are snapped to, but belong to no part of this chip', () => {
    // as the X-ray data has them: metal and ground are lists of shapes, a shape a list of polygons, a polygon a list of rings
    const others = [{
      outline: [[-2, -2], [2, -2], [2, 2], [-2, 2]],
      metal: [[[[[0.5, 0.5], [0.7, 0.5], [0.7, 0.6], [0.5, 0.6]]]]],
      ground: [[[[[-1.5, -1.5], [1.5, -1.5], [1.5, 1.5], [-1.5, 1.5]], [[0.4, 0.4], [0.8, 0.4], [0.8, 0.7], [0.4, 0.7]]]]], // a gap
    }]
    const t = buildTargets({ shapes: [] }, {}, null, [], others)
    const pairs = (v) => v.flatMap((n, i) => (i % 2 ? [] : [[n, v[i + 1]]])) // x, y, x, y, ...
    const has = (x, y) => pairs(t.vertices).some(([vx, vy]) => Math.abs(vx - x) < 1e-9 && Math.abs(vy - y) < 1e-9)
    expect(has(0.7, 0.6)).toBe(true) // a corner of the other chip's metal
    expect(has(2, -2)).toBe(true) // a corner of its outline
    expect(has(1.5, 1.5)).toBe(true) // a corner of its ground plane
    expect(has(0.8, 0.7)).toBe(true) // a corner of a gap in it
    expect(t.shapes).toEqual([]) // nothing of it to move
    expect(buildTargets({ shapes: [] }, {}, null, []).vertices).toEqual([])
  })
})

describe('hardstops as snap targets', () => {
  it('their edges and corners snap, and a point on one belongs to it', () => {
    const t = buildTargets({ shapes: [] }, {}, null, [], [], [{ id: 'H1', lx: 0.5, ly: 0.3, size: 0.1, shape: 'square' }])
    const corner = snapPoint([0.551, 0.351], t, { radius: 0.01 })
    expect([corner.x, corner.y]).toEqual([expect.closeTo(0.55, 9), expect.closeTo(0.35, 9)])
    const edge = snapPoint([0.553, 0.3], t, { radius: 0.01 })
    expect(edge.x).toBeCloseTo(0.55, 9)
    expect(ownerAt(t, { x: 0.55, y: 0.3 }, 0.001)).toBe('H1')
  })
})

describe('the corners of rounded corners', () => {
  // a rectangle 0..10 x 0..4 with its corners rounded (radius 1, 8 pieces a quarter turn), as a build gives it
  const rounded = (r = 1, w = 10, h = 4, sides = [true, true, true, true]) => {
    const out = []
    const corner = (cx, cy, a0, on, sharp) => {
      if (!on) return out.push(sharp)
      for (let k = 0; k <= 8; k += 1) {
        const a = a0 + (k * Math.PI) / 16
        out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
      }
    }
    corner(w - r, r, -Math.PI / 2, sides[0], [w, 0])
    corner(w - r, h - r, 0, sides[1], [w, h])
    corner(r, h - r, Math.PI / 2, sides[2], [0, h])
    corner(r, r, Math.PI, sides[3], [0, 0])
    return out
  }
  const near = (pts, want) => want.every(([x, y]) => pts.some(([a, b]) => Math.abs(a - x) < 1e-9 && Math.abs(b - y) < 1e-9))

  it('finds the sharp corner each rounded one rounds off - all four, or only the rounded ones', () => {
    const all = filletCorners(rounded())
    expect(all).toHaveLength(4)
    expect(near(all, [[10, 0], [10, 4], [0, 4], [0, 0]])).toBe(true)
    const two = filletCorners(rounded(1, 10, 4, [true, false, true, false]))
    expect(two).toHaveLength(2)
    expect(near(two, [[10, 0], [0, 4]])).toBe(true)
  })

  it('finds none on a circle or a plain polygon', () => {
    const circle = Array.from({ length: 64 }, (_, k) => [Math.cos((k * Math.PI) / 32), Math.sin((k * Math.PI) / 32)])
    expect(filletCorners(circle)).toEqual([])
    expect(filletCorners([[0, 0], [10, 0], [10, 4], [0, 4]])).toEqual([])
  })

  it('snaps to it, and a point there belongs to the shape', () => {
    const t = buildTargets({ shapes: [{ component: 'Q1', polygons: [[rounded()]] }] }, {}, null)
    const c = snapPoint([10.05, 4.04], t, { radius: 0.2 })
    expect([c.x, c.y]).toEqual([expect.closeTo(10, 9), expect.closeTo(4, 9)])
    expect(ownerAt(t, { x: 10, y: 4 }, 0.01)).toBe('Q1')
  })
})

describe('the rounded corners shown while measuring', () => {
  it('say where the arc starts and ends, so the straight edges can be drawn on to the corner', () => {
    const arc = Array.from({ length: 9 }, (_, k) => [9 + Math.cos(-Math.PI / 2 + (k * Math.PI) / 16), 1 + Math.sin(-Math.PI / 2 + (k * Math.PI) / 16)])
    const ring = [[0, 0], ...arc, [10, 4], [0, 4]]
    const [c] = roundedCorners(ring)
    expect(c.at).toEqual([expect.closeTo(10, 9), expect.closeTo(0, 9)])
    expect(c.ends.map((p) => p.map((v) => Math.round(v * 1e9) / 1e9))).toEqual([[9, 0], [10, 1]])
  })
})

describe('the direction a length that was set keeps', () => {
  it('is the direction of the ruler: x along x, y along y, none for a slanted one', () => {
    expect(dimensionAxis([2, 0], [3, 0])).toBe('x')
    expect(dimensionAxis([0, -1], [0, -2])).toBe('y')
    expect(dimensionAxis([1, 1], [2, 2])).toBeNull()
  })

  it('a length set to 0 keeps the direction it was measured along: a vertical gap closed is a y distance of 0', () => {
    expect(axisOf([0, 0])).toBeNull() // nothing left to tell the direction by
    expect(dimensionAxis([0, 0], [0, 0.0073])).toBe('y')
    expect(dimensionAxis([0, 0], [0.012, 0])).toBe('x')
    expect(dimensionAxis([0, 0], [1, 1])).toBeNull() // a slanted one stays the straight length
  })
})
