import { describe, expect, it } from 'vitest'
import { describeSelection, duplicateGroup, inBox, movingSet, moveGroup, pivotOf, rotateGroup, sizeOf, toggled, united } from './groupEdit.js'
import { componentBoxes } from './layoutGeometry.js'

const inst = (id, x, y, extra = {}) => ({ id, component: 'c', params: {}, x, y, rotation: 0, mirror: false, ...extra })
const doc = () => ({
  tool: 'metal',
  name: 'd',
  chip: { size_x: 5, size_y: 3 },
  instances: [inst('A', 0, 0), inst('B', 2, 0), inst('C', 4, 0), inst('D', 6, 0, { locked: true }), inst('E', 8, 0)],
  connections: [
    { id: 'r1', kind: 'route', a: { instance: 'A', port: 'p' }, b: { instance: 'B', port: 'p' }, params: { anchors: [[1, 1], [1.5, 1, 1, 40, 45]] } },
    { id: 'r2', kind: 'route', a: { instance: 'B', port: 'q' }, b: { instance: 'C', port: 'p' }, params: { anchors: [[3, 1]] } },
    { id: 's1', kind: 'snap', a: { instance: 'C', port: 'q' }, b: { instance: 'E', port: 'p' }, params: {} },
  ],
})

describe('what moves with a selection', () => {
  it('a free component moves, a locked one stays, and what a snap places follows its parent', () => {
    const m = movingSet(doc(), { inst: ['A', 'C', 'D'], route: [] })
    expect(m.roots).toEqual(['A', 'C'])
    expect([...m.insts].sort()).toEqual(['A', 'C', 'E']) // E is placed by C
    expect(m.skipped).toEqual(['D'])
  })

  it('a component placed by a snap cannot be moved without its parent', () => {
    const m = movingSet(doc(), { inst: ['E'], route: [] })
    expect(m.roots).toEqual([])
    expect(m.skipped).toEqual(['E'])
  })

  it('a route moves with its ends, or on its own when it is selected', () => {
    expect(movingSet(doc(), { inst: ['A', 'B'], route: [] }).routes).toEqual(['r1']) // both ends move
    expect(movingSet(doc(), { inst: ['A'], route: [] }).routes).toEqual([]) // one end only: the route is drawn again
    const own = movingSet(doc(), { inst: ['A'], route: ['r2'] })
    expect(own.routes).toEqual(['r2'])
    expect(own.drawn).toEqual([]) // its ends stay: only its waypoints go
  })
})

describe('moving the selection', () => {
  it('moves the components and the waypoints of the routes between them, keeping the rest of each waypoint', () => {
    const d = doc()
    const out = moveGroup(d, movingSet(d, { inst: ['A', 'B'], route: [] }), 0.5, -0.25)
    expect(out.instances.find((i) => i.id === 'A')).toMatchObject({ x: 0.5, y: -0.25 })
    expect(out.instances.find((i) => i.id === 'B')).toMatchObject({ x: 2.5, y: -0.25 })
    expect(out.instances.find((i) => i.id === 'C')).toMatchObject({ x: 4, y: 0 }) // not selected
    expect(out.connections.find((c) => c.id === 'r1').params.anchors).toEqual([[1.5, 0.75], [2, 0.75, 1, 40, 45]])
    expect(out.connections.find((c) => c.id === 'r2').params.anchors).toEqual([[3, 1]]) // one end is not selected
  })

  it('rounds to the design GDS unit: 1 nm by default, the finer step when the design has one', () => {
    const d = doc()
    const m = movingSet(d, { inst: ['A'], route: [] })
    const shift = 0.0000004 // mm: 0.4 nm
    expect(moveGroup(d, m, shift, 0).instances[0].x).toBe(0)
    expect(moveGroup(d, m, 0.0000006, 0).instances[0].x).toBe(0.000001)
    const fine = { ...d, gds_grid_um: [0.0005] }
    expect(moveGroup(fine, movingSet(fine, { inst: ['A'], route: [] }), shift, 0).instances[0].x).toBe(0.0000005)
  })

  it('does not touch what is locked', () => {
    const d = doc()
    const out = moveGroup(d, movingSet(d, { inst: ['D', 'A'], route: [] }), 1, 1)
    expect(out.instances.find((i) => i.id === 'D')).toMatchObject({ x: 6, y: 0 })
    expect(out.instances.find((i) => i.id === 'A')).toMatchObject({ x: 1, y: 1 })
  })
})

