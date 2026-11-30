import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { fitCamera, unionBounds } from '../utils/layoutGeometry.js'
import * as ops from '../sketch/ops.js'
import { bridgeTouches, dragBridge, dragCircle, dragCorner, dragEdge, dragPin, dragPoint, radiusForApex } from '../sketch/solve.js'
import { pickedSides, pinSelection, selectionOf, sideOf, toggleSide } from '../sketch/bind.js'
import { attachPinNames, faceOf, siteAngle, sitePoint } from '../sketch/model.js'
import { constrainAxis, describe as describeMeasure, nearestCandidate } from '../utils/measure.js'
import { applyDim, movers, samePick, showDim, smartDims, smartDimsOf } from '../sketch/smartdim.js'
import { fmt } from '../sketch/expr.js'
import { apexDistance, cornerInfo, edgeCursor, gripPosition, hitTest, niceGrid, snapPoint, withoutRepeatedLast } from './hit.js'
import { roundPatch } from './roundPatch.js'
import { inViewOrder } from './viewOrder.js'
import './BuilderCanvas.css'

// The Component Builder's drawing surface.
//
// It shows the evaluated sketch (micrometers, y up) and turns mouse gestures into edits of the definition. The drawing
// tools add rectangles, polygons, circles, paths and pins. The Select tool drags a vertex, a side (along its normal), a
// whole shape, a pin or a fillet grip. Each edit is computed from the definition as it was when the gesture started
// (sketch/solve.js decides what each drag changes), shown live as a draft, and committed on mouse-up.

// Canvas size (pixels) used until the element has been measured.
const FALLBACK = { w: 800, h: 560 }
// Length of a pin's arrow on screen, in pixels.
const PIN_ARROW_PX = 26
const NO_SELECTION = { shapes: new Set(), points: new Set(), edge: null, pin: null }
// Mouse travel (pixels, summed over x and y) before a press counts as a drag.
const DRAG_THRESHOLD_PX = 3
// Mouse travel (pixels) up to which a press and release still count as a click.
const CLICK_SLOP_PX = 4
// A rectangle or circle drawn smaller than this on screen (pixels) is taken as a stray click and dropped.
const MIN_DRAWN_SIZE_PX = 4
// Clicking within this distance (pixels) of a polygon's first point closes it.
const CLOSE_POLYGON_PX = 10
// The Smart dimension tool picks the origin within this distance (pixels).
const ORIGIN_PICK_PX = 10
// Measurement ends snap to corners, pins and circles within this distance (pixels).
const MEASURE_SNAP_PX = 10
// Least distance (pixels) between a corner and its fillet grip. Matches the grip placement in hit.js.
const GRIP_MIN_PX = 18
// Zoom factor per wheel delta unit: exp(-deltaY * rate).
const WHEEL_ZOOM_RATE = 0.0015
// Zoom limits, in pixels per micrometer.
const MIN_SCALE = 1e-3
const MAX_SCALE = 1e6
// Width (micrometers) a newly drawn path gets.
const NEW_PATH_WIDTH_UM = 10
// Grid lines drawn at most along each axis, so a far zoom-out cannot stall rendering.
const MAX_GRID_LINES = 400
const noMeasures = () => ({ done: [], pending: null, from: null, cursor: null })
// The Smart dimension tool's state: the parts picked (one or two), the one under the cursor, which of their measurements
// is shown, the text typed while its value is edited (null when not), and the part chosen to move.
const noSmart = () => ({ picks: [], hover: null, which: 0, edit: null, mover: null })
// Short names of the measurements on the buttons that switch between them.
const SMART_SHORT = { Length: 'length', Distance: 'distance', 'Horizontal (dx)': 'dx', 'Vertical (dy)': 'dy', 'x from the origin': 'x', 'y from the origin': 'y', 'Distance from the origin': 'distance' }

/** Where a pin's arrow ends on screen: PIN_ARROW_PX from (sx, sy) toward `angle` degrees. Screen y points down. */
function pinArrowEnd(sx, sy, angle) {
  const rad = (angle * Math.PI) / 180
  return [sx + Math.cos(rad) * PIN_ARROW_PX, sy - Math.sin(rad) * PIN_ARROW_PX]
}

/** The point of segment [a, b] nearest p, or of its whole line when `clamp` is false. */
function footOn([a, b], p, clamp = true) {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const len2 = dx * dx + dy * dy
  let t = len2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0
  if (clamp) t = Math.max(0, Math.min(1, t))
  return [a[0] + t * dx, a[1] + t * dy]
}

// Coordinates closer than this (micrometers) count as on the same vertical or horizontal line.
const SAME_LINE_TOL_UM = 1e-6
// How far along the overlap of two parallel sides a gap dimension is drawn. Off the middle, where the H and V marks sit.
const GAP_LINE_POSITION = 0.3

/**
 * Where to draw the gap between two parallel sides.
 *
 * Applies to a distance along x (or y) between corners of two different shapes that each lie on a vertical (or
 * horizontal) side. The dimension is drawn straight across, part way along where the two sides overlap, away from the
 * corners.
 *
 * @returns {number[][] | null} [from, to] in micrometers, or null to draw it from corner to corner
 */
function gapLine(defn, ev, c) {
  const k = c.axis === 'x' ? 0 : 1
  // The side through this corner that runs across the measured axis, as its shape, position and extent.
  const span = (pid) => {
    const found = ops.findPoint(defn, pid)
    const p = ev.points[pid]
    if (!found || !p || !found.shape.points) return null
    const n = found.shape.points.length
    const closed = found.shape.kind === 'polygon'
    for (const j of [found.index - 1, found.index + 1]) {
      if (!closed && (j < 0 || j >= n)) continue
      const q = ev.points[found.shape.points[(j + n) % n].id]
      if (q && Math.abs(q[k] - p[k]) < SAME_LINE_TOL_UM) {
        return { shape: found.shape.id, at: p[k], lo: Math.min(p[1 - k], q[1 - k]), hi: Math.max(p[1 - k], q[1 - k]) }
      }
    }
    return null
  }
  const sa = span(c.a)
  const sb = span(c.b)
  if (!sa || !sb || sa.shape === sb.shape) return null
  const lo = Math.max(sa.lo, sb.lo)
  const hi = Math.min(sa.hi, sb.hi)
  if (hi < lo) return null
  const mid = lo + GAP_LINE_POSITION * (hi - lo)
  if (k === 0) return [[sa.at, mid], [sb.at, mid]]
  return [[mid, sa.at], [mid, sb.at]]
}

/** The definition with only the shapes of one chip ('own' or 'facing') to pick from, or all of them ('both'). */
const onFace = (d, face) => {
  if (!face || face === 'both') return d
  return { ...d, shapes: d.shapes.filter((s) => faceOf(s.layer) === face) }
}

// Colors for shapes on a GDS layer of their own, one per GDS layer. None is the metal's yellow or the gap's blue.
const GDS_PALETTE = ['#e8743b', '#3fbfb0', '#c070e0', '#e05f95', '#7cc85a', '#5f9ae8']
// The layer colors a GDS layer's shapes are drawn in. They are custom properties, so a boolean's operands inside take
// them too.
const tintStyle = (c) => ({ '--bc-metal': c, '--bc-gap': c, '--bc-facing-metal': c, '--bc-facing-gap': c })

const pathD = (pts, close = true) => pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join('') + (close ? 'Z' : '')

// Half the side of the box a pin adds to the sketch's bounds, in micrometers.
const PIN_BOUNDS_HALF_UM = 5
// The bounds framed when the sketch is empty, in micrometers.
const EMPTY_BOUNDS = [-100, -60, 100, 60]

/** The bounding box [x0, y0, x1, y1] of points, shifted by [dx, dy]. */
function boxOf(pts, [dx, dy] = [0, 0]) {
  return [
    Math.min(...pts.map((p) => p[0])) + dx,
    Math.min(...pts.map((p) => p[1])) + dy,
    Math.max(...pts.map((p) => p[0])) + dx,
    Math.max(...pts.map((p) => p[1])) + dy,
  ]
}

/** The bounding box of everything drawn: shapes, a repeat's copies, an attachment's other sides and the pins. */
function sketchBounds(ev) {
  let bounds = null
  for (const s of ev.shapes) {
    if (s.kind === 'repeat') {
      // The repeated shape's box, moved by each step.
      const source = ev.shapes.find((o) => o.id === s.of)
      const pts = source?.polygon ?? source?.outline
      if (pts?.length) {
        for (const offset of s.offsets) bounds = unionBounds(bounds, boxOf(pts, offset))
      }
      continue
    }
    const pts = s.polygon ?? s.outline
    if (!pts?.length) continue
    bounds = unionBounds(bounds, boxOf(pts))
  }
  for (const attach of ev.shapes) {
    if (attach.kind !== 'attach') continue
    const pts = ev.shapes.filter((s) => s.template === attach.id).flatMap((s) => s.polygon ?? s.outline ?? [])
    if (!pts.length) continue
    for (const site of attach.sites.slice(1)) {
      bounds = unionBounds(bounds, boxOf(pts.map(([x, y]) => sitePoint(site.matrix, x, y))))
    }
  }
  for (const p of ev.pins) {
    bounds = unionBounds(bounds, [p.x - PIN_BOUNDS_HALF_UM, p.y - PIN_BOUNDS_HALF_UM, p.x + PIN_BOUNDS_HALF_UM, p.y + PIN_BOUNDS_HALF_UM])
  }
  return bounds ?? EMPTY_BOUNDS
}

/** Whether a mouse event has moved more than `threshold` pixels (summed over x and y) from `origin`. */
function movedBeyond(e, origin, threshold) {
  return Math.abs(e.clientX - origin[0]) + Math.abs(e.clientY - origin[1]) > threshold
}

/**
 * The Smart dimension picks after clicking part `f`.
 *
 * A part picked already is let go. A third part starts over with just itself.
 */
function nextSmartPicks(picks, f) {
  if (picks.some((p) => samePick(p, f))) return picks.filter((p) => !samePick(p, f))
  if (picks.length >= 2) return [f]
  return [...picks, f]
}

/** The text of a constraint dimension's label: the value, or for a formula, the formula and the value. */
function dimensionText(value, measured) {
  const rounded = Math.round(measured * 100) / 100
  if (ops.isNumberText(value)) return `${rounded}`
  return `${String(value).replace(/^-/, '')} = ${rounded}`
}

