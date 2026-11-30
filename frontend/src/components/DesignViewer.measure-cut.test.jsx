// DesignViewer: the Measure tool (M) and the region Cut tool (C).
//
// Both place points with the same snapping: within 8 px of a vertex
// ("corner"), an edge midpoint or an edge, the point jumps onto it. The
// fixtures' scale is 1 px = 1 um, so "3 um away" is well inside the radius.
// Measure keeps rulers locally (nothing is sent anywhere). Cut reports each
// drawn line as onAddCut(axis, value): a mostly-horizontal line cuts the chip
// at y (axis 'y'), a mostly-vertical one at x (axis 'x').
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeDesign } from '../test-utils/designFixtures.js'
import { installResizeObserver, renderViewer } from '../test-utils/viewerHarness.jsx'

beforeEach(() => installResizeObserver())
afterEach(() => vi.unstubAllGlobals())

// Placed rulers only (a live preview ruler has .preview).
const labels = (c) => [...c.querySelectorAll('.ruler-label:not(.preview)')].map((l) => l.textContent)
const coords = (c) => c.querySelector('.viewer-coords').textContent

describe('Measure tool', () => {
  it('two clicks place a ruler with its length label', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    v.pointer.click(0.7, 0.8)
    v.pointer.click(0.9, 0.8)
    expect(v.container.querySelectorAll('.layer-rulers .ruler:not(.preview)')).toHaveLength(1)
    expect(labels(v.container)).toEqual(['200 µm'])
  })

  it('a diagonal ruler also shows dx and dy', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    v.pointer.click(0.7, 0.8)
    v.pointer.click(0.8, 0.9)
    expect(labels(v.container)[0]).toBe('141.4 µmdx 100 µm · dy 100 µm')
  })

  it('after the first click a dashed preview ruler follows the pointer', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    v.pointer.click(0.7, 0.8)
    v.pointer.move(0.75, 0.8)
    expect(v.container.querySelector('.ruler.preview')).not.toBeNull()
    expect(v.container.querySelector('.ruler-label.preview')).toHaveTextContent('50 µm')
  })

  it('snaps to a nearby corner (square marker, "(corner)" in the footer); the magnet toggle turns snapping off', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    v.pointer.move(0.203, 0.597) // 3 um from the pad corner (0.2, 0.6)
    expect(coords(v.container)).toMatch(/^x 200\.00 µm {3}y 600\.00 µm {2}\(corner\)/)
    expect(v.container.querySelector('.measure-cursor.snapped-corner rect')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Snap to vertices and edges' }))
    v.pointer.move(0.203, 0.597)
    expect(coords(v.container)).toMatch(/^x 203\.00 µm {3}y 597\.00 µm/)
    expect(v.container.querySelector('.measure-cursor circle')).not.toBeNull() // free point: circle
  })

  it('snaps to an edge midpoint (triangle) and onto an edge (diamond)', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    v.pointer.move(0.3, 0.603) // above the middle of the pad's top edge
    expect(coords(v.container)).toMatch(/y 600\.00 µm {2}\(edge midpoint\)/)
    v.pointer.move(0.23, 0.603) // above the top edge, away from its middle
    expect(coords(v.container)).toMatch(/x 230\.00 µm {3}y 600\.00 µm {2}\(edge\)/)
  })

  it('Shift constrains the ruler to horizontal / vertical', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    v.pointer.click(0.7, 0.8)
    v.pointer.click(0.9, 0.83, { shiftKey: true })
    expect(labels(v.container)).toEqual(['200 µm'])
  })

  it('Clear rulers is enabled once something is placed and removes all rulers', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    const clear = screen.getByRole('button', { name: 'Clear rulers' })
    expect(clear).toBeDisabled()
    v.pointer.click(0.7, 0.8)
    v.pointer.click(0.9, 0.8)
    expect(clear).toBeEnabled()
    fireEvent.click(clear)
    expect(labels(v.container)).toEqual([])
  })

  it('Esc drops a half-placed ruler (and does not reach the page); the next Esc does', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    v.pointer.click(0.7, 0.8)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(v.onEscape).not.toHaveBeenCalled()
    v.pointer.click(0.9, 0.8) // starts a new ruler rather than finishing the old one
    expect(labels(v.container)).toEqual([])
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(v.onEscape).toHaveBeenCalledTimes(1)
  })

  it('right-click also cancels a half-placed ruler', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    v.pointer.click(0.7, 0.8)
    fireEvent.contextMenu(v.svg)
    v.pointer.click(0.9, 0.8)
    expect(labels(v.container)).toEqual([])
  })

  it('rulers stay on screen with the other tools but are hidden while cutting', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    v.pointer.click(0.7, 0.8)
    v.pointer.click(0.9, 0.8)
    v.rerender({ mode: 'component' })
    expect(labels(v.container)).toEqual(['200 µm'])
    v.rerender({ mode: 'cut' })
    expect(labels(v.container)).toEqual([])
  })

  it('a zero-length ruler (second click on the first point) is dropped', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    v.pointer.click(0.7, 0.8)
    v.pointer.click(0.7, 0.8)
    expect(labels(v.container)).toEqual([])
  })
})