describe('turning the selection', () => {
  it('turns positions about the pivot and adds to each rotation', () => {
    const d = doc()
    const m = movingSet(d, { inst: ['A', 'B'], route: [] })
    const out = rotateGroup(d, m, 90, [1, 0]) // the middle of A and B
    const a = out.instances.find((i) => i.id === 'A')
    const b = out.instances.find((i) => i.id === 'B')
    expect([a.x, a.y, a.rotation]).toEqual([1, -1, 90])
    expect([b.x, b.y, b.rotation]).toEqual([1, 1, 90])
  })

  it('turns the waypoints of the routes between them and the direction each is passed in', () => {
    const d = doc()
    const out = rotateGroup(d, movingSet(d, { inst: ['A', 'B'], route: [] }), 90, [1, 0])
    expect(out.connections.find((c) => c.id === 'r1').params.anchors).toEqual([[0, 0], [0, 0.5, 1, 40, 135]])
  })

  it('keeps rotations in 0 to 360, and a full turn is no change', () => {
    const d = doc()
    const m = movingSet(d, { inst: ['A'], route: [] })
    expect(rotateGroup(d, m, -90, [0, 0]).instances[0].rotation).toBe(270)
    const four = [1, 2, 3, 4].reduce((acc) => rotateGroup(acc, movingSet(acc, { inst: ['A', 'B'], route: [] }), 90, [1, 0]), d)
    expect(four.instances.find((i) => i.id === 'B')).toMatchObject({ x: 2, y: 0, rotation: 0 })
  })

  it('turns about the middle of what moves, as built', () => {
    const d = doc()
    const m = movingSet(d, { inst: ['A', 'C'], route: [] }) // E follows C
    expect(pivotOf(d, m)).toEqual([(0 + 4 + 8) / 3, 0])
    expect(pivotOf(d, m, { A: { x: 3, y: 3 }, C: { x: 3, y: 3 }, E: { x: 3, y: 3 } })).toEqual([3, 3])
  })
})

describe('building a selection', () => {
  it('Ctrl-click adds a part and takes one out', () => {
    let sel = { inst: ['A'], route: [] }
    sel = toggled(sel, 'inst', 'B')
    sel = toggled(sel, 'route', 'r1')
    expect(sel).toEqual({ inst: ['A', 'B'], route: ['r1'] })
    expect(toggled(sel, 'inst', 'A')).toEqual({ inst: ['B'], route: ['r1'] })
    expect(sizeOf(sel)).toBe(3)
  })

  it('a box adds to the selection', () => {
    expect(united({ inst: ['A'], route: [] }, { inst: ['A', 'B'], route: ['r1'] })).toEqual({ inst: ['A', 'B'], route: ['r1'] })
  })

  it('says what is selected', () => {
    expect(describeSelection({ inst: ['A', 'B', 'C'], route: ['r1', 'r2'] })).toBe('3 components and 2 routes')
    expect(describeSelection({ inst: ['A'], route: [] })).toBe('1 component')
    expect(describeSelection({ inst: [], route: [] })).toBe('nothing')
  })

  it('a box meets every part it touches, from either corner', () => {
    const shapes = [
      { component: 'A', polygons: [[[[0, 0], [1, 0], [1, 1], [0, 1]]]] },
      { component: 'B', polygons: [[[[3, 3], [4, 3], [4, 4], [3, 4]]]] },
      { component: 'B', helper: true, polygons: [[[[10, 10], [11, 10], [11, 11]]]] },
      { component: 'c1_route', polygons: [[[[0.5, 0.5], [3.5, 0.5], [3.5, 3.5]]]] },
    ]
    const boxes = componentBoxes(shapes)
    expect(boxes.get('B')).toEqual([3, 3, 4, 4]) // the helper is not part of it
    expect(inBox(boxes, [0.9, 0.9, -1, -1]).sort()).toEqual(['A', 'c1_route'])
    expect(inBox(boxes, [2.5, 2.5, 5, 5]).sort()).toEqual(['B', 'c1_route'])
    expect(inBox(boxes, [20, 20, 21, 21])).toEqual([])
  })
})

