import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LayoutCanvas from './LayoutCanvas.jsx'

// The canvas's Select bumps only tool: a click or a box picks bumps and nothing else - not the components, routes, hardstops or
// flux holes under or around them (in X-ray, the other chip's metal is everywhere under the bumps).

const SQUARE = [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]]
const doc = { tool: 'metal', name: 'd', chip: { size_x: 6, size_y: 4 }, instances: [{ id: 'A', component: 'a', params: {}, x: 0, y: 0, rotation: 0, mirror: false }], connections: [] }
const design = { bounds: [-3, -2, 3, 2], chips: [{ name: 'main', bounds: [-3, -2, 3, 2] }], ground: [], shapes: [{ id: 0, component: 'A', element: 'm', subtract: false, helper: false, polygons: [SQUARE] }] }
const instances = { A: { x: 0, y: 0, rotation: 0, ports: [], placed_by: null } }
const fixtures = [
  { id: 'B1', kind: 'bump', shape: 'round', size: 0.02, lx: 0.5, ly: 0.5 },
  { id: 'B2', kind: 'bump', shape: 'round', size: 0.02, lx: 1.5, ly: 1.5 },
  { id: 'H1', kind: 'hardstop', shape: 'square', size: 0.1, lx: 1, ly: 1 },
]

// Stable arrays: the canvas memoizes its marker layer on these, so new ones on every render would hide a stale handler.
const underbumps = []
const fixtureExtras = []

function renderCanvas(props = {}) {
  const handlers = { onSelect: vi.fn(), onPinClick: vi.fn(), onMove: vi.fn(), onSelectFixture: vi.fn(), onSelectMany: vi.fn(), onSelectMarkers: vi.fn() }
  const utils = render(<LayoutCanvas design={design} instances={instances} doc={doc} selected={null} pending={null} fixtures={fixtures} underbumps={underbumps} fixtureExtras={fixtureExtras} {...handlers} {...props} />)
  return { ...handlers, ...utils }
}
const svg = () => screen.getByRole('img', { name: 'Layout preview' })
function client(x, y) {
  const el = document.querySelector('.layout-canvas')
  const [cx, cy, scale] = el.dataset.cam.split(',').map(Number)
  const [w, h] = el.dataset.size.split(',').map(Number)
  return { clientX: w / 2 + (x - cx) * scale, clientY: h / 2 - (y - cy) * scale }
}
const tool = () => screen.queryByRole('button', { name: 'Select bumps only' })
// a box from one point of the chip to another, started by a press on `from` (an element)
function box(from, a, b, extra = {}) {
  fireEvent.mouseDown(from, { ...client(...a), button: 0, ...extra })
  fireEvent.mouseMove(window, { ...client(...b), ...extra })
  fireEvent.mouseUp(window, { ...client(...b), ...extra })
}

beforeEach(() => localStorage.setItem('qudes.layout.grid.v1', JSON.stringify({ show: false, snap: false, spacing: 0.01, unit: 'um' })))
afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('Select bumps only', () => {
  it('is a tool only when there are bumps', () => {
    renderCanvas({ fixtures: fixtures.filter((f) => f.kind !== 'bump') })
    expect(tool()).toBeNull()
    cleanup()
    renderCanvas()
    expect(tool()).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(tool())
    expect(tool()).toHaveAttribute('aria-pressed', 'true')
    expect(document.querySelector('.lc-hint')).toHaveTextContent('Bumps only')
  })

  it('a box over a component, a hardstop and bumps selects the bumps alone, letting go of what was selected', () => {
    const { onSelectMany, onSelectMarkers, onSelect } = renderCanvas()
    fireEvent.click(tool())
    // started on the component's metal: no drag, no pick of it - a box
    box(document.querySelector('[data-component="A"]'), [-0.2, -0.2], [1.9, 1.9])
    expect(onSelect).not.toHaveBeenCalled()
    expect(onSelectMany).toHaveBeenCalledWith([], false)
    expect(onSelectMarkers).toHaveBeenCalledWith(['B1', 'B2'], false)
  })

  it('with Ctrl the bumps are added to the selection', () => {
    const { onSelectMany, onSelectMarkers } = renderCanvas()
    fireEvent.click(tool())
    box(svg(), [0.3, 0.3], [0.7, 0.7], { ctrlKey: true })
    expect(onSelectMany).not.toHaveBeenCalled()
    expect(onSelectMarkers).toHaveBeenCalledWith(['B1'], true)
  })

  it('a click on a bump selects it alone; on a hardstop, nothing', () => {
    const { onSelectFixture, onSelectMany } = renderCanvas()
    fireEvent.click(tool())
    fireEvent.mouseDown(document.querySelector('[data-fixture="H1"]') ?? svg(), { ...client(1, 1), button: 0 })
    fireEvent.mouseUp(window, client(1, 1))
    expect(onSelectFixture).not.toHaveBeenCalledWith('H1', expect.anything())
    fireEvent.mouseDown(document.querySelector('[data-fixture="B1"]'), { ...client(0.5, 0.5), button: 0 })
    fireEvent.mouseUp(window, client(0.5, 0.5))
    expect(onSelectFixture).toHaveBeenCalledWith('B1', false)
    expect(onSelectMany).toHaveBeenCalledWith([], false) // nothing else stays selected
  })

  it('a press on a hardstop is picked while the tool is off, and ignored once it is on, with the markers unchanged', () => {
    const { onSelectFixture } = renderCanvas()
    const press = () => {
      fireEvent.mouseDown(document.querySelector('[data-fixture="H1"]'), { ...client(1, 1), button: 0 })
      fireEvent.mouseUp(window, client(1, 1))
    }
    press()
    expect(onSelectFixture).toHaveBeenCalledWith('H1', false)
    onSelectFixture.mockClear()
    fireEvent.click(tool())
    press()
    expect(onSelectFixture).not.toHaveBeenCalledWith('H1', expect.anything())
    fireEvent.click(tool())
    press()
    expect(onSelectFixture).toHaveBeenCalledWith('H1', false)
  })

  it('a press on a marker while a bump is being placed is a placement click, not a pick', () => {
    const { onSelectFixture, rerender } = renderCanvas()
    const props = { design, instances, doc, selected: null, pending: null, fixtures, underbumps, fixtureExtras, onSelectFixture, onSelectMany: vi.fn(), onSelectMarkers: vi.fn(), onSelect: vi.fn(), onMove: vi.fn(), onPinClick: vi.fn() }
    rerender(<LayoutCanvas {...props} placing="bump" placeMode="single" checkPlace={() => null} onPlaceFixture={vi.fn()} />)
    fireEvent.mouseDown(document.querySelector('[data-fixture="B1"]'), { ...client(0.5, 0.5), button: 0 })
    fireEvent.mouseUp(window, client(0.5, 0.5))
    expect(onSelectFixture).not.toHaveBeenCalledWith('B1', expect.anything())
  })

  it('off, a box picks the component and every marker', () => {
    const { onSelectMany, onSelectMarkers } = renderCanvas()
    box(svg(), [-0.2, -0.2], [1.9, 1.9], { shiftKey: true })
    expect(onSelectMany).toHaveBeenCalledWith(['A'], true)
    expect(onSelectMarkers).toHaveBeenCalledWith(['B1', 'B2', 'H1'], true)
  })
})
