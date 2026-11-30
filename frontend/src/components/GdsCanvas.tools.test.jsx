import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import GdsCanvas from './GdsCanvas.jsx'
import { fitTransform, toScreen } from '../gdsfab/geometry.js'

// GdsCanvas is the drawing area of the GDS 4 Fab page (a KLayout-like editor). It is a <canvas> that
//  - draws the cell being edited: a grid, the x / y axes through the origin, every shape of every visible layer in the
//    layer's color (shapes of the edited cell filled at 55 % opacity, shapes of placed child cells - `view.context` -
//    at 30 %), text labels, instances as dashed frames with the cell name ("PAD [2x3]" for an array), DRC violation
//    markers (red for errors, amber for warnings, with a ring that grows for the focused one), whatever is being drawn
//    or dragged, and a scale bar ("50 um");
//  - turns the pointer into editing intents, which it only REPORTS through callbacks (onSelect, onMove, onDraw, onPlace,
//    onDelete, onCursor); the page sends the edit to the backend and passes in a new `view`.
// View transform: world coordinates are um with y up; `fit` ({id, box}) fits the box into the canvas once per new id.
// The middle or right button - or the left button with Space held - pans; the wheel zooms by 1.25 / 0.8 about the cursor.
// Tools: select (click, Shift-click toggles, drag a box, drag a selection to move, Ctrl copies), rect (press-drag-release),
// polygon / path (click points, Enter or double-click finishes, Escape cancels), text and instance (one click places).
// Points snap to `grid` um (0 = no snapping). Keys typed into form fields are ignored.
//
// GdsCanvas.test.jsx covers the basic pointer flows; this file adds the drawing itself (with a recording 2D context),
// panning / zooming / fitting, and the edge cases of each tool.

beforeAll(() => {
  window.PointerEvent = class extends MouseEvent {}
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 600 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 })
})

// A 2D context that records every call with the style in force at that moment.
let calls
function recordingContext() {
  const state = {}
  return new Proxy(state, {
    get(t, k) {
      if (k in t) return t[k]
      return (...args) => {
        calls.push({ fn: k, args, strokeStyle: t.strokeStyle, fillStyle: t.fillStyle, lineWidth: t.lineWidth, globalAlpha: t.globalAlpha, font: t.font })
      }
    },
    set(t, k, v) {
      t[k] = v
      return true
    },
  })
}
// The calls of the most recent full redraw (each redraw starts with clearRect).
const frame = () => calls.slice(calls.map((c) => c.fn).lastIndexOf('clearRect'))
const of = (fn) => frame().filter((c) => c.fn === fn)

beforeEach(() => {
  calls = []
  HTMLCanvasElement.prototype.getContext = () => recordingContext()
  HTMLCanvasElement.prototype.setPointerCapture = () => {}
  HTMLCanvasElement.prototype.releasePointerCapture = () => {}
})
afterEach(() => vi.restoreAllMocks())

const rect = (i, x0, y0, x1, y1, holes = []) => ({ i, k: 'box', hull: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], holes })
const VIEW = {
  cell: 'TOP', bbox: [0, 0, 100, 100],
  shapes: { '1/0': [rect(0, 0, 0, 40, 40), rect(1, 60, 60, 100, 100)] },
  context: {}, instances: [], truncated: false,
}
const EMPTY = { cell: 'TOP', bbox: [0, 0, 100, 100], shapes: {}, context: {}, instances: [] }
const LAYERS = [{ key: '1/0', color: '#e6194b' }, { key: '2/0', color: '#3cb44b' }]
// The fit of [0,0,100,100] into 600 x 400 with 24 px padding: 3.52 px per um, origin at (124, 376).
const T = fitTransform([0, 0, 100, 100], 600, 400)
const at = (x, y) => {
  const [px, py] = toScreen(T, x, y)
  return { clientX: px, clientY: py }
}