// The marks of constraints drawn as a badge. Distance and length are drawn as dimensions instead.
const BADGE_TEXT = { horizontal: 'H', vertical: 'V', coincident: '●', symmetric: '⇋', distance: null, length: null }

/** Whether a horizontal or vertical constraint's side also has a distance or length dimension. */
function hasDimension(defn, c) {
  if (c.type !== 'horizontal' && c.type !== 'vertical') return false
  return defn.constraints.some(
    (k) => (k.type === 'distance' || k.type === 'length') && ((k.a === c.a && k.b === c.b) || (k.a === c.b && k.b === c.a)),
  )
}

/** The dimension drawn for a distance or length constraint between points a and b. */
function constraintDimension(defn, ev, c, a, b) {
  const k = c.axis === 'x' ? 0 : 1
  const measured = c.type === 'distance' ? Math.abs(b[k] - a[k]) : Math.hypot(b[0] - a[0], b[1] - a[1])
  // A distance along x or y is drawn along that axis from a, with a leader to b when b is off that line. That is the
  // gap between two sides measured from corner to corner.
  const across = c.type === 'distance' ? gapLine(defn, ev, c) : null
  let from = a
  let end = b
  if (across) {
    from = across[0]
    end = across[1]
  } else if (c.type === 'distance') {
    end = c.axis === 'x' ? [b[0], a[1]] : [a[0], b[1]]
  }
  const leader = !across && Math.hypot(end[0] - b[0], end[1] - b[1]) > 1e-9 ? [b, end] : null
  const at = [(from[0] + end[0]) / 2, (from[1] + end[1]) / 2]
  return { key: c.id, at, text: dimensionText(c.value, measured), title: `${c.type} ${c.value}`, dim: true, a: from, b: end, leader }
}

/**
 * The constraint badges and dimensions to draw.
 *
 * `labels` shows the labels of all constraints ('all'), of those on the selection ('selected'), or of none. A side with
 * a dimension shows the dimension, not also its H or V mark.
 */
function constraintBadges(defn, ev, labels, selection) {
  const ownerOf = new Map(defn.shapes.flatMap((s) => (s.points ?? []).map((p) => [p.id, s.id])))
  const onSelection = (pid) => pid && (selection.shapes.has(ownerOf.get(pid)) || selection.points.has(pid))
  const labeled = (c) => labels === 'all' || (labels === 'selected' && [c.a, c.b].some(onSelection))
  const badges = []
  for (const c of defn.constraints) {
    if (!labeled(c)) continue
    const a = ev.points[c.a]
    const b = c.b ? ev.points[c.b] : null
    if (c.type === 'fixed' && a) {
      badges.push({ key: c.id, at: a, text: '⚓', title: `${c.a} is fixed` })
      continue
    }
    if (!a || !b) continue
    const text = BADGE_TEXT[c.type]
    if (!text) {
      badges.push(constraintDimension(defn, ev, c, a, b))
      continue
    }
    if (hasDimension(defn, c)) continue
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
    badges.push({ key: c.id, at: mid, text, title: `${c.type}: ${c.a} → ${c.b}` })
  }
  return badges
}

/**
 * The handles drawn on the shapes.
 *
 * Every corner of a polygon or path gets one, a circle gets its center and rim, and a selected connection gets the
 * points where it leaves its circles, which are dragged around the rim.
 */
function shapeHandles(defn, ev, selectedShapes) {
  const handles = []
  for (const s of defn.shapes) {
    if (s.kind === 'circle') {
      const c = ev.shapes.find((x) => x.id === s.id)
      if (c) {
        handles.push({ key: `${s.id}-center`, at: [c.cx, c.cy], shape: s.id, kind: 'center' }, { key: `${s.id}-rim`, at: [c.cx + c.r, c.cy], shape: s.id, kind: 'rim' })
      }
      continue
    }
    if (s.kind === 'bridge') {
      const bridge = ev.shapes.find((x) => x.id === s.id)
      if (bridge && selectedShapes.has(s.id)) {
        bridgeTouches(bridge.polygon).forEach((t, i) => handles.push({ key: `${s.id}-touch${i}`, at: t.at, shape: s.id, kind: 'touch', end: t.end }))
      }
      continue
    }
    for (const pt of s.points ?? []) {
      const at = ev.points[pt.id]
      if (at) handles.push({ key: pt.id, pid: pt.id, at, shape: s.id, kind: 'vertex' })
    }
  }
  return handles
}

/**
 * The labels of the attachments' sides and the pins their copies get.
 *
 * Each side's name is placed where its copy is. The first side is the one drawn, so only the other sides get pin copies.
 */
function attachmentLabels(ev, attachById) {
  const siteLabels = []
  const sitePins = []
  for (const a of attachById.values()) {
    const pts = ev.shapes.filter((x) => x.template === a.id).flatMap((x) => x.polygon ?? x.outline ?? [])
    if (!pts.length) continue
    const c = [pts.reduce((t, p) => t + p[0], 0) / pts.length, pts.reduce((t, p) => t + p[1], 0) / pts.length]
    a.sites.forEach((site, i) => {
      siteLabels.push({ key: `${a.id}-${site.name}`, at: sitePoint(site.matrix, ...c), text: site.name, on: site.on, first: i === 0, attach: a.id })
      if (i === 0) return
      for (const pinName of a.pins) {
        const pin = (site.pins ?? ev.pins).find((p) => p.name === pinName)
        if (!pin) continue
        const [x, y] = sitePoint(site.matrix, pin.x, pin.y)
        const name = attachPinNames({ pins: a.pins, sites: [site] }).find((n) => n === site.name || n === `${pinName}_${site.name}`)
        sitePins.push({ key: `${a.id}-${site.name}-${pinName}`, x, y, angle: siteAngle(pin.angle, site.angle, site.mirror), name, on: site.on })
      }
    })
  }
  return { siteLabels, sitePins }
}

/** What dragging a corner's grip sets: 'chamfer' for a chamfered corner without a fillet, else 'fillet'. */
function gripCornerKind(corner) {
  if (Number(corner?.chamfer) > 0 && !(Number(corner?.fillet) > 0)) return 'chamfer'
  return 'fillet'
}

/**
 * The unit normal of side `index` of a shape, pointing out of a polygon.
 *
 * Computed on the evaluation from the start of the drag, so the side moves along a fixed direction. A polygon wound
 * clockwise (negative area) has its normal flipped.
 */
function sideNormal(shape, evaluation, index) {
  const pa = evaluation.points[shape.points[index].id]
  const pb = evaluation.points[shape.points[(index + 1) % shape.points.length].id]
  const len = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) || 1
  const area = ops.twiceArea(shape.points.map((p) => evaluation.points[p.id]))
  const sign = shape.kind !== 'polygon' || area >= 0 ? 1 : -1
  return [(sign * (pb[1] - pa[1])) / len, (-sign * (pb[0] - pa[0])) / len]
}

/** The mouse cursor over the canvas, from what is under the pointer and the tool. */
function cursorFor(hover, tool, defn, ev) {
  const type = hover?.type
  if (type === 'vertex' || type === 'grip' || type === 'bridge-end') return 'pointer'
  if (type === 'edge') return edgeCursor(defn, ev, hover.sid, hover.index)
  if (type === 'shape') return 'move'
  if (tool === 'select') return 'default'
  return 'crosshair'
}

/** The hint under the canvas while the Smart dimension tool waits for a pick. */
function smartHint(smartView, pickCount) {
  const reason = smartView?.reason
  if (reason !== undefined && reason !== null) return reason
  if (pickCount === 0) return 'Pick a corner, a side or the origin'
  if (pickCount === 1) return 'Pick a second part to measure between, or click the value'
  return 'Click the value to set it · pick again to start over'
}

/**
 * The Component Builder's drawing surface.
 *
 * @param {object} props
 * @param {object} props.defn the sketch definition
 * @param {object} props.ev the evaluateDetailed result, plus `corner` ({ pid: { fillet, chamfer } })
 * @param {string} props.tool the active tool: 'select', 'rect', 'circle', 'polygon', 'path', 'pin', 'dimension',
 *   'fillet', 'bridge', 'delete', 'measure' or 'smart'
 * @param {string} props.layer the layer new shapes are drawn on
 * @param {object} [props.selection] { shapes: Set, points: Set, edge, pin }, plus `edges` for several sides
 * @param {number} [props.grid=0] grid snap pitch in micrometers; 0 turns it off
 * @param {boolean} [props.snapVertices=true] whether points snap to existing vertices
 * @param {string | null} [props.pendingPoint=null] the corner picked first by the Dimension tool
 * @param {(selection: object) => void} [props.onSelection]
 * @param {(defn: object) => void} [props.onDraft] shows a live, uncommitted edit
 * @param {(defn: object) => void} [props.onCommit] commits an edit as one undo step
 * @param {(tool: string) => void} [props.onTool] switches the tool
 * @param {(message: string | null) => void} [props.onNotice] shows or clears a notice
 * @param {(pid: string) => void} [props.onPickPoint] a corner clicked with the Dimension tool
 * @param {(pid: string) => void} [props.onCornerClick] a corner clicked with the Fillet tool
 * @param {(hit: object | null) => void} [props.onDeleteHit] what was clicked with the Delete tool
 * @param {() => void} [props.onConnect] offered as a Connect button when the selection is two circles that can be joined
 * @param {(measured: Array<{fa: object | null, fb: object | null}> | null) => void} [props.onMeasured] called with the
 *   parts of the drawing every measurement went between, the last one last. A part is a corner
 *   { kind: 'vertex', pid } or a side { kind: 'edge', sid, index }, and null for an end on neither. Called with null
 *   when the measurements are cleared.
 * @param {string} [props.labels='all'] which constraint labels show: 'all', 'selected' or none
 * @param {boolean} [props.showOffSides=true] whether an attachment's sides that are off are drawn as ghosts
 * @param {object | null} [props.cue=null] what the parameter pointed at in the Parameters tab stands for
 * @param {string} [props.face='both'] the chip whose shapes can be picked: 'own', 'facing' or 'both'
 * @param {string[] | null} [props.order=null] the view-only drawing order of shape ids
 *
 * The Smart dimension tool ('smart') keeps its picks here and commits what its value editor sets (sketch/smartdim.js).
 */
