// Pure helpers for the design viewer: SVG path building and view math.
//
// World coordinates are the design's own units (mm, y up). The SVG works in "screen-aligned world" coordinates, the
// same scale with y negated, so the viewBox can be used directly with no transform on the drawing.
//
// The snapping helpers work on flat number arrays rather than arrays of points, so they can scan thousands of
// vertices on every mouse move without allocating.

import { formatLength as formatMm } from './measure.js'

/**
 * The viewer layer a qgeometry shape is drawn on.
 *
 * Virtual shapes (open-end gaps, junction wires) are picked in Gap or Metal mode but drawn by their own layers.
 *
 * @param {object} shape The shape.
 * @returns {'vcut'|'vmetal'|'helpers'|'junctions'|'cutouts'|'metal'} The layer.
 */
export function shapeCategory(shape) {
  if (shape.virtual) return shape.subtract ? 'vcut' : 'vmetal'
  if (shape.helper) return 'helpers'
  if (shape.kind === 'junction') return 'junctions'
  if (shape.subtract) return 'cutouts'
  return 'metal'
}

// Seven decimals match the backend's rounding, and trimming zeros keeps the path short.
function fmt(n) {
  return Number(n.toFixed(7)).toString()
}

// The path of a polygon list is cached per list object, so a viewer re-rendering on every mouse move redraws the same
// geometry without formatting every coordinate again. Lists are never changed in place; new geometry is a new list.
const PATHS = new WeakMap()

/**
 * An SVG path for a polygon list.
 *
 * Holes are separate subpaths, so the consumer draws with fill-rule="evenodd".
 *
 * @param {number[][][][]} polygons [polygon][ring][point][x, y] in world units.
 * @returns {string} The path data, y negated.
 */
export function polygonsToPath(polygons) {
  if (polygons && typeof polygons === 'object') {
    const cached = PATHS.get(polygons)
    if (cached !== undefined) return cached
    const d = buildPath(polygons)
    PATHS.set(polygons, d)
    return d
  }
  return buildPath(polygons || [])
}

function buildPath(polygons) {
  let d = ''
  for (const poly of polygons) {
    for (const ring of poly) {
      if (ring.length === 0) continue
      d += 'M' + fmt(ring[0][0]) + ' ' + fmt(-ring[0][1])
      for (let i = 1; i < ring.length; i++) d += 'L' + fmt(ring[i][0]) + ' ' + fmt(-ring[i][1])
      d += 'Z'
    }
  }
  return d
}

/**
 * An SVG path for open polylines.
 *
 * @param {number[][][]} lines [line][point][x, y] in world units.
 * @returns {string} The path data, y negated.
 */
export function linesToPath(lines) {
  let d = ''
  for (const line of lines) {
    if (line.length === 0) continue
    d += 'M' + fmt(line[0][0]) + ' ' + fmt(-line[0][1])
    for (let i = 1; i < line.length; i++) d += 'L' + fmt(line[i][0]) + ' ' + fmt(-line[i][1])
  }
  return d
}

/** The SVG path of a shape's polygons followed by its lines. */
export function shapeToPath(shape) {
  return polygonsToPath(shape.polygons) + linesToPath(shape.lines)
}

/**
 * The bounding box of some shapes, from their outer rings and lines.
 *
 * @param {object[]} shapes Shapes with `polygons` and `lines`.
 * @returns {number[]|null} [minX, minY, maxX, maxY], or null when there is no point.
 */
export function boundsOfShapes(shapes) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const s of shapes) {
    for (const poly of s.polygons) {
      for (const [x, y] of poly[0] || []) {
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
      }
    }
    for (const line of s.lines) {
      for (const [x, y] of line) {
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
      }
    }
  }
  return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null
}

/**
 * The view that fits a bounding box into the viewport.
 *
 * A view is { cx, cy, scale }: the world point at the viewport center and the pixels per world unit.
 *
 * @param {number[]} bounds [minX, minY, maxX, maxY].
 * @param {number} width Viewport width (px).
 * @param {number} height Viewport height (px).
 * @param {number} [padding=0.06] Margin on each side, as a fraction of the box size.
 * @returns {{cx: number, cy: number, scale: number}} The view.
 */
