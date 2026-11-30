import { describe, expect, it } from 'vitest'
import { edgeAt, edgesOf, isEdgePort, levels, nearestEdge, pointOf, toLocal, toWorld } from './edgeAnchor.js'
import { addConnection, addEdgeSnap, chipIdOf } from './layoutDoc.js'

// a plus: arms 0.2 long, 0.02 wide (as backend tests/unit/test_edge_snap.py)
const PLUS = [[[[0.2, -0.01], [0.2, 0.01], [0.01, 0.01], [0.01, 0.2], [-0.01, 0.2], [-0.01, 0.01], [-0.2, 0.01], [-0.2, -0.01], [-0.01, -0.01], [-0.01, -0.2], [0.01, -0.2], [0.01, -0.01]]]]
const r9 = (v) => Math.round(v * 1e9) / 1e9 + 0

describe('edge anchors', () => {
  it('the edges facing a way, by line, the outermost first (as the backend)', () => {
    const lines = levels(PLUS, 0)
    expect(lines.map((l) => r9(l.offset))).toEqual([0.2, 0.01])
    expect(lines[0].pieces.map((p) => p.map(r9))).toEqual([[-0.01, 0.01]])
    expect(lines[1].pieces.map((p) => p.map(r9))).toEqual([[-0.2, -0.01], [0.01, 0.2]])
  })

  it('the point is the middle of the stretch, moved along it', () => {
    const at = pointOf(PLUS, { element: 'm', angle: 0, level: 1, piece: 1, along: 0.005 })
    expect(at.point.map(r9)).toEqual([0.01, 0.11])
    expect(pointOf(PLUS, { element: 'm', angle: 270, level: 0, piece: 0, along: 0 }).point.map(r9)).toEqual([0, -0.2])
    expect(pointOf(PLUS, { element: 'm', angle: 0, level: 9, piece: 0, along: 0 })).toBeNull()
  })

  it('the ring direction does not matter, and a hole faces into itself', () => {
    expect(levels([[[...PLUS[0][0]].reverse()]], 0)).toEqual(levels(PLUS, 0))
    const frame = [[[[0, 0], [1, 0], [1, 1], [0, 1]], [[0.4, 0.4], [0.4, 0.6], [0.6, 0.6], [0.6, 0.4]]]]
    expect(levels(frame, 0).map((l) => r9(l.offset))).toEqual([1, 0.4])
  })

  it('a turned, mirrored frame both ways', () => {
    const pose = { x: 1, y: 2, rotation: 90, mirror: true }
    const back = toLocal(pose, toWorld(pose, [0.3, 0.1]))
    expect(back.map(r9)).toEqual([0.3, 0.1])
    expect(toWorld(pose, [0, 1], true).map(r9)).toEqual([1, 0])
  })

  it('a click on an edge gives its spec in the component frame - its middle when near it, else how far along', () => {
    // the plus as built turned 90 degrees at (1, 1): its local -y arm points +x in the design
    const pose = { x: 1, y: 1, rotation: 90, mirror: false }
    const shape = { component: 'Q', element: 'metal', polygons: PLUS.map((poly) => poly.map((ring) => ring.map((p) => toWorld(pose, p)))) }
    const hit = nearestEdge([shape], [1.2, 1.003], 0.002)
    expect(hit && [hit.p, hit.q].flat().map(r9).sort()).toEqual([1.01, 0.99, 1.2, 1.2].sort())
    const near = edgeAt(shape, pose, hit.p, hit.q, [1.2, 1.003], 0.005)
    expect(near.edge).toEqual({ element: 'metal', angle: 270, level: 0, piece: 0, along: 0 })
    expect(near.point.map(r9)).toEqual([1.2, 1])
    const off = edgeAt(shape, pose, hit.p, hit.q, [1.2, 1.003], 0.001)
    expect(off.edge.along).toBeCloseTo(0.003, 9) // along a 270 facing is local +x: the design's +y, turned 90
    expect(off.point.map(r9)).toEqual([1.2, 1.003])
  })

  it('edgesOf faces each edge out of the polygon', () => {
    const sq = edgesOf([[[[0, 0], [0, 1], [1, 1], [1, 0]]]]) // clockwise
    expect(sq.find((e) => e.p[0] === 1 && e.q[0] === 1).n.map(r9)).toEqual([1, 0])
  })

  it('an edge port is named edge:<element>', () => {
    expect(isEdgePort('edge:metal2')).toBe(true)
    expect(isEdgePort('edge')).toBe(false)
  })
})

describe('addEdgeSnap', () => {
  const doc = () => ({
    instances: [{ id: 'Q' }, { id: 'J' }, { id: 'K' }],
    connections: [{ id: 'c1', kind: 'junction', a: { instance: 'J', port: 'edge' }, b: { instance: 'K', port: 'edge' }, params: {} }],
  })
  const edge = { element: 'metal2', angle: 270, level: 0, piece: 0, along: 0 }

  it('holds a pin on the edge, even one already in a junction', () => {
    const next = addEdgeSnap(doc(), 'Q', edge, { instance: 'J', port: 'edge' })
    expect(next.error).toBeUndefined()
    expect(next.doc.connections.at(-1)).toEqual({ id: next.id, kind: 'snap', a: { instance: 'Q', port: 'edge:metal2' }, b: { instance: 'J', port: 'edge' }, params: { edge } })
  })

  it('refuses a second snap of the same component, its own edge, and a loop', () => {
    const once = addEdgeSnap(doc(), 'Q', edge, { instance: 'J', port: 'edge' }).doc
    expect(addEdgeSnap(once, 'Q', edge, { instance: 'J', port: 'edge' }).error).toMatch(/already positioned/)
    expect(addEdgeSnap(doc(), 'J', edge, { instance: 'J', port: 'edge' }).error).toMatch(/another component/)
    expect(addEdgeSnap(once, 'J', edge, { instance: 'Q', port: 'p' }).error).toMatch(/loop/)
  })
})

describe('a connection stays on one chip', () => {
  const stacked = () => ({
    stack: [{ id: 'chip1' }, { id: 'chip2' }],
    instances: [{ id: 'S', chip: 'chip1' }, { id: 'J', chip: 'chip2' }, { id: 'K', chip: 'chip2' }, { id: 'L' }],
    connections: [],
  })
  const edge = { element: 'cutout', angle: 0, level: 0, piece: 0, along: 0 }

  it('an edge of a component on another chip is refused, saying why', () => {
    expect(addEdgeSnap(stacked(), 'J', edge, { instance: 'S', port: 'short' }).error).toMatch(/different chips/)
    expect(addEdgeSnap(stacked(), 'J', edge, { instance: 'K', port: 'edge' }).error).toBeUndefined()
  })

  it('so is a pin-to-pin connection; one with no chip is on the bottom chip', () => {
    expect(addConnection(stacked(), { instance: 'S', port: 'a' }, { instance: 'J', port: 'b' }, 'route').error).toMatch(/different chips/)
    expect(addConnection(stacked(), { instance: 'S', port: 'a' }, { instance: 'L', port: 'b' }, 'route').error).toBeUndefined()
    expect(chipIdOf(stacked(), 'L')).toBe('chip1')
    expect(chipIdOf({ instances: [{ id: 'X' }], connections: [] }, 'X')).toBeNull()
  })
})
