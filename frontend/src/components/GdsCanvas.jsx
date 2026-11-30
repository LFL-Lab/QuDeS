import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  fitTransform, fmtUm, isSelected, niceStep, pickAt, pickInBox, snapTo, toScreen, toWorld, toggleItem, zoomAt,
} from '../gdsfab/geometry.js'
import { useThemeChange } from '../hooks/useThemeChange.js'
import './GdsCanvas.css'

const PICK_PX = 5 // how close (screen pixels) a click must be to a thin shape's edge to pick it
const POINT_TOOLS = ['polygon', 'path']

// Screen distances in pixels.
const HANDLE_PICK_PX = 7 // how close a click must be to a junction handle to grab it
const DRAG_THRESHOLD_PX = 3 // a box or handle drag shorter than this counts as a click
const MIN_CANVAS_PX = 50 // the smallest canvas side, however small the container
const GRID_TARGET_PX = 16 // the grid spacing aims at about this many pixels
const SCALE_BAR_TARGET_PX = 80 // the scale bar aims at about this length

// Wheel zoom factors per notch.
const ZOOM_IN = 1.25
const ZOOM_OUT = 0.8

const WARNING_COLOR = '#e0a100'
const ERROR_COLOR = '#ff3b30'
const PAD_HANDLE_COLOR = '#f58231'
const JUNCTION_HANDLE_COLOR = '#e6194b'
const UNKNOWN_LAYER_COLOR = '#888'

/** Traces a line through `pts` on a canvas context (moveTo the first, lineTo the rest); `at` gives a point's pixels. */
function trace(ctx, pts, at) {
  pts.forEach((p, n) => {
    const [px, py] = at(p)
    if (n) ctx.lineTo(px, py)
    else ctx.moveTo(px, py)
  })
}

// A shape's bounding box [x0, y0, x1, y1], worked out once per shape object (a new view brings new objects).
const BOXES = new WeakMap()
function bboxOf(s) {
  let box = BOXES.get(s)
  if (!box) {
    box = [Infinity, Infinity, -Infinity, -Infinity]
    for (const [x, y] of s.hull || []) {
      if (x < box[0]) box[0] = x
      if (y < box[1]) box[1] = y
      if (x > box[2]) box[2] = x
      if (y > box[3]) box[3] = y
    }
    BOXES.set(s, box)
  }
  return box
}

const NO_MARKERS = []
const NO_DASHED = new Set()

/** The value of a CSS custom property on the document, or `fallback` when it is not set. */
function css(name, fallback) {
  try {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
  } catch {
    return fallback
  }
}

/** Draws the grid lines in view and the two axes through the origin. */
function drawGrid(ctx, t, size, worldBox, ink) {
  const [wx0, wy0, wx1, wy1] = worldBox
  const step = niceStep(t.scale, GRID_TARGET_PX)
  ctx.lineWidth = 1
  ctx.strokeStyle = ink.border
  ctx.globalAlpha = 0.5
  ctx.beginPath()
  // The half pixel puts a one-pixel line on whole device pixels instead of blurring it across two.
  for (let x = Math.ceil(wx0 / step) * step; x <= wx1; x += step) {
    const [px] = toScreen(t, x, 0)
    ctx.moveTo(Math.round(px) + 0.5, 0)
    ctx.lineTo(Math.round(px) + 0.5, size.h)
  }
  for (let y = Math.ceil(wy0 / step) * step; y <= wy1; y += step) {
    const [, py] = toScreen(t, 0, y)
    ctx.moveTo(0, Math.round(py) + 0.5)
    ctx.lineTo(size.w, Math.round(py) + 0.5)
  }
  ctx.stroke()
  ctx.globalAlpha = 1
  ctx.strokeStyle = ink.muted
  ctx.beginPath()
  const [ox, oy] = toScreen(t, 0, 0)
  ctx.moveTo(ox, 0)
  ctx.lineTo(ox, size.h)
  ctx.moveTo(0, oy)
  ctx.lineTo(size.w, oy)
  ctx.stroke()
}

/**
 * Draws DRC violations: the offending area, its edges, and a ring, so that a marker far smaller than a pixel is still
 * seen.
 */
