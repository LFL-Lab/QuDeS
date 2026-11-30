import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import OpenEndsPanel from './OpenEndsPanel.jsx'
import { nearestMetalEdge } from '../utils/geometry.js'

const ENDS = [{ id: 'o1', name: 'open1', edge: [[0.1, -0.005], [0.1, 0.005]], normal: [1, 0], length_um: 6, margin_um: 6,
  polygon: [[[0.094, -0.011], [0.094, 0.011], [0.1, 0.011], [0.1, -0.011], [0.094, -0.011]]] }]

describe('open ends', () => {
  it('picks the metal edge nearest the cursor', () => {
    const trace = { layer: 1, polygons: [[[[-0.4, -0.005], [0.1, -0.005], [0.1, 0.005], [-0.4, 0.005], [-0.4, -0.005]]]] }
    const hit = nearestMetalEdge({ x: 0.1004, y: 0.001 }, [trace], 0.002)
    expect(hit.edge).toEqual([[0.1, -0.005], [0.1, 0.005]])
    expect(hit.layer).toBe(1)
    expect(nearestMetalEdge({ x: 0.2, y: 0.2 }, [trace], 0.002)).toBeNull()
  })

  it('edits length / margin and deletes', () => {
    const onChange = vi.fn()
    render(<OpenEndsPanel ends={ENDS} onChange={onChange} onHighlight={() => {}} />)
    const len = screen.getByLabelText('Open-end length')
    fireEvent.change(len, { target: { value: '10' } })
    fireEvent.blur(len)
    expect(onChange.mock.calls[0][0][0].length_um).toBe(10)
    const margin = screen.getByLabelText('Open-end side margin')
    fireEvent.change(margin, { target: { value: '0' } }) // a zero side margin is allowed
    fireEvent.blur(margin)
    expect(onChange.mock.calls[1][0][0].margin_um).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: 'Delete open1' }))
    expect(onChange.mock.calls[2][0]).toEqual([])
  })
})
