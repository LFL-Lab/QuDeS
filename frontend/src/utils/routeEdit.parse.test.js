import { describe, expect, it } from 'vitest'
import { leadMm, nearestPiece, projectOnPiece, pushPiece, totalMm } from './routeEdit.js'
import { nearestOnChain, splitRoute } from './routeInsert.js'
import { setConnectionParam, setParam } from './layoutDoc.js'

// Exact values of the length parsers and the nearest-point helpers: the lead box reads a bare number as micrometers, the total
// length box as millimeters, and every unit spelling (µ micro sign, μ Greek mu, upper case) is the same unit.

describe('leadMm and totalMm', () => {
  const cases = ['40', '40um', '40µm', '40μm', '40UM', '40 Μm', '0.04mm', '0.04MM', '4mm', '4000um', '4', '.5', '5.', '-3', '+2mm', '0', '', 'abc', '1e3', null, undefined, 7]
  it('reads every unit spelling as the same length', () => {
    expect(cases.map((t) => leadMm(t))).toEqual([0.04, 0.04, 0.04, 0.04, 0.04, 0.04, 0.04, 0.04, 4, 4, 0.004, 0.0005, 0.005, 0, 2, 0, 0, 0, 0, 0, 0, 0.007])
    expect(cases.map((t) => totalMm(t))).toEqual([40, 0.04, 0.04, 0.04, 0.04, 0.04, 0.04, 0.04, 4, 4, 4, 0.5, 5, 0, 2, 0, 0, 0, 0, 0, 0, 7])
  })
})

describe('nearest points on a guide', () => {
  const chain = [[0, 0], [1, 0], [1, 1], [0.3, 1.7]]
  it('nearestPiece, projectOnPiece and nearestOnChain agree to the bit', () => {
    for (const p of [[0.5, 0.2], [1.2, 0.5], [0.7, 1.4], [-1, -1], [0.33333, 1.71]]) {
      const near = nearestOnChain(chain, p)
      expect(nearestPiece(chain, p, 10)).toBe(near.piece)
      const q = projectOnPiece(chain, near.piece, p)
      expect(q).toEqual([Math.round(near.point[0] * 1e4) / 1e4, Math.round(near.point[1] * 1e4) / 1e4])
    }
    // on a corner both pieces are as near: both take the earlier one
    expect(nearestPiece(chain, [1, 0], 10)).toBe(0)
    expect(nearestOnChain(chain, [1, 0]).piece).toBe(0)
    expect(nearestPiece(chain, [1, 1], 10)).toBe(1)
    expect(nearestOnChain(chain, [1, 1]).piece).toBe(1)
    expect(nearestPiece(chain, [1, -0.02], 0.03)).toBe(0)
    expect(nearestOnChain(chain, [0.7, 1.4])).toEqual({ point: [0.65, 1.35], piece: 2, dist: 0.07071067811865457 })
    expect(projectOnPiece(chain, 2, [0.7, 1.4])).toEqual([0.65, 1.35])
    expect(nearestPiece(chain, [5, 5], 0.1)).toBeNull()
    expect(nearestOnChain([[0, 0], [0, 0]], [1, 1])).toEqual({ point: [0, 0], piece: 0, dist: Math.SQRT2 })
  })
  it('pushPiece keeps the flags of the waypoints it moves', () => {
    expect(pushPiece([0, 0], [[1, 0, 1, 20], [1, 1]], [2, 1], 1, [1.5, 0.3])).toEqual([[1.5, 0, 1, 20], [1.5, 1]])
    expect(pushPiece([0, 0], [[0, 1]], [1, 1], 0, [0.25, 0.5])).toEqual([[0.25, 0], [0.25, 1]])
  })
})

describe('splitRoute ids and parameters', () => {
  it('names the new route like any other new connection', () => {
    const doc = {
      tool: 'metal',
      instances: [{ id: 'A' }, { id: 'B' }, { id: 'T' }],
      connections: [
        { id: 'c2', kind: 'route', a: { instance: 'A', port: 'p' }, b: { instance: 'B', port: 'p' }, params: { anchors: [[1, 0], [2, 0]], start_lead: '10um', end_lead: '20um', fillet: '30um' } },
      ],
    }
    const r = splitRoute(doc, 'c2', 'T', 'in', 'out', 1)
    expect(r.id).toBe('c3')
    expect(r.doc.connections).toEqual([
      { id: 'c2', kind: 'route', a: { instance: 'A', port: 'p' }, b: { instance: 'T', port: 'in' }, params: { fillet: '30um', anchors: [[1, 0]], start_lead: '10um' } },
      { id: 'c3', kind: 'route', a: { instance: 'T', port: 'out' }, b: { instance: 'B', port: 'p' }, params: { fillet: '30um', anchors: [[2, 0]], end_lead: '20um' } },
    ])
    expect(splitRoute({ ...doc, connections: [...doc.connections, { id: 'c1', kind: 'snap', a: {}, b: {}, params: {} }] }, 'c2', 'T', 'in', 'out').id).toBe('c3')
  })
})

describe('parameters of instances and connections', () => {
  const doc = { instances: [{ id: 'Q', params: { a: 1, b: 2 } }], connections: [{ id: 'c1', params: { a: 1, b: 2 } }] }
  it('set, replace and drop keys in the same order', () => {
    expect(Object.keys(setParam(doc, 'Q', 'a', 5, 0).instances[0].params)).toEqual(['a', 'b'])
    expect(Object.keys(setParam(doc, 'Q', 'c', 5, 0).instances[0].params)).toEqual(['a', 'b', 'c'])
    expect(setParam(doc, 'Q', 'a', 0, 0).instances[0].params).toEqual({ b: 2 })
    expect(setParam(doc, 'Q', 'a', '', 9).instances[0].params).toEqual({ b: 2 })
    expect(Object.keys(setConnectionParam(doc, 'c1', 'a', 5).connections[0].params)).toEqual(['a', 'b'])
    expect(setConnectionParam(doc, 'c1', 'b', null).connections[0].params).toEqual({ a: 1 })
    expect(setConnectionParam(doc, 'c1', 'z', undefined).connections[0].params).toEqual({ a: 1, b: 2 })
  })
})
