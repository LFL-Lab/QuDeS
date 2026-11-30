// DesignViewer: fine-mesh previews and the mesh cut-line tool ('meshcut').
//
// The Simulate page decides *what* to highlight (from the Fine mesh table's
// hover / pinned row) and passes it in:
//  - highlightBand     : the rule's band (or a gap rule's gap) polygons
//                        -> one path.mesh-band-preview
//  - highlightPieces   : a subdivided / cut rule's regions [{polygons, k, active}]
//                        -> path.mesh-piece-preview.mesh-piece-<k % 4> (+ .active)
//  - highlightShapeIds : the rule's metal shapes (plain rule) -> g.overlay-mesh
//  - meshCuts          : that rule's cut lines, meshCutHighlight = the hovered one
// Mode 'meshcut' draws a cut line like a junction wire -> onAddMeshCut(points).
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeDesign, rect } from '../test-utils/designFixtures.js'
import { closePts, installResizeObserver, renderViewer } from '../test-utils/viewerHarness.jsx'

beforeEach(() => installResizeObserver())
afterEach(() => vi.unstubAllGlobals())

describe('fine-mesh previews', () => {
  it('highlightBand draws the band as one path (y flipped for SVG)', () => {
    const v = renderViewer(makeDesign(), { highlightBand: [rect(0.09, 0.29, 0.51, 0.71)] })
    expect(v.container.querySelector('path.mesh-band-preview').getAttribute('d'))
      .toBe('M0.09 -0.29L0.51 -0.29L0.51 -0.71L0.09 -0.71L0.09 -0.29Z')
  })

  it('highlightBandSteps draws a gradient band division by division (strongest first, the hovered one active) instead of the union', () => {
    const v = renderViewer(makeDesign(), {
      highlightBand: [rect(0.05, 0.25, 0.55, 0.75)],
      highlightBandSteps: [
        { polygons: [rect(0.09, 0.29, 0.51, 0.71)], k: 0, active: false },
        { polygons: [rect(0.05, 0.25, 0.55, 0.75)], k: 1, active: true },
        { polygons: [], k: 2, active: false }, // an empty division draws nothing
      ],
    })
    expect(v.container.querySelector('path.mesh-band-preview')).toBeNull()
    const paths = [...v.container.querySelectorAll('path.mesh-band-step')]
    expect(paths.map((p) => p.getAttribute('class'))).toEqual(['mesh-band-step mesh-band-step-0', 'mesh-band-step mesh-band-step-1 active'])
  })

  it('highlightJoin draws the join line (y flipped for SVG), and nothing without one', () => {
    const v = renderViewer(makeDesign(), { highlightJoin: [[0.1, 0.2], [0.3, 0.2]] })
    const line = v.container.querySelector('line.mesh-join-preview')
    expect([line.getAttribute('x1'), line.getAttribute('y1'), line.getAttribute('x2'), line.getAttribute('y2')]).toEqual(['0.1', '-0.2', '0.3', '-0.2'])
    v.unmount()
    expect(renderViewer(makeDesign(), {}).container.querySelector('.mesh-join-preview')).toBeNull()
  })

  it('an empty band draws nothing', () => {
    const v = renderViewer(makeDesign(), { highlightBand: [] })
    expect(v.container.querySelector('.mesh-band-preview')).toBeNull()
  })

  it('highlightPieces: one color class per width class (k mod 4), the hovered one active; empty pieces skipped', () => {
    const v = renderViewer(makeDesign(), {
      highlightPieces: [
        { polygons: [rect(0.2, 0.4, 0.3, 0.6)], k: 0, active: false },
        { polygons: [rect(0.3, 0.4, 0.4, 0.6)], k: 5, active: true },
        { polygons: [], k: 2, active: true },
      ],
    })
    const paths = v.container.querySelectorAll('path.mesh-piece-preview')
    expect(paths).toHaveLength(2)
    expect(paths[0]).toHaveClass('mesh-piece-0')
    expect(paths[0]).not.toHaveClass('active')
    expect(paths[1]).toHaveClass('mesh-piece-1', 'active')
  })

  it('highlightShapeIds outlines those shapes in the mesh overlay (unknown ids ignored)', () => {
    const v = renderViewer(makeDesign(), { highlightShapeIds: [0, 99] })
    const ids = [...v.container.querySelectorAll('.overlay-mesh [data-shape]')].map((p) => p.getAttribute('data-shape'))
    expect(ids).toEqual(['0'])
  })

  it('meshCuts are drawn as polylines; the one hovered in the table is highlighted', () => {
    const v = renderViewer(makeDesign(), {
      meshCuts: [[[0.25, 0.35], [0.25, 0.65]], [[0.35, 0.35], [0.35, 0.65]]],
      meshCutHighlight: 1,
    })
    const lines = v.container.querySelectorAll('.layer-mesh-cuts polyline.mesh-cut-line')
    expect(lines[0].getAttribute('points')).toBe('0.25,-0.35 0.25,-0.65')
    expect(lines[0]).not.toHaveClass('highlight')
    expect(lines[1]).toHaveClass('highlight')
  })
})

describe("mode 'meshcut' (draw a line splitting a rule's metal)", () => {
  it('only the snap toggle is in the toolbar, and the footer explains the tool', () => {
    const v = renderViewer(makeDesign(), { mode: 'meshcut' })
    expect(screen.getByRole('button', { name: 'Snap to vertices and edges' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Draw wire' })).toBeNull()
    expect(v.container.querySelector('.viewer-coords')).toHaveTextContent(/^Draw a line across the metal \(or gap\) to split its fine mesh - a gap rule ignores the metal the line crosses/)
    v.pointer.move(0.25, 0.8)
    expect(v.container.querySelector('.viewer-coords')).toHaveTextContent(/click to start a cut line across the metal or gap · Esc when done$/)
  })

  it('click vertices, Enter / double-click finishes: onAddMeshCut(points) (not onAddWire)', () => {
    const v = renderViewer(makeDesign(), { mode: 'meshcut' })
    v.pointer.click(0.25, 0.35)
    v.pointer.click(0.25, 0.65)
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(v.onAddMeshCut).toHaveBeenCalledWith(closePts([[0.25, 0.35], [0.25, 0.65]]))
    expect(v.onAddWire).not.toHaveBeenCalled()
    v.pointer.click(0.35, 0.35)
    v.pointer.click(0.35, 0.8)
    fireEvent.doubleClick(v.svg)
    expect(v.onAddMeshCut).toHaveBeenLastCalledWith(closePts([[0.35, 0.35], [0.35, 0.8]]))
  })

  it('unlike a port line, a cut line can have more than two vertices', () => {
    const v = renderViewer(makeDesign(), { mode: 'meshcut' })
    v.pointer.click(0.25, 0.8)
    v.pointer.click(0.3, 0.8)
    v.pointer.click(0.3, 0.85)
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(v.onAddMeshCut.mock.calls[0][0]).toHaveLength(3)
  })

  it('Esc with no line in progress goes to the page (which ends meshcut mode)', () => {
    const v = renderViewer(makeDesign(), { mode: 'meshcut' })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(v.onEscape).toHaveBeenCalled()
  })
})