function drawMarkers(ctx, t, markers, focusMarker) {
  for (const marker of markers) {
    const focus = marker === focusMarker
    const color = marker.severity === 'warning' ? WARNING_COLOR : ERROR_COLOR
    ctx.strokeStyle = color
    ctx.fillStyle = color
    ctx.lineWidth = focus ? 2.5 : 1.5
    if (marker.poly?.length > 2) {
      ctx.beginPath()
      trace(ctx, marker.poly, ([x, y]) => toScreen(t, x, y))
      ctx.closePath()
      ctx.globalAlpha = 0.35
      ctx.fill()
      ctx.globalAlpha = 1
      ctx.stroke()
    }
    for (const [a, b] of marker.edges || []) {
      const [ax, ay] = toScreen(t, a[0], a[1])
      const [bx, by] = toScreen(t, b[0], b[1])
      ctx.beginPath()
      ctx.moveTo(ax, ay)
      ctx.lineTo(bx, by)
      ctx.stroke()
    }
    const [cx, cy] = toScreen(t, (marker.bbox[0] + marker.bbox[2]) / 2, (marker.bbox[1] + marker.bbox[3]) / 2)
    ctx.beginPath()
    ctx.arc(cx, cy, focus ? 14 : 8, 0, Math.PI * 2)
    ctx.stroke()
  }
}

function handleColor(handle, accent) {
  if (handle.kind === 'pad') return PAD_HANDLE_COLOR
  if (handle.kind === 'junction') return JUNCTION_HANDLE_COLOR
  return accent
}

/**
 * Draws a junction being edited over the layout.
 *
 * The cut-outs are dashed red, the junction metal is in the accent color and the device is dashed. The handles are
 * orange for pads, red for junctions and in the accent color for wire points. `poly` traces a shape's rings.
 */
function drawOverlay(ctx, t, overlay, drag, ink, poly) {
  const { accent, text } = ink
  for (const s of overlay.shapes?.cut || []) {
    poly(s)
    ctx.setLineDash([3, 3])
    ctx.strokeStyle = ERROR_COLOR
    ctx.lineWidth = 1.5
    ctx.stroke()
    ctx.setLineDash([])
  }
  for (const s of overlay.shapes?.metal || []) {
    poly(s)
    ctx.globalAlpha = 0.45
    ctx.fillStyle = accent
    ctx.fill('evenodd')
    ctx.globalAlpha = 1
    ctx.strokeStyle = accent
    ctx.lineWidth = 1.2
    ctx.stroke()
  }
  for (const s of overlay.shapes?.device || []) {
    poly(s)
    ctx.setLineDash([5, 3])
    ctx.strokeStyle = text
    ctx.lineWidth = 1.5
    ctx.stroke()
    ctx.setLineDash([])
  }
  for (const handle of overlay.handles || []) {
    const at = drag?.kind === 'handle' && drag.key === handle.key ? drag.b : handle.at
    const [px, py] = toScreen(t, at[0], at[1])
    const half = handle.selected ? 5 : 3.5
    ctx.fillStyle = handleColor(handle, accent)
    ctx.fillRect(px - half, py - half, 2 * half, 2 * half)
    if (handle.selected) {
      ctx.strokeStyle = text
      ctx.lineWidth = 1.5
      ctx.strokeRect(px - half - 2, py - half - 2, 2 * half + 4, 2 * half + 4)
    }
  }
}

/** Draws what is being drawn or dragged: a rectangle or selection box, and the points of a polygon or path. */
function drawInProgress(ctx, t, drag, draft, hover, tool, accent) {
  ctx.strokeStyle = accent
  ctx.fillStyle = accent
  ctx.lineWidth = 1.5
  if (drag?.kind === 'rect' || drag?.kind === 'box') {
    const [ax, ay] = toScreen(t, drag.a[0], drag.a[1])
    const [bx, by] = toScreen(t, drag.b[0], drag.b[1])
    ctx.setLineDash(drag.kind === 'box' ? [4, 3] : [])
    ctx.globalAlpha = 0.15
    ctx.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay))
    ctx.globalAlpha = 1
    ctx.strokeRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay))
    ctx.setLineDash([])
  }
  if (draft.length) {
    const pts = hover ? [...draft, hover] : draft
    ctx.beginPath()
    trace(ctx, pts, ([x, y]) => toScreen(t, x, y))
    if (tool === 'polygon' && pts.length > 2) ctx.closePath()
    ctx.stroke()
    for (const [x, y] of draft) {
      const [px, py] = toScreen(t, x, y)
      ctx.fillRect(px - 2.5, py - 2.5, 5, 5)
    }
  }
}

