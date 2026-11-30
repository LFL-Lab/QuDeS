import { describe, expect, it } from 'vitest'
import { nearestOnChain, placeOnRoute, routePiecesOf, slideAlongRoute, splitRoute, throughPins } from './routeInsert.js'

describe('nearestOnChain', () => {
  const chain = [[0, 0], [0, 4], [3, 4]]

  it('projects a point onto the nearest piece', () => {
    expect(nearestOnChain(chain, [0.3, 2])).toEqual({ point: [0, 2], piece: 0, dist: 0.3 })
    const r = nearestOnChain(chain, [2, 3.5])
    expect(r.piece).toBe(1)
    expect(r.point).toEqual([2, 4])
  })

  it('stays on the ends of the line', () => {
    expect(nearestOnChain(chain, [-1, -2]).point).toEqual([0, 0])
    expect(nearestOnChain(chain, [5, 4]).point).toEqual([3, 4])
  })
})

describe('throughPins', () => {
  it('picks the pair that faces opposite ways, whatever the order', () => {
    const ports = [{ name: 'second', angle: 90 }, { name: 'start', angle: 0 }, { name: 'end', angle: 180 }]
    expect(throughPins(ports)).toEqual(['start', 'end'])
  })

  it('falls back to the first two, and to nothing for fewer than two', () => {
    expect(throughPins([{ name: 'a', angle: 0 }, { name: 'b', angle: 90 }])).toEqual(['a', 'b'])
    expect(throughPins([{ name: 'a', angle: 0 }])).toBeNull()
    expect(throughPins([])).toBeNull()
    expect(throughPins(undefined)).toBeNull()
  })
})

describe('placing a component on a route', () => {
  // a tee centered at (5, 5) with through-pins left (4.8, 5) and right (5.2, 5)
  const ports = [{ name: 'l', x: 4.8, y: 5, angle: 180 }, { name: 'r', x: 5.2, y: 5, angle: 0 }]
  const pose = { x: 5, y: 5, rotation: 0 }

  it('along a horizontal route: the pins go on the line with the middle at the point', () => {
    const p = placeOnRoute({ pose, ports, pinIn: 'l', pinOut: 'r', at: [2, 1], dir: [1, 0] })
    expect(p).toMatchObject({ x: 2, y: 1, rotation: 0 })
    expect(p.off).toBeCloseTo(0)
  })

  it('along a vertical route going down it turns so that the first pin is the upper one', () => {
    const p = placeOnRoute({ pose, ports, pinIn: 'l', pinOut: 'r', at: [2, 3], dir: [0, -1] })
    expect(p.rotation).toBe(270)
    expect(p.x).toBeCloseTo(2)
    expect(p.y).toBeCloseTo(3)
    expect(p.off).toBeCloseTo(0)
  })

  it('swapping the two pins turns the component the other way round', () => {
    const p = placeOnRoute({ pose, ports, pinIn: 'r', pinOut: 'l', at: [2, 1], dir: [1, 0] })
    expect(p.rotation).toBe(180)
  })

  it('keeps the pose offset of a component that is not at the origin of its pins', () => {
    const shifted = [{ name: 'l', x: 5.8, y: 6, angle: 180 }, { name: 'r', x: 6.2, y: 6, angle: 0 }] // pins 1 mm up and right of the origin (5, 5)
    const p = placeOnRoute({ pose: { x: 5, y: 5, rotation: 0 }, ports: shifted, pinIn: 'l', pinOut: 'r', at: [0, 0], dir: [1, 0] })
    expect(p.x).toBeCloseTo(-1) // the middle of the pins is 1 right, 1 up of the origin
    expect(p.y).toBeCloseTo(-1)
  })

  it('a tool that turns only by right angles gets the nearest one and says how far the pins are from the line', () => {
    const p = placeOnRoute({ pose, ports, pinIn: 'l', pinOut: 'r', at: [0, 0], dir: [Math.cos(0.2), Math.sin(0.2)], snap90: true })
    expect(p.rotation).toBe(0)
    expect(p.off).toBeGreaterThan(0.03) // 0.2 mm from the middle at a slight angle
  })

  it('adds to the rotation the component already has', () => {
    const turned = [{ name: 'l', x: 5, y: 4.8, angle: 270 }, { name: 'r', x: 5, y: 5.2, angle: 90 }] // already turned 90 degrees
    const p = placeOnRoute({ pose: { x: 5, y: 5, rotation: 90 }, ports: turned, pinIn: 'l', pinOut: 'r', at: [0, 0], dir: [1, 0] })
    expect(p.rotation).toBe(0)
  })
})