export function fitView(bounds, width, height, padding = 0.06) {
  const [minX, minY, maxX, maxY] = bounds
  const w = Math.max(maxX - minX, 1e-9)
  const h = Math.max(maxY - minY, 1e-9)
  const scale = Math.min(width / (w * (1 + 2 * padding)), height / (h * (1 + 2 * padding)))
  return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, scale }
}

/** The SVG viewBox [x, y, w, h] of a view in a viewport of `width` x `height` px. */
export function viewBoxOf(view, width, height) {
  const w = width / view.scale
  const h = height / view.scale
  return [view.cx - w / 2, -view.cy - h / 2, w, h]
}

/** World coordinates { x, y } of a pixel offset (px, py) from the viewport's top-left. */
export function screenToWorld(view, width, height, px, py) {
  return {
    x: view.cx + (px - width / 2) / view.scale,
    y: view.cy - (py - height / 2) / view.scale,
  }
}

/** The view zoomed by `factor`, keeping the world point under (px, py) fixed on screen. */
export function zoomAt(view, width, height, px, py, factor) {
  const p = screenToWorld(view, width, height, px, py)
  const scale = view.scale * factor
  return {
    scale,
    cx: p.x - (px - width / 2) / scale,
    cy: p.y + (py - height / 2) / scale,
  }
}

/** The view panned by a mouse drag of (dxPx, dyPx) pixels. */
export function panBy(view, dxPx, dyPx) {
  return { ...view, cx: view.cx - dxPx / view.scale, cy: view.cy + dyPx / view.scale }
}

/**
 * The largest 1, 2 or 5 x 10^n length that is no longer than `maxPx` on screen.
 *
 * @param {number} scale Pixels per world unit.
 * @param {number} [maxPx=120] The longest bar (px).
 * @returns {{length: number, px: number}} The bar length in world units and in pixels.
 */
export function niceScaleBar(scale, maxPx = 120) {
  const maxLen = maxPx / scale
  const pow = Math.pow(10, Math.floor(Math.log10(maxLen)))
  let len = pow
  for (const m of [5, 2, 1]) {
    if (m * pow <= maxLen) {
      len = m * pow
      break
    }
  }
  return { length: len, px: len * scale }
}

/**
 * A length for display. Lengths come in mm, Metal's default unit, and values under 1 mm show in um (the rounding of
 * `measure.js`'s `formatLength`, so the canvases and the builder's ruler agree).
 *
 * @param {number} value The length.
 * @param {string} [units='mm'] The unit of `value`.
 * @returns {string} E.g. '12.5 µm' or '1.2 mm'. Zero reads '0 µm', so a gap set to nothing reads naturally.
 */
export function formatLength(value, units = 'mm') {
  if (units !== 'mm') return `${Number(value.toPrecision(4))} ${units}`
  return formatMm(value)
}

/** A coordinate for display: um to two decimals for mm, else the bare value to four decimals. */
export function formatCoord(value, units = 'mm') {
  if (units !== 'mm') return value.toFixed(4)
  return `${(value * 1000).toFixed(2)} µm`
}

/** The pixel offset { px, py } from the viewport's top-left of a world point, the inverse of `screenToWorld`. */
export function worldToScreen(view, width, height, x, y) {
  return {
    px: (x - view.cx) * view.scale + width / 2,
    py: (view.cy - y) * view.scale + height / 2,
  }
}

// --- Measure tool -------------------------------------------------------------

/**
 * The Shift-constrained ruler end, like KLayout's "orthogonal" mode.
 *
 * Keeps whichever axis the pointer has moved farther along and zeroes the other.
 *
 * @param {{x: number, y: number}} start The ruler's first point.
 * @param {{x: number, y: number}} end The pointer.
 * @returns {{x: number, y: number}} The constrained end.
 */
export function constrainOrtho(start, end) {
  return Math.abs(end.x - start.x) >= Math.abs(end.y - start.y) ? { x: end.x, y: start.y } : { x: start.x, y: end.y }
}

/**
 * Every drawable vertex as a flat array, ring-closing points skipped.
 *
 * @param {object[]} shapes Shapes with `polygons` and `lines`.
 * @param {number[][]} [extraPoints=[]] More points [x, y] to include.
 * @returns {number[]} [x0, y0, x1, y1, ...].
 */
