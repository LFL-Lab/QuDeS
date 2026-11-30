// The results' mesh viewer (components/MeshViewer.jsx): draws the mesh AEDT exported for the ticked objects
// (results Mesh tab, components/results/MeshTab.jsx) on a plain 2D canvas - no WebGL needed.
//
// How it works:
// - objects [{name, color, vertices (flat xyz), triangles (flat vertex indices), bbox?}] are framed together: the union of
//   their boxes (an object's own bbox, or the box of its vertices) is centered on the canvas and its radius (z stretched by
//   `zStretch`) fills 92 % of the smaller canvas side.
// - the camera is an orthographic yaw / pitch (VIEW_PRESETS of utils/results.js: top, iso, front, side) plus zoom and pan.
//   A new `preset` or `presetKey` and a double-click put it back to the preset, unzoomed and unpanned.
// - mode 'wire': every unique triangle edge, in the object's color. Mode 'solid': the triangles filled in the object's
//   color from back to front (painter's order, sliver triangles left out), then the edges faint in --mesh-edge (black).
//   Above 60 000 triangles the fill is skipped (too slow to sort while dragging).
// - mouse: drag rotates (yaw by x, pitch by y, pitch held within +-90 degrees), Shift-drag or right-drag pans, the wheel
//   zooms (0.1 x to 60 x) towards the pointer without scrolling the page; middle-drag pans too, and a drag goes on outside
//   the canvas (pointer capture) until the button is let go. While dragging a mesh of more than
//   40 000 edges only every k-th edge is drawn.
// - the canvas is as wide as its box (at least 320 px; 800 px without a ResizeObserver) and `height` tall, in device pixels.
//
// jsdom has no 2D canvas: getContext is replaced by a recorder; each drawing is one recorder, so a test reads the last one.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import MeshViewer from './MeshViewer.jsx'

let frames
function recorder() {
  const ctx = {
    ops: [], fillStyle: null, strokeStyle: null, globalAlpha: 1, lineWidth: 1,
    scale: (...a) => ctx.ops.push({ op: 'scale', a }),
    fillRect: (...a) => ctx.ops.push({ op: 'fillRect', a, fillStyle: ctx.fillStyle }),
    beginPath: () => ctx.ops.push({ op: 'beginPath' }),
    moveTo: (...a) => ctx.ops.push({ op: 'moveTo', a }),
    lineTo: (...a) => ctx.ops.push({ op: 'lineTo', a }),
    closePath: () => {},
    fill: () => ctx.ops.push({ op: 'fill', fillStyle: ctx.fillStyle, alpha: ctx.globalAlpha }),
    stroke: () => ctx.ops.push({ op: 'stroke', strokeStyle: ctx.strokeStyle, alpha: ctx.globalAlpha, lineWidth: ctx.lineWidth }),
  }
  return ctx
}
const frame = () => frames.at(-1)

// the triangles filled, in order: {color, points [[x, y] x 3]}
function fills(ctx = frame()) {
  const out = []
  let path = []
  for (const o of ctx.ops) {
    if (o.op === 'beginPath') path = []
    else if (o.op === 'moveTo' || o.op === 'lineTo') path.push(o.a)
    else if (o.op === 'fill') out.push({ color: o.fillStyle, alpha: o.alpha, points: path })
  }
  return out
}
// the edge strokes: {color, alpha, segments [[x0, y0, x1, y1]]}
function strokes(ctx = frame()) {
  const out = []
  let segs = []
  let from = null
  for (const o of ctx.ops) {
    if (o.op === 'beginPath') segs = []
    else if (o.op === 'moveTo') from = o.a
    else if (o.op === 'lineTo') segs.push([...from, ...o.a])
    else if (o.op === 'stroke') out.push({ color: o.strokeStyle, alpha: o.alpha, lineWidth: o.lineWidth, segments: segs })
  }
  return out
}
const points = (ctx = frame()) => strokes(ctx).flatMap((s) => s.segments.flatMap(([a, b, c, d]) => [[a, b], [c, d]]))

const TRI = { name: 'tri', color: '#ff0000', vertices: [0, 0, 0, 10, 0, 0, 0, 10, 0], triangles: [0, 1, 2] }
// canvas 800 x 560 (no ResizeObserver), TRI framed: center (5, 5, 0), radius hypot(10, 10) / 2
const W = 800
const H = 560
const S = (Math.min(W, H) / 2 / (Math.hypot(10, 10) / 2)) * 0.92
// TRI seen from the top: x right, y up the screen
const topXY = (x, y) => [W / 2 + (x - 5) * S, H / 2 - (y - 5) * S]
const close = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-3)
const canvas = () => screen.getByLabelText('3D mesh view')

