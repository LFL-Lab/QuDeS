import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import JunctionPanel from './JunctionPanel.jsx'
import { junctionGapPolygon, nearestWire, snapToWire } from '../utils/geometry.js'

const WIRES = [
  { id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0, 0], [0.05, 0]] },
  { id: 'w2', name: 'wire2', layer: 1, width_um: 3, points: [[0, 0.1], [0, 0.2]] },
]
const POINTS = [
  { id: 'p1', name: 'JJ1', wire: 'w1', pos: [0.025, 0], length_um: 2 },
  { id: 'p2', name: 'JJ2', wire: 'w2', pos: [0, 0.15], length_um: 2 },
]

describe('JunctionPanel', () => {
  it('deleting a wire also drops its junction points', () => {
    const onChange = vi.fn()
    render(<JunctionPanel wires={WIRES} points={POINTS} layers={[1]} onChange={onChange} onHighlight={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete wire1' }))
    const [wires, points] = onChange.mock.calls[0]
    expect(wires.map((w) => w.id)).toEqual(['w2'])
    expect(points.map((p) => p.id)).toEqual(['p2'])
  })

  it('edits a wire width and a junction gap on commit', () => {
    const onChange = vi.fn()
    render(<JunctionPanel wires={WIRES} points={POINTS} layers={[1]} onChange={onChange} onHighlight={() => {}} />)
    const width = screen.getAllByLabelText('Wire width')[0]
    fireEvent.change(width, { target: { value: '6' } })
    fireEvent.blur(width)
    expect(onChange.mock.calls[0][0][0].width_um).toBe(6)
    const gap = screen.getAllByLabelText('Junction gap length')[1]
    fireEvent.change(gap, { target: { value: '-1' } }) // invalid: reverted, not sent
    fireEvent.blur(gap)
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})

describe('junction geometry helpers', () => {
  it('snaps onto the nearest wire and builds the gap along it', () => {
    const hit = nearestWire({ x: 0.02, y: 0.001 }, WIRES, 0.005)
    expect(hit.wire.id).toBe('w1')
    expect(hit.y).toBeCloseTo(0, 6)
    expect(nearestWire({ x: 0.3, y: 0.3 }, WIRES, 0.005)).toBeNull()
    const gap = junctionGapPolygon(POINTS[1], WIRES[1], 1000) // vertical wire: gap 2 um along y, 3 um across
    const xs = gap.map((p) => p[0])
    const ys = gap.map((p) => p[1])
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(0.003, 6)
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(0.002, 6)
  })
})

describe('junction pointer snapping', () => {
  const wire = { id: 'w', name: 'w', width_um: 3, points: [[0, 0], [0.1, 0], [0.1, 0.1]] }
  it('snaps to a vertex (corner), a segment midpoint, or anywhere on the wire (edge)', () => {
    expect(snapToWire({ x: 0.1003, y: 0.0002 }, [wire], 0.01, 0.001)).toMatchObject({ x: 0.1, y: 0, snapped: 'corner' })
    expect(snapToWire({ x: 0.0504, y: 0.0003 }, [wire], 0.01, 0.001)).toMatchObject({ x: 0.05, y: 0, snapped: 'midpoint' })
    const edge = snapToWire({ x: 0.03, y: 0.0004 }, [wire], 0.01, 0.001)
    expect(edge).toMatchObject({ snapped: 'edge' })
    expect(edge.x).toBeCloseTo(0.03, 6)
    expect(edge.y).toBeCloseTo(0, 6)
    expect(snapToWire({ x: 0.3, y: 0.3 }, [wire], 0.01, 0.001)).toBeNull()
    // A wire shorter than twice the snap distance (8 um across an opened gap): both ends are in range, yet the
    // middle still snaps to the midpoint - the nearer target wins, a vertex only on a tie.
    const short = { id: 's', name: 's', width_um: 10, points: [[0, -0.5], [0, -0.508]] }
    expect(snapToWire({ x: 0.0002, y: -0.5041 }, [short], 0.02, 0.006)).toMatchObject({ x: 0, y: -0.504, snapped: 'midpoint' })
    expect(snapToWire({ x: 0, y: -0.5077 }, [short], 0.02, 0.006)).toMatchObject({ y: -0.508, snapped: 'corner' })
    // Snapping off: always the plain projection.
    expect(snapToWire({ x: 0.0504, y: 0.0003 }, [wire], 0.01, 0).snapped).toBe('edge')
  })
})