export function collectVertices(shapes, extraPoints = []) {
  const out = []
  for (const s of shapes) {
    for (const poly of s.polygons) {
      for (const ring of poly) {
        for (let i = 0; i < ring.length - 1; i++) out.push(ring[i][0], ring[i][1])
      }
    }
    for (const line of s.lines) for (const [x, y] of line) out.push(x, y)
  }
  for (const [x, y] of extraPoints) out.push(x, y)
  return out
}

/**
 * The nearest vertex within `radius` of a point.
 *
 * @param {{x: number, y: number}} p The point.
 * @param {number[]} vertices Flat [x0, y0, ...] from `collectVertices`.
 * @param {number} radius Snap radius in world units.
 * @returns {{x: number, y: number}|null} The vertex, or null.
 */
export function snapToVertex(p, vertices, radius) {
  let best = null
  let bestD2 = radius * radius
  for (let i = 0; i < vertices.length; i += 2) {
    const dx = vertices[i] - p.x
    if (dx > radius || dx < -radius) continue
    const dy = vertices[i + 1] - p.y
    const d2 = dx * dx + dy * dy
    if (d2 <= bestD2) {
      bestD2 = d2
      best = { x: vertices[i], y: vertices[i + 1] }
    }
  }
  return best
}

/** The offsets { dx, dy } and distance `d` from point a to point b. */
export function measure(a, b) {
  const dx = b.x - a.x
  const dy = b.y - a.y
  return { dx, dy, d: Math.hypot(dx, dy) }
}

// --- Shape info -------------------------------------------------------------

function ringArea(ring) {
  let area = 0
  for (let i = 0; i < ring.length - 1; i++) area += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1]
  return area / 2
}

/**
 * The net area of a polygon list, exteriors minus holes, whatever the winding.
 *
 * @param {number[][][][]} polygons [polygon][ring][point][x, y].
 * @returns {number} The area in squared world units.
 */
export function polygonsArea(polygons) {
  let total = 0
  for (const poly of polygons) {
    poly.forEach((ring, i) => {
      const area = Math.abs(ringArea(ring))
      total += i === 0 ? area : -area
    })
  }
  return total
}

/** An area for display. Areas come in mm^2, and small nonzero ones show in um^2. */
export function formatArea(value, units = 'mm') {
  if (units !== 'mm') return `${Number(value.toPrecision(4))} ${units}²`
  if (value !== 0 && Math.abs(value) < 0.01) return `${Number((value * 1e6).toPrecision(4))} µm²`
  return `${Number(value.toPrecision(4))} mm²`
}

/**
 * Every drawable edge as a flat array.
 *
 * Includes polygon rings (exteriors and holes), polylines, and any extra rings such as ground-plane polygons and chip
 * outlines, so internal cutout walls snap even when only the ground plane is drawn.
 *
 * @param {object[]} shapes Shapes with `polygons` and `lines`.
 * @param {number[][][][]} [extraPolygons=[]] More polygons to include.
 * @returns {number[]} [x1, y1, x2, y2, ...], four numbers per edge.
 */
export function collectSegments(shapes, extraPolygons = []) {
  const out = []
  const addRing = (ring) => {
    for (let i = 0; i < ring.length - 1; i++) out.push(ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1])
  }
  for (const s of shapes) {
    for (const poly of s.polygons) for (const ring of poly) addRing(ring)
    for (const line of s.lines) addRing(line)
  }
  for (const poly of extraPolygons) for (const ring of poly) addRing(ring)
  return out
}

/**
 * The closest point on any segment within `radius` of a point.
 *
 * @param {{x: number, y: number}} p The point.
 * @param {number[]} segments Flat segments from `collectSegments`.
 * @param {number} radius Snap radius in world units.
 * @returns {{x: number, y: number}|null} The point on the edge, or null.
 */
export function snapToEdge(p, segments, radius) {
  let best = null
  let bestD2 = radius * radius
  for (let i = 0; i < segments.length; i += 4) {
    const x1 = segments[i]
    const y1 = segments[i + 1]
    const x2 = segments[i + 2]
    const y2 = segments[i + 3]
    // Cheap bounding-box reject before the projection.
    if (p.x < Math.min(x1, x2) - radius || p.x > Math.max(x1, x2) + radius) continue
    if (p.y < Math.min(y1, y2) - radius || p.y > Math.max(y1, y2) + radius) continue
    const dx = x2 - x1
    const dy = y2 - y1
    const len2 = dx * dx + dy * dy
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - x1) * dx + (p.y - y1) * dy) / len2))
    const qx = x1 + t * dx
    const qy = y1 + t * dy
    const d2 = (qx - p.x) ** 2 + (qy - p.y) ** 2
    if (d2 <= bestD2) {
      bestD2 = d2
      best = { x: qx, y: qy }
    }
  }
  return best
}