beforeEach(() => {
  frames = []
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
    const ctx = recorder()
    frames.push(ctx)
    return ctx
  })
  vi.stubGlobal('ResizeObserver', undefined)
  vi.stubGlobal('devicePixelRatio', 1)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('MeshViewer: the canvas', () => {
  it('with nothing ticked: says what to do and paints only the background', () => {
    render(<MeshViewer objects={[]} />)
    expect(screen.getByText('Tick objects in the list to draw their mesh.')).toBeInTheDocument()
    expect(screen.getByText(/Drag: rotate · right \/ middle drag: pan · wheel: zoom at the pointer · double-click: reset/)).toBeInTheDocument()
    expect(frame().ops.find((o) => o.op === 'fillRect')).toEqual({ op: 'fillRect', a: [0, 0, W, H], fillStyle: '#16181d' })
    expect(strokes()).toEqual([])
  })

  it('is 800 px wide without a ResizeObserver, `height` tall, drawn in device pixels', () => {
    vi.stubGlobal('devicePixelRatio', 2)
    render(<MeshViewer objects={[TRI]} height={300} />)
    expect(canvas().style.width).toBe('800px')
    expect(canvas().style.height).toBe('300px')
    expect(canvas().width).toBe(1600)
    expect(canvas().height).toBe(600)
    expect(frame().ops[0]).toEqual({ op: 'scale', a: [2, 2] })
  })

  it('follows the width of its box, never narrower than 320 px', () => {
    let observer
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) { this.cb = cb; observer = this }
      observe() {}
      disconnect() { this.gone = true }
    })
    const { unmount } = render(<MeshViewer objects={[TRI]} />)
    expect(canvas().style.width).toBe('320px') // jsdom boxes have no width
    const wrap = canvas().parentElement
    Object.defineProperty(wrap, 'clientWidth', { value: 1000, configurable: true })
    act(() => observer.cb())
    expect(canvas().style.width).toBe('1000px')
    unmount()
    expect(observer.gone).toBe(true)
  })

  it('takes the background and the edge color from the theme variables', () => {
    render(<MeshViewer objects={[TRI]} mode="solid" />)
    canvas().style.setProperty('--mesh-bg', '#ffffff')
    canvas().style.setProperty('--mesh-edge', '#333333')
    fireEvent.doubleClick(canvas()) // redraw
    fireEvent.wheel(canvas(), { deltaY: 1 })
    expect(frame().ops.find((o) => o.op === 'fillRect').fillStyle).toBe('#ffffff')
    expect(strokes()[0].color).toBe('#333333')
  })
})

describe('MeshViewer: wire mode', () => {
  it('draws every edge once, in the object color, the mesh centered and filling 92 % of the canvas', () => {
    render(<MeshViewer objects={[TRI]} preset="top" />)
    const [s] = strokes()
    expect(s.color).toBe('#ff0000')
    expect(s.alpha).toBe(0.9)
    expect(s.lineWidth).toBe(1)
    expect(s.segments).toHaveLength(3)
    const expected = [[0, 0, 10, 0], [10, 0, 0, 10], [0, 0, 0, 10]].map(([a, b, c, d]) => [...topXY(a, b), ...topXY(c, d)])
    s.segments.forEach((seg, i) => expect(close(seg, expected[i])).toBe(true))
    expect(fills()).toEqual([])
  })

  it('an edge shared by two triangles is drawn once', () => {
    const quad = { ...TRI, vertices: [0, 0, 0, 10, 0, 0, 10, 10, 0, 0, 10, 0], triangles: [0, 1, 2, 0, 2, 3] }
    render(<MeshViewer objects={[quad]} />)
    expect(strokes()[0].segments).toHaveLength(5)
  })

  it('several objects are framed together, each in its color', () => {
    const far = { name: 'far', color: '#00ff00', vertices: [100, 0, 0, 110, 0, 0, 100, 10, 0], triangles: [0, 1, 2] }
    render(<MeshViewer objects={[TRI, far]} preset="top" />)
    expect(strokes().map((s) => s.color)).toEqual(['#ff0000', '#00ff00'])
    const xs = points().map((p) => p[0])
    // union box x 0..110, y 0..10: its center x = 55 is the canvas center
    expect((Math.min(...xs) + Math.max(...xs)) / 2).toBeCloseTo(W / 2)
  })

  it("an object's own bbox frames it instead of its vertices", () => {
    render(<MeshViewer objects={[{ ...TRI, bbox: [-90, -90, 0, 100, 100, 0] }]} preset="top" />)
    const xs = points().map((p) => p[0])
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(10 * S / 5)
  })
})

