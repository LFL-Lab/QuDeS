import { fireEvent, render, screen } from '@testing-library/react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import GdsCanvas from './GdsCanvas.jsx'
import { fitTransform, toScreen } from '../gdsfab/geometry.js'

// jsdom has no PointerEvent and no layout: a MouseEvent subclass carries the coordinates, the element size is faked
// as 600 x 400, and a click position is computed with the same fit the canvas applies.
beforeAll(() => {
  window.PointerEvent = class extends MouseEvent {}
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 600 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 })
})

const rect = (i, x0, y0, x1, y1) => ({ i, k: 'box', hull: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], holes: [] })
const view = {
  cell: 'TOP', bbox: [0, 0, 100, 100],
  shapes: { '1/0': [rect(0, 0, 0, 40, 40), rect(1, 60, 60, 100, 100)] },
  context: {}, instances: [], truncated: false,
}
const layers = [{ key: '1/0', color: '#e6194b' }]
const T = fitTransform(view.bbox, 600, 400)
const at = (x, y) => {
  const [px, py] = toScreen(T, x, y)
  return { clientX: px, clientY: py }
}

let h
const mount = (props = {}) => {
  h = { onSelect: vi.fn(), onMove: vi.fn(), onDraw: vi.fn(), onPlace: vi.fn(), onDelete: vi.fn(), onCursor: vi.fn() }
  return render(
    <GdsCanvas view={view} layers={layers} visible={{}} selection={[]} tool="select" grid={0} fit={{ id: 1, box: view.bbox }} {...h} {...props} />,
  )
}
const canvas = () => screen.getByLabelText('Layout canvas')

beforeEach(() => {
  HTMLCanvasElement.prototype.getContext = () => null // the drawing itself is not under test here
  HTMLCanvasElement.prototype.setPointerCapture = () => {}
  HTMLCanvasElement.prototype.releasePointerCapture = () => {}
})

describe('select tool', () => {
  it('a click on a shape selects it, a click on nothing clears the selection', () => {
    mount({ selection: [{ layer: '1/0', i: 1 }] })
    fireEvent.pointerDown(canvas(), { button: 0, ...at(20, 20) })
    expect(h.onSelect).toHaveBeenLastCalledWith([{ layer: '1/0', i: 0 }])
    fireEvent.pointerUp(canvas(), { button: 0, ...at(20, 20) })
    fireEvent.pointerDown(canvas(), { button: 0, ...at(50, 50) }) // between the two rectangles
    expect(h.onSelect).toHaveBeenLastCalledWith([])
  })

  it('Shift-click adds to the selection, and takes an already selected shape out', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    fireEvent.pointerDown(canvas(), { button: 0, shiftKey: true, ...at(80, 80) })
    expect(h.onSelect).toHaveBeenLastCalledWith([{ layer: '1/0', i: 0 }, { layer: '1/0', i: 1 }])
    fireEvent.pointerDown(canvas(), { button: 0, shiftKey: true, ...at(20, 20) })
    expect(h.onSelect).toHaveBeenLastCalledWith([])
  })

  it('dragging a box selects what it touches', () => {
    mount()
    fireEvent.pointerDown(canvas(), { button: 0, ...at(-10, -10) })
    fireEvent.pointerMove(canvas(), at(110, 110))
    fireEvent.pointerUp(canvas(), { button: 0, ...at(110, 110) })
    expect(h.onSelect).toHaveBeenLastCalledWith([{ layer: '1/0', i: 0 }, { layer: '1/0', i: 1 }])
  })

  it('dragging a selected shape reports the move (Ctrl copies)', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    fireEvent.pointerDown(canvas(), { button: 0, ...at(20, 20) })
    fireEvent.pointerMove(canvas(), at(30, 25))
    fireEvent.pointerUp(canvas(), { button: 0, ...at(30, 25) })
    const [dx, dy, copy] = h.onMove.mock.calls[0]
    expect(dx).toBeCloseTo(10, 0)
    expect(dy).toBeCloseTo(5, 0)
    expect(copy).toBeFalsy()
  })

  it('a hidden layer cannot be picked', () => {
    mount({ visible: { '1/0': false } })
    fireEvent.pointerDown(canvas(), { button: 0, ...at(20, 20) })
    expect(h.onSelect).not.toHaveBeenCalledWith([{ layer: '1/0', i: 0 }])
  })

  it('Delete removes the selection', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    fireEvent.keyDown(screen.getByTestId('gds-canvas'), { key: 'Delete' })
    expect(h.onDelete).toHaveBeenCalled()
  })
})