/** Draws the scale bar in the bottom left corner. */
function drawScaleBar(ctx, t, size, text) {
  const barUm = niceStep(t.scale, SCALE_BAR_TARGET_PX)
  ctx.fillStyle = text
  ctx.strokeStyle = text
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.moveTo(12, size.h - 14)
  ctx.lineTo(12 + barUm * t.scale, size.h - 14)
  ctx.stroke()
  ctx.font = '11px sans-serif'
  ctx.fillText(`${fmtUm(barUm)} um`, 12, size.h - 20)
}

/** True when a drag from `a` to `b` (world µm) is long enough on screen to count as a drag rather than a click. */
function draggedFar(a, b, scale) {
  return Math.hypot(b[0] - a[0], b[1] - a[1]) * scale > DRAG_THRESHOLD_PX
}

/** The draft points without consecutive repeats, which a double-click adds. */
function withoutRepeats(points) {
  return points.filter((p, n) => n === 0 || p[0] !== points[n - 1][0] || p[1] !== points[n - 1][1])
}

/**
 * The KLayout-like drawing area of GDS 4 Fab.
 *
 * It pans (middle or right button, or the left button with Space held), zooms with the wheel, selects, box
 * selects, drags to move and runs the drawing tools. It only reports what the user did; the page applies it and sends
 * a new `view`.
 *
 * The Junction tool reports its click through onPlace, as the Instance tool does, until a junction is being edited.
 * Then `overlay` is drawn over the layout and what the user does with it goes to `onOverlay`: { type: 'drag', key, at }
 * when a handle is dragged, { type: 'click', key?, at } when a handle is picked or the click is elsewhere,
 * { type: 'wire', points } when a wire is drawn (click its points, Enter or double-click finishes), and
 * { type: 'delete' } when Delete is pressed.
 *
 * @param {object} props
 * @param {object} props.view the shapes to draw: `shapes` and `context` by layer key, and `instances`.
 * @param {object[]} props.layers the layers: { key, color }.
 * @param {object} props.visible layer key -> false for a hidden layer.
 * @param {object[]} props.selection the selected items.
 * @param {string} props.tool 'select', 'rect', 'polygon', 'path', 'text', 'instance' or 'junction'.
 * @param {number} props.grid the snap grid, in µm.
 * @param {{id: any, box: number[]}|null} props.fit a request to fit `box`; a new `id` fits again.
 * @param {(items: object[]) => void} props.onSelect gets the new selection.
 * @param {(dx: number, dy: number, copy: boolean) => void} props.onMove moves (or copies, Ctrl held) the selection, µm.
 * @param {(kind: string, points: number[][], width?: number) => void} props.onDraw adds a 'box', 'polygon', 'path' or
 *   'text'.
 * @param {(at: number[]) => void} props.onPlace places an instance or a junction at a point.
 * @param {() => void} props.onDelete deletes the selection.
 * @param {(at: number[]) => void} [props.onCursor] gets the pointer position, µm.
 * @param {number} [props.pathWidth] the width of a new path, µm.
 * @param {object[]} [props.markers] DRC markers to draw.
 * @param {object|null} [props.focusMarker] the marker to draw larger.
 * @param {Set<string>} [props.dashed] layer keys drawn as a dashed outline over a light fill (a junction's device
 *   layer, as the Design tab draws it).
 * @param {object|null} [props.overlay] the junction being edited: { shapes: { metal, device, cut }, handles: [{ key,
 *   kind, at, selected }], tool: 'move' | 'wire' | 'junction' | 'pad' }.
 * @param {(event: object) => void} [props.onOverlay] gets what the user did with the overlay.
 */