describe('MeshViewer: solid mode', () => {
  const low = { name: 'low', color: '#aa0000', vertices: [0, 0, 0, 10, 0, 0, 0, 10, 0], triangles: [0, 1, 2] }
  const high = { name: 'high', color: '#0000aa', vertices: [0, 0, 5, 10, 0, 5, 0, 10, 5], triangles: [0, 1, 2] }

  it('fills the triangles from back to front, then draws faint edges', () => {
    render(<MeshViewer objects={[high, low]} mode="solid" preset="top" />)
    const f = fills()
    expect(f.map((x) => x.color)).toEqual(['#aa0000', '#0000aa']) // the lower one first, whatever the list order
    expect(f[0].alpha).toBe(0.85)
    expect(f[0].points).toHaveLength(3)
    const s = strokes()
    expect(s.map((x) => x.color)).toEqual(['#000', '#000'])
    expect(s[0].alpha).toBe(0.55)
  })

  it('a triangle seen edge-on (no area on screen) is not filled', () => {
    const sliver = { ...low, triangles: [0, 1, 2] }
    render(<MeshViewer objects={[sliver]} mode="solid" preset="front" />)
    expect(fills()).toEqual([])
    expect(strokes()[0].segments).toHaveLength(3)
  })

  it('above 60 000 triangles only the edges are drawn', () => {
    const big = { ...low, triangles: new Array(60001).fill([0, 1, 2]).flat() }
    render(<MeshViewer objects={[big]} mode="solid" />)
    expect(fills()).toEqual([])
    expect(strokes()).toHaveLength(1)
    const ok = { ...low, triangles: new Array(60000).fill([0, 1, 2]).flat() }
    cleanup()
    render(<MeshViewer objects={[ok]} mode="solid" />)
    expect(fills()).toHaveLength(60000)
  })
})

describe('MeshViewer: the mouse', () => {
  it('a drag rotates: x turns about z (yaw), y tilts (pitch)', () => {
    render(<MeshViewer objects={[TRI]} preset="top" />)
    fireEvent.pointerDown(canvas(), { clientX: 100, clientY: 100 })
    fireEvent.pointerMove(canvas(), { clientX: 100 + Math.PI / 2 / 0.008, clientY: 100 }) // a quarter turn
    fireEvent.pointerUp(canvas())
    // dragging right turns the model with the mouse: yaw +90 degrees from the top, model +x points up the screen, +y
    // to the left
    const [[x0, y0]] = points()
    expect(close([x0, y0], [W / 2 + (5 - 0) * S, H / 2 + (5 - 0) * S])).toBe(true)
  })

  it('the tilt stops at looking straight down', () => {
    render(<MeshViewer objects={[TRI]} preset="top" />)
    const before = points()
    fireEvent.pointerDown(canvas(), { clientX: 0, clientY: 0 })
    fireEvent.pointerMove(canvas(), { clientX: 0, clientY: 300 })
    fireEvent.pointerUp(canvas())
    points().forEach((p, i) => expect(close(p, before[i])).toBe(true))
  })

  it('Shift-drag and right-drag pan by the mouse movement', () => {
    render(<MeshViewer objects={[TRI]} preset="top" />)
    const before = points()
    fireEvent.pointerDown(canvas(), { clientX: 10, clientY: 10, shiftKey: true })
    fireEvent.pointerMove(canvas(), { clientX: 40, clientY: 30 })
    fireEvent.pointerUp(canvas())
    fireEvent.pointerDown(canvas(), { clientX: 0, clientY: 0, button: 2 })
    fireEvent.pointerMove(canvas(), { clientX: 5, clientY: 5 })
    fireEvent.pointerUp(canvas())
    points().forEach((p, i) => expect(close(p, [before[i][0] + 35, before[i][1] + 25])).toBe(true))
  })

  it('moving without a pressed button, or after the button is let go, does nothing', () => {
    render(<MeshViewer objects={[TRI]} preset="top" />)
    const before = points()
    fireEvent.pointerMove(canvas(), { clientX: 300, clientY: 300 })
    fireEvent.pointerDown(canvas(), { clientX: 0, clientY: 0, shiftKey: true })
    fireEvent.pointerUp(canvas())
    fireEvent.pointerMove(canvas(), { clientX: 50, clientY: 50 })
    points().forEach((p, i) => expect(close(p, before[i])).toBe(true))
  })

  it('a middle-drag pans; a drag goes on when the pointer leaves the canvas', () => {
    render(<MeshViewer objects={[TRI]} preset="top" />)
    const before = points()
    fireEvent.pointerDown(canvas(), { clientX: 0, clientY: 0, button: 1 })
    fireEvent.mouseLeave(canvas())
    fireEvent.pointerMove(canvas(), { clientX: 30, clientY: 20 })
    fireEvent.pointerUp(canvas())
    points().forEach((p, i) => expect(close(p, [before[i][0] + 30, before[i][1] + 20])).toBe(true))
  })

  it('the wheel zooms towards the pointer: the point under it stays put', () => {
    render(<MeshViewer objects={[TRI]} preset="top" />)
    canvas().getBoundingClientRect = () => ({ left: 0, top: 0, width: W, height: H, right: W, bottom: H })
    const gap = () => Math.hypot(points()[1][0] - points()[0][0], points()[1][1] - points()[0][1])
    const before = gap()
    const [x0, y0] = points()[0]
    fireEvent.wheel(canvas(), { deltaY: -400, clientX: x0, clientY: y0 })
    const [x1, y1] = points()[0]
    expect(close([x1, y1], [x0, y0])).toBe(true) // the vertex under the pointer did not move
    expect(gap() / before).toBeCloseTo(Math.exp(0.6)) // and the view did zoom in
  })

  it('the wheel zooms about the center without scrolling the page, between 0.1 x and 60 x', () => {
    render(<MeshViewer objects={[TRI]} preset="top" />)
    const span = () => {
      const xs = points().map((p) => p[0])
      return Math.max(...xs) - Math.min(...xs)
    }
    const base = span()
    expect(fireEvent.wheel(canvas(), { deltaY: -100 })).toBe(false) // default prevented
    expect(span() / base).toBeCloseTo(Math.exp(0.15))
    fireEvent.wheel(canvas(), { deltaY: -1e6 })
    expect(span() / base).toBeCloseTo(60)
    fireEvent.wheel(canvas(), { deltaY: 1e6 })
    expect(span() / base).toBeCloseTo(0.1)
  })

  it('a double-click resets zoom, pan and rotation to the preset', () => {
    render(<MeshViewer objects={[TRI]} preset="top" />)
    const before = points()
    fireEvent.wheel(canvas(), { deltaY: -300 })
    fireEvent.pointerDown(canvas(), { clientX: 0, clientY: 0, shiftKey: true })
    fireEvent.pointerMove(canvas(), { clientX: 50, clientY: 50 })
    fireEvent.pointerUp(canvas())
    fireEvent.doubleClick(canvas())
    points().forEach((p, i) => expect(close(p, before[i])).toBe(true))
  })

  it('the context menu is suppressed (the right button pans)', () => {
    render(<MeshViewer objects={[TRI]} />)
    expect(fireEvent.contextMenu(canvas())).toBe(false)
  })

  it('while dragging a mesh of more than 40 000 edges only every k-th edge is drawn', () => {
    const n = 20002 // a strip: about 2 new edges per triangle
    const vertices = Array.from({ length: n }, (_, i) => [i, i % 2, 0]).flat()
    const triangles = Array.from({ length: n - 2 }, (_, i) => [i, i + 1, i + 2]).flat()
    render(<MeshViewer objects={[{ name: 'strip', color: '#123456', vertices, triangles }]} />)
    const all = strokes()[0].segments.length
    expect(all).toBeGreaterThan(40000)
    fireEvent.pointerDown(canvas(), { clientX: 0, clientY: 0 })
    expect(strokes()[0].segments.length).toBe(Math.ceil(all / Math.ceil(all / 40000)))
    fireEvent.pointerUp(canvas())
    expect(strokes()[0].segments.length).toBe(all)
  })
})