/**
 * The midpoint of a straight edge within `radius` of a point.
 *
 * Only edges at least `minLength` long count. Curves and fillets are drawn as many tiny straight segments, and their
 * midpoints are not meaningful snap targets.
 *
 * @param {{x: number, y: number}} p The point.
 * @param {number[]} segments Flat segments from `collectSegments`.
 * @param {number} radius Snap radius in world units.
 * @param {number} minLength Shortest edge that counts, in world units.
 * @returns {{x: number, y: number}|null} The midpoint, or null.
 */
export function snapToMidpoint(p, segments, radius, minLength) {
  let best = null
  let bestD2 = radius * radius
  const min2 = minLength * minLength
  for (let i = 0; i < segments.length; i += 4) {
    const dx = segments[i + 2] - segments[i]
    const dy = segments[i + 3] - segments[i + 1]
    if (dx * dx + dy * dy < min2) continue
    const mx = segments[i] + dx / 2
    const my = segments[i + 1] + dy / 2
    const d2 = (mx - p.x) ** 2 + (my - p.y) ** 2
    if (d2 <= bestD2) {
      bestD2 = d2
      best = { x: mx, y: my }
    }
  }
  return best
}

// Snap kinds in priority order, for breaking ties between equally close targets.
const SNAP_RANK = { corner: 0, midpoint: 1, edge: 2 }

/**
 * Snaps while Shift-constrained.
 *
 * The point stays on the horizontal or vertical line through `start` and lands where that line crosses an edge or
 * passes a vertex nearest to p along the line, so measuring a gap hits both walls exactly.
 *
 * @param {{x: number, y: number}} start The ruler's first point.
 * @param {{x: number, y: number}} p The constrained pointer, on the line through `start`.
 * @param {number[]} segments Flat segments from `collectSegments`.
 * @param {number[]} vertices Flat vertices from `collectVertices`.
 * @param {number} radius Snap radius along the line, in world units.
 * @param {number} [minMidLength=Infinity] Shortest edge whose midpoint counts.
 * @returns {{point: {x: number, y: number}, kind: string}|null} The snapped point and its kind, or null.
 */
export function snapOnOrthoLine(start, p, segments, vertices, radius, minMidLength = Infinity) {
  const horizontal = p.y === start.y
  const fixed = horizontal ? start.y : start.x
  const along = horizontal ? p.x : p.y
  const eps = 1e-9
  let best = null
  let bestD = radius

  const consider = (value, kind) => {
    const d = Math.abs(value - along)
    if (d < bestD || (d === bestD && best && SNAP_RANK[kind] < SNAP_RANK[best.kind])) {
      bestD = d
      best = { point: horizontal ? { x: value, y: fixed } : { x: fixed, y: value }, kind }
    }
  }

  for (let i = 0; i < vertices.length; i += 2) {
    const [a, b] = horizontal ? [vertices[i], vertices[i + 1]] : [vertices[i + 1], vertices[i]]
    if (Math.abs(b - fixed) <= eps) consider(a, 'corner')
  }
  const min2 = minMidLength * minMidLength
  for (let i = 0; i < segments.length; i += 4) {
    // a runs along the line, b across it.
    const [a1, b1, a2, b2] = horizontal
      ? [segments[i], segments[i + 1], segments[i + 2], segments[i + 3]]
      : [segments[i + 1], segments[i], segments[i + 3], segments[i + 2]]
    if (fixed < Math.min(b1, b2) - eps || fixed > Math.max(b1, b2) + eps) continue
    const longEnough = (a2 - a1) ** 2 + (b2 - b1) ** 2 >= min2
    if (Math.abs(b2 - b1) <= eps) {
      // The edge lies on the line itself: take its nearest point, or its midpoint.
      consider(Math.max(Math.min(a1, a2), Math.min(Math.max(a1, a2), along)), 'edge')
      if (longEnough) consider((a1 + a2) / 2, 'midpoint')
    } else {
      const hit = a1 + ((fixed - b1) * (a2 - a1)) / (b2 - b1)
      const crossesAtMidpoint = longEnough && Math.abs(fixed - (b1 + b2) / 2) <= Math.max(eps, Math.abs(b2 - b1) * 1e-6)
      consider(hit, crossesAtMidpoint ? 'midpoint' : 'edge')
    }
  }
  return best
}