export default function BuilderCanvas({
  defn,
  ev,
  tool,
  layer,
  selection = NO_SELECTION,
  grid = 0,
  snapVertices = true,
  pendingPoint = null,
  onSelection,
  onDraft,
  onCommit,
  onTool,
  onNotice,
  onPickPoint,
  onCornerClick,
  onDeleteHit,
  onConnect,
  onMeasured,
  labels = 'all',
  showOffSides = true,
  cue = null,
  face = 'both',
  order = null,
}) {
  const wrapRef = useRef(null)
  const [size, setSize] = useState(FALLBACK)
  const [camera, setCamera] = useState(null)
  const [hover, setHoverNow] = useState(null)
  // Hit tests make a new object on every mouse move. Keeping the old one when nothing changed means the canvas
  // re-renders only when what is under the pointer changes.
  const setHover = useCallback((next) => {
    setHoverNow((prev) => {
      if (prev === next) return prev
      if (prev && next && JSON.stringify(prev) === JSON.stringify(next)) return prev
      return next
    })
  }, [])
  const maskPrefix = `bcm${useId().replace(/[^A-Za-z0-9]/g, '')}`
  // The Tangent tool's first circle.
  const [bridgeFrom, setBridgeFrom] = useState(null)
  // { kind: 'polygon' | 'path', pts } while points are being clicked.
  const [creating, setCreating] = useState(null)
  // The rubber band of a rectangle or circle, or the next polygon point.
  const [preview, setPreview] = useState(null)
  const [snapMark, setSnapMark] = useState(null)
  // The Measure tool's measurements in micrometers. `from` is the part of the drawing the pending end is on.
  const [measures, setMeasures] = useState(noMeasures)
  const [smart, setSmart] = useState(noSmart)
  const gesture = useRef(null)
  // Set once the user pans or zooms, which stops the automatic framing.
  const touched = useRef(false)
  // The latest props and state, for window listeners that outlive a render.
  const latest = useRef({})
  // What is under a point, among the shapes of the chips shown, in drawing order.
  const hitOn = (d, e, ...rest) => {
    const { face: shownFace, order: viewOrder } = latest.current
    const drawn = { ...e, shapes: inViewOrder(e.shapes, viewOrder) }
    return hitTest(onFace(d, shownFace), onFace(drawn, shownFace), ...rest)
  }

  // View
  const bounds = useMemo(() => sketchBounds(ev), [ev])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return undefined
    const measure = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) setSize({ w: el.clientWidth, h: el.clientHeight })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Frame the sketch when it first appears and on resize, until the user pans or zooms.
  useEffect(() => {
    if (!touched.current) setCamera(fitCamera(padded(bounds), size))
  }, [size.w, size.h, camera === null])
  const cam = useMemo(() => camera ?? { cx: 0, cy: 0, scale: 1 }, [camera])
  const toScreen = useCallback((x, y) => [(x - cam.cx) * cam.scale + size.w / 2, size.h / 2 - (y - cam.cy) * cam.scale], [cam, size])
  const toWorld = useCallback((sx, sy) => [(sx - size.w / 2) / cam.scale + cam.cx, (size.h / 2 - sy) / cam.scale + cam.cy], [cam, size])
  latest.current = { defn, ev, tool, layer, selection, grid, snapVertices, cam, toWorld, creating, bridgeFrom, smart, face, order }

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return undefined
    const onWheel = (e) => {
      e.preventDefault()
      touched.current = true
      const rect = el.getBoundingClientRect()
      const sx = e.clientX - rect.left
      const sy = e.clientY - rect.top
      setCamera((c) => {
        const base = c ?? { cx: 0, cy: 0, scale: 1 }
        const scale = Math.min(Math.max(base.scale * Math.exp(-e.deltaY * WHEEL_ZOOM_RATE), MIN_SCALE), MAX_SCALE)
        // Zoom about the cursor: the world point under it stays put.
        const wx = (sx - size.w / 2) / base.scale + base.cx
        const wy = (size.h / 2 - sy) / base.scale + base.cy
        return { scale, cx: wx - (sx - size.w / 2) / scale, cy: wy - (size.h / 2 - sy) / scale }
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [size])

  const fit = () => {
    touched.current = false
    setCamera(fitCamera(padded(bounds), size))
  }

  // Mouse to world
  const worldOf = (e) => {
    const rect = wrapRef.current.getBoundingClientRect()
    return latest.current.toWorld(e.clientX - rect.left, e.clientY - rect.top)
  }
  // Snaps a world point as the settings say and shows the snap mark. Pass { vertices: false } to snap to the grid only.
  const snap = (p, opts = {}) => {
    const { ev: current, cam: camNow, grid: gridPitch, snapVertices: toVertices } = latest.current
    const pitch = gridPitch > 0 ? gridPitch : 0
    const snapped = snapPoint(p, current, camNow.scale, { grid: pitch, vertices: toVertices && opts.vertices !== false })
    setSnapMark(snapped.to ? snapped.point : null)
    return snapped
  }

  const startWindowGestures = () => {
    window.addEventListener('mousemove', windowMove)
    window.addEventListener('mouseup', windowUp)
  }
  const stopWindowGestures = () => {
    window.removeEventListener('mousemove', windowMove)
    window.removeEventListener('mouseup', windowUp)
  }
  const windowMove = useCallback((e) => latest.current.onMove?.(e), [])
  const windowUp = useCallback((e) => latest.current.onUp?.(e), [])
  useEffect(() => () => {
    window.removeEventListener('mousemove', windowMove)
    window.removeEventListener('mouseup', windowUp)
  }, [windowMove, windowUp])

  // Gestures

  // Selects `next`, or with `additive` (Shift) adds it to the selection. Shift on what is already selected takes it out:
  // a corner (with its shape, when none of the shape's other corners stays selected), or a shape with its corners.
  function select(next, additive) {
    if (!additive) return onSelection?.(next)
    const cur = latest.current.selection
    const ownerOf = (pid) => latest.current.defn.shapes.find((s) => s.points?.some((p) => p.id === pid))?.id
    if (next.points.size && [...next.points].every((p) => cur.points.has(p))) {
      const points = new Set([...cur.points].filter((p) => !next.points.has(p)))
      const kept = new Set([...points].map(ownerOf))
      const shapes = new Set([...cur.shapes].filter((s) => !next.shapes.has(s) || kept.has(s)))
      return onSelection?.(withSidesOf(cur, shapes, points))
    }
    if (!next.points.size && next.shapes.size && !next.edge && !next.pin && [...next.shapes].every((s) => cur.shapes.has(s))) {
      const shapes = new Set([...cur.shapes].filter((s) => !next.shapes.has(s)))
      const points = new Set([...cur.points].filter((p) => !next.shapes.has(ownerOf(p))))
      return onSelection?.(withSidesOf(cur, shapes, points))
    }
    onSelection?.({
      shapes: new Set([...cur.shapes, ...next.shapes]),
      points: new Set([...cur.points, ...next.points]),
      edge: next.edge ?? cur.edge,
      ...(cur.edges ? { edges: cur.edges } : {}),
      pin: next.pin ?? cur.pin,
    })
  }
  // `cur` with these shapes and corners. Its sides on shapes no longer selected are let go.
  function withSidesOf(cur, shapes, points) {
    const edges = pickedSides(cur).filter((x) => shapes.has(x.sid))
    return { ...cur, shapes, points, edge: cur.edge && shapes.has(cur.edge.sid) ? cur.edge : null, ...(cur.edges ? { edges } : {}) }
  }

  function onMouseDown(e) {
    if (e.button === 1 || e.button === 2) {
      e.preventDefault()
      gesture.current = { kind: 'pan', last: [e.clientX, e.clientY] }
      touched.current = true
      startWindowGestures()
      return
    }
    if (e.button !== 0) return
    const { defn: d0, ev: ev0, tool: t, cam: c, selection: sel, layer: lay } = latest.current
    const world = worldOf(e)
    const hit = hitOn(d0, ev0, world, c.scale, sel)
    setHover(null)

    if (t === 'select') {
      if (hit?.type === 'grip') {
        const f = ops.findPoint(d0, hit.pid)
        const pts = f.shape.points.map((p) => ev0.points[p.id])
        const info = cornerInfo(pts, f.index, f.shape.kind === 'polygon')
        gesture.current = { kind: 'grip', pid: hit.pid, info, corner: gripCornerKind(ev0.corner?.[hit.pid]), d0 }
      } else if (hit?.type === 'bridge-end') {
        gesture.current = { kind: 'bridge-end', sid: hit.sid, end: hit.end, d0 }
      } else if (hit?.type === 'vertex') {
        if (hit.circle) {
          select(selectionOf([hit.sid]), e.shiftKey)
          gesture.current = { kind: 'circle-handle', sid: hit.sid, part: hit.circle, d0 }
        } else {
          select(selectionOf([hit.sid], [hit.pid]), e.shiftKey)
          gesture.current = { kind: 'vertex', pid: hit.pid, d0, moved: false }
        }
      } else if (hit?.type === 'pin') {
        select(pinSelection(hit.name), false)
        gesture.current = { kind: 'pin', name: hit.name, d0 }
      } else if (hit?.type === 'edge') {
        // Shift adds or removes one side, to set several sides to one length.
        if (e.shiftKey) onSelection?.(toggleSide(sel, { sid: hit.sid, index: hit.index }))
        else select(selectionOf([hit.sid], [], { sid: hit.sid, index: hit.index }), false)
        gesture.current = { kind: 'edge', sid: hit.sid, index: hit.index, start: world, d0, ev0 }
      } else if (hit?.type === 'shape') {
        select(selectionOf([hit.sid]), e.shiftKey)
        gesture.current = { kind: 'move', sid: hit.sid, start: world, d0 }
      } else {
        if (!e.shiftKey) onSelection?.(NO_SELECTION)
        gesture.current = { kind: 'pan', last: [e.clientX, e.clientY], clear: true }
      }
      gesture.current.origin = [e.clientX, e.clientY]
      startWindowGestures()
      return
    }

    if (t === 'rect' || t === 'circle') {
      const start = snap(world).point
      gesture.current = { kind: t, start, origin: [e.clientX, e.clientY] }
      setPreview({ kind: t, a: start, b: start })
      startWindowGestures()
      return
    }

    // Click tools act on mouse-up, so a drag can still pan with the middle button. Remember where the press started.
    gesture.current = { kind: 'click', world, hit, origin: [e.clientX, e.clientY], shift: e.shiftKey, lay }
    startWindowGestures()
  }

  latest.current.onMove = (e) => {
    const g = gesture.current
    if (!g) return
    const { cam: camNow } = latest.current
    if (g.kind === 'pan') {
      const dx = e.clientX - g.last[0]
      const dy = e.clientY - g.last[1]
      g.last = [e.clientX, e.clientY]
      // A middle- or right-button pan has no origin, so it never counts as moved.
      g.moved = g.moved || Math.abs(e.clientX - g.origin?.[0]) + Math.abs(e.clientY - g.origin?.[1]) > DRAG_THRESHOLD_PX
      touched.current = true
      setCamera((current) => {
        const base = current ?? camNow
        return { ...base, cx: base.cx - dx / base.scale, cy: base.cy + dy / base.scale }
      })
      return
    }
    g.moved = g.moved || movedBeyond(e, g.origin, DRAG_THRESHOLD_PX)
    if (!g.moved && g.kind !== 'rect' && g.kind !== 'circle') return
    const world = worldOf(e)
    // A side or a whole shape moves in steps of the grid when the grid is on.
    const onGrid = (v) => {
      const pitch = latest.current.grid
      if (pitch > 0) return Math.round(v / pitch) * pitch
      return v
    }
    if (g.kind === 'vertex') {
      const target = snap(world, { vertices: false }).point
      g.latest = dragPoint(g.d0, g.pid, target)
      onDraft?.(g.latest)
    } else if (g.kind === 'circle-handle') {
      g.latest = dragCircle(g.d0, g.sid, g.part, snap(world, { vertices: false }).point)
      onDraft?.(g.latest)
    } else if (g.kind === 'bridge-end') {
      // a place no connection of its style can start from keeps the last one that worked
      const next = dragBridge(g.d0, g.sid, g.end, world)
      if (next) {
        g.latest = next
        onDraft?.(next)
      }
    } else if (g.kind === 'pin') {
      g.latest = dragPin(g.d0, g.name, snap(world).point)
      onDraft?.(g.latest)
    } else if (g.kind === 'edge') {
      const shape = g.d0.shapes.find((s) => s.id === g.sid)
      const n = sideNormal(shape, g.ev0, g.index)
      const dist = onGrid((world[0] - g.start[0]) * n[0] + (world[1] - g.start[1]) * n[1])
      g.latest = dragEdge(g.d0, g.ev0, g.sid, g.index, dist)
      onDraft?.(g.latest)
    } else if (g.kind === 'move') {
      const dx = onGrid(world[0] - g.start[0])
      const dy = onGrid(world[1] - g.start[1])
      g.latest = ops.translateShape(g.d0, g.sid, ops.round(dx), ops.round(dy))
      onDraft?.(g.latest)
    } else if (g.kind === 'grip') {
      const dist = apexDistance(g.info, world)
      const cornerSize = g.corner === 'chamfer' ? dist / Math.cos(g.info.theta / 2) : radiusForApex(dist, g.info.theta)
      // Grip drags set the radius or chamfer in steps of 0.1 um.
      const stepped = Math.round(cornerSize * 10) / 10
      g.latest = dragCorner(g.d0, g.pid, g.corner, stepped)
      onDraft?.(g.latest)
    } else if (g.kind === 'rect' || g.kind === 'circle') {
      setPreview({ kind: g.kind, a: g.start, b: snap(world).point })
    }
  }

  latest.current.onUp = (e) => {
    const g = gesture.current
    gesture.current = null
    stopWindowGestures()
    setSnapMark(null)
    if (!g) return
    const { defn: d0, layer: lay, ev: ev0, tool: t } = latest.current
    if (g.kind === 'pan') {
      if (g.clear) setHover(null)
      return
    }
    if (g.latest) {
      onCommit?.(g.latest)
      return
    }
    if (g.kind === 'rect' || g.kind === 'circle') {
      setPreview(null)
      const b = snap(worldOf(e)).point
      setSnapMark(null)
      const [a0, a1] = g.start
      const drawnSize = g.kind === 'rect' ? Math.abs(b[0] - a0) + Math.abs(b[1] - a1) : Math.hypot(b[0] - a0, b[1] - a1)
      if (drawnSize * latest.current.cam.scale < MIN_DRAWN_SIZE_PX) return
      let made
      if (g.kind === 'rect') {
        made = ops.addRect(d0, Math.min(a0, b[0]), Math.min(a1, b[1]), Math.max(a0, b[0]), Math.max(a1, b[1]), lay)
      } else {
        made = ops.addCircle(d0, a0, a1, Math.hypot(b[0] - a0, b[1] - a1), lay)
      }
      onCommit?.(made.defn)
      onSelection?.(selectionOf([made.shapeId]))
      onTool?.('select')
      return
    }
    if (g.kind === 'click' && !movedBeyond(e, g.origin, CLICK_SLOP_PX)) {
      handleClick(t, g, d0, ev0)
    }
  }

  // Acts on a click with the click tools: the polygon and path points, pins, the Dimension and Fillet corner picks, the
  // Tangent tool's circles, Delete, Measure and Smart dimension.

  function handleClick(t, g, d0, ev0) {
    const { hit } = g
    if (t === 'polygon' || t === 'path') {
      const cur = latest.current.creating
      const p = snap(g.world).point
      if (!cur) return setCreating({ kind: t, pts: [p] })
      const first = cur.pts[0]
      const scale = latest.current.cam.scale
      const closesPolygon = t === 'polygon' && cur.pts.length >= 3 && Math.hypot(p[0] - first[0], p[1] - first[1]) * scale < CLOSE_POLYGON_PX
      if (closesPolygon) return finishCreating(cur.pts)
      return setCreating({ ...cur, pts: [...cur.pts, p] })
    }
    if (t === 'pin') {
      if (hit?.type === 'edge') {
        const r = ops.pinOnEdge(d0, ev0, hit.sid, hit.index)
        if (r.error) return onNotice?.(r.error)
        onCommit?.(r.defn)
        onSelection?.(pinSelection(r.name))
        return onTool?.('select')
      }
      const p = snap(g.world).point
      const r = ops.addPin(d0, { x: ops.round(p[0]), y: ops.round(p[1]) })
      onCommit?.(r.defn)
      onSelection?.(pinSelection(r.name))
      return onTool?.('select')
    }
    if (t === 'dimension') {
      if (hit?.type === 'vertex' && hit.pid) onPickPoint?.(hit.pid)
      else onNotice?.('Click a vertex')
      return undefined
    }
    if (t === 'fillet') {
      if (hit?.type === 'vertex' && hit.pid) onCornerClick?.(hit.pid)
      else onNotice?.('Click a corner')
      return undefined
    }
    if (t === 'bridge') {
      // The Tangent tool joins two circles: click one, then the other.
      const picked = hit?.sid && d0.shapes.find((x) => x.id === hit.sid)
      if (!picked || picked.kind !== 'circle') return onNotice?.('Click a circle')
      const first = latest.current.bridgeFrom
      if (!first) return setBridgeFrom(picked.id)
      if (first === picked.id) return setBridgeFrom(null)
      const r = ops.addBridge(d0, first, picked.id, ev0, g.lay)
      setBridgeFrom(null)
      if (r.error) return onNotice?.(r.error)
      onCommit?.(r.defn)
      onSelection?.(selectionOf([r.shapeId]))
      return undefined
    }
    if (t === 'delete') {
      onDeleteHit?.(hit)
    }
    if (t === 'measure') addMeasurePoint(g.world, g.shift)
    if (t === 'smart') {
      // Clicking a part picks it. Clicking nothing lets go of the picks.
      const f = smartPick(g.world)
      setSmart((m) => {
        if (!f) return noSmart()
        return { ...m, picks: nextSmartPicks(m.picks, f), which: 0, edit: null, mover: null }
      })
    }
    return undefined
  }

  // What the Smart dimension tool picks at `world`: a corner, a side, or the origin when near it.
  function smartPick(world) {
    const { defn: d0, ev: current, cam: camNow } = latest.current
    const hit = hitOn(d0, current, world, camNow.scale)
    if (hit?.type === 'vertex' && hit.pid) return { kind: 'vertex', pid: hit.pid }
    if (hit?.type === 'edge') return { kind: 'edge', sid: hit.sid, index: hit.index }
    if (Math.hypot(world[0], world[1]) * camNow.scale <= ORIGIN_PICK_PX) return { kind: 'origin' }
    return null
  }

  // Adds the polygon or path being clicked, from `pts`, and goes back to the Select tool.
  function finishCreating(pts) {
    const { defn: d0, layer: lay } = latest.current
    const creatingNow = latest.current.creating
    if (!creatingNow) return
    const kind = creatingNow.kind
    const min = kind === 'polygon' ? 3 : 2
    if (pts.length < min) {
      onNotice?.(`A ${kind} needs at least ${min} points`)
      return
    }
    const made = kind === 'polygon' ? ops.addPolygon(d0, pts, lay) : ops.addPath(d0, pts, NEW_PATH_WIDTH_UM, lay)
    setCreating(null)
    setPreview(null)
    onCommit?.(made.defn)
    onSelection?.(selectionOf([made.shapeId]))
    onTool?.('select')
  }

  // Hover feedback while no button is held: what is under the pointer, the live measurement, and the snap mark.
  function onMouseMoveLocal(e) {
    if (gesture.current) return
    const world = worldOf(e)
    const { defn: d0, ev: ev0, cam: camNow, selection: sel, tool: t } = latest.current
    if (t === 'select' || t === 'dimension' || t === 'fillet' || t === 'delete' || t === 'bridge') setHover(hitOn(d0, ev0, world, camNow.scale, sel))
    if (t === 'measure' || t === 'smart') {
      // Only corners and sides can be measured, so only they light up.
      const on = hitOn(d0, ev0, world, camNow.scale)
      const measurable = on?.type === 'edge' || (on?.type === 'vertex' && on.pid)
      setHover(measurable ? on : null)
      if (t === 'measure') {
        setMeasures((m) => {
          if (!m.pending) return m
          return { ...m, cursor: measurePick(world, e.shiftKey, m).at }
        })
      } else {
        const f = smartPick(world)
        setSmart((m) => {
          if (samePick(m.hover, f) || (!m.hover && !f)) return m
          return { ...m, hover: f }
        })
      }
    } else if (latest.current.creating) {
      setPreview({ kind: 'next', a: snap(world).point })
    } else if (t !== 'select') {
      snap(world)
    }
  }

  // A double click finishes the polygon or path being clicked, or with the Select tool adds a corner on a side.
  function onDoubleClick(e) {
    const { defn: d0, ev: ev0, cam: camNow, selection: sel, creating: creatingNow, tool: t } = latest.current
    if (creatingNow) {
      // The double click's second click added the same point again: drop it.
      return finishCreating(withoutRepeatedLast(creatingNow.pts))
    }
    if (t !== 'select') return undefined
    const world = worldOf(e)
    const hit = hitOn(d0, ev0, world, camNow.scale, sel)
    if (hit?.type === 'edge') {
      const r = ops.insertPoint(d0, hit.sid, hit.index, ...snap(world, { vertices: false }).point)
      onCommit?.(r.defn)
      onSelection?.(selectionOf([hit.sid], [r.pointId]))
    }
    return undefined
  }

  // Keyboard: Enter finishes a polygon or path, Escape cancels it, Backspace removes the last point.
  useEffect(() => {
    const onKey = (e) => {
      // Typing in a field (a size, a name) is not a canvas command. Backspace there deletes a character, not a point.
      const target = e.target
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return
      if (e.key === 'Escape') setBridgeFrom(null)
      const creatingNow = latest.current.creating
      if (!creatingNow) return
      if (e.key === 'Escape') {
        setCreating(null)
        setPreview(null)
      } else if (e.key === 'Enter') {
        finishCreating(creatingNow.pts)
      } else if (e.key === 'Backspace') {
        e.preventDefault()
        setCreating(creatingNow.pts.length > 1 ? { ...creatingNow, pts: creatingNow.pts.slice(0, -1) } : null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useEffect(() => {
    if (tool !== 'polygon' && tool !== 'path') {
      setCreating(null)
      setPreview(null)
    }
    if (tool !== 'measure') setMeasures(noMeasures())
    if (tool !== 'smart') setSmart(noSmart())
    if (tool !== 'bridge') setBridgeFrom(null)
  }, [tool])

  // Smart dimension: Esc first stops editing the value, then lets go of the picks. Only after that does the page's Esc
  // leave the tool, which is why this listens in the capture phase.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || latest.current.tool !== 'smart') return
      const m = latest.current.smart
      if (m.edit === null && !m.picks.length) return
      e.preventDefault()
      setSmart((current) => {
        if (current.edit !== null) return { ...current, edit: null }
        return noSmart()
      })
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  // Sets the value typed in the Smart dimension editor, as a constraint or by moving `mover` once.
  function applySmart(dimension, mode, mover) {
    const r = applyDim(defn, dimension, mode, smart.edit, mover)
    if (r.error) return onNotice?.(r.error)
    onCommit?.(r.defn)
    onNotice?.(null)
    return setSmart((m) => ({ ...m, edit: null }))
  }

  // Snaps a measurement end to corners, pins, circle centers and rims. Shift keeps it level or plumb with `from`.
  function measureSnap(world, shift, from) {
    const { ev: current, cam: camNow } = latest.current
    const targets = Object.values(current.points).map((at) => ({ at }))
    for (const pin of current.pins) targets.push({ at: [pin.x, pin.y] })
    for (const shape of current.shapes) {
      if (shape.kind !== 'circle') continue
      const { cx, cy, r } = shape
      targets.push({ at: [cx, cy] }, { at: [cx + r, cy] }, { at: [cx - r, cy] }, { at: [cx, cy + r] }, { at: [cx, cy - r] })
    }
    const hit = nearestCandidate(world, targets, MEASURE_SNAP_PX / camNow.scale)
    const p = hit ? [...hit.at] : world
    return shift && from ? constrainAxis(from, p) : p
  }

  // Finds an end of a measurement.
  //
  // An end on a corner or a side of a shape lets the distance become a parameter. Failing that, the end is a point
  // snapped to pins and circles. An end on a side, after a start on a corner or a side, is the foot of that start on the
  // side, so the measurement is square to it.
  function measurePick(world, shift, m) {
    const { defn: d0, ev: current, cam: camNow } = latest.current
    const hit = hitOn(d0, current, world, camNow.scale)
    if (hit?.type === 'vertex' && hit.pid) return { at: [...current.points[hit.pid]], feature: { kind: 'vertex', pid: hit.pid } }
    if (hit?.type === 'edge') {
      const side = sideOf(d0, current, hit.sid, hit.index)
      if (side) {
        const square = m.pending && m.from ? footOn(side.at, m.pending, false) : null
        // A start on this side's own line has no distance square to it, so take where the cursor is on the side.
        const hasSquare = square && Math.hypot(square[0] - m.pending[0], square[1] - m.pending[1]) > 1e-9
        const at = hasSquare ? square : footOn(side.at, world)
        return { at, feature: { kind: 'edge', sid: hit.sid, index: hit.index } }
      }
    }
    return { at: measureSnap(world, shift, m.pending), feature: null }
  }

  // Adds a measurement end. The first click starts a measurement and the second finishes it.
  function addMeasurePoint(world, shift) {
    const m = measures
    const p = measurePick(world, shift, m)
    if (!m.pending) return setMeasures({ ...m, pending: p.at, from: p.feature, cursor: p.at })
    let a = m.pending
    // From a side to a corner, the measurement leaves the side square to it.
    if (m.from?.kind === 'edge' && p.feature?.kind === 'vertex') {
      const side = sideOf(defn, ev, m.from.sid, m.from.index)
      if (side) a = footOn(side.at, p.at, false)
    }
    const done = [...m.done, { a, b: p.at, fa: m.from, fb: p.feature }]
    setMeasures({ done, pending: null, from: null, cursor: null })
    onMeasured?.(done.map((x) => ({ fa: x.fa, fb: x.fb })))
    return undefined
  }

  // Drawing

  // The SVG transform from world micrometers (y up) to screen pixels (y down).
  const world = `matrix(${cam.scale} 0 0 ${-cam.scale} ${size.w / 2 - cam.cx * cam.scale} ${size.h / 2 + cam.cy * cam.scale})`
  const pitch = niceGrid(cam.scale)
  const gridLines = useMemo(() => {
    const x0 = cam.cx - size.w / 2 / cam.scale
    const x1 = cam.cx + size.w / 2 / cam.scale
    const y0 = cam.cy - size.h / 2 / cam.scale
    const y1 = cam.cy + size.h / 2 / cam.scale
    const xs = []
    const ys = []
    for (let x = Math.ceil(x0 / pitch) * pitch; x <= x1 && xs.length < MAX_GRID_LINES; x += pitch) xs.push(x)
    for (let y = Math.ceil(y0 / pitch) * pitch; y <= y1 && ys.length < MAX_GRID_LINES; y += pitch) ys.push(y)
    return { xs, ys, x0, x1, y0, y1 }
  }, [cam, size, pitch])

  const shapeById = new Map(defn.shapes.map((s) => [s.id, s]))
  // The shapes in the view's order (Bring to front, Send to back), the last on top.
  const view = { ...ev, shapes: inViewOrder(ev.shapes, order) }
  const selectedShapes = selection.shapes
  // Corners show on the selected shapes and on everything a selected boolean combines, so its junctions can be picked.
  const cornersShown = new Set(selectedShapes)
  const showInside = (sid) => {
    const s = defn.shapes.find((x) => x.id === sid)
    if (s?.kind === 'boolean') {
      for (const o of [...s.a, ...s.b]) {
        cornersShown.add(o)
        showInside(o)
      }
    }
  }
  selectedShapes.forEach(showInside)
  const handles = shapeHandles(defn, ev, selectedShapes)
  const badges = constraintBadges(defn, ev, labels, selection)

  const evById = new Map(ev.shapes.map((x) => [x.id, x]))
  const attachById = new Map(ev.shapes.filter((x) => x.kind === 'attach').map((x) => [x.id, x]))
  const { siteLabels, sitePins } = attachmentLabels(ev, attachById)

  // Draws a boolean as the shapes it combines, in its colors, cut to the result by SVG masks (white shows, black hides).
  // A minus B is A under a mask of everything but B. The overlap is A under a mask of B. Either but not both is both of
  // those.
  function drawBoolean(o, cls, key, tag = {}) {
    const part = (id, c, k) => {
      const x = evById.get(id)
      if (!x) return null
      if (x.kind === 'boolean') return drawBoolean(x, c, k)
      return drawShape(x, c, k)
    }
    const side = (ids, c, k) => ids.map((id) => part(id, c, `${k}-${id}`))
    const id = (n) => `${maskPrefix}-${key}-${n}`.replace(/[^A-Za-z0-9_-]/g, '_')
    const mask = (n, keep, ids) => (
      <mask id={id(n)} maskContentUnits="userSpaceOnUse">
        {!keep && <rect x={-1e7} y={-1e7} width={2e7} height={2e7} fill="#fff" />}
        <g className={keep ? 'bc-mask-keep' : 'bc-mask-cut'}>{side(ids, '', `${key}-m${n}`)}</g>
      </mask>
    )
    const g = { ...tag, className: 'bc-boolean', 'data-op': o.op }
    let defs = []
    let body
    if (o.op === 'union') body = side([...o.a, ...o.b], cls, key)
    else if (o.op === 'subtract' || o.op === 'intersect') {
      defs = [mask(0, o.op === 'intersect', o.b)]
      body = <g mask={`url(#${id(0)})`}>{side(o.a, cls, `${key}-a`)}</g>
    } else {
      defs = [mask(0, false, o.b), mask(1, false, o.a)]
      body = (
        <>
          <g mask={`url(#${id(0)})`}>{side(o.a, cls, `${key}-a`)}</g>
          <g mask={`url(#${id(1)})`}>{side(o.b, cls, `${key}-b`)}</g>
        </>
      )
    }
    // Rounded corners of the result: a corner pointing out is cut off by a mask, a junction is filled in by a patch.
    const patches = (o.rounds ?? []).map((r) => ({ at: r.at, ...roundPatch(ev, o, r, defn.settings?.arc_resolution ?? 8) })).filter((x) => x.points)
    const d = (pts) => `M${pts.map((q) => q.join(',')).join('L')}Z`
    const cuts = patches.filter((x) => !x.add)
    if (cuts.length) {
      defs = [
        ...defs,
        <mask key="r" id={id('r')} maskContentUnits="userSpaceOnUse">
          <rect x={-1e7} y={-1e7} width={2e7} height={2e7} fill="#fff" />
          {cuts.map((x, i) => <path key={i} d={d(x.points)} fill="#000" />)}
        </mask>,
      ]
      body = <g mask={`url(#${id('r')})`}>{body}</g>
    }
    return (
      <g key={key} {...g}>
        {defs.length > 0 && <defs>{defs.map((m, i) => <g key={i}>{m}</g>)}</defs>}
        {body}
        {patches.filter((x) => x.add).map((x, i) => <path key={`round${i}`} className={`${cls} bc-round-patch`} d={d(x.points)} data-round={x.at} />)}
      </g>
    )
  }

  function drawShape(o, cls, key, own = false) {
    const tag = own ? { 'data-shape': o.id } : {}
    if (o.kind === 'boolean') return drawBoolean(o, cls, key, tag)
    if (o.kind === 'repeat') {
      const src = ev.shapes.find((x) => x.id === o.of)
      if (!src) return null
      return (
        <g key={key} {...tag} className="bc-repeat">
          {o.offsets.map(([dx, dy], i) =>
            src.kind === 'path' ? (
              <polyline key={i} className={`${cls} bc-path`} transform={`translate(${dx} ${dy})`} points={src.outline.map((p) => p.join(',')).join(' ')} style={{ strokeWidth: src.width }} />
            ) : (
              <path key={i} className={cls} transform={`translate(${dx} ${dy})`} d={pathD(src.polygon)} />
            ),
          )}
        </g>
      )
    }
    if (o.kind === 'path') return <polyline key={key} {...tag} className={`${cls} bc-path`} points={o.outline.map((p) => p.join(',')).join(' ')} style={{ strokeWidth: o.width }} />
    if (!o.polygon) return null
    return <path key={key} {...tag} className={cls} d={pathD(o.polygon)} />
  }

  // The Smart dimension tool's view: the measurement of the picks, shown with its value to click, and, while the cursor
  // is on a part that would be the next pick, that measurement as a preview.
  const smartView = useMemo(() => {
    if (tool !== 'smart') return null
    const { picks, hover: next, which } = smart
    const measured = picks.length ? smartDimsOf(defn, ev, picks) : { dims: [], reason: null }
    const shown = measured.dims[Math.min(which, measured.dims.length - 1)] ?? null
    let ahead = null
    if (next && picks.length < 2 && !picks.some((p) => samePick(p, next))) {
      ahead = smartDims(defn, ev, [...picks, next]).dims[0] ?? null
    }
    if (!picks.length && !ahead) return null
    // Why nothing can be measured, shown only when there is neither a measurement nor a preview.
    let reason = null
    if (!shown && !ahead && picks.length) reason = measured.reason
    return { picks, dims: measured.dims, shown, preview: smart.edit === null ? ahead : null, reason }
  }, [tool, smart, defn, ev])

  // The color of each GDS layer some shapes are put on. The other shapes keep their layer's color.
  const gdsColors = useMemo(() => {
    const layers = [...new Set(defn.shapes.map((s) => s.gds).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    return new Map(layers.map((g, i) => [g, GDS_PALETTE[i % GDS_PALETTE.length]]))
  }, [defn])

  const cursor = cursorFor(hover, tool, defn, ev)

  return (
    <div className="builder-canvas" ref={wrapRef} data-tool={tool} data-cam={`${cam.cx},${cam.cy},${cam.scale}`} data-size={`${size.w},${size.h}`}>
      <svg
        role="img"
        aria-label="Component sketch"
        width="100%"
        height="100%"
        viewBox={`0 0 ${size.w} ${size.h}`}
        style={{ cursor }}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMoveLocal}
        onDoubleClick={onDoubleClick}
        onContextMenu={(e) => e.preventDefault()}
      >
        <g className="bc-grid">
          {gridLines.xs.map((x) => (
            <line key={`gx${x}`} x1={toScreen(x, 0)[0]} x2={toScreen(x, 0)[0]} y1={0} y2={size.h} className={Math.abs(x) < pitch / 1e6 ? 'axis' : ''} />
          ))}
          {gridLines.ys.map((y) => (
            <line key={`gy${y}`} y1={toScreen(0, y)[1]} y2={toScreen(0, y)[1]} x1={0} x2={size.w} className={Math.abs(y) < pitch / 1e6 ? 'axis' : ''} />
          ))}
        </g>
        <text className="bc-scale" x={8} y={size.h - 8}>
          grid {pitch} µm
        </text>

        <g transform={world}>
          {view.shapes.map((s) => {
            const selected = selectedShapes.has(s.id)
            const attach = s.template ? attachById.get(s.template) : null
            // A shape of an attachment whose first side is off is drawn faint: it can be edited but is not part of the
            // component.
            const off = attach && !attach.sites[0]?.on ? ' bc-off' : ''
            const other = face !== 'both' && faceOf(s.layer) !== face ? ' bc-other-face' : ''
            const cls = `bc-shape layer-${s.layer}${other}${selected ? ' selected' : ''}${hover?.sid === s.id ? ' hover' : ''}${bridgeFrom === s.id ? ' picked' : ''}${off}`
            if (s.kind === 'attach') {
              // The attachment's shapes placed on its other sides. The sides that are on are drawn, the others as ghosts.
              const parts = ev.shapes.filter((o) => o.template === s.id && !o.operand)
              return (
                <g key={s.id} data-shape={s.id} className="bc-attach">
                  {s.sites.slice(1).filter((site) => site.on || showOffSides).map((site) => (
                    <g key={site.name} data-site={site.name} className={site.on ? 'bc-site-on' : 'bc-site-off'}
                      transform={`matrix(${site.matrix[0]} ${site.matrix[2]} ${site.matrix[1]} ${site.matrix[3]} ${site.matrix[4]} ${site.matrix[5]})`}>
                      {/* A side with values of its own has its own drawing of the part. */}
                      {(site.shapes ? site.shapes.filter((o) => !o.operand) : parts).map((o) => drawShape(o, `bc-shape layer-${o.layer}${selected ? ' selected' : ''}${hover?.sid === s.id ? ' hover' : ''}${site.on ? '' : ' bc-ghost'}`, `${s.id}-${site.name}-${o.id}`))}
                    </g>
                  ))}
                </g>
              )
            }
            // An operand is drawn as part of its boolean, and its outline further down.
            if (s.operand) return null
            // A shape on a GDS layer of its own is drawn in that layer's color.
            const tint = gdsColors.get(shapeById.get(s.id)?.gds)
            if (!tint) return drawShape(s, cls, s.id, true)
            return <g key={s.id} className="bc-gds" data-gds={shapeById.get(s.id).gds} style={tintStyle(tint)}>{drawShape(s, cls, s.id, true)}</g>
          })}
          {/* The shapes the booleans combine, as outlines over the result, to see and edit them. */}
          {ev.shapes
            .filter((s) => s.operand)
            .map((s) => {
              const sel = selectedShapes.has(s.id)
              const b = evById.get(s.operand)
              const role = b?.a.includes(s.id) ? 'a' : 'b'
              return drawShape(s, `bc-shape layer-${s.layer} bc-operand bc-operand-${role}${sel ? ' selected' : ''}${hover?.sid === s.id ? ' hover' : ''}`, `op-${s.id}`, true)
            })}
          {creating && <polyline className="bc-creating" points={[...creating.pts, ...(preview?.kind === 'next' ? [preview.a] : [])].map((p) => p.join(',')).join(' ')} />}
          {preview?.kind === 'rect' && <rect className="bc-creating" x={Math.min(preview.a[0], preview.b[0])} y={Math.min(preview.a[1], preview.b[1])} width={Math.abs(preview.b[0] - preview.a[0])} height={Math.abs(preview.b[1] - preview.a[1])} />}
          {preview?.kind === 'circle' && <circle className="bc-creating" cx={preview.a[0]} cy={preview.a[1]} r={Math.hypot(preview.b[0] - preview.a[0], preview.b[1] - preview.a[1])} />}
          {ev.pins.map((p) => {
            const rad = (p.angle * Math.PI) / 180
            const dx = (Math.sin(rad) * p.width) / 2
            const dy = (-Math.cos(rad) * p.width) / 2
            return <line key={p.name} className={`bc-pin-width${selection.pin === p.name ? ' selected' : ''}`} x1={p.x - dx} y1={p.y - dy} x2={p.x + dx} y2={p.y + dy} />
          })}
        </g>

        {/* The attachments' sides: their names, and the pins their copies get. */}
        {siteLabels.filter((l) => l.on || l.first || showOffSides).map((l) => {
          const [sx, sy] = toScreen(...l.at)
          return (
            <text key={l.key} className={`bc-site-label${l.on ? ' on' : ''}`} x={sx} y={sy} data-site-label={l.text}>
              {l.text}
              {l.first ? ' (as drawn)' : ''}
              {l.on ? '' : ' - off'}
            </text>
          )
        })}
        {sitePins.filter((p) => p.on || showOffSides).map((p) => {
          const [sx, sy] = toScreen(p.x, p.y)
          const [ex, ey] = pinArrowEnd(sx, sy, p.angle)
          return (
            <g key={p.key} className={`bc-pin bc-pin-copy${p.on ? '' : ' off'}`} data-pin-copy={p.name}>
              <line x1={sx} y1={sy} x2={ex} y2={ey} />
              <circle cx={sx} cy={sy} r={4} />
              <text x={ex + 4} y={ey - 4}>{p.name}</text>
            </g>
          )
        })}

        {/* Constraint dimensions and badges, in screen space. */}
        {badges.map((b) => {
          const [sx, sy] = toScreen(...b.at)
          if (b.dim) {
            const [ax, ay] = toScreen(...b.a)
            const [bx, by] = toScreen(...b.b)
            return (
              <g key={b.key} className="bc-dim" data-dim={b.key}>
                <line x1={ax} y1={ay} x2={bx} y2={by} />
                {b.leader && (() => {
                  const [lx, ly] = toScreen(...b.leader[0])
                  return <line className="bc-dim-leader" x1={lx} y1={ly} x2={bx} y2={by} />
                })()}
                <text x={sx} y={sy - 6}>{b.text}</text>
                <title>{b.title}</title>
              </g>
            )
          }
          return (
            <text key={b.key} className="bc-badge" x={sx + 6} y={sy - 6}>
              {b.text}
              <title>{b.title}</title>
            </text>
          )
        })}

        {/* Pins as arrows, named as the component will name them. A pin of an attachment is named after its first side. */}
        {ev.pins.map((p) => {
          const [sx, sy] = toScreen(p.x, p.y)
          const [ex, ey] = pinArrowEnd(sx, sy, p.angle)
          const own = defn.shapes.find((s) => s.kind === 'attach' && s.pins.includes(p.name))
          const final = own ? attachPinNames({ pins: own.pins, sites: [own.sites[0]] })[own.pins.indexOf(p.name)] : p.name
          return (
            <g key={p.name} className={`bc-pin${selection.pin === p.name ? ' selected' : ''}`} data-pin={p.name} data-pin-name={final}>
              <line x1={sx} y1={sy} x2={ex} y2={ey} />
              <circle cx={sx} cy={sy} r={5} />
              <text x={ex + 4} y={ey - 4}>{final}</text>
              {own && <title>{`Pin ${p.name} of the drawing: in the component it is ${final} here, and named after the side on each other side`}</title>}
            </g>
          )
        })}

        {/* What the parameter pointed at in the Parameters tab stands for: its distances as arrows, and the corners and shapes it sets. */}
        {cue && <CueMarks cue={cue} ev={ev} toScreen={toScreen} arrow={`${maskPrefix}-arrow`} />}

        {/* Vertex handles, then the corner names, the fillet grips and the selected sides. */}
        {handles.map((h) => {
          const [sx, sy] = toScreen(...h.at)
          const sel = h.pid ? selection.points.has(h.pid) : false
          const shapeSel = cornersShown.has(h.shape)
          const pending = h.pid && pendingPoint === h.pid
          const fixed = h.pid && ops.isFixed(defn, h.pid)
          if (!shapeSel && !sel && !pending && tool === 'select' && hover?.pid !== h.pid) return <circle key={h.key} className="bc-dot" cx={sx} cy={sy} r={2.5} />
          return (
            <rect
              key={h.key}
              data-vertex={h.pid ?? h.key}
              className={`bc-handle${sel ? ' selected' : ''}${pending ? ' pending' : ''}${fixed ? ' fixed' : ''}${hover?.pid === h.pid && h.pid ? ' hover' : ''}${h.kind === 'touch' ? ' touch' : ''}${h.kind === 'touch' && hover?.type === 'bridge-end' && hover.sid === h.shape && hover.end === h.end ? ' hover' : ''}`}
              x={sx - 5}
              y={sy - 5}
              width={10}
              height={10}
              rx={h.kind === 'rim' || h.kind === 'touch' ? 5 : 1}
            />
          )
        })}
        {/* Corner names (p1, p2, ...) as the panels call them, on the selected shape, and on every corner while picking corners. */}
        {handles.map((h) => {
          if (h.kind !== 'vertex') return null
          const picking = tool === 'dimension' || tool === 'fillet' || tool === 'smart'
          if (!picking && !cornersShown.has(h.shape) && !selection.points.has(h.pid) && hover?.pid !== h.pid && pendingPoint !== h.pid) return null
          const [sx, sy] = toScreen(...h.at)
          // Offset away from the middle of the shape, so the name sits outside the corner.
          const pts = (shapeById.get(h.shape)?.points ?? []).map((p) => ev.points[p.id]).filter(Boolean)
          const mid = pts.length ? toScreen(pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length) : [sx, sy + 1]
          const len = Math.hypot(sx - mid[0], sy - mid[1]) || 1
          const ox = ((sx - mid[0]) / len) * 14
          const oy = ((sy - mid[1]) / len) * 14
          return (
            <text key={`name-${h.key}`} className="bc-point-name" x={sx + ox} y={sy + oy} textAnchor={ox < -3 ? 'end' : ox > 3 ? 'start' : 'middle'} dominantBaseline="middle">
              {h.pid}
            </text>
          )
        })}
        {[...selection.points].map((pid) => {
          const f = ops.findPoint(defn, pid)
          if (!f || f.shape.kind === 'circle') return null
          const pts = f.shape.points.map((p) => ev.points[p.id])
          if (pts.some((q) => !q)) return null
          const info = cornerInfo(pts, f.index, f.shape.kind === 'polygon')
          if (!info) return null
          const r = Number(ev.corner?.[pid]?.fillet ?? 0)
          const c = Number(ev.corner?.[pid]?.chamfer ?? 0)
          const [gx, gy] = toScreen(...gripPosition(info, r, GRIP_MIN_PX / cam.scale, r > 0 ? 0 : c))
          return <circle key={`grip-${pid}`} data-grip={pid} className={`bc-grip${hover?.type === 'grip' && hover.pid === pid ? ' hover' : ''}`} cx={gx} cy={gy} r={6} />
        })}
        {pickedSides(selection).map((side) => {
          const s = shapeById.get(side.sid)
          if (!s || s.kind === 'circle') return null
          const a = ev.points[s.points[side.index]?.id]
          const b = ev.points[s.points[(side.index + 1) % s.points.length]?.id]
          if (!a || !b) return null
          const [ax, ay] = toScreen(...a)
          const [bx, by] = toScreen(...b)
          return (
            <g key={`side-${side.sid}-${side.index}`}>
              <line className="bc-edge-selected-halo" x1={ax} y1={ay} x2={bx} y2={by} />
              <line className="bc-edge-selected" data-side={`${side.sid}:${side.index}`} x1={ax} y1={ay} x2={bx} y2={by} />
            </g>
          )
        })}
        {(tool === 'measure' || tool === 'smart') && hover?.type === 'edge' && (() => {
          const side = sideOf(defn, ev, hover.sid, hover.index)
          if (!side) return null
          const [ax, ay] = toScreen(...side.at[0])
          const [bx, by] = toScreen(...side.at[1])
          return <line className="bc-edge-hover" data-hover-side={`${hover.sid}:${hover.index}`} x1={ax} y1={ay} x2={bx} y2={by} />
        })()}
        {[...measures.done, ...(measures.pending && measures.cursor ? [{ a: measures.pending, b: measures.cursor, live: true }] : [])].map((m, i) => {
          const [ax, ay] = toScreen(...m.a)
          const [bx, by] = toScreen(...m.b)
          return (
            <g key={i} className={`bc-measure${m.live ? ' live' : ''}`} data-measure={m.live ? 'live' : i}>
              <line x1={ax} y1={ay} x2={bx} y2={by} />
              <circle cx={ax} cy={ay} r={4} />
              <circle cx={bx} cy={by} r={4} />
              <text x={(ax + bx) / 2 + 8} y={(ay + by) / 2 - 8}>{describeMeasure(m.a, m.b, 0.001)}</text>
            </g>
          )
        })}
        {smartView && <SmartMarks view={smartView} defn={defn} ev={ev} toScreen={toScreen} />}
        {snapMark && (() => {
          const [sx, sy] = toScreen(...snapMark)
          return <circle className="bc-snap" cx={sx} cy={sy} r={7} />
        })()}
      </svg>
      {smartView?.shown && (() => {
        const { shown, dims } = smartView
        const [lx, ly] = dimGeometry(shown, toScreen).label
        const editing = smart.edit !== null
        // what can move to set it (as the Design tab's Smart measure): the one chosen, else the first that can
        const list = editing ? movers(defn, ev, shown) : []
        const mover = list.find((x) => x.id === smart.mover && x.ok) ?? list.find((x) => x.ok) ?? null
        return (
          <InCanvas className="bc-smart" role="group" aria-label="Smart dimension" x={lx} y={ly} data-smart={shown.key}>
            {editing ? (
              <form
                className="bc-smart-edit"
                onSubmit={(e) => {
                  e.preventDefault()
                  applySmart(shown, shown.constrain ? 'constrain' : 'move', mover)
                }}
              >
                <div className="bc-smart-row">
                  <input
                    className="sim-input"
                    aria-label={`New ${shown.label.toLowerCase()}`}
                    autoFocus
                    value={smart.edit}
                    onChange={(e) => setSmart((m) => ({ ...m, edit: e.target.value }))}
                    onFocus={(e) => e.target.select()}
                  />
                  <span className="muted">{shown.unit}</span>
                  <button type="submit" className="btn btn-small btn-primary" disabled={!shown.constrain} title={shown.constrain ? 'Move what is chosen below to this value and hold it there: a dimension constraint (Enter). A parameter name or a formula works too.' : shown.why}>
                    Constrain
                  </button>
                  <button type="button" className="btn btn-small" disabled={!mover} onClick={() => applySmart(shown, 'move', mover)} title="Move what is chosen below to this value once; nothing holds it there">
                    Move once
                  </button>
                </div>
                {list.length > 0 && (
                  <fieldset className="bc-smart-movers">
                    <legend>What moves or changes</legend>
                    {list.map((x) => (
                      <label key={x.id} className={x.ok ? '' : 'muted'} title={x.why ?? undefined}>
                        <input type="radio" name="smart-mover" value={x.id} disabled={!x.ok} checked={mover?.id === x.id}
                          onChange={() => setSmart((m) => ({ ...m, mover: x.id }))} />
                        {x.label}
                      </label>
                    ))}
                  </fieldset>
                )}
              </form>
            ) : (
              <button type="button" className="bc-smart-value" onClick={() => setSmart((m) => ({ ...m, edit: fmt(ops.round(shown.value, 3)) }))} title={`${shown.label}: click to type a new value`}>
                {showDim(shown)}
              </button>
            )}
            {dims.length > 1 && (
              <span className="bc-smart-kinds">
                {dims.map((x, i) => (
                  <button key={x.key} type="button" className={`btn btn-small${x === shown ? ' active' : ''}`} aria-pressed={x === shown} title={x.label} onClick={() => setSmart((m) => ({ ...m, which: i, edit: null, mover: null }))}>
                    {SMART_SHORT[x.label] ?? x.label.toLowerCase()}
                  </button>
                ))}
              </span>
            )}
          </InCanvas>
        )
      })()}
      {gdsColors.size > 0 && (
        <ul className="bc-gds-legend" aria-label="GDS layers">
          {[...gdsColors].map(([g, c]) => (
            <li key={g}>
              <span className="bc-gds-swatch" style={{ background: c }} />
              GDS {g}
            </li>
          ))}
          <li className="muted">others: by layer</li>
        </ul>
      )}
      <div className="bc-tools-corner">
        {tool === 'select' && onConnect && ops.connectable(defn, selection.shapes).ok && (
          <button type="button" className="btn btn-small btn-primary" onClick={onConnect} title="Join the two selected circles; make it straight, arcs or a spline in the shape panel">
            Connect
          </button>
        )}
        {tool === 'measure' && (measures.done.length > 0 || measures.pending) && (
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              setMeasures(noMeasures())
              onMeasured?.(null)
            }}
          >
            Clear measurements
          </button>
        )}
        <button type="button" className="btn btn-small" onClick={fit} title="Frame the whole sketch">
          Fit
        </button>
      </div>
      {ev.shapes.length === 0 && !creating && !preview && <p className="bc-empty">Pick a drawing tool on the left, then draw on the grid.</p>}
      {tool === 'smart' && smart.edit === null && (
        <p className="bc-hint">
          {smartHint(smartView, smart.picks.length)} · Esc cancels
        </p>
      )}
      {tool === 'bridge' && <p className="bc-hint">{bridgeFrom ? 'Now click the circle to join it to · Esc cancels' : 'Click the first circle'}</p>}
      {creating && <p className="bc-hint">Click to add points · Enter or double-click to finish · Backspace removes the last · Esc cancels</p>}
    </div>
  )
}

/**
 * Draws what the parameter pointed at in the Parameters tab stands for, in screen space: its distances as arrows, and
 * the corners and shapes it sets.
 *
 * @param {object} props
 * @param {{label: string, shapes: string[], dims: object[], points: number[][]}} props.cue what to mark
 * @param {object} props.ev the evaluation
 * @param {(x: number, y: number) => number[]} props.toScreen world micrometers to screen pixels
 * @param {string} props.arrow the id of the arrowhead marker
 */
function CueMarks({ cue, ev, toScreen, arrow }) {
  return (
    <g className="bc-cue" data-cue={cue.label}>
      <defs>
        <marker id={arrow} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,1 L10,5 L0,9 z" className="bc-cue-arrowhead" />
        </marker>
      </defs>
      {cue.shapes.map((sid) => {
        const e = ev.shapes.find((x) => x.id === sid)
        const pts = e?.polygon ?? e?.outline
        if (!pts?.length) return null
        return <polyline key={sid} className="bc-cue-shape" points={[...pts, ...(e.polygon ? [pts[0]] : [])].map((q) => toScreen(...q).join(',')).join(' ')} />
      })}
      {cue.dims.map((m, i) => {
        const A = toScreen(...m.a)
        const B = toScreen(...m.b)
        // Along x or y the arrow sits beside the two points, with lines out to it. Otherwise it runs straight between them.
        let a = A
        let b = B
        if (m.axis === 'x') {
          const y = Math.abs(A[1] - B[1]) < 1 ? A[1] - 16 : Math.min(A[1], B[1]) - 16
          a = [A[0], y]
          b = [B[0], y]
        } else if (m.axis === 'y') {
          const x = Math.abs(A[0] - B[0]) < 1 ? A[0] + 16 : Math.max(A[0], B[0]) + 16
          a = [x, A[1]]
          b = [x, B[1]]
        }
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
        const short = Math.hypot(b[0] - a[0], b[1] - a[1]) < 2
        return (
          <g key={i} className="bc-cue-dim" data-cue-dim={m.label}>
            {m.axis && <line className="bc-cue-ext" x1={A[0]} y1={A[1]} x2={a[0]} y2={a[1]} />}
            {m.axis && <line className="bc-cue-ext" x1={B[0]} y1={B[1]} x2={b[0]} y2={b[1]} />}
            {!short && <line className="bc-cue-line" x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} markerStart={`url(#${arrow})`} markerEnd={`url(#${arrow})`} />}
            <text className="bc-cue-label" x={mid[0]} y={mid[1] - 5} textAnchor="middle">
              {m.label}
            </text>
          </g>
        )
      })}
      {cue.points.map((q, i) => {
        const [sx, sy] = toScreen(...q)
        return <circle key={i} className="bc-cue-point" cx={sx} cy={sy} r={7} />
      })}
      {cue.dims.length === 0 && cue.points.length > 0 && (() => {
        const [sx, sy] = toScreen(...cue.points[0])
        return (
          <text className="bc-cue-label" x={sx + 10} y={sy - 10}>
            {cue.label}
          </text>
        )
      })()}
    </g>
  )
}

/**
 * Where a Smart dimension is drawn on screen: its lines, an arc for an angle, and where its value goes.
 *
 * Along x or y it is drawn beside the two points with lines out to it, like a dimension on a drawing. Otherwise it runs
 * straight between them.
 */
function dimGeometry(m, toScreen) {
  const A = toScreen(...m.a)
  const B = toScreen(...m.b)
  if (m.angle) {
    const R = 34
    const a1 = Math.atan2(m.angle.from[1], m.angle.from[0])
    const turn = Math.atan2(m.angle.from[0] * m.angle.to[1] - m.angle.from[1] * m.angle.to[0], m.angle.from[0] * m.angle.to[0] + m.angle.from[1] * m.angle.to[1])
    const a2 = a1 + turn
    const at = (r, t) => [A[0] + r * Math.cos(t), A[1] - r * Math.sin(t)]
    const [s, e] = [at(R, a1), at(R, a2)]
    return {
      lines: [[...A, ...at(R + 10, a1)], [...A, ...at(R + 10, a2)]],
      arc: `M${s[0]} ${s[1]} A${R} ${R} 0 0 ${turn > 0 ? 0 : 1} ${e[0]} ${e[1]}`,
      label: at(R + 18, (a1 + a2) / 2),
    }
  }
  if (m.axis === 'x') {
    const y = Math.min(A[1], B[1]) - 22
    return { lines: [[A[0], A[1], A[0], y - 4], [B[0], B[1], B[0], y - 4]], dim: [A[0], y, B[0], y], label: [(A[0] + B[0]) / 2, y] }
  }
  if (m.axis === 'y') {
    const x = Math.max(A[0], B[0]) + 22
    return { lines: [[A[0], A[1], x + 4, A[1]], [B[0], B[1], x + 4, B[1]]], dim: [x, A[1], x, B[1]], label: [x, (A[1] + B[1]) / 2] }
  }
  return { lines: [], dim: [...A, ...B], label: [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2] }
}

/**
 * A box centered on (x, y) in the canvas, moved in so none of it is past the canvas's edges.
 *
 * This keeps a value editor whole when it sits beside a side near the edge.
 *
 * @param {object} props
 * @param {number} props.x center in canvas pixels
 * @param {number} props.y center in canvas pixels
 */
function InCanvas({ x, y, children, ...rest }) {
  const ref = useRef(null)
  const [at, setAt] = useState({ left: x, top: y, centered: true })
  useLayoutEffect(() => {
    const el = ref.current
    const box = el?.offsetParent
    if (!el || !box) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    const pad = 4
    const left = Math.max(pad, Math.min(x - w / 2, box.clientWidth - w - pad))
    const top = Math.max(pad, Math.min(y - h / 2, box.clientHeight - h - pad))
    setAt((a) => (a.left === left && a.top === top && !a.centered ? a : { left, top, centered: false }))
  })
  return (
    <div ref={ref} {...rest} style={at.centered ? { left: x, top: y } : { left: at.left, top: at.top, transform: 'none' }}>
      {children}
    </div>
  )
}

/**
 * The Smart dimension tool's marks.
 *
 * Draws the parts picked, the measurement shown (its value is the editor beside it), and, dashed with its value, the
 * measurement the part under the cursor would give.
 */
function SmartMarks({ view, defn, ev, toScreen }) {
  const part = (p, i) => {
    if (p.kind === 'edge') {
      const side = sideOf(defn, ev, p.sid, p.index)
      if (!side) return null
      const [ax, ay] = toScreen(...side.at[0])
      const [bx, by] = toScreen(...side.at[1])
      return <line key={i} className="bc-smart-pick" x1={ax} y1={ay} x2={bx} y2={by} />
    }
    const at = p.kind === 'origin' ? [0, 0] : ev.points[p.pid]
    if (!at) return null
    const [sx, sy] = toScreen(...at)
    return <circle key={i} className="bc-smart-pick" cx={sx} cy={sy} r={7} />
  }
  const draw = (m, cls, withText) => {
    const g = dimGeometry(m, toScreen)
    return (
      <g className={cls} data-smart-dim={m.key}>
        {g.lines.map((l, i) => <line key={i} className="bc-smart-ext" x1={l[0]} y1={l[1]} x2={l[2]} y2={l[3]} />)}
        {g.dim && <line className="bc-smart-line" x1={g.dim[0]} y1={g.dim[1]} x2={g.dim[2]} y2={g.dim[3]} />}
        {g.arc && <path className="bc-smart-line" d={g.arc} />}
        {withText && <text x={g.label[0]} y={g.label[1] - 8} textAnchor="middle">{`${m.label.toLowerCase()} ${showDim(m)}`}</text>}
      </g>
    )
  }
  return (
    <g className="bc-smart-marks">
      {view.picks.map(part)}
      {view.shown && draw(view.shown, 'bc-smart-dim', false)}
      {view.preview && draw(view.preview, 'bc-smart-dim preview', true)}
    </g>
  )
}

/** Bounds grown on every edge by 15 % of the largest of their width, their height and 40 um, as a framing margin. */
function padded(b) {
  const w = b[2] - b[0]
  const h = b[3] - b[1]
  const m = Math.max(w, h, 40) * 0.15
  return [b[0] - m, b[1] - m, b[2] + m, b[3] + m]
}