export default function GdsCanvas({
  view, layers, visible, selection, tool, grid, fit, onSelect, onMove, onDraw, onPlace, onDelete, onCursor, pathWidth = 1,
  markers = NO_MARKERS, focusMarker = null, dashed = NO_DASHED, overlay = null, onOverlay,
}) {
  const wrap = useRef(null)
  const canvas = useRef(null)
  const [size, setSize] = useState({ w: 600, h: 400 })
  // The real size is known; the first fit must wait for it.
  const [sized, setSized] = useState(false)
  // The world-to-screen transform: pixels per µm and the screen position of the origin.
  const [t, setT] = useState({ scale: 10, ox: 300, oy: 200 })
  // { kind: 'pan' | 'move' | 'box' | 'rect' | 'handle', a: [wx, wy], b: [wx, wy], sx, sy } while dragging.
  const [drag, setDrag] = useState(null)
  // The polygon, path or wire points placed so far.
  const [draft, setDraft] = useState([])
  // The canvas colors come from the theme.
  const theme = useThemeChange()
  const [hover, setHover] = useState(null)
  const space = useRef(false)

  const colors = useMemo(() => Object.fromEntries((layers || []).map((l) => [l.key, l.color])), [layers])

  useEffect(() => {
    const element = wrap.current
    if (!element) return undefined
    const measure = () => {
      setSize({ w: Math.max(MIN_CANVAS_PX, element.clientWidth), h: Math.max(MIN_CANVAS_PX, element.clientHeight) })
      setSized(true)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // Fit when the page asks: a new file, another cell, "Fit" or "zoom to selection".
  const fitted = useRef(null)
  useEffect(() => {
    if (!fit || !sized || fitted.current === fit.id) return
    fitted.current = fit.id
    setT(fitTransform(fit.box, size.w, size.h))
  }, [fit, sized, size])

  useEffect(() => setDraft([]), [tool, overlay?.tool])
  // Clicks place points with the polygon and path tools, and while drawing a wire of a junction being edited.
  const pointMode = POINT_TOOLS.includes(tool) || (tool === 'junction' && overlay?.tool === 'wire')

  const snapPt = useCallback((p) => [snapTo(p[0], grid), snapTo(p[1], grid)], [grid])

  // The theme's colors, read once per theme change rather than on every redraw.
  const ink = useMemo(() => ({
    border: css('--color-border', '#dde1e6'),
    muted: css('--color-text-muted', '#5b6270'),
    accent: css('--color-accent', '#2f6fed'),
    text: css('--color-text', '#1a1d21'),
  }), [theme]) // eslint-disable-line react-hooks/exhaustive-deps

  // The backing store follows the size. Setting width or height clears and reallocates it, so not on every redraw.
  useEffect(() => {
    const element = canvas.current
    if (!element) return
    const dpr = window.devicePixelRatio || 1
    element.width = Math.round(size.w * dpr)
    element.height = Math.round(size.h * dpr)
  }, [size])

  // Drawing.
  useEffect(() => {
    const element = canvas.current
    if (!element) return
    const dpr = window.devicePixelRatio || 1
    const ctx = element.getContext?.('2d')
    // jsdom has no canvas.
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const { accent, muted, text } = ink
    ctx.clearRect(0, 0, size.w, size.h)

    const [wx0, wy1] = toWorld(t, 0, 0)
    const [wx1, wy0] = toWorld(t, size.w, size.h)
    drawGrid(ctx, t, size, [wx0, wy0, wx1, wy1], ink)

    // A selection being dragged is drawn at its new place.
    const off = drag?.kind === 'move' ? [drag.b[0] - drag.a[0], drag.b[1] - drag.a[1]] : [0, 0]
    const poly = (s, dx = 0, dy = 0) => {
      ctx.beginPath()
      for (const ring of [s.hull, ...(s.holes || [])]) {
        trace(ctx, ring, ([x, y]) => toScreen(t, x + dx, y + dy))
        ctx.closePath()
      }
    }
    const drawShape = (s, color, alpha, sel, dash = false) => {
      const [dx, dy] = sel ? off : [0, 0]
      if (s.k === 'text') {
        const [px, py] = toScreen(t, s.x + dx, s.y + dy)
        ctx.fillStyle = color
        ctx.font = `${Math.max(9, Math.min(40, (s.size || 1) * t.scale))}px sans-serif`
        ctx.fillText(s.text, px, py)
        if (sel) {
          ctx.strokeStyle = accent
          ctx.strokeRect(px - 2, py - 12, 14, 16)
        }
        return
      }
      // A shape off screen is skipped, and one smaller than a pixel is drawn as one pixel: a zoomed-out chip has many
      // thousands of these.
      const box = bboxOf(s)
      if (box[2] + dx < wx0 || box[0] + dx > wx1 || box[3] + dy < wy0 || box[1] + dy > wy1) return
      if ((box[2] - box[0]) * t.scale < 1 && (box[3] - box[1]) * t.scale < 1 && !sel) {
        const [px, py] = toScreen(t, box[0] + dx, box[1] + dy)
        ctx.fillStyle = color
        ctx.fillRect(px, py - 1, 1, 1)
        return
      }
      poly(s, dx, dy)
      ctx.globalAlpha = dash ? alpha * 0.35 : alpha
      ctx.fillStyle = color
      ctx.fill('evenodd')
      ctx.globalAlpha = 1
      if (sel) {
        ctx.strokeStyle = accent
        ctx.lineWidth = 2
      } else if (dash) {
        ctx.strokeStyle = text
        ctx.lineWidth = 1.5
      } else {
        ctx.strokeStyle = color
        ctx.lineWidth = 1
      }
      if (dash) ctx.setLineDash([5, 3])
      ctx.stroke()
      if (dash) ctx.setLineDash([])
    }
    for (const [key, list] of Object.entries(view?.context || {})) {
      if (visible[key] === false) continue
      for (const s of list) drawShape(s, colors[key] || UNKNOWN_LAYER_COLOR, 0.3, false, dashed.has(key))
    }
    for (const [key, list] of Object.entries(view?.shapes || {})) {
      if (visible[key] === false) continue
      for (const s of list) drawShape(s, colors[key] || UNKNOWN_LAYER_COLOR, 0.55, isSelected(selection, { layer: key, i: s.i }), dashed.has(key))
    }

    // Instances: a dashed frame with the cell name.
    ctx.lineWidth = 1
    ctx.font = '11px sans-serif'
    for (const inst of view?.instances || []) {
      if (!inst.bbox) continue
      const sel = isSelected(selection, { inst: inst.i })
      const [dx, dy] = sel ? off : [0, 0]
      const [x0, y1] = toScreen(t, inst.bbox[0] + dx, inst.bbox[1] + dy)
      const [x1, y0] = toScreen(t, inst.bbox[2] + dx, inst.bbox[3] + dy)
      ctx.setLineDash([5, 3])
      ctx.strokeStyle = sel ? accent : muted
      ctx.lineWidth = sel ? 2 : 1
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0)
      ctx.setLineDash([])
      ctx.fillStyle = sel ? accent : muted
      ctx.fillText(inst.array ? `${inst.cell} [${inst.array.na}x${inst.array.nb}]` : inst.cell, x0 + 3, y0 + 12)
    }

    drawMarkers(ctx, t, markers, focusMarker)
    if (overlay) drawOverlay(ctx, t, overlay, drag, ink, poly)
    drawInProgress(ctx, t, drag, draft, hover, tool, accent)
    drawScaleBar(ctx, t, size, text)
  }, [view, colors, visible, selection, t, size, drag, draft, hover, tool, markers, focusMarker, ink, dashed, overlay])

  // Pointer and keys.
  const begin = (e) => {
    canvas.current.setPointerCapture?.(e.pointerId)
    wrap.current?.focus()
    const rect = canvas.current.getBoundingClientRect()
    const sx = e.clientX - rect.left
    const sy = e.clientY - rect.top
    const p = toWorld(t, sx, sy)
    if (e.button === 1 || e.button === 2 || (e.button === 0 && space.current)) {
      setDrag({ kind: 'pan', a: p, b: p, sx, sy, t0: t })
      return
    }
    if (e.button !== 0) return
    const sp = snapPt(p)
    if (tool === 'select') {
      const item = pickAt(view || {}, visible, p, PICK_PX / t.scale)
      if (item) {
        if (e.shiftKey) {
          onSelect(toggleItem(selection, item))
          return
        }
        if (!isSelected(selection, item)) onSelect([item])
        setDrag({ kind: 'move', a: sp, b: sp, sx, sy, copy: e.ctrlKey })
      } else {
        if (!e.shiftKey && selection.length) onSelect([])
        setDrag({ kind: 'box', a: p, b: p, sx, sy, shift: e.shiftKey })
      }
    } else if (tool === 'rect') {
      setDrag({ kind: 'rect', a: sp, b: sp, sx, sy })
    } else if (POINT_TOOLS.includes(tool)) {
      setDraft((d) => [...d, sp])
    } else if (tool === 'text') {
      onDraw('text', [sp])
    } else if (tool === 'junction' && overlay) {
      const handle = handleAt(sx, sy)
      if (handle) setDrag({ kind: 'handle', key: handle.key, a: sp, b: sp, sx, sy })
      else if (overlay.tool === 'wire') setDraft((d) => [...d, sp])
      else onOverlay?.({ type: 'click', at: sp })
    } else if (tool === 'instance' || tool === 'junction') {
      onPlace(sp)
    }
  }

  /** The handle of the junction being edited nearest the pointer, within HANDLE_PICK_PX, or null. */
  const handleAt = (sx, sy) => {
    let best = null
    for (const handle of overlay?.handles || []) {
      const [px, py] = toScreen(t, handle.at[0], handle.at[1])
      const distance = Math.hypot(px - sx, py - sy)
      if (distance <= HANDLE_PICK_PX && (!best || distance < best.d)) best = { ...handle, d: distance }
    }
    return best
  }

  const move = (e) => {
    const rect = canvas.current.getBoundingClientRect()
    const sx = e.clientX - rect.left
    const sy = e.clientY - rect.top
    const p = toWorld(t, sx, sy)
    onCursor?.(p)
    if (pointMode) setHover(snapPt(p))
    if (!drag) return
    if (drag.kind === 'pan') {
      setT({ ...drag.t0, ox: drag.t0.ox + (sx - drag.sx), oy: drag.t0.oy + (sy - drag.sy) })
    } else if (drag.kind === 'box') {
      setDrag({ ...drag, b: p })
    } else {
      setDrag({ ...drag, b: snapPt(p) })
    }
  }

  const end = (e) => {
    canvas.current.releasePointerCapture?.(e.pointerId)
    if (!drag) return
    const done = drag
    setDrag(null)
    if (done.kind === 'move') {
      const dx = done.b[0] - done.a[0]
      const dy = done.b[1] - done.a[1]
      if (dx || dy) onMove(dx, dy, done.copy || e.ctrlKey)
    } else if (done.kind === 'box') {
      if (draggedFar(done.a, done.b, t.scale)) {
        const hit = pickInBox(view || {}, visible, done.a, done.b)
        if (done.shift) onSelect([...selection, ...hit.filter((h) => !isSelected(selection, h))])
        else onSelect(hit)
      }
    } else if (done.kind === 'rect') {
      if (done.a[0] !== done.b[0] && done.a[1] !== done.b[1]) onDraw('box', [done.a, done.b])
    } else if (done.kind === 'handle') {
      if (draggedFar(done.a, done.b, t.scale)) onOverlay?.({ type: 'drag', key: done.key, at: done.b })
      else onOverlay?.({ type: 'click', key: done.key, at: done.a })
    }
  }

  const finish = useCallback(() => {
    const pts = withoutRepeats(draft)
    if (tool === 'polygon' && pts.length >= 3) onDraw('polygon', pts)
    else if (tool === 'path' && pts.length >= 2) onDraw('path', pts, pathWidth)
    else if (tool === 'junction' && overlay?.tool === 'wire' && pts.length >= 2) onOverlay?.({ type: 'wire', points: pts })
    setDraft([])
  }, [draft, tool, onDraw, pathWidth, overlay, onOverlay])

  const onWheel = (e) => {
    e.preventDefault()
    const rect = canvas.current.getBoundingClientRect()
    setT((cur) => zoomAt(cur, e.clientX - rect.left, e.clientY - rect.top, e.deltaY < 0 ? ZOOM_IN : ZOOM_OUT))
  }
  // React attaches wheel listeners as passive, so preventDefault has to be added by hand.
  useEffect(() => {
    const element = canvas.current
    if (!element) return undefined
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  })

  const keyDown = (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return
    const isDelete = e.key === 'Delete' || e.key === 'Backspace'
    if (e.key === ' ') {
      space.current = true
      e.preventDefault()
    } else if (e.key === 'Enter') {
      finish()
    } else if (e.key === 'Escape') {
      setDraft([])
      setDrag(null)
    } else if (isDelete && tool === 'junction' && overlay) {
      e.preventDefault()
      onOverlay?.({ type: 'delete' })
    } else if (isDelete && selection.length) {
      e.preventDefault()
      onDelete()
    }
  }

  const keyUp = (e) => {
    if (e.key === ' ') space.current = false
  }

  return (
    <div className={`gf-canvas tool-${tool}`} ref={wrap} tabIndex={0} onKeyDown={keyDown}
      onKeyUp={keyUp} data-testid="gds-canvas">
      <canvas ref={canvas} style={{ width: size.w, height: size.h }} onPointerDown={begin} onPointerMove={move} onPointerUp={end}
        onPointerLeave={() => setHover(null)} onDoubleClick={() => { if (pointMode) finish() }}
        onContextMenu={(e) => e.preventDefault()} aria-label="Layout canvas" role="img" />
      {draft.length > 0 && <div className="gf-hint">Enter or double-click to finish, Esc to cancel</div>}
    </div>
  )
}
