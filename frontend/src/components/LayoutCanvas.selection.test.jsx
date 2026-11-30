import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import LayoutCanvas from './LayoutCanvas.jsx'

// The Design tab's canvas (components/LayoutCanvas.jsx) - how a selection is shown. A selected component gets a thin
// outline (the same color as a hover) and also:
//   - a dashed frame around all of it - its metal and its cut-out gap (the gap around a trace belongs to it) - a few
//     pixels outside, drawn inside the component's group so it moves with the component while it is dragged;
//   - for a single selection, its name above the frame (several selected together: frames only, no names);
//   - (CSS) a thicker outline with a glow on its metal.
// Nothing is framed when nothing is selected.

const RECT = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]
const design = {
  bounds: [-1, -1, 5, 3],
  chips: [{ name: 'main', bounds: [-1, -1, 5, 3] }],
  ground: [],
  shapes: [
    { id: 0, component: 'pad', element: '1/0', subtract: false, helper: false, polygons: [RECT(0, 0, 1, 1)] },
    { id: 1, component: 'pad', element: '1/1', subtract: true, helper: false, polygons: [RECT(-0.5, -0.25, 1.5, 1.25)] },
    { id: 2, component: 'pad', element: '99/0', subtract: false, helper: true, polygons: [RECT(-3, -3, 3, 3)] },
    { id: 3, component: 'other', element: '1/0', subtract: false, helper: false, polygons: [RECT(3, 0, 4, 1)] },
  ],
}
const instances = { pad: { x: 0, y: 0, ports: [], placed_by: null }, other: { x: 3, y: 0, ports: [], placed_by: null } }
const doc = {
  tool: 'gdsfactory', name: 'd', chip: { size_x: 6, size_y: 4 },
  instances: [
    { id: 'pad', component: 'a', params: {}, x: 0, y: 0, rotation: 0, mirror: false },
    { id: 'other', component: 'b', params: {}, x: 3, y: 0, rotation: 0, mirror: false },
  ],
  connections: [],
}

function renderCanvas(props = {}) {
  return render(<LayoutCanvas design={design} instances={instances} doc={doc} selected={null} pending={null}
    onSelect={vi.fn()} onPinClick={vi.fn()} onMove={vi.fn()} {...props} />)
}
const frameOf = (name) => document.querySelector(`[data-component="${name}"] [data-testid="selection-frame"]`)

describe('a selected component on the canvas', () => {
  it('nothing selected: no frame, no name', () => {
    renderCanvas()
    expect(screen.queryAllByTestId('selection-frame')).toHaveLength(0)
    expect(screen.queryByTestId('selection-label')).toBeNull()
  })

  it('gets a dashed frame around its metal and its gap, slightly outside, inside its own group', () => {
    renderCanvas({ selected: 'pad' })
    const f = frameOf('pad')
    expect(f).not.toBeNull()
    const x = Number(f.getAttribute('x'))
    const y = Number(f.getAttribute('y'))
    const w = Number(f.getAttribute('width'))
    const h = Number(f.getAttribute('height'))
    // the gap (-0.5..1.5 x -0.25..1.25) is the outer extent, the helper (-3..3) is not; padded outward a little
    expect(x).toBeLessThan(-0.5)
    expect(x).toBeGreaterThan(-0.6)
    expect(y).toBeLessThan(-0.25)
    expect(x + w).toBeGreaterThan(1.5)
    expect(x + w).toBeLessThan(1.6)
    expect(y + h).toBeGreaterThan(1.25)
    expect(frameOf('other')).toBeNull()
  })

  it('a single selection shows its name; the outline class is set on its group', () => {
    // the Design page always passes a group selection - empty (size 0) when one component is picked
    renderCanvas({ selected: 'pad', selection: { parts: new Set(), size: 0 } })
    expect(screen.getByTestId('selection-label')).toHaveTextContent('pad')
    expect(document.querySelector('[data-component="pad"]')).toHaveClass('selected')
  })

  it('several selected together: each framed, no names', () => {
    renderCanvas({ selection: { parts: new Set(['pad', 'other']), size: 2 } })
    expect(frameOf('pad')).not.toBeNull()
    expect(frameOf('other')).not.toBeNull()
    expect(screen.queryByTestId('selection-label')).toBeNull()
  })
})