let h
const props = (over = {}) => ({
  view: VIEW, layers: LAYERS, visible: {}, selection: [], tool: 'select', grid: 0, fit: { id: 1, box: [0, 0, 100, 100] }, ...h, ...over,
})
const mount = (over = {}) => {
  h = { onSelect: vi.fn(), onMove: vi.fn(), onDraw: vi.fn(), onPlace: vi.fn(), onDelete: vi.fn(), onCursor: vi.fn() }
  const r = render(<GdsCanvas {...props(over)} />)
  return { ...r, again: (more) => r.rerender(<GdsCanvas {...props({ ...over, ...more })} />) }
}
const canvas = () => screen.getByLabelText('Layout canvas')
const wrap = () => screen.getByTestId('gds-canvas')
const down = (p, extra = {}) => fireEvent.pointerDown(canvas(), { button: 0, ...p, ...extra })
const moveTo = (p) => fireEvent.pointerMove(canvas(), p)
const up = (p, extra = {}) => fireEvent.pointerUp(canvas(), { button: 0, ...p, ...extra })
const lastCursor = () => h.onCursor.mock.calls.at(-1)[0]

describe('drawing the layout', () => {
  it('fits the requested box: 3.52 px per um puts the world origin at (124, 376) of a 600 x 400 canvas', () => {
    expect(T).toEqual({ scale: 3.52, ox: 124, oy: 376 })
    mount()
    expect(canvas().style.width).toBe('600px')
    expect(canvas().style.height).toBe('400px')
  })

  it('fills the shapes of the edited cell in their layer color at 55 % opacity, even-odd so holes stay open', () => {
    mount()
    const fills = of('fill')
    expect(fills).toHaveLength(2)
    for (const f of fills) {
      expect(f.args).toEqual(['evenodd'])
      expect(f.fillStyle).toBe('#e6194b')
      expect(f.globalAlpha).toBe(0.55)
    }
    // the outline is in the layer color, one pixel wide
    const strokes = of('stroke').filter((s) => s.strokeStyle === '#e6194b')
    expect(strokes).toHaveLength(2)
    expect(strokes.every((s) => s.lineWidth === 1)).toBe(true)
  })

  it('draws the holes of a shape as extra closed rings of the same path', () => {
    mount({ view: { ...EMPTY, shapes: { '1/0': [rect(0, 0, 0, 100, 100, [[[40, 40], [60, 40], [60, 60], [40, 60]]])] } } })
    // the hull and the hole both start with a moveTo at their first corner
    const starts = of('moveTo').map((c) => c.args)
    expect(starts).toContainEqual(toScreen(T, 0, 0))
    expect(starts).toContainEqual(toScreen(T, 40, 40))
  })

  it('draws the shapes of placed cells (the context) fainter, at 30 % opacity', () => {
    mount({ view: { ...EMPTY, context: { '2/0': [rect(0, 0, 0, 10, 10)] } } })
    const [f] = of('fill')
    expect(f.fillStyle).toBe('#3cb44b')
    expect(f.globalAlpha).toBe(0.3)
  })

  it('a layer without a color is gray; a hidden layer is not drawn at all', () => {
    mount({ view: { ...EMPTY, shapes: { '9/0': [rect(0, 0, 0, 10, 10)], '1/0': [rect(0, 20, 20, 30, 30)] } }, visible: { '1/0': false } })
    const fills = of('fill')
    expect(fills).toHaveLength(1)
    expect(fills[0].fillStyle).toBe('#888')
  })

  it('a selected shape is outlined in the accent color, two pixels wide', () => {
    mount({ selection: [{ layer: '1/0', i: 1 }] })
    const sel = of('stroke').filter((s) => s.strokeStyle === '#2f6fed' && s.lineWidth === 2)
    expect(sel).toHaveLength(1)
  })

  it('text labels are written at their anchor, the font sized by the zoom but kept between 9 and 40 px', () => {
    const text = (i, s, size) => ({ i, k: 'text', text: s, x: 10, y: 10, size })
    mount({
      view: { ...EMPTY, shapes: { '1/0': [text(0, 'Q1', 5), text(1, 'BIG', 100), text(2, 'tiny', 1)] } },
      selection: [{ layer: '1/0', i: 0 }],
    })
    const texts = of('fillText').filter((c) => ['Q1', 'BIG', 'tiny'].includes(c.args[0]))
    expect(texts.map((c) => [c.args[0], c.font])).toEqual([
      ['Q1', '17.6px sans-serif'], // 5 um x 3.52 px/um
      ['BIG', '40px sans-serif'],
      ['tiny', '9px sans-serif'],
    ])
    expect(texts[0].args.slice(1)).toEqual(toScreen(T, 10, 10))
    expect(texts[0].fillStyle).toBe('#e6194b')
    // a selected label gets a small accent frame
    expect(of('strokeRect').some((c) => c.strokeStyle === '#2f6fed')).toBe(true)
  })

  it('instances are dashed frames labeled with the cell name, arrays with their size; a selected one in the accent color', () => {
    mount({
      view: {
        ...EMPTY,
        instances: [
          { i: 0, cell: 'PAD', bbox: [0, 0, 20, 20] },
          { i: 1, cell: 'JJ', bbox: [50, 50, 70, 70], array: { na: 2, nb: 3 } },
          { i: 2, cell: 'NOBOX' }, // no bounding box: nothing to draw
        ],
      },
      selection: [{ inst: 1 }],
    })
    const labels = of('fillText').map((c) => c.args[0])
    expect(labels).toContain('PAD')
    expect(labels).toContain('JJ [2x3]')
    expect(labels).not.toContain('NOBOX')
    expect(of('setLineDash').filter((c) => c.args[0].length === 2 && c.args[0][0] === 5)).toHaveLength(2)
    const frames = of('strokeRect')
    const [x0, y1] = toScreen(T, 0, 0)
    const [x1, y0] = toScreen(T, 20, 20)
    expect(frames[0].args).toEqual([x0, y0, x1 - x0, y1 - y0])
    expect(frames[0].strokeStyle).toBe('#5b6270') // the muted color
    expect(frames[1].strokeStyle).toBe('#2f6fed')
    expect(frames[1].lineWidth).toBe(2)
  })

  it('DRC markers: red for an error, amber for a warning, the area filled, the edges drawn, a ring bigger for the focused one', () => {
    const err = { severity: 'error', bbox: [0, 0, 10, 10], poly: [[0, 0], [10, 0], [10, 10]], edges: [[[0, 0], [10, 0]]] }
    const warn = { severity: 'warning', bbox: [40, 40, 60, 60], poly: [], edges: [] }
    mount({ view: EMPTY, markers: [err, warn], focusMarker: warn })
    const arcs = of('arc')
    expect(arcs).toHaveLength(2)
    expect(arcs[0].args.slice(0, 3)).toEqual([...toScreen(T, 5, 5), 8])
    expect(arcs[0].strokeStyle).toBe('#ff3b30')
    expect(arcs[0].lineWidth).toBe(1.5)
    expect(arcs[1].args.slice(0, 3)).toEqual([...toScreen(T, 50, 50), 14])
    expect(arcs[1].strokeStyle).toBe('#e0a100')
    expect(arcs[1].lineWidth).toBe(2.5)
    // only the error has an area (3 corners or more): filled at 35 %
    const fills = of('fill')
    expect(fills).toHaveLength(1)
    expect(fills[0].globalAlpha).toBe(0.35)
    expect(fills[0].fillStyle).toBe('#ff3b30')
  })

  it('a scale bar of a round length sits at the lower left (50 um at this zoom)', () => {
    mount({ view: EMPTY })
    const bar = of('fillText').find((c) => / um$/.test(c.args[0]))
    expect(bar.args).toEqual(['50 um', 12, 380])
    expect(of('lineTo')).toContainEqual(expect.objectContaining({ args: [12 + 50 * 3.52, 386] }))
  })

  it('takes its colors from the theme when it defines them', () => {
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ getPropertyValue: (n) => (n === '--color-accent' ? ' #abcdef ' : '') })
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    expect(of('stroke').some((s) => s.strokeStyle === '#abcdef' && s.lineWidth === 2)).toBe(true)
  })

  it('a theme that cannot be read falls back to the built-in colors', () => {
    vi.spyOn(window, 'getComputedStyle').mockImplementation(() => { throw new Error('no styles') })
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    expect(of('stroke').some((s) => s.strokeStyle === '#2f6fed' && s.lineWidth === 2)).toBe(true)
  })
})

