// DesignViewer: the select tool (Object / Metal / Gap), hover + tooltip,
// pan / zoom / fit, the toolbar and keyboard shortcuts, and Esc.
//
// How the viewer reports a click: it never talks to the backend itself. The
// Design page passes callbacks - onSelect(componentName | null, additive) in
// Object mode, onShapeClick(shapeId | null, additive) in Metal / Gap mode,
// onModeChange(mode) for tool buttons and shortcuts, onEscape() for Esc.
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeDesign } from '../test-utils/designFixtures.js'
import { SIZE, installResizeObserver, renderViewer, viewBoxOf } from '../test-utils/viewerHarness.jsx'

beforeEach(() => installResizeObserver())
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const path = (container, id) => container.querySelector(`.layer-metal [data-shape="${id}"], .layer-cutouts [data-shape="${id}"], .layer-junctions [data-shape="${id}"]`)
const idsIn = (container, selector) =>
  [...container.querySelectorAll(`${selector} [data-shape]`)].map((el) => Number(el.getAttribute('data-shape')))

describe('Object mode (select whole components)', () => {
  it('clicking any shape of a component selects that component, not additive', () => {
    const v = renderViewer(makeDesign())
    v.pointer.click(0.3, 0.5, {}, path(v.container, 0)) // Q1's pad
    expect(v.onSelect).toHaveBeenCalledWith('Q1', false)
  })

  it('Ctrl+click and Shift+click are additive (multi-select for a region / fine mesh)', () => {
    const v = renderViewer(makeDesign())
    v.pointer.click(0.7, 0.5, { ctrlKey: true }, path(v.container, 2))
    expect(v.onSelect).toHaveBeenLastCalledWith('TL', true)
    v.pointer.click(0.7, 0.5, { shiftKey: true }, path(v.container, 2))
    expect(v.onSelect).toHaveBeenLastCalledWith('TL', true)
  })

  it('clicking empty canvas reports null (the page clears the selection)', () => {
    const v = renderViewer(makeDesign())
    v.pointer.click(0.8, 0.85)
    expect(v.onSelect).toHaveBeenCalledWith(null, false)
  })

  it('hovering reports the component under the pointer; the hovered one is outlined and named in a tooltip', () => {
    const v = renderViewer(makeDesign())
    v.pointer.move(0.3, 0.5, {}, path(v.container, 0))
    expect(v.onHover).toHaveBeenCalledWith('Q1')
    // The page feeds `hovered` back in.
    v.rerender({ hovered: 'Q1' })
    expect(idsIn(v.container, '.overlay-hovered').sort()).toEqual([0, 1, 4, 5])
    const tip = v.container.querySelector('.viewer-tooltip')
    expect(tip).toHaveTextContent('Q1')
    expect(tip).toHaveTextContent('TransmonPocket')
  })

  it('selected components are drawn in the selection overlay (all their shapes); hover does not double-draw them', () => {
    const v = renderViewer(makeDesign(), { selectedComponents: ['Q1'], hovered: 'Q1' })
    expect(idsIn(v.container, '.overlay-selected').sort()).toEqual([0, 1, 4, 5])
    expect(v.container.querySelector('.overlay-hovered')).toBeNull()
  })

  it('leaving the canvas clears the hover', () => {
    const v = renderViewer(makeDesign())
    v.pointer.move(0.3, 0.5, {}, path(v.container, 0))
    v.rerender({ hovered: 'Q1' })
    fireEvent.pointerLeave(v.svg)
    expect(v.onHover).toHaveBeenLastCalledWith(null)
  })
})