describe('splitRoute', () => {
  const doc = () => ({
    tool: 'metal',
    name: 'd',
    chip: { size_x: 5, size_y: 3 },
    instances: [
      { id: 'A', component: 'a', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
      { id: 'B', component: 'b', params: {}, x: 4, y: 0, rotation: 0, mirror: false },
      { id: 'T', component: 'tee', params: {}, x: 2, y: 0, rotation: 0, mirror: false },
    ],
    connections: [{ id: 'c1', kind: 'route', a: { instance: 'A', port: 'o' }, b: { instance: 'B', port: 'o' }, params: { fillet: '50um', style: 'path' } }],
  })

  it('makes two routes: the first ends at the pin in, the second starts at the pin out and ends where the old one did', () => {
    const r = splitRoute(doc(), 'c1', 'T', 'l', 'r')
    expect(r.error).toBeUndefined()
    expect(r.doc.connections).toEqual([
      { id: 'c1', kind: 'route', a: { instance: 'A', port: 'o' }, b: { instance: 'T', port: 'l' }, params: { fillet: '50um', style: 'path' } },
      { id: r.id, kind: 'route', a: { instance: 'T', port: 'r' }, b: { instance: 'B', port: 'o' }, params: { fillet: '50um', style: 'path' } },
    ])
  })

  it('the new route gets an id that is not taken', () => {
    const d = doc()
    d.connections.push({ id: 'c2', kind: 'route', a: { instance: 'A', port: 'x' }, b: { instance: 'B', port: 'x' }, params: {} })
    expect(splitRoute(d, 'c1', 'T', 'l', 'r').id).toBe('c3')
  })

  it('shares out the waypoints: those before the piece the component sits on stay with the first route', () => {
    const d = doc()
    d.connections[0].params.anchors = [[1, 1], [1, 2, 1], [3, 2, 0, 200], [3, 0]]
    const r = splitRoute(d, 'c1', 'T', 'l', 'r', 2)
    expect(r.doc.connections[0].params.anchors).toEqual([[1, 1], [1, 2, 1]])
    expect(r.doc.connections[1].params.anchors).toEqual([[3, 2, 0, 200], [3, 0]])
  })

  it('the start lead stays with the first route and the end lead goes to the second', () => {
    const d = doc()
    d.connections[0].params.start_lead = '100um'
    d.connections[0].params.end_lead = '40um'
    const r = splitRoute(d, 'c1', 'T', 'l', 'r')
    expect(r.doc.connections[0].params).toEqual({ fillet: '50um', style: 'path', start_lead: '100um' })
    expect(r.doc.connections[1].params).toEqual({ fillet: '50um', style: 'path', end_lead: '40um' })
  })

  it('a split at the first or last piece gives one route all the waypoints', () => {
    const d = doc()
    d.connections[0].params.anchors = [[1, 1], [3, 1]]
    expect(splitRoute(d, 'c1', 'T', 'l', 'r', 0).doc.connections[0].params.anchors).toBeUndefined()
    expect(splitRoute(d, 'c1', 'T', 'l', 'r', 0).doc.connections[1].params.anchors).toEqual([[1, 1], [3, 1]])
    expect(splitRoute(d, 'c1', 'T', 'l', 'r', 5).doc.connections[0].params.anchors).toEqual([[1, 1], [3, 1]])
    expect(splitRoute(d, 'c1', 'T', 'l', 'r', 5).doc.connections[1].params.anchors).toBeUndefined()
  })

  it('refuses what cannot work, with the reason', () => {
    const d = doc()
    expect(splitRoute(d, 'nope', 'T', 'l', 'r').error).toMatch(/route/)
    expect(splitRoute(d, 'c1', 'X', 'l', 'r').error).toMatch(/Pick a component/)
    expect(splitRoute(d, 'c1', 'A', 'l', 'r').error).toMatch(/already an end/)
    expect(splitRoute(d, 'c1', 'T', 'l', 'l').error).toMatch(/two different pins/)
    expect(splitRoute(d, 'c1', 'T', '', 'r').error).toMatch(/two different pins/)
    d.connections[0].kind = 'snap'
    expect(splitRoute(d, 'c1', 'T', 'l', 'r').error).toMatch(/route/)
  })

  it('refuses a pin that is already connected', () => {
    const d = doc()
    d.connections.push({ id: 'c2', kind: 'snap', a: { instance: 'T', port: 'l' }, b: { instance: 'A', port: 'z' }, params: {} })
    expect(splitRoute(d, 'c1', 'T', 'l', 'r').error).toMatch(/T\.l is already connected \(c2\)/)
  })

  it('never changes the document it is given', () => {
    const d = doc()
    const before = JSON.stringify(d)
    splitRoute(d, 'c1', 'T', 'l', 'r')
    expect(JSON.stringify(d)).toBe(before)
  })
})

describe('sliding a component along the route it is in', () => {
  // a tee 0.2 mm long put into a straight route along y: in at (0, 1) from below, out at (0, 1.2) upwards
  const ports = [{ name: 'prime_start', x: 0, y: 1, angle: 270 }, { name: 'prime_end', x: 0, y: 1.2, angle: 90 }]
  const pose = { x: 0, y: 1.1, rotation: 0 }
  const chainIn = [[0, 0], [0, 0.5], [0, 1]] // from the far end, a waypoint at y = 0.5, to the tee
  const chainOut = [[0, 1.2], [0, 2], [0, 3]] // from the tee, a waypoint at y = 2, to the far end

  it('goes to the point of the route nearest to where it is dropped, the route keeping its path', () => {
    const s = slideAlongRoute({ chainIn, chainOut, here: [0.3, 1.6], pose, ports, pinIn: 'prime_start', pinOut: 'prime_end' })
    expect([s.x, s.y]).toEqual([0, 1.6]) // its middle on the line, at the height it was dropped
    expect(s.rotation).toBe(0)
    expect(s.anchorsIn).toEqual([[0, 0.5]])
    expect(s.anchorsOut).toEqual([[0, 2]])
  })

  it('past a waypoint, the waypoint goes to the route before it', () => {
    const s = slideAlongRoute({ chainIn, chainOut, here: [0.1, 2.5], pose, ports, pinIn: 'prime_start', pinOut: 'prime_end' })
    expect(s.y).toBeCloseTo(2.5, 9)
    expect(s.anchorsIn).toEqual([[0, 0.5], [0, 2]])
    expect(s.anchorsOut).toEqual([])
  })

  it('finds the two pieces of route a component sits in', () => {
    const doc = {
      instances: [{ id: 'T' }, { id: 'A' }, { id: 'B' }],
      connections: [
        { id: 'c1', kind: 'route', a: { instance: 'A', port: 'o' }, b: { instance: 'T', port: 'prime_start' } },
        { id: 'c2', kind: 'route', a: { instance: 'T', port: 'prime_end' }, b: { instance: 'B', port: 'o' } },
      ],
    }
    expect(routePiecesOf(doc, 'T')).toEqual({ into: doc.connections[0], out: doc.connections[1] })
    expect(routePiecesOf(doc, 'A')).toBeNull()
  })
})