describe('drawing tools', () => {
  it('rectangle: press, drag, release draws a box with the snapped corners', () => {
    mount({ tool: 'rect', grid: 5 })
    fireEvent.pointerDown(canvas(), { button: 0, ...at(11, 11) })
    fireEvent.pointerMove(canvas(), at(31, 21))
    fireEvent.pointerUp(canvas(), { button: 0, ...at(31, 21) })
    const [kind, pts] = h.onDraw.mock.calls[0]
    expect(kind).toBe('box')
    expect(pts.flat().map((v) => Math.round(v))).toEqual([10, 10, 30, 20])
  })

  it('polygon: clicks add corners, Enter finishes; fewer than 3 corners draws nothing; Escape cancels', () => {
    mount({ tool: 'polygon' })
    const el = screen.getByTestId('gds-canvas')
    for (const p of [[10, 10], [50, 10]]) fireEvent.pointerDown(canvas(), { button: 0, ...at(...p) })
    fireEvent.keyDown(el, { key: 'Enter' })
    expect(h.onDraw).not.toHaveBeenCalled()
    for (const p of [[10, 10], [50, 10], [30, 40]]) fireEvent.pointerDown(canvas(), { button: 0, ...at(...p) })
    expect(screen.getByText(/Enter or double-click to finish/)).toBeInTheDocument()
    fireEvent.keyDown(el, { key: 'Enter' })
    expect(h.onDraw).toHaveBeenCalledTimes(1)
    expect(h.onDraw.mock.calls[0][0]).toBe('polygon')
    expect(h.onDraw.mock.calls[0][1]).toHaveLength(3)
    fireEvent.pointerDown(canvas(), { button: 0, ...at(10, 10) })
    fireEvent.keyDown(el, { key: 'Escape' })
    expect(screen.queryByText(/Enter or double-click/)).toBeNull()
  })

  it('a double-click finishes a path (the repeated last point is dropped) with its width', () => {
    mount({ tool: 'path', pathWidth: 3 })
    for (const p of [[10, 10], [50, 10], [50, 10]]) fireEvent.pointerDown(canvas(), { button: 0, ...at(...p) })
    fireEvent.doubleClick(canvas())
    const [kind, pts, width] = h.onDraw.mock.calls[0]
    expect([kind, pts.length, width]).toEqual(['path', 2, 3])
  })

  it('text and instance tools report the clicked point', () => {
    const { unmount } = mount({ tool: 'text' })
    fireEvent.pointerDown(canvas(), { button: 0, ...at(40, 40) })
    expect(h.onDraw).toHaveBeenCalledWith('text', [[expect.closeTo(40, 0), expect.closeTo(40, 0)]])
    unmount()
    mount({ tool: 'instance' })
    fireEvent.pointerDown(canvas(), { button: 0, ...at(40, 40) })
    expect(h.onPlace).toHaveBeenCalled()
  })
})

describe('view', () => {
  it('reports the cursor position in um and zooms with the wheel without throwing', () => {
    mount()
    fireEvent.pointerMove(canvas(), at(25, 75))
    const p = h.onCursor.mock.calls.at(-1)[0]
    expect([Math.round(p[0]), Math.round(p[1])]).toEqual([25, 75])
    expect(fireEvent.wheel(canvas(), { deltaY: -100, ...at(25, 75) })).toBe(false) // default prevented: the page does not scroll
  })
})