describe('what is being drawn or dragged', () => {
  it('a rectangle being dragged is shown filled at 15 % with a solid outline', () => {
    mount({ tool: 'rect', view: EMPTY })
    down(at(10, 10))
    moveTo(at(30, 20))
    const r = of('fillRect').find((c) => c.globalAlpha === 0.15)
    const [ax, ay] = toScreen(T, 10, 10)
    const [bx, by] = toScreen(T, 30, 20)
    expect(r.args[0]).toBeCloseTo(Math.min(ax, bx))
    expect(r.args[1]).toBeCloseTo(Math.min(ay, by))
    expect(r.args[2]).toBeCloseTo(Math.abs(bx - ax))
    expect(r.args[3]).toBeCloseTo(Math.abs(by - ay))
    expect(of('setLineDash').map((c) => c.args[0])).toContainEqual([]) // solid
  })

  it('a selection box being dragged is dashed', () => {
    mount({ view: EMPTY })
    down(at(10, 10))
    moveTo(at(30, 30))
    expect(of('setLineDash').map((c) => c.args[0])).toContainEqual([4, 3])
  })

  it('a dragged selection is drawn at its new place before the move is reported', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    down(at(20, 20))
    moveTo(at(30, 25))
    expect(h.onMove).not.toHaveBeenCalled()
    // rectangle 0 (corner at the origin) now starts at (10, 5)
    const start = toScreen(T, 10, 5)
    expect(of('moveTo').some((c) => Math.abs(c.args[0] - start[0]) < 0.5 && Math.abs(c.args[1] - start[1]) < 0.5)).toBe(true)
  })

  it('polygon draft: the corners as small squares and a rubber band to the pointer, closed once it has 3 points', () => {
    mount({ tool: 'polygon', view: EMPTY })
    down(at(10, 10))
    down(at(50, 10))
    moveTo(at(30, 40))
    const corners = of('fillRect').filter((c) => c.args[2] === 5 && c.args[3] === 5)
    expect(corners).toHaveLength(2)
    expect(of('lineTo').map((c) => c.args)).toContainEqual(toScreen(T, 30, 40)) // the band to the hover point
    expect(of('closePath')).toHaveLength(1) // 2 corners + the pointer: a triangle
  })

  it('a path draft is never closed, and leaving the canvas drops the rubber band', () => {
    mount({ tool: 'path', view: EMPTY })
    down(at(10, 10))
    down(at(50, 10))
    moveTo(at(30, 40))
    expect(of('closePath')).toHaveLength(0)
    expect(of('lineTo').map((c) => c.args)).toContainEqual(toScreen(T, 30, 40))
    fireEvent.pointerLeave(canvas())
    expect(of('lineTo').map((c) => c.args)).not.toContainEqual(toScreen(T, 30, 40))
  })
})