describe('duplicating a selection', () => {
  const full = () => {
    const d = doc()
    d.terminations = [{ id: 't1', instance: 'A', hint: [0.1, 0], method: 'extend' }]
    return d
  }

  it('copies the components with new ids, a little to the side, unlocked, with their parameters', () => {
    const d = full()
    d.instances[0] = { ...d.instances[0], params: { pad: '1um' }, locked: true }
    const r = duplicateGroup(d, { inst: ['A', 'B'], route: [] })
    expect(r.sel.inst).toEqual(['C1', 'C2']) // the library component 'c' -> C
    const a = r.doc.instances.find((i) => i.id === 'C1')
    expect(a).toMatchObject({ component: 'c', x: 0.3, y: -0.3, params: { pad: '1um' } })
    expect(a.locked).toBeUndefined()
    expect(r.doc.instances.find((i) => i.id === 'C2')).toMatchObject({ x: 2.3, y: -0.3 })
    expect(r.doc.instances.find((i) => i.id === 'A')).toMatchObject({ x: 0, y: 0, locked: true }) // the originals are untouched
    expect(r.doc.instances.find((i) => i.id === 'A').params).toEqual({ pad: '1um' })
    expect(r.doc.instances.find((i) => i.id === 'C1').params).not.toBe(r.doc.instances.find((i) => i.id === 'A').params)
  })

  it('copies the route between two copied components, with its waypoints moved along, and not a route to one that is not copied', () => {
    const d = full()
    const r = duplicateGroup(d, { inst: ['A', 'B'], route: ['r1'] })
    const copy = r.doc.connections.find((c) => c.id === r.sel.route[0])
    expect(r.sel.route).toHaveLength(1)
    expect(copy).toMatchObject({ kind: 'route', a: { instance: r.sel.inst[0], port: 'p' }, b: { instance: r.sel.inst[1], port: 'p' } })
    expect(copy.params.anchors).toEqual([[1.3, 0.7], [1.8, 0.7, 1, 40, 45]])
    expect(d.connections.find((c) => c.id === 'r1').params.anchors[0]).toEqual([1, 1]) // the original is not moved
    expect(r.doc.connections.filter((c) => c.kind === 'route')).toHaveLength(3) // r1, r2 and the copy: r2 reaches C, which is not copied
  })

  it('copies a snap connection with its two copies, and a snapped component on its own becomes free where it is drawn', () => {
    const d = full()
    const both = duplicateGroup(d, { inst: ['C', 'E'], route: [] })
    expect(both.doc.connections.some((c) => c.kind === 'snap' && c.a.instance === both.sel.inst[0] && c.b.instance === both.sel.inst[1])).toBe(true)
    const alone = duplicateGroup(d, { inst: ['E'], route: [] }, { E: { x: 7, y: 1, rotation: 90 } })
    expect(alone.doc.instances.find((i) => i.id === alone.sel.inst[0])).toMatchObject({ x: 7.3, y: 0.7, rotation: 90 })
    expect(alone.doc.connections).toHaveLength(d.connections.length) // nothing places it
  })

  it('copies a short to ground with its component, and numbers the copies after what is there', () => {
    const r = duplicateGroup(full(), { inst: ['A'], route: [] })
    expect(r.doc.terminations.filter((t) => t.instance === r.sel.inst[0])).toHaveLength(1)
    const again = duplicateGroup(r.doc, { inst: ['A'], route: [] })
    expect(again.sel.inst).toEqual(['C2'])
  })

  it('copies nothing from a selection of routes alone', () => {
    const d = doc()
    expect(duplicateGroup(d, { inst: [], route: ['r1'] }).doc).toBe(d)
  })
})