/**
 * The full measure-point snap, with priority corner, then edge midpoint, then edge.
 *
 * @param {{x: number, y: number}} p The pointer.
 * @param {object} targets
 * @param {number[]} targets.vertices Flat vertices.
 * @param {number[]} targets.segments Flat segments.
 * @param {number} targets.radius Snap radius in world units. Edges shorter than four radii offer no midpoint.
 * @param {{x: number, y: number}|null} [targets.start=null] The ruler's first point.
 * @param {boolean} [targets.ortho=false] Whether Shift constrains the ruler.
 * @returns {{x: number, y: number, snapped: null|'corner'|'midpoint'|'edge'}} The snapped point.
 */
export function snapMeasurePoint(p, { vertices, segments, radius, start = null, ortho = false }) {
  const minMidLength = 4 * radius
  if (ortho && start) {
    const onLine = constrainOrtho(start, p)
    const hit = snapOnOrthoLine(start, onLine, segments, vertices, radius, minMidLength)
    return hit ? { ...hit.point, snapped: hit.kind } : { ...onLine, snapped: null }
  }
  const vertex = snapToVertex(p, vertices, radius)
  if (vertex) return { ...vertex, snapped: 'corner' }
  const midpoint = snapToMidpoint(p, segments, radius, minMidLength)
  if (midpoint) return { ...midpoint, snapped: 'midpoint' }
  const edge = snapToEdge(p, segments, radius)
  if (edge) return { ...edge, snapped: 'edge' }
  return { x: p.x, y: p.y, snapped: null }
}

// --- Simulation region: cut lines ---------------------------------------------

/**
 * The rectangles a chip is split into by cut lines, as cut_pieces in backend/services/region.py.
 *
 * @param {number[]} bounds The chip [x0, y0, x1, y1].
 * @param {{x: number[], y: number[]}} cuts Vertical cuts at `x` and horizontal cuts at `y`.
 * @returns {number[][]} The pieces [x0, y0, x1, y1], column by column.
 */
export function piecesFromCuts(bounds, cuts) {
  const [x0, y0, x1, y1] = bounds
  const xs = [x0, ...[...cuts.x].filter((v) => v > x0 && v < x1).sort((a, b) => a - b), x1]
  const ys = [y0, ...[...cuts.y].filter((v) => v > y0 && v < y1).sort((a, b) => a - b), y1]
  const out = []
  for (let i = 0; i < xs.length - 1; i++) {
    for (let j = 0; j < ys.length - 1; j++) out.push([xs[i], ys[j], xs[i + 1], ys[j + 1]])
  }
  return out
}

/** The piece containing point p, edges included, or null. */
export function pieceAt(pieces, p) {
  return pieces.find(([x0, y0, x1, y1]) => p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1) || null
}

// --- Drawn junction wires ----------------------------------------------------

// um per design unit.
export const UM_PER_UNIT = { m: 1e6, cm: 1e4, mm: 1e3, um: 1, nm: 1e-3 }

/**
 * The closest point on a polyline.
 *
 * @param {{x: number, y: number}} p The point.
 * @param {number[][]} pts The polyline points [x, y].
 * @returns {{x: number, y: number, d: number, ux: number, uy: number}|null} The point, its distance, and the unit
 *   direction of the segment it lies on. Null when every segment has zero length.
 */
export function nearestOnPolyline(p, pts) {
  let best = null
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i]
    const [bx, by] = pts[i + 1]
    const dx = bx - ax
    const dy = by - ay
    const len2 = dx * dx + dy * dy
    if (len2 === 0) continue
    const t = Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / len2))
    const x = ax + t * dx
    const y = ay + t * dy
    const d = Math.hypot(p.x - x, p.y - y)
    if (!best || d < best.d) {
      const len = Math.sqrt(len2)
      best = { x, y, d, ux: dx / len, uy: dy / len }
    }
  }
  return best
}