describe('panning, zooming and fitting', () => {
  it('the middle button pans: the world moves with the pointer', () => {
    mount()
    const p0 = at(50, 50)
    fireEvent.pointerDown(canvas(), { button: 1, ...p0 })
    moveTo({ clientX: p0.clientX + 70.4, clientY: p0.clientY })
    up({ clientX: p0.clientX + 70.4, clientY: p0.clientY }, { button: 1 })
    expect(h.onSelect).not.toHaveBeenCalled()
    moveTo(p0)
    const [x, y] = lastCursor()
    expect(x).toBeCloseTo(30) // 70.4 px / 3.52 px per um = 20 um
    expect(y).toBeCloseTo(50)
  })

  it('the right button pans too, and the browser menu is suppressed', () => {
    mount()
    const p0 = at(50, 50)
    fireEvent.pointerDown(canvas(), { button: 2, ...p0 })
    moveTo({ clientX: p0.clientX, clientY: p0.clientY + 35.2 })
    up({ clientX: p0.clientX, clientY: p0.clientY + 35.2 }, { button: 2 })
    moveTo(p0)
    expect(lastCursor()[1]).toBeCloseTo(60) // the view moved down 10 um, so the same pixel shows y + 10
    expect(fireEvent.contextMenu(canvas())).toBe(false)
  })

  it('with Space held the left button pans instead of selecting; releasing Space restores selecting', () => {
    mount()
    fireEvent.keyDown(wrap(), { key: ' ' })
    down(at(20, 20))
    up(at(20, 20))
    expect(h.onSelect).not.toHaveBeenCalled()
    fireEvent.keyUp(wrap(), { key: ' ' })
    down(at(20, 20))
    expect(h.onSelect).toHaveBeenCalledWith([{ layer: '1/0', i: 0 }])
  })

  it('a button other than left / middle / right does nothing', () => {
    mount({ tool: 'text' })
    fireEvent.pointerDown(canvas(), { button: 3, ...at(20, 20) })
    expect(h.onDraw).not.toHaveBeenCalled()
  })

  it('the wheel zooms about the cursor: in by 1.25 when scrolled up, out by 0.8 when scrolled down', () => {
    mount()
    const p = at(25, 75)
    fireEvent.wheel(canvas(), { deltaY: -100, ...p })
    moveTo(p)
    expect(lastCursor()[0]).toBeCloseTo(25) // the point under the cursor stays put
    moveTo({ clientX: p.clientX + 44, clientY: p.clientY })
    expect(lastCursor()[0]).toBeCloseTo(35) // 44 px at 4.4 px/um
    fireEvent.wheel(canvas(), { deltaY: 100, ...p })
    moveTo({ clientX: p.clientX + 35.2, clientY: p.clientY })
    expect(lastCursor()[0]).toBeCloseTo(35) // back to 3.52 px/um
  })

  it('fits again only when the page sends a new fit id', () => {
    const { again } = mount()
    again({ fit: { id: 1, box: [0, 0, 1000, 1000] } }) // same id: ignored
    moveTo(at(25, 75))
    expect(lastCursor()[0]).toBeCloseTo(25)
    again({ fit: { id: 2, box: [0, 0, 1000, 1000] } })
    moveTo(at(25, 75))
    expect(lastCursor()[0]).not.toBeCloseTo(25)
  })

  it('works without a cursor callback', () => {
    h = { onSelect: vi.fn(), onMove: vi.fn(), onDraw: vi.fn(), onPlace: vi.fn(), onDelete: vi.fn() }
    render(<GdsCanvas {...props()} />)
    expect(() => moveTo(at(10, 10))).not.toThrow()
  })
})

