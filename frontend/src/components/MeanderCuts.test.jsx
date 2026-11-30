import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import MeanderCuts from './MeanderCuts.jsx'

// The cross-sections of a meander estimate: the cut drawn across the line, what it was solved with, and the picked cut's
// line lit up on the layout.

const view = (n, label) => ({
  label, method: 'palace', eps_lower: 11.45,
  traces: Array.from({ length: n }, (_, i) => ({ x_um: i * 70, w_um: 12, g_um: 7 })),
  metal: [{ conductor: 0, face: 0, x0_um: -500, x1_um: -19 }, { conductor: 1, face: 0, x0_um: -6, x1_um: 6 }],
  settings: { method: '2D finite elements (Palace)', order: 3, mesh_min_um: 0.5 },
})
const RESULT = {
  mesh: { cuts: [
    { index: 0, traces: 5, lines: [[0, 0, 0, 0.3]], views: [view(5, '5 traces: the coupled block')] },
    { index: 1, traces: 1, lines: [[0, 0, 0, 0.1]], views: [view(1, 'one trace: the connecting lines')] },
  ] },
}

describe('MeanderCuts', () => {
  it('lists the cuts, draws one and lights its line up on the layout', () => {
    const onOverlay = vi.fn()
    render(<MeanderCuts route="res1" result={RESULT} onOverlay={onOverlay} />)
    expect(screen.getByRole('img', { name: 'The cut across the line' })).toBeInTheDocument()
    expect(screen.getByText('2D finite elements (Palace)')).toBeInTheDocument()
    expect(onOverlay).toHaveBeenLastCalledWith([{ polygons: [[[[0, 0], [0, 0.3], [0, 0]]]], tone: 'main' }])
    fireEvent.change(screen.getByLabelText('Cut shown'), { target: { value: '1' } })
    expect(onOverlay).toHaveBeenLastCalledWith([{ polygons: [[[[0, 0], [0, 0.1], [0, 0]]]], tone: 'main' }])
  })

  it('draws nothing without cuts', () => {
    const { container } = render(<MeanderCuts route="res1" result={{ mesh: { cuts: [] } }} />)
    expect(container).toBeEmptyDOMElement()
  })
})