describe('Cut tool (simulation region by cut lines)', () => {
  it('a mostly-horizontal line cuts the chip at the first point\'s y', () => {
    const v = renderViewer(makeDesign(), { mode: 'cut' })
    v.pointer.click(0.2, 0.25)
    v.pointer.click(0.8, 0.27)
    expect(v.onAddCut).toHaveBeenCalledWith('y', expect.closeTo(0.25, 6))
  })

  it('a mostly-vertical line cuts at the first point\'s x', () => {
    const v = renderViewer(makeDesign(), { mode: 'cut' })
    v.pointer.click(0.75, 0.1)
    v.pointer.click(0.76, 0.9)
    expect(v.onAddCut).toHaveBeenCalledWith('x', expect.closeTo(0.75, 6))
  })

  it('while drawing, a preview line spans the whole chip', () => {
    const v = renderViewer(makeDesign(), { mode: 'cut' })
    v.pointer.click(0.2, 0.25)
    v.pointer.move(0.8, 0.26)
    const preview = v.container.querySelector('.layer-cuts line.preview')
    expect(Number(preview.getAttribute('x1'))).toBe(0)
    expect(Number(preview.getAttribute('x2'))).toBe(1)
    expect(Number(preview.getAttribute('y1'))).toBeCloseTo(-0.25)
  })

  it('existing cuts are drawn edge to edge across the chip', () => {
    const v = renderViewer(makeDesign(), { mode: 'component', cuts: { x: [0.5], y: [0.25] } })
    const [vx, hy] = v.container.querySelectorAll('.layer-cuts line')
    expect([vx.getAttribute('x1'), vx.getAttribute('y1'), vx.getAttribute('x2'), vx.getAttribute('y2')]).toEqual(['0.5', '-1', '0.5', '0'])
    expect([hy.getAttribute('x1'), hy.getAttribute('y1'), hy.getAttribute('x2'), hy.getAttribute('y2')]).toEqual(['0', '-0.25', '1', '-0.25'])
  })

  it('pick-piece: hovering highlights the piece between the cuts; clicking reports its rectangle', () => {
    const v = renderViewer(makeDesign(), { mode: 'cut', pickPiece: true, cuts: { x: [0.5], y: [] } })
    expect(v.container.querySelector('.design-viewer')).toHaveClass('picking')
    expect(coords(v.container)).toBe('Click the piece of the chip to keep')
    v.pointer.move(0.7, 0.5)
    const hover = v.container.querySelector('rect.piece-hover')
    expect(hover.getAttribute('x')).toBe('0.5')
    expect(hover.getAttribute('width')).toBe('0.5')
    v.pointer.click(0.7, 0.5)
    expect(v.onPickPiece).toHaveBeenCalledWith([0.5, 0, 1, 1])
    expect(v.onAddCut).not.toHaveBeenCalled()
  })

  it('the region overlay draws the kept (inner) and simulated (outer, with extra ground) rectangles', () => {
    const v = renderViewer(makeDesign(), { regionOverlay: { inner: [0.5, 0, 1, 1], outer: [0.45, 0, 1, 1] } })
    expect(v.container.querySelector('rect.region-inner').getAttribute('x')).toBe('0.5')
    expect(v.container.querySelector('rect.region-outer').getAttribute('width')).toBe('0.55')
  })

  it('footer hint', () => {
    const v = renderViewer(makeDesign(), { mode: 'cut' })
    expect(coords(v.container)).toBe('Click two points to draw a cut line across the chip · Esc cancels')
  })
})

describe('snap toggle and Shift release', () => {
  it('the fine-mesh cut tool has its own snap toggle, on by default', () => {
    renderViewer(makeDesign(), { mode: 'meshcut' })
    const btn = screen.getByRole('button', { name: 'Snap to vertices and edges' })
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-pressed', 'false')
  })

  it('the lumped-line Port tool has a snap toggle too', () => {
    renderViewer(makeDesign(), { mode: 'port', portTool: 'lumped-line' })
    const btn = screen.getByRole('button', { name: 'Snap to vertices and edges' })
    expect(btn).toHaveClass('active')
    fireEvent.click(btn)
    expect(btn).not.toHaveClass('active')
  })

  it('releasing Shift stops constraining the ruler to horizontal / vertical', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    v.pointer.click(0.7, 0.8)
    v.pointer.move(0.75, 0.82, { shiftKey: true })
    expect(v.container.querySelector('.ruler-label.preview')).toHaveTextContent('50 µm')
    fireEvent.keyUp(window, { key: 'Shift' })
    v.pointer.move(0.75, 0.82)
    expect(v.container.querySelector('.ruler-label.preview')).toHaveTextContent(/dx 50 µm · dy 20 µm/)
  })
})