describe('MeshViewer: presets and stretch', () => {
  it('a new preset, or the same preset pressed again (presetKey), re-aims the camera and drops the pan', () => {
    const { rerender } = render(<MeshViewer objects={[TRI]} preset="top" />)
    const top = points()
    fireEvent.pointerDown(canvas(), { clientX: 0, clientY: 0, shiftKey: true })
    fireEvent.pointerMove(canvas(), { clientX: 20, clientY: 0 })
    fireEvent.pointerUp(canvas())
    rerender(<MeshViewer objects={[TRI]} preset="top" presetKey={1} />)
    points().forEach((p, i) => expect(close(p, top[i])).toBe(true))
    rerender(<MeshViewer objects={[TRI]} preset="front" presetKey={1} />)
    // from the front the flat triangle is a line across the middle of the canvas
    for (const [, y] of points()) expect(y).toBeCloseTo(H / 2)
  })

  it('zStretch stretches the heights on screen and frames the taller mesh', () => {
    const wall = { name: 'wall', color: '#ff0000', vertices: [0, 0, 0, 10, 0, 0, 0, 0, 10], triangles: [0, 1, 2] }
    const { rerender } = render(<MeshViewer objects={[wall]} preset="front" />)
    const height = () => {
      const ys = points().map((p) => p[1])
      return Math.max(...ys) - Math.min(...ys)
    }
    const width = () => {
      const xs = points().map((p) => p[0])
      return Math.max(...xs) - Math.min(...xs)
    }
    expect(height() / width()).toBeCloseTo(1)
    rerender(<MeshViewer objects={[wall]} preset="front" zStretch={3} />)
    expect(height() / width()).toBeCloseTo(3)
  })
})