describe('select tool details', () => {
  it('pressing on an unselected shape selects it alone and dragging moves it', () => {
    mount({ selection: [{ layer: '1/0', i: 1 }] })
    down(at(20, 20))
    expect(h.onSelect).toHaveBeenCalledWith([{ layer: '1/0', i: 0 }])
    moveTo(at(25, 20))
    up(at(25, 20))
    expect(h.onMove).toHaveBeenCalledTimes(1)
    expect(h.onMove.mock.calls[0][0]).toBeCloseTo(5)
  })

  it('pressing on an already selected shape keeps the (multiple) selection', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }, { layer: '1/0', i: 1 }] })
    down(at(20, 20))
    expect(h.onSelect).not.toHaveBeenCalled()
  })

  it('a click without dragging moves nothing', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    down(at(20, 20))
    up(at(20, 20))
    expect(h.onMove).not.toHaveBeenCalled()
  })

  it('Ctrl held when pressing or when releasing makes the move a copy', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    down(at(20, 20), { ctrlKey: true })
    moveTo(at(30, 20))
    up(at(30, 20))
    expect(h.onMove.mock.calls[0][2]).toBe(true)
    down(at(20, 20))
    moveTo(at(30, 20))
    up(at(30, 20), { ctrlKey: true })
    expect(h.onMove.mock.calls[1][2]).toBe(true)
  })

  it('the moved distance snaps to the grid', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }], grid: 5 })
    down(at(21, 21))
    moveTo(at(33, 24))
    up(at(33, 24))
    expect(h.onMove.mock.calls[0].slice(0, 2)).toEqual([15, 5]) // from (20, 20) to (35, 25)
  })

  it('a box smaller than 3 pixels is a click in empty space, not a box selection', () => {
    mount()
    down(at(50, 50))
    moveTo(at(50.5, 50))
    up(at(50.5, 50))
    expect(h.onSelect).not.toHaveBeenCalled()
  })

  it('a box finds instances too, by their bounding box', () => {
    mount({ view: { ...EMPTY, instances: [{ i: 4, cell: 'PAD', bbox: [10, 10, 20, 20] }] } })
    down(at(0, 0))
    moveTo(at(15, 15))
    up(at(15, 15))
    expect(h.onSelect).toHaveBeenLastCalledWith([{ inst: 4 }])
  })

  it('a click inside an instance frame picks the instance', () => {
    mount({ view: { ...EMPTY, instances: [{ i: 4, cell: 'PAD', bbox: [10, 10, 20, 20] }] } })
    down(at(15, 15))
    expect(h.onSelect).toHaveBeenCalledWith([{ inst: 4 }])
  })

  it('Shift-dragging a box adds what it touches to the selection without repeating what is already in it', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    down(at(-10, -10), { shiftKey: true })
    expect(h.onSelect).not.toHaveBeenCalled() // Shift in empty space keeps the selection
    moveTo(at(110, 110))
    up(at(110, 110))
    expect(h.onSelect).toHaveBeenLastCalledWith([{ layer: '1/0', i: 0 }, { layer: '1/0', i: 1 }])
  })

  it('a click in empty space with nothing selected does not report an empty selection again', () => {
    mount()
    down(at(50, 50))
    expect(h.onSelect).not.toHaveBeenCalled()
  })
})