/** The wire, and the point on it, closest to p within `maxDist` design units; null when none is that close. */
export function nearestWire(p, wires, maxDist) {
  let best = null
  for (const wire of wires || []) {
    const hit = nearestOnPolyline(p, wire.points)
    if (hit && hit.d <= maxDist && (!best || hit.d < best.d)) best = { ...hit, wire }
  }
  return best
}

/**
 * The outline of a junction gap: its length along the wire by the wire's width across, centered on the point.
 *
 * @param {{pos: number[], length_um: number}} point The gap's position (design units) and length (um).
 * @param {{points: number[][], width_um: number}} wire The wire and its width (um).
 * @param {number} umPerUnit um per design unit.
 * @returns {number[][]|null} The four corners in design units, or null when the wire has no length.
 */
export function junctionGapPolygon(point, wire, umPerUnit) {
  const hit = nearestOnPolyline({ x: point.pos[0], y: point.pos[1] }, wire.points)
  if (!hit) return null
  const halfLength = point.length_um / umPerUnit / 2
  const halfWidth = wire.width_um / umPerUnit / 2
  const { x, y, ux, uy } = hit
  const vx = -uy
  const vy = ux
  return [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ].map(([a, b]) => [x + a * ux * halfLength + b * vx * halfWidth, y + a * uy * halfLength + b * vy * halfWidth])
}

/**
 * A junction position on a wire, snapped like the measure tool.
 *
 * The nearest wire vertex or segment midpoint within `snapDist` wins, a vertex on a tie. Both are checked together
 * because on a wire shorter than twice the snap distance both ends are always in range, and the midpoint must still be
 * reachable. Otherwise the closest point on the wire is used.
 *
 * @param {{x: number, y: number}} p The pointer.
 * @param {object[]} wires The wires, each with `points`.
 * @param {number} maxDist Only wires this close count (design units).
 * @param {number} snapDist Snap distance to vertices and midpoints (design units).
 * @returns {object|null} The `nearestWire` hit with `snapped` set to 'corner', 'midpoint' or 'edge', or null.
 */
export function snapToWire(p, wires, maxDist, snapDist) {
  const hit = nearestWire(p, wires, maxDist)
  if (!hit) return null
  const pts = hit.wire.points
  let best = null
  for (const [x, y] of pts) {
    const d = Math.hypot(p.x - x, p.y - y)
    if (d <= snapDist && (!best || d < best.d)) best = { x, y, d, snapped: 'corner' }
  }
  for (let i = 0; i < pts.length - 1; i++) {
    const x = (pts[i][0] + pts[i + 1][0]) / 2
    const y = (pts[i][1] + pts[i + 1][1]) / 2
    const d = Math.hypot(p.x - x, p.y - y)
    if (d <= snapDist && (!best || d < best.d)) best = { x, y, d, snapped: 'midpoint' }
  }
  if (best) return { ...hit, x: best.x, y: best.y, snapped: best.snapped }
  return { ...hit, snapped: 'edge' }
}

// --- Open ends ----------------------------------------------------------------

/**
 * The metal edge (polygon side) closest to a point, for the open-end tool.
 *
 * @param {{x: number, y: number}} p The point.
 * @param {object[]} shapes Shapes with `polygons` and `layer`.
 * @param {number} maxDist The largest distance (design units).
 * @returns {{edge: number[][], layer: number, d: number}|null} The edge [[x0, y0], [x1, y1]], its layer and distance.
 */
export function nearestMetalEdge(p, shapes, maxDist) {
  let best = null
  for (const s of shapes) {
    for (const poly of s.polygons) {
      for (const ring of poly) {
        for (let i = 0; i < ring.length - 1; i++) {
          const [ax, ay] = ring[i]
          const [bx, by] = ring[i + 1]
          const dx = bx - ax
          const dy = by - ay
          const len2 = dx * dx + dy * dy
          if (len2 === 0) continue
          if (p.x < Math.min(ax, bx) - maxDist || p.x > Math.max(ax, bx) + maxDist) continue
          if (p.y < Math.min(ay, by) - maxDist || p.y > Math.max(ay, by) + maxDist) continue
          const t = Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / len2))
          const d = Math.hypot(p.x - (ax + t * dx), p.y - (ay + t * dy))
          if (d <= maxDist && (!best || d < best.d)) best = { edge: [[ax, ay], [bx, by]], layer: s.layer, d }
        }
      }
    }
  }
  return best
}
