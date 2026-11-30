// Test harness for DesignViewer in jsdom.
//
// jsdom has no layout: the viewer only draws its <svg> once a ResizeObserver
// reports a size, and it converts pointer positions with the svg's
// getBoundingClientRect(). This harness
//   - installs a ResizeObserver that reports a fixed SIZE x SIZE px box,
//   - stubs getBoundingClientRect / pointer capture on the rendered <svg> only,
//   - converts design (world) coordinates to clientX / clientY using the same
//     view math as the viewer (fitView + worldToScreen from utils/geometry.js).
//
// With the fixtures' 1 mm chip and SIZE = 1120 px the fitted scale is
// 1000 px / mm, i.e. 1 px = 1 um (fitView pads 6 % on each side).
import { fireEvent, render } from '@testing-library/react'
import { expect, vi } from 'vitest'
import DesignViewer from '../components/DesignViewer.jsx'
import { DEFAULT_VISIBILITY } from '../state/designState.js'
import { fitView, worldToScreen } from '../utils/geometry.js'

export const SIZE = 1120

export function installResizeObserver(w = SIZE, h = SIZE) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb) {
        this.cb = cb
      }
      observe() {
        this.cb([{ contentRect: { width: w, height: h } }])
      }
      disconnect() {}
    },
  )
}

// Stub the layout-dependent methods on the viewer's <svg> (not globally).
export function prepareSvg(container, w = SIZE, h = SIZE) {
  const svg = container.querySelector('svg.design-svg')
  if (!svg) throw new Error('viewer <svg> not rendered - is ResizeObserver installed?')
  svg.getBoundingClientRect = () => ({ left: 0, top: 0, right: w, bottom: h, x: 0, y: 0, width: w, height: h })
  svg.setPointerCapture = () => {}
  svg.hasPointerCapture = () => false
  svg.releasePointerCapture = () => {}
  return svg
}

// Pointer helpers in world coordinates. `view` is the viewer's current view
// ({cx, cy, scale}); by default the fitted view of `bounds`.
export function makePointer(svg, bounds = [0, 0, 1, 1], w = SIZE, h = SIZE) {
  const view = fitView(bounds, w, h)
  const at = (x, y) => {
    const { px, py } = worldToScreen(view, w, h, x, y)
    return { clientX: px, clientY: py }
  }
  const base = { pointerId: 1, button: 0 }
  return {
    view,
    at,
    move(x, y, opts = {}, target = svg) {
      fireEvent.pointerMove(target, { ...base, ...at(x, y), ...opts })
    },
    // A click = move there, press, release (no movement: not a pan).
    click(x, y, opts = {}, target = svg) {
      fireEvent.pointerMove(target, { ...base, ...at(x, y), ...opts })
      fireEvent.pointerDown(target, { ...base, ...at(x, y), ...opts })
      fireEvent.pointerUp(target, { ...base, ...at(x, y), ...opts })
    },
    // Press at (x, y), move by (dxPx, dyPx) screen pixels, release.
    drag(x, y, dxPx, dyPx) {
      const p = at(x, y)
      fireEvent.pointerDown(svg, { ...base, ...p })
      fireEvent.pointerMove(svg, { ...base, clientX: p.clientX + dxPx, clientY: p.clientY + dyPx })
      fireEvent.pointerUp(svg, { ...base, clientX: p.clientX + dxPx, clientY: p.clientY + dyPx })
    },
    dblclick() {
      fireEvent.doubleClick(svg)
    },
  }
}

export function viewBoxOf(svg) {
  return svg.getAttribute('viewBox').split(' ').map(Number)
}

// Render DesignViewer with no-op callbacks (all vi.fn, returned for asserts).
// `rerender(props)` re-renders with the merged props (e.g. a new mode).
export function renderViewer(design, props = {}) {
  const handlers = {
    onModeChange: vi.fn(),
    onHover: vi.fn(),
    onSelect: vi.fn(),
    onShapeClick: vi.fn(),
    onEscape: vi.fn(),
    onAddCut: vi.fn(),
    onPickPiece: vi.fn(),
    onJjToolChange: vi.fn(),
    onAddWire: vi.fn(),
    onAddPoint: vi.fn(),
    onAddJjLine: vi.fn(),
    onPickEdge: vi.fn(),
    onAddMeshCut: vi.fn(),
    onPortToolChange: vi.fn(),
    onAddPortLine: vi.fn(),
    onSetCrossSection: vi.fn(),
    onPickPortEdge: vi.fn(),
    onFineMesh: vi.fn(),
    onPortObjectClick: vi.fn(),
  }
  let current = {
    design,
    fitKey: 'k1',
    visibility: { ...DEFAULT_VISIBILITY },
    mode: 'component',
    hovered: null,
    selectedShapes: [],
    ...handlers,
    ...props,
  }
  const utils = render(<DesignViewer {...current} />)
  const svg = prepareSvg(utils.container)
  const pointer = makePointer(svg, design.bounds)
  return {
    ...utils,
    ...handlers,
    svg,
    pointer,
    props: () => current,
    rerender(next) {
      current = { ...current, ...next }
      utils.rerender(<DesignViewer {...current} />)
    },
  }
}

// [[x, y], ...] matcher tolerant to the float round trip through pixels.
export function closePts(pts, digits = 6) {
  return pts.map(([x, y]) => [expect.closeTo(x, digits), expect.closeTo(y, digits)])
}