describe('Metal / Gap mode (select individual shapes)', () => {
  it('Metal mode: clicking a metal shape reports its shape id', () => {
    const v = renderViewer(makeDesign(), { mode: 'metal' })
    v.pointer.click(0.3, 0.42, {}, path(v.container, 0))
    expect(v.onShapeClick).toHaveBeenCalledWith(0, false)
    v.pointer.click(0.7, 0.5, { ctrlKey: true }, path(v.container, 2))
    expect(v.onShapeClick).toHaveBeenLastCalledWith(2, true)
  })

  it('Metal mode: a click that lands on a gap (cutout) picks nothing', () => {
    // Gaps sit under the metal as hit-only paths; in Metal mode they must not be picked.
    const v = renderViewer(makeDesign(), { mode: 'metal' })
    v.pointer.click(0.15, 0.35, {}, path(v.container, 1))
    expect(v.onShapeClick).toHaveBeenCalledWith(null, false)
  })

  it('Gap mode: picks cutouts only - clicking the pad inside the pocket picks nothing', () => {
    const v = renderViewer(makeDesign(), { mode: 'gap' })
    v.pointer.click(0.15, 0.35, {}, path(v.container, 1))
    expect(v.onShapeClick).toHaveBeenLastCalledWith(1, false)
    v.pointer.click(0.3, 0.42, {}, path(v.container, 0))
    expect(v.onShapeClick).toHaveBeenLastCalledWith(null, false)
  })

  it('clicking the same spot again cycles to the shape underneath (like KLayout)', () => {
    // The Qiskit Metal junction (id 4) is drawn over the pad (id 0); the pocket (1) is a gap.
    const d = makeDesign()
    const v = renderViewer(d, { mode: 'metal' })
    const stack = [path(v.container, 4), path(v.container, 0), path(v.container, 1)]
    document.elementsFromPoint = vi.fn(() => stack)
    try {
      v.pointer.click(0.3, 0.5, {}, stack[0])
      expect(v.onShapeClick).toHaveBeenLastCalledWith(4, false) // top-most first
      v.rerender({ selectedShapes: [4] })
      v.pointer.click(0.3, 0.5, {}, stack[0])
      expect(v.onShapeClick).toHaveBeenLastCalledWith(0, false) // then the pad underneath (the gap is skipped)
      v.rerender({ selectedShapes: [0] })
      v.pointer.click(0.3, 0.5, {}, stack[0])
      expect(v.onShapeClick).toHaveBeenLastCalledWith(4, false) // and around again
    } finally {
      delete document.elementsFromPoint
    }
  })

  it('hovering a shape outlines it and shows "component · element" and "layer · kind"', () => {
    const v = renderViewer(makeDesign(), { mode: 'metal' })
    v.pointer.move(0.3, 0.42, {}, path(v.container, 0))
    expect(idsIn(v.container, '.overlay-hovered')).toEqual([0])
    const tip = v.container.querySelector('.viewer-tooltip')
    expect(tip).toHaveTextContent('Q1 · pad')
    expect(tip).toHaveTextContent('layer 1 · poly')
  })

  it('a hovered gap is drawn under the metal layer (only the gap lights up), and its tooltip says cutout', () => {
    const v = renderViewer(makeDesign(), { mode: 'gap' })
    v.pointer.move(0.15, 0.35, {}, path(v.container, 1))
    const hovered = v.container.querySelector('.overlay-hovered')
    const metal = v.container.querySelector('.layer-metal')
    expect(hovered.compareDocumentPosition(metal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(v.container.querySelector('.viewer-tooltip')).toHaveTextContent('layer 1 · cutout')
  })

  it('selected shapes: gaps are highlighted under the metal, metal on top of it', () => {
    const v = renderViewer(makeDesign(), { mode: 'metal', selectedShapes: [1, 0] })
    const [gapOverlay, metalOverlay] = v.container.querySelectorAll('.overlay-selected')
    const metal = v.container.querySelector('.layer-metal')
    expect(idsIn(v.container, '.overlay-selected')).toEqual([1, 0])
    expect(gapOverlay.compareDocumentPosition(metal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(metalOverlay.compareDocumentPosition(metal) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
  })

  it('a selected shape is not also drawn as hovered', () => {
    const v = renderViewer(makeDesign(), { mode: 'metal', selectedShapes: [0] })
    v.pointer.move(0.3, 0.42, {}, path(v.container, 0))
    expect(v.container.querySelector('.overlay-hovered')).toBeNull()
  })

  it('selected shapes are not shown in Object mode (that mode shows components)', () => {
    const v = renderViewer(makeDesign(), { mode: 'component', selectedShapes: [0] })
    expect(v.container.querySelector('.overlay-selected')).toBeNull()
  })
})

describe('pan, zoom and fit', () => {
  // Fitted: 1 mm chip + 6 % padding each side in a 1120 px box = 1000 px/mm.
  it('fits the design bounds on first render', () => {
    const v = renderViewer(makeDesign())
    const [x, y, w, h] = viewBoxOf(v.svg)
    expect(x).toBeCloseTo(-0.06)
    expect(y).toBeCloseTo(-1.06) // svg y is -world y
    expect(w).toBeCloseTo(1.12)
    expect(h).toBeCloseTo(1.12)
  })

  it('dragging pans the view and is not a click (nothing gets selected)', () => {
    const v = renderViewer(makeDesign())
    v.pointer.drag(0.8, 0.85, 100, 0) // 100 px right = 0.1 mm
    expect(viewBoxOf(v.svg)[0]).toBeCloseTo(-0.16)
    expect(v.onSelect).not.toHaveBeenCalled()
  })

  it('a movement under the 4 px drag threshold still counts as a click', () => {
    const v = renderViewer(makeDesign())
    v.pointer.drag(0.8, 0.85, 3, 0)
    expect(v.onSelect).toHaveBeenCalledWith(null, false)
    expect(viewBoxOf(v.svg)[0]).toBeCloseTo(-0.06)
  })

  it('the mouse wheel zooms around the pointer', () => {
    const v = renderViewer(makeDesign())
    fireEvent.wheel(v.svg, { deltaY: -200, clientX: SIZE / 2, clientY: SIZE / 2 })
    const [, , w] = viewBoxOf(v.svg)
    expect(w).toBeCloseTo(1.12 / Math.exp(200 * 0.0015))
  })

  it('zoom buttons zoom by 1.5x about the center; Fit design (and double-click) refits', () => {
    const v = renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(viewBoxOf(v.svg)[2]).toBeCloseTo(1.12 / 1.5)
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    expect(viewBoxOf(v.svg)[2]).toBeCloseTo(1.12 * 1.5)
    fireEvent.click(screen.getByRole('button', { name: 'Fit design' }))
    expect(viewBoxOf(v.svg)[2]).toBeCloseTo(1.12)
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    fireEvent.doubleClick(v.svg)
    expect(viewBoxOf(v.svg)[2]).toBeCloseTo(1.12)
  })

  it('double-click does not refit in the measure tool (it would fight with placing points)', () => {
    const v = renderViewer(makeDesign(), { mode: 'measure' })
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    fireEvent.doubleClick(v.svg)
    expect(viewBoxOf(v.svg)[2]).toBeCloseTo(1.12 / 1.5)
  })

  it('`focus` (Zoom to a component / selection) fits those bounds with more padding', () => {
    const v = renderViewer(makeDesign())
    v.rerender({ focus: { bounds: [0.2, 0.4, 0.4, 0.6] } })
    // padding 0.35: 0.2 mm * 1.7 fills the box
    expect(viewBoxOf(v.svg)[2]).toBeCloseTo(0.34)
  })

  it('an edited design with the same fitKey keeps the pan/zoom; a new fitKey (new script / region) refits', () => {
    const v = renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    v.rerender({ design: makeDesign({ shapes: makeDesign().shapes.slice(0, 3) }) })
    expect(viewBoxOf(v.svg)[2]).toBeCloseTo(1.12 / 1.5)
    v.rerender({ fitKey: 'k2' })
    expect(viewBoxOf(v.svg)[2]).toBeCloseTo(1.12)
  })

  it('shows a scale bar and the cursor position in the footer', () => {
    const v = renderViewer(makeDesign())
    // 120 px max at 1000 px/mm -> 0.1 mm bar
    expect(screen.getByLabelText('Scale bar')).toHaveTextContent('100 µm')
    v.pointer.move(0.7, 0.8)
    expect(v.container.querySelector('.viewer-coords')).toHaveTextContent('x 700.00 µm y 800.00 µm')
  })
})

describe('toolbar', () => {
  it.each([
    ['Measure (hold Shift for horizontal/vertical)', 'measure'],
    ['Cut chip', 'cut'],
    ['Junctions', 'junction'],
    ['Open end', 'open'],
    ['Ports', 'port'],
  ])('the "%s" button switches to mode %s', (name, mode) => {
    const v = renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name }))
    expect(v.onModeChange).toHaveBeenCalledWith(mode)
  })

  it('the active tool button is pressed', () => {
    renderViewer(makeDesign(), { mode: 'port' })
    expect(screen.getByRole('button', { name: 'Ports' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Junctions' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('select split button: the caret opens Object / Metal / Gap / Port; picking one switches mode and closes the menu', () => {
    const v = renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Choose what the select tool picks' }))
    const items = screen.getAllByRole('menuitemradio')
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining('Object'),
      expect.stringContaining('Metal'),
      expect.stringContaining('Gap'),
      expect.stringContaining('Port'),
    ])
    expect(items[0]).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(items[2])
    expect(v.onModeChange).toHaveBeenCalledWith('gap')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('the select main button remembers the last select kind (Metal) after using another tool', () => {
    const v = renderViewer(makeDesign(), { mode: 'metal' })
    v.rerender({ mode: 'measure' })
    const main = screen.getByRole('button', { name: 'Select Metal' })
    expect(main).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(main)
    expect(v.onModeChange).toHaveBeenCalledWith('metal')
  })

  it('a pointer-down outside the select menu closes it', () => {
    renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Choose what the select tool picks' }))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('keyboard', () => {
  it.each([
    ['1', 'component'],
    ['2', 'metal'],
    ['3', 'gap'],
    ['4', 'portobj'],
    ['m', 'measure'],
    ['C', 'cut'],
    ['j', 'junction'],
    ['o', 'open'],
    ['P', 'port'],
  ])('key %s switches to %s', (key, mode) => {
    const v = renderViewer(makeDesign())
    fireEvent.keyDown(window, { key })
    expect(v.onModeChange).toHaveBeenCalledWith(mode)
  })

  it('shortcuts are ignored while typing in an input, and with Ctrl/Alt held (Ctrl+C etc.)', () => {
    const v = renderViewer(makeDesign())
    const input = document.createElement('input')
    document.body.appendChild(input)
    fireEvent.keyDown(input, { key: 'p' })
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'm', altKey: true })
    expect(v.onModeChange).not.toHaveBeenCalled()
    input.remove()
  })

  it('Esc calls onEscape (the page clears selections and ends sub-tools)', () => {
    const v = renderViewer(makeDesign())
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(v.onEscape).toHaveBeenCalledTimes(1)
  })

  it('Esc first closes an open select menu instead', () => {
    const v = renderViewer(makeDesign())
    fireEvent.click(screen.getByRole('button', { name: 'Choose what the select tool picks' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(v.onEscape).not.toHaveBeenCalled()
  })

  it('footer hint describes the current select mode', () => {
    const v = renderViewer(makeDesign())
    const coords = () => v.container.querySelector('.viewer-coords')
    expect(coords()).toHaveTextContent('Drag to pan · scroll to zoom · click to select')
    v.rerender({ mode: 'metal' })
    expect(coords()).toHaveTextContent(/Click a metal shape \(click again for the one underneath\)/)
    v.rerender({ mode: 'gap' })
    expect(coords()).toHaveTextContent(/Click a gap region/)
  })
})