describe('drawing tool details', () => {
  it('a rectangle with no width or no height is not drawn', () => {
    mount({ tool: 'rect' })
    down(at(10, 10))
    moveTo(at(10, 30))
    up(at(10, 30))
    expect(h.onDraw).not.toHaveBeenCalled()
  })

  it('Escape in the middle of a drag cancels it', () => {
    mount({ tool: 'rect' })
    down(at(10, 10))
    moveTo(at(30, 30))
    fireEvent.keyDown(wrap(), { key: 'Escape' })
    up(at(30, 30))
    expect(h.onDraw).not.toHaveBeenCalled()
  })

  it('a polygon drops repeated clicks on the same point; with fewer than 3 distinct corners nothing is drawn', () => {
    mount({ tool: 'polygon', grid: 5 })
    for (const p of [[10, 10], [11, 11], [50, 10]]) down(at(...p)) // the second snaps onto the first
    fireEvent.keyDown(wrap(), { key: 'Enter' })
    expect(h.onDraw).not.toHaveBeenCalled()
    for (const p of [[10, 10], [50, 10], [51, 9], [30, 40]]) down(at(...p))
    fireEvent.doubleClick(canvas())
    expect(h.onDraw).toHaveBeenCalledWith('polygon', [[10, 10], [50, 10], [30, 40]])
  })

  it('a path needs two distinct points and takes the default width of 1', () => {
    mount({ tool: 'path', grid: 1 })
    down(at(10, 10))
    fireEvent.keyDown(wrap(), { key: 'Enter' })
    expect(h.onDraw).not.toHaveBeenCalled()
    down(at(10, 10))
    down(at(20, 10))
    fireEvent.keyDown(wrap(), { key: 'Enter' })
    expect(h.onDraw).toHaveBeenCalledWith('path', [[10, 10], [20, 10]], 1)
  })

  it('switching tools throws away an unfinished polygon', () => {
    const { again } = mount({ tool: 'polygon' })
    down(at(10, 10))
    expect(screen.getByText(/Enter or double-click to finish/)).toBeInTheDocument()
    again({ tool: 'path' })
    expect(screen.queryByText(/Enter or double-click to finish/)).toBeNull()
  })

  it('a double-click does not finish anything with the select tool', () => {
    mount()
    fireEvent.doubleClick(canvas())
    expect(h.onDraw).not.toHaveBeenCalled()
  })

  it('text and instances are placed on the snapped point', () => {
    const { unmount } = mount({ tool: 'text', grid: 5 })
    down(at(41, 42))
    expect(h.onDraw).toHaveBeenCalledWith('text', [[40, 40]])
    unmount()
    mount({ tool: 'instance', grid: 10 })
    down(at(44, 56))
    expect(h.onPlace).toHaveBeenCalledWith([40, 60])
  })

  it('the canvas class names the tool (for the cursor style)', () => {
    mount({ tool: 'polygon' })
    expect(wrap()).toHaveClass('gf-canvas', 'tool-polygon')
  })
})

describe('keyboard', () => {
  it('Backspace deletes the selection like Delete; with nothing selected neither does anything', () => {
    const { again } = mount({ selection: [{ layer: '1/0', i: 0 }] })
    fireEvent.keyDown(wrap(), { key: 'Backspace' })
    expect(h.onDelete).toHaveBeenCalledTimes(1)
    again({ selection: [] })
    fireEvent.keyDown(wrap(), { key: 'Delete' })
    expect(h.onDelete).toHaveBeenCalledTimes(1)
  })

  it('keys typed into a form field inside the canvas area are left alone', () => {
    mount({ selection: [{ layer: '1/0', i: 0 }] })
    const field = document.createElement('input')
    const other = document.createElement('span')
    wrap().append(field, other)
    fireEvent.keyDown(field, { key: 'Delete' })
    expect(h.onDelete).not.toHaveBeenCalled()
    fireEvent.keyDown(other, { key: 'Delete' }) // the same key from anything else does delete
    expect(h.onDelete).toHaveBeenCalledTimes(1)
  })
})
